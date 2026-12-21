#!/usr/bin/env node
/**
 * @file scripts/backfill-paint-owner.mjs
 * @role P59-R14：旧画画作品的归属回填（默认 dry-run；`--apply` 才写）
 * @exports （无；命令行脚本）
 * @depends node:fs/node:path、../src/data-home.js、../src/paint-owner-backfill.js
 * @note 只加字段：library.json 条目的 characterId / ownerUnassigned，以及**已有 sidecar**的同名字段。
 *       名字唯一匹配才填；匹配不到/重名 → 留空并标 ownerUnassigned:true；已有 characterId 不动。
 *       `--apply` 前把 library.json 与要改的 sidecar 备份到 `<数据根>/backups/paint-owner-<stamp>/`。
 *       幂等：同一份数据第二次跑 0 改动。
 * @ai 改这里前：① 默认必须是 dry-run；② 不许覆盖已有 characterId；③ 不许按「当前角色」兜底；
 *     ④ 备份失败就不写；⑤ 只动 `<数据根>/paint/library.json` 与成片 sidecar。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDataHome } from '../src/data-home.js';
import { planPaintOwnerBackfill } from '../src/paint-owner-backfill.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const opts = { apply: false, json: false, data: '', library: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] ?? '');
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--dry-run') opts.apply = false;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--data') { opts.data = String(argv[i + 1] ?? '').trim(); i += 1; }
    else if (arg === '--library') { opts.library = String(argv[i + 1] ?? '').trim(); i += 1; }
    else if (arg.startsWith('--data=')) opts.data = arg.slice('--data='.length).trim();
    else if (arg.startsWith('--library=')) opts.library = arg.slice('--library='.length).trim();
  }
  return opts;
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 只读角色名册（`<data>/characters/<id>/character.json`）；目录不存在就空。 */
function readCharacters(charactersRoot) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(charactersRoot); } catch { return out; }
  for (const name of names) {
    const dir = path.join(charactersRoot, name);
    let stat = null;
    try { stat = fs.statSync(dir); } catch { stat = null; }
    if (!stat || !stat.isDirectory()) continue;
    const manifest = readJsonSafe(path.join(dir, 'character.json'));
    if (!manifest) continue;
    out.push({ id: String(manifest.id || name), name: String(manifest.name || name) });
  }
  return out;
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function printHelp() {
  console.log(`用法：node scripts/backfill-paint-owner.mjs [--apply] [--json] [--data <数据根>] [--library <library.json>]

  默认 dry-run：只打印会改几条，不写盘。
  --apply：先备份 data/paint/library.json 与要改的 sidecar，再写 characterId / ownerUnassigned。
  规则：角色名唯一匹配才填；匹配不到/重名 → 未归属；已有 characterId 不动；幂等。`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { printHelp(); return 0; }
  const dataHome = opts.data
    ? path.resolve(opts.data)
    : (() => { try { return resolveDataHome().home; } catch { return path.resolve(HERE, '..', 'data'); } })();
  const libraryFile = opts.library ? path.resolve(opts.library) : path.join(dataHome, 'paint', 'library.json');
  const charactersRoot = path.join(dataHome, 'characters');
  const library = readJsonSafe(libraryFile);
  if (!library || !Array.isArray(library.items)) {
    console.error(`✗ 读不到作品库（${libraryFile}）；先打开一次画画页生成索引，或检查 --data/--library`);
    return 1;
  }
  const characters = readCharacters(charactersRoot);
  const plan = planPaintOwnerBackfill({ items: library.items, characters });
  const summary = {
    mode: opts.apply ? 'apply' : 'dry-run',
    dataHome,
    libraryFile,
    characters: characters.length,
    ...plan.stats,
    changes: plan.changes.length,
  };
  if (opts.json) console.log(JSON.stringify({ ok: true, ...summary, items: plan.changes.slice(0, 50) }, null, 2));
  else {
    console.log(`[paint-owner] ${summary.mode} · 作品 ${summary.total} 条 · 角色 ${summary.characters} 个`);
    console.log(`  可填 characterId：${plan.stats.assigned} 条 · 未归属：${plan.stats.unassigned} 条 · 重名：${plan.stats.ambiguous} 条 · 不动：${plan.stats.unchanged} 条`);
    for (const change of plan.changes.slice(0, 20)) {
      const label = change.characterId ? `→ ${change.characterId}` : '（留空，未归属）';
      console.log(`  ${change.name || '(无角色名)'} ${label}  [${change.reason}]`);
    }
    if (plan.changes.length > 20) console.log(`  …还有 ${plan.changes.length - 20} 条`);
  }
  if (!opts.apply || plan.changes.length === 0) {
    if (!opts.apply && plan.changes.length && !opts.json) console.log('（dry-run：没有写盘；确认后加 --apply）');
    return 0;
  }

  const backupDir = path.join(dataHome, 'backups', `paint-owner-${stamp()}`);
  try {
    fs.mkdirSync(path.join(backupDir, 'sidecars'), { recursive: true });
    fs.copyFileSync(libraryFile, path.join(backupDir, 'library.json'));
  } catch (error) {
    console.error(`✗ 备份失败，未写入：${String(error?.message ?? error)}`);
    return 1;
  }

  let sidecars = 0;
  for (let i = 0; i < plan.changes.length; i += 1) {
    const change = plan.changes[i];
    const file = String(change.path || '').trim();
    if (!file) continue;
    const sidecarFile = `${file}.json`;
    const sidecar = readJsonSafe(sidecarFile);
    if (!sidecar) continue; // 缺 sidecar 的孤儿只写 library.json（不新造文件）
    try {
      fs.copyFileSync(sidecarFile, path.join(backupDir, 'sidecars', `${String(i).padStart(4, '0')}-${path.basename(sidecarFile)}`));
    } catch (error) {
      console.error(`✗ 备份 sidecar 失败，未写入：${String(error?.message ?? error)}`);
      return 1;
    }
    const next = { ...sidecar };
    if (change.characterId) next.characterId = change.characterId;
    if (change.characterId) delete next.ownerUnassigned;
    else next.ownerUnassigned = true;
    writeJsonAtomic(sidecarFile, next);
    sidecars += 1;
  }

  writeJsonAtomic(libraryFile, {
    ...library,
    version: Number(library.version) || 1,
    updatedAt: new Date().toISOString(),
    items: plan.items,
  });
  if (!opts.json) console.log(`[paint-owner] 已写入：library.json + ${sidecars} 个 sidecar；备份 ${backupDir}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then((code) => process.exit(code)).catch((error) => {
    console.error(`✗ backfill-paint-owner 失败：${String(error?.message ?? error)}`);
    process.exit(1);
  });
}

export { main };
