/**
 * @file src/local-time.js
 * @role 统一本地时间：所有提示词/状态都带时区，避免模型把 UTC 当本地。
 * @exports DEFAULT_TIMEZONE, resolveTimezone, localParts, localTimeBlock,
 *          formatLocal, localIso, localDay
 * @deps 无（只用 Intl）
 * @ai 改这个文件前：① 默认时区必须是 Asia/Shanghai；② 非法时区回退，不抛；
 *     ③ 输出格式稳定，测试用固定时间戳锁住。
 */

export const DEFAULT_TIMEZONE = 'Asia/Shanghai';

const WEEKDAYS = Object.freeze(['周日', '周一', '周二', '周三', '周四', '周五', '周六']);
const WEEKDAY_EN = Object.freeze({
  Sun: '周日', Mon: '周一', Tue: '周二', Wed: '周三', Thu: '周四', Fri: '周五', Sat: '周六',
});

function safeText(value, fallback = '') {
  const s = String(value ?? '').trim();
  return s || fallback;
}

/** 读配置里的时区；非法/缺失回退默认值。 */
export function resolveTimezone(config = {}) {
  const wanted = safeText(config?.timezone);
  if (!wanted) return DEFAULT_TIMEZONE;
  try {
    // 让 Intl 先校验；非法时区会抛 RangeError。
    new Intl.DateTimeFormat('en-CA', { timeZone: wanted }).format(new Date());
    return wanted;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function formatter(timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    weekday: 'short',
    timeZoneName: 'longOffset',
  });
}

/** 把毫秒/ISO 拆成稳定的本地字段。 */
export function localParts(value = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const tz = resolveTimezone({ timezone: timeZone });
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const parts = formatter(tz).formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type && part.type !== 'literal') map[part.type] = part.value;
  }
  const weekdayText = String(map.weekday ?? '');
  const weekdayIndex = WEEKDAYS.indexOf(weekdayText);
  const weekday = weekdayIndex >= 0 ? WEEKDAYS[weekdayIndex] : (WEEKDAY_EN[weekdayText] ?? weekdayText);
  const offsetText = String(map.timeZoneName ?? 'GMT+00:00').replace(/^GMT/, '');
  return {
    timeZone: tz,
    year: String(map.year ?? ''),
    month: String(map.month ?? ''),
    day: String(map.day ?? ''),
    hour: String(map.hour ?? ''),
    minute: String(map.minute ?? ''),
    second: String(map.second ?? ''),
    weekday,
    offset: offsetText || '+00:00',
    date: `${map.year ?? ''}-${map.month ?? ''}-${map.day ?? ''}`,
    time: `${map.hour ?? ''}:${map.minute ?? ''}:${map.second ?? ''}`,
  };
}

/** `【现在】2026-11-15 15:23:35 +08:00（周日，Asia/Shanghai）` */
export function localTimeBlock(value = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const p = localParts(value, timeZone);
  if (!p) return '';
  return `【现在】${p.date} ${p.time} ${p.offset}（${p.weekday}，${p.timeZone}）`;
}

/** `2026-11-15 15:23:35 +08:00` */
export function formatLocal(value = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const p = localParts(value, timeZone);
  return p ? `${p.date} ${p.time} ${p.offset}` : '';
}

/** `2026-11-15T15:23:35+08:00` */
export function localIso(value = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  const p = localParts(value, timeZone);
  return p ? `${p.date}T${p.time}${p.offset}` : '';
}

/** `2026-11-15` */
export function localDay(value = Date.now(), timeZone = DEFAULT_TIMEZONE) {
  return localParts(value, timeZone)?.date ?? '';
}
