#!/usr/bin/env node
// @domain main
/**
 * test-main-wait-events.mjs —— P74-R6 主循环 wait 事件化（真实路由 + 可注入假时钟；不真等 15 分钟）。
 * 钉住：
 *   · 15 分钟无事件（心跳到期、memory revision 写入、空 tick/think/heartbeat/self/intent/resume poke、
 *     supervisor 内部催促/整理草稿信箱）都不向模型返回任何帧；断开后清理 mainWaitingSince/互斥；
 *   · 真实事件仍即时返回：owner-code / console / request / command / memory-forget / mailbox /
 *     owner-wake（主人立刻唤醒）/ alarm（到点计划），陈旧 manual 不误报；
 *   · 同一角色同一时间只允许一个 wait（409 MAIN_WAIT_BUSY），断开/返回后释放；
 *   · 等待租约回退模式（waitMode=lease）：无事件返回 event=lease 并登记 mainWaitLease；真实信箱事件
 *     由桥接探针写 mainLeaseWake（reason/detail），下一次 wait 立即取走事件不丢不重；
 *   · life.json=sleeping 时暂不交付排队事件、不登记租约（R6 只读识别，R7/R8 接闹钟与冻结）；
 *   · timeoutMs 仅兼容（不再返回 timeout）；MCP 侧 wait 用 node:http 长轮询 + 取消信号，预设已放大。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { appendConsoleMessage } from '../src/subsystems/console-inbox.js';
import { addInnerRequest, resolveInnerRequest } from '../src/subsystems/requests.js';
import { createCommand, dispatchCommand } from '../src/subsystems/commands.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { createForgetRequest, updateForgetRequest } from '../src/subsystems/memory-forget.js';
import { addOwnerCode, consumeOwnerCode, listOwnerCodes } from '../src/subsystems/owner-codes.js';
import { appendShortMemory } from '../src/memory-write-service.js';
import {
  MAIN_WAIT_EVENTS, clampMainWaitTimeoutMs, normalizeMainWaitMode, resolveMainWaitMode,
  selectWakeMailbox, isMainWakeMailboxItem, mainWakePokeEvent,
} from '../src/subsystems/main-wait.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const realDelay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, tries = 300) => {
  for (let i = 0; i < tries; i += 1) { if (fn()) return true; await tick(); }
  return false;
};

/** 假时钟：now 可注入；sleep 不真等，推进到下一个脚本事件或本次步长，并让出宏任务队列。 */
function fakeClock(start) {
  let t = start;
  let seq = 0;
  const timers = [];
  return {
    now: () => t,
    at: (when, fn) => { timers.push({ when, fn, id: ++seq }); return seq; },
    advance: (ms) => { t += ms; },
    sleep: async (ms) => {
      let target = t + ms;
      timers.sort((a, b) => a.when - b.when);
      while (timers.length && timers[0].when <= target) {
        const item = timers.shift();
        t = Math.max(t, item.when);
        try { item.fn(); } catch (error) { failures += 1; console.error('❌ 假时钟脚本事件异常', error); }
        await tick();
        target = Math.max(target, timers.length ? Math.min(target, timers[0].when + 0) : target);
      }
      if (target > t) t = target;
      await tick();
    },
  };
}
function makeReq(body, token) {
  const req = new EventEmitter();
  req.method = 'POST';
  req.headers = { 'x-agent-token': token };
  req.body = body;
  return req;
}
function makeRes() {
  const res = new EventEmitter();
  res.writableEnded = false;
  return res;
}

// ── 1) 纯辅助 ──────────────────────────────────────────────────────────────
eq(clampMainWaitTimeoutMs(1), 5000, 'timeoutMs 兼容夹到 5000');
eq(clampMainWaitTimeoutMs(9999999), 600000, 'timeoutMs 兼容夹到 600000');
eq(clampMainWaitTimeoutMs(undefined), 300000, 'timeoutMs 缺省 300000');
eq(normalizeMainWaitMode(''), 'events', 'wait 模式缺省 events');
eq(normalizeMainWaitMode('lease'), 'lease', 'wait 模式 lease');
eq(resolveMainWaitMode({ configValue: '', envValue: 'lease' }), 'lease', '环境变量可切 lease');
eq(resolveMainWaitMode({ configValue: 'lease', envValue: 'events' }), 'events', '环境变量优先于配置');
eq(resolveMainWaitMode({ configValue: 'lease' }), 'lease', '配置可切 lease');
ok(!isMainWakeMailboxItem({ from: 'supervisor', text: '自动续接已用完（最多 1 次）' }), 'supervisor 催促型信箱不叫醒');
ok(!isMainWakeMailboxItem({ from: 'supervisor', text: '整理草稿 d1 待审；' }), '整理草稿信箱不叫醒');
ok(isMainWakeMailboxItem({ from: 'work', text: '工作结果：完成' }) && isMainWakeMailboxItem({ from: 'qq', text: '主人留言' }), '工作/QQ 明确留言叫醒');
const picked = selectWakeMailbox([
  { from: 'supervisor', text: '自动续接已用完（最多 1 次）', at: '2026-01-01T00:05:00.000Z' },
  { from: 'wechat', text: '工作结果', at: '2026-01-01T00:01:00.000Z' },
  { from: 'qq', text: '旧留言', at: '2026-01-01T00:00:00.000Z' },
], { after: Date.parse('2026-01-01T00:00:00.000Z') });
ok(picked.items.length === 1 && picked.items[0].from === 'wechat' && picked.newestAt === Date.parse('2026-01-01T00:01:00.000Z'), 'selectWakeMailbox：过滤系统通知、按水位挑新留言');
eq(mainWakePokeEvent('manual'), 'owner-wake', 'manual poke → owner-wake');
eq(mainWakePokeEvent('plan'), 'alarm', 'plan poke → alarm');
eq(mainWakePokeEvent('rhythm-self'), 'rhythm', 'rhythm-self poke → rhythm（P74-R11）');
eq(mainWakePokeEvent('rhythm-active'), 'rhythm', 'rhythm-active poke → rhythm（P74-R11）');
ok(MAIN_WAIT_EVENTS.includes('rhythm'), 'wait 帧白名单含 P74-R11 主循环专属 rhythm');
for (const reason of ['heartbeat', 'tick', 'think', 'self', 'intent', 'resume', 'offline-resume', 'watchdog', 'startup', 'console', 'command', '']) {
  eq(mainWakePokeEvent(reason), '', `poke ${reason || '(空)'} 不返回`);
}
ok(MAIN_WAIT_EVENTS.includes('owner-wake') && MAIN_WAIT_EVENTS.includes('alarm') && MAIN_WAIT_EVENTS.includes('lease') && !MAIN_WAIT_EVENTS.includes('timeout') && !MAIN_WAIT_EVENTS.includes('heartbeat') && !MAIN_WAIT_EVENTS.includes('manual'), 'wait 帧白名单：真实事件+租约回执，不含 timeout/heartbeat/manual');

// 源码/预设静态断言（MCP 长轮询、取消信号、timeoutMs 不再作返回期限、主预设放大 toolCallTimeoutMs）
const mcpSrc = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
ok(mcpSrc.includes("agentApiLongPoll('/api/socialV2/subsystem'") && mcpSrc.includes('signal: extra?.signal'), 'MCP home_subsystem(wait) 走 node:http 长轮询并传取消信号');
ok(mcpSrc.includes('? 2147000000'), 'MCP wait 网络保持时间接近 Node 定时器上限');
const presetMain = fs.readFileSync(path.join(ROOT, 'dsh/agent-presets/genzai-main/agent.cordis.yml'), 'utf8');
const patchMain = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/presets/genzai-main.patch.yml'), 'utf8');
ok(presetMain.includes('toolCallTimeoutMs: 2147000000') && patchMain.includes('toolCallTimeoutMs: 2147000000'), 'genzai-main 预设与生成 patch 的 toolCallTimeoutMs 已放大（2147000000）');
ok(fs.readFileSync(path.join(ROOT, 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml'), 'utf8').includes('toolCallTimeoutMs: 725000'), '其它预设（qq-chat-v2）未改');
const waitSrcRegion = fs.readFileSync(path.join(ROOT, 'src/bridge/routes/subsystems.js'), 'utf8');
const wStart = waitSrcRegion.indexOf('async function waitForMainEvent');
const wEnd = waitSrcRegion.indexOf('async function waitRequestResolution');
const waitCode = waitSrcRegion.slice(wStart, wEnd);
ok(!/event:\s*'(timeout|heartbeat|memory|manual)'/.test(waitCode), 'waitForMainEvent 源码不再返回 timeout/heartbeat/memory/manual');
ok(/MAIN_WAIT_BUSY/.test(waitCode) && /mainWaitLease/.test(waitCode) && /readLifeStateForWait/.test(waitCode), 'waitForMainEvent 源码含互斥/租约/生命状态只读');

// ── 2) 真实路由 + 假时钟：15 分钟无事件 → 没有任何模型返回 ──────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-wait-'));
try {
  const mainToken = issuePrincipalToken(tmp, 'main');
  const cfg = { ownerQQ: '10001', subsystems: { main: { enabled: true } } };
  let clock = fakeClock(Date.now());
  let sleepImpl = (ms) => clock.sleep(ms);
  const routes = createSubsystemRoutes({
    readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
    readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, { characterDir: tmp }),
    getCfg: () => cfg,
    log: () => {},
    now: () => clock.now(),
    sleep: (ms) => sleepImpl(ms),
    waitPollMs: 500,
  });
  const state = () => readSubsystemState(tmp, 'c1');
  let responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const waitUrl = { searchParams: new URLSearchParams({ key: 'subsystem:main' }) };
  const startWait = (overrides = {}) => {
    const req = makeReq({ key: 'subsystem:main', action: 'wait', ...overrides }, mainToken);
    const res = makeRes();
    const before = responses.length;
    const done = routes.subsystem(req, res, waitUrl, sendJson);
    return {
      req, res, done, before,
      async response() { await done; return responses[responses.length - 1]; },
    };
  };

  // 2.1 心跳到期 + memory revision + 空 tick/think 等 poke + supervisor 系统信箱：15 分钟零返回
  const base = clock.now();
  const T = (min) => base + min * 60_000;
  patchSubsystemState(tmp, 'c1', (next) => {
    next.mainHeartbeatMs = 60_000;
    next.mainLastHeartbeatAt = base - 120_000;
    return next;
  });
  const sleepCountBefore = state().mainWaitStats?.calls ?? 0;
  const wakesBefore = state().mainWaitStats?.wakes ?? 0;
  const respIndexBefore = responses.length;
  // 把当前时钟推进到脚本起点后启动 wait（startedAt=base）
  const hIdle = startWait({ timeoutMs: 5000 });
  await until(() => Number(state().mainWaitingSince) === base);
  ok(Number(state().mainWaitingSince) === base, '进入 wait：mainWaitingSince=startedAt');
  ok(state().mainWaitEventDriven === true && state().mainWaitMode === 'events', '进入 wait：mainWaitEventDriven=true / mode=events');
  ok(Number(state().mainWaitTimeoutMs) === 5000, '兼容记录 mainWaitTimeoutMs=夹后的 timeoutMs（仅观测）');
  clock.at(T(1), () => appendShortMemory(tmp, { key: 'private:10001', kind: 'private', text: 'R6 夹具记忆更新', at: new Date(clock.now()).toISOString() }, { source: 'bili' }));
  clock.at(T(2), () => sendMailbox(tmp, { from: 'supervisor', to: 'main', kind: 'note', text: '自动续接已用完（最多 1 次）；等主人或事件手动叫醒后再继续。' }));
  clock.at(T(3), () => sendMailbox(tmp, { from: 'supervisor', to: 'main', kind: 'note', text: '整理草稿 d-r6 待审；用 home_memory_deep 查看' }));
  for (const [min, reason] of [[4, 'heartbeat'], [5, 'tick'], [6, 'think'], [7, 'self'], [8, 'intent'], [9, 'resume'], [10, 'offline-resume'], [11, 'startup'], [12, 'heartbeat']]) {
    clock.at(T(min), () => patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.now(); next.mainWakeReason = reason; return next; }));
  }
  // 第 15 分钟由测试端断开连接（模拟客户端取消）：wait 不应曾向模型返回任何帧
  let idleClosed = false;
  clock.at(T(15), () => { idleClosed = true; hIdle.req.emit('close'); });
  await hIdle.done;
  ok(idleClosed, '假时钟已推进 15 分钟');
  eq(responses.length, respIndexBefore, '15 分钟无真实事件：wait 一次都没有返回（零模型返回）');
  eq(Number(state().mainWaitingSince), 0, '断开后 mainWaitingSince 清零');
  eq(state().mainWaitEventDriven, false, '断开后 mainWaitEventDriven=false');
  const statsAfterIdle = state().mainWaitStats ?? {};
  eq(Number(statsAfterIdle.calls), Number(sleepCountBefore) + 1, '15 分钟只记一次 wait call');
  eq(Number(statsAfterIdle.wakes ?? 0), Number(wakesBefore), '心跳/记忆/空 poke 不计 wakes');
  eq(Number(statsAfterIdle.timeouts ?? 0), 0, '到点不计 timeout');
  eq(Number(state().mainWakeAt), 0, '非法 poke 只清水位（mainWakeAt=0）');
  ok(Number((state().mainSeenMailboxAt || 0)) === 0, '系统信箱不推进 mainSeenMailboxAt 水位');

  // 2.2 真实事件逐项即时返回（每个都在假时钟 +2 分钟时注入，wait 立即返回）
  const runEvent = async (label, expectedEvent, schedule, extra = {}) => {
    clock = fakeClock(Date.now());
    const cbase = clock.now();
    responses = [];
    const h = startWait({ timeoutMs: 300000, ...extra });
    await tick();
    clock.at(cbase + 120_000, schedule);
    const res = await h.response();
    ok(res?.body?.event === expectedEvent, `${label} → event=${expectedEvent}`, JSON.stringify(res?.body).slice(0, 220));
    eq(Number(state().mainWaitingSince), 0, `${label} 返回后清 mainWaitingSince`);
    return res;
  };
  const consoleRes = await runEvent('主人控制台说话', 'console', () => appendConsoleMessage(tmp, { id: 'cm-r6-1', at: clock.now(), text: '【主人在控制台说话】\nR6 夹具：在吗' }));
  ok(consoleRes.body.messages?.[0]?.id === 'cm-r6-1' && consoleRes.body.messages[0].text.includes('在吗'), 'console 帧带消息正文');
  const reqRes = await runEvent('pending 请求', 'request', () => addInnerRequest(tmp, { from: 'work', kind: 'inner', changes: { feelings: { happy: 1 } }, reason: 'R6 夹具请求' }));
  ok(reqRes.body.requests?.length >= 1, 'request 帧带待处理请求');
  resolveInnerRequest(tmp, reqRes.body.requests[0].id, { status: 'applied', by: 'main', note: 'R6 夹具清理' });
  const cmdRes = await runEvent('命令表变化', 'command', () => {
    const created = createCommand(tmp, { target: 'main', kind: 'task', goal: 'R6 夹具命令' }, { by: 'main', characterId: 'c1' });
    if (created?.command?.id) dispatchCommand(tmp, created.command.id, { by: 'main' });
  });
  ok(Array.isArray(cmdRes.body.commands) && cmdRes.body.commands.length >= 1, 'command 帧带命令摘要');
  const forgetRes = await runEvent('关键记忆遗忘申请', 'memory-forget', () => createForgetRequest(tmp, { memoryId: 'key-r6-fixture', title: 'R6 夹具遗忘', requestedBy: 'owner' }));
  ok(forgetRes.body.requests?.length >= 1, 'memory-forget 帧带申请');
  updateForgetRequest(tmp, forgetRes.body.requests[0].id, { status: 'approved' }, { now: clock.now() });
  const mailRes = await runEvent('工作留言（mailbox）', 'mailbox', () => sendMailbox(tmp, { from: 'wechat', to: 'main', kind: 'note', text: 'R6 夹具工作结果' }));
  ok(mailRes.body.messages?.[0]?.text?.includes('R6 夹具工作结果') && mailRes.body.unread === 1, 'mailbox 帧带工作结果');
  await runEvent('主人审批码', 'owner-code', () => addOwnerCode(tmp, { code: '246810', kind: 'plan', commandId: 'cmd-r6-code' }));
  consumeOwnerCode(tmp, listOwnerCodes(tmp).find((item) => item.code === '246810')?.id);
  // 更早的 mailbox 已消费水位；清掉遗留的 unread 以免影响后续 wake 用例
  const ownRes = await runEvent('主人立刻唤醒（manual poke）', 'owner-wake', () => patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.now(); next.mainWakeReason = 'manual'; return next; }));
  ok(/立刻唤醒/.test(String(ownRes.body.hint)), 'owner-wake hint 说明来源');
  const alarmRes = await runEvent('到点计划/闹铃（plan poke）', 'alarm', () => patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.now(); next.mainWakeReason = 'plan'; return next; }));
  ok(/闹铃|到点/.test(String(alarmRes.body.hint)), 'alarm hint 说明到点');
  ok(!state().mainWakeReason, '消费 owner-wake/alarm 后清 mainWakeReason');
  // P74-R11：主循环专属节律心跳 poke → wait 返回 rhythm 帧（kind + ≤600 字节律包 detail + 自愿提示；不冒充主人/新消息）
  const rhythmPacketSelf = '【节律包·自驱心跳】这是你留给自己的心跳，不是主人/别人来找你。\n当前时间：2026-12-19 09:30；距上次自驱：30 分钟前；距上次真实事件：2 小时前\n未完成计划/想学/想推进：（暂无）\n活跃任务：（无）\n可以继续等、学一点、推进一小步、设提醒、调整节奏，或什么都不做。';
  const rhythmRes = await runEvent('自驱心跳（rhythm-self poke）', 'rhythm', () => patchSubsystemState(tmp, 'c1', (next) => {
    next.mainWakeAt = clock.now(); next.mainWakeReason = 'rhythm-self'; next.mainWakeDetail = rhythmPacketSelf; return next;
  }));
  ok(rhythmRes.body.kind === 'self' && rhythmRes.body.detail === rhythmPacketSelf && rhythmRes.body.packet === rhythmPacketSelf, 'rhythm 帧带 kind=self 与完整节律包 detail/packet');
  ok(/你留给自己的心跳/.test(String(rhythmRes.body.hint)) && !/主人发来|新消息/.test(String(rhythmRes.body.hint)), 'rhythm 帧 hint 强调自留心跳、不冒充外部消息');
  ok(!state().mainWakeDetail && !state().mainWakeReason && Number(state().mainWakeAt) === 0, '消费 rhythm poke 后清 mainWakeAt/mainWakeReason/mainWakeDetail');
  const rhythmPacketActive = '【节律包·有活心跳】这是你留给自己的心跳，不是主人/别人来找你。\n当前时间：2026-12-19 09:37；活跃任务：推进节律接线\n可以继续等、学一点、推进一小步、设提醒、调整节奏，或什么都不做。';
  const rhythmActiveRes = await runEvent('有活心跳（rhythm-active poke）', 'rhythm', () => patchSubsystemState(tmp, 'c1', (next) => {
    next.mainWakeAt = clock.now(); next.mainWakeReason = 'rhythm-active'; next.mainWakeDetail = rhythmPacketActive; return next;
  }));
  ok(rhythmActiveRes.body.kind === 'active' && rhythmActiveRes.body.detail === rhythmPacketActive, 'rhythm 帧带 kind=active 与有活节律包（自驱/有活同帧不同 kind）');

  // 2.3 陈旧 manual（60 秒前）不误报，且被清水位
  clock = fakeClock(Date.now());
  responses = [];
  patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.now() - 60_000; next.mainWakeReason = 'manual'; return next; });
  {
    const hStale = startWait({ timeoutMs: 5000 });
    await tick();
    clock.at(clock.now() + 30_000, () => hStale.req.emit('close'));
    await hStale.done;
    eq(responses.length, 0, '陈旧 manual 不返回任何帧');
    eq(Number(state().mainWakeAt), 0, '陈旧 mainWakeAt 被清除');
  }

  // 2.4 重复 wait 互斥 + 断开释放 + 断开后新 wait 正常
  clock = fakeClock(Date.now());
  responses = [];
  {
    let release = null;
    sleepImpl = () => new Promise((resolve) => { release = resolve; });
    const h1 = startWait({ timeoutMs: 300000 });
    await until(() => typeof release === 'function' && Number(state().mainWaitingSince) > 0);
    ok(Number(state().mainWaitingSince) > 0 && typeof release === 'function', '第一个 wait 正在等待（阻塞在 sleep）');
    const h2 = startWait({ timeoutMs: 300000 });
    await h2.done;
    const busy = responses[responses.length - 1];
    ok(busy?.status === 409 && busy.body?.ok === false && busy.body?.code === 'MAIN_WAIT_BUSY', '并发第二个 wait → 409 MAIN_WAIT_BUSY', JSON.stringify(busy).slice(0, 200));
    ok(responses.length === 1, '并发期间只有互斥拒绝帧，第一个 wait 未返回');
    h1.req.emit('close');
    release?.();
    await h1.done;
    eq(Number(state().mainWaitingSince), 0, '第一个 wait 断开后清理 mainWaitingSince');
    eq(responses.length, 1, '断开不产生额外模型帧');
    sleepImpl = (ms) => clock.sleep(ms);
    const h3 = startWait({ timeoutMs: 300000 });
    await tick();
    clock.at(clock.now() + 5_000, () => appendConsoleMessage(tmp, { id: 'cm-r6-after-busy', at: clock.now(), text: 'R6 夹具：互斥释放后还能等' }));
    const r3 = await h3.response();
    ok(r3?.body?.event === 'console' && r3.body.messages?.[0]?.id === 'cm-r6-after-busy', '断开释放互斥后新 wait 正常返回 console');
  }
  sleepImpl = (ms) => clock.sleep(ms);

  // ── 3) 等待租约回退模式（lease）──────────────────────────────────────────
  {
    clock = fakeClock(Date.now());
    responses = [];
    const leaseRoutes = createSubsystemRoutes({
      readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
      readCurrentCharacter: () => ({ id: 'c1', name: '测试' }),
      currentCharacterDir: () => tmp,
      principalFor: (key, token) => principalForKey(key, token, { characterDir: tmp }),
      getCfg: () => cfg,
      log: () => {},
      now: () => clock.now(),
      sleep: (ms) => clock.sleep(ms),
      waitPollMs: 10,
      waitMode: 'lease',
    });
    const leaseWait = (overrides = {}) => {
      const req = makeReq({ key: 'subsystem:main', action: 'wait', ...overrides }, mainToken);
      const res = makeRes();
      const before = responses.length;
      const done = leaseRoutes.subsystem(req, res, waitUrl, sendJson);
      return { req, res, done, before, async response() { await done; return responses[responses.length - 1]; } };
    };
    const l1 = leaseWait();
    const r1 = await l1.response();
    ok(r1?.body?.event === 'lease' && r1.body.mode === 'lease' && String(r1.body.leaseId || '').startsWith('lease-'), 'lease 模式无事件：登记等待租约并返回 lease 回执');
    const leaseState1 = state().mainWaitLease;
    ok(leaseState1?.state === 'active' && leaseState1.id === r1.body.leaseId, 'state.mainWaitLease=active（id 对齐）');
    eq(Number(state().mainWaitingSince), 0, 'lease 回执后 mainWaitingSince=0（本轮收尾，不在 HTTP 等待）');
    eq(state().mainWaitEventDriven, false, 'lease 回执后 mainWaitEventDriven=false');
    ok(Number(state().mainWaitStats?.wakes ?? 0) === 0 || (state().mainWaitStats?.bySource?.lease ?? 0) === 0, 'lease 回执不计入 wakes');
    // 空闲推进 15 分钟：没有新帧（只有上面那一条 lease 回执）
    clock.advance(15 * 60_000);
    await realDelay(40);
    eq(responses.length, 1, 'lease 模式 15 分钟无事件：没有任何新帧/模型返回');
    eq(state().mainLeaseWake, null, '无事件时没有写入 mainLeaseWake');
    eq(state().mainWaitLease?.state, 'active', '等待租约保持 active');
    // 真实信箱事件 → 桥接探针写 mainLeaseWake（宿主 kernelPump 据此 wakeMain 同一会话）
    sendMailbox(tmp, { from: 'wechat', to: 'main', kind: 'note', text: 'R6 租约夹具：工作完成' });
    let wake = null;
    for (let i = 0; i < 50 && !wake; i += 1) {
      await realDelay(10);
      wake = state().mainLeaseWake;
    }
    ok(wake && wake.reason === 'mailbox' && /新留言/.test(String(wake.detail)) && wake.consumedAt === 0, '租约探针在真实信箱事件时写 mainLeaseWake（reason=mailbox）', JSON.stringify(wake));
    eq(state().mainWaitLease?.state, 'waking', 'mainWaitLease 进入 waking（等待宿主消费）');
    ok(Number(wake?.at) > 0 && state().mainWakeReason === 'lease', '租约唤醒带时间戳与 reason=lease');
    // 宿主唤回 → 模型处理 → 再次 wait：立即取走真实事件（不丢不重），并清掉旧租约
    const l2 = leaseWait();
    const r2 = await l2.response();
    ok(r2?.body?.event === 'mailbox' && r2.body.messages?.[0]?.text?.includes('R6 租约夹具：工作完成'), '租约唤醒后的下一次 wait 立即取走真实 mailbox 事件（不重复 lease）');
    ok(state().mainWaitLease === null && state().mainLeaseWake === null, '新 wait 清除旧租约与 mainLeaseWake（不双叫）');
    eq(Number(state().mainWaitingSince), 0, '信箱事件返回后清 mainWaitingSince');
    // console 由宿主 deliverConsole 直接唤醒：桥接租约探针不重复写 mainLeaseWake
    const l3 = leaseWait();
    const r3 = await l3.response();
    ok(r3?.body?.event === 'lease', '再次无事件 → 再登记等待租约');
    appendConsoleMessage(tmp, { id: 'cm-r6-lease-console', at: clock.now(), text: 'R6 夹具：租约期间控制台说话' });
    await realDelay(60);
    eq(state().mainLeaseWake, null, '租约探针不处理 console（由宿主 deliverConsole 唤回，避免双叫）');
    const l4 = leaseWait();
    const r4 = await l4.response();
    ok(r4?.body?.event === 'console' && r4.body.messages?.[0]?.id === 'cm-r6-lease-console', 'lease 期间到达的 console 在下一次 wait 立即返回');

    // ── 4) life.json=sleeping：不交付排队事件、不登记租约（R6 只读识别）────────
    clock = fakeClock(Date.now());
    responses = [];
    fs.writeFileSync(path.join(tmp, 'subsystems', 'life.json'), JSON.stringify({ version: 1, state: 'sleeping', since: clock.now(), sleepStartedAt: clock.now(), alarms: [] }));
    appendConsoleMessage(tmp, { id: 'cm-r6-sleep', at: clock.now(), text: 'R6 夹具：睡着时的控制台消息' });
    sendMailbox(tmp, { from: 'wechat', to: 'main', kind: 'note', text: 'R6 夹具：睡着时的工作结果' });
    patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = clock.now(); next.mainWakeReason = 'manual'; return next; });
    const sleepWait = startWait({ timeoutMs: 300000 });
    await tick();
    ok(Number(state().mainWaitingSince) > 0, 'sleeping：wait 进入并保持（不登记租约、不返回）');
    let sleepFrames = 0;
    for (let i = 0; i < 16; i += 1) { clock.advance(60_000); await tick(); if (responses.length) sleepFrames = responses.length; }
    eq(sleepFrames, 0, 'sleeping：15 分钟内心跳/控制台/信箱/owner-wake 都不返回任何帧');
    eq(state().mainWaitLease, null, 'sleeping：不登记 mainWaitLease');
    eq(fs.readFileSync(path.join(tmp, 'subsystems', 'life.json'), 'utf8').includes('"sleeping"'), true, 'wait 只读 life.json，不改写生命状态');
    sleepWait.req.emit('close');
    await sleepWait.done;
    eq(Number(state().mainWaitingSince), 0, 'sleeping 等待断开后清理 mainWaitingSince');
    // 非法的 sleeping 文件（损坏）→ 归一为 awake，不阻止真实事件交付
    fs.writeFileSync(path.join(tmp, 'subsystems', 'life.json'), '{broken json');
    patchSubsystemState(tmp, 'c1', (next) => { next.mainWakeAt = 0; next.mainWakeReason = ''; return next; });
    clock = fakeClock(Date.now());
    responses = [];
    const awakeFirst = startWait({ timeoutMs: 300000 });
    await tick();
    const firstQueued = await awakeFirst.response();
    ok(firstQueued?.body?.event === 'console' && firstQueued.body.messages?.some((m) => m.id === 'cm-r6-sleep'), '损坏的 life.json → awake（不静默睡眠）：先交付睡眠期间排队的控制台消息（不丢）');
    const awakeDrain = startWait({ timeoutMs: 300000 });
    await tick();
    const drained = await awakeDrain.response();
    ok(drained?.body?.event === 'mailbox' && drained.body.messages?.some((m) => m.text?.includes('睡着时的工作结果')), '醒来后重新交付睡眠期间排队的真实信箱事件（不丢）');
    const awakeWait = startWait({ timeoutMs: 300000 });
    await tick();
    clock.at(clock.now() + 5_000, () => appendConsoleMessage(tmp, { id: 'cm-r6-corrupt-awake', at: clock.now(), text: 'R6 夹具：坏 life 文件按 awake' }));
    const awakeRes = await awakeWait.response();
    ok(awakeRes?.body?.event === 'console' && awakeRes.body.messages?.some((m) => m.id === 'cm-r6-corrupt-awake'), '损坏的 life.json → awake（不静默睡眠），真实事件照常返回');
    try { fs.rmSync(path.join(tmp, 'subsystems', 'life.json')); } catch {}
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-main-wait-events 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-main-wait-events 通过（${passed} 项断言）`);
