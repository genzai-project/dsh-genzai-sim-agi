#!/usr/bin/env node
// @domain ui
// @gate
/**
 * @file scripts/test-p76fix-voice-ui.mjs
 * @role P76-FIX 阶段 S3 新门禁（离线；零外网、零真实付费、零真实 data 写入）：
 *   A. 发声页只留新架构：源码/产物无旧兼容组件、旧语音包/旧云端表单/旧接口引用；运行渲染无旧展示/兜底文案；
 *      hero + 4 张状态卡来自 voiceCenter（/voice/capabilities）；云端来源卡（MiniMax 只读 + 火山引擎配置）；
 *      不挂第二张能力与额度卡；去「用量与额度」入口真触发 goTab("tokens")。
 *   B. 火山引擎备选（cloud.volcengine.tts）新架构配置：GET 脱敏 → 保存（密码框留空不改 AccessKey、新值加密写盘、
 *      不回显）→ 刷新后凭据齐全/未配置；检查填写（不发送请求）/错误校验/清除 AccessKey；所有请求都在本机白名单。
 *   C. 后端：新主人配置模块校验/落盘（临时文件 + 注入 fake codec 的 DPAPI 加密）→ voiceCenter 与
 *      voice-hooks 读同一份凭据得到 ready/unconfigured；旧发送链路（send-chain / pet-chat 的读取方式）读到同一份
 *      解密后凭据；新主人路由：非主人/渠道令牌 403、方法 405、坏 JSON 400；cloud.minimax.tts 默认关闭、
 *      无额度/未启用时显式请求也被拒且 fetch 零调用；退役的旧 /api/voice/cloud/* UI 接口 410。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'client.js');
const VOICE_UI = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', '11-persona-memory.js');
const source = fs.readFileSync(CLIENT, 'utf8');
const voiceSrc = fs.readFileSync(VOICE_UI, 'utf8');

let passed = 0; const failures = [];
const ok = (cond, label, extra = '') => { if (cond) passed += 1; else { failures.push(label); console.error(`❌ ${label}${extra ? ` — ${String(extra).slice(0, 300)}` : ''}`); } };
const norm = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const tempDirs = [];
function tempDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `genzai-p76fix-s3-${tag}-`));
  if (!path.basename(d).startsWith('genzai-p76fix-s3-')) throw new Error('tmp dir out of bounds');
  tempDirs.push(d);
  return d;
}

// ══ A0. 源码/产物静态契约 ═════════════════════════════════════════════════════════
{
  for (const gone of ['function CloudStats(', 'function CloudForm(', 'function LegacyVoicePanel(', 'LegacyVoicePanel', 'voice-legacy-compat', 'data-voice-legacy', 'plainCards', 'qbw-qq-mini', 'qbw-voice-pick', '/voice/cloud/', '/voice/packs', '/voice/tts-check', '/voice/rules', '兼容区', '兼容期', '旧语音包', '旧云端', 'paint_music', 'home_music', '测试连接']) {
    ok(!voiceSrc.includes(gone), `发声页源码不再含旧前端/旧兼容/旧接口引用：${gone}`);
  }
  for (const gone of ['LegacyVoicePanel', 'voice-legacy-compat', 'data-voice-legacy', 'function CloudForm(', 'function CloudStats(', 'function plainCards']) {
    ok(!source.includes(gone), `重建产物 lib/client.js 不再含旧发声组件/标记：${gone}`);
  }
  const endpoints = [...voiceSrc.matchAll(/api\(\s*"([^"]+)"/g)].map((m) => m[1].split('?')[0]);
  const uniq = [...new Set(endpoints)].sort();
  // P80-S8：发光页新增两个只读接口（Mirli 健康来自 /capabilities/status；「她的声音」档案走 /voice/profile GET）。
  ok(JSON.stringify(uniq) === JSON.stringify(['/capabilities/budget', '/capabilities/status', '/voice/capabilities', '/voice/profile', '/voice/providers/cloud.volcengine.tts/config']), '发声页只调用新接口：能力状态（只读）、额度只读、火山备选配置、Mirli 状态（只读）、她的声音档案（只读）', JSON.stringify(uniq));
  ok(voiceSrc.includes('function VoiceVolcConfigForm(') && voiceSrc.includes('function VoiceTab({ toast, goTab })'), '新组件 VoiceVolcConfigForm + VoiceTab({ toast, goTab }) 存在');
  ok(!/fontSize\s*:/.test(voiceSrc), '发声页源码不使用内联字号（全部走样式类与 token）');
  ok(voiceSrc.includes('data-voice-refresh') && voiceSrc.includes('data-voice-go-budget') && voiceSrc.includes('data-voice-volc-save') && voiceSrc.includes('data-voice-volc-check') && voiceSrc.includes('data-voice-volc-clear'), '新交互钩子（刷新/去额度/保存/本地检查/清除 AccessKey）都在源码中');
  const css = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'src-ui', 'console.css'), 'utf8');
  for (const cls of ['.qbw-v3 .qbw-voice-page', '.qbw-v3 .qbw-voice-grid .qbw-status-card', '.qbw-v3 .qbw-voice-provider', '.qbw-v3 .qbw-voice-formgrid', '.qbw-v3 .qbw-voice-budgetbar']) ok(css.includes(cls), `console.css 有发声页新样式：${cls}`);
  ok(!/\.qbw-voice-[^{]*\{[^}]*height\s*:\s*100%/.test(css), '发声页新样式不写死整高（不用 height:100%）');
  // 旧桥接 UI 专用接口退役；内部 /activate 仍在源码里
  const bridgeVoice = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'routes', 'voice.js'), 'utf8');
  ok(bridgeVoice.includes('VOICE_CLOUD_ENDPOINT_RETIRED') && !bridgeVoice.includes("sub === '/config'") && !bridgeVoice.includes("sub === '/test'") && !bridgeVoice.includes("sub === '/usage'") && bridgeVoice.includes("sub === '/activate'"), '桥接旧 /api/voice/cloud 的 config/usage/test 已退役（410）；/activate 仅留内部发送链路');
  ok(!bridgeVoice.includes('synthesizeVolcToFile') && !bridgeVoice.includes('saveVoiceCloudSettings'), '桥接不再承载旧 UI 配置保存/真实合成试音');
  const centerSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'voice-center.js'), 'utf8');
  ok(centerSrc.includes('readVoiceCloudSettings(voiceCloudFile(path.join(dataHome') && !centerSrc.includes('旧 voice-cloud.json'), 'voiceCenter 默认读取同一份 DPAPI 配置判断火山备选 ready/unconfigured；提示不再写旧 voice-cloud');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'index.js'), 'utf8');
  ok(indexSrc.includes('createVoiceCenter({') && /readVolcSettings:\s*\(\)\s*=>\s*readVoiceCloudSettings\(voiceCloudFile\(path\.join\(QQ_STATE_DIR\)\)\)/.test(indexSrc), 'index.js 把火山备选真实配置读取注入 voiceCenter（已配置不再恒显示未配置）');
  const hooksSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'voice-hooks.js'), 'utf8');
  ok(!/旧「云端语音|旧 voice-cloud|旧云端语音设置/.test(hooksSrc), 'voice-hooks 提示已改为发声页新架构配置来源，不再指向旧表单');
}

// ══ 极小 React 运行时（hooks + effect + 可重复渲染；与 test-p76fix-pages-ui 同款）════════════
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
function visibleNodes(tree) { const out = []; walk(tree, (n, hidden) => { if (!hidden && n && n.props) out.push(n); }); return out; }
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

// ══ B. fetch 全内存 mock（只认三条本机新接口；其它一律记 unexpected）══════════════════
const mkResp = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
const baseVoice = {
  ok: true, schemaVersion: 1, checkedAt: '2026-12-20T01:30:00.000Z',
  local: { speak: { state: 'ready', model: 'audiocpp-voxcpm2', format: 'wav', maxInputChars: 300, label: '本地说话（VoxCPM2 · 免费 · 默认音色）', reasons: [] }, models: {}, depsReady: { cli: true, model: true }, notes: [] },
  sing: { state: 'unconfigured', adapters: [], reason: 'sing 仍没有已验活的适配器；ACE-Step 是歌曲生成（归 song），不能冒充唱歌', hint: 'sing 当前版本不做' },
  song: { state: 'unconfigured', adapters: [], reason: '权重已安装，但本机运行时冒烟失败（加载阶段崩溃，未产出音频）；歌唱/歌曲暂不可用，未注册为可用', hint: 'ACE-Step 权重已保留；等上游运行时修复', verified: false },
  cloud: { providers: [
    { id: 'cloud.minimax.tts', role: 'primary', registered: true, state: 'unconfigured', pricingKnown: true, currency: 'CNY', unit: 'char', selectedOnly: true, autoOnFailure: false, configurable: false, credentialRef: 'MINIMAX_API_KEY', models: [{ id: 'speech-2.8-hd', unitPriceMicros: 350 }, { id: 'speech-2.8-turbo', unitPriceMicros: 200 }], reasons: [{ code: 'MINIMAX_CREDENTIAL_MISSING', hint: 'DSH 凭据里没有 MINIMAX_API_KEY；未配置不会发起任何云端请求' }] },
    { id: 'cloud.volcengine.tts', role: 'backup', registered: true, state: 'unconfigured', pricingKnown: true, currency: 'CNY', unit: 'char', selectedOnly: true, autoOnFailure: false, configurable: true, models: [{ id: 'volc-seed-icl-2.0', unitPriceMicros: 300 }], reasons: [{ code: 'VOLC_TTS_NOT_CONFIGURED', hint: '火山备选未配置：在发声页填写 AppID / AccessKey / 音色 ID（保存在本机加密配置）；未配置不会发起任何云端请求' }] },
  ], music: { state: 'unavailable', reason: 'MiniMax 音乐生成 API 不再面向新用户；未注册云歌曲适配器' }, pricingNote: '', uploadPolicy: '' },
  routing: { capability: 'speak', default: { adapter: 'local.audiocpp.tts', model: 'audiocpp-voxcpm2', origin: 'local', billable: false }, sing: null, song: null, fallback: { cloudAutoOnFailure: false, cloudDefaultOff: true, localPrimary: true, paidNeedsExplicitOwner: true } },
  legacy: {}, noAutoSend: '',
};
const baseBudget = { schemaVersion: 1, currency: 'CNY', limits: { perTaskMicros: 2000000, dailyMicros: 20000000, monthlyMicros: 200000000 }, paidAdapters: {} };
const world = {
  voice: null, budget: null,
  volc: null, secret: '', disk: '',
  requests: [], posts: [], toasts: [], goTabs: [], unexpected: [],
  failVoiceGet: false, failConfigGet: false, failPost: null,
};
function resetWorld({ withSavedKey = false, paid = {} } = {}) {
  world.voice = JSON.parse(JSON.stringify(baseVoice));
  world.budget = JSON.parse(JSON.stringify(baseBudget));
  world.budget.paidAdapters = JSON.parse(JSON.stringify(paid));
  world.volc = withSavedKey
    ? { providerId: 'cloud.volcengine.tts', role: 'backup', appId: 'app-existing', speaker: 'S_existing', resource: 'seed-icl-2.0', resourceIsDefault: true, hasAccessKey: true, configured: true }
    : { providerId: 'cloud.volcengine.tts', role: 'backup', appId: '', speaker: '', resource: 'seed-icl-2.0', resourceIsDefault: true, hasAccessKey: false, configured: false };
  world.secret = withSavedKey ? 'AK-EXISTING-SECRET-123456' : '';
  world.disk = world.secret ? 'dpapi:test:' + Buffer.from(world.secret, 'utf8').toString('base64') : '';
  if (world.volc.configured) world.voice.cloud.providers[1].state = 'ready';
  world.requests = []; world.posts = []; world.toasts = []; world.goTabs = []; world.unexpected = [];
  world.failVoiceGet = false; world.failConfigGet = false; world.failPost = null;
}
function stateOfVolc() { return world.volc.configured ? 'ready' : 'unconfigured'; }
async function fetchStub(url, init = {}) {
  const u = String(url); const method = String(init && init.method || 'GET').toUpperCase();
  let body = null; try { body = init && init.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
  world.requests.push({ url: u, method, body });
  if (u.includes('/api/voice/capabilities')) {
    if (world.failVoiceGet) return mkResp({ ok: false, code: 'VOICE_CENTER_FAILED', error: '读不到发声状态（已脱敏）' }, 500);
    const out = JSON.parse(JSON.stringify(world.voice)); if (u.includes('force=1')) out.force = true;
    return mkResp(out);
  }
  if (u.includes('/api/capabilities/budget')) return mkResp({ ok: true, budget: JSON.parse(JSON.stringify(world.budget)) });
  // P80-S8：发声页的 Mirli 只读健康（/capabilities/status 过滤 local.mirli.tts）。
  if (u.includes('/api/capabilities/status')) {
    return mkResp({ ok: true, adapters: [
      { id: 'local.audiocpp.tts', displayName: '本地说话（VoxCPM2）', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false }, health: { state: 'ready', reasons: [] } },
      { id: 'local.mirli.tts', displayName: '本地说话 · Mirli（VoxCPM2 / CosyVoice3 克隆）', kind: 'model', origin: 'local', billable: false, enabled: true, cost: { billable: false }, capabilities: [{ id: 'speak', models: [{ id: 'mirli-voxcpm2' }, { id: 'mirli-cosyvoice3' }] }], health: { state: 'ready', reasons: [] } },
    ] });
  }
  // P80-S8：「她的声音」只读档案（GET /voice/profile）；本测试只关心它不打乱白名单。
  if (u.includes('/api/voice/profile')) {
    if (method !== 'GET') { world.unexpected.push({ url: u, method }); return mkResp({ ok: false, error: 'unexpected write' }, 404); }
    return mkResp({ ok: true, characterId: 'c1', engine: 'mirli-cosyvoice3', profile: { state: 'missing', engine: 'mirli-cosyvoice3', configured: false, hasReference: false, format: '', durationMs: 0, bytes: 0, referenceText: '', voiceIdBound: false, createdAt: '', updatedAt: '', reason: '还没有配置她的声音（没有音色档案）' }, recycled: [], limits: { maxBytes: 10485760, maxDurationMs: 60000 }, hint: '' });
  }
  if (u.includes('/api/voice/providers/cloud.volcengine.tts/config')) {
    if (method === 'GET') {
      if (world.failConfigGet) return mkResp({ ok: false, code: 'VOICE_PROVIDER_CONFIG_UNAVAILABLE', error: '发声配置存储未装配', hint: '重启 DSH 后再试' }, 500);
      return mkResp({ ok: true, providerId: 'cloud.volcengine.tts', role: 'backup', state: stateOfVolc(), config: JSON.parse(JSON.stringify(world.volc)) });
    }
    world.posts.push(JSON.parse(JSON.stringify(body)));
    if (world.failPost === 'server') return mkResp({ ok: false, code: 'VOICE_PROVIDER_SAVE_FAILED', error: '保存失败（已脱敏）', hint: '稍后重试' }, 500);
    if (world.failPost === 'invalid') return mkResp({ ok: false, code: 'VOICE_PROVIDER_INVALID_ARGS', error: 'AppID 格式不合法', hint: '1–120 位字母、数字、下划线或连字符' }, 400);
    const b = body || {};
    if (b.appId !== undefined) world.volc.appId = String(b.appId).trim();
    if (b.speaker !== undefined) world.volc.speaker = String(b.speaker).trim();
    if (b.resource !== undefined) world.volc.resource = String(b.resource).trim() || 'seed-icl-2.0';
    if (Object.prototype.hasOwnProperty.call(b, 'accessKey')) {
      const k = String(b.accessKey || '').trim();
      if (k) { world.secret = k; world.volc.hasAccessKey = true; world.disk = 'dpapi:test:' + Buffer.from(k, 'utf8').toString('base64'); }
      else { world.secret = ''; world.volc.hasAccessKey = false; world.disk = ''; }
    }
    if (b.clearAccessKey === true) { world.secret = ''; world.volc.hasAccessKey = false; world.disk = ''; }
    world.volc.resourceIsDefault = world.volc.resource === 'seed-icl-2.0';
    world.volc.configured = Boolean(world.volc.appId && world.volc.hasAccessKey && world.volc.speaker);
    world.voice.cloud.providers[1].state = stateOfVolc();
    world.voice.checkedAt = '2026-12-20T02:00:00.000Z';
    return mkResp({ ok: true, providerId: 'cloud.volcengine.tts', role: 'backup', state: stateOfVolc(), config: JSON.parse(JSON.stringify(world.volc)), savedFields: Object.keys(b) });
  }
  world.unexpected.push({ url: u, method });
  return mkResp({ ok: false, error: 'unexpected request' }, 404);
}

// 加载真实 lib/client.js（仅本机 mock fetch；不碰真实 DSH/data）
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
// 审查用 fetch：只记录、不联网（真实网络被替换为本文件的 fetchStub）。
const run = new Function('window', 'document', 'navigator', 'localStorage', 'fetch', 'AbortSignal', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source);
run(windowStub, documentStub, { clipboard: { writeText: async () => {} }, userAgent: 'node' }, windowStub.localStorage, fetchStub, { timeout: () => ({}) }, { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval, clearInterval);
if (!windowStub.__factory) { console.error('❌ 没捕获到 ModuleLoader factory'); process.exit(1); }
const moduleExports = windowStub.__factory((name) => { if (name === 'react') return React; throw new Error(`未预期的 require(${name})`); });
const pages = moduleExports.__pages ?? {};
const VoiceTab = pages.VoiceTab;
ok(typeof VoiceTab === 'function', 'lib/client.js 导出 VoiceTab');

const props = () => ({ toast: (m) => world.toasts.push(String(m)), goTab: (t) => world.goTabs.push(String(t)) });
async function renderVoice() {
  const tree = await rt.render(h(VoiceTab, props()));
  return tree;
}
const volcInput = (tree, key) => {
  const wrap = findAll(tree, (n) => n.props && n.props['data-voice-volc-field'] === key)[0];
  return wrap ? findAll(wrap, (n) => n.type === 'input')[0] : undefined;
};
async function changeInput(tree, node, value) {
  if (!node) throw new Error('missing input');
  node.props.onChange({ target: { value } });
  await rt.settle();
  return renderVoice();
}
async function clickAttr(tree, attr, value) {
  const nodes = findAll(tree, (n) => n.props && n.props[attr] !== undefined && (value === undefined || n.props[attr] === value));
  const node = nodes[0];
  if (!node) throw new Error(`missing ${attr}=${value}`);
  await node.props.onClick();
  await rt.settle();
  return renderVoice();
}

// ══ B1. 首屏：无旧兼容、新架构状态卡来自 voiceCenter、云端来源卡与配置表单 ═══════════════
{
  resetWorld({ paid: {} });
  rt.reset();
  let tree = await renderVoice();
  const root = findAll(tree, (n) => n.props && n.props['data-voice-page'] === 'speak')[0];
  ok(Boolean(root) && hasClass(root, 'qbw-voice-page') && hasClass(root, 'qbw-page'), '发声页根节点 = qbw-page qbw-voice-page（data-voice-page=speak）');
  const allText = norm(textOf(tree));
  const shownText = visibleText(tree);
  const forbidden = ['voice-legacy-compat', 'data-voice-legacy', 'LegacyVoicePanel', '兼容：旧语音包', '旧语音包', '旧云端', '兼容区', '兼容期', '旧画画音乐', 'paint_music', 'home_music', '语音自检', '测试连接', '触发规则', '本地模型', '运行状态与参数', '云端（火山引擎）', '触发谁', '频率上限', '保存触发规则'];
  for (const word of forbidden) ok(!allText.includes(word), `发声页渲染（含隐藏节点）不出现旧展示/兜底文案「${word}」`);
  ok(!shownText.includes('兼容') && !shownText.includes('旧'), '首屏可见文本不出现“兼容/旧”旧架构措辞');
  ok(!byAttr(tree, 'data-voice-legacy').length && !findAll(tree, (n) => n.props && n.props.id === 'voice-legacy-compat').length, '没有 data-voice-legacy / #voice-legacy-compat 旧兼容折叠区');
  ok(byType(tree, 'details').length === 0, '发声页没有 details 折叠（旧兼容/旧高级设置全部不渲染）');
  ok(byType(tree, 'a').length === 0, '发声页不渲染外链（无外跳控制台）');
  ok(!byAttr(tree, 'data-budget-save').length && !byAttr(tree, 'data-cap-section').length && !byClass(tree, 'qbw-capability-budget').length && !allText.includes('保存能力与额度') && !allText.includes('单任务上限'), '发声页不挂第二张能力与额度卡（无额度卡正文/保存按钮）');

  const hero = findAll(tree, (n) => n.props && n.props['data-hero'] === 'voice-now')[0];
  ok(Boolean(hero) && norm(textOf(hero)).includes('发声 · 现在能做什么') && norm(textOf(hero)).includes('本地说话就绪') && norm(textOf(hero)).includes('VoxCPM2'), '首屏状态条：页面职责 + 当前本地说话真实状态（来自 voiceCenter）');
  const refresh = byAttr(tree, 'data-voice-refresh')[0];
  ok(Boolean(refresh) && refresh.props.disabled !== true, '有「刷新状态」按钮');
  const reqBefore = world.requests.length;
  tree = await clickAttr(tree, 'data-voice-refresh', '1');
  const fresh = world.requests.slice(reqBefore);
  ok(fresh.some((r) => r.method === 'GET' && r.url.endsWith('/voice/capabilities?force=1')), '点刷新 → GET /voice/capabilities?force=1');
  ok(refresh !== byAttr(tree, 'data-voice-refresh')[0], '刷新后重新渲染出新树');

  const grid = byClass(tree, 'qbw-voice-grid')[0];
  ok(Boolean(grid) && grid.props['data-voice-cards'] === '4', '状态卡容器 data-voice-cards=4');
  const cards = findAll(grid, (n) => hasClass(n, 'qbw-status-card'));
  ok(cards.length === 4, '4 张对称状态卡（本地说话 / 唱歌 / 生成歌曲 / 云端备选）', `got ${cards.length}`);
  const cardValues = cards.map((c) => norm(textOf(findAll(c, (n) => hasClass(n, 'st-value'))[0])));
  ok(JSON.stringify(cardValues) === JSON.stringify(['已就绪', '未配置', '未配置', '0 / 2 已配置']), '4 张卡数值真实来自 voiceCenter（就绪/未配置/0-2 已配置，不写死可用）', JSON.stringify(cardValues));
  const gridText = norm(textOf(grid));
  for (const label of ['本地说话', '唱歌', '生成歌曲', '云端备选']) ok(gridText.includes(label), `状态卡标题：${label}`);
  ok(gridText.includes('权重已安装') && gridText.includes('冒烟失败') && gridText.includes('暂不可用'), '生成歌曲如实显示 ACESTEP 冒烟失败（unconfigured），不写成可用');
  ok(gridText.includes('本机没有独立的歌声合成') && gridText.includes('不能冒充唱歌'), '唱歌如实未配置，不用说话/歌曲冒充');
  ok(gridText.includes('MiniMax 主用、火山引擎备选') && gridText.includes('不会自动转云'), '云端备选卡说明主备与不自动转云');

  // 云端发声来源卡
  const providersBox = byAttr(tree, 'data-voice-providers')[0];
  ok(Boolean(providersBox), '云端发声来源卡 data-voice-providers 存在');
  const miniNode = findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.minimax.tts')[0];
  const volcNode = findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.volcengine.tts')[0];
  ok(Boolean(miniNode) && Boolean(volcNode), '来源卡分别呈现 cloud.minimax.tts（主用）与 cloud.volcengine.tts（备选）');
  const miniText = norm(textOf(miniNode));
  ok(miniText.includes('MiniMax 语音') && miniText.includes('主用') && miniText.includes('未配置') && miniText.includes('官方价目已知'), 'MiniMax 行：名称/主用/未配置/价目已知');
  ok(miniText.includes('MINIMAX_API_KEY 未配置') && !miniText.includes('MINIMAX_API_KEY 已配置'), 'MiniMax 凭据只按服务端布尔显示“未配置”（本 fixture 未配）');
  ok(miniText.includes('3.50 元/万字符') && miniText.includes('2.00 元/万字符'), 'MiniMax 行显示官方公开价目（已核实）');
  ok(miniText.includes('付费未启用') && miniText.includes('设置三档额度并显式启用') && miniText.includes('未启用时零请求'), 'MiniMax 行如实显示“付费未启用：需设三档额度并显式启用”（来自 /capabilities/budget 真实开关）');
  ok(miniText.includes('不会自动转云') && miniText.includes('不会自动发到') && miniText.includes('未真实调用付费云'), 'MiniMax 行写清不自动转云/不自动发送/未验真实付费云');
  const volcText = norm(textOf(volcNode));
  ok(volcText.includes('火山引擎语音') && volcText.includes('备选') && volcText.includes('未配置') && volcText.includes('官方价目已知'), '火山备选行：名称/备选/未配置/价目已知');
  ok(volcText.includes('3 元/万字符') && volcText.includes('未配置不会发起任何云端请求'), '火山备选行显示官价与未配置零请求');
  ok(volcText.includes('付费未启用') && volcText.includes('未真实调用付费云'), '火山备选行如实显示付费未启用/未验真实付费云');
  ok(volcText.includes('AppID') && volcText.includes('AccessKey') && volcText.includes('音色 ID') && volcText.includes('资源 ID'), '火山备选卡片内嵌新架构配置表单：AppID / AccessKey / 音色 ID / 资源 ID');
  ok(!volcText.includes('旧') && !volcText.includes('兼容'), '火山备选行文案不出现“旧/兼容”旧展示措辞');

  // 配置表单结构与脱敏
  const form = byAttr(tree, 'data-voice-volc-form')[0];
  ok(Boolean(form), '新架构火山备选配置表单 data-voice-volc-form 存在');
  const fApp = volcInput(tree, 'appId'); const fKey = volcInput(tree, 'accessKey'); const fSpk = volcInput(tree, 'speaker'); const fRes = volcInput(tree, 'resource');
  ok(Boolean(fApp) && fApp.props.type === 'text' && fApp.props.value === '', 'AppID 是文本输入框，未配置时为空');
  ok(Boolean(fKey) && fKey.props.type === 'password' && fKey.props.value === '', 'AccessKey 是密码框，未配置时为空');
  ok(Boolean(fSpk) && fSpk.props.type === 'text' && fSpk.props.value === '', '音色 ID 是文本输入框，未配置时为空');
  ok(Boolean(fRes) && fRes.props.type === 'text' && fRes.props.value === 'seed-icl-2.0', '资源 ID 默认回填项目默认 seed-icl-2.0');
  ok(Boolean(fKey) && String(fKey.props.placeholder).includes('只写本机加密配置'), 'AccessKey 密码框 placeholder 提示只写本机加密配置');
  const save0 = byAttr(tree, 'data-voice-volc-save')[0];
  ok(Boolean(save0) && save0.props.disabled === true, '未改动时「保存配置」禁用（不空转）');
  ok(!byAttr(tree, 'data-voice-volc-clear').length, '没有已保存 AccessKey 时不显示「清除 AccessKey」');
  const allButtons = byType(tree, 'button').map((b) => norm(textOf(b)));
  ok(!allButtons.some((t) => /测试连接|试音|开始自检/.test(t)), '页面上没有“测试连接/试音/开始自检”等真实合成按钮');
  ok(allButtons.includes('保存配置') && allButtons.includes('检查填写（不发送请求）') && allButtons.includes('重新读取'), '表单按钮：保存配置 / 检查填写（不发送请求）/ 重新读取');

  // 本地说明卡与额度入口
  const localNode = findAll(tree, (n) => n.props && n.props['data-rw-card'] === 'voice-local')[0];
  ok(Boolean(localNode) && norm(textOf(localNode)).includes('本地说话与歌曲') && norm(textOf(localNode)).includes('VoxCPM2') && norm(textOf(localNode)).includes('唱歌（sing）') && norm(textOf(localNode)).includes('生成歌曲（song）'), '本地说话与歌曲说明/诊断卡存在');
  const goBudget = byAttr(tree, 'data-voice-go-budget', '1')[0];
  const goBudgetBottom = byAttr(tree, 'data-voice-go-budget', 'bottom')[0];
  ok(Boolean(goBudget) && norm(textOf(goBudget)).includes('去用量与额度设置'), 'MiniMax 行有「去用量与额度设置」跳转');
  ok(Boolean(goBudgetBottom) && norm(textOf(goBudgetBottom)).includes('去用量与额度设置'), '页尾有去「用量与额度」页底部的额度入口条');
  world.goTabs = [];
  await goBudget.props.onClick(); await goBudgetBottom.props.onClick();
  ok(JSON.stringify(world.goTabs) === JSON.stringify(['tokens', 'tokens']), '两个额度入口都触发 goTab("tokens")（不自己渲染额度编辑）');

  // 请求白名单：首屏只有 GET /voice/capabilities、GET /capabilities/budget、GET 配置
  const urls = world.requests.map((r) => `${r.method} ${r.url}`);
  // P80-S8：白名单加两个只读 GET（/capabilities/status 过滤 Mirli、/voice/profile 读档案）。
  ok(urls.every((u) => /^GET \/dsh-genzai-sim-agi\/api\/(voice\/capabilities(\?force=1)?|capabilities\/budget|capabilities\/status|voice\/profile|voice\/providers\/cloud\.volcengine\.tts\/config)$/.test(u)), '首屏/刷新只发本机白名单 GET（能力状态、额度只读、Mirli 状态只读、她的声音档案只读、火山配置只读），无任何外部 URL/试音请求', JSON.stringify(urls));
  ok(world.unexpected.length === 0, '没有意外的网络请求');
}

// ══ B2. 配置交互：先保存（新密钥加密写盘）→ 再留空保存（保留旧密钥）→ 换密钥 → 清除 ═══════════
{
  resetWorld({ paid: { 'cloud.minimax.tts': { enabled: true } } });
  rt.reset();
  let tree = await renderVoice();
  let miniText = norm(textOf(findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.minimax.tts')[0]));
  ok(miniText.includes('已显式启用') && !miniText.includes('付费未启用'), 'MiniMax 已启用（fixture 额度开关 enabled）时如实显示“已显式启用”，不写死未启用');

  // 首次保存：填全部字段（含 AccessKey）
  tree = await changeInput(tree, volcInput(tree, 'appId'), 'app-123');
  tree = await changeInput(tree, volcInput(tree, 'speaker'), 'S_test_voice');
  tree = await changeInput(tree, volcInput(tree, 'accessKey'), 'AK-FIRST-SECRET-123456');
  tree = await changeInput(tree, volcInput(tree, 'resource'), 'seed-icl-2.0');
  ok(byAttr(tree, 'data-voice-volc-save')[0].props.disabled === false, '改动后「保存配置」可用');
  const postsBefore = world.posts.length;
  const reqBefore = world.requests.length;
  tree = await clickAttr(tree, 'data-voice-volc-save', '1');
  ok(world.posts.length === postsBefore + 1, '保存只 POST 一次配置接口');
  const post1 = world.posts[world.posts.length - 1];
  ok(post1 && post1.appId === 'app-123' && post1.speaker === 'S_test_voice' && post1.resource === 'seed-icl-2.0' && post1.accessKey === 'AK-FIRST-SECRET-123456', 'POST 带 appId/speaker/resource/accessKey（首次填写）');
  ok(Object.keys(post1).sort().join(',') === 'accessKey,appId,resource,speaker', 'POST 只带四个配置字段（不带 updatedBy/角色等）');
  const newReqs = world.requests.slice(reqBefore);
  ok(newReqs.every((r) => r.url.startsWith('/dsh-genzai-sim-agi/api/voice/providers/cloud.volcengine.tts/config') || r.url.includes('/voice/capabilities?force=1') || r.url.includes('/capabilities/budget') || r.url.includes('/capabilities/status') || r.url.includes('/voice/profile')), '保存后只刷新状态（/voice/capabilities?force=1）与配置，无外部请求');
  ok(newReqs.some((r) => r.method === 'GET' && r.url.includes('/voice/capabilities?force=1')), '保存成功后 onSaved 触发 voiceCenter 强制刷新');
  ok(world.secret === 'AK-FIRST-SECRET-123456' && world.disk.startsWith('dpapi:test:') && !world.disk.includes('AK-FIRST-SECRET-123456'), '（mock 后端）新 AccessKey 以密文信封落盘，明文不落盘');
  ok(volcInput(tree, 'accessKey').props.value === '', '保存后密码框清空（不回显 AccessKey）');
  ok(volcInput(tree, 'appId').props.value === 'app-123' && volcInput(tree, 'speaker').props.value === 'S_test_voice', '保存后 AppID/音色 ID 回填服务端公开值');
  let stateText = norm(textOf(findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.volcengine.tts')[0]));
  ok(stateText.includes('已就绪') && stateText.includes('凭据齐全') && stateText.includes('AccessKey 已保存'), '保存后适配器状态 unconfigured → ready（凭据齐全），表单徽标同步');
  ok(stateText.includes('已保存到本机加密配置') && stateText.includes('未发送任何网络请求'), '保存成功有内联反馈：只落盘、不联网不试音');
  ok(world.toasts.some((t) => t.includes('火山备选配置已保存')), '保存成功有 toast 反馈');
  const allRender = JSON.stringify(tree);
  ok(!allRender.includes('AK-FIRST-SECRET-123456') && !allRender.includes('dpapi:test:'), '渲染树/属性不含 AccessKey 明文或密文信封');
  const heroText = norm(textOf(findAll(tree, (n) => n.props && n.props['data-hero'] === 'voice-now')[0]));
  ok(heroText.includes('1 / 2 已配置'), '刷新后 hero 汇总从 0/2 → 1/2 已配置');
  const cardsText = norm(textOf(byClass(tree, 'qbw-voice-grid')[0]));
  ok(cardsText.includes('1 / 2 已配置'), '刷新后「云端备选」状态卡同步显示 1/2 已配置');

  // 第二次保存：只改音色 ID，密码框留空 → 请求不带 accessKey，旧密文/旧密钥保留
  const diskBefore = world.disk;
  tree = await changeInput(tree, volcInput(tree, 'speaker'), 'S_test_voice_v2');
  tree = await clickAttr(tree, 'data-voice-volc-save', '1');
  const post2 = world.posts[world.posts.length - 1];
  ok(post2 && post2.speaker === 'S_test_voice_v2' && !Object.prototype.hasOwnProperty.call(post2, 'accessKey'), '密码框留空保存：POST 不带 accessKey 字段（= 不修改）');
  ok(world.secret === 'AK-FIRST-SECRET-123456' && world.disk === diskBefore, '留空保存后旧 AccessKey 密文原样保留（未被清空/覆盖）');
  ok(world.volc.configured === true && world.volc.speaker === 'S_test_voice_v2', '只改音色后仍为 configured（ready）');
  stateText = norm(textOf(findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.volcengine.tts')[0]));
  ok(stateText.includes('已就绪') && volcInput(tree, 'accessKey').props.value === '', '第二次保存后仍 ready，密码框仍不回显');

  // 第三次保存：输入新 AccessKey → 旧密钥被替换、新密钥加密
  tree = await changeInput(tree, volcInput(tree, 'accessKey'), 'AK-SECOND-SECRET-987654');
  tree = await clickAttr(tree, 'data-voice-volc-save', '1');
  const post3 = world.posts[world.posts.length - 1];
  ok(post3 && post3.accessKey === 'AK-SECOND-SECRET-987654' && !Object.prototype.hasOwnProperty.call(post3, 'clearAccessKey'), '填新 AccessKey 保存：POST 只带新 accessKey（不混用 clearAccessKey）');
  ok(world.secret === 'AK-SECOND-SECRET-987654' && world.disk.startsWith('dpapi:test:') && !world.disk.includes('AK-SECOND-SECRET-987654') && !world.disk.includes('AK-FIRST-SECRET-123456'), '新 AccessKey 替换旧值并以新密文写盘（磁盘无任何明文/旧值）');
  ok(!JSON.stringify(tree).includes('AK-SECOND-SECRET-987654') && !JSON.stringify(tree).includes('AK-FIRST-SECRET-123456'), '换密钥后渲染树不含任何 AccessKey');
  ok(volcInput(tree, 'accessKey').props.value === '', '换密钥保存后密码框清空');

  // 已保存状态下重新挂载：密码框永远空、显示“已保存（留空则不修改）”，绝不回显
  rt.reset();
  tree = await renderVoice();
  const savedKeyInput = volcInput(tree, 'accessKey');
  ok(savedKeyInput && savedKeyInput.props.value === '' && String(savedKeyInput.props.placeholder).includes('已保存（留空则不修改）'), '刷新/重挂载后已保存密钥只显示“已保存（留空则不修改）”，密码框为空');
  ok(!JSON.stringify(tree).includes('AK-SECOND-SECRET-987654') && !JSON.stringify(tree).includes('AK-FIRST-SECRET-123456'), '重挂载后渲染树不含任何 AccessKey 明文/密文');
  ok(Boolean(byAttr(tree, 'data-voice-volc-clear')[0]), '有已保存 AccessKey 时显示「清除 AccessKey」');
  stateText = norm(textOf(findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.volcengine.tts')[0]));
  ok(stateText.includes('已就绪') && stateText.includes('AccessKey 已保存'), '重挂载后服务端状态 ready 保持');

  // 清除 AccessKey：回到未配置，AppID/音色保留
  const postsBeforeClear = world.posts.length;
  tree = await clickAttr(tree, 'data-voice-volc-clear', '1');
  ok(world.posts.length === postsBeforeClear + 1 && JSON.stringify(world.posts[world.posts.length - 1]) === JSON.stringify({ clearAccessKey: true }), '清除 AccessKey：POST 只带 {clearAccessKey:true}');
  ok(world.secret === '' && world.volc.hasAccessKey === false && world.volc.configured === false && world.volc.appId === 'app-123' && world.volc.speaker === 'S_test_voice_v2', '（mock 后端）清除后 AccessKey 为空、回到未配置；AppID/音色保留');
  stateText = norm(textOf(findAll(tree, (n) => n.props && n.props['data-voice-provider'] === 'cloud.volcengine.tts')[0]));
  ok(stateText.includes('未配置') && stateText.includes('AccessKey 未保存') && stateText.includes('已清除本机保存的 AccessKey'), '清除后表单/来源卡回到未配置并给出内联反馈');
  ok(!byAttr(tree, 'data-voice-volc-clear').length, '清除后「清除 AccessKey」按钮消失');
  const heroAfter = norm(textOf(findAll(tree, (n) => n.props && n.props['data-hero'] === 'voice-now')[0]));
  ok(heroAfter.includes('0 / 2 已配置'), '清除后刷新：hero 回到 0/2 已配置');
}

// ══ B3. 校验/失败反馈：本地检查不发请求、服务端错误如实显示并保留草稿 ═════════════════════
{
  resetWorld();
  rt.reset();
  let tree = await renderVoice();
  // 空表单直接点“检查填写”：给出问题、零请求
  const req0 = world.requests.length;
  tree = await clickAttr(tree, 'data-voice-volc-check', '1');
  let msgNode = byAttr(tree, 'data-voice-volc-msg')[0];
  ok(Boolean(msgNode) && norm(textOf(msgNode)).includes('检查未通过') && norm(textOf(msgNode)).includes('AppID'), '本地检查：空表单报出 AppID/音色/AccessKey 问题');
  ok(world.requests.length === req0 && world.posts.length === 0, '「检查填写（不发送请求）」真不发任何请求');
  // 填入格式不合法的 AccessKey（太短/含空格）+ 合法 AppID/音色
  tree = await changeInput(tree, volcInput(tree, 'appId'), 'app-123');
  tree = await changeInput(tree, volcInput(tree, 'speaker'), 'S_ok');
  tree = await changeInput(tree, volcInput(tree, 'accessKey'), 'short key');
  tree = await clickAttr(tree, 'data-voice-volc-check', '1');
  msgNode = byAttr(tree, 'data-voice-volc-msg')[0];
  ok(norm(textOf(msgNode)).includes('检查未通过') && norm(textOf(msgNode)).includes('AccessKey'), '本地检查：AccessKey 含空格/过短 → 未通过');
  ok(world.posts.length === 0 && world.requests.length === req0, '本地检查失败也不发请求');
  // 补上合法 AccessKey → 本地检查通过，仍零请求
  tree = await changeInput(tree, volcInput(tree, 'accessKey'), 'AK-valid-secret-0001');
  tree = await clickAttr(tree, 'data-voice-volc-check', '1');
  msgNode = byAttr(tree, 'data-voice-volc-msg')[0];
  ok(norm(textOf(msgNode)).includes('本地格式检查通过') && norm(textOf(msgNode)).includes('没有发送任何请求'), '本地检查通过：明确声明没发请求、不代表账号/余额/音质已验证');
  ok(world.posts.length === 0 && world.requests.length === req0, '本地检查通过同样零网络请求（不是测试连接）');

  // 服务端 400（invalid）：显示 error+hint，草稿保留，状态仍 unconfigured
  world.failPost = 'invalid';
  tree = await clickAttr(tree, 'data-voice-volc-save', '1');
  msgNode = byAttr(tree, 'data-voice-volc-msg')[0];
  ok(Boolean(msgNode) && norm(textOf(msgNode)).includes('保存失败') && norm(textOf(msgNode)).includes('AppID 格式不合法') && norm(textOf(msgNode)).includes('1–120 位'), '服务端 400：内联显示 error + hint');
  ok(volcInput(tree, 'appId').props.value === 'app-123' && volcInput(tree, 'speaker').props.value === 'S_ok' && volcInput(tree, 'accessKey').props.value === 'AK-valid-secret-0001', '保存失败后草稿保留（AppID/音色/AccessKey 输入不丢）');
  ok(world.volc.configured === false && world.secret === '', '保存失败不改变已保存配置（仍未配置）');
  // 服务端 500：脱敏错误，草稿保留，不崩
  world.failPost = 'server';
  tree = await clickAttr(tree, 'data-voice-volc-save', '1');
  msgNode = byAttr(tree, 'data-voice-volc-msg')[0];
  ok(Boolean(msgNode) && norm(textOf(msgNode)).includes('保存失败（已脱敏）') && norm(textOf(msgNode)).includes('稍后重试'), '服务端 500：内联显示脱敏 error + hint');
  ok(!norm(textOf(tree)).includes('AK-valid-secret-0001') && volcInput(tree, 'accessKey').props.type === 'password', '保存失败提示文本不泄露输入的 AccessKey（输入只留在密码框草稿里）');
  ok(volcInput(tree, 'accessKey').props.value === 'AK-valid-secret-0001', '保存失败后用户输入仍留在密码框（类型 password）供重试');
  world.failPost = null;
  // 重新读取：清掉草稿与错误，回到服务端状态
  tree = await clickAttr(tree, 'data-voice-volc-reload', '1');
  ok(volcInput(tree, 'appId').props.value === '' && volcInput(tree, 'accessKey').props.value === '' && volcInput(tree, 'speaker').props.value === '', '「重新读取」清空草稿回到服务端（未配置）状态');
  // 配置 GET 失败：显示可重试错误，不崩
  resetWorld(); world.failConfigGet = true; rt.reset();
  tree = await renderVoice();
  const errBar = byClass(tree, 'qbw-errorbar')[0];
  ok(Boolean(errBar) && norm(textOf(errBar)).includes('发声配置存储未装配') && norm(textOf(tree)).includes('重试'), '配置 GET 失败：表单内显示可重试错误（不崩、不假装已配置）');
  ok(world.posts.length === 0 && world.unexpected.length === 0, '配置 GET 失败时没有额外请求');
  // voiceCenter 状态 GET 失败：整页 ErrorBar 可重试
  resetWorld(); world.failVoiceGet = true; rt.reset();
  tree = await renderVoice();
  ok(norm(textOf(tree)).includes('读不到发声状态（已脱敏）') && norm(textOf(tree)).includes('重试'), '发声状态 GET 失败：整页 ErrorBar 如实报错并可重试');
  ok(world.posts.length === 0, '发声状态失败时没有配置写入');
}

// ══ C. 后端：新架构配置模块（临时文件 + 注入 fake codec；零网络、零真实 DPAPI）═════════════
const { PREFIX } = await import('../src/secret-codec.js');
const cloudCfg = await import('../src/voice-cloud-config.js');
const volcCfg = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-volc-config.js');
const { createVoicePetHandlers } = await import('../plugins/dsh-genzai-sim-agi/lib/routes/voice-pet.js');
const { createVoiceCenter } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js');
const { createVoiceHooks } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js');
const encode = (plain) => `${PREFIX}${Buffer.from(String(plain), 'utf8').toString('base64')}`;
const decode = (blob) => Buffer.from(String(blob).replace(new RegExp(`^${PREFIX}`), ''), 'base64').toString('utf8');
ok(String(PREFIX).length > 0 && !String(PREFIX).includes('AK-'), 'fake codec 使用项目 secret-codec 的加密信封前缀（测试注入，不调用真实 DPAPI）');

{
  const base = { appId: 'app-123', speaker: 'S_voice_1', resource: 'seed-icl-2.0', accessKey: 'AK-UNIT-SECRET-0001' };
  const bad = (body, why) => { const r = volcCfg.validateVolcConfigBody(body); ok(r.ok === false && r.code === 'VOICE_PROVIDER_INVALID_ARGS' && Boolean(r.error) && Boolean(r.hint), `validate：${why} → 400 INVALID_ARGS`); };
  bad(null, 'null'); bad('str', '字符串'); bad([], '数组'); bad({}, '空对象');
  bad({ ...base, updatedBy: 'role' }, '未知字段 updatedBy'); bad({ ...base, role: 'qq' }, '未知字段 role');
  bad({ ...base, appId: '' }, 'AppID 为空'); bad({ ...base, appId: 'bad app!' }, 'AppID 非法字符'); bad({ ...base, appId: 'a'.repeat(121) }, 'AppID 过长'); bad({ ...base, appId: 123 }, 'AppID 非字符串');
  bad({ ...base, speaker: '' }, '音色为空'); bad({ ...base, speaker: 'S bad/' }, '音色非法字符'); bad({ ...base, speaker: 'S'.repeat(129) }, '音色过长');
  bad({ ...base, resource: 'bad resource/$' }, '资源 ID 非法'); bad({ ...base, resource: 'r'.repeat(61) }, '资源 ID 过长'); bad({ ...base, resource: 7 }, '资源 ID 非字符串');
  bad({ ...base, accessKey: 'short' }, 'AccessKey 过短'); bad({ ...base, accessKey: 'has space 12345678' }, 'AccessKey 含空格'); bad({ ...base, accessKey: 'x'.repeat(513) }, 'AccessKey 过长'); bad({ ...base, accessKey: 12345678 }, 'AccessKey 非字符串');
  bad({ ...base, accessKey: 'AK-new-secret-123456', clearAccessKey: true }, '同时给新 AccessKey 与 clearAccessKey');
  bad({ ...base, clearAccessKey: 'yes' }, 'clearAccessKey 非布尔'); bad({ clearAccessKey: false }, '只有 clearAccessKey:false（没有任何修改）');
  let v = volcCfg.validateVolcConfigBody(base);
  ok(v.ok === true && v.patch.appId === 'app-123' && v.patch.speaker === 'S_voice_1' && v.patch.resource === 'seed-icl-2.0' && v.patch.accessKey === 'AK-UNIT-SECRET-0001', 'validate：合法完整对象 → patch 四字段');
  v = volcCfg.validateVolcConfigBody({ speaker: 'S_voice_2' });
  ok(v.ok === true && Object.keys(v.patch).join(',') === 'speaker', 'validate：只改音色 → patch 不含 accessKey（不改密钥）');
  v = volcCfg.validateVolcConfigBody({ accessKey: '' });
  ok(v.ok === true && v.patch.accessKey === '', 'validate：显式空串 accessKey → 清除语义（patch accessKey=""；UI 留空时不发这个字段）');
  v = volcCfg.validateVolcConfigBody({ clearAccessKey: true });
  ok(v.ok === true && v.patch.accessKey === '' && Object.keys(v.patch).length === 1, 'validate：clearAccessKey:true → 只清 AccessKey');
  v = volcCfg.validateVolcConfigBody({ appId: ' app_2 ', speaker: ' S_trim ', resource: '' });
  ok(v.ok === true && v.patch.appId === 'app_2' && v.patch.speaker === 'S_trim' && v.patch.resource === 'seed-icl-2.0' && !('accessKey' in v.patch), 'validate：trim + 空 resource 回默认 seed-icl-2.0；不带 accessKey');
}

{
  // 临时目录里的真实文件 + fake codec；与适配器 hooks、旧发送链路读取同一份文件。
  const dataHome = tempDir('home');
  const stateDir = path.join(dataHome, 'state');
  const file = cloudCfg.voiceCloudFile(stateDir);
  const saveFake = (f, patch) => cloudCfg.saveVoiceCloudSettings(f, patch, { encode });
  const readConfiguredFake = (f) => cloudCfg.readVoiceCloudSettings(f, { decode }).configured;
  let netCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { netCalls += 1; throw new Error('network must not be called'); };
  try {
    // GET：不存在文件 → 未配置
    let r = await volcCfg.handleVolcProviderConfig({ req: { method: 'GET' }, file, readBody: async () => '{}', readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 200 && r.body.ok === true && r.body.state === 'unconfigured' && r.body.config.configured === false && r.body.config.hasAccessKey === false, 'handle GET：文件不存在 → 200 unconfigured / hasAccessKey=false');
    ok(r.body.config.resource === 'seed-icl-2.0' && r.body.config.appId === '' && r.body.config.speaker === '', 'handle GET：公开视图只含空字段 + 默认资源 ID');
    ok(!('accessKey' in r.body.config) && !('accessKeyMasked' in r.body.config) && !JSON.stringify(r.body).includes('dpapi:') && !JSON.stringify(r.body).includes(dataHome), 'handle GET：不回 AccessKey/打码值/密文/本机绝对路径');
    ok(!fs.existsSync(file), 'GET 不创建/不写任何文件');

    // 落盘路径：POST 新值
    const body = JSON.stringify({ appId: 'app-volc-1', speaker: 'S_volc_voice', resource: 'seed-icl-2.0', accessKey: 'AK-UNIT-SECRET-0001' });
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => body, readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 200 && r.body.ok === true && r.body.state === 'ready' && r.body.config.configured === true && r.body.config.hasAccessKey === true, 'handle POST 新配置：落盘后 state ready / configured / hasAccessKey（仅字段齐全）');
    ok(r.body.savedFields.sort().join(',') === 'accessKey,appId,resource,speaker' && !('accessKey' in r.body.config) && !JSON.stringify(r.body).includes('AK-UNIT-SECRET-0001'), 'handle POST 响应只回 savedFields 与脱敏视图，不含 AccessKey 明文');
    ok(fs.existsSync(file) && file === path.join(stateDir, 'voice-cloud.json'), '沿用同一份 <state>/voice-cloud.json（不新增第二份凭据文件）');
    const raw1 = fs.readFileSync(file, 'utf8');
    ok(raw1.includes(PREFIX) && !raw1.includes('AK-UNIT-SECRET-0001'), '磁盘为加密信封（含 secret-codec 前缀），不含明文 AccessKey');
    ok(fs.readdirSync(stateDir).filter((n) => /voice/.test(n)).join(',') === 'voice-cloud.json', '状态目录只有一份 voice-cloud.json（无额外明文密钥文件）');

    // 读同一份：适配器 hooks / voiceCenter / 旧发送链路读取方式
    const realSettings = cloudCfg.readVoiceCloudSettings(file, { decode });
    ok(realSettings.configured === true && realSettings.accessKey === 'AK-UNIT-SECRET-0001' && realSettings.appId === 'app-volc-1' && realSettings.speaker === 'S_volc_voice' && realSettings.resource === 'seed-icl-2.0', '运行时读取（适配器/旧发送链路同一读取函数）：解出完整配置与明文 AccessKey');
    const pub = cloudCfg.readVoiceCloudPublic(file);
    ok(pub.configured === true && pub.hasAccessKey === true && !JSON.stringify(pub).includes('AK-UNIT-SECRET-0001'), '旧发送链路的公开状态读取：configured=true 且不含明文');

    const hooks = createVoiceHooks({ repoRoot: ROOT, dataHome, env: { ...process.env }, volcStateDir: stateDir, readVolcSettings: () => cloudCfg.readVoiceCloudSettings(file, { decode }), fetchImpl: async () => { netCalls += 1; throw new Error('no net'); } });
    const hv = await hooks['cloud.volcengine.tts'].health();
    ok(hv.state === 'ready' && Array.isArray(hv.reasons) && hv.reasons.length === 0, 'cloud.volcengine.tts hooks.health：保存后 → ready（同一份文件）');
    const centerInjected = createVoiceCenter({ repoRoot: ROOT, dataHome, env: { ...process.env }, credentialPresence: async () => false, readVolcSettings: () => cloudCfg.readVoiceCloudSettings(file, { decode }), now: Date.now });
    let st = await centerInjected.status({ force: true });
    let volcP = st.cloud.providers.find((p) => p.id === 'cloud.volcengine.tts');
    let miniP = st.cloud.providers.find((p) => p.id === 'cloud.minimax.tts');
    ok(volcP.state === 'ready' && volcP.role === 'backup' && volcP.configurable === true && volcP.pricingKnown === true && volcP.selectedOnly === true && volcP.autoOnFailure === false, 'voiceCenter（注入同一读取）：火山备选 ready / backup / 可配置 / 仅显式选择 / 不自动转云');
    ok(miniP.state === 'unconfigured' && miniP.role === 'primary' && miniP.configurable === false && miniP.selectedOnly === true && miniP.autoOnFailure === false, 'voiceCenter：MiniMax 主用未配置（只按凭据布尔）；同样仅显式选择');
    ok(st.routing.fallback.cloudAutoOnFailure === false && st.routing.fallback.cloudDefaultOff === true, 'voiceCenter：云端默认关闭、失败不自动转云');
    ok(!JSON.stringify(st).includes('AK-UNIT-SECRET-0001') && !JSON.stringify(st).includes(dataHome), 'voiceCenter 状态不含 AccessKey 明文/密文/本机绝对路径');
    ok(!fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'voice-center.js'), 'utf8').includes('AK-UNIT'), '（静态）voice-center 源码不含测试密钥');

    // 默认读取路径（不注入 readVolcSettings）：临时 dataHome/state/voice-cloud.json 里放普通明文文件，默认路径应读为 ready
    const defaultHome = tempDir('default-home');
    fs.mkdirSync(path.join(defaultHome, 'state'), { recursive: true });
    fs.writeFileSync(path.join(defaultHome, 'state', 'voice-cloud.json'), JSON.stringify({ appId: 'app-default', accessKey: 'AK-plain-local-file-test', speaker: 'S_default', resource: 'seed-icl-2.0' }), 'utf8');
    const centerDefault = createVoiceCenter({ repoRoot: ROOT, dataHome: defaultHome, env: { ...process.env }, credentialPresence: async () => false, now: Date.now });
    const stDefault = await centerDefault.status({ force: true });
    ok(stDefault.cloud.providers.find((p) => p.id === 'cloud.volcengine.tts').state === 'ready', 'voiceCenter 不注入时默认读取 <dataHome>/state/voice-cloud.json（真实接线不会恒显示未配置）');
    fs.rmSync(defaultHome, { recursive: true, force: true });

    // 留空不改：只改音色 → 旧密文保留
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ speaker: 'S_volc_voice_2' }), readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 200 && r.body.state === 'ready' && r.body.config.speaker === 'S_volc_voice_2' && r.body.savedFields.join(',') === 'speaker', 'handle POST 只改音色：仍 ready，savedFields 只有 speaker');
    ok(cloudCfg.readVoiceCloudSettings(file, { decode }).accessKey === 'AK-UNIT-SECRET-0001' && fs.readFileSync(file, 'utf8') === raw1.replace('S_volc_voice', 'S_volc_voice_2'), '只改音色时 AccessKey 密文原样保留（旧加密值不丢）');
    const hookStill = await hooks['cloud.volcengine.tts'].health();
    ok(hookStill.state === 'ready', '只改音色后适配器 hooks 仍 ready');

    // 换新 AccessKey → 加密覆盖
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ accessKey: 'AK-UNIT-SECRET-0002' }), readConfigured: readConfiguredFake, saveSettings: saveFake });
    const raw2 = fs.readFileSync(file, 'utf8');
    ok(r.status === 200 && r.body.state === 'ready' && cloudCfg.readVoiceCloudSettings(file, { decode }).accessKey === 'AK-UNIT-SECRET-0002', 'handle POST 换 AccessKey：解密后为新值、仍 ready');
    ok(raw2.includes(PREFIX) && !raw2.includes('AK-UNIT-SECRET-0002') && !raw2.includes('AK-UNIT-SECRET-0001') && raw2 !== raw1, '换 AccessKey：新密文写盘，明文/旧密文都不残留');
    ok(!JSON.stringify(r.body).includes('AK-UNIT-SECRET-0002') && !JSON.stringify(r.body).includes('AK-UNIT-SECRET-0001'), '换 AccessKey 响应不回显新旧密钥');

    // 清除 → unconfigured；AppID/音色保留
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ clearAccessKey: true }), readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 200 && r.body.state === 'unconfigured' && r.body.config.configured === false && r.body.config.hasAccessKey === false && r.body.config.appId === 'app-volc-1' && r.body.config.speaker === 'S_volc_voice_2', 'handle POST 清除 AccessKey：回到 unconfigured；AppID/音色保留');
    ok(!fs.readFileSync(file, 'utf8').includes(PREFIX) && cloudCfg.readVoiceCloudSettings(file, { decode }).accessKey === '', '清除后磁盘不再有 AccessKey 密文');
    ok((await hooks['cloud.volcengine.tts'].health()).state === 'unconfigured', '清除后 cloud.volcengine.tts hooks.health → unconfigured');
    const stCleared = await centerInjected.status({ force: true });
    ok(stCleared.cloud.providers.find((p) => p.id === 'cloud.volcengine.tts').state === 'unconfigured', '清除后 voiceCenter 火山备选 → unconfigured（需 force 刷新）');

    // 错误处理：坏 JSON / 超限 / 读体失败 / 未知字段 / 保存异常 → 脱敏 code+error+hint，不写文件、不外抛
    const mkBody = (fn) => fn;
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => '{bad json', readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 400 && r.body.code === 'VOICE_PROVIDER_BAD_JSON' && Boolean(r.body.hint), 'handle POST 坏 JSON → 400 VOICE_PROVIDER_BAD_JSON');
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => { const e = new Error('请求体过大'); e.code = 'PAYLOAD_TOO_LARGE'; throw e; }, readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 413 && r.body.code === 'PAYLOAD_TOO_LARGE', 'handle POST 超限 → 413 PAYLOAD_TOO_LARGE');
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => { throw new Error('socket hang up'); }, readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 400 && r.body.code === 'VOICE_PROVIDER_BAD_BODY' && !JSON.stringify(r.body).includes('socket'), 'handle POST 读体异常 → 400 脱敏（不回显底层异常）');
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ appId: 'app-ok', role: 'admin' }), readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 400 && r.body.code === 'VOICE_PROVIDER_INVALID_ARGS' && r.body.error === '包含不支持的字段', 'handle POST 未知字段 → 400（不静默接受角色/审计字段）');
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ appId: 'bad app!' }), readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 400 && r.body.code === 'VOICE_PROVIDER_INVALID_ARGS' && Boolean(r.body.hint), 'handle POST 字段非法 → 400 INVALID_ARGS + hint');
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'DELETE' }, file, readBody: async () => '{}', readConfigured: readConfiguredFake, saveSettings: saveFake });
    ok(r.status === 405 && r.body.code === 'METHOD_NOT_ALLOWED', 'handle DELETE → 405 METHOD_NOT_ALLOWED');
    let saveCalls = 0; let saveThrows = false;
    const spySave = async (f, patch) => { saveCalls += 1; if (saveThrows) throw new Error('DPAPI raw secret detail'); return saveFake(f, patch); };
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ appId: 'bad app!' }), readConfigured: readConfiguredFake, saveSettings: spySave });
    ok(saveCalls === 0, '校验失败时不触碰存储（saveSettings 零调用）');
    saveThrows = true;
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ appId: 'app-ok' }), readConfigured: readConfiguredFake, saveSettings: spySave });
    ok(r.status === 500 && r.body.code === 'VOICE_PROVIDER_SAVE_FAILED' && r.body.error === '保存失败（已脱敏）' && !JSON.stringify(r.body).includes('raw secret') && !JSON.stringify(r.body).includes('DPAPI'), '存储异常 → 500 脱敏错误（不回显底层路径/异常原文）');
    saveThrows = false;
    r = await volcCfg.handleVolcProviderConfig({ req: { method: 'GET' }, file: '', readBody: async () => '{}' });
    ok(r.status === 500 && r.body.code === 'VOICE_PROVIDER_CONFIG_UNAVAILABLE', '未装配存储路径 → 500 可读错误');
    ok(netCalls === 0, '整个后端配置环节 fetch 零调用（保存只落盘、不联网、不试音）');
  } finally {
    globalThis.fetch = realFetch;
  }
}

// ══ D. 新主人路由（voice-pet.js）：仅主人；方法/JSON 校验；注入 fake 存储；不发网络 ══════════
{
  const dataHome = tempDir('route-home');
  const stateDir = path.join(dataHome, 'state');
  const fakeFile = cloudCfg.voiceCloudFile(stateDir);
  const saveFake = (f, patch) => cloudCfg.saveVoiceCloudSettings(f, patch, { encode });
  const readConfiguredFake = (f) => cloudCfg.readVoiceCloudSettings(f, { decode }).configured;
  const json = (res, status, data) => { res.statusCode = status; res.body = data; };
  let bridgeCalls = 0;
  const deps = {
    API_PREFIX: '/dsh-genzai-sim-agi/api', json, readBody: async (req) => String(req.body ?? ''), callBridge: async () => { bridgeCalls += 1; return { status: 502, data: null }; },
    consoleBase: () => 'http://127.0.0.1:3100', consoleToken: () => 'x', voiceCenter: { status: async () => ({ ok: true }) },
    QQ_STATE_DIR: stateDir,
    handleVolcProviderConfig: (args) => volcCfg.handleVolcProviderConfig({ ...args, readConfigured: readConfiguredFake, saveSettings: saveFake }),
  };
  const handlers = createVoicePetHandlers(deps);
  const PATH = '/dsh-genzai-sim-agi/api/voice/providers/cloud.volcengine.tts/config';
  const call = async (method, body, headers = {}) => {
    const res = { statusCode: 0, body: null };
    const req = { method, headers, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) };
    await handlers.voice(req, res, new URL('http://127.0.0.1' + PATH));
    return res;
  };
  let r = await call('GET', undefined, { host: '127.0.0.1' });
  ok(r.statusCode === 200 && r.body.ok === true && r.body.state === 'unconfigured', '路由 GET（主人）：200 unconfigured');
  // 非主人/角色/渠道令牌：403，且不写文件
  for (const header of ['x-role-token', 'x-qq-token', 'x-wechat-token', 'x-weixin-token', 'x-mobile-token', 'x-pet-token', 'x-capability-token', 'x-local-text-token', 'x-paint-token', 'x-music-token', 'x-bridge-token', 'x-agent-token']) {
    const got = await call('POST', { appId: 'app-evil', speaker: 'S_evil', accessKey: 'AK-EVIL-SECRET-999999' }, { host: '127.0.0.1', [header]: 'role-token' });
    ok(got.statusCode === 403 && got.body.ok === false && got.body.code === 'CONSOLE_ONLY' && !JSON.stringify(got.body).includes('AK-EVIL'), `角色/渠道令牌（${header}）→ 403 CONSOLE_ONLY，不回显密钥`);
    const gotGet = await call('GET', undefined, { host: '127.0.0.1', [header]: 'role-token' });
    ok(gotGet.statusCode === 403 && gotGet.body.code === 'CONSOLE_ONLY', `角色/渠道令牌（${header}）读配置 → 403`);
  }
  ok(!fs.existsSync(fakeFile), '被拒的非主人请求不写任何配置');
  r = await call('DELETE', {}, { host: '127.0.0.1' });
  ok(r.statusCode === 405 && r.body.code === 'METHOD_NOT_ALLOWED', '主人 DELETE → 405');
  r = await call('POST', '{bad json', { host: '127.0.0.1' });
  ok(r.statusCode === 400 && r.body.code === 'VOICE_PROVIDER_BAD_JSON', '主人 POST 坏 JSON → 400 VOICE_PROVIDER_BAD_JSON');
  r = await call('POST', { appId: 'app-route', speaker: 'S_route', accessKey: 'short' }, { host: '127.0.0.1' });
  ok(r.statusCode === 400 && r.body.code === 'VOICE_PROVIDER_INVALID_ARGS' && !fs.existsSync(fakeFile), '主人 POST 字段非法 → 400，不落盘');
  r = await call('POST', { appId: 'app-route', speaker: 'S_route', resource: 'seed-icl-2.0', accessKey: 'AK-ROUTE-SECRET-0001' }, { host: '127.0.0.1' });
  ok(r.statusCode === 200 && r.body.ok === true && r.body.state === 'ready' && r.body.config.configured === true && r.body.config.hasAccessKey === true, '主人 POST 合法配置 → 200 ready（凭据齐全）');
  ok(!JSON.stringify(r.body).includes('AK-ROUTE-SECRET-0001') && !JSON.stringify(r.body).includes('accessKeyMasked') && !JSON.stringify(r.body).includes('dpapi:'), '路由响应脱敏：无 AccessKey 明文/打码值/密文');
  const raw = fs.readFileSync(fakeFile, 'utf8');
  ok(raw.includes(PREFIX) && !raw.includes('AK-ROUTE-SECRET-0001'), '路由写入的是加密文件（无明文密钥）');
  r = await call('GET', undefined, { host: '127.0.0.1' });
  ok(r.statusCode === 200 && r.body.state === 'ready' && r.body.config.appId === 'app-route' && r.body.config.hasAccessKey === true && !JSON.stringify(r.body).includes('AK-ROUTE-SECRET-0001'), '路由 GET 脱敏回读：ready + AppID，AccessKey 只回布尔');
  // 留空不改：只传 speaker
  r = await call('POST', { speaker: 'S_route_2' }, { host: '127.0.0.1' });
  ok(r.statusCode === 200 && r.body.state === 'ready' && r.body.config.speaker === 'S_route_2' && cloudCfg.readVoiceCloudSettings(fakeFile, { decode }).accessKey === 'AK-ROUTE-SECRET-0001', '路由 POST 只改音色：旧 AccessKey 保留（留空=不改）');
  // 清除
  r = await call('POST', { clearAccessKey: true }, { host: '127.0.0.1' });
  ok(r.statusCode === 200 && r.body.state === 'unconfigured' && r.body.config.hasAccessKey === false, '路由 POST clearAccessKey → unconfigured');
  ok(bridgeCalls === 0, '新配置路由完全在宿主本机处理，不经过旧桥接 /api/voice/cloud/*（callBridge 零调用）');
  // 旧接口退役断言（与桥接单元测试互补）
  const bridgeVoice = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'routes', 'voice.js'), 'utf8');
  ok(bridgeVoice.includes("/config', '/usage', '/test']") || bridgeVoice.includes("'/config', '/usage', '/test'"), '桥接 cloud 路由把 /config /usage /test 列为退役');
}

// ══ E. 旧发送链路读同一份凭据（回归：send-chain / pet-chat 的读取方式与合成入参）══════════════
{
  // send-chain.js / pet-chat.js 都是：readVoiceCloudSettings(voiceCloudFile(STATE_DIR|QQ_STATE_DIR)) → synthesizeVolcToFile({appId,accessKey,speaker,resource,...})
  // 这里用 fake codec 写同一份文件，再按两处源码里的真实读取路径读回来，并验证传入合成函数的字段完全一致。
  const dataHome = tempDir('send');
  const stateDir = path.join(dataHome, 'state');
  const file = cloudCfg.voiceCloudFile(stateDir);
  await cloudCfg.saveVoiceCloudSettings(file, { appId: 'app-send', speaker: 'S_send', resource: 'seed-icl-2.0', accessKey: 'AK-SEND-SECRET-0001' }, { encode });
  const s1 = cloudCfg.readVoiceCloudSettings(cloudCfg.voiceCloudFile(stateDir), { decode });
  ok(s1.configured === true && s1.appId === 'app-send' && s1.accessKey === 'AK-SEND-SECRET-0001' && s1.speaker === 'S_send' && s1.resource === 'seed-icl-2.0', '旧发送链路读取同一份 voice-cloud.json：解出与新配置接口写入完全一致的凭据');
  const sendChainSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge', 'send-chain.js'), 'utf8');
  const petChatSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'pet-chat.js'), 'utf8');
  ok(sendChainSrc.includes('readVoiceCloudSettings(voiceCloudFile(STATE_DIR))') && sendChainSrc.includes('synthesizeVolcToFile({') && sendChainSrc.includes('accessKey: cloudSettings.accessKey'), 'send-chain.js（QQ/微信发送）仍从 voiceCloudFile(STATE_DIR) 读同一份并传给合成（未改共享读写）');
  ok(petChatSrc.includes('readVoiceCloudSettings(voiceCloudFile(QQ_STATE_DIR))') && petChatSrc.includes('synthesizeVolcToFile({') && petChatSrc.includes('accessKey: cloud.accessKey'), 'pet-chat.js（桌宠朗读）仍从 voiceCloudFile(QQ_STATE_DIR) 读同一份并传给合成（未改共享读写）');
  const sendChainReads = cloudCfg.readVoiceCloudSettings(cloudCfg.voiceCloudFile(path.join(dataHome, 'state')), { decode });
  ok(sendChainReads.configured && sendChainReads.accessKey === 'AK-SEND-SECRET-0001', '（路径等价回归）插件 QQ_STATE_DIR 与桥接 STATE_DIR 都是 <DATA_HOME>/state：同一文件读出的运行时设置一致');
  // 清空后旧发送链路也如实未配置（不会用到被撤下的密钥）
  const cleared = await volcCfg.handleVolcProviderConfig({ req: { method: 'POST' }, file, readBody: async () => JSON.stringify({ clearAccessKey: true }), readConfigured: (f) => cloudCfg.readVoiceCloudSettings(f, { decode }).configured, saveSettings: (f, patch) => cloudCfg.saveVoiceCloudSettings(f, patch, { encode }) });
  ok(cleared.status === 200 && cleared.body.state === 'unconfigured' && cloudCfg.readVoiceCloudSettings(file, { decode }).configured === false, '通过新配置接口清除 AccessKey 后，旧发送链路运行时读取同样 configured=false（不残留已撤销凭据）');
}

// ══ F. cloud.minimax.tts 仍默认禁用/不自动云：真实能力内核 + hooks 零 fetch ═══════════════
{
  const { createCapabilityService } = await import('../plugins/dsh-genzai-sim-agi/lib/capabilities/service.js');
  const { validateManifest } = await import('../src/capabilities/index.js');
  const dataHome = tempDir('cap');
  const stateDir = path.join(dataHome, 'state');
  const file = cloudCfg.voiceCloudFile(stateDir);
  await cloudCfg.saveVoiceCloudSettings(file, { appId: 'app-cap', speaker: 'S_cap', resource: 'seed-icl-2.0', accessKey: 'AK-CAP-SECRET-0001' }, { encode });
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('network must not be called'); };
  const manifests = {};
  for (const id of ['cloud.minimax.tts', 'cloud.volcengine.tts']) manifests[id] = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'capabilities', 'adapters', id, 'manifest.json'), 'utf8'));
  for (const m of Object.values(manifests)) { const vr = validateManifest(m, { adapterId: m.id }); ok(vr.ok === true, `manifest 仍合规：${m.id}`); }
  const hooks = createVoiceHooks({
    repoRoot: ROOT, dataHome, env: { ...process.env }, volcStateDir: stateDir, now: Date.now, fetchImpl: spyFetch,
    resolveSecret: async (ref) => (ref === 'MINIMAX_API_KEY' ? 'sk-VOICE-FAKE-NEVER-LEAK' : null),
    credentialPresence: async () => true,
    readVolcSettings: () => cloudCfg.readVoiceCloudSettings(file, { decode }),
  });
  // hooks 可注入 readVolcSettings；默认实现在 voice-hooks 中读 <dataHome>/state/voice-cloud.json，与配置接口同一路径
  const hooksSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'capabilities', 'voice-hooks.js'), 'utf8');
  ok(hooksSrc.includes("path.join(dataHome, 'state')") && hooksSrc.includes('readVoiceCloudSettings(voiceCloudFile(volcStateDir))'), 'voice-hooks 默认从 <dataHome>/state/voice-cloud.json 读（与配置接口同一份）');
  const svc = createCapabilityService({
    dataHome, adapters: Object.keys(manifests).map((id) => ({ manifest: manifests[id], hooks: hooks[id] })), rejected: [], autoTick: true, tickIntervalMs: 5, pollIntervalMs: 5, defaultTaskTimeoutMs: 20000, now: Date.now,
    pluginLog: () => {}, version: 'test-s3', resolveOrigin: () => 'owner', guardContext: () => ({ profile: 'main' }), credentialPresence: async () => true,
    resolveSecret: async (ref) => (ref === 'MINIMAX_API_KEY' ? 'sk-VOICE-FAKE-NEVER-LEAK' : null),
  });
  try {
    await svc.ensureReady();
    const list = await svc.invoke('list', { action: 'list', capability: 'speak', includeUnavailable: true }, { scope: 'main', session: 'sess-s3', origin: 'owner' });
    const lane = (list.capabilities || []).find((c) => c.id === 'speak');
    const health = Object.fromEntries((lane.adapters || []).map((a) => [a.id, a.health.state]));
    ok(health['cloud.volcengine.tts'] === 'ready' && health['cloud.minimax.tts'] === 'ready', '能力内核 list：配置齐全的火山备选=ready；MiniMax 凭据存在=ready（仅表示凭据/字段齐全）');
    const chatty = JSON.stringify(list);
    ok(!chatty.includes('AK-CAP-SECRET-0001') && !chatty.includes('sk-VOICE-FAKE-NEVER-LEAK') && !/Authorization/i.test(chatty), 'list 公开面不含任何 AccessKey/API key/Authorization');
    // 默认没有设置额度/启用付费适配器：显式选择云端也应被拒，且 fetch 零调用
    for (const adapter of ['cloud.minimax.tts', 'cloud.volcengine.tts']) {
      const r = await svc.invoke('run', { action: 'run', capability: 'speak', adapter, model: adapter === 'cloud.minimax.tts' ? 'speech-2.8-turbo' : 'volc-seed-icl-2.0', params: { text: '默认关闭验证' }, waitMs: 1500 }, { scope: 'main', session: 'sess-s3', origin: 'owner' });
      ok(r.ok === false && ['CAPABILITY_ADAPTER_DISABLED', 'CAPABILITY_BUDGET_NOT_SET', 'CAPABILITY_BUDGET_EXCEEDED'].includes(r.error?.code), `${adapter} 默认未启用/无额度：即使主人显式选择也拒绝（${r.error?.code || 'no-code'}）`);
      ok(!JSON.stringify(r).includes('AK-CAP-SECRET-0001') && !JSON.stringify(r).includes('sk-VOICE-FAKE-NEVER-LEAK'), `${adapter} 拒绝信封不含密钥`);
    }
    ok(fetchCalls === 0, '默认禁用/无额度下 fetch 零调用（不真实付费、不自动转云）');
  } finally {
    try { svc.close(); } catch {}
  }
}

// ══ 清理临时目录（只删自己创建的 genzai-p76fix-s3-*）══════════════════════════════════
for (const d of tempDirs) { try { if (path.basename(d).startsWith('genzai-p76fix-s3-')) fs.rmSync(d, { recursive: true, force: true }); } catch {} }

if (failures.length) {
  console.error(`\n❌ test-p76fix-voice-ui 失败 ${failures.length} 项（通过 ${passed} 项）：\n  - ${failures.slice(0, 20).join('\n  - ')}`);
  process.exit(1);
}
console.log(`\n✓ test-p76fix-voice-ui 通过：${passed} 项断言（发声页纯新架构 + 火山备选配置/脱敏/加密 + 旧发送链路同读 + 默认不云；零外网/零真实付费）`);
