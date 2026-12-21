#!/usr/bin/env node
/** 第二十四刀：socialV2 send-burst/send-message/send-poke 已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2SendRoutes } from '../src/bridge/routes/social-v2-send.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/socialV2/send-burst'", "url.pathname === '/api/socialV2/send-message'", "url.pathname === '/api/socialV2/send-poke'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2SendRoutes'), 'bridge.js 未装配 createSocialV2SendRoutes');

function make() {
  const state = {
    responses: [],
    calls: [],
    cfg: {
      socialV2: {
        send: { burstEnabled: true, burstMaxMessages: 8, maxMessageChars: 500, maxSendPerMinute: 0, maxSendPerHour: 0 },
        context: { recentLimit: 100 },
      },
    },
    currentMode: 'reserved2',
    socialV2: { paused: false },
    tokenOk: true,
    sessionAllowed: true,
    toolFlags: { sendBurst: true, sendMessage: true, sendPoke: true },
    modeAllowed: true,
    silent: false,
    fishBlock: null,
    tokenBlock: null,
    rateLimit: null,
    sendError: null,
    sendResult: [{ id: 1 }, { id: 2 }],
    recorded: [],
    replyResolved: null,
    memberError: null,
    guardError: null,
    st: {
      sendTimes: [],
      wakeConfig: {},
      recentMessages: [],
      lastActionAt: 0,
      lastAiReplyAt: 0,
      preSleepWaitSatisfiedAt: 1,
      preSleepWaitObservedAt: 1,
      preSleepWaitAccumMs: 1,
    },
    botCalls: [],
    savedCount: 0,
  };
  const routes = createSocialV2SendRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    getSocialV2: () => state.socialV2,
    getBot: () => ({ raw: async (action, payload) => { state.botCalls.push([action, payload]); } }),
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    appendActivity: (line) => state.calls.push(['activity', line]),
    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2ToolEnabled: (flag) => state.toolFlags[flag] !== false,
    modeAllowed: () => state.modeAllowed,
    shouldBlockSilentReply: () => state.silent,
    getSocialV2State: () => state.st,
    fishGuardSendBlock: () => state.fishBlock,
    tokenGuardSendBlock: () => state.tokenBlock,
    sendRateLimitInfo: () => state.rateLimit,
    reportLimitEvent: (key, limit) => state.calls.push(['reportLimit', key, limit]),
    computeGapsV2: () => [100],
    sendMessagesV2: async () => {
      if (state.sendError) throw state.sendError;
      return state.sendResult;
    },
    recordSentMessagesV2: (key, messages) => state.recorded.push({ key, messages }),
    resolveReplyTargetV2: async () => state.replyResolved,
    saveSocialV2State: () => { state.savedCount += 1; },
    scheduleReplyCheckV2: (key) => state.calls.push(['replyCheck', key]),
    findCjkSpaceWarning: () => 'space-warn',
    findSplitBoundaryWarning: () => '',
    assertGroupMember: async () => state.memberError,
    captureSendGuard: () => () => { if (state.guardError) throw state.guardError; },
    SENSITIVE_RE: /SECRET/,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = { searchParams: new URLSearchParams() };
const req = (body = {}, headers = { 'x-agent-token': 't' }) => ({ method: 'POST', body, headers });

// send-burst：门禁
{
  const { state, routes, sendJson, last } = make();
  await routes.sendBurst(req({}), {}, url, sendJson);
  assert.equal(last().status, 400);
  await routes.sendBurst(req({ key: 'group:1', messages: ['a'] }, {}), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.cfg.socialV2.send.burstEnabled = false;
  await routes.sendBurst(req({ key: 'group:1', messages: ['a', 'b'] }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.cfg.socialV2.send.burstEnabled = true;
  state.cfg.socialV2.send.burstMaxMessages = 1;
  await routes.sendBurst(req({ key: 'group:1', messages: ['a', 'b'] }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.cfg.socialV2.send.burstMaxMessages = 8;
  state.cfg.socialV2.send.maxMessageChars = 1;
  await routes.sendBurst(req({ key: 'group:1', messages: ['ab'] }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.cfg.socialV2.send.maxMessageChars = 500;
  await routes.sendBurst(req({ key: 'group:1', messages: ['SECRET'] }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.fishBlock = { code: 'FISH', error: '鱼多' };
  await routes.sendBurst(req({ key: 'group:1', messages: ['a'] }), {}, url, sendJson);
  assert.equal(last().body.code, 'FISH');
  state.fishBlock = null;
  state.tokenBlock = { code: 'TOKEN', error: '额度' };
  await routes.sendBurst(req({ key: 'group:1', messages: ['a'] }), {}, url, sendJson);
  assert.equal(last().status, 429);
  state.tokenBlock = null;
  state.rateLimit = { ok: false, error: '太快' };
  await routes.sendBurst(req({ key: 'group:1', messages: ['a'] }), {}, url, sendJson);
  assert.equal(last().status, 429);
  assert.equal(state.calls.some((c) => c[0] === 'reportLimit'), true);
}

// send-burst：成功 + 部分失败回滚
{
  const { state, routes, sendJson, last } = make();
  await routes.sendBurst(req({ key: 'group:1', messages: ['a', 'b'] }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.sent, 2);
  assert.equal(state.st.sendTimes.length, 2);
  assert.equal(state.savedCount, 1);
  assert.equal(state.calls.some((c) => c[0] === 'replyCheck'), true);

  const fresh = make();
  fresh.state.sendError = Object.assign(new Error('boom'), { sent: [{ id: 1 }] });
  await fresh.routes.sendBurst(req({ key: 'group:1', messages: ['a', 'b', 'c'] }), {}, url, fresh.sendJson);
  assert.equal(fresh.last().status, 500);
  assert.equal(fresh.state.recorded.length, 1, '部分成功必须记录已发');
  assert.equal(fresh.state.st.sendTimes.length, 1, '未发 2 条必须回滚额度');
}

// send-message：私聊 @ / 非法 reply id / 引用失败回滚 / 成功 quoted
{
  const { state, routes, sendJson, last } = make();
  await routes.sendMessage(req({ key: 'private:2', messages: ['a'], atUserId: '3' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await routes.sendMessage(req({ key: 'group:1', messages: ['a'], replyToMessageId: '0' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.replyResolved = null;
  await routes.sendMessage(req({ key: 'group:1', messages: ['a'], replyToMessageId: '5' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  assert.equal(state.st.sendTimes.length, 0, '引用解析失败必须回滚预占额度');

  state.replyResolved = { messageId: 5, info: { sender: 'x' } };
  await routes.sendMessage(req({ key: 'group:1', messages: ['a'] }), {}, url, sendJson);
  assert.equal(last().body.delays.length, 1);
  assert.equal(last().body.quoted, null);
  assert.match(last().body.nextStep, /qq_mark_read/, '发送成功必须提示 mark_read');
  assert.match(last().body.nextStep, /qq_close_conversation/, '发送成功必须提示自然收尾');
}

// send-poke：paused / 群目标 / 成员校验 / 成功 group/private / 失败回滚
{
  const { state, routes, sendJson, last } = make();
  state.socialV2.paused = true;
  await routes.sendPoke(req({ key: 'group:1', targetUserId: '9' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  assert.match(last().body.error, /暂停/);
  state.socialV2.paused = false;

  await routes.sendPoke(req({ key: 'group:1' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await routes.sendPoke(req({ key: 'group:1', targetUserId: 'x' }), {}, url, sendJson);
  assert.equal(last().status, 400);

  state.memberError = '不是群成员';
  await routes.sendPoke(req({ key: 'group:1', targetUserId: '9' }), {}, url, sendJson);
  assert.equal(last().status, 403);

  state.memberError = null;
  await routes.sendPoke(req({ key: 'group:1', targetUserId: '9' }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.deepEqual(state.botCalls[0], ['group_poke', { group_id: 1, user_id: 9 }]);
  assert.equal(state.st.recentMessages.length, 1);
  assert.equal(state.st.recentMessages[0].kind, 'poke');
  assert.equal(state.st.recentMessages[0].poke.targetId, '9');

  await routes.sendPoke(req({ key: 'private:2' }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.deepEqual(state.botCalls[1], ['send_poke', { user_id: 2 }]);

  state.guardError = Object.assign(new Error('静默'), { statusCode: 403 });
  const before = state.st.sendTimes.length;
  await routes.sendPoke(req({ key: 'private:2' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  assert.equal(state.st.sendTimes.length, before, '失败必须回滚预占额度');
}

assert.throws(() => createSocialV2SendRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-send-routes');
