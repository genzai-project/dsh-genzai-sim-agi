/**
 * @file scripts/scan-comment-residue.mjs
 * @role 只读扫描"升级留下的迁移注释"，给出可复核的清单；不修改任何文件
 * @exports 无（CLI）
 *
 * 为什么要它：46 刀结构拆分（以及此前的改名/迁移）在源码里留下大量
 *   · `@note 从 bridge.js 第三刀抽出；…语义不变`
 *   · `@role …`
 *   · `本文件曾经有一对 X，已经删除`
 * 这类注释描述的是"当时的动作"，而不是"现在的约束"。升级完成后它们只会误导后来的人
 * （以为代码还在别处、以为某个兼容层还在），所以要有一份可度量、可复核的清单。
 *
 * 边界（很重要）：
 *   · 只扫注释行，**不改代码**；`--write` 不存在，删除由人/独立 codemod 做并走 git diff 审阅。
 *   · M1/M2 是门禁类（升级留痕、自我指涉的删除说明）。
 *   · R 是"旧实现对比"（以前/原本/旧版…）：多数是**有价值的设计理由**，只统计、不门禁。
 *   · 行尾注释里的 M1（`code // …刀抽出`）单独标 M1-inline：删整行会连代码一起删，只能人工改。
 *
 * 用法：
 *   node scripts/scan-comment-residue.mjs            # 人读清单
 *   node scripts/scan-comment-residue.mjs --json     # 机器可读
 *   node scripts/scan-comment-residue.mjs --check    # M1/M2 不为 0 时 exit 1（门禁用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SELF = path.resolve(fileURLToPath(import.meta.url));

const ROOTS = [
  'src',
  'scripts',
  'dsh',
  path.join('plugins', 'dsh-genzai-sim-agi', 'lib'),
  path.join('plugins', 'dsh-genzai-sim-agi', 'src-ui'),
];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', '_backup', '_work', '.git', '.tmp-composite-tools-test', '.tmp-model-view-test']);
const EXTS = new Set(['.js', '.mjs']);
// 扫描器与它的门禁测试会在注释里**引用**残留样例（"@note 从 X 第N刀抽出"），
// 那不是代码里的残留，跳过这两个文件，否则门禁会自己把自己判红。
const SKIP_FILES = new Set(['scan-comment-residue.mjs', 'test-comment-residue.mjs']);

const RULES = [
  {
    cls: 'M1',
    label: '迁移断言型留痕（"从 X 抽出/迁出，语义不变"）',
    // 只抓"断言代码曾在别处"的写法；纯历史标签（如"结构拆分第 35 刀：bridge turn"）不在此列，
    // 它不误导读者，删了反而丢追溯线索。
    re: /(从\s*[^\s，。；、]+\.(?:js|mjs)[^。；\n]{0,14}(?:抽出|迁出|迁移|搬出)|迁出\s*[^\s，。；、]+\.(?:js|mjs)|（第[一二三四五六七八九十百零两\d]+刀[，,]?\s*从[^）]{0,40}抽出|拆\s*[^\s，。；、]+\.js\s*的第[一二三四五六七八九十百零两\d]+刀)/,
  },
  {
    cls: 'M2',
    label: '自我指涉的删除说明',
    re: /(本文件曾经|本文件原先|已删除.{0,8}(?:函数|方法|代码|实现|块)|已移除.{0,8}(?:函数|方法))/,
  },
  {
    cls: 'R',
    label: '旧实现对比（人工判断，不门禁）',
    re: /(旧实现|旧版本|旧逻辑|以前|原本|曾经|已被替换)/,
  },
];

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(abs, out);
    } else if (entry.isFile() && EXTS.has(path.extname(entry.name))) {
      out.push(abs);
    }
  }
}

function classify(line) {
  const trimmed = line.trimStart();
  const isCommentLine = trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
  if (!isCommentLine) {
    // 行尾注释：只报迁移留痕，避免把设计说明当成残留。
    const idx = line.indexOf('//');
    if (idx < 0) return null;
    const tail = line.slice(idx + 2);
    return RULES[0].re.test(tail) ? 'M1-inline' : null;
  }
  for (const rule of RULES) if (rule.re.test(line)) return rule.cls;
  return null;
}

const files = [];
for (const rel of ROOTS) {
  const abs = path.join(ROOT, rel);
  if (fs.existsSync(abs)) walk(abs, files);
}

const hits = [];
for (const file of files) {
  if (path.resolve(file) === SELF) continue;
  if (SKIP_FILES.has(path.basename(file))) continue;
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
  text.split(/\r?\n/).forEach((line, index) => {
    const cls = classify(line);
    if (cls) hits.push({ cls, file: path.relative(ROOT, file).split('\\').join('/'), line: index + 1, text: line.trim().slice(0, 160) });
  });
}

const counts = { M1: 0, 'M1-inline': 0, M2: 0, R: 0 };
for (const hit of hits) counts[hit.cls] += 1;
const filesOf = (cls) => new Set(hits.filter((h) => h.cls === cls).map((h) => h.file)).size;

const checkMode = process.argv.includes('--check');
const jsonMode = process.argv.includes('--json');
const gate = counts.M1 + counts['M1-inline'] + counts.M2;

if (jsonMode) {
  console.log(JSON.stringify({
    ok: gate === 0,
    scannedFiles: files.length,
    counts,
    files: { M1: filesOf('M1'), M2: filesOf('M2'), R: filesOf('R') },
    hits,
  }, null, 2));
} else {
  console.log('GENZAI 注释残留扫描（只读；不改文件）');
  console.log(`扫描根：${ROOTS.join('、')}`);
  console.log(`扫描文件：${files.length} 个 .js/.mjs\n`);
  console.log(`M1 迁移留痕（分刀/搬运）        ${String(counts.M1).padStart(4)} 行 / ${filesOf('M1')} 文件`);
  console.log(`M1-inline 行尾迁移注释（需人工）  ${String(counts['M1-inline']).padStart(4)} 行 / ${filesOf('M1-inline')} 文件`);
  console.log(`M2 自我指涉的删除说明          ${String(counts.M2).padStart(4)} 行 / ${filesOf('M2')} 文件`);
  console.log(`R  旧实现对比（仅统计，不门禁）   ${String(counts.R).padStart(4)} 行 / ${filesOf('R')} 文件`);
  for (const cls of ['M1', 'M1-inline', 'M2']) {
    const list = hits.filter((h) => h.cls === cls);
    if (!list.length) continue;
    console.log(`\n${cls} 明细（${list.length} 行）：`);
    for (const hit of list.slice(0, 200)) console.log(`  ${hit.file}:${hit.line}  ${hit.text}`);
  }
  console.log(gate === 0 ? '\n✅ M1/M2 已清零' : `\n❌ 待清理 ${gate} 行（M1 ${counts.M1} + M1-inline ${counts['M1-inline']} + M2 ${counts.M2}）`);
}

if (checkMode && gate > 0) process.exit(1);
