#!/usr/bin/env node
/**
 * @file scripts/cleanup-work.mjs
 * @role 工作区 `_work` 瘦身：保留清单之外的一次性/旧证据移到回收站；默认只预演。
 * @exports planCleanup, applyCleanup, purgeTrash
 * @note 只处理 `_work` 顶层（`tools/` 只留 check-links.mjs）；不碰仓库、`data/`、`~/.dsh`。
 *       移动失败只报告；回收站只在 `--purge --yes` 时清空。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const KEEP_TOP = Object.freeze([
  'README.md', 'archive-2026-11-25', 'archive-2026-11-28',
  'P32-diag', 'P33', 'P34', 'P35', 'dsh-ui',
]);
export const KEEP_TOOL = 'check-links.mjs';

function entryStats(target) {
  let st;
  try { st = fs.lstatSync(target); } catch { return { files: 0, bytes: 0, type: 'missing' }; }
  if (st.isSymbolicLink()) return { files: 1, bytes: 0, type: 'link' };
  if (!st.isDirectory()) return { files: 1, bytes: st.size, type: 'file' };
  let files = 0;
  let bytes = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      let s;
      try { s = fs.lstatSync(full); } catch { continue; }
      if (s.isSymbolicLink()) { files += 1; continue; }
      if (s.isDirectory()) { walk(full); continue; }
      files += 1;
      bytes += s.size;
    }
  };
  walk(target);
  return { files, bytes, type: 'dir' };
}

/**
 * @param {string} workDir 必须是文件名 `_work` 的目录
 * @returns {{keep:object[], move:object[], totals:object}}
 */
export function planCleanup(workDir) {
  const root = path.resolve(workDir);
  if (path.basename(root) !== '_work') throw new Error('拒绝：cleanup 只处理名为 _work 的目录');
  if (!fs.existsSync(root)) throw new Error(`_work 不存在：${root}`);
  const keep = [];
  const move = [];
  for (const name of fs.readdirSync(root)) {
    if (name.startsWith('_trash-')) continue;
    const full = path.join(root, name);
    if (KEEP_TOP.includes(name)) {
      keep.push({ rel: name, ...entryStats(full) });
      continue;
    }
    if (name === 'tools') {
      for (const child of fs.readdirSync(full)) {
        const childFull = path.join(full, child);
        if (child === KEEP_TOOL) keep.push({ rel: `tools/${child}`, ...entryStats(childFull) });
        else move.push({ rel: `tools/${child}`, from: childFull, ...entryStats(childFull) });
      }
      continue;
    }
    move.push({ rel: name, from: full, ...entryStats(full) });
  }
  const sum = (list, key) => list.reduce((n, item) => n + item[key], 0);
  return {
    keep,
    move,
    totals: {
      keepFiles: sum(keep, 'files'), keepBytes: sum(keep, 'bytes'),
      moveFiles: sum(move, 'files'), moveBytes: sum(move, 'bytes'),
    },
  };
}

/** 把 plan.move 移到 trashDir（保留顶层结构）；返回 {moved, errors}。 */
export function applyCleanup(plan, trashDir) {
  const target = path.resolve(trashDir);
  fs.mkdirSync(target, { recursive: true });
  const moved = [];
  const errors = [];
  for (const item of plan.move) {
    const dest = path.join(target, item.rel);
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
      try {
        fs.renameSync(item.from, dest);
      } catch (error) {
        if (error?.code !== 'EXDEV') throw error;
        fs.cpSync(item.from, dest, { recursive: true, force: true });
        fs.rmSync(item.from, { recursive: true, force: true });
      }
      moved.push(item.rel);
    } catch (error) {
      errors.push({ rel: item.rel, error: error?.message ?? String(error) });
    }
  }
  return { moved, errors };
}

export function purgeTrash(trashDir) {
  const target = path.resolve(trashDir);
  if (path.basename(target) !== '_trash-2026-11-28' && !path.basename(target).startsWith('_trash-')) {
    throw new Error('拒绝：--purge 只认 _trash-* 目录');
  }
  fs.rmSync(target, { recursive: true, force: true });
}

function fmtMB(bytes) { return (bytes / 1024 / 1024).toFixed(1); }

function main() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : '';
  };
  const workDir = path.resolve(get('work') || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..', '_work'));
  const trash = path.resolve(get('trash') || path.join(workDir, '_trash-2026-11-28'));
  if (args.includes('--purge')) {
    if (!args.includes('--yes')) {
      console.error('❌ --purge 需要 --yes（清空不可恢复）');
      process.exit(1);
    }
    purgeTrash(trash);
    console.log(`已清空回收站：${trash}`);
    return;
  }
  const plan = planCleanup(workDir);
  console.log(`_work：${workDir}`);
  console.log(`保留 ${plan.keep.length} 项 / ${plan.totals.keepFiles} 文件 / ${fmtMB(plan.totals.keepBytes)} MB`);
  console.log(`待回收 ${plan.move.length} 项 / ${plan.totals.moveFiles} 文件 / ${fmtMB(plan.totals.moveBytes)} MB`);
  const top = plan.move.slice().sort((a, b) => b.bytes - a.bytes).slice(0, 12);
  for (const item of top) console.log(`  - ${item.rel}：${item.files} 文件 / ${fmtMB(item.bytes)} MB`);
  if (!args.includes('--apply')) {
    console.log('预演模式：没有改动。确认后加 --apply。');
    return;
  }
  const result = applyCleanup(plan, trash);
  for (const item of result.errors) console.error(`  ❌ ${item.rel}: ${item.error}`);
  console.log(`已移到回收站：${result.moved.length} 项（${trash}）；失败 ${result.errors.length}。`);
  if (result.errors.length) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main(); } catch (error) {
    console.error(`❌ ${error?.message ?? error}`);
    process.exit(1);
  }
}
