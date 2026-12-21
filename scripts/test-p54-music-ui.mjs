#!/usr/bin/env node
/**
 * 标签：gate（读源码 + 极小 React 运行时 mock 渲染；不启浏览器、不连 DSH、不写 data/）
 *
 * P54-R8：音乐独立页（4 状态卡 + 共用显存条 + 左曲库/最近听懂 + 右设置 + 底服务）。
 * 钉住：
 *   · 导航「技能」组 7 项（文字/视频/音乐/画画/工作/语音/扩展），音乐在视频后；
 *   · 4 卡（曲库/识曲/标签/深度听懂）+ 显存紧凑条（不是第 5 卡）；
 *   · 左 2/3 曲库（搜索/来源筛选/空态）+ 最近听懂；右 1/3 设置（tags/clap/identify/demucs/
 *     speakers/stream/language/deepListen/tts）；底「服务与接入」（数据根/旧根/迁移/边车/模型/谁能调用）；
 *   · R10 前深度听懂显示「未安装 / 可选」，开关只存配置；
 *   · 页面不显示 key/token；宿主未重启 404 中性兜底；1100 单列且 0 横向溢出（CSS 契约）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const CLIENT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const page = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '16z-capability-music.js'), 'utf8');
const capabilityRender = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '16z-capabilities.js'), 'utf8');
const catalog = fs.readFileSync(path.join(ROOT, 'src', 'capabilities', 'catalog.js'), 'utf8');
const videoPage = ['16z-capabilities.js', '16z-capability-video.js'].map((name) => fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', name), 'utf8')).join('\n') + '\n' + catalog;
// P60-R11：三项 NAV 从能力目录派生；P61-R9：05b 改成生成物，派生在 05c。
// 读取方式改成「求值一次拿运行时同一份 NAV」，断言语义不变。
const frontData = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '05b-capabilities.js'), 'utf8');
const frontHelpers = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '05c-capability-helpers.js'), 'utf8');
const frontNav = new Function(`${frontData}\n${frontHelpers}\n;return capabilityNavItems();`)();
const css = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', 'console.css'), 'utf8');
const route = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'music.js'), 'utf8');
const service = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'music-service.js'), 'utf8');
const config = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'music-config.js'), 'utf8');
const schema = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '05-schema.js'), 'utf8');

let checks = 0;
function ok(cond, label, extra = '') {
  checks += 1;
  if (cond) console.log(`✅ ${label}`);
  else { console.error(`❌ ${label} ${extra}`); process.exitCode = 1; }
}

// ── 1) 源码契约：能力目录 + 接线 + 通用渲染器 ───────────────────────────────
// P60-R14：音乐页从 16j 手写 JSX 迁到「目录 + CapabilityPage + 16z-music 接线」。
// 断言从“旧文件长什么样”改成“目录/接线是否仍覆盖同一批行为”（结构等价，不是放宽）。
for (const title of ['曲库', '识曲', '标签', '深度听懂']) ok(catalog.includes(`title: '${title}'`), `四状态卡：${title}`);
ok(capabilityRender.includes('className: "qbw-status-grid"'), '四卡复用 qbw-status-grid');
ok(!catalog.includes("title: '显存'"), '显存不占第 5 张卡');
ok(catalog.includes("id: 'library'") && catalog.includes("id: 'recent'"), '曲库/最近听懂两条列表');
ok(catalog.includes("id: 'tags'") && catalog.includes("id: 'deep'") && catalog.includes("id: 'service'"), '标签/深度/服务三个面板');
ok(catalog.includes("toolbar: entry(") && catalog.includes("placeholder: '搜索标题 / 来源 / 笔记'"), '曲库搜索');
ok(catalog.includes("entry({ value: '', label: '全部来源' })") && catalog.includes("label: 'B站'") && catalog.includes("label: '本地'"), '曲库来源筛选');
ok(catalog.includes("empty: '还没有曲…'") && catalog.includes('看过的音乐类视频会自动出现在这里'), '曲库空态');
ok(catalog.includes("label: '最近听懂'") && catalog.includes('还没有听懂笔记'), '最近听懂（有/无两态）');
for (const label of ['音乐标签', 'CLAP 语义标签', '听歌识曲', 'Demucs 人声分离', '标说话人', '流式听写', '语言', '深度听懂', '把听懂笔记念出来（交给发声）']) {
  ok(catalog.includes(label), `设置项：${label}`);
}
ok(page.includes('music/test-tags') && page.includes('music/test-clap') && page.includes('music/test-identify'), '测试动作注册三个');
ok(page.includes('settings') && page.includes('baseStamp'), '保存设置带 stamps');
ok(page.includes('setInterval') && page.includes('10000'), '10 秒静默刷新');
ok(page.includes('/video') && page.includes('lease-release'), '释放租约走共用 /video');
for (const label of ['音乐数据根', '旧数据根', '数据迁移', '标签缓存', '听懂笔记', '识曲缓存', 'CLAP 权重', 'fpcalc', '说话人模型', '谁能调用', '服务与接入']) {
  ok(page.includes(label) || catalog.includes(label), `底服务：${label}`);
}
ok(catalog.includes("path: 'preferLegacy'") && catalog.includes("label: '用旧根'") && catalog.includes("path: 'dataRoot'"), '数据根/回退开关可改');
ok(catalog.includes('已退回 CLAP') && catalog.includes('deepListen.status === "cooling"'), '深度听懂 OOM 显示已退回 CLAP');
ok(catalog.includes("badge: '按需'") && catalog.includes("path: 'deepListen.enabled'"), '深度听懂可选 + 开关');
ok(page.includes('capabilityMusicTagRows') && page.includes('"情绪"') && page.includes('"乐器"'), '标签卡四组 top3 结构');
ok(page.includes('deep-start') && page.includes('deep-stop'), '深度听懂启动/停止按钮接 /music');
ok(page.includes('music/speak') && catalog.includes("label: '念最近一条'"), '念最近一条按钮接 /music speak');
ok(page.includes('musicAudioSrc') && capabilityRender.includes('qbw-music-audio'), '念笔记试听走 /music/media');
ok(page.includes('deep.modelDir') && page.includes('Qwen2-Audio'), '服务卡显示 Qwen2-Audio 模型路径/未安装');
ok(page.includes('transformers 原生') && page.includes('clap.kind === "native"'), 'CLAP 状态按 native/laion 真实区分');
ok(page.includes('586MB') || catalog.includes('586MB'), 'CLAP 未就绪显示 native 安装命令/大小');
ok(catalog.includes('home_music') || page.includes('home_music'), '服务卡说明 home_music 只给 main/bili');
ok(catalog.includes('默认开') && catalog.includes('按需'), '深度听懂/TTS 默认开但按需加载文案');
ok(page.includes('流式模型') && page.includes('TTS 缓存'), '服务卡显示流式模型/TTS 缓存');
ok(!page.includes('GENZAI_ACOUSTID_KEY') && !page.includes('GENZAI_ASR_KEY'), '页面源码不含密钥引用名');
ok(!page.includes('localStorage') && !page.includes('dangerouslySetInnerHTML'), '不写 localStorage/不注入 HTML');
ok(!/fetch\(/.test(page.replace(/api\(/g, '')), '页面只走 api()，不自己 fetch');

// P76-S8：导航 7 项显示名（文字/观影/听音/画画/桌宠/工作/发声）；内部 id/顺序不变，旧「扩展」退场。
// 前三项由能力目录派生（05c），按运行时数据核对；其余仍是 17-app 里的字面量。
const app = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '17-app.js'), 'utf8');
for (const [id, label] of [['text', '文字'], ['video', '观影'], ['music', '听音']]) {
  const item = frontNav.find((entry) => entry[0] === id);
  ok(item && item[1] === label, `导航项：${id}/${label}`);
}
for (const item of ['["paint", "画画"', '["pet", "桌宠"', '["work", "工作"', '["voice", "发声"']) {
  ok(app.includes(item), `导航项：${item}`);
}
ok(!app.includes('["extensions", "扩展"') && !app.includes('ExtensionsTab'), '旧「扩展」页已退场');
const musicIndex = frontNav.findIndex((entry) => entry[0] === 'music');
const videoIndex = frontNav.findIndex((entry) => entry[0] === 'video');
ok(musicIndex > videoIndex && musicIndex >= 0, '听音页顺序仍在观影页后（内部 id 不变）');
ok(app.includes('if (tab === "music") return h(MusicTab'), 'Shell 渲染 MusicTab');
ok(videoPage.includes('都在「听音」页设置和查看') && videoPage.includes("tab: 'music'"), '观影页有去「听音」页的设置指针');
ok(!videoPage.includes('switchRow("music.'), '视频页不再渲染音乐开关');
ok(!videoPage.includes('runTest("test-music"'), '视频页不再有音乐测试');

// 路由/服务/config 契约。
ok(route.includes("'settings'") && route.includes("'test-tags'") && route.includes("'test-identify'") && route.includes("'test-clap'"), '路由动作');
ok(route.includes('MUSIC_ACTION') && route.includes('MUSIC_BODY') && route.includes('MUSIC_METHOD'), '路由错误码');
ok(service.includes('musicRootInfo') && service.includes('musicNotesFile') && service.includes('musicAcoustidCacheFile'), '服务复用音乐路径');
ok(service.includes('sharedStatus') && service.includes('testMusic'), '服务复用 video-service');
ok(config.includes('DEFAULT_MUSIC') && config.includes('musicRootFor') && config.includes('readMusicConfig'), 'config 默认值/回退/数据根');
ok(schema.includes('const MUSIC_FIELDS') && schema.includes('group: "音乐"'), '参数中心收录 music.*');
ok(css.includes('.qbw-v3 .qbw-v3-capability-lists{display:grid'), '能力页列表网格 CSS');
ok(css.includes('.qbw-music-page .qbw-music-row') && css.includes('.qbw-music-page .qbw-music-service-row'), '曲库/服务行 CSS（旧选择器保留给兼容样式）');
ok(/@media\(max-width:1180px\)\{\.qbw-v3 \.qbw-v3-capability-lists\{grid-template-columns:minmax\(0,1fr\)\}/.test(css), '1100 单列');
ok(css.includes('scrollbar-gutter:stable') && css.includes('min-height:57px'), '滚动条槽位/顶栏高度');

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
  const attrs = Object.entries(props ?? {})
    .filter(([name, value]) => name !== 'children' && (typeof value === 'string' || typeof value === 'number' || value === true))
    .map(([name, value]) => ` ${name === 'className' ? 'class' : name}="${escapeHtml(value === true ? 'true' : value)}"`)
    .join('');
  return VOID.has(tag) ? `<${tag}${attrs}/>` : `<${tag}${attrs}>${inner}</${tag}>`;
}
async function renderWithEffects(vnode) {
  let html = '';
  for (let pass = 0; pass < 6; pass += 1) {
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
const NOW = Date.parse('2026-12-06T04:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const musicFixture = {
  ok: true,
  checkedAt: iso(NOW),
  configValid: true, warnings: [], legacyConfig: false, configSource: 'music',
  config: {
    enabled: true, dataRoot: '', preferLegacy: false,
    tags: { enabled: true, emotion: true, instruments: true, genre: true, scene: true },
    clap: { enabled: false },
    identify: { enabled: false, acoustidKeyRef: 'GENZAI_ACOUSTID_KEY' },
    demucs: 'on-demand',
    speakers: { enabled: false, maxSpeakers: 0 },
    stream: { enabled: false },
    language: 'auto',
    deepListen: { enabled: false, port: 8767, idleMs: 600000, maxMemoryGiB: 6 },
    tts: { enabled: false, maxChars: 500 },
    keys: { acoustid: { ref: 'GENZAI_ACOUSTID_KEY', configured: false } },
  },
  stamps: { unified: 'music-stamp' },
  service: {
    sidecar: { running: true, port: 8765, tokenConfigured: true, music: { librosa: true }, error: '', hint: '' },
    install: { ok: true, pending: false, items: [{ id: 'packages', packages: { librosa: { ok: true } } }] },
    paths: {
      dataHome: 'C:/data', musicRoot: 'C:/data/music', musicTags: 'C:/data/music/tags',
      musicNotes: 'C:/data/music/notes.jsonl', musicAcoustidCache: 'C:/data/music/acoustid-cache.json',
      musicUsage: 'C:/data/music/usage.json', legacyRoot: 'C:/data/video/music',
    },
  },
  data: {
    home: 'C:/data', root: 'C:/data/music', legacyRoot: 'C:/data/video/music', mode: 'default', outside: false,
    migration: { present: true, at: iso(NOW - 3600000), copied: 9, skipped: 0, conflicts: 0, files: 9, bytes: 8959 },
  },
  library: {
    songs: 2, notes: 2, tagged: 2, recentTagged: 2, lastAt: '2026-12-05T12:08:13.651Z',
    rows: [
      { sourceId: 'BV1PFyWzqE4z', title: '翻唱《哪里都是你》', at: '2026-12-05T12:08:13.651Z', note: '慢速钢琴 + 弦乐，偏治愈。', kind: 'bili', tags: [] },
      { sourceId: 'AI歌-第一版.mp4', title: 'AI 歌 · 第一版', at: '2026-12-05T12:01:00.000Z', note: '副歌音量高一点。', kind: 'local', tags: [] },
    ],
    recent: [
      { sourceId: 'BV1PFyWzqE4z', title: '翻唱《哪里都是你》', at: '2026-12-05T12:08:13.651Z', note: '慢速钢琴 + 弦乐，偏治愈。' },
    ],
    file: 'C:/data/music/notes.jsonl', hasLegacy: true,
  },
  tags: {
    enabled: true, toggles: { emotion: true, instruments: true, genre: true, scene: true }, enabledCount: 4,
    librosa: true,
    clap: { enabled: false, packageReady: true, checkpointReady: false, ready: false, sizeLabel: '0 B' },
    files: 2, lastAt: '2026-12-05T12:05:55.050Z', dir: 'C:/data/music/tags', entries: [],
    groups: { emotion: [], instruments: [], genre: [], scene: [] }, latestHash: '', latestAt: '', labelSummary: '',
  },
  identify: {
    enabled: false, configured: false, source: '', invalid: false, keyRef: 'GENZAI_ACOUSTID_KEY',
    fpcalc: { ready: true, path: '<本机路径>', sizeLabel: '3.3 MB' },
    lastAt: '', cacheFile: 'C:/data/music/acoustid-cache.json', cacheBytes: 27,
  },
  deepListen: {
    installed: false, running: false, loaded: false, ready: false, enabled: false,
    port: 8767, idleMs: 600000, maxMemoryGiB: 7, quant: '', device: '', model: 'Qwen2-Audio-7B-Instruct',
    modelDir: '<本机路径>', vramMiB: 0, pid: 0, status: 'missing',
    note: '未安装；可选，装不上不影响 CLAP/BPM/调性', code: 'QWEN_AUDIO_MODEL', error: '', hint: '',
    coolingMs: 0, last: { at: '', ms: 0, vramMiB: 0, code: '', error: '' }, leaseHeld: false,
  },
  stream: {
    installed: false, ready: false, enabled: false, model: 'sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23',
    dir: '<本机路径>', missing: ['install-video-env.mjs --streaming'],
    note: '未装；运行 install-video-env.mjs --streaming（约 74MB + 2.2MB）',
  },
  tts: {
    enabled: false, maxChars: 500, configured: true, ready: false,
    dir: 'C:/data/music/tts', files: 0, last: { at: '', ms: 0, chars: 0, cached: false },
    note: '默认关；打开后可把最近一条笔记念出来',
  },
  gpu: {
    ok: true, used: 152, total: 8151, usedLabel: '152 MB', totalLabel: '8151 MB',
    lease: { enabled: true, available: true, holder: 'voice', kind: 'voice', untilMs: NOW + 180000, waiting: 0, waitTime: 0 },
    ollama: { running: true, loaded: [] }, lastOom: null,
  },
  usage: { calls: 1, deepListen: 0, lastAt: 0, lastTestAt: 0, acoustidCacheBytes: 27, acoustidCacheFile: 'C:/data/music/acoustid-cache.json' },
  models: [
    { id: 'clap-package', label: 'laion-clap', ready: true, sizeLabel: '0 B', path: 'venv/laion_clap' },
    { id: 'clap-ckpt', label: 'CLAP 权重', ready: false, optional: true, sizeLabel: '0 B', path: 'models/clap' },
    { id: 'fpcalc', label: 'fpcalc', ready: true, sizeLabel: '3.3 MB', path: '<本机路径>' },
  ],
};
const clapReadyFixture = {
  ...musicFixture,
  tags: {
    ...musicFixture.tags,
    clap: { ...musicFixture.tags.clap, ready: true },
    groups: {
      emotion: [{ label: '治愈', score: 0.72 }, { label: '温暖', score: 0.61 }],
      instruments: [{ label: '钢琴', score: 0.84 }, { label: '弦乐', score: 0.58 }],
      genre: [{ label: '流行', score: 0.7 }],
      scene: [{ label: '睡前', score: 0.63 }],
    },
    labelSummary: '情绪 治愈/温暖 · 乐器 钢琴/弦乐 · 流派 流行 · 场景 睡前',
  },
};
const deepRunningFixture = {
  ...musicFixture,
  deepListen: {
    ...musicFixture.deepListen,
    installed: true, running: true, loaded: true, ready: true, enabled: true,
    status: 'running', vramMiB: 6100, pid: 4321, quant: 'bnb4', device: 'cuda:0',
    note: '运行中；空闲到点会自动卸载并释放显存',
    last: { at: iso(NOW - 120000), ms: 1234, vramMiB: 6100, code: '', error: '' },
  },
};
const emptyFixture = {
  ...musicFixture,
  library: { ...musicFixture.library, songs: 0, notes: 0, recentTagged: 0, rows: [], recent: [], lastAt: '' },
};
const okJson = (data) => async () => ({ ok: true, status: 200, json: async () => data });
const badJson = (data, status = 500) => async () => ({ ok: false, status, json: async () => data });
let musicMode = 'ok'; // ok | empty | fail | not-ready | clap | deep
let lastPost = null;
const fetchStub = async (url, init = {}) => {
  const u = String(url);
  const method = String(init.method || 'GET').toUpperCase();
  if (u.includes('/video') && method === 'POST') {
    let body = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    lastPost = body;
    return okJson({ ok: true, hint: '已释放显存租约' })();
  }
  if (u.includes('/music') && method === 'GET') {
    if (musicMode === 'fail') return badJson({ ok: false, code: 'MUSIC_STATUS', error: '读不到音乐服务状态' })();
    if (musicMode === 'not-ready') return badJson({ ok: false, error: '未知接口' }, 404)();
    if (musicMode === 'empty') return okJson(emptyFixture)();
    if (musicMode === 'clap') return okJson(clapReadyFixture)();
    if (musicMode === 'deep') return okJson(deepRunningFixture)();
    return okJson(musicFixture)();
  }
  if (u.includes('/music') && method === 'POST') {
    let body = {};
    try { body = JSON.parse(init.body || '{}'); } catch {}
    lastPost = body;
    if (body.action === 'deep-start' || body.action === 'deep-stop') {
      return okJson({ ok: true, running: body.action === 'deep-start', hint: '已处理' })();
    }
    return okJson({ ok: true, config: musicFixture.config, stamps: { unified: 'music-stamp-2' }, hint: '已保存' })();
  }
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
ok(typeof pages.MusicTab === 'function', '导出 MusicTab');

const noop = () => {};
const common = { busy: '', toast: noop, goTab: noop };

// ── 4) 默认页渲染 ──────────────────────────────────────────────────────────
hookStore.clear();
const html = await renderWithEffects(React.createElement(pages.MusicTab, common));
ok(!errors.length, '音乐页渲染无 effect 异常', errors.slice(0, 2).join('；'));
for (const text of ['曲库', '识曲', '标签', '深度听懂']) ok(html.includes(text), `渲染四卡：${text}`);
ok(html.includes('2 首') && html.includes('已标签 2') && html.includes('最近听懂 1'), '曲库卡计数');
ok(html.includes('未配置') && html.includes('指纹 可用'), '识曲卡已配置/指纹');
ok(html.includes('CLAP 未下载') && html.includes('librosa 就绪'), '标签卡 CLAP/librosa');
ok(html.includes('未安装') && html.includes('装不上不影响 CLAP'), '深度听懂卡未安装/可选说明');
ok(html.includes('情绪') && html.includes('乐器') && html.includes('流派') && html.includes('场景') && (html.match(/未下载/g) || []).length >= 4, '标签卡四组 top3 渲染');
ok((html.match(/未下载/g) || []).length >= 4, 'CLAP 未下载时四组都显示未下载');
ok(html.includes('启动') && html.includes('停止'), '深度听懂启动/停止按钮');
ok(html.includes('显存 152 MB/8151 MB') && html.includes('发声持有') && html.includes('释放租约'), '共用显存摘要 + 租约释放');
ok(html.includes('搜索标题 / 来源 / 笔记') && html.includes('全部来源'), '曲库搜索/来源筛选');
ok(html.includes('翻唱《哪里都是你》') && html.includes('AI 歌 · 第一版'), '曲库列表标题');
ok(html.includes('慢速钢琴 + 弦乐') && html.includes('副歌音量高一点'), '曲库列表笔记摘要');
ok(html.includes('>B站<') && html.includes('>本地<'), '曲库来源徽标');
ok(html.includes('来源 BV1PFyWzqE4z'), '曲库来源 id');
ok(html.includes('最近听懂') && html.includes('1 条'), '最近听懂数量');
ok(html.includes('听音设置') && html.includes('改完点保存'), '设置卡标题/保存提示');
for (const label of ['音乐标签', 'CLAP 语义标签', '听歌识曲', 'Demucs 人声分离', '标说话人', '流式听写', '语言', '深度听懂', '把听懂笔记念出来（交给发声）']) {
  ok(html.includes(label), `设置渲染：${label}`);
}
ok(html.includes('测标签') && html.includes('测 CLAP') && html.includes('测识曲'), '测试按钮');
ok(html.includes('保存') && html.includes('重新读取'), '保存/重新读取按钮');
ok(html.includes('服务与接入') && html.includes('音乐数据根') && html.includes('C:/data/music'), '服务卡数据根');
ok(html.includes('旧数据根') && html.includes('C:/data/video/music') && html.includes('保留'), '服务卡旧根保留');
ok(html.includes('已迁移') && html.includes('复制 9') && html.includes('9 文件'), '服务卡迁移信息');
ok(html.includes('CLAP 权重') && html.includes('fpcalc') && html.includes('识曲缓存'), '服务卡模型/缓存路径');
ok(html.includes('说话人模型') && html.includes('未安装'), '服务卡说话人模型未安装');
ok(html.includes('流式模型') && html.includes('TTS 缓存') && html.includes('0 个 wav'), '服务卡流式/TTS 缓存行');
ok(html.includes('念最近一条') && html.includes('先打开 TTS 开关'), '念笔记按钮（默认关时禁用并提示）');
ok(!html.includes('<audio'), '没合成前不渲染试听条');
ok(html.includes('谁能调用') && html.includes('>B站<') && html.includes('>主循环<'), '谁能调用只读徽标');
ok(html.includes('今日测试 1 次'), '服务卡今日测试');
ok(!html.includes('GENZAI_ACOUSTID_KEY') && !html.includes('GENZAI_ASR_KEY'), '渲染不显示密钥引用名');
ok(!html.includes('should-not-leak'), '渲染不含 key 值');

// ── 4b) CLAP 四组 top3 + 深度听懂运行中 ─────────────────────────────────────
hookStore.clear(); musicMode = 'clap';
const clapHtml = await renderWithEffects(React.createElement(pages.MusicTab, common));
musicMode = 'ok';
ok(!errors.length, 'CLAP 就绪渲染无 effect 异常', errors.slice(0, 2).join('；'));
ok(clapHtml.includes('CLAP 就绪') && clapHtml.includes('情绪/乐器/流派/场景 4/4'), '标签卡 CLAP 就绪 + 四开关');
ok(clapHtml.includes('情绪') && clapHtml.includes('治愈 72%') && clapHtml.includes('温暖 61%'), '情绪组 top3（有分）');
ok(clapHtml.includes('钢琴 84%') && clapHtml.includes('弦乐 58%'), '乐器组 top3（有分）');
ok(clapHtml.includes('流行 70%') && clapHtml.includes('睡前 63%'), '流派/场景组 top3');
ok(clapHtml.includes('情绪 治愈/温暖 · 乐器 钢琴/弦乐'), '标签卡摘要一句话');

hookStore.clear(); musicMode = 'deep';
const deepHtml = await renderWithEffects(React.createElement(pages.MusicTab, common));
musicMode = 'ok';
ok(!errors.length, '深度听懂运行中渲染无 effect 异常', errors.slice(0, 2).join('；'));
ok(deepHtml.includes('运行中') && deepHtml.includes('显存 6100 MiB'), '深度听懂卡运行中 + 显存');
ok(deepHtml.includes('最近 1234ms'), '深度听懂卡最近一次耗时');
ok(deepHtml.includes('Qwen2-Audio') && deepHtml.includes('已安装'), '服务卡显示 Qwen2-Audio 已安装');

// ── 5) 空态 ────────────────────────────────────────────────────────────────
hookStore.clear(); musicMode = 'empty';
const emptyHtml = await renderWithEffects(React.createElement(pages.MusicTab, common));
musicMode = 'ok';
ok(!errors.length, '空态渲染无 effect 异常', errors.slice(0, 2).join('；'));
ok(emptyHtml.includes('还没有曲…') && emptyHtml.includes('看过的音乐类视频会自动出现在这里'), '曲库空态');
ok(emptyHtml.includes('还没有听懂笔记') && emptyHtml.includes('看过的音乐类视频会自动记一笔'), '最近听懂空态');
ok(emptyHtml.includes('0 首') && emptyHtml.includes('已标签 2'), '空库计数');

// ── 6) 错误态：500 红 + 404 中性 ───────────────────────────────────────────
hookStore.clear(); musicMode = 'fail';
const failHtml = await renderWithEffects(React.createElement(pages.MusicTab, common));
musicMode = 'ok';
ok(failHtml.includes('听音状态读取失败') && failHtml.includes('曲库文件不会动'), '500 错误态 error+hint');
ok(failHtml.includes('重试'), '错误态有重试');
hookStore.clear(); musicMode = 'not-ready';
const softHtml = await renderWithEffects(React.createElement(pages.MusicTab, common));
musicMode = 'ok';
ok(softHtml.includes('听音状态接口还没就绪') && softHtml.includes('宿主重启后生效'), '404 中性兜底');
ok(!softHtml.includes('听音状态读取失败'), '404 不报红');

// ── 7) 来源筛选/搜索的契约（通用列表 filter + 音乐目录 toolbar）─────────────
ok(catalog.includes("filter: entry({ fields: list(['title', 'sourceId', 'note']), kindField: 'kind' })"), '按来源筛选');
ok(capabilityRender.includes('capabilityApplyListFilter') && capabilityRender.includes('.toLowerCase().includes(query)'), '按标题/来源/笔记搜索');
ok(catalog.includes("label: '标签缓存'") && catalog.includes("when: '$eq($row.kind, \"tag\")'"), '标签缓存来源显示');

if (process.exitCode) {
  console.error(`\n❌ test-p54-music-ui 失败（${checks} 项检查）`);
  process.exit(1);
}
console.log(`\n✅ test-p54-music-ui 通过（${checks} 项检查）`);
process.exit(0);
