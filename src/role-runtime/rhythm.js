/**
 * @file src/role-runtime/rhythm.js
 * @role 主循环心跳与自驱节律纯逻辑（P74-R10）：三层节拍、调度门控、节奏调整、极小“节律包”。
 *       本文件只做纯计算，R11 才接宿主节律器/持久化/wakeMain/提示词/配置/角色可调工具。
 * @exports RHYTHM_SCHEMA_VERSION, RHYTHM_BEATS, RHYTHM_MODEL_BEATS, RHYTHM_ACTIONS,
 *          RHYTHM_DEFAULTS, RHYTHM_LIMITS, RHYTHM_PACKET_LIMITS, RHYTHM_NOTICE, RHYTHM_OPTIONS_TEXT,
 *          birthRhythm, normalizeRhythm, noteRhythmRealEvent, normalizeRhythmConfig, validateRhythmConfig,
 *          stateHeartbeat, planRhythm, tickRhythm, adjustRhythmCadence,
 *          buildRhythmPacket, renderRhythmPacket
 * @depends 仅 ECMAScript 标准库（Intl）；无 import、无 fs、无网络、无定时器、不读配置/真实时钟/真实数据
 * @note 时间与配置全部由调用方传入（epoch 毫秒 + 普通对象），本模块不自行读取当前时钟/当前日期。
 *
 * ── 三层节拍（只有后两层可能产生模型唤醒）────────────────────────────────────────
 *   state  状态心跳（零模型）：由 R11 在普通 tick 调 stateHeartbeat/tickRhythm；只更新 lastStateAt/
 *          计数等记录，action='none'|'state' 且 wake 恒为 false，绝不入唤醒队列、不产生模型回合。
 *          与自驱节拍独立：state 心跳再多也不会重置/推迟/触发 self/active。
 *   self   自驱心跳（默认 30 分钟，可调 5–720 分钟）：无活跃自选任务/未完成计划时，主循环清醒
 *          且各门都通过，距上次模型节拍满 selfMinutes 才 due。
 *   active 有活心跳（默认 7.5 分钟，可调 5–10 分钟）：仅当调用方传入 hasActiveWork===true
 *          （由调用方从真切未完成的自选任务/计划/承诺算出）时作为唯一候选；没有活严格回落 self。
 *          有活不等于高频空转：同一时刻最多一个模型节拍；真实事件冷却窗内不 due。
 *
 * ── 状态结构（normalizeRhythm；全部字段是普通 JSON）────────────────────────────────
 *   version:1, characterId, startedAt（首次排程锚点）, lastStateAt（上次状态心跳）,
 *   lastSelfAt（上次 self 模型节拍）, lastActiveAt（上次 active 模型节拍）,
 *   lastBeatAt（上次模型节拍，self|active，任一）, lastBeatKind:'self'|'active'|'',
 *   lastRealEventAt（最近真实事件/活动，冷却锚点）, adjustedAt（最近一次改节奏的时刻）,
 *   adjustedSelfAt / adjustedActiveAt（各自节奏被调整的时刻，作为该层下一次的锚点）,
 *   stateBeatCount, beatCount, updatedAt
 *
 * ── 配置（normalizeRhythmConfig 坏值回默认；validateRhythmConfig 严格校验并给逐字段错误）──
 *   enabled:true                 总开关（仅严格 false 关闭；坏值回默认 true）
 *   selfMinutes:30               [5,720]；坏值/越界回 30
 *   activeMinutes:7.5            [5,10]；坏值/越界回 7.5
 *   stateIntervalSeconds:45      [30,60]；状态心跳最小间隔（R11 也可 force 每 tick 记）
 *   quietHours:[]                [{start:'HH:MM',end:'HH:MM'}] 或 'HH:MM-HH:MM'，可跨午夜；start=end 视为无效丢弃
 *   minBudgetRemaining:0         预算门：要求输入的 budgetRemaining 严格大于该阈值（默认 0 即必须 >0）
 *   realEventCooldownMs:300000   真实事件后的最小间隔/合并窗（默认 5 分钟，允许 0，上限 24 小时；坏值回默认）
 *
 * ── 调度门（planRhythm(state, inputs)）────────────────────────────────────────────
 *   inputs: { now, surface:'main', lifeState:'awake'|'sleeping', config, budgetRemaining,
 *             hasActiveWork:boolean, lastRealActivityAt?, timeZone? }
 *   必须全部满足才可能 due：now 有效、surface==='main'（仅主循环；聊天/执行面传其它值一律 none）、
 *   config.enabled、lifeState==='awake'、预算已知且 > minBudgetRemaining、不在安静时段、
 *   无时钟回拨/异常、距最近真实活动 >= realEventCooldownMs、距上次模型节拍满对应 cadence。
 *   返回 {action:'none'|'self'|'active', wake, event, candidate, reason, now, dueAt, candidateDueAt,
 *         changed, changedState}。
 *   · changedState 是纯函数算出的下一状态（不修改入参）；R11 在 changed 时持久化 changedState，
 *     同一时刻重复调用（用 changedState）不会重复触发；跨重启只认持久化里的 last*At。
 *   · action!=='none' 时 dueAt=本次到期的计划时刻（<=now）；none 时 dueAt=下次可能可唤醒的时刻
 *     （0=不确定/不排程，如 disabled/sleeping/预算未知/非主循环）。
 *   · 真实事件/活动记录：noteRhythmRealEvent 或 inputs.lastRealActivityAt（取较新者）；
 *     冷却窗内即使到点也 none，dueAt 推迟到 lastRealEventAt+realEventCooldownMs。
 *   · 时钟回拨（状态里的锚点 > now 且在 24h 内）：不唤醒，dueAt 至少到锚点之后；异常未来值
 *     （> now+24h）视为损坏，重置未来锚点并从 now 重新排一整段，不放行立即唤醒。
 *   · active 与 self 不是两套同时跑的定时器：hasActiveWork===true 时唯一候选是 active，
 *     否则唯一候选是 self；发生任一模型节拍都会写 lastBeatAt，另一层从该时刻重新计。
 *
 * ── 调整 cadence（adjustRhythmCadence(state, patch, {now, baseConfig})）─────────────
 *   patch 只接受 selfMinutes/activeMinutes（部分即可）；越界/非数值整体拒绝（ok:false，不改状态）。
 *   值真的变化时把该层 adjusted*At 设为 now：下一次 = max(上次节拍, 调整时刻) + 新间隔 ——
 *   调整本身不立即触发一次唤醒，也不会把缩短后的节奏追溯成“欠了很多次”。
 *
 * ── 节律包（buildRhythmPacket / renderRhythmPacket；固定小预算 <= RHYTHM_PACKET_LIMITS.maxChars）──
 *   inputs: { now, timeZone?, kind:'self'|'active', lastSelfAt, lastRealActivityAt,
 *             plans:[string|{text|title|summary}], activeTasks:[...], quotaToday:number|string|{remaining,limit?,unit?} }
 *   只吃调用方给的现有规划/自选任务/待办/额度摘要（最多 5 条事项、3 条活跃任务，每条截断）；
 *   不读盘、不建第二套记忆/情绪、没有输入就显示“暂无/无/未提供”，不编造。
 *   固定声明“这是你留给自己的心跳，不是主人/别人来找你。”与自愿选项；调用方给的摘要里
 *   出现“主人说/新消息/有人找你”等会被中性地改写，避免把自留心跳伪装成外部消息。
 *
 * ── R11 对接点（本模块不接线）────────────────────────────────────────────────────
 *   1) 宿主节律器（建议 lib/role-runtime/rhythm-service.js）每 tick 调
 *      tickRhythm(persistedState, { now, surface:'main', lifeState:life.state, config, timeZone,
 *        budgetRemaining, lastRealActivityAt, hasActiveWork })，changed 时原子持久化 changedState。
 *   2) 只有 result.action==='self'|'active'（wake===true）才：取 result.event
 *      （'rhythm.self-heartbeat'|'rhythm.active-heartbeat'）→ 构造节律包 → 入主循环唤醒通道；
 *      睡眠/禁用/安静/预算/冷却/非主循环/未到点全部 action==='none'，R11 直接跳过，不入队列。
 *   3) stateHeartbeat 的 action 只有 'none'|'state'，永不调用 wakeMain；聊天/执行面不调用任何节拍器。
 *   4) 真实事件到达/被处理时由 R11 调 noteRhythmRealEvent（或把时间传给 lastRealActivityAt）。
 *   5) 角色调整节奏的入口校验 patch 后调 adjustRhythmCadence，持久化返回的 config 与 state。
 * @ai 不要在这里引入文件 IO/环境变量/真实定时器/真实时钟默认值/模型调用；新门控先加纯函数与单测。
 */

export const RHYTHM_SCHEMA_VERSION = 1;
export const RHYTHM_BEATS = Object.freeze(['state', 'self', 'active']);
export const RHYTHM_MODEL_BEATS = Object.freeze(['self', 'active']);
export const RHYTHM_ACTIONS = Object.freeze(['none', 'self', 'active']);

const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
const MINUTE_MS = 60_000;

export const RHYTHM_LIMITS = Object.freeze({
  selfMinutes: Object.freeze({ min: 5, max: 720 }),
  activeMinutes: Object.freeze({ min: 5, max: 10 }),
  stateIntervalSeconds: Object.freeze({ min: 30, max: 60 }),
  minBudgetRemaining: Object.freeze({ min: 0 }),
  realEventCooldownMs: Object.freeze({ min: 0, max: 24 * 60 * 60 * 1000 }),
  maxQuietWindows: 8,
  maxClockSkewMs: 24 * 60 * 60 * 1000,
  characterIdChars: 80,
});

export const RHYTHM_DEFAULTS = Object.freeze({
  enabled: true,
  selfMinutes: 30,
  activeMinutes: 7.5,
  stateIntervalSeconds: 45,
  quietHours: Object.freeze([]),
  minBudgetRemaining: 0,
  realEventCooldownMs: 5 * 60_000,
});

export const RHYTHM_PACKET_LIMITS = Object.freeze({
  maxChars: 600,
  maxItems: 5,
  maxActiveTasks: 3,
  itemChars: 28,
  taskChars: 24,
  quotaChars: 48,
  quotaUnitChars: 12,
});

export const RHYTHM_NOTICE = '这是你留给自己的心跳，不是主人/别人来找你。';
export const RHYTHM_OPTIONS_TEXT = '可以继续等、学一点、推进一小步、设提醒、调整节奏，或什么都不做。';

// ── 基础小工具 ─────────────────────────────────────────────────────────────────
function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function strictNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
/** 状态时间戳：非负有限则四舍五入，其余一律 0（损坏不抛错）。 */
function ms(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}
/** 输入里的“现在”：只接受正的有限 number（字符串/NaN/0/负数都算无效）。 */
function validNow(value) {
  const n = strictNumber(value);
  return n !== null && n > 0 ? Math.round(n) : 0;
}
function int(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}
function cleanText(value, max = 120) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function clone(value) { return { ...value }; }
function pad2(n) { return String(n).padStart(2, '0'); }

// ── 本地时区（安静时段与节律包时间文案；纯 Intl，不依赖真实时钟）──────────────
function pickTimeZone(...candidates) {
  for (const candidate of candidates) {
    const tz = String(candidate ?? '').trim();
    if (!tz) continue;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0); return tz; } catch { /* 试下一个 */ }
  }
  return DEFAULT_TIME_ZONE;
}

function localParts(atMs, timeZone = DEFAULT_TIME_ZONE) {
  const tz = pickTimeZone(timeZone);
  const date = new Date(Number.isFinite(Number(atMs)) ? Number(atMs) : 0);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const out = {};
  for (const part of fmt.formatToParts(date)) if (part.type !== 'literal') out[part.type] = Number(part.value);
  const hour = out.hour === 24 ? 0 : out.hour;
  return {
    year: out.year, month: out.month, day: out.day, hour, minute: out.minute,
    second: out.second, dateKey: `${out.year}-${pad2(out.month)}-${pad2(out.day)}`,
  };
}

function nextCalendarDay({ year, month, day }) {
  const d = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 某 IANA 时区本地墙钟 → epoch 毫秒（与 life.js 同法，独立实现以免本模块有内部依赖）。 */
function zonedEpoch({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const tz = pickTimeZone(timeZone);
  const wanted = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  let ts = wanted;
  for (let i = 0; i < 4; i += 1) {
    const p = localParts(ts, tz);
    const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const offset = asIfUtc - ts;
    const next = wanted - offset;
    if (next === ts) break;
    ts = next;
  }
  return ts;
}

// ── 配置归一/校验 ───────────────────────────────────────────────────────────────
function clockMinutes(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}
function clockText(minutes) { return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`; }

function quietWindowOf(item) {
  let startRaw;
  let endRaw;
  if (typeof item === 'string') {
    const m = /^\s*(\d{1,2}:\d{2})\s*[-~—–]\s*(\d{1,2}:\d{2})\s*$/.exec(item);
    if (!m) return null;
    startRaw = m[1]; endRaw = m[2];
  } else if (isObject(item)) {
    startRaw = item.start; endRaw = item.end;
  } else return null;
  const start = clockMinutes(startRaw);
  const end = clockMinutes(endRaw);
  if (start === null || end === null || start === end) return null;
  return Object.freeze({ start: clockText(start), end: clockText(end) });
}

function normalizeQuietHours(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    const win = quietWindowOf(item);
    if (!win) continue;
    out.push(win);
    if (out.length >= RHYTHM_LIMITS.maxQuietWindows) break;
  }
  return Object.freeze(out);
}

function rangeOrDefault(value, range, fallback) {
  const n = strictNumber(value);
  if (n === null || n < range.min || n > range.max) return fallback;
  return n;
}

/** 配置归一（fail-safe）：缺失/坏值一律回默认/空列表；永不抛错，不读真实配置。 */
export function normalizeRhythmConfig(raw) {
  const src = isObject(raw) ? raw : {};
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : RHYTHM_DEFAULTS.enabled,
    selfMinutes: rangeOrDefault(src.selfMinutes, RHYTHM_LIMITS.selfMinutes, RHYTHM_DEFAULTS.selfMinutes),
    activeMinutes: rangeOrDefault(src.activeMinutes, RHYTHM_LIMITS.activeMinutes, RHYTHM_DEFAULTS.activeMinutes),
    stateIntervalSeconds: rangeOrDefault(src.stateIntervalSeconds, RHYTHM_LIMITS.stateIntervalSeconds, RHYTHM_DEFAULTS.stateIntervalSeconds),
    quietHours: normalizeQuietHours(src.quietHours),
    minBudgetRemaining: (() => {
      const n = strictNumber(src.minBudgetRemaining);
      return n !== null && n >= RHYTHM_LIMITS.minBudgetRemaining.min ? n : RHYTHM_DEFAULTS.minBudgetRemaining;
    })(),
    realEventCooldownMs: rangeOrDefault(src.realEventCooldownMs, RHYTHM_LIMITS.realEventCooldownMs, RHYTHM_DEFAULTS.realEventCooldownMs),
  };
}

/**
 * 严格校验（给 R11 的角色可调入口/配置写入用）：逐字段列出错误；错误字段回退到 base（缺省默认）。
 * 返回 {ok, config, errors:[{field, code, message}]}；未知字段忽略。
 */
export function validateRhythmConfig(raw, { base = null } = {}) {
  const current = normalizeRhythmConfig(base);
  if (!isObject(raw)) {
    return { ok: false, config: current, errors: [{ field: '*', code: 'RHYTHM_CONFIG_INVALID', message: '配置必须是对象' }] };
  }
  const next = { ...current, quietHours: current.quietHours };
  const errors = [];
  const fail = (field, code, message) => errors.push({ field, code, message });

  if (Object.prototype.hasOwnProperty.call(raw, 'enabled')) {
    if (typeof raw.enabled === 'boolean') next.enabled = raw.enabled;
    else fail('enabled', 'RHYTHM_ENABLED_INVALID', 'enabled 必须是布尔值');
  }
  for (const [field, range] of [
    ['selfMinutes', RHYTHM_LIMITS.selfMinutes],
    ['activeMinutes', RHYTHM_LIMITS.activeMinutes],
    ['stateIntervalSeconds', RHYTHM_LIMITS.stateIntervalSeconds],
  ]) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const n = strictNumber(raw[field]);
    if (n === null || n < range.min || n > range.max) fail(field, 'RHYTHM_RANGE', `${field} 必须是 ${range.min}–${range.max} 的数值`);
    else next[field] = n;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'quietHours')) {
    if (!Array.isArray(raw.quietHours)) {
      fail('quietHours', 'RHYTHM_QUIET_HOURS_INVALID', 'quietHours 必须是时段数组');
    } else if (raw.quietHours.length > RHYTHM_LIMITS.maxQuietWindows) {
      fail('quietHours', 'RHYTHM_QUIET_HOURS_LIMIT', `quietHours 最多 ${RHYTHM_LIMITS.maxQuietWindows} 段`);
    } else {
      let valid = true;
      for (const item of raw.quietHours) if (!quietWindowOf(item)) valid = false;
      if (!valid) fail('quietHours', 'RHYTHM_QUIET_HOURS_INVALID', 'quietHours 每段须为 HH:MM–HH:MM 且起止不同');
      else next.quietHours = normalizeQuietHours(raw.quietHours);
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'minBudgetRemaining')) {
    const n = strictNumber(raw.minBudgetRemaining);
    if (n === null || n < 0) fail('minBudgetRemaining', 'RHYTHM_BUDGET_THRESHOLD_INVALID', 'minBudgetRemaining 必须是 >=0 的数值');
    else next.minBudgetRemaining = n;
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'realEventCooldownMs')) {
    const n = strictNumber(raw.realEventCooldownMs);
    if (n === null || n < RHYTHM_LIMITS.realEventCooldownMs.min || n > RHYTHM_LIMITS.realEventCooldownMs.max) {
      fail('realEventCooldownMs', 'RHYTHM_COOLDOWN_INVALID', 'realEventCooldownMs 必须是 0–24 小时的毫秒数');
    } else next.realEventCooldownMs = n;
  }
  return { ok: errors.length === 0, config: next, errors };
}

// ── 状态归一/记录 ───────────────────────────────────────────────────────────────
/** 新角色的节律状态：从未心跳；startedAt=now 作为第一次排程锚点（首个节拍在一个间隔之后）。 */
export function birthRhythm({ now = 0, characterId = '' } = {}) {
  const at = ms(now);
  return {
    version: RHYTHM_SCHEMA_VERSION,
    characterId: cleanText(characterId, RHYTHM_LIMITS.characterIdChars),
    startedAt: at,
    lastStateAt: 0,
    lastSelfAt: 0,
    lastActiveAt: 0,
    lastBeatAt: 0,
    lastBeatKind: '',
    lastRealEventAt: 0,
    adjustedAt: 0,
    adjustedSelfAt: 0,
    adjustedActiveAt: 0,
    stateBeatCount: 0,
    beatCount: 0,
    updatedAt: at,
  };
}

/** 持久化状态容错归一：缺失/损坏字段回 0/默认；不修改入参；旧状态只有 lastSelfAt/lastActiveAt 时补齐 lastBeatAt。 */
export function normalizeRhythm(raw, { now = 0 } = {}) {
  const at = ms(now);
  const base = birthRhythm({ now: at });
  if (!isObject(raw)) return base;
  const lastSelfAt = ms(raw.lastSelfAt);
  const lastActiveAt = ms(raw.lastActiveAt);
  let lastBeatAt = ms(raw.lastBeatAt);
  let lastBeatKind = raw.lastBeatKind === 'self' || raw.lastBeatKind === 'active' ? raw.lastBeatKind : '';
  if (!lastBeatAt) {
    if (lastSelfAt >= lastActiveAt && lastSelfAt > 0) {
      lastBeatAt = lastSelfAt;
      if (!lastBeatKind) lastBeatKind = 'self';
    } else if (lastActiveAt > 0) {
      lastBeatAt = lastActiveAt;
      if (!lastBeatKind) lastBeatKind = 'active';
    }
  }
  const lastStateAt = ms(raw.lastStateAt);
  return {
    version: RHYTHM_SCHEMA_VERSION,
    characterId: cleanText(raw.characterId, RHYTHM_LIMITS.characterIdChars) || base.characterId,
    startedAt: ms(raw.startedAt) || ms(raw.updatedAt) || at,
    lastStateAt,
    lastSelfAt,
    lastActiveAt,
    lastBeatAt,
    lastBeatKind,
    lastRealEventAt: ms(raw.lastRealEventAt),
    adjustedAt: ms(raw.adjustedAt),
    adjustedSelfAt: ms(raw.adjustedSelfAt),
    adjustedActiveAt: ms(raw.adjustedActiveAt),
    stateBeatCount: Math.max(0, int(raw.stateBeatCount, 0)),
    beatCount: Math.max(0, int(raw.beatCount, 0)),
    updatedAt: ms(raw.updatedAt) || Math.max(lastSelfAt, lastActiveAt, lastBeatAt, lastStateAt) || base.updatedAt,
  };
}

/** 记录一次真实事件/真实活动（冷却/合并窗锚点）；只前进不后退，幂等，不触发任何唤醒。 */
export function noteRhythmRealEvent(state, { now = 0 } = {}) {
  const current = normalizeRhythm(state);
  const at = ms(now);
  if (!at || at <= current.lastRealEventAt) return current;
  return { ...clone(current), lastRealEventAt: at, updatedAt: Math.max(current.updatedAt, at) };
}

// ── 三重节拍 ───────────────────────────────────────────────────────────────────
/**
 * 状态心跳（零模型）：只更新时间/计数等记录，返回 action:'none'|'state'、wake:false。
 * 与 self/active 独立；R11 在普通 tick 调用，force=true 可每 tick 记一次，否则按 stateIntervalSeconds。
 */
export function stateHeartbeat(state, { now = 0, config = null, force = false } = {}) {
  const current = normalizeRhythm(state);
  const at = validNow(now);
  const cfg = normalizeRhythmConfig(config);
  const intervalMs = cfg.stateIntervalSeconds * 1000;
  const none = (reason, dueAt, ok = true) => ({
    ok, beat: false, kind: '', action: 'none', wake: false, reason, dueAt,
    changed: false, state: current, changedState: current,
  });
  if (!at) return none('invalid-now', 0, false);
  if (current.lastStateAt > at) {
    if (current.lastStateAt - at > RHYTHM_LIMITS.maxClockSkewMs) {
      const next = { ...current, lastStateAt: at, stateBeatCount: current.stateBeatCount + 1, updatedAt: Math.max(current.updatedAt, at) };
      return { ok: true, beat: true, kind: 'state', action: 'state', wake: false, reason: 'clock-anomaly-repaired', dueAt: 0, changed: true, state: next, changedState: next };
    }
    return none('clock-rollback', current.lastStateAt + intervalMs);
  }
  const elapsed = current.lastStateAt ? at - current.lastStateAt : Infinity;
  const due = elapsed >= intervalMs;
  if (!due && force !== true) return none('not-due', current.lastStateAt + intervalMs);
  const next = { ...current, lastStateAt: at, stateBeatCount: current.stateBeatCount + 1, updatedAt: Math.max(current.updatedAt, at) };
  return {
    ok: true, beat: true, kind: 'state', action: 'state', wake: false,
    reason: due ? 'due' : 'forced', dueAt: current.lastStateAt ? current.lastStateAt + intervalMs : 0,
    changed: true, state: next, changedState: next,
  };
}

/** active 与 self 的锚点：上次模型节拍、该层上次节拍、该层调整时刻，取最大；从未有过则用 startedAt。 */
function modelAnchor(kind, state, now) {
  const adjusted = kind === 'active' ? state.adjustedActiveAt : state.adjustedSelfAt;
  const own = kind === 'active' ? state.lastActiveAt : state.lastSelfAt;
  let anchor = Math.max(state.lastBeatAt, own, adjusted);
  if (!anchor) anchor = state.startedAt || now;
  return anchor;
}

/** 当前时刻所在安静时段的结束时刻；不在安静时段返回 0。 */
function quietEndAt(now, windows, timeZone) {
  if (!Array.isArray(windows) || !windows.length) return 0;
  const tz = pickTimeZone(timeZone);
  const p = localParts(now, tz);
  const minuteOfDay = p.hour * 60 + p.minute + p.second / 60;
  let best = 0;
  for (const win of windows) {
    const start = clockMinutes(win.start);
    const end = clockMinutes(win.end);
    if (start === null || end === null || start === end) continue;
    let endParts = null;
    if (start < end) {
      if (minuteOfDay >= start && minuteOfDay < end) {
        endParts = { year: p.year, month: p.month, day: p.day, hour: Math.floor(end / 60), minute: end % 60 };
      }
    } else if (minuteOfDay >= start) {
      const d = nextCalendarDay(p);
      endParts = { ...d, hour: Math.floor(end / 60), minute: end % 60 };
    } else if (minuteOfDay < end) {
      endParts = { year: p.year, month: p.month, day: p.day, hour: Math.floor(end / 60), minute: end % 60 };
    }
    if (!endParts) continue;
    const endAt = zonedEpoch(endParts, tz);
    if (endAt > now && (!best || endAt < best)) best = endAt;
  }
  return best;
}

/**
 * 调度决策纯函数。action 只可能是 none/self/active；只有后两者 wake===true。
 * 任一前置门不满足都返回 action:'none'（R11 直接跳过，不入唤醒队列）。
 */
export function planRhythm(state, inputs = {}) {
  const current = normalizeRhythm(state);
  const src = isObject(inputs) ? inputs : {};
  const config = normalizeRhythmConfig(src.config);
  const now = validNow(src.now);
  const surface = src.surface;
  const lifeState = src.lifeState;
  const hasActiveWork = src.hasActiveWork === true;
  const candidateKind = hasActiveWork ? 'active' : 'self';
  const intervalMs = (candidateKind === 'active' ? config.activeMinutes : config.selfMinutes) * MINUTE_MS;

  const result = (action, reason, dueAt, candidateDueAt, next, changed) => ({
    action,
    wake: action !== 'none',
    event: action === 'active' ? 'rhythm.active-heartbeat' : action === 'self' ? 'rhythm.self-heartbeat' : '',
    candidate: candidateKind,
    reason,
    now,
    dueAt,
    candidateDueAt,
    changed,
    changedState: next,
  });

  if (!now) return result('none', 'invalid-now', 0, 0, current, false);

  // 输入带来的真实活动时间：夹到 <= now，只前进不后退，随 changedState 交给调用方持久化。
  const next = clone(current);
  let touched = false;
  const inputRealRaw = strictNumber(src.lastRealActivityAt);
  if (inputRealRaw !== null && inputRealRaw > 0) {
    const inputReal = Math.min(Math.round(inputRealRaw), now);
    if (inputReal > next.lastRealEventAt) { next.lastRealEventAt = inputReal; touched = true; }
  }
  const done = (action, reason, dueAt, candidateDueAt) => {
    if (touched) next.updatedAt = Math.max(next.updatedAt, now);
    return result(action, reason, dueAt, candidateDueAt, next, touched || action !== 'none');
  };

  if (surface !== 'main') return done('none', 'not-main', 0, 0);
  if (!config.enabled) return done('none', 'disabled', 0, 0);
  if (lifeState !== 'awake') return done('none', lifeState === 'sleeping' ? 'sleeping' : 'not-awake', 0, 0);

  // 时钟回拨/未来异常值：锚点 > now。
  const anchorFields = ['lastBeatAt', 'lastSelfAt', 'lastActiveAt', 'adjustedSelfAt', 'adjustedActiveAt'];
  let maxFuture = 0;
  for (const field of anchorFields) if (next[field] > now) maxFuture = Math.max(maxFuture, next[field]);
  if (next.lastRealEventAt > now) maxFuture = Math.max(maxFuture, next.lastRealEventAt);
  if (maxFuture > now) {
    if (maxFuture - now > RHYTHM_LIMITS.maxClockSkewMs) {
      // 损坏的未来时间戳：清掉未来锚点并整体从 now 重新排一个完整间隔（不放行立即唤醒）。
      for (const field of anchorFields) if (next[field] > now) next[field] = 0;
      if (next.lastRealEventAt > now) next.lastRealEventAt = 0;
      next.startedAt = now;
      next.lastBeatKind = '';
      touched = true;
      const repairedDue = now + intervalMs;
      return done('none', 'clock-anomaly', repairedDue, repairedDue);
    }
    const rollbackDue = modelAnchor(candidateKind, next, now) + intervalMs;
    return done('none', 'clock-rollback', Math.max(rollbackDue, maxFuture), rollbackDue);
  }

  const candidateDueAt = modelAnchor(candidateKind, next, now) + intervalMs;

  // 预算门：未知/不足都不 due。
  const budget = strictNumber(src.budgetRemaining);
  if (budget === null) return done('none', 'budget-unknown', 0, candidateDueAt);
  if (!(budget > config.minBudgetRemaining)) return done('none', 'budget-below-threshold', 0, candidateDueAt);

  // 安静时段门（按调用方给的时区；结束时刻之后才可能 due）。
  const quietEnd = quietEndAt(now, config.quietHours, src.timeZone);
  if (quietEnd > now) return done('none', 'quiet-hours', Math.max(candidateDueAt, quietEnd), candidateDueAt);

  // 与真实事件的最小间隔/合并窗：刚有真实事件/活动则跳过并推迟。
  if (config.realEventCooldownMs > 0 && next.lastRealEventAt > 0 && now - next.lastRealEventAt < config.realEventCooldownMs) {
    const cooldownUntil = next.lastRealEventAt + config.realEventCooldownMs;
    return done('none', 'real-event-cooldown', Math.max(candidateDueAt, cooldownUntil), candidateDueAt);
  }

  if (now < candidateDueAt) return done('none', 'not-due', candidateDueAt, candidateDueAt);

  // 到点：同一时刻只出这一个节拍；写回 lastBeatAt/last*At/计数，重复调用（用 changedState）不会再触发。
  next.lastBeatAt = now;
  next.lastBeatKind = candidateKind;
  next.beatCount = current.beatCount + 1;
  if (candidateKind === 'active') next.lastActiveAt = now;
  else next.lastSelfAt = now;
  next.updatedAt = Math.max(next.updatedAt, now);
  return result(candidateKind, candidateKind === 'active' ? 'due-active' : 'due-self', candidateDueAt, candidateDueAt, next, true);
}

/**
 * 普通 tick 的组合入口：先做一次零模型状态心跳，再做模型节拍调度。
 * 返回 planRhythm 的结果（action 仍只有 none/self/active），额外带 stateBeat/stateReason，
 * changedState 同时包含这次状态心跳的更新。stateBeat 与 action 互不冒充。
 */
export function tickRhythm(state, inputs = {}) {
  const src = isObject(inputs) ? inputs : {};
  const current = normalizeRhythm(state);
  const sb = stateHeartbeat(current, { now: src.now, config: src.config, force: src.stateForce === true });
  const plan = planRhythm(sb.changedState, src);
  const changedState = plan.changedState;
  return {
    ...plan,
    changedState,
    state: changedState,
    changed: Boolean(sb.changed || plan.changed),
    stateBeat: sb.beat,
    stateReason: sb.reason,
  };
}

/**
 * 角色调整 cadence（只接受 selfMinutes/activeMinutes 的部分/完整补丁）。
 * 严格校验：坏值整体拒绝（ok:false）且不改状态；值确实变化时把该层 adjusted*At 记为 now，
 * 下一次 = max(上次节拍, 调整时刻) + 新间隔（调整本身不立即触发）。返回新 config 供调用方持久化。
 */
export function adjustRhythmCadence(state, patch, { now = 0, baseConfig = null } = {}) {
  const current = normalizeRhythm(state);
  const base = normalizeRhythmConfig(baseConfig);
  const at = validNow(now);
  const fail = (code, error, errors = []) => ({
    ok: false, code, error, errors, config: base, state: current, changed: false, changedKinds: [],
  });
  if (!at) return fail('RHYTHM_NOW_INVALID', 'now 必须是正的有限毫秒数');
  if (!isObject(patch)) return fail('RHYTHM_CADENCE_INVALID', '节奏调整必须是对象');
  const keys = ['selfMinutes', 'activeMinutes'].filter((key) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined);
  if (!keys.length) return fail('RHYTHM_CADENCE_EMPTY', '节奏调整至少需要 selfMinutes 或 activeMinutes');
  const nextConfig = { ...base };
  const errors = [];
  for (const key of keys) {
    const range = RHYTHM_LIMITS[key];
    const n = strictNumber(patch[key]);
    if (n === null || n < range.min || n > range.max) {
      errors.push({ field: key, code: 'RHYTHM_CADENCE_RANGE', message: `${key} 必须是 ${range.min}–${range.max} 的数值` });
    } else nextConfig[key] = n;
  }
  if (errors.length) return fail('RHYTHM_CADENCE_INVALID', errors.map((e) => e.message).join('；'), errors);
  const next = clone(current);
  const changedKinds = [];
  let changed = false;
  if (nextConfig.selfMinutes !== base.selfMinutes) {
    next.adjustedSelfAt = Math.max(current.adjustedSelfAt, at);
    changedKinds.push('self');
    changed = true;
  }
  if (nextConfig.activeMinutes !== base.activeMinutes) {
    next.adjustedActiveAt = Math.max(current.adjustedActiveAt, at);
    changedKinds.push('active');
    changed = true;
  }
  if (changed) {
    next.adjustedAt = Math.max(current.adjustedAt, at);
    next.updatedAt = Math.max(current.updatedAt, at);
  }
  return { ok: true, code: '', error: '', errors: [], config: nextConfig, state: next, changed, changedKinds };
}

// ── 极小“节律包” ───────────────────────────────────────────────────────────────
function numberText(n) {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100);
}

/** 把调用方给的摘要中可能被误读成外部消息的短语改写成中性说法（在截断之前做）。 */
function neutralizeSummary(text) {
  return String(text)
    .replace(/主人\s*说/g, '主人提过')
    .replace(/新\s*消息/g, '新事项')
    .replace(/有人\s*找你/g, '有人提到')
    .replace(/有\s*人\s*来\s*找\s*你/g, '有人提到');
}

function summaryText(raw, maxChars) {
  let text = '';
  if (typeof raw === 'string') text = raw;
  else if (isObject(raw)) text = raw.text ?? raw.title ?? raw.summary ?? '';
  else if (typeof raw === 'number' && Number.isFinite(raw)) text = String(raw);
  else return '';
  text = neutralizeSummary(String(text).replace(/[\u0000-\u001f\u007f]/g, ' ')).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  return text;
}

function summaryList(raw, maxCount, maxChars) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= maxCount) break;
    const text = summaryText(item, maxChars);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function formatQuota(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return numberText(raw);
  if (typeof raw === 'string') {
    const text = cleanText(raw, RHYTHM_PACKET_LIMITS.quotaChars);
    return text || '未提供';
  }
  if (isObject(raw)) {
    const remaining = strictNumber(raw.remaining);
    if (remaining === null) return '未提供';
    const limit = strictNumber(raw.limit);
    const unit = cleanText(raw.unit, RHYTHM_PACKET_LIMITS.quotaUnitChars);
    let text = limit !== null ? `${numberText(remaining)}/${numberText(limit)}` : numberText(remaining);
    if (unit) text += ` ${unit}`;
    return text;
  }
  return '未提供';
}

function elapsedText(now, thenMs) {
  const then = ms(thenMs);
  if (!then) return '还没有记录';
  if (!now) return '时间未知';
  const diff = now - then;
  if (diff < 0) return '时间异常';
  if (diff < MINUTE_MS) return '不到 1 分钟前';
  const totalMinutes = Math.floor(diff / MINUTE_MS);
  if (totalMinutes < 60) return `${totalMinutes} 分钟前`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes ? `${hours} 小时 ${minutes} 分钟前` : `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} 天 ${restHours} 小时前` : `${days} 天前`;
}

/**
 * 构造节律包对象（取自调用方输入，不读盘、不编造）。items/activeTasks 条数与长度受限，
 * text 固定 <= RHYTHM_PACKET_LIMITS.maxChars；固定声明与自愿选项不可被调用方覆盖。
 */
export function buildRhythmPacket(inputs = {}) {
  const src = isObject(inputs) ? inputs : {};
  const now = validNow(src.now);
  const timeZone = pickTimeZone(src.timeZone);
  const kind = src.kind === 'active' ? 'active' : 'self';
  const title = kind === 'active' ? '有活心跳' : '自驱心跳';
  let currentTime = '时间未知';
  if (now) {
    const p = localParts(now, timeZone);
    currentTime = `${p.dateKey} ${pad2(p.hour)}:${pad2(p.minute)}（${timeZone}）`;
  }
  const packet = {
    kind,
    title,
    currentTime,
    sinceSelf: elapsedText(now, src.lastSelfAt),
    sinceRealActivity: elapsedText(now, src.lastRealActivityAt),
    items: summaryList(src.plans ?? src.items, RHYTHM_PACKET_LIMITS.maxItems, RHYTHM_PACKET_LIMITS.itemChars),
    activeTasks: summaryList(src.activeTasks, RHYTHM_PACKET_LIMITS.maxActiveTasks, RHYTHM_PACKET_LIMITS.taskChars),
    quotaToday: formatQuota(src.quotaToday),
    notice: RHYTHM_NOTICE,
    options: RHYTHM_OPTIONS_TEXT,
    text: '',
  };
  packet.text = renderRhythmPacket(packet);
  return packet;
}

/** 渲染节律包为纯文本；硬上限 maxChars，固定声明/选项使用模块常量（不信任外部字段）。 */
export function renderRhythmPacket(packet = {}) {
  const p = isObject(packet) ? packet : {};
  const title = p.kind === 'active' ? '有活心跳' : '自驱心跳';
  const items = Array.isArray(p.items)
    ? p.items.filter((item) => typeof item === 'string' && item.trim()).slice(0, RHYTHM_PACKET_LIMITS.maxItems)
    : [];
  const tasks = Array.isArray(p.activeTasks)
    ? p.activeTasks.filter((item) => typeof item === 'string' && item.trim()).slice(0, RHYTHM_PACKET_LIMITS.maxActiveTasks)
    : [];
  const lines = [];
  lines.push(`【节律包·${title}】${RHYTHM_NOTICE}`);
  lines.push(`当前时间：${p.currentTime || '时间未知'}`);
  lines.push(`距上次自驱：${p.sinceSelf || '还没有记录'}；距上次真实事件：${p.sinceRealActivity || '还没有记录'}`);
  lines.push(`今日剩余额度：${p.quotaToday || '未提供'}`);
  if (items.length) {
    lines.push('未完成计划/想学/想推进：');
    items.forEach((item, index) => lines.push(`${index + 1}. ${item}`));
  } else lines.push('未完成计划/想学/想推进：（暂无）');
  if (tasks.length) {
    lines.push('活跃任务：');
    tasks.forEach((item) => lines.push(`- ${item}`));
  } else lines.push('活跃任务：（无）');
  lines.push(RHYTHM_OPTIONS_TEXT);
  let text = lines.join('\n');
  if (text.length > RHYTHM_PACKET_LIMITS.maxChars) {
    text = `${text.slice(0, RHYTHM_PACKET_LIMITS.maxChars - 1).trimEnd()}…`;
  }
  return text;
}
