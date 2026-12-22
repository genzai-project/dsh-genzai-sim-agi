// P63-R7：运营周报纯逻辑（周/月、六项、同口径上期、日均、最贵一天）。
//
// 只测 src/token-report.js：固定 now / days 夹具，不读盘、不联网、不依赖机器时钟。
// 边界：周一 00:00 / 周日 23:59:59 / 月末 / 跨年 / 闰年 2 月；今天去重；上期前 N 天；
//       缺天不补 0；只有 total；六项与 total 不一致；90 天外旧记录不参与；本地时区。
import assert from 'node:assert/strict';
import {
  buildTokenReport,
  localDayOf,
  startOfMonth,
  startOfWeek,
} from '../src/token-report.js';

let passed = 0;
let failed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failed += 1; console.error(`❌ ${label}${extra ? ` · ${extra}` : ''}`); }
}
const near = (a, b, eps = 1e-9) => Math.abs(Number(a) - Number(b)) <= eps;
const u = (cost, tokens) => ({ cost, tokens });
/** 本地时间构造（不依赖机器时区的 UTC 字符串）。 */
const at = (y, m, d, h = 12, mi = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, mi, s, ms);
const zeroScopes = () => ({
  // P80-S6：多一个 game（游戏）桶；零值样本也要带上，保证 byScope 顺序/占比口径完整。
  main: u(0, 0), qq: u(0, 0), wechat: u(0, 0), bili: u(0, 0), work: u(0, 0), paint: u(0, 0), game: u(0, 0), other: u(0, 0),
});
const rec = (day, extra = {}) => ({ day, ...zeroScopes(), ...extra });
const report = (input) => buildTokenReport(input);
const totalOf = (item) => item.total;
const deltaOf = (item) => item.deltaPct;

// ── 1. 本地日 key（不是 UTC）────────────────────────────────────────────────
ok(localDayOf(at(2026, 1, 4, 23, 59, 59)) === '2026-01-04', 'localDayOf：本地 23:59:59 仍是当天');
ok(localDayOf(at(2026, 1, 5, 0, 0, 0)) === '2026-01-05', 'localDayOf：本地 00:00:00 进新一天');
// 在 +08 等正时区，toISOString 会把 00:30 算成前一天；用两个贴边时刻钉住「用本地 getter」。
ok(localDayOf(at(2026, 3, 1, 0, 30)) === '2026-03-01', 'localDayOf：凌晨 00:30 不落到 UTC 前一天');
ok(localDayOf(at(2026, 3, 1, 23, 30)) === '2026-03-01', 'localDayOf：深夜 23:30 不跳到 UTC 后一天');
ok(localDayOf(new Date(at(2028, 2, 29, 12).getTime())) === '2028-02-29', 'localDayOf：闰年 2 月 29 日');
let threw = false;
try { localDayOf('not-a-date'); } catch { threw = true; }
ok(threw, 'localDayOf：无效时间抛错（不静默用机器时钟）');

// ── 2. startOfWeek：本地周一 00:00 ──────────────────────────────────────────
{
  const monday = startOfWeek(at(2026, 1, 5, 0, 0, 0, 0));
  ok(localDayOf(monday) === '2026-01-05' && monday.getDay() === 1, 'startOfWeek：周一 00:00 仍在本周一');
  ok(monday.getHours() === 0 && monday.getMinutes() === 0 && monday.getSeconds() === 0 && monday.getMilliseconds() === 0,
    'startOfWeek：归零到 00:00:00.000');
  ok(localDayOf(startOfWeek(at(2026, 1, 11, 23, 59, 59))) === '2026-01-05', 'startOfWeek：周日 23:59:59 回到周一');
  ok(localDayOf(startOfWeek(at(2026, 12, 9, 15))) === '2026-12-07', 'startOfWeek：周三回到本周一');
  ok(localDayOf(startOfWeek(at(2027, 1, 1, 12))) === '2026-12-28', 'startOfWeek：跨年周五回到上周一');
  const input = at(2026, 12, 9, 15);
  const before = input.getTime();
  startOfWeek(input);
  ok(input.getTime() === before, 'startOfWeek：不修改传入的 Date');
}

// ── 3. startOfMonth：本地 1 号 00:00 ────────────────────────────────────────
ok(localDayOf(startOfMonth(at(2026, 1, 31, 23, 59, 59))) === '2026-01-01', 'startOfMonth：月末回到 1 号');
ok(localDayOf(startOfMonth(at(2026, 3, 1, 0, 0, 0))) === '2026-03-01', 'startOfMonth：1 号 00:00');
ok(localDayOf(startOfMonth(at(2028, 2, 29, 12))) === '2028-02-01', 'startOfMonth：闰年 2 月从 1 号起');
ok(localDayOf(startOfMonth(at(2026, 1, 1, 0))) === '2026-01-01', 'startOfMonth：跨年 1 月 1 日');
{
  const month = startOfMonth(at(2026, 12, 31, 23, 59));
  ok(month.getDate() === 1 && month.getHours() === 0, 'startOfMonth：日期=1、时间归零');
}

// ── 4. 本周：只含本期；上期同口径取前 N 天 ─────────────────────────────────
const weekNow = at(2026, 12, 9, 15); // 周三 → 本期 12-07..12-09（3 天）
const weekDays = [
  rec('2026-01-01', { other: u(99, 99000) }), // 更早的旧记录：不参与
  rec('2026-11-29', { other: u(70, 70000) }), // 上期窗口外（更早的周日）
  rec('2026-11-30', { main: u(0.5, 500) }), // 上期第 1 天
  rec('2026-12-01', { qq: u(0.25, 250) }), // 上期第 2 天
  rec('2026-12-02', { work: u(0.75, 750) }), // 上期第 3 天 = 本期已过 3 天
  rec('2026-12-03', { paint: u(9, 9000) }), // 上期第 4 天：同口径不取
  rec('2026-12-06', { paint: u(50, 50000) }), // 上期周日：不在「前 N 天」里
  rec('2026-12-07', { main: u(1, 1000), total: u(9, 9000) }), // total 与六项不一致 → 以六项为准
  rec('2026-12-08', { qq: u(2, 2000) }),
  rec('2026-12-09', { bili: u(3, 3000) }),
];
{
  const before = JSON.stringify(weekDays);
  const item = report({ days: weekDays, range: 'week', now: weekNow });
  ok(item.range === 'week' && item.startDay === '2026-12-07' && item.endDay === '2026-12-09', '周报：本期起止 12-07..12-09');
  ok(item.dayCount === 3, `周报：已过 3 天（实得 ${item.dayCount}）`);
  ok(near(item.total.cost, 6) && item.total.tokens === 6000, `周报：合计 = 七项之和（${item.total.cost} / ${item.total.tokens}）`);
  ok(item.byScope.main.cost === 1 && item.byScope.qq.cost === 2 && item.byScope.bili.cost === 3, '周报：七项按项归属');
  ok(item.byScope.wechat.cost === 0 && item.byScope.work.cost === 0 && item.byScope.paint.cost === 0
    && item.byScope.game.cost === 0 && item.byScope.other.cost === 0, '周报：本期未用到的项为 0（含微信/游戏桶）');
  ok(near(item.prevTotal.cost, 1.5) && item.prevTotal.tokens === 1500, `周报：上期只取前 3 天（${item.prevTotal.cost} / ${item.prevTotal.tokens}）`);
  ok(near(deltaOf(item).cost, 3) && near(deltaOf(item).tokens, 3), '周报：较上期 = (6-1.5)/1.5 = +300%');
  ok(near(item.dailyAvg.cost, 2) && near(item.dailyAvg.tokens, 2000), '周报：日均 = 合计 / 已过 3 天');
  ok(item.bestDay?.day === '2026-12-09' && near(item.bestDay.cost, 3), '周报：最贵一天按金额取 12-09');
  ok(item.scopeShare === 'cost', '周报：有金额时占比按金额');
  // P80-S6：八项（加游戏桶：paint 之后、other 之前）。
  ok(item.scopeRows.length === 8 && item.scopeRows[0].id === 'main' && item.scopeRows[2].id === 'wechat'
    && item.scopeRows[6].id === 'game' && item.scopeRows[7].id === 'other', '周报：八项顺序固定（主循环/QQ/微信…游戏/后台其他）');
  ok(item.scopeRows[0].label === '主循环' && item.scopeRows[2].label === '微信' && item.scopeRows[6].label === '游戏'
    && item.scopeRows[7].label === '后台其他', '周报：八项标签与页面一致');
  ok(near(item.scopeRows.reduce((sum, row) => sum + row.share, 0), 1), '周报：八项占比相加 = 100%');
  ok(item.partial === true && item.partialReasons.includes('period'), '周报：本期没走完 → partial（period）');
  ok(!item.partialReasons.includes('history'), '周报：历史覆盖到本期起点前 → 不算历史不足');
  ok(JSON.stringify(weekDays) === before, '周报：不修改传入的 days');
}

// ── 5. 今天：history 有就不叠加；没有才用实时补 ─────────────────────────────
{
  const daysNoToday = weekDays.filter((item) => item.day !== '2026-12-09');
  const withTodayUsage = {
    ...zeroScopes(), main: u(0.5, 500), qq: u(1, 1000), total: u(99, 99999),
  };
  const filled = report({ days: daysNoToday, todayUsage: withTodayUsage, range: 'week', now: weekNow });
  ok(filled.total.tokens === 4500 && near(filled.total.cost, 4.5), '今天：history 缺今天时用实时用量补一次');
  ok(!filled.partialReasons.includes('today'), '今天：补上后不再标「今天没记录」');

  const both = report({ days: weekDays, todayUsage: withTodayUsage, range: 'week', now: weekNow });
  ok(both.total.tokens === 6000 && near(both.total.cost, 6), '今天：history 已有今天时不重复叠加');

  const onlyToday = report({ days: [], todayUsage: { ...zeroScopes(), bili: u(2, 2000) }, range: 'week', now: weekNow });
  ok(near(onlyToday.total.cost, 2) && onlyToday.total.tokens === 2000, '今天：空历史 + 实时用量也能出报表');
  ok(onlyToday.partialReasons.includes('history'), '今天：空历史会标历史不足（不假装完整）');
}

// ── 6. 上期：没有 → null；为 0 → delta 不除 0 ─────────────────────────────
{
  const noPrev = weekDays.filter((item) => item.day >= '2026-12-07');
  const item = report({ days: noPrev, range: 'week', now: weekNow });
  ok(item.prevTotal === null, '上期：没有数据 → prevTotal null');
  ok(item.deltaPct === null, '上期：prevTotal null 时 deltaPct 也为 null（页面写「第一期」）');

  const zeroPrev = [
    rec('2026-11-30'), rec('2026-12-01'), rec('2026-12-02'),
    rec('2026-12-07', { main: u(1, 100) }),
  ];
  const zeroItem = report({ days: zeroPrev, range: 'week', now: weekNow });
  ok(zeroItem.prevTotal && near(zeroItem.prevTotal.cost, 0) && zeroItem.prevTotal.tokens === 0, '上期：记录在但合计为 0 → prevTotal 0（不是 null）');
  ok(zeroItem.deltaPct && deltaOf(zeroItem).cost === null && deltaOf(zeroItem).tokens === null, '上期：为 0 时不除 0（delta 两单位 null）');

  const sundayPrev = [rec('2026-12-06', { paint: u(9, 9000) }), rec('2026-12-07', { main: u(1, 100) })];
  ok(report({ days: sundayPrev, range: 'week', now: weekNow }).prevTotal === null, '上期：只在上期周日有数据不算（同口径只取前 N 天）');
  const fourthDay = [rec('2026-12-03', { paint: u(9, 9000) }), rec('2026-12-07', { main: u(1, 100) })];
  ok(report({ days: fourthDay, range: 'week', now: weekNow }).prevTotal === null, '上期：第 N+1 天的数据不纳入');
}

// ── 7. 日均除已过天数；周首/月首 dayCount=1 ────────────────────────────────
{
  const mondayNow = at(2026, 12, 7, 10);
  const monday = report({ days: [rec('2026-12-07', { main: u(4, 400) })], range: 'week', now: mondayNow });
  ok(monday.dayCount === 1, '周首：周一时 dayCount=1');
  ok(near(monday.dailyAvg.cost, 4) && near(monday.dailyAvg.tokens, 400), '周首：日均 = 合计 / 1，不除以 7');
  ok(monday.partialReasons.includes('period'), '周首：本周还没走完 → period');

  const monthNow = at(2026, 12, 1, 10);
  const month = report({
    days: [rec('2026-12-01', { main: u(2, 200) }), rec('2026-11-15', { qq: u(9, 900) })],
    range: 'month',
    now: monthNow,
  });
  ok(month.dayCount === 1, '月首：1 号时 dayCount=1');
  ok(near(month.dailyAvg.cost, 2), '月首：日均 = 合计 / 1，不除以整月天数');
  ok(month.prevTotal === null, '月首：上期只取上月第 1 天（11-15 不算）');
}

// ── 8. 月末 / 跨年 / 闰年 2 月 ─────────────────────────────────────────────
{
  const janDays = [];
  for (let d = 1; d <= 31; d += 1) janDays.push(rec(`2026-01-${String(d).padStart(2, '0')}`, { main: u(0.1, 10) }));
  const decDays = [];
  for (let d = 1; d <= 31; d += 1) decDays.push(rec(`2025-12-${String(d).padStart(2, '0')}`, { qq: u(0.2, 20) }));
  const item = report({
    days: [...decDays, ...janDays], range: 'month', now: at(2026, 1, 31, 23, 59, 59),
  });
  ok(item.dayCount === 31 && item.startDay === '2026-01-01' && item.endDay === '2026-01-31', '月末：1 月 31 日 dayCount=31');
  ok(near(item.total.cost, 3.1) && item.total.tokens === 310, '月末：合计 = 31 天 × 0.1');
  ok(near(item.prevTotal.cost, 6.2) && item.prevTotal.tokens === 620, '月末：上期整月 12 月（31 天）');
  ok(near(deltaOf(item).cost, -0.5), '月末：较上期 = (3.1-6.2)/6.2 = -50%');
  ok(near(item.dailyAvg.cost, 0.1), '月末：日均 = 3.1 / 31');
  ok(item.partialReasons.length === 0, '月末：完整月 + 今天有记录 → partial=false');

  const crossYear = report({
    days: [
      rec('2025-12-01', { main: u(1, 100) }),
      rec('2025-12-02', { main: u(9, 900) }),
      rec('2026-01-01', { main: u(2, 200) }),
    ],
    range: 'month', now: at(2026, 1, 1, 10),
  });
  ok(crossYear.prevTotal && near(crossYear.prevTotal.cost, 1), '跨年：1 月 1 日的上期只取 12-01');
  ok(crossYear.partialReasons.includes('period'), '跨年：本月刚开始 → period');

  const leap = report({
    days: [
      rec('2028-01-29', { main: u(1, 100) }),
      rec('2028-01-30', { main: u(9, 900) }),
      rec('2028-02-29', { main: u(3, 300) }),
    ],
    range: 'month', now: at(2028, 2, 29, 10),
  });
  ok(leap.dayCount === 29 && leap.startDay === '2028-02-01', '闰年：2028-02 有 29 天');
  ok(leap.prevTotal && near(leap.prevTotal.cost, 1), '闰年：上期只取 1 月前 29 天（1-30 不算）');
  ok(leap.partialReasons.length === 0, '闰年：29 天走完 + 今天有记录 → partial=false');

  // 上个月更短：3 月 31 日的上期不能越到 1 月。
  const shortPrev = report({
    days: [
      rec('2026-01-31', { main: u(50, 5000) }),
      rec('2026-02-28', { qq: u(2, 200) }),
      rec('2026-03-31', { work: u(1, 100) }),
    ],
    range: 'month', now: at(2026, 3, 31, 10),
  });
  ok(shortPrev.prevTotal && near(shortPrev.prevTotal.cost, 2) && shortPrev.prevTotal.tokens === 200, '短月：上期截止 2 月 28 日，不越界到 1 月');
}

// ── 9. 缺天不补 0；空 days ─────────────────────────────────────────────────
{
  const sparse = report({
    days: [rec('2026-12-07', { main: u(2, 200) })], range: 'week', now: weekNow,
  });
  ok(sparse.dayCount === 3 && near(sparse.total.cost, 2), '缺天：只算有记录的那天（不补 0 条）');
  ok(near(sparse.dailyAvg.cost, 2 / 3), '缺天：日均仍除已过 3 天');

  const empty = report({ days: [], range: 'week', now: weekNow });
  ok(near(totalOf(empty).cost, 0) && totalOf(empty).tokens === 0, '空 days：合计 0');
  ok(empty.scopeRows.every((row) => row.share === 0), '空 days：六项占比都是 0');
  ok(empty.bestDay === null, '空 days：没有最贵一天');
  ok(empty.prevTotal === null && empty.deltaPct === null, '空 days：没有上期');
  ok(empty.scopeShare === 'tokens', '空 days：没有金额时占比按 token');
  ok(empty.partial === true && empty.partialReasons.includes('today'), '空 days：partial=true（本期没走完 / 今天没记录）');
}

// ── 10. 只有 total 没有六项；六项与 total 不一致 ───────────────────────────
{
  const totalOnly = report({
    days: [{ day: '2026-12-08', total: u(2, 2000) }], range: 'week', now: weekNow,
  });
  ok(near(totalOnly.total.cost, 2) && totalOnly.total.tokens === 2000, '只有 total：合计回退用 total（不丢旧记录）');
  ok(totalOnly.byScope.main.cost === 0 && totalOnly.scopeRows.every((row) => row.share === 0), '只有 total：无法归属六项 → 占比 0（不编归属）');
  ok(totalOnly.bestDay?.day === '2026-12-08' && near(totalOnly.bestDay.cost, 2), '只有 total：最贵一天仍可算');

  const mismatch = report({
    days: [rec('2026-12-08', { main: u(1, 100), total: u(9, 900) })], range: 'week', now: weekNow,
  });
  ok(near(mismatch.total.cost, 1) && mismatch.total.tokens === 100, '六项与 total 不一致：以六项之和为准');

  const legacyScopes = report({
    days: [{ day: '2026-12-08', qq: u(1, 100), bili: u(0.5, 50) }], range: 'week', now: weekNow,
  });
  ok(near(legacyScopes.total.cost, 1.5) && legacyScopes.byScope.main.cost === 0, '旧记录缺项：缺的按 0，给到的项照算');
}

// ── 11. 最贵一天：金额优先 / 全 0 用 token / 并列取更早 ─────────────────────
{
  const costFirst = report({
    days: [
      rec('2026-12-07', { main: u(1, 9000) }),
      rec('2026-12-08', { qq: u(2, 10) }),
    ],
    range: 'week', now: weekNow,
  });
  ok(costFirst.bestDay.day === '2026-12-08' && near(costFirst.bestDay.cost, 2), '最贵一天：金额优先（token 多的不是最贵）');

  const tokenFirst = report({
    days: [
      rec('2026-12-07', { main: u(0, 100) }),
      rec('2026-12-08', { qq: u(0, 500) }),
      rec('2026-12-09', { bili: u(0, 500) }),
    ],
    range: 'week', now: weekNow,
  });
  ok(tokenFirst.bestDay.day === '2026-12-08' && tokenFirst.bestDay.tokens === 500, '最贵一天：金额全 0 时按 token；并列取更早');

  const costTie = report({
    days: [
      rec('2026-12-07', { main: u(2, 1) }),
      rec('2026-12-08', { qq: u(2, 999) }),
    ],
    range: 'week', now: weekNow,
  });
  ok(costTie.bestDay.day === '2026-12-07', '最贵一天：金额并列取更早的一天');

  const allZero = report({ days: [rec('2026-12-07')], range: 'week', now: weekNow });
  ok(allZero.bestDay === null, '最贵一天：全 0 没有活动 → null（不指一根 0 柱子）');
}

// ── 12. 90 天窗口：更旧的记录不参与报表 ───────────────────────────────────
{
  const many = [];
  for (let i = 0; i < 120; i += 1) {
    const date = new Date(Date.UTC(2026, 7, 12) + i * 86400000); // 2026-08-12 起 120 天
    many.push(rec(date.toISOString().slice(0, 10), { main: u(0.01, 10) }));
  }
  const item = report({ days: many, range: 'week', now: weekNow });
  ok(item.total.tokens === 30 && near(item.total.cost, 0.03), '90 天：只算本期 3 天，更旧的不叠进周报');
  ok(item.prevTotal && item.prevTotal.tokens === 30, '90 天：上期同口径仍取前 3 天');
  const monthItem = report({ days: many, range: 'month', now: at(2026, 12, 9, 15) });
  ok(monthItem.dayCount === 9, `90 天：月报已过 9 天（实得 ${monthItem.dayCount}）`);
}

// ── 13. partial：本周走完 / 历史不足 / 今天没记录 ─────────────────────────
{
  const sundayNow = at(2026, 12, 13, 23, 59, 59);
  const fullWeek = [];
  for (let d = 7; d <= 13; d += 1) fullWeek.push(rec(`2026-12-${String(d).padStart(2, '0')}`, { main: u(0.1, 10) }));
  const done = report({ days: fullWeek, range: 'week', now: sundayNow });
  ok(done.dayCount === 7 && done.partial === false && done.partialReasons.length === 0, 'partial：周日晚一周走完 → false');

  const lackingHistory = report({
    days: [rec('2026-12-08', { main: u(1, 100) }), rec('2026-12-09', { main: u(1, 100) })],
    range: 'week', now: weekNow,
  });
  ok(lackingHistory.partialReasons.includes('history'), 'partial：历史从 12-08 才开始 → 历史不足');

  const missingToday = report({
    days: [rec('2026-12-07', { main: u(1, 100) }), rec('2026-12-08', { main: u(1, 100) })],
    range: 'week', now: weekNow,
  });
  ok(missingToday.partialReasons.includes('today'), 'partial：今天没有记录 → today');

  const mondayEmpty = report({ days: [], range: 'week', now: at(2026, 12, 7, 10) });
  ok(mondayEmpty.partialReasons.includes('history') && mondayEmpty.partialReasons.includes('today'), 'partial：周一空历史 → history + today');

  const mondayFilled = report({
    days: [], todayUsage: { ...zeroScopes(), main: u(1, 100) },
    range: 'week', now: at(2026, 12, 7, 10),
  });
  ok(!mondayFilled.partialReasons.includes('history') && !mondayFilled.partialReasons.includes('today'), 'partial：周一用实时补今天 → 不再缺历史/今天');
}

// ── 14. 入参校验 ───────────────────────────────────────────────────────────
{
  let badRange = false;
  try { report({ days: [], range: 'day', now: weekNow }); } catch { badRange = true; }
  ok(badRange, '校验：range 只接受 week / month');
  let noNow = false;
  try { report({ days: [], range: 'week' }); } catch { noNow = true; }
  ok(noNow, '校验：必须传 now（纯函数不读机器时钟）');
  ok(report({ days: [], range: 'month', now: weekNow }).range === 'month', '校验：month 正常返回');
}

if (failed) {
  console.error(`\n❌ 运营周报测试失败：${passed} 通过 / ${failed} 失败`);
  process.exit(1);
}
console.log(`\n🎉 运营周报测试通过（${passed} 项）`);
assert.ok(true);
