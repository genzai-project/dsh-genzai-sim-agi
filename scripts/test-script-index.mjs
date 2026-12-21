#!/usr/bin/env node
// @domain docs
/**
 * test-script-index.mjs —— P60-R15 工程债门禁：`scripts/*.mjs` 只能有三种身份。
 *
 * 背景：2026-12 复核发现 28 个「真孤儿」脚本——既不被代码调用、也不在门禁、
 * 也没人知道怎么用；时间一长就成了「看起来像入口、实际是死脚本」。
 * 本门禁给 `scripts/` 顶层每个 `.mjs` 划三种合法状态：
 *
 *   ① **被引用**：文件名出现在代码或文档里（`src/ lib/ scripts/ plugins/ dist/ docs/`、
 *      根配置等；排除发布清单——它列全仓文件，会自证清白）；
 *   ② **在索引里**：`scripts/README.md` 的表格中有一行（C 类手工运维脚本/工具）；
 *   ③ **在 legacy/**：`scripts/legacy/**` 下的历史脚本不参与本门禁。
 *
 * 第四种状态（没引用、没索引、又不在 legacy）→ 失败。另外两条钉子：
 *   · 索引表里写的每个文件名必须真实存在（顶层或 legacy），防「索引漂移」；
 *   · 索引里的脚本至少有 3 个挂到根 `package.json` 的 scripts（C 类要能一键跑）。
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPTS = path.join(ROOT, 'scripts');
const README = path.join(SCRIPTS, 'README.md');
const PKG = path.join(ROOT, 'package.json');
const MANIFEST = path.join(ROOT, 'release', 'install-manifest.json');

const TEXT_EXT = new Set(['.mjs', '.js', '.cjs', '.json', '.md', '.yml', '.yaml', '.ps1', '.bat', '.cmd', '.html', '.css', '.txt']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'state', '_work', 'assets']);
// 文件名 token：允许 a-z0-9 . _ -；路径前缀（scripts/）由 token 匹配后剥离。
const FILE_TOKEN = /[A-Za-z0-9][A-Za-z0-9._-]*\.mjs/g;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (!TEXT_EXT.has(path.extname(entry.name).toLowerCase())) continue;
    out.push(path.join(dir, entry.name));
  }
  return out;
}

const topLevel = fs.readdirSync(SCRIPTS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
  .map((entry) => entry.name)
  .sort();

// ── ① 引用：扫全仓文本（排除发布清单、scripts/README.md 与 scripts/legacy/）──
// 候选文件自身会提到自己的名字（用法注释），所以只统计「别的文件」的提及：
// mention[token] = { total, self }，referenced = total > self。
const mention = new Map();
for (const file of walk(ROOT)) {
  if (file === MANIFEST) continue;
  if (file === README) continue;
  if (file === path.join(SCRIPTS, 'README.md')) continue;
  if (file.startsWith(path.join(SCRIPTS, 'legacy') + path.sep)) continue;
  let text = '';
  try {
    if (fs.statSync(file).size > 4 * 1024 * 1024) continue;
    text = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  for (const match of text.matchAll(FILE_TOKEN)) {
    const token = match[0];
    const entry = mention.get(token) ?? { total: 0, self: 0 };
    entry.total += 1;
    if (file === path.join(SCRIPTS, token)) entry.self += 1;
    mention.set(token, entry);
  }
}
const referenced = new Set([...mention.entries()]
  .filter(([, entry]) => entry.total > entry.self)
  .map(([token]) => token));

// ── ② 索引：scripts/README.md 里的表格行（`| … |`）中反引号包住的 *.mjs ──
const readme = fs.readFileSync(README, 'utf8');
const indexed = new Map(); // name → 行号
readme.split(/\r?\n/).forEach((line, index) => {
  if (!/^\s*\|/.test(line)) return;
  for (const match of line.matchAll(/`([^`\n]+\.mjs)`/g)) {
    const raw = match[1].trim().replace(/^scripts\//, '');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.mjs$/.test(raw)) continue; // 跳过 `publish-*.mjs` 这类通配
    if (!indexed.has(raw)) indexed.set(raw, index + 1);
  }
});

// ── ③ legacy：目录存在即视为历史区；这里只负责判断索引项是否还能找到 ──
function legacyHas(name) {
  const dir = path.join(SCRIPTS, 'legacy');
  if (!fs.existsSync(dir)) return false;
  for (const entry of walk(dir)) {
    if (path.basename(entry) === name) return true;
  }
  return false;
}

const existsAnywhere = (name) => fs.existsSync(path.join(SCRIPTS, name)) || legacyHas(name);

const missingIndex = [...indexed.keys()].filter((name) => !existsAnywhere(name));
const orphans = topLevel.filter((name) => !referenced.has(name) && !indexed.has(name));
const legacyDir = path.join(SCRIPTS, 'legacy');
const legacyCount = fs.existsSync(legacyDir)
  ? walk(legacyDir).filter((file) => file.endsWith('.mjs')).length
  : 0;

// ── ④ 索引里的脚本至少 3 个挂到 package.json scripts ──
const pkgScripts = JSON.parse(fs.readFileSync(PKG, 'utf8')).scripts ?? {};
const mounted = [...indexed.keys()].filter((name) => Object.values(pkgScripts)
  .some((command) => String(command).includes(`scripts/${name}`)));

console.log(`scripts 顶层 .mjs：${topLevel.length} 个；被代码/文档引用：${topLevel.filter((n) => referenced.has(n)).length} 个；` +
  `README 索引：${indexed.size} 个；legacy 豁免：${legacyCount} 个 .mjs`);

if (missingIndex.length) {
  console.error(`\n❌ README 索引了不存在的脚本（索引漂移）：${missingIndex.join('、')}`);
}
if (orphans.length) {
  console.error(`\n❌ ${orphans.length} 个脚本既没被引用、也不在 scripts/README.md 索引、也不在 legacy/：`);
  for (const name of orphans) console.error(`   - scripts/${name}`);
  console.error('   处置：被使用→加引用/挂 npm script；手工工具→写进 README 索引表；历史→git mv 到 scripts/legacy/。');
}
if (mounted.length < 3) {
  console.error(`\n❌ 索引里的脚本只有 ${mounted.length} 个挂到 package.json（至少 3 个）：${mounted.join('、') || '无'}`);
}

if (missingIndex.length || orphans.length || mounted.length < 3) {
  console.error(`\n❌ test-script-index 失败：未归类 ${orphans.length} 个、索引漂移 ${missingIndex.length} 个、` +
    `package 挂载 ${mounted.length}/3。`);
  process.exit(1);
}

console.log(`索引挂 package.json：${mounted.length} 个（${mounted.join('、')}）`);
console.log('✅ test-script-index：每个 scripts/*.mjs 都有身份（引用 / 索引 / legacy）。');
