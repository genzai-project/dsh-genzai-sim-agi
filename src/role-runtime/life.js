/**
 * @file src/role-runtime/life.js
 * @role 生命状态纯底座（P74-R6）：awake|sleeping 两态、持久化结构、闹铃（多个一次性/每日）与
 *       错过补醒一次、剩余时间/提示文案/运行态快照的纯计算。
 * @exports LIFE_SCHEMA_VERSION, LIFE_FILE_REL, LIFE_STATES, LIFE_WAKE_SOURCES, ALARM_KINDS,
 *          ALARM_STATUSES, ALARM_DEFAULTS, birthLife, normalizeLife, localDateParts,
 *          zonedTimeToEpoch, nextDailyOccurrence, latestDailyOccurrenceAtOrBefore,
 *          alarmOccurrence, dueAlarmEntries, nextAlarmEntry, enterSleep, wakeLife,
 *          fireDueAlarms, addAlarm, updateAlarm, cancelAlarm, listAlarms, pruneAlarms,
 *          alarmText, remainingText, describeLife, lifeSnapshot, legacyMigrationHints
 * @depends 仅标准库（Intl）；不读盘/不写盘/无定时器/不调用模型
 * @note 纯函数：所有“现在”、时区（IANA 名）与本地日都由调用方传入（缺省时区 Asia/Shanghai）。
 *       本模块**不**写 `<角色>/subsystems/life.json`、不迁移旧 mainEnergyMode、不接宿主写服务；
 *       唯一写入口（life-service）与总闸接线在 R7–R9。时间单位一律 epoch 毫秒。
 *       闹铃不受安静时段影响；允许无闹铃无限睡；错过（到期后超过 catchUpGraceMs 才被调度器看到）
 *       只按“最近一次到期”补醒一次；已醒时到点只消耗/记账、不叫醒、不重复触发。
 * @ai 不要在这里引入文件 IO/环境变量/真实时钟默认值；调用方读盘后先 normalizeLife 再用。
 */

export const LIFE_SCHEMA_VERSION = 1;
export const LIFE_FILE_REL = 'subsystems/life.json';
export const LIFE_STATES = Object.freeze(['awake', 'sleeping']);
export const LIFE_WAKE_SOURCES = Object.freeze(['init', 'alarm', 'manual', 'owner']);
export const ALARM_KINDS = Object.freeze(['once', 'daily']);
export const ALARM_STATUSES = Object.freeze(['pending', 'fired', 'cancelled']);
export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
export const ALARM_LIMITS = Object.freeze({ maxAlarms: 64, labelChars: 120, idChars: 64 });
export const CATCH_UP_GRACE_MS = 60_000;
export const MAX_REMEMBERED_FIRED = 20;

const ALARM_KEYS = Object.freeze(['id', 'kind', 'at', 'hour', 'minute', 'timeZone', 'label', 'enabled', 'status', 'createdAt', 'updatedAt', 'anchorAt', 'firedAt', 'lastFiredAt', 'lastDueAt', 'cancelledAt', 'createdBy', 'cancelledBy']);

function ms(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}
function int(value, def = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : def;
}
function text(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function pad2(n) { return String(n).padStart(2, '0'); }
function isObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function pickTimeZone(...candidates) {
  for (const candidate of candidates) {
    const tz = String(candidate ?? '').trim();
    if (!tz) continue;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(0); return tz; } catch { /* try next */ }
  }
  return DEFAULT_TIME_ZONE;
}
function dayKeyOf(year, month, day) { return `${year}-${pad2(month)}-${pad2(day)}`; }
function nextCalendarDay(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
function previousCalendarDay(year, month, day) {
  const d = new Date(Date.UTC(year, month - 1, day - 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 某 epoch 毫秒在指定 IANA 时区的本地墙钟字段（用于本地日/每日闹铃）。纯函数。 */
export function localDateParts(atMs, timeZone = DEFAULT_TIME_ZONE) {
  const tz = pickTimeZone(timeZone);
  const date = new Date(Number.isFinite(Number(atMs)) ? Number(atMs) : 0);
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const out = {};
  for (const part of fmt.formatToParts(date)) if (part.type !== 'literal') out[part.type] = Number(part.value);
  return {
    year: out.year, month: out.month, day: out.day,
    hour: out.hour === 24 ? 0 : out.hour, minute: out.minute, second: out.second,
    dateKey: dayKeyOf(out.year, out.month, out.day),
  };
}

/**
 * 把某时区的本地墙钟时间换算成 epoch 毫秒。用偏移迭代求值；夏令时跳过的本地时刻会落到
 * 跳变后的第一个有效时刻（调用方按本地日遍历时不会丢闹铃）。
 */
export function zonedTimeToEpoch({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone = DEFAULT_TIME_ZONE) {
  const tz = pickTimeZone(timeZone);
  const wanted = Date.UTC(int(year), int(month) - 1, int(day), int(hour), int(minute), int(second), 0);
  let ts = wanted;
  for (let i = 0; i < 4; i += 1) {
    const p = localDateParts(ts, tz);
    const asIfUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    const offset = asIfUtc - ts;
    const next = wanted - offset;
    if (next === ts) break;
    ts = next;
  }
  return ts;
}

/** 每日闹铃在 afterMs 之后（严格晚于）的下一次本地 HH:MM 到期时刻；无有效时间返回 0。 */
export function nextDailyOccurrence(alarm, afterMs, { timeZone = DEFAULT_TIME_ZONE } = {}) {
  if (!isObject(alarm)) return 0;
  const hour = int(alarm.hour, -1);
  const minute = int(alarm.minute, -1);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return 0;
  const tz = pickTimeZone(alarm.timeZone, timeZone);
  const after = Number(afterMs) || 0;
  let { year, month, day } = localDateParts(after, tz);
  for (let i = 0; i < 5; i += 1) {
    const at = zonedTimeToEpoch({ year, month, day, hour, minute }, tz);
    if (at > after) return at;
    ({ year, month, day } = nextCalendarDay(year, month, day));
  }
  return 0;
}

/** 不晚于 atOrBeforeMs 的最近一次每日闹铃本地 HH:MM 到期时刻（用于到期/错过补醒判定）。 */
export function latestDailyOccurrenceAtOrBefore(alarm, atOrBeforeMs, { timeZone = DEFAULT_TIME_ZONE } = {}) {
  if (!isObject(alarm)) return 0;
  const hour = int(alarm.hour, -1);
  const minute = int(alarm.minute, -1);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return 0;
  const tz = pickTimeZone(alarm.timeZone, timeZone);
  const atOrBefore = Number(atOrBeforeMs) || 0;
  let { year, month, day } = localDateParts(atOrBefore, tz);
  for (let i = 0; i < 5; i += 1) {
    const at = zonedTimeToEpoch({ year, month, day, hour, minute }, tz);
    if (at <= atOrBefore) return at;
    ({ year, month, day } = previousCalendarDay(year, month, day));
  }
  return 0;
}

function normalizeAlarm(raw, index, { now = 0, fallbackTimeZone = DEFAULT_TIME_ZONE } = {}) {
  if (!isObject(raw)) return null;
  const kind = ALARM_KINDS.includes(raw.kind) ? raw.kind : '';
  if (!kind) return null;
  const status = ALARM_STATUSES.includes(raw.status) ? raw.status : 'pending';
  const id = text(raw.id, ALARM_LIMITS.idChars) || `alarm-${index + 1}`;
  const alarm = {
    id, kind,
    at: kind === 'once' ? ms(raw.at) : 0,
    hour: kind === 'daily' ? int(raw.hour, -1) : 0,
    minute: kind === 'daily' ? int(raw.minute, -1) : 0,
    timeZone: kind === 'daily' ? pickTimeZone(raw.timeZone, fallbackTimeZone) : '',
    label: text(raw.label, ALARM_LIMITS.labelChars),
    enabled: raw.enabled !== false,
    status,
    createdAt: ms(raw.createdAt) || ms(now),
    updatedAt: ms(raw.updatedAt) || ms(raw.createdAt) || ms(now),
    anchorAt: ms(raw.anchorAt) || ms(raw.createdAt) || ms(now),
    firedAt: ms(raw.firedAt),
    lastFiredAt: ms(raw.lastFiredAt),
    lastDueAt: ms(raw.lastDueAt),
    cancelledAt: ms(raw.cancelledAt),
    createdBy: text(raw.createdBy, 24),
    cancelledBy: text(raw.cancelledBy, 24),
  };
  if (kind === 'once' && !alarm.at) return null;
  if (kind === 'daily' && (alarm.hour < 0 || alarm.hour > 23 || alarm.minute < 0 || alarm.minute > 59)) return null;
  if (alarm.status === 'cancelled') alarm.enabled = false;
  return alarm;
}

/** 新角色的默认生命状态：清醒、无闹铃、无任何旧字段迁移。 */
export function birthLife({ now = 0, characterId = '' } = {}) {
  const at = ms(now);
  return {
    version: LIFE_SCHEMA_VERSION,
    characterId: text(characterId, 80),
    state: 'awake',
    since: at,
    sleepStartedAt: 0,
    sleepReason: '',
    awakeReason: 'init',
    alarms: [],
    lastWakeAt: 0,
    lastAlarmFiredAt: 0,
    lastWake: null,
    sleepCount: 0,
    wakeCount: 0,
    updatedAt: at,
  };
}

/**
 * 归一持久化结构（读盘/旧版本容错）。缺失/损坏/未知状态一律回 awake（绝不因旧 mainEnergyMode
 * 或其他旧字段自动进 sleeping）；alarms 逐项校验丢弃坏项、id 去重。
 */
export function normalizeLife(raw, { now = 0, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const base = birthLife({ now });
  if (!isObject(raw)) return base;
  const tz = pickTimeZone(timeZone);
  const state = raw.state === 'sleeping' ? 'sleeping' : 'awake';
  const alarms = [];
  const seenIds = new Set();
  const list = Array.isArray(raw.alarms) ? raw.alarms.slice(0, ALARM_LIMITS.maxAlarms * 2) : [];
  for (let i = 0; i < list.length && alarms.length < ALARM_LIMITS.maxAlarms; i += 1) {
    const alarm = normalizeAlarm(list[i], alarms.length, { now, fallbackTimeZone: tz });
    if (!alarm) continue;
    let unique = alarm.id;
    let n = 2;
    while (seenIds.has(unique)) {
      unique = `${alarm.id.slice(0, ALARM_LIMITS.idChars - 4)}-${n}`.slice(0, ALARM_LIMITS.idChars);
      n += 1;
    }
    alarm.id = unique;
    seenIds.add(unique);
    alarms.push(alarm);
  }
  const since = ms(raw.since) || ms(now);
  const sleepStartedAt = state === 'sleeping' ? (ms(raw.sleepStartedAt) || since) : 0;
  const rawWake = isObject(raw.lastWake) ? raw.lastWake : null;
  return {
    ...base,
    characterId: text(raw.characterId, 80),
    state,
    since,
    sleepStartedAt,
    sleepReason: state === 'sleeping' ? text(raw.sleepReason, 160) : '',
    awakeReason: state === 'sleeping' ? '' : (text(raw.awakeReason, 32) || 'init'),
    alarms,
    lastWakeAt: ms(raw.lastWakeAt),
    lastAlarmFiredAt: ms(raw.lastAlarmFiredAt),
    lastWake: rawWake ? {
      source: LIFE_WAKE_SOURCES.includes(rawWake.source) ? rawWake.source : 'init',
      at: ms(rawWake.at), alarmId: text(rawWake.alarmId, ALARM_LIMITS.idChars),
      alarmLabel: text(rawWake.alarmLabel, ALARM_LIMITS.labelChars),
      catchUp: rawWake.catchUp === true, detail: text(rawWake.detail, 200),
    } : null,
    sleepCount: Math.max(0, int(raw.sleepCount, 0)),
    wakeCount: Math.max(0, int(raw.wakeCount, 0)),
    updatedAt: ms(raw.updatedAt) || since,
  };
}

/** 进入睡眠（幂等）：只改生命状态与原因，不碰 kernel 阶段/会话/闹铃列表。 */
export function enterSleep(life, { now = 0, reason = '' } = {}) {
  const current = normalizeLife(life, { now });
  if (current.state === 'sleeping') return { ok: true, changed: false, life: current };
  const at = ms(now) || current.updatedAt;
  const next = {
    ...clone(current), state: 'sleeping', since: at, sleepStartedAt: at,
    sleepReason: text(reason, 160), awakeReason: '', sleepCount: current.sleepCount + 1, updatedAt: at,
  };
  return { ok: true, changed: true, life: next };
}

/** 唤醒（来源 alarm/manual/owner）：已醒时幂等不变；只改生命状态与唤醒原因，保留会话/闹铃。 */
export function wakeLife(life, { now = 0, source = 'manual', alarmId = '', alarmLabel = '', detail = '', catchUp = false } = {}) {
  const current = normalizeLife(life, { now });
  if (current.state === 'awake') return { ok: true, changed: false, life: current };
  const at = ms(now) || current.updatedAt;
  const src = LIFE_WAKE_SOURCES.includes(source) && source !== 'init' ? source : 'manual';
  const next = {
    ...clone(current), state: 'awake', since: at, sleepStartedAt: 0, sleepReason: '',
    awakeReason: src, lastWakeAt: at, wakeCount: current.wakeCount + 1, updatedAt: at,
    lastWake: {
      source: src, at, alarmId: text(alarmId, ALARM_LIMITS.idChars),
      alarmLabel: text(alarmLabel, ALARM_LIMITS.labelChars), catchUp: catchUp === true, detail: text(detail, 200),
    },
  };
  if (src === 'alarm') next.lastAlarmFiredAt = at;
  return { ok: true, changed: true, life: next };
}

/** 单条闹铃当前是否到期；返回 {alarm, dueAt, catchUp} 或 null（不修改状态）。 */
export function alarmOccurrence(alarm, { now = 0, timeZone = DEFAULT_TIME_ZONE, catchUpGraceMs = CATCH_UP_GRACE_MS } = {}) {
  if (!isObject(alarm) || alarm.status !== 'pending' || alarm.enabled === false) return null;
  const at = ms(now);
  if (!at) return null;
  if (alarm.kind === 'once') {
    const dueAt = ms(alarm.at);
    if (!dueAt || dueAt > at) return null;
    return { alarm, dueAt, catchUp: at - dueAt > Math.max(0, Number(catchUpGraceMs) || 0) };
  }
  if (alarm.kind !== 'daily') return null;
  const tz = pickTimeZone(alarm.timeZone, timeZone);
  const dueAt = latestDailyOccurrenceAtOrBefore(alarm, at, { timeZone: tz });
  if (!dueAt) return null;
  const base = Math.max(ms(alarm.lastFiredAt), ms(alarm.anchorAt), ms(alarm.createdAt));
  if (dueAt <= base) return null;
  return { alarm, dueAt, catchUp: at - dueAt > Math.max(0, Number(catchUpGraceMs) || 0) };
}

/** 当前所有到期的 pending+enabled 闹铃（按到期时刻升序）。 */
export function dueAlarmEntries(life, { now = 0, timeZone = DEFAULT_TIME_ZONE, catchUpGraceMs = CATCH_UP_GRACE_MS } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const out = [];
  for (const alarm of current.alarms) {
    const hit = alarmOccurrence(alarm, { now, timeZone, catchUpGraceMs });
    if (hit) out.push(hit);
  }
  out.sort((a, b) => a.dueAt - b.dueAt);
  return out;
}

/**
 * 处理到期闹铃（纯粹记账+可能的唤醒）：
 *  - 睡眠中：所有到期闹铃都被消耗（一次性→fired；每日→lastFiredAt=本次到期），只醒一次，
 *    原因为 alarm，带主闹铃与是否错过补醒（catchUp）；错过多天只按最近一次到期补醒一次。
 *  - 已醒：同样消耗/推进（不叫醒、下次不再重复触发；一次性算已错过）。
 */
export function fireDueAlarms(life, { now = 0, timeZone = DEFAULT_TIME_ZONE, catchUpGraceMs = CATCH_UP_GRACE_MS } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const due = dueAlarmEntries(current, { now, timeZone, catchUpGraceMs });
  if (!due.length) return { ok: true, life: current, fired: [], woke: false, wake: null };
  const at = ms(now);
  const next = clone(current);
  const fired = [];
  for (const hit of due) {
    const target = next.alarms.find((item) => item.id === hit.alarm.id);
    if (!target) continue;
    if (target.kind === 'once') {
      target.status = 'fired';
      target.firedAt = at;
      target.lastFiredAt = hit.dueAt;
      target.updatedAt = at;
    } else {
      target.lastFiredAt = hit.dueAt;
      target.lastDueAt = hit.dueAt;
      target.updatedAt = at;
    }
    fired.push({
      id: target.id, label: target.label, kind: target.kind, dueAt: hit.dueAt, firedAt: at, catchUp: hit.catchUp,
    });
  }
  next.lastAlarmFiredAt = at;
  next.updatedAt = at;
  let wake = null;
  if (next.state === 'sleeping') {
    const primary = fired[fired.length - 1];
    const anyCatchUp = fired.some((item) => item.catchUp);
    const labels = fired.map((item) => item.label).filter(Boolean);
    wake = {
      source: 'alarm', at, alarmId: primary.id, alarmLabel: primary.label || labels.join('、'),
      catchUp: anyCatchUp, labels: fired.map((item) => item.label || item.id),
      detail: anyCatchUp ? '错过补醒一次' : '闹铃到点',
    };
    Object.assign(next, {
      state: 'awake', since: at, sleepStartedAt: 0, sleepReason: '', awakeReason: 'alarm',
      lastWakeAt: at, wakeCount: next.wakeCount + 1, updatedAt: at, lastWake: { ...wake, labels: undefined, source: 'alarm' },
    });
    delete next.lastWake.labels;
  }
  return { ok: true, life: next, fired, woke: Boolean(wake), wake };
}

/** 下一条将要到期的启用闹铃（用于剩余时间/提示）；没有返回 null。 */
export function nextAlarmEntry(life, { now = 0, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const at = ms(now);
  let best = null;
  for (const alarm of current.alarms) {
    if (alarm.status !== 'pending' || alarm.enabled === false) continue;
    let nextAt = 0;
    if (alarm.kind === 'once') nextAt = ms(alarm.at);
    else nextAt = nextDailyOccurrence(alarm, at, { timeZone: pickTimeZone(alarm.timeZone, timeZone) });
    if (!nextAt) continue;
    if (!best || nextAt < best.nextAt) best = { alarm, nextAt };
  }
  if (!best) return null;
  return { ...best, remainingMs: Math.max(0, best.nextAt - at) };
}

/** 人类可读的闹铃描述（一次性带本地日期时间；每日带 HH:MM）。 */
export function alarmText(alarm, { timeZone = DEFAULT_TIME_ZONE } = {}) {
  if (!isObject(alarm)) return '';
  const label = text(alarm.label, 40);
  const tail = label ? `「${label}」` : '';
  if (alarm.kind === 'daily') {
    return `每日 ${pad2(int(alarm.hour))}:${pad2(int(alarm.minute))}${tail}`;
  }
  const at = ms(alarm.at);
  if (!at) return `一次性${tail}`;
  const p = localDateParts(at, pickTimeZone(alarm.timeZone, timeZone));
  return `一次性 ${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}${tail}`;
}

/** 毫秒 → “X 天 Y 小时 Z 分”式短文案；null/Infinity → 无限。 */
export function remainingText(msValue) {
  if (msValue === null || msValue === undefined) return '无限';
  const n = Number(msValue);
  if (!Number.isFinite(n)) return '无限';
  if (n < 60000) return '不到 1 分钟';
  const totalMinutes = Math.max(1, Math.ceil(n / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0 && days === 0) parts.push(`${minutes} 分钟`);
  return parts.join(' ') || '不到 1 分钟';
}

/** 生命状态提示文案（给控制面/提示词/快照用；不含路径、令牌）。 */
export function describeLife(life, { now = 0, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const tz = pickTimeZone(timeZone);
  const at = ms(now) || current.updatedAt;
  const p = localDateParts(current.since, tz);
  if (current.state === 'awake') {
    const why = { alarm: '闹铃唤醒', manual: '手动唤醒', owner: '主人唤醒', init: '初始状态' }[current.awakeReason] || '';
    return `醒着${why ? `（${why}）` : ''}，自 ${p.year}-${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)} 起；已醒 ${remainingText(Math.max(0, at - current.since))}`;
  }
  const next = nextAlarmEntry(current, { now: at, timeZone: tz });
  const slept = `已睡 ${remainingText(Math.max(0, at - (current.sleepStartedAt || current.since)))}`;
  if (!next) return `睡着（无闹铃，会一直睡到主人唤醒）；${slept}`;
  const rem = Math.max(0, next.nextAt - at);
  const when = remainingText(rem);
  return `睡着（${slept}）；下一个闹铃：${alarmText(next.alarm, { timeZone: tz })}，${rem <= 0 ? '已到点' : `还有 ${when}`}`;
}

/** 闹铃列表（控制面/手机端展示用）：activeOnly 默认只列 pending+enabled。 */
export function listAlarms(life, { now = 0, timeZone = DEFAULT_TIME_ZONE, includeInactive = false } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const tz = pickTimeZone(timeZone);
  const at = ms(now);
  const out = [];
  for (const alarm of current.alarms) {
    const active = alarm.status === 'pending' && alarm.enabled !== false;
    if (!active && !includeInactive) continue;
    let nextAt = 0;
    if (active) {
      if (alarm.kind === 'once') nextAt = ms(alarm.at);
      else nextAt = nextDailyOccurrence(alarm, at, { timeZone: pickTimeZone(alarm.timeZone, tz) });
    }
    out.push({ ...alarm, active, nextAt, remainingMs: nextAt ? Math.max(0, nextAt - at) : null, text: alarmText(alarm, { timeZone: tz }) });
  }
  out.sort((a, b) => (a.nextAt || Number.MAX_SAFE_INTEGER) - (b.nextAt || Number.MAX_SAFE_INTEGER));
  return out;
}

/** 运行态快照（给控制面/手机/S8 稳定 JSON；不含任何路径/令牌）。 */
export function lifeSnapshot(life, { now = 0, timeZone = DEFAULT_TIME_ZONE } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const tz = pickTimeZone(timeZone);
  const at = ms(now);
  const next = nextAlarmEntry(current, { now: at, timeZone: tz });
  const sleeping = current.state === 'sleeping';
  const activeAlarms = listAlarms(current, { now: at, timeZone: tz });
  return {
    version: current.version,
    state: current.state,
    awake: !sleeping,
    sleeping,
    since: current.since,
    sleepStartedAt: current.sleepStartedAt,
    sleepReason: current.sleepReason,
    awakeReason: current.awakeReason,
    lastWakeAt: current.lastWakeAt,
    lastAlarmFiredAt: current.lastAlarmFiredAt,
    lastWake: current.lastWake,
    alarms: activeAlarms,
    alarmCount: activeAlarms.length,
    nextAlarmAt: next ? next.nextAt : 0,
    nextAlarmId: next ? next.alarm.id : '',
    nextAlarmLabel: next ? next.alarm.label : '',
    remainingMs: sleeping ? (next ? Math.max(0, next.nextAt - at) : null) : null,
    infiniteSleep: sleeping && !next,
    text: describeLife(current, { now: at, timeZone: tz }),
    queueing: sleeping,
  };
}

function validateSchedule(input, { timeZone = DEFAULT_TIME_ZONE } = {}) {
  const kind = ALARM_KINDS.includes(input.kind) ? input.kind : '';
  if (!kind) return { ok: false, code: 'ALARM_KIND', error: '闹铃类型只能是 once（一次性）或 daily（每日）' };
  if (kind === 'once') {
    const at = ms(input.at);
    if (!at) return { ok: false, code: 'ALARM_TIME', error: '一次性闹铃需要有效的 at（epoch 毫秒）' };
    return { ok: true, fields: { kind, at, hour: 0, minute: 0, timeZone: '' } };
  }
  const hour = int(input.hour, -1);
  const minute = int(input.minute, -1);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return { ok: false, code: 'ALARM_TIME', error: '每日闹铃需要 hour(0–23) 与 minute(0–59)' };
  }
  return { ok: true, fields: { kind, at: 0, hour, minute, timeZone: pickTimeZone(input.timeZone, timeZone) } };
}

function nextAlarmId(life) {
  const used = new Set(life.alarms.map((item) => item.id));
  for (let i = 1; i < 10_000; i += 1) {
    const id = `alarm-${i}`;
    if (!used.has(id)) return id;
  }
  return `alarm-pending-${life.alarms.length + 1}`;
}

/** 新增闹铃（角色或主人经受权入口调用；纯函数）。返回 {ok, life, alarm} 或 {ok:false, code, error}。 */
export function addAlarm(life, input = {}, { now = 0, id = '', by = 'main', timeZone = DEFAULT_TIME_ZONE } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const at = ms(now) || current.updatedAt;
  if (!isObject(input)) return { ok: false, code: 'ALARM_INPUT', error: '闹铃参数必须是对象' };
  const checked = validateSchedule(input, { timeZone });
  if (!checked.ok) return checked;
  if (current.alarms.filter((item) => item.status === 'pending').length >= ALARM_LIMITS.maxAlarms) {
    return { ok: false, code: 'ALARM_LIMIT', error: `闹铃数量已达上限 ${ALARM_LIMITS.maxAlarms}` };
  }
  if (checked.fields.kind === 'once' && checked.fields.at <= at) {
    return { ok: false, code: 'ALARM_IN_PAST', error: '一次性闹铃的时间必须晚于现在' };
  }
  let finalId = text(id, ALARM_LIMITS.idChars) || text(input.id, ALARM_LIMITS.idChars) || nextAlarmId(current);
  if (current.alarms.some((item) => item.id === finalId)) finalId = nextAlarmId(current);
  const alarm = {
    id: finalId, ...checked.fields, label: text(input.label, ALARM_LIMITS.labelChars),
    enabled: input.enabled !== false, status: 'pending',
    createdAt: at, updatedAt: at, anchorAt: at, firedAt: 0, lastFiredAt: 0, lastDueAt: 0,
    cancelledAt: 0, createdBy: text(by, 24) || 'main', cancelledBy: '',
  };
  const next = { ...clone(current), alarms: [...current.alarms, alarm], updatedAt: at };
  return { ok: true, life: next, alarm: { ...alarm } };
}

/** 修改闹铃（标签/时间/类型/启停）。改时间会重置 triggered 状态并重设 anchorAt。 */
export function updateAlarm(life, alarmId, patch = {}, { now = 0, timeZone = DEFAULT_TIME_ZONE, by = '' } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const at = ms(now) || current.updatedAt;
  const id = text(alarmId, ALARM_LIMITS.idChars);
  const index = current.alarms.findIndex((item) => item.id === id);
  if (index < 0) return { ok: false, code: 'ALARM_NOT_FOUND', error: '闹铃不存在' };
  if (!isObject(patch)) return { ok: false, code: 'ALARM_INPUT', error: '修改内容必须是对象' };
  const before = current.alarms[index];
  const mergedInput = {
    kind: patch.kind ?? before.kind,
    at: patch.at ?? before.at,
    hour: patch.hour ?? before.hour,
    minute: patch.minute ?? before.minute,
    timeZone: patch.timeZone ?? (before.timeZone || timeZone),
  };
  const scheduleChanged = ['kind', 'at', 'hour', 'minute', 'timeZone'].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
  const checked = validateSchedule(mergedInput, { timeZone });
  if (!checked.ok) return checked;
  const wantEnabled = patch.enabled === undefined ? before.enabled : patch.enabled !== false;
  const reviving = checked.fields.kind === 'once' && before.status === 'fired' && scheduleChanged && checked.fields.at <= at;
  if ((checked.fields.kind === 'once' && scheduleChanged && checked.fields.at <= at) || (reviving && wantEnabled)) {
    return { ok: false, code: 'ALARM_IN_PAST', error: '一次性闹铃的时间必须晚于现在' };
  }
  const nextAlarm = { ...before, ...checked.fields, enabled: wantEnabled, updatedAt: at };
  if (patch.label !== undefined) nextAlarm.label = text(patch.label, ALARM_LIMITS.labelChars);
  if (scheduleChanged) {
    Object.assign(nextAlarm, { status: 'pending', firedAt: 0, lastFiredAt: 0, lastDueAt: 0, cancelledAt: 0, cancelledBy: '' });
  } else if (before.status !== 'pending' && wantEnabled) {
    if (nextAlarm.kind === 'once' && nextAlarm.at <= at) return { ok: false, code: 'ALARM_IN_PAST', error: '一次性闹铃的时间必须晚于现在' };
    Object.assign(nextAlarm, { status: 'pending', firedAt: 0, cancelledAt: 0, cancelledBy: '' });
  }
  nextAlarm.anchorAt = scheduleChanged || before.status !== 'pending' ? at : before.anchorAt;
  if (checked.fields.kind === 'once') nextAlarm.timeZone = '';
  const next = clone(current);
  next.alarms[index] = nextAlarm;
  next.updatedAt = at;
  return { ok: true, life: next, alarm: { ...nextAlarm } };
}

/** 取消闹铃（保留记录供查看：status=cancelled, enabled=false；不会再次触发）。 */
export function cancelAlarm(life, alarmId, { now = 0, by = 'owner', timeZone = DEFAULT_TIME_ZONE } = {}) {
  const current = normalizeLife(life, { now, timeZone });
  const at = ms(now) || current.updatedAt;
  const id = text(alarmId, ALARM_LIMITS.idChars);
  const index = current.alarms.findIndex((item) => item.id === id);
  if (index < 0) return { ok: false, code: 'ALARM_NOT_FOUND', error: '闹铃不存在' };
  const next = clone(current);
  const before = next.alarms[index];
  next.alarms[index] = { ...before, status: 'cancelled', enabled: false, cancelledAt: at, cancelledBy: text(by, 24), updatedAt: at };
  next.updatedAt = at;
  return { ok: true, life: next, alarm: { ...next.alarms[index] }, changed: before.status !== 'cancelled' };
}

/** 清理陈旧的 fired/cancelled 记录（保留最近 keep 条非 pending），保持文件不无限增长。 */
export function pruneAlarms(life, { now = 0, keep = MAX_REMEMBERED_FIRED } = {}) {
  const current = normalizeLife(life, { now });
  const inactive = current.alarms.filter((item) => item.status !== 'pending');
  if (inactive.length <= keep) return { ...current, alarms: current.alarms };
  const dropIds = new Set(inactive.slice(0, inactive.length - Math.max(0, keep)).map((item) => item.id));
  return { ...clone(current), alarms: current.alarms.filter((item) => !dropIds.has(item.id)) };
}

/**
 * 旧 mainEnergyMode → 生命状态的迁移提示（只给 R9 迁移用，不隐式执行）：
 * 旧 sleep 只表示“别主动”，不是新生命睡眠；缺失 life.json 默认 awake。
 */
export function legacyMigrationHints({ rawState = null, hasLifeFile = false } = {}) {
  const legacyMode = text(rawState?.mainEnergyMode, 24);
  if (hasLifeFile) return { migrate: false, action: 'keep', note: '已有 life.json：以生命状态为准，忽略旧 mainEnergyMode。' };
  if (legacyMode === 'sleep') {
    return {
      migrate: false, action: 'backup-and-awake', legacyMode,
      note: '旧 mainEnergyMode=sleep 只停“主动”，不等于新生命睡眠；迁移时先备份旧 state，再以 awake 初始化 life.json 并写审计（R9）。',
    };
  }
  return { migrate: false, action: 'awake-default', legacyMode: legacyMode || 'awake', note: '缺失 life.json 时默认 awake（R9 负责首次落盘与审计）。' };
}
