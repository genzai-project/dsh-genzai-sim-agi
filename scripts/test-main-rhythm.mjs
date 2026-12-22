#!/usr/bin/env node
// @domain main
// @fast
/**
 * test-main-rhythm.mjs —— P74-R11 主循环节律接线/旧心跳退场/角色可调/配置门禁。
 * 假时钟 + 临时角色目录（os.tmpdir，结束清理）+ 真 rhythm-service/life-store/rhythm-store + 假 wakeMain/tokenBudget；
 * 另用一个真 supervisor + 假 sessions 验证：无活动 wait 时 wakeMain 同会话带节律包一次、等待中 poke 写 mainWakeDetail、
 * 睡眠/忙不堆积、旧理由 skipped:retired-reason、看门狗退场。
 * 纯测试：不读写真实 data/config、不启进程、不联网、不起定时器。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRhythmService, effectiveRhythmConfig } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js';
import { readRhythmFile, rhythmPathOf } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-store.js';
import { readLifeFile, writeLifeFile } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-store.js';
import { createLifeService } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { birthLife, enterSleep, wakeLife } from '../src/role-runtime/life.js';
import { buildRhythmPacket, RHYTHM_NOTICE, RHYTHM_OPTIONS_TEXT, RHYTHM_DEFAULTS } from '../src/role-runtime/rhythm.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { normalizeMainWakeQueue } from '../src/subsystems/main-wake-queue.js';
import { peekConsoleMessages } from '../src/subsystems/console-inbox.js';
import { mainWakePokeEvent, MAIN_WAIT_EVENTS } from '../src/subsystems/main-wait.js';
import { WAKE_REASONS, RETIRED_WAKE_REASONS, wakeReasonPriority } from '../src/subsystems/main-wake.js';
import { DEFAULT_SUBSYSTEMS_CONFIG, normalizeSubsystemsConfig } from '../src/subsystems/config.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';
import * as rr from '../src/role-runtime/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (actual, expected, label, extra = '') => ok(actual === expected, label, `${extra}（实际 ${JSON.stringify(actual)} / 期望 ${JSON.stringify(expected)}）`);
const MIN = 60_000;
const HOUR = 3_600_000;
const local = (s) => Date.parse(`${s}+08:00`);
const T0 = local('2026-12-19T09:00:00');

const dirs = [];
function tmpDir(prefix = 'genzai-rhythm-r11-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function cleanup() {
  for (const dir of dirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
}
const budgetService = ({ totalTokens = null, mainTokens = null, usedTotal = 0, usedMain = 0, totalCny = null, mainCny = null, fail = false } = {}) => ({
  snapshot: () => {
    if (fail) throw new Error('budget down');
    return {
      usage: { total: { tokens: usedTotal, cost: 0 }, main: { tokens: usedMain, cost: 0 } },
      limits: { total: { tokens: totalTokens, cny: totalCny }, main: { tokens: mainTokens, cny: mainCny } },
    };
  },
});

/** 假的 rhythm-service 环境：真 rhythm-service + 临时目录 + 可控配置/额度/计划/wakeMain 记录。 */
function env({ t0 = T0, main = {}, budget = budgetService({ totalTokens: 100000 }), plans = () => [], saveOverride = null } = {}) {
  const dir = tmpDir();
  const ch = { id: 'char-r11', name: '节律测试', dir };
  const mainCfg = { enabled: true, mode: 'always', ...main };
  if (!mainCfg.rhythm) mainCfg.rhythm = {};
  const cfg = { timezone: 'Asia/Shanghai', subsystems: { main: mainCfg } };
  const wakes = [];
  let recovered = 0;
  let wakeImpl = async (payload) => { wakes.push(payload); return { ok: true, delivered: true, reason: payload.reason }; };
  const make = () => createRhythmService({
    readCurrentCharacter: () => ch,
    listCharacters: () => [{ id: ch.id, dir }],
    characterPaths: () => ({ dir }),
    readQqConfig: () => ({ config: cfg }),
    // 经由闭包读取当前 budget，setBudget 可替换（模拟额度恢复/异常）。
    tokenBudget: { snapshot: () => budget.snapshot() },
    readPlans: (characterId) => (typeof plans === 'function' ? plans(characterId) : plans),
    saveRhythmConfig: async (cadence) => {
      if (typeof saveOverride === 'function') { const custom = await saveOverride(cadence); if (custom !== undefined) return custom; }
      mainCfg.rhythm = { ...(mainCfg.rhythm || {}), ...cadence };
      return { ok: true };
    },
    wakeMain: (payload) => wakeImpl(payload),
    recoverMain: async () => { recovered += 1; },
    log: () => {},
    now: () => t0,
    timeZone: () => 'Asia/Shanghai',
  });
  const svc = make();
  return {
    dir, ch, cfg, mainCfg, wakes, svc, make,
    recovered: () => recovered,
    setWake: (fn) => { wakeImpl = fn; },
    setBudget: (next) => { budget = next; },
    tick: (at) => svc.tick({ at }),
    rhythmState: () => readRhythmFile(dir, { now: t0 }).state,
  };
}
function writeSelfWork(dir, characterId, tasks, activeTaskId = '') {
  const file = path.join(dir, 'subsystems', 'self-work.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ characterId, tasks, window: { key: '', tasks: 0, minutes: 0, gpuMinutes: 0, lastWakeAt: 0, lastBudgetAt: 0, activeTaskId } }, null, 2)}\n`);
}
function selfWorkTask(status = 'woke', id = 't1') {
  return { id, kind: 'memory', note: '学一点 rhythm', dueAt: T0, budgetMinutes: 10, status, createdAt: T0, wokeAt: T0, attempts: 0 };
}
function putIntent(dir, id, intent) {
  patchSubsystemState(dir, id, (st) => { st.rhythmIntent = intent; st.rhythmIntentResult = null; return st; });
}
const intentOf = (id, action, changes, at, by = 'main', extra = {}) => ({
  id, action, by, payload: { changes }, at, expiresAt: at + 4500, ...extra,
});

// ── 1) 状态心跳零模型 / 默认 self 30 分钟 / 幂等 / 跨重启不重复 ────────────────
{
  const e = env();
  let r = await e.tick(T0);
  ok(r.ok === true && e.wakes.length === 0, '首个 tick：只做状态心跳（零模型），不调 wakeMain');
  const s1 = readRhythmFile(e.dir, { now: T0 }).state;
  ok(s1.startedAt === T0 && s1.lastStateAt === T0 && s1.stateBeatCount === 1 && s1.lastBeatAt === 0 && s1.beatCount === 0, '状态心跳只写 startedAt/lastStateAt/计数，不写模型节拍/beatCount');
  ok(fs.existsSync(rhythmPathOf(e.dir)), 'rhythm.json 已原子落盘（<char>/subsystems/rhythm.json）');
  eq(e.wakes.length, 0, '无模型唤醒');
  await e.tick(T0 + 30_000);
  ok(readRhythmFile(e.dir, { now: T0 }).state.stateBeatCount === 1, '未到 stateIntervalSeconds：状态心跳不重复、不改状态');
  await e.tick(T0 + 45_000);
  ok(readRhythmFile(e.dir, { now: T0 + 45_000 }).state.stateBeatCount === 2 && readRhythmFile(e.dir, { now: T0 + 45_000 }).state.lastStateAt === T0 + 45_000, '到 45 秒只再记状态心跳（零模型）');
  eq(e.wakes.length, 0, '45 秒状态心跳仍零模型');
  await e.tick(T0 + 30 * MIN - 1);
  eq(e.wakes.length, 0, '差 1ms 不到默认 30 分钟：不唤醒');
  await e.tick(T0 + 30 * MIN);
  eq(e.wakes.length, 1, '默认 30 分钟到点：wakeMain 恰好一次');
  const w = e.wakes[0] || {};
  ok(w.reason === 'rhythm-self' && w.characterId === e.ch.id, '自驱心跳 reason=rhythm-self，指向当前角色');
  ok(typeof w.detail === 'string' && w.detail.includes('【节律包·自驱心跳】') && w.detail.includes(RHYTHM_NOTICE) && w.detail.includes(RHYTHM_OPTIONS_TEXT) && w.detail.length <= 600, 'self 唤醒 detail 带 ≤600 字节律包（固定声明+选项）');
  const s2 = readRhythmFile(e.dir, { now: T0 + 30 * MIN }).state;
  ok(s2.lastSelfAt === T0 + 30 * MIN && s2.lastBeatAt === T0 + 30 * MIN && s2.lastBeatKind === 'self' && s2.beatCount === 1, 'self 节拍写 lastSelfAt/lastBeatAt/kind/beatCount');
  await e.tick(T0 + 30 * MIN);
  ok(e.wakes.length === 1 && readRhythmFile(e.dir, { now: T0 + 30 * MIN }).state.beatCount === 1, '同一时刻重复 tick 不重复唤醒（幂等）');
  const svc2 = e.make();
  const r2 = await svc2.tick({ at: T0 + 30 * MIN });
  ok(r2.ok === true && e.wakes.length === 1, '跨重启（新 service 读同一 rhythm.json）同一时刻不重复唤醒');
  await svc2.tick({ at: T0 + 60 * MIN - 1 });
  eq(e.wakes.length, 1, '跨重启后第一轮未满 30 分钟不唤醒');
  await svc2.tick({ at: T0 + 60 * MIN });
  ok(e.wakes.length === 2 && e.wakes[1].reason === 'rhythm-self' && readRhythmFile(e.dir, { now: T0 + 60 * MIN }).state.beatCount === 2, '跨重启后满一个间隔只再唤醒一次');
  // 100 次快速 tick 不堆积：每个间隔最多一次
  await svc2.tick({ at: T0 + 60 * MIN });
  ok(e.wakes.length === 2 && readSubsystemState(e.dir, e.ch.id)?.mainWakeQueue === undefined && peekConsoleMessages(e.dir, { limit: 1 }).messages.length === 0, '节律重复 tick 不写 mainWakeQueue/console-inbox（service 只走 wakeMain）');
}

// ── 2) 默认 active 7.5 分钟（真实激活的自选任务/doing 计划），结束回落 self ─────
{
  const e = env();
  writeSelfWork(e.dir, e.ch.id, [selfWorkTask('woke')], 't1');
  await e.tick(T0);
  await e.tick(T0 + 7.5 * MIN - 1);
  eq(e.wakes.length, 0, '有活未到默认 7.5 分钟：不唤醒');
  await e.tick(T0 + 7.5 * MIN);
  eq(e.wakes.length, 1, '有活默认 7.5 分钟到点：唤醒一次');
  const w = e.wakes[0] || {};
  ok(w.reason === 'rhythm-active' && String(w.detail || '').includes('【节律包·有活心跳】') && String(w.detail || '').includes(RHYTHM_NOTICE) && String(w.detail || '').includes('学一点 rhythm'), 'active 唤醒 reason=rhythm-active，节律包含有活标题+真实任务摘要+固定声明');
  const sA = readRhythmFile(e.dir, { now: T0 + 7.5 * MIN }).state;
  ok(sA.lastActiveAt === T0 + 7.5 * MIN && sA.lastSelfAt === 0 && sA.lastBeatKind === 'active' && sA.beatCount === 1, 'active 节拍写 lastActiveAt/lastBeatAt，不写 lastSelfAt');
  writeSelfWork(e.dir, e.ch.id, [selfWorkTask('done')], '');
  await e.tick(T0 + 8 * MIN);
  eq(e.wakes.length, 1, '活跃任务结束后回落 self：未到 self 30 分钟不立即唤醒');
  await e.tick(T0 + 37.5 * MIN - 1);
  eq(e.wakes.length, 1, '回落 self 后差 1ms 仍未满 30 分钟（从上次模型节拍起算）');
  await e.tick(T0 + 37.5 * MIN);
  ok(e.wakes.length === 2 && e.wakes[1].reason === 'rhythm-self' && String(e.wakes[1].detail).includes('【节律包·自驱心跳】'), '活跃任务结束后满 30 分钟才发 self 节拍（不追发）');
  // doing 计划算有活；open 计划不算有活（只进节律包事项）
  const e2 = env({ plans: () => [{ text: '把节律接入主循环', status: 'doing' }] });
  await e2.tick(T0); await e2.tick(T0 + 7.5 * MIN);
  ok(e2.wakes.length === 1 && e2.wakes[0].reason === 'rhythm-active' && String(e2.wakes[0].detail).includes('把节律接入主循环'), 'inner-state 计划 status=doing 算真实有活，摘要进活跃任务');
  const e3 = env({ plans: () => [{ text: '以后想学画画', status: 'open' }] });
  await e3.tick(T0); await e3.tick(T0 + 7.5 * MIN);
  eq(e3.wakes.length, 0, '只有 open 计划不算有活：7.5 分钟不唤醒');
  await e3.tick(T0 + 30 * MIN);
  ok(e3.wakes.length === 1 && e3.wakes[0].reason === 'rhythm-self' && String(e3.wakes[0].detail).includes('以后想学画画'), 'open 计划只进节律包事项；30 分钟走 self');
}

// ── 3) 睡眠 / 关闭 / 安静 / 预算 / 真实事件冷却：不唤醒、不产生任何 prompt/队列 ──
{
  const e = env();
  await e.tick(T0);
  writeLifeFile(e.dir, enterSleep(readLifeFile(e.dir, { now: T0 }).life, { now: T0 + 5 * MIN, reason: 'r11-test' }).life, { now: T0 + 5 * MIN });
  await e.tick(T0 + 30 * MIN);
  const sSleep = readRhythmFile(e.dir, { now: T0 + 30 * MIN }).state;
  ok(e.wakes.length === 0 && sSleep.lastBeatAt === 0 && sSleep.beatCount === 0, 'life=sleeping：到点也不 due、不写模型节拍、不调 wakeMain');
  ok(readSubsystemState(e.dir, e.ch.id)?.mainWakeQueue === undefined, '睡眠中节律不写 mainWakeQueue');
  writeLifeFile(e.dir, wakeLife(readLifeFile(e.dir, { now: T0 + 31 * MIN }).life, { now: T0 + 31 * MIN, source: 'manual' }).life, { now: T0 + 31 * MIN });
  // 醒来后真实事件冷却窗（lifeLastWake.at 被计入真实活动）：刚醒 31 分钟 → 冷却到 36 分钟
  await e.tick(T0 + 31 * MIN);
  eq(e.wakes.length, 0, '醒来后真实唤醒进入冷却窗：不立刻补发旧节拍');
  await e.tick(T0 + 36 * MIN);
  ok(e.wakes.length === 1 && e.wakes[0].reason === 'rhythm-self', '冷却窗结束（5 分钟）后按到期发一次 self');

  const eOff = env({ main: { rhythm: { enabled: false } } });
  await eOff.tick(T0); await eOff.tick(T0 + 30 * MIN);
  ok(eOff.wakes.length === 0 && readRhythmFile(eOff.dir, { now: T0 }).state.beatCount === 0, 'rhythm.enabled=false（主人总开关）：不 due、零唤醒');
  eOff.mainCfg.rhythm = { ...eOff.mainCfg.rhythm, enabled: true };
  await eOff.tick(T0 + 31 * MIN);
  ok(eOff.wakes.length === 1 && eOff.wakes[0].reason === 'rhythm-self', '重新开启后按已到期发一次 self（不丢、不连发）');

  const eQuiet = env({ main: { quietStart: '22:00', quietEnd: '07:00', rhythm: { quietHours: [] } } });
  const Tq = local('2026-12-19T06:00:00');
  await eQuiet.tick(Tq);
  await eQuiet.tick(local('2026-12-19T06:30:00'));
  ok(eQuiet.wakes.length === 0 && readRhythmFile(eQuiet.dir, { now: Tq }).state.beatCount === 0, '安静时段（06:30，沿用主 quietStart/quietEnd 22:00–07:00）：不 due、不唤醒');
  await eQuiet.tick(local('2026-12-19T07:00:00'));
  ok(eQuiet.wakes.length === 1 && eQuiet.wakes[0].reason === 'rhythm-self', '安静时段结束（07:00 终点不含）才发 self');
  const eQuiet2 = env({ main: { quietStart: '22:00', quietEnd: '07:00', rhythm: { quietHours: [{ start: '12:00', end: '14:00' }] } } });
  await eQuiet2.tick(T0); await eQuiet2.tick(T0 + 30 * MIN);
  ok(eQuiet2.wakes.length === 1 && eQuiet2.wakes[0].reason === 'rhythm-self', '显式 rhythm.quietHours 覆盖主 quietStart/quietEnd（09:30 不在 12–14 内）');

  const eZero = env({ budget: budgetService({ totalTokens: 1000, usedTotal: 1000 }) });
  await eZero.tick(T0); await eZero.tick(T0 + 30 * MIN);
  ok(eZero.wakes.length === 0 && readRhythmFile(eZero.dir, { now: T0 }).state.beatCount === 0, 'tokenBudget 剩余额度=0：预算门拦住，零唤醒');
  eZero.setBudget(budgetService({ totalTokens: 50000, usedTotal: 12000 }));
  await eZero.tick(T0 + 31 * MIN);
  ok(eZero.wakes.length === 1 && String(eZero.wakes[0].detail).includes('今日剩余额度：38000/50000 token'), '额度恢复后发一次；节律包带真实今日剩余额度（38000/50000 token）');
  const eUnknown = env({ budget: { snapshot: () => { throw new Error('额度服务不可用'); } } });
  await eUnknown.tick(T0); await eUnknown.tick(T0 + 30 * MIN);
  ok(eUnknown.wakes.length === 0, 'tokenBudget 快照异常（服务不可用）：保守跳过，不唤醒');
  const eNoLimit = env({ budget: budgetService({ totalTokens: null, mainTokens: null }) });
  await eNoLimit.tick(T0); await eNoLimit.tick(T0 + 30 * MIN);
  ok(eNoLimit.wakes.length === 1 && String(eNoLimit.wakes[0].detail).includes('今日剩余额度：未设上限'), '未设上限时视为额度充足，节律包写“未设上限”');

  const eReal = env();
  await eReal.tick(T0);
  patchSubsystemState(eReal.dir, eReal.ch.id, (st) => { st.mainLastEventAt = T0 + 29 * MIN; return st; });
  await eReal.tick(T0 + 30 * MIN);
  ok(eReal.wakes.length === 0 && readRhythmFile(eReal.dir, { now: T0 + 30 * MIN }).state.lastRealEventAt === T0 + 29 * MIN, '真实事件后 1 分钟（冷却窗内）：不唤醒，真实活动时间持久化进 rhythm.json');
  await eReal.tick(T0 + 34 * MIN);
  ok(eReal.wakes.length === 1 && eReal.wakes[0].reason === 'rhythm-self', '真实事件冷却满 5 分钟后才发 self');
  const eReal2 = env();
  await eReal2.tick(T0);
  patchSubsystemState(eReal2.dir, eReal2.ch.id, (st) => { st.mainLastRealActivityAt = T0 + 26 * MIN; return st; });
  await eReal2.tick(T0 + 30 * MIN);
  eq(eReal2.wakes.length, 0, 'mainLastRealActivityAt 标记同样触发冷却（30 分钟时冷却到 31 分钟）');
  await eReal2.tick(T0 + 31 * MIN);
  ok(eReal2.wakes.length === 1 && eReal2.wakes[0].reason === 'rhythm-self', 'mainLastRealActivityAt 冷却满 5 分钟后发 self');
}

// ── 4) 调 cadence / 坏值拒绝 / 越权 / 配置持久化 ─────────────────────────────
{
  const e = env();
  await e.tick(T0);
  putIntent(e.dir, e.ch.id, intentOf('ri-1', 'set-rhythm', { selfMinutes: 45 }, T0 + 10 * MIN));
  const r1 = await e.tick(T0 + 10 * MIN);
  const res1 = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(r1.ok === true && res1?.ok === true && res1?.action === 'set-rhythm' && res1?.changed === true && res1?.changedKinds?.join(',') === 'self', 'set-rhythm 经 rhythmIntent 处理：ok/changed/kind=self，结果写 rhythmIntentResult');
  ok(e.mainCfg.rhythm.selfMinutes === 45 && readRhythmFile(e.dir, { now: T0 + 10 * MIN }).state.adjustedSelfAt === T0 + 10 * MIN, '调整落盘 config.selfMinutes=45 且 rhythm.json adjustedSelfAt=调整时刻');
  ok(res1?.rhythm?.selfMinutes === 45 && res1?.rhythm?.activeMinutes === 7.5 && !('state' in (res1 || {})) && e.wakes.length === 0, '调整结果只回节奏摘要（无路径/令牌/正文），调整当次不触发唤醒');
  await e.tick(T0 + 30 * MIN);
  eq(e.wakes.length, 0, '调整后旧 30 分钟到期点不唤醒（10 分 + 45 分 = 55 分）');
  await e.tick(T0 + 55 * MIN);
  ok(e.wakes.length === 1 && e.wakes[0].reason === 'rhythm-self', '调整后的新到期时刻（55 分）才发 self');

  putIntent(e.dir, e.ch.id, intentOf('ri-2', 'set-rhythm', { selfMinutes: 3 }, T0 + 56 * MIN));
  await e.tick(T0 + 56 * MIN);
  const resBad = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resBad?.ok === false && resBad?.code === 'RHYTHM_CADENCE_INVALID' && Array.isArray(resBad?.errors) && resBad.errors.length >= 1 && e.mainCfg.rhythm.selfMinutes === 45, '坏值 selfMinutes=3：结构化拒绝 RHYTHM_CADENCE_INVALID，config 不变');
  ok(resBad?.status === 400 && readRhythmFile(e.dir, { now: T0 + 56 * MIN }).state.adjustedSelfAt === T0 + 10 * MIN, '坏值拒绝 status=400、不改 adjustedSelfAt');
  putIntent(e.dir, e.ch.id, intentOf('ri-3', 'set-rhythm', { activeMinutes: 11 }, T0 + 57 * MIN));
  await e.tick(T0 + 57 * MIN);
  const resBad2 = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resBad2?.ok === false && resBad2?.code === 'RHYTHM_CADENCE_INVALID', '越界 activeMinutes=11 同样拒绝');
  putIntent(e.dir, e.ch.id, intentOf('ri-4', 'set-rhythm', { enabled: false }, T0 + 58 * MIN));
  await e.tick(T0 + 58 * MIN);
  const resEnabled = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resEnabled?.ok === false && resEnabled?.code === 'RHYTHM_ENABLED_OWNER_ONLY' && resEnabled?.status === 403 && e.mainCfg.rhythm.enabled !== false, '角色不能改总开关 enabled：RHYTHM_ENABLED_OWNER_ONLY 403，config 不变');
  putIntent(e.dir, e.ch.id, intentOf('ri-5', 'set-rhythm', { activeMinutes: 6 }, T0 + 59 * MIN, 'owner'));
  await e.tick(T0 + 59 * MIN);
  const resBy = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resBy?.ok === false && resBy?.code === 'RHYTHM_MAIN_ONLY' && resBy?.status === 403, '非 main 来源（by=owner）不能改角色节奏：RHYTHM_MAIN_ONLY 403');
  putIntent(e.dir, e.ch.id, intentOf('ri-6', 'set-rhythm', { quietHours: [] }, T0 + 60 * MIN));
  await e.tick(T0 + 60 * MIN);
  const resField = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resField?.ok === false && resField?.code === 'RHYTHM_CADENCE_INVALID' && resField.errors?.some((x) => x.code === 'RHYTHM_CADENCE_FIELD'), '只接受 selfMinutes/activeMinutes，其它字段拒绝');
  putIntent(e.dir, e.ch.id, intentOf('ri-7', 'set-rhythm', { activeMinutes: 6 }, T0 + 61 * MIN, 'main', { expiresAt: T0 + 60 * MIN }));
  await e.tick(T0 + 61 * MIN);
  const resExpired = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resExpired?.ok === false && resExpired?.code === 'RHYTHM_INTENT_EXPIRED', '过期意图 RHYTHM_INTENT_EXPIRED，不改状态');
  // 正常 active 调整生效（6 分钟）
  putIntent(e.dir, e.ch.id, intentOf('ri-8', 'set-rhythm', { activeMinutes: 6 }, T0 + 120 * MIN));
  await e.tick(T0 + 120 * MIN);
  const resAct = readSubsystemState(e.dir, e.ch.id)?.rhythmIntentResult;
  ok(resAct?.ok === true && e.mainCfg.rhythm.activeMinutes === 6 && readRhythmFile(e.dir, { now: T0 + 120 * MIN }).state.adjustedActiveAt === T0 + 120 * MIN, 'activeMinutes=6 调整生效并写 adjustedActiveAt');
  // 保存失败回归
  const eFail = env({ saveOverride: async () => ({ ok: false, code: 'DISK_FULL' }) });
  await eFail.tick(T0);
  putIntent(eFail.dir, eFail.ch.id, intentOf('ri-f', 'set-rhythm', { selfMinutes: 50 }, T0 + 5 * MIN));
  await eFail.tick(T0 + 5 * MIN);
  const resFail = readSubsystemState(eFail.dir, eFail.ch.id)?.rhythmIntentResult;
  ok(resFail?.ok === false && resFail?.code === 'RHYTHM_CONFIG_SAVE_FAILED' && eFail.mainCfg.rhythm.selfMinutes === undefined && readRhythmFile(eFail.dir, { now: T0 + 5 * MIN }).state.adjustedSelfAt === 0, '配置保存失败：RHYTHM_CONFIG_SAVE_FAILED，不写调整锚点');
}

// ── 5) 真 supervisor + 假 sessions：rhythm 理由同会话投递/等待 poke/睡眠跳过/旧源退场 ──
{
  const tmp = tmpDir('genzai-rhythm-sup-');
  const ch = { id: 'char-sup-r11', name: '节律监督', dir: tmp };
  const prompts = [];
  const cancels = [];
  const created = [];
  const known = new Set();
  const cfg = {
    ownerQQ: '10001', timezone: 'Asia/Shanghai',
    subsystems: { main: { enabled: true, mode: 'always', quietStart: '00:00', quietEnd: '00:00', rhythm: { enabled: true, quietHours: [] } } },
    kernel: { residentMain: true }, dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
  };
  const ctx = {
    get(name) {
      if (name === 'workspaceController') return { create: async () => ({ workspaceId: 'ws' }), rename: async () => ({}), archiveSession: async () => ({}) };
      if (name === 'sessionController') return {
        inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
        create: async ({ sessionId }) => { known.add(sessionId); created.push(sessionId); return {}; },
        rename: async () => ({}), selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
        prompt: async (req) => { prompts.push(req); return { ok: true }; },
        cancel: async (id) => { cancels.push(id); return { ok: true }; },
      };
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx, dshHome: tmp, workRoot: tmp, readQqConfig: () => ({ config: cfg }), readCurrentCharacter: () => ch,
    characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }), pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }), startBridge: null, getSchedulerStatus: () => ({ running: false }),
    tokenBudget: budgetService({ totalTokens: 100000 }),
    innerStateService: { snapshot: () => ({ ok: true, state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }), appendHandoffThought: () => ({ ok: true }) },
  });
  await sup.reconcile();
  // 模拟宿主 index 注入的只读节律快照挂点（生产由 index.js 注入 rhythmService.status）。
  sup.rhythmStatus = (characterId) => ({
    ok: true, characterId, config: normalizeSubsystemsConfig(cfg.subsystems).main.rhythm,
    state: { lastBeatAt: 0, lastSelfAt: 0, lastActiveAt: 0, beatCount: 0 }, fileKnown: false,
  });
  ok(sup.status().main.rhythm?.config?.selfMinutes === 30 && sup.status().main.rhythm?.config?.activeMinutes === 7.5, '主循环状态视图带只读 rhythm 快照（config 30/7.5 + state 时间计数）');
  const sid0 = sup.status().main.sessionId;
  const created0 = created.length;
  const resetMain = () => { prompts.length = 0; const m = sup.mainAlias(); m.turn.active = false; m.delivering = false; };
  resetMain();
  const packetSelf = buildRhythmPacket({
    now: T0, kind: 'self', lastSelfAt: T0 - 30 * MIN, lastRealActivityAt: T0 - 2 * HOUR,
    plans: ['学一点新东西', '推进一小步'], activeTasks: [], quotaToday: { remaining: 38000, limit: 50000, unit: 'token' },
  }).text;
  const resDeliver = await sup.wakeMain({ characterId: ch.id, reason: 'rhythm-self', detail: packetSelf });
  // 假 sessionController 收到的 req 形如 {content: [...], mode}，直接 JSON 展开并还原换行后核对。
  const deliveredPrompt = JSON.stringify(prompts).replace(/\\n/g, '\n');
  ok(resDeliver.ok === true && resDeliver.delivered === true && prompts.length === 1, '无活动 wait 时 wakeMain(rhythm-self)：同会话 prompt 恰好投递一次');
  ok(deliveredPrompt.includes(packetSelf) && deliveredPrompt.includes('【节律包·自驱心跳】') && deliveredPrompt.includes('自驱心跳'), '无 wait 唤醒的 prompt 完整带节律包（≤600 字）+ 自驱心跳标签', JSON.stringify({ len: deliveredPrompt.length, hasPacket: deliveredPrompt.includes(packetSelf), hasTitle: deliveredPrompt.includes('【节律包·自驱心跳】'), hasLabel: deliveredPrompt.includes('自驱心跳'), head: deliveredPrompt.slice(0, 160), tail: deliveredPrompt.slice(-260) }).slice(0, 900));
  ok(!/【事件】|主人发来新消息|普通心跳/.test(deliveredPrompt) && prompts[0]?.mode === 'queue', '节律 prompt 不冒充主人/console/工作事件，走同一会话 queue（不换会话）');
  ok(sup.status().main.sessionId === sid0 && created.length === created0, '节律唤醒不新建/不更换 DSH 会话');
  resetMain();
  // 等待中 poke：不调 sessions.prompt，只写 mainWakeAt/mainWakeReason/mainWakeDetail 给 wait 帧
  // 只有活跃回合里的 wait 才是活的；回合已结束后的 waitingSince 残留属于死标记（会被清理并真实投递）。
  sup.mainAlias().turn.active = true;
  patchSubsystemState(tmp, ch.id, (st) => { st.mainWaitingSince = Date.now(); st.mainWaitEventDriven = true; return st; });
  const packetActive = buildRhythmPacket({ now: T0 + 7.5 * MIN, kind: 'active', lastSelfAt: T0, lastRealActivityAt: T0 - HOUR, plans: [], activeTasks: ['推进节律接线'], quotaToday: '未设上限' }).text;
  const resPoke = await sup.wakeMain({ characterId: ch.id, reason: 'rhythm-active', detail: packetActive });
  const stPoke = readSubsystemState(tmp, ch.id);
  ok(resPoke.ok === true && resPoke.waiting === true && resPoke.action === 'poke' && prompts.length === 0, '等待中收到 rhythm-active：只 poke，不额外 sessions.prompt');
  ok(Number(stPoke.mainWakeAt) > 0 && stPoke.mainWakeReason === 'rhythm-active' && stPoke.mainWakeDetail === packetActive, 'poke 写 mainWakeAt/mainWakeReason=rhythm-active/mainWakeDetail=节律包（供 wait 返回 rhythm 帧）');
  eq(mainWakePokeEvent('rhythm-active'), 'rhythm', 'mainWakePokeEvent(rhythm-active) → rhythm 帧');
  eq(mainWakePokeEvent('rhythm-self'), 'rhythm', 'mainWakePokeEvent(rhythm-self) → rhythm 帧');
  ok(MAIN_WAIT_EVENTS.includes('rhythm') && rr.WAIT_EVENT_EVENT_IDS.rhythm?.includes('rhythm.self-heartbeat') && rr.WAIT_EVENT_EVENT_IDS.rhythm?.includes('rhythm.active-heartbeat'), 'wait 帧白名单与事件目录含 rhythm（自驱/有活两个事件）');
  patchSubsystemState(tmp, ch.id, (st) => { st.mainWaitingSince = 0; st.mainWaitEventDriven = false; st.mainWakeAt = 0; st.mainWakeReason = ''; st.mainWakeDetail = ''; return st; });
  resetMain();
  // 睡眠：rhythm 唤醒直接跳过，不入耐久队列、不写 console
  const tSleep = Date.now();
  writeLifeFile(tmp, enterSleep(readLifeFile(tmp, { now: tSleep }).life, { now: tSleep, reason: 'r11-sup-sleep' }).life, { now: tSleep });
  const resSleep = await sup.wakeMain({ characterId: ch.id, reason: 'rhythm-self', detail: packetSelf });
  ok(resSleep.ok === false && resSleep.skipped === 'sleep' && prompts.length === 0 && normalizeMainWakeQueue(readSubsystemState(tmp, ch.id)?.mainWakeQueue).items.length === 0, '睡眠中 rhythm 唤醒直接跳过：不 prompt、不写 mainWakeQueue');
  eq(peekConsoleMessages(tmp, { limit: 5 }).messages.length, 0, '睡眠中 rhythm 不写 console-inbox');
  // 同一睡眠状态下真实 command 仍按 R8 入耐久队列（证明上面“队列为空”不是机制失效）
  const resCmd = await sup.wakeMain({ characterId: ch.id, reason: 'command', detail: '真实命令变化A' });
  const qSleep = normalizeMainWakeQueue(readSubsystemState(tmp, ch.id)?.mainWakeQueue);
  ok(resCmd.ok === false && resCmd.skipped === 'sleep' && qSleep.items.length === 1 && qSleep.items[0].reason === 'command', '同一睡眠状态下真实事件仍入耐久队列；节律未混入（队列仅 1 条 command）');
  writeLifeFile(tmp, wakeLife(readLifeFile(tmp, { now: tSleep + 1000 }).life, { now: tSleep + 1000, source: 'manual' }).life, { now: tSleep + 1000 });
  // 旧理由一律 skipped:retired-reason，不 prompt、不入队
  resetMain();
  for (const retired of ['heartbeat', 'tick', 'think', 'offline-resume']) {
    const r = await sup.wakeMain({ characterId: ch.id, reason: retired, detail: '旧定时唤醒噪声', bypassLimits: true });
    ok(r.ok === false && r.skipped === 'retired-reason' && r.retired === true, `旧理由 ${retired} 被 wakeMain 直接跳过（retired-reason）`);
  }
  ok(prompts.length === 0 && normalizeMainWakeQueue(readSubsystemState(tmp, ch.id)?.mainWakeQueue).items.length === 1, '旧理由不产生 prompt、不新增耐久队列条目');
  const wd = await sup.mainOfflineWatchdog({ characterId: ch.id });
  ok(wd.fired === false && wd.skipped === 'retired-offline-resume' && prompts.length === 0, 'mainOfflineWatchdog 退场：返回 retired-offline-resume，不投回 wait 提示');
  const tm = await sup.tickMain(ch.id);
  ok(tm.skipped === 'kernel-resident' && prompts.length === 0, 'resident 模式 tickMain 不产生旧 tick/think（kernel-resident）');
}

// ── 6) life-service 同 tick 挂载 / 静态退场检查 / 配置与工具代际 ───────────────
{
  const tmp = tmpDir('genzai-rhythm-life-');
  const ch = { id: 'char-life-tick', name: '同 tick', dir: tmp };
  let clock = T0;
  const wakes = [];
  let onTickCount = 0;
  const cfg = { subsystems: { main: { enabled: true, mode: 'always', quietStart: '00:00', quietEnd: '00:00', rhythm: { enabled: true } } } };
  const rhythm = createRhythmService({
    readCurrentCharacter: () => ch, listCharacters: () => [{ id: ch.id, dir: tmp }], characterPaths: () => ({ dir: tmp }),
    readQqConfig: () => ({ config: cfg }), tokenBudget: budgetService({ totalTokens: 100000 }),
    wakeMain: async (payload) => { wakes.push(payload); return { ok: true, delivered: true }; },
    log: () => {}, now: () => clock, timeZone: () => 'Asia/Shanghai',
  });
  const life = createLifeService({
    readCurrentCharacter: () => ch, listCharacters: () => [{ id: ch.id, dir: tmp }], characterPaths: () => ({ dir: tmp }), readQqConfig: () => ({ config: cfg }),
    wakeMain: async () => ({ ok: true }), log: () => {}, now: () => clock, autoMigrate: false,
    onTick: async ({ at } = {}) => { onTickCount += 1; await rhythm.tick({ at }); },
  });
  await life.tick();
  ok(onTickCount === 1 && wakes.length === 0 && readRhythmFile(tmp, { now: clock }).state.lastStateAt === T0, 'life-service.tick 在同一 2 秒 tick 内驱动 rhythm.tick（onTick），首个 tick 只做状态心跳');
  clock = T0 + 30 * MIN;
  await life.tick();
  ok(onTickCount === 2 && wakes.length === 1 && wakes[0].reason === 'rhythm-self', 'life-service 同 tick 到 30 分钟：节律经 wakeMain 发一次 rhythm-self');
  await life.tick();
  ok(onTickCount === 3 && wakes.length === 1, '同一时刻再次 life-service tick 不重复节律唤醒');
  life.stop();

  const loopSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/main-loop.js'), 'utf8');
  const pumpStart = loopSrc.indexOf('async function kernelPumpUnscoped');
  const pumpEnd = loopSrc.indexOf('function mainOfflineWatchdog');
  const pumpCode = loopSrc.slice(pumpStart, pumpEnd);
  ok(pumpCode.includes("skipped: 'waiting-events'") && !pumpCode.includes('buildHeartbeatText') && !pumpCode.includes('noteHeartbeat(') && !pumpCode.includes("mainWakeReason = 'heartbeat'"), 'kernelPump 不再生成/记录/ poke 旧 5 分钟心跳（只跳过 waiting-events）');
  ok(!/wakeMain\(\{\s*reason:\s*'tick'/.test(loopSrc) && !/wakeMain\(\{\s*reason:\s*'think'/.test(loopSrc) && !/reason:\s*'offline-resume'/.test(loopSrc) && !/\bwakeMain\(\{[^}]*'heartbeat'/.test(loopSrc), 'main-loop 源码不再有 tick/think/offline-resume/heartbeat 唤醒调用');
  ok(loopSrc.includes("skipped: 'retired-offline-resume'") && loopSrc.includes('离线看门狗退场'), 'mainOfflineWatchdog 已退场为 no-op');
  const controlSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/main-control.js'), 'utf8');
  ok(controlSrc.includes('RETIRED_WAKE_REASONS.includes') && controlSrc.includes("retired-reason") && controlSrc.includes('isRhythmWakeReason') && controlSrc.includes('mainWakeDetail') && controlSrc.includes("variant: 'rhythm'"), 'supervisor wakeMain 拦截旧理由、节律专属投递分支/ poke detail 已接');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src/bridge/routes/subsystems.js'), 'utf8');
  ok(bridgeSrc.includes("action === 'set-heartbeat'") && bridgeSrc.includes("'HEARTBEAT_RETIRED'") && bridgeSrc.includes("event: 'rhythm'") && bridgeSrc.includes("kind: wakeReasonRaw === 'rhythm-active'"), 'bridge：set-heartbeat 返回 HEARTBEAT_RETIRED；wait 可返回 rhythm 帧（带 kind/detail）');
  ok(bridgeSrc.includes("action === 'set-rhythm'") && bridgeSrc.includes('rhythmIntent') && bridgeSrc.includes('RHYTHM_ENABLED_OWNER_ONLY'), 'bridge：set-rhythm 走 rhythmIntent，enabled 角色不可改');
  const mcpSrc = fs.readFileSync(path.join(ROOT, 'src/mcp-snowluma-safe.js'), 'utf8');
  ok(/action: z\.enum\(\[[^\]]*'set-rhythm'[^\]]*\]\)/.test(mcpSrc) && !/action: z\.enum\(\[[^\]]*'set-heartbeat'/.test(mcpSrc), 'MCP home_subsystem schema：set-rhythm 取代 set-heartbeat（旧动作不再进 enum）');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/index.js'), 'utf8');
  // P74-S6 R18：life onTick 同一拍还驱动手机群策略调度（mobileGroups.tickGroupPolicies），不新建定时器。
ok((indexSrc.match(/createRhythmService\(/g) || []).length === 1 && indexSrc.includes('if (rhythmService) await rhythmService.tick({ at });') && indexSrc.includes('mobileGroups.tickGroupPolicies({ at: atNow, quiet: quietNow })') && indexSrc.includes('subsystemSupervisor.rhythmStatus'), '宿主 index：唯一 createRhythmService，挂在 lifeService.onTick（同拍带手机群策略调度），暴露 rhythmStatus 只读快照');
  ok(/saveRhythmConfig: async[\s\S]{0,500}saveQqConfig\(\{ subsystems: \{ main: \{ rhythm: \{ selfMinutes: cadence\.selfMinutes, activeMinutes: cadence\.activeMinutes \} \} \} \}\)/.test(indexSrc), '宿主 index：角色调 cadence 用 saveQqConfig 落主配置（与 readQqConfig().config.subsystems 同源，不用 saveUnified）');

  ok(WAKE_REASONS.includes('rhythm-self') && WAKE_REASONS.includes('rhythm-active') && RETIRED_WAKE_REASONS.join(',') === 'tick,think,heartbeat,offline-resume,recall', 'WAKE_REASONS 新增 rhythm-self/rhythm-active；旧 tick/think/heartbeat/offline-resume/recall 列入 RETIRED');
  ok(wakeReasonPriority('rhythm-self') > wakeReasonPriority('self') && wakeReasonPriority('rhythm-active') > wakeReasonPriority('rhythm-self') && wakeReasonPriority('rhythm-active') < wakeReasonPriority('resume') && wakeReasonPriority('rhythm-active') < wakeReasonPriority('command'), '节律理由优先级：高于自选任务/意向，低于 resume 与真实事件（不抢 detail）');
  ok(rr.WAKE_REASON_EVENT_IDS['rhythm-self']?.join(',') === 'rhythm.self-heartbeat' && rr.WAKE_REASON_EVENT_IDS['rhythm-active']?.join(',') === 'rhythm.active-heartbeat' && rr.eventDef('rhythm.self-heartbeat')?.producers?.includes('plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js'), 'WAKE_REASON_EVENT_IDS/event-catalog 对齐 rhythm 事件与真实生产者');
  eq(TOOL_GENERATION, 17, '工具代际 16→17（P80-S6 新增 home_game + 独立 mcp__game__* 服务）');

  const d = DEFAULT_SUBSYSTEMS_CONFIG.main.rhythm;
  ok(d && d.enabled === true && d.selfMinutes === 30 && d.activeMinutes === 7.5 && d.stateIntervalSeconds === 45 && d.realEventCooldownMs === 300000 && d.minBudgetRemaining === 0 && Array.isArray(d.quietHours) && d.quietHours.length === 0, 'subsystems.main.rhythm 默认：enabled=true/30/7.5/45s/冷却 300000/阈值 0/quietHours=[]');
  const nc = normalizeSubsystemsConfig({ main: { rhythm: { enabled: false, selfMinutes: 999, activeMinutes: 6, stateIntervalSeconds: 10, realEventCooldownMs: -1, minBudgetRemaining: -5, quietHours: ['22:00-07:00', 'bad'] } } }).main.rhythm;
  ok(nc.enabled === false && nc.selfMinutes === 30 && nc.activeMinutes === 6 && nc.stateIntervalSeconds === 45 && nc.realEventCooldownMs === 300000 && nc.minBudgetRemaining === 0 && nc.quietHours.length === 1, 'normalizeSubsystemsConfig：合法值保留、坏值回默认、quietHours 过滤坏段');
  ok(RHYTHM_DEFAULTS.enabled === true && RHYTHM_DEFAULTS.selfMinutes === 30, 'config 复用 role-runtime/rhythm.js 的 RHYTHM_DEFAULTS（单一默认源）');
  const eff = effectiveRhythmConfig({ quietStart: '22:00', quietEnd: '07:00', rhythm: { quietHours: [] } });
  ok(eff.quietHours.length === 1 && eff.quietHours[0].start === '22:00' && eff.quietHours[0].end === '07:00', 'quietHours 空 → 沿用主循环 quietStart/quietEnd');
  const effOverride = effectiveRhythmConfig({ quietStart: '22:00', quietEnd: '07:00', rhythm: { quietHours: [{ start: '12:00', end: '14:00' }] } });
  ok(effOverride.quietHours.length === 1 && effOverride.quietHours[0].start === '12:00', 'rhythm.quietHours 显式设置覆盖主循环安静时段');
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  const ex = example.subsystems?.main?.rhythm;
  ok(ex && ex.enabled === true && ex.selfMinutes === 30 && ex.activeMinutes === 7.5 && ex.stateIntervalSeconds === 45 && ex.realEventCooldownMs === 300000 && Array.isArray(ex.quietHours), 'config.example.json 的 subsystems.main.rhythm 由模板+默认值生成（30/7.5/45/300000）');
  const template = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts', 'config-example.template.json'), 'utf8'));
  ok(typeof template.subsystems?.main?.rhythm?._comment === 'string' && template.subsystems.main.rhythm._comment.includes('quietHours') && template.subsystems.main.rhythm._comment.includes('enabled'), '配置模板含 rhythm 说明（enabled 主人总开关 / quietHours 空沿用 quietStart/quietEnd）');
}

cleanup();

if (failures) {
  console.error(`\n❌ test-main-rhythm 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-main-rhythm 通过：${passed} 项断言`);
