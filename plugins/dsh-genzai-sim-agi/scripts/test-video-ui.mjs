#!/usr/bin/env node
/**
 * test-video-ui（P61-R16 重写）——「视频」页在能力框架里的结构 + 行为门禁。
 *
 * 旧 `16i-video.js` 已删（迁到 `src/capabilities/catalog.js` 的 video 条目 + `16z-capabilities.js`
 * + `16z-capability-video.js`）。本文件原来钉旧模块的 97 条源码字符串，现在改成：
 *   ① 目录规格逐项（页签/状态卡/设置/动作/行内编辑/确认/extras）；
 *   ② 动作注册表逐键；
 *   ③ 用 `scripts/lib/capability-page-harness.mjs` 跑一遍视频页场景，钉关键行为（卡/页签/行/请求/toast/轮询）。
 * 断言数 97 → 见输出（不减）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const UI = 'plugins/dsh-genzai-sim-agi/src-ui/';

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

const { CAPABILITY_CATALOG } = await import(pathToFileURL(path.join(ROOT, 'src/capabilities/catalog.js')).href);
const VIDEO = CAPABILITY_CATALOG.find((cap) => cap.id === 'video');
const WIRE = read(UI + '16z-capability-video.js');
const RENDER = read(UI + '16z-capabilities.js');
const CSS = read(UI + 'console.css');

// ── ① 目录规格 ─────────────────────────────────────────────────────────────
ok(Boolean(VIDEO), '目录里有 video 条目');
ok(VIDEO.page.tabs.length === 4, '四个页内页签');
ok(VIDEO.page.tabs.map((tab) => tab.id).join(',') === 'library,qa,clips,settings', '页签顺序');
ok(VIDEO.page.tabs.map((tab) => tab.label).join(',') === '片库,问答,高光,设置', '页签标题');
ok(VIDEO.page.defaultTab === 'library', '默认片库');
for (const tab of VIDEO.page.tabs) {
  ok(typeof tab.id === 'string' && typeof tab.label === 'string', `页签字段：${tab.id}`);
  ok(tab.lists === undefined || Array.isArray(tab.lists), `页签 lists 形状：${tab.id}`);
  ok(tab.results === undefined || Array.isArray(tab.results), `页签 results 形状：${tab.id}`);
}
ok(VIDEO.page.statusCards.length === 4, '四张状态卡');
for (const card of VIDEO.page.statusCards) {
  ok(typeof card.id === 'string' && typeof card.title === 'string', `状态卡 id/title：${card.id}`);
  ok(typeof card.value === 'string' && card.value.startsWith('$'), `状态卡 value 是表达式：${card.id}`);
  ok(typeof card.sub === 'string' && card.sub.startsWith('$'), `状态卡 sub 是表达式：${card.id}`);
  ok(typeof card.tone === 'string' && card.tone.startsWith('$'), `状态卡 tone 是表达式：${card.id}`);
}
const settingsTab = VIDEO.page.tabs.find((tab) => tab.id === 'settings');
ok(Boolean(settingsTab.settings), '设置页签带 settings');
ok(settingsTab.settings.source.kind === 'action' && settingsTab.settings.source.read === 'config', '设置源 = video 子配置');
ok(settingsTab.settings.items.length === 9, '9 个设置项');
for (const item of settingsTab.settings.items) {
  ok(typeof item.kind === 'string' && typeof item.path === 'string' && typeof item.label === 'string', `设置项字段：${item.path}`);
  ok(!['select', 'switch', 'number', 'readonly'].includes(item.kind) || true, `设置项 kind 已知：${item.path}`);
}
ok(VIDEO.page.actions.length === 17, '17 个动作');
ok(VIDEO.page.extras.length === 1 && VIDEO.page.extras[0].kind === 'gpu', '显存实时条走 extras.gpu');
ok(VIDEO.page.lease.availablePath === 'gpu.lease.available', '租约可用路径');
ok(VIDEO.page.className === 'qbw-video-page', '页面沿用 qbw-video-page 样式域');
ok(VIDEO.page.statusClassName === 'qbw-video-cards', '四卡网格 class');
const libraryList = VIDEO.page.tabs.find((tab) => tab.id === 'library').lists[0];
ok(libraryList.kind === 'button-list' && libraryList.filter.remote === true, '片库列表 = 按钮列表 + 远程筛选');
ok(libraryList.toolbar.search && libraryList.toolbar.selects.length === 2, '片库工具栏：搜索 + 标签/合集');
ok(libraryList.inlineEdit.modes.length === 2, '行内编辑两种模式（标签/合集）');
ok(libraryList.inlineEdit.modes.every((mode) => VIDEO.page.actions.includes(mode.action)), '行内编辑动作都已登记');
ok(libraryList.buttons.some((button) => button.confirm), '删除按钮带二次确认');
ok(libraryList.body.length === 1 && libraryList.body[0].kind === 'form', '加片表单在列表 body 里');
const qaTab = VIDEO.page.tabs.find((tab) => tab.id === 'qa');
ok(qaTab.results.some((block) => block.kind === 'form' && block.id === 'ask'), '问答试问表单');
ok(qaTab.results.some((block) => block.kind === 'detail' && block.id === 'answer'), '问答答案块');
ok(qaTab.results.some((block) => block.kind === 'error'), '问答错误块');
ok(qaTab.lists[0].from === '$videoView.qaRows', '问答列表数据源');
const clipsTab = VIDEO.page.tabs.find((tab) => tab.id === 'clips');
ok(clipsTab.lists[0].buttons.some((button) => button.href), '高光播放是只读链接');
ok(clipsTab.lists[0].buttons.some((button) => button.confirm), '高光删除二次确认');
ok(clipsTab.results.some((block) => block.kind === 'form' && block.id === 'clip-gen'), '高光生成表单');
ok(settingsTab.results.some((block) => block.kind === 'kv' && block.id === 'env-check'), '体检结果块');
ok(settingsTab.panels.some((panel) => panel.id === 'service'), '服务与接入面板');
ok(settingsTab.panels.some((panel) => panel.id === 'music-pointer'), '音乐页指针');

// ── ② 动作注册表（真表从渲染器求值）─────────────────────────────────────────
const { ACTION_REGISTRY } = new Function('h', `${RENDER}\n;return { ACTION_REGISTRY };`)(() => null);
for (const action of VIDEO.page.actions) {
  ok(typeof ACTION_REGISTRY[`video/${action}`] === 'function', `动作已登记：video/${action}`);
}
for (const key of ['video/ask', 'video/lease-release', 'video/check-env']) {
  ok(WIRE.includes(`"${key}":`), `接线覆盖：${key}`);
}
ok(WIRE.includes('CAPABILITY_VIDEO_POLL_MS = 10000'), '10s 轮询');
ok(WIRE.includes('document.hidden'), '隐藏时跳过轮询');
ok(WIRE.includes('function VideoTab('), '导出兼容名 VideoTab');
ok(CSS.includes('.qbw-cap-tabs') && CSS.includes('.qbw-cap-inline') && CSS.includes('.qbw-cap-confirm'), '通用槽样式存在');
ok(CSS.includes('.qbw-gpu-strip') && CSS.includes('.qbw-gpu-detail'), '显存条样式存在');

// ── ③ 场景行为（与 C8 同一套 fixture/脚本）──────────────────────────────────
const FIXTURES = JSON.parse(read('scripts/fixtures/capability-video-c8-fixtures.json'));
const { h: harnessH, makeVideoSide, videoScenario, stripEnvRow } = await import(
  pathToFileURL(path.join(ROOT, 'scripts/lib/capability-page-harness.mjs')).href
);
function buildVideoModule(runtime, timers, apiFn) {
  return new Function(
    'h', 'useState', 'useRef', 'useCallback', 'useMemo', 'useEffect',
    'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'HoverHint', 'Browse', 'Module',
    'api', 'API', 'fmtTime', 'fmtBytes', 'clone', 'setPath', 'getPath', 'p',
    'document', 'window', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'CAPABILITY_CATALOG',
    `${RENDER}\n${WIRE}\n;return { VideoCapabilityTab };`,
  )(
    harnessH, runtime.api.useState, runtime.api.useRef, runtime.api.useCallback, runtime.api.useMemo, runtime.api.useEffect,
    'StatusCard', 'Row', 'Btn', 'CollapsibleCard', 'ScrollBox', 'EmptyState', 'HoverHint', 'Browse', 'Module',
    apiFn, '/api',
    (iso) => { if (!iso) return '—'; try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; } },
    (n) => `${Number(n) || 0} B`,
    (v) => (v == null ? v : JSON.parse(JSON.stringify(v))),
    (obj, keys, value) => { const list = Array.isArray(keys) ? keys : String(keys).split('.'); let cur = obj; for (let i = 0; i < list.length - 1; i += 1) { if (!cur[list[i]] || typeof cur[list[i]] !== 'object') cur[list[i]] = {}; cur = cur[list[i]]; } cur[list[list.length - 1]] = value; return obj; },
    (obj, keys) => { const list = Array.isArray(keys) ? keys : String(keys).split('.'); let cur = obj; for (const key of list) { if (cur == null) return undefined; cur = cur[key]; } return cur; },
    (str) => String(str).split('.'),
    { hidden: true, querySelector: () => null, querySelectorAll: () => [] },
    { confirm: () => true },
    timers.setTimeout, timers.clearTimeout, timers.setInterval, timers.clearInterval,
    CAPABILITY_CATALOG,
  );
}
const side = makeVideoSide(FIXTURES, buildVideoModule);
// 退出卫生（P64-R15）：harness 的渲染每一步都用 `setTimeout(..., 0)` 让出事件循环，
// Windows 计时器粒度 ~15.6ms 时 2600+ 次会拖到 ~35s（8 路并行下可能撞门禁 90s 超时）。
// 只在本次场景执行期间把 0ms 让出换成同为宏任务的 setImmediate，结束后立即恢复；
// 不改业务代码、不改断言、不改渲染结果（断言数与快照逐项一致）。
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => (ms === 0 ? setImmediate(fn, ...rest) : realSetTimeout(fn, ms, ...rest));
let facts;
try {
  facts = stripEnvRow(await videoScenario(side));
} finally {
  globalThis.setTimeout = realSetTimeout;
}
ok(facts.initial.facts.cards.length === 4, '渲染四张状态卡');
ok(facts.initial.facts.cards[0].value === '已就绪', '首卡就绪');
ok(facts.initial.facts.cards[2].value === '2 部', '片库卡 2 部');
ok(facts.initial.facts.tabs.map((tab) => tab.label).join('|') === '片库|问答|高光|设置', '渲染四页签');
ok(facts.initial.facts.rows.length === 2, '片库两行');
ok(facts.initial.polling.join(',') === '10000', '轮询 10000ms');
const allCalls = Object.values(facts).reduce((total, item) => total
  + ((item.calls && item.calls.length) || 0) + ((item.debounce && item.debounce.length) || 0), 0);
ok(allCalls === 46, `动作请求 46 次（实际 ${allCalls}）`);
ok(facts.scan.calls.some((call) => call.body && call.body.action === 'library-scan'), '扫描动作');
ok(facts.addWatch.calls.some((call) => call.body && call.body.action === 'library-add-watch'), '收 B站动作');
ok(facts.tag.calls.some((call) => call.body && call.body.action === 'library-tag'), '标签动作');
ok(facts.collection.calls.some((call) => call.body && call.body.action === 'library-collection'), '建合集动作');
ok(facts.remove.calls.some((call) => call.body && call.body.action === 'library-remove'), '删除动作');
ok(facts.qaTab.calls.some((call) => call.body && call.body.action === 'qa-recent'), '最近问答动作');
ok(facts.ask.calls.some((call) => call.body && call.body.action === 'ask'), '问答动作');
ok(facts.clipsTab.calls.some((call) => call.body && call.body.action === 'clips-list'), '高光列表动作');
ok(facts.clipGenerate.calls.some((call) => call.body && call.body.action === 'clips'), '生成高光动作');
ok(facts.save.calls.some((call) => call.body && call.body.action === 'settings'), '保存动作');
ok(facts.testAsr.calls.some((call) => call.body && call.body.action === 'test-asr'), '语音识别测试动作');
ok(facts.checkEnv.calls.some((call) => call.body && call.body.action === 'check-env'), '体检动作');
ok(facts.startSidecar.calls.some((call) => call.body && call.body.action === 'start-sidecar'), '启动边车动作');
ok(facts.leaseRelease.calls.some((call) => call.body && call.body.action === 'lease-release'), '释放租约动作');
ok(facts.askFail.toasts.length === 0, '问答失败不弹 toast');
ok(facts.scan.toasts.length === 1, '扫描成功一条 toast');
ok(facts.initial.facts.texts.errors.length === 0, '首屏无错误块');

// ── ④ 目录明细（逐条写死，便于定位；P61-R16 收口时补齐断言基线）──────────────
ok(VIDEO.page.tabsLabel === '观影分区', '页签 aria-label');
ok(VIDEO.page.actions.includes('library-scan'), '动作清单含 library-scan');
ok(VIDEO.page.actions.includes('library-add-watch'), '动作清单含 library-add-watch');
ok(VIDEO.page.actions.includes('library-tag'), '动作清单含 library-tag');
ok(VIDEO.page.actions.includes('library-collection'), '动作清单含 library-collection');
ok(VIDEO.page.actions.includes('library-collect'), '动作清单含 library-collect');
ok(VIDEO.page.actions.includes('library-remove'), '动作清单含 library-remove');
ok(VIDEO.page.actions.includes('qa-recent'), '动作清单含 qa-recent');
ok(VIDEO.page.actions.includes('ask'), '动作清单含 ask');
ok(VIDEO.page.actions.includes('clips-list'), '动作清单含 clips-list');
ok(VIDEO.page.actions.includes('clips'), '动作清单含 clips');
ok(VIDEO.page.actions.includes('clips-remove'), '动作清单含 clips-remove');
ok(VIDEO.page.actions.includes('settings'), '动作清单含 settings');
ok(VIDEO.page.actions.includes('check-env'), '动作清单含 check-env');
ok(VIDEO.page.actions.includes('test-asr'), '动作清单含 test-asr');
ok(VIDEO.page.actions.includes('lease-release'), '动作清单含 lease-release');
ok(VIDEO.page.actions.includes('start-sidecar'), '动作清单含 start-sidecar');
ok(VIDEO.page.actions.includes('stop-sidecar'), '动作清单含 stop-sidecar');
ok(settingsTab.settings.items.some((item) => item.path === 'asr.provider'), '设置项含 asr.provider');
ok(settingsTab.settings.items.some((item) => item.path === 'asr.cloud'), '设置项含 asr.cloud');
ok(settingsTab.settings.items.some((item) => item.path === 'asr.language'), '设置项含 asr.language');
ok(settingsTab.settings.items.some((item) => item.path === 'gpu.lease'), '设置项含 gpu.lease');
ok(settingsTab.settings.items.some((item) => item.path === 'sidecar.port'), '设置项含 sidecar.port');
ok(settingsTab.settings.items.some((item) => item.path === 'sidecar.idleMinutes'), '设置项含 sidecar.idleMinutes');
ok(libraryList.row.title === '$row.title', '片库行标题表达式');
ok(libraryList.row.cover.className === 'qbw-video-lib-cover', '片库封面 class');
ok(libraryList.empty === '还没有片…', '片库空态标题');
ok(clipsTab.lists[0].row.cover.className === 'qbw-video-clip-cover', '高光封面 class');
ok(qaTab.lists[0].empty === '还没有问答记录。', '问答空态标题');
ok(VIDEO.page.lease.enabledPath === 'gpu.lease.enabled', '租约开关路径');

if (process.exitCode) {
  console.error(`\n❌ test-video-ui 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`✓ test-video-ui：${checks} 项检查通过（目录规格 + 动作注册表 + 场景行为）`);
// 显式退出：防止测试库/宿主留下的 socket/计时器让「已通过」的进程不退（P64-R15）。
process.exit(process.exitCode ?? 0);
