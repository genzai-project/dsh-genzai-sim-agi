#!/usr/bin/env node
/**
 * 标签：gate（临时角色目录 + 临时 state；不碰真实 data/，不启 DSH）
 *
 * P54-R3：交接看板 `buildHandoffBoard`（主循环/QQ/B站/画画四行）。
 *
 * 钉住：
 *   · 四行固定顺序 main/qq/bili/paint；
 *   · 主循环/画画读 audit（main-handoff / paint-handoff / main-handoff-due），字数取 summaryChars；
 *   · QQ/B站 读 context-handoffs-*.jsonl，字数一律 null（页面显示 —，不臆造）；
 *   · currentTokens>0 → 「已换」，否则「已记录」；due 晚于 handoff → 「待交接」；
 *   · 新会话只给 12 字符前缀；坏 JSON/空目录不崩；generatedAt 存在。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildHandoffBoard, sessionPrefix, HANDOFF_BOARD_ROWS } from '../src/subsystems/handoff-board.js';
import { contextHandoffFile } from '../src/context-handoffs.js';

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-handoff-board-'));
const chDir = path.join(root, 'char');
const stateDir = path.join(root, 'state');
const auditFile = path.join(chDir, 'subsystems', 'audit.jsonl');
fs.mkdirSync(path.dirname(auditFile), { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const MIN = 60_000;
const now = Date.parse('2026-12-06T12:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();
const MAIN_NEW = 'genzai-main-char-abc123456789';
const PAINT_NEW = 'genzai-paint-char-g3-h9f8e7d6c';
const QQ_NEW = 'private:1234567890123';
const BILI_NEW = 'genzai-bili-char-xyz987654321';

function writeJsonl(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
}
function contextRow(category, sessionId, at) {
  return { at, category, sessionId, reason: 'auto-context' };
}

try {
  ok(HANDOFF_BOARD_ROWS.join(',') === 'main,qq,bili,paint', '看板固定四行且有顺序');
  ok(sessionPrefix('short-id') === 'short-id', '短会话 id 不加省略号');
  ok(sessionPrefix('abcdefghijklmnop') === 'abcdefghijkl…', '新会话只给 12 字符前缀');
  ok(sessionPrefix('') === '—', '空会话 id 显示 —');

  // 主循环：先 due 后 handoff（已交接）；画画：成功；B站：plugin 日志；QQ：bridge 日志。
  writeJsonl(auditFile, [
    { at: iso(now - 120 * MIN), action: 'main-handoff-due', tokens: 310000, budget: 300000 },
    { at: iso(now - 60 * MIN), action: 'main-handoff', by: 'main', fromSession: 'old-main', toSession: MAIN_NEW, tokens: 320000, summaryChars: 321 },
    { at: iso(now - 30 * MIN), action: 'paint-handoff', by: 'paint', fromSession: 'old-paint', sessionId: PAINT_NEW, summaryChars: 88 },
    { at: iso(now - 10 * MIN), action: 'command-reclaimed', by: 'auto', commandId: 'cmd-1', target: 'qq' },
  ]);
  writeJsonl(contextHandoffFile(stateDir, 'plugin'), [
    contextRow('bili', 'genzai-bili-char-old', now - 500 * MIN),
    contextRow('bili', BILI_NEW, now - 20 * MIN),
    contextRow('paint', 'genzai-paint-char-g3-old', now - 400 * MIN),
  ]);
  writeJsonl(contextHandoffFile(stateDir, 'bridge'), [
    contextRow('qq', QQ_NEW, now - 15 * MIN),
  ]);

  const contextSummary = {
    days: 7,
    categories: {
      qq: { currentTokens: 12345, sessions: 2 },
      bili: { currentTokens: 0, sessions: 1 },
      paint: { currentTokens: 9000, sessions: 1 },
    },
  };

  const board = buildHandoffBoard({ characterDir: chDir, stateDir, contextSummary, now });
  ok(Number(board.generatedAt) === now, 'generatedAt = now');
  ok(Array.isArray(board.rows) && board.rows.length === 4, `四行（${board.rows?.length}）`);
  ok(board.rows.map((row) => row.id).join(',') === 'main,qq,bili,paint', '行顺序 main/qq/bili/paint');
  ok(board.rows.every((row) => row.label && row.icon), '每行有 label/icon');

  const main = board.rows[0];
  ok(main.atMs === now - 60 * MIN && main.at === iso(now - 60 * MIN), '主循环取最近 main-handoff 时间');
  ok(main.chars === 321, '主循环字数取 summaryChars');
  ok(main.sessionPrefix === 'genzai-main-…', '主循环新会话前缀 12 字符', main.sessionPrefix);
  ok(main.status === '成功' && main.tone === 'ok', 'due 之后有 handoff → 成功（绿）');

  const qq = board.rows[1];
  ok(qq.atMs === now - 15 * MIN, 'QQ 时间取 bridge 交接日志');
  ok(qq.chars === null, 'QQ 字数 null（页面显示 —，不臆造）');
  ok(qq.status === '已换' && qq.tone === 'ok', 'QQ currentTokens>0 → 已换');
  ok(qq.sessionPrefix === 'private:1234…', 'QQ 新会话前缀', qq.sessionPrefix);

  const bili = board.rows[2];
  ok(bili.atMs === now - 20 * MIN, 'B站取最近一条（不是 500 分钟前那条）');
  ok(bili.chars === null && bili.sessionPrefix.startsWith('genzai-bili-'), 'B站字数 null + 会话前缀');
  ok(bili.status === '已记录' && bili.tone === '', 'B站 currentTokens=0 → 已记录（中性）');

  const paint = board.rows[3];
  ok(paint.atMs === now - 30 * MIN && paint.chars === 88, '画画读 paint-handoff 的字数');
  ok(paint.status === '成功' && paint.tone === 'ok', '画画成功（绿）');
  ok(paint.sessionPrefix === 'genzai-paint…', '画画新会话前缀', paint.sessionPrefix);

  // 隐私：整块 JSON 不能出现完整会话 id。
  const serialized = JSON.stringify(board);
  ok(!serialized.includes(MAIN_NEW) && !serialized.includes(QQ_NEW) && !serialized.includes(BILI_NEW),
    '看板不暴露完整会话 id');

  // due 比 handoff 新 → 待交接（黄）；只有 due 也一样。
  {
    const dueDir = path.join(root, 'char-due');
    const dueAudit = path.join(dueDir, 'subsystems', 'audit.jsonl');
    writeJsonl(dueAudit, [
      { at: iso(now - 90 * MIN), action: 'main-handoff', toSession: MAIN_NEW, summaryChars: 100 },
      { at: iso(now - 20 * MIN), action: 'main-handoff-due', tokens: 310000 },
    ]);
    const dueBoard = buildHandoffBoard({ characterDir: dueDir, stateDir: '', contextSummary: null, now });
    ok(dueBoard.rows[0].status === '待交接' && dueBoard.rows[0].tone === 'warn', 'due 更新 → 待交接（黄）');
    ok(dueBoard.rows[0].chars === null, '待交接行不带头一次的字数（避免误导）');
    ok(dueBoard.rows[0].atMs === now - 20 * MIN, '待交接时间取 due 时间');
    ok(dueBoard.rows[1].status === '' && dueBoard.rows[1].chars === null, '没有 QQ 记录 → 空状态');
    ok(dueBoard.rows[1].sessionPrefix === '—', '没有记录时新会话前缀是 —');
  }

  // 坏行 / 空目录：不崩、四行空状态。
  {
    const brokenDir = path.join(root, 'char-broken');
    const brokenAudit = path.join(brokenDir, 'subsystems', 'audit.jsonl');
    fs.mkdirSync(path.dirname(brokenAudit), { recursive: true });
    fs.writeFileSync(brokenAudit, 'not json\n{"action":"main-handoff-due"}\n{"action":"paint-handoff","at":"bad"}\n', 'utf8');
    const brokenBoard = buildHandoffBoard({ characterDir: brokenDir, stateDir: path.join(root, 'nope'), now });
    ok(brokenBoard.rows.length === 4, '坏 audit 仍返回四行');
    ok(brokenBoard.rows.every((row) => row.at === '' && row.atMs === 0), '坏/缺失时间按空处理');
    const empty = buildHandoffBoard({});
    ok(empty.rows.length === 4 && empty.rows.every((row) => row.status === ''), '完全空入参返回四行空状态');
    ok(Number(empty.generatedAt) > 0, '空入参也有 generatedAt');
  }

  // summaryChars 缺失 → 0（不是 null）；会话 id 很短时不加省略号。
  {
    const shortDir = path.join(root, 'char-short');
    writeJsonl(path.join(shortDir, 'subsystems', 'audit.jsonl'), [
      { at: iso(now - 5 * MIN), action: 'paint-handoff', sessionId: 'p1', summaryChars: 5 },
    ]);
    const shortBoard = buildHandoffBoard({ characterDir: shortDir, stateDir: '', now });
    ok(shortBoard.rows[3].chars === 5, '画画字数 5');
    ok(shortBoard.rows[3].sessionPrefix === 'p1', '短会话 id 原样显示');
    const noChars = buildHandoffBoard({
      characterDir: (() => {
        const dir = path.join(root, 'char-nochars');
        writeJsonl(path.join(dir, 'subsystems', 'audit.jsonl'), [{ at: iso(now - 9 * MIN), action: 'main-handoff', toSession: MAIN_NEW }]);
        return dir;
      })(),
      stateDir: '', now,
    });
    ok(noChars.rows[0].chars === 0, '主循环缺 summaryChars → 0');
  }
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}

if (process.exitCode) {
  console.error(`\n❌ test-handoff-board 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-handoff-board 通过（${checks} 项检查）`);
