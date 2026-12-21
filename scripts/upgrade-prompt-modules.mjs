#!/usr/bin/env node
/**
 * @file scripts/upgrade-prompt-modules.mjs
 * @role P55-R10/R10c 离线迁移：把单个角色目录的 prompt-modules.json 从 v6–v38 升到 registry 39。
 * @usage node scripts/upgrade-prompt-modules.mjs --dir <角色目录> [--dry-run|--apply|--verify]
 * @note 只读/只写该目录的 prompt-modules.json；不联网、不读角色卡/记忆/配置。
 *       <30 先走 scripts/legacy 旧链到 38（临时目录），再走 30→39；失败不改原文件。
 *       写前留 prompt-modules.pre-p55.bak。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  migratePromptModules, promptModulesPath, REGISTRY_VERSION,
} from '../src/prompt-modules.js';
import { migrateLegacyStore } from './legacy/prompt-migrations-v6-v38.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name) {
  for (let i = 0; i < process.argv.length; i += 1) {
    const item = process.argv[i];
    if (item === `--${name}`) {
      const next = process.argv[i + 1];
      return next && !next.startsWith('--') ? next : 'yes';
    }
    if (item.startsWith(`--${name}=`)) return item.slice(item.indexOf('=') + 1);
  }
  return '';
}

function usage() {
  console.log('用法：node scripts/upgrade-prompt-modules.mjs --dir <角色目录> [--dry-run|--apply|--verify]');
  console.log('  --dry-run  默认；只算 diff，不写目标目录');
  console.log('  --apply    备份到 prompt-modules.pre-p55.bak 后写入 registry 39');
  console.log('  --verify   只检查当前版本/能否升级，不写目标目录');
}

/** 旧 store：临时目录跑旧链到 38，再跑 30→39，返回最终 store（不碰目标文件）。 */
function upgradeLegacy(raw) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-legacy-upgrade-'));
  try {
    const legacy = migrateLegacyStore(raw);
    fs.writeFileSync(path.join(tmp, 'prompt-modules.json'), `${JSON.stringify(legacy, null, 2)}\n`, 'utf8');
    const result = migratePromptModules(tmp, { dryRun: false });
    if (!result.ok) return { ok: false, result };
    const store = JSON.parse(fs.readFileSync(path.join(tmp, 'prompt-modules.json'), 'utf8'));
    return { ok: true, result, store, from: Number(raw.registryVersion) || 0 };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function writeTarget(file, store) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function diffOf(raw, store) {
  const layoutAdded = {};
  const layoutRemoved = {};
  for (const platform of Object.keys(store.layout ?? {})) {
    const before = new Set(Array.isArray(raw.layout?.[platform]) ? raw.layout[platform] : []);
    const after = new Set(store.layout[platform] ?? []);
    layoutAdded[platform] = (store.layout[platform] ?? []).filter((id) => !before.has(id));
    layoutRemoved[platform] = [...before].filter((id) => !after.has(id));
  }
  return { layoutAdded, layoutRemoved };
}

function main() {
  const dirArg = String(arg('dir') || '').trim();
  if (!dirArg) { usage(); process.exitCode = 2; return; }
  const dir = path.resolve(ROOT, dirArg);
  const file = promptModulesPath(dir);
  if (!fs.existsSync(file)) {
    console.error(`没有 prompt-modules.json：${file}`);
    process.exitCode = 1;
    return;
  }
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    console.error(`读不了 ${file}：${error.message}`);
    process.exitCode = 1;
    return;
  }
  const from = Number(raw.registryVersion) || 0;
  const verify = arg('verify') !== '';
  const apply = arg('apply') !== '';
  if (verify) {
    if (from >= REGISTRY_VERSION) {
      console.log(JSON.stringify({ ok: true, file, from, to: REGISTRY_VERSION, state: 'already' }, null, 2));
      return;
    }
    if (from >= 30) {
      console.log(JSON.stringify({ ok: true, file, from, to: REGISTRY_VERSION, state: 'upgradable' }, null, 2));
      return;
    }
    const legacy = upgradeLegacy(raw);
    console.log(JSON.stringify({
      ok: legacy.ok,
      file,
      from,
      to: REGISTRY_VERSION,
      state: legacy.ok ? 'legacy-upgradable' : 'legacy-failed',
      ...(legacy.ok ? {} : { error: legacy.result?.error, hint: legacy.result?.hint }),
    }, null, 2));
    if (!legacy.ok) process.exitCode = 1;
    return;
  }

  if (from < 30) {
    const legacy = upgradeLegacy(raw);
    if (!legacy.ok) {
      console.log(JSON.stringify(legacy.result, null, 2));
      process.exitCode = 1;
      return;
    }
    const diff = diffOf(raw, legacy.store);
    console.log(JSON.stringify({ ok: true, legacy: true, from, to: REGISTRY_VERSION, ...diff }, null, 2));
    if (!apply) { console.log('（dry-run：未写目标；确认后加 --apply）'); return; }
    const bak = `${file}.pre-p55.bak`;
    if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
    writeTarget(file, legacy.store);
    console.log(`已写入 ${file}（registry ${REGISTRY_VERSION}），备份 ${bak}`);
    return;
  }

  if (apply) {
    const bak = `${file}.pre-p55.bak`;
    if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
    console.log(`备份：${bak}`);
  }
  const result = migratePromptModules(dir, { dryRun: !apply });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) { process.exitCode = 1; return; }
  if (!apply) console.log('（dry-run：未写盘；确认后加 --apply）');
}

main();
