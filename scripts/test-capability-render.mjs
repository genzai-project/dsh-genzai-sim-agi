#!/usr/bin/env node
/**
 * test-capability-render.mjs —— P60-R12 通用能力页渲染器门禁（C7 + 结构/动作/配置源/扩展槽）。
 *
 * 为什么需要：R13/R14 要把三个能力页迁到同一套控件上，行为必须与旧页面逐项一致。
 * 这个测试不打开浏览器：把 `src-ui/16z-capabilities.js`（非 ESM）在 Node 里求值，
 * 用两份脱敏 fixture 当 model，断言「数据进 → 结构出」：
 *   · 状态卡数量/顺序/取值；
 *   · 设置项按 `page.settings.source`（schema/action 两种）取值；
 *   · 列表行数与行内控件（下拉/开关/按钮）；
 *   · 动作按钮 onClick 调用 dispatch(动作键, payload) 的参数逐字正确；
 *   · 失败渲染成 error + hint（stamp 冲突走这个分支）；
 *   · filePath/dirPath 的 Browse、stamp 的 baseStamp、lease 的注入回调；
 *   · C7 静态断言：渲染器源码不含能力专属路径字面量、不含 `entry.id ===` 分支。
 *   · C8（R13）零变化对照：用 `scripts/fixtures/capability-text-c8.json`（旧 16f-text.js
 *     在同一份 fixture 上跑出的行为快照）对照新 `16za` 接线后的文字页：状态卡/设置行/
 *     列表行/动作请求/错误文案/baseStamp 冲突逐项 deepEqual。快照由 `_work/P60/_c8-text.mjs`
 *     在旧实现删除前生成（旧/新现场比对日志 `_work/P60/logs/r13-c8.json`）。
 *
 * fixture 只从 R1 §6 的真实接口形状脱敏抄；不连网、不读 data/、不启动页面。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const RENDER = 'plugins/dsh-genzai-sim-agi/src-ui/16z-capabilities.js';
const WIRE = 'plugins/dsh-genzai-sim-agi/src-ui/16z-capability-text.js';
const TEXT_FIXTURE = 'scripts/fixtures/capability-text.json';
const TEXT_C8 = 'scripts/fixtures/capability-text-c8.json';
const MUSIC_FIXTURE = 'scripts/fixtures/capability-music.json';

let checks = 0;
function ok(cond, message) {
  checks += 1;
  assert.ok(cond, message);
}
function is(actual, expected, message) {
  checks += 1;
  assert.deepEqual(actual, expected, message);
}

// ── 极小 React 运行时：只跑 CapabilityPage 自己的 hooks（子组件保持 vnode 不动）──
function createHookRuntime() {
  const stores = new Map();
  let ctx = null;
  const api = {
    useState(init) {
      const index = ctx.i++;
      const store = ctx.store;
      if (!(index in store)) store[index] = typeof init === 'function' ? init() : init;
      return [store[index], (next) => {
        const value = typeof next === 'function' ? next(store[index]) : next;
        if (!Object.is(value, store[index])) {
          store[index] = value;
          ctx.changed = true;
        }
      }];
    },
    useRef(init) {
      const index = ctx.i++;
      const store = ctx.store;
      if (!(index in store)) store[index] = { current: init };
      return store[index];
    },
    useCallback(fn) {
      const index = ctx.i++;
      const store = ctx.store;
      if (!(index in store)) store[index] = fn;
      return store[index];
    },
    useMemo(fn, deps) {
      const index = ctx.i++;
      const store = ctx.store;
      const prev = store[index];
      const list = Array.isArray(deps) ? deps : null;
      const same = prev && list && prev.deps
        && list.length === prev.deps.length
        && list.every((value, offset) => Object.is(value, prev.deps[offset]));
      if (!prev || !same) store[index] = { value: fn(), deps: list ? [...list] : null };
      return store[index].value;
    },
    useEffect(fn) {
      ctx.effects.push(fn);
    },
  };
  function render(Component, props, key = 'default') {
    if (!stores.has(key)) stores.set(key, []);
    const store = stores.get(key);
    let out = null;
    for (let pass = 0; pass < 10; pass += 1) {
      ctx = { i: 0, effects: [], changed: false, store };
      out = Component(props);
      for (const effect of ctx.effects) effect();
      if (!ctx.changed) break;
    }
    return out;
  }
  return { api, render };
}

// ── vnode 工具 ───────────────────────────────────────────────────────────────
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });

function walk(node, visit) {
  if (node === null || node === undefined || node === false || node === true) return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (typeof node !== 'object') return;
  if (node.type) visit(node);
  for (const child of node.children || []) walk(child, visit);
}

function findAll(tree, type) {
  const out = [];
  walk(tree, (node) => { if (node.type === type) out.push(node); });
  return out;
}

function nodesWith(tree, attr, value) {
  const out = [];
  walk(tree, (node) => {
    if (!node.props || !Object.prototype.hasOwnProperty.call(node.props, attr)) return;
    if (value === undefined || node.props[attr] === value) out.push(node);
  });
  return out;
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object') return (node.children || []).map(textOf).join('');
  return '';
}

/**
 * 保存按钮的落点（P64-R8）：从「设置」折叠卡的卡头 actions 槽里找。
 * 这个 harness 不展开子组件（CollapsibleCard 保持 vnode），所以按钮在 props.actions 里，不在 children。
 */
function saveNode(tree) {
  const direct = nodesWith(tree, 'data-cap-save')[0];
  if (direct) return direct;
  const card = findAll(tree, 'CollapsibleCard')
    .find((node) => node.props && node.props['data-cap-section'] === 'settings');
  return card ? nodesWith(card.props.actions, 'data-cap-save')[0] : undefined;
}

// ── 加载被测源码 + 目录 + fixture ────────────────────────────────────────────
const code = read(RENDER);
const runtime = createHookRuntime();
const ui = new Function(
  'h', 'useState', 'useRef', 'useCallback', 'useMemo', 'useEffect',
  'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'ErrorBar', 'HoverHint', 'Browse',
  `${code}\n;return {
    CapabilityPage, capabilityPageTree, capabilityEval, capabilityValue,
    ACTION_REGISTRY, CAPABILITY_ACTION_KEYS, registerCapabilityActions,
    runCapabilityAction, CAPABILITY_EXTENSION_CONTROLS, CAPABILITY_EXTENSION_SLOTS,
  };`,
)(
  h,
  runtime.api.useState, runtime.api.useRef, runtime.api.useCallback, runtime.api.useMemo, runtime.api.useEffect,
  'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'ErrorBar', 'HoverHint', 'Browse',
);

const { CAPABILITY_CATALOG } = await import(pathToFileURL(path.join(ROOT, 'src/capabilities/catalog.js')).href);
const TEXT_ENTRY = CAPABILITY_CATALOG.find((cap) => cap.id === 'text');
const MUSIC_ENTRY = CAPABILITY_CATALOG.find((cap) => cap.id === 'music');
const TEXT = JSON.parse(read(TEXT_FIXTURE));
const MUSIC = JSON.parse(read(MUSIC_FIXTURE));

function renderPage(entry, model, dispatch, extra = {}) {
  return runtime.render(ui.CapabilityPage, {
    entry,
    model,
    dispatch,
    busy: extra.busy,
    toast: extra.toast,
    onLeaseRelease: extra.onLeaseRelease,
    onTabChange: extra.onTabChange,
    onListFilterChange: extra.onListFilterChange,
  }, extra.key || (entry ? entry.id : 'default'));
}

function makeDispatch(result = { ok: true, data: { message: '已保存' } }) {
  const calls = [];
  const dispatch = async (key, payload) => {
    calls.push({ key, payload });
    return typeof result === 'function' ? result(key, payload) : result;
  };
  dispatch.calls = calls;
  return dispatch;
}

// ── C7：静态断言（先剥注释，注释里可以讲能力名字）────────────────────────────
const stripped = code
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => line.replace(/\/\/.*$/, ''))
  .join('\n');

ok(!/(\/local-text|\/api\/|localhost|127\.0\.0\.1)/.test(stripped), 'C7 渲染器不得含接口路径字面量');
ok(!/\b(?:localText|music|video)\s*\./.test(stripped), 'C7 渲染器不得含能力配置路径（xxx.*）');
ok(!/(entry|capability)\.id\s*[=!]==?/.test(stripped), 'C7 渲染器不得按能力 id 分支');
ok(!/switch\s*\(\s*(entry|capability)\.id/.test(stripped), 'C7 渲染器不得按能力 id switch');
ok(!/["'](text|video|music)["']/.test(stripped), 'C7 渲染器不得出现裸能力 id 字符串');
ok(!/["'](?:片库|高光|问答|曲库|模型清单|音乐设置)["']/.test(stripped), 'C7 渲染器不得写死页面栏目名');
for (const slot of ['capabilityTabsNode', 'capabilityResultsNode', 'capabilityFormNode', 'capabilityListInlineNode', 'capabilityListConfirmNode']) {
  ok(new RegExp(`function ${slot}\\(`).test(stripped), `C7 通用槽位是独立函数、不塞进能力分支：${slot}`);
}
ok(!/(^|\n)\s*(import|export)\s/.test(stripped), '渲染器是 src-ui 非 ESM：不许 import/export');
is(Object.keys(ui.CAPABILITY_EXTENSION_CONTROLS).sort(), ['dirPath', 'filePath'], '扩展控件表只登记 filePath/dirPath');
is(Object.keys(ui.CAPABILITY_EXTENSION_SLOTS).sort(), ['lease', 'stamp'], '扩展槽表只登记 stamp/lease');

// ── 动作注册表协议 ───────────────────────────────────────────────────────────
const catalogKeys = CAPABILITY_CATALOG.flatMap((cap) => cap.page.actions.map((action) => `${cap.id}/${action}`));
is(Object.keys(ui.ACTION_REGISTRY).sort(), catalogKeys.sort(), 'ACTION_REGISTRY 键集必须与目录 page.actions 一致');
is([...ui.CAPABILITY_ACTION_KEYS], Object.keys(ui.ACTION_REGISTRY), 'CAPABILITY_ACTION_KEYS 与注册表一致');
for (const [key, handler] of Object.entries(ui.ACTION_REGISTRY)) {
  ok(typeof handler === 'function', `动作 handler 必须是函数：${key}`);
}
const placeholder = await ui.runCapabilityAction('text/refresh', { payload: { probe: 1 }, entry: TEXT_ENTRY });
is(placeholder.ok, false, '未接线占位必须返回失败');
is(placeholder.code, 'CAPABILITY_ACTION_NOT_WIRED', '未接线占位码');
ok(typeof placeholder.error === 'string' && placeholder.error.length > 0, '未接线必须有 error');
ok(typeof placeholder.hint === 'string' && placeholder.hint.length > 0, '未接线必须有 hint');

let seen = null;
ui.registerCapabilityActions({
  'text/refresh': async (context) => { seen = context; return { ok: true, data: { message: 'ok' } }; },
});
const overridden = await ui.runCapabilityAction('text/refresh', { payload: { a: 1 }, entry: TEXT_ENTRY });
is(overridden.ok, true, 'registerCapabilityActions 覆盖生效');
is(seen.action, 'text/refresh', 'handler 收到动作键');
is(seen.payload, { a: 1 }, 'handler 收到 payload');
ok(seen.entry === TEXT_ENTRY, 'handler 收到 entry');
ui.registerCapabilityActions({ 'text/test': async () => ({}) });
const bad = await ui.runCapabilityAction('text/test', { entry: TEXT_ENTRY });
is(bad.ok, false, 'handler 形状不对按失败处理');
is(bad.code, 'CAPABILITY_ACTION_BAD_RESULT', 'handler 形状不对的 code');
const unknown = await ui.runCapabilityAction('text/not-declared', {});
is(unknown.code, 'CAPABILITY_ACTION_UNKNOWN', '未登记动作的 code');
ui.registerCapabilityActions({ 'text/test': async () => ({ ok: false }) });
const emptyFailure = await ui.runCapabilityAction('text/test', { entry: TEXT_ENTRY });
ok(emptyFailure.code && emptyFailure.error && emptyFailure.hint, '失败必须补齐 code/error/hint');

// ── 表达式：白名单内可求值，白名单外直接抛 ──────────────────────────────────
is(ui.capabilityEval('$count($service.models)', TEXT), 2, '表达式 $count');
is(ui.capabilityEval('$join([$row.a, $row.b], " · ")', { row: { a: 'x', b: '' } }), 'x', '表达式 $join 跳过空值');
is(ui.capabilityEval('$map($service.models, "$row.id")', TEXT), ['qwen2.5:7b-instruct', 'qwen2.5:3b-instruct'], '表达式 $map');
is(ui.capabilityEval('$eq(1, 1) ? "y" : "n"', {}), 'y', '表达式三元/比较');
is(ui.capabilityEval('$round(45.56, 1)', {}), 45.6, '表达式 $round');
assert.throws(() => ui.capabilityEval('$process.exit(1)', TEXT), /不允许/);
checks += 1;
assert.throws(() => ui.capabilityEval('$service.running ? (() => 1)() : 0', TEXT), /不允许/);
checks += 1;

// ── 文字页（P76-S3）已改为专用组件 16z-capability-text.js；通用渲染器继续由 music 页覆盖。 ──
ok(TEXT_ENTRY.page.actions.includes('refresh') && TEXT_ENTRY.page.actions.includes('assign'), '文字能力目录声明 DSH 刷新/分配动作');
ok(!TEXT_ENTRY.page.actions.includes('sync'), '文字能力目录不再声明旧“同步到 DSH”动作');

// ── 音乐页：schema 源（unified 配置命名空间） ───────────────────────────────
const musicToast = [];
const musicDispatch = makeDispatch();
let musicTree = renderPage(MUSIC_ENTRY, MUSIC, musicDispatch, { toast: (message) => musicToast.push(message) });
const musicCards = findAll(musicTree, 'StatusCard');
is(musicCards.length, 4, '音乐页状态卡数量');
is(musicCards.map((card) => card.props.title), ['曲库', '识曲', '标签', '深度听懂'], '音乐页状态卡顺序');
is(musicCards.map((card) => card.props.value), ['38 首', '已配置', 'CLAP 就绪', '已安装'], '音乐页状态卡取值');
const musicSetting = (key) => nodesWith(musicTree, 'data-cap-setting', key)[0];
is(nodesWith(musicTree, 'data-cap-setting').length, 21, '音乐页设置项数量');
is(musicSetting('enabled').props.checked, true, 'action 源从 config 取值（switch）');
is(musicSetting('demucs').props.value, 'on-demand', 'action 源 select 取值');
is(musicSetting('deepListen.idleMs').props.value, 10, 'action 源 number scale=60000');
is(musicSetting('tts.maxChars').props.value, 280, 'action 源 number 原值');
is(musicSetting('demucs').children.map(textOf), ['关闭', '按需', '总是'], 'select 静态选项');

// ── 音乐页：列表行数 + 只读表 ───────────────────────────────────────────────
is(nodesWith(musicTree, 'data-cap-row').length, 4, '音乐页两条只读表共 4 行');
ok(textOf(musicTree).includes('夜の歌'), '曲库行标题');
ok(textOf(musicTree).includes('BV1demo0001') || textOf(musicTree).includes('B站'), '曲库行徽章/来源');

// ── 音乐页：保存 = 命名空间子树 + baseStamp ─────────────────────────────────
is(saveNode(musicTree).props.disabled, true, '无改动时保存禁用');
musicSetting('tts.enabled').props.onChange({ target: { checked: true } });
musicTree = renderPage(MUSIC_ENTRY, MUSIC, musicDispatch, { toast: (message) => musicToast.push(message) });
is(saveNode(musicTree).props.disabled, false, '有改动时保存可用');
await saveNode(musicTree).props.onClick();
const musicSave = musicDispatch.calls.at(-1);
is(musicSave.key, 'music/settings', '音乐保存动作键');
is(musicSave.payload.settings, { ...MUSIC.config, tts: { ...MUSIC.config.tts, enabled: true } }, '保存内容 = music 子树 + 改动');
is(musicSave.payload.baseStamp, MUSIC.stamps, '音乐保存带 baseStamp');

// ── 音乐页：lease 扩展槽（回调由使用方注入）─────────────────────────────────
const leaseCalls = [];
let musicTree2 = renderPage(MUSIC_ENTRY, MUSIC, musicDispatch, {
  toast: () => {},
  onLeaseRelease: (entry, model) => leaseCalls.push({ entry, model }),
});
const leaseNode = nodesWith(musicTree2, 'data-cap-lease-release')[0];
ok(Boolean(leaseNode), '声明了 page.lease 才有释放按钮');
is(leaseNode.props.disabled, false, '租约可用时按钮可用');
ok(textOf(musicTree2).includes('发声持有'), '租约条显示持有者（P76-S8 显示名：语音→发声）');
leaseNode.props.onClick();
is(leaseCalls.length, 1, '释放回调被调用一次');
ok(leaseCalls[0].entry === MUSIC_ENTRY, '释放回调收到 entry');
ok(leaseCalls[0].model === MUSIC, '释放回调收到 model');
const leaseBusy = renderPage(MUSIC_ENTRY, MUSIC, musicDispatch, {
  busy: 'music/lease',
  onLeaseRelease: () => {},
});
const leaseBusyNode = nodesWith(leaseBusy, 'data-cap-lease-release')[0];
is(leaseBusyNode.props.disabled, true, 'lease busy 时禁用');
is(textOf(leaseBusyNode), '释放中…', 'lease busy 文案');

// ── 文字页旧 Ollama C8 快照已随 P76-S3 退役（旧路径不再面向用户）；旧音乐页异步 hook 快照随 P76-FIX 听音页重做退役。 ──
ok(!/qwen2\.5|同步到 DSH|Ollama 服务|启动服务/.test(JSON.stringify(TEXT_ENTRY.page)), '文字能力目录不再含旧 Ollama 默认/同步/启动主路径文案');
ok(TEXT_ENTRY.page.statusCards.some((card) => String(card.title).includes('DSH')), '文字能力目录状态卡指向 DSH 真源');
const textWireSource = read(WIRE);
ok(textWireSource.includes('DSH 统一文字配置') && textWireSource.includes('当前可用的文字模型') && textWireSource.includes('data-text-model'), '文字专用组件读 DSH 真源/模型状态');
ok(!/action:\s*[\"'](?:sync|start-service|settings)[\"']/.test(textWireSource) && !textWireSource.includes('qwen2.5'), '文字专用组件不含旧同步/启动 Ollama 主路径动作或旧默认模型');
ok(textWireSource.includes('capabilityTextPost'), '文字专用组件统一走 /local-text 请求封装');
ok(textWireSource.includes('data-text-refresh'), '文字专用组件提供重新检测入口');
ok(textWireSource.includes('data-text-assignment-select'), '文字专用组件提供分配下拉');
ok(textWireSource.includes('data-text-launcher-start') && textWireSource.includes('"launcher-run"'), '文字专用组件提供受控启动入口');
ok(textWireSource.includes('data-text-launcher-auto') && textWireSource.includes('data-text-launcher-stop') && textWireSource.includes('data-text-launcher-restart'), '文字专用组件提供 Qwen4 自动启动开关与启动/停止/重启控件');
ok(!textWireSource.includes('window.confirm'), '文字专用组件不使用原生 confirm');
ok(TEXT_ENTRY.page.statusCards.length === 4, '文字能力目录保留 4 张 DSH 状态卡');
ok(TEXT_ENTRY.page.actions.length === 5, '文字能力目录声明 5 个新动作');

// ── P76-FIX：听音页已重做为独立布局（不再走 CapabilityPage + 只读前言卡）────────────────────
// 旧 C8「音乐页逐项快照」固定的是被替换掉的旧音乐页结构，随 P76-FIX S2 重做退役（不与新页重复/冲突）。
// 听音页的状态/设置/保存/自检/深度启停/念笔记/释放租约/GPU 条/曲库与旧兼容行为改由真实 lib/client.js 驱动：
//   scripts/test-p76fix-pages-ui.mjs（结构 + 交互 + 零自动云端，174 项）、scripts/test-p54-music-ui.mjs（旧文案/行为）、
//   scripts/test-capability-budget-ui.mjs（额度卡唯一位置）、plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs（整页渲染）。
// 通用 CapabilityPage 的渲染/槽位协议仍由本文件前半部分（music 目录夹具 + 合成 slot-demo）覆盖。
// ── 通用槽位：页签 / 结果块 / 行内编辑 / 二次确认（P61-R14）──────────────────
// 这份夹具是**合成条目**，不属于任何真实能力：只验证通用槽位的协议（结构进/动作出），
// 顺带保证渲染器不靠能力名也能长出这些控件（C7 静态扫描仍扫本文件）。
const SLOT_ENTRY = {
  id: 'slot-demo', label: '槽位', icon: '◇', group: 'skill',
  page: {
    id: 'slot-demo', title: '槽位', desc: '通用槽位夹具',
    statusCards: [
      { id: 'one', title: '卡一', value: '$count($items) + " 条"', sub: '副标题', tone: '"ok"' },
    ],
    defaultTab: 'first',
    tabs: [
      {
        id: 'first', label: '第一页', badge: { text: '$count($items) + " 条"' },
        lists: [{
          id: 'rows', kind: 'button-list', label: '清单', from: '$items',
          toolbar: {
            search: { placeholder: '搜标题' },
            selects: [{ key: 'tag', options: [{ value: '', label: '全部标签' }, { value: 'x', label: 'X 标签' }] }],
            refresh: { label: '刷新', busyLabel: '读取中…' },
          },
          filter: { remote: true },
          row: {
            title: '$row.title', sub: '$row.sub', note: '$row.note',
            subClassName: 'path-line',
            cover: { src: '$row.cover', alt: '$row.title', fallback: '无封面', className: 'qbw-cap-cover' },
            badges: [{ when: '$row.missing', text: '缺失', tone: 'warn' }],
          },
          buttons: [
            { inline: 'tag', label: '标签' },
            { action: 'remove', label: '删除', args: { id: '$row.id' }, confirm: { text: '$row.confirmText', danger: true } },
            { href: '$row.href', label: '播放', when: '$row.href ? true : false' },
          ],
          inlineEdit: {
            modes: [{
              id: 'tag', label: '标签', placeholder: '标签，逗号分隔', split: '，,', unique: true,
              emptyError: '先填标签；多个用逗号分隔', action: 'tag',
              args: { id: '$row.id', tags: '$inline.values' },
              saveLabel: '保存', cancelLabel: '取消',
            }],
          },
          status: {
            loading: { when: '$loading === true', text: '正在读清单…' },
            error: { when: '$listError ? true : false', error: '$listError.error', hint: '$listError.hint', soft: true },
          },
          empty: '还没有数据', emptyDescription: '空态说明',
        }],
      },
      {
        id: 'second', label: '第二页',
        results: [
          {
            kind: 'form', id: 'ask', fields: [
              { kind: 'text', path: 'q', placeholder: '问题', blockId: 'ask', submitAction: 'ask' },
              { kind: 'select', path: 'kind', options: [{ value: '', label: '自动' }, { value: 'local', label: '本地' }] },
            ],
            actions: [{
              action: 'ask', label: '发送', validate: { when: '$form.q ? false : true', error: '先填问题', hint: '问题越具体越好' },
            }],
            note: '只看文字证据',
          },
          { kind: 'error', when: '$resultError ? true : false', error: '$resultError.error', hint: '$resultError.hint', hintPrefix: '下一步：' },
          { kind: 'detail', when: '$answer ? true : false', id: 'answer', title: '答案', text: '$answer.text', textClassName: 'answer-text', badges: [{ text: '缓存' }] },
          { kind: 'kv', id: 'summary', rows: [{ label: '条数', value: '$count($items) + " 条"' }] },
          { kind: 'notes', items: [{ text: '一句提示' }] },
        ],
      },
    ],
    actions: ['tag', 'remove', 'ask'],
  },
  tools: [], promptSegments: [],
};
const SLOT_MODEL = {
  items: [
    { id: 'a', title: 'A 片', sub: '2:07 · a.mp4', note: '备注一行', cover: '', href: 'http://example/a', confirmText: '删除「A 片」到回收站？只移动文件，不会硬删。' },
    { id: 'b', title: 'B 片', sub: '0:47 · b.mp4', note: '', cover: 'shots/b.jpg', href: '', confirmText: '删除「B 片」到回收站？只移动文件，不会硬删。', missing: true },
  ],
  loading: false,
  listError: null,
  resultError: null,
  answer: null,
};
const slotToast = [];
const slotDispatch = makeDispatch({ ok: true, data: { message: '已保存' } });
const slotExtra = () => ({
  toast: (message) => slotToast.push(message),
  onTabChange: null,
  onListFilterChange: null,
});
let slotTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-main' });

// ① 页签：标题 / 徽标 / aria / 默认页 / 切换回调
const slotTabs = nodesWith(slotTree, 'data-cap-tab');
is(slotTabs.length, 3, '根节点 + 两个页签按钮都带 data-cap-tab');
const tabButtons = findAll(slotTree, 'button').filter((node) => node.props.role === 'tab');
is(tabButtons.length, 2, '页签按钮数量');
is(tabButtons.map((node) => textOf(node)), ['第一页2 条', '第二页'], '页签标题 + 可选徽标');
is(tabButtons[0].props['aria-selected'], 'true', '默认页签 aria-selected');
is(tabButtons[1].props['aria-selected'], 'false', '非活动页签 aria-selected');
ok(nodesWith(slotTree, 'data-cap-tab', 'first').length >= 1, '根节点带当前页签');
const slotTabCalls = [];
slotTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-main', onTabChange: (id) => slotTabCalls.push(id) });
findAll(slotTree, 'button').filter((node) => node.props.role === 'tab')[1].props.onClick();
slotTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-main', onTabChange: (id) => slotTabCalls.push(id) });
is(slotTabCalls, ['second'], '切页回调收到页签 id');
is(nodesWith(slotTree, 'data-cap-tab', 'second').length, 2, '切页后根节点/页签状态跟随');
ok(nodesWith(slotTree, 'data-cap-form-block', 'ask').length === 1, '第二页渲染结果块（表单）');
is(nodesWith(slotTree, 'data-cap-list', 'rows').length, 0, '非活动页签的列表不渲染');

// ② 结果块：表单校验（本地，不发请求）+ 提交参数 + 详情/键值/错误/提示
const formInputs = nodesWith(slotTree, 'data-cap-form');
is(formInputs.length, 2, '表单两个字段');
slotDispatch.calls.length = 0;
slotToast.length = 0;
findAll(slotTree, 'Btn').filter((node) => node.props['data-cap-action'] === 'slot-demo/ask')[0].props.onClick();
slotTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-main' });
is(slotDispatch.calls.length, 0, '表单校验失败不 dispatch');
is(slotToast, [], '表单校验失败不 toast（旧页只写错误块）');
ok(textOf(slotTree).includes('先填问题') && textOf(slotTree).includes('问题越具体越好'), '表单校验错误块 error+hint');
nodesWith(slotTree, 'data-cap-form', 'q')[0].props.onChange({ target: { value: '第 3 分钟为什么好笑' } });
slotTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-main' });
nodesWith(slotTree, 'data-cap-form', 'kind')[0].props.onChange({ target: { value: 'local' } });
slotTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-main' });
slotDispatch.calls.length = 0;
findAll(slotTree, 'Btn').filter((node) => node.props['data-cap-action'] === 'slot-demo/ask')[0].props.onClick();
is(slotDispatch.calls.at(-1), { key: 'slot-demo/ask', payload: {} }, '表单提交 dispatch 动作键');
is(nodesWith(slotTree, 'data-cap-form', 'q')[0].props.value, '第 3 分钟为什么好笑', '表单字段值回显（$form）');

const answerModel = { ...SLOT_MODEL, answer: { text: '先一句结论。[03:20] 证据。' }, resultError: { error: '问答失败', hint: '重试一次' } };
let answerTree = renderPage(SLOT_ENTRY, answerModel, slotDispatch, { ...slotExtra(), key: 'slot-answer' });
findAll(answerTree, 'button').filter((node) => node.props.role === 'tab')[1].props.onClick();
answerTree = renderPage(SLOT_ENTRY, answerModel, slotDispatch, { ...slotExtra(), key: 'slot-answer' });
ok(textOf(answerTree).includes('先一句结论。'), '结果块详情渲染答案文本');
ok(textOf(answerTree).includes('缓存'), '结果块详情徽标');
ok(textOf(answerTree).includes('下一步：重试一次'), '结果块错误带 hint 前缀');
ok(textOf(answerTree).includes('条数') && textOf(answerTree).includes('2 条'), '只读键值块');
ok(textOf(answerTree).includes('一句提示'), '提示块');
is(nodesWith(answerTree, 'data-cap-result', 'answer').length, 1, '结果块带 id');

// ③ 行内编辑：进入 / 回显 / 解析（去重） / 保存动作 / 空值本地校验
let inlineTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
findAll(inlineTree, 'button').filter((node) => node.props.role === 'tab')[0].props.onClick();
inlineTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
nodesWith(inlineTree, 'data-cap-inline')[0].props.onClick();
inlineTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
is(nodesWith(inlineTree, 'data-cap-inline-input').length, 1, '点行内按钮进入编辑态');
ok(nodesWith(inlineTree, 'data-cap-inline-input')[0].props.placeholder === '标签，逗号分隔', '行内输入 placeholder 来自目录');
nodesWith(inlineTree, 'data-cap-inline-input')[0].props.onChange({ target: { value: ' ai歌 ， 流行，ai歌 ' } });
inlineTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
slotDispatch.calls.length = 0;
nodesWith(inlineTree, 'data-cap-inline-save')[0].props.onClick();
await new Promise((resolve) => setTimeout(resolve, 0));
is(slotDispatch.calls.at(-1), { key: 'slot-demo/tag', payload: { id: 'a', tags: ['ai歌', '流行'] } }, '行内保存按分隔符/去重后 dispatch');
inlineTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
is(nodesWith(inlineTree, 'data-cap-inline-input').length, 0, '保存后退出编辑态');

let inlineEmptyTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
nodesWith(inlineEmptyTree, 'data-cap-inline')[0].props.onClick();
inlineEmptyTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
slotDispatch.calls.length = 0;
slotToast.length = 0;
nodesWith(inlineEmptyTree, 'data-cap-inline-save')[0].props.onClick();
await new Promise((resolve) => setTimeout(resolve, 0));
is(slotDispatch.calls.length, 0, '空值不 dispatch');
is(slotToast, ['✗ 先填标签；多个用逗号分隔'], '空值只 toast 目录文案');
nodesWith(inlineEmptyTree, 'data-cap-inline-cancel')[0].props.onClick();
inlineEmptyTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-inline' });
is(nodesWith(inlineEmptyTree, 'data-cap-inline-input').length, 0, '取消退出编辑态');

// ④ 二次确认：先亮文案，确认才发请求；取消不发
let confirmTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-confirm' });
slotDispatch.calls.length = 0;
findAll(confirmTree, 'Btn').filter((node) => textOf(node) === '删除')[0].props.onClick();
confirmTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-confirm' });
is(slotDispatch.calls.length, 0, '点危险按钮先不 dispatch');
ok(textOf(confirmTree).includes('删除「A 片」到回收站？只移动文件，不会硬删。'), '确认文案逐字来自目录');
is(nodesWith(confirmTree, 'data-cap-confirm-cancel').length, 1, '有取消');
is(nodesWith(confirmTree, 'data-cap-confirm-ok').length, 1, '有确认');
nodesWith(confirmTree, 'data-cap-confirm-cancel')[0].props.onClick();
confirmTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-confirm' });
is(nodesWith(confirmTree, 'data-cap-confirm-ok').length, 0, '取消收起确认');
is(slotDispatch.calls.length, 0, '取消不发请求');
findAll(confirmTree, 'Btn').filter((node) => textOf(node) === '删除')[0].props.onClick();
confirmTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-confirm' });
slotDispatch.calls.length = 0;
nodesWith(confirmTree, 'data-cap-confirm-ok')[0].props.onClick();
await new Promise((resolve) => setTimeout(resolve, 0));
is(slotDispatch.calls.at(-1), { key: 'slot-demo/remove', payload: { id: 'a' } }, '确认后 dispatch 带 args');

// ⑤ 行封面 / 链接按钮 / 加载态 / 错误态 / 远端筛选
is(findAll(confirmTree, 'img').length, 1, '有封面的行渲染 img（fallback 行不渲染）');
ok(findAll(confirmTree, 'img')[0].props.src === 'shots/b.jpg', '封面地址来自行字段');
ok(findAll(confirmTree, 'a').some((node) => node.props.href === 'http://example/a'), '链接按钮渲染 <a href>');
const loadingTree = renderPage(SLOT_ENTRY, { ...SLOT_MODEL, loading: true }, slotDispatch, { ...slotExtra(), key: 'slot-loading' });
ok(textOf(loadingTree).includes('正在读清单…'), '加载态文案');
ok(!textOf(loadingTree).includes('还没有数据'), '加载中不先闪空态');
const errorTree = renderPage(SLOT_ENTRY, { ...SLOT_MODEL, listError: { error: '清单读不了', hint: '重启后生效' } }, slotDispatch, { ...slotExtra(), key: 'slot-error' });
ok(textOf(errorTree).includes('清单读不了：重启后生效'), '错误态软文案拼接');
const filterCalls = [];
renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-filter', onListFilterChange: (id, next) => filterCalls.push({ id, next }) });
is(nodesWith(slotTree, 'data-cap-list-filter').length, 0, '当前页签（第二页）没有工具栏时不渲染筛选');
let filterTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-filter', onListFilterChange: (id, next) => filterCalls.push({ id, next }) });
findAll(filterTree, 'button').filter((node) => node.props.role === 'tab')[0].props.onClick();
filterTree = renderPage(SLOT_ENTRY, SLOT_MODEL, slotDispatch, { ...slotExtra(), key: 'slot-filter', onListFilterChange: (id, next) => filterCalls.push({ id, next }) });
nodesWith(filterTree, 'data-cap-list-filter', 'rows:q')[0].props.onChange({ target: { value: 'A' } });
is(filterCalls.at(-1), { id: 'rows', next: { q: 'A' } }, '远端筛选把合并条件交回使用方');
is(nodesWith(filterTree, 'data-cap-list-filter', 'rows:tag')[0].children.length, 2, '工具栏多下拉（标签）');

// ── C8：视频页（旧 16i-video.js 行为快照 vs 新 16z-capability-video 接线）──────
// 快照由旧 16i 在删除前跑同一个场景脚本生成（_work/P61/G_c8-video.mjs，现场 old/new deepEqual 全等）；
// 这里把新实现现场重跑同一脚本，与快照逐项对照：渲染项/动作请求/toast/错误与空态/轮询节奏。
const VIDEO_WIRE = 'plugins/dsh-genzai-sim-agi/src-ui/16z-capability-video.js';
const VIDEO_FIXTURES = JSON.parse(read('scripts/fixtures/capability-video-c8-fixtures.json'));
const VIDEO_C8 = JSON.parse(read('scripts/fixtures/capability-video-c8-snapshot.json'));
const { makeVideoSide, videoScenario, stripEnvRow } = await import(
  pathToFileURL(path.join(ROOT, 'scripts/lib/capability-page-harness.mjs')).href
);
function buildVideoModule(runtime, timers, apiFn) {
  return new Function(
    'h', 'useState', 'useRef', 'useCallback', 'useMemo', 'useEffect',
    'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'ErrorBar', 'HoverHint', 'Browse', 'Module',
    'api', 'API', 'fmtTime', 'fmtBytes', 'clone', 'setPath', 'getPath', 'p',
    'document', 'window', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'CAPABILITY_CATALOG',
    `${read(RENDER)}\n${read(VIDEO_WIRE)}\n;return { VideoCapabilityTab };`,
  )(
    h, runtime.api.useState, runtime.api.useRef, runtime.api.useCallback, runtime.api.useMemo, runtime.api.useEffect,
    'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'ErrorBar', 'HoverHint', 'Browse', 'Module',
    apiFn, '/api', (iso) => { if (!iso) return '—'; try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; } },
    (n) => `${Number(n) || 0} B`,
    (v) => (v == null ? v : JSON.parse(JSON.stringify(v))),
    (obj, pathArr, value) => {
      const keys = Array.isArray(pathArr) ? pathArr : String(pathArr).split('.');
      let cursor = obj;
      for (let i = 0; i < keys.length - 1; i += 1) {
        if (!cursor[keys[i]] || typeof cursor[keys[i]] !== 'object') cursor[keys[i]] = {};
        cursor = cursor[keys[i]];
      }
      cursor[keys[keys.length - 1]] = value;
      return obj;
    },
    (obj, pathArr) => {
      const keys = Array.isArray(pathArr) ? pathArr : String(pathArr).split('.');
      let cursor = obj;
      for (const key of keys) { if (cursor == null) return undefined; cursor = cursor[key]; }
      return cursor;
    },
    (str) => String(str).split('.'),
    { hidden: true, querySelector: () => null, querySelectorAll: () => [] },
    { confirm: () => true },
    timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval,
    CAPABILITY_CATALOG,
  );
}
const videoSide = makeVideoSide(VIDEO_FIXTURES, buildVideoModule);
const videoFacts = await videoScenario(videoSide);
const videoOld = stripEnvRow(VIDEO_C8.facts);
const videoNew = stripEnvRow(videoFacts);
for (const key of Object.keys(videoOld)) {
  is(videoNew[key], videoOld[key], `C8 视频 ${key}（渲染项/请求/toast/错误/轮询）`);
}
const videoCounts = {
  cards: videoNew.initial.facts.cards.length,
  tabs: videoNew.initial.facts.tabs.length,
  rows: videoNew.initial.facts.rows.length,
  settings: videoNew.settingsTab.facts.settings.length,
  requests: Object.values(videoNew).reduce((total, item) => total
    + ((item.calls && item.calls.length) || 0) + ((item.debounce && item.debounce.length) || 0), 0),
  toasts: Object.values(videoNew).reduce((total, item) => total + ((item.toasts && item.toasts.length) || 0), 0),
};
console.log(`  C8 视频页：${videoCounts.cards} 卡 / ${videoCounts.tabs} 页签 / 片库 ${videoCounts.rows} 行 / 设置 ${videoCounts.settings} 行 / ${videoCounts.requests} 次动作请求 / ${videoCounts.toasts} 条 toast / 轮询 ${videoNew.initial.polling.join(',')}ms`);

console.log(`✓ test-capability-render（文字/音乐 fixtures + 通用槽位夹具，${checks} 项断言）`);
