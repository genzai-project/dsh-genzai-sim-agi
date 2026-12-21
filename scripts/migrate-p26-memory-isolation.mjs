#!/usr/bin/env node
/**
 * P26 数据迁移：prompt-modules registry 26（删 QQ↔B站 经历段、工作去记忆清单）+ 空范围检查。
 *
 * 用法：
 *   node scripts/migrate-p26-memory-isolation.mjs             # 只读预演（默认）
 *   node scripts/migrate-p26-memory-isolation.mjs --apply     # 备份后写盘
 *   node scripts/migrate-p26-memory-isolation.mjs --check     # 检查迁移结果
 *   node scripts/migrate-p26-memory-isolation.mjs --restore <备份目录>
 *
 * 安全：不迁移/不删任何记忆正文；--apply 只写 prompt-modules.json（先备份到 data/backups/P26-memory-<时间>/）。
 *       空范围记忆 >0 时只报告并停，不自动归到主人私聊。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths, resolveDataHome } from '../src/data-home.js';
import { readPromptModules, promptModulesPath, REGISTRY_VERSION, DEFAULT_LAYOUTS } from '../src/prompt-modules.js';
import { readLongTerm, readCriticalIndex } from '../src/memory-v2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const mode = args.includes('--apply') ? 'apply' : args.includes('--check') ? 'check' : args.includes('--restore') ? 'restore' : 'dry-run';
const restoreIndex = args.indexOf('--restore');
const restoreDir = restoreIndex >= 0 ? String(args[restoreIndex + 1] ?? '').trim() : '';
const now = Date.now();
const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
const data = dataPaths(resolveDataHome());
const CHARS = data.characters;
const BACKUPS = data.backups;

function iso(ms = now) { return new Date(Number(ms) || Date.now()).toISOString(); }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}
function listCharacters() {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(CHARS, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name); } catch {}
  for (const id of names) {
    const dir = path.join(CHARS, id);
    if (!fs.existsSync(path.join(dir, 'character.json'))) continue;
    out.push({ id, dir });
  }
  return out;
}
function backupTo(dest, dir) {
  const file = promptModulesPath(dir);
  if (!fs.existsSync(file)) return '';
  fs.mkdirSync(dest, { recursive: true });
  const target = path.join(dest, 'prompt-modules.json');
  fs.copyFileSync(file, target);
  return target;
}
function emptyScopeRows(dir) {
  const rows = [];
  for (const entry of readLongTerm(dir, { limit: 2000 })) {
    if (!String(entry.scope ?? '').trim()) rows.push({ layer: 'long', id: entry.id, title: entry.title || '' });
  }
  for (const entry of readCriticalIndex(dir).entries ?? []) {
    if (!String(entry.scope ?? '').trim()) rows.push({ layer: 'critical', id: entry.id, title: entry.title || '' });
  }
  return rows;
}
function planOne({ id, dir }) {
  const before = readJson(promptModulesPath(dir), null) ?? {};
  const after = readPromptModules(dir);
  const removed = ['qq-bili-memory', 'bili-qq-memory'].filter((segment) => (before.segments ?? {})[segment] || (before.defaults ?? {})[segment]);
  const beforeLayouts = Object.fromEntries(Object.entries(before.layout ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0]));
  const afterLayouts = Object.fromEntries(Object.entries(after.layout ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0]));
  const empty = emptyScopeRows(dir);
  return {
    id,
    dir,
    beforeRegistry: Number(before.registryVersion) || 0,
    afterRegistry: Number(after.registryVersion) || 0,
    beforeLayouts,
    afterLayouts,
    removedSegments: removed,
    empty,
    promptFile: promptModulesPath(dir),
  };
}
function printPlan(rows) {
  for (const row of rows) {
    console.log(`## ${row.id}`);
    console.log(`- registry：${row.beforeRegistry} → ${row.afterRegistry}（目标 ${REGISTRY_VERSION}）`);
    console.log(`- 布局：${JSON.stringify(row.beforeLayouts)} → ${JSON.stringify(row.afterLayouts)}`);
    console.log(`- 退役段覆盖：${row.removedSegments.length ? row.removedSegments.join('、') : '无'}`);
    console.log(`- 空范围记忆：${row.empty.length ? `${row.empty.length} 条（会停下，不自动迁移）` : '0 条'}`);
    if (row.empty.length) {
      for (const item of row.empty.slice(0, 10)) console.log(`  · ${item.layer} ${item.id} ${item.title}`);
    }
  }
}
function checkRows(rows) {
  const problems = [];
  for (const row of rows) {
    if (row.afterRegistry !== REGISTRY_VERSION) problems.push(`${row.id}: registry ${row.afterRegistry} != ${REGISTRY_VERSION}`);
    if (row.afterLayouts.work === undefined) problems.push(`${row.id}: 工作布局缺失`);
    const after = readPromptModules(row.dir);
    const work = after.layout?.work ?? [];
    if (work.includes('memory-digest')) problems.push(`${row.id}: 工作布局仍含 memory-digest`);
    const qq = after.layout?.qq ?? [];
    const bili = after.layout?.bili ?? [];
    if (qq.includes('qq-bili-memory')) problems.push(`${row.id}: QQ 仍含 qq-bili-memory`);
    if (bili.includes('bili-qq-memory')) problems.push(`${row.id}: B站 仍含 bili-qq-memory`);
    for (const id of ['qq-bili-memory', 'bili-qq-memory']) {
      if (after.segments?.[id] || after.defaults?.[id]) problems.push(`${row.id}: 退役段仍存在 ${id}`);
    }
    const materials = String(after.segments?.['bili-materials']?.body ?? '');
    if (/bili-(?:memory-card|qq-memory)|bili-alignmentbili-orchestrator/.test(materials)) {
      problems.push(`${row.id}: bili-materials 仍指向退役段`);
    }
    if (row.empty.length) problems.push(`${row.id}: 仍有 ${row.empty.length} 条空范围记忆，先决定归到哪里`);
  }
  return problems;
}

if (mode === 'restore') {
  if (!restoreDir || !fs.existsSync(restoreDir)) {
    console.error('用法：--restore <备份目录>');
    process.exit(2);
  }
  let restored = 0;
  for (const { id, dir } of listCharacters()) {
    const src = path.join(restoreDir, 'prompt-modules.json');
    if (!fs.existsSync(src)) continue;
    atomicWrite(promptModulesPath(dir), fs.readFileSync(src, 'utf8'));
    restored += 1;
    console.log(`restored ${id}`);
  }
  console.log(`restore 完成：${restored} 个角色`);
  process.exit(0);
}

const chars = listCharacters();
const rows = chars.map(planOne);
console.log(`P26 记忆隔离迁移（${mode}）`);
console.log(`数据根：${data.home}`);
printPlan(rows);

if (mode === 'check') {
  const problems = checkRows(rows);
  if (problems.length) {
    console.error('\n❌ check 问题：');
    for (const p of problems) console.error(`- ${p}`);
    process.exit(1);
  }
  console.log('\n✅ check 通过：registry 26、工作无记忆清单、无 QQ↔B站 经历段、空范围 0');
  process.exit(0);
}

if (mode === 'apply') {
  const blocked = rows.filter((row) => row.empty.length > 0);
  if (blocked.length) {
    console.error('\n❌ 有空范围记忆，--apply 已停止（不会自动归类）：');
    for (const row of blocked) console.error(`- ${row.id}: ${row.empty.length} 条`);
    process.exit(1);
  }
  const backupDir = path.join(BACKUPS, `P26-memory-${stamp}`);
  let wrote = 0;
  for (const row of rows) {
    backupTo(backupDir, row.dir);
    const store = readPromptModules(row.dir);
    atomicWrite(row.promptFile, `${JSON.stringify(store, null, 2)}\n`);
    wrote += 1;
    console.log(`wrote ${row.id} → registry ${store.registryVersion}`);
  }
  console.log(`\n✅ apply 完成：${wrote} 个角色；备份 ${backupDir}`);
  process.exit(0);
}

console.log('\n（dry-run）没有写盘。确认后跑 --apply；应用前会备份到 data/backups/P26-memory-<时间>/。');
console.log(`默认工作布局：${DEFAULT_LAYOUTS.work.length} 段（不含 memory-digest）`);
