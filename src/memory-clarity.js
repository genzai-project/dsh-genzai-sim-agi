/**
 * @file src/memory-clarity.js
 * @role 记忆清晰度：短时每天 −1、长时每 7 天 −1、主动读 +1（每组/条每天一次），0 = 遗忘
 * @exports CLARITY_MAX, CLARITY_MIN, localDayKey, startOfLocalDay, daysBetweenLocal,
 *          normalizeWakeDays, awakeDaysSince, normalizeClarityEntry, decayEntry,
 *          applyReadBonus, effectiveClarity, clarityValueFor, initialShortClarity,
 *          initialLongClarity, clampClarity
 * @depends 无（纯函数；不要在这里读文件/写日志）
 * @note 清晰度只记“值 + 上次衰减日 + 上次读加成日”；是否归档由调用方决定。
 *       P36 保底：decayEntry 传 `wakeDays` + `useWakeDays:true` 时，只按“角色醒过的日子”算衰减；
 *       当天没醒、或整段没醒，清晰度保持不变（不会拿日历天数补扣）。
 * @ai 改这里前：① 短时 1 天、长时 7 天的周期不要混；② 同一天重复读不加；
 *     ③ 0 分不是删除，是“归档到数字生命卡”的信号；④ wakeDays 只认本地自然日。
 */


export const CLARITY_MAX = 10;
export const CLARITY_MIN = 0;
export const DAY_MS = 24 * 3600_000;

export function clampClarity(value, fallback = CLARITY_MAX) {
  const n = Number(value);
  if (!Number.isFinite(n)) return Math.max(CLARITY_MIN, Math.min(CLARITY_MAX, Math.round(Number(fallback) || CLARITY_MAX)));
  return Math.max(CLARITY_MIN, Math.min(CLARITY_MAX, Math.round(n)));
}

/** 本地自然日 key：YYYY-MM-DD。 */
export function localDayKey(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 本地零点毫秒。 */
export function startOfLocalDay(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : NaN;
}

/** 两个时间点之间过了几个完整本地自然日（to 晚于 from 时为正）。 */
export function daysBetweenLocal(from, to) {
  const a = toMs(from);
  const b = toMs(to);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  const fromDay = startOfLocalDay(a);
  const toDay = startOfLocalDay(b);
  return Math.floor((toDay - fromDay) / DAY_MS);
}

/**
 * 醒着的日子：只留本地自然日 key，去重、升序、最近 keepDays 天。
 * 传 null/坏值 → []，调用方据此决定是否退回日历衰减。
 */
export function normalizeWakeDays(raw, { now = Date.now(), keepDays = 90 } = {}) {
  const set = new Set();
  if (Array.isArray(raw)) {
    for (const value of raw) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) set.add(String(value));
    }
  }
  const cutoff = localDayKey(Number(now) - Math.max(1, Number(keepDays) || 90) * DAY_MS);
  return [...set].filter((day) => day >= cutoff).sort();
}

/** decayedAt 之后、今天（含）之前，角色醒过的日子。 */
export function awakeDaysSince(decayedAt, now, wakeDays) {
  const fromMs = typeof decayedAt === 'number' ? decayedAt : Date.parse(String(decayedAt ?? ''));
  const from = localDayKey(Number.isFinite(fromMs) ? fromMs : now);
  const today = localDayKey(now);
  return normalizeWakeDays(wakeDays, { now }).filter((day) => day > from && day <= today);
}


function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
}

/** 统一成 { value, decayedAt, lastReadDay }；旧/坏数据不崩。 */
export function normalizeClarityEntry(raw, { now = Date.now(), since = now } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const sinceMs = toMs(since);
  const fallbackAt = Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : iso(now);
  const decayedMs = toMs(src.decayedAt);
  const decayedAt = Number.isFinite(decayedMs) ? new Date(decayedMs).toISOString() : fallbackAt;
  return {
    value: clampClarity(src.value, CLARITY_MAX),
    decayedAt,
    lastReadDay: /^\d{4}-\d{2}-\d{2}$/.test(String(src.lastReadDay ?? '')) ? String(src.lastReadDay) : '',
  };
}

/**
 * 按周期衰减；保留不足一个周期的余量。
 * 传 `wakeDays` + `useWakeDays:true` 时只数“醒过的日子”：没醒的日子不扣，也不再补扣。
 * @param {object} raw
 * @param {{now?:number, periodDays?:number, wakeDays?:string[], useWakeDays?:boolean}} options
 */
export function decayEntry(raw, { now = Date.now(), periodDays = 1, wakeDays = null, useWakeDays = false } = {}) {
  const entry = normalizeClarityEntry(raw, { now });
  const period = Math.max(1, Math.round(Number(periodDays) || 1));
  if (useWakeDays) {
    const days = awakeDaysSince(entry.decayedAt, now, wakeDays);
    if (days.length < period) return entry;
    const steps = Math.floor(days.length / period);
    const consumedDay = days[steps * period - 1];
    const nextAt = new Date(startOfLocalDay(Date.parse(`${consumedDay}T00:00:00`))).toISOString();
    return { ...entry, value: clampClarity(entry.value - steps), decayedAt: nextAt };
  }
  const days = daysBetweenLocal(entry.decayedAt, now);
  if (days < period) return entry;
  const steps = Math.floor(days / period);
  const nextValue = clampClarity(entry.value - steps);
  // 从 decayedAt 的本地零点往前走 steps × period 天，保留余量；不让“今天读过”重置衰减基准。
  const baseDay = startOfLocalDay(Date.parse(entry.decayedAt));
  const nextAt = new Date(baseDay + steps * period * DAY_MS).toISOString();
  return { ...entry, value: nextValue, decayedAt: nextAt };
}

/** 主动读 +1；同一本地自然日只加一次；封顶 10。 */
export function applyReadBonus(raw, { now = Date.now(), periodDays = 1, wakeDays = null, useWakeDays = false } = {}) {
  const decayed = decayEntry(raw, { now, periodDays, wakeDays, useWakeDays });
  const day = localDayKey(now);
  if (decayed.lastReadDay === day) return decayed;
  return { ...decayed, value: clampClarity(decayed.value + 1), lastReadDay: day };
}

/** 只算有效值，不写盘。 */
export function effectiveClarity(raw, { now = Date.now(), periodDays = 1, wakeDays = null, useWakeDays = false } = {}) {
  return decayEntry(raw, { now, periodDays, wakeDays, useWakeDays }).value;
}

/**
 * 取某条记忆的当前清晰度；没有 clarity 记录时按“从 since 开始一直是 10”倒推。
 * @param {object|null} raw
 * @param {{since?:number|string, now?:number, periodDays?:number, wakeDays?:string[], useWakeDays?:boolean}} options
 */
export function clarityValueFor(raw, { since = Date.now(), now = Date.now(), periodDays = 1, wakeDays = null, useWakeDays = false } = {}) {
  const base = raw && typeof raw === 'object'
    ? raw
    : { value: CLARITY_MAX, decayedAt: iso(since), lastReadDay: '' };
  return effectiveClarity(base, { now, periodDays, wakeDays, useWakeDays });
}

/** 旧短时迁移：新规则 10 − 过去天数。 */
export function initialShortClarity(lastAt, now = Date.now()) {
  return clampClarity(CLARITY_MAX - Math.max(0, daysBetweenLocal(lastAt, now)));
}

/** 旧长时迁移：新规则 10 − 每满 7 天 1。 */
export function initialLongClarity(at, now = Date.now()) {
  return clampClarity(CLARITY_MAX - Math.floor(Math.max(0, daysBetweenLocal(at, now)) / 7));
}
