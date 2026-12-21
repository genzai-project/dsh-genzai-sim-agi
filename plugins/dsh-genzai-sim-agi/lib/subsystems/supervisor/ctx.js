/**
 * @file lib/subsystems/supervisor/ctx.js
 * @role supervisor 共享上下文：按角色 MainState、ALS 上下文、会话管理器、唤醒门控、配置读取与公共小工具。
 * @exports createCtx, PROJECT_ROOT, RECONCILE_MS, TICK_CHECK_MS, RETRY_AFTER_ERROR_MS,
 *          MAIN_SUPERVISION_TIMEOUT_MS, WORK_BUDGET_RETRY_MS, COMMAND_PROMPT_GAP_MS, RESIDENT_RESUME_MS,
 *          RESUME_RETRY_MS, TURN_ABORT_COOLDOWN_MS, WORK_STALL_MS, WORK_RETRY_MAX, STALE_COMMAND_HOURS,
 *          STALE_COMMAND_SCAN_MS, AUTO_RECLAIM_TARGETS, OWNER_WAKE_REASONS,
 *          characterDirOf, ownerNameOf, switchesFor, localDay, clockMinutes, inQuietHours, isTerminal
 * @note P64-R14 结构拆分：共享状态与公共小工具集中在这里；可变标量在 ctx.state.*。
 */
import { subsystemsConfig, kernelConfig } from '../../../../../src/subsystems/config.js';
import { SUBSYSTEM_IDS } from '../../../../../src/subsystems/catalog.js';
import { readSubsystemState } from '../../../../../src/subsystems/state.js';
// P62-R11：作息自规划——主动唤醒集合/睡醒归一/能量行（纯逻辑，不读盘）。
import { normalizeEnergyMode, energyLineFor } from '../../../../../src/subsystems/energy.js';
import { readLifeFile } from '../../role-runtime/life-store.js';
import { subsystemWorkspacePath, SUBSYSTEM_DEFS } from '../../../../../src/subsystems/registry.js';
// P59-R14：画画会话按角色一份（纯规则）；队列仍跨角色共用。
import { paintOwnerAllowed } from '../../../../../src/subsystems/paint-session.js';
import { readCommands } from '../../../../../src/subsystems/commands.js';
import { markCharacterAwake } from '../../../../../src/memory-write-service.js';
import { normalizeHeartbeatMs } from '../../../../../src/subsystems/memory-gate.js';
// P63-R9：心跳闲置退避（纯逻辑，不读盘）：闲得越久间隔越长，主人事件立即回基准。
import { heartbeatBackoff, normalizeHeartbeatBackoff } from '../../../../../src/subsystems/heartbeat-backoff.js';
// P58-R7：最近记忆按间隔分层（久别=宽窗，连着聊=窄窗），窗口也决定 tick/resume 的总长上限。
import { recentWindowFor, recentWindowMaxChars } from '../../../../../src/memory-window.js';
import { createSubsystemSessionManager } from '../sessions.js';
import { migrateWorkspaceSet } from '../workspace.js';
import { createMainWakeGate } from '../../../../../src/subsystems/main-wake.js';
import { handoffInjectionPlan } from '../../../../../src/subsystems/handoff.js';
import { totalTokensOf, priceUsage, resolvePriceTable } from '../../../../../src/model-prices.js';
import { resolveOwner } from '../../../../../src/prompt-vars.js';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');

export const RECONCILE_MS = 5000;
export const TICK_CHECK_MS = 2000;
export const RETRY_AFTER_ERROR_MS = 30000;
// 1 级任务：主循环既不 wait、又超过 3 分钟没有任何事件 → 视为失联，暂停等人工。
export const MAIN_SUPERVISION_TIMEOUT_MS = 180000;
/** P12：工作额度到顶后的重试间隔（不打断进行中的回合，只推迟下一次派单）。 */
export const WORK_BUDGET_RETRY_MS = 60000;
export const COMMAND_PROMPT_GAP_MS = 5000;
export const RESIDENT_RESUME_MS = 20000;
/** P14：wait 意外结束后，resume 兜底最多 5 分钟一次，避免“结束→立刻再叫”的 60 秒循环。 */
export const RESUME_RETRY_MS = 300000;
/** P14：强制收尾后的冷却，避免对同一会话连续 cancel。 */
export const TURN_ABORT_COOLDOWN_MS = 120000;
/** P14-R3：工作阶段提示发出后 3 分钟没动、回合也结束了 → 补一句；最多 2 次。 */
export const WORK_STALL_MS = 180000;
export const WORK_RETRY_MAX = 2;
/** P52-R15：僵尸命令（running 且 24h 无心跳）只扫描计数，不自动改数据；真取消由主人跑脚本。 */
export const STALE_COMMAND_HOURS = 24;
export const STALE_COMMAND_SCAN_MS = 60 * 60 * 1000;
/** P54-R2：自动回收只做这几个 target；work 一任务一会话，永不自动收（阈值默认 0）。P73：加 wechat（同 QQ 30 分钟）。 */
export const AUTO_RECLAIM_TARGETS = Object.freeze(['qq', 'wechat', 'bili', 'main', 'paint']);
/**
 * P63-R5：「主人在说话/动手」的唤醒理由。命中就更新 runtime.main.lastOwnerAt，
 * 意图唤醒用它算 idleMs（主人刚说过话先不打扰）。intent/self/tick 等主动理由不算。
 * console 不走 wakeMain（deliverConsole 直投），那里单独记一次。
 */
export const OWNER_WAKE_REASONS = Object.freeze([
  'console', 'request', 'command', 'mailbox', 'memory-forget', 'manual', 'owner-code',
]);

export function characterDirOf(readCurrentCharacter, characterPaths) {
  try {
    const cur = readCurrentCharacter();
    if (!cur?.id) return null;
    return { character: cur, dir: cur.dir || characterPaths(cur.id).dir };
  } catch {
    return null;
  }
}

export function ownerNameOf(config, characterDir = '') {
  // 主人称呼的唯一真相是角色卡「际 → 家人 → 主人」；空时回退设置里的管理员显示名。
  return resolveOwner({ characterDir, config });
}

export function switchesFor(config) {
  const subs = subsystemsConfig(config);
  return Object.fromEntries(SUBSYSTEM_IDS.map((id) => [id, subs[id]?.enabled === true]));
}

export function localDay(now = Date.now()) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function clockMinutes(text) {
  const [h, m] = String(text ?? '').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

export function inQuietHours(now, mainCfg) {
  const start = clockMinutes(mainCfg?.quietStart ?? '23:30');
  const end = clockMinutes(mainCfg?.quietEnd ?? '08:30');
  if (start === end) return false;
  const d = new Date(now);
  const current = d.getHours() * 60 + d.getMinutes();
  return start < end ? current >= start && current < end : current >= start || current < end;
}

export function isTerminal(state) {
  return ['done', 'failed', 'cancelled'].includes(String(state ?? ''));
}

/** 工作/画画打开的阶段（与 reconcile 的候选口径一致）；P64-R14 从闭包提升到模块常量。 */
export const WORK_OPEN_STATES = Object.freeze([
  'draft', 'reviewed', 'owner_approved', 'planned', 'main_approved', 'running', 'waiting_approval',
]);

export function createCtx(options = {}) {
  const {
    ctx: dshCtx,
  dshHome,
  readQqConfig,
  readCurrentCharacter,
  listCharacters = null,
  characterPaths,
  pluginLog = () => {},
  bridgeStatus,
  startBridge,
  restartBridge = null,
  bridgeStaleReason = () => '',
  callBridge = null,
  wakeBiliCommand = null,
  currentDshUrl = () => '',
  getSchedulerStatus = () => ({ running: false }),
  startBiliScheduler = null,
  stopBiliScheduler = null,
  workRoot = '',
  tokenBudget = null,
  innerStateService = null,
  stateDir = '',
  localText = null,
  // P58-R11：角色名册（lib/services/fleet.js 实例）。不给 = 只跑当前角色（单角色/旧测试不变）。
  fleet = null,
  // P62-R12：早上汇报的手机通知出口（lib/index.js 注入；只扇给已配对的主人的设备）。
  // 不给 = 只进控制台（旧测试/无手机端不变）。
  notifyPhone = null,
  // P76-S9：统一能力服务（用于主循环提示词的动态能力卡；不给 = 不注入，旧测试/无服务场景不变）。
  capabilityService = null,
  } = options || {};
  const ctx = { fns: {} };
  // 能力卡缓存：启动/首次取强制刷新；tick/resume 的每日首次手册最多每 30 秒重新生成一次，避免每次醒来都探活。
  let capabilityCardCache = { text: '', at: 0 };
  async function capabilityCardFor({ fresh = false } = {}) {
    try {
      const nowMs = Date.now();
      if (!fresh && capabilityCardCache.text && nowMs - capabilityCardCache.at < 30_000) return capabilityCardCache.text;
      if (!capabilityService || typeof capabilityService.capabilityCard !== 'function') return '';
      const text = await capabilityService.capabilityCard();
      if (typeof text !== 'string' || !text.trim()) return '';
      const cut = text.slice(0, 1600);
      capabilityCardCache = { text: cut, at: nowMs };
      return cut;
    } catch { return ''; }
  }
  const state = {
    // P64-R14：原来闭包里的三只可变标量；跨域读写成 ctx.state.*
    reconciling: false,
    workspacesMigrated: false,
    priceTableCache: null,
    retiredPaintGens: new Set(),
  };
  ctx.state = state;
  const sessions = createSubsystemSessionManager({ ctx: dshCtx, dshHome, projectRoot: PROJECT_ROOT, pluginLog });
  const wakeGates = new Map();
  const staleCancelAt = new Map();
  // P63-R5：意图提案播报失败的时间（按角色）；10 分钟最多记一次审计，避免每拍刷。
  const intentAnnounceFailAt = new Map();
  function wakeGateFor(characterId = '') {
    const id = String(characterId ?? '').trim() || String(contextCharacterId() || '').trim();
    const key = id || '';
    let gate = wakeGates.get(key);
    if (!gate) { gate = createMainWakeGate(); wakeGates.set(key, gate); }
    return gate;
  }
  const wakeGate = {
    peek: (...args) => wakeGateFor().peek(...args),
    take: (...args) => wakeGateFor().take(...args),
    enqueue: (...args) => wakeGateFor().enqueue(...args),
    clear: (...args) => wakeGateFor().clear(...args),
    reset: (...args) => wakeGateFor().reset(...args),
    configure: (...args) => wakeGateFor().configure(...args),
    decide: (...args) => wakeGateFor().decide(...args),
    markDelivered: (...args) => wakeGateFor().markDelivered(...args),
    snapshot: (...args) => wakeGateFor().snapshot(...args),
  };
  function noteMainAwake(characterDir, now = Date.now()) {
    try { markCharacterAwake(characterDir, { now }); } catch {}
  }
  function createMainState() {
    return {
      running: false, starting: false, sessionId: '', error: '', startedAt: 0, lastPromptAt: 0,
      lastTickAt: 0, lastThinkAt: 0, lastTrigger: '', promptDay: '', promptCount: 0,
      lastCommandSignature: '', lastCommandPromptAt: 0, lastMemoryRevision: 0,
      needsStartupPrompt: false, lastSkip: '', wasEnabled: null, model: '', effort: '',
      // P14：回合与上下文观测（来自 DSH session/event，只读）
      turn: { active: false, startedAt: 0, endedAt: 0, turn: 0 },
      contextTokens: 0, contextUpdatedAt: 0,
      delivering: false, lastResumeAt: 0, lastTurnAbortAt: 0,
      wakeSkip: '', wakeDrop: '', lastDeliveredAgeMs: 0, lastDeliveredMerged: 0,
      // P14-R2：会话继承/交接
      chDir: '', characterId: '', handoffing: false, nextHandoffAt: 0, lastContextPersistAt: 0,
      // P14-R7：旧主循环会话的 abort 节流（同一会话最多每 3 秒一次）
      staleCancelAt: new Map(), pendingSessionId: '',
      // P45：常驻内核的短 sleep 下次检查时间（flag 关不用）
      kernelNextAt: 0, kernelLastNudgeAt: 0,
      // P58-R7：这次醒来用的最近记忆窗口（wide=隔夜/久别，narrow=连着聊）；状态卡读它。
      recentWindow: { mode: 'narrow', limitChars: 300, maxRounds: 6, maxChars: 1200, reason: '', at: 0 },
      // P58-R11：每个角色自己的启动退避/回收节流/防重入（A 失败不影响 B）。
      nextStartAttemptAt: 0, nextStaleScanAt: 0, nextReclaimScanAt: 0,
      reclaiming: false, recovering: false,
      // P58-R13：按角色分账（token 桶累计；每轮唤醒折算成 tokens/cny 写进 fleet）。
      costDay: '', costBuckets: null,
      // P61-R10：离线看门狗（60s 阈值 / 5 分钟冷却 / 每小时 ≤3 次）。
      // offlineSince 是这次「不在 wait」的起点；offlineFires 只留一小时内。
      offlineSince: 0, offlineLastFireAt: 0, offlineFires: [],
      // P63-R5：主人最近一次说话/发命令/信箱/手动叫醒的时间（毫秒）。
      // 意图唤醒用它算 idleMs：主人刚说过话（<minIdleMinutes）先不打扰；0 = 还没记录（不限）。
      lastOwnerAt: 0,
    };
  }
  const fallbackMain = createMainState();
  const mainContext = new AsyncLocalStorage();
  function mainStateFor(characterId) {
    const id = String(characterId ?? '').trim();
    if (!id) return fallbackMain;
    let state = runtime.mains.get(id);
    if (!state) { state = createMainState(); runtime.mains.set(id, state); }
    return state;
  }
  function foregroundMainState() {
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    const id = current?.character?.id ?? '';
    return id ? mainStateFor(id) : fallbackMain;
  }
  function contextCharacterId(explicit = '') {
    const given = String(explicit ?? '').trim();
    if (given) return given;
    const stored = String(mainContext.getStore?.() ?? '').trim();
    if (stored) return stored;
    return String(characterDirOf(readCurrentCharacter, characterPaths)?.character?.id ?? '');
  }
  function resolveCharacter(characterId = '') {
    const id = contextCharacterId(characterId);
    if (!id) return null;
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    if (current?.character?.id === id) return current;
    let entry = null;
    try {
      const list = typeof listCharacters === 'function' ? listCharacters() : [];
      entry = (Array.isArray(list) ? list : []).find((item) => String(item?.id ?? '') === id) || null;
    } catch { entry = null; }
    let dir = String(entry?.dir ?? '');
    if (!dir) {
      try { dir = String(characterPaths(id)?.dir ?? ''); } catch { dir = ''; }
    }
    if (!dir) return null;
    return { character: { id, name: String(entry?.name ?? id), dir }, dir };
  }
  function runAsMain(characterId, fn) {
    const id = contextCharacterId(characterId);
    if (!id) return fn();
    return mainContext.run(id, fn);
  }
  function fleetSnapshot() {
    try {
      if (fleet && typeof fleet.snapshot === 'function') return fleet.snapshot();
    } catch {}
    const current = characterDirOf(readCurrentCharacter, characterPaths);
    const currentId = String(current?.character?.id ?? '');
    return {
      version: 1,
      updatedAt: '',
      foregroundId: currentId,
      maxConcurrent: 1,
      characters: currentId
        ? [{ id: currentId, name: String(current.character.name ?? ''), enabled: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0, tokens: 0 } }]
        : [],
    };
  }
  function mainStateForSession(sid) {
    const sessionId = String(sid ?? '');
    if (!sessionId) return null;
    for (const [characterId, state] of runtime.mains) {
      if (state.sessionId === sessionId || (state.pendingSessionId && state.pendingSessionId === sessionId)) {
        return { characterId, state };
      }
    }
    const current = foregroundMainState();
    if (current.sessionId === sessionId || (current.pendingSessionId && current.pendingSessionId === sessionId)) {
      return { characterId: String(current.characterId || ''), state: current };
    }
    return null;
  }
  function characterOfSession(sid) {
    const hit = mainStateForSession(sid);
    const characterId = String(hit?.characterId || '').trim();
    if (!characterId) return null;
    const target = resolveCharacter(characterId);
    if (!target?.character?.id) return null;
    return {
      id: String(target.character.id),
      name: String(target.character.name ?? ''),
      dir: String(target.dir ?? ''),
    };
  }

  const runtime = {
    mains: new Map(),
    // 兼容别名：旧读取点不用改；按 mainContext 落到对应角色的状态。
    get main() {
      const id = String(mainContext.getStore?.() ?? '');
      return id ? mainStateFor(id) : foregroundMainState();
    },

    work: {
      armed: false, running: false, sessionId: '', taskId: '', error: '',
      code: '', prompted: '', nextAttemptAt: 0, startedAt: 0, backupDir: '', phase: '', effort: '', model: '',
      budgetPaused: false,
      // P14-R3：阶段重试与回合观察
      turnActive: false, lastPromptAt: 0, promptedUpdatedAt: '', retryCount: 0, retryAt: 0,
      // P45-R7：三态与审计用角色目录
      mode: '', chDir: '',
      // P58-R12：当前任务属于谁（队首 = 这个角色；换归属时清回合/上下文计数）
      characterId: '', characterName: '',
    },
    bili: {
      running: false, error: '', lastStartAt: 0, nextAttemptAt: 0, pending: '', dispatchError: '', nextDispatchAt: 0,
      // P45-R5：ondemand 空闲停的计时起点（有 command-pending 时不断刷新）
      lastActiveAt: 0, mode: '',
    },
    paint: {
      armed: false, running: false, sessionId: '', currentCommandId: '', error: '',
      nextAttemptAt: 0, startedAt: 0, prompted: '', lastPromptAt: 0, turnActive: false,
      budgetPaused: false,
      // P39-R6：上下文寿命与交接
      contextTokens: 0, contextUpdatedAt: 0, pendingHandoff: null, lastNudgeAt: 0,
      // P45-R6：ondemand 空闲停的计时起点与当前三态
      lastActiveAt: 0, mode: '',
      // P58-R12：当前任务属于谁（队首 = 这个角色；换归属时清上下文/交接）
      characterId: '', characterName: '', chDir: '',
    },
    qq: { bridgeRunning: false, dispatchError: '', nextDispatchAt: 0 },
    // P73：微信面运行时在 S5 接；这里先留宿主状态位（桥接同进程托管）。
    wechat: { bridgeRunning: false, dispatchError: '', nextDispatchAt: 0 },
    nextWatchdogAt: 0,
    lastReconcileAt: 0,
    reconcileTimer: null,
    tickTimer: null,
    // P52-R10：整理草稿防重入（同一时刻只跑一次；不新建进程/不结束会话）。
    consolidating: false,
  };

  async function migrateKnownWorkspaces() {
    if (state.workspacesMigrated) return;
    const controller = (() => {
      try { return dshCtx?.get?.('workspaceController') ?? dshCtx?.workspaceController ?? null; } catch { return null; }
    })();
    if (!controller?.create) return;
    state.workspacesMigrated = true;
    const cfg = config();
    const biliTitle = subsystemsConfig(cfg).bili.workspaceTitle;
    const items = [
      { path: subsystemWorkspacePath(PROJECT_ROOT, 'main'), title: SUBSYSTEM_DEFS.main.workspaceTitle },
      { path: path.join(PROJECT_ROOT, 'state', 'qq-agents'), title: SUBSYSTEM_DEFS.qq.workspaceTitle },
      { path: subsystemWorkspacePath(PROJECT_ROOT, 'wechat'), title: SUBSYSTEM_DEFS.wechat.workspaceTitle },
      { path: subsystemWorkspacePath(PROJECT_ROOT, 'bili'), title: biliTitle },
      { path: path.join(PROJECT_ROOT, '_work'), title: SUBSYSTEM_DEFS.work.workspaceTitle },
      { path: subsystemWorkspacePath(PROJECT_ROOT, 'paint'), title: SUBSYSTEM_DEFS.paint.workspaceTitle },
      // P64-R15：QQ 黑话学习已弃用（P28 删引擎），不再建/迁移这条工作区登记。
    ];
    try {
      const result = await migrateWorkspaceSet({
        controller, dshHome: dshHome, items, log: pluginLog,
      });
      const failed = result.migrated.filter((item) => !item.ok);
      if (failed.length) state.workspacesMigrated = false;
      pluginLog(`[subsystems] 工作区统一迁移完成：${result.migrated.length - failed.length}/${result.migrated.length}${failed.length ? `（失败 ${failed.length}）` : ''}`);
    } catch (error) {
      pluginLog(`[subsystems] 工作区统一迁移异常：${String(error?.message ?? error)}`);
    }
  }

  function config() {
    try { return readQqConfig().config ?? {}; } catch { return {}; }
  }

  function mainMemoryWindow(face = 'tick', lastPromptAt = 0) {
    const cfg = config();
    const win = recentWindowFor({ lastPromptAt, now: Date.now(), config: cfg });
    return { ...win, maxChars: recentWindowMaxChars(face, win.mode) };
  }

  function rememberMainMemoryWindow(win, at = Date.now()) {
    if (!win || !win.mode) return;
    runtime.main.recentWindow = {
      mode: win.mode,
      limitChars: Number(win.limitChars) || 0,
      maxRounds: Number(win.maxRounds) || 0,
      maxChars: Number(win.maxChars) || 0,
      reason: String(win.reason || ''),
      at,
    };
  }

  function mainCfg() {
    return subsystemsConfig(config()).main;
  }

  function mainKernel() {
    return kernelConfig(config());
  }

function mainEnergyModeOf(current = null) {
    try {
      const cur = current ?? resolveCharacter();
      if (!cur?.character?.id || !cur?.dir) return 'awake';
      return normalizeEnergyMode(readSubsystemState(cur.dir, cur.character.id)?.mainEnergyMode);
    } catch {
      return 'awake';
    }
}

/**
 * P74-R7：生命状态（life.json，只读）是主循环睡眠/清醒的唯一门控真源；旧 mainEnergyMode 不再作为门控。
 * 参数可以是角色上下文对象（{dir,character}）或角色目录字符串。
 */
function mainLifeOf(current = null) {
  try {
    let dir = '';
    if (typeof current === 'string') dir = current;
    else {
      const cur = current ?? resolveCharacter();
      dir = String(cur?.dir || '');
    }
    if (!dir) return null;
    return readLifeFile(dir, { now: Date.now() }).life;
  } catch {
    return null;
  }
}

function isLifeSleeping(current = null) {
  try { return mainLifeOf(current)?.state === 'sleeping'; } catch { return false; }
}

async function mainEnergyLineFor(chDir, characterId) {
  let mode = 'awake';
  try {
    // P74-R7：额度行里的“醒/睡”也跟随生命状态（旧 mainEnergyMode 只作历史字段保留）。
    mode = isLifeSleeping(chDir) ? 'sleep' : 'awake';
  } catch {}
    let status = null;
    // 优先同步快照（不触发 token 服务回填/落盘）；旧注入只有 status 时退回它。
    if (typeof tokenBudget?.snapshot === 'function') {
      try { status = tokenBudget.snapshot(); } catch { status = null; }
    } else if (typeof tokenBudget?.status === 'function') {
      try { status = await tokenBudget.status({ timeoutMs: 3000 }); } catch { status = null; }
    }
    try {
      return energyLineFor({
        usage: status?.usage ?? null,
        limits: status?.limits ?? null,
        peak: status?.peak ?? null,
        mode,
      });
    } catch {
      return '';
    }
  }

  function resetPromptDay(now = Date.now()) {
    const day = localDay(now);
    if (runtime.main.promptDay !== day) {
      runtime.main.promptDay = day;
      runtime.main.promptCount = 0;
    }
  }

  function activeCommands(chDir) {
    try {
      return readCommands(chDir).items.filter((item) => !isTerminal(item.state));
    } catch {
      return [];
    }
  }

  function queueOwnerTargets() {
    const targets = [];
    const push = (target) => {
      const id = String(target?.character?.id ?? '').trim();
      if (!id || !target?.dir) return;
      if (targets.some((item) => item.character.id === id)) return;
      targets.push({ character: target.character, dir: target.dir });
    };
    push(characterDirOf(readCurrentCharacter, characterPaths));
    try {
      for (const item of (typeof listCharacters === 'function' ? listCharacters() : [])) {
        push(resolveCharacter(item?.id));
      }
    } catch {}
    return targets;
  }

  function ownedCommandQueue(target) {
    const items = [];
    for (const owner of queueOwnerTargets()) {
      for (const command of activeCommands(owner.dir)) {
        if (String(command?.target ?? '') !== target) continue;
        items.push({ command, chDir: owner.dir, character: owner.character });
      }
    }
    items.sort((a, b) => {
      const at = String(a.command.createdAt ?? '').localeCompare(String(b.command.createdAt ?? ''));
      if (at !== 0) return at;
      return String(a.command.id ?? '').localeCompare(String(b.command.id ?? ''));
    });
    return items;
  }

  function fleetEntryOf(characterId) {
    const id = String(characterId ?? '').trim();
    if (!id) return null;
    try {
      const snap = fleetSnapshot();
      return (Array.isArray(snap.characters) ? snap.characters : []).find((item) => String(item.id) === id) || null;
    } catch {
      return null;
    }
  }

  function paintCharacterAllowed(characterId) {
    if (!fleet) return true;
    try { return paintOwnerAllowed({ characterId, fleet: fleetSnapshot() }); } catch { return true; }
  }

  function handoffBlocksFor(chDir, characterId, handoff, stateHint = undefined) {
    let state = stateHint;
    if (state === undefined) {
      try { state = readSubsystemState(chDir, characterId); } catch { state = null; }
    }
    const plan = handoffInjectionPlan({
      handoff,
      lastHandoffAt: state?.lastHandoffAt,
      sessionId: runtime.main.sessionId,
      bootstrappedSessionId: state?.mainBootstrapped,
      incremental: true,
    });
    return {
      handoff: plan.mode === 'full' ? handoff : null,
      handoffIncremental: plan.mode === 'incremental' ? handoff : null,
      mode: plan.mode,
    };
  }

  function heartbeatView(characterId = '', stateHint = undefined) {
    const id = contextCharacterId(characterId);
    let state = stateHint;
    if (state === undefined) {
      const target = resolveCharacter(id);
      state = null;
      try { state = target?.dir ? readSubsystemState(target.dir, id) : null; } catch {}
    }
    const entry = fleetEntryOf(id);
    const baseMs = normalizeHeartbeatMs(state?.mainHeartbeatMs ?? entry?.heartbeatMs, 300000);
    const backoff = normalizeHeartbeatBackoff(mainCfg()?.heartbeatBackoff);
    const mainState = mainStateFor(id);
    const lastOwnerAt = Number(mainState.lastOwnerAt) || 0;
    const startedAt = Number(mainState.startedAt) || 0;
    const now = Date.now();
    // 只有 owner 事件推进 lastOwnerAt；心跳/tick/think/self/intent 都不碰它，
    // 否则「自己醒」会把闲置重置成 0，退避永远不生效。
    const idleMs = lastOwnerAt > 0
      ? Math.max(0, now - lastOwnerAt)
      : startedAt > 0 ? Math.max(0, now - startedAt) : 0;
    const effectiveMs = heartbeatBackoff({
      baseMs, idleMs, maxMs: backoff.maxMs, enabled: backoff.enabled,
    });
    return { baseMs, effectiveMs, idleMs, enabled: backoff.enabled === true, maxMs: backoff.maxMs };
  }

  function characterHeartbeatMs(characterId = '') {
    return heartbeatView(characterId).effectiveMs;
  }

  function priceTable() {
    if (state.priceTableCache) return state.priceTableCache;
    try { state.priceTableCache = resolvePriceTable(); } catch { state.priceTableCache = null; }
    return state.priceTableCache;
  }

  function flushCharacterCost(at = Date.now()) {
    const buckets = runtime.main.costBuckets;
    if (!buckets) return false;
    const tokens = totalTokensOf(buckets);
    if (tokens <= 0) { runtime.main.costBuckets = null; return false; }
    const characterId = String(runtime.main.characterId || contextCharacterId() || '');
    runtime.main.costBuckets = null;
    if (!characterId) return false;
    let cny = 0;
    try {
      const table = priceTable();
      if (table) cny = priceUsage(buckets, { model: runtime.main.model || 'deepseek-flash', at, table }).cost.total;
    } catch {}
    try { fleet?.noteTick?.(characterId, { at, costDelta: { tokens, cny } }); } catch {}
    return true;
  }

  function mainSessionId(characterId) {
    return `genzai-main-${String(characterId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}`;
  }

  async function blockedByLimits() {
    // 主循环是心脏：dailyMax/静默时段不再阻塞事件处理、心跳与恢复。
    // 静默只影响“主动想一次”（wakeMain reason=think/tick），见 wakeMain。
    // token 预算仍是硬闸：额度耗尽时不投新 prompt，但不把 main.running 置 false。
    // P12 起主循环用自己的额度（main），不再借「其他」。
    if (tokenBudget?.block) {
      try {
        const gate = await tokenBudget.block('main');
        if (gate?.blocked) return 'budget';
      } catch {}
    }
    return '';
  }

  function workConfig() {
    return subsystemsConfig(config()).work;
  }

  function workBase() {
    return path.resolve(String(workRoot || process.env.GENZAI_WORKSPACE_ROOT || PROJECT_ROOT));
  }

  function workAllowedRoots(cfg) {
    const base = workBase();
    return (Array.isArray(cfg.allowedRoots) && cfg.allowedRoots.length ? cfg.allowedRoots : ['_work'])
      .map((item) => path.isAbsolute(String(item)) ? path.resolve(String(item)) : path.resolve(base, String(item)));
  }

  function workRootFor(cfg) {
    return workAllowedRoots(cfg)[0] || path.join(workBase(), '_work');
  }

  function safeTaskFolder(command) {
    const raw = String(command.taskCode || command.id || 'task').trim();
    return raw.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, 'task').slice(0, 60) || 'task';
  }

  function workDirFor(command, cfg) {
    return path.join(workRootFor(cfg), 'tasks', safeTaskFolder(command));
  }

  function workSessionId(characterId, command) {
    const safeChar = String(characterId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 30);
    const safeTask = String(command.id || 'task').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 50) || 'task';
    return `genzai-work-${safeChar}-${safeTask}`;
  }

  function workPresetForLevel(level) {
    if (level === 1) return 'genzai-work-danger';
    if (level === 2) return 'genzai-work-safe';
    return 'genzai-work';
  }

  Object.assign(ctx, {
    wakeGateFor, capabilityCardFor, noteMainAwake, createMainState, mainStateFor, foregroundMainState, contextCharacterId, resolveCharacter, runAsMain, fleetSnapshot, mainStateForSession, characterOfSession, migrateKnownWorkspaces, config, mainMemoryWindow, rememberMainMemoryWindow, mainCfg, mainKernel, mainEnergyModeOf, mainEnergyLineFor, resetPromptDay, activeCommands, queueOwnerTargets, ownedCommandQueue, fleetEntryOf, paintCharacterAllowed, handoffBlocksFor, heartbeatView, characterHeartbeatMs, priceTable, flushCharacterCost, mainSessionId, blockedByLimits, workConfig, workBase, workAllowedRoots, workRootFor, safeTaskFolder, workDirFor, workSessionId, workPresetForLevel, characterDirOf, ownerNameOf, switchesFor, localDay, clockMinutes, inQuietHours, isTerminal,
  dshHome, readCurrentCharacter, listCharacters, characterPaths, pluginLog, bridgeStatus, startBridge, restartBridge, bridgeStaleReason, callBridge, wakeBiliCommand, currentDshUrl, getSchedulerStatus, startBiliScheduler, stopBiliScheduler, workRoot, tokenBudget, innerStateService, stateDir, localText, fleet, notifyPhone, mainLifeOf, isLifeSleeping,
    runtime, sessions, wakeGates, staleCancelAt, intentAnnounceFailAt, mainContext, fallbackMain, wakeGate,
    dshCtx,
  });
  return ctx;
}
