#!/usr/bin/env node
/**
 * @file scripts/test-capability-budget-ui.mjs
 * @role P76-S8 离线 UI 测试：共享「能力与额度」卡（纯换算 + 组件交互 + API mock）+ 发声只读路由（voice/capabilities，主人限定）。
 *       P76-FIX：卡从 7 个技能页撤掉，只在「用量与额度」页正文最末挂一次（默认折叠沿用组件约定）。
 * @note 全离线：不启浏览器/不连 DSH/不写真实 data；api mock 只在内存里，金额精确整数微元。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui');
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  const own = node.type === 'input' || node.type === 'select' || node.type === 'textarea' ? '' : textOf(node.children || []);
  return `${own}`;
}
function walk(node, fn) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn)); return; }
  fn(node);
  for (const child of node.children || []) walk(child, fn);
}
function findAll(tree, pred) { const out = []; walk(tree, (n) => { if (pred(n)) out.push(n); }); return out; }
const byType = (tree, type) => findAll(tree, (n) => n.type === type);
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${extra}` : ''}`); } };
const is = (a, b, label) => ok(JSON.stringify(a) === JSON.stringify(b), label, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);

// ── 极小 hooks 运行时（只实现本卡用到的 useState/useCallback/useEffect）──────────
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let effects = []; let dirty = false;
  const React = { Fragment: 'Fragment', createElement: h };
  const useState = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init; return [ctx.hooks[i], (v) => { const next = typeof v === 'function' ? v(ctx.hooks[i]) : v; if (next !== ctx.hooks[i]) { ctx.hooks[i] = next; dirty = true; } }]; };
  const useCallback = (fn) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; };
  const useEffect = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (!prev || !same) { ctx.hooks[i] = { deps: list ? [...list] : null }; effects.push(fn); }
  };
  const renderNode = (node, key) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, `${key}.${i}`));
    if (node.type === 'Fragment') return (node.children || []).map((n, i) => renderNode(n, `${key}.f${i}`));
    if (typeof node.type === 'function') {
      const hooks = hookMap.get(key) || []; hookMap.set(key, hooks);
      const prev = cursor; cursor = { i: 0, hooks };
      let out; try { out = node.type({ ...node.props, children: node.children && node.children.length ? node.children : node.props.children }); } finally { cursor = prev; }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((n, i) => renderNode(n, `${key}.${i}`)) };
  };
  async function render(vnode) {
    let tree = null;
    for (let pass = 0; pass < 8; pass += 1) {
      effects = []; dirty = false; tree = renderNode(vnode, 'root');
      for (const effect of effects) { try { effect(); } catch (error) { failures.push(`effect 异常：${error.message}`); } }
      await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve();
      if (!dirty) break;
    }
    return tree;
  }
  return { React, useState, useCallback, useEffect, render, reset: () => hookMap.clear() };
}

// ── 载入被测组件源码（真实前端源文件，非复制）──────────────────────────────────
const cardSrc = fs.readFileSync(path.join(UI, '16z-budget-card.js'), 'utf8');
const rt = createRuntime();
const apiCalls = [];
let apiImpl = null;
const api = async (url, options = {}) => { const method = String(options.method || 'GET').toUpperCase(); apiCalls.push({ url, method, body: options.body }); return apiImpl(url, method, options.body); };
const stubs = {
  StatusCard: (p) => h('StatusCard', p, [p.title, ' ', p.value, ' ', p.sub || '']),
  ToolRow: (p) => h('ToolRow', p, [p.label, ' ', p.hint || '', ' ', p.children || null]),
  CollapsibleCard: (p) => h('CollapsibleCard', p, [p.title || '', ' ', p.summary || '', ' ', p.children || []]),
  Btn: (p) => h('Btn', p, p.children || []),
  ErrorBar: (p) => h('ErrorBar', p, [p.message || '', ' ', p.hint || '', ' ', p.onRetry ? (p.retryText || '重试') : '']),
  Fragment: 'Fragment',
};
const mod = new Function('React', 'useState', 'useCallback', 'useEffect', 'h', 'StatusCard', 'ToolRow', 'CollapsibleCard', 'Btn', 'ErrorBar', 'api', 'console',
  `${cardSrc}\nreturn { CapabilityBudgetCard, capBudgetYuan, capBudgetYuanInput, capBudgetParseYuan };`)(
  rt.React, rt.useState, rt.useCallback, rt.useEffect, h, stubs.StatusCard, stubs.ToolRow, stubs.CollapsibleCard, stubs.Btn, stubs.ErrorBar, api, console,
);

// ── 1. 金额换算：元 ↔ 整数微元（不走浮点乘法）────────────────────────────────
{
  is(mod.capBudgetParseYuan('0'), { ok: true, value: 0 }, '0 元 → 0 微元');
  is(mod.capBudgetParseYuan('0.5'), { ok: true, value: 500000 }, '0.5 元 → 500000 微元');
  is(mod.capBudgetParseYuan('12.345678'), { ok: true, value: 12345678 }, '12.345678 元 → 12345678 微元（6 位小数精确）');
  is(mod.capBudgetParseYuan(' 0.000001 '), { ok: true, value: 1 }, '0.000001 元 → 1 微元（trim）');
  is(mod.capBudgetParseYuan('100.1'), { ok: true, value: 100100000 }, '100.1 元 → 100100000 微元');
  is(mod.capBudgetParseYuan('1000000000'), { ok: true, value: 1000000000000000 }, '上限 1,000,000,000 元 → 1e15 微元（安全整数）');
  for (const [raw, why] of [['-1', '负数'], ['12.1234567', '超过 6 位小数'], ['', '空'], ['abc', '非数字'], ['1,000', '带逗号'], ['1e3', '科学计数'], ['1000000000.000001', '超过最大金额']]) {
    ok(mod.capBudgetParseYuan(raw).ok === false, `非法金额拒绝：${why}（${JSON.stringify(raw)}）`);
  }
  ok(mod.capBudgetParseYuan('-1').error.includes('0 或正数'), '负数错误人话说明只收 0 或正数');
  ok(mod.capBudgetParseYuan('').error.includes('0 表示不允许付费'), '空值错误人话说明留空不算 0');
  is(mod.capBudgetYuan(0), '¥0.00', '显示 0 → ¥0.00');
  is(mod.capBudgetYuan(1), '¥0.000001', '显示 1 微元 → ¥0.000001');
  is(mod.capBudgetYuan(1500000), '¥1.50', '显示 1.5 元 → ¥1.50');
  is(mod.capBudgetYuan(10250000), '¥10.25', '显示 10.25 元 → ¥10.25');
  is(mod.capBudgetYuanInput(12345678), '12.345678', '输入框回填精确元文本');
  is(mod.capBudgetParseYuan(mod.capBudgetYuanInput(987654321)).value, 987654321, '微元 → 元文本 → 微元往返无损');
}

// ── 2. 夹具：GPU/付费适配器与默认 0 额度 ──────────────────────────────────────
const ADAPTERS = [
  { id: 'local.audiocpp.tts', displayName: '本地说话（VoxCPM2）', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false, unit: 'request' }, health: { state: 'ready', reasons: [] } },
  { id: 'local.comfyui.paint', displayName: '本机画画', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false, unit: 'request' }, health: { state: 'ready', reasons: [] } },
  { id: 'dsh.video.minimax', displayName: 'DSH 视频（H3）', kind: 'model', origin: 'dsh', billable: true, enabled: false, cost: { billable: true, unit: 'second' }, health: { state: 'ready', reasons: [] } },
  { id: 'cloud.minimax.tts', displayName: 'MiniMax 语音', kind: 'model', origin: 'cloud', billable: true, enabled: false, cost: { billable: true, unit: 'char' }, health: { state: 'unconfigured', reasons: [{ code: 'NO_CREDENTIAL', hint: '缺 MINIMAX_API_KEY 凭据引用（只显示未配置）' }] } },
  { id: 'cloud.volcengine.tts', displayName: '火山引擎语音', kind: 'model', origin: 'cloud', billable: true, enabled: false, cost: { billable: true, unit: 'char' }, health: { state: 'unconfigured', reasons: [{ code: 'NO_CREDENTIAL', hint: '火山备选未配置（缺 AppID / AccessKey / 音色 ID）' }] } },
];
const mkBudget = (over = {}) => ({
  ok: true,
  budget: { schemaVersion: 1, currency: 'CNY', limits: { perTaskMicros: 0, dailyMicros: 0, monthlyMicros: 0, ...(over.limits || {}) }, paidAdapters: over.paidAdapters || {}, oneTimeGrants: [] },
  view: { limits: { perTaskMicros: 0, dailyMicros: 0, monthlyMicros: 0, ...(over.limits || {}) }, dayUsedMicros: over.dayUsedMicros ?? 0, dayHeldMicros: 0, dayRemainingMicros: over.dayRemainingMicros ?? 0, monthUsedMicros: over.monthUsedMicros ?? 0, monthHeldMicros: 0, monthRemainingMicros: over.monthRemainingMicros ?? 0, paused: over.paused === true, pausedInfo: over.pausedInfo || null, capsSet: over.capsSet === true, paidEnabledCount: 0, dayKey: '2026-12-20', monthKey: '2026-12' },
});
const LEDGER = { ok: true, total: 3, events: [
  { id: 'ev_1', seq: 1, at: '2026-12-20T01:00:00.000Z', kind: 'settle', capability: 'video', adapterId: 'dsh.video.minimax', model: 'MiniMax-H3', amountMicros: 1234567, quantity: 6, unit: 'second', note: 'SHOULD_NOT_RENDER_NOTE', prompt: 'SHOULD_NOT_RENDER_PROMPT', path: 'C:/secret/path' },
  { id: 'ev_2', seq: 2, at: '2026-12-20T01:01:00.000Z', kind: 'budget', amountMicros: 0, note: 'budget:set' },
  { id: 'ev_3', seq: 3, at: '2026-12-20T01:02:00.000Z', kind: 'hold', capability: 'speak', adapterId: 'cloud.minimax.tts', amountMicros: 300000, quantity: 1000, unit: 'char', unverified: true },
] };
const defaultApi = (state) => async (url, method, body) => {
  if (method === 'GET' && url === '/capabilities/status') return { ok: true, adapters: ADAPTERS.map((a) => ({ ...a, enabled: state.enabled[a.id] === true })) };
  if (method === 'GET' && url === '/capabilities/budget') return mkBudget({ ...state.budget, paidAdapters: Object.fromEntries(Object.entries(state.enabled).map(([id, on]) => [id, { enabled: on }])) });
  if (method === 'GET' && url.startsWith('/capabilities/ledger')) return LEDGER;
  if (method === 'POST' && url === '/capabilities/budget') {
    state.posts.push(body);
    if (body.action === 'set') {
      state.budget = { limits: body.limits };
      for (const [id, v] of Object.entries(body.paidAdapters || {})) state.enabled[id] = v.enabled === true;
      return { ok: true, budget: mkBudget(state.budget).budget, view: mkBudget(state.budget).view };
    }
    if (body.action === 'resume') { state.budget = { ...state.budget, paused: false }; return { ok: true, budget: mkBudget(state.budget).budget, view: mkBudget(state.budget).view }; }
  }
  throw Object.assign(new Error('unexpected api ' + method + ' ' + url), { status: 404 });
};

// ── 3. 渲染默认态：三档 0、付费默认关、只列已注册 billable、有边界说明 ───────────
{
  rt.reset();
  const state = { budget: {}, enabled: { 'dsh.video.minimax': false, 'cloud.minimax.tts': false, 'cloud.volcengine.tts': false }, posts: [] };
  apiCalls.length = 0; apiImpl = defaultApi(state);
  const tree = await rt.render(h(mod.CapabilityBudgetCard, { id: 'skill-budget-paint', defaultCollapsed: false }));
  const card = byType(tree, 'CollapsibleCard')[0];
  ok(card && card.props.title === '能力与额度' && card.props['data-cap-section'] === 'budget', '卡片标题「能力与额度」+ data-cap-section=budget');
  ok(card && card.props.defaultCollapsed === false, '画画/发声可传 defaultCollapsed:false；默认参数为折叠');
  ok(apiCalls.some((c) => c.method === 'GET' && c.url === '/capabilities/status') && apiCalls.some((c) => c.method === 'GET' && c.url === '/capabilities/budget') && apiCalls.some((c) => c.method === 'GET' && c.url === '/capabilities/ledger?limit=8'), '加载只走 GET /capabilities/{status,budget,ledger}');
  const text = norm(textOf(tree));
  for (const label of ['单任务上限', '今日已用 / 每日上限', '本月已用 / 每月上限', '¥0.00', '已启用付费 0 个', '付费适配器（默认关闭）', '能力与额度']) ok(text.includes(label), `默认态包含：${label}`);
  const inputs = byAttr(tree, 'data-budget-input');
  is(inputs.map((n) => [n.props['data-budget-input'], n.props.value]), [['perTask', '0'], ['daily', '0'], ['monthly', '0']], '三个金额输入框回填 0（元）');
  const toggles = byAttr(tree, 'data-budget-toggle');
  is(toggles.map((n) => n.props['data-budget-toggle']), ['dsh.video.minimax', 'cloud.minimax.tts', 'cloud.volcengine.tts'], '只列已注册的 billable 付费适配器（不列本地免费）');
  ok(toggles.every((n) => n.props.checked === false), '付费适配器默认全部未启用');
  ok(text.includes('¥1.234567') && text.includes('结算') && text.includes('画画') && text.includes('DSH 视频（H3）'), '最近账本脱敏摘要：时间/类型/能力/适配器/金额');
  ok(!text.includes('SHOULD_NOT_RENDER_NOTE') && !text.includes('SHOULD_NOT_RENDER_PROMPT') && !text.includes('C:/secret/path'), '账本不渲染 note/prompt/path 等非白名单字段');
  ok(text.includes('只约束 GENZAI 受控能力通道') || text.includes('只管 GENZAI 受控通道'), '边界说明：只管 GENZAI 受控通道');
  ok(text.includes('不等同于 DSH 自带') && text.includes('桌宠电脑操作'), '边界说明：不等同 DSH 消费上限 + CUA 残留风险');
  ok(text.includes('密钥不在这里填写或显示') && !text.includes('sk-') && !text.includes('MINIMAX_API_KEY='), '不显示/不填写密钥，只回已配置/未配置');
}

// ── 4. 修改并保存：金额精确微元 + 付费显式启用（POST budget action set）──────────
{
  rt.reset();
  const state = { budget: {}, enabled: { 'dsh.video.minimax': false, 'cloud.minimax.tts': false, 'cloud.volcengine.tts': false }, posts: [] };
  apiCalls.length = 0; apiImpl = defaultApi(state);
  const renderCard = () => rt.render(h(mod.CapabilityBudgetCard, { id: 'skill-budget-voice', defaultCollapsed: false }));
  let tree = await renderCard();
  byAttr(tree, 'data-budget-input', 'perTask')[0].props.onChange({ target: { value: '0.5' } });
  byAttr(tree, 'data-budget-input', 'daily')[0].props.onChange({ target: { value: '10.25' } });
  byAttr(tree, 'data-budget-input', 'monthly')[0].props.onChange({ target: { value: '100' } });
  byAttr(tree, 'data-budget-toggle', 'cloud.minimax.tts')[0].props.onChange({ target: { checked: true } });
  // 保存前刷新一次：点「刷新额度和用量」应只重读，不覆盖已编辑草稿（load 会重置草稿——记录当前行为并明确：刷新会重读服务端）
  tree = await renderCard();
  const saveBtn = byAttr(tree, 'data-budget-save')[0];
  ok(Boolean(saveBtn) && saveBtn.props.disabled === false, '保存按钮可用');
  const beforeGets = apiCalls.filter((c) => c.method === 'GET').length;
  await saveBtn.props.onClick();
  tree = await renderCard();
  const post = state.posts[0];
  ok(post && post.action === 'set', '保存 POST body.action=set');
  is(post && post.limits, { perTaskMicros: 500000, dailyMicros: 10250000, monthlyMicros: 100000000 }, '元 → 微元精确提交（0.5→500000 / 10.25→10250000 / 100→100000000）');
  is(post && post.paidAdapters, { 'dsh.video.minimax': { enabled: false }, 'cloud.minimax.tts': { enabled: true }, 'cloud.volcengine.tts': { enabled: false } }, '只提交已注册付费适配器的显式启用状态');
  ok(state.enabled['cloud.minimax.tts'] === true && state.enabled['dsh.video.minimax'] === false, '保存后 mock 服务端状态：只启用了 cloud.minimax.tts');
  ok(apiCalls.filter((c) => c.method === 'GET').length >= beforeGets + 3, '保存后刷新：重新 GET status/budget/ledger');
  const afterText = norm(textOf(tree));
  ok(afterText.includes('已保存') && afterText.includes('¥10.25') && afterText.includes('已启用付费 1 个'), '保存后显示成功提示 + 新额度/启用数量（¥10.25 / 1 个）');
  is(byAttr(tree, 'data-budget-input', 'daily')[0].props.value, '10.25', '保存后输入框回填为服务端新值');
  ok(byAttr(tree, 'data-budget-toggle', 'cloud.minimax.tts')[0].props.checked === true, '保存后付费开关勾选保留');
  ok(!apiCalls.some((c) => c.url.includes('/token-budget') || c.url.includes('/voice/rules')), '不碰旧的 token-budget/旧语音规则接口');
}

// ── 5. 非法输入：不 POST、人话错误、草稿保留 ──────────────────────────────────
{
  rt.reset();
  const state = { budget: {}, enabled: {}, posts: [] };
  apiCalls.length = 0; apiImpl = defaultApi(state);
  const renderCard = () => rt.render(h(mod.CapabilityBudgetCard, { id: 'tokens-budget-check', defaultCollapsed: true }));
  let tree = await renderCard();
  ok(byType(tree, 'CollapsibleCard')[0].props.defaultCollapsed === true, '未显式传 defaultCollapsed:false 时默认折叠');
  byAttr(tree, 'data-budget-input', 'perTask')[0].props.onChange({ target: { value: '-5' } });
  tree = await renderCard();
  const postsBefore = state.posts.length;
  await byAttr(tree, 'data-budget-save')[0].props.onClick();
  tree = await renderCard();
  ok(state.posts.length === postsBefore, '非法金额不 POST /capabilities/budget');
  const notice = norm(textOf(byAttr(tree, 'data-budget-notice', 'bad')[0] || ''));
  ok(notice.includes('没有保存') && notice.includes('0 或正数'), '非法金额显示人话错误（没有保存…0 或正数），不静默');
  is(byAttr(tree, 'data-budget-input', 'perTask')[0].props.value, '-5', '非法输入后草稿保留，方便改正');
}

// ── 6. 暂停/解除暂停 + 调额提示 ───────────────────────────────────────────────
{
  rt.reset();
  const state = { budget: { limits: { perTaskMicros: 1000000, dailyMicros: 2000000, monthlyMicros: 5000000 }, paused: true, pausedInfo: { at: '2026-12-20T01:00:00.000Z', scopes: ['perTask'] } }, enabled: { 'dsh.video.minimax': true }, posts: [] };
  apiCalls.length = 0; const base = defaultApi(state);
  apiImpl = async (url, method, body) => { const r = await base(url, method, body); if (method === 'GET' && url === '/capabilities/budget') r.view.paused = state.budget.paused === true; return r; };
  const renderCard = () => rt.render(h(mod.CapabilityBudgetCard, { id: 'skill-budget-pet', defaultCollapsed: true }));
  let tree = await renderCard();
  const text = norm(textOf(tree));
  ok(text.includes('付费已暂停') && text.includes('调额保存会自动解除'), '暂停态显示原因 + 调额保存自动解除说明');
  ok(text.includes('¥1.00') && text.includes('¥2.00') && text.includes('¥5.00'), '暂停态显示三档当前值（元）');
  await byAttr(tree, 'data-budget-resume')[0].props.onClick();
  ok(state.posts.some((p) => p.action === 'resume'), '解除暂停 POST {action:"resume"}');
  ok(state.budget.paused === false, 'mock：解除后 paused=false');
}

// ── 7. 读取失败：显示错误块 + 重试，不伪造额度 ────────────────────────────────
{
  rt.reset();
  let fail = true; apiImpl = async () => { if (fail) throw Object.assign(new Error('读不到能力与额度'), { hint: '确认 DSH 已加载新版本' }); return { ok: true }; };
  const tree = await rt.render(h(mod.CapabilityBudgetCard, { id: 'skill-budget-text', defaultCollapsed: true }));
  const errs = byType(tree, 'ErrorBar');
  ok(errs.length === 1 && norm(textOf(errs[0])).includes('读不到能力与额度') && norm(textOf(errs[0])).includes('重试'), '读取失败显示 ErrorBar + 重试，不显示假的 0 额度网格');
  ok(byType(tree, 'StatusCard').length === 0, '读取失败不渲染三档状态卡');
}

// ── 8. 位置：七个技能页都不再挂；唯一挂载在「用量与额度」页正文最末 ────────────────
{
  const card = fs.readFileSync(path.join(UI, '16z-budget-card.js'), 'utf8');
  const app = fs.readFileSync(path.join(UI, '17-app.js'), 'utf8');
  const token = fs.readFileSync(path.join(UI, '14-token.js'), 'utf8');
  const skillPages = ['16z-capability-text.js', '16z-capability-video.js', '16z-capability-music.js', '16g-paint.js', '11-persona-memory.js', '16p-pet.js', '16d-work.js'];
  const skillHits = skillPages.filter((name) => /CapabilityBudget|data-cap-section["']?\s*:\s*["']budget/.test(fs.readFileSync(path.join(UI, name), 'utf8')));
  is(skillHits, [], '七个技能页源码（文字/观影/听音/画画/发声/桌宠/工作）不含任何 CapabilityBudget* 挂载');
  ok(!/CapabilityBudgetSlot|CAPABILITY_BUDGET_SKILL_TABS/.test(card), '共享卡源码不再定义/保留技能页槽位（CapabilityBudgetSlot、CAPABILITY_BUDGET_SKILL_TABS 已删）');
  ok(!/CapabilityBudgetSlot/.test(app), 'Shell 不再引用 CapabilityBudgetSlot（技能页外层不挂卡）');
  ok(app.includes('h("div", { className: "qbw-page", key: tab }, h(PageErrorBoundary, { key: tab },\n              renderTab())))'), 'Shell 页槽只渲染 renderTab() 本身（不再包额度卡）');
  ok((token.match(/h\(CapabilityBudgetCard,/g) || []).length === 1, 'CapabilityBudgetCard 在整个前端源码里只被挂载一次（14-token.js）');
  ok((card.match(/h\(CapabilityBudgetCard,/g) || []).length === 0, '共享卡文件自身不挂载 CapabilityBudgetCard');
  // 结构断言：TokenTab 的 qbw-token-page 里，HistoryCard 之后紧跟 CapabilityBudgetCard，随后容器立即收口。
  const body = token.slice(token.indexOf('return h("div", { className: "qbw-token-page qbw-p48-token-page" }'));
  const historyAt = body.indexOf('h(HistoryCard, { history, days: historyDays, onDays: onHistoryDays, loading: historyLoading })');
  const budgetAt = body.indexOf('h(CapabilityBudgetCard, { id: "tokens-budget", toast })');
  ok(historyAt > 0 && budgetAt > historyAt, '用量与额度页：CapabilityBudgetCard 位于 HistoryCard（原正文最后一块）之后');
  ok(/h\(CapabilityBudgetCard, \{ id: "tokens-budget", toast \}\)\);\s*$/.test(body.slice(0, body.indexOf('\n    }'))), '用量与额度页：CapabilityBudgetCard 是 qbw-token-page 的最后一个子节点（其后没有别的块）');
  ok(!/h\(CapabilityBudgetCard[^)]*defaultCollapsed/.test(token), '用量与额度页沿用组件默认折叠（不另传 defaultCollapsed）');
  // 组件默认参数仍是折叠；用量页挂载 id=tokens-budget。
  rt.reset();
  const state = { budget: {}, enabled: { 'dsh.video.minimax': false, 'cloud.minimax.tts': false, 'cloud.volcengine.tts': false }, posts: [] };
  apiImpl = defaultApi(state);
  const tree = await rt.render(h(mod.CapabilityBudgetCard, { id: 'tokens-budget' }));
  const node = byType(tree, 'CollapsibleCard')[0];
  ok(node && node.props.id === 'tokens-budget' && node.props.defaultCollapsed === true && node.props['data-cap-section'] === 'budget', '唯一挂载形态：id=tokens-budget、默认折叠、data-cap-section=budget、内容仍在');
}

// ── 9. 静态接线：仅主人控制面接口；不写死密钥；不残留旧扩展 ─────────────────────
{
  const card = fs.readFileSync(path.join(UI, '16z-budget-card.js'), 'utf8');
  const app = fs.readFileSync(path.join(UI, '17-app.js'), 'utf8');
  ok(card.includes('api("/capabilities/status")') && card.includes('api("/capabilities/budget")') && card.includes('api("/capabilities/ledger?limit=8")'), '卡片只读接口：/capabilities/{status,budget,ledger}');
  ok(card.includes('method: "POST", body: { action: "resume" }') && card.includes('method: "POST", body') && card.includes('action: "set"'), '写接口只走主人 POST /capabilities/budget（set/resume）');
  ok(!/api\("\/token-budget"/.test(card) && !/sk-[A-Za-z0-9]{10,}/.test(card) && !card.includes('Authorization') && !card.includes('扩展'), '卡片不碰旧接口/不写死密钥/不出现旧扩展');
  const tokenSrc = fs.readFileSync(path.join(UI, '14-token.js'), 'utf8');
  ok(!app.includes('CapabilityBudgetSlot') && !app.includes('CAPABILITY_BUDGET_SKILL_TABS'), 'Shell 不再用技能页槽位挂额度卡');
  ok(app.includes('h(PageErrorBoundary, { key: tab },\n              renderTab())'), 'Shell 页槽只渲染页面本身');
  ok(tokenSrc.includes('h(CapabilityBudgetCard, { id: "tokens-budget", toast })'), '额度卡唯一挂载点 = 14-token.js（用量与额度页）');
  ok(!/tab === "extensions"|ExtensionsTab|extensions: \{ title: "扩展"/.test(app), 'Shell 不再有旧扩展页/隐藏占位/renderTab 分支');
  ok(app.includes('if (next === "extensions") next = "overview";'), '旧 extensions 深链落到默认「开关」页');
  ok(app.includes('["voice", "发声", "◔"]') && app.includes('title: "发声"') && !app.includes('["voice", "语音"'), 'Shell 显示名为「发声」，内部 id 仍 voice');
}

// ── 10. 发声只读路由（后端）：GET /voice/capabilities 主人限定；POST 405；缺省 503 ─
{
  const { createVoicePetHandlers } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/voice-pet.js');
  const voiceCenter = { status: async (opts) => ({ ok: true, local: { speak: { state: 'ready' } }, force: opts.force === true, note: '只读状态' }) };
  const json = (res, status, data) => { res.statusCode = status; res.body = data; };
  const handlers = createVoicePetHandlers({ API_PREFIX: '/dsh-genzai-sim-agi/api', json, readBody: async () => '', callBridge: async () => ({ status: 502, data: null }), consoleBase: () => 'http://127.0.0.1:3100', consoleToken: () => 'x', voiceCenter });
  const call = async (method, path, headers = {}, depsOverride) => {
    const res = { statusCode: 0, body: null };
    if (depsOverride) { const hs = createVoicePetHandlers({ API_PREFIX: '/dsh-genzai-sim-agi/api', json, readBody: async () => '', callBridge: async () => ({ status: 502, data: null }), consoleBase: () => 'http://127.0.0.1:3100', consoleToken: () => 'x', ...depsOverride }); await hs.voice({ method, url: new URL('http://127.0.0.1' + path), headers }, res, new URL('http://127.0.0.1' + path)); return res; }
    await handlers.voice({ method, url: new URL('http://127.0.0.1' + path), headers }, res, new URL('http://127.0.0.1' + path)); return res;
  };
  const okRes = await call('GET', '/dsh-genzai-sim-agi/api/voice/capabilities?force=1', { host: '127.0.0.1' });
  ok(okRes.statusCode === 200 && okRes.body.ok === true && okRes.body.force === true, 'GET /voice/capabilities 返回 voiceCenter.status（force 透传）');
  const forceOk = await call('GET', '/dsh-genzai-sim-agi/api/voice/capabilities?force=1', { host: '127.0.0.1' });
  const roleRes = await call('GET', '/dsh-genzai-sim-agi/api/voice/capabilities', { host: '127.0.0.1', 'x-qq-token': 'role-token' });
  ok(roleRes.statusCode === 403 && roleRes.body.code === 'CONSOLE_ONLY', '角色/QQ 令牌访问发声状态 → 403 CONSOLE_ONLY（只允许主人控制台）');
  const wechatRes = await call('GET', '/dsh-genzai-sim-agi/api/voice/capabilities', { host: '127.0.0.1', 'x-wechat-token': 'role-token' });
  ok(wechatRes.statusCode === 403, '微信令牌访问 → 403');
  const postRes = await call('POST', '/dsh-genzai-sim-agi/api/voice/capabilities', { host: '127.0.0.1' });
  ok(postRes.statusCode === 405 && postRes.body.code === 'METHOD_NOT_ALLOWED', 'POST /voice/capabilities → 405（只读）');
  const missing = await call('GET', '/dsh-genzai-sim-agi/api/voice/capabilities', { host: '127.0.0.1' }, { voiceCenter: null });
  ok(missing.statusCode === 503 && missing.body.code === 'VOICE_CENTER_UNAVAILABLE', '未装配 voiceCenter → 503 可读错误，不假装有数据');
  const throwing = await call('GET', '/dsh-genzai-sim-agi/api/voice/capabilities', { host: '127.0.0.1' }, { voiceCenter: { status: async () => { throw new Error('raw secret stack'); } } });
  ok(throwing.statusCode === 500 && throwing.body.code === 'VOICE_CENTER_FAILED' && !JSON.stringify(throwing.body).includes('raw secret'), 'voiceCenter 抛错 → 500 脱敏错误，不外抛原始异常');
  const voiceUi = fs.readFileSync(path.join(UI, '11-persona-memory.js'), 'utf8');
// P76-FIX S3：发声页只留新架构——旧兼容折叠区/LegacyVoicePanel 已从源码与渲染删除，火山备选走新主人配置接口。
ok(voiceUi.includes('api("/voice/capabilities" + (force ? "?force=1" : ""))') && voiceUi.includes('function VoiceVolcConfigForm(') && voiceUi.includes('/voice/providers/cloud.volcengine.tts/config'), '发声页接只读 /voice/capabilities，火山备选走新架构配置接口');
ok(!voiceUi.includes('LegacyVoicePanel') && !voiceUi.includes('voice-legacy-compat') && !voiceUi.includes('data-voice-legacy') && !voiceUi.includes('/voice/cloud/') && !voiceUi.includes('/voice/packs'), '发声页源码不再含旧兼容面板/旧语音包/旧云端表单接口');
}

if (failures.length) { console.error(`\n❌ test-capability-budget-ui 失败 ${failures.length} 项（通过 ${passed} 项）`); process.exit(1); }
console.log(`✅ test-capability-budget-ui 通过：${passed} 项断言（纯换算 + 组件交互 + API mock + 主人路由；零真实数据写入）`);
