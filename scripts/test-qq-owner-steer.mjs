#!/usr/bin/env node
/**
 * P45-R4：QQ 主人私聊 steer。
 * - 运行中/空闲都走 mode:'steer'（空闲开新回合）；
 * - steer 不可用回退 queue 一次 + 审计 qq-steer-fallback；
 * - 运行中不写 pendingWakeReasons；运行中到达由 wake-timers 直接插话；
 * - 群聊保持 mode:'queue' + 旧 pending。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptService } from '../src/bridge/prompt.js';
import { createWakeTimerService } from '../src/bridge/wake-timers.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-qq-steer-'));
const OWNER_KEY = 'private:10001';
const baseCfg = {
  ownerQQ: '10001',
  kernel: { steerQq: true, spinePrompt: true, spinePlatforms: ['main', 'qq'] },
  socialV2: { enabled: true },
  // 本测试专测旧 steer 兼容路径；按日手册的新行为由 test-prompt-daily / 端到端入口覆盖。
  promptDaily: { enabled: false },
};

function makePrompt(overrides = {}) {
  const state = { ready: true, mode: 'reserved2' };
  const st = { agentToken: 'tok', unread: [], pendingWakeReasons: [], lastUnreadSeq: 0 };
  const promptQueues = new Map();
  const queued = new Map();
  const calls = [];
  const socialV2 = { paused: false, conversations: new Map() };
  const deps = {
    getCfg: () => overrides.cfg ?? baseCfg,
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
    enqueueForRetry: () => {},
    buildWakePromptV2: () => 'WAKE_PROMPT',
    buildContinuationPromptV2: () => 'CONTINUE_PROMPT',
    buildWakeSnapshotV2: () => ({ messages: [{ seq: 1, sender: '主人', text: '在吗' }], recent: [], folded: null }),
    wakeFoldedNoticeV2: () => '',
    noteModelMessagesV2: () => {},
    canonicalV2Key: (k) => k,
    isCurrentSession: () => true,
    sessionWakeIds: new Map(), sessionCharacterIds: new Map(),
    getLastWakePromptMeta: () => ({}),
    contextTelemetry: { wake: () => {} },
    resolveMediaList: async () => [],
    withSlangContext: (s) => s,
    withAlignmentContext: (_k, s) => s,
    api: { sessions: { prompt: async (payload) => { calls.push(payload); return { result: { ok: true, value: {} } }; } } },
    sendToQQ: async () => {}, auditAndSend: async () => {}, mdToPlain: (s) => s,
    shouldAuditKey: () => false, SENSITIVE_RE: /SECRET/, log: (...a) => calls.push(['log', ...a]),
    readCurrentCharacter: () => ({ id: 'char-x', dir }), QUEUE_MAX: 20, getSocial: () => ({ paused: false }),
    getState: () => ({ sessions: { [OWNER_KEY]: 'sid', 'group:1': 'sid-g' } }), isSocialEnabled: () => false,
    socialState: () => ({}), enterActive: () => {}, leaveActive: () => {}, triggerActiveDurationExit: () => false,
    buildProactivePrompt: () => '', buildBatchPrompt: () => '', buildProbePrompt: () => '',
    currentRoleHint: () => '', buildContextBlock: () => '', appendSummary: () => {},
    ownerMessageTag: () => '', mediaHintFor: () => '', isMustReplyText: () => false,
    randInt: (a) => a, setInterval: () => ({ unref() {} }), clearInterval: () => {}, setTimeout: () => ({ unref() {} }),
    ...overrides.deps,
  };
  return { svc: createPromptService(deps), st, calls, promptQueues, state, socialV2 };
}

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 1) 运行中：steer 短事件块；无 pending
{
  const m = makePrompt();
  m.st.pendingWakeReasons.push({ reason: 'old-tick', seq: 0 });
  const r = await m.svc.deliverPrompt(OWNER_KEY, '', { wakeReason: 'private' });
  const call = m.calls.find((c) => c && c.mode);
  ok(r.ok === true && r.mode === 'steer', '运行中 owner 私聊走 steer', JSON.stringify(r));
  ok(call.mode === 'steer', 'DSH prompt 带 mode=steer');
  const text = call.content[0].text;
  ok(text.includes('【新消息 · 插话】'), 'steer 是短事件块');
  ok(text.includes('【消息快照】') && text.includes('在吗'), 'steer 带消息快照');
  ok(text.includes('回 / 等 / 收尾'), 'steer 告诉模型回/等/收尾');
  ok(text.includes('【必读清单】'), 'steer 带必读清单');
  ok(text.includes('【语言模式】'), 'steer 带语言模式');
  ok(text.includes('【表达】'), 'steer 带表达');
  ok(text.length <= 1000, `steer ≤1000 字（${text.length}）`);
  ok(m.st.pendingWakeReasons.length === 1, '投递层不写 pending（旧 pending 由 wake-timers 清）');
  ok(text.includes('1)') || text.includes('1.'), '清单前 3 条是编号行，不是 fallback');
}

// 2) 空闲：同一会话继续用 steer 开新回合
{
  const m = makePrompt();
  const r = await m.svc.deliverPrompt(OWNER_KEY, '', { wakeReason: 'private' });
  ok(r.ok === true && r.mode === 'steer', '空闲 owner 私聊也用 steer（开新回合）');
}

// 3) steer 不可用：回退 queue 一次 + 审计，消息不丢
{
  let n = 0;
  const m = makePrompt({
    deps: {
      api: {
        sessions: {
          prompt: async (payload) => {
            m.calls.push(payload);
            n += 1;
            if (n === 1 && payload.mode === 'steer') {
              return { result: { ok: false, error: { code: 'session/steer-unavailable', message: 'current turn no longer accepts steering' } } };
            }
            return { result: { ok: true, value: {} } };
          },
        },
      },
    },
  });
  const r = await m.svc.deliverPrompt(OWNER_KEY, '', { wakeReason: 'private' });
  ok(r.ok === true && r.mode === 'queue', 'steer 不可用回退 queue', JSON.stringify(r));
  ok(m.calls.filter((c) => c && c.mode).length === 2, '只重试一次');
  ok(m.calls.some((c) => c && c.mode === 'queue' && c.content[0].text.includes('【新消息 · 插话】')), '回退后正文仍是同一条事件块');
  const audit = fs.readFileSync(path.join(dir, 'subsystems', 'audit.jsonl'), 'utf8');
  ok(audit.includes('qq-steer-fallback') && audit.includes('session/steer-unavailable'), '审计记 qq-steer-fallback');
}

// 4) 群聊：仍旧 queue，不写 steer
{
  const m = makePrompt({ deps: { getState: () => ({ sessions: { [OWNER_KEY]: 'sid', 'group:1': 'sid' } }) } });
  const r = await m.svc.deliverPrompt('group:1', '', { wakeReason: 'atMention' });
  const call = m.calls.find((c) => c && c.mode);
  ok(r.ok === true && r.mode === 'queue', '群聊仍 queue');
  ok(call.mode === 'queue' && call.content[0].text === 'CONTINUE_PROMPT', '群聊不生成 steer 事件块');
}

// 5) wake-timers：运行中不写 pending，直接排 8 秒后 steer；群聊保持旧 pending
function makeTimers(ownerKey) {
  const st = { pendingWakeReasons: [], unread: [{ seq: 1 }], lastUnreadSeq: 1, wakeConfig: { batchWindowMs: 8000 } };
  const timers = [];
  const sent = [];
  const cfg = { ...baseCfg, socialV2: { enabled: true, wake: { batchWindowMs: 8000 } } };
  const svc = createWakeTimerService({
    getCfg: () => cfg,
    getCurrentMode: () => 'reserved2',
    getSocialV2: () => ({ paused: false, conversations: new Map() }),
    getSocialV2State: () => st,
    getState: () => ({ sessions: { [ownerKey]: 'sid' } }),
    getPromptQueues: () => new Map(),
    pendingWakeKeys: new Set(),
    v2TurnStartAt: new Map([['sid', Date.now()]]),
    collectors: new Map(),
    turnLeaseNoted: new Set(),
    TURN_BUSY_LEASE_MS: 600000,
    sendWakePromptV2: async (key, reason) => { sent.push([key, reason]); },
    closureSuppressesWake: () => false,
    isSessionAllowedInCurrentMode: () => true,
    qqSendChannelStatus: () => ({ ok: true }),
    ensureWakeableV2: () => {},
    log: () => {},
    setTimeout: (fn) => { timers.push(fn); return { unref() {} }; },
    clearTimeout: () => {},
  });
  return { svc, st, timers, sent };
}
{
  const m = makeTimers(OWNER_KEY);
  m.st.pendingWakeReasons.push({ reason: 'old-tick', seq: 0 });
  m.svc.scheduleWakeV2(OWNER_KEY, 'private');
  ok(m.st.pendingWakeReasons.length === 0, '运行中 owner 私聊不写 pending（旧 pending 清掉）');
  ok(m.timers.length === 1, 'owner 私聊排合并窗口后插话');
  m.timers[0]();
  ok(m.sent.length === 1 && m.sent[0][0] === OWNER_KEY, '合并窗口到点直接 steer（不经 pending 回放）');
}
{
  const m = makeTimers('group:1');
  m.svc.scheduleWakeV2('group:1', 'atMention');
  ok(m.st.pendingWakeReasons.length === 1, '群聊运行中仍写 pending（旧行为）');
  ok(m.timers.length === 0, '群聊繁忙不排插话');
}

// 6) replay：owner 旧 pending 不回放；群聊照旧
{
  const m = makeTimers(OWNER_KEY);
  m.st.pendingWakeReasons.push({ reason: 'timeout', seq: 1 });
  const r = m.svc.replayPendingWakeReasonsV2(OWNER_KEY);
  ok(r?.action === 'cleared' && m.st.pendingWakeReasons.length === 0, 'owner 旧 pending 清掉不回放');
  const g = makeTimers('group:1');
  g.st.pendingWakeReasons.push({ reason: 'timeout', seq: 1 });
  const gr = g.svc.replayPendingWakeReasonsV2('group:1');
  ok(gr?.action === 'timer', '群聊 pending 仍按旧逻辑回放');
}

fs.rmSync(dir, { recursive: true, force: true });

if (failures) {
  console.error(`\n❌ test-qq-owner-steer 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-owner-steer 通过');
