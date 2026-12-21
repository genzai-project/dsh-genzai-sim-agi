/**
 * @file src/subsystems/self-work.js
 * @role P62-R12：自选任务（她给自己排的活）的纯逻辑：任务形状/白名单/预算窗口/到点判定/汇报汇总
 * @exports SELF_WORK_KINDS, SELF_WORK_PAINT_KINDS, SELF_WORK_STATUSES, SELF_WORK_KIND_LABELS,
 *          DEFAULT_SELF_WORK_CONFIG, SELF_WORK_LIMITS, normalizeSelfWorkConfig, localDayOf,
 *          windowOf, parseDueAt, normalizeSelfWorkTask, normalizeSelfWorkDoc, planSelfWork,
 *          applySelfWorkWake, settleSelfWorkTask, noteSelfWorkDefer, completeSelfWorkTask,
 *          selfWorkPromptBlock, selfWorkReport, markSelfWorkReported, selfWorkStatusSummary
 * @depends (仅标准库；不读盘、不联网、不发 prompt)
 * @note 白名单与预算在这里只做“算”，不做“拦”：真正的硬闸在宿主层
 *       （genzai-tool-restrict 的 tools.guard → src/tool-scope.js 的 selfWorkToolDecision）。
 *       时间是本地时区；窗口按「本地零点起每 windowMinutes 一格」切，不新开定时器。
 * @ai 改这个文件前：① 任务种类白名单是行为边界，加种类必须同时改 config 默认值与测试；
 *     ② 不要在这里读 data/、不要产生绝对路径/令牌；③ 日志/汇报只写相对产物路径；
 *     ④ 默认关（enabled=false）时这里永远不产生 wake。
 */

/** 允许的自选任务种类（主人开的时候也只从这些里选）。 */
export const SELF_WORK_KINDS = Object.freeze(['memory', 'diary', 'topic', 'paint', 'video', 'music']);

/** 本地创作（烧 GPU、产物进 chengping 的那三种）。 */
export const SELF_WORK_PAINT_KINDS = Object.freeze(['paint', 'video', 'music']);

export const SELF_WORK_KIND_LABELS = Object.freeze({
  memory: '整理记忆草稿',
  diary: '写日记',
  topic: '准备第二天话题',
  paint: '本地画画',
  video: '本地视频',
  music: '本地音乐',
});

export const SELF_WORK_STATUSES = Object.freeze(['pending', 'woke', 'done', 'failed', 'cancelled']);

/** 默认配置（单一真源；config.js 的 DEFAULT_SUBSYSTEMS_CONFIG 引用这里）。 */
export const DEFAULT_SELF_WORK_CONFIG = Object.freeze({
  enabled: false,
  maxTasksPerWindow: 3,
  maxMinutesPerWindow: 30,
  gpuMinutesPerWindow: 20,
  reportHour: 8,
  allowedKinds: SELF_WORK_KINDS,
  // 窗口长度：默认 3 小时（本地零点起切）。只影响预算计数与「同一窗口别反复叫醒」。
  windowMinutes: 180,
});

export const SELF_WORK_LIMITS = Object.freeze({
  maxQueue: 20,
  maxNoteChars: 200,
  maxResultChars: 200,
  maxArtifactChars: 300,
  maxBudgetMinutes: 120,
  defaultBudgetMinutes: 10,
  /** 两次自选唤醒之间至少隔 60 秒，避免同一拍里反复叫醒。 */
  minWakeGapMs: 60_000,
  /** 失败最多重试一次：第二次失败就标 failed。 */
  maxAttempts: 2,
  retryDelayMs: 10 * 60_000,
  /** 睡眠 defer / 预算到顶的审计节流（同一个任务半小时最多记一条）。 */
  deferAuditGapMs: 30 * 60_000,
  /** 队列里 done/failed 保留天数（只留最近 7 天，避免文件无限涨）。 */
  keepDays: 7,
  /** 任务 due 时间最远排到 30 天后（防止写错年份把队列占死）。 */
  maxFutureMs: 30 * 24 * 60 * 60 * 1000,
});

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function bool(value, fallback = false) {
  return typeof value === 'boolean' ? value : fallback;
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function text(value, fallback = '', max = 400) {
  const raw = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!raw) return fallback;
  return Array.from(raw).slice(0, max).join('');
}

/** 本地日期 yyyy-mm-dd（不用 toISOString：那是 UTC，会跨日）。 */
export function localDayOf(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * 自选任务「窗口」：本地零点起每 windowMinutes 一格。
 * @returns {{key:string, index:number, start:number, end:number, minutes:number}}
 */
export function windowOf(now = Date.now(), windowMinutes = DEFAULT_SELF_WORK_CONFIG.windowMinutes) {
  const at = Number(now) || Date.now();
  const wm = clampInt(windowMinutes, DEFAULT_SELF_WORK_CONFIG.windowMinutes, 30, 1440);
  const d = new Date(at);
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const elapsed = Math.max(0, at - dayStart);
  const index = Math.floor(elapsed / (wm * 60_000));
  const start = dayStart + index * wm * 60_000;
  return { key: `${localDayOf(at)}#${index}`, index, start, end: start + wm * 60_000, minutes: wm };
}

/**
 * 解析 `at`：支持毫秒数 / ISO / `HH:MM`（本地，过了就排明天）/ `+30m`、`+2h`。
 * 解析不出来返回 0（调用方按 400 处理）。
 */
export function parseDueAt(value, now = Date.now()) {
  const at = Number(now) || Date.now();
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
  const raw = String(value ?? '').trim();
  if (!raw) return 0;
  const relative = raw.match(/^\+(\d{1,4})\s*(m|min|分钟|h|小时|时)?$/i);
  if (relative) {
    const amount = Number(relative[1]);
    if (!Number.isFinite(amount) || amount <= 0) return 0;
    const unit = String(relative[2] ?? 'm').toLowerCase();
    const ms = unit.startsWith('h') || unit === '小时' || unit === '时' ? amount * 3_600_000 : amount * 60_000;
    return at + ms;
  }
  const clock = raw.match(/^(\d{1,2}):(\d{2})$/);
  if (clock) {
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour > 23 || minute > 59) return 0;
    const d = new Date(at);
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0, 0).getTime();
    return target > at ? target : target + 24 * 60 * 60_000;
  }
  const parsed = Date.parse(raw);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return 0;
}

/** 归一自选任务配置：白名单种类、预算数字都在这里收口。 */
export function normalizeSelfWorkConfig(raw = {}) {
  const src = plainObject(raw);
  const d = DEFAULT_SELF_WORK_CONFIG;
  const kinds = (Array.isArray(src.allowedKinds) ? src.allowedKinds : d.allowedKinds)
    .map((item) => String(item ?? '').trim().toLowerCase())
    .filter((item) => SELF_WORK_KINDS.includes(item));
  return {
    enabled: bool(src.enabled, d.enabled),
    maxTasksPerWindow: clampInt(src.maxTasksPerWindow, d.maxTasksPerWindow, 1, 20),
    maxMinutesPerWindow: clampInt(src.maxMinutesPerWindow, d.maxMinutesPerWindow, 1, 240),
    gpuMinutesPerWindow: clampInt(src.gpuMinutesPerWindow, d.gpuMinutesPerWindow, 0, 240),
    reportHour: clampInt(src.reportHour, d.reportHour, 0, 23),
    allowedKinds: kinds.length ? Object.freeze([...new Set(kinds)]) : d.allowedKinds,
    windowMinutes: clampInt(src.windowMinutes, d.windowMinutes, 30, 1440),
  };
}

/** 产物路径只留相对路径；绝对路径/盘符/`..`/URL 一律拒绝（日志与汇报不带绝对路径）。 */
export function normalizeArtifactPath(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.length > SELF_WORK_LIMITS.maxArtifactChars) return '';
  if (/^[a-zA-Z]:[\\/]/.test(raw)) return '';
  if (raw.startsWith('/') || raw.startsWith('\\')) return '';
  if (/^[a-z]+:\/\//i.test(raw)) return '';
  if (raw.split(/[\\/]/).includes('..')) return '';
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '';
  return raw;
}

/**
 * 校验/归一新任务（来自 `home_subsystem(self-task)`）。
 * 校验顺序：开关 → 种类白名单 → 时间 → 预算。
 * @returns {{ok:true, task:object} | {ok:false, code:string, error:string, hint?:string}}
 */
export function normalizeSelfWorkTask(input = {}, config = DEFAULT_SELF_WORK_CONFIG, now = Date.now()) {
  const cfg = normalizeSelfWorkConfig(config);
  const at = Number(now) || Date.now();
  if (cfg.enabled !== true) {
    return {
      ok: false,
      code: 'SELF_WORK_DISABLED',
      error: '自选任务默认关着',
      hint: '先到「开关」页或配置里打开 subsystems.main.selfWork.enabled，再排任务',
    };
  }
  const src = plainObject(input);
  const kind = String(src.kind ?? src.task ?? '').trim().toLowerCase();
  if (!SELF_WORK_KINDS.includes(kind)) {
    return {
      ok: false,
      code: 'SELF_WORK_KIND',
      error: `不认识的活：${kind || '（空）'}`,
      hint: `只能是 ${cfg.allowedKinds.join(' / ')}`,
    };
  }
  if (!cfg.allowedKinds.includes(kind)) {
    return {
      ok: false,
      code: 'SELF_WORK_KIND_DISABLED',
      error: `这种活现在没开：${kind}`,
      hint: `当前允许：${cfg.allowedKinds.join(' / ')}`,
    };
  }
  const dueAt = parseDueAt(src.at ?? src.dueAt, at);
  if (!dueAt) {
    return {
      ok: false,
      code: 'SELF_WORK_AT',
      error: '时间看不懂',
      hint: '用 ISO（2026-12-10T23:30:00+08:00）或 HH:MM（23:30）、+30m',
    };
  }
  if (dueAt - at > SELF_WORK_LIMITS.maxFutureMs) {
    return {
      ok: false,
      code: 'SELF_WORK_AT_FUTURE',
      error: '排得太远了',
      hint: `最多排到 ${Math.round(SELF_WORK_LIMITS.maxFutureMs / 86_400_000)} 天后`,
    };
  }
  const budget = clampInt(src.budgetMinutes, SELF_WORK_LIMITS.defaultBudgetMinutes, 1, SELF_WORK_LIMITS.maxBudgetMinutes);
  const id = String(src.id ?? '').replace(/[\r\n\t]/g, '').trim().slice(0, 60)
    || `sw-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return {
    ok: true,
    task: {
      id,
      kind,
      note: text(src.note, '', SELF_WORK_LIMITS.maxNoteChars),
      dueAt: Math.round(dueAt),
      budgetMinutes: budget,
      status: 'pending',
      createdAt: at,
      wokeAt: 0,
      attempts: 0,
      lastDeferAt: 0,
      doneAt: 0,
      result: '',
      artifact: '',
    },
  };
}

function normalizeTask(raw, now) {
  const src = plainObject(raw);
  const kind = String(src.kind ?? '').trim().toLowerCase();
  if (!SELF_WORK_KINDS.includes(kind)) return null;
  const dueAt = Number(src.dueAt);
  if (!Number.isFinite(dueAt) || dueAt <= 0) return null;
  const id = String(src.id ?? '').trim().slice(0, 60);
  if (!id) return null;
  const status = SELF_WORK_STATUSES.includes(String(src.status ?? '')) ? String(src.status) : 'pending';
  const attempts = clampInt(src.attempts, 0, 0, 9);
  return {
    id,
    kind,
    note: text(src.note, '', SELF_WORK_LIMITS.maxNoteChars),
    dueAt: Math.round(dueAt),
    budgetMinutes: clampInt(src.budgetMinutes, SELF_WORK_LIMITS.defaultBudgetMinutes, 1, SELF_WORK_LIMITS.maxBudgetMinutes),
    status,
    createdAt: Number(src.createdAt) || Number(now) || Date.now(),
    wokeAt: Number(src.wokeAt) || 0,
    attempts,
    lastDeferAt: Number(src.lastDeferAt) || 0,
    doneAt: Number(src.doneAt) || 0,
    result: text(src.result, '', SELF_WORK_LIMITS.maxResultChars),
    artifact: normalizeArtifactPath(src.artifact),
  };
}

/** 空文档（默认关时也能安全读：不建目录、不写盘）。 */
export function emptySelfWorkDoc(characterId = '') {
  return {
    version: 1,
    characterId: String(characterId ?? ''),
    tasks: [],
    window: { key: '', tasks: 0, minutes: 0, gpuMinutes: 0, lastWakeAt: 0, lastBudgetAt: 0, activeTaskId: '' },
    report: { lastDay: '', lastAt: 0, lastAttemptAt: 0 },
    updatedAt: 0,
  };
}

/** 读入的 JSON → 安全形状；坏行/坏字段丢弃，不抛。 */
export function normalizeSelfWorkDoc(raw, { characterId = '' } = {}) {
  const src = plainObject(raw);
  const base = emptySelfWorkDoc(characterId || src.characterId || '');
  const tasks = (Array.isArray(src.tasks) ? src.tasks : [])
    .map((item) => normalizeTask(item, base.updatedAt))
    .filter(Boolean)
    .slice(-SELF_WORK_LIMITS.maxQueue);
  const window = plainObject(src.window);
  const report = plainObject(src.report);
  return {
    ...base,
    characterId: String(characterId || src.characterId || ''),
    tasks,
    window: {
      key: String(window.key ?? ''),
      tasks: clampInt(window.tasks, 0, 0, 999),
      minutes: clampInt(window.minutes, 0, 0, 9999),
      gpuMinutes: clampInt(window.gpuMinutes, 0, 0, 9999),
      lastWakeAt: Number(window.lastWakeAt) || 0,
      lastBudgetAt: Number(window.lastBudgetAt) || 0,
      activeTaskId: String(window.activeTaskId ?? '').slice(0, 60),
    },
    report: {
      lastDay: String(report.lastDay ?? ''),
      lastAt: Number(report.lastAt) || 0,
      lastAttemptAt: Number(report.lastAttemptAt) || 0,
    },
  };
}

/** 当前窗口的使用量：窗口换了就从 0 起算（不写盘，只是读数）。 */
export function windowUsageOf(doc, now = Date.now(), config = DEFAULT_SELF_WORK_CONFIG) {
  const cfg = normalizeSelfWorkConfig(config);
  const win = windowOf(now, cfg.windowMinutes);
  const current = plainObject(doc?.window);
  const same = String(current.key ?? '') === win.key;
  return {
    key: win.key,
    start: win.start,
    end: win.end,
    tasks: same ? clampInt(current.tasks, 0, 0, 999) : 0,
    minutes: same ? clampInt(current.minutes, 0, 0, 9999) : 0,
    gpuMinutes: same ? clampInt(current.gpuMinutes, 0, 0, 9999) : 0,
    lastWakeAt: same ? Number(current.lastWakeAt) || 0 : 0,
    lastBudgetAt: same ? Number(current.lastBudgetAt) || 0 : 0,
    activeTaskId: same ? String(current.activeTaskId ?? '').slice(0, 60) : '',
  };
}

function byDue(a, b) {
  return Number(a.dueAt) - Number(b.dueAt);
}

/** 到点的第一个 pending 任务（按 dueAt 升序）。 */
export function dueTaskOf(doc, now = Date.now()) {
  const tasks = (Array.isArray(doc?.tasks) ? doc.tasks : [])
    .filter((task) => task.status === 'pending')
    .sort(byDue);
  const at = Number(now) || Date.now();
  return tasks.find((task) => Number(task.dueAt) <= at) ?? null;
}

/** 下一个还没到点的 pending 任务时间（没有返回 0）。 */
export function nextDueAt(doc) {
  const tasks = (Array.isArray(doc?.tasks) ? doc.tasks : [])
    .filter((task) => task.status === 'pending')
    .sort(byDue);
  return tasks.length ? Number(tasks[0].dueAt) || 0 : 0;
}

/**
 * 排期判定（纯）：关着/没到点/睡着/预算到顶/冷却，各自回一个动作，不产生副作用。
 * @param {{doc?:object, config?:object, now?:number, sleeping?:boolean}} input
 * @returns {{action:'off'|'idle'|'defer-sleep'|'budget'|'cooldown'|'wake', reason?:string,
 *   task?:object, usage?:object, nextDueAt?:number, gpuCost?:number}}
 */
export function planSelfWork({ doc = null, config = DEFAULT_SELF_WORK_CONFIG, now = Date.now(), sleeping = false } = {}) {
  const cfg = normalizeSelfWorkConfig(config);
  const at = Number(now) || Date.now();
  const safe = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  if (cfg.enabled !== true) return { action: 'off' };
  const usage = windowUsageOf(safe, at, cfg);
  const task = dueTaskOf(safe, at);
  if (!task) return { action: 'idle', nextDueAt: nextDueAt(safe), usage };
  if (sleeping === true) return { action: 'defer-sleep', task, usage, reason: 'sleep' };
  if (usage.tasks >= cfg.maxTasksPerWindow) {
    return { action: 'budget', reason: 'tasks', task, usage };
  }
  if (usage.minutes >= cfg.maxMinutesPerWindow) {
    return { action: 'budget', reason: 'minutes', task, usage };
  }
  const gpuCost = SELF_WORK_PAINT_KINDS.includes(task.kind) ? Math.max(1, Number(task.budgetMinutes) || 1) : 0;
  if (gpuCost > 0 && usage.gpuMinutes + gpuCost > cfg.gpuMinutesPerWindow) {
    return { action: 'budget', reason: 'gpu', task, usage, gpuCost };
  }
  if (usage.lastWakeAt > 0 && at - usage.lastWakeAt < SELF_WORK_LIMITS.minWakeGapMs) {
    return { action: 'cooldown', task, usage };
  }
  return { action: 'wake', task, usage, gpuCost };
}

function withTask(doc, id, mutator) {
  const next = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  let changed = false;
  next.tasks = next.tasks.map((task) => {
    if (task.id !== id) return task;
    changed = true;
    return { ...task, ...mutator(task) };
  });
  return { doc: next, changed };
}

/**
 * 应用一次唤醒：任务转 woke、窗口计数 +1（分钟数按预算计，paint 种类同时记 GPU 分钟）。
 * @returns {{doc:object, task:object|null}}
 */
export function applySelfWorkWake(doc, plan, now = Date.now()) {
  const at = Number(now) || Date.now();
  const task = plan?.task ?? null;
  if (!task) return { doc: normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' }), task: null };
  const { doc: next, changed } = withTask(doc, task.id, (current) => ({
    status: 'woke',
    wokeAt: at,
    attempts: Number(current.attempts) || 0,
  }));
  if (!changed) return { doc: next, task: null };
  const usage = plan?.usage && typeof plan.usage === 'object' ? plan.usage : windowUsageOf(next, at);
  const gpuCost = Number(plan?.gpuCost) || 0;
  next.window = {
    key: String(usage.key ?? ''),
    tasks: Number(usage.tasks) + 1,
    minutes: Number(usage.minutes) + Math.max(1, Number(task.budgetMinutes) || 1),
    gpuMinutes: Number(usage.gpuMinutes) + gpuCost,
    lastWakeAt: at,
    lastBudgetAt: Number(usage.lastBudgetAt) || 0,
    activeTaskId: String(task.id ?? ''),
  };
  next.updatedAt = at;
  return { doc: next, task: next.tasks.find((item) => item.id === task.id) ?? null };
}

/**
 * 一次自选回合收尾：
 * - `done`：任务标 done，记结果/相对产物路径；
 * - 失败/没交付：attempts+1；没到 2 次就回到 pending（10 分钟后重试），到 2 次标 failed。
 * @param {object} doc
 * @param {{taskId?:string, ok?:boolean, result?:string, artifact?:string, now?:number}} input
 * @returns {{doc:object, task:object|null, changed:boolean, retryAt:number}}
 */
export function settleSelfWorkTask(doc, { taskId = '', ok = false, result = '', artifact = '', now = Date.now() } = {}) {
  const at = Number(now) || Date.now();
  const id = String(taskId ?? '').trim();
  const base = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  const target = id
    ? base.tasks.find((task) => task.id === id)
    : [...base.tasks].reverse().find((task) => task.status === 'woke');
  if (!target) return { doc: base, task: null, changed: false, retryAt: 0 };
  const resultText = text(result, ok ? '做完了' : '没做成', SELF_WORK_LIMITS.maxResultChars);
  const artifactPath = normalizeArtifactPath(artifact);
  if (ok === true) {
    const { doc: next } = withTask(base, target.id, () => ({
      status: 'done',
      doneAt: at,
      result: resultText,
      artifact: artifactPath,
    }));
    next.updatedAt = at;
    return { doc: next, task: next.tasks.find((item) => item.id === target.id) ?? null, changed: true, retryAt: 0 };
  }
  const attempts = (Number(target.attempts) || 0) + 1;
  const failed = attempts >= SELF_WORK_LIMITS.maxAttempts;
  const retryAt = failed ? 0 : at + SELF_WORK_LIMITS.retryDelayMs;
  const { doc: next } = withTask(base, target.id, () => ({
    status: failed ? 'failed' : 'pending',
    attempts,
    dueAt: failed ? target.dueAt : retryAt,
    doneAt: failed ? at : 0,
    wokeAt: 0,
    result: resultText,
    artifact: '',
  }));
  next.updatedAt = at;
  return { doc: next, task: next.tasks.find((item) => item.id === target.id) ?? null, changed: true, retryAt };
}

/** 到点但这回合没交付（模型选择 wait）：回到 pending，保留 dueAt，不记失败次数。 */
export function releaseSelfWorkTask(doc, taskId = '', now = Date.now()) {
  const at = Number(now) || Date.now();
  const id = String(taskId ?? '').trim();
  if (!id) return { doc: normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' }), changed: false };
  const { doc: next, changed } = withTask(doc, id, () => ({ status: 'pending', wokeAt: 0 }));
  if (changed) next.updatedAt = at;
  return { doc: next, changed };
}

/** 睡眠/预算到顶时给任务记一笔 defer（节流：同一任务半小时最多审计一次）。 */
export function noteSelfWorkDefer(doc, taskId = '', now = Date.now(), { gapMs = SELF_WORK_LIMITS.deferAuditGapMs } = {}) {
  const at = Number(now) || Date.now();
  const id = String(taskId ?? '').trim();
  if (!id) return { doc: normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' }), audit: false };
  const base = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  const target = base.tasks.find((task) => task.id === id);
  if (!target) return { doc: base, audit: false };
  const last = Number(target.lastDeferAt) || 0;
  if (last > 0 && at - last < Math.max(60_000, Number(gapMs) || SELF_WORK_LIMITS.deferAuditGapMs)) {
    return { doc: base, audit: false };
  }
  const { doc: next } = withTask(base, id, () => ({ lastDeferAt: at }));
  next.updatedAt = at;
  return { doc: next, audit: true };
}

/** 预算到顶的审计节流（一个窗口最多记一条）。 */
export function noteSelfWorkBudget(doc, now = Date.now()) {
  const at = Number(now) || Date.now();
  const base = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  const usage = windowUsageOf(base, at);
  if (usage.lastBudgetAt > 0 && at - usage.lastBudgetAt < 5 * 60_000) return { doc: base, audit: false };
  base.window = { ...usage, lastBudgetAt: at, activeTaskId: usage.activeTaskId ?? '' };
  base.updatedAt = at;
  return { doc: base, audit: true };
}

/**
 * 她完成/收尾任务用的纯入口（route 的 changes 解析）。
 * @returns {{ok:true, status:'done'|'failed', taskId:string, result:string, artifact:string}
 *   | {ok:false, code:string, error:string, hint?:string}}
 */
export function parseSelfWorkCompletion(changes = {}) {
  const src = plainObject(changes);
  const status = String(src.status ?? src.state ?? '').trim().toLowerCase();
  if (!['done', 'failed'].includes(status)) {
    return {
      ok: false,
      code: 'SELF_WORK_STATUS',
      error: `收尾状态只能是 done / failed（收到 ${status || '空'}）`,
      hint: '做完用 changes={status:"done", result:"一句话", artifact:"chengping/GENZAI/<日期>/x.png"}',
    };
  }
  const artifactRaw = String(src.artifact ?? src.path ?? '').trim();
  const artifact = normalizeArtifactPath(artifactRaw);
  if (artifactRaw && !artifact) {
    return {
      ok: false,
      code: 'SELF_WORK_ARTIFACT',
      error: '产物路径要写相对路径（日志不留绝对路径）',
      hint: '例：chengping/GENZAI/2026-12-10/paint-1.png',
    };
  }
  return {
    ok: true,
    status,
    taskId: String(src.id ?? src.taskId ?? '').trim(),
    result: text(src.result, status === 'done' ? '做完了' : '没做成', SELF_WORK_LIMITS.maxResultChars),
    artifact,
  };
}

/** 自选任务的短提示词块（≤400 字；不新增提示词段，走 buildMainTickPrompt 的旁路）。 */
export function selfWorkPromptBlock({ task = null, config = DEFAULT_SELF_WORK_CONFIG, usage = null } = {}) {
  const cfg = normalizeSelfWorkConfig(config);
  if (!task) return '';
  const u = usage && typeof usage === 'object' ? usage : { tasks: 0, minutes: 0, gpuMinutes: 0 };
  const kindLabel = SELF_WORK_KIND_LABELS[task.kind] ?? task.kind;
  const note = text(task.note, '', 80);
  const lines = [
    `【自选任务】现在是自选时间：这次排的是「${kindLabel}」，预算 ${Math.max(1, Number(task.budgetMinutes) || 1)} 分钟。`,
    `本窗口已做 ${Number(u.tasks) || 0}/${cfg.maxTasksPerWindow} 件、约 ${Number(u.minutes) || 0}/${cfg.maxMinutesPerWindow} 分钟；` +
      `只能从白名单选 1–3 件：整理记忆草稿 / 写日记 / 准备第二天话题 / 本地画画·视频·音乐。`,
    note ? `这次想做的：${note}` : '',
    '不想做就 home_subsystem(action="wait")；做完用 home_subsystem(action="self-task", changes={status:"done", result:"一句话", artifact:"相对路径"})。',
    '硬规矩：不对外发 QQ/B站、不改配置、不删文件、不读密钥；本地创作只走 home_command(target=paint)，产物进 chengping。',
  ].filter(Boolean);
  const block = lines.join('\n');
  return block.length <= 400 ? block : `${block.slice(0, 399)}…`;
}

/**
 * 早上汇报：reportHour 之后、当天还没报过、且自上次汇报以来有 done/failed 记录才出。
 * @param {{doc?:object, logEntries?:Array<object>, config?:object, now?:number}} input
 * @returns {{due:boolean, reason?:string, day?:string, sinceMs?:number, count?:number, text?:string}}
 */
export function selfWorkReport({ doc = null, logEntries = [], config = DEFAULT_SELF_WORK_CONFIG, now = Date.now() } = {}) {
  const cfg = normalizeSelfWorkConfig(config);
  const at = Number(now) || Date.now();
  if (cfg.enabled !== true) return { due: false, reason: 'off' };
  const base = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  const hour = new Date(at).getHours();
  if (hour < cfg.reportHour) return { due: false, reason: 'before-hour' };
  const day = localDayOf(at);
  if (String(base.report.lastDay ?? '') === day) return { due: false, reason: 'reported' };
  // 上一次汇报之后；从没报过就看最近 24 小时（「昨晚」）。
  const sinceMs = Number(base.report.lastAt) > 0 ? Number(base.report.lastAt) : at - 24 * 60 * 60_000;
  const entries = (Array.isArray(logEntries) ? logEntries : [])
    .filter((entry) => entry && typeof entry === 'object')
    .filter((entry) => Number(entry.atMs ?? Date.parse(String(entry.at ?? ''))) >= sinceMs)
    .filter((entry) => ['done', 'failed'].includes(String(entry.action ?? '')))
    .sort((a, b) => Number(a.atMs ?? 0) - Number(b.atMs ?? 0));
  if (!entries.length) return { due: false, reason: 'empty', day, sinceMs };
  const done = entries.filter((entry) => String(entry.action) === 'done');
  const failed = entries.filter((entry) => String(entry.action) === 'failed');
  const lines = [`【早报】昨晚我做了 ${done.length} 件、没做成 ${failed.length} 件。`];
  for (const entry of done.slice(-6)) {
    const label = SELF_WORK_KIND_LABELS[String(entry.kind ?? '')] ?? String(entry.kind ?? '自选任务');
    const result = text(entry.result, '', 60);
    const artifact = normalizeArtifactPath(entry.artifact);
    lines.push(`· ${label}：${result || '做完了'}${artifact ? `（${artifact}）` : ''}`);
  }
  for (const entry of failed.slice(-4)) {
    const label = SELF_WORK_KIND_LABELS[String(entry.kind ?? '')] ?? String(entry.kind ?? '自选任务');
    const reason = text(entry.result, '没做成', 60);
    lines.push(`· ${label}：没做成（${reason}）`);
  }
  const body = lines.join('\n');
  return { due: true, day, sinceMs, count: entries.length, text: body.length <= 600 ? body : `${body.slice(0, 599)}…` };
}

/** 记「今天报过了」（失败重试由调用方用 lastAttemptAt 节流）。 */
export function markSelfWorkReported(doc, now = Date.now()) {
  const at = Number(now) || Date.now();
  const next = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  next.report = { lastDay: localDayOf(at), lastAt: at, lastAttemptAt: at };
  next.updatedAt = at;
  return next;
}

/** 试过但没成功：只记尝试时间，不记 lastDay（下次还能再试）。 */
export function markSelfWorkReportAttempt(doc, now = Date.now()) {
  const at = Number(now) || Date.now();
  const next = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  next.report = { ...next.report, lastAttemptAt: at };
  next.updatedAt = at;
  return next;
}

/** 队列裁剪：done/failed/cancelled 只留最近 keepDays 天；总数不超过 maxQueue。 */
export function pruneSelfWorkDoc(doc, now = Date.now()) {
  const at = Number(now) || Date.now();
  const next = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  const cutoff = at - SELF_WORK_LIMITS.keepDays * 86_400_000;
  const kept = next.tasks.filter((task) => {
    if (task.status === 'pending' || task.status === 'woke') return true;
    const stamp = Number(task.doneAt) || Number(task.wokeAt) || Number(task.createdAt) || 0;
    return stamp >= cutoff;
  });
  next.tasks = kept.slice(-SELF_WORK_LIMITS.maxQueue);
  return next;
}

/** 小状态卡用的只读摘要（R13 用；不含路径/令牌）。 */
export function selfWorkStatusSummary(doc, config = DEFAULT_SELF_WORK_CONFIG, now = Date.now()) {
  const cfg = normalizeSelfWorkConfig(config);
  const at = Number(now) || Date.now();
  const base = normalizeSelfWorkDoc(doc, { characterId: doc?.characterId ?? '' });
  const usage = windowUsageOf(base, at, cfg);
  return {
    enabled: cfg.enabled === true,
    maxTasksPerWindow: cfg.maxTasksPerWindow,
    maxMinutesPerWindow: cfg.maxMinutesPerWindow,
    gpuMinutesPerWindow: cfg.gpuMinutesPerWindow,
    reportHour: cfg.reportHour,
    windowMinutes: cfg.windowMinutes,
    windowKey: usage.key,
    windowTasks: usage.tasks,
    windowMinutesUsed: usage.minutes,
    windowGpuMinutesUsed: usage.gpuMinutes,
    pending: base.tasks.filter((task) => task.status === 'pending').length,
    woke: base.tasks.filter((task) => task.status === 'woke').length,
    done: base.tasks.filter((task) => task.status === 'done').length,
    failed: base.tasks.filter((task) => task.status === 'failed').length,
    nextDueAt: nextDueAt(base),
    lastReportDay: String(base.report.lastDay ?? ''),
    lastReportAt: Number(base.report.lastAt) || 0,
  };
}
