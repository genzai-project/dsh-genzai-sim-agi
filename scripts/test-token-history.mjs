// P12：每日用量历史纯逻辑回归（不写盘、不连 DSH）。
//
// 钉住：
// 1. 一天一条、同日覆盖不重复；
// 2. 空白的一天不写（没开 DSH 不该长出一根 0 柱子）；
// 3. 只留 90 天、升序、坏数据丢掉；
// 4. 老历史缺 main/work 时按 0，不报错；
// 5. 今天的实时用量只是「视图叠加」，不修改传入的历史对象。
import assert from 'node:assert/strict';
import {
  HISTORY_RETENTION_DAYS,
  emptyHistory,
  normalizeHistory,
  pickDays,
  recordDay,
  withToday,
} from '../src/token-usage-history.js';

let passed = 0;
let failed = 0;
function check(cond, label) {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failed += 1; console.error(`❌ ${label}`); }
}
const near = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const usage = (cost, tokens) => ({ cost, tokens });

const empty = emptyHistory();
check(empty.version === 1 && Array.isArray(empty.days) && empty.days.length === 0, '空历史形状正确');

const one = recordDay(empty, {
  day: '2026-11-20',
  usage: {
    main: usage(0.2, 200_000),
    qq: usage(1, 1_000_000),
    bili: usage(0.3, 300_000),
    work: usage(0.1, 100_000),
    other: usage(0.05, 50_000),
  },
  at: 1763635200000,
});
check(one.days.length === 1 && one.days[0].day === '2026-11-20', '记一天');
check(near(one.days[0].total.cost, 1.65), '合计 = 五类之和');
check(near(one.days[0].main.cost, 0.2) && near(one.days[0].work.cost, 0.1), '主循环 / 工作分项保留');
check(one.days[0].at === 1763635200000, '保留写入时间');

const overwrite = recordDay(one, { day: '2026-11-20', usage: { qq: usage(2, 2_000_000) }, at: 1763635300000 });
check(overwrite.days.length === 1, '同一天再记不重复');
check(near(overwrite.days[0].qq.cost, 2), '同一天覆盖成最新值');
check(near(overwrite.days[0].main.cost, 0), '覆盖时没给的分项按 0（不保留旧值）');

const blank = recordDay(overwrite, { day: '2026-11-21', usage: {}, at: 1763721600000 });
check(blank.days.length === 1, '全 0 的一天不写入');

const badDay = recordDay(overwrite, { day: '2026/11/21', usage: { qq: usage(1, 1) } });
check(badDay.days.length === 1, '非法日期被忽略');

const legacy = normalizeHistory({
  version: 1,
  updatedAt: 1,
  days: [
    { day: '2026-11-19', qq: { cost: 1, tokens: 10 }, bili: { cost: 0.5 }, other: { cost: 0.1 } },
    { day: '2026-11-18', qq: { cost: 2, tokens: 20 } },
    { day: '2026-11-18', qq: { cost: 3, tokens: 30 } },
    { day: 'nope' },
    { day: '2026-11-17' },
  ],
});
check(legacy.days.length === 2, '坏日期 / 空白日被丢掉，同日只留一条');
check(legacy.days[0].day === '2026-11-18' && near(legacy.days[0].qq.cost, 3), '同日后出现的覆盖先出现的');
check(near(legacy.days[0].main.cost, 0) && near(legacy.days[0].work.cost, 0), '老历史缺主循环/工作按 0');
check(near(legacy.days[1].total.cost, 1.6), '老历史合计仍按五类相加');

let many = emptyHistory();
const generatedDays = [];
for (let i = 0; i < HISTORY_RETENTION_DAYS + 5; i += 1) {
  const day = new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString().slice(0, 10);
  generatedDays.push(day);
  many = recordDay(many, { day, usage: { qq: usage(0.01, 10) }, at: 1 });
}
check(many.days.length === HISTORY_RETENTION_DAYS, `只留 ${HISTORY_RETENTION_DAYS} 天（实得 ${many.days.length}）`);
check(many.days[0].day === generatedDays[HISTORY_RETENTION_DAYS + 5 - HISTORY_RETENTION_DAYS], '丢掉最旧的日子');
check(many.days.at(-1).day === generatedDays.at(-1), '最新一天在最后（升序）');

const picked = pickDays(many, 7);
check(picked.length === 7, 'pickDays 取最近 7 天');
check(picked.at(-1).day === many.days.at(-1).day, 'pickDays 以最后一天结尾');
check(pickDays(many, 0).length === 30, 'pickDays 非法值回默认 30');
check(pickDays(many, 999).length === HISTORY_RETENTION_DAYS, 'pickDays 超过上限时夹到 90');

const before = JSON.stringify(many);
const view = withToday(many, { qq: usage(0.5, 500), main: usage(0.2, 200) }, { day: '2026-04-05', at: 2 });
check(view.days.length === HISTORY_RETENTION_DAYS, '叠加今天后仍只留 90 天');
check(view.days.at(-1).day === '2026-04-05' && near(view.days.at(-1).qq.cost, 0.5), '叠加今天的分项');
check(near(view.days.at(-1).main.cost, 0.2), '叠加今天的主循环');
check(JSON.stringify(many) === before, 'withToday 不修改传入的历史对象');

const sameDay = withToday(one, { qq: usage(9, 9_000_000) }, { day: '2026-11-20', at: 3 });
check(sameDay.days.length === 1 && near(sameDay.days[0].qq.cost, 9), '今天同一天直接覆盖视图');

// 路由：days 夹取、默认 30、只支持 GET
{
  const calls = [];
  const { createOps2Handlers } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/ops2.js');
  const handler = createOps2Handlers({
    json: (res, code, body) => calls.push({ code, body }),
    readBody: async () => '{}',
    platforms: { statusAll: async () => ({}) },
    updates: {},
    readUnified: () => ({}),
    saveUnified: () => {},
    backupFile: () => {},
    tokenBudget: {
      budgetFile: '',
      history: ({ days }) => ({ ok: true, retentionDays: HISTORY_RETENTION_DAYS, today: '2026-11-21', firstDay: '', days: [], requested: days }),
    },
  });
  await handler.tokenBudgetHistory({ method: 'GET' }, {}, new URL('http://x/api/token-budget-history?days=999'));
  check(calls[0]?.code === 200 && calls[0]?.body?.requested === HISTORY_RETENTION_DAYS, '路由把 days 夹到 90');
  // P63-R8：同一份响应附带周报（不新增接口）；空历史也要给出可读的零报表。
  // P73-S5：周报 scopeRows 六项 → 七项（加微信桶）；P80-S6：七项 → 八项（加游戏桶）。
  check(calls[0]?.body?.reports?.week?.range === 'week' && calls[0]?.body?.reports?.week?.scopeRows?.length === 8,
    '历史响应附带本周周报（八项，含微信/游戏桶）');
  check(calls[0]?.body?.reports?.month?.range === 'month' && calls[0]?.body?.reports?.month?.total?.tokens === 0,
    '历史响应附带本月周报（空历史给 0，不报错）');
  await handler.tokenBudgetHistory({ method: 'GET' }, {}, new URL('http://x/api/token-budget-history'));
  check(calls[1]?.body?.requested === 30, '没传 days 默认 30');
  await handler.tokenBudgetHistory({ method: 'POST' }, {}, new URL('http://x/api/token-budget-history'));
  check(calls[2]?.code === 405, '历史接口只支持 GET');
}

if (failed) {
  console.error(`\n❌ 用量历史测试失败：${passed} 通过 / ${failed} 失败`);
  process.exit(1);
}
console.log(`\n🎉 用量历史测试通过（${passed} 项）`);
assert.ok(true);
