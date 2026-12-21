// P14-R5 + P17-R3 + P61-R17：前端视觉基线 + token 卫生。
// 颜色跟 DSH token；一个 GENZAI 强调色只做身份；圆角/间距/字号/控件高走 --qbw-*；
// 共享网格必须等高（stretch），不再写死旧品牌粉/蓝。
//
// P61-R17 增补（视觉标准见 docs/UI-GEN3-DESIGN.md §3.2）：
//   · 写死 hex / rgba 总数不得高于 R17 基线（38 / 27），品牌色白名单之外不得新增；
//   · 新增/修改块（P61-R17 / P61-R18 标记）里 hex / rgba = 0，间距/字号/圆角必须 var(--qbw-*)；
//   · token 定义了就必须被引用（CSS 或 src-ui JS），防死 token；
//   · 两种牌强调色只有一个：--qbw-accent === --qbw-brand（DSH brand，带 DeepSeek 蓝兜底）。
// 正/负用例：scripts/fixtures/ui-tokens-fixtures.json。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CSS_PATH = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui/console.css');
const uiDir = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui');

const css = fs.readFileSync(CSS_PATH, 'utf8');
const jsText = fs.readdirSync(uiDir).filter((name) => name.endsWith('.js')).sort()
  .map((name) => fs.readFileSync(path.join(uiDir, name), 'utf8')).join('\n');
const doc = fs.readFileSync(path.join(ROOT, 'docs/UI-GEN3-DESIGN.md'), 'utf8');
const fixtures = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/ui-tokens-fixtures.json'), 'utf8'));

/** R17 开工前实测（2026-12-10）：只许降，不许升。 */
const BASELINE = Object.freeze({ hex: 38, rgba: 27, px: 3949 });

let failures = 0;
let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label} ${extra}`); }
}
const rule = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]*)\\}`));
  return match ? match[1] : '';
};

/** 只扫规则行：token 定义（--qbw-*:）允许写品牌兜底色，其余规则必须走 token。 */
function lintBlock(text) {
  const out = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('/*') || line.startsWith('*') || line.startsWith('//')) continue;
    if (line.startsWith('@media') || line.startsWith('@supports') || line.startsWith('@container')) continue;
    if (/#[0-9a-fA-F]{3,8}\b/.test(line)) out.push({ code: 'hardcoded-hex', line });
    if (/rgba?\(/.test(line)) out.push({ code: 'hardcoded-rgba', line });
    const isDef = /^--qbw-[a-z0-9-]+\s*:/.test(line);
    // 结构尺寸（顶栏 57 / 媒体查询）不在本 lint 里；这里只抓间距/字号/圆角/宽高这类可 token 化的 px。
    if (!isDef && /(?:^|[;{])\s*(?:margin|padding|gap|row-gap|column-gap|font-size|line-height|border-radius|width|height|min-height|max-height|top|right|bottom|left)\s*:[^;}]*\b\d+(?:\.\d+)?px\b/.test(line)) {
      out.push({ code: 'raw-px', line });
    }
  }
  return out;
}

/** 定义在 CSS，引用可以出现在 CSS 或 src-ui JS 的 inline style 里。 */
function deadTokens(definitionText, usageText) {
  const defs = [...new Set([...definitionText.matchAll(/(--qbw-[a-z0-9-]+)\s*:/g)].map((m) => m[1]))];
  return defs.filter((token) => !new RegExp(`var\\(${token}[),]`).test(usageText));
}

/** 取一段带 P61 标记的 CSS 块：marker → 下一个空行/大段注释/文件尾；lines 可限定行数。 */
function markerBlock(marker, { toEnd = false, lines = 0 } = {}) {
  const start = css.indexOf(marker);
  if (start < 0) return '';
  const rest = css.slice(start);
  if (lines > 0) return rest.split('\n').slice(0, lines).join('\n');
  if (toEnd) return rest;
  const end = rest.search(/\n\s*\n|\n\/\* ===|\n\/\* ──/);
  return end < 0 ? rest : rest.slice(0, end);
}

try {
  // ── 基础 token 定义 ────────────────────────────────────────────────────────
  for (const token of [
    '--qbw-radius-sm', '--qbw-radius-md', '--qbw-radius-lg',
    '--qbw-space-1', '--qbw-space-2', '--qbw-space-3', '--qbw-space-4', '--qbw-space-5',
    '--qbw-font-xs', '--qbw-font-sm', '--qbw-font-md', '--qbw-font-lg', '--qbw-font-xl',
    '--qbw-control-h', '--qbw-focus-ring',
    '--qbw-accent', '--qbw-accent-soft', '--qbw-accent-line', '--qbw-on-accent',
  ]) {
    ok(css.includes(`${token}:`), `定义 ${token}`);
  }
  ok(css.includes('--qbw-page-x:'), '定义页边距 token --qbw-page-x');
  ok(css.includes('--qbw-card-head-h:'), '定义卡片头高 token --qbw-card-head-h');
  ok(css.includes('--qbw-elevation-1:') && css.includes('--qbw-elevation-2:'), '定义投影 token elevation-1/2');
  ok(css.includes('--qbw-scrim:'), '定义遮罩 token --qbw-scrim');
  ok(css.includes('--qbw-ok-soft:') && css.includes('--qbw-warn-soft:') && css.includes('--qbw-err-soft:'), '定义状态底 token ok/warn/err-soft');
  ok(css.includes('body[data-ds-dark-theme]{'), '深色主题语义层仍在');
  const darkBlock = css.slice(css.indexOf('body[data-ds-dark-theme]{'), css.indexOf('}', css.indexOf('body[data-ds-dark-theme]{')));
  ok(darkBlock.includes('--qbw-accent: var(--qbw-brand)'), '深色主题重算 accent（深浅同构）');
  ok(darkBlock.includes('--qbw-ok-soft:') && darkBlock.includes('--qbw-warn-soft:') && darkBlock.includes('--qbw-err-soft:'), '深色主题重算状态底');

  // ── 一个品牌强调色：accent === brand ──────────────────────────────────────
  ok(!/--qbw-accent\s*:\s*#[0-9a-fA-F]/.test(css), '不再给 accent 单独写死第二个蓝');
  ok(/--qbw-accent:\s*var\(--qbw-brand\)/.test(css), 'accent 引用 brand（只有一个强调色）');
  ok(/--qbw-brand:\s*var\(--dsw-alias-brand-primary,\s*#4d6bfe\)/.test(css), 'brand 映射 DSH + DeepSeek 蓝兜底');

  // ── 卡片/网格/控件仍走统一 token ─────────────────────────────────────────
  const card = rule('.qbw-card');
  ok(card.includes('var(--qbw-radius-md)') && card.includes('var(--qbw-space-3)'), '卡片用统一圆角/内边距');
  const v3card = rule('.qbw-v3 .qbw-card');
  ok(v3card.includes('var(--qbw-radius-lg)') && css.includes('.qbw-v3 .qbw-card{padding:var(--qbw-space-3)}'), 'v3 卡片用统一大圆角/12 内边距');
  const input = rule('.qbw-input,.qbw-select,.qbw-textarea');
  ok(input.includes('var(--qbw-radius-sm)') && input.includes('var(--qbw-font-lg)'), '输入框用统一圆角/字号');
  const btn = rule('.qbw-btn');
  ok(btn.includes('var(--qbw-radius-sm)') && btn.includes('var(--qbw-control-h)'), '按钮用统一圆角/控件高');
  const hint = rule('.qbw-hint');
  ok(hint.includes('var(--qbw-font-xs)'), '小字用统一 11px');
  const table = rule('.qbw-table');
  ok(table.includes('var(--qbw-font-md)'), '表格正文用 12px');
  ok(rule('.qbw-age').includes('var(--qbw-font-xs)'), '内心年龄小字有统一样式');

  // ── 等高 / 子卡不写 height:100% ───────────────────────────────────────────
  for (const selector of ['.qbw-grid', '.qbw-cols', '.qbw-kpis', '.qbw-status-grid', '.qbw-v3 .qbw-subsys-grid']) {
    ok(rule(selector).includes('align-items:stretch'), `${selector} 等高`);
  }
  ok(!/\.qbw-card\{[^}]*height:100%/.test(css), '卡片不写 height:100%（靠 grid stretch）');

  // ── 写死 hex / rgba / px：总数不得高于 R17 基线 ───────────────────────────
  const hexCount = (css.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length;
  const rgbaCount = (css.match(/rgba?\(/g) || []).length;
  const pxCount = (css.match(/\b\d+(?:\.\d+)?px\b/g) || []).length;
  ok(hexCount <= BASELINE.hex, `写死 hex ${hexCount} ≤ 基线 ${BASELINE.hex}`);
  ok(rgbaCount <= BASELINE.rgba, `写死 rgba ${rgbaCount} ≤ 基线 ${BASELINE.rgba}`);
  ok(pxCount <= BASELINE.px, `写死 px ${pxCount} ≤ 基线 ${BASELINE.px}`);
  console.log(`  （R17 基线 hex ${BASELINE.hex} / rgba ${BASELINE.rgba} / px ${BASELINE.px}，当前 ${hexCount} / ${rgbaCount} / ${pxCount}）`);

  // 品牌色白名单：token 定义里只允许 DSH 兜底色；规则里只允许历史 fallback 与纯黑白媒体底色。
  const TOKEN_HEX = new Set([
    '#ffffff', '#f2f4f7', '#1f2328', '#5b6472', '#d0d5dd', '#e3e6ee', '#4d6bfe',
    '#2fbf71', '#b97800', '#e5484d', '#232324', '#2c2c2e', '#f9fafb', '#cfd3d6',
    '#3a3a3c', '#2f2f31', '#4d93f8', '#151517', '#3dd68c', '#f5a623', '#ff6369',
    '#0d0d0d', '#f2f2f2',
  ]);
  // P62-R2：warn 兜底色统一成 token 定义里的 #b97800，规则里不再允许旧的 #b8860b（只许降不许升）。
  const RULE_HEX = new Set(['#b97800', '#000', '#fff']);
  const weirdHex = [];
  for (const line of css.split('\n')) {
    for (const match of line.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      const value = match[0].toLowerCase();
      const isDef = /^\s*--qbw-[a-z0-9-]+\s*:/.test(line);
      const allowed = isDef ? TOKEN_HEX.has(value) : RULE_HEX.has(value);
      if (!allowed) weirdHex.push(`${value} @ ${line.trim().slice(0, 64)}`);
    }
  }
  ok(weirdHex.length === 0, 'hex 全部在白名单（品牌色/DSH 兜底/历史 fallback）', weirdHex.slice(0, 3).join('；'));

  // ── 死 token：定义了就必须被引用（CSS 或 src-ui JS）────────────────────────
  const dead = deadTokens(css, css + '\n' + jsText);
  ok(dead.length === 0, `无死 token（定义 ${new Set([...css.matchAll(/(--qbw-[a-z0-9-]+)\s*:/g)].map((m) => m[1])).size} 个）`, dead.join('、'));

  // ── 新增/修改块：P61-R17 / R18 标记块不得有写死颜色 ───────────────────────
  const r17TokenStart = css.indexOf('P61-R17：视觉标准补齐');
  const r17Tokens = r17TokenStart < 0 ? '' : css.slice(r17TokenStart, css.indexOf('\n}', r17TokenStart) + 2);
  ok(r17Tokens.length > 200, 'P61-R17 token 块存在');
  ok(lintBlock(r17Tokens).filter((v) => v.code !== 'raw-px').length === 0, 'P61-R17 token 块无写死颜色', JSON.stringify(lintBlock(r17Tokens).slice(0, 2)));
  const r17Glow = markerBlock('P61-R17：三态同构', { lines: 3 });
  ok(r17Glow.length > 40, 'P61-R17 状态底块存在');
  ok(r17Glow.includes('var(--qbw-warn-soft)') && r17Glow.includes('var(--qbw-err-soft)'), 'P61-R17 状态底 token 真被引用');
  ok(lintBlock(r17Glow).length === 0, 'P61-R17 状态底块无写死颜色/px', JSON.stringify(lintBlock(r17Glow).slice(0, 2)));
  const r18 = markerBlock('P61-R18：本轮页视觉落地', { toEnd: true });
  if (r18) {
    ok(lintBlock(r18).length === 0, 'P61-R18 落地块无写死颜色/px', JSON.stringify(lintBlock(r18).slice(0, 3)));
    ok(/var\(--qbw-/.test(r18), 'P61-R18 落地块使用 --qbw-* token');
  }

  // ── 视觉标准已入档（门禁可引用）──────────────────────────────────────────
  for (const marker of ['### 3.2 视觉标准', '间距', '字号 / 行高', '圆角 / 控件高', '卡片解剖', '对称', '深浅同构', '禁止']) {
    ok(doc.includes(marker), `UI-GEN3-DESIGN §3.2 含「${marker}」`);
  }
  ok(doc.includes('`--qbw-page-x`') && doc.includes('`--qbw-card-head-h`') && doc.includes('`--qbw-space-3`'), '视觉标准写死间距/卡片头的 token 名');

  // ── 正/负用例（fixtures）─────────────────────────────────────────────────
  const fixtureLines = (lintResult) => [...new Set(lintResult.map((item) => item.code))].sort();
  for (const item of fixtures.lint.positive) {
    ok(lintBlock(item.text).length === 0, `fixtures 正例：${item.name}`, JSON.stringify(lintBlock(item.text).slice(0, 2)));
  }
  for (const item of fixtures.lint.negative) {
    const codes = fixtureLines(lintBlock(item.text));
    const expected = [...item.expect].sort();
    ok(expected.every((code) => codes.includes(code)), `fixtures 负例命中：${item.name}`, `实际 ${codes.join(',')}`);
  }
  const tokenPos = fixtures.tokens.positive;
  ok(deadTokens(tokenPos.text, tokenPos.text).length === 0, 'fixtures 正例：token 有定义也有引用');
  const tokenNeg = fixtures.tokens.negative;
  const deadNeg = deadTokens(tokenNeg.text, tokenNeg.text);
  ok(deadNeg.length === tokenNeg.dead.length && tokenNeg.dead.every((token) => deadNeg.includes(token)), 'fixtures 负例：死 token 能被抓出', deadNeg.join(','));
} finally {
  // 保持不吞错：断言失败统一走退出码。
}

if (failures) {
  console.error(`\n✗ test-ui-tokens 失败 ${failures} 项 / 共 ${checks} 项`);
  process.exit(1);
}
console.log(`\n✓ test-ui-tokens 通过（${checks} 项断言）`);
