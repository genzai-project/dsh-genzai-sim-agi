#!/usr/bin/env node
// @domain main
/**
 * test-life-r9.mjs —— P74-R9 收口：QQ/微信/派单 خواب旁路门控、醒后恢复接线、多角色工具守卫目录解析、
 * 旧 mainEnergyMode 一次性安全迁移（dry-run/备份/幂等/已有 life 不覆盖/失败不丢旧数据）。全部临时目录/假定时器。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLifeService } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js';
import { readLifeFile, lifePathOf, lifeBackupDirOf, migrateLegacyLife } from '../plugins/dsh-genzai-sim-agi/lib/role-runtime/life-store.js';
import { isLifeSleeping, pickCharacterDirForSession } from '../src/life-gate.js';
import { resolveLifeDirForToolCall, sleepingToolDecision } from '../plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs';
import { readSubsystemState, patchSubsystemState } from '../src/subsystems/state.js';

let passed = 0, failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const srcOf = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-life-r9-'));
const mkChar = (id) => { const dir = path.join(root, id); fs.mkdirSync(path.join(dir, 'subsystems'), { recursive: true }); return dir; };
const now = Date.UTC(2026, 11, 18, 16, 0, 0);
const readStateRaw = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'subsystems', 'state.json'), 'utf8'));
try {
  // ── 1) 旧 mainEnergyMode 迁移：dry-run 只读；真正迁移备份+awake+标记；幂等；life 已存在不覆盖 ──
  const dirA = mkChar('char-legacy-a');
  patchSubsystemState(dirA, 'char-legacy-a', (s) => { s.mainEnergyMode = 'sleep'; s.mainEnergySince = now - 12345; s.kernel = { phase: 'waiting' }; return s; });
  const rawBefore = fs.readFileSync(path.join(dirA, 'subsystems', 'state.json'), 'utf8');
  const preview = migrateLegacyLife({ characterDir: dirA, characterId: 'char-legacy-a', now, dryRun: true });
  ok(preview.ok === true && preview.action === 'would-migrate' && preview.oldMode === 'sleep', 'dry-run：旧 mainEnergyMode=sleep → would-migrate（旧 sleep 不带入新睡）', JSON.stringify(preview));
  ok(!fs.existsSync(lifePathOf(dirA)), 'dry-run 不创建 life.json');
  ok(!fs.existsSync(lifeBackupDirOf(dirA)) || fs.readdirSync(lifeBackupDirOf(dirA)).length === 0, 'dry-run 不写备份');
  eq(fs.readFileSync(path.join(dirA, 'subsystems', 'state.json'), 'utf8'), rawBefore, 'dry-run 不改 state.json');
  const migrated = migrateLegacyLife({ characterDir: dirA, characterId: 'char-legacy-a', now, dryRun: false });
  ok(migrated.ok === true && migrated.action === 'migrated' && migrated.oldMode === 'sleep', '真正迁移：migrated（oldMode=sleep）');
  const lifeA = readLifeFile(dirA, { now }).life;
  ok(lifeA.state === 'awake' && lifeA.awakeReason === 'init' && lifeA.lastAlarmFiredAt === 0, 'life.json 初始为 awake（旧 sleep 不隐式进 sleeping）');
  const backupFiles = fs.readdirSync(lifeBackupDirOf(dirA)).filter((n) => n.startsWith('legacy-state-') && n.endsWith('.json'));
  ok(backupFiles.length === 1, '旧 state.json 原样备份到 <char>/backups/life/legacy-state-*.json');
  eq(fs.readFileSync(path.join(lifeBackupDirOf(dirA), backupFiles[0]), 'utf8'), rawBefore, '备份内容与旧 state.json 原文逐字节一致');
  ok(fs.readFileSync(path.join(dirA, 'subsystems', 'audit.jsonl'), 'utf8').includes('"action":"life-migrate-legacy"'), '迁移审计 life-migrate-legacy（只记旧 mode）');
  const rawAfter = fs.readFileSync(path.join(dirA, 'subsystems', 'state.json'), 'utf8');
  ok(rawAfter.includes('"mainEnergyMode": "sleep"') || rawAfter.includes('"mainEnergyMode":"sleep"'), '旧 mainEnergyMode 字段保留不删');
  ok(rawAfter.includes('"mainEnergySince"'), '旧 mainEnergySince 字段保留不删');
  const lifeAfter = fs.readFileSync(lifePathOf(dirA), 'utf8');
  ok(migrateLegacyLife({ characterDir: dirA, characterId: 'char-legacy-a', now: now + 1000, dryRun: false }).action === 'skip', 'life 已存在 → 再迁移 skip（幂等）');
  eq(fs.readFileSync(lifePathOf(dirA), 'utf8'), lifeAfter, '重复迁移不重写 life.json');
  ok(fs.readdirSync(lifeBackupDirOf(dirA)).filter((n) => n.startsWith('legacy-state-')).length === 1, '重复迁移不再增备份');

  // 已存在 life（sleeping）+ 旧字段 → 绝不覆盖
  const dirB = mkChar('char-legacy-b');
  patchSubsystemState(dirB, 'char-legacy-b', (s) => { s.mainEnergyMode = 'awake'; s.mainEnergySince = now; return s; });
  fs.writeFileSync(lifePathOf(dirB), JSON.stringify({ version: 1, state: 'sleeping', since: now, sleepStartedAt: now, alarms: [{ id: 'x', kind: 'daily', hour: 7, minute: 0, label: '保留', status: 'pending', enabled: true }] }));
  const lifeBraw = fs.readFileSync(lifePathOf(dirB), 'utf8');
  ok(migrateLegacyLife({ characterDir: dirB, characterId: 'char-legacy-b', now, dryRun: true }).reason === 'life-exists', '已有 life.json → dry-run skip(life-exists)');
  ok(migrateLegacyLife({ characterDir: dirB, characterId: 'char-legacy-b', now, dryRun: false }).action === 'skip' && fs.readFileSync(lifePathOf(dirB), 'utf8') === lifeBraw, '已有 life.json 绝不覆盖（sleeping+闹铃原样）');

  // 没有旧字段 → skip（不创建 life）
  const dirC = mkChar('char-legacy-c');
  fs.writeFileSync(path.join(dirC, 'subsystems', 'state.json'), JSON.stringify({ version: 1, items: { 'char-legacy-c': { kernel: { phase: 'waiting' } } } }));
  ok(migrateLegacyLife({ characterDir: dirC, characterId: 'char-legacy-c', now, dryRun: false }).reason === 'no-legacy-fields' && !fs.existsSync(lifePathOf(dirC)), '无旧字段 → skip 且不创建 life.json');

  // 备份失败保护：backups/life 位置被同名文件占用 → 不写 life、旧 state 不动
  const dirD = mkChar('char-legacy-d');
  patchSubsystemState(dirD, 'char-legacy-d', (s) => { s.mainEnergyMode = 'sleep'; s.mainEnergySince = now - 1; return s; });
  const dRaw = fs.readFileSync(path.join(dirD, 'subsystems', 'state.json'), 'utf8');
  fs.writeFileSync(path.join(dirD, 'backups'), 'blocker');
  const failed = migrateLegacyLife({ characterDir: dirD, characterId: 'char-legacy-d', now, dryRun: false });
  ok(failed.ok === false && failed.code === 'LEGACY_BACKUP_FAILED', '备份失败 → 结构化失败，不迁移', JSON.stringify(failed));
  ok(!fs.existsSync(lifePathOf(dirD)) && fs.readFileSync(path.join(dirD, 'subsystems', 'state.json'), 'utf8') === dRaw, '备份失败不丢旧数据（life 未写、state 原样）');

  // 服务层 migrateLegacy + start 自动迁移（假定时器，不真跑计时）
  const dirE = mkChar('char-legacy-e');
  patchSubsystemState(dirE, 'char-legacy-e', (s) => { s.mainEnergyMode = 'sleep'; s.mainEnergySince = now - 5; return s; });
  const intervals = [];
  const svc = createLifeService({
    readCurrentCharacter: () => ({ id: 'char-legacy-e', dir: dirE }),
    listCharacters: () => [{ id: 'char-legacy-e' }],
    characterPaths: () => ({ dir: dirE }),
    readQqConfig: () => ({ config: { timezone: 'Asia/Shanghai' } }),
    wakeMain: async () => ({ ok: true }),
    now: () => now,
    setIntervalFn: (fn, ms) => { const t = { fn, ms, unref() {} }; intervals.push(t); return t; },
    clearIntervalFn: () => {},
  });
  const svcPreview = svc.migrateLegacy({ dryRun: true });
  ok(svcPreview.some((m) => m.characterId === 'char-legacy-e' && m.action === 'would-migrate') && !fs.existsSync(lifePathOf(dirE)), 'service.migrateLegacy(dryRun) 只读预览');
  svc.start();
  ok(readLifeFile(dirE, { now }).life.state === 'awake' && readSubsystemState(dirE, 'char-legacy-e').lifeLegacyMigrated?.from === 'sleep', 'service.start() 自动迁移：life=awake + state.lifeLegacyMigrated 标记');
  ok(readSubsystemState(dirE, 'char-legacy-e').mainEnergyMode === 'sleep', '迁移后旧 mainEnergyMode 字段仍在（仅标已迁移）');
  ok(intervals.length === 1 && intervals[0].ms === 2000, 'start() 挂单个 2s tick（假定时器）');
  svc.stop();
  const markerBefore = JSON.stringify(readSubsystemState(dirE, 'char-legacy-e').lifeLegacyMigrated);
  const lifeE = fs.readFileSync(lifePathOf(dirE), 'utf8');
  svc.start(); svc.stop();
  ok(JSON.stringify(readSubsystemState(dirE, 'char-legacy-e').lifeLegacyMigrated) === markerBefore && fs.readFileSync(lifePathOf(dirE), 'utf8') === lifeE && fs.readdirSync(lifeBackupDirOf(dirE)).filter((n) => n.startsWith('legacy-state-')).length === 1, '再次 start 不重复迁移/不重写/不增备份');

  // ── 2) 多角色工具守卫：按会话/角色目录解析（A 睡不误杀 B，也不放行 A） ──
  const gA = mkChar('char-guard-a');
  const gB = mkChar('char-guard-b');
  fs.writeFileSync(lifePathOf(gA), JSON.stringify({ version: 1, state: 'sleeping', since: now, alarms: [] }));
  fs.writeFileSync(lifePathOf(gB), JSON.stringify({ version: 1, state: 'awake', since: now, alarms: [] }));
  const entries = [{ id: 'char-guard-a', dir: gA, sessions: ['sess-a-main', 'sess-a-qq'] }, { id: 'char-guard-b', dir: gB, sessions: ['sess-b-main'] }];
  eq(pickCharacterDirForSession('sess-a-main', entries), gA, 'pickCharacterDirForSession：A 会话 → A 目录');
  eq(pickCharacterDirForSession('sess-b-main', entries), gB, 'pickCharacterDirForSession：B 会话 → B 目录');
  eq(pickCharacterDirForSession('genzai-bili-char-guard-b', entries), gB, 'pickCharacterDirForSession：会话名 char-<id> 兜底 → B');
  eq(pickCharacterDirForSession('unknown', entries), '', '未知会话 → 空（调用方回退）');
  eq(resolveLifeDirForToolCall('sess-a-qq', { entries, currentDir: gB }), gA, 'A 睡时 A 的会话按 A 目录解析（不被当前 B 覆盖）');
  eq(resolveLifeDirForToolCall('sess-b-main', { entries, currentDir: gA }), gB, 'B 的会话按 B 目录解析（当前 A 睡也不误杀 B）');
  ok(isLifeSleeping(resolveLifeDirForToolCall('sess-a-main', { entries })) === true, 'A 会话：life=sleeping → 写/发将被拒');
  ok(isLifeSleeping(resolveLifeDirForToolCall('sess-b-main', { entries })) === false, 'B 会话：life=awake → 同类动作正常放行');
  eq(resolveLifeDirForToolCall('unknown', { entries, currentDir: gA }), gA, '解析不到会话 → 回退当前角色（A 睡→保守拒绝）');
  ok(sleepingToolDecision('qq_send_message', {}) !== '' && sleepingToolDecision('home_subsystem', { action: 'wait' }) === '', '睡眠工具决策本身不变');

  // ── 3) 门控/恢复接线静态断言 ──────────────────────────────────────────
  const ra = srcOf('src/bridge/route-assembly.js');
  for (const p of ['socialV2\\/send-(?:message|burst|poke|sticker|voice)', 'voice\\/send', 'subsystems\\/dispatch', 'bili\\/(?:share-now|dynamics\\/poll)', 'plan-alarms\\/wake']) ok(ra.includes(p), `共同路由 life gate 覆盖 ${p}`);
  ok(/__lifeGatedRoutes\.map/.test(ra) && /deps\.lifeGate/.test(ra) && /denial\.status \|\| 403/.test(ra), 'route-assembly：POST 出站路由统一先过 lifeGate，命中直接 403（不调用 handler 副作用）');
  const cb = srcOf('src/bridge/console-boot.js');
  ok(/lifeGate: async \(req, url\)/.test(cb) && /isLifeSleeping\(dir\)/.test(cb) && /lifeSleepingDenial/.test(cb), 'console-boot：lifeGate 读请求 key/角色目录的 life.json');
  const promptSrc = srcOf('src/bridge/prompt.js');
  ok(promptSrc.includes("skipped: 'sleep', deferred: true, code: 'LIFE_SLEEPING'"), 'prompt.js：睡眠时 ok:true+skipped:sleep（不投 prompt、不当作硬失败）');
  const wakeSrc = srcOf('src/bridge/wake.js');
  ok(/result\.skipped === 'sleep'/.test(wakeSrc) && /lifeWakeRetryTimers/.test(wakeSrc) && /sendWakePromptV2\(key, reason\)/.test(wakeSrc), 'wake.js：睡眠跳过 → 每会话单定时器重试（醒来后无需新消息也会恢复投递；unref）');
  const wxSrc = srcOf('src/bridge/wechat/runtime.js');
  ok(/醒来后的第一拍由下方原有到点唤醒循环/.test(wxSrc) && /if \(lifeSleep\) \{\s*result\.lifeDeferred = true;\s*\} else for \(const \[key, chat\] of Object\.entries\(state\.chats\)\)/.test(wxSrc), '微信 runtime：醒后主动恢复——睡眠期 chat.wake 保留，醒来第一拍由原到点唤醒循环按防抖/限频投递（不靠新消息、不破坏群策略）');
  ok(/if \(!lifeSleep\) try \{/.test(wxSrc) && /skipped: 'life-sleeping'/.test(wxSrc), '微信 runtime：睡眠跳过 outbox（保留待发）与到点 deliverWake');
  ok(srcOf('plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs').includes('resolveLifeDirForToolCall(exec?.agent?.session?.id'), '工具守卫按 exec.agent.session.id 解析角色目录');
  ok(/isLifeSleeping\(readCurrentCharacter\(\)\?\.dir\)|lifeCur\?\.dir && isLifeSleeping/.test(srcOf('plugins/dsh-genzai-sim-agi/lib/scheduler.js')), 'B站 scheduler 仍接 life 门控（tick/promptBili）');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`\n❌ test-life-r9 失败 ${failures} 项（通过 ${passed} 项）`);
  process.exit(1);
}
console.log(`\n✅ test-life-r9 通过（${passed} 项断言）`);
