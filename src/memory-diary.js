/**
 * @file src/memory-diary.js
 * @role P77-FIX2 f3：日记真源判定 + 每日提醒计划（纯逻辑，只读；提醒文案只是字符串）
 * @exports DIARY_REMINDER_TEXT, diaryDayKey, readDiaryStatus, planDiaryReminder, diaryReminderText
 * @depends node:fs, node:path, ./memory-v2.js (memoryV2Paths/readArchivedIds), ./local-time.js
 * @note 「日记」的真源 = 长时记忆 `memory-v2/long-term/YYYY-MM.jsonl`（角色之家把长时层叫「日记」，
 *       提示词里也是「长时：像日记」）。判定口径：
 *       · 一天是否有日记 = 该本地自然日（配置时区）里有没有一条非迁移来源的长时记录；
 *       · 归档（数字生命卡）里的不算「今天写了」；迁移来源（source=migration）也不算；
 *       · 跨天按配置时区（默认 Asia/Shanghai）重新算，不看服务器时区；
 *       · 本模块只读，不写盘；提醒「每天最多一次」的去重由调用方（supervisor）记在子系统状态里。
 * @ai 改这个文件前：① 不要在这里写 data/；② 不要用 UTC 日期冒充本地日；③ 读不出时给 ok:false，别假装「没写」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { memoryV2Paths, readArchivedIds } from './memory-v2.js';
import { localDay, resolveTimezone, DEFAULT_TIMEZONE } from './local-time.js';

/** 每天没写日记时投给 ta 自己的提醒块（第一人称；不推给主人）。 */
export const DIARY_REMINDER_TEXT = [
  '【今天的日记】',
  '我今天还没写日记。',
  '今天结束前给自己写一条：客观经过 + 当时想法；记不清就说记不清，不要补写。',
  '写完用 home_memory_deep(action="add-long") 记下来；写的是我的日子，不用回给主人。',
].join('\n');

/** 某时刻在指定时区属于哪一天（YYYY-MM-DD）。 */
export function diaryDayKey(now = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  return localDay(now, timeZone || DEFAULT_TIMEZONE);
}

/** 月份键（YYYY-MM）前后偏移；只做字符串/月历运算，不受时区影响。 */
function shiftMonth(monthKey, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(monthKey ?? ''));
  if (!m) return '';
  const date = new Date(Number(m[1]), Number(m[2]) - 1 + Number(delta || 0), 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function parseLines(text) {
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    try { out.push(JSON.parse(raw)); } catch { /* 坏行跳过，不让一行坏掉整天的判定 */ }
  }
  return out;
}

/**
 * 读「今天有没有日记」。只读长时层当前月 ±1 个月的 jsonl（覆盖时区跨月边界）。
 * @param {string} characterDir
 * @param {{now?:number, timeZone?:string}} [options]
 * @returns {{ok:boolean, day:string, timeZone:string, written:boolean, count:number, latestAt:string, ids:string[], error?:string}}
 */
export function readDiaryStatus(characterDir, { now = Date.now(), timeZone = '' } = {}) {
  const tz = resolveTimezone({ timezone: timeZone });
  const day = diaryDayKey(now, tz);
  const base = { ok: true, day, timeZone: tz, written: false, count: 0, latestAt: '', ids: [] };
  const dir = String(characterDir ?? '').trim();
  const longDir = dir ? memoryV2Paths(dir).longDir : '';
  if (!longDir || !fs.existsSync(longDir)) return base;
  let archived = [];
  try { archived = readArchivedIds(dir) || []; } catch { archived = []; }
  const archivedSet = new Set(archived.map((id) => String(id)));
  const month = day.slice(0, 7);
  const files = [month, shiftMonth(month, -1), shiftMonth(month, 1)]
    .filter((name) => /^\d{4}-\d{2}$/.test(name))
    .map((name) => path.join(longDir, `${name}.jsonl`));
  let latestAt = '';
  let latestMs = -Infinity;
  const ids = [];
  try {
    for (const file of files) {
      if (!fs.existsSync(file)) continue;
      for (const raw of parseLines(fs.readFileSync(file, 'utf8'))) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const at = String(raw.at ?? '').trim();
        const atMs = Date.parse(at);
        if (!Number.isFinite(atMs)) continue;
        if (diaryDayKey(atMs, tz) !== day) continue;
        if (String(raw.source ?? '') === 'migration') continue; // 旧数据迁移不是今天写的日记
        if (archivedSet.has(String(raw.id ?? ''))) continue; // 已归档（数字生命卡）不算
        base.count += 1;
        ids.push(String(raw.id ?? ''));
        if (atMs > latestMs) { latestMs = atMs; latestAt = at; }
      }
    }
  } catch (error) {
    return { ...base, ok: false, error: String(error?.message ?? error), written: false, count: 0, latestAt: '', ids: [] };
  }
  return { ...base, written: base.count > 0, latestAt, ids };
}

/**
 * 今天要不要提醒 ta 写日记（纯计划；不投递、不写盘）。
 * @param {{characterDir?:string, lastReminderDay?:string, now?:number, timeZone?:string, enabled?:boolean}} [options]
 * @returns {{due:boolean, reason:string, day:string, status:object|null}}
 */
export function planDiaryReminder({
  characterDir = '', lastReminderDay = '', now = Date.now(), timeZone = '', enabled = true,
} = {}) {
  const tz = resolveTimezone({ timezone: timeZone });
  const day = diaryDayKey(now, tz);
  if (enabled !== true) return { due: false, reason: 'disabled', day, status: null };
  if (!String(characterDir ?? '').trim()) return { due: false, reason: 'no-character', day, status: null };
  if (String(lastReminderDay ?? '').trim() === day) return { due: false, reason: 'already-reminded', day, status: null };
  const status = readDiaryStatus(characterDir, { now, timeZone: tz });
  if (!status.ok) return { due: false, reason: 'read-error', day, status };
  if (status.written) return { due: false, reason: 'written', day, status };
  return { due: true, reason: 'missing', day, status };
}

/** 提醒块（第一人称对 ta 自己说；不含任何主人可见弹窗语义）。 */
export function diaryReminderText() {
  return DIARY_REMINDER_TEXT;
}