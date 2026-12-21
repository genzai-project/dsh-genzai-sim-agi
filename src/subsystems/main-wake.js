/**
 * @file src/subsystems/main-wake.js
 * @role 主循环唤醒门控：单槽合并 / 理由优先级 / 过期丢弃 / 投递冷却
 * @exports WAKE_REASONS, wakeReasonPriority, createMainWakeGate
 * @depends (仅标准库，无 node:fs)
 * @note 纯状态机：不读文件、不发 prompt、不写日志；时间一律由调用方传入。
 *       设计目标（P14-R1）：任何时刻最多只有一个待投递唤醒；
 *       主循环忙（turnActive）或正在 wait 时不积压提示，wait 只用 poke 通知；
 *       过期（默认 3 分钟）的唤醒直接丢弃，不再“回放旧快照”。
 * @ai 改这个文件前：① 新增 reason 必须同时补 WAKE_REASONS 与优先级；
 *     ② 合并规则只允许“提升优先级/补 detail”，不允许把多个事件拆成多条 prompt；
 *     ③ 这里是纯函数，禁止 import 宿主/桥接模块。
 */

/** 已知唤醒理由（主循环）。 */
export const WAKE_REASONS = Object.freeze([
  'manual', 'owner-code', 'command', 'request', 'memory-forget', 'mailbox', 'plan',
  'memory', 'heartbeat', 'watchdog', 'startup', 'resume', 'tick', 'think', 'handoff',
  // P61-R10：离线看门狗拉回（开关开着却没守在 wait）。不补这里会被归一成 tick。
  'offline-resume',
  // P62-R12：自选任务（她自己排的活到点了）。必须在表里：漏了会被归一成 tick，
  // 提示词就带不上「自选任务」块，睡着时的主动集合也会对不上（energy.js 的 self）。
  'self',
  // P63-R5：自主意图（每天 1 件想做的小事；默认关）。同理必须在表里，
  // 否则会被归一成 tick，提示词带不上「自主意图」块，睡着时也拦不住。
  'intent',
  // P74-R11：宿主节律服务的主循环专属心跳（自驱/有活）。旧 heartbeat/tick/think/offline-resume
  // 仅保留枚举兼容旧持久队列/旧日志，wakeMain 对它们直接跳过（见 main-control.js）。
  'rhythm-self',
  'rhythm-active',
]);

/** P74-R11：旧定时/伪主动唤醒理由（只读兼容，不再作为唤醒来源；wakeMain 直接跳过）。 */
export const RETIRED_WAKE_REASONS = Object.freeze(['tick', 'think', 'heartbeat', 'offline-resume', 'recall']);

const REASON_PRIORITY = Object.freeze({
  manual: 100,
  'owner-code': 95,
  command: 90,
  handoff: 85,
  request: 80,
  'memory-forget': 92,
  mailbox: 70,
  plan: 65,
  memory: 60,
  // 离线拉回比心跳/看门狗/续接更高：它代表会话已经不在 wait，别的唤醒投不进去。
  'offline-resume': 55,
  // P74-R11：节律心跳是主循环自己的主动节拍；高于自选任务/意图，低于 resume 与真实事件（不抢 detail）。
  'rhythm-self': 27,
  'rhythm-active': 28,
  heartbeat: 50,
  watchdog: 45,
  startup: 40,
  resume: 30,
  // 自选任务比 tick/think 高一点（是她自己排的活，不是随口想一想），但不抢各种事件。
  self: 25,
  // P63-R5：自主意图是「想跟主人说一件小事」，低于 owner 事件，略高于 tick/think；
  // 和 self 同级即可（两者都是主动醒来，不该互相压 detail）。
  intent: 25,
  tick: 20,
  think: 10,
});

export function wakeReasonPriority(reason) {
  return REASON_PRIORITY[String(reason ?? '').trim()] ?? 0;
}

function clip(value, max) {
  const text = String(value ?? '').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function copy(item) {
  return item ? { ...item, reasons: [...item.reasons] } : null;
}

/**
 * 单槽唤醒门控。
 * @param {{coalesceMs?:number, staleMs?:number}} [options]
 */
export function createMainWakeGate({ coalesceMs = 60000, staleMs = 180000 } = {}) {
  let pending = null;
  let seq = 0;
  let lastDeliveredAt = 0;
  let lastDeliveredReason = '';
  let settings = {
    coalesceMs: Math.max(0, Number(coalesceMs) || 0),
    staleMs: Math.max(60000, Number(staleMs) || 180000),
  };

  function configure(next = {}) {
    const coalesce = Number(next.coalesceMs);
    const stale = Number(next.staleMs);
    if (Number.isFinite(coalesce) && coalesce >= 0) settings.coalesceMs = Math.round(coalesce);
    if (Number.isFinite(stale)) settings.staleMs = Math.max(60000, Math.round(stale));
    return { ...settings };
  }

  function enqueue({ reason = 'tick', detail = '', at = Date.now() } = {}) {
    const normalized = WAKE_REASONS.includes(reason) ? reason : 'tick';
    // P74-R11：节律包 ≤600 字，节律心跳的 detail 给足 640 上限；其它理由维持原 240。
    const detailMax = normalized === 'rhythm-self' || normalized === 'rhythm-active' ? 640 : 240;
    const item = { reason: normalized, detail: clip(detail, detailMax), queuedAt: Number(at) || Date.now() };
    if (!pending) {
      seq += 1;
      pending = {
        seq,
        reason: item.reason,
        detail: item.detail,
        queuedAt: item.queuedAt,
        lastAt: item.queuedAt,
        reasons: [item.reason],
        merged: 0,
      };
      return copy(pending);
    }
    // 合并：同一时刻只保留一条待投递；理由取更高优先级，detail 只在更高优先级时替换。
    if (!pending.reasons.includes(item.reason)) pending.reasons.push(item.reason);
    const incoming = wakeReasonPriority(item.reason);
    const current = wakeReasonPriority(pending.reason);
    if (incoming >= current) {
      pending.reason = item.reason;
      if (item.detail) pending.detail = item.detail;
    } else if (item.detail && !pending.detail) {
      pending.detail = item.detail;
    }
    pending.lastAt = item.queuedAt;
    pending.merged += 1;
    return copy(pending);
  }

  /**
   * 决定这次要不要投递。纯函数，不改变内部状态。
   * @param {{now?:number, waiting?:boolean, turnActive?:boolean, blocked?:string, force?:boolean}} input
   * @returns {{action:'idle'|'wait'|'poke'|'drop'|'deliver', ageMs?:number, reason?:string, retryInMs?:number, pending?:object}}
   */
  function decide({ now = Date.now(), waiting = false, turnActive = false, blocked = '', force = false } = {}) {
    if (!pending) return { action: 'idle' };
    const ageMs = Math.max(0, now - pending.queuedAt);
    // 过期先丢：哪怕在忙/在等，也不投递一小时前的旧快照。手动叫醒给更长的窗口（10×）。
    const staleLimit = pending.reason === 'manual' ? settings.staleMs * 10 : settings.staleMs;
    if (ageMs > staleLimit) return { action: 'drop', reason: 'stale', ageMs, pending: copy(pending) };
    if (blocked) return { action: 'drop', reason: 'blocked', pending: copy(pending) };
    if (waiting) return { action: 'poke', ageMs, pending: copy(pending) };
    if (turnActive) return { action: 'wait', reason: 'turn-active', ageMs, pending: copy(pending) };
    // 手动叫醒不受 60 秒冷却限制；其他理由必须等冷却，避免连投。
    if (pending.reason === 'manual' || force === true) {
      return { action: 'deliver', ageMs, pending: copy(pending), bypass: pending.reason === 'manual' ? 'manual' : 'force' };
    }
    const sinceLast = lastDeliveredAt ? now - lastDeliveredAt : Number.POSITIVE_INFINITY;
    if (sinceLast < settings.coalesceMs) {
      return {
        action: 'wait',
        reason: 'coalesce',
        ageMs,
        retryInMs: Math.max(0, settings.coalesceMs - sinceLast),
        pending: copy(pending),
      };
    }
    return { action: 'deliver', ageMs, pending: copy(pending) };
  }

  function peek() {
    return copy(pending);
  }

  function take() {
    const item = copy(pending);
    pending = null;
    return item;
  }

  function clear() {
    const item = copy(pending);
    pending = null;
    return item;
  }

  function markDelivered({ at = Date.now(), reason = '' } = {}) {
    lastDeliveredAt = Number(at) || Date.now();
    lastDeliveredReason = String(reason ?? '');
    return lastDeliveredAt;
  }

  function snapshot() {
    return {
      pending: copy(pending),
      lastDeliveredAt,
      lastDeliveredReason,
      settings: { ...settings },
    };
  }

  function reset() {
    pending = null;
    seq = 0;
    lastDeliveredAt = 0;
    lastDeliveredReason = '';
    return snapshot();
  }

  return { enqueue, decide, peek, take, clear, markDelivered, snapshot, configure, reset };
}
