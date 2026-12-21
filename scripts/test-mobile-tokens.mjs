#!/usr/bin/env node
/**
 * P65-R3：手机端「token」门禁 — mobile.css 里颜色只允许 token 变量 + 白名单 hex；
 * P65 新块里的圆角/字号必须走变量（旧类暂留，逐轮迁移）。
 *
 * 每条检查都带正负 fixture；只读源码，不连网关。
 * 运行：node scripts/test-mobile-tokens.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const css = fs.readFileSync(path.join(MOBILE, 'mobile.css'), 'utf8');
const HEADER = fs.readFileSync(path.join(MOBILE, 'theme.js'), 'utf8');

// ── 1. 颜色：hex 只允许出现在 `--m-*` 变量定义里 ──────────────────────────
const HEX_RE = /#[0-9a-fA-F]{3,8}\b/;
const TOKEN_LINE_RE = /^\s*--m-[a-z0-9-]+\s*:/;
function hexLineAllowed(line) {
  if (!HEX_RE.test(line)) return true;
  return TOKEN_LINE_RE.test(line);
}
ok(hexLineAllowed('  --m-bg: #f5f6f8;'), 'fixture：token 定义里的 hex 允许');
ok(!hexLineAllowed('  color: #ff0000;'), 'fixture：裸 hex 被抓到');
ok(!hexLineAllowed('  border-bottom: 1px solid #eee;'), 'fixture：裸 hex 边线被抓到');
const hexViolations = css.split('\n')
  .map((line, index) => ({ line: line.trim(), no: index + 1 }))
  .filter((item) => !hexLineAllowed(item.line));
eq(hexViolations.length, 0, `mobile.css 没有 token 之外的 hex${hexViolations.length ? `（行 ${hexViolations.slice(0, 3).map((item) => item.no).join(',')}）` : ''}`);
const hexTotal = (css.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length;
ok(hexTotal >= 30, `白名单 hex 都在 token 层（共 ${hexTotal} 处）`);

// ── 2. P65 新块：圆角 / 字号必须走变量 ────────────────────────────────────
const p65Start = css.indexOf('/* ══ P65 分层：components');
const p65End = css.indexOf('/* 动效三档');
ok(p65Start >= 0 && p65End > p65Start, '找到 P65 样式块');
const p65 = css.slice(p65Start, p65End);

function tokenOnly(declaration) {
  const match = /:\s*([^;]+);?/.exec(declaration || '');
  if (!match) return false;
  const value = match[1].trim();
  if (/var\(--m-/.test(value)) return true;
  return /^(0|inherit|unset|50%|999px)$/.test(value);
}
ok(tokenOnly('border-radius: var(--m-radius-md);'), 'fixture：圆角变量通过');
ok(tokenOnly('font-size: var(--m-font-sm);'), 'fixture：字号变量通过');
ok(!tokenOnly('border-radius: 7px;'), 'fixture：裸圆角被抓到');
ok(!tokenOnly('font-size: 14px;'), 'fixture：裸字号被抓到');

const declarationsOf = (property) => [...p65.matchAll(new RegExp(`(?:^|\\n)\\s*${property}\\s*:\\s*([^;]+);`, 'g'))];
for (const name of ['border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius']) {
  for (const match of declarationsOf(name)) {
    ok(tokenOnly(`${name}: ${match[1]};`), `P65 ${name} 走 token：${match[1].trim()}`);
  }
}
for (const match of declarationsOf('font-size')) {
  ok(tokenOnly(`font-size: ${match[1]};`), `P65 font-size 走 token：${match[1].trim()}`);
}
// P65 新块里不写死颜色（theme.js 才是色板真源）。
ok(!/#[0-9a-fA-F]{3,8}\b/.test(p65), 'P65 新块没有裸 hex');
ok(!/rgba?\(/.test(p65), 'P65 新块没有写死 rgb/rgba（用 token）');

// ── 3. token 刻度在文件里（值要和 MOBILE-UI.md 一致）───────────────────────
for (const [name, value] of [
  ['--m-space-1', '4px'], ['--m-space-2', '8px'], ['--m-space-3', '12px'], ['--m-space-4', '16px'], ['--m-space-5', '24px'],
  ['--m-radius-sm', '8px'], ['--m-radius-md', '12px'], ['--m-radius-lg', '16px'],
  ['--m-font-sm', '12px'], ['--m-font-md', '13px'], ['--m-font-lg', '15px'], ['--m-font-xl', '17px'],
  ['--m-motion-fast', '120ms'], ['--m-motion-base', '180ms'], ['--m-motion-slow', '240ms'],
  ['--m-z-topbar', '10'], ['--m-z-tabbar', '20'], ['--m-z-overlay', '40'], ['--m-z-modal', '60'], ['--m-z-toast', '80'],
  ['--m-control-h', '44px'], ['--m-topbar-h', '56px'], ['--m-page-x', 'var(--m-space-4)'],
  ['--m-avatar-sm', '32px'], ['--m-avatar-md', '48px'], ['--m-avatar-lg', '72px'],
]) {
  ok(new RegExp(`${name}\\s*:\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(css), `token ${name}: ${value}`);
}

// ── 4. 主题变量白名单：theme.js 只能写 mobile.css 里已有的 --m-* ────────────
const COLOR_VARS = HEADER.match(/export const COLOR_VARS = Object\.freeze\(\{([\s\S]*?)\}\);/)?.[1] || '';
const declaredVars = new Set([...css.matchAll(/(--m-[a-z0-9-]+)\s*:/g)].map((match) => match[1]));
ok(declaredVars.has('--m-bg') && declaredVars.has('--m-accent') && declaredVars.has('--m-radius-md'), '主题要覆盖的变量在 CSS 里都有默认值');
const usedVars = [...COLOR_VARS.matchAll(/'(--m-[a-z0-9-]+)'/g)].map((match) => match[1]);
ok(usedVars.length >= 18, `颜色变量白名单 ${usedVars.length} 个`);
for (const name of usedVars) ok(declaredVars.has(name), `颜色变量 ${name} 在 CSS 里有定义`);
ok(!/--m-bg-image\s*:/.test(css) && css.includes('data-has-bg'), '背景图变量只由主题运行时写入（CSS 里有 data-has-bg 钩子）');

// ── 5. 深浅同构：颜色 token 两套值 ────────────────────────────────────────
ok(css.includes(':root[data-theme="dark"]'), '手动深色块存在');
ok(css.includes('@media (prefers-color-scheme: dark)'), '跟随系统深色块存在');
const darkBlockStart = css.indexOf(':root[data-theme="dark"]');
const systemDarkStart = css.indexOf('@media (prefers-color-scheme: dark)');
ok(darkBlockStart > 0 && systemDarkStart > darkBlockStart, '两套深色值都在 token 层');
for (const name of ['--m-bg', '--m-surface', '--m-text', '--m-line', '--m-accent']) {
  const darkBlock = css.slice(darkBlockStart, systemDarkStart);
  ok(darkBlock.includes(`${name}:`), `深色块定义了 ${name}`);
}
ok(css.includes(':root[data-motion="0"]'), '动效 0 档有规则');
ok(css.includes('prefers-reduced-motion'), '尊重系统减少动效');

console.log(`✓ test-mobile-tokens（${passed} 断言，token 外裸 hex 0）`);
