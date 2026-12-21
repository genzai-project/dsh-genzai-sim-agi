// P58-R11：主循环多实例（单角色行为不许变）。
//
// 覆盖：
// 1. 单角色：runtime.main === runtime.mains.get(当前角色)（兼容别名严格同一对象）；
//    mainStatus() 字段集合与多角色化之前逐字一致。
// 2. 两个临时角色都启用：各自 startMain 建不同 sessionId，runtime.mains 两条。
// 3. A 唤醒不影响 B 的 running/turn；A 投递失败不影响 B。
// 4. 禁用 B：B 停止且不再被调度，A 不受影响。
// 5. 名册 enabled 超过 maxConcurrent：多出的角色不被调度（不会建会话）。
// 全部用 os.tmpdir() 下的 genzai-* 夹具。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSubsystemSupervisor } from '../lib/subsystems/supervisor.js';
import { createFleetService } from '../lib/services/fleet.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// 多角色化之前 status().main 的字段集合（硬断言：只许保持不变）。
// P62-R12：新增 selfWork（自选任务只读摘要）；除此之外一个字段都不许动。
const MAIN_STATUS_FIELDS = [
  'running', 'online', 'waiting', 'waitingSince', 'lastEventAt', 'starting', 'sessionId', 'error',
  'startedAt', 'lastPromptAt', 'lastTrigger', 'recentWindow', 'promptCountToday', 'dailyMax',
  'dailyMaxIgnored', 'heartbeatMs', 'heartbeatLastAt', 'quiet', 'nextThinkAt', 'lastMemoryRevision',
  'activeCommands', 'lastSkip', 'turnActive', 'turnStartedAt', 'contextTokens', 'contextBudgetTokens',
  'contextForceTokens', 'contextUpdatedAt', 'handoffDue', 'lastHandoffAt', 'bootstrapped', 'pendingWake',
  'lastWakeSkip', 'lastWakeDrop', 'lastDeliveredAgeMs', 'lastDeliveredMerged', 'preset', 'model',
  'effort', 'workspace',
  // P62-R12：自选任务只读摘要（默认关时 enabled=false）。
  'selfWork',
  // P63-R5：自主意图只读摘要（默认关时 enabled=false、不读文件）。
  'intent',
  // P63-R9：心跳闲置退避（基准/退避后/闲置/开关/上限；只读展示字段）。
  'heartbeatBaseMs', 'heartbeatEffectiveMs', 'heartbeatIdleMs',
  'heartbeatBackoffEnabled', 'heartbeatBackoffMaxMs',
].sort();

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-main-multi-'));
const characters = [
  { id: 'char-a', name: '角色甲' },
  { id: 'char-b', name: '角色乙' },
  { id: 'char-c', name: '角色丙' },
];
const dirs = Object.fromEntries(characters.map((item) => [item.id, path.join(tmpRoot, item.id)]));
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
let currentId = 'char-a';

function readCurrentCharacter() {
  return { id: currentId, name: characters.find((item) => item.id === currentId)?.name ?? currentId, dir: dirs[currentId] };
}
function listCharacters() {
  return characters.map((item) => ({ ...item, dir: dirs[item.id] }));
}
function characterPaths(id) {
  return { id, dir: dirs[id] || path.join(tmpRoot, String(id)) };
}

function makeConfig() {
  return {
    admin: { displayName: '主人' },
    ownerQQ: '10001',
    kernel: { residentMain: false },
    subsystems: {
      main: { enabled: true, thinkIntervalMs: 60000, tickMs: 15000, wakeCoalesceMs: 1000 },
      qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false },
    },
  };
}

function makeCtx() {
  const calls = [];
  const existing = new Set();
  let failSessionPart = '';
  const sessionController = {
    inspect: async (id) => {
      calls.push(['inspect', id]);
      if (existing.has(id)) return {};
      throw new Error('session not found');
    },
    create: async (params) => { calls.push(['create', params]); existing.add(params.sessionId); },
    prompt: async (params) => {
      calls.push(['prompt', params.sessionId]);
      if (failSessionPart && String(params.sessionId).includes(failSessionPart)) {
        throw new Error('prompt exploded');
      }
      return { ok: true };
    },
    cancel: async (params) => { calls.push(['cancel', params]); },
    rename: async () => {},
    state: async () => ({ queue: [] }),
    updateQueue: async () => ({ accepted: true }),
  };
  const workspaceController = {
    create: async ({ path: dir }) => { calls.push(['workspace', dir]); return { created: true, workspace: { workspaceId: 'ws-main' } }; },
    rename: async () => {},
    archiveSession: async () => {},
  };
  return {
    calls,
    setFailSessionPart: (value) => { failSessionPart = String(value || ''); },
    get: (name) => (name === 'sessionController' ? sessionController : name === 'workspaceController' ? workspaceController : null),
  };
}

function makeSupervisor({ ctx = makeCtx(), fleet = null } = {}) {
  return createSubsystemSupervisor({
    ctx,
    dshHome: tmpRoot,
    readQqConfig: () => ({ config: makeConfig() }),
    readCurrentCharacter,
    listCharacters,
    characterPaths,
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: async () => ({ ok: true }),
    tokenBudget: { block: async () => ({ blocked: false }) },
    innerStateService: {
      snapshot: () => ({
        ok: true,
        state: {
          plans: { short: [], medium: [], long: [] },
          emotions: { base: {}, custom: [] },
          feelings: { base: {}, custom: [] },
          thoughts: { pinned: [], stream: [] },
        },
      }),
      action: () => ({ ok: true }),
    },
    getSchedulerStatus: () => ({ running: false }),
    fleet,
  });
}

const stateDir = path.join(tmpRoot, 'state');
const fleet = createFleetService({
  stateDir,
  readCurrentCharacter,
  listCharacters,
  pluginLog: () => {},
});

try {
  fleet.ensure();

  // ── 1. 单角色：别名同一对象 + mainStatus 字段不变 ──────────────────────
  {
    const sup = makeSupervisor({ fleet });
    await sup.reconcile();
    const mains = sup.mains();
    const stateA = mains.get('char-a');
    ok(mains.size === 1, '单角色：runtime.mains 只有当前角色', String(mains.size));
    ok(stateA?.running === true, '单角色：主循环启动');
    ok(stateA?.sessionId === 'genzai-main-char-a', '单角色：会话 id 与今天一致', stateA?.sessionId);
    ok(sup.mainAlias() === stateA, '单角色：runtime.main === runtime.mains.get(当前角色)');
    const ms = sup.mainStatus();
    ok(Object.keys(ms).sort().join(',') === MAIN_STATUS_FIELDS.join(','), '单角色：mainStatus 字段集合逐字不变', Object.keys(ms).sort().join(','));
    ok(ms.running === true && ms.sessionId === 'genzai-main-char-a', '单角色：mainStatus 值正确');
    ok(ms.recentWindow?.mode === 'narrow', '单角色：recentWindow 形状不变');
    ok(ms.pendingWake === null || ms.pendingWake === 0, '单角色：pendingWake 与改动前同型', String(ms.pendingWake));
    // P63-R9：心跳退避三个字段是「按此刻算」的（闲置时长每毫秒都在变），
    // 两次调用不可能逐字节相同；比同一份数据时只排除这三个时间相关字段。
    const stableMain = (value) => {
      const copy = { ...value };
      for (const key of ['heartbeatMs', 'heartbeatEffectiveMs', 'heartbeatIdleMs']) delete copy[key];
      return JSON.stringify(copy);
    };
    ok(stableMain(sup.status().main) === stableMain(ms),
      '单角色：status().main 与 mainStatus() 同一份数据（心跳时间字段除外）');
    const fleetView = sup.status().fleet;
    ok(fleetView?.maxConcurrent === 3 && fleetView?.foregroundId === 'char-a', '状态里有 fleet 视图（3/前台）');
    ok(Array.isArray(fleetView?.characters) && fleetView.characters.length >= 2, 'fleet 视图列出全部角色');
    ok(fleetView.characters.find((item) => item.id === 'char-a')?.running === true, 'fleet 视图带运行态');
    // 再对账一次不重复建会话。
    const createdBefore = sup.mains().get('char-a').sessionId;
    await sup.reconcile();
    ok(sup.mains().get('char-a').sessionId === createdBefore, '单角色：重复 reconcile 不换会话');
  }

  // ── 1b. P58-R13：heartbeatMs / cost 不是死字段 ──────────────────────────
  {
    const sup = makeSupervisor({ fleet });
    await sup.reconcile();
    const msDefault = sup.status().main.heartbeatMs;
    ok(msDefault === 300000, '心跳默认 300000（与 P45 的 5 分钟一致）', String(msDefault));
    // 名册里的 heartbeatMs 是唯一口径（角色自己没有显式设置时）。
    const raw = JSON.parse(fs.readFileSync(fleet.file, 'utf8'));
    raw.characters['char-a'].heartbeatMs = 120000;
    fs.writeFileSync(fleet.file, `${JSON.stringify(raw, null, 2)}\n`);
    ok(sup.status().main.heartbeatMs === 120000, 'heartbeatMs 从名册读（不是死字段）', String(sup.status().main.heartbeatMs));
    // 主循环的 usage 事件按角色记账；回合结束落进名册。
    const sid = sup.mains().get('char-a').sessionId;
    sup.observeSessionEvent({ id: sid }, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 120, outputTokens: 30 } },
    });
    sup.observeSessionEvent({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    const row = sup.status().fleet.characters.find((item) => item.id === 'char-a');
    ok(Number(row?.cost?.tokens) === 150, '主循环 token 按角色记账（120+30）', JSON.stringify(row?.cost));
    ok(Number(row?.cost?.cny) >= 0, '按角色花费有 cny 字段', JSON.stringify(row?.cost));
    // 增量累加：再醒一次继续加，不覆盖。
    sup.observeSessionEvent({ id: sid }, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 40, outputTokens: 10 } },
    });
    sup.observeSessionEvent({ id: sid }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    const row2 = sup.status().fleet.characters.find((item) => item.id === 'char-a');
    ok(Number(row2?.cost?.tokens) === 200, '花费是增量累加不是覆盖', JSON.stringify(row2?.cost));
  }

  // ── 2/3. 两个角色同时启用：不同会话、各自唤醒互不影响 ──────────────────
  {
    const ctx = makeCtx();
    const sup = makeSupervisor({ ctx, fleet });
    const enabled = fleet.enable('char-b');
    ok(enabled.ok === true, '启用 B');
    await sup.reconcile();
    const mains = sup.mains();
    const stateA = mains.get('char-a');
    const stateB = mains.get('char-b');
    ok(mains.size === 2, '两个角色：runtime.mains 两条', String(mains.size));
    ok(stateA?.running === true && stateB?.running === true, '两个角色都启动');
    ok(stateA.sessionId === 'genzai-main-char-a' && stateB.sessionId === 'genzai-main-char-b', '各自独立 sessionId');
    ok(stateA.sessionId !== stateB.sessionId, '两个 sessionId 不同');
    ok(sup.mainStatus('char-b').running === true && sup.mainStatus('char-a').running === true, 'mainStatus 可按角色读');
    ok(sup.mainAlias() === stateA, '多角色时兼容别名仍指当前角色');

    // B 回合在跑；A 唤醒不能改 B 的 turn/running。
    sup.observeSessionEvent({ id: stateB.sessionId }, { type: 'turn/start', data: { turn: 1 } });
    ok(stateB.turn.active === true && stateA.turn.active === false, 'B 的 turn/start 只落到 B');
    const bPromptAt = stateB.lastPromptAt;
    const bCount = stateB.promptCount;
    const wakeA = await sup.wakeMain({ reason: 'manual', characterId: 'char-a' });
    ok(wakeA.delivered === true, 'A 手动唤醒投递成功', JSON.stringify(wakeA));
    ok(stateA.lastPromptAt > 0 && stateA.promptCount >= 1, 'A 的 lastPromptAt/promptCount 前进');
    ok(stateB.turn.active === true && stateB.running === true, 'A 唤醒没有动 B 的 turn/running');
    ok(stateB.lastPromptAt === bPromptAt && stateB.promptCount === bCount, 'A 唤醒没有动 B 的投递计数');
  }

  // ── 4. 禁用 B：B 停止且不再调度，A 不受影响 ────────────────────────────
  {
    const sup = makeSupervisor({ fleet });
    const enabled = fleet.enable('char-b');
    ok(enabled.ok === true, '重新启用 B');
    await sup.reconcile();
    const mains = sup.mains();
    const stateA = mains.get('char-a');
    const stateB = mains.get('char-b');
    ok(stateA.running === true && stateB.running === true, '禁用前两者都在跑');
    const disabled = fleet.disable('char-b');
    ok(disabled.ok === true, '名册禁用 B');
    await sup.reconcile();
    ok(stateB.running === false, '禁用后 B 的主循环停止');
    ok(stateA.running === true, '禁用 B 不影响 A');
    const wakeB = await sup.wakeMain({ reason: 'manual', characterId: 'char-b' });
    ok(wakeB.ok === false && wakeB.code === 'MAIN_NOT_RUNNING', '禁用后 B 不再被唤醒', JSON.stringify(wakeB));
    await sup.reconcile();
    ok(sup.mains().get('char-b').running === false, '禁用后 B 不会被重新调度');
    ok(sup.status().fleet.characters.find((item) => item.id === 'char-b')?.enabled === false, 'fleet 视图显示 B 未启用');
  }

  // ── 3b. A 失败不影响 B ─────────────────────────────────────────────────
  {
    const ctx = makeCtx();
    const sup = makeSupervisor({ ctx, fleet });
    ok(fleet.enable('char-b').ok === true, '失败用例：重新启用 B');
    await sup.reconcile();
    const mains = sup.mains();
    const stateA = mains.get('char-a');
    const stateB = mains.get('char-b');
    ok(stateA.running === true && stateB.running === true, '失败用例：两者都在跑');
    // B 先结束回合，等会儿验证它能独立醒来。
    sup.observeSessionEvent({ id: stateB.sessionId }, { type: 'turn/start', data: { turn: 1 } });
    sup.observeSessionEvent({ id: stateB.sessionId }, { type: 'turn/end', data: { reason: { kind: 'completed' } } });
    ok(stateB.turn.active === false, 'B 回合结束');
    ctx.setFailSessionPart('char-a');
    const failA = await sup.wakeMain({ reason: 'manual', characterId: 'char-a' });
    ok(failA.delivered !== true, 'A 投递失败', JSON.stringify(failA));
    ok(stateA.running === false && stateA.error, 'A 失败后自己停下并记错误', stateA.error);
    ok(stateB.running === true && stateB.turn.active === false, 'A 失败不影响 B 的运行态');
    const wakeB = await sup.wakeMain({ reason: 'manual', characterId: 'char-b' });
    ok(wakeB.delivered === true, 'A 失败后 B 仍能独立醒来', JSON.stringify(wakeB));
    ok(stateB.promptCount >= 1 && stateB.running === true, 'B 独立投递成功');
    ctx.setFailSessionPart('');
  }

  // ── 5. enabled 超过 maxConcurrent：多出的角色不被调度 ───────────────────
  {
    // 用假名册直接构造「max=1、两个都 enabled」：supervisor 必须只调度 A，不替 B 建会话。
    const ctx = makeCtx();
    const fakeFleet = {
      snapshot: () => ({
        version: 1,
        updatedAt: '',
        foregroundId: 'char-a',
        maxConcurrent: 1,
        characters: [
          { id: 'char-a', name: '角色甲', enabled: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0 } },
          { id: 'char-b', name: '角色乙', enabled: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0 } },
        ],
      }),
      noteTick: () => ({ ok: true }),
    };
    const sup = makeSupervisor({ ctx, fleet: fakeFleet });
    await sup.reconcile();
    const mains = sup.mains();
    ok(mains.get('char-a')?.running === true, '上限内角色 A 正常启动');
    ok(mains.get('char-b')?.running !== true, '超上限的 B 不被调度（running 不为 true）');
    ok(!ctx.calls.some(([kind, params]) => kind === 'create' && String(params?.sessionId ?? '').includes('char-b')), '超上限的 B 不建会话');
    await sup.reconcile();
    ok(mains.get('char-b')?.running !== true, '重复 reconcile 也不会调度超上限的 B');
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n❌ test-main-supervisor-multi 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-main-supervisor-multi 通过');
