/**
 * @file scripts/lib/secret-backup-prune.mjs
 * @role 明文迁移备份的保留策略（纯逻辑 + 可测）：去重、保护 canonical 备份、把旧文件移到隔离目录。
 * @note 只处理文件名像 config*.json 的备份；不读内容、不打印内容，只算 sha256/mtime。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const DEFAULT_KEEP = 3;
export const PROTECTED_BASENAMES = Object.freeze(['config.before-dpapi.json']);
// NF-7：被移走的明文备份不能放在 ACL 收口范围之外（`_work` 只收 state/ 和 config.json）。
// 默认隔离目录固定在 `state/` 内；这个目录名同时用于 collectBackupFiles 的排除，
// 防止以后有人把 --dir/--move-dir 指回被清理目录时把隔离件反复搬运。
export const QUARANTINE_DIR_NAME = 'secret-backup-quarantine';

/** 默认隔离目录：`<root>/state/secret-backup-quarantine/<stamp>`（受 state ACL 保护）。 */
export function defaultQuarantineDir(root, stamp = '') {
  return path.join(path.resolve(root), 'state', QUARANTINE_DIR_NAME, String(stamp || ''));
}

function sha256File(file) {
  try { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); } catch { return ''; }
}

function mtimeOf(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

/** 递归收集 config*.json 备份（绝对路径）。隔离目录本身不收集。 */
export function collectBackupFiles(dir) {
  const out = [];
  const walk = (current) => {
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === QUARANTINE_DIR_NAME) continue;
        walk(full);
      } else if (entry.isFile() && /^config.*\.json$/i.test(entry.name)) out.push(full);
    }
  };
  walk(path.resolve(dir));
  return out;
}

function isFixture(dir, file) {
  const rel = path.relative(path.resolve(dir), file);
  return rel.split(path.sep).some((segment) => /test/i.test(segment));
}

/**
 * 计算保留/移走计划。
 * 规则：测试夹具一律移走；真实备份按 sha256 去重（同内容保留最新一份）；
 * `config.before-dpapi.json` 永远保留最新一份；其余按 mtime 保留到 `keep` 份。
 *
 * @param {string} dir state/secret-migrations
 * @param {{keep?:number}} [options]
 * @returns {{files:string[], keep:string[], move:string[], fixtures:string[], duplicates:string[]}}
 */
export function planSecretBackupPrune(dir, { keep = DEFAULT_KEEP } = {}) {
  const root = path.resolve(dir);
  const files = collectBackupFiles(root);
  const fixtures = files.filter((file) => isFixture(root, file));
  const real = files.filter((file) => !fixtures.includes(file));

  // 去重：同一内容只保留最新（mtime 相同则按路径稳定排序，保证可重复）。
  const newestByHash = new Map();
  for (const file of real) {
    const hash = sha256File(file);
    if (!hash) continue;
    const previous = newestByHash.get(hash);
    if (!previous) { newestByHash.set(hash, file); continue; }
    const newer = mtimeOf(file) > mtimeOf(previous) || (mtimeOf(file) === mtimeOf(previous) && file > previous);
    if (newer) newestByHash.set(hash, file);
  }
  const unique = [...newestByHash.values()];
  const duplicates = real.filter((file) => !unique.includes(file));

  const byNewest = (a, b) => mtimeOf(b) - mtimeOf(a) || String(b).localeCompare(String(a));
  const protectedFiles = unique
    .filter((file) => PROTECTED_BASENAMES.includes(path.basename(file)))
    .sort(byNewest)
    .slice(0, 1);
  const rest = unique.filter((file) => !protectedFiles.includes(file)).sort(byNewest);
  const keepList = [...protectedFiles, ...rest.slice(0, Math.max(0, keep - protectedFiles.length))];
  const keepSet = new Set(keepList);
  const move = files.filter((file) => !keepSet.has(file));
  return { files, keep: keepList, move, fixtures, duplicates };
}

/**
 * 迁移失败时是否应该把明文备份回写到主配置。
 *
 * - 还没 rename（文件未被替换）：回写安全；
 * - 已 rename 但当前文件解析/校验失败：回写作为恢复；
 * - 已 rename 且当前文件有效：绝不回写（否则会把刚加密的配置倒回明文）。
 */
export function shouldRestorePlaintextBackup({ renamed, configValid }) {
  if (!renamed) return true;
  return configValid === false;
}

/** 把计划里要移走的文件搬到隔离目录（保留相对路径）；跨盘时退化为 copy+unlink。 */
export function movePrunedFiles(dir, files, moveRoot) {
  const root = path.resolve(dir);
  const targetRoot = path.resolve(moveRoot);
  const moved = [];
  for (const file of files) {
    const rel = path.relative(root, file);
    const dest = path.join(targetRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    try {
      fs.renameSync(file, dest);
    } catch {
      fs.copyFileSync(file, dest);
      fs.rmSync(file, { force: true });
    }
    moved.push({ from: file, to: dest });
  }
  // 清掉因此变空的子目录（不删根）。
  const pruneEmpty = (current) => {
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isDirectory()) pruneEmpty(path.join(current, entry.name));
    try {
      if (path.resolve(current) !== root && fs.readdirSync(current).length === 0) fs.rmdirSync(current);
    } catch {}
  };
  pruneEmpty(root);
  return moved;
}
