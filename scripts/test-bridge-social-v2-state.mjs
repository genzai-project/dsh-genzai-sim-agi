#!/usr/bin/env node
/** 第四十刀：socialV2 状态 get/save。 */
import assert from 'node:assert/strict';
import { createSocialV2StateService } from '../src/bridge/social-v2-state.js';

function make() {
  const conversations = new Map();
  const writes = [];
  const scheduled = [];
  const socialV2 = { paused: false, conversations };
  const deps = {
    getSocialV2: () => socialV2,
    getCfg: () => ({ socialV2: { context: { recentLimit: 2, unreadLimit: 2 } } }),
    getSeenForwardIds: () => new Map(),
    canonicalV2Key: (k) => (/^(group|private):\d+$/.test(k) ? k : null),
    defaultWakeConfigV2: () => ({ infinite: true }),
    pickWakeTriggersV2: (v) => v,
    normalizeClosureRecord: (v) => v ?? null,
    normalizeSpeakerIdsV2: (v) => v,
    refreshDefaultWakeConfigV2: () => {},
    rememberAgentToken: (k, t) => scheduled.push(['token', k, t]),
    wakeBudgetTimesOf: () => [],
    ensureWakeableV2: () => {},
    setupSleepTimerV2: (k) => scheduled.push(['sleep', k]),
    sanitizeMediaSummary: (s) => s, sanitizeForwardId: (s) => s,
    truncateText: (s) => s, truncateTextTail: (s) => s,
    isFishName: () => false, ownerMessageLabel: () => '',
    appendSummary: () => {}, notePurposeOutbound: () => {},
    atomicWriteJson: (file, data) => writes.push([file, data]),
    readJsonSafe: () => null, redactKnownTokensOnly: (s) => s,
    fs: { statSync: () => ({ size: 1, mtimeMs: 1 }) },
    SOCIAL_V2_FILE: 'state/social-v2.json', crypto: { randomBytes: () => ({ toString: () => 'tok' }) },
    log: () => {},
  };
  return { svc: createSocialV2StateService(deps), socialV2, writes, scheduled };
}

// 非法 key
{
  const m = make();
  assert.throws(() => m.svc.getSocialV2State('bad'), (e) => e.statusCode === 400);
}

// 缺省状态、token、定时器
{
  const m = make();
  const st = m.svc.getSocialV2State('group:1');
  assert.equal(st.agentToken, 'tok');
  assert.equal(st.lastUnreadSeq, 0);
  assert.equal(st.unread.length, 0);
  assert.equal(m.socialV2.conversations.get('group:1'), st);
  assert.deepEqual(m.scheduled.map((x) => x[0]), ['token', 'sleep']);
  assert.equal(m.svc.getSocialV2State('group:1'), st);
  assert.equal(m.scheduled.length, 2);
}

// save 结构与 paused
{
  const m = make();
  const st = m.svc.getSocialV2State('group:1');
  st.unread.push({ seq: 1 });
  m.socialV2.paused = true;
  m.svc.saveSocialV2State();
  assert.equal(m.writes.length, 1);
  const [, data] = m.writes[0];
  assert.equal(data.paused, true);
  assert.equal(data.conversations['group:1'].unread.length, 1);
}

console.log('✓ test-bridge-social-v2-state');
