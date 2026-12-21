#!/usr/bin/env node
/**
 * @file scripts/prune-data-backups.mjs
 * @role 一次性清理 `data/backups` 的自动备份：按标签每类留 N 份；默认只预演。
 * @exports planPrune, applyPrune
 * @note 只处理“label-时间戳”文件；目录、无法识别文件名、P*、manual、keep 标签一律不动。
 *       首次清理必须先把要删的移到回收站（`--trash`），不直接 unlink。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataPaths } from '../src/data-home.js';
import { planBackupPrune, BACKUP_KEEP_PER_LABEL } from '../plugins/dsh-genzai-sim-agi/lib/store.js';

export function planPrune(dir, keep = BACKUP_KEEP_PER_LABEL) {
  return planBackupPrune(dir, { keep });
}

/** 把 plan.remove 移到 trashDir；返回 {moved, errors}。 */
export function applyPrune(plan, trashDir) {
  const moved = [];
  const errors = [];
  if (!trashDir) throw new Error('applyPrune 需要回收站目录');
  fs.mkdirSync(trashDir, { recursive: true });
  for (const file of plan.remove) {
    const dest = path.join(trashDir, path.basename(file));
    try {
      if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
      fs.renameSync(file, dest);
      moved.push(dest);
    } catch (error) {
      errors.push({ file, error: error?.message ?? String(error) });
    }
  }
  return { moved, errors };
}

function main() {
  const args = process.argv.slice(2);
  const get = (name) => {
    const hit = args.find((a) => a.startsWith(`--${name}=`));
    return hit ? hit.slice(name.length + 3) : '';
  };
  const apply = args.includes('--apply');
  const keep = Number(get('keep') || BACKUP_KEEP_PER_LABEL);
  const dir = path.resolve(get('dir') || dataPaths().backups);
  const trashArg = get('trash');
  if (apply && !trashArg) {
    console.error('❌ --apply 需要同时给 --trash=<目录>，先移到回收站再复核。');
    process.exit(1);
  }
  const trash = trashArg ? path.resolve(trashArg) : '';
  const plan = planPrune(dir, keep);
  const total = plan.keep.length + plan.remove.length;
  console.log(`备份目录：${dir}`);
  console.log(`策略：每类留最近 ${plan.limit} 份；目录/不可识别/P*·manual·keep 标签不删。`);
  console.log(`文件：共 ${total} 个；保留 ${plan.keep.length}；待回收 ${plan.remove.length}；带标签保留 ${plan.preserved.length}。`);
  if (plan.remove.length) {
    const byLabel = new Map();
    for (const file of plan.remove) {
      const label = path.basename(file).replace(/-\d{4}-\d{2}-\d{2}T[\d-]+Z.*$/, '');
      byLabel.set(label, (byLabel.get(label) || 0) + 1);
    }
    for (const [label, count] of [...byLabel.entries()].sort((a, b) => b[1] - a[1])) {
      console.log(`  - ${label}: ${count}`);
    }
  }
  if (!apply) {
    console.log('预演模式：没有改动。确认后加 --apply --trash=<回收站目录>。');
    return;
  }
  const result = applyPrune(plan, trash);
  for (const item of result.errors) console.error(`  ❌ ${item.file}: ${item.error}`);
  console.log(`已移到回收站：${result.moved.length} 个（${trash}）；失败 ${result.errors.length}。`);
  if (result.errors.length) process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { main(); } catch (error) {
    console.error(`❌ ${error?.message ?? error}`);
    process.exit(1);
  }
}
