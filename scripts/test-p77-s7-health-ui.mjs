#!/usr/bin/env node
// @domain ui
// @gate
/**
 * @file scripts/test-p77-s7-health-ui.mjs
 * @role P77-S7 UI 门禁（离线真实 lib/client.js + 无头 Edge；不连 DSH、不写真实 data/config/~/.dsh、不发消息）：
 *   1) 开关页（真实 Shell + 内存 fetch）：
 *      · 全关 + 残留 running/error + 历史未确认 probe-down/wake-suspended(applicable=false)：顶栏六药丸全部中性、总控六磁贴全中性「已关闭」、
 *        不渲染红色看护横幅、状态卡中性、进程卡未启动中性、生命状态卡不染红（没开不吓人）；
 *      · 启用 + 启动中/待任务：中性（不黄不红）；启用未跑：黄提示非失败；启用+真实失败：红（六药丸/磁贴/状态卡/横幅/生命卡）；
 *      · QQ 启用 + SnowLuma 未配置/从未连上：黄提示（非红）；曾连上后掉线：红（含进程卡）；进程层没开的进程中性；
 *      · 顶栏药丸与总控磁贴对同一子系统同一结论（颜色一致）。
 *   2) 诊断页（真实 DiagnosticsTab 渲染 + 交互）：
 *      · 六子系统真实分组；optional 行中性、不拖红；diag.ok 仅 fail 才红（卡片计数真实）；必要失败仍红；
 *      · 「重新体检」「只补基础项」「备份全部配置」真实请求；「新手安装（基础环境）」弹窗如实说明修复入口/不下载本体/SnowLuma/模型/首次安装用发布包安装器；
 *        走接通 install-scan → install-run → 轮询 install steps（SnowLuma skipped 只显示 ○ 不是 ✗）；不适用看护事件不进「需要你处理」。
 *   3) 无头 Edge 1440/1100/760 × 浅/深：开关页（全关中性态、红失败态、黄提示态）与诊断页（通过态、失败态+安装弹窗？）0 横向溢出、关键区域可见。
 * 截图：设 P77_S7_SHOTS=<目录> 时输出 PNG + report.json。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const CLIENT = path.join(PLUGIN, 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const css = fs.readFileSync(path.join(PLUGIN, 'src-ui', 'console.css'), 'utf8');
const ui = (name) => fs.readFileSync(path.join(PLUGIN, 'src-ui', name), 'utf8');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => {
  if (cond) passed += 1;
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 320)}` : ''}`); }
};
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// ── 极小 React 运行时（同 S3/S5：hooks + 依赖比较 + cleanup + 可重复渲染）────────────────────
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let queue = []; let dirtyFlag = false;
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
  const flush = async () => { for (let k = 0; k < 5; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } };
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
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  for (const child of node.children || []) walk(child, fn);
}
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const hasClass = (node, name) => String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
const byClass = (tree, name) => findAll(tree, (n) => hasClass(n, name));
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return '';
  return (node.children || []).map(textOf).join(' ');
}
const btnText = (n) => norm(textOf(n));
function findButton(tree, text, pred = () => true) { return findAll(tree, (n) => n.type === 'button' && pred(n) && btnText(n).includes(text))[0]; }

// ── 浏览器替身 ────────────────────────────────────────────────────────────────────────
const styleTags = new Map(); const docListeners = new Map(); const winListeners = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; }, style: {}, setAttribute() {}, appendChild() {} }),
  head: { appendChild: () => {} }, body: { style: {}, appendChild: () => {} },
  documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
  querySelector: () => null, querySelectorAll: () => [], hidden: false, activeElement: null,
  addEventListener: (type, fn) => { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); },
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 900, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  __surfcoreToast: undefined,
  addEventListener: (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  dispatchEvent: (event) => { for (const fn of [...(winListeners.get(event.type) || [])]) fn(event); return true; },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, (url, init) => fetchStub(url, init), { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, () => 0, () => {});
if (!windowStub.__factory) { console.error('❌ 没捕获到 ModuleLoader factory'); process.exit(1); }
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const pages = moduleExports.__pages ?? {};
const T = moduleExports.__test ?? {};

// ── 全内存 fetch mock ────────────────────────────────────────────────────────────────
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const nowIso = '2026-12-20T07:10:00.000Z';
const world = {};
function resetWorld(opts = {}) {
  world.log = []; world.toasts = []; world.calls = [];
  world.config = clone(opts.config ?? {
    qq: { subsystems: { main: { enabled: false }, qq: { enabled: false }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } }, allow: { groups: [], private: [] }, socialV2: { tools: {}, wake: {} } },
    bili: { limits: {}, night: { windows: [] } }, unified: { admin: {}, memory: {}, persona: {}, platforms: {} },
    stamps: { qq: 'q1', bili: 'b1', unified: 'u1' },
  });
  world.overview = clone(opts.overview ?? baseOverview());
  world.processes = clone(opts.processes ?? { rows: {
    qq: { id: 'qq', running: false, snowluma: { connected: false, everConnected: false }, autoStart: false, sessions: 0, queues: {} },
    bili: { id: 'bili', running: false, loggedIn: false, autoStart: false },
    voice: { id: 'voice', installed: false, running: false, autoStart: false },
    pet: { id: 'pet', installed: false, running: false, statusKnown: true },
  }, counts: { running: 0, total: 4 } });
  world.health = clone(opts.health ?? { ok: true, events: [], counts: { L0: 0, L1: 0, L2: 0, L3: 0, unacked: 0 } });
  world.gates = clone(opts.gates ?? { ok: true, events: [], counts: {} });
  world.life = clone(opts.life ?? { ok: true, state: 'sleeping', sleeping: true, alarms: [], queues: { console: 0, mailbox: 0, requests: 0, commands: 0, wakeQueue: 0 }, sleepStartedAt: Date.now() - 600000, lastWakeAt: 0 });
  world.diag = clone(opts.diag ?? diagOkFixture());
  world.installAfterRun = opts.installAfterRun ?? null;
  world.installStarted = false;
  world.diagRefreshCalls = 0; world.diagPosts = [];
  world.budget = { ok: true, day: '2026-12-20', updatedAt: 1, limits: {}, usage: { main: { cost: 0.1, tokens: 1000 }, qq: { cost: 0.2, tokens: 2000 } }, ratios: {}, blocked: {}, priceTable: { version: 't' }, official: { pending: false } };
}
function baseOverview(over = {}) {
  return {
    ok: true, version: '1.31.0', privacyPolicyVersion: 3,
    bridge: { running: false, ok: true, port: 3100, pid: null, snowluma: { connected: false, everConnected: false }, wakeGuard: { conversations: [] } },
    bili: { available: false }, memory: {}, memoryV2: { short: 0, long: 0, critical: 0, categories: 0 },
    scheduler: { running: false }, snowluma: { diagnosis: { state: 'not-running', hint: '' }, detected: false, everConnected: false },
    platformStart: {}, updates: { pendingCount: 0, results: [], pending: [] }, launch: { voice: { id: '', packs: [], installed: [], running: false, degraded: false } },
    alignment: {}, mode: { allowGroups: 0, allowPrivate: 0 }, character: null,
    orchestrator: { enabled: false, ready: false, steps: [], platforms: [] },
    subsystems: { ok: true, switches: {}, main: {}, qq: {}, wechat: {}, bili: {}, work: {}, paint: {}, reliability: {}, kernel: {}, fleet: { characters: [] } },
    security: {}, paths: {}, files: {}, ...over,
  };
}
const SIX_GROUPS = ['基础环境', '主循环', 'QQ', '微信', 'B站', '工作', '画画', '平台 / 需自备', '安全与可选'];
function diagChecksFixture(mode = 'ok') {
  const checks = [
    { name: 'Node 版本', group: '基础环境', level: 'ok', ok: true, tone: 'good', detail: 'v24.0.0', fix: '' },
    { name: '控制台令牌', group: '基础环境', level: 'warn', ok: false, tone: 'warn', detail: '还没生成，控制台打不开', fix: '点「只补基础项」自动生成' },
    { name: '主循环 子系统', group: '主循环', level: 'ok', ok: true, tone: '', detail: '已关闭', fix: '' },
    { name: 'QQ 子系统', group: 'QQ', level: 'ok', ok: true, tone: '', detail: '已关闭 · 已关闭；QQ 收发与唤醒都不会用', fix: '' },
    { name: '微信 子系统', group: '微信', level: 'ok', ok: true, tone: '', detail: '已关闭（默认）', fix: '' },
    { name: 'B站 子系统', group: 'B站', level: 'ok', ok: true, tone: '', detail: '已关闭', fix: '' },
    { name: 'B站登录（cookie）', group: 'B站', level: 'optional', ok: true, tone: '', detail: '未登录 / 未写入（需自备）', fix: '到「B站」页扫码登录' },
    { name: '工作 子系统', group: '工作', level: 'ok', ok: true, tone: '', detail: '已关闭', fix: '' },
    { name: '画画 子系统', group: '画画', level: 'ok', ok: true, tone: '', detail: '已关闭', fix: '' },
    { name: 'ffmpeg（抽帧看画面）', group: '平台 / 需自备', level: 'optional', ok: true, tone: '', detail: '未安装（可选）：只影响“看懂视频/抽帧看画面”等能力', fix: '想用抽帧看画面时自行安装 ffmpeg 并加入 PATH' },
    { name: '安全与可选示例', group: '安全与可选', level: 'ok', ok: true, tone: 'good', detail: 'ACL 已收紧', fix: '' },
  ];
  if (mode === 'fail') {
    checks[0] = { name: 'DSH 预设文件', group: '基础环境', level: 'fail', ok: false, tone: 'bad', detail: 'DSH 未注册：genzai-work-safe', fix: '运行 setup-dsh.mjs 或在本页「新手安装（基础环境）」补注册' };
    checks[2] = { name: '主循环 子系统', group: '主循环', level: 'fail', ok: false, tone: 'bad', detail: '出错：会话创建失败', fix: '看「诊断 → 日志」的插件日志' };
    checks[6] = { name: 'B站登录（cookie）', group: 'B站', level: 'optional', ok: true, tone: '', detail: '未登录（需自备）', fix: '扫码登录' };
  }
  const counts = { ok: 0, optional: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.level] += 1;
  const noFailures = counts.fail === 0;
  return {
    ok: noFailures, overall: noFailures ? 'ok' : 'fail', noFailures, counts,
    state: { overall: noFailures ? 'ok' : 'fail', noFailures, ...counts },
    checks, groups: SIX_GROUPS, installOk: true, install: null, bridge: { running: false },
    paths: { root: '/tmp/x' }, telemetry: { recent: [], count: 0 }, checkedAt: nowIso, backups: [],
  };
}
function diagOkFixture() { return diagChecksFixture('ok'); }
function diagFailFixture() { return diagChecksFixture('fail'); }
const installStepsFixture = [
  { key: 'deps', name: '补齐本机依赖（npm install · 可能需要联网）', status: 'ok', detail: '已经装过，跳过', at: nowIso },
  { key: 'dsh', name: '注册到 DSH（预设 / MCP / 插件；只更新本插件条目并先备份）', status: 'ok', detail: '已注册，跳过', at: nowIso },
  { key: 'config', name: '补齐配置骨架 / 控制台令牌（不覆盖已有内容）', status: 'ok', detail: '已经齐了', at: nowIso },
  { key: 'snowluma', name: '发现本机 SnowLuma 连接（不下载、不安装 SnowLuma）', status: 'skipped', detail: '没发现/没连上 SnowLuma（离线）：它不是本流程下载安装的', at: nowIso },
  { key: 'identity', name: '写入主人 QQ 与白名单（只追加你确认的项）', status: 'ok', detail: '没选群，跳过（已有白名单保持不变）', at: nowIso },
  { key: 'optional', name: '检查本机可选组件（语音包 / 桌宠；不下载、不安装）', status: 'ok', detail: '本机旧本地语音包未安装（可选；不下载）', at: nowIso },
  { key: 'bridge', name: '按需启动 QQ 桥接（不安装 SnowLuma）', status: 'ok', detail: '已启动（SnowLuma 仍需自行启动并扫码登录）', at: nowIso },
];

async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  let body = {}; try { body = init.body ? JSON.parse(String(init.body)) : {}; } catch {}
  world.calls.push({ url: u, method, body });
  if (u.includes('/bootstrap')) {
    return mkResp({ ok: true, checkedAt: nowIso, errors: [], overview: clone(world.overview), config: clone(world.config), budget: clone(world.budget), processes: clone(world.processes) });
  }
  if (u.includes('/life')) return mkResp(clone(world.life));
  if (u.includes('/processes')) return mkResp(clone(world.processes));
  if (u.includes('/health-events')) {
    if (method === 'POST') return mkResp({ ok: true, acked: (body.ids || []).length });
    return mkResp(clone(world.health));
  }
  if (u.includes('/gate-events')) {
    if (method === 'POST') return mkResp({ ok: true, acked: 1 });
    return mkResp(clone(world.gates));
  }
  if (u.includes('/diagnostics')) {
    if (method === 'POST') {
      world.diagPosts.push(body);
      world.log.push(`POST /diagnostics ${body.action}`);
      if (body.action === 'install-scan') return mkResp({ ok: false, error: '离线（SnowLuma 未启动）', snow: { online: false }, groups: [] });
      if (body.action === 'install-run') { world.installStarted = true; if (world.installAfterRun) world.diag.install = clone(world.installAfterRun); return mkResp({ ok: true, install: { running: false, steps: installStepsFixture } }); }
      if (body.action === 'doctor-fix') return mkResp({ ok: true, changed: ['生成控制台令牌'], restartRequired: false });
      if (body.action === 'backup') return mkResp({ ok: true, created: [{ label: 'qq-config', file: 'x' }, { label: 'unified-config', file: 'y' }] });
      if (body.action === 'restore') return mkResp({ ok: true, restored: body.name, target: 'x' });
      return mkResp({ ok: true });
    }
    if (u.includes('refresh=1')) world.diagRefreshCalls += 1;
    if (world.installStarted && world.installAfterRun) world.diag.install = clone(world.installAfterRun);
    return mkResp(clone(world.diag));
  }
  if (u.includes('/logs')) return mkResp({ ok: true, plugin: `[07:10:00] ✓ ok 插件日志\n[07:09:00] 普通一行\n`, bridge: `[07:08:00] bridge line\n` });
  if (u.includes('/config/defaults')) return mkResp({ ok: true });
  if (u.includes('/characters')) return mkResp({ characters: [] });
  if (u.includes('/character-profile')) return mkResp({ characters: [] });
  if (u.includes('/config')) return mkResp(clone(world.config));
  if (u.includes('/token-budget')) return mkResp(clone(world.budget));
  if (u.includes('/overview')) return mkResp(clone(world.overview));
  return mkResp({ ok: true });
}

// ═══════════════════════════════════════════════════════════════════════════════
// 一、开关页（真实 Shell）状态一致性与「没开不吓人」
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 1. 开关页真值表落地（真实 lib/client.js）');
const Shell = () => rt.render(h(pages.Shell));
async function boot(opts) { rt.reset(); resetWorld(opts); return Shell(); }
const pills = (tree) => byAttr(tree, 'data-subsys-pill').map((n) => ({
  id: n.props['data-subsys-pill'], tone: n.props['data-tone'], key: n.props['data-state-key'],
  cls: String(n.props.className || ''), title: String(n.props.title || ''),
  text: norm(textOf(n)),
}));
const tiles = (tree) => byAttr(tree, 'data-subsys-tile').map((n) => ({
  id: n.props['data-subsys-tile'], tone: n.props['data-tone'], cls: String(n.props.className || ''), text: norm(textOf(n)),
}));
const procRows = (tree) => byAttr(tree, 'data-proc-tone').map((n) => ({ id: n.props['data-proc-id'], tone: n.props['data-proc-tone'], key: n.props['data-proc-key'], cls: String(n.props.className || ''), text: norm(textOf(n)) }));
const banners = (tree) => byClass(tree, 'qbw-health-banner');
const NO_TONE = (tone) => !['bad', 'warn', 'good', 'ok'].includes(tone || '');

// A) 全关 + 残留 running/error + 历史未确认事件（applicable=false）
{
  const closedSub = { main: { enabled: false }, qq: { enabled: false }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } };
  const tree = await boot({
    config: { qq: { subsystems: closedSub, allow: { groups: [], private: [] } }, bili: {}, unified: {}, stamps: { qq: 'q', bili: 'b', unified: 'u' } },
    overview: baseOverview({
      bridge: { running: true, ok: true, port: 3100, pid: 7, snowluma: { connected: false, everConnected: true }, wakeGuard: { conversations: [] } },
      snowluma: { diagnosis: { state: 'needs-login', hint: '已断开' }, detected: true, everConnected: true },
      scheduler: { running: true },
      subsystems: { ok: true, switches: {}, main: { running: true, error: '上次启动失败（残留）' }, qq: { bridgeRunning: true }, wechat: { bridgeRunning: true, dispatchError: '残留派发错误' }, bili: { running: true, error: '残留调度错误' }, work: { running: true, error: '残留工作错误', armed: false }, paint: { running: true, error: '残留画画错误', armed: false }, reliability: {}, kernel: {} },
    }),
    processes: { rows: {
      qq: { id: 'qq', running: true, snowluma: { connected: false, everConnected: true }, error: '', sessions: 0, queues: {} },
      bili: { id: 'bili', running: false, loggedIn: false, lastError: '' },
      voice: { id: 'voice', installed: false, running: false },
      pet: { id: 'pet', installed: false, running: false, statusKnown: true },
    }, counts: {} },
    health: { ok: true, events: [
      { id: 'h1', gate: 'health', event: 'probe-down', level: 'L2', ack: false, applicable: false, at: nowIso, subject: { target: 'bridge:3100' }, reason: { code: 'HEALTH_PROBE_DOWN', message: '主循环和 QQ 桥接都没在跑' }, recommendation: '点「查看桥接」或手动启动' },
      { id: 'h2', gate: 'health', event: 'wake-suspended', level: 'L2', ack: false, applicable: false, at: nowIso, reason: { code: 'WAKE_SUSPENDED', message: '自动唤醒已暂停：SnowLuma 发不出去' }, recommendation: '修好 SnowLuma 后会自动恢复' },
      { id: 'h3', gate: 'health', event: 'probe-never-up', level: 'L1', ack: false, applicable: true, at: nowIso, subject: { target: 'snowluma:3000+3001' }, reason: { message: 'QQ 还没开机：SnowLuma 没启动' }, recommendation: '不用 QQ 可忽略' },
    ], counts: { unacked: 0 } },
  });
  const p = pills(tree); const t = tiles(tree); const pr = procRows(tree);
  // P80-S9：第七个子系统「游戏」（默认关）也是药丸/磁贴之一；默认关时它是中性的第 7 个。
  ok(p.length === 7 && t.length === 7, `顶栏 7 药丸 + 总控 7 磁贴都在（含默认关的游戏；实际 ${p.length}/${t.length}）`);
  for (const x of p) {
    ok(x.tone === 'neutral' && NO_TONE(x.tone) && !/\b(bad|warn|good|ok)\b/.test(x.cls), `全关：药丸 ${x.id} tone 中性（不红不黄不绿）`, x.cls);
  // P80-FIX：关闭态不再显示「关」字（顶栏更紧凑）；标题仍必须明确「已关闭」，且不能显示「开」。
  ok(!x.text.includes('关') && !x.text.includes('开') && x.title.includes('已关闭'), `全关：药丸 ${x.id} 不显示开关字、标题仍说已关闭`, `${x.text} | ${x.title}`);
    ok(!/出错|启动失败|异常|未运行|旧运行态/.test(x.title), `全关：药丸 ${x.id} 标题不把残留写成告警/待办`, x.title);
  }
  for (const x of t) {
    ok(x.tone === 'neutral' && !/\b(bad|warn|ok)\b/.test(x.cls), `全关：磁贴 ${x.id} 中性 class（无 ok/warn/bad）`, x.cls);
    ok(x.text.includes('已关闭') && !/出错|启动失败|旧运行态|异常/.test(x.text), `全关：磁贴 ${x.id} 显示「已关闭」而不是失败/旧运行态`, x.text);
  }
  // 同一子系统药丸与磁贴同色同结论
  const mapPill = Object.fromEntries(p.map((x) => [x.id, x]));
  for (const x of t) ok(mapPill[x.id] && mapPill[x.id].tone === 'neutral' && x.tone === 'neutral', `关开关页一致：${x.id} 药丸与磁贴同为中性`);
  ok(banners(tree).length === 0, '全关 + 历史 applicable=false 的 probe-down/wake-suspended：不渲染红色看护横幅', JSON.stringify(world.log));
  // 状态卡：回合/开关两格不为 warn/bad
  const statusCards = byClass(tree, 'qbw-status-card');
  const badCards = statusCards.filter((c) => /\b(bad|warn)\b/.test(String(c.props.className || '')));
  ok(statusCards.length >= 4 && badCards.length === 0, `全关：状态·参数·上下文 的 StatusCard 无 red/yellow（${statusCards.length} 张，${badCards.length} 异常）`, badCards.map((c) => norm(textOf(c))).join(' | '));
  const badges = byClass(tree, 'qbw-badge').filter((b) => /\b(bad|warn)\b/.test(String(b.props.className || '')));
  ok(badges.length === 0, '全关：页面没有 red/yellow 徽标（包括旧的「旧运行态」）', badges.map((b) => norm(textOf(b))).join(' | '));
  // 进程卡：桥接进程残留不算红；bili 未启动中性；voice/pet 未安装可选中性
  ok(pr.length === 4, '进程卡 4 行带 data-proc-tone');
  const pqq = pr.find((r) => r.id === 'qq');
  ok(pqq && pqq.tone !== 'bad', '进程卡：QQ 桥接进程没有红色（残留走黄提示/修复，不是失败）', JSON.stringify(pqq));
  const pvoice = pr.find((r) => r.id === 'voice');
  ok(pvoice && pvoice.tone !== 'bad' && pvoice.tone !== 'warn', '进程卡：本地语音未安装=可选中性');
  // 生命状态卡：主循环关 → 中性（不绿不红），仍显示生命状态
  const lifeHero = byAttr(tree, 'data-hero', 'life')[0];
  ok(lifeHero && !/is-(good|warn|bad)/.test(String(lifeHero.props.className || '')), '生命状态卡：主循环关闭 → 中性（不绿不红不黄）', lifeHero && lifeHero.props.className);
  ok(norm(textOf(lifeHero)).includes('正在睡') && norm(textOf(lifeHero)).includes('主循环已关闭'), '生命状态卡：仍显示「正在睡」，并在说明里写明主循环已关闭');
  const wakeBtn = findAll(tree, (n) => n.type === 'button' && n.props['data-life-action'] === 'wake')[0];
  ok(wakeBtn && wakeBtn.props.disabled === true, '生命状态卡：主循环关闭时「立刻唤醒」禁用（不会假装能叫醒）');
}

// B) 启用 + 启动中 / 待任务：中性（不黄不红）
{
  const tree = await boot({
    config: { qq: { subsystems: { main: { enabled: true }, qq: { enabled: false }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: true }, paint: { enabled: true } }, allow: { groups: [], private: [] } }, bili: {}, unified: {}, stamps: {} },
    overview: baseOverview({
      subsystems: { ok: true, switches: {}, main: { running: false, starting: true, error: '' }, qq: {}, wechat: {}, bili: {}, work: { running: false, armed: true, error: '' }, paint: { running: false, armed: true, error: '' }, reliability: {}, kernel: {} },
    }),
  });
  const p = Object.fromEntries(pills(tree).map((x) => [x.id, x])); const t = Object.fromEntries(tiles(tree).map((x) => [x.id, x]));
  ok(p.main.tone === 'neutral' && p.main.key === 'starting' && p.main.title.includes('启动中'), '启用+启动中：顶栏主循环中性「启动中…」', JSON.stringify(p.main));
  ok(t.main.tone === 'neutral' && t.main.text.includes('启动中') && !/bad|warn/.test(t.main.cls), '启用+启动中：总控主循环中性，不黄不红', JSON.stringify(t.main));
  for (const id of ['work', 'paint']) {
    ok(p[id].tone === 'neutral' && /待任务|已就绪/.test(p[id].text + p[id].title), `启用+待命：顶栏 ${id} 中性待任务`, JSON.stringify(p[id]));
    ok(t[id].tone === 'neutral' && /待任务/.test(t[id].text) && !/bad|warn/.test(t[id].cls), `启用+待命：总控 ${id} 中性「待任务」`, JSON.stringify(t[id]));
  }
  ok(banners(tree).length === 0, '启动中/待命不触发看护横幅');
  const lifeHero = byAttr(tree, 'data-hero', 'life')[0];
  ok(!/is-(good|warn|bad)/.test(String(lifeHero.props.className || '')), '启动中：生命状态卡中性');
}

// C) 启用未跑：黄提示非失败（六项都启用但都没起来）
{
  const enabledAll = { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: true }, bili: { enabled: true }, work: { enabled: true }, paint: { enabled: true } };
  const tree = await boot({
    config: { qq: { subsystems: enabledAll, allow: { groups: ['123456'], private: ['10001'] }, snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' } }, bili: {}, unified: {}, stamps: {} },
    overview: baseOverview({ subsystems: { ok: true, switches: {}, main: { running: false, starting: false, error: '' }, qq: {}, wechat: { dispatchError: '' }, bili: { running: false, error: '' }, work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' }, reliability: {}, kernel: {} } }),
  });
  const p = Object.fromEntries(pills(tree).map((x) => [x.id, x])); const t = Object.fromEntries(tiles(tree).map((x) => [x.id, x]));
  for (const id of ['main', 'qq', 'wechat', 'bili', 'work', 'paint']) {
    ok(p[id].tone === 'warn' && !p[id].cls.includes('bad'), `启用未跑：药丸 ${id} 黄色（非红）`, `${p[id].tone} / ${p[id].cls} / ${p[id].title}`);
    ok(t[id].tone === 'warn' && t[id].cls.includes('warn') && !t[id].cls.includes('bad'), `启用未跑：磁贴 ${id} 黄色（非红）`, `${t[id].tone} / ${t[id].cls} / ${t[id].text}`);
    ok(/已开启/.test(t[id].text) && /还没|没在跑|还没配置 SnowLuma/.test(t[id].text), `启用未跑：磁贴 ${id} 写明已开启但没跑起来（不是失败）`, t[id].text);
  }
  ok(banners(tree).length === 0, '启用未跑（无看护事件）：不渲染红色横幅');
  const badTiles = tiles(tree).filter((x) => x.tone === 'bad' || /(^| )bad( |$)/.test(x.cls));
  ok(badTiles.length === 0, '启用未跑：没有任何红色磁贴');
  ok(byClass(tree, 'qbw-badge').filter((b) => /\bbad\b/.test(String(b.props.className || ''))).length === 0, '启用未跑：没有红色徽标');
  const lifeHero = byAttr(tree, 'data-hero', 'life')[0];
  ok(/is-warn/.test(String(lifeHero.props.className || '')), '启用未跑：生命状态卡黄色提示（不是红）', lifeHero && lifeHero.props.className);
}

// D) 启用 + 真实失败：红（六项全错）
{
  const enabledAll = { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: true }, bili: { enabled: true }, work: { enabled: true }, paint: { enabled: true } };
  const tree = await boot({
    config: { qq: { subsystems: enabledAll, allow: { groups: ['123456'], private: ['10001'] }, snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' } }, bili: {}, unified: {}, stamps: {} },
    overview: baseOverview({
      bridge: { running: true, ok: false, error: '桥接状态接口 500', port: 3100, pid: 8, snowluma: { connected: false, everConnected: true }, wakeGuard: { conversations: [] } },
      scheduler: { running: false },
      subsystems: { ok: true, switches: {}, main: { running: false, starting: false, error: '会话创建失败' }, qq: { bridgeRunning: true }, wechat: { dispatchError: '微信派发失败：503' }, bili: { running: false, error: '登录态失效' }, work: { running: false, armed: false, error: '工作区不可写' }, paint: { running: false, armed: false, error: '引擎崩溃' }, reliability: {}, kernel: {} },
    }),
    processes: { rows: {
      qq: { id: 'qq', running: true, ok: false, error: '桥接状态接口 500', snowluma: { connected: false, everConnected: true }, sessions: 0, queues: {} },
      bili: { id: 'bili', running: false, error: '登录态失效' },
      voice: { id: 'voice', installed: false, running: false },
      pet: { id: 'pet', installed: false, running: false, statusKnown: true },
    }, counts: {} },
    health: { ok: true, events: [
      { id: 'h1', gate: 'health', event: 'probe-down', level: 'L2', ack: false, applicable: true, at: nowIso, subject: { target: 'bridge:3100' }, reason: { code: 'HEALTH_PROBE_DOWN', message: '主循环和 QQ 桥接都没在跑' }, recommendation: '点「查看桥接」或到控制台手动启动' },
      { id: 'h2', gate: 'health', event: 'wake-suspended', level: 'L2', ack: false, applicable: true, at: nowIso, reason: { code: 'WAKE_SUSPENDED', message: '自动唤醒已暂停：SnowLuma 发不出去' }, recommendation: '修好 SnowLuma 后会自动恢复' },
    ], counts: { unacked: 2 } },
  });
  const p = Object.fromEntries(pills(tree).map((x) => [x.id, x])); const t = Object.fromEntries(tiles(tree).map((x) => [x.id, x]));
  for (const id of ['main', 'qq', 'wechat', 'bili', 'work', 'paint']) {
    ok(p[id].tone === 'bad' && p[id].cls.includes('bad'), `真实失败：药丸 ${id} 红`, `${p[id].tone} / ${p[id].cls} / ${p[id].title}`);
    ok(t[id].tone === 'bad' && /(^| )bad( |$)/.test(t[id].cls), `真实失败：磁贴 ${id} 红`, `${t[id].tone} / ${t[id].cls} / ${t[id].text}`);
    ok(/出错/.test(t[id].text), `真实失败：磁贴 ${id} 文案「出错：原因」`, t[id].text);
  }
  const bn = banners(tree);
  ok(bn.length === 1 && bn[0].props['data-health-tone'] === 'bad' && /\bis-bad\b/.test(String(bn[0].props.className || '')), '真实启用中的未确认 probe-down：渲染红色看护横幅');
  ok(norm(textOf(bn[0])).includes('主循环和 QQ 桥接都没在跑'), '横幅标题来自事件 reason.message');
  ok(norm(textOf(bn[0])).includes('知道了') && norm(textOf(bn[0])).includes('查看事件'), '横幅动作：「查看事件」「知道了」');
  const badStatus = byClass(tree, 'qbw-status-card').filter((c) => /\bbad\b/.test(String(c.props.className || '')));
  ok(badStatus.length >= 2, `真实失败：状态卡回合/开关变红（${badStatus.length} 张红卡）`);
  ok(/is-bad/.test(String(byAttr(tree, 'data-hero', 'life')[0]?.props.className || '')), '真实失败：生命状态卡红色（并显示主循环错因）');
  const pr = procRows(tree);
  ok(pr.filter((r) => r.tone === 'bad').length >= 2, '真实失败：进程卡桥接/B站调度显示红色（真错误）');
  // 横幅"知道了"真的 POST 当前适用事件 ids
  const ackBtn = findButton(bn[0], '知道了');
  if (ackBtn) {
    world.calls.length = 0; await ackBtn.props.onClick(); await rt.flush();
    const post = world.calls.find((c) => c.method === 'POST' && c.url.includes('/health-events'));
    ok(post && JSON.stringify(post.body.ids) === JSON.stringify(['h1', 'h2']), '点「知道了」POST 当前适用事件的 ids（不动进程）', JSON.stringify(post));
  } else ok(false, '找不到横幅「知道了」按钮');
}

// E) QQ 启用 + SnowLuma 未配置/从未连上：黄提示，不是红；曾连上后掉线：红
{
  const qqOnly = { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } };
  let tree = await boot({
    config: { qq: { subsystems: qqOnly, allow: { groups: ['123456'], private: ['10001'] } }, bili: {}, unified: {}, stamps: {} },
    overview: baseOverview({ bridge: { running: true, ok: true, port: 3100, pid: 9, snowluma: { connected: false, everConnected: false }, wakeGuard: { conversations: [] } }, subsystems: { ok: true, main: { running: true }, qq: {}, wechat: {}, bili: {}, work: {}, paint: {}, reliability: {}, kernel: {} } }),
    processes: { rows: { qq: { id: 'qq', running: true, snowluma: { connected: false, everConnected: false }, sessions: 0, queues: {} }, bili: { id: 'bili', running: false }, voice: { installed: false, running: false }, pet: { installed: false, running: false, statusKnown: true } }, counts: {} },
  });
  let p = Object.fromEntries(pills(tree).map((x) => [x.id, x])); let t = Object.fromEntries(tiles(tree).map((x) => [x.id, x]));
  ok(p.qq.tone === 'warn' && p.qq.title.includes('还没配置 SnowLuma'), 'QQ 启用 + SnowLuma 未配置：药丸黄提示（非红）', p.qq.title);
  ok(t.qq.tone === 'warn' && t.qq.text.includes('还没配置 SnowLuma'), 'QQ 启用 + SnowLuma 未配置：磁贴黄提示（非红）', t.qq.text);
  ok(t.main.tone === 'good' && p.main.tone === 'good' && p.main.cls.includes('good'), '主循环运行中：药丸与磁贴绿色');
  ok(banners(tree).length === 0, 'SnowLuma 未配置/从未连上：不触发红横幅');
  const snowMetric = findAll(tree, (n) => n.props && String(n.props.title || '').startsWith('通道：未配置'));
  ok(snowMetric.length >= 1, '运行参数 SnowLuma 通道显示「未配置」且没有红/黄 tone', snowMetric.map((n) => n.props.className).join(','));
  const pr = procRows(tree); const pqq = pr.find((r) => r.id === 'qq');
  ok(pqq && pqq.tone === 'ok' && /SnowLuma 未连/.test(pqq.text), '进程卡：桥接进程运行中=绿，SnowLuma 未连写在说明里（不是桥接故障）', JSON.stringify(pqq));

  tree = await boot({
    config: { qq: { subsystems: qqOnly, allow: { groups: ['123456'], private: ['10001'] }, snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' } }, bili: {}, unified: {}, stamps: {} },
    overview: baseOverview({ bridge: { running: true, ok: true, port: 3100, pid: 9, snowluma: { connected: false, everConnected: true }, wakeGuard: { conversations: [] } }, subsystems: { ok: true, main: { running: true }, qq: {}, wechat: {}, bili: {}, work: {}, paint: {}, reliability: {}, kernel: {} } }),
    processes: { rows: { qq: { id: 'qq', running: true, snowluma: { connected: false, everConnected: true }, sessions: 0, queues: {} }, bili: { id: 'bili', running: false }, voice: { installed: false, running: false }, pet: { installed: false, running: false, statusKnown: true } }, counts: {} },
    health: { ok: true, events: [{ id: 'h1', gate: 'health', event: 'probe-down', level: 'L2', ack: false, applicable: true, at: nowIso, subject: { target: 'snowluma-ws:3001' }, reason: { message: 'QQ 收不到了：SnowLuma 掉线' }, recommendation: '启动 SnowLuma' }], counts: { unacked: 1 } },
  });
  p = Object.fromEntries(pills(tree).map((x) => [x.id, x])); t = Object.fromEntries(tiles(tree).map((x) => [x.id, x]));
  ok(p.qq.tone === 'bad' && p.qq.title.includes('出错：SnowLuma 掉线'), 'QQ 启用 + SnowLuma 曾连上后掉线：药丸红（真实失败）', p.qq.title);
  ok(t.qq.tone === 'bad' && t.qq.text.includes('SnowLuma 掉线'), 'SnowLuma 掉线：总控磁贴红', t.qq.text);
  ok(banners(tree).length === 1 && banners(tree)[0].props['data-health-tone'] === 'bad', 'SnowLuma 掉线的适用 probe-down：红横幅');
  const pr2 = procRows(tree).find((r) => r.id === 'qq');
  ok(pr2 && pr2.tone === 'bad' && /已掉线/.test(pr2.text), '进程卡：桥接在跑但 SnowLuma 确认掉线 → 红（含掉线说明）', JSON.stringify(pr2));
}

// F) 进程卡：启动失败（B站调度 error）→ 红；可选未安装/无法确认 → 中性
{
  const tree = await boot({
    processes: { rows: {
      qq: { id: 'qq', running: false, snowluma: {}, sessions: 0, queues: {} },
      bili: { id: 'bili', running: false, loggedIn: true, error: '调度启动失败：凭据过期' },
      voice: { id: 'voice', installed: true, running: true, ports: { voxd: true, gsv: true } },
      pet: { id: 'pet', installed: true, running: false, statusKnown: true, electronOk: false },
    }, counts: {} },
  });
  const pr = procRows(tree);
  const bili = pr.find((r) => r.id === 'bili');
  const voice = pr.find((r) => r.id === 'voice');
  const pet = pr.find((r) => r.id === 'pet');
  ok(bili && bili.tone === 'bad' && /调度出错/.test(bili.text), '进程卡：B站调度真实错误 → 红', JSON.stringify(bili));
  ok(voice && voice.tone === 'ok' && voice.text.includes('运行中'), '进程卡：语音包运行中 → 绿');
  ok(pet && pet.tone !== 'bad' && pet.tone !== 'warn' && pet.text.includes('未运行'), '进程卡：桌宠已安装未运行 → 中性（不是失败）', JSON.stringify(pet));
}

// ═══════════════════════════════════════════════════════════════════════════════
// 二、诊断页（真实 DiagnosticsTab）分组/汇总/交互/诚实文案
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 2. 诊断页（真实 client.js）');
const diagProps = (toasts) => ({ busy: '', setBusy: () => {}, toast: (m, o) => toasts.push(String(m)), reload: async () => {}, goTab: () => {} });
async function renderDiag(opts) {
  rt.reset(); resetWorld(opts);
  const toasts = [];
  const tree = await rt.render(h(pages.DiagnosticsTab, diagProps(toasts)));
  return { tree, toasts };
}
const diagRow = (tree, name) => byAttr(tree, 'data-diag-item', name)[0];
const diagDot = (row) => byClass(row, 'qbw-dot')[0];
const diagSummaryCards = (tree) => byClass(tree, 'qbw-status-card').slice(0, 4).map((c) => ({ cls: String(c.props.className || ''), text: norm(textOf(c)) }));

// G) 通过态：有 warn + optional，无 fail → 通过（无失败）；optional 中性；六子系统分组
{
  const { tree } = await renderDiag({ diag: diagOkFixture(), gates: { ok: true, events: [{ id: 'g1', gate: 'health', event: 'probe-down', level: 'L2', applicable: false, at: nowIso, reason: { message: '主循环和 QQ 桥接都没在跑（历史，已停用）' }, recommendation: '不用处理' }], counts: { unacked: 1 } } });
  const groups = byAttr(tree, 'data-diag-group').map((g) => g.props['data-diag-group']);
  ok(groups.join('|') === SIX_GROUPS.join('|'), `诊断分组=基础环境+六子系统+平台 / 需自备+安全与可选（实际 ${groups.join(' / ')}）`);
  const overall = byAttr(tree, 'data-diag-overall')[0];
  ok(overall && overall.props['data-diag-overall'] === 'ok' && /\bok\b/.test(String(overall.props.className)) && norm(textOf(overall)).includes('通过（无失败）'), '体检头：diag.ok=true → 通过（无失败）绿色徽标', overall && `${overall.props.className} ${textOf(overall)}`);
  const cards = diagSummaryCards(tree);
  ok(cards.length === 4, '诊断状态卡=4 张（必须项/建议处理/需自备可选项/通过）');
  ok(cards[0].text.includes('全部通过') && /\bgood\b/.test(cards[0].cls), '必须项卡：无 fail → 全部通过（绿）', cards[0].text);
  ok(cards[1].text.includes('1 项') && /\bwarn\b/.test(cards[1].cls), '建议处理卡：warn 1 项（黄），真实计数', cards[1].text);
  ok(cards[2].text.includes('2 项') && !/\b(warn|bad|good)\b/.test(cards[2].cls), '需自备/可选卡：optional 2 项且中性（不黄不红不绿）', `${cards[2].cls} | ${cards[2].text}`);
  ok(cards[3].text.includes('8 项') && /\bgood\b/.test(cards[3].cls), '通过卡：ok 8 项（真实计数）', cards[3].text);
  const optRow = diagRow(tree, 'B站登录（cookie）');
  ok(optRow && optRow.props['data-diag-level'] === 'optional' && optRow.props['data-diag-tone'] === 'neutral', '可选行：data-diag-level=optional / data-diag-tone=neutral');
  const optDot = diagDot(optRow);
  ok(optDot && !/\b(ok|warn|bad)\b/.test(String(optDot.props.className || '')), '可选行的圆点不带 ok/warn/bad（中性灰，不是黄）', optDot && optDot.props.className);
  ok(norm(textOf(optRow)).includes('需自备 / 可选') && norm(textOf(optRow)).includes('下一步：'), '可选行带「需自备 / 可选」徽标与下一步');
  const warnRow = diagRow(tree, '控制台令牌');
  ok(warnRow && warnRow.props['data-diag-level'] === 'warn' && warnRow.props['data-diag-tone'] === 'warn', 'warn 行：黄提示');
  const closedRow = diagRow(tree, '主循环 子系统');
  ok(closedRow && closedRow.props['data-diag-level'] === 'ok' && closedRow.props['data-diag-tone'] === 'neutral', '已关闭子系统：level=ok / tone=neutral（灰点，不是绿）');
  // 平台 / 需自备组：只有 optional → 组徽标「需自备 / 可选」中性，不假装「通过」
  const platformGroup = byAttr(tree, 'data-diag-group', '平台 / 需自备')[0];
  ok(platformGroup && norm(textOf(byClass(platformGroup, 'qbw-diag-group-head')[0])).includes('需自备 / 可选'), '只有 optional 的分组徽标=需自备 / 可选（不是绿「通过」）', platformGroup && textOf(byClass(platformGroup, 'qbw-diag-group-head')[0]));
  // 历史不适用 health 事件不进「需要你处理」
  const gateCard = byClass(tree, 'qbw-diag-card').find((c) => norm(textOf(c)).includes('需要你处理'));
  ok(gateCard && !norm(textOf(gateCard)).includes('历史，已停用') && norm(textOf(gateCard)).includes('没有需要处理的提醒'), '不适用（applicable=false）的历史看护事件不进「需要你处理」', gateCard && norm(textOf(gateCard)).slice(0, 200));
  // 文案诚实
  const text = norm(textOf(tree));
  for (const phrase of ['插件已运行后的修复入口', '不下载 GENZAI 本体', 'dist/installer/install.bat']) ok(text.includes(phrase), `诊断页常显文案：${phrase}`);
  ok(!text.includes('按四组看') && !text.includes('四子系统'), '诊断页不再出现「四组/四子系统」旧口径');
}

// H) 失败态：fail 拖红；warn/optional 仍不拖红；组徽标失败数真实
{
  const { tree } = await renderDiag({ diag: diagFailFixture() });
  const overall = byAttr(tree, 'data-diag-overall')[0];
  ok(overall && overall.props['data-diag-overall'] === 'fail' && /\bbad\b/.test(String(overall.props.className)) && norm(textOf(overall)).includes('2 项必须项失败'), '有 fail：头部徽标红并显示失败数（2 项）', overall && `${overall.props.className} ${textOf(overall)}`);
  const cards = diagSummaryCards(tree);
  ok(cards[0].text.includes('2 项失败') && /\bbad\b/.test(cards[0].cls), '必须项卡：2 项失败（红）', cards[0].text);
  ok(cards[1].text.includes('1 项') && /\bwarn\b/.test(cards[1].cls), '建议处理卡：warn 仍只黄', cards[1].text);
  ok(cards[2].text.includes('2 项') && !/\b(warn|bad|good)\b/.test(cards[2].cls), '需自备/可选卡：optional 2 项中性（不随 fail 变红/黄）', cards[2].text);
  const failRow = diagRow(tree, 'DSH 预设文件');
  ok(failRow && failRow.props['data-diag-level'] === 'fail' && failRow.props['data-diag-tone'] === 'bad', '必要失败行：level=fail / tone=bad');
  const failDot = diagDot(failRow);
  ok(failDot && /\bbad\b/.test(String(failDot.props.className || '')), '失败行圆点 red');
  const baseGroup = byAttr(tree, 'data-diag-group', '基础环境')[0];
  ok(baseGroup && norm(textOf(byClass(baseGroup, 'qbw-diag-group-head')[0])).includes('1 项失败'), '基础环境组徽标：1 项失败');
  const warnGroup = byClass(tree, 'qbw-diag-group').find((g) => g.props['data-diag-group'] === '平台 / 需自备');
  ok(warnGroup && norm(textOf(byClass(warnGroup, 'qbw-diag-group-head')[0])).includes('需自备 / 可选'), 'optional-only 分组不因 optional 变黄/红');
}

// I) 按钮真实可用：重新体检 / 只补基础项 / 备份全部配置；新手安装（基础环境）流程诚实
{
  let { tree, toasts } = await renderDiag({ diag: diagOkFixture(), installAfterRun: { running: false, startedAt: nowIso, finishedAt: nowIso, steps: installStepsFixture } });
  const refreshBtn = findButton(tree, '重新体检');
  ok(Boolean(refreshBtn), '「重新体检」按钮存在');
  world.calls.length = 0;
  await refreshBtn.props.onClick(); await rt.flush();
  ok(world.diagRefreshCalls >= 1 && world.calls.some((c) => c.method === 'GET' && c.url.includes('/diagnostics?refresh=1')), '点「重新体检」→ GET /diagnostics?refresh=1（强制刷新，不用缓存）');

  const doctorBtn = findButton(tree, '只补基础项');
  world.calls.length = 0;
  await doctorBtn.props.onClick(); await rt.flush();
  const doctorPost = world.calls.find((c) => c.method === 'POST' && c.url.includes('/diagnostics') && c.body.action === 'doctor-fix');
  ok(Boolean(doctorPost), '点「只补基础项」→ POST /diagnostics {action:"doctor-fix"}');
  ok(toasts.some((m) => m.includes('已补齐') && m.includes('生成控制台令牌')), '只补基础项成功提示进了消息台（toast）', toasts.join(' | '));

  const backupBtn = findButton(tree, '备份全部配置');
  world.calls.length = 0;
  await backupBtn.props.onClick(); await rt.flush();
  const backupPost = world.calls.find((c) => c.method === 'POST' && c.body.action === 'backup');
  ok(Boolean(backupPost) && toasts.some((m) => m.includes('已备份')), '点「备份全部配置」→ POST backup 并提示备份数');

  // 新手安装（基础环境）
  const installBtn = findButton(tree, '新手安装（基础环境）');
  ok(Boolean(installBtn), '「新手安装（基础环境）」按钮存在（文字保持）');
  ok(String(installBtn.props.title || '').includes('插件已运行后的基础环境修复入口') && String(installBtn.props.title || '').includes('dist/installer/install.bat') && String(installBtn.props.title || '').includes('不下载 GENZAI 本体'), '按钮 title 如实说明：修复入口/首次安装用发布包安装器/不下载本体');
  world.calls.length = 0;
  await installBtn.props.onClick(); await rt.flush();
  ok(world.calls.some((c) => c.method === 'POST' && c.body.action === 'install-scan'), '点「新手安装」先只读探测 SnowLuma（install-scan）');
  let modal = byAttr(tree, 'data-install-modal')[0];
  if (!modal) { tree = await rt.render(h(pages.DiagnosticsTab, diagProps(toasts))); modal = byAttr(tree, 'data-install-modal')[0]; }
  ok(Boolean(modal), '基础环境修复弹窗已打开');
  let modalText = norm(textOf(modal));
  for (const phrase of ['基础环境修复（新手安装）', '插件已经运行起来之后的「修复入口」', '不下载 GENZAI 本体', '不下载/安装 SnowLuma、模型、权重或平台', 'dist/installer/install.bat', '不会清空或覆盖已有 data/config/密钥']) {
    ok(modalText.includes(phrase), `弹窗文案包含：${phrase}`);
  }
  ok(modalText.includes('没连上本机 SnowLuma') && modalText.includes('不影响继续'), 'SnowLuma 没连上：说明不影响继续，不要求先登录才能补齐');
  ok(!/开始安装|一键安装/.test(modalText), '弹窗不再叫「一键安装/开始安装」（改为基础环境修复/开始补齐）');
  const startBtn = findButton(modal, '开始补齐');
  ok(Boolean(startBtn), '弹窗有「开始补齐」按钮');
  world.calls.length = 0;
  await startBtn.props.onClick(); await rt.flush();
  const runPost = world.calls.find((c) => c.method === 'POST' && c.body.action === 'install-run');
  ok(Boolean(runPost), '点「开始补齐」→ POST /diagnostics {action:"install-run"}');
  // 轮询：等 2.6 秒让 startInstall 的 setTimeout(2500) 轮到
  await new Promise((r) => setTimeout(r, 2600));
  tree = await rt.render(h(pages.DiagnosticsTab, diagProps(toasts)));
  modal = byAttr(tree, 'data-install-modal')[0];
  modalText = modal ? norm(textOf(modal)) : '';
  ok(modalText.includes('基础环境补齐流程结束') || modalText.includes('补齐中'), '补齐流程结束/进行中标题出现', modalText.slice(0, 80));
  const snowStep = byAttr(tree, 'data-install-step', 'snowluma')[0];
  ok(snowStep && snowStep.props['data-install-status'] === 'skipped' && norm(textOf(snowStep)).includes('○') && norm(textOf(snowStep)).includes('不下载、不安装 SnowLuma'), 'SnowLuma 步骤：skipped 显示 ○（不是 ✗），名称写明不下载、不安装', snowStep && norm(textOf(snowStep)));
  const bridgeStep = byAttr(tree, 'data-install-step', 'bridge')[0];
  ok(bridgeStep && bridgeStep.props['data-install-status'] === 'ok' && norm(textOf(bridgeStep)).includes('按需启动 QQ 桥接（不安装 SnowLuma）'), '桥接步骤：按需启动；不安装 SnowLuma');
  ok(world.diagPosts.some((b) => b.action === 'install-run' && !('qq' in b) && !('bili' in b)), 'install-run 只提交白名单/主人 QQ 选择，不提交整份配置覆盖');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 三、无头 Edge 真实布局：1440/1100/760 × 浅/深；0 横向溢出
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 3. 无头 Edge 布局（1440/1100/760 × 浅/深）');
const EDGE = [process.env.EDGE_PATH || '', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
ok(Boolean(EDGE), '渲染测量依赖本机 Edge（可用 EDGE_PATH 指定）');
if (EDGE) {
  const SHOTS = process.env.P77_S7_SHOTS ? path.resolve(String(process.env.P77_S7_SHOTS)) : '';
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
  // 用真实 Shell 渲染整壳 HTML；切到诊断页时点导航按钮。
  async function shellHtmlFor(stateId) {
    const closedSub = { main: { enabled: false }, qq: { enabled: false }, wechat: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } };
    const enabledAll = { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: true }, bili: { enabled: true }, work: { enabled: true }, paint: { enabled: true } };
    let opts = {};
    if (stateId === 'overview-closed') {
      opts = {
        config: { qq: { subsystems: closedSub, allow: { groups: [], private: [] } }, bili: {}, unified: {}, stamps: {} },
        overview: baseOverview({ bridge: { running: true, ok: true, port: 3100, pid: 7, snowluma: { connected: false, everConnected: true }, wakeGuard: { conversations: [] } }, subsystems: { ok: true, main: { running: true, error: '残留错误' }, qq: {}, wechat: {}, bili: {}, work: {}, paint: {}, reliability: {}, kernel: {} } }),
        health: { ok: true, events: [{ id: 'h1', gate: 'health', event: 'probe-down', level: 'L2', ack: false, applicable: false, at: nowIso, reason: { message: '主循环和 QQ 桥接都没在跑' } }], counts: { unacked: 0 } },
      };
    } else if (stateId === 'overview-warn') {
      opts = {
        config: { qq: { subsystems: enabledAll, allow: { groups: ['123456'], private: ['10001'] }, snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' } }, bili: {}, unified: {}, stamps: {} },
        overview: baseOverview({ subsystems: { ok: true, main: { running: false, starting: false, error: '' }, qq: {}, wechat: { dispatchError: '' }, bili: { running: false, error: '' }, work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' }, reliability: {}, kernel: {} } }),
      };
    } else if (stateId === 'overview-bad') {
      opts = {
        config: { qq: { subsystems: enabledAll, allow: { groups: ['123456'], private: ['10001'] }, snowluma: { httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001' } }, bili: {}, unified: {}, stamps: {} },
        overview: baseOverview({
          bridge: { running: true, ok: false, error: '桥接状态接口 500', port: 3100, pid: 8, snowluma: { connected: false, everConnected: true }, wakeGuard: { conversations: [] } },
          subsystems: { ok: true, main: { running: false, error: '会话创建失败' }, qq: {}, wechat: { dispatchError: '微信派发失败：503' }, bili: { running: false, error: '登录态失效' }, work: { running: false, armed: false, error: '工作区不可写' }, paint: { running: false, armed: false, error: '引擎崩溃' }, reliability: {}, kernel: {} },
        }),
        health: { ok: true, events: [{ id: 'h1', gate: 'health', event: 'probe-down', level: 'L2', ack: false, applicable: true, at: nowIso, subject: { target: 'bridge:3100' }, reason: { message: '主循环和 QQ 桥接都没在跑' }, recommendation: '点「查看桥接」或到控制台手动启动；看护只报告，不会自己拉起。' }], counts: { unacked: 1 } },
        processes: { rows: {
          qq: { id: 'qq', running: true, ok: false, error: '桥接状态接口 500', port: 3100, snowluma: { connected: false, everConnected: true }, sessions: 0, queues: {} },
          bili: { id: 'bili', running: false, error: '登录态失效' },
          voice: { id: 'voice', installed: false, running: false },
          pet: { id: 'pet', installed: false, running: false, statusKnown: true },
        }, counts: {} },
      };
    } else if (stateId === 'diag-ok') {
      opts = { diag: diagOkFixture(), gates: { ok: true, events: [], counts: {} } };
    } else if (stateId === 'diag-bad') {
      opts = { diag: diagFailFixture() };
    }
    rt.reset(); resetWorld(opts);
    let tree = await Shell();
    if (stateId.startsWith('diag')) {
      const nav = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes('诊断'))[0];
      if (!nav) throw new Error('找不到导航「诊断」');
      await nav.props.onClick(); await rt.flush();
      tree = await rt.render(h(pages.Shell));
      await rt.flush();
    }
    return toHtml(tree);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s7-edge-'));
  if (!profile.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时 profile 越界');
  const metricScript = `<script>window.addEventListener('load',function(){setTimeout(function(){
  function rect(el){if(!el)return null;var r=el.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),w:Math.round(r.width),h:Math.round(r.height)};}
  var de=document.documentElement,b=document.body,body=document.querySelector('.qbw-main .qbw-body');
  var m={vw:innerWidth,vh:innerHeight,overflowX:Math.max(de.scrollWidth-de.clientWidth,b.scrollWidth-de.clientWidth),bodyClientH:body?body.clientHeight:0,bodyScrollH:body?body.scrollHeight:0};
  var page=document.querySelector('.qbw-page');m.pageScrollW=page?page.scrollWidth:0;m.pageClientW=page?page.clientWidth:0;
  m.banner=document.querySelectorAll('.qbw-health-banner').length;
  m.tiles=Array.prototype.slice.call(document.querySelectorAll('[data-subsys-tile]')).map(function(x){return {id:x.getAttribute('data-subsys-tile'),tone:x.getAttribute('data-tone'),w:Math.round(x.getBoundingClientRect().width),h:Math.round(x.getBoundingClientRect().height),overflow:x.scrollWidth-x.clientWidth};});
  m.pills=Array.prototype.slice.call(document.querySelectorAll('[data-subsys-pill]')).map(function(x){return {id:x.getAttribute('data-subsys-pill'),tone:x.getAttribute('data-tone'),w:Math.round(x.getBoundingClientRect().width),h:Math.round(x.getBoundingClientRect().height),right:Math.round(x.getBoundingClientRect().right)};});
  m.cards=Array.prototype.slice.call(document.querySelectorAll('.qbw-status-card')).map(function(x){return {w:Math.round(x.getBoundingClientRect().width),h:Math.round(x.getBoundingClientRect().height),tone:(x.className.match(/\\b(good|warn|bad)\\b/)||[])[1]||'',text:x.textContent.slice(0,60)};});
  m.diagGroups=Array.prototype.slice.call(document.querySelectorAll('[data-diag-group]')).map(function(x){return x.getAttribute('data-diag-group');});
  m.diagRows=document.querySelectorAll('[data-diag-item]').length;
  m.diagItemsOverflow=Array.prototype.slice.call(document.querySelectorAll('[data-diag-item]')).filter(function(x){return x.scrollWidth-x.clientWidth>1;}).length;
  m.tilesOverflow=m.tiles.filter(function(x){return x.overflow>1;}).length;
  m.pillOut= m.pills.filter(function(x){return x.right>innerWidth+1||x.w<=0||x.h<=0;}).length;
  m.hero=document.querySelector('[data-hero=life]');m.heroTone=m.hero?(m.hero.className.match(/is-(good|warn|bad)/)||[])[1]||'':'';
  m.tileTones=m.tiles.map(function(x){return x.tone;}).join(',');
  m.pillTones=m.pills.map(function(x){return x.tone;}).join(',');
  var pre=document.createElement('pre');pre.id='metrics';pre.style.display='none';pre.textContent=JSON.stringify(m);b.appendChild(pre);
},320);});</script>`;
  const runEdge = (inner, theme, w, hh, shotPath = '') => {
    const file = path.join(profile, `page-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"${theme === 'dark' ? ' style="color-scheme:dark"' : ''}><head><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--qbw-surface);overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body${theme === 'dark' ? ' data-ds-dark-theme' : ''}><div class="qbw-panel-host" style="height:100vh">${inner}</div>${metricScript}</body></html>`, 'utf8');
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--window-size=${w},${hh}`, '--virtual-time-budget=2600', '--dump-dom'];
    if (shotPath) args.push(`--screenshot=${shotPath}`);
    args.push('file:///' + file.replace(/\\/g, '/'));
    const res = spawnSync(EDGE, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 60 * 1024 * 1024 });
    try { fs.rmSync(file, { force: true }); } catch {}
    const mm = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(String(res.stdout || ''));
    if (!mm) return null;
    try { return JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch { return null; }
  };
  try {
    const states = ['overview-closed', 'overview-warn', 'overview-bad', 'diag-ok', 'diag-bad'];
    const htmlByState = {};
    for (const id of states) htmlByState[id] = await shellHtmlFor(id);
    ok(htmlByState['overview-closed'].includes('qbw-app') && htmlByState['overview-closed'].includes('data-subsys-tile="main"'), '整壳 HTML 导出：开关页（全关中性态）');
    ok(htmlByState['overview-bad'].includes('qbw-health-banner is-bad'), '整壳 HTML 导出：开关页（失败+红横幅）');
    ok(htmlByState['diag-ok'].includes('data-diag-group="主循环"') && htmlByState['diag-bad'].includes('data-diag-overall="fail"'), '整壳 HTML 导出：诊断页（通过态/失败态）');
    const report = [];
    for (const id of states) {
      for (const theme of ['light', 'dark']) {
        for (const [w, hh] of [[1440, 1000], [1100, 900], [760, 1000]]) {
          const tag = `${id} ${theme} ${w}×${hh}`;
          const shot = SHOTS ? path.join(SHOTS, `${id}-${theme}-${w}x${hh}.png`) : '';
          const m = runEdge(htmlByState[id], theme, w, hh, shot);
          if (!m) { ok(false, `${tag}：Edge 度量失败`); continue; }
          report.push({ tag, state: id, theme, w, hh, ...m });
          ok(m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1, `${tag}：0 横向溢出（root ${m.overflowX} / page ${m.pageScrollW}≤${m.pageClientW}）`);
          ok(m.tilesOverflow === 0 && m.pillOut === 0, `${tag}：无磁贴/药丸溢出或出视口（tilesOverflow ${m.tilesOverflow} / pillOut ${m.pillOut}）`);
          if (id.startsWith('overview')) {
            ok(m.tiles.length === 7 && m.tiles.every((x) => x.w > 0 && x.h > 0), `${tag}：7 个总控磁贴可见（含默认关的游戏）`);
            ok(m.pills.length === 7 && m.pills.every((x) => x.w > 0 && x.h > 0), `${tag}：7 个顶栏药丸可见（含默认关的游戏）`);
            if (id === 'overview-closed') {
              ok(m.banner === 0 && m.tileTones === 'neutral,neutral,neutral,neutral,neutral,neutral,neutral' && m.pillTones === 'neutral,neutral,neutral,neutral,neutral,neutral,neutral', `${tag}：全关无红条、磁贴/药丸全中性（${m.tileTones} | ${m.pillTones}）`);
              ok(m.heroTone === '', `${tag}：生命状态卡中性`);
            } else if (id === 'overview-warn') {
              ok(m.banner === 0 && m.tileTones === 'warn,warn,warn,warn,warn,warn,neutral' && m.pillTones === 'warn,warn,warn,warn,warn,warn,neutral', `${tag}：启用未跑全黄无红条（游戏默认关→中性；${m.tileTones}）`);
              ok(m.heroTone === 'warn', `${tag}：生命状态卡黄色提示`);
            } else {
              ok(m.banner === 1 && m.tileTones === 'bad,bad,bad,bad,bad,bad,neutral' && m.pillTones === 'bad,bad,bad,bad,bad,bad,neutral', `${tag}：真实失败全红 + 红横幅（游戏默认关→中性；${m.tileTones}）`);
              ok(m.heroTone === 'bad' && m.cards.filter((c) => c.tone === 'bad').length >= 2, `${tag}：生命状态卡红 + 状态卡有红`);
            }
          } else {
            ok(m.diagGroups.join('|') === SIX_GROUPS.join('|') && m.diagRows >= 8 && m.diagItemsOverflow === 0, `${tag}：诊断 9 组 / ${m.diagRows} 行 / 无行溢出`);
            ok(m.cards.length === 4 && m.cards.every((c) => c.w > 0 && c.h > 0), `${tag}：诊断 4 张汇总卡可见`);
            if (id === 'diag-ok') ok(m.cards[0].tone === 'good' && m.cards[1].tone === 'warn' && m.cards[2].tone === '' && m.cards[3].tone === 'good', `${tag}：通过态卡片色调 绿/黄/中性/绿`);
            if (id === 'diag-bad') ok(m.cards[0].tone === 'bad' && m.cards[2].tone === '', `${tag}：失败态必须项卡红、需自备卡中性`);
          }
        }
      }
    }
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify(report, null, 2));
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

// 静态小检查：真值表模块/前端文件存在，避免以后有人绕开
ok(ui('03b-status.js').includes('function deriveSubsystemStatus') && ui('03b-status.js').includes('function deriveQqStatus') && ui('03b-status.js').includes('function deriveWechatStatus'), '前端镜像 03b-status.js 存在三合一真值函数');
ok(ui('03b-status.js').includes('countsAsIssue: t === "bad"'), '前端镜像：只有 bad 计入要处理/失败统计');

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s7-health-ui：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
process.exit(0);
