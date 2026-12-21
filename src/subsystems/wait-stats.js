/**
 * @file src/subsystems/wait-stats.js
 * @role P54-R2 主循环 wait/唤醒计数（纯逻辑）：日切、按事件来源分类、超时/错误分账
 * @exports WAIT_SOURCES, localDayString, emptyWaitStats, normalizeWaitStats, applyWaitStat,
 *          waitStatsForDay
 * @depends (仅标准库)
 * @note 只做形状与计数，不读写文件；持久化由调用方走 patchSubsystemState（写失败要吞掉，
 *       不能因为指标写不进去影响 wait 本身）。
 * @ai 改这个文件前：① 口径固定为「wakes 只计真实事件」，timeout/error 各记各的账，
 *     不要为了「看起来有数」把 timeout 也算成被叫醒；② 事件名来自桥接 wait 的 event 字段，
 *     记忆遗忘实际发的是 `memory-forget`，归到 schema 里的 `forget`。
 */

/** 计数器里预置的来源（未知来源也会补键，不丢数据）。 */
export const WAIT_SOURCES = Object.freeze([
  'console', 'command', 'memory', 'heartbeat', 'mailbox', 'request', 'forget', 'owner-code', 'manual',
]);

/** 本机日期 YYYY-MM-DD（日切口径与心跳/用量一致，用本地时区）。 */
export function localDayString(now = Date.now()) {
  const d = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(d.getTime())) {
    const fallback = new Date();
    return `${fallback.getFullYear()}-${String(fallback.getMonth() + 1).padStart(2, '0')}-${String(fallback.getDate()).padStart(2, '0')}`;
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function text(value, max = 40) {
  return String(value ?? '').trim().slice(0, max);
}

/** 当天零值。 */
export function emptyWaitStats(day = localDayString()) {
  const bySource = {};
  for (const key of WAIT_SOURCES) bySource[key] = 0;
  return {
    day: String(day),
    calls: 0,
    wakes: 0,
    timeouts: 0,
    errors: 0,
    manualWakes: 0,
    bySource,
    lastWakeSource: '',
    lastWaitMs: 0,
    lastTimeoutAt: 0,
    updatedAt: 0,
  };
}

/**
 * 收敛成安全形状；跨天直接返回新一天的零值（日切）。
 * @param {object} raw state.mainWaitStats
 * @param {{day?:string}} [options]
 */
export function normalizeWaitStats(raw, { day = localDayString() } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const stats = emptyWaitStats(day);
  if (String(src.day ?? '') !== String(day)) return stats;
  stats.calls = count(src.calls);
  stats.wakes = count(src.wakes);
  stats.timeouts = count(src.timeouts);
  stats.errors = count(src.errors);
  stats.manualWakes = count(src.manualWakes);
  stats.lastWakeSource = text(src.lastWakeSource, 40);
  stats.lastWaitMs = count(src.lastWaitMs);
  stats.lastTimeoutAt = count(src.lastTimeoutAt);
  stats.updatedAt = count(src.updatedAt);
  const bySource = src.bySource && typeof src.bySource === 'object' && !Array.isArray(src.bySource)
    ? src.bySource
    : {};
  for (const [key, value] of Object.entries(bySource)) {
    const name = text(key, 40);
    if (!name) continue;
    stats.bySource[name] = count(value);
  }
  return stats;
}

/** 事件名归一：记忆遗忘在桥接里是 `memory-forget`，schema 里记 `forget`。 */
function sourceOf(event) {
  const name = text(event, 40) || 'unknown';
  if (name === 'memory-forget') return 'forget';
  // P74-R6：owner-wake（主人「立刻唤醒」）沿用 manual 指标桶；alarm 单独计。
  if (name === 'owner-wake') return 'manual';
  return name;
}

/**
 * 记一次 wait。
 * @param {object} raw 现有 state.mainWaitStats
 * @param {{kind?:'call'|'event', event?:string, waitingMs?:number, timeoutMs?:number,
 *          now?:number, day?:string, ok?:boolean}} entry
 *   kind=call：进入 wait（calls+1，可记本次 timeoutMs）；
 *   kind=event：一次 wait 返回（按 event 分账）。
 * @returns {object} 新 stats（不修改入参）
 */
export function applyWaitStat(raw, entry = {}) {
  const now = Number.isFinite(Number(entry.now)) ? Number(entry.now) : Date.now();
  const day = String(entry.day ?? localDayString(now));
  const stats = normalizeWaitStats(raw, { day });
  const waitingMs = Math.max(0, Math.round(Number(entry.waitingMs) || 0));
  if (String(entry.kind ?? 'event') === 'call') {
    stats.calls += 1;
    stats.updatedAt = now;
    return stats;
  }
  const event = String(entry.event ?? '').trim();
  const source = sourceOf(event);
  if (event === 'timeout') {
    // 超时不算「被叫醒」：否则 wakes 永远等于 calls，指标就废了。
    stats.timeouts += 1;
    stats.lastTimeoutAt = now;
    stats.lastWaitMs = waitingMs;
  } else if (event === 'lease') {
    // P74-R6：等待租约回执（登记后本轮收尾）不是被叫醒，也不计超时。
    stats.lastWaitMs = waitingMs;
  } else if (event === 'error' || entry.ok === false) {
    stats.errors += 1;
    stats.lastWaitMs = waitingMs;
  } else if (event) {
    stats.wakes += 1;
    stats.bySource[source] = count(stats.bySource[source]) + 1;
    stats.lastWakeSource = source;
    stats.lastWaitMs = waitingMs;
    if (source === 'manual') stats.manualWakes += 1;
  }
  stats.updatedAt = now;
  return stats;
}

/** 读一份 stats 并保证是「今天」的（给只读展示用，不做写入）。 */
export function waitStatsForDay(raw, { now = Date.now() } = {}) {
  return normalizeWaitStats(raw, { day: localDayString(now) });
}
