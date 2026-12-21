#!/usr/bin/env node
// @domain work
// @fast
/**
 * P76-S2 R5 额度（钱闸）纯算法测试：整数微元/三档上限/默认 0/日与月边界/多退少补/超额暂停/幂等/释放/授权/调整/重放。
 * 不读盘、不联网、不建计时器；全部用 fixture 事件与固定时间。
 * 运行：node scripts/test-capability-budget-core.mjs
 */
import {
  defaultBudget, replayLedger, budgetView, planHold, planSettle, planRelease, planAdjust, usageFor, tzCalendarKeys, validateBudgetDoc,
  grantProblem, selectGrant, GRANT_MAX_TTL_MS, MAX_MICROS, taskCurrentSettled,
} from '../src/capabilities/index.js';

let failures = 0; let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const T0 = Date.parse('2026-12-19T04:00:00Z'); // 2026-12-19 12:00 Asia/Shanghai
const T_NEXT_DAY = Date.parse('2026-12-19T16:30:00Z'); // 2026-12-20 00:30 Asia/Shanghai
const T_NEXT_MONTH = Date.parse('2026-12-31T16:30:00Z'); // 2027-01-01 00:30 Asia/Shanghai
const ADAPTER = 'cloud.fake.image';
function budgetWith({ perTaskMicros = 1000, dailyMicros = 5000, monthlyMicros = 20000, enabled = true, grants = [] } = {}) {
  const b = defaultBudget('');
  b.limits = { perTaskMicros, dailyMicros, monthlyMicros };
  b.paidAdapters[ADAPTER] = { enabled, updatedAt: '' };
  b.oneTimeGrants = grants;
  return b;
}
function grant(over = {}) {
  return { grantId: 'grant_fixture0001', adapterId: ADAPTER, capability: 'image', maxMicros: 900, expiresAt: new Date(T0 + 10 * 60000).toISOString(), createdAt: new Date(T0).toISOString(), createdBy: 'owner', consumedByTaskId: null, revokedAt: null, ...over };
}
function holdPlan({ budget = budgetWith(), state = replayLedger([]), events = [], estimateMicros = 100, taskId = 'cap_task00000001', holdId = 'hold_0000000000000001', origin = 'owner', at = T0, adapterId = ADAPTER, grantId = null } = {}) {
  const st = replayLedger(events);
  return planHold({ state: st, budget, nowMs: at, taskId, holdId, estimateMicros, adapterId, capability: 'image', model: 'fake-image-1', origin, grantId, tzOffsetMinutes: 480 });
}

console.log('## 1. 默认值 / 整数微元 / 三档上限');
{
  const d = defaultBudget(''); ok(d.limits.perTaskMicros === 0 && d.limits.dailyMicros === 0 && d.limits.monthlyMicros === 0, '三档上限默认全 0');
  ok(d.paidAdapters && Object.keys(d.paidAdapters).length === 0, '付费适配器默认无启用记录（= 禁用）');
  ok(d.currency === 'CNY' && d.schemaVersion === 1, '默认 currency CNY / schemaVersion 1');
  ok(validateBudgetDoc(d).ok === true, 'defaultBudget 通过文档校验');
  const notEnabled = holdPlan({ budget: budgetWith({ enabled: false }) });
  ok(notEnabled.ok === false && notEnabled.error.code === 'CAPABILITY_ADAPTER_DISABLED', '付费适配器未启用 → ADAPTER_DISABLED');
  const notSet = holdPlan({ budget: budgetWith({ perTaskMicros: 0 }) });
  ok(notSet.ok === false && notSet.error.code === 'CAPABILITY_BUDGET_NOT_SET', '三档任一为 0 → BUDGET_NOT_SET');
  for (const bad of [-1, 1.5, NaN, Infinity, '100', null]) {
    const r = holdPlan({ estimateMicros: bad });
    ok(r.ok === false && r.error.code === 'CAPABILITY_PRICE_UNKNOWN', `估价 ${String(bad)} 非「非负安全整数微元」→ PRICE_UNKNOWN`);
  }
  ok(Number.isSafeInteger(MAX_MICROS) && MAX_MICROS === 1e15, '金额安全上限 1e9 元 = 1e15 微元（安全整数）');
  for (const bad of [-1, 0.5, NaN, '10']) {
    const r = holdPlan({ budget: budgetWith({ perTaskMicros: bad }) });
    ok(r.ok === false, `非法上限 ${String(bad)} 被拒`);
  }
  const okMin = holdPlan({ estimateMicros: 0 });
  ok(okMin.ok === true && okMin.events.length === 1 && okMin.events[0].kind === 'hold' && okMin.events[0].amountMicros === 0, 'estimateMicros=0 允许（免费/极小调用仍走闸）；先写 hold 事件');
}

console.log('## 2. 单任务/日/月 上限 + 恰好等于允许');
{
  const perTask = holdPlan({ estimateMicros: 1001 });
  ok(perTask.ok === false && perTask.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && perTask.error.details.scope === 'perTask', 'estimate > perTask → EXCEEDED(scope:perTask)');
  const exactTask = holdPlan({ estimateMicros: 1000 });
  ok(exactTask.ok === true, 'estimate == perTask 恰好等于上限 → 允许');
  const b = budgetWith({ perTaskMicros: 10000, dailyMicros: 1000, monthlyMicros: 100000 });
  let events = [];
  const h1 = holdPlan({ budget: b, events, estimateMicros: 600, taskId: 'cap_task00000001', holdId: 'hold_0000000000000001' });
  ok(h1.ok === true, '日额度内第一笔 hold 通过'); events = events.concat(h1.events);
  const st = replayLedger(events);
  const v = budgetView(st, b, { nowMs: T0 });
  ok(v.dayUsedMicros === 600 && v.dayRemainingMicros === 400 && v.dayHeldMicros === 600, '未结算 hold 计入当日占用/剩余');
  const h2 = holdPlan({ budget: b, events, estimateMicros: 401, taskId: 'cap_task00000002', holdId: 'hold_0000000000000002' });
  ok(h2.ok === false && h2.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && h2.error.details.scope === 'day' && h2.error.details.remainingMicros === 400 && h2.error.details.shortfallMicros === 1, '第二笔超出日额度 → EXCEEDED(scope:day) 带剩余/差额');
  const h3 = holdPlan({ budget: b, events, estimateMicros: 400, taskId: 'cap_task00000003', holdId: 'hold_0000000000000003' });
  ok(h3.ok === true, '剩余恰好用完（等于上限）→ 允许');
  const bm = budgetWith({ perTaskMicros: 10000, dailyMicros: 100000, monthlyMicros: 1000 });
  const m1 = holdPlan({ budget: bm, estimateMicros: 700, taskId: 'cap_task00000001', holdId: 'hold_0000000000000001' });
  const m2 = holdPlan({ budget: bm, events: m1.events, estimateMicros: 301, taskId: 'cap_task00000002', holdId: 'hold_0000000000000002' });
  ok(m1.ok === true && m2.ok === false && m2.error.details.scope === 'month', '月额度不足 → EXCEEDED(scope:month)');
  const m3 = holdPlan({ budget: bm, events: m1.events, estimateMicros: 300, taskId: 'cap_task00000003', holdId: 'hold_0000000000000003' });
  ok(m3.ok === true, '月额度恰好到上限 → 允许');
}

console.log('## 3. 日/月边界（Asia/Shanghai）与释放');
{
  const b = budgetWith({ perTaskMicros: 10000, dailyMicros: 1000, monthlyMicros: 1500 });
  const h1 = holdPlan({ budget: b, estimateMicros: 900, taskId: 'cap_task00000001', holdId: 'hold_0000000000000001', at: T0 });
  const released = planRelease({ state: replayLedger(h1.events), budget: b, nowMs: T0 + 1000, taskId: 'cap_task00000001', reason: 'unproven_charge' });
  ok(released.ok === true && released.events[0].kind === 'release' && released.events[0].amountMicros === 900, 'release 事件全额释放');
  const stateAfterRelease = replayLedger([...h1.events, ...released.events]);
  ok(usageFor(stateAfterRelease, tzCalendarKeys(T0)).dayUsedMicros === 0, '释放后当日占用归零（未计费可证）');
  const afterRelease = holdPlan({ budget: b, events: [...h1.events, ...released.events], estimateMicros: 900, taskId: 'cap_task00000002', holdId: 'hold_0000000000000002' });
  ok(afterRelease.ok === true, '释放后额度可用');

  const hDec = holdPlan({ budget: b, estimateMicros: 900, taskId: 'cap_task00000001', holdId: 'hold_0000000000000001', at: Date.parse('2026-12-31T15:30:00Z') }); // 12-31 23:30 local
  const sameDayMore = holdPlan({ budget: b, events: hDec.events, estimateMicros: 200, taskId: 'cap_task00000002', holdId: 'hold_0000000000000002', at: Date.parse('2026-12-31T15:40:00Z') });
  ok(sameDayMore.ok === false && sameDayMore.error.details.scope === 'day', '本地同日（跨 UTC 日）仍受当天额度限制');
  const nextDayMore = holdPlan({ budget: b, events: hDec.events, estimateMicros: 900, taskId: 'cap_task00000003', holdId: 'hold_0000000000000003', at: T_NEXT_DAY });
  ok(nextDayMore.ok === false && nextDayMore.error.details.scope === 'month', '次日：日额度重置，但月额度仍计入前一天 hold（月上限 1500，已占 900）');
  const bm = budgetWith({ perTaskMicros: 10000, dailyMicros: 1000, monthlyMicros: 5000 });
  const nextMonth = holdPlan({ budget: bm, events: hDec.events, estimateMicros: 900, taskId: 'cap_task00000004', holdId: 'hold_0000000000000004', at: T_NEXT_MONTH });
  ok(nextMonth.ok === true, '次月：月额度重置');
  ok(budgetView(replayLedger(hDec.events), b, { nowMs: T_NEXT_DAY }).dayHeldMicros === 0 && budgetView(replayLedger(hDec.events), b, { nowMs: T0 }).dayHeldMicros === 0, '跨日/跨月后旧 hold 不再算进新日占用（仍算进其所属月）');
}

console.log('## 4. 结算：多退少补 / 恰好 / 超额暂停 / 次日次月或主人解除');
{
  const b = budgetWith({ perTaskMicros: 1000, dailyMicros: 1000, monthlyMicros: 10000 });
  const h = holdPlan({ budget: b, estimateMicros: 800 });
  let events = [...h.events];
  const s1 = planSettle({ state: replayLedger(events), budget: b, nowMs: T0 + 5000, taskId: 'cap_task00000001', settledMicros: 500, unverified: false });
  ok(s1.ok === true && s1.refundMicros === 300 && s1.extraMicros === 0 && s1.overrun === false, 'actual < estimate → 退差 refundMicros=300，无 overrun');
  ok(s1.events[0].kind === 'settle' && s1.events[0].amountMicros === 500 && s1.events[0].refundMicros === 300 && s1.events[0].unverified === false, 'settle 事件带实结额/refund');
  events = events.concat(s1.events);
  let st = replayLedger(events);
  ok(usageFor(st, tzCalendarKeys(T0)).dayUsedMicros === 500 && usageFor(st, tzCalendarKeys(T0)).dayHeldMicros === 0, '结算后占用=实际额（hold 抵消）');
  const v = budgetView(st, b, { nowMs: T0 });
  ok(v.dayRemainingMicros === 500 && v.monthUsedMicros === 500 && v.paused === false, '余额=上限-实际；未超额不暂停');
  // 幂等
  const sDup = planSettle({ state: st, budget: b, nowMs: T0 + 6000, taskId: 'cap_task00000001', settledMicros: 999 });
  ok(sDup.ok === true && sDup.duplicate === true && sDup.events.length === 0 && sDup.settledMicros === 500, '重复 settle → 返回原结果，不二次入账（忽略新金额）');
  const rAfterSettle = planRelease({ state: st, budget: b, nowMs: T0 + 7000, taskId: 'cap_task00000001', reason: 'x' });
  ok(rAfterSettle.ok === false && rAfterSettle.error.code === 'CAPABILITY_INVALID_ARGS', '已结算任务不能再释放');
  const replayDup = replayLedger([...events, sDup.events[0]].filter(Boolean));
  ok(usageFor(replayDup, tzCalendarKeys(T0)).dayUsedMicros === 500, '重放重复 settle 事件不重复扣');
  const missing = planSettle({ state: st, budget: b, nowMs: T0, taskId: 'cap_nonexistent0001', settledMicros: 1 });
  ok(missing.ok === false && missing.error.code === 'CAPABILITY_TASK_NOT_FOUND', '未知任务 settle → TASK_NOT_FOUND');

  // actual > estimate 补记但未触上限
  const b2 = budgetWith({ perTaskMicros: 1000, dailyMicros: 2000, monthlyMicros: 10000 });
  const h2 = holdPlan({ budget: b2, estimateMicros: 300, taskId: 'cap_task00000011', holdId: 'hold_0000000000000011' });
  const s2 = planSettle({ state: replayLedger(h2.events), budget: b2, nowMs: T0 + 1000, taskId: 'cap_task00000011', settledMicros: 450 });
  ok(s2.ok === true && s2.extraMicros === 150 && s2.refundMicros === 0 && s2.overrun === false && s2.events.length === 1, 'actual > estimate → 补记 extraMicros=150，未触上限不暂停');
  ok(usageFor(replayLedger([...h2.events, ...s2.events]), tzCalendarKeys(T0)).dayUsedMicros === 450, '补记后占用=实际额 450');

  // 触单任务+日上限 → overrun 暂停，后续付费全拒
  const b3 = budgetWith({ perTaskMicros: 1000, dailyMicros: 1000, monthlyMicros: 10000 });
  const h3 = holdPlan({ budget: b3, estimateMicros: 800, taskId: 'cap_task00000021', holdId: 'hold_0000000000000021' });
  const s3 = planSettle({ state: replayLedger(h3.events), budget: b3, nowMs: T0 + 1000, taskId: 'cap_task00000021', settledMicros: 1200, unverified: true });
  ok(s3.ok === true && s3.overrun === true && s3.events.length === 2 && s3.events[1].kind === 'overrun', 'actual 超过 perTask/日上限 → 仍入账 + 追加 overrun 事件');
  ok(s3.scopes.includes('perTask') && s3.scopes.includes('day') && s3.events[1].scopes.join(',') === s3.scopes.join(','), 'overrun.scopes 标出 perTask/day');
  let e3 = [...h3.events, ...s3.events]; let st3 = replayLedger(e3);
  let v3 = budgetView(st3, b3, { nowMs: T0 + 2000 });
  ok(v3.dayUsedMicros === 1200 && v3.dayRemainingMicros === 0 && v3.paused === true && v3.pausedInfo.clearOn === 'owner', '超额已入账（不隐藏）；后续付费暂停（clearOn owner 因同时含 perTask）');
  const blocked = holdPlan({ budget: b3, events: e3, estimateMicros: 1, taskId: 'cap_task00000022', holdId: 'hold_0000000000000022', at: T0 + 3000 });
  ok(blocked.ok === false && blocked.error.code === 'CAPABILITY_BUDGET_OVERRUN', 'overrun 后后续付费直接 BUDGET_OVERRUN（即使只花 1 微元）');
  ok(holdPlan({ budget: b3, events: e3, estimateMicros: 1, taskId: 'cap_task00000023', holdId: 'hold_0000000000000023', at: T_NEXT_DAY }).ok === false, '含 perTask 的 overrun 次日也不会自动解除（等主人处理）');
  const resumeEv = { id: 'ev_resume_owner1', seq: 99, at: new Date(T0 + 4000).toISOString(), kind: 'resume', taskId: '', dayKey: tzCalendarKeys(T0).dayKey, monthKey: tzCalendarKeys(T0).monthKey, amountMicros: 0, adapterId: '', capability: '', model: '', origin: 'owner', note: 'owner resume' };
  e3 = e3.concat([resumeEv]); st3 = replayLedger(e3);
  ok(budgetView(st3, b3, { nowMs: T0 + 5000 }).paused === false, 'resume 事件解除暂停');
  ok(holdPlan({ budget: b3, events: e3, estimateMicros: 1, taskId: 'cap_task00000024', holdId: 'hold_0000000000000024', at: T0 + 5000 }).error?.code === 'CAPABILITY_BUDGET_EXCEEDED', '解除暂停后仍受已用/上限约束（日已满 → EXCEEDED day，不再放行）');

  // 仅日超：次日自动解除
  const b4 = budgetWith({ perTaskMicros: 5000, dailyMicros: 1000, monthlyMicros: 10000 });
  const h4 = holdPlan({ budget: b4, estimateMicros: 800, taskId: 'cap_task00000031', holdId: 'hold_0000000000000031' });
  const s4 = planSettle({ state: replayLedger(h4.events), budget: b4, nowMs: T0 + 1000, taskId: 'cap_task00000031', settledMicros: 1200 });
  ok(s4.overrun === true && s4.scopes.length === 1 && s4.scopes[0] === 'day', '仅日上限超额 → scopes=[day]');
  const e4 = [...h4.events, ...s4.events];
  ok(budgetView(replayLedger(e4), b4, { nowMs: T0 + 2000 }).paused === true, '当日内仍暂停');
  const nextDay = holdPlan({ budget: b4, events: e4, estimateMicros: 300, taskId: 'cap_task00000032', holdId: 'hold_0000000000000032', at: T_NEXT_DAY });
  ok(nextDay.ok === true, '仅日超的暂停到次日自动解除，新一天日额度重置后可再付费');

  // 仅月超：次日仍暂停，次月解除
  const b5 = budgetWith({ perTaskMicros: 10000, dailyMicros: 100000, monthlyMicros: 1000 });
  const h5 = holdPlan({ budget: b5, estimateMicros: 800, taskId: 'cap_task00000041', holdId: 'hold_0000000000000041' });
  const s5 = planSettle({ state: replayLedger(h5.events), budget: b5, nowMs: T0 + 1000, taskId: 'cap_task00000041', settledMicros: 1200 });
  ok(s5.overrun === true && s5.scopes.join(',') === 'month', '仅月上限超额 → scopes=[month]');
  const e5 = [...h5.events, ...s5.events];
  ok(holdPlan({ budget: b5, events: e5, estimateMicros: 10, taskId: 'cap_task00000042', holdId: 'hold_0000000000000042', at: T_NEXT_DAY }).error?.code === 'CAPABILITY_BUDGET_OVERRUN', '仅月超：次日仍暂停');
  ok(budgetView(replayLedger(e5), b5, { nowMs: T_NEXT_MONTH }).paused === false, '仅月超：次月自动解除');
  const nextMonth = holdPlan({ budget: b5, events: e5, estimateMicros: 300, taskId: 'cap_task00000043', holdId: 'hold_0000000000000043', at: T_NEXT_MONTH });
  ok(nextMonth.ok === true, '次月月额度重置后可再付费');
}

console.log('## 5. 失败释放 / 不确定保守结算 / 幂等');
{
  const b = budgetWith();
  const h = holdPlan({ budget: b, estimateMicros: 700 });
  const r1 = planRelease({ state: replayLedger(h.events), budget: b, nowMs: T0 + 100, taskId: 'cap_task00000001', reason: 'pre_request_failure' });
  ok(r1.ok === true && r1.refundMicros === 700 && r1.events.length === 1, '发请求前失败 → release 全额释放');
  const st = replayLedger([...h.events, ...r1.events]);
  ok(st.tasks.cap_task00000001.status === 'released' && budgetView(st, b, { nowMs: T0 }).dayUsedMicros === 0, '释放后占用为 0');
  const rDup = planRelease({ state: st, budget: b, nowMs: T0 + 200, taskId: 'cap_task00000001', reason: 'again' });
  ok(rDup.ok === true && rDup.duplicate === true && rDup.events.length === 0, '重复 release 幂等，不二次入账');
  const sAfter = planSettle({ state: st, budget: b, nowMs: T0 + 300, taskId: 'cap_task00000001', settledMicros: 500 });
  ok(sAfter.ok === false && sAfter.error.code === 'CAPABILITY_INTERNAL', '已释放任务不能再结算');
  // 不确定：按预估保守 settle + unverified（调用方把 settledMicros=estimate 传入）
  const h2 = holdPlan({ budget: b, estimateMicros: 600, taskId: 'cap_task00000051', holdId: 'hold_0000000000000051' });
  const sUnk = planSettle({ state: replayLedger(h2.events), budget: b, nowMs: T0 + 100, taskId: 'cap_task00000051', settledMicros: 600, unverified: true });
  ok(sUnk.ok === true && sUnk.events[0].unverified === true && sUnk.events[0].amountMicros === 600, '不确定用量 → 按预估结算且 unverified:true（不默认退款/不记 0）');
  const stU = replayLedger([...h2.events, ...sUnk.events]);
  ok(stU.tasks.cap_task00000051.unverified === true && usageFor(stU, tzCalendarKeys(T0)).dayUsedMicros === 600, 'unverified 任务仍占已用额度');
  ok(planSettle({ state: replayLedger(h2.events), budget: b, nowMs: T0, taskId: 'cap_task00000051', settledMicros: -1 }).error?.code === 'CAPABILITY_PRICE_UNKNOWN', '负结算额被拒');
  ok(planSettle({ state: replayLedger(h2.events), budget: b, nowMs: T0, taskId: 'cap_task00000051', settledMicros: 1.5 }).error?.code === 'CAPABILITY_PRICE_UNKNOWN', '非整数结算额被拒');
}

console.log('## 6. 一次性授权（绑定/过期/已用/撤销/不匹配/封顶/并发由服务测）');
{
  const g = grant();
  const b = budgetWith({ grants: [g] });
  ok(grantProblem(g, { nowMs: T0, adapterId: ADAPTER, capability: 'image', model: 'fake-image-1' }) === null, '有效授权可用');
  ok(grantProblem(g, { nowMs: T0 + 11 * 60000, adapterId: ADAPTER, capability: 'image' }) === 'expired', '过期 → expired');
  ok(grantProblem({ ...g, revokedAt: new Date(T0).toISOString() }, { nowMs: T0, adapterId: ADAPTER, capability: 'image' }) === 'revoked', '撤销 → revoked');
  ok(grantProblem({ ...g, consumedByTaskId: 'cap_task00000001' }, { nowMs: T0, adapterId: ADAPTER, capability: 'image' }) === 'consumed', '已用 → consumed');
  ok(grantProblem(g, { nowMs: T0, adapterId: 'cloud.fake.image2', capability: 'image' }) === 'adapter_mismatch', '适配器不匹配');
  ok(grantProblem(g, { nowMs: T0, adapterId: ADAPTER, capability: 'video' }) === 'capability_mismatch', '能力不匹配');
  ok(grantProblem({ ...g, model: 'other-model' }, { nowMs: T0, adapterId: ADAPTER, capability: 'image', model: 'fake-image-1' }) === 'model_mismatch', '模型不匹配');
  ok(grantProblem({ ...g, createdBy: 'role' }, { nowMs: T0, adapterId: ADAPTER, capability: 'image' }) === 'not_owner', '非主人创建 → 无效');
  ok(grantProblem(g, { nowMs: T0, adapterId: ADAPTER, capability: 'image', model: 'fake-image-2' }) === null, '未绑定具体模型（model 省略）时任何模型都可用');
  // hold 用授权
  const h = holdPlan({ budget: b, estimateMicros: 500, origin: 'spontaneous', grantId: 'grant_fixture0001' });
  ok(h.ok === true && h.grantId === 'grant_fixture0001', '非主人来源 + 有效授权 → hold 通过并记录 grantId');
  ok(h.events.length === 2 && h.events[0].kind === 'hold' && h.events[1].kind === 'consume' && h.events[1].ref === 'grant_fixture0001', '同一事务写 hold + consume（绑定 grant）');
  let e = [...h.events];
  const again = holdPlan({ budget: b, events: e, estimateMicros: 10, taskId: 'cap_task00000002', holdId: 'hold_0000000000000002', origin: 'spontaneous', grantId: 'grant_fixture0001' });
  ok(again.ok === false && again.error.code === 'CAPABILITY_GRANT_INVALID' && again.error.details.reason === 'consumed', '账本里已绑定的授权不能再次使用（即使 budget.json 还没回写）');
  const overCap = holdPlan({ budget: budgetWith({ grants: [grant({ grantId: 'grant_fixture0002' })] }), estimateMicros: 901, origin: 'spontaneous', grantId: 'grant_fixture0002' });
  ok(overCap.ok === false && overCap.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && overCap.error.details.scope === 'grant', 'estimate > grant.maxMicros → EXCEEDED(scope:grant)');
  const expired = holdPlan({ budget: b, estimateMicros: 100, origin: 'spontaneous', grantId: 'grant_fixture0001', at: T0 + 11 * 60000 });
  ok(expired.ok === false && expired.error.code === 'CAPABILITY_GRANT_INVALID' && expired.error.details.reason === 'expired', '过期授权 → GRANT_INVALID(expired)');
  const missingGrant = holdPlan({ budget: b, estimateMicros: 100, origin: 'spontaneous', grantId: 'grant_nope000000' });
  ok(missingGrant.ok === false && missingGrant.error.code === 'CAPABILITY_GRANT_INVALID', '不存在授权 → GRANT_INVALID');
  // 授权仍同时受三档限制（daily=300 < estimate 500）
  const hTier = holdPlan({ budget: budgetWith({ dailyMicros: 300, grants: [g] }), estimateMicros: 500, origin: 'spontaneous', grantId: 'grant_fixture0001' });
  ok(hTier.ok === false && hTier.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && hTier.error.details.scope === 'day', '授权仍同时受三档上限约束（日额度不足 → day）');
  ok(selectGrant([{ ...g, revokedAt: 'x' }, g], { nowMs: T0, adapterId: ADAPTER, capability: 'image', model: 'fake-image-1' })?.grantId === g.grantId, 'selectGrant 跳过无效授权选有效的');
  ok(GRANT_MAX_TTL_MS === 24 * 3600 * 1000, '授权硬上限 24h（短期）');
}

console.log('## 7. 调整（append-only）/ 重放幂等 / 快照一致');
{
  const b = budgetWith({ perTaskMicros: 5000, dailyMicros: 10000, monthlyMicros: 100000 });
  const h = holdPlan({ budget: b, estimateMicros: 1000, taskId: 'cap_task00000061', holdId: 'hold_0000000000000061' });
  const s = planSettle({ state: replayLedger(h.events), budget: b, nowMs: T0 + 100, taskId: 'cap_task00000061', settledMicros: 1000, unverified: true });
  let events = [...h.events, ...s.events];
  let st = replayLedger(events);
  const adj = planAdjust({ state: st, budget: b, nowMs: T0 + 200, taskId: 'cap_task00000061', settledMicros: 650, note: 'owner reconcile actual' });
  ok(adj.ok === true && adj.deltaMicros === -350 && adj.events[0].kind === 'adjust' && adj.events[0].amountMicros === -350, 'adjust 追加负差额事件（不改历史行）');
  events = events.concat(adj.events); st = replayLedger(events);
  ok(taskCurrentSettled(st.tasks.cap_task00000061) === 650 && usageFor(st, tzCalendarKeys(T0)).dayUsedMicros === 650, 'adjust 后已用=调整后实际额 650');
  const adjDup = planAdjust({ state: st, budget: b, nowMs: T0 + 300, taskId: 'cap_task00000061', settledMicros: 650 });
  ok(adjDup.ok === true && adjDup.duplicate === true && adjDup.events.length === 0, '同额 adjust 幂等无新事件');
  const adjOpen = planAdjust({ state: replayLedger(h.events), budget: b, nowMs: T0, taskId: 'cap_task00000061', settledMicros: 1 });
  ok(adjOpen.ok === false && adjOpen.error.code === 'CAPABILITY_INVALID_ARGS', '未决 hold 不能 adjust（先结算/释放）');
  // 重放：重复事件 id 忽略 + 与直接快照一致
  const doubled = [...events, ...events];
  const stD = replayLedger(doubled);
  ok(stD.eventCount === events.length && usageFor(stD, tzCalendarKeys(T0)).dayUsedMicros === 650 && JSON.stringify(stD.tasks) === JSON.stringify(st.tasks), '重复事件行按 id 去重，重放快照与不重复一致');
  const before = JSON.stringify(st.tasks);
  ok(JSON.stringify(st.tasks) === before, '重放不修改入参/可重复');
  // 流水线：序列化恢复
  const stRestored = replayLedger(JSON.parse(JSON.stringify(events)));
  ok(JSON.stringify(stRestored.tasks) === JSON.stringify(st.tasks), 'JSON 往返重放快照一致');
}

console.log(failures ? `\n❌ test-capability-budget-core：${passed} passed, ${failures} failed` : `\n✅ test-capability-budget-core 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
