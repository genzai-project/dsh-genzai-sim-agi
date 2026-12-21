/**
 * @file lib/computer-lease.js
 * @role P71-S8/S9 电脑权限宿主服务：租约签发/续期/撤销/自动收回、活动心跳吸收、先问确认、审计、撤销时中止主循环 CUA；
 *       S9 追加单任务会话（queued/running/paused/done/failed/interrupted/expired）、进度、暂停/继续/取消、完成/失败报告。
 * @exports createComputerLeaseService, COMPUTER_REVOKE_REASONS
 * @depends ../../../src/computer-lease.js, ../../../src/computer-policy.js, ../../../src/computer-task.js, node:crypto, node:path
 * @note 这是**唯一**会写 computer-lease.json 的地方（工具守卫只读 + 写活动心跳）。
 *       租约状态以文件为准（跨进程：守卫/事件监听与页面/桌宠 API 各自读同一份）。
 *       撤销/到期时会：
 *         1) 立即删掉租约/确认/活动文件（守卫下一次调用立刻被拒，错误码 PET_COMPUTER_*）；
 *         2) 对正在用 CUA 的 genzai-main 会话调 `agent.cancel({kind:'hook'}, {keepInbox:true})` 中止进行中的回合；
 *         3) 调 `ctx.cuaPrograms.release(agent)` 释放 CUA 程序环境（在跑的程序以 aborted 失败）。
 *       这两步都是 best-effort；DSH 0.3.0 的 CUA 事件（cua/operation-submit）只读不可否决，
 *       真正的硬边界是「无租约工具的 schema 隐藏 + 执行期 guard」。
 * @ai 改这里前：① 不要记录输入文字/窗口标题/应用名/路径/截图；② 审计只走 appendComputerAudit；
 *      ③ 不要在撤销路径里 await 很久（撤销要立刻生效）；④ 设置里的预算只在 grant/renew 时进租约；
 *      ⑤ 任务记录（computer-task.json）只有本服务写；正文/摘要不进审计，摘要只进任务记录（≤120 字）供页面/气泡显示；
 *      ⑥ 暂停必须写盘成功才对主人报成功（守卫靠文件里的 paused 拒绝新调用）；任务步骤计数只在主循环会话的
 *      cua/operation-submit 事件里 +1，主循环自己报 done/failed 不能重置租约的步数/时长预算。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import {
  COMPUTER_DEFAULTS, normalizeComputerBudget, computerPaths,
  createComputerLease, renewComputerLease, updateComputerLease, removeComputerLease,
  readComputerLeaseState, readComputerLeaseRaw, touchComputerActivity, readComputerActivity,
  requestComputerAsk, readComputerPendingAsk, decideComputerAsk,
  appendComputerAudit, writeComputerHostInfo, writeUserActive, readUserActive,
  writeComputerTaskState, removeComputerTask,
} from '../../../src/computer-lease.js';
import {
  COMPUTER_REVOKE_REASONS, COMPUTER_RISK, CUA_TOOL_NAMES, isCuaToolName, classifyCuaOperationMethod,
} from '../../../src/computer-policy.js';
import {
  COMPUTER_TASK_ACTIVE_STATES, COMPUTER_TASK_LIMITS,
  taskStateForDisplay, normalizeTaskTotalSteps, cleanTaskSummary,
} from '../../../src/computer-task.js';
import { normalizePetSettings } from './pet-config.js';

export { COMPUTER_REVOKE_REASONS };

const TICK_MS = 1000;
const USER_ACTIVE_IDLE_MS = 1500;
const ACTIVE_TRACK_TTL_MS = 2 * 60 * 60 * 1000;

/** 预算归一：优先 getSettings().computer；缺省用 COMPUTER_DEFAULTS。 */
function budgetFrom(settings) {
  let s = settings;
  if (typeof settings === 'function') {
    try { s = settings(); } catch { s = null; }
  }
  if (!s || typeof s !== 'object') return normalizeComputerBudget({});
  // 允许传完整 pet settings：先走 pet-config 归一（坏值回默认）。
  try {
    const normalized = normalizePetSettings(s);
    return normalizeComputerBudget(normalized.computer);
  } catch {
    return normalizeComputerBudget(s);
  }
}

function sessionIdOf(agent) {
  try {
    return String(agent?.id ?? agent?.session?.id ?? '');
  } catch {
    return '';
  }
}

/**
 * @param {object} opts
 * @param {string} opts.stateDir 数据根（<data>；内部取 <data>/pet）
 * @param {() => object} [opts.getSettings] 当前 pet settings（归一后）
 * @param {() => string} [opts.getCharacterId] 当前运行角色 id（切角色→撤销）
 * @param {object} [opts.ctx] DSH/Cordis 上下文（事件/agents/cuaPrograms；测试可传假对象）
 * @param {(msg:string,...args:any[])=>void} [opts.pluginLog]
 * @param {() => number} [opts.now] 测试注入时钟
 */
export function createComputerLeaseService({
  stateDir = '', getSettings = null, getCharacterId = null, ctx = null, pluginLog = () => {}, now = () => Date.now(),
} = {}) {
  const root = path.join(String(stateDir || ''), 'pet');
  const bootId = crypto.randomUUID();
  const clock = () => Math.max(0, Math.round(Number(now()) || Date.now()));
  let started = false;
  let timer = null;
  let disposed = false;
  let hostPid = process.pid;
  let lastPresence = '';
  let lastCharacterId = '';
  const activeCuaAgents = new Map(); // sessionId -> { agent, count, at }
  const cuaSessions = new Map(); // sessionId -> last operation at (any CUA operation)
  const aborted = new Map(); // leaseId -> { steps?:true, task?:true }
  let unsubscribe = [];
  // P71-S9：单任务会话（内存镜像 + computer-task.json 签名文件；只有本服务写）。
  let task = null;
  let resumeNotifier = null;
  let lastTaskRequest = { key: '', at: 0, taskId: '' };

  function log(message) {
    try { pluginLog(`[computer-lease] ${message}`); } catch {}
  }

  function audit(event, actionKind = '', result = '', at = clock()) {
    return appendComputerAudit({ at, event, actionKind, result }, { root });
  }

  // ── P71-S9 任务会话 ──────────────────────────────────────────────────────────

  const LEASE_STATE_MESSAGES = Object.freeze({
    PET_COMPUTER_NO_LEASE: ['没有电脑权限（还没授权）', '点桌宠菜单第 9 个「电脑权限」授权后再派电脑任务'],
    PET_COMPUTER_LEASE_EXPIRED: ['电脑权限已到期', '点桌宠菜单第 9 个「电脑权限」重新授权后再派电脑任务'],
    PET_COMPUTER_LEASE_IDLE: ['连续 2 分钟没有电脑动作，电脑权限已自动收回', '点桌宠菜单第 9 个「电脑权限」重新授权后再派电脑任务'],
    PET_COMPUTER_LEASE_INVALID: ['电脑权限租约无效（DSH 重启/换角色/文件被改后旧授权作废）', '重新点桌宠菜单「电脑权限」授权后再派电脑任务'],
  });

  function leaseDeny(code) {
    const key = String(code || 'PET_COMPUTER_NO_LEASE');
    const [error, hint] = LEASE_STATE_MESSAGES[key] || ['电脑权限不可用', '点桌宠菜单第 9 个「电脑权限」授权后再试'];
    return { ok: false, code: key, error, hint };
  }

  function taskActiveNow() {
    return Boolean(task && COMPUTER_TASK_ACTIVE_STATES.includes(task.state));
  }

  function newTaskRecord({ source = 'main', leaseId = '', state = 'running', at = clock() } = {}) {
    const stampAt = Math.round(Number(at) || Date.now());
    return {
      version: 1,
      taskId: `ct-${crypto.randomBytes(5).toString('hex')}`,
      leaseId: String(leaseId || ''),
      source: String(source || 'main'),
      state,
      step: 0,
      totalSteps: 0,
      summary: '',
      code: '',
      reason: '',
      createdAt: stampAt,
      startedAt: state === 'running' ? stampAt : 0,
      updatedAt: stampAt,
      endedAt: 0,
    };
  }

  /** 写盘后才换内存镜像；required=true 时写失败返回 null 且不改内存（暂停用 fail-closed）。 */
  function persistTask(next, { required = false } = {}) {
    if (!next || typeof next !== 'object') return null;
    const written = writeComputerTaskState({ root, task: next });
    if (!written) {
      log('任务记录写盘失败');
      if (required) return null;
      task = { ...next };
      return task;
    }
    task = written;
    return task;
  }

  /** 把进行中的任务落到终态（已终态/无任务时不动）。 */
  function finalizeTask(nextState, { code = '', reason = '', summary = '', at = clock() } = {}) {
    if (!taskActiveNow()) return null;
    const stampAt = Math.round(Number(at) || Date.now());
    const next = {
      ...task,
      state: nextState,
      code: String(code || task.code || ''),
      reason: String(reason || task.reason || ''),
      summary: summary ? cleanTaskSummary(summary) : task.summary,
      updatedAt: stampAt,
      endedAt: stampAt,
    };
    return persistTask(next);
  }

  /**
   * 给状态/气泡/页面的任务视图（投影态；不含正文，不含 leaseId）。
   * @param {number} [at]
   */
  function taskView(at = clock()) {
    if (!task) return null;
    const stampAt = Math.round(Number(at) || Date.now());
    const st = readComputerLeaseState({ root, now: stampAt, pid: hostPid });
    const pending = readComputerPendingAsk({ root, now: stampAt });
    const sameLease = Boolean(st.valid && st.lease && String(st.lease.leaseId || '') === String(task.leaseId || ''));
    const display = taskStateForDisplay(task.state, { pendingAsk: sameLease && Boolean(pending) });
    return {
      id: String(task.taskId || ''),
      source: String(task.source || 'unknown'),
      state: display,
      active: COMPUTER_TASK_ACTIVE_STATES.includes(display),
      step: Math.max(0, Number(task.step) || 0),
      totalSteps: Math.max(0, Number(task.totalSteps) || 0),
      summary: String(task.summary || ''),
      code: String(task.code || ''),
      reason: String(task.reason || ''),
      startedAt: Number(task.startedAt) || 0,
      endedAt: Number(task.endedAt) || 0,
      createdAt: Number(task.createdAt) || 0,
      updatedAt: Number(task.updatedAt) || 0,
      ...(st.valid ? { remainingMs: Math.max(0, Number(st.taskRemainingMs) || 0) } : {}),
    };
  }

  /** 主循环 CUA 操作 → 任务进入 running；countStep 只对有副作用的输入计 step+1（只读观察计 0）；没有任务就新开（来源 main，绝不动租约预算计数）。 */
  function advanceTaskForOperation(leaseId, at, { countStep = true } = {}) {
    const leaseKey = String(leaseId || '');
    if (!leaseKey) return;
    let current = task;
    // 暂停期间守卫会拒绝，正常不会走到这里；万一事件晚到，不推进暂停的任务。
    if (current && current.leaseId === leaseKey && current.state === 'paused') return;
    if (!current || current.leaseId !== leaseKey || !COMPUTER_TASK_ACTIVE_STATES.includes(current.state)) {
      current = newTaskRecord({ source: 'main', leaseId: leaseKey, state: 'running', at });
      audit('task_start', '', 'main', at);
    } else if (current.state === 'queued') {
      current = { ...current, state: 'running', startedAt: current.startedAt || at };
      audit('task_start', '', 'queued', at);
    }
    persistTask({
      ...current,
      state: 'running',
      startedAt: current.startedAt || at,
      // P72-S8-fix：任务步数只统计有副作用的 CUA 输入/操控；只读观察单独计数，不推进 task.step。
      step: Math.max(0, Number(current.step) || 0) + (countStep === true ? 1 : 0),
      updatedAt: Math.round(Number(at) || Date.now()),
    });
  }

  function currentSettings() {
    try { return budgetFrom(getSettings); } catch { return normalizeComputerBudget({}); }
  }

  function characterIdNow() {
    try { return String(getCharacterId?.() || '').slice(0, 128); } catch { return ''; }
  }

  function agentForSession(sessionId) {
    const sid = String(sessionId || '');
    if (!sid) return null;
    try {
      const agents = ctx?.agents;
      if (agents && typeof agents.get === 'function') return agents.get(sid) || null;
      const list = typeof agents?.list === 'function' ? agents.list() : [];
      return (Array.isArray(list) ? list : []).find((a) => sessionIdOf(a) === sid) || null;
    } catch {
      return null;
    }
  }

  function presetOf(agent) {
    try {
      const presets = (typeof ctx?.get === 'function' ? ctx.get('agentPresets') : null) || ctx?.agentPresets;
      return String(presets?.composedPreset?.(agent?.ctx) ?? '');
    } catch {
      return '';
    }
  }

  function isMainSession(sessionId) {
    if (!sessionId) return false;
    if (activeCuaAgents.has(sessionId)) return true;
    const agent = agentForSession(sessionId);
    if (!agent) return false;
    return presetOf(agent) === 'genzai-main';
  }

  function mainAgents() {
    try {
      const agents = ctx?.agents;
      const list = typeof agents?.list === 'function' ? agents.list() : [];
      return (Array.isArray(list) ? list : []).filter((a) => presetOf(a) === 'genzai-main');
    } catch {
      return [];
    }
  }

  function releaseProgram(agent) {
    if (!agent) return;
    try {
      const programs = (typeof ctx?.get === 'function' ? ctx.get('cuaPrograms') : null) || ctx?.cuaPrograms;
      if (programs && typeof programs.release === 'function') {
        Promise.resolve(programs.release(agent)).catch(() => {});
      }
    } catch {}
  }

  /** 中止当前 CUA 任务：cancel 正在用 CUA 的会话（或在案的 genzai-main 活跃会话），并释放 CUA 程序环境。 */
  function abortCurrentCua(reason = 'abort') {
    const targets = new Map();
    for (const [sid, entry] of activeCuaAgents) {
      if (entry?.agent) targets.set(sid, entry.agent);
    }
    for (const [sid] of cuaSessions) {
      const agent = agentForSession(sid);
      if (agent) targets.set(sid, agent);
    }
    for (const agent of targets.values()) {
      try {
        if (typeof agent?.cancel === 'function') agent.cancel({ kind: 'hook', reason: `pet-computer-${reason}` }, { keepInbox: true });
      } catch {}
      releaseProgram(agent);
    }
    // 兜底：释放仍在 genzai-main 会话里的 CUA 程序环境（不会中止非 CUA 回合）。
    for (const agent of mainAgents()) {
      if (!targets.has(sessionIdOf(agent))) releaseProgram(agent);
    }
    audit('abort', '', reason);
    return targets.size;
  }

  function clearRunState() {
    activeCuaAgents.clear();
    cuaSessions.clear();
  }

  // ── 事件订阅 ──────────────────────────────────────────────────────────────
  function subscribe() {
    if (!ctx || typeof ctx.on !== 'function') return;
    const on = (event, listener) => {
      try {
        const off = ctx.on(event, listener);
        if (typeof off === 'function') unsubscribe.push(off);
        else if (off && typeof off.dispose === 'function') unsubscribe.push(() => off.dispose());
      } catch (error) {
        log(`订阅 ${event} 失败：${String(error?.message ?? error).slice(0, 120)}`);
      }
    };
    // 只跟踪 CUA 工具调用（用于撤销时精准中止；不改变任何放行判断）。
    on('tools/pre-execute', (exec, next) => {
      try {
        if (isCuaToolName(exec?.name) && exec?.agent) {
          const sid = sessionIdOf(exec.agent);
          if (sid) {
            const entry = activeCuaAgents.get(sid);
            if (entry) { entry.count += 1; entry.at = clock(); entry.agent = exec.agent; }
            else activeCuaAgents.set(sid, { agent: exec.agent, count: 1, at: clock() });
          }
        }
      } catch {}
      return next();
    });
    on('tools/post-execute', (exec, result, next) => {
      try {
        if (isCuaToolName(exec?.name)) {
          const sid = sessionIdOf(exec?.agent);
          const entry = sid ? activeCuaAgents.get(sid) : null;
          if (entry) {
            entry.count = Math.max(0, entry.count - 1);
            if (entry.count === 0) activeCuaAgents.delete(sid);
          }
        }
      } catch {}
      return next();
    });
    // DSH 0.3.0：每次向原生客户端提交操作都会发 cua/operation-submit（只读；参数含方法名，不含输入文字）。
    on('cua/operation-submit', (event) => {
      try { noteCuaOperation(event); } catch {}
    });
    log('已订阅 CUA 事件（tools/pre-execute、tools/post-execute、cua/operation-submit）');
  }

  /** 观察一次 CUA 实际操作：续活动、计步、超限则中止；审计只记方法名 token。 */
  function noteCuaOperation(event = {}) {
    const at = clock();
    const sid = String(event?.sessionId ?? '');
    const method = String(event?.method ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32) || 'operation';
    if (!sid) return;
    // 只认主循环会话：其它 DSH 会话的 CUA 操作不续我们的租约。
    if (!isMainSession(sid)) return;
    // 只读发现/观察（getCapabilities/listApps/getApp/listWindows/getState/screenshot 等）不算操作步数；
    // 有副作用的输入/操控（click/typeText/pressKey/paste/scroll/drag/...）才消耗 maxSteps 预算。
    // 一次 cua/operation-submit = 一次真实 native request（DSH 0.3.0 事件契约）；tools/pre-execute 只用于撤销时
    // 找到进行中的 agent，绝不按 tool call 次数计步。未知 method 保守按有副作用计。
    const readOnly = classifyCuaOperationMethod(method) === 'read_only';
    const state = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!state.valid || !state.lease) return;
    cuaSessions.set(sid, at);
    const lease = { ...state.lease };
    lease.lastActivityAt = Math.max(Number(lease.lastActivityAt) || 0, at);
    if (!Number(lease.taskStartedAt)) lease.taskStartedAt = at;
    if (readOnly) lease.readOnlyOperations = Math.max(0, Number(lease.readOnlyOperations) || 0) + 1;
    else lease.operations = Math.max(0, Number(lease.operations) || 0) + 1;
    updateComputerLease({ root, lease });
    // P71-S9：任务自己的步数（与租约预算分开；续期重置预算不倒退任务步数）。
    advanceTaskForOperation(lease.leaseId, at, { countStep: !readOnly });
    audit('cua_operation', method, readOnly ? 'read_only' : 'submitted', at);
    // 用递增后的 lease 判定（超 maxSteps 当下就中止；否则要等下一次 tick 才停）。
    enforceLimits(lease, at, { afterOperation: true });
  }

  /** 步数/任务时长超限 → 中止 + 审计（每个租约每种原因只做一次）。 */
  function enforceLimits(lease, at = clock(), { afterOperation = false } = {}) {
    if (!lease?.leaseId) return;
    const mark = aborted.get(lease.leaseId) || {};
    const ops = Math.max(0, Number(lease.operations) || 0);
    const maxSteps = Math.max(1, Number(lease.maxSteps) || COMPUTER_DEFAULTS.maxSteps);
    const taskStartedAt = Number(lease.taskStartedAt) || 0;
    const taskMs = Math.max(1000, Number(lease.taskMs) || COMPUTER_DEFAULTS.taskMinutes * 60_000);
    let hit = '';
    if (afterOperation ? ops > maxSteps : ops >= maxSteps) {
      if (!mark.steps) { mark.steps = true; hit = 'step_limit'; audit('cua_deny', '', 'step_limit', at); }
    }
    if (taskStartedAt > 0 && at >= taskStartedAt + taskMs) {
      if (!mark.task) { mark.task = true; hit = 'task_timeout'; audit('cua_deny', '', 'task_timeout', at); }
    }
    if (hit) {
      aborted.set(lease.leaseId, mark);
      // P71-S9：步数/时长超限 = 任务失败（不自动重试）；后续调用仍由守卫按 PET_COMPUTER_STEP_LIMIT/TASK_TIMEOUT 拒绝。
      if (taskActiveNow() && task.leaseId === lease.leaseId) {
        finalizeTask('failed', {
          code: hit === 'step_limit' ? 'PET_COMPUTER_STEP_LIMIT' : 'PET_COMPUTER_TASK_TIMEOUT',
          reason: hit,
          at,
        });
        audit('task_fail', '', hit, at);
      }
      abortCurrentCua(hit);
    }
  }

  // ── 生命周期 ──────────────────────────────────────────────────────────────
  function start() {
    if (started) return status();
    started = true;
    disposed = false;
    hostPid = process.pid;
    try {
      // 重启/加载 = 旧授权作废：清掉可能残留的租约/确认/活动（不删审计与 key）。
      removeComputerLease(root);
      task = null;
      removeComputerTask(root);
      lastTaskRequest = { key: '', at: 0, taskId: '' };
      writeComputerHostInfo({ root, bootId, now: clock(), pid: hostPid });
      writeUserActive({ root, active: false, idleMs: 0, now: clock() });
      lastCharacterId = characterIdNow();
      audit('host_start', '', 'ok');
    } catch (error) {
      log(`启动清理失败：${String(error?.message ?? error).slice(0, 160)}`);
    }
    subscribe();
    timer = setInterval(() => { try { tick(); } catch (error) { log(`tick 失败：${String(error?.message ?? error).slice(0, 120)}`); } }, TICK_MS);
    timer.unref?.();
    return status();
  }

  function stop({ reason = 'shutdown' } = {}) {
    if (!started) return status();
    const hadLease = Boolean(readComputerLeaseRaw(root));
    if (hadLease) revoke({ reason, source: 'host-stop' });
    if (taskActiveNow()) {
      finalizeTask('interrupted', { reason: tokenOf(reason) || 'shutdown', at: clock() });
      audit('task_interrupt', '', tokenOf(reason) || 'shutdown', clock());
    }
    try { audit('host_stop', '', 'ok'); } catch {}
    if (timer) { clearInterval(timer); timer = null; }
    for (const off of unsubscribe) { try { off(); } catch {} }
    unsubscribe = [];
    started = false;
    disposed = true;
    return status();
  }

  function tick(at = clock()) {
    const raw = readComputerLeaseRaw(root);
    if (!raw) {
      // 没租约：清掉可能残留的确认/活动（不动审计）；切角色检测不需要。
      if (taskActiveNow()) {
        finalizeTask('interrupted', { reason: 'lease_lost', at });
        audit('task_interrupt', '', 'lease_lost', at);
        clearRunState();
        aborted.clear();
      }
      return;
    }
    const state = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!state.valid) {
      const reason = state.reason || 'invalid';
      const expireReason = reason === 'expired' ? 'expired' : reason === 'idle' ? 'idle' : 'invalid';
      if (taskActiveNow()) {
        // P71-S9：授权到期/空闲/失效 → 任务 expired（其它原因 → interrupted）。
        const expiredTask = state.code === 'PET_COMPUTER_LEASE_EXPIRED' || state.code === 'PET_COMPUTER_LEASE_IDLE';
        finalizeTask(expiredTask ? 'expired' : 'interrupted', { reason: expireReason, at });
        audit(expiredTask ? 'task_expire' : 'task_interrupt', '', expireReason, at);
      }
      if (state.code === 'PET_COMPUTER_LEASE_EXPIRED') audit('lease_expire', '', 'expired', at);
      else if (state.code === 'PET_COMPUTER_LEASE_IDLE') audit('idle_expire', '', 'idle', at);
      else audit('lease_revoke', '', 'invalid', at);
      removeComputerLease(root);
      abortCurrentCua(reason === 'expired' ? 'expired' : reason === 'idle' ? 'idle' : 'invalid');
      clearRunState();
      aborted.clear();
      return;
    }
    let lease = { ...state.lease };
    let changed = false;
    // 吸收守卫写的活动心跳（让"电脑动作"续上 2 分钟空闲计时）。
    const activity = readComputerActivity(root);
    if (activity && activity.leaseId === lease.leaseId && activity.at > (Number(lease.lastActivityAt) || 0)) {
      lease.lastActivityAt = activity.at;
      if (!Number(lease.taskStartedAt)) lease.taskStartedAt = activity.at;
      changed = true;
    }
    // 当前角色变化 → 自动收回。
    const characterId = characterIdNow();
    if (characterId && lease.characterId && characterId !== lease.characterId) {
      if (taskActiveNow()) {
        finalizeTask('interrupted', { reason: 'character_switch', at });
        audit('task_interrupt', '', 'character_switch', at);
      }
      audit('lease_revoke', '', 'character_switch', at);
      removeComputerLease(root);
      abortCurrentCua('character_switch');
      clearRunState();
      return;
    }
    if (changed) updateComputerLease({ root, lease });
    enforceLimits(lease, at);
    // 长时间没动的跟踪条目清掉（防止 tools/post-execute 未触发时泄漏）。
    for (const [sid, entry] of activeCuaAgents) {
      if (at - Number(entry.at || 0) > ACTIVE_TRACK_TTL_MS) activeCuaAgents.delete(sid);
    }
    for (const [sid, last] of cuaSessions) {
      if (at - Number(last || 0) > ACTIVE_TRACK_TTL_MS) cuaSessions.delete(sid);
    }
  }

  // ── 对外操作 ──────────────────────────────────────────────────────────────
  function status(at = clock()) {
    const st = readComputerLeaseState({ root, now: at, pid: hostPid });
    const pending = readComputerPendingAsk({ root, now: at });
    const budget = currentSettings();
    return {
      ok: true,
      active: st.valid,
      code: st.code,
      reason: st.reason,
      leaseId: st.valid ? String(st.lease?.leaseId ?? '') : '',
      characterId: st.valid ? String(st.lease?.characterId ?? '') : '',
      grantedAt: st.valid ? Number(st.lease?.grantedAt) || 0 : 0,
      expiresAt: st.valid ? Number(st.lease?.expiresAt) || 0 : 0,
      remainingMs: st.valid ? st.remainingMs : 0,
      idleRemainingMs: st.valid ? st.idleRemainingMs : 0,
      taskRemainingMs: st.valid ? st.taskRemainingMs : 0,
      stepsUsed: st.valid ? st.stepsUsed : 0,
      stepsLeft: st.valid ? st.stepsLeft : 0,
      readOnlyOperations: st.valid ? Math.max(0, Number(st.readOnlyOperations) || 0) : 0,
      maxSteps: st.valid ? Number(st.lease?.maxSteps) || budget.maxSteps : budget.maxSteps,
      pendingAsk: pending ? { actionKind: pending.actionKind, at: pending.at, expiresAt: pending.expiresAt } : null,
      userActive: st.valid ? readUserActive(root, at) : false,
      // P71-S9：当前/最近一次电脑任务（投影态：等待确认/暂停/完成/失败/中断/过期；不含正文）。
      task: taskView(at),
      budget,
      serverTime: at,
    };
  }

  function grant({ source = 'menu' } = {}) {
    const at = clock();
    const existing = readComputerLeaseState({ root, now: at, pid: hostPid });
    const budget = currentSettings();
    let lease;
    if (existing.valid && existing.lease) {
      lease = renewComputerLease({ root, now: at, budget, lease: existing.lease });
      audit('lease_renew', '', 'grant', at);
    } else {
      lease = createComputerLease({
        root, now: at, budget, characterId: characterIdNow(), bootId, hostPid, leaseId: crypto.randomBytes(8).toString('hex'),
      });
      // 新授权 = 新会话：上一轮已结束的任务不再展示（审计保留）。
      task = null;
      removeComputerTask(root);
      lastTaskRequest = { key: '', at: 0, taskId: '' };
      aborted.clear();
      audit('lease_grant', '', tokenOf(source), at);
    }
    return { ...status(at), granted: true, leaseId: String(lease?.leaseId || '') };
  }

  function renew({ source = 'menu' } = {}) {
    const at = clock();
    const existing = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!existing.valid || !existing.lease) {
      return { ok: false, ...status(at), code: 'PET_COMPUTER_NO_LEASE', error: '还没有有效的电脑权限', hint: '点桌宠菜单第 9 个「电脑权限」授权后再续期' };
    }
    const lease = renewComputerLease({ root, now: at, budget: currentSettings(), lease: existing.lease });
    aborted.clear();
    audit('lease_renew', '', tokenOf(source), at);
    return { ...status(at), ok: true, leaseId: String(lease?.leaseId || ''), renewed: true };
  }

  function revoke({ reason = 'manual', source = 'api' } = {}) {
    const at = clock();
    const had = Boolean(readComputerLeaseRaw(root));
    const token = tokenOf(reason) || 'manual';
    // P71-S9：右键急停/取消/收回/到期 → 当前任务 interrupted（给主人回执；任务记录保留到下次授权）。
    if (taskActiveNow()) {
      finalizeTask('interrupted', { reason: token, at });
      audit('task_interrupt', '', token, at);
    }
    const removed = removeComputerLease(root);
    void removed;
    if (had) {
      audit('lease_revoke', '', token, at);
      abortCurrentCua(token);
    }
    clearRunState();
    aborted.clear();
    lastTaskRequest = { key: '', at: 0, taskId: '' };
    void source;
    return { ...status(at), revoked: had };
  }

  /** 主人点名允许一步 / 拒绝（来自页面或菜单）。 */
  function decideApproval(decision) {
    const at = clock();
    const lease = readComputerLeaseRaw(root);
    const approvalMs = Number(lease?.approvalMs) || COMPUTER_DEFAULTS.approvalSeconds * 1000;
    const result = decideComputerAsk({ root, decision, approvalMs, now: at });
    if (result.ok) audit('approval', result.actionKind, decision === 'allow' ? 'allow' : 'deny', at);
    return result;
  }

  /** 桌宠进程上报系统空闲（/status 或 /menu/report 带 idleMs）：主人在用键鼠 → 新 CUA 调用先等。 */
  function noteUserIdle(idleMs) {
    const ms = Number(idleMs);
    if (!Number.isFinite(ms) || ms < 0) return false;
    const active = ms < USER_ACTIVE_IDLE_MS;
    const key = `${active ? 1 : 0}:${Math.round(ms / 500)}`;
    if (key === lastPresence) return false;
    lastPresence = key;
    try { return writeUserActive({ root, active, idleMs: ms, now: clock() }); } catch { return false; }
  }

  /**
   * P71-S9 桌宠气泡入口：主人在租约有效时派一个电脑任务。
   * 只建任务记录（queued）并重置本任务预算；投递（console-inbox/唤醒主循环）由 pet-brain 走现有通道完成。
   * 同一任务短窗口内重复提交 → duplicate（不重复投递）；已有进行中的任务 → TASK_BUSY；暂停中 → TASK_PAUSED。
   */
  function requestTask({ text = '', source = 'pet_bubble', clientId = '', now = 0 } = {}) {
    const at = Math.max(0, Math.round(Number(now) || clock()));
    const body = String(text ?? '').trim();
    if (!body) {
      return { ok: false, code: 'PET_COMPUTER_TASK_EMPTY', error: '电脑任务内容呢？', hint: '例：电脑任务：打开记事本，输入 hello' };
    }
    const st = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!st.valid || !st.lease) return leaseDeny(st.code || 'PET_COMPUTER_NO_LEASE');
    const leaseId = String(st.lease.leaseId || '');
    if (task && task.leaseId === leaseId && task.state === 'paused') {
      return { ok: false, code: 'PET_COMPUTER_TASK_PAUSED', error: '电脑任务正暂停着', hint: '先在菜单/页面点「继续任务」或「取消任务」，再派新任务' };
    }
    const safeSource = String(source || 'pet_bubble').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 32) || 'pet_bubble';
    const requestKey = crypto.createHash('sha256').update(`${safeSource}|${body}`).digest('hex').slice(0, 24);
    if (task && task.leaseId === leaseId && COMPUTER_TASK_ACTIVE_STATES.includes(task.state)
      && lastTaskRequest.key === requestKey && lastTaskRequest.taskId === task.taskId
      && at - lastTaskRequest.at < COMPUTER_TASK_LIMITS.dedupeMs) {
      return { ok: true, duplicate: true, taskId: task.taskId, task: taskView(at), remainingMs: st.remainingMs };
    }
    if (task && task.leaseId === leaseId && COMPUTER_TASK_ACTIVE_STATES.includes(task.state)) {
      return { ok: false, code: 'PET_COMPUTER_TASK_BUSY', error: '已经有一个电脑任务在进行', hint: '等它做完，或先在菜单/页面点「取消任务」再派新的' };
    }
    // 主人发起的新任务 = 单任务预算重置（与续期同口径；只有宿主在主人入口能重置，主循环自己报告不能重置）。
    // 同时刷新活动时间：主人刚派了任务，不该因为「前 2 分钟没动作」在任务开始前被空闲收回（空闲计时仍 2 分钟）。
    const lease = { ...st.lease, taskStartedAt: 0, operations: 0, readOnlyOperations: 0, lastActivityAt: Math.max(Number(st.lease.lastActivityAt) || 0, at) };
    updateComputerLease({ root, lease });
    aborted.delete(leaseId);
    const next = {
      ...newTaskRecord({ source: safeSource, leaseId, state: 'queued', at }),
      createdAt: at,
      updatedAt: at,
    };
    if (!persistTask(next, { required: true })) {
      return { ok: false, code: 'PET_COMPUTER_TASK_WRITE', error: '电脑任务状态写盘失败', hint: '检查数据目录是否可写；任务没有开始' };
    }
    lastTaskRequest = { key: requestKey, at, taskId: task.taskId };
    audit('task_queued', '', safeSource, at);
    void clientId;
    return { ok: true, taskId: task.taskId, task: taskView(at), remainingMs: st.remainingMs };
  }

  /**
   * 主循环回报电脑任务进度/结果（home_pet action=computer）。
   * 只接受 running/done/failed；主循环不能借此重置租约的步数/时长预算，也不能覆盖暂停。
   */
  function reportTask({ state = '', totalSteps = 0, summary = '', source = 'main', now = 0 } = {}) {
    const at = Math.max(0, Math.round(Number(now) || clock()));
    const st = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!st.valid || !st.lease) return leaseDeny(st.code || 'PET_COMPUTER_NO_LEASE');
    const leaseId = String(st.lease.leaseId || '');
    const want = String(state || '').trim().toLowerCase();
    if (!['running', 'done', 'failed'].includes(want)) {
      return { ok: false, code: 'PET_COMPUTER_BAD_TASK_STATE', error: 'taskState 只能是 running / done / failed', hint: '用 home_pet(action="computer", taskState=..., totalSteps=..., text=...)' };
    }
    const clean = cleanTaskSummary(summary);
    const total = normalizeTaskTotalSteps(totalSteps);
    if (want === 'running') {
      if (task && task.leaseId === leaseId && task.state === 'paused') {
        return { ok: false, code: 'PET_COMPUTER_TASK_PAUSED', error: '电脑任务已暂停', hint: '等主人点「继续任务」后再继续；不要重试' };
      }
      let current = task;
      if (!current || current.leaseId !== leaseId || !COMPUTER_TASK_ACTIVE_STATES.includes(current.state)) {
        current = newTaskRecord({ source: String(source || 'main'), leaseId, state: 'running', at });
        audit('task_start', '', 'reported', at);
      } else if (current.state === 'queued') {
        current = { ...current, state: 'running', startedAt: current.startedAt || at };
        audit('task_start', '', 'queued', at);
      }
      const next = {
        ...current,
        state: 'running',
        startedAt: current.startedAt || at,
        updatedAt: at,
        totalSteps: total > 0 ? total : current.totalSteps,
        summary: clean || current.summary,
      };
      if (!persistTask(next)) {
        return { ok: false, code: 'PET_COMPUTER_TASK_WRITE', error: '电脑任务进度写盘失败', hint: '检查数据目录是否可写' };
      }
      return { ok: true, task: taskView(at), taskState: 'running' };
    }
    if (!task || task.leaseId !== leaseId || !COMPUTER_TASK_ACTIVE_STATES.includes(task.state)) {
      return { ok: false, code: 'PET_COMPUTER_NO_TASK', error: '现在没有进行中的电脑任务', hint: '只在真实开始/完成电脑任务时报告；不要重复报告' };
    }
    const nextState = want === 'done' ? 'done' : 'failed';
    const next = {
      ...task,
      state: nextState,
      updatedAt: at,
      endedAt: at,
      totalSteps: total > 0 ? total : task.totalSteps,
      summary: clean || task.summary,
      code: want === 'failed' ? 'PET_COMPUTER_TASK_FAILED' : '',
    };
    if (!persistTask(next)) {
      return { ok: false, code: 'PET_COMPUTER_TASK_WRITE', error: '电脑任务结果写盘失败', hint: '检查数据目录是否可写' };
    }
    audit(want === 'done' ? 'task_done' : 'task_fail', '', want === 'done' ? 'ok' : 'reported', at);
    lastTaskRequest = { key: '', at: 0, taskId: '' };
    return { ok: true, task: taskView(at), taskState: nextState };
  }

  /** 主人暂停当前电脑任务：写盘成功才返回成功；立即尽力中止正在跑的 CUA 回合/程序环境。 */
  function pauseTask({ source = 'api' } = {}) {
    const at = clock();
    const st = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!st.valid || !st.lease) return leaseDeny(st.code || 'PET_COMPUTER_NO_LEASE');
    const leaseId = String(st.lease.leaseId || '');
    if (!task || task.leaseId !== leaseId || !COMPUTER_TASK_ACTIVE_STATES.includes(task.state)) {
      return { ok: false, code: 'PET_COMPUTER_NO_TASK', error: '现在没有进行中的电脑任务', hint: '等主循环开始电脑任务后再暂停' };
    }
    if (task.state === 'paused') return { ...status(at), ok: true, action: 'pause', already: true };
    const next = { ...task, state: 'paused', updatedAt: at };
    if (!persistTask(next, { required: true })) {
      return { ...status(at), ok: false, code: 'PET_COMPUTER_TASK_WRITE', error: '电脑任务暂停状态写盘失败', hint: '先别继续操作；检查数据目录是否可写' };
    }
    abortCurrentCua('pause');
    audit('task_pause', '', tokenOf(source) || 'ok', at);
    return { ...status(at), ok: true, action: 'pause', paused: true };
  }

  /** 主人点「继续」：解除暂停；已开始过的任务经现有收件箱给主循环一条「继续」提示（同一任务，不重复执行）。 */
  async function resumeTask({ source = 'api' } = {}) {
    const at = clock();
    const st = readComputerLeaseState({ root, now: at, pid: hostPid });
    if (!st.valid || !st.lease) return leaseDeny(st.code || 'PET_COMPUTER_NO_LEASE');
    const leaseId = String(st.lease.leaseId || '');
    if (!task || task.leaseId !== leaseId || task.state !== 'paused') {
      return { ...status(at), ok: false, code: 'PET_COMPUTER_TASK_NOT_PAUSED', error: '电脑任务没有在暂停中', hint: '只有已暂停的任务才能继续' };
    }
    const resumeState = (Number(task.step) > 0 || Number(task.startedAt) > 0) ? 'running' : 'queued';
    const next = { ...task, state: resumeState, updatedAt: at };
    if (!persistTask(next, { required: true })) {
      return { ...status(at), ok: false, code: 'PET_COMPUTER_TASK_WRITE', error: '电脑任务继续状态写盘失败', hint: '任务仍保持暂停；检查数据目录' };
    }
    try {
      updateComputerLease({ root, lease: { ...st.lease, lastActivityAt: Math.max(Number(st.lease.lastActivityAt) || 0, at) } });
    } catch {}
    audit('task_resume', '', tokenOf(source) || 'ok', at);
    let nudge = null;
    if (resumeState === 'running' && typeof resumeNotifier === 'function') {
      try {
        nudge = await resumeNotifier({ taskId: task.taskId, source: task.source });
      } catch {
        nudge = { ok: false };
      }
    }
    return {
      ...status(at),
      ok: true,
      action: 'resume',
      resumed: true,
      ...(nudge ? { nudge: { ok: nudge.ok === true, delivery: nudge.delivery || null } } : {}),
    };
  }

  /** 取消电脑任务 = 中止 + 收回电脑权限（与右键急停同一安全语义，理由 token=task_cancel）。 */
  function cancelTask({ source = 'api' } = {}) {
    return { ...revoke({ reason: 'task_cancel', source }), action: 'cancel', cancelled: true };
  }

  /** 宿主内部：投递失败/异常时把进行中的任务落为 failed（不收回授权）。 */
  function failTask({ code = 'PET_COMPUTER_TASK_FAILED', reason = 'delivery_failed', summary = '', now = 0 } = {}) {
    const at = Math.max(0, Math.round(Number(now) || clock()));
    if (!taskActiveNow()) return { ok: false, code: 'PET_COMPUTER_NO_TASK', error: '现在没有进行中的电脑任务', hint: '' };
    const next = {
      ...task,
      state: 'failed',
      updatedAt: at,
      endedAt: at,
      code: String(code || 'PET_COMPUTER_TASK_FAILED').replace(/[^A-Za-z0-9_]/g, '').slice(0, 48),
      reason: (String(reason || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32)) || task.reason,
      summary: summary ? cleanTaskSummary(summary) : task.summary,
    };
    persistTask(next);
    audit('task_fail', '', tokenOf(reason) || 'failed', at);
    lastTaskRequest = { key: '', at: 0, taskId: '' };
    return { ok: true, task: taskView(at) };
  }

  /** 宿主接线：继续任务时经现有收件箱提醒主循环（pet-brain 注入）。 */
  function setTaskResumeNotifier(fn) {
    resumeNotifier = typeof fn === 'function' ? fn : null;
    return Boolean(resumeNotifier);
  }

  /** 测试/诊断用：注入 CUA 操作事件（不走 ctx）。 */
  function ingestCuaOperation(event) {
    noteCuaOperation(event);
  }

  return {
    root,
    bootId,
    start,
    stop,
    tick,
    status,
    grant,
    renew,
    revoke,
    // P71-S9：任务会话（单任务记录 + 预算重置/进度/暂停/继续/取消/失败落盘）。
    requestTask,
    reportTask,
    pauseTask,
    resumeTask,
    cancelTask,
    failTask,
    setTaskResumeNotifier,
    taskSnapshot: () => taskView(clock()),
    decideApproval,
    noteUserIdle,
    ingestCuaOperation,
    pendingAsk: () => readComputerPendingAsk({ root, now: clock() }),
    audit,
    /** 测试用：当前跟踪的 CUA 会话 id。 */
    trackedSessions: () => [...activeCuaAgents.keys()],
    get ctx() { return ctx; },
  };

  function tokenOf(value) {
    const text = String(value ?? '').trim();
    if (!text) return '';
    const safe = text.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 32);
    return /^[A-Za-z]/.test(safe) ? safe : `r_${safe}`;
  }
}

export { CUA_TOOL_NAMES, COMPUTER_RISK, requestComputerAsk, isCuaToolName, computerPaths, touchComputerActivity };
