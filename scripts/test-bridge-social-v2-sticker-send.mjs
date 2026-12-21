#!/usr/bin/env node
/** 第二十六刀：socialV2 send-sticker / collect-sticker 已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2StickerSendRoutes } from '../src/bridge/routes/social-v2-sticker-send.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["req.method === 'POST' && url.pathname === '/api/socialV2/send-sticker'", "req.method === 'POST' && url.pathname === '/api/socialV2/collect-sticker'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2StickerSendRoutes'), 'bridge.js 未装配 createSocialV2StickerSendRoutes');

function make() {
  const state = {
    responses: [],
    calls: [],
    cfg: {
      socialV2: {
        send: { maxSendPerMinute: 0, maxSendPerHour: 0 },
        context: { recentLimit: 2 },
        sticker: { collect: { enabled: true, maxPerMinute: 0, maxPerHour: 0 } },
      },
    },
    currentMode: 'reserved2',
    stickerEnabled: true,
    tokenOk: true,
    sessionAllowed: true,
    toolFlags: { sendSticker: true, collectSticker: true },
    modeAllowed: true,
    silent: false,
    fishBlock: null,
    tokenBlock: null,
    rateLimit: null,
    replyResolved: { messageId: 9, info: { sender: 'q' } },
    sendError: null,
    collectError: null,
    sendCalls: [],
    collectCalls: [],
    st: {
      sendTimes: [],
      stickerCollectTimes: [],
      recentMessages: [{ id: 'old1' }, { id: 'old2' }],
      wakeConfig: {},
      lastActionAt: 0,
      lastAiReplyAt: 0,
      preSleepWaitSatisfiedAt: 1,
      preSleepWaitObservedAt: 1,
      preSleepWaitAccumMs: 1,
    },
    savedCount: 0,
    scheduled: 0,
  };
  const routes = createSocialV2StickerSendRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    appendActivity: (line) => state.calls.push(['activity', line]),
    stickerEnabled: () => state.stickerEnabled,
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
    resolveReplyTargetV2: async () => state.replyResolved,
    sendStickerV2: async (key, stickerId, opts) => {
      state.sendCalls.push({ key, stickerId, opts });
      if (state.sendError) throw state.sendError;
      return { entry: { id: stickerId, desc: 'd', localNote: 'n' }, messageId: 77 };
    },
    truncateText: (text) => text,
    saveSocialV2State: () => { state.savedCount += 1; },
    scheduleReplyCheckV2: () => { state.scheduled += 1; },
    collectStickerV2: async (key, messageRef, remark, meta) => {
      state.collectCalls.push({ key, messageRef, remark, meta });
      if (state.collectError) throw state.collectError;
      return { entry: { id: 'c1' }, emojiId: 'e1', remark };
    },
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = { searchParams: new URLSearchParams() };
const req = (body = {}, headers = { 'x-agent-token': 't' }) => ({ method: 'POST', body, headers });

// send-sticker：门禁
{
  const { state, routes, sendJson, last } = make();
  state.stickerEnabled = false;
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.stickerEnabled = true;
  await routes.sendSticker(req({}), {}, url, sendJson);
  assert.equal(last().status, 400);
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1', message: 'x' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  assert.match(last().body.error, /不能附带文字/);
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }, {}), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.currentMode = 'reserved1';
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.currentMode = 'reserved2';
  await routes.sendSticker(req({ key: 'private:2', stickerId: 's1', atUserId: '3' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1', replyToMessageId: '0' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.replyResolved = null;
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1', replyToMessageId: '9' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.replyResolved = { messageId: 9, info: {} };
  state.fishBlock = { code: 'FISH', error: '鱼多' };
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }), {}, url, sendJson);
  assert.equal(last().body.code, 'FISH');
  state.fishBlock = null;
  state.tokenBlock = { code: 'TOKEN' };
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }), {}, url, sendJson);
  assert.equal(last().status, 429);
  state.tokenBlock = null;
  state.rateLimit = { ok: false, error: '快' };
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }), {}, url, sendJson);
  assert.equal(last().status, 429);
}

// send-sticker：成功写 recent / 截断；失败回滚
{
  const { state, routes, sendJson, last } = make();
  await routes.sendSticker(req({ key: 'group:1', stickerId: 's1', replyToMessageId: '9' }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.deepEqual(last().body.quoted, { sender: 'q' });
  assert.deepEqual(state.sendCalls[0].opts, { replyToMessageId: 9, atUserId: null });
  assert.equal(state.st.recentMessages.length, 2, 'recentLimit=2 必须截断');
  assert.equal(state.st.recentMessages[1].sticker.id, 's1');
  assert.equal(state.st.sendTimes.length, 1);
  assert.equal(state.savedCount, 1);
  assert.equal(state.scheduled, 1);

  const fresh = make();
  fresh.state.sendError = new Error('boom');
  await fresh.routes.sendSticker(req({ key: 'group:1', stickerId: 's1' }), {}, url, fresh.sendJson);
  assert.equal(fresh.last().status, 500);
  assert.equal(fresh.state.st.sendTimes.length, 0, '失败必须回滚额度');
  assert.equal(fresh.state.st.recentMessages.length, 2, '失败不得写 recent');
}

// collect-sticker：门禁 / 限频
{
  const { state, routes, sendJson, last } = make();
  state.stickerEnabled = false;
  await routes.collectSticker(req({}), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.stickerEnabled = true;
  await routes.collectSticker(req({ key: 'group:1' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.tokenOk = false;
  await routes.collectSticker(req({ key: 'group:1', seq: '5' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.tokenOk = true;
  await routes.collectSticker(req({ key: 'bad', messageId: '5' }), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.cfg.socialV2.sticker.collect.enabled = false;
  await routes.collectSticker(req({ key: 'group:1', messageId: '5' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.cfg.socialV2.sticker.collect.enabled = true;
  state.cfg.socialV2.sticker.collect.maxPerMinute = 1;
  state.st.stickerCollectTimes = [Date.now()];
  await routes.collectSticker(req({ key: 'group:1', messageId: '5' }), {}, url, sendJson);
  assert.equal(last().status, 429);
  assert.equal(last().body.code, 'STICKER_COLLECT_RATE_LIMIT');
  assert.equal(last().body.setting, 'socialV2.sticker.collect.maxPerMinute');
}

// collect-sticker：成功参数/返回；失败回滚
{
  const { state, routes, sendJson, last } = make();
  await routes.collectSticker(req({
    key: 'group:1', messageId: '5', remark: 'r', emotion: '开心', content: 'c', keywords: ['k'],
  }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.deepEqual(last().body, { ok: true, key: 'group:1', sticker: { id: 'c1' }, emojiId: 'e1', remark: 'r' });
  assert.deepEqual(state.collectCalls[0].meta, { emotion: '开心', content: 'c', keywords: ['k'] });
  assert.equal(state.st.stickerCollectTimes.length, 1);
  assert.equal(state.savedCount, 1);

  const fresh = make();
  fresh.state.collectError = new Error('boom');
  await fresh.routes.collectSticker(req({ key: 'group:1', seq: '5' }), {}, url, fresh.sendJson);
  assert.equal(fresh.last().status, 500);
  assert.equal(fresh.state.st.stickerCollectTimes.length, 0, '失败必须回滚收藏次数');
  assert.equal(fresh.state.savedCount, 1, '失败也 save');
}

assert.throws(() => createSocialV2StickerSendRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-sticker-send');
