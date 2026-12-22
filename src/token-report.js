/**
 * @file src/token-report.js
 * @role 运营周报纯逻辑：本地周/月区间、六项合计、同口径上期、日均、最贵的一天
 * @exports localDayOf, startOfWeek, startOfMonth, buildTokenReport
 * @depends ./token-budget.js
 * @note 纯函数：不读盘、不联网、不依赖机器时钟（`now` 由调用方传入）；不改传入的 days。
 *
 * 口径（P63-R7，页面文案只引用这里）：
 *   · 本期 = 本周（本地周一 00:00）或本月（本地 1 号 00:00）到今天；今天已经有历史就
 *     不再叠加 `todayUsage`，没有才补（按 day 去重，不重复计）。
 *   · 日均 = 合计 / 本期已过天数（至少 1），不是除以整周/整月天数。
 *   · 较上期同口径：本期已过 N 天，上期也取前 N 天；上期没有数据 → null（页面写「第一期」），
 *     上期合计为 0 → deltaPct 该单位 null（不除 0）。
 *   · 最贵的一天按当天金额最大；本期金额全 0 时按 token 最大；并列取更早的一天。
 *   · 缺天不补 0；六项之和与整条 `total` 不一致时以六项之和为准（与 totalsOf 同口径）。
 *     只有 `total`、完全没有六项的旧记录无法归属到子系统：合计用 total，占比记 0。
 *   · `partial` = 数据不完整：本期还没走完（`period`）/ 历史不够覆盖本期起点（`history`）/
 *     今天还没有记录（`today`）；页面据此不假装完整。
 */
import { CATEGORY_SCOPES, normalizeUsagePair } from './token-budget.js';

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const RANGES = Object.freeze(['week', 'month']);
/** 顺序与 `14-token.js` 的 TOKEN_SCOPES 一致；页面直接按这个顺序画。 */
const SCOPE_LABELS = Object.freeze({
  main: '主循环', qq: 'QQ', wechat: '微信', bili: 'B站', work: '工作', paint: '画画', game: '游戏', other: '后台其他',
});

const emptyPair = () => ({ cost: 0, tokens: 0 });
const pad2 = (value) => String(value).padStart(2, '0');

function asDate(now) {
  const date = now instanceof Date ? new Date(now.getTime()) : new Date(Number(now));
  if (!Number.isFinite(date.getTime())) throw new TypeError('需要一个有效时间（毫秒时间戳或 Date）');
  return date;
}

function formatLocalDay(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** 本地日历日 key（YYYY-MM-DD）。不用 toISOString：那是 UTC，跨时区会算错日子。 */
export function localDayOf(now) {
  return formatLocalDay(asDate(now));
}

/** 本地时区的本周一 00:00（返回 Date；不依赖 Intl 的周起始约定）。 */
export function startOfWeek(now) {
  const date = asDate(now);
  date.setHours(0, 0, 0, 0);
  // getDay(): 0=周日 … 6=周六 → 距离本周一的天数 = (day + 6) % 7。
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
  return date;
}

/** 本地时区本月 1 号 00:00（返回 Date）。 */
export function startOfMonth(now) {
  const date = asDate(now);
  date.setHours(0, 0, 0, 0);
  date.setDate(1);
  return date;
}

function parseDay(day) {
  const match = DAY_PATTERN.exec(String(day ?? ''));
  if (!match) return null;
  const [y, m, d] = match[0].split('-').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) return null;
  return { y, m, d };
}

/** 日历日 → UTC 零点 ms（只借它做「相差几天」的整数运算，不用于展示）。 */
function dayToUtc(day) {
  const parsed = parseDay(day);
  return parsed ? Date.UTC(parsed.y, parsed.m - 1, parsed.d) : NaN;
}

function formatUtcDay(date) {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function addDays(day, delta) {
  const base = dayToUtc(day);
  if (!Number.isFinite(base)) return '';
  return formatUtcDay(new Date(base + delta * DAY_MS));
}

function daysBetween(fromDay, toDay) {
  return Math.round((dayToUtc(toDay) - dayToUtc(fromDay)) / DAY_MS);
}

function daysInMonth(day) {
  const parsed = parseDay(day);
  if (!parsed) return 0;
  return new Date(Date.UTC(parsed.y, parsed.m, 0)).getUTCDate();
}

function firstDayOfPrevMonth(day) {
  const parsed = parseDay(day);
  if (!parsed) return '';
  const y = parsed.m === 1 ? parsed.y - 1 : parsed.y;
  const m = parsed.m === 1 ? 12 : parsed.m - 1;
  return `${y}-${pad2(m)}-01`;
}

/**
 * 拆一条日记录：六项各自归一化；只要有任何一项六项字段（哪怕是 0），合计就取六项之和，
 * 忽略 `total`（与 token-budget.totalsOf 同口径）。完全没有六项时才回退到 `total`。
 */
function recordParts(record) {
  const pairs = {};
  let hasScope = false;
  for (const scope of CATEGORY_SCOPES) {
    const raw = record?.[scope];
    if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) {
      pairs[scope] = normalizeUsagePair(raw);
      hasScope = true;
    } else {
      pairs[scope] = emptyPair();
    }
  }
  if (!hasScope) return { pairs, total: normalizeUsagePair(record?.total), attributed: false };
  const total = emptyPair();
  for (const scope of CATEGORY_SCOPES) {
    total.cost += pairs[scope].cost;
    total.tokens += pairs[scope].tokens;
  }
  return { pairs, total, attributed: true };
}

function addPair(target, pair) {
  target.cost += Number(pair?.cost) || 0;
  target.tokens += Number(pair?.tokens) || 0;
  return target;
}

function createAggregate() {
  const byScope = {};
  for (const scope of CATEGORY_SCOPES) byScope[scope] = emptyPair();
  return { total: emptyPair(), byScope };
}

function addRecord(aggregate, record) {
  const parts = recordParts(record);
  addPair(aggregate.total, parts.total);
  for (const scope of CATEGORY_SCOPES) addPair(aggregate.byScope[scope], parts.pairs[scope]);
  return parts.total;
}

/**
 * 生成一份周报/月报。
 *
 * @param {object} input
 * @param {Array<object>} [input.days]  `/token-budget-history` 的 days（含今天；缺天可以缺）
 * @param {object|null} [input.todayUsage] `/token-budget` 的 usage（六项 + total）；history 里已有今天时不使用
 * @param {'week'|'month'} [input.range]
 * @param {number|Date} input.now 调用方时间（纯函数，不读机器时钟）
 * @returns {object} 见 README/计划：range/startDay/endDay/dayCount/partial/partialReasons/
 *   total/byScope/prevTotal/deltaPct/dailyAvg/bestDay/scopeShare/scopeRows
 */
export function buildTokenReport({ days = [], todayUsage = null, range = 'week', now } = {}) {
  if (!RANGES.includes(range)) throw new TypeError(`range 只能是 ${RANGES.join(' / ')}`);
  const nowDate = asDate(now);
  const nowMs = nowDate.getTime();
  const startDate = range === 'week' ? startOfWeek(nowMs) : startOfMonth(nowMs);
  const startDay = formatLocalDay(startDate);
  const endDay = formatLocalDay(nowDate);
  const dayCount = Math.max(1, daysBetween(startDay, endDay) + 1);

  // 1) 按 day 建表；非法日期丢掉，同一天后出现的覆盖先出现的（与 normalizeHistory 一致）。
  const byDay = new Map();
  for (const item of Array.isArray(days) ? days : []) {
    const key = String(item?.day ?? '');
    if (!parseDay(key)) continue;
    byDay.set(key, item);
  }
  let coverageStart = '';
  for (const key of byDay.keys()) {
    if (!coverageStart || key < coverageStart) coverageStart = key;
  }

  // 2) 今天：history 已含今天就不叠加；没有才用实时用量补一条（按 day 去重）。
  if (!byDay.has(endDay) && todayUsage != null && typeof todayUsage === 'object') {
    const record = { day: endDay };
    for (const scope of CATEGORY_SCOPES) record[scope] = todayUsage[scope];
    record.total = todayUsage.total;
    byDay.set(endDay, record);
    if (!coverageStart || endDay < coverageStart) coverageStart = endDay;
  }

  // 3) 本期：只累加存在的那几天，缺天不补 0。
  const current = createAggregate();
  const currentDays = [];
  for (let index = 0; index < dayCount; index += 1) {
    const day = addDays(startDay, index);
    const record = byDay.get(day);
    if (!record) continue;
    const dayTotal = addRecord(current, record);
    currentDays.push({ day, cost: dayTotal.cost, tokens: dayTotal.tokens });
  }

  // 4) 上期：同口径取前 dayCount 天；月报不越过上个月最后一天。
  const prevStartDay = range === 'week' ? addDays(startDay, -7) : firstDayOfPrevMonth(startDay);
  const prevLastDay = range === 'week' ? addDays(prevStartDay, 6) : addDays(firstDayOfPrevMonth(startDay), daysInMonth(firstDayOfPrevMonth(startDay)) - 1);
  const prevSpan = Math.max(0, Math.min(dayCount, daysBetween(prevStartDay, prevLastDay) + 1));
  const previous = createAggregate();
  let previousFound = false;
  for (let index = 0; index < prevSpan; index += 1) {
    const day = addDays(prevStartDay, index);
    const record = byDay.get(day);
    if (!record) continue;
    previousFound = true;
    addRecord(previous, record);
  }
  const prevTotal = previousFound ? { ...previous.total } : null;
  const deltaPct = prevTotal
    ? {
      cost: prevTotal.cost > 0 ? (current.total.cost - prevTotal.cost) / prevTotal.cost : null,
      tokens: prevTotal.tokens > 0 ? (current.total.tokens - prevTotal.tokens) / prevTotal.tokens : null,
    }
    : null;

  // 5) 日均除的是「本期已过天数」，不是整周/整月天数。
  const dailyAvg = {
    cost: current.total.cost / dayCount,
    tokens: current.total.tokens / dayCount,
  };

  // 6) 最贵的一天：金额优先，金额全 0 用 token；并列取更早（currentDays 已按日期升序）。
  let bestDay = null;
  const maxCost = Math.max(0, ...currentDays.map((item) => item.cost));
  if (maxCost > 0) {
    bestDay = currentDays.find((item) => Math.abs(item.cost - maxCost) < 1e-9) ?? null;
  } else {
    const maxTokens = Math.max(0, ...currentDays.map((item) => item.tokens));
    if (maxTokens > 0) bestDay = currentDays.find((item) => item.tokens === maxTokens) ?? null;
  }

  // 7) 占比口径：本期有金额按金额，否则按 token；六条按固定顺序、share 是 0..1 的比例。
  const scopeShare = current.total.cost > 0 ? 'cost' : 'tokens';
  const base = scopeShare === 'cost' ? current.total.cost : current.total.tokens;
  const scopeRows = CATEGORY_SCOPES.map((scope) => {
    const pair = current.byScope[scope];
    const value = scopeShare === 'cost' ? pair.cost : pair.tokens;
    const share = base > 0 ? Math.min(1, Math.max(0, value / base)) : 0;
    return { id: scope, label: SCOPE_LABELS[scope], cost: pair.cost, tokens: pair.tokens, share };
  });

  // 8) partial：本期没走完 / 历史起点晚于本期起点（历史不足）/ 今天还没入账。
  const fullDays = range === 'week' ? 7 : daysInMonth(endDay);
  const partialReasons = [];
  if (dayCount < fullDays) partialReasons.push('period');
  if (!coverageStart || coverageStart > startDay) partialReasons.push('history');
  if (!byDay.has(endDay)) partialReasons.push('today');

  return {
    range,
    startDay,
    endDay,
    dayCount,
    partial: partialReasons.length > 0,
    partialReasons,
    total: { ...current.total },
    byScope: current.byScope,
    prevTotal,
    deltaPct,
    dailyAvg,
    bestDay: bestDay ? { day: bestDay.day, cost: bestDay.cost, tokens: bestDay.tokens } : null,
    scopeShare,
    scopeRows,
  };
}
