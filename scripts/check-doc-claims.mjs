// 文档说法门禁（P57-R2）：文档里写的「当前事实」必须跟代码/实装一致。
// 只读、不联网；失败信息带 file:line。历史台账（ROUNDS）、case、CHANGELOG 不参与数字钉子。
//
// 钉什么：
//   1. 「工具代际 N」/「TOOL_GENERATION N」= src/tool-scope.js 的 TOOL_GENERATION（历史句要写「当时」）
//   2. 子系统数量说法 = src/subsystems/catalog.js 的条数（否定句「不是第六个子系统」不算）
//   3. docs/MOBILE.md §5 编号条数 = 其它文档用数字声称的限制条数（没有声称就跳过）
//   4. 文档里不出现已过期的 node 路径片段 `dsh-runtimes`
//   5. AGENTS.md 等现状文档写的 DSH 版本 = 实装版本（$env:DSH_INSTALL_DIR 缺失时跳过并打印）
//   6. README/README.en 的版本行 = package.json（test-version 只查中文 README）
import fs from 'node:fs';
import path from 'node:path';
import { TOOL_GENERATION } from '../src/tool-scope.js';
import { SUBSYSTEM_CATALOG } from '../src/subsystems/catalog.js';

const ROOT = path.resolve('.');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const problems = [];
const notes = [];
const fail = (rel, line, message) => problems.push(`${rel}:${line} ${message}`);
const lineAt = (text, index) => text.slice(0, index).split('\n').length;

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'data', '.git', '_work'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// 现状文档：docs/*.md（不含 cases/）+ 根目录 md + release/README.md。
// 历史台账（ROUNDS/CHANGELOG）与 case 只作追溯，不参与 1–3、5、6 的钉子。
const docsAll = walk(path.join(ROOT, 'docs'), []);
// P73-S2：archive/ 与 DECISIONS.md 是历史台账（原话/当时口径不可改，由 test-decisions-ledger 等另守），
// 不参与「当前数量」钉子；当前文档（README/AGENTS/RULES/docs 现有页）仍逐条核对。
const current = [
  ...docsAll.filter((p) => !p.includes(`${path.sep}cases${path.sep}`) && !p.includes(`${path.sep}archive${path.sep}`)
    && !p.endsWith(`${path.sep}ROUNDS.md`) && !p.endsWith(`${path.sep}DECISIONS.md`)),
  ...['AGENTS.md', 'README.md', 'README.en.md', 'RULES.md', 'SECURITY.md', 'CONTRIBUTING.md', 'release/README.md']
    .map((n) => path.join(ROOT, n)).filter((p) => fs.existsSync(p)),
];
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
const read = (p) => fs.readFileSync(p, 'utf8');

// 1. 工具代际
const genRe = /(?:工具代际|TOOL_GENERATION)[^\n\d]{0,12}(\d+)/g;
for (const file of current) {
  const text = read(file);
  let m;
  while ((m = genRe.exec(text))) {
    const line = lineAt(text, m.index);
    const ctx = text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 20);
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 6);
    if (/当时|以前|历史/.test(ctx)) continue; // 历史句必须显式写「当时」
    if (/^[^\n]{0,4}(→|->)/.test(tail)) continue; // 「2→3」这种代际迁移写法
    if (/[+＋]\s*\d+$/.test(m[0])) continue; // 「TOOL_GENERATION + 1」是规则不是当前值
    if (Number(m[1]) !== TOOL_GENERATION) fail(rel(file), line, `工具代际写 ${m[1]}，代码是 ${TOOL_GENERATION}`);
  }
}

// 2. 子系统数量（只当「总数量」说法；「一个子系统」这类单数不算）
const CN = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 两: 2 };
const subCount = SUBSYSTEM_CATALOG.length;
const subRe = /([0-9]+|[一二三四五六七八九十两])\s*个?子系统/g;
for (const file of current) {
  const text = read(file);
  let m;
  while ((m = subRe.exec(text))) {
    const line = lineAt(text, m.index);
    const before = text.slice(Math.max(0, m.index - 24), m.index);
    if (/不是|非|并非|不算|≠/.test(before)) continue; // 「不是第六个子系统」这类否定
    if (/当时|以前|历史/.test(before)) continue; // 历史句显式标「当时」
    const n = /^[0-9]+$/.test(m[1]) ? Number(m[1]) : CN[m[1]] ?? 0;
    if (n < 2) continue; // 「那一个/任一子系统」是单数，不是总数
    if (n !== subCount) fail(rel(file), line, `子系统数量写 ${m[1]}，catalog 是 ${subCount}（历史句请标「当时」）`);
  }
}

// 3. MOBILE §5 编号条数 ↔ 其它文档的数字声称
const mobileFile = path.join(ROOT, 'docs', 'MOBILE.md');
let limitCount = null;
if (fs.existsSync(mobileFile)) {
  const text = read(mobileFile);
  const start = text.indexOf('## 5. ');
  if (start < 0) fail('docs/MOBILE.md', 1, '找不到「## 5.」限制小节');
  else {
    const next = text.indexOf('\n## ', start + 4);
    const section = text.slice(start, next < 0 ? text.length : next);
    limitCount = section.split('\n').filter((l) => /^\d+\.\s/.test(l)).length;
    const numbered = section.split('\n').filter((l) => /^\d+\.\s/.test(l));
    numbered.forEach((l, i) => { if (!/^\s*\d+\./.test(l) || !l.startsWith(`${i + 1}.`)) fail('docs/MOBILE.md', lineAt(text, start), `§5 编号不连续（第 ${i + 1} 条）`); });
  }
}
if (limitCount !== null) {
  let claimed = 0;
  const limitRe = /(\d+)\s*条限制|限制\s*(\d+)\s*条/g;
  for (const file of current) {
    const text = read(file);
    let m;
    while ((m = limitRe.exec(text))) {
      claimed += 1;
      const n = Number(m[1] ?? m[2]);
      if (n !== limitCount) fail(rel(file), lineAt(text, m.index), `限制条数写 ${n}，MOBILE §5 实际 ${limitCount}`);
    }
  }
  if (!claimed) notes.push(`MOBILE §5 有 ${limitCount} 条限制；没有其它文档用数字声称，跳过比对`);
}

// 4. 过期 node 路径片段：docs 全量（含 case）与根 md 都不许再写
for (const file of new Set([...docsAll, ...current])) {
  const text = read(file);
  if (text.includes('dsh-runtimes')) fail(rel(file), lineAt(text, text.indexOf('dsh-runtimes')), '出现过期的 node 路径片段 `dsh-runtimes`（改用 DSH 安装目录下 runtime/primary-runtime/…/node/bin）');
}

// 5. DSH 实装版本
function detectDshVersion() {
  const dir = process.env.DSH_INSTALL_DIR;
  if (!dir) return { skip: 'DSH_INSTALL_DIR 缺失' };
  const candidates = [path.join(dir, 'package.json'), path.join(dir, 'runtime.json')];
  let up = path.resolve(dir);
  for (let i = 0; i < 8; i += 1) {
    up = path.dirname(up);
    candidates.push(path.join(up, 'runtime.json'), path.join(up, 'resources', 'runtime', 'primary-runtime', 'runtime.json'));
    if (up === path.dirname(up)) break;
  }
  for (const file of candidates) {
    try {
      if (file.endsWith('package.json')) {
        const v = JSON.parse(read(file)).version;
        if (v) return { version: v, from: file };
      } else if (fs.existsSync(file)) {
        const v = JSON.parse(read(file)).desktopVersion;
        if (v) return { version: v, from: file };
      }
    } catch { /* 继续找 */ }
  }
  return { skip: `读不到 DSH 版本（DSH_INSTALL_DIR=${dir}）` };
}
const dsh = detectDshVersion();
if (dsh.skip) notes.push(`DSH 版本核对跳过：${dsh.skip}`);
else {
  const verRe = /0\.2\.2-rc\.(\d+)/g;
  for (const file of current) {
    const text = read(file);
    let m;
    while ((m = verRe.exec(text))) {
      const line = lineAt(text, m.index);
      const lineText = text.split('\n')[line - 1] ?? '';
      if (/当时|以前|历史/.test(lineText)) continue; // 历史行必须显式写「当时」
      const claim = `0.2.2-rc.${m[1]}`;
      if (claim !== dsh.version) fail(rel(file), line, `DSH 版本写 ${claim}，实装 ${dsh.version}`);
    }
  }
}

// 6. 版本行
for (const name of ['README.md', 'README.en.md']) {
  const file = path.join(ROOT, name);
  if (!fs.existsSync(file)) continue;
  const text = read(file);
  const m = /\|\s*(?:版本|Version)\s*\|\s*`([^`]+)`/.exec(text);
  if (!m) fail(name, 1, '缺少版本行（| 版本 | `x.y.z` |）');
  else if (m[1] !== pkg.version) fail(name, lineAt(text, m.index), `版本写 ${m[1]}，package.json 是 ${pkg.version}`);
}

if (problems.length) {
  console.error(`❌ check-doc-claims：${problems.length} 处说法与代码/实装不一致`);
  for (const line of problems.slice(0, 60)) console.error(`   - ${line}`);
  if (problems.length > 60) console.error(`   …还有 ${problems.length - 60} 处`);
  process.exit(1);
}
for (const note of notes) console.log(`ℹ️ ${note}`);
console.log(`✓ check-doc-claims：${current.length} 个现状文档；工具代际 ${TOOL_GENERATION}、子系统 ${subCount}、MOBILE §5 ${limitCount ?? '?'} 条、DSH ${dsh.version ?? '（跳过）'}、版本 ${pkg.version}`);
