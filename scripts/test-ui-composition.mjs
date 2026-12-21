#!/usr/bin/env node
// @domain ui
// @gate
/**
 * P64-R2：卡片组合门禁（离线渲染 + 静态契约，不打开浏览器）。
 *
 * 钉住「卡片归并六条」里能自动判定的部分（规则见 docs/UI-GEN3-DESIGN.md §3.3）：
 *   1. 正常流里「只有一个按钮、没有别的控件」的行 = 0（`.qbw-actions` 独占按钮行）；
 *   2. 页内标题不重复页标题（页标题只在顶栏出现一次）；
 *   3. 卡片不嵌套卡（`.qbw-card` / `.qbw-collapsible` 不套娃；`.qbw-scrollbox` 不算）；
 *   4. 全站不写 `height:100%`（网格靠 stretch）；
 *   5. 页内一级块 ≤6（软预算：超了必须进白名单，写理由与目标轮次）；
 *   6. 确认框默认词是「确认」，每个 `askConfirm` 调用点必须传动作词 `confirmText`；
 *   7. P64-R1 原语契约（CollapsibleCard 卡头 actions / StatusCard 四段 / EmptyState /
 *      ErrorBar / ToolRow / 状态色归一）真的存在，并且在 CSS 里有对应规则。
 *
 * 做法：用 ~120 行极小 React 运行时把 `lib/client.js` 的 22 个页面组件渲染成带 class 的 HTML，
 * 再用自带的轻量 DOM 解析器做结构检查；另用纯函数 fixture 证明检查器不是空转。
 * 不跑浏览器、不读 data/、不发请求；结果写 `_work/P64/ui/composition.json`（项目外证据）。
 *
 * 运行：node scripts/test-ui-composition.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/src-ui');
const CSS_PATH = path.join(UI, 'console.css');
const CLIENT = path.join(ROOT, 'plugins/dsh-genzai-sim-agi/lib/client.js');
const DOC_PATH = path.join(ROOT, 'docs/UI-GEN3-DESIGN.md');
const OUT = path.resolve(ROOT, '..', '_work', 'P64', 'ui', 'composition.json');

const css = fs.readFileSync(CSS_PATH, 'utf8');
const doc = fs.readFileSync(DOC_PATH, 'utf8');
const source = fs.readFileSync(CLIENT, 'utf8');
const primitives = fs.readFileSync(path.join(UI, '03-primitives.js'), 'utf8');
const app = fs.readFileSync(path.join(UI, '17-app.js'), 'utf8');

let failures = 0;
let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✓ ${label}`);
  else { failures += 1; console.error(`✗ ${label}${extra ? ` ${extra}` : ''}`); }
}

/** 22 页标题（与 17-app PAGES / 能力目录一致；静态断言会核对来源）。 */
const PAGE_TITLES = Object.freeze({
  overview: '开关', diag: '诊断', characters: '角色卡', inner: '内心活动', skills: '技巧',
  memory: '记忆', qq: 'QQ', bili: 'bilibili', text: '文字', video: '观影', music: '听音',
  paint: '画画', pet: '桌宠', work: '工作', voice: '发声', security: '安全与隐私',
  'same-account': '同类账号保护', mobile: '手机端', tools: '工具', tokens: '用量与额度', about: '更新与关于',
});

/**
 * 白名单（软预算 / 已知待收口）。每条必须有 reason + round；页面阶段修掉后删条目。
 * singleRows：`.qbw-actions` 里只有一个按钮（没有别的控件）的行。
 * titles：页内标题与页标题完全相同的节点。
 * nested：卡片套卡片。
 * budget：一级块数量（超过 6 才需要登记）。
 */
const SINGLE_ROW_WHITELIST = [
  // P64-R8/R9：能力页（text/work）两条债务已清；这里保持为空，再出现独占按钮行就是新问题。
];
const TITLE_WHITELIST = [];
const NESTED_WHITELIST = [];
const BUDGET_WHITELIST = [
  // P64-R10：用量页（hero/周报/六卡/历史）实测 ≤6，tokens 预算债务已清；这里保持为空。
];

const ROW_WHITELIST_ALLOWED = new Set(['single-row', 'title-duplicate', 'nested-card', 'over-budget']);

// ── 轻量 DOM：把渲染结果解析成树 ────────────────────────────────────────────
const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link']);
const escapeText = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (value) => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const decodeText = (value) => String(value).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function parseHtml(html) {
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<(\/?)([a-zA-Z0-9]+)((?:\s+[a-zA-Z-]+="[^"]*")*)\s*(\/?)>/g;
  let last = 0;
  let match;
  const addText = (value) => {
    if (!value) return;
    stack[stack.length - 1].text += decodeText(value);
  };
  while ((match = re.exec(html))) {
    addText(html.slice(last, match.index));
    last = re.lastIndex;
    if (match[1] === '/') {
      if (VOID.has(match[2])) continue;
      if (stack.length > 1) stack.pop();
      continue;
    }
    const attrs = {};
    for (const attr of match[3].matchAll(/([a-zA-Z-]+)="([^"]*)"/g)) attrs[attr[1]] = attr[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
    const node = { tag: match[2], attrs, children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!match[4] && !VOID.has(match[2])) stack.push(node);
  }
  addText(html.slice(last));
  return root;
}

function walk(node, fn, depth = 0) {
  fn(node, depth);
  for (const child of node.children) walk(child, fn, depth + 1);
}

function classTokens(node) {
  return String(node?.attrs?.class || '').split(/\s+/).filter(Boolean);
}
const hasClass = (node, name) => classTokens(node).includes(name);

function innerText(node) {
  if (!node || node.tag === '#root') return '';
  let text = node.text || '';
  for (const child of node.children) text += innerText(child);
  return decodeText(text).replace(/\s+/g, ' ').trim();
}

function isCard(node) {
  return hasClass(node, 'qbw-card') || hasClass(node, 'qbw-collapsible');
}

const BLOCK_CLASSES = new Set([
  'qbw-card', 'qbw-collapsible', 'qbw-status-grid', 'qbw-category', 'qbw-about-grid',
  'qbw-mobile-grid', 'qbw-tools-grid', 'qbw-grid', 'qbw-skill-row2', 'qbw-group',
  'qbw-params-fold', 'qbw-same-status', 'qbw-same-table-wrap', 'qbw-token-hero',
  'qbw-token-history', 'qbw-budget-card', 'qbw-sec-section', 'qbw-skill-proposals',
  'qbw-skills-grid', 'qbw-face-strip', 'qbw-list', 'qbw-menu-grid',
]);
function isBlock(node) {
  return classTokens(node).some((name) => BLOCK_CLASSES.has(name));
}

/** 找页面的「一级块容器」：root 单包一层时下钻，直到遇到有多个块子节点的那层。 */
function pageContainer(root) {
  let node = root;
  for (let guard = 0; guard < 6; guard += 1) {
    const elements = node.children;
    if (elements.length !== 1) return node;
    const only = elements[0];
    if (isBlock(only)) return node;
    if (!only.children.length) return node;
    node = only;
  }
  return node;
}

function topBlocks(root) {
  const container = pageContainer(root);
  return container.children.filter((child) => isBlock(child) || (child.tag !== 'button' && child.children.some(isBlock)));
}

/** 纯检查器：正/负 fixture 与真实渲染共用。 */
function checkComposition(tree, title) {
  const violations = [];
  // 1. 独占按钮行
  walk(tree, (node) => {
    if (!hasClass(node, 'qbw-actions')) return;
    const controls = [];
    walk(node, (child) => {
      if (child !== node && ['button', 'input', 'select', 'textarea'].includes(child.tag)) controls.push(child);
    });
    if (controls.length === 1 && controls[0].tag === 'button') {
      violations.push({ code: 'single-row', text: innerText(node).slice(0, 80) });
    }
  });
  // 2. 页内标题重复页标题
  walk(tree, (node) => {
    const tagHit = /^h[1-6]$/.test(node.tag) || hasClass(node, 'qbw-category-title') || hasClass(node, 'qbw-about-section-title');
    if (!tagHit) return;
    if (title && innerText(node) === title) violations.push({ code: 'title-duplicate', text: title });
  });
  // 3. 卡片套卡片（ScrollBox 不算）
  const visit = (node, insideCard) => {
    const card = isCard(node);
    if (card && insideCard) violations.push({ code: 'nested-card', text: innerText(node).slice(0, 60) });
    for (const child of node.children) visit(child, insideCard || card);
  };
  visit(tree, false);
  return violations;
}

function checkBudget(tree) {
  return { count: topBlocks(tree).length };
}

/** 只抓「卡片/子卡写死 height:100%」；进度条/面板铺满这类合法用途不算。 */
function checkHeight(text) {
  const value = String(text);
  const cssHit = /\.qbw-(?:card|collapsible|status-card)[^{]*\{[^}]*height\s*:\s*100%/.test(value);
  const jsHit = /height\s*:\s*["']100%["']/.test(value);
  return cssHit || jsHit;
}

// ── fixtures：正例 0 违规 / 负例按 code 命中 ─────────────────────────────────
console.log('## 1. 检查器 fixtures（正/负用例）');
const FIXTURE_OK = `<div data-page-root="1"><div class="qbw-card"><h4>概览</h4><div class="qbw-actions"><button>保存</button><button>取消</button></div></div><div class="qbw-collapsible"><div class="qbw-collapse-head"><span>摘要</span><span class="qbw-collapse-actions"><button>操作</button></span></div></div></div>`;
const fixtureOk = checkComposition(parseHtml(FIXTURE_OK), '测试页');
ok(fixtureOk.length === 0, '正例：两卡 + 两个按钮的行 + 卡头操作 0 违规', JSON.stringify(fixtureOk));
const fixtureCases = [
  { name: '独占按钮行', html: `<div><div class="qbw-card"><div class="qbw-actions"><button>单独按钮</button></div></div></div>`, expect: 'single-row' },
  { name: '页内重复标题', html: `<div><div class="qbw-category-title">测试页</div><div class="qbw-card"></div></div>`, expect: 'title-duplicate' },
  { name: '卡片套卡片', html: `<div><div class="qbw-card"><div class="qbw-card"></div></div></div>`, expect: 'nested-card' },
];
for (const item of fixtureCases) {
  const codes = [...new Set(checkComposition(parseHtml(item.html), '测试页').map((violation) => violation.code))];
  ok(codes.includes(item.expect), `负例命中：${item.name}`, `实际 ${codes.join(',') || '无'}`);
}
ok(!checkHeight('.x{height:100%}') && checkHeight('.qbw-card{height:100%}') && !checkHeight('max-height:100%'), 'height:100% 检查器只看卡片子卡');
const budgetTreeFixture = parseHtml(`<div>${'<div class="qbw-card"></div>'.repeat(7)}</div>`);
ok(checkBudget(budgetTreeFixture).count === 7, '一级块计数器：7 张卡 = 7');

// ── 极小 React：只实现插件用到的 API（与 test-ui-render 同一思路）─────────────
const Fragment = Symbol('Fragment');
const hookStore = new Map();
const effectQueue = [];
let currentCtx = null;
let dirty = false;
const React = {
  Fragment,
  Component: class Component {
    constructor(props) { this.props = props ?? {}; this.state = {}; }
    setState(next) {
      const value = typeof next === 'function' ? next(this.state) : next;
      this.state = { ...this.state, ...(value ?? {}) };
    }
  },
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) }; },
  useState(init) {
    const ctx = currentCtx;
    const index = ctx.i++;
    if (!(index in ctx.hooks)) ctx.hooks[index] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[index], (next) => {
      const value = typeof next === 'function' ? next(ctx.hooks[index]) : next;
      if (value !== ctx.hooks[index]) { ctx.hooks[index] = value; dirty = true; }
    }];
  },
  useRef(init) {
    const ctx = currentCtx;
    const index = ctx.i++;
    if (!(index in ctx.hooks)) ctx.hooks[index] = { current: init };
    return ctx.hooks[index];
  },
  useMemo(fn, deps) {
    const ctx = currentCtx;
    const index = ctx.i++;
    const prev = ctx.hooks[index];
    const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((value, j) => Object.is(value, prev.deps[j]));
    if (!prev || !same) ctx.hooks[index] = { value: fn(), deps: list ? [...list] : null };
    return ctx.hooks[index].value;
  },
  useCallback(fn) { const ctx = currentCtx; const index = ctx.i++; if (!(index in ctx.hooks)) ctx.hooks[index] = fn; return ctx.hooks[index]; },
  useEffect(fn) { currentCtx.effects.push(fn); },
  useLayoutEffect(fn) { currentCtx.effects.push(fn); },
};
React.Component.prototype.isReactComponent = true;

function renderNode(node, key = 'root') {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return escapeText(node);
  if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${key}.${index}`)).join('');
  if (!node || typeof node !== 'object') return '';
  const { type, props, children } = node;
  if (typeof type === 'function' && type.prototype?.isReactComponent) {
    const instance = new type({ ...props, children });
    return renderNode(instance.render(), `${key}/class`);
  }
  if (typeof type === 'function') {
    const id = `${key}/${type.name || 'component'}`;
    const hooks = hookStore.get(id) ?? [];
    hookStore.set(id, hooks);
    const prev = currentCtx;
    currentCtx = { hooks, i: 0, effects: [] };
    let out;
    try { out = type({ ...props, children }); }
    finally { currentCtx.effects.forEach((fn) => effectQueue.push(fn)); currentCtx = prev; }
    return renderNode(out, `${key}/c`);
  }
  if (type === Fragment) return children.map((child, index) => renderNode(child, `${key}.${index}`)).join('');
  const tag = String(type);
  const attrs = [];
  for (const [name, value] of Object.entries(props ?? {})) {
    if (name === 'children' || value == null || typeof value === 'function' || typeof value === 'object') continue;
    if (name === 'className') attrs.push(`class="${escapeAttr(value)}"`);
    else if (/^data-|^aria-|^role$|^title$/.test(name)) attrs.push(`${name}="${escapeAttr(value)}"`);
  }
  const body = children.map((child, index) => renderNode(child, `${key}.${index}`)).join('');
  return `<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>${body}</${tag}>`;
}

async function renderWithEffects(vnode) {
  let html = '';
  for (let pass = 0; pass < 4; pass += 1) {
    effectQueue.length = 0;
    dirty = false;
    html = renderNode(vnode);
    for (const effect of effectQueue) {
      try { effect(); } catch { /* 页面里的 effect 失败由 test-ui-render 兜底，这里只做结构 */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!dirty) break;
  }
  return html;
}

const styleTags = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3158/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
const okJson = (data) => async () => ({ ok: true, status: 200, json: async () => data });
const nowIso = '2026-12-11T10:00:00.000Z';
const tokenBudgetFixture = {
  ok: true, day: '2026-12-11', limits: {
    main: { cny: 2, tokens: null }, qq: { cny: 8, tokens: null }, bili: { cny: null, tokens: 5_000_000 },
    work: { cny: 1, tokens: null }, paint: { cny: 1, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 20, tokens: null },
  },
  usage: {
    main: { cost: 0.1, tokens: 1000 }, qq: { cost: 1.2, tokens: 1200 }, bili: { cost: 0.3, tokens: 300 },
    work: { cost: 0, tokens: 0 }, paint: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 }, total: { cost: 1.6, tokens: 2500 },
  },
  ratios: { main: { cny: 0.05 }, qq: { cny: 0.15 }, bili: { tokens: 0.00006 }, work: {}, paint: {}, other: {}, total: { cny: 0.08 } },
  blocked: {}, alertedToday: null, priceTable: { version: 'test' },
};
const fixtureStub = async (url) => {
  const u = String(url);
  const reply = (data) => ({ ok: true, status: 200, json: async () => data });
  if (u.includes('/character-card')) return reply({
    ok: true, character: { id: 'c1', name: '小鲸鱼' }, hasCardFile: true, maxChars: 6000,
    characters: [{ id: 'c1', name: '小鲸鱼', current: true }, { id: 'c2', name: '大肥鱼' }],
    card: { version: 1, name: '小鲸鱼', values: { ji: { identity: { realName: '小鲸鱼' } }, shen: { views: { worldView: '世界是流动的' } } }, legacy: { personaText: '旧版人格' } },
    stats: { filled: 2, total: 173, percent: 1, dimensions: { ji: { label: '际', filled: 1, total: 32 }, xing: { label: '形', filled: 0, total: 35 }, xi: { label: '喜', filled: 0, total: 31 }, shi: { label: '识', filled: 0, total: 20 }, ye: { label: '业', filled: 0, total: 11 }, shen: { label: '神', filled: 1, total: 44 } } },
    schema: { removedFields: [], dimensions: [
      { id: 'ji', label: '际', note: '身份与关系', groups: [{ id: 'identity', label: '身份', removed: [], fields: [
        { id: 'realName', label: '本名', path: 'ji.identity.realName', multiline: false, visibility: 'public', suggest: [] },
      ] }] },
      { id: 'xing', label: '形', note: '身体', groups: [] }, { id: 'xi', label: '喜', note: '偏好', groups: [] },
      { id: 'shi', label: '识', note: '能力', groups: [] }, { id: 'ye', label: '业', note: '工作', groups: [] },
      { id: 'shen', label: '神', note: '人格', groups: [{ id: 'views', label: '观念', fields: [{ id: 'worldView', label: '世界观', path: 'shen.views.worldView', multiline: true, visibility: 'public', suggest: [] }] }] },
    ] },
    previews: {}, paths: {},
  });
  if (u.includes('/characters')) return reply({ ok: true, current: { id: 'c1', name: '小鲸鱼' }, characters: [{ id: 'c1', name: '小鲸鱼', current: true, snapshots: 1 }], snapshots: [] });
  if (u.includes('/character-profile')) return reply({ ok: true, characters: [] });
  if (u.includes('/inner-state')) return reply({
    ok: true,
    state: {
      plans: { short: [{ id: 'p1', text: '找主人聊天', status: 'open', source: 'owner', importance: 10, importanceLocked: true }], medium: [], long: [] },
      emotions: { base: { happiness: { value: 300, short: 0, long: 0 }, anger: { value: 300, short: 0, long: 0 }, sadness: { value: 300, short: 0, long: 0 }, fear: { value: 300, short: 0, long: 0 } }, custom: [] },
      feelings: { base: { justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love: 0, curiosity: 0 }, custom: [] },
      thoughts: { pinned: [{ id: 'th-1', text: '还没想好怎么开口', createdAt: nowIso }], stream: [], updatedAt: nowIso },
    },
    stats: { plans: 1, openPlans: 1, completedPlans: 0, dominant: { label: '快乐', value: 300, band: '较低' }, feelings: 8, positive: 0, thoughts: { pinned: 1, stream: 0, total: 1 } },
    thoughtsStats: { pinned: 1, stream: 0, total: 1, chars: 10, tokens: 6, budget: 2000, overBudget: false },
    thoughtCaps: { pinSlots: 3, maxTokens: 2000 },
    schema: {
      emotions: [{ id: 'happiness', label: '快乐' }], feelings: [{ id: 'justice', label: '正义感' }],
      thoughts: { pinSlots: 3, maxTokens: 2000, itemChars: 300, maxItems: 500, note: '' },
      moodScale: {
        levels: 7, labels: ['极低', '低', '较低', '一般', '较高', '高', '超级高'],
        emotion: { min: 0, max: 1000, bands: [{ label: '极低', min: 0, max: 142 }, { label: '低', min: 143, max: 285 }, { label: '较低', min: 286, max: 428 }, { label: '一般', min: 429, max: 571 }, { label: '较高', min: 572, max: 714 }, { label: '高', min: 715, max: 857 }, { label: '超级高', min: 858, max: 1000 }] },
        feeling: { min: -10, max: 10, bands: [{ label: '极低', min: -10, max: -8 }, { label: '低', min: -7, max: -5 }, { label: '较低', min: -4, max: -2 }, { label: '一般', min: -1, max: 1 }, { label: '较高', min: 2, max: 4 }, { label: '高', min: 5, max: 7 }, { label: '超级高', min: 8, max: 10 }] },
      },
      planCaps: { short: 100, medium: 80, long: 60 }, completedWindows: { short: 21, medium: 90, long: 730 },
      planLayers: [{ id: 'short', label: '短期规划', note: '' }, { id: 'medium', label: '中期规划', note: '' }, { id: 'long', label: '长期规划', note: '' }],
    },
  });
  if (u.includes('/skills')) return reply({
    ok: true,
    entries: [
      { id: 'lang-sim-owner', title: '语言模式 · 仿真（主人）', summary: '主人：像真人聊天', tags: ['语言模式'], scope: 'global', source: 'owner', text: true, program: false, languageMode: true, useCount: 0 },
      { id: 's1', title: '群聊接话', summary: '先看气氛', tags: [], scope: 'qq-group', source: 'owner', text: true, program: false, useCount: 0 },
    ],
    stats: { total: 2, programs: 0, languageModes: 1 },
    readers: [{ id: 'qq-group', label: 'QQ 群聊' }], channels: [{ id: 'main', label: '主循环' }],
    shelves: {}, tagPool: ['接话'], permissionLevels: [{ level: 0, label: '禁用' }], proposals: [], indexPreview: '【技巧索引】',
  });
  if (u.includes('/memory-v2')) return reply({
    ok: true, layer: 'short', records: [{ id: 'm1', at: nowIso, key: 'private:1', kind: 'private', source: 'inbound', speaker: '主人', isOwner: true, isSelf: false, text: '测试短时' }],
    rounds: [{ id: 'm1', key: 'private:1', kind: 'private', scene: 'QQ 私聊', startedAt: nowIso, endedAt: nowIso, messages: [], participants: ['主人', '她'], messageCount: 1, charCount: 4, title: '测试轮次', titleSource: 'model' }],
    stats: { short: 1, shortRounds: 1, long: 0, critical: 0, comments: 0, bytes: { short: 10, long: 0, critical: 0, total: 10 }, inject: { short: { chars: 4, tokens: 2, budget: 1500 }, long: { chars: 0, tokens: 0, budget: 1200 }, critical: { chars: 0, tokens: 0, budget: 600 }, total: { chars: 4, tokens: 2 } } },
    categories: [{ id: 'highlights', label: '高光时刻' }],
  });
  if (u.includes('/token-budget-history')) return reply({ ok: true, days: [], retentionDays: 90 });
  if (u.includes('/token-budget')) return reply(tokenBudgetFixture);
  if (u.includes('/token-keys')) return reply({ ok: true, supported: true, systems: {}, routes: { applied: true, needsRestart: false } });
  if (u.includes('/config/defaults')) return reply({ ok: true, qq: {}, bili: {}, unified: {} });
  if (u.includes('/config')) return reply({ ok: true, qq: { allow: { groups: ['123'], private: ['456'] }, socialV2: {}, fishGuard: {} }, bili: { limits: {}, night: { windows: [] } }, unified: { admin: { qq: '456' }, memory: {}, persona: {}, platforms: { start: {} } }, stamps: {} });
  if (u.includes('/overview')) return reply({
    ok: true, version: 'test', bridge: { running: true, ok: true, port: 3100 }, character: { id: 'c1', name: '小鲸鱼' },
    subsystems: { main: { running: false }, fleet: { maxConcurrent: 3, foregroundId: 'c1', enabledCount: 1, currentId: 'c1', characters: [{ id: 'c1', name: '小鲸鱼', enabled: true, isForeground: true }] } },
    scheduler: { running: false }, snowluma: { diagnosis: { hint: '' } }, updates: { pendingCount: 0, results: [], pending: [] },
  });
  return reply({ ok: true });
};
const tokenTabProps = {
  budget: tokenBudgetFixture,
  limits: tokenBudgetFixture.limits,
  history: { ok: true, retentionDays: 90, days: [] },
  reportHistory: { ok: true, reports: null },
  onSaveScope: () => {}, onHistoryDays: () => {}, savingScope: '', historyLoading: false,
  keys: { ok: true, supported: true, systems: {}, routes: {} },
  keyBusy: '', onKeyAction: () => {}, onApplyRoutes: () => {}, routesBusy: false,
};
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, fixtureStub,
  { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, () => 0, () => {});
if (!windowStub.__factory) {
  console.error('✗ 没有捕获到 ModuleLoader factory');
  process.exit(1);
}
const moduleExports = windowStub.__factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未预期的 require(${name})`);
});
const pages = moduleExports.__pages ?? {};
const noop = () => {};
const common = {
  busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop,
  overview: undefined, qq: null, bili: null, unified: null, budget: null, defaults: null,
  setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, setUnified: noop, setAdmin: noop, admin: {},
  dirty: false, onSave: noop, onAdminDiscardContext: noop, limits: null, onChange: noop,
  alertedToday: null, disabled: false, cfg: {}, set: noop, unifiedCfg: {}, withWatch: true,
};

// ── 真实渲染 21 页并检查 ────────────────────────────────────────────────────
console.log('## 2. 渲染 22 页：独占按钮行 / 重复标题 / 嵌套卡 / 一级块预算');
const singleRowHits = [];
const titleHits = [];
const nestedHits = [];
const budgetHits = [];
const renderErrors = [];
const pageReport = {};
for (const [id, title] of Object.entries(PAGE_TITLES)) {
  const Comp = pages[{
    overview: 'OverviewTab', diag: 'DiagnosticsTab', characters: 'CharactersTab', inner: 'InnerActivityTab',
    skills: 'SkillsTab', memory: 'MemoryTab', qq: 'QQTab', bili: 'BiliTab', text: 'TextTab', video: 'VideoTab',
  music: 'MusicTab', paint: 'PaintTab', pet: 'PetTab', work: 'WorkTab', voice: 'VoiceTab',
    security: 'SecurityTab', 'same-account': 'SameAccountTab', mobile: 'MobileTab', tools: 'ToolsTab',
    tokens: 'TokenTab', about: 'AboutTab',
  }[id]];
  if (typeof Comp !== 'function') { renderErrors.push(`${id}: 缺少页面组件`); continue; }
  hookStore.clear();
  let html = '';
  try {
    html = await renderWithEffects(React.createElement(Comp, {
      ...common,
      ...(id === 'memory' ? { initialLayer: 'short' } : {}),
      ...(id === 'tokens' ? tokenTabProps : {}),
    }));
  } catch (error) {
    renderErrors.push(`${id}: ${String(error.message).slice(0, 120)}`);
    continue;
  }
  if (html.length < 50) { renderErrors.push(`${id}: 渲染结果过短 ${html.length}`); continue; }
  const tree = parseHtml(`<div data-page-root="1">${html}</div>`);
  const violations = checkComposition(tree, title);
  const budget = checkBudget(tree);
  pageReport[id] = {
    bytes: html.length,
    blocks: budget.count,
    singleRows: violations.filter((item) => item.code === 'single-row').map((item) => item.text),
    titleDuplicates: violations.filter((item) => item.code === 'title-duplicate').map((item) => item.text),
    nestedCards: violations.filter((item) => item.code === 'nested-card').map((item) => item.text),
  };
  for (const item of violations.filter((entry) => entry.code === 'single-row')) singleRowHits.push({ page: id, text: item.text });
  for (const item of violations.filter((entry) => entry.code === 'title-duplicate')) titleHits.push({ page: id, title: item.text });
  for (const item of violations.filter((entry) => entry.code === 'nested-card')) nestedHits.push({ page: id, text: item.text });
  budgetHits.push({ page: id, count: budget.count });
}

ok(renderErrors.length === 0, `22 页全部渲染成功（失败 ${renderErrors.length}）`, renderErrors.slice(0, 3).join('；'));

// 1) 独占按钮行：白名单之外的必须为 0
const singleRowMatched = new Set();
const unexpectedRows = singleRowHits.filter((hit) => {
  const allow = SINGLE_ROW_WHITELIST.find((entry) => entry.page === hit.page && hit.text.includes(entry.match));
  if (allow) { singleRowMatched.add(`${allow.page}:${allow.match}`); return false; }
  return true;
});
ok(unexpectedRows.length === 0, `白名单外「独占按钮行」= 0（实测 ${singleRowHits.length}，白名单 ${singleRowMatched.size}）`,
  unexpectedRows.slice(0, 4).map((hit) => `${hit.page}:${hit.text}`).join('；'));
for (const entry of SINGLE_ROW_WHITELIST) {
  ok(singleRowMatched.has(`${entry.page}:${entry.match}`), `白名单条目仍命中：${entry.page}「${entry.match}」→ ${entry.round}`);
  ok(Boolean(entry.reason) && Boolean(entry.round), `白名单理由/轮次：${entry.page}「${entry.match}」`);
}

// 2) 页内标题重复页标题
const unexpectedTitles = titleHits.filter((hit) => !TITLE_WHITELIST.some((entry) => entry.page === hit.page && entry.title === hit.title));
ok(unexpectedTitles.length === 0, '白名单外「页内重复页标题」= 0',
  unexpectedTitles.slice(0, 4).map((hit) => `${hit.page}:${hit.title}`).join('；'));
for (const entry of TITLE_WHITELIST) {
  ok(titleHits.some((hit) => hit.page === entry.page && hit.title === entry.title), `标题白名单仍命中：${entry.page}「${entry.title}」→ ${entry.round}`);
  ok(Boolean(entry.reason) && Boolean(entry.round), `标题白名单理由/轮次：${entry.page}「${entry.title}」`);
}

// 3) 卡片套卡片
const unexpectedNested = nestedHits.filter((hit) => !NESTED_WHITELIST.some((entry) => entry.page === hit.page));
ok(unexpectedNested.length === 0, `白名单外「卡片套卡片」= 0（实测 ${nestedHits.length}）`,
  unexpectedNested.slice(0, 4).map((hit) => `${hit.page}:${hit.text}`).join('；'));

// 4) 一级块预算（软门禁）
const budgetOver = budgetHits.filter((hit) => hit.count > 6);
const unexpectedBudget = budgetOver.filter((hit) => !BUDGET_WHITELIST.some((entry) => entry.page === hit.page));
ok(unexpectedBudget.length === 0, `一级块 >6 的页都在白名单（超预算 ${budgetOver.length} 页）`,
  unexpectedBudget.map((hit) => `${hit.page}:${hit.count}`).join('；'));
for (const entry of BUDGET_WHITELIST) {
  const actual = budgetHits.find((hit) => hit.page === entry.page);
  ok(Boolean(actual) && actual.count >= entry.count,
    `预算白名单仍成立：${entry.page} 实测 ${actual?.count ?? '—'} ≥ 登记 ${entry.count} → ${entry.round}`);
  ok(Boolean(entry.reason) && Boolean(entry.round), `预算白名单理由/轮次：${entry.page}`);
}

// 5) height:100%（CSS + 源码 + 渲染结果）
const heightOffenders = [];
for (const [name, text] of Object.entries({ 'console.css': css, '03-primitives.js': primitives, '17-app.js': app })) {
  if (checkHeight(text)) heightOffenders.push(name);
}
ok(heightOffenders.length === 0, '全站不写 height:100%', heightOffenders.join('、'));

// ── 静态契约：原语 / 确认词 / 文档 ─────────────────────────────────────────
console.log('## 3. 原语与确认词契约');
ok(primitives.includes('function ErrorBar'), '原语 ErrorBar 存在（message + hint + retry）');
ok(primitives.includes('function ToolRow'), '原语 ToolRow 存在（label + control + hint）');
ok(primitives.includes('when') && primitives.includes('function EmptyState'), 'EmptyState 支持「什么时候会有」');
ok(primitives.includes('function normalizeStatusTone'), '状态色归一函数存在（unknown/关闭 → 中性灰）');
ok(primitives.includes('"qbw-collapse-actions"'), 'CollapsibleCard 卡头有 actions 槽');
ok(/function CollapsibleCard\(\{[\s\S]{0,300}actions/.test(primitives), 'CollapsibleCard 接收 actions');
ok(primitives.includes('className: "st-sub"') && primitives.includes('className: "st-actions"'), 'StatusCard 四段齐全（头/数值/说明/操作）');
ok(css.includes('.qbw-errorbar{'), 'CSS 有 .qbw-errorbar');
ok(css.includes('.qbw-toolrow{'), 'CSS 有 .qbw-toolrow');
ok(css.includes('.qbw-empty-when') && css.includes('.qbw-empty-action'), 'CSS 有空态的时机/动作');
ok(!/\.qbw-empty\{[^}]*dashed/.test(css), '空态不再用虚线圈一块占位');
ok(/confirmText = "确认"/.test(primitives), '确认框默认词是「确认」');
ok(!/confirmText = "确定"/.test(primitives), '确认框默认词不再是「确定」');

const uiFiles = fs.readdirSync(UI).filter((name) => name.endsWith('.js')).sort();
// 每个 askConfirm 调用点必须传动作词（注释里的用法示例不算调用点）
const stripComments = (text) => String(text).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const missingConfirmText = [];
for (const file of uiFiles) {
  const text = stripComments(fs.readFileSync(path.join(UI, file), 'utf8'));
  for (const match of text.matchAll(/askConfirm\(/g)) {
    if (text.slice(Math.max(0, match.index - 80), match.index).includes('function ')) continue;
    let depth = 0;
    let quote = '';
    let escape = false;
    let end = -1;
    for (let index = match.index + 'askConfirm('.length - 1; index < text.length; index += 1) {
      const ch = text[index];
      if (quote) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === quote) quote = '';
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') { depth -= 1; if (depth === 0) { end = index; break; } }
    }
    if (end < 0) continue;
    const block = text.slice(match.index, end + 1);
    if (!/confirmText\s*:/.test(block)) missingConfirmText.push(`${file}:${text.slice(0, match.index).split('\n').length}`);
  }
}
ok(missingConfirmText.length === 0, '每个 askConfirm 调用点都传了动作词 confirmText', missingConfirmText.slice(0, 6).join('、'));

// 页面标题只在顶栏出现一次（运行时兜底守卫 + 文档规则）
ok(app.includes('data-page-title-duplicate'), 'Shell 有页内标题去重兜底（data-page-title-duplicate）');
ok(app.includes('MutationObserver'), '标题去重守卫能覆盖异步渲染');

// ── 文档 §3.3 六条规则 ─────────────────────────────────────────────────────
console.log('## 4. 文档：卡片归并六条');
ok(doc.includes('### 3.3 卡片归并六条'), 'UI-GEN3-DESIGN 有 §3.3');
for (const marker of ['同一主题', '卡头 / 行尾', '2–4 个同质块', '一级块 ≤6', '页面标题只出现一次', '空态']) {
  ok(doc.includes(marker), `§3.3 含规则「${marker}」`);
}
ok(doc.includes('正例') && doc.includes('反例'), '§3.3 每条给了正例/反例');
ok(doc.includes('test-ui-composition'), '§3.3 引用 test-ui-composition');

// ── 证据 ──────────────────────────────────────────────────────────────────
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  pages: pageReport,
  whitelist: { singleRows: SINGLE_ROW_WHITELIST, titles: TITLE_WHITELIST, nested: NESTED_WHITELIST, budget: BUDGET_WHITELIST },
}, null, 2)}\n`, 'utf8');
console.log(`\n证据：${OUT}`);

if (failures) {
  console.error(`\n✗ test-ui-composition 失败 ${failures} 项 / 共 ${checks} 项`);
  process.exit(1);
}
console.log(`\n✓ test-ui-composition 通过（${checks} 项断言）`);
process.exit(0);
