#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P72-S8-fix：CUA 操作步数预算回归 gate（真机 QQ 任务 20 个只读发现把 maxSteps 吃光 → 未操作即 step_limit/abort）。
 *
 * 根因：`computer-lease.js noteCuaOperation()` 把每次 `cua/operation-submit`（包括 getCapabilities/getApp/
 * screenshot/listWindows/listApps/getState 等只读发现/观察）都 +1 到 `lease.operations`，默认 maxSteps=20 被 8 次
 * getCapabilities 等耗尽；真正 click/typeText/pressKey 一个还没开始就 PET_COMPUTER_STEP_LIMIT/abort。
 *
 * 本 gate 钉住：
 *  1) 分类：DSH 0.3.0 CUA 实际只读方法（含事故 5 种）不计步；实际输入/操控方法（click/typeText/pressKey/paste/
 *     drag/mouseMove/toggleMouse/scroll/setValue/selectText/sendKeyEvent/invoke/performAction/...）计步；
 *     未知/空 method 保守按有副作用计；租约默认 maxSteps=20 / 上限 40 不放宽。
 *  2) 真实 audit 同型序列：task_start → 20 个只读观察（8 getCapabilities + 6 getApp + 2 screenshot + 2 listWindows +
 *     2 listApps）→ stepsUsed=0、readOnlyOperations=20、task.step=0、无 step_limit/abort/cancel；之后 20 次真实输入
 *     才用满预算（第 21 次才 step_limit/task_fail/agent.cancel；满 20 后守卫返回 PET_COMPUTER_STEP_LIMIT）。
 *  3) 只读操作单独审计（cua_operation result=read_only）且不改安全边界：租约签名覆盖 readOnlyOperations；tamper 无效；
 *     renew/主人新任务重置；任务时长（task_timeout）对纯只读任务仍生效。
 *  4) USER_ACTIVE denials 不消耗步数/只读计数；tools/pre-execute/post-execute 工具调用包装不计步（不按 tool call 次数
 *     重复计）；一次 native request = 一个 operation-submit（同工具调用内 click+typeText 计 2 步 = 两个实际动作）。
 *  5) 非主循环会话不计步/不污染租约。
 *
 * 全假 ctx + 临时目录；不调用 CUA、不碰真实 data/pet、不启动 DSH。运行：node scripts/test-computer-step-budget.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const policy = await import('../src/computer-policy.js');
const shared = await import('../src/computer-lease.js');
const gate = await import('../src/computer-gate.js');
const { createComputerLeaseService } = await import('../plugins/dsh-genzai-sim-agi/lib/computer-lease.js');

let failures = 0;
let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`✗ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);

const DEFAULT_COMPUTER = { leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60, pauseWhileUserActive: true };
const tempDirs = [];
function tempDir(prefix = 'genzai-step-budget-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
function makeFakeCtx() {
  const handlers = new Map();
  const cancelled = [];
  const released = [];
  const agent = { id: 's-main', ctx: { isMain: true }, cancelCalls: [], cancel(cause, options) { cancelled.push({ cause, options }); this.cancelCalls.push({ cause, options }); } };
  const other = { id: 's-other', ctx: {} };
  const ctx = {
    on(event, listener) { if (!handlers.has(event)) handlers.set(event, []); handlers.get(event).push(listener); return () => {}; },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: (a) => (a && a.isMain ? 'genzai-main' : 'standard') };
      if (name === 'cuaPrograms') return { release: (a) => { released.push(a); return Promise.resolve(); } };
      return null;
    },
    agents: { list: () => [agent, other], get: (id) => (id === agent.id ? agent : id === other.id ? other : null) },
  };
  return { ctx, handlers, agent, other, cancelled, released };
}
function makeService(settings = {}) {
  const dir = tempDir();
  const clock = { now: 1_000_000 };
  const fake = makeFakeCtx();
  const service = createComputerLeaseService({
    stateDir: dir, ctx: fake.ctx, getSettings: () => ({ computer: { ...DEFAULT_COMPUTER, ...settings } }),
    getCharacterId: () => 'char-a', now: () => clock.now,
  });
  return { dir, root: path.join(dir, 'pet'), clock, fake, service };
}
function audit(root, limit = 600) { return shared.readComputerAudit({ root, limit }); }
function emit(handlers, event, payload) {
  for (const fn of handlers.get(event) || []) fn(payload);
}

// 真实事故同型序列（顺序/数量与 data/pet/computer-audit.jsonl 21:10–21:17 一致）
const OBSERVATIONS = [
  ...Array(8).fill('getCapabilities'), ...Array(6).fill('getApp'), 'screenshot', 'screenshot', 'listWindows', 'listWindows', 'listApps', 'listApps',
];
// 真正有副作用的输入/操控（覆盖 DSH 0.3.0 Windows CUA provider 的方法；只读方法不在内）
const INPUTS = [
  'click', 'typeText', 'pressKey', 'paste', 'drag', 'mouseMove', 'toggleMouse', 'scroll', 'sendKeyEvent', 'setValue',
  'selectText', 'invoke', 'performAction', 'launchApp', 'activate', 'show', 'releaseHeldInputs', 'requestPermission',
  'click', 'typeText',
];

try {
  // ══════════════════════════════════════════════════════════════════════
  // 1. 分类与默认/上限没有被放宽
  eq(shared.COMPUTER_DEFAULTS.maxSteps, 20, '默认 maxSteps 仍为 20（不放宽）');
  eq(shared.normalizeComputerBudget({ maxSteps: 999 }).maxSteps, 40, 'maxSteps 硬上限仍为 40（不放宽）');
  for (const method of ['getCapabilities', 'listApps', 'findApps', 'getApp', 'listWindows', 'getState', 'listActions', 'getActionSchema', 'screenshot', 'permissionStatus', 'applicationIcons', 'getHeldInputs', 'listDevices']) {
    eq(policy.classifyCuaOperationMethod(method), 'read_only', `只读观察不计步：${method}`);
  }
  for (const method of ['launchApp', 'activate', 'show', 'performAction', 'invoke', 'mouseMove', 'toggleMouse', 'click', 'setValue', 'selectText', 'typeText', 'paste', 'pressKey', 'sendKeyEvent', 'scroll', 'drag', 'requestPermission', 'openPermissionSettings', 'releaseHeldInputs']) {
    eq(policy.classifyCuaOperationMethod(method), 'side_effect', `输入/操控计步：${method}`);
  }
  eq(policy.classifyCuaOperationMethod('someFutureInput'), 'side_effect', '未知 method 保守按有副作用计（防改名绕过）');
  eq(policy.classifyCuaOperationMethod(''), 'side_effect', '空 method 保守按有副作用计');
  eq(policy.classifyCuaOperationMethod(' GetState '), 'read_only', 'method 大小写/空白归一后仍识别只读');
  ok(policy.CUA_READ_ONLY_METHODS.includes('screenshot') && !policy.CUA_READ_ONLY_METHODS.includes('click'), '只读白名单显式包含 screenshot、不含 click');
  ok(policy.CUA_SIDE_EFFECT_METHODS.includes('click') && policy.CUA_SIDE_EFFECT_METHODS.includes('typeText') && policy.CUA_SIDE_EFFECT_METHODS.includes('pressKey'), '副作用集合显式含 click/typeText/pressKey');

  // ══════════════════════════════════════════════════════════════════════
  // 2. 真实同型：20 个只读观察不耗步数；20 个真实输入用满预算；第 21 个才 step_limit
  {
    const { service, clock, fake, root } = makeService({ maxSteps: 20, taskMinutes: 10 });
    service.start();
    service.grant({ source: 'menu' });
    const started = service.reportTask({ state: 'running', totalSteps: 20, summary: '尝试操作 QQ' });
    ok(started.ok === true && started.task?.state === 'running', 'task_start/任务 running');
    eq(service.status().stepsUsed, 0, '任务开始：stepsUsed=0');
    eq(service.status().readOnlyOperations, 0, '任务开始：readOnlyOperations=0');
    // 同型 20 个只读观察（经 cua/operation-submit 订阅）
    for (const method of OBSERVATIONS) emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method });
    let st = service.status();
    eq(st.stepsUsed, 0, '20 个只读观察（getCapabilities/getApp/screenshot/listWindows/listApps）后 stepsUsed 仍为 0');
    eq(st.readOnlyOperations, 20, '只读观察单独计数 readOnlyOperations=20');
    eq(st.stepsLeft, 20, '只读观察后 stepsLeft 仍 20（预算没被吃）');
    eq(st.task?.state, 'running', '只读观察后任务仍 running');
    eq(st.task?.step, 0, '只读观察不推进 task.step');
    let rows = audit(root);
    ok(!rows.some((r) => r.event === 'cua_deny' && r.result === 'step_limit'), '20 个只读观察：没有 step_limit');
    ok(!rows.some((r) => r.event === 'task_fail') && !rows.some((r) => r.event === 'abort'), '20 个只读观察：没有 task_fail/abort');
    eq(fake.cancelled.length, 0, '20 个只读观察：没有 agent.cancel');
    ok(rows.filter((r) => r.event === 'cua_operation' && r.result === 'read_only').length === 20, '审计 cua_operation=read_only 20 条（单独统计）');
    ok(rows.every((r) => Object.keys(r).every((k) => ['at', 'event', 'actionKind', 'result'].includes(k))), '审计仍只有白名单字段');
    // 真正输入：20 次（混合 click/typeText/pressKey/paste/drag/...）
    for (let i = 0; i < 20; i += 1) {
      emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: INPUTS[i] });
      eq(service.status().stepsUsed, i + 1, `第 ${i + 1} 个真实输入（${INPUTS[i]}）→ stepsUsed=${i + 1}`);
    }
    st = service.status();
    eq(st.stepsUsed, 20, '20 个真实输入 → stepsUsed=20（只有输入吃预算）');
    eq(st.stepsLeft, 0, '20 个真实输入后 stepsLeft=0');
    eq(st.readOnlyOperations, 20, '只读计数保持 20、不受输入影响');
    eq(st.task?.step, 20, '任务步数只统计真实输入 = 20');
    eq(fake.cancelled.length, 0, '刚好到 maxSteps（20）尚未超限中止（与旧语义一致：afterOperation 用 >）');
    eq(gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'click' }, root, now: clock.now }).code, 'PET_COMPUTER_STEP_LIMIT', '用满 maxSteps 后守卫返回 PET_COMPUTER_STEP_LIMIT');
    // 第 21 个真实输入（假设守卫放行/迟到 submit）→ 超限 step_limit/task_fail/cancel
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'click' });
    st = service.status();
    eq(st.stepsUsed, 21, '第 21 个真实输入 → stepsUsed=21');
    ok(st.task?.state === 'failed' && st.task?.code === 'PET_COMPUTER_STEP_LIMIT', '超过 maxSteps → 任务 failed/PET_COMPUTER_STEP_LIMIT');
    ok(fake.cancelled.length >= 1, '超过 maxSteps → agent.cancel 中止');
    rows = audit(root);
    ok(rows.some((r) => r.event === 'cua_deny' && r.result === 'step_limit'), '审计 cua_deny/step_limit');
    ok(rows.some((r) => r.event === 'task_fail' && r.result === 'step_limit'), '审计 task_fail/step_limit');
    eq(rows.filter((r) => r.event === 'cua_deny' && r.result === 'step_limit').length, 1, 'step_limit 只记一次');
    eq(rows.filter((r) => r.event === 'cua_operation' && r.result === 'submitted').length, 21, '输入 cua_operation=submitted 共 21 条');
    service.stop();
  }

  // ══════════════════════════════════════════════════════════════════════
  // 3. 小预算下只读/输入交错：只读永不触发 step_limit；USER_ACTIVE denials 不计步；tool-call 包装不重复计步
  {
    const { service, clock, fake, root } = makeService({ maxSteps: 3, taskMinutes: 10 });
    service.start();
    service.grant({ source: 'menu' });
    service.reportTask({ state: 'running', totalSteps: 3, summary: '小预算回归' });
    // 2 个输入 + 10 个只读交错 → 未超限
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'click' });
    for (let i = 0; i < 10; i += 1) emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: OBSERVATIONS[i] });
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'typeText' });
    let st = service.status();
    ok(st.stepsUsed === 2 && st.readOnlyOperations === 10 && st.task?.state === 'running', 'maxSteps=3：2 输入 + 10 只读 → 仍 running（stepsUsed=2/readOnly=10）');
    ok(!audit(root).some((r) => r.event === 'cua_deny' && r.result === 'step_limit'), '只读与未满输入不触发 step_limit');
    // 主人在用键鼠：多次 USER_ACTIVE 拒绝不消耗任何预算
    service.noteUserIdle(200);
    for (let i = 0; i < 12; i += 1) {
      const denied = gate.evaluateCuaToolCall({ toolName: 'cua_run_code', args: { code: 'await cua.click(1)' }, root, now: clock.now });
      eq(denied.code, 'PET_COMPUTER_USER_ACTIVE', `主人在用键鼠第 ${i + 1} 次 → PET_COMPUTER_USER_ACTIVE`);
    }
    st = service.status();
    ok(st.stepsUsed === 2 && st.readOnlyOperations === 10 && st.task?.step === 2 && st.task?.state === 'running', '12 次 USER_ACTIVE denials 不扣步/不计只读/不改任务');
    // 工具调用包装（tools/pre-execute + post-execute）不计步；一次工具调用里两个真实 operation → 按实际动作 2 步
    const pre = fake.handlers.get('tools/pre-execute') || [];
    const post = fake.handlers.get('tools/post-execute') || [];
    ok(pre.length >= 1 && post.length >= 1, '已订阅 tools/pre-execute/post-execute（仅用于追踪进行中 agent）');
    for (const fn of pre) await fn({ name: 'cua_run_code', agent: fake.agent, arguments: {} }, async () => ({ kind: 'allow' }));
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'click' });
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'typeText' });
    for (const fn of post) await fn({ name: 'cua_run_code', agent: fake.agent }, {}, async () => ({}));
    st = service.status();
    ok(st.stepsUsed === 4 && st.task?.step === 4, '一个 cua_run_code 工具包装 + 两个 operation-submit（click+typeText）→ 只按 2 个实际动作计步（stepsUsed 2→4）');
    // 再来一次没有 operation-submit 的工具调用：零计步（不按 tool call 次数重复）
    for (const fn of pre) await fn({ name: 'cua_run_code', agent: fake.agent, arguments: {} }, async () => ({ kind: 'allow' }));
    for (const fn of post) await fn({ name: 'cua_run_code', agent: fake.agent }, {}, async () => ({}));
    eq(service.status().stepsUsed, 4, '只有工具 pre/post 包装、没有 operation-submit → stepsUsed 不变（不按 tool call 重复计）');
    // 非主循环会话的 operation 不污染
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-other', method: 'click' });
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-other', method: 'getCapabilities' });
    ok(service.status().stepsUsed === 4 && service.status().readOnlyOperations === 10, '非主循环会话的 CUA 操作不计步/不计只读');
    // 达到 maxSteps=3 后守卫拒绝（前面已到 4，先续期重置再验证）
    service.renew({ source: 'menu' });
    eq(service.status().stepsUsed, 0, '续期重置 operations');
    eq(service.status().readOnlyOperations, 0, '续期重置 readOnlyOperations');
    service.stop();
  }

  // ══════════════════════════════════════════════════════════════════════
  // 4. 安全边界不变：task_timeout 对纯只读任务仍生效；签字覆盖只读计数；主人新任务重置只读计数
  {
    const { service, clock, fake, root } = makeService({ maxSteps: 20, taskMinutes: 1 });
    service.start();
    service.grant({ source: 'menu' });
    service.reportTask({ state: 'running', totalSteps: 5, summary: '只读探索也要计任务时长' });
    for (const method of OBSERVATIONS) emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method });
    eq(service.status().stepsUsed, 0, '纯只读：stepsUsed=0');
    eq(service.status().readOnlyOperations, 20, '纯只读：readOnlyOperations=20');
    // 租约签名覆盖 readOnlyOperations：篡改后校验失败（安全租约不被绕过）
    const leaseFile = path.join(root, shared.COMPUTER_LEASE_FILE);
    const raw = JSON.parse(fs.readFileSync(leaseFile, 'utf8'));
    eq(raw.readOnlyOperations, 20, 'computer-lease.json 含只读计数');
    fs.writeFileSync(leaseFile, `${JSON.stringify({ ...raw, readOnlyOperations: 0 })}\n`);
    eq(shared.readComputerLeaseState({ root, now: clock.now, pid: process.pid }).valid, false, '篡改 readOnlyOperations → 租约签名校验失败（fail-closed）');
    // 上面篡改后写回原签名文件无效了；用原 raw 写回恢复（保持签名有效）
    fs.writeFileSync(leaseFile, `${JSON.stringify(raw)}\n`);
    ok(shared.readComputerLeaseState({ root, now: clock.now, pid: process.pid }).valid === true, '写回原签名租约恢复有效');
    // 任务时长 1 分钟：纯只读任务也超时
    clock.now += 60_000;
    service.tick();
    const st = service.status();
    ok(st.task?.state === 'failed' && st.task?.code === 'PET_COMPUTER_TASK_TIMEOUT', '纯只读任务到 taskMinutes=1 仍 task_timeout（时长限制不变）');
    const rows = audit(root);
    ok(rows.some((r) => r.event === 'cua_deny' && r.result === 'task_timeout'), '审计 cua_deny/task_timeout');
    ok(rows.some((r) => r.event === 'task_fail' && r.result === 'task_timeout'), '审计 task_fail/task_timeout');
    ok(!rows.some((r) => r.event === 'cua_deny' && r.result === 'step_limit'), '纯只读任务超时而非 step_limit');
    service.stop();
  }
  {
    // 主人新任务入口重置只读计数（与 operations 同口径）
    const { service, fake } = makeService({ maxSteps: 20, taskMinutes: 10 });
    service.start();
    service.grant({ source: 'menu' });
    service.reportTask({ state: 'running', totalSteps: 2, summary: '只读一次' });
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'getCapabilities' });
    emit(fake.handlers, 'cua/operation-submit', { sessionId: 's-main', method: 'getApp' });
    eq(service.status().readOnlyOperations, 2, '只读计数 2');
    service.reportTask({ state: 'done', summary: '完成' });
    const req = service.requestTask({ text: '打开记事本写一句话', source: 'pet_bubble' });
    ok(req.ok === true && req.task?.state === 'queued', '主人新任务 → queued');
    eq(service.status().readOnlyOperations, 0, '主人新任务重置只读计数');
    eq(service.status().stepsUsed, 0, '主人新任务重置输入步数');
    service.stop();
  }
} catch (error) {
  failures += 1;
  console.error('✗ 测试异常：', error && error.stack ? error.stack : error);
} finally {
  for (const dir of tempDirs) {
    try {
      if (dir.startsWith(path.join(os.tmpdir(), 'genzai-step-budget-'))) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

if (failures > 0) { console.error(`\ntest-computer-step-budget：${failures} 项失败，${passed} 项通过`); process.exit(1); }
console.log(`✓ test-computer-step-budget（${passed} 断言）`);
