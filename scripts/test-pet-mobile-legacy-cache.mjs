#!/usr/bin/env node
// @domain mobile,voice-pet
/**
 * P72-S7-fix2（真机反馈回归）：只有旧帧包（motion:null + motionError PET_ASSETS_MISSING）+ 空缓存时，
 * 手机角色页「桌宠」子页签在 online（snapshot 未到 / loading / stale 手机本地 / pc）也要先拉清单并预热旧帧包，
 * 用缓存显示人；离线绝不下载；motionError 绝不阻断旧帧包；刷新按钮强制重拉 assets 并重试/更新缓存统计；
 * 下载失败显示短 code（不伪造成功）。
 *
 * 运行：node scripts/test-pet-mobile-legacy-cache.mjs
 * 全部 Fake DOM + 假 request/download + 内存缓存后端的 IndexedDB 替身；不连网关/不碰真实 data。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

let passed = 0;
let failures = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failures += 1; console.error(`✗ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const has = (text, needle, label) => ok(String(text).includes(needle), label, `缺 ${needle} @ ${String(text).slice(0, 160)}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');

// ── Fake DOM（够 ui/components/character/character-pet/pet-player）──────────────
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

globalThis.document = {
  visibilityState: 'visible',
  documentElement: new FakeNode('html'),
  createElement: (tag) => new FakeNode(tag),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
};

const { createCharacterPage } = await import(pathToFileURL(path.join(MOBILE, 'pages', 'character.js')).href);
const { createPetAssetCache, createMemoryPetCacheBackend } = await import(pathToFileURL(path.join(MOBILE, 'pet-cache.js')).href);
const { createPetSyncClient } = await import(pathToFileURL(path.join(MOBILE, 'pet-sync.js')).href);
const { petAssetVersionOf, publicPetAssetManifest } = await import(pathToFileURL(path.join(ROOT, 'src', 'mobile', 'pet-assets.js')).href);
const { buildPetSnapshot } = await import(pathToFileURL(path.join(ROOT, 'src', 'mobile', 'pet-sync.js')).href);

// ── 真实形状的旧帧包公开清单（pro/flash/whale；34 条的精简同构版）──────────────
const enc = (text) => new TextEncoder().encode(text);
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const bytesById = new Map();
const legacyEntries = [];
function addLegacy(id, form, kind, extra = {}) {
  const bytes = enc(`LEGACY-BYTES:${id}`);
  bytesById.set(id, bytes);
  legacyEntries.push({
    id, form, kind, file: `${form}/${id}.${kind === 'video' ? 'webm' : 'png'}`,
    mime: kind === 'video' ? 'video/webm' : 'image/png', bytes: bytes.length, sha256: sha(bytes), label: extra.label || id, ...extra,
  });
}
for (const form of ['pro', 'flash']) {
  addLegacy(`${form}-preview`, form, 'image', { role: 'preview', label: form === 'pro' ? '预览图' : '预览' });
  addLegacy(`${form}-idle`, form, 'video', { action: 'idle', loop: true, oneShot: false, label: '待机' });
  addLegacy(`${form}-pat`, form, 'video', { action: 'pat', loop: true, oneShot: false, label: '被摸' });
}
addLegacy('whale-base', 'whale', 'image', { role: 'sprite', label: '小鲸鱼' });
addLegacy('whale-blink', 'whale', 'image', { role: 'blink', label: '眨眼' });
const legacyInternal = {
  schema: 1, id: 'genzai-pet-assets', version: petAssetVersionOf(legacyEntries), generatedAt: '2026-12-17T00:00:00.000Z',
  minClientVersion: '1.28.0', protocol: 1,
  forms: {
    flash: { label: 'Q 版', render: 'frames', default: 'flash-idle', preview: 'flash-preview', actions: { idle: 'flash-idle', pat: 'flash-pat' }, expressions: { normal: 'flash-idle' } },
    pro: { label: '少女版', render: 'frames', default: 'pro-idle', preview: 'pro-preview', actions: { idle: 'pro-idle', pat: 'pro-pat' }, expressions: { normal: 'pro-idle' } },
    whale: {
      label: '小鲸鱼', render: 'sprites', default: 'whale-base', preview: 'whale-base', blink: 'whale-blink', actions: { idle: 'whale-base' }, expressions: {},
      anim: { tail: { rootX: 0.72, ampPx: 3, ms: 2600 }, breath: { ms: 3200, scaleX: 0.004, scaleY: 0.018 }, blink: { durationMs: 120, minGapMs: 4000, maxGapMs: 6000 } },
    },
  },
  entries: legacyEntries,
};
const legacyPublic = publicPetAssetManifest(legacyInternal);
const bytesForDownload = (entry) => {
  const own = bytesById.get(entry.id);
  if (own) return own;
  const bytes = enc(`LEGACY-BYTES:${entry.id}`);
  bytesById.set(entry.id, bytes);
  return bytes;
};
// 校验：测试夹具确实过现有公开 manifest 形状（motion-only 字段由假网关追加）。
ok(legacyEntries.length === 8 && legacyPublic.entries.length === 8, '夹具是真实形状的旧帧包公开清单（8 条：pro/flash 预览+idle+pat + 鲸鱼双帧）');
ok(legacyPublic.forms.pro && legacyPublic.forms.flash && legacyPublic.forms.whale, '夹具含 pro/flash/whale 三形态');

const sleep = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(pred, timeoutMs = 2500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try { if (await pred()) return true; } catch {}
    await sleep(12);
  }
  return false;
}

/** 为每个场景建独立的角色页/桌宠控制器/缓存/假网关。 */
function createEnv(options = {}) {
  const env = {
    conn: options.connection || 'online',
    statusMode: options.statusMode || 'ok', // 'ok' | 'reject'
    online: options.online !== false,
    responsive: options.responsive !== false,
    form: options.form || 'pro',
    assetsMode: options.assetsMode || 'ok', // 'ok' | 'reject'
    failRemaining: { ...(options.failDownloads || {}) },
    assetsCalls: [], statusCalls: [], downloads: [], actionCalls: [],
    clock: 500_000,
    settings: { size: 'm', reduceMotion: false, autoActivity: true },
    backend: createMemoryPetCacheBackend(),
    blobSeq: 0,
    timers: new Map(), nextTimer: 1,
  };
  env.setTimer = (fn, ms) => { const id = env.nextTimer++; env.timers.set(id, { fn, ms }); return id; };
  env.clearTimer = (id) => { env.timers.delete(id); };
  env.createObjectURL = () => { env.blobSeq += 1; return `blob:s7fix-${env.blobSeq}`; };
  env.revokeObjectURL = () => {};
  env.cache = createPetAssetCache({ backend: env.backend, now: () => env.clock });

  async function fakeRequest(payload) {
    if (payload.action === 'pet.status') {
      env.statusCalls.push({ ...payload });
      if (env.statusMode === 'reject') throw { code: 'MOBILE_GATEWAY_OFF', error: '连不上电脑', hint: '确认电脑开着、手机和电脑在同一个 Wi-Fi' };
      const built = buildPetSnapshot({
        online: env.online, responsive: env.responsive, character: { id: 'c1', name: '她' },
        report: { form: env.form, action: 'idle', live2dExpression: '', visible: true, motion: null },
        lastAck: { form: env.form }, state: { phase: 'idle', mood: 'calm', quiet: false, allowed: true },
        inner: { available: true, mood: 'happy', labels: {} }, life: {}, curiosity: {},
        computer: { leaseActive: false, task: null },
        assets: {
          available: true, id: 'genzai-pet-assets', version: legacyPublic.version, count: legacyPublic.entries.length, totalBytes: 100,
          forms: ['pro', 'flash', 'whale'], motion: { available: false, code: 'PET_ASSETS_MISSING' },
        },
        commands: { actions: ['idle', 'pat', 'wave'], expressions: ['smile'] },
        cooldowns: {}, mutedUntil: 0, rate: { used: 0, perHour: 6 }, motion: null,
      });
      return { action: 'pet.status', ...built };
    }
    if (payload.action === 'pet.assets') {
      env.assetsCalls.push({ ...payload });
      if (env.assetsMode === 'reject') throw { code: 'MOBILE_INTERNAL', error: '素材清单刚才没取回来', hint: '稍后重试' };
      return {
        action: 'pet.assets', ...legacyPublic,
        motion: null,
        motionError: { code: 'PET_ASSETS_MISSING', error: '电脑上还没有手机动作图素材包', hint: '在电脑上重新生成手机素材包后再试' },
      };
    }
    if (payload.action === 'pet.action') { env.actionCalls.push({ ...payload }); throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' }; }
    throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' };
  }
  async function fakeDownload(payload) {
    const id = payload.petAsset;
    env.downloads.push(id);
    const entry = legacyPublic.entries.find((item) => item.id === id);
    if (!entry) throw { code: 'PET_ASSET_NOT_FOUND', error: '素材不存在' };
    if (Number(env.failRemaining[id]) > 0) {
      env.failRemaining[id] -= 1;
      throw { code: 'PET_ASSET_FETCH', error: '刚才没下载成功', hint: '稍后重试' };
    }
    return { url: `blob:dl:${id}`, bytes: bytesForDownload(entry), mime: entry.mime };
  }
  env.client = createPetSyncClient({ request: fakeRequest, download: fakeDownload, now: () => env.clock });
  env.root = new FakeNode('div');
  env.page = createCharacterPage({
    root: env.root,
    getView: () => ({ character: { id: 'c1', name: '她', displayName: '她', signature: '', hasAvatar: false, enabled: true }, connection: env.conn, lastSpokeAt: '' }),
    onAction: async (action) => {
      if (action === 'profile.detail') {
        return { inner: { emotions: { base: [], custom: [] }, feelings: { base: [], custom: [] }, plans: { items: [], active: 0 }, thoughts: { pinned: [], pinnedCount: 0, streamCount: 0 } }, card: { groups: [] }, skills: [], memory: { counts: { short: 0, long: 0, critical: 0 }, short: [], long: [], critical: [] } };
      }
      if (action === 'control.status') return { subsystems: { main: { enabled: true }, qq: { enabled: false }, bili: { enabled: false }, work: { enabled: false }, paint: { enabled: false } } };
      throw { code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的操作' };
    },
    confirm: async () => true,
    pet: {
      getConnection: () => env.conn, client: env.client, cache: env.cache,
      fetchEntry: (entry) => env.client.fetchAssetEntry(entry),
      getSettings: () => env.settings,
      onSetting: async (key, value) => { if (key === 'size') env.settings.size = value; if (key === 'reduceMotion') env.settings.reduceMotion = value === true; if (key === 'autoActivity') env.settings.autoActivity = value !== false; },
      readReducedMotion: () => false,
      getNativeBridge: () => null,
      confirm: async () => true, toast: () => {},
      now: () => env.clock, setTimer: env.setTimer, clearTimer: env.clearTimer,
      createObjectURL: env.createObjectURL, revokeObjectURL: env.revokeObjectURL,
      autoTick: false, seed: 5,
    },
  });
  return env;
}

async function openPetTab(env) {
  await env.page.open({ characterId: 'c1', name: '她', connection: env.conn });
  await sleep(20);
  env.page.openTab('pet');
  env.pet = env.page.pet();
  env.find = (selector) => env.root.querySelector(selector);
  return env.pet;
}

const envs = [];
try {
  // ══════════════════════════════════════════════════════════════════════
  // A. online + snapshot 未到（status 请求失败）+ 只有旧帧包 + 空缓存：也要拉 assets 并预热 pro
  {
    const env = createEnv({ connection: 'online', statusMode: 'reject' });
    envs.push(env);
    const pet = await openPetTab(env);
    const ready = await waitUntil(() => env.assetsCalls.length >= 1 && pet.view().cached.includes('pro-preview') && pet.view().cached.includes('pro-idle'));
    ok(ready, 'snapshot 未到：连接 online 仍会拉 pet.assets 并预热 pro（preview+idle）');
    ok(env.statusCalls.length >= 1, '确实尝试过 pet.status（未到/失败）');
    eq(env.assetsCalls.length >= 1, true, 'snapshot 未到也调用了 pet.assets');
    ok(env.assetsCalls[0].action === 'pet.assets', '走既有 pet.assets 动作');
    ok(env.downloads[0] === 'pro-preview', '预热顺序：先下载静态 preview（人先出来）', JSON.stringify(env.downloads));
    ok(env.downloads.includes('pro-idle'), '再下载 idle 循环成片');
    ok(!env.downloads.some((id) => id.startsWith('flash-') || id.startsWith('whale-')), '未到 snapshot 时默认只预热 pro，不把三种形态全下');
    const shown = await waitUntil(() => ['video', 'image'].includes(pet.view().player.status) && ['pro-idle', 'pro-preview'].includes(pet.view().player.entryId));
    ok(shown, '用已缓存旧帧包显示人（不再是占位）', JSON.stringify(pet.view().player));
    const v = pet.view();
    eq(v.legacy.version, legacyPublic.version, '旧帧包清单已采用（真实形状公开清单）');
    eq(v.motion, null, 'motion 缺失 → 动作图清单为 null');
    ok(Boolean(v.motionError), 'motionError 被记录（不阻断旧帧包）');
    eq(v.presence.label, '手机本地', 'snapshot 未到 → 显示手机本地（不假装电脑权威）');
    has(env.find('#pet-asset-version').textContent, '新动作包还没接入，先显示现有形象', '页面人话：新动作包还没接入，先显示现有形象');
    ok(!env.find('#pet-asset-version').textContent.includes('不可用'), '不再用「不可用」吓用户');
    has(env.find('#pet-asset-version').textContent, legacyPublic.version, '仍显示旧帧包版本');
    const stats = await env.cache.stats();
    ok(stats.entries >= 2 && stats.bytes > 0, '素材已校验写入缓存后端（IndexedDB 约定）');
    eq(v.cacheStats.entries, stats.entries, '缓存统计在 put 后刷新（条数一致）');
    eq(v.cacheStats.bytes, stats.bytes, '缓存统计在 put 后刷新（字节一致）');
    ok(v.player.status !== 'placeholder' && !String(env.find('#pet-stage-note').textContent).includes('还没存到手机'), '舞台说明不再是「没缓存」占位提示');
    env.page.close();
  }

  // ══════════════════════════════════════════════════════════════════════
  // B. online + snapshot 在但 responsive:false（手机本地/stale）+ form=flash：按 snapshot.form 预热 flash
  {
    const env = createEnv({ connection: 'online', statusMode: 'ok', form: 'flash', online: true, responsive: false });
    envs.push(env);
    const pet = await openPetTab(env);
    const ready = await waitUntil(() => env.assetsCalls.length >= 1 && pet.view().cached.includes('flash-preview') && pet.view().cached.includes('flash-idle'));
    ok(ready, 'online + 没回神（手机本地）：仍拉清单并预热 snapshot.form=flash 的 preview+idle');
    ok(env.downloads[0] === 'flash-preview', 'flash 预热顺序 preview 在前', JSON.stringify(env.downloads));
    ok(!env.downloads.some((id) => id.startsWith('pro-')), '当前形态 flash 明确时不重复下 pro');
    const shown = await waitUntil(() => ['video', 'image'].includes(pet.view().player.status) && ['flash-idle', 'flash-preview'].includes(pet.view().player.entryId));
    ok(shown, '手机本地（在线未回神）用下载好的旧帧包显示，不卡在占位', JSON.stringify(pet.view().player));
    const v = pet.view();
    ok(v.presence.kind === 'stale' && v.mode === 'local' && v.presence.label === '手机本地', '仍是手机本地口径（不冒充实时电脑权威）');
    ok(v.presence.mode === 'local' && v.presence.canCommand === false, '本地模式口径（禁在线命令）');
    eq(v.warm.form, 'flash', '预热形态取 snapshot.form=flash');
    eq(v.motion, null, '动作图仍不可用');
    has(env.find('#pet-asset-version').textContent, '新动作包还没接入，先显示现有形象', '人话提示仍在');
    has(env.find('#pet-stage-badge').textContent, '手机本地', '手机本地徽标保留');
    env.page.close();
  }

  // ══════════════════════════════════════════════════════════════════════
  // C. online + 电脑权威（pc）+ form=pro + motionError：motionError 不阻断 legacy
  {
    const env = createEnv({ connection: 'online', statusMode: 'ok', form: 'pro', online: true, responsive: true });
    envs.push(env);
    const pet = await openPetTab(env);
    const ready = await waitUntil(() => pet.view().cached.includes('pro-preview') && pet.view().cached.includes('pro-idle') && pet.view().player.entryId === 'pro-idle');
    ok(ready, 'pc 在线：旧帧包 preview+idle 预热并从缓存播 idle 循环', JSON.stringify(pet.view().player));
    const v = pet.view();
    eq(v.mode, 'pc', '电脑权威在线');
    ok(v.motion === null && Boolean(v.motionError) && v.legacy && v.legacy.version === legacyPublic.version, 'motionError 与 legacy 共存（不阻断 legacy）');
    ok(v.player.status === 'video' && v.player.entryId === 'pro-idle', '显示的是 pro-idle（不是占位）');
    has(env.find('#pet-stage-note').textContent === '' ? 'ok' : env.find('#pet-stage-note').textContent, 'ok', '无额外失败提示（占位 note 隐藏）');
    eq(env.find('#pet-stage-note').hidden, true, '成功显示后不残留失败提示');
    has(env.find('#pet-asset-version').textContent, '新动作包还没接入，先显示现有形象', '素材行依然是温和人话');
    eq(v.cacheStats.entries, (await env.cache.stats()).entries, '缓存统计与后端一致');
    env.page.close();
  }

  // ══════════════════════════════════════════════════════════════════════
  // D. preview 先显示 + idle 下载失败显示 code（不伪造）+ 刷新重试成功
  {
    const env = createEnv({ connection: 'online', statusMode: 'ok', form: 'pro', online: true, responsive: true, failDownloads: { 'pro-idle': 2 } });
    envs.push(env);
    const pet = await openPetTab(env);
    const partial = await waitUntil(() => pet.view().cached.includes('pro-preview') && pet.view().downloadIssue.includes('PET_ASSET_FETCH'));
    ok(partial, 'idle 下载失败：仍优先显示已缓存的 preview 人像；失败原因带 code', JSON.stringify({ issue: pet.view().downloadIssue, player: pet.view().player }));
    let v = pet.view();
    ok(v.player.status === 'image' && v.player.entryId === 'pro-preview', 'preview 静态先显示（idle 失败时继续有静态回退）', JSON.stringify(v.player));
    has(v.downloadIssue, 'PET_ASSET_FETCH', '可见失败原因含短 code');
    has(env.find('#pet-stage-note').textContent, 'PET_ASSET_FETCH', '舞台说明显示失败 code');
    ok(!v.cached.includes('pro-idle'), '未下载成功的 idle 不写缓存（不伪造）');
    eq(v.warm.failed.length, 1, '预热失败记录 1 条');
    eq(v.warm.failed[0].entryId, 'pro-idle', '失败记录指向 idle');
    const assetsBefore = env.assetsCalls.length;
    const downloadsBefore = env.downloads.length;
    env.find('#pet-refresh').click();
    await sleep(60);
    await waitUntil(() => env.downloads.length > downloadsBefore && pet.view().downloadIssue.includes('PET_ASSET_FETCH'), 1500);
    ok(env.assetsCalls.length > assetsBefore, '点刷新 → 强制重拉 pet.assets（即使版本号没变）');
    ok(env.downloads.length > downloadsBefore, '点刷新 → 重新尝试预热下载');
    has(pet.view().downloadIssue, 'PET_ASSET_FETCH', '第二次仍失败：原因仍可见，不假装成功');
    ok(pet.view().player.entryId === 'pro-preview', '重试仍失败时继续显示 preview');
    const assetsBefore2 = env.assetsCalls.length;
    env.find('#pet-refresh').click();
    await waitUntil(() => pet.view().cached.includes('pro-idle') && pet.view().player.entryId === 'pro-idle' && pet.view().downloadIssue === '', 2500);
    v = pet.view();
    ok(env.assetsCalls.length > assetsBefore2, '再次点刷新 → 又重拉一次 assets');
    ok(v.cached.includes('pro-idle'), '刷新重试成功：idle 已缓存');
    ok(v.player.status === 'video' && v.player.entryId === 'pro-idle', '刷新成功后自动切到 idle 循环视频', JSON.stringify(v.player));
    eq(v.downloadIssue, '', '成功后清掉失败原因');
    eq(env.find('#pet-stage-note').hidden, true, '成功后舞台不残留失败说明');
    const stats = await env.cache.stats();
    eq(v.cacheStats.entries, stats.entries, '刷新/重试后缓存统计刷新');
    ok(stats.entries === 2, '缓存里恰为 preview+idle 两条（校验通过才写）', String(stats.entries));
    ok(v.warm.failed.length === 0, '成功后 warm.failed 清空');
    env.page.close();
  }

  // ══════════════════════════════════════════════════════════════════════
  // E. 离线 + 空缓存：不拉清单、不下载、不假装；提示离线不排队
  {
    const env = createEnv({ connection: 'offline', statusMode: 'reject' });
    envs.push(env);
    const pet = await openPetTab(env);
    await sleep(120);
    let v = pet.view();
    eq(env.assetsCalls.length, 0, '离线：不请求 pet.assets');
    eq(env.downloads.length, 0, '离线：不下载任何素材');
    eq(env.statusCalls.length, 0, '离线：不请求 pet.status');
    eq(v.player.status, 'placeholder', '离线空缓存：占位（不假装能播）');
    eq(v.presence.kind, 'offline', '离线状态');
    eq(v.presence.label, '手机本地', '标手机本地');
    eq(v.cacheStats.entries, 0, '离线缓存统计为 0');
    eq(env.find('#pet-task-send').disabled, true, '离线时派电脑任务也禁用');
    env.find('#pet-refresh').click();
    await sleep(30);
    eq(env.assetsCalls.length, 0, '离线点刷新也不发素材清单请求');
    eq(env.downloads.length, 0, '离线点刷新也不下载');
    has(pet.view().note.text, '电脑没开', '离线刷新提示电脑没开');
    env.page.close();
  }

  // ══════════════════════════════════════════════════════════════════════
  // F. 素材清单请求失败：给出带 code 的可见原因；点刷新重试成功
  {
    const env = createEnv({ connection: 'online', statusMode: 'reject', assetsMode: 'reject' });
    envs.push(env);
    const pet = await openPetTab(env);
    const failedReady = await waitUntil(() => env.assetsCalls.length >= 1 && pet.view().manifestError === 'MOBILE_INTERNAL');
    ok(failedReady, 'pet.assets 失败：记录失败短码');
    let v = pet.view();
    eq(v.player.status, 'placeholder', '清单没取回：占位不白屏不假装');
    has(env.find('#pet-stage-note').textContent, 'MOBILE_INTERNAL', '舞台说明显示素材清单失败 code');
    eq(env.downloads.length, 0, '没有清单就不盲下素材');
    env.assetsMode = 'ok';
    env.find('#pet-refresh').click();
    const recovered = await waitUntil(() => pet.view().cached.includes('pro-preview') && pet.view().cached.includes('pro-idle') && ['video', 'image'].includes(pet.view().player.status), 2500);
    ok(recovered, '点刷新重试：清单恢复 → 预热并显示人');
    ok(env.assetsCalls.length >= 2, '刷新强制重拉清单');
    eq(pet.view().manifestError, '', '恢复后失败短码清除');
    env.page.close();
  }

  // 静态：没新建任务/网络通道；关键人话在源码里
  const src = (await import('node:fs')).readFileSync(path.join(MOBILE, 'pages', 'character-pet.js'), 'utf8');
  for (const needle of ['preloadLegacy', 'legacyPosterAssetId', '新动作包还没接入，先显示现有形象', 'downloadIssue', 'refreshAssets: true', 'legacyFormEntries']) {
    ok(src.includes(needle), `character-pet.js 包含修复点：${needle}`);
  }
  ok(!/action:\s*['"]pet\.new|setInterval\(/.test(src), '没有新协议动作/没有新增全局轮询');
} catch (error) {
  failures += 1;
  console.error('✗ 测试异常：', error && error.stack ? error.stack : error);
} finally {
  for (const env of envs) { try { env.page?.close?.(); } catch {} }
}

if (failures > 0) { console.error(`\ntest-pet-mobile-legacy-cache：${failures} 项失败，${passed} 项通过`); process.exit(1); }
console.log(`✓ test-pet-mobile-legacy-cache（${passed} 断言）`);
