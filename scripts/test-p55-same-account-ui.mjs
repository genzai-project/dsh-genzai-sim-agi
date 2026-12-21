#!/usr/bin/env node
/**
 * P55-R7 独立页「系统 → 同类保护」——P77-S5 重做后的回归门禁。
 *
 * 钉住：
 *  · 源码契约：导航/PAGES/深链 same-account 兼容、显示名统一「同类保护」；
 *    平台登记表（QQ/微信/B站）、默认展开固定高度卡（卡头固定/卡身独立滚动）、参数来自 05-schema、
 *    只走只读状态接口 + 既有 set（不新建写路径、页内无第二个保存按钮）；
 *  · QQ/B站 字段组完整改名保留、原页面指针与排除过滤同步；微信字段组完整；
 *  · mock 渲染：三平台 tab、默认 QQ 卡片、切换微信/B站、触发表按平台过滤、空态、错误态、保存状态。
 * 完整布局/键盘/对比度/nod 头 Edge 矩阵见 scripts/test-p77-s5-same-protection-ui.mjs。
 * 运行：node scripts/test-p55-same-account-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const UI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui');
const CLIENT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const page = fs.readFileSync(path.join(UI, '16k-same-account.js'), 'utf8');
const app = fs.readFileSync(path.join(UI, '17-app.js'), 'utf8');
const schema = fs.readFileSync(path.join(UI, '05-schema.js'), 'utf8');
const qqPage = fs.readFileSync(path.join(UI, '09-qq.js'), 'utf8');
const biliPage = fs.readFileSync(path.join(UI, '10-bili.js'), 'utf8');
const css = fs.readFileSync(path.join(UI, 'console.css'), 'utf8');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 1) 页面接线与显示名 ─────────────────────────────────────────────────────
ok(fs.existsSync(path.join(UI, '16k-same-account.js')), '新文件 16k-same-account.js 存在');
ok(/group: "系统"[\s\S]{0,260}same-account/.test(app), '导航「系统」组保留 same-account（旧深链兼容）');
ok(app.includes('["same-account", "同类保护", "⚑"]'), '导航显示名统一为「同类保护」');
ok(app.includes('"same-account": { title: "同类保护"'), 'PAGES 登记 same-account 标题为「同类保护」');
ok(app.includes('if (tab === "same-account") return h(SameAccountTab'), 'renderTab 仍接 SameAccountTab');
ok(app.includes('SameAccountTab,') && app.includes('exports.__pages'), '__pages 导出 SameAccountTab');
ok(source.includes('function SameAccountTab'), '构建产物包含 SameAccountTab（已 build）');
ok(!page.includes('同类账号保护') && !app.includes('同类账号保护'), '页面/外壳源码不再出现旧显示名「同类账号保护」');
ok(app.includes('defaults, dirty: Boolean(dirty)'), '外壳把 defaults/dirty 传入 SameAccountTab');
ok(page.includes('"data-platform-status"') && page.includes('"data-same-status"'), 'tab 与卡头状态徽标有 data 属性');
ok(page.includes('h(ErrorBar, {') && page.includes('onRetry:'), '卡内读取失败 ErrorBar 带重试');
ok(schema.includes('F("wechat.fishGuard.enabled"') && schema.includes('group: "同类保护（微信）"'), '微信开关字段与字段组在 schema 真源');

// ── 2) 平台登记表 + 只读接口 ────────────────────────────────────────────────
ok(page.includes('const SAME_ACCOUNT_PLATFORM_DEFS = [') && page.includes('...platforms.map((p) => h("button"'), '顶部平台选择来自登记表 map（不硬写三块模板）');
ok(page.includes('role: "tablist"') && page.includes('role: "tab"') && page.includes('role: "tabpanel"') && page.includes('"aria-selected"'), '平台选择有 tablist/tab/tabpanel + aria-selected 语义');
ok(page.includes('api("/fish-guard/qq")') && page.includes('api("/bili/fish-guard")') && page.includes('api("/wechat/overview")'), '状态来自既有三个只读接口');
ok(page.includes('sameProtection') && page.includes('rawRecords') && page.includes('todayCount'), '微信读取 overview.sameProtection（enabled/activeGroups/todayCount/records）');
ok(!page.includes('method: "POST"') && !/fetch\(/.test(page.replace(/api\(/g, '')) && !page.includes('localStorage') && !page.includes('dangerouslySetInnerHTML'), '不新建写路径/不自己 fetch/不写 localStorage/不注入 HTML');
ok(!page.includes('onSave?.(') && !page.includes('onSave('), '页内不再有重复保存入口（统一用底部消息台）');
ok(page.includes('data-same-save-state') && page.includes('下方消息台') && page.includes('下次保存并生效会重启桥接'), '保存状态指示保留：有无草稿 + 桥接运行态语义');
ok(page.includes('level: "ok"') && page.includes('level: "warn"') && page.includes('detail:') && page.includes('hint:') && page.includes('h(ErrorBar,'), '通知走 notify 的 level/detail/hint；卡内失败用 ErrorBar');

// ── 3) 参数复用 schema ──────────────────────────────────────────────────────
ok(page.includes('QQ_FIELDS.filter') && page.includes('BILI_FIELDS.filter') && page.includes('WECHAT_FIELDS.filter'), '参数复用 05-schema 的字段定义');
ok(page.includes('openAll: true') && page.includes('qbw-same-params') && page.includes('qbw-same-card-body'), '参数默认展开、卡片有独立滚动卡身');
ok(!page.includes('height: "100%"') && !page.includes('enabled: false') && !page.includes('enabled: true'), '页面不写 height:100%，也不手抄 fishGuard 默认值');
ok(schema.includes('group: "同类保护（QQ）"') && schema.includes('group: "同类保护（B站）"') && schema.includes('group: "同类保护（微信）"'), 'schema：QQ/B站组改名保留 + 新增微信组');
const wxGroup = (schema.match(/group: "同类保护（微信）",[\s\S]*?\n      \]},/) || [''])[0];
for (const key of ['enabled', 'windowMs', 'cooldownMs', 'maxSameSenders', 'maxSameMessages', 'maxSameRatio', 'minSample', 'singleSameMaxConsecutive', 'maxConsecutiveSame', 'namePrefixes', 'nameContains', 'nameSuffixes', 'groupNameContains', 'groupNestMaxSameSenders', 'sameIds', 'exemptIds', 'exemptNames', 'bypassDirectAddress', 'blockWakes']) {
  ok(wxGroup.includes(`F("wechat.fishGuard.${key}"`), `微信字段 wechat.fishGuard.${key}`);
}
ok((schema.match(/group: "同类保护（B站）[^"]*"/g) || []).length === 4, 'B站 4 个同类保护字段组完整（主组/判定与采样/聚拢回复/给鱼点赞）');

// ── 4) 原页面指针与过滤 ────────────────────────────────────────────────────
for (const [name, text] of [['09-qq.js', qqPage], ['10-bili.js', biliPage]]) {
  ok(text.includes('已移到「系统 → 同类保护」'), `${name} 留指针卡文案（新显示名）`);
  ok(text.includes('goTab("same-account")'), `${name} 指针按钮跳新页（深链不变）`);
  ok(text.includes('!String(g.group || "").includes("同类账号")') && text.includes('!String(g.group || "").includes("同类保护")'), `${name} 排除同类识别 + 同类保护字段组（不重复渲染）`);
  ok(!text.includes('h(QqFishGuardStatusCard, { busy, embedded: true })') && !text.includes('h(FishGuardStatusCard, { busy, toast, compact: true })'), `${name} 不再原地渲染同类保护块`);
}

// ── 5) CSS / 尺寸 ──────────────────────────────────────────────────────────
ok(css.includes('.qbw-v3 .qbw-same-platforms{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))'), '平台选择三列');
ok(css.includes('--qbw-same-card-h:clamp(18rem,calc(100vh - 32rem),34rem)') && css.includes('.qbw-v3 .qbw-same-card{display:flex;flex-direction:column;height:var(--qbw-same-card-h)'), '固定高度卡片变量');
ok(css.includes('.qbw-v3 .qbw-same-card-head{flex:0 0 auto;') && css.includes('.qbw-v3 .qbw-same-card-body{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-gutter:stable'), '卡头固定 + 卡身独立滚动');
ok(css.includes('@media(max-width:53.75em){\n  .qbw-v3 .qbw-same-platforms{grid-template-columns:minmax(0,1fr)}'), '≤860px（含 760）平台选择单列');
ok(css.includes('.qbw-same-table-wrap{overflow-x:auto') && css.includes('scrollbar-gutter:stable'), '表格可滚动 + 稳定滚动条槽位');
ok(css.includes('.qbw-v3 .qbw-topbar > div:first-child{min-height:57px}'), '顶栏 min-height:57px 仍在');
const sameBlock = css.slice(css.indexOf('/* P77-S5：系统 → 同类保护'), css.indexOf('/* P57-R15：系统 → 手机端'));
const rulesOnly = sameBlock.replace(/\/\*[\s\S]*?\*\//g, '');
ok(!/height:\s*100%/.test(rulesOnly), '同类保护 CSS 没有 height:100%');
ok(!/#[0-9a-fA-F]{3,8}\b/.test(rulesOnly) && !/rgba?\(/.test(rulesOnly) && !/\d+px\b/.test(rulesOnly), '同类保护 CSS 只走 --qbw-* / rem，不写死颜色/px');

// ── 6) 极小 React 运行时（与旧 P55 门禁同思路）─────────────────────────────────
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
    setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; }
  },
  createElement(type, props, ...children) { return { type, props: props ?? {}, children: children.flat(Infinity) }; },
  useState(init) {
    const ctx = currentCtx; const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => {
      const value = typeof next === 'function' ? next(ctx.hooks[i]) : next;
      if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true; }
    }];
  },
  useRef(init) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; },
  useMemo(fn) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { value: fn() }; return ctx.hooks[i].value; },
  useCallback(fn) { const ctx = currentCtx; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; },
  useEffect(fn) { currentCtx.effects.push(fn); },
  useLayoutEffect(fn) { currentCtx.effects.push(fn); },
};
React.Component.prototype.isReactComponent = true;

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
  return { tag: String(type), props: props ?? {}, children: children.map((item, index) => expand(item, `${key}.${index}`)).filter(Boolean) };
}
function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.text !== undefined) return node.text;
  if (node.tag === 'input' || node.tag === 'select' || node.tag === 'textarea') return '';
  return (node.children ?? []).map(textOf).join(' ');
}
function walk(node, fn) { if (!node) return; if (Array.isArray(node)) { node.forEach((item) => walk(item, fn)); return; } fn(node); if (node.children) walk(node.children, fn); }
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
async function renderTree(vnode) {
  let tree = null;
  for (let pass = 0; pass < 20; pass += 1) {
    effectQueue.length = 0;
    dirty = false;
    tree = expand(vnode, 'root');
    for (const effect of effectQueue) { try { effect(); } catch (error) { errors.push(`effect 失败：${error.message}`); } }
    await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); await Promise.resolve(); await Promise.resolve();
    if (!dirty) break;
  }
  return tree;
}

// ── 7) 浏览器替身 + 夹具 ──────────────────────────────────────────────────
const FUTURE_MS = Date.now() + 8 * 60000;
const QQ_OK = {
  ok: true, active: 1, today: 3, config: { enabled: true },
  items: [
    { key: 'group:1', groupId: '1', groupName: '摸鱼群', at: '2026-12-06T10:00:00+08:00', reason: 'fish-count', fishCount: 5, active: true, until: new Date(FUTURE_MS).toISOString() },
    { key: 'group:2', groupId: '2', groupName: '二群', at: '2026-12-05T09:00:00+08:00', reason: 'fish-streak', fishCount: 3, active: false },
  ],
};
const BILI_OK = {
  ok: true,
  fishGuard: {
    today: '2026-12-06', dailyLikes: 2, dailyGathers: 1, checkCount: 12,
    records: [
      { at: '2026-12-06T11:00:00+08:00', bvid: 'BV1xx411c7mD', source: 'comment', flooded: true, gather: { rpid: 1 }, fishTopLevel: 4 },
      { at: '2026-12-05T11:00:00+08:00', bvid: 'BV1yy411c7mE', source: 'like', flooded: true, fishTopLevel: 2 },
    ],
    likeBlockedUntil: '',
  },
};
const WX_OK = {
  ok: true, enabled: true,
  sameProtection: {
    enabled: true, activeGroups: [{ group: 'g-1a2b3c4d', until: FUTURE_MS }], todayCount: 2,
    records: [
      { at: '2026-12-06T12:00:00+08:00', groupId: 'g-1a2b3c4d', groupName: '摸鱼测试群', reason: 'same-count', reasonText: '不同同类账号太多', sameSenders: 3, sameMessages: 6, totalMessages: 9, sameRatio: 0.6667, consecutiveSame: 2, until: FUTURE_MS, active: true },
      { at: '2026-12-05T12:00:00+08:00', groupId: 'g-5e6f7a8b', groupName: '第二测试群', reason: 'same-ratio', reasonText: '同类消息占比过高', sameSenders: 2, sameMessages: 3, totalMessages: 4, sameRatio: 0.75, consecutiveSame: 1, until: 1, active: false },
    ],
    config: { enabled: true, maxSameSenders: 3, windowMs: 600000, cooldownMs: 600000 },
  },
};
const QQ_CONFIG = {
  fishGuard: { enabled: true, maxFish: 5, windowMs: 600000, cooldownMs: 600000, maxConsecutiveFish: 5, singleFishMaxConsecutive: 5, maxFishMessages: 8, maxFishRatio: 0.6, minSample: 8, minFishSendersForRatio: 2, groupNestMaxFish: 3, groupNestIds: [], namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'], groupNameSuffixes: ['肥鱼', 'fish'], exemptNames: [], exemptIds: [], fishIds: [], bypassDirectAddress: true, blockSends: true },
  wechat: { fishGuard: { enabled: false, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 3, maxSameMessages: 8, maxSameRatio: 0.6, minSample: 8, singleSameMaxConsecutive: 5, maxConsecutiveSame: 5, namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'], groupNameContains: ['肥鱼', 'fish'], groupNestMaxSameSenders: 2, sameIds: [], exemptIds: [], exemptNames: [], bypassDirectAddress: true, blockWakes: true } },
};
const BILI_CONFIG = { fishGuard: { enabled: true, namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'], exemptNames: [] } };
let mode = 'ok';
const fetchStub = async (url) => {
  const text = String(url);
  const fail = () => ({ ok: false, status: 503, json: async () => ({ ok: false, error: '状态接口没起（夹具）', hint: '重启宿主' }) });
  if (text.includes('/fish-guard/qq')) {
    if (mode === 'fail') return fail();
    if (mode === 'empty') return { ok: true, status: 200, json: async () => ({ ok: true, active: 0, today: 0, items: [] }) };
    if (mode === 'many') return { ok: true, status: 200, json: async () => ({ ...QQ_OK, items: Array.from({ length: 15 }, (_, i) => ({ ...QQ_OK.items[0], at: `2026-12-0${(i % 6) + 1}T10:00:00+08:00`, groupName: `群${i}` })) }) };
    return { ok: true, status: 200, json: async () => QQ_OK };
  }
  if (text.includes('/bili/fish-guard')) {
    if (mode === 'fail') return fail();
    if (mode === 'empty') return { ok: true, status: 200, json: async () => ({ ok: true, fishGuard: { today: '2026-12-06', checkCount: 0, records: [], dailyLikes: 0, dailyGathers: 0 } }) };
    return { ok: true, status: 200, json: async () => BILI_OK };
  }
  if (text.includes('/wechat/overview')) {
    if (mode === 'fail') return fail();
    if (mode === 'empty') return { ok: true, status: 200, json: async () => ({ ok: true, enabled: false, sameProtection: { enabled: false, activeGroups: [], todayCount: 0, records: [], config: { enabled: false } } }) };
    return { ok: true, status: 200, json: async () => WX_OK };
  }
  return { ok: true, status: 200, json: async () => ({ ok: true }) };
};
const documentStub = {
  getElementById: () => null, createElement: () => ({ set textContent(value) { this._text = value; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} }, body: { style: {} }, documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {}, hidden: false,
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, addEventListener: () => {}, removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3923/' }, localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, confirm: () => true,
};
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval);
const factory = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const Page = factory?.__pages?.SameAccountTab;
ok(typeof Page === 'function', '构建产物 __pages 导出 SameAccountTab');

const defaults = { ok: true, qq: { fishGuard: { enabled: true }, wechat: { fishGuard: { enabled: false } } }, bili: { fishGuard: { enabled: true } } };
const renderPage = async ({ onSave = () => {}, dirty = false, bridgeRunning = true } = {}) => {
  hookStore.clear(); errors.length = 0;
  const tree = await renderTree(React.createElement(Page, {
    qq: QQ_CONFIG, set: () => {}, bili: BILI_CONFIG, setBili: () => {}, onSave, busy: '', toast: () => {},
    overview: { bridge: { running: bridgeRunning } }, defaults, dirty,
  }));
  return { tree };
};
const clickTab = async (tree, id) => {
  const tabs = findAll(tree, (n) => n.tag === 'button' && n.props.role === 'tab');
  const target = tabs.find((n) => n.props['data-platform'] === id);
  target.props.onClick();
  return target;
};
const currentPanel = (tree) => findAll(tree, (n) => n.props?.role === 'tabpanel')[0];

// ── 8) 有数据：平台 tab + 默认 QQ 卡 + 参数 + 表 ─────────────────────────────
{
  mode = 'ok';
  const { tree } = await renderPage();
  ok(!errors.length, '有数据渲染无 effect 异常', errors.slice(0, 2).join('；'));
  const tabs = findAll(tree, (n) => n.tag === 'button' && n.props.role === 'tab');
  ok(tabs.length === 3 && tabs.map((t) => t.props['data-platform']).join(',') === 'qq,wechat,bili', '渲染三个平台 tab（QQ/微信/B站）');
  ok(tabs[0].props['aria-selected'] === 'true' && norm(textOf(tabs[0])).includes('冷却中') && norm(textOf(tabs[0])).includes('今日 3 次'), '默认选中 QQ，tab 一眼见状态/今日触发');
  ok(tabs.map((t) => t.props['data-status']).join(',') === 'cooling,cooling,enabled', '三平台状态：QQ 冷却中 / 微信 冷却中 / B站 启用');
  const panel = currentPanel(tree);
  ok(panel.props['data-same-platform-card'] === 'qq' && norm(textOf(panel)).includes('QQ 同类保护'), '默认卡为 QQ 同类保护');
  ok(findAll(tree, (n) => String(n.props?.className || '').includes('qbw-same-card-body')).length === 1, '卡片只有一个卡身滚动区');
  const html = norm(textOf(tree));
  ok(html.includes('启用 QQ 同类保护') && html.includes('多少条不同的鱼算泛滥') && html.includes('保护期内硬拦发送'), 'QQ 参数默认展开（复用 schema 字段）');
  ok(!html.includes('启用微信同类保护') && !html.includes('启用 B站 同类保护'), 'QQ 选中时不显示微信/B站无关字段');
  ok(html.includes('3 次') && html.includes('2 条') && html.includes('保护到'), 'KPI：今日触发 3 次 / 记录 2 条 / 冷却保护到 …');
  ok(html.includes('不同鱼太多') && html.includes('摸鱼群') && !html.includes('BV1xx411c7mD') && !html.includes('摸鱼测试群'), '最近触发只显示 QQ 记录');
  ok(findAll(tree, (n) => n.tag === 'button').filter((b) => norm(textOf(b)).includes('保存')).length === 0, '页内没有第二个保存按钮');
  ok(findAll(tree, (n) => n.props?.['data-same-save-state'] === 'clean').length === 1, '无草稿时保存状态=clean');

  // 切换微信
  await clickTab(tree, 'wechat');
  const wxTree = await renderTree(React.createElement(Page, {
    qq: { ...QQ_CONFIG, wechat: { fishGuard: { ...QQ_CONFIG.wechat.fishGuard, enabled: true } } }, set: () => {}, bili: BILI_CONFIG, setBili: () => {}, onSave: () => {}, busy: '', toast: () => {}, overview: { bridge: { running: true } }, defaults, dirty: false,
  }));
  const wxPanel = currentPanel(wxTree);
  ok(wxPanel.props['data-same-platform-card'] === 'wechat' && norm(textOf(wxPanel)).includes('微信 同类保护'), '点微信 tab 后切到微信卡片');
  const wxHtml = norm(textOf(wxTree));
  ok(wxHtml.includes('启用微信同类保护') && wxHtml.includes('同类昵称包含词') && wxHtml.includes('显式同类 senderId') && wxHtml.includes('被直接找 ta 时放行') && wxHtml.includes('保护期硬拦自动唤醒'), '微信参数完整默认展开（开关/阈值/词表/显式名单/固定放行/硬闸）');
  ok(!wxHtml.includes('启用 QQ 同类保护') && !wxHtml.includes('启用 B站 同类保护'), '微信选中时不显示 QQ/B站无关字段');
  ok(wxHtml.includes('摸鱼测试群') && wxHtml.includes('不同同类账号太多') && !wxHtml.includes('摸鱼群 2026') && !wxHtml.includes('BV1xx411c7mD'), '微信最近触发只含微信记录');
  ok(wxHtml.includes('微信同类保护边界') && wxHtml.includes('不删也不拦真实聊天历史和短时记忆') && wxHtml.includes('不猜身份：senderId 缺失的消息不计数'), '微信只读边界明细保留');

  // 再切 B站
  await clickTab(wxTree, 'bili');
  const biliTree = await renderTree(React.createElement(Page, {
    qq: QQ_CONFIG, set: () => {}, bili: BILI_CONFIG, setBili: () => {}, onSave: () => {}, busy: '', toast: () => {}, overview: { bridge: { running: true } }, defaults, dirty: false,
  }));
  const biliPanel = currentPanel(biliTree);
  const biliHtml = norm(textOf(biliTree));
  ok(biliPanel.props['data-same-platform-card'] === 'bili' && norm(textOf(biliPanel)).includes('B站 同类保护'), '点 B站 tab 后切到 B站卡片');
  ok(biliHtml.includes('启用 B站 同类保护') && biliHtml.includes('启用聚拢回复') && biliHtml.includes('启用给鱼点赞') && biliHtml.includes('鱼顶层评论上限'), 'B站 参数四组完整保留并默认展开');
  ok(biliHtml.includes('BV1xx411c7mD') && biliHtml.includes('鱼太多 · 聚拢') && !biliHtml.includes('摸鱼测试群'), 'B站最近触发只含 B站记录');
}

// ── 9) 保存状态 / 错误态 / 空态 / 10 行上限 ──────────────────────────────────
{
  mode = 'ok';
  const { tree } = await renderPage({ dirty: true, bridgeRunning: false });
  const stateNode = findAll(tree, (n) => n.props?.['data-same-save-state'] === 'dirty')[0];
  ok(Boolean(stateNode) && norm(textOf(stateNode)).includes('下方消息台') && norm(textOf(stateNode)).includes('桥接没在跑，保存只写配置'), '有草稿时提示去下方消息台；桥接没在跑不假称保存并生效');
  ok(findAll(tree, (n) => n.tag === 'button').filter((b) => norm(textOf(b)).includes('保存')).length === 0, '有草稿时页内仍没有第二个保存按钮');
}
{
  mode = 'fail';
  const { tree } = await renderPage();
  const html = norm(textOf(tree));
  const errBars = findAll(tree, (n) => String(n.props?.className || '').split(/\s+/).includes('qbw-errorbar'));
  ok(errBars.length === 1, '错误态：卡内有 ErrorBar 节点');
  ok(errBars.length === 1 && norm(textOf(errBars[0])).includes('QQ 同类保护状态读取失败'), '错误态：ErrorBar 写明 QQ 同类保护状态读取失败', errBars.length ? norm(textOf(errBars[0])) : '');
  ok(html.includes('状态接口没起（夹具）'), '错误态：ErrorBar 透传接口失败原因', html.slice(0, 400));
  ok(findAll(tree, (n) => n.props?.role === 'tab').every((t) => t.props['data-status'] === 'unknown' && norm(textOf(t)).includes('无法确认')), '错误态：三平台 tab 显示中性「无法确认」');
  ok(html.includes('今日触发 —') && html.includes('记录条数 —') && !html.includes('今日触发 0 次') && !html.includes('记录条数 0 条'), '错误态：未知计数显示「—」，不显示假 0');
  ok(html.includes('启用 QQ 同类保护'), '错误态：参数仍可编辑（不依赖状态接口）');
}
{
  mode = 'empty';
  const { tree } = await renderPage();
  const html = norm(textOf(tree));
  ok(html.includes('还没有触发记录') && html.includes('QQ 群同类密度达到阈值') && html.includes('今日触发 0 次'), '空态：真实 0 可以显示，并写清何时会出现记录');
}
{
  mode = 'many';
  const { tree } = await renderPage();
  const tbody = findAll(tree, (n) => n.tag === 'tbody')[0];
  const rows = tbody ? findAll(tbody, (n) => n.tag === 'tr') : [];
  ok(rows.length === 10, '最近触发最多 10 行（15 条夹具截断）', String(rows.length));
}

if (failures) {
  console.error(`\n❌ test-p55-same-account-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p55-same-account-ui 通过');
