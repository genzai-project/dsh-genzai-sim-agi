/**
 * @file mobile/pages/character-pet.js
 * @role P72-S7 R24 角色页「桌宠」子页签（替换 P71-S11 私聊页顶部旧「房间里的她」舞台）：
 *       - 状态：电脑在线（镜像电脑的姿势/循环/边/路线）/ 手机本地（电脑不在/没回神/连接中，用已缓存素材本地动）/ 离线的诚实文案；
 *       - 舞台：动作图循环/过渡/路线 + 旧帧包 pro/flash/水彩鲸 + 缺素材/坏包/减少动态静态回退（`pet-player.js`）；
 *       - 互动：点她=摸摸；电脑在线发 `pet.action {motion:'pat'}`；手机本地只在本页内存里做本地反应（不联网/不排队/不写任何状态）；
 *       - 命令：电脑在线列姿势/小剧场（`pose:<id>` / `route:<id>`，缺手机素材置灰说明）；旧宿主退到旧动作白名单；本地只列已缓存子图；
 *       - 设置/状态：系统悬浮开关（`window.GenzaiPetBridge` 占位，S8 接通）、大小、减少动态、手机本地自动活动、素材版本与缓存清理、首次说明。
 *       - 「派电脑任务」独立卡片：复用 `client.task`（`pet.task` 协议：独立文本 ≤600 字、同 clientId 幂等、原回执/
 *         无租约失败文案）；在线且回神时可提交，离线/没回神禁用并说明不排队、不假装成功。
 * @exports createCharacterPetTab, PET_TAB_SIZES
 * @deps ../ui.js, ../pet-sync.js, ../pet-motion.js, ../pet-player.js, ../pet-asset-loader.js, ../pet-room.js, ../pet-native-bridge.js
 * @note 所有用户/网络文本走 textContent；无 HTML 字符串注入、无同步本地存储、无内联 style（只用 setCssVar）；不写 inner-state/记忆；
 *       隐藏/离开页签立即停轮询、停本地引擎 tick、暂停视频、释放 blob URL 与定时器；不做离线命令排队。
 */
import { $, el, setCssVar, formatBytes, formatClock } from '../ui.js';
import { resolvePetAssets, petClientId, PET_ASSET_MAX_BYTES } from '../pet-sync.js';
import { createPetAssetLoader } from '../pet-asset-loader.js';
import { createPetPlayer } from '../pet-player.js';
import {
  createTempoSeed, createTempoClock, chooseTempoMood, createPetTempoController, createTempoEngineBridge,
} from '../pet-tempo.js';
import { createPetMoodCache, tempoMoodFromSnapshot } from '../pet-cache.js';
import {
  validatePublicMotionManifest, motionEntryMaps, buildLocalMotionEngine, localTapReaction, petSyncMode, petPresence,
  describeMotionState, pcMotionChoices, legacyActionChoices,
} from '../pet-motion.js';
import { roomPetErrorText, roomPetDoing, roomPetFormLabel, roomPetMood, roomPetFormNote, roomPetFormOf, roomPetTaskLine } from '../pet-room.js';
import { getNativeBridge, invokeNativeBridge, normalizeNativeStatus, nativeStatusText } from '../pet-native-bridge.js';
import { nativeCacheBridge, listNativeAssets, pushPetAssetToNative, computeNativePushPlan, clearNativeAssets } from '../pet-native-cache-sync.js';

export const PET_TAB_SIZES = Object.freeze([
  { value: 's', label: '小' }, { value: 'm', label: '中' }, { value: 'l', label: '大' },
]);
const POLL_MS = 5000;
const TICK_MS = 500;
const TAP_FOLLOWUP_MS = 2200;
const FX_MS = 1600;
const TASK_MAX_CHARS = 600;
const GRAPH_POSE_RE = /^[a-z][a-z0-9-]{0,31}$/;

function safeText(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function toHexId(bytes = 8) {
  const buf = new Uint8Array(bytes);
  try { globalThis.crypto.getRandomValues(buf); } catch { for (let i = 0; i < buf.length; i += 1) buf[i] = Math.floor(Math.random() * 256); }
  return Array.from(buf).map((v) => v.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {object} options
 * @param {HTMLElement} options.root 挂载点（角色页的桌宠子页签容器）
 * @param {() => string} [options.getConnection]
 * @param {object} [options.client] `createPetSyncClient` 实例（status/assets/action）
 * @param {object} [options.cache] `createPetAssetCache` 实例
 * @param {(entry:object) => Promise<{bytes:any}>} [options.fetchEntry] 按条目走既有加密下载并校验
 * @param {() => {size?:string,reduceMotion?:boolean,autoActivity?:boolean}} [options.getSettings]
 * @param {(key:'size'|'reduceMotion'|'autoActivity', value:any) => (void|Promise<void>)} [options.onSetting]
 * @param {() => string} [options.getCharacterName]
 * @param {() => boolean} [options.readReducedMotion]
 * @param {() => object|null} [options.getNativeBridge]
 * @param {Function} [options.confirm]
 * @param {Function} [options.toast]
 * @param {Function} [options.now]
 * @param {Function} [options.setTimer]
 * @param {Function} [options.clearTimer]
 * @param {Function} [options.createObjectURL]
 * @param {Function} [options.revokeObjectURL]
 * @param {boolean} [options.autoTick]
 */
export function createCharacterPetTab(options = {}) {
  const root = options.root;
  if (!root) throw new TypeError('createCharacterPetTab 需要 root');
  const getConnection = typeof options.getConnection === 'function' ? options.getConnection : () => 'connecting';
  const client = options.client || null;
  const cache = options.cache || null;
  const confirm = typeof options.confirm === 'function' ? options.confirm : async () => false;
  const toast = typeof options.toast === 'function' ? options.toast : () => {};
  const getCharacterName = typeof options.getCharacterName === 'function' ? options.getCharacterName : () => 'ta';
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (id) => clearTimeout(id);
  const readReduced = typeof options.readReducedMotion === 'function' ? options.readReducedMotion : () => {
    try { return Boolean(globalThis.matchMedia && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; }
  };
  const readBridge = typeof options.getNativeBridge === 'function' ? options.getNativeBridge : () => getNativeBridge();
  const autoTick = options.autoTick !== false;
  const fetchEntry = typeof options.fetchEntry === 'function' ? options.fetchEntry : null;
  const loader = options.loader || createPetAssetLoader({ cache, fetchEntry, now });
  let playerName = safeText(getCharacterName(), 40) || 'ta';

  // ── DOM（只建一次；render 只改文本/属性/类）──────────────────────────────
  const section = el('section', { className: 'char-pet', attrs: { id: 'char-pet', 'aria-label': '桌宠' } });
  const cardStatus = el('section', { className: 'card pet-card', attrs: { id: 'pet-card-status' } });
  const head = el('div', { className: 'pet-head' });
  const dot = el('span', { className: 'pet-dot is-muted', attrs: { id: 'pet-dot', 'aria-hidden': 'true' } });
  const headText = el('div', { className: 'pet-head-text' });
  const modeNode = el('span', { className: 'pet-mode', text: '正在看看 ta 在做什么…', attrs: { id: 'pet-mode', role: 'status', 'aria-live': 'polite' } });
  const modeDetail = el('span', { className: 'pet-mode-detail', text: '', attrs: { id: 'pet-mode-detail' } });
  headText.append(modeNode, modeDetail);
  const refreshBtn = el('button', { className: 'btn btn-small btn-ghost pet-refresh', text: '刷新', attrs: { id: 'pet-refresh', type: 'button', 'aria-label': '刷新桌宠状态' } });
  head.append(dot, headText, refreshBtn);
  const stageWrap = el('div', { className: 'pet-stage', attrs: { id: 'pet-stage-wrap' } });
  const stageHost = el('div', { className: 'pet-stage-host', attrs: { id: 'pet-stage-host', 'aria-hidden': 'true' } });
  const badge = el('span', { className: 'pet-stage-badge', text: '手机本地', attrs: { id: 'pet-stage-badge' } });
  const fxNode = el('span', { className: 'pet-stage-fx', text: '', attrs: { id: 'pet-fx', 'aria-hidden': 'true' } });
  fxNode.hidden = true;
  const stageBtn = el('button', { className: 'pet-stage-hit', attrs: { id: 'pet-stage', type: 'button', 'aria-label': '摸摸 ta' } });
  stageWrap.append(stageHost, badge, fxNode, stageBtn);
  const stageNote = el('p', { className: 'pet-note-line', text: '', attrs: { id: 'pet-stage-note' } });
  const doingNode = el('p', { className: 'pet-doing', text: '还没和电脑同步', attrs: { id: 'pet-doing' } });
  const moodNode = el('p', { className: 'pet-meta', text: '', attrs: { id: 'pet-mood' } });
  const metaNode = el('p', { className: 'pet-meta', text: '', attrs: { id: 'pet-meta' } });
  cardStatus.append(head, stageWrap, stageNote, doingNode, moodNode, metaNode);

  const cardCmd = el('section', { className: 'card pet-card', attrs: { id: 'pet-card-commands' } });
  const cmdGroups = el('div', { className: 'pet-cmd-groups', attrs: { id: 'pet-cmd-groups' } });
  const cmdHint = el('p', { className: 'pet-hint', text: '', attrs: { id: 'pet-cmd-hint' } });
  cardCmd.append(el('h3', { className: 'pet-card-title', text: '想让 ta…' }), cmdGroups, cmdHint);

  // 「派电脑任务」独立卡片（P72-S7-fix：旧私聊舞台撤掉后在这里保留入口；不塞回聊天页、不新建任务通道）。
  const cardTask = el('section', { className: 'card pet-card', attrs: { id: 'pet-card-task' } });
  const taskRow = el('div', { className: 'pet-taskbar' });
  const taskInput = el('input', {
    className: 'pet-task-input',
    attrs: {
      id: 'pet-task-input', type: 'text', maxlength: String(TASK_MAX_CHARS), autocomplete: 'off',
      placeholder: '让 ta 在电脑上做件小事…', 'aria-label': '电脑任务',
    },
  });
  const taskSend = el('button', {
    className: 'btn btn-small btn-primary pet-task-send', text: '派电脑任务',
    attrs: { id: 'pet-task-send', type: 'button', 'aria-label': '派电脑任务' },
  });
  taskRow.append(taskInput, taskSend);
  const taskProgress = el('p', { className: 'pet-row-sub pet-task-progress', text: '', attrs: { id: 'pet-task-progress' } });
  taskProgress.hidden = true;
  const taskHint = el('p', { className: 'pet-hint', text: '', attrs: { id: 'pet-task-hint' } });
  cardTask.append(el('h3', { className: 'pet-card-title', text: '派电脑任务' }), taskRow, taskProgress, taskHint);

  const cardSet = el('section', { className: 'card pet-card', attrs: { id: 'pet-card-settings' } });
  cardSet.append(el('h3', { className: 'pet-card-title', text: '桌宠设置' }));
  const overlayRow = el('div', { className: 'pet-setting' });
  const overlayHead = el('div', { className: 'pet-setting-head' });
  overlayHead.append(el('span', { className: 'pet-setting-name', text: '系统悬浮桌宠' }));
  const overlaySwitch = el('button', { className: 'pet-switch', text: '关', attrs: { id: 'pet-overlay-switch', type: 'button', role: 'switch', 'aria-checked': 'false', 'aria-label': '系统悬浮桌宠' } });
  overlayHead.append(overlaySwitch);
  const overlayState = el('p', { className: 'pet-row-sub', text: '未接通', attrs: { id: 'pet-overlay-state' } });
  const overlayPerm = el('p', { className: 'pet-row-sub pet-row-fine', text: '', attrs: { id: 'pet-overlay-perm' } });
  overlayRow.append(overlayHead, overlayState, overlayPerm);
  const sizeRow = el('div', { className: 'pet-setting' });
  const sizeHead = el('div', { className: 'pet-setting-head' });
  sizeHead.append(el('span', { className: 'pet-setting-name', text: 'ta 的大小' }));
  const sizeSeg = el('div', { className: 'seg pet-seg', attrs: { id: 'pet-size', role: 'group', 'aria-label': '桌宠大小' } });
  const sizeButtons = {};
  for (const item of PET_TAB_SIZES) {
    const btn = el('button', { className: 'seg-btn', text: item.label, attrs: { type: 'button', 'data-pet-size': item.value, 'aria-pressed': item.value === 'm' ? 'true' : 'false', 'aria-label': `桌宠大小：${item.label}` } });
    sizeButtons[item.value] = btn;
    sizeSeg.append(btn);
  }
  sizeHead.append(sizeSeg);
  sizeRow.append(sizeHead, el('p', { className: 'pet-row-sub', text: '只改这个页面里的大小；悬浮层大小由系统悬浮自己记住。' }));
  const reduceRow = el('div', { className: 'pet-setting' });
  const reduceHead = el('div', { className: 'pet-setting-head' });
  reduceHead.append(el('span', { className: 'pet-setting-name', text: '减少动态' }));
  const reduceSwitch = el('button', { className: 'pet-switch', text: '关', attrs: { id: 'pet-reduce-switch', type: 'button', role: 'switch', 'aria-checked': 'false', 'aria-label': '减少动态' } });
  reduceHead.append(reduceSwitch);
  const reduceNote = el('p', { className: 'pet-row-sub', text: '', attrs: { id: 'pet-reduce-note' } });
  reduceRow.append(reduceHead, reduceNote);
  const autoRow = el('div', { className: 'pet-setting' });
  const autoHead = el('div', { className: 'pet-setting-head' });
  autoHead.append(el('span', { className: 'pet-setting-name', text: '手机本地自动活动' }));
  const autoSwitch = el('button', { className: 'pet-switch', text: '开', attrs: { id: 'pet-auto-switch', type: 'button', role: 'switch', 'aria-checked': 'true', 'aria-label': '手机本地自动活动' } });
  autoHead.append(autoSwitch);
  const autoNote = el('p', { className: 'pet-row-sub', text: '', attrs: { id: 'pet-auto-note' } });
  autoRow.append(autoHead, autoNote);
  cardSet.append(overlayRow, sizeRow, reduceRow, autoRow);

  const cardAsset = el('section', { className: 'card pet-card', attrs: { id: 'pet-card-assets' } });
  cardAsset.append(el('h3', { className: 'pet-card-title', text: '素材与缓存' }));
  const assetVersion = el('p', { className: 'pet-row-sub', text: '', attrs: { id: 'pet-asset-version' } });
  const cacheStatsNode = el('p', { className: 'pet-row-sub', text: '', attrs: { id: 'pet-cache-stats' } });
  const cacheClearBtn = el('button', { className: 'btn btn-small btn-ghost', text: '清理桌宠素材缓存', attrs: { id: 'pet-cache-clear', type: 'button' } });
  const cacheHint = el('p', { className: 'pet-hint', text: '只删手机里缓存的桌宠图片和动效，不影响聊天、配对和记录；联网后会按需重新下载。', attrs: { id: 'pet-cache-hint' } });
  cardAsset.append(assetVersion, cacheStatsNode, cacheClearBtn, cacheHint);

  const cardGuide = el('section', { className: 'card pet-card', attrs: { id: 'pet-card-guide' } });
  cardGuide.append(
    el('h3', { className: 'pet-card-title', text: '第一次用，先看这里' }),
    el('p', {
      className: 'pet-guide',
      attrs: { id: 'pet-guide' },
      text: '电脑在线时，这里跟着电脑上的 ta 走：ta 是什么姿势、在走哪段路，都由电脑说了算，手机只是另一扇窗。电脑不在时，手机用已经存好的样子自己动，会标着「手机本地」；这时摸摸 ta 只是手机里的小回应，不会记进 ta 的记忆或情绪，也不会排进电脑的任务。连回电脑后，一切以电脑为准。',
    }),
  );
  const noteNode = el('p', { className: 'pet-note', text: '', attrs: { id: 'pet-note', role: 'status', 'aria-live': 'polite' } });

  section.append(cardStatus, cardCmd, cardTask, cardSet, cardAsset, cardGuide, noteNode);
  root.append(section);

  const player = createPetPlayer({
    host: stageHost, loader, now, name: playerName,
    setTimer, clearTimer,
    createObjectURL: options.createObjectURL, revokeObjectURL: options.revokeObjectURL,
    onTempoEvent: (evt) => { handleTempoEvent(evt); },
    onChange: (view) => {
      stageStatus = view.status; playerNote = view.note || '';
      render();
    },
  });

  // ── 状态 ────────────────────────────────────────────────────────────────
  let visible = false;
  let destroyed = false;
  let snapshot = null;
  let lastStatusAt = 0;
  let lastStatusRev = '';
  let legacyManifest = null;
  let motionManifest = null;
  let manifestError = null;
  let motionManifestError = '';
  let statusError = null;
  let cachedIds = new Set();
  // P72-S7-tempo：只读数值心情（4+8 数字）供本地动作图节奏；seed/visit 只在内存，不落盘。
  const tempoSeed = options.tempoSeed || createTempoSeed();
  const tempoVisits = { edge: {}, pose: {} };
  const moodStore = options.moodCache || createPetMoodCache();
  let statusMood = null;
  let cachedMood = null;
  const moodReady = Promise.resolve()
    .then(() => (moodStore && typeof moodStore.load === 'function' ? moodStore.load() : null))
    .then((mood) => { if (mood) cachedMood = mood; })
    .catch(() => {});
  function currentTempoMood() {
    // 在线且已拿到最新 status → 只信最新（没有 tempo 就是 null → 默认 300/0）；
    // 离线/手机本地 → 用最近缓存的数值，再退本页最后一次 status。
    return chooseTempoMood({ connection: getConnection(), hasSnapshot: Boolean(snapshot), statusMood, cachedMood });
  }
  function applyStatusMood(snap) {
    if (!snap || typeof snap !== 'object') return;
    const mood = tempoMoodFromSnapshot(snap);
    statusMood = mood;
    if (mood) {
      cachedMood = mood;
      try { void Promise.resolve(moodStore && moodStore.save ? moodStore.save(mood) : false).catch(() => {}); } catch {}
    }
  }
  let cacheStats = { entries: 0, bytes: 0 };
  let local = null;
  let localInfo = { doing: '', source: '' };
  let settings = { size: 'm', reduceMotion: false, autoActivity: true };
  let presence = petPresence({});
  let playerNote = '';
  let stageStatus = 'placeholder';
  let lastPlayedSig = '';
  let lastLegacyVersion = '';
  let lastMotionVersion = '';
  let refreshPromise = null;
  let preloadBusy = false;
  let loopTimer = 0;
  let followupTimer = 0;
  let fxTimer = 0;
  let busy = false;
  let busyCommand = '';
  let note = { text: '', kind: '' };
  let nativeStatus = normalizeNativeStatus(null, { present: false });
  let nativeBusy = false;
  // P72-S8-fix：主页面 → 原生共享缓存（filesDir/pet-overlay/assets）的同步状态（只在新壳桥方法存在时用）。
  let nativeCacheBusy = false;
  const nativeCachePending = { again: false, network: false };
  let commandsSig = '';
  let destroyedOnce = false;
  // P72-S7-fix：派任务（pet.task）状态：同文本重试沿用同 clientId（幂等）；成功/改文本才换新 id。
  let taskBusy = false;
  let lastTaskClientId = '';
  let lastTaskText = '';
  let localTask = null;
  let taskFollowTimer = 0;
  // P72-S7-fix2（真机反馈）：旧帧包（pro/flash/whale）预热与可见失败原因。
  // 背景：motion 包缺失/坏时线上只返回旧帧包；旧代码只在「电脑权威（pc）」才联网取旧帧包，且刷新不重拉清单，
  // 空缓存 + snapshot 未到/没回神 → 永远占位。现在只要连接 online 就先拉清单并预热当前形态（preview 先、idle 后）。
  let legacyWarmBusy = false;
  let legacyWarmKey = '';
  let downloadIssue = '';
  let lastWarm = { form: '', attempted: [], failed: [] };
  let pendingAssetsRefresh = false;

  function readSettings() {
    const raw = typeof options.getSettings === 'function' ? options.getSettings() || {} : {};
    settings = {
      size: ['s', 'm', 'l'].includes(raw.size) ? raw.size : 'm',
      reduceMotion: raw.reduceMotion === true,
      autoActivity: raw.autoActivity !== false,
    };
    return settings;
  }

  function effectiveReduced() {
    return settings.reduceMotion === true || readReduced() === true;
  }

  function docVisible() {
    try { return typeof document === 'undefined' || !document.visibilityState || document.visibilityState === 'visible'; } catch { return true; }
  }

  function setNote(text, kind = '') {
    note = { text: safeText(text, 240), kind: String(kind || '') };
    if (noteNode) {
      noteNode.textContent = note.text;
      noteNode.className = `pet-note${note.kind ? ` is-${note.kind}` : ''}`;
      noteNode.hidden = !note.text;
    }
  }

  function flashFx(text) {
    fxNode.textContent = String(text || '');
    fxNode.hidden = !fxNode.textContent;
    if (fxTimer) { clearTimer(fxTimer); fxTimer = 0; }
    if (!fxNode.textContent) return;
    fxTimer = setTimer(() => { fxNode.hidden = true; fxNode.textContent = ''; fxTimer = 0; }, FX_MS);
  }

  /** 没素材时的「轻晃一下」：只动 CSS class（减少动态时 CSS 不播），不发任何请求。 */
  function nudgeStage() {
    try {
      stageWrap.classList.remove('is-tap');
      void stageWrap.offsetWidth;
      stageWrap.classList.add('is-tap');
      const t = setTimer(() => { stageWrap.classList.remove('is-tap'); void t; }, 420);
    } catch {}
  }

  // ── 素材清单 / 缓存 ─────────────────────────────────────────────────────
  function applyAssetsPayload(payload) {
    if (!payload || typeof payload !== 'object') return;
    const { motion: motionRaw, motionError, ...legacy } = payload;
    if (legacy && legacy.version && Array.isArray(legacy.entries)) legacyManifest = legacy;
    if (motionRaw) {
      const checked = validatePublicMotionManifest(motionRaw);
      if (checked.ok) { motionManifest = checked.manifest; motionManifestError = ''; }
      else { motionManifest = null; motionManifestError = checked.error || '动作图素材清单校验没通过'; }
    } else if (motionError && typeof motionError === 'object') {
      motionManifest = null;
      motionManifestError = safeText(motionError.error || motionError.code || '动作图素材不可用', 120);
    } else if (motionError === undefined && motionRaw === undefined) {
      // 旧宿主/旧清单：没有 motion 字段（保留已有动作图清单不变）。
    } else {
      motionManifest = null;
      motionManifestError = '';
    }
    if (legacyManifest && legacyManifest.version !== lastLegacyVersion) {
      lastLegacyVersion = String(legacyManifest.version || '');
      legacyWarmKey = '';
      downloadIssue = '';
      if (cache && typeof cache.purgeOtherVersions === 'function') { try { void cache.purgeOtherVersions(String(legacyManifest.id || 'genzai-pet-assets'), lastLegacyVersion); } catch {} }
    }
    if (motionManifest && motionManifest.version !== lastMotionVersion) {
      lastMotionVersion = String(motionManifest.version || '');
      if (cache && typeof cache.purgeOtherVersions === 'function') { try { void cache.purgeOtherVersions(String(motionManifest.id || 'genzai-motion-assets'), lastMotionVersion); } catch {} }
    }
    if (!motionManifest) lastMotionVersion = '';
    player.setManifests({ legacy: legacyManifest, motion: motionManifest });
    lastPlayedSig = '';
    commandsSig = '';
    // P72-S8：公开清单（无路径/密钥）同步给安卓悬浮层；旧壳/浏览器无 setPetAssets 方法则跳过。
    pushNativeAssets();
  }

  async function refreshCached() {
    const next = new Set();
    const check = async (manifest) => {
      for (const entry of Array.isArray(manifest?.entries) ? manifest.entries : []) {
        if (await loader.isCached(entry, manifest)) next.add(entry.id);
      }
    };
    if (cache) {
      await check(legacyManifest);
      await check(motionManifest);
      try { cacheStats = await cache.stats(); } catch { /* 保留旧值 */ }
    }
    cachedIds = next;
    commandsSig = '';
    // 缓存/清单变化后把已校验的公开素材字节补推给原生共享缓存（给系统悬浮层读；无此桥方法自动跳过）。
    scheduleNativeCacheSync({ allowNetwork: getConnection() === 'online' && visible && !destroyed });
  }

  async function refreshCacheStats() {
    if (!cache) return;
    try { cacheStats = await cache.stats(); } catch {}
    pushNativeCacheStats();
    render();
  }

  // ── 旧帧包预热（真机修复：不依赖 snapshot 已到 / 电脑回神，只要连接 online）──────────
  function pickLegacyForm() {
    const reported = snapshot ? String(snapshot.form || '') : '';
    if (reported && legacyManifest?.forms?.[reported]) return reported;
    if (legacyManifest?.forms?.pro) return 'pro';
    if (legacyManifest?.forms?.flash) return 'flash';
    return Object.keys(legacyManifest?.forms || {})[0] || '';
  }

  /** 当前可用形态要预热/回退的条目（顺序：preview 静态 → idle 默认循环 → 电脑当前在演的那一条）。 */
  function legacyFormEntries(form) {
    const formDoc = legacyManifest?.forms?.[form];
    if (!formDoc) return [];
    const byId = new Map((legacyManifest.entries || []).map((entry) => [entry.id, entry]));
    const out = [];
    const seen = new Set();
    const add = (role, id) => {
      const entry = id ? byId.get(String(id)) : null;
      if (!entry || seen.has(entry.id)) return;
      seen.add(entry.id);
      out.push({ role, entry });
    };
    add('preview', String(formDoc.preview || (form === 'whale' ? formDoc.default : '') || ''));
    add('idle', String(formDoc.actions?.idle || formDoc.default || ''));
    if (snapshot) {
      try {
        const resolved = resolvePetAssets(snapshot, legacyManifest);
        if (resolved.form === form && resolved.assetId) add('current', resolved.assetId);
      } catch { /* 当前动作解析失败不影响 preview/idle */ }
    }
    return out;
  }

  /**
   * prefer 静态 preview 先显示：在线、preview 已在手机、idle 正片还没下好时先播 preview；
   * 预热完成/下载成功后会清 lastPlayedSig 重放，自动切到正片；正片失败则留在 preview。
   */
  function legacyPosterAssetId(form, wantAssetId) {
    const formDoc = legacyManifest?.forms?.[form];
    if (!formDoc) return wantAssetId;
    const previewId = String(formDoc.preview || (form === 'whale' ? formDoc.default : '') || '');
    const idleId = String(formDoc.actions?.idle || formDoc.default || '');
    if (getConnection() === 'online' && previewId && previewId !== wantAssetId && wantAssetId === idleId
      && !cachedIds.has(wantAssetId) && cachedIds.has(previewId)) return previewId;
    return wantAssetId;
  }

  async function refreshPlaybackAfterWarm() {
    if (destroyed || !visible) return;
    lastPlayedSig = '';
    commandsSig = '';
    render();
    if (modeNow() === 'pc') await presentPcState();
    else await ensureLocal();
  }

  /**
   * 旧帧包预热：只要求连接 online（不要求 snapshot 已到 / 电脑回神）。
   * 逐条走 loader（校验通过才写缓存）；preview 好了就立刻显示人，再下 idle 正片。
   * 离线绝不调用；失败把 code 记到可见的 downloadIssue（不伪造成功）；成功后刷新统计并按缓存重放。
   */
  async function preloadLegacy({ force = false } = {}) {
    if (legacyWarmBusy || destroyed || !visible) return false;
    if (getConnection() !== 'online') return false;
    if (!legacyManifest || !legacyManifest.forms || !cache) return false;
    const form = pickLegacyForm();
    if (!form) return false;
    const entries = legacyFormEntries(form);
    if (!entries.length) return false;
    const key = `${legacyManifest.version}|${form}`;
    const essential = entries.filter((item) => item.role === 'preview' || item.role === 'idle');
    const essentialsCached = essential.length > 0 && essential.every((item) => cachedIds.has(item.entry.id));
    if (!force && legacyWarmKey === key && essentialsCached) return true;
    legacyWarmBusy = true;
    let changed = false;
    const attempted = [];
    const failed = [];
    try {
      for (const item of entries) {
        if (destroyed || !visible || getConnection() !== 'online') break;
        attempted.push(item.entry.id);
        if (cachedIds.has(item.entry.id)) continue;
        let got = null;
        try { got = await loader.load(item.entry, legacyManifest, { allowNetwork: true }); } catch (error) {
          got = { ok: false, code: String(error?.code || 'PET_ASSET_FETCH').slice(0, 40) };
        }
        if (destroyed) return false;
        if (got && got.ok === true) {
          cachedIds.add(item.entry.id);
          changed = true;
          await refreshCacheStats();
          // preview 一下载好就尽快显示人（先静态），不必等整段 idle 视频。
          if (item.role === 'preview') await refreshPlaybackAfterWarm();
        } else {
          failed.push({ entryId: item.entry.id, role: item.role, code: String(got?.code || 'PET_ASSET_FETCH').slice(0, 40) });
        }
      }
      if (destroyed) return false;
      lastWarm = { form, attempted, failed };
      if (failed.length) {
        const previewFailed = failed.some((item) => item.role === 'preview');
        downloadIssue = previewFailed
          ? `形象素材下载失败（${failed[0].code}），稍后点刷新重试。`
          : `动态素材没下载成功（${failed[0].code}），先看静态的样子。`;
        legacyWarmKey = '';
      } else {
        downloadIssue = '';
        legacyWarmKey = key;
      }
      if (changed) {
        await refreshCached();
        await refreshCacheStats();
        await refreshPlaybackAfterWarm();
      } else {
        render();
      }
      return failed.length === 0;
    } finally {
      legacyWarmBusy = false;
    }
  }

  async function preloadCore() {
    if (preloadBusy || !motionManifest || !cache) return;
    if (getConnection() !== 'online' || !visible) return;
    preloadBusy = true;
    try {
      const maps = motionEntryMaps(motionManifest);
      let changed = false;
      for (const id of Array.isArray(motionManifest.core) ? motionManifest.core : []) {
        if (!visible || destroyed || getConnection() !== 'online') break;
        if (cachedIds.has(id)) continue;
        const entry = maps.byId.get(id);
        if (!entry) continue;
        const got = await loader.load(entry, motionManifest, { allowNetwork: true });
        if (got && got.ok === true) { cachedIds.add(id); changed = true; }
      }
      if (changed) {
        await refreshCached();
        await refreshCacheStats();
        lastPlayedSig = '';
        render();
        if (petSyncMode({ connection: getConnection(), snapshot }) === 'local') void ensureLocal();
      }
    } finally { preloadBusy = false; }
  }

  // ── 在线刷新（约 5 秒；只在可见 + 已连上）────────────────────────────────
  async function doRefresh({ force = false, refreshAssets = false } = {}) {
    if (getConnection() !== 'online') { render(); return false; }
    if (typeof client?.status !== 'function' && typeof client?.assets !== 'function') { render(); return false; }
    let statusOk = false;
    if (typeof client?.status === 'function') {
      try {
        const res = await client.status({ force: force === true });
        if (res && res.snapshot) {
          snapshot = res.snapshot;
          applyStatusMood(res.snapshot);
          lastStatusAt = now();
          lastStatusRev = String(res.snapshot.rev || '');
          if (localTask && Number(localTask.at || 0) < lastStatusAt) localTask = null;
          statusError = null;
          statusOk = true;
        }
      } catch (error) { statusError = error || { code: 'MOBILE_INTERNAL' }; }
    }
    // P72-S7-fix2：即使 snapshot 未到/状态请求失败，只要连接 online 就按需拉素材清单（旧帧包/动作图互不阻断）。
    const summary = snapshot && snapshot.assets && typeof snapshot.assets === 'object' ? snapshot.assets : null;
    if (summary && summary.available !== true) {
      manifestError = { code: String(summary.code || 'PET_ASSETS_MISSING'), error: '', hint: '' };
    }
    const wantMotion = summary && summary.motion && summary.motion.available === true ? String(summary.motion.version || '') : '';
    const needAssets = refreshAssets === true || !legacyManifest
      || Boolean(summary && summary.available === true && (
        (summary.version && summary.version !== legacyManifest.version)
        || (wantMotion && (!motionManifest || motionManifest.version !== wantMotion))));
    if (needAssets && typeof client?.assets === 'function') {
      try {
        const got = await client.assets({ refresh: true });
        if (got && typeof got === 'object') {
          applyAssetsPayload(got);
          await refreshCached();
          await refreshCacheStats();
          manifestError = null;
        }
      } catch (error) {
        manifestError = {
          code: String(error?.code || 'MOBILE_ASSETS_FETCH').slice(0, 40),
          error: String(error?.error || '手机素材清单没取回来').slice(0, 120),
          hint: String(error?.hint || '').slice(0, 120),
        };
      }
    }
    // 旧帧包预热（preview 先、idle 后）：只要求 online；motion 缺失/坏不影响。
    if (legacyManifest && getConnection() === 'online') {
      await preloadLegacy({ force: refreshAssets === true });
    }
    render();
    if (modeNow() === 'pc') { void presentPcState(); }
    else { void ensureLocal(); }
    if (motionManifest && getConnection() === 'online') void preloadCore();
    // 每轮刷新都补一次：新壳里把已缓存/在线核心素材补推到原生共享缓存（已齐全时只做一次小清单查询）。
    scheduleNativeCacheSync({ allowNetwork: getConnection() === 'online' && visible && !destroyed });
    return statusOk || Boolean(snapshot) || needAssets;
  }

  function refresh(opts = {}) {
    if (destroyed || !visible) return Promise.resolve(false);
    if (refreshPromise) {
      // 正在自动刷新时点了「刷新」/要求强制重拉：等本轮结束后补跑一轮强刷，不丢用户意图。
      if (opts.refreshAssets === true || opts.force === true) pendingAssetsRefresh = true;
      return refreshPromise;
    }
    const firstOpts = { ...opts };
    refreshPromise = (async () => {
      let ok = await doRefresh(firstOpts).catch(() => false);
      let rounds = 0;
      while (pendingAssetsRefresh && rounds < 2 && !destroyed && visible) {
        pendingAssetsRefresh = false;
        rounds += 1;
        ok = await doRefresh({ ...firstOpts, force: true, refreshAssets: true }).catch(() => false);
      }
      pendingAssetsRefresh = false;
      return ok;
    })().finally(() => { refreshPromise = null; });
    return refreshPromise;
  }

  function modeNow() {
    return petSyncMode({ connection: getConnection(), snapshot });
  }

  // ── 播放呈现 ─────────────────────────────────────────────────────────────
  function handleTempoEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (!local || local.source !== 'motion' || !local.tempo) return;
    let confirmed = null;
    if (evt.type === 'edge-ended') confirmed = local.tempo.confirmEdgeEnded(evt.edgeId, { visit: evt.visit });
    else if (evt.type === 'cycles-done') confirmed = local.tempo.confirmCyclesDone(evt.poseId, evt.loopId, { visit: evt.visit });
    // 自然 ended / 整圈完成立刻推进一次，不必等 500ms 轮询；走同一套门控（时间未到仍会 hold）。
    if (confirmed && confirmed.ok === true && !destroyed && visible && modeNow() === 'local') void presentLocalMotion();
  }

  function applyPlayResult(result, meta = {}) {
    if (!result || result.stale) return;
    playerNote = String(result.note || '');
    stageStatus = String(result.status || 'placeholder');
    if (result.ok === true && result.entryId && result.fromCache === false) {
      cachedIds.add(String(result.entryId));
      void refreshCacheStats();
      scheduleNativeCacheSync({ allowNetwork: false });
    }
    if (meta.fallbackNote && result.ok !== true) playerNote = meta.fallbackNote;
    render();
  }

  async function presentPcState() {
    if (destroyed || !visible || modeNow() !== 'pc' || !snapshot) return;
    const name = safeText(getCharacterName(), 40) || 'ta';
    player.setName(name);
    const reduced = effectiveReduced();
    const form = String(snapshot.form || '');
    const m = snapshot.motion && snapshot.motion.available === true ? snapshot.motion : null;
    const graphMatches = Boolean(m && motionManifest && motionManifest.graph && String(m.form || '') === String(motionManifest.form || '')
      && (m.mode === 'edge' || m.mode === 'pose'));
    if (graphMatches) {
      const state = { mode: m.mode, poseId: m.poseId, loopId: m.loopId, edgeId: m.edgeId, edgeFrom: m.edgeFrom, edgeTo: m.edgeTo, form: m.form, routeId: m.routeId };
      const sig = `pc-motion|${form}|${m.mode}|${m.poseId}|${m.loopId}|${m.edgeId}|${m.edgeTo}|${reduced ? 1 : 0}|${motionManifest.version}`;
      localInfo = describeMotionState({ motion: m, graph: motionManifest.graph, local: false });
      if (sig !== lastPlayedSig) {
        lastPlayedSig = sig;
        const res = await player.show(
          { kind: 'motion', state, legacyForm: motionManifest.form, missingText: '手机上还没有这段动作图素材；联网时会按需下载。' },
          { allowNetwork: getConnection() === 'online', reducedMotion: reduced, name },
        );
        applyPlayResult(res);
      }
      return;
    }
    // 旧帧包镜像（pro/flash/鲸鱼；或动作图未启用/形态不匹配/手机没有动作图素材包）
    localInfo = { doing: '', source: '' };
    if (!legacyManifest || !legacyManifest.forms) {
      const sig = `pc-none|${form}|${reduced ? 1 : 0}`;
      if (sig !== lastPlayedSig) {
        lastPlayedSig = sig;
        const res = await player.show({ kind: 'placeholder', text: name }, { name });
        playerNote = '电脑上的手机素材包还没准备好（或清单没通过校验）。';
        stageStatus = 'placeholder'; void res;
      }
      return;
    }
    const resolved = resolvePetAssets(snapshot, legacyManifest);
    // 在线时若只有 preview 已在手机、正片还没下好，先播 preview（人先出现）；预热完成后自动切正片。
    const assetId = legacyPosterAssetId(resolved.form, resolved.assetId);
    const sig = `pc-legacy|${resolved.form}|${assetId}|${reduced ? 1 : 0}|${legacyManifest.version}`;
    const formNote = roomPetFormNote(snapshot, legacyManifest);
    if (sig !== lastPlayedSig) {
      lastPlayedSig = sig;
      const res = await player.show(
        { kind: 'legacy', form: resolved.form, assetId, loop: true, missingText: '手机上还没有这个形态的素材。' },
        { allowNetwork: getConnection() === 'online', reducedMotion: reduced, name },
      );
      applyPlayResult(res, { fallbackNote: formNote });
    }
    void formNote;
  }

  function localLegacyForm() {
    const reported = snapshot ? String(snapshot.form || '') : '';
    if (reported && legacyManifest?.forms?.[reported]) return reported;
    if (legacyManifest?.forms?.pro) return 'pro';
    return Object.keys(legacyManifest?.forms || {})[0] || '';
  }

  async function presentLocalLegacy() {
    if (destroyed || !visible || modeNow() !== 'local') return;
    const name = safeText(getCharacterName(), 40) || 'ta';
    player.setName(name);
    const reduced = effectiveReduced();
    const form = localLegacyForm();
    if (!legacyManifest || !form) {
      const sig = `local-none|${reduced ? 1 : 0}`;
      if (sig !== lastPlayedSig) {
        lastPlayedSig = sig;
        await player.show({ kind: 'placeholder', text: name }, { name, allowNetwork: false });
        playerNote = '手机里还没有存下 ta 的素材；联网后打开这一页会把核心素材存到手机。';
      }
      localInfo = { doing: '手机本地：还没有可用的缓存素材', source: 'placeholder' };
      stageStatus = 'placeholder';
      return;
    }
    const formDoc = legacyManifest.forms[form];
    const wantAssetId = String(formDoc.actions?.idle || formDoc.default || '');
    const assetId = legacyPosterAssetId(form, wantAssetId);
    const sig = `local-legacy|${form}|${assetId}|${reduced ? 1 : 0}|${legacyManifest.version}`;
    if (sig !== lastPlayedSig) {
      lastPlayedSig = sig;
      const res = await player.show(
        { kind: 'legacy', form, assetId, loop: true, missingText: '这个素材还没存到手机，联网后再看。' },
        // 手机本地只是「状态权威」在手机这边；连接仍 online 时仍允许把当前形态素材按需下载/缓存（离线才不下载）。
        { allowNetwork: getConnection() === 'online', reducedMotion: reduced, name },
      );
      applyPlayResult(res);
    }
    localInfo = { doing: `手机本地：${roomPetFormLabel(form)}（用手机里存的样子，不联网）`, source: 'legacy' };
  }

  async function ensureLocal() {
    if (destroyed || !visible || modeNow() !== 'local') return;
    readSettings();
    await moodReady;
    if (motionManifest && motionManifest.graph) {
      const signature = `${motionManifest.version}|${[...cachedIds].sort().join(',')}|${settings.autoActivity ? 1 : 0}`;
      const same = local && local.signature === signature && (local.source === 'motion' || local.source === 'legacy');
      if (!same) {
        const tempoClock = createTempoClock(0);
        const built = buildLocalMotionEngine({
          manifest: motionManifest,
          hasEntry: (entry) => cachedIds.has(entry.id),
          now: () => (tempoClock ? tempoClock.peek() : now()),
          auto: settings.autoActivity === true,
          seed: options.seed || 20261217,
        });
        lastPlayedSig = '';
        if (built.ok) {
          let tempo = null;
          let engine = built.engine;
          try {
            tempo = createPetTempoController({
              engine: built.engine, graph: built.graph, clock: tempoClock, seed: tempoSeed,
              visits: tempoVisits, getMood: currentTempoMood, getReducedMotion: effectiveReduced, now,
            });
            engine = createTempoEngineBridge(tempo);
          } catch {
            tempo = null;
            engine = built.engine;
          }
          local = {
            source: 'motion', engine, graph: built.graph, form: built.form, catalog: built.catalog, signature, tempo,
            availablePoses: built.availablePoses || [], availableRoutes: built.availableRoutes || [],
          };
        } else {
          local = { source: 'legacy', error: built.code || '', signature };
        }
      }
      if (local && local.source === 'motion' && local.engine) {
        local.engine.tick(now());
        await presentLocalMotion();
        return;
      }
      if (local && local.source === 'legacy') {
        const sigPrefix = `local-legacy|`;
        if (!String(lastPlayedSig).startsWith(sigPrefix)) playerNote = '';
      }
    }
    await presentLocalLegacy();
  }

  async function presentLocalMotion() {
    if (destroyed || !visible || modeNow() !== 'local' || !local || local.source !== 'motion') return;
    const engine = local.engine;
    const t = now();
    engine.tick(t);
    const fields = engine.statusFields();
    const labels = describeMotionState({ motion: fields, graph: local.graph, local: true });
    const reduced = effectiveReduced();
    const state = { ...fields, form: local.form, graphRev: motionManifest?.graphRev || '' };
    const tempo = local.tempo && typeof local.tempo.tempoFor === 'function' ? local.tempo.tempoFor(state) : null;
    const sig = `local-motion|${state.mode}|${state.poseId}|${state.loopId}|${state.edgeId}|${reduced ? 1 : 0}|${motionManifest?.version || ''}|${local.signature}`
      + `|t${tempo ? `${tempo.kind}:${tempo.visit || 0}:${tempo.playbackRate || 1}:${tempo.loops || 0}:${tempo.holdMs || 0}:${tempo.wallMs || 0}` : ''}`;
    localInfo = { doing: labels.doing || '手机本地：ta 在待着', source: 'motion', labels };
    if (sig !== lastPlayedSig) {
      lastPlayedSig = sig;
      const res = await player.show(
        { kind: 'motion', state, ...(tempo ? { tempo } : {}), legacyForm: local.form, missingText: '手机里还没有缓存这段动作图素材。' },
        { allowNetwork: false, reducedMotion: reduced, name: safeText(getCharacterName(), 40) || 'ta' },
      );
      applyPlayResult(res);
    }
  }

  // ── 命令 ─────────────────────────────────────────────────────────────────
  function currentChoices() {
    if (modeNow() === 'pc') {
      const m = snapshot?.motion && snapshot.motion.available === true ? snapshot.motion : null;
      const graph = pcMotionChoices(m || {}, motionManifest, cachedIds);
      if (motionManifest && (graph.poses.length > 0 || graph.routes.length > 0)) {
        return { groups: [{ key: 'poses', title: '姿势', items: graph.poses }, { key: 'routes', title: '小剧场', items: graph.routes }], hint: '', kind: 'graph', form: graph.form || '' };
      }
      const legacy = legacyActionChoices(snapshot || {}, legacyManifest, cachedIds);
      if (legacy.length) return { groups: [{ key: 'actions', title: '动作', items: legacy }], hint: '', kind: 'legacy' };
      if (m && m.catalog) {
        // 有动作图状态但手机没有动作图素材包：把姿势/小剧场置灰列出来并说明（不假装能播）。
        const choices = pcMotionChoices(m, null, cachedIds);
        if (choices.poses.length || choices.routes.length) {
          return { groups: [{ key: 'poses', title: '姿势', items: choices.poses }, { key: 'routes', title: '小剧场', items: choices.routes }], hint: '', kind: 'graph', form: choices.form || '' };
        }
      }
      return { groups: [], hint: '', kind: '' };
    }
    if (local && local.source === 'motion' && local.engine && local.catalog) {
      const cap = local.catalog.capabilities?.[local.form];
      const poses = (Array.isArray(cap?.poses) ? cap.poses : []).map((id) => {
        const row = (local.catalog.poses || []).find((item) => item.id === id);
        return { kind: 'pose', id, label: String(row?.label || id), available: true, cached: true, motion: `pose:${id}`, reason: '' };
      });
      const routes = (Array.isArray(cap?.routes) ? cap.routes : []).map((id) => {
        const row = (local.catalog.routes || []).find((item) => item.id === id);
        return { kind: 'route', id, label: String(row?.label || id), available: true, cached: true, motion: `route:${id}`, reason: '' };
      });
      return { groups: [{ key: 'poses', title: '姿势', items: poses }, { key: 'routes', title: '小剧场', items: routes }].filter((g) => g.items.length), hint: '', kind: 'local' };
    }
    if (modeNow() === 'local' && legacyManifest) {
      const form = localLegacyForm();
      const formDoc = legacyManifest.forms?.[form];
      const items = [];
      for (const id of ['idle', 'pat', 'wave', 'sleep', 'talk']) {
        const assetId = String(formDoc?.actions?.[id] || '');
        const entry = (legacyManifest.entries || []).find((item) => item.id === assetId);
        if (!entry) continue;
        items.push({ kind: 'local-legacy', id, label: String(entry.label || id), available: true, cached: cachedIds.has(assetId), motion: id, reason: '' });
      }
      const hint = '手机本地现在能演的：只列手机里存下并且这个形态有的样子。';
      return { groups: items.length ? [{ key: 'actions', title: '手机里存的样子', items }] : [], hint, kind: 'local-legacy' };
    }
    return { groups: [], hint: '', kind: '' };
  }

  function renderCommands() {
    const choices = currentChoices();
    const sig = JSON.stringify({ kind: choices.kind, groups: choices.groups.map((g) => [g.key, g.items.map((i) => [i.id, i.available, i.cached, i.label])]), busy: busy ? busyCommand : '', local: localInfo.source });
    let hintText = choices.hint;
    if (choices.kind === 'graph') {
      const all = choices.groups.flatMap((g) => g.items);
      const off = all.filter((item) => !item.available);
      const notCached = all.filter((item) => item.available && !item.cached);
      if (off.length) hintText = `灰掉的暂时不能在手机上请求：${off.slice(0, 4).map((item) => `${item.label}（${item.reason || '手机缺素材'}）`).join('；')}${off.length > 4 ? '…' : ''}`;
      else if (notCached.length) hintText = `有 ${notCached.length} 项还没存到手机；点的时候会先按需下载再请电脑上的 ta。`;
      else hintText = '点一下，请电脑上的 ta 来这一下；做不做由电脑那边同一套安静/专注/冷却说了算，手机只跟着电脑的真实状态显示。';
    } else if (choices.kind === 'legacy') {
      hintText = '点一下请电脑上的 ta 演；没存到手机的会先下载。ta 的心情、记忆和聊天都还是电脑上那同一个 ta。';
    } else if (choices.kind === 'local') {
      hintText = '手机本地：只列手机里已经存下的姿势和小剧场；不会发给电脑、不会排队、不会记进 ta 的记忆或情绪。';
    } else if (!choices.groups.length && modeNow() === 'pc') {
      hintText = (!motionManifest && legacyManifest)
        ? '新动作包还没接入，先用现有形象；等新动作包可用后会再出现姿势和小剧场。'
        : (motionManifestError ? `动作图素材清单没通过校验：${motionManifestError}` : '现在没有可点的姿势/动作（电脑上的动作图可能没启用，手机也可能还没存素材）。');
    } else if (!choices.groups.length && modeNow() === 'local' && legacyManifest) {
      hintText = '手机里还没有存下可演的样子，联网后点「刷新」把现有形象存到手机。';
    }
    if (sig === commandsSig) {
      if (cmdHint.textContent !== hintText) cmdHint.textContent = hintText;
      return;
    }
    commandsSig = sig;
    while (cmdGroups.firstChild) cmdGroups.removeChild(cmdGroups.firstChild);
    for (const group of choices.groups) {
      if (!group.items.length) continue;
      const box = el('div', { className: 'pet-cmd-group', attrs: { 'data-pet-group': group.key } });
      box.append(el('span', { className: 'pet-cmd-title', text: group.title }));
      const chips = el('div', { className: 'pet-chips', attrs: { role: 'group', 'aria-label': group.title } });
      for (const item of group.items) {
        const off = item.available !== true;
        const btn = el('button', {
          className: `pet-chip${off ? ' is-off' : ''}${item.cached === false && !off ? ' is-uncached' : ''}`,
          text: busy && busyCommand === item.motion ? `${item.label}…` : item.label,
          attrs: {
            type: 'button', 'data-pet-kind': choices.kind, 'data-pet-id': item.id, 'data-pet-motion': item.motion,
            'aria-label': off ? `${item.label}（${item.reason || '不可用'}）` : (item.cached === false ? `${item.label}（手机未缓存，点击会先下载）` : item.label),
          },
        });
        if (off || busy) btn.disabled = true;
        btn.addEventListener('click', () => { void runChoice(choices.kind, item); });
        chips.append(btn);
      }
      box.append(chips);
      cmdGroups.append(box);
    }
    cmdHint.textContent = hintText;
  }

  async function runChoice(kind, item) {
    if (busy || !item) return;
    if (kind === 'graph' || kind === 'legacy') {
      await runPcCommand(item.motion, item.label, item);
    } else if (kind === 'local') {
      runLocalChoice(item.kind || 'pose', item.id, item.label);
    } else if (kind === 'local-legacy') {
      await runLocalLegacyChoice(item);
    }
  }

  async function ensureNeedsDownloaded(needs) {
    if (!motionManifest || !Array.isArray(needs) || !needs.length) return true;
    const maps = motionEntryMaps(motionManifest);
    for (const id of needs) {
      if (cachedIds.has(id)) continue;
      const entry = maps.byId.get(id);
      if (!entry) return false;
      const got = await loader.load(entry, motionManifest, { allowNetwork: getConnection() === 'online' });
      if (!got || got.ok !== true) return false;
      cachedIds.add(id);
      await refreshCacheStats();
    }
    await refreshCached();
    return true;
  }

  async function runPcCommand(motion, label, item = null) {
    if (busy) return { ok: false, code: 'PET_BUSY' };
    if (getConnection() !== 'online') {
      setNote('电脑没开，这条不会排队发给电脑；想看 ta 动，直接点 ta 就好（手机本地）。', 'warn'); render();
      return { ok: false, code: 'PET_OFFLINE', error: '电脑没开' };
    }
    if (petSyncMode({ connection: getConnection(), snapshot }) !== 'pc') {
      setNote('电脑上的 ta 还没回神，现在先不打扰；点 ta 只有手机本地的小回应。', 'warn'); render();
      return { ok: false, code: 'PET_NOT_RESPONSIVE', error: '电脑上的 ta 还没回神' };
    }
    const text = String(motion || '');
    if (!/^(?:pose|route|chain):[a-z][a-z0-9-]{0,31}$/.test(text) && !/^[a-z][a-z0-9-]{0,31}$/.test(text)) {
      setNote('这个动作写法不对。', 'warn'); render();
      return { ok: false, code: 'PET_MOTION', error: '这个动作写法不对。' };
    }
    busy = true; busyCommand = text;
    setNote(`正在请电脑上的 ta「${safeText(label, 24)}」…`, '');
    commandsSig = '';
    render();
    try {
      if (item && Array.isArray(item.needs) && item.needs.length) {
        const ready = await ensureNeedsDownloaded(item.needs);
        if (!ready) {
          setNote('手机上还没把这段素材存好，先不请 ta（可以联网后刷新再试）。', 'warn');
          return { ok: false, code: 'PET_ASSET_MISSING', error: '手机上还没把这段素材存好' };
        }
      }
      if (typeof client?.action !== 'function') throw { code: 'MOBILE_INTERNAL', error: '动作入口还没接好' };
      const res = await client.action(text, { clientId: petClientId() });
      if (res && res.duplicate === true) setNote(`电脑上的 ta 刚才已经收到「${safeText(label, 24)}」了，没有重复执行。`, 'ok');
      else setNote(`已经请电脑上的 ta「${safeText(label, 24)}」；能不能演、怎么演由电脑那边同一套规则决定，这里只等电脑的真实状态。`, 'ok');
      const follow = setTimer(() => {
        if (!destroyed && visible && getConnection() === 'online') void refresh({ force: true, refreshAssets: false });
      }, 420);
      void follow;
      return { ok: true, duplicate: Boolean(res && res.duplicate === true) };
    } catch (error) {
      setNote(roomPetErrorText(error), 'error');
      return { ok: false, code: String(error?.code || 'PET_ACTION'), error, transport: error?.transport === true };
    } finally {
      busy = false; busyCommand = ''; commandsSig = '';
      render();
    }
  }

  function runLocalChoice(kind, id, label) {
    if (!local || local.source !== 'motion' || !local.engine) return;
    if (!GRAPH_POSE_RE.test(String(id || ''))) return;
    const t = now();
    let res = null;
    try {
      res = kind === 'route'
        ? local.engine.startRoute(id, { now: t, entry: 'cut', force: true, reason: 'phone-local' })
        : local.engine.requestPose(id, { now: t, force: true, reason: 'phone-local' });
    } catch (error) { res = { ok: false, code: String(error?.code || 'PET_LOCAL_ENGINE'), error: String(error?.message || ''), hint: '' }; }
    if (!res || res.ok !== true) {
      setNote(`手机本地没走成「${safeText(label, 24)}」：${roomPetErrorText(res || { code: 'PET_LOCAL_ENGINE', error: '这一步走不了', hint: '手机上缺这段素材' })}`, 'warn');
      render();
      return;
    }
    setNote(`手机本地：「${safeText(label, 24)}」（只是手机里的 ta，不会发给电脑，也不会记进 ta 的记忆/情绪）。`, 'ok');
    lastPlayedSig = '';
    local.engine.tick(now());
    void presentLocalMotion();
    render();
  }

  async function runLocalLegacyChoice(item) {
    if (modeNow() !== 'local') return;
    const form = localLegacyForm();
    if (!legacyManifest || !form) return;
    const assetId = item.assetId || String(legacyManifest.forms?.[form]?.actions?.[item.id] || '');
    if (!assetId || !cachedIds.has(assetId)) {
      setNote(`手机本地：「${safeText(item.label, 24)}」还没存到手机，联网后再看。`, 'warn'); render(); return;
    }
    lastPlayedSig = `tap-${assetId}`;
    const res = await player.show({ kind: 'legacy', form, assetId, loop: false }, { allowNetwork: false, reducedMotion: effectiveReduced(), name: safeText(getCharacterName(), 40) || 'ta' });
    applyPlayResult(res);
    setNote(`手机本地：「${safeText(item.label, 24)}」（只是手机里的样子，不会发给电脑）。`, 'ok');
    armIdleReturn();
  }

  function armIdleReturn() {
    if (followupTimer) { clearTimer(followupTimer); followupTimer = 0; }
    followupTimer = setTimer(() => {
      followupTimer = 0;
      if (destroyed || !visible || modeNow() !== 'local') return;
      lastPlayedSig = '';
      if (local && local.source === 'motion') void presentLocalMotion();
      else void presentLocalLegacy();
      render();
    }, TAP_FOLLOWUP_MS);
  }

  // ── 派电脑任务（pet.task；不新建通道/不塞聊天页）────────────────────────────
  /**
   * 提交一次电脑任务：走既有 `client.task(raw,{clientId})` → `pet.task`（同一加密信封/宿主租约/任务服务）。
   * - 只有「已连上 + 电脑说桌宠在跑 + 近期回神」才发；离线/没回神只提示（不排队、不假装成功）。
   * - 空文本/超过 600 字本地拦截（服务器同样校验）。
   * - 同一段文字失败后重试沿用同一个 clientId（服务端 120s 幂等）；文本改了或成功后换新 id。
   * - 回执用服务端 `receipt`；无租约等失败透传 `code/error/hint` → `roomPetErrorText` 原中文文案。
   */
  async function submitTask() {
    if (destroyed || taskBusy) return;
    const connection = getConnection();
    const fresh = petPresence({ connection, snapshot, lastAt: lastStatusAt });
    if (connection !== 'online') {
      setNote('电脑没开，现在派不了电脑任务；离线不会排队，也不会假装已派出。', 'warn');
      render();
      return;
    }
    if (fresh.mode !== 'pc' || fresh.canCommand !== true) {
      setNote('电脑上的 ta 还没回神，现在派不了电脑任务；等 ta 回来再派，不会排队。', 'warn');
      render();
      return;
    }
    const raw = String(taskInput.value || '').trim();
    if (!raw) {
      setNote('先写一句要 ta 在电脑上做的事。', 'warn');
      render();
      return;
    }
    if (Array.from(raw).length > TASK_MAX_CHARS) {
      setNote(`任务最多 ${TASK_MAX_CHARS} 个字，拆小一点分两次派。`, 'warn');
      render();
      return;
    }
    if (!lastTaskClientId || lastTaskText !== raw) {
      lastTaskText = raw;
      lastTaskClientId = petClientId();
    }
    const clientId = lastTaskClientId;
    taskBusy = true;
    render();
    try {
      if (typeof client?.task !== 'function') throw { code: 'MOBILE_INTERNAL', error: '任务入口还没接好' };
      const result = await client.task(raw, { clientId });
      if (destroyed) return;
      const receipt = safeText(result?.receipt, 220)
        || (result?.duplicate === true ? '这个任务刚刚已经派过了，没有重复派。' : '已交给电脑上的 ta 了。');
      if (result && result.task && typeof result.task === 'object') {
        localTask = { ...result.task, at: now() };
      }
      // 成功后清掉重试 id：下一次提交是新任务；服务端 120s 幂等只在同 clientId 重发时生效。
      lastTaskClientId = '';
      lastTaskText = '';
      taskInput.value = '';
      setNote(receipt, 'ok');
      if (taskFollowTimer) { clearTimer(taskFollowTimer); taskFollowTimer = 0; }
      taskFollowTimer = setTimer(() => {
        taskFollowTimer = 0;
        if (!destroyed && visible && getConnection() === 'online') void refresh({ force: true, refreshAssets: false });
      }, 420);
    } catch (error) {
      if (!destroyed) setNote(roomPetErrorText(error), 'error');
    } finally {
      taskBusy = false;
      if (!destroyed) render();
    }
  }

  // ── 点她 ─────────────────────────────────────────────────────────────────
  async function tapPet() {
    if (busy) return;
    presence = petPresence({ connection: getConnection(), snapshot, lastAt: lastStatusAt });
    if (presence.mode === 'local') {
      await localTap();
      return;
    }
    if (!presence.canCommand) { setNote('电脑上的 ta 还没回神，现在点 ta 不会发命令；先看看手机里存的样子。', 'warn'); render(); return; }
    // 在线（pc 权威）：点她 = 既有加密 pet.action {motion:'pat'}（同一套宿主冷却/安静/专注/工作/忙碌闸门）。
    const result = await runPcCommand('pat', '摸摸');
    if (result && result.ok === true) return;
    // P72-S7-fix3：在线摸她失败（COOLDOWN/安静/专注/忙碌/临时断线…）也补一个**真实的本地反应**：
    // 先在手机上轻晃 + 「摸摸」特效并保留原失败原因；不伪造电脑动作、不写记忆/情绪、不额外发请求。
    if (!result || result.code === 'PET_BUSY') return;
    if (modeNow() === 'local' || getConnection() !== 'online') { await localTap(); return; }
    flashFx('摸摸');
    nudgeStage();
    const errObj = result.error && typeof result.error === 'object'
      ? result.error
      : { code: String(result.code || 'PET_ACTION'), error: String(result.error || '电脑上的 ta 这会儿没接'), hint: '' };
    const why = roomPetErrorText(errObj);
    setNote(`${why}；先在手机上轻轻回应你一下（不记为电脑动作，也不会记进 ta 的记忆或情绪）。`, 'warn');
    render();
  }

  async function localTap() {
    if (modeNow() !== 'local') return;
    if (local && local.source === 'motion' && local.engine) {
      const r = localTapReaction(local.engine, { now: now() });
      flashFx('摸摸');
      if (r.ok) {
        setNote(`手机本地：ta 回应了你的摸摸${r.kind === 'route' ? `（${r.label}）` : ''}；只是手机里的 ta，不会记进电脑上的记忆或情绪。`, 'ok');
        lastPlayedSig = '';
        local.engine.tick(now());
        await presentLocalMotion();
      } else {
        setNote('手机本地：缓存里还没有「被摸」的样子，ta 轻轻晃一下陪你（不会发给电脑）。', 'warn');
        nudgeStage();
        lastPlayedSig = '';
        await presentLocalMotion();
      }
      render();
      return;
    }
    // 旧帧包 / 鲸鱼本地
    const form = localLegacyForm();
    const formDoc = legacyManifest?.forms?.[form];
    const assetId = formDoc ? String(formDoc.actions?.pat || formDoc.actions?.click || formDoc.actions?.wave || '') : '';
    if (assetId && cachedIds.has(assetId) && assetId !== String(formDoc.actions?.idle || formDoc.default || '')) {
      lastPlayedSig = `tap-${assetId}`;
      const res = await player.show({ kind: 'legacy', form, assetId, loop: false }, { allowNetwork: false, reducedMotion: effectiveReduced(), name: safeText(getCharacterName(), 40) || 'ta' });
      applyPlayResult(res);
      flashFx('摸摸');
      setNote('手机本地：ta 回应了你的摸摸（用手机里存的样子）；不会发给电脑，也不会记进 ta 的记忆或情绪。', 'ok');
      armIdleReturn();
      render();
      return;
    }
    flashFx('摸摸');
    nudgeStage();
    setNote('手机本地：缓存里还没有「被摸」的另一样子，ta 轻轻晃一下陪你；不会发给电脑。', 'warn');
    render();
  }

  // ── 原生悬浮桥（S8 接通；旧壳没有 GenzaiPetBridge 时全部保持未接通）──────────
  // 可选推送：只把公开清单/偏好/缓存统计交给安卓壳的悬浮层（旧壳/浏览器/测试替身没有这些方法就跳过）；
  // 不推设备密钥、会话、配对秘密、聊天正文或文件路径。
  function pushNativeOptional(method, payload) {
    const bridge = readBridge();
    if (!bridge || typeof bridge[method] !== 'function') return;
    try {
      const reply = bridge[method](JSON.stringify(payload));
      if (reply && typeof reply.then === 'function') reply.catch(() => {});
    } catch { /* 旧桥/桥拒绝不影响角色页 */ }
  }
  function pushNativeAssets() {
    if (!motionManifest && !legacyManifest) return;
    pushNativeOptional('setPetAssets', { legacy: legacyManifest, motion: motionManifest });
  }
  function pushNativePreferences() {
    pushNativeOptional('setPreferences', { size: settings.size, reduceMotion: settings.reduceMotion, autoActivity: settings.autoActivity });
  }
  function pushNativeCacheStats() {
    pushNativeOptional('reportCacheStats', { entries: Number(cacheStats.entries) || 0, bytes: Number(cacheStats.bytes) || 0 });
  }

  // P72-S8-fix：主页面已校验字节 → 安卓原生共享缓存（悬浮 WebView 真机不共享主页面 IndexedDB 的修复）。
  // 只读公开清单条目的字节；旧壳/浏览器没有 petCache* 方法时 nativeCacheBridge 返回 null，全部跳过。
  async function syncNativeCacheOnce(bridge, allowNetwork) {
    if (!bridge || destroyed || !visible) return;
    if (!legacyManifest && !motionManifest) return;
    const nativeAssets = await listNativeAssets(bridge);
    if (!nativeAssets) return;
    const plan = computeNativePushPlan({ legacyManifest, motionManifest, cachedIds, nativeAssets });
    if (!plan.length) return;
    let added = false;
    const online = getConnection() === 'online';
    for (const item of plan) {
      if (destroyed || !visible) break;
      let got = null;
      if (item.source === 'cache' || cachedIds.has(item.entry.id)) {
        try { got = await loader.load(item.entry, item.manifest, { allowNetwork: false }); } catch { got = null; }
      }
      if ((!got || got.ok !== true) && item.source === 'network' && allowNetwork && online) {
        try { got = await loader.load(item.entry, item.manifest, { allowNetwork: true }); } catch { got = null; }
      }
      if (!got || got.ok !== true) continue;
      if (!cachedIds.has(item.entry.id)) { cachedIds.add(item.entry.id); added = true; }
      // 字节已经过 loader 的 size+sha256 校验；原生保存时会再核一次公开清单的 id/mime/size/sha256。
      const pushed = await pushPetAssetToNative(bridge, item.entry, got.bytes);
      if (pushed && pushed.ok !== true && pushed.code === 'PET_CACHE_FULL') break; // 原生缓存满：本轮停手，不反复刷错误
    }
    if (added && !destroyed) { try { await refreshCacheStats(); } catch { /* ignore */ } }
  }
  function scheduleNativeCacheSync({ allowNetwork = false } = {}) {
    const bridge = nativeCacheBridge(readBridge());
    if (!bridge || destroyed) return;
    nativeCachePending.network = nativeCachePending.network || allowNetwork === true;
    nativeCachePending.again = true;
    if (nativeCacheBusy) return;
    nativeCacheBusy = true;
    void (async () => {
      try {
        while (nativeCachePending.again && !destroyed) {
          const net = nativeCachePending.network;
          nativeCachePending.again = false;
          nativeCachePending.network = false;
          await syncNativeCacheOnce(bridge, net);
        }
      } catch { /* 原生缓存同步失败不影响网页原有播放/缓存 */ } finally { nativeCacheBusy = false; }
    })();
  }

  async function refreshNativeStatus() {
    const bridge = readBridge();
    if (!bridge) { nativeStatus = normalizeNativeStatus(null, { present: false }); return; }
    const reply = await invokeNativeBridge(bridge, 'getStatus');
    if (reply && reply.ok === false && reply.code === 'PET_NATIVE_UNSUPPORTED') nativeStatus = normalizeNativeStatus(null, { present: false });
    else nativeStatus = normalizeNativeStatus(reply, { present: true });
  }

  async function toggleOverlay() {
    if (nativeBusy) return;
    const bridge = readBridge();
    if (!bridge) {
      setNote('这台设备还没接通系统悬浮能力（后续新版安卓壳提供）；现在只能用这个页面里的桌宠。', 'warn');
      render();
      return;
    }
    nativeBusy = true;
    render();
    const want = !nativeStatus.overlayEnabled;
    try {
      const reply = await invokeNativeBridge(bridge, 'setOverlayEnabled', want);
      if (reply && reply.ok === false) {
        setNote(reply.code === 'PET_NATIVE_PERMISSION' ? '系统还没允许「显示在其他应用上层」；请在系统设置里允许后再打开。' : '悬浮开关没切成，稍后再试一次。', 'warn');
      } else {
        setNote(want ? '已请安卓壳打开系统悬浮；状态以系统真实回报为准。' : '已请安卓壳关闭系统悬浮。', 'ok');
      }
      if (reply && reply.status) nativeStatus = normalizeNativeStatus(reply.status, { present: true });
      else await refreshNativeStatus();
      // 开悬浮（或重试）时立刻补推原生缓存；离线时只推已缓存字节，不联网。
      if (want) scheduleNativeCacheSync({ allowNetwork: getConnection() === 'online' && visible && !destroyed });
    } finally {
      nativeBusy = false;
      render();
    }
  }

  // ── 设置/缓存 ─────────────────────────────────────────────────────────────
  async function changeSetting(key, value) {
    if (!['size', 'reduceMotion', 'autoActivity'].includes(key)) return;
    const before = { ...settings };
    if (typeof options.onSetting === 'function') {
      try { await options.onSetting(key, value); } catch {}
    }
    readSettings();
    if (settings.size !== before.size || settings.reduceMotion !== before.reduceMotion || settings.autoActivity !== before.autoActivity) {
      // getSettings 没变化（例如测试替身只记录）：仍按刚点的值生效，避免点了没反应。
      if (key === 'size' && settings.size !== value) settings.size = ['s', 'm', 'l'].includes(value) ? value : settings.size;
      if (key === 'reduceMotion' && settings.reduceMotion !== (value === true)) settings.reduceMotion = value === true;
      if (key === 'autoActivity' && settings.autoActivity !== (value !== false)) settings.autoActivity = value !== false;
    }
    // P72-S8：把（已归一化的）大小/减少动态/自动活动同步给安卓悬浮层（运行中会即时应用/重载）。
    pushNativePreferences();
    if (key === 'autoActivity' && local && local.source === 'motion' && local.engine) {
      local.signature = ''; // 让 ensureLocal 重建 auto 开关
      try { local.engine.setAuto(value !== false); } catch {}
    }
    if (key === 'reduceMotion' || key === 'size') {
      lastPlayedSig = '';
      if (modeNow() === 'pc') await presentPcState();
      else if (local && local.source === 'motion') await presentLocalMotion();
      else if (visible) await presentLocalLegacy();
    }
    render();
  }

  async function clearCache() {
    if (!cache) { setNote('这一页没有可清理的缓存。', 'warn'); render(); return; }
    let yes = false;
    try {
      yes = await confirm({
        title: '清理桌宠素材缓存？',
        body: '只会删掉手机里缓存的桌宠图片和动效，不影响聊天记录、配对和 ta 的记忆。清理后联网时会按需重新下载。',
        confirmText: '清理', danger: true,
      });
    } catch { yes = false; }
    if (!yes) return;
    try { await cache.clear(); } catch {}
    // 原生共享缓存一起清（新壳才有 petCacheClear；旧壳/浏览器返回不支持，不影响清理网页缓存）。
    try { await clearNativeAssets(readBridge()); } catch { /* ignore */ }
    cachedIds = new Set();
    cacheStats = { entries: 0, bytes: 0 };
    legacyWarmKey = ''; downloadIssue = '';
    pushNativeCacheStats();
    local = null; lastPlayedSig = ''; commandsSig = '';
    player.release();
    playerNote = '';
    setNote('手机里的桌宠素材缓存已清空；联网时会按需重新下载。', 'ok');
    if (visible && !destroyed) {
      if (modeNow() === 'pc') await presentPcState();
      else await presentLocalLegacy();
      if (getConnection() === 'online') { void preloadLegacy({ force: true }); void preloadCore(); }
    }
    render();
  }

  // ── 渲染 ─────────────────────────────────────────────────────────────────
  function applyRootClasses() {
    for (const value of ['s', 'm', 'l']) section.classList.toggle(`is-size-${value}`, settings.size === value);
    section.classList.toggle('is-reduced', effectiveReduced());
    section.classList.toggle('is-busy', busy === true);
  }

  function paintSwitch(node, on, disabled, labelOn = '开', labelOff = '关') {
    node.setAttribute('aria-checked', on ? 'true' : 'false');
    if (disabled) node.setAttribute('aria-disabled', 'true'); else node.removeAttribute('aria-disabled');
    node.disabled = disabled === true;
    node.textContent = on ? labelOn : labelOff;
    node.classList.toggle('is-on', on === true);
  }

  function render() {
    if (destroyed) return;
    applyRootClasses();
    presence = petPresence({ connection: getConnection(), snapshot, lastAt: lastStatusAt });
    const connection = getConnection();
    modeNode.textContent = presence.label;
    dot.className = `pet-dot ${presence.dot}`;
    let detail = presence.detail;
    if (presence.kind === 'online' && statusError) detail = '电脑在线；刚才刷新状态没成功，先显示上一次看到的。';
    if (presence.kind === 'offline') detail = lastStatusAt ? `${presence.detail}（上次同步 ${formatClock(lastStatusAt)}）` : presence.detail;
    if (connection === 'online' && !snapshot && statusError) detail = '电脑连上了，但桌宠状态没读出来；先看手机里存的样子。';
    modeDetail.textContent = detail;
    // 舞台徽标只在手机本地显示。
    badge.hidden = !presence.local;
    badge.textContent = '手机本地';
    stageBtn.setAttribute('aria-label', presence.local ? '摸摸 ta（手机本地）' : '摸摸 ta');
    stageBtn.setAttribute('aria-disabled', 'false');
    // 舞台说明
    // 可见失败原因优先显示（含短 code）；没有失败时显示播放器给的说明。
    let line = downloadIssue;
    if (!line && manifestError && !legacyManifest) {
      line = `手机素材清单没取回来（${String(manifestError.code || 'MOBILE_ASSETS_FETCH').slice(0, 40)}），点刷新重试。`;
    }
    if (!line) line = playerNote;
    if (!line && presence.local && local && local.source === 'legacy' && local.error === 'PET_LOCAL_NO_SAFETY') line = '手机里动作图的核心素材还没存全，先用旧帧包的样子。';
    if (!line && motionManifestError && motionManifest && modeNow() === 'pc') line = '';
    stageNote.textContent = line;
    stageNote.hidden = !line;
    stageNote.className = `pet-note-line${(downloadIssue || (stageStatus === 'placeholder' && line)) ? ' is-warn' : ''}`;
    // 在做什么 / 心情 / 元信息
    let doing = '';
    if (presence.mode === 'pc' && snapshot) {
      if (motionManifest && snapshot.motion && snapshot.motion.available === true && String(snapshot.motion.form || '') === String(motionManifest.form || '')
        && (snapshot.motion.mode === 'edge' || snapshot.motion.mode === 'pose')) {
        doing = describeMotionState({ motion: snapshot.motion, graph: motionManifest.graph, local: false }).doing;
      }
      if (!doing) doing = roomPetDoing(snapshot) || '';
      if (snapshot.form === 'whale' && (!doing || doing === 'ta 在待着')) doing = 'ta 是小鲸鱼的样子，在水里待着';
      if (!doing) doing = 'ta 在电脑上待着';
    } else if (localInfo.doing) doing = localInfo.doing;
    else if (local && local.source === 'legacy' && local.error === 'PET_LOCAL_NO_SAFETY') doing = '手机本地：动作图素材还没存全';
    else doing = '手机本地：ta 在待着';
    doingNode.textContent = doing;
    const mood = presence.mode === 'pc' ? roomPetMood(snapshot) : '';
    moodNode.textContent = mood;
    moodNode.hidden = !mood;
    const formNow = presence.mode === 'pc' ? (snapshot ? petFormOfSafe(snapshot) : '') : local && local.source === 'motion' ? local.form : localLegacyForm();
    const parts = [];
    if (formNow) parts.push(`形态：${roomPetFormLabel(formNow)}`);
    if (presence.mode === 'pc' && snapshot?.motion?.graphRev) parts.push(`动作图：${String(snapshot.motion.graphRev).slice(0, 24)}`);
    else if (presence.local && local?.source === 'motion' && motionManifest) parts.push(`动作图：${String(motionManifest.graphRev || '').slice(0, 24)}（手机缓存里能演的）`);
    if (lastStatusAt && presence.mode === 'pc') parts.push(`同步于 ${formatClock(lastStatusAt)}`);
    if (presence.mode === 'pc' && snapshot?.motion?.available) {
      parts.push(`自动活动：${snapshot.motion.auto ? '开' : '关'}${snapshot.motion.paused ? '（暂停计时）' : ''}`);
    }
    metaNode.textContent = parts.join(' · ');
    metaNode.hidden = !parts.length;
    // 命令
    renderCommands();
    // 派电脑任务（独立卡片；不在聊天页）
    const canTask = presence.mode === 'pc' && presence.canCommand === true;
    taskSend.disabled = !canTask || taskBusy === true;
    taskSend.setAttribute('aria-disabled', taskSend.disabled ? 'true' : 'false');
    taskSend.textContent = taskBusy ? '正在派…' : '派电脑任务';
    const leaseKnown = Boolean(snapshot && snapshot.computer && typeof snapshot.computer === 'object');
    const leaseActive = leaseKnown && snapshot.computer.leaseActive === true;
    const leaseLine = leaseActive
      ? '电脑权限已开。'
      : (leaseKnown
        ? '电脑权限还没开：先在电脑桌宠菜单第 9 个「电脑权限」授权；没授权会提示未授权、不会执行。'
        : '需要先在电脑桌宠菜单里开「电脑权限」，危险步骤 ta 会先问你。');
    let taskHintText = '这句会交给电脑上的 ta 按步骤做（不是聊天，聊天还在私聊页）。';
    if (!canTask) {
      if (!snapshot) taskHintText += '还在等电脑回话，现在派不了电脑任务；稍等一下或点刷新。';
      else if (getConnection() !== 'online') taskHintText += '电脑没开，现在派不了电脑任务；离线不会排队，也不会假装已派出。';
      else taskHintText += '电脑上的 ta 还没回神，现在派不了电脑任务；等回来再派，不会排队。';
    }
    taskHintText += `${leaseLine} 离线不会排队，不假装成功。`;
    if (taskHint.textContent !== taskHintText) taskHint.textContent = taskHintText;
    const snapTask = snapshot && snapshot.computer && snapshot.computer.task && typeof snapshot.computer.task === 'object'
      ? snapshot.computer.task : null;
    let taskView = null;
    if (snapTask && snapTask.state && snapTask.state !== 'idle') taskView = snapTask;
    else if (localTask && !(snapTask && snapTask.state)) taskView = localTask;
    const taskLine = taskView ? roomPetTaskLine({ computer: { task: taskView } }) : '';
    taskProgress.textContent = taskLine;
    taskProgress.hidden = !taskLine;
    // 设置
    const sizeOn = settings.size;
    for (const value of ['s', 'm', 'l']) {
      const btn = sizeButtons[value];
      btn.classList.toggle('on', value === sizeOn);
      btn.setAttribute('aria-pressed', value === sizeOn ? 'true' : 'false');
    }
    paintSwitch(reduceSwitch, settings.reduceMotion, false, '开', '关');
    reduceNote.textContent = readReduced() === true && settings.reduceMotion !== true
      ? '系统现在要求减少动态：已自动只显示静态图（不播动效）；打开这里会记住你的选择。'
      : '打开后只显示静态图（不播视频、不摆尾/不眨眼）；系统「减少动态」或主题关闭动效时也会自动生效。';
    paintSwitch(autoSwitch, settings.autoActivity, false, '开', '关');
    autoNote.textContent = settings.autoActivity
      ? '电脑不在时，手机会用已缓存的素材自己换姿势、走能演的小剧场；仍标「手机本地」。'
      : '电脑不在时，手机只停在待机样子，点 ta 才回应；不会自己换姿势。';
    const overlayText = nativeStatusText(nativeStatus);
    paintSwitch(overlaySwitch, nativeStatus.overlayEnabled, nativeBusy || !nativeStatus.canToggle, '开', '关');
    overlaySwitch.classList.toggle('is-placeholder', !nativeStatus.present || !nativeStatus.supported);
    overlayState.textContent = `系统悬浮：${overlayText.overlay}`;
    overlayPerm.textContent = `${overlayText.permission}${overlayText.detail ? ` · ${overlayText.detail}` : ''}`;
    // 素材/缓存
    const legacyText = legacyManifest ? `旧帧包 ${legacyManifest.version}` : (manifestError ? '旧帧包还没准备好' : '旧帧包还没读');
    // 动作图包缺失/坏（如 S6 尚未产出 motion 目录）只影响动作图，不代表现有形象坏了；给人话，不吓人。
    let motionText = '';
    if (motionManifest) motionText = `动作图 ${motionManifest.version}（${motionManifest.graphRev}）`;
    else if (legacyManifest) motionText = '新动作包还没接入，先显示现有形象';
    else if (motionManifestError) motionText = '新动作包还没接入，现有形象素材也还没读到';
    else motionText = '素材清单还没读到';
    assetVersion.textContent = `素材：${motionText} · ${legacyText}。`;
    const cachedMotion = motionManifest ? [...cachedIds].filter((id) => motionManifest.entries?.some((entry) => entry.id === id)).length : 0;
    cacheStatsNode.textContent = `手机已缓存桌宠素材 ${cacheStats.entries} 条 · ${formatBytes(cacheStats.bytes)}${motionManifest ? `（其中动作图 ${cachedMotion}/${motionManifest.count || 0} 条）` : ''}。`;
    // 首次说明保持静态；note
    noteNode.textContent = note.text;
    noteNode.className = `pet-note${note.kind ? ` is-${note.kind}` : ''}`;
    noteNode.hidden = !note.text;
  }

  function petFormOfSafe(snap) {
    const raw = String(snap?.form || '').trim();
    return ['pro', 'flash', 'whale'].includes(raw) ? raw : 'pro';
  }

  // ── 循环/可见性 ───────────────────────────────────────────────────────────
  function stopLoop() {
    if (loopTimer) { clearTimer(loopTimer); loopTimer = 0; }
  }

  async function step() {
    loopTimer = 0;
    if (destroyed || !visible) return;
    await tick();
    if (!destroyed && visible && autoTick) scheduleLoop();
  }

  function scheduleLoop() {
    if (loopTimer || destroyed || !visible || !autoTick) return;
    loopTimer = setTimer(() => { void step(); }, TICK_MS);
  }

  /** 一次推进（定时器或测试手动调用）：状态轮询门槛 + 本地引擎 tick + 呈现。 */
  async function tick() {
    if (destroyed || !visible) return;
    if (!docVisible()) return;
    readSettings();
    applyRootClasses();
    const connection = getConnection();
    if (connection === 'online' && snapshot && now() - lastStatusAt >= POLL_MS && !refreshPromise) {
      await refresh({ force: false, refreshAssets: false });
    } else if (connection === 'online' && !snapshot && !refreshPromise && now() - lastStatusAt >= POLL_MS) {
      await refresh({ force: true, refreshAssets: false });
    }
    if (destroyed || !visible) return;
    const mode = modeNow();
    if (mode === 'local') {
      if (snapshot && connection !== 'online') snapshot = snapshot; // 保留最后快照只用于形态回退文案
      await ensureLocal();
      if (local && local.source === 'motion' && local.engine) {
        // auto 开关变化时同步（ensureLocal 已按签名重建；这里补一次 setAuto 兜底）。
        try { if (Boolean(local.engine.snapshot(now()).auto) !== (settings.autoActivity === true)) local.engine.setAuto(settings.autoActivity === true); } catch {}
        local.engine.tick(now());
        await presentLocalMotion();
      }
    } else if (mode === 'pc') {
      if (local) local = null;
      await presentPcState();
    }
    render();
  }

  function startVisibleWork() {
    readSettings();
    downloadIssue = '';
    legacyWarmKey = '';
    lastPlayedSig = '';
    render();
    void refreshNativeStatus().then(() => { if (!destroyed) render(); });
    if (getConnection() === 'online') {
      void refresh({ force: true, refreshAssets: true }).then(() => { if (!destroyed && visible) { scheduleLoop(); void tick(); } });
    } else {
      void tick();
    }
    scheduleLoop();
  }

  function setVisible(next) {
    if (destroyed) return;
    const want = next === true;
    if (want === visible) return;
    visible = want;
    if (!visible) {
      stopLoop();
      if (followupTimer) { clearTimer(followupTimer); followupTimer = 0; }
      if (fxTimer) { clearTimer(fxTimer); fxTimer = 0; }
      if (taskFollowTimer) { clearTimer(taskFollowTimer); taskFollowTimer = 0; }
      fxNode.hidden = true; fxNode.textContent = '';
      player.release();
      playerNote = '';
      local = null;
      lastPlayedSig = '';
      commandsSig = '';
      return;
    }
    playerName = safeText(getCharacterName(), 40) || 'ta';
    player.setName(playerName);
    startVisibleWork();
  }

  // ── 事件绑定 ─────────────────────────────────────────────────────────────
  stageBtn.addEventListener('click', () => { void tapPet(); });
  refreshBtn.addEventListener('click', () => {
    if (getConnection() !== 'online') {
      setNote('电脑没开，先看手机本地；连上电脑后再刷新。', 'warn'); render(); return;
    }
    // 刷新按钮：强制重拉 pet.assets（即使 snapshot 未到/版本号没变），再重新预热/更新缓存统计；失败原因带 code 可见。
    downloadIssue = '';
    void refresh({ force: true, refreshAssets: true }).then(() => {
      if (destroyed || !visible) return;
      if (modeNow() === 'pc') void presentPcState(); else void ensureLocal();
      void preloadCore();
    });
  });
  for (const value of ['s', 'm', 'l']) {
    sizeButtons[value].addEventListener('click', () => { void changeSetting('size', value); });
  }
  reduceSwitch.addEventListener('click', () => { void changeSetting('reduceMotion', !settings.reduceMotion); });
  autoSwitch.addEventListener('click', () => { void changeSetting('autoActivity', !settings.autoActivity); });
  overlaySwitch.addEventListener('click', () => { void toggleOverlay(); });
  cacheClearBtn.addEventListener('click', () => { void clearCache(); });
  taskSend.addEventListener('click', () => { void submitTask(); });
  taskInput.addEventListener('keydown', (event) => {
    if (event && event.key === 'Enter') {
      try { event.preventDefault(); } catch {}
      void submitTask();
    }
  });

  readSettings();
  applyRootClasses();
  render();

  function destroy() {
    if (destroyed) return;
    destroyed = true; visible = false;
    stopLoop();
    if (followupTimer) { clearTimer(followupTimer); followupTimer = 0; }
    if (fxTimer) { clearTimer(fxTimer); fxTimer = 0; }
    if (taskFollowTimer) { clearTimer(taskFollowTimer); taskFollowTimer = 0; }
    try { player.release(); } catch {}
    while (root.firstChild) root.removeChild(root.firstChild);
  }

  // 画面可见性变化（锁屏/切后台）：停播停表；回来重新同步。
  function onVisibilityChange() {
    if (destroyed || !visible) return;
    if (!docVisible()) { stopLoop(); player.release(); return; }
    // 回前台：重新拉清单/状态并预热（在线时），离线只重试本地缓存展示。
    startVisibleWork();
  }

  return {
    section,
    setVisible,
    tick,
    refresh,
    refreshNativeStatus,
    applyAssetsPayload,
    destroy,
    onVisibilityChange,
    changeSetting,
    clearCache,
    toggleOverlay,
    tapPet,
    view: () => ({
      visible, destroyed, mode: modeNow(), presence,
      settings: { ...settings }, reduced: effectiveReduced(),
      status: stageStatus, player: player.view(), playerNote,
      snapshotRev: snapshot ? String(snapshot.rev || '') : '',
      lastStatusAt, local: local ? { source: local.source, form: local.form || '', signature: local.signature || '', error: local.error || '', poses: local.availablePoses || [], routes: local.availableRoutes || [], doing: localInfo.doing || '' } : null,
      legacy: legacyManifest ? { version: legacyManifest.version } : null,
      motion: motionManifest ? { version: motionManifest.version, graphRev: motionManifest.graphRev, entries: motionManifest.entries.length, core: motionManifest.core.length } : null,
      motionError: motionManifestError, manifestError: manifestError ? String(manifestError.code || manifestError.error || '') : '',
      downloadIssue,
      warm: {
        busy: legacyWarmBusy, form: lastWarm.form, key: legacyWarmKey,
        attempted: Array.isArray(lastWarm.attempted) ? lastWarm.attempted.slice() : [],
        failed: Array.isArray(lastWarm.failed) ? lastWarm.failed.map((item) => ({ ...item })) : [],
      },
      cached: [...cachedIds], cacheStats: { ...cacheStats },
      note: { ...note }, native: nativeStatus, busy, commandsKind: commandsSig ? 'ready' : '',
      task: {
        busy: taskBusy, input: String(taskInput.value || ''), hint: String(taskHint.textContent || ''),
        progress: taskProgress.hidden ? '' : String(taskProgress.textContent || ''),
        disabled: taskSend.disabled === true, lastClientId: lastTaskClientId,
      },
      polling: Boolean(loopTimer),
      isDestroyedOnce: destroyedOnce,
    }),
    element: section,
  };
}

export default { createCharacterPetTab, PET_TAB_SIZES };
