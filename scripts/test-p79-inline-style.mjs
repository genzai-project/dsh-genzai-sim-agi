#!/usr/bin/env node
// @domain ui
/**
 * test-p79-inline-style.mjs —— P79-S7（R18–R20）：`src-ui/*.js` 内联样式的 px 门禁。
 *
 * 为什么：`test-ui-tokens` 只钉 `console.css`（3949 基线），JS 里的内联 `style: { gap: "6px" }` 一直是
 * 旁路——P79-S3 把这些 `<20px` 散值与 `1px` 边框一次性收进 `--qbw-*`，没有门禁就会长回来。
 * 本门禁只管 JS 内联（CSS 归 `test-ui-tokens`），口径与 S3 的清理完全一致：
 *
 *   · **R1 间距/字号/圆角**（`margin*`/`padding*`/`gap`/`fontSize`/`lineHeight`/`letterSpacing`/`borderRadius`）
 *     一律不许写裸 px，必须 `var(--qbw-space-*)` / `var(--qbw-font-*)` 等 token；
 *   · **R2 边框**（`border*`）不许写裸 px，`1px` 走 `var(--qbw-border)`、`2px` 走 `var(--qbw-hairline)`；
 *   · **R3 其它属性**（`width`/`height`/`min*`/`max*`/`transform`…）：`0 < px < 20` 必须走 token；
 *     `≥20px` 是宽度/高度常量，白名单保留（S3 没动它们，也不该动）；
 *   · `0` / `auto` / `%` / `em` / `rem` / `ch` / `vh` / `vw` 一律允许（不是 px 就不看）。
 *
 * 口径细节：
 *   1. 只扫 `style: {...}`、`style: "..."`、`cssText = "..."`、`cssText: "..."` 四种内联写法；
 *      `console.css` 的类名/`getComputedStyle`/`style.fontSize` 读取都不算。
 *   2. 先剥注释；对象里的字符串字面量按引号收尾（`content: "}"` 不会把块提前截断）。
 *   3. React 语义：`{ padding: 3 }` 里裸数字就是 px（按 px 算）；但 `zIndex`/`opacity`/`lineHeight`/
 *      `flex*`/`fontWeight`/`order` 这类单位无关的属性，裸数字不算 px。
 *
 * 正/负用例：`scripts/fixtures/p79-inline-style-fixtures.json`（负例证明该红的会红）。
 *
 * 用法：`node scripts/test-p79-inline-style.mjs`（只读，不写任何文件）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui');
const FIXTURES_FILE = path.join(ROOT, 'scripts', 'fixtures', 'p79-inline-style-fixtures.json');

let passed = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✅ ${label}`); }
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}

// ── 剥注释（保留换行与字符串内容；`//`、`/* */` 里的 px 不算内联样式）────────────────────
function stripComments(src) {
  const out = src.split('');
  let i = 0;
  let state = 'code';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (state === 'code') {
      if (ch === '/' && next === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'line'; continue; }
      if (ch === '/' && next === '*') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'block'; continue; }
      if (ch === '"') state = 'dq';
      else if (ch === "'") state = 'sq';
      else if (ch === '`') state = 'tpl';
      i += 1; continue;
    }
    if (state === 'line') { if (ch === '\n') state = 'code'; else out[i] = ' '; i += 1; continue; }
    if (state === 'block') {
      if (ch === '*' && next === '/') { out[i] = ' '; out[i + 1] = ' '; i += 2; state = 'code'; continue; }
      if (ch !== '\n') out[i] = ' ';
      i += 1; continue;
    }
    if (ch === '\\') { i += 2; continue; }
    const quote = state === 'dq' ? '"' : state === 'sq' ? "'" : '`';
    if (ch === quote) state = 'code';
    i += 1;
  }
  return out.join('');
}

// ── 找内联样式上下文 ──────────────────────────────────────────────────────
/** 从 `{` 起找到配对的 `}`（跳过字符串/模板/嵌套对象）。 */
function matchBrace(src, start) {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < src.length) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === quote) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return i; }
    i += 1;
  }
  return -1;
}

/** 从引号起读到收尾引号（支持转义）。 */
function matchString(src, start) {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (src[i] === quote) return i;
    i += 1;
  }
  return -1;
}

/** 收集内联样式块：`style: {...}` / `style: "..."` / `cssText = "..."` / `cssText: "..."`。 */
export function styleContexts(cleaned) {
  const out = [];
  const re = /\b(?:style|cssText)\s*[:=]\s*/g;
  let match;
  while ((match = re.exec(cleaned))) {
    const at = match.index + match[0].length;
    const ch = cleaned[at];
    if (ch === '{') {
      const end = matchBrace(cleaned, at);
      if (end < 0) continue;
      out.push({ kind: 'object', text: cleaned.slice(at + 1, end), line: lineOf(cleaned, at) });
      re.lastIndex = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = matchString(cleaned, at);
      if (end < 0) continue;
      out.push({ kind: 'css', text: cleaned.slice(at + 1, end), line: lineOf(cleaned, at) });
      re.lastIndex = end + 1;
    }
  }
  return out;
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// ── 属性分类 ──────────────────────────────────────────────────────────────
const SPACING = /^(?:margin|padding)(?:Top|Right|Bottom|Left)?$/;
const GAP = /^(?:rowGap|columnGap|gap)$/;
const TYPO = /^(?:fontSize|lineHeight|letterSpacing)$/;
const RADIUS = /^borderRadius$/;
const BORDER = /^border/;
/** 裸数字在这些属性上不是 px（CSS 单位无关值）。T 是 React 语义。 */
const UNITLESS = new Set([
  'zIndex', 'opacity', 'lineHeight', 'fontWeight', 'flex', 'flexGrow', 'flexShrink', 'flexBasis',
  'order', 'zoom', 'tabSize', 'columnCount', 'scale', 'gridRow', 'gridColumn',
]);
const SMALL_PX = 20;

/** 分类一条声明；不违规返回 null。 */
function classify(prop, pxValue) {
  if (!Number.isFinite(pxValue) || pxValue <= 0) return null;
  if (SPACING.test(prop) || GAP.test(prop) || TYPO.test(prop) || RADIUS.test(prop)) return 'raw-px-token-required';
  if (BORDER.test(prop)) return 'raw-px-border';
  if (pxValue < SMALL_PX) return 'raw-px-small';
  return null;
}

const PX_RE = /(-?\d+(?:\.\d+)?)px/g;

/** 从一段 CSS 文本（`"padding: 6px 0"`）抽 `prop: value` 声明。 */
function cssDeclarations(text) {
  const out = [];
  for (const part of String(text).split(';')) {
    const at = part.indexOf(':');
    if (at < 0) continue;
    const prop = part.slice(0, at).trim();
    if (!prop) continue;
    out.push({ prop, value: part.slice(at + 1).trim() });
  }
  return out;
}

/** 从 `{...}` 对象文本抽 `prop: value` 声明（只取顶层；值可以是字符串/数字/表达式）。 */
function objectDeclarations(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    // 跳到下一个 `ident :`（顶层，逗号分隔）
    while (i < text.length && /[\s,]/.test(text[i])) i += 1;
    if (i >= text.length) break;
    if (text.startsWith('...', i)) { // 展开运算：跳到下一个顶层逗号
      let depth = 0;
      i += 3;
      while (i < text.length) {
        const ch = text[i];
        if (ch === '(' || ch === '[' || ch === '{') depth += 1;
        else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
        else if (ch === ',' && depth === 0) break;
        else if (ch === '"' || ch === "'" || ch === '`') { const end = matchString(text, i); i = end < 0 ? text.length : end; }
        i += 1;
      }
      continue;
    }
    const keyMatch = /^(?:"([^"]+)"|'([^']+)'|([A-Za-z_$][\w$-]*))\s*:\s*/.exec(text.slice(i));
    if (!keyMatch) { // 不是声明：跳到下一个逗号
      while (i < text.length && text[i] !== ',') i += 1;
      i += 1;
      continue;
    }
    const prop = keyMatch[1] || keyMatch[2] || keyMatch[3];
    i += keyMatch[0].length;
    const ch = text[i];
    let value = '';
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = matchString(text, i);
      value = end < 0 ? '' : text.slice(i + 1, end);
      i = end < 0 ? text.length : end + 1;
    } else {
      // 读到顶层逗号
      let depth = 0;
      const start = i;
      while (i < text.length) {
        const c = text[i];
        if (c === '(' || c === '[' || c === '{') depth += 1;
        else if (c === ')' || c === ']' || c === '}') depth -= 1;
        else if (c === ',' && depth === 0) break;
        else if (c === '"' || c === "'" || c === '`') { const end = matchString(text, i); i = end < 0 ? text.length : end; }
        i += 1;
      }
      value = text.slice(start, i).trim();
    }
    out.push({ prop, value });
  }
  return out;
}

/** 纯函数：一段 JS/JSX 文本 → 违规 [{ code, prop, value, line }]。夹具直接喂它。 */
export function lintText(src) {
  const cleaned = stripComments(src);
  const violations = [];
  for (const ctx of styleContexts(cleaned)) {
    const decls = ctx.kind === 'object' ? objectDeclarations(ctx.text) : cssDeclarations(ctx.text);
    for (const decl of decls) {
      const prop = decl.prop.replace(/^--/, '--');
      if (ctx.kind === 'object' && UNITLESS.has(prop) && !/px/.test(decl.value)) {
        // 单位无关属性的裸数字不是 px
        if (/^-?\d+(?:\.\d+)?$/.test(decl.value)) continue;
      }
      for (const match of String(decl.value).matchAll(PX_RE)) {
        const px = Number(match[1]);
        const code = classify(prop, Math.abs(px));
        if (code) violations.push({ code, prop, value: `${px}px`, line: ctx.line });
      }
      // 裸数字（React 语义）= px，但只在「像长度」的属性上算
      if (ctx.kind === 'object' && /^-?\d+(?:\.\d+)?$/.test(decl.value) && !UNITLESS.has(prop)) {
        const code = classify(prop, Math.abs(Number(decl.value)));
        if (code) violations.push({ code, prop, value: `${decl.value}（裸数字）`, line: ctx.line });
      }
    }
  }
  return violations;
}

// ── 扫真实源码 ────────────────────────────────────────────────────────────
const files = fs.readdirSync(UI_DIR).filter((name) => name.endsWith('.js')).sort();
const allViolations = [];
let contextCount = 0;
let pxCount = 0;
for (const name of files) {
  const rel = `plugins/dsh-genzai-sim-agi/src-ui/${name}`;
  const src = fs.readFileSync(path.join(UI_DIR, name), 'utf8');
  const cleaned = stripComments(src);
  const contexts = styleContexts(cleaned);
  contextCount += contexts.length;
  for (const ctx of contexts) {
    const decls = ctx.kind === 'object' ? objectDeclarations(ctx.text) : cssDeclarations(ctx.text);
    for (const decl of decls) pxCount += [...String(decl.value).matchAll(PX_RE)].length;
  }
  for (const violation of lintText(src)) allViolations.push({ file: rel, ...violation });
}

ok(files.length > 20, `扫到 src-ui 的 ${files.length} 个 JS 模块`);
ok(contextCount > 50, `扫到内联样式上下文 ${contextCount} 处（不是空扫）`);
ok(pxCount > 40, `扫到内联 style 里的 ${pxCount} 个 px 值（≥20px 的宽度/高度常量白名单保留）`);
ok(allViolations.length === 0, `内联样式无裸 px（间距/字号/圆角/边框走 --qbw-* token，<20px 归零）`,
  allViolations.length ? `\n   - ${allViolations.slice(0, 20).map((v) => `${v.file}:${v.line} ${v.prop}: ${v.value} [${v.code}]`).join('\n   - ')}` : '');

// token 存在性：门禁要求的两个边框 token 必须真在 console.css 里定义（否则规则等于让人用不存在的 token）
const css = fs.readFileSync(path.join(UI_DIR, 'console.css'), 'utf8');
ok(/--qbw-border\s*:/.test(css), 'console.css 定义了 --qbw-border（1px 边框 token）');
ok(/--qbw-hairline\s*:/.test(css), 'console.css 定义了 --qbw-hairline（2px 发丝线 token）');
ok(/--qbw-space-1\s*:/.test(css) && /--qbw-space-2\s*:/.test(css) && /--qbw-space-3\s*:/.test(css), 'console.css 定义了 --qbw-space-1/2/3（间距 token）');
ok(/--qbw-font-xs\s*:/.test(css) && /--qbw-font-sm\s*:/.test(css), 'console.css 定义了 --qbw-font-xs/sm（字号 token）');

// ── 正/负用例 ──────────────────────────────────────────────────────────────
const fixtures = JSON.parse(fs.readFileSync(FIXTURES_FILE, 'utf8'));
for (const item of fixtures.positive) {
  const got = lintText(item.text);
  ok(got.length === 0, `fixtures 正例（不误报）：${item.name}`, got.map((v) => `${v.prop}:${v.value}[${v.code}]`).join('；'));
}
for (const item of fixtures.negative) {
  const got = lintText(item.text);
  const codes = [...new Set(got.map((v) => v.code))].sort();
  const want = [...new Set(item.expect)].sort();
  ok(want.every((code) => codes.includes(code)), `fixtures 负例（该红的会红）：${item.name}`, `实际 ${codes.join(',') || '无违规'}`);
}
ok(fixtures.positive.length >= 4 && fixtures.negative.length >= 6, `正/负夹具齐全（${fixtures.positive.length} 正 / ${fixtures.negative.length} 负）`);

if (failures.length) {
  console.error(`\n❌ test-p79-inline-style：${passed} 项通过，${failures.length} 项失败`);
  console.error(` - ${failures.join('\n - ')}`);
  process.exit(1);
}
console.log(`\n✅ test-p79-inline-style：${passed} 项通过（${files.length} 模块 / ${contextCount} 内联样式上下文 / ${pxCount} 个 px 值 / 0 违规）`);
