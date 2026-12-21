#!/usr/bin/env node
/**
 * P25 数据迁移：旧短时/长时 → 清晰度；0 分 → 数字生命卡；prompt-modules → registry 25。
 *
 * 用法：
 *   node scripts/migrate-p25-memory.mjs             # 只读预演（默认）
 *   node scripts/migrate-p25-memory.mjs --apply     # 备份后写盘
 *   node scripts/migrate-p25-memory.mjs --check     # 检查迁移结果
 *   node scripts/migrate-p25-memory.mjs --restore <备份目录>
 *
 * 安全：--apply 先复制 memory-v2 + prompt-modules 到 data/backups/P25-memory-<时间>/；
 *       不删除长时/关键正文；短时 0 分归档会先备份再移出活动文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths, resolveDataHome } from '../../src/data-home.js';
import {
  memoryV2Paths, readShortTerm, groupShortTermRounds, readShortTermTitles,
  readLongTerm, readLongTermById, readArchivedIds, archiveLongTerm,
  readCriticalIndex,
} from '../../src/memory-v2.js';
import { readPromptModules, promptModulesPath, REGISTRY_VERSION } from './prompt-modules-v38.mjs';
import { initialShortClarity, initialLongClarity } from '../../src/memory-clarity.js';
import {
  putDigitalLifeEntry, listDigitalLife, readDigitalLifeEntry, rebuildDigitalLifeIndex,
  digitalLifeStats,
} from '../../src/memory-digital-life.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = process.env.GENZAI_P25_WORK
  ? path.resolve(process.env.GENZAI_P25_WORK)
  : path.resolve(ROOT, '..', '_work', 'P25');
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
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function copyDir(src, dest) {
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(src, dest, { recursive: true, force: true });
  let n = 0;
  const walk = (dir) => { for (const name of fs.readdirSync(dir)) { const file = path.join(dir, name); const st = fs.statSync(file); if (st.isDirectory()) walk(file); else n += 1; } };
  walk(dest);
  return n;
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
function charTitle(dir, roundId) {
  const titles = readShortTermTitles(dir).entries ?? {};
  return String(titles[roundId]?.title ?? '').slice(0, 80);
}
function removeShortRecords(dir, ids, { now: at = now } = {}) {
  const p = memoryV2Paths(dir);
  const wanted = new Set([...ids].map(String).filter(Boolean));
  if (!wanted.size) return 0;
  const backupDir = path.join(dir, '_work', 'memory-archive-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const stampText = new Date(at).toISOString().replace(/[:.]/g, '-');
  let removed = 0;
  for (const file of [p.short, `${p.short}.1`]) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const kept = [];
    let local = 0;
    for (const line of raw) {
      try { if (wanted.has(String(JSON.parse(line)?.id ?? ''))) { local += 1; continue; } } catch {}
      kept.push(line);
    }
    if (!local) continue;
    fs.writeFileSync(path.join(backupDir, `short-${stampText}-${path.basename(file)}.jsonl`), `${raw.join('\n')}\n`, 'utf8');
    atomicWrite(file, kept.length ? `${kept.join('\n')}\n` : '');
    removed += local;
  }
  return removed;
}

function planCharacter({ id, dir }) {
  const p = memoryV2Paths(dir);
  const records = readShortTerm(dir, { hours: 24 * 365, maxEvents: 5000, now });
  const rounds = groupShortTermRounds(records, { gapMinutes: 30, limit: 0 });
  const short = rounds.map((round) => ({
    id: round.id,
    title: charTitle(dir, round.id),
    startedAt: round.startedAt,
    endedAt: round.endedAt,
    round,
    clarity: initialShortClarity(round.endedAt, now),
  }));
  const archivedIds = new Set(readArchivedIds(dir));
  const longActive = readLongTerm(dir, { limit: 1000, now });
  const long = longActive.map((entry) => ({
    id: entry.id,
    title: entry.title,
    at: entry.at,
    clarity: initialLongClarity(entry.at, now),
  }));
  const archivedLong = [...archivedIds].map((id2) => readLongTermById(dir, id2, { now })).filter(Boolean);
  const critical = readCriticalIndex(dir).entries.length;
  const digital = digitalLifeStats(dir);
  const prompt = readJson(promptModulesPath(dir), null);
  return {
    id, dir,
    short: { total: short.length, zero: short.filter((item) => item.clarity <= 0).length, low: short.filter((item) => item.clarity > 0 && item.clarity <= 5).length, high: short.filter((item) => item.clarity >= 6).length },
    long: { active: long.length, zero: long.filter((item) => item.clarity <= 0).length, low: long.filter((item) => item.clarity > 0 && item.clarity <= 5).length, high: long.filter((item) => item.clarity >= 6).length, archived: archivedLong.length },
    critical,
    digital,
    prompt: { exists: Boolean(prompt), registryVersion: Number(prompt?.registryVersion) || 0, layouts: Object.fromEntries(Object.entries(prompt?.layout ?? {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])) },
    _short: short, _long: long, _archivedLong: archivedLong,
  };
}

function applyCharacter(plan, backupRoot) {
  const { dir, id } = plan;
  const backupDir = path.join(backupRoot, id);
  copyDir(memoryV2Paths(dir).dir, path.join(backupDir, 'memory-v2'));
  try { fs.cpSync(promptModulesPath(dir), path.join(backupDir, 'prompt-modules.json'), { force: true }); } catch {}
  const p = memoryV2Paths(dir);
  const shortValues = {};
  for (const item of plan._short) {
    if (item.clarity > 0) shortValues[item.id] = { value: item.clarity, decayedAt: iso(now), lastReadDay: '' };
    else {
      putDigitalLifeEntry(dir, {
        layer: 'short', id: item.id, title: item.title, at: iso(item.startedAt),
        reason: 'clarity-0', now, data: { round: item.round, title: item.title, clarity: 0 },
      });
      removeShortRecords(dir, new Set((item.round?.messages ?? []).map((message) => message.id)), { now });
    }
  }
  const longValues = {};
  for (const item of plan._long) {
    if (item.clarity > 0) longValues[item.id] = { value: item.clarity, decayedAt: iso(now), lastReadDay: '' };
    else {
      const entry = readLongTermById(dir, item.id, { now });
      if (entry) {
        putDigitalLifeEntry(dir, { layer: 'long', id: entry.id, title: entry.title, at: entry.at, reason: 'clarity-0', now, data: entry });
        archiveLongTerm(dir, entry.id);
      }
    }
  }
  for (const entry of plan._archivedLong) {
    if (readDigitalLifeEntry(dir, entry.id)) continue;
    putDigitalLifeEntry(dir, { layer: 'long', id: entry.id, title: entry.title, at: entry.at, reason: 'owner', now, data: entry });
  }
  atomicWrite(p.clarity, `${JSON.stringify({ version: 1, updatedAt: iso(now), short: shortValues, long: longValues }, null, 2)}\n`);

  // prompt-modules：读时已经迁移到 registry 25；这里把迁移结果写回。
  if (fs.existsSync(promptModulesPath(dir))) {
    const store = readPromptModules(dir);
    atomicWrite(promptModulesPath(dir), `${JSON.stringify(store, null, 2)}\n`);
  }
  atomicWrite(path.join(p.dir, 'p25-migration.json'), `${JSON.stringify({
    version: 1, appliedAt: iso(now), shortRounds: plan.short.total, shortZero: plan.short.zero,
    longActive: plan.long.active, longZero: plan.long.zero, archivedLong: plan.long.archived,
    critical: plan.critical,
  }, null, 2)}\n`);
  return plan;
}

function restoreFrom(backupRoot) {
  if (!backupRoot || !fs.existsSync(backupRoot)) return { ok: false, error: '备份目录不存在' };
  const chars = listCharacters();
  let restored = 0;
  for (const { id, dir } of chars) {
    const src = path.join(backupRoot, id);
    if (!fs.existsSync(src)) continue;
    const mem = path.join(src, 'memory-v2');
    if (fs.existsSync(mem)) {
      fs.rmSync(memoryV2Paths(dir).dir, { recursive: true, force: true });
      fs.cpSync(mem, memoryV2Paths(dir).dir, { recursive: true });
    }
    const pm = path.join(src, 'prompt-modules.json');
    if (fs.existsSync(pm)) fs.cpSync(pm, promptModulesPath(dir), { force: true });
    restored += 1;
  }
  return { ok: true, restored, backupRoot };
}

function checkCharacters() {
  const out = [];
  for (const { id, dir } of listCharacters()) {
    const p = memoryV2Paths(dir);
    const clarity = readJson(p.clarity, null);
    const marker = readJson(path.join(p.dir, 'p25-migration.json'), null);
    const prompt = readJson(promptModulesPath(dir), null);
    const digital = digitalLifeStats(dir);
    const problems = [];
    if (!marker) problems.push('缺少 p25-migration.json');
    if (!clarity || !clarity.short || !clarity.long) problems.push('clarity.json 缺失/格式不对');
    if (Number(prompt?.registryVersion) !== REGISTRY_VERSION) problems.push(`prompt-modules registryVersion=${prompt?.registryVersion ?? 'none'}`);
    out.push({ id, ok: problems.length === 0, problems, digital, marker: marker?.appliedAt || '' });
  }
  return out;
}

fs.mkdirSync(WORK, { recursive: true });
if (mode === 'restore') {
  const result = restoreFrom(restoreDir);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
if (mode === 'check') {
  const rows = checkCharacters();
  const bad = rows.filter((row) => !row.ok);
  console.log(JSON.stringify({ ok: bad.length === 0, rows }, null, 2));
  process.exit(bad.length ? 1 : 0);
}

const plans = listCharacters().map(planCharacter);
if (mode === 'dry-run') {
  const report = {
    mode, at: iso(now), dataHome: data.home, backups: BACKUPS,
    characters: plans.map(({ _short, _long, _archivedLong, ...rest }) => rest),
  };
  fs.writeFileSync(path.join(WORK, 'migration-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  const lines = ['# P25 迁移预演', '', `- at: ${report.at}`, `- data: ${report.dataHome}`, ''];
  for (const row of report.characters) {
    lines.push(`## ${row.id}`, '', `- 短时：${row.short.total} 轮；0 分 ${row.short.zero}，1–5 ${row.short.low}，6–10 ${row.short.high}`, `- 长时：可见 ${row.long.active}；0 分 ${row.long.zero}，1–5 ${row.long.low}，6–10 ${row.long.high}；已归档 ${row.long.archived}`, `- 关键：${row.critical}；数字生命卡现有 ${row.digital.total}`, `- prompt：registry ${row.prompt.registryVersion}；布局 ${JSON.stringify(row.prompt.layouts)}`, '');
  }
  fs.writeFileSync(path.join(WORK, 'migration-report.md'), `${lines.join('\n')}\n`);
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

if (mode === 'apply') {
  const backupRoot = path.join(BACKUPS, `P25-memory-${stamp}`);
  fs.mkdirSync(backupRoot, { recursive: true });
  const applied = plans.map((plan) => applyCharacter(plan, backupRoot));
  const result = {
    ok: true, at: iso(now), backup: backupRoot,
    characters: applied.map(({ _short, _long, _archivedLong, ...rest }) => rest),
  };
  fs.writeFileSync(path.join(WORK, 'migration-applied.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}
