#!/usr/bin/env node
/**
 * P59-R11：QQ 页「通道」卡（与桥接启停分开）。
 *
 * 钉住：
 *  · 源码契约：每行 24px 头像 + 角色名 + 打码 QQ + 在线灯 + http/ws 端口 + 主通道 + 最近错误；
 *    行内「去角色卡绑号」；**不显示 token**；10 秒可见性刷新；空状态引导去角色卡；
 *  · 渲染：两条通道（A 主通道在线、B 离线带错误）+ 头像回退首字 + 空状态 + 404 未就绪 + 502 错误；
 *  · 样式：1440 双列、1100 单列、不写 height:100%；
 *  · 构建产物 lib/client.js 含新卡并导出 __test.QqChannelsCard。
 * 运行：node scripts/test-p59-qq-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const page = fs.readFileSync(path.join(PLUGIN, 'src-ui', '09-qq.js'), 'utf8');
const css = fs.readFileSync(path.join(PLUGIN, 'src-ui', 'console.css'), 'utf8');
const source = fs.readFileSync(CLIENT, 'utf8');
const card = page.slice(page.indexOf('function QqChannelsCard'), page.indexOf('function QQTab'));

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 1) 源码契约 ─────────────────────────────────────────────────────────────
ok(card.length > 0, '09-qq.js 有 QqChannelsCard');
ok(page.includes('h(QqChannelsCard, { goTab, toast, enabled: qqOn })'), 'QQTab 渲染通道卡（P77-S9 起带真实启用态，关态中性不轮询）');
ok(card.includes('"通道"'), '卡片标题「通道」');
ok(card.includes('与「桥接启停」分开'), '说明与桥接启停分开（桥接=进程，通道=账号）');
ok(card.includes('api("/qq-channels?refresh=1")'), '通道数据走 /qq-channels?refresh=1');
ok(card.includes('api("/character-profile?all=1")'), '头像/对外昵称走 /character-profile?all=1');
ok(card.includes('avatarUrl'), '头像复用角色资料接口给的 avatarUrl');
ok(card.includes('qbw-channel-avatar'), '24px 头像样式类');
ok(card.includes('row.uinMasked'), '显示打码 QQ 号');
ok(card.includes('row.online === true'), '在线灯按 online');
ok(card.includes('HTTP ${row.httpPort') && card.includes('WS ${row.wsPort'), '显示 http/ws 端口');
ok(card.includes('"主通道"'), '主通道徽标');
ok(card.includes('最近错误'), '显示最近错误');
ok(card.includes('去角色卡绑号'), '行内「去角色卡绑号」');
ok(card.includes('goTab("characters")'), '跳角色卡页');
ok(card.includes('还没有通道'), '空状态标题');
ok(card.includes('到角色卡填 QQ 号'), '空状态按钮文案');
ok(!/row\.token|wsToken|httpToken|accessToken/.test(card), '不读 token 字段（不显示令牌）');
ok(card.includes('10 * 1000') || card.includes('10_000') || card.includes('10000'), '10 秒刷新');
ok(card.includes('visibilityState === "hidden"'), '页面不可见时不刷新');
ok(card.includes('data-p59-channels'), '卡片根节点带 data-p59-channels');
ok(card.includes('data-channel-character'), '每行带 data-channel-character（测试/定位用）');
ok(!/dangerouslySetInnerHTML/.test(card), '不注入 HTML');
ok(!/fetch\(/.test(card.replace(/api\(/g, '')), '只走 api()，不自己 fetch');
ok(card.includes('qbw-err'), '错误态用 qbw-err');
ok(card.includes('接口还没就绪'), '404 给中性未就绪提示');

// ── 2) 样式：1440 双列 / 1100 单列 / 不撑高 ──────────────────────────────────
ok(css.includes('.qbw-v3 .qbw-channels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))'), '通道行 1440 双列');
ok(/@media\(max-width:1100px\)\{[^}]*\.qbw-v3 \.qbw-channels\{grid-template-columns:minmax\(0,1fr\)\}/.test(css), '1100 单列');
ok(css.includes('.qbw-v3 .qbw-channel-row{'), '行样式存在');
ok(css.includes('.qbw-v3 .qbw-channel-dot.is-on'), '在线灯样式');
ok(!/\.qbw-v3 \.qbw-channel-row\{[^}]*height:100%/.test(css), '通道行不写 height:100%');
ok(css.includes('.qbw-v3 .qbw-channel-error') && css.includes('overflow-wrap:anywhere'), '最近错误可断行，不横向溢出');

// ── 3) 极小 React 运行时（与 test-p55-qq-notes-ui 同思路）────────────────────
const Fragment = Symbol('Fragment');
const hookStore = new Map();
const effectQueue = [];
let currentCtx = null;
let dirty = false;
const errors = [];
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
    const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => {
      const value = typeof next === 'function' ? next(ctx.hooks[i]) : next;
      if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true; }
    }];
  },
  useRef(init) {
    const ctx = currentCtx;
    const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init };
    return ctx.hooks[i];
  },
  useMemo(fn) {
    const ctx = currentCtx;
    const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = { value: fn() };
    return ctx.hooks[i].value;
  },
  useCallback(fn) {
    const ctx = currentCtx;
    const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = fn;
    return ctx.hooks[i];
  },
  useEffect(fn) { currentCtx.effects.push(fn); },
  useLayoutEffect(fn) { currentCtx.effects.push(fn); },
};
React.Component.prototype.isReactComponent = true;

const escapeHtml = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function expand(node, key) {
  if (node == null || node === false || node === true) return null;
  if (typeof node === 'string' || typeof node === 'number') return { text: String(node) };
  if (Array.isArray(node)) return node.map((item, index) => expand(item, `${key}.${index}`));
  if (!node || typeof node !== 'object') return null;
  const { type, props, children } = node;
  if (typeof type === 'function' && type.prototype?.isReactComponent) {
    const instance = new type({ ...props, children });
    return expand(instance.render(), `${key}/class`);
  }
  if (typeof type === 'function') {
    const hooks = hookStore.get(key) ?? [];
    hookStore.set(key, hooks);
    const prev = currentCtx;
    currentCtx = { key, hooks, i: 0, effects: [] };
    let out;
    try { out = type({ ...props, children }); } finally {
      const effects = currentCtx.effects;
      currentCtx = prev;
      effectQueue.push(...effects);
    }
    return expand(out, `${key}/c`);
  }
  if (type === Fragment) return children.map((item, index) => expand(item, `${key}.${index}`));
  return {
    tag: String(type),
    props: props ?? {},
    children: children.map((item, index) => expand(item, `${key}.${index}`)).filter(Boolean),
  };
}
function toHtml(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(toHtml).join('');
  if (node.text !== undefined) return escapeHtml(node.text);
  const attrs = Object.entries(node.props ?? {})
    .filter(([name, value]) => name !== 'children' && (typeof value === 'string' || typeof value === 'number' || value === true))
    .map(([name, value]) => ` ${name === 'className' ? 'class' : name}="${escapeHtml(value === true ? 'true' : value)}"`)
    .join('');
  const inner = node.children.map(toHtml).join('');
  return ['input', 'br', 'hr', 'img', 'meta', 'link'].includes(node.tag) ? `<${node.tag}${attrs}/>` : `<${node.tag}${attrs}>${inner}</${node.tag}>`;
}
function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node.text !== undefined) return node.text;
  return (node.children ?? []).map(textOf).join('');
}
function walk(node, fn) {
  if (!node) return;
  if (Array.isArray(node)) { node.forEach((item) => walk(item, fn)); return; }
  fn(node);
  if (node.children) walk(node.children, fn);
}
async function renderTree(vnode) {
  let tree = null;
  for (let pass = 0; pass < 6; pass += 1) {
    effectQueue.length = 0;
    dirty = false;
    tree = expand(vnode, 'root');
    for (const effect of effectQueue) {
      try { effect(); } catch (error) { errors.push(`effect 失败：${error.message}`); }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!dirty) break;
  }
  return tree;
}

// ── 4) 浏览器环境替身 + 夹具 ────────────────────────────────────────────────
const CHANNELS_FIXTURE = {
  ok: true,
  version: 1,
  updatedAt: '2026-12-09T01:00:00+08:00',
  channels: [
    {
      characterId: 'char-a', characterName: 'A角色', uinMasked: '2714****12', online: true,
      httpPort: 3000, wsPort: 3001, lastError: '', primary: true, source: 'profile',
    },
    {
      characterId: 'char-b', characterName: 'B角色', uinMasked: '3999****99', online: false,
      httpPort: 3002, wsPort: 3003, lastError: 'OneBot HTTP 500：账号会话已离线', primary: false, source: 'profile',
    },
  ],
  issues: [],
};
const PROFILES_FIXTURE = {
  ok: true,
  characters: [
    { id: 'char-a', name: 'A角色', displayName: '小A', hasAvatar: true, avatarUrl: '/api/genzai/character-avatar?id=char-a' },
    { id: 'char-b', name: 'B角色', displayName: '', hasAvatar: false, avatarUrl: '' },
  ],
};
let mode = 'ok';
let refreshCalls = 0;
const fetchStub = async (url) => {
  const text = String(url);
  if (text.includes('/qq-channels')) {
    if (mode === 'fail') {
      return { ok: false, status: 502, json: async () => ({ ok: false, code: 'QQ_CHANNELS_READ', error: 'QQ 通道状态没读出来', hint: '刷新页面后重试' }) };
    }
    if (mode === 'not-ready') {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: '未知接口' }) };
    }
    if (mode === 'empty') {
      return { ok: true, status: 200, json: async () => ({ ok: true, channels: [], issues: [] }) };
    }
    if (text.includes('refresh=1')) refreshCalls += 1;
    return { ok: true, status: 200, json: async () => CHANNELS_FIXTURE };
  }
  if (text.includes('/character-profile')) {
    return { ok: true, status: 200, json: async () => PROFILES_FIXTURE };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};
const documentStub = {
  getElementById: () => null,
  createElement: () => ({ set textContent(value) { this._text = value; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
  visibilityState: 'visible',
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, addEventListener: () => {}, removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3923/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  confirm: () => true,
};
const run = new Function(
  'window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  source,
);
run(
  windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' },
  windowStub.localStorage, fetchStub, { timeout: () => ({}) },
  { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
  // 组件里有 10 秒刷新定时器：测试里挂成不会保活进程的桩（首次加载仍然走 refresh=1）。
  () => ({ unref() {} }), () => {},
);
const factory = windowStub.__factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未预期的 require(${name})`);
});
const Card = factory?.__test?.QqChannelsCard;
ok(typeof Card === 'function', '构建产物导出 __test.QqChannelsCard');

// ── 5) 两条通道的渲染 ───────────────────────────────────────────────────────
{
  hookStore.clear(); errors.length = 0; mode = 'ok';
  const tree = await renderTree(React.createElement(Card, { goTab: () => {}, toast: () => {} }));
  const html = toHtml(tree);
  ok(!errors.length, '渲染无 effect 异常', errors.slice(0, 2).join('；'));
  ok(html.includes('通道') && html.includes('2 个账号'), '卡头：标题 + 账号数');
  ok(html.includes('小A'), 'A 行用对外昵称');
  ok(html.includes('B角色'), 'B 行用角色名（没有对外昵称）');
  ok(html.includes('2714****12') && html.includes('3999****99'), '两行都显示打码 QQ');
  ok(!html.includes('2714529612') && !html.includes('3999999999'), '不显示明文 QQ 号');
  ok(html.includes('在线') && html.includes('离线'), '在线/离线都显示');
  ok(html.includes('HTTP 3000 / WS 3001') && html.includes('HTTP 3002 / WS 3003'), '两行端口各自正确');
  ok(html.includes('主通道'), '主通道徽标');
  ok((html.match(/主通道/g) || []).length === 1, '只有一个主通道徽标');
  ok(html.includes('最近错误') && html.includes('账号会话已离线'), 'B 行显示最近错误');
  ok((html.match(/去角色卡绑号/g) || []).length === 2, '每行都有「去角色卡绑号」');
  ok(html.includes('/api/genzai/character-avatar?id=char-a'), '有头像时用头像图');
  ok((html.match(/<img/g) || []).length === 1, '只有 A 有头像图（B 回退首字）');
  ok(html.includes('>B<') || html.includes('>B<'), 'B 头像回退角色名首字');
  ok(!/token/i.test(html.replace(/令牌/g, '')), '渲染结果不含 token');
  ok(refreshCalls >= 1, '首次加载用 refresh=1 探测');
  ok(html.includes('data-p59-channels="1"'), '根节点标记');
  ok(!html.includes('localStorage') && !html.includes('dangerouslySetInnerHTML'), '渲染不含禁用 API');
}

// ── 6) 空状态 ───────────────────────────────────────────────────────────────
{
  hookStore.clear(); errors.length = 0; mode = 'empty';
  let jumped = '';
  const tree = await renderTree(React.createElement(Card, { goTab: (t) => { jumped = t; }, toast: () => {} }));
  const html = toHtml(tree);
  ok(html.includes('还没有通道'), '空状态标题');
  ok(html.includes('到角色卡填 QQ 号'), '空状态引导');
  ok(html.includes('未绑定'), '卡头显示未绑定');
  const buttons = [];
  walk(tree, (node) => { if (node && String(node.tag) === 'button') buttons.push(node); });
  const target = buttons.find((node) => textOf(node).includes('到角色卡填 QQ 号'));
  ok(Boolean(target), '有「到角色卡填 QQ 号」按钮');
  if (target) { target.props.onClick(); ok(jumped === 'characters', '点击跳到角色卡页'); }
  mode = 'ok';
}

// ── 7) 未就绪 / 错误态 ──────────────────────────────────────────────────────
{
  hookStore.clear(); errors.length = 0; mode = 'not-ready';
  const tree = await renderTree(React.createElement(Card, { goTab: () => {}, toast: () => {} }));
  const html = toHtml(tree);
  ok(html.includes('接口还没就绪') && html.includes('宿主重启后'), '404 中性未就绪提示');
  ok(!html.includes('qbw-err'), '404 不渲染红框');
  mode = 'ok';
}
{
  hookStore.clear(); errors.length = 0; mode = 'fail';
  const tree = await renderTree(React.createElement(Card, { goTab: () => {}, toast: () => {} }));
  const html = toHtml(tree);
  ok(html.includes('读不到通道') && html.includes('QQ 通道状态没读出来'), '502 错误态文案');
  ok(html.includes('qbw-err'), '502 渲染红框');
  mode = 'ok';
}

// ── 8) 构建产物 ─────────────────────────────────────────────────────────────
ok(source.includes('function QqChannelsCard'), 'lib/client.js 已包含通道卡（已 build）');
ok(source.includes('QqChannelsCard:') || source.includes('QqChannelsCard,'), 'lib/client.js __test 导出通道卡');
ok(source.includes('qbw-channels-card'), '构建产物含样式钩子');

if (failures) {
  console.error(`\n❌ test-p59-qq-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p59-qq-ui 通过');
