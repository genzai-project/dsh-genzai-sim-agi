#!/usr/bin/env node
// @domain ui
// @gate
/**
 * @file scripts/test-p77-s3-shell-ui.mjs
 * @role P77-S3 新门禁（桌面外壳与全站控件，离线；不连 DSH、不写真实 data/config/~/.dsh）：
 *   1) 左侧项目标志是原生 button.qbw-brand-mark：可点、可聚焦（Enter/Space 原生触发）、aria-label/title 齐全；
 *      有未保存草稿先走居中确认（askConfirm），取消绝不刷新/不丢草稿，确认才 reload；加载失败态同样可用。
 *      侧栏底部「重新读取」按钮已删除；页面自己的刷新走非破坏性 refreshStatus（不覆盖草稿）。
 *   2) 下栏常驻消息台：统一 ok/info/warn/error；可展开详情（原因/下一步/时间）；可带重试/去处理/刷新配置动作；
 *      错误/警告驻留（超过旧 4 秒仍不消失、不被 ok/info 条数上限挤掉），ok/info 只保留最近 8 条；
 *      aria-live（错误 assertive / 其余 polite）、role=log、每条可单独关闭；保存 warnings/notes 与全局读取失败都进消息台。
 *   3) 仅 dirty 时出现保存/撤销：桥接在跑=「保存并生效」主按钮 + ▾ 菜单里的「仅保存（不重启）」；
 *      桥接没跑=「保存」且没有次要入口（不假称生效）；撤销恢复上次保存快照（含额度草稿）并提示；
 *      保存失败/409 文案指向「左侧项目标志刷新」或页内「重新读取」，不再引用已删除的侧栏按钮；409 不自动套 stamps。
 *   4) 额度页自有保存按钮仍走 /token-budget POST（不被外壳保存改动误伤）；危险确认仍是居中弹窗（data-confirm-modal）。
 * 做法：与 test-p76fix-pages-ui 同款极小 React 运行时加载真实 lib/client.js；fetch 全内存 mock。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const appSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '17-app.js'), 'utf8');
const deskSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16y-msgdesk.js'), 'utf8');
const css = fs.readFileSync(path.join(PLUGIN, 'src-ui', 'console.css'), 'utf8');
const sameAccountSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16k-same-account.js'), 'utf8');
const wechatSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '09b-wechat.js'), 'utf8');
const biliSrc = fs.readFileSync(path.join(PLUGIN, 'src-ui', '10-bili.js'), 'utf8');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 320)}` : ''}`); } };
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// ── 极小 React 运行时（hooks + 依赖比较 + cleanup + 可重复渲染）──────────────────────
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let queue = []; let dirtyFlag = false;
  // 与 React 一致：同一位置换成另一种组件类型 = 卸载重建（hook 不串台；切页后旧页的 hook 不会被新页误用）。
  const typeIds = new WeakMap(); let nextTypeId = 0;
  const typeKey = (type) => { let id = typeIds.get(type); if (!id) { nextTypeId += 1; id = nextTypeId; typeIds.set(type, id); } return id; };
  class Component {
    constructor(props) { this.props = props ?? {}; this.state = {}; }
    setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; dirtyFlag = true; }
  }
  Component.prototype.isReactComponent = true;
  const useState = (init) => {
    const ctx = cursor; const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirtyFlag = true; } }];
  };
  const useRef = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; };
  const useCallback = (fn) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; };
  const useMemo = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null };
    return ctx.hooks[i].value;
  };
  const useEffectImpl = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (same) return;
    if (prev && typeof prev.cleanup === 'function') { try { prev.cleanup(); } catch {} }
    const entry = { deps: list ? [...list] : null, cleanup: null };
    ctx.hooks[i] = entry;
    queue.push(() => { try { const cleanup = fn(); if (typeof cleanup === 'function') entry.cleanup = cleanup; } catch (error) { failures.push(`effect 异常：${error.message}`); } });
  };
  const React = { Fragment: 'Fragment', Component, createElement: h, useState, useRef, useCallback, useMemo, useEffect: useEffectImpl, useLayoutEffect: useEffectImpl };
  const renderNode = (node, key) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, `${key}.${i}`));
    if (node.type === 'Fragment') return (node.children || []).map((n, i) => renderNode(n, `${key}.f${i}`));
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.isReactComponent) {
        const instance = new node.type({ ...node.props, children: node.children });
        return renderNode(instance.render(), `${key}/class`);
      }
      const typedKey = `${key}#${typeKey(node.type)}`;
      const hooks = hookMap.get(typedKey) || []; hookMap.set(typedKey, hooks);
      const prev = cursor; cursor = { i: 0, hooks };
      let out; try { out = node.type({ ...node.props, children: node.children && node.children.length ? node.children : node.props.children }); } finally { cursor = prev; }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((n, i) => renderNode(n, `${key}.${i}`)) };
  };
  const flush = async () => { for (let k = 0; k < 4; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } };
  async function render(vnode) {
    let tree = null;
    for (let pass = 0; pass < 24; pass += 1) {
      queue = []; dirtyFlag = false; tree = renderNode(vnode, 'root');
      const effects = queue.slice(); queue = [];
      for (const effect of effects) effect();
      await flush();
      if (!dirtyFlag) break;
    }
    return tree;
  }
  function reset() {
    for (const hooks of hookMap.values()) for (const entry of hooks) {
      if (entry && typeof entry === 'object' && typeof entry.cleanup === 'function') { try { entry.cleanup(); } catch {} }
    }
    hookMap.clear();
  }
  return { React, render, flush, reset };
}
const rt = createRuntime();
const React = rt.React;

// ── 树工具 ────────────────────────────────────────────────────────────────────────
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  for (const child of node.children || []) walk(child, fn);
}
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const hasClass = (node, name) => String(node && node.props && node.props.className || '').split(/\s+/).includes(name);
const byClass = (tree, name) => findAll(tree, (n) => hasClass(n, name));
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return '';
  return (node.children || []).map(textOf).join(' ');
}
const msgNodes = (tree) => byAttr(tree, 'data-msg-id');
const msgByLevel = (tree, level) => msgNodes(tree).filter((n) => n.props['data-msg-level'] === level);
const actionsRow = (tree) => byAttr(tree, 'data-msgdesk-actions');
const buttonByText = (tree, text) => findAll(tree, (n) => n.type === 'button' && norm(textOf(n)) === text);
const navButton = (tree, label) => findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes(label))[0];

// ── 浏览器替身（可派发 CustomEvent 的 window，供 askConfirm↔ConfirmHost 用）────────────
const styleTags = new Map();
const docListeners = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} },
  body: { style: {} },
  documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
  querySelector: () => null, querySelectorAll: () => [], hidden: false, activeElement: null,
  addEventListener: (type, fn) => { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); },
};
const winListeners = new Map();
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 900, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  __surfcoreToast: undefined,
  addEventListener: (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  dispatchEvent: (event) => { for (const fn of [...(winListeners.get(event.type) || [])]) fn(event); return true; },
};
const fakeIntervals = [];
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, (url, init) => fetchStub(url, init), { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, (fn, ms) => { fakeIntervals.push(ms); return fakeIntervals.length; }, () => {});
if (!windowStub.__factory) { console.error('❌ 没捕获到 ModuleLoader factory'); process.exit(1); }
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const pages = moduleExports.__pages ?? {};
const T = moduleExports.__test ?? {};

// ── 全内存 fetch mock ────────────────────────────────────────────────────────────────
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const world = {
  bridgeRunning: true, failBootstrap: false, configBehavior: '', budgetBehavior: '',
  saveWarnings: [], saveNotes: [], bridgeResult: null,
  bootstrapCalls: [], overviewCalls: 0, configPosts: [], budgetPosts: [], apiLog: [],
  server: null,
};
function resetWorld(options = {}) {
  world.bridgeRunning = options.bridgeRunning !== false;
  world.failBootstrap = options.failBootstrap === true;
  world.configBehavior = ''; world.budgetBehavior = '';
  world.saveWarnings = []; world.saveNotes = []; world.bridgeResult = null;
  world.bootstrapCalls = []; world.overviewCalls = 0; world.configPosts = []; world.budgetPosts = []; world.apiLog = [];
  world.server = {
    saveCount: 0,
    config: {
      qq: {
        sendDelayMs: 300, socialV2: { tools: {}, wake: {} }, allow: { groups: [], private: [] },
        subsystems: { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: false }, bili: { enabled: true }, work: { enabled: false }, paint: { enabled: false } },
        fishGuard: { enabled: true, maxFish: 5, bypassDirectAddress: true, blockSends: true },
      },
      bili: { owner: { mid: '12345' }, limits: {}, night: { windows: [] }, fishGuard: { enabled: true } },
      unified: { admin: { qq: '456', biliMid: '12345' }, memory: {}, persona: {}, platforms: {} },
      stamps: { qq: 'q1', bili: 'b1', unified: 'u1' },
    },
    budget: {
      ok: true, day: '2026-12-20', updatedAt: 1766200000000,
      limits: { main: { cny: 10, tokens: null }, qq: { cny: 5, tokens: null }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: null }, work: { cny: null, tokens: null }, paint: { cny: null, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 20, tokens: null } },
      usage: { main: { cost: 0.1, tokens: 1000 }, qq: { cost: 0.5, tokens: 1200 }, wechat: { cost: 0, tokens: 0 }, bili: { cost: 0.2, tokens: 300 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 }, total: { cost: 0.8, tokens: 2500 } },
      ratios: {}, blocked: {}, alertedToday: null, priceTable: { version: 'test' }, official: { pending: false },
    },
  };
}
function overviewFixture() {
  return {
    ok: true, version: '1.31.0', privacyPolicyVersion: 3,
    bridge: { running: world.bridgeRunning, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true }, wakeGuard: { conversations: [] } },
    bili: { available: true, enabled: true, briefChars: 1200 }, memory: { qqToBili: { enabled: true, chars: 100 }, paths: {} }, memoryV2: { short: 1, long: 2, critical: 3, categories: 4 },
    scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, platformStart: { qq: true, bili: true },
    updates: { pendingCount: 0, results: [], pending: [] }, launch: {}, alignment: { links: 0, candidates: 0 },
    mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '测试角色' },
    orchestrator: { enabled: false, ready: false, character: { id: 'c1', name: '测试角色' }, steps: [], platforms: [] },
    subsystems: {
      ok: true, switches: { main: true, qq: true, wechat: false, bili: true, work: false, paint: false },
      main: { running: true, error: '' }, qq: { running: world.bridgeRunning }, wechat: { bridgeRunning: world.bridgeRunning }, bili: { running: true }, work: { running: false, armed: true }, paint: { running: false, armed: true },
      fleet: { maxConcurrent: 3, foregroundId: 'c1', enabledCount: 1, currentId: 'c1', characters: [{ id: 'c1', name: '测试角色', enabled: true, isForeground: true, heartbeatMs: 300000, lastTickAt: 0, lastError: '', cost: { cny: 0.1, tokens: 1000 }, running: true, sessionId: 's1', contextTokens: 0, turnActive: false }] },
      work: { queueByOwner: [] }, paint: { queueByOwner: [] },
    },
    security: {}, paths: {}, files: {},
  };
}
const capBudgetFixture = { ok: true, budget: { schemaVersion: 1, currency: 'CNY', limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, paidAdapters: {} }, view: { limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, dayUsedMicros: 0, dayHeldMicros: 0, dayRemainingMicros: 20000000, monthUsedMicros: 0, monthHeldMicros: 0, monthRemainingMicros: 200000000, paused: false, pausedInfo: null, capsSet: true, paidEnabledCount: 0, dayKey: '2026-12-20', monthKey: '2026-12' } };
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  let body = {}; try { body = init.body ? JSON.parse(String(init.body)) : {}; } catch {}
  world.apiLog.push({ url: u, method, body });
  if (u.includes('/bootstrap')) {
    const force = u.includes('refresh=1'); world.bootstrapCalls.push(force);
    if (world.failBootstrap) return mkResp({ ok: false, code: 'DSH_DOWN', error: 'DSH 暂不可达', hint: '检查 DSH 是否仍在运行' }, 503);
    return mkResp({ ok: true, checkedAt: '2026-12-20T07:00:00Z', errors: [], overview: overviewFixture(), config: clone(world.server.config), budget: clone(world.server.budget), processes: { rows: {}, counts: {} } });
  }
  if (u.includes('/config/defaults')) return mkResp({ ok: true });
  if (u.includes('/characters')) return mkResp({ characters: [{ id: 'c1', name: '测试角色', enabled: true, current: true }] });
  if (u.includes('/character-profile')) return mkResp({ characters: [] });
  if (u.includes('/config')) {
    if (method === 'GET') return mkResp(clone(world.server.config));
    world.configPosts.push(body);
    // 页面自己的局部保存（如概览「角色之家上下文」直接 POST /config 不带 baseStamp/unified）：只回 ok，不改外壳快照。
    if (body.baseStamp === undefined && body.unified === undefined) return mkResp({ ok: true });
    if (world.configBehavior === 'stale') return mkResp({ ok: false, code: 'CONFIG_STALE', error: '配置已被别处修改', hint: '请重新读取配置', stamps: { qq: 'q-conflict', bili: 'b-conflict', unified: 'u-conflict' } }, 409);
    if (world.configBehavior === 'error') return mkResp({ ok: false, code: 'DISK_WRITE_FAILED', error: '磁盘写入失败', hint: '检查磁盘空间后重试' }, 500);
    world.server.saveCount += 1;
    world.server.config = { qq: clone(body.qq), bili: clone(body.bili), unified: clone(body.unified), stamps: { qq: `q-${world.server.saveCount + 1}`, bili: `b-${world.server.saveCount + 1}`, unified: `u-${world.server.saveCount + 1}` } };
    const res = { ok: true, qq: clone(body.qq), bili: clone(body.bili), unified: clone(body.unified), stamps: clone(world.server.config.stamps), warnings: [...world.saveWarnings], notes: [...world.saveNotes], sessionsReset: false };
    if (body.restartBridge === true || body.resetSessions === true) res.bridge = world.bridgeResult ? clone(world.bridgeResult) : (body.restartBridge === true ? { ok: true, restarted: true } : { ok: true, skipped: 'not-running' });
    return mkResp(res);
  }
  if (u.includes('/token-budget-history')) return mkResp({ ok: true, retentionDays: 90, firstDay: '2026-12-01', today: '2026-12-20', days: [], reports: null });
  if (u.includes('/token-budget')) {
    if (method === 'POST') {
      world.budgetPosts.push(body);
      if (world.budgetBehavior === 'error') return mkResp({ ok: false, error: '额度写入失败' }, 500);
      world.server.budget = { ...world.server.budget, limits: clone(body.limits) };
    }
    return mkResp(clone(world.server.budget));
  }
  if (u.includes('/overview')) {
    world.overviewCalls += 1;
    if (world.failOverview === true) return mkResp({ ok: false, error: '概览暂不可读' }, 503);
    return mkResp(overviewFixture());
  }
  if (u.includes('/token-keys')) return mkResp({ ok: true, supported: true, systems: {}, routes: { applied: true, needsRestart: false }, accountNote: '' });
  if (u.includes('/capabilities/status')) return mkResp({ ok: true, adapters: [] });
  if (u.includes('/capabilities/budget')) return mkResp(capBudgetFixture);
  if (u.includes('/capabilities/ledger')) return mkResp({ ok: true, total: 0, events: [] });
  if (u.includes('/fish-guard/qq')) return mkResp({ ok: true, items: [], today: 0 });
  if (u.includes('/bili/fish-guard')) return mkResp({ ok: true, fishGuard: { records: [], today: '2026-12-20', checkCount: 0 } });
  return mkResp({ ok: true });
}

const Shell = () => rt.render(h(pages.Shell));
async function boot(options) { rt.reset(); resetWorld(options); return Shell(); }
async function clickNav(tree, label) { const b = navButton(tree, label); if (!b) throw new Error(`找不到导航：${label}`); await b.props.onClick(); return Shell(); }
function quotaInputs(tree) { return findAll(tree, (n) => n.type === 'input' && /¥8 \/ 8元/.test(String(n.props.placeholder || '')) && !n.props.disabled); }
async function makeQuotaDraft(tree, value = '12') {
  const inputs = quotaInputs(tree);
  if (!inputs.length) throw new Error('找不到额度输入框');
  inputs[0].props.onChange({ target: { value } });
  return Shell();
}

// ══ A. 源码/静态契约 ═════════════════════════════════════════════════════════════════
{
  ok(/h\("button", \{[\s\S]{0,320}className: "qbw-brand-mark"[\s\S]{0,200}"data-brand-refresh": "1"/.test(appSrc), '左侧品牌标记是原生 button.qbw-brand-mark（data-brand-refresh）');
  ok(appSrc.includes('type: "button",\n        className: "qbw-brand-mark"') && appSrc.includes('"aria-label": "重新读取配置并刷新"') && appSrc.includes('title: refreshing'), '品牌按钮有 type=button / aria-label / title（含刷新中/有草稿提示）');
  ok(!/h\("div", \{ className: "qbw-brand-mark" \}, "AG"\)/.test(appSrc) && !appSrc.includes('h("div", { className: "qbw-brand-mark" }'), '品牌标记不再是不可点的 div');
  ok(appSrc.includes('const confirmed = await askConfirm({') && appSrc.includes('confirmText: globalDraft ? "丢弃改动并刷新" : "继续刷新"') && appSrc.includes('if (!confirmed) return false;') && appSrc.includes('danger: true'), '有未保存草稿时先 askConfirm 居中确认（danger），取消直接返回');
  ok(!appSrc.includes('onClick: reload, disabled: !!busy') && !/h\(Btn, \{[^}]*busy \? "刷新中…" : "重新读取"/.test(appSrc), '侧栏底部独立的「重新读取」按钮已删除');
  ok(appSrc.includes('const refreshStatus = useCallback(async () => { await loadBootstrap(true); }, [loadBootstrap]);') && appSrc.includes('if (mayApplyConfig) { applyConfigSnapshot(r.config); configApplied = true; }') && appSrc.includes('const mayApplyConfig = Boolean(r.config) && (discard || (!dirtyRef.current && !pageDirtyRef.current));'), '页内刷新走非破坏性 refreshStatus：只有无草稿或已确认丢弃时才应用配置快照');
  ok(!appSrc.includes('setErr(') && !appSrc.includes('setWarnings(') && !appSrc.includes('setNotes(') && !appSrc.includes('setToastText') && !appSrc.includes('className: "qbw-toast"'), '旧 err/warnings/notes/toast 状态与浮动 toast 已从外壳移除');
  ok(!appSrc.includes('setTimeout(() => setToastText'), '旧 4 秒自动消失逻辑已删除');
  ok(!appSrc.includes('请点「重新读取」后再改') && appSrc.includes('请点左侧项目标志刷新配置') && appSrc.includes('用那一页自己的「重新读取」'), '409 文案指向左侧项目标志刷新 / 页内重新读取，不再引用已删除的侧栏按钮');
  ok(deskSrc.includes('MSGDESK_KEEP_TRANSIENT = 8') && deskSrc.includes('if (m.level === "error" || m.level === "warn") return true;'), '消息台：ok/info 只保留最近 8 条；warn/error 不被上限挤掉');
  ok(deskSrc.includes('"data-msg-level": level') && deskSrc.includes('role: level === "error" ? "alert" : undefined') && deskSrc.includes('"aria-live": "assertive"') && deskSrc.includes('"aria-live": "polite"') && deskSrc.includes('role: "log"'), '消息台有无障碍语义：data-msg-level / error=role alert / aria-live assertive+polite / role=log');
  ok(deskSrc.includes('h("details", { className: "qbw-msg-details" }') && deskSrc.includes('h("summary", null, "详情")') && deskSrc.includes('"原因："') && deskSrc.includes('"下一步："') && deskSrc.includes('"时间："'), '每条消息可展开详情：原因 / 下一步 / 时间');
  ok(deskSrc.includes('const label = MSGDESK_LABEL[level];') && deskSrc.includes('关闭${label}消息：${m.text}'), '每条消息有关闭按钮 + aria-label');
  ok(deskSrc.includes('const primaryLabel = saving ? "保存中…" : bridgeRunning ? "保存并生效" : "保存";') && deskSrc.includes('h("b", null, "仅保存（不重启）")') && /bridgeRunning \? \[/.test(deskSrc), '保存：桥接在跑=保存并生效 + 次要菜单「仅保存（不重启）」；桥接没跑=保存且无次要入口');
  ok(deskSrc.includes('dirty\n          ? h("div", { className: "qbw-msgdesk-actions", "data-msgdesk-actions": "1" }'), '保存/撤销只随 dirty 渲染（data-msgdesk-actions）');
  ok(css.includes('.qbw-v3 .qbw-msgdesk{flex:0 0 auto;position:relative;z-index:6') && css.includes('overflow-y:auto;overflow-x:hidden') && /\.qbw-msgdesk-list\{[^}]*max-height:clamp\(/.test(css), 'CSS：消息台固定在底部 flex 栏，列表限高可滚动');
  ok(!/\.qbw-toast\{/.test(css) && css.includes('.qbw-modal-backdrop{position:fixed;inset:0;z-index:9999'), '旧浮动 toast 样式已删除；居中弹窗 z-index 仍高于消息台');
  ok(biliSrc.includes('document.querySelector(".qbw-msgdesk")') && biliSrc.includes('window.ResizeObserver') && biliSrc.includes('footerResizeObserver'), 'B站抽屉底部让位跟随消息台高度（ResizeObserver，浮层不挡消息台）');
  ok(wechatSrc.includes('// P77-S3：这里原有的第二个「重新读取」') && wechatSrc.includes('h(PlatformHeader, { platform: "wechat", cfg, set, overview, busy, refreshing: ovLoading, onRefresh: refreshAll, refreshLabel: "刷新状态" })') && !/onClick: \(\) => \{ if \(typeof reload === "function"\) void reload\(\); \}/.test(wechatSrc), '微信页头重复的全局「重新读取」已移除：统一 PlatformHeader 上的刷新只走本页 refreshAll（只重读本页数据、不覆盖草稿）');
  // P77-S5 收口：页内不再有自己的保存按钮（统一用下方消息台主按钮）；页面只显示保存状态与桥接运行态语义。
  ok(sameAccountSrc.includes('const bridgeState = bridgeRunning ? "running" : (bridgeAlive ? "unreachable" : "down");') && sameAccountSrc.includes('下方消息台的保存按钮提交') && sameAccountSrc.includes('下次保存并生效会重启桥接') && sameAccountSrc.includes('桥接未连接，保存只写配置不启动它') && !sameAccountSrc.includes('onSave?.('), '同类保护页保存状态：跟随桥接三态，页内无第二个保存入口');
}

// ══ B. 消息台纯函数 ═════════════════════════════════════════════════════════════════
{
  const c1 = T.classifyShellNotice('✓ 已保存');
  ok(c1.level === 'ok' && c1.text === '已保存', '分级：✓ → ok 且去掉符号');
  const c2 = T.classifyShellNotice('✗ 保存失败：磁盘满');
  ok(c2.level === 'error' && c2.text === '保存失败：磁盘满', '分级：✗ → error');
  const c3 = T.classifyShellNotice('⚠️ 桥接重启失败：超时');
  ok(c3.level === 'error' && c3.text === '桥接重启失败：超时', '分级：⚠ 且含失败 → error');
  const c4 = T.classifyShellNotice('⚠️ 请检查名称');
  ok(c4.level === 'warn', '分级：⚠ 不含失败词 → warn');
  const c5 = T.classifyShellNotice('普通提示');
  ok(c5.level === 'info' && c5.text === '普通提示', '分级：无前缀 → info');
  const c6 = T.classifyShellNotice('已被处理', { level: 'ok' });
  ok(c6.level === 'ok', '显式 level 优先');
  ok(T.classifyShellNotice('   ') === null, '空消息不入消息台');

  const mk = (level, text, opts = {}) => T.makeConsoleMessage(level, text, { at: 1766200000000, ...opts });
  let list = [];
  for (let i = 0; i < 12; i += 1) list = T.mergeConsoleMessage(list, mk('ok', `成功 ${i}`));
  const oks = list.filter((m) => m.level === 'ok');
  ok(oks.length === 8, 'ok/info 只保留最近 8 条', oks.length);
  ok(list[0].text === '成功 11' && !list.some((m) => m.text === '成功 0' || m.text === '成功 3'), '被挤掉的是最早的 ok/info，最新在最上面');
  for (let i = 0; i < 15; i += 1) list = T.mergeConsoleMessage(list, mk('ok', `后续 ${i}`));
  list = T.mergeConsoleMessage(list, mk('error', '读取失败：超时', { source: 'load:bootstrap', detail: 'HTTP 503' }));
  for (let i = 0; i < 20; i += 1) list = T.mergeConsoleMessage(list, mk('info', `信息 ${i}`));
  const errs = list.filter((m) => m.level === 'error');
  ok(errs.length === 1 && errs[0].text === '读取失败：超时', 'error 永不被 ok/info 条数上限挤掉');
  ok(list.filter((m) => m.level === 'ok' || m.level === 'info').length === 8, '大量 ok/info 涌入后瞬时消息仍只留 8 条');
  let dedup = T.mergeConsoleMessage(errs, mk('error', '读取失败：超时', { source: 'load:bootstrap', detail: 'HTTP 503' }));
  ok(dedup.filter((m) => m.level === 'error').length === 1 && dedup[0].count === 2, '同一条错误重复出现只留一条并累计次数');
  dedup = T.mergeConsoleMessage(dedup, mk('error', '读取失败：HTTP 500', { source: 'load:bootstrap' }));
  ok(dedup.filter((m) => m.level === 'error').length === 1 && dedup[0].text === '读取失败：HTTP 500', '同一来源的新错误替代旧错误（不堆积）');
  let warns = T.mergeConsoleMessage([], mk('warn', '白名单里有无效项', { source: 'save:warn:0' }));
  warns = T.mergeConsoleMessage(warns, mk('warn', '语音路由未配置', { source: 'save:warn:1' }));
  warns = T.mergeConsoleMessage(warns, mk('error', '另一件失败', { source: 'other' }));
  ok(warns.filter((m) => m.level === 'warn').length === 2 && warns.filter((m) => m.level === 'error').length === 1, '多条不同警告都保留；其他来源错误不被覆盖');
  const cleared = T.clearConsoleSource(warns, 'save');
  ok(cleared.length === 1 && cleared[0].source === 'other', 'clearConsoleSource("save") 只清 save 前缀来源，不清别的错误');
  let replaced = T.mergeConsoleMessage(warns, mk('ok', '已保存', { source: 'save:warn:0', clears: true }));
  ok(replaced.some((m) => m.text === '已保存') && replaced.filter((m) => m.level === 'warn').length === 1 && replaced.filter((m) => m.level === 'warn')[0].source === 'save:warn:1', 'clears=true 的成功消息只收尾同来源旧警告，其他警告/错误仍在');
  replaced = T.clearConsoleSource(replaced, 'save');
  ok(replaced.filter((m) => m.level === 'warn').length === 0 && replaced.filter((m) => m.level === 'error').length === 1, '清 save 前缀可以一次收尾整批保存警告（含成功/信息），不误伤其他来源');
  let actions = T.mergeConsoleMessage([], mk('error', '保存失败', { actions: [{ label: '重试保存', onClick: () => {} }, { label: '', onClick: () => {} }, { label: '坏动作' }] }));
  ok(actions[0].actions.length === 1 && actions[0].actions[0].label === '重试保存', '动作按钮只接受带 label + onClick 的有效项');
  ok(T.messageDeskSummary([mk('error', 'e'), mk('warn', 'w'), mk('ok', 'o'), mk('info', 'i')]) === '1 条错误 · 1 条警告 · 2 条提示', '摘要计数按级别汇总');
  ok(T.messageDeskSummary([]) === '暂无消息', '空态摘要');
}

// ══ C. 初始态 / 消息台常驻 / 品牌入口 / 加载失败重试 ═══════════════════════════════════
{
  let tree = await boot();
  ok(tree !== null && findByClassText(tree, 'qbw-msgdesk', '消息台'), '初始渲染：下栏常驻消息台（含标题「消息台」）');
  ok(actionsRow(tree).length === 0 && buttonByText(tree, '撤销改动').length === 0 && buttonByText(tree, '保存并生效').length === 0 && buttonByText(tree, '保存').length === 0, '无草稿时不渲染保存/撤销按钮（不再常驻禁用占位）');
  ok(byAttr(tree, 'data-msgdesk-state', 'saved').length === 1 && /已保存/.test(norm(textOf(byAttr(tree, 'data-msgdesk-state', 'saved')[0]))), '无草稿时消息台显示「已保存」轻量状态');
  ok(byClass(tree, 'qbw-sidebar-foot').length === 1 && findAll(byClass(tree, 'qbw-sidebar-foot')[0], (n) => n.type === 'button').length === 0, '侧栏底部只有说明，没有任何「重新读取」按钮');
  ok(/所有改动都已保存/.test(textOf(tree)) && byClass(tree, 'qbw-brand-sub').some((n) => /已保存/.test(textOf(n))), '侧栏副标题与底部保留已保存说明');
  const brand = byAttr(tree, 'data-brand-refresh');
  ok(brand.length === 1 && brand[0].type === 'button' && brand[0].props.type === 'button', '左侧品牌标记是原生 button（Enter/Space 由原生按钮触发）');
  ok(brand[0].props['aria-label'] === '重新读取配置并刷新' && /重新读取配置并刷新/.test(String(brand[0].props.title)) && hasClass(brand[0], 'qbw-brand-mark'), '品牌刷新按钮有 aria-label/title，并保留 .qbw-brand-mark 热区类名（S10 换 LOGO 沿用）');
  ok(!String(brand[0].props.title).includes('先确认'), '无草稿时 title 不提示要确认');
  // 无草稿点 LOGO：不弹确认，直接刷新并给出成功消息
  const before = world.bootstrapCalls.length;
  brand[0].props.onClick(); tree = await Shell();
  ok(world.bootstrapCalls.length === before + 1 && world.bootstrapCalls[world.bootstrapCalls.length - 1] === true, '无草稿点 LOGO：请求 /bootstrap?refresh=1');
  ok(byAttr(tree, 'data-confirm-modal').length === 0, '无草稿点 LOGO：不弹确认');
  const refreshOk = msgByLevel(tree, 'ok').filter((n) => /已重新读取配置与状态/.test(textOf(n)));
  ok(refreshOk.length === 1, '点 LOGO 刷新成功后消息台出现 ok 级「已重新读取配置与状态」');
  ok(byAttr(tree, 'data-msgdesk-live', 'polite').length === 1 && /已重新读取配置与状态/.test(textOf(byAttr(tree, 'data-msgdesk-live', 'polite')[0])), 'aria-live=polite 播报最新 ok 消息');
  ok(byClass(tree, 'qbw-msgdesk-clear').length === 1, '有消息时提供「清空」按钮');
  byClass(tree, 'qbw-msgdesk-clear')[0].props.onClick(); tree = await Shell();
  ok(msgNodes(tree).length === 0 && /会留在这里/.test(textOf(byClass(tree, 'qbw-msgdesk-empty')[0] || '')) && /暂无消息/.test(textOf(byClass(tree, 'qbw-msgdesk-summary')[0] || '')), '点「清空」后消息列表清空回空态（摘要显示暂无消息，空态只说明用途）');

  // 初始加载失败：消息台驻留 error + 重试动作；加载态 LOGO 仍可用
  tree = await boot({ failBootstrap: true });
  const bootErr = msgByLevel(tree, 'error');
  ok(bootErr.length === 1 && /读取状态失败：DSH 暂不可达/.test(textOf(bootErr[0])), '首次读取失败：错误进消息台（error 级），不是 body 顶部红字');
  ok(/详情/.test(textOf(bootErr[0])) && byAttr(bootErr[0], 'data-msg-id').length === 1, '失败消息在消息台里可展开详情');
  const retryBtn = findAll(bootErr[0], (n) => n.type === 'button' && /重试/.test(textOf(n)))[0];
  ok(Boolean(retryBtn) && byAttr(tree, 'data-brand-refresh').length === 1, '加载失败态：LOGO 刷新按钮仍在，错误消息带「重试」动作');
  ok(/配置还没有读到/.test(textOf(tree)), '加载失败态正文提示去看下方消息台');
  world.failBootstrap = false; retryBtn.props.onClick(); tree = await Shell();
  ok(msgByLevel(tree, 'error').length === 0 && byClass(tree, 'qbw-msgdesk-list')[0] && byAttr(tree, 'data-msgdesk-state', 'saved').length === 1, '点「重试」重新读取成功：错误被成功收尾、外壳恢复可编辑');
  ok(navButton(tree, '用量与额度') !== undefined && byClass(tree, 'qbw-topbar-title').length === 1, '重试成功后进入正常外壳（导航 + 顶栏）');
}

function findByClassText(tree, cls, text) { return byClass(tree, cls).some((n) => norm(textOf(n)).includes(text)); }

// ══ D. 额度草稿：只 dirty 才出保存/撤销；主按钮/次要菜单/撤销 ═════════════════════════════
{
  let tree = await boot();
  tree = await clickNav(tree, '用量与额度');
  ok(byClass(tree, 'qbw-token-page').length === 1 && quotaInputs(tree).length >= 2, '进入用量与额度页（页面自有额度输入在，页面自有保存按钮不受外壳影响）');
  ok(buttonByText(tree, '保存这张卡').length >= 1 && buttonByText(tree, '保存总额').length >= 1, '额度页自有「保存这张卡 / 保存总额」按钮仍在');
  ok(actionsRow(tree).length === 0, '额度未改：外壳无保存/撤销行');

  const originalFirst = String(quotaInputs(tree)[0].props.value);
  tree = await makeQuotaDraft(tree, '12');
  ok(actionsRow(tree).length === 1, '改额度草稿：外壳出现保存/撤销行');
  ok(buttonByText(tree, '撤销改动').length === 1 && buttonByText(tree, '保存并生效').length === 1, '桥接在跑：显示「撤销改动」+ 主按钮「保存并生效」');
  ok(buttonByText(tree, '仅保存（不重启）').length === 0 && byClass(tree, 'qbw-save-caret').length === 1 && byClass(tree, 'qbw-save-caret')[0].props['aria-haspopup'] === 'menu' && byClass(tree, 'qbw-save-caret')[0].props['aria-expanded'] === 'false', '「仅保存（不重启）」不占独立按钮：收在主按钮右侧 ▾（aria-haspopup=menu, 初始收起）');
  ok(/有未保存改动/.test(textOf(byClass(tree, 'qbw-msgdesk-state')[0])) && /有改动未保存/.test(textOf(byClass(tree, 'qbw-brand-sub')[0])), '草稿状态在消息台与侧栏副标题都显示');
  ok(!/✓|⚠️/.test(textOf(byClass(tree, 'qbw-msgdesk-actions')[0])), '保存行不重复堆状态文案（只在消息台头部与侧栏显示）');
  // 打开次要菜单
  byClass(tree, 'qbw-save-caret')[0].props.onClick(); tree = await Shell();
  ok(byClass(tree, 'qbw-save-menu').length === 1 && byAttr(tree, 'role', 'menu').length === 1, '点 ▾ 打开 role=menu 的次要保存菜单');
  const onlyBtn = findAll(tree, (n) => n.type === 'button' && n.props.role === 'menuitem' && /仅保存（不重启）/.test(textOf(n)))[0];
  ok(Boolean(onlyBtn) && /只写配置文件；QQ\/微信等侧要下次重启桥接后才生效/.test(textOf(onlyBtn)), '菜单项写明「仅保存（不重启）」与生效时机');
  ok(byClass(tree, 'qbw-save-caret')[0].props['aria-expanded'] === 'true', '菜单打开时 aria-expanded=true');
  // 再点 ▾ 收起
  byClass(tree, 'qbw-save-caret')[0].props.onClick(); tree = await Shell();
  ok(byClass(tree, 'qbw-save-menu').length === 0, '再点 ▾ 收起菜单');
  // 撤销：恢复上次保存快照（含额度草稿），不发任何写请求，提示 ok
  const postsBefore = world.configPosts.length + world.budgetPosts.length;
  buttonByText(tree, '撤销改动')[0].props.onClick(); tree = await Shell();
  const restoredValues = quotaInputs(tree).slice(0, 3).map((n) => String(n.props.value));
  ok(actionsRow(tree).length === 0 && buttonByText(tree, '保存并生效').length === 0 && buttonByText(tree, '撤销改动').length === 0, '撤销后 dirty=false：保存/撤销行整行消失');
  ok(world.configPosts.length + world.budgetPosts.length === postsBefore, '撤销只恢复本地快照：不 POST /config、不 POST /token-budget');
  ok(originalFirst !== '12' && restoredValues[0] === originalFirst && restoredValues[0] === String(world.server.budget.limits.total.cny), '撤销恢复额度输入为上次保存值（含总额度草稿）', `${restoredValues[0]} vs ${originalFirst}`);
  const undoOk = msgByLevel(tree, 'ok').filter((n) => /已撤销未保存的改动/.test(textOf(n)));
  ok(undoOk.length === 1 && /已恢复到上次保存的配置快照（含额度草稿）/.test(textOf(undoOk[0])), '撤销后在消息台提示「已撤销未保存的改动」（ok 级，带恢复说明）');
}

// ══ E. 保存两路径 + 失败/重试/警告/409/桥接重启失败 ════════════════════════════════════
{
  let tree = await boot();
  // 先造一个配置草稿（同类保护页开关），让每次保存同时包含配置草稿与额度草稿。
  tree = await clickNav(tree, '同类保护');
  const cfgBox = () => findAll(byClass(tree, 'qbw-same-params')[0], (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props.disabled)[0];
  let box = cfgBox(); box.props.onChange({ target: { checked: !box.props.checked } }); tree = await Shell();
  tree = await clickNav(tree, '用量与额度');
  ok(actionsRow(tree).length === 1 && buttonByText(tree, '保存并生效').length === 1, '切到额度页：已有配置草稿 → 保存行仍在（dirty 跨页保留）');

  // 主路径：桥接在跑 → 保存并生效 = save(true)
  tree = await makeQuotaDraft(tree, '12');
  buttonByText(tree, '保存并生效')[0].props.onClick(); tree = await Shell();
  ok(world.budgetPosts.length === 1 && world.budgetPosts[0].limits.total.cny === 12, '保存并生效：先把 dirty 额度草稿 POST /token-budget');
  ok(world.configPosts.length === 1 && world.configPosts[0].restartBridge === true && world.configPosts[0].baseStamp?.qq !== undefined, '保存并生效：POST /config 带 restartBridge=true 与 baseStamp');
  ok(actionsRow(tree).length === 0 && dirtyNote(tree) === 'saved', '保存成功后 dirty 归零，保存/撤销行消失');
  const savedOk = msgByLevel(tree, 'ok').filter((n) => /已保存/.test(textOf(n)));
  ok(savedOk.length === 1 && /token 额度即时生效/.test(textOf(savedOk[0])) && /桥接已重启/.test(textOf(savedOk[0])), '保存成功进消息台：含额度即时生效与桥接已重启说明');
  ok(/已按「保存并生效」写入配置/.test(textOf(savedOk[0])), '成功消息详情写明保存方式（保存并生效）');

  // 次要路径：仅保存（不重启）= save(false)
  tree = await makeQuotaDraft(tree, '13');
  byClass(tree, 'qbw-save-caret')[0].props.onClick(); tree = await Shell();
  const only = findAll(tree, (n) => n.type === 'button' && n.props.role === 'menuitem')[0];
  only.props.onClick(); tree = await Shell();
  ok(world.configPosts.length === 2 && world.configPosts[1].restartBridge === false, '仅保存（不重启）：POST /config 带 restartBridge=false');
  ok(world.budgetPosts.length === 2 && world.budgetPosts[1].limits.total.cny === 13, '仅保存（不重启）也保存 dirty 额度草稿');
  const savedOnly = msgByLevel(tree, 'ok').filter((n) => /已保存/.test(textOf(n)));
  ok(savedOnly.length === 1 && /仅保存，没有重启桥接/.test(textOf(savedOnly[0])) && !/桥接已重启/.test(textOf(savedOnly[0])), '仅保存成功的消息写明没有重启桥接');

  // 失败 → error 驻留（等过旧 4 秒）+ 重试动作 + 未保存的配置草稿仍在；重试成功收尾
  tree = await clickNav(tree, '同类保护');
  box = cfgBox(); box.props.onChange({ target: { checked: !box.props.checked } }); tree = await Shell();
  tree = await clickNav(tree, '用量与额度');
  tree = await makeQuotaDraft(tree, '14');
  world.saveWarnings = ['白名单：有一条无效项已忽略']; world.saveNotes = ['B站配置已保存；生物钟每轮重读配置，下一轮即生效。'];
  world.configBehavior = 'error';
  buttonByText(tree, '保存并生效')[0].props.onClick(); tree = await Shell();
  const failMsg = msgByLevel(tree, 'error');
  ok(failMsg.length === 1 && /保存失败：磁盘写入失败/.test(textOf(failMsg[0])), '保存失败进消息台（error 级，正文含原因）');
  ok(/检查磁盘空间后重试/.test(textOf(failMsg[0])) && /改动仍在浏览器里/.test(textOf(failMsg[0])), '失败消息详情含服务端 hint 与下一步，草稿未丢的说明');
  ok(actionsRow(tree).length === 1 && quotaInputs(tree)[0].props.value === '14', '保存失败后未保存的草稿仍在（dirty 行仍在、输入值保持 14）');
  ok(msgByLevel(tree, 'warn').length === 0 && msgByLevel(tree, 'info').filter((n) => /生物钟/.test(textOf(n))).length === 0, '失败的保存不会把上一次/本次的 warnings/notes 冒充成功提示');
  ok(byAttr(tree, 'data-msgdesk-live', 'assertive').length === 1 && /错误：保存失败：磁盘写入失败/.test(textOf(byAttr(tree, 'data-msgdesk-live', 'assertive')[0])), 'aria-live=assertive 播报最新错误');
  await new Promise((r) => setTimeout(r, 4200));
  tree = await Shell();
  ok(msgByLevel(tree, 'error').some((n) => /保存失败：磁盘写入失败/.test(textOf(n))), '错误驻留：超过旧 toast 的 4 秒仍不消失');
  world.configBehavior = '';
  const retrySave = findAll(tree, (n) => n.type === 'button' && /重试保存/.test(textOf(n)))[0];
  ok(Boolean(retrySave), '失败消息带「重试保存」动作按钮');
  retrySave.props.onClick(); tree = await Shell();
  ok(msgByLevel(tree, 'error').length === 0, '点「重试保存」成功：旧保存错误被收尾移除');
  ok(actionsRow(tree).length === 0 && world.configPosts[world.configPosts.length - 1].restartBridge === true, '重试保存按原保存方式（保存并生效）执行并用最新草稿写盘');
  const warnMsgs = msgByLevel(tree, 'warn');
  ok(warnMsgs.length === 1 && /白名单：有一条无效项已忽略/.test(textOf(warnMsgs[0])) && /保存配置后服务端返回的提示/.test(textOf(warnMsgs[0])), '保存返回的 warnings 逐条进消息台（warn 级，驻留可关）');
  const noteMsgs = msgByLevel(tree, 'info').filter((n) => /生物钟每轮重读配置/.test(textOf(n)));
  ok(noteMsgs.length === 1, '保存返回的 notes 进消息台（info 级）');
  ok(msgByLevel(tree, 'ok').some((n) => /已保存/.test(textOf(n))), '保存成功消息与警告/信息并存（不再挤在 body 顶部）');
  findAll(warnMsgs[0], (n) => n.type === 'button' && hasClass(n, 'qbw-msg-close'))[0].props.onClick(); tree = await Shell();
  ok(msgByLevel(tree, 'warn').length === 0 && msgByLevel(tree, 'info').length === 1, '警告可单独关闭；信息消息不受影响');
  byClass(tree, 'qbw-msgdesk-clear')[0].props.onClick(); tree = await Shell();
  ok(msgNodes(tree).length === 0, '「清空」关闭消息台全部消息');

  // 桥接重启失败：error 级 + 去开关页动作；同名 warning 不重复刷
  world.bridgeResult = { ok: false, error: '重启超时' };
  world.saveWarnings = ['桥接重启失败：重启超时', '语音路由未配置'];
  tree = await makeQuotaDraft(tree, '15');
  buttonByText(tree, '保存并生效')[0].props.onClick(); tree = await Shell();
  const bridgeErr = msgByLevel(tree, 'error').filter((n) => /配置已保存，但桥接重启失败/.test(textOf(n)));
  ok(bridgeErr.length === 1 && /重启超时/.test(textOf(bridgeErr[0])), '桥接重启失败：进消息台 error 级并带原因');
  ok(msgByLevel(tree, 'warn').length === 1 && /语音路由未配置/.test(textOf(msgByLevel(tree, 'warn')[0])), '同一失败不在 warning 里重复一条（只保留其余真实警告）');
  const goOverview = findAll(bridgeErr[0], (n) => n.type === 'button' && /去开关页/.test(textOf(n)))[0];
  ok(Boolean(goOverview), '桥接重启失败的错误消息带「去开关页」动作');
  await goOverview.props.onClick(); tree = await Shell();
  ok(byClass(tree, 'qbw-topbar-title').some((n) => /开关/.test(textOf(n))), '点「去开关页」切到开关页（消息动作使用最新导航处理器）');
  world.bridgeResult = null; world.saveWarnings = [];

  // 409：budget 已保存但配置草稿仍是 dirty；不覆盖、不套 stamps、不提供重试保存；提示 LOGO 刷新 / 页内重新读取
  tree = await clickNav(tree, '同类保护');
  box = cfgBox(); box.props.onChange({ target: { checked: !box.props.checked } }); tree = await Shell();
  tree = await clickNav(tree, '用量与额度');
  tree = await makeQuotaDraft(tree, '16');
  world.configBehavior = 'stale';
  const stampBefore = world.server.config.stamps.qq;
  const cfgCountBefore = world.configPosts.length;
  buttonByText(tree, '保存并生效')[0].props.onClick(); tree = await Shell();
  const stale = msgByLevel(tree, 'error').filter((n) => /保存被拒绝：配置在加载后被别处改过/.test(textOf(n)));
  ok(stale.length === 1 && /服务端提示：请重新读取配置/.test(textOf(stale[0])), '409 进消息台 error 级，保留服务端原因/提示');
  ok(textOf(stale[0]).includes('token 额度已先一步保存'), '409 详情如实说明额度已先保存、配置部分未写入');
  ok(textOf(stale[0]).includes('左侧项目标志刷新配置') && textOf(stale[0]).includes('那一页自己的「重新读取」'), '409 文案指向左侧项目标志刷新或页内重新读取');
  ok(!/请点「重新读取」后再改/.test(textOf(stale[0])) && !findAll(stale[0], (n) => n.type === 'button' && /重试保存/.test(textOf(n))).length, '409 不再引用已删除的侧栏按钮，也不提供会覆盖他人修改的「重试保存」');
  ok(actionsRow(tree).length === 1 && quotaInputs(tree)[0].props.value === '16' && dirtyNote(tree) === 'dirty', '409 后未保存的配置草稿仍在（未被清空/覆盖，dirty 仍 true）');
  tree = await makeQuotaDraft(tree, '17');
  buttonByText(tree, '保存并生效')[0].props.onClick(); tree = await Shell();
  const after409 = world.configPosts[world.configPosts.length - 1];
  ok(world.configPosts.length === cfgCountBefore + 2 && after409.baseStamp && after409.baseStamp.qq === stampBefore && after409.baseStamp.qq !== 'q-conflict', '409 不自动套用 stamps：下一次保存仍带旧戳（不是 409 返回的 q-conflict）');
  ok(msgByLevel(tree, 'error').some((n) => /保存被拒绝/.test(textOf(n))), '409 错误驻留直到处理（改额度再保存仍是 409）');
  world.configBehavior = '';
  // 点错误里的「刷新配置…」→ 先确认（仍有草稿）→ 取消不刷新 → 再确认才刷新并清草稿
  const refreshCta = findAll(msgByLevel(tree, 'error'), (n) => n.type === 'button' && /刷新配置…/.test(textOf(n)))[0];
  world.bootstrapCalls = [];
  refreshCta.props.onClick(); tree = await Shell();
  ok(byAttr(tree, 'data-confirm-modal').length === 1 && byAttr(tree, 'data-confirm-modal')[0].props['data-confirm-danger'] === 'true', '「刷新配置…」在有草稿时弹出危险的居中确认框');
  ok(world.bootstrapCalls.length === 0, '确认框未确认前绝不发刷新请求');
  byAttr(tree, 'data-confirm-cancel')[0].props.onClick(); tree = await Shell();
  ok(byAttr(tree, 'data-confirm-modal').length === 0 && world.bootstrapCalls.length === 0 && actionsRow(tree).length === 1 && quotaInputs(tree)[0].props.value === '17', '点「取消」：不刷新、不丢草稿、不改输入');
  ok(msgByLevel(tree, 'error').some((n) => /保存被拒绝/.test(textOf(n))), '取消确认后 409 错误仍在，需用户处理或关闭');
  // 再点「刷新配置…」并确认：全局刷新丢弃草稿、收尾 409 错误
  world.bootstrapCalls = [];
  findAll(msgByLevel(tree, 'error'), (n) => n.type === 'button' && /刷新配置…/.test(textOf(n)))[0].props.onClick(); tree = await Shell();
  ok(byAttr(tree, 'data-confirm-modal').length === 1, '再次点「刷新配置…」：重新弹确认');
  byAttr(tree, 'data-confirm-ok')[0].props.onClick(); tree = await Shell();
  ok(world.bootstrapCalls.length === 1 && actionsRow(tree).length === 0 && dirtyNote(tree) === 'saved', '确认后：/bootstrap?refresh=1 执行，草稿丢弃、保存行消失');
  ok(!msgByLevel(tree, 'error').some((n) => /保存被拒绝|保存失败/.test(textOf(n))), '全局刷新成功后旧的保存/409 错误被收尾');
  ok(msgByLevel(tree, 'ok').some((n) => /已重新读取配置与状态/.test(textOf(n))), '全局刷新成功给出 ok 消息');
}

function dirtyNote(tree) { const el = byAttr(tree, 'data-msgdesk-state')[0]; return el ? el.props['data-msgdesk-state'] : ''; }

// ══ F. LOGO 刷新 + 未保存确认（取消保留 / 确认丢弃并重新读取）════════════════════════════
{
  let tree = await boot();
  tree = await clickNav(tree, '用量与额度');
  tree = await makeQuotaDraft(tree, '12');
  ok(actionsRow(tree).length === 1, '准备：有未保存额度草稿（dirty）');
  world.bootstrapCalls = [];
  const brand = byAttr(tree, 'data-brand-refresh')[0];
  ok(/有未保存改动，会先确认/.test(String(brand.props.title)), '有草稿时 LOGO title 说明会先确认');
  brand.props.onClick(); tree = await Shell();
  const modal = byAttr(tree, 'data-confirm-modal');
  ok(modal.length === 1 && modal[0].props['data-confirm-danger'] === 'true', '有草稿点 LOGO：先弹居中确认框（danger 样式）');
  ok(/刷新配置并重新读取/.test(textOf(modal[0])) && /当前有未保存的改动，刷新会丢弃这些改动/.test(textOf(modal[0])), '确认框说明：当前有未保存改动、刷新会丢弃');
  ok(/取消/.test(textOf(modal[0])) && /丢弃改动并刷新/.test(textOf(modal[0])), '确认框：取消 / 丢弃改动并刷新');
  ok(world.bootstrapCalls.length === 0 && quotaInputs(tree)[0].props.value === '12' && actionsRow(tree).length === 1, '确认框未回答前：不刷新、草稿还在');
  byAttr(tree, 'data-confirm-cancel')[0].props.onClick(); tree = await Shell();
  ok(byAttr(tree, 'data-confirm-modal').length === 0 && world.bootstrapCalls.length === 0, '取消：弹窗关闭、没有发出刷新请求');
  ok(actionsRow(tree).length === 1 && quotaInputs(tree)[0].props.value === '12' && dirtyNote(tree) === 'dirty', '取消：草稿完全保留（输入仍 12、仍 dirty）');
  // 再次点 LOGO → 确认 → reload 才发生
  byAttr(tree, 'data-brand-refresh')[0].props.onClick(); tree = await Shell();
  ok(byAttr(tree, 'data-confirm-modal').length === 1 && world.bootstrapCalls.length === 0, '再次点 LOGO：重新弹确认，仍未刷新');
  byAttr(tree, 'data-confirm-ok')[0].props.onClick(); tree = await Shell();
  ok(world.bootstrapCalls.length === 1 && world.bootstrapCalls[0] === true, '确认后：才请求 /bootstrap?refresh=1');
  ok(byAttr(tree, 'data-confirm-modal').length === 0 && actionsRow(tree).length === 0 && dirtyNote(tree) === 'saved', '确认刷新后：弹窗关闭、草稿被丢弃（dirty=false、保存行消失）');
  ok(quotaInputs(tree)[0].props.value === world.server.budget.limits.total.cny.toString(), '确认刷新后：额度草稿回到磁盘上的已保存值');
  ok(msgByLevel(tree, 'ok').some((n) => /已重新读取配置与状态/.test(textOf(n))), '全局刷新成功后在消息台给出 ok 提示');
  ok(!msgByLevel(tree, 'error').some((n) => /保存被拒绝/.test(textOf(n))), '全局刷新成功后旧的保存错误被收尾（不残留在已刷新状态里）');
  // 键盘可达：原生 button + 无 tabindex=-1 + 焦点态样式（hover/focus-visible）在 CSS 中
  ok(brand.type === 'button' && brand.props.tabIndex !== -1 && !brand.props.disabled, '品牌按钮默认可 Tab 聚焦（原生 button，无负 tabindex）');
  ok(css.includes('.qbw-brand-mark:hover:not(:disabled)') && css.includes('.qbw-brand-mark:focus-visible{'), 'CSS：品牌按钮有 hover 与 focus-visible 可见态');
}

// ══ G. 桥接未运行：主按钮「保存」= save(false)，没有「仅保存」次要入口 ═══════════════════
{
  let tree = await boot({ bridgeRunning: false });
  tree = await clickNav(tree, '用量与额度');
  tree = await makeQuotaDraft(tree, '9');
  ok(buttonByText(tree, '保存').length === 1 && buttonByText(tree, '保存并生效').length === 0, '桥接没在跑：主按钮文案为「保存」而不是「保存并生效」');
  ok(byClass(tree, 'qbw-save-caret').length === 0 && byClass(tree, 'qbw-save-menu').length === 0 && buttonByText(tree, '仅保存（不重启）').length === 0, '桥接没在跑：「仅保存（不重启）」次要入口不显示（两种保存语义相同）');
  ok(byClass(tree, 'qbw-save-split')[0] && hasClass(byClass(tree, 'qbw-save-split')[0], 'is-solo'), '桥接没在跑：主按钮单独成圆角（is-solo）');
  buttonByText(tree, '保存')[0].props.onClick(); tree = await Shell();
  ok(world.configPosts.length === 1 && world.configPosts[0].restartBridge === false, '桥接没在跑点「保存」：POST /config restartBridge=false（不自动启动桥接）');
  ok(actionsRow(tree).length === 0 && msgByLevel(tree, 'ok').some((n) => /已保存/.test(textOf(n)) && /仅保存，没有重启桥接/.test(textOf(n))), '桥接没在跑保存成功：消息说明仅保存、未重启桥接');
}

// ══ H. 同类保护页配置草稿 + 页内刷新不覆盖草稿 + 撤销恢复配置快照 ═════════════════════════
{
  let tree = await boot();
  tree = await clickNav(tree, '同类保护');
  const params = byClass(tree, 'qbw-same-params')[0];
  ok(Boolean(params), '进入同类保护页：参数区渲染');
  const boxes = params ? findAll(params, (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props.disabled) : [];
  ok(boxes.length >= 1, '同类保护参数区有可编辑的开关（配置草稿入口）');
  const firstBox = boxes[0];
  firstBox.props.onChange({ target: { checked: !firstBox.props.checked } }); tree = await Shell();
  ok(actionsRow(tree).length === 1 && dirtyNote(tree) === 'dirty', '改同类保护配置草稿：外壳 dirty 行出现（dirty 判断不受消息台影响）');
  // 跨页切回开关页：草稿仍在（全局草稿不随切页丢失）
  tree = await clickNav(tree, '开关');
  ok(actionsRow(tree).length === 1 && dirtyNote(tree) === 'dirty', '切到别的页：配置草稿仍随外壳保留（dirty 仍 true）');
  // 页内刷新（概览「角色之家上下文」开关保存后会走 reloadLight→bootstrap refresh）：有草稿时不得应用服务器配置快照
  const ctxLabel = byClass(tree, 'qbw-subsys-context')[0];
  const contextBoxes = ctxLabel ? findAll(ctxLabel, (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props.disabled) : [];
  ok(contextBoxes.length >= 1, '概览页有「角色之家上下文」开关');
  if (contextBoxes.length) {
    world.bootstrapCalls = [];
    const cfgBefore = world.configPosts.length;
    contextBoxes[0].props.onChange({ target: { checked: true } });
    tree = await Shell();
    ok(world.configPosts.length === cfgBefore + 1 && world.bootstrapCalls.includes(true), '页面局部保存后触发了页内 refreshLight（/bootstrap?refresh=1）');
    ok(actionsRow(tree).length === 1 && dirtyNote(tree) === 'dirty', '页内刷新（有草稿）不应用服务器配置快照：dirty 草稿仍保留（不被静默丢弃）');
    ok(msgByLevel(tree, 'ok').some((n) => /角色之家上下文已打开/.test(textOf(n))), '页面 notify("✓ …") 进入消息台 ok 级');
    // 撤销：恢复上次保存快照（qq 回到保存时快照）
    buttonByText(tree, '撤销改动')[0].props.onClick(); tree = await Shell();
    ok(actionsRow(tree).length === 0 && dirtyNote(tree) === 'saved', '撤销配置草稿：dirty=false，保存/撤销行消失');
  }
  // 改回草稿并真实保存：POST /config 带上草稿改动
  tree = await clickNav(tree, '同类保护');
  const params2 = byClass(tree, 'qbw-same-params')[0];
  const box2 = findAll(params2, (n) => n.type === 'input' && n.props.type === 'checkbox' && !n.props.disabled)[0];
  const wantChecked = !box2.props.checked;
  box2.props.onChange({ target: { checked: wantChecked } }); tree = await Shell();
  buttonByText(tree, '保存并生效')[0].props.onClick(); tree = await Shell();
  const lastCfg = world.configPosts[world.configPosts.length - 1];
  ok(lastCfg && lastCfg.baseStamp && lastCfg.qq && lastCfg.qq.fishGuard && Object.values(lastCfg.qq.fishGuard).includes(wantChecked), '外壳保存把同类保护页配置草稿写进 POST /config（草稿未因消息台/刷新丢失）');
  ok(actionsRow(tree).length === 0 && world.server.config.qq.fishGuard.enabled === wantChecked, '保存后后端快照同步为草稿值，dirty 归零');
}

console.log(`\n${failures.length ? '❌' : '✅'} test-p77-s3-shell-ui：${passed} 项断言通过${failures.length ? `，${failures.length} 项失败` : ''}`);
if (failures.length) { for (const f of failures) console.error(` - ${f}`); process.exit(1); }
