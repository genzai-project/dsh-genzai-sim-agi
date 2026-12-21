#!/usr/bin/env node
// @domain main
// @fast
/**
 * test-role-life.mjs —— P74-R6 生命状态纯底座（src/role-runtime/life.js）。
 * 纯函数 + 假时钟（epoch 毫秒常量，不读真实时钟/不读 data/）；钉住：
 *   awake|sleeping 两态与原因、归一容错/旧 mainEnergyMode 不隐式进睡眠、进入睡眠/唤醒幂等、
 *   多个一次性/每日闹铃的增改取消、按 IANA 时区的下一次/最近一次本地到期、
 *   睡眠中到期一次唤醒且不重复、错过补醒一次（多天只补最近一次）、已醒到点只消耗不叫醒、
 *   无闹钟无限睡、剩余时间/提示文案/运行态快照；模块本身不读盘/不取真实时钟。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as life from '../src/role-runtime/life.js';
import * as rr from '../src/role-runtime/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
const TZ = 'Asia/Shanghai';
const utc = (s) => Date.parse(s);
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

// 2026-12-19 00:00:00 +08:00
const T0 = utc('2026-12-18T16:00:00.000Z');
const local = (s) => utc(`${s}+08:00`);

// ── 1) 默认/归一 ──────────────────────────────────────────────────────────
const born = life.birthLife({ now: T0, characterId: 'char-a' });
eq(born.version, 1, '版本 1');
eq(born.state, 'awake', '默认 awake');
eq(born.since, T0, '默认 since=now');
eq(born.sleepStartedAt, 0, '默认 sleepStartedAt=0');
eq(born.awakeReason, 'init', '默认 awakeReason=init');
ok(Array.isArray(born.alarms) && born.alarms.length === 0, '默认无闹铃');
eq(born.lastWakeAt, 0, '默认 lastWakeAt=0');
eq(born.lastAlarmFiredAt, 0, '默认 lastAlarmFiredAt=0');
ok(rr.lifeSnapshot === life.lifeSnapshot && rr.LIFE_SCHEMA_VERSION === 1, 'role-runtime/index 导出 life');

eq(life.normalizeLife(null, { now: T0 }).state, 'awake', '缺失（null）→ awake');
eq(life.normalizeLife('garbage', { now: T0 }).state, 'awake', '损坏字符串 → awake');
const unknown = life.normalizeLife({ state: 'asleep', since: T0 }, { now: T0 });
eq(unknown.state, 'awake', '未知状态 → awake（不默认睡眠）');
eq(life.normalizeLife({ state: 'sleeping' }, { now: T0 }).sleepStartedAt, T0, 'sleeping 缺 sleepStartedAt 用 since/now 补齐');
eq(life.normalizeLife({ state: 'awake', awakeReason: 'alarm' }, { now: T0 }).awakeReason, 'alarm', '保留 awakeReason');
const legacySleep = life.normalizeLife({ state: 'awake', mainEnergyMode: 'sleep', sleepStartedAt: 123 }, { now: T0 });
eq(legacySleep.state, 'awake', '旧 mainEnergyMode=sleep 不把生命状态变成 sleeping');
eq(legacySleep.sleepStartedAt, 0, '醒着时 sleepStartedAt 归零');
const dirtyAlarms = life.normalizeLife({
  state: 'awake', since: T0,
  alarms: [
    { id: 'a', kind: 'once', at: T0 + HOUR, status: 'pending' },
    { id: 'a', kind: 'daily', hour: 7, minute: 30, status: 'pending' },
    { kind: 'once', at: 0 }, { kind: 'weird', at: T0 + HOUR }, { kind: 'daily', hour: 25, minute: 0 },
    null, 'x', { id: 'b', kind: 'daily', hour: 8, minute: 0, label: ' 早\u0000起  ', enabled: false },
    { id: 'c', kind: 'once', at: T0 + 2 * HOUR, status: 'cancelled', enabled: true },
  ],
}, { now: T0, timeZone: TZ });
eq(dirtyAlarms.alarms.length, 4, '坏闹铃被丢弃（4 条有效）');
eq(dirtyAlarms.alarms[0].id, 'a', '第一条 id=a');
eq(dirtyAlarms.alarms[1].id, 'a-2', '重复 id 自动去重');
eq(dirtyAlarms.alarms[2].label, '早 起', 'label 清洗控制字符并 trim');
eq(dirtyAlarms.alarms[2].timeZone, TZ, '每日闹铃缺省时区由参数注入');
eq(dirtyAlarms.alarms[3].status, 'cancelled', 'cancelled 保留记录');
eq(dirtyAlarms.alarms[3].enabled, false, 'cancelled 强置 enabled=false');
ok(!('mainEnergyMode' in dirtyAlarms), '归一结果不夹带旧字段');

// ── 2) 进入睡眠 / 唤醒 ────────────────────────────────────────────────────
const slept = life.enterSleep(born, { now: T0 + MIN, reason: '自己困了' });
ok(slept.ok && slept.changed, 'awake→sleeping changed');
eq(slept.life.state, 'sleeping', '进入睡眠');
eq(slept.life.sleepStartedAt, T0 + MIN, 'sleepStartedAt=now');
eq(slept.life.sleepReason, '自己困了', '保留睡眠原因');
eq(slept.life.awakeReason, '', '睡眠时 awakeReason 清空');
eq(slept.life.alarms.length, 0, '进入睡眠不动闹铃');
const sleptAgain = life.enterSleep(slept.life, { now: T0 + 5 * MIN, reason: '再来' });
ok(sleptAgain.ok && sleptAgain.changed === false && sleptAgain.life.since === T0 + MIN, '重复 enterSleep 幂等（since 不变）');

const woke = life.wakeLife(slept.life, { now: T0 + HOUR, source: 'owner', detail: '主人点立刻唤醒' });
ok(woke.ok && woke.changed, 'sleeping→awake changed');
eq(woke.life.state, 'awake', '唤醒为 awake');
eq(woke.life.awakeReason, 'owner', 'awakeReason=owner');
eq(woke.life.sleepStartedAt, 0, '唤醒后 sleepStartedAt 归零');
eq(woke.life.lastWakeAt, T0 + HOUR, 'lastWakeAt=now');
eq(woke.life.lastAlarmFiredAt, 0, '非闹铃唤醒不动 lastAlarmFiredAt');
ok(woke.life.lastWake?.source === 'owner' && woke.life.lastWake.detail.includes('主人'), 'lastWake 记录来源与说明');
ok(life.wakeLife(woke.life, { now: T0 + 2 * HOUR, source: 'alarm' }).changed === false, '已醒重复 wake 幂等');
eq(life.wakeLife(slept.life, { now: T0 + HOUR, source: 'alarm', alarmLabel: '起床' }).life.lastAlarmFiredAt, T0 + HOUR, '闹铃唤醒写 lastAlarmFiredAt');
eq(life.wakeLife(slept.life, { now: T0 + HOUR, source: 'hacker' }).life.awakeReason, 'manual', '未知唤醒来源归一为 manual');
ok(life.wakeLife(slept.life, { now: T0 + HOUR, source: 'init' }).life.awakeReason === 'manual', 'init 不能冒充唤醒来源');

// ── 3) 本地日期/时区换算 ──────────────────────────────────────────────────
const p0 = life.localDateParts(T0, TZ);
ok(p0.dateKey === '2026-12-19' && p0.hour === 0 && p0.minute === 0, 'Asia/Shanghai 本地日 2026-12-19 00:00', JSON.stringify(p0));
eq(life.localDateParts(T0, 'UTC').dateKey, '2026-12-18', 'UTC 本地日 2026-12-18');
eq(life.zonedTimeToEpoch({ year: 2026, month: 12, day: 19, hour: 7, minute: 30 }, TZ), local('2026-12-19T07:30:00'), '本地 07:30 → epoch');
eq(life.nextDailyOccurrence({ hour: 7, minute: 30 }, T0, { timeZone: TZ }), local('2026-12-19T07:30:00'), '每日下一次：今天 07:30');
eq(life.nextDailyOccurrence({ hour: 7, minute: 30 }, local('2026-12-19T07:30:00'), { timeZone: TZ }), local('2026-12-20T07:30:00'), '每日下一次：恰在到点时刻则严格取次日');
eq(life.nextDailyOccurrence({ hour: 23, minute: 59 }, local('2026-12-19T23:59:30'), { timeZone: TZ }), local('2026-12-20T23:59:00'), '每日跨日');
eq(life.latestDailyOccurrenceAtOrBefore({ hour: 7, minute: 30 }, local('2026-12-19T07:00:00'), { timeZone: TZ }), local('2026-12-18T07:30:00'), '最近一次到期：今天还没到 → 昨天');
eq(life.latestDailyOccurrenceAtOrBefore({ hour: 7, minute: 30 }, local('2026-12-19T07:30:00'), { timeZone: TZ }), local('2026-12-19T07:30:00'), '最近一次到期：恰在到点时刻 → 今天');
eq(life.nextDailyOccurrence({ hour: 7, minute: 30, timeZone: 'UTC' }, T0, { timeZone: TZ }), utc('2026-12-19T07:30:00.000Z'), '闹铃自带时区优先于调用方时区');
eq(life.nextDailyOccurrence({ hour: 7, minute: 30 }, T0, { timeZone: 'America/New_York' }), utc('2026-12-19T12:30:00.000Z'), 'UTC-5 时区 07:30 换算正确');
ok(life.nextDailyOccurrence({ hour: 7, minute: 30 }, utc('2026-03-08T06:00:00.000Z'), { timeZone: 'America/New_York' }) === utc('2026-03-08T11:30:00.000Z'), '夏令时切换日（03-08）07:30 仍为本地 07:30（EDT）');
ok(life.nextDailyOccurrence({ hour: 7, minute: 30 }, utc('2026-03-07T06:00:00.000Z'), { timeZone: 'America/New_York' }) === utc('2026-03-07T12:30:00.000Z'), '夏令时切换前一天 07:30 为 EST');

// ── 4) 闹铃 CRUD 与校验 ───────────────────────────────────────────────────
let state = life.birthLife({ now: T0 });
const addOnce = (st, input, extra = {}) => life.addAlarm(st, input, { now: extra.now ?? T0, by: extra.by ?? 'main', timeZone: TZ, ...(extra.id ? { id: extra.id } : {}) });
const badKind = addOnce(state, { kind: 'weekly', at: T0 + HOUR });
ok(badKind.ok === false && badKind.code === 'ALARM_KIND', '拒绝未知闹铃类型');
const badTime = addOnce(state, { kind: 'once', at: 'abc' });
ok(badTime.ok === false && badTime.code === 'ALARM_TIME', '拒绝无效一次性时间');
const badDaily = addOnce(state, { kind: 'daily', hour: 24, minute: 0 });
ok(badDaily.ok === false && badDaily.code === 'ALARM_TIME', '拒绝非法每日时间');
const past = addOnce(state, { kind: 'once', at: T0 });
ok(past.ok === false && past.code === 'ALARM_IN_PAST', '拒绝过去的一次性闹铃');

const a1 = addOnce(state, { kind: 'once', at: T0 + 2 * HOUR, label: '  交稿提醒  ', id: 'once-1' }, { by: 'main' });
ok(a1.ok && a1.alarm.id === 'once-1' && a1.alarm.label === '交稿提醒' && a1.alarm.status === 'pending' && a1.alarm.createdBy === 'main', '新增一次性闹铃（label trim）');
state = a1.life;
const a2 = addOnce(state, { kind: 'daily', hour: 7, minute: 30, label: '起床', id: 'daily-1' }, { by: 'owner' });
ok(a2.ok && a2.alarm.timeZone === TZ && a2.alarm.hour === 7 && a2.alarm.minute === 30, '新增每日闹铃（注入时区）');
state = a2.life;
const a3 = addOnce(state, { kind: 'daily', hour: 23, minute: 0, label: '复盘', id: 'daily-2' });
ok(a3.ok, '新增第二个每日闹铃');
state = a3.life;
const dupId = addOnce(state, { kind: 'once', at: T0 + 3 * HOUR, id: 'once-1' });
ok(dupId.ok && dupId.alarm.id !== 'once-1' && dupId.life.alarms.length === 4, '重复 id 自动换新 id');
eq(state.alarms.filter((a) => a.status === 'pending').length, 3, '多个闹铃并存（1 一次性 + 2 每日）');

const next1 = life.nextAlarmEntry(state, { now: T0 + 10 * MIN, timeZone: TZ });
eq(next1.alarm.id, 'once-1', 'nextAlarmEntry 取最近到期（一次性 02:00）');
eq(next1.remainingMs, 2 * HOUR - 10 * MIN, '剩余时间 = nextAt - now');
eq(life.nextAlarmEntry(state, { now: T0, timeZone: TZ }).nextAt, T0 + 2 * HOUR, '01:00 时最近是 02:00 一次性');
const afterOnceFire = life.fireDueAlarms(state, { now: T0 + 2 * HOUR, timeZone: TZ }).life;
eq(life.nextAlarmEntry(afterOnceFire, { now: T0 + 2 * HOUR + 1, timeZone: TZ }).alarm.id, 'daily-1', '一次性到期消耗后最近是每日 07:30');
ok(life.nextAlarmEntry(life.birthLife({ now: T0 }), { now: T0, timeZone: TZ }) === null, '没有启用闹铃 → nextAlarmEntry=null');

const updLabel = life.updateAlarm(state, 'daily-1', { label: '早起' }, { now: T0 + MIN, timeZone: TZ });
ok(updLabel.ok && updLabel.alarm.label === '早起' && updLabel.alarm.hour === 7 && updLabel.alarm.minute === 30, '改标签不动时间');
eq(updLabel.alarm.anchorAt, state.alarms.find((a) => a.id === 'daily-1').anchorAt, '只改标签不重置 anchorAt');
const updTime = life.updateAlarm(updLabel.life, 'daily-1', { hour: 6, minute: 45 }, { now: T0 + 2 * MIN, timeZone: TZ });
ok(updTime.ok && updTime.alarm.hour === 6 && updTime.alarm.minute === 45, '改每日时间');
eq(updTime.alarm.anchorAt, T0 + 2 * MIN, '改时间重设 anchorAt');
const updKind = life.updateAlarm(updTime.life, 'daily-1', { kind: 'once', at: T0 + 5 * HOUR }, { now: T0 + 3 * MIN, timeZone: TZ });
ok(updKind.ok && updKind.alarm.kind === 'once' && updKind.alarm.timeZone === '' && updKind.alarm.hour === 0, '每日改一次性清掉每日字段/时区');
const updPast = life.updateAlarm(state, 'once-1', { at: T0 - 1, label: 'x' }, { now: T0, timeZone: TZ });
ok(updPast.ok === false && updPast.code === 'ALARM_IN_PAST', '改成过去的一次性时间被拒');
const updMissing = life.updateAlarm(state, 'no-such', { label: 'x' }, { now: T0 });
ok(updMissing.ok === false && updMissing.code === 'ALARM_NOT_FOUND', '修改不存在的闹铃');
const disabled = life.updateAlarm(state, 'daily-2', { enabled: false }, { now: T0 + MIN, timeZone: TZ });
ok(disabled.ok && disabled.alarm.enabled === false && disabled.alarm.status === 'pending', '暂停闹铃保留 pending');
ok(!life.listAlarms(disabled.life, { now: T0 + MIN, timeZone: TZ }).some((a) => a.id === 'daily-2'), '暂停的闹铃不在活跃列表');
ok(life.listAlarms(disabled.life, { now: T0 + MIN, timeZone: TZ, includeInactive: true }).some((a) => a.id === 'daily-2'), 'includeInactive 可看暂停项');
const cancelled = life.cancelAlarm(state, 'once-1', { now: T0 + MIN, by: 'owner', timeZone: TZ });
ok(cancelled.ok && cancelled.alarm.status === 'cancelled' && cancelled.alarm.enabled === false && cancelled.alarm.cancelledBy === 'owner', '取消闹铃保留记录');
ok(life.dueAlarmEntries(cancelled.life, { now: T0 + 3 * HOUR, timeZone: TZ }).every((d) => d.alarm.id !== 'once-1'), '已取消闹铃不再到期');
const rearm = life.updateAlarm(cancelled.life, 'once-1', { enabled: true, at: T0 + 4 * HOUR }, { now: T0 + 2 * MIN, timeZone: TZ });
ok(rearm.ok && rearm.alarm.status === 'pending' && rearm.alarm.at === T0 + 4 * HOUR, '取消后改时间可重新启用');
const rearmPast = life.updateAlarm(life.cancelAlarm(state, 'once-1', { now: T0 + MIN }).life, 'once-1', { enabled: true }, { now: T0 + 3 * HOUR });
ok(rearmPast.ok === false && rearmPast.code === 'ALARM_IN_PAST', '已取消的过去一次性闹铃不能直接复活');

// ── 5) 到期选择：多个一次性+每日、已醒不叫、睡眠只醒一次 ───────────────────
let plan = life.birthLife({ now: T0 });
plan = life.addAlarm(plan, { kind: 'once', at: local('2026-12-19T07:30:00'), label: '一次性A', id: 'o1' }, { now: T0, id: 'o1' }).life;
plan = life.addAlarm(plan, { kind: 'once', at: local('2026-12-19T07:30:00'), label: '一次性B', id: 'o2' }, { now: T0, id: 'o2' }).life;
plan = life.addAlarm(plan, { kind: 'daily', hour: 7, minute: 30, label: '每天', id: 'd1' }, { now: T0, id: 'd1' }).life;
ok(life.dueAlarmEntries(plan, { now: local('2026-12-19T07:29:59'), timeZone: TZ }).length === 0, '到点前 1 秒没有到期');
const dueAt730 = life.dueAlarmEntries(plan, { now: local('2026-12-19T07:30:00'), timeZone: TZ });
eq(dueAt730.length, 3, '到点瞬间三个闹铃同时到期');
ok(dueAt730.every((d) => d.dueAt === local('2026-12-19T07:30:00') && d.catchUp === false), '到期时刻一致且不算错过');
// 已醒时到点：只消耗，不叫醒
const awakeFire = life.fireDueAlarms(plan, { now: local('2026-12-19T07:30:00'), timeZone: TZ });
ok(awakeFire.woke === false && awakeFire.fired.length === 3 && awakeFire.life.state === 'awake', '已醒到点：消耗三个闹铃但不叫醒');
eq(awakeFire.life.lastAlarmFiredAt, local('2026-12-19T07:30:00'), '已醒消耗也记 lastAlarmFiredAt');
ok(awakeFire.life.alarms.find((a) => a.id === 'o1').status === 'fired' && awakeFire.life.alarms.find((a) => a.id === 'd1').lastFiredAt === local('2026-12-19T07:30:00'), '一次性→fired；每日→lastFiredAt');
ok(life.dueAlarmEntries(awakeFire.life, { now: local('2026-12-19T07:31:00'), timeZone: TZ }).length === 0, '同一到期时刻不重复触发（每日不重复、一次性不再到期）');
eq(life.dueAlarmEntries(awakeFire.life, { now: local('2026-12-20T07:30:00'), timeZone: TZ }).length, 1, '次日 07:30 每日闹铃再次到期（一次性不参与）');
const fireAwakeAgain = life.fireDueAlarms(awakeFire.life, { now: local('2026-12-20T07:30:00'), timeZone: TZ });
ok(fireAwakeAgain.woke === false && fireAwakeAgain.fired.length === 1 && fireAwakeAgain.fired[0].id === 'd1', '次日仍醒着：只推进每日闹铃');

// 睡眠中：三个同时到期也只醒一次
const asleep = life.enterSleep(plan, { now: local('2026-12-18T23:00:00'), reason: '睡' }).life;
const sleepFire = life.fireDueAlarms(asleep, { now: local('2026-12-19T07:30:00'), timeZone: TZ });
ok(sleepFire.woke === true && sleepFire.fired.length === 3, '睡眠中同时到期三个闹铃：只醒一次（fired 三条）');
eq(sleepFire.life.state, 'awake', '闹铃到点→awake');
eq(sleepFire.life.awakeReason, 'alarm', 'awakeReason=alarm');
ok(sleepFire.wake.source === 'alarm' && sleepFire.wake.catchUp === false && sleepFire.wake.alarmId === 'd1', '主闹铃取最后一个到期项，非错过');
eq(sleepFire.life.lastAlarmFiredAt, local('2026-12-19T07:30:00'), 'lastAlarmFiredAt=now');
eq(sleepFire.life.lastWakeAt, local('2026-12-19T07:30:00'), 'lastWakeAt=now');
eq(sleepFire.life.sleepStartedAt, 0, '醒来 sleepStartedAt 归零');
const sleepFireAgain = life.fireDueAlarms(sleepFire.life, { now: local('2026-12-19T07:31:00'), timeZone: TZ });
ok(sleepFireAgain.woke === false && sleepFireAgain.fired.length === 0, '已醒后不重复叫');
eq(life.fireDueAlarms(asleep, { now: local('2026-12-19T07:30:00'), timeZone: TZ }).life.wakeCount, 1, '一次到期只增加一次 wakeCount');

// 错过补醒一次：一次性（离线 3 小时后回来）
const onceMissed = life.addAlarm(life.enterSleep(life.birthLife({ now: T0 }), { now: T0 }).life, { kind: 'once', at: T0 + HOUR, label: '停电错过的闹铃', id: 'miss1' }, { now: T0, id: 'miss1' }).life;
const catchFire = life.fireDueAlarms(onceMissed, { now: T0 + 4 * HOUR, timeZone: TZ });
ok(catchFire.woke === true && catchFire.fired.length === 1 && catchFire.fired[0].catchUp === true && catchFire.wake.catchUp === true, '一次性闹铃错过 → 补醒一次且标 catchUp');
ok(catchFire.life.alarms[0].status === 'fired' && catchFire.life.lastWake.catchUp === true, '补醒后一次性闹铃消耗、lastWake 标 catchUp');
ok(life.fireDueAlarms(catchFire.life, { now: T0 + 5 * HOUR, timeZone: TZ }).fired.length === 0, '补醒后不再重复触发');
const justLate = life.fireDueAlarms(onceMissed, { now: T0 + HOUR + 30_000, timeZone: TZ });
ok(justLate.woke === true && justLate.wake.catchUp === false, '小延迟（<60s 宽限）不算错过');
const graceOff = life.fireDueAlarms(onceMissed, { now: T0 + HOUR + 30_000, timeZone: TZ, catchUpGraceMs: 1000 });
ok(graceOff.wake.catchUp === true, 'catchUpGraceMs 可注入');

// 每日错过多天：只补最近一次到期、只醒一次
const dailyMissed = life.enterSleep(life.addAlarm(life.birthLife({ now: T0 }), { kind: 'daily', hour: 7, minute: 30, label: '每天七点半', id: 'dmiss' }, { now: T0, id: 'dmiss' }).life, { now: T0 }).life;
const after3Days = local('2026-12-22T09:00:00');
const dailyFire = life.fireDueAlarms(dailyMissed, { now: after3Days, timeZone: TZ });
ok(dailyFire.woke === true && dailyFire.fired.length === 1, '每日闹铃离线 3 天：只补一次（不三次）');
eq(dailyFire.fired[0].dueAt, local('2026-12-22T07:30:00'), '补的是最近一次到期（12-22 07:30）');
ok(dailyFire.fired[0].catchUp === true, '补醒标 catchUp');
ok(life.fireDueAlarms(dailyFire.life, { now: after3Days + MIN, timeZone: TZ }).fired.length === 0, '补醒后同一天不重复');
eq(life.dueAlarmEntries(life.enterSleep(dailyFire.life, { now: after3Days + 2 * HOUR }).life, { now: after3Days + 2 * HOUR + MIN, timeZone: TZ }).length, 0, '醒来后再次入睡，今天已过的每日闹铃不再补叫');

// 无闹铃无限睡 / 有闹铃的剩余时间与文案 / 快照
const noAlarm = life.enterSleep(life.birthLife({ now: T0 }), { now: T0, reason: '没闹铃' }).life;
ok(life.nextAlarmEntry(noAlarm, { now: T0 + 10 * HOUR, timeZone: TZ }) === null, '无闹铃 → 没有下一个闹铃');
const snapNoAlarm = life.lifeSnapshot(noAlarm, { now: T0 + 10 * HOUR, timeZone: TZ });
ok(snapNoAlarm.sleeping === true && snapNoAlarm.remainingMs === null && snapNoAlarm.infiniteSleep === true && snapNoAlarm.queueing === true, '无闹铃睡眠快照：无限、排队标记');
ok(snapNoAlarm.text.includes('无闹铃') && snapNoAlarm.text.includes('一直睡'), '无闹铃提示文案');
ok(!snapNoAlarm.text.includes('data') && !/[A-Za-z]:\\/.test(snapNoAlarm.text), '提示文案不含路径');
const snapSleep = life.lifeSnapshot(asleep, { now: local('2026-12-19T01:00:00'), timeZone: TZ });
ok(snapSleep.sleeping && snapSleep.nextAlarmId === 'once-1' && snapSleep.nextAlarmAt === local('2026-12-19T07:30:00') || snapSleep.nextAlarmAt === local('2026-12-19T07:30:00'), '睡眠快照给下一个闹铃时刻');
eq(snapSleep.remainingMs, 6.5 * HOUR, '睡眠快照 remainingMs = 下一个闹铃 - now');
ok(snapSleep.alarmCount === 3 && snapSleep.alarms.length === 3, '快照列出全部活跃闹铃');
ok(snapSleep.alarms.every((a) => typeof a.text === 'string' && a.text.length > 0 && a.active === true), '快照闹铃带文案与 active');
ok(snapSleep.text.includes('睡着') && snapSleep.text.includes('07:30') && snapSleep.text.includes('6 小时 30 分钟'), '睡眠提示文案含剩余时间', snapSleep.text);
const snapAwake = life.lifeSnapshot(life.wakeLife(asleep, { now: local('2026-12-19T06:00:00'), source: 'manual' }).life, { now: local('2026-12-19T06:30:00'), timeZone: TZ });
ok(snapAwake.awake === true && snapAwake.sleeping === false && snapAwake.remainingMs === null && snapAwake.infiniteSleep === false && snapAwake.queueing === false && snapAwake.alarmCount === 3, '清醒快照：无剩余睡眠、无排队、闹铃仍可看');
ok(snapAwake.text.includes('醒着') && snapAwake.text.includes('手动唤醒') && snapAwake.text.includes('30 分钟'), '清醒提示文案', snapAwake.text);
eq(life.alarmText({ kind: 'daily', hour: 7, minute: 5, label: '起床' }, { timeZone: TZ }), '每日 07:05「起床」', '每日闹铃文案');
ok(life.alarmText({ kind: 'once', at: local('2026-12-20T08:00:00'), label: '面试' }, { timeZone: TZ }).includes('2026-12-20 08:00'), '一次性闹铃文案带本地时间');
eq(life.remainingText(null), '无限', 'remainingText(null)=无限');
eq(life.remainingText(30_000), '不到 1 分钟', 'remainingText(<1min)');
eq(life.remainingText(2 * HOUR + 5 * MIN), '2 小时 5 分钟', 'remainingText 小时+分钟');
eq(life.remainingText(DAY + 2 * HOUR), '1 天 2 小时', 'remainingText 天+小时');
eq(life.fireDueAlarms(asleep, { now: local('2026-12-19T07:00:00'), timeZone: TZ }).fired.length, 0, '07:00 未到 07:30 不触发');
// 昨日 07:30 已错过的每日：在 09:00 首次看到 → 补醒一次
const dailyMorningMiss = life.addAlarm(life.birthLife({ now: T0 }), { kind: 'daily', hour: 7, minute: 30, id: 'dm2' }, { now: T0, id: 'dm2' }).life;
const afternoonSleep = life.enterSleep(dailyMorningMiss, { now: local('2026-12-19T08:00:00') }).life;
const missDaily = life.fireDueAlarms(afternoonSleep, { now: local('2026-12-19T09:00:00'), timeZone: TZ });
ok(missDaily.woke === true && missDaily.fired[0].catchUp === true && missDaily.fired[0].dueAt === local('2026-12-19T07:30:00'), '睡着时错过当天每日闹铃 → 09:00 补醒一次');

// pruneAlarms 只清理陈旧记录
const many = { ...plan, alarms: [...plan.alarms, { id: 'old1', kind: 'once', at: T0 + 1000, label: '', enabled: false, status: 'fired', createdAt: T0, updatedAt: T0, anchorAt: T0, firedAt: T0 + 1000, lastFiredAt: T0 + 1000, lastDueAt: 0, cancelledAt: 0, timeZone: '', hour: 0, minute: 0, createdBy: '', cancelledBy: '' }] };
const pruned = life.pruneAlarms(many, { now: T0, keep: 0 });
ok(pruned.alarms.every((a) => a.status === 'pending') && pruned.alarms.length === 3, 'pruneAlarms keep=0 只留 pending');

// 旧 mainEnergyMode 迁移提示（仅提示，不执行）
const hintSleep = life.legacyMigrationHints({ rawState: { mainEnergyMode: 'sleep' } });
ok(hintSleep.migrate === false && hintSleep.action === 'backup-and-awake' && hintSleep.note.includes('不等于'), '旧 sleep 迁移提示：备份后以 awake 初始化');
ok(life.legacyMigrationHints({ rawState: { mainEnergyMode: 'sleep' }, hasLifeFile: true }).action === 'keep', '已有 life.json 时忽略旧字段');
ok(life.legacyMigrationHints({ rawState: {} }).action === 'awake-default', '缺失 life.json 默认 awake');

// 模块纯净性（不读盘/不取真实时钟/不读环境）
const src = fs.readFileSync(path.join(ROOT, 'src/role-runtime/life.js'), 'utf8');
ok(!/from\s+['"](?:node:)?fs['"]|writeFile|readFileSync|process\.env/.test(src), 'life.js 不读盘/不读环境');
ok(!/Date\.now\s*\(|new Date\s*\(\s*\)/.test(src), 'life.js 不取真实时钟（时间全部由调用方传入）');
ok(!/setTimeout|setInterval/.test(src), 'life.js 不带定时器');

if (failures) {
  console.error(`\n❌ test-role-life 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-role-life 通过（${passed} 项断言）`);
