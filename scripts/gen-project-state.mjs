#!/usr/bin/env node
/**
 * gen-project-state.mjs —— `docs/PROJECT-STATE.md` 的生成器和校验器（P61-R4）。
 *
 * 为什么：版本、门禁条数、行数、段数、工具代际、限制条数这些「会变的数字」以前散在十几篇文档里，
 * 靠人手同步必然漂移（R1 审计 A3/A4/A20）。规矩改成：**只有本页写数字**，别的文档只引用本页；
 * 数字由本脚本从代码/门禁实测生成，`--check` 与实测不一致直接退出 1（进全量门禁）。
 *
 * 用法：
 *   node scripts/gen-project-state.mjs           # 生成/更新 docs/PROJECT-STATE.md
 *   node scripts/gen-project-state.mjs --check   # 只校验（数字与实测不一致 → 退出码 1）
 *   node scripts/gen-project-state.mjs --print   # 只打印会写进页面的字段（人读）
 *
 * 数据来源（改口径改这里，别改页面）：
 *   · 版本          ← `package.json` 的 `version`
 *   · 门禁文件数    ← `scripts/tests.manifest.json` 的 `counts.gate`（P61-R5 起一条=一个文件）
 *   · 断言数        ← 同一 manifest 的 `counts.asserts`（`assert.*(` / `ok(` / `eq(` 静态调用数）
 *   · bridge.js 行数← `fs.readFileSync('src/bridge.js').split('\n').length - 1`（LF 行数；不用 PowerShell）
 *   · 提示词段数    ← `src/prompt-modules.js` 的 `REGISTRY_VERSION` / `PROMPT_SEGMENTS`
 *   · 工具代际      ← `src/tool-scope.js` 的 `TOOL_GENERATION`
 *   · 手机限制条数  ← `docs/MOBILE.md` §5 的编号条目数
 *   · 文档篇数      ← `docs/**\/*.md` 实际文件数（分列 cases / archive）
 *   · 本地 tag      ← `git tag --list --sort=version:refname`（只读；>24 个只列最近 3 个）
 *   · 镜像状态      ← 本地裸仓库 `<本机路径>` 的 HEAD 与本地 HEAD 比较（只读）
 *
 * 只读：除默认模式写 `docs/PROJECT-STATE.md` 外，不写任何文件；不联网、不改 git 状态。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { REGISTRY_VERSION, PROMPT_SEGMENTS } from '../src/prompt-modules.js';
import { TOOL_GENERATION } from '../src/tool-scope.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STATE_FILE = path.join(ROOT, 'docs', 'PROJECT-STATE.md');
const MIRROR_GIT_DIR = '<本机路径>';

/** 页面字段顺序（`test-project-state` 按这个清单校验「每格非空」）。 */
export const FIELD_LABELS = Object.freeze([
  '版本',
  '门禁文件数',
  '断言数（静态计数）',
  '门禁耗时（全量 8 路 / 快层）',
  'bridge.js 行数',
  '提示词段数',
  '工具代际',
  '手机限制条数',
  '文档篇数',
  '本地 tag',
  '镜像状态',
]);

const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function run(args, opts = {}) {
  return spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: opts.timeout ?? 180_000,
    env: { ...process.env, ...(opts.env ?? {}) },
  });
}

/** 本地日期（不用 toISOString：那是 UTC，凌晨会写成前一天）。 *//** 门禁清单：`scripts/tests.manifest.json`（P61-R5 起唯一真源；gate 条数 = 文件数）。 */
function readManifest() {
  const file = path.join(ROOT, 'scripts', 'tests.manifest.json');
  if (!fs.existsSync(file)) throw new Error('scripts/tests.manifest.json 不存在（跑 node scripts/gen-test-manifest.mjs）');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!manifest.counts || !Number.isInteger(manifest.counts.gate)) throw new Error('tests.manifest.json 缺 counts.gate');
  return manifest;
}

/** 门禁文件数：manifest 里 gate 条数（P61-R5 起「一条 = 一个文件」，文件数与断言数分开记）。 */
function gateTotal() {
  return readManifest().counts.gate;
}

/** 静态断言计数：manifest 里 gate 文件的断言和（口径：assert.*( / ok( / eq(，由 P61-R5 固化）。 */
function assertionCount() {
  const manifest = readManifest();
  if (!Number.isInteger(manifest.counts.asserts)) throw new Error('tests.manifest.json 缺 counts.asserts');
  return { calls: manifest.counts.asserts, files: manifest.counts.gate };
}

/** 门禁耗时：`scripts/gate-timings.json`（`measure-gate-timings.mjs --write` 实测；换机器重跑）。 */
function gateTimings() {
  const file = path.join(ROOT, 'scripts', 'gate-timings.json');
  if (!fs.existsSync(file)) return '（未测：跑 node scripts/measure-gate-timings.mjs --write）';
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return `${data.fullSeconds}s / ${data.fastSeconds}s（${data.cores} 核、${data.concurrency} 路，${data.measuredAt}；` +
    `\`scripts/gate-timings.json\`，\`measure-gate-timings.mjs --write\` 重测）`;
}

/** 手机限制条数：`docs/MOBILE.md` §5 的编号条目数。 */
function mobileLimitCount() {
  const text = readText('docs/MOBILE.md');
  const start = text.indexOf('## 5. ');
  if (start < 0) throw new Error('docs/MOBILE.md 找不到「## 5.」小节');
  const next = text.indexOf('\n## ', start + 4);
  const section = text.slice(start, next < 0 ? text.length : next);
  return section.split('\n').filter((line) => /^\d+\.\s/.test(line)).length;
}

/** 文档篇数：docs 下 md 总数（分列 cases / archive）。 */
function docCounts() {
  const all = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.md')) all.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  };
  walk(path.join(ROOT, 'docs'));
  // 不把自己算进「文档篇数」（否则生成前后会差 1，--check 永远红）。
  const counted = all.filter((p) => p !== 'docs/PROJECT-STATE.md');
  const cases = counted.filter((p) => p.startsWith('docs/cases/')).length;
  const archive = counted.filter((p) => p.startsWith('docs/archive/')).length;
  return { total: counted.length, cases, archive };
}

function git(args, gitDir) {
  const full = gitDir ? ['--git-dir', gitDir, ...args] : args;
  const result = spawnSync('git', full, { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
  if (result.status !== 0) return null;
  return String(result.stdout ?? '').trim();
}

function tagList() {
  // 按版本号排序（不是字典序：否则 v1.0.10 会排到 v1.0.2 前面）。
  const out = git(['tag', '--list', '--sort=version:refname']);
  if (out === null) return { text: '（读不到 git tag）', count: 0 };
  const tags = out ? out.split('\n').filter(Boolean) : [];
  if (!tags.length) return { text: '（暂无本地 tag）', count: 0 };
  // P61-R19 补齐历史 tag 后列表变长：≤24 个全列；再长就「共 N 个 + 最近 3 个」，完整列表用 `git tag`。
  if (tags.length > 24) {
    return {
      text: `共 ${tags.length} 个（只列最近 3 个：${tags.slice(-3).join('、')}；完整列表用 \`git tag\`）`,
      count: tags.length,
    };
  }
  return { text: `共 ${tags.length} 个：${tags.join('、')}`, count: tags.length };
}

function mirrorState() {
  if (!fs.existsSync(MIRROR_GIT_DIR)) return '无本地镜像（`<本机路径>` 不存在；收口时 `git-mirror --apply` 建；不 push、不加远端）';
  // 只记「存在 + 以 --check 为准」，**不记镜像 HEAD**：镜像每同步一次 HEAD 就变，
  // 写进状态页会让 --check 在同步后立刻红（页面永远追不上）。
  return '实体存在（`<本机路径>`）；镜像是否追平以 `git-mirror --check` 为准（不自动跟随；收口时 `--apply`；不 push、不加远端）';
}

/** 实测全部字段（返回 label → value 文本）。 */
export function collectFacts() {
  const pkg = JSON.parse(readText('package.json'));
  const bridge = readText('src/bridge.js').split('\n');
  const asserts = assertionCount();
  const docs = docCounts();
  const tags = tagList();
  return {
    '版本': pkg.version,
    '门禁文件数': `${gateTotal()} 个 gate 测试文件（\`scripts/tests.manifest.json\` 的 gate 条数；P61-R5 起文件数与断言数分开记）`,
    '断言数（静态计数）': `${asserts.calls}（${asserts.files} 个 gate 文件里 \`assert.*(\` / \`ok(\` / \`eq(\` 的调用数；P61-R5 口径收窄为「只算 gate」，旧口径 613 个 test-*.mjs / 27,675 条含非 gate 与插件专项——**数字变小是口径变化，不是断言减少**）`,
    '门禁耗时（全量 8 路 / 快层）': gateTimings(),
    'bridge.js 行数': `${bridge.length - 1}（\`split('\\n').length - 1\`，LF 行数；文件 ${fs.statSync(path.join(ROOT, 'src', 'bridge.js')).size} B）`,
    '提示词段数': `${REGISTRY_VERSION} / ${PROMPT_SEGMENTS.length} 段（\`src/prompt-modules.js\` 的 \`REGISTRY_VERSION\` / \`PROMPT_SEGMENTS\`）`,
    '工具代际': `${TOOL_GENERATION}（\`src/tool-scope.js\`；加参数/动作不算工具）`,
    '手机限制条数': `${mobileLimitCount()}（\`docs/MOBILE.md\` §5 编号条目数）`,
    '文档篇数': `${docs.total} 篇 md（\`docs/\` 下；其中 cases ${docs.cases}、archive ${docs.archive}）`,
    '本地 tag': `${tags.text}（\`git tag --list --sort=version:refname\`；**不 push、不加远端**）`,
    '镜像状态': mirrorState(),
  };
}

function stamp(text) {
  return text;
}

/** 本地日期（不用 toISOString：那是 UTC，凌晨会写成前一天）。 */
function today() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 生成整页文本。`updatedAt` 留给调用方（CHECK 模式忽略时间戳）。 */
export function renderPage(facts, updatedAt = today()) {
  const rows = FIELD_LABELS.map((label) => `| ${label} | ${facts[label]} |`).join('\n');
  return `# 项目状态（PROJECT-STATE）

> **唯一允许写「会变的数字」的地方**：版本、门禁文件数、断言数、\`bridge.js\` 行数、提示词段数、工具代际、
> 手机限制条数、文档篇数、tag、镜像状态。**别的文档只引用本页，不各写一套**（\`scripts/test-doc-single-truth.mjs\` 钉住）。
> **更新于**：${stamp(updatedAt)}（改数字不要手改本页，重跑生成器）
> **生成方式**：\`node scripts/gen-project-state.mjs\`（默认写本页）；\`node scripts/gen-project-state.mjs --check\`
> 只校验——数字与实测不一致就退出 1，已进全量门禁（\`scripts/test-project-state.mjs\`）。
> **口径提醒**：本页数字是**生成那一刻**的实测；「没验」的事项不写在这里，写 \`SESSION-BRIEF.md\` 的「已知未验与偏差」。

## 1. 现在这一版

| 项 | 值 |
| --- | --- |
${rows}

## 2. 这页是怎么来的（数据来源）

| 字段 | 来源 | 读法 |
| --- | --- | --- |
| 版本 | \`package.json\` | \`version\` 字段 |
| 门禁文件数 | \`scripts/tests.manifest.json\` | \`counts.gate\`（gate 条数 = 文件数） |
| 断言数（静态计数） | 同一 manifest | \`counts.asserts\`（\`assert.*(\` / \`ok(\` / \`eq(\` 调用数；**P61-R5 口径：只算 gate**） |
| 门禁耗时（全量 8 路 / 快层） | \`scripts/gate-timings.json\` | \`measure-gate-timings.mjs --write\` 实测（换机器重跑，别手改） |
| \`bridge.js\` 行数 | \`src/bridge.js\` | \`fs.readFileSync(...).split('\\n').length - 1\`（LF 行数；不用 PowerShell） |
| 提示词段数 | \`src/prompt-modules.js\` | \`REGISTRY_VERSION\` / \`PROMPT_SEGMENTS.length\` |
| 工具代际 | \`src/tool-scope.js\` | \`TOOL_GENERATION\` |
| 手机限制条数 | \`docs/MOBILE.md\` | §5 的编号条目数 |
| 文档篇数 | \`docs/**/*.md\` | 实际文件数（分列 cases / archive） |
| 本地 tag | \`git tag --list --sort=version:refname\` | 只读；本页不 push；超过 24 个只列最近 3 个 |
| 镜像状态 | \`<本机路径>\` | 只记「存在 + 以 \`--check\` 为准」，**不记 HEAD**（镜像每同步一次 HEAD 就变，页面永远追不上）；追平以 \`git-mirror --check\` 为准 |

## 3. 改数字的规矩

1. 代码变少/变多、门禁数变、版本 bump 之后：跑 \`node scripts/gen-project-state.mjs\`，把本页一起提交。
2. 其它文档**不许**写这些数字：要引用就写「见 \`PROJECT-STATE.md\`」（\`test-doc-single-truth\` 会扫稳定层文档）。
3. 全量门禁里 \`test-project-state\` 会跑 \`--check\`：忘了重跑就会红。
`;
}

/** 从页面文本里取 §1「| label | value |」→ Map（只认 §1，§2 的来源表不是状态）。 */
export function parsePage(text) {
  const start = text.indexOf('## 1. ');
  const end = text.indexOf('\n## 2. ');
  const section = start < 0 ? text : text.slice(start, end < 0 ? text.length : end);
  const map = new Map();
  for (const line of section.split('\n')) {
    const match = /^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|\s*$/.exec(line);
    if (match) map.set(match[1], match[2]);
  }
  return map;
}

function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const print = args.includes('--print');
  let facts;
  try {
    facts = collectFacts();
  } catch (error) {
    console.error(`❌ gen-project-state：读不到实测数据 —— ${error.message}`);
    process.exit(1);
  }

  if (print) {
    for (const label of FIELD_LABELS) console.log(`${label}: ${facts[label]}`);
    return;
  }

  if (!check) {
    const page = renderPage(facts);
    fs.writeFileSync(STATE_FILE, page);
    console.log(`✅ 已生成 docs/PROJECT-STATE.md（${Buffer.byteLength(page)} B，${FIELD_LABELS.length} 个字段）`);
    for (const label of FIELD_LABELS) console.log(`   ${label}: ${facts[label]}`);
    return;
  }

  if (!fs.existsSync(STATE_FILE)) {
    console.error('❌ gen-project-state --check：docs/PROJECT-STATE.md 不存在');
    process.exit(1);
  }
  const page = parsePage(fs.readFileSync(STATE_FILE, 'utf8'));
  const problems = [];
  for (const label of FIELD_LABELS) {
    const actual = page.get(label);
    if (actual === undefined) { problems.push(`${label}：页面里没有这一行`); continue; }
    if (actual !== facts[label]) problems.push(`${label}：页面写「${actual}」，实测「${facts[label]}」`);
  }
  if (problems.length) {
    console.error(`❌ docs/PROJECT-STATE.md 与实测不一致 ${problems.length} 处（跑 node scripts/gen-project-state.mjs 重生成）：`);
    for (const problem of problems) console.error(`   - ${problem}`);
    process.exit(1);
  }
  console.log(`✅ docs/PROJECT-STATE.md 与实测一致（${FIELD_LABELS.length} 个字段）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
