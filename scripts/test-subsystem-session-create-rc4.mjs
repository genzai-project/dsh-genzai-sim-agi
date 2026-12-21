// P75-S4-R9：DSH 0.3.0-rc.4 的 session/create 语义适配回归（隔离假控制器，不读真实数据/不启服务）。
//
// 背景：rc.4 没有 sessionController.inspect；session/create 的 sessionId 是“可复用的空白草稿，或不存在时的新 id”，
// 对已存在且开过回合的旧会话会另铸 session-<uuid> 并通过返回值 sessionId 告知（可能 ≠ 请求 id）。
// 旧的 ensureSession 丢掉返回值、无 inspect 必 create → 每次恢复/派单多铸一个 4 事件空壳。
// 本测试钉住新契约：存在/未知的旧会话绝不 create；新 id 采用返回值；旧 id 被另铸→归档本次误铸壳并明确失败。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  bootstrapDecision, createSubsystemSessionManager, isSessionNotFoundError,
} from '../plugins/dsh-genzai-sim-agi/lib/subsystems/sessions.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-rc4-session-'));
const ws = path.join(tmpBase, 'agents');
const notFound = (id) => Object.assign(new Error(`session "${id}" not found`), { code: 'session/not-found' });
const timeoutErr = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError', code: 'ABORT_ERR' });

function makeHarness({
  hasInspect = false, inspectImpl = null, stateImpl = null, createImpl = null,
  projectionsImpl = null, archiveImpl = null, known = new Set(),
} = {}) {
  const calls = { inspect: [], state: [], create: [], rename: [], selectModel: [], prompt: [], projections: [], archive: [] };
  const controller = {
    create: async (req) => {
      calls.create.push(req);
      if (createImpl) return createImpl(req);
      // 默认模拟 rc.4：不存在 → 用请求 id 新建（返回同名）；已存在且 blank → 复用；已存在非 blank → 另铸
      if (!known.has(req.sessionId)) { known.add(req.sessionId); return { sessionId: req.sessionId, agentPreset: req.agentPreset }; }
      return { sessionId: `session-minted-${calls.create.length}`, agentPreset: req.agentPreset };
    },
    rename: async (req) => { calls.rename.push(req); return { title: req.title, seq: 1 }; },
    selectModel: async (req) => { calls.selectModel.push(req); return { selected: req }; },
    prompt: async (req) => { calls.prompt.push(req); return { accepted: true }; },
    cancel: async () => ({}),
    updateQueue: async () => ({ accepted: true }),
  };
  if (hasInspect) controller.inspect = async (id) => { calls.inspect.push(id); return inspectImpl ? inspectImpl(id) : { ok: true }; };
  if (stateImpl) controller.state = async (req, signal) => { calls.state.push({ id: req.sessionId, hasSignal: Boolean(signal) }); return stateImpl(req.sessionId, signal); };
  if (projectionsImpl) controller.projections = async (req, signal) => { calls.projections.push({ id: req.sessionId, hasSignal: Boolean(signal) }); return projectionsImpl(req.sessionId, signal); };
  const workspaceController = {
    create: async () => ({ workspaceId: 'ws-1' }),
    rename: async () => ({}),
    delete: async () => ({}),
    archiveSession: async ({ sessionId }) => {
      calls.archive.push(sessionId);
      if (archiveImpl) return archiveImpl(sessionId);
      return { ok: true };
    },
  };
  const manager = createSubsystemSessionManager({
    ctx: { get: (name) => (name === 'sessionController' ? controller : name === 'workspaceController' ? workspaceController : null) },
    dshHome: path.join(tmpBase, 'dsh-home'),
    projectRoot: tmpBase,
    pluginLog: () => {},
  });
  return { manager, calls, known };
}

// ── 0. not-found 判定 ──
ok(isSessionNotFoundError(notFound('s1')) === true, 'not-found：code=session/not-found');
ok(isSessionNotFoundError(Object.assign(new Error('x'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })) === true, 'not-found：同义 code');
ok(isSessionNotFoundError(new Error('session "abc" not found')) === true, 'not-found：消息形态兼容');
ok(isSessionNotFoundError(timeoutErr()) === false, '超时不是 not-found（→ 未知，不当作不存在）');
ok(isSessionNotFoundError(new Error('boom')) === false, '普通异常不是 not-found');

// ── 1. rc.4 新 id（state=absent）→ create 用返回 id；无 inspect 路径不重试、不铸壳 ──
{
  const h = makeHarness({ stateImpl: async (id) => { throw notFound(id); } });
  const requested = 'genzai-main-char-x-brandnew';
  const r = await h.manager.ensureSession({ sessionId: requested, workspacePath: ws, title: 'GENZAI-主循环', sessionTitle: 't', preset: 'genzai-main' });
  ok(r.ok === true && r.created === true && r.sessionId === requested && r.adopted === false, '新 id：create 返回同名 → 采用请求 id/created=true');
  ok(r.revived === false && r.reused === false && r.existence === 'absent', '新 id：revived=false/reused=false/existence=absent');
  ok(h.calls.state.length === 1 && h.calls.state[0].hasSignal === true, 'rc.4 探测：state 调一次且带 AbortSignal');
  ok(h.calls.create.length === 1 && h.calls.create[0].sessionId === requested, '新 id：create 恰好一次（带请求 id）');
  ok(h.calls.rename.length === 1 && h.calls.rename[0].sessionId === requested, '新 id：rename 用实际 id');
  ok(h.calls.archive.length === 0, '新 id：无归档');
}

// ── 2. rc.4 新 id、宿主另铸返回不同 actualId → 采用 actualId，后续 rename/selectModel/prompt 都用它 ──
{
  const requested = 'genzai-work-char-x-task9';
  const actual = 'session-adopted-uuid-0001';
  const h = makeHarness({
    stateImpl: async (id) => { throw notFound(id); },
    createImpl: async (req) => ({ sessionId: actual, agentPreset: req.agentPreset }),
  });
  const r = await h.manager.ensureSession({ sessionId: requested, workspacePath: ws, title: 'GENZAI-工作', sessionTitle: 'task', preset: 'genzai-work' });
  ok(r.ok === true && r.created === true && r.sessionId === actual && r.requestedSessionId === requested && r.adopted === true,
    '新 id 被另铸：返回 actualId、requestedSessionId、adopted=true');
  ok(h.calls.rename.length === 1 && h.calls.rename[0].sessionId === actual, '新 id 被另铸：rename 用 actualId（不碰请求 id）');
  ok(h.calls.archive.length === 0, '新 id 被另铸：不归档（由调用方采用）');
  // 调用方按约定用返回的 r.sessionId 继续
  await h.manager.selectModel({ sessionId: r.sessionId, effort: 'high', provider: 'p', model: 'm' });
  await h.manager.prompt(r.sessionId, 'hi');
  ok(h.calls.selectModel.length === 1 && h.calls.selectModel[0].sessionId === actual, '调用方 selectModel 用 actualId');
  ok(h.calls.prompt.length === 1 && h.calls.prompt[0].sessionId === actual, '调用方 prompt 用 actualId');
}

// ── 3. rc.4 旧 id + state 成功（exists）→ create 0 次；revived=true；prompt 仍用旧 id ──
{
  const existing = 'genzai-main-char-mw0l2w0q-real';
  const h = makeHarness({
    stateImpl: async () => ({ cursor: 41, active: false, running: false, queue: [], pendingInput: [] }),
  });
  const r = await h.manager.ensureSession({ sessionId: existing, workspacePath: ws, title: 'GENZAI-主循环', preset: 'genzai-main', inherited: true });
  ok(r.ok === true && r.created === false && r.revived === true && r.reused === true && r.existence === 'exists', '旧 id 存在：confirmed reuse（revived=true/reused=true/created=false）');
  ok(r.contextSeen === true, '旧 id 存在：state.cursor>=0 → contextSeen=true');
  ok(h.calls.create.length === 0, '旧 id 存在：create 0 次（无空壳）');
  ok(h.calls.state.length === 1, 'rc.4 存在性探测只调一次 state（无 5×300ms 重试）');
  const p = await h.manager.prompt(existing, 'resume prompt');
  ok(p.ok === true && h.calls.prompt.length === 1 && h.calls.prompt[0].sessionId === existing, 'prompt 仍投旧 id（由 DSH prompt 自带 resume）');
}

// ── 4. rc.4 旧 id + state 超时（未知）→ create 0 次；不冒充 revived；contextSeen 保持 null ──
{
  const existing = 'genzai-main-char-x-unknown';
  const h = makeHarness({ stateImpl: async () => { throw timeoutErr(); } });
  const r = await h.manager.ensureSession({ sessionId: existing, workspacePath: ws, title: 'GENZAI-主循环', preset: 'genzai-main', inherited: true });
  ok(r.ok === true && r.created === false && r.revived === false && r.reused === true && r.existence === 'unknown', '旧 id 未知：best-effort 复用，不冒充 revived');
  ok(r.contextSeen === null, '旧 id 未知：contextSeen=null（不是 false）');
  ok(h.calls.create.length === 0, '旧 id 未知：create 0 次');
  ok(h.calls.rename.length === 0 && h.calls.archive.length === 0, '旧 id 未知：不 rename/不归档任何会话');
  // bootstrapDecision：已引导 + 上下文未知 → 仍走 resume（不能误 bootstrap）
  ok(bootstrapDecision({ created: r.created, revived: r.revived, inherited: true, primed: true, sessionId: existing, bootstrapped: existing, contextSeen: r.contextSeen }) === 'resume',
    'bootstrapDecision：未知 contextSeen=null + primed → resume');
}

// ── 5. 旧宿主：有 inspect 且确认存在 → 0 create / revived=true；inspect 持续失败（未知）→ 继承 id 也 0 create ──
{
  const existing = 'genzai-paint-char-x-g3';
  const h = makeHarness({ hasInspect: true, inspectImpl: async () => ({ modelSelection: { lastUsed: { provider: 'p', model: 'm' } }, events: [{ type: 'turn/start' }] }) });
  const r = await h.manager.ensureSession({ sessionId: existing, workspacePath: ws, preset: 'genzai-paint', inherited: true });
  ok(r.ok === true && r.revived === true && r.reused === true && r.created === false && r.existence === 'exists', '旧宿主 inspect 确认存在 → revived=true/created=false');
  ok(r.contextSeen === true && h.calls.create.length === 0, '旧宿主 inspect 确认存在 → 0 create、contextSeen=true');

  const h2 = makeHarness({ hasInspect: true, inspectImpl: async () => { throw new Error('not ready'); } });
  const r2 = await h2.manager.ensureSession({ sessionId: existing, workspacePath: ws, preset: 'genzai-paint', inherited: true });
  ok(r2.ok === true && r2.created === false && r2.revived === false && r2.reused === true && r2.existence === 'unknown' && r2.contextSeen === null,
    '旧宿主 inspect 持续失败（未知）+ 继承 id → 复用 best-effort、不 create');
  ok(h2.calls.create.length === 0 && h2.calls.inspect.length === 5, '旧宿主 inspect 重试 5 次后仍失败，但 create 0 次');
}

// ── 6. inherited 旧 id + state 明确 not-found（不存在）→ 用旧 id 重建：created/revived=true、contextSeen=false → bootstrap ──
{
  const oldId = 'genzai-main-char-x-vanished';
  const h = makeHarness({ stateImpl: async (id) => { throw notFound(id); } });
  const r = await h.manager.ensureSession({ sessionId: oldId, workspacePath: ws, title: 'GENZAI-主循环', sessionTitle: 't', preset: 'genzai-main', inherited: true });
  ok(r.ok === true && r.created === true && r.revived === true && r.reused === false && r.sessionId === oldId && r.existence === 'absent', '旧 id 不存在 → 按旧 id 重建（created=true/revived=true）');
  ok(r.contextSeen === false, '重建会话上下文为空 → contextSeen=false');
  ok(h.calls.create.length === 1 && h.calls.create[0].sessionId === oldId && h.calls.rename.length === 1 && h.calls.rename[0].sessionId === oldId, '重建：create+rename 都用旧 id');
  ok(bootstrapDecision({ created: r.created, revived: r.revived, inherited: true, primed: true, sessionId: oldId, bootstrapped: oldId, contextSeen: r.contextSeen }) === 'bootstrap',
    'bootstrapDecision：按旧 id 重建且上下文空 → bootstrap（不把空会话当 resume）');
}

// ── 7. inherited 旧 id + state not-found 但 create 返回不同 id（另铸）→ 归档一次、明确失败、不向误铸 id 操作 ──
{
  const oldId = 'genzai-main-char-x-old';
  const stray = 'session-stray-uuid-0002';
  const h = makeHarness({
    stateImpl: async (id) => { throw notFound(id); },
    createImpl: async () => ({ sessionId: stray, agentPreset: 'genzai-main' }),
  });
  const r = await h.manager.ensureSession({ sessionId: oldId, workspacePath: ws, title: 'GENZAI-主循环', sessionTitle: 't', preset: 'genzai-main', inherited: true });
  ok(r.ok === false && r.code === 'SESSION_CREATE_MISMATCH', '旧 id 被另铸：明确失败 SESSION_CREATE_MISMATCH');
  ok(r.orphanSessionId === stray && r.archived === true && r.sessionId === oldId, '旧 id 被另铸：带 orphanSessionId/archived=true，sessionId 仍是旧 id');
  ok(h.calls.archive.length === 1 && h.calls.archive[0] === stray, '旧 id 被另铸：归档恰好一次且只归档本次误铸 id');
  ok(h.calls.rename.length === 0, '旧 id 被另铸：绝不向误铸 id rename（也不碰旧 id）');
  ok(h.calls.selectModel.length === 0 && h.calls.prompt.length === 0, '旧 id 被另铸：不 selectModel/prompt（调用方见 ok=false 安全失败）');
}

// ── 8. 归档失败时仍明确失败（archived=false），不假装成功 ──
{
  const oldId = 'genzai-paint-char-x-g3';
  const stray = 'session-stray-uuid-0003';
  const h = makeHarness({
    stateImpl: async (id) => { throw notFound(id); },
    createImpl: async () => ({ sessionId: stray }),
    archiveImpl: async () => { throw new Error('archive down'); },
  });
  const r = await h.manager.ensureSession({ sessionId: oldId, workspacePath: ws, preset: 'genzai-paint', sessionTitle: 't', inherited: true });
  ok(r.ok === false && r.code === 'SESSION_CREATE_MISMATCH' && r.archived === false && r.orphanSessionId === stray, '归档失败：仍 ok=false/SESSION_CREATE_MISMATCH/archived=false');
  ok(h.calls.rename.length === 0, '归档失败：不向误铸 id rename');
}

// ── 9. 旧宿主/旧假控制器不返回 id（create → {}）→ 回退假定请求 id（兼容）──
{
  const requested = 'genzai-main-char-x-legacy';
  const h = makeHarness({ stateImpl: async (id) => { throw notFound(id); }, createImpl: async () => ({}) });
  const r = await h.manager.ensureSession({ sessionId: requested, workspacePath: ws, title: 'GENZAI-主循环', sessionTitle: 't', preset: 'genzai-main' });
  ok(r.ok === true && r.created === true && r.sessionId === requested && r.adopted === false, 'create 不返回 id：回退请求 id（兼容旧宿主/旧假控制器）');
  ok(h.calls.rename.length === 1 && h.calls.rename[0].sessionId === requested, '回退请求 id 后 rename 用它');
}

// ── 10. 既无 inspect 也无 state（未知）+ 新 id（inherited=false）→ 走 create；继承 id → 不 create ──
{
  const h = makeHarness({});
  const fresh = await h.manager.ensureSession({ sessionId: 'genzai-work-char-x-new', workspacePath: ws, preset: 'genzai-work' });
  ok(fresh.ok === true && fresh.created === true && fresh.existence === 'unknown' && h.calls.create.length === 1, '无探测能力 + 新 id → create（未知也新建）');
  const h2 = makeHarness({});
  const reused = await h2.manager.ensureSession({ sessionId: 'genzai-main-char-x-old', workspacePath: ws, preset: 'genzai-main', inherited: true });
  ok(reused.ok === true && reused.created === false && reused.reused === true && reused.revived === false && reused.existence === 'unknown' && h2.calls.create.length === 0,
    '无探测能力 + 继承 id → 不 create（未知按复用）');
}

// ── 11. rc.4 新 id（inherited=false）但 state 命中已有会话（id 撞车）→ 不 create，按复用 ──
{
  const existing = 'genzai-main-char-x-collision';
  const h = makeHarness({ stateImpl: async () => ({ cursor: 10 }) });
  const r = await h.manager.ensureSession({ sessionId: existing, workspacePath: ws, preset: 'genzai-main' });
  ok(r.ok === true && r.created === false && r.reused === true && r.revived === false && r.existence === 'exists' && h.calls.create.length === 0,
    '新 id 探测命中已存在（inherited=false）→ 复用、revived=false、create 0 次');
}

// ── 12. selectModel：无 inspect 的 rc.4 用 projections.modelSelection 兜底；显式 provider/model 不经探测 ──
{
  const h = makeHarness({
    projectionsImpl: async () => ({ kind: 'sequenced', asOfSeq: 9, values: { modelSelection: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' }, next: null } } }),
  });
  const r = await h.manager.selectModel({ sessionId: 's1', effort: 'low' });
  ok(r.ok === true && r.provider === 'deepseek-official' && r.model === 'deepseek-flash', 'rc.4 只给 effort：projections.modelSelection.lastUsed 兜底当前模型');
  ok(h.calls.projections.length === 1 && h.calls.projections[0].id === 's1' && h.calls.projections[0].hasSignal === true, 'projections 调用带 sessionId+AbortSignal');

  const h2 = makeHarness({});
  const r2 = await h2.manager.selectModel({ sessionId: 's2', effort: 'high', provider: 'p', model: 'm' });
  ok(r2.ok === true && r2.provider === 'p' && r2.model === 'm' && h2.calls.projections.length === 0, '显式 provider/model：不调 projections/inspect 也能 selectModel');
  ok(h2.calls.selectModel.length === 1 && h2.calls.selectModel[0].sessionId === 's2' && h2.calls.selectModel[0].reasoningEffort === 'high', 'selectModel 请求形状不变');

  const h3 = makeHarness({});
  const r3 = await h3.manager.selectModel({ sessionId: 's3', effort: 'low' });
  ok(r3.ok === false && r3.code === 'SESSION_MODEL_ROUTE', '既无显式模型也无 projections：仍报 SESSION_MODEL_ROUTE（不崩）');
}

try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}

assert.ok(true);
if (failures) {
  console.error(`\n✗ test-subsystem-session-create-rc4 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✓ test-subsystem-session-create-rc4 通过');
