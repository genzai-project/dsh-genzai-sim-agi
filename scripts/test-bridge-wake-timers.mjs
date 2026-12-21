#!/usr/bin/env node
/** 第三十七刀：wake 调度 / busy / 租约 / reply-check。 */
import assert from 'node:assert/strict';
import { createWakeTimerService } from '../src/bridge/wake-timers.js';

function make(overrides = {}) {
  const timers = [];
  const calls = [];
  const st = {
    pendingWakeTimer: null,
    pendingWakeReason: null,
    pendingWakeReasons: [],
    sleepTimer: null,
    replyCheckTimer: null,
    proactiveTimer: null,
    wakeConfig: { batchWindowMs: 1000 },
    recentMessages: [],
    unread: [],
    lastUnreadSeq: 0,
  };
  const state = { sessions: {} };
  const socialV2 = { paused: false, conversations: new Map([['group:1', st]]) };
  const promptQueues = new Map();
  const pendingWakeKeys = new Set();
  const deps = {
    getCfg: () => ({ socialV2: { enabled: true, autoReplyCheckMs: 1000, context: {} } }),
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => socialV2,
    getSocialV2State: () => st,
    getState: () => state,
    getPromptQueues: () => promptQueues,
    pendingWakeKeys, v2TurnStartAt: new Map(), collectors: new Map(), turnLeaseNoted: new Set(),
    TURN_BUSY_LEASE_MS: 60_000,
    sendWakePromptV2: async (key, reason) => calls.push(['wake', key, reason]),
    closureSuppressesWake: () => false,
    isSessionAllowedInCurrentMode: () => true,
    qqSendChannelStatus: () => ({ ok: true }),
    ensureWakeableV2: (s, opts) => calls.push(['ensure', opts.key]),
    log: (...a) => calls.push(['log', ...a]),
    setTimeout: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; },
    ...overrides,
  };
  return { svc: createWakeTimerService(deps), deps, st, state, socialV2, promptQueues, pendingWakeKeys, timers, calls };
}
const flush = (timers) => { const t = timers.find((x) => !x.cleared && !x.done); if (!t) return false; t.done = true; t.fn(); return true; };

// 租约
{
  const m = make();
  m.pendingWakeKeys.add('group:1');
  m.svc.armPendingWakeLease('group:1');
  assert.equal(m.timers[0].ms, 30 * 60 * 1000);
  flush(m.timers);
  assert.equal(m.pendingWakeKeys.has('group:1'), false);
  m.pendingWakeKeys.add('group:1');
  m.svc.armPendingWakeLease('group:1');
  m.svc.disarmPendingWakeLease('group:1');
  assert.equal(m.timers[1].cleared, true);
  m.pendingWakeKeys.add('group:1');
  m.svc.armPendingWakeLease('group:1');
  m.svc.clearAllPendingWakeLeases();
  assert.equal(m.pendingWakeKeys.has('group:1'), true);
}

// busy
{
  const m = make();
  assert.equal(m.svc.isConversationBusyV2('group:1', m.st), false);
  m.st.pendingWakeTimer = {};
  assert.equal(m.svc.isConversationBusyV2('group:1', m.st), true);
  assert.equal(m.svc.busyReasonV2('group:1', m.st), 'pendingWakeTimer');
  m.st.pendingWakeTimer = null;
  m.pendingWakeKeys.add('group:1');
  assert.equal(m.svc.isConversationBusyV2('group:1', m.st), true);
  assert.equal(m.svc.busyReasonV2('group:1', m.st), 'pendingWakeKey');
  m.pendingWakeKeys.clear();
  m.promptQueues.set('group:1', { running: true, queue: [] });
  assert.equal(m.svc.busyReasonV2('group:1', m.st), 'promptRunning');
  m.promptQueues.clear();
  m.state.sessions['group:1'] = 'sid';
  m.deps.v2TurnStartAt.set('sid', Date.now());
  assert.equal(m.svc.isConversationBusyV2('group:1', m.st), true);
  m.deps.v2TurnStartAt.set('sid', Date.now() - 120_000);
  m.deps.collectors.set('sid', {});
  assert.equal(m.svc.isConversationBusyV2('group:1', m.st), false);
  assert.equal(m.deps.turnLeaseNoted.has('sid'), true);
}

// reply check
{
  const m = make();
  m.svc.scheduleReplyCheckV2('group:1');
  assert.equal(m.timers[0].ms, 1000);
  flush(m.timers);
  await new Promise((r) => setImmediate(r));
  assert.equal(m.calls.some((c) => c[0] === 'wake' && c[2] === 'replyCheck'), true);
}

// schedule wake：batch + priority
{
  const m = make();
  m.svc.scheduleWakeV2('group:1', 'probability');
  assert.equal(m.timers[0].ms, 1000);
  m.st.pendingWakeTimer = m.timers[0];
  m.svc.scheduleWakeV2('group:1', 'atMention');
  assert.equal(m.st.pendingWakeReason, 'atMention');
  m.st.pendingWakeTimer.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(m.calls.some((c) => c[0] === 'wake' && c[2] === 'atMention'), true);
}

// busy 暂存
{
  const m = make();
  m.pendingWakeKeys.add('group:1');
  m.svc.scheduleWakeV2('group:1', 'question');
  assert.equal(m.st.pendingWakeReasons.length, 1);
  assert.equal(m.st.pendingWakeReasons[0].reason, 'question');
}

// busy 暂存：同一 seq 只留优先级最高的一条；旧 reason 过期丢弃
{
  const m = make();
  m.pendingWakeKeys.add('group:1');
  m.st.lastUnreadSeq = 7;
  m.svc.scheduleWakeV2('group:1', 'replyCheck');
  m.svc.scheduleWakeV2('group:1', 'question');
  assert.equal(m.st.pendingWakeReasons.length, 1);
  assert.equal(m.st.pendingWakeReasons[0].reason, 'question');
  m.st.lastUnreadSeq = 8;
  m.svc.scheduleWakeV2('group:1', 'atMention');
  assert.equal(m.st.pendingWakeReasons.length, 2);
  m.st.pendingWakeReasons.unshift({ reason: 'old', seq: 3, at: Date.now() - 16 * 60 * 1000 });
  m.svc.scheduleWakeV2('group:1', 'question');
  assert.equal(m.st.pendingWakeReasons.some((r) => r.reason === 'old'), false);
}

// replay
{
  const m = make();
  m.st.pendingWakeReasons = [{ reason: 'timeout' }];
  const r = m.svc.replayPendingWakeReasonsV2('group:1');
  assert.deepEqual(r, { reason: 'timeout', action: 'timer' });
  m.st.pendingWakeReasons = [{ reason: 'atMention', seq: 5 }];
  m.st.unread = [{ seq: 5 }];
  assert.equal(m.svc.replayPendingWakeReasonsV2('group:1').action, 'replayed');
  m.st.unread = [];
  m.st.pendingWakeReasons = [{ reason: 'atMention', seq: 5 }];
  assert.equal(m.svc.replayPendingWakeReasonsV2('group:1').action, 'skipped');
}

assert.equal(make().svc.isTimerWakeReason('timeout'), true);
assert.equal(make().svc.isTimerWakeReason('atMention'), false);
console.log('✓ test-bridge-wake-timers');
