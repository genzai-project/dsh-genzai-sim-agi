#!/usr/bin/env node
/** test-memory-digital-life.mjs —— 数字生命卡：三层写入、索引、读取、删除、重建；
 *  P58-R8 扩：归档搜索命中/层过滤、恢复后原层读得到、恢复幂等、跨角色拒绝、恢复前备份。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  digitalLifePaths, putDigitalLifeEntry, listDigitalLife, readDigitalLifeEntry,
  removeDigitalLifeEntry, rebuildDigitalLifeIndex, digitalLifeStats,
} from '../src/memory-digital-life.js';
import { appendLongMemory, appendKeyMemory, archiveLongMemory, restoreArchiveSafe } from '../src/memory-write-service.js';
import { readLongTermById, readLongTerm, readCritical } from '../src/memory-v2.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-digital-life-'));
const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-digital-life-other-'));
const now = Date.now();

try {
  const short = putDigitalLifeEntry(root, {
    layer: 'short', id: 'st-1', title: '第一次一起吃饭', at: '2026-11-20T12:00:00.000Z',
    reason: 'clarity-0', now: now - 2000,
    data: { round: { id: 'st-1', messages: [{ id: 'm1', text: '你好' }] }, clarity: 0 },
  });
  assert.equal(short.layer, 'short');
  const long = putDigitalLifeEntry(root, {
    layer: 'long', id: 'lt-1', title: '雨夜', at: '2026-11-21T12:00:00.000Z',
    reason: 'clarity-0', now: now - 1000, data: { review: '下雨了', thought: '有点冷' },
  });
  assert.equal(long.layer, 'long');
  const key = putDigitalLifeEntry(root, {
    layer: 'critical', id: 'key-1', title: '分水岭', at: '2026-11-22T12:00:00.000Z',
    reason: 'forget-approved', now, data: { category: 'crossroads', summary: '换了方向' },
  });
  assert.equal(key.layer, 'critical');

  const paths = digitalLifePaths(root);
  assert.ok(fs.existsSync(path.join(paths.dir, 'short-term', 'st-1.json')));
  assert.ok(fs.existsSync(path.join(paths.dir, 'long-term', 'lt-1.json')));
  assert.ok(fs.existsSync(path.join(paths.dir, 'critical', 'key-1.json')));

  const index = listDigitalLife(root, { limit: 10 });
  assert.equal(index.length, 3);

  const byLayer = listDigitalLife(root, { layer: 'long' });
  assert.equal(byLayer.length, 1);
  assert.equal(byLayer[0].title, '雨夜');

  // P58-R8：搜索命中（标题 / id / 原因都能搜）
  assert.equal(listDigitalLife(root, { q: '雨夜' }).length, 1, '按标题搜得到');
  assert.equal(listDigitalLife(root, { q: 'lt-1' }).length, 1, '按 id 搜得到');
  assert.equal(listDigitalLife(root, { q: '分水岭' }).length, 1, '关键层标题也搜得到');
  assert.equal(listDigitalLife(root, { q: 'CLARITY-0' }).length, 2, '按原因搜（大小写不敏感）');
  assert.equal(listDigitalLife(root, { q: '不存在的词' }).length, 0, '搜不到就是空');
  // 层过滤 + 关键词同时生效
  assert.equal(listDigitalLife(root, { q: '雨夜', layer: 'critical' }).length, 0, '层过滤生效');
  assert.equal(listDigitalLife(root, { q: '雨夜', layer: 'long' }).length, 1, '层过滤 + 关键词');
  assert.equal(listDigitalLife(root, { limit: 2 }).length, 2, 'limit 生效');
  // 按归档时间倒序
  const ordered = listDigitalLife(root, { limit: 10 }).map((item) => item.id);
  assert.deepEqual(ordered, ['key-1', 'lt-1', 'st-1'].filter((id) => ordered.includes(id)));
  assert.equal(ordered[0], 'key-1', '最近的归档在前');

  const full = readDigitalLifeEntry(root, 'lt-1');
  assert.equal(full.data.review, '下雨了');
  assert.equal(full.layer, 'long');

  const stats = digitalLifeStats(root);
  assert.deepEqual(stats.byLayer, { short: 1, long: 1, critical: 1 });
  assert.equal(stats.total, 3);

  const removed = removeDigitalLifeEntry(root, 'st-1', { now });
  assert.equal(removed.ok, true);
  assert.equal(readDigitalLifeEntry(root, 'st-1'), null);
  assert.equal(listDigitalLife(root, { limit: 10 }).length, 2);

  // 索引删掉后能从正文重建。
  fs.rmSync(paths.index, { force: true });
  const rebuilt = rebuildDigitalLifeIndex(root, { now });
  assert.equal(rebuilt.items.length, 2, '重建应找回剩下的两条');
  assert.equal(digitalLifeStats(root).total, 2);

  // 不存在的 id 不崩。
  assert.equal(readDigitalLifeEntry(root, 'nope'), null);
  assert.equal(removeDigitalLifeEntry(root, 'nope').ok, true);

  // ── P58-R8：恢复后原层读得到 / 幂等 / 备份 ─────────────────────────────
  const realLong = appendLongMemory(root, {
    title: '要走的那天', review: '那天下雨，我送她到路口', at: '2026-11-25T08:00:00.000Z', scope: 'shared',
  }, { now });
  assert.equal(realLong.ok, true, `夹具长时写入：${realLong.error ?? ''}`);
  const longId = realLong.entry.id;
  const archivedLong = archiveLongMemory(root, longId, { source: 'owner' });
  assert.equal(archivedLong.ok, true, '长时归档成功');
  assert.ok(!readLongTerm(root, { limit: 5000 }).some((item) => item.id === longId), '归档后原层清单里读不到（archived 集合排除）');
  assert.ok(readLongTermById(root, longId), '正文还在磁盘上（恢复靠它；readLongTermById 连归档也能读）');
  assert.ok(readDigitalLifeEntry(root, longId), '归档件在数字生命卡里');
  // 搜索能搜到刚归档的这条
  assert.equal(listDigitalLife(root, { q: '要走的那天' }).length, 1, '归档后搜得到');
  assert.equal(listDigitalLife(root, { q: '要走的那天', layer: 'long' }).length, 1, '按层搜得到');

  const restored = restoreArchiveSafe(root, longId, { now, layer: 'long' });
  assert.equal(restored.ok, true, `恢复成功：${restored.error ?? ''}`);
  assert.equal(restored.layer, 'long', '恢复回原层（长时）');
  assert.equal(restored.clarity, 8, '恢复后清晰度 8');
  assert.ok(restored.backupFile, '恢复前备份了归档件');
  assert.ok(fs.existsSync(path.join(root, restored.backupFile)), '备份文件真实存在');
  assert.ok(readLongTerm(root, { limit: 5000 }).some((item) => item.id === longId), '恢复后原层清单读得到');
  const back = readLongTermById(root, longId);
  assert.ok(back, '恢复后原层读得到正文');
  assert.equal(back.title, '要走的那天');
  assert.equal(readDigitalLifeEntry(root, longId), null, '恢复成功后归档件不再重复（避免一份记忆两处）');

  // 幂等：再点一次「恢复」→ 已恢复，不报错、不重复写
  const again = restoreArchiveSafe(root, longId, { now, layer: 'long' });
  assert.equal(again.ok, true, '重放恢复是幂等的');
  assert.equal(again.alreadyRestored, true, '标明 alreadyRestored');
  assert.ok(readLongTerm(root, { limit: 5000 }).some((item) => item.id === longId), '幂等后原层仍读得到');

  // 关键层同理
  const realKey = appendKeyMemory(root, {
    category: 'highlights', title: '那束光', summary: '窗边的光很好', story: '我站在那里看了很久。',
  }, { now });
  assert.equal(realKey.ok, true);
  const keyId = realKey.entry.id;
  // 关键归档走 forceForget 流程；这里用归档入口（archiveKeyMemory 由 memory-write-service 提供）
  const { archiveKeyMemory } = await import('../src/memory-write-service.js');
  const archivedKey = archiveKeyMemory(root, keyId, { source: 'owner', now });
  assert.equal(archivedKey.ok, true, '关键归档成功');
  assert.equal(readCritical(root, keyId), null, '归档后关键原层读不到');
  const keyRestored = restoreArchiveSafe(root, keyId, { now, layer: 'critical' });
  assert.equal(keyRestored.ok, true, `关键恢复成功：${keyRestored.error ?? ''}`);
  assert.equal(keyRestored.layer, 'critical');
  assert.ok(readCritical(root, keyId), '关键恢复后原层读得到');
  assert.equal(restoreArchiveSafe(root, keyId, { now, layer: 'critical' }).alreadyRestored, true, '关键恢复也幂等');

  // 不存在的归档 id：给结构化错误，不崩
  const ghost = restoreArchiveSafe(root, 'nope-archive', { now, layer: 'long' });
  assert.equal(ghost.ok, false);
  assert.equal(ghost.code, 'ARCHIVE_NOT_FOUND');
  assert.equal(restoreArchiveSafe(root, '', { now }).code, 'ARCHIVE_ID');

  // 越权：另一份角色目录里没有这条归档 → 拒绝（不同角色互不可见）
  assert.equal(readDigitalLifeEntry(otherRoot, longId), null, '别的角色看不到这条归档');
  assert.equal(readDigitalLifeEntry(otherRoot, 'key-1'), null, '别的角色看不到关键归档');
  assert.equal(restoreArchiveSafe(otherRoot, longId, { now, layer: 'long' }).code, 'ARCHIVE_NOT_FOUND',
    '别的角色恢复被拒（越权）');
  assert.equal(digitalLifeStats(otherRoot).total, 0, '越权操作没有在别的角色里留下任何东西');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(otherRoot, { recursive: true, force: true });
}

console.log('✅ test-memory-digital-life: 全部通过');
