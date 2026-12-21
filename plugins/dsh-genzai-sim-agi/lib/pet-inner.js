/**
 * @file lib/pet-inner.js
 * @role P71-S6/R23：把项目现有「内心活动」的 4 情绪 + 8 情感（src/inner-state.js）只读映射成
 *       桌宠的轻量当前心情/表现提示。纯逻辑：不读文件、不写盘、不调模型。
 * @exports INNER_MOOD_DEFAULTS, INNER_MOODS, INNER_TALK_BIASES, INNER_APPROACHES, PET_REACTION_NAMES,
 *          INNER_MOOD_LABELS, deriveInnerMood, innerForPetState, withoutInnerBehavior, neutralInner
 * @depends src/inner-state.js（唯一数值/七档真源）、pet-app/src/expression-catalog.js（唯一表情 id 真源）
 * @note 数值/趋势/范围/定义都沿用 src/inner-state.js，本文件不改它们、不写回。
 *       桌宠/宿主只读 innerStateService.snapshot(运行身份)；数值只由角色自己用 home_inner_state 更新。
 * @ai 不要在这里另造情绪/情感/好感度；新增映射先改 INNER_MOOD_DEFAULTS 并补 test-pet-s6。
 */
import expressionCatalog from '../pet-app/src/expression-catalog.js';
import {
  EMOTION_DEFS, FEELING_DEFS, MOOD_SCALE_LABELS,
  emotionBand, feelingBand, moodScaleBands,
} from '../../../src/inner-state.js';

/**
 * 七档带（极低/低/较低/一般/较高/高/超级高）阈值，全部用「档位下标」表达：
 *   0 极低 … 3 一般 … 6 超级高。
 *   highBand=5 → 情绪「高 / 超级高」才算高（快乐高、愤怒高、悲伤高、恐惧高）；
 *   topBand=6 → 情绪「超级高」用于更强的表情；
 *   feelingHighBand=4 → 情感「较高 / 高 / 超级高」算高（热爱、好奇）；
 *   feelingLowBand=1 → 情感「低 / 极低」算低。
 * 可在 deriveInnerMood(snapshot, { config }) 覆盖；默认值可单测。
 */
export const INNER_MOOD_DEFAULTS = Object.freeze({
  highBand: 5,
  topBand: 6,
  feelingHighBand: 4,
  feelingLowBand: 1,
  /** 「约定临近」窗口：进行中规划的 dueAt/alarmAt 在 24 小时内。 */
  planSoonMs: 24 * 60 * 60 * 1000,
});

/** 轻量「当前心情」（只用于桌宠表现/状态；不是第二套情绪数值）。 */
export const INNER_MOODS = Object.freeze(['calm', 'happy', 'angry', 'sad', 'fearful', 'affectionate', 'curious']);
/** 主动开口倾向：less = 少主动搭话（仍会做健康关心）；more = 更愿意露表情/反应，但不突破频率闸门。 */
export const INNER_TALK_BIASES = Object.freeze(['normal', 'less', 'more']);
/** 凑近倾向（给 S7 自主接近用；本阶段只产出/展示）。 */
export const INNER_APPROACHES = Object.freeze(['normal', 'closer', 'keep']);
/** 可以被心情改写的反应名（与 pet-app 手势/反应集合一致）。 */
export const PET_REACTION_NAMES = Object.freeze([
  'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right',
]);
/** 中文心情名（页面/home_pet status 用）。 */
export const INNER_MOOD_LABELS = Object.freeze({
  calm: '平静', happy: '开心', angry: '生气', sad: '难过', fearful: '不安', affectionate: '亲近', curious: '好奇',
});

const EXPRESSION_IDS = new Set(expressionCatalog.ALL_EXPRESSIONS);
const REACTION_KEYS = new Set(PET_REACTION_NAMES);
const REACTION_TARGETS = new Set([...PET_REACTION_NAMES, 'happy', 'shy', 'angry', 'startle']);
const STATE_LABEL_KEYS = Object.freeze(['happiness', 'anger', 'sadness', 'fear', 'love', 'curiosity']);
const BAND_LABELS = new Set(MOOD_SCALE_LABELS);

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function shortText(value, max = 40) {
  return String(value ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, max);
}

function toValue(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function bandIndexFrom(kind, label) {
  try {
    const bands = moodScaleBands(kind).bands;
    const index = bands.findIndex((band) => band.label === label);
    return index >= 0 ? index : 3;
  } catch {
    return 3;
  }
}

function neutralInner(code = 'PET_INNER_EMPTY', snapshot = null) {
  const src = asObject(snapshot);
  return {
    available: false,
    source: 'inner-state',
    code: shortText(code, 40),
    characterId: shortText(asObject(src.character).id, 64),
    characterName: shortText(asObject(src.character).name, 64),
    updatedAt: '',
    mood: 'calm',
    expression: '',
    action: '',
    talkBias: 'normal',
    approach: 'normal',
    reactions: {},
    emotions: {},
    feelings: {},
    labels: {},
    flags: {
      happinessHigh: false, angerHigh: false, sadnessHigh: false, fearHigh: false,
      loveHigh: false, curiosityHigh: false, lowMood: false,
    },
    planDueSoon: false,
    signature: 'unavailable',
  };
}

/**
 * 只读派生：innerStateService.snapshot(id)（或其 state）→ 轻量当前心情/表现。
 * 永不抛异常：null / {ok:false} / 缺字段 / 坏值都回落为 available:false 的平静兜底。
 *
 * @param {object|null} snapshot innerStateService.snapshot() 的返回值，或直接传 inner-state 的 state
 * @param {{now?:number, config?:object}} [options]
 */
export function deriveInnerMood(snapshot, options = {}) {
  try {
    return deriveInnerMoodUnsafe(snapshot, options);
  } catch {
    // 任何意外坏输入都不让宿主 tick 崩：回落平静，由调用方一次性记日志。
    return neutralInner('PET_INNER_READ', null);
  }
}

function deriveInnerMoodUnsafe(snapshot, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const config = { ...INNER_MOOD_DEFAULTS, ...asObject(options.config) };
  const src = asObject(snapshot);
  // snapshot 形如 {ok, character, state}；也接受直接传 state（有 emotions/feelings/plans）。
  const directState = !src.state && (src.emotions || src.feelings || src.plans) ? src : null;
  const state = asObject(src.state || directState);
  // 至少要有 emotions/feelings/plans 之一才算一份可用的内心状态；纯垃圾对象按「无数据」回落。
  if (!state || (!state.emotions && !state.feelings && !state.plans)) {
    return neutralInner(src.ok === false ? (src.code || 'PET_INNER_EMPTY') : 'PET_INNER_EMPTY', src);
  }
  if (src.ok === false) return neutralInner(src.code || 'PET_INNER_EMPTY', src);

  const emotionBase = asObject(asObject(state.emotions).base);
  const feelingBase = asObject(asObject(state.feelings).base);
  const emotions = {};
  const labels = {};
  let happinessHigh = false;
  let angerHigh = false;
  let sadnessHigh = false;
  let fearHigh = false;
  let angerTop = false;
  let fearTop = false;
  let sadnessTop = false;
  for (const def of EMOTION_DEFS) {
    const raw = emotionBase[def.id];
    const item = raw && typeof raw === 'object' ? raw : { value: raw };
    const fallback = Number.isFinite(Number(def.default)) ? Number(def.default) : 300;
    const value = Math.min(1000, Math.max(0, Math.round(toValue(item.value, fallback))));
    const band = emotionBand(value);
    const index = bandIndexFrom('emotion', band);
    const high = index >= config.highBand;
    const top = index >= config.topBand;
    emotions[def.id] = {
      value,
      band,
      bandIndex: index,
      high,
      short: Math.min(10, Math.max(-10, Math.round(toValue(item.short, 0)))),
      long: Math.min(10, Math.max(-10, Math.round(toValue(item.long, 0)))),
    };
    labels[def.id] = band;
    if (def.id === 'happiness') happinessHigh = high;
    if (def.id === 'anger') { angerHigh = high; angerTop = top; }
    if (def.id === 'sadness') { sadnessHigh = high; sadnessTop = top; }
    if (def.id === 'fear') { fearHigh = high; fearTop = top; }
  }
  const feelings = {};
  for (const def of FEELING_DEFS) {
    const fallback = Number.isFinite(Number(def.default)) ? Number(def.default) : 0;
    const value = Math.min(10, Math.max(-10, Math.round(toValue(feelingBase[def.id], fallback))));
    const band = feelingBand(value);
    const index = bandIndexFrom('feeling', band);
    feelings[def.id] = {
      value,
      band,
      bandIndex: index,
      high: index >= config.feelingHighBand,
      low: index <= config.feelingLowBand,
    };
    labels[def.id] = band;
  }
  const loveHigh = feelings.love ? feelings.love.high : false;
  const curiosityHigh = feelings.curiosity ? feelings.curiosity.high : false;

  // ── 映射表（优先级：愤怒 > 恐惧 > 悲伤 > 快乐 > 亲近/好奇 > 平静）──────────────
  let mood = 'calm';
  let expression = '';
  let action = '';
  let talkBias = 'normal';
  let approach = 'normal';
  let reactions = {};
  if (angerHigh) {
    mood = 'angry';
    expression = 'rage';
    action = 'angry';
    talkBias = 'less';
    approach = 'keep';
    reactions = { pat: 'angry', poke: 'angry', tickle: 'angry', tail: 'angry', hold: 'angry' };
  } else if (fearHigh) {
    mood = 'fearful';
    expression = fearTop ? 'faint' : 'sweat';
    action = 'scared';
    talkBias = 'less';
    approach = 'keep';
    reactions = { pat: 'startle', poke: 'startle', tickle: 'startle', tail: 'startle', hold: 'startle' };
  } else if (sadnessHigh) {
    mood = 'sad';
    expression = sadnessTop ? 'cry' : 'aggrieved';
    talkBias = 'normal';
    approach = 'normal';
  } else if (happinessHigh) {
    mood = 'happy';
    expression = 'laugh';
    action = 'happy';
    talkBias = 'more';
    approach = 'closer';
    reactions = { pat: 'happy', poke: 'happy', tickle: 'happy', tail: 'happy' };
  } else if (loveHigh && curiosityHigh) {
    mood = 'affectionate';
    expression = 'star';
    action = 'shy';
    talkBias = 'more';
    approach = 'closer';
    reactions = { pat: 'shy', poke: 'shy', hold: 'shy' };
  } else if (loveHigh) {
    mood = 'affectionate';
    expression = 'blush';
    action = 'shy';
    talkBias = 'more';
    approach = 'closer';
    reactions = { pat: 'shy', poke: 'shy', hold: 'shy' };
  } else if (curiosityHigh) {
    mood = 'curious';
    expression = 'question';
    talkBias = 'more';
    approach = 'closer';
  }

  // 「约定临近」：只看进行中规划的 dueAt/alarmAt（不读出正文，不新存）。
  let planDueSoon = false;
  for (const layer of ['short', 'medium', 'long']) {
    const list = Array.isArray(asObject(state.plans)[layer]) ? state.plans[layer] : [];
    for (const plan of list) {
      if (!plan || typeof plan !== 'object') continue;
      if (plan.status !== 'open' && plan.status !== 'doing') continue;
      for (const field of ['dueAt', 'alarmAt']) {
        const at = Date.parse(String(plan[field] || ''));
        if (Number.isFinite(at) && at >= now && at - now <= Number(config.planSoonMs)) planDueSoon = true;
      }
    }
  }

  const flags = { happinessHigh, angerHigh, sadnessHigh, fearHigh, loveHigh, curiosityHigh, lowMood: sadnessHigh || fearHigh };
  const signature = [
    'v1', mood, expression || '-', talkBias, approach,
    happinessHigh ? 'H' : '-', angerHigh ? 'A' : '-', sadnessHigh ? 'S' : '-', fearHigh ? 'F' : '-',
    loveHigh ? 'L' : '-', curiosityHigh ? 'C' : '-', planDueSoon ? 'P' : '-',
  ].join('|');

  return {
    available: true,
    source: 'inner-state',
    code: '',
    characterId: shortText(asObject(src.character).id, 64),
    characterName: shortText(asObject(src.character).name, 64),
    updatedAt: shortText(state.updatedAt, 40),
    mood,
    expression,
    action,
    talkBias,
    approach,
    reactions,
    emotions,
    feelings,
    labels,
    flags,
    planDueSoon,
    signature,
  };
}

/**
 * 「按心情表现」关掉时只清掉行为提示（表情/动作/反应/开口倾向），仍保留只读心情标签给页面。
 * 不改任何数值。
 */
export function withoutInnerBehavior(derived) {
  const src = derived && typeof derived === 'object' ? derived : null;
  if (!src || src.available !== true) return neutralInner(src?.code || 'PET_INNER_EMPTY', src);
  return {
    ...src,
    expression: '',
    action: '',
    talkBias: 'normal',
    approach: 'normal',
    reactions: {},
    signature: `${src.signature}|nobehavior`,
  };
}

function cleanReactions(raw) {
  const out = {};
  const src = asObject(raw);
  for (const key of Object.keys(src)) {
    if (!REACTION_KEYS.has(key)) continue;
    const target = shortText(src[key], 16);
    if (!REACTION_TARGETS.has(target) || target === key) continue;
    out[key] = target;
  }
  return out;
}

function cleanLabels(raw) {
  const out = {};
  const src = asObject(raw);
  for (const key of STATE_LABEL_KEYS) {
    const label = shortText(src[key], 8);
    if (BAND_LABELS.has(label)) out[key] = label;
  }
  return out;
}

/**
 * 下发给桌宠/页面的紧凑只读摘要（computePetState/publicPetState/pet-api/pet-app 共用）。
 * 接受 deriveInnerMood 的结果或已紧凑摘要；未知/坏字段一律回落，不抛。
 */
export function innerForPetState(raw) {
  const src = asObject(raw);
  const available = src.available === true;
  const mood = INNER_MOODS.includes(String(src.mood)) ? String(src.mood) : 'calm';
  const expressionText = shortText(src.expression, 24).toLowerCase();
  const expression = EXPRESSION_IDS.has(expressionText) ? expressionText : '';
  const talkBias = INNER_TALK_BIASES.includes(String(src.talkBias)) ? String(src.talkBias) : 'normal';
  const approach = INNER_APPROACHES.includes(String(src.approach)) ? String(src.approach) : 'normal';
  return {
    available,
    source: 'inner-state',
    characterId: shortText(src.characterId, 64),
    mood: available ? mood : 'calm',
    expression: available ? expression : '',
    talkBias: available ? talkBias : 'normal',
    approach: available ? approach : 'normal',
    reactions: available ? cleanReactions(src.reactions) : {},
    labels: available ? cleanLabels(src.labels) : {},
    planDueSoon: available && src.planDueSoon === true,
    signature: shortText(src.signature, 200) || (available ? 'v1|unknown' : 'unavailable'),
    // P72 动态时长（只读）：既有 4 情绪 + 8 情感的数值副本（无情绪/情感维度新增、无标签/文本）；未接 inner → null（播放器按默认 300/0）。
    tempo: available ? tempoNumbers(src) : null,
  };
}

/** 只读拷贝既有 inner 数值（derived 的 emotions[id].value / feelings[id].value，或已紧凑的 tempo 形状）；坏值回默认 300/0。 */
function tempoNumbers(src) {
  const emoRoot = asObject(src && src.emotions);
  const feelRoot = asObject(src && src.feelings);
  const compact = asObject(src && src.tempo);
  const compactEmo = asObject(compact.emotions);
  const compactFeel = asObject(compact.feelings);
  const pick = (id, fallback, min, max, roots) => {
    for (const root of roots) {
      const raw = root && root[id];
      const value = raw && typeof raw === 'object' ? raw.value : raw;
      if (typeof value === 'number' && Number.isFinite(value)) return Math.min(max, Math.max(min, Math.round(value)));
    }
    return fallback;
  };
  const emotions = {};
  for (const id of ['happiness', 'anger', 'sadness', 'fear']) emotions[id] = pick(id, 300, 0, 1000, [emoRoot, compactEmo]);
  const feelings = {};
  for (const id of ['justice', 'guilt', 'shame', 'patriotism', 'empathy', 'honesty', 'love', 'curiosity']) feelings[id] = pick(id, 0, -10, 10, [feelRoot, compactFeel]);
  return { emotions, feelings };
}

export default {
  INNER_MOOD_DEFAULTS,
  INNER_MOODS,
  INNER_TALK_BIASES,
  INNER_APPROACHES,
  PET_REACTION_NAMES,
  INNER_MOOD_LABELS,
  deriveInnerMood,
  innerForPetState,
  withoutInnerBehavior,
  neutralInner,
};
