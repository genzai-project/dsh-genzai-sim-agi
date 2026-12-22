// B2 去脆化试点：UI 行为契约（不读 client.js 文案，直接渲染组件）。
//
// 覆盖：
//   · LimitReportCard（诊断页限额提醒卡）
//   · CompatModal（插件体检报告）
//   · AboutTab（首次更新/备份并覆盖、插件体检入口）
//   · OverviewTab（一键启动/停止全部/语音）
//   · Shell（顶栏五子系统胶囊）
//
// 这里用的是 test-ui-render.mjs 同款的极小 React 运行时；不打开浏览器、不发网络请求。
import fs from 'node:fs';
import path from 'node:path';

const CLIENT = path.resolve('plugins/dsh-genzai-sim-agi/lib/client.js');
const source = fs.readFileSync(CLIENT, 'utf8');

// ── 极小 React ────────────────────────────────────────────────────────────
const hookStore = new Map();
const effectQueue = [];
let currentCtx = null;
let dirty = false;
const React = {
  Fragment: Symbol('Fragment'),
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
  useMemo(fn) {
    const ctx = currentCtx;
    const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = fn();
    return ctx.hooks[i];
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
  const { type, props } = node;
  const children = Array.isArray(node.children) ? node.children : (node.children == null ? [] : [node.children]);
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
    try { out = type({ ...props, children }); }
    finally {
      const effects = currentCtx.effects;
      currentCtx = prev;
      effectQueue.push(...effects);
    }
    return render(out, `${key}/c`);
  }
  const tag = String(type);
  const kids = children.length ? children : (props?.children != null ? [props.children] : []);
  const inner = kids.map((c, i) => render(c, `${key}.${i}`)).join('');
  return VOID.has(tag) ? `<${tag}/>` : `<${tag}>${inner}</${tag}>`;
}
async function renderWithEffects(vnode) {
  // 每次顶层渲染用一套新 hook，避免不同页面的 hook 下标互相污染。
  hookStore.clear();
  let html = '';
  for (let pass = 0; pass < 4; pass += 1) {
    effectQueue.length = 0;
    dirty = false;
    html = render(vnode, 'root');
    for (const effect of effectQueue) {
      try { effect(); } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!dirty) break;
  }
  return html;
}

// ── 浏览器替身 + fetch 桩 ─────────────────────────────────────────────────
const styleTags = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3158/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
const okJson = (data) => async () => ({ ok: true, status: 200, json: async () => data });
const overviewFixture = {
  ok: true, version: 'test', privacyPolicyVersion: 3,
  bridge: { running: true, ok: true, port: 3100, pid: 42, snowluma: { connected: false, everConnected: true }, wakeGuard: { conversations: [] } },
  bili: { available: true, enabled: true, briefChars: 1200 },
  memory: { qqToBili: { enabled: true, chars: 100 } },
  memoryCard: { enabled: true, total: 42, percent: 12, level: 0 },
  scheduler: { running: true }, snowluma: { diagnosis: { hint: '' } }, platformStart: { qq: true, bili: true },
  updates: { pendingCount: 0, results: [], pending: [], lastApply: null }, launch: {}, alignment: { links: 0, candidates: 0 },
  mode: { effective: 'reserved2', allowGroups: 1, allowPrivate: 1 }, character: { id: 'c1', name: '小鲸鱼' },
  orchestrator: {
    enabled: true, ready: true, character: { id: 'c1', name: '小鲸鱼' },
    steps: [
      { id: 'read', order: 1, title: '读角色卡与记忆', detail: '先读角色卡与记忆索引' },
      { id: 'inner', order: 2, title: '读内心活动并更新', detail: '读内心并完成一次更新' },
      { id: 'act', order: 3, title: '按规划选技巧与平台', detail: '按重要度选技巧和平台' },
      { id: 'remember', order: 4, title: '更新记忆', detail: '值得记住才更新' },
    ],
    platforms: [
      { id: 'qq', label: 'QQ 二代仿真', mode: 'tools', modeLabel: '指针 + home_* 工具', setupTab: 'qq', running: true, active: true },
      { id: 'bili', label: 'B站生物钟', mode: 'inline', modeLabel: '内联紧凑上下文 + bili.mjs', setupTab: 'bili', running: true, active: true },
      { id: 'pet', label: '桌宠', mode: 'inline', modeLabel: '内联紧凑上下文', setupTab: 'pet', running: false, active: false },
    ],
  },
};
const releaseFixture = (over = {}) => ({
  ok: true, kind: 'release-update', schemaVersion: 1, channel: 'stable',
  state: 'dev-workspace', code: 'UPDATE_DEV_WORKSPACE', error: '', hint: '开发工作区不自动更新：请用 git pull / 切换分支',
  install: { kind: 'git', evidence: 'dot-git', currentVersion: '1.31.0' }, currentVersion: '1.31.0',
  source: { configured: false, valid: true, type: 'none' }, checkedAt: null, available: null, progress: null,
  pending: null, lastResult: null, history: [], rollbackAvailable: false, rollbackTarget: '', canCheck: false, canUpdate: false,
  ...over,
});
let aboutRelease = releaseFixture();
const fetchStub = async (url) => {
  const u = String(url);
  if (u.includes('/config/defaults')) return okJson({ ok: true, qq: { sendDelayMs: 300 }, bili: { limits: {} }, unified: { memory: {} } })();
  if (u.includes('/config')) return okJson({
    ok: true,
    qq: { sendDelayMs: 300, social: {}, socialV2: { wake: {} }, allow: { groups: ['123'], private: ['456'] }, fishGuard: {}, dsh: {} },
    bili: { self: { mid: '1', name: '测试号' }, limits: {}, night: { windows: [] }, preferences: { like: [], dislike: [] } },
    unified: { admin: { qq: '456' }, memory: { qqToBili: {} }, persona: {}, platforms: { start: {} } },
    stamps: { qq: 'a', bili: 'b', unified: 'c' },
  })();
  if (u.includes('/bootstrap')) return okJson({
    ok: true, errors: [],
    overview: overviewFixture,
    config: {
      ok: true,
      qq: { sendDelayMs: 300, social: {}, socialV2: { wake: {} }, allow: { groups: ['123'], private: ['456'] }, fishGuard: {}, dsh: {} },
      bili: { self: { mid: '1', name: '测试号' }, limits: {}, night: { windows: [] }, preferences: { like: [], dislike: [] } },
      unified: { admin: { qq: '456' }, memory: { qqToBili: {} }, persona: {}, platforms: { start: {} } },
      stamps: { qq: 'a', bili: 'b', unified: 'c' },
    },
    budget: { ok: true, limits: { total: { cny: 20 }, qq: {}, bili: {} }, usage: { qq: { cost: 1.2, tokens: 1200 }, bili: { cost: 0.3, tokens: 300 }, other: { cost: 0, tokens: 0 } }, ratios: { total: 0.075 }, blocked: {} },
    processes: { ok: true, rows: {}, autoStart: {}, counts: { running: 0, total: 4 } },
  })();
  if (u.includes('/overview')) return okJson(overviewFixture)();
  if (u.includes('/token-budget')) return okJson({ ok: true, limits: { total: { cny: 20 }, qq: {}, bili: {} }, usage: { qq: { cost: 1.2, tokens: 1200 }, bili: { cost: 0.3, tokens: 300 }, other: { cost: 0, tokens: 0 } }, ratios: { total: 0.075 }, blocked: {} })();
  if (u.includes('/gate-events')) return okJson({ ok: true, events: [] })();
  if (u.includes('/release-update')) return okJson(aboutRelease)();
  if (u.includes('/about')) return okJson({ ok: true, version: '1.31.0', license: 'Apache-2.0', copyright: 'The GENZAI Project Authors', changelog: { text: '# 更新日志\n\n## [1.31.0] - 2026-12-20\n- 夹具', truncated: false, totalLines: 4 }, history: { total: 1, entries: [{ version: '1.31.0', date: '2026-12-20', title: '夹具版本', items: ['夹具更新说明'] }] }, guides: [], docs: [{ name: 'ACKNOWLEDGEMENTS.md', title: 'ACKNOWLEDGEMENTS' }, { name: 'THIRD-PARTY.md', title: 'THIRD-PARTY' }], paths: { plugin: '…/plugin', root: '…/root' }, versionSource: 'package.json', developerMode: false })();
  if (u.includes('/updates')) return okJson({ ok: true, pendingCount: 0, results: [], lastApply: null })();
  return okJson({ ok: true })();
};

const run = new Function(
  'window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source,
);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' },
  windowStub.localStorage, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} },
  setTimeout, clearTimeout, setInterval, clearInterval);

const moduleExports = windowStub.__factory((name) => {
  if (name === 'react') return React;
  throw new Error(`未预期的 require(${name})`);
});
const pages = moduleExports.__pages ?? {};
const { LimitReportCard, CompatModal, QueueCard } = moduleExports.__test ?? {};
const noop = () => {};
const results = [];
const ok = (cond, message) => results.push([Boolean(cond), message]);

const limitEvent = {
  id: 'ev-limit', level: 'L1', gate: 'limit', event: 'SEND_RATE_LIMIT', ack: false,
  reason: { code: 'SEND_RATE_LIMIT', message: '发送频率超限：这个会话已发 21 条，上限 20 条' },
  recommendation: '去 QQ → 高级设置 → 发送与节奏 调高每分钟上限',
  evidence: { setting: 'socialV2.send.maxSendPerMinute', current: 21, limit: 20, path: 'QQ → 高级设置 → 发送与节奏', tab: 'qq' },
};
const limitHtml = await renderWithEffects(React.createElement(LimitReportCard, { events: [limitEvent], goTab: noop, onAck: noop, onMute: noop }));
for (const text of ['错误报告 / 限制提醒', '去改设置', '知道了（本限制提醒）', '永久不再显示', 'socialV2.send.maxSendPerMinute', '当前 21 / 上限 20']) {
  ok(limitHtml.includes(text), `LimitReportCard 缺少：${text}`);
}

const compatHtml = await renderWithEffects(React.createElement(CompatModal, {
  report: {
    ok: false, profile: { name: 'desktop' }, versions: { surfcore: '1.0.0', dsh: '0.2.2' }, scannedAt: '2026-11-11',
    coverage: { packages: 3, bundles: ['a', 'b'], toolsKnown: ['x'], unknownBundles: [{ name: 'mystery' }], unchecked: ['端口'] },
    issues: [{ code: 'COMPAT_TOOL_DENIED', title: '工具被拒绝', severity: 'blocker', confidence: 'confirmed', impact: '发不出去', recommendation: '移除或放行', evidence: { bundle: 'evil' } }],
  },
  error: null, onClose: noop, onRetry: noop, busy: '', toast: noop,
}));
for (const text of ['插件冲突体检', '工具被拒绝', 'COMPAT_TOOL_DENIED', '未枚举工具的插件', 'mystery', '建议：移除或放行']) {
  ok(compatHtml.includes(text), `CompatModal 缺少：${text}`);
}

const queueHtml = await renderWithEffects(React.createElement(QueueCard, {
  bridge: {
    queues: {
      prompt: [{ key: 'private:1', depth: 2, running: true, oldestAgeMs: 5000 }],
      retry: [{ key: 'group:2', depth: 1, running: false, oldestAgeMs: 12000 }],
      pendingWakeKeys: 1,
      outbox: { count: 2, flushing: true },
    },
  },
  telemetry: { recent: [{ durationMs: 33281, toolCalls: 26, turns: 1 }] },
  defaultOpen: true,
}));
for (const text of ['队列 / 延迟', 'private:1', '深度 2', '最老 5.0s', 'group:2', 'pending wake 1', 'outbox 2（补发中）', '最近一次回合：33.3s']) {
  ok(queueHtml.includes(text), `QueueCard 缺少：${text}`);
}

const common = {
  busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop,
  qq: null, bili: null, unified: null, budget: null, defaults: null,
  setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, setUnified: noop, setAdmin: noop, admin: {},
  dirty: false, onSave: noop, onAdminDiscardContext: noop, limits: null, onChange: noop,
  alertedToday: null, disabled: false, cfg: {}, set: noop, unifiedCfg: {}, withWatch: true,
};
const aboutBase = { ...common, overview: { ...overviewFixture, updates: { ...overviewFixture.updates, lastApply: null } } };
// P77-S11：About 接真实发行版更新状态机（/api/release-update），不再读旧 /updates 组件模型。
const renderAbout = async (over = {}, extra = {}) => {
  aboutRelease = releaseFixture(over);
  return renderWithEffects(React.createElement(pages.AboutTab, { ...aboutBase, ...extra }));
};
const aboutDev = await renderAbout();
ok(aboutDev.includes('版本与更新') && aboutDev.includes('项目与许可'), 'AboutTab 两栏：版本与更新 / 项目与许可');
ok(aboutDev.includes('开发工作区，不自动更新') && !aboutDev.includes('已是最新'), '开发工作区明确说明不自动更新，不显示「已是最新」');
ok(aboutDev.includes('更新记录') && aboutDev.includes('外观配色') && aboutDev.includes('高级参数（参数中心）') && aboutDev.includes('致谢与需自备'), 'AboutTab 下方统一卡片：更新记录 / 外观配色 / 高级参数 / 致谢与需自备');
ok(!aboutDev.includes('更新遇到问题？') && !aboutDev.includes('手动安装 zip') && !aboutDev.includes('组件明细') && !aboutDev.includes('自动检查更新') && !aboutDev.includes('首次更新（先备份）'), '旧组件列表/自动检查更新/手动 zip 收件箱/首次更新不再对最终用户展示');
const aboutUnconfigured = await renderAbout({ state: 'unconfigured', code: 'UPDATE_UNCONFIGURED', hint: '尚未配置官方发布源：当前无法检查更新，不代表已是最新', install: { kind: 'distribution', currentVersion: '1.31.0' }, currentVersion: '1.31.0', canCheck: true, canUpdate: false });
ok(aboutUnconfigured.includes('未配置发布源') && aboutUnconfigured.includes('不代表已是最新') && !aboutUnconfigured.includes('已是最新正式版'), '未配置发布源如实显示，不伪装「已是最新」');
const aboutAvailable = await renderAbout({
  state: 'available', code: 'UPDATE_AVAILABLE', hint: '有新版 v1.32.0 可下载', install: { kind: 'distribution', currentVersion: '1.31.0' }, currentVersion: '1.31.0', source: { configured: true, valid: true, type: 'manifest-url', official: true }, canCheck: true, canUpdate: true,
  available: { version: '1.32.0', minVersion: '1.0.0', channel: 'stable', notes: '更新说明夹具', publishedAt: '2026-12-20T07:10:00.000Z', size: 18089870, sha256: 'a'.repeat(64), assetName: 'genzai-1.32.0-win-x64.zip' },
});
ok(aboutAvailable.includes('发现新版本 v1.32.0') && aboutAvailable.includes('下载更新') && aboutAvailable.includes('a'.repeat(64)) && aboutAvailable.includes('17.3 MB'), 'available：显示版本/说明/大小/校验值/下载按钮');
const aboutStaged = await renderAbout({
  state: 'staged', code: 'UPDATE_PENDING_RESTART', hint: '新版本已下载、校验并暂存；完全退出 DSH 后由独立进程应用', install: { kind: 'distribution', currentVersion: '1.31.0' }, currentVersion: '1.31.0', source: { configured: true, valid: true, type: 'manifest-url', official: true }, canCheck: true, canUpdate: true,
  pending: { txn: 'txn-1', operation: 'update', from: '1.31.0', to: '1.32.0', stagedAt: '2026-12-20T07:10:00.000Z', needRestart: true }, progress: { phase: 'staged', received: 18089870, total: 18089870, percent: 100 },
});
ok(aboutStaged.includes('待完全退出 DSH 后生效') && aboutStaged.includes('取消待应用更新') && !aboutStaged.includes('更新已应用'), 'staged：提示完全退出 DSH 后生效，不谎称已生效');
const aboutError = await renderAbout({ state: 'error', code: 'UPDATE_NETWORK', error: '下载中断（网络断开/服务不可用）', hint: '检查网络后重试；暂存已丢弃，当前安装不变', install: { kind: 'distribution', currentVersion: '1.31.0' }, currentVersion: '1.31.0', source: { configured: true, valid: true, type: 'manifest-url', official: true }, canCheck: true, canUpdate: true });
ok(aboutError.includes('UPDATE_NETWORK') && aboutError.includes('下载中断') && aboutError.includes('当前安装不变') && !aboutError.includes('已是最新正式版'), 'error：卡内显示 code/error/hint，不显示「已是最新」');
const aboutRollbackFailed = await renderAbout({ state: 'rollback-failed', code: 'UPDATE_ROLLBACK_FAILED', error: '回滚未完成（夹具）', hint: '备份 rel-1 已保留，请手动恢复或重试回滚', install: { kind: 'distribution', currentVersion: '1.31.0' }, currentVersion: '1.31.0', source: { configured: true, valid: true, type: 'manifest-url', official: true }, canCheck: true, canUpdate: true, rollbackAvailable: true, rollbackTarget: 'rel-1', lastResult: { txn: 'rel-1', kind: 'rollback', status: 'rollback-failed', from: '1.32.0', to: '1.31.0', error: '回滚未完成（夹具）', hint: '备份 rel-1 已保留', backupId: 'rel-1', at: '2026-12-20T07:10:00.000Z' } });
ok(aboutRollbackFailed.includes('回滚未完成，备份已保留') && aboutRollbackFailed.includes('重试回滚') && aboutRollbackFailed.includes('rel-1'), 'rollback-failed：保留备份编号/重试回滚与下一步');
// P29-R4：参数中心深链要自动展开并按关键词定位。
const aboutParams = await renderAbout({}, { paramsIntent: { openParams: true, query: '单轮工具步数' }, onParamsIntentConsumed: noop });
ok(aboutParams.includes('单轮工具步数上限'), '参数中心深链没有按关键词定位');

const overviewHtml = await renderWithEffects(React.createElement(pages.OverviewTab, {
  ...common,
  qq: { characterHome: { enabled: true } },
  overview: overviewFixture,
}));
for (const text of ['进程启动', '启动所选', '停止所选', '角色之家上下文']) ok(overviewHtml.includes(text), `OverviewTab 缺少：${text}`);

const shellHtml = await renderWithEffects(React.createElement(pages.Shell));
// P48-R2：顶栏四胶囊换成五子系统胶囊；SnowLuma 健康移到开关页进程卡 / QQ 页。
  // 这个极简渲染器不输出属性，只能按标签/文本顺序断言：名字 + 今日用量（打开态才多一个「开」；关闭态不再显示「关」）。
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
for (const [name, usage] of [['主循环', '—'], ['QQ', '¥1.20'], ['B站', '¥0.30'], ['工作', '—'], ['画画', '—']]) {
  const re = new RegExp(`<i></i><span>${reEsc(name)}</span>(?:<span>开</span>)?<span>${reEsc(usage)}</span>`);
  ok(re.test(shellHtml), `Shell 顶栏胶囊缺少：${name} / 今日用量 ${usage}（关闭不再显示「关」）`);
}

const failed = results.filter(([pass]) => !pass);
for (const [, message] of failed) console.error(`❌ ${message}`);
console.log(`\n${results.length - failed.length}/${results.length} 项 UI 契约通过`);
process.exit(failed.length ? 1 : 0);
