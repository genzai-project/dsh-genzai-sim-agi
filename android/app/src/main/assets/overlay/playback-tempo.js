// GENERATED FILE — do not edit. Source: plugins/dsh-genzai-sim-agi/pet-app/src/playback-tempo.source.mjs; build: node plugins/dsh-genzai-sim-agi/scripts/build-playback-tempo.mjs
// P72-S6 R17 → P72-S2 后续：动态时长（tempo）纯逻辑 —— 单一手写真源（ESM）。
// 生成物（不要手改）：pet-app/src/playback-tempo.js（电脑 CJS，require()）与 mobile/playback-tempo.js（手机 ESM，import）。
// 构建/校验：node plugins/dsh-genzai-sim-agi/scripts/build-playback-tempo.mjs [--check]
//
// 口径（见 _work/P72/s6/DURATION-DESIGN.md）：只读「既有 inner-state 的只读快照」+ 调用方给的 seed/key + 素材实测时长；
// 输出播放参数（playbackRate / 完整播完的 wallMs / 姿势循环次数 / holdMs）。本模块零 I/O、零运行时依赖、
// 不修改入参、不使用非确定性随机源；不新增情绪/情感维度，也不写任何状态。
//  - 素材完整播完：wallMs = clipMs / playbackRate（只改速率，不 seek、不截断）。
//  - 过渡边只改 playbackRate；到站必须由 video `ended`（或等价整段解码结束）确认，调度器不得早于 wallMs 到站。
//  - 姿势：static 用基础停留×dwellMult（50ms 网格）；cycle 用 loops 1–4 + loopRate + 覆盖整圈的 holdMs。
//  - 减少动效：rate=1、零 jitter、cycle 只播 1 圈、static 用基础停留。
//  - 既有 4 情绪：happiness / anger / sadness / fear；既有 8 情感：justice / guilt / shame / patriotism / empathy / honesty / love / curiosity。
export const EMOTION_IDS = Object.freeze(['happiness', 'anger', 'sadness', 'fear']);
export const FEELING_IDS = Object.freeze(['justice', 'guilt', 'shame', 'patriotism', 'empathy', 'honesty', 'love', 'curiosity']);
const EMOTION_DEFAULT = 300, EMOTION_MIN = 0, EMOTION_MAX = 1000, FEELING_MIN = -10, FEELING_MAX = 10;

export const LIMITS = Object.freeze({
  edgeRate: Object.freeze({ min: 0.92, max: 1.18 }),
  loopRate: Object.freeze({ min: 0.94, max: 1.10 }),
  dwellMult: Object.freeze({ min: 0.65, max: 1.55 }),
  maxLoops: 4,
  jitterRate: 0.012,     // ±0.012 playbackRate
  jitterDwell: 0.05,     // ±5% dwell / loop count
  holdStepMs: 50,
  minHoldMs: 400,
});

// 情绪项 = value/1000 - 0.3（相对默认 300 的偏离，范围 -0.3..+0.7）；情感项 = value/10（-1..+1）。
export const RATE_EDGE = Object.freeze({ happiness: 0.30, anger: 0.20, sadness: -0.25, fear: 0.35, justice: 0.012, guilt: -0.02, shame: -0.02, patriotism: 0.01, empathy: 0.01, honesty: 0.008, love: 0.03, curiosity: 0.06 });
export const RATE_LOOP = Object.freeze({ happiness: 0.12, anger: 0.07, sadness: -0.12, fear: 0.06, justice: 0.004, guilt: -0.004, shame: -0.006, patriotism: 0.004, empathy: 0.01, honesty: 0.003, love: 0.03, curiosity: 0.05 });
export const DWELL = Object.freeze({ happiness: 0.30, anger: -0.15, sadness: 0.15, fear: -0.35, justice: 0.02, guilt: 0.05, shame: 0.07, patriotism: 0.01, empathy: 0.06, honesty: 0.015, love: 0.10, curiosity: -0.25 });
export const BASE_DWELL_MS = Object.freeze({ idle: 3200, sit: 4200, sleep: 5200, wave: 2400 });
export const DEFAULT_BASE_DWELL_MS = 3000;
export const CYCLE_POSES = Object.freeze(new Set(['wave', 'play', 'eat', 'pat', 'walk', 'stretch', 'work']));

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function round3(v) { return Math.round(v * 1000) / 1000; }
function roundTo(v, step) { return Math.round(v / step) * step; }
function ceilTo(v, step) { return Math.ceil(v / step) * step; }

function readVal(container, id, fallback) {
  if (!container || typeof container !== 'object') return fallback;
  const v = container[id];
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object' && typeof v.value === 'number' && Number.isFinite(v.value)) return v.value;
  return fallback;
}

/** 只读解析 inner-state 快照（emotions.base[id].value / feelings.base[id]）或扁平地图；坏值/缺省回默认。 */
export function readMood(snapshot) {
  const emoRoot = snapshot && snapshot.emotions && (snapshot.emotions.base || snapshot.emotions);
  const feelRoot = snapshot && snapshot.feelings && (snapshot.feelings.base || snapshot.feelings);
  const out = { emotions: {}, feelings: {} };
  for (const id of EMOTION_IDS) out.emotions[id] = clamp(readVal(emoRoot, id, EMOTION_DEFAULT), EMOTION_MIN, EMOTION_MAX);
  for (const id of FEELING_IDS) out.feelings[id] = clamp(readVal(feelRoot, id, 0), FEELING_MIN, FEELING_MAX);
  return out;
}

/** 某个情绪/情感平面快照是否带可读数值（用于诊断「有没有接上 inner」；不影响默认回退）。 */
export function moodAvailable(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const emoRoot = snapshot.emotions && (snapshot.emotions.base || snapshot.emotions);
  const feelRoot = snapshot.feelings && (snapshot.feelings.base || snapshot.feelings);
  const any = (root) => Boolean(root && typeof root === 'object' && Object.keys(root).some((key) => {
    const v = root[key];
    return (typeof v === 'number' && Number.isFinite(v)) || (v && typeof v === 'object' && typeof v.value === 'number' && Number.isFinite(v.value));
  }));
  return any(emoRoot) || any(feelRoot);
}

function dot(c, mood) {
  let s = 0;
  for (const id of EMOTION_IDS) s += (c[id] || 0) * (mood.emotions[id] / 1000 - 0.3);
  for (const id of FEELING_IDS) s += (c[id] || 0) * (mood.feelings[id] / 10);
  return s;
}

/** FNV-1a 字符串哈希 → uint32。 */
export function hashStr(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < String(str).length; i += 1) { h ^= String(str).charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
/** mulberry32：确定性，返回 [0,1)。 */
function rngNext(state) { let t = (state.s = (state.s + 0x6D2B79F5) >>> 0); t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
/** 由 (seed, kind, id, visit) 派生两项 [-1,1] jitter：同 key 同值，不同 kind 流独立。不写盘、不用随机源。 */
export function jitterFor(seed, kind, id, visit) {
  const st = { s: hashStr(`${String(seed)}|${kind}|${String(id)}|${Number(visit) || 0}`) };
  return { rate: rngNext(st) * 2 - 1, dwell: rngNext(st) * 2 - 1 };
}

function edgeRateFor(mood, jitterRate) {
  const raw = 1 + dot(RATE_EDGE, mood) + jitterRate * LIMITS.jitterRate;
  return round3(clamp(raw, LIMITS.edgeRate.min, LIMITS.edgeRate.max));
}
function loopRateFor(mood, jitterRate) {
  const raw = 1 + dot(RATE_LOOP, mood) + jitterRate * LIMITS.jitterRate;
  return round3(clamp(raw, LIMITS.loopRate.min, LIMITS.loopRate.max));
}
function dwellMultFor(mood, jitterDwell) {
  const raw = 1 + dot(DWELL, mood) + jitterDwell * LIMITS.jitterDwell;
  return clamp(raw, LIMITS.dwellMult.min, LIMITS.dwellMult.max);
}

/**
 * 过渡边播放计划：素材必须完整播完（不 seek / 播中不改 rate / 不用 holdMs 提前停）。
 * wallMs 是预计播完墙钟时长（= round(clipMs / playbackRate)）；完成信号必须是 video 'ended'（或等价整段解码结束）。
 */
export function planEdge({ clipMs, edgeId, seed = 'default', visit = 0, mood = null, reducedMotion = false } = {}) {
  if (!(clipMs > 0)) throw new TypeError('planEdge: clipMs 必须是正数（素材实测时长）');
  const m = readMood(mood);
  const j = reducedMotion ? { rate: 0, dwell: 0 } : jitterFor(seed, 'edge', edgeId || 'edge', visit);
  const rate = reducedMotion ? 1 : edgeRateFor(m, j.rate);
  return {
    kind: 'edge', id: String(edgeId || 'edge'), clipMs: Math.round(clipMs), playbackRate: rate,
    wallMs: Math.round(clipMs / rate), mustPlayEntireClip: true, completesOn: 'video-ended',
    jitter: { rate: reducedMotion ? 0 : round3(j.rate) }, reducedMotion: !!reducedMotion,
  };
}

/**
 * 姿势停留/循环计划：
 *  - static 姿势：loops=0、rate=1，holdMs = 基础停留 × dwellMult（50ms 网格，最小 400）。
 *  - cycle 姿势：loops = clamp(round(baseLoops × dwellMult), 1, maxLoops)，loopRate 0.94–1.10，
 *    holdMs = ceil50(loops × cycleMs / loopRate)（覆盖全部整圈）；调用方应同时写 loops 与 holdMs。
 *  - reducedMotion：rate=1、零 jitter、cycle 只播 1 圈；static 用基础停留。
 */
export function planPose({ poseId, cycleMs = 0, kind = null, baseDwellMs = null, baseLoops = 2, maxLoops = LIMITS.maxLoops, seed = 'default', visit = 0, mood = null, reducedMotion = false, minDwellMs = 0 } = {}) {
  const id = String(poseId || 'pose');
  const isCycle = kind ? kind === 'cycle' : CYCLE_POSES.has(id);
  if (isCycle && !(cycleMs > 0)) throw new TypeError(`planPose: cycle 姿势 ${id} 需要正数 cycleMs`);
  const m = readMood(mood);
  const j = reducedMotion ? { rate: 0, dwell: 0 } : jitterFor(seed, 'pose', id, visit);
  const dwellMult = reducedMotion ? 1 : dwellMultFor(m, j.dwell);
  const loopRate = isCycle ? (reducedMotion ? 1 : loopRateFor(m, j.rate)) : 1;
  const step = LIMITS.holdStepMs;
  let loops, holdMs;
  if (isCycle) {
    const cap = Math.max(1, Math.min(LIMITS.maxLoops, Math.floor(maxLoops)));
    loops = reducedMotion ? 1 : Math.round(clamp(baseLoops * dwellMult, 1, cap));
    holdMs = Math.max(LIMITS.minHoldMs, ceilTo(loops * cycleMs / loopRate, step));
  } else {
    loops = 0;
    const base = baseDwellMs !== null && Number.isFinite(Number(baseDwellMs)) ? Number(baseDwellMs) : (BASE_DWELL_MS[id] || DEFAULT_BASE_DWELL_MS);
    holdMs = Math.max(LIMITS.minHoldMs, roundTo(base * dwellMult, step));
  }
  holdMs = Math.max(holdMs, Math.ceil(Number(minDwellMs) || 0));
  return {
    kind: 'pose', id, isCycle, playbackRate: loopRate, loops, holdMs, dwellMult: round3(dwellMult),
    jitter: { dwell: reducedMotion ? 0 : round3(j.dwell), rate: reducedMotion ? 0 : round3(j.rate) }, reducedMotion: !!reducedMotion,
    coversAllLoops: isCycle, mustPlayEntireLoops: isCycle,
  };
}

export const _internals = Object.freeze({ hashStr, dot, edgeRateFor, loopRateFor, dwellMultFor });
const api = {
  EMOTION_IDS, FEELING_IDS, LIMITS, RATE_EDGE, RATE_LOOP, DWELL, BASE_DWELL_MS, DEFAULT_BASE_DWELL_MS, CYCLE_POSES,
  readMood, moodAvailable, jitterFor, hashStr, planEdge, planPose,
  _internals,
};
export default api;
