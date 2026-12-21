#!/usr/bin/env node
/** 第三十九刀：prompt 串行队列 / 离线排队 / 唤醒门禁。 */
import assert from 'node:assert/strict';
import { createPromptService } from '../src/bridge/prompt.js';

function make(overrides = {}) {
  const state = { ready: true, mode: 'reserved2' };
  const st = { agentToken: 'tok', unread: [], pendingWakeReasons: [] };
  const promptQueues = new Map();
  const queued = new Map();
  const calls = [];
  const socialV2 = { paused: false, conversations: new Map([['group:1', st]]) };
  const deps = {
    getCfg: () => ({ socialV2: { enabled: true } }),
    getCurrentMode: () => state.mode,
    getDshReady: () => state.ready,
    getSocialV2: () => socialV2,
    getSocialV2State: () => st,
    getPromptQueues: () => promptQueues,
    getQueued: () => queued,
    isSessionAllowedInCurrentMode: () => true,
    pendingWakeKeys: new Set(),
    disarmPendingWakeLease: () => {},
    ensureSession: async () => 'sid',
    enqueueForRetry: (key, text, opts) => calls.push(['retry', key, text, opts]),
    buildWakePromptV2: (_key, _reason, extra) => ['WAKE_PROMPT', extra?.snapshotBlock, extra?.foldedBlock, extra?.historyBlock].filter(Boolean).join('\n\n'),
    buildContinuationPromptV2: (_key, _reason, extra) => ['CONTINUE', extra?.snapshotBlock].filter(Boolean).join('\n\n'),
    buildWakeSnapshotV2: () => ({ messages: [{ seq: 1 }], recent: [], folded: null }),
    wakeFoldedNoticeV2: () => '',
    noteModelMessagesV2: (s, messages) => calls.push(['note', messages.length]),
    canonicalV2Key: (k) => k,
    isCurrentSession: () => true,
    sessionWakeIds: new Map(), sessionCharacterIds: new Map(),
    getLastWakePromptMeta: () => ({ role: 1 }),
    contextTelemetry: { wake: (e) => calls.push(['telemetry', e.reason]) },
    resolveMediaList: async () => [],
    withSlangContext: (s) => s,
    withAlignmentContext: (k, s) => s,
    api: { sessions: { prompt: async (payload) => { calls.push(['prompt', payload]); return { result: { ok: true, value: {} } }; } } },
    sendToQQ: async () => {}, auditAndSend: async () => {}, mdToPlain: (s) => s,
    shouldAuditKey: () => false, SENSITIVE_RE: /SECRET/, log: (...a) => calls.push(['log', ...a]),
    readCurrentCharacter: () => null, QUEUE_MAX: 2, getSocial: () => ({ paused: false }),
    getState: () => ({ sessions: {} }), isSocialEnabled: () => false,
    socialState: () => ({}), enterActive: () => {}, leaveActive: () => {}, triggerActiveDurationExit: () => false,
    buildProactivePrompt: () => '', buildBatchPrompt: () => '', buildProbePrompt: () => '',
    currentRoleHint: () => '', buildContextBlock: () => '', appendSummary: () => {},
    ownerMessageTag: () => '', mediaHintFor: () => '', isMustReplyText: () => false,
    randInt: (a) => a, setInterval: () => ({ unref() {} }), clearInterval: () => {}, setTimeout: () => ({ unref() {} }),
    ...overrides,
  };
  return { svc: createPromptService(deps), deps, state, st, promptQueues, queued, calls };
}

// dsh 未就绪：入离线队
{
  const m = make();
  m.state.ready = false;
  const r = await m.svc.deliverPrompt('group:1', 'hello');
  assert.equal(r.queued, true);
  assert.equal(m.queued.get('group:1').length, 1);
  assert.equal(m.queued.get('group:1')[0].promptText, 'hello');
}

// 就绪：串行投递 + 队列清理
{
  const m = make();
  const r1 = m.svc.deliverPrompt('group:1', 'one');
  const r2 = m.svc.deliverPrompt('group:1', 'two');
  await Promise.all([r1, r2]);
  assert.equal(m.calls.filter((c) => c[0] === 'prompt').length, 2);
  assert.equal(m.promptQueues.size, 0);
  assert.equal(m.calls.filter((c) => c[0] === 'prompt')[0][1].content[0].text, 'one');
}

// 唤醒门禁：模式切换后跳过，不投递
{
  const m = make();
  m.state.mode = 'chat';
  const r = await m.svc.deliverPrompt('group:1', 'wake', { wakeReason: 'question' });
  assert.equal(r.skipped, true);
  assert.equal(m.calls.some((c) => c[0] === 'prompt'), false);
}

// 会话创建期间重置：重试入队
{
  const m = make({ ensureSession: async () => { throw new Error('会话创建期间已重置'); } });
  const r = await m.svc.deliverPrompt('group:1', 'retry');
  assert.equal(r.retried, true);
  assert.equal(m.calls.some((c) => c[0] === 'retry'), true);
}

// 唤醒成功：快照 + noteModelMessages + telemetry
{
  const m = make();
  const r = await m.svc.deliverPrompt('group:1', '', { wakeReason: 'question' });
  assert.equal(r.ok, true);
  assert.equal(m.calls.some((c) => c[0] === 'note' && c[1] === 1), true);
  assert.equal(m.calls.some((c) => c[0] === 'telemetry' && c[1] === 'question'), true);
  const prompt = m.calls.find((c) => c[0] === 'prompt')[1];
  assert.match(prompt.content[0].text, /本次消息快照/);
  assert.equal(prompt.content[0].text.includes('WAKE_PROMPT'), true);
}

// 子系统派单：投递层补【会话令牌】（QQ 发送工具否则全 403）
{
  const m = make();
  await m.svc.deliverPrompt('group:1', '主循环派单：发一条', { includeAgentToken: true });
  const prompt = m.calls.find((c) => c[0] === 'prompt')[1];
  assert.match(prompt.content[0].text, /【会话令牌】tok/);
  assert.match(prompt.content[0].text, /主循环派单：发一条/);
}

// 续聊：同一会话复用短提示词，不重发完整框架
{
  const m = make({ getState: () => ({ sessions: { 'group:1': 'sid' } }) });
  const r = await m.svc.deliverPrompt('group:1', '', { wakeReason: 'question' });
  assert.equal(r.ok, true);
  const prompt = m.calls.find((c) => c[0] === 'prompt')[1];
  assert.match(prompt.content[0].text, /CONTINUE/);
  assert.equal(prompt.content[0].text.includes('WAKE_PROMPT'), false, '续聊不应重发完整唤醒');
}

// 续聊开关关闭：回退完整唤醒
{
  const m = make({ getState: () => ({ sessions: { 'group:1': 'sid' } }), getCfg: () => ({ socialV2: { enabled: true, continuationPrompt: false } }) });
  await m.svc.deliverPrompt('group:1', '', { wakeReason: 'question' });
  const prompt = m.calls.find((c) => c[0] === 'prompt')[1];
  assert.match(prompt.content[0].text, /WAKE_PROMPT/);
}

// P39-R7：交接块只发一次，发出成功后清 pending。
{
  const m = make({
    prepareQqHandoff: async () => ({ summary: '上一段在回群消息', fromSession: 'old-sid' }),
    clearQqHandoff: (key) => m?.calls?.push(['clear-handoff', key]),
  });
  const r = await m.svc.deliverPrompt('group:1', 'hello');
  assert.equal(r.ok, true);
  const prompt = m.calls.find((c) => c[0] === 'prompt')[1];
  assert.match(prompt.content[0].text, /【上一段交接】/);
  assert.match(prompt.content[0].text, /上一段在回群消息/);
  assert.equal(m.calls.filter((c) => c[0] === 'clear-handoff').length, 1);
}

// P39-R7：到提醒线只加一句提醒，不换会话。
{
  const m = make({ prepareQqHandoff: async () => ({ nudge: '【上下文】约 31 万' }) });
  await m.svc.deliverPrompt('group:1', 'hello');
  const prompt = m.calls.find((c) => c[0] === 'prompt')[1];
  assert.match(prompt.content[0].text, /【上下文】约 31 万/);
}

console.log('✓ test-bridge-prompt-queue');
