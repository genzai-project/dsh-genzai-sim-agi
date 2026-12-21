#!/usr/bin/env node
/**
 * P58-R8：记忆索引体检 + 一键修（src/memory-index-check.js）。
 *
 * 钉住：一致/缺条/多条、长时（含已归档不算）与关键两层、可修与不可修、
 *       修复幂等、备份目录生成（只备份 index.json/INDEX.md）、坏索引重建。
 * 运行：node scripts/test-memory-index-check.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkMemoryIndex, repairMemoryIndex } from '../src/memory-index-check.js';
import { appendLongTerm, appendCritical, memoryV2Paths, archiveLongTerm } from '../src/memory-v2.js';

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

function fixture(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-${prefix}-`));
  fs.mkdirSync(path.join(dir, 'memory-v2'), { recursive: true });
  return dir;
}

function readIndex(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function writeIndex(file, data) {
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

const dirs = [];
try {
  // ── 1. 全新目录：空 = 一致 ────────────────────────────────────────────
  const empty = fixture('idx-empty'); dirs.push(empty);
  const emptyCheck = checkMemoryIndex(empty);
  ok(emptyCheck.ok === true, '没有记忆时索引一致');
  ok(emptyCheck.long.disk === 0 && emptyCheck.long.index === 0, '空层 0 篇 / 0 条');
  ok(emptyCheck.actions.length === 1 && emptyCheck.actions[0].includes('不用修'), '空层提示不用修', JSON.stringify(emptyCheck.actions));

  // ── 2. 正常写入后一致（写入路径自带重建） ─────────────────────────────
  const dir = fixture('idx-mixed'); dirs.push(dir);
  const p = memoryV2Paths(dir);
  const longIds = [];
  for (let i = 1; i <= 4; i += 1) {
    const entry = appendLongTerm(dir, {
      title: `第${i}篇`, review: `第${i}篇的正文`, at: `2026-12-0${i}T10:00:00.000Z`,
    }, { now: Date.now() });
    assert.ok(entry?.id, `夹具长时 ${i} 写入`);
    longIds.push(entry.id);
  }
  const keyIds = [];
  for (let i = 1; i <= 2; i += 1) {
    const entry = appendCritical(dir, {
      category: 'highlights', title: `关键${i}`, summary: `关键${i}摘要`, time: [`2026-12-0${i}`],
    }, { now: Date.now() });
    assert.ok(entry?.id, `夹具关键 ${i} 写入`);
    keyIds.push(entry.id);
  }
  const clean = checkMemoryIndex(dir);
  ok(clean.ok === true, '写入后索引一致', JSON.stringify(clean.actions));
  ok(clean.long.disk === 4 && clean.long.index === 4, `长时 4 篇 / 4 条（${clean.long.disk}/${clean.long.index}）`);
  ok(clean.critical.disk === 2 && clean.critical.index === 2, `关键 2 篇 / 2 条（${clean.critical.disk}/${clean.critical.index}）`);
  ok(clean.long.missing.length === 0 && clean.long.orphans.length === 0, '长时没有缺条/多条');
  ok(clean.summary.includes('磁盘 4 篇 / 索引 4 条'), 'summary 一行话给页面用', clean.summary);

  // ── 3. 缺条：从索引里删掉一条 → 检出 → 一键修 → 幂等 ─────────────────
  const longIndexRaw = readIndex(p.longIndex);
  const removedLong = longIndexRaw.entries.find((item) => item.id === longIds[1]);
  writeIndex(p.longIndex, { ...longIndexRaw, entries: longIndexRaw.entries.filter((item) => item.id !== longIds[1]) });
  const missing = checkMemoryIndex(dir);
  ok(missing.ok === false, '少一条索引能检出（total 不一致）');
  ok(missing.long.missing.length === 1 && missing.long.missing[0] === longIds[1], '缺条 id 对得上', JSON.stringify(missing.long.missing));
  ok(missing.long.disk === 4 && missing.long.index === 3, '磁盘 4 / 索引 3');
  ok(missing.long.fixable.missing === 1, '标记 1 条可修');
  ok(missing.actions.some((line) => line.includes('补 1 条缺条')), 'actions 说明要补 1 条', JSON.stringify(missing.actions));
  ok(Boolean(removedLong), '被删掉的索引条目存在过');

  const repaired = repairMemoryIndex(dir);
  ok(repaired.ok === true, '一键修后一致', JSON.stringify(repaired.after));
  ok(repaired.repaired.long === true, '报告长时已修');
  ok(repaired.after.long.index === 4, '修完索引回到 4 条', String(repaired.after.long.index));
  ok(Boolean(repaired.backupDir), '修复前生成了备份目录', String(repaired.backupDir));
  const backupRoot = path.join(dir, '_work', 'memory-index-backup');
  const backupDirs = fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : [];
  ok(backupDirs.length === 1, '备份目录只有一份', String(backupDirs.length));
  const backupFiles = fs.readdirSync(path.join(backupRoot, backupDirs[0]));
  ok(backupFiles.some((name) => name.includes('index.json')), '备份里有 index.json', JSON.stringify(backupFiles));
  ok(backupFiles.some((name) => name.includes('INDEX.md')), '备份里有 INDEX.md', JSON.stringify(backupFiles));
  const backupLongIndex = readIndex(path.join(backupRoot, backupDirs[0], backupFiles.find((name) => name.includes('long-term') && name.endsWith('index.json'))));
  ok(backupLongIndex.entries.length === 3, '备份的是修复前的索引（3 条）', String(backupLongIndex.entries.length));

  const again = repairMemoryIndex(dir);
  ok(again.ok === true && again.before.ok === true, '再点一次一键修是幂等（本来就一致）');
  ok(again.repaired.long === false && again.repaired.critical === false, '幂等时不再报「已修」');

  // ── 4. 多条（孤儿）：索引里有磁盘没有的 id ────────────────────────────
  const withOrphan = readIndex(p.longIndex);
  writeIndex(p.longIndex, {
    ...withOrphan,
    entries: [...withOrphan.entries, { id: 'lt-ghost', at: '2026-12-09T00:00:00.000Z', title: '不存在的' }],
  });
  const orphan = checkMemoryIndex(dir);
  ok(orphan.ok === false && orphan.long.orphans.length === 1 && orphan.long.orphans[0] === 'lt-ghost', '多余索引条目能检出', JSON.stringify(orphan.long.orphans));
  ok(orphan.long.fixable.orphans === 1, '标记 1 条多余可清');
  const fixedOrphan = repairMemoryIndex(dir);
  ok(fixedOrphan.ok === true && fixedOrphan.after.long.index === 4, '多余条目被清掉');

  // ── 5. 已归档的长时不算「缺条」 ───────────────────────────────────────
  archiveLongTerm(dir, longIds[3]);
  const archivedIndex = readIndex(p.longIndex);
  writeIndex(p.longIndex, { ...archivedIndex, entries: archivedIndex.entries.filter((item) => item.id !== longIds[3]) });
  const afterArchive = checkMemoryIndex(dir);
  ok(afterArchive.ok === true, '已归档条目不算缺条', JSON.stringify(afterArchive.long.missing));
  ok(afterArchive.long.disk === 3, `已归档后磁盘 3 篇（${afterArchive.long.disk}）`);

  // ── 6. 关键层缺条 + 不可修（.md 坏了） ────────────────────────────────
  const criticalIndexRaw = readIndex(p.criticalIndex);
  writeIndex(p.criticalIndex, { ...criticalIndexRaw, entries: criticalIndexRaw.entries.filter((item) => item.id !== keyIds[0]) });
  const criticalMissing = checkMemoryIndex(dir);
  ok(criticalMissing.ok === false && criticalMissing.critical.missing.length === 1, '关键缺条能检出');
  ok(criticalMissing.critical.fixable.missing === 1, '关键缺条可修');
  const fixedKey = repairMemoryIndex(dir);
  ok(fixedKey.ok === true && fixedKey.after.critical.index === 2, '关键索引修好');

  // 把一篇 .md 弄坏：磁盘上还在，但 frontmatter 解析不了 → 重建也补不进索引 → 修不了
  const brokenFile = path.join(p.criticalDir, 'highlights', `${keyIds[1]}.md`);
  fs.writeFileSync(brokenFile, '这篇没有 frontmatter，解析不了\n', 'utf8');
  const brokenIndexRaw = readIndex(p.criticalIndex);
  writeIndex(p.criticalIndex, { ...brokenIndexRaw, entries: brokenIndexRaw.entries.filter((item) => item.id !== keyIds[1]) });
  const broken = checkMemoryIndex(dir);
  ok(broken.ok === false, '坏 .md 会让体检不一致', JSON.stringify(broken.critical));
  ok(broken.critical.unfixable === 1, '标出 1 篇修不了', String(broken.critical.unfixable));
  ok(broken.critical.fixable.missing === 0, '修不了的不算进可修', String(broken.critical.fixable.missing));
  ok(broken.actions.some((line) => line.includes('修不了')), 'actions 说明修不了', JSON.stringify(broken.actions));
  const stillBroken = repairMemoryIndex(dir);
  ok(stillBroken.ok === false, '修完仍不一致（坏文件还在）');
  ok(stillBroken.after.critical.missing === 1, '坏文件仍算缺条');
} catch (error) {
  failures += 1;
  console.error('❌ 测试抛错：', error);
} finally {
  for (const dir of dirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

if (failures) {
  console.error(`\n❌ test-memory-index-check 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-memory-index-check 通过');
