#!/usr/bin/env node
/**
 * migrate-p18-prompt.mjs — P18-R2：把当前角色的 prompt-modules.json 迁到 registry 20。
 *
 * 做什么：
 *   - 删除 67 个已删定义 + 4 条定义早删的覆盖 + 8 条从未启用的覆盖（共 15 条死覆盖）；
 *   - 同时清掉 layout / defaults / gates 里对这些 id 的引用；
 *   - 只按白名单删，主人自定义段一律保留；
 *   - 写前备份到 _work/P18-backup-<ts>/prompt-modules.json，并在角色目录留 prompt-modules.v19.bak。
 *
 * 用法（项目根为 cwd）：
 *   node scripts/migrate-p18-prompt.mjs            # dry-run（默认）
 *   node scripts/migrate-p18-prompt.mjs --apply    # 真写
 *   node scripts/migrate-p18-prompt.mjs --check    # 只检查是否已迁移
 *   node scripts/migrate-p18-prompt.mjs --json     # 机器可读
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentCharacter } from '../../src/character-persona.js';
import {
  REGISTRY_VERSION,
  REMOVED_SEGMENT_IDS,
  promptModulesPath,
  readPromptModules,
} from '../../src/prompt-modules.js';

const HARD_REMOVED = REMOVED_SEGMENT_IDS;
// P18-R3：这些段的旧出厂正文会被新出厂替换；迁移删覆盖不算“丢内容”。
const REFRESHABLE = new Set([
  'main-framework', 'qq-framework', 'bili-framework', 'work-framework',
  'main-tools', 'main-tick-steps',
  'main-boundary', 'qq-boundary', 'bili-boundary', 'work-boundary',
  'project-map', 'main-framework', 'main-tools', 'qq-framework', 'qq-tools',
  'bili-framework', 'bili-tools', 'work-framework', 'work-tools',
  'main-checklist', 'qq-checklist', 'bili-checklist', 'work-checklist',
]);

// P60-R15：搬进 scripts/legacy/ 后多一层目录；project=仓库根、workspace=工作区根（_work 在项目外）。
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const workspaceRoot = path.resolve(projectRoot, '..');
const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const check = args.has('--check');
const json = args.has('--json');

function nowTag() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

const character = readCurrentCharacter();
if (!character?.dir) {
  console.error('没有当前角色；先切一个角色再迁移。');
  process.exit(2);
}

const file = promptModulesPath(character.dir);
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const beforeVersion = Number(raw.registryVersion) || 0;
const rawIds = new Set(Object.keys(raw.segments ?? {}));
const deadIds = [...rawIds].filter((id) => HARD_REMOVED.has(id));
const currentLayoutIds = new Set(Object.values(raw.layout ?? {}).flat());
const deadInLayout = [...currentLayoutIds].filter((id) => HARD_REMOVED.has(id));

if (check) {
  const ok = beforeVersion >= REGISTRY_VERSION && deadIds.length === 0 && deadInLayout.length === 0;
  if (json) {
    console.log(JSON.stringify({ ok, character: character.id, registryVersion: beforeVersion, expected: REGISTRY_VERSION, deadIds, deadInLayout }, null, 2));
  } else if (ok) {
    console.log(`✓ 已迁移：registry ${beforeVersion}，无死覆盖。`);
  } else {
    console.error(`✗ 未迁移：registry ${beforeVersion}（期望 ${REGISTRY_VERSION}），死覆盖 ${deadIds.length}，layout 里 ${deadInLayout.length}。`);
  }
  process.exit(ok ? 0 : 1);
}

const normalized = readPromptModules(character.dir);
const afterIds = new Set(Object.keys(normalized.segments ?? {}));
const keptIds = [...afterIds].filter((id) => !HARD_REMOVED.has(id));
const afterLayoutCounts = Object.fromEntries(
  ['main', 'qq', 'bili', 'work'].map((platform) => [platform, (normalized.layout?.[platform] ?? []).length]),
);

// 迁移后自检：白名单 id 必须全没；非白名单覆盖必须原样保留。
const leftover = deadIds.filter((id) => afterIds.has(id));
const lost = [...rawIds].filter((id) => !HARD_REMOVED.has(id) && !REFRESHABLE.has(id) && !afterIds.has(id));
const refreshed = [...rawIds].filter((id) => REFRESHABLE.has(id) && !afterIds.has(id));
const summary = {
  ok: leftover.length === 0 && lost.length === 0,
  character: character.id,
  characterDir: character.dir,
  beforeVersion,
  afterVersion: normalized.registryVersion,
  expectedVersion: REGISTRY_VERSION,
  beforeStored: rawIds.size,
  afterStored: afterIds.size,
  removed: deadIds.length,
  refreshed: refreshed.length,
  refreshedIds: refreshed,
  kept: keptIds.length,
  deadInLayout,
  leftover,
  lost,
  layoutCounts: afterLayoutCounts,
  written: false,
  backup: '',
};

if (!summary.ok) {
  console.error(`✗ 迁移自检失败：leftover=${leftover.join(',') || '无'} lost=${lost.join(',') || '无'}`);
  process.exit(1);
}

if (!apply) {
  if (json) console.log(JSON.stringify(summary, null, 2));
  else {
    console.log(`[dry-run] 当前角色 ${character.id}`);
    console.log(`  覆盖 ${rawIds.size} → ${afterIds.size}（删 ${deadIds.length}，保留 ${keptIds.length}）`);
    console.log(`  将删：${deadIds.join(', ')}`);
    console.log(`  registry ${beforeVersion} → ${normalized.registryVersion}`);
    console.log('  加 --apply 才写。');
  }
  process.exit(0);
}

const tag = nowTag();
const backupDir = path.join(workspaceRoot, '_work', `P18-backup-${tag}`);
fs.mkdirSync(backupDir, { recursive: true });
const backupFile = path.join(backupDir, 'prompt-modules.json');
fs.copyFileSync(file, backupFile);
const legacyBak = path.join(character.dir, `prompt-modules.v${beforeVersion}.bak`);
if (!fs.existsSync(legacyBak)) fs.copyFileSync(file, legacyBak);

normalized.updatedAt = new Date().toISOString();
atomicWrite(file, `${JSON.stringify(normalized, null, 2)}\n`);
summary.written = true;
summary.backup = backupFile;

// 写后回读，确认 id 集合与自检一致。
const reread = JSON.parse(fs.readFileSync(file, 'utf8'));
const rereadIds = new Set(Object.keys(reread.segments ?? {}));
const expectedIds = [...rawIds].filter((id) => !HARD_REMOVED.has(id) && !REFRESHABLE.has(id));
const writeOk = reread.registryVersion === REGISTRY_VERSION
  && [...rereadIds].every((id) => !HARD_REMOVED.has(id))
  && expectedIds.every((id) => rereadIds.has(id));
if (!writeOk) {
  console.error('✗ 写后回读不一致，已保留备份：' + backupFile);
  process.exit(1);
}

if (json) console.log(JSON.stringify(summary, null, 2));
else {
  console.log(`✓ 已迁移 ${character.id}`);
  console.log(`  覆盖 ${rawIds.size} → ${afterIds.size}（删 ${deadIds.length}，保留 ${keptIds.length}）`);
  console.log(`  registry ${beforeVersion} → ${reread.registryVersion}`);
  console.log(`  备份：${backupFile}`);
}
