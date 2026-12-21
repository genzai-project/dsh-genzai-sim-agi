#!/usr/bin/env node
/**
 * scripts/release-build.mjs — P77-S2 唯一发行包构建器
 *
 * 只从干净的 git 提交对象取字节生成：完整发行 zip、包内 release/update-manifest.json、
 * 包外 SHA-256 与 update-manifest.json（更新源清单）、候选说明、构建回执。
 * 不读工作区文件、不压 data/config/密钥/node_modules/模型/运行期包/_work/日志缓存；不发布、不打 tag。
 *
 * 用法：
 *   node scripts/release-build.mjs [--ref HEAD] [--out <dir>] [--min-version 0.0.0]
 * 默认输出：<repo>/../_work/P77/release/<version>/
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { filterTracked } from './release-excludes.mjs';
import { createZip } from '../plugins/dsh-genzai-sim-agi/lib/release-zip.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..');
const args = process.argv.slice(2);
const valueOf = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};
const has = (name) => args.includes(`--${name}`);
const fail = (message, code = 'RELEASE_BUILD_FAILED') => {
  const error = new Error(message);
  error.code = code;
  throw error;
};
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

function git(root, argv, opts = {}) {
  return execFileSync('git', ['-C', root, ...argv], { windowsHide: true, maxBuffer: opts.maxBuffer || 64 * 1024 * 1024, ...opts });
}

export function notesFromChangelog(text, version) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const startRe = new RegExp(`^##\\s+(?:v)?${escaped}(?:\\s|（|\\(|$)`);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    // 只认以版本号开头的正式版本标题；标题正文可能写“未发布”说明发布状态，不影响它作为该版本说明。
    if (startRe.test(lines[i])) { start = i; break; }
  }
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n').trim();
}

function readBlobs(root, commit, files) {
  if (!files.length) return new Map();
  if (files.some((rel) => /[\r\n\0]/.test(rel))) fail('归档清单含换行/NUL 文件名，拒绝构建', 'RELEASE_BAD_PATH');
  const input = `${files.map((rel) => `${commit}:${rel}`).join('\n')}\n`;
  const out = git(root, ['cat-file', '--batch'], { input, maxBuffer: 1024 * 1024 * 1024 });
  const blobs = new Map();
  let offset = 0;
  for (const rel of files) {
    const nl = out.indexOf(10, offset);
    if (nl < 0) fail(`git cat-file 输出不完整：${rel}`, 'RELEASE_GIT_READ');
    const header = out.subarray(offset, nl).toString('utf8');
    const parts = header.split(' ');
    if (parts.length !== 3 || parts[1] !== 'blob') fail(`git 对象不是普通 blob：${rel}`, 'RELEASE_GIT_OBJECT');
    const size = Number(parts[2]);
    const start = nl + 1;
    const data = Buffer.from(out.subarray(start, start + size));
    if (data.length !== size) fail(`git blob 长度不符：${rel}`, 'RELEASE_GIT_READ');
    blobs.set(rel, data);
    offset = start + size + 1;
  }
  return blobs;
}

export function buildRelease({ root = DEFAULT_ROOT, ref = 'HEAD', outRoot = '', minVersion = '0.0.0', now = new Date(), quiet = false } = {}) {
  const repo = path.resolve(root);
  const say = (msg) => { if (!quiet) process.stdout.write(`${msg}\n`); };
  const status = git(repo, ['status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' }).trim();
  if (status) fail('工作区不干净：发行包只从干净的 git 提交生成（请先提交/清理，再重跑）', 'RELEASE_WORKTREE_DIRTY');
  const commit = git(repo, ['rev-parse', '--verify', `${ref}^{commit}`], { encoding: 'utf8' }).trim();
  const tree = git(repo, ['ls-tree', '-r', '-z', '--full-tree', commit], { maxBuffer: 256 * 1024 * 1024 });
  const entries = [];
  let off = 0;
  while (off < tree.length) {
    let nul = tree.indexOf(0, off);
    if (nul < 0) break;
    const record = tree.subarray(off, nul).toString('utf8');
    const tab = record.indexOf('\t');
    if (tab < 0) fail('无法解析 git ls-tree 输出', 'RELEASE_GIT_TREE');
    const [mode, type, oid] = record.slice(0, tab).split(' ');
    const rel = record.slice(tab + 1);
    entries.push({ mode, type, oid, rel });
    off = nul + 1;
  }
  const tracked = filterTracked(entries.filter((e) => e.type === 'blob' && ['100644', '100755'].includes(e.mode)).map((e) => e.rel));
  const unsafe = entries.filter((e) => filterTracked([e.rel]).length && !(e.type === 'blob' && ['100644', '100755'].includes(e.mode)));
  if (unsafe.length) fail(`发行范围里有符号链接/子模块，拒绝构建：${unsafe.slice(0, 3).map((e) => e.rel).join('、')}`, 'RELEASE_REFUSED_SYMLINK');
  const manifestTreeEntry = entries.find((e) => e.rel === 'release/install-manifest.json');
  if (manifestTreeEntry) {
    if (!(manifestTreeEntry.type === 'blob' && ['100644', '100755'].includes(manifestTreeEntry.mode))) {
      fail('release/install-manifest.json 不是普通文件，拒绝构建', 'RELEASE_REFUSED_SYMLINK');
    }
    // 安装清单本身是包内文件，但不列入 manifest.files（自引用）；打 zip 时从该提交取字节。
    tracked.push('release/install-manifest.json');
    tracked.sort();
  }
  if (!tracked.length) fail('发行范围为空', 'RELEASE_EMPTY');
  const uniqueLower = new Map();
  for (const rel of tracked) {
    const lower = rel.toLowerCase();
    if (uniqueLower.has(lower)) fail(`发行范围里有大小写冲突：${uniqueLower.get(lower)} / ${rel}`, 'RELEASE_CASE_COLLISION');
    uniqueLower.set(lower, rel);
  }
  const blobs = readBlobs(repo, commit, tracked);
  const pkg = JSON.parse(blobs.get('package.json')?.toString('utf8') || '{}');
  const version = String(pkg.version ?? '').trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`package.json 版本不是稳定的 X.Y.Z：${version || '(空)'}`, 'RELEASE_BAD_VERSION');
  if (!/^\d+\.\d+\.\d+$/.test(String(minVersion))) fail('--min-version 必须是 X.Y.Z', 'RELEASE_BAD_MIN_VERSION');
  if (!tracked.includes('release/install-manifest.json')) fail('提交里缺少 release/install-manifest.json：先运行 release-manifest.mjs 并提交', 'RELEASE_MISSING_MANIFEST');
  const installManifestBytes = blobs.get('release/install-manifest.json');
  let installManifest;
  try { installManifest = JSON.parse(installManifestBytes.toString('utf8')); } catch { fail('release/install-manifest.json 不是合法 JSON', 'RELEASE_BAD_MANIFEST'); }
  if (installManifest.schemaVersion !== 1 || !installManifest.files || typeof installManifest.files !== 'object') fail('release/install-manifest.json 格式不对', 'RELEASE_BAD_MANIFEST');
  if (String(installManifest.version) !== version) fail(`安装清单版本 ${installManifest.version} 与 package.json ${version} 不一致`, 'RELEASE_MANIFEST_STALE');
  const hashFiles = tracked.filter((rel) => rel !== 'release/install-manifest.json');
  const manifestKeys = Object.keys(installManifest.files);
  const missing = hashFiles.filter((rel) => !(rel in installManifest.files));
  const extra = manifestKeys.filter((rel) => !hashFiles.includes(rel));
  if (missing.length || extra.length) fail(`安装清单与可发布文件不一致（缺 ${missing.length}，多 ${extra.length}）：先重生成清单并提交`, 'RELEASE_MANIFEST_STALE');
  for (const rel of hashFiles) {
    if (sha256(blobs.get(rel)) !== installManifest.files[rel]) fail(`安装清单哈希不符（${rel}）：先重生成清单并提交`, 'RELEASE_MANIFEST_STALE');
  }
  // 契约门禁：清单校验脚本必须 0 问题。
  const manifestScript = path.join(repo, 'scripts', 'release-manifest.mjs');
  if (!fs.existsSync(manifestScript)) fail('缺少 scripts/release-manifest.mjs，无法执行发版门禁', 'RELEASE_MANIFEST_GATE');
  const verify = spawnSync(process.execPath, [manifestScript, '--verify-ref', commit], { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (verify.status !== 0 || !/问题 0 个/.test(String(verify.stdout))) fail(`release-manifest --verify-ref 未通过：${String(verify.stdout || verify.stderr || '').slice(-300)}`, 'RELEASE_MANIFEST_GATE');
  const changelog = blobs.get('CHANGELOG.md')?.toString('utf8') || '';
  let notes = notesFromChangelog(changelog, version);
  if (!notes) fail(`CHANGELOG.md 里没有 v${version} 的正式版本段（需先由 S13 定稿版本说明）`, 'RELEASE_NOTES_MISSING');
  if (notes.length > 18000) notes = `${notes.slice(0, 17900)}\n…（完整说明见 CHANGELOG.md）`;
  const commitDateText = git(repo, ['show', '-s', '--format=%cI', commit], { encoding: 'utf8' }).trim();
  const commitDate = new Date(commitDateText);
  const builtAtDate = process.env.SOURCE_DATE_EPOCH
    ? new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000)
    : (now instanceof Date ? now : new Date(now));
  if (Number.isNaN(builtAtDate.getTime())) fail('构建时间非法', 'RELEASE_BAD_TIME');
  const builtAt = builtAtDate.toISOString();
  const assetName = `genzai-${version}-win-x64.zip`;
  const packageMeta = {
    schemaVersion: 1, kind: 'genzai-release-package',
    version, channel: 'stable', minVersion, commit, builtAt, notes,
    installManifest: 'release/install-manifest.json',
  };
  const packageMetaBytes = Buffer.from(`${JSON.stringify(packageMeta, null, 2)}\n`, 'utf8');
  const zipEntries = tracked.map((rel) => ({ name: rel, data: blobs.get(rel), mtime: commitDate, deflate: true }));
  zipEntries.push({ name: 'release/update-manifest.json', data: packageMetaBytes, mtime: commitDate, deflate: true });
  zipEntries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const zip = createZip(zipEntries, { mtime: commitDate });
  const zipSha = sha256(zip);
  const baseOut = outRoot ? path.resolve(outRoot) : path.resolve(repo, '..', '_work', 'P77', 'release');
  const outDir = path.join(baseOut, version);
  fs.mkdirSync(outDir, { recursive: true });
  const zipFile = path.join(outDir, assetName);
  const externalManifest = {
    schemaVersion: 1, kind: 'genzai-release-update', channel: 'stable',
    version, minVersion, publishedAt: builtAt, notes,
    asset: { name: assetName, url: assetName, sha256: zipSha, size: zip.length },
  };
  const externalManifestBytes = Buffer.from(`${JSON.stringify(externalManifest, null, 2)}\n`, 'utf8');
  const receipt = {
    schemaVersion: 1, kind: 'genzai-release-build-receipt',
    ref, commit, version, channel: 'stable', minVersion, builtAt,
    asset: { name: assetName, sha256: zipSha, size: zip.length },
    installManifest: { file: 'release/install-manifest.json', version: installManifest.version, fileCount: manifestKeys.length, sha256: sha256(installManifestBytes) },
    zipEntryCount: zipEntries.length,
    packageManifestSha256: sha256(packageMetaBytes),
    updateManifestSha256: sha256(externalManifestBytes),
    excludesSource: 'scripts/release-excludes.mjs',
    differences: ['release/install-manifest.json 与 release/update-manifest.json 是清单/元数据，不列入 install-manifest.files（避免自引用/循环哈希）；更新器不覆盖这两个文件以外的未列文件。'],
  };
  const candidateNotes = [
    `# GENZAI v${version} 本地发行候选`,
    '',
    `- 提交：\`${commit}\`（ref: \`${ref}\`）`,
    `- 构建时间：${builtAt}`,
    `- 通道：stable（正式版）；最低可升级版本：${minVersion}`,
    `- 安装包：\`${assetName}\`（${zip.length} 字节）`,
    `- SHA-256：\`${zipSha}\``,
    `- 安装清单：${manifestKeys.length} 个程序文件（逐文件 SHA-256 来自 git blob）`,
    '',
    '## 边界',
    '',
    '- 只读干净的 git 提交对象；不读工作区未提交内容。',
    '- 排除 data/、state/、config.json、真实密钥、node_modules、模型/语音/桌宠运行期包、_work、开发证据/日志/缓存、安装记录与 .git；保留 LICENSE、NOTICE/第三方声明、docs、安装器、更新器与预设。',
    '- 未打 tag、未发布、未 push、未上传；本目录在项目 git 之外。',
    '- 版本说明来自本提交的 CHANGELOG.md 对应正式版本段。',
    '',
    '## 更新清单（update-manifest.json）',
    '',
    '```json',
    JSON.stringify(externalManifest, null, 2),
    '```',
    '',
  ].join('\n');
  fs.writeFileSync(zipFile, zip);
  fs.writeFileSync(`${zipFile}.sha256`, `${zipSha}  ${assetName}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'update-manifest.json'), externalManifestBytes);
  fs.writeFileSync(path.join(outDir, 'build-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(outDir, 'candidate-notes.md'), candidateNotes, 'utf8');
  say(`release-build: v${version} @ ${commit.slice(0, 12)}`);
  say(`  zip: ${assetName} (${zip.length} bytes, ${zipEntries.length} entries)`);
  say(`  sha256: ${zipSha}`);
  say(`  install-manifest: ${manifestKeys.length} files`);
  say(`  out: ${outDir}`);
  return { outDir, zipFile, assetName, zipSha, size: zip.length, commit, version, receipt, externalManifest, installManifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildRelease({
      root: valueOf('root', DEFAULT_ROOT),
      ref: valueOf('ref', 'HEAD'),
      outRoot: valueOf('out', ''),
      minVersion: valueOf('min-version', '0.0.0'),
    });
  } catch (error) {
    console.error(`[release-build] 失败（${error?.code || 'RELEASE_BUILD_FAILED'}）：${String(error?.message ?? error)}`);
    process.exit(1);
  }
}
