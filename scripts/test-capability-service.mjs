#!/usr/bin/env node
// @domain work
// @slow 需要真实文件系统锁/fsync 与并发假适配器；只在 $env:TEMP\genzai-* 临时根里写
/**
 * P76-S2 R4/R5 宿主能力内核服务集成测试（假适配器，零真实付费/网络调用）：
 * 路由/来源/守卫/占额→调用→结算/超时/取消/幂等/并发/回退/崩溃恢复/账本损坏/安全脱敏/主人控制面。
 * 所有数据根来自 os.tmpdir() 的 `genzai-cap-*` 临时目录，结束时删除；不触碰真实 data/ 或 config。
 * 运行：node scripts/test-capability-service.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createCapabilityService } from '../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js';
import {
  makeSpyHooks, freeSpeakManifest, freeAsyncSpeakManifest, freeTextManifest, paidImageManifest, paidVideoManifest, clone, MEDIA_REF, IMAGE_REF,
} from './fixtures/capabilities/fake-adapters.mjs';

let failures = 0; let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const roots = [];
function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-cap-'));
  const base = path.join(os.tmpdir(), 'genzai-');
  if (!dir.toLowerCase().startsWith(base.toLowerCase()) || path.basename(dir).length < 12) throw new Error(`临时目录越界：${dir}`);
  roots.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of roots) {
    const base = path.join(os.tmpdir(), 'genzai-');
    if (!path.resolve(dir).toLowerCase().startsWith(base.toLowerCase())) throw new Error(`拒绝清理越界路径：${dir}`);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
const READY = () => ({ state: 'ready', reasons: [] });
const session = (id = 'sess-A') => ({ scope: 'main', session: id });
function readLedgerLines(svc) {
  try { return fs.readFileSync(svc.paths.ledger, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}
function moneyEvents(svc) {
  return readLedgerLines(svc).filter((e) => ['hold', 'settle', 'release', 'consume', 'overrun', 'adjust'].includes(e.kind));
}
function readTaskFile(svc, taskId) { return JSON.parse(fs.readFileSync(path.join(svc.paths.tasks, `${taskId}.json`), 'utf8')); }
async function newService(adapters, opts = {}) {
  const dataHome = opts.dataHome || tempRoot();
  const clock = opts.clock || { now: Date.parse('2026-12-19T04:00:00Z') };
  const svc = createCapabilityService({
    dataHome, adapters, rejected: opts.rejected || [], autoTick: false, now: () => clock.now, tzOffsetMinutes: 480,
    pluginLog: () => {}, version: 'test', defaultTaskTimeoutMs: opts.defaultTaskTimeoutMs ?? 60_000, pollIntervalMs: 5,
    // P76-S2 G2：服务默认来源改为 external（fail-closed）；本文件的付费用例显式注入“可信 owner”来源解析器（个别用例自行覆盖）。
    resolveOrigin: () => 'owner',
    ...opts.serviceOptions,
  });
  await svc.ensureReady();
  svc._clock = clock;
  return svc;
}
const paidImageAdapter = (hooksOptions = {}, manifestOverrides = {}) => {
  const spy = makeSpyHooks({
    health: READY,
    estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
    execute: () => ({ status: 'succeeded', result: { media: [IMAGE_REF], revisedPrompt: 'fake cat picture' } }),
    settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }),
    ...hooksOptions,
  });
  return { adapter: { manifest: paidImageManifest(manifestOverrides), hooks: spy.hooks }, calls: spy.calls };
};
const paidBudget = async (svc, over = {}) => {
  const r1 = await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 1_000_000, dailyMicros: 5_000_000, monthlyMicros: 20_000_000, ...(over.limits || {}) }, paidAdapters: { 'cloud.fake.image': { enabled: true }, ...(over.paidAdapters || {}) } });
  return r1;
};

try {
  console.log('## 1. 免费适配器：list / run / status / 统一信封 / 严格参数');
  {
    const spy = makeSpyHooks({ health: READY, estimate: () => ({ ok: true, quantity: 1, unit: 'request', estimateMicros: 0 }) });
    const svc = await newService([{ manifest: freeSpeakManifest(), hooks: spy.hooks }]);
    const list = await svc.invoke('list', { action: 'list' }, session());
    ok(list.ok === true && Array.isArray(list.capabilities) && list.capabilities.length === 8, 'list 返回 8 个模型能力');
    const speak = list.capabilities.find((c) => c.id === 'speak');
    ok(speak && speak.adapters.length === 1 && speak.adapters[0].id === 'local.fake.speak' && speak.adapters[0].health.state === 'ready', 'list 形状：adapters 带 id/health');
    ok(speak.default && speak.default.adapter === 'local.fake.speak' && speak.default.model === 'fake-tts-1', 'list default = 本地就绪适配器+模型');
    ok(speak.paidAllowedForYou === false && typeof speak.budgetHint === 'string' && /0|关闭|未/.test(speak.budgetHint), 'list 说明付费默认关闭（paidAllowedForYou=false + budgetHint）');
    ok(list.paid.enabledCount === 0 && typeof list.paid.dayRemainingMicros === 'number', 'list paid 摘要');
    const other = list.capabilities.find((c) => c.id === 'image');
    ok(other && other.adapters.length === 0 && typeof other.hint === 'string' && /没有适配器/.test(other.hint), '没有适配器的能力给"缺什么"一句提示');
    const listAll = await svc.invoke('list', { action: 'list', includeUnavailable: true, capability: 'speak' }, session());
    ok(listAll.capabilities.length === 1, 'list 可按 capability 过滤');

    // 未知字段（origin/budget/...）→ 统一 CAPABILITY_INVALID_ARGS 信封，零调用
    for (const field of ['origin', 'owner', 'token', 'budget', 'grantId']) {
      const bad = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' }, [field]: 'owner' }, session());
      ok(bad.ok === false && bad.error.code === 'CAPABILITY_INVALID_ARGS', `顶层多传 ${field} → CAPABILITY_INVALID_ARGS 信封`);
    }
    ok(spy.calls.execute === 0, '非法参数 → execute 零调用');
    const badParam = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi', origin: 'owner' } }, session());
    ok(badParam.ok === false && badParam.error.code === 'CAPABILITY_INVALID_ARGS', 'params 内 origin → INVALID_ARGS');
    const badCap = await svc.invoke('run', { action: 'run', capability: 'teleport', params: {} }, session());
    ok(badCap.ok === false && badCap.error.code === 'CAPABILITY_UNKNOWN_CAPABILITY', '未知能力 → UNKNOWN_CAPABILITY');
    const badAction = await svc.invoke('run', { action: 'delete', capability: 'speak', params: { text: 'hi' } }, session());
    ok(badAction.ok === false && badAction.error.code === 'CAPABILITY_INVALID_ARGS', '未知 action → INVALID_ARGS');
    const wrongScope = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' } }, { scope: 'qq', session: 'x' });
    ok(wrongScope.ok === false && wrongScope.error.code === 'CAPABILITY_DENIED_SCOPE', 'scope 非 main → DENIED_SCOPE（服务层再验）');

    // 正常免费同步 run
    const env = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: '你好，念一句' } }, session());
    ok(env.ok === true && env.status === 'succeeded' && env.capability === 'speak' && String(env.taskId).startsWith('cap_'), '免费同步 run → ok:true/succeeded/taskId');
    ok(env.adapter === 'local.fake.speak' && env.model === 'fake-tts-1' && env.result?.media?.[0]?.mediaId === MEDIA_REF.mediaId, '信封带 adapter/model/result');
    ok(env.error === null && env.usage.estimatedCostMicros === 0 && env.usage.settledCostMicros === 0 && env.usage.unverified === false && env.usage.currency === 'CNY', '免费调用 usage 记 0 元且仍记用量');
    ok(env.budget.paid === false && env.budget.held === false && env.budget.dayUsedMicros === 0, '免费调用 budget.paid=false / 不占金额额度');
    ok(env.trace.kind === 'model' && env.trace.origin === 'owner' && env.trace.requestedBy === 'main' && env.trace.adapter === 'local.fake.speak' && typeof env.trace.elapsedMs === 'number' && env.trace.finishedAt, 'trace 带 kind/origin/requestedBy/adapter/耗时');
    ok(spy.calls.execute === 1 && spy.calls.estimate === 1 && spy.calls.settle === 1 && spy.calls.health >= 1, '免费执行链 estimate→execute→settle 各一次');
    ok(readLedgerLines(svc).length === 0, '免费调用不写金额 hold 账本（只留任务记录）');
    const taskFile = readTaskFile(svc, env.taskId);
    ok(taskFile.state === 'succeeded' && !JSON.stringify(taskFile).includes('你好，念一句'), '任务记录成功，且不落 prompt 正文');
    // status
    const st = await svc.invoke('status', { action: 'status', taskId: env.taskId }, session());
    ok(st.ok === true && st.taskId === env.taskId && st.status === 'succeeded' && st.result?.media, 'status 单个任务返回成功信封（含 result）');
    const stOther = await svc.invoke('status', { action: 'status', taskId: env.taskId }, session('sess-B'));
    ok(stOther.ok === false && stOther.error.code === 'CAPABILITY_TASK_NOT_FOUND', 'status 跨会话 → TASK_NOT_FOUND');
    const stList = await svc.invoke('status', { action: 'status', limit: 5 }, session());
    ok(stList.ok === true && Array.isArray(stList.tasks) && stList.tasks.length === 1 && stList.tasks[0].taskId === env.taskId, 'status 不带 taskId → 最近任务摘要');
    ok(Array.isArray(stList.adaptersHealth) && stList.budget && stList.budget.capsSet === false, 'status 列表带 adaptersHealth/budget');
    ok(!JSON.stringify(stList).includes('你好，念一句'), 'status 列表摘要不含 prompt 正文');
    const cancelDone = await svc.invoke('cancel', { action: 'cancel', taskId: env.taskId }, session());
    ok(cancelDone.ok === false && cancelDone.error.code === 'CAPABILITY_TASK_FINISHED', '取消已终态任务 → TASK_FINISHED');
    const cancelOther = await svc.invoke('cancel', { action: 'cancel', taskId: env.taskId }, session('sess-B'));
    ok(cancelOther.ok === false && cancelOther.error.code === 'CAPABILITY_TASK_NOT_FOUND', '取消他人任务 → TASK_NOT_FOUND');
    svc.close();
  }

  console.log('## 2. 守卫与来源：睡眠 / 自选 / 意图 / profile / 付费来源');
  {
    const spy = makeSpyHooks({ health: READY });
    let guards = {};
    let origin = 'owner';
    const svc = await newService([{ manifest: freeSpeakManifest(), hooks: spy.hooks }], { serviceOptions: { guardContext: () => guards, resolveOrigin: () => origin } });
    const args = { action: 'run', capability: 'speak', params: { text: 'hi' } };
    const sleep = await svc.invoke('run', args, session());
    guards = { lifeSleeping: true };
    const sleepEnv = await svc.invoke('run', args, session());
    ok(sleep.ok === true, '基线（醒着/非自选）放行'); ok(sleepEnv.ok === false && sleepEnv.error.code === 'CAPABILITY_DENIED_SLEEPING', '睡眠 → CAPABILITY_DENIED_SLEEPING');
    const executed = spy.calls.execute;
    guards = { selfWorkActive: true };
    const selfEnv = await svc.invoke('run', args, session());
    ok(selfEnv.ok === false && selfEnv.error.code === 'CAPABILITY_DENIED_SCOPE', '自选回合未放行 → CAPABILITY_DENIED_SCOPE（零调用）');
    ok(spy.calls.execute === executed, '自选回合拒绝时 execute 未调用');
    guards = { intentActive: true };
    const intentEnv = await svc.invoke('run', args, session());
    ok(intentEnv.ok === false && intentEnv.error.code === 'CAPABILITY_DENIED_SCOPE', '意图回合未放行 → CAPABILITY_DENIED_SCOPE');
    guards = { profile: 'qq' };
    const qqEnv = await svc.invoke('run', args, session());
    ok(qqEnv.ok === false && qqEnv.error.code === 'CAPABILITY_DENIED_SCOPE', 'profile=qq → DENIED_SCOPE');
    guards = {};
    const listSleep = await svc.invoke('list', { action: 'list' }, session());
    guards = { lifeSleeping: true };
    const listSleep2 = await svc.invoke('list', { action: 'list' }, session());
    ok(listSleep.ok === true && listSleep2.ok === true, 'list 只读不受睡眠冻结（工具守卫只冻结 home_capability 的执行；list 在守卫外被拦，服务本身只读）');
    svc.close();
  }
  {
    // 付费来源：spontaneous/external/system 无授权 → PAID_NOT_ALLOWED 零调用
    let origin = 'spontaneous';
    const paid = paidImageAdapter();
    const svc = await newService([paid.adapter], { serviceOptions: { resolveOrigin: () => origin } });
    await paidBudget(svc);
    for (const o of ['spontaneous', 'external', 'system']) {
      origin = o;
      const before = paid.calls.execute;
      const env = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: `key-origin-${o}` }, session());
      ok(env.ok === false && env.error.code === 'CAPABILITY_PAID_NOT_ALLOWED', `${o} 来源付费 → PAID_NOT_ALLOWED`);
      ok(paid.calls.execute === before, `${o} 来源拒绝时 execute 零调用`);
    }
    ok(moneyEvents(svc).length === 0, '来源拒绝不写 hold/结算账本');
    origin = 'owner';
    const good = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: 'key-origin-owner-ok' }, session());
    ok(good.ok === true && good.status === 'succeeded' && good.usage.settledCostMicros === 200000, 'owner 来源付费正常执行并结算');
    svc.close();
  }

  console.log('## 3. 付费闸：默认禁用/0 上限/启用/三档/价格未知零请求/估价钩子');
  {
    const paid = paidImageAdapter();
    const svc = await newService([paid.adapter]);
    const runArgs = { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', model: 'fake-image-1', idempotencyKey: 'key-budget-0001' };
    const disabled = await svc.invoke('run', runArgs, session());
    ok(disabled.ok === false && disabled.error.code === 'CAPABILITY_ADAPTER_DISABLED', '付费适配器默认禁用 → ADAPTER_DISABLED');
    ok(paid.calls.execute === 0, '禁用时 execute 零调用');
    ok(readLedgerLines(svc).length === 0, '禁用时不写 hold');
    // 启用但三档 0
    await svc.updateBudget({ action: 'set', paidAdapters: { 'cloud.fake.image': { enabled: true } } });
    const noLimits = await svc.invoke('run', runArgs, session());
    ok(noLimits.ok === false && noLimits.error.code === 'CAPABILITY_BUDGET_NOT_SET', '启用但三档默认 0 → BUDGET_NOT_SET');
    ok(paid.calls.execute === 0, 'BUDGET_NOT_SET 时 execute 零调用');
    // 只设一项 >0 仍 NOT_SET
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000 } });
    ok((await svc.invoke('run', runArgs, session())).error?.code === 'CAPABILITY_BUDGET_NOT_SET', '三档只设一项 → 仍 BUDGET_NOT_SET');
    // perTask 不足（estimate 200000 > 100000）
    const r1 = await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 100000, dailyMicros: 500000, monthlyMicros: 1000000 } });
    ok(r1.ok === true && r1.budget.limits.perTaskMicros === 100000, '主人设三档上限（整数微元）成功');
    const perTask = await svc.invoke('run', runArgs, session());
    ok(perTask.ok === false && perTask.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && perTask.error.details.scope === 'perTask', 'estimate > perTask → EXCEEDED(scope perTask)');
    ok(paid.calls.execute === 0 && moneyEvents(svc).length === 0, '超单任务上限 → execute 零调用、无 hold');
    // perTask 恰好等于 → 允许；但日额度不足
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 200000, dailyMicros: 150000 } });
    const day = await svc.invoke('run', runArgs, session());
    ok(day.ok === false && day.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && day.error.details.scope === 'day', '日额度不足 → EXCEEDED(scope day)');
    await svc.updateBudget({ action: 'set', limits: { dailyMicros: 500000, monthlyMicros: 150000, perTaskMicros: 200000 } });
    const month = await svc.invoke('run', runArgs, session());
    ok(month.ok === false && month.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && month.error.details.scope === 'month', '月额度不足 → EXCEEDED(scope month)');
    ok(paid.calls.execute === 0, '三档拒绝时 execute 零调用');
    // 恰好等于三档 → 允许
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 200000, dailyMicros: 200000, monthlyMicros: 200000 } });
    const exact = await svc.invoke('run', runArgs, session());
    ok(exact.ok === true && exact.status === 'succeeded' && exact.usage.settledCostMicros === 200000, '恰好等于三档上限 → 允许');
    ok(exact.budget.dayUsedMicros === 200000 && exact.budget.dayRemainingMicros === 0 && exact.budget.monthUsedMicros === 200000 && exact.budget.perTaskCapMicros === 200000, '信封 budget 块反映已用/剩余/单任务上限');
    ok(exact.budget.paid === true && exact.budget.held === false && exact.budget.overrun === false, '结算后 paid=true/held=false/overrun=false');
    ok(paid.calls.execute === 1, '仅恰好等于那次真的调用 execute');
    svc.close();
  }
  {
    // 价格未知零请求：estimate 钩子也不该被调
    const noPriceM = paidImageManifest();
    noPriceM.capabilities[0].models.push({ id: 'fake-image-2', label: 'Fake Image 2', input: ['text'], output: ['image'] });
    noPriceM.cost.pricing = [{ model: 'fake-image-2', unit: 'image', unitPriceMicros: 200000, minChargeMicros: 200000, priceSource: 'fixture://x', pricedAt: '2026-12-19' }];
    const noPrice = paidImageAdapter({}, noPriceM);
    const svc = await newService([noPrice.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const r = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat', n: 1 }, adapter: 'cloud.fake.image' }, session());
    ok(r.ok === false && r.error.code === 'CAPABILITY_PRICE_UNKNOWN', '价格表未覆盖所选模型 → CAPABILITY_PRICE_UNKNOWN');
    ok(noPrice.calls.estimate === 0 && noPrice.calls.execute === 0, '价格未知 → estimate 与 execute 都零调用');
    const listed = await svc.invoke('list', { action: 'list', capability: 'image', includeUnavailable: true }, session());
    const ad = listed.capabilities[0].adapters.find((a) => a.id === 'cloud.fake.image');
    ok(ad && ad.health.state === 'unconfigured' && ad.health.reasons.some((x) => x.code === 'PRICE_UNKNOWN'), 'list 对价格未知的付费适配器显示 unconfigured + PRICE_UNKNOWN');
    svc.close();
  }
  for (const [label, estimate] of [
    ['估价钩子失败 {ok:false}', () => ({ ok: false, code: 'CAPABILITY_PRICE_UNKNOWN' })],
    ['估价钩子抛错', () => { throw new Error('boom LEAK9988776655ABCDEFGHIJKLMNOP'); }],
    ['估价返回 NaN', () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: NaN })],
    ['估价返回负数', () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: -5 })],
    ['估价返回浮点', () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 1.5 })],
  ]) {
    const paid = paidImageAdapter({ estimate });
    const svc = await newService([paid.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const r = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(r.ok === false && r.error.code === 'CAPABILITY_PRICE_UNKNOWN', `${label} → PRICE_UNKNOWN（零请求）`);
    ok(paid.calls.execute === 0 && moneyEvents(svc).length === 0 && !JSON.stringify(r).includes('LEAK9988776655'), `${label}：execute 零调用、无 hold、错误不回显异常/密钥`);
    svc.close();
  }

  console.log('## 4. 结算：退差/补记/超支 overrun/失败可证未计费释放/不确定保守结算/脱敏');
  {
    // 实际 < 预估：退差
    const refund = paidImageAdapter({ estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 300000 }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 120000 }) });
    const svc = await newService([refund.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 300000, dailyMicros: 300000, monthlyMicros: 300000 } });
    const env = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(env.ok === true && env.usage.estimatedCostMicros === 300000 && env.usage.settledCostMicros === 120000 && env.usage.unverified === false, 'actual<estimate → 按实际结算 120000（退差 180000）');
    const lines = readLedgerLines(svc);
    const settleEv = lines.find((e) => e.kind === 'settle');
    ok(settleEv && settleEv.amountMicros === 120000 && settleEv.refundMicros === 180000 && settleEv.extraMicros === 0 && settleEv.estimateMicros === 300000, 'ledger settle 带 amount/refund/extra/estimate');
    ok(env.budget.dayUsedMicros === 120000 && env.budget.dayRemainingMicros === 180000, '预算视图按实际额计占用，退差回到剩余额度');
    ok(env.usage.priceSource && /fixture/.test(env.usage.priceSource), 'usage 带 priceSource 留痕');
    svc.close();
  }
  {
    // 实际 > 预估：补记 + 触上限 overrun，后续付费拒到主人处理
    const extra = paidImageAdapter({ estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 100000 }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 300000 }) });
    const svc = await newService([extra.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 200000, dailyMicros: 250000, monthlyMicros: 1000000 } });
    const env = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(env.ok === true && env.status === 'succeeded' && env.usage.settledCostMicros === 300000 && env.usage.estimatedCostMicros === 100000, 'actual>estimate：结果仍返回（已花钱），按实际 300000 入账');
    ok(env.budget.overrun === true && env.budget.dayUsedMicros === 300000 && env.budget.dayRemainingMicros === 0, '触上限 → budget.overrun:true，已用照实显示');
    const lines = readLedgerLines(svc);
    const se = lines.find((e) => e.kind === 'settle'); const ov = lines.find((e) => e.kind === 'overrun');
    ok(se && se.amountMicros === 300000 && se.extraMicros === 200000 && se.refundMicros === 0, 'ledger 补记 extraMicros=200000');
    ok(ov && Array.isArray(ov.scopes) && ov.scopes.includes('perTask') && ov.scopes.includes('day'), 'ledger 追加 overrun 事件（scopes: perTask/day）');
    const next = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'dog' }, adapter: 'cloud.fake.image' }, session());
    ok(next.ok === false && next.error.code === 'CAPABILITY_BUDGET_OVERRUN', 'overrun 后后续付费 → CAPABILITY_BUDGET_OVERRUN');
    ok(extra.calls.execute === 1, 'overrun 后续付费 execute 零调用（总调用保持 1）');
    ok(svc.buildEnvelope(readTaskFile(svc, env.taskId)).budget.overrun === true, '任务信封持续标 overrun');
    // 主人调额 → 解除暂停并提高上限；次日仍保持已用不清零
    const fixed = await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 800000, monthlyMicros: 2000000 } });
    ok(fixed.ok === true && fixed.view.paused === false, '主人调额后解除暂停（append resume）');
    ok(readLedgerLines(svc).some((e) => e.kind === 'resume'), 'ledger 记 resume 审计事件');
    ok(fixed.view.dayUsedMicros === 300000, '调额不清零已花费（仍记 300000）');
    const again = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'dog' }, adapter: 'cloud.fake.image' }, session());
    ok(again.ok === true && extra.calls.execute === 2, '主人处理后可继续付费（仍需额度足够）');
    svc.close();
  }
  {
    // 失败：可证未计费 → 释放；不确定 → 按预估保守结算 unverified；原始异常脱敏
    const uncharged = paidImageAdapter({ execute: () => ({ ok: false, error: { code: 'QUOTA' }, charged: false }) });
    const svc = await newService([uncharged.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const r1 = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(r1.ok === false && r1.error.code === 'CAPABILITY_QUOTA_EXCEEDED', '供应商 QUOTA → CAPABILITY_QUOTA_EXCEEDED');
    ok(r1.usage.settledCostMicros === 0 && r1.budget.dayUsedMicros === 0 && r1.budget.held === false, '可证未计费（charged:false）→ 全额释放，dayUsed=0');
    ok(readLedgerLines(svc).some((e) => e.kind === 'release') && !readLedgerLines(svc).some((e) => e.kind === 'settle'), 'ledger 记 release 而非 settle');
    svc.close();
  }
  {
    const secret = 'Bearer SUPERSECRET1234567890';
    const throwing = paidImageAdapter({ execute: () => { const e = new Error(`upstream failed with Authorization: Bearer ${secret} stack at x.js:1:2`); e.code = 'ECONNRESET'; throw e; } });
    const svc = await newService([throwing.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const r = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(r.ok === false && r.error.code === 'CAPABILITY_UNAVAILABLE' && r.status === 'failed', '原始 ECONNRESET → 归一 CAPABILITY_UNAVAILABLE（请求已发出后异常）');
    ok(!JSON.stringify(r).includes(secret) && !JSON.stringify(r).includes('Authorization') && !JSON.stringify(r).includes('x.js:1:2'), '错误信封脱敏：不含假密钥/Authorization/堆栈');
    ok(r.usage.unverified === true && r.usage.settledCostMicros === 200000 && r.budget.dayUsedMicros === 200000 && r.budget.held === false, '不确定/已计费 → 按预估 200000 保守结算 unverified:true（不默认退款）');
    const lines = readLedgerLines(svc);
    const se = lines.find((e) => e.kind === 'settle');
    ok(se && se.amountMicros === 200000 && se.unverified === true, 'ledger settle 金额=预估、unverified:true');
    ok(!JSON.stringify(lines).includes(secret) && !JSON.stringify(lines).includes('cat'), '账本不含密钥/原始异常/prompt 正文');
    ok(!fs.readFileSync(svc.paths.ledger, 'utf8').includes(secret), 'ledger.jsonl 原文无假密钥');
    svc.close();
  }
  {
    // settle 钩子没有/返回垃圾 → 仍保守记预估 unverified（不能归零）
    const noSettle = paidImageAdapter({ settle: undefined });
    delete noSettle.adapter.hooks.settle;
    const svc = await newService([noSettle.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const r = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat', model: 'x' }, adapter: 'cloud.fake.image' }, session());
    ok(r.ok === false && r.error.code === 'CAPABILITY_INVALID_ARGS', '未知 params 字段 → INVALID_ARGS（此例 model 非法）');
    const r2 = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(r2.ok === true && r2.usage.unverified === true && r2.usage.settledCostMicros === 200000, '适配器无 settle 钩子 → 按预估结算 unverified:true');
    svc.close();
  }

  console.log('## 5. 异步：pending/status/waitMs/poll/幂等 replay/取消/不可取消/超时');
  {
    let polls = 0;
    const asyncAdapter = paidImageAdapter({
      execute: () => ({ status: 'pending', providerTaskId: 'prov-1', pollAfterMs: 5, timeoutMs: 30000 }),
      poll: () => { polls += 1; return polls < 2 ? { status: 'running', progress: { percent: 45, stage: 'rendering' } } : { status: 'succeeded', result: { media: [IMAGE_REF] }, providerUsage: { quantity: 1 } }; },
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }),
    });
    const svc = await newService([asyncAdapter.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const runArgs = { action: 'run', capability: 'image', params: { prompt: '一只猫' }, adapter: 'cloud.fake.image', idempotencyKey: 'idem-key-000001' };
    const pending = await svc.invoke('run', runArgs, session());
    ok(pending.ok === true && ['queued', 'running'].includes(pending.status) && pending.taskId && pending.budget.held === true && pending.budget.paid === true, '异步 execute pending → 返回 queued/running + taskId + budget.held:true');
    ok(pending.usage.estimatedCostMicros === 200000 && pending.usage.settledCostMicros === 0, '中间态 usage 只显示预估');
    ok(asyncAdapter.calls.execute === 1 && readLedgerLines(svc).some((e) => e.kind === 'hold' && e.taskId === pending.taskId), '先持久 hold（ledger 有 hold）才调用 execute');
    const st1 = await svc.invoke('status', { action: 'status', taskId: pending.taskId }, session());
    ok(st1.ok === true && ['queued', 'running', 'succeeded'].includes(st1.status), 'status 可查任务中间态/终态');
    const done = await svc.invoke('status', { action: 'status', taskId: pending.taskId, waitMs: 1000 }, session());
    ok(done.ok === true && done.status === 'succeeded' && done.result?.media, 'status + waitMs 长轮询到终态，返回 result');
    ok(done.usage.settledCostMicros === 200000 && done.budget.held === false, '异步成功 → 结算实际额，hold 解除');
    // 幂等重放：同 key + 同参数 → 同一 taskId，不二次占额/不二次请求
    const replay1 = await svc.invoke('run', runArgs, session());
    ok(replay1.ok === true && replay1.taskId === pending.taskId && replay1.status === 'succeeded', '同会话同 idempotencyKey+同参数重放 → 同一任务结果');
    ok(asyncAdapter.calls.execute === 1 && readLedgerLines(svc).filter((e) => e.kind === 'hold').length === 1, '幂等重放不二次占额、不二次 execute');
    const conflict = await svc.invoke('run', { ...runArgs, params: { prompt: '一只狗' } }, session());
    ok(conflict.ok === false && conflict.error.code === 'CAPABILITY_INVALID_ARGS', '同 key 不同参数 → INVALID_ARGS');
    const otherSession = await svc.invoke('run', runArgs, session('sess-B'));
    ok(otherSession.ok === true && otherSession.taskId !== pending.taskId, '同 key 不同会话 → 各算各的（新建任务）');
    ok(asyncAdapter.calls.execute === 2, '跨会话新任务真的再次 execute');
    svc.close();
  }
  {
    // waitMs 内未完成 → 返回排队/运行中，不取消任务
    const hanging = paidImageAdapter({ execute: () => ({ status: 'pending', providerTaskId: 'p-hang', pollAfterMs: 100000 }), poll: () => ({ status: 'running', progress: { stage: 'rendering' } }), cancel: () => ({ ok: true }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }) });
    const svc = await newService([hanging.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const t0 = Date.now();
    const r = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', waitMs: 40 }, session());
    ok(Date.now() - t0 >= 25 && r.ok === true && ['queued', 'running'].includes(r.status) && r.taskId, 'waitMs 到点未完成 → 返回 queued/running + taskId（不取消任务）');
    ok(r.budget.held === true, '等待超时后任务仍占额 held');
    const cancel = await svc.invoke('cancel', { action: 'cancel', taskId: r.taskId }, session());
    ok(cancel.ok === false && cancel.status === 'cancelled' && cancel.error.code === 'CAPABILITY_CANCELLED', '取消成功 → 终态信封 ok:false / cancelled + CAPABILITY_CANCELLED');
    ok(cancel.usage.settledCostMicros === 200000 && cancel.usage.unverified === true, '取消时适配器未证明未计费 → 按预估保守结算 unverified:true');
    ok(readLedgerLines(svc).some((e) => e.kind === 'settle' && e.taskId === r.taskId), '取消也走结算入账');
    const cancel2 = await svc.invoke('cancel', { action: 'cancel', taskId: r.taskId }, session());
    ok(cancel2.ok === false && cancel2.error.code === 'CAPABILITY_TASK_FINISHED', '再次取消已终态 → TASK_FINISHED');
    // 取消证明未计费 → 释放
    const freeCancel = paidImageAdapter({ execute: () => ({ status: 'pending', providerTaskId: 'p-free' }), cancel: () => ({ ok: true, charged: false }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }) });
    const svc2 = await newService([freeCancel.adapter]);
    await paidBudget(svc2, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const p2 = await svc2.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    const c2 = await svc2.invoke('cancel', { action: 'cancel', taskId: p2.taskId }, session());
    ok(c2.ok === false && c2.status === 'cancelled' && c2.error.code === 'CAPABILITY_CANCELLED' && c2.usage.settledCostMicros === 0 && c2.budget.dayUsedMicros === 0, '取消且 cancel 钩子 charged:false → 释放，不收费');
    ok(readLedgerLines(svc2).some((e) => e.kind === 'release') && !readLedgerLines(svc2).some((e) => e.kind === 'settle'), 'charged:false 取消 → ledger release');
    svc.close(); svc2.close();
  }
  {
    // cancel:'none' → NOT_CANCELABLE，任务保持 running
    const spy = makeSpyHooks({ health: READY, estimate: () => ({ ok: true, quantity: 1, unit: 'second', estimateMicros: 400000 }), execute: () => ({ status: 'pending', providerTaskId: 'vid-1' }), poll: () => ({ status: 'running' }), settle: () => ({ ok: true, quantity: 4, unit: 'second', settledMicros: 400000 }) });
    const video = paidVideoManifest();
    const svc = await newService([{ manifest: video, hooks: spy.hooks }]);
    await svc.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 }, paidAdapters: { 'dsh.fake.video': { enabled: true } } });
    const p = await svc.invoke('run', { action: 'run', capability: 'video', params: { prompt: 'cat', mode: 't2v', resolution: '768P', durationSec: 4 }, adapter: 'dsh.fake.video' }, session());
    ok(p.ok === true && p.status === 'queued' || p.status === 'running', '付费视频异步提交 → pending', JSON.stringify(p).slice(0, 200));
    const c = await svc.invoke('cancel', { action: 'cancel', taskId: p.taskId }, session());
    ok(c.ok === false && c.error.code === 'CAPABILITY_NOT_CANCELABLE', 'cancel:none → CAPABILITY_NOT_CANCELABLE');
    ok(readTaskFile(svc, p.taskId).state !== 'cancelled' && readTaskFile(svc, p.taskId).awaiting === true, '不可取消时任务继续运行/等待，不被误标终态');
    ok(spy.calls.cancel === 0, 'cancel:none 不调用适配器 cancel 钩子');
    svc.close();
  }
  {
    // 超时 → CAPABILITY_TIMEOUT，按预估保守结算 unverified
    const clock = { now: Date.parse('2026-12-19T04:00:00Z') };
    const spy = makeSpyHooks({ health: READY, estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }), execute: () => ({ status: 'pending', providerTaskId: 'slow-1', timeoutMs: 5000 }), poll: () => ({ status: 'running' }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 999999 }) });
    const paid = { manifest: paidImageManifest(), hooks: spy.hooks };
    const svc = await newService([paid], { clock });
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const p = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(p.ok === true && ['queued', 'running'].includes(p.status), '异步任务入队');
    clock.now += 10_000;
    await svc.tick(clock.now);
    const timedOut = await svc.invoke('status', { action: 'status', taskId: p.taskId }, session());
    ok(timedOut.ok === false && timedOut.status === 'failed' && timedOut.error.code === 'CAPABILITY_TIMEOUT', '超时 → failed + CAPABILITY_TIMEOUT');
    ok(timedOut.usage.settledCostMicros === 200000 && timedOut.usage.unverified === true && timedOut.budget.held === false, '超时 → 按预估保守结算 unverified（不按适配器事后值）');
    const lines = readLedgerLines(svc);
    ok(lines.filter((e) => e.kind === 'settle' && e.taskId === p.taskId).length === 1, '超时只结算一次（重复 tick 不重复入账）');
    await svc.tick(clock.now + 1);
    ok(readLedgerLines(svc).filter((e) => e.kind === 'settle' && e.taskId === p.taskId).length === 1 && readLedgerLines(svc).length === lines.length, '终态后继续 tick 不重复结算');
    svc.close();
  }

  console.log('## 6. 并发/原子：最后余额只放行一笔、并发不同任务不串账、同一授权只消费一次');
  {
    let releaseExec;
    const gate = new Promise((resolve) => { releaseExec = resolve; });
    const paid = paidImageAdapter({
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 60000 }),
      execute: async () => { await gate; return { status: 'succeeded', result: { media: [IMAGE_REF] } }; },
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 60000 }),
    });
    const svc = await newService([paid.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 100000, dailyMicros: 100000, monthlyMicros: 100000 } });
    const runs = [1, 2, 3].map((i) => svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: `race-key-0000${i}` }, session()));
    // 等第一笔进入 execute（hold 已持久化），其余应已在临界区被拒或等待
    await new Promise((r) => setTimeout(r, 120));
    ok(paid.calls.execute === 1, '并发三笔争最后余额：只有一笔进入 execute');
    ok(readLedgerLines(svc).filter((e) => e.kind === 'hold').length === 1, '并发三笔只有一个 hold');
    releaseExec();
    const results = await Promise.all(runs);
    const oks = results.filter((r) => r.ok === true);
    const rejected = results.filter((r) => r.ok === false);
    ok(oks.length === 1 && rejected.length === 2, '并发三笔：恰好 1 成功、2 被拒');
    ok(rejected.every((r) => r.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && r.error.details.scope === 'day'), '其余两笔 → BUDGET_EXCEEDED(scope day)');
    ok(paid.calls.execute === 1 && readLedgerLines(svc).filter((e) => e.kind === 'settle').length === 1, '只有一笔 settle/请求');
    ok(paid.calls.execute === 1, '被拒两笔 execute 零调用');
    svc.close();
  }
  {
    // 并发不同 task 不串账：额度足够两笔都成功，各自独立 hold/settle/taskId
    const paid = paidImageAdapter({
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 50000 }),
      execute: async () => { await new Promise((r) => setTimeout(r, 20)); return { status: 'succeeded', result: { media: [IMAGE_REF] } }; },
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 50000 }),
    });
    const svc = await newService([paid.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 50000, dailyMicros: 200000, monthlyMicros: 200000 } });
    const results = await Promise.all([1, 2].map((i) => svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: `cat${i}` }, adapter: 'cloud.fake.image', idempotencyKey: `parallel-key-${i}00` }, session())));
    ok(results.every((r) => r.ok === true) && results[0].taskId !== results[1].taskId, '并发两笔（额度充足）都成功且 taskId 不同');
    const lines = readLedgerLines(svc);
    ok(lines.filter((e) => e.kind === 'hold').length === 2 && lines.filter((e) => e.kind === 'settle').length === 2, '每笔各自 hold/settle 各一（不串账）');
    ok(new Set(lines.filter((e) => e.kind === 'hold').map((e) => e.holdId)).size === 2, '两笔 holdId 唯一');
    ok(results[0].usage.settledCostMicros === 50000 && results[1].usage.settledCostMicros === 50000 && results[0].budget.dayUsedMicros === 100000, '两笔合计已用 100000，各 50000');
    svc.close();
  }
  {
    // 同一 idempotencyKey 并发重放：只占一次额/只执行一次
    let n = 0;
    const paid = paidImageAdapter({
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
      execute: async () => { n += 1; await new Promise((r) => setTimeout(r, 30)); return { status: 'succeeded', result: { media: [IMAGE_REF] } }; },
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }),
    });
    const svc = await newService([paid.adapter]);
    await paidBudget(svc, { limits: { perTaskMicros: 200000, dailyMicros: 400000, monthlyMicros: 400000 } });
    const args = { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: 'same-key-000001' };
    const [a, b] = await Promise.all([svc.invoke('run', args, session()), svc.invoke('run', args, session())]);
    ok(a.ok === true && b.ok === true && a.taskId === b.taskId, '同 key 并发重放 → 返回同一 taskId');
    ok(paid.calls.execute === 1 && n === 1, '同 key 并发重放只 execute 一次');
    ok(readLedgerLines(svc).filter((e) => e.kind === 'hold').length === 1, '同 key 并发重放只一个 hold');
    svc.close();
  }
  {
    // 一次性授权：并发同 grant 只一任务消费；仍受三档限制；过期/撤销/不匹配拒绝
    let origin = 'spontaneous';
    const paid = paidImageAdapter({
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 60000 }),
      execute: async () => { await new Promise((r) => setTimeout(r, 30)); return { status: 'succeeded', result: { media: [IMAGE_REF] } }; },
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 60000 }),
    });
    const svc = await newService([paid.adapter], { serviceOptions: { resolveOrigin: () => origin } });
    await paidBudget(svc, { limits: { perTaskMicros: 100000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const g = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', model: 'fake-image-1', maxMicros: 60000, ttlMs: 600000, note: 'fixture one-shot' });
    ok(g.ok === true && g.grant?.grantId?.startsWith('grant_') && g.grant.consumedByTaskId === null && g.grant.createdBy === 'owner' && g.grant.maxMicros === 60000, '主人创建一次性封顶授权（绑定 adapter/capability/model，短期）');
    const results = await Promise.all([1, 2].map((i) => svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: `grant-race-00${i}` }, session())));
    const oks = results.filter((r) => r.ok === true); const bads = results.filter((r) => r.ok === false);
    ok(oks.length === 1 && bads.length === 1, '并发两笔用同一一次性授权：只放行一笔');
    ok(['CAPABILITY_PAID_NOT_ALLOWED', 'CAPABILITY_GRANT_INVALID'].includes(bads[0]?.error?.code), '另一笔 → PAID_NOT_ALLOWED/GRANT_INVALID（授权已被消费）', bads[0]?.error?.code);
    ok(paid.calls.execute === 1, '授权竞争失败方 execute 零调用');
    const budgetNow = await svc.getBudgetView();
    ok(budgetNow.budget.oneTimeGrants[0].consumedByTaskId === oks[0].taskId, 'budget.json 一次性授权 consumedByTaskId 原子绑定到成功任务');
    ok(readLedgerLines(svc).filter((e) => e.kind === 'consume').length === 1, 'ledger 只写一条 consume 事件');
    // 过期授权
    const gExp = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', maxMicros: 60000, ttlMs: 1000 });
    svc._clock.now += 5000;
    const expired = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: 'grant-expired-01' }, session());
    ok(expired.ok === false && expired.error.code === 'CAPABILITY_PAID_NOT_ALLOWED', '过期授权不被选中（无有效授权 → PAID_NOT_ALLOWED）');
    // 显式带无效 grantId → GRANT_INVALID
    const badGrant = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, { ...session(), grantId: gExp.grant.grantId });
    ok(badGrant.ok === false && badGrant.error.code === 'CAPABILITY_GRANT_INVALID', '显式失效 grantId → CAPABILITY_GRANT_INVALID');
    // 撤销
    const g2 = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', maxMicros: 60000, ttlMs: 600000 });
    const rev = await svc.updateBudget({ action: 'revokeGrant', grantId: g2.grant.grantId });
    ok(rev.ok === true && rev.budget.oneTimeGrants.find((x) => x.grantId === g2.grant.grantId).revokedAt, '撤销授权写 revokedAt');
    const afterRev = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, { ...session(), grantId: g2.grant.grantId });
    ok(afterRev.ok === false && afterRev.error.code === 'CAPABILITY_GRANT_INVALID', '撤销后的授权 → GRANT_INVALID');
    // 授权额不足
    const g3 = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', maxMicros: 59999, ttlMs: 600000 });
    const tooLow = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, { ...session(), grantId: g3.grant.grantId });
    ok(tooLow.ok === false && tooLow.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && tooLow.error.details.scope === 'grant', '授权封顶不足 → EXCEEDED(scope grant)');
    // 仍受三档限制
    await svc.updateBudget({ action: 'set', limits: { dailyMicros: 1000, perTaskMicros: 100000, monthlyMicros: 500000 } });
    const g4 = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', maxMicros: 60000, ttlMs: 600000 });
    const tier = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, { ...session(), grantId: g4.grant.grantId });
    ok(tier.ok === false && tier.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && tier.error.details.scope === 'day', '有一次性授权仍受三档日上限约束（day 不足 → EXCEEDED day）');
    ok(paid.calls.execute === 1, '所有授权拒绝路径 execute 零增量调用');
    // 授权路由校验
    const badG1 = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', maxMicros: -5 });
    ok(badG1.ok === false && badG1.status === 400, '授权 maxMicros 非正 → 400 INVALID_ARGS');
    const badG2 = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'image', maxMicros: 1000, ttlMs: 7 * 24 * 3600 * 1000 });
    ok(badG2.ok === false && badG2.status === 400, '授权有效期超过 24h → 400（短期）');
    const badG3 = await svc.updateBudget({ action: 'grant', adapterId: 'cloud.fake.image', capability: 'video', maxMicros: 1000 });
    ok(badG3.ok === false && badG3.status === 400, '授权 capability 与适配器不符 → 400');
    svc.close();
  }

  console.log('## 7. 回退（默认 none；local-only 仅免费本地；失败每家都留 trace）');
  {
    let primaryFail = true;
    const first = makeSpyHooks({ health: READY, execute: () => { if (primaryFail) { const e = new Error('svc down'); e.__capability = true; e.code = 'CAPABILITY_UNAVAILABLE'; throw e; } return { status: 'succeeded', result: { media: [MEDIA_REF], text: 'first' } }; } });
    const second = makeSpyHooks({ health: READY, execute: () => ({ status: 'succeeded', result: { media: [MEDIA_REF], text: 'second' } }) });
    const pref = { defaults: { speak: { adapter: 'local.fake.speak' } }, fallback: {} };
    const svc = await newService([{ manifest: freeSpeakManifest(), hooks: first.hooks }, { manifest: freeAsyncSpeakManifest(), hooks: second.hooks }]);
    await svc.updatePreferences({ defaults: pref.defaults, fallback: { speak: 'none' } });
    const none = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' } }, session());
    ok(none.ok === false && none.error.code === 'CAPABILITY_UNAVAILABLE' && second.calls.execute === 0, 'fallback:none（默认）主适配器失败不换家');
    await svc.updatePreferences({ defaults: pref.defaults, fallback: { speak: 'local-only' } });
    const fb = await svc.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' } }, session());
    ok(fb.ok === true && fb.adapter === 'local.fake.async' && fb.result?.text === 'second', 'fallback:local-only 主适配器失败后换到另一免费本地候选成功');
    ok(first.calls.execute === 2 && second.calls.execute === 1, '主失败后备用执行一次');
    ok(Array.isArray(fb.trace.attempts) && fb.trace.attempts.length >= 2 && fb.trace.attempts[0].adapter === 'local.fake.speak' && fb.trace.attempts[1].adapter === 'local.fake.async', 'trace.attempts 记录先失败后成功的两家');
    // 包含付费的 include-paid 回退：对非主人不生效
    const paidSpy = paidImageAdapter();
    const badSpeak = makeSpyHooks({ health: READY, execute: () => { const e = new Error('down'); e.__capability = true; e.code = 'CAPABILITY_UNAVAILABLE'; throw e; } });
    const paidSpeakM = clone(paidImageManifest()); paidSpeakM.id = 'cloud.fake.speak'; paidSpeakM.capabilities[0].id = 'speak'; paidSpeakM.capabilities[0].modes = ['default']; paidSpeakM.capabilities[0].models = [{ id: 'fake-cloud-tts', label: 'Cloud TTS', input: ['text'], output: ['audio'] }]; paidSpeakM.cost.unit = 'request'; paidSpeakM.cost.pricing = [{ model: 'fake-cloud-tts', unit: 'request', unitPriceMicros: 100000, minChargeMicros: 100000, priceSource: 'fixture://fake-tts', pricedAt: '2026-12-19' }];
    const paidSpeak = paidImageAdapter({ estimate: () => ({ ok: true, quantity: 1, unit: 'request', estimateMicros: 100000 }), execute: () => ({ status: 'succeeded', result: { media: [MEDIA_REF] } }), settle: () => ({ ok: true, quantity: 1, unit: 'request', settledMicros: 100000 }) });
    let origin = 'owner';
    const svc2 = await newService([{ manifest: freeSpeakManifest(), hooks: badSpeak.hooks }, { manifest: paidSpeakM, hooks: paidSpeak.adapter.hooks }], { serviceOptions: { resolveOrigin: () => origin } });
    const setSpeak = await svc2.updateBudget({ action: 'set', limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 }, paidAdapters: { 'cloud.fake.speak': { enabled: true } } });
    ok(setSpeak.ok === true, '回退测试：启用假付费说话适配器（只启用已注册的付费适配器）');
    await svc2.updatePreferences({ defaults: { speak: { adapter: 'local.fake.speak' } }, fallback: { speak: 'include-paid' } });
    origin = 'spontaneous';
    const spontFb = await svc2.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' } }, session());
    ok(spontFb.ok === false && paidSpeak.calls.execute === 0, 'include-paid 回退对 spontaneous 不转付费云（execute 零调用）');
    origin = 'owner';
    const ownerFb = await svc2.invoke('run', { action: 'run', capability: 'speak', params: { text: 'hi' } }, session());
    ok(ownerFb.ok === true && ownerFb.adapter === 'cloud.fake.speak' && ownerFb.usage.settledCostMicros === 100000 && ownerFb.budget.paid === true, 'include-paid + owner：免费主失败后经完整额度闸转付费并结算', JSON.stringify(ownerFb).slice(0, 420));
    ok(readLedgerLines(svc2).some((e) => e.kind === 'hold' && e.adapterId === 'cloud.fake.speak'), '回退到付费同样写 hold/账本');
    svc.close(); svc2.close();
  }

  console.log('## 8. 崩溃恢复：未决 hold 保留不退款、任务标 unknown 待核实、损坏尾行备份恢复、损坏 budget fail-closed');
  {
    const dataHome = tempRoot();
    const paid = paidImageAdapter({ execute: () => ({ status: 'pending', providerTaskId: 'crash-pending-1' }), poll: () => ({ status: 'running' }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }) });
    const clock = { now: Date.parse('2026-12-19T04:00:00Z') };
    const svc1 = await newService([paid.adapter], { dataHome, clock });
    await paidBudget(svc1, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const pending = await svc1.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image', idempotencyKey: 'crash-key-0001' }, session());
    ok(pending.ok === true && ['queued', 'running'].includes(pending.status), '第一进程留下未决 hold/任务后"崩溃"');
    const beforeLines = readLedgerLines(svc1);
    ok(moneyEvents(svc1).length === 1 && moneyEvents(svc1)[0].kind === 'hold', '崩溃前账本只有一条 hold');
    svc1.close();
    // 重启：同一 dataHome 新实例
    const svc2 = await newService([paid.adapter], { dataHome, clock });
    const afterLines = readLedgerLines(svc2);
    ok(moneyEvents(svc2).length === 1 && moneyEvents(svc2)[0].kind === 'hold', '重启不自动追加 settle/release（hold 保留，不退款）');
    const recovered = readTaskFile(svc2, pending.taskId);
    ok(recovered.state === 'unknown' && recovered.recoveredUnknown === true && recovered.unverified === true && recovered.awaiting === false, '重启后未终态任务标 unknown/unverified，不再自动轮询');
    const st = await svc2.invoke('status', { action: 'status', taskId: pending.taskId }, session());
    ok(st.ok === false && st.status === 'failed' && st.error.code === 'CAPABILITY_INTERNAL' && st.usage.unverified === true && st.budget.held === true, '恢复任务信封：unknown 待核实，费用按预估保留（held:true）');
    ok(st.usage.settledCostMicros === 200000 && st.usage.estimatedCostMicros === 200000 && st.budget.dayUsedMicros === 200000 && st.budget.dayRemainingMicros === 300000, '恢复后预估 200000 继续占用额度（视为已占已花）');
    // 再来一笔只能用到剩余 300000
    let est2 = 300001;
    const paid2 = paidImageAdapter({ estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: est2 }), execute: () => ({ status: 'succeeded', result: { media: [IMAGE_REF] } }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: est2 }) });
    const svc3 = await newService([paid2.adapter], { dataHome, clock });
    const over = await svc3.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'x' }, adapter: 'cloud.fake.image' }, session());
    ok(over.ok === false && over.error.code === 'CAPABILITY_BUDGET_EXCEEDED' && over.error.details.remainingMicros === 300000 && over.error.details.shortfallMicros === 1, '恢复的未决 hold 继续挡额度（余额 300000 不可多用）');
    est2 = 300000;
    const fit = await svc3.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'x' }, adapter: 'cloud.fake.image' }, session());
    ok(fit.ok === true, '恰好用剩余额度可成（未重复扣崩前 hold）');
    svc3.close();
    // 主人对账：unknown 任务结算实际额（adjust/settle）或释放
    const svc4 = await newService([paid.adapter], { dataHome, clock });
    const rec = await svc4.reconcileTask({ action: 'settle', taskId: pending.taskId, settledMicros: 150000, note: 'owner verified usage', verified: true });
    ok(rec.ok === true && rec.envelope.usage.settledCostMicros === 150000 && rec.envelope.budget.held === false && rec.envelope.usage.unverified === false, '主人对账 settle(150000) → 入账实际额、hold 解除、unverified=false');
    ok(readLedgerLines(svc4).some((e) => e.kind === 'settle' && e.taskId === pending.taskId && e.amountMicros === 150000 && e.unverified === false), '对账写入 append-only settle 事件');
    const rec2 = await svc4.reconcileTask({ action: 'adjust', taskId: pending.taskId, settledMicros: 140000, note: 'refund 10000' });
    ok(rec2.ok === true && rec2.envelope.usage.settledCostMicros === 140000, '主人 adjust → 差额事件把已用调到 140000');
    ok((await svc4.getBudgetView()).view.dayUsedMicros === 440000, '已用 = 140000 + 300000');
    svc4.close();
  }
  {
    // 损坏尾行 + 重复行 → 备份 + 截取到最后一个完整合法行；金额不丢
    const dataHome = tempRoot();
    const paid = paidImageAdapter({ estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 50000 }), settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 50000 }) });
    const clock = { now: Date.parse('2026-12-19T04:00:00Z') };
    const svc = await newService([paid.adapter], { dataHome, clock });
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const done = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(done.ok === true, '基线：一笔记账成功（已用 50000）');
    svc.close();
    const validText = fs.readFileSync(svc.paths.ledger, 'utf8');
    const validLines = validText.split('\n').filter(Boolean);
    ok(moneyEvents(svc).length === 2, '基线账本 hold+settle 两行');
    // 追加一行重复 settle + 半截损坏尾行
    fs.appendFileSync(svc.paths.ledger, `${validLines[1]}\n{"id":"ev_corrupt_tail","seq":99,"kind":"settle","amountMicros":999999`);
    const svc2 = await newService([paid.adapter], { dataHome, clock });
    const lines2 = readLedgerLines(svc2);
    ok(moneyEvents(svc2).length === 2 && readLedgerLines(svc2).every((e) => e.id !== 'ev_corrupt_tail'), '损坏尾行被丢弃，重复事件行被去重，恢复到最后一个完整合法前缀');
    ok(svc2.lastRecovery?.ledgerRecovered === true && svc2.lastRecovery?.backup, '恢复记录 recovered=true + 备份路径');
    const backups = fs.readdirSync(path.join(dataHome, 'capabilities', 'backups'));
    ok(backups.some((n) => /ledger\.jsonl\..*corrupt.*\.bak$/.test(n)), '损坏的原账本完整备份到 backups/（corrupt.bak）');
    const backupText = fs.readFileSync(path.join(dataHome, 'capabilities', 'backups', backups.find((n) => /corrupt/.test(n))), 'utf8');
    ok(backupText.includes('ev_corrupt_tail'), '备份保留原始损坏内容');
    ok(!fs.readFileSync(svc2.paths.ledger, 'utf8').includes('ev_corrupt_tail') && fs.readFileSync(svc2.paths.ledger, 'utf8').endsWith('\n'), '修复后的账本只有合法行且以换行结尾');
    const view = await svc2.getBudgetView();
    ok(view.view.dayUsedMicros === 50000, '恢复后已用仍是 50000（没被清零、也没被重复/损坏行多扣）');
    const recError = svc2.lastRecovery;
    ok(recError.ledgerRecovered === true, '恢复摘要可查');
    svc2.close();
  }
  {
    // 损坏 budget.json → fail-closed 默认 0 + 备份；损坏 preferences → 默认空 + 备份
    const dataHome = tempRoot();
    const paid = paidImageAdapter();
    const svc = await newService([paid.adapter], { dataHome });
    await paidBudget(svc);
    await svc.updatePreferences({ defaults: { image: { adapter: 'cloud.fake.image' } } });
    svc.close();
    fs.writeFileSync(svc.paths.budget, '{ not json ');
    fs.writeFileSync(svc.paths.preferences, '{"schemaVersion":1,"defaults":{"image":{"adapter":"evil"');
    const svc2 = await newService([paid.adapter], { dataHome });
    const b = await svc2.getBudgetView();
    ok(b.recovered === true && b.budget.limits.perTaskMicros === 0 && b.budget.limits.dailyMicros === 0 && b.budget.limits.monthlyMicros === 0 && Object.keys(b.budget.paidAdapters).length === 0, '损坏 budget.json → fail-closed 恢复为默认 0/未启用并标 recovered');
    const p = await svc2.getPreferencesView();
    ok(p.recovered === true && Object.keys(p.preferences.defaults).length === 0, '损坏 preferences.json → 默认空恢复并标 recovered');
    const backups = fs.readdirSync(path.join(dataHome, 'capabilities', 'backups'));
    ok(backups.some((n) => /budget\.json\..*corrupt.*\.bak$/.test(n)) && backups.some((n) => /preferences\.json\..*corrupt.*\.bak$/.test(n)), '损坏的 budget/preferences 原文备份到 backups/');
    const run = await svc2.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    ok(run.ok === false && ['CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET'].includes(run.error.code) && paid.calls.execute === 0, 'budget 损坏后付费 fail-closed（零调用）');
    svc2.close();
  }
  {
    // 账本有 hold 而任务文件缺失 → 合成 unknown 任务，仍保留占额
    const dataHome = tempRoot();
    const paid = paidImageAdapter({ execute: () => ({ status: 'pending', providerTaskId: 'x' }), poll: () => ({ status: 'running' }) });
    const svc = await newService([paid.adapter], { dataHome });
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const p = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'cat' }, adapter: 'cloud.fake.image' }, session());
    svc.close();
    fs.unlinkSync(path.join(svc.paths.tasks, `${p.taskId}.json`));
    const svc2 = await newService([paid.adapter], { dataHome });
    const synthetic = readTaskFile(svc2, p.taskId);
    ok(synthetic && synthetic.state === 'unknown' && synthetic.recoveredSynthetic === true && synthetic.estimateMicros === 200000, '账本 hold 无任务文件 → 合成 unknown/recoveredSynthetic 任务');
    const v = await svc2.getBudgetView();
    ok(v.view.dayUsedMicros === 200000 && v.view.openHolds === 1, '合成恢复仍保留预估占额 200000（不退款）');
    const st = await svc2.invoke('status', { action: 'status', taskId: p.taskId }, { scope: 'main' });
    ok(st.ok === false && st.error.code === 'CAPABILITY_INTERNAL' && st.budget.held === true, '合成任务可经 status 查到（requester 空会话归 main-default）');
    // 主人确认未计费后释放
    const rel = await svc2.reconcileTask({ action: 'release', taskId: p.taskId, note: 'provider confirmed no charge' });
    ok(rel.ok === true && rel.envelope.usage.settledCostMicros === 0 && rel.envelope.budget.dayUsedMicros === 0 && rel.envelope.budget.held === false, '主人核对后 release → 费用释放');
    svc2.close();
  }

  console.log('## 9. 安全：账本/任务/信封不含 prompt/密钥；适配器可取凭据引用但公开面只见引用名');
  {
    const fakeSecret = 'fixture-credential-SECRETFORADAPTER42';
    const seen = { secret: null, refs: [] };
    const spy = makeSpyHooks({
      health: READY,
      estimate: () => ({ ok: true, quantity: 1, unit: 'image', estimateMicros: 200000 }),
      execute: async ({ ctx }) => { seen.refs.push(ctx.manifest.secrets[0].ref); seen.secret = await ctx.resolveSecret('FAKE_IMAGE_API_KEY'); return { status: 'succeeded', result: { media: [IMAGE_REF], revisedPrompt: 'fake edit' } }; },
      settle: () => ({ ok: true, quantity: 1, unit: 'image', settledMicros: 200000 }),
    });
    const svc = await newService([{ manifest: paidImageManifest(), hooks: spy.hooks }], { serviceOptions: { resolveSecret: async (ref) => (ref === 'FAKE_IMAGE_API_KEY' ? fakeSecret : null) } });
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const prompt = '机密提示词-不应落盘-项目代号P76';
    const env = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt }, adapter: 'cloud.fake.image', idempotencyKey: 'security-key-001' }, session());
    ok(env.ok === true && seen.secret === fakeSecret && seen.refs[0] === 'FAKE_IMAGE_API_KEY', '适配器只在即将调用时按引用取到凭据（ctx.resolveSecret），且只拿到声明的 ref');
    const everything = [JSON.stringify(env), fs.readFileSync(svc.paths.ledger, 'utf8'), fs.readFileSync(path.join(svc.paths.tasks, `${env.taskId}.json`), 'utf8'), fs.readFileSync(svc.paths.budget, 'utf8'), JSON.stringify(await svc.statusReport()), JSON.stringify(await svc.ledgerView({})), JSON.stringify(await svc.getBudgetView())].join('\n');
    ok(!everything.includes(fakeSecret), '信封/账本/任务/预算/状态/流水视图均不含密钥值');
    ok(!everything.includes(prompt), '信封/账本/任务/状态均不含 prompt 正文');
    const report = await svc.statusReport();
    const ad = report.adapters.find((a) => a.id === 'cloud.fake.image');
    ok(ad?.secrets?.[0]?.ref === 'FAKE_IMAGE_API_KEY' && ad.secrets[0].configured === false && !('value' in ad.secrets[0]), '主人状态面只回凭据引用名 + 已配置布尔（默认未配置）');
    ok(!JSON.stringify(report).includes(fakeSecret), '主人状态面不含凭据值');
    // 非法 secret ref 取用被拒
    try { await spy.calls.lastArgs.execute.resolveSecret('UNDECLARED_REF'); ok(false, '未声明 ref 应被拒'); } catch (e) { ok(e.code === 'CAPABILITY_INTERNAL', '适配器请求未声明的凭据 ref → 拒绝'); }
    svc.close();
  }

  console.log('## 10. 主人控制面：偏好/额度整数校验/原子写+备份/账本视图/只读探活');
  {
    const paid = paidImageAdapter();
    const free = makeSpyHooks({ health: READY });
    const svc = await newService([paid.adapter, { manifest: freeSpeakManifest(), hooks: free.hooks }]);
    // 偏好
    const badP = await svc.updatePreferences({ defaults: { image: { adapter: 'no.such.adapter' } } });
    ok(badP.ok === false && badP.status === 400 && badP.code === 'CAPABILITY_INVALID_ARGS', '偏好 defaults 指向不存在适配器 → 400');
    const badP2 = await svc.updatePreferences({ hacker: true });
    ok(badP2.ok === false && badP2.status === 400, '偏好未知顶层字段 → 400');
    const badP3 = await svc.updatePreferences({ fallback: { image: 'to-the-moon' } });
    ok(badP3.ok === false && badP3.status === 400, '偏好 fallback 非法值 → 400');
    const badP4 = await svc.updatePreferences({ defaults: { image: { adapter: 'cloud.fake.image', model: 'nope' } } });
    ok(badP4.ok === false && badP4.status === 400, '偏好 defaults 模型不存在 → 400');
    const okP = await svc.updatePreferences({ defaults: { image: { adapter: 'cloud.fake.image', model: 'fake-image-1' } }, fallback: { image: 'local-only' } });
    ok(okP.ok === true && okP.preferences.defaults.image.adapter === 'cloud.fake.image' && okP.preferences.updatedBy === 'owner', '合法偏好写入（updatedBy 固定 owner）');
    const prefsFile = JSON.parse(fs.readFileSync(svc.paths.preferences, 'utf8'));
    ok(prefsFile.defaults.image.adapter === 'cloud.fake.image' && prefsFile.updatedBy === 'owner' && prefsFile.schemaVersion === 1, 'preferences.json 落盘形状正确');
    const backups1 = fs.readdirSync(svc.paths.backups);
    await svc.updatePreferences({ fallback: { image: 'none' } });
    const backups2 = fs.readdirSync(svc.paths.backups);
    ok(backups2.length > backups1.length && backups2.some((n) => /preferences\.json\..*prev\.bak$/.test(n)), '偏好再次修改前先备份（backups/preferences.json.*.prev.bak）');
    // 额度的整数校验
    const badLimits = [
      [{ action: 'set', limits: { dailyMicros: -1 } }, '负数'],
      [{ action: 'set', limits: { dailyMicros: 1.5 } }, '小数'],
      [{ action: 'set', limits: { dailyMicros: '100' } }, '字符串'],
      [{ action: 'set', limits: { dailyMicros: null } }, 'null'],
      [{ action: 'set', limits: { dailyMicros: 1e15 + 1 } }, '超安全上限'],
      [{ action: 'set', limits: { unknownKey: 10 } }, '未知字段'],
      [{ action: 'set', paidAdapters: { 'local.fake.speak': { enabled: true } } }, '启用免费适配器为付费'],
      [{ action: 'set', paidAdapters: { 'no.such': { enabled: true } } }, '启用不存在适配器'],
      [{ action: 'set', paidAdapters: { 'cloud.fake.image': { enabled: 'yes' } } }, 'enabled 非布尔'],
      [{ action: 'set', who: 'role' }, '多传 who'],
      [{ action: 'mint', limits: { dailyMicros: 1 } }, '未知 action'],
    ];
    for (const [body, label] of badLimits) {
      const r = await svc.updateBudget(body);
      ok(r.ok === false && r.status === 400 && r.code === 'CAPABILITY_INVALID_ARGS', `额度非法（${label}）→ 400 INVALID_ARGS`);
    }
    const unchanged = await svc.getBudgetView();
    ok(unchanged.budget.limits.dailyMicros === 0 && unchanged.budget.updatedBy === 'owner', '非法写入不改 budget.json（仍为默认 0）');
    const okBudget = await paidBudget(svc, { limits: { perTaskMicros: 321000, dailyMicros: 654000, monthlyMicros: 987000 } });
    ok(okBudget.ok === true && okBudget.budget.limits.perTaskMicros === 321000 && okBudget.budget.updatedBy === 'owner' && okBudget.budget.currency === 'CNY', '合法额度写入成功，整数微元原样保存');
    const ledgerBudget = readLedgerLines(svc).filter((e) => e.kind === 'budget');
    ok(ledgerBudget.length >= 1 && ledgerBudget[ledgerBudget.length - 1].changes?.who === 'owner' && Array.isArray(ledgerBudget[ledgerBudget.length - 1].changes?.limits), '额度修改追加 budget 审计事件（who=owner、字段、旧/新整数额）');
    ok(!JSON.stringify(ledgerBudget).match(/sk-|token|密钥值/i), 'budget 审计事件不含凭据');
    // 账本视图
    await paidBudget(svc, { limits: { perTaskMicros: 500000, dailyMicros: 500000, monthlyMicros: 500000 } });
    const bBackups = fs.readdirSync(svc.paths.backups).filter((n) => /budget\.json\..*prev\.bak$/.test(n));
    ok(bBackups.length >= 1, 'budget.json 写前备份（backups/budget.json.*.prev.bak）');
    const run = await svc.invoke('run', { action: 'run', capability: 'image', params: { prompt: 'secret prompt text' }, adapter: 'cloud.fake.image' }, session());
    ok(run.ok === true, '控制面测试：跑一笔付费调用');
    const lv = await svc.ledgerView({ day: '2026-12-19', limit: 10 });
    ok(lv.ok === true && lv.events.length >= 2 && lv.events.some((e) => e.kind === 'hold') && lv.events.some((e) => e.kind === 'settle'), 'ledger 视图可按 day 过滤（hold/settle）');
    ok(lv.events.every((e) => e.prompt === undefined && e.params === undefined), 'ledger 视图不含 prompt/params');
    ok(!JSON.stringify(lv).includes('secret prompt text'), 'ledger 视图脱敏无正文');
    const lvLimit = await svc.ledgerView({ limit: 1 });
    ok(lvLimit.events.length === 1 && lvLimit.events[0].kind === 'settle', 'ledger 视图 limit 生效（返回最近 N 条）');
    const lvOtherDay = await svc.ledgerView({ day: '2026-12-18' });
    ok(lvOtherDay.events.length === 0, 'ledger 视图按其它日期过滤为空');
    // probe 只读
    const execBeforeProbe = { paid: paid.calls.execute, free: free.calls.execute };
    const probe = await svc.probe({});
    ok(probe.ok === true && probe.results.length === 2 && paid.calls.execute === execBeforeProbe.paid && free.calls.execute === execBeforeProbe.free, 'probe 只刷新健康，不调用 execute（没有付费/生成请求）');
    // statusReport 形状
    const report = await svc.statusReport();
    ok(report.ok === true && report.adapters.length === 2 && report.budget && report.budgetView && report.preferences && Array.isArray(report.recentTasks) && Array.isArray(report.invalidAdapters), 'statusReport：适配器/额度/偏好/最近任务/非法适配器');
    ok(report.adapters.find((a) => a.id === 'cloud.fake.image').enabled === true && report.adapters.find((a) => a.id === 'local.fake.speak').enabled === true && report.adapters.find((a) => a.id === 'local.fake.speak').billable === false, 'statusReport 适配器启用状态');
    ok(report.note.includes('DSH') && report.note.includes('不覆盖'), 'statusReport 注明账本边界（不覆盖 DSH 自身 token 与他处手动消费）');
    svc.close();
  }

  console.log('## 11. 免费/软件适配器与不支持能力');
  {
    const free = makeSpyHooks({ health: READY, estimate: () => ({ ok: true, quantity: 12, unit: 'char', estimateMicros: 0 }), settle: () => ({ ok: true, quantity: 12, unit: 'char', settledMicros: 0 }) });
    const svc = await newService([{ manifest: freeTextManifest(), hooks: free.hooks }]);
    const r = await svc.invoke('run', { action: 'run', capability: 'text', params: { prompt: '写一句', maxTokens: 64 } }, session());
    ok(r.ok === true && r.status === 'succeeded' && r.usage.unit === 'char' && r.quantity === undefined && r.usage.quantity === 12, '免费文字适配器：记用量（char 12）但金额 0、不占额度');
    ok(readLedgerLines(svc).length === 0, '免费调用仍不写金额账本事件');
    const noSong = await svc.invoke('run', { action: 'run', capability: 'song', params: { prompt: '一首歌' } }, session());
    ok(noSong.ok === false && noSong.error.code === 'CAPABILITY_NOT_CONFIGURED' && Array.isArray(noSong.error.details?.candidates), '无可用适配器的 sing/song → NOT_CONFIGURED + 候选原因');
    svc.close();
  }
} catch (error) {
  failures += 1;
  console.error('❌ 未捕获异常：', error?.stack || error);
} finally {
  cleanup();
}

console.log(failures ? `\n❌ test-capability-service：${passed} passed, ${failures} failed` : `\n✅ test-capability-service 通过：${passed} 项断言`);
process.exit(failures ? 1 : 0);
