#!/usr/bin/env node
/** 第二十八刀：socialV2 wait 已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2WaitRoutes } from '../src/bridge/routes/social-v2-wait.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
assert.ok(!bridge.includes("url.pathname === '/api/socialV2/wait'"), 'bridge.js 仍内联 wait');
assert.ok(bridge.includes('createSocialV2WaitRoutes'), 'bridge.js 未装配 createSocialV2WaitRoutes');

function make() {
  const st = {
    unread: [],
    recentMessages: [],
    lastUnreadSeq: 0,
    lastIncomingAt: 0,
    pendingWakeTimer: null,
    preSleepWaitSatisfiedAt: 0,
    preSleepWaitObservedAt: 0,
    preSleepWaitAccumMs: 0,
  };
  const state = {
    responses: [],
    calls: [],
    st,
    socialV2: { paused: false, conversations: new Map([['group:1', st]]) },
    cfg: { socialV2: { wait: { defaultMs: 100, minMs: 100, maxMs: 200, minQuietAfterNewMs: 100, maxBatchMessages: 20, maxBatchChars: 4000 }, wake: { preSleepWaitMs: 300000 } } },
    currentMode: 'reserved2',
    tokenOk: true,
    sessionAllowed: true,
    toolFlags: { waitMessages: true, getUnread: true, getRecent: true },
    readThrough: 0,
    waitStreaks: new Map(),
    activeWaits: new Map(),
    sessions: {},
    turnStarts: new Map(),
    saved: 0,
  };
  const routes = createSocialV2WaitRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    readBody: async (req) => req.body ?? {},
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2ToolEnabled: (flag) => state.toolFlags[flag] !== false,
    getSocialV2: () => state.socialV2,
    getState: () => ({ sessions: state.sessions }),
    getSocialV2State: () => state.st,
    canonicalV2Key: (key) => key,
    readThroughSeqV2: () => state.readThrough,
    suggestQuietMsV2: () => 100,
    cancelReplyCheckV2: () => state.calls.push(['cancelReply']),
    saveSocialV2State: () => { state.saved += 1; },
    preSleepWaitBlockedV2: () => false,
    v2TurnStartAt: state.turnStarts,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    selectWaitBatch: (pending) => ({ selected: pending, folded: [] }),
    isDirectedAtAi: () => false,
    acknowledgeMessagesV2: (s, cutoff) => state.calls.push(['ack', cutoff]),
    noteModelMessagesV2: (s, messages) => (messages.length ? messages[messages.length - 1].seq : state.readThrough),
    unreadNoticeV2: () => null,
    stickerMatchFor: () => null,
    looksLikeUnfinished: () => false,
    waitStreaks: state.waitStreaks,
    activeWaits: state.activeWaits,
    WAIT_STREAK_RESET_MS: 600000,
    WAIT_STREAK_LIMIT: 2,
    ACTIVE_WAIT_LEASE_MS: 900000,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  const makeReq = (body = {}, headers = { 'x-agent-token': 't' }) => ({ body, headers, on: () => {} });
  const res = { on: () => {} };
  return { state, routes, sendJson, last, makeReq, res };
}

const url = { searchParams: new URLSearchParams() };

// 门禁 + paused
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  await routes.wait(makeReq({}), res, url, sendJson);
  assert.equal(last().status, 400);
  await routes.wait(makeReq({ key: 'group:1', purpose: 'bad' }), res, url, sendJson);
  assert.equal(last().status, 400);
  state.tokenOk = false;
  await routes.wait(makeReq({ key: 'group:1' }), res, url, sendJson);
  assert.equal(last().status, 403, 'token 无效必须 403');
  state.tokenOk = true;
  state.socialV2.paused = true;
  await routes.wait(makeReq({ key: 'group:1' }), res, url, sendJson);
  assert.equal(last().body.paused, true);
  state.socialV2.paused = false;
}

// P74-S5：旧「连续等待次数上限/沉睡前催收尾」已移除——waitStreaks 里即使记满，也不再拦截等待/不再催 active 收尾。
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.waitStreaks.set('group:1|outside|0', { count: 2, lastAt: Date.now() - 100 });
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().status, 200);
  assert.notEqual(last().body.reason, 'consecutive-wait-limit', '不再有连续等待次数上限');
  assert.equal(last().body.stopped, undefined, '不再强制停止');
  assert.equal(last().body.terminal, false, '角色选的短等不是静默结束');
  assert.equal(last().body.timedOut, true, '短等到点返回 timedOut');
  assert.equal(last().body.shouldSleep, undefined, '不再返回 shouldSleep 催收尾');
  assert.equal(last().body.nextStep, undefined, '不再返回 nextStep 催收尾');
  assert.ok(last().body.remainingSilenceMs > 0, '提示剩余静默预算');
  assert.ok(Number.isFinite(Date.parse(new Date(0).toISOString())), 'sanity');

  // reply 短静默与换回合后依旧不被旧配额拦住。
  await routes.wait(makeReq({ key: 'group:1', purpose: 'reply', timeoutMs: 100 }), res, url, sendJson);
  assert.notEqual(last().body.reason, 'consecutive-wait-limit', 'reply 不应被 messages 配额拦住');
  state.sessions['group:1'] = 's1';
  state.turnStarts.set('s1', 1000);
  state.waitStreaks.set('group:1|s1|1000', { count: 2, lastAt: Date.now() });
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.stopped, undefined, '新回合/旧回合都不再被等待次数拦截');
}

// 活跃租约 429
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.activeWaits.set('group:1', Date.now());
  await routes.wait(makeReq({ key: 'group:1' }), res, url, sendJson);
  assert.equal(last().status, 429);
}

// backlog 立即返回 + 租约清理
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.st.unread = [{ seq: 1, text: 'x', isSelf: false, time: Date.now() - 1000 }];
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.arrived, true);
  assert.equal(last().body.newMessages.length, 1);
  assert.equal(state.activeWaits.has('group:1'), false, '响应后租约必须清理');
  assert.equal(state.waitStreaks.has('group:1|outside|0'), false, 'arrived 后连续等待计数必须清零');
}

// buffer 全关：不得谎报 arrived / newMessages
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.toolFlags.getUnread = false;
  state.toolFlags.getRecent = false;
  state.st.unread = [{ seq: 1, text: 'x', isSelf: false, time: Date.now() - 1000 }];
  state.st.lastUnreadSeq = 1;
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().body.arrived, false);
  assert.deepEqual(last().body.newMessages, []);
}

// replyWait：安静窗口 + arrived
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.st.lastUnreadSeq = 1;
  state.st.lastIncomingAt = Date.now() - 1000;
  await routes.wait(makeReq({ key: 'group:1', purpose: 'reply', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.purpose, 'reply');
  assert.equal(last().body.arrived, true);
  assert.equal(last().body.quiet, true);
}

// P74-S5：潜水沉睡前记账只为旧闸门保留；等待返回不再带 shouldSleep/nextStep，也不再催收尾。
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.cfg.socialV2.wake.preSleepWaitMs = 100;
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().body.preSleepWaitSatisfied, true, '旧潜水记账字段仍在（只给潜水闸门用）');
  assert.equal(last().body.shouldSleep, undefined, '不再返回 shouldSleep');
  assert.equal(last().body.nextStep, undefined, '不再返回 nextStep');
  assert.equal(last().body.terminal, false, '还没到 5 分钟静默结束');
}

// P74-S5：连续 5 分钟没有新消息 → terminal（静默结束），不再等待/不再催收尾。
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.st.lastIncomingAt = Date.now() - 6 * 60 * 1000;
  await routes.wait(makeReq({ key: 'group:1' }), res, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.terminal, true, '静默到期 terminal');
  assert.equal(last().body.reason, 'silence-expired', 'silence-expired');
  assert.equal(last().body.arrived, false);
  assert.deepEqual(last().body.newMessages, []);
  assert.equal(last().body.shouldSleep, undefined, '不催收尾');
  assert.equal(last().body.nextStep, undefined);
  assert.match(last().body.message, /不要发消息/);
  // 静默结束后再 wait：closed → terminal，不重新开始。
  await routes.wait(makeReq({ key: 'group:1' }), res, url, sendJson);
  assert.equal(last().body.terminal, true, 'closed 后 wait terminal');
  assert.equal(last().body.code, 'CONVERSATION_CLOSED');
}

// P74-S5：followUpAfterMs —— 补发提醒（不自动发送）；晚于静默到期/超 2 次被拒。
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  state.st.lastIncomingAt = Date.now();
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 60, followUpAfterMs: 500000 }), res, url, sendJson);
  assert.equal(last().status, 400, '补发晚于静默到期被拒');
  assert.equal(last().body.code, 'FOLLOW_UP_AFTER_SILENCE');
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 60, followUpAfterMs: 10 }), res, url, sendJson);
  assert.equal(last().status, 400, '补发过短被拒');
  assert.equal(last().body.code, 'FOLLOW_UP_INVALID');
  await routes.wait(makeReq({ key: 'group:1', purpose: 'reply', timeoutMs: 60, followUpAfterMs: 1000 }), res, url, sendJson);
  assert.equal(last().status, 400, 'reply 不接受补发定时');
}

// 等待期间会话被替换 → 403
{
  const { state, routes, sendJson, last, makeReq, res } = make();
  setTimeout(() => state.socialV2.conversations.set('group:1', { ...state.st }), 20);
  await routes.wait(makeReq({ key: 'group:1', timeoutMs: 100 }), res, url, sendJson);
  assert.equal(last().status, 403);
}

assert.throws(() => createSocialV2WaitRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-wait');
