#!/usr/bin/env node
/**
 * P33-R3（诊断 R-7）：宿主"删一轮短时记忆"必须在角色写锁内完成，
 * 并发 append 的行不能被覆盖丢失（`.1` 轮转、清晰度、标题缓存也要一起处理）。
 *
 * 事故：旧 deleteShort 在锁外 `readFileSync → filter → renameSync`。窗口内桥接
 * append 的新行不在快照里，rename 后直接消失；与 2MB 轮转的 rename 也会互踩。
 *
 * 这里钉五件事：
 *   1) 锁内实现：外部持锁时 deleteShortRound 必须等锁（不是裸读-改-写）；
 *   2) 只删给的那批 id：并发 append 的行一条不少；
 *   3) `.1` 轮转文件一起处理；
 *   4) 该轮的清晰度条目与标题缓存被清掉；
 *   5) 写前备份落在 `<角色>/_work/memory-archive-backup/`。
 *
 * 运行：node scripts/test-memory-delete-round.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  appendShortMemory, deleteShortRound, withCharacterWriteLock,
  readClarityStore, setMemoryClarity,
} from '../src/memory-write-service.js';
import {
  readShortTerm, groupShortTermRounds, readShortTermTitles, writeShortTermTitle, memoryV2Paths,
} from '../src/memory-v2.js';

const SELF = fileURLToPath(import.meta.url);
const T0 = Date.parse('2026-11-27T10:00:00+08:00');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`PASS ${label}`);
  else { failures += 1; console.error(`FAIL ${label}${extra ? `\n${extra}` : ''}`); }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-delround-'));
}
function add(dir, text, at, key = 'private:1') {
  const result = appendShortMemory(dir, { key, kind: 'private', text, at }, { source: 'qq' });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.entry.id;
}
function rounds(dir) {
  const records = readShortTerm(dir, { hours: 24 * 365, maxEvents: 5000 });
  return groupShortTermRounds(records, { gapMinutes: 30, limit: 0 });
}
function allIds(dir) {
  const ids = new Set();
  const p = memoryV2Paths(dir);
  for (const file of [p.short, `${p.short}.1`]) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const text = line.trim();
      if (!text) continue;
      try { ids.add(String(JSON.parse(text).id ?? '')); } catch {}
    }
  }
  return ids;
}

// 子进程：先占住角色写锁 1.2 秒（用来证明 deleteShortRound 真的在等锁）
if (process.argv[2] === 'lock-hold') {
  const dir = process.argv[3];
  withCharacterWriteLock(dir, () => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200);
  });
  process.exit(0);
}
// 子进程：并发 append 30 条，把 id 打到 stdout
if (process.argv[2] === 'append-many') {
  const dir = process.argv[3];
  const ids = [];
  for (let i = 0; i < 30; i += 1) {
    ids.push(add(dir, `并发 ${i}`, T0 + 4000 + i * 10, 'private:2'));
  }
  console.log(JSON.stringify(ids));
  process.exit(0);
}

const dirs = [];
try {
  // ── 1) 基本删除 + 标题/清晰度/备份 ─────────────────────────────────────
  {
    const dir = tempDir();
    dirs.push(dir);
    const a = add(dir, '第一句', T0);
    const b = add(dir, '第二句', T0 + 30_000);
    add(dir, '两小时后的一句', T0 + 2 * 3600_000);
    const list = rounds(dir);
    ok(list.length === 2, `两轮（实际 ${list.length}）`);
    const target = list[0];
    ok(target.messages.length === 2, '第一轮 2 条');
    writeShortTermTitle(dir, target.id, '那晚的鲸', { now: T0 + 3 * 3600_000 });
    setMemoryClarity(dir, { layer: 'short', id: target.id, value: 9, now: T0 + 3 * 3600_000 });

    const deleted = deleteShortRound(dir, { ids: [a, b], roundId: target.id });
    ok(deleted.ok === true, '删除返回 ok', JSON.stringify(deleted));
    ok(deleted.removed === 2, `删了 2 条（实际 ${deleted.removed}）`);
    ok(deleted.titleCleaned === true, '标题缓存被清掉');
    ok(deleted.clarityCleaned === true, '清晰度条目被清掉');
    ok(readShortTermTitles(dir).entries[target.id] === undefined, '标题确实不在了');
    ok(readClarityStore(dir).short[target.id] === undefined, '清晰度确实不在了');
    const left = rounds(dir);
    ok(left.length === 1 && left[0].messages.length === 1, '只剩下一轮 1 条');
    const backupDir = path.join(dir, '_work', 'memory-archive-backup');
    ok(fs.existsSync(backupDir) && fs.readdirSync(backupDir).length > 0, '写前备份落在 memory-archive-backup');

    const again = deleteShortRound(dir, { ids: [a, b], roundId: target.id });
    ok(again.ok === true && again.removed === 0, '重复删除是幂等的（removed=0）');
  }

  // ── 2) `.1` 轮转文件一起处理 ─────────────────────────────────────────
  {
    const dir = tempDir();
    dirs.push(dir);
    const a = add(dir, '轮转前 1', T0);
    const b = add(dir, '轮转前 2', T0 + 10_000);
    const c = add(dir, '下一轮', T0 + 2 * 3600_000);
    const p = memoryV2Paths(dir);
    fs.renameSync(p.short, `${p.short}.1`); // 模拟 2MB 轮转
    const target = rounds(dir)[0];
    const deleted = deleteShortRound(dir, { ids: [a, b], roundId: target.id });
    ok(deleted.ok === true && deleted.removed === 2, '`.1` 里的两条被删掉', JSON.stringify(deleted));
    const ids = allIds(dir);
    ok(!ids.has(a) && !ids.has(b), '`.1` 里没有第一轮的消息了');
    ok(ids.has(c), '`.1` 里下一轮的消息还在');
  }

  // ── 3) 外部持锁时，删除必须等锁（不是裸读-改-写）──────────────────────
  {
    const dir = tempDir();
    dirs.push(dir);
    const ids = [add(dir, '等锁测试', T0)];
    const holder = spawn(process.execPath, [SELF, 'lock-hold', dir], { stdio: 'ignore' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const startedAt = Date.now();
    const deleted = deleteShortRound(dir, { ids, roundId: rounds(dir)[0].id });
    const elapsed = Date.now() - startedAt;
    await new Promise((resolve) => holder.on('exit', resolve));
    ok(deleted.ok === true, '等锁后删除成功');
    ok(elapsed >= 600, `deleteShortRound 等锁 ≥600ms（实际 ${elapsed}ms）——说明走了角色写锁`);
  }

  // ── 4) 并发 append：删除窗口里写进来的行一条不少 ─────────────────────
  {
    const dir = tempDir();
    dirs.push(dir);
    const doomed = [add(dir, '要删的 1', T0), add(dir, '要删的 2', T0 + 1000)];
    const target = rounds(dir)[0];
    const child = spawn(process.execPath, [SELF, 'append-many', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    const del = deleteShortRound(dir, { ids: doomed, roundId: target.id });
    const appended = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => {
        try { resolve(code === 0 ? JSON.parse(out.trim()) : []); } catch { resolve([]); }
      });
    });
    ok(del.ok === true, '并发时删除成功', JSON.stringify(del));
    ok(appended.length === 30, `子进程写了 30 条（实际 ${appended.length}）`);
    const ids = allIds(dir);
    ok(!ids.has(doomed[0]) && !ids.has(doomed[1]), '要删的两条确实删掉了');
    const lost = appended.filter((id) => !ids.has(id));
    ok(lost.length === 0, `并发 append 零丢失（丢 ${lost.length} 条）`, lost.slice(0, 5).join(','));
  }
} finally {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

if (failures) {
  console.error(`\n${failures} 项失败`);
  process.exit(1);
}
console.log('\n✓ test-memory-delete-round');
