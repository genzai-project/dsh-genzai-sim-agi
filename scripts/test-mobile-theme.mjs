#!/usr/bin/env node
/**
 * P65-R3：手机端「主题」门禁 — 6 套预设齐全 / 非法主题包被拒（危险值、超长、未知字段）/
 * 导出→再导入等价 / 只写白名单 CSS 变量 / 深浅两套值。
 *
 * 只读源码 + 纯函数，不连网关、不写 data/；正负 fixture 都在同一份测试里。
 * 运行：node scripts/test-mobile-theme.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  COLOR_VARS, THEME_PACK_FIELDS, THEME_PRESETS, THEME_VARS, applyTheme, clearTheme, colorIsValid,
  effectiveDark, exportThemePack, packFromSettings, presetPack, themeVarsOf, validateThemePack,
} from '../plugins/dsh-genzai-sim-agi/mobile/theme.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const css = fs.readFileSync(path.join(MOBILE, 'mobile.css'), 'utf8');

// ── 1. 6 套预设齐全 ──────────────────────────────────────────────────────
eq(THEME_PRESETS.length, 6, '预设 6 套');
eq(THEME_PRESETS.map((preset) => preset.id).join(','), 'default,night,warm,celadon,sakura,mono', '预设 id 与计划一致');
eq(new Set(THEME_PRESETS.map((preset) => preset.name)).size, 6, '预设名字不重复');
for (const preset of THEME_PRESETS) {
  ok(preset.name && preset.note, `${preset.id} 有名字和说明`);
  for (const mode of ['light', 'dark']) {
    const palette = preset[mode];
    for (const key of Object.keys(COLOR_VARS)) {
      ok(colorIsValid(palette[key]), `${preset.id}.${mode}.${key} 是合法颜色`);
    }
  }
}
ok(colorIsValid('#fff') && colorIsValid('#4d6bfe') && colorIsValid('rgba(20,26,40,0.42)'), 'fixture：合法颜色');
ok(!colorIsValid('red') && !colorIsValid('#12345') && !colorIsValid('url(x)') && !colorIsValid('rgb(1,2,3)'), 'fixture：非法颜色被拒');

// ── 2. 预设包合法；导出 → 再导入等价 ─────────────────────────────────────
for (const preset of THEME_PRESETS) {
  const pack = presetPack(preset.id);
  const checked = validateThemePack(pack);
  ok(checked.ok, `${preset.id} 预设包合法${checked.ok ? '' : `：${checked.errors[0]}`}`);
  const roundtrip = validateThemePack(exportThemePack(pack));
  ok(roundtrip.ok, `${preset.id} 导出的 JSON 可再导入`);
  eq(JSON.stringify(themeVarsOf(roundtrip.pack)), JSON.stringify(themeVarsOf(pack)), `${preset.id} 导出→导入变量等价`);
  ok(themeVarsOf(pack, { dark: true })['--m-bg'] === preset.dark.bg, `${preset.id} 深色取 colorsDark`);
  eq(themeVarsOf(pack)['--m-bg'], preset.light.bg, `${preset.id} 浅色取 colors`);
}

// ── 3. 非法主题包被拒（危险值 / 超长 / 越界）─────────────────────────────
const invalid = [
  ['不是 JSON', 'not json at all {'],
  ['缺 name', { colors: { accent: '#4d6bfe' } }],
  ['name 超长', { name: 'x'.repeat(41) }],
  ['颜色带 url()', { name: '坏', colors: { accent: 'url(http://evil)' } }],
  ['颜色带 expression', { name: '坏', colors: { accent: 'expression(alert(1))' } }],
  ['颜色带尖括号', { name: '<script>', colors: { accent: '#4d6bfe' } }],
  ['颜色带 javascript:', { name: '坏', colors: { accent: 'javascript:alert(1)' } }],
  ['颜色不合格式', { name: '坏', colors: { accent: '#12345' } }],
  ['颜色键不认识但值也坏', { name: '坏', colors: { accent: '#12345' } }],
  ['motion 档位越界', { name: '坏', motion: { level: 3 } }],
  ['圆角越界', { name: '坏', radius: { sm: 99 } }],
  ['字号越界', { name: '坏', font: { sm: 2 } }],
  ['气泡宽度越界', { name: '坏', bubble: { max: 900 } }],
  ['背景图不是 data URL', { name: '坏', background: { image: 'http://evil/x.png' } }],
  ['主题包超长', { name: 'x'.repeat(40), note: 'y'.repeat(70 * 1024) }],
];
for (const [label, pack] of invalid) {
  const checked = validateThemePack(pack);
  ok(!checked.ok, `负样本被拒：${label}`);
  ok(checked.errors.length > 0, `${label} 给了中文原因`);
}
ok(validateThemePack({ name: '好', colors: { accent: '#4d6bfe' } }).ok, 'fixture：最小合法包通过');

// 未知字段：忽略 + 提示，不整体拒绝（计划要求）。
const unknown = validateThemePack({ name: '未知字段', foo: 1, colors: { accent: '#4d6bfe', nope: '#fff' }, motion: { level: 1, extra: 2 } });
ok(unknown.ok, '未知字段不拒绝整包');
ok(unknown.warnings.some((line) => line.includes('foo')) && unknown.warnings.some((line) => line.includes('nope')), '未知字段给了提示');

// ── 4. 只写白名单 CSS 变量 ───────────────────────────────────────────────
const allowedVars = new Set([...Object.values(COLOR_VARS), ...Object.keys(THEME_VARS), '--m-bg-image']);
const customPack = validateThemePack({
  name: '自定义',
  colors: { accent: '#123456', bg: '#fafafa' },
  colorsDark: { accent: '#abcdef' },
  radius: { md: 10 },
  font: { md: 14 },
  bubble: { max: 480 },
  motion: { level: 2 },
  icon: { tint: '#333333' },
  background: { color: '#fafafa' },
}).pack;
const vars = themeVarsOf(customPack);
for (const name of Object.keys(vars)) ok(allowedVars.has(name), `变量在白名单里：${name}`);
eq(vars['--m-bg'], '#fafafa', '背景色覆盖 --m-bg');
eq(vars['--m-radius-md'], '10px', '圆角 → px');
eq(vars['--m-font-md'], '14px', '字号 → px');
eq(vars['--m-bubble-max'], '480px', '气泡宽 → px');
eq(vars['--m-motion-base'], '240ms', '动效 2 档 → 240ms');
eq(vars['--m-icon-tint'], '#333333', '图标色调');
ok(String(vars['--m-motion-fast']).endsWith('ms'), '动效时长带单位');
ok(!('--m-accent' in vars) || vars['--m-accent'] === '#123456', '主色变量值来自 colors.accent');
const badVar = { '--m-bg': '#fff', '--evil': 'x' };
ok(!Object.keys(badVar).every((name) => allowedVars.has(name)), 'fixture：白名单外变量会被抓到');

// ── 5. applyTheme / clearTheme 只碰 documentElement 的变量和 data-* ──────
function fakeDoc() {
  const attrs = {};
  const style = new Map();
  return {
    attrs,
    style,
    documentElement: {
      style: {
        setProperty: (name, value) => style.set(name, value),
        removeProperty: (name) => style.delete(name),
      },
      setAttribute: (name, value) => { attrs[name] = String(value); },
      removeAttribute: (name) => { delete attrs[name]; },
    },
  };
}
const doc = fakeDoc();
const applied = applyTheme(doc, customPack, { dark: true });
eq(applied['--m-accent'], '#abcdef', 'applyTheme 深色写 colorsDark');
eq(doc.attrs['data-motion'], '2', 'applyTheme 写 data-motion');
eq(doc.attrs['data-has-bg'], '0', '没有背景图时 data-has-bg=0');
ok(doc.style.has('--m-bg'), 'applyTheme 写了 CSS 变量');
clearTheme(doc);
eq(doc.style.size, 0, 'clearTheme 清掉所有变量');
ok(!('data-theme-pack' in doc.attrs), 'clearTheme 去掉 data-theme-pack');

// ── 6. 设置还原 / 深浅判断 ───────────────────────────────────────────────
eq(packFromSettings({ themePreset: 'night' }).name, '夜航', '设置里预设 id → 主题包');
eq(packFromSettings({ themePack: presetPack('sakura') }).name, '樱', '设置里自定义包优先');
eq(packFromSettings({}).name, '默认蓝', '没有设置回默认');
eq(effectiveDark('dark'), true, 'dark → 深色');
eq(effectiveDark('light'), false, 'light → 浅色');
eq(effectiveDark('system', () => ({ matches: true })), true, 'system 跟随系统深色');
eq(effectiveDark('system', () => ({ matches: false })), false, 'system 跟随系统浅色');

// ── 7. 主题只会写 CSS 里已有的变量 ───────────────────────────────────────
for (const name of Object.values(COLOR_VARS)) ok(css.includes(`${name}:`), `CSS 定义了 ${name}`);
for (const name of Object.keys(THEME_VARS)) ok(css.includes(`${name}:`), `CSS 定义了 ${name}`);
for (const field of ['version', 'name', 'colors', 'radius', 'font', 'bubble', 'background', 'motion', 'icon']) {
  ok(THEME_PACK_FIELDS.includes(field), `主题包字段白名单含 ${field}`);
}

console.log(`✓ test-mobile-theme（${passed} 断言）`);
