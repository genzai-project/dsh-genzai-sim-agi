#!/usr/bin/env node
/**
 * P45-R4：复用旧主会话启动时清 inbox（cancel → state/updateQueue remove → resume）。
 * DSH 的 cancel 保留 inbox，所以清队列必须走 updateQueue；只清 next-turn（queued）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createSubsystemSessionManager } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/sessions.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function localDay(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function readAudit(characterDir) {
  try {
    return fs.readFileSync(path.join(characterDir, 'subsystems', 'audit.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-inbox-'));
const character = { id: 'char-test', name: '测试', dir };
const saved = 'genzai-main-char-test';
const order = [];
const removed = [];
const prompted = [];
const archived = [];

const ctx = {
  get(name) {
    if (name === 'workspaceController') {
      return {
        create: async () => ({ workspaceId: 'ws-1' }),
        rename: async () => ({}),
        archiveSession: async ({ sessionId }) => { archived.push(sessionId); },
      };
    }
    if (name === 'sessionController') {
      return {
        inspect: async (id) => { if (id !== saved) throw new Error('unknown'); return { ok: true }; },
        create: async () => ({}),
        rename: async () => ({}),
        selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async (payload) => {
          order.push('prompt');
          prompted.push(String(payload.content?.[0]?.text ?? ''));
          return { ok: true, value: {} };
        },
        cancel: async () => { order.push('cancel'); return { accepted: true }; },
        state: async () => {
          order.push('state');
          return {
            queue: [
              { id: 'q1', placement: 'queued', content: [] },
              { id: 'q2', placement: 'queued', content: [] },
              { id: 's1', placement: 'steering', content: [] },
            ],
          };
        },
        updateQueue: async ({ itemId }) => { order.push(`remove:${itemId}`); removed.push(itemId); return { accepted: true }; },
      };
    }
    return null;
  },
};

patchSubsystemState(dir, character.id, (state) => {
  state.sessions = { main: saved, mainCharacter: character.id };
  state.mainBootstrapped = saved;
  state.mainSessionToolGen = TOOL_GENERATION;
  return state;
});

const sup = createSubsystemSupervisor({
  ctx,
  dshHome: dir,
  workRoot: dir,
  readQqConfig: () => ({
    config: {
      subsystems: { main: { enabled: true } },
      dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
    },
  }),
  readCurrentCharacter: () => character,
  characterPaths: () => ({ dir, innerState: path.join(dir, 'inner-state.json') }),
  pluginLog: () => {},
  bridgeStatus: async () => ({ running: true }),
  startBridge: null,
  getSchedulerStatus: () => ({ running: false }),
  tokenBudget: null,
  innerStateService: {
    snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
    appendHandoffThought: () => ({ ok: true }),
  },
});

try {
  await sup.reconcile();
  ok(sup.status().main.sessionId === saved, '复用旧主会话');
  ok(order.includes('cancel') && order.includes('state'), '启动先 cancel 再读队列');
  ok(order.indexOf('cancel') === 0, 'cancel 是第一个动作（清 inbox 前先停旧回合）', order.join(' → '));
  ok(order.indexOf('state') < order.indexOf('prompt'), '清队列在读队列之后、resume 之前', order.join(' → '));
  ok(removed.join(',') === 'q1,q2', '只 remove next-turn（queued），不动 steering', removed.join(','));
  ok(prompted.some((t) => t.length > 0), '清完后仍投 resume prompt');
  const audit = fs.readFileSync(path.join(dir, 'subsystems', 'audit.jsonl'), 'utf8');
  ok(audit.includes('main-inbox-cleared') && audit.includes('"count":2'), '审计 main-inbox-cleared count=2');
  const state = readSubsystemState(dir, character.id);
  ok(state.sessions.main === saved, '会话映射不变');
  // P52-R15：resume 投递成功后状态归位（真机曾停在 resuming/mainPromptDay 12-01）。
  ok(Number(state.lastMainPromptAt) > 0, 'resume 回写 lastMainPromptAt');
  ok(state.mainPromptDay === localDay(), `resume 回写 mainPromptDay（${state.mainPromptDay}）`);
  ok(Number(state.mainPromptCount) === 1, `resume 回写 mainPromptCount=1（实际 ${state.mainPromptCount}）`);
  ok(state.lastMainTrigger === 'resume', `resume 回写 lastMainTrigger（${state.lastMainTrigger}）`);
  ok(Number(state.mainWaitingSince) === 0, 'resume 清 mainWaitingSince');
  ok(state.kernel.phase === 'waiting', `resume 后 kernel.phase=waiting（实际 ${state.kernel.phase}）`);
  ok(Number(state.kernel.heartbeatAt) > Date.now(), 'resume 后 kernel.heartbeatAt 重置到未来');

  // ── P52-R15：clearInbox 防御 throwIfAborted / undefined / API 形状变化 ──
  // 直接 mock sessionController：state 必须收到 AbortSignal（真机 throwIfAborted 的根因）。
  let sawSignal = false;
  const signalCtx = {
    get(name) {
      if (name !== 'sessionController') return null;
      return {
        state: async (request, signal) => {
          sawSignal = request?.sessionId === 's-1' && typeof signal?.throwIfAborted === 'function';
          return { queue: [] };
        },
        updateQueue: async () => ({ accepted: true }),
      };
    },
  };
  const signalMgr = createSubsystemSessionManager({ ctx: signalCtx, dshHome: dir });
  const emptyInbox = await signalMgr.clearInbox('s-1');
  ok(emptyInbox.ok === true && emptyInbox.cleared === 0, '空队列返回 ok/cleared=0', JSON.stringify(emptyInbox));
  ok(sawSignal, 'state 调用带 AbortSignal（不再 undefined.throwIfAborted）');

  const throwingCtx = {
    get(name) {
      if (name !== 'sessionController') return null;
      return {
        state: async () => {
          throw new Error("Cannot read properties of undefined (reading 'throwIfAborted')");
        },
        updateQueue: async () => ({ accepted: true }),
      };
    },
  };
  const throwingMgr = createSubsystemSessionManager({ ctx: throwingCtx, dshHome: dir });
  const thrown = await throwingMgr.clearInbox('s-2');
  ok(thrown.ok === false, 'state 抛 throwIfAborted 时 clearInbox 返回失败');
  ok(thrown.code === 'SESSION_INBOX_STATE', `失败带 SESSION_INBOX_STATE（实际 ${thrown.code}）`, JSON.stringify(thrown));
  ok(/throwIfAborted/.test(String(thrown.error)), '失败信息保留原始错误，供审计');

  // API 形状变化：state 不可用 / inbox 投影（next-turn）。都只返回 code，不抛。
  const apiMissingCtx = { get(name) { return name === 'sessionController' ? { state: 'nope', updateQueue: async () => ({}) } : null; } };
  const apiMissing = await createSubsystemSessionManager({ ctx: apiMissingCtx }).clearInbox('s-3');
  ok(apiMissing.ok === false && apiMissing.code === 'SESSION_INBOX_API', `state 形状变化 → SESSION_INBOX_API（${apiMissing.code}）`);

  const projectionRemoved = [];
  const projectionCtx = {
    get(name) {
      if (name !== 'sessionController') return null;
      return {
        state: async () => ({
          inbox: {
            'next-turn': [{ id: 'q-next' }],
            'next-step': [{ id: 'q-step' }],
          },
        }),
        updateQueue: async ({ itemId }) => { projectionRemoved.push(itemId); return { accepted: true }; },
      };
    },
  };
  const projection = await createSubsystemSessionManager({ ctx: projectionCtx }).clearInbox('s-4');
  ok(projection.ok === true && projection.cleared === 1, 'inbox 投影形状可识别', JSON.stringify(projection));
  ok(projectionRemoved.join(',') === 'q-next', '只清 next-turn，不动 next-step', projectionRemoved.join(','));

  // ── 真机形状：startMain 遇到 state 抛 throwIfAborted 时只记录，不阻塞 resume ──
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-inbox-throw-'));
  const character2 = { id: 'char-throw', name: '测试2', dir: dir2 };
  const saved2 = 'genzai-main-char-throw';
  const prompted2 = [];
  patchSubsystemState(dir2, character2.id, (next) => {
    next.sessions = { main: saved2, mainCharacter: character2.id };
    next.mainBootstrapped = saved2;
    next.mainSessionToolGen = TOOL_GENERATION;
    return next;
  });
  const ctx2 = {
    get(name) {
      if (name === 'workspaceController') {
        return {
          create: async () => ({ workspaceId: 'ws-2' }),
          rename: async () => ({}),
          archiveSession: async () => ({}),
        };
      }
      if (name === 'sessionController') {
        return {
          inspect: async (id) => { if (id !== saved2) throw new Error('unknown'); return { ok: true }; },
          create: async () => ({}),
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async ({ content }) => { prompted2.push(String(content?.[0]?.text ?? '')); return { ok: true }; },
          cancel: async () => ({ accepted: true }),
          state: async () => { throw new Error("Cannot read properties of undefined (reading 'throwIfAborted')"); },
          updateQueue: async () => ({ accepted: true }),
        };
      }
      return null;
    },
  };
  const sup2 = createSubsystemSupervisor({
    ctx: ctx2,
    dshHome: dir2,
    workRoot: dir2,
    readQqConfig: () => ({
      config: {
        subsystems: { main: { enabled: true } },
        dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    }),
    readCurrentCharacter: () => character2,
    characterPaths: () => ({ dir: dir2, innerState: path.join(dir2, 'inner-state.json') }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: null,
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
  });
  try {
    await sup2.reconcile();
    ok(prompted2.length === 1, `inbox 清失败仍投 resume（实际 ${prompted2.length} 次）`);
    const audit2 = readAudit(dir2);
    const failedRow = audit2.find((row) => row.action === 'main-inbox-clear-failed');
    ok(Boolean(failedRow), '审计保留 main-inbox-clear-failed');
    ok(/throwIfAborted/.test(String(failedRow?.error ?? '')), '审计保留原始 throwIfAborted 错误');
    ok(failedRow?.code === 'SESSION_INBOX_STATE', `审计带失败 code（${failedRow?.code}）`);
    ok(audit2.some((row) => row.action === 'main-resume'), '失败后仍有 main-resume 审计');
    const st2 = readSubsystemState(dir2, character2.id);
    ok(Number(st2.lastMainPromptAt) > 0, '失败后仍回写 lastMainPromptAt');
    ok(st2.mainPromptDay === localDay(), `失败后仍回写 mainPromptDay（${st2.mainPromptDay}）`);
    ok(Number(st2.mainPromptCount) === 1, `失败后仍回写 mainPromptCount（${st2.mainPromptCount}）`);
    ok(st2.lastMainTrigger === 'resume', `失败后 lastMainTrigger=resume（${st2.lastMainTrigger}）`);
    ok(Number(st2.mainWaitingSince) === 0, '失败后清 mainWaitingSince');
    ok(st2.kernel.phase === 'waiting', `失败后 kernel.phase=waiting（${st2.kernel.phase}）`);
    ok(Number(st2.kernel.heartbeatAt) > 0, '失败后 kernel.heartbeatAt 已重置');
    ok(sup2.status().main.running === true, '失败后主循环仍在跑');
  } finally {
    try { sup2.stop('test-end'); } catch {}
    try { fs.rmSync(dir2, { recursive: true, force: true }); } catch {}
  }
} finally {
  try { sup.stop('test-end'); } catch {}
  fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-main-inbox-cleanup 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-inbox-cleanup 通过');
