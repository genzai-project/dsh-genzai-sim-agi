#!/usr/bin/env node
// @domain main
/**
 * test-life-service.mjs —— P74-R7 宿主生命服务 + 睡眠/闹铃接管（全部临时目录/假时钟/假会话；不碰真实 data/~/.dsh）。
 * 钉住：
 *   · 唯一写/原子写/写前备份（<char>/backups/life/，含损坏原文件）/读损坏或缺失按 awake/旧 mainEnergyMode 不隐式睡；
 *   · sleep（可带多个一次性/每日闹铃）、alarm-add/update/cancel/list、非法/过去时间/上限/不存在返回结构化 code 且不改坏 life；
 *   · 角色不能 wake（LIFE_WAKE_FORBIDDEN）；wakeNow 只允许 by='owner'（幂等，source=owner）；
 *   · 多角色隔离；闹铃到点→life awake→wakeMain(reason=plan/detail 含闹铃)→同一 DSH 会话 prompt（不新建会话）；
 *     多个同时到期只醒一次；已醒只消耗不叫醒；错过多天只补最近一次（catchUp）；无闹铃无限睡；
 *   · life=sleeping 时 wakeMain 全理由跳过、deliverPendingWake 不投、deliverConsole 只入队、离线看门狗/卡住恢复不拉回；
 *     旧 plan-alarms 睡眠中不触发也不回落 QQ；旧 mainEnergyMode 不再作门控；
 *   · 桥接 sleep/alarm-* 经 state.lifeIntent 请求宿主写（桥接不直接写 life.json），wait 在 sleeping 时保持并在闹铃唤醒后返回 alarm；
 *   · 工具代际 = 12（旧主循环会话按代际退役，避免幽灵 schema）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLifeService } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js';
import { readLifeFile, lifePathOf, lifeBackupDirOf } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-store.js';
import { createSubsystemSupervisor } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { issuePrincipalToken, principalForKey } from '../src/subsystems/principal.js';
import { patchSubsystemState, readSubsystemState } from '../src/subsystems/state.js';
import { appendConsoleMessage, readConsoleInbox } from '../src/subsystems/console-inbox.js';
import { sendMailbox } from '../src/subsystems/mailbox.js';
import { createPlanAlarmService } from '../plugins/dsh-genzai-sim-agi/lib/plan-alarms.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TZ = 'Asia/Shanghai';
const MIN = 60_000;
const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 11, 18, 16, 0, 0); // 2026-12-19 00:00 +08:00

// ══════════ A. 服务单元（两个角色目录；假时钟） ══════════
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-service-'));
const dirA = path.join(root, 'char-a');
const dirB = path.join(root, 'char-b');
for (const d of [dirA, dirB]) fs.mkdirSync(path.join(d, 'subsystems'), { recursive: true });
const clock = { t: BASE };
const wakes = [];
const characters = [{ id: 'char-a', name: '甲', dir: dirA }, { id: 'char-b', name: '乙', dir: dirB }];
const qqCfg = { config: { timezone: TZ } };
const service = createLifeService({
  readCurrentCharacter: () => characters[0],
  listCharacters: () => characters.map((c) => ({ id: c.id })),
  characterPaths: (id) => ({ dir: characters.find((c) => c.id === id)?.dir || '' }),
  readQqConfig: () => qqCfg,
  wakeMain: async (payload) => { wakes.push(payload); return { ok: true, delivered: true }; },
  recoverMain: async () => {},
  now: () => clock.t,
});
const lifeA = () => readLifeFile(dirA, { now: clock.t, timeZone: TZ });
const lifeB = () => readLifeFile(dirB, { now: clock.t, timeZone: TZ });

try {
  // 1) 缺失/损坏/旧字段 → awake（读取不写盘）
  eq(service.status('char-a').state, 'awake', '缺失 life.json → status=awake');
  ok(!fs.existsSync(lifePathOf(dirA)), '只读状态不会创建 life.json');
  fs.writeFileSync(lifePathOf(dirB), '{broken json');
  eq(service.status('char-b').state, 'awake', '损坏 life.json → awake');
  patchSubsystemState(dirA, 'char-a', (s) => { s.mainEnergyMode = 'sleep'; s.kernel = { ...(s.kernel || {}), phase: 'waiting' }; s.sessions = { main: 'sess-same' }; return s; });
  eq(service.isSleeping('char-a'), false, '旧 mainEnergyMode=sleep 不隐式进入新生命睡眠');
  ok((await service.wakeNow('char-a', { by: 'owner', now: clock.t })).changed === false, 'awake 角色 wakeNow 幂等 changed=false');

  // 2) 角色动作：非法/过去时间/非 main 返回结构化错误且不写坏
  const badPast = service.alarmAdd('char-a', { kind: 'once', at: clock.t - 1000, label: '过去' }, { now: clock.t });
  ok(badPast.ok === false && badPast.code === 'ALARM_IN_PAST', '过去的一次性闹铃 → ALARM_IN_PAST');
  const badKind = service.alarmAdd('char-a', { kind: 'weekly', at: clock.t + HOUR }, { now: clock.t });
  ok(badKind.ok === false && badKind.code === 'ALARM_KIND', '未知闹铃类型 → ALARM_KIND');
  const badDaily = service.alarmAdd('char-a', { kind: 'daily', hour: 25, minute: 0 }, { now: clock.t });
  ok(badDaily.ok === false && badDaily.code === 'ALARM_TIME', '非法每日时间 → ALARM_TIME');
  ok(!fs.existsSync(lifePathOf(dirA)), '失败的动作不创建/不写 life.json');
  const notMain = service.sleep('char-a', { by: 'qq', now: clock.t });
  ok(notMain.ok === false && notMain.code === 'LIFE_MAIN_ONLY', '非 main 不能 sleep → LIFE_MAIN_ONLY');
  const roleWake = await service.wakeNow('char-a', { by: 'main', now: clock.t });
  ok(roleWake.ok === false && roleWake.code === 'LIFE_WAKE_FORBIDDEN', '角色/main 调 wakeNow → LIFE_WAKE_FORBIDDEN');
  ok(wakes.length === 0, '失败动作不触发任何唤醒');

  // 3) sleep + 多闹铃（一次性+每日）一次写入；无旧 mainEnergyMode 写入
  const slept = service.sleep('char-a', {
    now: clock.t, reason: '困了',
    alarms: [
      { id: 'daily-1', kind: 'daily', hour: 7, minute: 30, label: '起床' },
      { id: 'once-1', kind: 'once', at: clock.t + HOUR, label: '交稿' },
    ],
  });
  ok(slept.ok === true && slept.sleeping === true && slept.changed === true && slept.addedAlarms.length === 2, 'sleep 入睡并同时设 2 个闹铃', JSON.stringify(slept).slice(0, 200));
  const l1 = lifeA();
  ok(l1.exists && l1.life.state === 'sleeping' && l1.life.sleepStartedAt === clock.t && l1.life.sleepReason === '困了', 'life.json：sleeping + sleepStartedAt + 原因');
  eq(l1.life.alarms.length, 2, 'life.json 有 2 个闹铃');
  eq(service.status('char-a').state, 'sleeping', 'status 反映 sleeping');
  eq(readSubsystemState(dirA, 'char-a').mainEnergyMode, 'sleep', '旧 state.mainEnergyMode 保持旧值（仅读兼容，不参与门控）');
  eq(readSubsystemState(dirA, 'char-a').kernel?.phase, 'waiting', 'sleep 不改 kernel.phase');
  eq(readSubsystemState(dirA, 'char-a').sessions?.main, 'sess-same', 'sleep 不换会话/不删上下文');
  ok(readText(path.join(dirA, 'subsystems', 'audit.jsonl')).includes('"action":"life-sleep"'), 'life-sleep 审计已写');
  const noTmp = fs.readdirSync(path.join(dirA, 'subsystems')).filter((n) => n.endsWith('.tmp'));
  eq(noTmp.length, 0, '原子写后没有残留 .tmp');
  const again = service.sleep('char-a', { now: clock.t + 1000 });
  ok(again.ok === true && again.changed === false && again.sleeping === true, '重复 sleep 幂等（changed=false）');

  // 4) 第二个角色完全不受影响（多角色隔离）
  eq(lifeB().life.state, 'awake', 'char-a 睡了，char-b 仍 awake');
  ok(!fs.existsSync(lifePathOf(dirB).replace('life.json', 'life.json.bak')), '没有别的副作用文件');

  // 5) alarm-add/list/update/cancel + 写前备份
  const added = service.alarmAdd('char-a', { kind: 'once', at: clock.t + 2 * HOUR, label: '第二个一次性', id: 'once-2' }, { now: clock.t + 2000 });
  ok(added.ok === true && added.alarm.id === 'once-2' && added.alarms.length === 3, 'alarm-add 成功（3 个活跃闹铃）');
  const backups = fs.readdirSync(lifeBackupDirOf(dirA)).filter((n) => n.endsWith('-life.json'));
  ok(backups.length >= 1, '写前备份到 <charDir>/backups/life/（存在旧文件时）');
  { const bk = (() => { try { return JSON.parse(readText(path.join(lifeBackupDirOf(dirA), backups[0]))); } catch { return null; } })();
    ok(bk && bk.state === 'sleeping' && bk.alarms.length === 2, '备份内容是写前的 life.json（2 个闹铃、sleeping）'); }
  const listed = service.alarmList('char-a', { now: clock.t + 3000 });
  ok(listed.ok && listed.alarms.length === 3 && listed.alarms.every((a) => a.text && a.nextAt > 0), 'alarm-list 返回 id/nextAt/text');
  const upd = service.alarmUpdate('char-a', 'daily-1', { hour: 6, minute: 45, label: '早起' }, { now: clock.t + 4000 });
  ok(upd.ok && upd.alarm.hour === 6 && upd.alarm.label === '早起', 'alarm-update 改时间+标签');
  const updMissing = service.alarmUpdate('char-a', 'nope', { label: 'x' }, { now: clock.t + 5000 });
  ok(updMissing.ok === false && updMissing.code === 'ALARM_NOT_FOUND', 'update 不存在 → ALARM_NOT_FOUND');
  const canceled = service.alarmCancel('char-a', 'once-2', { now: clock.t + 6000 });
  ok(canceled.ok && canceled.alarm.status === 'cancelled' && canceled.alarms.length === 2, 'alarm-cancel 后活跃列表少一个（保留取消记录）');
  const beforeBad = readText(lifePathOf(dirA));
  const badUpd = service.alarmUpdate('char-a', 'daily-1', { kind: 'once', at: clock.t }, { now: clock.t + 7000 });
  ok(badUpd.ok === false && badUpd.code === 'ALARM_IN_PAST', '改成过去时间 → ALARM_IN_PAST');
  eq(readText(lifePathOf(dirA)), beforeBad, '失败更新不写 life.json');

  // 6) 唤醒提示/主人立刻唤醒（by=owner）幂等；角色不能；唤醒走 wakeMain(manual)
  const wakesBeforeOwner = wakes.length;
  const owner1 = await service.wakeNow('char-a', { by: 'owner', now: clock.t + 8000 });
  ok(owner1.ok === true && owner1.changed === true && owner1.source === 'owner', 'wakeNow(owner)：sleeping→awake，source=owner');
  eq(lifeA().life.awakeReason, 'owner', 'life.awakeReason=owner');
  eq(wakes.length, wakesBeforeOwner + 1, 'wakeNow 投递一次');
  const w1 = wakes[wakes.length - 1];
  ok(w1.reason === 'manual' && /主人立刻唤醒/.test(w1.detail) && w1.wakeSource === 'owner', 'wakeNow → wakeMain(reason=manual, detail 含“主人立刻唤醒”)');
  const owner2 = await service.wakeNow('char-a', { by: 'owner', now: clock.t + 9000 });
  ok(owner2.ok === true && owner2.changed === false && wakes.length === wakesBeforeOwner + 1, '重复 wakeNow 幂等（不重复投递）');
  ok((await service.wakeNow('char-a', { by: 'character' })).code === 'LIFE_WAKE_FORBIDDEN', '角色来源不能 wakeNow');

  // 7) 闹铃到点：睡眠中→awake(source=alarm)+wakeMain(plan, detail 含闹铃/标签)；多个同时只醒一次；不重复
  clock.t = BASE + 10 * MIN;
  service.sleep('char-a', { now: clock.t, alarms: [{ id: 'm1', kind: 'once', at: BASE + 20 * MIN, label: '同时A' }, { id: 'm2', kind: 'once', at: BASE + 20 * MIN, label: '同时B' }] });
  const wBefore = wakes.length;
  clock.t = BASE + 20 * MIN;
  const rDue = await service.tick();
  eq(wakes.length, wBefore + 1, '两个闹铃同时到期只醒一次');
  const wk = wakes[wakes.length - 1];
  ok(wk.reason === 'plan' && /闹铃/.test(wk.detail) && /同时/.test(wk.detail) && wk.characterId === 'char-a', '闹铃唤醒：reason=plan，detail 含【闹铃】与标签', JSON.stringify(wk).slice(0, 200));
  eq(lifeA().life.state, 'awake', '闹铃到点 → life awake');
  eq(lifeA().life.awakeReason, 'alarm', 'awakeReason=alarm');
  ok(lifeA().life.lastWake?.source === 'alarm' && lifeA().life.lastWake.catchUp === false, 'lastWake 记录 source=alarm、非错过');
  ok(lifeA().life.alarms.filter((a) => a.id === 'm1' || a.id === 'm2').every((a) => a.status === 'fired'), '同时到期的一次性闹铃都消耗为 fired');
  await service.tick();
  eq(wakes.length, wBefore + 1, '已醒后同一闹铃不重复叫');
  eq(readSubsystemState(dirA, 'char-a').lifeLastWake?.source, 'alarm', 'state.lifeLastWake 记录唤醒来源');
  eq(readSubsystemState(dirA, 'char-a').lifeLastWake?.mode, 'delivered', 'state.lifeLastWake.mode=delivered');

  // 8) 已醒时到期：只消耗不叫醒（一次性→fired；每日→次日）
  clock.t = BASE + 30 * MIN;
  service.alarmAdd('char-a', { id: 'awake-1', kind: 'once', at: BASE + 40 * MIN, label: '醒着到点' }, { now: clock.t });
  const wAwake = wakes.length;
  clock.t = BASE + 40 * MIN;
  await service.tick();
  eq(wakes.length, wAwake, '已醒时闹铃到期不叫醒');
  eq(lifeA().life.alarms.find((a) => a.id === 'awake-1')?.status, 'fired', '已醒到期的一次性闹铃被消耗为 fired');

  // 9) 错过多天：一次性/每日都只补醒最近一次且 catchUp=true
  clock.t = BASE + 50 * MIN;
  service.alarmAdd('char-a', { id: 'miss-once', kind: 'once', at: BASE + 60 * MIN, label: '错过的一次' }, { now: clock.t });
  service.alarmAdd('char-a', { id: 'miss-daily', kind: 'daily', hour: 7, minute: 30, label: '错过的每日' }, { now: clock.t });
  service.sleep('char-a', { now: clock.t });
  const wMiss = wakes.length;
  clock.t = BASE + 72 * HOUR; // 离线 3 天
  await service.tick();
  eq(wakes.length, wMiss + 1, '离线跨过多个闹铃（一次性+每日多天）只补醒一次');
  const wkMiss = wakes[wakes.length - 1];
  ok(wkMiss.reason === 'plan' && /错过补醒一次/.test(wkMiss.detail) && wkMiss.catchUp === true, '补醒标签 catchUp=true，detail 说明错过补醒一次', JSON.stringify(wkMiss).slice(0, 220));
  eq(lifeA().life.lastWake?.catchUp, true, 'lastWake.catchUp=true');
  ok(lifeA().life.alarms.find((a) => a.id === 'miss-once')?.status === 'fired', '错过的一次性闹铃消耗');
  eq(lifeA().life.alarms.find((a) => a.id === 'miss-daily')?.lastFiredAt, BASE + 72 * HOUR - 16.5 * HOUR, '错过的每日闹铃只补最近一次本地 07:30');
  await service.tick();
  eq(wakes.length, wMiss + 1, '补醒后不重复');

  // 10) 无闹铃无限睡 + 多角色隔离：char-a 无闹铃一直睡；char-b 闹铃到点单独醒
  clock.t = BASE + 80 * HOUR;
  service.alarmCancel('char-a', 'miss-daily', { now: clock.t });
  service.alarmCancel('char-a', 'daily-1', { now: clock.t });
  // 清掉 char-a 其余 pending
  for (const a of lifeA().life.alarms.filter((x) => x.status === 'pending')) service.alarmCancel('char-a', a.id, { now: clock.t });
  service.sleep('char-a', { now: clock.t });
  service.alarmAdd('char-b', { id: 'b1', kind: 'once', at: clock.t + 5 * MIN, label: '乙的闹铃' }, { now: clock.t });
  service.sleep('char-b', { now: clock.t });
  const wIso = wakes.length;
  clock.t += 2 * MIN;
  await service.tick();
  eq(wakes.length, wIso, '无闹铃角色一直睡：2 分钟后无唤醒');
  eq(lifeA().life.state, 'sleeping', '无闹铃角色仍 sleeping');
  clock.t += 4 * MIN;
  await service.tick();
  eq(wakes.length, wIso + 1, 'char-b 闹铃到点只叫醒 char-b 一次');
  ok(wakes[wakes.length - 1].characterId === 'char-b' && lifeB().life.state === 'awake' && lifeA().life.state === 'sleeping', '多角色隔离：char-b 醒，char-a 仍睡');

  // 11) 意图通道（桥接 → state.lifeIntent → 宿主 tick 写 life → lifeIntentResult）
  clock.t += 10 * MIN;
  patchSubsystemState(dirA, 'char-a', (s) => {
    s.lifeIntent = { id: 'int-1', action: 'alarm-add', by: 'main', payload: { alarm: { kind: 'daily', hour: 9, minute: 5, label: '意图加的' } }, at: clock.t, expiresAt: clock.t + 4500 };
    s.lifeIntentResult = null; return s;
  });
  await service.tick();
  const st1 = readSubsystemState(dirA, 'char-a');
  ok(st1.lifeIntent === null && st1.lifeIntentResult?.id === 'int-1' && st1.lifeIntentResult.ok === true, '宿主 tick 消费 lifeIntent 并写 lifeIntentResult');
  ok(lifeA().life.alarms.some((a) => a.label === '意图加的' && a.hour === 9), '意图新增的闹铃已写入 life.json');
  clock.t += 10_000;
  const beforeExpired = readText(lifePathOf(dirA));
  patchSubsystemState(dirA, 'char-a', (s) => { s.lifeIntent = { id: 'int-exp', action: 'sleep', by: 'main', payload: {}, at: clock.t - 9000, expiresAt: clock.t - 8000 }; s.lifeIntentResult = null; return s; });
  await service.tick();
  const st2 = readSubsystemState(dirA, 'char-a');
  ok(st2.lifeIntentResult?.code === 'LIFE_INTENT_EXPIRED' && readText(lifePathOf(dirA)) === beforeExpired, '过期意图 → LIFE_INTENT_EXPIRED 且不改 life');
  patchSubsystemState(dirA, 'char-a', (s) => { s.lifeIntent = { id: 'int-wake', action: 'wakeNow', by: 'main', payload: {}, at: clock.t, expiresAt: clock.t + 4500 }; s.lifeIntentResult = null; return s; });
  await service.tick();
  ok(readSubsystemState(dirA, 'char-a').lifeIntentResult?.code === 'LIFE_WAKE_FORBIDDEN', '意图里的 wakeNow 被拒（不能绕过主人唤醒）');

  // 12) 损坏 life.json：读按 awake；写入时先备份损坏原文
  fs.writeFileSync(lifePathOf(dirB), '{broken json for backup');
  eq(service.status('char-b').state, 'awake', '损坏文件 → 归一 awake');
  const fix = service.alarmAdd('char-b', { kind: 'daily', hour: 8, minute: 0, label: '修复后' }, { now: clock.t });
  ok(fix.ok === true, '损坏后仍可正常写入（先备份后原子替换）');
  ok(fs.readdirSync(lifeBackupDirOf(dirB)).some((n) => readText(path.join(lifeBackupDirOf(dirB), n)).includes('{broken json for backup')), '损坏的原文件已原样备份');
  ok(JSON.parse(fs.readFileSync(lifePathOf(dirB), 'utf8')).alarms.length === 1, 'life.json 替换为合法 JSON');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

// ══════════ B. 真实 supervisor + 生命服务 + 桥接（假会话/假 ctx；临时角色目录） ══════════
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-sup-'));
const character = { id: 'char-life', name: '测试', dir: tmp };
const prompts = [];
const createdSessions = [];
const known = new Set();
const supCfg = {
  ownerQQ: '10001', timezone: TZ,
  subsystems: { main: { enabled: true, mode: 'always' } },
  kernel: { residentMain: true },
  dsh: { provider: 'deepseek-official', model: 'deepseek-flash' },
};
try {
  const ctx = {
    get(name) {
      if (name === 'workspaceController') return { create: async () => ({ workspaceId: 'ws-life' }), rename: async () => ({}), archiveSession: async () => ({}) };
      if (name === 'sessionController') {
        return {
          inspect: async (id) => { if (!known.has(id)) throw new Error('unknown'); return { ok: true }; },
          create: async ({ sessionId }) => { known.add(sessionId); createdSessions.push(sessionId); return {}; },
          rename: async () => ({}),
          selectModel: async () => ({ ok: true, selected: { provider: 'p', model: 'm' } }),
          prompt: async (request) => { prompts.push(request); return { ok: true }; },
          cancel: async () => ({}),
        };
      }
      return null;
    },
  };
  const sup = createSubsystemSupervisor({
    ctx, dshHome: tmp, workRoot: tmp,
    readQqConfig: () => ({ config: supCfg }),
    readCurrentCharacter: () => character,
    characterPaths: () => ({ dir: tmp, innerState: path.join(tmp, 'inner-state.json') }),
    pluginLog: () => {},
    bridgeStatus: async () => ({ running: true }),
    startBridge: null,
    getSchedulerStatus: () => ({ running: false }),
    tokenBudget: { snapshot: () => ({ usage: { main: { cost: 0, tokens: 0 }, total: { cost: 0, tokens: 0 } }, limits: { main: { cny: null, tokens: null }, total: { cny: null, tokens: null } } }) },
    innerStateService: { snapshot: () => ({ state: { plans: { short: [], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }), appendHandoffThought: () => ({ ok: true }) },
  });
  const promptText = (item) => Array.isArray(item?.content) ? String(item.content[0]?.text ?? '') : String(item?.content ?? '');
  const stateOf = () => readSubsystemState(tmp, character.id);
  const wakesForSup = [];
  let realNow = Date.now();
  const life = createLifeService({
    readCurrentCharacter: () => character,
    listCharacters: () => [{ id: character.id }],
    characterPaths: () => ({ dir: tmp }),
    readQqConfig: () => ({ config: supCfg }),
    wakeMain: async (payload) => { wakesForSup.push(payload); return sup.wakeMain(payload); },
    recoverMain: async () => { try { await sup.reconcile(); } catch {} },
    now: () => realNow,
  });

  await sup.reconcile();
  ok(Boolean(sup.status().main.sessionId), 'supervisor 主循环已启动（假会话）');
  const sessionBefore = sup.status().main.sessionId;
  const createdBefore = createdSessions.length;
  prompts.length = 0;

  // 睡眠：不换会话、不新建、不改 kernel.phase
  const kernelBefore = stateOf().kernel?.phase;
  realNow += 1000;
  const sl = life.sleep(character.id, { now: realNow, reason: '测试睡下', alarms: [{ id: 'sup-once', kind: 'once', at: realNow + 5 * MIN, label: '叫醒测试' }] });
  ok(sl.ok === true && sl.sleeping === true, 'supervisor 场景：角色 sleep 成功');
  eq(sup.status().main.sessionId, sessionBefore, 'sleep 不换会话（sessionId 不变）');
  eq(createdSessions.length, createdBefore, 'sleep 不新建会话');
  eq(stateOf().kernel?.phase, kernelBefore, 'sleep 不把 kernel.phase 当睡眠（不变）');
  eq(lifeA2().state, 'sleeping', 'life.json sleeping');
  function lifeA2() { return readLifeFile(tmp, { now: realNow, timeZone: TZ }).life; }

  // sleeping 时所有 wakeMain 理由（含 manual/plan/command/mailbox/心跳/自驱/自选/恢复/启动）都被拦
  for (const reason of ['manual', 'plan', 'command', 'request', 'mailbox', 'memory-forget', 'owner-code', 'handoff', 'console', 'send', 'self', 'intent', 'resume', 'watchdog', 'startup', 'rhythm-self', 'rhythm-active']) {
    const r = await sup.wakeMain({ reason, bypassLimits: true, detail: 'x' });
    ok(r.ok === false && r.skipped === 'sleep', `sleeping：wakeMain(${reason}) 被拦（skipped=sleep）`, JSON.stringify(r));
  }
  // P74-R11：旧定时/伪主动理由先于睡眠门直接退场（retired-reason，不入耐久队列；不再产生任何唤醒）。
  for (const reason of ['heartbeat', 'tick', 'think', 'offline-resume', 'recall']) {
    const r = await sup.wakeMain({ reason, bypassLimits: true, detail: '旧噪声' });
    ok(r.ok === false && r.skipped === 'retired-reason' && r.retired === true, `sleeping/awake：旧理由 ${reason} 直接 retired-reason`, JSON.stringify(r));
  }
  eq(prompts.length, 0, 'sleeping：所有 wakeMain 都没有产生 prompt');
  eq(Number(stateOf().mainWakeAt || 0), 0, 'sleeping：wakeMain 不写 mainWakeAt');
  const mail = sendMailbox(tmp, { from: 'qq', to: 'main', kind: 'note', text: '睡中留言' });
  ok(mail.ok === true, '睡中留言仍入信箱（只入队）');
  appendConsoleMessage(tmp, { id: 'cm-life-sleep', at: realNow, text: '睡中主人说话' });
  const dc = await sup.deliverConsole('睡中主人说话');
  ok(dc.ok === true && dc.mode === 'queued' && dc.deferred === true && dc.sleep === true, 'sleeping：deliverConsole 只入队（queued/deferred/sleep），不 steer/不 prompt', JSON.stringify(dc));
  eq(prompts.length, 0, 'sleeping：deliverConsole 没有产生 prompt');
  ok(readConsoleInbox(tmp).items.some((m) => m.id === 'cm-life-sleep' && !m.consumedAt), '睡中控制台消息仍在收件箱（不丢）');
  const wd = await sup.mainOfflineWatchdog({ now: realNow + 10 * MIN });
  ok(wd.fired === false && wd.skipped === 'retired-offline-resume', 'sleeping：离线看门狗已退场（retired-offline-resume，不拉回）', JSON.stringify(wd));
  const stuck = await sup.maybeRecoverStuckTurn({ now: realNow + 10 * MIN });
  ok(stuck.stuck === false && stuck.skipped === 'sleep', 'sleeping：卡住恢复不 steer/不重启（skipped=sleep）', JSON.stringify(stuck));
  eq(prompts.length, 0, 'sleeping：看门狗/卡住恢复都没有 prompt');

  // 闹铃到点（events 模式 poke 路径由 R6 wait 测试覆盖；这里走 supervisor wakeMain → 同会话 prompt）
  realNow += 5 * MIN;
  const wBefore = wakesForSup.length;
  await life.tick();
  eq(wakesForSup.length, wBefore + 1, '闹铃到点：life 调 wakeMain 一次');
  ok(wakesForSup[wakesForSup.length - 1].reason === 'plan' && /叫醒测试/.test(wakesForSup[wakesForSup.length - 1].detail), '闹铃 wakeMain reason=plan，detail 带闹铃标签');
  ok(prompts.length === 1, '闹铃到点：向同一会话投递一条 prompt', String(prompts.length));
  const wakePrompt = promptText(prompts[prompts.length - 1]);
  ok(/闹铃|叫醒测试/.test(wakePrompt) && /叫醒测试/.test(wakePrompt), '唤醒 prompt 明确带“闹铃/标签”（不是旧 tick/heartbeat）', wakePrompt.slice(0, 160));
  eq(lifeA2().state, 'awake', '闹铃后 life=awake');
  eq(lifeA2().awakeReason, 'alarm', 'awakeReason=alarm');
  eq(sup.status().main.sessionId, sessionBefore, '闹铃唤醒后仍是同一 DSH 会话');
  eq(createdSessions.length, createdBefore, '闹铃唤醒不新建会话');
  eq(stateOf().lifeLastWake?.mode, 'delivered', 'state.lifeLastWake.mode=delivered');

  // 主人立刻唤醒（by=owner）：source=owner、prompt 含“主人立刻唤醒”、id 幂等；角色不能调
  await life.sleep(character.id, { now: realNow });
  prompts.length = 0;
  const forbidden = await life.wakeNow(character.id, { by: 'main', now: realNow });
  ok(forbidden.ok === false && forbidden.code === 'LIFE_WAKE_FORBIDDEN' && lifeA2().state === 'sleeping', '主人立刻唤醒：角色渠道被拒且仍睡');
  const ow = await life.wakeNow(character.id, { by: 'owner', now: realNow });
  ok(ow.ok === true && ow.changed === true && ow.source === 'owner' && lifeA2().awakeReason === 'owner', 'wakeNow(owner)：awake + awakeReason=owner');
  ok(prompts.length === 1 && /主人立刻唤醒/.test(promptText(prompts[0])), '主人立刻唤醒：同会话 prompt 明确说明来源', promptText(prompts[0] || {}).slice(0, 120));
  eq(sup.status().main.sessionId, sessionBefore, '主人唤醒后仍是同一会话');
  const ow2 = await life.wakeNow(character.id, { by: 'owner', now: realNow + 100 });
  ok(ow2.changed === false && prompts.length === 1, 'wakeNow 幂等：已醒不再投递');

  // 旧 plan-alarms：睡眠中不触发、不回落 QQ（callBridge 不被调用）
  let bridgeCalls = 0;
  const planService = createPlanAlarmService({
    innerStateService: {
      snapshot: () => ({ state: { plans: { short: [{ id: 'p1', status: 'open', alarmAt: new Date(realNow - MIN).toISOString(), text: '规划到点提醒', layer: 'short' }], medium: [], long: [] }, thoughts: { pinned: [], stream: [] } } }),
      action: async () => ({ ok: true }),
    },
    readCurrentCharacter: () => character,
    readQqConfig: () => ({ config: supCfg }),
    callBridge: async () => { bridgeCalls += 1; return { ok: true, data: { ok: true } }; },
    wakeMain: (payload) => sup.wakeMain(payload),
    isSleeping: (id) => life.isSleeping(id),
    stateFile: path.join(tmp, 'plan-alarms-test.json'),
    log: () => {}, now: () => realNow,
  });
  await life.sleep(character.id, { now: realNow, reason: '睡中规划' });
  prompts.length = 0;
  const pt = await planService.tick();
  ok(pt.ok === true && pt.skipped === 'sleep', '旧规划闹钟：life=sleeping 时 skipped=sleep（不触发）', JSON.stringify(pt));
  eq(prompts.length, 0, '旧规划闹钟睡眠中不 wakeMain/不 prompt');
  eq(bridgeCalls, 0, '旧规划闹钟睡眠中不回落 QQ（callBridge 0 次）');
  eq(lifeA2().state, 'sleeping', '规划闹钟不改变睡眠状态');
  // 醒着时旧规划闹钟仍可用（走合法主循环路径）
  realNow = BASE + 9 * HOUR; // 09:00 +08:00（避开旧规划闹钟安静时段 23:30–08:30）
  await life.wakeNow(character.id, { by: 'owner', now: realNow });
  prompts.length = 0;
  const ptAwake = await planService.tick();
  ok(ptAwake.ok === true && (ptAwake.planId === 'p1' || ptAwake.skipped === undefined), '旧规划闹钟：醒着时仍可提醒', JSON.stringify(ptAwake));
  ok(prompts.length >= 1, '旧规划闹钟醒着时走主循环 prompt');

  // ── 桥接真实路由：sleep/alarm-* 经 state.lifeIntent（桥接不写 life.json）；wait 睡中保持→闹铃后返回 alarm ──
  const mainToken = issuePrincipalToken(tmp, 'main');
  const bridgeRoutes = createSubsystemRoutes({
    readBody: async (req) => (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {})),
    readCurrentCharacter: () => character,
    currentCharacterDir: () => tmp,
    principalFor: (key, token) => principalForKey(key, token, { characterDir: tmp }),
    getCfg: () => supCfg,
    log: () => {},
    waitPollMs: 25,
  });
  const responses = [];
  const sendJson = (body, status = 200) => responses.push({ body, status });
  const postRoute = async (body) => {
    const req = { method: 'POST', headers: { 'x-agent-token': mainToken }, body: { key: 'subsystem:main', ...body } };
    await bridgeRoutes.subsystem(req, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main' }) }, sendJson);
    return responses[responses.length - 1];
  };
  const bWakes = [];
  const realLife = createLifeService({
    readCurrentCharacter: () => character,
    listCharacters: () => [{ id: character.id }],
    characterPaths: () => ({ dir: tmp }),
    readQqConfig: () => ({ config: supCfg }),
    wakeMain: async (payload) => { bWakes.push(payload); return sup.wakeMain(payload); },
    recoverMain: async () => { try { await sup.reconcile(); } catch {} },
  });
  let ticking = true;
  const ticker = (async () => { while (ticking) { await realLife.tick(); await sleep(20); } })();

  // 先让角色睡下（确保 awake 状态）
  if (realLife.isSleeping(character.id)) await realLife.wakeNow(character.id, { by: 'owner' });
  // 先把前面“睡中留言/控制台”期间排队的 console 交付掉（证明睡中排队不丢），再开始桥接闹铃用例。
  {
    const drainReq = new EventEmitter();
    drainReq.method = 'POST'; drainReq.headers = { 'x-agent-token': mainToken };
    drainReq.body = { key: 'subsystem:main', action: 'wait', timeoutMs: 300000, afterMailboxAt: Date.now() + 600000 };
    await bridgeRoutes.subsystem(drainReq, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main' }) }, sendJson);
    const drainedResp = responses[responses.length - 1];
    ok(drainedResp?.body?.event === 'console' && drainedResp.body.messages?.some((m) => m.id === 'cm-life-sleep'), '睡中排队的 console 在醒来后的 wait 交付（不丢）', JSON.stringify(drainedResp?.body?.event));
  }
  prompts.length = 0;
  const sleepResp = await postRoute({ action: 'sleep', reason: '桥接睡下', changes: { alarms: [
    { kind: 'once', at: Date.now() + 1800, label: '桥接闹铃' },
    { kind: 'daily', hour: 8, minute: 0, label: '每日八点' },
  ] } });
  ok(sleepResp.status === 200 && sleepResp.body.ok === true && sleepResp.body.sleeping === true && sleepResp.body.state?.alarmCount === 2, '桥接 home_subsystem(sleep)：经 lifeIntent 由宿主写入，返回 sleeping 快照', JSON.stringify(sleepResp.body).slice(0, 220));
  ok(realLife.isSleeping(character.id) && realLife.getLife(character.id).life.alarms.length >= 2, '桥接 sleep 后 life.json 由宿主写入：sleeping + 2 闹铃');
  ok(String(sleepResp.body.hint || '').includes('收尾'), 'sleep 返回 hint 要求本轮收尾（不继续调工具）');
  eq(stateOf().mainEnergyMode, undefined, '桥接 sleep 不写旧 mainEnergyMode');
  const listResp = await postRoute({ action: 'alarm-list' });
  ok(listResp.status === 200 && listResp.body.alarms?.length >= 2, '桥接 alarm-list 返回闹铃列表（含 nextAt/text）');
  const updResp = await postRoute({ action: 'alarm-update', alarmId: listResp.body.alarms.find((a) => a.kind === 'daily')?.id, changes: { minute: 15 } });
  ok(updResp.status === 200 && updResp.body.alarm?.minute === 15, '桥接 alarm-update 生效');
  const cancelResp = await postRoute({ action: 'alarm-cancel', alarmId: 'nope' });
  ok(cancelResp.status === 404 && cancelResp.body.code === 'ALARM_NOT_FOUND', '桥接 alarm-cancel 不存在 → 404 ALARM_NOT_FOUND');
  const badAlarm = await postRoute({ action: 'alarm-add', changes: { kind: 'once', at: Date.now() - 5000 } });
  ok(badAlarm.status === 400 && badAlarm.body.code === 'ALARM_IN_PAST', '桥接 alarm-add 过去时间 → 400 ALARM_IN_PAST');
  const bridgeWake = await postRoute({ action: 'wake' });
  ok(bridgeWake.status === 403 && bridgeWake.body.code === 'LIFE_WAKE_FORBIDDEN', '桥接 wake → 403 LIFE_WAKE_FORBIDDEN');
  const roleToken = principalForKey('qq:private:10001', 'bad-token', { characterDir: tmp });
  ok(roleToken == null || roleToken.id !== 'main', '非主循环令牌不能冒充 main');

  // wait：sleeping 时不返回（队列里的 console/mailbox 也不交付），闹铃 260ms 后到点 → wakeMain poke → wait 返回 alarm
  const waitReq = new EventEmitter();
  waitReq.method = 'POST'; waitReq.headers = { 'x-agent-token': mainToken };
  waitReq.body = { key: 'subsystem:main', action: 'wait', timeoutMs: 300000, afterMailboxAt: Date.now() + 600000 };
  const respBeforeWait = responses.length;
  const waitDone = bridgeRoutes.subsystem(waitReq, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main' }) }, sendJson);
  await sleep(80);
  eq(responses.length, respBeforeWait, 'sleeping + wait：80ms 内没有返回任何帧（排队 console/mailbox 也不交付）');
  const liveWaitState = stateOf();
  ok(Number(liveWaitState.mainWaitingSince) > 0 && Number(liveWaitState.mainWaitHeartbeatAt) > 0 && Number(liveWaitState.mainWaitPid) === process.pid,
    '睡眠 wait 是真实活跃 HTTP wait：持续心跳 + 属主 pid（不靠 turn.active）', JSON.stringify({ since: liveWaitState.mainWaitingSince, hb: liveWaitState.mainWaitHeartbeatAt, pid: liveWaitState.mainWaitPid }));
  eq(sup.status().main.turnActive, false, '该睡眠 wait 夹具没有 turn.active（验证仅凭真实等待心跳也不会被误清）');
  await waitDone;
  const waitResp = responses[responses.length - 1];
  ok(waitResp?.body?.event === 'alarm', '闹铃到点后 wait 返回 event=alarm（带闹铃原因）', JSON.stringify(waitResp?.body).slice(0, 220));
  eq(Number(stateOf().mainWaitingSince), 0, 'alarm 返回后等待标记已由桥接清理');
  ok(/闹铃|到点/.test(String(waitResp?.body?.hint || '')), 'wait alarm 帧 hint 说明闹铃到点');
  ok(bWakes.some((w) => w.reason === 'plan' && /桥接闹铃/.test(w.detail || '')), '闹铃 wakeMain detail 带“桥接闹铃”标签');
  eq(sup.status().main.sessionId, sessionBefore, '整条链路后仍是同一 DSH 会话');
  eq(createdSessions.length, createdBefore, '整条链路未新建会话');
  // 再次睡下（无闹铃）→ 睡中排队 console；主人立刻唤醒（poke manual）→ wait 交付排队 console（不丢）
  await realLife.sleep(character.id, { reason: '再睡一下' });
  appendConsoleMessage(tmp, { id: 'cm-after-wake2', at: Date.now(), text: '再睡时的控制台消息' });
  const framesBeforeWait2 = responses.length;
  const wait2Req = new EventEmitter();
  wait2Req.method = 'POST'; wait2Req.headers = { 'x-agent-token': mainToken };
  wait2Req.body = { key: 'subsystem:main', action: 'wait', timeoutMs: 300000, afterMailboxAt: Date.now() + 600000 };
  const wait2 = bridgeRoutes.subsystem(wait2Req, {}, { searchParams: new URLSearchParams({ key: 'subsystem:main' }) }, sendJson);
  await sleep(90);
  eq(responses.length, framesBeforeWait2, '睡中 wait 保持不返回（无帧）');
  ok(Number(stateOf().mainWaitHeartbeatAt) > 0 && Number(stateOf().mainWaitPid) === process.pid, '第二次睡眠 wait 也有活跃心跳/属主 pid');
  await realLife.wakeNow(character.id, { by: 'owner' });
  await wait2;
  const queuedResp = responses[responses.length - 1];
  ok(queuedResp?.body?.event === 'console' && queuedResp.body.messages?.some((m) => m.id === 'cm-after-wake2'), '主人立刻唤醒后 wait 交付睡中排队的 console（不丢）', JSON.stringify(queuedResp?.body?.event));
  eq(Number(stateOf().mainWaitingSince), 0, 'console 返回后等待标记已清理');
  ticking = false;
  await ticker;
  realLife.stop(); life.stop();

  // 工具代际：旧主循环会话按代际退役
eq(TOOL_GENERATION, 17, '工具代际 = 17（P80-S6 第七子系统「游戏」新增 home_game + 独立 mcp__game__*；旧主循环/微信会话仍按代际退役）');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-life-service 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-life-service 通过（${passed} 项断言）`);
