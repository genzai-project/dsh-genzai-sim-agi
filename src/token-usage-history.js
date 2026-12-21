/**
 * @file src/token-usage-history.js
 * @role 每日用量历史：追加 / 同日覆盖 / 90 天裁剪 / 把今天实时用量叠成视图
 * @exports HISTORY_VERSION, HISTORY_RETENTION_DAYS, emptyHistory, normalizeHistory,
 *          recordDay, pickDays, withToday
 * @depends ./token-budget.js
 * @note 纯逻辑、无 IO、无时间依赖（`now` 由调用方传入）；只存每天各分项与合计，
 *       不存会话明细，也不写盘。
 */
import { CATEGORY_SCOPES, localDayKey, normalizeUsage } from './token-budget.js';

export const HISTORY_VERSION = 1;
/** 历史保留天数（超出的丢最旧的一天）。 */
export const HISTORY_RETENTION_DAYS = 90;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function sortByDay(days) {
  return days.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
}

function trimDays(days, limit) {
  if (days.length <= limit) return days;
  return days.slice(days.length - limit);
}

function recordOf(day, usage, at) {
  const normalized = normalizeUsage(usage);
  const out = { day, at: Number(at) || 0 };
  for (const scope of CATEGORY_SCOPES) out[scope] = normalized[scope];
  out.total = normalized.total;
  return out;
}

function isZero(record) {
  return !record || (record.total.cost <= 0 && record.total.tokens <= 0);
}

export function emptyHistory() {
  return { version: HISTORY_VERSION, updatedAt: 0, days: [] };
}

/**
 * 归一化历史文件：丢掉坏的/空白的日子，同日只留最后一条，按日期升序，裁到 90 天。
 * 缺字段（老文件没有 main/work）按 0 处理，不报错。
 */
export function normalizeHistory(input) {
  const out = emptyHistory();
  if (!input || typeof input !== 'object' || !Array.isArray(input.days)) return out;
  out.updatedAt = Number(input.updatedAt) || 0;
  const map = new Map();
  for (const item of input.days) {
    if (!item || typeof item.day !== 'string' || !DAY_PATTERN.test(item.day)) continue;
    const record = recordOf(item.day, item, item.at);
    if (isZero(record)) continue;
    map.set(item.day, record);
  }
  out.days = trimDays(sortByDay([...map.values()]), HISTORY_RETENTION_DAYS);
  return out;
}

/**
 * 记一天（同一天再记就覆盖）。空白的一天（全 0 且之前没有记录）不写，
 * 避免把「那天没开 DSH」写成一根 0 柱子。
 */
export function recordDay(history, { day = '', usage = null, at = Date.now() } = {}) {
  const base = normalizeHistory(history);
  const key = String(day || '').trim();
  if (!DAY_PATTERN.test(key)) return base;
  const record = recordOf(key, usage, at);
  const existed = base.days.some((item) => item.day === key);
  if (!existed && isZero(record)) return base;
  const days = base.days.filter((item) => item.day !== key);
  days.push(record);
  base.days = trimDays(sortByDay(days), HISTORY_RETENTION_DAYS);
  base.updatedAt = Number(at) || Date.now();
  return base;
}

/** 最近 N 天（含今天），升序；N 夹在 1..90。 */
export function pickDays(history, limit = 30) {
  const normalized = normalizeHistory(history);
  const n = Math.max(1, Math.min(HISTORY_RETENTION_DAYS, Math.floor(Number(limit)) || 30));
  return normalized.days.slice(-n);
}

/** 只读视图：把今天的实时用量叠进历史（不写盘，供页面/接口用）。 */
export function withToday(history, usage, { day = localDayKey(), at = Date.now() } = {}) {
  return normalizeHistory(recordDay(history, { day, usage, at }));
}
