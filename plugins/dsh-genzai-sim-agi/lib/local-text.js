/**
 * @file lib/local-text.js
 * @role P37 本地文字模型：配置归一、任务目标、Ollama 模型归一、队列/限频纯函数
 * @exports LOCAL_TASKS, LOCAL_ROLES, DEFAULT_LOCAL_TEXT, normalizeLocalTextConfig,
 *          normalizeRoles, normalizeLimits, normalizeSource, resolveTaskModel,
 *          normalizeOllamaTags, formatBytes, priorityFor, rateLimitDecision,
 *          pickNextJob, timeoutFor, isLoopbackUrl
 * @note 纯逻辑，不读文件、不发请求；服务/路由/测试共用这一份。
 */

export const LOCAL_TASKS = Object.freeze([
  { id: 'memoryTitle', label: '记忆标题', hint: '给一段对话起 4~12 个字标题' },
  { id: 'characterCard', label: '角色卡总结', hint: '按真实经历补角色卡字段，输出 JSON' },
  { id: 'cardExtract', label: '旧卡提取', hint: '从旧人格卡提取字段，输出 JSON' },
  { id: 'personaSplit', label: '人格拆分', hint: '把旧设定拆成四层人格，输出 JSON' },
  { id: 'petChat', label: '桌宠闲聊', hint: '桌宠气泡对话；默认仍走云端' },
]);

export const LOCAL_ROLES = Object.freeze([
  { id: 'main', label: '主循环', priority: 3, limit: 0, note: '优先，不限频' },
  { id: 'work', label: '工作', priority: 2, limit: 6, note: '每分钟最多 6 次' },
  { id: 'qq', label: 'QQ', priority: 1, limit: 4, note: '每分钟最多 4 次' },
  { id: 'bili', label: 'B站', priority: 0, limit: 3, note: '每分钟最多 3 次' },
]);

const ROLE_IDS = LOCAL_ROLES.map((role) => role.id);
const TASK_IDS = LOCAL_TASKS.map((task) => task.id);

export const DEFAULT_LOCAL_TEXT = Object.freeze({
  enabled: true,
  baseUrl: 'http://127.0.0.1:11434',
  ollamaExe: '',
  modelsDir: '',
  defaultModel: 'qwen2.5:7b-instruct',
  autoStartService: true,
  // P53-R12：默认 serve（本机 0.40.20-rc1 的 serve 0 控制台窗口；托盘版反而多 1 个 GUI 主窗口）。
  // auto = 有托盘版优先托盘；tray = 强制托盘；serve = 强制 ollama.exe serve。都不删。
  launchMode: 'serve',
  timeoutMs: 120000,
  lowTimeoutMs: 45000,
  queueWaitMs: 60000,
  fallbackToCloud: true,
  tasks: Object.freeze({
    memoryTitle: 'local',
    characterCard: 'local',
    cardExtract: 'local',
    personaSplit: 'local',
    petChat: '',
  }),
  limits: Object.freeze({ main: 0, work: 6, qq: 4, bili: 3 }),
  roles: Object.freeze({ main: true, work: true, qq: true, bili: true }),
});

const ROLE_ALIASES = Object.freeze({
  main: 'main',
  work: 'work',
  'work-safe': 'work',
  'work-danger': 'work',
  qq: 'qq',
  bili: 'bili',
});

/** 角色/子系统 → 队列来源；未知返回 ''（调用方按非法来源拒绝）。 */
export function normalizeSource(source) {
  const key = String(source ?? '').trim().toLowerCase();
  if (key === 'task') return 'task';
  return ROLE_ALIASES[key] ?? '';
}

function bool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function num(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 角色开关：缺省 true；只认布尔。 */
export function normalizeRoles(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const id of ROLE_IDS) out[id] = bool(input[id], DEFAULT_LOCAL_TEXT.roles[id]);
  return out;
}

/** 每分钟上限：0 = 不限；夹到 0~120。 */
export function normalizeLimits(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const id of ROLE_IDS) out[id] = num(input[id], DEFAULT_LOCAL_TEXT.limits[id], 0, 120);
  return out;
}

/** 任务选择：'' = 云端；'local' = 本地默认；其它 = 具体模型 id。 */
function normalizeTasks(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const id of TASK_IDS) {
    const fallback = DEFAULT_LOCAL_TEXT.tasks[id];
    const value = input[id];
    if (value === undefined) { out[id] = fallback; continue; }
    const text = String(value ?? '').trim();
    out[id] = text.slice(0, 120);
  }
  return out;
}

/**
 * 归一整份 localText 配置。
 * 注意：`roles` 在 QQ 配置里（socialV2.localText.roles），调用方传入；这里只做合并/夹取。
 */
export function normalizeLocalTextConfig(raw = {}, { roles } = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: bool(input.enabled, DEFAULT_LOCAL_TEXT.enabled),
    baseUrl: String(input.baseUrl ?? DEFAULT_LOCAL_TEXT.baseUrl).trim() || DEFAULT_LOCAL_TEXT.baseUrl,
    ollamaExe: String(input.ollamaExe ?? '').trim(),
    modelsDir: String(input.modelsDir ?? '').trim(),
    defaultModel: String(input.defaultModel ?? DEFAULT_LOCAL_TEXT.defaultModel).trim() || DEFAULT_LOCAL_TEXT.defaultModel,
    autoStartService: bool(input.autoStartService, DEFAULT_LOCAL_TEXT.autoStartService),
    launchMode: ['auto', 'tray', 'serve'].includes(String(input.launchMode ?? '').trim())
      ? String(input.launchMode).trim() : DEFAULT_LOCAL_TEXT.launchMode,
    timeoutMs: num(input.timeoutMs, DEFAULT_LOCAL_TEXT.timeoutMs, 30000, 300000),
    lowTimeoutMs: num(input.lowTimeoutMs, DEFAULT_LOCAL_TEXT.lowTimeoutMs, 10000, 120000),
    queueWaitMs: num(input.queueWaitMs, DEFAULT_LOCAL_TEXT.queueWaitMs, 5000, 120000),
    fallbackToCloud: bool(input.fallbackToCloud, DEFAULT_LOCAL_TEXT.fallbackToCloud),
    tasks: normalizeTasks(input.tasks),
    limits: normalizeLimits(input.limits),
    roles: normalizeRoles({ ...(input.roles && typeof input.roles === 'object' ? input.roles : {}), ...(roles && typeof roles === 'object' ? roles : {}) }),
  };
}

/**
 * 任务 → 本地模型；返回 `{model, reason}`。
 * reason: disabled / cloud / local / missing。
 */
export function resolveTaskModel(config, task, installed = []) {
  const id = String(task ?? '').trim();
  if (!TASK_IDS.includes(id)) return { model: '', reason: 'unknown' };
  if (config?.enabled === false) return { model: '', reason: 'disabled' };
  const spec = String(config?.tasks?.[id] ?? '').trim();
  if (!spec) return { model: '', reason: 'cloud' };
  const model = spec === 'local' ? String(config?.defaultModel ?? '').trim() : spec;
  if (!model) return { model: '', reason: 'cloud' };
  const list = Array.isArray(installed) ? installed.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean) : [];
  if (list.length && !list.includes(model)) return { model: '', reason: 'missing' };
  return { model, reason: 'local' };
}

/** `/api/tags` → 页面/路由用；带大小/参数/量化/已加载。 */
export function normalizeOllamaTags(tags, ps = null) {
  const loaded = new Map();
  const loadedList = Array.isArray(ps?.models) ? ps.models : [];
  for (const item of loadedList) {
    const name = String(item?.name ?? item?.model ?? '');
    if (name) loaded.set(name, { sizeVram: Number(item?.size_vram) || 0, expiresAt: String(item?.expires_at ?? '') });
  }
  const list = Array.isArray(tags?.models) ? tags.models : [];
  const seen = new Set();
  const models = [];
  for (const item of list) {
    const id = String(item?.name ?? item?.model ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const details = item?.details && typeof item.details === 'object' ? item.details : {};
    const hit = loaded.get(id);
    models.push({
      id,
      name: id,
      size: Number(item?.size) || 0,
      sizeLabel: formatBytes(Number(item?.size) || 0),
      params: String(details.parameter_size ?? ''),
      quantization: String(details.quantization_level ?? ''),
      family: String(details.family ?? ''),
      modifiedAt: String(item?.modified_at ?? ''),
      loaded: Boolean(hit),
      sizeVram: hit?.sizeVram ?? 0,
      expiresAt: hit?.expiresAt ?? '',
    });
  }
  return models;
}

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '—';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(0)} MB`;
  return `${(value / 1024).toFixed(0)} KB`;
}

/** 队列优先级：主循环最高；后台任务与 QQ 同级，低于工作、高于 B站。 */
export function priorityFor(source) {
  const key = normalizeSource(source);
  if (key === 'main') return 3;
  if (key === 'work') return 2;
  if (key === 'qq') return 1;
  if (key === 'bili') return 0;
  if (key === 'task') return 1;
  return -1;
}

/** 滑动窗口限频；返回剩余窗口与是否放行。 */
export function rateLimitDecision(timestamps, now, limit, windowMs = 60000) {
  const list = (Array.isArray(timestamps) ? timestamps : [])
    .map((n) => Number(n))
    .filter((n) => Number.isFinite(n) && n > now - windowMs);
  const max = Number(limit) || 0;
  if (max <= 0) return { allowed: true, retryAfterMs: 0, timestamps: list };
  if (list.length < max) return { allowed: true, retryAfterMs: 0, timestamps: [...list, now] };
  const oldest = Math.min(...list);
  return { allowed: false, retryAfterMs: Math.max(0, oldest + windowMs - now), timestamps: list };
}

/** 从等待队列挑下一个：优先级高者先；同级先来先跑。 */
export function pickNextJob(jobs = []) {
  let best = null;
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job) continue;
    if (!best) { best = job; continue; }
    if (Number(job.priority) > Number(best.priority)) { best = job; continue; }
    if (Number(job.priority) === Number(best.priority) && Number(job.enqueuedAt) < Number(best.enqueuedAt)) best = job;
  }
  return best;
}

/** 来源对应的运行超时：主循环 120s；其他 45s（后台任务也按低优先级算）。 */
export function timeoutFor(source, config) {
  const key = normalizeSource(source);
  if (key === 'main') return Number(config?.timeoutMs) || DEFAULT_LOCAL_TEXT.timeoutMs;
  return Number(config?.lowTimeoutMs) || DEFAULT_LOCAL_TEXT.lowTimeoutMs;
}

/** 只允许本机回环的 Ollama 地址，避免把 baseUrl 改成外网（SSRF/隐私）。 */
export function isLoopbackUrl(value) {
  try {
    const url = new URL(String(value ?? ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}
