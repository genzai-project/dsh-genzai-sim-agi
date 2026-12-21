// P75-S4-R9：调用方（main-control / paint）对齐 DSH rc.4 返回的实际 sessionId，日志/审计口径诚实。
// 隔离假控制器（无 inspect；state 为 rc.4 被动读），不读真实数据、不启服务。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';
import { createCommand, dispatchCommand } from '../src/subsystems/commands.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-rc4-callers-'));
const notFound = (id) => Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' });
const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError', code: 'ABORT_ERR' });

function makeRc4Ctx({ stateImpl, createImpl, calls = [] } = {}) {
  const controller = {
    create: async (req) => { calls.push(['create', req.sessionId]); return createImpl ? createImpl(req) : { sessionId: req.sessionId, agentPreset: req.agentPreset }; },
    rename: async (req) => { calls.push(['rename', req.sessionId]); return { title: req.title, seq: 1 }; },
    selectModel: async (req) => { calls.push(['selectModel', req.sessionId]); return { selected: req }; },
    prompt: async (req) => { calls.push(['prompt', req.sessionId, String(req.content?.[0]?.text ?? '').slice(0, 24)]); return { accepted: true }; },
    cancel: async (req) => { calls.push(['cancel', req?.sessionId || '']); return {}; },
    updateQueue: async () => ({ accepted: true }),
    state: async (req, signal) => { calls.push(['state', req.sessionId, Boolean(signal)]); return stateImpl(req.sessionId, signal); },
  };
  const workspaceController = {
    create: async () => ({ workspaceId: 'ws-1' }),
    rename: async () => ({}),
    delete: async () => ({}),
    archiveSession: async ({ sessionId }) => { calls.push(['archive', sessionId]); return { ok: true }; },
  };
  return {
    calls,
    sessionController: controller,
    workspaceController,
    get: (name) => (name === 'sessionController' ? controller : name === 'workspaceController' ? workspaceController : null),
  };
}

function mainHarness(dir, ctx, logs) {
  return createSubsystemSupervisor({
    ctx,
    dshHome: dir,
    workRoot: dir,
    readQqConfig: () => ({
      config: {
        admin: { displayName: '主人' },
        subsystems: { main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } },
        dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
      },
    }),
    readCurrentCharacter: () => ({ id: 'char-test', name: '测试', dir }),
    characterPaths: () => ({ dir, innerState: path.join(dir, 'inner-state.json') }),
    pluginLog: (m) => logs.push(String(m)),
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: null,
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      appendHandoffThought: () => ({ ok: true }),
    },
  });
}

// ── A. main 首启（新 id，无 inspect）+ 宿主另铸 actualId → 状态/日志/prompt/rename 全用 actualId ──
{
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'main-adopt-'));
  const actualId = 'session-main-adopted-0001';
  const calls = []; const logs = [];
  const ctx = makeRc4Ctx({
    calls,
    stateImpl: async (id) => { throw notFound(id); },
    createImpl: async (req) => ({ sessionId: actualId, agentPreset: req.agentPreset }),
  });
  const sup = mainHarness(dir, ctx, logs);
  try {
    await sup.reconcile();
    const st = readSubsystemState(dir, 'char-test');
    ok(sup.status().main.sessionId === actualId, 'main 首启被另铸：status.main.sessionId = actualId');
    ok(st.sessions?.main === actualId, 'main 首启被另铸：state.sessions.main = actualId');
    ok(st.mainBootstrapped === actualId, 'main 首启被另铸：state.mainBootstrapped = actualId（旧请求 id 不落状态）');
    ok(calls.filter(([k]) => k === 'rename').every(([, id]) => id === actualId) && calls.some(([k]) => k === 'rename'), 'main 首启被另铸：rename 只对 actualId');
    const prompts = calls.filter(([k]) => k === 'prompt');
    ok(prompts.length === 1 && prompts[0][1] === actualId, 'main 首启被另铸：prompt 发往 actualId');
    ok(calls.filter(([k]) => k === 'state').length === 1, 'main 首启：rc.4 存在性探测只 1 次 state（不再 5×300ms inspect 重试）');
    ok(!calls.some(([k, id]) => k === 'create' && !String(id).startsWith('genzai-main-')), 'main 首启：create 只带 GENZAI 请求 id，不向误铸壳发 prompt');
  } finally { try { sup.stop('test-end'); } catch {} }
}

// ── B. main 恢复（有 saved 会话、同代际 → inherited=true）+ state 命中 → create 0 次；就说“复活已有会话” ──
{
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'main-resume-exists-'));
  const savedId = 'genzai-main-char-test-resumed';
  patchSubsystemState(dir, 'char-test', (state) => {
    state.sessions = { ...(state.sessions && typeof state.sessions === 'object' ? state.sessions : {}), main: savedId, mainCharacter: 'char-test' };
    state.mainSessionToolGen = TOOL_GENERATION;
    state.mainBootstrapped = savedId; // 已引导过 → 恢复路径走短续接（resume）
    return state;
  });
  const calls = []; const logs = [];
  const ctx = makeRc4Ctx({ calls, stateImpl: async () => ({ cursor: 88, active: false, running: false, queue: [], pendingInput: [] }) });
  const sup = mainHarness(dir, ctx, logs);
  try {
    await sup.reconcile();
    ok(calls.filter(([k]) => k === 'create').length === 0, 'main 恢复+存在：create 0 次（不铸壳）');
    const prompts = calls.filter(([k]) => k === 'prompt');
    ok(prompts.length === 1 && prompts[0][1] === savedId, 'main 恢复+存在：prompt 仍发旧 id');
    ok(sup.status().main.sessionId === savedId && readSubsystemState(dir, 'char-test').sessions.main === savedId, 'main 恢复+存在：状态仍是旧 id');
    ok(logs.some((l) => l.includes('主循环会话已就绪') && l.includes('复活已有会话') && l.includes(savedId)), 'main 恢复+存在：日志说“复活已有会话”（有 DSH 证据）');
    ok(!logs.some((l) => l.includes('沿用已有会话')), 'main 恢复+存在：不出现中性“沿用”文案');
  } finally { try { sup.stop('test-end'); } catch {} }
}

// ── C. main 恢复 + state 超时（未知）→ create 0 次；日志用中性“沿用已有会话”，不说“复活” ──
{
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'main-resume-unknown-'));
  const savedId = 'genzai-main-char-test-unknown';
  patchSubsystemState(dir, 'char-test', (state) => {
    state.sessions = { ...(state.sessions && typeof state.sessions === 'object' ? state.sessions : {}), main: savedId, mainCharacter: 'char-test' };
    state.mainSessionToolGen = TOOL_GENERATION;
    state.mainBootstrapped = savedId; // 已引导过 → 恢复路径走短续接（resume）
    return state;
  });
  const calls = []; const logs = [];
  const ctx = makeRc4Ctx({ calls, stateImpl: async () => { throw timeoutErr(); } });
  const sup = mainHarness(dir, ctx, logs);
  try {
    await sup.reconcile();
    ok(calls.filter(([k]) => k === 'create').length === 0, 'main 恢复+未知：create 0 次（未知也按复用）');
    const prompts = calls.filter(([k]) => k === 'prompt');
    ok(prompts.length === 1 && prompts[0][1] === savedId, 'main 恢复+未知：prompt 仍发旧 id');
    ok(logs.some((l) => l.includes('主循环会话已就绪') && l.includes('沿用已有会话') && !l.includes('复活已有会话')), 'main 恢复+未知：日志用中性“沿用已有会话”，不冒充复活');
  } finally { try { sup.stop('test-end'); } catch {} }
}

// ── D. paint 派单（新 id，无 inspect）+ 宿主另铸 actualId → prompt/state/status 全用 actualId，且只 create 一次 ──
{
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'paint-adopt-'));
  const chDir = path.join(dir, 'character');
  fs.mkdirSync(chDir, { recursive: true });
  const actualId = 'session-paint-adopted-0004';
  const calls = []; const logs = [];
  const ctx = makeRc4Ctx({
    calls,
    stateImpl: async (id) => { throw notFound(id); },
    // 只有 paint 的请求被另铸成 actualId；若 reconcile 顺带启动 main，给它一个别的 id，互不干扰
    createImpl: async (req) => ({ sessionId: req.agentPreset === 'genzai-paint' ? actualId : 'session-main-adopted-other', agentPreset: req.agentPreset }),
  });
  const config = {
    admin: { displayName: '主人' },
    subsystems: { main: { enabled: false }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: true, model: '', effort: '' } },
  };
  const sup = createSubsystemSupervisor({
    ctx,
    dshHome: dir,
    workRoot: dir,
    readQqConfig: () => ({ config }),
    readCurrentCharacter: () => ({ id: 'c1', name: '小测', dir: chDir }),
    characterPaths: () => ({ dir: chDir }),
    pluginLog: (m) => logs.push(String(m)),
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    getSchedulerStatus: () => ({ running: false }),
    currentDshUrl: () => 'http://127.0.0.1:1',
  });
  try {
    const created = createCommand(chDir, { target: 'paint', goal: '画一只猫', payload: { kind: 'image', prompt: '猫' } }, { by: 'main', characterId: 'c1' });
    ok(created.ok === true && dispatchCommand(chDir, created.command.id, { by: 'main' }).ok === true, 'paint：建单并派发');
    await sup.reconcile();
    const st = readSubsystemState(chDir, 'c1');
    ok(sup.status().paint.running === true, 'paint 被另铸：仍在跑');
    ok(st.sessions?.paint === actualId && st.paintPrimedSession === actualId, 'paint 被另铸：state.sessions.paint/paintPrimedSession = actualId');
    ok(sup.status().paint.sessionId === actualId, 'paint 被另铸：runtime.paint.sessionId = actualId');
    const prompts = calls.filter(([k, id]) => k === 'prompt' && id === actualId);
    ok(prompts.length === 1, 'paint 被另铸：prompt 发往 actualId（不向旧请求 id 发）');
    ok(!calls.some(([k, id]) => k === 'prompt' && String(id).startsWith('genzai-paint-')), 'paint 被另铸：没有任何 prompt 发往旧请求 id');
    const selects = calls.filter(([k, id]) => k === 'selectModel' && id === actualId);
    ok(selects.length === 1, 'paint 被另铸：selectModel 也用 actualId');
    ok(calls.filter(([k, id]) => k === 'create' && id === 'genzai-paint-c1-g3').length === 1, 'paint：只 create 一次（请求 id 一次）');
    ok(logs.some((l) => l.includes('画画会话以 DSH 实际返回 id 为准')), 'paint 被另铸：有明确日志');
    const before = calls.filter(([k]) => k === 'prompt').length;
    await sup.reconcile();
    ok(calls.filter(([k]) => k === 'prompt').length === before, 'paint：已在跑时下一轮不重复投');
  } finally { try { sup.stop('test-end'); } catch {} }
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-subsystem-session-adopt-callers 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-subsystem-session-adopt-callers 通过');
