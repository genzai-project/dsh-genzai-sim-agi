/**
 * @file lib/pet-companion.js
 * @role P71-S6/R24–R25：陪伴侧的纯逻辑工具——互动事件批处理（最小事件/去重/冷却/限流）、
 *       真实记忆候选挑选（有依据、脱敏）、主动关心的频率常量与深夜判定。
 * @exports INTERACTION_ACTIONS, INTERACTION_LABELS, INTERACTION_LIMITS, COMPANION_DEFAULTS,
 *          normalizeInteractionAction, createInteractionBatcher, cleanMemoryExcerpt,
 *          pickMemoryCandidate, isSafeMemoryText, lateNightDue, minutesOfDay
 * @depends src/privacy.js（唯一隐私规则，不复制）
 * @note 这里不读文件、不写文件、不调模型；事件消息只含动作名与次数，不含正文/标题/路径。
 * @ai 互动事件只能进现有 console-inbox（主循环自己决定要不要用 home_inner_state 更新数值）；
 *     桌宠/本文件绝不直接写 inner-state.json 或调 set-emotion/set-feeling。
 */
import { scanText } from '../../../src/privacy.js';

/** 可记录的桌宠互动（最小事件；与 pet-app 手势/反应名一致）。 */
export const INTERACTION_ACTIONS = Object.freeze([
  'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right', 'click', 'drag', 'caught',
]);
/** 事件消息里用的中文短标签（只描述动作，不含正文）。 */
export const INTERACTION_LABELS = Object.freeze({
  pat: '摸头', poke: '戳了戳', tickle: '挠痒', tail: '拽尾巴', hold: '抱抱', dizzy: '连点',
  startle: '被吓到', happy: '滚轮逗', angry: '惹生气', shy: '害羞', right: '右键', click: '点击', drag: '拖拽', caught: '被抓包',
});
const INTERACTION_ALIASES = Object.freeze({
  patted: 'pat', tap: 'poke', wheel: 'happy', double: 'startle', long: 'hold', multi: 'dizzy',
});

/**
 * 批处理限制（全部是时间/次数常量，可单测）：
 *   quietMs：最后一次互动后静置 60 秒才汇总（连摸/连戳只算一批）；
 *   minIntervalMs：两批之间至少 10 分钟；
 *   perHour：每小时最多 3 批（主循环最多多几次 home_inner_state 回合，不刷 token）；
 *   maxPendingAgeMs：主循环没在跑超过 6 小时的旧互动直接丢，不补发陈旧事件。
 */
export const INTERACTION_LIMITS = Object.freeze({
  quietMs: 60 * 1000,
  minIntervalMs: 10 * 60 * 1000,
  perHour: 3,
  windowMs: 60 * 60 * 1000,
  maxPendingAgeMs: 6 * 60 * 60 * 1000,
  retryMs: 60 * 1000,
  maxKinds: 8,
  maxCount: 99,
});

/** 主动关心/记得事/心情表现的默认节奏（可报告、可测试；改前先看 docs/PET.md §19）。 */
export const COMPANION_DEFAULTS = Object.freeze({
  /** 连续用电脑 ≥90 分钟提醒喝水（之后每小时最多再提醒一次）。 */
  drinkAfterMs: 90 * 60 * 1000,
  /** 连续用电脑 ≥60 分钟提醒看看远处（之后每小时最多再提醒一次）。 */
  eyeAfterMs: 60 * 60 * 1000,
  /** 喝水/护眼同一类提醒的重复间隔。 */
  careRepeatMs: 60 * 60 * 1000,
  /** 安静时段开始前 60 分钟内提醒准备睡（安静时段内仍严格闭嘴）。 */
  lateNightBeforeQuietMs: 60 * 60 * 1000,
  /** 记得你们的事：≥2 小时没互动才可能提起（约定临近/情绪低落可提前）。 */
  rememberIdleMs: 2 * 60 * 60 * 1000,
  /** 两次「记得事」至少隔 3 小时，且每天最多 2 次。 */
  rememberMinGapMs: 3 * 60 * 60 * 1000,
  rememberMaxPerDay: 2,
  /** 引用记忆时最多显示多少字（模板整体仍 ≤60 字）。 */
  rememberExcerptChars: 28,
  /** 按内心心情自动换表情：同一心情 10 分钟内最多一次；失败 30 分钟后再试（不刷审计/指令）。 */
  moodExpressionMinGapMs: 10 * 60 * 1000,
  moodExpressionRetryMs: 30 * 60 * 1000,
  moodExpressionSeconds: 5,
  /** 互动事件最多等主循环空闲多少（批处理另一闸：主循环没在跑就不投）。 */
  rememberMinChars: 6,
});

/** 把 /pet-api/action 的动作名归一成可记录的互动种类；未知返回 ''。 */
export function normalizeInteractionAction(action) {
  const raw = String(action ?? '').trim().toLowerCase();
  if (!raw) return '';
  if (INTERACTION_ACTIONS.includes(raw)) return raw;
  const alias = INTERACTION_ALIASES[raw];
  return alias && INTERACTION_ACTIONS.includes(alias) ? alias : '';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function clipPoints(text, max) {
  const points = Array.from(String(text ?? ''));
  return points.length > max ? `${points.slice(0, Math.max(0, max - 1)).join('')}…` : points.join('');
}

function countsText(counts, limits = INTERACTION_LIMITS) {
  const order = INTERACTION_ACTIONS.filter((kind) => Number(counts?.[kind]) > 0);
  const sorted = order
    .map((kind) => ({ kind, count: Math.min(limits.maxCount, Math.max(1, Math.round(Number(counts?.[kind]) || 0))), label: INTERACTION_LABELS[kind] || kind }))
    .sort((a, b) => b.count - a.count || INTERACTION_ACTIONS.indexOf(a.kind) - INTERACTION_ACTIONS.indexOf(b.kind));
  const shown = sorted.slice(0, limits.maxKinds);
  const more = sorted.length > shown.length ? `等 ${sorted.length - shown.length} 种` : '';
  return `${shown.map((item) => `${item.label}×${item.count}`).join('、')}${more}`;
}

/**
 * 互动事件批处理器（纯内存；每个桌宠大脑一个）。
 * note() 记录最小事件；due() 生成「可投递的汇总消息」（不消费）；commit() 才清待发；
 * fail() 设置 60 秒后再试（磁盘写失败不丢事件、也不每 2 秒重试）。
 */
export function createInteractionBatcher({
  limits = INTERACTION_LIMITS,
  now = () => Date.now(),
  random = () => Math.random(),
} = {}) {
  const cfg = { ...INTERACTION_LIMITS, ...asObject(limits) };
  const clock = typeof now === 'function' ? now : () => Date.now();
  let pending = null;
  let deliveries = [];
  let lastFlushAt = 0;
  let lastDeliveredAt = 0;
  let delivered = 0;
  let dropped = 0;
  let suppressUntil = 0;

  function resetPending(reason = '') {
    if (pending) dropped += 1;
    pending = null;
    return reason;
  }

  function note(action, { characterId = '', at = 0 } = {}) {
    const kind = normalizeInteractionAction(action);
    if (!kind) return { ok: false, code: 'PET_INTERACTION_UNKNOWN', kind: '', queued: false };
    const stamp = Number.isFinite(Number(at)) ? Number(at) : clock();
    const id = String(characterId ?? '').slice(0, 64);
    if (pending && pending.characterId !== id) resetPending('character'); // 换角色：旧角色的互动不投给新角色
    if (!pending) pending = { characterId: id, startedAt: stamp, lastAt: stamp, counts: {} };
    const count = Number(pending.counts[kind]) || 0;
    pending.counts[kind] = Math.min(cfg.maxCount, count + 1);
    pending.lastAt = Math.max(pending.lastAt, stamp);
    return { ok: true, kind, at: stamp, queued: true, pending: pendingCounts() };
  }

  function pendingCounts() {
    if (!pending) return {};
    return { ...pending.counts };
  }

  function pendingCount() {
    if (!pending) return 0;
    return Object.values(pending.counts).reduce((sum, value) => sum + (Number(value) || 0), 0);
  }

  function due({ characterId = '', at = 0, canDeliver = true } = {}) {
    const stamp = Number.isFinite(Number(at)) ? Number(at) : clock();
    if (!pending) return null;
    if (stamp - pending.startedAt > cfg.maxPendingAgeMs) { resetPending('stale'); return null; }
    if (pending.characterId !== String(characterId ?? '').slice(0, 64)) { resetPending('character'); return null; }
    if (stamp - pending.lastAt < cfg.quietMs) return null;
    if (stamp < suppressUntil) return null;
    if (lastFlushAt > 0 && stamp - lastFlushAt < cfg.minIntervalMs) return null;
    deliveries = deliveries.filter((item) => stamp - item < cfg.windowMs);
    if (deliveries.length >= cfg.perHour) return null;
    if (canDeliver !== true) return null;
    const counts = pendingCounts();
    const marker = `${pending.startedAt}:${pending.lastAt}`;
    return {
      id: `pet-interaction-${stamp.toString(36)}-${Math.floor(random() * 0xffffff).toString(36).slice(0, 6)}`,
      at: stamp,
      characterId: pending.characterId,
      marker,
      since: pending.startedAt,
      counts,
      kinds: INTERACTION_ACTIONS.filter((kind) => Number(counts[kind]) > 0),
      text: `【桌宠互动】刚才：${countsText(counts, cfg)}。这是桌面上的动作，不是主人在说话；不用回话，想记的话你自己用 home_inner_state 决定要不要更新情绪/情感。`,
    };
  }

  function commit(proposal) {
    if (!proposal || !pending) return false;
    if (String(proposal.marker || '') !== `${pending.startedAt}:${pending.lastAt}`) return false;
    pending = null;
    lastFlushAt = Number(proposal.at) || clock();
    lastDeliveredAt = lastFlushAt;
    deliveries.push(lastFlushAt);
    delivered += 1;
    return true;
  }

  function fail(proposal) {
    const stamp = Number.isFinite(Number(proposal?.at)) ? Number(proposal.at) : clock();
    suppressUntil = stamp + cfg.retryMs;
    return { retryAt: suppressUntil };
  }

  function stats() {
    return {
      pending: pendingCounts(),
      pendingCount: pendingCount(),
      pendingCharacterId: pending ? pending.characterId : '',
      startedAt: pending ? pending.startedAt : 0,
      lastAt: pending ? pending.lastAt : 0,
      delivered,
      dropped,
      lastDeliveredAt,
      lastFlushAt,
      deliveredThisHour: deliveries.filter((item) => clock() - item < cfg.windowMs).length,
      limits: { ...cfg },
    };
  }

  return {
    note,
    due,
    commit,
    fail,
    pending: pendingCounts,
    pendingCount,
    stats,
    reset() {
      pending = null;
      deliveries = [];
      lastFlushAt = 0;
      lastDeliveredAt = 0;
      delivered = 0;
      dropped = 0;
      suppressUntil = 0;
    },
  };
}

/** 把一条真实记忆/聊天片段清理成引用用的短句（不改写、不加戏）。 */
export function cleanMemoryExcerpt(text, max = 28) {
  const oneLine = String(text ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["'“”‘’《》]+|["'“”‘’]+$/g, '')
    .trim();
  return clipPoints(oneLine, Math.max(4, Number(max) || 28));
}

/** 引用前再过一遍现有隐私规则（密钥/PII/私密话题不念出来）。 */
export function isSafeMemoryText(text) {
  try {
    const scan = scanText(String(text ?? ''));
    return scan.hits.length === 0 && scan.severe !== true && scan.privateTopic !== true;
  } catch {
    return false;
  }
}

/**
 * 从真实候选里挑一条可以提起的（不用模型、不编造）。
 * candidates: [{id, kind, text, at}]（由 pet-chat 从 pet 历史/四层记忆中读出并已按 key 过滤）
 * 返回 {id, kind, text, at} 或 null。
 */
export function pickMemoryCandidate(candidates, { mentioned = null, now = Date.now(), maxAgeMs = 0, minChars = COMPANION_DEFAULTS.rememberMinChars, maxChars = COMPANION_DEFAULTS.rememberExcerptChars } = {}) {
  const seen = mentioned instanceof Set ? mentioned : new Set(Array.isArray(mentioned) ? mentioned : []);
  const list = Array.isArray(candidates) ? candidates : [];
  for (const item of list) {
    const src = asObject(item);
    const id = String(src.id ?? '').trim().slice(0, 120);
    if (!id || seen.has(id)) continue;
    const text = cleanMemoryExcerpt(src.text, maxChars);
    if (Array.from(text).length < minChars) continue;
    if (!isSafeMemoryText(text)) continue;
    const at = Number.isFinite(Number(src.at)) ? Number(src.at) : Date.parse(String(src.at || ''));
    if (maxAgeMs > 0 && Number.isFinite(at) && at > 0 && now - at > maxAgeMs) continue;
    return {
      id,
      kind: String(src.kind || 'memory').slice(0, 16),
      text,
      at: Number.isFinite(at) ? at : 0,
    };
  }
  return null;
}

/** 一天里的分钟数（0–1439）；非法回 -1。 */
export function minutesOfDay(text) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
  if (!match) return -1;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * 深夜催睡：安静时段开始前 60 分钟内（但还没进安静时段）算「该准备睡了」；
 * 安静时段关闭时，23:00–06:00 算深夜。安静时段内永远不触发（仍由既有 quiet 闸门拦）。
 * @param {object} settings data/pet/settings.json 归一后的值
 * @param {number} nowMs
 * @param {{beforeMs?:number}} [options]
 */
export function lateNightDue(settings, nowMs = Date.now(), options = {}) {
  const s = asObject(settings);
  const quiet = asObject(s.quiet);
  const now = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const beforeMin = Math.max(1, Math.round((Number(options.beforeMs) || COMPANION_DEFAULTS.lateNightBeforeQuietMs) / 60000));
  if (quiet.enabled === false) {
    const hour = now.getHours();
    return { due: hour >= 23 || hour < 6, mode: 'quiet-off', minutesLeft: 0 };
  }
  const fromMin = minutesOfDay(quiet.from || '23:00');
  if (fromMin < 0) return { due: false, mode: 'invalid', minutesLeft: 0 };
  const minutesLeft = (fromMin - nowMin + 1440) % 1440;
  return { due: minutesLeft > 0 && minutesLeft <= beforeMin, mode: 'before-quiet', minutesLeft };
}

export default {
  INTERACTION_ACTIONS,
  INTERACTION_LABELS,
  INTERACTION_LIMITS,
  COMPANION_DEFAULTS,
  normalizeInteractionAction,
  createInteractionBatcher,
  cleanMemoryExcerpt,
  pickMemoryCandidate,
  isSafeMemoryText,
  minutesOfDay,
  lateNightDue,
};
