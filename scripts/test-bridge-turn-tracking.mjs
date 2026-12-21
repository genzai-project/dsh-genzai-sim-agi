#!/usr/bin/env node
/** 第三十五刀：turn 跟踪与回合止血。 */
import assert from 'node:assert/strict';
import { createTurnService, isFailedTurnReason } from '../src/bridge/turn.js';

// 2026-11-11 群唤醒 invalid JSON：失败/中止回合不做无行动计数、不发收尾提醒。
// 否则坏回合会被再补一条提醒，坏第二次。
assert.equal(isFailedTurnReason('error'), true);
assert.equal(isFailedTurnReason('aborted'), true);
assert.equal(isFailedTurnReason('completed'), false);
assert.equal(isFailedTurnReason(undefined), false);

function make(overrides = {}) {
  const calls = [];
  const collectors = new Map();
  const turnGuard = {
    begin: (sid) => calls.push(['begin', sid]),
    end: (sid) => calls.push(['end', sid]),
    get: () => ({ sid: 1 }),
    noteStep: () => null,
    noteToolError: () => null,
    noteBudgetExhausted: () => null,
  };
  const deps = {
    collectors, v2TurnStartAt: new Map(), turnLeaseNoted: new Set(), toolCallNames: new Map(),
    pendingSendToolCalls: new Map(), sendToolSucceededSessions: new Set(), turnGuard,
    gateEvents: { record: (e) => calls.push(['gate', e]) },
    bridgeDailyUsage: () => ({}), bridgeBudgetLimits: () => ({}), evaluateBudget: () => ({ blocked: false }),
    api: { cancelTurn: async (sid) => calls.push(['cancelTurn', sid]) },
    recordSessionSnapshot: () => {}, recordSessionUsage: () => {},
    reverse: new Map(), sessionWakeIds: new Map(), sessionCharacterIds: new Map(), contextTelemetry: { ingestEvent: () => {} },
    isCurrentSession: () => true,
    createTurnCollector: () => ({ push: () => null, size: () => 1 }),
    learnerSessions: new Set(), learnerCollectors: new Map(), learnerWaiters: new Map(),
    getSlangLearnerSessionId: () => '',
    sanitizeToolArgs: (x) => x, appendToolLog: () => {}, isSendToolName: () => false,
    getSocialV2State: () => ({ wakeConfig: {} }), resetWakeConfigV2: () => {}, saveSocialV2State: () => {},
    social: { silentTurns: new Map(), exitingSessions: new Set() }, socialState: () => ({ phase: 'idle' }),    planSocialTimeline: () => ({ main: ['x'] }), lastSendSucceeded: () => true, shouldBlockSilentReply: () => false,
    isSocialEnabled: () => false, pendingProactiveAt: new Map(), isSilentMarker: () => false,
    silentTurns: new Map(),
    SILENT_MARKER: '[SILENT]',
    SILENT_TURN_TIMEOUT_MS: 1000, pendingWakeKeys: new Set(), wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(), wakeConfigMissCount: new Map(), ensureWakeableV2: () => {},
    armPendingWakeLease: () => {}, disarmPendingWakeLease: () => {}, clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }), buildWakeReminderPromptV2: () => 'reminder',
    replayPendingWakeReasonsV2: () => {}, notePurposeTurnEnded: () => {},
    sendToQQ: async (key, text) => calls.push(['send', key, text]), sendBurstToQQ: async () => {},
    sendGroupWithAt: async () => {}, appendActivity: () => {}, mdToPlain: (s) => s,
    log: (...a) => calls.push(['log', ...a]), shouldAuditKey: () => false, SENSITIVE_RE: /SECRET/,
    KNOWN_AGENT_TOKENS: new Set(), registerPending: async () => {}, cancelPendingEntry: async () => {},
    activeWaits: new Set(), getCfg: () => ({ socialV2: {} }), getCurrentMode: () => 'chat', sleep: async () => {},
    ...overrides,
  };
  return { service: createTurnService(deps), calls, collectors, turnGuard, deps };
}

// trackTurnEvent：只 turn/start 建 collector；空壳 turn/end 清状态
{
  const m = make();
  m.deps.createTurnCollector = () => ({ push: () => null, size: () => 1 });
  m.service.trackTurnEvent('s1', { type: 'assistant/message', data: {} });
  assert.equal(m.collectors.has('s1'), false, '迟到事件不能建 collector');
  m.service.trackTurnEvent('s1', { type: 'turn/start', data: {} });
  assert.equal(m.collectors.has('s1'), true);
  m.deps.v2TurnStartAt.set('s1', 1);
  m.deps.turnLeaseNoted.add('s1');
  m.collectors.get('s1').size = () => 0;
  const r = m.service.trackTurnEvent('s1', { type: 'turn/end', data: {} });
  assert.equal(r.ended, null);
  assert.equal(m.collectors.has('s1'), false);
  assert.equal(m.deps.v2TurnStartAt.has('s1'), false);
  assert.equal(m.deps.turnLeaseNoted.has('s1'), false);
}

// guardTurnEvent：turn/start/end 与步数止血
{
  const m = make();
  m.service.guardTurnEvent('s1', 'group:1', { type: 'turn/start' });
  assert.equal(m.calls.some((c) => c[0] === 'begin'), true);
  m.service.guardTurnEvent('s1', 'group:1', { type: 'turn/end' });
  assert.equal(m.calls.some((c) => c[0] === 'end'), true);
  m.deps.turnGuard.noteStep = () => ({ code: 'TURN_STEP_LIMIT', reason: '步数超限' });
  const stopped = m.service.guardTurnEvent('s1', 'group:1', { type: 'tool/call', data: {} });
  assert.equal(stopped, true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(m.calls.some((c) => c[0] === 'gate'), true);
  assert.equal(m.calls.some((c) => c[0] === 'cancelTurn'), true);
  assert.equal(m.calls.some((c) => c[0] === 'send' && c[1] === 'group:1'), true);
}

// guardTurnEvent：tool/result 重复错误
{
  const m = make();
  m.deps.turnGuard.noteToolError = () => ({ code: 'TURN_REPEATED_TOOL_ERROR', reason: '重复错误' });
  m.deps.toolCallNames.set('s1', new Map([['c1', 'qq_send_message']]));
  const stopped = m.service.guardTurnEvent('s1', 'group:1', {
    type: 'tool/result', data: { message: { isError: true, content: [{ text: 'boom' }], source: { callId: 'c1' } } },
  });
  assert.equal(stopped, true);
}

console.log('✓ test-bridge-turn-tracking');
