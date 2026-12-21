#!/usr/bin/env node
/**
 * archive-plan-tests.mjs —— 把「按计划编号命名」的专项测试归档到 `scripts/legacy/plan-<n>/`。
 *
 * 背景（P60-R15 测试域规矩）：
 *   · 新测试一律 `test-<域>-<行为>.mjs`（域 = bridge / qq / bili / ui / docs / …）；
 *   · 历史上 `test-p<n>-*.mjs` 是按计划轮次命名的，计划收口后不再属于当前域。
 *     本脚本只负责**移动**，不删除；`git mv` 保留历史（文件改名仍可 `git log --follow`）。
 *
 * 安全设计（默认不动任何东西）：
 *   · 默认 `--dry-run`：只打印「将移动的清单」，不建目录、不移动；
 *   · `--apply` 才真移动，动前逐条打印 `git mv`；
 *   · `--apply` 默认**拒绝**移动仍登记在 `scripts/test-audit.mjs` 里的测试——移动会让门禁数
 *     无声下降；必须先把登记删掉（或显式 `--allow-registered`，只给 reviewer 用）；
 *   · 目标已存在时跳过并报告，绝不覆盖。
 *
 * 用法：
 *   node scripts/archive-plan-tests.mjs                 # dry-run：看会移动什么
 *   node scripts/archive-plan-tests.mjs --dry-run       # 同上（显式）
 *   node scripts/archive-plan-tests.mjs --apply         # 真移动（仍登记的会拒绝）
 *   node scripts/archive-plan-tests.mjs --apply --allow-registered
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const LEGACY = path.join(SCRIPTS, 'legacy');
const AUDIT = path.join(SCRIPTS, 'test-audit.mjs');

const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const ALLOW_REGISTERED = args.has('--allow-registered');
const DRY = !APPLY;

// 未登记的测试（含 audit 清单里没有的文件）——移动后门禁数会降，默认拦。
const auditText = fs.readFileSync(AUDIT, 'utf8');
const registered = new Set([...auditText.matchAll(/'([^']*test-p\d+-[^']+\.mjs)'/g)].map((m) => path.basename(m[1])));

const plan = fs.readdirSync(SCRIPTS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /^test-p\d+-.+\.mjs$/.test(entry.name))
  .map((entry) => {
    const matched = entry.name.match(/^test-p(\d+)-/);
    return {
      name: entry.name,
      plan: matched[1],
      from: path.join(SCRIPTS, entry.name),
      to: path.join(LEGACY, `plan-${matched[1]}`, entry.name),
      registered: registered.has(entry.name),
    };
  })
  .sort((a, b) => Number(a.plan) - Number(b.plan) || a.name.localeCompare(b.name));

const blocked = APPLY && !ALLOW_REGISTERED ? plan.filter((item) => item.registered) : [];
const movable = plan.filter((item) => !(APPLY && !ALLOW_REGISTERED && item.registered));

console.log(`${DRY ? '🔍 dry-run（不动任何文件）' : '📦 apply（git mv 保留历史）'}：` +
  `scripts/test-p<n>-*.mjs 共 ${plan.length} 个`);
if (!plan.length) {
  console.log('没有需要归档的计划专项测试。');
  process.exit(0);
}

const byPlan = new Map();
for (const item of plan) {
  if (!byPlan.has(item.plan)) byPlan.set(item.plan, []);
  byPlan.get(item.plan).push(item);
}
for (const [n, items] of [...byPlan.entries()].sort((a, b) => Number(a[0]) - Number(b[0]))) {
  console.log(`\n  plan-${n} → scripts/legacy/plan-${n}/（${items.length} 个）`);
  for (const item of items) {
    const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
    const mark = item.registered ? ' [仍在 test-audit]' : '';
    console.log(`    git mv ${rel(item.from)} ${rel(item.to)}${mark}`);
    if (fs.existsSync(item.to)) console.log(`    ⚠️ 目标已存在，apply 时会跳过：${rel(item.to)}`);
  }
}

if (blocked.length) {
  console.error(`\n❌ 有 ${blocked.length} 个测试仍登记在 scripts/test-audit.mjs：` +
    `移动会让门禁数无声下降。`);
  console.error('   先删掉对应登记（或显式加 --allow-registered 让 reviewer 处理），再跑 --apply。');
  console.error(`   涉及：${blocked.map((item) => item.name).join('、')}`);
  process.exit(1);
}

if (DRY) {
  const registeredCount = plan.filter((item) => item.registered).length;
  console.log(`\n未动任何文件。其中 ${registeredCount} 个仍登记在 test-audit（--apply 会拒绝，除非 --allow-registered）。`);
  console.log('确认清单后加 --apply 才移动。');
  process.exit(0);
}

let moved = 0;
let skipped = 0;
for (const item of movable) {
  if (!fs.existsSync(item.from)) { skipped += 1; continue; }
  if (fs.existsSync(item.to)) { skipped += 1; console.log(`跳过（目标已存在）：${item.name}`); continue; }
  fs.mkdirSync(path.dirname(item.to), { recursive: true });
  const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
  try {
    execFileSync('git', ['mv', rel(item.from), rel(item.to)], { cwd: ROOT, stdio: 'inherit' });
  } catch {
    // 不在 git 仓库/未跟踪文件：退化为改名（仍是移动，不删除）。
    fs.renameSync(item.from, item.to);
  }
  moved += 1;
}
console.log(`\n✅ 已移动 ${moved} 个，跳过 ${skipped} 个。记得同步 docs/FILE-MAP.md 与相关引用；` +
  '本脚本不删除任何文件。');
