/**
 * @file src/inner-state.js
 * @role 内心活动：规划（短/中/长）、情绪（4 基础 + 自定义）、情感（8 类 + 自定义）、心念（置顶 + 流水）
 * @exports EMOTION_DEFS, FEELING_DEFS, PLAN_LAYERS, PLAN_STATUSES, emptyInnerState, normalizeInnerState,
 *          setEmotion, setFeeling, addCustomEmotion, removeCustomEmotion, addCustomFeeling, removeCustomFeeling,
 *          addPlan, updatePlan, removePlan, renderInnerState, emotionTrendSign, feelingLight, innerStats,
 *          MOOD_SCALE_LABELS, MOOD_SCALE_LEVELS, moodScaleBands, moodBand, emotionBand, feelingBand,
 *          THOUGHT_LIMITS, normalizeThoughtConfig, addThought, updateThought, removeThought,
 *          applyThoughtLimits, thoughtsStats, estimateThoughtTokens, findThought, innerFreshness, innerFreshnessHint
 * @depends 无（纯逻辑；文件读写由调用方负责）
 * @note 情绪值 0–1000；短期/长期趋势 -10~+10，界面只显示正负；情感 -10~+10，界面用红绿灯。
 *       情绪/情感共用七档刻度（极低/低/较低/一般/较高/高/超级高）：
 *       情绪 0–1000 七等分，情感 -10~+10 七等分；数值只由角色更新，主人只增删自定义维度。
 *       规划是「打算做什么」；v3 起早期目的机制的状态/同步已删除，只保留 owner/model 规划。
 *       每条规划都有 importance（0–10，越大越优先，读出来按降序排列）：默认由模型赋值；
 *       importanceLocked=true 表示主人锁定了这个数值，模型的 update 不得覆盖（主人带 force 可以改）。
 *       v4 新增心念：置顶槽放「暂时没想好的」，流水放其余；想好的应该写进规划。
 *       心念只有角色能写（其他子系统只能提交 request），不自动进提示词，按需 read。
 * @ai 改这个文件前：① 不要把趋势数值显示到界面（API 保留，渲染只给符号）；② 自定义维度 id 一旦生成就稳定；
 *     ③ 任何写入都先 normalize/clamp，避免把 1200 或 -99 写进文件；④ 规划排序只在 normalize/update 里做，
 *     不要在 UI 里各写一套（模型读到的顺序必须和界面一致）；⑤ 心念置顶/newest 都放数组头部，
 *     淘汰只从流水尾部开始，置顶不淘汰。
 */

export const INNER_VERSION = 4;

/** 心念硬限制：单条 300 字、最多 500 条、置顶最多 10 槽；预算默认 2000 token。 */
export const THOUGHT_LIMITS = Object.freeze({
  itemChars: 300,
  maxItems: 500,
  maxPinned: 10,
  defaultPinSlots: 3,
  defaultMaxTokens: 2000,
  // 中文按 1 token ≈ 1.5 汉字估算；只用于预算显示与淘汰，不作为计费依据。
  charsPerToken: 1.5,
});
export const THOUGHT_PIN_SLOTS_MIN = 1;
export const THOUGHT_PIN_SLOTS_MAX = THOUGHT_LIMITS.maxPinned;
export const THOUGHT_MAX_TOKENS_MIN = 200;
export const THOUGHT_MAX_TOKENS_MAX = 20000;

/** 规划时间分层（2026-11-13 用户定义）：截止时间 + 持续时间/跨度，冲突时取更外层。 */
export const PLAN_HORIZONS = Object.freeze({
  short: { days: 14, spanDays: 7, label: '14 天内，或跨度 ≤7 天' },
  medium: { days: 90, spanDays: 180, label: '14 天～3 个月，或跨度 7 天～6 个月' },
  long: { days: Infinity, spanDays: Infinity, label: '3 个月以后，或跨度 >6 个月' },
});

/** 每个完成区显示多久（天）；数据本身保留，不因窗口外自动删除。 */
export const PLAN_COMPLETED_WINDOWS = Object.freeze({ short: 21, medium: 90, long: 730 });

/** 进行中规划默认上限；可在「内心活动 · 规划 · 详细设置」改。 */
export const DEFAULT_PLAN_CAPS = Object.freeze({ short: 100, medium: 80, long: 60 });
export const PLAN_CAP_MIN = 1;
export const PLAN_CAP_MAX = 200;

const MAX_STORED_PLANS_PER_LAYER = 500;

export const EMOTION_DEFS = Object.freeze([
  { id: 'happiness', label: '快乐', default: 300, base: true },
  { id: 'anger', label: '愤怒', default: 300, base: true },
  { id: 'sadness', label: '悲伤', default: 300, base: true },
  { id: 'fear', label: '恐惧', default: 300, base: true },
]);

export const FEELING_DEFS = Object.freeze([
  { id: 'justice', label: '正义感', default: 0 },
  { id: 'guilt', label: '愧疚感', default: 0 },
  { id: 'shame', label: '羞耻心', default: 0 },
  { id: 'patriotism', label: '爱国心', default: 0 },
  { id: 'empathy', label: '同理心', default: 0 },
  { id: 'honesty', label: '诚实', default: 0 },
  { id: 'love', label: '热爱', default: 0 },
  { id: 'curiosity', label: '好奇', default: 0 },
]);

/**
 * 情绪/情感共用的七档刻度。为什么是 7 而不是 6：只有奇数档才能让「一般」正好落在正中，
 * 左右各三档，界面和情感的正负轴才对称；用户给的 6 档是举例，这里补了「较低」。
 */
export const MOOD_SCALE_LABELS = Object.freeze(['极低', '低', '较低', '一般', '较高', '高', '超级高']);
export const MOOD_SCALE_LEVELS = MOOD_SCALE_LABELS.length;
export const EMOTION_RANGE = Object.freeze({ min: 0, max: 1000 });
export const FEELING_RANGE = Object.freeze({ min: -10, max: 10 });

export const PLAN_LAYERS = Object.freeze([
  { id: 'short', label: '短期规划', note: '14 天内要做，或持续时间/跨度 ≤7 天；默认上限 100' },
  { id: 'medium', label: '中期规划', note: '14 天后到 3 个月内要做，或跨度 7 天～6 个月；默认上限 80' },
  { id: 'long', label: '长期规划', note: '3 个月以后要做，或跨度 >6 个月；默认上限 60' },
]);

export const PLAN_STATUSES = Object.freeze(['open', 'doing', 'done', 'dropped']);

export const PLAN_STATUS_LABELS = Object.freeze({
  open: '未开始', doing: '进行中', done: '已完成', dropped: '已放下',
});

const MAX_CUSTOM = 10;
const MAX_PLAN_TEXT = 200;
const MAX_LABEL = 20;

/** 规划重要程度：0–10 的整数，越大越先做；未指定时给 5（中性）。 */
export const IMPORTANCE_MIN = 0;
export const IMPORTANCE_MAX = 10;
export const DEFAULT_IMPORTANCE = 5;

function clampImportance(value, fallback = DEFAULT_IMPORTANCE) {
  return clampInt(value, fallback, IMPORTANCE_MIN, IMPORTANCE_MAX);
}

/** v1 的 0–100 迁到 v2 的 0–10；v2 以后按原值 clamp。 */
function migrateImportance(value, legacy) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_IMPORTANCE;
  return clampImportance(legacy ? n / 10 : n);
}

export function normalizePlanCaps(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const one = (value, fallback) => clampInt(value, fallback, PLAN_CAP_MIN, PLAN_CAP_MAX);
  return {
    short: one(source.short, DEFAULT_PLAN_CAPS.short),
    medium: one(source.medium, DEFAULT_PLAN_CAPS.medium),
    long: one(source.long, DEFAULT_PLAN_CAPS.long),
  };
}

/** 同一层内按重要程度降序；同分保持创建时间顺序（sort 稳定）。 */
function sortPlanList(list) {
  return list.sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0)
    || String(a.createdAt).localeCompare(String(b.createdAt)));
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function scaleRange(kind) {
  return kind === 'feeling' ? FEELING_RANGE : EMOTION_RANGE;
}

/** 七档刻度：返回可给 UI/模型看的区间。边界取整保证相邻档不重不漏。 */
export function moodScaleBands(kind = 'emotion') {
  const range = scaleRange(kind);
  const span = range.max - range.min;
  const bands = MOOD_SCALE_LABELS.map((label, index) => {
    const start = range.min + (span * index) / MOOD_SCALE_LEVELS;
    const end = range.min + (span * (index + 1)) / MOOD_SCALE_LEVELS;
    return {
      label,
      min: index === 0 ? range.min : Math.ceil(start),
      max: index === MOOD_SCALE_LEVELS - 1 ? range.max : Math.floor(end),
    };
  });
  return { min: range.min, max: range.max, levels: MOOD_SCALE_LEVELS, labels: [...MOOD_SCALE_LABELS], bands };
}

/** 数值落档；先 clamp，越界值也能得到合理档位。 */
export function moodBand(kind, value) {
  const range = scaleRange(kind);
  const n = clampInt(value, 0, range.min, range.max);
  const bands = moodScaleBands(kind).bands;
  return (bands.find((band) => n >= band.min && n <= band.max) ?? bands[0]).label;
}

export function emotionBand(value) { return moodBand('emotion', value); }
export function feelingBand(value) { return moodBand('feeling', value); }

function safeText(value, max = MAX_PLAN_TEXT) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

/** 闹钟时间统一存 ISO；解析不了就当没设，避免把坏字符串带到调度器。 */
function safeAlarmAt(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : '';
}

function newId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
}

// ── 心念：置顶（暂时没想好的）+ 流水 ──────────────────────────────────────
// 置顶与流水都按「新的在前」排列；预算超了只从流水尾部淘汰，置顶永远不淘汰。
// 配置只决定槽位数/预算，不改变历史内容：调小槽位时最旧的置顶会降到流水头部。

/** 配置归一：槽位 1–10、预算 200–20000 token；坏值回默认。 */
export function normalizeThoughtConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    pinSlots: clampInt(src.pinSlots, THOUGHT_LIMITS.defaultPinSlots, THOUGHT_PIN_SLOTS_MIN, THOUGHT_PIN_SLOTS_MAX),
    maxTokens: clampInt(src.maxTokens, THOUGHT_LIMITS.defaultMaxTokens, THOUGHT_MAX_TOKENS_MIN, THOUGHT_MAX_TOKENS_MAX),
  };
}

/** 中文按 1 token ≈ 1.5 汉字估算；空文本算 0。 */
export function estimateThoughtTokens(text) {
  const chars = String(text ?? '').length;
  return chars > 0 ? Math.ceil(chars / THOUGHT_LIMITS.charsPerToken) : 0;
}

function emptyThoughts(now = Date.now()) {
  return { pinned: [], stream: [], updatedAt: iso(now) };
}

function normalizeThoughtItem(item, now) {
  if (!item || typeof item !== 'object') return null;
  const text = safeText(item.text, THOUGHT_LIMITS.itemChars);
  if (!text) return null;
  const createdAt = safeText(item.createdAt, 40) || iso(now);
  return {
    id: safeText(item.id, 60) || newId('th'),
    text,
    createdAt,
    updatedAt: safeText(item.updatedAt, 40) || createdAt,
  };
}

function normalizeThoughts(raw, now) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const seen = new Set();
  const pick = (item) => {
    const thought = normalizeThoughtItem(item, now);
    if (!thought) return null;
    if (seen.has(thought.id)) thought.id = newId('th');
    seen.add(thought.id);
    return thought;
  };
  const allPinned = [];
  for (const item of Array.isArray(src.pinned) ? src.pinned : []) {
    const thought = pick(item);
    if (thought) allPinned.push(thought);
  }
  // 超过硬上限的置顶不丢：放到流水尾部（视为更旧），由写路径的配置收敛再决定去留。
  const pinned = allPinned.slice(0, THOUGHT_LIMITS.maxPinned);
  const overflow = allPinned.slice(THOUGHT_LIMITS.maxPinned);
  const stream = [];
  for (const item of Array.isArray(src.stream) ? src.stream : []) {
    const thought = pick(item);
    if (!thought) continue;
    if (pinned.length + stream.length >= THOUGHT_LIMITS.maxItems) break;
    stream.push(thought);
  }
  for (const thought of overflow) {
    if (pinned.length + stream.length >= THOUGHT_LIMITS.maxItems) break;
    stream.push(thought);
  }
  return {
    pinned,
    stream,
    updatedAt: safeText(src.updatedAt, 40) || iso(now),
  };
}

/** 按配置收敛：置顶超出槽位的降到流水头部；预算超了从流水尾部淘汰。只改内存，不写盘。 */
export function applyThoughtLimits(state, caps = {}, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  const { pinSlots, maxTokens } = normalizeThoughtConfig(caps);
  const thoughts = next.thoughts;
  let changed = false;
  while (thoughts.pinned.length > pinSlots) {
    const demoted = thoughts.pinned.pop();
    thoughts.stream.unshift(demoted);
    changed = true;
  }
  const chars = [...thoughts.pinned, ...thoughts.stream].reduce((sum, item) => sum + item.text.length, 0);
  let tokens = Math.ceil(chars / THOUGHT_LIMITS.charsPerToken);
  while (tokens > maxTokens && thoughts.stream.length) {
    const removed = thoughts.stream.pop();
    tokens -= estimateThoughtTokens(removed.text);
    changed = true;
  }
  if (changed) thoughts.updatedAt = iso(now);
  return next;
}

/** 找到一条心念（置顶或流水）。 */
export function findThought(state, id) {
  const clean = String(id ?? '').trim();
  if (!clean) return null;
  const thoughts = state?.thoughts ?? {};
  const pinned = (Array.isArray(thoughts.pinned) ? thoughts.pinned : []).find((item) => item.id === clean);
  if (pinned) return { where: 'pinned', thought: pinned };
  const stream = (Array.isArray(thoughts.stream) ? thoughts.stream : []).find((item) => item.id === clean);
  if (stream) return { where: 'stream', thought: stream };
  return null;
}

function thoughtText(value) {
  return safeText(value, THOUGHT_LIMITS.itemChars);
}

/**
 * 添加一条心念。
 * @param {object} state 内心活动
 * @param {{text:string,pin?:boolean}} input pin=true 放顶部；置顶满时最旧的一条降到流水头部。
 * @param {{pinSlots?:number,maxTokens?:number}} caps
 */
export function addThought(state, { text, pin = false } = {}, now = Date.now(), caps = {}) {
  const next = applyThoughtLimits(state, caps, now);
  const body = thoughtText(text);
  if (!body) return next;
  const item = {
    id: newId('th'),
    text: body,
    createdAt: iso(now),
    updatedAt: iso(now),
  };
  if (pin === true) {
    next.thoughts.pinned.unshift(item);
    const { pinSlots } = normalizeThoughtConfig(caps);
    while (next.thoughts.pinned.length > pinSlots) {
      const demoted = next.thoughts.pinned.pop();
      next.thoughts.stream.unshift(demoted);
    }
  } else {
    next.thoughts.stream.unshift(item);
  }
  next.thoughts.updatedAt = iso(now);
  return applyThoughtLimits(touch(next, now), caps, now);
}

/**
 * 更新一条心念：改文字、或置顶/取消置顶。
 * pin 变化时在置顶与流水之间移动；文字留空视为不改（避免误清空）。
 */
export function updateThought(state, id, patch = {}, now = Date.now(), caps = {}) {
  const next = applyThoughtLimits(state, caps, now);
  const hit = findThought(next, id);
  if (!hit) return next;
  const body = thoughtText(patch.text);
  if (body) hit.thought.text = body;
  if (typeof patch.pin === 'boolean' && patch.pin !== (hit.where === 'pinned')) {
    if (patch.pin) {
      next.thoughts.stream = next.thoughts.stream.filter((item) => item.id !== hit.thought.id);
      next.thoughts.pinned.unshift(hit.thought);
      const { pinSlots } = normalizeThoughtConfig(caps);
      while (next.thoughts.pinned.length > pinSlots) {
        const demoted = next.thoughts.pinned.pop();
        next.thoughts.stream.unshift(demoted);
      }
    } else {
      next.thoughts.pinned = next.thoughts.pinned.filter((item) => item.id !== hit.thought.id);
      next.thoughts.stream.unshift(hit.thought);
    }
  }
  hit.thought.updatedAt = iso(now);
  next.thoughts.updatedAt = iso(now);
  return applyThoughtLimits(touch(next, now), caps, now);
}

/** 删除一条或多条心念；返回新的内心活动状态（调用方按前后条数算删了几条）。 */
export function removeThought(state, ids, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  const wanted = new Set((Array.isArray(ids) ? ids : [ids]).map((id) => String(id ?? '').trim()).filter(Boolean));
  if (!wanted.size) return next;
  const before = next.thoughts.pinned.length + next.thoughts.stream.length;
  next.thoughts.pinned = next.thoughts.pinned.filter((item) => !wanted.has(item.id));
  next.thoughts.stream = next.thoughts.stream.filter((item) => !wanted.has(item.id));
  const removed = before - next.thoughts.pinned.length - next.thoughts.stream.length;
  if (removed) {
    next.thoughts.updatedAt = iso(now);
    return touch(next, now);
  }
  return next;
}

/** 心念统计：条数 / 字数 / 估算 token / 预算。 */
export function thoughtsStats(state, { maxTokens = THOUGHT_LIMITS.defaultMaxTokens } = {}) {
  const next = normalizeInnerState(state);
  const all = [...next.thoughts.pinned, ...next.thoughts.stream];
  const chars = all.reduce((sum, item) => sum + item.text.length, 0);
  const tokens = Math.ceil(chars / THOUGHT_LIMITS.charsPerToken);
  const budget = clampInt(maxTokens, THOUGHT_LIMITS.defaultMaxTokens, THOUGHT_MAX_TOKENS_MIN, THOUGHT_MAX_TOKENS_MAX);
  return {
    pinned: next.thoughts.pinned.length,
    stream: next.thoughts.stream.length,
    total: all.length,
    chars,
    tokens,
    budget,
    overBudget: tokens > budget,
  };
}

function defaultEmotion(def) {
  return { value: def.default ?? 300, short: 0, long: 0 };
}

/** 空内心活动：4 基础情绪 300、8 基础情感 0、三层规划与心念为空。 */
export function emptyInnerState(now = Date.now()) {
  const emotions = {};
  for (const def of EMOTION_DEFS) emotions[def.id] = defaultEmotion(def);
  const feelings = {};
  for (const def of FEELING_DEFS) feelings[def.id] = def.default ?? 0;
  return {
    version: INNER_VERSION,
    updatedAt: iso(now),
    plans: { short: [], medium: [], long: [] },
    // P14-R4：四块各自记“上次动过”的时间，用来判断“多久没动”。
    emotions: { base: emotions, custom: [], updatedAt: iso(now) },
    feelings: { base: feelings, custom: [], updatedAt: iso(now) },
    thoughts: emptyThoughts(now),
  };
}

function normalizePlan(item, layer, now, legacyImportance = false) {
  if (!item || typeof item !== 'object') return null;
  const text = safeText(item.text, MAX_PLAN_TEXT);
  if (!text) return null;
  const status = PLAN_STATUSES.includes(item.status) ? item.status : 'open';
  // v3：早期 purpose 规划迁移成普通模型规划；不再保留 goalId。
  const source = item.source === 'purpose' ? 'model' : (item.source === 'model' ? 'model' : 'owner');
  const updatedAt = safeText(item.updatedAt, 40) || iso(now);
  const done = status === 'done';
  return {
    id: safeText(item.id, 60) || newId('plan'),
    text,
    status,
    source,
    note: safeText(item.note, 300),
    dueAt: safeText(item.dueAt, 40),
    // 持续时间/跨度（天）：模型用它表达“这件事会持续多久”，也参与短期/中期/长期判断。
    durationDays: clampInt(item.durationDays, 0, 0, 3650),
    // 闹钟：进行中的规划才有；响过一次就清空，由角色决定要不要再设。
    alarmAt: (status === 'open' || status === 'doing') ? safeAlarmAt(item.alarmAt) : '',
    alarmLastFiredAt: safeText(item.alarmLastFiredAt, 40),
    alarmLastError: safeText(item.alarmLastError, 200),
    // 重要程度：模型每轮可以重排；主人锁定后，模型 update 不改这个值。
    importance: migrateImportance(item.importance, legacyImportance),
    importanceLocked: item.importanceLocked === true,
    createdAt: safeText(item.createdAt, 40) || iso(now),
    updatedAt,
    // 完成时间：新数据显式写；旧数据只有 done/updatedAt 时用它兜底。
    completedAt: done ? (safeText(item.completedAt, 40) || updatedAt) : '',
    layer,
  };
}

export function normalizeInnerState(raw, now = Date.now()) {
  const base = emptyInnerState(now);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const emotions = {};
  for (const def of EMOTION_DEFS) {
    const item = raw?.emotions?.base?.[def.id];
    emotions[def.id] = {
      value: clampInt(item?.value, def.default ?? 300, 0, 1000),
      short: clampInt(item?.short, 0, -10, 10),
      long: clampInt(item?.long, 0, -10, 10),
    };
  }
  const customEmotions = [];
  const seenEmotionIds = new Set(EMOTION_DEFS.map((def) => def.id));
  for (const item of Array.isArray(raw?.emotions?.custom) ? raw.emotions.custom : []) {
    const label = safeText(item?.label, MAX_LABEL);
    if (!label) continue;
    let id = safeText(item?.id, 60) || newId('emo');
    if (seenEmotionIds.has(id)) id = newId('emo');
    seenEmotionIds.add(id);
    customEmotions.push({
      id,
      label,
      value: clampInt(item?.value, 0, 0, 1000),
      short: clampInt(item?.short, 0, -10, 10),
      long: clampInt(item?.long, 0, -10, 10),
    });
    if (customEmotions.length >= MAX_CUSTOM) break;
  }

  const feelings = {};
  for (const def of FEELING_DEFS) {
    feelings[def.id] = clampInt(raw?.feelings?.base?.[def.id], def.default ?? 0, -10, 10);
  }
  const customFeelings = [];
  const seenFeelingIds = new Set(FEELING_DEFS.map((def) => def.id));
  for (const item of Array.isArray(raw?.feelings?.custom) ? raw.feelings.custom : []) {
    const label = safeText(item?.label, MAX_LABEL);
    if (!label) continue;
    let id = safeText(item?.id, 60) || newId('feel');
    if (seenFeelingIds.has(id)) id = newId('feel');
    seenFeelingIds.add(id);
    customFeelings.push({ id, label, value: clampInt(item?.value, 0, -10, 10) });
    if (customFeelings.length >= MAX_CUSTOM) break;
  }

  const legacyImportance = !(Number(raw.version) >= 2);
  const plans = { short: [], medium: [], long: [] };
  for (const layer of ['short', 'medium', 'long']) {
    const list = Array.isArray(raw?.plans?.[layer]) ? raw.plans[layer] : [];
    const active = [];
    const done = [];
    for (const item of list) {
      const plan = normalizePlan(item, layer, now, legacyImportance);
      if (!plan) continue;
      if (plan.status === 'done') done.push(plan);
      else active.push(plan);
    }
    // 进行中按重要度降序；已完成按完成时间倒序；只做存储上限，不做显示窗口裁剪。
    sortPlanList(active);
    done.sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)));
    plans[layer] = active.slice(0, MAX_STORED_PLANS_PER_LAYER).concat(done);
  }

  return {
    version: INNER_VERSION,
    updatedAt: safeText(raw.updatedAt, 40) || iso(now),
    plans,
    emotions: {
      base: emotions, custom: customEmotions,
      // 旧数据没有分块时间：回退到整份内心的 updatedAt，不会一上来就显示“很久没动”。
      updatedAt: safeText(raw?.emotions?.updatedAt, 40) || safeText(raw.updatedAt, 40) || iso(now),
    },
    feelings: {
      base: feelings, custom: customFeelings,
      updatedAt: safeText(raw?.feelings?.updatedAt, 40) || safeText(raw.updatedAt, 40) || iso(now),
    },
    thoughts: normalizeThoughts(raw.thoughts, now),
  };
}

/**
 * P14-R4：四块“上次动过”的时间与年龄。
 * plans 取所有规划里最新的 updatedAt；心念用 thoughts.updatedAt。
 * 没有时间戳时 ageMs=0（不判为过期），避免旧数据一上来就“全都很久没动”。
 */
export function innerFreshness(state, { now = Date.now() } = {}) {
  const parse = (value) => {
    const ts = Date.parse(String(value ?? ''));
    return Number.isFinite(ts) ? ts : 0;
  };
  let latestPlan = 0;
  for (const layer of ['short', 'medium', 'long']) {
    for (const plan of state?.plans?.[layer] ?? []) {
      const ts = parse(plan?.updatedAt);
      if (ts > latestPlan) latestPlan = ts;
    }
  }
  const bucket = (ts) => ({
    at: ts > 0 ? new Date(ts).toISOString() : '',
    ageMs: ts > 0 ? Math.max(0, now - ts) : 0,
  });
  return {
    plans: bucket(latestPlan),
    emotions: bucket(parse(state?.emotions?.updatedAt)),
    feelings: bucket(parse(state?.feelings?.updatedAt)),
    thoughts: bucket(parse(state?.thoughts?.updatedAt)),
  };
}

const FRESHNESS_LABELS = Object.freeze({ plans: '规划', emotions: '情绪', feelings: '情感', thoughts: '心念' });

/**
 * P14-R4：把新鲜度变成一句可执行的提醒。
 * - 这次动了 ≥2 项、且没有超过 staleHours 的 → 不提醒；
 * - 只动 1 项 → 提醒“至少两项”，并把最久没动的列出来；
 * - 有明显过期的 → 优先提醒那几项。
 */
export function innerFreshnessHint({ touched = [], freshness = {}, staleHours = 6 } = {}) {
  const keys = Object.keys(FRESHNESS_LABELS);
  const hours = (key) => Math.round((Number(freshness?.[key]?.ageMs) || 0) / 3600000);
  const stale = keys.filter((key) => hours(key) >= Math.max(1, Number(staleHours) || 6));
  const touchedCount = new Set((Array.isArray(touched) ? touched : []).filter((key) => FRESHNESS_LABELS[key])).size;
  if (touchedCount >= 2 && !stale.length) return '';
  const ages = keys.map((key) => `${FRESHNESS_LABELS[key]} ${hours(key)}h`).join(' / ');
  if (stale.length) {
    return `这几项很久没动了：${stale.map((key) => FRESHNESS_LABELS[key]).join('、')}（${ages}）；先动它们`;
  }
  return `这次只动了 ${touchedCount} 项（${ages}）；每次至少动两项，先把最久没动的补上`;
}

function touch(state, now) {
  state.updatedAt = iso(now);
  return state;
}

/** 设置一个情绪（基础或自定义）。value/trend 全部 clamp。 */
export function setEmotion(state, id, patch = {}, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  const key = String(id ?? '');
  const target = next.emotions.base[key] || next.emotions.custom.find((item) => item.id === key);
  if (!target) return next;
  if (patch.value !== undefined) target.value = clampInt(patch.value, target.value, 0, 1000);
  if (patch.short !== undefined) target.short = clampInt(patch.short, target.short, -10, 10);
  if (patch.long !== undefined) target.long = clampInt(patch.long, target.long, -10, 10);
  next.emotions.updatedAt = iso(now);
  return touch(next, now);
}

export function setFeeling(state, id, value, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  const key = String(id ?? '');
  if (Object.prototype.hasOwnProperty.call(next.feelings.base, key)) {
    next.feelings.base[key] = clampInt(value, next.feelings.base[key], -10, 10);
  } else {
    const target = next.feelings.custom.find((item) => item.id === key);
    if (target) target.value = clampInt(value, target.value, -10, 10);
  }
  next.feelings.updatedAt = iso(now);
  return touch(next, now);
}

export function addCustomEmotion(state, { label, value = 0, now = Date.now() } = {}) {
  const next = normalizeInnerState(state, now);
  if (next.emotions.custom.length >= MAX_CUSTOM) return next;
  const text = safeText(label, MAX_LABEL);
  if (!text) return next;
  next.emotions.custom.push({
    id: newId('emo'),
    label: text,
    value: clampInt(value, 0, 0, 1000),
    short: 0,
    long: 0,
  });
  next.emotions.updatedAt = iso(now);
  return touch(next, now);
}

export function removeCustomEmotion(state, id, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  next.emotions.custom = next.emotions.custom.filter((item) => item.id !== id);
  next.emotions.updatedAt = iso(now);
  return touch(next, now);
}

export function addCustomFeeling(state, { label, value = 0, now = Date.now() } = {}) {
  const next = normalizeInnerState(state, now);
  if (next.feelings.custom.length >= MAX_CUSTOM) return next;
  const text = safeText(label, MAX_LABEL);
  if (!text) return next;
  next.feelings.custom.push({ id: newId('feel'), label: text, value: clampInt(value, 0, -10, 10) });
  next.feelings.updatedAt = iso(now);
  return touch(next, now);
}

export function removeCustomFeeling(state, id, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  next.feelings.custom = next.feelings.custom.filter((item) => item.id !== id);
  next.feelings.updatedAt = iso(now);
  return touch(next, now);
}

export function findPlan(state, id) {
  const clean = String(id ?? '').trim();
  if (!clean) return null;
  for (const layer of ['short', 'medium', 'long']) {
    const plan = (state?.plans?.[layer] ?? []).find((item) => item.id === clean);
    if (plan) return { layer, plan };
  }
  return null;
}

export function countActivePlans(state, layer) {
  return (state?.plans?.[layer] ?? []).filter((item) => item.status === 'open' || item.status === 'doing').length;
}

function completedAtMs(plan) {
  const at = Date.parse(String(plan?.completedAt || plan?.updatedAt || ''));
  return Number.isFinite(at) ? at : 0;
}

export function completedPlans(state, layer, { now = Date.now(), days } = {}) {
  const windowDays = Number(days) || PLAN_COMPLETED_WINDOWS[layer] || 0;
  const since = Number(now) - windowDays * 86400000;
  return (state?.plans?.[layer] ?? [])
    .filter((item) => item.status === 'done' && completedAtMs(item) >= since)
    .sort((a, b) => completedAtMs(b) - completedAtMs(a));
}

export function completedBuckets(state, { now = Date.now() } = {}) {
  const out = {};
  for (const layer of ['short', 'medium', 'long']) {
    const windowDays = PLAN_COMPLETED_WINDOWS[layer];
    const items = completedPlans(state, layer, { now, days: windowDays });
    out[layer] = { windowDays, since: iso(Number(now) - windowDays * 86400000), count: items.length, items };
  }
  return out;
}

/**
 * P39-R2：清理“已结束”的规划（默认 done + dropped）。
 * 只从列表移除并 touch；写前备份由宿主路由负责。旧 `clearCompletedPlans` 保留为
 * 只清 done 的兼容入口，避免旧调用方行为突然变化。
 * @param {object} state
 * @param {string} layer short/medium/long；空 = 三档
 * @param {{statuses?:string[], now?:number}} opts
 * @returns {{state:object, removed:Array}}
 */
export function clearFinishedPlans(state, layer = '', { statuses = ['done', 'dropped'], now = Date.now() } = {}) {
  const next = normalizeInnerState(state, now);
  const layers = ['short', 'medium', 'long'].includes(layer) ? [layer] : ['short', 'medium', 'long'];
  const wanted = new Set((Array.isArray(statuses) ? statuses : ['done'])
    .filter((item) => PLAN_STATUSES.includes(item)));
  const removed = [];
  for (const id of layers) {
    const gone = next.plans[id].filter((item) => wanted.has(item.status));
    removed.push(...gone);
    next.plans[id] = next.plans[id].filter((item) => !wanted.has(item.status));
  }
  if (removed.length) touch(next, now);
  return { state: next, removed };
}

export function clearCompletedPlans(state, layer = '', now = Date.now()) {
  return clearFinishedPlans(state, layer, { statuses: ['done'], now });
}

export function addPlan(state, { layer = 'short', text, status = 'open', source = 'owner', note = '', dueAt = '', durationDays = 0, alarmAt = '', importance = DEFAULT_IMPORTANCE, importanceLocked = false } = {}, now = Date.now(), { caps = DEFAULT_PLAN_CAPS } = {}) {
  const next = normalizeInnerState(state, now);
  const bucket = ['short', 'medium', 'long'].includes(layer) ? layer : 'short';
  if (status !== 'done' && countActivePlans(next, bucket) >= normalizePlanCaps(caps)[bucket]) return next;
  const body = safeText(text, MAX_PLAN_TEXT);
  if (!body) return next;
  next.plans[bucket].push({
    id: newId('plan'),
    text: body,
    status: PLAN_STATUSES.includes(status) ? status : 'open',
    source: source === 'model' ? 'model' : 'owner',
    note: safeText(note, 300),
    dueAt: safeText(dueAt, 40),
    durationDays: clampInt(durationDays, 0, 0, 3650),
    alarmAt: (status === 'open' || status === 'doing') ? safeAlarmAt(alarmAt) : '',
    alarmLastFiredAt: '',
    alarmLastError: '',
    importance: clampImportance(importance),
    importanceLocked: importanceLocked === true,
    createdAt: iso(now),
    updatedAt: iso(now),
    completedAt: status === 'done' ? iso(now) : '',
    layer: bucket,
  });
  sortPlanList(next.plans[bucket]);
  return touch(next, now);
}

export function updatePlan(state, id, patch = {}, now = Date.now(), { caps = DEFAULT_PLAN_CAPS } = {}) {
  const next = normalizeInnerState(state, now);
  for (const layer of ['short', 'medium', 'long']) {
    const target = next.plans[layer].find((item) => item.id === id);
    if (!target) continue;
    if (patch.text !== undefined) target.text = safeText(patch.text, MAX_PLAN_TEXT) || target.text;
    if (patch.status !== undefined && PLAN_STATUSES.includes(patch.status)) {
      const wasDone = target.status === 'done';
      target.status = patch.status;
      if (patch.status === 'done') {
        if (!wasDone || !target.completedAt) target.completedAt = iso(now);
      } else {
        target.completedAt = '';
      }
    }
    if (patch.note !== undefined) target.note = safeText(patch.note, 300);
    if (patch.dueAt !== undefined) target.dueAt = safeText(patch.dueAt, 40);
    if (patch.durationDays !== undefined) target.durationDays = clampInt(patch.durationDays, target.durationDays, 0, 3650);
    if (patch.alarmAt !== undefined) {
      target.alarmAt = safeAlarmAt(patch.alarmAt);
      target.alarmLastError = '';
    }
    if (target.status === 'done' || target.status === 'dropped') target.alarmAt = '';
    // 锁定语义：主人锁定的数值，模型的常规 update 不能改；主人编辑时带 force:true 才能改。
    // 先处理锁定开关，再处理数值，这样「锁定并设为 100」一次请求就能完成。
    if (patch.importanceLocked !== undefined) target.importanceLocked = patch.importanceLocked === true;
    if (patch.importance !== undefined) {
      if (!target.importanceLocked || patch.force === true) {
        target.importance = clampImportance(patch.importance, target.importance);
      }
    }
    if (patch.layer !== undefined && ['short', 'medium', 'long'].includes(patch.layer) && patch.layer !== layer) {
      const targetLayer = patch.layer;
      // 跨档时如果目标档进行中已满，保持原位，由宿主/桥接返回 PLAN_LIMIT。
      if (target.status !== 'done' && countActivePlans(next, targetLayer) >= normalizePlanCaps(caps)[targetLayer]) return next;
      next.plans[layer] = next.plans[layer].filter((item) => item.id !== id);
      target.layer = targetLayer;
      next.plans[targetLayer].push(target);
      sortPlanList(next.plans[layer]);
      sortPlanList(next.plans[targetLayer]);
    } else {
      sortPlanList(next.plans[layer]);
    }
    target.updatedAt = iso(now);
    return touch(next, now);
  }
  return next;
}

/**
 * 宿主调度器回写闹钟结果：
 * - fired：清空 alarmAt，记 lastFiredAt；
 * - error：保留 alarmAt，记 lastError（可重试）；
 * - failed：清空 alarmAt，记 lastError（达到重试上限）。
 */
export function markPlanAlarm(state, id, { status = 'fired', error = '', now = Date.now() } = {}) {
  const next = normalizeInnerState(state, now);
  const hit = findPlan(next, id);
  if (!hit) return { state: next, found: false };
  const plan = hit.plan;
  if (status === 'error') {
    plan.alarmLastError = safeText(error, 200);
  } else {
    plan.alarmAt = '';
    plan.alarmLastError = safeText(error, 200);
    if (status === 'fired') plan.alarmLastFiredAt = iso(now);
  }
  plan.updatedAt = iso(now);
  return { state: touch(next, now), found: true, status };
}

export function removePlan(state, id, now = Date.now()) {
  const next = normalizeInnerState(state, now);
  for (const layer of ['short', 'medium', 'long']) {
    next.plans[layer] = next.plans[layer].filter((item) => item.id !== id);
  }
  return touch(next, now);
}

/** 情绪趋势：只返回符号（界面只显示正负）。 */
export function emotionTrendSign(value) {
  const n = clampInt(value, 0, -10, 10);
  return n > 0 ? '↑' : n < 0 ? '↓' : '—';
}

/** 情感灯：颜色 + 闪速档位；0=灰不闪。 */
export function feelingLight(value) {
  const n = clampInt(value, 0, -10, 10);
  const abs = Math.abs(n);
  let speed = 0;
  let tone = 'idle';
  if (n > 0) tone = 'ok';
  else if (n < 0) tone = 'bad';
  if (abs >= 9) speed = 4;
  else if (abs >= 6) speed = 3;
  else if (abs >= 3) speed = 2;
  else if (abs >= 1) speed = 1;
  const durationMs = speed === 4 ? 600 : speed === 3 ? 1000 : speed === 2 ? 1600 : speed === 1 ? 2400 : 0;
  return { tone, level: abs, speed, durationMs };
}

export function innerStats(state, { caps = DEFAULT_PLAN_CAPS } = {}) {
  const next = normalizeInnerState(state);
  const planCaps = normalizePlanCaps(caps);
  const layers = {};
  let plans = 0;
  let openPlans = 0;
  let completedPlansCount = 0;
  let alarmCount = 0;
  let nextAlarmAt = '';
  for (const layer of ['short', 'medium', 'long']) {
    const list = next.plans[layer] ?? [];
    const active = list.filter((item) => item.status === 'open' || item.status === 'doing');
    const done = list.filter((item) => item.status === 'done');
    const dropped = list.filter((item) => item.status === 'dropped');
    plans += list.length;
    openPlans += active.length;
    completedPlansCount += done.length;
    for (const item of active) {
      if (!item.alarmAt) continue;
      alarmCount += 1;
      if (!nextAlarmAt || item.alarmAt < nextAlarmAt) nextAlarmAt = item.alarmAt;
    }
    layers[layer] = {
      active: active.length,
      done: done.length,
      dropped: dropped.length,
      total: list.length,
      cap: planCaps[layer],
      completedWindowDays: PLAN_COMPLETED_WINDOWS[layer],
    };
  }
  const emotions = Object.values(next.emotions.base);
  const dominant = emotions.length
    ? EMOTION_DEFS.reduce((best, def) => (next.emotions.base[def.id].value > next.emotions.base[best.id].value ? def : best), EMOTION_DEFS[0])
    : null;
  const feelings = [...Object.values(next.feelings.base), ...next.feelings.custom.map((item) => item.value)];
  const positive = feelings.filter((value) => value > 0).length;
  const thoughts = {
    pinned: next.thoughts.pinned.length,
    stream: next.thoughts.stream.length,
    total: next.thoughts.pinned.length + next.thoughts.stream.length,
  };
  return {
    plans,
    openPlans,
    completedPlans: completedPlansCount,
    alarms: { count: alarmCount, nextAt: nextAlarmAt },
    layers,
    thoughts,
    dominant: dominant
      ? { id: dominant.id, label: dominant.label, value: next.emotions.base[dominant.id].value, band: emotionBand(next.emotions.base[dominant.id].value) }
      : null,
    feelings: feelings.length,
    positive,
  };
}

/** 渲染成提示词块；只给摘要，不给具体趋势数值。 */
export function renderInnerState(state, { maxChars = 800, includePlans = true } = {}) {
  const next = normalizeInnerState(state);
  const lines = ['【内心活动 · 此刻】'];
  const planBits = includePlans ? PLAN_LAYERS.map((layer) => {
    const list = next.plans[layer.id].filter((item) => item.status === 'open' || item.status === 'doing');
    if (!list.length) return '';
    // 按重要度降序取前 3 条；把数值一起给模型，方便它决定先做什么。
    return `${layer.label}：${list.slice(0, 3).map((item) => `${item.text}（重要度 ${item.importance}${item.importanceLocked ? '，主人锁定' : ''}）`).join('；')}`;
  }).filter(Boolean) : [];
  if (includePlans && planBits.length) lines.push(`规划：${planBits.join(' / ')}`);
  const doneBits = includePlans ? PLAN_LAYERS.map((layer) => {
    const days = PLAN_COMPLETED_WINDOWS[layer.id];
    const list = completedPlans(next, layer.id, { now: Date.now(), days });
    if (!list.length) return '';
    const latest = list[0]?.text ? `，最近：${list[0].text.slice(0, 30)}` : '';
    return `${layer.label}近${days === 21 ? '21天' : days === 90 ? '3个月' : '2年'} ${list.length} 条${latest}`;
  }).filter(Boolean) : [];
  if (includePlans && doneBits.length) lines.push(`已完成：${doneBits.join(' / ')}`);
  const emotionBits = EMOTION_DEFS.map((def) => {
    const item = next.emotions.base[def.id];
    return `${def.label} ${item.value}（${emotionBand(item.value)}；短期${emotionTrendSign(item.short)} 长期${emotionTrendSign(item.long)}）`;
  }).concat(next.emotions.custom.map((item) => `${item.label} ${item.value}（${emotionBand(item.value)}；短期${emotionTrendSign(item.short)} 长期${emotionTrendSign(item.long)}）`));
  lines.push(`情绪：${emotionBits.join('；')}`);
  const feelingBits = FEELING_DEFS
    .map((def) => ({ label: def.label, value: next.feelings.base[def.id] }))
    .concat(next.feelings.custom.map((item) => ({ label: item.label, value: item.value })))
    .filter((item) => item.value !== 0)
    .map((item) => `${item.label} ${item.value > 0 ? '+' : ''}${item.value}（${feelingBand(item.value)}）`);
  if (feelingBits.length) lines.push(`情感：${feelingBits.join('、')}`);
  lines.push('（这是你内部的心理活动，不要让群友逐条复述；它只影响你此刻怎么说话、做什么。）');
  let text = `${lines.join('\n')}\n`;
  const budget = Math.max(0, Number(maxChars) || 0);
  if (budget > 0 && text.length > budget) text = `${text.slice(0, Math.max(0, budget - 1)).trimEnd()}…\n`;
  return text;
}

/**
 * P22-R3 / P39-R2：内心 read 的摘要版。保留 id/正文/重要度/状态等“要改东西必须有的字段”，
 * 把长备注截断、把已完成/已放下换成计数、把心念流水截到前几条；完整内容用 view:"full"。
 *
 * P39-R2 起默认只列进行中（open/doing）：旧账只给 completedCounts / droppedCounts，
 * 避免每轮都把它们塞进上下文。需要回看时用 full 或内心页的历史归档。
 *
 * 这是纯函数：不读文件、不判权限；路由决定什么时候用它。
 *
 * @param {object} state
 * @param {{noteChars?:number, streamLimit?:number, includePlans?:boolean, includeFinished?:boolean}} opts
 *   includeFinished=true 时保留旧的“全部规划都列出来”（含已完成/已放下），主要给测试/排障。
 */
export function compactInnerState(state, { noteChars = 40, streamLimit = 3, includePlans = true, includeFinished = false } = {}) {
  const next = normalizeInnerState(state);
  if (!includePlans) {
    return {
      version: next.version,
      updatedAt: next.updatedAt,
      plans: {},
      emotions: next.emotions,
      feelings: next.feelings,
      thoughts: { pinned: [], stream: [], streamTotal: 0 },
      completedCounts: {},
      droppedCounts: {},
    };
  }
  const noteLimit = Math.max(0, Math.min(200, Number(noteChars) || 0));
  const streamMax = Math.max(0, Math.min(50, Number(streamLimit) || 0));
  const plans = {};
  const completedCounts = {};
  const droppedCounts = {};
  for (const layer of PLAN_LAYERS) {
    const list = next.plans[layer.id] ?? [];
    completedCounts[layer.id] = list.filter((item) => item.status === 'done').length;
    droppedCounts[layer.id] = list.filter((item) => item.status === 'dropped').length;
    plans[layer.id] = list
      .filter((item) => includeFinished || item.status === 'open' || item.status === 'doing')
      .map((item) => {
        const note = String(item.note ?? '');
        const text = String(item.text ?? '');
        const active = item.status === 'open' || item.status === 'doing';
        // 已完成/已放弃只需要 id/状态/短标题；不要再带备注、重要度、闹钟。
        if (!active) {
          return {
            id: item.id,
            status: item.status,
            text: text.slice(0, 60),
            ...(text.length > 60 ? { textTruncated: true } : {}),
          };
        }
        return {
          id: item.id,
          text: text.slice(0, 90),
          ...(text.length > 90 ? { textTruncated: true } : {}),
          status: item.status,
          importance: item.importance,
          ...(item.importanceLocked === true ? { importanceLocked: true } : {}),
          ...(item.dueAt ? { dueAt: item.dueAt } : {}),
          ...(item.alarmAt ? { alarmAt: item.alarmAt } : {}),
          ...(note ? { note: note.slice(0, noteLimit), ...(note.length > noteLimit ? { noteTruncated: true } : {}) } : {}),
        };
      });
  }
  const thoughts = {
    pinned: next.thoughts.pinned.map((item) => ({ id: item.id, text: item.text, pin: true })),
    stream: next.thoughts.stream.slice(0, streamMax).map((item) => ({ id: item.id, text: item.text, pin: false })),
    streamTotal: next.thoughts.stream.length,
  };
  return {
    version: next.version,
    updatedAt: next.updatedAt,
    plans,
    emotions: next.emotions,
    feelings: next.feelings,
    thoughts,
    completedCounts,
    droppedCounts,
  };
}

/**
 * P22-R3：同一次内心版本在短时间内被重复 compact read 时，直接回 unchanged。
 * 只看内存里的上一次读；桥接重启即清空，不落盘、不跨会话。
 */
export function shouldReuseInnerRead(last, updatedAt, { now = Date.now(), ttlMs = 10 * 60 * 1000 } = {}) {
  if (!last || !last.updatedAt || !updatedAt) return false;
  if (String(last.updatedAt) !== String(updatedAt)) return false;
  const at = Number(last.at) || 0;
  const age = Number(now) - at;
  return at > 0 && age >= 0 && age < Math.max(0, Number(ttlMs) || 0);
}

/**
 * P22-R3：每次醒来（tick）的内心摘要。比 renderInnerState 多带规划 id，
 * 让主循环不用为了拿 id 再整段 read 25k；预算内先保短期，再中期，最后长期。
 */
export function renderInnerTickBrief(state, { maxChars = 1200 } = {}) {
  const next = normalizeInnerState(state);
  const budget = Math.max(300, Number(maxChars) || 1200);
  const active = (layer) => (next.plans[layer] ?? [])
    .filter((item) => item.status === 'open' || item.status === 'doing');
  const counts = Object.fromEntries(PLAN_LAYERS.map((layer) => [layer.id, active(layer.id).length]));
  const total = counts.short + counts.medium + counts.long;
  const head = total > 0
    ? `规划 ${total} 条（短${counts.short}/中${counts.medium}/长${counts.long}）`
    : '规划：没有进行中';
  const fixed = [];
  const emotionBits = EMOTION_DEFS.map((def) => `${def.label}${next.emotions.base[def.id].value}`);
  fixed.push(`情绪：${emotionBits.join(' ')}`);
  const pinned = next.thoughts.pinned.slice(0, 2).map((item) => String(item.text ?? '').slice(0, 40)).filter(Boolean);
  if (pinned.length) fixed.push(`心念：${pinned.join(' / ')}`);
  fixed.push(`更新：${next.updatedAt || '未知'}`);

  // 先按短/中/长顺序装；预算不够就从中长期开始丢，再丢短期尾部。
  const dropped = { short: 0, medium: 0, long: 0 };
  const shown = { short: [], medium: [], long: [] };
  let used = head.length + fixed.join('\n').length + 120;
  for (const layer of PLAN_LAYERS) {
    for (const item of active(layer.id)) {
      const line = `${item.id}(${item.importance}) ${String(item.text ?? '').slice(0, 50)}`;
      if (used + line.length + 3 > budget) { dropped[layer.id] += 1; continue; }
      shown[layer.id].push(line);
      used += line.length + 3;
    }
  }
  const planLines = PLAN_LAYERS
    .filter((layer) => shown[layer.id].length || dropped[layer.id] > 0)
    .map((layer) => {
      const bits = shown[layer.id].join('；');
      const rest = dropped[layer.id] > 0 ? `${bits ? '；' : ''}…还有 ${dropped[layer.id]} 条，read 看` : '';
      return `${layer.label}：${bits}${rest}`;
    })
    .filter((line) => line.length > 0);
  const text = [head, ...planLines, ...fixed].join('\n');
  return text.length > budget ? `${text.slice(0, Math.max(0, budget - 1)).trimEnd()}…` : text;
}
