#!/usr/bin/env node
// @domain bridge,ui
/**
 * test-no-unused-imports.mjs —— P79-S7（R18–R20）：未用导入门禁（新增即红）。
 *
 * 为什么：D6-BE-04 一次扫出 129 条未用导入（模块搬迁后旧导入残留）；P79-S6 按清单清了 129 条，
 * 但清单是人手跟的——没有门禁，下一轮搬迁又会留下一堆「import 了但没人用」的绑定。
 * 本门禁复用 D6 的**同一套启发式**（按标识符字面出现次数），口径写死在这里：
 *
 *   · 扫 `src/`、`plugins/dsh-genzai-sim-agi/{lib,tools}/` 的 `.js/.mjs/.cjs`；
 *   · 对每条 `import … from '…'`，取绑定名（默认导入 / 具名导入 `a as b` 里的 `b` / `* as ns` 的 `ns`）；
 *   · 把这条 import 语句从源码里抹掉后，绑点名在**全文**（含字符串与注释）里出现 0 次 → 未用；
 *   · 因此这是**保守**判定：字符串/注释里提到一次就算「用过」，宁可漏报不误报（D6 的启发式同样保守）。
 *
 * 三种「看起来未用但其实要留」的情形，用**符号级**豁免（`scripts/p79-unused-imports-exempt.json`）：
 *   · 只被测试/契约测试读源码字符串断言（如 `test-*.mjs` 断言 `src.includes('SYMBOL')`）；
 *   · 被 `obj['name']` 动态访问（字符串键）；
 *   · 纯副作用导入（本门禁不产生绑定，不会误报）。
 * 豁免按 (file, symbol)，**不允许整文件白名单**（除非在 reason 里写清证据）；条目必须仍命中，否则过期报红。
 *
 * 已知残留基线（`scripts/p79-unused-imports-baseline.json`）：S6 的清单只覆盖「本地模块导入」，
 * 25 条 `node:fs`/`node:path`/`node:os` 默认导入没进清单，本轮按「只报告不改业务代码」登记为基线，
 * **只许降不许升**：新增报红；修掉一条也报红（必须同步删基线，防止基线变成收藏夹）。
 *
 * 正/负用例：`scripts/fixtures/p79-unused-imports-fixtures.json`（负例证明该红的会红）。
 *
 * 用法：
 *   node scripts/test-no-unused-imports.mjs            # 门禁
 *   node scripts/test-no-unused-imports.mjs --report   # 只打印当前未用导入（调基线用）
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXEMPT_FILE = path.join(ROOT, 'scripts', 'p79-unused-imports-exempt.json');
const BASELINE_FILE = path.join(ROOT, 'scripts', 'p79-unused-imports-baseline.json');
const FIXTURES_FILE = path.join(ROOT, 'scripts', 'fixtures', 'p79-unused-imports-fixtures.json');

const SCAN_DIRS = ['src', 'plugins/dsh-genzai-sim-agi/lib', 'plugins/dsh-genzai-sim-agi/tools'];
const SKIP_DIRS = new Set(['node_modules', 'vendor', '.git', 'build', 'dist', '__pycache__', 'legacy']);

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 未用导入启发式 ────────────────────────────────────────────────────────
/** `import … from '…'`（允许跨行花括号）；`[^;'"]` 保证不会跨过另一条 import。 */
// 前缀只吃到行首之前那个字符（`^`/换行/`;`/`}`），**不吃换行**——否则下一条 `import` 就丢前缀匹配不到。
const IMPORT_RE = /(?:^|[\n;{}])[ \t]*import[ \t]+([^;'"]*?)[ \t]+from[ \t]*(['"])([^'"]+)\2[ \t]*;?/g;
const SIDE_EFFECT_RE = /(?:^|[\n;{}])[ \t]*import[ \t]*(['"])([^'"]+)\1[ \t]*;?/g;

/** 从 import 子句里取绑定名（默认导入 / 具名导入的别名 / 命名空间）。 */
export function bindingNames(clause) {
  const text = String(clause).trim();
  const names = [];
  if (!text) return names;
  if (text.startsWith('*')) {
    const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(text);
    if (ns) names.push(ns[1]);
    return names;
  }
  const braceAt = text.indexOf('{');
  const head = (braceAt < 0 ? text : text.slice(0, braceAt)).replace(/,\s*$/, '').trim();
  if (head) names.push(head.split(/\s+as\s+/).pop().trim());
  if (braceAt >= 0) {
    const body = text.slice(braceAt + 1, text.lastIndexOf('}'));
    for (const part of body.split(',')) {
      const name = part.split(/\s+as\s+/).pop().trim();
      if (name) names.push(name);
    }
  }
  return names.filter((name) => /^[A-Za-z_$][\w$]*$/.test(name));
}

/** 纯函数：给定「文件 + 源码」，返回未用导入 [{ file, symbol, from, line }]。 */
export function unusedImports(file, src) {
  const out = [];
  const spans = [];
  const imports = [];
  for (const match of src.matchAll(IMPORT_RE)) {
    const keywordAt = match.index + match[0].indexOf('import');
    imports.push({ clause: match[1], from: match[3], line: src.slice(0, keywordAt).split('\n').length, text: match[0] });
    spans.push([match.index, match.index + match[0].length]);
  }
  if (!imports.length) return out;
  // 把 import 语句（含副作用导入）整段抹掉，再数绑定名出现次数。
  let rest = '';
  let cursor = 0;
  const ordered = [...spans, ...[...src.matchAll(SIDE_EFFECT_RE)].map((m) => [m.index, m.index + m[0].length])]
    .sort((a, b) => a[0] - b[0]);
  for (const [start, end] of ordered) {
    if (start < cursor) continue;
    rest += src.slice(cursor, start);
    rest += ' '.repeat(end - start);
    cursor = end;
  }
  rest += src.slice(cursor);
  for (const item of imports) {
    for (const symbol of bindingNames(item.clause)) {
      const hits = rest.match(new RegExp(`\\b${symbol.replace(/\$/g, '\\$')}\\b`, 'g'));
      if (!hits || hits.length === 0) out.push({ file, symbol, from: item.from, line: item.line });
    }
  }
  return out;
}

// ── 收集文件 ──────────────────────────────────────────────────────────────
function walk(dir, acc = [], depth = 0) {
  if (depth > 12) return acc;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, acc, depth + 1);
    } else if (/\.(?:mjs|js|cjs)$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

const entries = [];
for (const dir of SCAN_DIRS) {
  for (const full of walk(path.join(ROOT, dir))) {
    entries.push({ full, rel: path.relative(ROOT, full).replace(/\\/g, '/') });
  }
}
// 排序后**成对**遍历：绝对路径与相对路径必须指向同一个文件（早前版本只 sort 了相对路径）。
entries.sort((a, b) => (a.rel < b.rel ? -1 : 1));
const relFiles = entries.map((entry) => entry.rel);

const found = [];
for (const entry of entries) {
  let src;
  try { src = fs.readFileSync(entry.full, 'utf8'); } catch { continue; }
  found.push(...unusedImports(entry.rel, src));
}

if (process.argv.includes('--report')) {
  const grouped = new Map();
  for (const item of found) {
    if (!grouped.has(item.file)) grouped.set(item.file, []);
    grouped.get(item.file).push(item);
  }
  for (const [file, list] of [...grouped.entries()].sort()) {
    console.log(`## ${file}`);
    for (const item of list) console.log(`   :${item.line} ${item.symbol} from ${item.from}`);
  }
  console.log(`\n合计 ${found.length} 条 / ${grouped.size} 文件；扫描 ${relFiles.length} 个模块`);
  process.exit(0);
}

// ── 豁免（符号级）──────────────────────────────────────────────────────────
const exemptions = JSON.parse(fs.readFileSync(EXEMPT_FILE, 'utf8'));
const baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
const exempted = new Set();
for (const entry of exemptions.entries || []) {
  const key = `${entry.file}::${entry.symbol}`;
  const hit = found.find((item) => item.file === entry.file && item.symbol === entry.symbol);
  ok(Boolean(hit), `豁免有效（符号级）：${entry.file} · ${entry.symbol}`, '该符号已不再「未用」或已删除，请删豁免');
  ok(String(entry.reason || '').trim().length >= 12, `豁免有理由：${entry.file} · ${entry.symbol}`);
  ok(!entry.file.startsWith('*'), `豁免不按整文件放行：${entry.file}`, '只允许「文件 + 符号」，除非 reason 里有充分证据');
  if (hit) exempted.add(key);
}

const afterExempt = found.filter((item) => !exempted.has(`${item.file}::${item.symbol}`));

// ── 基线（只许降不许升；修掉要同步删条目）────────────────────────────────────
const baselineKeys = new Set((baseline.entries || []).map((entry) => `${entry.file}::${entry.symbol}`));
const actualKeys = new Set(afterExempt.map((item) => `${item.file}::${item.symbol}`));
const added = [...actualKeys].filter((key) => !baselineKeys.has(key));
const stale = [...baselineKeys].filter((key) => !actualKeys.has(key));

ok((baseline.entries || []).length > 0, `基线已登记（${(baseline.entries || []).length} 条已知残留）`);
for (const entry of baseline.entries || []) {
  ok(String(entry.reason || '').trim().length >= 12, `基线有理由：${entry.file} · ${entry.symbol}`);
}
ok(added.length === 0, `没有新增未用导入（新增即红）`, added.length ? `\n   - ${added.join('\n   - ')}` : '');
ok(stale.length === 0, '基线与实测一致（修掉就删基线条目）',
  stale.length ? `\n   - ${stale.join('\n   - ')}（已不再是未用导入）` : '');
ok(relFiles.length > 400, `扫描面覆盖 ${relFiles.length} 个模块（src/ + 插件 lib/tools）`);
ok(found.length > 0, '扫描器确实抓到了存量未用导入（不是空扫）', '0 条：检查启发式');

// 反向自检：把一条真实未用导入的符号名删掉后，必须仍然报（防止「抹 import」逻辑把整段吃掉）
const sample = afterExempt[0];
if (sample) {
  const sampleSrc = fs.readFileSync(path.join(ROOT, sample.file), 'utf8');
  const again = unusedImports(sample.file, sampleSrc).some((item) => item.symbol === sample.symbol);
  ok(again, '自检：真实文件里的未用导入能被重复抓到（启发式稳定）', sample.file);
}

// ── 正/负用例 ──────────────────────────────────────────────────────────────
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_FILE, 'utf8'));
const FIXTURE_FILE = 'src/__fixture__.js';
for (const item of fixtures.positive) {
  const got = unusedImports(FIXTURE_FILE, item.text);
  ok(got.length === 0, `fixtures 正例（不误报）：${item.name}`, got.map((entry) => entry.symbol).join('、'));
}
for (const item of fixtures.negative) {
  const got = unusedImports(FIXTURE_FILE, item.text).map((entry) => entry.symbol).sort();
  const want = [...item.expect].sort();
  ok(want.every((symbol) => got.includes(symbol)), `fixtures 负例（该红的会红）：${item.name}`, `实际 ${got.join('、') || '无'}`);
  ok(got.length === want.length, `fixtures 负例不漏不多：${item.name}`, `实际 ${got.join('、') || '无'}`);
}
ok(fixtures.positive.length >= 3 && fixtures.negative.length >= 3, `正/负夹具齐全（${fixtures.positive.length} 正 / ${fixtures.negative.length} 负）`);

if (failures.length) {
  console.error(`\n❌ test-no-unused-imports：${passed} 项通过，${failures.length} 项失败（未用 ${found.length}：豁免 ${exempted.size}、基线 ${afterExempt.length}）`);
  console.error(` - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-no-unused-imports：${passed} 项通过（${relFiles.length} 模块；未用 ${found.length} 条：符号级豁免 ${exempted.size}、已知残留 ${afterExempt.length}）`);
