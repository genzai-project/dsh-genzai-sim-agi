#!/usr/bin/env node
// @domain docs
/**
 * test-capability-map.mjs —— 能力地图覆盖门禁（P62-R3）。
 *
 * 为什么：新会话开工时不知道「现在已经有什么」，差点重造用量与额度页和 `home_token`。
 * `docs/CAPABILITY-MAP.md` 是手写能力清单；本门禁只查「漏登记」，不查文风。
 *
 * 查什么：
 *   1. 地图存在；11 个必需关键字 + 17 个能力域标题齐全；
 *   2. `17-app.js` 的 `PAGES` 每个键在表里出现（含 `...capabilityPageMetas()` 的
 *      text/video/music，id 从 `src/capabilities/catalog.js` 取）；新增页面没登记就红；
 *   3. `HOME_TOOL_NAMES` 去掉 `mcp__genzai__` 前缀后逐个查；新增工具没登记就红；
 *   4. `qq_*` 组标记 + 数量与 `src/tool-scope.js` 一致；`mcp__paint__*` 组标记；
 *   5. 每个 `###` 能力域至少一个 `src/` 或 `docs/` 路径，且地图里的具体路径都存在；
 *   6. 禁止 `TODO` / `TBD` / `FIXME` / `占位`；
 *   7. 允许显式豁免 `<!-- capability-map:exempt <name> <理由> -->`；理由空着不算，打印清单。
 *
 * 只读：不读 `data/`、不联网、不写文件。失败信息带 code/error/hint。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GAME_TOOL_NAMES, HOME_TOOL_NAMES, QQ_TOOL_NAMES } from '../src/tool-scope.js';
import { CAPABILITY_CATALOG } from '../src/capabilities/catalog.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAP_REL = 'docs/CAPABILITY-MAP.md';
const APP_REL = 'plugins/dsh-genzai-sim-agi/src-ui/17-app.js';
const MAP_ABS = path.join(ROOT, MAP_REL);
const APP_ABS = path.join(ROOT, APP_REL);

/** 失败统一 code/error/hint；通过只打一行。 */
let failures = 0;
function ok(cond, { code, error, hint, label }) {
  if (cond) {
    console.log(`✅ ${label}`);
    return true;
  }
  failures += 1;
  console.error(`❌ ${label}`);
  console.error(`   code: ${code}`);
  console.error(`   error: ${error}`);
  console.error(`   hint: ${hint}`);
  return false;
}

if (!ok(fs.existsSync(MAP_ABS), {
  label: `存在 ${MAP_REL}`,
  code: 'CAPABILITY_MAP_MISSING',
  error: `找不到 ${MAP_REL}`,
  hint: '先写能力地图（现在有什么/在哪/怎么用/还缺什么），再谈登记现有能力。',
})) {
  console.error('\n❌ test-capability-map 失败 1 项');
  process.exit(1);
}
if (!ok(fs.existsSync(APP_ABS), {
  label: `存在 ${APP_REL}`,
  code: 'CAPABILITY_MAP_APP_MISSING',
  error: `找不到 ${APP_REL}`,
  hint: 'PAGES 真源在 17-app.js；文件被改名/移动时同步本门禁。',
})) {
  console.error('\n❌ test-capability-map 失败 1 项');
  process.exit(1);
}

const mapText = fs.readFileSync(MAP_ABS, 'utf8');
const appSrc = fs.readFileSync(APP_ABS, 'utf8');

// ── 豁免：<!-- capability-map:exempt <name> <理由> --> ─────────────────────
const EXEMPT_RE = /<!--\s*capability-map:exempt\s+(\S+)(?:\s+([\s\S]*?))?\s*-->/g;
const exemptions = [];
const invalidExemptions = [];
for (const match of mapText.matchAll(EXEMPT_RE)) {
  const name = match[1];
  const reason = String(match[2] ?? '').replace(/\s+/g, ' ').trim();
  if (!reason) invalidExemptions.push(name);
  else exemptions.push({ name, reason });
}
const exemptNames = new Set(exemptions.map((item) => item.name));
const isExempt = (name) => exemptNames.has(name);

// ── 1. 关键词与 17 域 ──────────────────────────────────────────────────────
const KEYWORDS = ['主循环', 'QQ', 'B站', '工作', '画画', '手机', '额度', '记忆', '提示词', '工具', '数据'];
const missingKeywords = KEYWORDS.filter((word) => !mapText.includes(word));
ok(missingKeywords.length === 0, {
  label: `地图含必需关键字（${KEYWORDS.length} 个）`,
  code: 'CAPABILITY_MAP_KEYWORD_MISSING',
  error: `缺：${missingKeywords.join('、')}`,
  hint: '按 R1-audit §2 的域补齐；关键字是新人能否找到入口的最低线。',
});

const DOMAINS = ['主循环', 'QQ', 'B站', '工作', '画画', '手机', '桌宠', '视频', '音乐', '文字', '发布', '安全', '额度', '记忆', '提示词', '工具', '数据'];
const headings = [...mapText.matchAll(/^###\s+(.+?)\s*$/gm)].map((match) => match[1].trim());
const missingDomains = DOMAINS.filter((name) => !headings.includes(name));
ok(missingDomains.length === 0, {
  label: `17 个能力域标题齐全（实际 ${headings.length} 个 ### 分节）`,
  code: 'CAPABILITY_MAP_DOMAIN_MISSING',
  error: `缺域：${missingDomains.join('、')}`,
  hint: '每域用 `### <域>` 单独成节；门禁按 ### 分节检查真源路径。',
});

// ── 2. PAGES 覆盖 ─────────────────────────────────────────────────────────
/** 取 `marker = {` 里的对象字面量内容；括号深度 + 字符串跳过，避免被注释/引号骗。 */
function extractObjectLiteral(text, marker) {
  const start = text.indexOf(marker);
  if (start < 0) return null;
  const open = text.indexOf('{', start);
  if (open < 0) return null;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = open; index < text.length; index += 1) {
    const ch = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open + 1, index);
    }
  }
  return null;
}

const pagesBlock = extractObjectLiteral(appSrc, 'const PAGES =');
if (!ok(Boolean(pagesBlock), {
  label: '能解析 `17-app.js` 的 `const PAGES = {...}`',
  code: 'CAPABILITY_MAP_PAGES_UNPARSABLE',
  error: '找不到 const PAGES = { 的完整对象字面量',
  hint: 'PAGES 被改名/拆走时同步本门禁；解析器按括号深度取第一个完整对象。',
})) {
  console.error('\n❌ test-capability-map 失败 1 项');
  process.exit(1);
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const literalKeys = [];
for (const match of pagesBlock.matchAll(/^\s*(?:"([^"]+)"|([A-Za-z_$][\w$]*))\s*:\s*\{/gm)) {
  const key = match[1] ?? match[2];
  if (key && !literalKeys.includes(key)) literalKeys.push(key);
}
const titleOf = (key) => {
  const match = new RegExp(`^\\s*"?${escapeRe(key)}"?\\s*:\\s*\\{\\s*title:\\s*"([^"]*)"`, 'm').exec(pagesBlock);
  return match ? match[1] : '';
};
const pages = literalKeys.map((key) => ({ key, title: titleOf(key), from: 'PAGES' }));
const hasCapabilitySpread = /\.\.\.\s*capabilityPageMetas\s*\(\s*\)/.test(pagesBlock);
if (hasCapabilitySpread) {
  for (const cap of CAPABILITY_CATALOG) {
    if (!pages.some((page) => page.key === cap.id)) {
      pages.push({ key: cap.id, title: String(cap.page?.title ?? ''), from: 'catalog' });
    }
  }
}

ok(pages.length >= 10, {
  label: `PAGES 解析到页面键（${pages.length} 个）`,
  code: 'CAPABILITY_MAP_PAGES_EMPTY',
  error: `只解析到 ${pages.length} 个键，疑似解析失效`,
  hint: '检查 PAGES 结构；键必须写成 `key: {` 或 `"key": {`，能力页展开用 `...capabilityPageMetas()`。',
});

const catalogIds = CAPABILITY_CATALOG.map((cap) => cap.id);
const missingCatalogPages = hasCapabilitySpread ? catalogIds.filter((id) => !pages.some((page) => page.key === id)) : [];
ok(missingCatalogPages.length === 0, {
  label: `能力页展开（...capabilityPageMetas()）的 id 都解析到（${catalogIds.join('/')}）`,
  code: 'CAPABILITY_MAP_CATALOG_MISSING',
  error: `缺 id：${missingCatalogPages.join('、')}`,
  hint: '能力页 id 来自 src/capabilities/catalog.js；新增能力页要同时进本门禁的覆盖集合。',
});

const uncoveredPages = pages.filter((page) => {
  if (isExempt(page.key) || (page.title && isExempt(page.title))) return false;
  return !mapText.includes(page.key) && !(page.title && mapText.includes(page.title));
}).map((page) => `${page.key}${page.title ? `（${page.title}）` : ''}`);
ok(uncoveredPages.length === 0, {
  label: `每个 PAGES 页面都在地图里（${pages.length} 个）`,
  code: 'CAPABILITY_MAP_PAGE_UNREGISTERED',
  error: `没登记：${uncoveredPages.join('、')}`,
  hint: '新页面先加到 CAPABILITY-MAP 对应域再提交；页面名或路径出现即可，确需例外写 exempt 注释。',
});

// ── 3. home_* 工具覆盖 ────────────────────────────────────────────────────
const homeTools = HOME_TOOL_NAMES.map((name) => name.replace(/^mcp__genzai__/, ''));
const missingHome = homeTools.filter((name) => !isExempt(name) && !mapText.includes(name));
ok(missingHome.length === 0, {
  label: `每个 home_* 都在地图里（${homeTools.length} 个）`,
  code: 'CAPABILITY_MAP_HOME_TOOL_UNREGISTERED',
  error: `没登记：${missingHome.join('、')}`,
  hint: '新工具先改 src/tool-scope.js 登记，再在 CAPABILITY-MAP 的对应域写一行；不要只改代码。',
});

// ── 4. qq_* / mcp__paint__* 组标记 ────────────────────────────────────────
ok(mapText.includes('qq_*'), {
  label: `地图有 qq_* 组标记（${QQ_TOOL_NAMES.length} 个按组登记）`,
  code: 'CAPABILITY_MAP_QQ_GROUP_MISSING',
  error: '地图里找不到 qq_* 组标记',
  hint: 'QQ 工具按组登记，不要求 41 个逐个一行；写「41 个 qq_*」即可。',
});
const qqCounts = [...mapText.matchAll(/(\d+)\s*个\s*`?qq_\*`?/g)].map((match) => Number(match[1]));
ok(qqCounts.length > 0 && qqCounts.every((count) => count === QQ_TOOL_NAMES.length), {
  label: `qq_* 数量与 tool-scope 一致（${QQ_TOOL_NAMES.length} 个）`,
  code: 'CAPABILITY_MAP_QQ_COUNT_DRIFT',
  error: qqCounts.length ? `地图写 ${[...new Set(qqCounts)].join('/')}，代码是 ${QQ_TOOL_NAMES.length}` : '地图没写 qq_* 数量',
  hint: `写「${QQ_TOOL_NAMES.length} 个 qq_*」；工具增减时同步地图这一个数字。`,
});

ok(mapText.includes('mcp__paint__*'), {
  label: '地图有 mcp__paint__* 组标记',
  code: 'CAPABILITY_MAP_PAINT_GROUP_MISSING',
  error: '地图里找不到 mcp__paint__* 组标记',
  hint: '画画工具按前缀组登记：paint_status / paint_image / paint_video / paint_music。',
});

// P80-S10：游戏是第三套前缀（独立 mcp-game 服务），按组登记即可，不要求 10 个逐个一行。
ok(mapText.includes('mcp__game__*'), {
  label: `地图有 mcp__game__* 组标记（${GAME_TOOL_NAMES.length} 个按组登记）`,
  code: 'CAPABILITY_MAP_GAME_GROUP_MISSING',
  error: '地图里找不到 mcp__game__* 组标记',
  hint: '游戏工具按前缀组登记：game_status/brief/state/events/say/look/action/mode/recap/call（入口 src/mcp-game-server.js）。',
});
const gameCounts = [...mapText.matchAll(/(\d+)\s*个\s*`?mcp__game__\*`?/g)].map((match) => Number(match[1]));
ok(gameCounts.length > 0 && gameCounts.every((count) => count === GAME_TOOL_NAMES.length), {
  label: `mcp__game__* 数量与 tool-scope 一致（${GAME_TOOL_NAMES.length} 个）`,
  code: 'CAPABILITY_MAP_GAME_COUNT_DRIFT',
  error: gameCounts.length ? `地图写 ${[...new Set(gameCounts)].join('/')}，代码是 ${GAME_TOOL_NAMES.length}` : '地图没写 mcp__game__* 数量',
  hint: `写「${GAME_TOOL_NAMES.length} 个 mcp__game__*」；工具增减时同步地图这一个数字。`,
});

// ── 5. 每个 ### 域有真源路径，且具体路径都存在 ─────────────────────────────
const PATH_RE = /\b((?:src|docs|plugins|scripts)\/[A-Za-z0-9_.\-\/]+)/g;
const sections = mapText.split(/^### /m).slice(1);
const badSections = [];
const allPaths = new Set();
for (const section of sections) {
  const title = section.split('\n')[0].trim();
  const tokens = new Set();
  for (const match of section.matchAll(PATH_RE)) {
    let token = match[1].replace(/[.,;:'"`)\]}>]+$/g, '');
    if (token.endsWith('/')) token = token.slice(0, -1);
    if (!token || token.includes('*') || token.includes('<') || token.includes('>')) continue;
    tokens.add(token);
  }
  for (const token of tokens) allPaths.add(token);
  if (![...tokens].some((token) => /^(?:src|docs)\//.test(token))) badSections.push(title);
}
ok(sections.length >= DOMAINS.length, {
  label: `### 能力域分节数 >= ${DOMAINS.length}（实际 ${sections.length}）`,
  code: 'CAPABILITY_MAP_SECTION_MISSING',
  error: `只分到 ${sections.length} 节`,
  hint: '17 域每域一个 ### 分节；不要合并成一张超宽表。',
});
ok(badSections.length === 0, {
  label: '每个能力域至少有一个 src/ 或 docs/ 真源路径',
  code: 'CAPABILITY_MAP_SOURCE_MISSING',
  error: `没写真源路径的域：${badSections.join('、')}`,
  hint: '每域至少写「配置真源」路径（src/config-defaults.js 或对应模块），别只写页面名。',
});

const missingPaths = [...allPaths].filter((token) => !isExempt(token) && !fs.existsSync(path.join(ROOT, token)));
ok(missingPaths.length === 0, {
  label: `地图里的具体路径都存在（${allPaths.size} 个）`,
  code: 'CAPABILITY_MAP_PATH_MISSING',
  error: `不存在：${missingPaths.join('、')}`,
  hint: '改成实际路径（或删掉假路径）；门禁只跳过含 * 的组路径，不做模糊匹配。',
});

// ── 6. 禁止占位符 ────────────────────────────────────────────────────────
const placeholders = ['TODO', 'TBD', 'FIXME', '占位'].filter((word) => mapText.includes(word));
ok(placeholders.length === 0, {
  label: '地图没有 TODO/TBD/FIXME/占位',
  code: 'CAPABILITY_MAP_PLACEHOLDER',
  error: `出现：${placeholders.join('、')}`,
  hint: '已知缺口写清楚「缺什么/谁修」，不留待办标记。',
});

// ── 7. 豁免理由不能空 ────────────────────────────────────────────────────
ok(invalidExemptions.length === 0, {
  label: '显式豁免都写了理由',
  code: 'CAPABILITY_MAP_EXEMPT_NO_REASON',
  error: `理由为空：${invalidExemptions.join('、')}`,
  hint: '<!-- capability-map:exempt <name> <理由> --> 的理由不能空；空理由不算豁免。',
});

if (exemptions.length) {
  console.log(`   豁免 ${exemptions.length} 条：`);
  for (const item of exemptions) console.log(`   - ${item.name}：${item.reason}`);
} else {
  console.log('   豁免 0 条');
}

if (failures) {
  console.error(`\n❌ test-capability-map 失败 ${failures} 项（code/error/hint 见上）`);
  process.exit(1);
}
const literalCount = pages.filter((page) => page.from === 'PAGES').length;
console.log(`\n✅ test-capability-map 通过：PAGES ${pages.length} 个（手写 ${literalCount} + 能力页 ${pages.length - literalCount}）、home_* ${homeTools.length} 个、qq_* ${QQ_TOOL_NAMES.length} 个、路径 ${allPaths.size} 个、豁免 ${exemptions.length} 条`);
