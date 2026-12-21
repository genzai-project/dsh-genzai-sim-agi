#!/usr/bin/env node
/**
 * P55-R6：QQ 页「本会话技巧」卡（只读）。
 *
 * 钉住：
 *  · 源码契约：标题/空状态/只读提示/查看弹层/刷新；不写 localStorage、不注入 HTML、只走 api()；
 *  · 视图：列表摘要（key/条数/更新时间/最近 3 个词=意思）+ 空状态 + 错误态（桥接/宿主没重启）；
 *  · 查看弹层：只显示选中那一份正文（<pre> 只读），不把正文铺在列表里，不显示别的 key 的正文；
 *  · 1100 不横向溢出：flex-wrap/minWidth:0/overflow-wrap:anywhere；
 *  · 宿主只读代理：GET list/read 转发桥接；POST 405、未知 action 400、错误透传 code/hint。
 * 运行：node scripts/test-p55-qq-notes-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQqNotesHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/qq-notes.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const page = fs.readFileSync(path.join(PLUGIN, 'src-ui', '09-qq.js'), 'utf8');
const apiTable = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'api.js'), 'utf8');
const register = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'register.js'), 'utf8');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 1) 源码契约：卡片与只读边界 ─────────────────────────────────────────────
ok(page.includes('function QqNotesCard'), '09-qq.js 有 QqNotesCard');
ok(page.includes('"本会话技巧"'), '卡片标题「本会话技巧」');
ok(page.includes('按群/私聊分文件'), '卡头说明按群/私聊分文件');
ok(page.includes('api("/qq-notes?action=list")'), '列表走宿主 /qq-notes?action=list');
ok(page.includes('/qq-notes?action=read&targetKey=${encodeURIComponent(key)}'), '正文按 targetKey 单独读且 URL 编码');
ok(page.includes('还没有；遇到新词或口癖，可以告诉 ta 记下来'), '空状态文案');
ok(page.includes('只读：要改可以直接告诉 ta 记下来。'), '弹层底部只读提示');
ok(page.includes('className: "qbw-modal-backdrop"') && page.includes('className: "qbw-modal"'), '查看弹层复用 qbw-modal');
ok(page.includes('h("pre"') && page.includes('whiteSpace: "pre-wrap"'), '正文用 <pre> 只读展示');
ok(page.includes('maxHeight: "60vh"') && page.includes('overflow: "auto"'), '正文区可滚动（≤8KB 不撑爆）');
ok(!page.includes('localStorage'), '不写 localStorage');
ok(!page.includes('dangerouslySetInnerHTML'), '不注入 HTML');
ok(!/fetch\(/.test(page.replace(/api\(/g, '')), '卡片只走 api()，不自己 fetch');
ok(!/action: "write"|action: "append"|action: "remove"/.test(page), '页面 v1 不提供写入动作');
ok(page.includes('flexWrap: "wrap"') && page.includes('minWidth: 0'), '1100：flex-wrap + minWidth:0');
ok(page.includes('overflowWrap: "anywhere"'), '长 key/长词可断行，不横向溢出');
ok(page.includes('recentEntries'), '最近 3 个词用 recentEntries（词=意思）');
ok(page.includes('item.entries'), '状态行显示条数');
ok(!/width:\s*(?:[6-9]\d{2}|1\d{3})px/.test(page.slice(page.indexOf('function QqNotesCard'), page.indexOf('function QQTab'))),
  '卡片没有写死 ≥600px 宽度');
ok(apiTable.includes("exact('qq-notes', h.qqNotes)"), '宿主 API 表登记 /qq-notes');
ok(register.includes('createQqNotesHandler') && register.includes('qqNotes: qqNotesHandler'), '宿主装配 qqNotes handler');
ok(source.includes('本会话技巧'), '构建产物 lib/client.js 含新卡片（已 build）');

// ── 2) 宿主只读代理 ─────────────────────────────────────────────────────────
{
  const calls = [];
  const responses = [];
  const handler = createQqNotesHandler({
    json: (res, status, payload) => responses.push({ status, payload }),
    callBridge: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('action=read')) {
        return { ok: true, status: 200, data: { ok: true, body: '# group:123\n', count: 1 } };
      }
      return { ok: true, status: 200, data: { ok: true, items: [{ key: 'group:123' }], count: 1 } };
    },
  });
  const makeReq = (method) => ({ method });
  const makeRes = {};
  const urlOf = (search) => ({ searchParams: new URLSearchParams(search) });

  await handler(makeReq('GET'), makeRes, urlOf('action=list'));
  ok(responses.at(-1).status === 200 && responses.at(-1).payload.ok === true, '代理 GET list 透传 200');
  ok(calls.at(-1).url === '/api/socialV2/qq-note?key=console&action=list', '代理用 console key + action=list');

  await handler(makeReq('GET'), makeRes, urlOf('action=read&targetKey=group%3A123'));
  ok(calls.at(-1).url.includes('action=read') && calls.at(-1).url.includes('targetKey=group%3A123'), '代理透传 targetKey');
  ok(responses.at(-1).payload.body.startsWith('# group:123'), '代理透传正文');

  await handler(makeReq('POST'), makeRes, urlOf('action=write'));
  ok(responses.at(-1).status === 405 && responses.at(-1).payload.code === 'QQ_NOTES_METHOD', '代理 POST 405 只读');
  ok(calls.length === 2, 'POST 不转发到桥接');

  await handler(makeReq('GET'), makeRes, urlOf('action=write'));
  ok(responses.at(-1).status === 400 && responses.at(-1).payload.code === 'QQ_NOTES_ACTION', '代理未知 action 400');

  const failHandler = createQqNotesHandler({
    json: (res, status, payload) => responses.push({ status, payload }),
    callBridge: async () => ({ ok: false, status: 502, data: { ok: false, code: 'QQ_NOTES_BRIDGE', error: '桥接没起', hint: '重启宿主' } }),
  });
  await failHandler(makeReq('GET'), makeRes, urlOf('action=list'));
  ok(responses.at(-1).status === 502 && responses.at(-1).payload.code === 'QQ_NOTES_BRIDGE', '桥接失败透传 code');
  ok(responses.at(-1).payload.hint === '重启宿主', '桥接失败透传 hint');

  // P59-R22-fix4：桥接进程没在跑（callBridge status=0、无 data）时，不能走 502 被脱敏成
  // 「服务器内部错误」；要给可读的离线提示，并且显式 expose 让 5xx 不被 http-guard 盖掉。
  const offlineHandler = createQqNotesHandler({
    json: (res, status, payload) => responses.push({ status, payload }),
    callBridge: async () => ({ ok: false, status: 0, error: 'fetch failed' }),
  });
  await offlineHandler(makeReq('GET'), makeRes, urlOf('action=list'));
  const offline = responses.at(-1);
  ok(offline.status === 503, '桥接没跑回 503');
  ok(offline.payload.code === 'QQ_BRIDGE_OFFLINE', '桥接没跑回 QQ_BRIDGE_OFFLINE');
  ok(offline.payload.expose === true, '桥接没跑显式 expose（避免被脱敏成服务器内部错误）');
  ok(String(offline.payload.error).includes('桥接没在跑'), '桥接没跑错误文案可读');
  ok(String(offline.payload.hint).includes('启动'), '桥接没跑 hint 指向「启动」');
  ok(!String(offline.payload.hint).includes('重启宿主'), '桥接没跑不再误导「重启宿主」');
}

// ── 3) 极小 React 运行时（与 test-p54-music-ui 同思路）──────────────────────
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
const LIST_FIXTURE = {
  ok: true,
  action: 'list',
  principal: 'console',
  count: 2,
  updatedAt: '2026-12-06T14:20:00+08:00',
  items: [
    {
      key: 'group:123', file: 'group-123.md', entries: 2, terms: 2, chars: 100,
      updatedAt: '2026-12-06T14:20:00+08:00', recent: ['yyds', '草'],
      recentEntries: [
        { term: '草', meaning: '感叹', status: 'pending' },
        { term: 'yyds', meaning: '永远的神', status: 'confirmed' },
      ],
    },
    {
      key: 'private:456', file: 'private-456.md', entries: 1, terms: 1, chars: 50,
      updatedAt: '2026-12-05T09:00:00+08:00', recent: ['宝宝'],
      recentEntries: [{ term: '宝宝', meaning: '称呼', status: 'pending' }],
    },
  ],
};
const READ_FIXTURE = {
  ok: true,
  action: 'read',
  key: 'group:123',
  file: 'group-123.md',
  count: 2,
  chars: 100,
  updatedAt: '2026-12-06T14:20:00+08:00',
  body: '# group:123\nupdatedAt: 2026-12-06T14:20:00+08:00\n\n## 词义\n- yyds｜永远的神｜已确认｜2026-12-01\n\n## 口癖\n- 草｜感叹｜待确认｜2026-12-06\n',
  entries: [],
};
let mode = 'ok';
let lastReadUrl = '';
const fetchStub = async (url) => {
  const text = String(url);
  if (text.includes('/qq-notes')) {
    if (mode === 'fail') {
      return { ok: false, status: 502, json: async () => ({ ok: false, code: 'QQ_NOTES_BRIDGE', error: '读不到技巧文件（桥接可能没启动）', hint: '重启宿主后刷新' }) };
    }
    if (mode === 'not-ready') {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: '未知接口' }) };
    }
    if (text.includes('action=read')) { lastReadUrl = text; return { ok: true, status: 200, json: async () => READ_FIXTURE }; }
    if (mode === 'empty') return { ok: true, status: 200, json: async () => ({ ok: true, action: 'list', count: 0, items: [], updatedAt: '' }) };
    return { ok: true, status: 200, json: async () => LIST_FIXTURE };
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
  hidden: false,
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
  { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval,
);
const factory = windowStub.__factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未预期的 require(${name})`);
});
const Card = factory?.__test?.QqNotesCard;
ok(typeof Card === 'function', '构建产物导出 __test.QqNotesCard');

// ── 5) 有数据的列表 ─────────────────────────────────────────────────────────
{
  hookStore.clear(); errors.length = 0; mode = 'ok';
  const tree = await renderTree(React.createElement(Card, { toast: () => {} }));
  const html = toHtml(tree);
  ok(!errors.length, '列表渲染无 effect 异常', errors.slice(0, 2).join('；'));
  ok(html.includes('本会话技巧') && html.includes('按群/私聊分文件'), '渲染标题/徽标');
  ok(html.includes('共 2 个会话 · 3 条'), '状态行：会话数 + 总条数');
  ok(html.includes('12-06 14:20'), '状态行：更新于 MM-DD HH:mm');
  ok(html.includes('group:123') && html.includes('2 条'), '列表项：key + 条数');
  ok(html.includes('yyds=永远的神') && html.includes('草=待确认'), '最近词：已确认给意思、待确认给标签');
  ok(html.includes('private:456') && html.includes('宝宝=待确认'), '第二份私聊也列出摘要');
  ok((html.match(/查看/g) || []).length >= 2, '每份都有「查看」按钮');
  ok(html.includes('刷新'), '有刷新按钮');
  ok(!html.includes('## 词义'), '列表不铺正文（正文只在弹层）');
  ok(!html.includes('localStorage') && !html.includes('dangerouslySetInnerHTML'), '渲染不含禁用 API');

  // 点第一份「查看」：只读弹层显示这一份正文。
  const buttons = [];
  walk(tree, (node) => { if (node && node.tag === 'button' && textOf(node).trim() === '查看') buttons.push(node); });
  ok(buttons.length >= 2, '找到「查看」按钮节点');
  await buttons[0].props.onClick();
  const tree2 = await renderTree(React.createElement(Card, { toast: () => {} }));
  const html2 = toHtml(tree2);
  ok(html2.includes('本会话技巧 · group:123'), '弹层标题带选中的 key');
  ok(html2.includes('yyds｜永远的神｜已确认'), '弹层显示这一份正文');
ok(html2.includes('只读：要改可以直接告诉 ta 记下来。'), '弹层底部只读提示');
  ok(html2.includes('关闭'), '弹层有关闭按钮');
  ok((html2.match(/<pre/g) || []).length === 1, '弹层只有一个正文区');
  ok(lastReadUrl.includes('action=read') && lastReadUrl.includes('targetKey=group%3A123'), '查看只读选中的那一份 key');
  ok(!/<input|<textarea/.test(html2), '弹层没有输入框（v1 只读）');
}

// ── 6) 空状态 / 错误态 ──────────────────────────────────────────────────────
{
  hookStore.clear(); errors.length = 0; mode = 'empty';
  const tree = await renderTree(React.createElement(Card, { toast: () => {} }));
  const html = toHtml(tree);
ok(html.includes('还没有；遇到新词或口癖，可以告诉 ta 记下来'), '空状态文案');
  let viewButtons = 0;
  walk(tree, (node) => { if (node && node.tag === 'button' && textOf(node).trim() === '查看') viewButtons += 1; });
  ok(viewButtons === 0, '空状态没有查看按钮');
  ok(!html.includes('<pre'), '空状态没有正文区');
}
{
  hookStore.clear(); errors.length = 0; mode = 'fail';
  const toasts = [];
  // P77-S9：toast 改走消息台 notify options（第二参 level/detail/hint）；旧字符串兜底仍兼容。
  const tree = await renderTree(React.createElement(Card, { toast: (text, options) => toasts.push({ text: String(text), options: options || {} }) }));
  const html = toHtml(tree);
  ok(html.includes('读不到本会话技巧') && html.includes('重启'), '错误态给错误 + 重启提示');
  ok(html.includes('qbw-err'), '错误态渲染 qbw-err');
  ok(toasts.some((t) => t.options.level === 'warn' && String(t.options.detail || '').includes('读不到技巧文件')), '502 错误弹 toast（notify options：warn + detail）');
  ok(html.includes('刷新'), '错误态仍可刷新');
  mode = 'ok';
}
{
  // 宿主还是旧版：接口 404 → 中性提示，不红不弹 toast。
  hookStore.clear(); errors.length = 0; mode = 'not-ready';
  const toasts = [];
  const tree = await renderTree(React.createElement(Card, { toast: (text) => toasts.push(text) }));
  const html = toHtml(tree);
  ok(html.includes('接口还没就绪') && html.includes('宿主重启后'), '404 给中性「接口还没就绪」');
  ok(!html.includes('qbw-err'), '404 不渲染红框');
  ok(toasts.length === 0, '404 不弹错误 toast');
  mode = 'ok';
}

if (failures) {
  console.error(`\n❌ test-p55-qq-notes-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p55-qq-notes-ui 通过');
