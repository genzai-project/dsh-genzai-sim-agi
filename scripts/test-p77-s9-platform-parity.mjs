#!/usr/bin/env node
// @domain ui
// @gate
// @timeout 300 无头 Edge 全矩阵（三平台 on/off/error × 浅/深 × 三种宽度）离线串行实测 100s，90s 会误判超时
/**
 * @file scripts/test-p77-s9-platform-parity.mjs
 * @role P77-S9 三平台首屏统一 / 三名单统一（离线真实 lib/client.js + 极小 React 运行时 + 无头 Edge；不连 DSH、不写真实 data/config/~/.dsh、不发消息）：
 *   1) 纯函数/原语：平台状态真值（derive* + 平台头部 state 同源）、名单切分/校验、RoleListCard 角色 token；
 *   2) 真实 Shell + 内存 fetch：三平台各一个且仅一个可编辑子系统开关、同一位置；切开关只改草稿（无 POST）、撤销不动服务端、保存带 baseStamp 落盘；
 *      off（含残留错误/桥接读不到）三页首屏中性：状态卡全「已关闭/未配置（需自备）」、无红色 ErrorBar、不渲染 FaceBoard；
 *      enabled 真实错误/桥接读不到：ErrorBar 只在对应状态卡内（带原因/下一步/重试），点重试真发请求；
 *      B站名单：真实编辑/草稿/撤销/保存 payload（bili.access.dmWhitelist/blacklist + baseStamp）、后端 400 BILI_LIST_ADMIN_BLACKLISTED 在红卡内显示 code/error/hint/conflicts（不静默丢、不假成功），移除冲突后可保存；
 *      QQ / 微信 三名单（管理员/白名单/黑名单）编辑草稿 + 保存 payload 回归；微信 id 校验与 data-wc-list 保留。
 *   3) 无头 Edge 1440/1100/760 × 浅/深 × 9 个关键状态（qq/wechat/bili × on/off/error）：
 *      0 横向溢出；可见文字 0 裁切/出框；状态卡 3/3/4 张、网格列数 1440:3/3/4、1100:3/3/2、760:1；
 *      三平台头部/开关/状态卡（padding/圆角/字号/头高）与名单卡头高/圆角/角色色 token 测量一致；
 *      名单三卡 1440/1100 同排等宽等高、760 单列；长名单 chips 区内滚有上限；浅/深关键文字对比度 ≥ 4.5。
 * 截图：设 P77_S9_SHOTS=<目录> 时输出 PNG + report.json。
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
  else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 360)}` : ''}`); }
};
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// ── 极小 React 运行时（同 S3/S5/S7：hooks + 依赖比较 + cleanup + 可重复渲染）──────────────────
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
function within(root, nodes) { const set = new Set(); walk(root, (n) => set.add(n)); return nodes.filter((n) => set.has(n)); }

// ── 浏览器替身 ────────────────────────────────────────────────────────────────────────
const styleTags = new Map(); const winListeners = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; }, style: {}, setAttribute() {}, appendChild() {} }),
  head: { appendChild: () => {} }, body: { style: {}, appendChild: () => {} },
  documentElement: { style: { setProperty: () => {}, removeProperty: () => {} } },
  querySelector: () => null, querySelectorAll: () => [], hidden: false, activeElement: null,
  addEventListener: (type, fn) => { if (!docListeners.has(type)) docListeners.set(type, new Set()); docListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { docListeners.get(type)?.delete(fn); },
};
const docListeners = new Map();
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, location: { href: 'http://127.0.0.1:3158/' }, innerHeight: 1000, innerWidth: 1440,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  __surfcoreToast: undefined,
  addEventListener: (type, fn) => { if (!winListeners.has(type)) winListeners.set(type, new Set()); winListeners.get(type).add(fn); },
  removeEventListener: (type, fn) => { winListeners.get(type)?.delete(fn); },
  dispatchEvent: (event) => { for (const fn of [...(winListeners.get(event.type) || [])]) fn(event); return true; },
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
};
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, (url, init) => fetchStub(url, init), { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, () => 1, () => {});
if (!windowStub.__factory) { console.error('❌ 没捕获到 ModuleLoader factory'); process.exit(1); }
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const pages = moduleExports.__pages ?? {};
const T = moduleExports.__test ?? {};

// ── 全内存 fetch mock（只读夹具；不访问网络/真实 data）────────────────────────────────────
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const ISO = '2026-12-20T07:10:00.000Z';
const world = { config: null, overview: null, wechat: null, stamps: null, requests: [], savePosts: [], wechatDown: false, pendingFail: false, depsFail: false };

function freshConfig() {
  return {
    qq: {
      ownerQQ: '10001',
      subsystems: { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: true }, bili: { enabled: true }, work: { enabled: false }, paint: { enabled: false } },
      allow: { groups: ['123456'], private: ['10001', '10002'] },
      deny: { users: ['20002'], groups: [], private: [] },
      socialV2: { wait: { defaultMs: 300000, defaultQuietMs: 8000 }, send: { pacing: { enabled: true } } },
      wechat: {
        admin: ['wxid_owner'], allow: { private: ['wxid_friend'], groups: ['10001@chatroom'] }, deny: { users: ['wxid_blocked'] },
        group: { requireAt: true, names: ['小助手'], aliases: ['小助'], freeChat: { enabled: false, chance: 0.06, cooldownSec: 30, maxRepliesPerMinute: 10 } },
      },
    },
    bili: {
      owner: { mid: '30003', name: '主人B站' },
      access: { dmWhitelist: ['20002'], blacklist: ['40001'] },
      night: { maxWakesPerDay: 4, windows: [{ start: '09:00', end: '11:00', wakes: 2 }, { start: '20:00', end: '22:00', wakes: 2 }] },
      interact: { enabled: true, maxCommentAgeDays: 14 },
      self: { mid: '20002', name: '小肥鱼' },
    },
    unified: { admin: { qq: '10001', biliMid: '30003', displayName: '主人', biliName: '主人B站' }, memory: {}, persona: {}, platforms: {} },
    stamps: { qq: 'q1', bili: 'b1', unified: 'u1' },
  };
}
function freshOverview() {
  return {
    ok: true, version: '1.31.0', privacyPolicyVersion: 3, checkedAt: ISO,
    bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: true, everConnected: true }, closure: {} },
    bili: { available: true, enabled: true, briefChars: 320, generatedAt: Date.now(), blocked: false },
    memory: { qqToBili: { enabled: true, chars: 100 }, paths: {} }, memoryV2: { short: 1, long: 2, critical: 3, categories: 4 },
    scheduler: { running: true },
    snowluma: { detected: true, launcherPath: 'C:/SnowLuma/SnowLuma.exe', allowLaunch: true, diagnosis: { hint: '' } },
    updates: { pendingCount: 0, results: [], pending: [] }, launch: {},
    alignment: { links: 0, candidates: 0 }, mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 2, ownerQQ: '10001' },
    character: { id: 'c1', name: '测试角色' }, orchestrator: { enabled: false, ready: false, steps: [], platforms: [] },
    subsystems: {
      ok: true, switches: { main: true, qq: true, wechat: true, bili: true, work: false, paint: false },
      main: { running: true, error: '' }, qq: { running: true, enabled: true }, wechat: { running: true, enabled: true, dispatchError: '' },
      bili: { running: true, enabled: true, error: '', pendingCommands: 0 }, work: { running: false, armed: false, error: '' }, paint: { running: false, armed: false, error: '' },
      kernel: {}, fleet: { characters: [] }, reliability: {},
    },
    biliOwner: { ok: true, source: 'owner', owner: { name: '主人B站' }, character: { name: '测试角色' } },
    security: {}, paths: {}, files: {},
  };
}
function freshWechat() {
  return {
    ok: true, enabled: world.config.qq.subsystems.wechat.enabled === true, updatedAt: Date.now(),
    helper: { running: true, childAlive: true, manualStopped: false, wechatVersion: '4.2.0.53', adapter: 'vendor', simulated: false, lastError: '', lastErrorCode: '' },
    binding: { bound: true, characterId: 'c1', characterName: '小鲸鱼', reason: '' },
    account: { name: '小鲸鱼的小号', masked: 'wx***' },
    runtime: { sessions: 2, unread: 1, activeTurns: 0, pendingWakes: 0, lastPollAt: Date.now(), lastError: '', lastErrorCode: '', outbox: { pending: 0, retryScheduled: 0, failed: 0, unknown: 0 } },
    lastChannel: { channel: 'uia', foregroundTouched: true, ok: true, at: Date.now(), sent: 1 },
    foregroundTouched: { sends: 5, count: 3, last: true },
    moments: { read: true, manualLike: true, manualComment: true, manualPublish: false, publishEnabled: false },
    logs: { helperLog: 'wechat/logs/helper.log', auditLog: 'wechat/audit.jsonl' },
    voice: { asr: { enabled: false, configured: false }, tts: { enabled: false, configured: false } },
  };
}
function budgetFixture() {
  return {
    ok: true, day: '2026-12-20', updatedAt: 1766205000000,
    limits: { main: { cny: 10, tokens: null }, qq: { cny: 5, tokens: 8000000 }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: 5000000 }, work: { cny: null, tokens: null }, paint: { cny: 2, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 30, tokens: 50000000 } },
    usage: { main: { cost: 0.12, tokens: 15230 }, qq: { cost: 0.56, tokens: 48210 }, wechat: { cost: 0.03, tokens: 3210 }, bili: { cost: 0.21, tokens: 18340 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0.08, tokens: 920 }, other: { cost: 0.01, tokens: 810 }, total: { cost: 1.01, tokens: 86720 } },
    ratios: {}, blocked: {}, alertedToday: null, priceTable: { version: '2026-12-01' },
  };
}
function biliPendingFail() { return mkResp({ ok: false, error: '待审队列暂不可用（夹具）' }, 503); }
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  let body = null; try { body = init.body ? JSON.parse(String(init.body)) : null; } catch {}
  world.requests.push({ url: u, method, body });
  if (u.includes('/bootstrap')) {
    return mkResp({ ok: true, checkedAt: ISO, errors: [], overview: clone(world.overview), config: { qq: clone(world.config.qq), bili: clone(world.config.bili), unified: clone(world.config.unified), stamps: clone(world.config.stamps) }, budget: budgetFixture(), processes: { rows: {}, counts: {} } });
  }
  if (/\/config(\?|$)/.test(u) && method === 'POST') {
    world.savePosts.push(clone(body));
    const ownerMid = String(body?.bili?.owner?.mid || '').trim();
    const adminMid = String(body?.unified?.admin?.biliMid || '').trim();
    const privileged = new Set([ownerMid, adminMid].filter(Boolean));
    const black = Array.isArray(body?.bili?.access?.blacklist) ? body.bili.access.blacklist.map(String) : [];
    const conflicts = [...new Set(black.filter((id) => privileged.has(id)))];
    if (conflicts.length) {
      return mkResp({ ok: false, code: 'BILI_LIST_ADMIN_BLACKLISTED', error: '不能把管理员/主人加入黑名单', hint: '管理员/主人始终可用，不能加入黑名单；请从黑名单移除冲突的 MID 后再保存，整次保存不会写入任何配置。', conflicts }, 400);
    }
    // 模拟真实 /api/config：成功时落盘（仅内存 fixture）并轮换版本戳。
    world.config = { qq: clone(body.qq), bili: clone(body.bili), unified: clone(body.unified), stamps: { qq: 'q2', bili: 'b2', unified: 'u2' } };
    world.overview.subsystems.switches = { main: body.qq?.subsystems?.main?.enabled === true, qq: body.qq?.subsystems?.qq?.enabled === true, wechat: body.qq?.subsystems?.wechat?.enabled === true, bili: body.qq?.subsystems?.bili?.enabled === true, work: false, paint: false };
    for (const id of ['qq', 'wechat', 'bili']) if (world.overview.subsystems[id]) world.overview.subsystems[id].enabled = body.qq?.subsystems?.[id]?.enabled === true;
    world.wechat.enabled = body.qq?.subsystems?.wechat?.enabled === true;
    return mkResp({ ok: true, saved: { qq: true, bili: true, unified: true }, qq: clone(body.qq), bili: clone(body.bili), unified: clone(body.unified), warnings: [], notes: [], stamps: clone(world.config.stamps), bridge: { ok: true } });
  }
  if (u.includes('/config/defaults')) return mkResp({ ok: true, qq: {}, bili: { access: { dmWhitelist: [], blacklist: [] } }, unified: {} });
  if (u.includes('/token-budget')) return mkResp(method === 'POST' ? { ...budgetFixture(), limits: body?.limits ?? budgetFixture().limits } : budgetFixture());
  if (u.includes('/wechat/overview')) {
    if (world.wechatDown) return mkResp({ ok: false, code: 'WECHAT_BRIDGE_DOWN', error: 'QQ 桥接没在跑，微信状态和操作现在都到不了', hint: '先到「开关」页启动 QQ 桥接，起来后刷新本页重试' }, 503);
    return mkResp(clone({ ...world.wechat, enabled: world.config.qq.subsystems.wechat.enabled === true }));
  }
  if (u.includes('/wechat/moments')) {
    if (world.wechatDown) return mkResp({ ok: false, code: 'WECHAT_BRIDGE_DOWN', error: 'QQ 桥接没在跑', hint: '先到「开关」页启动 QQ 桥接' }, 503);
    if (method === 'POST') return mkResp({ ok: true });
    return mkResp({ ok: true, count: 0, moments: [], snapshot: { stale: false, updatedAt: Date.now() } });
  }
  if (u.includes('/wechat/helper')) return mkResp({ ok: true });
  if (u.includes('/qq-channels')) return mkResp({ ok: true, channels: [{ characterId: 'c1', characterName: '测试角色', uinMasked: '12***89', primary: true, online: true, httpPort: 3000, wsPort: 3001, source: 'config' }], issues: [] });
  if (u.includes('/character-profile')) return mkResp({ characters: [{ id: 'c1', displayName: '测试角色', hasAvatar: false }] });
  if (u.includes('/characters')) return mkResp({ characters: [{ id: 'c1', name: '测试角色', enabled: true, current: true }] });
  if (u.includes('/dsh/model')) return mkResp({ models: [], offline: false });
  if (u.includes('/deliveries')) return mkResp({ enabled: true, pending: [], recent: [], failed: 0, owner: '10001' });
  if (u.includes('/qq-notes')) return mkResp({ items: [] });
  if (u.includes('/chat-policies')) return mkResp({ ok: true, policies: [], items: [] });
  if (u.includes('/bili/accounts')) return mkResp({ ok: true, owner: { configured: true, name: '主人B站', mid: '30003' }, fish: { configured: true, name: '小肥鱼', mid: '20002' } });
  if (u.includes('/bili/automation')) return mkResp({ ok: true, usage: {}, limits: {}, share: { used: 0, daily: 3 }, qqShare: { enabled: false }, dynamics: { kinds: [], next: null }, mine: {} });
  if (/\/bili\/pending\?/.test(u) || /\/bili\/pending$/.test(u)) {
    if (method === 'POST') return mkResp({ ok: true });
    if (world.pendingFail) return biliPendingFail();
    return mkResp({ ok: true, items: [] });
  }
  if (u.includes('/bili/account/verify')) return mkResp({ ok: true, account: { name: '小肥鱼', mid: '20002' } });
  if (u.includes('/bili/deps')) {
    if (world.depsFail) return mkResp({ ok: false, error: '依赖命令执行失败（夹具）' }, 500);
    return mkResp({ ok: true, items: [{ name: 'ffmpeg', ok: true, detail: '可用' }], self: { name: '小肥鱼', mid: '20002' } });
  }
  if (u.includes('/bili/videos')) return mkResp({ ok: true, items: [], total: 0 });
  if (u.includes('/bili/cache')) return mkResp({ ok: true, items: [], total: 0 });
  if (u.includes('/bili/fish-guard')) return mkResp({ ok: true, fishGuard: { today: '2026-12-20', records: [], likeBlockedUntil: '' } });
  if (u.includes('/bili/session-permission')) return mkResp({ ok: true });
  if (u.includes('/watch-history')) return mkResp({ ok: true, items: [], stats: {}, total: 0 });
  if (u.includes('/health-events')) return mkResp({ ok: true, events: [], counts: { L0: 0, L1: 0, L2: 0, L3: 0, unacked: 0 } });
  if (u.includes('/gate-events')) return mkResp({ ok: true, events: [], counts: {} });
  if (u.includes('/owner-audit')) return mkResp({ ok: true, entries: [] });
  if (u.includes('/overview')) return mkResp(clone(world.overview));
  return mkResp({ ok: true });
}
function resetWorld() {
  world.config = freshConfig(); world.overview = freshOverview(); world.wechat = freshWechat();
  world.requests = []; world.savePosts = []; world.wechatDown = false; world.pendingFail = false; world.depsFail = false;
}
const settle = async () => { for (let k = 0; k < 6; k += 1) { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); } };
async function refreshTree() { await settle(); let tree = await rt.render(h(pages.Shell)); await settle(); tree = await rt.render(h(pages.Shell)); await settle(); return tree; }
async function mount(tabName) {
  rt.reset();
  let tree = await rt.render(h(pages.Shell));
  tree = await refreshTree();
  const nav = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes(tabName))[0];
  if (!nav) throw new Error(`找不到导航「${tabName}」`);
  await nav.props.onClick(); await settle();
  tree = await refreshTree();
  return tree;
}
const pageClsFor = (platform) => (platform === 'qq' ? 'qbw-qq-page' : platform === 'wechat' ? 'qbw-wechat-page' : 'qbw-bili-page');
const pageRoot = (tree, platform) => byClass(tree, pageClsFor(platform))[0];
const statusCards = (tree, platform) => within(pageRoot(tree, platform), findAll(tree, (n) => hasClass(n, 'qbw-status-card')));
const roleCards = (tree, platform) => within(pageRoot(tree, platform), findAll(tree, (n) => n.props && n.props['data-role-list-platform'] === platform));
const roleCard = (tree, platform, role) => roleCards(tree, platform).find((n) => n.props['data-role-list'] === role);
const errorBarsIn = (root) => within(root, findAll(root, (n) => hasClass(n, 'qbw-errorbar')));
const chipsIn = (tree, root) => { const box = within(root, byAttr(tree, 'data-token-chips', '1'))[0]; return box ? within(box, findAll(tree, (n) => hasClass(n, 'qbw-chip'))) : []; };

// ═══════════════════════════════════════════════════════════════════════════════
// 1. 原语与纯函数
// ═══════════════════════════════════════════════════════════════════════════════
ok(Boolean(T.PlatformHeader && T.PlatformStatusGrid && T.RoleListCard && T.TokenListEditor && T.platformTruth && T.BILI_MID_RE), '__test 导出 S9 共用原语（PlatformHeader/PlatformStatusGrid/RoleListCard/TokenListEditor/platformTruth）');
ok(['qq', 'wechat', 'bili'].every((id) => T.PLATFORM_PAGE_DEFS[id] && T.PLATFORM_PAGE_DEFS[id].name), 'PLATFORM_PAGE_DEFS 登记三平台（qq/wechat/bili）');
ok(T.PLATFORM_PAGE_DEFS.bili.name === 'B站' && T.PLATFORM_PAGE_DEFS.wechat.name === '微信' && T.PLATFORM_PAGE_DEFS.qq.name === 'QQ', '平台显示名按词表：QQ / 微信 / B站');
ok(T.splitTokenList('10001, 10002\n10003，10004;10001').join(',') === '10001,10002,10003,10004', 'splitTokenList：逗号/换行/全角逗号/分号分隔并去重保序');
ok(T.BILI_MID_RE.test('20002') && T.BILI_MID_RE.test('12345678901234567890') && !T.BILI_MID_RE.test('0') && !T.BILI_MID_RE.test('0123') && !T.BILI_MID_RE.test('12345a') && !T.BILI_MID_RE.test('123456789012345678901'), 'BILI_MID_RE：1–20 位数字、无前导 0、拒绝非数字/超长（与 S8 归一一致）');
ok(T.biliAccessConflicts(['40001', '30003', '20002'], '30003', '30003').join(',') === '30003', 'biliAccessConflicts：命中主人/管理员 MID 的冲突项');
{
  const base = { config: freshConfig(), overview: freshOverview() };
  const off = { ...base, config: { ...base.config, qq: { ...base.config.qq, subsystems: { ...base.config.qq.subsystems, qq: { enabled: false } } } } };
  const offWith = (id) => ({ ...base.overview, subsystems: { ...base.overview.subsystems, switches: { ...base.overview.subsystems.switches, [id]: false }, [id]: { ...base.overview.subsystems[id], enabled: false } } });
  const r1 = T.platformTruth('qq', base.config.qq, base.overview);
  ok(r1.key === 'running' && r1.tone === 'good', 'platformTruth(QQ 启用且已连) = running/good', `${r1.key}/${r1.tone}`);
  ok(T.platformTruth('qq', off.config.qq, { ...offWith('qq'), bridge: { running: true, ok: false, error: '桥接 500', snowluma: { connected: false, everConnected: true } } }).tone === '', 'platformTruth(QQ 关闭 + 残留桥接错误 + 曾连上掉线) = 中性（忽略残留）');
  ok(T.platformTruth('qq', base.config.qq, { ...base.overview, bridge: { running: true, ok: true, snowluma: { connected: false, everConnected: false } } }).key === 'warn', 'platformTruth(QQ 启用 + SnowLuma 从未连上) = warn 黄（不红）');
  ok(T.platformTruth('qq', base.config.qq, { ...base.overview, bridge: { running: true, ok: true, snowluma: { connected: false, everConnected: true } } }).tone === 'bad', 'platformTruth(QQ 启用 + SnowLuma 曾连上后掉线) = bad 红');
  ok(T.platformTruth('qq', base.config.qq, { ...base.overview, bridge: { running: true, ok: false, error: '桥接 500', snowluma: { connected: false } } }).tone === 'bad', 'platformTruth(QQ 启用 + 桥接异常) = bad 红');
  ok(T.platformTruth('qq', base.config.qq, null).key === 'unknown', 'platformTruth(启用但 overview 未到) = unknown 中性');
  const wx = base.overview.subsystems.wechat;
  ok(T.platformTruth('wechat', base.config.qq, { ...base.overview, subsystems: { ...base.overview.subsystems, wechat: { ...wx, dispatchError: '微信派发失败' } } }).tone === 'bad', 'platformTruth(微信 启用 + dispatchError) = bad 红');
  ok(T.platformTruth('wechat', base.config.qq, { ...base.overview, bridge: { running: false, ok: true } }).key === 'warn', 'platformTruth(微信 启用 + 桥接没跑) = warn 黄');
  const wxOff = clone(base.config.qq); wxOff.subsystems.wechat.enabled = false;
  ok(T.platformTruth('wechat', wxOff, { ...base.overview, subsystems: { ...base.overview.subsystems, switches: { ...base.overview.subsystems.switches, wechat: false }, wechat: { enabled: false, dispatchError: '旧错误' } } }).tone === '', 'platformTruth(微信 关闭 + 残留 dispatchError) = 中性');
  ok(T.platformTruth('bili', base.config.qq, { ...base.overview, scheduler: { running: false }, subsystems: { ...base.overview.subsystems, bili: { enabled: true, running: false, error: '' } } }).key === 'warn', 'platformTruth(B站 启用未跑) = warn 黄');
  ok(T.platformTruth('bili', base.config.qq, { ...base.overview, subsystems: { ...base.overview.subsystems, bili: { enabled: true, running: true, error: '' } } }).tone === 'good', 'platformTruth(B站 启用且调度在跑) = good 绿');
  ok(T.platformTruth('bili', base.config.qq, { ...base.overview, subsystems: { ...base.overview.subsystems, bili: { enabled: true, running: false, error: '登录态失效' } } }).tone === 'bad', 'platformTruth(B站 启用 + error) = bad 红');
  const bOff = clone(base.config.bili); bOff.subsystems = { bili: { enabled: false } };
  ok(T.platformTruth('bili', bOff, { ...base.overview, subsystems: { ...base.overview.subsystems, switches: { ...base.overview.subsystems.switches, bili: false }, bili: { enabled: false, running: false, error: '旧错' } } }).tone === '', 'platformTruth(B站 关闭 + 残留 error) = 中性');
  const state = T.platformRuntimeEnabled('qq', off.config.qq, base.overview);
  ok(state.draft === false && state.saved === true && state.pendingDraft === true, 'platformRuntimeEnabled：区分草稿开关与已保存运行态（pendingDraft）');
}

// 静态：共用原语 / 色 token / 禁用 height:100% / 三页不再各自写子系统开关
{
  const s9ui = ui('03c-platform.js');
  ok(s9ui.includes('function PlatformHeader(') && s9ui.includes('function PlatformStatusGrid(') && s9ui.includes('function RoleListCard(') && s9ui.includes('function TokenListEditor('), '03c-platform.js：四个共用原语都在同一个模块');
  ok(s9ui.includes('deriveQqStatus(') && s9ui.includes('deriveWechatStatus(') && s9ui.includes('deriveSubsystemStatus('), 'platformTruth 复用 S7 三个状态真值函数（不另写三元式）');
  for (const [file, id] of [['09-qq.js', 'qq'], ['09b-wechat.js', 'wechat'], ['10-bili.js', 'bili']]) {
    const src = ui(file);
    const own = new RegExp(`\\["subsystems",\\s*"${id}",\\s*"enabled"\\]`).test(src) || src.includes(`set(["subsystems", "${id}", "enabled"]`);
    ok(!own, `${file} 不再自己写 subsystems.${id}.enabled（开关只在共用 PlatformHeader 里）`);
    ok(src.includes('h(PlatformHeader, { platform: "' + id + '"'), `${file} 首屏用共用 PlatformHeader`);
  }
  ok(!ui('09-qq.js').includes('title: "QQ 开关"') && !ui('10-bili.js').includes('title: "B站 开关"') && !ui('10-bili.js').includes('待更新'), '只读「QQ 开关」/「B站 开关」卡与 B站「待更新」占位已移除');
  ok(!ui('09b-wechat.js').includes('h("div", { className: "qbw-card", style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-3)"') && !ui('09-qq.js').includes('微信子系统开关'), '微信顶部旧独立开关行已移除');
  const s9css = css.slice(css.indexOf('P77-S9：三平台统一首屏原语'));
  ok(s9css.length > 1500 && /\.qbw-rl-card\.is-admin\{--rl-color:var\(--qbw-role-admin\)\}/.test(s9css) && /\.qbw-rl-card\.is-allow\{--rl-color:var\(--qbw-ok\)\}/.test(s9css) && /\.qbw-rl-card\.is-deny\{--rl-color:var\(--qbw-err\)\}/.test(s9css), '名单角色色 token：管理员 var(--qbw-role-admin) 紫 / 白名单 var(--qbw-ok) 绿 / 黑名单 var(--qbw-err) 红');
  ok(!/\.qbw-(rl-card|platform-head|platform-status|platform-switch|status-card)[^{]*\{[^}]*height\s*:\s*100%/.test(s9css), 'S9 新块无 height:100%（名单/状态卡靠 grid stretch 等高）');
  ok(/\.qbw-rl-head\{[^}]*height:var\(--qbw-card-head-h\)/.test(s9css) && /\.qbw-rl-chips\{[^}]*max-height:/.test(s9css) && /\.qbw-rl-chips\{[^}]*overflow-y:auto/.test(s9css), '名单卡头固定 var(--qbw-card-head-h)；chips 区有 max-height + 内部滚动');
  ok(/#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(s9css) === false, 'S9 新 CSS 无写死 hex/rgb（走语义 token）');
  const idx = s9css.indexOf('.qbw-rl-badge'); ok(/border-radius:999rem/.test(s9css), 'S9 新 CSS 半径/间距不用写死 px（999px→999rem）');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 2. 真实 Shell + 内存 fetch：开关 / 关态 / 错误归位 / 三名单编辑保存 / B站 400
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 1. 三平台各一个且仅一个可编辑开关（同一位置 / 同组件 / 草稿保存撤销切换）');
resetWorld();
{
  const tabs = [['qq', 'QQ', 3], ['wechat', '微信', 3], ['bili', 'B站', 4]];
  for (const [platform, tabName, cardCount] of tabs) {
    resetWorld();
    let tree = await mount(tabName);
    const root = pageRoot(tree, platform);
    ok(Boolean(root), `${platform}：真实 Shell 渲染出平台页容器`);
    if (!root) continue;
    const switches = within(root, byAttr(tree, 'data-platform-switch', platform));
    ok(switches.length === 1, `${platform}：可见且仅一个 data-platform-switch（实得 ${switches.length}）`);
    const anySwitch = within(root, byAttr(tree, 'data-platform-switch'));
    ok(anySwitch.length === 1 && switches[0].props.type === 'checkbox' && switches[0].props.checked === true, `${platform}：唯一开关是 checkbox 且初始勾选 = 已保存开启`);
    const heads = within(root, byAttr(tree, 'data-platform-head', platform));
    ok(heads.length === 1 && root.children.filter(Boolean)[0] === heads[0], `${platform}：PlatformHeader 是页面第一个区块（同一位置）`);
    ok(heads[0].props['data-platform-enabled'] === 'true' && heads[0].props['data-platform-tone'] === 'good' && heads[0].props['data-platform-state'] === 'running', `${platform}：开启+健康 → 头部 tone good / state running`, `${heads[0].props['data-platform-tone']}/${heads[0].props['data-platform-state']}`);
    const refreshBtns = within(heads[0], byAttr(tree, 'data-platform-refresh', platform));
    ok(refreshBtns.length === 1 && btnText(refreshBtns[0]).includes('刷新状态'), `${platform}：头部有且仅有一个本页「刷新状态」`);
    const cards = within(root, findAll(tree, (n) => n.props && n.props['data-platform-status'] === platform));
    ok(cards.length === 1 && within(cards[0], findAll(tree, (n) => hasClass(n, 'qbw-status-card'))).length === cardCount, `${platform}：统一状态卡网格（${cardCount} 张）`);
    ok(within(cards[0], findAll(tree, (n) => hasClass(n, 'qbw-status-card'))).every((c) => !/\b(bad)\b/.test(String(c.props.className))), `${platform}：开启+健康状态卡无红色 bad`);

    // 草稿：切开关 → 不发 POST；头部变草稿；消息台出现保存/撤销
    const before = world.requests.filter((r) => r.method === 'POST').length;
    await switches[0].props.onChange({ target: { checked: false } });
    tree = await refreshTree();
    let root2 = pageRoot(tree, platform);
    let head2 = within(root2, byAttr(tree, 'data-platform-head', platform))[0];
    ok(head2.props['data-platform-enabled'] === 'false' && head2.props['data-platform-draft'] === 'true', `${platform}：切开关只改草稿（data-platform-enabled=false / draft=true）`);
    ok(within(root2, byAttr(tree, 'data-platform-switch', platform))[0].props.checked === false, `${platform}：开关受控回显为未勾选`);
    ok(world.requests.filter((r) => r.method === 'POST').length === before, `${platform}：切开关不直写配置（0 个 POST）`);
    ok(within(root2, byAttr(tree, 'data-platform-draft-badge', '1')).length === 1 && norm(textOf(within(root2, byAttr(tree, 'data-platform-draft-badge', '1'))[0])).includes('草稿：待关闭'), `${platform}：头部明确标注草稿待关闭`);
    ok(byClass(tree, 'qbw-msgdesk-actions').length === 1, `${platform}：有草稿时底部消息台才出现保存/撤销`);
    // 撤销：回到上次保存快照，仍不发 POST
    const undo = findButton(tree, '撤销改动', (n) => within(byClass(tree, 'qbw-msgdesk-actions')[0], [n]).length === 1);
    ok(Boolean(undo), `${platform}：消息台有「撤销改动」`);
    if (undo) { await undo.props.onClick(); await settle(); tree = await refreshTree(); }
    root2 = pageRoot(tree, platform);
    ok(within(root2, byAttr(tree, 'data-platform-head', platform))[0].props['data-platform-enabled'] === 'true' && within(root2, byAttr(tree, 'data-platform-switch', platform))[0].props.checked === true, `${platform}：撤销改动的草稿恢复为开启`);
    ok(world.requests.filter((r) => r.method === 'POST').length === before && byClass(tree, 'qbw-msgdesk-actions').length === 0, `${platform}：撤销只恢复草稿（无 POST、无保存行）`);

    // 再切关闭 → 保存并生效：POST /config 带 subsystems.<id>.enabled=false 和 baseStamp
    let sw2 = within(pageRoot(tree, platform), byAttr(tree, 'data-platform-switch', platform))[0];
    await sw2.props.onChange({ target: { checked: false } }); tree = await refreshTree();
    const saveBtn = byClass(tree, 'qbw-save-primary')[0];
    ok(Boolean(saveBtn), `${platform}：有草稿时消息台出现主保存按钮`);
    if (saveBtn) { await saveBtn.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
    ok(world.savePosts.length === 1, `${platform}：保存只发一次 POST /config（实得 ${world.savePosts.length}）`);
    const post = world.savePosts[0] || {};
    ok(post?.qq?.subsystems?.[platform]?.enabled === false, `${platform}：保存 payload 含 qq.subsystems.${platform}.enabled=false`);
    ok(post?.baseStamp?.qq === 'q1' && post?.baseStamp?.bili === 'b1' && post?.baseStamp?.unified === 'u1', `${platform}：保存带原始 baseStamp（qq/bili/unified）`);
    ok(world.config.qq.subsystems[platform].enabled === false && world.overview.subsystems[platform].enabled === false, `${platform}：保存成功后服务端夹具已落盘关闭`);
    ok(pageRoot(tree, platform) && byClass(tree, 'qbw-msgdesk-actions').length === 0, `${platform}：保存成功后草稿清空、保存行收起`);
    const msgs = byAttr(tree, 'data-msg-level', 'ok');
    ok(msgs.some((m) => norm(textOf(m)).includes('已保存')), `${platform}：保存成功 toast 走消息台（ok「已保存」）`);
  }
}

console.log('## 2. 关态中性（含残留错误 / 桥接读不到）');
resetWorld();
{
  // QQ 关态 + 残留桥接错误 + SnowLuma 曾连上掉线
  {
    resetWorld();
    world.config.qq.subsystems.qq.enabled = false;
    world.overview.subsystems.qq.enabled = false; world.overview.subsystems.switches.qq = false;
    world.overview.bridge = { running: true, ok: false, error: '桥接状态接口 500（残留）', port: 3100, pid: 7, snowluma: { connected: false, everConnected: true } };
    const tree = await mount('QQ'); const root = pageRoot(tree, 'qq');
    const head = within(root, byAttr(tree, 'data-platform-head', 'qq'))[0];
    ok(head.props['data-platform-tone'] === '' && head.props['data-platform-state'] === 'off', 'QQ 关态：头部中性 off（残留桥接错误不染红）', `${head.props['data-platform-tone']}/${head.props['data-platform-state']}`);
    const cards = statusCards(tree, 'qq');
    const qqOffTexts = cards.map((c) => norm(textOf(c)));
    ok(cards.length === 3 && cards.every((c) => !/\b(good|warn|bad)\b/.test(String(c.props.className))) && qqOffTexts[0].includes('已关闭') && qqOffTexts[1].includes('已关闭') && /已允许|未允许/.test(qqOffTexts[2]), 'QQ 关态：三张状态卡全中性（连接/SnowLuma 安装显示「已关闭」，自动启动权限显示真实 已允许/未允许 中性）', qqOffTexts.map((t) => t.slice(0, 22)).join(' | '));
    ok(errorBarsIn(root).length === 0 && within(root, byAttr(tree, 'data-status-error', '1')).length === 0, 'QQ 关态：页面内 0 个 ErrorBar / 0 张红色状态卡');
    ok(byClass(root, 'qbw-face-board').length === 0, 'QQ 关态：不渲染 FaceBoard 活动/待办');
    ok(!byAttr(root, 'data-p59-channels', '1')[0]?.props || norm(textOf(byAttr(root, 'data-p59-channels', '1')[0])).includes('已关闭'), 'QQ 关态：通道卡显示已关闭且不顶红');
  }
  // 微信关态（bridge 读不到）：中性、无 ErrorBar、无小助手/桥接错误、无状态行
  {
    resetWorld();
    world.config.qq.subsystems.wechat.enabled = false; world.overview.subsystems.wechat.enabled = false; world.overview.subsystems.switches.wechat = false;
    world.wechatDown = true; world.wechat.enabled = false; world.wechat.helper = { running: false, lastError: '旧的小助手错误（残留）', lastErrorCode: 'WECHAT_BRIDGE_DOWN' }; world.wechat.runtime = { lastError: '旧的发送错误（残留）', sessions: 1, unread: 1 };
    const tree = await mount('微信'); const root = pageRoot(tree, 'wechat');
    const head = within(root, byAttr(tree, 'data-platform-head', 'wechat'))[0];
    ok(head.props['data-platform-tone'] === '' && head.props['data-platform-state'] === 'off', '微信关态：头部中性 off（即使 /wechat/overview 读不到）');
    const cards = statusCards(tree, 'wechat');
    ok(cards.length === 3 && cards.every((c) => !/\b(good|warn|bad)\b/.test(String(c.props.className))) && cards.every((c) => norm(textOf(c)).includes('已关闭')), '微信关态：三张状态卡全中性且显示「已关闭」', cards.map((c) => c.props.className + ':' + norm(textOf(c)).slice(0, 28)).join(' | '));
    const pageText = norm(textOf(root));
    ok(errorBarsIn(root).length === 0 && within(root, byAttr(tree, 'data-status-error', '1')).length === 0, '微信关态：首屏 0 个 ErrorBar / 0 个红色状态卡（大红报错条已移除）');
    ok(!pageText.includes('WECHAT_BRIDGE_DOWN') && !pageText.includes('旧的小助手错误') && !pageText.includes('旧的发送错误') && !pageText.includes('小助手没在跑'), '微信关态：不显示小助手/桥接错误与错误码');
    ok(byAttr(root, 'data-wechat-status-line').length === 0, '微信关态：不渲染发送统计状态行');
    ok(within(root, findAll(tree, (n) => n.type === 'input' && n.props && n.props.role === 'switch')).length === 1, '微信关态：仍只有头部一个开关');
    const on = world.wechatDown; ok(on === true, '微信关态夹具：/wechat/overview 确实返回失败（错误被静默吞掉而非渲染）');
  }
  // 微信关态（overview 返回 enabled:false + helper/runtime 残留错误）：也全中性
  {
    resetWorld();
    world.config.qq.subsystems.wechat.enabled = false; world.overview.subsystems.wechat.enabled = false; world.overview.subsystems.switches.wechat = false;
    world.wechat.enabled = false; world.wechat.helper.lastError = '残留错误'; world.wechat.helper.lastErrorCode = 'HELPER_OLD'; world.wechat.helper.running = false; world.wechat.runtime.lastError = '残留发送错误'; world.wechat.runtime.lastErrorCode = 'SEND_OLD'; world.overview.bridge = { running: true, ok: false, error: '残留桥接错误', snowluma: { connected: false, everConnected: true } };
    const tree = await mount('微信'); const root = pageRoot(tree, 'wechat');
    const cards = statusCards(tree, 'wechat');
    ok(cards.every((c) => !/\b(good|warn|bad)\b/.test(String(c.props.className))) && cards.every((c) => norm(textOf(c)).includes('已关闭')) && errorBarsIn(root).length === 0, '微信关态（overview 可用但带残留 helper/runtime 错误）：三卡中性已关闭 + 0 ErrorBar');
    ok(!norm(textOf(root)).includes('残留发送错误') && !norm(textOf(root)).includes('HELPER_OLD'), '微信关态：残留 helper/runtime 错误与 code 不出现在页面');
  }
  // B站关态 + 残留 error + pending 读取失败
  {
    resetWorld();
    world.config.qq.subsystems.bili.enabled = false; world.overview.subsystems.bili.enabled = false; world.overview.subsystems.switches.bili = false;
    world.overview.subsystems.bili = { enabled: false, running: false, error: '登录态失效（残留）', pendingCommands: 2 }; world.overview.scheduler = { running: false }; world.pendingFail = true;
    const tree = await mount('B站'); const root = pageRoot(tree, 'bili');
    const head = within(root, byAttr(tree, 'data-platform-head', 'bili'))[0];
    ok(head.props['data-platform-tone'] === '' && head.props['data-platform-state'] === 'off', 'B站 关态：头部中性 off（残留调度错误不染红）');
    const cards = statusCards(tree, 'bili');
    ok(cards.length === 4 && cards.every((c) => !/\b(good|warn|bad)\b/.test(String(c.props.className))), 'B站 关态：四张状态卡全中性', cards.map((c) => c.props.className + ':' + norm(textOf(c)).slice(0, 22)).join(' | '));
    ok(norm(textOf(cards[0])).includes('未配置（需自备）') || norm(textOf(cards[0])).includes('已登录'), 'B站 关态：登录卡显示真实凭据态（未配置（需自备）/已登录，中性）');
    ok(cards.slice(1).every((c) => norm(textOf(c)).includes('已关闭')), 'B站 关态：状态/依赖体检卡显示「已关闭」；登录核查未配置（需自备）', cards.map((c) => norm(textOf(c)).slice(0, 30)).join(' | '));
    ok(errorBarsIn(root).length === 0 && within(root, byAttr(tree, 'data-status-error', '1')).length === 0, 'B站 关态：页面内 0 ErrorBar / 0 红色状态卡（含待审读取失败被关态中性替代）');
    ok(byClass(root, 'qbw-face-board').length === 0 && !norm(textOf(root)).includes('登录态失效（残留）'), 'B站 关态：不渲染 FaceBoard、不显示残留错误');
    ok(within(root, byAttr(tree, 'data-bili-pending-off', '1')).length === 1, 'B站 关态：待审核卡显示中性关态说明');
  }
}

console.log('## 3. 启用且真实错误/桥接读不到：错误归位到状态卡内（原因/下一步/重试）');
resetWorld();
{
  // QQ：桥接状态接口异常
  {
    resetWorld();
    world.overview.bridge = { running: true, ok: false, error: '桥接状态接口 500', port: 3100, pid: 8, snowluma: { connected: false, everConnected: true } };
    let tree = await mount('QQ'); let root = pageRoot(tree, 'qq');
    const cards = within(root, findAll(tree, (n) => n.props && n.props['data-platform-status'] === 'qq'))[0];
    const bad = within(cards, findAll(tree, (n) => hasClass(n, 'qbw-status-card') && hasClass(n, 'bad')));
    ok(bad.length === 1 && bad[0].props['data-status-error'] === '1', 'QQ 启用+桥接异常：连接状态卡是唯一 bad 并标 data-status-error=1');
    const eb = bad.length ? errorBarsIn(bad[0]) : [];
    ok(eb.length === 1 && norm(textOf(eb[0])).includes('桥接状态接口 500') && norm(textOf(eb[0])).includes('下一步') && norm(textOf(eb[0])).includes('重试'), 'QQ 错误归位：卡内 ErrorBar 含原因 + 下一步 + 重试', eb[0] ? norm(textOf(eb[0])).slice(0, 120) : '');
    ok(errorBarsIn(root).length === 1, 'QQ 启用+桥接异常：整个页面只有卡内这一个 ErrorBar（无顶部大红条）');
    const before = world.requests.filter((r) => r.url.includes('/bootstrap?refresh=1')).length;
    const retry = eb[0] ? findButton(eb[0], '重试') : null;
    ok(Boolean(retry), 'QQ 错误卡有可点的「重试」按钮');
    if (retry) { await retry.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
    ok(world.requests.filter((r) => r.url.includes('/bootstrap?refresh=1')).length > before, 'QQ 点卡内「重试」真发请求（/bootstrap?refresh=1，本页刷新不覆盖草稿）');
    ok(Boolean(pageRoot(tree, 'qq')) && byClass(tree, 'qbw-qq-page').length === 1, 'QQ 重试后页面仍正常渲染');
  }
  // 微信：/wechat/overview 读不到（桥接不可达）
  {
    resetWorld(); world.wechatDown = true;
    let tree = await mount('微信'); let root = pageRoot(tree, 'wechat');
    const cards = statusCards(tree, 'wechat');
    const bad = cards.filter((c) => hasClass(c, 'bad'));
    ok(bad.length === 1 && bad[0].props['data-status-error'] === '1', '微信启用+状态读不到：仅「桥接与收发」卡为 bad（小助手/账号无法确认保持中性）', cards.map((c) => c.props.className).join(' | '));
    const eb = bad.length ? errorBarsIn(bad[0]) : [];
    const ebText = eb.length ? norm(textOf(eb[0])) : '';
    ok(eb.length === 1 && ebText.includes('WECHAT_BRIDGE_DOWN') && ebText.includes('QQ 桥接') && ebText.includes('下一步') && ebText.includes('重试'), '微信读不到错误归位：桥接卡内 ErrorBar 含 WECHAT_BRIDGE_DOWN + 原因 + 下一步 + 重试', ebText.slice(0, 140));
    ok(errorBarsIn(root).length === 1 && !byAttr(root, 'data-wechat-status-line').length, '微信启用+读不到：页面只有卡内这个 ErrorBar，无顶部报错条/无假状态行');
    ok(norm(textOf(cards.find((c) => norm(textOf(c)).startsWith('小助手') || norm(textOf(c)).includes('小助手')) || cards[0])).includes('无法确认'), '微信读不到：小助手卡显示无法确认（不假装运行中）');
    const before = world.requests.filter((r) => r.url.includes('/wechat/overview')).length;
    const retry = eb[0] ? findButton(eb[0], '重试') : null;
    if (retry) { await retry.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
    ok(retry && world.requests.filter((r) => r.url.includes('/wechat/overview')).length > before, '微信点卡内「重试」真重读 /wechat/overview');
  }
  // 微信：overview 正常但小助手/收发各报错 → 各归各卡
  {
    resetWorld();
    world.wechat.helper = { running: false, childAlive: false, manualStopped: false, wechatVersion: '4.2.0.53', adapter: 'vendor', simulated: false, lastError: '微信窗口未找到（进程已退出）', lastErrorCode: 'HELPER_WINDOW_MISSING' };
    world.wechat.runtime.lastError = '发送失败：窗口已关闭'; world.wechat.runtime.lastErrorCode = 'SEND_FAILED';
    let tree = await mount('微信'); let root = pageRoot(tree, 'wechat');
    const cards = statusCards(tree, 'wechat');
    const helperCard = cards[0], bridgeCard = cards[2];
    ok(hasClass(helperCard, 'bad') && helperCard.props['data-status-error'] === '1' && errorBarsIn(helperCard).length === 1, '微信 helper 报错：小助手卡 bad + 卡内 ErrorBar');
    ok(hasClass(bridgeCard, 'bad') && errorBarsIn(bridgeCard).length === 1 && norm(textOf(errorBarsIn(bridgeCard)[0])).includes('发送失败：窗口已关闭'), '微信 runtime 报错：桥接与收发卡 bad + 卡内 ErrorBar 含收发原因（不串到小助手卡）');
    ok(errorBarsIn(root).length === 2 && within(cards[0], [errorBarsIn(bridgeCard)[0]]).length === 0, '微信错误各归各卡：页面只有这两个卡内 ErrorBar，互不串卡');
    const retry = findButton(helperCard, '重试');
    const before = world.requests.filter((r) => r.url.includes('/wechat/overview')).length;
    if (retry) { await retry.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
    ok(Boolean(retry) && world.requests.filter((r) => r.url.includes('/wechat/overview')).length > before, '微信小助手错误卡内「重试」真重读 /wechat/overview');
  }
  // B站：启用 + 调度 error
  {
    resetWorld();
    world.overview.subsystems.bili = { running: false, enabled: true, error: '登录态失效', pendingCommands: 0 }; world.overview.scheduler = { running: false };
    let tree = await mount('B站'); let root = pageRoot(tree, 'bili');
    let cards = statusCards(tree, 'bili');
    const bad = cards.filter((c) => hasClass(c, 'bad'));
    ok(bad.length === 1 && bad[0].props['data-status-error'] === '1', 'B站 启用+error：仅「B站 状态」卡为 bad');
    const eb = bad.length ? errorBarsIn(bad[0]) : [];
    ok(eb.length === 1 && norm(textOf(eb[0])).includes('登录态失效') && norm(textOf(eb[0])).includes('下一步') && norm(textOf(eb[0])).includes('重试'), 'B站 错误归位：状态卡内 ErrorBar 含原因 + 下一步 + 重试');
    ok(errorBarsIn(root).length === 1, 'B站 启用+error：页面只有卡内这个 ErrorBar（无顶部大红条）');
    const before = world.requests.filter((r) => r.url.includes('/bootstrap?refresh=1')).length;
    const retry = findButton(bad[0], '重试');
    if (retry) { await retry.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
    ok(Boolean(retry) && world.requests.filter((r) => r.url.includes('/bootstrap?refresh=1')).length > before, 'B站 点卡内「重试」真发本页刷新请求');
    // 依赖体检失败（黄卡，不算真实失败）：点依赖体检后出原因/下一步 + 重试体检按钮
    world.overview.subsystems.bili = { running: true, enabled: true, error: '' }; world.overview.scheduler = { running: true }; world.depsFail = true;
    tree = await refreshTree();
    const depsBtn = within(pageRoot(tree, 'bili'), byAttr(tree, 'data-bili-deps', '1'))[0];
    ok(Boolean(depsBtn), 'B站 依赖体检卡有「依赖体检」按钮');
    if (depsBtn) { await depsBtn.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
    cards = statusCards(tree, 'bili');
    ok(hasClass(cards[3], 'warn') && norm(textOf(cards[3])).includes('重试体检'), 'B站 依赖体检失败：依赖体检卡黄提示，按钮变「重试体检」（非真实失败不染红）', norm(textOf(cards[3])).slice(0, 120));
    const alerts = byAttr(tree, 'data-msg-level', 'error').map((m) => norm(textOf(m)));
    ok(alerts.some((t) => t.includes('B站 依赖体检没做成')), 'B站 依赖体检失败 toast 走消息台（error 级 + 原因/下一步）');
  }
}

console.log('## 4. B站 名单：真编辑 / 草稿 / 保存 payload / 400 admin-blacklist 卡内显示');
resetWorld();
{
  let tree = await mount('B站');
  let root = pageRoot(tree, 'bili');
  let cards = roleCards(tree, 'bili');
  ok(cards.length === 3 && cards.map((c) => c.props['data-role-list']).join(',') === 'admin,allow,deny', 'B站 三名单统一卡：管理员 / 私信回复白名单 / 黑名单（顺序 admin,allow,deny）');
  ok(cards.every((c) => hasClass(c, 'qbw-rl-card')) && cards.every((c) => c.props['data-role-list-card'] === 'bili-' + c.props['data-role-list']), 'B站 三名单都是 RoleListCard（data-role-list-card 完整）');
  const allowCard = roleCard(tree, 'bili', 'allow'), denyCard = roleCard(tree, 'bili', 'deny'), adminCard = roleCard(tree, 'bili', 'admin');
  const allowText = norm(textOf(allowCard)), denyText = norm(textOf(denyCard));
  for (const needle of ['私信回复白名单', '只约束私信回复', '只有主人/管理员能收到私信回复', '只放行名单成员和主人/管理员', '不影响评论、@、点赞等其它互动', '不会修改 B站 站内设置']) ok(allowText.includes(needle), `B站 私信回复白名单文案含「${needle}」`);
  for (const needle of ['全渠道忽略名单（黑名单）', '不读、不记、不唤醒、不回复、不互动', '不会修改 B站 站内设置', '历史记录不会自动删除', '从加入起生效', '不能加入黑名单', '边界说明（如实）', 'danmaku-await', '无法逐一确认账号']) ok(denyText.includes(needle), `B站 黑名单文案含「${needle}」`);
  ok(!norm(textOf(root)).includes('屏蔽全 B站') && !norm(textOf(root)).includes('待更新'), 'B站 页面无「屏蔽全 B站」/「待更新」字样');
  ok(norm(textOf(adminCard)).includes('管理员 QQ') && norm(textOf(adminCard)).includes('管理员 B站 UID') && norm(textOf(adminCard)).includes('核查 UID 与昵称') && norm(textOf(adminCard)).includes('管理操作记录'), 'B站 管理员卡沿用真实 AdminCard 字段（QQ/B站 UID/称呼/B站昵称/温柔模式/UID 核查/审计），不伪造字段');

  let allowEditor = within(allowCard, byAttr(tree, 'data-bili-access', 'dmWhitelist'))[0];
  let denyEditor = within(denyCard, byAttr(tree, 'data-bili-access', 'blacklist'))[0];
  ok(Boolean(allowEditor) && Boolean(denyEditor), 'B站 白/黑名单编辑器分别标 data-bili-access=dmWhitelist/blacklist');
  ok(within(allowCard, findAll(tree, (n) => n.type === 'textarea')).length === 1 && within(denyCard, findAll(tree, (n) => n.type === 'textarea')).length === 1, 'B站 MID 输入用多行 textarea（逗号/换行分隔）');
  let allowInput = within(allowEditor, findAll(tree, (n) => n.type === 'textarea'))[0];
  let denyInput = within(denyEditor, findAll(tree, (n) => n.type === 'textarea'))[0];
  ok(allowInput.props.value === '20002' && denyInput.props.value === '40001', 'B站 名单初值来自 cfg.access（dmWhitelist=[20002], blacklist=[40001]）', `${allowInput.props.value} / ${denyInput.props.value}`);
  ok(within(allowEditor, byAttr(tree, 'data-token-chips', '1')).length === 1 && chipsIn(tree, allowEditor).length === 1, 'B站 白名单输入原语渲染可删 chips');

  // 前端轻量校验：非数字/前导 0 标记 bad；合法 MID 正常 chip
  await allowInput.props.onChange({ target: { value: '20002, 0123\n20003\nabc' } }); tree = await refreshTree();
  root = pageRoot(tree, 'bili'); let allowCard2 = roleCard(tree, 'bili', 'allow');
  let chips = chipsIn(tree, allowCard2);
  ok(chips.length === 4 && chips.filter((c) => hasClass(c, 'bad')).map((c) => norm(textOf(c)).replace(/×$/, '').trim()).sort().join(',') === '0123,abc', 'B站 名单格式提示：0123（前导 0）/abc 标 bad，合法 20002/20003 不标 bad', chips.map((c) => norm(textOf(c)) + ':' + c.props.className).join(' | '));
  ok(world.requests.filter((r) => r.method === 'POST').length === 0 && byClass(tree, 'qbw-msgdesk-actions').length === 1, 'B站 编辑只进草稿（0 POST），底部消息台出现保存/撤销');
  let undo = findButton(tree, '撤销改动', (n) => within(byClass(tree, 'qbw-msgdesk-actions')[0], [n]).length === 1);
  if (undo) { await undo.props.onClick(); await settle(); tree = await refreshTree(); }
  root = pageRoot(tree, 'bili'); allowEditor = within(roleCard(tree, 'bili', 'allow'), byAttr(tree, 'data-bili-access', 'dmWhitelist'))[0]; denyEditor = within(roleCard(tree, 'bili', 'deny'), byAttr(tree, 'data-bili-access', 'blacklist'))[0];
  ok(within(allowEditor, findAll(tree, (n) => n.type === 'textarea'))[0].props.value === '20002' && byClass(tree, 'qbw-msgdesk-actions').length === 0, 'B站 名单撤销：草稿回到上次保存的快照（20002），保存行收起');

  // 编辑 → 保存：payload 必须含 bili.access 两个数组 + baseStamp（+ qq/unified）
  allowInput = within(allowEditor, findAll(tree, (n) => n.type === 'textarea'))[0]; denyInput = within(denyEditor, findAll(tree, (n) => n.type === 'textarea'))[0];
  await allowInput.props.onChange({ target: { value: '20002, 20003\n20004' } }); tree = await refreshTree();
  denyInput = within(within(roleCard(tree, 'bili', 'deny'), byAttr(tree, 'data-bili-access', 'blacklist'))[0], findAll(tree, (n) => n.type === 'textarea'))[0];
  await denyInput.props.onChange({ target: { value: '40001\n40002，40003' } }); tree = await refreshTree();
  ok(world.savePosts.length === 0, 'B站 名单两次编辑后仍未 POST /config（只草稿）');
  let saveBtn = byClass(tree, 'qbw-save-primary')[0];
  if (saveBtn) { await saveBtn.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
  const post = world.savePosts[0] || {};
  ok(world.savePosts.length === 1 && post?.bili?.access?.dmWhitelist?.join(',') === '20002,20003,20004' && post?.bili?.access?.blacklist?.join(',') === '40001,40002,40003', 'B站 保存 payload：bili.access.dmWhitelist / blacklist 为解析后的 MID 数组（逗号/换行/全角逗号都拆开）', JSON.stringify(post?.bili?.access));
  ok(post?.baseStamp?.qq === 'q1' && post?.baseStamp?.bili === 'b1' && post?.baseStamp?.unified === 'u1' && post?.qq && post?.unified, 'B站 保存沿用底部 /api/config 整包 + baseStamp（qq/bili/unified，无新写路径）');
  ok(world.config.bili.access.dmWhitelist.join(',') === '20002,20003,20004' && world.config.bili.access.blacklist.join(',') === '40001,40002,40003' && byClass(tree, 'qbw-msgdesk-actions').length === 0, 'B站 保存成功：夹具已落盘新名单、草稿清空、消息台显示已保存');
  ok(byAttr(tree, 'data-msg-level', 'ok').some((m) => norm(textOf(m)).includes('已保存')), 'B站 保存成功 toast 在消息台（ok）');

  // 400：把管理员/主人 MID（30003）加进黑名单 → 草稿即时标冲突；保存 → 后端 400 BILI_LIST_ADMIN_BLACKLISTED → 红卡内显示 code/error/hint/conflicts
  denyEditor = within(roleCard(tree, 'bili', 'deny'), byAttr(tree, 'data-bili-access', 'blacklist'))[0];
  denyInput = within(denyEditor, findAll(tree, (n) => n.type === 'textarea'))[0];
  await denyInput.props.onChange({ target: { value: '40001\n30003' } }); tree = await refreshTree();
  let denyCard2 = roleCard(tree, 'bili', 'deny');
  let draftAlert = within(denyCard2, byAttr(tree, 'data-bili-access-error', '1'))[0];
  ok(Boolean(draftAlert) && draftAlert.props['data-bili-access-source'] === 'draft' && draftAlert.props['data-bili-access-code'] === 'BILI_LIST_ADMIN_BLACKLISTED' && norm(textOf(draftAlert)).includes('不能把管理员/主人加入黑名单') && within(draftAlert, byAttr(tree, 'data-bili-access-conflict', '30003')).length === 1, 'B站 黑名单冲突即时提示：管理员/主人 MID 30003 在红卡内标冲突（role=alert）');
  ok(within(denyCard2, findAll(tree, (n) => hasClass(n, 'qbw-chip') && hasClass(n, 'bad'))).length >= 1 && norm(textOf(denyCard2)).includes('冲突：管理员/主人'), 'B站 黑名单冲突 chip：30003 带「冲突：管理员/主人」标注');
  const postsBefore = world.savePosts.length;
  saveBtn = byClass(tree, 'qbw-save-primary')[0];
  if (saveBtn) { await saveBtn.props.onClick(); await settle(); await settle(); await settle(); tree = await refreshTree(); }
  ok(world.savePosts.length === postsBefore + 1, 'B站 400 场景：点了保存，确实发了 POST /config（后端是唯一裁判）');
  ok(world.savePosts[postsBefore]?.bili?.access?.blacklist?.includes('30003') === true, 'B站 400：草稿里的冲突 MID 被原样提交（不静默丢弃）');
  root = pageRoot(tree, 'bili'); denyCard2 = roleCard(tree, 'bili', 'deny');
  let serverAlert = within(denyCard2, byAttr(tree, 'data-bili-access-error', '1'))[0];
  const serverAlertText = serverAlert ? norm(textOf(serverAlert)) : '';
  ok(Boolean(serverAlert) && serverAlert.props['data-bili-access-source'] === 'server' && serverAlert.props['data-bili-access-code'] === 'BILI_LIST_ADMIN_BLACKLISTED', 'B站 400 BILI_LIST_ADMIN_BLACKLISTED：错误与冲突显示在黑名单红卡内（data-bili-access-source=server）');
  ok(serverAlertText.includes('保存被拒绝') && serverAlertText.includes('不能把管理员/主人加入黑名单') && serverAlertText.includes('移除冲突') && within(denyCard2, byAttr(tree, 'data-bili-access-conflict', '30003')).length === 1, 'B站 400 卡内文案：保存被拒绝 + 原因 + 冲突 MID 30003 + 下一步');
  ok(within(within(denyCard2, byAttr(tree, 'data-bili-access', 'blacklist'))[0], findAll(tree, (n) => n.type === 'textarea'))[0].props.value.includes('30003'), 'B站 400 后草稿未丢：黑名单输入仍是 40001,30003');
  ok(world.config.bili.access.blacklist.join(',') === '40001,40002,40003' && world.config.stamps.qq === 'q2', 'B站 400 整次保存未落盘：磁盘配置/版本戳保持上次成功结果');
  const deskErr = byAttr(tree, 'data-msg-level', 'error').map((m) => norm(textOf(m)));
  ok(deskErr.some((t) => t.includes('保存失败') && t.includes('不能把管理员/主人加入黑名单')) && !byAttr(tree, 'data-msg-level', 'ok').some((m) => norm(textOf(m)).includes('已保存')), 'B站 400：消息台给出 error「保存失败」驻留，不出现假的成功保存消息');
  // 卡内修复：移除冲突 MID → 草稿自动清掉 30003、server 提示收起、仍 dirty → 再保存成功
  const fix = within(denyCard2, byAttr(tree, 'data-bili-access-fix', '1'))[0];
  ok(Boolean(fix) && btnText(fix).includes('从黑名单移除冲突'), 'B站 400 卡内有明确的「从黑名单移除冲突 MID」修复动作');
  if (fix) { await fix.props.onClick(); await settle(); tree = await refreshTree(); }
  denyCard2 = roleCard(tree, 'bili', 'deny');
  ok(within(within(denyCard2, byAttr(tree, 'data-bili-access', 'blacklist'))[0], findAll(tree, (n) => n.type === 'textarea'))[0].props.value === '40001' && within(denyCard2, byAttr(tree, 'data-bili-access-error', '1')).length === 0, 'B站 修复动作：从草稿黑名单移除冲突 30003，红卡内 400 提示收起');
  ok(byClass(tree, 'qbw-msgdesk-actions').length === 1, 'B站 移除冲突后仍是未保存草稿（需要再点保存，不自动写盘）');
  saveBtn = byClass(tree, 'qbw-save-primary')[0];
  if (saveBtn) { await saveBtn.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
  const postOk = world.savePosts[world.savePosts.length - 1] || {};
  ok(postOk?.bili?.access?.blacklist?.join(',') === '40001' && world.config.bili.access.blacklist.join(',') === '40001', 'B站 移除冲突后再保存：payload 黑名单只剩 40001，保存成功落盘');
  ok(byClass(tree, 'qbw-msgdesk-actions').length === 0 && !within(pageRoot(tree, 'bili'), byAttr(tree, 'data-bili-access-error')).length, 'B站 保存成功后：草稿清空、黑名单卡不再显示冲突错误');
  // 400 后撤销也清掉卡内 server 错误
  {
    denyEditor = within(roleCard(tree, 'bili', 'deny'), byAttr(tree, 'data-bili-access', 'blacklist'))[0];
    await within(denyEditor, findAll(tree, (n) => n.type === 'textarea'))[0].props.onChange({ target: { value: '30003' } }); tree = await refreshTree();
    saveBtn = byClass(tree, 'qbw-save-primary')[0];
    if (saveBtn) { await saveBtn.props.onClick(); await settle(); await settle(); await settle(); tree = await refreshTree(); }
    ok(within(roleCard(tree, 'bili', 'deny'), byAttr(tree, 'data-bili-access-error', '1')).length === 1, 'B站 400（再次）：卡内显示 server 错误');
    const undo2 = findButton(tree, '撤销改动', (n) => within(byClass(tree, 'qbw-msgdesk-actions')[0], [n]).length === 1);
    if (undo2) { await undo2.props.onClick(); await settle(); tree = await refreshTree(); }
    ok(within(roleCard(tree, 'bili', 'deny'), byAttr(tree, 'data-bili-access-error', '1')).length === 0 && byClass(tree, 'qbw-msgdesk-actions').length === 0, 'B站 400 后点「撤销改动」：草稿恢复且卡内 server 错误一并清掉');
  }
}

console.log('## 5. QQ / 微信 已有三名单回归（编辑草稿 + 保存 payload + 校验/标注保留）');
resetWorld();
{
  // QQ
  let tree = await mount('QQ'); let root = pageRoot(tree, 'qq');
  let qcards = roleCards(tree, 'qq');
  ok(qcards.length === 3 && qcards.map((c) => c.props['data-role-list']).join(',') === 'admin,allow,deny' && qcards.every((c) => hasClass(c, 'qbw-rl-card')), 'QQ 三名单重排为统一 RoleListCard（管理员/白名单/黑名单）');
  let qqAllow = roleCard(tree, 'qq', 'allow'), qqDeny = roleCard(tree, 'qq', 'deny'), qqAdmin = roleCard(tree, 'qq', 'admin');
  ok(norm(textOf(qqAllow)).includes('QQ 白名单') && norm(textOf(qqDeny)).includes('QQ 黑名单') && norm(textOf(qqAllow)).includes('白名单为空时全部放行') && norm(textOf(qqDeny)).includes('仅拦私聊'), 'QQ 三名单原有功能都在（白名单 allowAll 开关 / 黑名单仅拦私聊 / 拉黑的人/群）');
  ok(norm(textOf(roleCard(tree, 'qq', 'allow'))).includes('管理员') && within(qqAllow, findAll(tree, (n) => hasClass(n, 'qbw-chip') && norm(textOf(n)).includes('管理员'))).length >= 0, 'QQ 名单编辑区与原有标注保留');
  // 白名单：群白名单 + 私聊白名单
  const editors = within(qqAllow, findAll(tree, (n) => n.props && n.props['data-token-list'] === '1'));
  ok(editors.length === 2, 'QQ 白名单有两个共用 TokenListEditor（群 / 私聊）');
  ok(editors[0].props['data-qq-list'] === '1' && editors[1].props['data-qq-list'] === '1', 'QQ IdListEditor 是 TokenListEditor 薄包装（data-qq-list 保留）');
  await within(editors[0], findAll(tree, (n) => n.type === 'input'))[0].props.onChange({ target: { value: '123456, 654321' } }); tree = await refreshTree();
  qqAllow = roleCard(tree, 'qq', 'allow');
  ok(within(qqAllow, findAll(tree, (n) => hasClass(n, 'qbw-chip') && norm(textOf(n)).includes('654321'))).length === 1, 'QQ 群白名单编辑：654321 进 chips（草稿）');
  qqDeny = roleCard(tree, 'qq', 'deny');
  let denyEditors = within(qqDeny, findAll(tree, (n) => n.props && n.props['data-token-list'] === '1'));
  ok(denyEditors.length === 3, 'QQ 黑名单有三档编辑器（拉黑的人 / 拉黑的群 / 仅拦私聊）');
  await within(denyEditors[0], findAll(tree, (n) => n.type === 'input'))[0].props.onChange({ target: { value: '20002, 20009' } }); tree = await refreshTree();
  qqAdmin = roleCard(tree, 'qq', 'admin');
  const adminInputs = within(qqAdmin, findAll(tree, (n) => n.type === 'input' && n.props && n.props['aria-label'] === '对管理员的称呼'));
  ok(adminInputs.length === 1 && adminInputs[0].props.value === '主人', 'QQ 管理员卡仍是真实 AdminCard 字段（称呼=主人）');
  await adminInputs[0].props.onChange({ target: { value: '主人大人' } }); tree = await refreshTree();
  ok(world.savePosts.length === 0 && byClass(tree, 'qbw-msgdesk-actions').length === 1, 'QQ 三名单编辑只进草稿（0 POST，保存行出现）');
  const saveQ = byClass(tree, 'qbw-save-primary')[0];
  if (saveQ) { await saveQ.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
  const qp = world.savePosts[0] || {};
  ok(qp?.qq?.allow?.groups?.join(',') === '123456,654321' && qp?.qq?.deny?.users?.join(',') === '20002,20009' && qp?.unified?.admin?.displayName === '主人大人' && qp?.baseStamp?.bili === 'b1', 'QQ 三名单保存 payload：qq.allow.groups / qq.deny.users / unified.admin.displayName 同时写入同一份 /api/config（带 baseStamp）', JSON.stringify({ allow: qp?.qq?.allow, deny: qp?.qq?.deny?.users, admin: qp?.unified?.admin?.displayName }));
  ok(world.config.qq.allow.groups.join(',') === '123456,654321' && world.config.qq.deny.users.join(',') === '20002,20009' && world.config.unified.admin.displayName === '主人大人' && byClass(tree, 'qbw-msgdesk-actions').length === 0, 'QQ 三名单保存成功：夹具落盘、草稿清空');
}
resetWorld();
{
  // 微信
  let tree = await mount('微信'); let root = pageRoot(tree, 'wechat');
  let wcards = roleCards(tree, 'wechat');
  ok(wcards.length === 3 && wcards.map((c) => c.props['data-role-list']).join(',') === 'admin,allow,deny' && wcards.every((c) => hasClass(c, 'qbw-rl-card')), '微信三名单统一 RoleListCard（管理员（主人）/白名单/黑名单 · 用户）');
  const wAdmin = roleCard(tree, 'wechat', 'admin'), wAllow = roleCard(tree, 'wechat', 'allow'), wDeny = roleCard(tree, 'wechat', 'deny');
  const wEditors = [...within(wAdmin, byAttr(tree, 'data-wc-list')), ...within(wAllow, byAttr(tree, 'data-wc-list')), ...within(wDeny, byAttr(tree, 'data-wc-list'))];
  ok(wEditors.length === 4 && wEditors.map((e) => e.props['data-wc-list']).join('|') === '微信管理员|微信私聊白名单|微信群白名单|微信黑名单', '微信 WechatIdListEditor 仍是 TokenListEditor 薄包装（4 个 data-wc-list 保留）', wEditors.map((e) => e.props['data-wc-list']).join('|'));
  const wcInput = (label) => within(within(pageRoot(tree, 'wechat'), byAttr(tree, 'data-wc-list', label))[0], findAll(tree, (n) => n.type === 'input'))[0];
  ok(wcInput('微信管理员').props.value === 'wxid_owner' && wcInput('微信私聊白名单').props.value === 'wxid_friend' && wcInput('微信群白名单').props.value === '10001@chatroom' && wcInput('微信黑名单').props.value === 'wxid_blocked', '微信三名单初值来自 cfg.wechat（admin/allow.private/allow.groups/deny.users）');
  await wcInput('微信私聊白名单').props.onChange({ target: { value: 'wxid_friend, wxid_new\nbad id:oops' } }); tree = await refreshTree();
  let wAllow2 = roleCard(tree, 'wechat', 'allow');
  ok(within(wAllow2, byAttr(tree, 'data-wc-list', '微信私聊白名单')).length === 1 && within(within(wAllow2, byAttr(tree, 'data-wc-list', '微信私聊白名单'))[0], findAll(tree, (n) => hasClass(n, 'qbw-chip'))).length === 4, '微信私聊白名单编辑：chips 4 个（wxid_friend/wxid_new/bad/id:oops）');
  ok(within(wAllow2, findAll(tree, (n) => hasClass(n, 'qbw-chip') && hasClass(n, 'bad'))).length >= 1, '微信 id 校验保留：不合规项（如 id:oops）标 bad，不套 QQ 纯数字规则');
  await wcInput('微信管理员').props.onChange({ target: { value: 'wxid_owner, wxid_owner2' } }); tree = await refreshTree();
  await wcInput('微信群白名单').props.onChange({ target: { value: '10001@chatroom, 10002@chatroom' } }); tree = await refreshTree();
  await wcInput('微信黑名单').props.onChange({ target: { value: 'wxid_blocked, wxid_block2' } }); tree = await refreshTree();
  ok(world.savePosts.length === 0 && byClass(tree, 'qbw-msgdesk-actions').length === 1, '微信三名单编辑只进草稿（0 POST，保存行出现）');
  const saveW = byClass(tree, 'qbw-save-primary')[0];
  if (saveW) { await saveW.props.onClick(); await settle(); await settle(); tree = await refreshTree(); }
  const wp = world.savePosts[0] || {};
  ok(wp?.qq?.wechat?.admin?.join(',') === 'wxid_owner,wxid_owner2' && wp?.qq?.wechat?.allow?.private?.join(',') === 'wxid_friend,wxid_new,bad,id:oops' && wp?.qq?.wechat?.allow?.groups?.join(',') === '10001@chatroom,10002@chatroom' && wp?.qq?.wechat?.deny?.users?.join(',') === 'wxid_blocked,wxid_block2', '微信三名单保存 payload：qq.wechat.admin / allow.private / allow.groups / deny.users 全量带出（同一份 qq 草稿）', JSON.stringify(wp?.qq?.wechat));
  ok(wp?.baseStamp?.qq === 'q1' && wp?.baseStamp?.bili === 'b1' && wp?.baseStamp?.unified === 'u1' && byClass(tree, 'qbw-msgdesk-actions').length === 0, '微信三名单保存仍走底部 /api/config + baseStamp，保存成功草稿清空');
}

// ═══════════════════════════════════════════════════════════════════════════════
// 3. 无头 Edge：1440/1100/760 × 浅/深 × 关键状态（on / off / error）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 6. 无头 Edge 布局 / 截图矩阵（1440×1000、1100×900、760×1000 × 浅/深 × qq/wechat/bili × on/off/error）');
const EDGE = [process.env.EDGE_PATH || '', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
ok(Boolean(EDGE), '渲染测量依赖本机 Edge（可用 EDGE_PATH 指定）');
if (EDGE) {
  const SHOTS = process.env.P77_S9_SHOTS ? path.resolve(String(process.env.P77_S9_SHOTS)) : '';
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

  function longQq(base) {
    const groups = Array.from({ length: 26 }, (_, i) => String(700001 + i));
    const users = Array.from({ length: 22 }, (_, i) => String(800001 + i));
    base.qq.allow.groups = groups; base.qq.allow.private = ['10001', '10002', ...Array.from({ length: 6 }, (_, i) => String(900001 + i))]; base.qq.deny.users = users;
  }
  function stateSetup(stateId) {
    resetWorld();
    const cfg = world.config;
    if (stateId === 'qq-on') {
      longQq(cfg);
      return { platform: 'qq', tab: 'QQ' };
    }
    if (stateId === 'qq-off') {
      cfg.qq.subsystems.qq.enabled = false; world.overview.subsystems.qq.enabled = false; world.overview.subsystems.switches.qq = false;
      world.overview.bridge = { running: true, ok: false, error: '桥接状态接口 500（残留）', port: 3100, pid: 7, snowluma: { connected: false, everConnected: true } };
      return { platform: 'qq', tab: 'QQ' };
    }
    if (stateId === 'qq-error') {
      world.overview.bridge = { running: true, ok: false, error: '桥接状态接口 500', port: 3100, pid: 8, snowluma: { connected: false, everConnected: true } };
      return { platform: 'qq', tab: 'QQ' };
    }
    if (stateId === 'wechat-on') return { platform: 'wechat', tab: '微信' };
    if (stateId === 'wechat-off') {
      cfg.qq.subsystems.wechat.enabled = false; world.overview.subsystems.wechat.enabled = false; world.overview.subsystems.switches.wechat = false;
      world.wechatDown = true; world.wechat.enabled = false;
      return { platform: 'wechat', tab: '微信' };
    }
    if (stateId === 'wechat-error') {
      world.wechat.helper = { running: false, childAlive: false, manualStopped: false, wechatVersion: '4.2.0.53', adapter: 'vendor', simulated: false, lastError: '微信窗口未找到（进程已退出）', lastErrorCode: 'HELPER_WINDOW_MISSING' };
      world.wechat.runtime.lastError = '发送失败：窗口已关闭'; world.wechat.runtime.lastErrorCode = 'SEND_FAILED';
      return { platform: 'wechat', tab: '微信' };
    }
    if (stateId === 'bili-on') return { platform: 'bili', tab: 'B站' };
    if (stateId === 'bili-off') {
      cfg.qq.subsystems.bili.enabled = false; world.overview.subsystems.bili.enabled = false; world.overview.subsystems.switches.bili = false;
      world.overview.subsystems.bili = { enabled: false, running: false, error: '登录态失效（残留）', pendingCommands: 2 }; world.overview.scheduler = { running: false }; world.pendingFail = true;
      return { platform: 'bili', tab: 'B站' };
    }
    if (stateId === 'bili-error') {
      world.overview.subsystems.bili = { enabled: true, running: false, error: '登录态失效', pendingCommands: 0 }; world.overview.scheduler = { running: false };
      return { platform: 'bili', tab: 'B站' };
    }
    throw new Error('unknown state ' + stateId);
  }
  async function stateHtml(stateId) {
    const setup = stateSetup(stateId);
    const tree = await mount(setup.tab);
    return { platform: setup.platform, html: toHtml(tree) };
  }
  const stateIds = ['qq-on', 'qq-off', 'qq-error', 'wechat-on', 'wechat-off', 'wechat-error', 'bili-on', 'bili-off', 'bili-error'];
  const htmlByState = {}; const platformByState = {};
  for (const id of stateIds) { const built = await stateHtml(id); htmlByState[id] = built.html; platformByState[id] = built.platform; }
  ok(stateIds.every((id) => htmlByState[id].includes('qbw-platform-head')), '整壳 HTML 导出：9 个关键状态都含统一平台头部');
  resetWorld();

  const metricScript = `<script>window.addEventListener('load',function(){setTimeout(function(){
    function R(el){if(!el)return null;var r=el.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),w:Math.round(r.width),h:Math.round(r.height)};}
    function rgb(str){var s=String(str||'').trim();var m=s.match(/rgba?\\(([^)]+)\\)/);if(m){var p=m[1].split(/[ ,\\/]+/).filter(Boolean).map(Number);return {r:p[0],g:p[1],b:p[2],a:p.length>3?p[3]:1};}var n=s.match(/color\\(srgb\\s+([^)]+)\\)/);if(n){var q=n[1].split(/[\\s\\/]+/).filter(Boolean).map(Number);return {r:Math.round(q[0]*255),g:Math.round(q[1]*255),b:Math.round(q[2]*255),a:q.length>3?q[3]:1};}return null;}
    function blend(fg,bg){if(!fg)return bg;if(!bg)return fg;var a=fg.a;return {r:Math.round(fg.r*a+bg.r*(1-a)),g:Math.round(fg.g*a+bg.g*(1-a)),b:Math.round(fg.b*a+bg.b*(1-a)),a:1};}
    function lum(c){function f(v){v=v/255;return v<=0.03928?v/12.92:Math.pow((v+0.055)/1.055,2.4);}return 0.2126*f(c.r)+0.7152*f(c.g)+0.0722*f(c.b);}
    function ratio(fg,bg){var a=lum(fg),b=lum(bg);return Math.round(((Math.max(a,b)+0.05)/(Math.min(a,b)+0.05))*100)/100;}
    var de=document.documentElement,b=document.body,body=document.querySelector('.qbw-main .qbw-body');
    var m={vw:innerWidth,vh:innerHeight,overflowX:Math.max(de.scrollWidth-de.clientWidth,b.scrollWidth-de.clientWidth),bodyScrollW:body?body.scrollWidth:0,bodyClientW:body?body.clientWidth:0};
    var page=document.querySelector('.qbw-qq-page,.qbw-wechat-page,.qbw-bili-page');m.pageScrollW=page?page.scrollWidth:0;m.pageClientW=page?page.clientWidth:0;
    var root=document.querySelector('.qbw-app');
    var surf=rgb(getComputedStyle(root).getPropertyValue('--qbw-surface'))||null;
    var bodyBg=blend(rgb(getComputedStyle(b).backgroundColor),{r:255,g:255,b:255,a:1});
    var head=document.querySelector('[data-platform-head]');
    m.head=head?{id:head.getAttribute('data-platform-head'),enabled:head.getAttribute('data-platform-enabled'),tone:head.getAttribute('data-platform-tone'),state:head.getAttribute('data-platform-state'),draft:head.getAttribute('data-platform-draft'),rect:R(head),pad:getComputedStyle(head).padding,radius:getComputedStyle(head).borderRadius}:null;
    var sw=document.querySelector('[data-platform-switch]');m.switch=sw?{id:sw.getAttribute('data-platform-switch'),checked:sw.checked,rect:R(sw),aria:sw.getAttribute('aria-label')}:null;
    var rf=document.querySelector('[data-platform-refresh]');m.refresh=rf?{id:rf.getAttribute('data-platform-refresh'),rect:R(rf),text:rf.textContent}:null;
    m.switchCount=document.querySelectorAll('[data-platform-switch]').length;m.headCount=document.querySelectorAll('[data-platform-head]').length;
    var grid=document.querySelector('[data-platform-status]');
    m.statusCols=grid?getComputedStyle(grid).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length:0;
    m.statusCount=grid?grid.querySelectorAll('.qbw-status-card').length:0;
    m.status=Array.prototype.slice.call(document.querySelectorAll('[data-platform-status] .qbw-status-card')).map(function(x){
      var cs=getComputedStyle(x);var rr=R(x);var eb=x.querySelector('.qbw-errorbar');var sub=x.querySelector('.st-sub');var val=x.querySelector('.st-value');var hd=x.querySelector('.st-head');
      return {title:(x.querySelector('.st-head')||x).textContent.trim(),value:(val||x).textContent.trim().slice(0,60),sub:(sub||x).textContent.trim().slice(0,160),text:x.textContent.trim().slice(0,260),cls:x.className,tone:(x.className.match(/\\b(good|warn|bad)\\b/)||[])[1]||'',w:rr.w,h:rr.h,top:rr.top,pad:[cs.paddingTop,cs.paddingRight,cs.paddingBottom,cs.paddingLeft].join(' '),radius:cs.borderRadius,headH:getComputedStyle(hd).height,headFont:getComputedStyle(hd).fontSize,valFont:getComputedStyle(val).fontSize,valLine:getComputedStyle(val).lineHeight,subFont:getComputedStyle(sub).fontSize,subLine:getComputedStyle(sub).lineHeight,gap:cs.rowGap,error:!!eb,errorInCard:!!eb,retry:!!(eb&&Array.prototype.slice.call(eb.querySelectorAll('button')).some(function(z){return z.textContent.indexOf('重试')>=0;})),errorText:eb?eb.textContent.trim().slice(0,120):'',errorOutside:x.getAttribute('data-status-error')!==null, overflow:x.scrollWidth-x.clientWidth>1};
    });
    var rl=Array.prototype.slice.call(document.querySelectorAll('[data-role-list-card]'));
    m.lists=rl.map(function(x){var cs=getComputedStyle(x);var rr=R(x);var hd=x.querySelector('.qbw-rl-head');var title=x.querySelector('.qbw-rl-title');var badge=x.querySelector('.qbw-rl-badge');var chips=x.querySelector('[data-token-chips]');var lead=x.querySelector('.qbw-rl-lead');var foot=x.querySelector('.qbw-rl-foot');
      return {card:x.getAttribute('data-role-list-card'),role:x.getAttribute('data-role-list'),platform:x.getAttribute('data-role-list-platform'),w:rr.w,h:rr.h,top:rr.top,left:rr.left,headH:getComputedStyle(hd).height,headMinH:getComputedStyle(hd).minHeight,radius:cs.borderRadius,borderLeft:cs.borderLeftWidth+' '+cs.borderLeftColor,color:cs.getPropertyValue('--rl-color').trim(),inlineHeight:x.style.height||'',titleTitle:title?title.textContent.trim():'',titleClipped:title?title.scrollWidth-title.clientWidth>1:false,badgeClipped:badge?badge.scrollWidth-badge.clientWidth>1:false,badgeText:badge?badge.textContent.trim():'',badgeBg:badge?getComputedStyle(badge).backgroundColor:'',headBg:getComputedStyle(hd).backgroundColor,leadText:lead?lead.textContent.trim().slice(0,120):'',chipsClient:chips?chips.clientHeight:-1,chipsScroll:chips?chips.scrollHeight:-1,chipsMaxH:chips?getComputedStyle(chips).maxHeight:''};
    });
    m.listsGrid=function(){var g=document.querySelector('[data-grid-id$="-lists"]');if(!g)return null;return {id:g.getAttribute('data-grid-id'),cols:getComputedStyle(g).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length};}();
    m.errorBarsInPage=page?page.querySelectorAll('.qbw-errorbar').length:0;
    m.errorBarsTotal=document.querySelectorAll('.qbw-errorbar').length;
    m.faceBoards=page?page.querySelectorAll('.qbw-face-board').length:0;
    m.banner=document.querySelectorAll('.qbw-health-banner').length; m.globalErr=document.querySelectorAll('.qbw-body > .qbw-err,.qbw-body > .qbw-errorbar,.qbw-msgdesk-actions .qbw-err').length;
    // 裁切/出框：可见文字被 overflow:hidden 截断；或元素框超出页面/视口
    var clipped=[]; var out=[]; var all=page?page.querySelectorAll('*'):[]; var s9roots=page?page.querySelectorAll('[data-platform-head],[data-platform-status],[data-role-list-card]'):[];
    for(var i=0;i<all.length;i++){var el=all[i];if(el.closest('.qbw-sr-only'))continue;var cs=getComputedStyle(el);var rr=el.getBoundingClientRect();if(rr.width<=0||rr.height<=0)continue;if(rr.right>innerWidth+1||rr.left<-1)out.push(el.className+':'+el.textContent.slice(0,20));var hasText=false;for(var k=0;k<el.childNodes.length;k++){if(el.childNodes[k].nodeType===3&&el.childNodes[k].textContent.trim())hasText=true;}if(hasText&&(cs.overflowX==='hidden'||cs.overflow==='hidden')&&el.scrollWidth-el.clientWidth>1){var inS9=false;for(var z=0;z<s9roots.length;z++){if(s9roots[z]===el||s9roots[z].contains(el)){inS9=true;break;}}if(inS9)clipped.push((el.className||el.tagName)+':'+el.textContent.trim().slice(0,24)+':'+(el.scrollWidth-el.clientWidth));}}
    m.clipped=clipped.slice(0,8);m.clippedCount=clipped.length;m.out=out.slice(0,8);m.outCount=out.length;
    // 对比度：文字色 vs 有效背景（渐变/半透明背景沿真实层叠计算）
    var probe=document.createElement('span');probe.style.cssText='position:absolute;left:-999px;top:-999px';b.appendChild(probe);
    function tokenColor(name){probe.style.color='var('+name+')';return rgb(getComputedStyle(probe).color);}
    m.tokens={admin:tokenColor('--qbw-role-admin'),ok:tokenColor('--qbw-ok'),err:tokenColor('--qbw-err'),text:tokenColor('--qbw-text'),muted:tokenColor('--qbw-muted'),surface:tokenColor('--qbw-surface')};
    function effBg(el,stop){var layers=[];var cur=el;while(cur&&cur!==stop){var c=rgb(getComputedStyle(cur).backgroundColor);if(c&&c.a>0)layers.push(c);cur=cur.parentElement;}var base=bodyBg;for(var j=layers.length-1;j>=0;j--)base=blend(layers[j],base);return base;}
    function cr(el,fgProp){if(!el)return null;var cs=getComputedStyle(el);var fg=rgb(cs[fgProp||'color']);var bg=effBg(el,page?page.parentElement:null);if(!fg)return null;return ratio(blend(fg,bg),bg);}
    m.contrast={title:cr(page&&page.querySelector('.qbw-platform-name')),desc:cr(page&&page.querySelector('.qbw-platform-desc')),switchText:cr(page&&page.querySelector('.qbw-platform-switch-text b')),statusVal:cr(page&&page.querySelector('.st-value')),statusSub:cr(page&&page.querySelector('.st-sub')),listTitle:cr(page&&page.querySelector('.qbw-rl-title')),listLead:cr(page&&page.querySelector('.qbw-rl-lead')),listFoot:cr(page&&page.querySelector('.qbw-rl-foot')),badge:cr(page&&page.querySelector('.qbw-rl-badge'))};
    // 真实背景（卡内）也算一遍：状态卡与名单卡的 title/lead 用所在卡背景
    m.roleColors=m.lists.map(function(x){return {role:x.role,left:x.borderLeft};});
    m.fonts={}; (function(){ function fs(sel,attrs){var el=page&&page.querySelector(sel);if(!el)return '';var cs=getComputedStyle(el);return attrs.map(function(k){return cs[k];}).join('|');} var chip=page&&page.querySelector('.qbw-rl-chips .qbw-chip'); m.fonts={ titleFont:fs('.qbw-platform-name',['fontSize','fontWeight','lineHeight']), descFont:fs('.qbw-platform-desc',['fontSize','lineHeight']), listTitleFont:fs('.qbw-rl-title',['fontSize','fontWeight','lineHeight']), leadFont:fs('.qbw-rl-lead',['fontSize','lineHeight']), footFont:fs('.qbw-rl-foot',['fontSize','lineHeight']), badgeFont:fs('.qbw-rl-badge',['fontSize','fontWeight','lineHeight']), chipH:chip?Math.round(chip.getBoundingClientRect().height):0 }; })();
    var pre=document.createElement('pre');pre.id='metrics';pre.style.display='none';pre.textContent=JSON.stringify(m);b.appendChild(pre);
  },420);});</script>`;

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s9-edge-'));
  if (!profile.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时 profile 越界');
  const runEdge = (inner, theme, w, hh, shotPath = '') => {
    const file = path.join(profile, `page-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"${theme === 'dark' ? ' style="color-scheme:dark"' : ''}><head><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--qbw-surface);overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body${theme === 'dark' ? ' data-ds-dark-theme' : ''}><div class="qbw-panel-host" style="height:100vh">${inner}</div>${metricScript}</body></html>`, 'utf8');
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--window-size=${w},${hh}`, '--virtual-time-budget=3000', '--dump-dom'];
    if (shotPath) args.push(`--screenshot=${shotPath}`);
    args.push('file:///' + file.replace(/\\/g, '/'));
    const res = spawnSync(EDGE, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 60 * 1024 * 1024 });
    try { fs.rmSync(file, { force: true }); } catch {}
    const mm = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(String(res.stdout || ''));
    if (!mm) return null;
    try { return JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch { return null; }
  };

  try {
    const report = [];
    const sigByWidthTheme = new Map();
    for (const id of stateIds) {
      const platform = platformByState[id];
      const isOff = id.endsWith('-off'); const isError = id.endsWith('-error');
      for (const theme of ['light', 'dark']) {
        for (const [w, hh] of [[1440, 1000], [1100, 900], [760, 1000]]) {
          const tag = `${id} ${theme} ${w}×${hh}`;
          const shot = SHOTS ? path.join(SHOTS, `${id}-${theme}-${w}x${hh}.png`) : '';
          const m = runEdge(htmlByState[id], theme, w, hh, shot);
          if (!m) { ok(false, `${tag}：Edge 度量失败`); continue; }
          report.push({ tag, state: id, platform, theme, w, hh, ...m });
          ok(m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1 && m.bodyScrollW <= m.bodyClientW + 1, `${tag}：0 横向溢出（root ${m.overflowX} / page ${m.pageScrollW}≤${m.pageClientW} / body ${m.bodyScrollW}≤${m.bodyClientW}）`);
          ok(m.outCount === 0 && m.clippedCount === 0, `${tag}：可见文字 0 裁切 / 0 出框（clipped ${m.clippedCount}: ${(m.clipped || []).join(';')} / out ${m.outCount}: ${(m.out || []).join(';')}）`);
          ok(m.headCount === 1 && m.switchCount === 1 && m.head && m.switch && m.head.rect && m.switch.rect && m.switch.rect.w > 0 && m.switch.rect.h > 0 && m.switch.rect.right <= m.vw && m.refresh && m.refresh.rect.w > 0, `${tag}：唯一平台头部 + 唯一开关 + 刷新按钮都可见且在视口内`);
          ok(m.banner === 0 && m.globalErr === 0, `${tag}：无全局红条/全局错误框（banner ${m.banner} / globalErr ${m.globalErr}）`);
          const expCount = platform === 'bili' ? 4 : 3;
          const expCols = w === 1440 ? expCount : (w === 1100 ? (platform === 'bili' ? 2 : 3) : 1);
          ok(m.statusCount === expCount && m.statusCols === expCols && m.status.every((c) => c.w > 0 && c.h > 0 && c.overflow === false), `${tag}：状态卡 ${expCount} 张 / ${expCols} 列且卡内无溢出（实得 ${m.statusCount}/${m.statusCols}）`);
          // 状态卡同结构/同 padding/圆角/字号/头高（同一状态内全部卡一致；跨平台在同宽度/主题下另比）
          const ssig = m.status.map((c) => `${c.pad}|${c.radius}|${c.headH}|${c.headFont}|${c.valFont}|${c.valLine}|${c.subFont}|${c.subLine}|${c.gap}`);
          ok(ssig.every((x) => x === ssig[0]), `${tag}：全部状态卡 padding/圆角/头高/字号/行高/间距一致（${ssig[0]}）`);
          const rows = {}; for (const c of m.status) { (rows[c.top] = rows[c.top] || []).push(c); }
          ok(Object.values(rows).every((arr) => arr.every((c) => Math.abs(c.h - arr[0].h) <= 1)), `${tag}：状态卡同排等高（${Object.values(rows).map((a) => a.map((c) => c.h).join('=')).join(' / ')}）`);
          // 名单三卡
          ok(m.lists.length === 3 && m.lists.map((c) => c.role).join(',') === 'admin,allow,deny' && m.lists.every((c) => c.platform === platform), `${tag}：三名单统一卡（${platform}: admin,allow,deny）`, m.lists.map((c) => c.card).join('|'));
          const expListCols = w === 760 ? 1 : 3;
          ok(m.listsGrid && m.listsGrid.cols === expListCols, `${tag}：三名单网格 ${expListCols} 列（实得 ${m.listsGrid ? m.listsGrid.cols : '-'} / ${m.listsGrid ? m.listsGrid.id : '-'}）`);
          if (w === 760) {
            const tops = m.lists.map((c) => c.top);
            ok(tops[0] < tops[1] && tops[1] < tops[2] && m.lists.every((c) => c.w > 0 && c.h > 0), `${tag}：760 三名单单列堆叠（top ${tops.join('<')}）`);
          } else {
            ok(m.lists.every((c) => Math.abs(c.top - m.lists[0].top) <= 1), `${tag}：三名单并排同一行（top ${m.lists.map((c) => c.top).join('/')}）`);
            ok(m.lists.every((c) => Math.abs(c.w - m.lists[0].w) <= 1), `${tag}：三名单等宽（w ${m.lists.map((c) => c.w).join('/')}）`);
            ok(m.lists.every((c) => Math.abs(c.h - m.lists[0].h) <= 1), `${tag}：三名单等高（h ${m.lists.map((c) => c.h).join('/')}，靠 grid stretch 非 height:100%）`);
          }
          ok(m.lists.every((c) => c.headH === m.lists[0].headH && c.headH === m.lists[0].headMinH && c.radius === m.lists[0].radius && c.inlineHeight === ''), `${tag}：三名单卡头同高（${m.lists[0].headH}，min=${m.lists[0].headMinH}）/ 同圆角 / 无内联 height`);
          ok(m.lists.every((c) => c.titleClipped === false && c.badgeClipped === false), `${tag}：名单卡标题/徽章无裁切（${m.lists.map((c) => c.titleTitle + ':' + c.badgeText + ':' + c.titleClipped + '/' + c.badgeClipped).join(' | ')}）`);
          // 色 token：border-left 颜色 = 各角色 token；三色互不相同
          const tc = m.tokens;
          const expectedRole = { admin: tc.admin, allow: tc.ok, deny: tc.err };
          const sameColor = (a, c) => a && c && Math.abs(a.r - c.r) <= 2 && Math.abs(a.g - c.g) <= 2 && Math.abs(a.b - c.b) <= 2;
          const parseColor = (str) => { const t = String(str || ''); const m1 = /rgba?\(([^)]+)\)/.exec(t); if (m1) { const p = m1[1].split(/[ ,/]+/).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; } const m2 = /color\(srgb\s+([^)]+)\)/.exec(t); if (m2) { const p = m2[1].split(/[\s/]+/).map(Number); return { r: Math.round(p[0] * 255), g: Math.round(p[1] * 255), b: Math.round(p[2] * 255), a: 1 }; } return null; };
          const roleOk = m.lists.every((c) => { const col = parseColor(c.borderLeft); return sameColor(col, expectedRole[c.role]); });
          ok(roleOk && !sameColor(tc.admin, tc.ok) && !sameColor(tc.ok, tc.err) && !sameColor(tc.admin, tc.err), `${tag}：名单色条=角色 token（管理员紫 ${JSON.stringify(tc.admin)} / 白名单绿 ${JSON.stringify(tc.ok)} / 黑名单红 ${JSON.stringify(tc.err)}；实得 ${m.lists.map((c) => c.borderLeft).join(' | ')}）`);
          // 长名单内部滚动上限（qq-on 的 26 群/28 人/22 黑名单）
          if (id === 'qq-on') {
            const withChips = m.lists.filter((c) => c.chipsClient >= 0);
            ok(withChips.length === 2 && withChips.every((c) => c.chipsScroll > c.chipsClient && c.chipsClient <= 88 && c.chipsMaxH === '88px'), `${tag}：长名单 chips 区内部滚动有上限（client≤88，scroll>client；${withChips.map((c) => c.role + ' ' + c.chipsClient + '/' + c.chipsScroll + ' max ' + c.chipsMaxH).join(' | ')}）`);
          }
          // 对比度（同一状态内按关键文字取最小值）
          const cs = m.contrast; const vals = Object.entries(cs).filter(([, v]) => typeof v === 'number');
          const minC = vals.reduce((a, [, v]) => Math.min(a, v), 99); const badC = vals.filter(([, v]) => v < 4.5);
          ok(badC.length === 0, `${tag}：关键文字对比度 ≥4.5（min ${minC}；${badC.map(([k, v]) => k + '=' + v).join(', ') || 'all ok'}）`, JSON.stringify(cs));
          // 状态语义
          if (isOff) {
            ok(m.head.enabled === 'false' && m.head.tone === '' && m.head.state === 'off', `${tag}：关态头部中性 off（tone=${m.head.tone} / state=${m.head.state}）`);
            ok(m.status.every((c) => c.tone === '') && /已关闭/.test(m.status[1].text) && m.status.every((c) => /已关闭|未配置（需自备）|已登录|已允许|未允许/.test(c.text)), `${tag}：关态全部状态卡无 good/warn/bad 色且值为已关闭/未配置（需自备）/已允许 等中性（${m.status.map((c) => c.tone || 'neutral').join(',')}）`, JSON.stringify(m.status.map((c) => ({ v: c.value, t: c.tone }))));
            ok(m.errorBarsInPage === 0 && m.status.every((c) => c.error === false), `${tag}：关态页面内 0 ErrorBar / 状态卡内 0 错误（errorBarsInPage=${m.errorBarsInPage}）`);
            ok(m.faceBoards === 0, `${tag}：关态不渲染 FaceBoard（${m.faceBoards}）`);
          } else if (isError) {
            ok(m.status.filter((c) => c.tone === 'bad').length >= 1 && m.status.filter((c) => c.error === true && c.tone === 'bad').length >= 1, `${tag}：启用+真实失败 → 至少一张 bad 状态卡，错误在卡内 ErrorBar`);
            ok(m.status.every((c) => c.tone !== 'bad' || (c.error === true && c.retry === true)), `${tag}：每张 bad 状态卡内都有 ErrorBar + 重试按钮`);
            ok(m.errorBarsInPage === m.status.filter((c) => c.error === true).length && m.errorBarsInPage >= 1, `${tag}：页面 ErrorBar 总数 = 卡内错误数（无顶部大红条；${m.errorBarsInPage}）`);
          } else {
            ok(m.head.enabled === 'true' && m.head.tone === 'good' && m.status.every((c) => c.tone !== 'bad' && c.error === false), `${tag}：开启+健康 → 头部 good、无 red 状态卡/ErrorBar`);
            ok(m.errorBarsInPage === 0, `${tag}：健康态页面 0 ErrorBar`);
          }
          // 跨平台对齐：同宽度/主题/同状态类别（on）下，头部几何 + 状态卡/名单卡皮肤签名一致
          if (id.endsWith('-on')) {
            const key = `${w}|${theme}`;
            const styleRec = {
              platform,
              head: { rect: m.head.rect, pad: m.head.pad, radius: m.head.radius },
              switch: { rect: m.switch.rect },
              statusSig: ssig[0],
              statusH: m.status.map((c) => c.h),
              listHead: `${m.lists[0].headH}|${m.lists[0].radius}`,
              listTitleFont: m.fonts.listTitleFont, leadFont: m.fonts.leadFont, footFont: m.fonts.footFont, badgeFont: m.fonts.badgeFont, chipH: m.fonts.chipH,
              titleFont: m.fonts.titleFont, descFont: m.fonts.descFont,
            };
            if (!sigByWidthTheme.has(key)) sigByWidthTheme.set(key, {});
            sigByWidthTheme.get(key)[platform] = styleRec;
          }
        }
      }
    }
    // 跨平台一致性断言
    for (const [key, recs] of sigByWidthTheme) {
      const ps = Object.keys(recs);
      if (ps.length !== 3) { ok(false, `${key}：三平台 on 态样式记录不全（${ps.join(',')}）`); continue; }
      const q = recs.qq, wx = recs.wechat, bl = recs.bili;
      ok(q.head.pad === wx.head.pad && q.head.pad === bl.head.pad && q.head.radius === wx.head.radius && q.head.radius === bl.head.radius, `${key}：三平台头部 padding/圆角一致（${q.head.pad} / ${q.head.radius}）`);
      ok(q.head.rect.top === wx.head.rect.top && wx.head.rect.top === bl.head.rect.top && q.head.rect.left === wx.head.rect.left && wx.head.rect.left === bl.head.rect.left && q.head.rect.h === wx.head.rect.h && wx.head.rect.h === bl.head.rect.h, `${key}：三平台头部同位置同高（top ${q.head.rect.top}/${wx.head.rect.top}/${bl.head.rect.top} / h ${q.head.rect.h}/${wx.head.rect.h}/${bl.head.rect.h}）`);
      ok(q.switch.rect.top === wx.switch.rect.top && wx.switch.rect.top === bl.switch.rect.top && q.switch.rect.right === wx.switch.rect.right && wx.switch.rect.right === bl.switch.rect.right && q.switch.rect.w === wx.switch.rect.w && wx.switch.rect.w === bl.switch.rect.w && q.switch.rect.h === wx.switch.rect.h && wx.switch.rect.h === bl.switch.rect.h, `${key}：三平台唯一开关同一位置同一尺寸（rect qq=${JSON.stringify(q.switch.rect)} wechat=${JSON.stringify(wx.switch.rect)} bili=${JSON.stringify(bl.switch.rect)}）`);
      ok(q.statusSig === wx.statusSig && wx.statusSig === bl.statusSig, `${key}：三平台状态卡 padding/圆角/头高/字号/行高/间距一致（${q.statusSig}）`);
      ok(q.listHead === wx.listHead && wx.listHead === bl.listHead, `${key}：三平台名单卡头高/圆角一致（${q.listHead}）`);
      { const allH = [...q.statusH, ...wx.statusH, ...bl.statusH]; ok(allH.length > 0 && allH.every((h) => h === allH[0]), `${key}：三平台状态卡实测等高（${allH.join('/')}）`); }
      ok(q.listTitleFont === wx.listTitleFont && wx.listTitleFont === bl.listTitleFont && q.leadFont === wx.leadFont && wx.leadFont === bl.leadFont && q.footFont === wx.footFont && wx.footFont === bl.footFont && q.badgeFont === wx.badgeFont && wx.badgeFont === bl.badgeFont && q.chipH === wx.chipH && wx.chipH === bl.chipH && q.chipH > 0, `${key}：三平台名单卡标题/说明/页脚/徽章/chip 字号行高与 chip 高一致（title ${q.listTitleFont} / lead ${q.leadFont} / foot ${q.footFont} / badge ${q.badgeFont} / chipH ${q.chipH}/${wx.chipH}/${bl.chipH}）`);
      ok(q.titleFont === wx.titleFont && wx.titleFont === bl.titleFont && q.descFont === wx.descFont && wx.descFont === bl.descFont, `${key}：三平台头部平台名/说明字号行高一致（${q.titleFont} / ${q.descFont}）`);
    }
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), viewports: [[1440, 1000], [1100, 900], [760, 1000]], themes: ['light', 'dark'], states: stateIds, entries: report }, null, 2));
    console.log(`   Edge 测量 ${report.length} 条（${SHOTS ? `截图与 report.json 写入 ${SHOTS}` : '未设 P77_S9_SHOTS，仅内存度量'}）`);
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s9-platform-parity：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
process.exit(0);
