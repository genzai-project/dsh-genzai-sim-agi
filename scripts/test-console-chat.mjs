#!/usr/bin/env node
/** P46-R2：控制台记录纯规则 + 存储（归一/打码/截断/去重/尾读/轮转/thinkingMs）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSOLE_MAX_TEXT, CONSOLE_MAX_THINKING, CONSOLE_KEY, CONSOLE_KIND,
  maskConsoleText, truncateConsoleText, normalizeConsoleRecord, normalizeThinkingMs,
  consoleDedupeKey, consoleThinkingMs, readConsoleLimit,
} from '../src/console-chat.js';
import {
  appendConsoleRecord, readConsoleRecords, readConsoleLog, countConsoleRecords,
  rotateConsoleLog, consoleLogPath, consoleLogStats,
} from '../plugins/dsh-genzai-sim-agi/lib/console-chat-store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-console-'));

try {
  assert.equal(CONSOLE_KEY, 'console');
  assert.equal(CONSOLE_KIND, 'console');

  // 打码：密钥 / 路径 / private / group / ownerQQ / 群号。
  const masked = maskConsoleText(
    'token sk-abcdefghijklmnopqrstuvwxyz012345 和 <本机路径> 和 private:123456 和 group:987654321 和 100200300 和 群号 555666777',
    { ownerQQ: '100200300', groupIds: ['987654321'] },
  );
  assert.doesNotMatch(masked, /sk-abcdefghijklmnop/);
  assert.doesNotMatch(masked, /<本机路径>/);
  assert.doesNotMatch(masked, /private:123456|group:987654321/);
  assert.doesNotMatch(masked, /100200300|555666777/);
  assert.match(masked, /\[已打码\]/);
  assert.equal(maskConsoleText('今天天气不错', { ownerQQ: '100200300' }), '今天天气不错');

  // 截断：标记计入上限；按码点，不劈 emoji。
  const longText = truncateConsoleText('字'.repeat(CONSOLE_MAX_TEXT + 10), CONSOLE_MAX_TEXT);
  assert.ok(longText.length <= CONSOLE_MAX_TEXT, `正文截断 ${longText.length}`);
  assert.match(longText, /已截断/);
  const longThinking = truncateConsoleText('想'.repeat(CONSOLE_MAX_THINKING + 10), CONSOLE_MAX_THINKING, '\n…（已截断）');
  assert.ok(longThinking.length <= CONSOLE_MAX_THINKING, `思考截断 ${longThinking.length}`);
  assert.match(longThinking, /已截断/);
  const emoji = truncateConsoleText('a😀b😀c', 4);
  assert.ok(Array.from(emoji).length <= 4);

  // 归一：角色/空正文/时间/thinkingMs。
  assert.equal(normalizeConsoleRecord({ role: 'system', text: 'x' }), null);
  assert.equal(normalizeConsoleRecord({ role: 'owner', text: '   ' }), null);
  const rec = normalizeConsoleRecord({
    role: 'assistant', text: '  你好  ', thinking: '想一下', thinkingMs: 1234.6,
    callId: 'call_1', asThought: true, at: new Date('2026-12-02T11:00:00.000Z').toISOString(),
  }, { ownerQQ: '100200300' });
  assert.equal(rec.v, 1);
  assert.equal(rec.role, 'assistant');
  assert.equal(rec.text, '你好');
  assert.equal(rec.thinking, '想一下');
  assert.equal(rec.thinkingMs, 1235);
  assert.equal(rec.asThought, true);
  assert.equal(rec.callId, 'call_1');
  assert.ok(rec.id.startsWith('cc-'));
  assert.equal(rec.at, '2026-12-02T11:00:00.000Z');
  assert.equal(normalizeThinkingMs(-5), 0);
  assert.equal(normalizeThinkingMs(999999999), 3600000);
  assert.equal(consoleDedupeKey(rec), 'call:call_1');
  assert.equal(consoleDedupeKey({ id: 'cc-x' }), 'id:cc-x');
  assert.equal(readConsoleLimit(undefined), 80);
  assert.equal(readConsoleLimit(1), 10);
  assert.equal(readConsoleLimit(999), 200);

  // thinkingMs：reasoning-chunks.time0 → 同 index block-end.time。
  const stream = [
    { type: 'chunk', time: 1000, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
    { type: 'reasoning-chunks', time0: 1100, index: 0, dt: [10, 20], texts: ['a'] },
    { type: 'chunk', time: 1746, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'a' } } },
  ];
  assert.equal(consoleThinkingMs({ stream }), 646);
  assert.equal(consoleThinkingMs({}), 0);
  assert.equal(consoleThinkingMs({ stream: [{ type: 'reasoning-chunks', time0: 2000 }] }), 0);

  // 存储：追加 + 尾读 + 总数/hasMore。
  const ownerA = appendConsoleRecord(root, { role: 'owner', text: '主人在吗', at: '2026-12-02T11:00:00.000Z' });
  assert.equal(ownerA.ok, true, JSON.stringify(ownerA));
  assert.equal(ownerA.duplicate, false);
  assert.equal(consoleLogPath(root), path.join(root, 'memory-v2', 'console-log.jsonl'));
  assert.equal(countConsoleRecords(root), 1);
  const assistantA = appendConsoleRecord(root, {
    role: 'assistant', text: '在。', thinking: '他来了', thinkingMs: 646,
    callId: 'call_abc', at: '2026-12-02T11:00:01.000Z',
  }, { ownerQQ: '100200300' });
  assert.equal(assistantA.ok, true);
  assert.equal(consoleLogStats(root).lines, 2);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(consoleLogPath(root)).mode & 0o777, 0o600, '记录文件应为 0600');
  }

  // 去重：同 callId 不再写；同 id 也去重。
  const dup = appendConsoleRecord(root, { role: 'assistant', text: '重复', callId: 'call_abc' });
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(countConsoleRecords(root), 2);
  const dupId = appendConsoleRecord(root, { id: 'cc-fixed', role: 'owner', text: '同一个 id' });
  assert.equal(dupId.ok, true);
  const dupId2 = appendConsoleRecord(root, { id: 'cc-fixed', role: 'owner', text: '同一个 id' });
  assert.equal(dupId2.duplicate, true);
  assert.equal(countConsoleRecords(root), 3);

  const tail = readConsoleRecords(root, { limit: 1 });
  assert.equal(tail.length, 1);
  assert.equal(tail[0].text, '同一个 id');
  const page = readConsoleLog(root, { limit: 2 });
  assert.equal(page.messages.length, 2);
  assert.equal(page.total, 3);
  assert.equal(page.hasMore, true);

  // 轮转：自定义阈值；旧文件进 .1，新文件继续写。
  const rotated = rotateConsoleLog(root, { maxBytes: 1, maxLines: 99999 });
  assert.equal(rotated.rotated, true, JSON.stringify(rotated));
  assert.ok(fs.existsSync(`${consoleLogPath(root)}.1`));
  assert.equal(countConsoleRecords(root), 0);
  const afterRotate = appendConsoleRecord(root, { role: 'owner', text: '轮转后' });
  assert.equal(afterRotate.ok, true);
  assert.equal(countConsoleRecords(root), 1);
  const tailRead = readConsoleRecords(root, { limit: 10 });
  assert.equal(tailRead.at(-1).text, '轮转后', '轮转后尾读只读当前文件');
  // 行数阈值同样触发。
  fs.writeFileSync(consoleLogPath(root), '{}\n'.repeat(5));
  const rotated2 = rotateConsoleLog(root, { maxBytes: 999999, maxLines: 4 });
  assert.equal(rotated2.rotated, true);

  // 空/坏行不炸；超长正文会截断后落盘。
  fs.writeFileSync(consoleLogPath(root), 'not-json\n{"v":1,"role":"owner","text":"ok"}\n');
  const parsed = readConsoleRecords(root, { limit: 10 });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].text, 'ok');
  const tooLong = appendConsoleRecord(root, { role: 'owner', text: '字'.repeat(CONSOLE_MAX_TEXT + 50) });
  assert.equal(tooLong.ok, true);
  assert.ok(tooLong.record.text.length <= CONSOLE_MAX_TEXT);

  // 写盘前打码：读回来的已经是 [已打码]，不是原文。
  const maskedRoot = path.join(root, 'masked');
  const maskedWrite = appendConsoleRecord(maskedRoot, {
    role: 'assistant', text: '看 <本机路径>', thinking: '令牌 sk-abcdefghijklmnopqrstuvwxyz012345',
    callId: 'call_mask', thinkingMs: 1000,
  }, { ownerQQ: '100200300' });
  assert.equal(maskedWrite.ok, true);
  const maskedRead = readConsoleRecords(maskedRoot, { limit: 10 })[0];
  assert.doesNotMatch(maskedRead.text, /<本机路径>/);
  assert.doesNotMatch(maskedRead.thinking, /sk-abcdefghijklmnop/);
  assert.match(maskedRead.text, /\[已打码\]/);

  console.log('✓ test-console-chat：打码/截断/归一/去重/尾读/0600/轮转/thinkingMs');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
process.exit(0);
