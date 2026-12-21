#!/usr/bin/env node
/** 第四十刀：socialV2 消息/拍一拍写入与发送入账。 */
import assert from 'node:assert/strict';
import { createSocialV2StateService } from '../src/bridge/social-v2-state.js';

function make() {
  const saves = [];
  const st = {
    lastUnreadSeq: 0, lastIncomingAt: 0, preSleepWaitSatisfiedAt: 1, preSleepWaitObservedAt: 1,
    preSleepWaitAccumMs: 5, recentMessages: [], unread: [], activeTopics: [], pendingThoughts: [],
    memberImpressions: {}, lastReadThroughSeq: 0, agentToken: 't', wakeConfig: {},
    lastAiReplyAt: 0, lastActionAt: 0, wakeTimes: [], sendTimes: [], wakeBudgetTimes: [],
  };
  const socialV2 = { paused: false, conversations: new Map([['group:1', st]]) };
  const seenForwardIds = new Map();
  const deps = {
    getSocialV2: () => socialV2,
    getCfg: () => ({ socialV2: { context: { recentLimit: 2, unreadLimit: 2 } }, fishGuard: {} }),
    getSeenForwardIds: () => seenForwardIds,
    canonicalV2Key: (k) => k, defaultWakeConfigV2: () => ({ infinite: true }),
    pickWakeTriggersV2: (v) => v, normalizeClosureRecord: (v) => v ?? null,
    normalizeSpeakerIdsV2: (v) => v, refreshDefaultWakeConfigV2: () => {},
    rememberAgentToken: () => {}, wakeBudgetTimesOf: () => [],
    ensureWakeableV2: () => {}, scheduleProactiveCheckV2: () => {}, setupSleepTimerV2: () => {},
    sanitizeMediaSummary: (s) => s, sanitizeForwardId: (s) => (s ? String(s) : null),
    truncateText: (s) => s, truncateTextTail: (s) => s,
    isFishName: () => false, ownerMessageLabel: () => '主人',
    appendSummary: () => {},
    atomicWriteJson: () => saves.push(1), readJsonSafe: () => null, redactKnownTokensOnly: (s) => s,
    fs: {}, SOCIAL_V2_FILE: 'x', crypto: { randomBytes: () => ({ toString: () => 't' }) },
    log: () => {}, setTimeout, clearTimeout,
  };
  const svc = createSocialV2StateService(deps);
  return { svc, st, saves, seenForwardIds };
}

// 普通消息：seq/media/forward/未读上限
{
  const m = make();
  m.svc.appendSocialV2Message('group:1', 'alice', 'hi', 'hi', false, false, 'mid', [
    { kind: 'image', file: 'f.png', summary: '图' },
    { kind: 'face', faceId: '1' },
  ], '42', ['fwd-1']);
  assert.equal(m.st.unread[0].seq, 1);
  assert.equal(m.st.unread[0].userId, '42');
  assert.equal(m.st.unread[0].hasMedia, true);
  assert.equal(m.st.unread[0].media[0].file, 'f.png');
  assert.equal(m.st.unread[0].forwardIds[0], 'fwd-1');
  assert.equal(m.st.lastIncomingAt > 0, true);
  assert.equal(m.saves.length, 0, '热路径先不落盘（M-6 去抖）');
  m.svc.flushSocialV2State();
  assert.equal(m.saves.length, 1);
  m.svc.appendSocialV2Message('group:1', 'bob', 'two', 'two', false, false, 'm2');
  m.svc.appendSocialV2Message('group:1', 'bob', 'three', 'three', false, false, 'm3');
  m.svc.flushSocialV2State();
  assert.equal(m.st.unread.length, 2);
  assert.equal(m.st.recentMessages.length, 2);
  assert.deepEqual(m.st.unread.map((x) => x.seq), [2, 3]);
  assert.equal(m.saves.length, 2, '两次 flush 只写两次（而不是每条消息一次）');
}

// 拍一拍
{
  const m = make();
  m.svc.appendSocialV2Poke('group:1', { sender: 'alice', userId: '42', targetId: '99', targetIsSelf: true });
  const msg = m.st.unread[0];
  assert.equal(msg.kind, 'poke');
  assert.deepEqual(msg.poke, { targetId: '99', targetIsSelf: true, groupId: null });
  assert.equal(msg.isSelf, false);
  assert.equal(m.saves.length, 0);
  m.svc.flushSocialV2State();
  assert.equal(m.saves.length, 1);
}

// 发送入账
{
  const m = make();
  m.svc.recordSentMessagesV2('group:1', ['a', 'b']);
  assert.equal(m.st.recentMessages.length, 2);
  assert.equal(m.st.recentMessages[1].isSelf, true);
  assert.equal(m.saves.length, 0);
  m.svc.flushSocialV2State();
  assert.equal(m.saves.length, 1);
}

console.log('✓ test-bridge-social-v2-append');
