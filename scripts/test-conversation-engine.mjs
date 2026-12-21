#!/usr/bin/env node
// @domain qq,mobile,config-security
/**
 * P74-S5 R12：统一聊天引擎纯状态机 + 持久化 + 运行时（假时钟，不真等）。
 * 覆盖：5 分钟静默锚点、新入站重置、短等、补发 0/1/2/超限/新消息清零/关闭/睡眠/重启不重复、
 *       active lease 唤回、定向事件、睡眠队列、幂等、损坏回退、角色目录隔离。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as E from '../src/conversation/engine.js';
import { createChatRuntime } from '../src/conversation/runtime.js';
import { loadChatStore, saveChatStore, chatStoreFile } from '../src/conversation/store.js';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed += 1; }
function eq(a, b, msg) { assert.equal(a, b, msg); passed += 1; }
const T0 = 1_000_000;
const MIN = 60_000;
const tmpRoots = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-chat-engine-'));
  tmpRoots.push(d);
  return d;
}
function makeClock(start = T0) {
  let t = start; let seq = 0; const timers = new Map();
  return {
    now: () => t,
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: t + Math.max(0, Number(ms) || 0), fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    pending: () => timers.size,
    async advance(ms) {
      const end = t + ms;
      for (let guard = 0; guard < 10000; guard += 1) {
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next.at)) next = { id, ...x };
        if (!next) break;
        timers.delete(next.id);
        t = Math.max(t, next.at);
        next.fn();
        await Promise.resolve(); await Promise.resolve(); await new Promise((r) => setImmediate(r));
      }
      t = end;
      await new Promise((r) => setImmediate(r));
    },
  };
}
const flush = () => new Promise((r) => setImmediate(r));

// ── 1. 纯状态机 ──────────────────────────────────────────────────────────────
{
  let s = E.createState({ key: 'private:10001', channel: 'qq', now: T0 });
  eq(s.status, 'idle', '初始 idle');
  let r = E.onInbound(s, { at: T0, eventId: 'm1', summary: 'hi' });
  s = r.state;
  eq(s.status, 'active', '入站 → active');
  eq(E.silenceAnchor(s), T0, '静默锚点=最后入站');
  eq(E.silenceDeadlineAt(s) - T0, 300000, '默认 5 分钟');
  eq(s.queue.length, 1, '入站入队');

  // 幂等：同 eventId 不改变
  const before = JSON.stringify(s);
  const dup = E.onInbound(s, { at: T0 + 1000, eventId: 'm1' });
  eq(dup.duplicate, true, '同 eventId 幂等');
  eq(JSON.stringify(dup.state), before, '重复入站不推进状态');

  // 模型自己发送/活跃不重置静默钟
  const leased = E.armLease(s, { at: T0 + 10 * MIN, leaseMs: E.DEFAULT_LEASE_MS });
  eq(leased.leaseUntil, 0, '超过静默窗不再给 lease');
  const leased2 = E.armLease(s, { at: T0 + 1000 });
  eq(leased2.leaseUntil, T0 + 300000, 'lease 不越过静默到期');

  // 角色选更短的等：timeout 60s
  let w = E.beginWait(s, { at: T0 + 1000, timeoutMs: 60000 });
  eq(w.waitMs, 60000, '短等 60s');
  eq(w.silenceDeadlineAt, T0 + 300000, '短等不移动静默到期');
  eq(w.state.queue.length, 0, '开始等待清掉已交付过的旧队列');
  // 再等：被剩余静默预算夹住
  let w2 = E.beginWait(w.state, { at: T0 + 61000, timeoutMs: 600000 });
  eq(w2.waitMs, 300000 - 61000, '等待被剩余静默预算截断');

  // 新入站重置静默与补发
  let sched = E.scheduleFollowUp(w2.state, { at: T0 + 1000 + 62000, afterMs: 10000 });
  ok(sched.ok, '窗口内可排补发');
  ok(sched.dueAt === T0 + 1000 + 62000 + 10000, '补发 dueAt');
  let in2 = E.onInbound(E.armLease(sched.state, { at: T0 + 70000 }).state, { at: T0 + 80000, eventId: 'm2' });
  eq(in2.state.pendingFollowUp, null, '新入站撤销待到期补发');
  eq(in2.state.followUpsSinceInbound, 0, '新入站清零补发计数');
  eq(E.silenceDeadlineAt(in2.state), T0 + 380000, '新入站重置静默');
  ok(in2.state.activeLeaseUntil <= E.silenceDeadlineAt(in2.state), '新入站后旧 lease 不超过新的静默到期');

  // 补发：晚于/等于静默到期拒绝；非法时长拒绝
  const tooLate = E.scheduleFollowUp(in2.state, { at: T0 + 80000, afterMs: 300000 });
  eq(tooLate.ok, false, '等于静默到期的补发被拒');
  eq(tooLate.code, 'FOLLOW_UP_AFTER_SILENCE', '补发晚于静默的 code');
  const bad = E.scheduleFollowUp(in2.state, { at: T0 + 80000, afterMs: 0 });
  eq(bad.code, 'FOLLOW_UP_INVALID', '非法补发时长');

  // 补发到期 1、2，第 3 次拒绝
  let s2 = in2.state;
  let f1 = E.scheduleFollowUp(s2, { at: T0 + 80000, afterMs: 10000 });
  ok(f1.ok, '第 1 次补发可排');
  eq(f1.remaining, 2, '剩余 2 次');
  let ev1 = E.evaluate(f1.state, T0 + 89999);
  eq(ev1.events.length, 0, '未到点不触发');
  let ev2 = E.evaluate(f1.state, T0 + 90000);
  eq(ev2.events.length, 1, '到点触发 1 次');
  eq(ev2.events[0].type, 'follow_up_due', '事件类型 follow_up_due');
  eq(ev2.state.followUpsSinceInbound, 1, '补发计数 1');
  eq(ev2.state.status, 'followup_due', '状态 followup_due');
  ok(ev2.state.queue.some((e) => e.kind === 'follow_up_due' && /内容由你定/.test(e.summary)), '提醒文案只说由她决定，不生成内容');
  // 幂等：同一拍再 evaluate 不重复
  let ev2b = E.evaluate(ev2.state, T0 + 90000);
  eq(ev2b.events.length, 0, '补发到期只消费一次');
  let f2 = E.scheduleFollowUp(ev2.state, { at: T0 + 90000, afterMs: 10000 });
  ok(f2.ok, '第 2 次补发可排');
  let ev3 = E.evaluate(f2.state, T0 + 100000);
  eq(ev3.state.followUpsSinceInbound, 2, '补发计数 2');
  eq(ev3.events[0].count, 2, '第 2 次');
  let f3 = E.scheduleFollowUp(ev3.state, { at: T0 + 100000, afterMs: 10000 });
  eq(f3.ok, false, '第 3 次拒绝');
  eq(f3.code, 'FOLLOW_UP_LIMIT', '超限 code');
  eq(f3.max, 2, '上限 2');
  // 新消息清零 → 又能排
  let in3 = E.onInbound(ev3.state, { at: T0 + 120000, eventId: 'm3' });
  eq(in3.state.followUpsSinceInbound, 0, '新消息清零补发计数（2 次后）');
  ok(E.scheduleFollowUp(in3.state, { at: T0 + 120000, afterMs: 10000 }).ok, '清零后可再排');

  // 静默到期：closed，无补发、无队列；不产生模型事件
  let s3 = E.onInbound(E.createState({ key: 'group:9', now: T0 }), { at: T0, eventId: 'g1' }).state;
  const sd = E.silenceDeadlineAt(s3);
  let early = E.evaluate(s3, sd - 1);
  eq(early.events.length, 0, '静默未到期');
  let closed = E.evaluate(s3, sd);
  eq(closed.state.status, 'closed', '静默到期 → closed');
  eq(closed.state.closedReason, 'silence', 'closedReason=silence');
  eq(closed.events.length, 1, '仅一个 silence_expired 逻辑事件');
  eq(closed.events[0].type, 'silence_expired', 'silence_expired 不投模型');
  eq(closed.state.queue.length, 0, '静默结束清队列');
  eq(E.evaluate(closed.state, sd + 999999).events.length, 0, 'closed 不再产生事件');
  // closed 后 beginWait → terminal closed 不重开
  let cw = E.beginWait(closed.state, { at: sd + 1000 });
  eq(cw.terminal, true, 'closed 后 wait terminal');
  eq(cw.code, 'CONVERSATION_CLOSED', 'closed 后 wait code');
  // 新入站重开
  let re = E.onInbound(closed.state, { at: sd + 5000, eventId: 'g2' });
  eq(re.state.status, 'active', '新入站重开');
  eq(re.roundStarted, true, 'roundStarted');
  eq(E.silenceDeadlineAt(re.state), sd + 5000 + 300000, '重开从新入站起算');

  // 定向事件：closed 重开（锚点=事件时间），不重置补发计数
  let ds = E.onInbound(E.createState({ key: 'private:1', now: T0 }), { at: T0, eventId: 'd0' }).state;
  ds = E.scheduleFollowUp(ds, { at: T0 + 1000, afterMs: 1000 }).state;
  ds = { ...ds, followUpsSinceInbound: 1 };
  // 进行中的会话收到定向事件：不重开、保留补发提醒与补发计数
  const dirMid = E.onDirected(ds, { at: T0 + 5000, eventId: 'e0', source: 'main', kind: 'job-result', summary: '工作结果' });
  eq(dirMid.reopened, false, '进行中的会话定向事件不重开');
  ok(dirMid.state.pendingFollowUp !== null, '定向事件不撤销补发提醒');
  eq(dirMid.state.followUpsSinceInbound, 1, '定向事件不清零入站补发计数');
  // closed 会话收到定向事件：重开，锚点=事件时间
  const dsClosed = E.onClose(ds, { at: T0 + 50000, reason: 'silence' }).state;
  let dir = E.onDirected(dsClosed, { at: T0 + 50 * MIN, eventId: 'e1', source: 'main', kind: 'job-result', summary: '工作结果' });
  eq(dir.reopened, true, '定向事件重开 closed');
  eq(dir.state.status, 'active', '定向事件后 active');
  eq(E.silenceDeadlineAt(dir.state), T0 + 50 * MIN + 300000, '定向事件重开锚点=事件时间');
  const dirDup = E.onDirected(dir.state, { at: T0 + 50 * MIN + 1, eventId: 'e1' });
  eq(dirDup.duplicate, true, '定向事件按 eventId 幂等');
  eq(dirDup.state.queue.length, dir.state.queue.length, '重复定向不重复入队');

  // 关闭/睡眠撤销补发
  let p = E.scheduleFollowUp(E.onInbound(E.createState({ key: 'k', now: T0 }), { at: T0, eventId: 'p0' }).state, { at: T0, afterMs: 5000 }).state;
  const cl = E.onClose(p, { at: T0 + 1000, reason: 'model-close' });
  eq(cl.state.status, 'closed', 'close → closed');
  eq(cl.state.pendingFollowUp, null, 'close 撤销补发');
  eq(cl.state.closedReason, 'model-close', 'closedReason');
  const sl = E.onSleep(p, { at: T0 + 1000 });
  eq(sl.state.pendingFollowUp, null, '睡眠撤销补发');
  eq(sl.state.status, 'active', '睡眠不关本轮');
  ok(sl.state.queue.length >= 1, '睡眠保留队列');

  // normalize 损坏安全回退
  const junk = E.normalizeState({ key: 'x', status: 'weird', queue: 'no', seenEventIds: 5, pendingFollowUp: { dueAt: 'abc' }, followUpsSinceInbound: -3 }, { key: 'x' });
  eq(junk.status, 'idle', '坏 status 回退 idle');
  eq(junk.queue.length, 0, '坏 queue 回退空');
  eq(junk.pendingFollowUp, null, '坏补发回退 null');
  eq(E.normalizeState(null).status, 'idle', 'null 回退 idle');
}

// ── 2. 存储：原子写 / 损坏回退 / 角色目录隔离 ─────────────────────────────────
{
  const dirA = tmpDir(); const dirB = tmpDir();
  const sa = E.createState({ key: 'private:1', channel: 'qq', now: T0 });
  ok(saveChatStore(dirA, { conversations: { 'private:1': E.onInbound(sa, { at: T0, eventId: 'a' }).state } }, { now: () => T0 }), 'save 成功');
  ok(fs.existsSync(chatStoreFile(dirA)), '文件落盘');
  const la = loadChatStore(dirA);
  ok(!la.recovered && la.data.conversations['private:1'].status === 'active', 'load 读回');
  eq(loadChatStore(dirB).missing, true, '别的角色目录没有串数据');
  // 损坏
  fs.writeFileSync(chatStoreFile(dirA), '{not-json', 'utf8');
  const bad = loadChatStore(dirA, { now: () => T0 });
  eq(bad.recovered, true, '损坏回退');
  eq(Object.keys(bad.data.conversations).length, 0, '损坏后空状态');
  ok(bad.backup && fs.existsSync(bad.backup), '坏文件改名留证');
  ok(fs.existsSync(chatStoreFile(dirA)) === false, '坏文件不留在原路径被当正常状态');
}

// ── 2b. P75-R6 / D5-BP74-05：超 500 条截断可观测（元数据 + 告警），未超限行为不变 ─────────
{
  const dirBig = tmpDir();
  const convs = {};
  for (let i = 1; i <= 520; i += 1) convs[`private:${i}`] = E.createState({ key: `private:${i}`, channel: 'qq', now: T0 + i });
  fs.mkdirSync(dirBig, { recursive: true });
  fs.writeFileSync(chatStoreFile(dirBig), JSON.stringify({ version: 1, updatedAt: T0, conversations: convs }), 'utf8');
  const logs = [];
  const big = loadChatStore(dirBig, { log: (line) => logs.push(String(line)) });
  eq(big.truncated, 20, '>500：truncated 元数据给出丢弃条数 20');
  eq(big.limit, 500, '>500：limit 元数据为 500');
  eq(Object.keys(big.data.conversations).length, 500, '>500：仍保留 500 条');
  ok(!big.recovered && !big.missing, '>500：截断不算损坏/缺失');
  ok(logs.some((line) => line.includes('会话数超过上限 500') && line.includes('已截断丢弃 20 条')), '>500：经 log 输出可观测告警');
  ok(Boolean(big.data.conversations['private:1']) && !big.data.conversations['private:501'] && !big.data.conversations['private:520'], '>500：保留先出现的 500 条，超限尾部不进入内存状态');

  // 非法条目不计入 500 上限，也不计入 truncated
  const dirMixed = tmpDir();
  const mixed = {};
  for (let i = 1; i <= 502; i += 1) mixed[`private:${i}`] = E.createState({ key: `private:${i}`, channel: 'qq', now: T0 });
  mixed[''] = E.createState({ key: 'x', channel: 'qq', now: T0 });
  mixed['private:null'] = null;
  mixed['private:str'] = 'bad';
  fs.mkdirSync(dirMixed, { recursive: true });
  fs.writeFileSync(chatStoreFile(dirMixed), JSON.stringify({ version: 1, updatedAt: T0, conversations: mixed }), 'utf8');
  const mixedLogs = [];
  const mixedRes = loadChatStore(dirMixed, { log: (line) => mixedLogs.push(String(line)) });
  eq(mixedRes.truncated, 2, '非法条目跳过，不占 500 名额（截断只计有效会话 502-500）');
  eq(Object.keys(mixedRes.data.conversations).length, 500, '有效会话保留 500 条');
  ok(mixedLogs.length === 1 && mixedLogs[0].includes('已截断丢弃 2 条'), '混合夹具只报真实截断数 2');

  // 未超限：数据与旧行为一致，元数据为 0/500 且无告警
  const dirSmall = tmpDir();
  const small = {};
  for (let i = 1; i <= 3; i += 1) small[`private:${i}`] = E.createState({ key: `private:${i}`, channel: 'qq', now: T0 + i });
  fs.mkdirSync(dirSmall, { recursive: true });
  fs.writeFileSync(chatStoreFile(dirSmall), JSON.stringify({ version: 1, updatedAt: T0, conversations: small }), 'utf8');
  const smallLogs = [];
  const okSmall = loadChatStore(dirSmall, { log: (line) => smallLogs.push(String(line)) });
  eq(okSmall.truncated, 0, '<500：truncated=0');
  eq(okSmall.limit, 500, '<500：limit=500 可见');
  eq(Object.keys(okSmall.data.conversations).length, 3, '<500：全部读回');
  eq(smallLogs.length, 0, '<500：不产生截断告警');
  eq(loadChatStore(tmpDir()).truncated, 0, '不存在文件：truncated=0');
  const corruptFile = chatStoreFile(dirSmall); // 损坏回退路径同样带元数据
  fs.writeFileSync(corruptFile, '{bad', 'utf8');
  eq(loadChatStore(dirSmall, { now: () => T0 }).truncated, 0, '损坏回退：truncated=0');
}

// ── 3. 运行时：假时钟等待 / 新入站 / 补发 / lease 唤回 / 唤醒回调 ───────────────────
{
  const dir = tmpDir(); const clock = makeClock();
  const wakeCalls = [];
  const rt = createChatRuntime({
    storeDir: dir, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    wake: async (arg) => { wakeCalls.push(arg); return { ok: true }; },
    log: () => {},
  });
  rt.start();
  // 新入站（入队）→ active
  rt.inbound('private:1', { at: T0, eventId: 'i1', summary: 'hi' });
  eq(rt.status('private:1').status, 'active', 'inbound 后 active');
  // 等待：先开始等（清掉旧队列），3 分钟后无新消息……先设短等 60s
  let p = rt.beginWait('private:1', { timeoutMs: 60000 });
  await clock.advance(59999);
  let settled = false; p.then(() => { settled = true; });
  await flush();
  eq(settled, false, '未到 60s 不返回');
  await clock.advance(1);
  let r = await p;
  eq(r.timedOut, true, '短等到点返回（非 terminal）');
  eq(r.reason, 'wait-timeout', 'wait-timeout');
  eq(r.terminal, false, '短等不是静默结束');
  ok(r.remainingSilenceMs > 0, '提示剩余静默');
  ok(rt.status('private:1').activeLeaseUntil === T0 + 300000, '工具返回后 arm lease 到静默到期');

  // 继续等，2 分钟后新入站 → 立即返回事件
  p = rt.beginWait('private:1', { timeoutMs: 300000 });
  await clock.advance(2 * MIN);
  rt.inbound('private:1', { at: clock.now(), eventId: 'i2', summary: 'again' });
  await flush();
  r = await p;
  eq(r.terminal, false, '新入站返回继续同一回合');
  ok(r.events.some((e) => e.kind === 'inbound'), '事件含 inbound');
  eq(rt.status('private:1').followUpsSinceInbound, 0, '新入站清零补发');
  ok(Math.abs(rt.status('private:1').lastInboundAt - (T0 + 3 * MIN)) < 5, 'lastInboundAt 更新');
  // 同一事件不会再投一次
  const wakeBefore = wakeCalls.length;
  await clock.advance(1000); await flush();
  eq(wakeCalls.length, wakeBefore, '无新事件不空唤醒');

  // 补发 1/2：短等到期后（模型没结束本轮？）——用 setFollowUp + lease
  const fu1 = rt.setFollowUp('private:1', 30000, { at: clock.now() });
  ok(fu1.ok, '补发 1 安排');
  const beforeFuWake = wakeCalls.length;
  await clock.advance(30000 - 1);
  eq(wakeCalls.length, beforeFuWake, '补发未到点不唤醒');
  await clock.advance(1); await flush();
  eq(wakeCalls.length, beforeFuWake + 1, '补发到期唤回一次（提醒她决定）');
  eq(wakeCalls[beforeFuWake].events[0].kind, 'follow_up_due', '事件是 follow_up_due 而非自动发送');
  eq(rt.status('private:1').followUpsSinceInbound, 1, '补发计数 1');
  await clock.advance(1000); await flush();
  eq(wakeCalls.length, beforeFuWake + 1, '同一补发不重复唤回');
  // 模型再次等待并再排一次；新入站会清零并撤销
  p = rt.beginWait('private:1', { timeoutMs: 300000 });
  const fu2 = rt.setFollowUp('private:1', 5000, { at: clock.now() });
  ok(fu2.ok, '补发 2 安排（等待中）');
  await clock.advance(5000); await flush();
  r = await p;
  eq(r.followUpDue, true, '等待中补发到期直接返回');
  eq(rt.status('private:1').followUpsSinceInbound, 2, '补发计数 2');
  // 第 3 次拒绝（等待中）
  p = rt.beginWait('private:1', { timeoutMs: 300000 });
  const fu3 = rt.setFollowUp('private:1', 5000, { at: clock.now() });
  eq(fu3.ok, false, '第 3 次补发拒绝');
  eq(fu3.code, 'FOLLOW_UP_LIMIT', '拒绝 code');
  // 新入站清零 → 补发又能排
  rt.inbound('private:1', { at: clock.now(), eventId: 'i3', summary: 'new' });
  await flush();
  r = await p;
  eq(r.terminal, false, '新入站解除等待');
  eq(rt.status('private:1').followUpsSinceInbound, 0, '新入站清零（运行时）');
  const fu4 = rt.setFollowUp('private:1', 10000, { at: clock.now() });
  ok(fu4.ok, '清零后补发可再排');
  // 睡眠：撤销补发、队列保留、不唤醒；醒后恢复
  const w0 = wakeCalls.length;
  rt.close('private:1', { reason: 'test-close' });
  await flush();

  // 新会话：睡眠中入站只排队
  const sleepFlag = { value: false };
  const dir2 = tmpDir(); const clock2 = makeClock();
  const wakes2 = [];
  const rt2 = createChatRuntime({
    storeDir: dir2, now: clock2.now, setTimer: clock2.setTimer, clearTimer: clock2.clearTimer,
    isSleeping: () => sleepFlag.value,
    wake: async (arg) => { wakes2.push(arg); return sleepFlag.value ? { ok: false, skipped: 'sleep', deferred: true } : { ok: true }; },
  });
  rt2.start();
  rt2.inbound('wechat:wxid_a:private:u1', { at: T0, eventId: 'w1', summary: '早安' });
  let pw = rt2.beginWait('wechat:wxid_a:private:u1', { timeoutMs: 300000 });
  await clock2.advance(1000);
  sleepFlag.value = true;
  // 补发到期前睡眠 → 撤销
  skip: {
    rt2.setFollowUp('wechat:wxid_a:private:u1', 5000, { at: clock2.now() });
    rt2.tick(); // 同步睡眠：撤销补发与 lease
    eq(rt2.status('wechat:wxid_a:private:u1').pendingFollowUpDueAt, null, '睡眠撤销待到期补发');
    let done = false; pw.then(() => { done = true; });
    await clock2.advance(30000); await flush();
    eq(done, false, '睡眠期间等待不返回事件');
    eq(wakes2.length, 0, '睡眠期间不调 wake');
    rt2.inbound('wechat:wxid_a:private:u1', { at: clock2.now(), eventId: 'w2', summary: '睡中消息' });
    await flush();
    eq(wakes2.length, 0, '睡眠中新入站也不调 wake');
    ok(rt2.status('wechat:wxid_a:private:u1').status !== 'closed', '睡眠中不关本轮');
    // 醒来：队列投递给仍在等待的同一会话
    sleepFlag.value = false;
    rt2.tick();
    await flush();
    const rw = await pw;
    eq(rw.terminal, false, '醒后投递排队的入站');
    ok(rw.events.some((e) => e.kind === 'inbound'), '醒后事件包含睡眠期间入站');
    eq(wakes2.length, 0, '醒后直接交给等待者，不额外 wake');
    break skip;
  }

  // active lease + 定向事件唤回（无等待者）
  const dir3 = tmpDir(); const clock3 = makeClock();
  const wakes3 = [];
  const rt3 = createChatRuntime({ storeDir: dir3, now: clock3.now, setTimer: clock3.setTimer, clearTimer: clock3.clearTimer, wake: async (arg) => { wakes3.push(arg); return { ok: true }; } });
  rt3.start();
  rt3.inbound('private:2', { at: T0, eventId: 'x1' });
  let p3 = rt3.beginWait('private:2', { timeoutMs: 600000 });
  await clock3.advance(1000);
  rt3.inbound('private:2', { at: clock3.now(), eventId: 'x2' });
  await flush();
  await p3;
  eq(wakes3.length, 0, '等待内入站直接返回，不额外 wake');
  // lease 内在等待之外的新入站 → 引擎唤回同一会话一次
  await clock3.advance(30000);
  rt3.inbound('private:2', { at: clock3.now(), eventId: 'x3' });
  await flush(); await flush();
  eq(wakes3.length, 1, 'lease 内新入站唤回同一会话一次');
  eq(rt3.status('private:2').queued, 0, '已投递事件出队');
  // 定向事件到另一无 lease 会话 → 唤回 + 重开
  rt3.directed('group:77', { at: clock3.now(), eventId: 'd1', source: 'main', kind: 'job-result', summary: '工作结果' });
  await flush(); await flush();
  eq(wakes3.length, 2, '定向事件唤回一次');
  eq(wakes3[1].events[0].kind, 'job-result', '定向事件内容');
  eq(rt3.status('group:77').status, 'active', '定向事件重开 active');
  // 重复 eventId 不再唤醒
  rt3.directed('group:77', { at: clock3.now() + 1, eventId: 'd1', source: 'main', summary: 'dup' });
  await flush(); await flush();
  eq(wakes3.length, 2, '重复定向事件不重复唤醒');
  // 静默到期：无等待者时不调模型
  const countBefore = wakes3.length;
  await clock3.advance(6 * MIN); await flush();
  eq(rt3.status('group:77').status, 'closed', '5 分钟无消息静默结束');
  eq(wakes3.length, countBefore, '静默到期不调模型/不 wake');
  eq(rt3.getStats().terminals >= 1, true, '记录静默结束次数');
  rt3.close('private:2', { reason: 'test-close' });
  rt3.stop();

  // 唤醒失败 → 队列保留并稍后重试（不丢）
  const dir4 = tmpDir(); const clock4 = makeClock(); let attempts = 0;
  const rt4 = createChatRuntime({
    storeDir: dir4, now: clock4.now, setTimer: clock4.setTimer, clearTimer: clock4.clearTimer,
    wake: async () => { attempts += 1; return attempts === 1 ? { ok: false, error: 'dsh-down' } : { ok: true }; },
  });
  rt4.start();
  rt4.directed('private:3', { at: T0, eventId: 'z1', summary: '结果' });
  await flush(); await flush();
  eq(attempts, 1, '第一次 wake 失败');
  eq(rt4.status('private:3').queued, 1, '失败保留队列');
  await clock4.advance(6000); await flush();
  eq(attempts, 2, '稍后重试 wake');
  eq(rt4.status('private:3').queued, 0, '重试成功出队');
  rt4.stop();

  // 重启：补发不重复不漏
  const dir5 = tmpDir(); const clock5 = makeClock();
  const wake5 = [];
  let rt5 = createChatRuntime({ storeDir: dir5, now: clock5.now, setTimer: clock5.setTimer, clearTimer: clock5.clearTimer, wake: async (a) => { wake5.push(a); return { ok: true }; } });
  rt5.start();
  rt5.inbound('private:5', { at: T0, eventId: 'r1' });
  const pr = rt5.beginWait('private:5', { timeoutMs: 60000 });
  await clock5.advance(60000);
  await pr;
  ok(rt5.setFollowUp('private:5', 20000, { at: clock5.now() }).ok, '重启前安排补发');
  rt5.stop();
  // 进程重启（停在前一次到期之前）：新实例加载同一目录
  await clock5.advance(15000);
  rt5 = createChatRuntime({ storeDir: dir5, now: clock5.now, setTimer: clock5.setTimer, clearTimer: clock5.clearTimer, wake: async (a) => { wake5.push(a); return { ok: true }; } });
  rt5.start();
  await flush(); await flush();
  eq(wake5.length, 0, '重启后未到点不触发');
  await clock5.advance(5000); await flush(); await flush();
  eq(wake5.length, 1, '重启后到点触发一次');
  eq(wake5[0].events[0].kind, 'follow_up_due', '重启后事件 follow_up_due');
  await clock5.advance(5000); await flush();
  eq(wake5.length, 1, '重启后不重复触发');
  rt5.stop();
  // 再次重启：已消费的补发不会再触发
  const rt6 = createChatRuntime({ storeDir: dir5, now: clock5.now, setTimer: clock5.setTimer, clearTimer: clock5.clearTimer, wake: async (a) => { wake5.push(a); return { ok: true }; } });
  rt6.start(); await clock5.advance(30000); await flush();
  eq(wake5.length, 1, '消费后重启不重复');
  eq(rt6.status('private:5').followUpsSinceInbound, 1, '补发计数持久化');
  rt6.stop();
}

// ── 4. 角色隔离（两个目录同 key 互不影响） ────────────────────────────────────
{
  const a = tmpDir(); const b = tmpDir(); const clk = makeClock();
  const mk = (dir) => createChatRuntime({ storeDir: dir, now: clk.now, setTimer: clk.setTimer, clearTimer: clk.clearTimer });
  const ra = mk(a); const rb = mk(b); ra.start(); rb.start();
  ra.inbound('private:9', { at: T0, eventId: 'iso1' });
  eq(ra.status('private:9').status, 'active', '角色 A 有会话');
  eq(rb.status('private:9'), null, '角色 B 看不到 A 的会话');
  rb.inbound('private:9', { at: T0 + 1000, eventId: 'iso2' });
  eq(ra.status('private:9').lastInboundAt, T0, 'A 的锚点不被 B 改动');
  ra.stop(); rb.stop();
}

// 清理临时目录（仅 genzai-chat-engine-* 前缀）
for (const d of tmpRoots) {
  try { if (path.basename(d).startsWith('genzai-chat-engine-')) fs.rmSync(d, { recursive: true, force: true }); } catch {}
}

console.log(`✓ test-conversation-engine (${passed} assertions)`);
