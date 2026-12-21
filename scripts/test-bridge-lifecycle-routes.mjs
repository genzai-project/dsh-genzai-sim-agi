#!/usr/bin/env node
/** 第三十二刀：mode / session reset / workspace reset / restart。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLifecycleRoutes } from '../src/bridge/routes/lifecycle.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-lifecycle-'));
const activity = path.join(tmp, 'activity.log');
fs.writeFileSync(activity, 'old\n', 'utf8');

function make(overrides = {}) {
  const calls = [];
  const state = {
    currentMode: 'reserved2',
    lastMode: 'reserved2',
    preset: 'old',
    sessions: { 'group:1': 'session-1' },
    sessionPolicies: { 'group:1': { policy: true } },
    conversations: new Map([['group:1', { wakeConfig: {} }]]),
    updateError: null,
    listItems: [],
  };
  const maps = {
    modelAppliedSessions: new Map([['session-1', 1]]),
    modelAppliedKeys: new Map([['session-1', 1]]),
    seenForwardIds: new Map([['group:1', new Set(['m'])] ]),
    sessionPromises: new Map([['group:1', Promise.resolve()]]),
    reverse: new Map([['session-1', 'group:1']]),
    collectors: new Map([['session-1', {}]]),
    sendToolSucceededSessions: new Set(['session-1']),
    pendingSendToolCalls: new Map([['session-1', new Set()]]),
    v2TurnStartAt: new Map([['session-1', 1]]),
    turnLeaseNoted: new Set(['session-1']),
    toolCallNames: new Map([['session-1', new Map()]]),
    pending: new Map([['group:1', { timer: null }]]),
    queued: new Map([['group:1', []]]),
    queuedHintAt: new Map([['group:1', 1]]),
    slangWindows: new Map([['group:1', []]]),
    slangExtractionCooldowns: new Map([['group:1', 1]]),
    slangSubmitTimes: new Map([['group:1', [1]]]),
    pendingWakeKeys: new Set(['group:1']),
    wakeConfigUpdatedKeys: new Set(['group:1']),
    markReadCalledKeys: new Set(['group:1']),
    wakeConfigMissCount: new Map([['group:1', 1]]),
  };
  const social = {
    recentMessages: new Map([['group:1', []]]), pendingSummaries: new Map(), states: new Map(),
    silentContext: new Map(), silentTurns: new Set(), exitingSessions: new Set(),
  };
  const routes = createLifecycleRoutes({
    readBody: async (req) => req.body ?? '',
    STATE_DIR: tmp, path,
    api: {
      settings: { update: async () => { if (state.updateError) throw new Error('dsh down'); return { ok: true }; } },
      stopSessionWork: async (sid) => calls.push(['stopSessionWork', sid]),
      workspace: { archiveSession: async ({ sessionId }) => calls.push(['archiveSession', sessionId]) },
      sessions: { list: async () => ({ items: state.listItems }) },
    },
    unwrap: (value) => value,
    log: (line) => calls.push(['log', line]),
    clearAllSocialV2Timers: () => calls.push(['clearAllV2Timers']),
    clearSocialV2Timers: (key) => calls.push(['clearV2', key]),
    drainAllPromptQueues: (msg) => calls.push(['drainAll', msg]),
    drainPromptQueue: (key, msg) => calls.push(['drain', key, msg]),
    getSocialV2: () => ({ conversations: state.conversations }),
    getState: () => state,
    bumpSessionEpoch: () => calls.push(['bumpEpoch']),
    getModelAppliedSessions: () => maps.modelAppliedSessions,
    getModelAppliedKeys: () => maps.modelAppliedKeys,
    getSeenForwardIds: () => maps.seenForwardIds,
    sessionPromises: maps.sessionPromises, reverse: maps.reverse, collectors: maps.collectors,
    sendToolSucceededSessions: maps.sendToolSucceededSessions,
    pendingSendToolCalls: maps.pendingSendToolCalls, v2TurnStartAt: maps.v2TurnStartAt,
    turnLeaseNoted: maps.turnLeaseNoted, toolCallNames: maps.toolCallNames,
    pending: maps.pending, cancelPendingEntry: async (entry) => calls.push(['cancelPending', entry]),
    queued: maps.queued, queuedHintAt: maps.queuedHintAt,
    social, messageMediaStore: new Map([['group:1', []]]),
    slangWindows: maps.slangWindows, slangExtractionCooldowns: maps.slangExtractionCooldowns,
    slangSubmitTimes: maps.slangSubmitTimes,
    cancelSocialTimers: (key) => calls.push(['cancelSocial', key]),
    cancelAllSocialTimers: () => calls.push(['cancelAllSocial']),
    pendingWakeKeys: maps.pendingWakeKeys, wakeConfigUpdatedKeys: maps.wakeConfigUpdatedKeys,
    markReadCalledKeys: maps.markReadCalledKeys, wakeConfigMissCount: maps.wakeConfigMissCount,
    forgetAgentToken: (key) => calls.push(['forgetToken', key]),
    saveSocialV2State: () => calls.push(['saveSocialV2']),
    saveState: () => calls.push(['saveState']),
    withTimeout: async (p) => p, DSH_CONTROL_TIMEOUT_MS: 100,
    CONVERSATION_TOKENS: new Map([['group:1', 't']]), KNOWN_AGENT_TOKENS: new Set(['t']),
    fs, ACTIVITY_LOG: activity,
    releaseLock: () => calls.push(['releaseLock']),
    scheduleRestart: (fn) => { calls.push(['scheduleRestart']); fn(); },
    exit: (code) => calls.push(['exit', code]),
    ...overrides,
  });
  const sendJson = (body, status = 200) => calls.push(['json', body, status]);
  const last = () => [...calls].reverse().find((c) => c[0] === 'json');
  return { routes, calls, state, maps, social, sendJson, last };
}

assert.throws(() => createLifecycleRoutes({}), /缺少依赖/);

// mode（P55-R3 起只读：不写盘、不改运行态）
{
  const m = make();
  const before = JSON.stringify(m.state);
  await m.routes.mode({ body: { mode: 'reserved2', closedAgentPreset: 'p' } }, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 200);
  assert.equal(m.last()[1].mode, 'reserved2');
  assert.equal(m.last()[1].readonly, true);
  assert.equal(m.calls.some((c) => c[0] === 'writeJson' || c[0] === 'setCurrentMode' || c[0] === 'setPreset'), false,
    '只读端点不得写盘/改模式/preset');
  assert.equal(JSON.stringify(m.state), before, '只读端点不得改运行态');

  await m.routes.mode({ body: { mode: 'simulation' } }, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 200, 'simulation 是 reserved2 的历史拼写，仍返回只读成功');
  assert.equal(JSON.stringify(m.state), before, 'simulation 也不得写盘');

  for (const mode of ['chat', 'reserved', 'closed-agent']) {
    await m.routes.mode({ body: { mode } }, {}, {}, m.sendJson);
    assert.equal(m.last()[2], 409, `${mode} 已退役`);
    assert.equal(m.last()[1].code, 'MODE_RETIRED');
  }
  await m.routes.mode({ body: { mode: 'nope' } }, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 400);
  assert.equal(m.last()[1].code, 'MODE_INVALID');
  await m.routes.mode({ body: {} }, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 400, '缺省也不接受');
  assert.equal(JSON.stringify(m.state), before, '退役/非法模式都不能改运行态');
}

// session reset
{
  const m = make();
  await m.routes.sessionReset({ body: { key: 'group:missing' } }, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 404);
  await m.routes.sessionReset({ body: { key: 'group:1' } }, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 200);
  assert.equal(m.state.sessions['group:1'], undefined);
  assert.equal(m.state.sessionPolicies['group:1'], undefined);
  assert.equal(m.calls.some((c) => c[0] === 'bumpEpoch'), true);
  assert.equal(m.calls.some((c) => c[0] === 'stopSessionWork' && c[1] === 'session-1'), true);
  assert.equal(m.calls.some((c) => c[0] === 'archiveSession'), true);
  assert.equal(m.calls.filter((c) => c[0] === 'saveState').length, 1);
}

// workspace reset：只处理 state 下根会话
{
  const m = make();
  m.state.listItems = [
    { sessionId: 'root-in', cwd: path.join(tmp, 'child') },
    { sessionId: 'root-out', cwd: path.join(os.tmpdir(), 'outside') },
    { sessionId: 'sub', cwd: path.join(tmp, 'child'), parentSessionId: 'root-in' },
  ];
  await m.routes.workspaceReset({}, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 200);
  assert.equal(m.calls.filter((c) => c[0] === 'stopSessionWork').length, 1);
  assert.equal(m.calls.filter((c) => c[0] === 'archiveSession').length, 1);
  assert.equal(m.calls.some((c) => c[0] === 'clearAllV2Timers'), true);
  assert.equal(m.calls.some((c) => c[0] === 'drainAll'), true);
  assert.equal(fs.readFileSync(activity, 'utf8'), '');
  assert.deepEqual(m.state.sessions, {});
}

// restart：先响应，再保存/释放锁/退出
{
  const m = make();
  await m.routes.restart({}, {}, {}, m.sendJson);
  assert.equal(m.last()[2], 200);
  assert.equal(m.calls.some((c) => c[0] === 'saveState'), true);
  assert.equal(m.calls.some((c) => c[0] === 'saveSocialV2'), true);
  assert.equal(m.calls.some((c) => c[0] === 'releaseLock'), true);
  assert.equal(m.calls.some((c) => c[0] === 'exit' && c[1] === 0), true);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('✓ test-bridge-lifecycle-routes');
