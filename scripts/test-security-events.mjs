// 安全事件的唯一写入器（P15-R2）：插件与桥接写同一种 JSONL。
//
// 断言的是「格式不能漂移」和「不能把隐私/结构写进事件」：
//   字段固定 {at, action, note, meta}；note ≤200；meta ≤8 键、只留基础类型；坏行跳过；超 512KB 滚动。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendSecurityEvent, readSecurityEvents, securityEventsPath,
  sanitizeEventNote, sanitizeEventMeta, EVENTS_MAX_BYTES, SECURITY_EVENTS_FILE,
} from '../src/security-events.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-security-events-'));
const dir = path.join(tmp, 'state');

// ── 路径与文件名 ─────────────────────────────────────────────────────────
ok(SECURITY_EVENTS_FILE === 'security-events.jsonl', '文件名固定');
ok(securityEventsPath(dir) === path.join(dir, 'security-events.jsonl'), '路径 = stateDir/文件名');
ok(securityEventsPath('') === SECURITY_EVENTS_FILE, '空 stateDir 也拼得出来（不会崩）');

// ── 基础写入/读取 ────────────────────────────────────────────────────────
ok(readSecurityEvents(dir, 5).length === 0, '没有文件时返回空数组');
ok(appendSecurityEvent('', { action: 'x' }) === false, '空目录不写并返回 false');

const t1 = Date.UTC(2026, 10, 21, 12, 0, 0);
ok(appendSecurityEvent(dir, { action: 'dev-mode-on', note: '调手机端', meta: { source: 'gui' }, at: t1 }) === true, '写入成功');
ok(fs.existsSync(securityEventsPath(dir)), '文件已创建');
const first = readSecurityEvents(dir, 10);
ok(first.length === 1, '能读回一条');
ok(first[0].at === '2026-11-21T12:00:00.000Z', 'at 是 ISO 字符串');
ok(first[0].action === 'dev-mode-on' && first[0].note === '调手机端', '字段原样保留');
ok(first[0].meta.source === 'gui', 'meta 保留');

// 新事件在后；limit 生效
for (let i = 0; i < 5; i += 1) appendSecurityEvent(dir, { action: `e${i}`, note: `第 ${i} 条` });
const tail = readSecurityEvents(dir, 3);
ok(tail.length === 3, 'limit 生效');
ok(tail[2].action === 'e4', '最新的在最后');
ok(readSecurityEvents(dir, 200).length === 6, 'limit 上限内能读全');

// ── 清洗规则 ─────────────────────────────────────────────────────────────
ok(sanitizeEventNote('  a\n b  ') === 'a b', 'note 压成单行并 trim');
ok(sanitizeEventNote('x'.repeat(500)).length === 200, 'note 截断到 200');
ok(sanitizeEventNote(null) === '', 'note null → 空串');

const meta = sanitizeEventMeta({
  ok: 1, flag: true, obj: { a: 1 }, bad: 'y'.repeat(400),
  '非法 键!': 'v', a: 'b', c: 'd', e: 'f', g: 'h', i: 'j',
});
ok(Object.keys(meta).length <= 8, 'meta 最多 8 个键');
ok(meta.ok === 1 && meta.flag === true, '数字/布尔原样保留');
ok(meta.obj === '[object Object]', '对象转字符串（不写结构）');
ok(String(meta.bad).length <= 120, '长值截断');
ok(!('非法 键!' in meta), '非法键名丢弃');
ok(Object.values(meta).every((v) => ['string', 'number', 'boolean'].includes(typeof v)), 'meta 只有基础类型');
ok(Object.keys(sanitizeEventMeta(null)).length === 0, 'null meta → 空对象');
ok(Object.keys(sanitizeEventMeta([1, 2])).length === 0, '数组 meta → 空对象');

// ── 坏行跳过 ─────────────────────────────────────────────────────────────
fs.appendFileSync(securityEventsPath(dir), '{坏行}\n', 'utf8');
const afterBad = readSecurityEvents(dir, 10);
ok(afterBad.length === 6, '坏行被跳过，不影响其它行');
ok(afterBad[afterBad.length - 1].action === 'e4', '最后一条有效事件仍是 e4');

// ── 滚动：超过 512KB 就改名成 .1，重新开一份 ────────────────────────────
const bigDir = path.join(tmp, 'big');
fs.mkdirSync(bigDir, { recursive: true });
const bigFile = securityEventsPath(bigDir);
fs.writeFileSync(bigFile, `${'{"at":"2026-11-21T00:00:00.000Z","action":"fill","note":"","meta":{}}\n'.repeat(8000)}`, 'utf8');
const beforeSize = fs.statSync(bigFile).size;
ok(beforeSize > EVENTS_MAX_BYTES, `准备的大文件要超过上限（${beforeSize}）`);
appendSecurityEvent(bigDir, { action: 'after-rotate', note: '新一条' });
ok(fs.existsSync(`${bigFile}.1`), '旧文件被改名为 .1');
ok(fs.statSync(bigFile).size < EVENTS_MAX_BYTES, '新文件重新从小的开始');
const rotated = readSecurityEvents(bigDir, 5);
ok(rotated[rotated.length - 1].action === 'after-rotate', '滚动后还能读到最后一条');

// ── 两个"进程"写同一个文件：都能读到，顺序是追加 ────────────────────────
const shared = path.join(tmp, 'shared');
appendSecurityEvent(shared, { action: 'from-plugin', note: '插件' });
appendSecurityEvent(shared, { action: 'from-bridge', note: '桥接' });
const both = readSecurityEvents(shared, 10);
ok(both.length === 2 && both[0].action === 'from-plugin' && both[1].action === 'from-bridge', '同一种格式、追加写');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`✅ test-security-events：${passed} 项断言通过`);
