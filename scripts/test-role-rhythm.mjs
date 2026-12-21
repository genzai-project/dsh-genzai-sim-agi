#!/usr/bin/env node
// @domain main
// @fast
/**
 * test-role-rhythm.mjs —— P74-R10 主循环心跳与自驱节律纯逻辑（src/role-runtime/rhythm.js）。
 * 纯函数 + 假时钟（epoch 毫秒常量）：不读真实时钟/不读 data/不写盘/不起进程/不联网。
 * 钉住：三层节拍（state 零模型、self 默认 30 分钟、active 默认 7.5 分钟）、active 优先/无活回落 self、
 * 配置归一/校验（坏值回默认/fail-safe）、睡眠/禁用/安静/预算/非主循环/真实事件冷却门、
 * 同一时刻只一节拍/重复调用与跨重启不重复/时钟回拨与未来异常值、角色调整 cadence 不立即触发、
 * 极小“节律包”600 字上限/固定声明/不冒充外部消息/无事项不编造、纯模块无 fs import/定时器/真实时钟。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as rhythm from '../src/role-runtime/rhythm.js';
import * as rr from '../src/role-runtime/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
const isNone = (p) => p && p.action === 'none' && p.wake === false && p.event === '';

const MIN = 60_000;
const HOUR = 3_600_000;
const local = (s) => Date.parse(`${s}+08:00`);
const T0 = local('2026-12-19T09:00:00');
const base = rhythm.birthRhythm({ now: T0, characterId: 'char-a' });
const inputs = (over = {}) => ({
  now: T0, surface: 'main', lifeState: 'awake', config: { enabled: true },
  budgetRemaining: 1000, hasActiveWork: false, timeZone: 'Asia/Shanghai', ...over,
});

// ── 1) 导出/默认值/结构 ────────────────────────────────────────────────────────
eq(rr.planRhythm, rhythm.planRhythm, 'index.js 再导出 planRhythm（同一引用）');
eq(rr.RHYTHM_DEFAULTS, rhythm.RHYTHM_DEFAULTS, 'index.js 再导出 RHYTHM_DEFAULTS（同一对象）');
ok(rhythm.RHYTHM_BEATS.join(',') === 'state,self,active' && rhythm.RHYTHM_MODEL_BEATS.join(',') === 'self,active' && rhythm.RHYTHM_ACTIONS.join(',') === 'none,self,active', '三层节拍 state/self/active、仅 self/active 可模型唤醒、action 枚举 none/self/active');
ok(rhythm.RHYTHM_DEFAULTS.enabled === true && rhythm.RHYTHM_DEFAULTS.selfMinutes === 30 && rhythm.RHYTHM_DEFAULTS.activeMinutes === 7.5 && rhythm.RHYTHM_DEFAULTS.stateIntervalSeconds === 45, '默认 enabled=true、self=30 分钟、active=7.5 分钟、状态心跳 45 秒（30–60 秒内）');
ok(rhythm.RHYTHM_DEFAULTS.realEventCooldownMs === 5 * MIN && rhythm.RHYTHM_DEFAULTS.minBudgetRemaining === 0 && rhythm.RHYTHM_DEFAULTS.quietHours.length === 0, '默认真实事件冷却 5 分钟、预算阈值 0、无安静时段');
ok(rhythm.RHYTHM_LIMITS.selfMinutes.min === 5 && rhythm.RHYTHM_LIMITS.selfMinutes.max === 720 && rhythm.RHYTHM_LIMITS.activeMinutes.min === 5 && rhythm.RHYTHM_LIMITS.activeMinutes.max === 10, '可调范围：self 5–720 分钟、active 5–10 分钟');
ok(rhythm.RHYTHM_PACKET_LIMITS.maxChars === 600 && rhythm.RHYTHM_PACKET_LIMITS.maxItems === 5 && rhythm.RHYTHM_PACKET_LIMITS.maxActiveTasks === 3, '节律包上限：600 字 / 5 条事项 / 3 条活跃任务');
ok(base.version === 1 && base.startedAt === T0 && base.lastBeatAt === 0 && base.lastBeatKind === '' && base.lastRealEventAt === 0 && base.characterId === 'char-a', 'birthRhythm：版本/startedAt/未心跳/空 kind/角色 id');
ok(rhythm.normalizeRhythm(null).lastStateAt === 0 && rhythm.normalizeRhythm('garbage').lastBeatAt === 0, 'normalizeRhythm 缺失/损坏 → 安全默认');
ok(rhythm.normalizeRhythm({ lastSelfAt: T0 + MIN }).lastBeatAt === T0 + MIN && rhythm.normalizeRhythm({ lastSelfAt: T0 + MIN }).lastBeatKind === 'self', 'normalizeRhythm 旧状态只有 lastSelfAt 时补齐 lastBeatAt/kind');
ok(rhythm.normalizeRhythm({ lastSelfAt: 'bad', lastBeatAt: -5, adjustedAt: NaN }).lastBeatAt === 0 && rhythm.normalizeRhythm({ lastSelfAt: 'bad', lastBeatAt: -5 }).adjustedAt === 0, 'normalizeRhythm 非数值/负时间戳回 0');

// ── 2) 配置归一/校验 ──────────────────────────────────────────────────────────
const dc = rhythm.normalizeRhythmConfig();
ok(dc.selfMinutes === 30 && dc.activeMinutes === 7.5 && dc.enabled === true && dc.stateIntervalSeconds === 45 && dc.quietHours.length === 0, 'normalizeRhythmConfig 缺省 = 默认配置');
const cc = rhythm.normalizeRhythmConfig({
  selfMinutes: 60, activeMinutes: 5, stateIntervalSeconds: 30, enabled: false,
  minBudgetRemaining: 500, realEventCooldownMs: 0,
  quietHours: ['22:00-07:00', { start: '12:00', end: '13:30' }],
});
ok(cc.selfMinutes === 60 && cc.activeMinutes === 5 && cc.stateIntervalSeconds === 30 && cc.enabled === false && cc.minBudgetRemaining === 500 && cc.realEventCooldownMs === 0, '合法自定义配置逐项保留');
ok(cc.quietHours.length === 2 && cc.quietHours[0].start === '22:00' && cc.quietHours[0].end === '07:00' && cc.quietHours[1].start === '12:00' && cc.quietHours[1].end === '13:30', '安静时段字符串/对象两种写法归一为 HH:MM 对象');
ok(rhythm.normalizeRhythmConfig({ selfMinutes: 4 }).selfMinutes === 30 && rhythm.normalizeRhythmConfig({ selfMinutes: 721 }).selfMinutes === 30 && rhythm.normalizeRhythmConfig({ selfMinutes: '45' }).selfMinutes === 30 && rhythm.normalizeRhythmConfig({ selfMinutes: NaN }).selfMinutes === 30 && rhythm.normalizeRhythmConfig({ activeMinutes: 4.9 }).activeMinutes === 7.5 && rhythm.normalizeRhythmConfig({ activeMinutes: 10.1 }).activeMinutes === 7.5 && rhythm.normalizeRhythmConfig({ activeMinutes: 'x' }).activeMinutes === 7.5, '坏/越界/字符串 selfMinutes 回 30、activeMinutes 回 7.5');
ok(rhythm.normalizeRhythmConfig({ selfMinutes: 5 }).selfMinutes === 5 && rhythm.normalizeRhythmConfig({ selfMinutes: 720 }).selfMinutes === 720 && rhythm.normalizeRhythmConfig({ activeMinutes: 5 }).activeMinutes === 5 && rhythm.normalizeRhythmConfig({ activeMinutes: 10 }).activeMinutes === 10, '边界值 self 5/720、active 5/10 接受');
ok(rhythm.normalizeRhythmConfig({ enabled: 'no' }).enabled === true && rhythm.normalizeRhythmConfig({ enabled: false }).enabled === false && rhythm.normalizeRhythmConfig({ stateIntervalSeconds: 10 }).stateIntervalSeconds === 45 && rhythm.normalizeRhythmConfig({ stateIntervalSeconds: 61 }).stateIntervalSeconds === 45 && rhythm.normalizeRhythmConfig({ stateIntervalSeconds: 30 }).stateIntervalSeconds === 30 && rhythm.normalizeRhythmConfig({ stateIntervalSeconds: 60 }).stateIntervalSeconds === 60, 'enabled 仅严格 false 关闭（坏值回 true）；stateIntervalSeconds 仅 30–60 内接受，越界回 45');
ok(rhythm.normalizeRhythmConfig({ minBudgetRemaining: -1 }).minBudgetRemaining === 0 && rhythm.normalizeRhythmConfig({ minBudgetRemaining: '100' }).minBudgetRemaining === 0 && rhythm.normalizeRhythmConfig({ minBudgetRemaining: 250 }).minBudgetRemaining === 250, 'minBudgetRemaining：负数/字符串回 0，合法数值保留');
ok(rhythm.normalizeRhythmConfig({ realEventCooldownMs: -1 }).realEventCooldownMs === 300_000 && rhythm.normalizeRhythmConfig({ realEventCooldownMs: 25 * HOUR }).realEventCooldownMs === 300_000 && rhythm.normalizeRhythmConfig({ realEventCooldownMs: 0 }).realEventCooldownMs === 0, 'realEventCooldownMs：负数/超上限回 5 分钟，0 合法');
ok(rhythm.normalizeRhythmConfig({ quietHours: [{ start: '25:00', end: '07:00' }, 'bad', '21:00-23:00', { start: '08:00', end: '08:00' }] }).quietHours.length === 1 && rhythm.normalizeRhythmConfig({ quietHours: '23:00-07:00' }).quietHours.length === 0 && rhythm.normalizeRhythmConfig(null).quietHours.length === 0, 'quietHours 坏项/起止相同项逐条丢弃，非数组/空输入回默认空');
const v = rhythm.validateRhythmConfig({ selfMinutes: 45, activeMinutes: 12, quietHours: 'x' }, { base: { selfMinutes: 50, activeMinutes: 8 } });
ok(v.ok === false && v.errors.length === 2 && v.errors[0].field === 'activeMinutes' && v.errors[1].field === 'quietHours', 'validateRhythmConfig：坏值 ok=false 并逐字段列错');
ok(v.config.selfMinutes === 45 && v.config.activeMinutes === 8, 'validateRhythmConfig：合法字段生效、坏字段保留 base 值');
ok(rhythm.validateRhythmConfig({ selfMinutes: 45 }).ok === true && rhythm.validateRhythmConfig({}).ok === true && rhythm.validateRhythmConfig({ unknownKey: 1 }).ok === true, 'validateRhythmConfig：合法/空/未知字段 patch ok=true');
ok(rhythm.validateRhythmConfig(null).ok === false && rhythm.validateRhythmConfig({ enabled: 'yes', selfMinutes: 3, activeMinutes: 11, stateIntervalSeconds: 5, minBudgetRemaining: -3, realEventCooldownMs: -1 }).errors.length === 6, 'validateRhythmConfig：非对象拒绝，6 个坏字段全部报错');

// ── 3) 默认 cadence / active 优先 / 回落 self / 同一时刻只一节拍 ──────────────
const at30 = T0 + 30 * MIN;
let p = rhythm.planRhythm(base, inputs({ now: at30 - MIN }));
ok(isNone(p) && p.reason === 'not-due' && p.dueAt === at30 && p.candidate === 'self', '默认 30 分钟前不 due，dueAt = startedAt + 30 分钟');
p = rhythm.planRhythm(base, inputs({ now: at30 }));
ok(p.action === 'self' && p.wake === true && p.reason === 'due-self' && p.event === 'rhythm.self-heartbeat' && p.candidate === 'self', '无活：默认 30 分钟到点即 self（事件 rhythm.self-heartbeat）');
ok(p.changed === true && p.changedState.lastSelfAt === at30 && p.changedState.lastBeatAt === at30 && p.changedState.lastBeatKind === 'self' && p.changedState.beatCount === 1 && p.changedState.lastActiveAt === 0, 'self 节拍写 lastSelfAt/lastBeatAt/kind/计数，不写 lastActiveAt');
const afterSelf = p.changedState;
const pRepeatPure = rhythm.planRhythm(base, inputs({ now: at30 }));
ok(base.lastBeatAt === 0 && base.lastSelfAt === 0 && base.updatedAt === T0 && JSON.stringify(pRepeatPure) === JSON.stringify(p), 'planRhythm 是纯函数：不修改入参，同一输入重复调用结果完全一致');
p = rhythm.planRhythm(afterSelf, inputs({ now: at30 }));
ok(isNone(p) && p.reason === 'not-due' && p.dueAt === at30 + 30 * MIN && p.changed === false, '应用 changedState 后同一时刻不重复触发；下次 = 上次节拍 + 30 分钟');
p = rhythm.planRhythm(base, inputs({ now: T0 + 8 * MIN, hasActiveWork: true }));
ok(p.action === 'active' && p.wake === true && p.reason === 'due-active' && p.event === 'rhythm.active-heartbeat' && p.candidate === 'active', '有活：默认 7.5 分钟到点即 active（优先，事件 rhythm.active-heartbeat）');
ok(p.changedState.lastActiveAt === T0 + 8 * MIN && p.changedState.lastBeatAt === T0 + 8 * MIN && p.changedState.lastBeatKind === 'active' && p.changedState.lastSelfAt === 0, 'active 节拍写 lastActiveAt/lastBeatAt/kind，不写 lastSelfAt');
const afterActive = p.changedState;
p = rhythm.planRhythm(base, inputs({ now: T0 + 7 * MIN, hasActiveWork: true }));
ok(isNone(p) && p.reason === 'not-due' && p.candidate === 'active' && p.dueAt === T0 + 7.5 * MIN, '有活但未到 7.5 分钟不 due，候选只有 active');
const pStr = rhythm.planRhythm(base, inputs({ now: at30, hasActiveWork: 'yes' }));
const pOne = rhythm.planRhythm(base, inputs({ now: at30, hasActiveWork: 1 }));
ok(pStr.action === 'self' && pStr.reason === 'due-self' && pOne.action === 'self', 'hasActiveWork 非严格 true（字符串/数字 1）不启用 active，回落 self');
const pActAgain = rhythm.planRhythm(afterActive, inputs({ now: T0 + 8 * MIN + MIN, hasActiveWork: true }));
const pFallback = rhythm.planRhythm(afterActive, inputs({ now: T0 + 8 * MIN + MIN, hasActiveWork: false }));
ok(isNone(pActAgain) && pActAgain.reason === 'not-due' && pActAgain.dueAt === T0 + 15.5 * MIN && isNone(pFallback) && pFallback.candidate === 'self' && pFallback.dueAt === T0 + 8 * MIN + 30 * MIN, 'active 后再调仍等满 7.5 分钟；有活结束后回落 self 且自上次模型节拍起计满 30 分钟');
const pBeforeActive = rhythm.planRhythm(afterSelf, inputs({ now: T0 + 31 * MIN, hasActiveWork: true }));
p = rhythm.planRhythm(afterSelf, inputs({ now: T0 + 37.5 * MIN, hasActiveWork: true }));
ok(isNone(pBeforeActive) && pBeforeActive.candidate === 'active' && pBeforeActive.dueAt === T0 + 37.5 * MIN && p.action === 'active' && p.changedState.lastBeatAt === T0 + 37.5 * MIN && p.changedState.beatCount === 2, 'self 后开始有活：active 从上次模型节拍起计 7.5 分钟，到点只出 active 这一拍（同一时刻不会 self+active 两条）');
p = rhythm.planRhythm(base, inputs({ now: T0 + 45 * MIN }));
ok(p.action === 'self' && p.changedState.lastBeatAt === T0 + 45 * MIN && new Set(rhythm.RHYTHM_ACTIONS).size === 3, '空闲 45 分钟也只补一拍 self，不按欠账连发多次；action 枚举无重复');

// ── 4) 状态心跳零模型、与自驱独立、tickRhythm 组合 ───────────────────────────
let sb = rhythm.stateHeartbeat(base, { now: T0, config: { enabled: true } });
ok(sb.ok === true && sb.beat === true && sb.wake === false && (sb.action === 'none' || sb.action === 'state') && sb.kind === 'state', '状态心跳到点：只记 state，wake 恒 false，action 绝不是 self/active');
ok(sb.changedState.lastStateAt === T0 && sb.changedState.stateBeatCount === 1 && sb.changedState.lastBeatAt === 0 && sb.changedState.lastSelfAt === 0, '状态心跳写 lastStateAt/计数，不写任何模型节拍字段');
const sb0 = sb.changedState;
const sbShort = rhythm.stateHeartbeat(sb0, { now: T0 + 10_000, config: { enabled: true } });
ok(sbShort.beat === false && sbShort.changed === false && sbShort.reason === 'not-due' && sbShort.wake === false, '状态心跳未到 45 秒不重复、不改状态');
sb = rhythm.stateHeartbeat(sb0, { now: T0 + 45_000, config: { enabled: true } });
ok(sb.beat === true && sb.changedState.lastStateAt === T0 + 45_000 && sb.changedState.stateBeatCount === 2, '状态心跳满 45 秒再记一次');
let st = base;
let allStateZero = true;
for (let i = 1; i <= 40; i += 1) {
  const one = rhythm.stateHeartbeat(st, { now: T0 + i * 45_000, config: { enabled: true } });
  allStateZero = allStateZero && one.wake === false && (one.action === 'none' || one.action === 'state') && one.changedState.lastBeatAt === 0;
  st = one.changedState;
}
ok(allStateZero && st.lastBeatAt === 0 && st.lastSelfAt === 0 && st.lastActiveAt === 0 && st.lastStateAt === T0 + 40 * 45_000 && st.stateBeatCount === 40, '连续 40 次状态心跳全部零模型、不写模型节拍字段，独立推进 lastStateAt/计数');
p = rhythm.planRhythm(st, inputs({ now: at30 }));
ok(p.action === 'self' && p.dueAt === at30, '状态心跳再多也不重置/推迟 self 节拍（自驱仍按 30 分钟到点）');
const sbForce = rhythm.stateHeartbeat(sb0, { now: T0 + 1_000, config: { enabled: true }, force: true });
ok(sbForce.beat === true && sbForce.reason === 'forced' && sbForce.changedState.lastStateAt === T0 + 1_000, 'force=true 可每 tick 记状态心跳（仍零模型）');
const tick = rhythm.tickRhythm(base, inputs({ now: T0 + 31 * MIN }));
ok(tick.action === 'self' && tick.wake === true && tick.stateBeat === true && tick.stateReason === 'due' && tick.changedState.lastStateAt === T0 + 31 * MIN && tick.changedState.lastSelfAt === T0 + 31 * MIN && tick.changedState.lastBeatAt === T0 + 31 * MIN, 'tickRhythm：到点时同一 tick 先做零模型状态心跳、再出一个 self 模型节拍，changedState 同时含两者');
const tickIdle = rhythm.tickRhythm(sb0, inputs({ now: T0 + 10_000 }));
ok(tickIdle.action === 'none' && tickIdle.wake === false && tickIdle.stateBeat === false && tickIdle.changed === false, 'tickRhythm 未到任何节拍：无模型动作、状态也不变');
p = rhythm.planRhythm(base, inputs({ now: T0 + 60 * MIN, config: { enabled: false } }));
const sbBad = rhythm.stateHeartbeat(base, { now: 0 });
ok(isNone(p) && p.reason === 'disabled' && p.dueAt === 0 && sbBad.ok === false && sbBad.beat === false && sbBad.wake === false && sbBad.reason === 'invalid-now', '总开关 enabled=false 不 due/不排期；状态心跳无效 now 失败关闭、零模型');

// ── 5) 睡眠/非主循环/预算/安静/真实事件冷却门 ────────────────────────────────
p = rhythm.planRhythm(base, inputs({ now: at30, lifeState: 'sleeping' }));
ok(isNone(p) && p.reason === 'sleeping' && p.dueAt === 0 && p.changedState.lastBeatAt === 0, '睡眠（life sleeping）不 due、不写节拍、dueAt=0');
const pAsleep = rhythm.planRhythm(base, inputs({ now: at30, lifeState: 'asleep' }));
const pNoLife = rhythm.planRhythm(base, inputs({ now: at30, lifeState: undefined }));
ok(isNone(pAsleep) && pAsleep.reason === 'not-awake' && isNone(pNoLife) && pNoLife.reason === 'not-awake', '未知/缺失 lifeState 保守不 due（仅明确 awake 才放行）');
for (const surface of ['qq', 'wechat', 'bili', 'work', 'paint', 'chat.qq', 'chat.wechat', 'mobile-room', '', undefined, null]) {
  p = rhythm.planRhythm(base, inputs({ now: at30, surface }));
  ok(isNone(p) && p.reason === 'not-main' && p.dueAt === 0, `非主循环面 surface=${JSON.stringify(surface)} 永远不 due（聊天/执行面无心跳）`);
}
for (const budgetRemaining of [undefined, null, NaN, Infinity, '1000', {}]) {
  p = rhythm.planRhythm(base, inputs({ now: at30, budgetRemaining }));
  ok(isNone(p) && p.reason === 'budget-unknown' && p.dueAt === 0, `预算未知 budgetRemaining=${String(budgetRemaining)} 保守不 due`);
}
const pZeroBudget = rhythm.planRhythm(base, inputs({ now: at30, budgetRemaining: 0 }));
p = rhythm.planRhythm(base, inputs({ now: at30, budgetRemaining: 1000, config: { enabled: true, minBudgetRemaining: 1000 } }));
ok(isNone(pZeroBudget) && pZeroBudget.reason === 'budget-below-threshold' && isNone(p) && p.reason === 'budget-below-threshold', '默认阈值 0：剩余 0 不 due；预算恰好等于阈值也不 due（严格大于）');
p = rhythm.planRhythm(base, inputs({ now: at30, budgetRemaining: 1001, config: { enabled: true, minBudgetRemaining: 1000 } }));
ok(p.action === 'self' && p.wake === true, '预算高于阈值才 due');
const night = local('2026-12-19T06:30:00');
const quietBase = rhythm.birthRhythm({ now: night - HOUR });
const quietCfg = { enabled: true, quietHours: [{ start: '22:00', end: '07:00' }] };
p = rhythm.planRhythm(quietBase, inputs({ now: night, config: quietCfg }));
ok(isNone(p) && p.reason === 'quiet-hours' && p.wake === false && p.dueAt === local('2026-12-19T07:00:00'), '安静时段（06:30，跨午夜 22:00–07:00）不 due，dueAt 推到 07:00');
const pTzShanghai = rhythm.planRhythm(quietBase, inputs({ now: local('2026-12-19T07:30:00'), config: quietCfg, timeZone: 'Asia/Shanghai' }));
p = rhythm.planRhythm(quietBase, inputs({ now: local('2026-12-19T07:30:00'), config: quietCfg, timeZone: 'UTC' }));
ok(pTzShanghai.action === 'self' && pTzShanghai.wake === true && isNone(p) && p.reason === 'quiet-hours', '安静时段按调用方传入时区判断（07:30 上海已出窗可 due；同一时刻 UTC 23:30 仍在 22:00–07:00 内，不 due）');
const middayBase = rhythm.birthRhythm({ now: local('2026-12-19T08:00:00') });
p = rhythm.planRhythm(quietBase, inputs({ now: local('2026-12-19T09:00:00'), config: quietCfg }));
const pDayMidday = rhythm.planRhythm(middayBase, inputs({ now: T0, config: { enabled: true, quietHours: [{ start: '12:00', end: '14:00' }] } }));
ok(p.action === 'self' && p.wake === true && pDayMidday.action === 'self', '白天不在安静时段：正常 due（含非跨午夜 12:00–14:00 在 09:00 不拦）');
const lateBase = rhythm.birthRhythm({ now: local('2026-12-19T22:10:00') });
p = rhythm.planRhythm(lateBase, inputs({ now: local('2026-12-19T23:30:00'), config: quietCfg }));
ok(isNone(p) && p.reason === 'quiet-hours' && p.dueAt === local('2026-12-20T07:00:00'), '跨午夜安静时段（23:30）dueAt 推到次日 07:00');
const quietStartBase = rhythm.birthRhythm({ now: local('2026-12-19T21:00:00') });
const qStart = rhythm.planRhythm(quietStartBase, inputs({ now: local('2026-12-19T22:00:00'), config: quietCfg }));
const quietEndBase = rhythm.birthRhythm({ now: local('2026-12-19T06:00:00') });
const qEnd = rhythm.planRhythm(quietEndBase, inputs({ now: local('2026-12-19T07:00:00'), config: quietCfg }));
ok(qStart.reason === 'quiet-hours' && qEnd.action === 'self', '安静时段边界：起点含（22:00 静）、终点不含（07:00 可 due）');
p = rhythm.planRhythm(base, inputs({ now: at30, lastRealActivityAt: at30 - 2 * MIN }));
ok(isNone(p) && p.reason === 'real-event-cooldown' && p.wake === false && p.dueAt === at30 + 3 * MIN, '刚有真实活动 2 分钟（<5 分钟冷却窗）不 due，dueAt 推迟到冷却结束');
const pCooldownEnd = rhythm.planRhythm(base, inputs({ now: at30, lastRealActivityAt: at30 - 5 * MIN }));
p = rhythm.planRhythm(base, inputs({ now: at30, lastRealActivityAt: at30 - 1, config: { enabled: true, realEventCooldownMs: 0 } }));
ok(pCooldownEnd.action === 'self' && pCooldownEnd.wake === true && p.action === 'self', '距真实活动正好 5 分钟冷却窗结束可 due；realEventCooldownMs=0 时真实活动不推迟');
p = rhythm.planRhythm(base, inputs({ now: at30, hasActiveWork: true, lastRealActivityAt: at30 - MIN }));
ok(isNone(p) && p.reason === 'real-event-cooldown' && p.candidate === 'active', '真实事件冷却同样拦住 active（有活也不抢跑）');
const noted = rhythm.noteRhythmRealEvent(base, { now: at30 - 2 * MIN });
p = rhythm.planRhythm(noted, inputs({ now: at30 }));
const notedBack = rhythm.noteRhythmRealEvent(noted, { now: at30 - 10 * MIN });
ok(noted.lastRealEventAt === at30 - 2 * MIN && noted.lastBeatAt === 0 && isNone(p) && p.reason === 'real-event-cooldown' && p.dueAt === at30 + 3 * MIN && notedBack.lastRealEventAt === at30 - 2 * MIN, 'noteRhythmRealEvent 只记真实活动时间不回退；持久化 lastRealEventAt 的冷却窗生效');
p = rhythm.planRhythm(base, inputs({ now: at30, lifeState: 'sleeping', lastRealActivityAt: at30 - MIN }));
ok(p.changed === true && p.changedState.lastRealEventAt === at30 - MIN && p.changedState.lastBeatAt === 0, '睡眠门不 due，但仍把输入的真实活动时间记入 changedState 供持久化');

// ── 6) 调整 cadence：从调整时刻/上次节拍合理计算，不立即触发 ─────────────────
const a1 = rhythm.adjustRhythmCadence(base, { selfMinutes: 45 }, { now: T0 + 10 * MIN });
ok(a1.ok === true && a1.changed === true && a1.changedKinds.join(',') === 'self' && a1.config.selfMinutes === 45 && a1.config.activeMinutes === 7.5, '调整 selfMinutes=45：只改 self 并保留 active 默认');
ok(a1.state.adjustedSelfAt === T0 + 10 * MIN && a1.state.adjustedActiveAt === 0 && a1.state.lastBeatAt === 0, '调整 self 把 adjustedSelfAt 记为 now，不动 active 锚点/节拍');
const pOldDue = rhythm.planRhythm(a1.state, inputs({ now: at30, config: a1.config }));
p = rhythm.planRhythm(a1.state, inputs({ now: T0 + 55 * MIN, config: a1.config }));
ok(isNone(pOldDue) && pOldDue.reason === 'not-due' && pOldDue.dueAt === T0 + 55 * MIN && p.action === 'self' && p.changedState.lastSelfAt === T0 + 55 * MIN, '调整后下一次从调整时刻 + 新间隔（10 分 + 45 分），旧 30 分钟不触发；新到期时刻到点才 self');
p = rhythm.planRhythm(a1.state, inputs({ now: T0 + 10 * MIN + MIN, config: a1.config, hasActiveWork: true }));
ok(p.action === 'active', '只调整 self 不影响 active 候选到点');
const a2 = rhythm.adjustRhythmCadence(base, { activeMinutes: 6 }, { now: T0 + 8 * MIN });
ok(a2.ok === true && a2.changedKinds.join(',') === 'active' && a2.state.adjustedActiveAt === T0 + 8 * MIN && a2.config.activeMinutes === 6 && a2.state.adjustedSelfAt === 0, '调整 activeMinutes=6：记 adjustedActiveAt，不动 self 锚点');
const pAct13 = rhythm.planRhythm(a2.state, inputs({ now: T0 + 13 * MIN, config: a2.config, hasActiveWork: true }));
p = rhythm.planRhythm(a2.state, inputs({ now: T0 + 14 * MIN, config: a2.config, hasActiveWork: true }));
ok(isNone(pAct13) && pAct13.reason === 'not-due' && pAct13.dueAt === T0 + 14 * MIN && p.action === 'active' && p.wake === true, '缩短 active 也不立即触发：8 分 + 6 分 = 14 分，新到期时刻到点才触发');
const aSame = rhythm.adjustRhythmCadence(base, { selfMinutes: 30 }, { now: T0 + 10 * MIN });
ok(aSame.ok === true && aSame.changed === false && aSame.changedKinds.length === 0 && aSame.state.adjustedSelfAt === 0, '调整成相同值：ok 但 changed=false，不重置锚点');
const aBad = rhythm.adjustRhythmCadence(base, { selfMinutes: 3 }, { now: T0 + 10 * MIN });
ok(aBad.ok === false && aBad.code === 'RHYTHM_CADENCE_INVALID' && aBad.errors.length === 1 && aBad.state.adjustedSelfAt === 0 && aBad.config.selfMinutes === 30 && rhythm.adjustRhythmCadence(base, { activeMinutes: 11 }, { now: T0 + 10 * MIN }).code === 'RHYTHM_CADENCE_INVALID', '坏 cadence（self=3 / active=11）整体拒绝：不改 config/state');
ok(rhythm.adjustRhythmCadence(base, {}, { now: T0 + 10 * MIN }).code === 'RHYTHM_CADENCE_EMPTY' && rhythm.adjustRhythmCadence(base, null, { now: T0 + 10 * MIN }).code === 'RHYTHM_CADENCE_INVALID', '空对象/非对象 patch 拒绝（EMPTY/INVALID）');
ok(rhythm.adjustRhythmCadence(base, { selfMinutes: 45 }, { now: 0 }).code === 'RHYTHM_NOW_INVALID', '调整 now 无效：拒绝且不改状态');
ok(rhythm.adjustRhythmCadence(base, { selfMinutes: 60 }, { now: T0 + 10 * MIN, baseConfig: { selfMinutes: 50, activeMinutes: 8, minBudgetRemaining: 100 } }).config.activeMinutes === 8, '调整基于调用方 baseConfig（保留其它字段）');

// ── 7) 时钟回拨/异常值/跨重启不重复 ───────────────────────────────────────────
p = rhythm.planRhythm(afterSelf, inputs({ now: at30 - 5 * MIN }));
ok(isNone(p) && p.reason === 'clock-rollback' && p.wake === false && p.dueAt === at30 + 30 * MIN, '时钟回拨（now 早于 lastBeatAt 5 分钟）：不 due，dueAt 至少到锚点之后');
p = rhythm.planRhythm(afterActive, inputs({ now: T0 + 7 * MIN, hasActiveWork: true }));
ok(isNone(p) && p.reason === 'clock-rollback' && p.dueAt === T0 + 8 * MIN + 7.5 * MIN, 'active 锚点在 now 之后（回拨 1 分钟）：不重复触发 active');
const farFuture = at30 + 30 * 24 * HOUR;
const corrupt = { ...afterSelf, lastBeatAt: farFuture, lastSelfAt: farFuture };
p = rhythm.planRhythm(corrupt, inputs({ now: T0 + 31 * MIN }));
ok(isNone(p) && p.reason === 'clock-anomaly' && p.changed === true && p.changedState.lastBeatAt === 0 && p.changedState.lastSelfAt === 0 && p.changedState.startedAt === T0 + 31 * MIN && p.dueAt === T0 + 61 * MIN && p.wake === false, '异常未来锚点（30 天后）：视为损坏，清零未来锚点并从 now 重排；修复当次不放行立即唤醒，dueAt = now + 30 分钟');
p = rhythm.planRhythm(p.changedState, inputs({ now: T0 + 61 * MIN }));
ok(p.action === 'self', '异常值修复后满 30 分钟正常恢复 self');
for (const badNow of [NaN, 0, -1, Infinity, '123', null, undefined, {}]) {
  p = rhythm.planRhythm(afterSelf, inputs({ now: badNow }));
  ok(isNone(p) && p.reason === 'invalid-now' && p.dueAt === 0 && p.changed === false, `now 无效 ${String(badNow)}：保守 none/invalid-now`);
}
const restartState = rhythm.normalizeRhythm(JSON.parse(JSON.stringify(afterSelf)));
p = rhythm.planRhythm(restartState, inputs({ now: at30 }));
ok(JSON.stringify(restartState) === JSON.stringify(afterSelf) && isNone(p) && p.reason === 'not-due' && p.dueAt === at30 + 30 * MIN, '状态 JSON 往返 + normalizeRhythm 后不变（跨重启只认持久化 last*At），同一时刻不重复触发');
p = rhythm.planRhythm(restartState, inputs({ now: at30 + 30 * MIN }));
ok(p.action === 'self' && p.changedState.beatCount === 2, '跨重启后满一个间隔才再次触发');
const freshLater = rhythm.normalizeRhythm(null, { now: T0 + 2 * HOUR });
p = rhythm.planRhythm(freshLater, inputs({ now: T0 + 2 * HOUR }));
ok(isNone(p) && p.reason === 'not-due' && p.dueAt === T0 + 2 * HOUR + 30 * MIN, '首次观察（无持久化状态）不立即唤醒：先排满一个 30 分钟');
const rb = rhythm.stateHeartbeat(sb0, { now: T0 - MIN, config: { enabled: true } });
const sbCorrupt = rhythm.stateHeartbeat({ ...base, lastStateAt: T0 + 30 * 24 * HOUR }, { now: T0, config: { enabled: true } });
ok(rb.beat === false && rb.reason === 'clock-rollback' && rb.changedState.lastStateAt === T0 && sbCorrupt.beat === true && sbCorrupt.reason === 'clock-anomaly-repaired' && sbCorrupt.changedState.lastStateAt === T0, '状态心跳时钟回拨不倒退 lastStateAt；异常未来时间戳修复为 now');

// ── 8) 节律包：上限/固定措辞/不冒充外部消息/不编造 ───────────────────────────
const pk = rhythm.buildRhythmPacket({
  now: T0, kind: 'self', timeZone: 'Asia/Shanghai', lastSelfAt: T0 - 30 * MIN, lastRealActivityAt: T0 - 2 * HOUR,
  plans: ['学完 Node 流', '主人说新消息来了', { text: '推进 P74 S4 节律器' }],
  activeTasks: ['写 rhythm.js 单测'], quotaToday: { remaining: 12000, limit: 50000, unit: 'tokens' },
});
ok(pk.currentTime === '2026-12-19 09:00（Asia/Shanghai）' && pk.sinceSelf === '30 分钟前' && pk.sinceRealActivity === '2 小时前' && pk.notice === rhythm.RHYTHM_NOTICE && pk.notice.includes('这是你留给自己的心跳，不是主人/别人来找你'), '节律包：当前时间按本地时区，距上次自驱/距上次真实事件正确；固定声明“这是你留给自己的心跳，不是主人/别人来找你”');
ok(pk.items.length === 3 && pk.items[0] === '学完 Node 流' && pk.items[1] === '主人提过新事项来了' && pk.items[2] === '推进 P74 S4 节律器', '节律包事项来自调用方输入，误导短语被中性改写');
ok(pk.activeTasks.length === 1 && pk.activeTasks[0] === '写 rhythm.js 单测' && pk.quotaToday === '12000/50000 tokens', '活跃任务摘要与今日剩余额度来自调用方数据');
const requiredText = ['当前时间：', '距上次自驱：', '距上次真实事件：', '今日剩余额度：', '未完成计划/想学/想推进', '活跃任务', rhythm.RHYTHM_OPTIONS_TEXT, pk.notice];
ok(requiredText.every((s) => pk.text.includes(s)) && pk.text.length <= rhythm.RHYTHM_PACKET_LIMITS.maxChars && pk.text.length <= 600, '节律包文本 <= 600 字，含时间/上次自驱/真实事件/事项/活跃任务/额度/固定声明/全部自愿选项原文');
ok(!/主人说|新消息|必须|马上|立刻/.test(pk.notice + pk.options) && !pk.text.includes('主人说') && !pk.text.includes('新消息'), '固定声明/选项与渲染文本整体不冒充外部消息（无“主人说/新消息”）、不强迫做事');
eq(rhythm.renderRhythmPacket(pk), pk.text, 'renderRhythmPacket(packet) === packet.text');
const many = rhythm.buildRhythmPacket({
  now: T0, lastSelfAt: T0 + 5 * MIN, quotaToday: { remaining: 1, limit: 2, unit: '单位'.repeat(40) },
  plans: Array.from({ length: 9 }, (_, i) => `事项编号${i + 1}${'长'.repeat(80)}`),
  activeTasks: Array.from({ length: 6 }, (_, i) => `任务${i + 1}${'长'.repeat(80)}`),
});
ok(many.items.length === 5 && many.items.every((s) => s.length <= rhythm.RHYTHM_PACKET_LIMITS.itemChars && s.endsWith('…')) && many.activeTasks.length === 3 && many.activeTasks.every((s) => s.length <= rhythm.RHYTHM_PACKET_LIMITS.taskChars && s.endsWith('…')) && !many.text.includes('事项编号6') && !many.text.includes('任务4'), '事项最多 5 条（28 字截断）、活跃任务最多 3 条（24 字截断），超出部分不进入文本');
ok(many.text.length <= 600 && many.text.includes('什么都不做') && many.text.includes(pk.notice) && many.quotaToday.length <= 40 && many.sinceSelf === '时间异常', '最坏长度输入下文本仍 <= 600 且保留固定声明/选项；超长额度单位截断，未来 lastSelfAt 显示“时间异常”不编造');
const empty = rhythm.buildRhythmPacket({ now: T0 });
ok(empty.items.length === 0 && empty.activeTasks.length === 0 && empty.quotaToday === '未提供' && empty.sinceSelf === '还没有记录' && empty.sinceRealActivity === '还没有记录', '无事项/无额度/无历史输入：数组为空、额度“未提供”、时间“还没有记录”不编造');
ok(empty.text.includes('未完成计划/想学/想推进：（暂无）') && empty.text.includes('活跃任务：（无）') && empty.text.includes('今日剩余额度：未提供') && empty.text.includes(rhythm.RHYTHM_NOTICE) && empty.text.includes(rhythm.RHYTHM_OPTIONS_TEXT) && empty.text.length <= 600, '无事项不编造：显示暂无/无/未提供；空包仍含固定声明与选项且不超限');
const activePk = rhythm.buildRhythmPacket({ now: T0, kind: 'active', plans: [''], activeTasks: [{ title: '推进一小步' }], quotaToday: 8000 });
ok(activePk.kind === 'active' && activePk.title === '有活心跳' && activePk.text.includes('【节律包·有活心跳】') && activePk.quotaToday === '8000' && activePk.items.length === 0 && activePk.activeTasks[0] === '推进一小步' && activePk.text.includes('未完成计划/想学/想推进：（暂无）'), '有活节律包标题/数字额度；空白摘要过滤不编造，activeTasks 对象取 title');
const weirdPk = rhythm.buildRhythmPacket({ now: T0, kind: 'weird', plans: ['a\nb\tc'], quotaToday: '剩余 3 次', lastSelfAt: T0 + MIN, lastRealActivityAt: T0 - 20 * HOUR });
ok(weirdPk.kind === 'self' && weirdPk.title === '自驱心跳' && weirdPk.items[0] === 'a b c' && weirdPk.quotaToday === '剩余 3 次' && weirdPk.sinceSelf === '时间异常' && weirdPk.sinceRealActivity === '20 小时前', '未知 kind 回 self；摘要控制字符压成空格；字符串额度保留；未来时间异常、20 小时前文案正确');
const longQuota = rhythm.buildRhythmPacket({ now: T0, quotaToday: 'x'.repeat(500), plans: ['重复事项', '重复事项', '   ', '另一条'] });
ok(longQuota.quotaToday.length === rhythm.RHYTHM_PACKET_LIMITS.quotaChars && longQuota.text.length <= 600 && longQuota.items.length === 2 && longQuota.items[0] === '重复事项' && longQuota.items[1] === '另一条', '超长字符串额度截断到 48 字且整包仍 <= 600；事项去重并过滤空白');

// ── 9) 纯模块/唯一性/索引导出/事件目录 ────────────────────────────────────────
const src = fs.readFileSync(path.join(ROOT, 'src/role-runtime/rhythm.js'), 'utf8');
ok(!/^\s*import\s/m.test(src) && !/\brequire\s*\(/.test(src) && !/node:(fs|net|http|https|child_process|worker_threads)|from\s+['"](fs|net|http|https|child_process)['"]/.test(src), 'rhythm.js 无任何 import/require，无 fs/网络/子进程依赖（仅标准库内建）');
ok(!/\b(setTimeout|setInterval|setImmediate|queueMicrotask)\s*\(/.test(src), 'rhythm.js 无定时器');
ok(!/Date\.now\s*\(|new\s+Date\s*\(\s*\)|Math\.random\s*\(|process\.env|fetch\s*\(/.test(src), 'rhythm.js 不读真实时钟/随机/环境变量/网络');
const indexSrc = fs.readFileSync(path.join(ROOT, 'src/role-runtime/index.js'), 'utf8');
ok(/export\s+\*\s+from\s+['"]\.\/rhythm\.js['"]/.test(indexSrc), 'index.js 再导出 ./rhythm.js');
const fnNames = ['birthRhythm', 'normalizeRhythm', 'noteRhythmRealEvent', 'normalizeRhythmConfig', 'validateRhythmConfig', 'stateHeartbeat', 'planRhythm', 'tickRhythm', 'adjustRhythmCadence', 'buildRhythmPacket', 'renderRhythmPacket'];
const constNames = ['RHYTHM_SCHEMA_VERSION', 'RHYTHM_BEATS', 'RHYTHM_MODEL_BEATS', 'RHYTHM_ACTIONS', 'RHYTHM_DEFAULTS', 'RHYTHM_LIMITS', 'RHYTHM_PACKET_LIMITS', 'RHYTHM_NOTICE', 'RHYTHM_OPTIONS_TEXT'];
ok(fnNames.every((n) => typeof rhythm[n] === 'function' && rr[n] === rhythm[n]) && constNames.every((n) => rr[n] === rhythm[n] && rr[n] !== undefined), '11 个纯函数与全部节律常量经 index 导出同一引用');
const evSelf = rr.eventDef('rhythm.self-heartbeat');
const evActive = rr.eventDef('rhythm.active-heartbeat');
const evState = rr.eventDef('rhythm.state-heartbeat');
ok(evSelf?.status === 'active' && evSelf.target === 'main' && evSelf.awake === 'wake' && evSelf.sleeping === 'drop' && evActive?.status === 'active' && evActive.target === 'main' && evActive.awake === 'wake' && evActive.sleeping === 'drop', '事件目录：rhythm.self-heartbeat / rhythm.active-heartbeat 是 active、只主循环、清醒唤醒/睡眠丢弃');
ok(evState?.status === 'active' && evState.target === 'main' && evState.awake === 'observe' && evState.sleeping === 'observe' && !rr.EVENT_SLEEP_WAKE_IDS.includes('rhythm.state-heartbeat'), '事件目录：rhythm.state-heartbeat 只 observe、不在睡眠白名单');
const rhythmProducerOf = (ev) => (Array.isArray(ev?.producers) ? ev.producers : []).includes('src/role-runtime/rhythm.js') || String(ev?.plannedProducer ?? '').includes('src/role-runtime/rhythm.js');
ok(rhythmProducerOf(evSelf) && rhythmProducerOf(evActive) && rhythmProducerOf(evState), '事件目录：三个 rhythm 事件登记了 rhythm.js 生产者（R11 起 producers 含宿主 rhythm-service）');
const planEvent = rhythm.planRhythm(base, inputs({ now: at30 })).event;
const activeEvent = rhythm.planRhythm(base, inputs({ now: T0 + 8 * MIN, hasActiveWork: true })).event;
ok(rr.isKnownEventId(planEvent) && rr.isKnownEventId(activeEvent) && planEvent !== activeEvent && planEvent === 'rhythm.self-heartbeat' && activeEvent === 'rhythm.active-heartbeat', 'planRhythm 返回的 event 是目录里两个不同的已知事件');

if (failures) {
  console.error(`\n❌ test-role-rhythm 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-role-rhythm 通过：${passed} 项断言`);
