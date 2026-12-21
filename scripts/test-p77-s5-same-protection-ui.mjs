#!/usr/bin/env node
// @domain ui
// @gate
/**
 * @file scripts/test-p77-s5-same-protection-ui.mjs
 * @role P77-S5 前端门禁：同类保护页（QQ / 微信 / B站 登记表 + 平台选择 + 默认展开固定高度卡 + 合并最近触发）。
 *   离线真实 lib/client.js 渲染/交互（极小 React，fetch 全内存 mock）+ 无头 Edge 真实布局度量。
 *   不连 DSH、不发请求、不写真实 data/config；Edge 临时 profile 在 %TEMP%/genzai-* 并清理。
 *   设 P77_S5_SHOTS=<目录> 时额外输出截图证据（门禁默认不写截图）。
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
const pageSrc = readUi('16k-same-account.js');
const schemaSrc = readUi('05-schema.js');
const appSrc = readUi('17-app.js');
const qqSrc = readUi('09-qq.js');
const biliSrc = readUi('10-bili.js');
const css = readUi('console.css');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 2600)}` : ''}`); } };
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));

// ═══════════════════════════════════════════════════════════════════════════════
// 一、静态契约
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 1. 静态契约');
ok(pageSrc.includes('const SAME_ACCOUNT_PLATFORM_DEFS = [') && pageSrc.includes('id: "qq"') && pageSrc.includes('id: "wechat"') && pageSrc.includes('id: "bili"'), '同类保护：平台来自登记表 SAME_ACCOUNT_PLATFORM_DEFS（qq/wechat/bili）');
ok(pageSrc.includes('...platforms.map((p) => h("button"') && pageSrc.includes('role: "tablist"') && pageSrc.includes('role: "tab"') && pageSrc.includes('role: "tabpanel"'), '同类保护：顶部平台选择按登记表 map 渲染（不硬写三块业务），带 tablist/tab/tabpanel 语义');
ok(pageSrc.includes('id: `same-platform-tab-${p.id}`') && pageSrc.includes('"aria-selected"') && pageSrc.includes('"aria-controls"') && pageSrc.includes('tabIndex: p.id === current.id ? 0 : -1'), '同类保护：平台 tab 带 aria-selected/aria-controls 与 roving tabindex');
ok(pageSrc.includes('ArrowRight') && pageSrc.includes('ArrowLeft') && pageSrc.includes('"Home"') && pageSrc.includes('"End"') && pageSrc.includes('event.preventDefault?.()'), '同类保护：平台选择支持方向键/Home/End 键盘切换');
for (const [needle, label] of [
  ['data-same-page', '页面根标记'], ['qbw-same-platforms', '平台选择区'], ['qbw-card qbw-same-card', '固定高度卡片壳'], ['qbw-same-card-head', '卡头'], ['qbw-same-card-body', '卡身滚动区'],
  ['role: "region", tabIndex: 0', '卡身可聚焦滚动区'], ['data-same-save-state', '页面保存状态指示'], ['data-same-refresh', '只读刷新状态按钮'], ['qbw-same-kpis', '状态 KPI'], ['data-same-recent', '最近触发表区'],
  ['data-same-wx-boundary', '微信只读边界明细'], ['data-same-params', '按平台参数区'], ['openAll: true', '参数默认全部展开'], ['FieldGroups', '参数复用 05-schema 字段组渲染'],
]) ok(pageSrc.includes(needle), `同类保护：${label}`);
ok(pageSrc.includes('QQ_FIELDS.filter') && pageSrc.includes('BILI_FIELDS.filter') && pageSrc.includes('WECHAT_FIELDS.filter'), '同类保护：三平台参数分别来自 QQ_FIELDS / BILI_FIELDS / WECHAT_FIELDS');
ok(pageSrc.includes('api("/fish-guard/qq")') && pageSrc.includes('api("/bili/fish-guard")') && pageSrc.includes('api("/wechat/overview")'), '同类保护：状态只读既有接口（QQ / B站 / 微信 overview.sameProtection）');
ok(!pageSrc.includes('method: "POST"') && !/fetch\(/.test(pageSrc.replace(/api\(/g, '')) && !pageSrc.includes('localStorage') && !pageSrc.includes('dangerouslySetInnerHTML'), '同类保护：不新建写路径/不自己 fetch/不写 localStorage/不注入 HTML');
const saveButtons = pageSrc.match(/onSave\?\.\(|onClick: \(\) => onSave/g) || [];
ok(saveButtons.length === 0 && !pageSrc.includes('onSave?.(') && !pageSrc.includes('onSave(') && !pageSrc.includes('disabled: !!busy || !onSave'), '同类保护：页内不再有重复保存按钮（有草稿时底部消息台是主操作）');
ok(pageSrc.includes('level: "ok"') && pageSrc.includes('level: "warn"') && pageSrc.includes('source: "same-account:refresh"') && pageSrc.includes('detail: `原因：${message}`') && pageSrc.includes('hint:'), '同类保护：刷新成功/失败通知全部走 notify 的 level/detail/hint/source 选项进消息台');
ok(!/[✓✔✗⚠⏳]/.test(pageSrc) && pageSrc.includes('h(ErrorBar,') && pageSrc.includes('onRetry: () => { void loadOne(current.id, true); }'), '同类保护：卡内读取失败用 ErrorBar（带重试），不靠字符前缀');
ok(pageSrc.includes('sameAccountCount') && pageSrc.includes('"今日触发"') && pageSrc.includes('"—"') && pageSrc.includes('"无法确认"') && pageSrc.includes('"读取中"'), '同类保护：读取中/无法确认有中性文案，读不到时显示「—」不给假 0');
ok(pageSrc.includes('SAME_ACCOUNT_EMPTY_BY_PLATFORM') && pageSrc.includes('还没有触发记录') && pageSrc.includes('默认关闭时不会产生新记录'), '同类保护：空态按平台说明何时出现（微信写明默认关闭不产生新记录）');
ok(pageSrc.includes('SAME_ACCOUNT_PLATFORM_DEFS') && pageSrc.includes('read: sameAccountReadQq') && pageSrc.includes('read: sameAccountReadWechat') && pageSrc.includes('read: sameAccountReadBili'), '同类保护：三平台读取适配器挂在登记表项上，模板只消费 buildSameAccountPlatform 结果');
ok(/const bridgeState = bridgeRunning \? "running" : \(bridgeAlive \? "unreachable" : "down"\)/.test(pageSrc) && pageSrc.includes('api("/overview?refresh=1")') && pageSrc.includes('已保存；下次保存并生效会重启桥接') && pageSrc.includes('桥接进程在，但控制台连不上（检查端口/token）') && pageSrc.includes('桥接未连接，保存只写配置不启动它'), '同类保护：三态保存提示（正常 / 进程在但连不上 / 未启动），进入页面强制刷新 overview');
for (const bad of ['同类账号保护', 'QQ 同类账号', 'B站 同类账号']) ok(!pageSrc.includes(bad), `同类保护：页面源码不再出现旧显示名「${bad}」`);
ok(appSrc.includes('["same-account", "同类保护", "⚑"]') && appSrc.includes('"same-account": { title: "同类保护"') && !appSrc.includes('同类账号保护'), '同类保护：NAV / PAGES 显示名统一为「同类保护」，内部 id same-account 不变');
ok(appSrc.includes('if (tab === "same-account") return h(SameAccountTab') && appSrc.includes('defaults, dirty: Boolean(dirty)') && appSrc.includes('SameAccountTab,'), '同类保护：renderTab 仍接 SameAccountTab，并把 defaults/dirty 传入（默认值来自 readDefaults）');
ok(!qqSrc.includes('同类账号保护') && !biliSrc.includes('同类账号保护') && qqSrc.includes('goTab("same-account")') && biliSrc.includes('goTab("same-account")'), '同类保护：QQ/B站页相关说明与指针统一新名、深链 same-account 保持兼容');
ok(!schemaSrc.includes('同类账号保护') && schemaSrc.includes('group: "同类保护（QQ）"') && schemaSrc.includes('group: "同类保护（B站）"') && schemaSrc.includes('group: "同类保护（B站）· 给鱼点赞"') && schemaSrc.includes('group: "同类保护（微信）"'), '同类保护：schema 字段组改名并新增微信组');
const wxGroup = (schemaSrc.match(/group: "同类保护（微信）",[\s\S]*?\n      \]},/) || [''])[0];
const wxFields = [...wxGroup.matchAll(/F\("wechat\.fishGuard\.([A-Za-z]+)"/g)].map((m) => m[1]);
const expectedWx = ['enabled', 'windowMs', 'cooldownMs', 'maxSameSenders', 'maxSameMessages', 'maxSameRatio', 'minSample', 'singleSameMaxConsecutive', 'maxConsecutiveSame', 'namePrefixes', 'nameContains', 'nameSuffixes', 'groupNameContains', 'groupNestMaxSameSenders', 'sameIds', 'exemptIds', 'exemptNames', 'bypassDirectAddress', 'blockWakes'];
ok(wxFields.join(',') === expectedWx.join(','), '同类保护：微信字段完整（19 项，路径 wechat.fishGuard.*，顺序与契约一致）', wxFields.join(','));
ok(schemaSrc.includes('F("wechat.fishGuard.bypassDirectAddress", "被直接找 ta 时放行"') && /readOnly: true \}\)/.test(wxGroup), '同类保护：微信 bypassDirectAddress 为只读展示字段（本版固定放行）');
ok(!schemaSrc.includes('enabled: false') && !pageSrc.includes('enabled: false') && !pageSrc.includes('enabled: true'), '同类保护：页面/schema 不手抄默认值（enabled 默认只来自 readDefaults/DEFAULT_*）');
const qqGroup = (schemaSrc.match(/group: "同类保护（QQ）",[\s\S]*?\n      \]},/) || [''])[0];
const biliGroups = schemaSrc.match(/group: "同类保护（B站）[^"]*",[\s\S]*?\n      \]},/g) || [];
ok(qqGroup.includes('F("fishGuard.enabled"') && qqGroup.includes('fishGuard.blockSends') && biliGroups.length === 4 && biliSrc.includes('!String(g.group || "").includes("同类保护")') && qqSrc.includes('!String(g.group || "").includes("同类保护")'), '同类保护：QQ 字段组与 B站 4 个字段组完整保留，并在 QQ/B站 页排除（不重复渲染、不丢字段）');

// CSS 口径
const cssStart = css.indexOf('/* P77-S5：系统 → 同类保护');
const cssEnd = css.indexOf('/* P57-R15：系统 → 手机端', cssStart);
const sameCss = cssStart >= 0 && cssEnd > cssStart ? css.slice(cssStart, cssEnd).replace(/\/\*[\s\S]*?\*\//g, '') : '';
ok(sameCss.includes('--qbw-same-card-h:clamp(18rem,calc(100vh - 32rem),34rem)'), '同类保护 CSS：卡片固定高度变量（clamp 随视口）');
ok(sameCss.includes('.qbw-same-card{display:flex;flex-direction:column;height:var(--qbw-same-card-h);min-height:0;min-width:0;padding:0;overflow:hidden}'), '同类保护 CSS：卡片 flex 列 + 固定高度 + overflow hidden');
ok(sameCss.includes('.qbw-same-card-head{flex:0 0 auto;'), '同类保护 CSS：卡头不参与滚动（flex 0 0 auto）');
ok(sameCss.includes('.qbw-same-card-body{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;scrollbar-gutter:stable;'), '同类保护 CSS：卡身独立纵向滚动 + 稳定滚动条槽位');
ok(sameCss.includes('.qbw-same-platforms{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));'), '同类保护 CSS：平台选择三列等宽网格');
ok(sameCss.includes('@media(max-width:53.75em){\n  .qbw-v3 .qbw-same-platforms{grid-template-columns:minmax(0,1fr)}'), '同类保护 CSS：≤860px（760）平台选择单列；1100/1440 三列对称');
ok(sameCss.includes('.qbw-same-platform:focus-visible{outline:') && sameCss.includes('.qbw-same-wx-details summary:focus-visible{outline:'), '同类保护 CSS：平台 tab 与明细 summary 有可见键盘焦点态');
ok(!sameCss.includes('height:100%') && !/#[0-9a-fA-F]{3,8}\b/.test(sameCss) && !/rgba?\(/.test(sameCss) && !/\d+px\b/.test(sameCss), '同类保护 CSS：只用 --qbw-* token / rem，无 height:100%、无写死 hex/rgba/px');
ok(css.includes('.qbw-v3 .qbw-topbar > div:first-child{min-height:57px}'), '顶栏 min-height:57px 仍在');

// ═══════════════════════════════════════════════════════════════════════════════
// 二、极小 React 运行时 + fetch 内存 mock（加载真实 lib/client.js）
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
function walk(node, fn, hidden = false) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn, hidden)); return; }
  const style = node.props && node.props.style;
  const nowHidden = hidden || Boolean(style && style.display === 'none');
  fn(node, nowHidden);
  for (const child of node.children || []) walk(child, fn, nowHidden);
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

const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });
const ISO = '2026-12-20T07:10:00.000Z';
const FUTURE = new Date(Date.now() + 8 * 60000).toISOString();
const PAST = new Date(Date.now() - 8 * 60000).toISOString();
// P79-S2 Q5A：三态桥接夹具。P77_S5_BRIDGE=running|unreachable|down 可让整壳截图/度量用指定态。
const BRIDGE_FIXTURES = {
  running: { running: true, ok: true, port: 3100, pid: 42, alive: true, reachable: true },
  unreachable: { running: false, ok: false, port: 3100, pid: null, lockPid: 42, alive: true, reachable: false },
  down: { running: false, ok: false, port: 3100, pid: null, lockPid: null, alive: false, reachable: false },
};
const bridgeFixture = (name = 'running') => ({ ...(BRIDGE_FIXTURES[name] || BRIDGE_FIXTURES.running) });
const world = { mode: 'ok', wxEnabled: true, wxCooling: true, requests: [], toasts: [], setCalls: [], setBiliCalls: [], saveCalls: [], bridge: bridgeFixture() };

function qqConfig() {
  return {
    fishGuard: {
      enabled: true, windowMs: 600000, cooldownMs: 600000, maxFish: 5, maxConsecutiveFish: 5, singleFishMaxConsecutive: 5,
      maxFishMessages: 8, maxFishRatio: 0.6, minSample: 8, minFishSendersForRatio: 2, groupNestMaxFish: 3, groupNestIds: [],
      namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'], groupNameSuffixes: ['肥鱼', 'fish'], exemptNames: [], exemptIds: [], fishIds: [], bypassDirectAddress: true, blockSends: true,
    },
    wechat: {
      admin: ['wxid_owner_fixture'], allow: { private: [], groups: ['10001@chatroom'] }, deny: { users: [] },
      group: { requireAt: true, names: ['小助手'], aliases: ['小助'], freeChat: { enabled: false, chance: 0.06, cooldownSec: 30, maxRepliesPerMinute: 10 } },
      fishGuard: {
        enabled: world.wxEnabled, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 3, maxSameMessages: 8, maxSameRatio: 0.6, minSample: 8,
        singleSameMaxConsecutive: 5, maxConsecutiveSame: 5, namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'],
        groupNameContains: ['肥鱼', 'fish'], groupNestMaxSameSenders: 2, sameIds: [], exemptIds: [], exemptNames: [], bypassDirectAddress: true, blockWakes: true,
      },
    },
    subsystems: { main: { enabled: true }, qq: { enabled: true }, wechat: { enabled: true }, bili: { enabled: true }, work: { enabled: false }, paint: { enabled: false } },
  };
}
function biliConfig() {
  return { fishGuard: { enabled: true, namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'], exemptNames: [] } };
}
function defaultsFixture() {
  return { ok: true, qq: { fishGuard: { enabled: true }, wechat: { fishGuard: { enabled: false } } }, bili: { fishGuard: { enabled: true } }, unified: {} };
}
function qqFixture() {
  if (world.mode === 'fail-all') return null;
  const items = world.mode === 'empty' ? [] : world.mode === 'many'
    ? Array.from({ length: 15 }, (_, i) => ({ key: `group:${i + 1}`, groupId: String(i + 1), groupName: `摸鱼群${i + 1}`, at: `2026-12-${String(20 - (i % 9)).padStart(2, '0')}T10:00:00+08:00`, reason: i % 2 ? 'fish-streak' : 'fish-count', fishCount: 5, active: i === 0, until: i === 0 ? FUTURE : PAST }))
    : [
      { key: 'group:1', groupId: '1', groupName: '摸鱼群', at: '2026-12-20T10:00:00+08:00', reason: 'fish-count', fishCount: 5, active: true, until: FUTURE },
      { key: 'group:2', groupId: '2', groupName: '二群', at: '2026-12-19T09:00:00+08:00', reason: 'fish-streak', fishCount: 3, active: false },
    ];
  return { ok: true, active: items.filter((x) => x.active).length, today: world.mode === 'empty' ? 0 : 3, config: { enabled: true }, items };
}
function biliFixture() {
  if (world.mode === 'fail-all') return null;
  const fg = world.mode === 'empty'
    ? { today: '2026-12-20', dailyLikes: 0, dailyGathers: 0, checkCount: 0, records: [], likeBlockedUntil: '' }
    : { today: '2026-12-20', dailyLikes: 2, dailyGathers: 1, checkCount: 12,
      records: [
        { at: '2026-12-20T11:00:00+08:00', bvid: 'BV1xx411c7mD', source: 'comment', flooded: true, gather: { rpid: 1 }, fishTopLevel: 4 },
        { at: '2026-12-19T11:00:00+08:00', bvid: 'BV1yy411c7mE', source: 'like', flooded: true, fishTopLevel: 2 },
      ], likeBlockedUntil: '' };
  return { ok: true, character: { id: 'c1', name: '测试角色' }, credentials: true, stateFile: 'D:/fixture/fish-guard.json', fishGuard: fg };
}
function wechatFixture() {
  if (world.mode === 'fail-all') return null;
  const enabled = world.wxEnabled;
  const records = world.mode === 'empty' ? [] : [
    { at: '2026-12-20T11:00:00+08:00', groupId: 'g-1a2b3c4d', groupName: '摸鱼测试群', reason: 'same-count', reasonText: '不同同类账号太多', sameSenders: 3, sameMessages: 6, totalMessages: 9, sameRatio: 0.6667, consecutiveSame: 2, until: FUTURE, active: enabled && world.wxCooling },
    { at: '2026-12-19T11:00:00+08:00', groupId: 'g-5e6f7a8b', groupName: '第二测试群', reason: 'same-ratio', reasonText: '同类消息占比过高', sameSenders: 2, sameMessages: 3, totalMessages: 4, sameRatio: 0.75, consecutiveSame: 1, until: PAST, active: false },
  ];
  return { ok: true, version: '1.31.0', enabled: true,
    sameProtection: {
      enabled, activeGroups: enabled && world.wxCooling && world.mode !== 'empty' ? [{ group: 'g-1a2b3c4d', until: Date.now() + 8 * 60000 }] : [],
      todayCount: world.mode === 'empty' ? 0 : (enabled ? 2 : 0), records,
      config: { enabled, windowMs: 600000, cooldownMs: 600000, maxSameSenders: 3, maxSameMessages: 8, maxSameRatio: 0.6, minSample: 8, singleSameMaxConsecutive: 5, maxConsecutiveSame: 5, namePrefixes: [], nameContains: ['肥鱼'], nameSuffixes: ['肥鱼', 'fish', '鱼'], groupNameContains: ['肥鱼', 'fish'], groupNestMaxSameSenders: 2, sameIdCount: 0, exemptIdCount: 0, exemptNameCount: 0, bypassDirectAddress: true, blockWakes: true },
      generatedAt: Date.now(),
    }, config: { freeChatEnabled: false, requireAt: true } };
}
function budgetFixture() {
  return {
    ok: true, day: '2026-12-20', updatedAt: 1766205000000,
    limits: { main: { cny: 10, tokens: null }, qq: { cny: 5, tokens: 8000000 }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: 5000000 }, work: { cny: null, tokens: null }, paint: { cny: 2, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 30, tokens: 50000000 } },
    usage: { main: { cost: 0.12, tokens: 15230 }, qq: { cost: 0.56, tokens: 48210 }, wechat: { cost: 0.03, tokens: 3210 }, bili: { cost: 0.21, tokens: 18340 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0.08, tokens: 920 }, other: { cost: 0.01, tokens: 810 }, total: { cost: 1.01, tokens: 86720 } },
    ratios: { main: { cny: 0.012 }, qq: { cny: 0.112, tokens: 0.006 }, wechat: {}, bili: { tokens: 0.0037 }, work: {}, paint: { cny: 0.04 }, other: {}, total: { cny: 0.0337, tokens: 0.0017 } },
    blocked: {}, alertedToday: null, priceTable: { version: '2026-12-01' },
    official: { ok: true, available: true, configured: true, balances: [{ total: '48.26', granted: '10.00', toppedUp: '38.26', currency: 'CNY' }] },
    peak: { source: 'rules', known: true, peak: false, label: '空闲（半价）', reason: 'weekend', window: { start: '00:30', end: '08:30' } },
  };
}
function overviewFixture() {
  return { ok: true, version: '1.31.0', privacyPolicyVersion: 3, bridge: { ...world.bridge, snowluma: { connected: true, everConnected: true } }, bili: { available: true, enabled: true }, memory: { qqToBili: { enabled: true, chars: 100 }, paths: {} }, memoryV2: { short: 1, long: 2, critical: 3, categories: 4 }, scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, updates: { pendingCount: 0, results: [], pending: [] }, launch: {}, alignment: { links: 0, candidates: 0 }, mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '测试角色' }, orchestrator: { enabled: false, ready: false, steps: [], platforms: [] }, subsystems: { ok: true, switches: { main: true, qq: true, wechat: false, bili: true, work: false, paint: false }, main: { running: true, error: '' }, qq: { running: true }, wechat: { bridgeRunning: true }, bili: { running: true }, work: { running: false, armed: true }, paint: { running: false, armed: true }, fleet: { characters: [] }, work: { queueByOwner: [] }, paint: { queueByOwner: [] } }, security: {}, paths: {}, files: {} };
}
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  world.requests.push({ url: u, method });
  if (u.includes('/fish-guard/qq')) { const fx = qqFixture(); return fx ? mkResp(fx) : mkResp({ ok: false, error: '桥接没起（夹具）', hint: '重启宿主' }, 502); }
  if (u.includes('/bili/fish-guard')) { const fx = biliFixture(); return fx ? mkResp(fx) : mkResp({ ok: false, error: 'B站状态读不到（夹具）', hint: '稍后重试' }, 503); }
  if (u.includes('/wechat/overview')) { const fx = wechatFixture(); return fx ? mkResp(fx) : mkResp({ ok: false, error: '微信桥接未连上（夹具）', hint: '查看桥接' }, 503); }
  if (u.includes('/config/defaults')) return mkResp(defaultsFixture());
  if (u.includes('/bootstrap')) return mkResp({ ok: true, checkedAt: ISO, errors: [], overview: overviewFixture(), config: { qq: qqConfig(), bili: biliConfig(), unified: { admin: { qq: '456', biliMid: '12345' }, memory: {}, persona: {}, platforms: {} }, stamps: { qq: 'q1', bili: 'b1', unified: 'u1' } }, budget: budgetFixture(), processes: { rows: {}, counts: {} } });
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
const testExports = moduleExports.__test;
const settle = () => rt.settle();

// 纯登记表口径：扩展新平台只需加登记项（buildSameAccountPlatform 消费接口数据，不判断平台业务）
ok(Array.isArray(testExports?.SAME_ACCOUNT_PLATFORM_DEFS) && testExports.SAME_ACCOUNT_PLATFORM_DEFS.map((d) => d.id + ':' + d.label).join(',') === 'qq:QQ,wechat:微信,bili:B站', '登记表：__test 导出三平台描述符（qq/wechat/bili）');
{
  const fakeDef = { id: 'future', label: '未来平台', read: () => ({ enabled: false, cooldown: { active: false, until: 0, text: '无' }, todayCount: 0, lastRecord: null, recordCount: 0, records: [], extra: '' }), readParams: () => ({ parameterFields: [] }) };
  const built = testExports.buildSameAccountPlatform(fakeDef, { loadStates: { future: { loading: false, data: { ok: true }, error: '' } }, qq: {}, bili: {}, defaults: null, nowMs: Date.now() });
  ok(built.id === 'future' && built.statusText === '关闭' && built.recentRows.length === 0 && built.label === '未来平台', '登记表：新平台直接进 buildSameAccountPlatform（无需改模板）');
}

// ── 页面离线渲染 + 交互 ──────────────────────────────────────────────────────
const toastRecorder = (msg, opts) => world.toasts.push({ msg: String(msg), opts: opts || null });
const pageProps = { qq: qqConfig(), set: (p, v) => world.setCalls.push([p, v]), bili: biliConfig(), setBili: (p, v) => world.setBiliCalls.push([p, v]), onSave: (r) => world.saveCalls.push(r), busy: '', toast: toastRecorder, overview: { bridge: { running: true } }, defaults: defaultsFixture(), dirty: false };
const renderPage = async (patch = {}) => { rt.reset(); const tree = await rt.render(React.createElement(pages.SameAccountTab, { ...pageProps, ...patch })); await settle(); return tree; };
const selectPlatform = async (tree, id) => { const tab = byAttr(tree, 'role', 'tab').find((n) => n.props['data-platform'] === id); await tab.props.onClick(); await settle(); return rt.render(React.createElement(pages.SameAccountTab, { ...pageProps })); };
world.mode = 'ok'; world.wxEnabled = true; world.wxCooling = true;

{
  let tree = await renderPage();
  const tabs = byAttr(tree, 'role', 'tab');
  ok(tabs.length === 3 && tabs.map((t) => t.props['data-platform']).join(',') === 'qq,wechat,bili', '渲染：顶部三个平台 tab（登记表顺序 qq/wechat/bili）');
  ok(tabs[0].props['aria-selected'] === 'true' && tabs[0].props.tabIndex === 0 && tabs[1].props.tabIndex === -1, '渲染：默认选中 QQ（aria-selected=true，roving tabindex）');
  ok(tabs.every((t) => t.props['aria-controls'] === `same-platform-panel-${t.props['data-platform']}` && t.props.id === `same-platform-tab-${t.props['data-platform']}`), '渲染：每个 tab 都绑定自己的 aria-controls / id');
  ok(tabs.map((t) => t.props['data-status']).join(',') === 'cooling,cooling,enabled', '渲染：tab 状态一眼可见（QQ 冷却中 / 微信 冷却中 / B站 启用）', tabs.map((t) => t.props['data-status'] + ':' + norm(textOf(t))).join(' | '));
  ok(norm(textOf(tabs[0])).includes('今日 3 次') && norm(textOf(tabs[0])).includes('不同鱼太多'), '渲染：QQ tab 显示今日触发次数与最近状态');
  ok(norm(textOf(tabs[1])).includes('今日 2 次') && norm(textOf(tabs[1])).includes('不同同类账号太多'), '渲染：微信 tab 显示今日触发次数与最近状态');
  ok(norm(textOf(tabs[2])).includes('今日 1 次') && norm(textOf(tabs[2])).includes('鱼太多 · 聚拢'), '渲染：B站 tab 显示今日触发次数与最近状态');
  let panel = byAttr(tree, 'role', 'tabpanel')[0];
  ok(panel && panel.props.id === 'same-platform-panel-qq' && panel.props['aria-labelledby'] === 'same-platform-tab-qq' && panel.props['data-same-platform-card'] === 'qq', '渲染：tabpanel 跟随选中平台（QQ）');
  ok(byClass(tree, 'qbw-same-card-body').length === 1 && byClass(tree, 'qbw-same-card-body')[0].props.role === 'region' && byClass(tree, 'qbw-same-card-body')[0].props.tabIndex === 0, '渲染：卡片只有一个可聚焦的卡身滚动区');
  ok(byClass(tree, 'qbw-same-card-head').length === 1 && byClass(tree, 'qbw-same-card-head')[0].children.length > 0, '渲染：卡片有固定卡头');
  const html = (() => { const acc = []; const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;'); const rec = (n) => { if (n == null) return; if (typeof n !== 'object') { acc.push(esc(n)); return; } if (Array.isArray(n)) { n.forEach(rec); return; } acc.push(' '); (n.children || []).forEach(rec); }; rec(tree); return acc.join(''); })();
  ok(html.includes('QQ 同类保护') && html.includes('启用 QQ 同类保护') && html.includes('多少条不同的鱼算泛滥') && html.includes('鱼窝群的收紧阈值') && html.includes('保护期内硬拦发送'), '渲染：QQ 平台默认展开显示其完整参数（含鱼窝阈值 / blockSends）');
  ok(!html.includes('启用微信同类保护') && !html.includes('启用 B站 同类保护') && !html.includes('同类昵称包含词'), '渲染：QQ 选中时不显示微信/B站无关字段');
  const kpis = byAttr(tree, 'data-kpi');
  ok(kpis.length === 4 && norm(textOf(kpis[1])).includes('3 次') && norm(textOf(kpis[2])).includes('2 条') && norm(textOf(kpis[0])).includes('冷却中') && norm(textOf(kpis[3])).includes('保护到'), '渲染：卡内 KPI（开关状态 冷却中 / 今日触发 3 次 / 记录 2 条 / 保护到 …）', kpis.map((k) => norm(textOf(k))).join(' | '));
  ok(norm(textOf(byAttr(tree, 'data-same-last')[0])).includes('不同鱼太多'), '渲染：卡内最近一次带中文原因');
  const tbody = findAll(tree, (n) => n.type === 'tbody')[0];
  const rows = tbody ? findAll(tbody, (n) => n.type === 'tr') : [];
  ok(rows.length === 2 && rows.every((r) => r.props['data-row-platform'] === 'QQ'), '渲染：最近触发只显示当前平台 QQ（2 行），平台徽标 QQ');
  ok(norm(textOf(tree)).includes('摸鱼群') && !norm(textOf(tree)).includes('BV1xx411c7mD') && !norm(textOf(tree)).includes('摸鱼测试群'), '渲染：QQ 视图不混入 B站/微信记录');
  ok(byClass(tree, 'qbw-module').some((m) => norm(textOf(m)).includes('QQ 触发明细')), '渲染：QQ 只读触发明细保留（折叠 Module）');
  ok(typeof findButton(tree, '刷新状态') === 'object' && findButton(tree, '刷新状态').props['data-same-refresh'] === 'qq', '渲染：卡头有只读「刷新状态」入口');
  const pageButtons = findAll(tree, (n) => n.type === 'button');
  ok(pageButtons.filter((b) => btnText(b).includes('保存')).length === 0 && world.saveCalls.length === 0, '渲染：页内没有第二个保存入口（保存只在底部消息台）');
  ok(byAttr(tree, 'data-same-save-state')[0]?.props['data-same-save-state'] === 'clean' && norm(textOf(byAttr(tree, 'data-same-save-state')[0])).includes('已保存'), '渲染：无草稿时保存状态为已保存（不显示保存按钮）');

  // 编辑参数 → 只进草稿 set（不直接 POST）
  const numInputs = findAll(tree, (n) => n.type === 'input' && n.props.type === 'number');
  const maxFishInput = numInputs.find((n) => n.props.value === 5 && n.props.max === 20);
  ok(Boolean(maxFishInput), '交互：找到 QQ「多少条不同的鱼算泛滥」数字输入框（值来自配置）');
  world.setCalls.length = 0;
  maxFishInput.props.onChange({ target: { value: '6' } });
  ok(world.setCalls.length === 1 && JSON.stringify(world.setCalls[0]) === JSON.stringify([['fishGuard', 'maxFish'], 6]), '交互：改 QQ 阈值只调用 set([fishGuard,maxFish], 6) 进草稿，不发请求');
  ok(world.requests.filter((r) => r.method === 'POST').length === 0, '交互：改参数不直接 POST，保存仍走底部消息台 /config');

  // 键盘切换平台（ArrowRight → 微信；End → B站；Home → QQ）
  const tablist = byAttr(tree, 'role', 'tablist')[0];
  let prevented = 0;
  tablist.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented += 1; } });
  await settle();
  tree = await rt.render(React.createElement(pages.SameAccountTab, { ...pageProps }));
  ok(prevented === 1 && byAttr(tree, 'role', 'tab').find((t) => t.props['data-platform'] === 'wechat').props['aria-selected'] === 'true' && byAttr(tree, 'role', 'tabpanel')[0].props.id === 'same-platform-panel-wechat', '键盘：ArrowRight 切到微信，tabpanel/aria-selected 跟随');
  ok(byAttr(tree, 'role', 'tab').find((t) => t.props['data-platform'] === 'wechat').props.tabIndex === 0 && byAttr(tree, 'role', 'tab').find((t) => t.props['data-platform'] === 'qq').props.tabIndex === -1, '键盘：roving tabindex 跟随选中项');
  byAttr(tree, 'role', 'tablist')[0].props.onKeyDown({ key: 'End', preventDefault: () => {} });
  await settle();
  tree = await rt.render(React.createElement(pages.SameAccountTab, { ...pageProps }));
  ok(byAttr(tree, 'role', 'tabpanel')[0].props.id === 'same-platform-panel-bili', '键盘：End 切到 B站');
  byAttr(tree, 'role', 'tablist')[0].props.onKeyDown({ key: 'Home', preventDefault: () => {} });
  await settle();
  tree = await rt.render(React.createElement(pages.SameAccountTab, { ...pageProps }));
  ok(byAttr(tree, 'role', 'tabpanel')[0].props.id === 'same-platform-panel-qq', '键盘：Home 切回 QQ');

  // 鼠标切到微信：默认关闭/开关/词表/名单全在，默认展开
  tree = await selectPlatform(tree, 'wechat');
  const wxPanel = byAttr(tree, 'role', 'tabpanel')[0];
  const wxPageText = norm(textOf(tree));
  ok(wxPanel.props['data-same-platform-card'] === 'wechat' && norm(textOf(wxPanel)).includes('微信 同类保护'), '交互：点微信 tab 后卡头为「微信 同类保护」');
  const wxHtmlText = norm(textOf(wxPanel));
  for (const label of ['启用微信同类保护', '统计窗口', '触发后冷却', '多少位不同同类算扎堆', '同类消息条数阈值', '同类消息占比阈值', '占比判定最少样本', '同一同类连续多少条才拦', '连续同类消息阈值', '同类昵称开头词', '同类昵称包含词', '同类昵称结尾词', '鱼窝群名包含词', '鱼窝群收紧阈值', '显式同类 senderId', '豁免 senderId', '豁免昵称', '被直接找 ta 时放行', '保护期硬拦自动唤醒']) {
    ok(wxHtmlText.includes(label), `渲染：微信参数默认展开可见「${label}」`);
  }
  ok(!wxHtmlText.includes('启用 QQ 同类保护') && !wxHtmlText.includes('启用 B站 同类保护') && !wxHtmlText.includes('鱼窝群的收紧阈值'), '渲染：微信选中时不显示 QQ/B站 无关字段');
  ok(wxPageText.includes('摸鱼测试群'), '渲染：微信触发表含微信群名');
  ok(wxPageText.includes('不同同类账号太多') && wxPageText.includes('同类消息占比过高'), '渲染：微信触发表原因用中文');
  ok(!wxPageText.includes('BV1xx411c7mD') && !wxPageText.includes('摸鱼群 '), '渲染：微信触发表不混入 QQ/B站 记录（QQ 群名/ B站 bvid）');
  const wxTbody = findAll(tree, (n) => n.type === 'tbody')[0];
  const wxRows = wxTbody ? findAll(wxTbody, (n) => n.type === 'tr') : [];
  ok(wxRows.length === 2 && wxRows.every((r) => r.props['data-row-platform'] === '微信'), '渲染：触发表按当前平台过滤（微信 2 行）');
  ok(byAttr(tree, 'data-same-wx-boundary').length === 1, '渲染：微信只读边界明细保留（节点存在）');
  ok(wxPageText.includes('不删也不拦真实聊天历史和短时记忆'), '渲染：微信边界写明不删不拦历史与短时记忆');
  ok(wxPageText.includes('不猜身份：senderId 缺失的消息不计数'), '渲染：微信边界写明不猜身份/senderId 缺失不计数');
  ok(wxPageText.includes('历史脱敏记录可继续查阅'), '渲染：微信边界写明脱敏与关闭恢复');
  const wxCbs = findAll(tree, (n) => n.type === 'input' && n.props.type === 'checkbox');
  const wxEnableCb = byClass(wxPanel, 'qbw-same-params')[0] ? findAll(byClass(wxPanel, 'qbw-same-params')[0], (n) => n.type === 'input' && n.props.type === 'checkbox')[0] : null;
  ok(Boolean(wxEnableCb) && wxEnableCb.props.checked === true && wxEnableCb.props.disabled !== true, '渲染：微信同类保护开关反映当前配置（启用夹具为勾选，可编辑）');
  const bypassCb = wxCbs.find((n) => n.props.disabled === true);
  ok(Boolean(bypassCb) && bypassCb.props.checked === true, '渲染：bypassDirectAddress 只读勾选（固定放行，不可关）');
  world.setCalls.length = 0;
  wxEnableCb.props.onChange({ target: { checked: false } });
  ok(world.setCalls.length === 1 && JSON.stringify(world.setCalls[0]) === JSON.stringify([['wechat', 'fishGuard', 'enabled'], false]), '交互：关闭微信开关只走 set([wechat,fishGuard,enabled], false) 进草稿');
  ok(world.saveCalls.length === 0 && world.requests.filter((r) => r.method === 'POST').length === 0, '交互：改微信开关不触发页内保存/POST（底部消息台统一提交）');

  // dirty 状态提示
  tree = await renderPage({ dirty: true });
  ok(byAttr(tree, 'data-same-save-state')[0].props['data-same-save-state'] === 'dirty' && norm(textOf(byAttr(tree, 'data-same-save-state')[0])).includes('下方消息台') && findAll(tree, (n) => n.type === 'button').filter((b) => btnText(b).includes('保存')).length === 0, '渲染：有草稿时页面只提示去下方消息台保存，不出现第二个保存按钮');
  // P79-S2 Q5A：三态。进入页面会强制刷新 overview（?refresh=1），夹具以 world.bridge 为准。
  ok(world.requests.some((r) => String(r.url).includes('/overview?refresh=1')), '三态：进入页面强制刷新一次 overview（?refresh=1），不吃旧缓存');
  world.bridge = { running: false, alive: false, ok: false, port: 3100, pid: null };
  tree = await renderPage({ overview: { bridge: { running: false } } });
  const downNode = byAttr(tree, 'data-same-save-state')[0];
  ok(norm(textOf(downNode)).includes('桥接未连接，保存只写配置不启动它') && downNode.props['data-same-bridge-state'] === 'down' && !norm(textOf(downNode)).includes('保存并生效会重启'), '三态：未启动 →「桥接未连接，保存只写配置不启动它」，不假称生效');
  world.bridge = { running: false, alive: true, ok: false, port: 3100, pid: 42 };
  tree = await renderPage({ overview: { bridge: { running: false } } });
  const strandedNode = byAttr(tree, 'data-same-save-state')[0];
  ok(norm(textOf(strandedNode)).includes('桥接进程在，但控制台连不上（检查端口/token）') && strandedNode.props['data-same-bridge-state'] === 'unreachable' && !norm(textOf(strandedNode)).includes('桥接未连接'), '三态：端口闭但进程在 →「桥接进程在，但控制台连不上（检查端口/token）」，不误报没在跑');
  world.bridge = { running: true, alive: true, ok: true, port: 3100, pid: 42 };

  // B站：4 个字段组完整、默认展开、只显示 B站记录
  tree = await selectPlatform(tree, 'bili');
  const biliPanel = byAttr(tree, 'role', 'tabpanel')[0];
  const biliText = norm(textOf(biliPanel));
  const biliPageText = norm(textOf(tree));
  const biliRecentText = norm(textOf(byAttr(tree, 'data-same-recent')[0] || { children: [] }));
  ok(biliPanel.props['data-same-platform-card'] === 'bili' && biliText.includes('B站 同类保护'), '交互：点 B站 tab 后卡头为「B站 同类保护」');
  for (const label of ['启用 B站 同类保护', '每次醒来强制聚拢', '采样评论数', '鱼顶层评论上限', '不同鱼账号上限', '同时看热度序', '额外认定的鱼 mid', '豁免 mid', '风控冷却分钟', '启用聚拢回复', '聚拢楼的回复上限', '楼里太多', '启用给鱼点赞', '每天最多点赞', '点赞最小间隔']) {
    if (label === '楼里太多') continue;
    ok(biliText.includes(label), `渲染：B站参数默认展开可见「${label}」`);
  }
  ok(biliText.includes('启用聚拢回复') && biliText.includes('聚拢楼的鱼回复上限') && biliText.includes('发评论后等多久再点赞') && biliText.includes('点赞失败后冷却小时'), '渲染：B站聚拢/点赞组全部保留');
  ok(!biliText.includes('启用 QQ 同类保护') && !biliText.includes('启用微信同类保护'), '渲染：B站选中时不显示 QQ/微信无关字段');
  const biliTbody = findAll(tree, (n) => n.type === 'tbody')[0];
  const biliRows = biliTbody ? findAll(biliTbody, (n) => n.type === 'tr') : [];
  ok(biliRows.length === 2 && biliRows.every((r) => r.props['data-row-platform'] === 'B站'), '渲染：B站触发表只含 B站行（2 行）');
  ok(biliRecentText.includes('BV1xx411c7mD') && biliRecentText.includes('BV1yy411c7mE') && biliRecentText.includes('鱼太多 · 聚拢'), '渲染：B站触发表显示 bvid 与中文原因/状态');
  ok(!biliRecentText.includes('摸鱼测试群') && !biliRecentText.includes('不同同类账号太多'), '渲染：B站触发表不混入微信记录');
  ok(byClass(tree, 'qbw-module').some((m) => norm(textOf(m)).includes('B站 检查与点赞记录')), '渲染：B站 只读明细（检查与点赞记录）保留');
}

// 刷新通知：成功 → ok；失败 → warn + detail/hint（全部进消息台，不靠字符前缀）
{
  world.mode = 'ok'; world.toasts.length = 0;
  let tree = await renderPage();
  const refresh = findButton(tree, '刷新状态');
  await refresh.props.onClick(); await settle();
  ok(world.toasts.some((t) => t.opts?.level === 'ok' && t.msg.includes('QQ 同类保护状态已刷新') && t.opts?.source === 'same-account:refresh'), '通知：刷新状态成功走 notify({level:"ok", source})');
  world.mode = 'fail-all'; world.toasts.length = 0;
  rt.reset();
  tree = await rt.render(React.createElement(pages.SameAccountTab, { ...pageProps }));
  await settle();
  ok(byAttr(tree, 'role', 'tab').every((t) => t.props['data-status'] === 'unknown' && norm(textOf(t)).includes('无法确认')), '错误态：三平台状态读取失败均显示「无法确认」（中性，不当失败红）');
  const errBars = findAll(tree, (n) => hasClass(n, 'qbw-errorbar'));
  ok(errBars.length === 1 && norm(textOf(errBars[0])).includes('QQ 同类保护状态读取失败') && norm(textOf(errBars[0])).includes('桥接没起（夹具）'), '错误态：卡片内 ErrorBar 显示失败原因与平台');
  const kpisErr = byAttr(tree, 'data-kpi');
  ok(kpisErr.length === 4 && norm(textOf(kpisErr[1])) === '今日触发 —' && norm(textOf(kpisErr[2])) === '记录条数 —' && !norm(textOf(kpisErr[1])).includes('0 次') && !norm(textOf(kpisErr[2])).includes('0 条'), '错误态：今日触发/记录条数显示「—」，不显示假 0');
  ok(norm(textOf(byAttr(tree, 'data-same-last')[0])).includes('—') && findAll(tree, (n) => n.type === 'tbody').length === 0 && norm(textOf(tree)).includes('还没有触发记录'), '错误态：最近一次显示「—」，不拿假空记录冒充读到；空态中性说明');
  const errRefresh = findButton(tree, '刷新状态');
  await errRefresh.props.onClick(); await settle();
  ok(world.toasts.some((t) => t.opts?.level === 'warn' && t.msg.includes('QQ 同类保护状态读取失败') && String(t.opts?.detail || '').includes('桥接没起（夹具）') && String(t.opts?.hint || '').length > 0), '通知：刷新失败走 notify({level:"warn", detail, hint})');
  ok(norm(textOf(byAttr(tree, 'tabpanel')[0] || byAttr(tree, 'role', 'tabpanel')[0])).includes('启用 QQ 同类保护'), '错误态：参数仍可编辑（schema 字段不依赖状态接口）');
}

// 空态：加载成功但 0 触发（真实 0 可以显示）
{
  world.mode = 'empty'; world.wxEnabled = false; world.wxCooling = false;
  pageProps.qq = qqConfig();
  let tree = await renderPage();
  ok(byAttr(tree, 'role', 'tab').find((t) => t.props['data-platform'] === 'wechat').props['data-status'] === 'disabled' && norm(textOf(byAttr(tree, 'role', 'tab').find((t) => t.props['data-platform'] === 'wechat'))).includes('今日 0 次'), '空态：微信默认关闭 → tab 显示「关闭」+ 今日 0 次（真实 0）');
  ok(norm(textOf(byAttr(tree, 'data-kpi').find((n) => n.props['data-kpi'] === 'today'))).includes('0 次') && norm(textOf(tree)).includes('QQ 群同类密度达到阈值'), '空态：QQ 今日 0 次 + 空态说明何时会出现记录');
  tree = await selectPlatform(tree, 'wechat');
  const wxEmptyText = norm(textOf(tree));
  ok(wxEmptyText.includes('默认关闭时不会产生新记录') && wxEmptyText.includes('默认关闭：不计数、不冷却，与旧行为一致') && !wxEmptyText.includes('保护到 '), '空态：微信默认关闭空态写清何时出现、不显示冷却');
  const wxSwitch = findAll(byClass(tree, 'qbw-same-params')[0], (n) => n.type === 'input' && n.props.type === 'checkbox')[0];
  ok(wxSwitch && wxSwitch.props.checked === false, '渲染：微信默认关闭开关呈未勾选（值来自配置/真源）');
}

// 10 行上限
{
  world.mode = 'many'; world.wxEnabled = true; world.wxCooling = true; pageProps.qq = qqConfig();
  const tree = await renderPage();
  const tbody = findAll(tree, (n) => n.type === 'tbody')[0];
  const rows = tbody ? findAll(tbody, (n) => n.type === 'tr') : [];
  ok(rows.length === 10, `最近触发表最多 10 行（15 条 QQ 夹具截到 ${rows.length}）`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 三、无头 Edge 真实布局度量（整壳 .qbw-app；独立临时 profile，结束清理）
// ═══════════════════════════════════════════════════════════════════════════════
console.log('## 3. 无头 Edge 真实布局度量（三平台 × 浅/深 × 1440/1100/760）');
const EDGE = [process.env.EDGE_PATH || '', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => p && fs.existsSync(p));
ok(Boolean(EDGE), '渲染测量依赖本机 Edge（可用 EDGE_PATH 指定）');
if (EDGE) {
  const SHOTS = process.env.P77_S5_SHOTS ? path.resolve(String(process.env.P77_S5_SHOTS)) : '';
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
  async function shellHtml(platformId) {
    world.mode = 'ok'; world.wxEnabled = true; world.wxCooling = true; pageProps.qq = qqConfig();
    world.bridge = bridgeFixture(process.env.P77_S5_BRIDGE || 'running');
    rt.reset();
    let tree = await rt.render(React.createElement(pages.Shell));
    const navBtn = findAll(tree, (n) => n.type === 'button' && hasClass(n, 'qbw-nav-btn') && norm(textOf(n)).includes('同类保护'))[0];
    if (!navBtn) throw new Error('找不到导航「同类保护」');
    await navBtn.props.onClick(); await settle();
    tree = await rt.render(React.createElement(pages.Shell));
    if (platformId !== 'qq') {
      const tab = byAttr(tree, 'role', 'tab').find((n) => n.props['data-platform'] === platformId);
      if (!tab) throw new Error(`找不到平台 tab ${platformId}`);
      await tab.props.onClick(); await settle();
      tree = await rt.render(React.createElement(pages.Shell));
    }
    return toHtml(tree);
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-p77-s5-edge-'));
  if (!profile.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error('临时 profile 越界');
  const metricScript = `<script>window.addEventListener('load',function(){setTimeout(function(){
  function rect(el){if(!el)return null;var r=el.getBoundingClientRect();return {top:Math.round(r.top),bottom:Math.round(r.bottom),left:Math.round(r.left),right:Math.round(r.right),w:Math.round(r.width),h:Math.round(r.height)};}
  var de=document.documentElement,b=document.body,body=document.querySelector('.qbw-main .qbw-body');
  var m={vw:innerWidth,vh:innerHeight,overflowX:Math.max(de.scrollWidth-de.clientWidth,b.scrollWidth-de.clientWidth),bodyClientH:body?body.clientHeight:0,bodyScrollH:body?body.scrollHeight:0};
  var page=document.querySelector('.qbw-same-page');m.pageScrollW=page?page.scrollWidth:0;m.pageClientW=page?page.clientWidth:0;
  if(page){
    var grid=page.querySelector('.qbw-same-platforms');m.cols=getComputedStyle(grid).gridTemplateColumns.split(' ').filter(function(x){return x&&x!=='0px';}).length;
    m.tabs=Array.prototype.slice.call(page.querySelectorAll('[role=tab]')).map(function(t){var r=t.getBoundingClientRect();return {id:t.getAttribute('data-platform'),selected:t.getAttribute('aria-selected'),status:t.getAttribute('data-status'),top:Math.round(r.top),left:Math.round(r.left),w:Math.round(r.width),h:Math.round(r.height),text:t.textContent.slice(0,80)};});
    var card=page.querySelector('.qbw-same-card'),he=page.querySelector('.qbw-same-card-head'),be=page.querySelector('.qbw-same-card-body');
    var cr=card.getBoundingClientRect(),hr=he.getBoundingClientRect();var ht=hr.top,ct=cr.top;var sc=0;be.scrollTop=240;sc=be.scrollTop;
    var headMove=Math.round(he.getBoundingClientRect().top-ht),cardMoved=Math.round(card.getBoundingClientRect().top-ct);be.scrollTop=0;
    m.card={id:card.getAttribute('data-same-platform-card'),w:Math.round(cr.width),h:Math.round(cr.height),headH:Math.round(hr.height),headMove:headMove,cardMoved:cardMoved,bodyClientH:be.clientHeight,bodyScrollH:be.scrollHeight,scrolledTo:sc,overflowY:getComputedStyle(be).overflowY,overflowX:getComputedStyle(be).overflowX};
    m.kpis=page.querySelectorAll('.qbw-same-kpis [data-kpi]').length;m.title=card.querySelector('h4')?card.querySelector('h4').textContent:'';m.saveState=page.querySelector('[data-same-save-state]')?page.querySelector('[data-same-save-state]').getAttribute('data-same-save-state'):'';
    m.moduleCount=card.querySelectorAll('.qbw-module').length;m.fieldCount=card.querySelectorAll('.qbw-same-params .qbw-row').length;
    m.tableRows=page.querySelectorAll('.qbw-same-recent tbody tr').length;m.selectedTab=(page.querySelector('[role=tab][aria-selected=true]')||{}).getAttribute?page.querySelector('[role=tab][aria-selected=true]').getAttribute('data-platform'):'';
    m.saveButtons=Array.prototype.slice.call(page.querySelectorAll('button')).filter(function(x){return x.textContent.indexOf('保存')>=0;}).length;
  }
  var pre=document.createElement('pre');pre.id='metrics';pre.style.display='none';pre.textContent=JSON.stringify(m);b.appendChild(pre);
},320);});</script>`;
  const runEdge = (inner, theme, w, hh, shotPath = '') => {
    const file = path.join(profile, `page-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.html`);
    fs.writeFileSync(file, `<!doctype html><html lang="zh-CN"${theme === 'dark' ? ' style="color-scheme:dark"' : ''}><head><meta charset="utf-8"><style>${css}</style><style>html,body{margin:0;padding:0;height:100%;background:var(--qbw-surface);overflow:hidden}*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body${theme === 'dark' ? ' data-ds-dark-theme' : ''}><div class="qbw-panel-host" style="height:100vh">${inner}</div>${metricScript}</body></html>`, 'utf8');
    const args = ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, `--window-size=${w},${hh}`, '--virtual-time-budget=2200', '--dump-dom'];
    if (shotPath) args.push(`--screenshot=${shotPath}`);
    args.push('file:///' + file.replace(/\\/g, '/'));
    const res = spawnSync(EDGE, args, { encoding: 'utf8', timeout: 60000, windowsHide: true, maxBuffer: 60 * 1024 * 1024 });
    try { fs.rmSync(file, { force: true }); } catch {}
    const mm = /<pre id="metrics"[^>]*>([\s\S]*?)<\/pre>/.exec(String(res.stdout || ''));
    if (!mm) return null;
    try { return JSON.parse(mm[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')); } catch { return null; }
  };
  try {
    const htmlByPlatform = {};
    for (const id of ['qq', 'wechat', 'bili']) htmlByPlatform[id] = await shellHtml(id);
    ok(htmlByPlatform.qq.includes('qbw-same-page') && htmlByPlatform.wechat.includes('same-platform-panel-wechat') && htmlByPlatform.bili.includes('same-platform-panel-bili'), '整壳渲染：三平台选中态 HTML 导出成功');
    const report = [];
    for (const id of ['qq', 'wechat', 'bili']) {
      for (const theme of ['light', 'dark']) {
        for (const [w, hh, expectCols] of [[1440, 1000, 3], [1100, 900, 3], [760, 1000, 1]]) {
          const tag = `同类保护 ${id} ${theme} ${w}×${hh}`;
          const shot = SHOTS ? path.join(SHOTS, `${id}-${theme}-${w}x${hh}.png`) : '';
          const m = runEdge(htmlByPlatform[id], theme, w, hh, shot);
          if (!m) { ok(false, `${tag}：Edge 度量失败`); continue; }
          if (m && m.card) report.push({ tag, theme, w, hh, cols: m.cols, overflowX: m.overflowX, cardH: m.card.h, bodyClientH: m.card.bodyClientH, bodyScrollH: m.card.bodyScrollH, headMove: m.card.headMove, cardMoved: m.card.cardMoved, kpis: m.kpis, fieldCount: m.fieldCount, tableRows: m.tableRows, saveButtons: m.saveButtons, bodyClient: m.bodyClientH, bodyScroll: m.bodyScrollH });
          ok(m.overflowX === 0 && m.pageScrollW <= m.pageClientW + 1 && m.card && m.card.overflowX === 'hidden', `${tag}：无横向溢出（root ${m.overflowX} / card-body ${m.card && m.card.overflowX}）`);
          ok(m.tabs.length === 3 && m.tabs.every((t) => t.w > 0 && t.h > 0) && m.selectedTab === id && m.card && m.card.id === id, `${tag}：三平台 tab 可见，选中 ${id}`);
          if (expectCols === 3) ok(m.cols === 3 && new Set(m.tabs.map((t) => t.top)).size === 1 && new Set(m.tabs.map((t) => t.w)).size === 1, `${tag}：平台选择三列对称（cols=${m.cols}）`);
          else ok(m.cols === 1 && m.tabs[1].top > m.tabs[0].top && m.tabs[2].top > m.tabs[1].top && new Set(m.tabs.map((t) => t.w)).size === 1, `${tag}：平台选择单列堆叠（cols=${m.cols}）`);
          ok(m.card && m.card.h > 0 && m.card.h <= 560 && m.card.headH > 0 && m.card.bodyClientH > 0 && m.card.overflowY === 'auto' && m.card.bodyScrollH > m.card.bodyClientH, `${tag}：固定高度卡片卡头可见、参数区独立可滚（卡 ${m.card && m.card.h}px，卡身 ${m.card && m.card.bodyClientH}/${m.card && m.card.bodyScrollH}）`);
          ok(m.card && m.card.headMove === 0 && m.card.cardMoved === 0 && m.card.scrolledTo > 0, `${tag}：卡身滚动时卡头/卡片不滚走，实测可滚（${m.card && m.card.scrolledTo}px）`);
          ok(m.kpis === 4 && m.title.includes('同类保护') && m.saveButtons === 0 && m.moduleCount >= 1, `${tag}：4 个状态 KPI + 标题 + 页内 0 个保存按钮 + 参数模块已展开（${m.moduleCount} 组 / ${m.fieldCount} 字段）`);
          if (id === 'qq') ok(m.fieldCount >= 15 && m.tableRows === 2, `${tag}：QQ 字段默认展开（${m.fieldCount} 字段）且触发表可见`);
          if (id === 'wechat') ok(m.fieldCount >= 19 && m.tableRows === 2, `${tag}：微信字段默认展开（${m.fieldCount} 字段）且触发表可见`);
          if (id === 'bili') ok(m.fieldCount >= 24 && m.moduleCount >= 4, `${tag}：B站 4 组字段默认展开（${m.moduleCount} 组 / ${m.fieldCount} 字段）`);
        }
      }
    }
    if (SHOTS) fs.writeFileSync(path.join(SHOTS, 'report.json'), JSON.stringify(report, null, 2));
  } finally {
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n${failures.length ? '✗' : '✓'} test-p77-s5-same-protection-ui：${passed} 项通过，${failures.length} 项失败`);
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
process.exit(0);
