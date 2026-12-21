#!/usr/bin/env node
/**
 * P46-R4：控制台收件箱（console-inbox）夹具。
 *
 * 钉住：`<角色>/subsystems/console-inbox.json`、0600、原子写、上限 20、TTL 24h、
 * 追加/查看/取走/标记/清理、坏 JSON 当空箱、锁过期可接管、连续追加不丢不乱。
 * 不启动 DSH/桥接，不读真实角色数据。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONSOLE_INBOX_MAX, CONSOLE_INBOX_TTL_MS, normalizeConsoleInbox, consoleInboxPath,
  readConsoleInbox, appendConsoleMessage, peekConsoleMessages, takeConsoleMessages,
  markConsoleConsumed, cleanConsoleInbox,
} from '../src/subsystems/console-inbox.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-console-inbox-'));
const otherRoot = path.join(root, 'empty-character');
fs.mkdirSync(otherRoot, { recursive: true });

const inboxFile = () => consoleInboxPath(root);
const readRaw = () => JSON.parse(fs.readFileSync(inboxFile(), 'utf8'));
const ids = (list) => list.map((item) => item.id);

try {
  // 0) 路径 / 无角色 / 空正文。
  assert.equal(consoleInboxPath(root), path.join(root, 'subsystems', 'console-inbox.json'));
  {
    const noChar = appendConsoleMessage('', { text: 'hi' });
    assert.equal(noChar.ok, false);
    assert.equal(noChar.code, 'CONSOLE_INBOX_NO_CHARACTER');
    assert.equal(noChar.status, 400);
    assert.ok(noChar.hint, '失败带 hint');
    const blank = appendConsoleMessage(root, { id: 'cm-blank', text: '   ' });
    assert.equal(blank.ok, false);
    assert.equal(blank.code, 'CONSOLE_INBOX_ENTRY');
    assert.equal(fs.existsSync(inboxFile()), false, '空正文不落盘');
  }

  // 1) 追加：字段归一、0600、原子写产物只剩正式文件。
  const T0 = Date.parse('2026-12-02T12:00:00.000Z');
  const first = appendConsoleMessage(root, {
    id: 'cm-1', at: '2026-12-02T12:00:00.000Z', text: '第 1 条',
  }, { now: T0 });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.entry.id, 'cm-1');
  assert.equal(first.entry.consumedAt, 0);
  assert.equal(first.entry.at, '2026-12-02T12:00:00.000Z');
  assert.equal(first.evicted, 0);
  assert.equal(first.expired, 0);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(inboxFile()).mode & 0o777, 0o600, '收件箱应为 0600');
  }
  assert.deepEqual(fs.readdirSync(path.join(root, 'subsystems')).filter((name) => name.endsWith('.tmp')), [], '不留临时文件');
  assert.equal(readRaw().version, 1);
  assert.equal(readRaw().items.length, 1);

  // 2) 查看：只回未消费；limit 生效。
  const second = appendConsoleMessage(root, { id: 'cm-2', at: T0 + 1000, text: '第 2 条' }, { now: T0 + 1000 });
  assert.equal(second.ok, true);
  assert.deepEqual(ids(peekConsoleMessages(root, { limit: 10 }).messages), ['cm-1', 'cm-2']);
  assert.deepEqual(ids(peekConsoleMessages(root, { limit: 1 }).messages), ['cm-1']);
  assert.equal(peekConsoleMessages(root, { limit: 10 }).messages[0].consumedAt, 0);

  // 3) 取走：标记 consumedAt=now；再取为空；后一条还在。
  const taken = takeConsoleMessages(root, { limit: 1, now: T0 + 2000 });
  assert.equal(taken.ok, true);
  assert.deepEqual(ids(taken.messages), ['cm-1']);
  assert.equal(taken.messages[0].consumedAt, T0 + 2000);
  assert.deepEqual(ids(peekConsoleMessages(root).messages), ['cm-2'], '只取走 1 条');
  assert.equal(readRaw().items.find((item) => item.id === 'cm-1').consumedAt, T0 + 2000, '取走状态落盘');

  // 4) 直接送达后标记：幂等；未知 id 不报错。
  const marked = markConsoleConsumed(root, 'cm-2', { now: T0 + 4000 });
  assert.equal(marked.ok, true);
  assert.equal(marked.changed, true);
  assert.equal(marked.entry.consumedAt, T0 + 4000);
  const again = markConsoleConsumed(root, 'cm-2', { now: T0 + 5000 });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false, '已消费不再改时间');
  assert.deepEqual(peekConsoleMessages(root).messages, []);
  const unknown = markConsoleConsumed(root, 'cm-nope');
  assert.equal(unknown.ok, true);
  assert.equal(unknown.changed, false);
  const emptyTake = takeConsoleMessages(root, { limit: 10, now: T0 + 5000 });
  assert.equal(emptyTake.ok, true);
  assert.equal(emptyTake.count, 0, '全部消费后再取为空');
  const noId = markConsoleConsumed(root, '');
  assert.equal(noId.ok, false);
  assert.equal(noId.code, 'CONSOLE_INBOX_ID');

  // 5) 上限 20：连续追加 25 条，淘汰最旧（已消费的先走）。
  {
    const capRoot = path.join(root, 'cap');
    fs.mkdirSync(capRoot, { recursive: true });
    for (let i = 0; i < 25; i += 1) {
      const res = appendConsoleMessage(capRoot, { id: `cm-cap-${i}`, at: T0 + i * 1000, text: `第 ${i} 条` }, { now: T0 + i * 1000 });
      assert.equal(res.ok, true, `第 ${i} 条追加失败：${JSON.stringify(res)}`);
    }
    const store = readConsoleInbox(capRoot, { now: T0 + 30000 });
    assert.equal(store.items.length, CONSOLE_INBOX_MAX, `上限应为 ${CONSOLE_INBOX_MAX}`);
    assert.equal(store.items[0].id, 'cm-cap-5', '淘汰最旧 5 条');
    assert.equal(store.items.at(-1).id, 'cm-cap-24');
    // 已消费的优先淘汰：把最新一条标成已消费，再追加 1 条。
    markConsoleConsumed(capRoot, 'cm-cap-24', { now: T0 + 31000 });
    const overflow = appendConsoleMessage(capRoot, { id: 'cm-cap-25', at: T0 + 32000, text: '第 25 条' }, { now: T0 + 32000 });
    assert.equal(overflow.ok, true);
    const after = readConsoleInbox(capRoot, { now: T0 + 33000 });
    assert.equal(after.items.length, CONSOLE_INBOX_MAX);
    assert.equal(after.items.some((item) => item.id === 'cm-cap-24'), false, '优先淘汰已消费');
    assert.equal(after.items.at(-1).id, 'cm-cap-25');
  }

  // 6) TTL 24h：过期条目在下次追加时清掉；cleanConsoleInbox 也可主动清。
  {
    const ttlRoot = path.join(root, 'ttl');
    fs.mkdirSync(ttlRoot, { recursive: true });
    appendConsoleMessage(ttlRoot, { id: 'cm-old', at: T0 - CONSOLE_INBOX_TTL_MS - 1000, text: '过期' }, { now: T0 });
    const fresh = appendConsoleMessage(ttlRoot, { id: 'cm-new', at: T0, text: '新的' }, { now: T0 });
    assert.equal(fresh.ok, true);
    assert.equal(fresh.expired, 1, '追加时清掉过期条目');
    assert.deepEqual(ids(readConsoleInbox(ttlRoot, { now: T0 }).items), ['cm-new']);

    appendConsoleMessage(ttlRoot, { id: 'cm-new-2', at: T0 + 10, text: '新的 2' }, { now: T0 + 10 });
    const cleaned = cleanConsoleInbox(ttlRoot, { now: T0 + 20, ttlMs: CONSOLE_INBOX_TTL_MS, max: 20 });
    assert.equal(cleaned.ok, true);
    assert.equal(cleaned.removed, 0, '未过期的不动');
    const later = cleanConsoleInbox(ttlRoot, { now: T0 + CONSOLE_INBOX_TTL_MS + 2000, ttlMs: CONSOLE_INBOX_TTL_MS, max: 20 });
    assert.equal(later.ok, true);
    assert.equal(later.removed, 2);
    assert.deepEqual(readConsoleInbox(ttlRoot).items, []);
  }

  // 7) 坏 JSON 当空箱；下一次追加能恢复（不整份删用户目录）。
  {
    const badRoot = path.join(root, 'bad');
    fs.mkdirSync(path.join(badRoot, 'subsystems'), { recursive: true });
    fs.writeFileSync(consoleInboxPath(badRoot), '{not json');
    const store = readConsoleInbox(badRoot);
    assert.equal(store.version, 1);
    assert.deepEqual(store.items, []);
    assert.deepEqual(peekConsoleMessages(badRoot).messages, []);
    assert.deepEqual(takeConsoleMessages(badRoot).messages, []);
    assert.equal(fs.existsSync(consoleInboxPath(badRoot)), true, '坏文件仍在（不删）');
    const recovered = appendConsoleMessage(badRoot, { id: 'cm-ok', text: '恢复' });
    assert.equal(recovered.ok, true);
    assert.deepEqual(ids(peekConsoleMessages(badRoot).messages), ['cm-ok']);
    assert.equal(normalizeConsoleInbox(null).items.length, 0);
    assert.equal(normalizeConsoleInbox([1, 2]).items.length, 0);
  }

  // 8) 锁：上一个写者崩了留下的过期锁能被接管。
  {
    const lockRoot = path.join(root, 'lock');
    fs.mkdirSync(path.join(lockRoot, 'subsystems'), { recursive: true });
    const lock = `${consoleInboxPath(lockRoot)}.lock`;
    fs.writeFileSync(lock, JSON.stringify({ pid: 999999, at: Date.now() - 60000, token: 'stale' }));
    const old = Date.now() - 60000;
    fs.utimesSync(lock, old / 1000, old / 1000);
    const res = appendConsoleMessage(lockRoot, { id: 'cm-lock', text: '接管' }, { now: Date.now() });
    assert.equal(res.ok, true, `过期锁应可接管：${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(lock), false, '释放后不留锁文件');
    assert.deepEqual(ids(peekConsoleMessages(lockRoot).messages), ['cm-lock']);
  }

  // 9) 同进程连续追加/取走（串行）不丢不乱：30 条全部命中一次。
  {
    const seqRoot = path.join(root, 'seq');
    fs.mkdirSync(seqRoot, { recursive: true });
    const now = Date.now();
    for (let i = 0; i < 30; i += 1) {
      const res = appendConsoleMessage(seqRoot, { id: `cm-seq-${i}`, at: now + i, text: `#${i}` }, { now: now + i });
      assert.equal(res.ok, true);
      if (i % 3 === 2) takeConsoleMessages(seqRoot, { limit: 2, now: now + i });
    }
    const raw = readConsoleInbox(seqRoot, { now: now + 100 });
    assert.ok(raw.items.length <= CONSOLE_INBOX_MAX);
    assert.ok(raw.items.every((item) => item.id.startsWith('cm-seq-')));
    assert.ok(raw.items.every((item) => typeof item.text === 'string' && item.text.length > 0));
    const pending = peekConsoleMessages(seqRoot, { limit: 20 }).messages;
    assert.ok(pending.every((item) => item.consumedAt === 0));
  }

  console.log('✓ test-console-inbox：路径/追加/查看/取走/标记/上限/TTL/坏文件/锁/串行');
} finally {
  try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
}
process.exit(0);
