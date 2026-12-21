// @domain ui
// P76-FIX-S1 文字专用页（16z-capability-text.js）离线渲染/交互：只显 live/有真实模型的提供方、Ollama 本地免费可选、Qwen4 受控启动器（启动/停止/重启、自动启动/常驻开关、阈值、诊断折叠）。
// 不启动浏览器/Electron：用最小 hook 运行时求值 src-ui 非 ESM 文件；api 全部假响应，无网络/真实启动。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
let checks = 0;
function ok(cond, msg) { checks += 1; assert.ok(cond, msg); }
function eq(a, b, msg) { checks += 1; assert.deepEqual(a, b, msg); }
function is(a, b, msg) { checks += 1; assert.equal(a, b, msg); }

const CAP = read('plugins/dsh-genzai-sim-agi/src-ui/16z-capabilities.js');
const WIRE = read('plugins/dsh-genzai-sim-agi/src-ui/16z-capability-text.js');

function h(type, props, ...children) {
  const flat = [];
  const push = (c) => { if (Array.isArray(c)) c.forEach(push); else if (c !== null && c !== undefined && c !== false && c !== true) flat.push(c); };
  children.forEach(push);
  return { type, props: props || {}, children: flat };
}
function createRuntime() {
  const stores = new Map(); let ctx = null; let dirty = false; let effects = [];
  const api = {
    useState(init) { const i = ctx.i++; const st = ctx.store; if (!(i in st)) st[i] = typeof init === 'function' ? init() : init; return [st[i], (next) => { const v = typeof next === 'function' ? next(st[i]) : next; if (!Object.is(v, st[i])) { st[i] = v; dirty = true; } }]; },
    useRef(init) { const i = ctx.i++; if (!(i in ctx.store)) ctx.store[i] = { current: init }; return ctx.store[i]; },
    useCallback(fn, deps) { const i = ctx.i++; const list = Array.isArray(deps) ? deps : null; const prev = ctx.store[i]; const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, k) => Object.is(v, prev.deps[k])); if (prev && (same || (!list && !prev.deps))) return prev.fn; ctx.store[i] = { fn, deps: list ? [...list] : null }; return fn; },
    useMemo(fn, deps) { const i = ctx.i++; const list = Array.isArray(deps) ? deps : null; const prev = ctx.store[i]; const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, k) => Object.is(v, prev.deps[k])); if (prev && (same || (!list && !prev.deps))) return prev.value; ctx.store[i] = { value: fn(), deps: list ? [...list] : null }; return ctx.store[i].value; },
    useEffect(fn, deps) { const i = ctx.i++; const list = Array.isArray(deps) ? deps : null; const prev = ctx.store[i]; const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, k) => Object.is(v, prev.deps[k])); if (prev && (same || (!list && !prev.deps))) return; ctx.store[i] = { deps: list ? [...list] : null }; ctx.effects.push(fn); },
  };
  function renderNode(node, key) {
    if (node === null || node === undefined || node === false || node === true) return node;
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${key}.${index}`));
    if (typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const hooks = stores.get(key) || []; stores.set(key, hooks);
      const prev = ctx; ctx = { i: 0, store: hooks, effects: [] }; let out;
      try { out = node.type({ ...node.props, children: node.children }); }
      finally { const pending = ctx.effects; ctx = prev; effects.push(...pending); }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((child, index) => renderNode(child, `${key}.${index}`)) };
  }
  async function render(Component, props, key = 'root') {
    let tree = null;
    for (let pass = 0; pass < 40; pass += 1) {
      dirty = false; effects = [];
      tree = renderNode({ type: Component, props: props || {}, children: [] }, key);
      for (const effect of effects) { const result = effect(); if (result && typeof result.then === 'function') await result; }
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!dirty) { await new Promise((resolve) => setTimeout(resolve, 0)); if (!dirty) break; }
    }
    return tree;
  }
  return { api, render };
}
function walk(node, visit) {
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const child of node.children || []) walk(child, visit);
}
function all(tree, type) { const out = []; walk(tree, (n) => { if (n.type === type) out.push(n); }); return out; }
function byAttr(tree, attr, value) { const out = []; walk(tree, (n) => { if (n.props && Object.prototype.hasOwnProperty.call(n.props, attr) && (value === undefined || n.props[attr] === value)) out.push(n); }); return out; }
function textOf(node) {
  if (node === null || node === undefined) return '';
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (typeof node !== 'object') return String(node);
  const props = node.props || {};
  const labels = ['title', 'summary', 'message', 'hint', 'value', 'sub', 'label'].map((key) => props[key]).filter((v) => typeof v === 'string' || typeof v === 'number');
  return [...labels, ...(node.children || []).map(textOf)].join(' ');
}
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();

function baseFixture() {
  const q4 = { provider: 'qwen4-kvmem', id: 'kvmem-polystrata-qwen4', name: 'Qwen4-35B-A3B（本地）', key: 'qwen4-kvmem::kvmem-polystrata-qwen4', kind: 'local', state: 'unavailable', stateLabel: '未连接', reason: { code: 'QWEN4_NOT_CONNECTED', hint: 'Qwen4 已配置但本地服务未连接（127.0.0.1:18200）；真正调用 Qwen4 时项目受控启动器会按需启动，也可在文字页手动启动或切回其它可用模型' }, hint: 'Qwen4 已配置但本地服务未连接（127.0.0.1:18200）；真正调用 Qwen4 时项目受控启动器会按需启动，也可在文字页手动启动或切回其它可用模型', callable: false, billable: false, enabled: true, adapterId: 'local.dsh.qwen4', selectable: true, contextWindow: 65536, inputModalities: ['text', 'image'], reasoningEfforts: [{ id: 'low' }, { id: 'high' }] };
  const official = { provider: 'deepseek-official', id: 'deepseek-flash', name: 'DeepSeek Flash', key: 'deepseek-official::deepseek-flash', kind: 'cloud', state: 'unconfigured', stateLabel: '价格未核实 · 未接入受控调用', reason: { code: 'PRICE_UNKNOWN', hint: '云端文字价格尚未核实并接入受控账本；页面仅展示为 DSH 备选，不会自动调用，也不会自动转付费' }, hint: '云端文字价格尚未核实并接入受控账本；页面仅展示为 DSH 备选，不会自动调用，也不会自动转付费', callable: false, billable: true, enabled: false, adapterId: null, selectable: true, inputModalities: ['text', 'image'], reasoningEfforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] };
  const ollama1 = { provider: 'ollama', id: 'deepseek-r1:8b', name: 'deepseek-r1:8b', key: 'ollama::deepseek-r1:8b', kind: 'local', state: 'ready', stateLabel: '就绪', hint: '', callable: true, billable: false, enabled: true, adapterId: 'local.dsh.ollama', selectable: true, inputModalities: ['text'], contextWindow: 8192 };
  const ollama2 = { provider: 'ollama', id: 'qwen2.5:7b-instruct', name: 'qwen2.5:7b-instruct', key: 'ollama::qwen2.5:7b-instruct', kind: 'local', state: 'ready', stateLabel: '就绪', hint: '', callable: true, billable: false, enabled: true, adapterId: 'local.dsh.ollama', selectable: true, inputModalities: ['text'], contextWindow: 8192 };
  const minimax = { provider: 'minimax-cn', id: 'MiniMax-M2.7', name: 'MiniMax M2.7', key: 'minimax-cn::MiniMax-M2.7', kind: 'cloud', state: 'unconfigured', stateLabel: '价格未核实 · 未接入受控调用', reason: { code: 'PRICE_UNKNOWN', hint: '云端文字价格尚未核实并接入受控账本' }, hint: '云端文字价格尚未核实并接入受控账本', callable: false, billable: true, enabled: false, adapterId: null, selectable: true, inputModalities: ['text'] };
  return {
    ok: true, source: 'dsh', checkedAt: '2026-12-20T10:00:00.000Z',
    catalog: {
      ok: true,
      providers: [
        { id: 'deepseek-official', name: 'DeepSeek', kind: 'cloud', live: true, state: 'live', stateLabel: 'DSH 已加载', models: [official], free: false },
        { id: 'ollama', name: '本地 Ollama', kind: 'local', live: true, state: 'live', stateLabel: '本机 · 本地免费', models: [ollama1, ollama2], free: true },
        { id: 'qwen4-kvmem', name: 'Qwen4 本地', kind: 'local', live: true, state: 'live', stateLabel: '本机 · 本地免费', models: [q4], free: true },
        { id: 'minimax-cn', name: 'MiniMax', kind: 'cloud', live: true, state: 'live', stateLabel: 'DSH 已加载', models: [minimax], free: false },
      ],
      models: [q4, official, ollama1, ollama2, minimax], default: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' }, checkedAt: '2026-12-20T10:00:00.000Z',
      qwen4: { configured: true, provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4', state: 'unavailable', label: '未连接', hint: 'Qwen4 已配置但本地服务未连接（127.0.0.1:18200）；真正调用 Qwen4 时项目受控启动器会按需启动，也可在文字页手动启动或切回其它可用模型', callable: false, adapterId: 'local.dsh.qwen4' },
      hidden: { dormantProviders: 2, legacyAliases: 3, duplicateProviders: 1, emptyProviders: 0 },
    },
    assignments: { main: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' }, background: { title: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' } } },
    roles: [
      { id: 'main', label: '主循环', stored: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' }, value: 'qwen4-kvmem::kvmem-polystrata-qwen4', effective: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' }, effectiveState: 'unavailable', effectiveLabel: '未连接', effectiveModel: { hint: '请手动启动' } },
      { id: 'work', label: '工作', stored: null, value: 'default', effective: { provider: 'deepseek-official', model: 'deepseek-flash' }, effectiveState: 'unconfigured', effectiveLabel: '价格未核实 · 未接入受控调用' },
      { id: 'qq', label: 'QQ', stored: null, value: 'default', effective: { provider: 'deepseek-official', model: 'deepseek-flash' }, effectiveState: 'unconfigured', effectiveLabel: '价格未核实 · 未接入受控调用' },
    ],
    background: [{ id: 'title', label: '记忆标题 / 起标题', stored: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' }, value: 'qwen4-kvmem::kvmem-polystrata-qwen4', effective: { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4' }, effectiveState: 'unavailable', effectiveLabel: '未连接', effectiveModel: { hint: '请手动启动' } }],
    options: [
      { key: 'qwen4-kvmem::kvmem-polystrata-qwen4', label: 'Qwen4-35B-A3B（本地）（qwen4-kvmem · 未连接）', provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4', state: 'unavailable', local: true, free: true },
      { key: 'deepseek-official::deepseek-flash', label: 'DeepSeek Flash（deepseek-official · 价格未核实 · 未接入受控调用）', provider: 'deepseek-official', model: 'deepseek-flash', state: 'unconfigured' },
      { key: 'ollama::deepseek-r1:8b', label: 'deepseek-r1:8b（ollama · 就绪）', provider: 'ollama', model: 'deepseek-r1:8b', state: 'ready', local: true, free: true },
      { key: 'ollama::qwen2.5:7b-instruct', label: 'qwen2.5:7b-instruct（ollama · 就绪）', provider: 'ollama', model: 'qwen2.5:7b-instruct', state: 'ready', local: true, free: true },
      { key: 'minimax-cn::MiniMax-M2.7', label: 'MiniMax M2.7（minimax-cn · 价格未核实 · 未接入受控调用）', provider: 'minimax-cn', model: 'MiniMax-M2.7', state: 'unconfigured' },
    ],
    launcher: {
      config: { schemaVersion: 2, autoStart: true, keepAlive: false, timeoutMs: 90000, cooldownMs: 120000, minFreeVramMiB: 512, minFreeRamMiB: 2048, customized: { backendScript: false, modelPath: false, mmprojPath: false } },
      valid: true, issues: [],
      runtime: { phase: 'idle', owned: false, cooldown: false, thresholds: { minFreeVramMiB: 512, minFreeRamMiB: 2048, timeoutMs: 90000, cooldownMs: 120000 }, resourceSnapshot: null, last: { at: '', ok: null, code: '', error: '', hint: '', started: false }, lastLog: [] },
    },
    legacy: { readonly: true, migrated: true, config: { defaultModel: 'qwen2.5:7b-instruct' }, usage: { total: { calls: 2 } } },
  };
}

function makeUi(apiImpl) {
  const rt = createRuntime();
  const code = `${CAP}\n${WIRE}\n;return { TextCapabilityTab, TextTab, __registered: CAPABILITY_ACTION_OVERRIDES, runCapabilityAction };`;
  const win = { confirm: () => true, location: { href: 'http://127.0.0.1:3158/' } };
  const ui = new Function('h', 'useState', 'useRef', 'useCallback', 'useMemo', 'useEffect', 'StatusCard', 'CollapsibleCard', 'ErrorBar', 'Btn', 'api', 'window', 'document', 'setInterval', 'clearInterval', code)(
    h, rt.api.useState, rt.api.useRef, rt.api.useCallback, rt.api.useMemo, rt.api.useEffect,
    'StatusCard', 'CollapsibleCard', 'ErrorBar', 'Btn', apiImpl, win, { hidden: true }, () => 1, () => {},
  );
  return { rt, ui, registered: ui.__registered };
}

try {
  const fixture = baseFixture();
  const calls = [];
  let getCount = 0; let getError = null;
  async function fakeApi(pathname, options = {}) {
    if (options.method === 'POST') {
      const body = options.body || {}; calls.push({ pathname, method: 'POST', body });
      if (body.action === 'refresh') {
        const next = JSON.parse(JSON.stringify(fixture)); next.checkedAt = '2026-12-20T10:01:00.000Z';
        for (const m of next.catalog.models) if (m.key === 'qwen4-kvmem::kvmem-polystrata-qwen4') { m.state = 'ready'; m.stateLabel = '就绪'; m.callable = true; m.hint = ''; m.reason = null; }
        for (const p of next.catalog.providers) for (const m of p.models) if (m.key === 'qwen4-kvmem::kvmem-polystrata-qwen4') { m.state = 'ready'; m.stateLabel = '就绪'; m.callable = true; }
        next.catalog.qwen4 = { ...next.catalog.qwen4, state: 'ready', label: '就绪', hint: '', callable: true };
        Object.assign(fixture.catalog, next.catalog);
        return next;
      }
      if (body.action === 'test') return { ok: true, provider: body.provider, model: body.model, adapter: body.provider === 'ollama' ? 'local.dsh.ollama' : 'local.dsh.qwen4', ms: 12, text: '本地正常', costMicros: 0 };
      if (body.action === 'assignments') return { ok: true, preferences: { textAssignments: body.textAssignments } };
      if (body.action === 'launcher') {
        fixture.launcher.config = { ...fixture.launcher.config, autoStart: body.autoStart === true, keepAlive: body.keepAlive === true, minFreeVramMiB: body.minFreeVramMiB, minFreeRamMiB: body.minFreeRamMiB };
        fixture.checkedAt = '2026-12-20T10:02:00.000Z';
        return { ok: true, config: fixture.launcher.config };
      }
      if (body.action === 'launcher-run') { fixture.launcher.runtime = { ...fixture.launcher.runtime, phase: 'ready', owned: true, last: { at: '2026-12-20T10:03:00.000Z', ok: true, code: '', error: '', hint: '', started: true } }; return { ok: true, started: true, ms: 5 }; }
      if (body.action === 'launcher-stop') { fixture.launcher.runtime = { ...fixture.launcher.runtime, phase: 'idle', owned: false, last: { at: '', ok: null, code: '', error: '', hint: '', started: false } }; return { ok: true, stopped: true, alreadyStopped: false }; }
      if (body.action === 'launcher-restart') { fixture.launcher.runtime = { ...fixture.launcher.runtime, phase: 'ready', owned: true, last: { at: '2026-12-20T10:05:00.000Z', ok: true, code: '', error: '', hint: '', started: true } }; return { ok: true, started: true }; }
      return { ok: false, code: 'LOCAL_TEXT_ACTION', error: '未知动作' };
    }
    getCount += 1;
    if (getError) throw getError;
    return JSON.parse(JSON.stringify(fixture));
  }
  const toasts = [];
  const { rt, ui, registered } = makeUi(fakeApi);
  const props = { toast: (m) => toasts.push(m) };
  const draw = async () => { await rt.render(ui.TextCapabilityTab, props, 'text-page'); return rt.render(ui.TextCapabilityTab, props, 'text-page'); };
  let tree = await draw();
  is(getCount, 1, '首屏只 GET /local-text 一次');
  ok(Boolean(byAttr(tree, 'data-text-page')[0]), '渲染文字专用页容器');
  let text = norm(textOf(tree));
  ok(text.includes('DSH 统一文字配置'), '页面标题说明 DSH 统一配置');
  eq(byAttr(tree, 'data-text-provider').length, 4, '列出 4 个 live 且有真实模型的提供方（deepseek-official/Ollama/Qwen4/MiniMax）');
  eq(byAttr(tree, 'data-text-model').length, 5, '列出 5 个真实模型（仅 live 提供方的）');
  ok(!text.includes('未激活') && !text.includes('没有公布'), '不再显示未激活提供方/没有公布文字模型之类误导文案');
  ok(!text.includes('genzai-') && !text.includes('deepseek-account'), '提供方列表/页面不出现 genzai-* 内部别名或重复的 deepseek-account 入口');
  ok(text.includes('DeepSeek Flash') && text.includes('deepseek-flash') && text.includes('DSH 默认模型'), '显示 DSH 默认模型');
  ok(text.includes('价格未核实 · 未接入受控调用'), '云端未核价模型如实标注');
  ok(text.includes('本地 Qwen4') && text.includes('未连接'), 'Qwen4 未连接状态显示');
  ok(text.includes('本地小模型（Ollama）') && text.includes('2/2 就绪'), 'Ollama 本地模型就绪概况显示');
  ok(text.includes('deepseek-r1:8b') && text.includes('qwen2.5:7b-instruct'), 'Ollama 两个模型列在页面');
  ok(!text.includes('旧 Ollama 配置与今日用量') && byAttr(tree, 'data-text-legacy-config').length === 0, '旧 Ollama 配置不再呈现');
  ok(!text.includes('start-qwen4-kvmem') && !text.includes('E:\\') && !text.includes('taskkill'), '页面不暴露本机绝对路径/命令');
  const q4Key = 'qwen4-kvmem::kvmem-polystrata-qwen4';
  is(byAttr(tree, 'data-text-test', q4Key)[0].props.disabled, true, 'Qwen4 未连接时测试按钮禁用');
  ok(/按需启动/.test(String(byAttr(tree, 'data-text-test', q4Key)[0].props.title)), 'Qwen4 按钮 title 说明受控按需启动');
  is(byAttr(tree, 'data-text-test', 'ollama::deepseek-r1:8b')[0].props.disabled, false, 'Ollama 就绪时测试按钮可用（本地免费）');
  is(byAttr(tree, 'data-text-test', 'deepseek-official::deepseek-flash')[0].props.disabled, true, '未核价云端 deepseek-official 测试按钮禁用（不发起付费）');
  is(byAttr(tree, 'data-text-refresh')[0].props.disabled, false, '重新检测按钮可用');

  // ── 2. 重新检测 → Qwen4 就绪 → 显式测试成功；Ollama 测试走本地适配器 ──────────
  calls.length = 0; toasts.length = 0;
  await byAttr(tree, 'data-text-refresh')[0].props.onClick();
  tree = await draw();
  eq(calls[0], { pathname: '/local-text', method: 'POST', body: { action: 'refresh' } }, '重新检测发 action=refresh');
  ok(toasts.some((t) => t.includes('已重新检测')), '重新检测成功 toast');
  ok(norm(textOf(tree)).includes('就绪'), '重新检测后 Qwen4 显示就绪');
  const q4Test = byAttr(tree, 'data-text-test', q4Key)[0];
  is(q4Test.props.disabled, false, 'Qwen4 就绪后测试按钮可用');
  calls.length = 0;
  await q4Test.props.onClick();
  tree = await draw();
  let testCall = calls.find((c) => c.body.action === 'test');
  eq({ provider: testCall.body.provider, model: testCall.body.model, paid: testCall.body.confirmPaid }, { provider: 'qwen4-kvmem', model: 'kvmem-polystrata-qwen4', paid: undefined }, 'Qwen4 测试请求为本地免费（无 confirmPaid）');
  ok(toasts.some((t) => t.includes('返回正常') && t.includes('12ms')), '测试成功 toast 带耗时');
  ok(Boolean(byAttr(tree, 'data-text-test-result', 'ok')[0]), '显示最近测试结果');
  calls.length = 0;
  await byAttr(tree, 'data-text-test', 'ollama::deepseek-r1:8b')[0].props.onClick();
  tree = await draw();
  testCall = calls.find((c) => c.body.action === 'test');
  eq({ provider: testCall.body.provider, model: testCall.body.model }, { provider: 'ollama', model: 'deepseek-r1:8b' }, 'Ollama 测试发 action=test 带 ollama provider/model');

  // ── 3. 文字分配：下拉含 Ollama / deepseek-official；切到 Ollama 生效 ─────────
  calls.length = 0;
  let mainSelect = byAttr(tree, 'data-text-assignment-select', 'roles.main')[0];
  eq(mainSelect.props.value, q4Key, '主循环下拉当前值来自已存分配');
  const optionValues = []; walk(mainSelect, (n) => { if (n.type === 'option') optionValues.push(n.props.value); });
  ok(optionValues.includes('default') && optionValues.includes(q4Key) && optionValues.includes('ollama::deepseek-r1:8b') && optionValues.includes('deepseek-official::deepseek-flash') && optionValues.includes('minimax-cn::MiniMax-M2.7'), '分配下拉含默认/Qwen4/Ollama/deepseek-official/云端备选');
  ok(!optionValues.some((v) => String(v).includes('genzai-')), '分配下拉不含 genzai-* 别名');
  await mainSelect.props.onChange({ target: { value: 'default' } });
  tree = await draw();
  let assignCall = calls.filter((c) => c.body.action === 'assignments').at(-1);
  ok(Boolean(assignCall) && !('main' in assignCall.body.textAssignments) && assignCall.body.textAssignments.background.title.model === 'kvmem-polystrata-qwen4', '切回 default 清除 main 且不误改后台分配');
  const bgSelect = byAttr(tree, 'data-text-assignment-select', 'background.title')[0];
  calls.length = 0;
  await bgSelect.props.onChange({ target: { value: 'ollama::deepseek-r1:8b' } });
  tree = await draw();
  assignCall = calls.filter((c) => c.body.action === 'assignments').at(-1);
  eq(assignCall.body.textAssignments.background.title, { provider: 'ollama', model: 'deepseek-r1:8b' }, '后台任务可分配给 Ollama 小模型');
  calls.length = 0;
  await byAttr(tree, 'data-text-assignment-reset', 'background.title')[0].props.onClick();
  tree = await draw();
  assignCall = calls.filter((c) => c.body.action === 'assignments').at(-1);
  ok(assignCall && !(assignCall.body.textAssignments.background && 'title' in assignCall.body.textAssignments.background), '切回按钮移除对应后台分配');

  // ── 4. Qwen4 启动器控件：默认按需自动；保存开关/阈值；启动/停止/重启 ─────────
  is(byAttr(tree, 'data-text-launcher-auto')[0].props.checked, true, '按需自动启动默认勾选');
  is(byAttr(tree, 'data-text-launcher-keepalive')[0].props.checked, false, '随 DSH 启动常驻默认不勾选');
  is(byAttr(tree, 'data-text-launcher-state')[0].props['data-text-launcher-state'], 'stopped', '空闲时状态=未连接');
  is(byAttr(tree, 'data-text-launcher-stop')[0].props.disabled, true, '没有自有实例时停止按钮禁用');
  is(byAttr(tree, 'data-text-launcher-start')[0].props.disabled, false, '启动按钮可用');
  is(byAttr(tree, 'data-text-launcher-restart')[0].props.disabled, false, '重启按钮可用');
  ok(norm(textOf(byAttr(tree, 'data-text-launcher-start')[0])).includes('启动 Qwen4'), '启动按钮文案简洁');
  ok(norm(textOf(byAttr(tree, 'data-text-launcher-stop')[0])).includes('停止 Qwen4') && norm(textOf(byAttr(tree, 'data-text-launcher-restart')[0])).includes('重启 Qwen4'), '停止/重启按钮文案简洁');
  ok(Boolean(byAttr(tree, 'data-text-launcher-log', 'empty')[0]), '空日志时高级诊断占位');
  ok(!('executable' in fixture.launcher.config) && !('args' in fixture.launcher.config), '启动器配置不含可执行文件/参数输入');
  calls.length = 0;
  byAttr(tree, 'data-text-launcher-auto')[0].props.onChange({ target: { checked: false } });
  tree = await draw();
  byAttr(tree, 'data-text-launcher-keepalive')[0].props.onChange({ target: { checked: true } });
  tree = await draw();
  byAttr(tree, 'data-text-launcher-vram')[0].props.onChange({ target: { value: '256' } });
  tree = await draw();
  byAttr(tree, 'data-text-launcher-ram')[0].props.onChange({ target: { value: '1024' } });
  tree = await draw();
  await byAttr(tree, 'data-text-launcher-save')[0].props.onClick();
  tree = await draw();
  let launcherCall = calls.find((c) => c.body.action === 'launcher');
  eq(launcherCall.body, { action: 'launcher', autoStart: false, keepAlive: true, minFreeVramMiB: 256, minFreeRamMiB: 1024 }, '保存启动器只发开关与阈值（非敏感，无路径/命令）');
  ok(toasts.some((t) => t.includes('启动设置已保存')), '保存启动设置 toast');
  calls.length = 0; toasts.length = 0;
  await byAttr(tree, 'data-text-launcher-start')[0].props.onClick();
  tree = await draw();
  eq(calls.filter((c) => c.body.action === 'launcher-run').length, 1, '点击启动发一次 launcher-run（默认按需自动启动后无需二次确认）');
  eq(calls.filter((c) => c.body.action === 'launcher-run')[0].body, { action: 'launcher-run' }, 'launcher-run 请求体');
  ok(toasts.some((t) => t.includes('已启动 Qwen4')), '启动成功 toast');
  is(byAttr(tree, 'data-text-launcher-state')[0].props['data-text-launcher-state'], 'ready', '启动后状态=已就绪');
  is(byAttr(tree, 'data-text-launcher-stop')[0].props.disabled, false, '自有实例就绪后停止按钮可用');
  ok(norm(textOf(byAttr(tree, 'data-text-launcher-last')[0])).includes('成功就绪'), '显示最近一次启动结果');
  calls.length = 0; toasts.length = 0;
  await byAttr(tree, 'data-text-launcher-stop')[0].props.onClick();
  tree = await draw();
  eq(calls.filter((c) => c.body.action === 'launcher-stop').length, 1, '点击停止发 launcher-stop');
  ok(toasts.some((t) => t.includes('已停止本项目启动的 Qwen4')), '停止成功 toast（只结束自有进程树）');
  calls.length = 0; toasts.length = 0;
  await byAttr(tree, 'data-text-launcher-restart')[0].props.onClick();
  tree = await draw();
  eq(calls.filter((c) => c.body.action === 'launcher-restart').length, 1, '点击重启发 launcher-restart');
  ok(toasts.some((t) => t.includes('已重启 Qwen4')), '重启成功 toast');

  // ── 5. 动作注册表 handler 协议 ──────────────────────────────────────────────
  for (const key of ['text/refresh', 'text/test', 'text/assign', 'text/launcher', 'text/launcher-run', 'text/launcher-stop', 'text/launcher-restart']) ok(typeof registered[key] === 'function', `文字动作已注册：${key}`);
  const rStop = await ui.runCapabilityAction('text/launcher-stop', { payload: {} });
  ok(rStop.ok === true && rStop.data.ok === true, '动作注册表 text/launcher-stop 返回统一 {ok,data}');
  const rRun = await ui.runCapabilityAction('text/launcher-run', { payload: {} });
  ok(rRun.ok === true && rRun.data.ok === true, '动作注册表 text/launcher-run 直接走主人路由');
  const rAssign = await ui.runCapabilityAction('text/assign', { payload: { textAssignments: { main: 'default' } } });
  ok(rAssign.ok === true && rAssign.data.ok === true, '动作注册表 text/assign 透传 textAssignments');

  // ── 6. 启动失败态：不伪装 ready；显示失败原因/日志摘要/资源快照，仍不暴露路径 ──
  const failedFixture = baseFixture();
  failedFixture.launcher.runtime = {
    phase: 'failed', owned: false, cooldown: true, thresholds: { minFreeVramMiB: 512, minFreeRamMiB: 2048, timeoutMs: 90000, cooldownMs: 120000 },
    resourceSnapshot: { vramFreeMiB: 7000, vramTotalMiB: 8000, ramFreeMiB: 6000 },
    last: { at: '2026-12-20T10:10:00.000Z', ok: false, code: 'QWEN4_LAUNCH_TIMEOUT', error: 'Qwen4 启动超时（90 秒内仍未就绪）', hint: '已结束本次自有启动的进程并清掉记录；冷却期内不会反复拉起', started: true },
    lastLog: ['[2026-12-20T10:09:00.000Z] 开始启动 Qwen4（按需=自动，后端 polystrata，端口 18200）', '[2026-12-20T10:10:00.000Z] 失败 QWEN4_LAUNCH_TIMEOUT: Qwen4 启动超时（90 秒内仍未就绪）'],
  };
  failedFixture.catalog.qwen4.state = 'unavailable';
  const uiFail = makeUi(async () => JSON.parse(JSON.stringify(failedFixture)));
  const failTree = await uiFail.rt.render(uiFail.ui.TextCapabilityTab, props, 'text-fail');
  const failText = norm(textOf(failTree));
  is(byAttr(failTree, 'data-text-launcher-state')[0].props['data-text-launcher-state'], 'failed', '失败态：状态=失败（不冒充 ready）');
  ok(failText.includes('启动失败') && failText.includes('Qwen4 启动超时'), '页面显示启动失败原因');
  ok(failText.includes('冷却期内不会反复拉起'), '页面说明冷却期');
  const lastNode = byAttr(failTree, 'data-text-launcher-last')[0];
  ok(Boolean(lastNode) && norm(textOf(lastNode)).includes('启动超时'), '显示最近一次启动失败摘要');
  const logNode = byAttr(failTree, 'data-text-launcher-log', '1')[0];
  ok(Boolean(logNode) && norm(textOf(logNode)).includes('失败 QWEN4_LAUNCH_TIMEOUT'), '高级诊断显示脱敏日志摘要');
  ok(Boolean(byAttr(failTree, 'data-text-launcher-resource', '1')[0]), '高级诊断显示最近资源快照');
  ok(!failText.includes('E:\\') && !failText.includes('powershell') && !failText.includes('start-backend.ps1'), '失败态页面仍不暴露本机路径/命令');
  const diagCard = byAttr(failTree, 'data-text-launcher-diagnostics', '1')[0];
  ok(Boolean(diagCard) && diagCard.type === 'details' && !('open' in diagCard.props), '高级诊断用原生 details 默认折叠（不嵌套 CollapsibleCard）');
  const qwenCard = all(failTree, 'CollapsibleCard').find((n) => n.props && n.props.id === 'text-qwen4-launcher');
  ok(Boolean(qwenCard) && qwenCard.props.defaultCollapsed === false && /本地 Qwen4 启动管理/.test(qwenCard.props.title), 'Qwen4 启动管理卡常显，可操作');

  // ── 7. GET 失败错误分支 ─────────────────────────────────────────────────────
  getError = new Error('读不到 DSH 文字状态');
  const failing = makeUi(async () => { throw getError; });
  const errTree = await failing.rt.render(failing.ui.TextCapabilityTab, props, 'text-err');
  const errBar = all(errTree, 'ErrorBar')[0];
  ok(Boolean(errBar) && String(errBar.props.message).includes('读不到 DSH 文字状态') && String(errBar.props.hint).includes('不会退回旧目录'), 'GET 失败显示错误块与不退回旧目录提示');

  // 说明：源码里不应再有旧的手动 .bat 展示 / 原生 confirm 启动流
  ok(!WIRE.includes('start-qwen4-kvmem.bat') && !WIRE.includes('taskkill') && !WIRE.includes('KNOWN_MANUAL_LAUNCHER'), '文字页源码不再展示/执行旧 .bat 或 taskkill');

  console.log(`✅ test-text-dsh-ui 通过（${checks} 项断言）`);
} finally {
  // no temp files created
}
