#!/usr/bin/env node
/**
 * R-4 回归：AI 选择静默（[SILENT]）不许拆掉 DSH 事件流。
 *
 * 2026-11-27 诊断 R-4：turn.js:385 的日志模板用了 SILENT_MARKER，但 :19 的依赖解构
 * 没有它、bridge.js 的 createTurnService(...) 也没传 —— AI 每次"潜水"都抛
 * ReferenceError，被 pumpMux 的 catch 吞成"事件流中断"，finally 又把全部回合状态
 * （collector / 唤醒租约 / 等待）清空并退避重连。纯静态可证，且高频。
 *
 * 这里用真实 createTurnService + stub 依赖跑一条含静默回合的事件流，钉四件事：
 *   1) 静默回合不抛错，日志里有标记（不是"事件流中断"）；
 *   2) 静默回合不往 QQ 发任何东西；
 *   3) 同一事件流里紧跟着的正常回合仍能发出（流没被拆）；
 *   4) 漏注入 SILENT_MARKER 时创建服务就 fail-fast，而不是运行时才踩雷。
 */
import assert from 'node:assert/strict';
import { createTurnService } from '../src/bridge/turn.js';

const SILENT = '[SILENT]';

function framesFor(sessionId, text) {
  return [
    { payload: { type: 'session/event', sessionId, event: { type: 'turn/start', data: {} } } },
    {
      payload: {
        type: 'session/event', sessionId,
        event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } },
      },
    },
    { payload: { type: 'session/event', sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } } },
  ];
}

function make({ frameList } = {}) {
  const calls = [];
  const collectors = new Map();
  const reverse = new Map([['s1', 'group:1'], ['s2', 'group:2']]);
  const turnGuard = {
    begin: () => {}, end: () => {}, get: () => ({ sid: 1 }),
    noteStep: () => null, noteToolError: () => null, noteBudgetExhausted: () => null,
  };
  const deps = {
    collectors, v2TurnStartAt: new Map(), turnLeaseNoted: new Set(), toolCallNames: new Map(),
    pendingSendToolCalls: new Map(), sendToolSucceededSessions: new Set(), turnGuard,
    gateEvents: { record: () => {} }, bridgeDailyUsage: () => ({}), bridgeBudgetLimits: () => ({}),
    evaluateBudget: () => ({ blocked: false }),
    api: {
      eventTransport: 'mux',
      events: {
        mux: async function* () {
          // 正常关闭（服务端主动断开）：pumpMux 应该走到"事件流已结束"，而不是 catch 里。
          for (const frame of frameList) yield frame;
          return;
        },
      },
      respond: async () => ({}),
      cancelTurn: async () => {},
    },
    recordSessionSnapshot: () => {}, recordSessionUsage: () => {},
    reverse, sessionWakeIds: new Map(), sessionCharacterIds: new Map(), contextTelemetry: { ingestEvent: () => {} },
    isCurrentSession: () => true,
    // 真 collector 的最小行为：累积 assistant 文本，turn/end 时交给 pumpMux。
    createTurnCollector: () => {
      let text = '';
      let ended = null;
      return {
        push(event) {
          if (event?.type === 'assistant/message') {
            const content = event.data?.message?.content ?? [];
            text += content.map((part) => String(part?.text ?? '')).join('');
          }
          if (event?.type === 'turn/end') {
            ended = { text, reason: event.data?.reason ?? { kind: 'completed' } };
            return ended;
          }
          return null;
        },
        size: () => (ended ? 0 : 1),
      };
    },
    sanitizeToolArgs: (x) => x, appendToolLog: () => {}, isSendToolName: () => false,
    getSocialV2State: () => ({ wakeConfig: {} }), resetWakeConfigV2: () => {}, saveSocialV2State: () => {},
    social: { silentTurns: new Map(), exitingSessions: new Set() }, socialState: () => ({ phase: 'idle' }),
    planSocialTimeline: () => ({ main: ['x'] }), lastSendSucceeded: () => true, shouldBlockSilentReply: () => false,
    isSocialEnabled: () => false,
    isSilentMarker: (text) => /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim()),
    SILENT_MARKER: SILENT,
    silentTurns: new Map(),
    SILENT_TURN_TIMEOUT_MS: 1000, pendingWakeKeys: new Set(), wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(), wakeConfigMissCount: new Map(), ensureWakeableV2: () => {},
    armPendingWakeLease: () => {}, disarmPendingWakeLease: () => {}, clearAllPendingWakeLeases: () => {},
    deliverPrompt: async () => ({ ok: true }), buildWakeReminderPromptV2: () => 'reminder',
    replayPendingWakeReasonsV2: () => {},
    sendToQQ: async (key, text) => calls.push(['send', key, text]), sendBurstToQQ: async () => {},
    sendGroupWithAt: async () => {}, appendActivity: () => {}, mdToPlain: (s) => s,
    log: (...args) => calls.push(['log', ...args]), shouldAuditKey: () => false, SENSITIVE_RE: /SECRET/,
    KNOWN_AGENT_TOKENS: new Set(), registerPending: async () => {}, cancelPendingEntry: async () => {},
    activeWaits: new Set(), getCfg: () => ({ socialV2: {} }), getCurrentMode: () => 'reserved2',
    sleep: async () => { throw new Error('STOP'); },
  };
  return { service: createTurnService(deps), deps, calls, collectors };
}

// 1) 静默回合 + 同一事件流里的正常回合
{
  const m = make({ frameList: [...framesFor('s1', SILENT), ...framesFor('s2', '你好')] });
  await assert.rejects(() => m.service.pumpMux(), /STOP/);

  const logs = m.calls.filter((call) => call[0] === 'log').map((call) => call[1]).map(String);
  assert.equal(
    logs.some((line) => line.includes('事件流中断')),
    false,
    `静默回合不能把事件流拆掉（日志：${logs.filter((line) => line.includes('中断')).join(' / ')}）`,
  );
  assert.equal(
    logs.some((line) => line.includes('AI 选择静默') && line.includes(SILENT) && line.includes('group:1')),
    true,
    '静默回合必须记一行带标记的日志（不是靠抛错静音的）',
  );
  assert.equal(logs.some((line) => line.includes('DSH 事件流已结束')), true, '流应正常读到结束，而不是被异常打断');

  const sends = m.calls.filter((call) => call[0] === 'send');
  assert.equal(sends.some((call) => call[1] === 'group:1'), false, '静默回合不能往 QQ 发东西');
  // R4 起运行模式固定 reserved2：回合文本不自动转发（AI 必须用发送工具），只记内部输出。
  assert.equal(sends.length, 0, 'reserved2 下事件流不会自动转发任何回合文本');
  const internal = m.calls.filter((call) => call[0] === 'log').map((call) => String(call[1]));
  assert.equal(internal.some((line) => line.includes('AI 内部输出') && line.includes('group:2')), true,
    '静默之后事件流必须继续可用，下一个正常回合记为「AI 内部输出」');
}

// 2) fail-fast：漏注入 SILENT_MARKER 在 createTurnService 就报错
{
  const m = make({ frameList: [] });
  delete m.deps.SILENT_MARKER;
  assert.throws(() => createTurnService(m.deps), /缺少依赖 SILENT_MARKER/);
}

console.log('✓ test-bridge-turn-silent');
