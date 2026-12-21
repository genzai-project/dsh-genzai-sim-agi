#!/usr/bin/env node
/** 第二十三刀：socialV2 读取/收尾端点已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2ReadRoutes } from '../src/bridge/routes/social-v2-read.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/socialV2/prompt'", "url.pathname === '/api/socialV2/snapshot'", "url.pathname === '/api/socialV2/unread'", "url.pathname === '/api/socialV2/recent'", "url.pathname === '/api/socialV2/mark-read'", "url.pathname === '/api/socialV2/close'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2ReadRoutes'), 'bridge.js 未装配 createSocialV2ReadRoutes');

function make() {
  const state = {
    responses: [],
    calls: [],
    cfg: {
      socialV2: {
        tools: { getPrompt: true, getUnread: true, getRecent: true, markRead: true, closeConversation: true, listStickers: true },
        sticker: { enabled: true, includeInPrompt: true, promptMaxStickers: 8 },
        voice: { enabled: true },
        provideRecommendations: true,
        snapshot: { unread: 5, recent: 6 },
      },
      characterHome: { pointerMode: true },
      slang: { enabled: true, injectMax: 8 },
    },
    currentMode: 'reserved2',
    st: {
      unread: [{ seq: 1, text: 'a' }, { seq: 2, text: 'b' }, { seq: 3, text: 'c' }],
      recentMessages: [{ seq: 1 }, { seq: 2 }, { seq: 3 }],
      wakeConfig: { mode: 'diving', infinite: false, sleepUntil: 'x' },
      closure: { at: 1 },
    },
    toolOk: true,
    selfDisplayName: '小鲸鱼',
    selfUserId: '10001',
    slangEntries: [{ content: 'x' }],
    stickerEntries: [{ id: 's1' }],
    pointerMode: true,
    preSleepBlocked: false,
    sleeping: false,
    closeError: null,
    snapshotCalls: [],
    noteCalls: [],
    requestedSeq: null,
    ackCount: 2,
    markReadKeys: new Set(),
    saveCount: 0,
  };
  const routes = createSocialV2ReadRoutes({
    getCfg: () => state.cfg,
    getCurrentMode: () => state.currentMode,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.calls.push(['log', line]),
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => state.toolOk,
    getSocialV2State: () => state.st,
    syncStickerLibrary: async () => state.calls.push(['syncStickers']),
    readRoleState: () => ({ role: '测试角色' }),
    getSelfDisplayName: () => state.selfDisplayName,
    getSelfUserId: () => state.selfUserId,
    selfIdentityTextV2: () => '身份行',
    groupProfile: () => ({ name: '测试群', memberCount: 9 }),
    currentRoleHintV2: () => 'v2-hint',
    currentRoleHint: () => 'v1-hint',
    characterHomeMemoryBlock: () => 'mem-block',
    memoryCardPromptBlock: () => 'legacy-mem',
    characterHomeInnerBlock: () => 'inner-block',
    characterHomeSkillsBlock: () => 'skills-block',
    personaSceneFromKey: () => 'qq-group',
    homeAddresses: () => [{ id: 'home://character-card' }],
    readCurrentCharacter: () => ({ id: 'char-1' }),
    replyTimingV2: () => ({ reply: true }),
    computeWakeSafetyV2: () => ({ safe: true, guaranteed: true }),
    formatMemoryV2: () => 'memory',
    formatParticipationV2: () => 'participation',
    getStickerEntries: () => state.stickerEntries,
    buildStickerContext: (entries) => `stickers:${entries.length}`,
    buildStickerStrategyHint: () => 'strategy',
    stickerEnabled: () => true,
    closureConfigV2: () => ({ enabled: true }),
    assessClosureV2: () => ({ verdict: 'continue', score: 1, reasons: ['r'], signals: ['s'] }),
    closureStatus: () => ({ closed: false }),
    voiceLibrary: () => [{ name: 'a.mp3' }, { name: 'b.mp3' }],
    voiceCfg: () => ({ maxSeconds: 10 }),
    buildContextSnapshot: (opts) => { state.snapshotCalls.push(opts); return { ok: true, key: opts.key, unread: { total: 1 } }; },
    unreadNoticeV2: () => ({ unreadNotice: 'n' }),
    noteModelMessagesV2: (st, messages) => { state.noteCalls.push(messages); return 7; },
    readThroughSeqV2: () => 9,
    stickerMatchFor: (messages) => (messages.length ? { matches: messages.length } : null),
    requestedReadThroughSeqV2: () => state.requestedSeq,
    isSleepingConfigV2: () => state.sleeping,
    preSleepWaitBlockedV2: () => state.preSleepBlocked,
    acknowledgeMessagesV2: () => state.ackCount,
    ensureWakeableV2: (st, opts) => state.calls.push(['ensureWakeable', opts.key]),
    markReadCalledKeys: state.markReadKeys,
    saveSocialV2State: () => { state.saveCount += 1; },
    closeConversationV2: (key, body) => {
      state.calls.push(['close', key, body]);
      if (state.closeError) throw Object.assign(new Error('close failed'), { statusCode: 409, code: 'CLOSE_BAD', assessment: { verdict: 'x' } });
      return { ok: true, key, summary: 'done' };
    },
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const url = (search = '') => ({ searchParams: new URLSearchParams(search) });
const req = (method = 'GET', body = {}, headers = {}) => ({ method, body, headers });

// prompt：门禁 + 指针模式
{
  const { state, routes, sendJson, last } = make();
  await routes.prompt(req('GET'), {}, url(''), sendJson);
  assert.equal(last().status, 400);
  state.toolOk = false;
  await routes.prompt(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 403);
  state.toolOk = true;
  await routes.prompt(req('GET'), {}, url('key=group:1'), sendJson);
  assert.equal(last().status, 200);
  const body = last().body;
  assert.equal(body.self.nickname, '小鲸鱼');
  assert.equal(body.conversation.name, '测试群');
  assert.equal(body.role.hint, 'v2-hint');
  assert.equal(body.home.addresses[0].id, 'home://character-card');
  assert.equal(body.memoryCard, '');
  assert.equal(body.innerState, '');
  assert.equal(body.stickers.context, 'stickers:1');
  assert.equal(body.closure.assessment.signals[0], 's');
  assert.equal(body.voices.total, 2);

  state.cfg.characterHome.pointerMode = false;
  await routes.prompt(req('GET'), {}, url('key=private:2&mode=full'), sendJson);
  assert.equal(last().body.memoryCard, 'mem-block');
  assert.equal(last().body.innerState, 'inner-block');
  assert.equal(last().body.skills, 'skills-block');
  assert.equal(last().body.role.mode, 'full');
  assert.equal(last().body.home, null);
}

// snapshot：include/caps/afterSeq + unreadNotice
{
  const { state, routes, sendJson, last } = make();
  await routes.snapshot(req('GET'), {}, url('key=group:1&include=unread,social&unreadLimit=3&afterSeq=2'), sendJson);
  const opts = state.snapshotCalls.pop();
  assert.equal(opts.key, 'group:1');
  assert.deepEqual(opts.include, ['unread', 'social']);
  assert.equal(opts.caps.unread, '3');
  assert.equal(opts.afterSeq, 2);
  assert.equal(last().body.unread.total, 1);
  assert.equal(last().body.unreadNotice, 'n');
}

// unread：limit/afterSeq 校验/游标/stickerMatch/noteModel
{
  const { state, routes, sendJson, last } = make();
  await routes.unread(req('GET'), {}, url('key=group:1&afterSeq=bad'), sendJson);
  assert.equal(last().status, 400);
  await routes.unread(req('GET'), {}, url('key=group:1&limit=999'), sendJson);
  assert.equal(last().body.messages.length, 3);
  assert.equal(last().body.stickerMatch.matches, 3);
  assert.equal(last().body.readThroughSeq, 9);
  await routes.unread(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1&afterSeq=1'), sendJson);
  assert.equal(last().body.messages.length, 2);
  assert.equal(state.noteCalls.length, 1);
  assert.equal(last().body.readThroughSeq, 7);
}

// recent：limit/offset + noteModel
{
  const { state, routes, sendJson, last } = make();
  await routes.recent(req('GET'), {}, url('key=group:1&limit=1&offset=1'), sendJson);
  assert.equal(last().body.messages.length, 1);
  assert.equal(last().body.messages[0].seq, 2);
  await routes.recent(req('GET', {}, { 'x-agent-token': 't' }), {}, url('key=group:1'), sendJson);
  assert.equal(state.noteCalls.length, 1);
}

// markRead：preSleep 400 全字段；成功路径
{
  const { state, routes, sendJson, last } = make();
  state.sleeping = true;
  state.preSleepBlocked = true;
  await routes.markRead(req('POST', { key: 'group:1' }), {}, url(), sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.code, 'PRE_SLEEP_WAIT_REQUIRED');
  assert.equal(last().body.preSleepWaitMs, 300000);
  assert.ok(Number.isFinite(last().body.retryAfterMs));

  state.sleeping = false;
  state.preSleepBlocked = false;
  state.requestedSeq = 5;
  await routes.markRead(req('POST', { key: 'group:1', throughSeq: 5 }), {}, url(), sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.markedCount, 2);
  assert.equal(state.markReadKeys.has('group:1'), true);
  assert.equal(state.calls.some((c) => c[0] === 'ensureWakeable' && c[1] === 'group:1'), true);
  assert.equal(state.saveCount, 1);
  assert.equal(last().body.wakeSafety.guaranteed, true);
}

// close：成功 + 异常 statusCode
{
  const { state, routes, sendJson, last } = make();
  await routes.close(req('POST', { key: 'group:1' }), {}, url(), sendJson);
  assert.equal(last().body.summary, 'done');
  state.closeError = true;
  await routes.close(req('POST', { key: 'group:1' }), {}, url(), sendJson);
  assert.equal(last().status, 409);
  assert.equal(last().body.code, 'CLOSE_BAD');
  assert.deepEqual(last().body.assessment, { verdict: 'x' });
}

assert.throws(() => createSocialV2ReadRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-read-routes');
