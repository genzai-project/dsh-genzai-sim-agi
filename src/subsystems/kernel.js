/**
 * @file src/subsystems/kernel.js
 * @role P45 运行时内核的纯逻辑：状态机字段、任务台账、心跳文案、软提醒、恢复判定
 * @exports DEFAULT_KERNEL_STATE, normalizeKernelState, upsertKernelTask, closeKernelTask,
 *          openKernelTasks, hasOpenWork, decideLedgerAction, buildHeartbeatText,
 *          softTurnLimitDecision, shouldKeepAlive, recoveryDecision, PHASES,
 *          timeMs, turnEndPhase, planAutoResume, resetRecovery, tasksFromCommands, noteHeartbeat,
 *          MAIN_OFFLINE_WATCHDOG, planMainOfflineResume
 * @depends ./config.js（只读默认值）
 * @note 本文件不读文件、不写文件、不调 DSH；flag 关时 supervisor 完全不进这里。
 *       R2 只落地“可测的纯逻辑”，R3 才让常驻路径真正跑起来。
 */
import { DEFAULT_KERNEL_CONFIG, kernelConfig } from './config.js';

/** 常驻状态机的阶段；sleeping/handing-off/stopping 明确允许回合结束。 */
export const PHASES = Object.freeze(['starting', 'bootstrapped', 'resuming', 'running', 'waiting', 'acting', 'sleeping', 'handing-off', 'interrupted']);

export const DEFAULT_KERNEL_STATE = Object.freeze({
  version: 1,
  phase: 'idle',
  turnStartedAt: 0,
  heartbeatAt: 0,
  lastHeartbeatAt: 0,
  heartbeatText: '',
  lastProgressAt: 0,
  lastSignature: '',
  lastTurnEnd: '',
  stopReason: '',
  tasks: Object.freeze([]),
  recoveryCount: 0,
  lastRecoveryAt: 0,
  lastError: '',
  lastResult: '',
  steers: 0,
  spinCount: 0,
  keepAliveUntil: 0,
  // P54-R2：本回合第一次判定「卡住」的时间（0=本回合没卡住过）；turn/end 清 0。
  stuckEpisodeAt: 0,
});

const MAX_TASKS = 50;

function int(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
}

/** 兼容 ISO 字符串/毫秒数字；命令表 createdAt/updatedAt 是 ISO。 */
export function timeMs(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.max(0, Math.round(value)) : fallback;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return Math.max(0, Math.round(n));
  const ts = Date.parse(String(value));
  return Number.isFinite(ts) ? Math.max(0, ts) : fallback;
}

function text(value, max = 200) {
  return String(value ?? '').trim().slice(0, max);
}

/** 把任意 kernel 状态收敛成安全形状；tasks 只保留有 id/summary 的条目。 */
export function normalizeKernelState(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const d = DEFAULT_KERNEL_STATE;
  const tasks = Array.isArray(src.tasks)
    ? src.tasks
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      .map((item) => ({
        id: text(item.id, 64),
        kind: ['owner', 'command', 'wait', 'other'].includes(item.kind) ? item.kind : 'other',
        summary: text(item.summary, 80),
        ref: item.ref && typeof item.ref === 'object' && !Array.isArray(item.ref) ? item.ref : {},
        state: ['open', 'waiting', 'done', 'failed'].includes(item.state) ? item.state : 'open',
        createdAt: timeMs(item.createdAt),
        updatedAt: timeMs(item.updatedAt),
        dueAt: timeMs(item.dueAt),
        lastNote: text(item.lastNote, 160),
      }))
      .filter((item) => item.id)
      .slice(-MAX_TASKS)
    : [];
  return {
    ...d,
    ...src,
    version: 1,
    phase: PHASES.includes(String(src.phase)) ? String(src.phase) : d.phase,
    turnStartedAt: int(src.turnStartedAt),
    heartbeatAt: int(src.heartbeatAt),
    lastHeartbeatAt: int(src.lastHeartbeatAt),
    heartbeatText: text(src.heartbeatText, 500),
    lastProgressAt: int(src.lastProgressAt),
    lastSignature: text(src.lastSignature, 2000),
    lastTurnEnd: text(src.lastTurnEnd, 80),
    stopReason: text(src.stopReason, 80),
    tasks,
    recoveryCount: int(src.recoveryCount),
    lastRecoveryAt: int(src.lastRecoveryAt),
    lastError: text(src.lastError, 400),
    lastResult: text(src.lastResult, 200),
    steers: int(src.steers),
    spinCount: int(src.spinCount),
    keepAliveUntil: int(src.keepAliveUntil),
    stuckEpisodeAt: int(src.stuckEpisodeAt),
  };
}

/** 新增或更新一条任务；同 id 覆盖 summary/ref/state/dueAt，保留 createdAt。 */
export function upsertKernelTask(state, task, now = Date.now()) {
  const base = normalizeKernelState(state);
  const id = text(task?.id, 64);
  if (!id) return base;
  const entry = {
    id,
    kind: ['owner', 'command', 'wait', 'other'].includes(task?.kind) ? task.kind : 'other',
    summary: text(task?.summary, 80),
    ref: task?.ref && typeof task.ref === 'object' ? task.ref : {},
    state: ['open', 'waiting', 'done', 'failed'].includes(task?.state) ? task.state : 'open',
    createdAt: timeMs(task?.createdAt) || base.tasks.find((item) => item.id === id)?.createdAt || now,
    updatedAt: now,
    dueAt: timeMs(task?.dueAt),
    lastNote: text(task?.lastNote, 160),
  };
  const tasks = base.tasks.filter((item) => item.id !== id);
  tasks.push(entry);
  return { ...base, tasks: tasks.slice(-MAX_TASKS), lastProgressAt: now };
}

/** 收口一条任务（done/failed）；不存在时返回原状态。 */
export function closeKernelTask(state, id, outcome = 'done', note = '', now = Date.now()) {
  const base = normalizeKernelState(state);
  const key = text(id, 64);
  if (!base.tasks.some((item) => item.id === key)) return base;
  return {
    ...base,
    lastProgressAt: now,
    tasks: base.tasks.map((item) => (item.id === key
      ? { ...item, state: outcome === 'failed' ? 'failed' : 'done', updatedAt: now, lastNote: text(note, 160) }
      : item)),
  };
}

export function openKernelTasks(state) {
  return normalizeKernelState(state).tasks.filter((item) => item.state === 'open' || item.state === 'waiting');
}

/** 有没有“需要主循环动”的活；waiting 也算活（要等/要查），但可短 sleep。 */
export function hasOpenWork(tasks = []) {
  return Array.isArray(tasks) && tasks.some((item) => item.state === 'open' || item.state === 'waiting');
}

/**
 * 任务台账判定：
 * - open → act（直接做）
 * - waiting 未超时 → short-sleep（30–60 秒再查）
 * - waiting 超时 → act（去催/去查）
 * - 没有活 → wait（长 wait，心跳 5 分钟）
 * - 签名长期不变且有活 → spin（只提醒写交接，不硬停）
 */
export function decideLedgerAction({
  tasks = [],
  now = Date.now(),
  waitingMs = 60000,
  signature = '',
  lastSignature = '',
  lastProgressAt = 0,
  spinWindowMs = 30 * 60000,
} = {}) {
  const open = (Array.isArray(tasks) ? tasks : []).filter((item) => item.state === 'open' || item.state === 'waiting');
  if (!open.length) return { action: 'wait', reason: 'no-open-task' };
  const stale = signature && signature === lastSignature && lastProgressAt > 0 && now - lastProgressAt >= spinWindowMs;
  if (stale) return { action: 'spin', reason: 'signature-unchanged', tasks: open };
  const openNow = open.filter((item) => item.state === 'open');
  if (openNow.length) return { action: 'act', reason: 'open-task', task: openNow[0] };
  const due = open.filter((item) => item.state === 'waiting' && item.dueAt > 0 && now >= item.dueAt);
  if (due.length) return { action: 'act', reason: 'waiting-due', task: due[0] };
  return { action: 'short-sleep', reason: 'waiting', retryInMs: waitingMs, task: open[0] };
}

/** 紧凑心跳（≤500 字）：只给本轮事实，不复述规则。 */
export function buildHeartbeatText({
  now = Date.now(),
  phase = 'waiting',
  turnStartedAt = 0,
  heartbeatMs = DEFAULT_KERNEL_CONFIG.heartbeatMs,
  commands = [],
  unread = 0,
  lastResult = '',
  contextTokens = 0,
  budgetTokens = 300000,
  subsystems = {},
  tasks = [],
  steers = 0,
} = {}) {
  const minutes = turnStartedAt ? Math.max(0, Math.round((now - turnStartedAt) / 60000)) : 0;
  const active = Array.isArray(commands) ? commands.filter((item) => !['done', 'failed', 'cancelled'].includes(item?.state)) : [];
  const byState = {};
  for (const item of active) byState[item.state] = (byState[item.state] || 0) + 1;
  const commandLine = active.length
    ? `${active.length}（${Object.entries(byState).map(([k, v]) => `${k} ${v}`).join(' / ')}）`
    : '0';
  const runs = Object.entries(subsystems || {}).map(([id, mode]) => `${id} ${mode}`).join('｜') || '未读';
  const open = (Array.isArray(tasks) ? tasks : []).filter((item) => item.state === 'open' || item.state === 'waiting');
  const oldest = open.length ? Math.min(...open.map((item) => item.createdAt || now)) : 0;
  const lines = [
    `【心跳】${new Date(now).toLocaleString('zh-CN', { hour12: false })}`,
    `回合：${phase}｜${minutes} 分钟｜steer ${steers}`,
    `命令：${commandLine}${lastResult ? `｜最近 ${lastResult}` : ''}`,
    `未读：${unread}｜待处理：${open.length}${oldest ? `（最老 ${Math.max(0, Math.round((now - oldest) / 60000))} 分钟）` : ''}`,
    `上下文：${Math.round(contextTokens / 1000)}k/${Math.round(budgetTokens / 1000)}k`,
    `子系统：${runs}`,
    `心跳：${Math.round(heartbeatMs / 60000)} 分钟`,
  ];
  return lines.join('\n').slice(0, 500);
}

/**
 * 单轮软上限：2 小时只提醒写交接，不硬杀；同一提醒 10 分钟最多一次。
 */
export function softTurnLimitDecision({
  turnStartedAt = 0,
  now = Date.now(),
  limitMs = DEFAULT_KERNEL_CONFIG.softTurnLimitMs,
  lastNudgeAt = 0,
  cooldownMs = 600000,
} = {}) {
  if (!turnStartedAt || now - turnStartedAt < limitMs) return { nudge: false, reason: '' };
  if (lastNudgeAt && now - lastNudgeAt < cooldownMs) return { nudge: false, reason: 'cooldown' };
  return { nudge: true, reason: 'soft-turn-limit', minutes: Math.round((now - turnStartedAt) / 60000) };
}

/**
 * turn-stopping 是否续命。只在“有活、没睡、没交接、没到软上限、没超 steer 预算”时续。
 */
export function shouldKeepAlive({
  kernel = DEFAULT_KERNEL_CONFIG,
  state = DEFAULT_KERNEL_STATE,
  now = Date.now(),
  hasWork = false,
  turnStartedAt = 0,
} = {}) {
  const k = { ...DEFAULT_KERNEL_CONFIG, ...(kernel || {}) };
  const s = normalizeKernelState(state);
  if (k.turnStopping !== true) return { keep: false, reason: 'flag-off' };
  if (['sleeping', 'handing-off', 'interrupted'].includes(s.phase)) return { keep: false, reason: s.phase };
  if (!hasWork) return { keep: false, reason: 'no-work' };
  if (s.keepAliveUntil > 0 && now > s.keepAliveUntil) return { keep: false, reason: 'keep-alive-expired' };
  const started = Number(turnStartedAt) || s.turnStartedAt || 0;
  if (started > 0 && now - started >= k.softTurnLimitMs) return { keep: false, reason: 'soft-turn-limit' };
  if (s.steers >= k.turnStoppingMaxSteers) return { keep: false, reason: 'steer-budget' };
  return { keep: true, reason: 'work-open' };
}

/**
 * 恢复判定：会话不在→完整首启；在但上次非正常收尾→短续接一次；再失败→报主人。
 */
export function recoveryDecision({
  sessionExists = true,
  lastTurnEnd = '',
  recoveryCount = 0,
  maxRetries = 1,
} = {}) {
  if (!sessionExists) return { action: 'bootstrap', reason: 'session-missing' };
  const reason = String(lastTurnEnd ?? '').trim();
  if (['sleep', 'handoff', 'stop'].includes(reason)) return { action: 'none', reason: 'normal-end' };
  if (Number(recoveryCount) >= maxRetries) return { action: 'report', reason: 'retry-exhausted' };
  return { action: 'resume', reason: reason || 'interrupted' };
}

/**
 * P45：任何自动 resume 都先过这里。最多 1 次；第二次返回 exhausted，
 * supervisor 应置 sleeping + lastError + 审计/信箱，不再自动投 prompt。
 * 主人/事件手动唤醒时用 resetRecovery() 清零。
 */
export function planAutoResume(state, { now = Date.now(), maxRetries = 1 } = {}) {
  const base = normalizeKernelState(state);
  if (base.recoveryCount >= Math.max(1, Number(maxRetries) || 1)) {
    return {
      action: 'exhausted',
      state: { ...base, phase: 'sleeping', turnStartedAt: 0, lastError: 'recovery exhausted' },
    };
  }
  return {
    action: 'resume',
    state: {
      ...base,
      phase: 'resuming',
      recoveryCount: base.recoveryCount + 1,
      lastRecoveryAt: now,
    },
  };
}

/** 主人/事件手动唤醒：允许重新开始一次自动恢复预算。 */
export function resetRecovery(state, now = Date.now()) {
  return { ...normalizeKernelState(state), recoveryCount: 0, lastRecoveryAt: now, lastError: '' };
}

/** 从命令表派生任务台账项（不改命令表；同一 id 覆盖）。 */
export function tasksFromCommands(commands = [], now = Date.now()) {
  return (Array.isArray(commands) ? commands : [])
    .filter((item) => item && item.id && !['done', 'failed', 'cancelled'].includes(item.state))
    .map((item) => ({
      id: `cmd:${item.id}`,
      kind: 'command',
      summary: text(`${item.target || ''} ${item.state || ''} ${item.goal || ''}`, 80),
      ref: { commandId: item.id, target: item.target || '' },
      state: item.state === 'running' ? 'waiting' : 'open',
      createdAt: timeMs(item.createdAt, now),
      updatedAt: timeMs(item.updatedAt, now),
      dueAt: 0,
      lastNote: '',
    }));
}

/** 把本次心跳的签名/进度/文案写回；用于“原地打转”判断与 wait 返回体。 */
export function noteHeartbeat(state, {
  now = Date.now(), signature = '', heartbeatMs = DEFAULT_KERNEL_CONFIG.heartbeatMs, heartbeatText = '',
} = {}) {
  const base = normalizeKernelState(state);
  const changed = signature !== base.lastSignature;
  return {
    ...base,
    lastHeartbeatAt: now,
    heartbeatAt: now + heartbeatMs,
    lastSignature: signature,
    lastProgressAt: changed ? now : base.lastProgressAt,
    spinCount: changed ? 0 : base.spinCount + 1,
    ...(heartbeatText ? { heartbeatText: text(heartbeatText, 500) } : {}),
  };
}

/**
 * P45 / P61-R10：turn/end 后的阶段映射。
 * - 常驻开关开着（`residentMain && mainEnabled`）且正常收尾没活 → **waiting**（回 wait，会话不下线）：
 *   见 D-001「开关开着当前会话不下线，到上下文线照常交接」；
 * - 开关关着（旧行为）→ sleeping；有活/等事件 → waiting；
 * - 交接中 → handing-off；error/被杀 → interrupted；主人 stop 由 stopMain 写 sleeping。
 *
 * 纯函数：默认参数保持 P45 行为（不传开关 = 旧语义），单测见 `test-main-online` / `test-main-resident`。
 */
export function turnEndPhase({
  kind = '', hasWork = false, handingOff = false, stopReason = '',
  residentMain = false, mainEnabled = false,
} = {}) {
  const reason = String(kind ?? '').trim();
  if (handingOff) return 'handing-off';
  if (['sleep', 'stop'].includes(String(stopReason ?? '').trim())) return 'sleeping';
  if (reason === 'error') return 'interrupted';
  // P61-R10：开关开着 = 会话守在 wait；只有开关关/主人停才允许 sleeping（sleeping 的写点唯一化）。
  const online = residentMain === true && mainEnabled === true;
  const idlePhase = online ? 'waiting' : 'sleeping';
  if (reason === 'aborted') return hasWork ? 'waiting' : idlePhase;
  if (reason === 'completed') return hasWork ? 'waiting' : idlePhase;
  return hasWork ? 'waiting' : idlePhase;
}

/**
 * P61-R10：离线看门狗的阈值/限次（唯一写处；supervisor 与测试都读这里，别各写一套）。
 * - `thresholdMs`：条件连续成立多久才投一次（60 秒，够长到不打扰正在收尾的回合）；
 * - `cooldownMs`：两次投递的最小间隔（5 分钟）；
 * - `windowMs` / `maxPerHour`：滚动一小时最多 3 次（绝不刷屏、绝不自动重启会话）。
 */
export const MAIN_OFFLINE_WATCHDOG = Object.freeze({
  thresholdMs: 60000,
  cooldownMs: 300000,
  windowMs: 3600000,
  maxPerHour: 3,
});

/**
 * P61-R10：纯判定「主循环是不是离线了、这次该不该拉回」。
 *
 * 离线 = 主循环在跑 + 常驻开关开着（residentMain + main.enabled）+ 回合不在跑 + **不在 wait**
 * （`waitingSince === 0`）+ 不在交接/投递/重启恢复中。这个条件连续成立超过 `thresholdMs`
 * 才投一次 `wakeMain({reason:'offline-resume'})`；再受冷却与每小时上限约束。
 *
 * 返回 `offlineSince` 由调用方原样存回运行时（0 = 这拍不在离线 episode 里），
 * 这样「持续 61 秒」和「断开后重新计时」都由同一个纯函数管，单测不依赖时钟。
 *
 * @param {object} input
 * @param {boolean} input.running 主循环在跑
 * @param {boolean} input.mainEnabled 主循环开关（subsystems.main.enabled）
 * @param {boolean} input.residentMain 常驻内核开关
 * @param {boolean} input.turnActive 当前回合在跑
 * @param {number} input.waitingSince 进入 wait 的时间戳（0 = 不在 wait）
 * @param {boolean} input.handoffing 正在交接
 * @param {boolean} input.delivering 正在投递提示词
 * @param {boolean} input.restarting 正在启动/重启恢复
 * @param {number} input.now 当前毫秒
 * @param {number} input.offlineSince 上一拍的离线起点（0 = 还没开始计）
 * @param {number} input.lastFireAt 上次投递时间
 * @param {number[]} input.recentFires 最近投递时间戳（只保留一小时内）
 */
export function planMainOfflineResume({
  running = false,
  mainEnabled = false,
  residentMain = false,
  turnActive = false,
  waitingSince = 0,
  handoffing = false,
  delivering = false,
  restarting = false,
  now = Date.now(),
  offlineSince = 0,
  lastFireAt = 0,
  recentFires = [],
} = {}) {
  const at = timeMs(now, 0);
  const w = MAIN_OFFLINE_WATCHDOG;
  const base = { fire: false, offlineSince: 0, offlineMs: 0, nextEligibleAt: 0, reason: '', detail: '' };
  // 1) 根本不该管的情况：清掉离线计时，避免开关关掉后残留。
  if (running !== true) return { ...base, code: 'not-running' };
  if (mainEnabled !== true) return { ...base, code: 'switch-off' };
  if (residentMain !== true) return { ...base, code: 'kernel-off' };
  if (handoffing === true || delivering === true) return { ...base, code: 'handoff' };
  if (restarting === true) return { ...base, code: 'restarting' };
  if (turnActive === true) return { ...base, code: 'turn-active' };
  if (!(Number(waitingSince) === 0)) return { ...base, code: 'waiting' };
  // 2) 条件成立：从这一拍开始计（offlineSince 只会向后推，不会因时钟回拨变负）。
  const since = Number(offlineSince) > 0 && at >= Number(offlineSince) ? Number(offlineSince) : at;
  const offlineMs = Math.max(0, at - since);
  if (offlineMs < w.thresholdMs) {
    return { ...base, code: 'warming', offlineSince: since, offlineMs, nextEligibleAt: since + w.thresholdMs };
  }
  // 3) 限次：冷却优先于小时上限（先不打扰，再看预算）。
  const last = timeMs(lastFireAt, 0);
  if (last > 0 && at - last < w.cooldownMs) {
    return {
      ...base, code: 'cooldown', offlineSince: since, offlineMs,
      nextEligibleAt: Math.max(at + 1, last + w.cooldownMs),
    };
  }
  const inWindow = (Array.isArray(recentFires) ? recentFires : [])
    .map((item) => timeMs(item, 0))
    .filter((item) => item > 0 && at - item < w.windowMs && at >= item);
  if (inWindow.length >= w.maxPerHour) {
    const oldest = Math.min(...inWindow);
    return {
      ...base, code: 'hourly-limit', offlineSince: since, offlineMs,
      nextEligibleAt: Math.max(at + 1, oldest + w.windowMs),
    };
  }
  // 4) 该拉回了：投一次「回 wait」，不重启会话、不换会话。
  return {
    fire: true,
    code: 'offline',
    offlineSince: since,
    offlineMs,
    nextEligibleAt: at + w.cooldownMs,
    reason: 'offline-resume',
    detail: '常驻等待断了，重新进入 home_subsystem(wait)',
  };
}
