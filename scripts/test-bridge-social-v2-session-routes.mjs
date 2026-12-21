#!/usr/bin/env node
/** 第二十二刀：socialV2 reset / wake-config 已迁出 bridge。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSocialV2SessionRoutes } from '../src/bridge/routes/social-v2-session.js';
import { readBridgeSource } from './lib/bridge-src.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const bridge = readBridgeSource();
for (const s of ["url.pathname === '/api/socialV2/reset'", "url.pathname === '/api/socialV2/wake-config'"]) {
  assert.ok(!bridge.includes(s), `bridge.js 仍内联 ${s}`);
}
assert.ok(bridge.includes('createSocialV2SessionRoutes'), 'bridge.js 未装配 createSocialV2SessionRoutes');

function make() {
  const state = {
    responses: [],
    calls: [],
    epoch: 0,
    sessions: { 'group:1': 'sid-1' },
    sessionPolicies: { 'group:1': { mode: 'reserved2' } },
    conversations: new Map([['group:1', {}], ['group:2', {}]]),
    // 共享状态
    sessionPromises: new Map([['group:1', Promise.resolve()]]),
    sessionModels: new Map([['sid-1', 'm']]),
    modelAppliedSessions: new Map([['sid-1', 1]]),
    modelAppliedKeys: new Map([['sid-1', 'k']]),
    reverse: new Map([['sid-1', 'group:1']]),
    collectors: new Map([['sid-1', {}]]),
    v2TurnStartAt: new Map([['sid-1', 1]]),
    turnLeaseNoted: new Set(['sid-1']),
    toolCallNames: new Map([['sid-1', new Map()]]),
    pendingSendToolCalls: new Map([['sid-1', new Set()]]),
    sendToolSucceeded: new Set(['sid-1']),
    pendingWakeKeys: new Set(['group:1']),
    wakeConfigUpdatedKeys: new Set(['group:1']),
    markReadCalledKeys: new Set(['group:1']),
    wakeConfigMissCount: new Map([['group:1', 1]]),
    seenForwardIds: new Map([['group:1', new Set(['x'])]]),
    saveStateCount: 0,
    saveSocialV2Count: 0,
    forgetCount: 0,
    write: null,
    logLines: [],
    // wake-config
    cfg: { socialV2: { wake: { sleepMinMs: 5000, sleepMaxMs: 60000, recommendedSleepMinMs: 10000, recommendedSleepMaxMs: 20000, preSleepWaitMs: 300000 } } },
    st: {
      wakeConfig: {
        mode: 'diving', infinite: false, sleepUntil: null, batchWindowMs: 5000,
        triggers: { atMention: false, nameMention: false, question: false, anyMessage: false, poke: false, keywords: [], speakerIds: [] },
      },
      unread: [1], lastIncomingAt: Date.now(), pendingWakeTimer: 123,
    },
    tokenOk: true,
    sessionAllowed: true,
    setWakeEnabled: true,
    markReadEnabled: true,
    throughSeq: null,
    sleeping: false,
    preSleepBlocked: false,
    ackCount: 3,
  };
  const routes = createSocialV2SessionRoutes({
    getCfg: () => state.cfg,
    readBody: async (req) => req.body ?? {},
    log: (line) => state.logLines.push(line),
    bumpSessionEpoch: () => { state.epoch += 1; },
    sessionPromises: state.sessionPromises,
    clearAllSocialV2Timers: () => state.calls.push(['clearTimers']),
    drainAllPromptQueues: (reason) => state.calls.push(['drain', reason]),
    getSocialV2: () => ({ paused: true, conversations: state.conversations }),
    getState: () => ({ sessions: state.sessions, sessionPolicies: state.sessionPolicies }),
    stopRetiredSessionWork: (sid, key) => state.calls.push(['retire', sid, key]),
    sessionModels: state.sessionModels,
    getModelAppliedSessions: () => state.modelAppliedSessions,
    getModelAppliedKeys: () => state.modelAppliedKeys,
    reverse: state.reverse,
    collectors: state.collectors,
    v2TurnStartAt: state.v2TurnStartAt,
    turnLeaseNoted: state.turnLeaseNoted,
    toolCallNames: state.toolCallNames,
    pendingSendToolCalls: state.pendingSendToolCalls,
    sendToolSucceededSessions: state.sendToolSucceeded,
    api: { events: { forget: (sid) => { state.forgetCount += 1; state.calls.push(['forget', sid]); } } },
    saveState: () => { state.saveStateCount += 1; },
    pendingWakeKeys: state.pendingWakeKeys,
    clearAllPendingWakeLeases: () => state.calls.push(['clearLeases']),
    wakeConfigUpdatedKeys: state.wakeConfigUpdatedKeys,
    markReadCalledKeys: state.markReadCalledKeys,
    wakeConfigMissCount: state.wakeConfigMissCount,
    forgetAgentToken: (key) => state.calls.push(['forgetAgent', key]),
    getSeenForwardIds: () => state.seenForwardIds,
    atomicWriteJson: (file, value) => { state.write = { file, value }; },
    SOCIAL_V2_FILE: 'C:/state/social-v2.json',

    agentTokenOk: () => state.tokenOk,
    v2SessionAllowed: () => state.sessionAllowed,
    v2ToolEnabled: (flag) => flag === 'setWakeConfig' ? state.setWakeEnabled : state.markReadEnabled,
    getSocialV2State: () => state.st,
    requestedReadThroughSeqV2: () => state.throughSeq,
    pickWakeTriggersV2: (input, current) => ({ probability: input.probability ?? current.probability, speakerIds: input.speakerIds }),
    normalizeSpeakerIdsV2: (ids) => (Array.isArray(ids) ? ids.filter((id) => /^\d+$/.test(String(id))) : []),
    isSleepingConfigV2: () => state.sleeping,
    preSleepWaitBlockedV2: () => state.preSleepBlocked,
    acknowledgeMessagesV2: () => state.ackCount,
    saveSocialV2State: () => { state.saveSocialV2Count += 1; },
    cancelReplyCheckV2: (key) => state.calls.push(['cancelReply', key]),
    setupSleepTimerV2: (key) => state.calls.push(['setupSleep', key]),
    computeWakeSafetyV2: () => ({ safe: true }),
    readThroughSeqV2: () => 42,
  });
  const sendJson = (body, status = 200) => { state.responses.push({ body, status }); };
  const last = () => state.responses[state.responses.length - 1];
  return { state, routes, sendJson, last };
}

const req = (body = {}, headers = {}) => ({ method: 'POST', body, headers });
const url = { searchParams: new URLSearchParams() };

// reset：epoch / maps / sessions / tick
{
  const { state, routes, sendJson, last } = make();
  await routes.reset({ method: 'POST' }, {}, url, sendJson);
  assert.equal(last().body.ok, true);
  assert.equal(state.epoch, 1);
  assert.equal(state.sessionPromises.size, 0);
  assert.deepEqual(state.sessions, {});
  assert.deepEqual(state.sessionPolicies, {});
  assert.equal(state.conversations.size, 0);
  assert.equal(state.sessionModels.size, 0);
  assert.equal(state.modelAppliedSessions.size, 0);
  assert.equal(state.modelAppliedKeys.size, 0);
  assert.equal(state.reverse.size, 0);
  assert.equal(state.collectors.size, 0);
  assert.equal(state.v2TurnStartAt.size, 0);
  assert.equal(state.turnLeaseNoted.size, 0);
  assert.equal(state.toolCallNames.size, 0);
  assert.equal(state.pendingSendToolCalls.size, 0);
  assert.equal(state.sendToolSucceeded.size, 0);
  assert.equal(state.seenForwardIds.size, 0);
  assert.equal(state.pendingWakeKeys.size, 0);
  assert.equal(state.wakeConfigUpdatedKeys.size, 0);
  assert.equal(state.markReadCalledKeys.size, 0);
  assert.equal(state.wakeConfigMissCount.size, 0);
  assert.equal(state.saveStateCount, 1);
  assert.equal(state.forgetCount, 1);
  assert.deepEqual(state.calls.find((c) => c[0] === 'retire'), ['retire', 'sid-1', 'group:1']);
  assert.equal(state.write.file, 'C:/state/social-v2.json');
  assert.deepEqual(state.write.value, { conversations: {} });
  assert.equal(state.logLines.some((l) => /重置/.test(l)), true);
}

// wake-config：门禁
{
  const { state, routes, sendJson, last } = make();
  await routes.wakeConfig(req({}), {}, url, sendJson);
  assert.equal(last().status, 400);
  state.tokenOk = false;
  await routes.wakeConfig(req({ key: 'group:1' }, { 'x-agent-token': 't' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.tokenOk = true;
  state.sessionAllowed = false;
  await routes.wakeConfig(req({ key: 'group:1' }, { 'x-agent-token': 't' }), {}, url, sendJson);
  assert.equal(last().status, 403);
  state.sessionAllowed = true;
  state.setWakeEnabled = false;
  await routes.wakeConfig(req({ key: 'group:1' }, { 'x-agent-token': 't' }), {}, url, sendJson);
  assert.equal(last().status, 403);
}

// wake-config：diving + keyword/poke 归一化 + sleepMs clamp
{
  const { state, routes, sendJson, last } = make();
  state.setWakeEnabled = true;
  const before = Date.now();
  await routes.wakeConfig(req({
    key: 'group:1',
    config: {
      mode: 'diving', infinite: false, sleepMs: 1, batchWindowMs: 99999999,
      triggers: { keywords: [' a ', '', 'b'], poke: 'yes', probability: 5, speakerIds: ['12', 'bad'] },
    },
  }), {}, url, sendJson);
  assert.equal(last().status, 200);
  const next = last().body.wakeConfig;
  assert.equal(next.mode, 'diving');
  assert.equal(next.infinite, false);
  assert.deepEqual(next.triggers.keywords, ['a', 'b']);
  assert.equal(next.triggers.poke, false);
  assert.equal(next.triggers.probability, 1);
  assert.deepEqual(next.triggers.speakerIds, ['12']);
  assert.equal(next.batchWindowMs, 3600000);
  assert.ok(Date.parse(next.sleepUntil) >= before + 4900, 'sleepMs 必须被 sleepMinMs clamp');
  assert.equal(state.st.wakeConfig, next);
  assert.equal(state.saveSocialV2Count, 1);
  assert.equal(state.wakeConfigUpdatedKeys.has('group:1'), true);
  assert.equal(state.wakeConfigMissCount.size, 0);
  assert.equal(state.st.pendingWakeTimer, null);
  assert.deepEqual(state.calls.find((c) => c[0] === 'cancelReply'), ['cancelReply', 'group:1']);
  assert.deepEqual(state.calls.find((c) => c[0] === 'setupSleep'), ['setupSleep', 'group:1']);
  assert.equal(last().body.readThroughSeq, 42);
  assert.deepEqual(last().body.wakeSafety, { safe: true });
}

// wake-config：active 强制 infinite + anyMessage
{
  const { routes, sendJson, last } = make();
  await routes.wakeConfig(req({ key: 'group:1', config: { mode: 'active' } }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.wakeConfig.infinite, true);
  assert.equal(last().body.wakeConfig.sleepUntil, null);
  assert.equal(last().body.wakeConfig.triggers.anyMessage, true);
}

// wake-config：无限期无触发条件 400
{
  const { routes, sendJson, last } = make();
  await routes.wakeConfig(req({
    key: 'group:1',
    config: { mode: 'diving', infinite: true, triggers: { keywords: [] } },
  }), {}, url, sendJson);
  assert.equal(last().status, 400);
  assert.match(last().body.error, /永眠/);
}

// wake-config：沉睡前观察拦截
{
  const { state, routes, sendJson, last } = make();
  state.sleeping = true;
  state.preSleepBlocked = true;
  await routes.wakeConfig(req({ key: 'group:1', config: { mode: 'diving', sleepMs: 10000 } }), {}, url, sendJson);
  assert.equal(last().status, 400);
  assert.equal(last().body.preSleepWaitMs, 300000);
  assert.ok(Number.isFinite(last().body.preSleepWaitRemainingMs));
}

// wake-config：throughSeq + markRead 计数
{
  const { state, routes, sendJson, last } = make();
  state.throughSeq = 5;
  await routes.wakeConfig(req({ key: 'group:1', config: { mode: 'diving', infinite: true, triggers: { atMention: true } } }), {}, url, sendJson);
  assert.equal(last().status, 200);
  assert.equal(last().body.markedCount, 3);
}

assert.throws(() => createSocialV2SessionRoutes({}), /缺少依赖/);

console.log('✓ test-bridge-social-v2-session-routes');
