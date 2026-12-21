/**
 * @file src/subsystems/intent.js
 * @role P63-R4：自主意图（每天最多 1 件「今天想做的小事」）的纯逻辑：
 *       配置归一 / 文档形状 / 到点判定 / 状态迁移 / 提示词块 / 状态摘要
 * @exports DEFAULT_INTENT_CONFIG, INTENT_STATUSES, INTENT_STATUS_LABELS,
 *          normalizeIntentConfig, normalizeIntentDoc, emptyIntentDoc, localDayOf,
 *          rollIntentDay, planIntentWake, proposeIntent, acceptIntent, declineIntent,
 *          doneIntent, intentPromptBlock, intentStatusSummary
 * @depends (仅标准库；不读盘、不联网、不发 prompt)
 * @note 这里只「算」：要不要提、状态怎么迁、提示词写什么。读写文件在 intent-store.js，
 *       到点唤醒在宿主 supervisor，硬闸在 src/tool-scope.js 的 intentToolDecision。
 *       默认关时这里永远不产生 due；一天最多 maxPerDay（默认 1）件。
 * @ai 改这个文件前：① 默认值只在这里写一份（config.js 引用本文件，UI 从默认值读）；
 *     ② 不要在这里读 data/、不要产生绝对路径/令牌；③ 坏 JSON/旧形状一律当空文档，
 *     绝不整份删（用户数据）；④ 状态迁移只认白名单，非法迁移回 code/hint，不硬改。
 */

/** 允许的意图状态。'' = 今天还没提（空文档/新的一天）。 */
export const INTENT_STATUSES = Object.freeze(['proposed', 'accepted', 'declined', 'done', 'skipped']);

/** 小卡/状态行的中文说法（UI 与 status 同一份，别各写一套）。 */
export const INTENT_STATUS_LABELS = Object.freeze({
  '': '还没提',
  proposed: '等你点头',
  accepted: '准了',
  declined: '今天这件先不做了',
  done: '做完了',
  skipped: '今天先跳过',
});

/** 默认配置（单一真源；config.js 的 DEFAULT_SUBSYSTEMS_CONFIG 引用这里）。 */
export const DEFAULT_INTENT_CONFIG = Object.freeze({
  // 默认关：主人到「开关」页打开后才会每天提一件。
  enabled: false,
  // 到这个点之后才提（本地小时）。
  triggerHour: 10,
  // 过了这个点当天作废，不再提。
  retryUntilHour: 22,
  // 一天最多提几件（默认 1）。
  maxPerDay: 1,
  // 正文上限（按码点算，中文 1 字 = 1）。
  textMaxChars: 80,
  // 主人刚说过话（小于这个空闲分钟）先不打扰。
  minIdleMinutes: 30,
  // 没提成（woke 但回合没交付）的重试冷却。
  retryCooldownMs: 2 * 60 * 60_000,
  // 当天最多尝试几次（1–3）。
  maxAttempts: 2,
});

/** 一天里小卡/日志只留最近这么多天（文件不会无限涨）。 */
const HISTORY_DAYS = 7;
const HISTORY_MAX = 14;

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

/** 压掉换行/控制字符，按码点截断（不按 UTF-16 劈开 emoji/生僻字）。 */
function text(value, max = DEFAULT_INTENT_CONFIG.textMaxChars) {
  const raw = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return '';
  const cap = clampInt(max, DEFAULT_INTENT_CONFIG.textMaxChars, 1, 400);
  return Array.from(raw).slice(0, cap).join('');
}

function isDay(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function isoOf(value) {
  if (value == null || value === '') return '';
  const n = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(n) || n <= 0) return '';
  return new Date(n).toISOString();
}

/** 本地日期 yyyy-mm-dd（不用 toISOString：那是 UTC，会跨日）。 */
export function localDayOf(now = Date.now()) {
  const d = new Date(Number(now) || Date.now());
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/** 归一配置：开关/小时/上限/字数/空闲/冷却/尝试次数；非法回默认。 */
export function normalizeIntentConfig(raw = {}) {
  const src = plainObject(raw);
  const d = DEFAULT_INTENT_CONFIG;
  return {
    enabled: bool(src.enabled, d.enabled),
    triggerHour: clampInt(src.triggerHour, d.triggerHour, 0, 23),
    retryUntilHour: clampInt(src.retryUntilHour, d.retryUntilHour, 0, 23),
    maxPerDay: clampInt(src.maxPerDay, d.maxPerDay, 1, 5),
    textMaxChars: clampInt(src.textMaxChars, d.textMaxChars, 20, 200),
    minIdleMinutes: clampInt(src.minIdleMinutes, d.minIdleMinutes, 0, 180),
    // 默认 2 小时；范围 30 分钟 – 24 小时（下限必须低于默认值，否则默认值会被夹走）。
    retryCooldownMs: clampInt(src.retryCooldownMs, d.retryCooldownMs, 30 * 60_000, 24 * 60 * 60_000),
    maxAttempts: clampInt(src.maxAttempts, d.maxAttempts, 1, 3),
  };
}

/** 空文档（默认关时也能安全读：不建目录、不写盘）。status='' = 今天还没提。 */
export function emptyIntentDoc(characterId = '') {
  return {
    version: 1,
    characterId: String(characterId ?? ''),
    day: '',
    at: '',
    text: '',
    status: '',
    attempts: 0,
    announcedAt: 0,
    acceptedAt: 0,
    updatedAt: 0,
    history: [],
  };
}

function clampHistory(raw, now, textMaxChars) {
  const cutoff = localDayOf(Number(now) - (HISTORY_DAYS - 1) * 86_400_000);
  const items = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const src = plainObject(item);
    const day = isDay(src.day) ? String(src.day) : '';
    if (!day || day < cutoff) continue;
    const value = text(src.text, textMaxChars);
    if (!value) continue;
    const status = INTENT_STATUSES.includes(String(src.status ?? '')) ? String(src.status) : 'proposed';
    items.push({ day, text: value, status, at: isoOf(src.at) });
  }
  items.sort((a, b) => (a.day === b.day ? String(a.at).localeCompare(String(b.at)) : a.day.localeCompare(b.day)));
  return items.slice(-HISTORY_MAX);
}

/**
 * 读入的 JSON → 安全形状；坏字段丢弃，不抛。
 * 坏 JSON / 旧形状由调用方传 {} 即可当空文档（绝不整份删）。
 * @param {object} raw
 * @param {{characterId?:string, now?:number, textMaxChars?:number}} [options]
 */
export function normalizeIntentDoc(raw, { characterId = '', now = Date.now(), textMaxChars = DEFAULT_INTENT_CONFIG.textMaxChars } = {}) {
  const src = plainObject(raw);
  const at = Number(now) || Date.now();
  const cap = clampInt(textMaxChars, DEFAULT_INTENT_CONFIG.textMaxChars, 20, 200);
  const body = text(src.text, cap);
  const status = body && INTENT_STATUSES.includes(String(src.status ?? '')) ? String(src.status) : '';
  return {
    version: 1,
    characterId: String(characterId || src.characterId || ''),
    day: isDay(src.day) ? String(src.day) : '',
    at: isoOf(src.at),
    text: body,
    status,
    attempts: clampInt(src.attempts, 0, 0, 9),
    announcedAt: Math.max(0, Number(src.announcedAt) || 0),
    acceptedAt: Math.max(0, Number(src.acceptedAt) || 0),
    updatedAt: Math.max(0, Number(src.updatedAt) || 0),
    history: clampHistory(src.history, at, cap),
  };
}

function pushHistory(doc, entry, textMaxChars, now = Date.now()) {
  return clampHistory([...(Array.isArray(doc.history) ? doc.history : []), entry], now, textMaxChars);
}

/**
 * 换日：把上一天还没归档的正文放进 history，再把今天清空。
 * 不改 `history` 里已有的记录；同一天重复调用是幂等的。
 * @param {object} doc
 * @param {number} [now]
 * @param {number} [textMaxChars]
 */
export function rollIntentDay(doc, now = Date.now(), textMaxChars = DEFAULT_INTENT_CONFIG.textMaxChars) {
  const at = Number(now) || Date.now();
  const next = normalizeIntentDoc(doc, { characterId: doc?.characterId ?? '', now: at, textMaxChars });
  const day = localDayOf(at);
  if (!next.day || next.day === day) return next;
  if (next.text && next.status) {
    next.history = pushHistory(next, {
      day: next.day, text: next.text, status: next.status, at: next.at || isoOf(next.updatedAt),
    }, clampInt(textMaxChars, DEFAULT_INTENT_CONFIG.textMaxChars, 20, 200), at);
  }
  return {
    ...next,
    day: '',
    at: '',
    text: '',
    status: '',
    attempts: 0,
    announcedAt: 0,
    acceptedAt: 0,
    updatedAt: at,
  };
}

/**
 * 到点判定（纯）：只回答「这一拍要不要叫她提一件」，不产生副作用。
 * @param {{doc?:object, config?:object, now?:number, sleeping?:boolean,
 *   gateBlocked?:boolean|string, mainRunning?:boolean, idleMs?:number}} input
 * @returns {{due:boolean, reason:string, day:string, status?:string}}
 */
export function planIntentWake({
  doc = null, config = DEFAULT_INTENT_CONFIG, now = Date.now(),
  sleeping = false, gateBlocked = false, mainRunning = true, idleMs = 0,
} = {}) {
  const cfg = normalizeIntentConfig(config);
  const at = Number(now) || Date.now();
  const day = localDayOf(at);
  if (cfg.enabled !== true) return { due: false, reason: 'disabled', day };
  if (mainRunning !== true) return { due: false, reason: 'not-running', day };
  if (sleeping === true) return { due: false, reason: 'sleep-defer', day };
  if (gateBlocked === true || (typeof gateBlocked === 'string' && gateBlocked)) {
    return { due: false, reason: 'budget-blocked', day };
  }
  const safe = rollIntentDay(normalizeIntentDoc(doc, {
    characterId: doc?.characterId ?? '', now: at, textMaxChars: cfg.textMaxChars,
  }), at, cfg.textMaxChars);
  const sameDay = safe.day === day;
  const status = sameDay ? safe.status : '';
  const terminal = ['proposed', 'accepted', 'declined', 'done'];
  if (terminal.includes(status) && safe.text) return { due: false, reason: 'already', day, status };
  const todayTerminal = safe.history.filter((item) => item.day === day && terminal.includes(item.status)).length;
  if (todayTerminal + (terminal.includes(status) ? 1 : 0) >= cfg.maxPerDay) {
    return { due: false, reason: 'daily-max', day };
  }
  const hour = new Date(at).getHours();
  if (hour < cfg.triggerHour) return { due: false, reason: 'before-trigger', day };
  if (hour > cfg.retryUntilHour) return { due: false, reason: 'expired', day };
  const idle = Number(idleMs) || 0;
  if (idle > 0 && idle < cfg.minIdleMinutes * 60_000) return { due: false, reason: 'too-soon', day };
  const attempts = sameDay ? Number(safe.attempts) || 0 : 0;
  const lastAt = sameDay && safe.at ? Date.parse(safe.at) || 0 : 0;
  if (status === 'skipped') {
    if (attempts >= cfg.maxAttempts) return { due: false, reason: 'attempts-exhausted', day };
    if (lastAt > 0 && at - lastAt < cfg.retryCooldownMs) return { due: false, reason: 'retry-cooldown', day };
    return { due: true, reason: 'retry', day };
  }
  // 叫醒过但还没提（回合在跑 / 宿主崩了这一拍没走完）：冷却内不重复叫。
  if (attempts > 0 && lastAt > 0 && at - lastAt < cfg.retryCooldownMs) {
    return { due: false, reason: 'recently-woken', day };
  }
  if (attempts >= cfg.maxAttempts) return { due: false, reason: 'attempts-exhausted', day };
  return { due: true, reason: 'due', day };
}

function stateError(status, wanted) {
  return {
    ok: false,
    code: 'INTENT_STATE',
    error: `现在不能从这个状态改成「${INTENT_STATUS_LABELS[wanted] ?? wanted}」`,
    hint: `当前状态：${INTENT_STATUS_LABELS[status] ?? (status || '还没提')}；先提一件（intentAction="propose"），再按「接受 → 做完」走`,
  };
}

/**
 * 写一条提议（只写计划和提议，不直接做）。
 * @returns {{ok:true, doc:object, status:'proposed'}|{ok:false, code:string, error:string, hint?:string}}
 */
export function proposeIntent(doc, { text: value = '', config = DEFAULT_INTENT_CONFIG, now = Date.now() } = {}) {
  const cfg = normalizeIntentConfig(config);
  const at = Number(now) || Date.now();
  const day = localDayOf(at);
  const body = text(value, cfg.textMaxChars + 1);
  if (!body) {
    return {
      ok: false, code: 'INTENT_EMPTY',
      error: '想做的小事是空的',
      hint: '用一句话写清楚（≤80 字），例如 intentAction="propose", text="想给主人做一张手写便签"',
    };
  }
  if (Array.from(body).length > cfg.textMaxChars) {
    return {
      ok: false, code: 'INTENT_TEXT_LONG',
      error: `想做的小事超过 ${cfg.textMaxChars} 字`,
      hint: `压到 ${cfg.textMaxChars} 字以内：只写「想做什么」一句话，不写计划/步骤`,
    };
  }
  const safe = rollIntentDay(normalizeIntentDoc(doc, {
    characterId: doc?.characterId ?? '', now: at, textMaxChars: cfg.textMaxChars,
  }), at, cfg.textMaxChars);
  const sameDay = safe.day === day;
  const status = sameDay ? safe.status : '';
  if (['proposed', 'accepted', 'done'].includes(status)) {
    return {
      ok: false, code: 'INTENT_ALREADY',
      error: '今天已经提过一件了',
      hint: `当前：${INTENT_STATUS_LABELS[status] ?? status}${safe.text ? `「${safe.text}」` : ''}；今天不再提新的`,
    };
  }
  const attempts = (sameDay ? Number(safe.attempts) || 0 : 0) + 1;
  const next = {
    ...safe,
    day,
    at: isoOf(at),
    text: body,
    status: 'proposed',
    attempts,
    announcedAt: 0,
    acceptedAt: 0,
    updatedAt: at,
    history: safe.history,
  };
  return { ok: true, doc: next, status: 'proposed' };
}

function transition(doc, wanted, now, mutator) {
  const at = Number(now) || Date.now();
  const textMaxChars = DEFAULT_INTENT_CONFIG.textMaxChars;
  const safe = normalizeIntentDoc(doc, { characterId: doc?.characterId ?? '', now: at, textMaxChars });
  const day = localDayOf(at);
  if (safe.day !== day || !safe.text) return stateError(safe.status, wanted);
  if (!mutator.allowed.includes(safe.status)) return stateError(safe.status, wanted);
  return {
    ok: true,
    doc: { ...safe, status: wanted, updatedAt: at, ...(mutator.patch ? mutator.patch(at, safe) : {}) },
    status: wanted,
  };
}

/** 主人点头：proposed → accepted。 */
export function acceptIntent(doc, { now = Date.now() } = {}) {
  return transition(doc, 'accepted', now, {
    allowed: ['proposed'],
    patch: (at) => ({ acceptedAt: at }),
  });
}

/** 主人说不做：proposed → declined。 */
export function declineIntent(doc, { now = Date.now() } = {}) {
  return transition(doc, 'declined', now, { allowed: ['proposed'] });
}

/** 做完了：proposed/accepted → done（主人点头后直接做完也能记）。 */
export function doneIntent(doc, { now = Date.now() } = {}) {
  return transition(doc, 'done', now, { allowed: ['proposed', 'accepted'] });
}

/**
 * 本次叫醒要投的提示块（≤300 字；不新增提示词段，走 tick/resume 的旁路追加）。
 * 只给「怎么说/用什么动作/什么不能做」+ 一行内心/数字生命卡指针，不注入正文。
 */
export function intentPromptBlock({ doc = null, config = DEFAULT_INTENT_CONFIG } = {}) {
  const cfg = normalizeIntentConfig(config);
  const cap = cfg.textMaxChars;
  const lines = [
    `【自主意图】今天想做的小事（≤${cap}字）：想一件，只写提议，不直接做。`,
    '用 home_subsystem(action="intent", intentAction="propose", text="<一句话>")；提议后立刻 home_subsystem(action="wait")。',
    '今天已经提过就不要重复；不对外发、不改配置、不动别人的东西。',
    '参考：内心活动用 home_inner_state(action="read") 看；数字生命卡在角色卡里（这里只给指针，不注入正文）。',
  ];
  const block = lines.join('\n');
  return block.length <= 300 ? block : `${block.slice(0, 299)}…`;
}

/**
 * 小卡/状态用的只读摘要（不读盘、不含路径/令牌）。默认关也返回 enabled:false。
 * @returns {{enabled:boolean, day:string, text:string, status:string, statusLabel:string,
 *   attempts:number, announced:boolean, acceptedAt:number}}
 */
export function intentStatusSummary(doc, config = DEFAULT_INTENT_CONFIG, now = Date.now()) {
  const cfg = normalizeIntentConfig(config);
  const at = Number(now) || Date.now();
  const day = localDayOf(at);
  const safe = normalizeIntentDoc(doc, { characterId: doc?.characterId ?? '', now: at, textMaxChars: cfg.textMaxChars });
  const same = safe.day === day;
  const status = same ? safe.status : '';
  return {
    enabled: cfg.enabled === true,
    day,
    text: same ? safe.text : '',
    status,
    statusLabel: INTENT_STATUS_LABELS[status] ?? INTENT_STATUS_LABELS[''],
    attempts: same ? Number(safe.attempts) || 0 : 0,
    announced: same && Number(safe.announcedAt) > 0,
    acceptedAt: same ? Number(safe.acceptedAt) || 0 : 0,
  };
}
