#!/usr/bin/env node
// @domain prompt
/**
 * test-prompt-daily-lock.mjs —— P75-R6 / D5-BP74-04：prompt-daily 锁口径与并发记账契约。
 * 临时目录 + 真实子进程并发；不碰 data/、不联网。
 * 钉住：锁忙 → markDailyManual {ok:false, code:'DAILY_LEDGER_BUSY'}、不写账本/不备份；
 *       只读 dailyManualDue 不持锁（锁被占时仍保守 due=true，不等待不抛错）；
 *       锁释放后下轮重试成功；多进程并发写不同/相同面：不丢面、同面合并保留一条、不留锁/临时文件。
 *       常驻面清单以 src/prompt-daily.js 的 DAILY_PROMPT_SURFACES 为准（P80-S6 起六个：main/qq/wechat/bili/paint/game；
 *       工作仍一任务一会话，不记每日手册）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as daily from '../src/prompt-daily.js';

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r6-prompt-daily-lock-'));
const t0 = Date.parse('2026-12-19T09:00:00+08:00');
const cfg = { promptDaily: { enabled: true }, timezone: 'Asia/Shanghai' };
const backupDirOf = (dir) => path.join(dir, 'backups', 'prompt-daily');

try {
  // 0) 注释与实现对齐（不再宣称写锁 fail-open）
  const src = fs.readFileSync('src/prompt-daily.js', 'utf8');
  ok(!src.includes('拿不到锁则 fail-open'), '锁注释不再写 fail-open');
  ok(src.includes('只读判断，不持写锁') && src.includes('本函数只调 readDailyLedger'), 'dailyManualDue 注释写明只读、不持锁、无锁忙分支');
  ok(src.includes("code:'DAILY_LEDGER_BUSY'") || src.includes("code: 'DAILY_LEDGER_BUSY'"), '注释/实现写明锁忙返回 DAILY_LEDGER_BUSY');

  // 1) 锁被另一进程占用：markDailyManual 等待有上限 → ok:false / DAILY_LEDGER_BUSY，账本与备份不变
  const dirA = path.join(tmp, 'char-lock-busy');
  fs.mkdirSync(path.join(dirA, 'subsystems'), { recursive: true });
  const fileA = daily.dailyLedgerPath(dirA);
  const lockA = `${fileA}.lock`;
  const seeded = daily.markDailyManual({ characterDir: dirA, surface: 'main', sessionId: 's-main', hash: daily.buildDailyManualHash('main-body'), now: t0, config: cfg });
  ok(seeded.ok === true && seeded.entry.day === '2026-12-19', '基线：先记 main 面成功');
  fs.writeFileSync(lockA, 'other-process-holds-lock', 'utf8');
  const beforeBytes = fs.readFileSync(fileA, 'utf8');
  const backupsBefore = fs.existsSync(backupDirOf(dirA)) ? fs.readdirSync(backupDirOf(dirA)).length : 0;
  const started = Date.now();
  const busy = daily.markDailyManual({ characterDir: dirA, surface: 'qq', sessionId: 's-qq', hash: daily.buildDailyManualHash('qq-body'), now: t0, config: cfg });
  const elapsed = Date.now() - started;
  ok(busy.ok === false && busy.code === 'DAILY_LEDGER_BUSY', '锁忙：markDailyManual 返回 ok:false / DAILY_LEDGER_BUSY', JSON.stringify(busy));
  ok(busy.day === '2026-12-19' && busy.surface === 'qq', '锁忙返回仍带 day/surface 便于调用方判断');
  ok(elapsed >= 1400 && elapsed < 5000, `锁忙最多等约 1.5s 后返回（实际 ${elapsed}ms）`);
  ok(fs.readFileSync(fileA, 'utf8') === beforeBytes, '锁忙不写账本（字节不变）');
  ok(daily.readDailyLedger(dirA).ledger.days.qq === undefined, '锁忙不记 qq 面');
  const backupsAfter = fs.existsSync(backupDirOf(dirA)) ? fs.readdirSync(backupDirOf(dirA)).length : 0;
  ok(backupsAfter === backupsBefore, '锁忙不做写前备份（无副作用）');
  ok(fs.existsSync(lockA) && fs.readFileSync(lockA, 'utf8') === 'other-process-holds-lock', '锁忙不误删对方的锁');

  // 2) 只读 dailyManualDue：不拿锁、不等待、不抛错；锁还被占着仍保守返回 due=true（下轮会重试整本手册）
  const dueStarted = Date.now();
  const dueDuringLock = daily.dailyManualDue({ characterDir: dirA, surface: 'qq', now: t0, config: cfg });
  const dueElapsed = Date.now() - dueStarted;
  ok(dueDuringLock.enabled === true && dueDuringLock.due === true && dueDuringLock.reason === 'first-today', '锁被占时只读判 due 仍保守返回该投');
  ok(dueElapsed < 500, `dailyManualDue 不等待写锁（实际 ${dueElapsed}ms）`);
  ok(fs.readFileSync(fileA, 'utf8') === beforeBytes, 'dailyManualDue 不写账本');

  // 3) 锁释放后：下轮重试（markDailyManual）成功；之后 due=false，不会反复投
  fs.unlinkSync(lockA);
  const retry = daily.markDailyManual({ characterDir: dirA, surface: 'qq', sessionId: 's-qq-2', hash: daily.buildDailyManualHash('qq-body-2'), now: t0 + 1000, config: cfg });
  ok(retry.ok === true && retry.entry.sessionId === 's-qq-2', '锁释放后重试记账成功');
  const afterRetry = daily.dailyManualDue({ characterDir: dirA, surface: 'qq', now: t0 + 2000, config: cfg });
  ok(afterRetry.due === false && afterRetry.reason === 'already-today', '重试记账后同日不再 due');
  ok(!fs.existsSync(lockA), '正常写入后释放自己的锁');
  const rawA = JSON.parse(fs.readFileSync(fileA, 'utf8'));
  ok(rawA.days.main.day === '2026-12-19' && rawA.days.qq.day === '2026-12-19', '锁内重读合并不丢先前已记的 main 面');

  // 4) 多进程并发：9 个真实 Node 进程同时 markDailyManual（含 4 个同写 wechat 面 + 另 5 个不同面 main/qq/bili/paint/game）
  const dirB = path.join(tmp, 'char-concurrent');
  fs.mkdirSync(path.join(dirB, 'subsystems'), { recursive: true });
  const fileB = daily.dailyLedgerPath(dirB);
  const moduleUrl = new URL('../src/prompt-daily.js', import.meta.url).href;
  const childCode = [
    `import * as daily from ${JSON.stringify(moduleUrl)};`,
    'const [charDir, surface, idx, nowRaw] = process.argv.slice(1);',
    'const res = daily.markDailyManual({ characterDir: charDir, surface, sessionId: `s-${surface}-${idx}`, hash: daily.buildDailyManualHash(`${surface}-${idx}`), now: Number(nowRaw), config: { timezone: "Asia/Shanghai" } });',
    'process.stdout.write(JSON.stringify(res));',
  ].join('\n');
  const runChild = (surface, idx) => new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, dirB, surface, String(idx), String(t0)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ surface, idx, exit: -1, out, err: `${err}${error?.message ?? error}` }));
    child.on('close', (code) => resolve({ surface, idx, exit: code ?? -1, out, err }));
  });
  const jobs = [['wechat', 1], ['wechat', 2], ['wechat', 3], ['main', 4], ['qq', 5], ['bili', 6], ['paint', 7], ['wechat', 8], ['game', 9]];
  const results = await Promise.all(jobs.map(([surface, idx]) => runChild(surface, idx)));
  let allExited = true;
  let allOk = true;
  const ids = [];
  for (const r of results) {
    if (r.exit !== 0) allExited = false;
    let parsed = null;
    try { parsed = JSON.parse(r.out); } catch {}
    if (!parsed?.ok) { allOk = false; console.error(`  子进程 ${r.surface}#${r.idx} 失败: exit=${r.exit} err=${r.err.slice(0, 300)} out=${r.out.slice(0, 300)}`); }
    else ids.push(`${r.surface}:${parsed.entry?.sessionId}:${parsed.entry?.day}`);
  }
  ok(allExited, '9 个并发写入子进程全部正常退出');
  ok(allOk, `9 个并发写入都成功（没有因竞争丢写/报忙）`, JSON.stringify(results.map((r) => r.exit)));
  const ledgerB = daily.readDailyLedger(dirB);
  ok(ledgerB.ok === true, '并发写后的账本仍是合法 JSON');
  for (const surface of daily.DAILY_PROMPT_SURFACES) {
    const entry = ledgerB.ledger.days[surface];
    ok(Boolean(entry && entry.day === '2026-12-19' && entry.sessionId && entry.hash.length === 64), `并发写不丢 ${surface} 面（按面合并保留一条有效记录）`);
  }
  ok(/^s-wechat-[1238]$/.test(ledgerB.ledger.days.wechat.sessionId), '同面并发（wechat ×4）最终只保留其中一条完整记录，不混写', ledgerB.ledger.days.wechat.sessionId);
  const backupB = fs.existsSync(backupDirOf(dirB)) ? fs.readdirSync(backupDirOf(dirB)) : [];
  ok(backupB.length === jobs.length - 1, `并发串行化：首个写者无需备份，其余 ${jobs.length - 1} 个各备份一次（实际 ${backupB.length}）`);
  ok(!fs.existsSync(`${fileB}.lock`), '并发全部结束后不留锁文件');
  const leftovers = fs.readdirSync(path.dirname(fileB)).filter((name) => name.endsWith('.tmp'));
  ok(leftovers.length === 0, '并发写入不留临时文件');
  const rawB = JSON.parse(fs.readFileSync(fileB, 'utf8'));
  ok(Object.keys(rawB.days).sort().join(',') === [...daily.DAILY_PROMPT_SURFACES].sort().join(','), '账本只含六个常驻面的最新记录（工作按任务会话，不记每日手册）');
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\n${failures ? '❌' : '✅'} test-prompt-daily-lock: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
