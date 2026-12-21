/**
 * @file scripts/lib/release-transaction.mjs
 * @role 发行版退出后更新的事务核心：预检 → 仅备份将覆盖文件 → 逐文件原子替换 → 验版本/哈希 → 失败自动回滚 → 中断恢复
 * @depends node:fs, node:path, node:crypto, ../../src/install-record.js, ../../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs
 * @note 只写 manifest.files 中的程序文件与安装记录；绝不删除用户额外文件、data/、config.json、~/.dsh。
 *       日志/回执不写绝对本机路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  detectInstallKind, readInstallRecord, writeInstallRecord, isProtectedUserPath,
  INSTALL_RECORD_FILE, LEGACY_INSTALL_META_FILE,
} from '../../src/install-record.js';
import { validateArchivePath } from '../../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';

export const RELEASE_TXN_SCHEMA_VERSION = 2;
const TXN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const RECORD_BACKUP_NAMES = ['.installed-manifest.json', INSTALL_RECORD_FILE, LEGACY_INSTALL_META_FILE];
const DEFAULT_LIMITS = { maxFiles: 20000, maxTotalBytes: 768 * 1024 * 1024 };

export function isValidTxnId(txn) {
  const text = String(txn ?? '');
  return TXN_RE.test(text) && !text.includes('..');
}

function nowIso(now = () => new Date()) {
  const value = typeof now === 'function' ? now() : now;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function sha256File(file) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function errorInfo(error, fallbackCode = 'apply.io-failed') {
  const rawCode = String(error?.code ?? '');
  let code = fallbackCode;
  let hint = '当前安装未被静默替换：查看更新回执；备份保留，可在更新界面重试或回滚';
  if (['EBUSY', 'EPERM', 'EACCES'].includes(rawCode)) {
    code = 'apply.target-busy-or-denied';
    hint = '目标文件被占用或目录没有写权限：完全退出 DSH 与占用文件的程序，确认目录可写后重试';
  } else if (rawCode === 'ENOSPC') {
    code = 'apply.disk-full';
    hint = '磁盘空间不足：清理空间后重试；已应用的部分会先尝试自动回滚';
  } else if (rawCode === 'EROFS') {
    code = 'apply.read-only';
    hint = '安装目录所在磁盘是只读的：换到可写目录或修正权限后重试';
  } else if (error?.code && /^[a-z]+\.[a-z0-9-]+$/i.test(String(error.code))) {
    code = String(error.code);
  }
  return { code, error: String(error?.message ?? error ?? '应用更新失败').slice(0, 300), hint };
}

function failure(code, error, hint) {
  return { ok: false, code, error: String(error ?? code).slice(0, 300), hint };
}

export function releaseStatePaths(stateRoot) {
  const root = path.resolve(String(stateRoot ?? ''));
  const txnDir = path.join(root, 'transactions');
  return {
    root,
    pending: path.join(root, 'pending.json'),
    pendingStarted: path.join(root, 'pending.json.started'),
    transactions: txnDir,
    staging: path.join(root, 'staging'),
    backups: path.join(root, 'backups'),
    log: path.join(root, 'apply-update.log'),
  };
}

export function transactionFile(stateRoot, txn) {
  if (!isValidTxnId(txn)) throw new Error('非法事务 id');
  return path.join(releaseStatePaths(stateRoot).transactions, `${txn}.json`);
}

export function readTransaction(stateRoot, txn) {
  return readJson(transactionFile(stateRoot, txn));
}

function writeTransaction(stateRoot, txn, journal) {
  writeJsonAtomic(transactionFile(stateRoot, txn), journal);
}

function safeLog(log, message) {
  try {
    const line = typeof log === 'function' ? log : () => {};
    line(message);
  } catch {}
}

/**
 * 校验暂存目录中的包内清单与每个程序文件；返回替换计划。
 * 不信任解压后的额外文件，只认 release/install-manifest.json 的 files。
 */
export function loadPayloadPlan(stagingDir, { expectedVersion = '', limits = {} } = {}) {
  const lim = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const root = path.resolve(String(stagingDir ?? ''));
  const manifestFile = path.join(root, 'release', 'install-manifest.json');
  const manifest = readJson(manifestFile);
  if (!manifest || manifest.schemaVersion !== 1 || !manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw Object.assign(new Error('包内 install-manifest.json 缺失或格式不对'), { code: 'UPDATE_BAD_MANIFEST' });
  }
  const version = String(manifest.version ?? '').trim();
  if (!version || (expectedVersion && version.replace(/^v/i, '') !== String(expectedVersion).replace(/^v/i, ''))) {
    throw Object.assign(new Error('包内清单版本与发布清单不一致'), { code: 'UPDATE_VERSION_MISMATCH' });
  }
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch {
    throw Object.assign(new Error('包内缺少合法的 package.json'), { code: 'UPDATE_BAD_PACKAGE' });
  }
  if (!['genzai', 'dsh-genzai-sim-agi'].includes(String(pkg?.name ?? ''))) {
    throw Object.assign(new Error('包名不是 GENZAI 发行版'), { code: 'UPDATE_WRONG_PACKAGE' });
  }
  if (String(pkg?.version ?? '').replace(/^v/i, '') !== version.replace(/^v/i, '')) {
    throw Object.assign(new Error('包内 package.json 版本与清单不一致'), { code: 'UPDATE_VERSION_MISMATCH' });
  }
  const rels = Object.keys(manifest.files);
  if (!rels.length || rels.length > lim.maxFiles) throw Object.assign(new Error('包内清单文件数异常'), { code: 'UPDATE_BAD_MANIFEST' });
  if (!rels.includes('package.json')) throw Object.assign(new Error('包内清单缺少 package.json'), { code: 'UPDATE_BAD_MANIFEST' });
  const files = [];
  let totalBytes = 0;
  for (const rel of rels) {
    let safeRel;
    try { safeRel = validateArchivePath(rel); } catch {
      throw Object.assign(new Error('清单包含不安全路径'), { code: 'UPDATE_UNSAFE_PATH' });
    }
    if (safeRel !== rel) throw Object.assign(new Error('清单路径未规范化'), { code: 'UPDATE_UNSAFE_PATH' });
    if (isProtectedUserPath(rel)) {
      throw Object.assign(new Error(`清单试图覆盖受保护的用户路径：${rel}`), { code: 'UPDATE_PROTECTED_PATH' });
    }
    const want = String(manifest.files[rel] ?? '');
    if (!HASH_RE.test(want)) throw Object.assign(new Error(`清单哈希格式不合法：${rel}`), { code: 'UPDATE_BAD_MANIFEST' });
    const src = path.resolve(root, ...rel.split('/'));
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (!src.startsWith(prefix)) throw Object.assign(new Error('清单路径越界'), { code: 'UPDATE_UNSAFE_PATH' });
    let st;
    try { st = fs.lstatSync(src); } catch {
      throw Object.assign(new Error(`包内缺少清单文件：${rel}`), { code: 'UPDATE_PAYLOAD_MISSING' });
    }
    if (!st.isFile() || st.isSymbolicLink()) throw Object.assign(new Error(`包内条目不是普通文件：${rel}`), { code: 'UPDATE_PAYLOAD_UNSAFE' });
    if (st.size > lim.maxTotalBytes) throw Object.assign(new Error('包内单文件过大'), { code: 'UPDATE_TOO_LARGE' });
    totalBytes += st.size;
    if (totalBytes > lim.maxTotalBytes) throw Object.assign(new Error('包内程序文件总大小超限'), { code: 'UPDATE_TOO_LARGE' });
    const actual = sha256File(src);
    if (actual !== want) throw Object.assign(new Error(`暂存文件哈希与清单不符：${rel}`), { code: 'UPDATE_STAGING_HASH_MISMATCH' });
    files.push({ rel, src, sha256: want, size: st.size });
  }
  return { version, files, manifest, totalBytes };
}

function checkTargetWritableShape(targetDir, plan) {
  for (const item of plan.files) {
    // 目标目录内部的父级不能是符号链接/junction，否则清单里的相对路径会被重定向到目标之外。
    const parts = item.rel.split('/');
    let walked = targetDir;
    for (const part of parts.slice(0, -1)) {
      walked = path.join(walked, part);
      try {
        const parentStat = fs.lstatSync(walked);
        if (parentStat.isSymbolicLink()) {
          throw Object.assign(new Error(`目标父目录是链接，拒绝写入：${item.rel}`), { code: 'apply.target-symlink' });
        }
        if (!parentStat.isDirectory()) {
          throw Object.assign(new Error(`目标父路径不是目录：${item.rel}`), { code: 'apply.target-not-directory' });
        }
      } catch (error) {
        if (error?.code === 'ENOENT') break;
        throw error;
      }
    }
    const dst = path.resolve(targetDir, ...item.rel.split('/'));
    try {
      const st = fs.lstatSync(dst);
      if (!st.isFile() || st.isSymbolicLink()) {
        throw Object.assign(new Error(`目标路径不是普通文件：${item.rel}`), { code: 'apply.target-not-file' });
      }
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      if (error?.code === 'apply.target-not-file') throw error;
      throw error;
    }
  }
}

function createBackup({ targetDir, plan, stateRoot, txn, from, to, now }) {
  const backupDir = path.join(releaseStatePaths(stateRoot).backups, txn);
  const filesDir = path.join(backupDir, 'files');
  const recordsDir = path.join(backupDir, 'records');
  fs.mkdirSync(filesDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  const files = {};
  let bytes = 0;
  for (const item of plan.files) {
    const src = path.resolve(targetDir, ...item.rel.split('/'));
    const entry = { existed: false, newSha256: item.sha256 };
    if (fs.existsSync(src)) {
      const dst = path.join(filesDir, ...item.rel.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      const oldHash = sha256File(dst);
      const srcHash = sha256File(src);
      if (!oldHash || oldHash !== srcHash) {
        throw Object.assign(new Error(`备份回读校验失败：${item.rel}`), { code: 'backup.verify-failed' });
      }
      entry.existed = true;
      entry.sha256 = oldHash;
      entry.size = fs.statSync(dst).size;
      bytes += entry.size;
    }
    files[item.rel] = entry;
  }
  const records = {};
  for (const name of RECORD_BACKUP_NAMES) {
    const src = path.join(targetDir, name);
    const entry = { existed: false };
    if (fs.existsSync(src)) {
      const dst = path.join(recordsDir, name);
      fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL);
      entry.existed = true;
      entry.sha256 = sha256File(dst);
      if (!entry.sha256 || entry.sha256 !== sha256File(src)) {
        throw Object.assign(new Error(`安装记录备份校验失败：${name}`), { code: 'backup.verify-failed' });
      }
    }
    records[name] = entry;
  }
  const manifest = {
    schemaVersion: RELEASE_TXN_SCHEMA_VERSION,
    txn, from, to, createdAt: now,
    files, records, bytes,
    fileCount: plan.files.length,
    overwrittenCount: Object.values(files).filter((f) => f.existed).length,
  };
  writeJsonAtomic(path.join(backupDir, 'manifest.json'), manifest);
  return { dir: backupDir, manifest };
}

function readBackupManifest(stateRoot, txn) {
  if (!isValidTxnId(txn)) return null;
  return readJson(path.join(releaseStatePaths(stateRoot).backups, txn, 'manifest.json'));
}

function replaceFileAtomic(src, dst, rel) {
  const dir = path.dirname(dst);
  fs.mkdirSync(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(dst)}.release-new-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.copyFileSync(src, temp, fs.constants.COPYFILE_EXCL);
    if (sha256File(temp) !== sha256File(src)) {
      throw Object.assign(new Error(`写入后回读校验失败：${rel}`), { code: 'apply.write-verify-failed' });
    }
    fs.renameSync(temp, dst);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

function verifyAppliedTarget(targetDir, plan, expectedVersion) {
  let version = '';
  try { version = String(JSON.parse(fs.readFileSync(path.join(targetDir, 'package.json'), 'utf8')).version ?? '').replace(/^v/i, ''); } catch {}
  if (version !== String(expectedVersion).replace(/^v/i, '')) {
    return { ok: false, code: 'verify.version-mismatch', error: `验证失败：期望版本 ${expectedVersion}，实际 ${version || '读不到'}` };
  }
  const bad = [];
  for (const item of plan.files) {
    const dst = path.resolve(targetDir, ...item.rel.split('/'));
    if (sha256File(dst) !== item.sha256) bad.push(item.rel);
  }
  if (bad.length) return { ok: false, code: 'verify.files-mismatch', error: `验证失败：${bad.length} 个文件哈希不一致` };
  return { ok: true, version };
}

function writeSuccessRecords({ targetDir, stagingDir, plan, backup, txn, now }) {
  // 先备份新记录哈希的预期：回滚时根据“原不存在”删除这些由更新器创建/复制的记录。
  fs.copyFileSync(path.join(stagingDir, 'release', 'install-manifest.json'), path.join(targetDir, '.installed-manifest.json'));
  const existingOld = backup.manifest.records[INSTALL_RECORD_FILE];
  const previousRecord = existingOld?.existed ? readJson(path.join(backup.dir, 'records', INSTALL_RECORD_FILE)) : null;
  writeInstallRecord(targetDir, {
    version: plan.version,
    source: 'release-update',
    now,
  });
  if (!previousRecord && !existingOld?.existed) {
    // 新安装记录的 installId 保留 writeInstallRecord 生成的值；如果旧记录因校验不完整被忽略，仍覆盖成有效记录。
  }
  const legacyEntry = backup.manifest.records[LEGACY_INSTALL_META_FILE];
  if (legacyEntry?.existed) {
    const oldMeta = readJson(path.join(backup.dir, 'records', LEGACY_INSTALL_META_FILE)) || {};
    writeJsonAtomic(path.join(targetDir, LEGACY_INSTALL_META_FILE), { ...oldMeta, version: plan.version, at: now });
  }
}

function cleanupStaging(stateRoot, txn) {
  if (!isValidTxnId(txn)) return;
  const stagingRoot = releaseStatePaths(stateRoot).staging;
  const dir = path.resolve(stagingRoot, txn);
  const prefix = `${path.resolve(stagingRoot)}${path.sep}`;
  if (dir.startsWith(prefix)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function removePendingIfMatches(pendingFile, txn) {
  try {
    const pending = readJson(pendingFile);
    if (pending && pending.txn !== txn) return;
    fs.rmSync(pendingFile, { force: true });
    fs.rmSync(`${pendingFile}.started`, { force: true });
  } catch {}
}

/**
 * 回滚/手动回退共用：只还原被更新覆盖的文件，只删除“原来不存在且当前仍等于新版”的新增文件。
 * 任何被第三方改过的目标一律记为冲突，不覆盖（rollback-failed，保留备份供人工处理）。
 */
export function rollbackFromBackup({ targetDir, stateRoot, txn, now = () => new Date(), log = () => {}, sourceTxn = '' }) {
  const target = path.resolve(String(targetDir ?? ''));
  const backup = readBackupManifest(stateRoot, sourceTxn || txn);
  if (!backup || backup.schemaVersion !== RELEASE_TXN_SCHEMA_VERSION) {
    return failure('rollback.no-backup', '找不到这个更新事务的备份', '只能手动下载旧版覆盖；备份没有被删除');
  }
  if (detectInstallKind(target) === 'git') {
    return failure('UPDATE_DEV_WORKSPACE', '开发工作区禁止被更新/回滚执行器覆盖', '请用 git 管理开发工作区的版本');
  }
  const backupDir = path.join(releaseStatePaths(stateRoot).backups, sourceTxn || txn);
  const restored = [];
  const removed = [];
  const unchanged = [];
  const conflicts = [];
  for (const [rel, info] of Object.entries(backup.files || {})) {
    const dst = path.resolve(target, ...rel.split('/'));
    const currentHash = fs.existsSync(dst) ? sha256File(dst) : '';
    if (info.existed) {
      const backupFile = path.join(backupDir, 'files', ...rel.split('/'));
      const oldHash = sha256File(backupFile);
      if (!oldHash || oldHash !== info.sha256) { conflicts.push({ rel, reason: 'backup-missing-or-corrupt' }); continue; }
      if (currentHash === oldHash) { unchanged.push(rel); continue; }
      if (currentHash && currentHash !== info.newSha256) {
        conflicts.push({ rel, reason: 'target-changed-since-update' });
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        replaceFileAtomic(backupFile, dst, rel);
        if (sha256File(dst) !== oldHash) conflicts.push({ rel, reason: 'restore-verify-failed' });
        else restored.push(rel);
      } catch (error) {
        conflicts.push({ rel, reason: `restore-failed:${String(error?.code || 'io')}` });
      }
    } else if (currentHash) {
      if (currentHash !== info.newSha256) { conflicts.push({ rel, reason: 'new-file-was-modified' }); continue; }
      try {
        fs.rmSync(dst, { force: true });
        if (fs.existsSync(dst)) conflicts.push({ rel, reason: 'remove-new-file-failed' });
        else removed.push(rel);
      } catch (error) {
        conflicts.push({ rel, reason: `remove-failed:${String(error?.code || 'io')}` });
      }
    } else {
      unchanged.push(rel);
    }
  }
  if (!conflicts.length) {
    for (const [name, info] of Object.entries(backup.records || {})) {
      const dst = path.join(target, name);
      try {
        if (info.existed) {
          const src = path.join(backupDir, 'records', name);
          if (sha256File(src) !== info.sha256) { conflicts.push({ rel: name, reason: 'record-backup-corrupt' }); continue; }
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          const temp = `${dst}.rollback-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          fs.copyFileSync(src, temp, fs.constants.COPYFILE_EXCL);
          fs.renameSync(temp, dst);
        } else {
          fs.rmSync(dst, { force: true });
        }
      } catch (error) {
        conflicts.push({ rel: name, reason: `record-restore-failed:${String(error?.code || 'io')}` });
      }
    }
  }
  if (conflicts.length) {
    return {
      ok: false, status: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED',
      error: `回滚未完成：${conflicts.length} 个文件无法安全还原或校验`,
      hint: `备份完整保留（备份编号 ${sourceTxn || txn}）。完全退出 DSH 后，把备份 files 目录下对应文件复制回程序目录；被第三方改过的文件请先人工合并`,
      backupId: sourceTxn || txn, restored, removed, unchanged, conflicts: conflicts.slice(0, 30),
    };
  }
  return { ok: true, status: 'rolled-back', restored, removed, unchanged, conflicts: [], backupId: sourceTxn || txn };
}

/**
 * 独立进程中的应用入口。正常情况下失败会自动回滚并返回 status='rolled-back'；
 * 回滚也失败返回 status='rollback-failed'（备份保留）。faultInjector 仅测试使用，生产不传。
 */
export function applyReleasePending({ pendingFile, targetDir, stateRoot, now = () => new Date(), log = () => {}, faultInjector = null } = {}) {
  const pending = readJson(String(pendingFile ?? ''));
  if (!pending || pending.schemaVersion !== RELEASE_TXN_SCHEMA_VERSION || pending.kind !== 'release') {
    return failure('pending.invalid', 'pending 文件损坏或不是发行版更新任务', '删除损坏的 pending 后重新检查更新');
  }
  const txn = String(pending.txn ?? '');
  if (!isValidTxnId(txn)) return failure('pending.invalid-txn', 'pending 事务 id 非法', '重新检查更新');
  const target = path.resolve(String(targetDir ?? ''));
  if (detectInstallKind(target) === 'git') {
    return failure('UPDATE_DEV_WORKSPACE', '开发工作区禁止被更新执行器覆盖', '请用 git 更新开发工作区；本机安装未改动');
  }
  if (detectInstallKind(target) !== 'distribution') {
    return failure('UPDATE_INSTALL_UNKNOWN', '目标目录没有有效安装记录，拒绝自动更新', '请重新运行正式安装器或手动导入发行包');
  }
  const paths = releaseStatePaths(stateRoot);
  const journalFile = transactionFile(stateRoot, txn);
  const existing = readJson(journalFile);
  if (existing && existing.status === 'applied') return { ok: true, status: 'applied', txn, from: existing.from, to: existing.to, alreadyApplied: true };
  const stagingDir = path.join(paths.staging, txn, 'payload');
  let plan;
  try {
    plan = loadPayloadPlan(stagingDir, { expectedVersion: pending.to });
  } catch (error) {
    return failure(error.code || 'UPDATE_BAD_PAYLOAD', error.message, '暂存包不完整或被修改：重新下载更新');
  }
  let currentVersion = '';
  try { currentVersion = String(JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version ?? ''); } catch {}
  if (String(pending.from ?? '').replace(/^v/i, '') !== currentVersion.replace(/^v/i, '')) {
    return failure('pending.stale', '当前安装版本已变化，暂存的更新不再适用', '重新检查并下载与当前版本匹配的更新');
  }
  try { checkTargetWritableShape(target, plan); } catch (error) {
    const info = errorInfo(error, 'apply.target-not-file');
    return failure(info.code, error.message, info.hint);
  }
  const ts = nowIso(now);
  const journal = {
    schemaVersion: RELEASE_TXN_SCHEMA_VERSION, txn, kind: 'apply', status: 'backing-up',
    from: String(pending.from ?? ''), to: String(pending.to ?? ''), helperPid: process.pid,
    startedAt: ts, updatedAt: ts,
  };
  writeTransaction(stateRoot, txn, journal);
  if (faultAt(faultInjector, 'before-backup', { txn }) === true) return interruptedRecovery(target, stateRoot, txn, journal, now, log);
  let backup;
  try {
    backup = createBackup({ targetDir: target, plan, stateRoot, txn, from: journal.from, to: journal.to, now: ts });
  } catch (error) {
    const info = errorInfo(error, 'backup.failed');
    Object.assign(journal, { status: 'rolled-back', code: info.code, error: info.error, hint: '备份失败，未改动任何程序文件；检查磁盘空间/权限后重试', updatedAt: nowIso(now), finishedAt: nowIso(now), restored: false });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(pendingFile, txn);
    cleanupStaging(stateRoot, txn);
    return { ok: false, ...journal };
  }
  Object.assign(journal, {
    status: 'applying', backupComplete: true, backupId: txn,
    fileCount: backup.manifest.fileCount, overwrittenCount: backup.manifest.overwrittenCount,
    updatedAt: nowIso(now),
  });
  writeTransaction(stateRoot, txn, journal);
  if (faultAt(faultInjector, 'after-backup', { txn }) === true) return interruptedRecovery(target, stateRoot, txn, journal, now, log);
  try {
    let applied = 0;
    for (const item of plan.files) {
      const before = faultAt(faultInjector, 'before-file', { txn, rel: item.rel, applied });
      if (before === true) return interruptedRecovery(target, stateRoot, txn, journal, now, log);
      if (before) throw Object.assign(new Error('注入的写入失败（测试）'), { code: typeof before === 'string' ? before : (before.code || 'apply.io-failed') });
      const dst = path.resolve(target, ...item.rel.split('/'));
      try {
        replaceFileAtomic(item.src, dst, item.rel);
      } catch (error) {
        const info = errorInfo(error, 'apply.write-failed');
        throw Object.assign(new Error(info.error), { code: info.code, hint: info.hint });
      }
      applied += 1;
      const after = faultAt(faultInjector, 'after-file', { txn, rel: item.rel, applied });
      if (after === true) return interruptedRecovery(target, stateRoot, txn, journal, now, log);
      if (after) throw Object.assign(new Error('注入的写入失败（测试）'), { code: typeof after === 'string' ? after : (after.code || 'apply.io-failed') });
    }
    journal.status = 'verifying';
    journal.updatedAt = nowIso(now);
    writeTransaction(stateRoot, txn, journal);
    if (faultAt(faultInjector, 'before-verify', { txn }) === true) return interruptedRecovery(target, stateRoot, txn, journal, now, log);
    const verified = verifyAppliedTarget(target, plan, journal.to);
    if (!verified.ok) throw Object.assign(new Error(verified.error), { code: verified.code });
    writeSuccessRecords({ targetDir: target, stagingDir, plan, backup, txn, now: ts });
    if (faultAt(faultInjector, 'after-records', { txn }) === true) return interruptedRecovery(target, stateRoot, txn, journal, now, log);
    const finalCheck = verifyAppliedTarget(target, plan, journal.to);
    if (!finalCheck.ok) throw Object.assign(new Error(finalCheck.error), { code: finalCheck.code });
    Object.assign(journal, {
      status: 'applied', verified: true, version: finalCheck.version,
      updatedAt: nowIso(now), finishedAt: nowIso(now),
      receipt: { txn, from: journal.from, to: journal.to, version: finalCheck.version, backupId: txn, verified: true, at: nowIso(now) },
    });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(pendingFile, txn);
    cleanupStaging(stateRoot, txn);
    safeLog(log, `[release-update] 已应用并验证 ${journal.from} → ${journal.to}（txn=${txn}）`);
    return { ok: true, ...journal };
  } catch (error) {
    const info = errorInfo(error, 'apply.failed');
    safeLog(log, `[release-update] 应用失败（code=${info.code}），开始自动回滚（txn=${txn}）`);
    return performAutoRollback({ targetDir: target, stateRoot, txn, pendingFile, now, log, failureInfo: info, journal });
  }
}

function faultAt(faultInjector, phase, info) {
  if (typeof faultInjector !== 'function') return null;
  try { return faultInjector(phase, info) ?? null; } catch { return null; }
}

function interruptedRecovery(targetDir, stateRoot, txn, journal, now, log) {
  // 测试钩子：模拟进程被杀（不写终态、不回滚），留给下一次启动恢复。
  Object.assign(journal, { interrupted: true, updatedAt: nowIso(now) });
  writeTransaction(stateRoot, txn, journal);
  safeLog(log, `[release-update] 模拟中断（txn=${txn}，stage=${journal.status}）`);
  return { ok: false, code: 'UPDATE_INTERRUPTED', error: '更新进程中断（等待下次启动恢复）', hint: '重新打开 DSH 后会自动恢复备份', txn, interrupted: true };
}

function performAutoRollback({ targetDir, stateRoot, txn, pendingFile, now, log, failureInfo, journal }) {
  const paths = releaseStatePaths(stateRoot);
  const updatedAt = nowIso(now);
  Object.assign(journal, {
    status: 'failed-apply', failure: failureInfo, updatedAt, failedAt: updatedAt,
  });
  writeTransaction(stateRoot, txn, journal);
  if (!journal.backupComplete) {
    Object.assign(journal, {
      status: 'rolled-back', code: failureInfo.code, error: failureInfo.error, hint: failureInfo.hint,
      restored: false, rolledBackAt: updatedAt, updatedAt, finishedAt: updatedAt,
    });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(pendingFile, txn);
    cleanupStaging(stateRoot, txn);
    return { ok: false, txn, from: journal.from, to: journal.to, ...journal };
  }
  journal.status = 'rolling-back';
  journal.updatedAt = updatedAt;
  writeTransaction(stateRoot, txn, journal);
  const rollback = rollbackFromBackup({ targetDir, stateRoot, txn, now, log });
  const finishedAt = nowIso(now);
  if (rollback.ok) {
    Object.assign(journal, {
      status: 'rolled-back', code: failureInfo.code, error: failureInfo.error,
      hint: `${failureInfo.hint}；已自动回滚到 ${journal.from}`,
      failure: failureInfo, rollback: { restored: rollback.restored.length, removed: rollback.removed.length }, restored: true,
      rolledBackAt: finishedAt, updatedAt: finishedAt, finishedAt,
      receipt: { txn, from: journal.from, to: journal.to, status: 'rolled-back', code: failureInfo.code, backupId: txn, at: finishedAt },
    });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(pendingFile, txn);
    cleanupStaging(stateRoot, txn);
    safeLog(log, `[release-update] 已自动回滚（txn=${txn}，恢复 ${rollback.restored.length}，移除新增 ${rollback.removed.length}）`);
    return { ok: false, ...journal };
  }
  Object.assign(journal, {
    status: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED',
    error: rollback.error, hint: rollback.hint, failure: failureInfo,
    rollback: { restored: rollback.restored.length, removed: rollback.removed.length, conflicts: rollback.conflicts },
    updatedAt: finishedAt, finishedAt,
  });
  writeTransaction(stateRoot, txn, journal);
  removePendingIfMatches(pendingFile, txn);
  safeLog(log, `[release-update] 自动回滚未完成（txn=${txn}，冲突 ${rollback.conflicts.length}）`);
  return { ok: false, ...journal };
}

/**
 * 启动恢复：对上次中断且 helper 已不在的运行中事务自动回滚。
 * @returns {null|object} 恢复后的终态回执
 */
export function recoverInterruptedTransaction({ targetDir, stateRoot, txn, now = () => new Date(), log = () => {} }) {
  if (!isValidTxnId(txn)) return null;
  const journal = readTransaction(stateRoot, txn);
  if (!journal || ['applied', 'rolled-back', 'rollback-failed'].includes(journal.status)) return journal || null;
  if (journal.status === 'rollback-failed') return journal;
  const target = path.resolve(String(targetDir ?? ''));
  const txnPaths = releaseStatePaths(stateRoot);
  const failureInfo = {
    code: 'UPDATE_INTERRUPTED',
    error: '上次更新在完成前中断（进程退出/断电）',
    hint: '已按备份自动恢复；确认版本后可在更新界面重新下载',
  };
  if (detectInstallKind(target) === 'git') {
    Object.assign(journal, { status: 'rolled-back', code: 'UPDATE_DEV_WORKSPACE', error: '开发工作区禁止恢复写入', hint: '未写目标目录', updatedAt: nowIso(now), finishedAt: nowIso(now), restored: false });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(txnPaths.pending, txn);
    cleanupStaging(stateRoot, txn);
    return journal;
  }
  if (journal.status === 'backing-up' || !journal.backupComplete) {
    Object.assign(journal, {
      status: 'rolled-back', code: failureInfo.code, error: failureInfo.error, hint: failureInfo.hint,
      restored: false, updatedAt: nowIso(now), finishedAt: nowIso(now),
    });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(txnPaths.pending, txn);
    cleanupStaging(stateRoot, txn);
    return journal;
  }
  const at = nowIso(now);
  journal.status = 'rolling-back';
  journal.updatedAt = at;
  writeTransaction(stateRoot, txn, journal);
  const rollback = rollbackFromBackup({ targetDir: target, stateRoot, txn, now, log });
  const finishedAt = nowIso(now);
  if (rollback.ok) {
    Object.assign(journal, {
      status: 'rolled-back', code: failureInfo.code, error: failureInfo.error,
      hint: `${failureInfo.hint}（已恢复 ${rollback.restored.length} 个文件，移除 ${rollback.removed.length} 个新增文件）`,
      recovered: true, failure: failureInfo, restored: true,
      rollback: { restored: rollback.restored.length, removed: rollback.removed.length },
      rolledBackAt: finishedAt, updatedAt: finishedAt, finishedAt,
      receipt: { txn, from: journal.from, to: journal.to, status: 'rolled-back', code: failureInfo.code, backupId: txn, at: finishedAt },
    });
    writeTransaction(stateRoot, txn, journal);
    removePendingIfMatches(txnPaths.pending, txn);
    cleanupStaging(stateRoot, txn);
    safeLog(log, `[release-update] 中断恢复完成：已回滚（txn=${txn}）`);
    return journal;
  }
  Object.assign(journal, {
    status: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED', error: rollback.error, hint: rollback.hint,
    failure: failureInfo, recovered: true,
    rollback: { restored: rollback.restored.length, removed: rollback.removed.length, conflicts: rollback.conflicts },
    updatedAt: finishedAt, finishedAt,
  });
  writeTransaction(stateRoot, txn, journal);
  removePendingIfMatches(txnPaths.pending, txn);
  safeLog(log, `[release-update] 中断恢复无法完成回滚（txn=${txn}），备份保留`);
  return journal;
}

/**
 * 手动回退一个已成功应用的事务（或重试失败的回滚）。调用方（helper）负责等宿主退出。
 */
export function rollbackAppliedRelease({ pendingFile, targetDir, stateRoot, now = () => new Date(), log = () => {} }) {
  const pending = readJson(String(pendingFile ?? ''));
  if (!pending || pending.schemaVersion !== RELEASE_TXN_SCHEMA_VERSION || pending.kind !== 'rollback') {
    return failure('pending.invalid', '回滚任务文件损坏', '重新在更新界面发起回滚');
  }
  const txn = String(pending.txn ?? '');
  const sourceTxn = String(pending.sourceTxn ?? '');
  if (!isValidTxnId(txn) || !isValidTxnId(sourceTxn)) return failure('pending.invalid-txn', '回滚事务 id 非法', '重新发起回滚');
  const target = path.resolve(String(targetDir ?? ''));
  if (detectInstallKind(target) === 'git') return failure('UPDATE_DEV_WORKSPACE', '开发工作区禁止被回滚执行器覆盖', '请用 git 管理开发工作区');
  const backup = readBackupManifest(stateRoot, sourceTxn);
  if (!backup) return failure('rollback.no-backup', '找不到可回滚的备份', '备份可能已被清理；只能手动安装旧版');
  let currentVersion = '';
  try { currentVersion = String(JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8')).version ?? ''); } catch {}
  const sourceJournal = readTransaction(stateRoot, sourceTxn);
  const canRetryFailed = sourceJournal && ['rollback-failed', 'failed-apply'].includes(sourceJournal.status);
  if (!canRetryFailed && currentVersion.replace(/^v/i, '') !== String(backup.to).replace(/^v/i, '')) {
    return failure('rollback.version-mismatch', '当前版本不是该更新事务应用后的版本，无法直接回退', '请先确认安装版本；必要时手动安装对应版本');
  }
  const at = nowIso(now);
  const journal = {
    schemaVersion: RELEASE_TXN_SCHEMA_VERSION, txn, kind: 'rollback', sourceTxn,
    status: 'rolling-back', from: String(pending.from ?? backup.to), to: String(pending.to ?? backup.from),
    helperPid: process.pid, startedAt: at, updatedAt: at,
  };
  writeTransaction(stateRoot, txn, journal);
  const result = rollbackFromBackup({ targetDir: target, stateRoot, txn: sourceTxn, now, log, sourceTxn });
  const finishedAt = nowIso(now);
  if (result.ok) {
    // 回退成功后把安装记录版本同步回旧版本（备份恢复的是旧记录；若旧记录缺失则保留原 installId 写回旧版本）。
    try {
      const record = readInstallRecord(target);
      if (record && record.version !== String(backup.from)) {
        writeInstallRecord(target, { version: backup.from, source: 'release-update', now });
      }
    } catch {}
    Object.assign(journal, {
      status: 'rolled-back', code: 'UPDATE_ROLLED_BACK', verified: true,
      backupId: sourceTxn, receipt: { txn, from: journal.from, to: backup.from, status: 'rolled-back', backupId: sourceTxn, at: finishedAt },
      updatedAt: finishedAt, finishedAt,
    });
    writeTransaction(stateRoot, txn, journal);
    if (canRetryFailed && sourceJournal && ['rollback-failed', 'failed-apply'].includes(sourceJournal.status)) {
      // 重试成功：把原事务也收敛为 rolled-back，避免最新回执仍显示 rollback-failed。
      Object.assign(sourceJournal, {
        status: 'rolled-back', code: 'UPDATE_ROLLED_BACK', hint: '已通过手动回滚重试恢复备份',
        recoveredBy: txn, updatedAt: finishedAt, finishedAt,
      });
      writeTransaction(stateRoot, sourceTxn, sourceJournal);
    }
    removePendingIfMatches(pendingFile, txn);
    safeLog(log, `[release-update] 手动回滚完成：${journal.from} → ${backup.from}（txn=${txn}）`);
    return { ok: true, ...journal, restoredFiles: result.restored.length, removedFiles: result.removed.length };
  }
  Object.assign(journal, {
    status: 'rollback-failed', code: result.code, error: result.error, hint: result.hint,
    rollback: { restored: result.restored.length, removed: result.removed.length, conflicts: result.conflicts },
    updatedAt: finishedAt, finishedAt,
  });
  writeTransaction(stateRoot, txn, journal);
  removePendingIfMatches(pendingFile, txn);
  safeLog(log, `[release-update] 手动回滚未完成（txn=${txn}）`);
  return { ok: false, ...journal };
}
