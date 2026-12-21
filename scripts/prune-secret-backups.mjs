#!/usr/bin/env node
/**
 * 明文迁移备份保留策略（M-8）：
 *   · 默认 dry-run，只列出计划；
 *   · --yes 时把要清理的文件**移动到隔离目录**（默认 state/secret-backup-quarantine/<stamp>，
 *     在 state ACL 收口范围内；不是项目外的 _work），不直接删除；
 *   · 保留最近 N 份真实备份、同内容去重、永远保留最新的 config.before-dpapi.json；
 *   · 测试夹具（路径含 test）一律移走。
 *
 * 用法：
 *   node scripts/prune-secret-backups.mjs                 # 看计划
 *   node scripts/prune-secret-backups.mjs --yes           # 执行（移到 state 内隔离目录）
 *   node scripts/prune-secret-backups.mjs --dir=<dir> --keep=3 --move-dir=<dir>
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_KEEP, defaultQuarantineDir, planSecretBackupPrune, movePrunedFiles } from './lib/secret-backup-prune.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const prefix = `--${name}=`;
  const hit = args.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
};
const yes = args.includes('--yes');
const dir = path.resolve(valueOf('dir', path.join(ROOT, 'state', 'secret-migrations')));
const keep = Math.max(1, Math.min(20, Number(valueOf('keep', String(DEFAULT_KEEP))) || DEFAULT_KEEP));
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
// NF-7：默认落点必须在 state/（ACL 收口范围内）。`_work` 不在收口范围。
const moveDir = path.resolve(valueOf('move-dir', defaultQuarantineDir(ROOT, stamp)));

if (!fs.existsSync(dir)) {
  console.error(`目录不存在：${dir}`);
  process.exit(2);
}
if (path.resolve(dir) === ROOT) {
  console.error('拒绝在仓库根目录上运行（--dir 指错了？）');
  process.exit(2);
}

const plan = planSecretBackupPrune(dir, { keep });
const rel = (file) => path.relative(dir, file);
const sizeOf = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };
console.log(`备份目录：${dir}`);
console.log(`文件：${plan.files.length}；保留 ${plan.keep.length} 份；移走 ${plan.move.length} 份（keep=${keep}）`);
for (const file of plan.keep) console.log(`  保留 ${rel(file)}（${sizeOf(file)} B）`);
for (const file of plan.move) {
  const reason = plan.fixtures.includes(file) ? '测试夹具' : (plan.duplicates.includes(file) ? '重复内容' : '超出保留份数');
  console.log(`  移走 ${rel(file)}（${sizeOf(file)} B，${reason}）`);
}
if (!plan.move.length) {
  console.log('没有需要清理的文件。');
  process.exit(0);
}
if (!yes) {
  console.log(`\n(dry-run) 确认后加 --yes；文件会移到 ${moveDir}（state 内隔离目录，ACL 受保护；不直接删除）。`);
  process.exit(0);
}
const moved = movePrunedFiles(dir, plan.move, moveDir);
console.log(`\n✅ 已移走 ${moved.length} 份到：${moveDir}`);
console.log('   该目录在 state/ 内，由 scripts/harden-state-acl.mjs 一并收紧权限（明文未删除，可人工确认后再清）。');
