#!/usr/bin/env node
/**
 * migrate-p27-skills.mjs —— 技巧库 v3 → v4（书号 / 读者 / 标签 / 书单）
 *
 * 默认只预演（dry-run），不动任何文件；`--apply` 才写，写前自动备份。
 *
 * 用法：
 *   node scripts/migrate-p27-skills.mjs                    # 预演全部角色
 *   node scripts/migrate-p27-skills.mjs --character <id>   # 只预演一个角色
 *   node scripts/migrate-p27-skills.mjs --apply            # 真写（先备份）
 *   node scripts/migrate-p27-skills.mjs --check            # 校验已是 v4
 *   node scripts/migrate-p27-skills.mjs --json
 *
 * 迁移只改索引/元数据/书单，不改正文 `.md` / 程序 `main.js` / 语言模式示例。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths } from '../src/data-home.js';
import { characterPaths } from '../src/character-persona.js';
import {
  SKILLS_VERSION, skillsPaths, normalizeSkillsIndex, writeSkillsIndex,
  readSkillMeta,
} from '../src/skills.js';
import { assignSkillNumbers, readSkillNumbers as readNumbers } from '../src/skill-numbers.js';
import { seedShelves, readSkillShelves, writeSkillShelves, SKILL_SHELF_CHANNELS } from '../src/skill-shelves.js';
import { SKILL_READERS } from '../src/skill-permissions.js';
import { functionTagsFor } from '../src/skill-tags.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 测试/预演可以换备份根，避免写真实 _work。 */
const BACKUP_ROOT = String(process.env.GENZAI_P27_BACKUP_ROOT ?? '').trim() || path.join(ROOT, '..', '_work');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const CHECK = args.includes('--check');
const JSON_OUT = args.includes('--json');
const charIndex = args.indexOf('--character');
const ONLY = charIndex >= 0 ? String(args[charIndex + 1] ?? '').trim() : '';

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function listCharacters() {
  const charsDir = dataPaths().characters;
  if (!fs.existsSync(charsDir)) return [];
  return fs.readdirSync(charsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((id) => !ONLY || id === ONLY);
}

function stampName() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function backupSkills(characterDir, id, stamp) {
  const src = path.join(characterDir, 'skills');
  if (!fs.existsSync(src)) return [];
  const targets = [
    path.join(BACKUP_ROOT, `P27-backup-${stamp}`, id, 'skills'),
    path.join(dataPaths().backups, `P27-skills-${stamp}`, id, 'skills'),
  ];
  const written = [];
  for (const target of targets) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.cpSync(src, target, { recursive: true });
      written.push(target);
    } catch (error) {
      written.push(`FAILED ${target}: ${error?.message ?? error}`);
    }
  }
  return written;
}

/** 纯计算：读 v3/v4 原始索引，算出 v4 结果（不写盘）。 */
function planOne(id) {
  const paths = characterPaths(id);
  const sp = skillsPaths(paths.dir);
  const raw = readJson(sp.index, null);
  const numbers = readNumbers(sp.dir);
  const meta = readSkillMeta(paths.dir).entries;
  const base = normalizeSkillsIndex(raw ?? { version: 3, entries: [] });
  const assigned = assignSkillNumbers(base.entries, numbers);
  const index = { ...base, entries: assigned.entries, nextNo: assigned.store.nextNo };
  let shelves = null;
  let shelvesSource = 'keep';
  if (!fs.existsSync(sp.shelves)) {
    shelves = seedShelves(index.entries, { limit: 5 });
    shelvesSource = 'seed';
  } else {
    shelves = readSkillShelves(sp.dir);
    shelvesSource = 'keep';
  }
  return { id, paths, sp, raw, meta, base, index, numbers: assigned.store, shelves, shelvesSource, changed: assigned.changed || !raw || Number(raw.version) < SKILLS_VERSION };
}

function applyOne(plan) {
  const stamp = stampName();
  const backups = backupSkills(plan.paths.dir, plan.id, stamp);
  const written = writeSkillsIndex(plan.paths.dir, plan.index);
  // 程序技巧的 skill.json 同步书号/读者/标签（正文/代码不动）。
  for (const entry of written.entries) {
    if (!entry.program) continue;
    const metaFile = path.join(plan.sp.dir, entry.id, 'skill.json');
    const meta = readJson(metaFile, null);
    if (!meta) continue;
    writeJson(metaFile, {
      ...meta,
      no: entry.no,
      readers: entry.readers,
      scope: entry.scope,
      tags: entry.tags,
      createdBy: entry.createdBy,
      approvedBy: entry.approvedBy,
      approvedAt: entry.approvedAt,
      source: entry.source,
      updatedAt: entry.updatedAt,
    });
  }
  if (plan.shelvesSource === 'seed' || !fs.existsSync(plan.sp.shelves)) {
    writeSkillShelves(plan.sp.dir, plan.shelves);
  }
  return { backups, index: written };
}

function checkOne(id) {
  const paths = characterPaths(id);
  const sp = skillsPaths(paths.dir);
  const problems = [];
  const raw = readJson(sp.index, null);
  if (!raw) return ['没有 index.json'];
  if (Number(raw.version) !== SKILLS_VERSION) problems.push(`index.version=${raw.version}，期望 ${SKILLS_VERSION}`);
  const index = normalizeSkillsIndex(raw);
  const seenNo = new Set();
  const seenId = new Set();
  for (const entry of index.entries) {
    if (!entry.no || entry.no <= 0) problems.push(`${entry.id} 没有书号`);
    if (seenNo.has(entry.no)) problems.push(`书号重复：${entry.no}`);
    if (seenId.has(entry.id)) problems.push(`id 重复：${entry.id}`);
    seenNo.add(entry.no);
    seenId.add(entry.id);
    for (const reader of entry.readers) if (!SKILL_READERS.includes(reader)) problems.push(`${entry.id} 读者非法：${reader}`);
    for (const tag of functionTagsFor(entry)) if (!entry.tags.includes(tag)) problems.push(`${entry.id} 缺 ${tag}`);
  }
  const numbers = readNumbers(sp.dir);
  for (const entry of index.entries) {
    if (Number(numbers.map[entry.id]) !== entry.no) problems.push(`${entry.id} numbers.json 不一致`);
  }
  if (!fs.existsSync(sp.meta)) problems.push('缺 meta.json');
  if (!fs.existsSync(sp.shelves)) problems.push('缺 shelves.json');
  if (fs.existsSync(sp.shelves)) {
    const shelves = readSkillShelves(sp.dir);
    const valid = new Set(index.entries.map((entry) => entry.no));
    for (const channel of SKILL_SHELF_CHANNELS) {
      for (const no of shelves.shelves[channel]) {
        if (!valid.has(no)) problems.push(`书单 ${channel} 指向不存在的 #${no}`);
      }
    }
  }
  return problems;
}

function summarize(plan) {
  const byReader = {};
  for (const entry of plan.index.entries) for (const reader of entry.readers) byReader[reader] = (byReader[reader] || 0) + 1;
  const functionTags = plan.index.entries.filter((entry) => entry.tags.some((tag) => tag.startsWith('功能:'))).length;
  return {
    id: plan.id,
    entries: plan.index.entries.length,
    nextNo: plan.index.nextNo,
    byReader,
    functionTags,
    shelves: plan.shelves.shelves,
    shelvesSource: plan.shelvesSource,
    changed: plan.changed,
  };
}

const ids = listCharacters();
if (!ids.length) {
  console.error(`没有找到角色${ONLY ? `：${ONLY}` : ''}`);
  process.exit(1);
}

if (CHECK) {
  let failed = 0;
  const report = [];
  for (const id of ids) {
    const problems = checkOne(id);
    report.push({ id, ok: problems.length === 0, problems });
    if (problems.length) failed += 1;
  }
  if (JSON_OUT) console.log(JSON.stringify({ ok: failed === 0, report }, null, 2));
  else {
    for (const row of report) {
      console.log(`${row.ok ? '✅' : '❌'} ${row.id}${row.ok ? '' : `：${row.problems.slice(0, 8).join('；')}`}`);
    }
    console.log(`\n检查 ${ids.length} 个角色，${failed} 个有问题`);
  }
  process.exit(failed ? 1 : 0);
}

const plans = ids.map(planOne);
if (JSON_OUT) {
  console.log(JSON.stringify({ apply: APPLY, plans: plans.map(summarize) }, null, 2));
} else {
  console.log(`P27 技巧迁移 ${APPLY ? 'APPLY' : 'DRY-RUN'}：${plans.length} 个角色`);
  for (const plan of plans) {
    const s = summarize(plan);
    console.log(`\n- ${s.id}：${s.entries} 条，nextNo=${s.nextNo}，功能标签 ${s.functionTags} 条，书单来源=${s.shelvesSource}`);
    console.log(`  读者：${Object.entries(s.byReader).map(([k, v]) => `${k}=${v}`).join(' ') || '（无）'}`);
    console.log(`  书单：${SKILL_SHELF_CHANNELS.map((ch) => `${ch}=[${(s.shelves[ch] || []).join(',')}]`).join(' ')}`);
    if (s.changed) console.log('  变更：需要写 index/numbers/meta/书单');
  }
}

if (APPLY) {
  let failed = 0;
  for (const plan of plans) {
    try {
      const result = applyOne(plan);
      console.log(`\n✅ ${plan.id} 已写入；备份：${result.backups.join(' | ') || '（无 skills 目录）'}`);
    } catch (error) {
      failed += 1;
      console.error(`\n❌ ${plan.id} 写入失败：${error?.message ?? error}`);
    }
  }
  process.exit(failed ? 1 : 0);
}
