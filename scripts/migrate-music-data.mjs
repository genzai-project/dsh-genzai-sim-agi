#!/usr/bin/env node
/**
 * migrate-music-data.mjs —— P54-R8：把音乐数据从旧根 `data/video/music` **复制**到新根 `data/music`。
 *
 * 口径（设计 §3.3）：
 *   · 只复制，**不移动、不删除旧根**；旧根 `data/video/music` 保留，`music.preferLegacy=true` 可回退。
 *   · `--dry-run`：打印每个 `source → target` 与统计，不写任何文件。
 *   · `--apply`：mkdir -p + copyFile；目标已存在且 sha256 相同 → skip；不同 → 记 conflicts，**不覆盖**；
 *     写 `data/music/.migration.json`；新建空 `acoustid-cache.json`/`usage.json`（不算迁移文件）。
 *   · `--verify`：逐文件 sha256 + notes.jsonl 行数 + acoustid-cache.json JSON 可解析；不通过 exit 1。
 *   · 期望（本机真实数据）：9 文件 / 8,959 B（tags 8 + notes 1）。
 *
 * 用法：
 *   node scripts/migrate-music-data.mjs --dry-run
 *   node scripts/migrate-music-data.mjs --apply
 *   node scripts/migrate-music-data.mjs --verify
 * 可选 `--json` 只输出 JSON（测试用）；`GENZAI_DATA_HOME` 可指向临时数据根（不碰真实 data/）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths, resolveDataHome } from '../src/data-home.js';

export const MIGRATION_FILE = '.migration.json';
export const MUSIC_EXPECTED = Object.freeze({ files: 9, bytes: 8959 });
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function existsFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function safeReadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 递归列文件（不跟链接；跳过迁移清单自身）；rel 统一用 `/` 且相对**迁移源根**。 */
export function listMusicFiles(root, { depth = 0, out = [], base = '' } = {}) {
  const top = base || root;
  if (depth > 8) return out;
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.name === MIGRATION_FILE) continue;
    const full = path.join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      listMusicFiles(full, { depth: depth + 1, out, base: top });
    } else if (entry.isFile()) {
      let bytes = 0;
      try { bytes = fs.statSync(full).size; } catch {}
      out.push({ full, rel: path.relative(top, full).split(path.sep).join('/'), bytes });
    }
  }
  return out;
}

function lineCount(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return 0;
    return text.split(/\r?\n/).filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

/**
 * 建迁移计划（纯读；不建目录、不写）。
 * @param {{home?:string, env?:object, now?:Function}} [opts]
 */
export function buildMusicMigrationPlan({ home = '', env = process.env, now = Date.now } = {}) {
  const homeDir = String(home || dataPaths(resolveDataHome({ env })).home);
  const source = path.join(homeDir, 'video', 'music');
  const target = path.join(homeDir, 'music');
  const files = listMusicFiles(source).map((file) => {
    const targetFile = path.join(target, file.rel);
    const sha256 = sha256File(file.full);
    let status = 'copy';
    if (existsFile(targetFile)) {
      status = sha256File(targetFile) === sha256 ? 'skip' : 'conflict';
    }
    return { ...file, target: targetFile, sha256, status };
  });
  const totals = {
    files: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
    copy: files.filter((file) => file.status === 'copy').length,
    skip: files.filter((file) => file.status === 'skip').length,
    conflicts: files.filter((file) => file.status === 'conflict').length,
  };
  return {
    version: 1,
    at: new Date(now()).toISOString(),
    home: homeDir,
    source,
    target,
    manifestPath: path.join(target, MIGRATION_FILE),
    files,
    totals,
    expected: { ...MUSIC_EXPECTED },
    sourceExists: fs.existsSync(source),
  };
}

/** 执行迁移：只复制；冲突不覆盖；写清单。 */
export function applyMusicMigration(plan, { now = Date.now } = {}) {
  const copied = [];
  const skipped = [];
  const conflicts = [];
  try {
    fs.mkdirSync(plan.target, { recursive: true });
    for (const file of plan.files) {
      if (file.status === 'conflict') { conflicts.push(file); continue; }
      fs.mkdirSync(path.dirname(file.target), { recursive: true });
      if (file.status === 'skip') { skipped.push(file); continue; }
      // 目标已存在且内容不同时再判一次，避免 dry-run 之后目标被改。
      if (existsFile(file.target)) {
        if (sha256File(file.target) === file.sha256) { skipped.push(file); continue; }
        conflicts.push(file);
        continue;
      }
      fs.copyFileSync(file.full, file.target);
      copied.push(file);
    }
    // 新根的空缓存文件：不算迁移文件（旧根没有），只保证页面能读。
    const acoustid = path.join(plan.target, 'acoustid-cache.json');
    if (!existsFile(acoustid)) {
      fs.writeFileSync(acoustid, `${JSON.stringify({ version: 1, entries: {} })}\n`, 'utf8');
    }
    const usage = path.join(plan.target, 'usage.json');
    if (!existsFile(usage)) {
      fs.writeFileSync(usage, `${JSON.stringify({ version: 1, calls: 0, deepListen: 0, lastAt: 0 })}\n`, 'utf8');
    }
    const manifest = {
      version: 1,
      migratedAt: new Date(now()).toISOString(),
      source: plan.source,
      target: plan.target,
      copied: copied.length,
      skipped: skipped.length,
      conflicts: conflicts.length,
      totals: plan.totals,
      files: plan.files.map((file) => ({ rel: file.rel, bytes: file.bytes, sha256: file.sha256, status: file.status })),
    };
    fs.writeFileSync(plan.manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    return { ok: true, copied, skipped, conflicts, manifestPath: plan.manifestPath, manifest };
  } catch (error) {
    return {
      ok: false,
      code: 'MUSIC_MIGRATION_APPLY',
      error: String(error?.message ?? error).slice(0, 400),
      hint: '检查数据根权限/磁盘空间；失败不会删除旧根',
      copied,
      skipped,
      conflicts,
    };
  }
}

/**
 * 校验：逐文件 sha256 + notes 行数 + acoustid JSON 可解析。
 * @returns {{ok:boolean, problems:Array<{rel:string,reason:string}>, totals:object, expected:object}}
 */
export function verifyMusicMigration(plan) {
  const problems = [];
  let files = 0;
  let bytes = 0;
  for (const file of plan.files) {
    const target = file.target || path.join(plan.target, file.rel);
    if (!existsFile(target)) {
      problems.push({ rel: file.rel, reason: '目标缺失' });
      continue;
    }
    let sha = '';
    try { sha = sha256File(target); } catch { sha = ''; }
    if (sha !== file.sha256) {
      problems.push({ rel: file.rel, reason: 'sha256 不同' });
      continue;
    }
    files += 1;
    bytes += Number(file.bytes) || 0;
  }
  const sourceNotes = path.join(plan.source, 'notes.jsonl');
  const targetNotes = path.join(plan.target, 'notes.jsonl');
  if (existsFile(sourceNotes)) {
    const sourceLines = lineCount(sourceNotes);
    const targetLines = lineCount(targetNotes);
    if (targetLines !== sourceLines) {
      problems.push({ rel: 'notes.jsonl', reason: `行数不同（源 ${sourceLines} / 目标 ${targetLines}）` });
    }
  }
  const acoustid = path.join(plan.target, 'acoustid-cache.json');
  if (fs.existsSync(acoustid)) {
    const parsed = safeReadJson(acoustid);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      problems.push({ rel: 'acoustid-cache.json', reason: 'JSON 不能解析或不是对象' });
    }
  }
  const expected = plan.expected || MUSIC_EXPECTED;
  return {
    ok: problems.length === 0,
    problems,
    totals: { files, bytes },
    sourceTotals: { files: plan.totals.files, bytes: plan.totals.bytes },
    expected,
    matchesExpected: files === expected.files && bytes === expected.bytes,
  };
}

// ── CLI ────────────────────────────────────────────────────────────────────
function isMain() {
  try {
    return path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

function printPlan(plan) {
  console.log(`音乐数据迁移：${plan.source} → ${plan.target}`);
  for (const file of plan.files) {
    console.log(`  [${file.status}] ${file.rel} (${file.bytes} B)`);
  }
  const t = plan.totals;
  console.log(`合计 ${t.files} 文件 / ${t.bytes} B：复制 ${t.copy} / 跳过 ${t.skip} / 冲突 ${t.conflicts}`);
  const e = plan.expected;
  console.log(t.files === e.files && t.bytes === e.bytes
    ? `符合 P54 期望：${e.files} 文件 / ${e.bytes} B（tags 8 + notes 1）`
    : `注意：本机是 ${t.files} 文件 / ${t.bytes} B（P54 期望 ${e.files} / ${e.bytes}）`);
  if (!plan.sourceExists) console.log('旧根不存在：没有可迁移文件（不会建旧根）');
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const mode = argv.includes('--apply') ? 'apply' : argv.includes('--verify') ? 'verify' : argv.includes('--dry-run') ? 'dry-run' : '';
  if (!mode) {
    console.error('用法：node scripts/migrate-music-data.mjs --dry-run|--apply|--verify [--json]');
    process.exit(2);
  }
  const plan = buildMusicMigrationPlan({ env: process.env });
  if (mode === 'dry-run') {
    if (json) console.log(JSON.stringify({ mode, ...plan, files: plan.files.map((f) => ({ rel: f.rel, bytes: f.bytes, status: f.status })) }));
    else printPlan(plan);
    process.exit(0);
  }
  if (mode === 'apply') {
    const result = applyMusicMigration(plan);
    if (!result.ok) {
      console.error(`❌ 迁移失败：${result.error}`);
      process.exit(1);
    }
    if (json) console.log(JSON.stringify({ mode, copied: result.copied.length, skipped: result.skipped.length, conflicts: result.conflicts.length, manifest: result.manifestPath }));
    else {
      printPlan(plan);
      console.log(`已复制: ${result.copied.length}`);
      console.log(`已跳过: ${result.skipped.length}`);
      console.log(`冲突: ${result.conflicts.length}（不覆盖）`);
      console.log(`清单：${result.manifestPath}`);
    }
    process.exit(0);
  }
  const verified = verifyMusicMigration(plan);
  if (json) console.log(JSON.stringify({ mode, ...verified }));
  else {
    printPlan(plan);
    console.log(`verify：问题 ${verified.problems.length} 个；${verified.totals.files} 文件 / ${verified.totals.bytes} B`
      + (verified.matchesExpected ? '（符合期望）' : ''));
    for (const problem of verified.problems) console.log(`  ❌ ${problem.rel}: ${problem.reason}`);
  }
  process.exit(verified.ok ? 0 : 1);
}

if (isMain()) main();
