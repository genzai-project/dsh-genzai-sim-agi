#!/usr/bin/env node
/**
 * P65-R3：手机端「页面结构」门禁 — 页标题唯一 / 一屏一主卡 / 间距只用 token / 空态有文案 /
 * 无内联 style / 无 HTML 字符串注入。
 *
 * 只读源码，不连网关、不写 data/。每条检查都带正负 fixture：先证明检查器能分辨好坏，再扫真文件。
 * 运行：node scripts/test-mobile-composition.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DETAIL_PAGES } from '../plugins/dsh-genzai-sim-agi/mobile/pages/detail.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const exists = (name) => fs.existsSync(path.join(MOBILE, name));
const listJs = (dir = '') => {
  const full = path.join(MOBILE, dir);
  return fs.readdirSync(full, { withFileTypes: true })
    .flatMap((entry) => {
      if (entry.isDirectory()) return entry.name === 'vendor' ? [] : listJs(path.join(dir, entry.name));
      return entry.name.endsWith('.js') ? [path.join(dir, entry.name).replace(/\\/g, '/')] : [];
    });
};

for (const name of ['components.js', 'theme.js', 'pages/rooms.js', 'pages/chat.js', 'pages/group.js',
  'pages/works.js', 'pages/me.js', 'pages/profile.js', 'pages/detail.js', 'pages/appearance.js']) {
  ok(exists(name), `P65 文件存在：${name}`);
}

const index = read('index.html');
const css = read('mobile.css');
const jsFiles = listJs();
const allJs = jsFiles.map((name) => ({ name, text: read(name) }));

// ── 1. 无 HTML 字符串注入 / 无内联 style ──────────────────────────────────
function hasHtmlInjection(text) {
  return /innerHTML|outerHTML|insertAdjacentHTML|document\.write/i.test(text);
}
ok(hasHtmlInjection('node.innerHTML = value'), 'fixture：innerHTML 会被抓到');
ok(!hasHtmlInjection('node.textContent = value'), 'fixture：textContent 不会被误报');
for (const file of allJs) ok(!hasHtmlInjection(file.text), `${file.name} 不用 HTML 字符串注入`);
ok(!hasHtmlInjection(index), 'index.html 不用 HTML 字符串注入');

/** P68-S8b：`===`/`!==`/`==`/`!=` 是比较，不是内联样式赋值；只认真正的单 `=`。 */
function styleAssignments(text) {
  const out = [];
  for (const match of String(text).matchAll(/\.style(?:\.([A-Za-z][\w-]*)|\[\s*['"]([^'"]+)['"]\s*\])\s*(===|!==|==|!=|=)(?!=)/g)) {
    out.push({ name: match[1] || match[2], op: match[3] });
  }
  for (const match of String(text).matchAll(/(?<![.\w])style\s*(===|!==|==|!=|=)(?!=)/g)) {
    out.push({ name: null, op: match[1] });
  }
  return out;
}

/** 允许的主题机制：CSSOM 只写 `--m-*` 自定义属性；其余内联样式一律算违规。 */
function inlineStyleViolation(text) {
  if (/setAttribute\(\s*['"]style['"]/.test(text)) return true;
  if (/\.style\.cssText/.test(text)) return true;
  return styleAssignments(text).some(({ name, op }) => op === '=' && (name === null || !name.startsWith('--')));
}
ok(inlineStyleViolation('<div style="color:red">'), 'fixture：style 属性算违规');
ok(inlineStyleViolation('node.style.color = "red"'), 'fixture：style 属性赋值算违规');
ok(inlineStyleViolation('node.style["color"] = "red"'), 'fixture：方括号属性赋值算违规');
ok(!inlineStyleViolation('root.style.setProperty("--m-bg", "#fff")'), 'fixture：写 CSS 变量不算内联样式');
ok(!inlineStyleViolation('node.style["--m-x"] = "1px"'), 'fixture：只写 --m-* 变量不算内联样式');
ok(!inlineStyleViolation('if (typeof node.style.setProperty === "function") {}'), 'fixture：=== 比较不算赋值');
ok(!inlineStyleViolation('if (node.style.display !== "none") {}'), 'fixture：!== 比较不算赋值');
ok(!inlineStyleViolation('const hide = node.style.display === "none"'), 'fixture：右侧比较不算赋值');
for (const file of allJs) ok(!inlineStyleViolation(file.text), `${file.name} 不写内联样式（只写 --m-* 变量）`);
ok(!inlineStyleViolation(index), 'index.html 无内联 style');

// ── 2. 页标题唯一（h1/h2；详情页标题在顶栏，正文不再重复）──────────────────
const PAGE_IDS = ['page-rooms', 'page-chat', 'page-group', 'page-profile', 'page-works', 'page-me', 'page-detail'];
function sectionOf(html, id) {
  const start = html.indexOf(`id="${id}"`);
  if (start < 0) return '';
  const end = html.indexOf('</section>', start);
  return end < 0 ? html.slice(start) : html.slice(start, end);
}
function titleCount(html) {
  // 列表分组标题（.list-head 里的「私聊/群聊」）是分区标题，不算页标题。
  const withoutListHeads = html.replace(/<div[^>]*class="list-head"[^>]*>[\s\S]*?<\/div>/g, '');
  return (withoutListHeads.match(/<h[12][\s>]/gi) || []).length;
}
ok(titleCount('<h1>标题</h1>') === 1 && titleCount('<h1>a</h1><h1>b</h1>') === 2, 'fixture：标题计数正确');
ok(titleCount('<div class="list-head"><h2>私聊</h2></div><h1>页</h1>') === 1, 'fixture：list-head 分区标题不算页标题');
for (const id of PAGE_IDS) {
  const section = sectionOf(index, id);
  ok(Boolean(section), `页面容器存在：${id}`);
  ok(titleCount(section) <= 1, `${id} 的页标题最多一个（实际 ${titleCount(section)}）`);
}
const topbarTitles = [...index.matchAll(/<h1[^>]*>([^<]{1,20})<\/h1>/g)].map((match) => match[1].trim());
eq(new Set(topbarTitles).size, topbarTitles.length, `顶栏标题不重复：${topbarTitles.join('、')}`);
eq(DETAIL_PAGES.length, 13, 'detail 页清单 13 个（新增连接方式 / 密钥窗口）');
const detailTitles = DETAIL_PAGES.map((page) => page.title);
eq(new Set(detailTitles).size, detailTitles.length, 'detail 页标题不重复');
for (const page of DETAIL_PAGES) {
  ok(page.title && page.subtitle, `${page.key} 有标题和副标题`);
}

// ── 3. 一屏一主卡 ────────────────────────────────────────────────────────
const detailSrc = read('pages/detail.js');
// P79-S3：不再有按轮次写的骨架兜底；未知 key 只给中性空态（空态文案由各页自己给）。
ok(!detailSrc.includes('emptyTitle') && !detailSrc.includes('emptyNote'), 'detail 清单不再保留旧空态字段');
ok(!/function skeleton\(/.test(detailSrc), 'detail 不再有骨架兜底函数');
ok(detailSrc.includes("emptyState({ title: '这一页暂时打不开'"), '未知 key 走中性空态（不写轮次）');
ok(!sectionOf(index, 'page-detail').includes('class="card'), 'detail 容器里没有静态第二张卡');
function mainCardCount(source) { return (source.match(/className: ['"]card(?: [^'"]*)?['"]/g) || []).length; }
ok(mainCardCount("el('section', { className: 'card' })") === 1, 'fixture：主卡计数');
ok(mainCardCount("el('div', { className: 'card-actions' })") === 0, 'fixture：card-actions 不算主卡');

// ── 4. 间距只用 token（P65 新块）─────────────────────────────────────────
const start = css.indexOf('/* ══ P65 分层：components');
const end = css.indexOf('/* 动效三档');
ok(start >= 0 && end > start, '找到 P65 样式块');
const p65Css = css.slice(start, end);
const SPACING_PROP = /(?:^|\n)\s*(margin(?:-(?:top|right|bottom|left))?|padding(?:-(?:top|right|bottom|left))?|gap|row-gap|column-gap)\s*:\s*([^;]+);/g;
function spacingUsesTokens(declaration) {
  const match = /(?:margin|padding|gap)[^:]*:\s*([^;]+);?/.exec(declaration || '');
  if (!match) return false;
  const value = match[1].trim();
  if (/[a-z-]*var\(--m-/.test(value)) return true;
  if (/^(0|auto|0px|inherit|unset)(\s|$)/.test(value)) return true;
  if (/%/.test(value) && !/\d+px/.test(value)) return true;
  return false;
}
ok(spacingUsesTokens('margin: var(--m-space-2);'), 'fixture：token 间距通过');
ok(spacingUsesTokens('padding: 0;'), 'fixture：0 通过');
ok(!spacingUsesTokens('margin: 7px;'), 'fixture：裸 px 间距被抓到');
ok(!spacingUsesTokens('gap: 10px;'), 'fixture：裸 px gap 被抓到');
const spacingViolations = [];
for (const match of p65Css.matchAll(SPACING_PROP)) {
  const declaration = `${match[1]}: ${match[2]};`;
  if (!spacingUsesTokens(declaration)) spacingViolations.push(declaration);
}
eq(spacingViolations.length, 0, `P65 间距都走 token${spacingViolations.length ? `（违规：${spacingViolations.slice(0, 3).join(' / ')}）` : ''}`);

// ── 5. 空态有文案（index 里的空态 + detail 骨架的空态）──────────────────────
function emptyBlockOk(html) {
  return /class="empty"[^>]*>[\s\S]*?<b>[\s\S]*?<\/b>[\s\S]*?<span>[\s\S]*?<\/span>/.test(html);
}
ok(emptyBlockOk('<div class="empty"><b>空</b><span>说明</span></div>'), 'fixture：空态有标题+说明');
ok(!emptyBlockOk('<div class="empty"><b>空</b></div>'), 'fixture：缺说明的空态被抓到');
for (const match of index.matchAll(/<div[^>]*class="empty"[^>]*>[\s\S]*?<\/div>/g)) {
  ok(emptyBlockOk(match[0]), `index 空态有标题+说明：${match[0].slice(0, 40)}`);
}
ok(!/emptyTitle:|emptyNote:/.test(detailSrc), 'detail 每页不再依赖骨架空态文案（各页自己给 emptyState）');

// ── 6. 新页面不直接发请求（网络只在 app.js/页面回调里）─────────────────────
for (const page of ['pages/me.js', 'pages/detail.js', 'pages/appearance.js']) {
  ok(!/\bfetch\s*\(/.test(read(page)), `${page} 不直接 fetch`);
}

console.log(`✓ test-mobile-composition（${passed} 断言）`);
