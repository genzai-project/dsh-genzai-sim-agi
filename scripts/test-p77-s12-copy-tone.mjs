// @domain ui
// P77-S12（R38–R39）用户可见文案泛称门禁：默认小写 ta，拦未豁免的“她/她的”与大写 TA。
//
// 口径（CONTRACT §3.1）：
//   · 扫描范围：桌面 UI（src-ui/*.js|css）、插件 lib 返回文案、手机 PWA、Android 壳、核心里面向 UI/提示词的字符串、
//     随包文档（docs 除 archive/cases、根 README/README.en/RULES/NOTICE/LICENSE、插件 README、wechat-helper README）。
//     P79-S7 扩面：桌宠 Electron（`pet-app/src`，排除 vendor/node_modules）也在扫描面内——D6-FE-04 指出的缺口。
//   · 先剥注释再扫；注释里的“她”与内部标识不算产品文案。
//   · 豁免表 `scripts/p77-s12-copy-exemptions.json`：整文件（历史台账/旧版本记录）或精确片段（内部正则/引号内反例），
//     每条必须带理由且必须命中；豁免过期同样报红。
//   · 句首也不写大写 Ta/TA：可见文案里出现独立大写 TA 同样失败（历史引用与内部注释除外）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXEMPTIONS_FILE = path.join(ROOT, 'scripts', 'p77-s12-copy-exemptions.json');

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 注释剥离（保留换行与长度；字符串/模板字面量/正则字面量里的 //、/* 不算注释）────────
// 词法器必须认识 `/regex/`：正则字符集里可以出现引号（如 `/[^\s"'，；、）)]+/`），
// 不认就会把 `"` 当字符串开头、一路吃到文件末尾，后面注释里的「她」会被当成文案（误报），
// 且真正的字符串区间会错位（漏报）。只剥注释、不改其它字符位置。
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'do', 'else',
  'case', 'yield', 'await', 'throw',
]);
function stripComments(src) {
  const out = src.split('');
  let i = 0;
  let state = 'code';
  let regexAllowed = true;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'line') {
      if (ch === '\n') state = 'code';
      else out[i] = ' ';
      i += 1;
      continue;
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'code'; continue; }
      if (ch !== '\n') out[i] = ' ';
      i += 1;
      continue;
    }
    if (state === 'dq' || state === 'sq' || state === 'tpl') {
      if (ch === '\\') { i += 2; continue; }
      const quote = state === 'dq' ? '"' : state === 'sq' ? "'" : '`';
      if (ch === quote) { state = 'code'; regexAllowed = false; }
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'line'; continue; }
    if (ch === '/' && next === '*') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'block'; continue; }
    if (ch === '/' && regexAllowed) {
      i += 1;
      let inClass = false;
      while (i < src.length) {
        const c = src[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '\n') break;
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { i += 1; break; }
        i += 1;
      }
      while (i < src.length && /[a-z]/.test(src[i])) i += 1;
      regexAllowed = false;
      continue;
    }
    if (ch === '"') { state = 'dq'; regexAllowed = false; i += 1; continue; }
    if (ch === "'") { state = 'sq'; regexAllowed = false; i += 1; continue; }
    if (ch === '`') { state = 'tpl'; regexAllowed = true; i += 1; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      const from = i;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      regexAllowed = REGEX_KEYWORDS.has(src.slice(from, i));
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < src.length && /[0-9A-Za-z_.]/.test(src[i])) i += 1;
      regexAllowed = false;
      continue;
    }
    if (ch === ')' || ch === ']') { regexAllowed = false; i += 1; continue; }
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }
    regexAllowed = true;
    i += 1;
  }
  return out.join('');
}
function stripHtmlComments(src) {
  return src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}
function visibleText(file, src) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.css' || ext === '.kt' || ext === '.java' || ext === '.py') return stripComments(src);
  if (ext === '.html' || ext === '.xml') return stripComments(stripHtmlComments(src));
  return src; // md / yml：正文与代码块都算文档内容
}

const AREAS = [
  { area: 'desktop-ui', dir: 'plugins/dsh-genzai-sim-agi/src-ui', exts: ['.js', '.css'], exclude: [] },
  { area: 'plugin-lib', dir: 'plugins/dsh-genzai-sim-agi/lib', exts: ['.js'], exclude: [/client\.js$/] },
  { area: 'pet-app', dir: 'plugins/dsh-genzai-sim-agi/pet-app/src', exts: ['.js', '.cjs', '.html', '.css'], exclude: [/\/vendor\//, /\/node_modules\//] },
  { area: 'plugin-root', files: ['plugins/dsh-genzai-sim-agi/README.md', 'plugins/dsh-genzai-sim-agi/qq-tool-restrict.mjs', 'plugins/dsh-genzai-sim-agi/wechat-tool-restrict.mjs', 'plugins/dsh-genzai-sim-agi/genzai-tool-restrict.mjs', 'plugins/dsh-genzai-sim-agi/cordis.patch.yml'] },
  { area: 'mobile-web', dir: 'plugins/dsh-genzai-sim-agi/mobile', exts: ['.js', '.html', '.css', '.json'], exclude: [/\/vendor\//] },
  { area: 'android', dir: 'android', exts: ['.js', '.html', '.css', '.xml', '.kt', '.java', '.json'], exclude: [/\/build\//, /\/vendor\//, /gradle/] },
  { area: 'src', dir: 'src', exts: ['.js'], exclude: [/\/vendor\//] },
  { area: 'docs', dir: 'docs', exts: ['.md'], exclude: [/^archive\//, /^cases\//] },
  { area: 'root-docs', files: ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'SECURITY.md', 'NOTICE', 'LICENSE', 'RULES.md'] },
  { area: 'wechat-helper', files: ['wechat-helper/README.md', 'wechat-helper/probe.py', 'wechat-helper/helper/fake_adapter.py', 'wechat-helper/helper/real_adapter.py', 'wechat-helper/helper/service.py'] },
  { area: 'presets', files: ['dsh/agent-presets/genzai-main/agent.cordis.yml', 'plugins/dsh-genzai-sim-agi/presets/genzai-main.patch.yml'] },
];

function walk(dir, acc = [], depth = 0) {
  if (depth > 9) return acc;
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const ent of ents) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (['node_modules', '.git', '__pycache__', 'build', '.gradle', 'vendor'].includes(ent.name)) continue;
      walk(full, acc, depth + 1);
    } else acc.push(full);
  }
  return acc;
}

// 返回 [{ file, line, text }]；text 是剥注释后的该行（trim）。
const scanned = new Set();
function collectHits() {
  const hits = [];
  for (const area of AREAS) {
    const files = [];
    if (area.files) {
      for (const f of area.files) { const full = path.join(ROOT, f); if (fs.existsSync(full)) files.push(full); }
    } else {
      for (const full of walk(path.join(ROOT, area.dir))) {
        const ext = path.extname(full).toLowerCase();
        if (!area.exts.includes(ext)) continue;
        const relDir = path.relative(path.join(ROOT, area.dir), full).replace(/\\/g, '/');
        if ((area.exclude || []).some((re) => re.test(relDir))) continue;
        files.push(full);
      }
    }
    for (const full of files) {
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      scanned.add(rel);
      let src; try { src = fs.readFileSync(full, 'utf8'); } catch { continue; }
      if (!/她|(?<![A-Za-z])TA(?![A-Za-z])/.test(src)) continue;
      const clean = visibleText(full, src);
      const rawLines = src.split('\n');
      const cleanLines = clean.split('\n');
      for (let i = 0; i < rawLines.length; i += 1) {
        const cleanLine = cleanLines[i] || '';
        const rawTrim = rawLines[i].trim();
        const isCommentLine = /^(\/\/|\/\*|\*|<!--|#\s)/.test(rawTrim);
        if (isCommentLine) continue;
        if (/她/.test(cleanLine)) hits.push({ area: area.area, file: rel, line: i + 1, text: cleanLine.trim(), kind: 'her' });
        if (/(?<![A-Za-z])TA(?![A-Za-z])/.test(cleanLine)) hits.push({ area: area.area, file: rel, line: i + 1, text: cleanLine.trim(), kind: 'TA' });
      }
    }
  }
  return hits;
}

const exemptions = JSON.parse(fs.readFileSync(EXEMPTIONS_FILE, 'utf8'));
const fileRules = exemptions.files || [];
const lineRules = exemptions.lines || [];
// P79-S7：`debt` 是「已知残留」计数（按文件、只许降不许升）。整文件豁免只给历史台账/旧版本记录，
// 真实待改的可见文案用 debt 记账：多了报红（新增即红），少了也报红（改了就把该条删掉/下调）。
const debtRules = exemptions.debt || [];
const hits = collectHits();
let exempted = 0;
const uncoveredHits = [];
for (const hit of hits) {
  const byFile = fileRules.find((rule) => hit.file === rule.file || (rule.prefix && hit.file.startsWith(rule.prefix)));
  if (byFile) { exempted += 1; byFile.hits = (byFile.hits || 0) + 1; continue; }
  // 片段豁免：同一文件、片段在行内出现；按“该行含片段”覆盖这一行的全部同类命中。
  const byLine = lineRules.filter((rule) => rule.file === hit.file && hit.text.includes(rule.fragment));
  if (byLine.length) { exempted += 1; byLine[0].hits = (byLine[0].hits || 0) + 1; continue; }
  uncoveredHits.push(hit);
}

// ── 已知残留（debt）：按文件计数，只许降不许升 ────────────────────────────────────
const debtActual = new Map();
for (const hit of uncoveredHits) debtActual.set(hit.file, (debtActual.get(hit.file) || 0) + 1);
const debtByFile = new Map(debtRules.map((rule) => [rule.file, rule]));
let debtCount = 0;
for (const rule of debtRules) {
  const actual = debtActual.get(rule.file) || 0;
  debtCount += actual;
  ok(actual > 0, `已知残留条目有效：${rule.file} · ${rule.reason}`, '文件已无未豁免命中：请从 debt 删除该条');
  ok(actual <= rule.count, `已知残留不新增：${rule.file}（${actual} ≤ ${rule.count}）`, `新增 ${actual - rule.count} 处：先改文案，别加计数`);
  ok(String(rule.reason || '').trim().length >= 8, `已知残留有理由：${rule.file}`);
}
const debtUnlisted = [...debtActual.entries()].filter(([file]) => !debtByFile.has(file));
ok(debtUnlisted.length === 0, '没有未登记的可见文案命中（新增命中要么改文案，要么登记 debt/豁免）',
  debtUnlisted.length ? `\n   - ${debtUnlisted.map(([file, count]) => `${file} ×${count}`).join('\n   - ')}` : '');
const uncovered = debtUnlisted.map(([file, count]) => `${file} ×${count}（未登记）`);

// ── 豁免表必须有效：整文件至少命中一次、片段必须真实存在且命中 ─────────────────────
for (const rule of fileRules) {
  ok((rule.hits || 0) > 0, `豁免有效（整文件）：${rule.file || rule.prefix} · ${rule.reason}`, '文件已无命中，请从豁免表删除');
  ok(String(rule.reason || '').trim().length >= 6, `豁免有理由：${rule.file || rule.prefix}`);
}
for (const rule of lineRules) {
  ok((rule.hits || 0) > 0, `豁免有效（片段）：${rule.file}:${rule.line} · ${rule.reason}`, `片段未命中：${rule.fragment}`);
  ok(String(rule.reason || '').trim().length >= 6, `豁免有理由：${rule.file}:${rule.line}`);
}

ok(hits.length > 0, '扫描器确实扫到了存量面上的命中（不是空扫）', '0 命中：检查扫描范围/正则');
ok(uncovered.length === 0, `用户可见文案无未登记的“她/她的”与大写 TA（命中 ${hits.length} 行：豁免 ${exempted}、已知残留 ${debtCount}、未登记文件 ${uncovered.length}）`, uncovered.length ? `\n   - ${uncovered.join('\n   - ')}` : '');

// ── 扫描面自检（P79-S7 扩面）：D6-FE-04 的两个缺口不能因为目录改名/排除规则又漏掉 ─────────
ok(scanned.has('plugins/dsh-genzai-sim-agi/lib/pet-menu.js'), 'lib/pet-menu.js 在 plugin-lib 覆盖内（桌宠菜单文案）');
ok([...scanned].some((file) => file.startsWith('plugins/dsh-genzai-sim-agi/pet-app/src/')), 'pet-app/src 在扫描面内（桌宠 Electron 渲染层/主进程）');
ok(scanned.has('plugins/dsh-genzai-sim-agi/pet-app/src/renderer/menu.js') && scanned.has('plugins/dsh-genzai-sim-agi/pet-app/src/main.js'), 'pet-app 的 menu.js 与 main.js 都被扫到（不是只覆盖一个子目录）');

// 生成物 lib/client.js 是 src-ui 的拼接产物（含 CSS 注释与 // 注释），由 test-ui-build 校验“源=产物”；
// 本门禁只扫源，不对大体量生成物做易误伤的注释剥离。

// ── 扫描器自检：字符串里的“她”必须被抓到，纯注释里的不误报 ─────────────────────────
function selfCheck(src) {
  const clean = visibleText('x.js', src);
  return clean.split('\n').filter((line) => /她/.test(line)).length;
}
ok(selfCheck('const a = "她答应";\n') === 1, '自检：字符串中的“她”会被拦');
ok(selfCheck('// 她\nconst a = 1;\n') === 0, '自检：注释中的“她”不误报');

// ── 排版约定：可见文案里 ta 与中文之间用半角空格（不是 ta的/让ta）────────────────────
const badSpacing = [];
for (const area of AREAS) {
  // 扫“ta 紧贴中文”的写法；只看字符串/文档正文，注释已剥离。
  const files = [];
  if (area.files) { for (const f of area.files) { const full = path.join(ROOT, f); if (fs.existsSync(full)) files.push(full); } }
  else {
    for (const full of walk(path.join(ROOT, area.dir))) {
      const ext = path.extname(full).toLowerCase();
      if (!area.exts.includes(ext)) continue;
      const relDir = path.relative(path.join(ROOT, area.dir), full).replace(/\\/g, '/');
      if ((area.exclude || []).some((re) => re.test(relDir))) continue;
      files.push(full);
    }
  }
  for (const full of files) {
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    if (fileRules.some((rule) => rel === rule.file || (rule.prefix && rel.startsWith(rule.prefix)))) continue;
    let src; try { src = fs.readFileSync(full, 'utf8'); } catch { continue; }
    if (!/\bta|[\u4e00-\u9fff]ta/.test(src)) continue;
    const clean = visibleText(full, src);
    const lines = clean.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const m = lines[i].match(/(?<![A-Za-z])ta(?=[\u4e00-\u9fff])|[\u4e00-\u9fff]ta(?![A-Za-z])/);
      if (!m) continue;
      badSpacing.push(`${rel}:${i + 1} ${lines[i].trim().slice(0, 120)}`);
    }
  }
}
ok(badSpacing.length === 0, `ta 与中文之间用半角空格（如「ta 的房间」「ta 正在输入」）：0 处紧贴写法`, badSpacing.length ? `\n   - ${badSpacing.join('\n   - ')}` : '');

if (failures.length) {
  console.error(`\n❌ test-p77-s12-copy-tone：${passed} 项通过，${failures.length} 项失败（扫描命中 ${hits.length} 行 / 豁免 ${exempted}）`);
  console.error(` - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-p77-s12-copy-tone：${passed} 项通过（扫描 ${hits.length} 行命中：已豁免 ${exempted}，未豁免 0；整文件豁免 ${fileRules.length}、片段豁免 ${lineRules.length}）`);
