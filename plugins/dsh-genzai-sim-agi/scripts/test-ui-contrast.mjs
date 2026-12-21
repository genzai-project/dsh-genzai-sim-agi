// 界面可见性回归：防止"浅色底 + 浅色字"和"未限定作用域的全局覆盖"再次出现。
//
// 背景：2026-10-27 深色主题下更新弹窗像白膜（白底浅字）；
// 2026-11-01 反过来：一键安装弹窗写死深色，浅色主题下深底深字。
// 现在规则：**所有弹窗必须跟随主题 token**，不允许写死深/浅色。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'client.js');
const css = fs.readFileSync(file, 'utf8');

// 1) 弹窗必须成对使用主题表面色/前景色，不能写死颜色
const modal = /\.qbw-modal\{([^}]*)\}/.exec(css)?.[1] ?? '';
assert.ok(modal, '找不到 .qbw-modal 样式');
assert.match(modal, /background:\s*var\(--qbw-surface\)/, '.qbw-modal 背景必须用 --qbw-surface（跟随深浅主题）');
assert.match(modal, /color:\s*var\(--qbw-text\)/, '.qbw-modal 文字必须用 --qbw-text');
assert.ok(!/#[0-9a-f]{3,8}/i.test(modal), '.qbw-modal 不允许写死颜色');

// 2) 主题语义层必须存在，且映射 DSH 的 light/dark token
for (const token of ['--qbw-surface', '--qbw-text', '--qbw-muted', '--qbw-line', '--qbw-brand']) {
  assert.ok(css.includes(`${token}:`), `缺少主题变量 ${token}`);
}
assert.ok(css.includes('var(--dsw-alias-bg-overlay') && css.includes('var(--dsw-alias-label-primary'),
  '--qbw-* 必须映射 DSH 主题 token');

// 2b) P30：DSH 的 token 在 body 上，深色必须有一层 body 作用域覆盖；
// 否则 :root 解析不到 --dsw-*，会落回浅色 fallback（白卡片 + 白字）。
const dark = /body\[data-ds-dark-theme\]\{([^}]*)\}/.exec(css)?.[1] ?? '';
assert.ok(dark, '缺少 body[data-ds-dark-theme] 深色主题覆盖');
for (const token of ['--qbw-surface', '--qbw-surface-2', '--qbw-text', '--qbw-muted', '--qbw-line', '--qbw-brand', '--qbw-on-brand']) {
  assert.match(dark, new RegExp(`${token.replace(/-/g, '\\-')}\\s*:`), `深色覆盖缺少 ${token}`);
}
assert.match(dark, /--qbw-surface:\s*var\(--dsw-alias-bg-layer-1/, '深色卡片底色必须用 bg-layer-1');
assert.match(dark, /--qbw-text:\s*var\(--dsw-alias-label-primary/, '深色正文必须用 label-primary');
assert.match(dark, /--qbw-on-brand:\s*var\(--dsw-alias-bg-base/, '深色主按钮字必须用 bg-base');
assert.match(dark, /--qbw-accent-line:/, '深色覆盖缺少 accent-line（它在 :root 引用了浅色变量）');
assert.match(dark, /--qbw-focus-ring:/, '深色覆盖缺少 focus-ring');

// 3) 禁止未限定作用域的固定浅色文字覆盖（会污染所有页面）
const globalLightText = [/^\.qbw-hint\{color:#/m, /^\.qbw-chip\{background:rgba\(255,255,255/m];
for (const bad of globalLightText) {
  assert.ok(!bad.test(css), `发现未限定作用域的浅色覆盖：${bad}`);
}

// 4) 旧的“弹窗强制浅色”补丁必须已经删除
assert.ok(!css.includes('#9aa3ad'), '弹窗不允许再写死 #9aa3ad');
assert.ok(!/\.qbw-modal[^{]*\{[^}]*color:\s*#f2f5f7/i.test(css), '弹窗不允许强制浅色文字');

// 5) 交互状态必须可见（hover / focus-visible / disabled）
assert.ok(css.includes('.qbw-btn2:hover:not(:disabled)'), '次要按钮缺少 hover 样式');
assert.ok(css.includes('.qbw-btn:focus-visible'), '按钮缺少 focus-visible 样式');
assert.ok(/\.qbw-btn:disabled/.test(css), '按钮缺少 disabled 样式');

// 6) 主要文字使用主题 label token（而不是写死 #fff）
assert.match(css, /\.qbw-app\{[^}]*color:var\(--dsw-alias-label-primary\)/, '.qbw-app 的文字颜色应跟随主题 label-primary');

// 7) 切页时布局不许跳：内容区必须预留滚动条槽位（否则长/短页面切换会差 15px），
//    页容器要有入场动画，顶栏高度要固定（说明文字长短不一时正文不上下跳）。
assert.match(css, /\.qbw-v3 \.qbw-body\{[^}]*scrollbar-gutter:stable/, '内容区缺少 scrollbar-gutter:stable，切页会左右跳');
assert.ok(css.includes('@keyframes qbw-page-in'), '缺少切页入场动画 qbw-page-in');
assert.match(css, /\.qbw-v3 \.qbw-topbar > div:first-child\{min-height:57px\}/, '顶栏标题区缺少固定高度，切页会上下跳');

console.log('✅ 界面可见性检查通过');
