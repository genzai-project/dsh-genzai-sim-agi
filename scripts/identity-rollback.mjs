#!/usr/bin/env node
/**
 * P60-R8：运行身份回滚（**默认 dry-run，只打印不写盘**）。
 *
 * 背景：`fleet.json.foregroundId` 是真源，`current.json` 是镜像。一次性迁移会以前台为准
 * 把 current.json 写回前台（写前备份 `data/backups/current-<ts>.json`）。
 * 如果迁移后想退回去：本脚本把两个指针**一起**指回备份里的角色，避免回滚后又出现
 * 「fleet 与 current 各说一套」。
 *
 * 用法（在项目根执行）：
 *   node scripts/identity-rollback.mjs                       # 取最新 current-*.json，dry-run
 *   node scripts/identity-rollback.mjs --from <备份文件>      # 指定 current-*.json / fleet-*.json
 *   node scripts/identity-rollback.mjs --data-home <目录>     # 换数据根（测试用；默认按 data-home 解析）
 *   node scripts/identity-rollback.mjs --apply               # 真写（写前再备份两份）
 *   node scripts/identity-rollback.mjs --json                # 机器可读输出（一行 JSON）
 *
 * 安全边界：只写 `current.json` 与 `state/fleet.json` 两份小 JSON；写前各备份一份到
 * `data/backups/*-rollback-<ts>.json`；不碰 `data/` 其它文件；不启动/停止任何进程。
 *
 * @ai 改这个文件前：① 默认必须是 dry-run；② 两个指针必须一起写回同一个 id；
 *     ③ 备份失败就不写；④ 不输出用户令牌/路径以外的隐私。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function fail(message) {
  console.error(`❌ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { apply: false, json: false, from: '', dataHome: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--apply') out.apply = true;
    else if (arg === '--dry-run') out.apply = false;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--from') out.from = String(argv[++i] ?? '').trim();
    else if (arg.startsWith('--from=')) out.from = arg.slice('--from='.length).trim();
    else if (arg === '--data-home') out.dataHome = String(argv[++i] ?? '').trim();
    else if (arg.startsWith('--data-home=')) out.dataHome = arg.slice('--data-home='.length).trim();
    else fail(`未知参数：${arg}（支持 --from/--data-home/--apply/--json/--dry-run）`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log('用法：node scripts/identity-rollback.mjs [--from <备份>] [--data-home <目录>] [--apply] [--json]');
  process.exit(0);
}
// `--data-home` 必须在 import 数据层之前生效（character-persona 在模块加载时解析一次数据根）。
if (args.dataHome) {
  const resolved = path.resolve(args.dataHome);
  if (!fs.existsSync(resolved)) fail(`--data-home 不存在：${resolved}`);
  process.env.GENZAI_DATA_HOME = resolved;
}

const { resolveDataHome, dataPaths } = await import('../src/data-home.js');
const { CURRENT_FILE, readManifest } = await import('../src/character-persona.js');

const PATHS = dataPaths(resolveDataHome());
const FLEET_FILE = path.join(PATHS.state, 'fleet.json');
const BACKUP_DIR = PATHS.backups;

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function stamp(at = Date.now()) {
  return new Date(at).toISOString().replace(/[:.]/g, '-');
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function backupFile(file, prefix) {
  if (!fs.existsSync(file)) return { ok: true, skipped: true, path: '' };
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    let target = path.join(BACKUP_DIR, `${prefix}-rollback-${stamp()}.json`);
    if (fs.existsSync(target)) target = path.join(BACKUP_DIR, `${prefix}-rollback-${stamp()}-${process.pid}.json`);
    fs.copyFileSync(file, target);
    return { ok: true, path: target };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

function newestMigrationBackup() {
  try {
    const items = fs.readdirSync(BACKUP_DIR)
      .filter((name) => /^current-.*\.json$/.test(name) && !/^current-rollback-/.test(name))
      .map((name) => ({ name, at: (() => { try { return fs.statSync(path.join(BACKUP_DIR, name)).mtimeMs; } catch { return 0; } })() }))
      .sort((a, b) => b.at - a.at);
    return items[0] ? path.join(BACKUP_DIR, items[0].name) : '';
  } catch {
    return '';
  }
}

// ── 选定来源与目标 id ─────────────────────────────────────────────────────
let source = args.from ? path.resolve(args.from) : newestMigrationBackup();
if (!source) {
  fail('没找到可回滚的备份。请用 --from 指定 `data/backups/current-<ts>.json` 或 `fleet-<ts>.json`。');
}
if (!fs.existsSync(source)) fail(`备份文件不存在：${source}`);
const sourceDoc = readJson(source, null);
if (!sourceDoc || typeof sourceDoc !== 'object') fail(`备份不是合法 JSON：${source}`);
const targetId = String(sourceDoc.id ?? sourceDoc.foregroundId ?? '').trim();
if (!targetId) fail(`备份里没有 id/foregroundId：${source}`);

const manifest = readManifest(targetId);
if (!manifest) fail(`备份指向的角色不存在（可能已归档）：${targetId}`);

const currentRaw = readJson(CURRENT_FILE, {}) ?? {};
const fleetRaw = readJson(FLEET_FILE, null);
const at = Date.now();
const nowIso = new Date(at).toISOString();

// ── 计划写回的两个值 ─────────────────────────────────────────────────────
const nextCurrent = {
  version: 1,
  id: targetId,
  name: String(manifest.name ?? targetId),
  epoch: Number(sourceDoc.epoch ?? currentRaw.epoch) || 1,
  dir: String(manifest.dir ?? currentRaw.dir ?? ''),
  switchedAt: nowIso,
};
if (!nextCurrent.dir) {
  try {
    const { characterPaths } = await import('../src/character-persona.js');
    nextCurrent.dir = characterPaths(targetId).dir;
  } catch {}
}

const baseFleet = fleetRaw && typeof fleetRaw === 'object' && !Array.isArray(fleetRaw)
  ? { ...fleetRaw }
  : { version: 1, maxConcurrent: 3, characters: {} };
const characters = baseFleet.characters && typeof baseFleet.characters === 'object' && !Array.isArray(baseFleet.characters)
  ? { ...baseFleet.characters }
  : {};
const previousEntry = characters[targetId] && typeof characters[targetId] === 'object' ? characters[targetId] : {};
characters[targetId] = {
  heartbeatMs: Number(previousEntry.heartbeatMs) || 300000,
  lastTickAt: Number(previousEntry.lastTickAt) || 0,
  lastError: String(previousEntry.lastError ?? ''),
  cost: previousEntry.cost && typeof previousEntry.cost === 'object'
    ? previousEntry.cost : { cny: 0, tokens: 0, day: '' },
  ...previousEntry,
  enabled: true,
};
const maxConcurrent = Math.round(Number(baseFleet.maxConcurrent));
const nextFleet = {
  version: 1,
  updatedAt: nowIso,
  foregroundId: targetId,
  maxConcurrent: Number.isFinite(maxConcurrent) && maxConcurrent >= 1 && maxConcurrent <= 9 ? maxConcurrent : 3,
  characters,
};

const result = {
  mode: args.apply ? 'apply' : 'dry-run',
  from: source,
  targetId,
  currentFile: CURRENT_FILE,
  fleetFile: FLEET_FILE,
  current: nextCurrent,
  fleet: nextFleet,
  backups: [],
};

if (!args.apply) {
  if (args.json) {
    console.log(JSON.stringify(result));
  } else {
    console.log(`将写回 current.json：${JSON.stringify(nextCurrent)}`);
    console.log(`将写回 state/fleet.json：foregroundId = ${targetId}；characters["${targetId}"].enabled = true`);
    console.log('（dry-run：只打印不写；加 --apply 才写）');
    console.log(`来源：${source}`);
  }
  process.exit(0);
}

// ── apply：写前再各备份一份，再原子写两份 ────────────────────────────────
const currentBackup = backupFile(CURRENT_FILE, 'current');
if (!currentBackup.ok) fail(`写前备份 current.json 失败：${currentBackup.error}`);
const fleetBackup = backupFile(FLEET_FILE, 'fleet');
if (!fleetBackup.ok) fail(`写前备份 fleet.json 失败：${fleetBackup.error}`);
result.backups = [currentBackup.path, fleetBackup.path].filter(Boolean);
try {
  atomicWrite(CURRENT_FILE, nextCurrent);
  atomicWrite(FLEET_FILE, nextFleet);
} catch (error) {
  fail(`回滚写入失败（备份在 ${result.backups.join('、') || '无'}）：${String(error?.message ?? error)}`);
}
result.applied = true;
if (args.json) {
  console.log(JSON.stringify(result));
} else {
  console.log(`✅ 已回滚运行身份：两个指针都指回 ${targetId}（${String(manifest.name ?? '')}）`);
  console.log(`   current.json ← ${CURRENT_FILE}`);
  console.log(`   state/fleet.json.foregroundId ← ${targetId}`);
  console.log(`   写前备份：${result.backups.join('、') || '（原文件不存在，跳过）'}`);
}
