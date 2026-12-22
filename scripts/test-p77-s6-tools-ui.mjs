#!/usr/bin/env node
// @domain qq,ui
// @slow 无头 Edge 整壳布局度量（临时 profile 在 %TEMP%/genzai-*，结束清理）。
/**
 * P77-S6 前端门禁：工具页（16h-tools.js）重做。
 *  1) 静态：只消费 /api/tools；旧 MAIN_RAW/PAINT_RAW/KPI 手抄/假开关退役；CSS 只用 --qbw-* token + rem，无 px/hex/rgba/height:100%。
 *  2) 离线真实 lib/client.js 渲染/交互（极小 React + fetch 全内存 mock）：系统/场景切换、默认只列将拿到、
 *     同时看隐藏原因、开关草稿写回同一路径与「未保存」提示、只读宿主说明、错误/空响应走卡片不假 0。
 *  3) 无头 Edge 1440/1100/760 × 浅/深：0 横向溢出、工具清单卡内滚动且卡头不动、六系统列数对称 6/3/2、关键文本对比度 ≥ 4.5。
 * 设 P77_S6_SHOTS=<目录> 时输出 12 张截图 + report.json；门禁默认不写截图。不连 DSH、不写真实 data/config。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const UI = path.join(PLUGIN, 'src-ui');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const readUi = (name) => fs.readFileSync(path.join(UI, name), 'utf8');
const pageSrc = readUi('16h-tools.js');
const css = readUi('console.css');
let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); if (failures.length <= 30) console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`); } };
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

// 与前端夹具一致的“出厂默认形状”配置（不读真实 data/）。
const EXAMPLE_CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
const { buildToolSurfaceView } = await import('../src/tool-surface-view.js');
const API_VIEW = buildToolSurfaceView({ config: EXAMPLE_CONFIG, leaseValid: false });

console.log('## 1. 静态：旧手抄退役 / 只用同源 API / CSS 卫生');
{
  const code = pageSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(code.includes('api("/tools")'), '工具页只消费 GET /api/tools');
  for (const banned of ['MAIN_RAW', 'PAINT_RAW', 'TOOL_SWITCH_GROUPS', '每个系统能看到什么', '主循环 · B站 · 画画', '怎么理解这张表', 'QQ · 唤醒与收尾', '工具名 = 服务名 + 工具名']) {
    ok(!code.includes(banned), `旧手抄/过时说明已退役：${banned}`);
  }
  for (const attr of ['data-tools-system', 'data-tools-scene', 'data-tools-show-hidden', 'data-tools-tool', 'data-tools-visible', 'data-tools-switch', 'data-reason', 'data-tools-refresh']) ok(code.includes(attr), `工具页提供测试/语义钩子 ${attr}`);
  ok(code.includes('set && set(item.path') || code.includes('set(item.path'), '开关写回同一份 config 路径（set 由外层 Shell 统一保存）');
  ok(code.includes('工具开关（只列真正影响工具面的）') && code.includes('口径与隐藏原因码'), '开关区收进次级折叠卡 + 口径说明卡');
  ok(code.includes('同时看被隐藏及原因'), '有「同时看被隐藏及原因」切换');
  ok(code.includes('按当前已保存配置预演') && code.includes('完全重启 DSH 后 MCP schema 才实际更新'), '页内明示：已保存配置预演 + 完全重启 DSH 后 schema 才更新');
  ok(!/src\/tool-(?:scope|surface|surface-runtime)/.test(code), '页面常显不贴源码路径');
  // 新一代文案用 ta，不用泛称“她”。
  ok(!/她/.test(code), '新增工具页文案不用泛称“她”（用 ta / 中性）');
  // CSS 块（文件末尾 P77-S6 段）。
  const start = css.indexOf('/* ==========================================================================\n * P77-S6：工具页');
  ok(start > 0, 'console.css 存在 P77-S6 工具页样式块');
  const block = css.slice(start).replace(/\/\*[\s\S]*?\*\//g, '');
  ok(block.length > 2000, `P77-S6 工具页样式块存在（${block.length} 字符）`);
  ok(!block.includes('height:100%'), 'P77-S6 CSS 不写 height:100%');
  ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), 'P77-S6 CSS 不写死 hex 颜色（只用 --qbw-* 语义 token）');
  ok(!/rgba?\(/.test(block), 'P77-S6 CSS 不写死 rgb/rgba');
  ok(!/\d+px\b/.test(block), 'P77-S6 CSS 不写死 px（间距/字号/圆角走 rem 或 token）');
  ok(block.includes('@media(max-width:80em)') && block.includes('@media(max-width:68.75em)') && block.includes('@media(max-width:53.75em)'), 'P77-S6 CSS 有 80em / 68.75em / 53.75em 断点');
  ok(block.includes('scrollbar-gutter:stable') && block.includes('overflow-y:auto'), '工具清单卡身独立滚动 + scrollbar-gutter');
  ok(!block.includes('.qbw-tools-switch-grid') && !block.includes('.qbw-tools-item{height:100%'), '旧开关网格样式不再新增 / 子卡不写整高');
  ok(source.includes('function ToolsTab(') && source.includes('data-tools-system') && source.includes('data-tools-show-hidden'), 'lib/client.js 已由 build-client 生成并包含新工具页');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. 离线渲染与交互（真实 lib/client.js）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 2. 离线渲染与交互（真实 lib/client.js）');
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let effects = []; let dirty = false;
  class Component { constructor(props) { this.props = props ?? {}; this.state = {}; } setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; } }
  Component.prototype.isReactComponent = true;
  const useState = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init; return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true; } }]; };
  const useRef = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; };
  const useCallback = (fn) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; };
  const useMemo = (fn, deps) => { const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null; const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j])); if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null }; return ctx.hooks[i].value; };
  const useEffect = (fn, deps) => { const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null; const same = prev && list && prev.deps && list.length === list.length && list.every((v, j) => Object.is(v, prev.deps[j])); if (!prev || !same) { ctx.hooks[i] = { deps: list ? [...list] : null }; effects.push(fn); } };
  const React = { Fragment: 'Fragment', Component, createElement: h, useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect: useEffect };
  const renderNode = (node, key) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, `${key}.${i}`));
    if (node.type === 'Fragment') return (node.children || []).map((n, i) => renderNode(n, `${key}.f${i}`));
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.isReactComponent) { const instance = new node.type({ ...node.props, children: node.children }); return renderNode(instance.render(), `${key}/class`); }
      const hooks = hookMap.get(key) || []; hookMap.set(key, hooks);
      const prev = cursor; cursor = { i: 0, hooks };
      let out; try { out = node.type({ ...node.props, children: node.children && node.children.length ? node.children : node.props.children }); } finally { cursor = prev; }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((n, i) => renderNode(n, `${key}.${i}`)) };
  };
  async function render(vnode) {
    let tree = null;
    for (let pass = 0; pass < 24; pass += 1) {
      effects = []; dirty = false; tree = renderNode(vnode, 'root');
      for (const effect of effects) { try { effect(); } catch (error) { failures.push(`effect 异常：${error.message}`); } }
      await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve();
      if (!dirty) break;
    }
    return tree;
  }
  async function settle() { for (let k = 0; k < 5; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } }
  return { React, render, settle, reset: () => hookMap.clear() };
}
const rt = createRuntime();
const React = rt.React;
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  for (const child of node.children || []) walk(child, fn);
}
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const hasClass = (node, name) => String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
const byClass = (tree, name) => findAll(tree, (n) => hasClass(n, name));
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || String(n.props[attr]) === String(value)));
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return '';
  return (node.children || []).map(textOf).join(' ');
}
const btnText = (n) => norm(textOf(n));
function findButton(tree, text, pred = () => true) { return findAll(tree, (n) => n.type === 'button' && pred(n) && btnText(n).includes(text))[0]; }

const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const world = { mode: 'ok', requests: [], setCalls: [], toasts: [] };

function qqConfigDraft() { return clone(EXAMPLE_CONFIG); }
function defaultsFixture() { return { ok: true, qq: clone(EXAMPLE_CONFIG), bili: {}, unified: {} }; }
function budgetFixture() {
  return {
    ok: true, day: '2026-12-20', updatedAt: 1766205000000,
    limits: { main: { cny: 10, tokens: null }, qq: { cny: 5, tokens: 8000000 }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: 5000000 }, work: { cny: null, tokens: null }, paint: { cny: 2, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 30, tokens: 50000000 } },
    usage: { main: { cost: 0.12, tokens: 15230 }, qq: { cost: 0.56, tokens: 48210 }, wechat: { cost: 0.03, tokens: 3210 }, bili: { cost: 0.21, tokens: 18340 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0.08, tokens: 920 }, other: { cost: 0.01, tokens: 810 }, total: { cost: 1.01, tokens: 86720 } },
    ratios: {}, blocked: {}, alertedToday: null, priceTable: { version: '2026-12-01' },
    official: { ok: true, available: true, configured: true, balances: [{ total: '48.26', granted: '10.00', toppedUp: '38.26', currency: 'CNY' }] },
    peak: { source: 'rules', known: true, peak: false, label: '空闲（半价）', reason: 'weekend', window: { start: '00:30', end: '08:30' } },
  };
}
function overviewFixture() {
  return { ok: true, version: '1.31.0', privacyPolicyVersion: 3, bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true } }, bili: { available: true, enabled: true }, memory: { qqToBili: { enabled: true, chars: 100 }, paths: {} }, memoryV2: { short: 1, long: 2, critical: 3, categories: 4 }, scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, updates: { pendingCount: 0, results: [], pending: [] }, launch: {}, alignment: { links: 0, candidates: 0 }, mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '测试角色' }, orchestrator: { enabled: false, ready: false, steps: [], platforms: [] }, subsystems: { ok: true, switches: { main: true, qq: true, wechat: false, bili: true, work: false, paint: false }, main: { running: true, error: '' }, qq: { running: true }, wechat: { bridgeRunning: true }, bili: { running: true }, work: { running: false, armed: true }, paint: { running: false, armed: true }, fleet: { characters: [] }, work: { queueByOwner: [] }, paint: { queueByOwner: [] } }, security: {}, paths: {}, files: {} };
}
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  world.requests.push({ url: u, method });
  if (u.includes('/tools')) {
    if (world.mode === 'fail') return mkResp({ ok: false, code: 'TOOLS_VIEW_FAILED', error: '桥接不可用（夹具）', hint: '完全重启 DSH 后重试（夹具提示）' }, 503);
    if (world.mode === 'empty-systems') return mkResp({ ok: true, systems: [], scenes: [] });
    return mkResp(API_VIEW);
  }
  if (u.includes('/config/defaults')) return mkResp(defaultsFixture());
  if (u.includes('/bootstrap')) return mkResp({ ok: true, checkedAt: '2026-12-20T07:10:00.000Z', errors: [], overview: overviewFixture(), config: { qq: qqConfigDraft(), bili: {}, unified: { admin: { qq: '456', biliMid: '12345' }, memory: {}, persona: {}, platforms: {} }, stamps: { qq: 'q1', bili: 'b1', unified: 'u1' } }, budget: budgetFixture(), processes: { rows: {}, counts: {} } });
  if (u.includes('/characters')) return mkResp({ characters: [{ id: 'c1', name: '测试角色', enabled: true, current: true }] });
  if (u.includes('/character-profile')) return mkResp({ characters: [] });
  if (u.includes('/overview')) return mkResp(overviewFixture());
  return mkResp({ ok: true });
}
const styleTags = new Map(); const winListeners = new Map();
const documentStub = { getElementById: (id) => styleTags.get(id) ?? null, createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }), head: { appendChild: () => {} }, body: { style: {} }, documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, removeEventListener: () => {}, hidden: false };
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 1000, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, __surfcoreToast: undefined,
  addEventListener: (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  dispatchEvent: (event) => { for (const fn of [...(winListeners.get(event.type) || [])]) fn(event); return true; },
};
const runClient = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
runClient(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, (url, init) => fetchStub(url, init), { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, () => 1, () => {});
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`require ${name}`); });
const pages = moduleExports.__pages;
const settle = () => rt.settle();
const ToolsTab = pages.ToolsTab;
ok(typeof ToolsTab === 'function', 'lib/client.js 导出 ToolsTab');

const baseProps = { cfg: qqConfigDraft(), set: (p, v) => world.setCalls.push([p, v]), overview: overviewFixture(), busy: '', setBusy: () => {}, toast: (m, o) => world.toasts.push({ m: String(m), o }), reload: async () => {}, goTab: () => {} };
const renderPage = async (patch = {}) => { rt.reset(); const tree = await rt.render(React.createElement(ToolsTab, { ...baseProps, ...patch })); await settle(); return tree; };
const rerender = async (tree, patch = {}) => { const next = await rt.render(React.createElement(ToolsTab, { ...baseProps, ...patch })); await settle(); return next; };
const rowsOf = (tree) => byAttr(tree, 'data-tools-tool');
const visibleRows = (tree) => rowsOf(tree).filter((n) => n.props['data-tools-visible'] === '1');
const hiddenRows = (tree) => rowsOf(tree).filter((n) => n.props['data-tools-visible'] === '0');
const surfaceOf = (tree) => byAttr(tree, 'data-tools-panel')[0];

world.mode = 'ok';
{
  let tree = await renderPage();
  ok(byAttr(tree, 'data-tools-system').length === 6, '渲染：顶部六个系统选择');
  ok(byAttr(tree, 'data-tools-system').map((n) => n.props['data-tools-system']).join(',') === 'main,qq,wechat,bili,work,paint', '系统选择顺序 = 主循环/QQ/微信/B站/工作/画画');
  ok(byAttr(tree, 'role', 'tab').filter((n) => n.props['data-tools-system']).every((n) => n.props['aria-selected'] !== undefined && n.props.tabIndex !== undefined), '系统 tab 带 aria-selected/tabIndex');
  const sysMain = byAttr(tree, 'data-tools-system', 'main')[0];
  ok(sysMain.props['aria-selected'] === 'true' && sysMain.props.className.includes('is-selected'), '默认选中主循环');
  let scenes = byAttr(tree, 'data-tools-scene');
  ok(scenes.length === 4 && scenes.map((n) => n.props['data-tools-scene']).join(',') === 'main,main-self-work,main-intent,main-sleeping', '主循环有 4 个真实场景：常规/自选任务/自主意图/睡眠中');
  let panel = surfaceOf(tree);
  ok(panel && panel.props['data-tools-scene-id'] === 'main' && panel.props['data-tools-profile'] === 'main', '面板显示主循环 · 常规回合');
  let vis = visibleRows(tree); let hid = hiddenRows(tree);
  ok(vis.length === 26, `默认只列将拿到：主循环默认可见 26 行（P80-S6 加 home_game；实际 ${vis.length}）`);
  ok(hid.length === 0, '默认不渲染被隐藏工具（隐藏 120 个在切换后出现）');
  ok(visibleRows(tree).some((n) => n.props['data-tools-tool'] === 'mcp__genzai__home_inner_state') && visibleRows(tree).some((n) => n.props['data-tools-tool'] === 'ask_user_question'), '主循环工具行含 home_inner_state（主服务）与 ask_user_question（宿主）');
  ok(visibleRows(tree).every((n) => n.props['data-tools-visible'] === '1' && textOf(n).includes('将拿到')), '可见行带「将拿到」状态');
  ok(visibleRows(tree).every((n) => textOf(n).includes('注册期 · 需重启 DSH') || textOf(n).includes('即时 · 守卫')), '工具行标注注册期需重启 / 即时守卫');
  const badgeTexts = byAttr(tree, 'data-tools-count').map((n) => norm(textOf(n)));
  ok(badgeTexts.includes('将拿到 26') && badgeTexts.includes('隐藏 120') && badgeTexts.includes('共 146'), `场景计数徽标准确：${badgeTexts.join(' / ')}`);
  ok(!byClass(tree, 'qbw-tools-chips').length && !byClass(tree, 'qbw-status-grid').length, '旧 chips 列表 / 旧三状态卡 KPI 不再渲染');
  ok(findAll(tree, (n) => n.props && n.props['data-tools-show-hidden']).length === 1, '有「同时看被隐藏及原因」开关');
  ok(textOf(tree).includes('先选系统，再看场景') && textOf(tree).includes('按当前已保存配置预演') && textOf(tree).includes('完全重启 DSH 后 MCP schema 才实际更新'), '页面写明交互入口 + 预演/重启语义');

  // 切换：同时看被隐藏及原因。
  const chk = findAll(tree, (n) => n.props && n.props['data-tools-show-hidden'])[0];
  chk.props.onChange({ target: { checked: true } });
  tree = await rerender(tree);
  vis = visibleRows(tree); hid = hiddenRows(tree);
  ok(vis.length === 26 && hid.length === 120, `勾选后同组追加 120 个隐藏行（可见 ${vis.length} / 隐藏 ${hid.length}）`);
  const reasonBadges = findAll(tree, (n) => n.props && n.props['data-reason']);
  ok(reasonBadges.length >= 120, `每个隐藏原因都有带 data-reason 的徽标（${reasonBadges.length} 个）`);
  const reasonTexts = reasonBadges.map((n) => n.props['data-reason']);
  for (const code of ['cua-no-lease', 'host-not-provided', 'profile-denied', 'retired']) ok(reasonTexts.includes(code), `隐藏原因渲染含 ${code}`);
  ok(hiddenRows(tree).every((n) => n.props['data-tools-visible'] === '0' && norm(textOf(n)).length > 4), '隐藏行有名称/用途/原因');
  const cuaRow = hiddenRows(tree).find((n) => n.props['data-tools-tool'] === 'cua_run_code');
  ok(cuaRow && textOf(cuaRow).includes('未持有电脑权限租约') && textOf(cuaRow).includes('即时 · 守卫'), 'CUA 行如实显示 cua-no-lease 与「即时 · 守卫」');
  const readRow = hiddenRows(tree).find((n) => n.props['data-tools-tool'] === 'read');
  ok(readRow && textOf(readRow).includes('当前预设未挂载'), '主循环 read 行如实显示 host-not-provided（不谎称有本地工具）');
  ok(findAll(tree, (n) => n.props && n.props['data-tools-count'] === 'visible').length === 1, '切换显示隐藏不改变计数徽标');

  // 切换系统：QQ → 47；工作 3 级/2 级/1 级；画画 18（含 paint_video/paint_music）；微信 30；B站 19。
  const clickSystem = async (id, cur) => { const tab = byAttr(cur, 'data-tools-system', id)[0]; tab.props.onClick(); await settle(); return rt.render(React.createElement(ToolsTab, { ...baseProps })); };
  tree = await clickSystem('qq', tree);
  ok(surfaceOf(tree).props['data-tools-profile'] === 'qq' && surfaceOf(tree).props['data-tools-scene-id'] === 'qq', '点 QQ 系统 → 场景自动落 qq');
  ok(byAttr(tree, 'data-tools-scene').length === 1 && byAttr(tree, 'data-tools-scene')[0].props['data-tools-scene'] === 'qq', 'QQ 只有一个真实场景（群聊/私聊同一 profile）');
  ok(visibleRows(tree).length === 47, `QQ 默认将拿到 47（实际 ${visibleRows(tree).length}）`);
  ok(visibleRows(tree).some((n) => n.props['data-tools-tool'] === 'mcp__genzai__qq_send_message') && visibleRows(tree).every((n) => n.props['data-tools-source'] !== 'host'), 'QQ 行含 qq_send_message 且无宿主 ask/todo');
  ok(norm(textOf(byAttr(tree, 'data-tools-count', 'visible')[0])) === '将拿到 47', 'QQ 计数徽标 = 将拿到 47');
  // 继续让 showHidden 保持 true（同一实例状态仍然开）看隐藏原因。
  ok(hiddenRows(tree).some((n) => n.props['data-tools-tool'] === 'mcp__genzai__qq_get_unread_messages' && findAll(n, (x) => x.props && x.props['data-reason'] === 'tool-profile-hidden:balanced').length > 0), 'QQ 隐藏行：qq_get_unread_messages → tool-profile-hidden:balanced');
  ok(hiddenRows(tree).some((n) => n.props['data-tools-tool'] === 'mcp__genzai__qq_send_voice' && findAll(n, (x) => x.props && String(x.props['data-reason']).startsWith('capability-off:')).length > 0), 'QQ 隐藏行：qq_send_voice → capability-off 原因');
  ok(hiddenRows(tree).some((n) => n.props['data-tools-tool'] === 'ask_user_question' && findAll(n, (x) => x.props && x.props['data-reason'] === 'chat-profile-no-ask-todo').length > 0), 'QQ 隐藏行：ask_user_question → chat-profile-no-ask-todo');

  tree = await clickSystem('work', tree);
  scenes = byAttr(tree, 'data-tools-scene');
  ok(scenes.length === 3 && scenes.map((n) => n.props['data-tools-scene']).join(',') === 'work-3,work-2,work-1', '工作系统 3 个真实场景：work-3 / work-2 / work-1');
  const sceneLabels = scenes.map((n) => norm(textOf(n)));
  ok(sceneLabels[0].includes('3 级') && sceneLabels[1].includes('2 级') && sceneLabels[2].includes('1 级'), '工作场景标签 3 级/2 级/1 级');
  ok(visibleRows(tree).length === 30 && surfaceOf(tree).props['data-tools-profile'] === 'work', `工作 3 级默认将拿到 30（实际 ${visibleRows(tree).length}）`);
  const clickScene = async (id, cur) => { const tab = byAttr(cur, 'data-tools-scene', id)[0]; tab.props.onClick(); await settle(); return rt.render(React.createElement(ToolsTab, { ...baseProps })); };
  tree = await clickScene('work-2', tree);
  ok(surfaceOf(tree).props['data-tools-profile'] === 'work-safe' && visibleRows(tree).length === 13, '工作 2 级 → profile work-safe / 将拿到 13');
  ok(!visibleRows(tree).some((n) => ['read', 'pwsh', 'office_open', 'glob'].includes(n.props['data-tools-tool'])), '工作 2 级不显示本地执行/Office/检索工具');
  ok(visibleRows(tree).some((n) => n.props['data-tools-tool'] === 'mcp__genzai__home_work_fs'), '工作 2 级保留 home_work_fs');
  tree = await clickScene('work-1', tree);
  ok(surfaceOf(tree).props['data-tools-profile'] === 'work-danger' && visibleRows(tree).length === 30, '工作 1 级 → profile work-danger / 将拿到 30（旧 label 写反已修）');

  tree = await clickSystem('paint', tree);
  ok(visibleRows(tree).length === 18, `画画默认将拿到 18（12 genzai + 4 paint + ask/todo；实际 ${visibleRows(tree).length}）`);
  for (const name of ['paint_status', 'paint_image', 'paint_video', 'paint_music']) ok(visibleRows(tree).some((n) => n.props['data-tools-tool'] === `mcp__paint__${name}`), `画画场景渲染可见行 ${name}`);
  ok(visibleRows(tree).filter((n) => n.props['data-tools-source'] === 'paint-mcp').length === 4, '画画来源 = paint-mcp 的 4 行');
  tree = await clickSystem('wechat', tree);
  ok(visibleRows(tree).length === 30 && surfaceOf(tree).props['data-tools-profile'] === 'wechat', '微信默认将拿到 30');
  tree = await clickSystem('bili', tree);
  ok(visibleRows(tree).length === 19 && surfaceOf(tree).props['data-tools-profile'] === 'bili', 'B站默认将拿到 19（17 MCP + ask/todo 宿主）');

  // 场景切换：主循环睡眠/意图收窄行数 7 / 2 / 5。
  tree = await clickSystem('main', tree);
  tree = await clickScene('main-sleeping', tree);
  ok(visibleRows(tree).length === 7 && hiddenRows(tree).some((n) => findAll(n, (x) => x.props && x.props['data-reason'] === 'life-sleeping').length > 0), '主循环 · 睡眠中：7 个可见 + 隐藏行给 life-sleeping');
  tree = await clickScene('main-intent', tree);
  ok(visibleRows(tree).length === 2, '主循环 · 自主意图回合：可见 2 个');
  tree = await clickScene('main-self-work', tree);
  ok(visibleRows(tree).length === 5, '主循环 · 自选任务回合：可见 5 个');

  // 键盘：→ 从主循环换到 QQ（roving tabindex 仍保持一个选中）。
  const activeTab = byAttr(tree, 'data-tools-system', 'main')[0];
  let prevented = false;
  activeTab.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true; } });
  await settle();
  tree = await rt.render(React.createElement(ToolsTab, { ...baseProps }));
  ok(prevented && byAttr(tree, 'data-tools-system', 'qq')[0].props['aria-selected'] === 'true', '键盘 → 在主循环 tab 上切到 QQ');
}

// ── 开关草稿：写回同一路径 / 保存 + 重启提示 / 只读 ─────────────────────────
{
  world.setCalls.length = 0;
  let tree = await renderPage();
  const swRows = byAttr(tree, 'data-tools-switch');
  ok(swRows.length === 53, `开关区只列 53 个生效开关（实际 ${swRows.length}）`);
  const paths = swRows.map((n) => n.props['data-tools-switch']);
  ok(new Set(paths).size === paths.length, '开关不重复渲染');
  ok(!paths.some((p) => /listVoices|languageMode|skillAdmin/.test(p)), '无效/重复旧键不再展示为可用开关');
  for (const flag of ['sendGroup', 'sendPrivate', 'reply']) {
    const row = byAttr(tree, 'data-tools-switch', `socialV2.tools.${flag}`)[0];
    ok(row && row.props['data-switch-timing'] === 'call' && textOf(row).includes('仅调用期 403') && textOf(row).includes('不改变工具定义，只影响调用'), `调用期开关 ${flag} 如实标注（403、不隐藏工具定义）`);
  }
  const sendRow = byAttr(tree, 'data-tools-switch', 'socialV2.tools.sendMessage')[0];
  ok(sendRow && textOf(sendRow).includes('保存 + 重启 DSH') && textOf(sendRow).includes('影响 2 个工具定义'), 'sendMessage 行标注「保存 + 重启 DSH」与真实影响面（2 个：send_message + reply_and_finish）');
  const input = byAttr(tree, 'data-switch-input', 'socialV2.tools.sendMessage')[0];
  ok(input && input.props.type === 'checkbox' && input.props.checked === true, 'sendMessage 开关反映已保存值 true');
  input.props.onChange({ target: { checked: false } });
  await settle();
  ok(world.setCalls.some(([p, v]) => p === 'socialV2.tools.sendMessage' && v === false), '切换 sendMessage 调 set("socialV2.tools.sendMessage", false)（同一份配置）');
  tree = await rt.render(React.createElement(ToolsTab, { ...baseProps }));
  // 父层把草稿传回来后：该行显示未保存，配置尚未生效不影响当前已保存预演。
  const dirtyCfg = qqConfigDraft(); dirtyCfg.socialV2.tools.sendMessage = false;
  rt.reset(); tree = await rt.render(React.createElement(ToolsTab, { ...baseProps, cfg: dirtyCfg })); await settle();
  const dirtyRow = byAttr(tree, 'data-tools-switch', 'socialV2.tools.sendMessage')[0];
  ok(dirtyRow && dirtyRow.props['data-switch-dirty'] === '1' && textOf(dirtyRow).includes('未保存'), '草稿与已保存值不同 → 该开关标「未保存」');
  ok(byAttr(tree, 'data-switch-input', 'socialV2.tools.sendMessage')[0].props.checked === false, '草稿关闭后开关显示关');
  ok(visibleRows(tree).length === 26, '草稿未保存时工具面仍按已保存配置预演（主循环 26 不受未保存草稿影响）');

  // 档位 select 3 个选项；改 compact 走 set("socialV2.toolProfile", "compact")。
  const sel = byAttr(tree, 'data-switch-select', 'socialV2.toolProfile')[0];
  ok(sel && sel.type === 'select' && norm(sel.props.value) === 'balanced' && sel.children.length === 3, 'toolProfile select：默认 balanced + 3 个选项（full/balanced/compact）');
  ok(sel.children.map((o) => o.props.value).join(',') === 'full,balanced,compact', 'toolProfile 选项 full/balanced/compact');
  sel.props.onChange({ target: { value: 'compact' } });
  await settle();
  ok(world.setCalls.some(([p, v]) => p === 'socialV2.toolProfile' && v === 'compact'), 'toolProfile 改动调 set("socialV2.toolProfile", "compact")');

  // 能力开关：QQ 语音总开关 / 微信朋友圈读取走同一 config 路径。
  const voiceSw = byAttr(tree, 'data-switch-input', 'socialV2.voice.enabled')[0];
  ok(voiceSw && voiceSw.props.checked === false && textOf(byAttr(tree, 'data-tools-switch', 'socialV2.voice.enabled')[0]).includes('守卫即时 · schema 需重启'), 'QQ 语音总开关默认关，标注「守卫即时 · schema 需重启」');
  voiceSw.props.onChange({ target: { checked: true } });
  await settle();
  ok(world.setCalls.some(([p, v]) => p === 'socialV2.voice.enabled' && v === true), '能力开关调 set("socialV2.voice.enabled", true)');
  const momentsRead = byAttr(tree, 'data-switch-input', 'wechat.moments.read')[0];
  ok(momentsRead && momentsRead.props.checked === true, '微信朋友圈读取默认开（与已保存默认一致）');
  const rolesItem = byAttr(tree, 'data-tools-switch', 'socialV2.localText.roles.work')[0];
  ok(rolesItem && textOf(rolesItem).includes('work-safe / work-danger 也归到 work'), 'localText 角色开关：work 角色说明含 work-safe/work-danger 映射');
  const ro = byAttr(tree, 'data-tools-readonly')[0];
  ok(ro && norm(textOf(ro)).includes('宿主内置工具目录') && norm(textOf(ro)).includes('只读'), '宿主内置工具目录只读说明在列');
  ok(textOf(tree).includes('改完点底部「保存并生效」写入配置') && textOf(tree).includes('MCP 工具定义（schema）要完全重启 DSH 后才更新'), '开关区提示保存并生效 + 完全重启 DSH');
  ok(!byAttr(tree, 'data-tools-dropped').length, '没有失效开关被展示');
}

// ── 错误 / 空响应：卡片 ErrorBar，不假 0；重试恢复 ─────────────────────────────
{
  world.mode = 'fail';
  let tree = await renderPage();
  ok(byClass(tree, 'qbw-errorbar').length === 1 && norm(textOf(tree)).includes('工具面读取失败：桥接不可用（夹具）'), '读取失败 → 页内 ErrorBar 卡片带真实错误（fakes 503）');
  ok(norm(textOf(tree)).includes('完全重启 DSH 后重试（夹具提示）'), 'ErrorBar 带 hint 下一步');
  ok(!/将拿到\s*0|主循环\s*0\s*个|共\s*0\s*个/.test(norm(textOf(tree))), '失败时不显示假 0 计数');
  ok(byAttr(tree, 'data-tools-panel').length === 0 && byAttr(tree, 'data-tools-system').length === 0, '失败时不渲染伪造的工具面/系统选择');
  const retry = findButton(tree, '重新读取');
  ok(Boolean(retry), '错误卡片有「重新读取」重试');
  world.mode = 'ok';
  retry.props.onClick(); await settle();
  tree = await rt.render(React.createElement(ToolsTab, { ...baseProps })); await settle();
  ok(byAttr(tree, 'data-tools-system').length === 6 && visibleRows(tree).length === 26 && !byClass(tree, 'qbw-errorbar').length, '点重试后恢复真实工具面（6 系统 / 26 行 / 错误条消失；工具页只列 6 个可切系统，game 面走 profile 表）');

  world.mode = 'empty-systems';
  tree = await renderPage();
  ok(byClass(tree, 'qbw-errorbar').length === 1 && norm(textOf(tree)).includes('工具面返回为空（没有 systems）'), '接口 ok 但没有 systems → 当错误处理（ErrorBar），不渲染空壳假 0');
  world.mode = 'ok';
  tree = await renderPage();
  ok(byAttr(tree, 'data-tools-system').length === 6, '世界恢复后再次渲染正常');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. 无头 Edge 真实布局度量（整壳 .qbw-app；1440/1100/760 × 浅/深；两态：主循环默认 / QQ+显示隐藏）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 3. 无头 Edge 布局度量（主循环默认 + QQ 含隐藏原因）');
const EDGE = [process.env.EDGE_PATH || '', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
ok(Boolean(EDGE), '渲染测量依赖本机 Edge（可用 EDGE_PATH 指定）');
if (EDGE) {
  const SHOTS = process.env.P77_S6_SHOTS ? path.resolve(String(process.env.P77_S6_SHOTS)) : '';
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const styleText = (obj) => Object.entries(obj || {}).filter(([, v]) => v != null && v !== false).map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}:${String(v)}`).join(';');
  function attrsOf(props) {
    const out = [];
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'children' || k === 'key' || k === 'ref' || typeof v === 'function' || v === undefined || v === null || v === false) continue;
      if (k === 'style' && v && typeof v === 'object') { out.push(` style="${esc(styleText(v))}"`); continue; }
      if (k === 'className') { out.push(` class="${esc(v)}"`); continue; }
      if (k === 'htmlFor') { out.push(` for="${esc(v)}"`); continue; }
      if (k === 'value') { out.push(` value="${esc(v)}"`); continue; }
      if (k === 'checked') { if (v) out.push(' checked'); continue; }
      if (v === true) { out.push(` ${k}`); continue; }
      out.push(` ${k}="${esc(v)}"`);
    }
    return out.join('');
  }
  function toHtml(node) {
    if (node == null || node === false || node === true) return '';
    if (typeof node === 'string' || typeof node === 'number') return esc(node);
    if (Array.isArray(node)) return node.map(toHtml).join('');
    const tag = String(node.type); const attrs = attrsOf(node.props);
    if (VOID.has(tag)) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${(node.children || []).map(toHtml).join('')}</${tag}>`;
  }
  async function shellHtml(state) {
    world.mode = 'ok';
    rt.reset();
    let tree = await rt.render(React.createElement(pages.Shell));
    await settle();
    const navBtn = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes('工具') && !norm(textOf(n)).includes('参数'))[0];
    if (!navBtn) throw new Error('找不到导航「工具」');
    navBtn.props.onClick(); await settle();
    tree = await rt.render(React.createElement(pages.Shell)); await settle();
    if (state === 'qq-hidden') {
      const qqTab = byAttr(tree, 'data-tools-system', 'qq')[0];
      if (!qqTab) throw new Error('找不到 QQ 系统 tab');
      await qqTab.props.onClick(); await settle();
      tree = await rt.render(React.createElement(pages.Shell)); await settle();
      const chk = findAll(tree, (n) => n.props && n.props['data-tools-show-hidden'])[0];
      if (!chk) throw new Error('找不到显示隐藏切换');
      chk.props.onChange({ target: { checked: true } }); await settle();
      tree = await rt.render(React.createElement(pages.Shell)); await settle();
    }
    return toHtml(tree);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s6-edge-'));
  if (!profile.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时 profile 越界');
  const metricScript = `<script>window.addEventListener('load',function(){setTimeout(function(){
  function parseColor(str){ if(!str) return null; var m=/rgba?\\(([^)]+)\\)/.exec(str); if(m){ var p=m[1].split(/[,\\s\\/]+/).filter(Boolean).map(Number); return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1}; } m=/color\\(srgb\\s+([^)]+)\\)/.exec(str); if(m){ var p=m[1].split(/[\\s\\/]+/).filter(Boolean).map(Number); return {r:p[0]*255,g:p[1]*255,b:p[2]*255,a:p.length>3?p[3]:1}; } return null; }
  function effBg(el){ var layers=[]; var cur=el; while(cur && cur.nodeType===1){ var c=parseColor(getComputedStyle(cur).backgroundColor); if(c && c.a>0) layers.push(c); if(c && c.a>=0.999) break; cur=cur.parentElement; } var base={r:255,g:255,b:255}; if(document.documentElement.getAttribute('style') && /dark/.test(document.body.getAttribute('data-ds-dark-theme')||'') ) base={r:20,g:20,b:20}; var b=base; for(var i=layers.length-1;i>=0;i--){ var l=layers[i]; b={r:l.r*l.a+b.r*(1-l.a), g:l.g*l.a+b.g*(1-l.a), b:l.b*l.a+b.b*(1-l.a)}; } return b; }
  function lum(c){ function f(v){ v=v/255; return v<=0.03928? v/12.92 : Math.pow((v+0.055)/1.055,2.4); } return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b); }
  function contrast(el){ if(!el) return null; var cs=getComputedStyle(el); var fg=parseColor(cs.color); if(!fg) return null; var bg=effBg(el); var L1=lum(fg), L2=lum(bg); var ratio=(Math.max(L1,L2)+0.05)/(Math.min(L1,L2)+0.05); return Math.round(ratio*100)/100; }
  function rect(el){ if(!el) return null; var r=el.getBoundingClientRect(); return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),w:Math.round(r.width),h:Math.round(r.height)}; }
  var de=document.documentElement,b=document.body,body=document.querySelector('.qbw-main .qbw-body');
  var m={vw:innerWidth,vh:innerHeight,overflowX:Math.max(de.scrollWidth-de.clientWidth,b.scrollWidth-de.clientWidth),bodyClientH:body?body.clientHeight:0,bodyScrollH:body?body.scrollHeight:0};
  var page=document.querySelector('.qbw-tools-page'); m.hasPage=!!page; m.pageScrollW=page?page.scrollWidth:0; m.pageClientW=page?page.clientWidth:0;
  if(page){
    var systems=page.querySelectorAll('[data-tools-system]'); m.systemCount=systems.length;
    var grid=page.querySelector('.qbw-tools-systems'); m.systemCols=getComputedStyle(grid).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length;
    m.systemRects=Array.prototype.slice.call(systems).map(function(t){var r=t.getBoundingClientRect();return {id:t.getAttribute('data-tools-system'),selected:t.getAttribute('aria-selected'),top:Math.round(r.top),left:Math.round(r.left),w:Math.round(r.width),h:Math.round(r.height)};});
    m.sceneCount=page.querySelectorAll('[data-tools-scene]').length; m.selectedScene=(page.querySelector('[data-tools-scene][aria-selected=true]')||{}).getAttribute?page.querySelector('[data-tools-scene][aria-selected=true]').getAttribute('data-tools-scene'):'';
    var card=page.querySelector('[data-tools-panel]'),he=card.querySelector('.qbw-tools-surface-head'),be=card.querySelector('.qbw-tools-surface-body');
    var cr=card.getBoundingClientRect(),hr=he.getBoundingClientRect();var ht=hr.top,ct=cr.top;var sc=0;be.scrollTop=240;sc=be.scrollTop;
    var headMove=Math.round(he.getBoundingClientRect().top-ht),cardMoved=Math.round(card.getBoundingClientRect().top-ct);be.scrollTop=0;
    m.card={sceneId:card.getAttribute('data-tools-scene-id'),profile:card.getAttribute('data-tools-profile'),w:Math.round(cr.width),h:Math.round(cr.height),headH:Math.round(hr.height),headMove:headMove,cardMoved:cardMoved,bodyClientH:be.clientHeight,bodyScrollH:be.scrollHeight,scrolledTo:sc,overflowY:getComputedStyle(be).overflowY,overflowX:getComputedStyle(be).overflowX};
    m.rows=page.querySelectorAll('[data-tools-tool]').length; m.visibleRows=page.querySelectorAll('[data-tools-tool][data-tools-visible="1"]').length; m.hiddenRows=page.querySelectorAll('[data-tools-tool][data-tools-visible="0"]').length;
    m.reasons=page.querySelectorAll('[data-reason]').length; m.badges=Array.prototype.slice.call(page.querySelectorAll('[data-tools-count]')).map(function(x){return x.textContent.trim();});
    var over=0,maxRowOver=0; Array.prototype.forEach.call(page.querySelectorAll('[data-tools-tool]'),function(x){ var o=x.scrollWidth-x.clientWidth; if(o>0) over++; if(o>maxRowOver) maxRowOver=o; }); m.rowOverflowCount=over; m.maxRowOverflow=maxRowOver;
    m.surfaceOverflowX=card.scrollWidth-card.clientWidth;
    m.contrast={
      title:contrast(page.querySelector('.qbw-tools-head h3')),
      sysSelected:contrast(page.querySelector('[data-tools-system][aria-selected=true] .qbw-tools-sys-name')),
      sysMeta:contrast(page.querySelector('[data-tools-system] .qbw-tools-sys-meta')),
      sysSub:contrast(page.querySelector('[data-tools-system] .qbw-tools-sys-sub')),
      cardTitle:contrast(page.querySelector('.qbw-tools-surface-title h4')),
      name:contrast(page.querySelector('[data-tools-visible="1"] b')),
      fullName:contrast(page.querySelector('[data-tools-visible="1"] code')),
      purpose:contrast(page.querySelector('[data-tools-visible="1"] .qbw-tools-purpose-text')),
      restart:contrast(page.querySelector('[data-tools-visible="1"] .qbw-tools-restart')),
      okBadge:contrast(page.querySelector('.qbw-tools-ok')),
      reasonBadge:contrast(page.querySelector('.qbw-tools-reason')),
      hiddenPurpose:contrast(page.querySelector('[data-tools-visible="0"] .qbw-tools-purpose-text')),
      hiddenName:contrast(page.querySelector('[data-tools-visible="0"] b')),
      foot:contrast(page.querySelector('.qbw-tools-surface-foot')),
      sceneMeta:contrast(page.querySelector('[data-tools-scene] .qbw-tools-scene-meta'))
    };
  }
  var pre=document.createElement('pre');pre.id='metrics';pre.style.display='none';pre.textContent=JSON.stringify(m);b.appendChild(pre);
},420);});</script>`;
  const runEdge = (inner, theme, w, hh, shotPath = '') => {
    const file = path.join(profile, `page-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"${theme === 'dark' ? ' style="color-scheme:dark"' : ''}><head><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--qbw-surface);overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body${theme === 'dark' ? ' data-ds-dark-theme' : ''}><div class="qbw-panel-host" style="height:100vh">${inner}</div>${metricScript}</body></html>`, 'utf8');
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--window-size=${w},${hh}`, '--virtual-time-budget=2600', '--dump-dom'];
    if (shotPath) args.push(`--screenshot=${shotPath}`);
    args.push('file:///' + file.replace(/\\/g, '/'));
    const res = spawnSync(EDGE, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 80 * 1024 * 1024 });
    try { fs.rmSync(file, { force: true }); } catch {}
    const mm = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(String(res.stdout || ''));
    if (!mm) return null;
    try { return JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch { return null; }
  };
  try {
    const htmlByState = {};
    for (const st of ['main', 'qq-hidden']) htmlByState[st] = await shellHtml(st);
    ok(htmlByState.main.includes('qbw-tools-page') && htmlByState.main.includes('data-tools-tool="mcp__genzai__home_inner_state"'), '整壳渲染：工具页选中主循环导出成功');
    ok(htmlByState['qq-hidden'].includes('data-tools-tool="mcp__genzai__qq_get_unread_messages"') && htmlByState['qq-hidden'].includes('data-reason="tool-profile-hidden:balanced"'), '整壳渲染：QQ + 显示隐藏导出成功');
    const report = [];
    const contrastMin = { light: 99, dark: 99 };
    for (const st of ['main', 'qq-hidden']) {
      for (const theme of ['light', 'dark']) {
        for (const [w, hh, expectCols] of [[1440, 1000, 6], [1100, 900, 3], [760, 1000, 2]]) {
          const tag = `工具页 ${st} ${theme} ${w}×${hh}`;
          const shot = SHOTS ? path.join(SHOTS, `${st}-${theme}-${w}x${hh}.png`) : '';
          const m = runEdge(htmlByState[st], theme, w, hh, shot);
          if (!m || !m.card) { ok(false, `${tag}：Edge 度量失败`); continue; }
          report.push({ tag, state: st, theme, w, hh, cols: m.systemCols, overflowX: m.overflowX, surfaceOverflowX: m.surfaceOverflowX, card: m.card, rows: m.rows, visibleRows: m.visibleRows, hiddenRows: m.hiddenRows, reasons: m.reasons, badges: m.badges, rowOverflowCount: m.rowOverflowCount, maxRowOverflow: m.maxRowOverflow, contrast: m.contrast, bodyClientH: m.bodyClientH, bodyScrollH: m.bodyScrollH });
          ok(m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1 && m.surfaceOverflowX <= 1 && m.rowOverflowCount === 0, `${tag}：无横向溢出（root ${m.overflowX} / page ${m.pageScrollW}/${m.pageClientW} / 行溢出 ${m.rowOverflowCount}）`);
          ok(m.systemCount === 6 && m.systemRects.every((t) => t.w > 0 && t.h > 0), `${tag}：六个系统 tab 都可见`);
          if (expectCols === 6) ok(m.systemCols === 6 && new Set(m.systemRects.map((t) => t.top)).size === 1 && new Set(m.systemRects.map((t) => t.w)).size === 1, `${tag}：六系统 6 列对称（cols=${m.systemCols}）`);
          else if (expectCols === 3) ok(m.systemCols === 3 && new Set(m.systemRects.map((t) => t.top)).size === 2 && new Set(m.systemRects.map((t) => t.w)).size === 1, `${tag}：六系统 3 列×2 行对称（cols=${m.systemCols}）`);
          else ok(m.systemCols === 2 && new Set(m.systemRects.map((t) => t.top)).size === 3 && new Set(m.systemRects.map((t) => t.w)).size === 1, `${tag}：六系统 2 列×3 行对称（cols=${m.systemCols}）`);
          ok(m.card.h > 0 && m.card.h <= 660 && m.card.headH > 0 && m.card.bodyClientH > 0 && m.card.overflowY === 'auto' && m.card.overflowX === 'hidden', `${tag}：固定高度卡片 + 卡身可滚（卡 ${m.card.h}px / 头 ${m.card.headH} / 身 ${m.card.bodyClientH}/${m.card.bodyScrollH}）`);
          ok(m.card.bodyScrollH > m.card.bodyClientH && m.card.scrolledTo > 0, `${tag}：工具清单确实卡内滚动（scrollHeight ${m.card.bodyScrollH} > client ${m.card.bodyClientH}，实测滚 ${m.card.scrolledTo}px）`);
          ok(m.card.headMove === 0 && m.card.cardMoved === 0, `${tag}：卡身滚动时卡头/卡片不动（headMove ${m.card.headMove} / cardMoved ${m.card.cardMoved}）`);
          if (st === 'main') ok(m.visibleRows === 26 && m.hiddenRows === 0 && m.rows === 26 && m.reasons === 0 && m.card.profile === 'main' && m.card.sceneId === 'main', `${tag}：默认只渲染 26 个将拿到工具、0 个隐藏行/原因`);
          else ok(m.card.profile === 'qq' && m.visibleRows === 47 && m.hiddenRows === 99 && m.reasons >= 99, `${tag}：QQ + 显示隐藏 → 47 可见 + 99 隐藏（原因徽标 ${m.reasons}）`);
          ok(m.badges.includes('将拿到 26') || m.badges.includes('将拿到 47'), `${tag}：计数徽标准确（${m.badges.join(' / ')}）`);
          for (const [key, val] of Object.entries(m.contrast || {})) {
            if (val == null) continue;
            if (st === 'main' && ['reasonBadge', 'hiddenPurpose', 'hiddenName'].includes(key)) continue;
            ok(val >= 4.5, `${tag}：对比度 ${key} ≥ 4.5（实际 ${val}:1）`);
            if (theme === 'light') contrastMin.light = Math.min(contrastMin.light, val);
            else contrastMin.dark = Math.min(contrastMin.dark, val);
          }
        }
      }
    }
    ok(contrastMin.light >= 4.5 && contrastMin.dark >= 4.5, `浅/深全部采样文本对比度最小值 ≥ 4.5（浅 ${contrastMin.light}:1 / 深 ${contrastMin.dark}:1）`);
    console.log(`  Edge 12 组：所有文本对比度最低 浅 ${contrastMin.light}:1 / 深 ${contrastMin.dark}:1；报告 ${report.length} 条`);
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify(report, null, 2));
  } catch (error) {
    ok(false, `Edge 度量异常：${error.message}`);
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s6-tools-ui：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.slice(0, 30).join('\n')); process.exit(1); }
process.exit(0);
