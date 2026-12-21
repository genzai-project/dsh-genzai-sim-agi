#!/usr/bin/env node
// @domain release
/**
 * public-tree.mjs —— 从 `git ls-tree -r <ref>`（默认 HEAD）导出「可公开快照」。
 *
 * 设计（P78-S1，G1）：
 *   · **单一真源**：进/不进、清洗规则、豁免全部来自 `scripts/public-tree.config.mjs`；
 *     本脚本不再写第二套规则。
 *   · **不碰本机 main**：只读 git 对象；输出目录必须在 `_work/P78/` 下，先清空再写；
 *     `--orphan` 的验证也在 `_work/P78/.tmp-orphan-*` 里做，最后打印并删除。
 *   · **输出可审计**：每个文件算 SHA-256，写 `PUBLIC-TREE.json`（文件数/字节/排除统计/
 *     清洗统计）；`--check` 只校验不写，并核对已有导出是否与当前 ref 一致。
 *   · **失败说人话**：中文原因 + code + hint，退出码非 0。
 *
 * 用法：
 *   node scripts/public-tree.mjs                         # 导出到 ../_work/P78/public-tree
 *   node scripts/public-tree.mjs --check                 # 只校验：算清单 + 核对已有导出
 *   node scripts/public-tree.mjs --out <目录>            # 目录必须在 _work/P78 下
 *   node scripts/public-tree.mjs --ref <rev>             # 默认 HEAD
 *   node scripts/public-tree.mjs --orphan                # 额外证明可 git init/add/commit（不碰 main）
 *   node scripts/public-tree.mjs --help
 *
 * 退出码：0 = 成功；1 = 校验/导出失败；2 = 用法错误。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CONFIG_VERSION,
  LINK_ALLOW,
  PUBLIC_TREE_SCHEMA,
  NESTED_ASSET_ALLOW,
  SCAN_ALLOW,
  classifyPath,
  cleanFileText,
  isPublicPath,
  isVendorFile,
} from './public-tree.config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKSPACE = path.resolve(ROOT, '..');
const P78_ROOT = path.join(WORKSPACE, '_work', 'P78');
const DEFAULT_OUT = path.join(P78_ROOT, 'public-tree');
const MANIFEST_NAME = 'PUBLIC-TREE.json';

const USAGE = [
  '用法：node scripts/public-tree.mjs [选项]',
  '  --out <目录>   导出目录（必须在 _work/P78 下；默认 ../_work/P78/public-tree）',
  '  --check        只校验不写：算清单、核对已有导出；不删除/不写入',
  '  --ref <rev>    从哪个 git ref 导出（默认 HEAD）',
  '  --orphan       导出后在 _work/P78/.tmp-orphan-* 里做一次 git init/add/commit 验证',
  '  --help         显示本说明',
  '',
  '说明：只读 git 对象，不提交、不改 main、不 push；清洗只作用于导出副本。',
].join('\n');

function fail(message, code = 'PUBLIC_TREE_FAILED', hint = '') {
  const error = new Error(message);
  error.code = code;
  error.hint = hint;
  throw error;
}

function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, check: false, ref: 'HEAD', orphan: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--orphan') options.orphan = true;
    else if (arg === '--out' || arg === '--ref') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) fail(`${arg} 需要一个值`, 'PUBLIC_TREE_USAGE', USAGE);
      if (arg === '--out') options.out = path.resolve(value);
      else options.ref = value;
      index += 1;
    } else {
      fail(`不认识的参数：${arg}`, 'PUBLIC_TREE_USAGE', USAGE);
    }
  }
  return options;
}

function git(args, { input, encoding = 'utf8', maxBuffer = 1024 * 1024 * 1024, cwd = ROOT } = {}) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    input,
    encoding,
    maxBuffer,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  if (result.error) fail(`git ${args.join(' ')} 启动失败：${result.error.message}`, 'PUBLIC_TREE_GIT');
  if (result.status !== 0) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : String(result.stderr ?? '');
    fail(`git ${args.join(' ')} 失败：${stderr.trim() || `退出码 ${result.status}`}`, 'PUBLIC_TREE_GIT');
  }
  return result.stdout;
}

function gitText(args, options = {}) {
  return String(git(args, { ...options, encoding: 'utf8' })).trim();
}

function assertUnderP78(target) {
  const resolved = path.resolve(target);
  const relative = path.relative(P78_ROOT, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    fail(
      `导出目录越界：${resolved}\n只允许写在 ${P78_ROOT} 的子目录下（防止误删/误写别处）。`,
      'PUBLIC_TREE_OUT_OF_BOUNDS',
      '用 --out 指定 _work/P78 下的目录。',
    );
  }
  return resolved;
}

/** `git ls-tree -r -z` → [{ path, sha, mode }]；-z 避免中文路径被转义。 */
function listTree(ref) {
  const output = git(['ls-tree', '-r', '-z', '--full-tree', ref], { encoding: 'utf8' });
  const text = String(output);
  const entries = [];
  for (const record of text.split('\0')) {
    if (!record) continue;
    const tabIndex = record.indexOf('\t');
    if (tabIndex < 0) continue;
    const meta = record.slice(0, tabIndex).trim().split(/\s+/);
    const filePath = record.slice(tabIndex + 1).replace(/\\/g, '/');
    if (meta.length < 3) continue;
    const [mode, type, sha] = meta;
    if (type !== 'blob') continue;
    entries.push({ path: filePath, sha, mode });
  }
  return entries;
}

/** 一次 `git cat-file --batch` 读所有 blob，避免 2500 次进程启动。 */
function readBlobs(shas) {
  const unique = [...new Set(shas)];
  if (!unique.length) return new Map();
  const output = git(['cat-file', '--batch'], {
    input: `${unique.join('\n')}\n`,
    encoding: null,
    maxBuffer: 2 * 1024 * 1024 * 1024,
  });
  const buffer = Buffer.isBuffer(output) ? output : Buffer.from(output);
  const result = new Map();
  let offset = 0;
  while (offset < buffer.length) {
    const lineEnd = buffer.indexOf(0x0a, offset);
    if (lineEnd < 0) fail('git cat-file 输出不完整（缺少头部）', 'PUBLIC_TREE_GIT_PARSE');
    const header = buffer.subarray(offset, lineEnd).toString('utf8');
    offset = lineEnd + 1;
    const parts = header.split(' ');
    if (parts.length >= 2 && parts[1] === 'missing') {
      fail(`git 对象缺失：${parts[0]}`, 'PUBLIC_TREE_GIT_MISSING');
    }
    if (parts.length < 3) fail(`git cat-file 头部异常：${header}`, 'PUBLIC_TREE_GIT_PARSE');
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0) fail(`git cat-file 长度异常：${header}`, 'PUBLIC_TREE_GIT_PARSE');
    const content = buffer.subarray(offset, offset + size);
    if (content.length !== size) fail('git cat-file 输出被截断', 'PUBLIC_TREE_GIT_PARSE');
    result.set(parts[0], Buffer.from(content));
    offset += size + 1;
  }
  return result;
}

function buildTreeIndex(paths) {
  const files = new Set(paths);
  const dirs = new Set();
  const caseMap = new Map();
  for (const rel of paths) {
    caseMap.set(rel.toLowerCase(), rel);
    const parts = rel.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(parts.slice(0, index).join('/'));
    }
  }
  return {
    has: (rel) => files.has(rel),
    hasDir: (rel) => dirs.has(rel),
    resolveCase: (rel) => caseMap.get(String(rel).toLowerCase()) ?? null,
  };
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function emptyStats() {
  return {
    byCategory: {},
    byReason: {},
    samples: {},
    replacements: {},
    linkChanges: {},
    cleanedFiles: 0,
  };
}

function bump(map, key, count = 1) {
  map[key] = (map[key] ?? 0) + count;
}

/**
 * 读取 + 过滤 + 清洗（不落盘）。导出和 --check 共用，保证两条路径结果一致。
 */
function plan(ref) {
  const commit = gitText(['rev-parse', '--verify', `${ref}^{commit}`]);
  let version = '';
  try {
    const pkg = gitText(['show', `${ref}:package.json`]);
    version = JSON.parse(pkg).version ?? '';
  } catch { /* package.json 不在或不是 JSON：版本留空，不阻塞导出 */ }

  const entries = listTree(ref);
  if (!entries.length) fail(`git ls-tree ${ref} 没有文件`, 'PUBLIC_TREE_EMPTY_TREE');

  const included = [];
  const stats = emptyStats();
  let excludedTotal = 0;
  for (const entry of entries) {
    const verdict = classifyPath(entry.path);
    if (verdict.include) {
      included.push(entry);
      continue;
    }
    excludedTotal += 1;
    bump(stats.byCategory, verdict.category);
    bump(stats.byReason, verdict.reason);
    if (!stats.samples[verdict.category]) stats.samples[verdict.category] = [];
    if (stats.samples[verdict.category].length < 5) stats.samples[verdict.category].push(entry.path);
  }

  const blobs = readBlobs(included.map((entry) => entry.sha));
  const tree = buildTreeIndex(included.map((entry) => entry.path));

  const files = new Map();
  let totalBytes = 0;
  const outputs = [];
  for (const entry of included) {
    const original = blobs.get(entry.sha);
    if (!original) fail(`读不到 blob：${entry.path}（${entry.sha}）`, 'PUBLIC_TREE_BLOB_MISSING');
    let bytes = original;
    if (!isVendorFile(entry.path) && !original.subarray(0, 8192).includes(0)) {
      const text = original.toString('utf8');
      const cleaned = cleanFileText(text, entry.path, tree);
      const replacementCount = Object.values(cleaned.replacements).reduce((sum, value) => sum + value, 0);
      const linkCount = Object.values(cleaned.links).reduce((sum, value) => sum + value, 0);
      if (replacementCount || linkCount) stats.cleanedFiles += 1;
      for (const [key, count] of Object.entries(cleaned.replacements)) bump(stats.replacements, key, count);
      for (const [key, count] of Object.entries(cleaned.links)) bump(stats.linkChanges, key, count);
      bytes = Buffer.from(cleaned.text, 'utf8');
    }
    const record = { path: entry.path, bytes: bytes.length, sha256: sha256(bytes), content: bytes };
    files.set(entry.path, record);
    totalBytes += bytes.length;
    outputs.push(record);
  }

  return {
    commit,
    version,
    entries: entries.length,
    included: outputs,
    files,
    totalBytes,
    excludedTotal,
    stats,
  };
}

function manifestFor(planned, ref, outPath) {
  const filesObject = {};
  for (const rel of [...planned.files.keys()].sort()) {
    const record = planned.files.get(rel);
    filesObject[rel] = { bytes: record.bytes, sha256: record.sha256 };
  }
  return {
    schema: PUBLIC_TREE_SCHEMA,
    tool: 'scripts/public-tree.mjs',
    configVersion: CONFIG_VERSION,
    generatedAt: new Date().toISOString(),
    source: {
      ref,
      commit: planned.commit,
      version: planned.version,
      repo: 'dsh-genzai-sim-agi',
    },
    out: path.basename(outPath),
    counts: {
      files: planned.included.length,
      totalBytes: planned.totalBytes,
      excluded: planned.excludedTotal,
      withManifest: planned.included.length + 1,
    },
    files: filesObject,
    excluded: {
      total: planned.excludedTotal,
      byCategory: planned.stats.byCategory,
      byReason: planned.stats.byReason,
      samples: planned.stats.samples,
    },
    cleaned: {
      files: planned.stats.cleanedFiles,
      replacements: planned.stats.replacements,
      linkChanges: planned.stats.linkChanges,
    },
    allow: {
      nestedAssets: NESTED_ASSET_ALLOW.map((entry) => ({ prefix: entry.prefix, reason: entry.reason })),
      scanRules: SCAN_ALLOW.map((entry) => ({
        rule: entry.rule,
        path: entry.file ?? `${entry.prefix}*`,
        reason: entry.reason,
      })),
      linkRules: LINK_ALLOW.map((entry) => ({
        rule: entry.rule,
        path: entry.file ?? `${entry.prefix}*`,
        reason: entry.reason,
      })),
    },
  };
}

function verifyExisting(outPath, planned, ref) {
  const manifestPath = path.join(outPath, MANIFEST_NAME);
  if (!fs.existsSync(manifestPath)) {
    console.log(`ℹ️  ${outPath} 还没有导出（缺少 ${MANIFEST_NAME}）；本次只校验配置与来源树。`);
    return true;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`读不到 ${manifestPath}：${error.message}`, 'PUBLIC_TREE_MANIFEST_BAD');
  }
  const problems = [];
  if (manifest.schema !== PUBLIC_TREE_SCHEMA) problems.push(`清单 schema=${manifest.schema}，期望 ${PUBLIC_TREE_SCHEMA}`);
  if (manifest.source?.commit !== planned.commit) problems.push(`清单来源提交 ${manifest.source?.commit} ≠ 当前 ${planned.commit}`);
  if (manifest.counts?.files !== planned.included.length) problems.push(`清单文件数 ${manifest.counts?.files} ≠ 当前 ${planned.included.length}`);
  if (manifest.counts?.totalBytes !== planned.totalBytes) problems.push(`清单字节 ${manifest.counts?.totalBytes} ≠ 当前 ${planned.totalBytes}`);
  const manifestFiles = manifest.files ?? {};
  for (const [rel, record] of planned.files) {
    const saved = manifestFiles[rel];
    if (!saved) { problems.push(`清单缺文件：${rel}`); continue; }
    if (saved.sha256 !== record.sha256 || saved.bytes !== record.bytes) problems.push(`清单哈希不一致：${rel}`);
  }
  for (const rel of Object.keys(manifestFiles)) {
    if (!planned.files.has(rel)) problems.push(`清单多出文件：${rel}`);
  }
  let diskMismatch = 0;
  for (const [rel, record] of planned.files) {
    const file = path.join(outPath, rel);
    if (!fs.existsSync(file)) { diskMismatch += 1; continue; }
    if (sha256(fs.readFileSync(file)) !== record.sha256) diskMismatch += 1;
  }
  if (diskMismatch) problems.push(`磁盘上有 ${diskMismatch} 个文件与当前 HEAD 不一致`);

  if (problems.length) {
    console.error(`❌ --check：${outPath} 与 ${ref}（${planned.commit.slice(0, 12)}）不一致，${problems.length} 个问题`);
    for (const item of problems.slice(0, 20)) console.error(`   - ${item}`);
    if (problems.length > 20) console.error(`   …还有 ${problems.length - 20} 个`);
    return false;
  }
  console.log(`✅ --check：${outPath} 与 ${ref}（${planned.commit.slice(0, 12)}）一致`
    + `（${planned.included.length} 文件 / ${planned.totalBytes} 字节）`);
  return true;
}

function writeTree(outPath, planned, ref) {
  assertUnderP78(outPath);
  console.log(`将清空并写入：${outPath}`);
  fs.rmSync(outPath, { recursive: true, force: true });
  fs.mkdirSync(outPath, { recursive: true });

  for (const record of planned.included) {
    const target = path.join(outPath, ...record.path.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, record.content);
  }
  const manifest = manifestFor(planned, ref, outPath);
  const manifestPath = path.join(outPath, MANIFEST_NAME);
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifestPath;
}

function orphanProof(outPath) {
  const temp = path.join(P78_ROOT, `.tmp-orphan-${Date.now()}`);
  const prefix = `${P78_ROOT}${path.sep}.tmp-orphan-`;
  if (!temp.startsWith(prefix)) fail(`临时目录越界：${temp}`, 'PUBLIC_TREE_TEMP_OUT_OF_BOUNDS');
  const beforeHead = gitText(['rev-parse', 'HEAD']);
  const beforeStatus = gitText(['status', '--porcelain']);
  console.log(`\n[--orphan] 在临时目录验证 git init/add/commit：${temp}`);
  try {
    fs.cpSync(outPath, temp, { recursive: true });
    gitText(['init', '-b', 'main'], { cwd: temp });
    gitText(['add', '-A'], { cwd: temp });
    gitText(['-c', 'user.name=public-tree-check', '-c', 'user.email=public-tree-check@example.com',
      'commit', '-m', 'GENZAI public tree snapshot (orphan proof)'], { cwd: temp });
    const commit = gitText(['rev-parse', 'HEAD'], { cwd: temp });
    const count = gitText(['ls-files'], { cwd: temp }).split(/\r?\n/).filter(Boolean).length;
    console.log(`✅ orphan 验证：commit ${commit}，git ls-files ${count} 个文件（含 ${MANIFEST_NAME}）`);
  } finally {
    if (temp.startsWith(prefix) && fs.existsSync(temp)) {
      console.log(`将删除临时目录：${temp}`);
      fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  const afterHead = gitText(['rev-parse', 'HEAD']);
  const afterStatus = gitText(['status', '--porcelain']);
  if (beforeHead !== afterHead) fail(`--orphan 改动了 HEAD（${beforeHead} → ${afterHead}）`, 'PUBLIC_TREE_HEAD_CHANGED');
  if (beforeStatus !== afterStatus) {
    const before = new Set(beforeStatus.split(/\r?\n/).filter(Boolean));
    const after = new Set(afterStatus.split(/\r?\n/).filter(Boolean));
    const added = [...after].filter((line) => !before.has(line)).slice(0, 5);
    const removed = [...before].filter((line) => !after.has(line)).slice(0, 5);
    fail(
      `--orphan 改动了工作区状态（git status 前后不一致；新增 ${added.join(' / ') || '无'}；`
      + `消失 ${removed.join(' / ') || '无'}）`,
      'PUBLIC_TREE_STATUS_CHANGED',
    );
  }
  console.log('✅ 本机 main / git status 前后一致（orphan 验证在临时目录完成）');
}

function printSummary(planned, excludedPreview = true) {
  console.log(`来源：${planned.commit.slice(0, 12)} · 版本 ${planned.version || '（未读）'} · HEAD 文件 ${planned.entries}`);
  console.log(`导出：${planned.included.length} 个文件 / ${planned.totalBytes} 字节（另加 ${MANIFEST_NAME}）`);
  console.log(`排除：${planned.excludedTotal} 个文件`);
  const categories = Object.entries(planned.stats.byCategory).sort((a, b) => b[1] - a[1]);
  if (categories.length) console.log(`  分类：${categories.map(([key, count]) => `${key} ${count}`).join('、')}`);
  const replacements = Object.entries(planned.stats.replacements).sort((a, b) => b[1] - a[1]);
  const links = Object.entries(planned.stats.linkChanges).sort((a, b) => b[1] - a[1]);
  if (replacements.length) console.log(`  清洗：${replacements.map(([key, count]) => `${key} ${count}`).join('、')}`);
  if (links.length) console.log(`  链接：${links.map(([key, count]) => `${key} ${count}`).join('、')}`);
  if (excludedPreview && categories.length) {
    for (const [category] of categories.slice(0, 6)) {
      const samples = planned.stats.samples[category] ?? [];
      console.log(`  · ${category} 例：${samples.join('、')}`);
    }
  }
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`❌ ${error.message}`);
    if (error.hint) console.error(error.hint);
    process.exit(2);
  }
  if (options.help) { console.log(USAGE); return; }

  const top = (() => {
    try { return gitText(['rev-parse', '--show-toplevel']); } catch { return ''; }
  })();
  if (path.resolve(top) !== ROOT) fail(`当前目录不是 GENZAI 仓库：${ROOT}`, 'PUBLIC_TREE_NOT_REPO');

  const outPath = options.check ? options.out : assertUnderP78(options.out);
  const head = gitText(['rev-parse', 'HEAD']);
  console.log(`仓库：${ROOT}`);
  console.log(`git HEAD：${head}${head.startsWith('bebae191') ? '（基线）' : ''}`);
  console.log(`配置：scripts/public-tree.config.mjs（v${CONFIG_VERSION}）`);

  const planned = plan(options.ref);
  printSummary(planned);

  if (options.check) {
    const ok = verifyExisting(outPath, planned, options.ref);
    if (!ok) process.exit(1);
    return;
  }

  const manifestPath = writeTree(outPath, planned, options.ref);
  console.log(`\n✅ 已导出：${outPath}`);
  console.log(`✅ 清单：${manifestPath}`);
  if (options.orphan) orphanProof(outPath);
  console.log('\n下一步：node scripts/test-public-tree.mjs ' + outPath);
}

try {
  main();
} catch (error) {
  console.error(`\n❌ ${error.message}`);
  if (error.code) console.error(`code: ${error.code}`);
  if (error.hint) console.error(`hint: ${error.hint}`);
  process.exit(1);
}
