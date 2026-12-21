#!/usr/bin/env node
// @domain main
/**
 * test-life-freeze.mjs —— P74-R8 全系统睡眠冻结 + 耐久队列/醒来恢复 + 主人控制面（全部临时目录/假会话/假时钟）。
 * 覆盖：main-wake-queue 纯逻辑；life-gate 缺/损坏不冻结；life-service owner 闹铃与队列摘要/意图 wake-now；
 * supervisor：睡眠持久队列（跨重启/超 stale）、醒来重放一次不重复、sleep 收束当前回合（cancel 同会话）；
 * 桥接主人 /api/life GET/POST（status/wake-now/alarm-add/update/cancel，拒 x-agent-token）；
 * 手机 mobile-life（status/wakeNow/alarmAdd，owner 分支）；工具守卫 sleepingToolDecision；
 * 桥接/调度/工作/画画/微信/QQ 源码含 life 门控的静态断言。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLifeService } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js';
import { readLifeFile, lifePathOf } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-store.js';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createMobileLife } from '../plugins/dsh-genzai-sim-agi/lib/mobile-life.js';
import { createLifeRoutes } from '../src/bridge/routes/life.js';
import { isLifeSleeping, readLifeStateDir, lifeSleepingDenial } from '../src/life-gate.js';
import { normalizeMainWakeQueue, enqueueMainWake, takeMainWakeBatch, MAIN_WAKE_QUEUE_LIMIT } from '../src/subsystems/main-wake-queue.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { appendConsoleMessage } from '../src/subsystems/console-inbox.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { addInnerRequest } from '../src/subsystems/requests.js';
import { sleepingToolDecision } from '../plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs';

let passed = 0, failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const srcOf = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1) 耐久队列纯逻辑 ────────────────────────────────────────────────────
{
  const q0 = normalizeMainWakeQueue(null);
  eq(q0.items.length, 0, '空队列归一');
  eq(q0.dropped, 0, '空队列累计 dropped 归一为 0');
  eq(normalizeMainWakeQueue({ dropped: -5 }).dropped, 0, '非法负 dropped 归一为 0');
  eq(normalizeMainWakeQueue({ dropped: 'bad' }).dropped, 0, '非法非数字 dropped 归一为 0');
  let q = enqueueMainWake(q0, { reason: 'command', detail: 'A', at: 1000 }).queue;
  q = enqueueMainWake(q, { reason: 'command', detail: 'A', at: 2000 }).queue;
  eq(q.items.length, 1, '60s 内同 reason+detail 合并不重复');
  eq(q.items[0].count, 2, '合并计数=2');
  q = enqueueMainWake(q, { reason: 'mailbox', detail: 'B', at: 4000 }).queue;
  q = enqueueMainWake(q, { reason: 'command', detail: 'C', at: 150_000 }).queue;
  eq(q.items.length, 3, '不同内容/过期窗口后另起条目');
  for (let i = 0; i < MAIN_WAKE_QUEUE_LIMIT + 5; i += 1) q = enqueueMainWake(q, { reason: 'mailbox', detail: `x${i}`, at: 200_000 + i * 61_000 }).queue;
  ok(q.items.length === MAIN_WAKE_QUEUE_LIMIT, `超上限保留最近 ${MAIN_WAKE_QUEUE_LIMIT} 条`);
  eq(q.dropped, 8, 'P75-R6 / D5-BP74-08：入队超上限 3+55-50=8 条，累计 dropped 写在队列对象上（随 state 落盘）');
  eq(normalizeMainWakeQueue(JSON.parse(JSON.stringify(q))).dropped, 8, 'normalize/JSON 往返保留累计 dropped');
  const taken = takeMainWakeBatch(q, { limit: 5 });
  ok(taken.batch.length === 5 && taken.queue.items.length === MAIN_WAKE_QUEUE_LIMIT - 5 && taken.batch[0].detail === q.items[0].detail, 'takeMainWakeBatch 取最旧一批并移除');
  eq(taken.queue.dropped, 8, 'takeMainWakeBatch 取批后累计 dropped 不丢');
  eq(takeMainWakeBatch(q, { limit: 5 }).queue.dropped, 8, '重复取批同样保留 dropped');
  let q2 = taken.queue;
  for (let i = 0; i < 35; i += 1) q2 = enqueueMainWake(q2, { reason: 'mailbox', detail: `y${i}`, at: 4_000_000 + i * 61_000 }).queue;
  eq(q2.items.length, MAIN_WAKE_QUEUE_LIMIT, '后续入队仍按上限保留最近条目');
  eq(q2.dropped, 8 + 30, '累计 dropped 在新溢出上继续累加（45+35-50=30）');
  eq(normalizeMainWakeQueue(q2).dropped, 38, '再次归一后累计值不归零');
  eq(JSON.parse(JSON.stringify(q2)).dropped, 38, '持久化 JSON 中可见 dropped 字段');
}

// ── 2) life-gate：缺失/损坏=awake（不冻结） ──────────────────────────────
{
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-gate-'));
  try {
    fs.mkdirSync(path.join(d, 'subsystems'), { recursive: true });
    eq(isLifeSleeping(d), false, '缺失 life.json → awake（不冻结）');
    fs.writeFileSync(lifePathOf(d), '{broken');
    eq(isLifeSleeping(d), false, '损坏 life.json → awake（不冻结）');
    fs.writeFileSync(lifePathOf(d), JSON.stringify({ version: 1, state: 'sleeping', since: 1, alarms: [] }));
    ok(isLifeSleeping(d) && readLifeStateDir(d) === 'sleeping', '生活文件 sleeping → 冻结');
    const denial = lifeSleepingDenial('QQ 发送');
    ok(denial.ok === false && denial.status === 403 && denial.code === 'LIFE_SLEEPING' && /冻结/.test(denial.error), 'LIFE_SLEEPING 拒绝体结构');
    ok(!JSON.stringify(denial).includes(d), '拒绝体不含路径');
  } finally { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
}

// ── 3) 服务 owner 方法 / 队列摘要 / 意图 wake-now ─────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-freeze-'));
const dir = path.join(root, 'char-freeze');
fs.mkdirSync(path.join(dir, 'subsystems'), { recursive: true });
const character = { id: 'char-freeze', name: '冻结测试', dir };
let clockT = Date.UTC(2026, 11, 18, 16, 0, 0);
const warm = [];
const makeService = (extra = {}) => createLifeService({
  readCurrentCharacter: () => character,
  listCharacters: () => [{ id: character.id }],
  characterPaths: () => ({ dir }),
  readQqConfig: () => ({ config: { timezone: 'Asia/Shanghai' } }),
  wakeMain: async (payload) => { warm.push(payload); return { ok: true, delivered: true }; },
  recoverMain: async () => {},
  now: () => clockT,
  ...extra,
});
const stateOf = () => readSubsystemState(dir, character.id);
try {
  let svc = makeService();
  const sl = svc.sleep(character.id, { now: clockT, alarms: [{ kind: 'once', at: clockT + 3600_000, label: '主人闹铃夹具' }] });
  ok(sl.ok === true && sl.state.sleeping === true, 'sleep 成功并返回快照');
  ok(!!sl.state.queues && typeof sl.state.queues.console === 'number' && typeof sl.state.queues.wakeQueue === 'number', 'status/snapshot 带队列摘要计数（不含正文）');
  // 睡眠期入队：console/mailbox/request + 耐久 wake 队列
  appendConsoleMessage(dir, { id: 'cm-freeze-1', at: Date.now(), text: '睡中控制台消息' });
  sendMailbox(dir, { from: 'qq', to: 'main', kind: 'note', text: '睡中留言' });
  addInnerRequest(dir, { from: 'work', kind: 'inner', changes: { feelings: { happy: 1 } }, reason: '睡中请求' });
  patchSubsystemState(dir, character.id, (s) => {
    s.mainWakeQueue = enqueueMainWake(s.mainWakeQueue, { reason: 'command', detail: '排队的命令变化', at: Date.now() }).queue;
    return s;
  });
  const st = svc.status(character.id);
  ok(st.queues.console >= 1 && st.queues.mailbox >= 1 && st.queues.requests >= 1 && st.queues.wakeQueue >= 1, '队列摘要包含 console/mailbox/request/wakeQueue', JSON.stringify(st.queues));
  ok(!JSON.stringify(st.queues).includes('睡中'), '队列摘要不含消息正文');
  ok(!JSON.stringify(st).includes(dir) && !JSON.stringify(st).includes('token='), 'status 不含路径/令牌');
  // 主人（owner）闹铃管理：角色(main)也可，其它来源拒绝；owner 可编辑/取消角色设的闹铃
  const added = svc.ownerAlarmAdd(character.id, { kind: 'daily', hour: 6, minute: 30, label: '主人加的' }, { now: clockT });
  ok(added.ok === true && added.alarm?.label === '主人加的', 'ownerAlarmAdd（by:owner）可新增闹铃');
  const roleAdded = svc.alarmAdd(character.id, { kind: 'daily', hour: 7, minute: 0, label: '角色加的' }, { now: clockT });
  ok(roleAdded.ok === true, '角色(main)仍可加闹铃');
  const upd = svc.ownerAlarmUpdate(character.id, added.alarm.id, { minute: 45, label: '主人改的' }, { now: clockT });
  ok(upd.ok === true && upd.alarm.minute === 45 && upd.alarm.label === '主人改的', 'ownerAlarmUpdate 可编辑闹铃');
  const cancel = svc.ownerAlarmCancel(character.id, roleAdded.alarm.id, { now: clockT });
  ok(cancel.ok === true && cancel.alarm.status === 'cancelled', 'ownerAlarmCancel 可取消角色设的闹铃');
  const cancelled = svc.ownerAlarmCancel(character.id, (svc.ownerAlarmList(character.id).alarms.find((a) => a.label === '主人闹铃夹具') || {}).id || '', { now: clockT });
  ok(cancelled.ok === true, 'owner 可取消角色原来设的闹铃');
  // 非 main/owner 的 by 被拒
  ok(svc.applyAction(character.id, { action: 'alarm-add', by: 'qq', payload: { alarm: { kind: 'daily', hour: 8, minute: 0 } }, at: clockT }).code === 'LIFE_MAIN_ONLY', 'by=qq 改闹铃被拒');
  ok(svc.applyAction(character.id, { action: 'sleep', by: 'owner', payload: {}, at: clockT }).ok === false, 'sleep 仍只允许 main（owner 不能让她睡）');
  // 角色/main 不能 wakeNow；owner 可以
  ok((await svc.wakeNow(character.id, { by: 'main', now: clockT })).code === 'LIFE_WAKE_FORBIDDEN', '角色/main 不能 wakeNow');
  // 意图通道：by=owner 的 wake-now 唤醒；by=main 的 wake-now 被拒
  const sleepResp = await svc.processIntent(character.id, dir, clockT);
  // (上面没有意图→null)；构造意图
  patchSubsystemState(dir, character.id, (s) => { s.lifeIntent = { id: 'o-1', action: 'wake-now', by: 'owner', payload: {}, at: clockT, expiresAt: clockT + 4500 }; s.lifeIntentResult = null; return s; });
  await svc.tick();
  eq(readLifeFile(dir, { now: clockT }).life.state, 'awake', 'owner 意图 wake-now → 醒来');
  ok(readSubsystemState(dir, character.id).lifeIntentResult?.id === 'o-1' && readSubsystemState(dir, character.id).lifeIntentResult.ok === true, 'owner wake-now 意图结果 ok');
  ok(warm.some((w) => w.reason === 'manual' && /主人立刻唤醒/.test(w.detail || '')), 'owner 意图 → wakeMain(manual,【主人立刻唤醒】)');
  await svc.sleep(character.id, { now: clockT + 5000 });
  patchSubsystemState(dir, character.id, (s) => { s.lifeIntent = { id: 'm-1', action: 'wake-now', by: 'main', payload: {}, at: clockT + 6000, expiresAt: clockT + 10_000 }; s.lifeIntentResult = null; return s; });
  clockT += 6000;
  await svc.tick();
  ok(readLifeFile(dir, { now: clockT }).life.state === 'sleeping' && readSubsystemState(dir, character.id).lifeIntentResult?.code === 'LIFE_WAKE_FORBIDDEN', 'main 意图 wake-now 被拒且仍睡');
  // owner 意图 alarm-add（经宿主唯一写）
  patchSubsystemState(dir, character.id, (s) => { s.lifeIntent = { id: 'oa-1', action: 'alarm-add', by: 'owner', payload: { alarm: { kind: 'daily', hour: 9, minute: 15, label: '手机主人加的' } }, at: clockT, expiresAt: clockT + 4500 }; s.lifeIntentResult = null; return s; });
  await svc.tick();
  ok(readSubsystemState(dir, character.id).lifeIntentResult?.ok === true && readLifeFile(dir, { now: clockT }).life.alarms.some((a) => a.label === '手机主人加的'), 'owner 意图 alarm-add 写入闹铃');

  // ── 4) mobile-life 模块 ────────────────────────────────────────────────
  const mobile = createMobileLife({ lifeService: svc });
  const mStatus = mobile.onAction({ action: 'life.status' });
  ok(mStatus.ok === true && mStatus.payload.op === 'status' && mStatus.payload.sleeping === true && !!mStatus.payload.queues, 'mobile life.status 返回状态+闹铃+队列摘要');
  const mAdd = await mobile.onAction({ action: 'life.alarmAdd', kind: 'once', at: clockT + 7200_000, label: '手机主人设的' });
  ok(mAdd.ok === true && mAdd.payload.op === 'alarmAdd' && mAdd.payload.alarm?.label === '手机主人设的', 'mobile life.alarmAdd 生效（owner 分支）');
  const mBad = mobile.onAction({ action: 'life.nope' });
  ok(mBad.ok === false && mBad.code === 'MOBILE_ACTION_UNKNOWN', 'mobile 未知生命动作被拒');
  const mWake = await mobile.onAction({ action: 'life.wakeNow' });
  ok(mWake.ok === true && mWake.payload.op === 'wakeNow' && mWake.payload.changed === true, 'mobile life.wakeNow → 唤醒');
  ok(readLifeFile(dir, { now: clockT }).life.state === 'awake', 'mobile wakeNow 后 life=awake');
  const mWake2 = await mobile.onAction({ action: 'life.wakeNow' });
  ok(mWake2.ok === true && mWake2.payload.changed === false, 'mobile wakeNow 幂等（已醒 changed=false）');

  // ── 5) 桥接主人 /api/life 路由 ────────────────────────────────────────
  const routes = createLifeRoutes({
    readBody: async (req) => req.body ?? {},
    readCurrentCharacter: () => character,
    currentCharacterDir: () => dir,
    waitMs: 1500,
  });
  let out = [];
  const sendJson = (body, status = 200) => out.push({ body, status });
  const getReq = { method: 'GET', headers: {} };
  await routes.status(getReq, {}, { searchParams: new URLSearchParams({}) }, sendJson);
  let last = out[out.length - 1];
  ok(last.status === 200 && last.body.ok === true && last.body.characterId === character.id && last.body.state === 'awake' && typeof last.body.alarmCount === 'number' && !!last.body.queues, 'GET /api/life：主人控制台读状态/闹铃/队列计数');
  await routes.status({ method: 'GET', headers: { 'x-agent-token': 't' } }, {}, { searchParams: new URLSearchParams({}) }, sendJson);
  last = out[out.length - 1];
  ok(last.status === 403 && last.body.code === 'CONSOLE_ONLY', 'GET /api/life 拒绝智能体调用（x-agent-token）');
  // 主人 wake-now 前先睡下，并由“宿主循环”消费意图
  svc.sleep(character.id, { now: clockT });
  let ticking = true;
  const ticker = (async () => { while (ticking) { await svc.tick(); await sleep(15); } })();
  await routes.action({ method: 'POST', headers: { 'x-console-token': 'c' }, body: { action: 'wake-now' } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 200 && last.body.ok === true && last.body.changed === true && last.body.source === 'owner', 'POST /api/life wake-now → 同入口 wakeNow(by:owner) 唤醒', JSON.stringify(last).slice(0, 200));
  await routes.action({ method: 'POST', headers: { 'x-console-token': 'c' }, body: { action: 'alarm-add', changes: { kind: 'daily', hour: 10, minute: 5, label: '桌面主人加的' } } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 200 && last.body.ok === true && last.body.alarm?.label === '桌面主人加的', 'POST /api/life alarm-add（changes）生效');
  const alarmId = last.body.alarm.id;
  await routes.action({ method: 'POST', headers: { 'x-console-token': 'c' }, body: { action: 'alarm-update', alarmId, changes: { minute: 20 } } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 200 && last.body.alarm?.minute === 20, 'POST /api/life alarm-update 生效');
  await routes.action({ method: 'POST', headers: { 'x-console-token': 'c' }, body: { action: 'alarm-cancel', alarmId } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 200 && last.body.alarm?.status === 'cancelled', 'POST /api/life alarm-cancel 生效');
  await routes.action({ method: 'POST', headers: { 'x-agent-token': 't' }, body: { action: 'wake-now' } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 403 && last.body.code === 'CONSOLE_ONLY', 'POST /api/life 拒绝智能体调用（角色不能冒充主人唤醒）');
  await routes.action({ method: 'POST', headers: { 'x-console-token': 'c' }, body: { action: 'bogus' } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 400 && last.body.code === 'LIFE_ACTION', 'POST /api/life 未知动作 → 400');
  await routes.action({ method: 'POST', headers: { 'x-console-token': 'c' }, body: { action: 'alarm-add', changes: { kind: 'once', at: clockT - 1000 } } }, {}, {}, sendJson);
  last = out[out.length - 1];
  ok(last.status === 400 && last.body.code === 'ALARM_IN_PAST', 'POST /api/life 过去一次性闹铃 → 400 ALARM_IN_PAST');
  ticking = false;
  await ticker;

  // ── 6) 工具守卫 sleepingToolDecision ──────────────────────────────────
  ok(sleepingToolDecision('home_subsystem', { action: 'wait' }) === '' && sleepingToolDecision('home_subsystem', { action: 'alarm-list' }) === '' && sleepingToolDecision('home_subsystem', { action: 'sleep' }) === '', '睡眠工具守卫：放行 wait/alarm-list/sleep');
  ok(sleepingToolDecision('home_subsystem', { action: 'start' }) !== '' && sleepingToolDecision('home_console_say', {}) !== '' && sleepingToolDecision('qq_send_message', {}) !== '' && sleepingToolDecision('wx_send_message', {}) !== '', '睡眠工具守卫：拒 start/console_say/qq_send/wx_send');
  ok(sleepingToolDecision('home_command', { action: 'create' }) !== '' && sleepingToolDecision('cua_run_code', {}) !== '' && sleepingToolDecision('bili_cli', {}) !== '' && sleepingToolDecision('home_work_fs', {}) !== '', '睡眠工具守卫：拒命令表写入/CUA/B站/工作文件');
  ok(sleepingToolDecision('home_inner_state', { action: 'set-emotion' }) !== '' && sleepingToolDecision('home_inner_state', { action: 'read' }) === '' && sleepingToolDecision('home_memory_deep', { action: 'add-short' }) !== '', '睡眠工具守卫：inner-state 写拒、读放行、记忆写拒');
  // 静态门控接线断言
  const gates = [
    ['src/bridge/wechat/runtime.js', /lifeSleepingNow|LIFE_SLEEPING|skipped: 'life-sleeping'/],
    ['src/bridge/wechat/tool-routes.js', /LIFE_SLEEPING/],
    ['src/bridge/prompt.js', /LIFE_SLEEPING/],
    ['src/bridge/routes/send.js', /lifeSleepingDenial|isLifeSleeping/],
    ['plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/reconcile.js', /isLifeSleeping/],
    ['plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/main-control.js', /mainWakeQueue|replayMainWakeQueue|endMainTurnForSleep/],
    ['plugins/dsh-genzai-sim-agi/lib/scheduler.js', /LIFE_SLEEPING|skipped: 'sleep'/],
    ['plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/work.js', /LIFE_SLEEPING/],
    ['plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/paint.js', /LIFE_SLEEPING/],
    ['plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs', /sleepingToolDecision/],
    ['src/bridge/route-assembly.js', /\/api\/life/],
    ['plugins/dsh-genzai-sim-agi/lib/index.js', /replayMainWakeQueue|endMainTurnForSleep|mobile-life/],
  ];
  for (const [rel, re] of gates) ok(re.test(srcOf(rel)), `life 门控已接入 ${rel}`);
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

// ── 7) supervisor：耐久队列跨重启/超 stale 重放 + sleep 收束回合（同会话） ──
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-sup8-'));
const ch = { id: 'char-sup8', name: '测试', dir: tmp };
const prompts = [];
const cancels = [];
const created = [];
const known = new Set();
const cfg = { ownerQQ: '10001', timezone: 'Asia/Shanghai', subsystems: { main: { enabled: true, mode: 'always' } }, kernel: { residentMain: true }, dsh: { provider: 'deepseek-official', model: 'deepseek-flash' } };
try {
  const ctx = {
    get(name) {
      if (name === 'workspaceController') return { create: async () => ({ workspaceId: 'ws' }), rename: async () => ({}), archiveSession: async () => ({}) };
      if (name === 'sessionController') return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
        create: async ({ sessionId }) => { known.add(sessionId); created.push(sessionId); return {}; },
        rename: async () => ({}), selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async (req) => { prompts.push(req); return { ok: true }; },
        cancel: async (id) => { cancels.push(id); return { ok: true }; },
      };
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx, dshHome: tmp, workRoot: tmp, readQqConfig: () => ({ config: cfg }), readCurrentCharacter: () => ch,
    characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }), pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }), startBridge: null, getSchedulerStatus: () => ({ running: false }),
    tokenBudget: { snapshot: () => ({ usage: { main: { cost: 0, tokens: 0 }, total: { cost: 0, tokens: 0 } }, limits: { main: { cny: null, tokens: null }, total: { cny: null, tokens: null } } }) },
    innerStateService: { snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }), appendHandoffThought: () => ({ ok: true }) },
  });
  await sup.reconcile();
  const sid = sup.status().main.sessionId;
  const created0 = created.length;
  prompts.length = 0;
  let t = Date.now();
  const makeSvc = () => createLifeService({
    readCurrentCharacter: () => ch, listCharacters: () => [{ id: ch.id }], characterPaths: () => ({ dir: tmp }), readQqConfig: () => ({ config: cfg }),
    wakeMain: async (payload) => sup.wakeMain(payload), recoverMain: async () => { try { await sup.reconcile(); } catch {} },
    onSleep: async ({ characterId }) => { await sup.endMainTurnForSleep(characterId || ch.id); },
    onWake: async ({ characterId }) => { await sup.replayMainWakeQueue(characterId || ch.id); },
    now: () => t,
  });
  let svc = makeSvc();
  // 睡下（并放一个闹铃 10 分钟后）
  svc.sleep(ch.id, { now: t, alarms: [{ id: 'wake-1', kind: 'once', at: t + 10 * 60_000, label: '重启后补醒' }] });
  // 睡眠期间多种唤醒都只落耐久队列（内存槽不可靠/会过期）
  for (const [reason, detail] of [['command', '命令变化A'], ['mailbox', '来信B'], ['request', '请求C'], ['self', '自选D']]) {
    const r = await sup.wakeMain({ reason, detail, bypassLimits: true });
    ok(r.ok === false && r.skipped === 'sleep', `睡眠中 wakeMain(${reason}) 被拦（skipped=sleep）`);
  }
  // P74-R11：旧 heartbeat 退场（retired-reason，不入队）；节律心跳睡眠中直接跳过（skipped=sleep, 不入队）。
  const rHeart = await sup.wakeMain({ reason: 'heartbeat', detail: '旧心跳E', bypassLimits: true });
  ok(rHeart.ok === false && rHeart.skipped === 'retired-reason', '睡眠中旧 heartbeat 返回 retired-reason（不入耐久队列）');
  const rRhythm = await sup.wakeMain({ reason: 'rhythm-self', detail: '节律包', bypassLimits: true });
  ok(rRhythm.ok === false && rRhythm.skipped === 'sleep' && rRhythm.queued === false, '睡眠中 rhythm-self 被拦且不入耐久队列');
  const q1 = normalizeMainWakeQueue(readSubsystemState(tmp, ch.id).mainWakeQueue);
  ok(q1.items.length === 4 && q1.items[0].reason === 'command' && q1.items[0].detail === '命令变化A' && !q1.items.some((i) => i.reason === 'heartbeat' || i.reason.startsWith('rhythm-')), '睡眠期真实唤醒写入 state.mainWakeQueue（耐久，4 条；无旧 heartbeat/节律噪声）', JSON.stringify(q1.items.map((i) => i.reason)));
  eq(prompts.length, 0, '睡眠期零 prompt');
  // 超过 wakeGate stale（此处直接越过 10 分钟并把 now 推到闹铃时刻）→ 重新创建 service（跨重启）→ 闹铃 tick
  t += 10 * 60_000 + 1000;
  svc = makeSvc();
  const already = svc.isSleeping(ch.id);
  ok(already === true, '跨重启（新 service 实例）仍从 life.json 读到 sleeping');
  await svc.tick();
  ok(readLifeFile(tmp, { now: t }).life.state === 'awake', '闹铃到点：awake（source=alarm）');
  ok(prompts.length >= 1 && /闹铃|重启后补醒/.test(JSON.stringify(prompts[0]?.content ?? '')), '闹铃唤醒同会话 prompt 带闹铃/标签');
  eq(sup.status().main.sessionId, sid, '唤醒后仍是同一会话 sessionId');
  eq(created.length, created0, '唤醒未新建会话');
  ok(prompts.length >= 5, `醒来后耐久队列按序重放（prompt 总数=${prompts.length}，含 4 条待办）`, String(prompts.length));
  ok(normalizeMainWakeQueue(readSubsystemState(tmp, ch.id).mainWakeQueue).items.length === 0, '重放后耐久队列清空');
  const promptText = JSON.stringify(prompts.map((p) => p.content));
  ok(promptText.includes('命令变化A') && promptText.includes('来信B') && promptText.includes('自选D'), '重放的 prompt 带原 detail（不丢）');
  const countAfter = prompts.length;
  await svc.tick();
  eq(prompts.length, countAfter, '再次 tick 不重复重放（不双发）');

  // sleep 意图 → onSleep 收束当前主循环回合（cancel 同会话）、不换会话、醒来可同会话继续
  sup.mainAlias().turn.active = true;
  cancels.length = 0;
  prompts.length = 0;
  await svc.sleep(ch.id, { now: t });
  patchSubsystemState(tmp, ch.id, (s) => { s.lifeIntent = { id: 'sl-1', action: 'sleep', by: 'main', payload: {}, at: t, expiresAt: t + 4500 }; s.lifeIntentResult = null; return s; });
  await svc.tick();
  ok(readLifeFile(tmp, { now: t }).life.state === 'sleeping', 'sleep 意图生效：life=sleeping');
  ok(cancels.length === 1 && (cancels[0] === sid || cancels[0]?.sessionId === sid), 'sleep 后宿主取消当前主循环回合（sessions.cancel 同 sessionId，一次）', JSON.stringify({ cancels, sid }));
  eq(sup.mainAlias().turn.active, false, '取消后主循环回合不再 active');
  eq(sup.status().main.sessionId, sid, 'sleep 收束不换会话');
  eq(created.length, created0, 'sleep 收束不新建会话');
  // 醒来（owner wakeNow）同会话继续
  prompts.length = 0;
  const woke = await svc.wakeNow(ch.id, { by: 'owner', now: t + 1000 });
  ok(woke.ok === true && woke.changed === true, '主人 wakeNow 唤醒');
  ok(prompts.length >= 1 && /主人立刻唤醒/.test(JSON.stringify(prompts[0]?.content ?? '')), '唤醒后同会话 prompt 带【主人立刻唤醒】');
  eq(sup.status().main.sessionId, sid, '主人唤醒后仍是同一会话');
  eq(created.length, created0, '主人唤醒不新建会话');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-life-freeze 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-life-freeze 通过（${passed} 项断言）`);
