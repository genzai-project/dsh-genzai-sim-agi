#!/usr/bin/env node
/**
 * test-standards-links.mjs —— P61-R2 标准总册门禁。
 *
 * 钉四件事：
 *   1. `docs/STANDARDS.md` ≤20KB（一页入口，不许长成第二本手册）；
 *   2. 十个章节都在（术语 / 真源 / 修改流程 / 影响面 / 交付 / 文档分层 / 阶段交接 / 测试域 / 前端 / 版本）；
 *   3. 「真源清单」里每个路径真实存在；标了「生成」的项确有生成脚本；
 *   4. 「影响面速查」里每条必动文件/必跑门禁真实存在。
 *
 * 只读：不写任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = path.join(ROOT, 'docs', 'STANDARDS.md');
const MAX_BYTES = 20 * 1024;
const SECTIONS = Object.freeze([
  /^## 1\.\s*术语与叫法/,
  /^## 2\.\s*真源清单/,
  /^## 3\.\s*修改流程/,
  /^## 4\.\s*影响面速查/,
  /^## 5\.\s*交付标准/,
  /^## 6\.\s*文档分层与限长/,
  /^## 7\.\s*阶段、子代理与交接/,
  /^## 8\.\s*测试域规矩/,
  /^## 9\.\s*前端规范指针/,
  /^## 10\.\s*版本、tag 与镜像/,
]);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};

ok(fs.existsSync(FILE), '存在 docs/STANDARDS.md');
if (!fs.existsSync(FILE)) { console.error('\n1 项失败'); process.exit(1); }

const text = fs.readFileSync(FILE, 'utf8');
const size = fs.statSync(FILE).size;
ok(size <= MAX_BYTES, `docs/STANDARDS.md ≤20KB（当前 ${size} B）`);
const lines = text.split(/\r?\n/);
ok(SECTIONS.every((re) => lines.some((line) => re.test(line))), '十个章节齐全',
  SECTIONS.filter((re) => !lines.some((line) => re.test(line))).map(String).join('；'));

/** 表格里用反引号包住的 token。 */
function backtickTokens(cell) {
  return [...String(cell).matchAll(/`([^`\n]+)`/g)].map((match) => match[1].trim());
}

/** 只保留看起来是仓库路径的 token（目录/文件）。 */
function pathTokens(cell) {
  return backtickTokens(cell)
    .map((token) => token.replace(/#L\d+(?:-L\d+)?$/, '').replace(/:\d+$/, '').replace(/[，。；、]+$/, ''))
    .filter((token) => token && !token.includes('*') && !token.includes('<') && !token.includes('>') && !token.startsWith('--'))
    .filter((token) => token.includes('/') || /\.(?:md|js|mjs|json|css|html)$/i.test(token));
}

const exists = (token) => {
  try { return fs.existsSync(path.resolve(ROOT, token.replace(/\/$/, ''))); } catch { return false; }
};

/** 取某个 `## N.` 小节到下一个 `## ` 之间的表格数据行。 */
function sectionRows(prefix) {
  const start = lines.findIndex((line) => line.startsWith(prefix));
  if (start < 0) return [];
  const rows = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^## /.test(line)) break;
    if (!/^\s*\|/.test(line)) continue;
    if (/^\s*\|\s*---/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length && /^事实$/.test(cells[0])) continue;
    if (cells.length && /^改什么$/.test(cells[0])) continue;
    if (cells.length >= 2) rows.push(cells);
  }
  return rows;
}

// ── 2. 真源清单：事实 / 唯一写处 / 派生方式 / 校验门禁 / 只读引用处 ──────────
const sourceRows = sectionRows('## 2.');
ok(sourceRows.length >= 8, `真源清单有数据行（${sourceRows.length} 行）`);
for (const cells of sourceRows) {
  const label = cells[0] || '(无事实名)';
  if (cells.length < 5) { ok(false, `${label} 行应有 5 列`, `实际 ${cells.length}`); continue; }
  const [fact, writeOnce, derive, gates, refs] = cells;
  if (writeOnce.includes('暂时没有')) {
    // 允许显式登记「暂时没有唯一写处」；但必须写清后续汇总计划，不能只写一句空话。
    ok(/P61-R\d|汇总/.test(writeOnce), `${label} 的「暂时没有」写明后续汇总计划`);
  } else {
    const writePaths = pathTokens(writeOnce);
    ok(writePaths.length > 0, `${label} 的「唯一写处」写明路径`);
    ok(writePaths.every(exists), `${label} 的「唯一写处」存在`, writePaths.filter((token) => !exists(token)).join('、'));
  }
  ok(pathTokens(refs).every(exists), `${label} 的「只读引用处」存在`,
    pathTokens(refs).filter((token) => !exists(token)).join('、'));
  ok(pathTokens(gates).every(exists), `${label} 的「校验门禁」脚本存在`,
    pathTokens(gates).filter((token) => !exists(token)).join('、'));

  // 标「生成」的必须有生成脚本；「待生成」是已登记的任务，暂不要求脚本已存在。
  if (derive.includes('生成') && !derive.includes('待生成')) {
    const generators = pathTokens(derive).filter((token) => token.endsWith('.mjs'));
    ok(generators.length > 0, `${label} 标了「生成」必须写出生成脚本`);
    ok(generators.every(exists), `${label} 的生成脚本存在`, generators.filter((token) => !exists(token)).join('、'));
  }
  ok(fact.length > 0, `${label} 有事实名`);
}

// ── 4. 影响面速查：改什么 / 必动文件 / 必跑门禁 ─────────────────────────────
const impactRows = sectionRows('## 4.');
ok(impactRows.length >= 6, `影响面速查有数据行（${impactRows.length} 行）`);
const REQUIRED_TOPICS = ['前端', '参数', '能力', '工具', '提示词', '数据'];
for (const topic of REQUIRED_TOPICS) {
  ok(impactRows.some((cells) => String(cells[0]).includes(topic)), `影响面覆盖「${topic}」`);
}
for (const cells of impactRows) {
  const label = cells[0] || '(无)';
  if (cells.length < 3) { ok(false, `${label} 行应有 3 列`, `实际 ${cells.length}`); continue; }
  const [, files, gates] = cells;
  ok(pathTokens(files).length > 0, `${label} 的「必动文件」写明路径`);
  ok(pathTokens(files).every(exists), `${label} 的「必动文件」存在`,
    pathTokens(files).filter((token) => !exists(token)).join('、'));
  ok(pathTokens(gates).every(exists), `${label} 的「必跑门禁」存在`,
    pathTokens(gates).filter((token) => !exists(token)).join('、'));
}

if (failures) { console.error(`\n${failures} 项失败`); process.exit(1); }
console.log(`\n✅ test-standards-links：${size} B，${sourceRows.length} 条真源、${impactRows.length} 条影响面，路径与生成脚本都在。`);
