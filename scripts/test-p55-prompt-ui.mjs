#!/usr/bin/env node
/**
 * P55-R8：提示词注入页「场景」改造契约。
 *
 * 钉住：
 *  · 源码：只有一个场景下拉（按面 optgroup），不再有阶段/事件下拉，不再出现原始事件键；
 *  · 渲染：25 个中文场景在 optgroup 里，页面不露 qq:reason:* / bili:* / main:resident 等；
 *  · 段行：时机显示中文场景名；预览请求始终带 scenario；最终预览标题显示场景中文名。
 * 运行：node scripts/test-p55-prompt-ui.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENARIOS, SCENARIO_GROUPS } from '../src/prompt-scenarios.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const page = fs.readFileSync(path.join(PLUGIN, 'src-ui', '08c-prompt-inject.js'), 'utf8');
const client = fs.readFileSync(path.join(PLUGIN, 'lib', 'client.js'), 'utf8');

let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label} ${extra}`); }
}

// ── 1) 源码契约：只留场景，不露原始键 ───────────────────────────────────
ok(!page.includes('PROMPT_EVENTS'), '不再有 PROMPT_EVENTS 事件表');
ok(!page.includes('PROMPT_STAGE_LABELS'), '不再有阶段中文表');
ok(!page.includes('PROMPT_STAGES'), '不再有阶段表');
ok(!page.includes('qq:reason:'), '源码不含 qq:reason:* 原始事件键');
ok(!page.includes('bili:skip-slot') && !page.includes('bili:dm'), '源码不含 bili:* 原始事件键');
ok(!page.includes('main:resident') && !page.includes('main:one-shot'), '源码不含 main:resident/main:one-shot');
ok(!page.includes('qq:reason:default'), '源码不含 qq:reason:default 空事件');
ok(!page.includes('事件：默认（不选）'), '没有「事件：默认（不选）」空选项');
ok(!page.includes('qbw-pi-event') && !page.includes('qbw-pi-stage'), '没有阶段/事件下拉 class');
ok(!page.includes('setStage(') && !page.includes('setEvent('), '不再有 setStage/setEvent');
ok(page.includes('scenarioGroups') && page.includes('optgroup'), '场景列表来自后端并按面 optgroup 分组');
ok(page.includes('momentNamesFor') && page.includes('时机：'), '段行显示中文场景名（时机：…）');
ok(page.includes('onScenarioChange') && page.includes('scenario: scenarioId'), '预览请求带 scenario');
ok(page.includes('scenarioLabel'), '最终预览使用后端回传的场景中文名');
ok(page.includes('qbw-pi-scenario'), '场景下拉 class 存在');
ok(page.includes('qbw-pi-turn') && page.includes('"首次"') && page.includes('"续接"'), '首次/续接开关存在');
ok(page.includes('仅首次') && page.includes('仅续接') && page.includes('都进'), '段行显示首次/续接分配');
ok(page.includes('turn,') && page.includes('turn'), '预览请求带 turn');
ok(client.includes('qbw-pi-scenario') && client.includes('scenarioGroups'), '构建产物 lib/client.js 已同步');
ok(client.includes('时机：'), '构建产物含中文时机提示');

// ── 2) 极小 React 运行时（与 test-p55-qq-notes-ui 同思路）──────────────────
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
  for (let pass = 0; pass < 8; pass += 1) {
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

// ── 3) 浏览器环境替身 + 夹具 ────────────────────────────────────────────────
const segment = (overrides) => ({
  scope: 'qq', group: 'runtime', groupLabel: '运行时', kind: 'module', type: 3, typeLabel: '模板',
  pointer: null, pointerHandled: '', primaryVar: '', canRead: true, variants: ['wake'], events: null,
  trimTier: 0, description: '', guide: '', inject: 'inline', address: '', locked: false,
  safety: false, moduleIndex: false, templateable: false, sampleVars: null, enabled: true, order: 0,
  body: '', storedBody: '', sharedBody: '', platformBody: '', bodySource: 'factory', platformOverride: false,
  inherits: true, canSplit: false, defaultBody: '', factoryBody: '', referenceBody: '', isDefault: true,
  chars: 20, defaultChars: 20, updatedAt: '', custom: false, retired: false, retiredTo: '', turn: 'both', ...overrides,
});
const SEGMENTS = [
  segment({ id: 'self-who', title: '我是谁', scope: 'global', group: 'boundary', groupLabel: '身份与边界', type: 1, typeLabel: '全文', variants: null }),
  segment({ id: 'qq-head', title: 'QQ 身份', variants: ['wake', 'reminder'], type: 3, turn: 'first' }),
  segment({ id: 'qq-reason-called', title: '被叫醒来', events: ['qq:reason:called'] }),
  segment({ id: 'qq-reason-timer', title: '定时醒来', events: ['qq:reason:timer'] }),
  segment({ id: 'qq-reason-catchup', title: '补历史醒来', events: ['qq:reason:catchup'] }),
  segment({ id: 'qq-wake-tail', title: '唤醒尾巴（兜底）', events: ['*'] }),
  segment({ id: 'qq-reminder', title: '回合提醒', variants: ['reminder'] }),
];
const LAYOUT = ['self-who', 'qq-head', 'qq-reason-called', 'qq-wake-tail'];
const GET_FIXTURE = {
  ok: true,
  platform: 'qq',
  layout: LAYOUT,
  segments: SEGMENTS,
  scenarios: SCENARIOS,
  scenarioGroups: SCENARIO_GROUPS,
  defaultScenario: 'qq:called',
  scenario: 'qq:called',
  scenarioLabel: '被叫醒',
  turn: 'first',
  stage: 'wake',
  event: 'qq:reason:called',
  hardBoundary: { body: '', maxChars: 4000, source: 'default' },
  effectivePreset: '【预设】测试',
  presetReference: '【预设】测试',
  presetChanged: 0,
  presetOverrideBlock: '',
  character: { id: 'c1' },
  languageModes: { modes: [] },
  gate: { requiredReads: [], requiredTools: [], enforceAt: 'off' },
};
const PREVIEW_FIXTURE = {
  ok: true,
  platform: 'qq',
  scenario: 'qq:called',
  scenarioLabel: '被叫醒',
  turn: 'first',
  stage: 'wake',
  event: 'qq:reason:called',
  scene: 'private',
  entries: [{ id: 'qq-reason-called', title: '被叫醒来', step: 3, chars: 60, status: 'injected' }],
  skipped: [{ id: 'qq-wake-tail', reason: 'event' }],
  preview: {
    text: '【醒来 · 被叫】group:1',
    parts: [{ id: 'qq-reason-called', title: '被叫醒来', type: 3, chars: 60, text: '【醒来 · 被叫】group:1' }],
    chars: 20, trimmed: [], missing: [],
  },
  preset: { presetId: 'qq-chat-v2', factory: '', effective: '', overrideBlock: '', changed: 0 },
};
const requests = [];
const fetchStub = async (url, init = {}) => {
  const text = String(url);
  let body = null;
  try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch {}
  requests.push({ url: text, method: init?.method || 'GET', body });
  const payload = (init?.method === 'POST') ? PREVIEW_FIXTURE : GET_FIXTURE;
  return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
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
  client,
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
const Workspace = factory?.__test?.PromptWorkspace;
ok(typeof Workspace === 'function', '构建产物导出 __test.PromptWorkspace');

// ── 4) 渲染：场景下拉 + 中文场景 + 无原始键 ─────────────────────────────────
{
  hookStore.clear(); errors.length = 0; requests.length = 0;
  const tree = await renderTree(React.createElement(Workspace, {
    busy: '', setBusy: () => {}, toast: () => {}, goTab: () => {},
    initialOpen: true, initialPlatform: 'qq',
  }));
  const html = toHtml(tree);
  const text = textOf(tree);
  ok(!errors.length, '场景页渲染无 effect 异常', errors.slice(0, 2).join('；'));
  ok(html.includes('qbw-pi-scenario'), '渲染出场景下拉');
  const optgroups = [];
  walk(tree, (node) => { if (node && node.tag === 'optgroup') optgroups.push(node); });
  ok(optgroups.length === SCENARIO_GROUPS.length, `每个面板一个 optgroup（${SCENARIO_GROUPS.length} 个；P80-S6 末尾加游戏；实际 ${optgroups.length}）`);
  ok(optgroups.map((node) => node.props.label).join(',') === '主循环,QQ,微信,B站,工作,画画,游戏', 'optgroup 按面分组且中文（P80-S6 末尾加游戏）');
  const optionLabels = [];
  walk(tree, (node) => {
    if (node && node.tag === 'option' && String(node.props.value || '').includes(':')) optionLabels.push(textOf(node));
  });
  ok(optionLabels.length === SCENARIOS.length, `${SCENARIOS.length} 个中文场景 option（= SCENARIOS 条数；实际 ${optionLabels.length}）`);
  for (const label of ['被叫醒', '定时醒来', '补历史', '首次唤醒', '生物钟醒来（含换段续接）', '画画任务']) {
    ok(optionLabels.includes(label), `场景 option 含「${label}」`);
  }
  ok(text.includes('当前：被叫醒'), '列表头显示当前场景中文名');
  ok(html.includes('时机：被叫醒'), '段行时机显示中文场景名');
  ok(!html.includes('qq:reason:'), '渲染结果不含 qq:reason:*');
  ok(!html.includes('bili:skip-slot') && !html.includes('bili:dm'), '渲染结果不含 bili:*');
  ok(!html.includes('main:resident') && !html.includes('main:one-shot'), '渲染结果不含 main:resident/main:one-shot');
  ok(!html.includes('qq:reason:default'), '渲染结果不含 qq:reason:default');
  ok(!html.includes('事件：默认'), '渲染结果没有空事件选项');
  ok(!html.includes('qbw-pi-event') && !html.includes('qbw-pi-stage'), '渲染结果没有阶段/事件下拉');
  ok(html.includes('QQ · 被叫醒'), '最终预览标题显示平台 + 场景中文名');
  ok(html.includes('【醒来 · 被叫】'), '最终预览渲染被叫场景正文');
  const previewPost = requests.find((item) => item.method === 'POST');
  ok(Boolean(previewPost), '发出预览 POST');
  ok(previewPost?.body?.scenario === 'qq:called', '预览请求始终带 scenario（默认场景也带）');
  ok(previewPost?.body?.action === 'preview', '预览请求 action=preview');
  ok(previewPost?.body?.turn === 'first', '预览请求带 turn=first（默认首次）');
  ok(text.includes('首次') && text.includes('续接'), '页面渲染首次/续接开关');
  ok(text.includes('仅首次') && text.includes('都进'), '段行渲染「仅首次/都进」');
  ok(!JSON.stringify(previewPost?.body ?? {}).includes('qq:reason:'), '预览请求体不含原始事件键');
}

if (failures) {
  console.error(`\n❌ test-p55-prompt-ui 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-p55-prompt-ui 通过');
