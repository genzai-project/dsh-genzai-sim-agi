#!/usr/bin/env node
// @domain qq
/**
 * P74-S5 R13：QQ 接入统一聊天引擎（真实路由 + 真实 runtime + 假社交状态；不连 QQ、不真发）。
 * 覆盖：主人私聊/普通人私聊/群统一 5 分钟静默 terminal、新消息重置、短等、补发 1/2/超限/新消息清零、
 *       定向事件到达且幂等、补发到期经 runtime.wake 唤回一次、旧 consecutive-wait-limit/shouldSleep/nextStep 被移除。
 */
import assert from 'node:assert/strict';
import { createSocialV2WaitRoutes } from '../src/bridge/routes/social-v2-wait.js';
import { createChatRuntime } from '../src/conversation/runtime.js';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed += 1; }
function eq(a, b, msg) { assert.equal(a, b, msg); passed += 1; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MIN = 60_000;

function make(initial = {}) {
  const st = {
    unread: [], recentMessages: [], lastUnreadSeq: 0, lastIncomingAt: 0, pendingWakeTimer: null,
    preSleepWaitSatisfiedAt: 0, preSleepWaitObservedAt: 0, preSleepWaitAccumMs: 0, ...initial,
  };
  const state = {
    responses: [], st, wakes: [],
    socialV2: { paused: false, conversations: new Map() },
    cfg: { socialV2: { wait: { defaultMs: 300000, minMs: 100, maxMs: 300000, minQuietAfterNewMs: 0, maxBatchMessages: 20, maxBatchChars: 4000 }, wake: { preSleepWaitMs: 300000 } } },
    currentMode: 'reserved2', waitStreaks: new Map(), activeWaits: new Map(), sessions: {}, turnStarts: new Map(), readThrough: 0,
  };
  state.runtime = createChatRuntime({ storeDir: '', wake: async (arg) => { state.wakes.push(arg); return { ok: true }; } });
  state.routes = createSocialV2WaitRoutes({
    getCfg: () => state.cfg, getCurrentMode: () => state.currentMode, readBody: async (req) => req.body ?? {},
    agentTokenOk: () => true, v2SessionAllowed: () => true, v2ToolEnabled: () => true,
    getSocialV2: () => state.socialV2, getState: () => ({ sessions: state.sessions }), getSocialV2State: () => state.st,
    canonicalV2Key: (key) => key, readThroughSeqV2: () => state.readThrough, suggestQuietMsV2: () => 0,
    cancelReplyCheckV2: () => {}, saveSocialV2State: () => {}, preSleepWaitBlockedV2: () => false,
    v2TurnStartAt: state.turnStarts, sleep, selectWaitBatch: (pending) => ({ selected: pending, folded: [] }),
    isDirectedAtAi: () => false, acknowledgeMessagesV2: () => {},
    noteModelMessagesV2: (s, msgs) => { if (msgs.length) state.readThrough = Math.max(state.readThrough, msgs[msgs.length - 1].seq || 0); return state.readThrough; },
    unreadNoticeV2: () => null, stickerMatchFor: () => null, looksLikeUnfinished: () => false,
    waitStreaks: state.waitStreaks, activeWaits: state.activeWaits, WAIT_STREAK_RESET_MS: 600000, WAIT_STREAK_LIMIT: 2, ACTIVE_WAIT_LEASE_MS: 900000,
    chatRuntime: state.runtime,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  state.last = () => state.responses[state.responses.length - 1];
  state.call = async (body) => {
    const n = state.responses.length;
    await state.routes.wait({ body, headers: { 'x-agent-token': 't' }, on: () => {} }, { on: () => {} }, { searchParams: new URLSearchParams() }, sendJson);
    assert.equal(state.responses.length, n + 1, 'wait 必须恰好响应一次');
    return state.last();
  };
  state.append = (seq, text = 'x') => {
    state.st.unread.push({ seq, text, plain: text, isSelf: false, time: Date.now() });
    state.st.lastUnreadSeq = seq;
    state.st.lastIncomingAt = Date.now();
  };
  for (const key of ['private:10001', 'private:20002', 'group:123']) state.socialV2.conversations.set(key, st);
  return state;
}

// ── A. 主人私聊 / 普通人私聊 / 群：统一连续 5 分钟静默 → terminal，不催收尾 ──────────────────
for (const key of ['private:10001', 'private:20002', 'group:123']) {
  const m = make({ lastIncomingAt: Date.now() - 5 * MIN - 200 });
  const r = await m.call({ key });
  eq(r.status, 200, `${key}: 200`);
  eq(r.body.terminal, true, `${key}: 5 分钟无新消息 → terminal`);
  eq(r.body.reason, 'silence-expired', `${key}: silence-expired`);
  eq(r.body.arrived, false, `${key}: 没有新消息`);
  eq(r.body.newMessages.length, 0, `${key}: 不伪造新消息`);
  eq(r.body.shouldSleep, undefined, `${key}: 不再 shouldSleep`);
  eq(r.body.nextStep, undefined, `${key}: 不再 nextStep`);
  eq(r.body.stopped, true, `${key}: stopped`);
  ok(/不要发消息/.test(r.body.message), `${key}: 明确要求不要发消息/结束本轮`);
  eq(m.runtime.status(key).status, 'closed', `${key}: 引擎 closed`);
  eq(m.wakes.length, 0, `${key}: 静默到期不调 wake`);
  // closed 之后再 wait → terminal closed，不重新开始
  const again = await m.call({ key });
  eq(again.body.terminal, true, `${key}: closed 后再 wait 仍 terminal`);
  eq(again.body.code, 'CONVERSATION_CLOSED', `${key}: CONVERSATION_CLOSED`);
}

// ── B. 新消息重置静默：原本只剩 10 秒，来新消息后返回并重置为 5 分钟 ─────────────────────────
{
  const m = make({ lastIncomingAt: Date.now() - 4 * MIN - 50_000 });
  const key = 'private:10001';
  const pending = m.call({ key, timeoutMs: 5000, quietMs: 50 });
  await sleep(300);
  m.append(1, '我还在');
  const r = await pending;
  eq(r.body.arrived, true, '新消息到达 → arrived');
  ok(r.body.terminal !== true, '不是静默结束');
  eq(r.body.newMessages.length, 1, '交付新消息');
  const s = m.runtime.status(key);
  ok(Math.abs(s.lastInboundAt - Date.now()) < 2000, '锚点更新为新入站时间');
  ok(s.silenceDeadlineAt - Date.now() > 4 * MIN, '静默重置为约 5 分钟');
  ok(s.activeLeaseUntil && s.activeLeaseUntil <= s.silenceDeadlineAt, '返回后 arm lease（不超过静默到期）');
  eq(m.runtime.getStats().terminals, 0, '未误判静默结束');
}

// ── C. 短等（角色自选更短）：到点返回 timedOut 非 terminal，不催收尾 ───────────────────────────
{
  const m = make({ lastIncomingAt: Date.now() });
  const t0 = Date.now();
  const r = await m.call({ key: 'group:123', timeoutMs: 150, quietMs: 0 });
  ok(Date.now() - t0 >= 140, '确实等了约 150ms');
  eq(r.status, 200);
  eq(r.body.terminal, false, '短等不是静默结束');
  eq(r.body.timedOut, true, 'timedOut');
  eq(r.body.shouldSleep, undefined, '不催收尾');
  ok(r.body.remainingSilenceMs > 4 * MIN, '告知剩余静默预算');
  eq(m.runtime.status('group:123').status, 'active', '短等返回后回到 active（不是 closed）');
  // 超长 timeout 被静默预算夹住（不在测试里真等 5 分钟：等 300ms 后投一条新消息验证仍在正常等待）
  const pendingLong = m.call({ key: 'group:123', timeoutMs: 10_000_000, quietMs: 0 });
  await sleep(300);
  m.append(1, '超长等待中的新消息');
  const r2 = await pendingLong;
  eq(r2.body.arrived, true, '超长 timeout 被夹到静默预算内、仍会被新消息叫醒');
  eq(r2.body.newMessages.length, 1, '交付新消息');
  ok(r2.body.remainingSilenceMs > 4 * MIN, '静默被新消息重置');
}

// ── D. 补发：等待中到期返回提醒（1、2 次），第 3 次拒绝；新消息清零；提醒不自动发送 ─────────────
{
  const m = make({ lastIncomingAt: Date.now() });
  const key = 'private:20002';
  // 第 1 次：等待 5 秒、1 秒后提醒
  const p1 = m.call({ key, timeoutMs: 5000, followUpAfterMs: 1000, quietMs: 0 });
  const r1 = await p1;
  eq(r1.status, 200, '补发等待成功返回');
  eq(r1.body.followUpDue, true, '等待中补发到期 → followUpDue');
  eq(r1.body.terminal, false, '补发提醒不是结束');
  eq(r1.body.arrived, false, '没有新消息');
  eq(r1.body.followUp.count, 1, '第 1 次');
  eq(r1.body.followUp.max, 2, '上限 2');
  ok(/由你决定/.test(r1.body.message) && /不会自动生成或发送/.test(r1.body.message), '明确由她决定、不自动发送');
  eq(r1.body.engineEvents[0].kind, 'follow_up_due', 'engineEvents 带 follow_up_due');
  eq(m.runtime.status(key).followUpsSinceInbound, 1, '引擎计数 1');
  eq(m.runtime.peekEvents(key).length, 0, '已交付的事件出队（不会二次唤醒）');
  eq(m.wakes.length, 0, '等待中直接返回，不额外 wake');
  // 第 2 次
  const r2 = await m.call({ key, timeoutMs: 5000, followUpAfterMs: 1000, quietMs: 0 });
  eq(r2.body.followUpDue, true, '第 2 次补发到期');
  eq(r2.body.followUp.count, 2, '第 2 次');
  eq(m.runtime.status(key).followUpsSinceInbound, 2, '引擎计数 2');
  // 第 3 次：拒绝，不排
  const r3 = await m.call({ key, timeoutMs: 5000, followUpAfterMs: 1000 });
  eq(r3.status, 400, '第 3 次补发被拒');
  eq(r3.body.code, 'FOLLOW_UP_LIMIT', 'FOLLOW_UP_LIMIT');
  eq(m.runtime.status(key).pendingFollowUpDueAt, null, '不排第 3 次');
  eq(m.runtime.status(key).followUpsSinceInbound, 2, '计数仍为 2');
  // 对方新消息：清零补发计数 → 又能排
  const pReset = m.call({ key, timeoutMs: 5000, quietMs: 0 });
  await sleep(250);
  m.append(1, '我回来了');
  const rReset = await pReset;
  eq(rReset.body.arrived, true, '新消息到达');
  eq(m.runtime.status(key).followUpsSinceInbound, 0, '新消息清零补发计数（2 次之后）');
  eq(m.runtime.status(key).pendingFollowUpDueAt, null, '新消息后没有遗留补发');
  // 清零后能再排；等待中到达的新消息会撤销待到期补发（不发提醒）
  const p4 = m.call({ key, timeoutMs: 5000, followUpAfterMs: 1100, quietMs: 0 });
  await sleep(300);
  m.append(2, '又一条');
  const r4 = await p4;
  eq(r4.body.arrived, true, '新消息先到');
  eq(r4.body.followUpDue, undefined, '新消息撤销了补发提醒');
  const s4 = m.runtime.status(key);
  eq(s4.followUpsSinceInbound, 0, '新消息清零补发计数');
  eq(s4.pendingFollowUpDueAt, null, '待到期补发被撤销');
  await sleep(1100);
  eq(m.runtime.status(key).followUpsSinceInbound, 0, '撤销后不再触发补发');
}

// ── E. 补发提醒在回合结束后到点：runtime.wake 唤回同一会话一次（不重复、不自动发送） ──────────
{
  const m = make({ lastIncomingAt: Date.now() });
  const key = 'group:123';
  const r = await m.call({ key, timeoutMs: 5000, followUpAfterMs: 1000, quietMs: 0 });
  eq(r.body.followUpDue, true, '先拿到第 1 次提醒');
  eq(m.wakes.length, 0, '等待中不额外 wake');
  // 模型结束本回合后（lease 仍在），再安排一次补发提醒
  const set = m.runtime.setFollowUp(key, 1000);
  ok(set.ok, '回合结束后仍可安排补发');
  await sleep(1400);
  eq(m.wakes.length, 1, '补发到期唤回同一会话一次');
  eq(m.wakes[0].key, key, '唤回的是同一个 key（同一 DSH 会话）');
  eq(m.wakes[0].events[0].kind, 'follow_up_due', 'wake 事件是 follow_up_due 提醒');
  eq(m.runtime.peekEvents(key).length, 0, 'wake 成功后出队');
  eq(m.runtime.status(key).followUpsSinceInbound, 2, '计数 2');
  await sleep(700);
  eq(m.wakes.length, 1, '不重复唤回');
  // 第 3 次拒绝
  const set3 = m.runtime.setFollowUp(key, 1000);
  eq(set3.ok, false, '第 3 次拒绝');
  eq(set3.code, 'FOLLOW_UP_LIMIT', '拒绝 code');
}

// ── F. 主循环/子系统定向事件：等待中到达 → 返回给模型；幂等；不重复 wake ─────────────────────
{
  const m = make({ lastIncomingAt: Date.now() });
  const key = 'private:20002';
  const pending = m.call({ key, timeoutMs: 5000, quietMs: 0 });
  await sleep(200);
  const d1 = m.runtime.directed(key, { eventId: 'ev-1', source: 'main', kind: 'job-result', summary: '画画完成了' });
  ok(d1.ok && !d1.duplicate, '定向事件入队');
  m.runtime.directed(key, { eventId: 'ev-1', source: 'main', kind: 'job-result', summary: '重复' });
  const r = await pending;
  eq(r.status, 200);
  eq(r.body.arrived, false, '定向事件不是新消息');
  eq(r.body.directed, true, 'directed 标记');
  eq(r.body.timedOut, false, '不是等待超时');
  eq(r.body.engineEvents.length, 1, '同一 eventId 只交付一次');
  eq(r.body.engineEvents[0].kind, 'job-result', '事件 kind 保留');
  eq(r.body.engineEvents[0].summary, '画画完成了', '事件摘要保留');
  eq(m.runtime.peekEvents(key).length, 0, '交付后出队');
  eq(m.wakes.length, 0, '等待中直接返回，不重复 wake');
  // 定向事件在回合结束（lease 内）到达 → wake 唤回同一会话一次
  m.runtime.directed(key, { eventId: 'ev-2', source: 'work', kind: 'work-result', summary: '工作结果' });
  await sleep(80);
  eq(m.wakes.length, 1, 'lease 内定向事件唤回一次');
  eq(m.wakes[0].events[0].summary, '工作结果', 'wake 带事件内容');
}

// ── G. 旧配额（waitStreaks 满）不再拦；旧会话不返回 shouldSleep/nextStep ──────────────────────
{
  const m = make({ lastIncomingAt: Date.now() });
  m.waitStreaks.set('private:10001|outside|0', { count: 2, lastAt: Date.now() });
  const r = await m.call({ key: 'private:10001', timeoutMs: 120, quietMs: 0 });
  eq(r.status, 200, '旧配额满仍可等待');
  eq(r.body.timedOut, true, '正常短等');
  eq(r.body.stopped, undefined, '不强制停止');
  eq(r.body.shouldSleep, undefined, '不催睡');
  eq(r.body.nextStep, undefined, '不给收尾下一步');
}

console.log(`✓ test-chat-qq-engine (${passed} assertions)`);
