/**
 * @file src/inner-history.js
 * @role 内心活动每日快照（只进页面、不进提示词）：同日去重覆盖、保留最近 90 天
 * @exports INNER_HISTORY_FILE, HISTORY_KEEP_DAYS, HISTORY_DEFAULT_DAYS, HISTORY_MIN_DAYS, HISTORY_MAX_DAYS,
 *          normalizeHistoryDays, localDateOf, historyEntry, normalizeHistoryEntry, parseHistoryLines,
 *          mergeHistoryEntries, serializeHistoryEntries, historyWindow
 * @depends ./inner-state.js（情绪/情感定义与取值范围）
 * @note 纯逻辑：不读文件、不写文件。文件读写与 90 天裁剪的落盘在 lib/inner-state.js。
 *       为什么是「同日覆盖」而不是追加：一天内可能写很多次内心，趋势图一天只要一个点。
 *       坏行（半个 JSON / 缺字段）一律跳过，不能因为历史文件坏了就让内心页/写入失败。
 * @ai 改这个文件前：① 日期一律用本地时区的 YYYY-MM-DD（页面按天看，不是 UTC 天）；
 *     ② 窗口过滤以「今天」为终点，取最近 days 天（含今天）；
 *     ③ 不要在这里写提示词内容——趋势只给页面看。
 */
import { EMOTION_DEFS, FEELING_DEFS } from './inner-state.js';

export const INNER_HISTORY_FILE = 'inner-history.jsonl';
/** 快照保留天数（裁剪口径）。 */
export const HISTORY_KEEP_DAYS = 90;
export const HISTORY_DEFAULT_DAYS = 7;
export const HISTORY_MIN_DAYS = 1;
export const HISTORY_MAX_DAYS = 90;

/** `days` 参数边界：空/坏值回默认 7，其余 clamp 到 1–90。 */
export function normalizeHistoryDays(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return HISTORY_DEFAULT_DAYS;
  return Math.min(HISTORY_MAX_DAYS, Math.max(HISTORY_MIN_DAYS, n));
}

function pad(number) {
  return String(number).padStart(2, '0');
}

/** 本地时区的日期键（趋势图按「她的今天」看）。 */
export function localDateOf(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function clamp(value, min, max, fallback = min) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function dateMs(date) {
  const text = String(date ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return NaN;
  const ms = Date.parse(`${text}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : NaN;
}

/**
 * 从内心状态取一天的一行快照：`{at, date, emotions:{id:value}, feelings:{id:value}}`。
 * 只存数值（档位文案由页面用当前 schema 现算），避免历史文件跟着文案改名漂移。
 */
export function historyEntry(state, { now = Date.now() } = {}) {
  const at = Number(now) || Date.now();
  const emotions = {};
  const base = state?.emotions?.base ?? {};
  for (const def of EMOTION_DEFS) {
    emotions[def.id] = clamp(base?.[def.id]?.value, 0, 1000, def.default ?? 300);
  }
  for (const item of Array.isArray(state?.emotions?.custom) ? state.emotions.custom : []) {
    const id = String(item?.id ?? '').trim();
    if (!id) continue;
    emotions[id] = clamp(item?.value, 0, 1000, 0);
  }
  const feelings = {};
  const feelingBase = state?.feelings?.base ?? {};
  for (const def of FEELING_DEFS) {
    feelings[def.id] = clamp(feelingBase?.[def.id], -10, 10, def.default ?? 0);
  }
  for (const item of Array.isArray(state?.feelings?.custom) ? state.feelings.custom : []) {
    const id = String(item?.id ?? '').trim();
    if (!id) continue;
    feelings[id] = clamp(item?.value, -10, 10, 0);
  }
  return { at: new Date(at).toISOString(), date: localDateOf(at), emotions, feelings };
}

function numberMap(raw, min, max) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [id, value] of Object.entries(raw)) {
    const key = String(id ?? '').trim();
    if (!key) continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    out[key] = Math.min(max, Math.max(min, Math.round(n)));
  }
  return out;
}

/** 单行归一：日期不合法/取值全坏 → null（调用方跳过）。 */
export function normalizeHistoryEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const date = String(raw.date ?? '').trim();
  if (!Number.isFinite(dateMs(date))) return null;
  const emotions = numberMap(raw.emotions, 0, 1000);
  const feelings = numberMap(raw.feelings, -10, 10);
  // 没有任何可用数值的行视为坏行（例如 emotions 全是 "NaN"），不要写进趋势。
  if (!emotions && !feelings) return null;
  if (!Object.keys(emotions ?? {}).length && !Object.keys(feelings ?? {}).length) return null;
  const atMs = Date.parse(String(raw.at ?? ''));
  const at = Number.isFinite(atMs) ? new Date(atMs).toISOString() : `${date}T00:00:00.000Z`;
  return { at, date, emotions: emotions ?? {}, feelings: feelings ?? {} };
}

/** 读 jsonl：空文本/坏行都不炸，返回能用的行。 */
export function parseHistoryLines(raw) {
  const text = String(raw ?? '');
  if (!text.trim()) return [];
  const out = [];
  for (const line of text.split('\n')) {
    const body = line.trim();
    if (!body) continue;
    let parsed;
    try { parsed = JSON.parse(body); } catch { continue; }
    const entry = normalizeHistoryEntry(parsed);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * 合并一天：同一天覆盖那一行（不追加），按日期升序，只留最近 keepDays 天。
 * @param {Array<object>} entries 已有的（可含重复日期/坏数据）
 * @param {object} entry 新的
 */
export function mergeHistoryEntries(entries, entry, { keepDays = HISTORY_KEEP_DAYS } = {}) {
  const next = normalizeHistoryEntry(entry);
  const byDate = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    const row = normalizeHistoryEntry(item);
    if (!row) continue;
    byDate.set(row.date, row);
  }
  if (next) byDate.set(next.date, next);
  const rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (!next || !rows.length) return rows;
  const keep = Math.max(1, Math.round(Number(keepDays) || HISTORY_KEEP_DAYS));
  const endMs = dateMs(next.date);
  const cutoff = endMs - (keep - 1) * 86400000;
  return rows.filter((row) => dateMs(row.date) >= cutoff).slice(-keep);
}

/** 序列化成 jsonl（一行一天）；空数组给空串。 */
export function serializeHistoryEntries(entries) {
  const rows = (Array.isArray(entries) ? entries : []).map(normalizeHistoryEntry).filter(Boolean);
  return rows.length ? `${rows.map((row) => JSON.stringify(row)).join('\n')}\n` : '';
}

/**
 * 取页面窗口：以今天为终点，最近 days 天（含今天），按日期升序。
 * 未来日期（时钟回拨/手改文件）丢掉，避免把图拉歪。
 * @param {Array<object>} entries
 * @param {{days?:number, now?:number}} [options]
 */
export function historyWindow(entries, { days = HISTORY_DEFAULT_DAYS, now = Date.now() } = {}) {
  const span = normalizeHistoryDays(days);
  const today = localDateOf(now);
  const endMs = dateMs(today);
  const cutoff = endMs - (span - 1) * 86400000;
  const byDate = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    const row = normalizeHistoryEntry(item);
    if (!row) continue;
    const ms = dateMs(row.date);
    if (ms < cutoff || ms > endMs) continue;
    byDate.set(row.date, row);
  }
  return [...byDate.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((row) => ({ date: row.date, emotions: row.emotions, feelings: row.feelings }));
}

/** 页面需要的维度标签：基础维度用中文名，历史里出现的自定义 id 原样给 id 当标签。 */
export function historyLabels(points = []) {
  const emotionIds = new Set(EMOTION_DEFS.map((def) => def.id));
  const feelingIds = new Set(FEELING_DEFS.map((def) => def.id));
  const extraEmotions = [];
  const extraFeelings = [];
  for (const point of Array.isArray(points) ? points : []) {
    for (const id of Object.keys(point?.emotions ?? {})) {
      if (!emotionIds.has(id)) { emotionIds.add(id); extraEmotions.push(id); }
    }
    for (const id of Object.keys(point?.feelings ?? {})) {
      if (!feelingIds.has(id)) { feelingIds.add(id); extraFeelings.push(id); }
    }
  }
  return {
    emotions: [
      ...EMOTION_DEFS.map((def) => ({ id: def.id, label: def.label })),
      ...extraEmotions.map((id) => ({ id, label: id })),
    ],
    feelings: [
      ...FEELING_DEFS.map((def) => ({ id: def.id, label: def.label })),
      ...extraFeelings.map((id) => ({ id, label: id })),
    ],
  };
}
