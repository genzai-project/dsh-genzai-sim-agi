#!/usr/bin/env node
// @domain ui,voice-pet,mobile
/**
 * test-p79-visible-copy.mjs —— P79-S7（R18–R20）：用户可见文案的「工单号 / 技术词 / 环境变量名」门禁。
 *
 * 为什么（D6-FE-01/FE-02 的收尾）：P79-S3 已经把桌宠/手机/桌面的工单号清成 0，但清的是「当时看得见的
 * 那几个文件」；没有门禁，下一轮又会从 `S4 固定开：…`、`home_inner_state`、`$GENZAI_PROGRAM\\_work`
 * 这类写法长回来。本门禁把 S3 的口径钉住，并且**只扫可见字符串**，不误伤代码。
 *
 * 口径：
 *   1. **先剥注释、再抽字符串/模板字面量**（自带 JS 词法：正确跳过正则字面量，字符串里的 `//` 不当注释）。
 *      注释里的工单号是合法的（「工单号只留代码注释」），CSS 类名/变量名/内部映射键不是文案。
 *   2. **只认「像文案」的字面量**：含中文或含空白的才算文案；整段没有任何空白/CJK 的是标识符
 *      （`inner-state.json`、`mcp__genzai__qq_status`、`home_pet`、`qbw-inner-state` 这类路由/模块名/
 *      配置键/工具标识/文件名），不报。这条是避免「把变量名当文案」的关键，也是唯一的结构性豁免，
 *      因此不需要按文件列白名单。
 *   3. **扫描面**分两层：
 *      · `surfaces`（全部规则）：桌面 UI `src-ui/*.js`、桌宠 `pet-app/src`、手机 `mobile`；
 *      · `page-copy`（只查工单号）：插件 `lib/` 与桥接里会显示到页面上的文案（`src/bridge/routes`、
 *        `src/bridge/wechat`、`src/wechat`、`src/capabilities`）。这些是服务端返回给页面的提示/错误文案。
 *   4. **豁免表** `scripts/p79-visible-copy-exemptions.json`：`?`/折叠里解释「走哪个工具/哪个变量」的
 *      操作指引，逐条登记（rule + file + fragment + reason）；条目必须真命中，否则算过期，报红。
 *   5. **基线** `scripts/p79-visible-copy-baseline.json`：S3 范围外**已知**残留（页面提示里的阶段号、
 *      日志前缀等），按 (rule, file) 记数，**只许降不许升**：多了报红（新增即红），少了也报红
 *      （基线过期，必须下调，别让基线变成收藏夹）。
 *   6. 正/负用例：`scripts/fixtures/p79-visible-copy-fixtures.json`（每条规则一个负例，另有
 *      「注释/标识符/正则里的引号」正例证明不误报）。
 *
 * 用法：
 *   node scripts/test-p79-visible-copy.mjs            # 门禁
 *   node scripts/test-p79-visible-copy.mjs --report   # 只打印命中（写报告/调基线用）
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXEMPTIONS_FILE = path.join(ROOT, 'scripts', 'p79-visible-copy-exemptions.json');
const BASELINE_FILE = path.join(ROOT, 'scripts', 'p79-visible-copy-baseline.json');
const FIXTURES_FILE = path.join(ROOT, 'scripts', 'fixtures', 'p79-visible-copy-fixtures.json');

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── JS 词法：剥注释 + 抽字符串/模板字面量（正则字面量不会把后面的引号当字符串开头）────────────
const KEYWORDS_BEFORE_REGEX = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'do', 'else',
  'case', 'yield', 'await', 'throw',
]);

/** @returns {{ text: string, line: number }[]} 源码里的字符串/模板字面量（不含注释、不含正则字面量）。 */
export function extractLiterals(src) {
  const literals = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  let regexAllowed = true;
  let brace = 0;
  let mode = 'code'; // code | tpl
  let buf = '';
  let startLine = 1;
  const tplStack = [];
  const pushBuf = () => { if (buf.length) literals.push({ text: buf, line: startLine }); buf = ''; };

  while (i < n) {
    const ch = src[i];
    if (mode === 'tpl') {
      if (ch === '\\') { if (src[i + 1] === '\n') line += 1; buf += src[i + 1] ?? ''; i += 2; continue; }
      if (ch === '\n') { line += 1; buf += ch; i += 1; continue; }
      if (ch === '`') { pushBuf(); mode = 'code'; regexAllowed = false; i += 1; continue; }
      if (ch === '$' && src[i + 1] === '{') { pushBuf(); mode = 'code'; tplStack.push(brace); brace += 1; regexAllowed = true; i += 2; continue; }
      buf += ch; i += 1; continue;
    }
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i += 1; continue; }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { if (src[i] === '\n') line += 1; i += 1; }
      i += 2; continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch; startLine = line; buf = ''; i += 1;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { if (src[i + 1] === '\n') line += 1; buf += src[i + 1] ?? ''; i += 2; continue; }
        if (c === '\n') { line += 1; buf += c; i += 1; continue; }
        if (c === quote) { i += 1; break; }
        buf += c; i += 1;
      }
      pushBuf(); regexAllowed = false; continue;
    }
    if (ch === '`') { mode = 'tpl'; startLine = line; buf = ''; i += 1; continue; }
    if (ch === '/' && regexAllowed) {
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '\n') { line += 1; break; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i += 1; closed = true; break; }
        i += 1;
      }
      if (closed) { while (i < n && /[a-z]/.test(src[i])) i += 1; }
      regexAllowed = false; continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      regexAllowed = KEYWORDS_BEFORE_REGEX.has(src.slice(start, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < n && /[A-Za-z0-9._]/.test(src[i])) i += 1;
      regexAllowed = false; continue;
    }
    if (ch === '{') { brace += 1; regexAllowed = true; i += 1; continue; }
    if (ch === '}') {
      brace -= 1;
      if (tplStack.length && brace === tplStack[tplStack.length - 1]) { tplStack.pop(); mode = 'tpl'; i += 1; continue; }
      regexAllowed = true; i += 1; continue;
    }
    if (ch === ')' || ch === ']') { regexAllowed = false; i += 1; continue; }
    if ((ch === '+' || ch === '-') && src[i + 1] === ch) { regexAllowed = false; i += 2; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }
    regexAllowed = true; i += 1; continue;
  }
  return literals;
}

/** 像文案的字面量：含中文或含空白。没有空白/CJK 的整段是标识符（工具名/路由/配置键/文件名）。 */
const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
export function looksLikeCopy(text) {
  return CJK.test(text) || /\s/.test(String(text).trim());
}

// ── 扫描面 ────────────────────────────────────────────────────────────────
const SURFACES = [
  { id: 'desktop-ui', dir: 'plugins/dsh-genzai-sim-agi/src-ui', exts: ['.js'] },
  { id: 'pet-app', dir: 'plugins/dsh-genzai-sim-agi/pet-app/src', exts: ['.js', '.cjs'], exclude: [/\/vendor\//, /\/node_modules\//] },
  { id: 'mobile-web', dir: 'plugins/dsh-genzai-sim-agi/mobile', exts: ['.js'], exclude: [/\/vendor\//] },
];
const PAGE_COPY = [
  { id: 'plugin-lib', dir: 'plugins/dsh-genzai-sim-agi/lib', exts: ['.js'], exclude: [/client\.js$/, /\/vendor\//] },
  { id: 'bridge-routes', dir: 'src/bridge/routes', exts: ['.js'] },
  { id: 'bridge-wechat', dir: 'src/bridge/wechat', exts: ['.js'] },
  { id: 'wechat-helper', dir: 'src/wechat', exts: ['.js'] },
  { id: 'capability-cards', dir: 'src/capabilities', exts: ['.js'] },
];
const AREAS = [
  ...SURFACES.map((area) => ({ ...area, scope: 'surfaces' })),
  ...PAGE_COPY.map((area) => ({ ...area, scope: 'page-copy' })),
];

// ── 规则表 ────────────────────────────────────────────────────────────────
// 只拦「已经修过 / 明确不该外露」的几类词；不是满屏正则。
const RULES = [
  {
    id: 'ticket-number',
    re: /\b[SRP]\d{1,2}\b/g,
    scopes: ['surfaces', 'page-copy'],
    why: '用户可见文案不出现工单号（S3/S4/R13/P79 只留源码注释，说功能名）',
  },
  {
    id: 'home-tool-name',
    re: /\bhome_[a-z][a-z0-9_]*/g,
    scopes: ['surfaces'],
    why: '常显文案不写 home_* 工具名（说「让 ta 自己更新心情」这类人话；问号里的操作指引逐条豁免）',
  },
  {
    id: 'mcp-tool-full-name',
    re: /mcp__(?:genzai|paint)__/g,
    scopes: ['surfaces'],
    why: '页面不写 mcp__genzai__/mcp__paint__ 全名（短名 + 动态 fullName 由接口给）',
  },
  {
    id: 'inner-state-key',
    re: /inner-state/g,
    scopes: ['surfaces'],
    why: '内部文件名/键名不进文案（说「心情记录」/「内心活动」）',
  },
  {
    id: 'reserved2-key',
    re: /reserved2/g,
    scopes: ['surfaces'],
    why: '旧运行模式值不进文案（说「预留位（当前版本不用，先别填）」）',
  },
  {
    id: 'feature-disabled-enum',
    re: /FEATURE_DISABLED/g,
    scopes: ['surfaces'],
    why: '接口枚举不进文案（说「功能未开启」），映射键/内部比较不是文案（标识符过滤已排除）',
  },
  {
    id: 'env-var-path',
    re: /\$(?:GENZAI_PROGRAM|GENZAI_DATA|DSH_HOME)\b/g,
    scopes: ['surfaces'],
    why: '常显路径统一走显示格式化器（「程序目录\\_work」），不露环境变量名',
  },
];

// ── 文件收集 ──────────────────────────────────────────────────────────────
function walk(dir, acc = [], depth = 0) {
  if (depth > 9) return acc;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', '.git', '__pycache__', 'build', '.gradle', 'vendor', 'dist'].includes(entry.name)) continue;
      walk(full, acc, depth + 1);
    } else acc.push(full);
  }
  return acc;
}

/** 扫描面内的文件（相对仓库根、正斜杠）。 */
function scannedFiles() {
  const out = [];
  for (const area of AREAS) {
    const base = path.join(ROOT, area.dir);
    for (const full of walk(base)) {
      if (!area.exts.includes(path.extname(full).toLowerCase())) continue;
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      const inner = path.relative(base, full).replace(/\\/g, '/');
      if ((area.exclude || []).some((re) => re.test(inner) || re.test(rel))) continue;
      out.push({ file: rel, scope: area.scope });
    }
  }
  return out.sort((a, b) => (a.file < b.file ? -1 : 1));
}

const SCOPE_BY_FILE = new Map(scannedFiles().map((entry) => [entry.file, entry.scope]));

/** 纯函数：给定「文件 + 源码」，返回命中 [{ rule, file, line, match, text }]。 */
export function scanSource(file, src) {
  const scope = SCOPE_BY_FILE.get(file) ?? fileScopeHeuristic(file);
  if (!scope) return [];
  const hits = [];
  for (const literal of extractLiterals(src)) {
    // 模板字面量里可能嵌着页面内联脚本（如 executeJavaScript(`...`)），里面整行的 `// 注释`
    // 是代码注释不是文案；只剥「整行以 // 开头」的内容（URL 里的 // 不会在行首，不受影响）。
    const scanText = literal.text.includes('\n') ? literal.text.replace(/^[ \t]*\/\/.*$/gm, '') : literal.text;
    if (!looksLikeCopy(scanText)) continue;
    for (const rule of RULES) {
      if (!rule.scopes.includes(scope)) continue;
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(scanText))) {
        hits.push({ rule: rule.id, file, line: literal.line, match: match[0], text: literal.text.trim() });
        if (match[0].length === 0) rule.re.lastIndex += 1;
      }
    }
  }
  return hits;
}

/** 夹具用：按路径猜扫描面（与正式扫描同一套前缀规则）。 */
function fileScopeHeuristic(file) {
  const rel = String(file).replace(/\\/g, '/');
  for (const area of AREAS) {
    if (rel.startsWith(`${area.dir}/`)) return area.scope;
  }
  return null;
}

// ── 豁免 / 基线 ───────────────────────────────────────────────────────────
function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
const exemptions = readJson(EXEMPTIONS_FILE, { entries: [] });
const baseline = readJson(BASELINE_FILE, { entries: [] });
const fixtures = readJson(FIXTURES_FILE, { positive: [], negative: [] });

const allHits = [];
for (const file of SCOPE_BY_FILE.keys()) {
  let src;
  try { src = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch { continue; }
  allHits.push(...scanSource(file, src));
}

if (process.argv.includes('--report')) {
  const grouped = new Map();
  for (const hit of allHits) {
    const key = `${hit.rule} | ${hit.file}`;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(hit);
  }
  for (const [key, list] of [...grouped.entries()].sort()) {
    console.log(`\n## ${key} ×${list.length}`);
    for (const hit of list) console.log(`   :${hit.line} «${hit.match}» ${hit.text.slice(0, 200)}`);
  }
  console.log(`\n合计 ${allHits.length} 处 / ${new Set(allHits.map((h) => h.file)).size} 文件`);
  process.exit(0);
}

// 豁免：rule + file + fragment（片段必须能在该文件该规则的命中里找到）
const usedExemptions = new Map();
const remaining = [];
for (const hit of allHits) {
  const exempt = (exemptions.entries || []).find((entry) => entry.rule === hit.rule
    && entry.file === hit.file
    && String(hit.text).includes(entry.fragment));
  if (exempt) {
    usedExemptions.set(exempt, (usedExemptions.get(exempt) || 0) + 1);
    continue;
  }
  remaining.push(hit);
}

let exemptCount = 0;
for (const entry of exemptions.entries || []) {
  const hits = usedExemptions.get(entry) || 0;
  exemptCount += hits;
  ok(hits > 0, `豁免有效：${entry.rule} · ${entry.file} · ${String(entry.fragment).slice(0, 24)}`, '条目未命中任何可见字符串，请删掉（豁免会过期）');
  ok(String(entry.reason || '').trim().length >= 8, `豁免有理由：${entry.rule} · ${entry.file}`);
  ok(String(entry.where || '').trim().length >= 2, `豁免除注明位置（常显/问号/折叠/日志）：${entry.rule} · ${entry.file}`);
}

// 基线：按 (rule, file) 计数的已知残留，只许降不许升
const actualCounts = new Map();
for (const hit of remaining) {
  const key = `${hit.rule} | ${hit.file}`;
  actualCounts.set(key, (actualCounts.get(key) || 0) + 1);
}
const baselineByKey = new Map((baseline.entries || []).map((entry) => [`${entry.rule} | ${entry.file}`, entry]));
const grown = [];
const shrunk = [];
const unlisted = [];
for (const [key, entry] of baselineByKey) {
  const actual = actualCounts.get(key) || 0;
  if (actual > entry.count) grown.push(`${key}：${actual} > 基线 ${entry.count}（新增即红）`);
  else if (actual < entry.count) shrunk.push(`${key}：${actual} < 基线 ${entry.count}（已修就下调基线）`);
  if (!String(entry.reason || '').trim().length) unlisted.push(key);
}
for (const key of actualCounts.keys()) {
  if (!baselineByKey.has(key)) unlisted.push(`${key} ×${actualCounts.get(key)}（未登记）`);
}

ok((baseline.entries || []).length > 0, `基线已登记（${(baseline.entries || []).length} 条：S3 范围外已知残留）`);
ok((exemptions.entries || []).length > 0, `豁免表已登记（${(exemptions.entries || []).length} 条：问号/折叠里的操作指引）`);
ok(unlisted.length === 0, '没有未登记的可见文案命中（新增命中要么改文案，要么逐条登记豁免/基线）', unlisted.length ? `\n   - ${unlisted.join('\n   - ')}` : '');
ok(grown.length === 0, '基线只许降不许升（没有新增命中）', grown.length ? `\n   - ${grown.join('\n   - ')}` : '');
ok(shrunk.length === 0, '基线与实测一致（修掉就下调基线，别让基线变成收藏夹）', shrunk.length ? `\n   - ${shrunk.join('\n   - ')}` : '');
ok(allHits.length > 0, '扫描器确实扫到了存量命中（不是空扫）', '0 命中：检查扫描面/词法');

// 扫描面自检：任务要求覆盖 pet-app/src 与 lib/pet-menu.js，别因为目录改名悄悄漏扫
ok(SCOPE_BY_FILE.has('plugins/dsh-genzai-sim-agi/lib/pet-menu.js'), 'lib/pet-menu.js 在扫描面内（桌宠菜单文案）');
ok([...SCOPE_BY_FILE.keys()].some((file) => file.startsWith('plugins/dsh-genzai-sim-agi/pet-app/src/renderer/')), 'pet-app/src 在扫描面内（桌宠渲染层）');
ok([...SCOPE_BY_FILE.keys()].some((file) => file.startsWith('plugins/dsh-genzai-sim-agi/src-ui/')), 'src-ui 在扫描面内（桌面 UI）');

// ── 正/负用例 ──────────────────────────────────────────────────────────────
const FIXTURE_UI = 'plugins/dsh-genzai-sim-agi/src-ui/__fixture__.js';
const FIXTURE_PET = 'plugins/dsh-genzai-sim-agi/pet-app/src/renderer/__fixture__.js';
for (const item of fixtures.positive) {
  const hits = scanSource(item.file || FIXTURE_UI, item.text);
  ok(hits.length === 0, `fixtures 正例（不误报）：${item.name}`, hits.map((h) => `${h.rule} «${h.match}»`).join('；'));
}
for (const item of fixtures.negative) {
  const hits = scanSource(item.file || FIXTURE_UI, item.text);
  const got = [...new Set(hits.map((h) => h.rule))].sort();
  const want = [...new Set(item.expect)].sort();
  ok(want.every((rule) => got.includes(rule)), `fixtures 负例（该红的会红）：${item.name}`, `实际 ${got.join(',') || '无命中'}`);
  if (item.expectEach) {
    ok(item.expectEach.every((rule) => hits.filter((h) => h.rule === rule).length === 1),
      `fixtures 负例逐条命中：${item.name}`, hits.map((h) => `${h.rule}@${h.line}`).join('；'));
  }
}
ok(fixtures.positive.length >= 4 && fixtures.negative.length >= 7, `正/负夹具齐全（${fixtures.positive.length} 正 / ${fixtures.negative.length} 负）`);

if (failures.length) {
  console.error(`\n❌ test-p79-visible-copy：${passed} 项通过，${failures.length} 项失败（命中 ${allHits.length}：豁免 ${exemptCount}、基线 ${remaining.length}）`);
  console.error(` - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-p79-visible-copy：${passed} 项通过（命中 ${allHits.length} 处：豁免 ${exemptCount}、已知残留 ${remaining.length}；`
  + `规则 ${RULES.length} 条、豁免 ${(exemptions.entries || []).length} 条、基线 ${(baseline.entries || []).length} 条）`);
