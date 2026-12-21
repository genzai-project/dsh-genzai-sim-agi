/**
 * @file src/conversation/engine.js
 * @role P74-S5 统一聊天引擎：纯状态机（无 I/O、无计时器；时钟/存储/投递由 runtime 注入）。
 * @exports DEFAULT_SILENCE_MS, MAX_FOLLOW_UPS, createState, normalizeState, silenceAnchor, silenceDeadlineAt,
 *          remainingSilenceMs, onInbound, beginWait, armLease, onDirected, scheduleFollowUp, cancelFollowUp,
 *          onClose, onSleep, evaluate, nextDeadlineAt
 *
 * 口径（P74 已拍板）：
 *  - 所有私聊/群统一：从「最后一条对方新入站」起算连续静默；没有入站则从本轮活跃/开始等待起算。
 *  - 角色自己发送、模型自己思考、定向事件都不重置「对方新入站」静默钟。
 *  - 任意新入站：重置静默钟、补发次数清零、撤销未到期的补发提醒。
 *  - 静默到期：直接静默结束（closed），不产生模型回合；补发到期：只是提醒她决定，不自动生成/发送内容。
 *  - 补发按「对方上次发言后」计数，最多 2 次；超限拒绝；到期时间必须早于静默到期。
 *  - 睡眠：只撤销补发定时与 active lease，不清队列、不结束等待；醒后由 runtime 重新分发。
 */
export const DEFAULT_SILENCE_MS = 5 * 60 * 1000;
export const MAX_FOLLOW_UPS = 2;
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;
export const MIN_FOLLOW_UP_MS = 1000;
export const MAX_SEEN_EVENT_IDS = 64;
export const MAX_QUEUE = 50;
export const MAX_SUMMARY_CHARS = 240;

const STATUSES = new Set(['idle', 'active', 'waiting', 'followup_due', 'closed']);

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
function text(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}
function copy(state) {
  return JSON.parse(JSON.stringify(state));
}

/**
 * 新会话初始状态（idle）。
 */
export function createState(input = {}) {
  const now = num(input.now);
  return {
    key: text(input.key, 200),
    channel: text(input.channel, 24),
    characterId: text(input.characterId, 80),
    status: 'idle',
    createdAt: now,
    updatedAt: now,
    activeSince: 0,
    lastInboundAt: 0,
    anchorAt: 0,
    silenceMs: positive(input.silenceMs, DEFAULT_SILENCE_MS),
    waitStartedAt: 0,
    waitDeadlineAt: 0,
    waitCount: 0,
    activeLeaseUntil: 0,
    followUpsSinceInbound: 0,
    followUpsTotal: 0,
    pendingFollowUp: null,
    lastFollowUpAt: 0,
    lastFollowUpDueAt: 0,
    lastCancelledFollowUpAt: 0,
    lastSleepAt: 0,
    revision: 0,
    closedAt: 0,
    closedReason: '',
    seenEventIds: [],
    queue: [],
    queueSeq: 0,
    lastSummary: '',
  };
}

/**
 * 损坏安全回退：任何不认识/坏掉的字段都归一成安全值；status 不认识 → idle。
 * 不抛异常。
 */
export function normalizeState(raw, { key = '', channel = '', characterId = '', silenceMs } = {}) {
  const base = createState({ key, channel, characterId, now: num(raw?.createdAt), silenceMs: silenceMs ?? DEFAULT_SILENCE_MS });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const out = { ...base };
  out.key = text(raw.key ?? base.key, 200);
  out.channel = text(raw.channel ?? base.channel, 24);
  out.characterId = text(raw.characterId ?? base.characterId, 80);
  out.status = STATUSES.has(raw.status) ? raw.status : 'idle';
  for (const field of [
    'createdAt', 'updatedAt', 'activeSince', 'lastInboundAt', 'anchorAt', 'waitStartedAt', 'waitDeadlineAt',
    'waitCount', 'activeLeaseUntil', 'followUpsSinceInbound', 'followUpsTotal', 'lastFollowUpAt',
    'lastFollowUpDueAt', 'lastCancelledFollowUpAt', 'lastSleepAt', 'revision', 'closedAt', 'queueSeq',
  ]) {
    out[field] = Math.max(0, Math.floor(Number(raw[field]) || 0));
  }
  out.silenceMs = positive(raw.silenceMs, base.silenceMs);
  out.closedReason = text(raw.closedReason, 60);
  out.lastSummary = text(raw.lastSummary, MAX_SUMMARY_CHARS);
  out.pendingFollowUp = raw.pendingFollowUp && typeof raw.pendingFollowUp === 'object' && num(raw.pendingFollowUp.dueAt) > 0
    ? {
      dueAt: num(raw.pendingFollowUp.dueAt),
      requestedAt: num(raw.pendingFollowUp.requestedAt),
      requestId: text(raw.pendingFollowUp.requestId, 80),
    }
    : null;
  out.seenEventIds = Array.isArray(raw.seenEventIds)
    ? raw.seenEventIds.map((id) => text(id, 120)).filter(Boolean).slice(-MAX_SEEN_EVENT_IDS)
    : [];
  out.queue = Array.isArray(raw.queue)
    ? raw.queue.filter((e) => e && typeof e === 'object' && text(e.kind, 24)).slice(-MAX_QUEUE).map((e) => ({
      id: text(e.id, 120),
      kind: text(e.kind, 24),
      at: num(e.at),
      source: text(e.source, 60),
      summary: text(e.summary, MAX_SUMMARY_CHARS),
    }))
    : [];
  return out;
}

/** 静默锚点：最后一条对方新入站；没有入站则是本轮活跃起点（activeSince）。 */
export function silenceAnchor(state) {
  return num(state?.anchorAt) || num(state?.lastInboundAt) || num(state?.activeSince) || 0;
}

export function silenceDeadlineAt(state) {
  const anchor = silenceAnchor(state);
  if (!anchor) return 0;
  return anchor + positive(state.silenceMs, DEFAULT_SILENCE_MS);
}

export function remainingSilenceMs(state, now) {
  const deadline = silenceDeadlineAt(state);
  if (!deadline) return 0;
  return Math.max(0, deadline - num(now));
}

/** 下一次需要 runtime 醒来的时间（等待截止 / 补发到期 / 静默到期 / lease 到期）。0 = 无。 */
export function nextDeadlineAt(state) {
  if (!state || state.status === 'closed' || state.status === 'idle') return 0;
  const candidates = [];
  const deadline = silenceDeadlineAt(state);
  if (deadline) candidates.push(deadline);
  if (state.status === 'waiting' && num(state.waitDeadlineAt)) candidates.push(num(state.waitDeadlineAt));
  if (num(state.activeLeaseUntil)) candidates.push(num(state.activeLeaseUntil));
  if (state.pendingFollowUp && num(state.pendingFollowUp.dueAt)) candidates.push(num(state.pendingFollowUp.dueAt));
  return candidates.length ? Math.min(...candidates) : 0;
}

function rememberEventId(next, eventId) {
  const id = text(eventId, 120);
  if (!id) return { duplicate: false, id: '' };
  const seen = next.seenEventIds || [];
  if (seen.includes(id)) return { duplicate: true, id };
  seen.push(id);
  if (seen.length > MAX_SEEN_EVENT_IDS) seen.splice(0, seen.length - MAX_SEEN_EVENT_IDS);
  next.seenEventIds = seen;
  return { duplicate: false, id };
}

function pushQueue(next, { kind, at, id = '', source = '', summary = '' }) {
  const entry = { id: id || `${kind}_${num(at)}_${next.queueSeq + 1}`, kind, at: num(at), source: text(source, 60), summary: text(summary, MAX_SUMMARY_CHARS) };
  next.queueSeq = (next.queueSeq || 0) + 1;
  next.queue.push(entry);
  if (next.queue.length > MAX_QUEUE) next.queue.splice(0, next.queue.length - MAX_QUEUE);
  return entry;
}

function touch(next, at) {
  next.updatedAt = Math.max(num(at), num(next.updatedAt));
  next.revision = (next.revision || 0) + 1;
}

/**
 * 对方新入站（或适配器同步到的入站）：
 *  - 重置静默锚点、清零补发计数、撤销未到期补发提醒、结束任何 active lease；
 *  - closed/idle 自动重开为 active；
 *  - 可选入队（deliver=true 时供等待/租赁唤回直接取用）。
 * 幂等：同一 eventId 重复调用不改变状态。
 */
export function onInbound(state, { at, eventId = '', summary = '', deliver = true } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  const seen = rememberEventId(next, eventId);
  if (seen.duplicate) return { state: next, changed: false, duplicate: true, roundStarted: false };
  const reopened = next.status === 'closed' || next.status === 'idle';
  if (reopened) {
    next.activeSince = now;
    next.closedAt = 0;
    next.closedReason = '';
  }
  next.status = 'active';
  next.lastInboundAt = now;
  next.anchorAt = now;
  next.waitDeadlineAt = 0;
  next.followUpsSinceInbound = 0;
  next.pendingFollowUp = null;
  next.lastSummary = text(summary, MAX_SUMMARY_CHARS);
  touch(next, now);
  if (deliver) pushQueue(next, { kind: 'inbound', at: now, id: seen.id || '', source: 'inbound', summary: text(summary, MAX_SUMMARY_CHARS) });
  return { state: next, changed: true, duplicate: false, roundStarted: reopened };
}

/**
 * 开始一次等待（角色主动调用等待工具）。
 * timeoutMs 是角色选择的更短等待；实际返回等待长度 = min(timeoutMs, 剩余静默预算)。
 * 静默锚点不因等待而重置（除非此前 idle 无锚点）。
 * closed 会话返回 terminal（不重开）。
 */
export function beginWait(state, { at, timeoutMs } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  if (next.status === 'closed') {
    return { state: next, terminal: true, code: 'CONVERSATION_CLOSED', waitMs: 0, deadlineAt: now, silenceDeadlineAt: silenceDeadlineAt(next), remainingSilenceMs: 0 };
  }
  if (next.status === 'idle' || !num(next.activeSince)) {
    next.activeSince = now;
    next.anchorAt = num(next.anchorAt) || now;
  }
  const silenceLeft = remainingSilenceMs(next, now);
  const requested = Math.min(Math.max(0, Number(timeoutMs) || silenceLeft), 24 * 3600 * 1000);
  const waitMs = silenceLeft > 0 ? Math.min(silenceLeft, Math.max(0, requested || silenceLeft)) : 0;
  next.status = 'waiting';
  next.waitStartedAt = now;
  next.waitCount = (next.waitCount || 0) + 1;
  next.waitDeadlineAt = now + waitMs;
  next.activeLeaseUntil = 0;
  // 模型进入等待时，之前排队的事件视为已交给它处理过（新事件在等待开始之后才入队）。
  next.queue = [];
  touch(next, now);
  return {
    state: next, terminal: waitMs <= 0, code: waitMs <= 0 ? 'SILENCE_EXPIRED' : '',
    waitMs, deadlineAt: now + waitMs, silenceDeadlineAt: silenceDeadlineAt(next), remainingSilenceMs: silenceLeft,
  };
}

/** 记 active lease（模型结束回合/工具返回后仍在活跃静默窗内）；不越过静默到期。 */
export function armLease(state, { at, leaseMs } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  const deadline = silenceDeadlineAt(next);
  if (next.status === 'closed' || next.status === 'idle' || !deadline || now >= deadline) {
    next.activeLeaseUntil = 0;
    return { state: next, changed: false, leaseUntil: 0 };
  }
  const until = Math.min(deadline, now + positive(leaseMs, DEFAULT_LEASE_MS));
  next.activeLeaseUntil = until;
  if (next.status === 'waiting' || next.status === 'followup_due') next.status = 'active';
  touch(next, now);
  return { state: next, changed: true, leaseUntil: until };
}

/**
 * 明确发给该聊天会话的定向事件（主循环/子系统/工作结果；不是对方入站）：
 *  - closed/idle 会话重开为 active（刷新锚点为 now，避免旧入站时间立刻到期）；
 *  - 不重置「对方入站」的补发计数；不撤销待到期补发提醒；
 *  - 入队等待投递。
 */
export function onDirected(state, { at, eventId = '', source = '', kind = 'directed', summary = '' } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  const seen = rememberEventId(next, eventId);
  if (seen.duplicate) return { state: next, changed: false, duplicate: true, reopened: false };
  const reopened = next.status === 'closed' || next.status === 'idle';
  if (reopened) {
    next.status = 'active';
    next.activeSince = now;
    next.anchorAt = now;
    next.closedAt = 0;
    next.closedReason = '';
    next.waitDeadlineAt = 0;
    next.activeLeaseUntil = 0;
  }
  next.lastSummary = text(summary || kind, MAX_SUMMARY_CHARS);
  touch(next, now);
  const entry = pushQueue(next, { kind: text(kind, 24) || 'directed', at: now, id: seen.id || '', source, summary });
  return { state: next, changed: true, duplicate: false, reopened, event: entry };
}

/**
 * 请求「afterMs 后若仍无新消息，叫醒我决定要不要补一句」。
 * 不生成任何内容。到期必须早于静默到期；次数按对方上次发言后计数，最多 2 次。
 */
export function scheduleFollowUp(state, { at, afterMs, requestId = '' } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  if (next.status === 'closed' || next.status === 'idle') {
    return { ok: false, code: 'CONVERSATION_CLOSED', state: next, error: '本轮对话已结束，不再安排补发提醒' };
  }
  if ((next.followUpsSinceInbound || 0) >= MAX_FOLLOW_UPS) {
    return { ok: false, code: 'FOLLOW_UP_LIMIT', state: next, error: `对方上次发言后已补发 ${MAX_FOLLOW_UPS} 次（上限），不再安排`, followUpsSinceInbound: next.followUpsSinceInbound, max: MAX_FOLLOW_UPS };
  }
  const after = Number(afterMs);
  if (!Number.isFinite(after) || after < MIN_FOLLOW_UP_MS) {
    return { ok: false, code: 'FOLLOW_UP_INVALID', state: next, error: `followUpAfterMs 必须是 >= ${MIN_FOLLOW_UP_MS} 的毫秒数` };
  }
  const rid = text(requestId, 80);
  if (next.pendingFollowUp && rid && next.pendingFollowUp.requestId === rid) {
    return { ok: true, state: next, dueAt: next.pendingFollowUp.dueAt, idempotent: true, remaining: MAX_FOLLOW_UPS - next.followUpsSinceInbound };
  }
  const deadline = silenceDeadlineAt(next);
  const dueAt = now + Math.round(after);
  if (!deadline || dueAt >= deadline) {
    return {
      ok: false, code: 'FOLLOW_UP_AFTER_SILENCE', state: next, error: '补发提醒必须早于本轮静默结束时间（5 分钟无新消息会自动结束，不会再叫醒）',
      dueAt, silenceDeadlineAt: deadline, remainingSilenceMs: Math.max(0, deadline - now),
    };
  }
  next.pendingFollowUp = { dueAt, requestedAt: now, requestId: rid };
  touch(next, now);
  return { ok: true, state: next, dueAt, remaining: MAX_FOLLOW_UPS - next.followUpsSinceInbound };
}

export function cancelFollowUp(state, { at } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  if (!next.pendingFollowUp) return { ok: false, code: 'NO_FOLLOW_UP', state: next };
  next.pendingFollowUp = null;
  next.lastCancelledFollowUpAt = now;
  touch(next, now);
  return { ok: true, state: next };
}

/** 显式结束（模型主动 close 或适配器关闭会话）。不补话、不再唤醒。 */
export function onClose(state, { at, reason = 'closed' } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  if (next.status === 'closed') return { state: next, changed: false };
  next.status = 'closed';
  next.closedAt = now;
  next.closedReason = text(reason, 60) || 'closed';
  next.pendingFollowUp = null;
  next.activeLeaseUntil = 0;
  next.waitDeadlineAt = 0;
  next.queue = [];
  touch(next, now);
  return { state: next, changed: true };
}

/** 睡眠：撤销补发定时、active lease；保留队列与等待状态（醒后恢复）。 */
export function onSleep(state, { at } = {}) {
  const now = num(at) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  let changed = false;
  if (next.pendingFollowUp) {
    next.pendingFollowUp = null;
    next.lastCancelledFollowUpAt = now;
    changed = true;
  }
  if (next.activeLeaseUntil) {
    next.activeLeaseUntil = 0;
    changed = true;
  }
  if (next.status === 'followup_due') { next.status = 'active'; changed = true; }
  next.lastSleepAt = now;
  if (changed) touch(next, now);
  return { state: next, changed, cancelledFollowUp: changed && num(next.lastCancelledFollowUpAt) === now };
}

/**
 * 到期判定（不投递、不调模型，只推进状态并返回本拍到期的逻辑事件）：
 *  - 静默到期 → closed + {type:'silence_expired'}（无模型事件）
 *  - 补发到期 → 消费 pendingFollowUp、计数 +1、入队 {kind:'follow_up_due'}
 * 同一拍内静默优先（补发到期时间被要求早于静默到期，正常不会撞）。
 */
export function evaluate(state, nowInput) {
  const now = num(nowInput) || num(state?.updatedAt);
  const next = copy(normalizeState(state));
  const events = [];
  if (next.status === 'closed' || next.status === 'idle') return { state: next, events };
  // 已过期的 active lease 当场清掉（避免计时器在同一时刻反复重排）。
  if (next.activeLeaseUntil && now >= next.activeLeaseUntil) next.activeLeaseUntil = 0;
  const deadline = silenceDeadlineAt(next);
  if (deadline && now >= deadline) {
    next.status = 'closed';
    next.closedAt = deadline;
    next.closedReason = 'silence';
    next.pendingFollowUp = null;
    next.activeLeaseUntil = 0;
    next.waitDeadlineAt = 0;
    next.queue = [];
    touch(next, deadline);
    events.push({ type: 'silence_expired', key: next.key, at: deadline });
    return { state: next, events };
  }
  const pending = next.pendingFollowUp;
  if (pending && num(pending.dueAt) > 0 && now >= num(pending.dueAt)) {
    next.pendingFollowUp = null;
    next.followUpsSinceInbound = Math.min(MAX_FOLLOW_UPS, (next.followUpsSinceInbound || 0) + 1);
    next.followUpsTotal = (next.followUpsTotal || 0) + 1;
    next.lastFollowUpAt = now;
    next.lastFollowUpDueAt = num(pending.dueAt);
    next.status = 'followup_due';
    if (next.activeLeaseUntil && now >= next.activeLeaseUntil) next.activeLeaseUntil = 0;
    touch(next, now);
    const entry = pushQueue(next, {
      kind: 'follow_up_due', at: num(pending.dueAt), id: `fu_${num(pending.dueAt)}`, source: 'follow_up',
      summary: `补发提醒（对方上次发言后第 ${next.followUpsSinceInbound}/${MAX_FOLLOW_UPS} 次）：若仍无新消息，你可以决定要不要补一句；内容由你定，不发也可以。`,
    });
    events.push({ type: 'follow_up_due', key: next.key, at: num(pending.dueAt), count: next.followUpsSinceInbound, max: MAX_FOLLOW_UPS, eventId: entry.id });
  }
  return { state: next, events };
}

/** 供工具/页面查看的只读摘要。 */
export function describeState(state) {
  const s = normalizeState(state);
  return {
    key: s.key, channel: s.channel, status: s.status, silenceMs: s.silenceMs,
    lastInboundAt: s.lastInboundAt || null, waitStartedAt: s.waitStartedAt || null,
    silenceDeadlineAt: silenceDeadlineAt(s) || null, activeLeaseUntil: s.activeLeaseUntil || null,
    followUpsSinceInbound: s.followUpsSinceInbound, maxFollowUps: MAX_FOLLOW_UPS, pendingFollowUpDueAt: s.pendingFollowUp?.dueAt ?? null,
    revision: s.revision, closedAt: s.closedAt || null, closedReason: s.closedReason || '',
    queued: s.queue.length,
  };
}
