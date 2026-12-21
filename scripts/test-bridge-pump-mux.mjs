#!/usr/bin/env node
/** 第三十五刀：pumpMux 帧路由（snapshot / turn / question / approval / finally 清理）。 */
import assert from 'node:assert/strict';
import { createTurnService } from '../src/bridge/turn.js';

const frames = [
  { payload: { type: 'session/snapshot', sessionId: 's1', snapshot: { messages: [] } } },
  { payload: { type: 'session/event', sessionId: 's1', event: { type: 'turn/start', data: {} } } },
  { payload: { type: 'session/event', sessionId: 's1', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '你好' }] } } } } },
  { payload: { type: 'session/event', sessionId: 's1', event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
  { payload: { type: 'question/requested', sessionId: 's1', rpcId: 'r1', clientId: 'c1', eventId: 'e1', questions: [{ id: 'q1', question: '好吗' }] } },
  { payload: { type: 'approval/requested', sessionId: 's1', rpcId: 'r2', clientId: 'c2', eventId: 'e2', toolName: 'qq_send_message', reason: '测试' } },
];

function make({ modeRef = { value: 'reserved2' }, frameList = frames } = {}) {
  const calls = [];
  const collectors = new Map();
  const reverse = new Map([['s1', 'group:1']]);
  const pendingWakeKeys = new Set(['group:1']);
  const activeWaits = new Set(['group:1']);
  const turnGuard = { begin: () => {}, end: () => {}, get: () => ({ sid: 1 }), noteStep: () => null, noteToolError: () => null, noteBudgetExhausted: () => null };
  const sessionWakeIds = new Map([['s1', 'wake-1']]);
  const sessionCharacterIds = new Map([['s1', 'char-1']]);
  const service = createTurnService({
    collectors, v2TurnStartAt: new Map(), turnLeaseNoted: new Set(), toolCallNames: new Map(),
    pendingSendToolCalls: new Map(), sendToolSucceededSessions: new Set(), turnGuard,
    gateEvents: { record: () => {} }, bridgeDailyUsage: () => ({}), bridgeBudgetLimits: () => ({}), evaluateBudget: () => ({ blocked: false }),
    api: {
      eventTransport: 'mux',
      events: {
        mux: async function* () {
          // 帧可以是对象，也可以是「返回帧的函数」：后者用来在同一事件流内切换模式。
          for (const item of frameList) yield typeof item === 'function' ? item() : item;
          throw new Error('stream down');
        },
      },
      respond: async () => ({}),
      cancelTurn: async () => {},
    },
    recordSessionSnapshot: (...a) => calls.push(['snapshot', ...a]),
    recordSessionUsage: (...a) => calls.push(['usage', ...a]),
    reverse, sessionWakeIds, sessionCharacterIds, contextTelemetry: { ingestEvent: () => {} },
    isCurrentSession: () => true,
    createTurnCollector: () => ({ push: (e) => e.type === 'turn/end' ? { text: '你好', reason: { kind: 'completed' } } : null, size: () => 1 }),
    learnerSessions: new Set(), learnerCollectors: new Map(), learnerWaiters: new Map(),
    getSlangLearnerSessionId: () => '',
    sanitizeToolArgs: (x) => x, appendToolLog: () => {}, isSendToolName: () => false,
    getSocialV2State: () => ({ wakeConfig: {}, lastActionAt: 0 }), resetWakeConfigV2: () => {}, saveSocialV2State: () => {},
    social: { silentTurns: new Map(), exitingSessions: new Set() }, socialState: () => ({ phase: 'idle' }),
    planSocialTimeline: () => ({ main: ['x'] }), lastSendSucceeded: () => true, shouldBlockSilentReply: () => false,
    isSocialEnabled: () => false, pendingProactiveAt: new Map(), isSilentMarker: () => false,
    SILENT_MARKER: '[SILENT]',
    silentTurns: new Map(),
    SILENT_TURN_TIMEOUT_MS: 1000, pendingWakeKeys, wakeConfigUpdatedKeys: new Set(), markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(), ensureWakeableV2: () => {}, armPendingWakeLease: () => {},
    disarmPendingWakeLease: () => {}, clearAllPendingWakeLeases: () => calls.push(['clearLeases']),
    deliverPrompt: async () => ({ ok: true }), buildWakeReminderPromptV2: () => 'reminder',
    replayPendingWakeReasonsV2: () => {}, notePurposeTurnEnded: () => {},
    sendToQQ: async (key, text) => calls.push(['send', key, text]), sendBurstToQQ: async () => {},
    sendGroupWithAt: async () => {}, appendActivity: () => {}, mdToPlain: (s) => s,
    log: (...a) => calls.push(['log', ...a]), shouldAuditKey: () => false, SENSITIVE_RE: /SECRET/,
    KNOWN_AGENT_TOKENS: new Set(),
    registerPending: async (key, entry) => calls.push(['pending', key, entry.kind]),
    cancelPendingEntry: async () => {}, activeWaits,
    getCfg: () => ({ socialV2: {} }), getCurrentMode: () => modeRef.value,
    sleep: async () => { throw new Error('STOP'); },
  });
  return { service, calls, collectors, reverse, pendingWakeKeys, activeWaits, sessionWakeIds, sessionCharacterIds };
}

const m = make();
await assert.rejects(() => m.service.pumpMux(), /STOP/);
assert.equal(m.calls.some((c) => c[0] === 'snapshot'), true, 'snapshot 必须记账');
assert.equal(m.calls.some((c) => c[0] === 'usage'), true, 'session/event 必须记账');
assert.equal(m.calls.some((c) => c[0] === 'send' && String(c[2]).includes('你好')), false, 'reserved2 下回合文本不自动转发（必须用工具）');
assert.equal(m.calls.some((c) => c[0] === 'log' && String(c[1]).includes('AI 内部输出')), true, 'reserved2 下应记录为「AI 内部输出」');
assert.equal(m.calls.some((c) => c[0] === 'pending' && c[2] === 'question'), true, '提问必须注册 pending');
assert.equal(m.calls.some((c) => c[0] === 'pending' && c[2] === 'approval'), true, '审批必须注册 pending');
assert.equal(m.collectors.size, 0, 'finally 必须清 collector');
assert.equal(m.pendingWakeKeys.size, 0, 'finally 必须清 pendingWakeKeys');
assert.equal(m.activeWaits.size, 0, 'finally 必须清 activeWaits');
assert.equal(m.calls.some((c) => c[0] === 'clearLeases'), true);
// S3：事件流中断后，按会话的唤醒/角色归属表也要清空（否则慢性泄漏）。
assert.equal(m.sessionWakeIds.size, 0, '重连清理必须清 sessionWakeIds');
assert.equal(m.sessionCharacterIds.size, 0, '重连清理必须清 sessionCharacterIds');

// H-3：运行模式已固定 reserved2（R3）；回合文本一律只记「AI 内部输出」，不自动转发。

console.log('✓ test-bridge-pump-mux');
