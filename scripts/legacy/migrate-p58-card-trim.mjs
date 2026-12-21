#!/usr/bin/env node
/**
 * migrate-p58-card-trim.mjs —— P58 角色卡瘦身（核心 / 冷门分层）
 *
 * 规则（P58-PLAN §2.1 / §4 阶段一）：
 *   · 六维和子维不动，只把「冷门且空」的原版字段路径并进 `removedFields`（默认隐藏）；
 *   · **已填写过的字段一条都不隐藏**（core ∪ filled）；
 *   · **values 一个值都不动**、一条都不删；用户已有的 `removedFields` 也不删（并集）；
 *   · 清空 `removedFields`（或点「补全原版」）即可回到全部 173 项可见。
 *
 * 默认只读试运行；`--apply` 才写，写前备份到
 *   data/characters/<id>/backups/character-card-<时间戳>.json
 *
 * 用法：
 *   node scripts/migrate-p58-card-trim.mjs                 # 预演当前角色（只读）
 *   node scripts/migrate-p58-card-trim.mjs --all           # 预演所有角色
 *   node scripts/migrate-p58-card-trim.mjs --id <角色id>   # 预演指定角色
 *   node scripts/migrate-p58-card-trim.mjs --apply         # 真写（先备份；只改 removedFields）
 *   node scripts/migrate-p58-card-trim.mjs --json          # 机器可读输出
 *
 * 幂等：跑第二次时「将隐藏」为 0，不写文件、不再产生备份。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths } from '../../src/data-home.js';
import { characterPaths, readCurrentCharacter, listCharacters, readManifest } from '../../src/character-persona.js';
import { EXTRA_FIELD_PATHS, FIELD_INDEX } from '../../src/character-card-schema.js';
import { getFieldValue } from '../../src/character-card.js';

// P60-R15：搬进 scripts/legacy/ 后多一层目录（ROOT 仍指仓库根，保持原语义）。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const JSON_OUT = args.includes('--json');
const ALL = args.includes('--all');
const idIndex = args.indexOf('--id');
const ONLY = idIndex >= 0 ? String(args[idIndex + 1] ?? '').trim() : '';

const CORE_TOTAL = FIELD_INDEX.size - EXTRA_FIELD_PATHS.length;

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function atomicWrite(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
}

function stampName(now = Date.now()) {
  return new Date(now).toISOString().replace(/[:.]/g, '-');
}

/** 读一张卡（不写盘）：没有 character-card.json 时返回 null。 */
function readCardRaw(id) {
  const paths = characterPaths(id);
  if (!fs.existsSync(paths.card)) return null;
  const raw = readJson(paths.card, null);
  return raw && typeof raw === 'object' ? { id, paths, raw } : null;
}

function filledCount(raw) {
  let filled = 0;
  for (const field of FIELD_INDEX.values()) {
    const [d, g, i] = field.path.split('.');
    if (String(raw?.values?.[d]?.[g]?.[i] ?? '').trim()) filled += 1;
  }
  return filled;
}

/** 纯计算：这张卡「将隐藏」的路径（冷门且空，且当前还不在 removedFields）。 */
function planCard(entry) {
  const raw = entry.raw;
  const existing = Array.isArray(raw.removedFields) ? raw.removedFields.filter((p) => FIELD_INDEX.has(p)) : [];
  const existingSet = new Set(existing);
  const toHide = EXTRA_FIELD_PATHS.filter((p) => !getFieldValue(raw, p) && !existingSet.has(p));
  const filled = filledCount(raw);
  const filledExtras = EXTRA_FIELD_PATHS.filter((p) => Boolean(getFieldValue(raw, p)));
  return {
    id: entry.id,
    name: String(raw.name || readManifest(entry.id)?.name || entry.id),
    cardFile: entry.paths.card,
    filled,
    filledExtras,
    removedBefore: existing.length,
    toHide,
    removedAfter: [...existing, ...toHide],
    // 迁移后默认可见 = 核心 ∪ 已填冷门（不含自定义项）
    visibleAfter: CORE_TOTAL + filledExtras.length,
    total: FIELD_INDEX.size,
  };
}

function backupCard(entry, plan) {
  const dir = path.join(entry.paths.dir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `character-card-${stampName()}.json`);
  fs.copyFileSync(plan.cardFile, dest);
  return dest;
}

function applyPlan(entry, plan) {
  if (!plan.toHide.length) return { changed: false, backup: null };
  const beforeValues = JSON.stringify(entry.raw.values ?? {});
  const beforeOther = { ...entry.raw };
  const backup = backupCard(entry, plan);
  const raw = { ...entry.raw, removedFields: plan.removedAfter };
  // 断言：values / 其它键一个字都没动，只换 removedFields。
  if (JSON.stringify(raw.values ?? {}) !== beforeValues) throw new Error('内部错误：values 被改动，拒绝写盘');
  for (const key of Object.keys(beforeOther)) {
    if (key === 'removedFields') continue;
    if (JSON.stringify(beforeOther[key]) !== JSON.stringify(raw[key])) throw new Error(`内部错误：${key} 被改动，拒绝写盘`);
  }
  atomicWrite(plan.cardFile, `${JSON.stringify(raw, null, 2)}\n`);
  return { changed: true, backup };
}

const targets = [];
const current = readCurrentCharacter();
if (ALL) {
  for (const item of listCharacters()) targets.push(item.id);
} else if (ONLY) {
  if (!readManifest(ONLY)) {
    console.error(`✗ 角色不存在：${ONLY}`);
    process.exit(2);
  }
  targets.push(ONLY);
} else if (current?.id) {
  targets.push(current.id);
} else {
  console.error('✗ 没有当前角色；用 --id <角色id> 或 --all 指定');
  process.exit(2);
}

const plans = [];
for (const id of targets) {
  const entry = readCardRaw(id);
  if (!entry) { plans.push({ id, name: readManifest(id)?.name || id, skipped: '没有 character-card.json' }); continue; }
  plans.push(planCard(entry));
}

const applyResults = [];
if (APPLY) {
  for (const plan of plans) {
    if (plan.skipped) { applyResults.push({ id: plan.id, skipped: plan.skipped }); continue; }
    const entry = readCardRaw(plan.id);
    const fresh = planCard(entry);
    const result = applyPlan(entry, fresh);
    applyResults.push({ id: plan.id, changed: result.changed, backup: result.backup, hidden: fresh.toHide.length, removedAfter: fresh.removedAfter.length });
  }
}

const summary = {
  ok: true,
  mode: APPLY ? 'apply' : 'dry-run',
  dataRoot: dataPaths().home,
  extraTotal: EXTRA_FIELD_PATHS.length,
  coreTotal: FIELD_INDEX.size - EXTRA_FIELD_PATHS.length,
  total: FIELD_INDEX.size,
  characters: plans,
  applied: applyResults,
};

if (JSON_OUT) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`P58 角色卡瘦身（${APPLY ? '真写 --apply' : '只读试运行；加 --apply 才写'}）`);
  console.log(`数据根：${summary.dataRoot}`);
  console.log(`字段表：核心 ${summary.coreTotal} / 冷门 ${summary.extraTotal} / 合计 ${summary.total}`);
  console.log('');
  for (const plan of plans) {
    if (plan.skipped) { console.log(`- ${plan.id}：跳过（${plan.skipped}）`); continue; }
    console.log(`- ${plan.name}（${plan.id}）`);
    console.log(`    已填 ${plan.filled}/${plan.total}；已填冷门 ${plan.filledExtras.length} 条保持可见`);
    console.log(`    将隐藏 ${plan.toHide.length} 项（冷门且空）；removedFields ${plan.removedBefore} → ${plan.removedAfter.length}`);
    console.log(`    迁移后默认可见 ${plan.visibleAfter} 项 = 核心 ${summary.coreTotal} + 已填冷门 ${plan.filledExtras.length}`);
    if (plan.toHide.length) console.log(`    将隐藏：${plan.toHide.join('、')}`);
  }
  for (const result of applyResults) {
    if (result.skipped) continue;
    console.log(result.changed
      ? `  ✓ ${result.id}：已隐藏 ${result.hidden} 项；备份 ${result.backup}`
      : `  · ${result.id}：无需改动（幂等）`);
  }
  if (!APPLY) console.log('\n（预演不改任何文件；确认后加 --apply）');
}
