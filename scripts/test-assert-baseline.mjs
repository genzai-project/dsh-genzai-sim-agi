#!/usr/bin/env node
/**
 * test-assert-baseline.mjs —— 断言基线门禁（P61-R5，D-014）。
 *
 * 为什么：门禁长期用「文件条数」表达，合并小文件会掉数字（D-014 拍板：断言数只增不减、
 * 文件数单独记）。本门禁把「断言数」钉在 `scripts/asserts.baseline.json` 上：
 *   · **总数**不得低于基线；
 *   · **每个文件**的断言数不得低于基线里该文件的值；
 *   · 合并文件时，源文件从基线消失的前提是：目标文件的 manifest 条目 `sources[]` 里
 *     记着它，且目标当前断言数 ≥ 各来源基线之和。
 *
 * 口径：`assert.*(` / `ok(` / `eq(` 的静态调用数（与 `gen-project-state` / manifest 同一正则）。
 *
 * 用法：
 *   node scripts/test-assert-baseline.mjs            # 校验
 *   node scripts/test-assert-baseline.mjs --write    # 只升不降地写回基线（新增文件、断言变多时）
 *
 * 只读（--write 除外）：只读 manifest 与基线文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildManifest, MANIFEST_FILE } from './gen-test-manifest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = path.join(ROOT, 'scripts', 'asserts.baseline.json');

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

const writeMode = process.argv.includes('--write');
if (!fs.existsSync(BASELINE_FILE)) {
  if (!writeMode) {
    console.error('❌ scripts/asserts.baseline.json 不存在（跑 node scripts/test-assert-baseline.mjs --write 生成）');
    process.exit(1);
  }
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify({
    generatedBy: 'scripts/test-assert-baseline.mjs --write',
    rule: '断言数只增不减；文件数单独记（P61-R5，D-014）。口径：assert.*( / ok( / eq( 静态调用数。',
    total: 0,
    files: {},
  }, null, 2)}\n`);
}
const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
const manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
const current = new Map(manifest.tests.map((entry) => [entry.file, entry.asserts]));
const merged = new Map(); // 源文件 → { target, asserts }
for (const entry of manifest.tests) {
  for (const source of entry.sources ?? []) merged.set(source.file, { target: entry.file, asserts: source.asserts });
}

ok(baseline.generatedBy === 'scripts/test-assert-baseline.mjs --write', '基线写明生成方式');
ok(Number.isInteger(baseline.total) && (baseline.total > 0 || writeMode), '基线有总数');
ok(baseline.files && typeof baseline.files === 'object', '基线有逐文件计数');

// 1) 总数只增不减
const currentTotal = [...current.values()].reduce((sum, count) => sum + count, 0);
ok(currentTotal >= baseline.total, `断言总数不低于基线（当前 ${currentTotal} ≥ 基线 ${baseline.total}）`,
  `少了 ${baseline.total - currentTotal} 条`);

// 2) 逐文件只增不减（合并的走 sources 校验）
const dropped = [];
const vanished = [];
for (const [file, expected] of Object.entries(baseline.files)) {
  if (current.has(file)) {
    if (current.get(file) < expected) dropped.push(`${file}: ${current.get(file)} < ${expected}`);
    continue;
  }
  const source = merged.get(file);
  if (!source) { vanished.push(file); continue; }
  const targetNow = current.get(source.target) ?? 0;
  if (targetNow < source.asserts) {
    dropped.push(`${source.target}: 合并后 ${targetNow} < 来源 ${file} 的 ${source.asserts}`);
  }
}
ok(dropped.length === 0, '每个文件的断言数不低于基线（含合并来源）', dropped.slice(0, 10).join('；'));
ok(vanished.length === 0, '基线里的文件都还在 gate 清单里（删测试必须走合并来源登记）', vanished.slice(0, 10).join('、'));

// 3) 基线不认识的现有文件：只做提示（新增测试不强制立刻写基线，但 --write 会补）
const unknown = [...current.keys()].filter((file) => !(file in baseline.files) && ![...merged.values()].some((entry) => entry.target === file));
if (unknown.length) console.log(`ℹ️ 基线里还没有的新文件 ${unknown.length} 个（提交前跑 --write 补进去）`);

if (failures) {
  console.error(`\n❌ test-assert-baseline 失败 ${failures} 项`);
  console.error('   规则：断言数只增不减（D-014）。要减断言先说明理由并改基线，不能顺手删。');
  process.exit(1);
}

if (writeMode) {
  const next = {
    generatedBy: 'scripts/test-assert-baseline.mjs --write',
    rule: '断言数只增不减；文件数单独记（P61-R5，D-014）。口径：assert.*( / ok( / eq( 静态调用数。',
    total: Math.max(baseline.total, currentTotal),
    files: {},
  };
  for (const [file, count] of [...current.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    next.files[file] = Math.max(count, baseline.files[file] ?? 0);
  }
  fs.writeFileSync(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`✅ 已写回 ${path.relative(ROOT, BASELINE_FILE)}（${Object.keys(next.files).length} 个文件，总数 ${next.total}）`);
}

console.log(`\n断言基线：当前 ${currentTotal} 条 / ${current.size} 个 gate 文件；基线 ${baseline.total} 条 / ${Object.keys(baseline.files).length} 个文件`);
console.log('✅ test-assert-baseline 通过');
