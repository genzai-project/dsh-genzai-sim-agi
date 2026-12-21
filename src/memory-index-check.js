/**
 * @file src/memory-index-check.js
 * @role P58-R8 记忆索引体检：磁盘篇数 ↔ 索引条数，不一致能一键修（先备份）
 * @exports MEMORY_INDEX_BACKUP_LIMIT, checkMemoryIndex, repairMemoryIndex
 * @depends node:fs, node:path, ./memory-v2.js
 * @note 体检只读：**不调用** readLongTermIndex/readCriticalIndex（那两个在索引缺失时会顺手重建 = 写盘）。
 *       修复才写盘：先把 index.json / INDEX.md 备份到 `<角色>/_work/memory-index-backup/<时间>/`，
 *       再走现有重建函数（rebuildLongTermIndex / rebuildCriticalIndex），修复是幂等的。
 *       长时索引天生不含「已归档」条目（archived.json 里的 id），体检也按这个口径算，
 *       否则每条归档都会变成假的「缺条」。
 * @ai 改这里前：① 体检路径里绝不能写文件；② 备份目录只用 _work 下的固定子目录；
 *      ③ 要修的和修不了的分开报（fixable），别把读不了的文件说成「能修」。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  memoryV2Paths, criticalCategories, readArchivedIds, readCritical,
  rebuildLongTermIndex, rebuildCriticalIndex,
} from './memory-v2.js';

/** 备份目录最多留几份（多了删最旧的，只删自己建的备份）。 */
export const MEMORY_INDEX_BACKUP_LIMIT = 10;

function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
}

function readJsonSafe(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch { return null; }
}

function uniqueIds(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const id = String(item ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 磁盘上（未归档）的长时条目 id。 */
function longDiskIds(characterDir, archived) {
  const p = memoryV2Paths(characterDir);
  const ids = [];
  let broken = 0;
  let names = [];
  // 目录不存在 = 「还没有长时记忆」，是可读的空层，不是坏掉。
  if (!fs.existsSync(p.longDir)) return { ids, broken, readable: true };
  try { names = fs.readdirSync(p.longDir).filter((name) => /^\d{4}-\d{2}\.jsonl$/.test(name)).sort(); } catch { return { ids, broken, readable: false }; }
  for (const name of names) {
    let text = '';
    try { text = fs.readFileSync(path.join(p.longDir, name), 'utf8'); } catch { broken += 1; continue; }
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const item = JSON.parse(trimmed);
        const id = String(item?.id ?? '').trim();
        if (!id) { broken += 1; continue; }
        if (archived.has(id)) continue;
        ids.push(id);
      } catch { broken += 1; }
    }
  }
  return { ids, broken, readable: true };
}

function criticalDiskIds(characterDir) {
  const p = memoryV2Paths(characterDir);
  const ids = [];
  const unreadable = [];
  for (const category of criticalCategories(characterDir)) {
    const dir = path.join(p.criticalDir, String(category.id));
    let names = [];
    try { names = fs.readdirSync(dir).filter((name) => name.endsWith('.md') && !name.startsWith('.')); } catch { continue; }
    for (const name of names) {
      // 文件名就是 id（criticalFile 用 `${entry.id}.md`）；正文 frontmatter 也是这个 id。
      ids.push(name.slice(0, -3));
    }
  }
  return { ids, unreadable };
}

function diffSets(diskIds, indexIds) {
  const disk = new Set(diskIds);
  const index = new Set(indexIds);
  const missing = diskIds.filter((id) => !index.has(id));
  const orphans = indexIds.filter((id) => !disk.has(id));
  return { missing: uniqueIds(missing), orphans: uniqueIds(orphans) };
}

function indexIdsOf(raw) {
  const entries = Array.isArray(raw?.entries) ? raw.entries : null;
  if (!entries) return { ids: [], corrupt: true };
  return { ids: uniqueIds(entries.map((item) => item?.id)), corrupt: false };
}

/**
 * 体检（只读）。
 * @param {string} characterDir
 * @param {{now?:number}} [options]
 * @returns {{ok:boolean, at:string, long:object, critical:object, actions:string[]}}
 */
export function checkMemoryIndex(characterDir, { now = Date.now() } = {}) {
  const dir = String(characterDir ?? '');
  const p = memoryV2Paths(dir);
  const empty = (extra = {}) => ({
    disk: 0, index: 0, missing: [], orphans: [], ok: true,
    fixable: { missing: 0, orphans: 0 }, rebuildable: true, indexFile: '', corrupt: false, ...extra,
  });
  if (!dir || !fs.existsSync(path.join(dir, 'memory-v2'))) {
    return { ok: false, at: iso(now), code: 'MEMORY_INDEX_NO_CHARACTER', error: '还没有记忆目录', hint: '先在角色卡页新建一个角色', long: empty(), critical: empty(), actions: [] };
  }

  // ── 长时 ──────────────────────────────────────────────────────────────
  const archived = new Set(readArchivedIds(dir));
  const diskLong = longDiskIds(dir, archived);
  const longIndexRaw = readJsonSafe(p.longIndex);
  const longIndex = indexIdsOf(longIndexRaw);
  const longDiff = diffSets(diskLong.ids, longIndex.ids);
  // 有坏行/读不到文件时，重建只能救「索引缺条」，救不了坏行本身 → 不算全可修。
  const longRebuildable = diskLong.readable !== false;
  const long = {
    disk: diskLong.ids.length,
    index: longIndex.ids.length,
    missing: longDiff.missing,
    orphans: longDiff.orphans,
    ok: longDiff.missing.length === 0 && longDiff.orphans.length === 0,
    fixable: {
      missing: longRebuildable ? longDiff.missing.length : 0,
      orphans: longRebuildable ? longDiff.orphans.length : 0,
    },
    rebuildable: longRebuildable,
    corrupt: longIndex.corrupt,
    brokenLines: diskLong.broken,
    indexFile: path.relative(dir, p.longIndex).replace(/\\/g, '/'),
    indexPath: p.longIndex,
  };

  // ── 关键 ──────────────────────────────────────────────────────────────
  const diskCritical = criticalDiskIds(dir);
  const criticalIndexRaw = readJsonSafe(p.criticalIndex);
  const criticalIndex = indexIdsOf(criticalIndexRaw);
  const criticalDiff = diffSets(diskCritical.ids, criticalIndex.ids);
  const criticalOk = criticalDiff.missing.length === 0 && criticalDiff.orphans.length === 0;
  // 重建只认「frontmatter 能解析」的 .md：坏文件就算在磁盘上，重建也补不进索引 → 不算可修。
  const criticalFixableMissing = criticalDiff.missing.filter((id) => Boolean(readCritical(dir, id)));
  const critical = {
    disk: diskCritical.ids.length,
    index: criticalIndex.ids.length,
    missing: criticalDiff.missing,
    orphans: criticalDiff.orphans,
    ok: criticalOk,
    fixable: { missing: criticalFixableMissing.length, orphans: criticalDiff.orphans.length },
    unfixable: criticalDiff.missing.length - criticalFixableMissing.length,
    rebuildable: true,
    corrupt: criticalIndex.corrupt,
    indexFile: path.relative(dir, p.criticalIndex).replace(/\\/g, '/'),
    indexPath: p.criticalIndex,
  };

  const actions = [];
  if (!long.ok) {
    const bits = [];
    if (long.fixable.missing) bits.push(`补 ${long.fixable.missing} 条缺条`);
    if (long.fixable.orphans) bits.push(`清 ${long.fixable.orphans} 条多余`);
    if (!long.rebuildable) bits.push('有读不了的文件，修不完全');
    if (long.brokenLines) bits.push(`${long.brokenLines} 行解析不了`);
    actions.push(`重建长时索引：${bits.join('、') || '无变化'}`);
  }
  if (!critical.ok) {
    const bits = [];
    if (critical.fixable.missing) bits.push(`补 ${critical.fixable.missing} 条缺条`);
    if (critical.fixable.orphans) bits.push(`清 ${critical.fixable.orphans} 条多余`);
    if (critical.unfixable) bits.push(`${critical.unfixable} 篇 .md 解析不了，修不了`);
    actions.push(`重建关键索引：${bits.join('、') || '无变化'}`);
  }
  if (!actions.length) actions.push('索引一致，不用修');

  return {
    ok: long.ok && critical.ok,
    at: iso(now),
    long,
    critical,
    actions,
    // 给页面一行话：磁盘 10 篇 / 索引 9 条
    summary: `长时 磁盘 ${long.disk} 篇 / 索引 ${long.index} 条；关键 磁盘 ${critical.disk} 篇 / 索引 ${critical.index} 条`,
  };
}

function backupDirFor(characterDir, now) {
  const stamp = iso(now).replace(/[:.]/g, '-');
  return path.join(characterDir, '_work', 'memory-index-backup', stamp);
}

function pruneBackups(root, limit = MEMORY_INDEX_BACKUP_LIMIT) {
  let names = [];
  try { names = fs.readdirSync(root).filter((name) => !name.startsWith('.')).sort(); } catch { return 0; }
  let removed = 0;
  while (names.length > Math.max(1, limit)) {
    const name = names.shift();
    const target = path.join(root, name);
    // 只删本模块建的备份目录（名字是 ISO 时间），别动别人的东西。
    if (!/^\d{4}-\d{2}-\d{2}T/.test(name)) continue;
    try { fs.rmSync(target, { recursive: true, force: true }); removed += 1; } catch {}
  }
  return removed;
}

/**
 * 一键修：先备份 index.json / INDEX.md，再走现有重建函数；修完再体检一次。
 * 同一个角色连续点两次是幂等的（第二次 missing/orphans 都空）。
 * @param {string} characterDir
 * @param {{now?:number}} [options]
 */
export function repairMemoryIndex(characterDir, { now = Date.now() } = {}) {
  const dir = String(characterDir ?? '');
  if (!dir || !fs.existsSync(path.join(dir, 'memory-v2'))) {
    return { ok: false, code: 'MEMORY_INDEX_NO_CHARACTER', error: '还没有记忆目录', hint: '先在角色卡页新建一个角色' };
  }
  const before = checkMemoryIndex(dir, { now });
  const p = memoryV2Paths(dir);
  const backupDir = fs.existsSync(p.longIndex) || fs.existsSync(p.criticalIndex) ? backupDirFor(dir, now) : '';
  let backup = { ok: true, dir: '', files: [] };
  if (backupDir) {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      for (const file of [p.longIndex, p.longIndexMd, p.criticalIndex, p.criticalIndexMd]) {
        if (!fs.existsSync(file)) continue;
        const name = `${path.basename(path.dirname(file))}-${path.basename(file)}`;
        fs.copyFileSync(file, path.join(backupDir, name));
        backup.files.push(name);
      }
      pruneBackups(path.dirname(backupDir));
      backup.dir = path.relative(dir, backupDir).replace(/\\/g, '/');
    } catch (error) {
      return {
        ok: false, code: 'MEMORY_INDEX_BACKUP', backupDir: '',
        error: `修之前备份索引失败：${String(error?.message ?? error).slice(0, 120)}`,
        hint: '检查角色目录是否可写；没备份就不动索引',
        before,
      };
    }
  }
  try {
    if (!before.long.ok || !before.long.rebuildable || before.long.corrupt) rebuildLongTermIndex(dir);
    if (!before.critical.ok || before.critical.corrupt) rebuildCriticalIndex(dir);
  } catch (error) {
    return {
      ok: false, code: 'MEMORY_INDEX_REBUILD',
      error: `重建索引失败：${String(error?.message ?? error).slice(0, 160)}`,
      hint: '索引已备份，可按备份手工恢复', backup, before,
    };
  }
  const after = checkMemoryIndex(dir, { now: Date.now() });
  return {
    ok: after.ok,
    at: iso(now),
    backupDir: backup.dir,
    backupFiles: backup.files,
    before: { ok: before.ok, long: { disk: before.long.disk, index: before.long.index, missing: before.long.missing.length, orphans: before.long.orphans.length }, critical: { disk: before.critical.disk, index: before.critical.index, missing: before.critical.missing.length, orphans: before.critical.orphans.length } },
    after: { ok: after.ok, long: { disk: after.long.disk, index: after.long.index, missing: after.long.missing.length, orphans: after.long.orphans.length }, critical: { disk: after.critical.disk, index: after.critical.index, missing: after.critical.missing.length, orphans: after.critical.orphans.length } },
    repaired: { long: !before.long.ok && after.long.ok, critical: !before.critical.ok && after.critical.ok },
    detail: after,
  };
}
