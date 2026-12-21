/**
 * @file src/subsystems/main-wait.js
 * @role P74-R6 主循环 wait 事件化的纯辅助：模式/超时兼容归一、信箱筛选（合并项不叫醒）、
 *       poke 理由 → 合法 wait 事件映射。不读盘/不读环境/无定时器。
 * @exports MAIN_WAIT_EVENTS, MAIN_WAIT_MODES, MAIN_WAIT_POLL_MS, MAIN_WAIT_TIMEOUT,
 *          clampMainWaitTimeoutMs, normalizeMainWaitMode, resolveMainWaitMode,
 *          isMainWakeMailboxItem, selectWakeMailbox, mainWakePokeEvent
 * @depends 仅标准库
 * @note timeoutMs 只是旧参数兼容与可观测字段，不再是“到点返回给模型”的期限；
 *       wait 只在真实事件（目录 active 项）返回。lease 是回退模式的登记回执（不是事件源）。
 * @ai 新增 wait 返回事件：先在 src/role-runtime/event-catalog.js 登记 + WAIT_EVENT_EVENT_IDS，
 *     并同步 scripts/test-role-architecture.mjs 的集合断言。
 */

/** wait 可能返回给模型/HTTP 的帧名（不含已退场的 timeout/heartbeat/memory/manual）。 */
export const MAIN_WAIT_EVENTS = Object.freeze([
  'owner-code', 'console', 'request', 'command', 'memory-forget', 'mailbox', 'owner-wake', 'alarm', 'rhythm', 'lease',
]);

/** events = 长轮询事件直达（默认）；lease = 等待租约回退（登记后本轮收尾，宿主真实事件唤回同一会话）。 */
export const MAIN_WAIT_MODES = Object.freeze(['events', 'lease']);
export const MAIN_WAIT_POLL_MS = 500;
export const MAIN_WAIT_TIMEOUT = Object.freeze({ min: 5000, max: 600000, fallback: 300000, default: 300000 });

/** 旧 timeoutMs 参数兼容：仍夹在 5000–600000 并记录到 state.mainWaitTimeoutMs（仅观测）。 */
export function clampMainWaitTimeoutMs(value) {
  const n = Number(value);
  const raw = Number.isFinite(n) && n > 0 ? n : MAIN_WAIT_TIMEOUT.default;
  return Math.max(MAIN_WAIT_TIMEOUT.min, Math.min(MAIN_WAIT_TIMEOUT.max, raw));
}

export function normalizeMainWaitMode(value) {
  const v = String(value ?? '').trim().toLowerCase();
  return (v === 'lease' || v === 'lease-first' || v === 'lease-only') ? 'lease' : 'events';
}

/** 配置优先、环境变量次之（调用方把值传进来，本模块不读 process.env/config）。 */
export function resolveMainWaitMode({ configValue = '', envValue = '' } = {}) {
  const env = String(envValue ?? '').trim();
  if (env) return normalizeMainWaitMode(env);
  return normalizeMainWaitMode(configValue);
}

/**
 * 一条 unread 信箱是否足以叫醒主循环：
 *  - from=supervisor 的是内部系统通知（自动续接用尽 / 记忆整理草稿待审）→ 目录标 merge，不叫醒；
 *  - 其它（qq/wechat/bili/work/记忆申请待转交等明确留言）→ 叫醒。
 */
export function isMainWakeMailboxItem(item) {
  if (!item || typeof item !== 'object') return false;
  const from = String(item.from ?? '').trim();
  if (!from) return false;
  if (from === 'supervisor' || from === 'memory-consolidation') return false;
  const text = String(item.text ?? '');
  if (/^(自动续接已用完|整理草稿\s)/.test(text.trim())) return false;
  return true;
}

/**
 * 从 unread 列表里挑出可叫醒项与水位（只按可叫醒项推进，避免系统通知把水位顶过去）。
 * @param {Array} items listMailbox(...).items
 * @param {{after?:number}} [options] 已见水位（epoch ms）
 * @returns {{items:Array, newestAt:number, total:number}}
 */
export function selectWakeMailbox(items, { after = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const seen = Number(after) || 0;
  const eligible = [];
  let newestAt = 0;
  for (const item of list) {
    if (!isMainWakeMailboxItem(item)) continue;
    const at = Date.parse(String(item.at ?? '')) || 0;
    newestAt = Math.max(newestAt, at);
    if (at > seen) eligible.push(item);
  }
  eligible.sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  return { items: eligible, newestAt, total: list.length };
}

/**
 * 宿主 poke（state.mainWakeAt + state.mainWakeReason）→ wait 返回的合法帧名：
 *  - manual → owner-wake（仅主人控制面「立刻唤醒」受权入口）
 *  - plan   → alarm（旧 plan-alarms 到点，目录 alarm.due active；R7 并入统一闹铃）
 *  - rhythm-self / rhythm-active → rhythm（P74-R11 主循环专属节律心跳；帧里带 kind/detail 节律包）
 *  - 其它（heartbeat/tick/think/self/intent/resume/offline-resume/watchdog/startup/…）→ ''（不返回）
 */
export function mainWakePokeEvent(reason) {
  const r = String(reason ?? '').trim();
  if (r === 'manual') return 'owner-wake';
  if (r === 'plan') return 'alarm';
  if (r === 'rhythm-self' || r === 'rhythm-active') return 'rhythm';
  return '';
}
