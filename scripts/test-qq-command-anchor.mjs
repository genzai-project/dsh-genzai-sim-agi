#!/usr/bin/env node
/**
 * P45-R4：主循环派给 owner private 的命令 prompt 前置短锚点。
 * 只认 includeAgentToken 且无 wakeReason 的派单路径；群聊/别人私聊不加，命令内容不改。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPromptService } from '../src/bridge/prompt.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p45-qq-anchor-'));
const cfg = {
  ownerQQ: '10001',
  kernel: { steerQq: true },
  socialV2: { enabled: true },
};

function make(overrides = {}) {
  const promptQueues = new Map();
  const calls = [];
  const deps = {
    getCfg: () => overrides.cfg ?? cfg,
    getCurrentMode: () => 'reserved2',
    getDshReady: () => true,
    getSocialV2: () => ({ paused: false, conversations: new Map() }),
    getSocialV2State: () => ({ agentToken: 'tok', unread: [] }),
    getPromptQueues: () => promptQueues,
    getQueued: () => new Map(),
    isSessionAllowedInCurrentMode: () => true,
    pendingWakeKeys: new Set(),
    disarmPendingWakeLease: () => {},
    ensureSession: async () => 'sid',
    enqueueForRetry: () => {},
    buildWakePromptV2: () => 'WAKE', buildContinuationPromptV2: () => 'CONTINUE',
    buildWakeSnapshotV2: () => null, wakeFoldedNoticeV2: () => '', noteModelMessagesV2: () => {},
    canonicalV2Key: (k) => k, isCurrentSession: () => true,
    sessionWakeIds: new Map(), sessionCharacterIds: new Map(), getLastWakePromptMeta: () => ({}),
    contextTelemetry: { wake: () => {} }, resolveMediaList: async () => [],
    withAlignmentContext: (_k, s) => s,
    api: { sessions: { prompt: async (payload) => { calls.push(payload); return { result: { ok: true, value: {} } }; } } },
    sendToQQ: async () => {}, auditAndSend: async () => {}, mdToPlain: (s) => s,
    shouldAuditKey: () => false, SENSITIVE_RE: /SECRET/, log: () => {},
    readCurrentCharacter: () => ({ id: 'char-x', dir }), QUEUE_MAX: 20,
    getSocial: () => ({ paused: false }), getState: () => ({ sessions: {} }), isSocialEnabled: () => false,
    socialState: () => ({}), enterActive: () => {}, leaveActive: () => {}, triggerActiveDurationExit: () => false,
    buildProactivePrompt: () => '', buildBatchPrompt: () => '', buildProbePrompt: () => '',
    currentRoleHint: () => '', buildContextBlock: () => '', appendSummary: () => {},
    ownerMessageTag: () => '', mediaHintFor: () => '', isMustReplyText: () => false,
    randInt: (a) => a, setInterval: () => ({ unref() {} }), clearInterval: () => {}, setTimeout: () => ({ unref() {} }),
  };
  return { svc: createPromptService(deps), calls };
}

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

try {
  const commandText = '【主循环派给 QQ 的任务】cmd-1\n【任务】给主人发一句晚安';
  const owner = make();
  const r = await owner.svc.deliverPrompt('private:10001', commandText, { includeAgentToken: true });
  const text = owner.calls[0].content[0].text;
  ok(r.ok === true, 'owner 命令 prompt 投递成功');
  ok(text.includes('【会话令牌】tok'), '令牌仍在最前');
  ok(text.includes('【先看这些】'), '命令 prompt 前置三锚点');
  ok(text.includes('【语言模式】'), '锚点带语言模式');
  ok(text.includes('【表达】') && text.includes('像聊天，不像汇报'), '锚点带“像聊天不像汇报”');
  ok(/1[).、]/.test(text) && /2[).、]/.test(text) && /3[).、]/.test(text), '锚点带清单前 3 条');
  ok(text.includes(commandText), '命令内容原样保留');
  ok(text.indexOf('【先看这些】') < text.indexOf('【主循环派给 QQ 的任务】'), '锚点在命令前');

  const group = make();
  await group.svc.deliverPrompt('group:1', commandText, { includeAgentToken: true });
  const gtext = group.calls[0].content[0].text;
  ok(!gtext.includes('【先看这些】'), '群聊命令 prompt 不加锚点（旧行为）');
  ok(gtext.includes(commandText), '群聊命令内容不变');

  const other = make();
  await other.svc.deliverPrompt('private:20002', commandText, { includeAgentToken: true });
  ok(!other.calls[0].content[0].text.includes('【先看这些】'), '别人私聊不加锚点');

  // 唤醒路径不加命令锚点（已有短续聊/唤醒自己的锚点）
  const wake = make();
  await wake.svc.deliverPrompt('private:10001', '', { wakeReason: 'private', includeAgentToken: true });
  ok(!wake.calls[0].content[0].text.includes('【先看这些】'), '唤醒路径不重复加命令锚点');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-qq-command-anchor 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-qq-command-anchor 通过');
