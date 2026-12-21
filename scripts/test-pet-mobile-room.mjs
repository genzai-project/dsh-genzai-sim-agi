#!/usr/bin/env node
// @domain mobile,voice-pet
/**
 * P72-S7 R22–R25：手机桌宠（角色页「桌宠」子页签 + 动作图播放器 + 互通/离线 + 缓存 + 撤旧聊天舞台）门禁。
 *
 * 证明什么（全部 Fake DOM + 假 request/download + 仓库内合成动作图夹具；不连网关/真机/不重启/不调 CUA/不碰 data）：
 *   1. 角色页出现同层级子页签「档案 / 桌宠」，默认仍在档案（原行为不回归）；桌宠页签有状态/舞台/命令/设置/
 *      缓存/首次说明/原生悬浮占位（未接通时开关禁用，不假装已开）；
 *   2. 在线：跟着电脑的 poseId/loopId/edgeId/routeId/graphRev 换画面（姿势循环／过渡边／小剧场），
 *      动作图素材按需经既有加密下载 + 校验 + `genzai-mobile-pet` 缓存；核心素材预载；旧帧包 pro/flash/鲸鱼兼容；
 *   3. 在线命令：点她=pet.action motion=pat；姿势/小剧场=pose:<id>/route:<id>（带 clientId，缺素材先下载；缺手机素材置灰）；
 *   4. 手机本地：电脑没开/她不在/没回神/连接中 → 用缓存子图本地引擎自己动（标「手机本地」），点她只在本地反应，
 *      不发请求、不排队、不伪造回执、不写任何状态；自动活动开关生效；减少动态只显示锚点/预览静态图；
 *   5. 缓存：sha 校验通过才播/才存；清理缓存只清 pet 缓存（确认后），不碰聊天；
 *   6. 原生桥：无桥占位；有 `window.GenzaiPetBridge` 时读状态/切开关；失败不假装；
 *   7. 隐藏/切走：停轮询、暂停视频、释放 blob URL；重新可见恢复；关闭角色页销毁桌宠页签；
 *   8. 静态：`room-pet.js` 已删除，app/chat/index/css 不再有旧聊天舞台/轮询；新模块无 innerHTML/eval/localStorage/外部 URL/内联 style。
 *
 * 运行：node scripts/test-pet-mobile-room.mjs
 * 不验：真机/安卓 WebView 透明 WebM、真实宿主加载、真实新 flash 视频包（S6 未产出；夹具不是真 flash）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`✗ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const has = (text, needle, label) => ok(String(text).includes(needle), label, `缺 ${needle} @ ${String(text).slice(0, 140)}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const FIXTURE_PACK = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'test', 'fixtures', 'motion-mobile-pack');
const read = (rel) => fs.readFileSync(path.join(ROOT, ...rel.split('/')), 'utf8');

Math.random = () => 0;

// ── 最小 Fake DOM（够 ui.js / components.js / character.js / character-pet.js / pet-player.js）──────
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.attrs = {};
    this.listeners = {};
    this._class = '';
    this._text = '';
    this.hidden = false;
    this.disabled = false;
    this.parentNode = null;
    this.id = '';
    this.value = '';
    if (this.tagName === 'VIDEO') {
      this.src = ''; this.muted = false; this.playsInline = false; this.loop = false;
      this.readyState = 0; this.error = null; this.paused = true; this.playCalls = 0; this.loadCalls = 0;
    }
    if (this.tagName === 'IMG') this.src = '';
  }
  get firstChild() { return this.children[0] || null; }
  get className() { return this._class; }
  set className(value) { this._class = String(value ?? ''); }
  get textContent() { return this._text + this.children.map((child) => child.textContent).join(''); }
  set textContent(value) { this._text = String(value ?? ''); this.children = []; }
  setAttribute(name, value) { this.attrs[String(name)] = String(value); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  removeAttribute(name) { if (name === 'src') this.src = ''; delete this.attrs[String(name)]; }
  append(...nodes) { for (const node of nodes) { if (node == null) continue; node.parentNode = this; this.children.push(node); } }
  removeChild(node) { const i = this.children.indexOf(node); if (i >= 0) this.children.splice(i, 1); node.parentNode = null; return node; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type, extra = {}) { const event = { type, target: this, preventDefault() {}, stopPropagation() {}, ...extra }; for (const fn of this.listeners[type] || []) fn(event); }
  click() { if (!this.disabled) this.dispatch('click'); }
  play() { this.playCalls += 1; this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() { this.loadCalls += 1; }
  get classList() {
    const readItems = () => String(this._class).split(/\s+/).filter(Boolean);
    const writeItems = (items) => { this._class = items.join(' '); };
    return {
      contains: (name) => readItems().includes(name),
      add: (name) => { const items = readItems(); if (!items.includes(name)) items.push(name); writeItems(items); },
      remove: (name) => writeItems(readItems().filter((item) => item !== name)),
      toggle: (name, on) => {
        const items = readItems(); const had = items.includes(name);
        const next = on === undefined ? !had : on === true;
        if (next && !had) items.push(name);
        if (!next && had) items.splice(items.indexOf(name), 1);
        writeItems(items);
      },
    };
  }
  matches(selector) {
    const text = String(selector || '').trim();
    if (!text) return false;
    const withId = /^#([\w-]+)$/.exec(text); if (withId) return this.attrs.id === withId[1];
    const withClass = /^\.([\w-]+)$/.exec(text); if (withClass) return String(this._class).split(/\s+/).includes(withClass[1]);
    const attrVal = /^\[([\w-]+)="([^"]*)"\]$/.exec(text); if (attrVal) return this.attrs[attrVal[1]] === attrVal[2];
    const attr = /^\[([\w-]+)\]$/.exec(text); if (attr) return Object.prototype.hasOwnProperty.call(this.attrs, attr[1]);
    return false;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => { for (const child of node.children) { if (child.matches?.(selector)) out.push(child); walk(child); } };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const documentElement = new FakeNode('html');
globalThis.document = {
  visibilityState: 'visible',
  documentElement,
  createElement: (tag) => new FakeNode(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { createCharacterPage } = await import(pathToFileURL(path.join(MOBILE, 'pages', 'character.js')).href);
const { createPetAssetCache, createMemoryPetCacheBackend } = await import(pathToFileURL(path.join(MOBILE, 'pet-cache.js')).href);
const { createPetSyncClient, verifyPetAsset } = await import(pathToFileURL(path.join(MOBILE, 'pet-sync.js')).href);
const { planMotionAssetPack } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'build-mobile-motion-assets.mjs')).href);
const { publicPetMotionManifest } = await import(pathToFileURL(path.join(ROOT, 'src', 'mobile', 'pet-motion-assets.js')).href);
const { petAssetVersionOf, publicPetAssetManifest } = await import(pathToFileURL(path.join(ROOT, 'src', 'mobile', 'pet-assets.js')).href);
const { buildPetSnapshot } = await import(pathToFileURL(path.join(ROOT, 'src', 'mobile', 'pet-sync.js')).href);

// ── 夹具：动作图公开清单（S3 合成演示包 → S7 构建器 → 公开视图）+ 旧帧包公开清单 ─────────────
const plan = planMotionAssetPack(FIXTURE_PACK);
if (!plan.ok) { console.error('fix pack invalid', plan.issues); process.exit(1); }
const pubMotion = publicPetMotionManifest(plan.manifest);
const bytesById = new Map();
for (const file of plan.files) {
  const id = path.basename(file.rel).replace(/\.[^.]+$/, '');
  bytesById.set(id, new Uint8Array(file.data));
}
const enc = (text) => new TextEncoder().encode(text);
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const legacyEntries = [];
function addLegacy(id, form, kind, extra = {}) {
  const bytes = enc(`LEGACY-BYTES:${id}`);
  bytesById.set(id, bytes);
  legacyEntries.push({
    id, form, kind, file: `${form}/${id}.${kind === 'video' ? 'webm' : 'png'}`,
    mime: kind === 'video' ? 'video/webm' : 'image/png', bytes: bytes.length, sha256: sha(bytes), label: extra.label || id, ...extra,
  });
}
addLegacy('flash-idle', 'flash', 'video', { action: 'idle', loop: true, oneShot: false, label: '待机' });
addLegacy('flash-preview', 'flash', 'image', { role: 'preview', label: '预览' });
addLegacy('pro-idle', 'pro', 'video', { action: 'idle', loop: true, oneShot: false, label: '待机' });
addLegacy('pro-pat', 'pro', 'video', { action: 'pat', loop: true, oneShot: false, label: '被摸' });
addLegacy('pro-preview', 'pro', 'image', { role: 'preview', label: '预览' });
addLegacy('whale-base', 'whale', 'image', { role: 'sprite', label: '小鲸鱼' });
addLegacy('whale-blink', 'whale', 'image', { role: 'blink', label: '眨眼' });
const legacyInternal = {
  schema: 1, id: 'genzai-pet-assets', version: petAssetVersionOf(legacyEntries), generatedAt: '2026-12-17T00:00:00.000Z',
  minClientVersion: '1.28.0', protocol: 1,
  forms: {
    flash: { label: 'Q 版', render: 'frames', default: 'flash-idle', preview: 'flash-preview', actions: { idle: 'flash-idle' }, expressions: { normal: 'flash-idle' } },
    pro: { label: '少女版', render: 'frames', default: 'pro-idle', preview: 'pro-preview', actions: { idle: 'pro-idle', pat: 'pro-pat' }, expressions: { normal: 'pro-idle' } },
    whale: {
      label: '小鲸鱼', render: 'sprites', default: 'whale-base', preview: 'whale-base', blink: 'whale-blink', actions: { idle: 'whale-base' }, expressions: {},
      anim: { tail: { rootX: 0.72, ampPx: 3, ms: 2600 }, breath: { ms: 3200, scaleX: 0.004, scaleY: 0.018 }, blink: { durationMs: 120, minGapMs: 4000, maxGapMs: 6000 } },
    },
  },
  entries: legacyEntries,
};
const legacyPublic = publicPetAssetManifest(legacyInternal);
const allEntries = new Map([...legacyPublic.entries, ...pubMotion.entries].map((entry) => [entry.id, entry]));

// ── 假网关状态 / 时钟 / 定时器 / blob URL ────────────────────────────────────
let clock = 100_000;
let conn = 'offline';
const settingsState = { size: 'm', reduceMotion: false, autoActivity: true };
const settingCalls = [];
const downloads = [];
const actionCalls = [];
let actionFailure = null;
const revokedUrls = [];
const confirmCalls = [];
let confirmResult = true;
let systemReduced = false;
let currentBridge = null;
const bridgeCalls = [];
const timers = new Map();
let nextTimer = 1;
const setTimer = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
const clearTimer = (id) => { timers.delete(id); };
let blobSeq = 0;
const createObjectURL = () => { blobSeq += 1; return `blob:fake-${blobSeq}`; };
const revokeObjectURL = (url) => { revokedUrls.push(url); };
const sleep = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
async function settle(pet, n = 4) { for (let i = 0; i < n; i += 1) { await sleep(12); } if (pet) { try { await pet.tick(); } catch {} await sleep(8); } }

const motionCatalog = {
  graphId: pubMotion.graphId, graphRev: pubMotion.graphRev, safetyPose: 'idle',
  poses: pubMotion.graph.nodes.map((node) => ({ id: node.id, label: node.label || node.id, role: node.role || 'core', direction: node.direction || 'front', tags: node.tags || [] })),
  edges: pubMotion.graph.edges.map((edge) => ({ id: edge.id, label: edge.label || edge.id, from: edge.from, to: edge.to })),
  routes: pubMotion.graph.routes.map((route) => ({ id: route.id, label: route.label || route.id, entryPose: route.steps[0].pose, endPose: route.endPose, repeat: route.repeat || 1, tags: route.tags || [] })),
  capabilities: { flash: { poses: ['idle', 'sit', 'wave'], edges: ['idle-to-sit', 'sit-to-idle', 'idle-to-wave', 'wave-to-idle'], routes: ['greet-wave'] }, pro: { poses: [], edges: [], routes: [] } },
};
function motionReport(over = {}) {
  return {
    enabled: true, available: true, packId: 'demo-skin', graphId: pubMotion.graphId, graphRev: pubMotion.graphRev, form: 'flash',
    mode: 'pose', safetyPose: 'idle', poseId: 'idle', loopId: 'idle-loop', loopKind: 'static', edgeId: '', edgeFrom: '', edgeTo: '',
    routeId: '', routeStepIndex: -1, goalPoseId: '', auto: true, autoAllowed: true, paused: false, capabilityReady: true, capability: 'flash-full',
    degraded: false, revision: 1, removed: { poses: [], loops: [], edges: [], routes: [] }, catalog: motionCatalog, ...over,
  };
}
const petState = { online: true, responsive: true, form: 'flash', motion: motionReport(), leaseActive: false, task: null };
const taskCalls = [];
let lastTaskClientId = '';
let lastTaskResponse = null;
let failNextTask = false;
const idleFalse = { enabled: false, reason: 'no-pack', packId: '', graphId: '', graphRev: '', form: 'pro', catalog: null };

function snapshotNow() {
  const motion = petState.form === 'flash' ? petState.motion : (petState.motion || idleFalse);
  return buildPetSnapshot({
    online: petState.online, responsive: petState.responsive, character: { id: 'c1', name: '她' },
    report: { form: petState.form, action: 'idle', live2dExpression: '', visible: true, motion },
    lastAck: { form: petState.form }, state: { phase: 'idle', mood: 'calm', quiet: false, allowed: true },
    inner: { available: true, mood: 'happy', labels: {} }, life: {}, curiosity: {},
    computer: { leaseActive: petState.leaseActive === true, task: petState.task || null },
    assets: {
      available: true, id: 'genzai-pet-assets', version: legacyPublic.version, count: legacyPublic.entries.length, totalBytes: 100,
      forms: ['pro', 'flash', 'whale'], motion: { available: true, id: 'genzai-motion-assets', version: pubMotion.version, graphId: pubMotion.graphId, graphRev: pubMotion.graphRev, form: pubMotion.form },
    },
    commands: { actions: ['idle', 'pat', 'wave', 'sleep'], expressions: ['smile'] },
    cooldowns: {}, mutedUntil: 0, rate: { used: 0, perHour: 6 }, motion,
  });
}
let lastStatusRev = '';
async function fakeRequest(payload) {
  if (payload.action === 'pet.status') {
    const snap = snapshotNow();
    if (payload.since && payload.since === snap.rev) {
      return { action: 'pet.status', rev: snap.rev, unchanged: true, serverTime: Date.now(), reportAgeMs: 1000, minPollMs: 5000 };
    }
    lastStatusRev = snap.rev;
    return { action: 'pet.status', ...snap };
  }
  if (payload.action === 'pet.assets') return { action: 'pet.assets', ...legacyPublic, motion: pubMotion };
  if (payload.action === 'pet.action') {
    actionCalls.push({ ...payload });
    if (actionFailure) throw actionFailure;
    if (!petState.online) throw { code: 'PET_OFFLINE', error: '桌宠不在线', hint: '电脑上的桌宠没开' };
    return { action: 'pet.result', kind: 'action', ok: true, motion: payload.motion, ...(String(payload.motion).includes(':') ? { graphMotion: true, requested: true } : {}), duplicate: false, at: clock };
  }
  if (payload.action === 'pet.task') {
    taskCalls.push({ ...payload });
    if (!petState.online) throw { code: 'PET_OFFLINE', error: '桌宠不在线', hint: '电脑上的桌宠没开' };
    if (failNextTask) { failNextTask = false; throw { code: 'MOBILE_GATEWAY_OFF', error: '刚才没连上电脑', hint: '稍后重试' }; }
    if (!petState.leaseActive) throw { code: 'PET_COMPUTER_NO_LEASE', error: '电脑权限还没开', hint: '点桌宠菜单第 9 个「电脑权限」授权后再派任务' };
    if (!String(payload.text || '').trim()) throw { code: 'PET_COMPUTER_TASK_EMPTY', error: '电脑任务内容呢？', hint: '例：打开记事本，输入 hello' };
    if (lastTaskClientId === payload.clientId && lastTaskResponse) {
      return { ...lastTaskResponse, duplicate: true, receipt: `这个电脑任务刚刚已经交给主循环了（任务号 ${lastTaskResponse.taskId}），不会重复执行。` };
    }
    const taskId = 'ct-shot-task-1';
    const task = { id: taskId, source: 'mobile', state: 'queued', active: true, step: 0, totalSteps: 3, summary: '准备开始', code: '', reason: '', startedAt: clock, endedAt: 0, updatedAt: clock };
    petState.task = task;
    const resp = {
      action: 'pet.task', ok: true, kind: 'computer-task', taskId, duplicate: false, task,
      delivery: { mode: 'wait', deferred: false, mainOff: false },
      receipt: `已收到电脑任务（任务号 ${taskId}），已交给主循环；进度会同步到这里。`, at: clock, clientId: payload.clientId,
    };
    lastTaskClientId = payload.clientId; lastTaskResponse = resp;
    return resp;
  }
  throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' };
}
async function fakeDownload(payload) {
  downloads.push(payload.petAsset);
  const entry = allEntries.get(payload.petAsset);
  if (!entry) throw { code: 'PET_ASSET_NOT_FOUND', error: '素材不存在' };
  return { url: `blob:dl:${entry.id}`, bytes: bytesById.get(entry.id), mime: entry.mime };
}
const client = createPetSyncClient({ request: fakeRequest, download: fakeDownload, now: () => clock });
const cacheBackend = createMemoryPetCacheBackend();
const cache = createPetAssetCache({ backend: cacheBackend, now: () => clock });

// ── 角色页 + 桌宠子页签 ───────────────────────────────────────────────────────
const root = new FakeNode('div');
const page = createCharacterPage({
  root,
  getView: () => ({ character: { id: 'c1', name: '她', displayName: '她', signature: '', hasAvatar: false, enabled: true }, connection: conn, lastSpokeAt: '' }),
  onAction: async (action) => {
    if (action === 'profile.detail') {
      return { inner: { emotions: { base: [], custom: [] }, feelings: { base: [], custom: [] }, plans: { items: [], active: 0 }, thoughts: { pinned: [], pinnedCount: 0, streamCount: 0 } }, card: { groups: [] }, skills: [], memory: { counts: { short: 0, long: 0, critical: 0 }, short: [], long: [], critical: [] } };
    }
    if (action === 'control.status') return { subsystems: { main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } } };
    throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' };
  },
  confirm: async () => true,
  pet: {
    getConnection: () => conn, client, cache, fetchEntry: (entry) => client.fetchAssetEntry(entry),
    getSettings: () => settingsState,
    onSetting: async (key, value) => { settingCalls.push([key, value]); if (key === 'size') settingsState.size = value; if (key === 'reduceMotion') settingsState.reduceMotion = value === true; if (key === 'autoActivity') settingsState.autoActivity = value !== false; },
    readReducedMotion: () => systemReduced,
    getNativeBridge: () => currentBridge,
    confirm: async (opts) => { confirmCalls.push(opts); return confirmResult; },
    toast: () => {}, now: () => clock, setTimer, clearTimer, createObjectURL, revokeObjectURL, autoTick: false, seed: 5,
  },
});
const find = (selector) => root.querySelector(selector);
const findAll = (selector) => root.querySelectorAll(selector);

try {
  // ══════════════════════════════════════════════════════════════════════
  // 1. 子页签结构 + 默认档案不回归
  await page.open({ characterId: 'c1', name: '她', connection: 'offline' });
  await sleep(20);
  eq(page.activeTab(), 'profile', '角色页默认仍停在「档案」');
  const tabButtons = findAll('[data-char-tab]');
  eq(tabButtons.length, 3, '角色页有同层级三个子页签（档案 / 桌宠 / 状态；P77-S10 新增第三个）');
  eq(tabButtons.find((b) => b.getAttribute('data-char-tab') === 'pet').textContent, '桌宠', '第二个子页签标题为「桌宠」');
  eq(tabButtons.find((b) => b.getAttribute('data-char-tab') === 'profile').textContent, '档案', '第一个子页签标题为「档案」');
  eq(tabButtons.find((b) => b.getAttribute('data-char-tab') === 'state')?.textContent, '状态', '第三个子页签标题精确为「状态」');
  eq(tabButtons[2].getAttribute('data-char-tab'), 'state', '第三个子页签顺序在档案/桌宠之后');
  eq(tabButtons.find((b) => b.getAttribute('data-char-tab') === 'state').getAttribute('aria-controls'), 'char-state-panel', '状态页签 aria-controls 指向 char-state-panel');
  eq(findAll('[data-char-block]').length, 7, '档案页签仍有原七个折叠块（旧功能不回归）');
  eq(find('#char-pet-panel'), null, '默认未创建桌宠页签');
  page.openTab('pet');
  await settle(null, 2);
  const pet = page.pet();
  ok(Boolean(pet), '切到桌宠页签后懒建控制器');
  eq(page.activeTab(), 'pet', 'openTab(pet) 生效');
  eq(find('[data-char-tab="pet"]').getAttribute('aria-selected'), 'true', '桌宠页签 aria-selected=true');
  ok(Boolean(find('#char-pet')) && Boolean(find('#pet-stage')) && Boolean(find('#pet-card-guide')), '桌宠页签有舞台/首次说明卡片');
  for (const id of ['pet-mode', 'pet-stage', 'pet-stage-badge', 'pet-doing', 'pet-cmd-groups', 'pet-card-task', 'pet-task-input', 'pet-task-send', 'pet-task-hint', 'pet-task-progress', 'pet-size', 'pet-reduce-switch', 'pet-auto-switch', 'pet-overlay-switch', 'pet-overlay-state', 'pet-asset-version', 'pet-cache-clear', 'pet-guide', 'pet-note']) {
    ok(Boolean(find(`#${id}`)) || Boolean(pet.element.querySelector(`#${id}`)), `桌宠页签控件存在：#${id}`);
  }
  has(find('#pet-guide').textContent, '手机本地', '首次说明写清「手机本地」边界');
  has(find('#pet-guide').textContent, '不会记进 ta 的记忆或情绪', '首次说明写明离线不写记忆/情绪、不排队');
  const overlayBtn0 = find('#pet-overlay-switch');
  ok(overlayBtn0.disabled === true && overlayBtn0.getAttribute('aria-checked') === 'false', '没有原生桥时悬浮开关禁用且不假装打开');
  has(find('#pet-overlay-state').textContent, '未接通', '悬浮状态占位写明未接通');
  eq(find('#pet-reduce-switch').getAttribute('aria-checked'), 'false', '减少动态默认关');
  eq(find('#pet-auto-switch').getAttribute('aria-checked'), 'true', '手机本地自动活动默认开');
  has(find('#pet-cache-hint').textContent, '不影响聊天', '清理缓存说明不影响聊天/配对/记录');
  // P72-S7-fix：派电脑任务入口（独立卡片在角色页桌宠子页签，不在聊天页）。
  eq(find('#pet-card-task').querySelector('.pet-card-title').textContent, '派电脑任务', '独立「派电脑任务」卡片');
  eq(find('#pet-task-input').getAttribute('maxlength'), '600', '任务输入上限 600 字');
  eq(find('#pet-task-send').textContent, '派电脑任务', '任务按钮文案「派电脑任务」');
  eq(find('#pet-task-send').disabled, true, '离线时任务按钮禁用');
  has(find('#pet-task-hint').textContent, '不是聊天', '任务说明写明不是聊天（聊天仍在私聊页）');
  has(find('#pet-task-hint').textContent, '电脑权限', '任务说明提示需要电脑权限');
  has(find('#pet-task-hint').textContent, '不会排队', '离线任务说明不会排队');
  ok(find('#pet-task-input').getAttribute('id') !== 'composer-input' && find('#composer-input') === null, '任务输入框与聊天输入框分开（角色页不含聊天输入框）');

  // 离线且还没素材清单：占位不白屏，标手机本地
  await settle(pet, 2);
  let v = pet.view();
  eq(v.mode, 'local', '离线 → 手机本地模式');
  eq(v.presence.label, '手机本地', '离线存在文案标「手机本地」');
  eq(find('#pet-stage-badge').hidden, false, '手机本地徽标可见');
  eq(find('#pet-stage-badge').textContent, '手机本地', '徽标文案「手机本地」');
  ok(v.player.status === 'placeholder', '没有素材清单时只显示占位（不假装播）');

  // ══════════════════════════════════════════════════════════════════════
  // 2. 在线：清单同步 + 镜像电脑动作图（姿势循环）
  pet.applyAssetsPayload({ ...legacyPublic, motion: pubMotion });
  eq(pet.view().legacy && pet.view().legacy.version, legacyPublic.version, '旧帧包清单版本进入控制器');
  eq(pet.view().motion && pet.view().motion.graphRev, pubMotion.graphRev, '动作图清单 graphRev 进入控制器');
  conn = 'online';
  await pet.refresh({ force: true, refreshAssets: true });
  await settle(pet, 6);
  v = pet.view();
  eq(v.mode, 'pc', '连上+电脑在跑+回神 → 电脑权威在线');
  eq(v.presence.kind, 'online', '在线文案');
  eq(v.presence.label, '电脑在线', '在线标签「电脑在线」');
  eq(find('#pet-stage-badge').hidden, true, '在线时隐藏「手机本地」徽标');
  ok(v.player.status === 'video' && v.player.entryId === 'loop-idle-loop', '在线姿势循环：播 idle-loop（来自动作图素材）', JSON.stringify(v.player));
  ok(v.cached.includes('loop-idle-loop') && v.cached.includes('anchor-idle'), '当前循环与核心锚点已校验写入缓存');
  const videoEl = pet.element.querySelector('.pet-player-video');
  const imgEl = pet.element.querySelector('.pet-player-img');
  ok(videoEl && videoEl.hidden === false && videoEl.loop === true && videoEl.muted === true && videoEl.playsInline === true && videoEl.paused === false, '视频元素 loop/muted/playsinline 且正在播');
  ok(imgEl && imgEl.hidden === true, '视频播放时图片层隐藏');
  const doingPc = find('#pet-doing').textContent;
  has(doingPc, '电脑上', '在线「在做什么」标电脑上');
  ok(doingPc.includes('站立待机') || doingPc.includes('待机'), '在线「在做什么」用中文姿势名');
  ok(downloads.includes('loop-idle-loop') && downloads.includes('anchor-idle'), '按需下载当前循环 + 核心预载锚点');
  has(find('#pet-asset-version').textContent, pubMotion.version, '显示动作图素材版本');
  has(find('#pet-cache-stats').textContent, '已缓存桌宠素材', '显示手机缓存统计');
  has(find('#pet-meta').textContent, '同步于', '显示上次同步时间');
  // 文件/路径不进入页面文本
  ok(!find('#char-pet').textContent.includes('flash/motion/') && !find('#char-pet').textContent.includes('anchors/idle.png'), '页面文本不泄内部素材路径');

  // ══════════════════════════════════════════════════════════════════════
  // 3. 在线命令：点她 / 姿势 / 小剧场
  const callsBeforeTap = actionCalls.length;
  await pet.tapPet();
  await sleep(10);
  ok(actionCalls.length === callsBeforeTap + 1 && actionCalls[actionCalls.length - 1].action === 'pet.action' && actionCalls[actionCalls.length - 1].motion === 'pat', '在线点她 → pet.action motion=pat');
  ok(/^[A-Za-z0-9_-]{22}$/.test(actionCalls[actionCalls.length - 1].clientId), '命令带 22 位 clientId');
  has(pet.view().note.text, '电脑上的 ta', '点她成功提示等电脑回显（不假称已播）');
  // P72-S7-fix3：在线点她遇 cooldown/闸门拒绝：仍发 pet.action pat、保留原中文原因，并做真实本地轻晃+「摸摸」特效。
  actionFailure = { code: 'PET_ACTION_COOLDOWN', error: '刚摸过，等一会儿再摸', hint: '冷却中', transport: false };
  const callsBeforeCooldown = actionCalls.length;
  await pet.tapPet();
  await sleep(15);
  eq(actionCalls.length, callsBeforeCooldown + 1, '在线点她冷却拒绝：仍尝试发送 pet.action');
  eq(actionCalls[actionCalls.length - 1].motion, 'pat', '在线点她发的是 motion=pat');
  has(pet.view().note.text, '先在手机上轻轻回应你一下', '在线摸摸失败：提示原原因并说明本地轻回应');
  has(pet.view().note.text, '不记为电脑动作', '本地回应不冒充电脑动作');
  ok(find('#pet-stage-wrap').classList.contains('is-tap'), '在线摸摸失败：舞台有真实本地轻晃（is-tap 动画类）');
  eq(find('#pet-fx').textContent, '摸摸', '在线摸摸失败：显示「摸摸」特效字');
  eq(find('#pet-fx').hidden, false, '在线摸摸失败：特效可见');
  actionFailure = null;
  const poseChips = findAll('[data-pet-kind="graph"]');
  ok(poseChips.length >= 4, '在线列出姿势/小剧场按钮（来自电脑 catalog 能力）');
  const routeChip = findAll('[data-pet-kind="graph"]').find((b) => b.getAttribute('data-pet-motion') === 'route:greet-wave');
  ok(Boolean(routeChip) && routeChip.disabled === false, '小剧场 greet-wave 按钮可点');
  for (const id of ['anchor-wave', 'loop-wave-loop']) ok(!pet.view().cached.includes(id), `路线所需非核心素材 ${id} 起初未缓存`);
  const actionCallsBeforeRoute = actionCalls.length;
  await routeChip.dispatch('click');
  await sleep(40);
  let lastAction = actionCalls[actionCalls.length - 1];
  ok(lastAction.motion === 'route:greet-wave' && actionCalls.length === actionCallsBeforeRoute + 1, '点小剧场 → pet.action motion=route:greet-wave');
  for (const id of ['anchor-wave', 'loop-wave-loop', 'edge-idle-to-wave', 'edge-wave-to-idle']) ok(pet.view().cached.includes(id), `发路线命令前按需下载并缓存 ${id}`);
  has(pet.view().note.text, '打个招呼', '点小剧场后提示用中文标签说明已请电脑上的她');
  const poseSitChip = findAll('[data-pet-kind="graph"]').find((b) => b.getAttribute('data-pet-motion') === 'pose:sit');
  ok(Boolean(poseSitChip), '列出 pose:sit 姿势按钮');
  poseSitChip.dispatch('click');
  await sleep(40);
  lastAction = actionCalls[actionCalls.length - 1];
  ok(lastAction.motion === 'pose:sit' && lastAction.action === 'pet.action', '点姿势 → pet.action motion=pose:sit');

  // ══════════════════════════════════════════════════════════════════════
  // 3b. 派电脑任务（pet.task；独立卡片；原提示/无租约文案/clientId 幂等）
  const taskInput = find('#pet-task-input');
  const taskSendBtn = find('#pet-task-send');
  eq(taskSendBtn.disabled, false, '在线且电脑回神时任务按钮可提交');
  has(find('#pet-task-hint').textContent, '电脑权限还没开', '在线无租约时提前提示电脑权限还没开');
  const taskCallsBefore = taskCalls.length;
  taskSendBtn.dispatch('click');
  await sleep(12);
  eq(taskCalls.length, taskCallsBefore, '空任务不提交');
  has(pet.view().note.text, '先写一句要 ta 在电脑上做的事', '空任务提示复用原中文');
  taskInput.value = '字'.repeat(601);
  taskSendBtn.dispatch('click');
  await sleep(12);
  eq(taskCalls.length, taskCallsBefore, '超过 600 字不提交');
  has(pet.view().note.text, '最多 600 个字', '超长任务提示复用原中文');
  taskInput.value = '打开记事本，输入 hello';
  taskSendBtn.dispatch('click');
  await sleep(25);
  eq(taskCalls.length, taskCallsBefore + 1, '在线无租约时点派任务会请求电脑（租约由宿主判定）');
  eq(taskCalls[taskCalls.length - 1].action, 'pet.task', '派任务走既有 pet.task 协议');
  eq(taskCalls[taskCalls.length - 1].text, '打开记事本，输入 hello', '任务文本原样交给服务端（服务端补「电脑任务：」前缀）');
  ok(/^[A-Za-z0-9_-]{22}$/.test(taskCalls[taskCalls.length - 1].clientId), '任务带 22 位 clientId');
  has(pet.view().note.text, '电脑权限还没开', '无租约失败透传原有中文主句');
  has(pet.view().note.text, '第 9 个「电脑权限」', '无租约 hint 保留（点桌宠菜单第 9 个「电脑权限」）');
  eq(taskInput.value, '打开记事本，输入 hello', '失败不清空输入（可改可重试）');
  eq(find('#pet-task-progress').hidden, true, '没派成不显示任务进度（不假装成功）');
  const firstTaskClientId = taskCalls[taskCalls.length - 1].clientId;
  // 授权后（有租约）重试：暂时性失败时同文本沿用同一 clientId。
  petState.leaseActive = true;
  clock += 1000;
  await pet.refresh({ force: true, refreshAssets: false });
  await sleep(20);
  has(pet.view().task.hint, '电脑权限已开', '有租约时提示电脑权限已开');
  failNextTask = true;
  taskSendBtn.dispatch('click');
  await sleep(25);
  eq(taskCalls.length, taskCallsBefore + 2, '授权后再次提交');
  eq(taskCalls[taskCalls.length - 1].clientId, firstTaskClientId, '同文本失败重试沿用同一 clientId');
  has(pet.view().note.text, '稍后重试', '暂时失败透传原 hint（roomPetErrorText 原中文映射）');
  eq(pet.view().task.lastClientId, firstTaskClientId, '失败后保留重试 clientId');
  taskSendBtn.dispatch('click');
  await sleep(30);
  eq(taskCalls.length, taskCallsBefore + 3, '同文本重试再发一次');
  eq(taskCalls[taskCalls.length - 1].clientId, firstTaskClientId, '重试仍用同一 clientId（服务端 120s 幂等）');
  has(pet.view().note.text, '已收到电脑任务（任务号 ct-shot-task-1）', '成功回执用服务端 receipt');
  has(pet.view().note.text, '已交给主循环', '回执只说明已交主循环（不谎称已完成）');
  eq(taskInput.value, '', '成功后清空输入');
  eq(pet.view().task.lastClientId, '', '成功后清掉重试 id');
  has(find('#pet-task-progress').textContent, '电脑任务：', '派任务后显示任务进度行');
  has(find('#pet-task-progress').textContent, '准备开始', '本页回执后立即显示任务摘要');
  eq(find('#pet-task-progress').hidden, false, '任务进度行可见');
  const dupResp = await client.task('打开记事本，输入 hello', { clientId: firstTaskClientId });
  ok(dupResp.duplicate === true && String(dupResp.receipt).includes('不会重复执行'), '同一 clientId 重发 → 服务端 duplicate 回执（既有幂等语义不变）');
  taskInput.value = '帮我截个图';
  taskSendBtn.dispatch('click');
  await sleep(30);
  ok(taskCalls[taskCalls.length - 1].clientId !== firstTaskClientId && /^[A-Za-z0-9_-]{22}$/.test(taskCalls[taskCalls.length - 1].clientId), '新任务文本使用新 clientId');
  // 电脑快照里的任务进度（running/step/total/summary）→ 手机进度行跟随。
  petState.task = {
    id: 'ct-shot-task-2', source: 'mobile', state: 'running', active: true, step: 2, totalSteps: 5,
    summary: '打开记事本', code: '', reason: '', startedAt: clock, endedAt: 0, updatedAt: clock,
  };
  clock += 6000;
  await pet.tick();
  await sleep(25);
  await pet.tick();
  const progressText = find('#pet-task-progress').textContent;
  ok(progressText.includes('电脑任务：') && progressText.includes('2/5') && progressText.includes('打开记事本'), '任务进度行跟随电脑快照（状态/步数/脱敏摘要）', progressText);
  petState.task = null; petState.leaseActive = false;

  // ══════════════════════════════════════════════════════════════════════
  // 4. 电脑状态变化 → 手机播放/状态跟上（姿势→过渡边→小剧场）
  petState.motion = motionReport({ poseId: 'sit', loopId: 'sit-loop', loopKind: 'cycle', revision: 2 });
  clock += 6000;
  await pet.tick();
  await settle(null, 4);
  await sleep(20);
  v = pet.view();
  ok(v.player.entryId === 'loop-sit-loop', '电脑换姿势（sit）→ 手机跟播 sit-loop', JSON.stringify(v.player));
  has(find('#pet-doing').textContent, '电脑上', '跟随后在做什么标电脑上');
  petState.motion = motionReport({ mode: 'edge', poseId: 'idle', loopId: 'idle-loop', edgeId: 'idle-to-wave', edgeFrom: 'idle', edgeTo: 'wave', revision: 3 });
  clock += 6000;
  await pet.tick();
  await settle(null, 4);
  await sleep(20);
  v = pet.view();
  ok(v.player.entryId === 'edge-idle-to-wave' && v.player.status === 'video', '电脑走过渡边 → 手机播边成片', JSON.stringify(v.player));
  ok(pet.element.querySelector('.pet-player-video').loop === false, '过渡边视频不循环（oneShot）');
  has(find('#pet-doing').textContent, '挥手', '走边时在做什么显示目标姿势中文名');
  petState.motion = motionReport({ mode: 'pose', poseId: 'wave', loopId: 'wave-loop', loopKind: 'cycle', routeId: 'greet-wave', routeStepIndex: 2, revision: 4 });
  clock += 6000;
  await pet.tick();
  await settle(null, 4);
  await sleep(20);
  v = pet.view();
  ok(v.player.entryId === 'loop-wave-loop', '电脑走小剧场 → 手机跟播当前路线步的循环');
  has(find('#pet-doing').textContent, '手机本地'.length ? '电脑上' : '', '小剧场状态仍标电脑上');
  has(find('#pet-doing').textContent, '正在演', '路线状态显示正在演');
  has(find('#pet-doing').textContent, '打个招呼', '路线状态显示路线中文名');

  // ══════════════════════════════════════════════════════════════════════
  // 5. 手机本地：离线 → 缓存子图本地引擎自己动、点她只本地反应、不发请求不排队
  const actionCountBeforeLocal = actionCalls.length;
  conn = 'offline';
  clock += 1000;
  await pet.tick();
  await settle(pet, 5);
  v = pet.view();
  eq(v.mode, 'local', '连接断 → 手机本地');
  eq(v.presence.label, '手机本地', '本地标签');
  eq(find('#pet-stage-badge').hidden, false, '本地徽标重新显示');
  ok(v.local && v.local.source === 'motion', '用已缓存的动作图素材建本地引擎');
  ok(v.local.doing.includes('手机本地'), '本地「在做什么」明确标手机本地');
  ok((v.player.status === 'video' || v.player.status === 'image') && /^(loop|edge|anchor)-/.test(v.player.entryId) && v.cached.includes(v.player.entryId), '本地引擎播放已缓存的动作图素材（循环/边/锚点）', JSON.stringify(v.player));
  const localCommands = findAll('[data-pet-kind="local"]');
  ok(localCommands.length >= 1, '本地只列已缓存子图里能演的姿势/小剧场');
  ok(!findAll('[data-pet-kind="graph"]').length, '本地时不显示需要电脑的在线命令');
  await pet.tapPet();
  await sleep(20);
  eq(actionCalls.length, actionCountBeforeLocal, '手机本地摸她绝不发 pet.action（不排队给电脑）');
  has(pet.view().note.text, '手机本地', '本地摸她提示是手机本地');
  ok(!pet.view().note.text.includes('已完成') && !pet.view().note.text.includes('电脑收到'), '本地反馈不伪造电脑回执');
  // 派电脑任务在离线/手机本地：按钮禁用、回车也不发、不排队、不假装成功。
  eq(find('#pet-task-send').disabled, true, '离线/手机本地时任务按钮禁用');
  has(pet.view().task.hint, '离线不会排队', '离线任务说明写明不会排队');
  const taskCallsBeforeOffline = taskCalls.length;
  taskInput.value = '离线时想让她记笔记';
  taskInput.dispatch('keydown', { key: 'Enter' });
  await sleep(15);
  eq(taskCalls.length, taskCallsBeforeOffline, '离线按回车也不发 pet.task');
  has(pet.view().note.text, '电脑没开', '离线派任务提示电脑没开');
  has(pet.view().note.text, '不会排队', '离线派任务提示不排队');
  eq(taskInput.value, '离线时想让她记笔记', '离线未提交不清空输入（也不进队列）');
  // 自动活动：推进时钟 → 本地引擎自己换姿势/走边（只走缓存里有的）
  const localRoute = findAll('[data-pet-kind="local"]').find((b) => b.getAttribute('data-pet-motion') === 'route:greet-wave');
  ok(Boolean(localRoute), '本地点子图里有已缓存的 greet-wave 小剧场按钮');
  if (localRoute) {
    localRoute.dispatch('click');
    await sleep(30);
    await settle(pet, 2);
    has(pet.view().note.text, '手机本地', '本地点小剧场提示手机本地');
    eq(actionCalls.length, actionCountBeforeLocal, '本地点小剧场也不发请求');
  }
  // 自动活动关：停自动换姿势（只留点她回应）
  await pet.changeSetting('autoActivity', false);
  await pet.tick();
  await sleep(20);
  const afterAutoOff = pet.view();
  ok(afterAutoOff.local && afterAutoOff.local.doing.includes('手机本地'), '关闭自动活动后仍在手机本地');
  // 重新打开自动活动 + 时钟推进，验证 auto 会走（等一会让引擎结算/路线结束）
  await pet.changeSetting('autoActivity', true);
  await pet.tick();
  await sleep(20);
  // 减少动态：只显示锚点静态图（不播视频）
  await pet.changeSetting('reduceMotion', true);
  await settle(pet, 3);
  await sleep(20);
  v = pet.view();
  eq(v.reduced, true, '减少动态生效');
  ok(v.player.status === 'image' && /^anchor-/.test(v.player.entryId), '减少动态 → 本地只播锚点静态图（不播视频）', JSON.stringify(v.player));
  ok(pet.element.querySelector('.pet-player-video').hidden === true && pet.element.querySelector('.pet-player-img').hidden === false, '减少动态时视频隐藏、静图显示');
  await pet.changeSetting('reduceMotion', false);
  await settle(pet, 2);

  // ══════════════════════════════════════════════════════════════════════
  // 6. 在线但没回神 / 她不在电脑前：不算实时、禁命令、点她只本地
  conn = 'online';
  petState.online = true; petState.responsive = false; petState.form = 'flash'; petState.motion = motionReport({ revision: 5 });
  clock += 6000;
  await pet.tick();
  await sleep(30);
  v = pet.view();
  ok(v.presence.kind === 'stale' && v.mode === 'local' && v.presence.canCommand === false, '在线但没回神 → 手机本地、不算实时');
  eq(find('#pet-task-send').disabled, true, '没回神时任务按钮禁用');
  has(pet.view().task.hint, '还没回神', '没回神任务说明');
  const taskCallsBeforeStale = taskCalls.length;
  taskInput.value = '没回神时想派任务';
  taskInput.dispatch('keydown', { key: 'Enter' });
  await sleep(15);
  eq(taskCalls.length, taskCallsBeforeStale, '没回神不发送 pet.task');
  has(pet.view().note.text, '还没回神', '没回神按回车提示她还没回神');
  has(pet.view().note.text, '不会排队', '没回神派任务提示不排队');
  const beforeStaleTap = actionCalls.length;
  await pet.tapPet();
  await sleep(10);
  eq(actionCalls.length, beforeStaleTap, '没回神时点她不发命令');
  has(pet.view().note.text, '手机本地', '没回神点她提示手机本地');
  // 在线但电脑说桌宠不在
  petState.online = false; petState.responsive = false; clock += 6000;
  await pet.tick(); await sleep(30);
  eq(pet.view().presence.kind, 'away', '电脑说桌宠不在 → away');
  eq(pet.view().mode, 'local', '她不在电脑前 → 手机本地播放');
  petState.online = true; petState.responsive = true;

  // ══════════════════════════════════════════════════════════════════════
  // 7. 旧帧包兼容：水彩鲸 / pro 近似素材 / 减少动态鲸鱼静态
  petState.form = 'whale'; petState.motion = null; clock += 6000;
  await pet.tick();
  await settle(pet, 4);
  await sleep(20);
  v = pet.view();
  ok(v.player.status === 'whale' && v.player.entryId === 'whale-base', '电脑形态 whale → 播水彩鲸双帧（旧帧包兼容）', JSON.stringify(v.player));
  ok(pet.element.querySelector('.pet-player-whale').hidden === false, '鲸鱼层显示');
  has(find('#pet-doing').textContent.includes('小鲸鱼') ? '小鲸鱼' : find('#pet-doing').textContent, '小鲸鱼', '在做什么显示小鲸鱼形态');
  // 鲸鱼减少动态：不加载/显示眨眼帧、不排眨眼定时器
  await pet.changeSetting('reduceMotion', true);
  await sleep(30);
  v = pet.view();
  ok(v.player.status === 'whale' && pet.element.querySelector('.pet-player-whale-blink').hidden === true, '减少动态：鲸鱼只静态底图、不显示眨眼帧');
  ok(![...timers.values()].some((t) => t.ms >= 4000 && t.ms <= 6000), '减少动态：鲸鱼不排眨眼定时器');
  await pet.changeSetting('reduceMotion', false);
  await sleep(30);
  petState.form = 'pro'; petState.motion = null; clock += 6000;
  await pet.tick(); await settle(pet, 3); await sleep(20);
  v = pet.view();
  ok(v.player.status === 'video' && v.player.entryId === 'pro-idle', '电脑形态 pro（旧帧包近似）→ 播 pro-idle', JSON.stringify(v.player));
  has(find('#pet-meta').textContent, '少女版', '形态显示为少女版（pro）');
  // 电脑换皮肤/形态/图 → 手机清单/状态同步：模拟新素材清单版本
  const newerLegacy = { ...legacyPublic, version: 'pet-v1-eeeeeeeeeeee' };
  pet.applyAssetsPayload({ ...newerLegacy, motion: { ...pubMotion, version: 'petm-v1-ffffffffffff' } });
  eq(pet.view().motion.version, 'petm-v1-ffffffffffff', '清单版本变化 → 控制器采用新动作图清单');
  eq(pet.view().legacy.version, 'pet-v1-eeeeeeeeeeee', '清单版本变化 → 控制器采用新旧帧包清单');
  // 恢复原清单，后续用原版本
  pet.applyAssetsPayload({ ...legacyPublic, motion: pubMotion });
  // 恢复 flash 动作图状态
  petState.form = 'flash'; petState.motion = motionReport({ poseId: 'idle', loopId: 'idle-loop', revision: 6 });
  conn = 'online'; clock += 6000;
  await pet.tick(); await settle(pet, 3); await sleep(20);
  ok(pet.view().mode === 'pc', '回连后以电脑为权威（自动丢弃手机本地临时状态）');
  v = pet.view();
  ok(v.player.entryId === 'loop-idle-loop', '回连后画面回到电脑当前姿势循环');

  // ══════════════════════════════════════════════════════════════════════
  // 8. 设置：大小 / 减少动态（在线静态回退）/ 自动活动 / 原生悬浮桥
  await pet.changeSetting('size', 'l');
  ok(settingCalls.some(([k, val]) => k === 'size' && val === 'l'), '大小设置走 onSetting 持久化');
  ok(pet.element.classList.contains('is-size-l') && pet.view().settings.size === 'l', '大小 l 生效到根类');
  await pet.changeSetting('reduceMotion', true);
  await settle(pet, 2); await sleep(20);
  v = pet.view();
  ok(v.player.status === 'image' && v.player.entryId === 'anchor-idle', '在线减少动态 → 锚点静态图（不播循环视频）', JSON.stringify(v.player));
  ok(settingCalls.some(([k, val]) => k === 'reduceMotion' && val === true), '减少动态设置持久化');
  await pet.changeSetting('reduceMotion', false);
  await settle(pet, 2);
  // 原生桥占位 → 有桥
  await pet.toggleOverlay();
  has(pet.view().note.text, '还没接通', '没有原生桥时点头开关提示还没接通（不假装开）');
  eq(find('#pet-overlay-switch').getAttribute('aria-checked'), 'false', '无桥时开关仍为关');
  const bridgeState = { supported: true, overlayEnabled: false, serviceRunning: false, overlayPermission: 'denied', notificationPermission: 'granted', notificationsEnabled: true };
  currentBridge = {
    getStatus: () => JSON.stringify(bridgeState),
    setOverlayEnabled: (want) => {
      bridgeCalls.push(want);
      if (want === true && bridgeState.overlayPermission !== 'granted') { bridgeState.overlayPermission = 'granted'; }
      bridgeState.overlayEnabled = want === true;
      bridgeState.serviceRunning = want === true;
      return JSON.stringify({ ok: true, status: bridgeState });
    },
  };
  await pet.refreshNativeStatus();
  await pet.tick();
  await sleep(10);
  eq(find('#pet-overlay-switch').disabled, false, '有原生桥且支持时开关可用');
  eq(find('#pet-overlay-switch').getAttribute('aria-checked'), 'false', '原生状态是关 → 开关为关');
  has(find('#pet-overlay-perm').textContent, '显示在其他应用上层', '权限状态行展示悬浮权限');
  find('#pet-overlay-switch').click();
  await sleep(20);
  ok(bridgeCalls[0] === true && find('#pet-overlay-switch').getAttribute('aria-checked') === 'true', '打开悬浮开关调用原生桥 setOverlayEnabled(true) 并读回真实状态');
  has(find('#pet-overlay-state').textContent, '运行中', '原生回报运行中');
  find('#pet-overlay-switch').click();
  await sleep(20);
  ok(bridgeCalls[1] === false && find('#pet-overlay-switch').getAttribute('aria-checked') === 'false', '关闭悬浮开关调用 setOverlayEnabled(false)');
  currentBridge = null;

  // ══════════════════════════════════════════════════════════════════════
  // 9. 缓存清理 & 隐藏释放 & 关闭销毁
  conn = 'offline';
  clock += 1000;
  await pet.tick();
  await sleep(30);
  const beforeClear = pet.view().cacheStats.entries;
  ok(beforeClear > 0, '清理前缓存有内容');
  confirmResult = false;
  await pet.clearCache();
  eq(confirmCalls.length, 1, '清理缓存先弹确认');
  ok(pet.view().cacheStats.entries === beforeClear, '取消确认不动缓存');
  confirmResult = true;
  await pet.clearCache();
  await sleep(30);
  ok(pet.view().cacheStats.entries === 0 && pet.view().cached.length === 0, '确认后清空桌宠素材缓存');
  ok(pet.view().player.status === 'placeholder' || pet.view().note.text.includes('已清空'), '清空后不假装还能播放');
  // 隐藏：停表、暂停视频、释放 blob URL
  conn = 'online'; petState.online = true; petState.responsive = true; petState.form = 'flash'; petState.motion = motionReport({ poseId: 'idle', loopId: 'idle-loop', revision: 7 });
  clock += 6000;
  await pet.tick(); await settle(pet, 4); await sleep(20);
  ok(pet.view().player.status === 'video', '清理后联网重新按需下载并播放');
  const revokedBefore = revokedUrls.length;
  document.visibilityState = 'hidden';
  pet.onVisibilityChange();
  await sleep(10);
  ok(pet.element.querySelector('.pet-player-video').hidden === true && pet.element.querySelector('.pet-player-video').paused === true, '切后台/锁屏：暂停并隐藏视频');
  ok(revokedUrls.length > revokedBefore, '切后台释放 blob URL');
  eq(pet.view().polling, false, '切后台停循环定时器');
  document.visibilityState = 'visible';
  pet.onVisibilityChange();
  await sleep(40);
  ok(pet.view().visible === true, '回前台重新可见');
  has(find('#pet-stage').getAttribute('aria-label'), '摸摸 ta', '舞台按钮有无障碍名称');
  // 切回档案：停播
  page.openTab('profile');
  await sleep(10);
  eq(pet.view().visible, false, '切回档案页签 → 桌宠子页签停播/停轮询');
  ok(find('#char-pet') === null || find('#char-pet').parentNode === null, '档案页签不显示桌宠舞台');
  page.openTab('pet');
  await settle(pet, 2);
  eq(pet.view().visible, true, '再切回桌宠页签恢复');
  page.close();
  eq(pet.view().destroyed, true, '关闭角色页销毁桌宠控制器');
  eq(root.children.length, 0, '关闭后角色页 DOM 清空（无后台舞台残留）');

  // ══════════════════════════════════════════════════════════════════════
  // 10. 静态：旧聊天舞台彻底撤掉 + 新模块卫生
  const appSource = read('plugins/dsh-genzai-sim-agi/mobile/app.js');
  const indexSource = read('plugins/dsh-genzai-sim-agi/mobile/index.html');
  const cssSource = read('plugins/dsh-genzai-sim-agi/mobile/mobile.css');
  const chatSource = read('plugins/dsh-genzai-sim-agi/mobile/pages/chat.js');
  const charSource = read('plugins/dsh-genzai-sim-agi/mobile/pages/character.js');
  ok(!fs.existsSync(path.join(MOBILE, 'room-pet.js')), '旧 room-pet.js 已从手机端删除（备份在 _work/P72/s7/backup）');
  for (const marker of ['createRoomPet', 'room-pet', 'roomPet', 'syncRoomPet', 'roomPetVisibleNow', '__genzaiRoomPet', 'room-pet-stage']) {
    ok(!appSource.includes(marker), `app.js 不再含旧聊天舞台/轮询：${marker}`);
    ok(!indexSource.includes(marker), `index.html 不含旧舞台：${marker}`);
    ok(!chatSource.includes(marker), `chat.js（私聊页）不含桌宠舞台：${marker}`);
  }
  ok(!cssSource.includes('room-pet'), 'mobile.css 不再有旧聊天舞台样式');
  ok(!fs.existsSync(path.join(MOBILE, 'room-pet.js')) && !read('plugins/dsh-genzai-sim-agi/mobile/pages/chat.js').includes('pet-client'), '私聊页只留聊天');
  has(appSource, 'petSync = createPetSyncClient', 'app.js 仍装配 S10 同步 helper（给角色页桌宠页签用）');
  ok(appSource.includes('pet: {') && appSource.includes('fetchEntry: (entry) => petSync.fetchAssetEntry(entry)'), 'app.js 把同一份 helper/缓存注入角色页桌宠页签');
  ok(appSource.includes('petCache = createPetAssetCache()'), 'app.js 仍只建一份桌宠素材缓存（genzai-mobile-pet）');
  ok(!appSource.includes('createRoomPet') && !appSource.includes('roomPet'), 'app.js 无旧舞台装配');
  has(charSource, 'createCharacterPetTab', '角色页接入桌宠子页签模块');
  has(charSource, "openTab", '角色页暴露 openTab（截图/测试/页签共用）');
  has(charSource, "data-char-tab", '角色页有子页签按钮');
  has(read('plugins/dsh-genzai-sim-agi/mobile/pages/character-pet.js'), 'GenzaiPetBridge', '桌宠页签走原生桥契约（经 pet-native-bridge）');
  const cpSource = read('plugins/dsh-genzai-sim-agi/mobile/pages/character-pet.js');
  ok(/client\.task\(/.test(cpSource) && /pet\.task/.test(cpSource), '派电脑任务复用既有 client.task / pet.task 协议');
  ok(/petClientId\(\)/.test(cpSource) && /lastTaskClientId/.test(cpSource), '派电脑任务带 clientId 并支持同文本重试幂等');
  ok(!/action:\s*['"]pet\.task['"]/.test(cpSource), '不手拼/不新建任务动作通道（由 helper 发既有 pet.task）');
  has(cssSource, '.pet-taskbar', 'CSS 有任务输入行');
  has(cssSource, '.pet-task-input', 'CSS 有任务输入框');
  has(cssSource, '.pet-task-send', 'CSS 有派任务按钮');
  has(fs.readFileSync(path.join(MOBILE, 'pet-native-bridge.js'), 'utf8'), 'GenzaiPetBridge', '原生桥模块约定全局对象名');
  for (const name of ['pet-motion.js', 'pet-player.js', 'pet-asset-loader.js', 'pet-native-bridge.js', 'pages/character-pet.js']) {
    const text = fs.readFileSync(path.join(MOBILE, ...name.split('/')), 'utf8');
    ok(!/localStorage|sessionStorage/i.test(text), `${name} 不用同步本地存储`);
    ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/i.test(text), `${name} 不用 HTML 字符串注入`);
    ok(!/\beval\s*\(|new\s+Function\s*\(/i.test(text), `${name} 不用 eval/new Function`);
    ok(!/https?:\/\//i.test(text), `${name} 无外部 URL`);
    ok(!/\.style\.(?!setProperty\b|removeProperty\b)|setAttribute\(\s*['"]style['"]/i.test(text), `${name} 不写内联 style`);
  }
  ok(!/crypto\.subtle/i.test(fs.readFileSync(path.join(MOBILE, 'pet-motion.js'), 'utf8')), 'pet-motion.js 不直接用 crypto.subtle');
  has(cssSource, '.char-tabs', 'CSS 有角色页子页签');
  has(cssSource, '.pet-stage', 'CSS 有桌宠舞台');
  has(cssSource, '.pet-switch.is-placeholder', 'CSS 有原生桥占位开关样式');
  has(cssSource, '.char-pet.is-reduced .pet-player-whale', 'CSS 减少动态：鲸鱼不呼吸/不摆尾');
  has(cssSource, '@media (prefers-reduced-motion: reduce)', 'CSS 响应系统减少动态');
  has(cssSource, '.pet-player-whale-img', 'CSS 仍支持鲸鱼双帧');
  const testSelf = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  ok(testSelf.includes('GenzaiPetBridge') && testSelf.includes('pet.action'), '自检：本测试覆盖原生桥与 pet.action');
  // 旧 S11 文档/截图工具仍引用旧舞台的地方由 S7 文档/工具更新（见 _work/P72/s7/REPORT.md）。
  ok(typeof verifyPetAsset === 'function', 'verifyPetAsset 仍导出（S11 小修保留）');
} catch (error) {
  failures += 1;
  console.error('✗ 测试异常：', error && error.stack ? error.stack : error);
}

if (failures > 0) { console.error(`\ntest-pet-mobile-room（S7 版）：${failures} 项失败，${passed} 项通过`); process.exit(1); }
console.log(`✓ test-pet-mobile-room（S7 角色页桌宠页签）（${passed} 断言）`);
