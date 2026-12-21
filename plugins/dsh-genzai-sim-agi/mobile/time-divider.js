/**
 * @file mobile/time-divider.js
 * @role P65-R7 聊天时间分段（纯逻辑，不碰 DOM）：与上一条间隔 ≥5 分钟才出现时刻；
 *       跨天用「今天 / 昨天 / M 月 D 日」+ 时刻；同一分钟不重复；同人连发收紧间距。
 * @exports DIVIDER_GAP_MS, dayKeyOf, dayTextOf, clockOf, dividerFor, isSameSender, isGrouped
 * @deps 无（只读入参；now 由调用方注入，测试可固定）
 * @note ① 这是私聊与群聊共用的同一份判定，不要在页面里再写一套「差几分钟」；
 *       ② 返回的 text 只用于 textContent，不含 HTML；③ 时间解析失败就按「无上一条」处理，
 *       宁可多显示一次分段，也不把不同天并在一起。
 */

/** 两条消息间隔 ≥5 分钟才显示时刻（与计划 §1 第 8 条一致）。 */
export const DIVIDER_GAP_MS = 5 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 任意时间值 → 毫秒时间戳；解析不出来返回 0。 */
export function timeOf(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : 0;
  }
  const n = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function localMidnight(value) {
  const date = new Date(timeOf(value));
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 本地日期键 `YYYY-MM-DD`（跨天判断用；不用 UTC，免得夜里跨错）。 */
export function dayKeyOf(value) {
  const ms = timeOf(value);
  if (!ms) return '';
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 「今天 / 昨天 / M 月 D 日」（以 now 为准；now 可注入）。 */
export function dayTextOf(value, now = Date.now()) {
  const ms = timeOf(value);
  if (!ms) return '';
  const date = new Date(ms);
  const today = localMidnight(now);
  const day = localMidnight(ms);
  const diff = Math.round((today - day) / DAY_MS);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

/** HH:MM（本地时区；解析失败返回空串）。 */
export function clockOf(value) {
  const ms = timeOf(value);
  if (!ms) return '';
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * 与上一条消息之间要不要插一条时间分段。
 *
 * 规则：
 *   · 第一条消息 → 显示「今天 20:04」；
 *   · 跨天 → 显示「今天 / 昨天 / M 月 D 日」+ 时刻；
 *   · 同一天但间隔 ≥5 分钟 → 只显示时刻；
 *   · 同一天且间隔 <5 分钟 / 同一分钟 → 不显示（不重复）。
 *
 * @param {{at?:string|number|Date}|null} previous 上一条消息（可为空）
 * @param {{at?:string|number|Date}|null} current 当前消息
 * @param {number} [now] 判断「今天/昨天」的基准（测试注入）
 * @returns {{show:boolean, kind:string, day:string, clock:string, text:string, crossDay:boolean, gapMs:number}}
 */
export function dividerFor(previous, current, now = Date.now()) {
  const at = timeOf(current?.at);
  const empty = { show: false, kind: '', day: '', clock: '', text: '', crossDay: false, gapMs: 0 };
  if (!at) return empty;
  const clock = clockOf(at);
  const day = dayTextOf(at, now);
  const prev = timeOf(previous?.at);
  if (!prev) {
    return { show: true, kind: 'day', day, clock, text: `${day} ${clock}`.trim(), crossDay: true, gapMs: 0 };
  }
  const gapMs = at - prev;
  const crossDay = dayKeyOf(prev) !== dayKeyOf(at) || gapMs < 0;
  if (crossDay) {
    return { show: true, kind: 'day', day, clock, text: `${day} ${clock}`.trim(), crossDay: true, gapMs };
  }
  if (gapMs >= DIVIDER_GAP_MS) {
    return { show: true, kind: 'time', day, clock, text: clock, crossDay: false, gapMs };
  }
  return { ...empty, day, clock, gapMs };
}

/** 同一个人：私聊看 role，群聊再看 characterId / name（主人没有说话人 id）。 */
export function isSameSender(previous, current) {
  if (!previous || !current) return false;
  if (String(previous.role || '') !== String(current.role || '')) return false;
  const role = String(current.role || '');
  if (role === 'owner') return true;
  const left = String(previous.characterId || previous.name || '');
  const right = String(current.characterId || current.name || '');
  return left !== '' && left === right;
}

/**
 * 同人连发（间隔 <5 分钟且同一天）→ 间距收紧；头像仍每条都显示，只压缩上下留白。
 * 参数与 dividerFor 一致。
 */
export function isGrouped(previous, current, now = Date.now()) {
  if (!previous || !current) return false;
  if (!isSameSender(previous, current)) return false;
  const prev = timeOf(previous.at);
  const at = timeOf(current.at);
  if (!prev || !at || at < prev) return false;
  if (dayKeyOf(prev) !== dayKeyOf(at)) return false;
  if (at - prev >= DIVIDER_GAP_MS) return false;
  if (!dividerFor(previous, current, now).show) return true;
  return false;
}
