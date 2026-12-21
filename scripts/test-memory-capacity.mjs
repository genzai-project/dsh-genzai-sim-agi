#!/usr/bin/env node
/** test-memory-capacity.mjs —— 容量/遗忘/归档/恢复/关键申请（离线集成）。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendShortMemory, appendLongMemory, appendKeyMemory,
  markMemoryRead, setMemoryClarity, getMemoryClarity, forgetMemory,
  sweepForget, requestCriticalForget, listMemoryForgetRequests, reviewForget,
  listMemoryArchive, recallArchive,
} from '../src/memory-write-service.js';
import { readShortTerm, readLongTerm, readCritical } from '../src/memory-v2.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mem-cap-'));
const t0 = new Date(2026, 10, 20, 12, 0, 0).getTime();
const day = 24 * 3600_000;

try {
  // ── 短时：读 +1、同日不重复、0 分归档、恢复 8 ─────────────────────────
  const s1 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: '第一句', at: new Date(t0).toISOString() }, { now: t0 });
  const s2 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: '第二句', at: new Date(t0 + 60_000).toISOString() }, { now: t0 + 60_000 });
  const s3 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: '第三句', at: new Date(t0 + 120_000).toISOString() }, { now: t0 + 120_000 });
  assert.equal(s1.ok, true); assert.equal(s2.ok, true); assert.equal(s3.ok, true);
  const roundId = s1.entry.id;
  const read1 = markMemoryRead(root, { layer: 'short', id: roundId, since: t0, now: t0 + day });
  assert.equal(read1.ok, true);
  assert.equal(read1.value, 10, '衰减 1 后读 +1 应回到 10');
  const read2 = markMemoryRead(root, { layer: 'short', id: roundId, since: t0, now: t0 + day + 3600_000 });
  assert.equal(read2.value, 10, '同一天重复读不应再加');
  assert.equal(getMemoryClarity(root, { layer: 'short', id: roundId, since: t0, now: t0 + day }), 10);

  const set0 = setMemoryClarity(root, { layer: 'short', id: roundId, value: 0, now: t0 + day });
  assert.equal(set0.ok, true);
  const sweep1 = sweepForget(root, { now: t0 + day });
  assert.equal(sweep1.ok, true);
  assert.equal(sweep1.archivedShort, 1);
  assert.equal(readShortTerm(root, { key: 'private:1', hours: 24 * 365 }).length, 0, '0 分短时应移出活动短时');
  const archivedShort = listMemoryArchive(root, { layer: 'short' });
  assert.equal(archivedShort.length, 1);
  const restored = recallArchive(root, archivedShort[0].id, { now: t0 + day + 1000, source: 'work' });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.clarity, 8);
  assert.equal(readShortTerm(root, { key: 'private:1', hours: 24 * 365 }).length, 3, '恢复应把消息写回');
  assert.equal(getMemoryClarity(root, { layer: 'short', id: roundId, since: t0, now: t0 + day }), 8);

  // ── 短时容量：超了先降清晰度，0 分归档 ────────────────────────────────
  const capKey = 'group:cap';
  for (let i = 0; i < 3; i += 1) {
    const r = appendShortMemory(root, {
      key: capKey, kind: 'group', text: `${i}`.padEnd(500, '字'),
      at: new Date(t0 + i * 1000).toISOString(),
    }, { now: t0 + i * 1000, capChars: 1000 });
    assert.equal(r.ok, true);
  }
  assert.equal(readShortTerm(root, { key: capKey, hours: 24 * 365 }).length, 0, '容量超限应归档');
  assert.ok(listMemoryArchive(root, { layer: 'short' }).some((item) => item.reason === 'capacity'));

  // ── 长时：0 分归档、恢复 8 ─────────────────────────────────────────────
  const long = appendLongMemory(root, {
    title: '一篇长日记', review: '今天发生了很多事，值得记下来。', thought: '心里有点安静。',
    at: new Date(t0).toISOString(),
  }, { now: t0 });
  assert.equal(long.ok, true);
  const longId = long.entry.id;
  const setLong0 = setMemoryClarity(root, { layer: 'long', id: longId, value: 0, now: t0 + 7 * day });
  assert.equal(setLong0.ok, true);
  const sweep2 = sweepForget(root, { now: t0 + 7 * day });
  assert.equal(sweep2.archivedLong, 1);
  assert.equal(readLongTerm(root, { limit: 10 }).some((item) => item.id === longId), false);
  const archivedLong = listMemoryArchive(root, { layer: 'long' });
  assert.equal(archivedLong.length, 1);
  const restoreLong = recallArchive(root, longId, { now: t0 + 7 * day + 1000 });
  assert.equal(restoreLong.ok, true);
  assert.equal(restoreLong.clarity, 8);
  assert.ok(readLongTerm(root, { limit: 10 }).some((item) => item.id === longId), '长时恢复应回到可见列表');
  assert.equal(getMemoryClarity(root, { layer: 'long', id: longId, since: t0, now: t0 + 7 * day }), 8);

  // ── 关键：主人申请 → 主循环拒绝/同意 → 恢复 ─────────────────────────────
  const key = appendKeyMemory(root, {
    category: 'crossroads', title: '一次分水岭', summary: '换了个方向',
    story: '那天之后，路不一样了。', time: ['2026-11-20'],
  }, { now: t0 });
  assert.equal(key.ok, true);
  const keyId = key.entry.id;
  const req1 = requestCriticalForget(root, { memoryId: keyId, now: t0 });
  assert.equal(req1.ok, true);
  assert.equal(listMemoryForgetRequests(root, { status: 'pending' }).items.length, 1);
  const reject = reviewForget(root, { requestId: req1.request.id, approve: false, now: t0 + 1000 });
  assert.equal(reject.ok, true);
  assert.equal(reject.approved, false);
  assert.ok(readCritical(root, keyId), '拒绝后关键记忆应还在');

  const req2 = requestCriticalForget(root, { memoryId: keyId, now: t0 + 2000 });
  assert.equal(req2.ok, true);
  const approve = reviewForget(root, { requestId: req2.request.id, approve: true, now: t0 + 3000 });
  assert.equal(approve.ok, true);
  assert.equal(approve.approved, true);
  assert.equal(readCritical(root, keyId), null, '同意后关键记忆应归档');
  const keyArchive = listMemoryArchive(root, { layer: 'critical' }).find((item) => item.id === keyId);
  assert.ok(keyArchive, '关键归档应进数字生命卡');
  const restoreKey = recallArchive(root, keyId, { now: t0 + 4000 });
  assert.equal(restoreKey.ok, true, JSON.stringify(restoreKey));
  assert.ok(readCritical(root, keyId), '关键恢复应回到分类目录');
  assert.equal(listMemoryArchive(root, { layer: 'critical' }).length, 0);

  // ── 短/长主人遗忘：直接 3 分 ───────────────────────────────────────────
  const s4 = appendShortMemory(root, { key: 'private:1', kind: 'private', text: '再一句', at: new Date(t0 + 200_000).toISOString() }, { now: t0 + 200_000 });
  const forgot = forgetMemory(root, { layer: 'short', id: s4.entry.id, now: t0 + 200_000 });
  assert.equal(forgot.ok, true);
  assert.equal(getMemoryClarity(root, { layer: 'short', id: s4.entry.id, since: t0, now: t0 + 200_000 }), 3);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log('✅ test-memory-capacity: 全部通过');
