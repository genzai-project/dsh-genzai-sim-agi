/**
 * P72-S2 后续 · 旧动作名 → 动作图意图（纯映射，零依赖、不 require Electron）
 *
 * 背景：主页/主循环/手机/触摸仍用旧动作名（walk/run/sleep/work/wave/pat/eat-rice/basin-lift/click/happy/done/poke/
 * tickle/tail/hold/shy/dizzy/scared…）。动作图可用时这些名字必须走动作图 flash 视频层，而不是旧 Live2D / 旧 flash 帧；
 * 只有动作图 disabled/dead、或明确由旧路径负责的 pro-only 飞行（fly/fly-hover）才回旧通道。
 *
 * 候选写法：`pose:<id>` 或 `route:<id>`，按顺序挑第一个「图里存在且 flash 能力支持」的；pose 优先（短 seconds 请求也
 * 不用等整条长路线），pose 缺失时才用路线。没有精确对应 → 安全 pose:idle；未知名字也回 pose:idle（图活着就不落旧渲染器）。
 * 「动作完回 idle」的计时不由本模块负责（main 的 motionScheduleActEnd 按 seconds + 到站情况处理）。
 */
'use strict';

/** 明确由旧路径负责的动作（pro-only 飞行等）；动作图可用时也不映射。 */
const LEGACY_ONLY_MOTIONS = Object.freeze(['fly', 'fly-hover']);
const SAFE_IDLE_INTENT = 'pose:idle';

/** 旧动作名 → 有序候选（全部是动作图里确实存在的姿势/路线 id；缺失的候选由 supports 过滤）。 */
const LEGACY_MOTION_INTENTS = Object.freeze({
  idle: ['pose:idle'],
  // 基础动作
  walk: ['pose:walk'],
  run: ['pose:walk'],
  work: ['pose:work'],
  sleep: ['pose:sleep'],
  sit: ['pose:sit'],
  stretch: ['pose:stretch'],
  eat: ['pose:eat'],
  'eat-rice': ['pose:eat', 'route:meal-rice'],
  'basin-lift': ['pose:stretch', 'pose:work'],
  think: ['pose:think', 'route:think-break'],
  // 表达 / 互动
  wave: ['pose:wave', 'route:greet-wave'],
  pat: ['pose:pat', 'route:pat-thanks'],
  play: ['pose:play', 'route:play-twice'],
  happy: ['pose:play', 'route:play-twice'],
  done: ['pose:play', 'route:play-twice'],
  click: ['pose:play', 'pose:wave', 'route:play-twice', 'pose:pat'],
  poke: ['pose:shy', 'route:shy-praise', 'pose:stretch', 'pose:play'],
  tickle: ['pose:play', 'route:play-twice', 'pose:pat'],
  tail: ['pose:play', 'pose:pat'],
  hold: ['pose:pat', 'route:pat-thanks', 'pose:sit'],
  shy: ['pose:shy', 'route:shy-praise'],
  dizzy: ['pose:shy', 'pose:play', 'pose:work'],
  scared: ['pose:shy', 'pose:think', 'pose:sit'],
  startle: ['pose:shy', 'pose:work'],
  angry: ['pose:shy', 'pose:work', 'pose:think'],
  // 不直接对应身体部位/动作的旧名：走最近义或安全 idle
  drag: ['pose:idle'],
  greet: ['pose:wave', 'route:greet-wave'],
});

function normalizeName(name) {
  return String(name == null ? '' : name).trim().toLowerCase();
}

/** 是否明确由旧路径负责（pro-only 飞行）。 */
function legacyOnlyMotion(name) {
  return LEGACY_ONLY_MOTIONS.includes(normalizeName(name));
}

/** 是否登记过旧动作名映射（touch/reaction 等用它判断「该走新图还是交给旧通道」；未知名不在表里）。 */
function hasLegacyMotionIntent(name) {
  return Object.prototype.hasOwnProperty.call(LEGACY_MOTION_INTENTS, normalizeName(name));
}

function parseIntent(spec) {
  const text = String(spec || '');
  const cut = text.indexOf(':');
  if (cut <= 0) return null;
  const kind = text.slice(0, cut) === 'route' ? 'route' : (text.slice(0, cut) === 'pose' ? 'pose' : '');
  const id = text.slice(cut + 1);
  if (!kind || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) return null;
  return { kind, id, intent: `${kind}:${id}` };
}

/**
 * 选一个图里 flash 能力支持的意图。
 * @param {string} name 旧动作名（也接受图节点名；节点名通常已由 motionDirectiveTry 先行处理）
 * @param {(kind:'pose'|'route', id:string)=>boolean} supports 通常是 rt.supports(kind,id,'flash')
 * @returns {{kind:'pose'|'route', id:string, intent:string, legacyMapped:string, fallback:boolean}|null} null = 交给旧路径（fly/fly-hover）或图里连 idle 都不支持
 */
function pickLegacyMotionIntent(name, supports) {
  const key = normalizeName(name);
  if (!key || legacyOnlyMotion(key)) return null;
  const own = Object.prototype.hasOwnProperty.call(LEGACY_MOTION_INTENTS, key);
  const list = own ? LEGACY_MOTION_INTENTS[key] : [SAFE_IDLE_INTENT];
  const check = typeof supports === 'function' ? supports : () => false;
  for (const spec of list) {
    const parsed = parseIntent(spec);
    if (!parsed) continue;
    let ok = false;
    try { ok = check(parsed.kind, parsed.id) === true; } catch { ok = false; }
    if (ok) return { kind: parsed.kind, id: parsed.id, intent: parsed.intent, legacyMapped: key, fallback: !own };
  }
  // 候选都不支持（例如裁剪后的包没有该姿势）→ 安全 idle（图里支持 flash idle 时）。
  if (list[list.length - 1] !== SAFE_IDLE_INTENT) {
    let idleOk = false;
    try { idleOk = check('pose', 'idle') === true; } catch { idleOk = false; }
    if (idleOk) return { kind: 'pose', id: 'idle', intent: SAFE_IDLE_INTENT, legacyMapped: key, fallback: true };
  }
  return null;
}

module.exports = {
  LEGACY_ONLY_MOTIONS,
  LEGACY_MOTION_INTENTS,
  SAFE_IDLE_INTENT,
  legacyOnlyMotion,
  hasLegacyMotionIntent,
  pickLegacyMotionIntent,
};
