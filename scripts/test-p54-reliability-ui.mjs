#!/usr/bin/env node
/**
 * 标签：gate（读源码 + 极小 React 运行时 mock 渲染；不启浏览器、不连 DSH、不写 data/）
 *
 * P54-R3：工作页命令表回收 + 开关页可靠性卡 + 交接看板。
 *
 * 钉住：
 *   · 命令表列（系统/单号/状态/有结果/心跳/年龄/操作）与「可收」判定（后端 reclaimable，不每行都显示）；
 *   · `reclaimed` 行有「已回收」徽标 + title（谁收/阈值/原 result 保留），不是失败色；
 *   · 「收」走 POST /subsystems action=reclaim，二次确认，COMMAND_ALREADY_RECLAIMED 中性提示；
 *   · 开关页可靠性块：今日 wait/被叫醒/超时/手动/最近一次、卡住状态、最近事件、收一下（recover-turn safe）；
 *   · TURN_NOT_STUCK / TURN_RECOVER_BUSY 给中性文案，不报红；
 *   · 交接看板四行（主循环/QQ/B站/画画）+ 字数「—」+ 去交接（main/paint/bili，QQ 不给）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLIENT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const workUi = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '16d-work.js'), 'utf8');
const overviewUi = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '07-overview.js'), 'utf8');
const workRoute = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'work.js'), 'utf8');
const overviewRoute = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'overview.js'), 'utf8');
const subsystemsRoute = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'subsystems.js'), 'utf8');

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

// ── 1) 源码契约 ────────────────────────────────────────────────────────────
ok(/const WORK_TABLE_COLUMNS = \["系统", "单号", "状态", "有结果", "心跳", "年龄", "操作"\]/.test(workUi),
  '命令表七列（系统/单号/状态/有结果/心跳/年龄/操作）');
ok(workUi.includes('WORK_TABLE_COLUMN_KEYS') && workUi.includes('qbw-work-table-head') && workUi.includes('qbw-work-table-row') && workUi.includes('qbw-work-table-actions'),
  '命令表固定七列 grid + 操作区不换行（1100 两行仍列对齐）');
ok(workUi.includes('function workAgeText') && workUi.includes('function workReclaimTitle'),
  '年龄与已回收 title 是独立纯函数');
ok(workUi.includes('已回收') && workUi.includes('workReclaimTitle(command)'), '已回收徽标 + title');
ok(/command\.reclaimable\s*\n?\s*\?/m.test(workUi) || workUi.includes('command.reclaimable'), '「收」只在 reclaimable 行出现');
ok(workUi.includes('action: "reclaim"') && workUi.includes('commandId: id'), '「收」走 action=reclaim（带 commandId）');
ok(workUi.includes('COMMAND_ALREADY_RECLAIMED') && workUi.includes('已回收过'), 'COMMAND_ALREADY_RECLAIMED 中性提示');
ok(workUi.includes('可收 ${reclaimableCount}') || workUi.includes('可收'), '命令表头显示可收数量');
ok(workUi.includes('没有活跃命令。') && workUi.includes('工作状态读取失败') && workUi.includes('读取工作状态…'),
  '命令表空/错/加载三态齐全');

ok(overviewUi.includes('可靠性') && overviewUi.includes('今日 wait'), '开关页可靠性块');
ok(overviewUi.includes('被叫醒') && overviewUi.includes('超时') && overviewUi.includes('手动'), '可靠性四项计数');
ok(overviewUi.includes('reliability') && overviewUi.includes('waitStats') && overviewUi.includes('turnInfo'), '读 status.reliability');
ok(overviewUi.includes('收一下') && overviewUi.includes('action: "recover-turn"') && overviewUi.includes('mode: "safe"'),
  '「收一下」走 recover-turn safe');
ok(overviewUi.includes('TURN_NOT_STUCK') && overviewUi.includes('TURN_RECOVER_BUSY'),
  'TURN_NOT_STUCK / TURN_RECOVER_BUSY 有专门中性文案');
ok(!/notify\(`✗ \$\{r\.error[^`]*TURN_NOT_STUCK/.test(overviewUi), '中性错误码不落进通用报红分支');
ok(overviewUi.includes('交接看板') && overviewUi.includes('handoffBoard') && overviewUi.includes('handoffRows'),
  '交接看板读后端 handoffBoard');
ok(overviewUi.includes('action: "handoff"') && overviewUi.includes('target: row.id'), '「去交接」走 action=handoff + target');
ok(overviewUi.includes('row.id === "qq"'), 'QQ 行不给「去交接」（需要具体会话 key）');
ok(overviewUi.includes('字数 —'), 'QQ/B站 没有字数 → 显示 —');

ok(overviewRoute.includes('handoffBoard') && overviewRoute.includes('buildHandoffBoard'),
  'GET /overview 返回 handoffBoard');
ok(workRoute.includes('reclaimDecision') && workRoute.includes('reclaimable'), '/work 用 reclaimDecision 算只读 reclaimable');
ok(workRoute.includes('lastHeartbeatAt'), '/work 暴露 lastHeartbeatAt（心跳列）');
ok(subsystemsRoute.includes("action === 'reclaim'") && subsystemsRoute.includes("action === 'recover-turn'"),
  '页面 POST /subsystems 支持 reclaim/recover-turn');
ok(subsystemsRoute.includes("action === 'handoff'") && subsystemsRoute.includes('patchDesiredHandoff'),
  '页面 POST /subsystems 支持 handoff（画画/B站排队）');
ok(subsystemsRoute.includes('reclaimStaleRunning') && subsystemsRoute.includes('maybeRecoverStuckTurn'),
  '页面动作复用 R2 同一批函数（不另写判定）');

// ── 2) 极小 React 运行时（与 test-ui-render 同思路）─────────────────────────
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
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) };
  },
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
  useMemo(fn, deps) {
    const ctx = currentCtx;
    const i = ctx.i++;
    const prev = ctx.hooks[i];
    const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps
      && list.length === prev.deps.length
      && list.every((value, j) => Object.is(value, prev.deps[j]));
    if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null };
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

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const VOID = new Set(['input', 'br', 'hr', 'img', 'meta', 'link']);
function render(node, key) {
  if (node == null || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return escapeHtml(node);
  if (Array.isArray(node)) return node.map((n, i) => render(n, `${key}.${i}`)).join('');
  if (!node || typeof node !== 'object') return '';
  const { type, props, children } = node;
  if (typeof type === 'function' && type.prototype?.isReactComponent) {
    const instance = new type({ ...props, children });
    return render(instance.render(), `${key}/class`);
  }
  if (typeof type === 'function') {
    const hooks = hookStore.get(key) ?? [];
    hookStore.set(key, hooks);
    const prev = currentCtx;
    currentCtx = { key, hooks, i: 0, effects: [] };
    let out;
    try {
      out = type({ ...props, children });
    } finally {
      const effects = currentCtx.effects;
      currentCtx = prev;
      effectQueue.push(...effects);
    }
    return render(out, `${key}/c`);
  }
  if (type === Fragment) return children.map((c, i) => render(c, `${key}.${i}`)).join('');
  const tag = String(type);
  const kids = children.length ? children : (props?.children != null ? [props.children] : []);
  const inner = kids.map((c, i) => render(c, `${key}.${i}`)).join('');
  // 只输出字符串/数字属性（className→class、title、aria-*、disabled）；style 这类对象跳过。
  const attrs = Object.entries(props ?? {})
    .filter(([name, value]) => name !== 'children' && (typeof value === 'string' || typeof value === 'number' || value === true))
    .map(([name, value]) => ` ${name === 'className' ? 'class' : name}="${escapeHtml(value === true ? 'true' : value)}"`)
    .join('');
  return VOID.has(tag) ? `<${tag}${attrs}/>` : `<${tag}${attrs}>${inner}</${tag}>`;
}
async function renderWithEffects(vnode) {
  let html = '';
  for (let pass = 0; pass < 4; pass += 1) {
    effectQueue.length = 0;
    dirty = false;
    html = render(vnode, 'root');
    for (const effect of effectQueue) {
      try { effect(); } catch (error) { errors.push(`effect 失败：${error.message}`); }
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!dirty) break;
  }
  return html;
}

// ── 3) 浏览器环境替身 + 夹具 ───────────────────────────────────────────────
const MIN = 60_000;
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const workFixture = {
  ok: true,
  status: { enabled: true, armed: true, running: false, phase: '', taskId: '', sessionId: '', error: '', pendingCommands: 1, model: '', effort: '', startedAt: 0 },
  paths: { workRoot: 'D:/x/_work', taskRoot: 'D:/x/_work/tasks', commands: 'D:/x/subsystems/commands.json' },
  counts: { active: 3, recent: 1, pendingGates: 0, archived: 0, allActive: 3 },
  readError: '',
  commands: [],
  // 夹具：两张活跃单 + 一张「已回收」单（真实数据里已回收单在「最近完成」，这里为了渲染徽标放进活跃列表）。
  allCommands: [
    {
      id: 'cmd-20261206-0001', target: 'qq', state: 'running', goal: '给主人发一条测试消息',
      level: 3, risk: 'R1', createdAt: iso(NOW - 50 * MIN), updatedAt: iso(NOW - 40 * MIN), lastHeartbeatAt: '',
      resultSummary: '已发出 1 条', resultOk: true, files: [], commands: [], gates: [], transitions: [],
      reclaimed: false, reclaimedAt: '', reclaimedBy: '', reclaimThresholdMs: 0, reclaimable: true,
    },
    {
      id: 'cmd-20261206-0002', target: 'main', state: 'running', goal: '整理最近一段回忆',
      level: 3, risk: 'R1', createdAt: iso(NOW - 90 * MIN), updatedAt: iso(NOW - 70 * MIN), lastHeartbeatAt: iso(NOW - 65 * MIN),
      resultSummary: '', resultOk: false, files: [], commands: [], gates: [], transitions: [],
      reclaimed: false, reclaimedAt: '', reclaimedBy: '', reclaimThresholdMs: 0, reclaimable: false,
    },
    {
      id: 'cmd-20261205-0009', target: 'work', state: 'done', goal: '跑完的旧活',
      level: 3, risk: 'R1', createdAt: iso(NOW - 200 * MIN), updatedAt: iso(NOW - 20 * MIN), lastHeartbeatAt: '',
      resultSummary: '做完了', resultOk: true, files: [], commands: [], gates: [], transitions: [],
      reclaimed: true, reclaimedAt: iso(NOW - 20 * MIN), reclaimedBy: 'auto', reclaimThresholdMs: 1800000, reclaimable: false,
    },
  ],
  recent: [],
  backups: [],
  reliability: {
    commands: { running: 2, reclaimable: 1, reclaimed24h: 1, enabled: true, thresholdsMs: { qq: 1800000 } },
    turn: { active: false, waiting: false, phase: 'sleeping', sinceMs: 0, lastProgressMs: 900000, stuck: false, thresholdMs: 660000, episodeAt: 0 },
    wait: { day: '2026-12-06', calls: 11, wakes: 9, timeouts: 2, errors: 0, manualWakes: 3, lastWakeSource: 'manual', lastWaitMs: 4210 },
    recentEvents: [{ at: iso(NOW - 10 * MIN), kind: 'command-reclaimed', summary: 'cmd-20261205-0009 qq 空闲 40 分钟' }],
  },
};
const overviewFixture = {
  bridge: { running: true, port: 3100 }, bili: {}, scheduler: { running: true }, launch: {}, mode: {}, memoryV2: {},
  orchestrator: { enabled: true, ready: true },
  subsystems: {
    ok: true,
    switches: { main: true, qq: true, bili: false, work: true, paint: false },
    main: { running: true, contextTokens: 150000, contextBudgetTokens: 300000, turnStartedAt: NOW - 8 * MIN },
    work: {}, bili: {}, paint: {}, qq: {},
    reliability: workFixture.reliability,
  },
  context: { days: 7, categories: { main: { sessions: 36, avgTurns: 19.6, handoffs: 2, currentTokens: 150000, budgetTokens: 300000, forceTokens: 350000 }, qq: { sessions: 5 } } },
  handoffBoard: {
    generatedAt: NOW,
    rows: [
      { id: 'main', label: '主循环', icon: '◉', at: iso(NOW - 60 * MIN), atMs: NOW - 60 * MIN, chars: 321, sessionPrefix: 'genzai-main-…', status: '成功', tone: 'ok' },
      { id: 'qq', label: 'QQ', icon: '◍', at: iso(NOW - 15 * MIN), atMs: NOW - 15 * MIN, chars: null, sessionPrefix: 'private:1234…', status: '已换', tone: 'ok' },
      { id: 'bili', label: 'B站', icon: '▶', at: iso(NOW - 20 * MIN), atMs: NOW - 20 * MIN, chars: null, sessionPrefix: 'genzai-bili-…', status: '已记录', tone: '' },
      { id: 'paint', label: '画画', icon: '✎', at: iso(NOW - 30 * MIN), atMs: NOW - 30 * MIN, chars: 88, sessionPrefix: 'genzai-paint…', status: '成功', tone: 'ok' },
    ],
  },
};
const okJson = (data) => async () => ({ ok: true, status: 200, json: async () => data });
let workFails = false;
let workEmpty = false;
const fetchStub = async (url) => {
  const u = String(url);
  if (u.includes('/work')) {
    if (workFails) {
      return { ok: false, status: 500, json: async () => ({ ok: false, code: 'WORK_STATUS', error: '读工作状态失败', hint: '看插件日志' }) };
    }
    if (workEmpty) {
      return okJson({ ...workFixture, allCommands: [], counts: { ...workFixture.counts, allActive: 0, active: 0 } })();
    }
    return okJson(workFixture)();
  }
  if (u.includes('/overview')) return okJson(overviewFixture)();
  return okJson({ ok: true })();
};

const documentStub = {
  getElementById: () => null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, addEventListener: () => {}, removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3923/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
const run = new Function(
  'window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  source,
);
run(
  windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' },
  windowStub.localStorage, fetchStub, { timeout: () => ({}) },
  { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval,
);
ok(Boolean(windowStub.__factory), '捕获到 ModuleLoader factory');
const pages = windowStub.__factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未预期的 require(${name})`);
}).__pages ?? {};
ok(typeof pages.WorkTab === 'function' && typeof pages.OverviewTab === 'function', '导出 WorkTab / OverviewTab');

const noop = () => {};
const common = { busy: '', setBusy: noop, toast: noop, reload: async () => {}, reloadLight: async () => {}, goTab: noop };

// ── 4) 工作页 mock 渲染 ────────────────────────────────────────────────────
hookStore.clear();
const workHtml = await renderWithEffects(React.createElement(pages.WorkTab, { ...common, qq: {}, setQq: noop }));
ok(!errors.length, '工作页渲染无 effect 异常', errors.slice(0, 2).join('；'));
ok(workHtml.includes('命令表（全部系统）'), '渲染出命令表');
ok(workHtml.includes('可收 1'), '表头显示「可收 1」');
for (const label of ['系统', '单号', '状态', '有结果', '心跳', '年龄', '操作']) {
  ok(workHtml.includes(`>${label}<`), `命令表列头：${label}`);
}
ok(workHtml.includes('cmd-20261206-0001') && workHtml.includes('cmd-20261206-0002'), '渲染两张活跃单');
ok(workHtml.includes('>收<') && (workHtml.match(/>收</g) || []).length === 1, '只有 reclaimable 的行有「收」');
ok(workHtml.includes('>取消<'), '每行保留「取消」');
ok(workHtml.includes('已回收'), '已回收徽标渲染');
ok(/已回收（自动 · 阈值 30 分钟/.test(workHtml), '已回收 title 写谁收的/阈值', workHtml.match(/已回收（[^<]*/)?.[0] || '');
ok(workHtml.includes('阈值 30 分钟') && workHtml.includes('原 result/summary 保留'), '已回收 title 说明原文保留/不是失败');
ok(workHtml.includes('结果 有') && workHtml.includes('结果 —'), '有结果列区分 有/—');
const hbTime = new Date(iso(NOW - 65 * MIN)).toLocaleString('zh-CN', { hour12: false });
ok(workHtml.includes('心跳 —') && workHtml.includes(`心跳 ${hbTime}`), '心跳列区分 —/时间');
ok(workHtml.includes('年龄 50 分钟') && workHtml.includes('年龄 2 小时'), '年龄列人话（分钟/小时）');
ok(/class="qbw-badge ok"[^>]*>已回收</.test(workHtml), '已回收徽标用中性/成功色（不是失败色）');

// 空表 + 错误态
hookStore.clear();
workEmpty = true;
const emptyHtml = await renderWithEffects(React.createElement(pages.WorkTab, { ...common, qq: {}, setQq: noop }));
workEmpty = false;
ok(emptyHtml.includes('命令表（全部系统）') && emptyHtml.includes('没有活跃命令。'), '空表显示「没有活跃命令」');
hookStore.clear();
workFails = true;
const errHtml = await renderWithEffects(React.createElement(pages.WorkTab, { ...common, qq: {}, setQq: noop }));
workFails = false;
ok(errHtml.includes('工作状态读取失败') && errHtml.includes('重试'), '读取失败有三态之一（错误 + 重试）');

// ── 5) 开关页 mock 渲染 ────────────────────────────────────────────────────
hookStore.clear();
const overviewHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common, qq: { characterHome: { enabled: true } }, overview: overviewFixture,
}));
ok(!errors.length, '开关页渲染无 effect 异常', errors.slice(0, 2).join('；'));
ok(overviewHtml.includes('可靠性') && overviewHtml.includes('今日 wait 11 次'), '可靠性块 + wait 次数');
ok(overviewHtml.includes('被叫醒 9') && overviewHtml.includes('超时 2') && overviewHtml.includes('手动 3'), '被叫醒/超时/手动');
ok(overviewHtml.includes('最近一次 4.2 秒'), '最近一次 wait 用时（人话）');
ok(overviewHtml.includes('最近进展 15 分钟 前') || overviewHtml.includes('最近进展'), '最近进展');
ok(overviewHtml.includes('收一下'), '「收一下」按钮');
ok(overviewHtml.includes('空闲'), '回合状态文案（空闲）');
ok(overviewHtml.includes('交接看板') && overviewHtml.includes('主循环') && overviewHtml.includes('QQ') && overviewHtml.includes('B站') && overviewHtml.includes('画画'),
  '交接看板四行');
ok(overviewHtml.includes('字数 321') && (overviewHtml.match(/字数 —/g) || []).length >= 2, '有字数显示、没有字数显示 —');
ok(overviewHtml.includes('新会话 genzai-main-…') && overviewHtml.includes('新会话 private:1234…'), '新会话前缀');
ok(overviewHtml.includes('已换') && overviewHtml.includes('已记录') && overviewHtml.includes('成功'), '状态徽标：成功/已换/已记录');
ok((overviewHtml.match(/>去交接</g) || []).length === 3, '去交接 3 个按钮（main/B站/画画；QQ 不给）', String((overviewHtml.match(/>去交接</g) || []).length));
ok(overviewHtml.includes('空闲 40 分钟'), '最近事件显示回收记录');

// 卡住态：红色 + 卡住
hookStore.clear();
const stuckOverview = JSON.parse(JSON.stringify(overviewFixture));
stuckOverview.subsystems.reliability.turn = { active: true, waiting: false, phase: 'running', sinceMs: 0, lastProgressMs: 900000, stuck: true, thresholdMs: 720000, episodeAt: NOW - 60000 };
const stuckHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common, qq: { characterHome: { enabled: true } }, overview: stuckOverview,
}));
ok(stuckHtml.includes('卡住') && stuckHtml.includes('qbw-badge bad'), '卡住 → 红色徽标');
ok(stuckHtml.includes('阈值 12 分钟'), '卡住阈值显示');

// 加载态（overview 未到）：可靠性/交接看板保留占位，不报错
hookStore.clear();
const loadingHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common, qq: null, overview: undefined,
}));
ok(loadingHtml.includes('可靠性') && loadingHtml.includes('还没有交接记录。'), '加载态可靠性/看板占位');
ok(loadingHtml.includes('今日 wait 0 次'), '没有数据时计数为 0（不报红）');

if (process.exitCode) {
  console.error(`\n❌ test-p54-reliability-ui 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-p54-reliability-ui 通过（${checks} 项检查）`);
// client.js 里带 shell 心跳定时器；断言跑完直接退出，别让测试挂住。
process.exit(0);
