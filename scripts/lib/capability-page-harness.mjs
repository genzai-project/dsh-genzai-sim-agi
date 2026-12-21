/**
 * @file scripts/lib/capability-page-harness.mjs
 * @role 能力页「数据进 → 结构出」的 Node 侧测具（P61-R16 从 _work/P61/G_c8-video.mjs 提炼）：
 *       极小 hooks 运行时 + fake timers + mock api + vnode 事实抽取 + 视频页场景脚本。
 * @exports createAsyncRuntime / createTimers / createVideoApi / extractFacts / renderFacts /
 *          videoScenario / VIDEO_FIXTURES / loadVideoModule
 * @note 只被 test-capability-render.mjs 与 test-p54-video-ui.mjs 使用；不连网、不读 data/、不启浏览器。
 */

export const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
export const isVNode = (node) => Boolean(node && typeof node === 'object' && node.type);
export const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
export const canon = (value) => norm(value).replace(/\s*·\s*/g, ' ');

export function nodeChildren(node) {
  if (!isVNode(node)) return [];
  const out = [...(node.children || [])];
  const actions = node.props ? node.props.actions : null;
  if (Array.isArray(actions)) out.push(...actions);
  else if (actions && typeof actions === 'object') out.push(actions);
  return out;
}

export function walk(node, visit) {
  if (node === null || node === undefined || node === false || node === true) return;
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return; }
  if (!isVNode(node)) return;
  visit(node);
  for (const child of nodeChildren(node)) walk(child, visit);
}

export function findAll(tree, type) {
  const out = [];
  walk(tree, (node) => { if (node.type === type) out.push(node); });
  return out;
}

export function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).filter(Boolean).join(' ');
  if (!isVNode(node)) return '';
  return nodeChildren(node).map(textOf).filter(Boolean).join(' ');
}

export function textWithoutButtons(node) {
  if (node === null || node === undefined || node === false || node === true) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textWithoutButtons).filter(Boolean).join(' ');
  if (!isVNode(node)) return '';
  if (node.type === 'Btn' || node.type === 'a') return '';
  return nodeChildren(node).map(textWithoutButtons).filter(Boolean).join(' ');
}

// ── 极小 hooks 运行时（deps 感知）────────────────────────────────────────────
export function createAsyncRuntime() {
  const stores = new Map();
  let ctx = null;
  let dirty = false;
  let effects = [];
  const api = {
    useState(init) {
      const index = ctx.i++;
      const store = ctx.store;
      if (!(index in store)) store[index] = typeof init === 'function' ? init() : init;
      return [store[index], (next) => {
        const value = typeof next === 'function' ? next(store[index]) : next;
        if (!Object.is(value, store[index])) { store[index] = value; dirty = true; }
      }];
    },
    useRef(init) {
      const index = ctx.i++;
      if (!(index in ctx.store)) ctx.store[index] = { current: init };
      return ctx.store[index];
    },
    useCallback(fn, deps) {
      const index = ctx.i++;
      const list = Array.isArray(deps) ? deps : null;
      const prev = ctx.store[index];
      const same = prev && list && prev.deps && list.length === prev.deps.length
        && list.every((value, offset) => Object.is(value, prev.deps[offset]));
      if (prev && (same || (!list && !prev.deps))) return prev.fn;
      ctx.store[index] = { fn, deps: list ? [...list] : null };
      return fn;
    },
    useMemo(fn, deps) {
      const index = ctx.i++;
      const list = Array.isArray(deps) ? deps : null;
      const prev = ctx.store[index];
      const same = prev && list && prev.deps && list.length === prev.deps.length
        && list.every((value, offset) => Object.is(value, prev.deps[offset]));
      if (prev && (same || (!list && !prev.deps))) return prev.value;
      ctx.store[index] = { value: fn(), deps: list ? [...list] : null };
      return ctx.store[index].value;
    },
    useEffect(fn, deps) {
      const index = ctx.i++;
      const list = Array.isArray(deps) ? deps : null;
      const prev = ctx.store[index];
      const same = prev && list && prev.deps && list.length === prev.deps.length
        && list.every((value, offset) => Object.is(value, prev.deps[offset]));
      if (prev && (same || (!list && !prev.deps))) return;
      ctx.store[index] = { deps: list ? [...list] : null };
      ctx.effects.push(fn);
    },
  };
  function renderNode(node, key) {
    if (node === null || node === undefined || node === false || node === true) return node;
    if (Array.isArray(node)) return node.map((child, index) => renderNode(child, `${key}.${index}`));
    if (typeof node !== 'object') return node;
    if (typeof node.type === 'function') {
      const hooks = stores.get(key) || [];
      stores.set(key, hooks);
      const previous = ctx;
      ctx = { i: 0, store: hooks, effects: [] };
      let out;
      try { out = node.type({ ...node.props, children: node.children }); }
      finally {
        const pending = ctx.effects;
        ctx = previous;
        effects.push(...pending);
      }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((child, index) => renderNode(child, `${key}.${index}`)) };
  }
  async function render(Component, props, key = 'root') {
    let tree = null;
    for (let pass = 0; pass < 60; pass += 1) {
      dirty = false;
      effects = [];
      tree = renderNode({ type: Component, props: props || {}, children: [] }, key);
      for (const effect of effects) {
        const result = effect();
        if (result && typeof result.then === 'function') await result;
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!dirty) break;
    }
    return tree;
  }
  return { api, render };
}

export function createTimers() {
  let seq = 0;
  const pending = new Map();
  const intervals = [];
  return {
    setTimeout(fn, ms) { seq += 1; pending.set(seq, { fn, ms }); return seq; },
    clearTimeout(id) { pending.delete(id); },
    setInterval(fn, ms) { seq += 1; intervals.push({ id: seq, fn, ms }); return seq; },
    clearInterval(id) {
      const index = intervals.findIndex((item) => item.id === id);
      if (index >= 0) intervals.splice(index, 1);
    },
    runAll() {
      const items = [...pending.entries()];
      pending.clear();
      for (const [, item] of items) item.fn();
      return items.map(([, item]) => item.ms);
    },
    intervals,
  };
}

// ── mock api（/video、/video/library）────────────────────────────────────────
export function createVideoApi(fixtures) {
  const state = {
    calls: [],
    status: JSON.parse(JSON.stringify(fixtures.status)),
    library: JSON.parse(JSON.stringify(fixtures.library)),
    qa: JSON.parse(JSON.stringify(fixtures.qa)),
    clips: JSON.parse(JSON.stringify(fixtures.clips)),
    failStatus: null,
    failLibrary: null,
    failQa: null,
    failClips: null,
    askResult: null,
    clipResult: null,
    clipListEmpty: false,
    libraryEmpty: false,
  };
  async function api(pathName, options = {}) {
    const method = String((options && options.method) || 'GET').toUpperCase();
    state.calls.push({
      method,
      path: pathName,
      ...(options && options.body ? { body: JSON.parse(JSON.stringify(options.body)) } : {}),
    });
    if (String(pathName).split('?')[0] === '/video/library') {
      if (state.failLibrary) throw state.failLibrary;
      if (state.libraryEmpty) return { ok: true, total: 0, items: [], collections: [] };
      return JSON.parse(JSON.stringify(state.library));
    }
    if (!String(pathName).startsWith('/video')) return { ok: true };
    if (method === 'GET') {
      if (state.failStatus) throw state.failStatus;
      return JSON.parse(JSON.stringify(state.status));
    }
    const body = (options && options.body) || {};
    switch (body.action) {
      case 'qa-recent':
        if (state.failQa) throw state.failQa;
        return JSON.parse(JSON.stringify(state.qa));
      case 'clips-list':
        if (state.failClips) throw state.failClips;
        if (state.clipListEmpty) return { ok: true, total: 0, clips: [] };
        return JSON.parse(JSON.stringify(state.clips));
      case 'ask':
        return state.askResult || {
          ok: true, answer: '先一句结论。[03:20] 证据。', citations: ['03:20'],
          usedFrames: 0, frames: 1, model: 'mock-model', ms: 9, cached: false,
        };
      case 'clips':
        return state.clipResult || { ok: true, clips: [{ id: 'clip-new-01' }], shortFilm: false, stats: { ms: 321 } };
      case 'settings':
        return {
          ok: true,
          config: { ...JSON.parse(JSON.stringify(state.status.config)), ...(body.settings || {}) },
          stamps: { unified: 'video-stamp-2' },
          hint: '下一次调用生效',
        };
      case 'test-asr': return { ok: true, provider: 'sensevoice', ms: 110, chars: 4, text: '你好世界' };
      case 'check-env': return { ok: true, install: state.status.service.install, hint: '核心就绪' };
      case 'lease-release': return { ok: true, hint: '已释放显存租约' };
      case 'start-sidecar': return { ok: true, hint: '边车已启动' };
      case 'stop-sidecar': return { ok: true, hint: '边车已停止' };
      case 'library-scan': return { ok: true, hint: '扫描完成' };
      case 'library-add-watch': return { ok: true };
      case 'library-tag': return { ok: true };
      case 'library-collection': return { ok: true };
      case 'library-collect': return { ok: true };
      case 'library-remove': return { ok: true };
      case 'clips-remove': return { ok: true, hint: '已移到回收站' };
      default: return { ok: true };
    }
  }
  return { api, state };
}

// ── 事实抽取 ────────────────────────────────────────────────────────────────
function controlOf(row) {
  const select = findAll(row, 'select')[0];
  if (select) return { kind: 'select', value: select.props.value, options: findAll(select, 'option').map(textOf) };
  const input = findAll(row, 'input')[0];
  if (!input) return { kind: 'none' };
  if (input.props.type === 'checkbox') return { kind: 'switch', checked: input.props.checked === true };
  if (input.props.type === 'number') return { kind: 'number', value: input.props.value, min: input.props.min, max: input.props.max };
  return { kind: 'text', value: input.props.value };
}
function isRowNode(node) {
  if (!isVNode(node) || node.type !== 'div') return false;
  const cls = String(node.props.className || '');
  return /(?:^|\s)qbw-item(?:\s|$)/.test(cls) || /qbw-video-clip(?:\s|$)/.test(cls);
}
export function rowsOf(tree) {
  const rows = [];
  walk(tree, (node) => {
    if (!isRowNode(node)) return;
    const text = canon(textWithoutButtons(node));
    if (!text || text.startsWith('谁能调用')) return;
    rows.push(text);
  });
  return rows;
}
export function extractFacts(tree) {
  return {
    cards: findAll(tree, 'StatusCard').map((card) => ({
      title: String(card.props.title ?? ''),
      value: String(card.props.value ?? ''),
      sub: canon(card.props.sub),
      tone: String(card.props.tone ?? ''),
      action: card.props.actions ? canon(textOf(card.props.actions)) : '',
    })),
    tabs: findAll(tree, 'button').filter((node) => node.props.role === 'tab')
      .map((node) => ({ label: canon(textOf(node)), selected: String(node.props['aria-selected'] ?? '') })),
    rows: rowsOf(tree),
    settings: findAll(tree, 'Row').map((row) => ({
      label: String(row.props.label ?? ''),
      hint: canon(row.props.hint),
      badge: canon(row.props.badge),
      ...controlOf(row),
    })),
    buttons: (() => {
      const seen = new Map();
      for (const node of findAll(tree, 'Btn')) {
        const label = canon(textOf(node));
        const disabled = node.props.disabled === true;
        seen.set(`${label}|${disabled}`, { label, disabled });
      }
      return [...seen.values()].sort((a, b) => (a.label === b.label
        ? String(a.disabled).localeCompare(String(b.disabled))
        : a.label.localeCompare(b.label)));
    })(),
    links: findAll(tree, 'a').map((node) => ({ label: canon(textOf(node)), href: String(node.props.href ?? '') })),
    images: findAll(tree, 'img').map((node) => String(node.props.src ?? '')),
    inputs: findAll(tree, 'input').map((node) => ({
      type: String(node.props.type || 'text'),
      value: node.props.value === undefined ? null : node.props.value,
      checked: node.props.checked === undefined ? null : node.props.checked === true,
      placeholder: String(node.props.placeholder ?? ''),
    })),
    selects: findAll(tree, 'select').map((node) => ({
      value: node.props.value === undefined ? null : node.props.value,
      options: findAll(node, 'option').map((option) => canon(textOf(option))),
    })),
    texts: (() => {
      const errors = [];
      const hints = [];
      walk(tree, (node) => {
        if (!isVNode(node)) return;
        if (node.props && typeof node.props.summary === 'string' && node.props.summary) hints.push(canon(node.props.summary));
        if (node.props && typeof node.props.note === 'string' && node.props.note) hints.push(canon(node.props.note));
        if (node.type !== 'div' && node.type !== 'span') return;
        const cls = String(node.props.className || '');
        const text = canon(textOf(node));
        if (!text) return;
        if (/(?:^|\s)qbw-err(?:\s|$)/.test(cls)) errors.push(text);
        else if (/(^|\s)(?:qbw-hint|qbw-badge)(\s|$)/.test(cls)) hints.push(text);
      });
      return {
        errors,
        hints: [...new Set(hints)]
          .filter((text) => !/^\d+\s*(?:部|段|条|项|首|个)$/.test(text))
          .filter((text) => !text.startsWith('谁能调用'))
          .filter((text) => !/^核心就绪 必需/.test(text))
          .sort(),
      };
    })(),
  };
}

// ── 场景脚本（同一份 fixture 跑视频页；旧实现对照见 _work/P61/G_c8-video.mjs）──
export function makeVideoSide(fixtures, module) {
  const runtime = createAsyncRuntime();
  const timers = createTimers();
  const apiState = createVideoApi(fixtures);
  const ui = module(runtime, timers, apiState.api);
  const toasts = [];
  const side = {
    timers,
    state: apiState.state,
    toasts,
    currentTree: null,
    get tree() { return side.currentTree; },
    async render() {
      side.currentTree = await runtime.render(ui.VideoCapabilityTab, {
        toast: (message) => toasts.push(message),
        goTab: () => {},
      }, 'video-page');
      return side.currentTree;
    },
    takeCalls() { return side.state.calls.splice(0); },
    async runDebounce() {
      const delays = timers.runAll();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await side.render();
      return delays;
    },
  };
  return side;
}

function clickByLabel(side, label) {
  const buttons = findAll(side.tree, 'Btn').filter((node) => canon(textOf(node)) === label);
  const links = findAll(side.tree, 'a').filter((node) => canon(textOf(node)) === label);
  const node = buttons[0] || links[0];
  if (!node) throw new Error(`找不到按钮「${label}」`);
  return node.props.onClick ? node.props.onClick() : null;
}
function clickRowButton(side, rowText, label) {
  const rows = [];
  walk(side.tree, (node) => { if (isRowNode(node)) rows.push(node); });
  const row = rows.find((node) => canon(textOf(node)).includes(rowText));
  if (!row) throw new Error(`找不到行「${rowText}」`);
  const button = findAll(row, 'Btn').find((node) => canon(textOf(node)) === label);
  if (!button) throw new Error(`行内找不到按钮「${label}」`);
  return button.props.onClick();
}
function clickTab(side, label) {
  const node = findAll(side.tree, 'button').find((item) => item.props.role === 'tab' && canon(textOf(item)) === label);
  if (!node) throw new Error(`找不到页签「${label}」`);
  return node.props.onClick();
}
function rowByLabel(side, label) {
  return findAll(side.tree, 'Row').find((node) => String(node.props.label ?? '') === label) || null;
}
function inputIn(side, placeholder) {
  const node = findAll(side.tree, 'input').find((item) => String(item.props.placeholder || '') === placeholder);
  if (!node) throw new Error(`找不到输入框 placeholder=${placeholder}`);
  return node;
}
function selectWithOption(side, optionText) {
  const node = findAll(side.tree, 'select')
    .find((item) => findAll(item, 'option').some((option) => canon(textOf(option)) === optionText));
  if (!node) throw new Error(`找不到含选项「${optionText}」的下拉`);
  return node;
}
async function confirmIfNeeded(side) {
  const node = findAll(side.tree, 'Btn').find((item) => item.props['data-cap-confirm-ok'] !== undefined);
  if (!node) throw new Error('二次确认没出现');
  await node.props.onClick();
  await side.render();
}

export async function videoScenario(side) {
  const out = {};
  await side.render();
  const mountedCalls = side.takeCalls();
  const debounceDelays = await side.runDebounce();
  out.initial = {
    calls: mountedCalls,
    debounce: debounceDelays,
    facts: extractFacts(side.tree),
    polling: side.timers.intervals.map((item) => item.ms),
  };

  await clickByLabel(side, '扫描本地视频');
  await side.render();
  out.scan = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  await inputIn(side, 'B站 BV 号，例如 BV1YheXzrEAw').props.onChange({ target: { value: 'BVbad' } });
  await side.render();
  await clickByLabel(side, '收进片库');
  await side.render();
  const badBv = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };
  await inputIn(side, 'B站 BV 号，例如 BV1YheXzrEAw').props.onChange({ target: { value: 'BV1YheXzrEAw' } });
  await side.render();
  await clickByLabel(side, '收进片库');
  await side.render();
  out.addWatch = { badBv, calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  await clickRowButton(side, 'A 片', '标签');
  await side.render();
  await inputIn(side, '标签，逗号分隔').props.onChange({ target: { value: ' ai歌，流行，ai歌 ' } });
  await side.render();
  await clickRowButton(side, 'A 片', '保存');
  await side.render();
  out.tag = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  await clickRowButton(side, 'A 片', '合集');
  await side.render();
  await inputIn(side, '合集名，例如 周末看').props.onChange({ target: { value: '周末看' } });
  await side.render();
  await clickRowButton(side, 'A 片', '保存');
  await side.render();
  out.collection = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  await clickRowButton(side, 'A 片', '删除到回收站');
  await side.render();
  await confirmIfNeeded(side);
  out.remove = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  await inputIn(side, '搜索标题/标签/笔记').props.onChange({ target: { value: 'A 片' } });
  await side.render();
  out.search = { calls: side.takeCalls(), debounce: await side.runDebounce() };
  await selectWithOption(side, '全部标签').props.onChange({ target: { value: 'AI歌' } });
  await side.render();
  out.filterTag = { calls: side.takeCalls(), debounce: await side.runDebounce() };
  await selectWithOption(side, '全部合集').props.onChange({ target: { value: '周末看' } });
  await side.render();
  out.filterCollection = { calls: side.takeCalls(), debounce: await side.runDebounce() };
  await clickByLabel(side, '刷新');
  await side.render();
  out.refreshLibrary = { calls: side.takeCalls() };

  await clickTab(side, '问答');
  await side.render();
  await side.runDebounce();
  out.qaTab = { calls: side.takeCalls(), facts: extractFacts(side.tree) };
  await clickByLabel(side, '发送问题');
  await side.render();
  out.askEmpty = { calls: side.takeCalls(), toasts: side.toasts.splice(0), facts: extractFacts(side.tree) };
  await inputIn(side, '片源：BV 号或本地文件名').props.onChange({ target: { value: 'BV1YheXzrEAw' } });
  await side.render();
  await inputIn(side, '问题：第 3 分钟为什么好笑？').props.onChange({ target: { value: '第 3 分钟为什么好笑' } });
  await side.render();
  await clickByLabel(side, '发送问题');
  await side.render();
  out.ask = { calls: side.takeCalls(), toasts: side.toasts.splice(0), facts: extractFacts(side.tree) };

  side.state.askResult = { ok: false, code: 'VIDEO_ASK', error: '问答失败', hint: '重试一次' };
  await clickByLabel(side, '发送问题');
  await side.render();
  out.askFail = { calls: side.takeCalls(), toasts: side.toasts.splice(0), facts: extractFacts(side.tree) };
  side.state.askResult = null;

  await clickTab(side, '高光');
  await side.render();
  out.clipsTab = { calls: side.takeCalls(), facts: extractFacts(side.tree) };
  await clickByLabel(side, '生成高光');
  await side.render();
  out.clipEmptySource = { calls: side.takeCalls(), toasts: side.toasts.splice(0), facts: extractFacts(side.tree) };
  const clipSelect = findAll(side.tree, 'select')
    .find((item) => findAll(item, 'option').some((option) => textOf(option) === 'A 片'));
  if (!clipSelect) throw new Error('高光生成下拉没有本地片');
  await clipSelect.props.onChange({ target: { value: 'videos/a.mp4' } });
  await side.render();
  await clickByLabel(side, '生成高光');
  await side.render();
  out.clipGenerate = { calls: side.takeCalls(), toasts: side.toasts.splice(0), facts: extractFacts(side.tree) };
  await clickRowButton(side, 'A 片', '删除到回收站');
  await side.render();
  await confirmIfNeeded(side);
  out.clipRemove = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  await clickTab(side, '设置');
  await side.render();
  out.settingsTab = { calls: side.takeCalls(), facts: extractFacts(side.tree) };
  const idleRow = rowByLabel(side, '空闲自动停（分钟）');
  await findAll(idleRow, 'input')[0].props.onChange({ target: { value: '20' } });
  await side.render();
  await clickByLabel(side, '保存');
  await side.render();
  out.save = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };
  await clickByLabel(side, '测说话识别');
  await side.render();
  out.testAsr = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };
  await clickByLabel(side, '重新体检');
  await side.render();
  out.checkEnv = { calls: side.takeCalls(), toasts: side.toasts.splice(0), facts: extractFacts(side.tree) };
  await clickByLabel(side, '启动本地转写服务');
  await side.render();
  out.startSidecar = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };
  await clickByLabel(side, '停止本地转写服务');
  await side.render();
  out.stopSidecar = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };
  await clickByLabel(side, '刷新状态');
  await side.render();
  out.refreshStatus = { calls: side.takeCalls() };

  const gpuMain = findAll(side.tree, 'button')
    .find((node) => String(node.props.className || '').includes('qbw-gpu-main'));
  if (gpuMain) {
    await gpuMain.props.onClick();
    await side.render();
  }
  const detail = findAll(side.tree, 'div')
    .find((node) => String(node.props.className || '').includes('qbw-gpu-detail'));
  out.gpuDetail = { text: detail ? canon(textOf(detail)) : '' };
  await clickByLabel(side, '释放租约');
  await side.render();
  out.leaseRelease = { calls: side.takeCalls(), toasts: side.toasts.splice(0) };

  side.state.failStatus = Object.assign(new Error('读不到视频服务状态'), { code: 'VIDEO_STATUS' });
  await side.render();
  out.statusError = { facts: extractFacts(side.tree), toasts: side.toasts.splice(0) };
  side.state.failStatus = null;
  return out;
}

export function stripEnvRow(factsObj) {
  const clone = JSON.parse(JSON.stringify(factsObj));
  for (const item of Object.values(clone)) {
    if (item && item.facts && Array.isArray(item.facts.rows)) {
      item.facts.rows = item.facts.rows.filter((row) => !row.startsWith('环境体检结果'));
      if (item.facts.texts && Array.isArray(item.facts.texts.hints)) {
        item.facts.texts.hints = item.facts.texts.hints.filter((text) => !text.includes('环境体检结果'));
      }
    }
  }
  return clone;
}
