/**
 * @file android overlay.js
 * @role P72-S8-fix4 悬浮桌宠本地页控制器（APK assets；经 shouldInterceptRequest 以网关同源返回，离线可用）。
 *       - 素材来源：安卓原生共享缓存（filesDir/pet-overlay/assets；主页面经 GenzaiPetBridge.petCache* 写入）；
 *         本页只经 GenzaiOverlayHost.listAssets()/readAsset(id)/deleteAsset(id) 读取，不碰 IndexedDB、不联网；
 *       - 校验：size + 纯 JS SHA-256（verifyOverlayAsset；不依赖 crypto.subtle / @noble / import map，http 非安全上下文可用）；
 *       - 舞台：base 层常驻待机/当前动作；react 层透明叠加一次性 pat 视频/图（淡入→停留→淡出回 base，base 从不清空→点击不闪白）；
 *         点击还有本地即时反馈（轻弹缩放 + 爱心/台词气泡），没有 pat 素材也有明确反应；video/image/whale 每层互斥、占位仅真无素材时出现；
 *       - 点击：单指轻点=摸摸（本地）；长按~0.5s=原生快捷菜单（原生根容器负责，页面上无常驻按钮）；拖动由原生处理；
 *       - 生命周期：原生调用 __genzaiOverlay.tap()/suspend()/resume()/assetUpdated()；隐藏/收起释放播放器与计时器。
 */
import { createPetAssetLoader } from './pet-asset-loader.js';
import { createPetPlayer } from './pet-player.js';
import {
  normalizeOverlayPrefs, parseOverlayManifest, planOverlayMode, motionStateFor, tapOverlay,
  overlayLegacyRequest, overlayLegacyPat, overlayNoteFor, sha256HexBytes, createTempoSeed,
} from './overlay-core.js';

const TICK_MS = 500;
const PAT_HOLD_MS = 1600;
const PAT_FADE_MS = 240;
const FX_SHOW_MS = 1150;
const POKE_MS = 380;
const ASSET_REFRESH_DEBOUNCE_MS = 180;
const REACTION_TEXT = Object.freeze(['摸摸～', '嘿嘿～', '好舒服', '蹭蹭你', '今天也开心']);

const stageHost = document.getElementById('stage-host');
const host = (() => { try { return globalThis.GenzaiOverlayHost || null; } catch { return null; } })();

// 两层舞台 + 反馈气泡（P72-S8-fix4）：base 永远保留当前画面；react 只做上层叠加淡入淡出；fx 是台词/爱心提示。
const baseLayer = document.createElement('div');
baseLayer.className = 'overlay-layer overlay-base overlay-host';
const reactLayer = document.createElement('div');
reactLayer.className = 'overlay-layer overlay-react overlay-host';
reactLayer.setAttribute('aria-hidden', 'true');
// fix5：任意时刻只允许一个人物层可见。初始只有 base 可见；react 整层 hidden 预载，就绪后同一帧与 base 互换。
reactLayer.hidden = true;
reactLayer.setAttribute('hidden', '');
const fxNode = document.createElement('div');
fxNode.className = 'overlay-fx';
fxNode.setAttribute('aria-hidden', 'true');
stageHost.append(baseLayer, reactLayer, fxNode);

/** 同一帧切换：只显示 react（隐藏 base 整层，但 base player/节点保留作上一帧缓冲，不销毁）。同步执行、中间无 await。 */
function showOnlyReact() {
  try { baseLayer.classList.add('is-swapped'); baseLayer.hidden = true; baseLayer.setAttribute('hidden', ''); baseLayer.setAttribute('aria-hidden', 'true'); } catch { /* ignore */ }
  try { reactLayer.hidden = false; reactLayer.removeAttribute('hidden'); reactLayer.classList.add('is-on'); reactLayer.setAttribute('aria-hidden', 'false'); } catch { /* ignore */ }
}

/** 同一帧切换：只显示 base（react 整层 hidden）。同步执行、中间无 await，绝不同时可见/同时不可见。 */
function showOnlyBase() {
  try { reactLayer.classList.remove('is-on', 'is-poked'); reactLayer.hidden = true; reactLayer.setAttribute('hidden', ''); reactLayer.setAttribute('aria-hidden', 'true'); } catch { /* ignore */ }
  try { baseLayer.hidden = false; baseLayer.removeAttribute('hidden'); baseLayer.classList.remove('is-swapped'); baseLayer.removeAttribute('aria-hidden'); } catch { /* ignore */ }
}

let prefs = normalizeOverlayPrefs(null);
// P72-S7-tempo：每会话内存随机一次 seed；每边/姿势 visit 进程序号（不落盘、不随重读缓存/重建引擎清零）。
const overlayTempoSeed = createTempoSeed();
const overlayTempoVisits = { edge: {}, pose: {} };
let parsed = parseOverlayManifest('');
let cache = null;
let loader = null;
let basePlayer = null;
let reactPlayer = null;
let plan = null;
let cachedIds = new Set();
let nativeMeta = { assets: {}, entries: 0, bytes: 0 };
let active = true;
let tickTimer = 0;
let patTimer = 0;
let patFadeTimer = 0;
let fxTimer = 0;
let pokedTimer = 0;
let assetRefreshTimer = 0;
let bootSeq = 0;
let reactionSeq = 0;
let reactionCount = 0;
let presenting = false;
let dirty = true;
let lastSig = '';
let lastReportKey = '';
let pendingStats = { entries: 0, bytes: 0 };
let reportTimer = 0;

function systemReduced() {
  try { return Boolean(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; }
}
function reducedNow() { return prefs.reduceMotion === true || systemReduced(); }

function readPrefs() {
  try {
    const raw = host && typeof host.getPreferences === 'function' ? JSON.parse(String(host.getPreferences() || '{}')) : null;
    return normalizeOverlayPrefs(raw);
  } catch { return normalizeOverlayPrefs(null); }
}
function readManifest() {
  try { return parseOverlayManifest(host && typeof host.getManifest === 'function' ? String(host.getManifest() || '') : ''); } catch { return parseOverlayManifest(''); }
}

/** 原生共享缓存清单：`{ok:true, assets:{id:{size,mime,sha256,at?}}}`（只有元数据，无字节/路径/密钥）。 */
function readNativeMeta() {
  const empty = { assets: {}, entries: 0, bytes: 0 };
  try {
    if (!host || typeof host.listAssets !== 'function') return empty;
    const obj = JSON.parse(String(host.listAssets() || '{}'));
    const assets = obj && obj.ok === true && obj.assets && typeof obj.assets === 'object' ? obj.assets : {};
    let entries = 0;
    let bytes = 0;
    for (const id of Object.keys(assets)) {
      const meta = assets[id];
      if (!meta || typeof meta !== 'object') continue;
      entries += 1;
      bytes += Math.max(0, Math.round(Number(meta.size) || 0));
    }
    return { assets, entries, bytes };
  } catch { return empty; }
}

function base64ToBytes(text) {
  if (typeof text !== 'string' || !text) return null;
  try {
    const binary = atob(text);
    if (!binary || !binary.length) return null;
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i) & 0xff;
    return out;
  } catch { return null; }
}

/**
 * 给 S7 `createPetAssetLoader` 用的只读原生缓存适配器（接口与 pet-cache 的 get/remove/put 同形）：
 *   get(key) → 解析出条目 id → 原生 readAsset(id) 返回 base64 → Uint8Array；读不到返回 null（不假装有）。
 *   loader 会对返回字节再做 size+sha256 校验；校验失败时 loader 调 remove(key) → 原生 deleteAsset(id) 清坏缓存。
 *   put/clear 不在这里做（主页面才是写入方）；stats 来自原生 listAssets 元数据。
 */
function createNativeAssetCache(getMeta) {
  return {
    kind: 'native',
    async get(key) {
      const wanted = String(key || '');
      if (!wanted) return null;
      const id = wanted.slice(wanted.lastIndexOf('/') + 1);
      if (!id) return null;
      let b64 = '';
      try { b64 = host && typeof host.readAsset === 'function' ? String(host.readAsset(id) || '') : ''; } catch { b64 = ''; }
      const bytes = base64ToBytes(b64);
      if (!bytes || !bytes.length) return null;
      const meta = (getMeta().assets || {})[id] || {};
      return {
        key: wanted, packId: '', version: '', entryId: id,
        mime: String(meta.mime || ''), bytes, size: bytes.length, at: 0,
      };
    },
    async remove(key) {
      try {
        const id = String(key || '').slice(String(key || '').lastIndexOf('/') + 1);
        if (id && host && typeof host.deleteAsset === 'function') host.deleteAsset(id);
      } catch { /* ignore */ }
      return true;
    },
    async put() { return false; },
    async clear() { return false; },
    async stats() {
      const meta = getMeta();
      return { entries: Number(meta.entries) || 0, bytes: Number(meta.bytes) || 0 };
    },
  };
}

/**
 * P72-S8-fix3：悬浮页自己的素材校验（size + 纯 JS SHA-256）。不调用 crypto.subtle，不依赖 import map/@noble：
 * http://局域网 的 WebView 不是安全上下文，crypto.subtle 可能为 undefined；S7 pet-sync 的 noble 动态 import
 * 在悬浮本地页解析不到，会抛错导致 loader 把所有原生字节当坏缓存删掉、只剩占位泡。这里完全自包含、离线可用。
 */
function verifyOverlayAsset(entry, bytes) {
  try {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (!entry || Number(entry.bytes) !== view.length) return false;
    const wanted = String(entry.sha256 || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(wanted)) return false;
    return sha256HexBytes(view) === wanted;
  } catch { return false; }
}

/** 从公开清单 + 原生元数据得出「已缓存且 sha/size 与清单一致」的条目 id 集合（用于规划；实际字节播放时 loader 再校验）。 */
function cachedIdsFromNative(manifest, assets) {
  const out = new Set();
  const all = [];
  for (const entry of Array.isArray(manifest?.motion?.entries) ? manifest.motion.entries : []) if (entry && entry.id) all.push(entry);
  for (const entry of Array.isArray(manifest?.legacy?.entries) ? manifest.legacy.entries : []) if (entry && entry.id) all.push(entry);
  for (const entry of all) {
    const meta = assets ? assets[entry.id] : null;
    if (!meta || typeof meta !== 'object') continue;
    const size = Number(entry.bytes);
    const metaSize = Number(meta.size);
    if (!Number.isFinite(size) || size <= 0 || metaSize !== size) continue;
    const sha = String(entry.sha256 || '').toLowerCase();
    if (sha && String(meta.sha256 || '').toLowerCase() !== sha) continue;
    out.add(String(entry.id));
  }
  return out;
}

function placeholderNote(reason) {
  if (reason === 'PET_OVERLAY_NO_MANIFEST' || reason === 'PET_OVERLAY_BAD_MANIFEST' || reason === 'PET_OVERLAY_NO_VALID_MANIFEST') return '手机里还没缓存 ta 的素材，回 App 的「桌宠」页联网保存一次。';
  return overlayNoteFor(null);
}

function applyChrome(payload) {
  try {
    // 不再渲染底部「手机本地」胶囊（真机压脚）；模式只写 DOM data 属性/回报给宿主，不挡人物。
    stageHost.setAttribute('data-mode', String((payload && payload.mode) || 'placeholder'));
    document.body.classList.toggle('is-reduced', reducedNow());
  } catch { /* 视觉细节失败不影响播放 */ }
}

function reportStatus() {
  if (!plan || !basePlayer) return;
  const view = basePlayer.view ? basePlayer.view() : {};
  const noteSource = plan.kind === 'placeholder' ? placeholderNote(plan.reason) : String(view.note || '');
  const payload = {
    mode: plan.kind,
    source: String(view.source || ''),
    entryId: String(view.entryId || ''),
    status: String(view.status || 'placeholder'),
    entries: Math.max(0, Math.round(Number(pendingStats.entries) || 0)),
    bytes: Math.max(0, Math.round(Number(pendingStats.bytes) || 0)),
    note: noteSource.slice(0, 120),
  };
  const key = JSON.stringify(payload);
  if (key === lastReportKey) return;
  lastReportKey = key;
  try { if (host && typeof host.report === 'function') host.report(JSON.stringify(payload)); } catch { /* 回报失败不影响本地播放 */ }
  applyChrome(payload);
}

function reportSoon() {
  if (reportTimer) return;
  reportTimer = setTimeout(() => { reportTimer = 0; reportStatus(); }, 30);
}

function clearTicker() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
}
function startTicker() {
  clearTicker();
  tickTimer = setInterval(() => { void tick(); }, TICK_MS);
}

function beginStageLoading() {
  try { stageHost.classList.add('is-loading'); } catch { /* ignore */ }
}
function endStageLoading() {
  try { stageHost.classList.remove('is-loading'); } catch { /* ignore */ }
  syncStageVisibility();
}

// ── 舞台节点管理：占位三保险 + DOM 移除；每层 video/image/whale 互斥 ────────────────────
function childNodesOf(node) {
  const out = [];
  try {
    const kids = node && node.children ? node.children : [];
    for (let i = 0; i < kids.length; i += 1) out.push(kids[i]);
  } catch { /* ignore */ }
  return out;
}

function isDirectChild(layer, node) {
  for (const kid of childNodesOf(layer)) if (kid === node) return true;
  return false;
}

/** 三保险隐藏：hidden 属性 + 字符串属性 + 内联 display:none !important / visibility:hidden。 */
function hideStageNode(node) {
  if (!node) return;
  try { node.hidden = true; } catch { /* ignore */ }
  try { node.setAttribute('hidden', ''); } catch { /* ignore */ }
  try { if (node.style && typeof node.style.setProperty === 'function') node.style.setProperty('display', 'none', 'important'); } catch { /* ignore */ }
  try { if (node.style) node.style.visibility = 'hidden'; } catch { /* ignore */ }
  try { node.setAttribute('aria-hidden', 'true'); } catch { /* ignore */ }
}

/** 恢复显示：清掉 hidden 与内联 display/visibility（下次 placeholder 或媒体重新轮到时用）。 */
function showStageNode(node) {
  if (!node) return;
  try { node.hidden = false; } catch { /* ignore */ }
  try { node.removeAttribute('hidden'); } catch { /* ignore */ }
  try { if (node.style && typeof node.style.removeProperty === 'function') node.style.removeProperty('display'); } catch { /* ignore */ }
  try { if (node.style) node.style.visibility = 'visible'; } catch { /* ignore */ }
  try { node.removeAttribute('aria-hidden'); } catch { /* ignore */ }
}

function collectPlaceholderNodes(layer, player) {
  const out = [];
  try {
    const own = player && player.elements ? player.elements.placeholder : null;
    if (own) out.push(own);
  } catch { /* ignore */ }
  for (const kid of childNodesOf(layer)) {
    if (kid && String(kid.className || '').indexOf('pet-player-placeholder') >= 0 && out.indexOf(kid) < 0) out.push(kid);
  }
  return out;
}

/**
 * 同步一个 player 层：按 view() 的 kind/mode 强制互斥。
 *   - 有媒体（video/image/whale）：把该层占位节点三保险隐藏并**从 DOM 移除**；只显示当前 kind 对应层，其余显式隐藏；
 *   - allowPlaceholder 且真 placeholder（kind=none, mode=placeholder）：才把小占位泡挂回并显示；react 层永远不允许占位。
 */
function syncPlayerLayer(player, layer, allowPlaceholder) {
  if (!player || !layer) return { kind: 'none', hasMedia: false };
  let view = {};
  try { view = (typeof player.view === 'function' ? player.view() : null) || {}; } catch { view = {}; }
  const kind = String(view.kind || 'none'); // video | image | whale | none
  const mode = String(view.mode || '');
  const hasMedia = kind === 'video' || kind === 'image' || kind === 'whale';
  const wantPlaceholder = allowPlaceholder && !hasMedia && kind === 'none' && mode === 'placeholder';
  for (const node of collectPlaceholderNodes(layer, player)) {
    if (wantPlaceholder) {
      showStageNode(node);
      if (!isDirectChild(layer, node)) { try { layer.append(node); } catch { /* ignore */ } }
    } else {
      hideStageNode(node);
      try {
        if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
        else if (isDirectChild(layer, node)) layer.removeChild(node);
      } catch { /* ignore */ }
    }
  }
  try { layer.classList.toggle('has-media', hasMedia); } catch { /* ignore */ }
  try { layer.setAttribute('data-view', kind); } catch { /* ignore */ }
  const els = (player && player.elements) || {};
  const layers = [[els.video, kind === 'video'], [els.image, kind === 'image'], [els.whale, kind === 'whale']];
  for (const [node, visible] of layers) {
    if (!node) continue;
    if (visible) showStageNode(node); else hideStageNode(node);
  }
  return { kind, hasMedia };
}

function syncStageVisibility() {
  let baseHasMedia = false;
  let baseKind = 'none';
  if (basePlayer) {
    const r = syncPlayerLayer(basePlayer, baseLayer, true);
    baseHasMedia = r.hasMedia;
    baseKind = r.kind;
  }
  if (reactPlayer) syncPlayerLayer(reactPlayer, reactLayer, false);
  try { stageHost.classList.toggle('has-media', baseHasMedia); } catch { /* ignore */ }
  try { stageHost.setAttribute('data-view', baseKind); } catch { /* ignore */ }
}

// ── 本地反馈 + 上层一次性 pat 反应（不触碰 base 层，点击永不空白/闪烁）───────────────────
function triggerReactionFx() {
  reactionCount += 1;
  const text = REACTION_TEXT[(reactionCount - 1) % REACTION_TEXT.length];
  if (fxNode) {
    try {
      fxNode.textContent = `${text} ♥`;
      fxNode.classList.remove('is-on');
      void fxNode.offsetWidth;
      fxNode.classList.add('is-on');
      clearTimeout(fxTimer);
      fxTimer = setTimeout(() => { try { fxNode.classList.remove('is-on'); } catch { /* ignore */ } }, FX_SHOW_MS);
    } catch { /* ignore */ }
  }
  if (!reducedNow() && baseLayer) {
    try {
      // 轻弹只作用在当前唯一可见的那一层上（通常 base；react 正在显示时就作用在 react）。
      const target = baseLayer.hidden ? reactLayer : baseLayer;
      baseLayer.classList.remove('is-poked');
      reactLayer.classList.remove('is-poked');
      void target.offsetWidth;
      target.classList.add('is-poked');
      clearTimeout(pokedTimer);
      pokedTimer = setTimeout(() => { try { baseLayer.classList.remove('is-poked'); reactLayer.classList.remove('is-poked'); } catch { /* ignore */ } }, POKE_MS);
    } catch { /* ignore */ }
  }
}

function ensureReactPlayer() {
  if (reactPlayer) return reactPlayer;
  if (!cache || !loader) return null;
  try {
    reactPlayer = createPetPlayer({
      host: reactLayer, cache, loader, now: () => Date.now(),
      onChange: () => { syncStageVisibility(); },
    });
    reactPlayer.setManifests({ legacy: parsed.legacy, motion: parsed.motion });
    reactPlayer.setName('ta');
    return reactPlayer;
  } catch { reactPlayer = null; return null; }
}

function finishReaction(seq) {
  if (seq !== reactionSeq) return;
  clearTimeout(patTimer);
  patTimer = 0;
  // 同一帧切回 base（react 整层 hidden + base 显示），随后延迟只为释放 react player 资源（不参与可见性）。
  showOnlyBase();
  clearTimeout(patFadeTimer);
  patFadeTimer = setTimeout(() => {
    if (seq !== reactionSeq) return;
    try { if (reactPlayer && typeof reactPlayer.release === 'function') reactPlayer.release(); } catch { /* ignore */ }
    syncStageVisibility(); // react 层占位也会被移除；base 层完全没动
  }, PAT_FADE_MS);
}

function stopReaction() {
  reactionSeq += 1;
  clearTimeout(patTimer); patTimer = 0;
  clearTimeout(patFadeTimer); patFadeTimer = 0;
  try { if (reactPlayer && typeof reactPlayer.release === 'function') reactPlayer.release(); } catch { /* ignore */ }
  try { showOnlyBase(); } catch { /* ignore */ }
  try { reactLayer.classList.remove('is-on', 'is-loading', 'is-poked'); } catch { /* ignore */ }
}

/**
 * 上层叠加播放一次 pat（视频/图）。加载完成且首帧就绪后才淡入；否则不显示（base 层始终在，不会空白）。
 * 结束/超时后淡出并释放 react player；绝不调用 basePlayer.show / basePlayer.release。
 */
function startPatClip(pat) {
  if (!pat || !pat.assetId) return;
  const rp = ensureReactPlayer();
  if (!rp) return;
  const seq = ++reactionSeq;
  clearTimeout(patTimer); patTimer = 0;
  clearTimeout(patFadeTimer); patFadeTimer = 0;
  // 预载阶段：保持 base 为唯一可见层，react 整层隐藏；等首帧就绪再同一帧互换。
  try { showOnlyBase(); reactLayer.classList.remove('is-on', 'is-poked'); reactLayer.classList.add('is-loading'); } catch { /* ignore */ }
  rp.setManifests({ legacy: parsed.legacy, motion: parsed.motion });
  void (async () => {
    let res = null;
    try {
      res = await rp.show(
        { kind: 'legacy', form: pat.form, assetId: pat.assetId, loop: false, missingText: '' },
        { allowNetwork: false, reducedMotion: reducedNow(), name: 'ta' },
      );
    } catch { res = null; }
    if (seq !== reactionSeq || !active) return;
    try { reactLayer.classList.remove('is-loading'); } catch { /* ignore */ }
    syncStageVisibility();
    if (!res || res.ok !== true) return;
    const status = String(res.status || '');
    if (status !== 'video' && status !== 'image') return;
    let revealed = false;
    const reveal = () => {
      if (revealed || seq !== reactionSeq || !active) return;
      revealed = true;
      // 同一帧：隐藏 base 整层并显示已就绪的 react 整层（任何时候只显示一个人物，中间不出现空白帧）。
      try { showOnlyReact(); } catch { /* ignore */ }
      clearTimeout(patTimer);
      patTimer = setTimeout(() => finishReaction(seq), PAT_HOLD_MS);
    };
    const fail = () => {
      if (seq !== reactionSeq) return;
      try { showOnlyBase(); } catch { /* ignore */ }
    };
    const els = rp.elements || {};
    if (status === 'image') {
      const img = els.image;
      if (img && img.complete === false) {
        try { img.addEventListener('load', reveal, { once: true }); img.addEventListener('error', fail, { once: true }); } catch { /* ignore */ }
        setTimeout(reveal, 200);
      } else setTimeout(reveal, 0);
    } else {
      const video = els.video;
      if (video && typeof video.addEventListener === 'function') {
        try {
          video.addEventListener('playing', reveal, { once: true });
          video.addEventListener('loadeddata', reveal, { once: true });
          video.addEventListener('error', fail, { once: true });
          video.addEventListener('ended', () => { if (seq === reactionSeq) finishReaction(seq); }, { once: true });
        } catch { /* ignore */ }
      }
      // 不盲目淡入未就绪的视频层（否则黑帧会盖住 base）：0.9s 后仍无可用帧就放弃本次叠加，只保留即时反馈。
      setTimeout(() => {
        if (seq !== reactionSeq || revealed) return;
        const v = els.video;
        if (v && Number(v.readyState) >= 2) reveal(); else fail();
      }, 900);
    }
  })();
}

// ── 播放器释放/引导 ────────────────────────────────────────────────────────────────────
function releasePlayers() {
  stopReaction();
  for (const player of [basePlayer, reactPlayer]) {
    try { if (player && typeof player.release === 'function') player.release(); } catch { /* ignore */ }
  }
  basePlayer = null;
  reactPlayer = null;
  for (const layer of [baseLayer, reactLayer]) {
    try { while (layer.firstChild) layer.removeChild(layer.firstChild); } catch { /* ignore */ }
    try { layer.textContent = ''; } catch { /* ignore */ }
    try { layer.classList.remove('has-media', 'is-loading'); } catch { /* ignore */ }
  }
  try { reactLayer.classList.remove('is-on', 'is-poked'); } catch { /* ignore */ }
  try { baseLayer.classList.remove('is-poked'); } catch { /* ignore */ }
  try { showOnlyBase(); } catch { /* ignore */ }
  try { fxNode.classList.remove('is-on'); fxNode.textContent = ''; } catch { /* ignore */ }
  try { stageHost.classList.remove('has-media', 'is-loading', 'is-tap'); stageHost.setAttribute('data-view', 'none'); stageHost.setAttribute('data-mode', 'placeholder'); } catch { /* ignore */ }
}

function nudge() {
  // 无 pat 素材/未知状态时的保底反馈：仍然有台词气泡 + 轻弹（triggerReactionFx 已做）；这里只用于旧调用兼容。
  triggerReactionFx();
}

async function boot() {
  const seq = ++bootSeq;
  releasePlayers();
  lastSig = '';
  lastReportKey = '';
  presenting = false;
  dirty = true;
  plan = null;
  prefs = readPrefs();
  parsed = readManifest();
  try { document.body.classList.toggle('is-reduced', reducedNow()); } catch { /* ignore */ }
  nativeMeta = readNativeMeta();
  cache = createNativeAssetCache(() => nativeMeta);
  // fix3：传入纯 JS verify，避免 http 非安全上下文里 crypto.subtle / noble import map 不可用导致校验恒失败。
  loader = createPetAssetLoader({ cache, fetchEntry: null, now: () => Date.now(), verify: verifyOverlayAsset });
  try {
    basePlayer = createPetPlayer({
      host: baseLayer, cache, loader, now: () => Date.now(),
      onTempoEvent: (evt) => {
        if (!evt || !plan || plan.kind !== 'motion' || !plan.built || !plan.built.tempo) return;
        let confirmed = null;
        if (evt.type === 'edge-ended') confirmed = plan.built.tempo.confirmEdgeEnded(evt.edgeId, { visit: evt.visit });
        else if (evt.type === 'cycles-done') confirmed = plan.built.tempo.confirmCyclesDone(evt.poseId, evt.loopId, { visit: evt.visit });
        if (confirmed && confirmed.ok === true) { dirty = true; void tick(); }
      },
      onChange: () => { syncStageVisibility(); reportSoon(); },
    });
    basePlayer.setManifests({ legacy: parsed.legacy, motion: parsed.motion });
    basePlayer.setName('ta');
  } catch { basePlayer = null; }
  cachedIds = cachedIdsFromNative(parsed, nativeMeta.assets);
  if (seq !== bootSeq || !active || !basePlayer) return;
  plan = planOverlayMode({
    manifest: parsed, prefs,
    hasEntry: (entry) => cachedIds.has(String(entry && entry.id)),
    now: () => Date.now(), seed: 20261217,
    tempoSeed: overlayTempoSeed, tempoVisits: overlayTempoVisits,
    getMood: () => null, getReducedMotion: () => reducedNow(),
  });
  pendingStats = { entries: nativeMeta.entries, bytes: nativeMeta.bytes };
  if (seq !== bootSeq || !active) return;
  startTicker();
  await tick();
  reportStatus();
}

async function tick() {
  if (!active || !plan || !basePlayer || presenting) return;
  presenting = true;
  try {
    const reduced = reducedNow();
    if (plan.kind === 'motion') {
      try { plan.built.engine.tick(Date.now()); } catch { /* 引擎单次 tick 失败不杀页面 */ }
      const state = motionStateFor(plan, parsed.motion ? parsed.motion.graphRev : '');
      if (!state) return;
      const tempo = plan.built.tempo && typeof plan.built.tempo.tempoFor === 'function' ? plan.built.tempo.tempoFor(state) : null;
      const sig = `motion|${state.mode}|${state.poseId}|${state.loopId}|${state.edgeId}|${state.paused ? 1 : 0}|${reduced ? 1 : 0}|${plan.built.form}|${parsed.motion ? parsed.motion.version : ''}`
        + `|t${tempo ? `${tempo.kind}:${tempo.visit || 0}:${tempo.playbackRate || 1}:${tempo.loops || 0}:${tempo.holdMs || 0}:${tempo.wallMs || 0}` : ''}`;
      if (!dirty && sig === lastSig) return;
      dirty = false;
      lastSig = sig;
      let res = null;
      beginStageLoading();
      try {
        res = await basePlayer.show(
          { kind: 'motion', state, ...(tempo ? { tempo } : {}), legacyForm: plan.built.form, missingText: '手机里还没有缓存这段动作图素材。' },
          { allowNetwork: false, reducedMotion: reduced, name: 'ta' },
        );
      } finally { endStageLoading(); }
      if (res && res.stale) { dirty = true; return; }
      reportSoon();
    } else if (plan.kind === 'legacy') {
      const req = plan.request;
      const sig = `legacy|${req.form}|${req.assetId}|${reduced ? 1 : 0}|${parsed.legacy ? parsed.legacy.version : ''}`;
      if (!dirty && sig === lastSig) return;
      dirty = false;
      lastSig = sig;
      beginStageLoading();
      try {
        await basePlayer.show(
          { kind: 'legacy', form: req.form, assetId: req.assetId, loop: true, missingText: '手机里还没缓存 ta 的素材。' },
          { allowNetwork: false, reducedMotion: reduced, name: 'ta' },
        );
      } finally { endStageLoading(); }
      reportSoon();
    } else {
      const sig = `placeholder|${plan.reason}|${reduced ? 1 : 0}`;
      if (!dirty && sig === lastSig) return;
      dirty = false;
      lastSig = sig;
      beginStageLoading();
      try {
        await basePlayer.show({ kind: 'placeholder', text: 'ta' }, { name: 'ta' });
      } finally { endStageLoading(); }
      reportSoon();
    }
  } catch { /* 播放失败留给 player 的静态回退/占位，不让页面崩 */ } finally {
    presenting = false;
  }
}

/**
 * 原生轻点回调：无缝本地摸摸。
 *   - 立即反馈：台词/爱心气泡 + base 层轻弹（不重建/不清空 base，不存在空白帧）；
 *   - 有独立 pat 素材（同形态 actions.pat 且已缓存到原生）→ react 层叠加一次性播放后淡出回 base（base 一直没停）；
 *   - 没有 pat / 减少动态 / 动作图模式 → 只保留即时反馈（不静默、不拿 idle 冒充 pat）。
 */
function tap() {
  if (!active || !plan || !basePlayer) return;
  triggerReactionFx();
  if (plan.kind === 'legacy' && parsed.legacy && !reducedNow()) {
    const prefForm = plan.request && plan.request.form ? String(plan.request.form) : '';
    const pat = overlayLegacyPat(parsed.legacy, prefForm);
    if (pat) startPatClip(pat);
  }
  reportSoon();
}

/** 原生在主页面补推了新的原生缓存字节后调用：去抖后重读原生清单并重新规划（占位→有素材自动开始播）。 */
function assetUpdated() {
  if (!active) return;
  if (assetRefreshTimer) clearTimeout(assetRefreshTimer);
  assetRefreshTimer = setTimeout(() => {
    assetRefreshTimer = 0;
    if (!active) return;
    dirty = true;
    void boot();
  }, ASSET_REFRESH_DEBOUNCE_MS);
}

/** 锁屏/熄屏/收起前：停 tick、释放两层播放器、清所有计时器（video/blob/对象 URL/眨眼计时器）。 */
function suspend() {
  active = false;
  clearTicker();
  clearTimeout(patTimer); patTimer = 0;
  clearTimeout(patFadeTimer); patFadeTimer = 0;
  clearTimeout(fxTimer); fxTimer = 0;
  clearTimeout(pokedTimer); pokedTimer = 0;
  if (reportTimer) { clearTimeout(reportTimer); reportTimer = 0; }
  if (assetRefreshTimer) { clearTimeout(assetRefreshTimer); assetRefreshTimer = 0; }
  reactionSeq += 1;
  try { if (basePlayer && typeof basePlayer.release === 'function') basePlayer.release(); } catch { /* ignore */ }
  try { if (reactPlayer && typeof reactPlayer.release === 'function') reactPlayer.release(); } catch { /* ignore */ }
  try { reactLayer.classList.remove('is-on', 'is-loading'); fxNode.classList.remove('is-on'); baseLayer.classList.remove('is-poked'); } catch { /* ignore */ }
  lastSig = '';
  dirty = true;
}

/** 解锁/亮屏后：重新读原生清单/缓存/偏好并开始本地 tick（页面由原生保留时走这里；收起后由原生重建 WebView）。 */
function resume() {
  if (active) return;
  active = true;
  dirty = true;
  void boot();
}

window.__genzaiOverlay = Object.freeze({
  version: 3,
  tap,
  suspend,
  resume,
  assetUpdated,
  reload: () => { try { window.location.reload(); } catch { /* ignore */ } },
});

try {
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) suspend();
    else if (!active) resume();
  });
  window.addEventListener('pagehide', () => suspend());
} catch { /* ignore */ }

void boot();
