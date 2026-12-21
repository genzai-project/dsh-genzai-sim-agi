#!/usr/bin/env node
// @domain ui
// @gate
/**
 * @file scripts/test-p76fix-pages-ui.mjs
 * @role P76-FIX 阶段 S2 新门禁（离线 UI 结构 + 交互；不连 DSH、不写真实 data）：
 *   1) 「能力与额度」卡从 7 个技能页全部撤掉，只在「用量与额度」页正文最末一张（结构/顺序断言，默认折叠沿用组件约定）；
 *   2) 「听音」页重做：首屏可见的真实听音栈状态（只来 hear 真源、缺数据=未读取）、
 *      默认展开的真设置（已保存的 music.* 开关/语言）、真实自检/启动/停止/念笔记/释放租约按钮、
 *      旧设置与旧兼容默认折叠但全部可达；保存带 baseStamp、失败如实反馈；
 *      无任何自动云端请求、无“只能点没效果”的假按钮（请求日志只允许 /api/music 与 /api/video lease-release）。
 * 做法：与 test-capability-budget-ui 同款极小 React 运行时加载真实 lib/client.js，fetch 全部内存 mock。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`); } };
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

// ── 极小 React 运行时（hooks + effect + 可重复渲染 + 属性/结构保留）────────────────
const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) });
function createRuntime() {
  const hookMap = new Map(); let cursor = null; let effects = []; let dirty = false;
  class Component {
    constructor(props) { this.props = props ?? {}; this.state = {}; }
    setState(next) { const value = typeof next === 'function' ? next(this.state) : next; this.state = { ...this.state, ...(value ?? {}) }; }
  }
  Component.prototype.isReactComponent = true;
  const useState = (init) => {
    const ctx = cursor; const i = ctx.i++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === 'function' ? init() : init;
    return [ctx.hooks[i], (next) => { const value = typeof next === 'function' ? next(ctx.hooks[i]) : next; if (value !== ctx.hooks[i]) { ctx.hooks[i] = value; dirty = true; } }];
  };
  const useRef = (init) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init }; return ctx.hooks[i]; };
  const useCallback = (fn) => { const ctx = cursor; const i = ctx.i++; if (!(i in ctx.hooks)) ctx.hooks[i] = fn; return ctx.hooks[i]; };
  const useMemo = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (!prev || !same) ctx.hooks[i] = { value: fn(), deps: list ? [...list] : null };
    return ctx.hooks[i].value;
  };
  const useEffect = (fn, deps) => {
    const ctx = cursor; const i = ctx.i++; const prev = ctx.hooks[i]; const list = Array.isArray(deps) ? deps : null;
    const same = prev && list && prev.deps && list.length === prev.deps.length && list.every((v, j) => Object.is(v, prev.deps[j]));
    if (!prev || !same) { ctx.hooks[i] = { deps: list ? [...list] : null }; effects.push(fn); }
  };
  const React = { Fragment: 'Fragment', Component, createElement: h, useState, useRef, useCallback, useMemo, useEffect, useLayoutEffect: useEffect };
  const renderNode = (node, key) => {
    if (node == null || node === false || node === true) return null;
    if (typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((n, i) => renderNode(n, `${key}.${i}`));
    if (node.type === 'Fragment') return (node.children || []).map((n, i) => renderNode(n, `${key}.f${i}`));
    if (typeof node.type === 'function') {
      if (node.type.prototype && node.type.prototype.isReactComponent) {
        const instance = new node.type({ ...node.props, children: node.children });
        return renderNode(instance.render(), `${key}/class`);
      }
      const hooks = hookMap.get(key) || []; hookMap.set(key, hooks);
      const prev = cursor; cursor = { i: 0, hooks };
      let out; try { out = node.type({ ...node.props, children: node.children && node.children.length ? node.children : node.props.children }); } finally { cursor = prev; }
      return renderNode(out, `${key}/c`);
    }
    return { ...node, children: (node.children || []).map((n, i) => renderNode(n, `${key}.${i}`)) };
  };
  async function render(vnode) {
    let tree = null;
    for (let pass = 0; pass < 12; pass += 1) {
      effects = []; dirty = false; tree = renderNode(vnode, 'root');
      for (const effect of effects) { try { effect(); } catch (error) { failures.push(`effect 异常：${error.message}`); } }
      await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve();
      if (!dirty) break;
    }
    return tree;
  }
  async function settle() { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); }
  return { React, render, settle, reset: () => hookMap.clear() };
}
const rt = createRuntime();
const React = rt.React;

// ── 树工具 ─────────────────────────────────────────────────────────────────────────
function walk(node, fn, hidden = false) {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walk(n, fn, hidden)); return; }
  const style = node.props && node.props.style;
  const nowHidden = hidden || (style && style.display === 'none');
  fn(node, nowHidden);
  for (const child of node.children || []) walk(child, fn, nowHidden);
}
function findAll(tree, pred) { const out = []; walk(tree, (n, hidden) => { if (pred(n)) out.push(n); }); return out; }
const byType = (tree, type) => findAll(tree, (n) => n.type === type);
const byAttr = (tree, attr, value) => findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));
const hasClass = (node, name) => String((node && node.props && node.props.className) || '').split(/\s+/).includes(name);
const byClass = (tree, name) => findAll(tree, (n) => hasClass(n, name));
function textOf(node) {
  if (node == null || node === false || node === true) return '';
  if (typeof node !== 'object') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return '';
  return (node.children || []).map(textOf).join(' ');
}
const visibleNodes = (tree) => { const out = []; walk(tree, (n, hidden) => { if (!hidden) out.push(n); }); return out; };
function visibleText(tree) {
  const out = [];
  const visit = (node, hidden) => {
    if (node == null || node === false || node === true) return;
    if (typeof node === 'string' || typeof node === 'number') { if (!hidden) out.push(String(node)); return; }
    if (Array.isArray(node)) { node.forEach((n) => visit(n, hidden)); return; }
    const style = node.props && node.props.style;
    const nowHidden = hidden || Boolean(style && style.display === 'none');
    if (node.type === 'input' || node.type === 'select' || node.type === 'textarea') return;
    for (const child of node.children || []) visit(child, nowHidden);
  };
  visit(tree, false);
  return norm(out.join(' '));
}
const visibleTree = (tree) => { const clone = []; walk(tree, (n, hidden) => { if (!hidden && n.type && n.props) clone.push(n); }); return clone; };
const visibleHas = (tree, label) => visibleNodes(tree).some((n) => n.type && n.props && (n.props['aria-label'] === label || n.props['data-hear-action'] === label || n.props['data-cap-lease-release'] === label));

// ── fetch 全内存 mock ─────────────────────────────────────────────────────────────
const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) });

const baseConfig = {
  enabled: true, dataRoot: '', preferLegacy: false,
  tags: { enabled: true, emotion: true, instruments: true, genre: true, scene: true },
  clap: { enabled: false }, identify: { enabled: false, acoustidKeyRef: 'GENZAI_ACOUSTID_KEY' },
  demucs: 'on-demand', speakers: { enabled: false, maxSpeakers: 0 }, stream: { enabled: false },
  language: 'auto',
  deepListen: { enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7 },
  tts: { enabled: false, maxChars: 500 },
  keys: { acoustid: { ref: 'GENZAI_ACOUSTID_KEY', configured: false } },
};
const baseHear = {
  ok: true, schemaVersion: 1, checkedAt: '2026-12-20T01:30:00.000Z',
  local: {
    schemaVersion: 1, kind: 'local-audio-stack', checkedAt: '2026-12-20T01:30:00.000Z',
    paths: { cli: true, ffmpeg: true, modelsRootPresent: true, venvPresent: true },
    deps: { ready: true, torch: true, transformers: true, onnxruntime: true, soundfile: true },
    mirli: { reachable: false, role: '工作台/只读探活' },
    models: {
      asr: { id: 'fun-asr-nano-2512', label: 'Fun-ASR-Nano-2512（本地转写）', engine: 'audio.cpp CLI', runtime: 'audiocpp_cli + Vulkan', free: true, installed: true, state: 'ready', verified: true, verifiedAt: '2026-12-19', reason: '', capabilities: ['transcribe', 'auto'], file: 'fun-asr-nano-2512-q8.gguf', sizeMb: 1100 },
      vad: { id: 'firered-vad-f32', label: 'FireRedVAD（语音活动检测）', free: true, installed: true, state: 'ready', verified: true, reason: '', capabilities: ['vad'] },
      sep: { id: 'mel-band-roformer', label: 'Mel-Band RoFormer（人声/伴奏分离）', free: true, installed: true, state: 'ready', verified: true, verifiedAt: '2026-12-19', reason: '', capabilities: ['separate'] },
      diarize: { id: 'moss-transcribe-diarize', label: 'MOSS-Transcribe-Diarize（分人转写）', free: true, installed: false, state: 'unconfigured', verified: false, reason: '本轮真机冒烟未通过/未验证，不报可用', capabilities: ['diarize'] },
      music: { id: 'hearttranscriptor', label: 'HeartTranscriptor（音乐歌词/分段转写）', free: true, installed: false, state: 'unconfigured', verified: false, reason: '本轮真机冒烟未通过/未验证，不报可用', capabilities: ['music'] },
    },
    defaultModel: 'fun-asr-nano-2512',
    summary: { transcribe: 'ready', track: 'ready', separate: 'ready', diarize: 'unconfigured', music: 'unconfigured' },
    notes: ['本地优先、0 元；不访问外网、不上传媒体。'],
  },
  cloud: {
    providers: [
      { id: 'cloud.dashscope.audio', role: 'primary', vendor: 'DashScope', state: 'unconfigured', pricingKnown: false, secrets: [{ configured: false }], reasons: [{ code: 'PRICE_UNKNOWN', hint: '官方价格未核实' }] },
      { id: 'cloud.volcengine.audio', role: 'backup', vendor: '火山引擎', state: 'unconfigured', pricingKnown: false, secrets: [{ configured: false }], reasons: [{ code: 'PRICE_UNKNOWN', hint: '官方价格未核实' }] },
    ],
    pricingNote: '官方价格未核实：不填价、不估价、不调用；缺凭据时健康=unconfigured。',
    uploadPolicy: '只有主人显式选择云适配器、已核价、已启用并设额度时才上传选定的受控音频；不自动上传聊天媒体，不因本地失败自动转云。',
  },
  routing: { capability: 'understand_audio', default: { adapter: 'local.audiocpp.asr', model: 'fun-asr-nano-2512', origin: 'local', billable: false }, fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true, localPrimary: true } },
  legacy: {
    videoCli: '旧听写命令行保留：provider=auto 先试本地新栈 Fun-ASR-Nano，失败回退旧 SenseVoice/Qwen 边车。',
    homeMusic: '旧深度听懂入口保留：status/deep/speak/stop 名称与返回形状不变。',
    legacySidecars: '旧听写边车（8765/8767）不启动、不改动；不可达时由旧入口给出原错误/回退。',
    dataReadOnly: '旧 data/video、data/music 标签/笔记/片库/缓存只读兼容，不删除不迁移。',
  },
};
const makeMusicData = () => ({
  ok: true, checkedAt: '2026-12-20T04:00:00.000Z', configValid: true, warnings: [], legacyConfig: false, configSource: 'music',
  config: JSON.parse(JSON.stringify(baseConfig)), stamps: { unified: 'music-stamp' },
  service: {
    sidecar: { running: true, port: 8765, tokenConfigured: true, music: { librosa: true }, error: '', hint: '' },
    install: { ok: true, pending: false },
    paths: { dataHome: 'C:/data', musicRoot: 'C:/data/music', musicTags: 'C:/data/music/tags', musicNotes: 'C:/data/music/notes.jsonl', musicAcoustidCache: 'C:/data/music/acoustid-cache.json', musicUsage: 'C:/data/music/usage.json', legacyRoot: 'C:/data/video/music' },
  },
  data: { home: 'C:/data', root: 'C:/data/music', legacyRoot: 'C:/data/video/music', mode: 'default', outside: false, migration: { present: true, at: '2026-12-06T02:44:11.000Z', copied: 9, skipped: 0, conflicts: 0, files: 9, bytes: 8959 } },
  library: {
    songs: 2, notes: 2, tagged: 2, recentTagged: 2, lastAt: '2026-12-05T12:08:13.651Z',
    rows: [
      { sourceId: 'BV1PFyWzqE4z', title: '翻唱《哪里都是你》', at: '2026-12-05T12:08:13.651Z', note: '慢速钢琴 + 弦乐，偏治愈。', kind: 'bili', tags: [] },
      { sourceId: 'AI歌-第一版.mp4', title: 'AI 歌 · 第一版', at: '2026-12-05T12:01:00.000Z', note: '副歌音量高一点。', kind: 'local', tags: [] },
    ],
    recent: [{ sourceId: 'BV1PFyWzqE4z', title: '翻唱《哪里都是你》', at: '2026-12-05T12:08:13.651Z', note: '慢速钢琴 + 弦乐，偏治愈。' }],
    file: 'C:/data/music/notes.jsonl', hasLegacy: true,
  },
  tags: { enabled: true, toggles: { emotion: true, instruments: true, genre: true, scene: true }, enabledCount: 4, librosa: true, clap: { enabled: false, packageReady: true, checkpointReady: false, ready: false, kind: '', sizeLabel: '0 B' }, files: 2, lastAt: '2026-12-05T12:05:55.050Z', dir: 'C:/data/music/tags', entries: [], groups: { emotion: [], instruments: [], genre: [], scene: [] }, labelSummary: '' },
  identify: { enabled: false, configured: false, source: '', invalid: false, keyRef: 'GENZAI_ACOUSTID_KEY', fpcalc: { ready: true, path: 'C:/tools/fpcalc.exe', sizeLabel: '3.3 MB' }, lastAt: '', cacheFile: 'C:/data/music/acoustid-cache.json', cacheBytes: 27 },
  deepListen: { installed: false, running: false, loaded: false, ready: false, enabled: true, port: 8767, idleMs: 600000, maxMemoryGiB: 7, quant: '', device: '', model: 'Qwen2-Audio-7B-Instruct', modelDir: 'C:/models/qwen2-audio', vramMiB: 0, pid: 0, status: 'missing', note: '未安装；可选，装不上不影响 CLAP/BPM/调性', code: 'QWEN_AUDIO_MODEL', error: '', hint: '', coolingMs: 0, last: { at: '', ms: 0, vramMiB: 0, code: '', error: '' }, leaseHeld: false },
  stream: { installed: false, ready: false, enabled: false, model: 'streaming-zipformer', dir: 'C:/models/streaming', missing: [], note: '未装；不影响标签与识曲' },
  tts: { enabled: false, maxChars: 500, configured: true, ready: false, dir: 'C:/data/music/tts', files: 0, last: { at: '', ms: 0, chars: 0, cached: false }, note: '默认开；打开后可把最近一条笔记念出来' },
  diarization: { model: 'sherpa', installed: false },
  gpu: { ok: true, used: 152, total: 8151, usedLabel: '152 MB', totalLabel: '8151 MB', lease: { enabled: true, available: true, holder: 'voice', kind: 'voice', untilMs: Date.now() + 180000, waiting: 0, waitTime: 0 }, ollama: { running: true, loaded: [] }, lastOom: null },
  usage: { calls: 1, deepListen: 0, lastAt: 0, lastTestAt: 0, acoustidCacheBytes: 27, acoustidCacheFile: 'C:/data/music/acoustid-cache.json' },
  models: [],
  hear: JSON.parse(JSON.stringify(baseHear)),
});

const world = {
  data: makeMusicData(), requests: [], musicPosts: [], settingsPosts: [], failGet: null, failPost: null, toasts: [], goTabs: [],
};
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init.method || 'GET').toUpperCase();
  let body = null; try { body = init.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
  world.requests.push({ url: u, method, body });
  if (u.includes('/api/music')) {
    if (method === 'GET') {
      if (world.failGet === 500) return mkResp({ ok: false, code: 'MUSIC_STATUS', error: '读不到听音状态' }, 500);
      if (world.failGet === 404) return mkResp({ ok: false, error: '未知接口' }, 404);
      return mkResp(JSON.parse(JSON.stringify(world.data)));
    }
    world.musicPosts.push({ url: u, action: body && body.action, body });
    if (world.failPost === body.action) return mkResp({ ok: false, code: 'CLAP_MODEL_MISSING', error: 'CLAP 权重未下载', hint: '装不上不影响 BPM/调性' });
    if (body.action === 'settings') {
      world.settingsPosts.push(body);
      const nextConfig = Object.assign({}, world.data.config, body.settings, { keys: world.data.config.keys });
      world.data = Object.assign({}, world.data, { config: nextConfig, stamps: { unified: 'music-stamp-after' } });
      return mkResp({ ok: true, config: nextConfig, stamps: { unified: 'music-stamp-after' }, hint: '新任务下一次调用生效' });
    }
    if (body.action === 'test-tags') return mkResp({ ok: true, action: 'test-tags', label: '标签', bpm: 92, key: 'C major', ms: 123 });
    if (body.action === 'test-clap') return mkResp({ ok: true, action: 'test-clap', label: 'CLAP', labels: ['钢琴', '安静'], ms: 88 });
    if (body.action === 'test-identify') return mkResp({ ok: false, code: 'IDENTIFY_KEY_MISSING', error: '没有 AcoustID key', hint: '不影响标签/听歌' });
    if (body.action === 'deep-start') { world.data.deepListen = Object.assign({}, world.data.deepListen, { running: true, loaded: true, status: 'running', vramMiB: 6100 }); return mkResp({ ok: true, running: true, hint: '已处理' }); }
    if (body.action === 'deep-stop') { world.data.deepListen = Object.assign({}, world.data.deepListen, { running: false, loaded: false, status: 'ready', vramMiB: 0 }); return mkResp({ ok: true, running: false, hint: '已处理' }); }
    if (body.action === 'speak') return mkResp({ ok: true, url: '/music/media/tts-test.wav', durationMs: 1200, chars: 12, cached: true });
    return mkResp({ ok: true });
  }
  if (u.includes('/api/video') && method === 'POST' && body && body.action === 'lease-release') {
    world.data.gpu = Object.assign({}, world.data.gpu, { lease: { enabled: true, available: false, holder: '', kind: '', untilMs: 0, waiting: 0, waitTime: 0 } });
    return mkResp({ ok: true, hint: '已释放显存租约' });
  }
  if (u.includes('/api/capabilities/status')) return mkResp({ ok: true, adapters: [
    { id: 'local.audiocpp.tts', displayName: '本地说话（VoxCPM2）', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false, unit: 'request' }, health: { state: 'ready', reasons: [] } },
    { id: 'cloud.minimax.tts', displayName: 'MiniMax 语音', kind: 'model', origin: 'cloud', billable: true, enabled: false, cost: { billable: true, unit: 'char' }, health: { state: 'ready', reasons: [] } },
  ] });
  if (u.includes('/api/capabilities/budget')) return mkResp({ ok: true, budget: { schemaVersion: 1, currency: 'CNY', limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, paidAdapters: {} }, view: { limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, dayUsedMicros: 1234567, dayHeldMicros: 0, dayRemainingMicros: 18765433, monthUsedMicros: 4567890, monthHeldMicros: 0, monthRemainingMicros: 195432110, paused: false, pausedInfo: null, capsSet: true, paidEnabledCount: 0, dayKey: '2026-12-20', monthKey: '2026-12' } });
  if (u.includes('/api/capabilities/ledger')) return mkResp({ ok: true, total: 0, events: [] });
  return mkResp({ ok: true });
}

// ── 浏览器替身 + 加载真实 lib/client.js ─────────────────────────────────────────────
const styleTags = new Map();
const documentStub = {
  getElementById: (id) => styleTags.get(id) ?? null,
  createElement: () => ({ set textContent(v) { this._text = v; }, get textContent() { return this._text; } }),
  head: { appendChild: () => {} }, querySelector: () => null, querySelectorAll: () => [],
  addEventListener: () => {}, removeEventListener: () => {}, hidden: false,
};
const windowStub = {
  __ModuleLoader__: { load({ factory }) { windowStub.__factory = factory; } },
  open: () => {}, addEventListener: () => {}, removeEventListener: () => {},
  location: { href: 'http://127.0.0.1:3158/' },
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  __surfcoreToast: undefined,
};
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval);
if (!windowStub.__factory) { console.error('❌ 没捕获到 ModuleLoader factory'); process.exit(1); }
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const pages = moduleExports.__pages ?? {};
const noop = () => {};
const common = { busy: '', setBusy: noop, toast: noop, reload: async () => {}, goTab: noop, overview: undefined, qq: null, bili: null, unified: null, budget: null, defaults: null, setQqPath: noop, setBiliPath: noop, setUnifiedPath: noop, setUnified: noop, setAdmin: noop, admin: {}, dirty: false, onSave: noop, onAdminDiscardContext: noop, limits: null, onChange: noop, alertedToday: null, disabled: false, cfg: {}, set: noop, unifiedCfg: {}, withWatch: true };

const tokenBudgetFixture = {
  ok: true, day: '2026-11-21', updatedAt: 1763700000000,
  limits: { main: { cny: 2, tokens: null }, qq: { cny: 8, tokens: null }, wechat: { cny: null, tokens: null }, bili: { cny: null, tokens: 5_000_000 }, work: { cny: 1, tokens: null }, paint: { cny: 1, tokens: null }, other: { cny: null, tokens: null }, total: { cny: 20, tokens: null } },
  usage: { main: { cost: 0.1, tokens: 1000 }, qq: { cost: 1.2, tokens: 1200 }, wechat: { cost: 0, tokens: 0 }, bili: { cost: 0.3, tokens: 300 }, work: { cost: 0, tokens: 0 }, paint: { cost: 0, tokens: 0 }, other: { cost: 0, tokens: 0 }, total: { cost: 1.6, tokens: 2500 } },
  ratios: { main: { cny: 0.05 }, qq: { cny: 0.15 }, wechat: {}, bili: { tokens: 0.00006 }, work: {}, paint: {}, other: {}, total: { cny: 0.08 } },
  blocked: {}, alertedToday: null, priceTable: { version: 'test' },
};
const tokenTabProps = {
  budget: tokenBudgetFixture, limits: tokenBudgetFixture.limits, history: { ok: true, retentionDays: 90, days: [] }, reportHistory: { ok: true, reports: null },
  onSaveScope: noop, onHistoryDays: noop, savingScope: '', historyLoading: false,
  keys: { ok: true, supported: true, systems: {}, routes: {} }, keyBusy: '', onKeyAction: noop, onApplyRoutes: noop, routesBusy: false,
};

const renderMusic = async () => { rt.reset(); world.toasts = []; world.goTabs = []; const tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) })); return tree; };
const clickAction = async (tree, action) => { const node = byAttr(tree, 'data-hear-action', action)[0]; if (!node) throw new Error(`missing action ${action}`); await node.props.onClick(); await rt.settle(); };
const changeNode = async (tree, node, value) => { node.props.onChange({ target: { value, checked: value === true } }); await rt.settle(); };

// ══ A. 能力与额度卡：7 个技能页都没有、用量与额度页正文最末唯一一张 ═════════════════
{
  const skillComps = { text: 'TextTab', video: 'VideoTab', music: 'MusicTab', paint: 'PaintTab', voice: 'VoiceTab', pet: 'PetTab', work: 'WorkTab' };
  for (const [id, comp] of Object.entries(skillComps)) {
    world.data = makeMusicData();
    let tree = null;
    try { rt.reset(); tree = await rt.render(h(pages[comp], common)); } catch (error) { ok(false, `${id} 技能页渲染抛错：${error.message}`); continue; }
    const budgetNodes = findAll(tree, (n) => n.props && (n.props['data-cap-section'] === 'budget' || hasClass(n, 'qbw-capability-budget') || n.props['data-budget-save'] !== undefined || n.props['data-cap-budget'] !== undefined));
    ok(budgetNodes.length === 0, `${id} 技能页没有任何能力与额度卡的挂载（data-cap-section/data-budget-*/qbw-capability-budget 均为 0）`, `found ${budgetNodes.length}`);
    const t = norm(textOf(tree));
    ok(!t.includes('保存能力与额度') && !t.includes('刷新额度和用量') && !t.includes('单任务上限') && !t.includes('最近账本（脱敏）'), `${id} 技能页正文不再含额度卡内容`);
  }
  world.data = makeMusicData();
  rt.reset(); const tokenTree = await rt.render(h(pages.TokenTab, { ...common, ...tokenTabProps }));
  const pageNodes = findAll(tokenTree, (n) => hasClass(n, 'qbw-token-page'));
  ok(pageNodes.length === 1, '用量与额度页根节点 qbw-token-page 存在');
  const page = pageNodes[0];
  const kids = (page.children || []).filter((c) => c && typeof c === 'object');
  const last = kids[kids.length - 1];
  ok(hasClass(last, 'qbw-capability-budget') && last.props['data-collapse-id'] === 'tokens-budget' && hasClass(last, 'qbw-collapsible'), '用量与额度页最后一个子节点 = 能力与额度卡（qbw-capability-budget / data-collapse-id=tokens-budget）', `last=${last && last.props && last.props.className}`);
  ok(kids.filter((c) => hasClass(c, 'qbw-capability-budget')).length === 1, '用量与额度页里能力与额度卡只出现一次');
  ok(last.props['data-collapsed'] === 'true', '沿用组件默认约定：唯一挂载默认折叠（摘要行常显）');
  const before = kids[kids.length - 2];
  ok(hasClass(before, 'qbw-token-history'), '额度卡之前紧邻的是原正文最后一块「历史」卡（位置在最下面）', `before=${before && before.props && before.props.className}`);
  const tokenText = norm(textOf(tokenTree));
  ok(tokenText.includes('保存能力与额度') && tokenText.includes('单任务上限') && tokenText.includes('今日已用 / 每日上限') && tokenText.includes('最近账本（脱敏）'), '额度卡内容仍在（标题/保存/三档/账本文案可见于折叠体）');
  ok(tokenText.includes('¥1.234567') || tokenText.includes('还没有调用记录'), '额度卡账本区域按真实 mock 渲染（有账本或空态）');
}

// ══ B. 听音页：首屏可见的真实状态与真设置（不是旧音乐页+只读卡）════════════════════
{
  world.requests.length = 0; world.musicPosts.length = 0; world.settingsPosts.length = 0;
  let tree = await renderMusic();
  ok(!norm(textOf(tree)).includes('正在读听音状态'), '首屏不再停在加载态');
  const freshRequests = world.requests.filter((r) => r.method === 'GET');
  ok(freshRequests.length >= 1 && freshRequests.every((r) => r.url.includes('/api/music')), '首屏只读本机 /api/music 状态（同一真源）');
  const allReqOk = world.requests.every((r) => r.url.startsWith('/dsh-genzai-sim-agi/api/music') || (r.url.endsWith('/api/video') && r.method === 'POST'));
  ok(allReqOk, '听音页首屏无任何非 /music 请求（无云端、无模型下载、无消息发送）', JSON.stringify(world.requests.map((r) => r.url)));
  const hero = findAll(tree, (n) => n.props && n.props['data-hero'] === 'hear-now')[0];
  ok(Boolean(hero) && norm(textOf(hero)).includes('听音 · 现在能听懂什么') && norm(textOf(hero)).includes('本地转写就绪'), '首屏状态条：页面职责 + 当前本地能力真实状态');
  const grid = findAll(tree, (n) => n.props && n.props['data-hear-grid'] === 'models')[0];
  ok(Boolean(grid), '听音状态卡网格存在');
  const cards = findAll(grid, (n) => hasClass(n, 'qbw-status-card'));
  ok(cards.length === 6, '顶部状态卡 = 6 张（对称 6 卡：说话/歌词/分离/音轨/分人/云端）', `got ${cards.length}`);
  const gridText = norm(textOf(grid));
  for (const label of ['听懂说话', '音乐歌词', '人声分离', '音轨抽取', '分说话人', '云端备选']) ok(gridText.includes(label), `状态卡标题：${label}`);
  ok((gridText.match(/已就绪/g) || []).length === 3 && gridText.includes('Fun-ASR-Nano-2512') && gridText.includes('HeartTranscriptor') && gridText.includes('Mel-Band RoFormer') && gridText.includes('ffmpeg') && gridText.includes('MOSS'), '状态卡值/说明来自 hear 真源（就绪/未验证/引擎名如实）');
  ok((gridText.match(/未配置\/未验证/g) || []).length === 2 && gridText.includes('本轮真机冒烟未通过/未验证'), 'MOSS/HeartTranscriptor 未验证如实显示原因（不写死可用）');
  ok(gridText.includes('未核价 · 不调用') && gridText.includes('DashScope') && gridText.includes('火山引擎'), '云端备选如实：未核价未配置 → 不调用');

  // 默认展开的设置区：可见控件集合（跳过 display:none 的折叠体）
  const vText = visibleText(tree);
  ok(visibleHas(tree, '听写默认语言'), '首屏可见「听写默认语言」选择框');
  const langSel = visibleNodes(tree).find((n) => n.type === 'select' && n.props && n.props['aria-label'] === '听写默认语言');
  ok(Boolean(langSel) && langSel.props.value === 'auto', '默认语言回填已保存值（auto）');
  const langOpts = langSel ? findAll(langSel, (n) => n.type === 'option').map((o) => [...(o.children || [])].join('')) : [];
  ok(['自动判断', '中文', '英文', '日文'].every((x) => langOpts.includes(x)) && langOpts.length === 4, '语言选项 = auto/zh/en/ja（Fun-ASR-Nano 真正支持的四档）', JSON.stringify(langOpts));
  ok(visibleHas(tree, '听音设置') === false, '（标题不是 aria-label，由正文断言）');
  for (const label of ['启用听音功能', '音乐标签', 'CLAP 语义标签', '听歌识曲', '启用深度听懂', '把听懂笔记念出来（交给发声）']) ok(visibleHas(tree, label), `首屏可见并可勾选：${label}`);
  const visibleActions = visibleNodes(tree).filter((n) => n.type === 'button' && n.props && n.props['data-hear-action']).map((n) => n.props['data-hear-action']);
  for (const act of ['refresh', 'reset', 'save', 'test-tags', 'test-clap', 'test-identify', 'deep-start', 'deep-stop', 'speak']) ok(visibleActions.includes(act), `首屏可见操作按钮：${act}`);
  ok(vText.includes('听音设置') && vText.includes('改完点保存'), '设置卡标题 + 保存提示首屏可见');
  ok(vText.includes('模型自检') && vText.includes('测标签') && vText.includes('测 CLAP') && vText.includes('测识曲'), '自检按钮首屏可见');
  ok(vText.includes('曲库') && vText.includes('翻唱《哪里都是你》') && vText.includes('AI 歌 · 第一版') && vText.includes('最近听懂') && vText.includes('标签明细'), '曲库/最近听懂/标签明细首屏可见（旧用户数据入口不丢）');
  ok(visibleNodes(tree).some((n) => n.type === 'input' && n.props && n.props.placeholder === '搜索标题 / 来源 / 笔记') && visibleNodes(tree).some((n) => n.type === 'select' && n.props && n.props['aria-label'] === '按来源筛选' && norm((n.children || []).map(textOf).join(' ')).includes('全部来源')), '曲库搜索/来源筛选首屏可见');
  ok(vText.includes('显存 152 MB/8151 MB') && vText.includes('发声持有') && vText.includes('释放租约'), '显存/GPU 租约条首屏可见（释放租约是真实 /video 动作）');

  // 折叠：高级/旧兼容默认收起，但内容已在树中可达
  const folds = byClass(tree, 'qbw-adv-fold');
  ok(folds.length === 2 && folds.every((f) => f.props['data-collapsed'] === 'true'), '两个 advanced 折叠（更多听音设置 / 服务与接入 · 旧兼容）默认收起');
  const fullText = norm(textOf(tree));
  for (const label of ['Demucs 人声分离', '标说话人', '最多说话人', '流式听写', '边车端口', '空闲卸载（分钟）', '显存上限（GiB）', 'TTS 最多字数', '自定义数据目录', '用旧根']) ok(fullText.includes(label), `旧设置仍可达（在默认折叠的「更多听音设置」里）：${label}`);
  for (const label of ['Demucs 人声分离', '边车端口', '自定义数据目录']) ok(!visibleHas(tree, label), `低频设置不在首屏打扰：${label}`);
  for (const label of ['服务与接入', '音乐数据根', 'C:/data/music', '旧数据根', 'C:/data/video/music', '已迁移', '复制 9', 'CLAP 权重', 'fpcalc', '识曲缓存', '说话人模型', '流式模型', 'TTS 缓存', '谁能调用', '今日测试 1 次', '旧听写命令行保留']) ok(fullText.includes(label), `旧服务/旧兼容信息仍可达（折叠内）：${label}`);
  ok(!fullText.includes('GENZAI_ACOUSTID_KEY') && !fullText.includes('should-not-leak'), '页面不显示 key 引用名/密钥值');
  ok(!byType(tree, 'a').length, '不渲染外链（无外跳）');

  // ── C. 真设置：改 → 脏 → 保存（带 baseStamp）→ 新值生效 ─────────────────────────
  const saveBtn0 = visibleNodes(tree).find((n) => n.props && n.props['data-hear-action'] === 'save');
  ok(Boolean(saveBtn0) && saveBtn0.props.disabled === true, '没有改动时「保存设置」禁用（不空转）');
  await changeNode(tree, langSel, 'ja');
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  let vs = visibleNodes(tree);
  ok(vs.some((n) => n.props && n.props['data-hear-dirty'] === '1' && textOf(n).includes('有改动未保存')), '改动后显示「有改动未保存」');
  const saveBtn = vs.find((n) => n.props && n.props['data-hear-action'] === 'save');
  ok(saveBtn && saveBtn.props.disabled === false, '改动后「保存设置」可用');
  await saveBtn.props.onClick(); await rt.settle();
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  const saved = world.settingsPosts[0];
  ok(Boolean(saved) && saved.action === 'settings' && saved.settings && saved.settings.language === 'ja', '保存 POST /music {action:"settings", settings.language:"ja"}（真写 music.* 配置）');
  ok(Boolean(saved) && saved.baseStamp && saved.baseStamp.unified === 'music-stamp', '保存带 baseStamp（并发冲突保护，沿用旧行为）');
  ok(Boolean(saved) && saved.settings.tags && saved.settings.tags.enabled === true && saved.settings.deepListen && typeof saved.settings.deepListen.port === 'number' && saved.settings.tts && typeof saved.settings.tts.maxChars === 'number', '保存提交完整 music.* 草稿（标签/深度/朗读等旧字段不丢）');
  ok(!JSON.stringify(saved).includes('GENZAI_ACOUSTID_KEY') && !JSON.stringify(saved).includes('keys'), '保存草稿不带密钥引用名/keys');
  vs = visibleNodes(tree);
  ok(vs.some((n) => n.props && n.props['data-hear-dirty'] === '0' && textOf(n).includes('已保存')), '保存成功后回到「已保存」');
  ok(vs.some((n) => n.props && n.props['data-hear-notice'] === 'ok' && textOf(n).includes('已保存')), '保存成功有内联反馈（新任务生效说明）');
  ok(world.toasts.some((t) => t.includes('✓') && t.includes('已保存')), '保存成功有 toast 反馈');
  const langAfter = vs.find((n) => n.type === 'select' && n.props && n.props['aria-label'] === '听写默认语言');
  ok(langAfter && langAfter.props.value === 'ja', '保存后回填服务端新值（ja）');
  ok(world.musicPosts.filter((p) => p.action === 'settings').length === 1, '保存只发一次 settings（不重复提交）');

  // 切换开关 → 保存：tags.enabled=false 生效；子分组被禁用
  const tagsSwitch = visibleNodes(tree).find((n) => n.type === 'input' && n.props && n.props['aria-label'] === '音乐标签');
  await changeNode(tree, tagsSwitch, false);
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  const childBoxes = visibleNodes(tree).filter((n) => n.type === 'input' && n.props && n.props.type === 'checkbox' && ['情绪', '乐器', '流派', '场景'].includes(textOfParentCheck(tree, n)));
  ok(childBoxes.length === 4 && childBoxes.every((n) => n.props.disabled === true), '关掉「音乐标签」后四个分组复选框禁用（状态与开关一致）');
  await clickAction(tree, 'save'); await rt.settle();
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  const saved2 = world.settingsPosts[world.settingsPosts.length - 1];
  ok(saved2 && saved2.settings.tags.enabled === false, '开关改动随保存写入（tags.enabled=false）');
  ok(saved2 && saved2.baseStamp && saved2.baseStamp.unified === 'music-stamp-after', '第二次保存用服务端返回的新 stamp（不会拿旧戳被误判冲突）');

  // 保存失败：如实报错，脏状态保留
  world.failPost = 'settings';
  const langSel2 = visibleNodes(tree).find((n) => n.type === 'select' && n.props && n.props['aria-label'] === '听写默认语言');
  await changeNode(tree, langSel2, 'en');
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  await clickAction(tree, 'save'); await rt.settle();
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  vs = visibleNodes(tree);
  const badNotice = vs.find((n) => n.props && n.props['data-hear-notice'] === 'bad');
  ok(Boolean(badNotice) && textOf(badNotice).includes('保存失败') && textOf(badNotice).includes('CLAP 权重未下载') && textOf(badNotice).includes('装不上不影响 BPM/调性'), '保存失败如实显示 error + hint（不静默）', badNotice ? textOf(badNotice) : 'no notice');
  ok(vs.some((n) => n.props && n.props['data-hear-dirty'] === '1'), '保存失败后脏状态保留（草稿不丢）');
  world.failPost = null;

  // ── D. 真实自检/启动/停止/念笔记/释放租约 + 失败如实 ─────────────────────────────
  world.data = makeMusicData();
  tree = await renderMusic();
  await clickAction(tree, 'test-tags'); await rt.settle(); tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  ok(world.musicPosts.some((p) => p.action === 'test-tags'), '测标签 POST /music {action:"test-tags"}');
  let testLine = visibleNodes(tree).find((n) => n.props && n.props['data-hear-test-result'] === '1');
  ok(Boolean(testLine) && norm(textOf(testLine)).includes('最近测试：标签 · BPM 92 · C major · 123ms'), '测标签结果显示真实 BPM/调性/耗时', testLine ? textOf(testLine) : '');
  await clickAction(tree, 'test-clap'); await rt.settle(); tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  testLine = visibleNodes(tree).find((n) => n.props && n.props['data-hear-test-result'] === '1');
  ok(Boolean(testLine) && norm(textOf(testLine)).includes('最近测试：CLAP · 2 个标签 · 88ms'), '测 CLAP 结果显示标签数/耗时');
  await clickAction(tree, 'test-identify'); await rt.settle(); tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  vs = visibleNodes(tree);
  testLine = vs.find((n) => n.props && n.props['data-hear-test-result'] === '1');
  ok(Boolean(testLine) && norm(textOf(testLine)).includes('最近测试：识曲失败') && norm(textOf(testLine)).includes('没有 AcoustID key'), '测识曲失败如实显示（error + hint）', testLine ? textOf(testLine) : '');
  ok(vs.some((n) => n.props && n.props['data-hear-notice'] === 'bad' && textOf(n).includes('没有 AcoustID key')), '自检失败有内联错误条（不假装成功）');
  // 刷新按钮走 ?refresh=1；重新读取丢弃未保存改动
  world.requests.length = 0;
  await clickAction(tree, 'refresh'); await rt.settle();
  ok(world.requests.some((r) => r.method === 'GET' && r.url.includes('/api/music?refresh=1')), '刷新状态走 GET /music?refresh=1（强制重读 hear）');
  tree = await renderMusic();
  await clickAction(tree, 'reset'); await rt.settle();
  ok(world.toasts.some((t) => t.includes('已重新读取')), '重新读取给出反馈');

  // 深度听懂：未安装时启动/停止禁用；安装后真实 POST deep-start / deep-stop
  world.data = makeMusicData();
  tree = await renderMusic();
  vs = visibleNodes(tree);
  ok(vs.find((n) => n.props && n.props['data-hear-action'] === 'deep-start').props.disabled === true && vs.find((n) => n.props && n.props['data-hear-action'] === 'deep-stop').props.disabled === true, '深度听懂未安装/未运行时启动与停止禁用（不假启动）');
  ok(vs.some((n) => textOf(n).includes('未安装')) && vs.some((n) => textOf(n).includes('装不上不影响 CLAP')), '深度听懂状态与说明来自真实数据');
  world.data.deepListen = Object.assign({}, world.data.deepListen, { installed: true, enabled: true, running: false, status: 'ready' });
  tree = await renderMusic();
  const deepStart = visibleNodes(tree).find((n) => n.props && n.props['data-hear-action'] === 'deep-start');
  ok(deepStart.props.disabled === false, '已安装且开启时「启动」可用');
  await deepStart.props.onClick(); await rt.settle();
  ok(world.musicPosts.some((p) => p.action === 'deep-start'), '启动深度听懂 POST /music {action:"deep-start"}');
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  ok(world.toasts.some((t) => t.includes('深度听懂已启动')), '启动成功 toast');
  ok(norm(textOf(tree)).includes('显存 6100 MiB') && norm(textOf(tree)).includes('运行中'), '启动后状态回读为运行中 + 显存');
  const deepStop = visibleNodes(tree).find((n) => n.props && n.props['data-hear-action'] === 'deep-stop');
  ok(deepStop.props.disabled === false, '运行中「停止」可用');
  await deepStop.props.onClick(); await rt.settle();
  ok(world.musicPosts.some((p) => p.action === 'deep-stop'), '停止深度听懂 POST /music {action:"deep-stop"}');
  ok(world.toasts.some((t) => t.includes('深度听懂已停止')), '停止成功 toast');
  world.toasts = []; world.musicPosts.length = 0; world.failPost = 'deep-start';
  world.data.deepListen = Object.assign({}, world.data.deepListen, { installed: true, enabled: true, running: false });
  tree = await renderMusic();
  await clickAction(tree, 'deep-start'); await rt.settle();
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  ok(visibleNodes(tree).some((n) => n.props && n.props['data-hear-notice'] === 'bad' && textOf(n).includes('启动失败') === false && textOf(n).includes('CLAP 权重未下载')), '深度听懂失败如实进错误条（来自真实返回的 error/hint）');
  world.failPost = 'deep-stop';
  await clickAction(tree, 'deep-stop'); await rt.settle();
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  ok(world.toasts.some((t) => t.startsWith('✗')) || visibleNodes(tree).some((n) => n.props && n.props['data-hear-notice'] === 'bad'), '失败动作不静默');
  world.failPost = null;

  // TTS 与念最近一条
  world.data = makeMusicData();
  tree = await renderMusic();
  vs = visibleNodes(tree);
  ok(vs.find((n) => n.props && n.props['data-hear-action'] === 'speak').props.disabled === true && visibleText(tree).includes('先打开 TTS 开关') && !byType(tree, 'audio').length, 'TTS 关闭时「念最近一条」禁用、提示先打开开关、不渲染试听条');
  world.data.tts = Object.assign({}, world.data.tts, { enabled: true }); world.data.config.tts.enabled = true;
  tree = await renderMusic();
  const speakBtn = visibleNodes(tree).find((n) => n.props && n.props['data-hear-action'] === 'speak');
  ok(speakBtn.props.disabled === false, 'TTS 已开启时「念最近一条」可用');
  await speakBtn.props.onClick(); await rt.settle();
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  ok(world.musicPosts.some((p) => p.action === 'speak'), '念最近一条 POST /music {action:"speak"}');
  const audio = byType(tree, 'audio')[0];
  ok(Boolean(audio) && hasClass(audio, 'qbw-music-audio') && String(audio.props.src).endsWith('/api/music/media/tts-test.wav'), '念笔记成功后渲染真实试听条（/music/media）');
  ok(visibleNodes(tree).some((n) => n.props && n.props['data-hear-speak-result'] === '1' && textOf(n).includes('1.2s · 12 字 · 缓存')), '念笔记结果显示时长/字数/缓存');

  // 释放 GPU 租约走 /video lease-release
  world.data = makeMusicData(); world.requests.length = 0;
  tree = await renderMusic();
  const leaseBtn = findAll(tree, (n) => n.props && n.props['data-cap-lease-release'] === 'music')[0];
  ok(Boolean(leaseBtn) && leaseBtn.props.disabled === false, 'GPU 租约被持有时「释放租约」可用');
  await leaseBtn.props.onClick(); await rt.settle();
  ok(world.requests.some((r) => r.url.endsWith('/api/video') && r.method === 'POST' && r.body && r.body.action === 'lease-release'), '释放租约 POST /video {action:"lease-release"}（既有真实接口）');
  ok(world.toasts.some((t) => t.includes('已释放显存租约')), '释放租约成功 toast');
  world.requests.length = 0; tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  ok(findAll(tree, (n) => n.props && n.props['data-cap-lease-release'] === 'music')[0].props.disabled === true, '租约空闲后按钮禁用（状态真实回读）');
  ok(world.requests.every((r) => r.url.startsWith('/dsh-genzai-sim-agi/api/music')), '整个交互过程除 /video lease-release 外只访问 /api/music（零云端/零其他出网）', JSON.stringify(world.requests.map((r) => r.url)));

  // 旧功能：去观影/去发声入口 + 高级折叠里的按钮可点（goTab 真触发）
  const goVideo = findAll(tree, (n) => n.props && n.props['data-hear-action'] === 'go-video')[0];
  ok(Boolean(goVideo) && findAll(tree, (n) => n.props && n.props['data-hear-action'] === 'go-voice').length === 1, '旧入口路由按钮保留：去观影页 / 去发声页');
  goVideo.props.onClick(); await rt.settle();
  ok(world.goTabs.includes('video'), '「去观影页看边车与模型」调用 goTab("video")');

  // 曲库搜索与来源筛选（客户端过滤旧数据，不发请求）
  tree = await renderMusic();
  world.requests.length = 0;
  const search = visibleNodes(tree).find((n) => n.type === 'input' && n.props && n.props['aria-label'] === '搜索曲库');
  ok(Boolean(search) && search.props.placeholder === '搜索标题 / 来源 / 笔记', '曲库搜索框存在');
  await changeNode(tree, search, 'AI 歌');
  tree = await rt.render(h(pages.MusicTab, { toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) }));
  const libCard = findAll(tree, (n) => n.props && n.props['data-rw-card'] === 'hear-library')[0];
  ok(Boolean(libCard) && visibleText(libCard).includes('AI 歌 · 第一版') && !visibleText(libCard).includes('翻唱《哪里都是你》'), '曲库搜索按标题/来源/笔记过滤（AI 歌 命中，另一首被过滤）');
  ok(world.requests.length === 0, '曲库搜索只在前端过滤（不发新请求）');
}

// ══ E. 缺数据/错误态：不写死可用、失败如实、可重试 ═══════════════════════════════
{
  world.data = makeMusicData(); delete world.data.hear;
  let tree = await renderMusic();
  let grid = findAll(tree, (n) => n.props && n.props['data-hear-grid'] === 'models')[0];
  let gridText = norm(textOf(grid));
  ok((gridText.match(/未读取/g) || []).length >= 5 && !gridText.includes('已就绪'), 'hear 缺失时状态卡一律「未读取」（不写死可用）');
  ok(norm(textOf(findAll(tree, (n) => n.props && n.props['data-hero'] === 'hear-now')[0])).includes('状态未读取'), 'hear 缺失时状态条如实「状态未读取」');
  ok(norm(textOf(tree)).includes('接口没有返回新听音栈状态（hear）'), 'hear 缺失时说明原因');

  world.data = makeMusicData(); world.failGet = 500;
  tree = await renderMusic();
  ok(norm(textOf(tree)).includes('听音状态读取失败') && norm(textOf(tree)).includes('曲库文件不会动') && norm(textOf(tree)).includes('重试'), '500 错误态：error + hint + 重试');
  ok(byClass(tree, 'qbw-hear-grid').length === 0, '读不到状态时不渲染假的状态卡/假设置');
  world.failGet = 404;
  tree = await renderMusic();
  ok(norm(textOf(tree)).includes('听音状态接口还没就绪') && norm(textOf(tree)).includes('宿主重启后生效') && !norm(textOf(tree)).includes('听音状态读取失败'), '404 中性兜底（不报红）');
  world.failGet = null; world.data = makeMusicData();
  tree = await renderMusic();
  const retry = byType(tree, 'button').find((b) => norm(textOf(b)) === '重试');
  ok(Boolean(retry) === false, '加载成功后错误态消失（无残留重试页）');

  // 语言选旧值 ko（历史配置）：如实提示本地 Fun-ASR 不支持，仍允许保存/保留显示
  world.data.config.language = 'ko'; world.data = makeMusicData(); world.data.config.language = 'ko';
  tree = await renderMusic();
  const vText = visibleText(tree);
  ok(vText.includes('本地 Fun-ASR-Nano 不支持该语言：调用会明确报错，不会静默降级'), '历史语言 ko 仍显示并就地提示本地 Fun-ASR 不支持（不静默改值）');
  const sel = visibleNodes(tree).find((n) => n.type === 'select' && n.props && n.props['aria-label'] === '听写默认语言');
  ok(sel && sel.props.value === 'ko', '历史值 ko 原样回填（不偷偷改成 auto）');
  ok(visibleNodes(tree).some((n) => n.props && n.props['data-hear-language-warn'] === '1'), '语言警告条可见');

  // CLAP 就绪时：四组 top3 / 摘要来自真实 tags 数据
  world.data = makeMusicData();
  world.data.tags.clap = { enabled: true, packageReady: true, checkpointReady: true, ready: true, kind: 'native', sizeLabel: '586 MB' };
  world.data.tags.groups = { emotion: [{ label: '治愈', score: 0.72 }, { label: '温暖', score: 0.61 }], instruments: [{ label: '钢琴', score: 0.84 }, { label: '弦乐', score: 0.58 }], genre: [{ label: '流行', score: 0.70 }], scene: [{ label: '睡前', score: 0.63 }] };
  world.data.tags.labelSummary = '情绪 治愈/温暖 · 乐器 钢琴/弦乐 · 流派 流行 · 场景 睡前';
  tree = await renderMusic();
  const all = norm(textOf(tree));
  ok(all.includes('CLAP 就绪（transformers 原生）') && all.includes('情绪/乐器/流派/场景 4/4') && all.includes('情绪 治愈/温暖 · 乐器 钢琴/弦乐'), 'CLAP 就绪：状态按 native 区分 + 分组计数 + 摘要');
  ok(all.includes('治愈 72% · 温暖 61%') && all.includes('钢琴 84% · 弦乐 58%') && all.includes('流行 70%') && all.includes('睡前 63%'), '标签明细四组 top3 来自真实分数');
  // 空曲库/空笔记：真实空态，不造假记录
  world.data = makeMusicData();
  world.data.library = Object.assign({}, world.data.library, { songs: 0, notes: 0, recentTagged: 0, rows: [], recent: [] });
  tree = await renderMusic();
  ok(visibleText(tree).includes('还没有曲…') && visibleText(tree).includes('还没有听懂笔记') && visibleText(tree).includes('0 首'), '空曲库/空笔记显示真实空态与 0 计数');
}

// ══ F. 静态契约：不造假开关、不自动云、不自动发送、不手改产物 ═══════════════════════
{
  const ui = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui');
  const music = fs.readFileSync(path.join(ui, '16z-capability-music.js'), 'utf8');
  const budget = fs.readFileSync(path.join(ui, '16z-budget-card.js'), 'utf8');
  const app = fs.readFileSync(path.join(ui, '17-app.js'), 'utf8');
  const token = fs.readFileSync(path.join(ui, '14-token.js'), 'utf8');
  const css = fs.readFileSync(path.join(ui, 'console.css'), 'utf8');
  ok(music.includes('capabilityGpuExtraNode') && !music.includes('h(CapabilityPage') && !music.includes('prefaceNode'), '听音页不再用「旧通用页 + 只读前言卡」：独立布局 + 复用 GPU 条');
  ok(music.includes('music/settings') && music.includes('baseStamp') && music.includes('music/test-tags') && music.includes('music/test-clap') && music.includes('music/test-identify') && music.includes('music/deep-start') && music.includes('music/deep-stop') && music.includes('music/speak'), '旧动作注册全部保留（settings/三测试/deep 启停/speak）');
  ok(music.includes('/video') && music.includes('lease-release') && music.includes('setInterval') && music.includes('10000'), '既有 lease-release 与 10s 轮询保留');
  ok(!/fetch\(/.test(music.replace(/api\(/g, '')) && !music.includes('localStorage'), '听音页只走 api()，不自己 fetch、不写 localStorage');
  ok(!/自动(启用|开启)云端|autostart.*cloud|enableCloud/i.test(music), '页面无「自动启用云端」逻辑/入口');
  for (const banned of ['/dashscope', '/volcengine', 'https://']) ok(!music.includes(banned), `页面不含云端地址/外链：${banned}`);
  ok(!/Mirli.*(启动|停止|重启)/.test(music.replace(/\n/g, ' ')) || /不提供它的启停/.test(music), 'Mirli 只是只读状态，不提供假启停按钮');
  ok(!/h\(Btn,\s*\{[^}]*onClick:[^}]*\},\s*"(安装|下载|启用云端|连接 Mirli)"/.test(music), '没有「安装/下载/启用云端/连接 Mirli」这类假按钮');
  ok(!/CapabilityBudget|data-cap-section["']?\s*:\s*["']budget/.test(music), '听音页不再挂能力与额度卡');
  ok(!/CapabilityBudgetSlot|CAPABILITY_BUDGET_SKILL_TABS/.test(budget) && !/CapabilityBudgetSlot/.test(app), '技能页共享额度槽位已删（源码无残留）');
  ok(token.includes('h(CapabilityBudgetCard, { id: "tokens-budget", toast })') && (token.match(/h\(CapabilityBudgetCard,/g) || []).length === 1, 'TokenTab 唯一挂载额度卡（id=tokens-budget）');
  ok(app.includes('h(PageErrorBoundary, { key: tab },\n              renderTab())'), 'Shell 页槽只渲染 renderTab()');
  ok(css.includes('.qbw-hear-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))') && css.includes('.qbw-hear-results{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr)') && css.includes('@media(max-width:1180px){') && css.includes('@media(max-width:820px){'), '听音页 CSS：3 列状态卡 / 两栏设置 / 结果区 + 1100/760 响应式');
  ok(!/\.qbw-hear-(grid|results|hero|card)[^{]*\{[^}]*height\s*:\s*100%/.test(css) && !/height\s*:\s*["']100%["']/.test(music), '听音页不写 height:100%（网格靠 stretch）');
  const hearBlock = css.slice(css.indexOf('P76-FIX：听音页重做'));
  ok(hearBlock.length > 1500 && !/#[0-9a-fA-F]{3,8}\b/.test(hearBlock.replace(/\/\*[\s\S]*?\*\//g, '')) && !/rgba?\(/.test(hearBlock.replace(/\/\*[\s\S]*?\*\//g, '')), '听音页 CSS 只用 --qbw-* token（无写死 hex/rgb）');
  ok(music.includes('data-hear-page') && source.includes('data-hear-page'), '构建产物 lib/client.js 含新听音页（已重建，不手改）');
  ok(!source.includes('CapabilityBudgetSlot'), '构建产物不再含 CapabilityBudgetSlot');
}

if (failures.length) { console.error(`\n❌ test-p76fix-pages-ui 失败 ${failures.length} 项（通过 ${passed} 项）`); process.exit(1); }
console.log(`✅ test-p76fix-pages-ui 通过：${passed} 项断言（额度卡唯一位置 + 听音页首屏可见真设置/真实状态/真自检 + 零自动云端）`);
process.exit(0);

// 找到包裹某复选框的 <label> 文本（用于断言“情绪/乐器/流派/场景”四个分组框）
function textOfParentCheck(tree, node) {
  let found = '';
  const visit = (n) => {
    if (!n || typeof n !== 'object') return false;
    if (Array.isArray(n)) { for (const c of n) if (visit(c)) return true; return false; }
    if (n.type === 'label' && (n.children || []).some((c) => c === node)) { found = norm(textOf(n)); return true; }
    for (const c of n.children || []) if (visit(c)) return true;
    return false;
  };
  visit(tree);
  return found;
}
