#!/usr/bin/env node
// @domain prompt
// @fast
/**
 * test-prompt-daily.mjs —— P74-S7 R20 按角色 × 面 × 本地自然日注入账本。
 * 临时目录；不碰 data/、不联网、不启动真实 DSH。
 * 钉住：每面每天首次完整/同日再启动精简/跨午夜重算/同会话跨日也重算/重启后读盘不重复/
 * 本地时区日界/损坏账本保守重投/关闭开关回退/备份/不含令牌正文/主循环首次完整与第二次更短且硬边界仍在。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as daily from '../src/prompt-daily.js';
import { buildMainBootstrapPrompt, buildMainTickPrompt, buildMainResumePrompt } from '../plugins/dsh-genzai-sim-agi/lib/subsystems/main-runtime.js';

let passed = 0; let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}
const eq = (a, b, label) => ok(a === b, label, `（实际 ${JSON.stringify(a)} / 期望 ${JSON.stringify(b)}）`);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p74-prompt-daily-'));
const charDir = path.join(tmp, 'char-a');
fs.mkdirSync(path.join(charDir, 'subsystems'), { recursive: true });
const t0 = Date.parse('2026-12-19T09:00:00+08:00');
const t2 = Date.parse('2026-12-19T10:00:00+08:00');
const nextDay = Date.parse('2026-12-20T00:01:00+08:00');
const cfg = { promptDaily: { enabled: true }, timezone: 'Asia/Shanghai' };

try {
  eq(daily.DAILY_PROMPT_SURFACES.join(','), 'main,qq,wechat,bili,paint,game', '六个常驻面登记（工作不参与按日手册；P80-S6 加游戏）');
  ok(daily.dailyPromptEnabled({}) === true && daily.dailyPromptEnabled(cfg) === true, '按日注入默认开');
  ok(daily.dailyPromptEnabled({ promptDaily: { enabled: false } }) === false, 'promptDaily.enabled=false 可单独回退');
  eq(daily.localDayKey(Date.parse('2026-12-19T15:59:59Z'), 'Asia/Shanghai'), '2026-12-19', '角色时区 23:59 仍算当天');
  eq(daily.localDayKey(Date.parse('2026-12-19T16:00:01Z'), 'Asia/Shanghai'), '2026-12-20', '角色时区过午夜到次日');
  eq(daily.localDayKey(Date.parse('2026-12-19T23:30:00Z'), 'America/New_York'), '2026-12-19', '按角色时区（非服务器时区）算本地日');

  const g0 = daily.dailyManualDue({ characterDir: charDir, surface: 'main', now: t0, config: cfg });
  ok(g0.enabled && g0.due && g0.day === '2026-12-19' && g0.reason === 'first-today', '无账本：当天首次 → 应投完整手册');
  const m0 = daily.markDailyManual({ characterDir: charDir, surface: 'main', sessionId: 'sess-1', hash: daily.buildDailyManualHash('manual text'), now: t0, config: cfg });
  ok(m0.ok && m0.entry.day === '2026-12-19' && m0.entry.hash.length === 64 && m0.entry.sessionId === 'sess-1', '记账：日期/哈希/会话/时间（元数据）');
  ok(!daily.dailyManualDue({ characterDir: charDir, surface: 'main', now: t2, config: cfg }).due, '同日第二次（续接）→ 不再投完整手册');
  // 模拟重启：重新读盘（无内存状态）
  ok(daily.readDailyLedger(charDir).ledger.days.main.day === '2026-12-19', '重启后从持久账本读回当天已投');
  ok(daily.dailyManualDue({ characterDir: charDir, surface: 'qq', now: t2, config: cfg }).due, '同日另一个面（QQ）仍是该面第一次 → 投完整手册');
  ok(daily.dailyManualDue({ characterDir: charDir, surface: 'main', now: nextDay, config: cfg }).due, '跨午夜同一常驻会话 → 次日重新投完整手册');
  ok(!daily.dailyManualDue({ characterDir: charDir, surface: 'main', now: nextDay, config: { ...cfg, promptDaily: { enabled: false } } }).enabled, '关闭开关 → 不走按日账本');
  ok(daily.dailyManualDue({ characterDir: path.join(tmp, 'char-b'), surface: 'main', now: t2, config: cfg }).due, '另一角色独立账本，不继承本角色当天已投');

  const ledgerFile = daily.dailyLedgerPath(charDir);
  const rawLedger = fs.readFileSync(ledgerFile, 'utf8');
  ok(!rawLedger.includes('SECRET_TOKEN') && !rawLedger.includes(tmp), '账本不写令牌/绝对路径；只含元数据');
  const before = fs.readFileSync(ledgerFile, 'utf8');
  daily.markDailyManual({ characterDir: charDir, surface: 'bili', sessionId: 'bili-1', hash: daily.buildDailyManualHash('b'), now: t2, config: cfg });
  const backups = fs.readdirSync(path.join(charDir, 'backups', 'prompt-daily'));
  ok(backups.length >= 1 && fs.readFileSync(path.join(charDir, 'backups', 'prompt-daily', backups[0]), 'utf8') === before, '写前备份旧账本原样保留');
  const merged = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
  ok(merged.days.main.day === '2026-12-19' && merged.days.bili.day === '2026-12-19', '锁内重读合并：不丢其它面');

  // 损坏账本：保守按“该投手册”处理，不崩、不漏。
  const badDir = path.join(tmp, 'char-bad');
  fs.mkdirSync(path.join(badDir, 'subsystems'), { recursive: true });
  fs.writeFileSync(daily.dailyLedgerPath(badDir), '{broken', 'utf8');
  const badGate = daily.dailyManualDue({ characterDir: badDir, surface: 'main', now: t0, config: cfg });
  ok(badGate.due && badGate.reason === 'ledger-unreadable', '账本损坏 → 保守重投完整手册（不崩溃/不漏投）');
  const badMark = daily.markDailyManual({ characterDir: badDir, surface: 'main', sessionId: 's', hash: 'h', now: t0, config: cfg });
  ok(badMark.ok === true && daily.dailyManualDue({ characterDir: badDir, surface: 'main', now: t2, config: cfg }).due === false, '损坏账本被原子写修复，下一次不重复');

  // 主循环提示词：当天第一次完整手册；同日第二次更短、仍带身份/硬边界；次日同会话再次完整。
  const mainDir = path.join(tmp, 'char-main');
  fs.mkdirSync(path.join(mainDir, 'subsystems'), { recursive: true });
  const base = { characterName: '甲', owner: '主人', characterId: 'char-main', characterDir: mainDir, token: 'SECRET_TOKEN_123', config: cfg, sessionId: 'main-s1' };
  const full1 = buildMainBootstrapPrompt({ ...base, now: t0, daily: true });
  const concise1 = buildMainBootstrapPrompt({ ...base, now: t2, daily: true });
  ok(full1.includes('【主循环框架】') === false && full1.includes('【必读清单】') && full1.includes('【主循环边界】'), '首次完整手册：含必读清单与主循环边界');
  ok(concise1.length < full1.length - 300, `同日第二次明显更短（${full1.length} → ${concise1.length} 字）`);
  ok(concise1.includes('【我是谁】') && concise1.includes('【主循环边界】') && concise1.includes('【精简开场】'), '精简开场仍有身份、硬边界与按需读指针');
  ok(concise1.includes('【会话令牌】') && concise1.includes('【现在】'), '精简开场仍带本轮令牌与当前时间');
  ok(!concise1.includes('【必读清单】'), '精简开场不重灌长清单');
  ok(full1 !== concise1 && !full1.includes('SECRET_TOKEN_123') === false, '完整手册仍含本轮令牌（仅提示词正文，不落账本）');
  const tick1 = buildMainTickPrompt({ ...base, reason: 'manual', detail: '测试醒来', now: nextDay, daily: true });
  ok(tick1.length > concise1.length && tick1.includes('【必读清单】') && tick1.includes('【本次醒来】') === false, '次日同一会话第一次唤醒（tick 路径）重新投完整手册');
  ok(tick1.includes('自动醒来') === false && tick1.includes('【状态】'), '次日完整手册附带本次醒来状态');
  const resumeAfter = buildMainResumePrompt({ ...base, detail: '同日续接', now: nextDay + 3600_000, daily: true });
  ok(resumeAfter.length < tick1.length && resumeAfter.includes('【主循环边界】'), '同日之后的 resume 只给精简续接且硬边界仍在');

  // 其它面不因 main 已投而受影响；同一面连续不重复。
  ok(daily.dailyManualDue({ characterDir: mainDir, surface: 'wechat', now: t2, config: cfg }).due === true, 'main 已投不影响微信面当天首次');
  daily.markDailyManual({ characterDir: mainDir, surface: 'wechat', sessionId: 'wx1', hash: 'hh', now: t2, config: cfg });
  daily.markDailyManual({ characterDir: mainDir, surface: 'wechat', sessionId: 'wx2', hash: 'hh2', now: t2 + 1000, config: cfg });
  const wxEntry = daily.readDailyLedger(mainDir).ledger.days.wechat;
  ok(wxEntry.sessionId === 'wx2' && daily.dailyManualDue({ characterDir: mainDir, surface: 'wechat', now: t2 + 2000, config: cfg }).due === false, '同面同日重复记账只保留一条，后续仍精简');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}
console.log(`\n${failures ? '❌' : '✅'} test-prompt-daily: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
