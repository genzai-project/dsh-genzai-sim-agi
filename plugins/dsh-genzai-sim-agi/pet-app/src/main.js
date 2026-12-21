/**
 * GENZAI 桌宠 · Electron 主进程（P66-S3）
 *
 * 透明置顶窗：
 *   · 角色窗（character）—— 透明/无边框/不占任务栏/不可 resize；默认鼠标穿透，renderer 命中角色时才接收点击；
 *   · 气泡窗（bubble）—— S5 输入/回复；只有输入时 focusable 并主动聚焦（IME 不失焦）；
 *   · 扳手窗（wrench）—— 双击她后出现在头边 24px，点一下开菜单；
 *   · 菜单窗（menu）—— 8 个纯图标圆钮沿 200° 弧；默认 focusable:false，不抢焦点。
 *
 * 接入：宿主 `lib/pet-runtime.js` spawn 本 app，并传 `--host-file` / `--data-dir`。
 * 本进程读 host.json（baseUrl + token + api）轮询 `/pet-api/status`（断线 1s→5s→15s 退避），
 * token 只在主进程里；renderer 通过 preload 的窄 IPC 拿不到 token。
 *
 * S3：注册 `pet-asset://`（本地模型只读）与 `pet-core://`（Core 不进 git，首次运行取到数据目录）；
 * 轮询 `/pet-api/state` 把 9 相位推给 renderer；Live2D optional，失败由 renderer 回 mesh。
 * 渲染/动作在 renderer（engine + PetDriver），这里不碰窗口安全面。
 *
 * 参考 br0ny4/dsh-live2d-pet（MIT）的窗口/穿透/命中/托盘做法（见 assets/THIRD-PARTY.md）。
 */
const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, nativeTheme, screen, globalShortcut, shell, protocol, powerMonitor, desktopCapturer, systemPreferences } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const desktop = require('./desktop');
const menuCore = require('./renderer/menu-core');
const gpuCompat = require('./gpu-compat');
const hitbox = require('./renderer/hitbox');
const ground = require('./ground');
const behavior = require('./behavior');
const gesture = require('./renderer/gesture');
// P71-S4：夸张表情目录（单源）+ 动作链纯逻辑解释器/内置链目录（与宿主 lib/pet-brain.js 共用）。
const expressionCatalog = require('./expression-catalog');
const chainCore = require('./chain-core');
const chainRunner = require('./chain-runner');
// P72-S2：统一动作图（新调度真源；feature flag 可关，旧 chain-runner 保留为回退）。
const motionGraphCore = require('./motion-graph');
const motionPack = require('./motion-pack');
const motionRuntimeModule = require('./motion-runtime');
const motionIntents = require('./motion-intents');
const dragController = require('./drag-controller');
const groundAnchor = require('./ground-anchor');
// P71-S5：形态规则（pro/flash/whale）+ 分形态大小/鲸鱼全屏/2D 飞行几何（纯逻辑，可单测）。
const formManager = require('./form-manager');
const formGeometry = require('./form-geometry');
// P70-S7：运行中失败/回退的纯逻辑（与 renderer 同一份白名单/去重/限频/环形缓冲）。
const runtimeFallback = require('./renderer/runtime-fallback');
const runtimeTracker = runtimeFallback.createFailureTracker({ maxEvents: 8 });
// P68-S2：小鲸鱼形态的几何/位置/纯逻辑（同一份文件也给 renderer 的 canvas 绘制）。
const whaleRender = require('./renderer/engine/whale-renderer');
const { createStatusBubbleGate } = require('./status-bubble');
const {
  bubbleCardRectFor,
  bubbleShouldPassThrough,
  bubbleWindowForCard,
  clampBubbleCardSize,
  bubbleSizeChanged,
  placeBubbleCard,
} = require('./bubble-hit');

// ── P66-S5：功能键/说话 ───────────────────────────────────────────────────
// 扳手/菜单/输入气泡都是独立小窗；菜单窗默认 focusable:false（不抢前台焦点），
// 只有从快捷键打开、或设置面板需要键盘时才临时可聚焦。聊天只走宿主 /pet-api/chat。
const MENU_WINDOW = { width: 360, height: 480 };
const WRENCH_SIZE = 48;
// P68-S1：窗口四周留 32px 给投影。透明窗会把超出窗口的 box-shadow 硬裁一条边——
// 主人看到的「方形灰边/雾状边」就是裁剪后的投影。卡片位置按「卡片」算
// （placeBubble 里减掉 padding），所以视觉位置不变。
// P68-B1：卡片尺寸改成跟着内容走——renderer 量真实 DOM（DIP）经 pet:bubble-size 上报，
// 这里 clamp 后 setBounds；窗口 = 卡片 + 2×BUBBLE_PAD，两者永远只差一圈投影余量。
const BUBBLE_PAD = 32;
// 开窗时先按「上次这个视图的尺寸」占位（首帧尺寸差 <=4px 不会重排）；
// 之后每次上报都会把真实尺寸写回这张表，切视图时不用等一轮 resize 才到位。
const BUBBLE_VIEW_CARD = {
  input: { width: 340, height: 150 },
  reply: { width: 368, height: 140 },
  status: { width: 220, height: 36 },
};
let bubbleCard = { width: 368, height: 228 };
/** 最近一次 placeBubble 的结果（卡片/窗口坐标、尾巴朝向）；--bubble-fit 合成图与断言用。 */
let bubbleLayout = null;
/** --bubble-fit 自检：模拟「她站在屏幕上方/靠右」逼出侧边放置（只认 TEST_MODE，正常桌面不生效）。 */
let bubbleForceCharacterRect = null;
/** --bubble-fit 自检：真实 setBounds 次数（验证 ≤4px 不 resize）。 */
let bubbleResizeCount = 0;
/** 消息自动收的截止时间（悬停暂停用）：bubbleHideTimer 在跑时才有意义。 */
let bubbleHideDeadline = 0;
let bubbleHoverRemaining = 0;
/** P68-B2：点她推进的防抖状态（1.2s 冷却 / 每分钟 12 次）与台词序列（10 分钟不重复）。 */
let bubbleClickGateState = { lastAt: 0, windowStart: 0, count: 0 };
let bubbleClickSeqState = { cursor: 0, recent: [] };
let bubbleClickCount = 0;
let lastBubbleAdvance = null;
let lastBubbleReplyText = '';
const MENU_CLOSE_TICK_MS = 250;
let wrenchWindow = null;
let menuOpen = false;
let menuKeyboard = false;
let menuView = 'ring';
let menuOpenedAt = 0;
let menuTouchedAt = 0;
let menuTickTimer = null;
let menuEscapeRegistered = false;
let wrenchShownAt = 0;
let wrenchHideTimer = null;
let hostSettings = null;
let hostSettingsAt = 0;
let hostSettingsBusy = false;
// P77-FIX2：宿主 /state 带 settingsRev（设置文件 mtime）；变了立刻重读设置，形态切换不用等 5 秒轮询。
let lastHostSettingsRev = 0;
let menuReportAt = 0;
let chatHistory = [];
let chatInFlight = false;
let chatLastSentAt = 0;
let bubbleMode = 'hidden';
// P68-S7：回复气泡显示期间播 talk 口型（帧包有 talk 才播；reduced-motion 不播）。
let bubbleTalkActive = false;
let bubbleTalkTimer = null;
let bubbleHideTimer = null;
// P68-S1：气泡窗比卡片大一圈，只有卡片矩形内接点击；input/reply 期间按光标位置轮询穿透。
const BUBBLE_HIT_POLL_MS = 40;
let bubbleHitTimer = null;
// P68-S2：40ms 轮询里值没变就不再调 setIgnoreMouseEvents（25 次/秒的空调用会在
// Windows 分层窗上把 hover 抖掉）。hideBubble / 切模式（stopBubbleHitPolling）清缓存。
let bubbleIgnoreCache = null;
let menuToastTimer = null;
let menuShotsDir = '';
let menuTestResult = null;
let lastMenuActionResult = null;

// ── P71-S8：电脑权限（宿主租约快照；桌宠只读 + 发授权/续期/收回/确认请求，不直接读写租约文件）──
let computerStatus = {
  ok: true, active: false, code: 'PET_COMPUTER_NO_LEASE', reason: 'no-lease',
  leaseId: '', grantedAt: 0, expiresAt: 0, remainingMs: 0, idleRemainingMs: 0, taskRemainingMs: 0,
  stepsUsed: 0, stepsLeft: 0, maxSteps: 20, pendingAsk: null, budget: null, serverTime: 0,
  // P71-S9：当前/最近一次电脑任务（id/source/state/step/totalSteps/summary/code/reason；无任务=null）。
  task: null,
};
let computerStatusKey = '';
let computerTaskKey = '';
let computerTaskBubbleAt = 0;

// ── P67-S2 R7：反应台词（pet-lines 是宿主侧真源；桌宠主进程按需 import）──────
// 反应只传 action 名，不把台词写进 renderer；30 秒不重复/随机 seed 由 pet-lines 的
// createLinePicker 负责；`data/pet/lines.json` 有用户覆盖时优先用。
const REACTION_ACTIONS = new Set(['pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right']);
let linePicker = null;
let linePickerBusy = null;
let linePickerError = '';
let linePickerFailedAt = 0;
let lastReactionLine = null;
let lastReactionLineAt = 0;

// P66-S3：Live2D 主渲染。vendor 里不放 Core（Live2D 自有许可），运行时从官方直链取到
// 数据目录，再经自定义协议给 renderer；CSP 只精确放行 pet-core: / pet-asset:，不放宽到 file:*。
//   pet-asset://models/<...> → pet-app/assets/models/<...>（模型/贴图/动作，本地只读）
//   pet-asset://whale/<文件> → <data-dir>/whale/<文件>（P70-S6 水彩鲸运行期素材，白名单只读）
//   pet-core://core/live2dcubismcore.min.js → <data-dir>/core/live2dcubismcore.min.js
const LIVE2D_CORE_URL = 'https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js';
const LIVE2D_CORE_MIN_BYTES = 150000;
protocol.registerSchemesAsPrivileged([
  { scheme: 'pet-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  { scheme: 'pet-core', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // P66-S3.5：逐帧包（透明 WebM）走自定义协议，只读 data/pet/packs/<id>/；不进 git。
  { scheme: 'pet-pack', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
  // P72-S2：动作图运行包（motion-graph.json + anchors/loops/edges）只读协议，只放行图里列出的素材。
  { scheme: 'pet-motion', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } },
]);

const HERE = __dirname;
const APP_DIR = path.resolve(HERE, '..');
const ARGS = process.argv.slice(1);

function argValue(name) {
  const prefix = `--${name}=`;
  const inline = ARGS.find((item) => item.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const index = ARGS.indexOf(`--${name}`);
  if (index >= 0 && ARGS[index + 1] && !ARGS[index + 1].startsWith('--')) return ARGS[index + 1];
  return '';
}

// EXTRA-05：默认软件合成（Windows 透明窗旧表面残留的兼容办法，见 docs/PET.md「透明窗合成兼容」）。
// 必须在 app ready 之前的主进程顶层同步调用；--pet-gpu 或 GENZAI_PET_GPU=1 显式恢复 GPU。
const PET_GPU = gpuCompat.applyGpuCompat(app, { args: ARGS, env: process.env });

const DATA_DIR = argValue('data-dir') || process.env.GENZAI_PET_ROOT || app.getPath('userData');
/** P67-S3-hotfix：PowerShell 子进程只写这个目录；AppData\Local\Temp 可能被 ACL/防护拒绝。 */
const TEMP_DIR = path.join(DATA_DIR, 'tmp');
try { fs.mkdirSync(TEMP_DIR, { recursive: true }); } catch {}
const HOST_FILE = argValue('host-file') || process.env.GENZAI_PET_HOST_FILE || path.join(DATA_DIR, 'host.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const SHOT_FILE = argValue('screenshot') || (ARGS.includes('--screenshot') ? path.join(app.getPath('temp'), 'genzai-pet-shot.png') : '');
const SHOT_DIR = argValue('screenshot-dir');
const SHOT_SCENES = (argValue('scenes') || 'idle,blink,pat,poke,drag,sleep')
  .split(',').map((item) => item.trim()).filter(Boolean);
const SOAK_MS = Math.max(0, Number(argValue('soak-ms')) || 0);
/** P70-S7：soak 期间隐藏角色窗（真实隐藏态 → renderer 暂停/省内存），采集窗口数/隐藏态/全进程内存。 */
const SOAK_HIDDEN = ARGS.includes('--soak-hidden');
const DEV = ARGS.includes('--dev');
/** 测试/截图/soak 一律不显示窗口：不能占用户桌面（S2 真机事故：可见 soak 窗被当成第二只鱼）。 */
// P72-S2：隔离动作图自检（--motion-selftest-out=<file>）同样按测试窗跑：不显示真实桌面、不跑自主行为/真实前台。
const MOTION_SELFTEST_OUT = argValue('motion-selftest-out');
// P72 真实候选包（data/pet/packs/flash-next）只读隔离验收：--realpack-selftest-out=<file>（只有显式传参才触发）。
const REALPACK_SELFTEST_OUT = argValue('realpack-selftest-out');
// P72-S2 后续 · 双层重影修复的隔离 UI 验收（真实 flash 皮肤/旧帧画布 + flash-next 视频层）：只有显式传参才触发。
const UIFIX_SELFTEST_OUT = argValue('uifix-selftest-out');
// P72-S2 后续 · 第二次真机反馈（菜单开着拖动 / act·pose 旧动作名走动作图 / 收回权限拖动偏移 / 电脑权限图标再点收回）隔离验收。
const UIUX2_SELFTEST_OUT = argValue('uiux2-selftest-out');
const S9_SELFTEST_OUT = argValue('s9-selftest-out');
const S9_SELFTEST_MODE = String(argValue('s9-mode') || 'full');
const TEST_MODE = Boolean(SHOT_FILE || SHOT_DIR || SOAK_MS || MOTION_SELFTEST_OUT || REALPACK_SELFTEST_OUT || UIFIX_SELFTEST_OUT || UIUX2_SELFTEST_OUT || S9_SELFTEST_OUT);
/** P67-S4：离屏 smoke 额外验 home_pet 新指令/状态气泡（不接真实鼠标/桌面）。 */
const MIND_SELFTEST = ARGS.includes('--mind-selftest');
/** P67-S5：离屏 smoke 额外验皮肤后端切换/回退（帧包 ↔ A8 Live2D，不重启）。 */
const SKIN_SELFTEST = ARGS.includes('--skin-selftest');
/** P70-S5：离屏 smoke 额外验混合后端（Live2D 待机 ↔ 帧包动作 ↔ 回 Live2D，脚底/掩膜/表情）。 */
const HYBRID_SELFTEST = ARGS.includes('--hybrid-selftest');
/** Live2D Core：不进 git；只有显式 opt-in 才取（默认走逐帧，不联网）。 */
const LIVE2D_CORE_FILE = path.join(DATA_DIR, 'core', 'live2dcubismcore.min.js');
let live2dCore = { ok: false, source: 'none', bytes: 0, error: '' };
let live2dCoreBusy = false;
/**
 * P67-S5：皮肤包（运行期 `data/pet/skins/<id>/skin.json`，schema 2）。
 * 一套皮肤两个部分：frame（现有 aboutme 帧包；以后可换烘好的帧包）+ live2d（A8 Q 版模型）。
 * 文件缺失是正常状态（用户没装皮肤）：renderer 按旧路径回退，不白屏。
 * `--skin=<id>` 可覆盖（smoke/截图用）；否则读 settings.skin.id。
 */
const SKIN_ARG = (() => {
  const fromArg = String(argValue('skin') || '').trim();
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(fromArg) ? fromArg : '';
})();
function skinIdFromSettingsFile() {
  try {
    const cfg = readJson(SETTINGS_FILE, {}) || {};
    const id = cfg && cfg.skin && typeof cfg.skin === 'object' ? String(cfg.skin.id || '').trim() : '';
    return /^[a-z0-9][a-z0-9-]{0,31}$/.test(id) ? id : 'genzai-v4';
  } catch {
    return 'genzai-v4';
  }
}
// P70-S5 phase 2：请求皮肤（设置/--skin）与实际运行皮肤分开；回退不改写设置。
let REQUESTED_SKIN_ID = SKIN_ARG || skinIdFromSettingsFile();
let SKIN_ID = REQUESTED_SKIN_ID;
let SKIN_DIR = path.join(DATA_DIR, 'skins', SKIN_ID);
const SKIN_MODEL_ROOT = path.join(DATA_DIR, 'models');
let SKIN = { ok: false, id: REQUESTED_SKIN_ID, name: REQUESTED_SKIN_ID, dir: SKIN_DIR, reason: 'unresolved', detail: '', errors: [], actions: {}, expressions: {}, live2d: { ok: false } };
let PACK_DIR = path.join(DATA_DIR, 'packs', 'genzai-v4');
let FRAME_PACK = { ok: false, id: '', reason: 'unresolved', detail: '', dir: PACK_DIR, actions: [] };
// 后续由 refreshFrameDerived() 按当前 SKIN/FRAME_PACK 重算（跨皮肤热切换/回退）。
let FRAME_ACTIONS = new Set();
let ONE_SHOT_SCENES = new Set(['click', 'scared', 'done']);
let POSE_SCENES = Object.freeze({});
let FRAME_EXPRESSIONS = Object.freeze({});
let FRAME_EXPRESSION_HINT = '';
/** 实际皮肤 vs 请求皮肤 / 回退原因（只短 id 与原因码；不进诊断前再脱敏）。 */
let SKIN_RESOLUTION = { requestedId: REQUESTED_SKIN_ID, activeId: '', activeName: '', fallback: false, reason: '', packFallback: false, packFallbackReason: '', at: 0 };
let LAST_REQUESTED_SKIN_KEY = '';
const SKIN_ACTION_KEYS = new Set([
  'idle', 'walk', 'run', 'sit', 'sleep', 'work', 'click', 'pat', 'poke', 'drag',
  'scared', 'done', 'angry', 'shy', 'wave', 'tail', 'tickle', 'hold', 'dizzy', 'startle',
  'selfie', 'peek', 'caught', 'right',
  // P71-S4：pro 飞行 + 闪版动作链动作 id。
  'fly', 'fly-hover', 'eat-rice', 'basin-lift',
]);
const SKIN_EXPRESSION_KEYS = new Set([
  'happy', 'star', 'love', 'question', 'sweat', 'angry', 'sad', 'dizzy', 'shy', 'think', 'sleep',
  // P68-S7：帧包真表情（expr-*）；值与 manifest.expressions 同契约。
  'smile', 'sleepy', 'shocked', 'blush', 'thinking',
  // P71-S4：夸张 8 表情（star 上面已有）。
  'laugh', 'cry', 'rage', 'faint', 'aggrieved', 'speechless', 'soul',
]);

/** 皮肤内相对路径：不许 `..` / 绝对路径 / 盘符 / URL；非法返回 ''。 */
function safeSkinRel(value) {
  const text = String(value ?? '').trim();
  if (!text || text.includes('..') || text.startsWith('/') || text.startsWith('\\') || /^[a-z]:/i.test(text)) return '';
  return /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/.test(text) ? text : '';
}

function skinText(value, max, fallback = '') {
  const text = String(value ?? '').trim();
  return (text || fallback).slice(0, max);
}

/** P70-S5：hybrid 每层对齐（与 lib/pet-config.js normalizeHybridAlign 同口径）。 */
function normalizeHybridAlign(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const number = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : fallback;
  };
  return {
    scale: Math.min(2, Math.max(0.3, number(src.scale, 1))),
    x: Math.min(240, Math.max(-240, number(src.x, 0))),
    y: Math.min(240, Math.max(-240, number(src.y, 0))),
  };
}

/** P70-S5：readSkinPack 的 hybrid 段归一（旧皮肤缺省 = idle→Live2D、其余→帧包）。 */
function normalizeHybridConfig(raw, actions) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const routesSrc = src.actions && typeof src.actions === 'object' ? src.actions : {};
  const routes = {};
  for (const key of Object.keys(actions || {})) {
    const route = String(routesSrc[key] ?? '');
    routes[key] = route === 'live2d' || route === 'frame' ? route : (key === 'idle' ? 'live2d' : 'frame');
  }
  const mode = (value) => (['live2d', 'frame', 'off'].includes(String(value)) ? String(value) : 'live2d');
  const alignSrc = src.align && typeof src.align === 'object' ? src.align : {};
  // P70-S5 phase 2：表情逐项回落（thinking/think 无 exp3 → frame 的 expr-thinking）。
  const exprRoutesSrc = src.expressionRoutes && typeof src.expressionRoutes === 'object' ? src.expressionRoutes : {};
  const expressionRoutes = {};
  for (const key of Object.keys(exprRoutesSrc)) {
    if (!SKIN_EXPRESSION_KEYS.has(key)) continue;
    const route = String(exprRoutesSrc[key] ?? '');
    if (['live2d', 'frame', 'off'].includes(route)) expressionRoutes[key] = route;
  }
  return {
    actions: routes,
    directions: mode(src.directions),
    expressions: mode(src.expressions),
    expressionRoutes,
    mouth: mode(src.mouth),
    align: {
      frame: normalizeHybridAlign(alignSrc.frame),
      live2d: normalizeHybridAlign(alignSrc.live2d),
    },
  };
}

/**
 * 读/校验 skin.json（schema 2）。与宿主 `lib/pet-config.js` 的 normalizeSkinManifest 同契约；
 * 桌宠侧只挑运行要用的字段（帧包目录 / Live2D 模型 URL / 动作表 / 过渡），安全规则自己再查一遍。
 */
function readSkinPack(skinId) {
  const id = /^[a-z0-9][a-z0-9-]{0,31}$/.test(String(skinId || '')) ? String(skinId) : REQUESTED_SKIN_ID;
  const dir = path.join(DATA_DIR, 'skins', id);
  const base = { ok: false, id, dir, reason: '', detail: '', errors: [] };
  const file = path.join(dir, 'skin.json');
  const raw = readJson(file, null);
  if (!raw || typeof raw !== 'object') return { ...base, reason: 'missing-skin', detail: `未找到 ${file}` };
  const errors = [];
  if (Number(raw.schema) !== 2) errors.push(`schema=${raw.schema}`);
  if (String(raw.id || '') !== id) errors.push(`id=${raw.id} 与目录 ${id} 不一致`);
  const backends = raw.backends && typeof raw.backends === 'object' ? raw.backends : {};
  const frameSrc = backends.frame && typeof backends.frame === 'object' ? backends.frame : {};
  const live2dSrc = backends.live2d && typeof backends.live2d === 'object' ? backends.live2d : {};
  let frameDir = '';
  let frameSource = '';
  const framePack = String(frameSrc.pack || '').trim();
  if (/^[a-z0-9][a-z0-9-]{0,31}$/.test(framePack)) {
    frameDir = path.join(DATA_DIR, 'packs', framePack);
    frameSource = 'pack';
  } else {
    const manifestRel = safeSkinRel(frameSrc.manifest);
    if (manifestRel && path.basename(manifestRel) === 'manifest.json') {
      frameDir = path.dirname(path.resolve(dir, manifestRel));
      frameSource = 'skin';
    }
  }
  if (!frameDir) errors.push('backends.frame 需要 pack 或 manifest');
  // P68-S7：Live2D 段可以留空（纯逐帧原创皮肤，不装 A8 模型）。两个后端都空才算非法。
  const modelRel = safeSkinRel(live2dSrc.model3);
  if (modelRel && !/\.model3\.json$/i.test(modelRel)) errors.push('backends.live2d.model3 非法');
  if (!modelRel && !frameDir) errors.push('backends.live2d.model3 或 backends.frame 至少要有一个');
  const modelDir = path.join(SKIN_MODEL_ROOT, id);
  const modelFile = modelRel ? path.resolve(modelDir, modelRel) : '';
  const modelInside = Boolean(modelFile) && modelFile.startsWith(`${modelDir}${path.sep}`);
  const live2dOk = modelInside && fs.existsSync(modelFile);
  const scaleRaw = Number(live2dSrc.scale);
  const modelScale = Number.isFinite(scaleRaw) ? Math.min(2, Math.max(0.3, scaleRaw)) : 1;
  const modelUrl = modelInside
    ? `pet-asset://skin/${encodeURIComponent(id)}/${modelRel.split('/').map((seg) => encodeURIComponent(seg)).join('/')}`
    : '';
  const licenseSrc = raw.license && typeof raw.license === 'object' ? raw.license : {};
  const actionSrc = raw.actions && typeof raw.actions === 'object' ? raw.actions : {};
  const actions = {};
  for (const key of Object.keys(actionSrc)) {
    if (!SKIN_ACTION_KEYS.has(key)) continue;
    const value = actionSrc[key] && typeof actionSrc[key] === 'object' ? actionSrc[key] : {};
    const frame = skinText(value.frame, 32, '');
    const live2d = skinText(value.live2d, 48, '');
    if (frame || live2d) actions[key] = { frame, live2d };
  }
  if (!actions.idle) errors.push('actions.idle 缺失');
  const expressionSrc = raw.expressions && typeof raw.expressions === 'object' ? raw.expressions : {};
  const expressions = {};
  for (const key of Object.keys(expressionSrc)) {
    if (!SKIN_EXPRESSION_KEYS.has(key)) continue;
    const name = skinText(expressionSrc[key], 48, '');
    if (name) expressions[key] = name;
  }
  const transitionSrc = raw.transition && typeof raw.transition === 'object' ? raw.transition : {};
  const transitionMs = Number.isFinite(Number(transitionSrc.ms)) ? Math.round(Math.min(1000, Math.max(0, Number(transitionSrc.ms)))) : 200;
  const hybrid = normalizeHybridConfig(raw.hybrid, actions);
  return {
    ok: errors.length === 0,
    id,
    name: skinText(raw.name, 60, id),
    // P71-S5：皮肤可声明自己属于哪副形态（"form":"pro"|"flash"）；缺省空 = 由后端解析。
    formHint: ['flash', 'pro'].includes(String(raw.form || raw.role || '').toLowerCase())
      ? String(raw.form || raw.role).toLowerCase() : '',
    version: skinText(raw.version, 20, '1.0.0'),
    dir,
    reason: errors.length ? 'bad-skin' : '',
    detail: errors.join('; ').slice(0, 160),
    errors,
    license: {
      name: skinText(licenseSrc.name, 60, ''),
      commercialUse: licenseSrc.commercialUse === true,
      attribution: skinText(licenseSrc.attribution, 240, ''),
      sources: Array.isArray(licenseSrc.sources)
        ? licenseSrc.sources.map((item) => String(item ?? '').trim()).filter((item) => /^https?:\/\//i.test(item)).slice(0, 8)
        : [],
    },
    frameDir,
    frameSource,
    framePack,
    actions,
    expressions,
    transition: { ms: transitionMs, style: String(transitionSrc.style) === 'none' ? 'none' : 'fade' },
    fallback: ['frame', 'live2d'].includes(String(raw.fallback)) ? String(raw.fallback) : 'frame',
    live2d: { model3: modelRel, file: modelInside ? modelFile : '', url: modelUrl, ok: live2dOk, scale: modelScale },
    // P70-S5：混合路由/方向/表情/口型/对齐（旧皮肤没有也归一成默认值）。
    hybrid,
  };
}
/** P66-S3.5：逐帧包目录（data/ 下，不进 git）；`--pack-dir` 可覆盖（smoke 用）。 */
const PACK_DIR_ARG = (() => {
  const value = String(argValue('pack-dir') || '').trim();
  return value ? path.resolve(value) : '';
})();
const PACK_URL = 'pet-pack://pack/';
let coreRequests = 0;
let packRequests = 0;

// ── P66-S4：眼睛（前台/截图/本机打码）────────────────────────────────────
// helper 只读前台标题+进程名；测试用 --foreground-fixture 直接读 JSON，
// 不跑 PowerShell、不读真实前台。--capture-fixture 用本地假图冒充屏幕，
// 保证 smoke 不截用户真实桌面。
const FOREGROUND_HELPER = argValue('foreground-helper')
  || process.env.GENZAI_PET_FOREGROUND_HELPER
  || path.join(APP_DIR, 'scripts', 'foreground.ps1');
const FOREGROUND_FIXTURE = argValue('foreground-fixture');
const CAPTURE_FIXTURE = argValue('capture-fixture');
const DESKTOP_INTERVAL_OVERRIDE = Math.max(0, Number(argValue('desktop-interval')) || 0);
const DESKTOP = desktop.createDesktopService({
  helperPath: FOREGROUND_HELPER,
  fixtureFile: FOREGROUND_FIXTURE,
  captureFixture: CAPTURE_FIXTURE,
  tempDir: TEMP_DIR,
  log: (message) => log(`[eyes] ${message}`),
});

// ── 内置占位基线（P72-S9：旧第三方 whale-maid 已归档）──────────────────────
// MODEL 仅作旧的 mesh 内置基线读取；placeholder 不是 mesh，因此 MODEL=null，由当前皮肤(genzai-v4)与 placeholder 承接，
// rendererModel 仍会下发占位基线尺寸/空 manifest，renderer 按皮肤后端或占位小鱼渲染，不白屏。
const MODEL_ID = 'placeholder';
const MODEL_DIR = path.join(APP_DIR, 'assets', 'models', MODEL_ID);
const MODEL_BASE = `${path.relative(path.join(HERE, 'renderer'), MODEL_DIR).split(path.sep).join('/')}/`;
const FALLBACK_CANVAS = { w: 240, h: 335 };

function readModel() {
  try {
    const manifest = readJson(path.join(MODEL_DIR, 'manifest.json'), null);
    if (!manifest || manifest.schema !== 1 || manifest.backend !== 'mesh') return null;
    const art = manifest.art && typeof manifest.art === 'object' ? manifest.art : {};
    const canvas = art.canvas && typeof art.canvas === 'object' ? art.canvas : FALLBACK_CANVAS;
    const rigFile = String(manifest.rig || 'puppet.json');
    const overrideFile = String((manifest.model && manifest.model.rigOverrides) || 'rig.overrides.json');
    const rig = readJson(path.join(MODEL_DIR, rigFile), null);
    if (!rig || !Array.isArray(rig.influences)) return null;
    const overrides = readJson(path.join(MODEL_DIR, overrideFile), { influences: [] }) || { influences: [] };
    for (const key of ['sprite', 'blink']) {
      const file = String(art[key] || (manifest.model && manifest.model[key]) || '');
      if (!file) return null;
      if (!fs.existsSync(path.join(MODEL_DIR, file))) return null;
    }
    return {
      id: String(manifest.id || MODEL_ID),
      name: String(manifest.name || 'Q 版大肥鱼'),
      backend: String(manifest.backend || 'mesh'),
      width: Math.round(Number(canvas.w) || FALLBACK_CANVAS.w),
      height: Math.round(Number(canvas.h) || FALLBACK_CANVAS.h),
      manifest,
      rig,
      rigOverrides: overrides,
      assetBase: MODEL_BASE,
    };
  } catch (error) {
    log(`读内置模型失败：${String(error?.message ?? error)}`);
    return null;
  }
}

/**
 * P66-S3.5：读逐帧包（当前 pro：data/pet/packs/genzai-v4/manifest.json + 透明 WebM/PNG 帧素材）。
 * 不合法/缺文件就明确返回 ok:false；renderer 自动回 mesh/占位，不白屏。
 * 帧包不进 git/发布包，缺失是正常状态，不当异常抛。
 */
function readFramePack(packDir) {
  const baseDir = String(packDir || PACK_DIR);
  const failure = (reason, detail) => ({
    ok: false,
    id: '',
    reason,
    detail: String(detail || '').slice(0, 160),
    dir: baseDir,
  });
  try {
    const manifest = readJson(path.join(baseDir, 'manifest.json'), null);
    if (!manifest || typeof manifest !== 'object') return failure('missing-manifest', '未找到 manifest.json');
    if (Number(manifest.schema) !== 1) return failure('bad-schema', `schema=${manifest.schema}`);
    const rawActions = Array.isArray(manifest.actions) ? manifest.actions : [];
    if (!rawActions.length) return failure('no-actions', 'actions 为空');
    const ids = new Set();
    const actions = [];
    let totalBytes = 0;
    for (const item of rawActions) {
      const id = String(item?.id || '');
      const file = String(item?.file || '');
      if (!/^[a-z][a-z0-9-]{0,23}$/.test(id)) return failure('bad-action-id', id || '（空）');
      if (ids.has(id)) return failure('duplicate-action', id);
      if (!/^[A-Za-z0-9._/-]{1,120}$/.test(file) || file.includes('..') || path.isAbsolute(file)) {
        return failure('bad-file', `${id}:${file}`);
      }
      if (!/\.webm$/i.test(file)) return failure('not-webm', `${id}:${file}`);
      const absolute = path.resolve(baseDir, file);
      if (!absolute.startsWith(`${baseDir}${path.sep}`)) return failure('outside-pack', file);
      let stat = null;
      try { stat = fs.statSync(absolute); } catch { return failure('missing-file', file); }
      if (!stat.isFile() || stat.size < 1024) return failure('bad-file-size', file);
      ids.add(id);
      actions.push({
        id,
        file,
        label: String(item?.label || id).slice(0, 24),
        loop: item?.loop === true,
        oneShot: item?.oneShot === true,
        crop: item?.crop && typeof item.crop === 'object' ? item.crop : null,
        bytes: stat.size,
      });
      totalBytes += stat.size;
    }
    if (!ids.has('idle')) return failure('no-idle', '缺少 idle.webm');
    return {
      ok: true,
    id: String(manifest.id || 'genzai-v4').slice(0, 32),
    name: String(manifest.name || 'genzai-v4-pets').slice(0, 60),
      dir: baseDir,
      baseUrl: PACK_URL,
      manifest,
      actions,
      totalBytes,
      license: manifest.license && typeof manifest.license === 'object' ? manifest.license : null,
      source: manifest.source && typeof manifest.source === 'object' ? manifest.source : null,
    };
  } catch (error) {
    return failure('read-error', String(error?.message ?? error));
  }
}

const MODEL = readModel();
// P72-S9：旧 aboutme / genzai-whale / ds-whale-girl 回退已归档；当前唯一保留人形 pro = genzai-v4。
// 请求皮肤/帧包缺失时只回落到当前 pro(genzai-v4) 或 renderer placeholder，不再回旧包。
const SAFE_PRO_SKIN_ID = 'genzai-v4';

/** P72-S9：皮肤候选顺序（只请求皮肤自身；旧 genzai-whale/aboutme 不再在链里）。 */
function skinCandidateIds(requestedId) {
  return runtimeFallback.skinFallbackOrder(requestedId);
}

/** 读一个已装皮肤候选；只有至少一层真实可用才算可用（不再用旧 aboutme 帧包冒充自己）。 */
function readSkinCandidate(id) {
  const skin = readSkinPack(id);
  if (!skin.ok) return { ok: false, id, skin, reason: skin.reason || 'bad-skin' };
  const framePack = skin.frameDir ? readFramePack(skin.frameDir) : null;
  const frameOk = Boolean(framePack && framePack.ok);
  const liveOk = Boolean(skin.live2d && skin.live2d.ok);
  if (!frameOk && !liveOk) return { ok: false, id, skin, framePack, reason: 'no-backend' };
  const declaresLive2d = Boolean(skin.live2d && skin.live2d.model3);
  const reason = frameOk
    ? (liveOk ? '' : (declaresLive2d ? 'live2d-model-missing' : ''))
    : 'frame-pack-missing';
  return { ok: true, id, skin, framePack, frameOk, liveOk, reason };
}

function applySkinCandidate(candidate, requestedId, reason) {
  SKIN = candidate.skin || SKIN;
  SKIN_ID = candidate.id;
  SKIN_DIR = candidate.skin && candidate.skin.dir ? candidate.skin.dir : path.join(DATA_DIR, 'skins', candidate.id);
  PACK_DIR = candidate.framePack && candidate.framePack.dir
    ? candidate.framePack.dir
    : ((candidate.skin && candidate.skin.frameDir) || path.join(DATA_DIR, 'packs', SAFE_PRO_SKIN_ID));
  FRAME_PACK = candidate.framePack || { ok: false, id: '', reason: 'missing-manifest', detail: '', dir: PACK_DIR, actions: [] };
  SKIN_RESOLUTION = {
    requestedId: String(requestedId || ''),
    activeId: String(candidate.id || ''),
    activeName: candidate.skin && candidate.skin.name ? candidate.skin.name : String(candidate.id || ''),
    fallback: Boolean(requestedId && candidate.id !== requestedId),
    reason: String(reason || ''),
    packFallback: Boolean(FRAME_PACK.fallbackFrom),
    packFallbackReason: FRAME_PACK.fallbackFrom ? String(FRAME_PACK.fallbackReason || '') : '',
    at: Date.now(),
  };
  if (typeof refreshFrameDerived === 'function') refreshFrameDerived();
}

/**
 * P72-S9：按请求皮肤解析实际运行皮肤/帧包。
 * - 不改写 settings.skin.id；实际与请求差异在 SKIN_RESOLUTION/诊断里；
 * - `--pack-dir`（smoke）显式覆盖时只读该目录；失败不套旧 aboutme；
 * - 链只含请求皮肤自身；旧皮肤请求（ds-whale-girl 等）或请求不可用 → 回落当前安全 pro genzai-v4；
 *   genzai-v4 也不可用 → 保留失败上下文，renderer 走 placeholder 占位（不白屏）。
 */
function resolveSkinContext(requestedId, options) {
  const requested = /^[a-z0-9][a-z0-9-]{0,31}$/.test(String(requestedId || '')) ? String(requestedId) : REQUESTED_SKIN_ID;
  REQUESTED_SKIN_ID = requested;
  if (PACK_DIR_ARG) {
    const skin = readSkinPack(requested);
    const primary = readFramePack(PACK_DIR_ARG);
    applySkinCandidate({ id: requested, skin, framePack: primary, frameOk: primary.ok, liveOk: Boolean(skin.ok && skin.live2d && skin.live2d.ok) }, requested, primary.ok ? '' : 'frame-pack-missing');
    return SKIN_RESOLUTION;
  }
  let lastReason = '';
  let lastSkin = null;
  for (const id of skinCandidateIds(requested)) {
    const candidate = readSkinCandidate(id);
    if (candidate.ok) {
      const reason = candidate.id === requested ? (candidate.reason || '') : `fallback-${lastReason || 'unavailable'}`;
      applySkinCandidate(candidate, requested, reason);
      return SKIN_RESOLUTION;
    }
    lastReason = candidate.reason || 'unavailable';
    lastSkin = candidate.skin || lastSkin;
  }
  // 旧皮肤/请求皮肤不可用 → 当前安全 pro genzai-v4（只回落当前保留 pro，不再回 aboutme/旧鲸鱼）。
  if (requested !== SAFE_PRO_SKIN_ID) {
    const safe = readSkinCandidate(SAFE_PRO_SKIN_ID);
    if (safe.ok) {
      applySkinCandidate({ ...safe, id: SAFE_PRO_SKIN_ID }, requested, `fallback-${lastReason || 'unavailable'}`);
      return SKIN_RESOLUTION;
    }
  }
  // 全部不可用：保留请求皮肤上下文（若 skin.json 合法）并把失败原因交回 renderer/placeholder 占位（不白屏）。
  const skin = lastSkin && lastSkin.ok ? lastSkin : readSkinPack(requested);
  applySkinCandidate({
    id: requested,
    skin,
    framePack: { ok: false, id: '', reason: 'no-backend', detail: '请求皮肤不可用；旧回退已归档，renderer 使用 placeholder', dir: path.join(DATA_DIR, 'packs', requested), actions: [], fallbackFrom: '', fallbackReason: '' },
    frameOk: false,
    liveOk: false,
  }, requested, `fallback-${lastReason || 'unavailable'}`);
  return SKIN_RESOLUTION;
}

/** P72-S9：运行中失败不再跨到旧皮肤（genzai-whale/aboutme 已归档）；同皮肤内换后端或 placeholder 由 renderer/诊断承接。 */
function nextSkinCandidateAfter(activeId) {
  return null;
}

resolveSkinContext(REQUESTED_SKIN_ID);
try {
  const diskCfg = readJson(SETTINGS_FILE, {}) || {};
  const diskSkin = diskCfg.skin && typeof diskCfg.skin === 'object' ? diskCfg.skin : {};
  const diskBackend = ['auto', 'frame', 'live2d', 'hybrid'].includes(String(diskSkin.backend)) ? String(diskSkin.backend) : 'auto';
  LAST_REQUESTED_SKIN_KEY = `${requestedSkinIdForSettings(diskCfg)}|${diskBackend}`;
} catch {}
// 逻辑画布 240×335 + 周围留白（拖动/形变/命中缓冲），与 S1 的 300×340 窗口一致。
const WINDOW = {
  width: Math.max(240, Math.round((MODEL ? MODEL.width : FALLBACK_CANVAS.w) * 1.25)),
  height: Math.max(335, Math.round((MODEL ? MODEL.height : FALLBACK_CANVAS.h) + 5)),
};
const HOST_API_SUFFIX = '/pet-api';
// ── P71-S5：形态上下文（pro = 用户当前皮肤/后端解析；flash = 自动解析的 Q 版帧包形态）──
// 同一时刻只有一份「活动上下文」放在 SKIN/FRAME_PACK 等旧全局里（老代码不改），切换形态时整体换入换出。
let PRO_CONTEXT = null;
let FLASH_CONTEXT = null;
let ACTIVE_CONTEXT = null;
let FLASH_BROKEN_AT = 0;
let skinForm = 'pro';
let flashSwitchAt = 0;
const formCtl = formManager.createFormManager({
  current: 'pro',
  flashAvailable: false,
  log: (message) => log(`[form] ${message}`),
});
// P66-S5：菜单窗截图证据（hidden smoke 用；不传就不跑）。
menuShotsDir = String(argValue('menu-shots-dir') || '');
// P68-B1：气泡自适应/位置/尾巴离屏自检（smoke --bubble-fit 用；不传就不跑）。
const BUBBLE_FIT_DIR = String(argValue('bubble-fit-dir') || '');

let characterWindow = null;
let bubbleWindow = null;
let menuWindow = null;
let tray = null;
let pollTimer = null;
let pollBackoff = 1000;
let stateTimer = null;
let lastPhaseRevision = -1;
let lastPushedPhase = '';
let dragOffset = null;
let dragging = false;
let forceThrough = false;
let inputState = false;
let inputPollTimer = null;
let lastPetState = { phase: 'starting', running: false };
// P71-S6：宿主 /state 的 petState.inner（只读心情；只存 mood + 白名单反应提示）。
let innerMoodState = null;
// P71-S7：宿主 /state 的 petState.autonomy（只读相位；好奇/生活；只存白名单名字）。
let petAutonomyState = { curious: 'idle', life: 'idle' };
let rendererReady = false;
let rendererBackend = '';
let lastRendererStats = null;
let lastFrameReport = null;
// P70-S7：运行中失败/回退诊断（只事件码/层/动作/原因；环形缓冲有上限，页面经 /pet/status 读）。
let runtimeLastFailure = null;
let runtimeLastFallback = null;
let runtimeFallbackCount = 0;
let runtimeRecoveryAt = 0;
let runtimeDiagTimer = null;
let characterRendererReloads = [];
let shotTimer = null;
// P66-S4（眼睛）：前台轮询/截图请求/全屏/锁屏状态；设置从宿主 /state 的 desktop 段同步。
// 注意：这里不能调用 loadSettings()——DEFAULT_SETTINGS 还在下面的 TDZ 里；whenReady 再读。
let eyesSettings = desktop.normalizeEyes({});
let desktopTimer = null;
let foregroundBusy = false;
let foregroundFirstRun = null;
let lastForegroundKey = '';
let lastForegroundSummary = null;
let lastForegroundSince = 0;
let lastDesktopCheckedAt = 0;
let desktopFullscreen = false;
let desktopLocked = false;
let desktopFocus = false;
/** P67-S3-hotfix：宿主是否 ack 过一份完整前台摘要；没 ack 过就继续补 full，不能只发心跳。 */
let foregroundSynced = false;
let hiddenByFullscreen = false;
let userHidden = false;
// P68-S2：形态（human/whale）。form 写 state.json；鲸鱼位置写 whale:{x,y,displayId}。
let petForm = 'human';
let humanRestorePoint = null;
let lastStartupWhale = null;
/**
 * P71-S12：启动早期窗口还没按形态落地时（refreshHostSettings 可能比 did-finish-load 先到），
 * 尺寸重排不能按窗口的临时位置回写 state（会覆盖 state.whale 的保存位置 → 隐藏态重启回不到原位）。
 * applyStartupForm 落地后置 true。
 */
let formPlacementReady = false;
let handledShotRequest = '';
let handledForceSeq = 0;
let shotBusy = false;
let lastDesktopError = '';
// P66-S6：主循环指令（说话/动作/安静/偷看）与本地安静截止时间。
let lastDirectiveId = 0;
// P68-S7：最近一条指令回执（离屏自检断言 expression/talk 用；不落盘、不含用户内容）。
let lastDirectiveAck = null;
let quietUntil = 0;
let actResetTimer = null;
let peekTimers = [];
// P67-S4：跟随鼠标 / 状态气泡（只文字/相位，不挡菜单）。
let followTimer = null;
let followUntil = 0;
let statusBubbleTimer = null;
let statusBubbleCurrent = null;
let lastStatusBubbleRevision = -1;
let statusBubbleShowCount = 0;
// P67-S4-hotfix：显式动作 override / 状态气泡去重 / 最近主循环指令。
let sceneOverrideUntil = 0;
let sceneOverrideReason = '';
let sceneRetriggerTimer = null;
let lastDirectiveAt = 0;
// P71-S4 R16：正在跑的动作链（纯逻辑解释器 chain-core.js + 接线器 chain-runner.js；这里只放主进程侧定时器）。
let actionChain = null;
let actionChainTimer = null;
// P72-S2：动作图运行时（新调度真源）+ 运行包 + 特性开关状态。
let motionRuntime = null;
let motionTimer = null;
let motionPackState = null;
let motionGraphInfo = { enabled: false, reason: 'init', packDir: '', packId: '', rev: '', degraded: false, removed: null, createdAt: 0 };
let motionCfg = { enabled: true, auto: false, pack: '' };
let motionAutoOverride = null;
let motionReturnTo = null;
let motionReturnReason = '';
let motionHostTags = [];
let motionEmitting = false;
let motionLegacySceneSeen = '';
let motionLastBlocked = '';
let motionLastProAction = null;
let motionLastError = '';
let motionTestBlocked = ''; // 只给隔离自检模拟闸门（真实运行永远空串）
let motionGestureYieldUntil = 0;
let motionTestReducedMotion = null; // 只给隔离自检模拟系统「减少动态效果」（null=跟随系统）
let motionTestMood = null; // 只给隔离自检注入只读 mood 快照（null=用真实 innerMoodState.tempo；真实运行永远 null）
let motionTestConfirmLog = []; // 只给隔离自检观察渲染层确认（pet:motion-event）是否到达；不影响真实逻辑
let motionSessionSeedValue = ''; // P72 动态时长：每进程 session seed（只在内存，不写盘）
// P72-S2 后续：act/pose 旧动作名走动作图后的 seconds 计时（到点回 idle；不无限停住）。
let motionActEndTimer = null;
let motionActEndSeq = 0;
// 只给隔离自检验收入口注入电脑权限宿主回包（真实运行 null；不影响真实路径）。
let computerTestHostPost = null;
let menuLastToast = null; // 只读诊断：最近一次菜单 toast 文本（真实运行只写不用）
let latestHostPhase = null;
let pendingHostPhase = null;
const statusBubbleGate = createStatusBubbleGate();
let selfieSeq = 0;

// ── P67-S1：地面/脚底/位置（R1）────────────────────────────────────────────
// 她站在底部任务栏上沿（自动隐藏时踩屏幕底边），也能站到当前前台窗口上沿；
// 位置统一按“内容区左上角”算，脚底 = groundY。feetOffset 由帧包 manifest 的
// ground.feetOffset 或 renderer 回传的 alpha 掩膜量出来（旧包按窗口底边兜底）。
let groundState = {
  mode: 'taskbar',
  kind: '',
  displayId: '',
  feetOffset: WINDOW.height,
  feetSource: 'window-bottom',
};
let appliedGround = null;
let feetMeasurement = null;
let sizeGuardUntil = 0;
let lastSizeCheckAt = 0;
let sizeGuardAttempts = 0;
let sizeGuardResetAt = 0;
// R2：主进程移动循环（30–60ms tick；限速/缓动/到点停；拖拽/菜单/全屏/锁屏打断）。
let motion = null;
let moveTimer = null;
let motionSeq = 0;
let lastMotionSaveAt = 0;
// P71-S5 R21：2D 飞行/悬浮位移（与地面走路循环分开；都由 movementBlockedReason 互锁）。
let flight = null;
let flightTimer = null;
let flightSeq = 0;
/** 非落点飞行结束后的悬停位置（不在地面时记录；行为循环让位，拖拽/菜单/指令可落回地面）。 */
let airborne = null;
// R3：自主行为（10–20 分钟溜达/凑近鼠标/爬前台窗口/回地面）；纯逻辑在 behavior.js。
let behaviorCtl = null;
let behaviorTimer = null;
let behaviorSettingsJson = '';
let lastBehaviorPlan = null;
// R4：测试用假屏（离屏坐标），只让地面/移动自检用；正常桌面永远 null。
let groundOverrideDisplays = null;
let groundOverridePrimaryId = '';

function log(message) {
  console.log(`[pet-app] ${message}`);
}

function readJson(file, fallback = null) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (error) {
    log(`写 ${path.basename(file)} 失败：${String(error?.message ?? error)}`);
    return false;
  }
}

// ── Live2D VENDOR / CORE（P66-S3）──────────────────────────────────────────
// 只读本地模型 + 本地 Core；renderer 不拿 token、不联网。CSP 只放行两个自定义协议。
function mimeFor(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') return 'application/json';
  if (ext === '.moc3') return 'application/octet-stream';
  if (ext === '.png') return 'image/png';
  if (ext === '.js') return 'text/javascript';
  if (ext === '.motion3') return 'application/octet-stream';
  if (ext === '.physics3' || ext === '.cdi3') return 'application/json';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.txt') return 'text/plain';
  return 'application/octet-stream';
}

/** P70-S6：隐藏形态水彩鲸运行期素材（data/pet/whale/，不进 git）的只读白名单。 */
const WHALE_ASSET_FILES = new Set(['whale.png', 'whale-blink.png', 'whale.json', 'style.txt']);

function localFileResponse(file) {
  try {
    const data = fs.readFileSync(file);
    return new Response(data, {
      status: 200,
      headers: {
        'content-type': mimeFor(file),
        'content-length': String(data.length),
        'cache-control': 'no-store',
        // 自定义协议在 file:// 页面里是跨源；pixi 读贴图/JSON 需要这个（只服务本地模型/Core）。
        'access-control-allow-origin': '*',
      },
    });
  } catch {
    return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
  }
}

function installAssetProtocols() {
  protocol.handle('pet-core', (request) => {
    coreRequests += 1;
    try {
      const url = new URL(request.url);
      if (url.host !== 'core' || url.pathname !== '/live2dcubismcore.min.js') {
        return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
      }
      if (!live2dCore.ok) return new Response('core unavailable', { status: 404, headers: { 'content-type': 'text/plain' } });
      return localFileResponse(LIVE2D_CORE_FILE);
    } catch {
      return new Response('bad request', { status: 400, headers: { 'content-type': 'text/plain' } });
    }
  });
  protocol.handle('pet-asset', (request) => {
    try {
      const url = new URL(request.url);
      // P67-S5：运行期皮肤模型（data/pet/models/<id>/…）也走这条只读协议；
      // 内置素材仍是 models/，皮肤素材用 skin/，两条都限制在各自根目录内。
      // P70-S6：隐藏形态鲸鱼素材用 whale/ → DATA_DIR/whale，且只放行白名单文件名。
      const root = url.host === 'skin'
        ? path.join(DATA_DIR, 'models')
        : (url.host === 'models'
          ? path.join(APP_DIR, 'assets', 'models')
          : (url.host === 'whale' ? path.join(DATA_DIR, 'whale') : null));
      if (!root) return new Response('not found', { status: 404 });
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!relative || relative.includes('..') || path.isAbsolute(relative)) return new Response('forbidden', { status: 403 });
      if (url.host === 'whale' && !WHALE_ASSET_FILES.has(relative)) return new Response('forbidden', { status: 403 });
      const file = path.resolve(root, relative);
      if (!file.startsWith(`${root}${path.sep}`)) return new Response('forbidden', { status: 403 });
      return localFileResponse(file);
    } catch {
      return new Response('bad request', { status: 400 });
    }
  });
  // P66-S3.5：逐帧包只读协议。目录来自 --data-dir/--pack-dir，只允许 manifest 里列出的文件，
  // 不让 renderer 拿任意本地路径；视频带 CORS 头，canvas 才能读 alpha 算命中掩膜。
  protocol.handle('pet-pack', (request) => {
    packRequests += 1;
    try {
      if (!FRAME_PACK.ok) return new Response('pack unavailable', { status: 404, headers: { 'content-type': 'text/plain' } });
      const url = new URL(request.url);
      if (url.host !== 'pack') return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!relative || relative.includes('..') || path.isAbsolute(relative)) {
        return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      }
      const allowed = new Set(FRAME_PACK.actions.map((item) => item.file.replace(/\\/g, '/')));
      allowed.add('manifest.json');
      allowed.add('SOURCE.txt');
      if (!allowed.has(relative)) return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      const packDir = FRAME_PACK.dir || PACK_DIR;
      const file = path.resolve(packDir, relative);
      if (!file.startsWith(`${packDir}${path.sep}`)) {
        return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      }
      return localFileResponse(file);
    } catch {
      return new Response('bad request', { status: 400, headers: { 'content-type': 'text/plain' } });
    }
  });
  // P72-S2：动作图运行包只读协议。只放行 motion-graph.json 与当前包图里列出的素材（相对路径白名单），
  // 不允许 renderer 借它读任意本地文件；换包/剪掉坏条目不改变这里已登记的只读集合。
  protocol.handle('pet-motion', (request) => {
    try {
      const state = motionPackState;
      if (!state || state.ok !== true) return new Response('motion pack unavailable', { status: 404, headers: { 'content-type': 'text/plain' } });
      const url = new URL(request.url);
      if (url.host !== 'pack') return new Response('not found', { status: 404, headers: { 'content-type': 'text/plain' } });
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      if (!relative || relative.includes('..') || relative.includes('\\') || path.isAbsolute(relative)) {
        return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      }
      const allowed = relative === 'motion-graph.json' || (state.assetSet && state.assetSet.has(relative));
      if (!allowed) return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      const root = path.resolve(state.dir);
      const file = path.resolve(root, relative);
      if (!file.startsWith(`${root}${path.sep}`)) return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/plain' } });
      return localFileResponse(file);
    } catch {
      return new Response('bad request', { status: 400, headers: { 'content-type': 'text/plain' } });
    }
  });
}

function coreStatOk() {
  try {
    return fs.statSync(LIVE2D_CORE_FILE).size >= LIVE2D_CORE_MIN_BYTES;
  } catch {
    return false;
  }
}

function writeCoreBuffer(buffer, source) {
  fs.mkdirSync(path.dirname(LIVE2D_CORE_FILE), { recursive: true });
  const tmp = `${LIVE2D_CORE_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, buffer, { mode: 0o644 });
  fs.renameSync(tmp, LIVE2D_CORE_FILE);
  live2dCore = { ok: true, source, bytes: buffer.length, error: '' };
  log(`Live2D Core 就绪（${source}，${buffer.length} B）；Live2D 主渲染可用`);
  return live2dCore;
}

/**
 * Live2D 是否显式启用：默认逐帧，不主动下载 Core；只有 --live2d / 环境变量 /
 * settings.renderer.live2d=true / P67-S5 settings.skin.backend='live2d' 才进入可选 Live2D 路径。
 */
function live2dOptIn() {
  if (ARGS.includes('--live2d')) return true;
  if (process.env.GENZAI_PET_LIVE2D === '1') return true;
  try {
    const cfg = loadSettings();
    const backend = cfg.skin && String(cfg.skin.backend || '');
    if (backend === 'live2d' || backend === 'hybrid') return true;
    return Boolean(cfg.renderer && cfg.renderer.live2d === true);
  } catch {
    return false;
  }
}

/**
 * 首次运行取 Cubism Core：优先本机/环境变量，其次官方直链；拿不到就明确降级 mesh。
 * 不把 Core 文件写进仓库/日志（只记来源与体积）。
 */
async function ensureLive2DCore() {
  if (coreStatOk()) {
    const bytes = fs.statSync(LIVE2D_CORE_FILE).size;
    live2dCore = { ok: true, source: 'local', bytes, error: '' };
    log(`Live2D Core 使用本机缓存（${bytes} B）`);
    return live2dCore;
  }
  const override = String(argValue('cubism-core') || process.env.GENZAI_CUBISM_CORE || '').trim();
  if (override) {
    try {
      const buffer = fs.readFileSync(override);
      if (buffer.length >= LIVE2D_CORE_MIN_BYTES && buffer.toString('utf8', 0, 400).includes('Live2D Cubism Core')) {
        return writeCoreBuffer(buffer, 'local-override');
      }
    } catch (error) {
      log(`读取本机 Core 失败：${String(error?.message ?? error)}`);
    }
  }
  try {
    log('Live2D Core 未缓存，从官方 CDN 获取…');
    const res = await fetch(LIVE2D_CORE_URL, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length < LIVE2D_CORE_MIN_BYTES || !buffer.toString('utf8', 0, 400).includes('Live2D Cubism Core')) {
      throw new Error('下载内容不像 Cubism Core');
    }
    return writeCoreBuffer(buffer, 'official-cdn');
  } catch (error) {
    live2dCore = { ok: false, source: 'none', bytes: 0, error: String(error?.message ?? error).slice(0, 160) };
    log(`Live2D Core 获取失败，降级 mesh：${live2dCore.error}`);
    return live2dCore;
  }
}

const DEFAULT_SETTINGS = {
  enabled: true,
  scale: 0.9,
  // P71-S5：三形态各自大小（pro 缺省沿用旧 scale 0.9；flash/ whale 1.0；范围 30%–300%）。
  formSizes: { pro: 0.9, flash: 1.0, whale: 1.0 },
  // P77-FIX2：形态选择（auto=现有自动语义；pro/flash=主人手动锁定单一形态）。
  formMode: 'auto',
  opacity: 1,
  alwaysOnTop: true,
  clickThrough: true,
  // S3.5：默认逐帧；Live2D 只有显式 opt-in（--live2d / GENZAI_PET_LIVE2D=1 / 这里 true）。
  renderer: { backend: 'frame', live2d: false },
  // S5：功能键/安静/主动/打码（宿主 JSON 是唯一真源；这里只给缺文件时的默认值）。
  // P67-S2：默认改成“右键连点两下开菜单”；旧 double/both/hotkey 兼容。
  menu: { activation: 'right-double', hotkey: menuCore.HOTKEY, tooltips: true },
  quiet: { enabled: true, from: '23:00', to: '08:00' },
  // P71-S6：宿主 JSON 是唯一真源；缺文件时默认与宿主一致（主动开口默认开，可关）。
  talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true },
  autonomy: {
    enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true,
    drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: true, innerMood: true,
  },
  // P71-S6：关心/记得事节奏（分钟；宿主 JSON 的 companion 段是唯一真源，这里只做缺文件 fallback）。
  companion: {
    drinkAfterMinutes: 90, eyeAfterMinutes: 60, careRepeatMinutes: 60, lateNightBeforeMinutes: 60,
    rememberIdleMinutes: 120, rememberMinGapMinutes: 180, rememberMaxPerDay: 2,
    moodMinGapMinutes: 10, moodRetryMinutes: 30,
  },
  interaction: {
    gaze: true, proximity: true, startle: true, approach: true,
    reactions: { pat: true, poke: true, tickle: true, tail: true, hold: true, dizzy: true },
  },
  eyes: { mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true } },
  model: { id: 'genzai-v4', backend: 'frame' },
  // P72-S2：统一动作图（新调度真源）。enabled=true 但只有装上合规运行包才会启用；没包/坏包完全走旧路径。
  // auto 默认 false：本地自动调度必须由宿主设置/自主开关显式打开。
  // 动态时长 tempo 默认启用（缺省 undefined 视为 true；宿主 pet-config 归一补 tempo:true，可被 settings.motionGraph.tempo=false 或 --motion-tempo-off / GENZAI_PET_MOTION_TEMPO=0 关闭）。
  motionGraph: { enabled: true, pack: '', auto: false },
};

let legacyActivationWarned = false;

/**
 * P67-S2：DSH 进程没重启时，宿主可能仍按旧版本回 `settings.version=1 + menu.activation='double'`。
 * 桌宠先在内存按新默认 right-double 处理（不改文件；文件迁移归宿主 pet-config，重启 DSH 后一次完成），
 * 这样 S2 末“只重启桌宠”就能用右键连点两下开菜单。
 */
function normalizeLegacySettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const version = Number(src.version);
  const menu = src.menu && typeof src.menu === 'object' ? src.menu : {};
  const legacy = (!Number.isFinite(version) || version < 2) && String(menu.activation) === 'double';
  if (!legacy) return src;
  if (!legacyActivationWarned) {
    legacyActivationWarned = true;
    log('旧设置 v1/double：桌宠内存按 right-double 处理；DSH 重启后宿主会一次性迁移文件');
  }
  return { ...src, version: 2, menu: { ...menu, activation: 'right-double' } };
}

function loadSettings() {
  const raw = readJson(SETTINGS_FILE, {}) || {};
  const merged = normalizeLegacySettings({ ...DEFAULT_SETTINGS, ...raw });
  // 旧 settings.scale 迁移到 pro 大小（按原始 raw 判断，避免被 DEFAULT_SETTINGS.formSizes 抢先）。
  const sizes = formGeometry.resolveFormSizes(raw);
  return { ...merged, formSizes: sizes };
}

function readState() {
  const raw = readJson(STATE_FILE, {}) || {};
  return raw && typeof raw === 'object' ? raw : {};
}

function saveState(patch) {
  return writeJsonAtomic(STATE_FILE, { ...readState(), ...patch, updatedAt: new Date().toISOString() });
}

function primaryWorkArea() {
  return screen.getPrimaryDisplay().workArea;
}

function electronDisplaysFull() {
  const primaryId = String(screen.getPrimaryDisplay().id);
  return screen.getAllDisplays().map((display) => ({
    id: String(display.id),
    bounds: display.bounds,
    workArea: display.workArea,
    scaleFactor: display.scaleFactor,
    primary: String(display.id) === primaryId,
  }));
}

/** 正常用真实屏幕；R4 地面自检时用离屏假屏（测试窗不占用户桌面）。 */
function activeDisplays() {
  return groundOverrideDisplays || electronDisplaysFull();
}

function activePrimaryId() {
  return groundOverridePrimaryId || String(screen.getPrimaryDisplay().id);
}

function contentSizeNow() {
  if (!characterWindow || characterWindow.isDestroyed()) {
    const want = targetWindowSize();
    return { width: want.width, height: want.height };
  }
  try {
    const [width, height] = characterWindow.getContentSize();
    if (width > 0 && height > 0) return { width, height };
  } catch {}
  const want = targetWindowSize();
  return { width: want.width, height: want.height };
}

function contentBoundsNow() {
  if (!characterWindow || characterWindow.isDestroyed()) return null;
  try {
    const b = typeof characterWindow.getContentBounds === 'function'
      ? characterWindow.getContentBounds()
      : characterWindow.getBounds();
    return { x: b.x, y: b.y, width: b.width, height: b.height };
  } catch {
    return null;
  }
}

/** 内容区左上角与窗口外框左上角的差（Windows 透明窗可能差 0–1px）。 */
function contentOriginDelta() {
  if (!characterWindow || characterWindow.isDestroyed()) return { dx: 0, dy: 0 };
  try {
    const b = characterWindow.getBounds();
    const c = characterWindow.getContentBounds();
    return { dx: c.x - b.x, dy: c.y - b.y };
  } catch {
    return { dx: 0, dy: 0 };
  }
}

/** 按内容区坐标放窗口（脚底/地面都按内容区算，避免外框差 1px 累积）。 */
function applyContentPosition(x, y) {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  const { dx, dy } = contentOriginDelta();
  // P71 验收后修（拖动精度）：贴地/setBounds 一律用**目标窗口尺寸**，不再拿会漂移的
  // getContentSize() 回填。175% DPI 下带“当前尺寸”的回写会在每次贴地时多 1px，
  // 连续拖动/掩膜更新会把窗口养大，松手又重置尺寸→位置跳。
  const size = targetWindowSize();
  suppressSizeGuard(500);
  // 只 setPosition 时，Electron 45 + 175% DPI 每移一次内容区高度 +1px（实测 340→348）；
  // setBounds 每次显式写回同一个目标尺寸，窗口不会在拖动/贴地中长大。
  try {
    characterWindow.setBounds({
      x: Math.round(x - dx),
      y: Math.round(y - dy),
      width: size.width,
      height: size.height,
    });
  } catch {
    try { characterWindow.setPosition(Math.round(x - dx), Math.round(y - dy)); } catch {}
  }
}

/**
 * 脚底偏移：**alpha 掩膜优先**（当前 scale/letterbox 最准）；manifest 只做首帧/空掩膜兜底。
 * 掩膜到达时 `pet:hit-mask` 会重新 resolve 并贴回地面（R5 已有 changed → applyContentPosition）。
 */
function resolveFeetFor(contentHeight) {
  return ground.resolveFeetOffset({
    manifest: FRAME_PACK.ok ? FRAME_PACK.manifest : null,
    mask: hitMask,
    maskSize: 256,
    contentHeight: contentHeight || contentSizeNow().height,
  });
}

function feetOffsetFor(contentHeight) {
  const resolved = resolveFeetFor(contentHeight);
  if (resolved.source !== groundState.feetSource || resolved.feetOffset !== groundState.feetOffset) {
    groundState = { ...groundState, feetOffset: resolved.feetOffset, feetSource: resolved.source };
  }
  return resolved.feetOffset;
}

/** 自己的窗口不算“前台窗口上沿”。 */
function usableForeground() {
  const raw = lastForegroundSummary;
  if (!raw || raw.ok === false) return null;
  if (Number(raw.pid) === process.pid) return null;
  if (String(raw.title || '') === 'GENZAI 桌宠') return null;
  const rect = ground.normalizeRect(raw.rect);
  if (!rect) return null;
  if (rect.width < ground.MIN_FOREGROUND_WIDTH || rect.height < ground.MIN_FOREGROUND_HEIGHT) return null;
  if (raw.fullscreen === true) return null;
  return {
    ok: true,
    hwnd: raw.hwnd != null ? raw.hwnd : null,
    pid: Number(raw.pid) || 0,
    process: String(raw.process || ''),
    rect,
    fullscreen: false,
    key: lastForegroundKey,
  };
}

/** 系统「减少动态效果」偏好：Windows/macOS 由 Electron getAnimationSettings 提供；取不到按 false。 */
function systemPrefersReducedMotion() {
  try {
    const settings = systemPreferences.getAnimationSettings();
    return Boolean(settings && settings.prefersReducedMotion === true);
  } catch {
    return false;
  }
}

/**
 * 当前窗口内容区左边 x（R-DRAG3：不要再返回中心点！）。
 * ground.resolveGround/placementFor 的 windowX 语义是「内容区左边 x（会夹进地面段）」；以前这里返回 x+width/2，
 * 导致省略 windowX 的调用（pet:hit-mask changed 回贴、moveToGround 默认、显示变化/启动贴地等）把窗口左移到中心值 → 横跳约半个窗宽。
 * 找不到窗口时回退到主屏工作区右下默认位置的内容区左边 x（贴右端）。
 */
function currentAnchorX() {
  const bounds = contentBoundsNow();
  // R-DRAG3：只返回内容区左边 x（ground windowX 的语义）；不再返回中心 x+width/2。
  return groundAnchor.anchorLeftX(bounds, primaryWorkArea(), targetWindowSize().width);
}

/**
 * 解析当前地面：mode 默认沿用 groundState.mode；windowX 是「内容区左边 x」，缺省保持当前窗口内容区左边 x（currentAnchorX，绝非中心）。
 * displayId 只在任务栏模式下沿用；窗口上沿由前台窗口自己决定屏。
 */
function resolveGroundNow(mode, windowX, displayId) {
  const content = contentSizeNow();
  return ground.resolveGround({
    displays: activeDisplays(),
    primaryId: activePrimaryId(),
    foreground: usableForeground(),
    mode: mode || groundState.mode,
    feetOffset: feetOffsetFor(content.height),
    windowSize: content,
    windowX: Number.isFinite(Number(windowX)) ? Number(windowX) : currentAnchorX(),
    // 任务栏模式按 x 找屏（拖到副屏后别继续用旧屏）；windowtop 由前台窗口决定屏。
    displayId: mode === 'windowtop' ? undefined : (displayId || undefined),
    ownPid: process.pid,
    ownTitles: ['GENZAI 桌宠'],
  });
}

/** 把解析出的地面写回状态；mode 只认 taskbar/windowtop（screen 归 taskbar）。 */
function rememberGround(resolved) {
  if (!resolved || resolved.ok !== true) return;
  groundState = {
    ...groundState,
    mode: resolved.kind === 'windowtop' ? 'windowtop' : 'taskbar',
    kind: resolved.kind,
    displayId: resolved.displayId,
    feetOffset: resolved.feetOffset,
  };
  appliedGround = resolved;
}

/** 保存位置/地面/脚底：state.json 旧字段 position 保留，新增 ground 段。 */
function saveGroundState(resolved, reason) {
  const b = contentBoundsNow();
  const target = resolved || appliedGround;
  if (!b || !target) return false;
  saveState({
    position: { x: Math.round(b.x), y: Math.round(b.y), displayId: String(target.displayId || screen.getPrimaryDisplay().id) },
    ground: {
      mode: target.kind === 'windowtop' ? 'windowtop' : 'taskbar',
      kind: target.kind,
      displayId: String(target.displayId || ''),
      feetOffset: target.feetOffset,
      source: groundState.feetSource,
      at: new Date().toISOString(),
    },
    ...(reason ? { groundReason: String(reason).slice(0, 40) } : {}),
  });
  return true;
}

/** 启动位置：地面 + 上次 x（不再用“右下角”当默认）。 */
function initialWindowPosition() {
  const state = readState();
  const displays = electronDisplaysFull();
  const primaryId = String(screen.getPrimaryDisplay().id);
  const savedDisplayId = (state.ground && state.ground.displayId) || (state.position && state.position.displayId)
    || (state.whale && state.whale.displayId) || '';
  const display = ground.displayForSaved(displays, primaryId, savedDisplayId);
  // P71-S5：创建窗口就按「当前形态 × 大小」（鲸鱼=本体尺寸；人形=300×340 × 形态大小）建内容区。
  const sizeInfo = targetWindowSizeFor(currentForm(), { display, settings: loadSettings() });
  const size = { width: sizeInfo.width, height: sizeInfo.height };
  const savedX = Number(state.position && state.position.x);
  const feet = resolveFeetFor(size.height);
  groundState = {
    ...groundState,
    mode: 'taskbar',
    kind: '',
    displayId: display.id,
    feetOffset: feet.feetOffset,
    feetSource: feet.source,
  };
  const fallbackX = display.workArea.x + display.workArea.width - size.width - 24;
  const resolved = ground.resolveGround({
    displays,
    primaryId,
    mode: 'taskbar',
    feetOffset: feet.feetOffset,
    windowSize: size,
    windowX: Number.isFinite(savedX) ? savedX : fallbackX,
    displayId: display.id,
    ownPid: process.pid,
    ownTitles: ['GENZAI 桌宠'],
  });
  rememberGround(resolved);
  log(`地面初始：${resolved.kind} @display ${resolved.displayId}，x=${resolved.x} y=${resolved.y}，内容区 ${size.width}×${size.height}（${currentForm()} ${Math.round(sizeInfo.scale * 100)}%${sizeInfo.capped ? '，已按屏限高' : ''}），脚底 ${resolved.feetOffset}px（${feet.source}）`);
  return { x: resolved.x, y: resolved.y, width: size.width, height: size.height };
}

function windowPosition() {
  return initialWindowPosition();
}

/** 显示配置变了（拔屏/改缩放/任务栏移动）：回当前屏可见地面，不留在屏外。 */
function repositionAfterDisplayChange(reason) {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  // P71-S5：拔屏/改分辨率/改 DPI 后形态大小上限可能变 → 先把内容区重算到新屏允许的大小并重排。
  if (flight) stopFlight(`display:${reason}`, { settle: true, sendIdle: false });
  applyFormWindowSize(`display:${reason}`);
  // P68-S2：鲸鱼不按地面回贴，只把窗口夹回当前屏可见区（拔屏/改 DPI/换分辨率）。
  if (petForm === 'whale') {
    const box = contentBoundsNow();
    if (!box) return;
    const clamped = clampWhalePosition(box.x, box.y);
    if (!TEST_MODE) applyContentPosition(clamped.x, clamped.y);
    saveWhaleState({ x: clamped.x, y: clamped.y, displayId: clamped.displayId }, reason);
    log(`显示变化 → 鲸鱼回可见区（${reason}，x=${clamped.x} y=${clamped.y}${clamped.clamped ? '，已夹' : ''}）`);
    return;
  }
  const resolved = resolveGroundNow('taskbar');
  rememberGround(resolved);
  applyContentPosition(resolved.x, resolved.y);
  saveGroundState(resolved, reason);
  log(`显示变化 → 回地面（${reason}，display=${resolved.displayId}，x=${resolved.x} y=${resolved.y}）`);
}

/** “回地面右端”：主屏任务栏地面，右边留 24px；不再用“右下角”的旧语义。 */
function groundRightEndPosition() {
  const displays = activeDisplays();
  const primaryId = activePrimaryId();
  const primary = displays.find((display) => display.id === primaryId) || displays[0];
  const content = contentSizeNow();
  const wantedX = primary.workArea.x + primary.workArea.width - content.width - 24;
  return ground.resolveGround({
    displays,
    primaryId,
    mode: 'taskbar',
    displayId: primary.id,
    feetOffset: feetOffsetFor(content.height),
    windowSize: content,
    windowX: wantedX,
    ownPid: process.pid,
    ownTitles: ['GENZAI 桌宠'],
  });
}

// ── P67-S1 R2：移动循环 ────────────────────────────────────────────────────
// 只动窗口位置，不抢焦点；30ms 输入轮询/菜单/拖拽与这里互锁。到点停、播 walk→idle。
// 没有 walk 资产时 renderer 用程序化小步（bob/倾），S5 再换真 walk 帧。
const MOTION_TICK_MS = 33;
const MOTION_SPEED = Object.freeze({ walk: 80, approach: 120, climb: 150, return: 120 });
const MOTION_MAIN_PHASES = new Set(['thinking', 'tool', 'helper', 'working']);

function motionPhaseName() {
  return String(lastPushedPhase || (lastPetState && lastPetState.phase) || '');
}

/** 现在能不能动：全屏/锁屏 > 拖拽/菜单 > 主循环 working/thinking > 专注/安静。
 *  P67-S4：主循环显式 home_pet 指令带 ignoreMainPhase，不再被 turnActive 挡住（P66 R27 同口径）。 */
function movementBlockedReason(options = {}) {
  if (!characterWindow || characterWindow.isDestroyed()) return 'window';
  if (dragging) return 'drag';
  // 主循环 home_pet 的原地表演指令不等同于用户拖动/移动：菜单开着也可以切姿势播视频（否则授权后停在权限页时
  // 主循环发 act/pose 会先切 flash 再被 menu 闸门拒绝，看起来“命令 ok 但只有待机”，还白白耗掉动作额度）。
  if (menuOpen && options.ignoreMenu !== true) return 'menu';
  if (userHidden) return 'hidden';
  if (desktopLocked) return 'lock';
  if (desktopFullscreen) return 'fullscreen';
  if (desktopFocus) return 'focus';
  if (Date.now() < quietUntil) return 'quiet';
  // P68-S2：小鲸鱼形态不自己溜达/跟随（只有拖动和手势），省得鲸鱼满桌跑。
  if (petForm === 'whale') return 'whale';
  if (options.ignoreMainPhase !== true && MOTION_MAIN_PHASES.has(motionPhaseName())) return 'main-phase';
  return '';
}

function startMoveTimer() {
  if (moveTimer) return;
  moveTimer = setInterval(moveTick, MOTION_TICK_MS);
  moveTimer.unref?.();
}

function stopMoveTimer() {
  if (!moveTimer) return;
  clearInterval(moveTimer);
  moveTimer = null;
}

/**
 * 移到目标地面。target 可传 ground.resolveGround 的结果；不传就用 mode/x 现算。
 * 返回 {ok, arrived?, code?, reason?}，被互锁时不动。
 */
function startMotionTo(options = {}) {
  if (!characterWindow || characterWindow.isDestroyed()) return { ok: false, code: 'PET_MOVE_NO_WINDOW' };
  const ignoreMainPhase = options.ignoreMainPhase === true;
  const blocked = movementBlockedReason({ ignoreMainPhase, ignoreMenu: options.ignoreMenu === true });
  if (blocked) return { ok: false, code: 'PET_MOVE_BLOCKED', reason: blocked };
  const from = contentBoundsNow();
  if (!from) return { ok: false, code: 'PET_MOVE_NO_WINDOW' };
  const content = contentSizeNow();
  let targetGround = options.target && options.target.ok === true ? options.target : null;
  if (!targetGround) {
    targetGround = ground.resolveGround({
      displays: activeDisplays(),
      primaryId: activePrimaryId(),
      foreground: usableForeground(),
      mode: options.mode || 'taskbar',
      feetOffset: feetOffsetFor(content.height),
      windowSize: content,
      windowX: options.x != null && Number.isFinite(Number(options.x)) ? Number(options.x) : currentAnchorX(),
      displayId: options.mode === 'windowtop' ? undefined : options.displayId,
      ownPid: process.pid,
      ownTitles: ['GENZAI 桌宠'],
    });
  }
  if (!targetGround || targetGround.ok !== true) return { ok: false, code: 'PET_MOVE_NO_GROUND' };
  const target = { x: targetGround.x, y: targetGround.y };
  if (Math.abs(target.x - from.x) < 1 && Math.abs(target.y - from.y) < 1) {
    rememberGround(targetGround);
    saveGroundState(targetGround, options.reason || 'move-already');
    return { ok: true, arrived: true, target: targetGround };
  }
  const action = options.action || 'walk';
  const speed = Math.max(20, Number(options.speed) || MOTION_SPEED[action] || MOTION_SPEED.walk);
  const path = ground.planMotionPath(from, target, {
    speed,
    verticalSpeed: Math.max(speed, MOTION_SPEED.climb),
  });
  airborne = null;
  motion = {
    id: ++motionSeq,
    action,
    reason: String(options.reason || 'move').slice(0, 40),
    targetGround,
    ignoreMainPhase,
    legs: path.legs,
    legIndex: 0,
    legStartedAt: Date.now(),
    startedAt: Date.now(),
    from,
    target,
    // P71-S4：动作链的移动由链步骤动作负责画面（action:walk/run），这里不再发 walk 观感场景；
    // 走完也不发 idle，由链的下一步/收尾决定。
    quietScene: options.quietScene === true,
    chain: options.chain === true,
    ignoreMenu: options.ignoreMenu === true,
    // 宿主指令的“走/回家”要同时移动窗口与播放新 flash 走路视频：到达/被打断时由 finishMotion/stopMotion 收回 idle。
    graphWalk: options.graphWalk === true,
  };
  lastMotionSaveAt = 0;
  if (options.quietScene !== true) send('pet:scene', 'walk');
  startMoveTimer();
  log(`开始移动（${motion.action}/${motion.reason}）：(${from.x},${from.y}) → (${target.x},${target.y})，${motion.legs.length} 段，${speed}px/s，预计 ${path.durationMs}ms`);
  if (motion.graphWalk && options.requestWalkPose !== false && motionIsLive() && currentForm() === 'flash') {
    try { motionRequest('pose', 'walk', { force: true, restart: true, reason: 'host-move', ignoreMenu: true }); } catch { /* 画面回退到待机，但位置移动继续 */ }
  }
  return { ok: true, motion: { id: motion.id, action: motion.action, target: targetGround, durationMs: path.durationMs } };
}

function moveTick() {
  if (!motion) { stopMoveTimer(); return; }
  const blocker = movementBlockedReason({ ignoreMainPhase: motion.ignoreMainPhase === true, ignoreMenu: motion.ignoreMenu === true });
  if (blocker) { stopMotion(`blocked:${blocker}`, { snap: true }); return; }
  if (motion.targetGround.kind === 'windowtop') {
    const foreground = usableForeground();
    const expected = motion.targetGround.foreground ? motion.targetGround.foreground.key : '';
    if (!foreground || (expected && foreground.key !== expected)) {
      stopMotion('foreground-changed', { snap: true });
      return;
    }
  }
  const now = Date.now();
  const leg = motion.legs[motion.legIndex];
  if (!leg) { finishMotion('no-leg'); return; }
  const t = (now - motion.legStartedAt) / Math.max(1, leg.durationMs);
  if (t >= 1) {
    applyContentPosition(leg.toX, leg.toY);
    motion.legIndex += 1;
    motion.legStartedAt = now;
    if (motion.legIndex >= motion.legs.length) { finishMotion('arrived'); return; }
    const next = motion.legs[motion.legIndex];
    applyContentPosition(next.fromX, next.fromY);
    return;
  }
  const eased = ground.easeInOutQuad(t);
  applyContentPosition(
    leg.fromX + (leg.toX - leg.fromX) * eased,
    leg.fromY + (leg.toY - leg.fromY) * eased,
  );
  if (now - lastMotionSaveAt > 3000) {
    lastMotionSaveAt = now;
    saveGroundState(motion.targetGround, `moving:${motion.reason}`);
  }
}

function finishMotion(reason) {
  if (!motion) return;
  const graphWalk = motion.graphWalk === true;
  const target = motion.targetGround;
  const quietScene = motion.quietScene === true;
  const chainMove = motion.chain === true;
  applyContentPosition(target.x, target.y);
  rememberGround(target);
  saveGroundState(target, `arrived:${reason}`);
  motion = null;
  stopMoveTimer();
  if (chainMove && actionChain && typeof actionChain.moveReached === 'function') actionChain.moveReached();
  if (!dragging && !quietScene) send('pet:scene', 'idle');
  if (graphWalk && motionIsLive() && currentForm() === 'flash') {
    try { motionRuntime.interrupt('move-end', { force: true }); } catch { /* 运行时自兜底 */ }
  }
  log(`移动结束（${reason}）→ ${target.kind}，脚底 ${target.groundY}，x=${target.x}`);
}

/** 原地落回当前地面（被打断/拖拽松手后兜底），不留在半空。 */
function settleToGround(reason) {
  const b = contentBoundsNow();
  if (!b) return null;
  const target = resolveGroundNow(groundState.mode === 'windowtop' ? 'windowtop' : 'taskbar', b.x);
  rememberGround(target);
  applyContentPosition(target.x, target.y);
  saveGroundState(target, `settle:${reason}`);
  airborne = null;
  return target;
}

function stopMotion(reason, options = {}) {
  const hadMotion = Boolean(motion);
  const graphWalk = Boolean(motion && motion.graphWalk === true);
  motion = null;
  stopMoveTimer();
  if (hadMotion && options.snap !== false && !dragging) settleToGround(reason);
  if (options.sendIdle !== false && !dragging) send('pet:scene', 'idle');
  if (graphWalk && motionIsLive() && currentForm() === 'flash') {
    try { motionRuntime.interrupt('move-end', { force: true }); } catch { /* 运行时自兜底 */ }
  }
  // 被打断后行为状态机顺延冷却（到点停/无腿不算打断）。
  if (hadMotion && behaviorCtl && !/^(arrived|no-leg)/.test(String(reason || ''))) {
    behaviorCtl.interrupt(Date.now(), reason);
  }
  if (hadMotion) log(`移动打断（${reason}）`);
  return hadMotion;
}

// ── P71-S5 R21：2D 飞行/悬浮/降落 ──────────────────────────────────────────
const FLIGHT_TICK_MS = 16;
const FLIGHT_GROUND_TOLERANCE = 3;

function stopFlightTimer() {
  if (!flightTimer) return;
  clearInterval(flightTimer);
  flightTimer = null;
}

function startFlightTimer() {
  if (flightTimer) return;
  flightTimer = setInterval(flightTick, FLIGHT_TICK_MS);
  flightTimer.unref?.();
}

/**
 * 2D 飞行位移（pro/flash 都能用；不限于地面水平）。
 *   · 目标按整屏 bounds 夹回（可在任务栏上方任意高度悬浮，不掉出屏）；
 *   · 到达：目标贴地则写回地面（脚底不变形），悬空则记 airborne（行为循环让位）；
 *   · 失败/被打断：调 actionChain.moveFailed(reason)，不假装到达。
 * @returns {{ok:boolean, arrived?:boolean, code?:string, reason?:string, durationMs?:number, to?:object}}
 */
function startFlightMove(options = {}) {
  if (petForm === 'whale') return { ok: false, code: 'PET_FLY_FORM', reason: 'whale' };
  if (!characterWindow || characterWindow.isDestroyed()) return { ok: false, code: 'PET_FLY_NO_WINDOW' };
  const opts = options && typeof options === 'object' ? options : {};
  const ignoreMainPhase = opts.ignoreMainPhase === true || opts.chain === true;
  const blocked = movementBlockedReason({ ignoreMainPhase });
  if (blocked) return { ok: false, code: 'PET_FLY_BLOCKED', reason: blocked };
  const from = contentBoundsNow();
  if (!from) return { ok: false, code: 'PET_FLY_NO_WINDOW' };
  const wantX = Number(opts.x);
  const wantY = Number(opts.y);
  if (!Number.isFinite(wantX) || !Number.isFinite(wantY)) return { ok: false, code: 'PET_FLY_TARGET', reason: 'bad-target' };
  const content = contentSizeNow();
  // 边界：整屏 bounds（多屏按目标中心所在/最近屏）。
  let target = { x: Math.round(wantX), y: Math.round(wantY) };
  let displayId = '';
  try {
    const clamped = formGeometry.clampFlightTarget({
      x: target.x, y: target.y, size: content,
      displays: activeDisplays(), primaryId: activePrimaryId(),
    });
    target = { x: clamped.x, y: clamped.y };
    displayId = String(clamped.displayId || '');
  } catch {}
  if (Math.abs(target.x - from.x) < 1 && Math.abs(target.y - from.y) < 1) {
    finishFlightLanding(target, displayId, { arrived: true, reason: 'already' });
    return { ok: true, arrived: true, to: target };
  }
  if (motion) stopMotion('fly-start', { snap: false, sendIdle: false });
  const plan = formGeometry.planFlight({
    from: { x: from.x, y: from.y }, to: target,
    durationMs: Number(opts.durationMs) > 0 ? Number(opts.durationMs) : undefined,
    speedPxS: Number(opts.speedPxS) > 0 ? Number(opts.speedPxS) : 360,
    minMs: Number.isFinite(Number(opts.minMs)) ? Number(opts.minMs) : 300,
    maxMs: Number.isFinite(Number(opts.maxMs)) ? Number(opts.maxMs) : 15000,
  });
  airborne = null;
  flight = {
    id: ++flightSeq,
    from: { x: from.x, y: from.y },
    to: target,
    durationMs: plan.durationMs,
    startedAt: Date.now(),
    action: String(opts.action || 'fly'),
    reason: String(opts.reason || 'fly').slice(0, 40),
    chain: opts.chain === true,
    ignoreMainPhase,
    quietScene: opts.quietScene === true,
    displayId,
  };
  if (opts.quietScene !== true) send('pet:scene', `action:${/^[a-z][a-z0-9-]{0,23}$/.test(flight.action) ? flight.action : 'fly'}`);
  startFlightTimer();
  log(`开始飞行（${flight.reason}/${flight.action}）：(${from.x},${from.y}) → (${target.x},${target.y})，${plan.durationMs}ms${displayId ? `，屏 ${displayId}` : ''}`);
  return { ok: true, arrived: false, durationMs: plan.durationMs, to: target, displayId };
}

/** 飞行到位/无位移直达后的落位：贴地写地面；悬空记 airborne。 */
function finishFlightLanding(target, displayId, meta = {}) {
  const taskbar = resolveGroundNow('taskbar', target.x);
  const grounded = taskbar && taskbar.ok === true
    && Math.abs(taskbar.groundY - (target.y + feetOffsetFor(contentSizeNow().height))) <= FLIGHT_GROUND_TOLERANCE;
  if (grounded) {
    rememberGround(taskbar);
    saveGroundState(taskbar, `flight:${meta.reason || 'arrive'}`);
    airborne = null;
  } else {
    // 悬空：记录位置（不改地面状态；下次走路/落回/拖拽会重新贴地）。
    airborne = { x: Math.round(target.x), y: Math.round(target.y), since: Date.now(), displayId: String(displayId || '') };
    const b = contentBoundsNow();
    saveState({
      position: { x: Math.round(target.x), y: Math.round(target.y), displayId: String(displayId || (b ? displayIdForPoint({ x: target.x + 1, y: target.y + 1 }) : '')) },
      airborne: { x: Math.round(target.x), y: Math.round(target.y), displayId: String(displayId || '') },
    });
  }
  return { grounded, reason: meta.reason || 'arrive' };
}

function flightTick() {
  if (!flight) { stopFlightTimer(); return; }
  const blocker = movementBlockedReason({ ignoreMainPhase: flight.ignoreMainPhase === true });
  if (blocker) { stopFlight(blocker, { settle: true, sendIdle: false }); return; }
  const now = Date.now();
  const point = formGeometry.flightPoint({
    from: flight.from, to: flight.to, elapsedMs: now - flight.startedAt, durationMs: flight.durationMs,
  });
  if (!TEST_MODE) applyContentPosition(point.x, point.y);
  if (point.done) finishFlight('arrived');
}

function finishFlight(reason) {
  if (!flight) return;
  const current = flight;
  flight = null;
  stopFlightTimer();
  if (!TEST_MODE) applyContentPosition(current.to.x, current.to.y);
  finishFlightLanding(current.to, current.displayId, { reason });
  if (current.chain && actionChain && typeof actionChain.moveReached === 'function') actionChain.moveReached();
  if (!current.quietScene && !dragging && petForm !== 'whale') send('pet:scene', 'idle');
  log(`飞行结束（${reason}）：(${current.to.x},${current.to.y})${airborne ? '（悬空）' : '（落地）'}`);
}

/**
 * 打断飞行：链模式报告 moveFailed（不假装到达）；默认落回地面（不悬空）。
 * @param {string} reason
 * @param {{settle?:boolean, sendIdle?:boolean}} [options]
 */
function stopFlight(reason, options = {}) {
  const current = flight;
  if (!current) return false;
  flight = null;
  stopFlightTimer();
  if (current.chain && actionChain && typeof actionChain.moveFailed === 'function') actionChain.moveFailed(String(reason || 'move-interrupted'));
  if (options.settle !== false) {
    if (!TEST_MODE) settleToGround(`flight:${String(reason || 'stop').slice(0, 30)}`);
    else airborne = null;
  }
  if (options.sendIdle !== false && !dragging && petForm !== 'whale') send('pet:scene', 'idle');
  log(`飞行打断（${String(reason || 'stop').slice(0, 40)}）`);
  return true;
}

/** 落回地面（从悬空/被指令要求落地）。 */
function landFromAir(reason = 'land') {
  if (petForm === 'whale') return { ok: false, code: 'PET_FLY_FORM', reason: 'whale' };
  if (flight) return { ok: false, code: 'PET_FLY_BUSY', reason: 'flying' };
  const blocked = movementBlockedReason({ ignoreMainPhase: true, ignoreMenu: opts.ignoreMenu === true });
  if (blocked) return { ok: false, code: 'PET_FLY_BLOCKED', reason: blocked };
  const b = contentBoundsNow();
  if (!b) return { ok: false, code: 'PET_FLY_NO_WINDOW' };
  const resolved = resolveGroundNow('taskbar', b.x);
  if (!resolved || resolved.ok !== true) return { ok: false, code: 'PET_FLY_NO_GROUND' };
  // 有位移就走一小段飞/降落位移（保留 fly 观感），否则直接贴地。
  if (Math.abs(resolved.x - b.x) > 1 || Math.abs(resolved.y - b.y) > 1) {
    const started = startFlightMove({
      x: resolved.x, y: resolved.y,
      speedPxS: 420, minMs: 260, action: 'fly', reason: `land:${reason}`, ignoreMainPhase: true,
    });
    if (started.ok) return { ok: true, landing: true, durationMs: started.durationMs };
  }
  rememberGround(resolved);
  if (!TEST_MODE) applyContentPosition(resolved.x, resolved.y);
  saveGroundState(resolved, `land:${reason}`);
  airborne = null;
  return { ok: true, landing: false };
}

/** 托盘/菜单“回地面右端”：能走就走，被互锁就立刻贴过去。 */
function moveToGroundRight(reason = 'move-right', options = {}) {
  const target = groundRightEndPosition();
  const result = startMotionTo({ target, action: 'return', reason, speed: MOTION_SPEED.return, ignoreMainPhase: options.ignoreMainPhase === true, ignoreMenu: options.ignoreMenu === true, graphWalk: options.graphWalk === true });
  if (!result.ok) {
    rememberGround(target);
    applyContentPosition(target.x, target.y);
    saveGroundState(target, reason);
    send('pet:position', characterWindow && !characterWindow.isDestroyed() ? characterWindow.getBounds() : null);
  }
  return result;
}

// ── P67-S1 R3：行为循环 ────────────────────────────────────────────────────
// 纯逻辑在 behavior.js；这里只喂时间/互锁/前台/光标/地面，并把决策交给 startMotionTo。
function behaviorForeground() {
  const fg = usableForeground();
  if (!fg) return null;
  return {
    key: fg.key,
    pid: fg.pid,
    process: fg.process,
    since: lastForegroundSince,
    rect: { x: fg.rect.x, y: fg.rect.y, width: fg.rect.width, height: fg.rect.height },
    fullscreen: false,
  };
}

function ensureBehavior(rawSettings) {
  const raw = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  const json = JSON.stringify(raw);
  if (!behaviorCtl) {
    const seed = (Date.now() ^ Math.imul(process.pid || 1, 2654435761)) >>> 0;
    behaviorCtl = behavior.createBehavior({ settings: raw, seed });
    behaviorSettingsJson = json;
    log(`行为状态机启动（seed=${seed}）`);
  } else if (json !== behaviorSettingsJson) {
    behaviorCtl.configure(raw);
    behaviorSettingsJson = json;
    log('行为设置已热更新');
  }
  return behaviorCtl;
}

function behaviorTick() {
  if (TEST_MODE) return;
  if (Date.now() < followUntil) return; // P67-S4：跟随鼠标时自主行为让位
  if (actionChain) return; // P71-S4：动作链期间不让自主行为抢动作/位置；链结束再恢复
  if (flight || airborne) return; // P71-S5：飞行/悬空期间自主行为让位（落回地面再恢复）
  if (!characterWindow || characterWindow.isDestroyed() || !characterWindow.isVisible()) return;
  const settingsRaw = settingsSnapshot().behavior;
  const ctl = ensureBehavior(settingsRaw);
  const win = contentBoundsNow();
  if (!win) return;
  const foreground = behaviorForeground();
  const currentGround = resolveGroundNow(groundState.mode === 'windowtop' ? 'windowtop' : 'taskbar', win.x);
  const topGround = foreground ? resolveGroundNow('windowtop', win.x) : null;
  let userIdleMs = 0;
  try { userIdleMs = Math.max(0, powerMonitor.getSystemIdleTime() * 1000); } catch {}
  let cursor = null;
  try { cursor = screen.getCursorScreenPoint(); } catch {}
  const plan = ctl.planNext({
    now: Date.now(),
    mode: {
      fullscreen: desktopFullscreen,
      locked: desktopLocked,
      focus: desktopFocus,
      quiet: Date.now() < quietUntil,
      dragging,
      menuOpen,
      hidden: hiddenByFullscreen || !characterWindow.isVisible(),
      userHidden,
      reducedMotion: systemPrefersReducedMotion(),
    },
    mainPhase: motionPhaseName(),
    userIdleMs,
    foreground,
    cursor,
    ground: currentGround,
    window: win,
    windowTopGround: topGround && topGround.kind === 'windowtop' && topGround.fallback !== true ? topGround : null,
  });
  lastBehaviorPlan = plan;
  if (plan.stop === true || plan.cancel === true) {
    // 主循环显式 home_pet 移动（come/back/stand/follow/走一走）带 ignoreMainPhase：行为状态机的主循环
    // 忙碌/自主取消不能把它半路停掉。以前主循环一活动就 `移动打断（behavior:main-phase）`，位置永远到不了。
    if (motion && motion.ignoreMainPhase === true) return;
    if (motion) stopMotion(`behavior:${plan.reason}`, { snap: true });
    return;
  }
  if (motion) return; // 正在走/爬时不做新决策
  if (['walk', 'approach', 'climb', 'return'].includes(plan.action)) {
    const result = startMotionTo({
      x: plan.targetX,
      mode: plan.ground,
      action: plan.action,
      speed: plan.speed,
      reason: plan.reason,
    });
    if (!result.ok) ctl.interrupt(Date.now(), result.reason || result.code);
  }
}

/** 直接发给角色窗（不做动作图让位判断；动作图自己发的 pro 动作/视频层消息走这里）。 */
function rawSend(channel, payload) {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  try { characterWindow.webContents.send(channel, payload); } catch {}
}

/**
 * 发消息给角色窗。P72-S2：`pet:scene` 是旧渲染器的画面通道——动作图 flash 视频层在台上时，
 * 旧的显式动作/口型/表情 override 要先把视频层让出来（yield），等旧场景回到 idle/talk-end 再 resume；
 * 动作图自己发的 pro 动作用 motionEmitting 绕过（否则会被当成旧场景让位）。
 */
function send(channel, payload) {
  if (channel === 'pet:scene' && !motionEmitting) motionNoteLegacyScene(payload);
  rawSend(channel, payload);
}

/** 交给 renderer 的内置模型描述：只有素材 JSON 与相对 URL，没有 token/绝对路径。 */
function rendererModel() {
  // P72-S9：旧内置 whale-maid 已归档，MODEL 为 null；仍必须下发 model 对象（占位基线 + 当前皮肤/帧包/Live2D 字段），
  // 否则 renderer 收不到 config→无画面。renderer 按当前皮肤后端起 frame/live2d/hybrid；都不可用则 startMesh→placeholder 小鱼。
  const baseW = MODEL ? MODEL.width : FALLBACK_CANVAS.w;
  const baseH = MODEL ? MODEL.height : FALLBACK_CANVAS.h;
  const liveUrl = live2dSettingsUrl();
  const liveReady = Boolean(SKIN.ok && SKIN.live2d && SKIN.live2d.ok && liveUrl);
  return {
    id: MODEL ? MODEL.id : 'placeholder',
    name: MODEL ? MODEL.name : 'placeholder',
    backend: MODEL ? MODEL.backend : 'placeholder',
    width: baseW,
    height: baseH,
    assetBase: MODEL ? MODEL.assetBase : '',
    // 最小占位 manifest（保证 startModel 进入皮肤后端选择；真正的渲染由 framePack/live2d/skin 或 startPlaceholder 决定）。
    manifest: MODEL ? MODEL.manifest : { schema: 1, id: 'placeholder', backend: 'placeholder', placeholder: true },
    rig: MODEL ? MODEL.rig : null,
    rigOverrides: MODEL ? MODEL.rigOverrides : [],
    // S3：Live2D 优先；Core 拿不到时 enabled=false，renderer 走 mesh 保底（默认关全身形变）。
    // P72-S9：只用当前皮肤自己的 model3（当前 pro genzai-v4 在 data/pet/models/genzai-v4）；不再回旧内置 whale-maid。
    live2d: {
      enabled: Boolean(live2dCore.ok && liveReady),
      coreUrl: 'pet-core://core/live2dcubismcore.min.js',
      settingsUrl: liveReady ? liveUrl : '',
      fallbackSettingsUrl: '',
      modelId: SKIN.ok ? SKIN.id : 'placeholder',
      skinModel: Boolean(SKIN.ok && SKIN.live2d.ok),
      disableBlink: !(SKIN.ok && SKIN.live2d.ok),
      modelScale: SKIN.ok && SKIN.live2d.ok ? SKIN.live2d.scale : 1,
      vendorBase: '../../vendor/',
      width: baseW,
      height: baseH,
      coreError: live2dCore.error || '',
    },
    // S3.5：逐帧包（有 manifest 才下发）；renderer 默认优先用它，只 video+canvas。
    framePack: FRAME_PACK.ok
      ? {
        ok: true,
        id: FRAME_PACK.id,
        name: FRAME_PACK.name,
        baseUrl: FRAME_PACK.baseUrl,
        manifest: FRAME_PACK.manifest,
        actions: FRAME_PACK.actions.map((item) => ({
          id: item.id, label: item.label, loop: item.loop, oneShot: item.oneShot, bytes: item.bytes,
        })),
        totalBytes: FRAME_PACK.totalBytes,
        license: FRAME_PACK.license,
        source: FRAME_PACK.source,
      }
      : { ok: false, reason: FRAME_PACK.reason, detail: FRAME_PACK.detail },
    // P67-S5：皮肤（一套形象两个后端）。没有 skin.json 时为 null，renderer 按旧逻辑走。
    skin: skinPayload(),
    // P72-S9：当前皮肤实际优先后端（'' = 按 renderer 原规则）。
    effectiveBackend: effectiveBackendForActiveSkin(),
  };
}

/** 当前皮肤期望的后端（auto/frame/live2d/hybrid）；写设置后热应用，不重启桌宠。 */
function desiredSkinBackend() {
  let cfg = null;
  try { cfg = loadSettings(); } catch { cfg = null; }
  const skin = cfg && cfg.skin && typeof cfg.skin === 'object' ? cfg.skin : {};
  const pref = String(skin.backend || 'auto');
  return ['auto', 'frame', 'live2d', 'hybrid'].includes(pref) ? pref : 'auto';
}

/** P70-S5 phase 2：设置里的请求皮肤 id（--skin 覆盖仅用于测试）。 */
function requestedSkinIdForSettings(cfg) {
  if (SKIN_ARG) return SKIN_ARG;
  const skin = cfg && cfg.skin && typeof cfg.skin === 'object' ? cfg.skin : {};
  const id = String(skin.id || '').trim();
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(id) ? id : SAFE_PRO_SKIN_ID;
}

function activeSkinIdForDiag() {
  return String(SKIN_RESOLUTION.activeId || (SKIN.ok ? SKIN.id : '') || '');
}

/**
 * 实际运行的皮肤/回退链决定下，renderer 应优先用的后端。
 * P72-S9：当前保留 pro genzai-v4 按自身层（缺层→mesh→placeholder）；新 flash motion-only 强制 mesh 占位底层（旧舞台被 motion 层隐藏）；
 * 其它自定义/夹具皮肤返回 ''，沿用 renderer 原有 auto/frame/live2d/mesh 规则（不再借旧内置 whale-maid）。
 */
function effectiveBackendForActiveSkin() {
  if (isMotionFlashContext(ACTIVE_CONTEXT)) return 'mesh';
  const frameOk = Boolean(FRAME_PACK.ok === true && FRAME_PACK.manifest);
  const liveOk = Boolean(SKIN.ok && SKIN.live2d && SKIN.live2d.ok);
  // P71-S5：当前活动皮肤没有 Live2D 层 → 强制用帧包，不借用别的 Live2D 模型。
  if (frameOk && !liveOk) return 'frame';
  // 旧请求回落到当前 genzai-v4 时也按 genzai-v4 自己的层处理；自定义皮肤走 renderer 自身规则。
  if (REQUESTED_SKIN_ID !== SAFE_PRO_SKIN_ID && SKIN_ID !== SAFE_PRO_SKIN_ID) return '';
  const pref = desiredSkinBackend();
  if (pref === 'hybrid') return (frameOk && liveOk) ? 'hybrid' : (frameOk ? 'frame' : (liveOk ? 'live2d' : 'mesh'));
  if (pref === 'live2d') return liveOk ? 'live2d' : (frameOk ? 'frame' : 'mesh');
  if (pref === 'frame') return frameOk ? 'frame' : (liveOk ? 'live2d' : 'mesh');
  if (frameOk) return 'frame';
  if (liveOk) return 'live2d';
  return 'mesh';
}

/** Live2D 要用的 model3 URL：只用当前皮肤自己的模型；无皮肤模型返回 ''（不再回旧内置 whale-maid，renderer 退 frame/placeholder）。 */
function live2dSettingsUrl() {
  if (SKIN.ok && SKIN.live2d && SKIN.live2d.ok && SKIN.live2d.url) return SKIN.live2d.url;
  return '';
}

/** 下发 renderer 的皮肤契约（不含绝对路径/token）。 */
function skinPayload() {
  if (!SKIN.ok) return null;
  return {
    id: SKIN.id,
    name: SKIN.name,
    version: SKIN.version,
    license: SKIN.license,
    backends: {
      frame: {
        ok: FRAME_PACK.ok,
        id: FRAME_PACK.ok ? FRAME_PACK.id : '',
        pack: SKIN.framePack || '',
        source: SKIN.frameSource || '',
        // 帧包回退痕迹（旧 aboutme 链已归档；保留字段兼容诊断）。
        fallback: FRAME_PACK.ok ? Boolean(FRAME_PACK.fallbackFrom) : false,
        fallbackReason: FRAME_PACK.ok ? String(FRAME_PACK.fallbackReason || '') : '',
      },
      live2d: { ok: SKIN.live2d.ok, model3: SKIN.live2d.model3, scale: SKIN.live2d.scale },
    },
    actions: SKIN.actions,
    expressions: SKIN.expressions,
    transition: SKIN.transition,
    fallback: SKIN.fallback,
    // P70-S5：混合配置（动作路由/方向/表情/口型/每层对齐）；不含路径/token。
    hybrid: SKIN.hybrid,
    backend: desiredSkinBackend(),
  };
}

function applyIgnoreMouse(ignore) {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  try { characterWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true }); } catch {}
}

// ── 输入判定：主进程轮询光标 + renderer 回传的 alpha 掩膜 ────────────────
// 不能只靠 renderer 的 mousemove 回传：窗口默认整窗穿透时，转发过来的 move 在
// Windows/Electron 45 上不保证稳定；旧第三方桌宠（surfpet）也是主进程 16ms 轮询。
// 主进程每 30ms 看一次光标是否在角色上，命中才 setIgnoreMouseEvents(false)，这样
// 第一次点/拖也收得到；拖拽期间保持交互。
// S2：命中形状不再是固定椭圆，而是 renderer 加载立绘后回传的 256×256 alpha 掩膜
// （见 pet:hit-mask）；掩膜到之前退回 manifest.hitboxes 的粗判定。
let hitMask = null;

function characterMetrics() {
  const win = characterWindow;
  if (!win || win.isDestroyed()) return null;
  // 命中按“内容区”算：Windows 会给透明无边框窗加几像素不可见边，
  // getBounds() 是外框，renderer 的 innerWidth 是内容区，两者不能混用。
  const b = typeof win.getContentBounds === 'function' ? win.getContentBounds() : win.getBounds();
  // P66-S3.5：逐帧后端的取景/缩放由 frame-engine 在内容区内部完成（letterbox），
  // 命中掩膜也按整个内容区归一化，所以这里直接用 0..1 满窗映射，和 renderer 对齐。
  // P67-S5：Live2D 也是 fit 到整个内容区，同样用满窗映射（掩膜由 live2d-engine 回传）。
  if (FRAME_PACK.ok || rendererBackend === 'live2d' || rendererBackend === 'hybrid' || rendererBackend === 'whale' || petForm === 'whale') {
    return { width: b.width, height: b.height, drawW: b.width, drawH: b.height, left: 0, top: 0 };
  }
  const logicalW = MODEL ? MODEL.width : FALLBACK_CANVAS.w;
  const logicalH = MODEL ? MODEL.height : FALLBACK_CANVAS.h;
  // P71-S5：内层 scale 固定 1（画面铺满内容区；大小由窗口承担），与 renderer spriteRect/mesh 的 fit 同口径。
  let drawW = logicalW;
  let drawH = logicalH;
  const fit = Math.min(
    1,
    logicalW / drawW,
    logicalH / drawH,
    (b.width - 8) / drawW,
    (b.height - 4) / drawH,
  );
  drawW *= fit;
  drawH *= fit;
  return {
    width: b.width,
    height: b.height,
    drawW,
    drawH,
    left: (b.width - drawW) / 2,
    top: (b.height - drawH) / 2,
  };
}

/** 掩膜还没到时用 manifest 的椭圆/矩形；判定走 renderer/hitbox.js（与渲染层同一份）。 */
function coarseHitboxes(nx, ny) {
  const boxes = MODEL && MODEL.manifest && Array.isArray(MODEL.manifest.hitboxes) ? MODEL.manifest.hitboxes : [];
  return Boolean(hitbox.hitboxPick(boxes, nx, ny));
}

function hitTestCharacter(clientX, clientY) {
  // P72：flash 动作图由透明视频层单独渲染时，旧的帧包 hitMask / characterMetrics 仍是旧画布的几何，
  // 与新视频里的姿势、缩放和位置并不一致（隐藏旧画布后尤其容易点不到/拖不动）。
  // 这期间直接用当前内容区的宽松中央命中框：视频是 contain 居中，角色占中间约 8 成宽、几乎全高；
  // 留 4% 左右边距即可覆盖头饰/尾巴，又保留透明边缘的基本穿透。
  try {
    if (motionIsLive() && currentForm() === 'flash' && motionRuntime && motionRuntime.state().form === 'flash') {
      const box = contentSizeNow();
      if (box.width > 0 && box.height > 0) {
        const mx = clientX / box.width;
        const my = clientY / box.height;
        return mx >= 0.04 && mx <= 0.96 && my >= 0.02 && my <= 0.995;
      }
    }
  } catch { /* 动作图不可用时走原来的帧掩膜/粗命中框 */ }
  const g = characterMetrics();
  if (!g) return false;
  const nx = (clientX - g.left) / g.drawW;
  const ny = (clientY - g.top) / g.drawH;
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) return false;
  if (hitMask) {
    const size = 256;
    const x = Math.min(size - 1, Math.max(0, Math.floor(nx * size)));
    const y = Math.min(size - 1, Math.max(0, Math.floor(ny * size)));
    for (let dy = -1; dy <= 1; dy += 1) {
      for (let dx = -1; dx <= 1; dx += 1) {
        const sx = x + dx;
        const sy = y + dy;
        if (sx < 0 || sy < 0 || sx >= size || sy >= size) continue;
        if (hitMask[sy * size + sx] === 1) return true;
      }
    }
    return false;
  }
  return coarseHitboxes(nx, ny);
}

function setInteractive(next) {
  if (forceThrough) next = false;
  if (next === inputState) return;
  inputState = Boolean(next);
  applyIgnoreMouse(!inputState);
  try { characterWindow?.webContents.send('pet:input-mode', inputState); } catch {}
}

// ── P67-S2 R5：全屏光标 IPC（20–30Hz）────────────────────────────────────
// 主进程 30ms 轮询本来只做命中；现在把光标位置归一化到内容区发给 renderer，
// 让她在鼠标离开 300×340 小窗后仍能看着/躲着/被吓到。
// 停发：隐藏/全屏/锁屏/菜单/拖拽/穿透；位置几乎没动时省掉，只留 500ms 心跳。
const CURSOR_IPC_MIN_MS = gesture.CURSOR.sendIntervalMs;
let lastCursorSentAt = 0;
let lastCursorPoint = null;
let lastCursorActive = null;

function maybeSendCursor(now, canSend, point, bounds) {
  // 测试/截图窗在离屏虚拟屏：不读真实桌面光标；smoke 用 pet:cursor 显式注入。
  if (TEST_MODE) return;
  const sendable = canSend === true && gesture.cursorSendable({
    hasWindow: Boolean(characterWindow && !characterWindow.isDestroyed()),
    visible: Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible()),
    forceThrough,
    dragging,
    menuOpen,
    fullscreen: desktopFullscreen,
    locked: desktopLocked,
    userHidden,
    hiddenByFullscreen,
  });
  if (!sendable) {
    // 停发只发一次 active:false，renderer 据此把视线缓慢收回，而不是每帧清零。
    if (lastCursorActive !== false) {
      lastCursorActive = false;
      lastCursorPoint = null;
      send('pet:cursor', { x: null, y: null, active: false, at: now });
    }
    return;
  }
  const normalized = gesture.normalizeCursorPoint(point, bounds || contentBoundsNow());
  if (!normalized.valid) return;
  const should = gesture.shouldSendCursor({
    now,
    lastAt: lastCursorSentAt,
    point: normalized,
    lastPoint: lastCursorPoint,
    content: contentSizeNow(),
    minMs: CURSOR_IPC_MIN_MS,
  });
  if (!should) return;
  lastCursorSentAt = now;
  lastCursorActive = true;
  lastCursorPoint = normalized;
  send('pet:cursor', {
    x: Math.round(normalized.x * 10000) / 10000,
    y: Math.round(normalized.y * 10000) / 10000,
    inside: normalized.inside,
    active: true,
    at: now,
  });
}

function startInputPolling() {
  if (inputPollTimer) return;
  inputPollTimer = setInterval(() => {
    const pollNow = Date.now();
    if (!characterWindow || characterWindow.isDestroyed() || !characterWindow.isVisible()) {
      setInteractive(false);
      maybeSendCursor(pollNow, false, null, null);
      return;
    }
    // P67-S1：尺寸护栏不再每 30ms 查。拖动/移动中 Windows 会短暂报 304–306×344–346，
    // 每帧回拉会形成 setContentSize→resize→再回拉的闪烁；改成 2 秒兜底 + resize 事件。
    const now = pollNow;
    if (!dragging && !enforcingWindowSize && now >= sizeGuardUntil && now - lastSizeCheckAt > 2000) {
      lastSizeCheckAt = now;
      enforceWindowSize('poll');
    }
    if (dragging) {
      // 拖动也由主进程跟：renderer 的 mousemove 在跨窗口/穿透切换时不一定持续，
      // 这里每 30ms 用屏幕光标算位置，松手由 renderer 的 mouseup 收尾。
      if (!dragSession) {
        finishDrag('lost-offset');
      } else if (Date.now() - dragStartedAt > 60000) {
        finishDrag('timeout');
      } else {
        moveWindowToCursor();
      }
      setInteractive(true);
      maybeSendCursor(now, false, null, null);
      return;
    }
    if (forceThrough) { setInteractive(false); maybeSendCursor(now, false, null, null); return; }
    const point = screen.getCursorScreenPoint();
    const bounds = typeof characterWindow.getContentBounds === 'function'
      ? characterWindow.getContentBounds()
      : characterWindow.getBounds();
    const inside = point.x >= bounds.x && point.x < bounds.x + bounds.width
      && point.y >= bounds.y && point.y < bounds.y + bounds.height;
    // S5：clickThrough=false 时整个角色窗接收鼠标（不再按 alpha 命中）；默认仍按角色轮廓穿透。
    const clickThrough = !hostSettings || hostSettings.clickThrough !== false;
    setInteractive(inside && (clickThrough ? hitTestCharacter(point.x - bounds.x, point.y - bounds.y) : true));
    maybeSendCursor(now, true, point, bounds);
  }, 30);
  inputPollTimer.unref?.();
}


function currentHost() {
  const host = readJson(HOST_FILE, null);
  if (!host || typeof host !== 'object') return null;
  if (typeof host.baseUrl !== 'string' || !host.baseUrl.trim()) return null;
  if (typeof host.token !== 'string' || !host.token) return null;
  return host;
}

function hostRoute(host, suffix) {
  const api = String(host.api || HOST_API_SUFFIX).replace(/\/+$/, '');
  const base = String(host.baseUrl).replace(/\/+$/, '');
  return `${base}${api}${suffix}`;
}

// ── 与宿主握手：轮询 /pet-api/status（断线退避；token 不出主进程）──────────────
function schedulePoll(ms) {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { void poll(); }, Math.max(200, ms));
}

async function poll() {
  if (app.isQuitting) return;
  const host = currentHost();
  if (!host) {
    lastPetState = { phase: 'waiting-host', running: false };
    send('pet:state', lastPetState);
    pollBackoff = Math.min(15000, Math.max(1000, pollBackoff * 2));
    schedulePoll(pollBackoff);
    return;
  }
  try {
    // P71-S8：把系统空闲毫秒随 /status 带给宿主（主人在用键鼠 → 新 CUA 调用先等）。
    let idleMsForHost = 0;
    try { idleMsForHost = Math.max(0, powerMonitor.getSystemIdleTime() * 1000); } catch {}
    const res = await fetch(`${hostRoute(host, '/status')}?idleMs=${encodeURIComponent(String(idleMsForHost))}`, {
      headers: { 'x-pet-token': host.token },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // P66-S5：宿主把归一后的设置放在 /status；页面/菜单改了也能在 5s 内热应用。
    if (data && data.settings && typeof data.settings === 'object') mergeSettingsCache(data.settings);
    if (data && data.computer && typeof data.computer === 'object') applyComputerStatus(data.computer);
    lastPetState = {
      phase: 'idle',
      running: Boolean(data?.pet?.running),
      character: String(data?.role?.name || data?.role?.id || ''),
      focus: data?.focus?.enabled === true,
      host: { baseUrl: host.baseUrl, api: host.api || HOST_API_SUFFIX },
      serverTime: Number(data?.serverTime) || 0,
    };
    pollBackoff = 5000;
    send('pet:state', lastPetState);
    const focusNow = data?.focus?.enabled === true;
    if (focusNow !== desktopFocus) {
      desktopFocus = focusNow;
      if (!desktopFocus) behaviorCtl?.interrupt(Date.now(), 'focus-off');
      applyFullscreenAction('focus-poll');
    }
    schedulePoll(5000);
  } catch (error) {
    lastPetState = { phase: 'offline', running: false, error: String(error?.message ?? error).slice(0, 160) };
    send('pet:state', lastPetState);
    pollBackoff = Math.min(15000, Math.max(1000, Math.round(pollBackoff * 2.5)));
    schedulePoll(pollBackoff);
  }
}

async function forwardAction(name, payload = {}) {
  const host = currentHost();
  if (!host) return { ok: false, code: 'PET_HOST_MISSING', error: '还没连上 GENZAI 宿主' };
  try {
    const res = await fetch(hostRoute(host, '/action'), {
      method: 'POST',
      headers: { 'x-pet-token': host.token, 'content-type': 'application/json' },
      body: JSON.stringify({ action: String(name || ''), ...(payload && typeof payload === 'object' ? payload : {}) }),
      signal: AbortSignal.timeout(3000),
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return data || { ok: res.ok };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 160) };
  }
}

// ── P66-S4：眼睛（前台/截图）与宿主的窄通道 ────────────────────────────────
// 全部带 x-pet-token；body 里只有标题/进程名（前台）或**打码后**的 PNG（截图）。
// 不把 token / 标题 / OCR 文本写进日志。
async function postHost(route, body, timeoutMs = 8000) {
  const host = currentHost();
  if (!host) return { ok: false, code: 'PET_HOST_MISSING' };
  try {
    const res = await fetch(hostRoute(host, route), {
      method: 'POST',
      headers: { 'x-pet-token': host.token, 'content-type': 'application/json' },
      body: JSON.stringify(body && typeof body === 'object' ? body : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return data || { ok: res.ok };
  } catch {
    return { ok: false, code: 'PET_HOST_OFFLINE' };
  }
}

// ── P71-S8：电脑权限（租约快照/倒计时/授权/收回/先问确认；全部走宿主 /pet-api/computer/*）──
const COMPUTER_ACTION_TEXT = Object.freeze({
  operate: '电脑操作',
  payment: '付款/银行/支付', credentials: '密码/验证码', system_security: '系统安全/UAC/锁屏/注册表',
  delete: '删除/格式化/清空回收站', install: '安装/卸载软件', system_change: '修改系统设置/关机重启',
  external_send: '对外发送/提交表单', login: '登录账号', privacy: '查看隐私文件/聊天记录',
  paid_action: '付费模型/收费生成/开通套餐或订阅',
});

function computerActionText(kind) {
  return COMPUTER_ACTION_TEXT[String(kind || '')] || '电脑操作';
}

// ── P71-S9：电脑任务态（与宿主 status().task 对应；只状态/步数/≤120 字摘要，不落本地文件）──
const COMPUTER_TASK_STATES = Object.freeze(['idle', 'queued', 'running', 'waiting_confirm', 'paused', 'done', 'failed', 'interrupted', 'expired']);
const COMPUTER_TASK_ACTIVE = Object.freeze(['queued', 'running', 'waiting_confirm', 'paused']);
const COMPUTER_TASK_STATE_TEXT = Object.freeze({
  idle: '无任务', queued: '排队中', running: '进行中', waiting_confirm: '等你确认',
  paused: '已暂停', done: '已完成', failed: '失败', interrupted: '已中断', expired: '已过期',
});
const COMPUTER_TASK_REASON_TEXT = Object.freeze({
  right_click: '右键急停', task_cancel: '主人取消', menu: '菜单收回', tray: '托盘收回', page: '页面收回',
  expired: '授权到期', idle: '授权空闲收回', lock: '锁屏', suspend: '系统休眠', shutdown: 'DSH 退出',
  character_switch: '换角色', pet_quit: '桌宠退出', pet_stop: '停止桌宠', pet_restart: '重启桌宠',
  manual: '手动收回', invalid: '授权失效', lease_lost: '授权失效', delivery_failed: '投递失败',
  step_limit: '步数用完', task_timeout: '任务超时', pause: '主人暂停', reported: '主循环报告',
});
const COMPUTER_TASK_PROGRESS_GAP_MS = 12000;

function computerTaskStateText(state) {
  return COMPUTER_TASK_STATE_TEXT[String(state || '')] || String(state || '');
}

function computerTaskReasonText(reason) {
  return COMPUTER_TASK_REASON_TEXT[String(reason || '')] || '';
}

/** 只认白名单字段，截断/去控制符（宿主给的摘要最多 120 字）。 */
function normalizeComputerTask(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const state = COMPUTER_TASK_STATES.includes(String(raw.state || '')) ? String(raw.state) : 'idle';
  return {
    id: String(raw.id || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48),
    source: String(raw.source || 'unknown').replace(/[^A-Za-z0-9_]/g, '').slice(0, 24) || 'unknown',
    state,
    active: raw.active === true,
    step: Math.max(0, Math.round(Number(raw.step) || 0)),
    totalSteps: Math.min(50, Math.max(0, Math.round(Number(raw.totalSteps) || 0))),
    summary: String(raw.summary || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120),
    code: String(raw.code || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 48),
    reason: String(raw.reason || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 32),
    startedAt: Number(raw.startedAt) || 0,
    endedAt: Number(raw.endedAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    remainingMs: Math.max(0, Number(raw.remainingMs) || 0),
  };
}

function computerTaskIsActive(task) {
  return Boolean(task && COMPUTER_TASK_ACTIVE.includes(task.state));
}

function computerTaskProgressText(task) {
  const step = Math.max(0, Math.round(Number(task?.step) || 0));
  const total = Math.max(0, Math.round(Number(task?.totalSteps) || 0));
  if (!step && !total) return '';
  return total ? `第 ${step} 步 / 共 ${total} 步` : `第 ${step} 步（已做）`;
}

/** 本地倒计时：以宿主给的 expiresAt 为准（serverTime 只做展示）。 */
function computerRemainingMs() {
  if (computerStatus.active !== true) return 0;
  const expiresAt = Number(computerStatus.expiresAt) || 0;
  if (expiresAt > 0) return Math.max(0, expiresAt - Date.now());
  return Math.max(0, Number(computerStatus.remainingMs) || 0);
}

function computerCountdownText(ms = computerRemainingMs()) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function computerSnapshot() {
  const pending = computerStatus.pendingAsk && typeof computerStatus.pendingAsk === 'object' ? computerStatus.pendingAsk : null;
  const task = normalizeComputerTask(computerStatus.task);
  return {
    ...computerStatus,
    active: computerStatus.active === true,
    remainingMs: computerRemainingMs(),
    countdown: computerCountdownText(),
    pendingAsk: pending ? { ...pending } : null,
    task: task ? { ...task } : null,
  };
}

/**
 * 合并宿主租约快照：只认白名单字段；有效状态变化时通知角色窗/菜单/托盘并弹一句气泡。
 * @param {object} next 宿主 /status 或 /computer/* 返回的 computer 快照
 */
function applyComputerStatus(next) {
  if (!next || typeof next !== 'object') return;
  const prevActive = computerStatus.active === true;
  const prevKey = computerStatusKey;
  const prevPending = computerStatus.pendingAsk && typeof computerStatus.pendingAsk === 'object' ? String(computerStatus.pendingAsk.actionKind || '') : '';
  const prevTask = normalizeComputerTask(computerStatus.task);
  const prevTaskKey = computerTaskKey;
  const pending = next.pendingAsk && typeof next.pendingAsk === 'object'
    ? {
      actionKind: String(next.pendingAsk.actionKind || '').slice(0, 32),
      at: Number(next.pendingAsk.at) || 0,
      expiresAt: Number(next.pendingAsk.expiresAt) || 0,
    }
    : null;
  const task = Object.prototype.hasOwnProperty.call(next, 'task') ? normalizeComputerTask(next.task) : prevTask;
  computerStatus = {
    ...computerStatus,
    ...next,
    active: next.active === true,
    code: String(next.code || '').slice(0, 48),
    reason: String(next.reason || '').slice(0, 32),
    leaseId: String(next.leaseId || '').slice(0, 64),
    expiresAt: Number(next.expiresAt) || 0,
    grantedAt: Number(next.grantedAt) || 0,
    remainingMs: Number(next.remainingMs) || 0,
    idleRemainingMs: Number(next.idleRemainingMs) || 0,
    taskRemainingMs: Number(next.taskRemainingMs) || 0,
    stepsUsed: Number(next.stepsUsed) || 0,
    stepsLeft: Number(next.stepsLeft) || 0,
    maxSteps: Number(next.maxSteps) || Number(computerStatus.maxSteps) || 20,
    pendingAsk: pending,
    budget: next.budget && typeof next.budget === 'object' ? { ...next.budget } : computerStatus.budget,
    serverTime: Number(next.serverTime) || Date.now(),
    // P71-S9：任务态（白名单归一；无 task 字段时沿用上一次，避免 /computer/revoke 等回包把任务丢掉）。
    task,
  };
  const active = computerStatus.active === true;
  const pendingKind = pending ? String(pending.actionKind || '') : '';
  const key = `${active}|${computerStatus.reason}|${pendingKind}`;
  const taskKey = task ? `${task.id}|${task.state}|${task.step}|${task.totalSteps}|${task.summary}|${task.code}|${task.reason}` : 'none';
  send('pet:lease-state', active);
  if (active !== prevActive) {
    if (active) {
      showReactionBubble(`已授权 · 剩余 ${computerCountdownText()}（再点菜单「电脑权限」图标可立即收回）`);
      log('电脑权限：已授权');
    } else if (prevActive) {
      const why = computerStatus.reason || computerStatus.code || 'revoked';
      const taskState = String(task?.state || '');
      const taskReason = computerTaskReasonText(task?.reason || '');
  // P71-S9：收回/到期同时给任务回执（interrupted/expired）；菜单/托盘/页面收回等带原因（右键不再触发收回）。
      const text = why === 'expired'
        ? (taskState === 'expired' ? '电脑权限到期，电脑任务已过期' : '电脑权限到期，已自动收回')
        : why === 'idle'
          ? (taskState === 'expired' ? '连续 2 分钟没有电脑动作，电脑权限已收回，电脑任务已过期' : '连续 2 分钟没有电脑动作，电脑权限已自动收回')
          : why === 'lock' ? '锁屏了，电脑权限已收回（已中止当前电脑任务）'
            : why === 'suspend' ? '系统休眠，电脑权限已收回（已中止当前电脑任务）'
              : why === 'character_switch' ? '换了角色，电脑权限已收回（已中止当前电脑任务）'
                : taskState === 'interrupted'
                  ? `电脑任务已中断${taskReason ? `（${taskReason}）` : ''} · 电脑权限已收回`
                  : '电脑权限已收回（已中止当前电脑任务）';
      showReactionBubble(text);
      log(`电脑权限：已收回（${why}）`);
    }
    rebuildTray();
  }
  if (key !== prevKey) {
    if (pendingKind && pendingKind !== prevPending) {
      showReactionBubble(pendingKind === 'paid_action'
        ? `她想做付费动作「${computerActionText(pendingKind)}」，需要你点「允许这一步」（只放行当前这一步，不等于金额封顶；优先让她走 home_capability 受控通道）`
        : `她想做「${computerActionText(pendingKind)}」，需要你点「允许这一步」`);
    }
    sendMenuState({ computer: computerSnapshot() });
    rebuildTray();
  }
  if (taskKey !== prevTaskKey) {
    handleComputerTaskChange(prevTask, task, { active, prevActive });
    sendMenuState({ computer: computerSnapshot() });
    rebuildTray();
  }
  try { syncComputerTaskForm(prevTask, task, active); } catch {}
  computerStatusKey = key;
  computerTaskKey = taskKey;
}

/**
 * P71-S9：任务态变化 → 气泡回执（去重；同一任务同一状态不重复；启动/重连不重放历史终态）。
 * 进度气泡限频（≥12 秒一条），避免每步刷屏；菜单/页面/状态接口始终是最新值。
 */
function handleComputerTaskChange(prevTask, task, { active = false, prevActive = false } = {}) {
  if (!task) return;
  const nowState = String(task.state || 'idle');
  const wasState = String(prevTask?.state || 'idle');
  const wasActive = computerTaskIsActive(prevTask);
  const nowActive = computerTaskIsActive(task);
  const now = Date.now();
  const say = (text) => {
    if (!text) return;
    computerTaskBubbleAt = now;
    showReactionBubble(text);
  };
  // 启动/重连后首次看到任务：只在进行中时提示当前状态，不重放旧完成/中断回执。
  if (!prevTask) {
    if (!nowActive) return;
    if (nowState === 'paused') say('电脑任务已暂停（菜单/页面可点继续）');
    else if (nowState === 'queued') say('电脑任务已排上，等主循环开始');
    else if (nowState === 'running') {
      const prog = computerTaskProgressText(task);
      say(`电脑任务进行中${prog ? `：${prog}` : ''}（菜单「电脑权限」再点=立即收回）`);
    }
    return;
  }
  if (nowActive && !wasActive) {
    if (nowState === 'paused') say('电脑任务已暂停（菜单/页面可点继续）');
    else if (nowState === 'queued') say('电脑任务已排上，等主循环开始');
    else if (nowState === 'waiting_confirm') { /* 待确认气泡由 pendingAsk 提示 */ }
    else say(`电脑任务开始${task.totalSteps ? `（预计 ${task.totalSteps} 步）` : ''}，要停就在菜单再点「电脑权限」`);
    return;
  }
  if (nowActive && wasActive) {
    if (nowState !== wasState) {
      if (nowState === 'paused') say('电脑任务已暂停（菜单/页面可点继续）');
      else if (wasState === 'paused' && (nowState === 'running' || nowState === 'queued')) say('电脑任务已继续');
      else if (nowState === 'waiting_confirm') { /* pendingAsk */ }
      else if (nowState === 'running' && wasState === 'queued') say(`电脑任务开始进行${task.totalSteps ? `（预计 ${task.totalSteps} 步）` : ''}`);
      return;
    }
    if (nowState === 'running' && prevTask.step !== task.step && now - computerTaskBubbleAt >= COMPUTER_TASK_PROGRESS_GAP_MS) {
      const prog = computerTaskProgressText(task);
      if (prog) say(`电脑任务：${prog}`);
    }
    return;
  }
  // 进行中 → 终态（done/failed 由主循环报告；interrupted/expired 多与收回同时发生，由“已收回”气泡带任务文案）。
  if (wasActive && !nowActive) {
    if (nowState === 'done') say(`电脑任务完成${task.summary ? `：${task.summary}` : ''}`);
    else if (nowState === 'failed') say(`电脑任务没做成${task.code ? `（${task.code}）` : ''}${task.summary ? `：${task.summary}` : ''}；不会自动重试`);
    else if (nowState === 'interrupted') {
      if (active === true || !prevActive) {
        const reason = computerTaskReasonText(task.reason);
        say(`电脑任务已中断${reason ? `（${reason}）` : ''}`);
      }
    } else if (nowState === 'expired') {
      if (active === true || !prevActive) say('电脑任务已过期（授权到期/空闲收回）');
    }
  }
}

/**
 * P71-S9 与 S5 形态互锁：电脑任务开始（pro→flash；仅 flash 可用且不在鲸鱼/动作链/飞行中时），
 * 任务结束/中断（flash→pro）。不抢主循环显式指令：只在当前是 pro/flash 且空闲时自动切；
 * 鲸鱼 / 链中 / 飞行中一律不动。
 */
function syncComputerTaskForm(prevTask, task, leaseActive = false) {
  const wasActive = computerTaskIsActive(prevTask);
  const nowActive = computerTaskIsActive(task) && leaseActive === true;
  if (!wasActive && nowActive) {
    if (currentForm() !== 'pro' || !flashAvailable() || actionChain || flight) return;
    const res = setSkinForm('flash', 'computer-task');
    if (res?.ok === true && res.changed === true) log('电脑任务：自动切到 flash');
    return;
  }
  if (wasActive && !nowActive) {
    if (currentForm() !== 'flash' || actionChain || flight) return;
    const res = setSkinForm('pro', 'computer-task-end');
    if (res?.ok === true && res.changed === true) log('电脑任务结束：自动回 pro');
  }
}

/** 宿主电脑权限 POST：lease（grant/renew/revoke/approval）；失败统一回 {ok:false,code,error}。 */
async function computerHostPost(route, body, timeoutMs = 6000) {
  // 只给隔离自检：注入宿主回包（真实运行 computerTestHostPost 永远 null → 走真实 postHost）。
  if (typeof computerTestHostPost === 'function') {
    const fake = await computerTestHostPost(String(route || ''), body && typeof body === 'object' ? body : {});
    if (fake && typeof fake === 'object' && fake.ok !== false) applyComputerStatus(fake);
    return fake;
  }
  const result = await postHost(route, body, timeoutMs);
  if (result && typeof result === 'object' && result.ok !== false) applyComputerStatus(result);
  return result;
}

async function computerGrantOrRenew(action = 'grant', source = 'menu') {
  return computerHostPost('/computer/lease', { action, source });
}

async function computerRevokeLease(reason = 'manual', source = 'menu') {
  return computerHostPost('/computer/revoke', { reason, source });
}

async function computerDecideApproval(decision = 'deny') {
  return computerHostPost('/computer/approval', { decision }, 4000);
}

/** P71-S9：暂停/继续/取消电脑任务（宿主 /computer/task；取消=中止 + 收回授权）。 */
async function computerTaskAction(action = '', source = 'pet') {
  return computerHostPost('/computer/task', { action: String(action || ''), source: String(source || 'pet') }, 6000);
}

/**
 * P71-S9 安全策略：她看不见时（隐藏 / 全屏自动隐藏）不让电脑任务在后台继续动电脑——自动暂停当前任务
 * （不收回授权；主人回到她身边后在菜单/页面/托盘点「继续任务」或「取消任务」）。已暂停/无任务/未授权时不做事。
 */
function pauseComputerTaskIfActive(source = 'hidden') {
  const task = normalizeComputerTask(computerStatus.task);
  if (!computerTaskIsActive(task) || task.state === 'paused' || computerStatus.active !== true) return;
  void (async () => {
    const result = await computerTaskAction('pause', String(source || 'hidden'));
    if (result && result.ok === false) log(`电脑任务自动暂停失败（${String(result.code || 'unknown')}）`);
    else log(`电脑任务自动暂停（${source}）`);
  })();
}

// ── P66-S5：功能键 / 设置 / 说话 ──────────────────────────────────────────
// 菜单窗默认不聚焦；从快捷键打开时才临时可聚焦（Tab/Enter 可用）。
// 设置写入只走宿主 POST /pet-api/settings（pet-config 原子写），桌宠本地不直接写。
function sendTo(win, channel, payload) {
  if (!win || win.isDestroyed()) return;
  try { win.webContents.send(channel, payload); } catch {}
}

function settingsSnapshot() {
  const local = loadSettings();
  if (!hostSettings || typeof hostSettings !== 'object') return local;
  return {
    ...local,
    ...hostSettings,
    formSizes: { ...(local.formSizes || {}), ...(hostSettings.formSizes || {}) },
    menu: { ...(local.menu || {}), ...(hostSettings.menu || {}) },
    quiet: { ...(local.quiet || {}), ...(hostSettings.quiet || {}) },
    talk: { ...(local.talk || {}), ...(hostSettings.talk || {}) },
    eyes: { ...(local.eyes || {}), ...(hostSettings.eyes || {}) },
    motionGraph: { ...(local.motionGraph || {}), ...(hostSettings.motionGraph && typeof hostSettings.motionGraph === 'object' ? hostSettings.motionGraph : {}) },
  };
}

function workAreaForRect(rect) {
  try {
    const point = { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
    return screen.getDisplayNearestPoint(point).workArea;
  } catch {
    return primaryWorkArea();
  }
}

/** 布局用的角色矩形：测试时角色窗在 -32000，给它一个正常右下角位置，截图布局才像真机。 */
function layoutCharacterRect() {
  const area = primaryWorkArea();
  const size = targetWindowSize();
  if (TEST_MODE) {
    return {
      x: area.x + area.width - size.width - 24,
      y: area.y + area.height - size.height - 24,
      width: size.width,
      height: size.height,
    };
  }
  if (!characterWindow || characterWindow.isDestroyed()) {
    return { x: area.x + area.width - size.width - 24, y: area.y + area.height - size.height - 24, width: size.width, height: size.height };
  }
  const b = typeof characterWindow.getContentBounds === 'function' ? characterWindow.getContentBounds() : characterWindow.getBounds();
  return { x: b.x, y: b.y, width: b.width, height: b.height };
}

/** 测试时不把辅助窗放到真实桌面；布局仍按正常屏幕算。 */
function applyShellPosition(win, point) {
  if (!win || win.isDestroyed()) return;
  try {
    if (TEST_MODE) win.setPosition(-32000, -32000);
    else win.setPosition(Math.round(point.x), Math.round(point.y));
  } catch {}
}

// ── P68-S2：人形 / 小鲸鱼形态（同一角色窗、同一 300×340 画布）───────────────
// 形态归主进程（菜单“隐藏”→鲸鱼、鲸鱼左双击→人形、重启沿用 state.json.form）；
// 位置：人形仍走地面/position，鲸鱼走 state.json 的 whale:{x,y,displayId}（可拖、重启回原位）。
// 几何全部来自 renderer/engine/whale-renderer.js（与 canvas 绘制同一份常量，别写两套）。
function displayIdForPoint(point) {
  try {
    const display = screen.getDisplayNearestPoint({
      x: Math.round(Number(point && point.x) || 0),
      y: Math.round(Number(point && point.y) || 0),
    });
    return String(display.id);
  } catch {
    try { return String(screen.getPrimaryDisplay().id); } catch { return ''; }
  }
}

/** 鲸鱼窗口尺寸：窗口=鲸鱼本体可见框 × 鲸鱼大小（按所在屏限高）。 */
function whaleWindowSize() {
  return targetWindowSizeFor('whale', { settings: settingsSnapshot() });
}

/**
 * P71-S12：targetWindowSizeFor 返回的是扁平尺寸（width/height），不是旧的 { windowSize } 包装。
 * 鲸鱼所有入口（夹取/记住位置/原地落点/进鲸鱼/回人形）都用这里取 { width, height }，
 * 避免 undefined 导致：菜单「隐藏」抛 TypeError 半切形态、鲸鱼窗没缩到本体、按默认 96×80 错误夹取。
 */
function whaleWindowBox() {
  const info = whaleWindowSize();
  return { width: info.width, height: info.height };
}

/**
 * P71-S5 R20：把鲸鱼窗口位置按**本体可见框**夹进所在屏的整块 display.bounds
 * （含任务栏/四角；不是 300×340 整窗对工作区）。DPI/多屏拔插/换分辨率/负坐标副屏都走这里。
 * x/y 是鲸鱼窗口左上角（窗口=鲸鱼本体）。
 */
function clampWhalePosition(x, y, displayId) {
  const sizeInfo = whaleWindowSize();
  let displays = [];
  try { displays = activeDisplays(); } catch { displays = []; }
  let primaryId = '';
  try { primaryId = activePrimaryId(); } catch { primaryId = ''; }
  const res = formGeometry.clampWhaleTarget({
    x: Number(x), y: Number(y),
    size: { width: sizeInfo.width, height: sizeInfo.height },
    displays,
    primaryId,
    displayId: displayId ? String(displayId) : '',
  });
  return {
    x: res.x,
    y: res.y,
    clamped: res.clamped,
    displayId: res.displayId,
    bounds: res.bounds,
    size: res.size,
  };
}

function saveWhaleState(point, reason) {
  const src = point && typeof point === 'object' ? point : {};
  return saveState({
    whale: {
      x: Math.round(Number(src.x) || 0),
      y: Math.round(Number(src.y) || 0),
      displayId: String(src.displayId || ''),
    },
    ...(reason ? { formReason: String(reason).slice(0, 40) } : {}),
  });
}

/**
 * 记住的鲸鱼位置（P71-S5 R20）：state.whale 有效就用（按保存屏，仍在；否则最近屏）夹回**整屏 bounds**；
 * 没有就人形所在屏整屏右下（留 24px）；人形位置也没有就主屏右下。
 */
function rememberedWhalePosition() {
  const state = readState();
  const size = whaleWindowBox();
  let displays = [];
  try { displays = electronDisplaysFull(); } catch {}
  let primaryId = '';
  try { primaryId = String(screen.getPrimaryDisplay().id); } catch {}
  const human = contentBoundsNow();
  const res = formGeometry.rememberedWhaleTarget({
    state,
    displays,
    primaryId,
    size,
    humanRect: human,
    pointFromState: whaleRender.pointFromState,
  });
  return {
    x: res.x,
    y: res.y,
    clamped: res.clamped === true,
    displayId: res.displayId,
    source: res.source,
  };
}

/** 菜单/气泡的视觉锚点：P71-S5 起角色窗内容区就是画面本身（鲸鱼窗=鲸鱼本体），所以都用窗口可见框。 */
function visualCharacterRect() {
  const base = layoutCharacterRect();
  return base;
}

/**
 * P68-S3 / P71-S5：菜单「隐藏」的**原地**落点 = 人形当前窗口的底部中心（鲸鱼底边留 12px，和旧观感一致），
 * 再按鲸鱼本体可见框夹回整屏可见区。落点照样写进 state.json（saveWhaleState），重启仍能恢复。
 */
function inPlaceWhaleTarget() {
  const box = contentBoundsNow();
  if (!box) return rememberedWhalePosition();
  const size = whaleWindowBox();
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const x = Math.round(box.x + (box.width - size.width) / 2);
  const y = Math.round(box.y + box.height - size.height - 12);
  const clamped = clampWhalePosition(x, y, displayIdForPoint(center));
  return {
    x: clamped.x,
    y: clamped.y,
    clamped: clamped.clamped,
    displayId: clamped.displayId,
    source: 'in-place',
  };
}

/** 人形收起 → 桌面留下小鲸鱼（默认记住的位置；菜单“隐藏”走 inPlace 原地）。 */
function enterWhaleForm(reason = 'menu', options = {}) {
  if (!characterWindow || characterWindow.isDestroyed()) return { ok: false, code: 'PET_WHALE_NO_WINDOW' };
  if (userHidden || hiddenByFullscreen || desktopLocked || desktopFullscreen) {
    return { ok: false, code: 'PET_WHALE_BLOCKED', reason: userHidden ? 'hidden' : (hiddenByFullscreen ? 'fullscreen' : 'desktop') };
  }
  if (petForm === 'whale') return { ok: true, form: petForm, already: true };
  closeMenu('to-whale');
  hideWrench('to-whale');
  hideBubble('to-whale');
  // P71-S5：进鲸鱼 = 形态变化；中止依赖人形的动作链/飞行。
  if (actionChain) abortActionChain('form-change');
  if (flight) stopFlight('to-whale', { settle: false, sendIdle: false });
  stopMotion('to-whale', { snap: true, sendIdle: false });
  stopFollow('to-whale');
  const before = contentBoundsNow();
  if (before) {
    // 人形原来的位置写回 state.json（从鲸鱼变回来时还站那时的地方）。
    humanRestorePoint = { x: before.x, y: before.y };
    const humanGround = resolveGroundNow('taskbar', before.x);
    rememberGround(humanGround);
    saveGroundState(humanGround, 'to-whale');
  }
  hitMask = null;
  petForm = 'whale';
  airborne = null;
  saveState({ form: 'whale' });
  formCtl.setCurrent('whale', `to-whale:${reason}`);
  const inPlace = options && options.inPlace === true;
  const target = inPlace ? inPlaceWhaleTarget() : rememberedWhalePosition();
  // P71-S5 R19/R20：鲸鱼窗 = 鲸鱼本体可见框 × 鲸鱼大小（不再是 300×340 里贴底那只）。
  setCharacterContentSize(whaleWindowBox(), `to-whale:${reason}`);
  if (!TEST_MODE) applyContentPosition(target.x, target.y);
  saveWhaleState({ x: target.x, y: target.y, displayId: target.displayId }, `to-whale:${reason}`);
  send('pet:form', 'whale');
  try { motionSyncForm('enter-whale'); } catch { /* 动作图不可用不影响鲸鱼形态 */ }
  if (!characterWindow.isVisible()) { try { characterWindow.showInactive(); } catch {} }
  rebuildTray();
  log(`形态 → 小鲸鱼（${reason}；x=${target.x} y=${target.y}，${target.source}${target.clamped ? '，已夹回可见区' : ''}）`);
  return {
    ok: true, form: 'whale', x: target.x, y: target.y,
    source: target.source, clamped: target.clamped === true, displayId: target.displayId,
  };
}

/** 小鲸鱼 → 人形（左键双击 / 菜单“隐藏”再点）；回到她原来的地面位置。
 *  options.baseX：用鲸鱼当前 x 作为人形站位（菜单原地切换用；不传就按原来记住的人形位置）。 */
function restoreHumanForm(reason = 'whale-double', options = {}) {
  if (petForm !== 'whale') return { ok: false, code: 'PET_FORM_ALREADY_HUMAN' };
  const box = contentBoundsNow();
  if (box) {
    const clamped = clampWhalePosition(box.x, box.y);
    saveWhaleState({ x: clamped.x, y: clamped.y, displayId: clamped.displayId }, `to-human:${reason}`);
  }
  closeMenu('to-human');
  hideWrench('to-human');
  hideBubble('to-human');
  hitMask = null;
  petForm = 'human';
  airborne = null;
  // P71-S5：从鲸鱼回人形统一从 pro 身体开始（pro 就是 flash-like 主皮肤时随 currentForm）。
  skinForm = 'pro';
  adoptSkinContext(PRO_CONTEXT);
  formCtl.setCurrent(currentForm(), `from-whale:${reason}`);
  saveState({ form: 'human' });
  // 窗口先按人形尺寸恢复，再贴地面（脚底/命中/气泡都按新内容区算）。
  setCharacterContentSize(targetWindowSize(), `from-whale:${reason}`);
  send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
  send('pet:form', 'human');
  try { motionSyncForm('restore-human'); } catch { /* 动作图不可用不影响人形恢复 */ }
  const state = readState();
  const savedX = state && state.position && Number.isFinite(Number(state.position.x)) ? Number(state.position.x) : null;
  const baseX = options && Number.isFinite(Number(options.baseX)) ? Number(options.baseX) : null;
  const restoreX = baseX != null ? baseX : (humanRestorePoint && Number.isFinite(Number(humanRestorePoint.x)) ? humanRestorePoint.x : savedX);
  const resolved = resolveGroundNow('taskbar', restoreX != null ? restoreX : undefined);
  rememberGround(resolved);
  if (!TEST_MODE) applyContentPosition(resolved.x, resolved.y);
  saveGroundState(resolved, `from-whale:${reason}`);
  humanRestorePoint = null;
  if (!characterWindow.isVisible() && !userHidden && !hiddenByFullscreen) {
    try { characterWindow.showInactive(); } catch {}
  }
  rebuildTray();
  // P77-FIX2：回人形后按主人的形态偏好落位（只用 flash 时直接换 flash 身体）。
  try { applyFormModePreference('restore-human'); } catch { /* 下次设置/动作再落位 */ }
  log(`形态 → 人形（${reason}；x=${resolved.x} y=${resolved.y}）`);
  return { ok: true, form: 'human', x: resolved.x, y: resolved.y };
}

/** 启动时按 state.json.form 决定形态（隐藏态重启仍是小鲸鱼、原位置）。 */
function applyStartupForm() {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  if (petForm !== 'whale') {
    formCtl.setCurrent(currentForm(), 'startup-body');
    send('pet:form', 'human');
    formPlacementReady = true;
    return;
  }
  formCtl.setCurrent('whale', 'startup');
  const target = rememberedWhalePosition();
  if (!TEST_MODE) applyContentPosition(target.x, target.y);
  saveWhaleState({ x: target.x, y: target.y, displayId: target.displayId }, 'startup-whale');
  send('pet:form', 'whale');
  lastStartupWhale = { x: target.x, y: target.y, source: target.source, clamped: target.clamped === true, displayId: target.displayId };
  rebuildTray();
  formPlacementReady = true;
  log(`启动形态：小鲸鱼（x=${target.x} y=${target.y}，${target.source}${target.clamped ? '，已夹回可见区' : ''}）`);
}


function modelSummary() {
  const skin = skinPayload();
  const skinNote = skin ? { id: skin.id, name: skin.name, backend: skin.backend, live2d: skin.backends.live2d.ok, frame: skin.backends.frame.ok } : null;
  if (FRAME_PACK.ok) {
    return {
      id: FRAME_PACK.id,
      name: skin ? skin.name : FRAME_PACK.name,
      backend: 'frame',
      label: skin ? `皮肤 ${skin.id} · 逐帧动作包` : '逐帧动作包',
      actions: FRAME_PACK.actions.map((item) => ({ id: item.id, label: item.label, loop: item.loop, oneShot: item.oneShot })),
      framePack: true,
      skin: skinNote,
    };
  }
  return {
    id: MODEL ? MODEL.id : 'placeholder',
    name: skin ? skin.name : (MODEL ? MODEL.name : '占位小鱼'),
    backend: MODEL ? MODEL.backend : 'placeholder',
    label: '网格/占位（未导入帧包）',
    actions: [],
    framePack: false,
    skin: skinNote,
    reason: FRAME_PACK.reason || '',
  };
}

function menuPayload(place) {
  const settings = settingsSnapshot();
  const room = Math.max(0, place.arcAbove ? place.anchorY - 28 : MENU_WINDOW.height - place.anchorY - 28);
  const radius = Math.max(70, Math.min(menuCore.ARC.radius, room));
  return {
    anchor: { x: place.anchorX, y: place.anchorY },
    arcAbove: place.arcAbove,
    startDeg: place.startDeg,
    endDeg: place.endDeg,
    radius,
    width: MENU_WINDOW.width,
    height: MENU_WINDOW.height,
    icons: menuCore.ICONS,
    mousePermission: menuCore.MOUSE_PERMISSION,
    settings,
    focus: desktopFocus,
    tooltips: settings.menu?.tooltips !== false,
    activation: settings.menu?.activation || menuCore.DEFAULT_ACTIVATION,
    hotkey: menuCore.HOTKEY,
    model: modelSummary(),
    // P71-S5：菜单里的形态/大小显示（三个滑杆读 settings.formSizes，这里给当前生效/是否按屏限高）。
    form: formStatusPayload(),
    // P71-S7：菜单只读显示她现在是不是在好奇/自己找事/离开（不含应用名/标题）。
    autonomyState: { ...petAutonomyState },
    // P71-S8：电脑权限（已授权/倒计时/待确认步骤；只读快照）。
    computer: computerSnapshot(),
    chat: { history: chatHistory.slice(-3) },
    keyboard: menuKeyboard,
    testMode: TEST_MODE,
  };
}

function sendMenuState(extra = {}) {
  if (!menuOpen) return;
  sendTo(menuWindow, 'pet:menu-state', {
    settings: settingsSnapshot(),
    focus: desktopFocus,
    form: formStatusPayload(),
    autonomyState: { ...petAutonomyState },
    computer: computerSnapshot(),
    view: menuView,
    ...extra,
  });
}

function menuToast(text, tone = 'info') {
  menuLastToast = { text: String(text || '').slice(0, 160), tone: String(tone || 'info'), at: Date.now() };
  sendTo(menuWindow, 'pet:menu-toast', { text: String(text || '').slice(0, 160), tone });
  if (menuToastTimer) { clearTimeout(menuToastTimer); menuToastTimer = null; }
  if (menuOpen) {
    menuToastTimer = setTimeout(() => {
      menuToastTimer = null;
      sendTo(menuWindow, 'pet:menu-toast', { text: '', tone });
    }, 1800);
    menuToastTimer.unref?.();
  }
}

// ── 设置缓存 / 热应用 ────────────────────────────────────────────────────
let lastAppliedSettingsJson = '';
// P77-FIX2：主人选的形态（auto/pro/flash）。只在拿宿主设置后改；本身不另存第二份。
let formMode = 'auto';
let formModeInitialized = false;
// 想用 flash 但 flash 不可用时的原因（报告/页面/菜单如实显示；空 = 无回退）。
let formModeFallbackReason = '';

function applyLocalSettings(settings, reason = 'sync') {
  const src = settings && typeof settings === 'object' ? settings : settingsSnapshot();
  const localCfg = loadSettings();
  // 宿主设置是主源；缺 skin 段时保留本机文件里的皮肤（测试假宿主/旧缓存不把皮肤冲掉）。
  const cfg = { ...localCfg, ...src, skin: src.skin && typeof src.skin === 'object' ? src.skin : localCfg.skin };
  const skin = cfg.skin && typeof cfg.skin === 'object' ? cfg.skin : {};
  // P71-S5：三形态大小以原始设置（formSizes 或旧 scale）解析；进变更检测，菜单滑杆/页面改完 5 秒内热应用。
  const formSizes = formGeometry.resolveFormSizes({ ...localCfg, ...src });
  cfg.formSizes = formSizes;
  const nextFormMode = formManager.normalizeFormMode(cfg.formMode);
  // P67-S5：皮肤后端/过渡也进变更检测——页面切后端要在 5 秒内热应用（不重启桌宠）。
  const skinKey = `${skin.id || ''}|${skin.backend || 'auto'}|${Number(skin.transitionMs) || 200}`;
  const json = JSON.stringify({
    scale: cfg.scale, formSizes, formMode: nextFormMode, opacity: cfg.opacity, alwaysOnTop: cfg.alwaysOnTop, clickThrough: cfg.clickThrough, skin: skinKey,
    motionGraph: motionGraphSettings(cfg).enabled + '|' + motionGraphSettings(cfg).auto + '|' + motionGraphSettings(cfg).pack + '|' + motionGraphSettings(cfg).tempo,
    autonomyEnabled: !(cfg.autonomy && cfg.autonomy.enabled === false),
  });
  if (json === lastAppliedSettingsJson) return;
  const prevApplied = lastAppliedSettingsJson;
  lastAppliedSettingsJson = json;
  const prevFormMode = formMode;
  formMode = nextFormMode;
  const sizesChanged = !prevApplied || JSON.stringify(JSON.parse(prevApplied).formSizes || null) !== JSON.stringify(formSizes);
  // P70-S5 phase 2：用户改皮肤 id/后端才重走请求皮肤链（运行中回退不改设置、不被 5 秒轮询拉回）。
  const requestedId = requestedSkinIdForSettings(cfg);
  const requestedBackend = ['auto', 'frame', 'live2d', 'hybrid'].includes(String(skin.backend)) ? String(skin.backend) : 'auto';
  const requestedKey = `${requestedId}|${requestedBackend}`;
  if (requestedKey !== LAST_REQUESTED_SKIN_KEY) {
    LAST_REQUESTED_SKIN_KEY = requestedKey;
    const before = activeSkinIdForDiag();
    // P71-S5：解析的是 pro 槽；当前若是 flash 形态，解析完再把 flash 上下文换回来（不打断当前画面）。
    resolveSkinContext(requestedId, { reason: 'settings' });
    PRO_CONTEXT = captureSkinContext();
    ACTIVE_CONTEXT = PRO_CONTEXT;
    FLASH_BROKEN_AT = 0;
    FLASH_CONTEXT = discoverFlashContext();
    formCtl.setFlashAvailable(flashAvailable(), flashReasonNow());
    if (skinForm === 'flash') {
      if (flashAvailable() && FLASH_CONTEXT) {
        adoptSkinContext(FLASH_CONTEXT);
      } else {
        // 用户的皮肤变更后 flash 不可用 → 中止依赖它的活动并回 pro。
        if (actionChain) abortActionChain('flash-unavailable');
        if (flight) stopFlight('flash-unavailable', { settle: true, sendIdle: false });
        skinForm = 'pro';
        formCtl.setCurrent(currentForm(), 'flash-unavailable');
      }
    } else {
      formCtl.setCurrent(currentForm(), 'skin-change');
    }
    const after = activeSkinIdForDiag();
    if (before !== after || SKIN_RESOLUTION.fallback) {
      log(`皮肤切换（${reason}）：请求 ${requestedId} → 实际 ${after || '占位'}${SKIN_RESOLUTION.reason ? `（${SKIN_RESOLUTION.reason}）` : ''}`);
    }
  }
  if (characterWindow && !characterWindow.isDestroyed()) {
    try { characterWindow.setOpacity(Math.max(0.2, Math.min(1, Number(cfg.opacity) || 1))); } catch {}
    try { characterWindow.setAlwaysOnTop(cfg.alwaysOnTop !== false, 'screen-saver'); } catch {}
    // 带 model：renderer 按新的 skin.backend/effectiveBackend 决定要不要切后端（帧包 ↔ Live2D ↔ 混合）。
    send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
    // P71-S5：大小改了（菜单滑杆/页面/旧 scale 迁移）→ 窗口内容区与画面一起缩放并重新贴位。
    if (sizesChanged) applyFormWindowSize(`settings:${reason}`);
  }
  ensureCoreForSkin(cfg);
  // P72-S2：动作图开关/运行包/auto 设置变化（菜单/页面/宿主 5 秒内热应用；不重启桌宠）。
  motionApplySettings(cfg, reason);
  // P77-FIX2：形态选择也是热应用——切到 auto/pro/flash 后立刻按新偏好在 pro/flash 之间落位，不重启进程。
  if ((!formModeInitialized || prevFormMode !== formMode) && characterWindow && !characterWindow.isDestroyed()) {
    formModeInitialized = true;
    try { applyFormModePreference(`settings:${reason}`); } catch (error) { log(`形态偏好应用失败：${String(error && error.message || error).slice(0, 120)}`); }
  }
  log(`热应用设置（${reason}）：scale=${cfg.scale} formSizes=${formSizes.pro}/${formSizes.flash}/${formSizes.whale} ${currentForm()}=${Math.round(targetWindowSize().scale * 100)}% opacity=${cfg.opacity} onTop=${cfg.alwaysOnTop !== false} clickThrough=${cfg.clickThrough !== false} skin=${skinKey}`);
}

/**
 * P67-S5：页面把后端切到 live2d 时，运行中的桌宠按需取 Core（本机已在 data/pet/core/ 时零联网），
 * 好了再把带 model 的配置推给 renderer；失败只记日志，renderer 留帧包，不白屏。
 */
function ensureCoreForSkin(cfg) {
  const skin = cfg && cfg.skin && typeof cfg.skin === 'object' ? cfg.skin : null;
  if (!skin || !['live2d', 'hybrid'].includes(String(skin.backend))) return;
  if (live2dCore.ok || live2dCoreBusy) return;
  live2dCoreBusy = true;
  void ensureLive2DCore().then(() => {
    live2dCoreBusy = false;
    if (live2dCore.ok && characterWindow && !characterWindow.isDestroyed()) {
      send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
    }
  }).catch(() => { live2dCoreBusy = false; });
}

function mergeSettingsCache(next) {
  if (!next || typeof next !== 'object') return;
  hostSettings = normalizeLegacySettings(next);
  hostSettingsAt = Date.now();
  applyLocalSettings(hostSettings, 'host');
  sendMenuState();
}

async function refreshHostSettings(force = false) {
  if (hostSettingsBusy) return hostSettings;
  if (!force && hostSettings && Date.now() - hostSettingsAt < 30000) return hostSettings;
  const host = currentHost();
  if (!host) return hostSettings;
  hostSettingsBusy = true;
  try {
    const res = await fetch(hostRoute(host, '/settings'), {
      headers: { 'x-pet-token': host.token },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return hostSettings;
    const data = await res.json();
    if (data && data.settings) mergeSettingsCache(data.settings);
    return hostSettings;
  } catch {
    return hostSettings;
  } finally {
    hostSettingsBusy = false;
  }
}

async function saveHostSettings(patch, reason = 'menu') {
  const host = currentHost();
  if (!host) return { ok: false, code: 'PET_HOST_MISSING', error: '还没连上 GENZAI 宿主', hint: '等宿主启动后重试' };
  if (hostSettingsBusy) return { ok: false, code: 'PET_SETTINGS_BUSY', error: '设置正在保存', hint: '等一下再改' };
  hostSettingsBusy = true;
  try {
    const res = await fetch(hostRoute(host, '/settings'), {
      method: 'POST',
      headers: { 'x-pet-token': host.token, 'content-type': 'application/json' },
      body: JSON.stringify({ settings: patch && typeof patch === 'object' ? patch : {} }),
      signal: AbortSignal.timeout(6000),
    });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || !data || data.ok === false) {
      const error = String(data?.error || `保存失败（HTTP ${res.status}）`).slice(0, 160);
      menuToast(`保存失败：${error}`, 'error');
      return { ok: false, code: data?.code || 'PET_SETTINGS_FAILED', error, hint: data?.hint || '' };
    }
    if (data.settings) mergeSettingsCache(data.settings);
    menuToast('已保存', 'ok');
    log(`设置已保存（${reason}）`);
    return { ok: true, settings: data.settings || settingsSnapshot() };
  } catch (error) {
    const message = String(error?.message ?? error).slice(0, 160);
    menuToast(`保存失败：${message}`, 'error');
    return { ok: false, code: 'PET_SETTINGS_FAILED', error: message, hint: '检查宿主是否还在运行' };
  } finally {
    hostSettingsBusy = false;
  }
}

// ── 扳手 / 菜单窗 ────────────────────────────────────────────────────────
function unregisterMenuEscape() {
  if (!menuEscapeRegistered) return;
  menuEscapeRegistered = false;
  try { globalShortcut.unregister('Escape'); } catch {}
}

function registerMenuEscape() {
  if (menuEscapeRegistered) return;
  try {
    menuEscapeRegistered = globalShortcut.register('Escape', () => {
      if (menuOpen) closeMenu('escape');
    });
  } catch {}
  if (!menuEscapeRegistered) log('Esc 全局快捷键注册失败：仍可用点空白/5s 收起');
}

function startMenuTicker() {
  if (menuTickTimer) return;
  menuTickTimer = setInterval(() => {
    const now = Date.now();
    if (menuOpen && menuCore.menuShouldAutoClose({
      openedAt: menuOpenedAt, touchedAt: menuTouchedAt, now, view: menuView,
    })) {
      closeMenu('timeout');
    } else if (!menuOpen && wrenchWindow && !wrenchWindow.isDestroyed() && wrenchWindow.isVisible()
      && menuCore.wrenchShouldAutoClose({ shownAt: wrenchShownAt, now })) {
      hideWrench('timeout');
    }
    if (!menuOpen && (!wrenchWindow || wrenchWindow.isDestroyed() || !wrenchWindow.isVisible()) && menuTickTimer) {
      clearInterval(menuTickTimer);
      menuTickTimer = null;
    }
  }, MENU_CLOSE_TICK_MS);
  menuTickTimer.unref?.();
}

function showWrench(reason = 'double') {
  if (menuOpen) return;
  if (!characterWindow || characterWindow.isDestroyed() || !characterWindow.isVisible() || userHidden) return;
  const win = ensureWrenchWindow();
  if (!win || win.isDestroyed()) return;
  const rect = layoutCharacterRect();
  const place = menuCore.wrenchPlacement({ character: rect, workArea: workAreaForRect(rect), size: WRENCH_SIZE, gap: 24 });
  wrenchShownAt = Date.now();
  startMenuTicker();
  shellReady(win, () => {
    if (win.isDestroyed() || menuOpen) return;
    applyShellPosition(win, place);
    try { win.setIgnoreMouseEvents(false, { forward: true }); } catch {}
    try { win.setFocusable(false); } catch {}
    if (!win.isVisible()) win.showInactive();
    try { win.moveTop(); } catch {}
    log(`扳手出现（${reason}，${place.flipped ? '贴顶' : `${place.x},${place.y}`}）`);
  });
}

function hideWrench(reason = '') {
  if (wrenchHideTimer) { clearTimeout(wrenchHideTimer); wrenchHideTimer = null; }
  if (!wrenchWindow || wrenchWindow.isDestroyed()) return;
  if (wrenchWindow.isVisible()) wrenchWindow.hide();
  try { wrenchWindow.setIgnoreMouseEvents(true, { forward: true }); } catch {}
  if (reason) log(`扳手收起（${reason}）`);
  if (!menuOpen) scheduleShellRelease();
}

function openMenuKeyboard() {
  showMenu({ keyboard: true, reason: 'hotkey' });
}

/**
 * P68-S2 R3：右键双击 = 开/关。人形和鲸鱼窗都用这一条（渲染层只报 action:'menu'）：
 *   · 没开 → 展开；
 *   · 开在图标环 → 收起（同一下手势再点一次）；
 *   · 开在设置/退出/说明页 → 先回图标环（不直接收，读面板时别误关）；
 *   · 刚开 300ms 内的第二次 → 忽略（防手抖开→关）。
 */
function applyMenuToggle(reason = 'toggle') {
  const plan = menuCore.menuTogglePlan({
    menuOpen, view: menuView, openedAt: menuOpenedAt, now: Date.now(),
  });
  if (plan.action === 'ignore') {
    log(`功能键切换忽略（${plan.reason}，距打开 ${Date.now() - menuOpenedAt}ms）`);
    return { ok: true, action: 'ignore', reason: plan.reason };
  }
  if (plan.action === 'close') {
    closeMenu(reason === 'hotkey' ? 'hotkey-toggle' : 'right-double');
    return { ok: true, action: 'close' };
  }
  if (plan.action === 'back') {
    setMenuView('ring');
    return { ok: true, action: 'back' };
  }
  const opened = showMenu({ keyboard: false, reason: reason === 'hotkey' ? 'hotkey' : 'toggle' });
  return { ok: opened === true, action: 'open' };
}

function showMenu({ keyboard = false, reason = 'wrench' } = {}) {
  if (!characterWindow || characterWindow.isDestroyed() || !characterWindow.isVisible() || userHidden) return false;
  const win = ensureMenuWindow();
  if (!win || win.isDestroyed()) return false;
  hideWrench(`open-menu:${reason}`);
  // 菜单开着时她不走（互锁：菜单 > 自主移动），状态气泡也让位。
  stopMotion('menu-open', { snap: true, sendIdle: true });
  if (bubbleMode === 'status') hideBubble('menu-open');
  if (menuOpen && menuView === 'ring' && !keyboard) {
    menuTouchedAt = Date.now();
    return true;
  }
  const rect = visualCharacterRect();
  const place = menuCore.menuPlacement({
    character: rect, workArea: workAreaForRect(rect), width: MENU_WINDOW.width, height: MENU_WINDOW.height, overlap: 80,
  });
  menuOpen = true;
  menuKeyboard = Boolean(keyboard);
  menuView = 'ring';
  menuOpenedAt = Date.now();
  menuTouchedAt = menuOpenedAt;
  send('pet:menu-open', true);
  registerMenuEscape();
  startMenuTicker();
  shellReady(win, () => {
    if (win.isDestroyed() || !menuOpen) return;
    applyShellPosition(win, place);
    sendTo(win, 'pet:menu-show', menuPayload(place));
    try { win.setIgnoreMouseEvents(false, { forward: true }); } catch {}
    try {
      if (menuKeyboard) {
        win.setFocusable(true);
        win.show();
        win.focus();
      } else {
        win.setFocusable(false);
        win.showInactive();
      }
      win.moveTop();
    } catch {}
    void refreshHostSettings(true);
  });
  log(`功能键展开（${reason}${menuKeyboard ? '，键盘' : '，鼠标'} · 锚点 ${place.anchorX},${place.anchorY} ${place.arcAbove ? '上弧' : '下弧'}）`);
  return true;
}

function closeMenu(reason = '') {
  if (!menuOpen) return;
  menuOpen = false;
  menuView = 'ring';
  send('pet:menu-open', false);
  unregisterMenuEscape();
  sendTo(menuWindow, 'pet:menu-hidden', { reason });
  if (menuWindow && !menuWindow.isDestroyed()) {
    try { menuWindow.setIgnoreMouseEvents(true, { forward: true }); } catch {}
    try { menuWindow.setFocusable(false); } catch {}
    try { menuWindow.hide(); } catch {}
  }
  if (menuToastTimer) { clearTimeout(menuToastTimer); menuToastTimer = null; }
  if (!wrenchWindow || wrenchWindow.isDestroyed() || !wrenchWindow.isVisible()) {
    if (menuTickTimer) { clearInterval(menuTickTimer); menuTickTimer = null; }
  }
  scheduleShellRelease();
  log(`功能键收起（${reason || 'manual'}）`);
}

function setMenuView(view) {
  const next = ['ring', 'settings', 'quit', 'permission', 'help'].includes(String(view)) ? String(view) : 'ring';
  menuView = next;
  if (next === 'ring') menuTouchedAt = Date.now();
  sendTo(menuWindow, 'pet:menu-view', { view: next });
  sendMenuState({ view: next });
}

async function toggleMenuFocus() {
  const next = !desktopFocus;
  const host = currentHost();
  if (!host) { menuToast('还没连上宿主', 'error'); return { ok: false }; }
  try {
    const res = await fetch(hostRoute(host, '/focus'), {
      method: 'POST',
      headers: { 'x-pet-token': host.token, 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: next, source: 'menu' }),
      signal: AbortSignal.timeout(4000),
    });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || data?.ok === false) {
      menuToast(String(data?.error || '专注切换失败').slice(0, 120), 'error');
      return { ok: false, error: data?.error || '' };
    }
    log(`专注切换：${next} → 宿主 ok（focus=${data?.focus?.enabled}）`);
    desktopFocus = next;
    if (desktopFocus) stopMotion('focus-on', { snap: true, sendIdle: true });
    applyFullscreenAction('menu-focus');
    sendMenuState({ focus: desktopFocus });
    menuToast(next ? '专注已开：不读前台、不主动说话' : '专注已关', 'ok');
    return { ok: true, focus: desktopFocus };
  } catch (error) {
    menuToast(`专注切换失败：${String(error?.message ?? error).slice(0, 100)}`, 'error');
    return { ok: false, error: String(error?.message ?? error) };
  }
}

/** 相机图标：抓屏 → 本机打码 → 只把打码后的 PNG 回传宿主（和 S4 同一条隐私路径）。 */
async function runMenuCamera() {
  try {
    const result = await DESKTOP.captureAndMask({
      desktopCapturer, screen, nativeImage, mask: eyesSettings.mask,
    });
    if (!result.ok) {
      menuToast(`没拍成：${String(result.code || 'PET_SHOT_FAILED')}`, 'error');
      return { ok: false, code: result.code || 'PET_SHOT_FAILED' };
    }
    const upload = await postHost('/shot', {
      requestId: `menu-${Date.now()}`,
      ok: true,
      masked: true,
      png: result.pngBase64,
      width: result.width,
      height: result.height,
      maskedCount: result.maskedCount,
      categories: result.categories,
      ocrSummary: result.ocrText,
      ocrLines: result.ocrLines,
      ocrOk: true,
      at: result.at,
      source: 'menu',
    }, 20000);
    menuToast(`已拍下并在本机打码 ${Number(result.maskedCount) || 0} 处${upload?.ok === false ? '（回传失败）' : ''}`, upload?.ok === false ? 'error' : 'ok');
    return { ok: true, maskedCount: result.maskedCount, categories: result.categories, uploadOk: upload?.ok !== false };
  } catch (error) {
    menuToast(`没拍成：${String(error?.message ?? error).slice(0, 100)}`, 'error');
    return { ok: false, code: 'PET_SHOT_FAILED', error: String(error?.message ?? error) };
  }
}

async function toggleMenuScreenPeek() {
  const current = settingsSnapshot();
  const eyes = current.eyes && typeof current.eyes === 'object' ? current.eyes : {};
  const next = eyes.peek === false;
  const result = await saveHostSettings({ eyes: { ...eyes, peek: next } }, 'screen-peek');
  if (result.ok) menuToast(next ? '看屏已开：只读 app 名，不读内容' : '看屏已关', 'ok');
  return result;
}

/**
 * P68-S2/S3：菜单“隐藏”= 原地 toggle，不再收进托盘。
 *   · 人形 → 小鲸鱼：落点 = 她当前窗口位置（inPlaceWhaleTarget，夹回可见区）；
 *   · 鲸鱼 → 人形：用鲸鱼当前 x 作为站位（restoreHumanForm baseX），不进托盘；
 *   · 托盘“显示桌宠”仍是回人形（另一条路，不变）。
 */
async function hideCharacterFromMenu() {
  if (petForm === 'whale') {
    menuToast('变回来啦：再点隐藏还能变回去', 'ok');
    await wait(800);
    const box = contentBoundsNow();
    const result = restoreHumanForm('menu-hide', { baseX: box ? box.x : undefined });
    if (result.ok !== true) menuToast('这会儿变不回来（窗口不在了）', 'error');
    return { ...result, hidden: false };
  }
  menuToast('变成小鲸鱼啦：点我说一句，双击变回来', 'ok');
  await wait(850);
  const result = enterWhaleForm('menu-hide', { inPlace: true });
  if (result.ok !== true) {
    menuToast('现在还变不了小鲸鱼（全屏/锁屏/已隐藏）', 'error');
  }
  return result;
}

async function handleMenuIcon(id) {
  const action = menuCore.iconAction(id);
  switch (action) {
    case 'settings':
      setMenuView('settings');
      return { ok: true, action };
    case 'camera':
      return { ...(await runMenuCamera()), action };
    case 'screen':
      return { ...(await toggleMenuScreenPeek()), action };
    case 'talk':
      closeMenu('talk');
      openChatInput();
      return { ok: true, action };
    case 'outfit':
      menuToast(`当前 ${modelSummary().name}（${modelSummary().label}）；换装留 S7`, 'info');
      return { ok: true, action, model: modelSummary() };
    case 'focus':
      return { ...(await toggleMenuFocus()), action };
    case 'hide':
      void hideCharacterFromMenu();
      return { ok: true, action };
    case 'quit':
      setMenuView('quit');
      return { ok: true, action };
    case 'permission':
    case 'permission-help': {
      // P71-S8：点「电脑权限」= 未授权则立即向宿主申请租约（申请后进权限页可续期/收回/确认）。
      // P72-S2 后续：已授权时再次点击 = 直接收回并中止当前电脑任务（不再只是打开权限页）；有待确认步骤时先进入权限页审批。
      let result = computerSnapshot();
      if (result.active !== true) {
        const granted = await computerGrantOrRenew('grant', 'menu');
        if (!granted || granted.ok === false) {
          const text = String(granted?.error || '电脑权限服务未就绪（重启 DSH 后生效）').slice(0, 140);
          menuToast(text, 'error');
          return { ok: false, code: String(granted?.code || 'PET_COMPUTER_NOT_READY'), error: text, action };
        }
        result = computerSnapshot();
        setMenuView('permission');
        if (result.active === true) menuToast(`已授权 · 剩余 ${result.countdown}（再点「电脑权限」图标可立即收回）`, 'ok');
        return { ok: true, action, active: result.active === true, remainingMs: result.remainingMs };
      }
      // 有待确认步骤：仍进入权限页（允许这一步 / 拒绝这一步），不在这里直接收回。
      if (result.pendingAsk && result.pendingAsk.actionKind) {
        setMenuView('permission');
        menuToast('有待确认的电脑操作，请在权限页选择允许或拒绝', 'info');
        sendMenuState({ computer: result });
        return { ok: true, action, active: true, pendingAsk: true, remainingMs: result.remainingMs };
      }
      const revoked = await computerRevokeLease('menu', 'menu');
      if (!revoked || revoked.ok === false) {
        const text = String(revoked?.error || '收回失败：宿主没应答').slice(0, 140);
        menuToast(text, 'error');
        return { ok: false, code: String(revoked?.code || 'PET_COMPUTER_REVOKE_FAILED'), error: text, action };
      }
      const after = computerSnapshot();
      menuToast('电脑权限已收回，已中止当前电脑任务', 'ok');
      sendMenuState({ computer: after });
      log('电脑权限：菜单图标再点收回（收回 + 中止任务）');
      return { ok: true, action, revoked: true, active: after.active === true, remainingMs: after.remainingMs };
    }
    default:
      menuToast('这个键还没接', 'error');
      return { ok: false, code: 'PET_MENU_UNKNOWN_ICON', action };
  }
}

// ── 输入气泡 / 聊天（只走宿主 /pet-api/chat，不直连 token）──────────────
/** 当前窗口尺寸 = 卡片 + 四边投影余量（卡片尺寸由 renderer 实测上报）。 */
function bubbleWindowSize(card = bubbleCard) {
  return bubbleWindowForCard(card, BUBBLE_PAD);
}

/** 切视图时先把「上次这个视图的卡片尺寸」摆上，避免开窗瞬间用上一个视图的尺寸。 */
function setBubbleViewCard(view) {
  const saved = BUBBLE_VIEW_CARD[String(view || '')];
  if (saved && Number(saved.width) > 0 && Number(saved.height) > 0) {
    bubbleCard = { width: Math.round(saved.width), height: Math.round(saved.height) };
  }
}

/**
 * 只落窗口矩形（不重算卡片位置）：TEST_MODE 窗在虚拟屏外，只改尺寸不动位置，
 * 免得离屏自检把窗挪到真实桌面；正常桌面直接 setBounds。
 * setBounds 后把当前穿透状态原样再落一次——Windows 分层窗尺寸变化时不许闪成可点/不可点。
 */
function applyBubbleWindowBounds(bounds) {
  const win = bubbleWindow;
  if (!win || win.isDestroyed()) return;
  const width = Math.round(bounds.width);
  const height = Math.round(bounds.height);
  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  const pass = bubbleIgnoreCache;
  try {
    if (TEST_MODE) {
      // P68-B2：跟随每 33ms 走一次——尺寸没变就不碰窗口（setContentSize 也算一次系统调用）。
      const [currentW, currentH] = win.getContentSize();
      if (currentW === width && currentH === height) return;
      win.setContentSize(width, height);
    } else {
      // P68-B2：位置/尺寸完全一样就不 setBounds（走路时避免无意义重设/闪一下）。
      const current = win.getBounds();
      if (current.x === x && current.y === y && current.width === width && current.height === height) return;
      win.setBounds({ x, y, width, height });
    }
  } catch {}
  if (pass !== null) {
    try { win.setIgnoreMouseEvents(pass, { forward: true }); } catch {}
  }
}

/** 尾巴/朝向：渲染层按 data-tail（bottom/left/right）+ --bb-tail-offset 画，指着她的头。 */
function bubbleTailInfo() {
  if (!bubbleLayout) return { side: 'right', anchor: 'bottom', offset: 24 };
  return { side: bubbleLayout.side, anchor: bubbleLayout.anchor, offset: bubbleLayout.tailOffset };
}

/** 按当前卡片尺寸 + 她的位置/形态算卡片落点，窗口 = 卡片 + 投影余量。 */
function placeBubble() {
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return null;
  const rect = TEST_MODE && bubbleForceCharacterRect ? bubbleForceCharacterRect : visualCharacterRect();
  if (!rect) return null;
  const area = workAreaForRect(rect);
  const placed = placeBubbleCard({ character: rect, card: bubbleCard, area, form: petForm, pad: BUBBLE_PAD });
  const bounds = {
    x: placed.windowX,
    y: placed.windowY,
    width: placed.windowWidth,
    height: placed.windowHeight,
  };
  bubbleLayout = { ...placed, bounds, character: rect, area };
  applyBubbleWindowBounds(bounds);
  // 离屏自检：窗保持在虚拟屏外（尺寸仍按卡片走），截图/合成图用 bubbleLayout 的逻辑坐标。
  if (TEST_MODE) applyShellPosition(bubbleWindow, { x: bounds.x, y: bounds.y });
  return bubbleTailInfo();
}

// ── P68-B2 PURE BEGIN ───────────────────────────────────────────────────────
// 纯逻辑（scripts/test-pet-bubble-follow.mjs 从这里切出来跑，不依赖 Electron/窗口状态）：
//   · 回复按字数 8–20s 自动收；悬停暂停/恢复的剩余时间；
//   · 点她推进：1.2s 冷却 + 每分钟 12 次 + 同一句 10 分钟不重复 + 台词轮转。
// 跟随的 33ms 节流 / <2px 抖动保护在下面的 R2 区块（P68-B2 FOLLOW PURE）。
// 改动这里等于改契约——门禁会红，别把主进程状态塞进来。
const BUBBLE_CLICK_COOLDOWN_MS = 1200;
const BUBBLE_CLICK_PER_MINUTE = 12;
const BUBBLE_LINE_REPEAT_MS = 10 * 60 * 1000;
const BUBBLE_LINE_CLIP = 120;

/** 回复气泡自动收时长：8s + 字数×0.12s，封顶 20s（最少 8s；状态胶囊另走 6s）。 */
function bubbleReplyTtlMs(text) {
  const chars = Array.from(String(text == null ? '' : text)).length;
  const ttl = 8000 + chars * 120;
  return Math.max(8000, Math.min(20000, Math.round(ttl)));
}

/** 悬停暂停用：离截止还有多久（毫秒，≥0）。 */
function bubbleHideRemaining(deadline, now) {
  const at = Number(now) || 0;
  const until = Number(deadline) || 0;
  if (!until) return 0;
  return Math.max(0, until - at);
}

/**
 * 点她推进的门：chatInFlight 忽略；两次推进 ≥1.2s；每分钟最多 12 次（超出静默，不报错）。
 * 返回 {allow, reason, waitMs?, state}；state 是下一次要传回来的状态。
 */
function bubbleClickGate(state, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const current = state && typeof state === 'object' ? state : {};
  const now = Number(opts.now) || 0;
  if (opts.chatInFlight === true) return { allow: false, reason: 'chat', state: current };
  const lastAt = Number(current.lastAt) || 0;
  if (lastAt > 0) {
    const elapsed = now - lastAt;
    if (elapsed >= 0 && elapsed < BUBBLE_CLICK_COOLDOWN_MS) {
      return { allow: false, reason: 'cooldown', waitMs: BUBBLE_CLICK_COOLDOWN_MS - elapsed, state: current };
    }
  }
  let windowStart = Number(current.windowStart) || 0;
  let count = Number(current.count) || 0;
  if (!windowStart || now - windowStart >= 60000) { windowStart = now; count = 0; }
  if (count >= BUBBLE_CLICK_PER_MINUTE) {
    return { allow: false, reason: 'cap', state: { ...current, windowStart, count } };
  }
  return { allow: true, reason: '', state: { ...current, lastAt: now, windowStart, count: count + 1 } };
}

/**
 * 台词轮转：从池子里按 cursor 取下一句，跳过 10 分钟内说过的；
 * 池子全在冷却里就按 cursor 轮转（不卡死、不重复报错）。
 * 返回 {text, index, state}。
 */
function bubblePickAdvance(pool, state, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const list = (Array.isArray(pool) ? pool : [])
    .map((line) => String(line == null ? '' : line).trim().slice(0, BUBBLE_LINE_CLIP))
    .filter(Boolean);
  const current = state && typeof state === 'object' ? state : {};
  if (!list.length) return { text: '', index: -1, state: current };
  const now = Number(opts.now) || 0;
  const kept = (Array.isArray(current.recent) ? current.recent : [])
    .filter((item) => item && typeof item === 'object')
    .filter((item) => now - Number(item.at) < BUBBLE_LINE_REPEAT_MS)
    .map((item) => ({ text: String(item.text || ''), at: Number(item.at) || 0 }))
    .filter((item) => item.text);
  const recent = new Set(kept.map((item) => item.text));
  const total = list.length;
  const start = ((Number(current.cursor) || 0) % total + total) % total;
  let index = -1;
  for (let step = 0; step < total; step += 1) {
    const at = (start + step) % total;
    if (!recent.has(list[at])) { index = at; break; }
  }
  if (index < 0) index = start; // 10 分钟内池子已轮完 → 允许重说，继续轮转
  const text = String(list[index]).slice(0, BUBBLE_LINE_CLIP);
  return {
    text,
    index,
    state: {
      cursor: (index + 1) % total,
      recent: [...kept, { text, at: now }],
    },
  };
}

/** 点她推进的本地台词池：台词文档里的事件/反应组按固定顺序摊平（默认 ≥12 条，去重）。 */
function bubbleClickLinePool(doc) {
  const src = doc && typeof doc === 'object' ? doc : {};
  const reactions = src.reactions && typeof src.reactions === 'object' ? src.reactions : {};
  const events = src.events && typeof src.events === 'object' ? src.events : {};
  const keys = [
    ['events', 'click'], ['reactions', 'poke'], ['reactions', 'pat'], ['reactions', 'tail'],
    ['reactions', 'tickle'], ['reactions', 'happy'], ['reactions', 'shy'], ['reactions', 'angry'],
    ['reactions', 'startle'], ['reactions', 'hold'], ['reactions', 'right'], ['reactions', 'dizzy'],
  ];
  const out = [];
  for (const [group, key] of keys) {
    const bag = group === 'events' ? events : reactions;
    const list = Array.isArray(bag[key]) ? bag[key] : [];
    for (const line of list) {
      const text = String(line == null ? '' : line).trim().slice(0, BUBBLE_LINE_CLIP);
      if (text && !out.includes(text)) out.push(text);
    }
  }
  return out;
}
// ── P68-B2 PURE END ─────────────────────────────────────────────────────────

// ── P68-B2：点她 = 说下一句（本地台词，不调模型、不花额度）──────────────────
// 气泡开着（reply）→ 推进到序列下一句（不切视图、不重放弹出动画）；
// 气泡没开 → 走原「反应台词」路径；部位反应动画仍由 renderer 播（这里只决定说不说、说哪句）。
const CLICK_ADVANCE_ACTIONS = new Set([
  'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'happy', 'angry', 'shy',
]);

/** 回复气泡「推进一句」：不重建视图、不闪、不重放 pop，只换正文并重算自动收。 */
function advanceBubbleReply(text) {
  const body = String(text == null ? '' : text).slice(0, BUBBLE_LINE_CLIP);
  if (!body) return false;
  lastBubbleReplyText = body;
  const win = bubbleWindow;
  if (!win || win.isDestroyed() || bubbleMode !== 'reply') return false;
  sendTo(win, 'pet:bubble-advance', { text: body, at: Date.now() });
  armBubbleHide(bubbleReplyTtlMs(body), 'advance');
  return true;
}

/** 记一句刚说过的台词进 10 分钟去重表（与推进共用一份，免得刚说过的又被推进出来）。 */
function rememberSaidLine(text, at) {
  const body = String(text == null ? '' : text).trim().slice(0, BUBBLE_LINE_CLIP);
  if (!body) return;
  const now = Number(at) || Date.now();
  const kept = (Array.isArray(bubbleClickSeqState.recent) ? bubbleClickSeqState.recent : [])
    .filter((item) => item && now - Number(item.at) < BUBBLE_LINE_REPEAT_MS);
  bubbleClickSeqState = { ...bubbleClickSeqState, recent: [...kept, { text: body, at: now }] };
}

/** 单击她（任何部位）：气泡开着就推进，关着就说一句；冷却/上限/正在回话时静默跳过。 */
function handleCharacterClick(action) {
  const now = Date.now();
  const gate = bubbleClickGate(bubbleClickGateState, { now, chatInFlight });
  if (!gate.allow) {
    lastBubbleAdvance = { action: String(action || ''), at: now, ok: false, reason: gate.reason };
    return false;
  }
  bubbleClickGateState = gate.state;
  // 只有 reply 气泡真的开着才「推进」；否则走原反应台词（input 输入中不打断）。
  let replyOpen = false;
  try { replyOpen = bubbleMode === 'reply' && Boolean(bubbleWindow && !bubbleWindow.isDestroyed() && bubbleWindow.isVisible()); } catch { replyOpen = false; }
  if (replyOpen) {
    void advanceBubbleByClick(action, now);
    return true;
  }
  // 没开气泡：走原部位反应台词路径（pat/poke/tail… 各挑各的），仍受上面的门禁约束。
  void showReactionLine(action);
  return true;
}

async function advanceBubbleByClick(action, at) {
  const now = Number(at) || Date.now();
  try {
    const picker = await ensureLinePicker();
    const doc = picker && typeof picker.getDoc === 'function' ? picker.getDoc() : readJson(path.join(DATA_DIR, 'lines.json'), null);
    const pool = bubbleClickLinePool(doc);
    if (!pool.length) {
      lastBubbleAdvance = { action: String(action || ''), at: now, ok: false, reason: 'no-lines' };
      return;
    }
    const picked = bubblePickAdvance(pool, bubbleClickSeqState, { now });
    bubbleClickSeqState = picked.state;
    const applied = advanceBubbleReply(picked.text);
    if (!applied) {
      // 气泡刚好被收掉：这一句不算推进（下一句会重新从池子里挑，不丢台词）。
      lastBubbleAdvance = { action: String(action || ''), at: now, ok: false, reason: 'closed' };
      return;
    }
    bubbleClickCount += 1;
    lastBubbleAdvance = {
      action: String(action || ''), at: now, ok: true, text: String(picked.text).slice(0, 40),
      index: picked.index, pool: pool.length, cursor: bubbleClickSeqState.cursor, view: 'advance',
    };
    log(`点她（${action}）→ 推进第 ${picked.index + 1}/${pool.length} 句：${String(picked.text).slice(0, 24)}`);
  } catch (error) {
    lastBubbleAdvance = { action: String(action || ''), at: now, ok: false, reason: 'error' };
    log(`点她推进失败：${String(error?.message ?? error).slice(0, 120)}`);
  }
}

/** 自动收：统一走这里（回复按字数 8–20s；悬停暂停读字）。 */
function armBubbleHide(ms, reason) {
  if (bubbleHideTimer) { clearTimeout(bubbleHideTimer); bubbleHideTimer = null; }
  bubbleHoverRemaining = 0;
  const ttl = Math.max(1000, Math.round(Number(ms) || 0));
  bubbleHideDeadline = Date.now() + ttl;
  bubbleHideTimer = setTimeout(() => {
    bubbleHideTimer = null;
    bubbleHideDeadline = 0;
    hideBubble(reason || 'auto');
  }, ttl);
  bubbleHideTimer.unref?.();
  return ttl;
}

function clearBubbleHideTimer() {
  if (bubbleHideTimer) { clearTimeout(bubbleHideTimer); bubbleHideTimer = null; }
  bubbleHideDeadline = 0;
  bubbleHoverRemaining = 0;
}

/** 鼠标悬停气泡：暂停自动收（读字用），离开后按剩余时间续上。 */
function pauseBubbleHide() {
  if (!bubbleHideTimer) return false;
  bubbleHoverRemaining = bubbleHideRemaining(bubbleHideDeadline, Date.now());
  clearTimeout(bubbleHideTimer);
  bubbleHideTimer = null;
  bubbleHideDeadline = 0;
  return bubbleHoverRemaining > 0;
}

function resumeBubbleHide() {
  if (bubbleHideTimer || bubbleHoverRemaining <= 0) return false;
  const remaining = bubbleHoverRemaining;
  bubbleHoverRemaining = 0;
  armBubbleHide(remaining, 'auto');
  return true;
}

// P68-S1：气泡窗 432×292 = 卡片 368×228 + 四边 32px 投影余量。整窗不穿透会让那圈
// 透明边吞点击（尤其窗口左沿会压住角色右侧 22px）。只有卡片矩形内接点击，其余穿透。
function stopBubbleHitPolling() {
  if (bubbleHitTimer) {
    clearInterval(bubbleHitTimer);
    bubbleHitTimer = null;
  }
  // 停止轮询 = 切模式/收起：缓存作废，下次开始时先按真实光标落一次。
  bubbleIgnoreCache = null;
}

/** 只改一次穿透值：值没变直接跳过（40ms 轮询不会每帧都调系统 API）。 */
function setBubbleIgnore(pass) {
  const next = Boolean(pass);
  if (bubbleIgnoreCache === next) return;
  const win = bubbleWindow;
  if (!win || win.isDestroyed()) { bubbleIgnoreCache = null; return; }
  bubbleIgnoreCache = next;
  try { win.setIgnoreMouseEvents(next, { forward: true }); } catch {}
}

/** 按当前光标位置立刻应用一次「卡片内不穿透 / 卡片外穿透」。 */
function applyBubbleHitNow() {
  const win = bubbleWindow;
  if (!win || win.isDestroyed()) { bubbleIgnoreCache = null; return; }
  if (bubbleMode !== 'input' && bubbleMode !== 'reply') return;
  try { if (!win.isVisible()) return; } catch { return; }
  let cursor = null;
  try { cursor = screen.getCursorScreenPoint(); } catch {}
  // P68-B1：命中矩形用**落窗的卡片尺寸**，不用 bounds-32 反推——非整数 DPI 下 Windows
  // 会把窗口多给 1–4 DIP（R1 §2.3），反推出来的矩形比可见卡片大一圈，那圈透明像素会吞点击。
  const pass = bubbleShouldPassThrough(cursor, win.getBounds(), BUBBLE_PAD, bubbleCard);
  setBubbleIgnore(pass);
}

function startBubbleHitPolling() {
  stopBubbleHitPolling();
  applyBubbleHitNow();
  bubbleHitTimer = setInterval(applyBubbleHitNow, BUBBLE_HIT_POLL_MS);
  bubbleHitTimer.unref?.();
}

/**
 * P68-B1 尺寸链：renderer 渲染完量真实卡片（#bubble offsetWidth/Height，DIP）→ 这里 clamp 到
 * [220×96（status 120×36）] ～ [420 × 工作区高-64] → 变化 >4px 才 setBounds → 重算位置/尾巴 →
 * 把最终尺寸和尾巴回给 renderer（长回复被夹时靠这条消息改成"内部滚动"）。
 * 变化 ≤4px 直接忽略：防 1px 来回跳、也防窗口跟着字宽抖。
 */
function handleBubbleSizeReport(payload) {
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return null;
  if (bubbleMode !== 'input' && bubbleMode !== 'reply' && bubbleMode !== 'status') return null;
  const data = payload && typeof payload === 'object' ? payload : {};
  const view = String(data.view || '');
  // 只认当前视图：切视图/收起时迟到的上报直接丢，避免把窗口改回上一个尺寸。
  if (view !== bubbleMode) return null;
  const rect = TEST_MODE && bubbleForceCharacterRect ? bubbleForceCharacterRect : visualCharacterRect();
  if (!rect) return null;
  if (!Number.isFinite(Number(data.width)) || !Number.isFinite(Number(data.height))) return null;
  const area = workAreaForRect(rect);
  const next = clampBubbleCardSize({ width: data.width, height: data.height }, area, view);
  const changed = bubbleSizeChanged(bubbleCard, next);
  if (!changed) {
    // 尺寸没变（例如长回复已到上限）：只把当前尾巴/尺寸回给 renderer，不动窗口。
    const tail = bubbleTailInfo();
    sendTo(bubbleWindow, 'pet:bubble-fit', {
      view, width: bubbleCard.width, height: bubbleCard.height,
      tailAnchor: tail.anchor, tailOffset: tail.offset, side: tail.side,
    });
    return { view, changed: false, card: { ...bubbleCard }, tail };
  }
  bubbleCard = next;
  BUBBLE_VIEW_CARD[view] = { ...next };
  bubbleResizeCount += 1;
  const tail = placeBubble();
  // 窗口尺寸就是命中矩形 + 一圈投影：立刻按新 bounds 重算一次光标穿透（status 常穿透）。
  applyBubbleHitNow();
  if (tail && bubbleWindow && !bubbleWindow.isDestroyed()) {
    sendTo(bubbleWindow, 'pet:bubble-fit', {
      view, width: next.width, height: next.height,
      tailAnchor: tail.anchor, tailOffset: tail.offset, side: tail.side,
    });
  }
  return {
    view, changed: true, card: { ...next },
    bounds: bubbleWindow && !bubbleWindow.isDestroyed() ? bubbleWindow.getBounds() : null,
    tail: bubbleTailInfo(),
  };
}

/** 视图切换：先把上次的卡片尺寸摆上，再开窗/落位，避免首帧用上一个视图的尺寸。 */
function beginBubbleView(view) {
  bubbleMode = view;
  setBubbleViewCard(view);
  return ensureBubbleWindow();
}

function openChatInput() {
  clearBubbleHideTimer();
  const win = beginBubbleView('input');
  if (!win || win.isDestroyed()) return false;
  shellReady(win, () => {
    if (win.isDestroyed() || bubbleMode !== 'input') return;
    // P68-B1：尾巴按她的头中心算（data-tail + --bb-tail-offset），不再固定居中。
    const tail = placeBubble() || bubbleTailInfo();
    sendTo(win, 'pet:bubble-input', {
      history: chatHistory.slice(-4), maxChars: 1200,
      side: tail.side, tailAnchor: tail.anchor, tailOffset: tail.offset,
    });
    try {
      win.setFocusable(true);
      win.show();
      win.focus();
    } catch {}
    try { win.moveTop(); } catch {}
    // 只在卡片内接点击；透明投影边继续穿透（先 show 再开始轮询，避免对隐藏窗调用）。
    startBubbleHitPolling();
    log('输入气泡打开');
  });
  return true;
}

/** P68-S7：帧包有 talk 动作才播口型（老包没有，不假装张嘴）。 */
function frameTalkAvailable() {
  if (!FRAME_PACK.ok) return false;
  const backendNow = rendererBackend || 'frame';
  if (backendNow === 'frame') return FRAME_ACTIONS.has('talk');
  if (backendNow === 'hybrid') {
    // P70-S5：混合的口型由 skin.hybrid.mouth 决定——live2d 用模型嘴型参数；frame 仍要 talk 动作。
    const mouthMode = SKIN.ok && SKIN.hybrid ? String(SKIN.hybrid.mouth || 'live2d') : 'live2d';
    if (mouthMode === 'live2d') return true;
    if (mouthMode === 'frame') return FRAME_ACTIONS.has('talk');
  }
  return false;
}

/**
 * 回复气泡显示期间播 talk（1s 循环）；动作 override 期间不抢，等它结束后气泡还开着再补。
 * reduced-motion 不播（停在首帧）。
 */
function startBubbleTalk(reason) {
  if (bubbleTalkActive) return false;
  if (!frameTalkAvailable()) return false;
  if (lastRendererStats && lastRendererStats.frameReducedMotion === true) return false;
  if (Date.now() < sceneOverrideUntil) {
    if (bubbleTalkTimer) { clearTimeout(bubbleTalkTimer); bubbleTalkTimer = null; }
    const waitMs = Math.max(0, sceneOverrideUntil - Date.now()) + 50;
    bubbleTalkTimer = setTimeout(() => {
      bubbleTalkTimer = null;
      if (bubbleMode === 'reply') startBubbleTalk('deferred');
    }, waitMs);
    bubbleTalkTimer.unref?.();
    return false;
  }
  bubbleTalkActive = true;
  send('pet:scene', 'talk-start');
  log(`口型开始（${reason || 'bubble'}）`);
  return true;
}

function stopBubbleTalk(reason) {
  if (bubbleTalkTimer) { clearTimeout(bubbleTalkTimer); bubbleTalkTimer = null; }
  if (!bubbleTalkActive) return false;
  bubbleTalkActive = false;
  send('pet:scene', 'talk-end');
  log(`口型停止（${reason || ''}）`);
  return true;
}

function hideBubble(reason = '') {
  clearBubbleHideTimer();
  if (statusBubbleTimer) { clearTimeout(statusBubbleTimer); statusBubbleTimer = null; }
  stopBubbleHitPolling();
  stopBubbleTalk(reason || 'bubble-hide');
  statusBubbleCurrent = null;
  bubbleMode = 'hidden';
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return;
  setBubbleIgnore(true);
  try { bubbleWindow.hide(); } catch {}
  if (reason) log(`气泡收起（${reason}）`);
  if (!menuOpen) scheduleShellRelease();
}

function showBubbleReply(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  // P67-S4：说话/聊天回复优先于状态气泡；状态气泡让位。
  if (statusBubbleTimer) { clearTimeout(statusBubbleTimer); statusBubbleTimer = null; }
  statusBubbleCurrent = null;
  clearBubbleHideTimer();
  const win = beginBubbleView('reply');
  if (!win || win.isDestroyed()) return;
  lastBubbleReplyText = String(data.ok === false ? (data.text || data.error || '') : (data.text || data.reply || '')).slice(0, BUBBLE_LINE_CLIP);
  shellReady(win, () => {
    if (win.isDestroyed()) return;
    const tail = placeBubble() || bubbleTailInfo();
    try { win.showInactive(); } catch {}
    try { win.moveTop(); } catch {}
    sendTo(win, 'pet:bubble-reply', {
      ...data, side: tail.side, tailAnchor: tail.anchor, tailOffset: tail.offset,
    });
    startBubbleHitPolling();
  });
  // P68-B2：去壳后回复按字数 8–20s 自动收（失败 12s）；悬停时暂停（见 pauseBubbleHide）。
  const ttl = data.ok === false ? 12000 : bubbleReplyTtlMs(lastBubbleReplyText);
  armBubbleHide(ttl, 'auto');
  // P68-S7：气泡在说话 → 张嘴（talk 1s 循环；hideBubble / 安静 / 全屏时停）。
  startBubbleTalk('reply');
  log(`回复气泡（${data.ok === false ? `失败 ${data.code || ''}` : '成功'}，${ttl}ms）`);
}

/**
 * P67-S4：主循环长任务状态气泡（thinking/tool/waiting/done/failed）。
 * 与 say/聊天气泡共用气泡窗：回复优先，状态气泡只在她没说话、菜单没开、没在输入时出现。
 */
function statusBubbleEnabled() {
  const settings = settingsSnapshot();
  return settings?.talk?.statusBubble !== false;
}

function showStatusBubble(payload) {
  const data = payload && typeof payload === 'object' ? payload : {};
  const text = String(data.text || '').slice(0, 60);
  if (!text) return false;
  statusBubbleShowCount += 1;
  if (statusBubbleTimer) { clearTimeout(statusBubbleTimer); statusBubbleTimer = null; }
  clearBubbleHideTimer();
  statusBubbleCurrent = { text, phase: String(data.phase || ''), until: Date.now() + Math.max(2000, Math.min(12000, Number(data.ttlMs) || 6000)) };
  const win = beginBubbleView('status');
  if (!win || win.isDestroyed()) return false;
  shellReady(win, () => {
    if (win.isDestroyed() || bubbleMode !== 'status') return;
    const tail = placeBubble() || bubbleTailInfo();
    // 状态胶囊常穿透，不参与光标命中轮询。
    stopBubbleHitPolling();
    setBubbleIgnore(true);
    try { win.showInactive(); } catch {}
    try { win.moveTop(); } catch {}
    sendTo(win, 'pet:bubble-status', {
      text, phase: String(data.phase || ''), ttlMs: Number(data.ttlMs) || 6000,
      side: tail.side, tailAnchor: tail.anchor, tailOffset: tail.offset,
    });
  });
  statusBubbleTimer = setTimeout(() => {
    statusBubbleTimer = null;
    statusBubbleCurrent = null;
    if (bubbleMode === 'status') hideBubble('status-auto');
  }, Math.max(2000, Math.min(12000, Number(data.ttlMs) || 6000)));
  statusBubbleTimer.unref?.();
  return true;
}

function applyStatusBubbleFromHost(input) {
  if (!input || typeof input !== 'object') return;
  const enabled = statusBubbleEnabled() && input.enabled !== false;
  const decision = statusBubbleGate.decide({
    phase: input.phase,
    text: input.text,
    enabled,
    quietUntil,
    menuOpen,
    hidden: desktopFullscreen || desktopLocked || hiddenByFullscreen || userHidden
      || !characterWindow || characterWindow.isDestroyed() || !characterWindow.isVisible(),
    sceneOverrideUntil,
    lastDirectiveAt,
    bubbleMode,
  });
  if (!decision.show) {
    // 关掉开关要立刻收；其它门禁只是这次不显示，不记“已展示”。
    if (!enabled && bubbleMode === 'status') hideBubble('status-disabled');
    return;
  }
  const revision = Number(input.revision);
  if (Number.isFinite(revision)) lastStatusBubbleRevision = revision;
  void showStatusBubble({ ...input, phase: decision.phase, text: decision.text });
}

function chatState() {
  return {
    history: chatHistory.slice(-20),
    inFlight: chatInFlight,
    lastSentAt: chatLastSentAt,
    maxChars: 1200,
  };
}

async function sendChat(rawText) {
  const checked = menuCore.validateChatInput(rawText, { max: 1200 });
  if (!checked.ok) {
    sendTo(bubbleWindow, 'pet:chat-result', { ok: false, ...checked });
    return { ok: false, ...checked };
  }
  const now = Date.now();
  if (chatInFlight) {
    const busy = { ok: false, code: 'PET_CHAT_BUSY', error: '上一句还没回', hint: '等她说完再发' };
    sendTo(bubbleWindow, 'pet:chat-result', busy);
    return busy;
  }
  if (now - chatLastSentAt < 1500) {
    const fast = { ok: false, code: 'PET_CHAT_TOO_FAST', error: '慢一点，1.5 秒后再发', hint: '防手滑连点，不影响正常聊天' };
    sendTo(bubbleWindow, 'pet:chat-result', fast);
    return fast;
  }
  chatInFlight = true;
  chatLastSentAt = now;
  const userMessage = { role: 'user', text: checked.text, at: now };
  sendTo(bubbleWindow, 'pet:chat-sending', { text: checked.text });
  try {
    const result = await postHost('/chat', { text: checked.text, modality: 'text' }, 60000);
    const pub = menuCore.publicChatResult(result);
    if (pub.ok) {
      chatHistory = menuCore.trimChatHistory([...chatHistory, userMessage, { role: 'assistant', text: pub.text, at: Date.now() }], 20);
      showBubbleReply(pub);
    } else {
      pub.code = pub.code || menuCore.chatErrorCode(result);
      sendTo(bubbleWindow, 'pet:chat-result', pub);
      if (bubbleMode !== 'input') showBubbleReply(pub);
    }
    return pub;
  } catch (error) {
    const failed = {
      ok: false, code: 'PET_CHAT_FAILED',
      error: String(error?.message ?? error).slice(0, 160),
      hint: '宿主可能没在运行；稍后再试',
    };
    sendTo(bubbleWindow, 'pet:chat-result', failed);
    if (bubbleMode !== 'input') showBubbleReply(failed);
    return failed;
  } finally {
    chatInFlight = false;
  }
}

// ── P70-S7：运行中失败/回退诊断（只事件码/层/动作/原因；有上限的环形缓冲）────────
function runtimeDiagPayload() {
  const now = Date.now();
  const snap = runtimeTracker.snapshot(now);
  const last = runtimeLastFailure || snap.events[snap.events.length - 1] || null;
  return {
    failureCount: snap.total,
    fallbackCount: runtimeFallbackCount,
    duplicates: snap.duplicates,
    throttled: snap.throttled,
    trimmed: snap.trimmed,
    lastFailure: last ? runtimeFallback.publicFailure(last, last.at || now) : null,
    lastFallback: runtimeLastFallback
      ? runtimeFallback.publicFallback(runtimeLastFallback, runtimeLastFallback.at || now)
      : null,
    recent: snap.events.slice(-6).map((ev) => runtimeFallback.publicFailure(ev, ev.at || now)),
  };
}

/** 失败/回退刚发生时尽快让页面看到（合并 800ms，不跟着失败频率刷宿主）。 */
function scheduleRuntimeDiagnostics() {
  if (runtimeDiagTimer) return;
  runtimeDiagTimer = setTimeout(() => {
    runtimeDiagTimer = null;
    try { reportMenuDiagnostics(true); } catch {}
  }, 800);
  runtimeDiagTimer.unref?.();
}

// ── 桌宠诊断（只上报数值，不含用户内容）──────────────────────────────────
function reportMenuDiagnostics(force = false) {
  if (!force && Date.now() - menuReportAt < 10000) return;
  const host = currentHost();
  if (!host) return;
  menuReportAt = Date.now();
  const stats = sampling();
  let idleMs = 0;
  try { idleMs = Math.max(0, powerMonitor.getSystemIdleTime() * 1000); } catch {}
  // P71-S7：自主行为（看窗口好奇/被发现/生活动作闸门）只需要几个布尔和链 id，不含标题/正文。
  let cursorNear = false;
  try {
    if (!TEST_MODE && characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible()) {
      const point = screen.getCursorScreenPoint();
      const box = typeof characterWindow.getBounds === 'function' ? characterWindow.getBounds() : characterWindow.getContentBounds();
      const dx = Math.max(box.x - point.x, 0, point.x - (box.x + box.width));
      const dy = Math.max(box.y - point.y, 0, point.y - (box.y + box.height));
      cursorNear = Math.hypot(dx, dy) <= 80;
    }
  } catch {}
  let visibleNow = false;
  try { visibleNow = Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible()); } catch {}
  const body = {
    backend: rendererBackend || lastRendererStats?.backend || '',
    // P71-S5：形态/大小/窗口（只名字与数值；页面/主循环只读）。
    ...(() => {
      const info = formStatusPayload();
      return {
        form: info.form,
        bodyForm: info.bodyForm,
        formMode: info.formMode,
        formModeFallbackReason: String(info.formModeFallbackReason || '').slice(0, 24),
        formFlashAvailable: info.flashAvailable === true,
        formFlashReason: String(info.flashReason || '').slice(0, 24),
        formSizes: info.formSizes,
        formSize: info.formSize,
        windowWidth: info.windowSize.width,
        windowHeight: info.windowSize.height,
      };
    })(),
    fps: Number(lastRendererStats?.fps) || 0,
    frames: Number(lastRendererStats?.frames) || 0,
    memMB: Number(stats.memMB) || 0,
    memTotalMB: Number(stats.memTotalMB) || 0,
    rendererMB: Number(stats.rendererMB) || 0,
    phase: lastPushedPhase || '',
    action: lastFrameReport?.action || '',
    // P67-S5：皮肤后端/动作/表情与脚底量测（页面“形象与动作”只读展示；数值型）。
    skinBackend: desiredSkinBackend(),
    skinId: String(SKIN.ok ? SKIN.id : '').slice(0, 32),
    // P70-S5 phase 2：请求皮肤 vs 实际运行皮肤（回退不改写设置，差异在这里诊断）。
    requestedSkinId: String(REQUESTED_SKIN_ID || '').slice(0, 32),
    activeSkinId: String(activeSkinIdForDiag() || '').slice(0, 32),
    activeSkinName: String(SKIN_RESOLUTION.activeName || '').slice(0, 60),
    skinFallback: SKIN_RESOLUTION.fallback === true,
    skinFallbackReason: String(SKIN_RESOLUTION.reason || '').slice(0, 32),
    // P70-S7：当前实际帧包 id / 启动期包回退（页面显示名字，诊断/冒烟用 id；不含路径）。
    packId: String(FRAME_PACK.ok ? FRAME_PACK.id : '').slice(0, 32),
    packFallback: Boolean(FRAME_PACK.ok && FRAME_PACK.fallbackFrom),
    packFallbackReason: FRAME_PACK.ok && FRAME_PACK.fallbackFrom ? String(FRAME_PACK.fallbackReason || '').slice(0, 32) : '',
    live2dMotion: String(lastRendererStats?.live2dMotion || ''),
    live2dExpression: String(lastRendererStats?.live2dExpression || ''),
    // P70-S5：混合层诊断（只名字/数值，不含用户内容）。
    hybridActiveLayer: String(lastRendererStats?.hybridActiveLayer || ''),
    hybridFading: lastRendererStats?.hybridFading === true,
    hybridFallbackReason: String(lastRendererStats?.hybridFallbackReason || ''),
    // P70-S7：运行中失败/回退（B 层：页面只读；脱敏、上限环形缓冲）。
    runtime: runtimeDiagPayload(),
    feetOffset: Math.round(Number(groundState.feetOffset) || 0),
    feetSource: String(groundState.feetSource || ''),
    // P68-S7：待机 5 方向（当前方向/load 次数）供页面/收口诊断。
    frameIdleVariant: String(lastRendererStats?.frameIdleVariant || ''),
    frameVariantLoads: Number(lastRendererStats?.frameVariantLoads) || 0,
    menuOpen,
    focus: desktopFocus,
    // P71-S7：光标靠近/拖拽/链/飞行/是否可见（只布尔 + 链 id；pet-brain 用来做自主行为互锁）。
    cursorNear,
    dragging: dragging === true,
    chain: actionChain && actionChain.status && typeof actionChain.status === 'function' ? String((actionChain.status() || {}).chainId || '').slice(0, 32) : '',
    chainActive: Boolean(actionChain),
    // P72-S2：统一动作图运行状态（只增字段；姿势/循环/边/路线/图修订/自动/回退原因；宿主 pet-api 再按白名单过滤）。
    motion: motionStatusReport(),
    flying: Boolean(flight),
    visible: visibleNow,
    // P67-S4：只报系统键鼠空闲毫秒（数值），pet-brain 用来判断“久坐/离开”。
    idleMs,
    at: Date.now(),
  };
  fetch(hostRoute(host, '/menu/report'), {
    method: 'POST',
    headers: { 'x-pet-token': host.token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});
}

function setFramePaused(paused) {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  // P66 旧入口 `PetFrames.setPaused` 在 frame-engine 上不存在（真机 lock 时 TypeError）。
  // character.js 新增 window.PetStage.setPaused；旧 renderer 仍尝试 frame 入口兜底。
  const script = paused
    ? "(() => { if (window.PetStage && window.PetStage.setPaused) { window.PetStage.setPaused(true); return; } window.PetFrames && window.PetFrames.setPaused && window.PetFrames.setPaused(true); })()"
    : "(() => { if (window.PetStage && window.PetStage.setPaused) { window.PetStage.setPaused(false); return; } window.PetFrames && window.PetFrames.setPaused && window.PetFrames.setPaused(false); })()";
  try {
    const pending = characterWindow.webContents.executeJavaScript(script, true);
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
  } catch {}
}

function applyFullscreenAction(reason = 'foreground') {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  const action = desktop.fullscreenAction({
    fullscreen: desktopFullscreen,
    locked: desktopLocked,
    focus: desktopFocus,
    behavior: eyesSettings.fullscreen,
    hiddenByFullscreen,
    userHidden,
  });
  if (action === 'hide') {
    stopMotion('fullscreen', { snap: true, sendIdle: false });
    if (characterWindow.isVisible()) characterWindow.hide();
    hiddenByFullscreen = true;
    // P71-S9：全屏把桌宠隐藏后，不让电脑任务在“看不见她”时继续操作电脑（自动暂停，主人回来后可继续/取消）。
    pauseComputerTaskIfActive('fullscreen');
    log(`全屏窗口 → 隐藏角色（${reason}）`);
  } else if (action === 'show') {
    if (!characterWindow.isVisible()) characterWindow.showInactive();
    hiddenByFullscreen = false;
    behaviorCtl?.interrupt(Date.now(), 'fullscreen-exit');
    log(`退出全屏 → 恢复角色（${reason}）`);
  } else if (action === 'breathe') {
    if (!characterWindow.isVisible() && !userHidden) characterWindow.showInactive();
    hiddenByFullscreen = false;
    send('pet:scene', 'idle');
  }
}

/** 宿主 /state 里的 desktop 段：设置同步 + 一次性命令（测前台/试拍）。 */
function applyDesktopFromHost(input) {
  if (!input || typeof input !== 'object') return;
  const nextEyes = desktop.normalizeEyes(input);
  const intervalChanged = nextEyes.intervalMs !== eyesSettings.intervalMs;
  eyesSettings = nextEyes;
  const nextFocus = input.focus === true;
  const focusChanged = nextFocus !== desktopFocus;
  desktopFocus = nextFocus;
  if (focusChanged) applyFullscreenAction('focus');
  const force = Number(input.forceForeground);
  if (Number.isFinite(force) && force > 0 && force !== handledForceSeq) {
    handledForceSeq = force;
    void runForeground('page');
  }
  const request = input.request;
  if (request && typeof request === 'object' && request.kind === 'shot' && request.id && request.id !== handledShotRequest) {
    handledShotRequest = String(request.id);
    void runShotRequest(request);
  }
  if (intervalChanged) scheduleForeground();
}

async function runForeground(reason = 'interval') {
  if (foregroundBusy) return;
  if (!desktop.shouldPollForeground({ locked: desktopLocked, focus: desktopFocus })) return;
  foregroundBusy = true;
  try {
    const result = await DESKTOP.readForeground();
    lastDesktopCheckedAt = Date.now();
    if (!result.ok) {
      lastDesktopError = String(result.reason || 'error').slice(0, 32);
      lastForegroundSummary = null;
      lastForegroundKey = '';
      foregroundSynced = false;
      const detail = result.detail ? `（${String(result.detail).slice(0, 120)}）` : '';
      log(`前台读取失败：${lastDesktopError}${detail}`);
      await postHost('/desktop', {
        ok: false, code: `PET_FOREGROUND_${lastDesktopError}`.slice(0, 40), checkedAt: lastDesktopCheckedAt,
      });
      return;
    }
    lastDesktopError = '';
    const summary = result.summary;
    const key = desktop.foregroundKey(summary);
    const changed = key !== lastForegroundKey;
    if (changed) {
      lastForegroundKey = key;
      lastForegroundSince = Date.now();
    }
    lastForegroundSummary = summary;
    // P67-S3-hotfix：变化/页面测前台/启动首轮/上次没 ack → 带完整摘要；
    // 其余情况只发心跳，避免每 5 分钟重复标题。
    const full = desktop.shouldSendFullForeground({ reason, changed, synced: foregroundSynced });
    const body = full
      ? { ok: true, changed, checkedAt: lastDesktopCheckedAt, locked: desktopLocked, ...summary }
      : {
        ok: true, changed: false, checkedAt: lastDesktopCheckedAt, locked: desktopLocked,
        fullscreen: summary.fullscreen === true,
      };
    const posted = await postHost('/desktop', body);
    foregroundSynced = posted?.ok !== false;
    desktopFullscreen = summary.fullscreen === true;
    applyFullscreenAction(reason);
  } finally {
    foregroundBusy = false;
  }
}

function scheduleForeground() {
  if (desktopTimer) { clearInterval(desktopTimer); desktopTimer = null; }
  if (foregroundFirstRun) { clearTimeout(foregroundFirstRun); foregroundFirstRun = null; }
  // 纯截图/soak 测试不读真实前台；只有显式 fixture/interval 才开（smoke 用）。
  if (TEST_MODE && !FOREGROUND_FIXTURE && !DESKTOP_INTERVAL_OVERRIDE) return;
  const intervalMs = DESKTOP_INTERVAL_OVERRIDE || eyesSettings.intervalMs;
  desktopTimer = setInterval(() => { void runForeground('interval'); }, intervalMs);
  desktopTimer.unref?.();
  foregroundFirstRun = setTimeout(() => { void runForeground('start'); }, 2500);
  foregroundFirstRun.unref?.();
}

/** 页面点「试拍」：抓屏 → 本机 OCR/打码 → 只把打码后的 PNG 回传宿主。 */
async function runShotRequest(request) {
  if (shotBusy) return;
  shotBusy = true;
  const requestId = String(request && request.id ? request.id : '');
  try {
    const result = await DESKTOP.captureAndMask({
      desktopCapturer, screen, nativeImage, mask: eyesSettings.mask,
    });
    if (!result.ok) {
      // 明确失败：不传原图，只回 code，让页面显示“这次没拍成”。
      await postHost('/shot', {
        requestId, ok: false, code: String(result.code || 'PET_SHOT_FAILED').slice(0, 40),
      }, 15000);
      return;
    }
    await postHost('/shot', {
      requestId,
      ok: true,
      masked: true,
      png: result.pngBase64,
      width: result.width,
      height: result.height,
      maskedCount: result.maskedCount,
      categories: result.categories,
      ocrSummary: result.ocrText,
      ocrLines: result.ocrLines,
      ocrOk: true,
      at: result.at,
    }, 20000);
  } catch {
    await postHost('/shot', { requestId, ok: false, code: 'PET_SHOT_FAILED' }, 15000);
  } finally {
    shotBusy = false;
  }
}

// ── P66-S6 / P67-S4：主循环 home_pet 指令（说/做/安静/偷看/移动/表演/表情/自拍）──
// 指令由宿主 /state 下发；桌宠按 id 只执行一次，然后回执 /directive/ack（带 ok/code）。
function clearPeekTimers() {
  for (const timer of peekTimers) { try { clearTimeout(timer); } catch {} }
  peekTimers = [];
}

/** 偷看先用 scared→sleep→idle 代（帧包暂时没有偷看素材）。 */
function playPeek(text) {
  clearPeekTimers();
  send('pet:scene', 'scared');
  if (text && Date.now() >= quietUntil) showBubbleReply({ text: String(text).slice(0, 120), at: Date.now() });
  const toSleep = setTimeout(() => {
    send('pet:scene', 'sleep');
    const toIdle = setTimeout(() => { send('pet:scene', 'idle'); }, 3500);
    toIdle.unref?.();
    peekTimers.push(toIdle);
  }, 1600);
  toSleep.unref?.();
  peekTimers.push(toSleep);
}

/** P67-S4：跟随鼠标的定时器与停止（超时/拖拽/菜单/全屏/专注都会停）。 */
function stopFollow(reason = '') {
  if (followTimer) { clearInterval(followTimer); followTimer = null; }
  if (followUntil) {
    followUntil = 0;
    if (reason) log(`跟随停止（${reason}）`);
  }
}

function followTick() {
  if (!followUntil) return;
  if (Date.now() >= followUntil) { stopFollow('timeout'); return; }
  const blocked = movementBlockedReason({ ignoreMainPhase: true, ignoreMenu: true });
  if (blocked) { stopFollow(`blocked:${blocked}`); return; }
  if (motion) return;
  let cursor = null;
  try { cursor = screen.getCursorScreenPoint(); } catch {}
  if (!cursor) { stopFollow('no-cursor'); return; }
  const area = workAreaForRect({ x: cursor.x, y: cursor.y, width: 1, height: 1 });
  const content = contentSizeNow();
  const x = Math.round(Math.max(area.x, Math.min(area.x + area.width - content.width, cursor.x - content.width / 2)));
  const result = startMotionTo({ x, mode: 'taskbar', action: 'approach', speed: MOTION_SPEED.approach, reason: 'home_pet:follow', ignoreMainPhase: true, ignoreMenu: true, graphWalk: true });
  if (!result.ok) stopFollow(result.reason || result.code || 'blocked');
}

function startFollow(seconds) {
  stopFollow('restart');
  followUntil = Date.now() + Math.max(5, Math.min(120, Number(seconds) || 30)) * 1000;
  if (!followTimer) {
    followTimer = setInterval(followTick, 1500);
    followTimer.unref?.();
  }
  followTick();
}

/**
 * 动作/表情只映射到当前帧包**实际存在**的动作（新包 22 条；老包 7 条自动收缩）。
 * P70-S5 phase 2：跨皮肤回退/热切换后必须重算（SKIN/FRAME_PACK 是 let）。
 */
function refreshFrameDerived() {
  FRAME_ACTIONS = new Set(FRAME_PACK.ok
    ? FRAME_PACK.actions.map((item) => item.id)
    : ['idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done']);
  ONE_SHOT_SCENES = new Set((FRAME_PACK.ok ? FRAME_PACK.actions : [])
    .filter((item) => item.oneShot === true).map((item) => item.id));
  if (!ONE_SHOT_SCENES.size) { ONE_SHOT_SCENES.add('click'); ONE_SHOT_SCENES.add('scared'); ONE_SHOT_SCENES.add('done'); }
  /** 皮肤语义动作 → 帧包动作；没有皮肤/映射就用内置兜底（老包行为不变）。 */
  const pick = (semantic, fallback) => {
    const skinAction = SKIN.ok && SKIN.actions[semantic] ? String(SKIN.actions[semantic].frame || '') : '';
    if (skinAction && FRAME_ACTIONS.has(skinAction)) return skinAction;
    return FRAME_ACTIONS.has(fallback) ? fallback : 'idle';
  };
  const clickLike = () => pick('click', 'click');
  POSE_SCENES = Object.freeze({
    idle: 'idle',
    click: clickLike(),
    drag: pick('drag', 'drag'),
    work: pick('work', 'work'),
    sleep: pick('sleep', 'sleep'),
    scared: pick('scared', 'scared'),
    done: pick('done', 'done'),
    pat: pick('pat', clickLike()),
    poke: pick('poke', clickLike()),
    tickle: pick('tickle', clickLike()),
    tail: pick('tail', clickLike()),
    hold: pick('hold', pick('drag', 'drag')),
    dizzy: pick('dizzy', 'scared'),
    wave: pick('wave', 'done'),
    happy: pick('done', 'done'),
    shy: pick('shy', clickLike()),
    angry: pick('angry', 'scared'),
  });
  /** 帧包真表情：映射表在 manifest.expressions（Task S7 §1.5），代码里不硬编码 if-else。 */
  const manifestExpr = FRAME_PACK.ok && FRAME_PACK.manifest && FRAME_PACK.manifest.expressions
    && typeof FRAME_PACK.manifest.expressions === 'object' ? FRAME_PACK.manifest.expressions : {};
  const skinExpr = SKIN.ok && SKIN.expressions && typeof SKIN.expressions === 'object' ? SKIN.expressions : {};
  const out = {};
  for (const [key, value] of [...Object.entries(manifestExpr), ...Object.entries(skinExpr)]) {
    const action = String(value || '');
    if (action && FRAME_ACTIONS.has(action)) out[String(key).toLowerCase()] = action;
  }
  FRAME_EXPRESSIONS = Object.freeze(out);
  FRAME_EXPRESSION_HINT = `帧包里没有这个表情；可用：${Object.keys(FRAME_EXPRESSIONS).join('/') || '（本包没有真表情）'}`;
}
refreshFrameDerived();
// ── P71-S5：形态管理器接线（R18）──────────────────────────────────────────
/** 把当前旧全局（SKIN/FRAME_PACK/...）抓成一份上下文快照。 */
function captureSkinContext() {
  return {
    id: SKIN_ID,
    skin: SKIN,
    framePack: FRAME_PACK,
    skinDir: SKIN_DIR,
    packDir: PACK_DIR,
    resolution: { ...SKIN_RESOLUTION },
  };
}

/** 这份上下文是不是「Q 版 flash 身体」：声明 form=flash / 只有帧包 / 历史 flash id。 */
function flashLikeContext(ctx) {
  if (!ctx || !ctx.skin) return false;
  if (ctx.skin.formHint === 'flash') return true;
  if (ctx.id === 'flash') return true;
  if (ctx.framePack && ctx.framePack.ok === true && String(ctx.framePack.id || '') === 'flash') return true;
  return false;
}

/** 形态上下文换入旧全局（老代码继续读 SKIN/FRAME_PACK/PACK_DIR/SKIN_RESOLUTION）。 */
function adoptSkinContext(ctx) {
  if (!ctx) return false;
  SKIN = ctx.skin;
  FRAME_PACK = ctx.framePack;
  SKIN_ID = ctx.id;
  SKIN_DIR = ctx.skinDir;
  PACK_DIR = ctx.packDir;
  SKIN_RESOLUTION = { ...ctx.resolution };
  ACTIVE_CONTEXT = ctx;
  refreshFrameDerived();
  return true;
}

/**
 * P72-S9：新 flash-next 动作图包读取为「motion-only flash 上下文」。
 * 数据在 data/pet/packs/flash-next（skin.json 声明 form=flash + motion-graph.json + mobile-manifest.json + anchors/loops/edges）。
 * 不再需要旧 data/pet/skins/flash 或 data/pet/packs/flash；旧帧舞台不参与，画面由 motion flash 视频层负责。
 */
function readMotionFlashPackDir(dir) {
  try {
    if (!dir) return null;
    const raw = readJson(path.join(dir, 'skin.json'), null);
    if (!raw || typeof raw !== 'object') return null;
    const declared = String(raw.form || raw.role || '').toLowerCase();
    if (declared !== 'flash') return null;
    if (!fs.existsSync(path.join(dir, 'motion-graph.json'))) return null;
    const id = /^[a-z0-9][a-z0-9-]{0,31}$/.test(String(raw.id || '')) ? String(raw.id) : 'flash-next';
    const licenseSrc = raw.license && typeof raw.license === 'object' ? raw.license : {};
    const trans = raw.transition && typeof raw.transition === 'object' ? raw.transition : {};
    const name = skinText(raw.name, 60, id);
    const version = skinText(raw.version, 20, '1.0.0');
    const skin = {
      ok: true, id, name, version, formHint: 'flash', dir, reason: '', detail: '', errors: [],
      license: {
        name: skinText(licenseSrc.name, 60, '项目自有原创'),
        commercialUse: licenseSrc.commercialUse === true,
        attribution: skinText(licenseSrc.attribution, 240, ''),
        sources: Array.isArray(licenseSrc.sources) ? licenseSrc.sources.map((v) => String(v ?? '').trim()).filter((v) => /^https?:\/\//i.test(v)).slice(0, 8) : [],
      },
      frameDir: '', frameSource: '', framePack: '', actions: {}, expressions: {},
      transition: { ms: Number.isFinite(Number(trans.ms)) ? Math.round(Math.min(1000, Math.max(0, Number(trans.ms)))) : 120, style: String(trans.style) === 'none' ? 'none' : 'fade' },
      fallback: 'frame', live2d: { ok: false, model3: '', file: '', url: '', scale: 1 }, hybrid: normalizeHybridConfig(raw.hybrid, {}),
    };
    const framePack = { ok: false, id: '', name: '', reason: 'motion-only', detail: '新 flash 由 flash-next 动作图视频层呈现；旧帧包已归档', dir, actions: [], manifest: null };
    return {
      id, motionOnly: true, skin, framePack, skinDir: dir, packDir: dir,
      resolution: { requestedId: 'flash', activeId: id, activeName: name, fallback: false, reason: 'motion-flash-pack', packFallback: false, packFallbackReason: '', at: Date.now() },
    };
  } catch { return null; }
}

/** motion-only flash 上下文（新 flash-next）；旧帧 flash 皮肤不算 motionOnly。 */
function isMotionFlashContext(ctx) {
  return Boolean(ctx && ctx.motionOnly === true);
}

/**
 * 自动解析 flash 形态（P72-S9）：
 *   1. 新 flash-next 动作图包（data/pet/packs/<id>：skin.json form=flash + motion-graph.json）→ motion-only 上下文；
 *   2. 兜底：仍声明 form=flash 且自带真实帧包的用户/夹具旧式 q 版皮肤（真实旧 skins/flash 已归档，不参与当前安装）；
 *   3. motion-only 可用性由 flashAvailable() 依 motion runtime live + flash capability 判定；不可用 → pro / placeholder。
 */
function discoverFlashContext() {
  try {
    // 1) 新 flash-next 动作图包（优先）。
    const packsRoot = path.join(DATA_DIR, 'packs');
    const motionCandidates = [];
    if (fs.existsSync(packsRoot)) {
      for (const entry of fs.readdirSync(packsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const id = String(entry.name || '');
        if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) continue;
        const ctx = readMotionFlashPackDir(path.join(packsRoot, id));
        if (ctx) motionCandidates.push({ score: id === 'flash-next' ? 0 : 1, ctx });
      }
    }
    motionCandidates.sort((a, b) => a.score - b.score || a.ctx.id.localeCompare(b.ctx.id));
    if (motionCandidates.length) return motionCandidates[0].ctx;
    // 2) 兼容自定义/夹具旧式 flash 皮肤（仅当它真实声明 form=flash 且帧包可用；不再引用真实 data 的旧 flash）。
    const root = path.join(DATA_DIR, 'skins');
    if (!fs.existsSync(root)) return null;
    const candidates = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = String(entry.name || '');
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) continue;
      const raw = readJson(path.join(root, id, 'skin.json'), null);
      if (!raw || typeof raw !== 'object') continue;
      const declared = String(raw.form || raw.role || '').toLowerCase();
      const declaredFlash = declared === 'flash';
      const legacyFlash = id === 'flash';
      if (!declaredFlash && !legacyFlash) continue;
      if (declared === 'pro') continue;
      const skin = readSkinPack(id);
      if (!skin || skin.ok !== true) continue;
      const pack = skin.frameDir ? readFramePack(skin.frameDir) : null;
      if (!pack || pack.ok !== true) continue;
      let score = declaredFlash ? 0 : 1;
      if (PRO_CONTEXT && id === PRO_CONTEXT.id) score += 4;
      candidates.push({
        score,
        ctx: {
          id,
          skin,
          framePack: pack,
          skinDir: path.join(root, id),
          packDir: pack.dir,
          resolution: {
            requestedId: 'flash',
            activeId: id,
            activeName: skin.name || id,
            fallback: false,
            reason: declaredFlash ? 'form-field' : 'flash-skin',
            packFallback: false,
            packFallbackReason: '',
            at: Date.now(),
          },
        },
      });
    }
    candidates.sort((a, b) => a.score - b.score || a.ctx.id.localeCompare(b.ctx.id));
    return candidates.length ? candidates[0].ctx : null;
  } catch {
    return null;
  }
}

/** 当前身体形态（不含 whale）：flash-like 的主皮肤在 pro 槽里也按 flash 语义算。 */
function currentForm() {
  if (petForm === 'whale') return 'whale';
  if (skinForm === 'flash') return 'flash';
  return flashLikeContext(PRO_CONTEXT) ? 'flash' : 'pro';
}

function flashBroken() {
  return FLASH_BROKEN_AT > 0;
}

function flashReasonNow() {
  if (FLASH_BROKEN_AT > 0) return 'load-failed';
  if (!FLASH_CONTEXT) return flashLikeContext(PRO_CONTEXT) ? '' : 'missing';
  if (!FLASH_CONTEXT.skin || FLASH_CONTEXT.skin.ok !== true) return 'bad-skin';
  if (isMotionFlashContext(FLASH_CONTEXT)) {
    if (!motionIsLive()) return String(motionGraphInfo.reason || 'motion-unavailable');
    let supportsFlash = false;
    try { supportsFlash = motionRuntime.supports('pose', 'idle', 'flash') === true; } catch { supportsFlash = false; }
    return supportsFlash ? '' : 'motion-no-flash';
  }
  if (!FLASH_CONTEXT.framePack || FLASH_CONTEXT.framePack.ok !== true) {
    return String((FLASH_CONTEXT.framePack && FLASH_CONTEXT.framePack.reason) || 'pack-missing');
  }
  return '';
}

/**
 * flash 是否可用（缺失/坏/本会话加载失败都算不可用）。
 * P72-S9：新 flash 是 motion-only（flash-next 动作图包）→ 必须运行时 live 且图具备 flash 能力；
 * 旧帧 flash 皮肤仅作为自定义/夹具兼容路径，需自身 framePack 可用。不可用 → 宿主回 pro / placeholder。
 */
function flashAvailable() {
  if (FLASH_BROKEN_AT > 0) return false;
  if (!FLASH_CONTEXT) return flashLikeContext(PRO_CONTEXT);
  if (!FLASH_CONTEXT.skin || FLASH_CONTEXT.skin.ok !== true) return false;
  if (isMotionFlashContext(FLASH_CONTEXT)) {
    if (!motionIsLive()) return false;
    try { return motionRuntime.supports('pose', 'idle', 'flash') === true; } catch { return false; }
  }
  return Boolean(FLASH_CONTEXT.framePack && FLASH_CONTEXT.framePack.ok === true);
}

/**
 * motionInit 成功/失败/关闭/换包后同步新 flash 可用性：
 * - 从实际加载的 motion 包目录（可为隔离 --motion-graph-dir 只读外部目录）识别 flash-next，建立 motion-only 上下文；
 * - 可用 → formCtl flashAvailable=true（不再需要旧 skins/flash、packs/flash）；
 * - 不可用且当前正处 flash → handleFlashUnavailable 回当前 pro(genzai-v4) / placeholder。
 */
function syncFlashAvailabilityFromMotion(reason = 'sync') {
  let ctxChanged = false;
  try {
    if (motionIsLive() && motionGraphInfo.packDir) {
      const ctx = readMotionFlashPackDir(motionGraphInfo.packDir);
      if (ctx && motionRuntime.supports('pose', 'idle', 'flash') === true
        && (!FLASH_CONTEXT || !isMotionFlashContext(FLASH_CONTEXT) || String(FLASH_CONTEXT.packDir || '') !== String(ctx.packDir || ''))) {
        FLASH_CONTEXT = ctx;
        ctxChanged = true;
      }
    }
  } catch { /* 保底走原可用性判定 */ }
  if (motionIsLive() && FLASH_CONTEXT && isMotionFlashContext(FLASH_CONTEXT)) {
    try { if (motionRuntime.supports('pose', 'idle', 'flash') === true && FLASH_BROKEN_AT > 0) FLASH_BROKEN_AT = 0; } catch { /* ignore */ }
  }
  const ok = flashAvailable();
  try { formCtl.setFlashAvailable(ok, flashReasonNow()); } catch { /* ignore */ }
  if (ctxChanged && skinForm === 'flash' && isMotionFlashContext(FLASH_CONTEXT)) {
    try {
      adoptSkinContext(FLASH_CONTEXT);
      if (characterWindow && !characterWindow.isDestroyed()) send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel(), state: readState() });
    } catch { /* renderer 可由后续 config 同步 */ }
  }
  if (!ok && skinForm === 'flash' && isMotionFlashContext(FLASH_CONTEXT) && FLASH_BROKEN_AT === 0) {
    // 新 flash 运行时底座已不在 → 回当前安全 pro / placeholder（不再保留旧 flash 身体）。
    try { handleFlashUnavailable(`motion:${String(reason || 'unavailable')}`); } catch { /* 下方 setSkinForm 也会尝试 */ }
  }
  // P77-FIX2：主人选了「只用 flash」时，flash 由不可用变可用要自动补上（不用改设置/重启）。
  if (ok && formMode === 'flash' && skinForm !== 'flash' && petForm !== 'whale') {
    try { applyFormModePreference(`flash-available:${String(reason || 'sync')}`); } catch { /* 下次设置轮询/动作时再试 */ }
  }
  return ok;
}

/** 初始化形态上下文（模块加载时跑一次；不碰窗口）。 */
function initFormContexts() {
  PRO_CONTEXT = captureSkinContext();
  ACTIVE_CONTEXT = PRO_CONTEXT;
  FLASH_CONTEXT = discoverFlashContext();
  formCtl.setCurrent(currentForm(), 'startup');
  formCtl.setFlashAvailable(flashAvailable(), flashReasonNow());
  log(`形态就绪：pro=${PRO_CONTEXT.id || '(内置)'}${flashLikeContext(PRO_CONTEXT) ? '(flash-like)' : ''} · flash=${FLASH_CONTEXT ? FLASH_CONTEXT.id + (isMotionFlashContext(FLASH_CONTEXT) ? '(motion)' : '') : '无'} · 当前=${currentForm()}`);
}
initFormContexts();

/** 形态窗口尺寸：不传 display 时按角色窗当前所在屏；尺寸受屏幕可用区限高。 */
function displayForWindow() {
  try {
    const b = contentBoundsNow();
    if (b) {
      return screen.getDisplayMatching({
        x: Math.round(b.x), y: Math.round(b.y),
        width: Math.max(1, Math.round(b.width)), height: Math.max(1, Math.round(b.height)),
      });
    }
    return screen.getPrimaryDisplay();
  } catch {
    return null;
  }
}

/** 按形态 + 设置大小 + 所在屏算目标窗口（内容区）尺寸；requested 是持久化值，effective 是限高后。 */
function targetWindowSizeFor(form, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const key = ['pro', 'flash', 'whale'].includes(String(form)) ? String(form) : 'pro';
  const cfg = opts.settings && typeof opts.settings === 'object' ? opts.settings : settingsSnapshot();
  const sizes = formGeometry.resolveFormSizes(cfg);
  const display = opts.display || displayForWindow();
  const eff = formGeometry.effectiveSize(key, sizes[key], display);
  return {
    form: key,
    width: eff.windowSize.width,
    height: eff.windowSize.height,
    requested: eff.requested,
    scale: eff.effective,
    maxScale: eff.maxSize,
    capped: eff.capped,
    displayId: display && display.id != null ? String(display.id) : '',
  };
}

function targetWindowSize() {
  return targetWindowSizeFor(currentForm());
}

/** 发给 renderer 的设置：内层 scale 固定 1（画面铺满内容区；缩放由窗口尺寸承担）。 */
function rendererSettingsSnapshot() {
  const cfg = settingsSnapshot();
  return {
    ...cfg,
    scale: 1,
    formSizes: formGeometry.resolveFormSizes(cfg),
    form: currentForm(),
  };
}

/** 当前形态/大小/窗口摘要（上报/自拍/日志用）。 */
function formStatusPayload() {
  const size = contentSizeNow();
  const sizes = formGeometry.resolveFormSizes(settingsSnapshot());
  return {
    form: currentForm(),
    bodyForm: skinForm,
    // P77-FIX2：主人选的形态（auto/pro/flash）+ 想用 flash 但不可用时的原因；页面/菜单只读。
    formMode,
    formModeFallbackReason,
    formAvailable: formCtl.snapshot().available,
    flashAvailable: flashAvailable(),
    flashReason: flashReasonNow(),
    formSizes: sizes,
    formSize: sizes[currentForm()] || sizes.pro,
    capped: targetWindowSize().capped === true,
    effectiveSize: targetWindowSize().scale,
    windowSize: { width: size.width, height: size.height },
    switches: formCtl.snapshot().switches,
  };
}

/** 只改角色窗内容区尺寸（不重定位）；min/max 锁跟着新尺寸走。 */
function setCharacterContentSize(size, reason) {
  const win = characterWindow;
  if (!win || win.isDestroyed()) return false;
  const width = Math.max(8, Math.round(Number(size && size.width) || WINDOW.width));
  const height = Math.max(8, Math.round(Number(size && size.height) || WINDOW.height));
  suppressSizeGuard(900);
  try {
    if (win.isMaximized()) win.unmaximize();
    if (win.isFullScreen()) win.setFullScreen(false);
    // 先放开锁（窗口只能缩到 min / 只能放到 max），设好内容区尺寸后再按新尺寸锁回。
    win.setMinimumSize(1, 1);
    win.setMaximumSize(20000, 20000);
    win.setContentSize(width, height);
    let outer = [width, height];
    try { outer = win.getSize(); } catch {}
    win.setMinimumSize(outer[0], outer[1]);
    win.setMaximumSize(outer[0], outer[1]);
    // P72-S2 后续（R-DRAG2）：锁完 min/max 后把这一次真实外框尺寸记下来；拖动只认这份稳定外框，绝不每 tick 读 getBounds 回填。
    windowOuterLock = { width: Math.round(Number(outer[0]) || width), height: Math.round(Number(outer[1]) || height), contentWidth: width, contentHeight: height, form: currentForm(), at: Date.now() };
  } catch {}
  log(`形态窗口尺寸：${width}×${height}（${String(reason || 'resize').slice(0, 40)}）`);
  return true;
}

/**
 * 形态/大小变化后把窗口内容区改到目标尺寸，并按当前形态重新贴位：
 *   · 人形：保持脚底线和中心 x，重新贴地面；
 *   · 鲸鱼：保持本体中心，按整屏 bounds 夹回。
 */
function applyFormWindowSize(reason) {
  const win = characterWindow;
  if (!win || win.isDestroyed()) return { ok: false, code: 'PET_FORM_NO_WINDOW' };
  const target = targetWindowSize();
  const current = contentSizeNow();
  if (Math.abs(current.width - target.width) <= 0 && Math.abs(current.height - target.height) <= 0) {
    return { ok: true, changed: false, size: target };
  }
  const before = contentBoundsNow();
  setCharacterContentSize({ width: target.width, height: target.height }, `form:${reason}`);
  if (dragging && dragSession) {
    // P72-S2 后续（R-DRAG2）：拖动中形态/尺寸真的变化（典型：授权收回 → 电脑任务结束 → 自动 flash→pro）：
    // 不能按旧地面位置把窗口拽走；也不每 tick 读 getBounds —— 只用 setCharacterContentSize 刚锁定的那一次稳定外框
    // （windowOuterLock，一次捕获）更新 session.outer，再按抓取比例重算 offset 并立即跟回光标。平时拖动不走这里、尺寸恒定。
    const nextOuter = windowOuterLockNow() || (() => { try { const b = characterWindow.getBounds(); return { width: b.width, height: b.height }; } catch { return null; } })();
    if (nextOuter) dragController.resizeDrag(dragSession, nextOuter);
    syncDragMirror();
    moveWindowToCursor();
    send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
    log(`窗口随形态大小：${current.width}×${current.height} → ${target.width}×${target.height}（${reason}；拖动中按新稳定外框重算抓取偏移 ${nextOuter ? `${nextOuter.width}×${nextOuter.height}` : '?'}）`);
    return { ok: true, changed: true, size: target, dragging: true };
  }
  if (!before) return { ok: true, changed: true, size: target };
  if (!formPlacementReady) {
    // 启动早期只调窗口尺寸；位置/state 等 applyStartupForm 按保存的形态位置落定后再写。
    send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
    log(`窗口随形态大小：${current.width}×${current.height} → ${target.width}×${target.height}（${reason}；启动早期只调尺寸，不写 state）`);
    return { ok: true, changed: true, size: target };
  }
  if (petForm === 'whale') {
    const wantX = before.x + before.width / 2 - target.width / 2;
    const wantY = before.y + before.height / 2 - target.height / 2;
    const clamped = clampWhalePosition(wantX, wantY);
    if (!TEST_MODE) applyContentPosition(clamped.x, clamped.y);
    if (!TEST_MODE) saveWhaleState({ x: clamped.x, y: clamped.y, displayId: clamped.displayId }, `resize:${reason}`);
  } else {
    const feet = feetOffsetFor(target.height);
    const mode = groundState.mode === 'windowtop' ? 'windowtop' : 'taskbar';
    const centerX = before.x + before.width / 2;
    const resolved = resolveGroundNow(mode, centerX - target.width / 2);
    if (resolved && resolved.ok === true) {
      rememberGround(resolved);
      // windowtop 目标可能因前台变化不可用 → resolveGroundNow 会回任务栏；以结果为准。
      if (!TEST_MODE) applyContentPosition(resolved.x, resolved.y);
      saveGroundState(resolved, `resize:${reason}`);
    }
  }
  send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
  log(`窗口随形态大小：${current.width}×${current.height} → ${target.width}×${target.height}（${reason}；${currentForm()} ${Math.round(target.scale * 100)}%${target.capped ? '，已按屏限高' : ''}）`);
  return { ok: true, changed: true, size: target };
}

/**
 * 切换人形身体形态（pro ↔ flash）：换上下文 + 推新 model（renderer 按皮肤过渡淡入淡出）+ 窗口按形态大小重排。
 * 不处理动作链/飞行——调用方负责按需 abortActionChain / stopFlight。
 */
function setSkinForm(target, reason, options = {}) {
  const want = target === 'flash' ? 'flash' : 'pro';
  const force = options && options.force === true;
  if (petForm === 'whale') return { ok: false, code: 'PET_FORM_WHALE', form: 'whale' };
  // P77-FIX2：主人手动锁定形态时，自动切换必须服从（force 只给“按偏好落位/不可用回退”内部用）。
  if (!force && want === 'flash' && formMode === 'pro') {
    return {
      ok: false, code: 'PET_FORM_MODE_PRO', form: currentForm(), reason: 'form-mode-pro', fallback: true,
      error: '形态设置是「只用 pro」，不会切到 flash',
      hint: '形态设置是「只用 pro」；想用 flash 请把形态改成「自动」或「只用 flash」',
    };
  }
  if (!force && want === 'pro' && formMode === 'flash' && flashAvailable()) {
    // 只用 flash：不切回 pro，也不打断画面；调用方看到 changed:false 即可。
    return { ok: true, form: currentForm(), changed: false, reason: 'form-mode-flash' };
  }
  if (want === 'flash' && !flashAvailable()) {
    formCtl.setFlashAvailable(false, flashReasonNow());
    return {
      ok: false, code: 'PET_FORM_FLASH_UNAVAILABLE', form: currentForm(),
      reason: flashReasonNow(), hint: 'flash 未安装或加载失败；已保持 pro',
    };
  }
  if (want === 'pro' && flashLikeContext(PRO_CONTEXT) && flashLikeContext(ACTIVE_CONTEXT)) {
    // 用户当前皮肤本身就是 flash（没有单独的 pro 身体）→ 没有可回退的 pro。
    return {
      ok: false, code: 'PET_FORM_PRO_UNAVAILABLE', form: currentForm(),
      hint: '当前皮肤只有 flash 形态；切回 pro 需要设置里选一个带 Live2D/普通帧包的皮肤',
    };
  }
  if (skinForm === want) {
    if (formCtl.form() !== currentForm()) formCtl.setCurrent(currentForm(), reason);
    return { ok: true, form: currentForm(), changed: false };
  }
  skinForm = want;
  flashSwitchAt = want === 'flash' ? Date.now() : 0;
  // 换身体 = 换轮廓：旧形态的 alpha 掩膜作废，命中回到粗框/新掩膜（renderer 起好后会重新回传）。
  hitMask = null;
  const ctx = want === 'flash' ? FLASH_CONTEXT : PRO_CONTEXT;
  if (!adoptSkinContext(ctx)) {
    skinForm = want === 'flash' ? 'pro' : 'flash';
    return { ok: false, code: 'PET_FORM_CONTEXT_MISSING', form: currentForm() };
  }
  if (formCtl.form() !== currentForm()) formCtl.setCurrent(currentForm(), reason);
  // 换 model：renderer 的 applyConfig 检测到 modelIdentity 变化会 force 重建后端（带皮肤过渡淡入淡出）。
  send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel(), state: readState() });
  const resized = applyFormWindowSize(`form-${currentForm()}`);
  log(`形态切换 → ${currentForm()}（${reason}${resized && resized.changed ? '，窗口已重排' : ''}）`);
  // P72-S2：动作图运行时跟随身体形态（pro 子集 / flash 视频层 / whale 释放）；失败不影响形态本身。
  try { motionSyncForm(`skin:${reason}`); } catch (error) { log(`动作图形态同步失败：${String(error && error.message || error).slice(0, 100)}`); }
  return { ok: true, form: currentForm(), changed: true, windowSize: contentSizeNow() };
}

/**
 * P77-FIX2：把主人选的形态落到位（设置热应用 / flash 由不可用变可用 / 从鲸鱼回人形）。
 * 只服从 auto/pro/flash 三种；soft 模式（默认）由 setSkinForm 的偏好闸挡住后续自动切换。
 * flash 不可用时不黑屏：保持 pro，并把原因记进 formModeFallbackReason 供页面/菜单如实显示。
 */
function applyFormModePreference(reason = 'sync') {
  if (!characterWindow || characterWindow.isDestroyed()) return null;
  if (petForm === 'whale') return null; // 隐藏成小鲸鱼是另一形态；回人形时再按偏好落位
  if (formMode === 'auto') {
    formModeFallbackReason = '';
    if (skinForm !== 'flash') return null;
    // auto 的安静态是 pro：从强制 flash 切回自动时立刻落回 pro，之后动作再自动切。
    if (actionChain) abortActionChain('form-mode');
    if (flight) stopFlight('form-mode', { settle: true, sendIdle: false });
    return setSkinForm('pro', `form-mode:${String(reason).slice(0, 24)}`, { force: true });
  }
  if (formMode === 'pro') {
    formModeFallbackReason = '';
    if (skinForm !== 'flash') return null;
    if (actionChain) abortActionChain('form-mode');
    if (flight) stopFlight('form-mode', { settle: true, sendIdle: false });
    return setSkinForm('pro', `form-mode:${String(reason).slice(0, 24)}`, { force: true });
  }
  // formMode === 'flash'
  if (!flashAvailable()) {
    formModeFallbackReason = flashReasonNow() || 'missing';
    if (skinForm === 'flash') {
      if (actionChain) abortActionChain('form-mode-flash-unavailable');
      return handleFlashUnavailable(`form-mode:${String(reason).slice(0, 20)}`);
    }
    log(`形态设置=flash，但 flash 不可用（${formModeFallbackReason}）→ 已用 pro`);
    return null;
  }
  formModeFallbackReason = '';
  if (skinForm === 'flash') return null;
  if (actionChain) abortActionChain('form-mode');
  if (flight) stopFlight('form-mode', { settle: true, sendIdle: false });
  return setSkinForm('flash', `form-mode:${String(reason).slice(0, 24)}`, { force: true });
}

/**
 * flash 加载失败/运行中失效：中止依赖它的链/飞行，落回 pro（不把用户留在坏形态）。
 * 不覆盖 --skin=flash 这类「只有 flash 身体」的场景（PRO 也是 flash-like 时无处可回）。
 */
function handleFlashUnavailable(reason) {
  const why = String(reason || 'load-failed').slice(0, 40);
  if (FLASH_BROKEN_AT === 0) FLASH_BROKEN_AT = Date.now();
  formCtl.setFlashAvailable(false, why);
  const wasFlash = skinForm === 'flash';
  if (actionChain) abortActionChain('flash-unavailable');
  if (flight) stopFlight('flash-unavailable', { settle: true, sendIdle: false });
  // P72-S2：动作图 flash 视频层依赖新包；没有可回的 pro 身体时整包停用走旧路径（有 pro 时下面的 setSkinForm 会同步运行时）。
  if (motionRuntime && !motionRuntime.state().dead && (!PRO_CONTEXT || flashLikeContext(PRO_CONTEXT))) motionFallbackToLegacy('flash-unavailable');
  if (!wasFlash) return { ok: false, reason: why, form: currentForm() };
  if (!PRO_CONTEXT || flashLikeContext(PRO_CONTEXT)) {
    log(`flash 不可用（${why}），但没有可回退的 pro 身体 → 保持现状`);
    return { ok: false, reason: why, form: currentForm(), code: 'PET_FORM_PRO_UNAVAILABLE' };
  }
  // 上面的 abort 可能已触发 chain-end → chainFinishUi 先切回 pro；没切到就在这里补一刀。
  if (skinForm === 'flash') setSkinForm('pro', `flash-unavailable:${why}`);
  if (skinForm !== 'flash') {
    log(`flash 不可用（${why}）→ 回 pro`);
    return { ok: true, reason: why, form: currentForm(), switched: true };
  }
  return { ok: false, reason: why, form: currentForm(), code: 'PET_FORM_PRO_UNAVAILABLE' };
}

function frameExpressionAction(name) {
  return FRAME_EXPRESSIONS[String(name || '').toLowerCase()] || '';
}
/** 默认帧包没有 star/blush 真表情；host 会先拒绝，这里再兜底。 */
const EXPRESSION_SCENES = Object.freeze({
  normal: 'idle', closed: 'sleep', dots: 'work', question: 'click', open: 'scared', sweat: 'scared',
});
const UNSUPPORTED_EXPRESSIONS = new Set(['star', 'blush']);
/** Live2D 皮肤真表情语义（skin.json expressions：star/星星眼、shy/脸红…）。 */
const LIVE2D_EXPRESSION_SEMANTIC = Object.freeze({
  normal: '', closed: 'sleep', open: 'question', blush: 'shy', sweat: 'sweat',
  star: 'star', question: 'question', dots: 'think',
  // P71-S4：夸张 8 —— pro 模型 expression 与语义同名；闪版走基础表情 + 共用特效层。
  laugh: 'laugh', cry: 'cry', rage: 'rage', faint: 'faint',
  aggrieved: 'aggrieved', speechless: 'speechless', soul: 'soul',
});
const LEGACY_EXPRESSION_IDS = new Set(['normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots']);
const EXAGGERATED_EXPRESSION_IDS = new Set(expressionCatalog.EXAGGERATED_IDS);

/** 帧包路径的表情映射：先查 manifest/skin 的显式映射，夸张 8 再用基础表情兜底。 */
function resolveFrameExpressionTarget(semantic) {
  const direct = frameExpressionAction(semantic);
  if (direct) return { action: direct, explicit: true };
  if (EXAGGERATED_EXPRESSION_IDS.has(semantic)) {
    const base = expressionCatalog.flashBaseFor(semantic);
    const baseAction = base ? frameExpressionAction(base) : '';
    if (baseAction) return { action: baseAction, explicit: false };
  }
  return { action: '', explicit: false };
}

function clearSceneTimers() {
  if (actResetTimer) { try { clearTimeout(actResetTimer); } catch {} actResetTimer = null; }
  if (sceneRetriggerTimer) { try { clearInterval(sceneRetriggerTimer); } catch {} sceneRetriggerTimer = null; }
}

/** 显式动作结束：优先补一次宿主当前相位；宿主是 idle/waiting 才回 idle。 */
function endSceneOverride(reason = 'timeout') {
  clearSceneTimers();
  sceneOverrideUntil = 0;
  sceneOverrideReason = '';
  const target = pendingHostPhase || latestHostPhase;
  pendingHostPhase = null;
  if (target && ['thinking', 'tool', 'helper', 'done', 'failed', 'asking'].includes(String(target.phase || ''))) {
    send('pet:phase', {
      phase: String(target.phase), force: true,
      revision: Number(target.revision) || 0, source: String(target.source || 'host'),
    });
  } else {
    send('pet:scene', 'idle');
  }
  if (reason && reason !== 'timeout') log(`动作 override 结束（${reason}）→ 回到宿主相位`);
}

/**
 * 主循环显式动作：在 seconds 内锁住 scene，supervisor 相位/状态气泡都不得覆盖。
 * one-shot（click/scared/done）较长时每 6.5 秒重触发一次，保证 seconds 内不提前回 idle。
 */
function startSceneOverride(scene, seconds, reason) {
  lastDirectiveAt = Date.now();
  // P72-S2：显式旧动作/表情/自拍 override 是硬打断——动作图先收回安全姿势，视频层由 send('pet:scene') 让位（yield）。
  motionYieldForLegacy(reason || 'override');
  if (bubbleMode === 'status') hideBubble('scene-override');
  stopFollow(reason);
  clearSceneTimers();
  const safeScene = FRAME_ACTIONS.has(scene) ? scene : 'idle';
  const hold = Math.max(1, Math.min(15, Number(seconds) || 3));
  sceneOverrideUntil = Date.now() + hold * 1000;
  sceneOverrideReason = String(reason || '');
  send('pet:scene', safeScene);
  actResetTimer = setTimeout(() => endSceneOverride('timeout'), hold * 1000);
  actResetTimer.unref?.();
  if (ONE_SHOT_SCENES.has(safeScene) && hold > 7) {
    sceneRetriggerTimer = setInterval(() => {
      if (Date.now() >= sceneOverrideUntil) return;
      send('pet:scene', safeScene);
    }, 6500);
    sceneRetriggerTimer.unref?.();
  }
}

function playSceneFor(seconds, scene, reason) {
  startSceneOverride(scene, seconds, reason);
}

// ── P71-S4 R16：动作链 / 直接动作通道（步骤动作不经过语义场景映射）────────────
const DIRECT_ACTION_MOTIONS = new Set(['walk', 'run', 'fly', 'fly-hover', 'eat-rice', 'basin-lift']);
const CHAIN_TICK_MS = 50;

/** 直接动作 overide：`pet:scene` = `action:<id>`，由 character.js 直接按动作 id 分发（不经过 walk 观感/语义映射）。 */
function startActionOverride(actionId, seconds, reason) {
  const id = String(actionId || '').toLowerCase();
  if (!DIRECT_ACTION_MOTIONS.has(id)) {
    return { ok: false, code: 'PET_MOTION_UNAVAILABLE', reason: id, hint: '这个动作不能直接播' };
  }
  lastDirectiveAt = Date.now();
  motionYieldForLegacy(reason || 'override');
  if (bubbleMode === 'status') hideBubble('scene-override');
  stopFollow(reason);
  clearSceneTimers();
  const hold = Math.max(1, Math.min(15, Number(seconds) || 3));
  sceneOverrideUntil = Date.now() + hold * 1000;
  sceneOverrideReason = String(reason || '');
  send('pet:scene', `action:${id}`);
  actResetTimer = setTimeout(() => endSceneOverride('timeout'), hold * 1000);
  actResetTimer.unref?.();
  if (ONE_SHOT_SCENES.has(id) && hold > 7) {
    sceneRetriggerTimer = setInterval(() => {
      if (Date.now() >= sceneOverrideUntil) return;
      send('pet:scene', `action:${id}`);
    }, 6500);
    sceneRetriggerTimer.unref?.();
  }
  return {
    ok: true,
    backend: rendererBackend || lastRendererStats?.backend || '',
    mode: 'action', degraded: false,
  };
}

/** 运行期可覆盖的动作链目录：data/pet/chains.json；坏文件回退内置（P72-S9：旧 packs/flash/chains.json 已随旧 flash 归档，不再读取）。 */
function chainDocResolved() {
  const candidates = [
    path.join(DATA_DIR, 'chains.json'),
  ];
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (chainCore.validateChainDoc(raw).length === 0) return raw;
      log(`动作链覆盖文件非法，回退内置：${path.basename(file)}`);
    } catch {
      log(`动作链覆盖文件读取失败，回退内置：${path.basename(file)}`);
    }
  }
  return chainCore.getDefaultChainDoc();
}

/** 当前形态名（P71-S5：形态管理器接管；保留 S4 函数名给链/测试用）。 */
function chainCurrentForm() {
  return currentForm();
}

/** 某形态实际能播的动作 id 集（按该形态的皮肤/帧包上下文解析；链启动前逐项校验，不足就明确拒绝）。 */
function chainAvailableActionsFor(form) {
  const out = new Set();
  const ctx = form === 'flash' ? FLASH_CONTEXT : (form === 'pro' ? PRO_CONTEXT : ACTIVE_CONTEXT);
  const pack = ctx && ctx.framePack && ctx.framePack.ok ? ctx.framePack : FRAME_PACK;
  const skin = ctx && ctx.skin ? ctx.skin : SKIN;
  if (pack && pack.ok && Array.isArray(pack.actions)) {
    for (const item of pack.actions) if (item && item.id) out.add(String(item.id));
  }
  const liveUsable = rendererBackend === 'live2d' || rendererBackend === 'hybrid'
    || Boolean(skin && skin.ok && skin.backends && skin.backends.live2d && skin.backends.live2d.model3);
  if (form === 'pro' && skin && skin.ok && skin.actions && liveUsable) {
    for (const [key, entry] of Object.entries(skin.actions)) {
      if (entry && typeof entry === 'object' && entry.live2d) out.add(key);
    }
  }
  return out;
}

/** 链 move.to → 内容区左上角 {x,y}（屏幕 DIP；anchor 支持工作区/整屏角，或直接 x/y）。 */
function chainMoveTarget(move) {
  if (!move || typeof move !== 'object') return null;
  const to = move.to && typeof move.to === 'object' ? move.to : {};
  const bounds = contentBoundsNow();
  if (!bounds) return null;
  let display = null;
  try {
    display = screen.getDisplayMatching({
      x: Math.round(bounds.x), y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)),
    });
  } catch { display = null; }
  if (!display) {
    try { display = screen.getPrimaryDisplay(); } catch { display = null; }
  }
  const content = contentSizeNow();
  let groundY = null;
  try {
    if (display) groundY = ground.groundForDisplay(display).groundY;
  } catch { groundY = null; }
  const result = formGeometry.resolveMoveTarget({
    to,
    content,
    display: display ? { id: display.id, bounds: display.bounds, workArea: display.workArea } : null,
    feetOffset: feetOffsetFor(content.height),
    groundY: groundY != null ? groundY : undefined,
    margin: 12,
  });
  if (!Number.isFinite(result.x) || !Number.isFinite(result.y)) return null;
  return { x: result.x, y: result.y, anchor: result.anchor };
}

/** 旧接口：只取 x（S4 的测试/诊断仍可用）。 */
function chainMoveTargetX(move) {
  const target = chainMoveTarget(move);
  return target ? target.x : null;
}

function chainFinishUi(evt) {
  if (actionChainTimer) { clearInterval(actionChainTimer); actionChainTimer = null; }
  actionChain = null;
  if (motion && motion.chain === true) stopMotion('chain-end', { snap: true, sendIdle: false });
  // P71-S5：链正常跑完但飞行位移还没到点的（fly 步 until=actionEnd 的链）→ 中断时收掉并落地，不悬空。
  if (flight && evt && evt.reason !== 'done') stopFlight(`chain-${evt.reason || 'end'}`, { settle: true, sendIdle: false });
  // 交还宿主相位；没有待处理相位时回 idle。
  endSceneOverride(`chain-${evt.reason}`);
  // P71-S5 R18：链结束按 returnTo（缺省 pro）回形态；flash 不可用回 pro；whale 形态不动（等变回人形）。
  if (petForm !== 'whale') {
    const ret = formManager.normalizeForm(evt && evt.returnTo) || 'pro';
    const want = ret === 'flash' && flashAvailable() ? 'flash' : 'pro';
    if (want !== currentForm() || skinForm !== want) {
      const switched = setSkinForm(want, `chain-${evt.reason || 'end'}`);
      if (switched && switched.ok === false) log(`链结束回形态失败：${switched.code || ''}`);
    }
    if (formCtl.form() !== currentForm()) formCtl.setCurrent(currentForm(), `chain-${evt.reason || 'end'}`);
  }
}

/** 50ms 轮询：互锁打断 / 动作结束（帧包 ended 计数）/ 走到目标 / 步进/超时（逻辑在 chain-runner.js）。 */
function chainTick() {
  const runner = actionChain;
  if (!runner) return;
  const blocked = movementBlockedReason({ ignoreMainPhase: true });
  runner.tick(Date.now(), {
    blocked: blocked || '',
    endedCount: Number(lastFrameReport?.ended) || 0,
  });
  if (!runner.isActive() && actionChain === runner) {
    // 没走 onFinish 的兜底（理论上 chain-end 一定会回调）。
    if (actionChainTimer) { clearInterval(actionChainTimer); actionChainTimer = null; }
    actionChain = null;
  }
}

function abortActionChain(reason = 'override') {
  if (!actionChain) return false;
  try {
    const result = actionChain.interrupt(String(reason || 'override'));
    return Boolean(result && result.ok !== false);
  } catch {
    return false;
  }
}

/** 链触发入口（home_pet chain 指令 / pose motion=chain:<id>）：先逐项校验再接管画面。 */
function startActionChain(chainIdInput) {
  const id = String(chainIdInput || '').trim().toLowerCase();
  if (!id) return { ok: false, code: 'PET_CHAIN_UNKNOWN', error: '缺少动作链 id' };
  if (actionChain) {
    return { ok: false, code: 'PET_CHAIN_BUSY', error: '已经有一条动作链在跑', hint: '等它结束，或先拖拽/开菜单打断它' };
  }
  const blocked = movementBlockedReason({ ignoreMainPhase: true });
  if (blocked) {
    return { ok: false, code: 'PET_CHAIN_BLOCKED', reason: blocked, hint: '现在被拖拽/菜单/全屏/锁屏/专注/隐藏挡住，等会儿再试' };
  }
  if (petForm === 'whale') {
    return { ok: false, code: 'PET_CHAIN_FORM_MISMATCH', error: '小鲸鱼形态不能跑动作链', hint: '先变回人形' };
  }
  const doc = chainDocResolved();
  const chain = chainCore.findChain(doc, id);
  if (!chain) {
    const ids = (Array.isArray(doc.chains) ? doc.chains : []).map((item) => String(item && item.id ? item.id : '')).filter(Boolean);
    return { ok: false, code: 'PET_CHAIN_UNKNOWN', error: `未知动作链：${id}`, hint: ids.map((item) => `chain:${item}`).join('/') };
  }
  // P71-S5 R18：链声明 form（pro/flash）→ 启动前自动换成对应形态（flash 不可用则明确拒绝）；结束按 returnTo 回。
  const wantedForm = chain.form === 'flash' ? 'flash' : (chain.form === 'pro' ? 'pro' : currentForm());
  // P77-FIX2：主人手动锁定形态时，不同形态的动作链明确拒绝（不偷偷换形态，也不黑屏）。
  if (wantedForm === 'flash' && formMode === 'pro') {
    return {
      ok: false, code: 'PET_CHAIN_FORM_MODE_PRO',
      error: '这条动作链需要 flash，但形态设置是「只用 pro」',
      hint: '想跑这条链，把桌宠设置的形态改成「自动」或「只用 flash」；pro 子集动作仍可用',
      chainId: id, form: 'flash', currentForm: currentForm(),
    };
  }
  if (wantedForm === 'pro' && formMode === 'flash' && flashAvailable()) {
    return {
      ok: false, code: 'PET_CHAIN_FORM_MODE_FLASH',
      error: '这条动作链需要 pro，但形态设置是「只用 flash」',
      hint: '想跑这条链，把桌宠设置的形态改成「自动」或「只用 pro」；或换一条 flash 动作链',
      chainId: id, form: 'pro', currentForm: currentForm(),
    };
  }
  if (wantedForm === 'flash' && !flashAvailable()) {
    return {
      ok: false, code: 'PET_CHAIN_FORM_MISMATCH',
      error: `这条动作链需要 flash 形态，但 flash 不可用（${flashReasonNow() || 'unavailable'}）`,
      hint: '装好 flash 帧包/皮肤（或修好加载失败）后再试；pro 可先用 chain:pro-fly-hover',
      chainId: id, form: 'flash', currentForm: currentForm(),
    };
  }
  if (wantedForm !== currentForm() || (wantedForm === 'pro' && skinForm !== 'pro')) {
    if (wantedForm === 'pro' && flashLikeContext(PRO_CONTEXT)) {
      return {
        ok: false, code: 'PET_CHAIN_FORM_MISMATCH',
        error: '当前皮肤只有 flash 身体，没有可用的 pro 形态',
        hint: '在设置里选一个带 Live2D/普通帧包的皮肤后再跑 pro 链',
        chainId: id, form: 'pro', currentForm: currentForm(),
      };
    }
    if (flight) stopFlight('form-change', { settle: true, sendIdle: false });
    const switched = setSkinForm(wantedForm, `chain-pre:${id}`);
    if (switched && switched.ok === false) {
      return {
        ok: false, code: switched.code === 'PET_FORM_FLASH_UNAVAILABLE' ? 'PET_CHAIN_FORM_MISMATCH' : (switched.code || 'PET_CHAIN_FORM_MISMATCH'),
        error: switched.error || `换到 ${wantedForm} 形态失败`,
        hint: switched.hint || '检查 flash 帧包/皮肤是否可用',
        chainId: id, form: wantedForm, currentForm: currentForm(),
      };
    }
  }
  const form = chainCurrentForm();
  if (chain.form && String(chain.form) !== form) {
    return {
      ok: false, code: 'PET_CHAIN_FORM_MISMATCH',
      error: `这条动作链需要 ${chain.form} 形态，当前是 ${form}`,
      hint: '换形态后仍不匹配；检查皮肤/帧包配置',
      chainId: id, form: String(chain.form), currentForm: form,
    };
  }
  const available = chainAvailableActionsFor(form);
  for (let index = 0; index < chain.steps.length; index += 1) {
    const step = chain.steps[index];
    if (!available.has(String(step.action))) {
      return {
        ok: false, code: 'PET_CHAIN_ACTION_UNAVAILABLE',
        error: `当前形态/皮肤没有动作「${step.action}」`,
        hint: `第 ${index + 1} 步 ${String(step.id || '')} 无法播放；换形态或换链`,
        chainId: id, stepId: String(step.id || ''), action: String(step.action),
      };
    }
  }
  // 接管画面：停掉旧 override/移动/跟随（不把链当成静默后台任务）。
  clearSceneTimers();
  sceneOverrideUntil = 0;
  sceneOverrideReason = 'chain';
  stopFollow('chain');
  if (motion) stopMotion('chain-start', { snap: true, sendIdle: false });
  if (flight) stopFlight('chain-start', { settle: true, sendIdle: false });
  const runner = chainRunner.createChainRunner({
    doc,
    now: () => Date.now(),
    onScene: (scene) => send('pet:scene', scene),
    onMove: (move) => {
      const target = chainMoveTarget(move);
      if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) return { ok: false, reason: 'move-target' };
      if (move.mode === 'fly') {
        // P71-S5 R21：fly 步 = 真实 2D 位移（含 y），到位由 flight 完成回调 runner.moveReached()。
        const started = startFlightMove({
          x: target.x, y: target.y,
          durationMs: Number(move.durationMs) > 0 ? Number(move.durationMs) : undefined,
          speedPxS: Number(move.speedPxS) > 0 ? Number(move.speedPxS) : 360,
          action: 'fly', chain: true, quietScene: true, ignoreMainPhase: true,
          reason: `chain:${id}`,
        });
        if (!started || started.ok !== true) return { ok: false, reason: String((started && (started.reason || started.code)) || 'move-blocked') };
        return { ok: true, arrived: started.arrived === true };
      }
      const result = startMotionTo({
        mode: 'taskbar', x: target.x, action: move.mode,
        speed: Math.max(20, Number(move.speedPxS) || (move.mode === 'run' ? MOTION_SPEED.approach : MOTION_SPEED.walk)),
        reason: `chain:${id}`, quietScene: true, chain: true, ignoreMainPhase: true,
      });
      if (!result || result.ok !== true) {
        return { ok: false, reason: String((result && result.reason) || 'move-blocked') };
      }
      return { ok: true, arrived: result.arrived === true };
    },
    onFinish: (evt) => chainFinishUi(evt),
    log: (message) => log(message),
  });
  actionChain = runner;
  const started = runner.start(id, {
    form, availableActions: available,
    endedCount: Number(lastFrameReport?.ended) || 0,
    now: Date.now(),
  });
  if (!started.ok) {
    if (actionChain === runner) actionChain = null;
    return started;
  }
  actionChainTimer = setInterval(chainTick, CHAIN_TICK_MS);
  actionChainTimer.unref?.();
  log(`动作链开始：${id}（${form}，${chain.steps.length} 步）`);
  return {
    ok: true,
    backend: rendererBackend || lastRendererStats?.backend || '',
    mode: 'chain', chain: id, form, steps: chain.steps.length,
  };
}

// ── P72-S2：统一动作图（新调度真源）主进程接线 ────────────────────────────────
// 真源：motion-runtime（纯逻辑）→ motion-graph 内核；旧 chain-runner / 旧 scene 路径保留为回退与旧动作通道。
// feature flag：settings.motionGraph.enabled（默认 true，但必须装好合规运行包才启用；没包/坏包 = 完全旧行为）。
// 自动调度：settings.motionGraph.auto 默认 false，且还要 autonomy.enabled 与全部旧闸门放行。
function motionGraphSettings(raw) {
  const s = raw && typeof raw === 'object' && raw.motionGraph && typeof raw.motionGraph === 'object' ? raw.motionGraph : {};
  return {
    enabled: s.enabled !== false,
    auto: s.auto === true,
    pack: String(s.pack == null ? '' : s.pack).trim().slice(0, 200),
    // P72 动态时长开关：缺省启用；false 时运行时按旧口径（1×、无 jitter、无停留/到站门）。
    tempo: s.tempo !== false,
  };
}

function motionIsLive() {
  return Boolean(motionRuntime) && motionRuntime.state().dead !== true;
}

function motionStartTicker() {
  if (!motionTimer) {
    motionTimer = setInterval(motionTick, 50);
    motionTimer.unref?.();
  }
}

function motionStopTicker() {
  if (!motionTimer) return;
  clearInterval(motionTimer);
  motionTimer = null;
}

/** pro 形态现有渲染器（Live2D/hybrid/帧包）真能播的动作键集合（不重建模型，能做多少算多少）。 */
function motionProActions() {
  try { return chainAvailableActionsFor('pro'); } catch { return new Set(); }
}

function motionEmitLegacyScene(name) {
  motionEmitting = true;
  try { rawSend('pet:scene', name); } finally { motionEmitting = false; }
}

/** motion-runtime 的渲染消息 → 角色窗（flash=视频层消息；pro=旧渲染器 action:<id>；release=收起视频层）。 */
function motionOnRender(cmd) {
  if (!cmd || typeof cmd !== 'object') return;
  if (cmd.form === 'pro') {
    if (cmd.type === 'pro-action') {
      if (petForm === 'whale' || currentForm() !== 'pro') return;
      motionLastProAction = { action: String(cmd.action || ''), poseId: String(cmd.poseId || ''), reason: String(cmd.reason || ''), at: Date.now() };
      motionEmitLegacyScene(`action:${cmd.action}`);
    } else if (cmd.type === 'release') {
      // 只在确实已经回到 pro 身体时收起视频层（pro→flash 切换过程中旧形态的 release 不能把新画面藏掉）。
      if (currentForm() !== 'pro' || petForm === 'whale') return;
      rawSend('pet:motion', { type: 'release', reason: String(cmd.reason || 'pro') });
      motionLegacySceneSeen = '';
    }
    return;
  }
  if (cmd.type === 'release') {
    if (cmd.form !== 'whale' && currentForm() !== 'flash') return;
    rawSend('pet:motion', { type: 'release', reason: String(cmd.reason || '') });
    motionLegacySceneSeen = '';
    return;
  }
  if (currentForm() !== 'flash') return; // 只有 flash 身体才用视频层；pro 的图事件已在上面的 pro-action 分支
  if (cmd.type === 'pose-enter' && cmd.reason === 'tempo-renew') {
    // R-FLASHALIVE · A：仍停留的 cycle 姿势开启新 visit 的正式诊断（每次续圈一行；真机核对 idle 持续活着）。
    try {
      const tv = cmd.tempo || {};
      log(`动作图续圈：${cmd.poseId}/${cmd.loopId} visit=${tv.visit} loops=${tv.loops} rate=${tv.playbackRate} holdMs=${tv.holdMs}`);
    } catch { /* 日志失败不影响播放 */ }
  }
  rawSend('pet:motion', cmd);
}

/**
 * R-FLASHALIVE · B：flash 动作图主画面期间，旧 `pet:scene` 通知一律不再让位/影响可见性。
 *
 * 以前任何非 passive 的旧 scene（talk-start/work/action 动作/自主相位/电脑任务/行为状态机…）都会 rawSend('pet:motion',{type:'yield'})，
 * 把新视频层藏掉 → 露出底层旧 flash 帧/Live2D（重影/旧图/静止），回 idle/talk-end 再 resume。现在 flash + 动图 live 时：
 *   · 不再发 yield/resume，不写 motionLegacySceneSeen；旧口型/旧表情/旧动作在 renderer 侧被 motionLayerActive() 挡住（旧 stage hidden），
 *     保持 motion 视频层单层播放；bubble 文案/点击/拖动等桌面交互照常。
 *   · 正式收起/回退仍走 motionOnRender({type:'release'})（form→pro/whale/设置关闭）与 motionFallbackToLegacy（rawSend release + 回 pro），
 *     不依赖这里。
 */
function motionNoteLegacyScene(name) {
  if (!motionIsLive() || currentForm() !== 'flash' || motionRuntime.state().form !== 'flash') return;
  // flash 动图 live：全部旧 scene 通知只算「旧渲染器自己的状态」，不影响 motion 层可见性；清掉可能残留的旧让位标记。
  motionLegacySceneSeen = '';
}

/** 只读地把既有信号转成动作图 context 标签（不新造情绪、不改 inner-state）：情绪 mood/自主相位/主循环相位/闸门。 */
function motionContextTags() {
  const tags = [];
  const add = (tag) => { if (/^[a-z][a-z0-9-]{0,23}$/.test(tag) && !tags.includes(tag) && tags.length < 24) tags.push(tag); };
  for (const tag of motionHostTags) add(String(tag));
  const mood = innerMoodState && innerMoodState.mood ? String(innerMoodState.mood) : '';
  if (mood === 'happy') add('happy');
  else if (mood === 'affectionate') { add('praised'); add('happy'); }
  else if (mood === 'curious') add('curious');
  if (petAutonomyState && typeof petAutonomyState === 'object') {
    if (['curious', 'watching'].includes(String(petAutonomyState.curious))) add('curious');
    if (petAutonomyState.life === 'active') add('life');
    if (petAutonomyState.life === 'away') add('away');
  }
  const phase = motionPhaseName();
  if (['working', 'tool', 'helper'].includes(phase)) { add('working'); add('busy'); }
  if (computerTaskIsActive(computerStatus.task)) { add('working'); add('busy'); add('task'); }
  if (Date.now() < quietUntil) add('quiet');
  if (desktopFocus) add('busy');
  return tags;
}

/**
 * 50ms tick：闸门（拖拽/菜单/全屏/锁屏/专注/安静/隐藏/主循环 working/电脑任务）→ 硬打断回安全姿势并停 auto；
 * 闸门解除后按 autoRequested（设置/自主开关/会话覆盖）+ autoAllowed 恢复。
 */
function motionTick() {
  const rt = motionRuntime;
  if (!rt) { motionStopTicker(); return; }
  // P72 修复：主循环/电脑任务期间曾把 main-phase/task 当作硬打断传进 runtime。主循环刚发来的 act/pose
  // （例如 walk）会在这 50ms tick 里被立刻 interrupt 回 idle，画面只剩待机，看起来“命令 ok 但没动作”。
  // 这些软忙碌只抑制“自动活动”；用户拖拽/锁屏/隐藏/专注/安静/菜单等真正的界面闸门仍硬打断。
  // 主循环过来的 act/pose 连菜单打开也允许（motionRequest ignoreMenu），所以 menu 也归入软忙碌。
  const blocked = motionTestBlocked || movementBlockedReason({ ignoreMainPhase: true, ignoreMenu: true });
  const softBusy = Boolean(menuOpen || MOTION_MAIN_PHASES.has(motionPhaseName()) || computerTaskIsActive(computerStatus.task));
  const cfg = motionGraphSettings(settingsSnapshot());
  motionCfg = cfg;
  const autoRequested = motionAutoOverride === null ? cfg.auto === true : motionAutoOverride === true;
  const autonomyOn = !(cfg && settingsSnapshot().autonomy && settingsSnapshot().autonomy.enabled === false);
  let result = null;
  try {
    result = rt.tick(Date.now(), {
      blocked, autoRequested, autoAllowed: autonomyOn && !softBusy, context: motionContextTags(),
      // 动态时长输入：只读数值快照（可为 null → 默认 300/0）与宿主减少动效偏好。
      mood: motionTempoMoodNow(), reducedMotion: motionReducedMotionNow(),
    });
  } catch (error) {
    motionLastError = String(error && error.message || error).slice(0, 120);
    log(`动作图 tick 失败：${motionLastError}`);
    return;
  }
  if (result && result.ok === false) {
    // 运行时报告自身已不可用（例如安全姿势素材播放失败）→ 回旧路径/pro。
    motionFallbackToLegacy(result.reason || result.code || 'runtime-dead');
    return;
  }
  if (blocked && blocked !== motionLastBlocked) {
    // 硬打断：同步停掉旧移动/飞行/跟随/旧链，不留下半截位移、半帧或悬空（拖拽/菜单/全屏/锁屏/鲸鱼已有各自互锁，这里补齐其余）。
    const reason = motionRuntimeModule.blockReasonToInterrupt(blocked);
    try { stopFollow(`motion:${blocked}`); } catch {}
    if (actionChain) { try { abortActionChain(reason); } catch {} }
    if (flight && !['drag', 'lock'].includes(blocked)) stopFlight(reason, { settle: blocked !== 'fullscreen' && blocked !== 'hidden' && blocked !== 'lock', sendIdle: false });
    if (motion) stopMotion(`motion-blocked:${blocked}`, { snap: blocked !== 'drag' && blocked !== 'lock', sendIdle: false });
    // 上面停旧移动/飞行时带了 sendIdle:false → 不会走 send('pet:scene','idle') 的让位恢复；这里补一次 resume，避免视频层一直被 yield 藏着。
    if (motionIsLive() && currentForm() === 'flash' && motionLegacySceneSeen) {
      motionLegacySceneSeen = '';
      motionGestureYieldUntil = 0;
      rawSend('pet:motion', { type: 'resume' });
    }
  }
  motionLastBlocked = blocked || '';
  // 触摸回退的短暂让位到期：恢复动作图视频层（若期间没有别的旧场景在台上）。
  if (motionGestureYieldUntil && Date.now() >= motionGestureYieldUntil) {
    motionGestureYieldUntil = 0;
    if (!motionLegacySceneSeen && motionIsLive() && currentForm() === 'flash') rawSend('pet:motion', { type: 'resume' });
  }
  // 复杂路线从 pro 切到 flash 后，路线结束（完成/打断/超时）按 returnTo 回 pro（安静 pro，动作路线 flash）。
  // 若此时正被闸门挡住（拖拽/菜单/锁屏…）则保留待回：等闸门解除后的 tick 再切，不提前消费。
  if (motionReturnTo && motionRuntime === rt) {
    const snap = rt.snapshot();
    if (!snap.routeId || snap.routeId !== motionReturnTo.routeId) {
      const target = motionReturnTo;
      if (!blocked) {
        motionReturnTo = null;
        if (target.form === 'pro' && currentForm() === 'flash' && petForm !== 'whale') motionSwitchTo('pro', `route-end:${target.routeId}`);
      }
    }
  }
}

/** 形态/皮肤/后端变了：同步运行时形态、pro 可用动作集合；不同形态回安全姿势并重同步画面。 */
function motionSyncForm(reason = 'form') {
  motionClearActTimer();
  if (!motionIsLive()) return;
  const form = currentForm();
  // pro 只保留现有渲染器真能播的动作（皮肤/后端换了就重新取可用集）；flash/whale 不用这份映射。
  try { motionRuntime.setLegacyActions(form === 'pro' ? motionProActions() : null); } catch { /* 下次再同步 */ }
  try { motionRuntime.setForm(form, { reason: String(reason || 'form').slice(0, 32) }); } catch (error) {
    log(`动作图 setForm 失败：${String(error && error.message || error).slice(0, 100)}`);
  }
  motionLegacySceneSeen = '';
  motionLastBlocked = '';
  motionReturnTo = null;
}

/** 运行时不可用（坏包/安全姿势素材坏/能力被剪空）：收掉视频层，必要时回 pro，旧路径继续。 */
function motionFallbackToLegacy(reason = 'fallback') {
  motionClearActTimer();
  const wasFlash = skinForm === 'flash' || currentForm() === 'flash';
  if (motionRuntime) { try { motionRuntime.dispose(); } catch {} motionRuntime = null; }
  motionStopTicker();
  motionReturnTo = null;
  motionLegacySceneSeen = '';
  motionLastBlocked = '';
  motionGraphInfo.enabled = false;
  motionGraphInfo.reason = String(reason || 'fallback').slice(0, 40);
  motionLastError = motionGraphInfo.reason;
  rawSend('pet:motion', { type: 'release', reason: 'fallback' });
  try { formCtl.setFlashAvailable(false, flashReasonNow()); } catch { /* ignore */ }
  // P72-S9：新 flash 没有旧帧身体兜底；运行时失效时必须回当前 pro(genzai-v4) 或 placeholder，不能停在无画面的 flash。
  if (wasFlash && PRO_CONTEXT && !flashLikeContext(PRO_CONTEXT) && petForm !== 'whale') {
    try { setSkinForm('pro', `motion-fallback:${motionGraphInfo.reason}`); } catch { /* renderer placeholder 兜底 */ }
  }
  log(`动作图运行包失效（${motionGraphInfo.reason}）→ 回当前 pro/占位${wasFlash ? '（flash→pro）' : ''}`);
}

function motionSwitchTo(form, reason = 'request') {
  const want = form === 'flash' ? 'flash' : (form === 'pro' ? 'pro' : '');
  if (!want) return { ok: false, code: 'PET_MOTION_BAD_FORM', error: '形态只能是 pro/flash' };
  if (petForm === 'whale') return { ok: false, code: 'PET_FORM_WHALE', error: '小鲸鱼形态不能切换身体', hint: '先变回人形' };
  if (want === 'flash' && !flashAvailable()) {
    formCtl.setFlashAvailable(false, flashReasonNow());
    return { ok: false, code: 'PET_MOTION_FLASH_UNAVAILABLE', error: `flash 形态不可用（${flashReasonNow() || 'missing'}）`, hint: '已保持/回到 pro；flash 包缺失或加载失败', form: currentForm(), fallback: true };
  }
  if (want === 'pro' && flashLikeContext(PRO_CONTEXT)) {
    return { ok: false, code: 'PET_MOTION_PRO_UNAVAILABLE', error: '当前皮肤只有 flash 身体，没有可回的 pro', hint: '在设置里选一个带 Live2D/普通帧包的皮肤', form: currentForm() };
  }
  if (currentForm() === want && skinForm === want) return { ok: true, changed: false, form: want };
  if (actionChain) abortActionChain('form-change');
  if (flight) stopFlight('form-change', { settle: true, sendIdle: false });
  if (motionIsLive()) { try { motionRuntime.interrupt('form-change', { force: true }); } catch {} }
  const switched = setSkinForm(want, `motion:${String(reason || 'switch').slice(0, 28)}`);
  if (!switched || switched.ok === false) return switched || { ok: false, code: 'PET_FORM_SWITCH_FAILED', error: '形态切换失败' };
  if (motionIsLive() && motionRuntime.state().form !== currentForm()) motionSyncForm(`switch:${reason}`);
  return { ok: true, changed: switched.changed === true, form: currentForm() };
}

/**
 * 图动作入口（页面/工具/手机/主循环/触摸/自主）：姿势或路线。pro 不支持但 flash 支持时先切 flash；
 * 路线结束后由 motionTick 按 returnTo 回 pro。失败一律带 code/error/hint，不假装播了。
 */
function motionRequest(kind, id, opts = {}) {
  const rt = motionRuntime;
  if (!rt) return { ok: false, handled: true, code: 'PET_MOTION_GRAPH_DISABLED', error: '动作图未启用（没有运行包或已关闭）', hint: '旧动作/旧 chain: 仍可用；装好动作图运行包后再试' };
  if (rt.state().dead) return { ok: false, handled: true, code: 'PET_MOTION_GRAPH_DISABLED', error: '动作图运行包已失效', hint: '回旧路径/pro 后重试' };
  // P72-S2 后续：任何新的动作图请求都让上一个 act/pose 的 seconds 计时失效（由调用方/act handler 自己重新 schedule）。
  motionClearActTimer();
  const k = kind === 'route' ? 'route' : 'pose';
  const target = String(id == null ? '' : id).trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(target)) return { ok: false, handled: true, code: k === 'route' ? 'PET_MOTION_UNKNOWN_ROUTE' : 'PET_MOTION_UNKNOWN_POSE', error: `动作 id 不合法：${target || '（空）'}`, hint: 'id 形如 [a-z][a-z0-9-]' };
  if (petForm === 'whale') return { ok: false, handled: true, code: 'PET_MOTION_FORM', error: '小鲸鱼形态不能跑动作图', hint: '先变回人形' };
  const reason = String(opts.reason || 'request').replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'request';
  let formNow = currentForm();
  if (rt.state().form !== formNow) motionSyncForm('request-sync');
  let switchedFor = '';
  let returnTo = '';
  if (!rt.supports(k, target, formNow)) {
    if (formNow === 'pro' && rt.supports(k, target, 'flash')) {
      const sw = motionSwitchTo('flash', `request-${k}`);
      if (sw.ok !== true) {
        return { ok: false, handled: true, code: sw.code || 'PET_MOTION_FLASH_UNAVAILABLE', error: sw.error || 'flash 不可用，已保持 pro', hint: sw.hint || 'flash 缺失/坏包时回 pro；这个动作/路线 pro 做不了', form: currentForm(), fallback: true };
      }
      formNow = currentForm();
      if (formNow !== 'flash') return { ok: false, handled: true, code: 'PET_MOTION_FLASH_UNAVAILABLE', error: 'flash 切换没有生效', hint: '检查 flash 皮肤/帧包', form: formNow };
      switchedFor = 'flash';
      if (k === 'route') returnTo = 'pro';
    }
  }
  if (rt.state().form !== formNow) motionSyncForm('request-sync');
  const blocked = movementBlockedReason({ ignoreMainPhase: true });
  if (blocked) {
    return {
      ok: false, handled: true, code: k === 'route' ? 'PET_ROUTE_BLOCKED' : 'PET_MOTION_BLOCKED', reason: blocked,
      error: '现在被拖拽/菜单/全屏/锁屏/专注/安静/隐藏/主进程任务挡住', hint: '等闸门解除后再试', form: currentForm(),
    };
  }
  if (k === 'route') {
    const result = rt.startRoute(target, { force: opts.force !== false, entry: opts.entry === 'require' ? 'require' : 'cut', reason });
    if (result && result.ok === true) {
      motionReturnTo = returnTo ? { form: returnTo, routeId: target, at: Date.now() } : null;
      motionReturnReason = reason;
      return { ...result, handled: true, mode: 'route', form: currentForm(), switchedFor, backend: rendererBackend || lastRendererStats?.backend || '' };
    }
    if (switchedFor) motionReturnTo = { form: 'pro', routeId: '', at: Date.now() }; // 失败立刻回 pro
    return { ...(result || { ok: false, code: 'PET_ROUTE_FAILED' }), handled: true, form: currentForm(), switchedFor };
  }
  const result = rt.requestPose(target, { force: opts.force !== false, restart: opts.restart === true, reason });
  motionReturnTo = null;
  return { ...(result || { ok: false, code: 'PET_MOTION_FAILED' }), handled: true, mode: 'pose', form: currentForm(), switchedFor };
}

/**
 * 旧 motion 值（home_pet pose / pet:action 指令）在动作图启用时的分流：
 *   · chain:<旧id> → resolveMotionCall：别名→路线；unsupported→返回 null 交旧 chain-runner（pro-fly-hover）；未知→明确错误；
 *   · route:<id> / pose:<id> → 图请求；裸姿势 id 且图里有 → 图请求；
 *   · 其余旧动作名（click/poke/happy/…）→ 返回 null 走旧动作通道。
 */
function motionDirectiveTry(motionText, opts = {}) {
  const rt = motionRuntime;
  if (!rt || rt.state().dead) return null;
  const text = String(motionText == null ? '' : motionText).trim().toLowerCase();
  if (!text) return null;
  const graphish = text.startsWith('chain:') || text.startsWith('route:') || text.startsWith('pose:');
  if (!graphish) {
    const node = rt.rawGraph().nodes.find((n) => n.id === text);
    if (node) {
      // P72-S2 后续：act/pose 的普通动作以动作图为主路径 —— 即便是图节点名（walk/wave/pat…），也优先 flash 新视频层，
      // 不因 pro 也有同名能力而留在旧 Live2D/旧帧渲染器。
      if (opts.preferFlash === true && currentForm() !== 'flash' && rt.supports('pose', text, 'flash')) {
        const sw = motionSwitchTo('flash', `motion:${String(opts.reason || 'legacy-pose').slice(0, 20)}`);
        if (!sw || sw.ok !== true) return null; // flash 不可用 → 交旧路径（图不可用）
      }
      return motionRequest('pose', text, { force: opts.force !== false, restart: opts.restart === true, reason: opts.reason || 'legacy-pose', ignoreMenu: opts.ignoreMenu === true });
    }
    if (opts.mapLegacy === true) {
      // 旧动作名 → 图意图（walk/run/sleep/work/wave/pat/eat-rice/basin-lift/click/happy/done/poke/tickle/tail/hold/shy/dizzy/scared…）：
      // 只挑「图里存在且 flash 支持」的 pose/route；没有任何对应 → 安全 pose:idle；只有 fly/fly-hover 明确留给旧路径。
      const picked = motionIntents.pickLegacyMotionIntent(text, (k, id) => rt.supports(k, id, 'flash'));
      if (!picked) return null;
      if (currentForm() !== 'flash') {
        const sw = motionSwitchTo('flash', `motion:${String(opts.reason || 'legacy-act').slice(0, 20)}`);
        if (!sw || sw.ok !== true) return null; // flash 不可用 → 只能交旧路径
      }
      const result = picked.kind === 'route'
        ? motionRequest('route', picked.id, { force: true, entry: 'cut', reason: opts.reason || 'legacy-route', ignoreMenu: opts.ignoreMenu === true })
        : motionRequest('pose', picked.id, { force: opts.force !== false, restart: opts.restart === true, reason: opts.reason || 'legacy-pose', ignoreMenu: opts.ignoreMenu === true });
      if (!result || result.ok !== true) return result && typeof result === 'object' ? result : null;
      return { ...result, legacyMapped: text, motionIntent: picked.intent, motionFallback: picked.fallback === true };
    }
    return null;
  }
  const resolved = motionGraphCore.resolveMotionCall(rt.rawGraph(), text);
  if (resolved.ok !== true) {
    if (resolved.code === 'PET_CHAIN_UNSUPPORTED') {
      // 明确登记为「旧路径负责」的旧链（如 pro-fly-hover）：交回旧 chain-runner；旧路径也失败时由它回明确错误。
      return null;
    }
    return { ok: false, handled: true, code: resolved.code || 'PET_MOTION_UNKNOWN_MOTION', error: resolved.error || '动作图不认识这个动作', hint: resolved.hint || '', raw: text };
  }
  if (resolved.kind === 'route') {
    return motionRequest('route', resolved.routeId || resolved.id, { force: opts.force !== false, entry: opts.entry || 'cut', reason: opts.reason || 'legacy-chain', ignoreMenu: opts.ignoreMenu === true });
  }
  return motionRequest('pose', resolved.poseId || resolved.id, { force: opts.force !== false, reason: opts.reason || 'legacy-pose', ignoreMenu: opts.ignoreMenu === true });
}

/**
 * P72-S2：触摸/手势 → 高层意图（由本地图选具体路线/姿势）。只在 flash 视频层驱动时接管（pro 仍由旧渲染器直接演反应）；
 * 没有可用图意图时短暂让位给旧手势动画，不留永久遮挡。
 */
const MOTION_TOUCH_INTENTS = Object.freeze({
  pat: ['route:pat-thanks', 'pose:pat'],
  poke: ['pose:shy', 'pose:stretch', 'pose:play'],
  tickle: ['route:play-twice', 'pose:play', 'pose:pat'],
  tail: ['pose:play', 'pose:pat'],
  hold: ['pose:pat', 'pose:sit'],
  dizzy: ['pose:shy', 'pose:play'],
  startle: ['pose:shy', 'pose:work'],
  right: ['pose:wave', 'pose:pat'],
});

function motionTouchIntent(action) {
  const name = String(action || '');
  if (!motionIsLive() || motionRuntime.state().form !== 'flash') return { ok: false, handled: false };
  const tryIntent = (intent) => {
    const parts = intent.split(':');
    const kind = parts[0];
    const id = parts[1];
    if ((kind !== 'pose' && kind !== 'route') || !motionRuntime.supports(kind, id, 'flash')) return null;
    const result = kind === 'route'
      ? motionRequest('route', id, { force: true, entry: 'cut', reason: 'touch' })
      : motionRequest('pose', id, { force: true, reason: 'touch' });
    if (result && result.ok === true) return { ok: true, handled: true, kind, id };
    return null;
  };
  const list = MOTION_TOUCH_INTENTS[name];
  if (Array.isArray(list)) {
    for (const intent of list) {
      const hit = tryIntent(intent);
      if (hit) return hit;
    }
  }
  // R-FLASHALIVE · B：所有已映射的旧触摸/反应动作（含 happy/angry/shy 等）都走 motion-intents 的新图；
  // 只有 motion 不可用/已死（motionIsLive=false）或路由/pro 形态之外的旧路径才由调用方交回旧渲染器。
  if (motionIntents.hasLegacyMotionIntent(name)) {
    const picked = motionIntents.pickLegacyMotionIntent(name, (kind, id) => motionRuntime.supports(kind, id, 'flash'));
    if (picked) {
      const hit = tryIntent(picked.intent);
      if (hit) return { ...hit, mapped: true, legacyMapped: name };
    }
  }
  // flash 动作图在台上但动作没有映射/图不支持：不再 yield 藏层/切旧手势动画（那会露出旧帧并且看起来静止），保持当前 motion 单层。
  return { ok: false, handled: false, fallback: 'motion-layer-kept' };
}

// ── P72-S2 后续：act/pose 旧动作名走动作图后的 seconds 计时 ─────────────────────────────────────────────
/** 取消上一个 act/pose 动作的回 idle 计时（任何新的动作图请求/形态切换/旧 override 都会取消）。 */
function motionClearActTimer() {
  if (motionActEndTimer) { try { clearInterval(motionActEndTimer); } catch {} motionActEndTimer = null; }
  motionActEndSeq += 1;
}

/** seconds 语义：1–15 秒（宿主已夹 1–15；直接调用给缺省/非法时按 3 秒）。 */
function motionActHoldSeconds(seconds) {
  const n = Number(seconds);
  return Math.max(1, Math.min(15, Number.isFinite(n) && n > 0 ? n : 3));
}

/** 从动作图请求结果/原始 motion 名推导 seconds 计时需要的目标（poseId 或 routeId）。 */
function motionActMeta(result, motion) {
  const text = String(motion || '').toLowerCase();
  const intent = String((result && result.motionIntent) || '');
  let targetPose = '';
  let routeId = '';
  if (result && result.mode === 'route') {
    routeId = String(result.routeId || (intent.startsWith('route:') ? intent.slice(6) : '') || (text.startsWith('route:') ? text.slice(6) : ''));
  } else if (intent.startsWith('pose:')) {
    targetPose = intent.slice(5);
  } else if (text.startsWith('pose:')) {
    targetPose = text.slice(5);
  } else {
    targetPose = text;
  }
  return { targetPose, routeId };
}

/**
 * 主循环让桌宠“走一走/跑一跑”：除了动作图里的走路/跑步视频，还真的把角色窗沿任务栏挪一段。
 * 只在 flash 动作图在台上时接管（pro 仍是旧表现）；目标在当前屏左右余量较大的一侧，
 * 距离按 seconds 比例放大，速度 = 距离/移动时长，动作到点前先到达（之后原地继续走完到点）。
 */
function startHostActWalk(motionName, seconds) {
  if (!motionIsLive() || currentForm() !== 'flash' || !characterWindow || characterWindow.isDestroyed()) return null;
  const from = contentBoundsNow();
  if (!from) return null;
  const content = contentSizeNow();
  let area = null;
  try { area = workAreaForRect({ x: from.x, y: from.y, width: from.width, height: from.height }) || primaryWorkArea(); } catch { area = null; }
  if (!area) return null;
  const leftRoom = Math.max(0, Math.round(from.x - area.x));
  const rightRoom = Math.max(0, Math.round(area.x + area.width - (from.x + content.width)));
  const dir = rightRoom >= leftRoom ? 1 : -1;
  const room = Math.max(leftRoom, rightRoom);
  if (room < 40) return null;
  const holdMs = motionActHoldSeconds(seconds) * 1000;
  const moveMs = Math.max(1400, Math.min(9000, Math.round(holdMs * 0.9)));
  const want = Math.max(90, Math.min(320, Math.round(moveMs * 0.055)));
  const dist = Math.min(want, room - 8);
  if (dist < 40) return null;
  const targetX = Math.round(dir > 0 ? from.x + dist : from.x - dist);
  const speed = dist / (moveMs / 1000);
  return startMotionTo({
    x: targetX, mode: 'taskbar', action: 'walk', speed, reason: `home_pet:${motionName}`,
    ignoreMainPhase: true, ignoreMenu: true, quietScene: true, graphWalk: true, requestWalkPose: false,
  });
}

/**
 * act/pose 经动作图启动后：至少按 seconds 保持，到点回 idle（硬打断到安全姿势 cut，不无限停住）。
 * · 目标 pose：到站（poseId===目标且无 goal）后保持到 seconds；若 seconds 比过渡边短（真实包边 5.167s），
 *   不把过渡腰斩 —— 等到站后再展示 1.2s 才回 idle（避免“做了动作但还没到就被掐掉”）。
 * · 目标 route：到 seconds 仍在该路线 → 中断回 idle；路线自己提前走完/被外部打断/切走形态 → 计时自动取消不重复动作。
 * · 任何外部 interrupt / 其它 motionRequest / 切形态 / fallback → motionClearActTimer() 取消，不会迟到误打断新动作。
 */
function motionScheduleActEnd(result, seconds, meta = {}) {
  motionClearActTimer();
  if (!result || result.ok !== true || !motionIsLive()) return;
  const seq = motionActEndSeq;
  const holdMs = motionActHoldSeconds(seconds) * 1000;
  const startedAt = Date.now();
  const routeId = result.mode === 'route' ? String(result.routeId || meta.routeId || '') : '';
  const targetPose = routeId ? '' : String(result.goalPoseId || meta.targetPose || result.requestedPose || '');
  const MIN_SHOW_MS = 1200;
  let reachedAt = 0;
  const stopNow = (why) => {
    try {
      if (motionRuntime && !motionRuntime.state().dead && currentForm() === 'flash' && motionRuntime.state().form === 'flash') {
        const s = motionRuntime.snapshot();
        const idleNow = s.mode === 'pose' && s.poseId === 'idle' && !s.routeId && !s.edgeId && !s.goalPoseId;
        if (!idleNow) {
          motionRuntime.interrupt('act-end', { force: true });
          if (motion && motion.graphWalk === true && /^home_pet:(walk|run)$/.test(String(motion.reason || ''))) {
            stopMotion('act-end', { snap: true, sendIdle: false });
          }
          log(`动作图定时结束（${String(meta.kind || 'act')}:${String(meta.motion || targetPose || routeId)} ${Math.round(holdMs / 1000)}s ${why}）→ 回 idle`);
        }
      }
    } catch { /* 状态机自兜底 */ }
  };
  const tick = () => {
    if (seq !== motionActEndSeq) return;
    if (!motionRuntime || motionRuntime.state().dead) { motionClearActTimer(); return; }
    if (currentForm() !== 'flash' || motionRuntime.state().form !== 'flash') { motionClearActTimer(); return; }
    let s = null;
    try { s = motionRuntime.snapshot(); } catch { motionClearActTimer(); return; }
    const now = Date.now();
    let reached = false;
    let stillOurs = false;
    if (routeId) {
      stillOurs = s.routeId === routeId;
      if (!stillOurs) { motionClearActTimer(); return; } // 路线走完/被打断/换路线：不再干预
      reached = false;
    } else {
      const goal = String(s.goalPoseId || '');
      const atTarget = s.mode === 'pose' && s.poseId === targetPose && !goal;
      const goingTarget = goal === targetPose && (s.mode === 'edge' || s.mode === 'pose');
      stillOurs = atTarget || goingTarget;
      if (!stillOurs) { motionClearActTimer(); return; } // 被外部打断/覆盖/已回 idle：不迟到打断
      reached = atTarget;
    }
    if (reached && !reachedAt) reachedAt = now;
    if (now - startedAt < holdMs) return;
    const deadline = startedAt + holdMs;
    if (routeId) { stopNow('到点'); motionClearActTimer(); return; }
    if (reached) {
      // 到站早于/恰在 seconds 期限：按 seconds 到点回 idle（不额外延长）；到站晚于 seconds（真实包 5.167s 过渡边比短 seconds 长）：
      // 已经到站了就至少展示 MIN_SHOW_MS 再回 idle，别刚切到目标姿势就掐掉。
      if (reachedAt <= deadline + 120) { stopNow('到点'); motionClearActTimer(); return; }
      if (now - reachedAt >= MIN_SHOW_MS) { stopNow('到站展示后'); motionClearActTimer(); return; }
      return;
    }
    // 还在去目标的过渡边上（真实包 5.167s 边比 seconds 长）：等到站后展示 MIN_SHOW_MS 再回 idle；上限防死等。
    if (reachedAt && now - reachedAt >= MIN_SHOW_MS) { stopNow('到站展示后'); motionClearActTimer(); return; }
    if (now - startedAt > Math.max(holdMs, 0) + 20000) { stopNow('超时上限'); motionClearActTimer(); return; }
  };
  motionActEndTimer = setInterval(tick, 100);
  motionActEndTimer.unref?.();
}

/** 旧画面 override（动作/表情/口型/自拍）开始时：把动作图软/硬地收回安全姿势（override 是硬打断），避免两套画面打架。 */
function motionYieldForLegacy(reason) {
  motionClearActTimer();
  if (!motionIsLive()) return;
  // R-FLASHALIVE · B：flash 动图 live 时旧动作/表情/口型/自拍 override 不再抢画面（不 interrupt 到安全姿势、不藏视频层）。
  // 正式 release/fallback/回 pro 走 motionOnRender/motionFallbackToLegacy，不经过这里。
  if (currentForm() === 'flash' && motionRuntime.state().form === 'flash') return;
  try { motionRuntime.interrupt(String(reason || 'override').replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'override', { force: true }); } catch { /* 状态机自己会保底 */ }
}

function motionApplySettings(cfg, reason = 'sync') {
  const next = motionGraphSettings(cfg);
  const prev = motionCfg;
  motionCfg = next;
  if (!motionRuntime) {
    if (next.enabled && (next.pack !== prev.pack || prev.enabled === false || motionGraphInfo.reason === 'no-pack')) {
      motionInit(`settings:${reason}`);
    }
    return;
  }
  if (!next.enabled) { motionInit(`settings-off:${reason}`); return; }
  if (next.pack !== prev.pack) { motionInit(`settings-pack:${reason}`); return; }
  if (next.tempo !== prev.tempo) { motionInit(`settings-tempo:${reason}`); return; }
  if (String(next.auto) !== String(prev.auto)) log(`动作图自动调度：${next.auto ? '开（仍受自主开关/闸门）' : '关（默认）'}`);
}

function motionResolveDir(cfg) {
  const explicit = argValue('motion-graph-dir') || String(process.env.GENZAI_PET_MOTION_PACK || '') || (cfg && cfg.pack) || '';
  return motionPack.resolvePackDir({ dataDir: DATA_DIR, explicit });
}

// ── P72 动态时长（S6 DURATION-DESIGN 正式接线）：只读 inner 数值 + 进程内 session seed + 减少动效 ──────────────
// 只影响 flash 视频层的播放节奏（playbackRate / wallMs / 循环圈数 / 停留）；pro/whale/旧链不受影响；不写盘、不写 inner-state。
function motionTempoEnabled() {
  if (String(process.env.GENZAI_PET_MOTION_TEMPO || '') === '0' || ARGS.includes('--motion-tempo-off')) return false;
  try { const m = settingsSnapshot().motionGraph; return !(m && m.tempo === false); } catch { return true; }
}
/** 每进程 session seed（只在内存；重启可变；不写 inner-state/设置/记忆）。 */
function motionSessionSeed() {
  if (!motionSessionSeedValue) {
    try { motionSessionSeedValue = `p-${require('node:crypto').randomUUID()}`; }
    catch { motionSessionSeedValue = `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`; }
  }
  return motionSessionSeedValue;
}
function motionReducedMotionNow() {
  if (motionTestReducedMotion !== null) return motionTestReducedMotion === true;
  try { return systemPrefersReducedMotion() === true; } catch { return false; }
}
/** 只读：宿主 /state.petState.inner.tempo 的冻结数值副本（4 情绪 + 8 情感）；没接/坏 → null（运行时按默认 300/0）。 */
function motionTempoMoodNow() {
  if (motionTestMood !== null) return motionTestMood;
  const mood = innerMoodState && innerMoodState.tempo ? innerMoodState.tempo : null;
  return mood || null;
}
function motionTempoRuntimeOptions() {
  if (!motionTempoEnabled()) return null; // 关闭 → 运行时按旧口径（1×、无 jitter、无停留门/到站门）
  return { enabled: true, seed: motionSessionSeed(), mood: motionTempoMoodNow(), reducedMotion: motionReducedMotionNow(), endedGraceMs: 500, cycleGraceMs: 500 };
}

/** 读包 → 建运行时 → 起 50ms tick。没包/坏包/关闭 → 返回 false，旧路径原样工作。 */
function motionInit(reason = 'startup') {
  motionClearActTimer();
  const cfg = motionGraphSettings(settingsSnapshot());
  motionCfg = cfg;
  const envOff = String(process.env.GENZAI_PET_MOTION_GRAPH || '') === '0' || ARGS.includes('--motion-graph-off');
  motionStopTicker();
  if (motionRuntime) { try { motionRuntime.dispose(); } catch {} motionRuntime = null; }
  motionPackState = null;
  motionReturnTo = null;
  motionLegacySceneSeen = '';
  motionAutoOverride = null;
  motionLastBlocked = '';
  motionGraphInfo = { enabled: false, reason: '', packDir: '', packId: '', rev: '', degraded: false, removed: null, createdAt: 0 };
  if (!cfg.enabled || envOff) { motionGraphInfo.reason = 'disabled'; try { syncFlashAvailabilityFromMotion('disabled'); } catch {} return false; }
  const dir = motionResolveDir(cfg);
  motionGraphInfo.packDir = dir;
  if (!dir) {
    motionGraphInfo.reason = 'no-pack';
    if (reason === 'startup') log('动作图：未安装运行包 → 旧路径（当前行为不变）');
    try { syncFlashAvailabilityFromMotion('no-pack'); } catch {}
    return false;
  }
  const loaded = motionPack.loadMotionPack({ dir });
  if (!loaded.ok) {
    motionGraphInfo.reason = String(loaded.reason || 'bad-pack');
    motionGraphInfo.errors = (Array.isArray(loaded.errors) ? loaded.errors : []).slice(0, 4).map((e) => ({ code: String(e.code || ''), path: String(e.path || '') }));
    log(`动作图运行包不可用（${motionGraphInfo.reason}）→ 旧路径/pro 行为不变`);
    try { syncFlashAvailabilityFromMotion('bad-pack'); } catch {}
    return false;
  }
  motionPackState = { ...loaded, assetSet: new Set(loaded.assets || []) };
  motionGraphInfo.enabled = true;
  motionGraphInfo.reason = loaded.degraded ? 'degraded' : '';
  motionGraphInfo.packDir = loaded.dir || dir;
  motionGraphInfo.packId = String(loaded.id || '');
  motionGraphInfo.rev = String(loaded.rev || '');
  motionGraphInfo.degraded = loaded.degraded === true;
  motionGraphInfo.removed = loaded.removed || null;
  motionGraphInfo.createdAt = Date.now();
  motionLastError = '';
  const form = currentForm();
  try {
    motionRuntime = motionRuntimeModule.createMotionRuntime({
      graph: motionPackState.graph,
      form,
      auto: false,
      legacyActions: form === 'pro' ? motionProActions() : null,
      removed: loaded.removed,
      degraded: loaded.degraded === true,
      tempo: motionTempoRuntimeOptions(),
      now: () => Date.now(),
      onRender: motionOnRender,
      log: (message) => log(`[motion] ${String(message || '').slice(0, 160)}`),
    });
  } catch (error) {
    motionRuntime = null;
    motionGraphInfo.enabled = false;
    motionGraphInfo.reason = 'runtime-init-failed';
    motionLastError = String(error && error.message || error).slice(0, 120);
    log(`动作图运行时初始化失败 → 旧路径：${motionLastError}`);
    try { syncFlashAvailabilityFromMotion('runtime-init-failed'); } catch {}
    return false;
  }
  motionStartTicker();
  try { syncFlashAvailabilityFromMotion('ready'); } catch { /* 形态可用性保底由 flashAvailable 判定 */ }
  const st = motionRuntime.state();
  log(`动作图就绪：${motionGraphInfo.packId}@${motionGraphInfo.rev}（form=${st.form}，姿势 ${motionPackState.graph.nodes.length} 边 ${motionPackState.graph.edges.length} 路线 ${motionPackState.graph.routes.length}${motionGraphInfo.degraded ? '，缺素材条目已剪掉' : ''}）`);
  return true;
}

/** 渲染层报告素材解码失败：剪掉该条目重建；安全姿势坏/当前形态能力剪空 → 回 pro/旧路径。 */
function motionHandleAssetError(kind, id) {
  const k = String(kind || '');
  const assetId = String(id || '').slice(0, 40);
  if (!motionIsLive()) return;
  if (!['edge', 'loop', 'anchor'].includes(k) || !assetId) return;
  let result = null;
  try { result = motionRuntime.handleAssetError(k, assetId); } catch (error) {
    log(`动作图素材失败处理异常：${String(error && error.message || error).slice(0, 100)}`);
    motionFallbackToLegacy('asset-error');
    return;
  }
  if (!result || result.fatal === true) {
    motionFallbackToLegacy((result && result.reason) || `asset:${k}:${assetId}`);
    return;
  }
  log(`动作图素材 ${k}:${assetId} 播放失败 → 已剪掉并回安全姿势${result.capabilityFallback ? '（当前形态无可用能力）' : ''}`);
  if (result.capabilityFallback === true) {
    if (currentForm() === 'flash' && petForm !== 'whale') {
      const sw = motionSwitchTo('pro', 'asset-fallback');
      if (sw.ok !== true) motionFallbackToLegacy('capability-empty');
    } else if (currentForm() === 'pro') {
      motionFallbackToLegacy('capability-empty');
    }
  }
}

/** 给宿主上报用的动作图摘要（只名字/短 id/数值；catalog 供页面动作链卡只读）。 */
function motionStatusReport() {
  const info = {
    enabled: motionIsLive(),
    reason: String(motionGraphInfo.reason || ''),
    packId: String(motionGraphInfo.packId || ''),
    graphRev: String(motionGraphInfo.rev || ''),
    packDegraded: motionGraphInfo.degraded === true,
    packRemoved: motionGraphInfo.removed || null,
    autoOverride: motionAutoOverride === null ? '' : (motionAutoOverride === true ? 'on' : 'off'),
    lastError: String(motionLastError || ''),
    legacySceneYield: String(motionLegacySceneSeen || ''),
    lastProAction: motionLastProAction ? String(motionLastProAction.action || '') : '',
    packErrors: Array.isArray(motionGraphInfo.errors) ? motionGraphInfo.errors : [],
  };
  if (!motionIsLive()) return info;
  let fields = {};
  try { fields = motionRuntime.statusFields(); } catch { fields = {}; }
  let catalog = null;
  const caps = motionRuntime.capabilities();
  try { catalog = motionRuntime.catalog(); } catch { catalog = null; }
  return { ...info, ...fields, catalog, capabilities: caps };
}

function hideForDirective() {
  stopFollow('hide');
  if (flight) stopFlight('home_pet:hide', { settle: false, sendIdle: false });
  stopMotion('home_pet:hide', { snap: true, sendIdle: false });
  userHidden = true;
  if (characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible()) characterWindow.hide();
  pauseComputerTaskIfActive('hidden');
  rebuildTray();
  log('主循环指令 → 隐藏到托盘');
  return { ok: true };
}

function showForDirective() {
  userHidden = false;
  hiddenByFullscreen = false;
  // P68-S2：页面“启动/显示”回人形（不是鲸鱼）。
  if (petForm === 'whale') restoreHumanForm('home_pet:show');
  if (characterWindow && !characterWindow.isDestroyed()) {
    try { characterWindow.showInactive(); } catch {}
    // 测试窗必须留在离屏虚拟位置，不能为了 show 指令真的踩到用户桌面。
    if (!TEST_MODE) settleToGround('home_pet:show');
    send('pet:scene', 'idle');
  }
  rebuildTray();
  log('主循环指令 → 从托盘出来');
  return { ok: true };
}

/** 移动指令；被拖拽/菜单/全屏/专注/安静挡住时回执失败，不假装动了。 */
function applyMoveDirective(input, ack) {
  const to = String(input.to || '').trim().toLowerCase();
  const ignoreMainPhase = true; // 主循环显式指令：不被 turnActive 挡（P66 R27）
  if (to === 'hide') {
    if (dragging) { ack({ ok: false, code: 'PET_MOVE_BLOCKED', reason: 'drag' }); return; }
    if (menuOpen) { ack({ ok: false, code: 'PET_MOVE_BLOCKED', reason: 'menu' }); return; }
    ack(hideForDirective());
    return;
  }
  if (to === 'show') { ack(showForDirective()); return; }
  // P71-S5：从悬空/飞行落回地面（悬空状态行为循环让位，指令/拖拽/菜单可让她落地）。
  if (to === 'land') {
    const result = landFromAir('home_pet:land');
    ack(result.ok ? { ok: true } : { ok: false, code: result.code || 'PET_MOVE_BLOCKED', reason: result.reason || '' });
    return;
  }
  if (to === 'follow') {
    const blocked = movementBlockedReason({ ignoreMainPhase, ignoreMenu: true });
    if (blocked) { ack({ ok: false, code: 'PET_MOVE_BLOCKED', reason: blocked }); return; }
    startFollow(input.seconds);
    ack({ ok: true });
    return;
  }
  if (to === 'back') {
    const result = moveToGroundRight('home_pet:back', { ignoreMainPhase, ignoreMenu: true, graphWalk: true });
    ack(result.ok ? { ok: true } : { ok: false, code: result.code || 'PET_MOVE_BLOCKED', reason: result.reason || '' });
    return;
  }
  if (to === 'stand') {
    if (!usableForeground()) { ack({ ok: false, code: 'PET_NO_FOREGROUND', reason: 'no-foreground' }); return; }
    const result = startMotionTo({ mode: 'windowtop', action: 'climb', speed: MOTION_SPEED.climb, reason: 'home_pet:stand', ignoreMainPhase, ignoreMenu: true, graphWalk: true });
    ack(result.ok ? { ok: true } : { ok: false, code: result.code || 'PET_MOVE_BLOCKED', reason: result.reason || '' });
    return;
  }
  if (to === 'come') {
    if (userHidden) showForDirective();
    stopFollow('come');
    let cursor = null;
    try { cursor = screen.getCursorScreenPoint(); } catch {}
    const area = cursor ? workAreaForRect({ x: cursor.x, y: cursor.y, width: 1, height: 1 }) : primaryWorkArea();
    const content = contentSizeNow();
    const wantX = cursor ? cursor.x - content.width / 2 : area.x + area.width - content.width - 24;
    const x = Math.round(Math.max(area.x, Math.min(area.x + area.width - content.width, wantX)));
    const result = startMotionTo({ x, mode: 'taskbar', action: 'approach', speed: MOTION_SPEED.approach, reason: 'home_pet:come', ignoreMainPhase, ignoreMenu: true, graphWalk: true });
    ack(result.ok ? { ok: true } : { ok: false, code: result.code || 'PET_MOVE_BLOCKED', reason: result.reason || '' });
    return;
  }
  ack({ ok: false, code: 'PET_MOVE_ACTION', reason: to });
}

/** 自拍：只截她自己的角色窗（绝不再截桌面），PNG 只回宿主内存，不落盘。 */
async function runSelfieDirective(input, ack) {
  const id = Number(input.id);
  if (!characterWindow || characterWindow.isDestroyed()) {
    ack({ ok: false, code: 'PET_SELFIE_NO_WINDOW' });
    return;
  }
  if (!characterWindow.isVisible()) {
    await postHost('/selfie/shot', { id, ok: false, code: 'PET_SELFIE_HIDDEN' }, 8000);
    ack({ ok: false, code: 'PET_SELFIE_HIDDEN' });
    return;
  }
  const backend = rendererBackend || lastRendererStats?.backend || 'frame';
  try {
    // 两张自拍交替摆不同姿势 + 不同等待帧，避免每次截到同一帧。
    const scene = (selfieSeq += 1) % 2 ? 'done' : 'click';
    startSceneOverride(scene, 2, 'selfie');
    await wait(180 + (selfieSeq % 3) * 140);
    if (!characterWindow || characterWindow.isDestroyed()) throw new Error('no-window');
    const image = await characterWindow.capturePage();
    const size = image.getSize();
    const png = image.toPNG();
    if (!png || !png.length) throw new Error('empty');
    const result = await postHost('/selfie/shot', {
      id, ok: true, png: png.toString('base64'), width: size.width, height: size.height,
    }, 15000);
    if (result?.ok === false) { ack({ ok: false, code: result.code || 'PET_SELFIE_FAILED', backend, mode: 'selfie', degraded: false }); return; }
    ack({ ok: true, backend, mode: 'selfie', degraded: false, scene, selfieSeq });
    setTimeout(() => { if (Date.now() >= sceneOverrideUntil) endSceneOverride('selfie'); }, 600).unref?.();
  } catch {
    await postHost('/selfie/shot', { id, ok: false, code: 'PET_SELFIE_FAILED' }, 8000);
    ack({ ok: false, code: 'PET_SELFIE_FAILED', backend, mode: 'selfie', degraded: false });
  }
}

function applyPetDirective(input) {
  if (!input || typeof input !== 'object') return;
  const id = Number(input.id);
  if (!Number.isFinite(id) || id <= lastDirectiveId) return;
  lastDirectiveId = id;
  lastDirectiveAt = Date.now();
  const kind = String(input.kind || '');
  const backend = rendererBackend || lastRendererStats?.backend || 'frame';
  const ack = (result = {}) => {
    const payload = {
      id,
      ok: result?.ok !== false,
      kind: String(input.kind || '').slice(0, 16),
      // P71-S5：回执带上当前形态（主循环/页面只读；不含用户内容）。
      form: currentForm(),
      ...(result?.code ? { code: String(result.code).slice(0, 40) } : {}),
      ...(result?.reason ? { reason: String(result.reason).slice(0, 40) } : {}),
      ...(result?.hint ? { hint: String(result.hint).slice(0, 120) } : {}),
      ...(result?.backend ? { backend: String(result.backend).slice(0, 24) } : {}),
      ...(result?.mode ? { mode: String(result.mode).slice(0, 24) } : {}),
      ...(result?.degraded === true ? { degraded: true } : {}),
    };
    lastDirectiveAck = { ...payload };
    void postHost('/directive/ack', payload);
  };
  // P71-S4：主循环的新指令（说话/动作/表情/移动/安静…）会打断正在跑的动作链；链自身不打断自己。
  if (kind !== 'chain' && actionChain) abortActionChain(kind === 'quiet' ? 'task-cancel' : 'override');
  // P72-S2：显式旧指令同样硬打断动作图（chain/pose 由下面分支决定走图还是旧路径；不打断自己发的 motion 控制指令）。
  if (kind !== 'chain' && kind !== 'motion' && motionIsLive()
    && ['quiet', 'form', 'selfie', 'expression', 'look', 'say', 'move', 'fly', 'act', 'pose'].includes(kind)) {
    const interruptBy = { quiet: 'quiet', form: 'form-change' };
    try { motionRuntime.interrupt(interruptBy[kind] || 'override', { force: true }); } catch { /* 运行时保底 */ }
  }
  // P71-S5：形态指令（主循环/S7/S9 用）：pro/flash/whale/human；whale 走隐藏形态，其余走身体形态。
  if (kind === 'form') {
    const want = String(input.form || input.mode || '').trim().toLowerCase();
    const reason = String(input.reason || input.source || 'directive').slice(0, 32);
    if (!['pro', 'flash', 'whale', 'human'].includes(want)) {
      ack({ ok: false, code: 'PET_FORM_UNKNOWN', reason: want || 'empty', hint: 'form 只能是 pro/flash/whale/human' });
      return;
    }
    // P77-FIX2：主人选了固定形态后，主循环的形态指令也服从（不覆盖主人的选择）。
    if (want === 'flash' && formMode === 'pro') {
      ack({ ok: false, code: 'PET_FORM_MODE_PRO', reason: 'form-mode-pro', hint: '主人在桌宠设置里选了「只用 pro」' });
      return;
    }
    if (want === 'pro' && formMode === 'flash' && flashAvailable()) {
      ack({ ok: true, form: currentForm(), mode: 'form-mode-flash' });
      return;
    }
    if (want === 'whale') {
      const result = enterWhaleForm('directive', {});
      ack({ ...result, form: currentForm() });
      return;
    }
    if (want === 'human') {
      const result = petForm === 'whale' ? restoreHumanForm('directive') : { ok: true, form: currentForm() };
      ack({ ...result, form: currentForm() });
      return;
    }
    if (petForm === 'whale') restoreHumanForm('directive');
    if (want === 'flash' && !flashAvailable()) {
      ack({ ok: false, code: 'PET_FORM_FLASH_UNAVAILABLE', reason: flashReasonNow() || 'missing', hint: 'flash 未安装或加载失败；已保持 pro' });
      return;
    }
    if (want === 'pro' && flashLikeContext(PRO_CONTEXT)) {
      ack({ ok: false, code: 'PET_FORM_PRO_UNAVAILABLE', reason: 'flash-only-skin', hint: '当前皮肤只有 flash 身体' });
      return;
    }
    if (want !== currentForm() || (want === 'pro' && skinForm !== 'pro')) {
      if (actionChain) abortActionChain('form-change');
      if (flight) stopFlight('form-change', { settle: true, sendIdle: false });
      const result = setSkinForm(want, `directive:${reason}`);
      ack({ ...result, form: currentForm() });
      return;
    }
    formCtl.setCurrent(currentForm(), `directive:${reason}`);
    ack({ ok: true, form: currentForm(), mode: 'form' });
    return;
  }
  // P71-S5：2D 飞行指令（to.x/y 或 anchor，速度/时长）——pro/flash 都可用；agent/S7 用。
  if (kind === 'fly') {
    const target = input.x != null || input.y != null
      ? { x: Number(input.x), y: Number(input.y) }
      : (() => {
        const t = chainMoveTarget({ to: input.to && typeof input.to === 'object' ? input.to : {} });
        return t ? { x: t.x, y: t.y } : null;
      })();
    if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
      ack({ ok: false, code: 'PET_FLY_TARGET', reason: 'target' });
      return;
    }
    if (petForm === 'whale') { ack({ ok: false, code: 'PET_FLY_FORM', reason: 'whale' }); return; }
    const result = startFlightMove({
      x: target.x, y: target.y,
      durationMs: Number(input.durationMs) > 0 ? Number(input.durationMs) : undefined,
      speedPxS: Number(input.speedPxS) > 0 ? Number(input.speedPxS) : undefined,
      action: String(input.motion || input.action || 'fly').toLowerCase(),
      reason: 'directive:fly', ignoreMainPhase: true,
    });
    ack({ ...result, mode: 'fly' });
    return;
  }
  if (kind === 'say') {
    if (Date.now() < quietUntil) { ack({ ok: false, code: 'PET_QUIET' }); return; }
    showBubbleReply({ text: String(input.text || '').slice(0, 120), at: Date.now() });
    ack({ backend, mode: 'say', degraded: false });
    return;
  }
  if (kind === 'act') {
    const motion = String(input.motion || 'idle').toLowerCase();
    if (motion && motion.graphWalk === true) {
      try { stopMotion('act-override', { snap: true, sendIdle: false }); } catch { /* 旧位置移动清理失败不挡新动作 */ }
    }
    // 仅 fly/fly-hover（pro-only 飞行）留给旧直接通道；其余正常动作在图可用时一律走动作图主路径（见下）。
    if (motionIntents.legacyOnlyMotion(motion) && DIRECT_ACTION_MOTIONS.has(motion)) {
      ack(startActionOverride(motion, input.seconds, 'act'));
      return;
    }
    // P72-S2 后续：动作图可用时 act 的唯一主路径 —— 旧动作名先映射成图意图（walk/run/sleep/work/wave/pat/eat-rice/basin-lift/
    // click/happy/done/poke/tickle/tail/hold/shy/dizzy/scared…），自动切 flash 由新视频层播，seconds 到点回 idle。
    // 旧 Live2D/旧 flash 帧通道只在动作图 disabled/dead，或明确 pro-only 飞行（fly/fly-hover）时回退。
    if (motionIsLive()) {
      const graphTry = motionDirectiveTry(motion, { reason: 'act', mapLegacy: true, preferFlash: true, restart: true, ignoreMenu: true });
      if (graphTry) {
        if (graphTry.ok === true) {
          const meta = motionActMeta(graphTry, motion);
          if (motion === 'walk' || motion === 'run') {
            try { startHostActWalk(motion, input.seconds); } catch { /* 位置移动失败仍保留原地视频 */ }
          }
          motionScheduleActEnd(graphTry, input.seconds, { kind: 'act', motion, ...meta });
          ack({ ...graphTry, ok: true, backend: 'motion', mode: graphTry.mode === 'route' ? 'route' : 'pose', form: currentForm(), degraded: false });
        } else {
          ack(graphTry);
        }
        return;
      }
    }
    // 旧路径（仅动作图不可用 / fly / fly-hover / flash 切不过去）
    if (DIRECT_ACTION_MOTIONS.has(motion)) {
      ack(startActionOverride(motion, input.seconds, 'act'));
      return;
    }
    playSceneFor(input.seconds, POSE_SCENES[motion] || 'idle', 'act');
    ack({ backend, mode: backend === 'live2d' ? 'live2d' : (backend === 'hybrid' ? 'hybrid' : 'frame'), degraded: false });
    return;
  }
  if (kind === 'quiet') {
    quietUntil = Number(input.until) || (Date.now() + 10 * 60 * 1000);
    stopFollow('quiet');
    clearSceneTimers();
    sceneOverrideUntil = 0;
    pendingHostPhase = null;
    send('pet:scene', 'idle');
    hideBubble('quiet');
    ack({ backend, mode: 'quiet', degraded: false });
    return;
  }
  if (kind === 'look') {
    playPeek(input.text);
    ack({ backend, mode: 'peek', degraded: false });
    return;
  }
  if (kind === 'move') { applyMoveDirective(input, ack); return; }
  if (kind === 'pose') {
    const motion = String(input.motion || 'idle').toLowerCase();
    // P72-S2 后续：chain:<别名> / route:<id> / pose:<id> / 图节点名 / 旧动作名（happy/wave/pat/click/tickle/…→图意图）
    // 都先走动作图（自动切 flash 新视频层；seconds 到点回 idle）；旧路径只在图不可用 / pro-only 旧链或飞行时回退。
      const graphTry = motionDirectiveTry(motion, { reason: 'pose', mapLegacy: true, preferFlash: true, restart: true, ignoreMenu: true });
    if (graphTry) {
      if (graphTry.ok === true) {
        const meta = motionActMeta(graphTry, motion);
        motionScheduleActEnd(graphTry, input.seconds, { kind: 'pose', motion, ...meta });
        ack({ ...graphTry, ok: true, backend: 'motion', mode: graphTry.mode === 'route' ? 'route' : 'pose', form: currentForm(), degraded: false });
      } else {
        ack(graphTry);
      }
      return;
    }
    const chainWanted = chainCore.chainIdFromMotion(motion);
    if (chainWanted) {
      ack(startActionChain(chainWanted));
      return;
    }
    if (DIRECT_ACTION_MOTIONS.has(motion)) {
      ack(startActionOverride(motion, input.seconds, 'pose'));
      return;
    }
    playSceneFor(input.seconds, POSE_SCENES[motion] || 'idle', 'pose');
    ack({ backend, mode: backend === 'live2d' || backend === 'hybrid' ? (backend === 'hybrid' ? 'hybrid' : 'live2d') : 'frame', degraded: false });
    return;
  }
  if (kind === 'chain') {
    // host pet-brain 把 pose motion='chain:<id>' 转成 kind='chain' 指令；主进程按当前形态/动作可用性执行。
    // P72-S2：动作图启用时先按图解析（别名→路线；登记为旧路径的如 pro-fly-hover 交回旧 chain-runner）。
    const graphTry = motionDirectiveTry(`chain:${input.chain}`, { reason: 'chain' });
    if (graphTry) { ack(graphTry); return; }
    ack(startActionChain(input.chain));
    return;
  }
  if (kind === 'motion') {
    // P72-S2：动作图运行时控制（页面/宿主 API）：暂停/恢复自动活动、手动打断/续播、只读 context。
    if (!motionIsLive()) { ack({ ok: false, code: 'PET_MOTION_GRAPH_DISABLED', error: '动作图未启用（没有运行包或已关闭）', hint: '旧动作/旧 chain: 仍可用' }); return; }
    const op = String(input.op || '');
    if (op === 'auto') { motionAutoOverride = input.value !== false; ack({ ok: true, mode: 'motion', auto: motionAutoOverride }); return; }
    if (op === 'auto-follow') { motionAutoOverride = null; ack({ ok: true, mode: 'motion' }); return; }
    if (op === 'interrupt') { ack({ ...motionRuntime.interrupt(String(input.reason || 'override').replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'override', { force: true }), mode: 'motion' }); return; }
    if (op === 'resume') { ack({ ...motionRuntime.resumeInterrupted({}), mode: 'motion' }); return; }
    if (op === 'pause') { ack({ ...motionRuntime.pause(String(input.reason || 'host-pause').slice(0, 24)), mode: 'motion' }); return; }
    if (op === 'resume-pause') { ack({ ...motionRuntime.resume('host-resume'), mode: 'motion' }); return; }
    if (op === 'context') {
      motionHostTags = (Array.isArray(input.tags) ? input.tags : []).map((t) => String(t || '').trim()).filter((t) => /^[a-z][a-z0-9-]{0,23}$/.test(t)).slice(0, 12);
      ack({ ok: true, mode: 'motion', context: motionHostTags.slice() });
      return;
    }
    ack({ ok: false, code: 'PET_MOTION_BAD_OP', error: `未知动作图操作：${op || '（空）'}`, hint: 'auto / auto-follow / interrupt / resume / pause / resume-pause / context；请求姿势/路线用 home_pet pose motion=pose:<id>|route:<id>' });
    return;
  }
  if (kind === 'expression') {
    // P71-S4 R14：语义归类（夸张 8 含 star；旧 8 保持原支持面与回退码）。
    const expression = expressionCatalog.normalizeExpressionId(input.expression || 'normal');
    const exaggerated = EXAGGERATED_EXPRESSION_IDS.has(expression);
    const legacy = LEGACY_EXPRESSION_IDS.has(expression);
    const skinExpr = SKIN.ok && SKIN.expressions && typeof SKIN.expressions === 'object' ? SKIN.expressions : {};
    // 选层：live2d 后端 → live2d；hybrid 按皮肤逐项 route；其余 → 帧包。
    let route = 'frame';
    if (backend === 'live2d') route = 'live2d';
    else if (backend === 'hybrid') {
      const hybridCfg = SKIN.ok && SKIN.hybrid ? SKIN.hybrid : null;
      if (hybridCfg) {
        const configured = (hybridCfg.expressionRoutes && hybridCfg.expressionRoutes[expression]) || hybridCfg.expressions || 'live2d';
        route = ['live2d', 'frame', 'off'].includes(String(configured)) ? String(configured) : 'live2d';
      } else {
        route = 'live2d';
      }
    }
    const live2dSupported = route === 'live2d' && (
      (legacy && (backend === 'live2d' || SKIN.ok)) || (exaggerated && Boolean(skinExpr[expression]))
    );
    if (live2dSupported) {
      // Live2D 层：pro 的夸张 8 走同名 exp3，另外叠共用特效层（fx）。
      const seconds = Math.max(1, Math.min(15, Number(input.seconds) || 4));
      startSceneOverride('idle', seconds, 'expression-live2d');
      const mapped = LIVE2D_EXPRESSION_SEMANTIC[expression];
      const semantic = mapped === undefined ? expression : mapped;
      send('pet:expression', {
        expression: semantic, seconds,
        ...(exaggerated ? { fx: expression } : {}),
      });
      ack({ backend, mode: 'live2d', degraded: false });
      return;
    }
    if (route !== 'off') {
      // 帧包层：真映射优先；夸张 8 用基础表情兜底 + 共用特效层；旧语义保留 scene 近似。
      const target = resolveFrameExpressionTarget(expression);
      if (target.action) {
        // 优先级低于显式 pose/act：她正在做动作时不抢，明确回 busy（不假装播了）。
        if (sceneOverrideReason && sceneOverrideReason !== 'expression-frame' && Date.now() < sceneOverrideUntil) {
          ack({
            ok: false, code: 'PET_EXPRESSION_BUSY', reason: expression,
            hint: '她正在做动作，等动作结束再换表情', backend, mode: 'busy',
          });
          return;
        }
        const seconds = Math.max(1, Math.min(10, Number(input.seconds) || 2));
        playSceneFor(seconds, target.action, 'expression-frame');
        if (exaggerated) {
          // 独立通道只设特效层：帧包动作已由 scene 负责，特效到秒自动消失。
          send('pet:expression', { expression: '', fx: expression, seconds });
        }
        ack({
          backend, mode: 'frame-expression', expression: target.action,
          degraded: exaggerated ? true : !target.explicit,
        });
        return;
      }
      if (!exaggerated && !UNSUPPORTED_EXPRESSIONS.has(expression)) {
        const scene = EXPRESSION_SCENES[expression];
        if (scene && FRAME_ACTIONS.has(scene)) {
          playSceneFor(input.seconds, scene, 'expression');
          ack({ backend, mode: 'frame-approx', degraded: true });
          return;
        }
      }
    }
    ack({
      ok: false, code: 'PET_EXPRESSION_UNSUPPORTED', reason: expression,
      hint: exaggerated
        ? '闪版夸张表情美术待 S3 返工；pro 需 Live2D 皮肤的同名表情映射'
        : FRAME_EXPRESSION_HINT,
      backend, mode: 'unsupported', degraded: true,
    });
    return;
  }
  if (kind === 'selfie') { void runSelfieDirective(input, ack); return; }
  ack({ ok: false, code: 'PET_DIRECTIVE_UNKNOWN', backend });
}

// ── 9 相位：轮询 /pet-api/state（S3 由页面调试，S6 换真 supervisor）──────────
// 1.5s 一次、只在本机回环；相位/修订号没变就什么都不做。token 不出主进程。
function applyPhaseFromHost(data) {
  if (!data || typeof data !== 'object') return;
  const phase = String(data.phase || '');
  if (!phase) return;
  const revision = Number(data.revision);
  const hasRevision = Number.isFinite(revision);
  latestHostPhase = {
    phase,
    revision: hasRevision ? revision : 0,
    source: String(data.source || ''),
    force: false,
    at: Date.now(),
  };
  const changed = phase !== lastPushedPhase || (hasRevision && revision !== lastPhaseRevision);
  if (!changed) return;
  // 同一相位但修订号变了 = 页面重新点了一次调试按钮：要求重播（force）。
  const force = phase === lastPushedPhase;
  lastPushedPhase = phase;
  if (hasRevision) lastPhaseRevision = revision;
  lastPetState = { ...lastPetState, phase };
  // P67-S4-hotfix：主循环显式 pose/act/expression 期间不被 supervisor 相位覆盖、也不 stopMotion。
  // P71-S4：动作链运行期间同样延后宿主相位，链结束由 endSceneOverride 交还。
  if (Date.now() < sceneOverrideUntil || actionChain) {
    pendingHostPhase = { phase, revision: hasRevision ? revision : 0, source: String(data.source || ''), force };
    return;
  }
  // 主循环 working/thinking/helper：她不走，回地面安静。
  if (MOTION_MAIN_PHASES.has(phase)) stopMotion(`phase:${phase}`, { snap: true, sendIdle: true });
  // S6：peek 先用 scared→sleep→idle 代；不把未知相位推给渲染层。
  if (phase === 'peek') {
    playPeek(data.peekLine);
    return;
  }
  send('pet:phase', { phase, force, revision: hasRevision ? revision : 0, source: String(data.source || '') });
}

/**
 * P71-S6：宿主 /state 里的 petState.inner 只收 mood + 白名单反应提示（不收数值/文本/未知字段）。
 * 字段与 lib/pet-inner.js 的紧凑摘要一致；缺失/坏数据一律当没有（renderer 用原反应）。
 */
function sanitizeInnerMood(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const moodText = String(raw.mood || 'calm');
  const mood = ['calm', 'happy', 'angry', 'sad', 'fearful', 'affectionate', 'curious'].includes(moodText) ? moodText : 'calm';
  const targets = new Set(['pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'startle', 'happy', 'angry', 'shy', 'right']);
  const reactions = {};
  const src = raw.reactions && typeof raw.reactions === 'object' ? raw.reactions : {};
  for (const key of targets) {
    const target = String(src[key] || '');
    if (target && targets.has(target) && target !== key) reactions[key] = target;
  }
  // P72 动态时长：只读保留 4 情绪 + 8 情感数值的冻结副本（无新增情绪/情感；不写回；缺省/坏值回默认 300/0 或 null）。
  return { mood, reactions, tempo: sanitizeTempoNumbers(raw.tempo) };
}

/** 只读数值白名单（既有 4 情绪 0–1000 默认 300 + 8 情感 −10..10 默认 0）；冻结副本，绝不写回 inner-state。 */
function sanitizeTempoNumbers(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const emo = raw.emotions && typeof raw.emotions === 'object' ? raw.emotions : null;
  const feel = raw.feelings && typeof raw.feelings === 'object' ? raw.feelings : null;
  if (!emo && !feel) return null;
  const clampNum = (value, min, max, fallback) => (typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);
  const pick = (root, id, min, max, fallback) => {
    if (!root) return fallback;
    const item = root[id];
    const value = item && typeof item === 'object' ? item.value : item;
    return clampNum(value, min, max, fallback);
  };
  const emotions = {};
  for (const id of ['happiness', 'anger', 'sadness', 'fear']) emotions[id] = pick(emo, id, 0, 1000, 300);
  const feelings = {};
  for (const id of ['justice', 'guilt', 'shame', 'patriotism', 'empathy', 'honesty', 'love', 'curiosity']) feelings[id] = pick(feel, id, -10, 10, 0);
  return Object.freeze({ emotions: Object.freeze(emotions), feelings: Object.freeze(feelings) });
}

function applyInnerMoodFromState(data) {
  const next = sanitizeInnerMood(data && data.petState && data.petState.inner);
  const text = JSON.stringify(next);
  if (text === JSON.stringify(innerMoodState)) return;
  innerMoodState = next;
  send('pet:mood', next);
}

/** P71-S7：宿主 /state 的 petState.autonomy 只读相位（白名单；不含应用名/标题/正文）。 */
function sanitizeAutonomyState(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    curious: ['idle', 'watching', 'curious', 'sleeping'].includes(String(src.curious)) ? String(src.curious) : 'idle',
    life: ['idle', 'active', 'away'].includes(String(src.life)) ? String(src.life) : 'idle',
  };
}

function applyAutonomyFromState(data) {
  const next = sanitizeAutonomyState(data && data.petState && data.petState.autonomy);
  const text = JSON.stringify(next);
  if (text === JSON.stringify(petAutonomyState)) return;
  petAutonomyState = next;
  if (menuOpen) sendMenuState();
}

async function pollState() {
  if (app.isQuitting) return;
  const host = currentHost();
  if (!host) return;
  try {
    const res = await fetch(hostRoute(host, '/state'), {
      headers: { 'x-pet-token': host.token },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return;
    const data = await res.json();
    // P77-FIX2：设置文件刚被页面改过（mtime 变了）→ 立刻重读；形态选择随即热应用，不用等 5 秒轮询。
    const settingsRev = Math.max(0, Math.round(Number(data && data.settingsRev) || 0));
    if (settingsRev > 0 && settingsRev !== lastHostSettingsRev) {
      lastHostSettingsRev = settingsRev;
      void refreshHostSettings(true);
    }
    // P71-S6：内心心情只读下发（不参与命中/动作指令；只影响反应倾向）。
    applyInnerMoodFromState(data);
    applyAutonomyFromState(data);
    applyPhaseFromHost(data);
    applyPetDirective(data && data.directive);
    applyStatusBubbleFromHost(data && data.statusBubble);
    applyDesktopFromHost(data && data.desktop);
  } catch {}
}

function startStatePolling() {
  if (stateTimer) return;
  stateTimer = setInterval(() => { void pollState(); }, 1500);
  stateTimer.unref?.();
}

// ── 窗口 ───────────────────────────────────────────────────────────────────
function baseWindowOptions(overrides = {}) {
  return {
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    hasShadow: false,
    skipTaskbar: true,
    show: false,
    focusable: true,
    alwaysOnTop: true,
    ...overrides,
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // 桌宠没有可编辑文本；关掉拼写检查，少一份词典/服务内存（S7 温和优化）。
      spellcheck: false,
      backgroundThrottling: false,
      ...(overrides.webPreferences || {}),
    },
  };
}

function hardenWindow(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => { event.preventDefault(); });
  win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  win.webContents.on('render-process-gone', (_event, details) => log(`renderer gone：${details?.reason || 'unknown'}`));
  win.webContents.on('console-message', (event) => {
    const level = event?.level;
    if (level !== 'error' && level !== 'warning') return;
    log(`renderer:${level} ${String(event?.message || '').slice(0, 300)}`);
  });
}

// ── 窗口尺寸/缩放硬护栏（S2 热修：真机窗口被外力拉到 1676×1921）───────────
// 透明无边框窗在 Windows 上仍可能被系统/辅助功能/缩放改 size。角色窗必须永远
// 是 WINDOW（内容区 300×340）：拖动只改位置；resize/maximize/fullscreen/页面缩放
// 全部拉回。renderer 侧另有 drawW/drawH 上限做第二道保险。
let enforcingWindowSize = false;
// Windows 在部分 DPI/透明窗组合下，getContentSize() 会比请求的 300×340 多 1–6px；
// 精确相等会把每次 resize 都当成“被外力拉大”，setContentSize 又触发 resize，形成死循环
// （真机日志见过 302/303/304/306×342/343/344/345/346）。允许 4px 取整误差；真正的外力放大仍会被拉回。
const WINDOW_SIZE_TOLERANCE = 4;

/** 程序化移动/拖动期间先别查尺寸：Windows 会在移动中短暂报大 4–6px。 */
function suppressSizeGuard(ms = 500) {
  sizeGuardUntil = Math.max(sizeGuardUntil, Date.now() + Math.max(0, ms));
}

function enforceWindowSize(reason) {
  const win = characterWindow;
  if (!win || win.isDestroyed()) return false;
  if (enforcingWindowSize) return false;
  const now = Date.now();
  if (now < sizeGuardUntil) return false;
  if (now - sizeGuardResetAt > 5000) { sizeGuardAttempts = 0; sizeGuardResetAt = now; }
  let size = [0, 0];
  try { size = win.getContentSize(); } catch { return false; }
  // P71-S5：护栏目标 = 当前形态 × 形态大小（窗随画面缩放），不再固定 300×340。
  const targetSize = targetWindowSize();
  const withinTolerance = Math.abs(size[0] - targetSize.width) <= WINDOW_SIZE_TOLERANCE
    && Math.abs(size[1] - targetSize.height) <= WINDOW_SIZE_TOLERANCE;
  if (withinTolerance) {
    sizeGuardAttempts = 0;
    return false;
  }
  // 同一尺寸反复回拉 = Windows/DPI 不让我们稳定到 300×340；拉 3 次就接受现状，
  // 避免 setContentSize→resize→再回拉的闪烁（renderer 按实际内容区自适应）。
  if (sizeGuardAttempts >= 3) return false;
  sizeGuardAttempts += 1;
  enforcingWindowSize = true;
  sizeGuardUntil = now + 500;
  try {
    if (win.isMaximized()) win.unmaximize();
    if (win.isFullScreen()) win.setFullScreen(false);
    win.setContentSize(targetSize.width, targetSize.height);
  } catch {}
  enforcingWindowSize = false;
  log(`窗口尺寸护栏：${size[0]}×${size[1]} → ${targetSize.width}×${targetSize.height}（${reason}，第 ${sizeGuardAttempts} 次）`);
  return true;
}

function isWindowOnScreen() {
  if (!characterWindow || characterWindow.isDestroyed()) return false;
  const b = characterWindow.getBounds();
  return screen.getAllDisplays().some((display) => {
    // P71-S5：鲸鱼可以停在任务栏/四角 → 按整块屏 bounds 判可见；人形仍按工作区。
    const a = petForm === 'whale' ? display.bounds : display.workArea;
    return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y;
  });
}

function applyWindowGuards(win) {
  const targetSize = targetWindowSize();
  try { win.setResizable(false); } catch {}
  try { win.setMaximizable(false); } catch {}
  try { win.setFullScreenable(false); } catch {}
  try { win.setContentSize(targetSize.width, targetSize.height); } catch {}
  // getSize() 返回 [width, height]；旧代码当对象取 .width/.height → undefined，
  // setMinimum/MaximumSize 抛错被吞掉，等于没锁。P67-S1 顺手修掉。
  let outer = [targetSize.width, targetSize.height];
  try { outer = win.getSize(); } catch {}
  try { win.setMinimumSize(outer[0], outer[1]); } catch {}
  try { win.setMaximumSize(outer[0], outer[1]); } catch {}

  win.on('resize', () => {
    // 拖动/程序化移动中 Windows 会短暂报大几像素；不回拉，避免闪。
    if (dragging || Date.now() < sizeGuardUntil) return;
    enforceWindowSize('resize');
  });
  win.on('will-resize', (event) => {
    event.preventDefault();
    if (dragging || Date.now() < sizeGuardUntil) return;
    enforceWindowSize('will-resize');
  });
  win.on('maximize', () => {
    try { win.unmaximize(); } catch {}
    enforceWindowSize('maximize');
  });
  win.on('enter-full-screen', () => {
    try { win.setFullScreen(false); } catch {}
    enforceWindowSize('full-screen');
  });

  // Ctrl+滚轮/触摸板缩放会把 100% 的 CSS 画布放大；角色窗永远锁定 1.0。
  const lockZoom = () => {
    try { win.webContents.setZoomFactor(1); } catch {}
    try {
      const pending = win.webContents.setVisualZoomLevelLimits(1, 1);
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {}
  };
  win.webContents.on('did-finish-load', lockZoom);
  win.webContents.on('zoom-changed', (event) => {
    event.preventDefault();
    lockZoom();
  });
}

function createCharacterWindow() {
  const position = windowPosition();
  characterWindow = new BrowserWindow(baseWindowOptions({
    width: position.width,
    height: position.height,
    x: position.x,
    y: position.y,
    // 尺寸按“网页内容区”算：renderer 的 innerWidth/Height 必须稳定 = WINDOW，
    // 否则 Windows 边框/DPI 会让命中几何和画面各算一套。
    useContentSize: true,
  }));
  hardenWindow(characterWindow);
  // P70-S7：角色窗 renderer 崩溃 = 白屏。记事件码（不记原因正文），5 分钟内最多自动重载 2 次，防崩溃循环。
  characterWindow.webContents.on('render-process-gone', () => {
    const now = Date.now();
    const crash = runtimeTracker.record({
      code: 'renderer-crashed', layer: 'renderer', reason: 'exception',
      backend: rendererBackend || '', at: now,
    }, now);
    if (crash && crash.accepted) {
      runtimeLastFailure = { ...crash.event };
      log('角色窗渲染进程崩溃');
      scheduleRuntimeDiagnostics();
    }
    characterRendererReloads = characterRendererReloads.filter((at) => now - at < 300000);
    if (characterRendererReloads.length >= 2) {
      log('角色窗 5 分钟内崩溃两次，停止自动重载（等用户重启）');
      return;
    }
    characterRendererReloads.push(now);
    rendererReady = false;
    rendererBackend = '';
    hitMask = null;
    log(`角色窗 2 秒后自动重载（第 ${characterRendererReloads.length} 次）`);
    const timer = setTimeout(() => {
      if (characterWindow && !characterWindow.isDestroyed()) {
        try { characterWindow.reload(); } catch {}
      }
    }, 2000);
    timer.unref?.();
  });
  characterWindow.setAlwaysOnTop(true, 'screen-saver');
  try { characterWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
  inputState = false;
  hitMask = null;
  applyIgnoreMouse(true);
  applyWindowGuards(characterWindow);
  startInputPolling();
  characterWindow.loadFile(path.join(HERE, 'renderer', 'character.html'));

  characterWindow.webContents.on('did-finish-load', () => {
    // P70-S8：先告知当前形态再下发模型。隐藏态重启时 renderer 收到 config 就会起人形后端；
    // hybrid/live2d 是异步启动，等 pet:form=whale 晚到再切会出现空窗/人形盖住鲸鱼（详见 character.js formTakenByWhale）。
    send('pet:form', petForm);
    send('pet:config', { settings: rendererSettingsSnapshot(), state: readState(), phase: lastPetState, model: rendererModel(), innerMood: innerMoodState });
    sendCurrentPhase();
    send('pet:menu-open', menuOpen);
    // 电脑权限租约状态同步给渲染层（R-FLASHALIVE：右键不再触发收回；仅保留状态用于提示/菜单，不再据此切 revoke）。
    send('pet:lease-state', computerStatus.active === true);
    if (!TEST_MODE) {
      // P67-S1：按内容区把脚底贴到地面（创建时只能按外框坐标，可能差 1px）。
      const resolved = resolveGroundNow('taskbar');
      rememberGround(resolved);
      applyContentPosition(resolved.x, resolved.y);
      saveGroundState(resolved, 'startup');
      characterWindow.showInactive();
    } else {
      // 测试/soak 窗放到虚拟屏外并 showInactive：用户桌面看不到，但 Chromium 仍按可见页
      // 出 30fps（纯 hidden 会被节流到 1fps，性能数据失真）。
      try { characterWindow.setPosition(-32000, -32000); } catch {}
      characterWindow.showInactive();
    }
    // P68-S2：启动形态（state.json.form='whale' 时窗口先按人形位置建，再切鲸鱼原位）。
    applyStartupForm();
    send('pet:position', characterWindow.getBounds());
    void poll();
  });
  characterWindow.on('closed', () => { finishDrag('window-closed'); closeMenu('window-closed'); hideWrench('window-closed'); hideBubble('window-closed'); characterWindow = null; });
  characterWindow.on('hide', () => {
    // 托盘隐藏/最小化时不要留下“正在拖”的状态，也不要把功能键/气泡飘在桌面上。
    if (dragging) finishDrag('window-hide');
    closeMenu('window-hide');
    hideWrench('window-hide');
    hideBubble('window-hide');
    // P70-S7 phase 2：hide() 在 Electron 里不保证给 renderer 发 visibilitychange（实测隐藏 soak 仍 28fps）。
    // 隐藏期间明确暂停角色渲染/视频解码（Live2D+帧层），显示时恢复；不改变画面与功能。
    setFramePaused(true);
  });
  characterWindow.on('show', () => {
    if (desktopLocked) return;
    setFramePaused(false);
  });
  characterWindow.on('move', () => {
    if (!characterWindow || characterWindow.isDestroyed()) return;
    if (menuOpen || (wrenchWindow && !wrenchWindow.isDestroyed() && wrenchWindow.isVisible())) {
      closeMenu('window-move');
      hideWrench('window-move');
    }
    send('pet:position', characterWindow.getBounds());
    // P68-B2：她在走/被拖/跨屏时气泡跟着走（33ms 节流 + <2px 不重设，见 runBubbleFollow）。
    scheduleBubbleFollow();
  });
}

function createShellWindow(name, file, size, options = {}) {
  const win = new BrowserWindow(baseWindowOptions({
    width: size.width,
    height: size.height,
    show: false,
    // P66-S5：菜单/扳手默认不可聚焦（不抢前台）；输入气泡需要聚焦（IME）。
    focusable: options.focusable === true,
    skipTaskbar: true,
  }));
  hardenWindow(win);
  win.setAlwaysOnTop(true, 'screen-saver');
  if (options.ignoreMouse !== false) applyIgnoreFor(win);
  win.loadFile(path.join(HERE, 'renderer', file), options.query ? { query: options.query } : undefined);
  win.on('closed', () => {
    if (name === 'bubble') { stopBubbleHitPolling(); bubbleWindow = null; }
    else if (name === 'wrench') wrenchWindow = null;
    else menuWindow = null;
  });
  return win;
}

// ── P66-S7：辅助窗按需创建（内存）────────────────────────────────────────
// 背景：以前启动就建 bubble/menu/wrench 三个 BrowserWindow，等于常驻 2–3 个
// renderer 进程（实测全进程 338.6MB）。菜单/气泡/扳手只有用时才需要，改成
// 第一次用时创建；收起后 90 秒无人用再销毁，回到只留角色窗的内存基线。
// 首次打开多等一次加载（<0.5s），之后与以前一致。
let shellReleaseTimer = null;

function cancelShellRelease() {
  if (!shellReleaseTimer) return;
  clearTimeout(shellReleaseTimer);
  shellReleaseTimer = null;
}

function scheduleShellRelease() {
  if (shellReleaseTimer) return;
  shellReleaseTimer = setTimeout(() => {
    shellReleaseTimer = null;
    if (menuOpen) return;
    for (const win of [wrenchWindow, menuWindow, bubbleWindow]) {
      if (!win || win.isDestroyed() || win.isVisible()) continue;
      try { win.destroy(); } catch {}
    }
    log('辅助窗已回收（90 秒未用；只留角色窗）');
  }, 90_000);
  shellReleaseTimer.unref?.();
}

function shellReady(win, callback) {
  if (!win || win.isDestroyed()) return;
  const run = () => {
    if (win.isDestroyed()) return;
    try { callback(); } catch {}
  };
  try {
    if (!win.webContents.isLoadingMainFrame()) { run(); return; }
    win.webContents.once('did-finish-load', run);
  } catch { run(); }
}

function ensureBubbleWindow() {
  cancelShellRelease();
  if (!bubbleWindow || bubbleWindow.isDestroyed()) {
    bubbleIgnoreCache = null;
    // P68-B1：窗口按当前视图的卡片尺寸 + 投影余量创建，不在外面多留白。
    bubbleWindow = createShellWindow('bubble', 'bubble.html', bubbleWindowSize(), { focusable: true, ignoreMouse: true });
    log(`输入气泡窗按需创建（${bubbleCard.width}×${bubbleCard.height} 卡 + ${BUBBLE_PAD}px 投影余量）`);
  }
  return bubbleWindow;
}

function ensureMenuWindow() {
  cancelShellRelease();
  if (!menuWindow || menuWindow.isDestroyed()) {
    menuWindow = createShellWindow('menu', 'menu.html', MENU_WINDOW, { focusable: false, ignoreMouse: true });
    log('功能键窗按需创建');
  }
  return menuWindow;
}

function ensureWrenchWindow() {
  cancelShellRelease();
  if (!wrenchWindow || wrenchWindow.isDestroyed()) {
    wrenchWindow = createShellWindow('wrench', 'menu.html', { width: WRENCH_SIZE, height: WRENCH_SIZE }, { focusable: false, ignoreMouse: true, query: { view: 'wrench' } });
    log('扳手窗按需创建');
  }
  return wrenchWindow;
}

function applyIgnoreFor(win) {
  try { win.setIgnoreMouseEvents(true, { forward: true }); } catch {}
}

function sendCurrentPhase() {
  if (!lastPushedPhase) return;
  send('pet:phase', {
    phase: lastPushedPhase,
    force: false,
    revision: lastPhaseRevision >= 0 ? lastPhaseRevision : 0,
  });
}

function createTray() {
  let icon = null;
  try { icon = nativeImage.createFromPath(path.join(APP_DIR, 'assets', 'icons', 'tray.png')); } catch {}
  if (!icon || icon.isEmpty()) icon = nativeImage.createEmpty();
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  rebuildTray();
}

function rebuildTray() {
  if (!tray) return;
  const host = currentHost();
  const visible = Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible());
  const leaseActive = computerStatus.active === true;
  const leaseCountdown = computerCountdownText();
  const pendingAsk = computerStatus.pendingAsk && typeof computerStatus.pendingAsk === 'object' ? computerStatus.pendingAsk : null;
  const task = normalizeComputerTask(computerStatus.task);
  const taskActive = computerTaskIsActive(task);
  const taskState = String(task?.state || '');
  const menu = Menu.buildFromTemplate([
    { label: `GENZAI 桌宠 · ${lastPetState.running ? '已连上宿主' : (lastPetState.phase || '启动中')}`, enabled: false },
    { type: 'separator' },
    {
      label: visible ? '隐藏桌宠' : '显示桌宠',
      click: () => {
        if (!characterWindow || characterWindow.isDestroyed()) return;
        if (characterWindow.isVisible()) {
          stopMotion('tray-hide', { snap: true, sendIdle: false });
          userHidden = true;
          characterWindow.hide();
          pauseComputerTaskIfActive('hidden');
        } else {
          userHidden = false;
          hiddenByFullscreen = false;
          // P68-S2：托盘“显示桌宠”回人形（不是把鲸鱼再端出来）。
          if (petForm === 'whale') restoreHumanForm('tray-show');
          characterWindow.showInactive();
        }
        rebuildTray();
      },
    },
    {
      label: '回到地面右端',
      click: () => {
        if (!characterWindow || characterWindow.isDestroyed()) return;
        moveToGroundRight('tray-reset');
        rebuildTray();
      },
    },
    {
      label: '鼠标穿透（全部忽略）',
      type: 'checkbox',
      checked: forceThrough,
      click: () => setForceThrough(!forceThrough),
    },
    // P71-S8：电脑权限授权期间右键双击=立即收回，所以菜单给托盘/快捷键兜底入口。
    { label: '打开功能菜单', click: () => showMenu({ keyboard: false, reason: 'tray' }) },
    leaseActive
      ? {
        label: `电脑权限：已授权 · 剩余 ${leaseCountdown}（点此立即收回）`,
        click: () => {
          void (async () => {
            const result = await computerRevokeLease('tray', 'tray');
            if (result && result.ok !== false) showReactionBubble('电脑权限已收回（托盘）');
          })();
        },
      }
      : {
        label: '电脑权限：未授权（点此授权）',
        click: () => {
          void (async () => {
            const result = await computerGrantOrRenew('grant', 'tray');
            if (result && result.ok !== false) showReactionBubble(`已授权 · 剩余 ${computerCountdownText()}`);
          })();
        },
      },
    ...(pendingAsk ? [{
      label: `待确认：${computerActionText(pendingAsk.actionKind)}${pendingAsk.actionKind === 'paid_action' ? '（只放行当前这一步，不等于金额封顶）' : ''}（允许这一步）`,
      click: () => { void computerDecideApproval('allow'); },
    }, {
      label: '拒绝这一步',
      click: () => { void computerDecideApproval('deny'); },
    }] : []),
    // P71-S9：电脑任务（状态/暂停/继续/取消；取消 = 中止 + 收回授权）。
    ...(taskActive ? [{
      label: `电脑任务：${computerTaskStateText(taskState)}${computerTaskProgressText(task) ? ` · ${computerTaskProgressText(task)}` : ''}`,
      enabled: false,
    }] : []),
    ...(taskActive && taskState !== 'paused' ? [{
      label: '暂停电脑任务',
      click: () => {
        void (async () => {
          const result = await computerTaskAction('pause', 'tray');
          if (result && result.ok !== false) showReactionBubble('电脑任务已暂停（菜单/页面可继续）');
        })();
      },
    }] : []),
    ...(taskActive && taskState === 'paused' ? [{
      label: '继续电脑任务',
      click: () => {
        void (async () => {
          const result = await computerTaskAction('resume', 'tray');
          if (result && result.ok !== false) showReactionBubble('电脑任务已继续');
        })();
      },
    }] : []),
    ...(taskActive ? [{
      label: '取消电脑任务（中止并收回电脑权限）',
      click: () => {
        void (async () => {
          const result = await computerTaskAction('cancel', 'tray');
          if (result && result.ok !== false) showReactionBubble('电脑任务已取消，电脑权限已收回');
        })();
      },
    }] : []),
    {
      label: '打开 GENZAI 控制台',
      enabled: Boolean(host?.baseUrl),
      click: () => { if (host?.baseUrl) void shell.openExternal(String(host.baseUrl)); },
    },
    { type: 'separator' },
    { label: '退出桌宠', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`GENZAI 桌宠 — ${lastPetState.running ? '已连上宿主' : '等待宿主'}`);
}

function setForceThrough(next) {
  forceThrough = Boolean(next);
  saveState({ forceThrough });
  setInteractive(false);
  send('pet:force-through', forceThrough);
  rebuildTray();
}

// ── 拖动 / 位置记忆（S2：开始/跟手/结束都在主进程，renderer 只发 down/up）──
// 拖动期间 30ms 轮询用屏幕光标跟手；renderer 的 mouseup 只负责“结束”信号。
// 兜底：renderer 失焦/隐藏/60 秒超时/偏移丢失都结束拖动，避免卡在“抓住不放”。
let dragStartedAt = 0;
// P72-S2 后续（R-DRAG2）：拖动会话由 drag-controller.js 纯逻辑管理 —— 拖动开始一次捕获稳定外框 dragSession.outer，
// 之后 moveDrag 每 tick 只用这份稳定宽高 setBounds（绝不读 getBounds 回填，175% DPI 下不再越拖越大）。
// dragGrab（0..1 抓取比例）只在形态/尺寸真的改变时（拖动中 flash→pro 等）用于重算 offset；dragOffset 是当前像素偏移的镜像。
let dragGrab = null;
let dragSession = null;
let dragEndResizeCount = 0; // 只读诊断：drag-end 真正做了尺寸校正的次数（正常拖动应为 0）
let dragEndResizeReasons = [];
// setCharacterContentSize 锁 min/max 后捕获的真实外框尺寸（稳定 DIP，一次捕获）；拖动开始优先用它夹定，平时不每 tick 读 getBounds。
let windowOuterLock = null;
// 只给隔离自检设定确定性屏幕光标（真实运行永远 null → screen.getCursorScreenPoint()）；不影响生产路径。
let dragTestCursor = null;
function dragCursorNow() {
  if (dragTestCursor && typeof dragTestCursor === 'object' && Number.isFinite(dragTestCursor.x) && Number.isFinite(dragTestCursor.y)) {
    return { x: dragTestCursor.x, y: dragTestCursor.y };
  }
  try { return screen.getCursorScreenPoint(); } catch { return { x: 0, y: 0 }; }
}

function windowOuterLockNow() {
  return windowOuterLock && windowOuterLock.width > 0 && windowOuterLock.height > 0
    ? { width: windowOuterLock.width, height: windowOuterLock.height }
    : null;
}

/** 把 drag-controller 的会话值同步到旧变量 dragOffset/dragGrab（自检/日志只读兼容；真实状态以 dragSession 为准）。 */
function syncDragMirror() {
  dragOffset = dragSession ? { dx: dragSession.offset.dx, dy: dragSession.offset.dy } : null;
  dragGrab = dragSession ? { fx: dragSession.grab.fx, fy: dragSession.grab.fy } : null;
}

function moveWindowToCursor() {
  if (!dragSession || !characterWindow || characterWindow.isDestroyed()) return;
  // 拖动绝不改尺寸：moveDrag 只用拖动开始捕获的稳定外框 dragSession.outer.width/height，绝不每 tick 读 getBounds 回填。
  // 位置 = round(cursor - 固定 offset)；平时 offset 恒定（dragOffset 不再每 tick 重算/增长）。
  suppressSizeGuard(500);
  dragController.moveDrag(dragSession, characterWindow, dragCursorNow());
  syncDragMirror();
}

/** 拖动中形态/尺寸真的变了：按开始时抓取比例 × 新稳定外框重算光标偏移（只此情形才重算；平时不调用/不增长）。 */
function refreshDragOffsetFromGrab() {
  if (!dragging || !dragSession || !dragSession.grab || !dragSession.outer) return false;
  dragSession.offset = { dx: dragSession.grab.fx * dragSession.outer.width, dy: dragSession.grab.fy * dragSession.outer.height };
  syncDragMirror();
  return true;
}

/** 拖动中窗口被形态/尺寸改变后：重算 offset 并立即把窗口移回光标下（下一次 30ms 轮询继续平滑跟手）。 */
function reconcileDragAfterWindowChange() {
  if (!dragging || !dragSession) return false;
  refreshDragOffsetFromGrab();
  moveWindowToCursor();
  return true;
}

function finishDrag(reason = 'end') {
  const wasDragging = dragging;
  const session = dragSession;
  const cursorAtEnd = session ? dragCursorNow() : null;
  dragging = false;
  dragOffset = null;
  dragGrab = null;
  dragSession = null;
  dragStartedAt = 0;
  if (!wasDragging) return;
  // 拖完不要留着功能键/气泡悬在半空。
  closeMenu('drag-end');
  hideWrench('drag-end');
  if (!characterWindow || characterWindow.isDestroyed()) return;
  // P72-S2 后续（R-DRAG2）：只有拖动中确实发生「形态/尺寸变化、目标尺寸变化、跨屏」且内容尺寸超出容差才做 drag-end 尺寸校正。
  // 普通拖动绝不在这里重置尺寸/重定心（175% DPI 下 getContentSize 的 ±几 px 取整抖动不再导致每次松手 330×374 重置、跳位）。
  let endInfo = null;
  try {
    const wantSize = targetWindowSize();
    const curSize = contentSizeNow();
    let displayNow = '';
    try { const disp = displayForWindow(); displayNow = disp && disp.id != null ? String(disp.id) : ''; } catch { displayNow = ''; }
    endInfo = dragController.endDrag(session, { wantSize, curSize, formNow: currentForm(), displayNow, cursor: cursorAtEnd, tolerance: WINDOW_SIZE_TOLERANCE });
  } catch { endInfo = null; }
  if (endInfo && endInfo.needsResize) {
    dragEndResizeCount += 1;
    const rs = endInfo.reasons || {};
    dragEndResizeReasons.push(`${String(reason || 'end').slice(0, 16)}:${['sizeChanged', 'targetChanged', 'formChanged', 'crossScreen'].filter((k) => rs[k] === true).join('+') || 'genuine'}`);
    try {
      const wantSize = targetWindowSize();
      const before = contentBoundsNow();
      setCharacterContentSize(wantSize, `drag-end:${reason}`);
      if (before && endInfo.grabAtEnd && endInfo.cursorAtEnd) {
        // 拖动中形态/尺寸变过（flash→pro 等）→ 用刚锁定的稳定外框（一次捕获，windowOuterLock）按抓取比例放到光标下；
        // 紧接的贴地流程只调纵向脚底，横向跟光标（不再读会取整漂移的 getBounds 回填）。
        const outer = windowOuterLockNow() || (() => { try { const b = characterWindow.getBounds(); return { width: b.width, height: b.height }; } catch { return null; } })();
        if (outer) {
          try {
            const nx = Math.round(endInfo.cursorAtEnd.x - endInfo.grabAtEnd.fx * outer.width);
            const ny = Math.round(endInfo.cursorAtEnd.y - endInfo.grabAtEnd.fy * outer.height);
            suppressSizeGuard(500);
            characterWindow.setPosition(nx, ny);
          } catch { /* 贴地流程仍会落最近地面 */ }
        }
      } else if (before && !TEST_MODE) {
        applyContentPosition(
          before.x + (before.width - wantSize.width) / 2,
          before.y + (before.height - wantSize.height) / 2,
        );
      }
    } catch { /* 贴地流程仍会落最近地面 */ }
  }
  // P68-S2：鲸鱼拖到哪算哪（不吸地面），落点夹进当前屏可见区并写 state.json.whale。
  if (petForm === 'whale') {
    const box = contentBoundsNow();
    if (box) {
      const clamped = clampWhalePosition(box.x, box.y);
      if (!TEST_MODE) applyContentPosition(clamped.x, clamped.y);
      saveWhaleState({ x: clamped.x, y: clamped.y, displayId: clamped.displayId }, `drag-end:${reason}`);
      send('pet:position', characterWindow.getBounds());
      log(`鲸鱼拖动结束（${reason}）→ x=${clamped.x} y=${clamped.y}${clamped.clamped ? '（夹回可见区）' : ''}`);
    }
    behaviorCtl?.interrupt(Date.now(), 'drag-end');
    return;
  }
  const b = contentBoundsNow();
  if (!b) return;
  // P67-S1：松手后脚落到“最近的地面”：任务栏上沿或当前前台窗口上沿（都不可用就任务栏）。
  const content = contentSizeNow();
  const feetOffset = feetOffsetFor(content.height);
  const feetLine = b.y + feetOffset;
  const taskbar = resolveGroundNow('taskbar', b.x);
  let chosen = taskbar;
  let best = Math.abs(taskbar.groundY - feetLine);
  const foreground = usableForeground();
  if (foreground) {
    const top = resolveGroundNow('windowtop', b.x);
    if (top.kind === 'windowtop' && top.fallback !== true) {
      const distance = Math.abs(top.groundY - feetLine);
      if (distance < best) { chosen = top; best = distance; }
    }
  }
  rememberGround(chosen);
  applyContentPosition(chosen.x, chosen.y);
  saveGroundState(chosen, `drag-end:${reason}`);
  airborne = null;
  behaviorCtl?.interrupt(Date.now(), 'drag-end');
  send('pet:position', characterWindow.getBounds());
  log(`拖动结束（${reason}）→ 落在 ${chosen.kind}，脚底 ${chosen.groundY}，x=${chosen.x}`);
}

ipcMain.on('pet:drag-start', () => {
  if (!characterWindow || characterWindow.isDestroyed()) return;
  // 用户抓住她：立刻停自动移动，位置交给拖拽（松手后 finishDrag 再落地面）。
  if (flight) stopFlight('user-drag', { settle: false, sendIdle: false });
  stopMotion('drag-start', { snap: false, sendIdle: false });
  // P72-S2 后续：菜单开着时左键按住角色也能拖 —— 一旦拖起来立刻收起功能键窗（别悬在半空），菜单右键双击开关语义不变。
  if (menuOpen) closeMenu('drag-start');
  hideWrench('drag-start');
  const cursor = dragCursorNow();
  // 位置用窗口外框 bounds（与 setBounds 同一基准；getPosition 与 getBounds 在部分缩放下可能不同口径）。
  // R-DRAG2：只在拖动开始读一次 getBounds；稳定外框优先用 setContentSize 锁定后捕获的 windowOuterLock
  // （若与当前实际外框在正常 ±8px 取整范围，则夹定用锁值；否则把这一次 box 捕获下来）。整个拖动期间不再读 getBounds 回填尺寸。
  let box = null;
  try { box = characterWindow.getBounds(); } catch { box = null; }
  const targetSize = targetWindowSize();
  const lock = windowOuterLockNow();
  if (!box || !(box.width > 0) || !(box.height > 0)) {
    const cb = contentBoundsNow();
    if (cb) box = { x: cb.x, y: cb.y, width: lock ? lock.width : cb.width, height: lock ? lock.height : cb.height };
    else { const [x, y] = characterWindow.getPosition(); box = { x, y, width: lock ? lock.width : targetSize.width, height: lock ? lock.height : targetSize.height }; }
  }
  let displayId = '';
  try { const disp = displayForWindow(); displayId = disp && disp.id != null ? String(disp.id) : ''; } catch { displayId = ''; }
  const useLock = lock && Math.abs(box.width - lock.width) <= 8 && Math.abs(box.height - lock.height) <= 8 ? lock : null;
  dragSession = dragController.beginDrag({
    box, cursor,
    stableOuter: useLock,
    target: { width: targetSize.width, height: targetSize.height },
    form: currentForm(),
    displayId,
  });
  syncDragMirror();
  if (!dragSession) return;
  dragging = true;
  dragStartedAt = Date.now();
  setInteractive(true);
});

ipcMain.on('pet:drag-move', () => {
  moveWindowToCursor();
});

ipcMain.on('pet:drag-end', () => {
  finishDrag('renderer');
});

// renderer 的命中只用来同步光标样式；是否接收鼠标由主进程轮询决定（避免转发 move 不稳）。
// S2：renderer 加载立绘后回传 256×256 alpha 掩膜，主进程轮询命中用它。
// P67-S1：同一张掩膜顺便量脚底（旧帧包没有 ground 字段时靠它）；量到后把窗口
// 重新贴回地面，避免“旧包缺省窗口底边→1 秒后才对齐”的跳变。
ipcMain.on('pet:hit-mask', (_event, payload) => {
  try {
    const raw = payload && payload.data ? payload.data : payload;
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.length !== 256 * 256) return;
    hitMask = bytes;
    const content = contentSizeNow();
    const measured = ground.feetOffsetFromMask(bytes, 256, content.height);
    feetMeasurement = measured;
    const resolvedFeet = resolveFeetFor(content.height);
    const changed = resolvedFeet.feetOffset !== groundState.feetOffset || resolvedFeet.source !== groundState.feetSource;
    groundState = { ...groundState, feetOffset: resolvedFeet.feetOffset, feetSource: resolvedFeet.source };
    log(`脚底：${resolvedFeet.feetOffset}px（${resolvedFeet.source}；alpha 底行 ${measured.bottomRow}，内容区 ${content.width}×${content.height}）`);
    // P68-S2：鲸鱼的位置是用户拖出来的（state.whale），掩膜到了不按地面回贴。
    // R-DRAG3：① 拖动进行中不回贴（位置/尺寸由 drag-controller 独占；脚底值更新留给落地用），避免 375→376 的 feet 变化在拖动中抢位置；
    //         ② changed 回贴必须显式传当前内容区左边 x（resolveGroundNow 的 windowX 是左边 x，不是中心）→ 只改 y/脚底，绝不横移。
    const keepLeftX = groundAnchor.maskRegroundAnchorX({
      changed, dragging, testMode: TEST_MODE, form: petForm,
      hasWindow: Boolean(characterWindow && !characterWindow.isDestroyed()),
      bounds: contentBoundsNow(),
    });
    if (keepLeftX != null) {
      const next = resolveGroundNow(groundState.mode, keepLeftX);
      rememberGround(next);
      applyContentPosition(next.x, next.y);
      saveGroundState(next, 'feet-mask');
    }
  } catch {}
});
// S3：renderer 报告当前后端（frame / live2d / mesh / placeholder），smoke 与页面诊断用。
ipcMain.on('pet:renderer-backend', (_event, name) => {
  const prev = rendererBackend;
  rendererBackend = String(name || '').slice(0, 16);
  // P71-S5：flash 形态渲染层起不来（退到 mesh/placeholder）→ 回 pro；启动过渡期（1.2s 内）不算失败。
  // P72-S9：新 flash 是 motion-only，底层旧舞台只是 mesh/placeholder 占位且被 motion 层隐藏；motion live 时不算 flash 失效。
  const motionBackedFlash = skinForm === 'flash' && isMotionFlashContext(FLASH_CONTEXT) && motionIsLive();
  if (skinForm === 'flash' && !motionBackedFlash && rendererBackend !== prev
    && ['mesh', 'placeholder'].includes(rendererBackend)
    && Date.now() - flashSwitchAt > 1200) {
    handleFlashUnavailable(`renderer-${rendererBackend}`);
  }
});
// S3.5：逐帧后端每次切动作/one-shot 结束回报；smoke 用它断言“切动作 + 回 idle”。
ipcMain.on('pet:frame-report', (_event, report) => {
  try {
    if (!report || typeof report !== 'object') return;
    const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);
    lastFrameReport = {
      at: Date.now(),
      backend: String(report.backend || '').slice(0, 12),
      action: String(report.action || '').slice(0, 24),
      home: String(report.home || '').slice(0, 24),
      oneShot: report.oneShot === true,
      reason: String(report.reason || '').slice(0, 24),
      switches: num(report.switches),
      ended: num(report.ended),
      mask: report.mask === true,
      loaded: report.loaded === true,
    };
  } catch {}
});
// S2：renderer 每 10 秒上报一次帧率/状态（soak 与故障排查用，不含用户内容）。
ipcMain.on('pet:stats', (_event, stats) => {
  try {
    if (!stats || typeof stats !== 'object') return;
    const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
    lastRendererStats = {
      at: Date.now(),
      fps: num(stats.fps),
      avgFrameMs: num(stats.avgFrameMs),
      maxFrameMs: num(stats.maxFrameMs),
      frames: num(stats.frames),
      state: String(stats.state || '').slice(0, 24),
      phase: String(stats.phase || '').slice(0, 24),
      expression: String(stats.expression || '').slice(0, 24),
      backend: String(stats.backend || '').slice(0, 12),
      poseOk: stats.poseOk !== false,
      hitMask: stats.hitMask === true,
      frameAction: String(stats.frameAction || '').slice(0, 24),
      frameOneShot: stats.frameOneShot === true,
      frameEnded: num(stats.frameEnded),
      frameReducedMotion: stats.frameReducedMotion === true,
      // P68-S7：待机 5 方向诊断（方向名/变体 load 次数/blob 数；不含量化内容）。
      frameIdleVariant: String(stats.frameIdleVariant || '').slice(0, 12),
      frameVariantLoads: num(stats.frameVariantLoads),
      frameVariantBlobs: num(stats.frameVariantBlobs),
      skinId: String(stats.skinId || '').slice(0, 32),
      skinBackendPref: String(stats.skinBackendPref || '').slice(0, 12),
      live2dMotion: String(stats.live2dMotion || '').slice(0, 24),
      live2dExpression: String(stats.live2dExpression || '').slice(0, 24),
      live2dModel: String(stats.live2dModel || '').slice(0, 24),
      // P70-S5/P70-S7：混合层与运行回退诊断（S5 时漏存了 hybrid*，导致诊断/混合 canvas 导出恒空）。
      hybridActiveLayer: String(stats.hybridActiveLayer || '').slice(0, 12),
      hybridFading: stats.hybridFading === true,
      hybridFallbackReason: String(stats.hybridFallbackReason || '').slice(0, 32),
      hybridTalking: stats.hybridTalking === true,
      hybridDirection: String(stats.hybridDirection || '').slice(0, 12),
      runtimeFailureCode: String(stats.runtimeFailureCode || '').slice(0, 32),
      runtimeFailureLayer: String(stats.runtimeFailureLayer || '').slice(0, 12),
      runtimeFailureAction: String(stats.runtimeFailureAction || '').slice(0, 32),
      runtimeFallbackCount: num(stats.runtimeFallbackCount),
      runtimeFallbackOverride: String(stats.runtimeFallbackOverride || '').slice(0, 12),
      walking: stats.walking === true,
      walkTransform: String(stats.walkTransform || '').slice(0, 120),
    };
  } catch {}
});

// P70-S7：renderer 运行中失败/回退事件（结构化、已脱敏）→ 主进程做诊断 + 必要时给安全后端目标。
ipcMain.on('pet:runtime-failure', (_event, payload) => {
  try {
    if (!payload || typeof payload !== 'object') return;
    const now = Date.now();
    const kind = String(payload.kind || 'failure');
    // P71-S5：flash 形态的后端级失败（帧包创建失败/渲染卡死等）→ 中止依赖 flash 的链/飞行并回 pro。
    // P72-S9：motion-only flash 的底层占位 stage 失败不影响新 flash 视频层（motion 自己的错误走 pet:motion-error）。
    const motionBackedFlash = skinForm === 'flash' && isMotionFlashContext(FLASH_CONTEXT) && motionIsLive();
    if (skinForm === 'flash' && !motionBackedFlash && kind !== 'fallback' && String(payload.backend || '') === 'frame'
      && runtimeFallback.failureLevel(payload) === 'backend') {
      handleFlashUnavailable(String(payload.code || 'frame-error'));
      return;
    }
    if (kind === 'fallback') {
      const info = runtimeFallback.normalizeFallback(payload, now);
      if (!info) return;
      runtimeLastFallback = info;
      runtimeFallbackCount += 1;
      scheduleRuntimeDiagnostics();
      return;
    }
    const result = runtimeTracker.record(payload, now);
    if (!result || !result.event) return;
    const event = result.event;
    if (result.accepted) {
      runtimeLastFailure = { ...event };
      log(`运行失败：${event.code} / ${event.layer}${event.action ? ' / ' + event.action : ''}${event.reason && event.reason !== 'unknown' ? ' / ' + event.reason : ''}`);
    }
    scheduleRuntimeDiagnostics();
    // 只有“后端级”失败才由主进程下发换后端目标；启动期/正在回退中的失败不再二次触发（防重试风暴）。
    if (event.startup === true || event.recovering === true) return;
    if (runtimeFallback.failureLevel(event) !== 'backend') return;
    if (now - runtimeRecoveryAt < 1500) return;
    runtimeRecoveryAt = now;
    const current = event.backend || rendererBackend || lastRendererStats?.backend || '';
    const currentActive = activeSkinIdForDiag() || '';
    // P70-S7 phase 1：本皮肤内换后端（另一层 → mesh → placeholder）+ 内置包回退。
    // P70-S5 phase 2：本皮肤没有可用下一层时，沿链切到下一个已装皮肤（新→旧 P68→aboutme），
    // 先推新的 pet:config（新 model payload），再发 pet:runtime-fallback{skinChanged}（renderer 重建后端）。
    // 事件码/白名单/去重限频/熔断不改（见 _work/P70/s7/PHASE2-HOOK.md）。
    const available = {
      frame: FRAME_PACK.ok === true,
      live2d: live2dCore.ok === true && (SKIN.ok ? SKIN.live2d.ok === true : true),
      mesh: true,
    };
    const next = nextSkinCandidateAfter(currentActive);
    const nextSkinTarget = next
      ? (next.candidate.frameOk ? 'frame' : (next.candidate.liveOk ? 'live2d' : ''))
      : '';
    // hybrid-no-layer = 两层都已判死：先试跨皮肤链，再退 mesh（不在坏模型/坏包上重建）。
    const plan = runtimeFallback.planRecovery({
      layer: event.layer,
      current,
      available,
      eventCode: event.code,
      nextSkinTarget,
    });
    const target = plan.target;
    const skinChanged = Boolean(plan.crossSkin && next && nextSkinTarget);
    if (skinChanged) {
      applySkinCandidate(next.candidate, REQUESTED_SKIN_ID, `runtime-${event.code || 'failure'}`);
      // P71-S5：pro 槽上下文跟着跨皮肤回退更新（当前必为 pro：flash 失败已在上面先行回退）。
      PRO_CONTEXT = captureSkinContext();
      ACTIVE_CONTEXT = PRO_CONTEXT;
      formCtl.setCurrent(currentForm(), 'skin-fallback');
      const fallback = runtimeFallback.normalizeFallback({
        from: current, to: target, reason: 'skin-fallback', action: event.action || '', code: event.code, at: now,
      }, now);
      if (fallback) {
        runtimeLastFallback = fallback;
        runtimeFallbackCount += 1;
      }
      send('pet:config', { settings: rendererSettingsSnapshot(), model: rendererModel() });
      scheduleRuntimeDiagnostics();
      log(`皮肤回退：${currentActive || '?'} → ${SKIN_RESOLUTION.activeId}（${event.code}），后端 ${target}`);
    }
    if (skinChanged) {
      send('pet:runtime-fallback', { target, from: current, code: event.code, at: now, skinChanged: true });
    } else {
      send('pet:runtime-fallback', { target, from: current, code: event.code, at: now });
    }
    log(`运行回退指令：${current || '?'} → ${target}（${event.code}）`);
  } catch {}
});

// ── P67-S2 R7：反应台词加载 + 短气泡 ─────────────────────────────────────
// 只 import 宿主 lib/pet-lines.js（同一插件的纯逻辑），不新增依赖、不读 token。
function ensureLinePicker() {
  if (linePicker) return Promise.resolve(linePicker);
  if (linePickerBusy) return linePickerBusy;
  if (linePickerError && Date.now() - linePickerFailedAt < 60000) return Promise.resolve(null);
  linePickerBusy = (async () => {
    try {
      const libFile = path.join(HERE, '..', '..', 'lib', 'pet-lines.js');
      const mod = await import(pathToFileURL(libFile).href);
      const raw = readJson(path.join(DATA_DIR, 'lines.json'), null);
      const doc = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : mod.DEFAULT_PET_LINES;
      linePicker = mod.createLinePicker({ doc, seed: (Date.now() ^ process.pid) >>> 0 });
      linePickerError = '';
      log(`反应台词就绪（${raw ? 'data/pet/lines.json' : '内置默认'}；${mod.REACTION_LINE_KEYS.length} 组）`);
      return linePicker;
    } catch (error) {
      linePickerFailedAt = Date.now();
      linePickerError = String(error?.message ?? error).slice(0, 160);
      log(`反应台词加载失败（手势照常，不出气泡）：${linePickerError}`);
      return null;
    } finally {
      linePickerBusy = null;
    }
  })();
  return linePickerBusy;
}

/** 反应短气泡：P68-B2 去壳后跟回复一样按字数 8–20s 自动收；不抢焦点、鼠标穿透（可悬停暂停）。 */
function showReactionBubble(text) {
  if (!text || Date.now() < quietUntil) return false;
  clearBubbleHideTimer();
  const win = beginBubbleView('reply');
  if (!win || win.isDestroyed()) return false;
  lastBubbleReplyText = String(text).slice(0, BUBBLE_LINE_CLIP);
  shellReady(win, () => {
    if (win.isDestroyed()) return;
    const tail = placeBubble() || bubbleTailInfo();
    // 反应短气泡只展示、不接点击：停掉命中轮询并常穿透。
    stopBubbleHitPolling();
    setBubbleIgnore(true);
    try { win.showInactive(); } catch {}
    try { win.moveTop(); } catch {}
    sendTo(win, 'pet:bubble-reply', {
      ok: true, text: String(text).slice(0, BUBBLE_LINE_CLIP), at: Date.now(), reaction: true,
      side: tail.side, tailAnchor: tail.anchor, tailOffset: tail.offset,
    });
  });
  armBubbleHide(bubbleReplyTtlMs(lastBubbleReplyText), 'reaction-auto');
  return true;
}

/** 手势 reaction → 从 pet-lines 挑一句（同一句 30 秒不重复；连点 900ms 内不刷屏）。 */
async function showReactionLine(action) {
  const now = Date.now();
  if (now - lastReactionLineAt < 900) return;
  const picker = await ensureLinePicker();
  if (!picker) return;
  let text = '';
  try {
    text = picker.pick(action, { at: now, name: String((lastPetState && lastPetState.character) || '') });
  } catch {}
  if (!text) return;
  lastReactionLineAt = now;
  lastReactionLine = { action, text: String(text).slice(0, BUBBLE_LINE_CLIP), at: now };
  // P68-B2：刚说过的这句也进 10 分钟去重表，点她推进时不会立刻又冒出来。
  rememberSaidLine(text, now);
  showReactionBubble(text);
  log(`反应台词（${action}）`);
}

// P72-S2：动作图素材在渲染层解码失败（只 kind + id；不信任其它字段）。剪掉该条目重建或回退 pro/旧路径。
ipcMain.on('pet:motion-error', (_event, payload) => {
  if (!payload || typeof payload !== 'object') return;
  motionHandleAssetError(String(payload.kind || '').slice(0, 8), String(payload.id || '').slice(0, 40));
});

// P72 动态时长：渲染层确认（video 自然 ended / cycle 播满整圈）。只收 type + 短 id + visit；到站门由运行时按 wallMs+ended 放行。
ipcMain.on('pet:motion-event', (_event, payload) => {
  if (!payload || typeof payload !== 'object' || !motionIsLive()) return;
  const type = String(payload.type || '');
  const visit = Number.isFinite(Number(payload.visit)) ? Number(payload.visit) : undefined;
  try {
    if (type === 'edge-ended') {
      const edgeId = String(payload.edgeId || '').replace(/[^a-z0-9-]/gi, '').slice(0, 32);
      if (edgeId) {
        const res = motionRuntime.confirmEdgeEnded(edgeId, { visit });
        try { motionTestConfirmLog.push({ type, edgeId, visit, ok: Boolean(res && res.ok), at: Date.now() }); if (motionTestConfirmLog.length > 120) motionTestConfirmLog.shift(); } catch { /* ignore */ }
      }
    } else if (type === 'cycles-done') {
      const poseId = String(payload.poseId || '').replace(/[^a-z0-9-]/gi, '').slice(0, 32);
      if (poseId) {
        const loopId = String(payload.loopId || '').slice(0, 32);
        const res = motionRuntime.confirmCyclesDone(poseId, loopId, { visit });
        try { motionTestConfirmLog.push({ type, poseId, loopId, visit, ok: Boolean(res && res.ok), at: Date.now() }); if (motionTestConfirmLog.length > 120) motionTestConfirmLog.shift(); } catch { /* ignore */ }
      }
    }
  } catch { /* 确认丢一条只会走兜底 grace，不影响播放 */ }
});

ipcMain.on('pet:action', (_event, name, payload) => {
  const action = String(name || '');
  // P66-S5：双击/ Ctrl+单击只开本地功能键，不再转发给宿主（避免 /action 404 噪音）。
  if (action === 'double') { showWrench('double'); return; }
  // P68-S2 R3：右键双击=开关（不再只开）；人形/鲸鱼同一套。
  if (action === 'menu') { applyMenuToggle('menu'); return; }
  // P68-S2 R4：鲸鱼左键双击 → 变回人形。
  if (action === 'form-human') {
    if (petForm === 'whale') restoreHumanForm('whale-double');
    return;
  }
  if (action === 'form-whale') { enterWhaleForm('renderer'); return; }
  // R-FLASHALIVE · C：彻底移除右键单击/双击自动收回电脑权限（P71-S8 旧行为已废弃）。
  // 授权期间右键仍是普通手势/菜单：右键双击=开/关菜单，右键单击=普通反应；不撤权、不 stopMotion、不中止电脑任务。
  // 唯一 UI 收回入口 = 菜单里再次点「电脑权限」图标（menu→computerRevokeLease('menu','menu')）；托盘/页面/设置里的收回入口保留。
  // P68-B2：单击她（任何部位）= 气泡开着就推进下一句、关着就说一句（都走本地台词）。
  // 双击(z->startle)/右键单击(right) 语义不变，仍走原反应台词；部位动画照旧由 renderer 播。
  if (CLICK_ADVANCE_ACTIONS.has(action)) handleCharacterClick(action);
  else if (REACTION_ACTIONS.has(action) || action === 'revoke') void showReactionLine(action);
  // P72-S2：flash 动作图在台上时，触摸反应作为高层意图交给本地图（pat→pat-thanks 等）；无图意图则短暂让位旧动画。
  if (motionIsLive() && motionRuntime.state().form === 'flash' && (REACTION_ACTIONS.has(action) || action === 'right')) { try { motionTouchIntent(action); } catch { /* 回退旧手势动画 */ } }
  // 被点/被摸：先停自动移动，脚落回当前地面；动作本身交给 renderer。
  stopMotion('user-action', { snap: true, sendIdle: false });
  void forwardAction(action, payload);
});

// ── P66-S5：功能键/设置/输入气泡 IPC（窄面；token 不经过 renderer）──────────
ipcMain.on('pet:wrench-open', () => { showMenu({ keyboard: false, reason: 'wrench' }); });
ipcMain.on('pet:menu-close', () => { closeMenu('renderer'); });
ipcMain.on('pet:menu-activity', () => {
  if (!menuOpen) return;
  menuTouchedAt = Date.now();
  if (menuView !== 'ring') return;
});
ipcMain.on('pet:menu-view', (_event, payload) => {
  const view = payload && typeof payload === 'object' ? payload.view : payload;
  if (['ring', 'settings', 'quit', 'permission', 'help'].includes(String(view))) setMenuView(String(view));
});
ipcMain.handle('pet:menu-action', async (_event, id) => {
  if (!menuOpen) return { ok: false, code: 'PET_MENU_CLOSED' };
  menuTouchedAt = Date.now();
  const result = await handleMenuIcon(String(id || ''));
  lastMenuActionResult = { id: String(id || ''), at: Date.now(), ...(result && typeof result === 'object' ? result : {}) };
  return result;
});
ipcMain.handle('pet:menu-save-settings', async (_event, patch) => {
  if (!menuOpen) return { ok: false, code: 'PET_MENU_CLOSED' };
  menuTouchedAt = Date.now();
  return saveHostSettings(patch, 'menu-panel');
});
ipcMain.handle('pet:menu-state-get', () => ({
  settings: settingsSnapshot(), focus: desktopFocus, chat: chatState(), model: modelSummary(), form: formStatusPayload(),
  computer: computerSnapshot(),
}));
ipcMain.on('pet:menu-confirm-quit', () => { app.quit(); });
ipcMain.on('pet:menu-cancel', () => { setMenuView('ring'); });
ipcMain.handle('pet:menu-local', async (_event, payload) => {
  const action = String((payload && payload.action) || payload || '');
  const host = currentHost();
  if (action === 'reset-position') {
    if (!characterWindow || characterWindow.isDestroyed()) return { ok: false };
    closeMenu('reset-position');
    const result = moveToGroundRight('menu-reset');
    rebuildTray();
    return { ok: true, moving: result.ok === true && result.arrived !== true };
  }
  if (action === 'open-settings') {
    closeMenu('open-settings');
    if (!host?.baseUrl) return { ok: false, error: '还没连上宿主' };
    void shell.openExternal(String(host.baseUrl));
    return { ok: true };
  }
  if (action === 'hide') { void hideCharacterFromMenu(); return { ok: true }; }
  // P71-S8：电脑权限菜单页按钮（续期/立即收回/先问确认）。全部走宿主租约服务。
  if (action === 'computer-grant' || action === 'computer-renew') {
    const result = await computerGrantOrRenew(action === 'computer-renew' ? 'renew' : 'grant', 'menu');
    if (!result || result.ok === false) {
      const text = String(result?.error || '电脑权限服务未就绪（重启 DSH 后生效）').slice(0, 140);
      menuToast(text, 'error');
      return { ok: false, code: String(result?.code || 'PET_COMPUTER_NOT_READY') };
    }
    const snap = computerSnapshot();
    menuToast(`已授权 · 剩余 ${snap.countdown}`, 'ok');
    sendMenuState({ computer: computerSnapshot() });
    return { ok: true, active: snap.active === true, remainingMs: snap.remainingMs };
  }
  if (action === 'computer-revoke') {
    const result = await computerRevokeLease('menu', 'menu');
    if (!result || result.ok === false) {
      menuToast(String(result?.error || '收回失败：宿主没应答').slice(0, 120), 'error');
      return { ok: false, code: 'PET_COMPUTER_REVOKE_FAILED' };
    }
    menuToast('电脑权限已收回，已中止当前电脑任务', 'ok');
    sendMenuState({ computer: computerSnapshot() });
    return { ok: true, active: computerStatus.active === true };
  }
  if (action === 'computer-approve' || action === 'computer-deny') {
    const decision = action === 'computer-approve' ? 'allow' : 'deny';
    const result = await computerDecideApproval(decision);
    if (!result || result.ok === false) {
      menuToast(String(result?.error || '现在没有待确认的步骤').slice(0, 120), 'error');
      return { ok: false, code: String(result?.code || 'PET_COMPUTER_NO_ASK') };
    }
    menuToast(decision === 'allow' ? '已允许这一步（只放行一次）' : '已拒绝这一步', 'ok');
    sendMenuState({ computer: computerSnapshot() });
    return { ok: true, decision };
  }
  // P71-S9：电脑任务暂停/继续/取消（取消 = 中止 + 收回授权，与菜单收回同一安全语义；右键不再自动收回）。
  if (action === 'computer-pause' || action === 'computer-resume' || action === 'computer-cancel') {
    const which = action.slice('computer-'.length);
    const result = await computerTaskAction(which, 'menu');
    if (!result || result.ok === false) {
      menuToast(String(result?.error || '电脑任务操作失败：宿主没应答').slice(0, 120), 'error');
      return { ok: false, code: String(result?.code || 'PET_COMPUTER_TASK_FAILED') };
    }
    const label = which === 'pause' ? '电脑任务已暂停' : which === 'resume' ? '电脑任务已继续' : '电脑任务已取消，电脑权限已收回';
    menuToast(label, 'ok');
    sendMenuState({ computer: computerSnapshot() });
    return { ok: true, action: which, active: computerStatus.active === true };
  }
  return { ok: false, code: 'PET_MENU_LOCAL_UNKNOWN' };
});
ipcMain.handle('pet:get-chat-state', () => chatState());
ipcMain.handle('pet:chat-send', async (_event, text) => sendChat(text));
ipcMain.on('pet:chat-open', () => { closeMenu('chat-open'); openChatInput(); });
ipcMain.on('pet:chat-close', () => { hideBubble('renderer'); });
// P68-B1：气泡尺寸窄通道——只收气泡窗自己量出来的卡片尺寸（DIP）。
ipcMain.on('pet:bubble-size', (event, payload) => {
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return;
  if (event.sender !== bubbleWindow.webContents) return;
  handleBubbleSizeReport(payload);
});
// P68-B2：气泡悬停 → 暂停自动收（读字用）；离开后按剩余时间续上。
ipcMain.on('pet:bubble-hover', (event, active) => {
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return;
  if (event.sender !== bubbleWindow.webContents) return;
  if (active === true) pauseBubbleHide();
  else resumeBubbleHide();
});
ipcMain.on('pet:quit', () => app.quit());
ipcMain.on('pet:ready', () => {
  rendererReady = true;
  send('pet:config', { settings: rendererSettingsSnapshot(), state: readState(), phase: lastPetState, model: rendererModel() });
  sendCurrentPhase();
  send('pet:menu-open', menuOpen);
  send('pet:lease-state', computerStatus.active === true);
  // P68-S2：renderer 重新加载/晚订阅也能拿到当前形态。
  send('pet:form', petForm);
});
ipcMain.handle('pet:get-config', () => ({
  settings: rendererSettingsSnapshot(),
  state: readState(),
  form: petForm,
  position: characterWindow && !characterWindow.isDestroyed() ? characterWindow.getBounds() : null,
  phase: lastPetState,
  forceThrough,
  menuOpen,
  leaseActive: computerStatus.active === true,
  computer: computerSnapshot(),
  model: rendererModel(),
}));
ipcMain.handle('pet:open-settings', () => {
  const host = currentHost();
  if (!host?.baseUrl) return { ok: false, error: '还没连上 GENZAI 宿主' };
  void shell.openExternal(String(host.baseUrl));
  return { ok: true };
});

// ── 截图/soak 模式（smoke 用；不参与正常桌面常驻）────────────────────────
// S3：Live2D 的 EyeJelly 物理眨眼要 ~0.5s 才收稳；blink 证据等多等一会，避免截到过渡帧。
// S3.5：逐帧动作在 12fps 下 0.4–0.7s 已进入动作中段（click/scared/done 都是 10s 长片）。
const SCENE_WAIT_MS = {
  idle: 700,
  blink: 650,
  pat: 420,
  poke: 380,
  drag: 420,
  sleep: 420,
  click: 420,
  work: 550,
  scared: 380,
  done: 380,
};

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/** 等 renderer 的逐帧动作变成 expected（one-shot 回 idle 用）；超时返回 ok:false。 */
async function waitFrameAction(expected, timeoutMs) {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (lastFrameReport && lastFrameReport.action === expected) {
      return { ok: true, action: lastFrameReport.action, oneShot: lastFrameReport.oneShot, ms: Date.now() - startedAt };
    }
    await wait(200);
  }
  return {
    ok: false,
    action: lastFrameReport ? lastFrameReport.action : '',
    oneShot: lastFrameReport ? lastFrameReport.oneShot : false,
    ms: Date.now() - startedAt,
  };
}

async function waitRendererReady(maxMs = 8000) {
  const deadline = Date.now() + maxMs;
  while (!rendererReady && Date.now() < deadline) await wait(120);
  return rendererReady;
}

function waitWindowLoaded(win, timeoutMs = 6000) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed()) { resolve(false); return; }
    if (!win.webContents.isLoadingMainFrame()) { resolve(true); return; }
    let timer = null;
    const done = (value) => {
      if (timer) { clearTimeout(timer); timer = null; }
      resolve(value);
    };
    timer = setTimeout(() => done(false), Math.max(500, timeoutMs));
    win.webContents.once('did-finish-load', () => done(true));
  });
}

async function captureShell(win, file) {
  if (!win || win.isDestroyed()) throw new Error('辅助窗不存在');
  const image = await win.capturePage();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image.toPNG());
  const size = image.getSize();
  // P68-S3 R6：菜单/气泡辅助窗也带上四边 alpha 统计——投影被窗边裁掉时这里会亮。
  return { file, width: size.width, height: size.height, bytes: fs.statSync(file).size, edges: edgeAlphaStats(image) };
}

/**
 * hidden smoke 的功能键证据：6 张截图 + 8 个图标各点一次（全部假宿主/假图，不碰真实桌面）。
 * 只由 `--menu-shots-dir=` 触发；正常桌面不会跑。
 */
async function runMenuShots() {
  if (!menuShotsDir) return null;
  const dir = path.resolve(menuShotsDir);
  fs.mkdirSync(dir, { recursive: true });
  const shots = [];
  const icons = [];
  await waitRendererReady();
  // P66-S7：辅助窗按需创建；证据脚本先把三窗建好并等加载，后面截图才不空白。
  await waitWindowLoaded(ensureMenuWindow());
  await waitWindowLoaded(ensureBubbleWindow());
  await waitWindowLoaded(ensureWrenchWindow());
  await refreshHostSettings(true);
  await wait(300);

  const clickIcon = async (id, waitMs = 500) => {
    lastMenuActionResult = null;
    let hit = false;
    try {
      hit = await menuWindow.webContents.executeJavaScript(
        `(() => { const b = document.querySelector('[data-icon="${String(id).replace(/[^a-z-]/g, '')}"]'); if (!b) return false; b.click(); return true; })()`,
        true,
      );
    } catch {}
    await wait(waitMs);
    return { id, hit: hit === true, result: lastMenuActionResult };
  };
  const ensureMenu = async () => {
    if (!menuOpen) showMenu({ keyboard: false, reason: 'menu-shots' });
    await waitWindowLoaded(menuWindow);
    if (menuView !== 'ring') setMenuView('ring');
    await wait(260);
  };

  // 0) 扳手（双击后出现的小圆钮；不算在 6 张主证据里）
  showWrench('menu-shots');
  await waitWindowLoaded(wrenchWindow);
  await wait(320);
  const wrenchShot = await captureShell(wrenchWindow, path.join(dir, 'menu-wrench.png'));
  hideWrench('menu-shots');
  await wait(160);

  // 1) 图标环
  await ensureMenu();
  await wait(360);
  shots.push({ name: 'menu-ring', ...(await captureShell(menuWindow, path.join(dir, 'menu-ring.png'))) });

  // 2) 设置面板（真实点图标，走 IPC → 主进程 → 渲染）
  const settingsClick = await clickIcon('settings', 420);
  icons.push(settingsClick);
  shots.push({ name: 'menu-settings', ...(await captureShell(menuWindow, path.join(dir, 'menu-settings.png'))) });

  // 2b) P68-S3 R6：设置面板滚到底 + 灰入口「电脑权限（P69）」说明页。
  //     只截图，不改任何设置；滚回顶部后继续后面的图标流程。
  try {
    await menuWindow.webContents.executeJavaScript(
      `(() => { const b = document.querySelector('.mn-body'); if (!b) return -1; b.scrollTop = b.scrollHeight; return b.scrollTop; })()`,
      true,
    );
    await wait(200);
  } catch {}
  shots.push({ name: 'menu-settings-bottom', ...(await captureShell(menuWindow, path.join(dir, 'menu-settings-bottom.png'))) });
  setMenuView('help');
  await wait(260);
  shots.push({ name: 'menu-permission', ...(await captureShell(menuWindow, path.join(dir, 'menu-permission.png'))) });
  setMenuView('ring');
  await wait(220);

  // 3) 输入气泡
  const talkClick = await clickIcon('talk', 480);
  icons.push(talkClick);
  await wait(200);
  shots.push({ name: 'menu-input', ...(await captureShell(bubbleWindow, path.join(dir, 'menu-input.png'))) });

  // 4) 回复气泡（真走 sendChat → 假宿主 /pet-api/chat）
  const chat = await sendChat('你好呀，今天也要开心 😊');
  await wait(650);
  shots.push({ name: 'menu-reply', ...(await captureShell(bubbleWindow, path.join(dir, 'menu-reply.png'))) });
  hideBubble('menu-shot');

  // 5) 专注态
  await ensureMenu();
  const focusClick = await clickIcon('focus', 700);
  icons.push(focusClick);
  shots.push({ name: 'menu-focus', ...(await captureShell(menuWindow, path.join(dir, 'menu-focus.png'))) });

  // 6) 隐藏态（P68-S2：点隐藏先显示提示，再变成桌面小鲸鱼；证据只截提示那一刻）
  const hideClick = await clickIcon('hide', 320);
  icons.push(hideClick);
  shots.push({ name: 'menu-hidden', ...(await captureShell(menuWindow, path.join(dir, 'menu-hidden.png'))) });
  await wait(1100);
  // 后续地面/移动自检要按人形跑：证据跑完直接变回人形（正常桌面由主人双击鲸鱼）。
  if (petForm === 'whale') restoreHumanForm('menu-shots');
  userHidden = false;
  hiddenByFullscreen = false;
  if (characterWindow && !characterWindow.isDestroyed()) characterWindow.showInactive();

  // 剩余 4 个图标各点一次：相机/看屏/换装/退出
  await ensureMenu();
  const cameraClick = await clickIcon('camera', CAPTURE_FIXTURE ? 1600 : 400);
  icons.push({ ...cameraClick, result: cameraClick.result || { ok: false, code: CAPTURE_FIXTURE ? 'MENU_CAMERA_FAILED' : 'MENU_CAMERA_SKIPPED' } });
  const screenClick = await clickIcon('screen', 800);
  icons.push(screenClick);
  await ensureMenu();
  const outfitClick = await clickIcon('outfit', 450);
  icons.push(outfitClick);
  const quitClick = await clickIcon('quit', 450);
  icons.push(quitClick);
  setMenuView('ring');
  closeMenu('menu-shots');
  // “专注”图标会真的打开 DND；证据跑完关回去，否则紧随其后的地面/移动自检会被 focus 互锁挡住。
  const focusWasOn = desktopFocus === true;
  if (focusWasOn) await toggleMenuFocus();
  await wait(300);

  const byId = Object.fromEntries(icons.map((item) => [item.id, item]));
  const expected = menuCore.ICONS.map((item) => item.id);
  const allClicked = expected.every((id) => byId[id] && byId[id].hit === true);
  return {
    ok: shots.length === 8 && allClicked && wrenchShot.bytes > 1000,
    shots,
    wrench: wrenchShot,
    icons: expected.map((id) => ({
      id,
      hit: byId[id]?.hit === true,
      ok: byId[id]?.result ? byId[id].result.ok !== false : null,
      action: byId[id]?.result?.action || '',
      code: byId[id]?.result?.code || '',
      maskedCount: Number(byId[id]?.result?.maskedCount) || 0,
    })),
    chat: { ok: chat?.ok === true, text: chat?.text || '', code: chat?.code || '' },
    focus: focusWasOn,
    hidden: !characterWindow || characterWindow.isDestroyed() ? true : userHidden !== true,
    mousePermission: menuCore.MOUSE_PERMISSION,
    menuFocusable: menuWindow && !menuWindow.isDestroyed() ? menuWindow.isFocusable() : null,
    menuView,
    chatHistory: chatHistory.length,
  };
}

/**
 * P68-S1：窗口四边 1px 环的 alpha/颜色统计（capturePage 位图 = BGRA，alpha 在第 4 字节）。
 * 用来回答「窗口周围一圈方形灰边/雾边」到底在不在页面像素里：
 *   - 四边 alphaMax=0 → 页面本身是透明的，灰边只可能来自合成器/DWM 层的窗口装饰；
 *   - 某边 lit>0 / alpha 半透明 → 画布合成（预乘）或 DPI 取整把边缘带出来了。
 * 上下边含角，左右边去掉角（角不重复计数，但四边合起来覆盖整圈）。
 */
function edgeAlphaStats(image) {
  try {
    const size = image.getSize();
    const width = Number(size.width) || 0;
    const height = Number(size.height) || 0;
    const bitmap = image.toBitmap();
    if (!width || !height || bitmap.length < width * height * 4) return null;
    const ranges = {
      top: { x0: 0, x1: width - 1, y0: 0, y1: 0 },
      bottom: { x0: 0, x1: width - 1, y0: height - 1, y1: height - 1 },
      left: { x0: 0, x1: 0, y0: 1, y1: Math.max(1, height - 2) },
      right: { x0: width - 1, x1: width - 1, y0: 1, y1: Math.max(1, height - 2) },
    };
    const edges = { width, height };
    for (const [name, range] of Object.entries(ranges)) {
      let count = 0;
      let alphaMax = 0;
      let alphaSum = 0;
      let lit = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let y = range.y0; y <= range.y1; y += 1) {
        for (let x = range.x0; x <= range.x1; x += 1) {
          const offset = (y * width + x) * 4;
          const alpha = bitmap[offset + 3];
          count += 1;
          alphaSum += alpha;
          if (alpha > alphaMax) alphaMax = alpha;
          if (alpha > 0) {
            lit += 1;
            b += bitmap[offset];
            g += bitmap[offset + 1];
            r += bitmap[offset + 2];
          }
        }
      }
      edges[name] = {
        count,
        alphaMax,
        alphaMean: count ? Number((alphaSum / count).toFixed(2)) : 0,
        lit,
        rgb: lit ? [Math.round(r / lit), Math.round(g / lit), Math.round(b / lit)] : [0, 0, 0],
      };
    }
    return edges;
  } catch {
    return null;
  }
}

async function captureTo(file) {
  if (!characterWindow || characterWindow.isDestroyed()) throw new Error('角色窗不存在');
  const image = await characterWindow.capturePage();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image.toPNG());
  const size = image.getSize();
  let transparentRatio = 0;
  try {
    const bitmap = image.toBitmap();
    let clear = 0;
    for (let index = 3; index < bitmap.length; index += 4) if (bitmap[index] === 0) clear += 1;
    transparentRatio = bitmap.length ? clear / (bitmap.length / 4) : 0;
  } catch {}
  const edges = edgeAlphaStats(image);
  return {
    file,
    width: size.width,
    height: size.height,
    bytes: fs.statSync(file).size,
    transparentRatio: Number(transparentRatio.toFixed(3)),
    edges,
  };
}

function sampling() {
  let cpu = 0;
  let memKB = 0;
  let mainKB = 0;
  let rendererKB = 0;
  let gpuKB = 0;
  let processCount = 0;
  let contentSize = [0, 0];
  try {
    const metrics = app.getAppMetrics();
    processCount = metrics.length;
    for (const metric of metrics) {
      const privateKB = Number(metric.memory?.privateBytes) || Number(metric.memory?.workingSetSize) || 0;
      cpu += Number(metric.cpu?.percentCPUUsage) || 0;
      memKB += privateKB;
      if (metric.type === 'Browser') mainKB += privateKB;
      else if (metric.type === 'Tab') rendererKB += privateKB;
      else if (metric.type === 'GPU') gpuKB += privateKB;
    }
  } catch {}
  try { contentSize = characterWindow?.getContentSize?.() || [0, 0]; } catch {}
  // P70-S7：soak 还看“窗口数/进程数/隐藏态”，防止偷偷多开一只或窗口没真正隐藏。
  let windowCount = 0;
  let visibleWindowCount = 0;
  let characterVisible = false;
  try {
    const windows = BrowserWindow.getAllWindows();
    windowCount = windows.length;
    visibleWindowCount = windows.filter((win) => !win.isDestroyed() && win.isVisible()).length;
    characterVisible = Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible());
  } catch {}
  return {
    cpu: Number(cpu.toFixed(2)),
    // P70-S7：全进程私有内存峰值 = memTotalMB（S1 口径的“主进程私有”仍是 memMB，分开记）。
    memMB: Number((mainKB / 1024).toFixed(1)),
    memTotalMB: Number((memKB / 1024).toFixed(1)),
    rendererMB: Number((rendererKB / 1024).toFixed(1)),
    gpuMB: Number((gpuKB / 1024).toFixed(1)),
    processCount,
    windowCount,
    visibleWindowCount,
    characterVisible,
    characterHidden: windowCount > 0 && characterVisible === false,
    contentSize,
  };
}

/**
 * 窗口护栏自检：外力把窗口拉到 1676×1921 后必须回到 300×340。
 * 只在 smoke/soak 测试模式跑，正常桌面不碰。
 */
async function windowSelfTest() {
  if (!SHOT_DIR || !characterWindow || characterWindow.isDestroyed()) return null;
  // P71-S5：护栏目标 = 当前形态 × 大小（默认 pro 0.9 = 270×306；由 renderer 实际取景验尺寸）。
  const guarded = targetWindowSize();
  const snapshot = () => ({
    bounds: characterWindow.getBounds(),
    contentSize: characterWindow.getContentSize(),
    size: characterWindow.getSize(),
  });
  const before = snapshot();
  try {
    characterWindow.setBounds({ x: before.bounds.x, y: before.bounds.y, width: 1676, height: 1921 });
  } catch {}
  await wait(700);
  const after = snapshot();
  const guard = {
    forced: { width: 1676, height: 1921 },
    before,
    after,
    expected: { width: guarded.width, height: guarded.height },
    ok: Math.abs(after.contentSize[0] - guarded.width) <= WINDOW_SIZE_TOLERANCE
      && Math.abs(after.contentSize[1] - guarded.height) <= WINDOW_SIZE_TOLERANCE,
  };
  // 回归：Windows 内容区 1–4px 取整（真机见过 303×343/304×344）不能被当成外力反复回拉。
  // 允许它在容差内停住；随后恢复 300×340，避免影响后续截图。
  try {
    characterWindow.setBounds({ x: before.bounds.x, y: before.bounds.y, width: 304, height: 344 });
    await wait(300);
    const rounded = snapshot();
    guard.tolerance = {
      forced: { width: 304, height: 344 },
      after: rounded,
      ok: Math.abs(rounded.contentSize[0] - guarded.width) <= WINDOW_SIZE_TOLERANCE
        && Math.abs(rounded.contentSize[1] - guarded.height) <= WINDOW_SIZE_TOLERANCE,
    };
    characterWindow.setContentSize(guarded.width, guarded.height);
    await wait(300);
  } catch {}
  try {
    const shot = await captureTo(path.join(SHOT_DIR, 'face-resize-guard.png'));
    guard.file = shot.file;
    guard.bytes = shot.bytes;
    guard.width = shot.width;
    guard.height = shot.height;
  } catch {}
  return guard;
}

async function runSingleShot() {
  await waitRendererReady();
  await wait(500);
  const shot = await captureTo(SHOT_FILE);
  // P68-S1：边缘取证要看「窗口 DIP / 内容区 DIP / 页面 CSS 视口 / 截图物理像素」四套数，
  // 否则分不清 300×340 与 302×342 是窗口取整还是 capturePage 的 DPR 放大。
  let viewport = null;
  try {
    viewport = await characterWindow.webContents.executeJavaScript(
      '({ innerWidth, innerHeight, dpr: devicePixelRatio, dark: matchMedia("(prefers-color-scheme: dark)").matches })', true,
    );
  } catch {}
  // P68-S2：单张截图模式也报形态/鲸鱼状态（“隐藏态重启仍是鲸鱼”的烟测第二段用）。
  const whaleState = await readWhaleRendererState();
  let whaleHit = null;
  if (petForm === 'whale') {
    const size = contentSizeNow();
    const box = whaleRender.whaleBounds(size.width, size.height);
    whaleHit = {
      point: { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) },
      center: hitTestCharacter(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)),
      corner: hitTestCharacter(3, 3),
    };
  }
  console.log(`PET_SMOKE_JSON ${JSON.stringify({
    ok: true, ...shot, rendererReady, phase: lastPetState.phase,
    backend: rendererBackend || lastRendererStats?.backend || '',
    form: petForm,
    lastStartupWhale,
    whaleState,
    whaleHit,
    bounds: characterWindow.getBounds(), contentSize: characterWindow.getContentSize(),
    viewport, rendererStats: lastRendererStats,
  })}`);
}

async function waitUntil(predicate, timeoutMs = 6000, stepMs = 100) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await wait(stepMs);
  }
  return predicate();
}

// ── R4：地面/移动自检（hidden smoke；假屏放在离屏坐标，不占用户桌面）──────────
// 用真实的 BrowserWindow.setPosition/getContentBounds 验证：脚底 = 地面 ±2px、
// startMotionTo 走到点发 idle、拖拽/菜单/全屏/锁屏打断后 settleToGround 不留在半空。
const GROUND_SCENES = new Set(['ground', 'autohide', 'windowtop', 'dpr1', 'dpr15', 'dpr2', 'multiscreen']);
const GROUND_ORIGIN = { x: -5000, y: -5000 };
const GROUND_FEET = 312;

function testDisplay(id, width, height, taskbarHeight, scaleFactor, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const bounds = {
    x: opts.x != null ? opts.x : GROUND_ORIGIN.x,
    y: opts.y != null ? opts.y : GROUND_ORIGIN.y,
    width, height,
  };
  const workArea = opts.autoHide
    ? { ...bounds }
    : { x: bounds.x, y: bounds.y, width, height: Math.max(1, height - taskbarHeight) };
  return { id, scaleFactor, bounds, workArea, primary: opts.primary === true };
}

function groundFixtureFor(name) {
  const main = testDisplay('test-main', 1463, 915, 48, 1.75, { primary: true });
  const left = testDisplay('test-left', 1280, 800, 40, 1.5, { x: GROUND_ORIGIN.x - 1280, primary: false });
  if (name === 'autohide') {
    return { displays: [testDisplay('test-autohide', 1463, 915, 48, 1.5, { autoHide: true, primary: true })], mode: 'taskbar', windowX: GROUND_ORIGIN.x + 500 };
  }
  if (name === 'windowtop') {
    return {
      displays: [main], mode: 'windowtop', windowX: GROUND_ORIGIN.x + 500,
      foreground: {
        ok: true, hwnd: 1234, pid: 4242, process: 'notepad', fullscreen: false,
        rect: { x: GROUND_ORIGIN.x + 200, y: GROUND_ORIGIN.y + 120, w: 1200, h: 800 },
      },
    };
  }
  if (name === 'dpr1' || name === 'dpr15' || name === 'dpr2') {
    const scaleFactor = name === 'dpr1' ? 1 : name === 'dpr15' ? 1.5 : 2;
    return { displays: [testDisplay(`test-${name}`, 1280, 800, 40, scaleFactor, { primary: true })], mode: 'taskbar', windowX: GROUND_ORIGIN.x + 700 };
  }
  if (name === 'multiscreen') {
    return { displays: [main, left], mode: 'taskbar', displayId: left.id, windowX: left.bounds.x + 400 };
  }
  return { displays: [main], mode: 'taskbar', windowX: GROUND_ORIGIN.x + 500 };
}

function activateGroundFixture(displays) {
  groundOverrideDisplays = displays;
  groundOverridePrimaryId = displays.find((display) => display.primary)?.id || displays[0].id;
}

async function walkStateNow() {
  try {
    return await characterWindow.webContents.executeJavaScript(
      'window.PetWalkState ? window.PetWalkState() : null', true,
    );
  } catch {
    return null;
  }
}

async function runGroundScene(name) {
  const fixture = groundFixtureFor(name);
  activateGroundFixture(fixture.displays);
  send('pet:scene', 'idle');
  const content = contentSizeNow();
  const feetOffset = ground.resolveFeetOffset({
    manifest: FRAME_PACK.ok ? FRAME_PACK.manifest : null,
    mask: hitMask, maskSize: 256, contentHeight: content.height,
  }).feetOffset;
  const target = ground.resolveGround({
    displays: fixture.displays,
    primaryId: groundOverridePrimaryId,
    foreground: fixture.foreground || null,
    mode: fixture.mode,
    feetOffset,
    windowSize: content,
    windowX: fixture.windowX,
    displayId: fixture.displayId,
    ownPid: process.pid,
    ownTitles: ['GENZAI 桌宠'],
  });
  applyContentPosition(target.x, target.y);
  await wait(180);
  const bounds = contentBoundsNow();
  const feetError = bounds ? Math.abs(bounds.y + feetOffset - target.groundY) : 9999;
  const file = path.join(SHOT_DIR, `face-${name}.png`);
  const shot = await captureTo(file);
  return {
    name,
    ...shot,
    ground: {
      kind: target.kind,
      displayId: target.displayId,
      scaleFactor: target.scaleFactor,
      groundY: target.groundY,
      targetX: target.x,
      targetY: target.y,
      contentX: bounds ? bounds.x : null,
      contentY: bounds ? bounds.y : null,
      feetOffset,
      feetError,
      segment: target.segment,
    },
  };
}

async function runGroundMotionTest() {
  const fixture = groundFixtureFor('ground');
  activateGroundFixture(fixture.displays);
  // 先把测试窗拉回当前形态×大小（默认 pro 是 270×306），清掉 windowSelfTest 留下的待处理 resize。
  try {
    const want = targetWindowSize();
    characterWindow.setContentSize(want.width, want.height);
  } catch {}
  await wait(300);
  lastSizeCheckAt = Date.now();
  sizeGuardAttempts = 0;
  sizeGuardUntil = 0;
  const contentStart = contentSizeNow();
  const feetNow = () => ground.resolveFeetOffset({
    manifest: FRAME_PACK.ok ? FRAME_PACK.manifest : null,
    mask: hitMask, maskSize: 256, contentHeight: contentSizeNow().height,
  }).feetOffset;
  const content = contentSizeNow();
  const feetOffset = ground.resolveFeetOffset({
    manifest: FRAME_PACK.ok ? FRAME_PACK.manifest : null,
    mask: hitMask, maskSize: 256, contentHeight: content.height,
  }).feetOffset;
  const makeTarget = (windowX, feet = feetOffset) => ground.resolveGround({
    displays: fixture.displays,
    primaryId: groundOverridePrimaryId,
    mode: 'taskbar',
    feetOffset: feet,
    windowSize: contentSizeNow(),
    windowX,
    ownPid: process.pid,
    ownTitles: ['GENZAI 桌宠'],
  });
  const startGround = makeTarget(GROUND_ORIGIN.x + 100);
  applyContentPosition(startGround.x, startGround.y);
  await wait(150);

  // 1) 真正驱动一次 startMotionTo 走到点。
  const targetGround = makeTarget(GROUND_ORIGIN.x + 420);
  const started = startMotionTo({ target: targetGround, action: 'walk', reason: 'selftest-walk', speed: 220 });
  await wait(260);
  const midWalk = await walkStateNow();
  const midBounds = contentBoundsNow();
  const midContent = contentSizeNow();
  const arrived = await waitUntil(() => motion === null, 8000);
  const endBounds = contentBoundsNow();
  const endWalk = await walkStateNow();
  const endFeet = feetNow();
  const movedFeetError = endBounds ? Math.abs(endBounds.y + endFeet - targetGround.groundY) : 9999;
  const movedXError = endBounds ? Math.abs(endBounds.x - targetGround.x) : 9999;
  const motionResult = {
    ok: started.ok === true && arrived && movedFeetError <= 2 && movedXError <= 2 && endWalk && endWalk.walking === false,
    started: started.ok === true,
    arrived,
    targetX: targetGround.x,
    targetGroundY: targetGround.groundY,
    endX: endBounds ? endBounds.x : null,
    endY: endBounds ? endBounds.y : null,
    feetError: movedFeetError,
    xError: movedXError,
    midWalking: midWalk ? midWalk.walking === true : false,
    midTransform: midWalk ? midWalk.transform : '',
    endWalking: endWalk ? endWalk.walking === true : null,
    durationMs: started.motion ? started.motion.durationMs : 0,
    midBounds,
    contentSizeStart: contentStart,
    contentSizeMid: midContent,
    contentSizeEnd: contentSizeNow(),
    feetOffsetEnd: endFeet,
  };

  // 2) 互锁：走动中拖拽 → 松手落地；菜单/全屏/锁屏用 moveTick 真实打断并 settleToGround。
  const interrupted = {};
  const startClimb = () => {
    const feet = feetNow();
    const climbGround = makeTarget(GROUND_ORIGIN.x + 500, feet);
    applyContentPosition(climbGround.x, climbGround.y);
    const topGround = ground.resolveGround({
      displays: fixture.displays,
      primaryId: groundOverridePrimaryId,
      foreground: { ok: true, pid: 99, rect: { x: GROUND_ORIGIN.x + 200, y: GROUND_ORIGIN.y + 120, w: 1200, h: 800 } },
      mode: 'windowtop',
      feetOffset: feet,
      windowSize: contentSizeNow(),
      windowX: climbGround.x,
      ownPid: process.pid,
      ownTitles: ['GENZAI 桌宠'],
    });
    return startMotionTo({ target: topGround, action: 'climb', reason: 'selftest-interrupt', speed: 60 });
  };

  // 2a) 拖拽：开始拖 → 松手 finishDrag 应落回地面。
  startClimb();
  await wait(220);
  dragging = true;
  const dragStartResult = stopMotion('selftest-drag', { snap: false, sendIdle: false });
  finishDrag('selftest-drag');
  await wait(120);
  const dragBounds = contentBoundsNow();
  const dragFeet = feetNow();
  const dragGround = makeTarget(dragBounds ? dragBounds.x : GROUND_ORIGIN.x, dragFeet);
  interrupted.drag = {
    ok: dragStartResult === true && motion === null && dragBounds && Math.abs(dragBounds.y + dragFeet - dragGround.groundY) <= 2,
    feetError: dragBounds ? Math.abs(dragBounds.y + dragFeet - dragGround.groundY) : 9999,
    feetOffset: dragFeet,
    contentSize: contentSizeNow(),
    bounds: dragBounds,
    expectedY: dragGround.y,
  };

  // 2b) 菜单/全屏/锁屏/专注/安静：moveTick 看到互锁后停并回地面。
  const blockers = [
    ['menu', () => { menuOpen = true; }, () => { menuOpen = false; }],
    ['fullscreen', () => { desktopFullscreen = true; }, () => { desktopFullscreen = false; }],
    ['lock', () => { desktopLocked = true; }, () => { desktopLocked = false; }],
    ['focus', () => { desktopFocus = true; }, () => { desktopFocus = false; }],
    ['quiet', () => { quietUntil = Date.now() + 60000; }, () => { quietUntil = 0; }],
  ];
  for (const [label, apply, reset] of blockers) {
    startClimb();
    await wait(220);
    apply();
    moveTick();
    reset();
    await wait(100);
    const b = contentBoundsNow();
    const feet = feetNow();
    const groundNow = makeTarget(b ? b.x : GROUND_ORIGIN.x, feet);
    const feetError = b ? Math.abs(b.y + feet - groundNow.groundY) : 9999;
    interrupted[label] = {
      ok: motion === null && feetError <= 2,
      feetError,
      reason: movementBlockedReason(),
      feetOffset: feet,
      contentSize: contentSizeNow(),
      bounds: b,
      expectedY: groundNow.y,
    };
  }

  // 3) 隐藏/离屏/只一只可见桌宠。
  const visibleWindows = BrowserWindow.getAllWindows().filter((win) => !win.isDestroyed() && win.isVisible());
  const visiblePets = visibleWindows.filter((win) => {
    try { return String(win.getTitle() || '') === 'GENZAI 桌宠'; } catch { return false; }
  }).length;
  const previousHidden = userHidden;
  userHidden = true;
  const hiddenBlocked = movementBlockedReason();
  userHidden = previousHidden;
  const offscreen = !isWindowOnScreen();
  const visible = characterWindow.isVisible();

  // 4) reduced-motion：走路时 transform 应为空（停 bob）；正常应为非空。
  let reducedMotion = false;
  let reducedWalkTransform = '';
  try {
    reducedMotion = await characterWindow.webContents.executeJavaScript(
      "window.matchMedia('(prefers-reduced-motion: reduce)').matches === true", true,
    );
  } catch {}
  startClimb();
  await wait(260);
  const reducedState = await walkStateNow();
  reducedWalkTransform = reducedState ? reducedState.transform : '';
  stopMotion('selftest-reduced', { snap: true, sendIdle: true });
  await wait(100);

  const body = {
    ok: motionResult.ok
      && Object.values(interrupted).every((item) => item.ok === true)
      && visiblePets === 1 && offscreen === true && hiddenBlocked !== '',
    motion: motionResult,
    interrupted,
    visiblePets,
    visibleWindows: visibleWindows.length,
    offscreen,
    visible,
    hiddenBlocked,
    reducedMotion,
    reducedWalkTransform,
    reducedWalkOk: reducedMotion ? reducedWalkTransform === '' : reducedWalkTransform !== '',
  };

  // 自检完把窗口放回离屏原点，恢复正常屏解析。
  applyContentPosition(-32000, -32000);
  groundOverrideDisplays = null;
  groundOverridePrimaryId = '';
  send('pet:scene', 'idle');
  await wait(100);
  return body;
}

// ── P67-S2 R6/R9：离屏手势场景（hidden smoke；假宿主 + 合成鼠标事件）──────────
// 用 webContents.sendInputEvent 真实打进 renderer 的 mousedown/mouseup/wheel，
// 断言 window.PetGestureState() 的反应；窗口始终在离屏虚拟屏，不碰用户桌面。
const TOUCH_SCENES = new Set([
  'pat', 'poke', 'face', 'feet', 'tail', 'menu',
  'left-double', 'right-double', 'long', 'multi', 'wheel', 'gaze', 'startle',
]);
// P68-S7：待机 5 方向截图（smoke --gaze-variants）；坐标是内容区归一化光标位置。
const GAZE_SCENES = Object.freeze({
  'gaze-front': { x: 0.5, y: 0.5 },
  'gaze-left': { x: 0.02, y: 0.5 },
  'gaze-right': { x: 0.98, y: 0.5 },
  'gaze-up': { x: 0.5, y: 0.02 },
  'gaze-down': { x: 0.5, y: 0.98 },
});
const TOUCH_POINTS = Object.freeze({
  head: [0.5, 0.35], face: [0.5, 0.5], body: [0.5, 0.72], tail: [0.82, 0.66], feet: [0.5, 0.9],
});

/**
 * 选一个“既在部位矩形里、又在 alpha 掩膜上”的点给合成鼠标用（兜底）。
 * 首选 async 的 pickTouchPoint()，让 renderer 用自己的掩膜+regionAt 找点，避免边缘误判。
 */
function touchPoint(region) {
  const size = contentSizeNow();
  const parts = FRAME_PACK.ok && FRAME_PACK.manifest && FRAME_PACK.manifest.hit
    && Array.isArray(FRAME_PACK.manifest.hit.parts)
    ? FRAME_PACK.manifest.hit.parts
    : null;
  const part = Array.isArray(parts) ? parts.find((item) => item && item.id === region) : null;
  if (part && hitMask && Number(part.w) > 0 && Number(part.h) > 0) {
    const x0 = Number(part.x);
    const y0 = Number(part.y);
    const w = Number(part.w);
    const h = Number(part.h);
    for (let gy = y0 + 0.2 * h; gy < y0 + 0.8 * h; gy += 0.01) {
      for (let gx = x0 + 0.2 * w; gx < x0 + 0.8 * w; gx += 0.01) {
        const px = Math.max(2, Math.min(size.width - 3, Math.round(gx * size.width)));
        const py = Math.max(2, Math.min(size.height - 3, Math.round(gy * size.height)));
        if (hitTestCharacter(px, py)) return { x: px, y: py };
      }
    }
  }
  const [nx, ny] = TOUCH_POINTS[region] || TOUCH_POINTS.body;
  return {
    x: Math.max(2, Math.min(size.width - 3, Math.round(nx * size.width))),
    y: Math.max(2, Math.min(size.height - 3, Math.round(ny * size.height))),
  };
}

/** 让 renderer 在部位里找“掩膜命中且 regionAt 一致”的点；找不到再走 touchPoint。 */
async function pickTouchPoint(region) {
  try {
    const picked = await characterWindow.webContents.executeJavaScript(
      `window.PetPickPoint ? window.PetPickPoint(${JSON.stringify(String(region))}) : null`, true,
    );
    if (picked && Number.isFinite(Number(picked.x)) && Number.isFinite(Number(picked.y))) {
      const size = contentSizeNow();
      return {
        x: Math.max(2, Math.min(size.width - 3, Math.round(Number(picked.x)))),
        y: Math.max(2, Math.min(size.height - 3, Math.round(Number(picked.y)))),
      };
    }
  } catch {}
  return touchPoint(region);
}

function sendMouseEvent(type, point, button = 'left', extra = {}) {
  try {
    characterWindow.webContents.sendInputEvent({
      type, x: point.x, y: point.y, button, clickCount: 1, ...extra,
    });
  } catch {}
}

async function sendMouseClick(point, button = 'left') {
  sendMouseEvent('mouseDown', point, button);
  await wait(40);
  sendMouseEvent('mouseUp', point, button);
}

async function readGestureState() {
  try {
    return await characterWindow.webContents.executeJavaScript(
      'window.PetGestureState ? window.PetGestureState() : null', true,
    );
  } catch {
    return null;
  }
}

async function readGazeState() {
  try {
    return await characterWindow.webContents.executeJavaScript(
      'window.PetGazeState ? window.PetGazeState() : null', true,
    );
  } catch {
    return null;
  }
}

/**
 * P68-S7：把光标放到指定方位（内容区归一化），等防抖 80ms + 120ms 淡化后截图。
 * 只发已有 pet:cursor 通道，不新造 IPC；截图仍走角色窗 capturePage。
 */
async function runGazeScene(name) {
  send('pet:scene', 'idle');
  await wait(300);
  const point = GAZE_SCENES[name];
  const at = Date.now();
  send('pet:cursor', { x: point.x, y: point.y, inside: false, active: true, at });
  await wait(130);
  send('pet:cursor', { x: point.x, y: point.y, inside: false, active: true, at: at + 130 });
  await wait(560);
  const file = path.join(SHOT_DIR, `face-${name}.png`);
  const captured = await captureTo(file);
  const gaze = await readGazeState();
  // 截完把光标收回中心，避免下一场景从斜角开始。
  send('pet:cursor', { x: 0.5, y: 0.5, inside: false, active: true, at: Date.now() });
  await wait(140);
  return { name, ...captured, gaze, variant: gaze && gaze.variant ? gaze.variant : '' };
}

async function runTouchScene(name) {  send('pet:scene', 'idle');
  await wait(180);
  // 手势场景之间至少隔 1.05 秒，清掉上一场景的“连点 ≥3/1s”窗口，保证每场只验自己的手势。
  if (name !== 'menu' && name !== 'gaze' && name !== 'startle') await wait(1050);
  let touch = {};
  if (name === 'menu') {
    showMenu({ keyboard: false, reason: 'scene-menu' });
    await waitWindowLoaded(menuWindow);
    await wait(320);
    const menuShot = menuWindow && !menuWindow.isDestroyed()
      ? await captureShell(menuWindow, path.join(SHOT_DIR, 'touch-menu.png'))
      : null;
    touch = {
      menuOpen,
      icons: menuCore.ICONS.length,
      mousePermission: menuCore.MOUSE_PERMISSION.enabled === false,
      focusable: Boolean(menuWindow && !menuWindow.isDestroyed() && menuWindow.isFocusable()),
      menuShot,
    };
    closeMenu('scene-menu');
    await wait(120);
  } else if (name === 'gaze' || name === 'startle') {
    const at = Date.now();
    if (name === 'gaze') {
      send('pet:cursor', { x: 1.62, y: 0.18, inside: false, active: true, at });
      await wait(260);
    } else {
      // P67-S2 真机调参后：必须“快速朝她逼近且够近”才吓；从远处左侧快速扫到身边。
      send('pet:cursor', { x: 3.0, y: 0.5, inside: false, active: true, at });
      await wait(110);
      send('pet:cursor', { x: 0.62, y: 0.5, inside: true, active: true, at: at + 110 });
      await wait(300);
    }
    touch = { gaze: await readGazeState(), gesture: await readGestureState() };
    if (name === 'startle') {
      // P71-S12：回归主人反馈①（修复 6e0c24bd）——鼠标快划吓一跳后，不点任何地方也要在
      // 反应计时（700ms）到期后自动回位。这里只等待、不发送任何点击/光标事件，再读一次
      // renderer 的真实 transform；若还残留 translateY(-…) 就说明过了 1 秒仍悬空。
      const waitStartedAt = Date.now();
      await wait(1200);
      const gazeAfter = await readGazeState();
      const gestureAfter = await readGestureState();
      touch.gazeAfter = gazeAfter;
      touch.startleReturn = {
        waitedMs: Date.now() - waitStartedAt,
        triggered: Number(touch.gaze?.startleAt) > 0 && /translateY\(-\d/.test(String(touch.gaze?.transform || '')),
        returned: !/translateY\(-\d/.test(String(gazeAfter?.transform || '')),
        transformAfter: String(gazeAfter?.transform || ''),
        startleAtAfter: Number(gazeAfter?.startleAt) || 0,
        lastReactionAfter: String(gestureAfter?.last?.reaction || ''),
      };
    }
  } else if (name === 'right-double') {
    const point = await pickTouchPoint('body');
    await sendMouseClick(point, 'right');
    await wait(150);
    await sendMouseClick(point, 'right');
    await wait(320);
    const openedOnce = menuOpen;
    // P68-S2 R3：同一手势再点一次 = 关（先等过 gate 的 700ms 冷却）。
    await wait(780);
    await sendMouseClick(point, 'right');
    await wait(150);
    await sendMouseClick(point, 'right');
    await wait(420);
    const closedByToggle = menuOpen === false;
    touch = { menuOpen: openedOnce, closedByToggle, gesture: await readGestureState() };
    if (menuOpen) closeMenu('scene-right-double');
    await wait(120);
  } else if (name === 'left-double') {
    const point = await pickTouchPoint('head');
    await sendMouseClick(point);
    await wait(150);
    await sendMouseClick(point);
    await wait(260);
    touch = { gesture: await readGestureState() };
  } else if (name === 'long') {
    const point = await pickTouchPoint('body');
    sendMouseEvent('mouseDown', point);
    await wait(700);
    const mid = await readGestureState();
    sendMouseEvent('mouseUp', point);
    await wait(180);
    touch = { mid, gesture: await readGestureState() };
  } else if (name === 'multi') {
    const point = await pickTouchPoint('body');
    for (let index = 0; index < 3; index += 1) {
      await sendMouseClick(point);
      await wait(120);
    }
    await wait(180);
    touch = { gesture: await readGestureState() };
  } else if (name === 'wheel') {
    const point = await pickTouchPoint('body');
    try {
      characterWindow.webContents.sendInputEvent({
        type: 'mouseWheel', x: point.x, y: point.y, deltaX: 0, deltaY: -120, canScroll: true,
      });
    } catch {}
    await wait(220);
    touch = { gesture: await readGestureState() };
  } else {
    // pat / poke / face / feet / tail：单击对应部位。
    const region = name === 'pat' ? 'head' : (name === 'poke' ? 'body' : name);
    const point = await pickTouchPoint(region);
    await sendMouseClick(point);
    await wait(260);
    touch = { region, gesture: await readGestureState() };
  }
  const file = path.join(SHOT_DIR, `face-${name}.png`);
  const shot = await captureTo(file);
  // P67-S5：手势场景也记皮肤状态（Live2D 动作/表情/参数偏离）。
  let skinState = null;
  try {
    skinState = await characterWindow.webContents.executeJavaScript(
      '(() => (window.PetSkin && typeof window.PetSkin.state === "function") ? window.PetSkin.state() : null)()',
      true,
    );
  } catch {}
  return { name, ...shot, ...(skinState ? { skin: skinState } : {}), touch };
}

/**
 * P67-S4 离屏自检：状态气泡视图 + pose/expression/selfie/hide/show 指令。
 * 只走本地 directive 通道与假宿主 /selfie/shot、/directive/ack；不读真实桌面。
 */
async function runMindSelfTest() {
  const checks = {};
  try {
    lastStatusBubbleRevision = -1;
    statusBubbleGate.reset();
    applyStatusBubbleFromHost({ enabled: true, phase: 'thinking', text: '想一下…', revision: 9901, ttlMs: 3000 });
    await wait(450);
    let bubbleView = null;
    try {
      bubbleView = await bubbleWindow.webContents.executeJavaScript(
        "(() => { const b = document.getElementById('bubble'); const r = document.getElementById('chat-reply'); return b ? { view: b.dataset.view || '', text: (r && r.textContent) || '' } : null; })()",
        true,
      );
    } catch {}
    checks.statusBubble = {
      visible: bubbleMode === 'status' && Boolean(bubbleWindow && !bubbleWindow.isDestroyed() && bubbleWindow.isVisible()),
      view: String(bubbleView?.view || ''),
      text: String(bubbleView?.text || '').slice(0, 40),
    };
    // P68-S1：状态气泡截图证据（白底胶囊改前/改后对照；--mind 时落 --screenshot-dir）。
    if (SHOT_DIR && bubbleWindow && !bubbleWindow.isDestroyed()) {
      try {
        const statusShot = await captureShell(bubbleWindow, path.join(SHOT_DIR, 'bubble-status.png'));
        checks.statusBubble.file = statusShot.file;
        checks.statusBubble.bytes = statusShot.bytes;
      } catch {}
    }
    hideBubble('mind-selftest');
    await wait(160);

    // 旧 host 每几秒换一句并递增 revision：同一 phase 只允许显示一次。
    statusBubbleGate.reset();
    statusBubbleShowCount = 0;
    for (let index = 0; index < 60; index += 1) {
      applyStatusBubbleFromHost({ enabled: true, phase: 'done', text: `第 ${index} 句`, revision: 1000 + index, ttlMs: 3000 });
    }
    await wait(60);
    const samePhaseShows = statusBubbleShowCount;
    applyStatusBubbleFromHost({ enabled: true, phase: 'tool', text: '在弄这个。', revision: 2000, ttlMs: 3000 });
    await wait(60);
    const afterPhaseChangeShows = statusBubbleShowCount;
    checks.statusDedupe = { samePhaseShows, afterPhaseChangeShows };
    hideBubble('mind-dedupe');
    statusBubbleGate.reset();
    await wait(120);

    lastDirectiveId = 0;
    applyPetDirective({ id: 1001, kind: 'pose', motion: 'wave', seconds: 3 });
    await wait(2200);
    checks.poseHold = {
      action: String(lastFrameReport?.action || ''),
      overrideRemainingMs: Math.max(0, sceneOverrideUntil - Date.now()),
    };
    applyPetDirective({ id: 1002, kind: 'expression', expression: 'question', seconds: 1 });
    await wait(260);
    applyPetDirective({ id: 1003, kind: 'selfie' });
    await wait(1300);
    applyPetDirective({ id: 1004, kind: 'move', to: 'hide' });
    await wait(320);
    checks.hide = { hidden: !characterWindow || characterWindow.isDestroyed() ? true : !characterWindow.isVisible(), userHidden };
    applyPetDirective({ id: 1005, kind: 'move', to: 'show' });
    await wait(460);
    checks.show = { visible: Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible()), userHidden };
    // 帧包不支持 star：必须回 PET_EXPRESSION_UNSUPPORTED（smoke 从假宿主回执断言）。
    applyPetDirective({ id: 1006, kind: 'expression', expression: 'star', seconds: 1 });
    await wait(260);
    // 第二张自拍：交替姿势 + 不同等待帧。
    applyPetDirective({ id: 1007, kind: 'selfie' });
    await wait(2400);
    // P68-S7：帧包真表情 2 秒后回 home（新包才有 expr-*；老包这里会明确 unsupported）。
    // 指令 id 必须递增（applyPetDirective 用 id 去重），所以排在 1007 之后。
    const smileAction = frameExpressionAction('smile');
    if (smileAction) {
      lastDirectiveAck = null;
      lastFrameReport = null;
      applyPetDirective({ id: 1008, kind: 'expression', expression: 'smile', seconds: 2 });
      await wait(420);
      checks.frameExpression = {
        action: String(lastFrameReport?.action || ''),
        expected: smileAction,
        mode: String(lastDirectiveAck?.mode || ''),
        ok: lastDirectiveAck?.ok === true,
      };
      await wait(1900);
      checks.frameExpression.home = String(lastFrameReport?.action || '');
      // 回复气泡显示期间张嘴（talk），气泡收起回 idle。
      lastFrameReport = null;
      showBubbleReply({ text: '测试口型', at: Date.now() });
      await wait(520);
      checks.talk = { action: String(lastFrameReport?.action || ''), active: bubbleTalkActive };
      hideBubble('mind-talk');
      await wait(320);
      checks.talkEnd = { action: String(lastFrameReport?.action || ''), active: bubbleTalkActive };
    }
    checks.ok = checks.statusBubble.visible
      && checks.statusBubble.view === 'status' && checks.statusBubble.text.length > 0
      && checks.statusDedupe.samePhaseShows === 1 && checks.statusDedupe.afterPhaseChangeShows === 2
      && checks.poseHold.action !== 'idle' && checks.poseHold.overrideRemainingMs >= 0
      && checks.hide.hidden === true && checks.show.visible === true;
    return checks;
  } catch (error) {
    return { ...checks, ok: false, error: String(error?.message ?? error).slice(0, 200) };
  } finally {
    try { userHidden = false; if (characterWindow && !characterWindow.isDestroyed()) characterWindow.showInactive(); } catch {}
    try { hideBubble('mind-selftest-end'); } catch {}
  }
}

/** nativeImage → {raw, width, height, scaleX, scaleY}：尺寸取 getSize()（capturePage 在
 *  175% 下返回的是实际像素 525×595，不是 DIP）；只有 toBitmap 长度不足时才按长度反推。 */
function bitmapSizeFor(image, dipRect) {
  const raw = image.toBitmap();
  const size = image.getSize();
  const rect = dipRect && typeof dipRect === 'object' ? dipRect : {};
  const pixels = Math.max(0, Math.floor(raw.length / 4));
  let width = Math.max(1, Math.round(Number(size.width) || 1));
  let height = Math.max(1, Math.round(Number(size.height) || 1));
  if (pixels < width * height) {
    const ratio = width / height;
    width = Math.max(1, Math.floor(Math.sqrt(pixels * ratio)));
    height = Math.max(1, Math.floor(pixels / width));
  }
  return {
    raw,
    width,
    height,
    scaleX: Number(rect.width) > 0 ? width / Number(rect.width) : 1,
    scaleY: Number(rect.height) > 0 ? height / Number(rect.height) : 1,
  };
}

/**
 * P68-B1：按真实窗口坐标把「她 + 气泡」合成一张图（DPI 175% 时按实际像素放大）。
 * 透明窗 capturePage 单看一张看不出相对位置；这张图就是给主人/验收看的证据。
 */
function composeBubbleRelativeShot({ characterImage, bubbleImage, layout, file, margin = 24 }) {
  if (!characterImage || !bubbleImage || !layout || !layout.character || !layout.bounds) return null;
  const character = layout.character;
  const bounds = layout.bounds;
  const unionX = Math.min(character.x, bounds.x) - margin;
  const unionY = Math.min(character.y, bounds.y) - margin;
  const unionW = Math.max(character.x + character.width, bounds.x + bounds.width) + margin - unionX;
  const unionH = Math.max(character.y + character.height, bounds.y + bounds.height) + margin - unionY;
  const characterBitmap = bitmapSizeFor(characterImage, character);
  const bubbleBitmap = bitmapSizeFor(bubbleImage, bounds);
  const scaleX = characterBitmap.scaleX > 0 ? characterBitmap.scaleX : 1;
  const scaleY = characterBitmap.scaleY > 0 ? characterBitmap.scaleY : 1;
  const width = Math.max(1, Math.round(unionW * scaleX));
  const height = Math.max(1, Math.round(unionH * scaleY));
  const out = Buffer.alloc(width * height * 4);
  // 浅灰蓝底：白卡/透明角色都能看清边界（不铺白底，免得和白气泡糊在一起）。
  for (let index = 0; index < width * height; index += 1) {
    out[index * 4] = 233;
    out[index * 4 + 1] = 238;
    out[index * 4 + 2] = 243;
    out[index * 4 + 3] = 255;
  }
  const blit = (bitmap, dipRect) => {
    if (!bitmap || !bitmap.raw || bitmap.raw.length < bitmap.width * bitmap.height * 4) return;
    const dx = Math.round((dipRect.x - unionX) * scaleX);
    const dy = Math.round((dipRect.y - unionY) * scaleY);
    const src = bitmap.raw;
    for (let y = 0; y < bitmap.height; y += 1) {
      const targetY = dy + y;
      if (targetY < 0 || targetY >= height) continue;
      for (let x = 0; x < bitmap.width; x += 1) {
        const targetX = dx + x;
        if (targetX < 0 || targetX >= width) continue;
        const si = (y * bitmap.width + x) * 4;
        const alpha = src[si + 3] / 255;
        if (alpha <= 0) continue;
        const di = (targetY * width + targetX) * 4;
        out[di] = Math.round(src[si] * alpha + out[di] * (1 - alpha));
        out[di + 1] = Math.round(src[si + 1] * alpha + out[di + 1] * (1 - alpha));
        out[di + 2] = Math.round(src[si + 2] * alpha + out[di + 2] * (1 - alpha));
        out[di + 3] = 255;
      }
    }
  };
  blit(characterBitmap, character);
  // 气泡窗整块叠在她上面：窗内卡片外的像素 alpha=0，不会盖掉她。
  blit(bubbleBitmap, bounds);
  const image = nativeImage.createFromBitmap(out, { width, height });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image.toPNG());
  return {
    file, width, height, bytes: fs.statSync(file).size,
    scale: Number(scaleX.toFixed(3)),
    union: { x: unionX, y: unionY, width: unionW, height: unionH },
    character: { x: character.x, y: character.y, width: character.width, height: character.height },
    bubble: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    bitmaps: {
      character: { width: characterBitmap.width, height: characterBitmap.height, rawBytes: characterBitmap.raw.length, reported: characterImage.getSize() },
      bubble: { width: bubbleBitmap.width, height: bubbleBitmap.height, rawBytes: bubbleBitmap.raw.length, reported: bubbleImage.getSize() },
    },
  };
}

/**
 * P68-B3：短句比例证据——按 **DIP 1:1** 画一张固定尺寸（默认她那一窗 300×340）的面板：
 * 气泡窗在上、她的头/上半身在下方，直接看「字占满框/留白」比例。
 * capturePage 在 175% 下是 525×595，先缩回 DIP 再画，所以输出就是 300×340 真实尺寸。
 * 裁剪：横向以她的头中心居中（正好 300 宽 = 她那一窗），纵向从气泡窗顶开始（340 高，
 * 到她的上半身），气泡底边仍贴着头顶 10px。只用于 --bubble-fit 证据，不参与正常渲染。
 */
function composeBubblePanelShot({ characterImage, bubbleImage, layout, file, width = 300, height = 340 }) {
  if (!characterImage || !bubbleImage || !layout || !layout.character || !layout.bounds) return null;
  const character = layout.character;
  const bounds = layout.bounds;
  const outW = Math.max(1, Math.round(Number(width) || 300));
  const outH = Math.max(1, Math.round(Number(height) || 340));
  const characterW = Math.max(1, Math.round(Number(character.width) || outW));
  const characterH = Math.max(1, Math.round(Number(character.height) || outH));
  const bubbleW = Math.max(1, Math.round(Number(bounds.width) || 1));
  const bubbleH = Math.max(1, Math.round(Number(bounds.height) || 1));
  const characterDip = characterImage.resize({ width: characterW, height: characterH, quality: 'best' });
  const bubbleDip = bubbleImage.resize({ width: bubbleW, height: bubbleH, quality: 'best' });
  const characterBitmap = characterDip.toBitmap();
  const bubbleBitmap = bubbleDip.toBitmap();
  const headCenterX = Number(layout.headCenterX) || (character.x + character.width / 2);
  const cropX = Math.round(headCenterX - outW / 2);
  const cropY = Math.round(Number(bounds.y) || 0);
  const out = Buffer.alloc(outW * outH * 4);
  // 同「她 + 气泡」合成图：浅灰蓝底，白卡/透明角色都看得清边界。
  for (let index = 0; index < outW * outH; index += 1) {
    out[index * 4] = 233;
    out[index * 4 + 1] = 238;
    out[index * 4 + 2] = 243;
    out[index * 4 + 3] = 255;
  }
  const blit = (raw, sourceW, sourceH, dipX, dipY) => {
    if (!raw || raw.length < sourceW * sourceH * 4) return;
    const dx = Math.round(dipX - cropX);
    const dy = Math.round(dipY - cropY);
    for (let y = 0; y < sourceH; y += 1) {
      const targetY = dy + y;
      if (targetY < 0 || targetY >= outH) continue;
      for (let x = 0; x < sourceW; x += 1) {
        const targetX = dx + x;
        if (targetX < 0 || targetX >= outW) continue;
        const si = (y * sourceW + x) * 4;
        const alpha = raw[si + 3] / 255;
        if (alpha <= 0) continue;
        const di = (targetY * outW + targetX) * 4;
        out[di] = Math.round(raw[si] * alpha + out[di] * (1 - alpha));
        out[di + 1] = Math.round(raw[si + 1] * alpha + out[di + 1] * (1 - alpha));
        out[di + 2] = Math.round(raw[si + 2] * alpha + out[di + 2] * (1 - alpha));
        out[di + 3] = 255;
      }
    }
  };
  blit(characterBitmap, characterW, characterH, character.x, character.y);
  blit(bubbleBitmap, bubbleW, bubbleH, bounds.x, bounds.y);
  const image = nativeImage.createFromBitmap(out, { width: outW, height: outH });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, image.toPNG());
  return {
    file, width: outW, height: outH, bytes: fs.statSync(file).size,
    scale: 1,
    crop: { x: cropX, y: cropY },
    character: { x: character.x, y: character.y, width: character.width, height: character.height },
    bubble: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height },
    bitmaps: {
      character: { width: characterBitmap.width, height: characterBitmap.height, rawBytes: characterBitmap.length, reported: characterImage.getSize() },
      bubble: { width: bubbleBitmap.width, height: bubbleBitmap.height, rawBytes: bubbleBitmap.length, reported: bubbleImage.getSize() },
    },
  };
}

/** 气泡窗 renderer 侧的实测值（视图/卡片/尾巴/滚动），合成图与断言都靠它。 */
async function readBubbleFitState() {
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return null;
  try {
    return await bubbleWindow.webContents.executeJavaScript(`(() => {
      const root = document.getElementById('bubble');
      const reply = document.getElementById('chat-reply');
      const input = document.getElementById('chat-input');
      const tail = document.getElementById('bubble-tail');
      if (!root) return null;
      const style = getComputedStyle(root);
      const offset = parseFloat(style.getPropertyValue('--bb-tail-offset'));
      // P68-B3：字号/行高/横向溢出（scrollWidth > clientWidth）/文本实际占位，证据与断言都用实测。
      const numeric = (value) => (Number.isFinite(parseFloat(value)) ? parseFloat(value) : 0);
      const replyStyle = reply && !reply.hidden ? getComputedStyle(reply) : null;
      const replyLineHeight = replyStyle ? numeric(replyStyle.lineHeight) : 0;
      const rootRect = root.getBoundingClientRect();
      const tailRect = tail ? tail.getBoundingClientRect() : null;
      let replyText = null;
      if (reply && !reply.hidden && String(reply.textContent || '')) {
        try {
          const range = document.createRange();
          range.selectNodeContents(reply);
          const rect = range.getBoundingClientRect();
          replyText = { width: Math.round(rect.width), height: Math.round(rect.height) };
        } catch {}
      }
      return {
        view: String(root.dataset.view || ''),
        tail: String(root.dataset.tail || ''),
        tailOffset: Number.isFinite(offset) ? Math.round(offset) : null,
        card: { width: root.offsetWidth, height: root.offsetHeight },
        // P68-B3b：尾巴相对卡片的位置（viewport 坐标）——验卡片 96→60 后尾巴仍贴底边。
        cardRect: { x: rootRect.left, y: rootRect.top, width: rootRect.width, height: rootRect.height },
        tailRect: tailRect
          ? { x: tailRect.left, y: tailRect.top, width: tailRect.width, height: tailRect.height }
          : null,
        viewport: { width: window.innerWidth, height: window.innerHeight },
        inline: { width: root.style.width || '', height: root.style.height || '' },
        reply: reply && !reply.hidden
          ? {
            length: String(reply.textContent || '').length,
            text: String(reply.textContent || '').slice(0, 40),
            scrollHeight: reply.scrollHeight,
            clientHeight: reply.clientHeight,
            scrollWidth: reply.scrollWidth,
            clientWidth: reply.clientWidth,
            fontSize: replyStyle ? numeric(replyStyle.fontSize) : 0,
            lineHeight: replyLineHeight,
            whiteSpace: replyStyle ? String(replyStyle.whiteSpace) : '',
            textOverflow: replyStyle ? String(replyStyle.textOverflow) : '',
            textWidth: replyText ? replyText.width : 0,
            textHeight: replyText ? replyText.height : 0,
            lines: replyLineHeight > 0 && replyText ? Math.max(1, Math.round(replyText.height / replyLineHeight)) : 0,
          }
          : null,
        input: input && !input.hidden
          ? {
            height: input.offsetHeight,
            clientHeight: input.clientHeight,
            scrollHeight: input.scrollHeight,
            fontSize: numeric(getComputedStyle(input).fontSize),
            lineHeight: numeric(getComputedStyle(input).lineHeight),
          }
          : null,
        tailBox: tail ? { width: tail.offsetWidth, height: tail.offsetHeight } : null,
      };
    })()`, true);
  } catch {
    return null;
  }
}

/**
 * P68-B1：气泡自适应/位置/尾巴离屏自检（`--bubble-fit-dir=` 触发；smoke --bubble-fit）。
 * 三种视图各截一张 + 尺寸数字，并合成「她 + 气泡」相对位置图；最后验 ≤4px 不 resize。
 * 全部离屏假宿主/假屏，不读真实桌面。
 */
async function runBubbleFitSelfTest() {
  if (!BUBBLE_FIT_DIR) return null;
  const dir = path.resolve(BUBBLE_FIT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const checks = { steps: [], relative: {}, debounce: {}, resizeStart: bubbleResizeCount };
  const capture = async (name) => {
    const shot = await captureShell(bubbleWindow, path.join(dir, `${name}.png`));
    const renderer = await readBubbleFitState();
    const bounds = bubbleWindow.getBounds();
    // 可见卡片 = 左上 + 32、尺寸取 renderer 实测值（非整数 DPI 下窗口可能被多给 1–4 DIP）。
    const cardSize = renderer?.card || bubbleCard;
    const cardRect = bubbleCardRectFor(bounds, cardSize, BUBBLE_PAD);
    const center = { x: cardRect.x + cardRect.width / 2, y: cardRect.y + cardRect.height / 2 };
    // 命中：卡片中心必须可点、卡片右/下边界外 1px 与窗口透明角必须穿透（交互视图才有意义）。
    const cardCornerInside = { x: cardRect.x + 1, y: cardRect.y + 1 };
    const step = {
      name,
      file: shot.file,
      width: shot.width,
      height: shot.height,
      bytes: shot.bytes,
      edges: shot.edges,
      bounds,
      cardRect,
      renderer,
      hit: {
        center: bubbleShouldPassThrough(center, bounds, BUBBLE_PAD, cardSize) === false,
        cornerInside: bubbleShouldPassThrough(cardCornerInside, bounds, BUBBLE_PAD, cardSize) === false,
        rightOutside: bubbleShouldPassThrough({ x: cardRect.x + cardRect.width, y: center.y }, bounds, BUBBLE_PAD, cardSize) === true,
        bottomOutside: bubbleShouldPassThrough({ x: center.x, y: cardRect.y + cardRect.height }, bounds, BUBBLE_PAD, cardSize) === true,
        transparentCorner: bubbleShouldPassThrough({ x: bounds.x + 8, y: bounds.y + 8 }, bounds, BUBBLE_PAD, cardSize) === true,
      },
      placement: bubbleLayout ? {
        form: bubbleLayout.form,
        cardX: bubbleLayout.cardX,
        cardY: bubbleLayout.cardY,
        anchor: bubbleLayout.anchor,
        side: bubbleLayout.side,
        above: bubbleLayout.above,
        tailOffset: bubbleLayout.tailOffset,
        headCenterX: bubbleLayout.headCenterX,
        headCenterY: bubbleLayout.headCenterY,
        character: bubbleLayout.character,
        area: bubbleLayout.area,
      } : null,
      resizes: bubbleResizeCount,
    };
    checks.steps.push(step);
    return step;
  };
  const composeRelative = async (name) => {
    if (!bubbleLayout || !characterWindow || characterWindow.isDestroyed()) return null;
    const layout = { ...bubbleLayout };
    let characterImage = null;
    let bubbleImage = null;
    try { characterImage = await characterWindow.capturePage(); } catch {}
    try { bubbleImage = await bubbleWindow.capturePage(); } catch {}
    if (!characterImage || !bubbleImage) return null;
    return composeBubbleRelativeShot({
      characterImage, bubbleImage, layout, file: path.join(dir, `${name}.png`),
    });
  };
  /** P68-B3：300×340 DIP 面板（气泡在上、她上半身在下），短句比例证据。 */
  const composePanel = async (name) => {
    if (!bubbleLayout || !characterWindow || characterWindow.isDestroyed()) return null;
    const layout = { ...bubbleLayout };
    let characterImage = null;
    let bubbleImage = null;
    try { characterImage = await characterWindow.capturePage(); } catch {}
    try { bubbleImage = await bubbleWindow.capturePage(); } catch {}
    if (!characterImage || !bubbleImage) return null;
    return composeBubblePanelShot({
      characterImage, bubbleImage, layout, file: path.join(dir, `${name}.png`),
    });
  };
  /** 只存气泡窗截图（不塞 steps，避免打破 smoke 的“7 张视图”断言）。 */
  const captureEvidence = async (name) => {
    const shot = await captureShell(bubbleWindow, path.join(dir, `${name}.png`));
    return { file: shot.file, width: shot.width, height: shot.height, bytes: shot.bytes };
  };
  /** 等「渲染完 → 上报 → main 落窗 → fit 回写」这一轮走完：卡片尺寸和窗口连续两次稳定。 */
  const waitBubbleSettled = async (view, timeoutMs = 3000) => {
    const started = Date.now();
    let lastKey = '';
    let stable = 0;
    while (Date.now() - started < timeoutMs) {
      await wait(80);
      const state = await readBubbleFitState();
      if (!state || state.view !== view) continue;
      let bounds = null;
      try { bounds = bubbleWindow.getBounds(); } catch {}
      const key = `${state.card.width}x${state.card.height}`;
      const match = Boolean(bounds)
        && Math.abs(Number(bounds.width) - (state.card.width + BUBBLE_PAD * 2)) <= 4
        && Math.abs(Number(bounds.height) - (state.card.height + BUBBLE_PAD * 2)) <= 4;
      if (key === lastKey && match) stable += 1;
      else stable = 0;
      lastKey = key;
      if (stable >= 2) return state;
    }
    return readBubbleFitState();
  };
  try {
    await waitRendererReady();
    // 1) 输入：一行 → 矮卡
    openChatInput();
    await wait(360);
    await waitBubbleSettled('input');
    await wait(160);
    await capture('bubble-fit-input-short');
    // 2) 输入：多行（真实 input 事件 → autoGrow 长高）
    try {
      await bubbleWindow.webContents.executeJavaScript(
        `(() => { const i = document.getElementById('chat-input'); if (!i) return 0;
           i.value = Array.from({ length: 8 }, (_, n) => '第' + (n + 1) + '行：今天也要好好干活').join('\\n');
           i.dispatchEvent(new Event('input', { bubbles: true })); return i.value.length; })()`,
        true,
      );
    } catch {}
    await waitBubbleSettled('input');
    await wait(160);
    await capture('bubble-fit-input-long');
    hideBubble('bubble-fit-input');
    await wait(220);
    // 3) 回复：一句话 → 小卡
    showBubbleReply({ ok: true, text: '好呀。' });
    await wait(360);
    await waitBubbleSettled('reply');
    await wait(160);
    await capture('bubble-fit-reply-short');
    // 4) 回复：长段 → 到上限内部滚动（卡片不再变高）
    const longReply = Array.from({ length: 24 }, (_, n) => `第 ${n + 1} 句：今天的事我都记下来了，你别急，一件一件来。`).join('');
    showBubbleReply({ ok: true, text: longReply });
    await wait(420);
    await waitBubbleSettled('reply');
    await wait(160);
    const replyLong = await capture('bubble-fit-reply-long');
    checks.relative.reply = await composeRelative('bubble-fit-relative-reply');
    hideBubble('bubble-fit-reply');
    await wait(220);
    // 5) 状态：单行小云朵（头顶上方）
    showStatusBubble({ text: '她在想：今天的鱼干放哪了？', phase: 'thinking', ttlMs: 9000 });
    await wait(360);
    await waitBubbleSettled('status');
    await wait(160);
    await capture('bubble-fit-status');
    checks.relative.status = await composeRelative('bubble-fit-relative-status');
    // 6) 侧边翻转：模拟她站在屏幕上沿（上方放不下）→ 卡片在她右侧；再贴右沿 → 卡片在她左侧。
    //    只改 TEST_MODE 的逻辑锚点，离屏窗/真实桌面都不动。
    const area = (bubbleLayout && bubbleLayout.area) || { x: 0, y: 0, width: 1920, height: 1040 };
    bubbleForceCharacterRect = { x: area.x + 120, y: area.y + 40, width: 300, height: 340 };
    showBubbleReply({ ok: true, text: '好呀。' });
    await wait(360);
    await waitBubbleSettled('reply');
    await wait(160);
    const sideRight = await capture('bubble-fit-side-right');
    checks.relative.sideRight = await composeRelative('bubble-fit-relative-side-right');
    bubbleForceCharacterRect = { x: area.x + area.width - 340, y: area.y + 40, width: 300, height: 340 };
    showBubbleReply({ ok: true, text: '好呀。' });
    await wait(360);
    await waitBubbleSettled('reply');
    await wait(160);
    const sideLeft = await capture('bubble-fit-side-left');
    checks.relative.sideLeft = await composeRelative('bubble-fit-relative-side-left');
    // 8) P68-B3：放大字号后的溢出/折行 + 10 字短句比例证据。
    //    不往 steps 里加（smoke 父进程仍断言 7 张视图），只把实测值塞进 checks.text。
    bubbleForceCharacterRect = null;
    hideBubble('bubble-fit-typing');
    await wait(220);
    const showReplyAndRead = async (text) => {
      showBubbleReply({ ok: true, text });
      await wait(360);
      await waitBubbleSettled('reply');
      await wait(160);
      return readBubbleFitState();
    };
    const shortText = '今天的风真的很舒服呀';
    // P68-B3b：两行用例用显式换行控制行数（pre-wrap），15+15 字，卡片约 253×86。
    const twoLineText = '今天的风真的很舒服，我们出去走\n顺便买点好吃的然后一起回家吧。';
    const long120 = '今天也要好好干活，别着急。'.repeat(9) + '慢慢来';
    const longUrl = `https://example.com/${'a'.repeat(160)}?q=${'长'.repeat(20)}&emoji=${'🙂'.repeat(8)}`;
    const emojiText = "好耶 🎉 That's great! 🐳 今天也要加油鸭 👍🏽 中英混排 ABC 123 结束";
    checks.text = {};
    checks.text.short = { text: shortText, renderer: await showReplyAndRead(shortText) };
    checks.text.short.shot = await captureEvidence('bubble-fit-text-short');
    checks.shortPanel = await composePanel('bubble-fit-short-snug-panel');
    checks.text.twoLine = { text: twoLineText, renderer: await showReplyAndRead(twoLineText) };
    checks.text.twoLine.shot = await captureEvidence('bubble-fit-text-two-line');
    checks.twoLinePanel = await composePanel('bubble-fit-two-line-panel');
    checks.text.long120 = { text: long120, renderer: await showReplyAndRead(long120) };
    checks.text.long120.shot = await captureEvidence('bubble-fit-text-long120');
    checks.text.url = { text: longUrl, renderer: await showReplyAndRead(longUrl) };
    checks.text.url.shot = await captureEvidence('bubble-fit-text-url');
    checks.text.emoji = { text: emojiText, renderer: await showReplyAndRead(emojiText) };
    checks.text.emoji.shot = await captureEvidence('bubble-fit-text-emoji');
    const longStatus = ('她在想：今天的鱼干到底放在哪个抽屉里了呢' + '，要不要再找找看').slice(0, 60);
    showStatusBubble({ text: longStatus, phase: 'thinking', ttlMs: 9000 });
    await wait(360);
    await waitBubbleSettled('status');
    await wait(160);
    checks.text.statusLong = { text: longStatus, renderer: await readBubbleFitState() };
    checks.text.statusLong.shot = await captureEvidence('bubble-fit-status-long');
    hideBubble('bubble-fit-status-long');
    await wait(200);
    // 防抖测试要一个可见的 reply 气泡（handleBubbleSizeReport 只认三态），先摆回来。
    bubbleForceCharacterRect = null;
    showBubbleReply({ ok: true, text: '好呀。' });
    await wait(360);
    await waitBubbleSettled('reply');
    await wait(160);
    // 7) 防抖：+3px 不动窗，+9px 才 resize（两次都走真实 handleBubbleSizeReport）
    const beforeCard = { ...bubbleCard };
    const beforeCount = bubbleResizeCount;
    const small = handleBubbleSizeReport({ view: bubbleMode, width: beforeCard.width + 3, height: beforeCard.height + 3 });
    const noResize = bubbleResizeCount === beforeCount && small && small.changed === false
      && bubbleCard.width === beforeCard.width && bubbleCard.height === beforeCard.height;
    const big = handleBubbleSizeReport({ view: bubbleMode, width: beforeCard.width + 9, height: beforeCard.height + 9 });
    const didResize = bubbleResizeCount === beforeCount + 1 && big && big.changed === true;
    checks.debounce = {
      noResize,
      didResize,
      beforeCard,
      afterSmall: small ? small.card : null,
      afterBig: big ? big.card : null,
      threshold: 4,
    };
    bubbleForceCharacterRect = null;
    hideBubble('bubble-fit-end');
    await wait(200);
    const byName = (name) => checks.steps.find((item) => item.name === name) || {};
    const inputShort = byName('bubble-fit-input-short');
    const inputLong = byName('bubble-fit-input-long');
    const replyShort = byName('bubble-fit-reply-short');
    const status = byName('bubble-fit-status');
    const sideRightStep = byName('bubble-fit-side-right');
    const sideLeftStep = byName('bubble-fit-side-left');
    const cardOf = (step) => (step.renderer && step.renderer.card) || { width: 0, height: 0 };
    const windowMatchesCard = (step) => {
      const card = cardOf(step);
      const bounds = step.bounds || {};
      // Windows 在非整数 DPI（本机 175%）下会把离屏窗多给 1–4 DIP（R1 §2.3，与角色窗同一容差）；
      // 可见卡片与命中矩形仍是精确的（hitExact），多出来的只是窗口透明边。
      return Math.abs(Number(bounds.width) - (card.width + BUBBLE_PAD * 2)) <= 4
        && Math.abs(Number(bounds.height) - (card.height + BUBBLE_PAD * 2)) <= 4;
    };
    const hitExact = (step) => {
      const card = cardOf(step);
      const rect = step.cardRect || {};
      return Math.abs(Number(rect.width) - Number(card.width)) <= 1
        && Math.abs(Number(rect.height) - Number(card.height)) <= 1;
    };
    const edgesClean = (step) => ['top', 'right', 'bottom', 'left']
      .every((side) => Number(step.edges?.[side]?.alphaMax) === 0 && Number(step.edges?.[side]?.lit) === 0);
    const tailPointsAtHead = (step) => {
      const placement = step.placement || {};
      const card = cardOf(step);
      const expected = placement.anchor === 'bottom'
        ? Math.min(Math.max(placement.headCenterX - placement.cardX, 28), card.width - 28)
        : Math.min(Math.max(placement.headCenterY - placement.cardY, 28), card.height - 28);
      return Math.abs(Number(placement.tailOffset) - Math.round(expected)) <= 1
        && Number(step.renderer?.tailOffset) === Math.round(Number(placement.tailOffset));
    };
    checks.sizes = {
      inputShort: cardOf(inputShort),
      inputLong: cardOf(inputLong),
      replyShort: cardOf(replyShort),
      replyLong: cardOf(replyLong),
      status: cardOf(status),
      replyShortScroll: replyShort.renderer?.reply || null,
      replyLongScroll: replyLong.renderer?.reply || null,
      sideRight: { anchor: sideRightStep.placement?.anchor, cardX: sideRightStep.placement?.cardX, tailOffset: sideRightStep.placement?.tailOffset },
      sideLeft: { anchor: sideLeftStep.placement?.anchor, cardX: sideLeftStep.placement?.cardX, tailOffset: sideLeftStep.placement?.tailOffset },
      textShort: checks.text.short.renderer?.card || null,
      textTwoLine: checks.text.twoLine.renderer?.card || null,
      textLong120: checks.text.long120.renderer?.card || null,
      textUrl: checks.text.url.renderer?.card || null,
      textEmoji: checks.text.emoji.renderer?.card || null,
      textStatusLong: checks.text.statusLong.renderer?.card || null,
      shortPanel: checks.shortPanel
        ? { width: checks.shortPanel.width, height: checks.shortPanel.height, bytes: checks.shortPanel.bytes }
        : null,
      twoLinePanel: checks.twoLinePanel
        ? { width: checks.twoLinePanel.width, height: checks.twoLinePanel.height, bytes: checks.twoLinePanel.bytes }
        : null,
    };
    // P68-B3：溢出/折行/字号断言（全部读 renderer 实测，不靠 CSS 文本）。
    const replyOf = (entry) => entry?.renderer?.reply || null;
    const cardOfState = (entry) => entry?.renderer?.card || { width: 0, height: 0 };
    const noHorizontalOverflow = (entry) => {
      const reply = replyOf(entry);
      return Boolean(reply) && Number(reply.scrollWidth) <= Number(reply.clientWidth) + 1;
    };
    const singleLineEllipsis = (entry) => {
      const reply = replyOf(entry);
      return Boolean(reply) && reply.whiteSpace === 'nowrap' && reply.textOverflow === 'ellipsis'
        && Number(reply.lines) <= 1 && Number(cardOfState(entry).height) <= 44
        && Number(reply.scrollWidth) > Number(reply.clientWidth);
    };
    // P68-B3b：尾巴贴着卡片底边 16px、沿边偏移 = main 下发的 tailOffset（卡片 96→60 也不漂）。
    const tailHugsBottom = (entry) => {
      const renderer = entry?.renderer;
      const tail = renderer?.tailRect;
      const card = renderer?.cardRect;
      if (!tail || !card || renderer.tail !== 'bottom') return false;
      const bottomGap = (tail.y + tail.height) - (card.y + card.height);
      const leftOffset = tail.x - card.x;
      return Math.abs(bottomGap - 16) <= 1
        && Math.abs(leftOffset - Number(renderer.tailOffset)) <= 1;
    };
    // 侧边：卡片必须在她旁边（不挡脸），尾巴在贴着她的那一条边上。
    const besideRight = (step) => {
      const placement = step.placement || {};
      const character = placement.character || {};
      return placement.anchor === 'left' && placement.side === 'right'
        && Number(placement.cardX) >= Number(character.x) + Number(character.width);
    };
    const besideLeft = (step) => {
      const placement = step.placement || {};
      const character = placement.character || {};
      return placement.anchor === 'right' && placement.side === 'left'
        && Number(placement.cardX) + Number(cardOf(step).width) <= Number(character.x);
    };
    checks.ok = checks.steps.length === 7
      && checks.steps.every((step) => edgesClean(step))
      && checks.steps.every((step) => windowMatchesCard(step) && hitExact(step))
      && checks.steps.every((step) => tailPointsAtHead(step))
      && cardOf(inputShort).height < cardOf(inputLong).height
      && (cardOf(replyShort).width < cardOf(replyLong).width + 1)
      && cardOf(replyLong).height <= 420
      && Number(replyLong.renderer?.reply?.scrollHeight) > Number(replyLong.renderer?.reply?.clientHeight)
      && Number(status.renderer?.card.width) <= 340
      && besideRight(sideRightStep) && besideLeft(sideLeftStep)
      && checks.debounce.noResize === true && checks.debounce.didResize === true
      && Boolean(checks.relative.reply?.file) && Boolean(checks.relative.status?.file)
      && Boolean(checks.relative.sideRight?.file) && Boolean(checks.relative.sideLeft?.file)
      // P68-B3：字号/行高/溢出/短句比例（--bubble-fit 的 ok 一并兜住）。
      && Number(replyOf(checks.text.short)?.fontSize) === 15
      && Array.from(shortText).length === 10
      && Number(replyOf(checks.text.short)?.textWidth) >= 140
      && Number(replyOf(checks.text.short)?.textHeight) <= Number(replyOf(checks.text.short)?.lineHeight) + 1
      && Number(cardOfState(checks.text.short).width) <= 230
      && Number(cardOfState(checks.text.short).height) >= 58
      && Number(cardOfState(checks.text.short).height) <= 64
      && Number(cardOfState(checks.text.twoLine).height) >= 80
      && Number(cardOfState(checks.text.twoLine).height) <= 110
      && Number(replyOf(checks.text.twoLine)?.lines) === 2
      && Array.from(twoLineText.replace(/\n/g, '')).length === 30
      && tailHugsBottom(checks.text.short) && tailHugsBottom(checks.text.twoLine)
      && noHorizontalOverflow(checks.text.short)
      && noHorizontalOverflow(checks.text.twoLine)
      && noHorizontalOverflow(checks.text.long120)
      && noHorizontalOverflow(checks.text.url)
      && noHorizontalOverflow(checks.text.emoji)
      && Number(cardOfState(checks.text.long120).width) >= 378
      && Number(cardOfState(checks.text.long120).width) <= 381
      && Number(cardOfState(checks.text.long120).height) <= 420
      && Number(cardOfState(checks.text.url).width) <= 381
      && Number(replyOf(status)?.fontSize) === 14
      && Number(replyOf(status)?.lines) <= 1
      && singleLineEllipsis(checks.text.statusLong)
      && Number(checks.text.statusLong.renderer?.card?.width) <= 340
      && Number(inputShort.renderer?.input?.fontSize) === 15
      && Number(inputShort.renderer?.input?.height) === 38
      && Number(inputShort.renderer?.input?.scrollHeight) <= Number(inputShort.renderer?.input?.clientHeight) + 1
      && checks.shortPanel?.width === 300 && checks.shortPanel?.height === 340
      && Number(checks.shortPanel?.bytes) > 1000
      && checks.twoLinePanel?.width === 300 && checks.twoLinePanel?.height === 340
      && Number(checks.twoLinePanel?.bytes) > 1000
      && Boolean(checks.text.short.shot?.file) && Boolean(checks.text.twoLine.shot?.file)
      && Boolean(checks.text.long120.shot?.file)
      && Boolean(checks.text.url.shot?.file) && Boolean(checks.text.emoji.shot?.file)
      && Boolean(checks.text.statusLong.shot?.file);
    return checks;
  } catch (error) {
    return { ...checks, ok: false, error: String(error?.message ?? error).slice(0, 300) };
  } finally {
    try { hideBubble('bubble-fit-end'); } catch {}
  }
}

// ── P68-B2 R2：气泡跟随她移动 ──────────────────────────────────────────────
// 她走路/被拖/home_pet 过来/跨屏：characterWindow 的 move 事件 → 33ms 节流（取最后一次）→
// 复用 B1 的 placeBubble() 重算（不新写几何）→ 窗口只在新位置差 ≥2px 时才重设。
// 纯逻辑（bubbleFollowThrottle/bubbleFollowMoved）放在本区间的 FOLLOW PURE 小节，
// 门禁从 main.js 切出来跑（scripts/test-pet-bubble-follow.mjs）。
const BUBBLE_FOLLOW_DIR = String(argValue('bubble-follow-dir') || '');
let bubbleFollowTimer = null;
let bubbleFollowState = { lastAt: 0 };
/** 上次真正落窗时的角色矩形（<2px 抖动保护拿它比，不是拿上一次事件坐标比）。 */
let bubbleFollowLastRect = null;
/** --bubble-follow 自检：真实「重算+落窗」次数（验 33ms 合并与 <2px 不重设）。 */
let bubbleFollowApplyCount = 0;
let bubbleTailSendCount = 0;
let bubbleFollowLastError = '';

// ── P68-B2 FOLLOW PURE BEGIN ────────────────────────────────────────────────
const BUBBLE_FOLLOW_MIN_MS = 33;
const BUBBLE_FOLLOW_MOVE_EPS = 2;

/** 跟随节流：距上次落窗 ≥33ms 才跑；否则给出还要等多久（合并期间只保留最后一次位置）。 */
function bubbleFollowThrottle(state, now) {
  const lastAt = Number(state && state.lastAt) || 0;
  const at = Number(now) || 0;
  const elapsed = at - lastAt;
  if (!lastAt || !Number.isFinite(elapsed) || elapsed < 0) return { run: true, waitMs: 0 };
  if (elapsed >= BUBBLE_FOLLOW_MIN_MS) return { run: true, waitMs: 0 };
  return { run: false, waitMs: BUBBLE_FOLLOW_MIN_MS - elapsed };
}

/** 位置抖动保护：任一轴 ≥2px 才算「她真的移动了」，否则不重设窗口。 */
function bubbleFollowMoved(last, next, eps = BUBBLE_FOLLOW_MOVE_EPS) {
  if (!last || !next) return true;
  const threshold = Math.max(0, Number(eps) || 0);
  const dx = Math.abs(Number(next.x) - Number(last.x));
  const dy = Math.abs(Number(next.y) - Number(last.y));
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return true;
  return dx >= threshold || dy >= threshold;
}
// ── P68-B2 FOLLOW PURE END ─────────────────────────────────────────────────

/** 气泡现在是不是可见的三态（input/reply/status）；隐藏/全屏/锁屏时跟随停。 */
function bubbleVisibleForFollow() {
  if (!bubbleWindow || bubbleWindow.isDestroyed()) return false;
  if (bubbleMode !== 'input' && bubbleMode !== 'reply' && bubbleMode !== 'status') return false;
  if (desktopFullscreen || desktopLocked || hiddenByFullscreen || userHidden) return false;
  try { return bubbleWindow.isVisible(); } catch { return false; }
}

/** 跟随排程：已有 pending 就合并（tick 时读最新位置 = 取最后一次）；未到 33ms 就按剩余时间延迟。 */
function scheduleBubbleFollow() {
  if (!bubbleVisibleForFollow()) return;
  if (bubbleFollowTimer) return;
  const plan = bubbleFollowThrottle(bubbleFollowState, Date.now());
  bubbleFollowTimer = setTimeout(runBubbleFollow, plan.run ? 0 : plan.waitMs);
  bubbleFollowTimer.unref?.();
}

/**
 * 跟随 tick：复用 B1 的 placeBubble()（头顶/侧翻/tailOffset clamp 全照旧），
 * 只加「33ms 节流 + <2px 不重设 + 尾巴 IPC」。位置真变了才落窗。
 */
function runBubbleFollow() {
  bubbleFollowTimer = null;
  if (!bubbleVisibleForFollow()) return;
  const now = Date.now();
  bubbleFollowState = { lastAt: now };
  const rect = TEST_MODE && bubbleForceCharacterRect ? bubbleForceCharacterRect : visualCharacterRect();
  if (!rect) return;
  if (!bubbleFollowMoved(bubbleFollowLastRect, rect)) return; // <2px：不重设窗口
  const tail = placeBubble();
  if (!tail) return;
  // 记下这次「真正落窗」用的角色矩形（<2px 抖动保护拿它比：连续 1px 会累积到 2px 才动窗）。
  bubbleFollowLastRect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  bubbleFollowApplyCount += 1;
  bubbleTailSendCount += 1;
  sendTo(bubbleWindow, 'pet:bubble-tail', {
    tailAnchor: tail.anchor, tailOffset: tail.offset, side: tail.side, at: now,
  });
  applyBubbleHitNow();
  bubbleFollowLastError = '';
}

/**
 * P68-B2：气泡跟随她移动离屏自检（`--bubble-follow-dir=` 触发；smoke --bubble-follow）。
 * 脚本移动角色 6 次（含贴左沿被 clamp、越界回工作区）→ 每次走真实的 schedule → tick → placeBubble：
 *   · 未被 clamp 时气泡 x 的位移 = 她的位移（误差 ≤2px）；
 *   · 贴边时卡片夹在工作区内、气泡不飞出；尾巴偏移按头中心重算并经 IPC 回到 renderer；
 *   · +1px 不重设窗口、再 +1px（累计 2px）才重设（<2px 抖动保护）；
 *   · 33ms 内连发 3 次移动只落 1 次窗（取最后一次位置）；
 *   · 3 张截图四边 alpha=0。
 * 只动 TEST_MODE 的逻辑锚点；离屏窗/真实桌面都不碰。
 */
async function runBubbleFollowSelfTest() {
  if (!BUBBLE_FOLLOW_DIR) return null;
  const dir = path.resolve(BUBBLE_FOLLOW_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const checks = { steps: [], shots: [], jitter: {}, throttle: {}, startCount: bubbleFollowApplyCount };
  const readState = async () => {
    const renderer = await readBubbleFitState();
    const layout = bubbleLayout || null;
    return {
      renderer,
      layout: layout ? {
        bounds: layout.bounds,
        cardX: layout.cardX,
        cardY: layout.cardY,
        anchor: layout.anchor,
        side: layout.side,
        above: layout.above,
        tailOffset: layout.tailOffset,
        headCenterX: layout.headCenterX,
        headCenterY: layout.headCenterY,
        character: layout.character,
        area: layout.area,
      } : null,
      applies: bubbleFollowApplyCount,
      tailsSent: bubbleTailSendCount,
    };
  };
  const capture = async (name) => {
    const shot = await captureShell(bubbleWindow, path.join(dir, `${name}.png`));
    const state = await readState();
    const step = { name, ...shot, renderer: state.renderer, layout: state.layout, applies: state.applies, tailsSent: state.tailsSent };
    checks.shots.push(step);
    return step;
  };
  /** 排一次真实跟随（schedule → 33ms 节流 → runBubbleFollow → placeBubble）。 */
  const moveTo = async (rect, waitMs = 90) => {
    bubbleForceCharacterRect = rect;
    scheduleBubbleFollow();
    await wait(waitMs);
    return readState();
  };
  try {
    await waitRendererReady();
    const firstArea = workAreaForRect({ x: 600, y: 500, width: 300, height: 340 });
    const area = { ...firstArea };
    const base = { x: area.x + 600, y: area.y + 500, width: 300, height: 340 };
    bubbleForceCharacterRect = base;
    showBubbleReply({ ok: true, text: '好呀。' });
    await wait(480);
    // 等尺寸稳定（卡片/窗口两轮一致）再开始，免得第一张截到 resize 中间态。
    let stable = 0;
    let lastKey = '';
    const settleStarted = Date.now();
    while (Date.now() - settleStarted < 3000 && stable < 2) {
      await wait(90);
      const state = await readState();
      const key = `${state.renderer?.card?.width}x${state.renderer?.card?.height}`;
      if (key === lastKey && state.renderer?.view === 'reply') stable += 1;
      else stable = 0;
      lastKey = key;
    }
    const startState = await readState();
    const step0 = {
      name: 'start',
      applies: startState.applies,
      bubbleX: startState.layout?.bounds?.x,
      bubbleY: startState.layout?.bounds?.y,
      cardX: startState.layout?.cardX,
      cardY: startState.layout?.cardY,
      tailOffset: startState.layout?.tailOffset,
      rendererTail: startState.renderer?.tailOffset,
      character: startState.layout?.character,
      anchor: startState.layout?.anchor,
    };
    // 6 次移动：前 3 次在工作区内右移（气泡应同步平移），后 3 次先贴左沿（卡片被 clamp）
    // 再回到中间（尾巴偏移按头中心重算）。
    const xs = [base.x + 60, base.x + 120, area.x - 200, area.x - 100, area.x - 40, area.x + 300];
    let prev = { characterX: base.x, bubbleX: startState.layout?.bounds?.x, tail: startState.layout?.tailOffset };
    for (let index = 0; index < xs.length; index += 1) {
      const rect = { ...base, x: xs[index] };
      const state = await moveTo(rect);
      const layout = state.layout || {};
      const step = {
        index: index + 1,
        characterX: layout.character?.x,
        bubbleX: layout.bounds?.x,
        cardX: layout.cardX,
        cardY: layout.cardY,
        anchor: layout.anchor,
        tailOffset: layout.tailOffset,
        rendererTail: state.renderer?.tailOffset,
        characterW: layout.character?.width,
        area: layout.area,
        applies: state.applies,
        deltaCharacterX: Number(layout.character?.x) - Number(prev.characterX),
        deltaBubbleX: Number(layout.bounds?.x) - Number(prev.bubbleX),
      };
      checks.steps.push(step);
      prev = { characterX: layout.character?.x, bubbleX: layout.bounds?.x, tail: layout.tailOffset };
      if (index === 1 || index === 3 || index === 5) await capture(`bubble-follow-${index === 1 ? 'start' : index === 3 ? 'mid' : 'end'}`);
    }
    // <2px 抖动保护：+1px 不落窗（applies 不变、气泡不动），再 +1px（累计 2px）才落窗。
    const beforeJitter = await readState();
    const jitterBase = { ...base, x: area.x + 300 };
    await moveTo({ ...jitterBase, x: jitterBase.x + 1 });
    const afterOne = await readState();
    await moveTo({ ...jitterBase, x: jitterBase.x + 2 });
    const afterTwo = await readState();
    checks.jitter = {
      startsAt: beforeJitter.applies,
      plus1Applies: afterOne.applies,
      plus1BubbleX: afterOne.layout?.bounds?.x,
      plus2Applies: afterTwo.applies,
      plus2BubbleX: afterTwo.layout?.bounds?.x,
      skipped1px: afterOne.applies === beforeJitter.applies,
      applied2px: afterTwo.applies === beforeJitter.applies + 1,
    };
    // 33ms 节流：同一 tick 里连发 3 次移动 → 只落 1 次窗、取最后一次位置。
    const throttleStart = await readState();
    const from = area.x + 302;
    bubbleFollowTimer && clearTimeout(bubbleFollowTimer);
    bubbleFollowTimer = null;
    bubbleForceCharacterRect = { ...jitterBase, x: from + 100 };
    scheduleBubbleFollow();
    bubbleForceCharacterRect = { ...jitterBase, x: from + 200 };
    scheduleBubbleFollow();
    bubbleForceCharacterRect = { ...jitterBase, x: from + 300 };
    scheduleBubbleFollow();
    await wait(100);
    const throttleEnd = await readState();
    checks.throttle = {
      applies: throttleEnd.applies - throttleStart.applies,
      characterX: throttleEnd.layout?.character?.x,
      bubbleX: throttleEnd.layout?.bounds?.x,
      prevBubbleX: throttleStart.layout?.bounds?.x,
      expectedX: from + 300,
    };
    // ── 点她推进（真实走 handleCharacterClick，本地台词，不调模型）──
    // 第 1 次：reply 开着 → 换下一句；紧接着第 2 次 → 1.2s 冷却静默；隔 1.3s 第 3 次 → 再换一句。
    const clickStart = await readState();
    const clickBefore = clickStart.renderer?.reply?.text || '';
    handleCharacterClick('poke');
    await wait(380);
    const clickOne = await readState();
    const advanceOne = lastBubbleAdvance ? { ...lastBubbleAdvance } : null;
    handleCharacterClick('poke');
    await wait(80);
    const clickCooldown = await readState();
    const advanceCooldown = lastBubbleAdvance ? { ...lastBubbleAdvance } : null;
    await wait(1300);
    handleCharacterClick('pat');
    await wait(380);
    const clickTwo = await readState();
    const advanceTwo = lastBubbleAdvance ? { ...lastBubbleAdvance } : null;
    checks.click = {
      before: clickBefore,
      first: clickOne.renderer?.reply?.text || '',
      cooldownText: clickCooldown.renderer?.reply?.text || '',
      second: clickTwo.renderer?.reply?.text || '',
      firstChanged: Boolean(clickOne.renderer?.reply?.text) && clickOne.renderer.reply.text !== clickBefore,
      cooldownBlocked: advanceCooldown?.ok === false && advanceCooldown?.reason === 'cooldown',
      cooldownTextSame: (clickCooldown.renderer?.reply?.text || '') === (clickOne.renderer?.reply?.text || ''),
      secondChanged: Boolean(clickTwo.renderer?.reply?.text)
        && clickTwo.renderer.reply.text !== clickOne.renderer?.reply?.text,
      advanceOneOk: advanceOne?.ok === true && advanceOne?.view === 'advance',
      advanceTwoOk: advanceTwo?.ok === true,
      view: clickOne.renderer?.view || '',
      advanceOne: advanceOne ? { index: advanceOne.index, pool: advanceOne.pool, ok: advanceOne.ok } : null,
    };
    const areaOf = (step) => step.area || area;
    const inArea = (step) => {
      const bounds = areaOf(step);
      const cardW = step.renderer?.card?.width || 0;
      const cardH = step.renderer?.card?.height || 0;
      return Number(step.cardX) >= Number(bounds.x)
        && Number(step.cardY) >= Number(bounds.y)
        && Number(step.cardX) + cardW <= Number(bounds.x) + Number(bounds.width)
        && Number(step.cardY) + cardH <= Number(bounds.y) + Number(bounds.height);
    };
    const edgesClean = checks.shots.every((shot) => ['top', 'right', 'bottom', 'left']
      .every((side) => Number(shot.edges?.[side]?.alphaMax) === 0 && Number(shot.edges?.[side]?.lit) === 0));
    const tailsMatch = checks.steps.every((step) => Number(step.tailOffset) === Math.round(Number(step.rendererTail)) || Number(step.rendererTail) === Math.round(Number(step.tailOffset)));
    const b1 = checks.steps[0] || {};
    const b2 = checks.steps[1] || {};
    const edge = checks.steps[2] || {};
    const tailStepA = checks.steps[3] || {};
    const tailStepB = checks.steps[4] || {};
    const lastStep = checks.steps[5] || {};
    checks.summary = { step0, b1, b2, edge, tailStepA, tailStepB, lastStep };
    checks.ok = checks.steps.length === 6
      && checks.steps.every((step, index) => Number(step.applies) === Number(startState.applies) + index + 1)
      && Math.abs(Number(b1.deltaBubbleX) - 60) <= 2
      && Math.abs(Number(b2.deltaBubbleX) - 60) <= 2
      && inArea(b2) && inArea(edge) && inArea(lastStep)
      && edge.characterX < area.x
      && Number(edge.cardX) >= Number(area.x)
      && Number(edge.tailOffset) === 28
      && Number(tailStepA.tailOffset) === 50
      && Number(tailStepB.tailOffset) === 110
      && Number(tailStepA.rendererTail) === Math.round(Number(tailStepA.tailOffset))
      && Number(tailStepB.rendererTail) === Math.round(Number(tailStepB.tailOffset))
      && Math.abs(Number(lastStep.deltaBubbleX) - Number(lastStep.deltaCharacterX)) <= 2
      && tailsMatch
      && checks.jitter.skipped1px === true && checks.jitter.applied2px === true
      && Number(checks.throttle.applies) === 1
      && Math.abs(Number(checks.throttle.bubbleX) - Number(checks.throttle.prevBubbleX) - 300) <= 2
      && checks.click.firstChanged === true
      && checks.click.cooldownBlocked === true && checks.click.cooldownTextSame === true
      && checks.click.secondChanged === true
      && checks.click.advanceOneOk === true && checks.click.advanceTwoOk === true
      && checks.click.view === 'reply'
      && checks.shots.length === 3 && edgesClean;
    return checks;
  } catch (error) {
    bubbleFollowLastError = String(error?.message ?? error).slice(0, 300);
    return { ...checks, ok: false, error: bubbleFollowLastError };
  } finally {
    bubbleForceCharacterRect = null;
    try { hideBubble('bubble-follow-end'); } catch {}
  }
}

async function readWhaleRendererState() {
  try {
    return await characterWindow.webContents.executeJavaScript(
      'window.PetWhaleState ? window.PetWhaleState() : null', true,
    );
  } catch {
    return null;
  }
}

/**
 * P68-S2 R4/R5：鲸鱼形态离屏自检（hidden smoke；`--scenes=…,whale`）。
 * 验：菜单隐藏 → 鲸鱼、几何/命中点、菜单按鲸鱼包围盒锚定、鲸鱼右键双击关菜单、
 * 全屏隐藏/恢复、锁屏停帧、专注不打扰、左键双击变回人形。
 */
async function runWhaleScene() {
  const checks = {};
  const enter = enterWhaleForm('scene-whale');
  await wait(1000);
  const content = contentSizeNow();
  const box = whaleRender.whaleBounds(content.width, content.height);
  const whaleState = await readWhaleRendererState();
  const hitPoint = {
    x: Math.max(2, Math.min(content.width - 3, Math.round(box.x + box.width / 2))),
    y: Math.max(2, Math.min(content.height - 3, Math.round(box.y + box.height / 2))),
  };
  const hit = {
    point: hitPoint,
    center: hitTestCharacter(hitPoint.x, hitPoint.y),
    // 窗口左上角/顶边空处不该命中——证明用的是鲸鱼掩膜不是整窗。
    // P71-S5 起鲸鱼窗=鲸鱼本体（不再嵌在 300×340 里），窗口中心就是鲸鱼身上 → windowMiddle 必须命中。
    above: hitTestCharacter(Math.round(box.x + box.width / 2), Math.max(2, Math.round(box.y - 6))),
    corner: hitTestCharacter(3, 3),
    windowMiddle: hitTestCharacter(Math.round(content.width / 2), Math.round(content.height / 2)),
  };
  const shot = await captureTo(path.join(SHOT_DIR, 'face-whale.png'));
  // P70-S6：左键单击 → 水彩鲸压扁回弹（whaleSay 延迟 400ms 后 react，520ms 内）；截反应态。
  await sendMouseClick(hitPoint);
  await wait(540);
  const pokeShot = await captureTo(path.join(SHOT_DIR, 'face-whale-poke.png'));
  const pokeForm = (await readWhaleRendererState())?.form || '';
  await wait(900);
  const anchorRect = visualCharacterRect();
  const placement = menuCore.menuPlacement({
    character: anchorRect,
    workArea: workAreaForRect(anchorRect),
    width: MENU_WINDOW.width,
    height: MENU_WINDOW.height,
    overlap: 80,
  });
  showMenu({ keyboard: false, reason: 'scene-whale' });
  await waitWindowLoaded(menuWindow);
  await wait(360);
  const menuShot = menuWindow && !menuWindow.isDestroyed()
    ? await captureShell(menuWindow, path.join(SHOT_DIR, 'whale-menu.png'))
    : null;
  const openBeforeToggle = menuOpen;
  // 菜单开着时（鲸鱼形态）：角色窗右键双击走同一套 toggle → 关。
  await sendMouseClick(hitPoint, 'right');
  await wait(150);
  await sendMouseClick(hitPoint, 'right');
  await wait(420);
  const closedByToggle = menuOpen === false;
  // 再开一次，验证“同一套 toggle 也能开”（先等过 gate 的 700ms 冷却），然后收起。
  await wait(780);
  await sendMouseClick(hitPoint, 'right');
  await wait(150);
  await sendMouseClick(hitPoint, 'right');
  await wait(420);
  const reopened = menuOpen === true;
  if (menuOpen) closeMenu('scene-whale');
  await wait(140);
  // 全屏 → 藏；退出 → 鲸鱼还在（不许卡在屏幕上，也不许变成人形）。
  // P70-S8：这是 smoke 场景；前景 fixture 每 1s 轮询一次（fullscreen=false），会在 280ms 观察窗内把
  // 强制的 desktopFullscreen 覆盖回 false 并 show 窗口，造成偶发“全屏没藏”。自检前先停轮询、自检后恢复。
  while (foregroundBusy) await wait(20);
  if (desktopTimer) { clearInterval(desktopTimer); desktopTimer = null; }
  if (foregroundFirstRun) { clearTimeout(foregroundFirstRun); foregroundFirstRun = null; }
  desktopFullscreen = true;
  applyFullscreenAction('scene-whale-fullscreen');
  await wait(280);
  const fullscreenHidden = !(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible());
  desktopFullscreen = false;
  applyFullscreenAction('scene-whale-fullscreen-exit');
  await wait(320);
  const fullscreenRestored = Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible());
  const formAfterFullscreen = (await readWhaleRendererState())?.form || '';
  scheduleForeground();
  // 锁屏 → 停帧（renderer 收到 paused；鲸鱼不继续呼吸/摆尾）。
  setFramePaused(true);
  await wait(240);
  const pausedState = await readWhaleRendererState();
  setFramePaused(false);
  await wait(220);
  const resumedState = await readWhaleRendererState();
  // 专注：窗口不动，但自主移动被互锁挡住（假宿主 1s 轮询会写回 focus：这里当场判定）。
  desktopFocus = true;
  const focusBlocked = movementBlockedReason({ ignoreMainPhase: true });
  applyFullscreenAction('scene-whale-focus');
  await wait(180);
  desktopFocus = false;
  applyFullscreenAction('scene-whale-focus-exit');
  await wait(180);
  const focusVisible = Boolean(characterWindow && !characterWindow.isDestroyed() && characterWindow.isVisible());
  // 左键双击鲸鱼 → 人形（回到她原来的地面位置）。
  await sendMouseClick(hitPoint);
  await wait(160);
  await sendMouseClick(hitPoint);
  await wait(1100);
  const humanState = await readWhaleRendererState();
  const humanBox = contentBoundsNow();
  // P68-S3（主人实测）：菜单“隐藏”= 原地 toggle——
  //   人形 → 鲸鱼：落点 = 当前 x（夹回可见区），不跳右下角；
  //   鲸鱼 → 人形：原地站起来，不再收进托盘。
  const hideBox = contentBoundsNow();
  const expectedInPlace = inPlaceWhaleTarget();
  const clickHideIcon = async () => {
    showMenu({ keyboard: false, reason: 'scene-hide-toggle' });
    await waitWindowLoaded(menuWindow);
    await wait(320);
    let hit = false;
    try {
      hit = await menuWindow.webContents.executeJavaScript(
        `(() => { const b = document.querySelector('[data-icon="hide"]'); if (!b) return false; b.click(); return true; })()`,
        true,
      );
    } catch {}
    await wait(1500);
    return hit === true;
  };
  const hideHumanHit = await clickHideIcon();
  const stateAfterHide = readState();
  const whaleFormAfterHide = await readWhaleRendererState();
  const hideWhaleHit = await clickHideIcon();
  const stateAfterSecondHide = readState();
  const humanFormAfterHide = await readWhaleRendererState();
  checks.hideToggle = {
    hit: hideHumanHit && hideWhaleHit,
    humanX: hideBox ? hideBox.x : 0,
    targetX: expectedInPlace.x,
    clamped: expectedInPlace.clamped === true,
    firstForm: whaleFormAfterHide?.form || '',
    stateFirstForm: stateAfterHide.form || '',
    stateWhaleX: Number(stateAfterHide.whale?.x),
    secondForm: humanFormAfterHide?.form || '',
    stateSecondForm: stateAfterSecondHide.form || '',
    stateWhaleXAfter: Number(stateAfterSecondHide.whale?.x),
    hidden: userHidden === true,
  };
  checks.menuToggle = { openBeforeToggle, closedByToggle, reopened };
  checks.whale = {
    enter,
    content,
    box,
    bounds: { x: (humanBox ? humanBox.x : 0), y: 0, width: box.width, height: box.height },
    state: whaleState,
    hit,
    shot: { file: shot.file, bytes: shot.bytes, width: shot.width, height: shot.height, transparentRatio: shot.transparentRatio },
    poke: {
      shot: { file: pokeShot.file, bytes: pokeShot.bytes, width: pokeShot.width, height: pokeShot.height, transparentRatio: pokeShot.transparentRatio },
      form: pokeForm,
    },
  };
  checks.menu = {
    anchorRect,
    placement,
    shot: menuShot,
    arcAbove: placement.arcAbove,
  };
  checks.fullscreen = { hidden: fullscreenHidden, restored: fullscreenRestored, form: formAfterFullscreen };
  checks.lock = { paused: pausedState?.paused === true, resumed: resumedState?.paused === false };
  checks.focus = { blocked: focusBlocked, visible: focusVisible };
  checks.human = {
    form: humanState?.form || '',
    backend: humanState?.backend || '',
    rendererBackend,
    maskReady: humanState?.maskReady === true,
    bounds: contentBoundsNow(),
  };
  checks.ok = Boolean(
    enter.ok && whaleState && whaleState.form === 'whale' && whaleState.backend === 'whale'
    && whaleState.maskReady === true && hit.center === true && hit.above === false && hit.corner === false
    && hit.windowMiddle === true && openBeforeToggle === true && closedByToggle === true && reopened === true
    && fullscreenHidden === true && fullscreenRestored === true && formAfterFullscreen === 'whale'
    && pausedState?.paused === true && resumedState?.paused === false && focusBlocked === 'focus'
    && humanState && humanState.form === 'human'
    // P68-S3：隐藏是原地 toggle，两次切换后 state.json 的 form / whale.x 一致。
    && checks.hideToggle.hit === true
    && checks.hideToggle.firstForm === 'whale' && checks.hideToggle.stateFirstForm === 'whale'
    && checks.hideToggle.stateWhaleX === checks.hideToggle.targetX
    && (checks.hideToggle.clamped || Math.abs(checks.hideToggle.targetX - checks.hideToggle.humanX) <= 2)
    && checks.hideToggle.secondForm === 'human' && checks.hideToggle.stateSecondForm === 'human'
    && checks.hideToggle.hidden === false
    && checks.hideToggle.stateWhaleXAfter === checks.hideToggle.stateWhaleX,
  );
  return { name: 'whale', ...shot, whale: checks.whale, poke: checks.whale.poke, menu: checks.menu, menuToggle: checks.menuToggle, hideToggle: checks.hideToggle, fullscreen: checks.fullscreen, lock: checks.lock, focus: checks.focus, human: checks.human, ok: checks.ok };
}

async function runScreenshotScenes() {  const ready = await waitRendererReady();
  if (!ready) log('警告：renderer 未回报 ready，仍尝试截图');
  await wait(600);
  const windowGuard = await windowSelfTest();
  const scenes = [];
  for (const name of SHOT_SCENES) {
    if (name === 'whale') {
      scenes.push(await runWhaleScene());
      continue;
    }
    // P68-S7：待机 5 方向（smoke --gaze-variants）走合成光标，不走 actionVideo。
    if (GAZE_SCENES[name]) {
      scenes.push(await runGazeScene(name));
      continue;
    }
    if (TOUCH_SCENES.has(name)) {
      scenes.push(await runTouchScene(name));
      continue;
    }
    if (GROUND_SCENES.has(name)) {
      scenes.push(await runGroundScene(name));
      continue;
    }
    if (name !== 'idle') send('pet:scene', name);
    else send('pet:scene', 'idle');
    await wait(SCENE_WAIT_MS[name] || 300);
    const file = path.join(SHOT_DIR, `face-${name}.png`);
    const captured = await captureTo(file);
    // P67-S5：每个场景顺带记皮肤状态（后端/动作/表情/参数偏离）；诊断用，不含用户数据。
    let skinState = null;
    try {
      skinState = await characterWindow.webContents.executeJavaScript(
        '(() => (window.PetSkin && typeof window.PetSkin.state === "function") ? window.PetSkin.state() : null)()',
        true,
      );
    } catch {}
    scenes.push({ name, ...captured, ...(skinState ? { skin: skinState } : {}) });
    // 诊断：只有 Live2D 后端才导出 #live2d canvas（逐帧后端该画布是空的，别生成误导证据）。
    if (rendererBackend === 'live2d' || (rendererBackend === 'hybrid' && lastRendererStats && lastRendererStats.hybridActiveLayer === 'live2d')) {
      try {
        const dataUrl = await characterWindow.webContents.executeJavaScript(
          "(() => { const c = document.getElementById('live2d'); return c && c.toDataURL ? c.toDataURL('image/png') : ''; })()",
          true,
        );
        if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/png;base64,')) {
          const canvasFile = path.join(SHOT_DIR, `live2d-${name}.png`);
          fs.writeFileSync(canvasFile, Buffer.from(dataUrl.slice('data:image/png;base64,'.length), 'base64'));
          scenes[scenes.length - 1].live2dFile = canvasFile;
        }
      } catch {}
    }
  }
  send('pet:scene', 'idle');
  // R4：真实驱动移动/打断/隐藏/离屏/单实例（全离屏假屏，不占用户桌面）。
  const groundTest = await runGroundMotionTest();
  // S3.5：one-shot 播完自动回 idle（click 是 10s 长片；只有帧包可用时才验，不拖慢老场景）。
  let oneShotRecovery = null;
  if (FRAME_PACK.ok) {
    // P68-S7：新包的 one-shot 不叫 click（stretch/scared/celebrate），按包内真实动作挑一个。
    const oneShotAction = (FRAME_PACK.actions.find((item) => item.oneShot === true && item.id !== 'click')
      || FRAME_PACK.actions.find((item) => item.oneShot === true)
      || { id: 'click' }).id;
    const recoveryStartedAt = Date.now();
    send('pet:scene', oneShotAction);
    await wait(400);
    const armed = lastFrameReport
      ? { action: lastFrameReport.action, oneShot: lastFrameReport.oneShot, reason: lastFrameReport.reason }
      : null;
    const recovered = await waitFrameAction('idle', 13000);
    oneShotRecovery = {
      ok: Boolean(armed && armed.action === oneShotAction && armed.oneShot === true && recovered.ok),
      action: oneShotAction,
      armed,
      recovered,
      ms: Date.now() - recoveryStartedAt,
      frame: lastFrameReport,
    };
  }
  // 依赖检查：默认路径不应加载 pixi / Cubism Core（帧包协议请求数也应为 7 次左右）。
  let dependencies = null;
  try {
    dependencies = await characterWindow.webContents.executeJavaScript(
      "({ pixi: typeof window.PIXI !== 'undefined', cubism: typeof window.Live2DCubismCore !== 'undefined', frames: typeof window.PetFrames !== 'undefined' })",
      true,
    );
  } catch {}
  // 命中自检：角色中心应可点、窗口角落应穿透（主进程用的就是 renderer 回传的 alpha 掩膜）。
  let hitTest = null;
  try {
    const cs = contentSizeNow();
    hitTest = {
      maskReady: Boolean(hitMask),
      center: hitTestCharacter(Math.round(cs.width / 2), Math.round(cs.height / 2)),
      corner: hitTestCharacter(3, 3),
    };
  } catch {}
  const first = scenes[0] || {};
  // P68-S4：home_pet 新指令/状态气泡离屏自检（--mind-selftest；默认不跑）。
  const mind = MIND_SELFTEST ? await runMindSelfTest() : null;
  // P68-B1：气泡自适应/头顶位置/尾巴离屏自检（--bubble-fit-dir；smoke --bubble-fit）。
  const bubbleFit = BUBBLE_FIT_DIR ? await runBubbleFitSelfTest() : null;
  // P68-B2：气泡跟随她移动离屏自检（--bubble-follow-dir；smoke --bubble-follow）。
  const bubbleFollow = BUBBLE_FOLLOW_DIR ? await runBubbleFollowSelfTest() : null;
  // P67-S5：皮肤切换/回退离屏自检（--skin-selftest）。
  const skinTest = SKIN_SELFTEST ? await runSkinSelfTest() : null;
  // P70-S5：混合后端分层/回退离屏自检（--hybrid-selftest）。
  const hybridTest = HYBRID_SELFTEST ? await runHybridSelfTest() : null;
  let reducedMotionPref = null;
  try {
    reducedMotionPref = await characterWindow.webContents.executeJavaScript(
      "window.matchMedia('(prefers-reduced-motion: reduce)').matches === true", true,
    );
  } catch {}
  console.log(`PET_SMOKE_JSON ${JSON.stringify({
    ok: scenes.length > 0,
    reducedMotion: reducedMotionPref,
    frameReducedMotion: lastRendererStats?.frameReducedMotion === true,
    file: first.file || '',
    width: first.width || 0,
    height: first.height || 0,
    bytes: first.bytes || 0,
    transparentRatio: first.transparentRatio || 0,
    rendererReady,
    phase: lastPetState.phase,
    bounds: characterWindow.getBounds(),
    contentBounds: characterWindow.getContentBounds(),
    contentSize: characterWindow.getContentSize(),
    windowSize: characterWindow.getSize(),
    windowVisible: characterWindow.isVisible(),
    windowOnScreen: isWindowOnScreen(),
    windowGuard,
    scenes,
    backend: rendererBackend || lastRendererStats?.backend || '',
    form: petForm,
    lastStartupWhale,
    whaleState: await readWhaleRendererState(),
    lastReactionLine,
    lastBubbleAdvance,
    rendererStats: lastRendererStats,
    frame: lastFrameReport,
    oneShotRecovery,
    groundTest,
    mind,
    bubbleFit,
    bubbleFollow,
    skinTest,
    hybridTest,
    dependencies,
    hitTest,
    coreRequests,
    packRequests,
    framePack: FRAME_PACK.ok
      ? { ok: true, id: FRAME_PACK.id, actions: FRAME_PACK.actions.map((item) => item.id), totalBytes: FRAME_PACK.totalBytes }
      : { ok: false, reason: FRAME_PACK.reason, detail: FRAME_PACK.detail },
    // P70-S5 phase 2：请求皮肤 vs 实际皮肤、回退原因（启动隔离 smoke / 诊断证据）。
    skinResolution: {
      requestedSkinId: SKIN_RESOLUTION.requestedId,
      activeSkinId: SKIN_RESOLUTION.activeId,
      activeSkinName: SKIN_RESOLUTION.activeName,
      fallback: SKIN_RESOLUTION.fallback === true,
      reason: SKIN_RESOLUTION.reason,
      packFallback: Boolean(FRAME_PACK.fallbackFrom),
      packFallbackReason: String(FRAME_PACK.fallbackReason || ''),
      effectiveBackend: effectiveBackendForActiveSkin(),
    },
  })}`);
}

async function runSkinSelfTest() {
  const readState = async () => {
    try {
      return await characterWindow.webContents.executeJavaScript(
        '(() => (window.PetSkin && typeof window.PetSkin.state === "function") ? window.PetSkin.state() : null)()',
        true,
      );
    } catch { return null; }
  };
  const setBackend = async (backend) => {
    const local = loadSettings();
    send('pet:config', {
      settings: { ...local, skin: { ...(local.skin || {}), id: SKIN_ID, backend, transitionMs: 200 } },
      model: rendererModel(),
    });
    // 200ms 淡出淡入 + 后端起停（Live2D 首帧可能 >1s）。
    await wait(1600);
  };
  const steps = [];
  const capture = async (name) => {
    const file = path.join(SHOT_DIR, `skin-${name}.png`);
    const shot = await captureTo(file);
    const state = await readState();
    steps.push({
      name,
      backend: rendererBackend || String(state?.backend || ''),
      skinBackend: String(state?.skin?.backend || ''),
      motion: String(state?.motion || ''),
      feetOffset: Math.round(Number(groundState.feetOffset) || 0),
      feetSource: String(groundState.feetSource || ''),
      transparentRatio: shot.transparentRatio,
      bytes: shot.bytes,
      file,
    });
    return shot;
  };
  const started = rendererBackend;
  await capture('live2d-start');
  await setBackend('frame');
  await capture('frame');
  await setBackend('live2d');
  await capture('live2d-back');
  await setBackend('frame');
  await capture('frame-back');
  const byName = (name) => steps.find((item) => item.name === name) || {};
  return {
    ok: true,
    startedBackend: started,
    steps,
    frame: byName('frame'),
    live2d: byName('live2d-back'),
    back: byName('frame-back'),
    feetSwitched: Math.abs(Number(byName('frame').feetOffset) - Number(byName('live2d-back').feetOffset)) >= 20,
  };
}

/**
 * P70-S5：混合后端离屏自检（--hybrid-selftest，默认不跑）。
 * 用真实 skin.backend=hybrid 跑：Live2D 待机 → 帧包 walk → 回 Live2D → 帧包 one-shot → 自动回 Live2D →
 * 表情；每一步记录真在台的层、动作/表情、脚底（主进程按当前掩膜量）与截图，供门禁/证据核对。
 */
async function runHybridSelfTest() {
  const readState = async () => {
    try {
      return await characterWindow.webContents.executeJavaScript(
        '(() => (window.PetSkin && typeof window.PetSkin.state === "function") ? window.PetSkin.state() : null)()',
        true,
      );
    } catch { return null; }
  };
  const waitLayer = async (layer, timeoutMs) => {
    const startedAt = Date.now();
    let state = null;
    while (Date.now() - startedAt < timeoutMs) {
      state = await readState();
      if (state && String(state.activeLayer || '') === layer) return { ok: true, state, ms: Date.now() - startedAt };
      await wait(120);
    }
    return { ok: false, state, ms: Date.now() - startedAt };
  };
  const waitSkin = async (skinId, backendExpect, timeoutMs) => {
    const startedAt = Date.now();
    let state = null;
    while (Date.now() - startedAt < timeoutMs) {
      state = await readState();
      const gotId = String(state && state.skin && state.skin.id || '');
      const gotBackend = String(state && state.backend || '');
      if (gotId === String(skinId) && (!backendExpect || gotBackend === String(backendExpect))) {
        return { ok: true, state, ms: Date.now() - startedAt };
      }
      await wait(120);
    }
    return { ok: false, state, ms: Date.now() - startedAt };
  };
  const shotDir = SHOT_DIR || path.join(DATA_DIR, 'tmp');
  const steps = [];
  const snap = async (name) => {
    const file = path.join(shotDir, `hybrid-${name}.png`);
    const shot = await captureTo(file);
    const state = await readState();
    const step = {
      name,
      backend: rendererBackend || String(state?.backend || ''),
      activeLayer: String(state?.activeLayer || ''),
      motion: String(state?.motion || ''),
      frameAction: String(state?.frameAction || ''),
      expression: String(state?.expression || ''),
      fallbackReason: String(state?.fallbackReason || (state?.hybrid && state.hybrid.fallbackReason) || ''),
      feetOffset: Math.round(Number(groundState.feetOffset) || 0),
      feetSource: String(groundState.feetSource || ''),
      transparentRatio: shot.transparentRatio,
      bytes: shot.bytes,
      file,
    };
    steps.push(step);
    return step;
  };
  await waitRendererReady();
  await wait(700);
  const idle = await snap('idle-live2d');
  // P70-S5 phase 2：方向（Live2D 转头）走生产 pet:cursor 通道（不另造测试接口）。
  let direction = null;
  const directionMode = SKIN.ok && SKIN.hybrid ? String(SKIN.hybrid.directions || '') : '';
  if (directionMode === 'live2d') {
    for (let i = 0; i < 6; i += 1) {
      send('pet:cursor', { x: 0.05, y: 0.5, inside: false, active: true, at: Date.now() });
      await wait(70);
    }
    await wait(240);
    const state = await readState();
    direction = {
      requested: 'left',
      activeLayer: String(state?.activeLayer || ''),
      direction: String(state?.hybrid && state.hybrid.direction || ''),
    };
    // 回中（front）；发几次让方位防抖门收敛。
    for (let i = 0; i < 4; i += 1) {
      send('pet:cursor', { x: 0.5, y: 0.5, inside: false, active: true, at: Date.now() });
      await wait(70);
    }
    await wait(240);
    direction.backDirection = String((await readState())?.hybrid?.direction || '');
  }
  // 帧包动作层：walk
  send('pet:scene', 'walk');
  await wait(900);
  const walk = await snap('walk-frame');
  // 回 Live2D 待机
  send('pet:scene', 'idle');
  await wait(900);
  const back = await snap('idle-back');
  // 帧包 one-shot：播完自动回 Live2D 待机
  const oneShot = FRAME_PACK.ok
    ? (FRAME_PACK.actions.find((item) => item.oneShot === true && item.id !== 'click')
      || FRAME_PACK.actions.find((item) => item.oneShot === true)
      || null)
    : null;
  let oneShotStart = null;
  let oneShotEnd = null;
  if (oneShot) {
    send('pet:scene', oneShot.id);
    await wait(500);
    oneShotStart = await snap('oneshot-frame');
    const recovered = await waitLayer('live2d', 9000);
    oneShotEnd = { ...(await snap('oneshot-back')), recovered: recovered.ok, recoveredMs: recovered.ms };
  }
  // 表情（pet:expression → hybrid.setExpression；是否走 Live2D 由 skin.hybrid.expressions 决定）
  let expression = null;
  if (SKIN.ok && SKIN.live2d.ok) {
    send('pet:expression', { expression: 'smile', seconds: 2 });
    await wait(600);
    expression = await snap('expression');
  }
  // P70-S5 phase 2：thinking 无 exp3 → 逐项回落帧包 expr-thinking，hold 结束回 Live2D 待机。
  let thinking = null;
  const expressionRoutes = SKIN.hybrid && SKIN.hybrid.expressionRoutes && typeof SKIN.hybrid.expressionRoutes === 'object'
    ? SKIN.hybrid.expressionRoutes : {};
  if (expressionRoutes.thinking === 'frame' || expressionRoutes.think === 'frame') {
    send('pet:expression', { expression: 'thinking', seconds: 2 });
    await wait(600);
    thinking = await snap('expression-thinking');
    const returned = await waitLayer('live2d', 4000);
    thinking.returned = returned.ok;
    thinking.returnedMs = returned.ms;
  }
  // 口型：talk-start/talk-end 走 hybrid mouth（live2d 时仍在 Live2D 实时层）。
  let mouth = null;
  if (SKIN.hybrid && String(SKIN.hybrid.mouth || '') === 'live2d') {
    send('pet:scene', 'talk-start');
    await wait(400);
    const talkingState = await readState();
    mouth = {
      talking: Boolean(talkingState?.hybrid && talkingState.hybrid.talking === true),
      activeLayer: String(talkingState?.activeLayer || ''),
      mouthMode: String(talkingState?.hybrid && talkingState.hybrid.mouth || ''),
    };
    send('pet:scene', 'talk-end');
    await wait(320);
    const stoppedState = await readState();
    mouth.ended = Boolean(stoppedState?.hybrid && stoppedState.hybrid.talking === false);
  }
  send('pet:scene', 'idle');
  await wait(600);
  const idleEnd = await snap('idle-final');

  // P72-S9：旧 genzai-whale/aboutme 跨皮肤链已移除；motion selftest 不再切旧皮肤，只记录当前仍为 genzai-v4 且旧候选不可用。
  let oldSkinSwitch = null;
  let fallbackChain = null;
  return {
    ok: Boolean(String(idle.activeLayer) === 'live2d' && String(walk.activeLayer) === 'frame'
      && String(back.activeLayer) === 'live2d'
      && (!direction || direction.direction === 'left')
      && (!thinking || thinking.returned === true)
      && (!mouth || (mouth.talking === true && mouth.ended === true))
      && (!oldSkinSwitch || (oldSkinSwitch.ok === true && oldSkinSwitch.restored === true))
      && (!fallbackChain || (fallbackChain.ok === true && fallbackChain.restored === true))),
    backend: rendererBackend || '',
    idle,
    walk,
    back,
    direction,
    oneShot: oneShot ? { id: oneShot.id, start: oneShotStart, end: oneShotEnd, returned: Boolean(oneShotEnd && oneShotEnd.recovered) } : null,
    expression,
    thinking,
    mouth,
    oldSkinSwitch,
    fallbackChain,
    align: SKIN.hybrid && SKIN.hybrid.align ? SKIN.hybrid.align : null,
    idleEnd,
    feetIdle: Number(idle.feetOffset) || 0,
    feetWalk: Number(walk.feetOffset) || 0,
    feetDelta: Math.abs(Number(idle.feetOffset) - Number(walk.feetOffset)),
    steps,
  };
}

async function runSoak(durationMs) {
  await waitRendererReady();
  await wait(500);
  const windowGuard = await windowSelfTest();
  const hiddenSoak = SOAK_HIDDEN === true;
  // P70-S7：隐藏态 soak 用真实 hide()（visibilitychange → renderer 暂停/释放变体 blob），
  // 不是把窗口放到屏外还继续出帧；结束前再显示回来截图，保证证据图不是空的。
  let hiddenAtStart = false;
  if (hiddenSoak && characterWindow && !characterWindow.isDestroyed()) {
    try { characterWindow.hide(); hiddenAtStart = true; } catch {}
    await wait(300);
  }
  const startedAt = Date.now();
  const samples = [];
  const take = () => {
    const sample = { atMs: Date.now() - startedAt, ...sampling(), renderer: lastRendererStats };
    samples.push(sample);
    log(`soak ${(sample.atMs / 1000).toFixed(0)}s cpu=${sample.cpu}% main=${sample.memMB}MB total=${sample.memTotalMB}MB windows=${sample.windowCount}${sample.characterHidden ? ' hidden' : ''} fps=${sample.renderer?.fps ?? '—'}`);
    return sample;
  };
  take();
  const timer = setInterval(take, 30000);
  timer.unref?.();
  await wait(durationMs);
  clearInterval(timer);
  take();
  const hiddenSamples = samples.filter((item) => item.characterHidden === true).length;
  let hiddenRestored = false;
  if (hiddenSoak && characterWindow && !characterWindow.isDestroyed()) {
    try { characterWindow.showInactive(); hiddenRestored = true; } catch {}
    await wait(800);
  }
  const finalFile = SHOT_FILE || path.join(SHOT_DIR || path.join(DATA_DIR, 'soak'), 'face-soak.png');
  const shot = await captureTo(finalFile);
  const cpuValues = samples.map((item) => item.cpu).filter((value) => Number.isFinite(value));
  const cpuAvg = cpuValues.length ? Number((cpuValues.reduce((a, b) => a + b, 0) / cpuValues.length).toFixed(2)) : null;
  const cpuMax = cpuValues.length ? Number(Math.max(...cpuValues).toFixed(2)) : null;
  const memMax = samples.reduce((max, item) => Math.max(max, item.memMB), 0);
  const memTotalMax = samples.reduce((max, item) => Math.max(max, item.memTotalMB), 0);
  const rendererMax = samples.reduce((max, item) => Math.max(max, item.rendererMB), 0);
  const windowsMax = samples.reduce((max, item) => Math.max(max, Number(item.windowCount) || 0), 0);
  const windowsMin = samples.length ? samples.reduce((min, item) => Math.min(min, Number(item.windowCount) || 0), Infinity) : 0;
  const processesMax = samples.reduce((max, item) => Math.max(max, Number(item.processCount) || 0), 0);
  const firstTotal = samples.length ? Number(samples[0].memTotalMB) || 0 : 0;
  const lastTotal = samples.length ? Number(samples[samples.length - 1].memTotalMB) || 0 : 0;
  console.log(`PET_SOAK_JSON ${JSON.stringify({
    ok: true,
    mode: hiddenSoak ? 'hidden' : 'visible',
    durationMs: Date.now() - startedAt,
    samples,
    cpuAvg,
    cpuMax,
    // 全进程私有内存峰值（app.getAppMetrics 合计）；主进程单列 memMaxMB。
    memMaxMB: memMax,
    memTotalMaxMB: memTotalMax,
    memTotalGrowthMB: Number((lastTotal - firstTotal).toFixed(1)),
    rendererMaxMB: rendererMax,
    windowsMax,
    windowsMin: Number.isFinite(windowsMin) ? windowsMin : 0,
    processesMax,
    hiddenAtStart,
    hiddenSamples,
    hiddenSamplesAll: hiddenSamples === samples.length,
    hiddenRestored,
    windowGuard,
    windowOnScreen: isWindowOnScreen(),
    backend: rendererBackend || lastRendererStats?.backend || '',
    renderer: lastRendererStats,
    ...shot,
  })}`);
}

function maybeTakeScreenshot() {
  if (!SHOT_FILE && !SHOT_DIR && !SOAK_MS) return;
  shotTimer = setTimeout(async () => {
    try {
      if (menuShotsDir) {
        try {
          menuTestResult = await runMenuShots();
        } catch (error) {
          menuTestResult = { ok: false, error: String(error?.message ?? error).slice(0, 300), shots: [], icons: [] };
        }
        console.log(`PET_MENU_JSON ${JSON.stringify(menuTestResult)}`);
      }
      if (SOAK_MS > 0) await runSoak(SOAK_MS);
      else if (SHOT_DIR) await runScreenshotScenes();
      else await runSingleShot();
    } catch (error) {
      console.log(`PET_SMOKE_JSON ${JSON.stringify({ ok: false, error: String(error?.message ?? error) })}`);
    } finally {
      app.quit();
    }
  }, 1200);
}

// ── 生命周期 ───────────────────────────────────────────────────────────────
app.isQuitting = false;
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!characterWindow || characterWindow.isDestroyed()) return;
    if (!characterWindow.isVisible()) characterWindow.showInactive();
    characterWindow.focus();
  });

/**
 * P72-S2 · 隔离动作图自检（只由 `--motion-selftest-out=<file>` 触发；真实桌面永远不会跑）：
 * 真 Electron 主进程 + 真实角色窗渲染层 + 夹具运行包（临时 data-dir / 临时 user-data-dir）。
 * 覆盖：节点循环→接边、命名路线、闸门硬打断矩阵、触摸意图、自动调度开关、坏边/坏循环/安全姿势坏回退、
 * pro→flash→pro、减少动效只显示锚点、旧 chain-runner 回退。结果 JSON 写 outFile；不改用户数据/设置。
 */
async function runMotionSelfTest(outFile) {
  const checks = [];
  const add = (name, ok, detail = '') => {
    checks.push({ name: String(name), ok: ok === true, detail: String(detail == null ? '' : detail).slice(0, 280) });
  };
  const rs = async () => {
    try {
      const value = await characterWindow.webContents.executeJavaScript('(window.PetMotion && window.PetMotion.snapshot && window.PetMotion.snapshot()) || null', true);
      return value && typeof value === 'object' ? value : null;
    } catch { return null; }
  };
  const poll = async (fn, timeoutMs, stepMs = 60) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if (await fn()) return true; } catch { /* ignore */ }
      await wait(stepMs);
    }
    try { return Boolean(await fn()); } catch { return false; }
  };
  const snap = () => (motionRuntime ? motionRuntime.snapshot() : null);
  const st = () => (motionRuntime ? motionRuntime.statusFields() : null);
  const pause = (ms) => wait(ms);
  try {
    add('renderer-ready', await waitRendererReady(20000) === true);
    let layer = null;
    await poll(async () => { layer = await rs(); return Boolean(layer); }, 8000, 150);
    add('renderer-motion-layer', Boolean(layer));
    add('pack-loaded', motionIsLive() === true, `${motionGraphInfo.packId}@${motionGraphInfo.rev} ${motionGraphInfo.reason}`);
    if (motionIsLive()) {
      add('ticker-running', Boolean(motionTimer));
      add('startup-pro', currentForm() === 'pro' && motionRuntime.state().form === 'pro', `${currentForm()} / ${motionRuntime.state().form}`);
      await pause(200);
      const startR = await rs();
      add('pro-no-video-layer', !startR || startR.visible !== true, startR && startR.visible);

      // 1) pro 子集：坐 → 沿已验收边到站；旧渲染器收到 action:sit；不显示视频层。
      const proReq = motionRequest('pose', 'sit', { force: true, reason: 'selftest' });
      add('pro-pose-accepted', proReq.ok === true && currentForm() === 'pro' && proReq.form === 'pro', JSON.stringify({ ok: proReq.ok, code: proReq.code, form: proReq.form, edge: proReq.startedEdgeId }));
      add('pro-pose-arrived', await poll(() => snap() && snap().mode === 'pose' && snap().poseId === 'sit', 3500), snap() && snap().poseId);
      add('pro-legacy-action', Boolean(motionLastProAction && motionLastProAction.action === 'sit'), motionLastProAction && motionLastProAction.action);
      add('pro-still-no-video-layer', ((await rs()) || {}).visible !== true);
      const back = motionRequest('pose', 'idle', { force: true, reason: 'selftest' });
      add('pro-back-requested', back.ok === true, back && back.code);
      await poll(() => snap() && snap().poseId === 'idle' && snap().mode === 'pose', 4000);

      // 2) pro 做不了的路线 → 自动切 flash → 真视频层边/循环播完 → 路线结束回 pro。
      //    用 pat-thanks（idle→idle-to-pat→pat 循环姿势→pat-to-idle→idle）：动态时长下 pat 按 loops 播整圈、边按 playbackRate 整段播完。
      const wake = motionRequest('route', 'pat-thanks', { force: true, entry: 'cut', reason: 'selftest' });
      add('route-switches-flash', wake.ok === true && currentForm() === 'flash' && motionRuntime.state().form === 'flash', JSON.stringify({ ok: wake.ok, code: wake.code, form: wake.form, switchedFor: wake.switchedFor }));
      const seen = { posePat: false, edge: '', edgeVideo: 0, loopPlaying: false, anchor: false, tempoEdge: null, cyclePlan: null, rendererRate: 0, rendererLoops: 0, rendererVideoLoop: null };
      const t0 = Date.now();
      while (Date.now() - t0 < 12000) {
        const s = snap();
        const r = await rs();
        const ts = motionIsLive() ? ((st() && st().tempo) || null) : null;
        if (s && s.poseId === 'pat' && s.mode === 'pose') {
          seen.posePat = true;
          if (!seen.cyclePlan && ts && ts.pose && ts.pose.poseId === 'pat') seen.cyclePlan = { isCycle: ts.pose.isCycle, loops: ts.pose.loops, holdMs: ts.pose.holdMs, playbackRate: ts.pose.playbackRate, cycleMs: ts.pose.cycleMs };
        }
        if (s && s.mode === 'edge' && !seen.tempoEdge && ts && ts.edge) seen.tempoEdge = { edgeId: ts.edge.edgeId, playbackRate: ts.edge.playbackRate, wallMs: ts.edge.wallMs, clipMs: ts.edge.clipMs };
        if (s && s.mode === 'edge' && ts && ts.edge && r && r.videoKind === 'edge' && r.edgeId === ts.edge.edgeId && r.tempo && !seen.edgePair) seen.edgePair = { edgeId: ts.edge.edgeId, planRate: ts.edge.playbackRate, rendererRate: r.tempo.playbackRate, wallMs: ts.edge.wallMs, clipMs: ts.edge.clipMs };
        if (r && r.visible && r.videoKind === 'edge' && r.edgeId) {
          seen.edge = r.edgeId;
          seen.edgeVideo = Math.max(seen.edgeVideo, r.videoWidth || 0);
          if (r.tempo && r.tempo.playbackRate) seen.rendererRate = r.tempo.playbackRate;
        }
        if (r && r.visible && r.videoKind === 'loop' && r.playing && r.videoWidth > 0) {
          seen.loopPlaying = true;
          if (r.tempo && r.tempo.isCycle && r.poseId === 'pat') { seen.rendererLoops = r.loopCycles || 0; seen.rendererVideoLoop = r.videoLoop; }
        }
        if (r && r.anchorSrc) seen.anchor = true;
        if (!motionRuntime || !snap().routeId) break;
        await wait(40);
      }
      add('route-started-on-pat', seen.posePat === true, JSON.stringify(seen.cyclePlan));
      add('flash-edge-video-played', Boolean(seen.edge) && seen.edgeVideo > 0, `${seen.edge} w=${seen.edgeVideo}`);
      add('flash-loop-video-played', seen.loopPlaying === true, JSON.stringify({ anchor: seen.anchor }));
      add('tempo-edge-plan-rate-wall', Boolean(seen.tempoEdge) && seen.tempoEdge.playbackRate >= 0.92 && seen.tempoEdge.playbackRate <= 1.18 && Math.abs(seen.tempoEdge.wallMs - Math.round(seen.tempoEdge.clipMs / seen.tempoEdge.playbackRate)) <= 1 && Boolean(seen.edgePair) && Math.abs(seen.edgePair.rendererRate - seen.edgePair.planRate) < 0.0001, JSON.stringify({ plan: seen.tempoEdge, pair: seen.edgePair }));
      add('tempo-cycle-pose-loops', Boolean(seen.cyclePlan) && seen.cyclePlan.isCycle === true && seen.cyclePlan.loops >= 1 && seen.cyclePlan.loops <= 4 && seen.cyclePlan.holdMs >= Math.ceil(seen.cyclePlan.loops * seen.cyclePlan.cycleMs / seen.cyclePlan.playbackRate) - 0.001 && seen.cyclePlan.playbackRate >= 0.94 && seen.cyclePlan.playbackRate <= 1.10 && seen.rendererLoops === seen.cyclePlan.loops && seen.rendererVideoLoop === false, JSON.stringify({ plan: seen.cyclePlan, rendererLoops: seen.rendererLoops, rendererVideoLoop: seen.rendererVideoLoop }));
      add('route-done-returns-pro', await poll(() => currentForm() === 'pro' && Boolean(motionRuntime) && motionRuntime.state().form === 'pro' && snap() && snap().routeId === '' && snap().poseId === 'idle', 5000), `${currentForm()} / ${motionRuntime && motionRuntime.state().form} / ${snap() && snap().poseId}`);
      add('return-pro-hides-layer', await poll(async () => { const r = await rs(); return Boolean(r) && r.visible !== true; }, 1800, 80));
      add('route-return-pro-action', Boolean(motionLastProAction && motionLastProAction.action === 'idle'), motionLastProAction && motionLastProAction.action);

      // 3) 再切 flash（路线 meal-rice），闸门硬打断矩阵：立即回 idle、不残留边/路线/半帧。
      const meal = motionRequest('route', 'meal-rice', { force: true, entry: 'cut', reason: 'selftest' });
      add('second-flash-switch', meal.ok === true && currentForm() === 'flash' && snap() && snap().routeId === 'meal-rice', JSON.stringify({ ok: meal.ok, code: meal.code, form: meal.form }));
      add('meal-edge-started', await poll(() => snap() && snap().mode === 'edge' && snap().edgeId === 'idle-to-eat', 1500));
      await pause(260);
      const mid = await rs();
      add('mid-route-edge-in-renderer', Boolean(mid && mid.visible && mid.mode === 'edge'), mid && `${mid.mode}:${mid.edgeId}`);
      const mealEdgePlan = (st() && st().tempo && st().tempo.edge) || null;
      const mealArrived = await poll(() => snap() && snap().mode === 'pose' && snap().poseId === 'eat', 3500, 30);
      const eatPlan = (st() && st().tempo && st().tempo.pose) || null;
      add('tempo-edge-arrives-with-ended-confirm', mealArrived === true && Boolean(mealEdgePlan) && mealEdgePlan.playbackRate >= 0.92 && mealEdgePlan.playbackRate <= 1.18 && Boolean(st().tempo.edge) === false, JSON.stringify({ edge: mealEdgePlan }));
      add('tempo-eat-cycle-plan', Boolean(eatPlan) && eatPlan.poseId === 'eat' && eatPlan.isCycle === true && eatPlan.loops >= 1 && eatPlan.loops <= 4 && eatPlan.holdMs >= Math.ceil(eatPlan.loops * eatPlan.cycleMs / eatPlan.playbackRate) - 0.001, JSON.stringify(eatPlan));
      const blockers = [
        ['drag', 'user-drag'], ['menu', 'menu-open'], ['fullscreen', 'fullscreen'], ['lock', 'lock-screen'],
        ['focus', 'focus-mode'], ['quiet', 'quiet'], ['hidden', 'hidden'], ['main-phase', 'focus-mode'], ['task', 'task-cancel'],
      ];
      let blockedAllOk = true;
      const blockerDetail = [];
      const matrixDiag = [];
      for (const [reason, expect] of blockers) {
        if (reason !== 'drag') { motionTestBlocked = ''; await pause(150); }
        if (snap().edgeId === '' && !snap().routeId) {
          // meal-rice 路线冷却 1000ms：上一轮被打断后等冷却到期再重起（被拒就继续等到能起）。
          const tWait = Date.now();
          let started = false;
          let lastCode = '';
          while (Date.now() - tWait < 2400) {
            const rr = motionRequest('route', 'meal-rice', { force: true, entry: 'cut', reason: 'selftest' });
            if (rr && rr.ok === true) { started = true; break; }
            lastCode = String((rr && rr.code) || '') + ':' + String((rr && rr.hint) || '').slice(0, 30);
            await pause(120);
          }
          await poll(() => snap() && snap().mode === 'edge', started ? 700 : 60);
          if (!started) matrixDiag.push(reason + ' restart-failed ' + lastCode + ' form=' + currentForm() + '/' + (motionRuntime && motionRuntime.state().form) + ' retTo=' + (motionReturnTo ? motionReturnTo.routeId : '-') + ' temp=' + JSON.stringify((st() && st().tempo && st().tempo.edge) || null).slice(0, 90));
        }
        motionTestBlocked = reason;
        const cutOk = await poll(() => snap() && snap().mode === 'pose' && snap().poseId === 'idle' && snap().edgeId === '' && snap().routeId === '' && snap().goalPoseId === '', 800, 30);
        const li = snap() && snap().lastInterrupt;
        await poll(async () => { const r = await rs(); return Boolean(r && r.visible && r.mode === 'pose' && r.poseId === 'idle' && r.edgeId === '' && r.videoKind !== 'edge'); }, 500, 25);
        const r = await rs();
        const clearRenderer = Boolean(r && r.visible && r.mode === 'pose' && r.poseId === 'idle' && r.edgeId === '' && r.videoKind !== 'edge');
        const okOne = cutOk && Boolean(li) && li.reason === expect && li.hard === true && clearRenderer;
        if (!okOne) { blockedAllOk = false; blockerDetail.push(`${reason}:cut=${cutOk},li=${li && li.reason},renderer=${r && `${r.mode}/${r.poseId}/${r.edgeId}/${r.videoKind}`}`); }
      }
      add('hard-interrupt-matrix', blockedAllOk, (blockerDetail.join(' | ') + ' || ' + matrixDiag.join(' ; ')).slice(0, 600));
      add('blocked-auto-off', Boolean(snap() && snap().auto === false && st() && st().autoRequested === false));
      // 闸门解除 + 电脑任务闸门停旧移动（步行/飞行不残留半截位移）。
      motionTestBlocked = '';
      await pause(180);
      const startX = characterWindow.getContentBounds().x;
      const moved = startMotionTo({ x: startX + 260, mode: 'taskbar', action: 'walk', speed: 80, reason: 'selftest-legacy-move', ignoreMainPhase: true });
      add('legacy-move-started-before-task', Boolean(moved && moved.ok === true && motion), JSON.stringify({ ok: moved && moved.ok, code: moved && moved.code }));
      motionTestBlocked = 'task';
      add('task-gate-stops-legacy-move', await poll(() => !motion, 900, 30));
      motionTestBlocked = '';
      await pause(220);

      // 4) 触摸意图：pat → pat-thanks 路线。（矩阵结束后已按 returnTo 回 pro；触摸接管只在 flash 视频层驱动时生效，先切回 flash）
      if (currentForm() !== 'flash') motionSwitchTo('flash', 'selftest-touch');
      await pause(250);
      const touch = motionTouchIntent('pat');
      add('touch-intent-pat', touch.ok === true && touch.kind === 'route' && touch.id === 'pat-thanks', JSON.stringify(touch));
      add('touch-route-running', await poll(() => snap() && snap().routeId === 'pat-thanks', 800));
      if (motionRuntime) motionRuntime.interrupt('override', { force: true });
      await pause(160);

      // 5) 自动调度（默认关；会话开启后按权重/优先级/冷却自己走边），关掉后保持静止。
      motionAutoOverride = true;
      motionHostTags = ['curious', 'happy'];
      const autoSeen = { edges: [], poses: [] };
      const tAuto = Date.now();
      let lastEdge = '';
      while (Date.now() - tAuto < 7200) {
        const s = snap();
        if (!s) break;
        if (s.edgeId && s.edgeId !== lastEdge) { lastEdge = s.edgeId; autoSeen.edges.push(s.edgeId); }
        if (s.mode === 'pose' && s.poseId && autoSeen.poses[autoSeen.poses.length - 1] !== s.poseId) autoSeen.poses.push(s.poseId);
        await wait(40);
      }
      add('auto-runs-edges', autoSeen.edges.length >= 1 && Boolean(snap() && snap().auto === true), JSON.stringify({ ...autoSeen, status: st() ? { auto: st().auto, autoRequested: st().autoRequested, autoAllowed: st().autoAllowed, blocked: st().blocked, runtimeReason: st().runtimeReason } : null }));
      motionAutoOverride = false;
      motionHostTags = [];
      if (motionRuntime) motionRuntime.interrupt('override', { force: true });
      await pause(650);
      const settle = snap();
      await pause(1200);
      const settle2 = snap();
      add('auto-off-stays', Boolean(settle2 && settle2.auto === false && settle2.mode === 'pose' && settle2.poseId === 'idle' && !settle2.edgeId && !settle2.routeId && settle && settle2.revision === settle.revision), `${settle && settle.revision}->${settle2 && settle2.revision}`);

      // 6) 坏边 / 坏循环（运行期解码失败）→ 剪掉重建回安全姿势，flash 仍可用。
      motionHandleAssetError('edge', 'idle-to-wave');
      await pause(140);
      add('bad-edge-pruned', Boolean(motionRuntime) && !motionRuntime.supports('edge', 'idle-to-wave') && st() && st().degraded === true && (st().removed.edges || []).includes('idle-to-wave'), JSON.stringify(st() && st().removed));
      add('bad-edge-safe-pose', Boolean(snap() && snap().poseId === 'idle' && snap().mode === 'pose'));
      motionHandleAssetError('loop', 'wave-loop');
      await pause(140);
      add('bad-loop-prunes-pose', Boolean(motionRuntime) && !motionRuntime.supports('pose', 'wave') && !(motionRuntime.catalog().routes || []).some((r) => r.id === 'wake-greet'), JSON.stringify(st() && st().removed));
      const afterPrune = await rs();
      add('pruned-still-plays-idle', Boolean(afterPrune && afterPrune.visible && afterPrune.poseId === 'idle' && afterPrune.loopId === 'idle-loop'));

      // 7) reduce motion：事件照走，只显示锚点静态图；运行时新计划 rate=1/零 jitter（cycle 1 圈、static 基础停留）；关掉恢复视频。
      motionTestReducedMotion = true;
      try { await characterWindow.webContents.executeJavaScript('window.PetMotion && window.PetMotion.setReducedMotion(true)', true); } catch { /* 下一步断言会报 */ }
      await pause(220);
      const rm = await rs();
      add('reduce-motion-anchor-only', Boolean(rm && rm.visible && rm.reducedMotion === true && rm.playing === false && rm.videoPaused === true && rm.anchorSrc), rm && `${rm.visible}/${rm.reducedMotion}/${rm.playing}/${rm.videoPaused}`);
      add('tempo-reduce-motion-flag', Boolean(st() && st().tempo && st().tempo.reducedMotion === true));
      if (motionRuntime) motionRuntime.interrupt('override', { force: true });
      await pause(320);
      const reducedPlan = (st() && st().tempo && st().tempo.pose) || null;
      add('tempo-reduced-plan-static', Boolean(reducedPlan) && reducedPlan.poseId === 'idle' && reducedPlan.isCycle === false && reducedPlan.holdMs === 3200 && reducedPlan.playbackRate === 1 && reducedPlan.dwellMult === 1 && Boolean(reducedPlan.jitter) && reducedPlan.jitter.dwell === 0 && reducedPlan.jitter.rate === 0 && reducedPlan.reducedMotion === true, JSON.stringify(reducedPlan));
      motionTestReducedMotion = false;
      try { await characterWindow.webContents.executeJavaScript('window.PetMotion && window.PetMotion.setReducedMotion(false)', true); } catch { /* 下一步断言会报 */ }
      await poll(async () => { const r = await rs(); return Boolean(r && r.reducedMotion === false && r.playing === true); }, 1800, 80);
      const rm2 = await rs();
      add('reduce-motion-restored', Boolean(rm2 && rm2.reducedMotion === false && rm2.playing === true));

      // 8) 安全姿势素材也坏 → 整包 fatal → 回 pro/旧路径；旧 chain-runner 仍可用。
      motionHandleAssetError('loop', 'idle-loop');
      await pause(220);
      add('fatal-falls-back-pro', motionRuntime === null && motionGraphInfo.enabled === false && currentForm() === 'pro' && petForm !== 'whale', `${currentForm()} / ${motionGraphInfo.reason}`);
      add('fatal-hides-video-layer', await poll(async () => { const r = await rs(); return Boolean(r) && r.visible !== true; }, 1800, 80));
      const legacy = startActionChain('wake-greet-sit');
      add('legacy-chain-runner-after-fallback', Boolean(legacy && legacy.ok === true && actionChain), JSON.stringify({ ok: legacy && legacy.ok, code: legacy && legacy.code, form: legacy && legacy.form }));
      abortActionChain('override');
      await pause(160);
      add('legacy-chain-stopped', !actionChain, Boolean(actionChain));
      add('motion-disabled-legacy-directive-null', motionDirectiveTry('chain:desk-corner-rice') === null);
    }
  } catch (error) {
    add('selftest-exception', false, String(error && error.stack || error));
  }
  const ok = checks.length > 0 && checks.every((c) => c.ok);
  let finalReport = null;
  try { finalReport = motionStatusReport(); } catch { /* ignore */ }
  try {
    fs.writeFileSync(outFile, JSON.stringify({
      ok, at: Date.now(), checks,
      pack: { enabled: motionGraphInfo.enabled, reason: motionGraphInfo.reason, packId: motionGraphInfo.packId, graphRev: motionGraphInfo.rev },
      final: finalReport,
    }, null, 2));
  } catch (error) { log(`动作图自检写结果失败：${String(error && error.message || error)}`); }
  log(`动作图隔离自检：${ok ? '通过' : '失败'}（${checks.filter((c) => c.ok).length}/${checks.length}）`);
  setTimeout(() => { try { app.exit(ok ? 0 : 1); } catch { app.quit(); } }, 250);
}

/**
 * P72-S2 后续 · 真实候选包（data/pet/packs/flash-next, r17-2）只读隔离验收（只由 --realpack-selftest-out 触发）。
 * 临时 data-dir / 临时 user-data-dir + --motion-graph-dir 指向真实 pack（只读；协议只读该目录，不写入）；不启动真实桌宠实例。
 * 覆盖：装载(degraded=false, 47 素材) / greet-wave 路线（真实透明 WebM 边+cycle 循环+ended 确认+回 pro） /
 * 417ms fallback 边 idle→walk/idle→eat/idle→work 真切换+ended 到站不卡死 / loop-walk 循环 + walk→idle 回程 /
 * tempo 动态（happy 1.18× 提前、sad 0.92× 延后到站、cycle 计划 loops/loopRate/holdMs）；截 2–3 张关键帧到 outFile 同目录。
 */
/**
 * P72-S2 后续 · 第二次真机反馈隔离验收（只由 --uiux2-selftest-out 触发；真实 flash/genzai-v4 旧帧素材只读复制 + 真实 flash-next 只读引用）。
 * 覆盖：computer-task 自动 flash 由 motion idle-loop 单层接管；act/pose 旧动作名（walk/pat/eat-rice/happy/wave/pat）→ 动作图 flash 单层新视频+seconds 回 idle；
 * 菜单开着时轻点=关菜单不反应、按住拖动=立即关菜单并跟手；拖动中形态/尺寸变化（flash 571×647→pro 331×375）重算抓取偏移不跳、松手脚底落地面；
 * 电脑权限图标：未授权=授权 / 有待确认=进权限页 / 已授权再点=直接收回并中止任务+toast。
 */
/**
 * P72-S9 隔离启动核对（只由显式 --s9-selftest-out 触发；临时 data/user-data；真实 data 只读复制）：
 *  full：pro genzai-v4 正常、flash 经 flash-next motion-only 单层新视频、水彩鲸存在、motion fallback→pro；
 *  empty：无任何皮肤/包（旧回退已删）→ placeholder 占位不白屏，flash 请求明确失败；
 *  no-pro：只有 flash-next 动作图（无 genzai-v4）→ placeholder pro 启动不白屏，flash-next flash 可用，fallback 回 placeholder。
 */
async function runS9SelfTest(outFile) {
  const mode = String(S9_SELFTEST_MODE || 'full');
  const checks = []; const shots = []; const record = { mode };
  const add = (name, ok, detail = '') => { checks.push({ name: String(name), ok: ok === true, detail: String(detail == null ? '' : detail).slice(0, 1800) }); };
  const outDir = path.dirname(outFile);
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const readUi = async () => {
    try {
      return await characterWindow.webContents.executeJavaScript(`(function(){
        function cs(el){ if(!el) return null; var c=getComputedStyle(el); return { visibility:c.visibility, opacity:c.opacity, display:c.display }; }
        var stage=document.getElementById('stage'); var layer=document.getElementById('pet-motion-layer'); var video=layer?layer.querySelector('video'):null; var pm=window.PetMotion;
        var canvases=['fish','live2d','stage'].map(function(id){var e=document.getElementById(id); if(!e) return null; var r=e.getBoundingClientRect(); return {id:id,w:Math.round(r.width),h:Math.round(r.height)};}).filter(Boolean);
        return { inner:[innerWidth,innerHeight], htmlClass:String(document.documentElement.className||''), bodyClass:String(document.body.className||''), stage:cs(stage), layerOn:!!(layer&&layer.classList.contains('on')), layerDisplay:layer?getComputedStyle(layer).display:'', snap:pm?pm.snapshot():null, video:video?{src:video.getAttribute('src')||'',width:video.videoWidth,height:video.videoHeight,currentTime:video.currentTime,duration:video.duration,paused:video.paused}:null, canvases:canvases };
      })()`, true);
    } catch { return null; }
  };
  const capture = async (name) => {
    try {
      const image = await characterWindow.webContents.capturePage();
      const png = image.toPNG(); fs.writeFileSync(path.join(outDir, `${name}.png`), png);
      const bmp = image.getBitmap(); let visible = 0; for (let i = 3; i < bmp.length; i += 4) if (bmp[i] > 16) visible += 1;
      const sz = image.getSize();
      shots.push({ name, ok: true, bytes: png.length, width: sz.width, height: sz.height, visiblePixels: visible });
      return { visible, bytes: png.length, width: sz.width, height: sz.height };
    } catch (error) { shots.push({ name, ok: false, error: String(error && error.message || error).slice(0, 120) }); return null; }
  };
  const poll = async (fn, ms = 10000, step = 80) => { const end = Date.now() + ms; let last = null; while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch { /* ignore */ } await sleepMs(step); } return last; };
  const stageVisible = (ui) => Boolean(ui && ui.stage && ui.stage.visibility === 'visible' && Number(ui.stage.opacity) > 0.5 && ui.layerOn !== true);
  const motionSingle = (ui, pose = 'idle') => Boolean(ui && ui.layerOn && /\bpet-motion-active\b/.test(`${ui.htmlClass} ${ui.bodyClass}`) && ui.stage && ui.stage.visibility === 'hidden' && ui.snap && ui.snap.visible === true && ui.snap.poseId === pose && ui.snap.playing === true && ui.video && ui.video.width > 0);
  try {
    const ready = await waitRendererReady(22000);
    add('renderer-ready', ready === true);
    await sleepMs(500);
    record.init = { mode, form: currentForm(), petForm, requestedSkin: REQUESTED_SKIN_ID, skinId: SKIN_RESOLUTION.activeId, skinOk: Boolean(SKIN && SKIN.ok), framePackOk: Boolean(FRAME_PACK && FRAME_PACK.ok), framePackId: FRAME_PACK && FRAME_PACK.id || '', proId: PRO_CONTEXT && PRO_CONTEXT.id || '', flash: FLASH_CONTEXT ? { id: FLASH_CONTEXT.id, motionOnly: FLASH_CONTEXT.motionOnly === true } : null, flashAvailable: flashAvailable(), flashReason: flashReasonNow(), motionLive: motionIsLive(), motionReason: motionGraphInfo.reason || '', motionPackId: motionGraphInfo.packId || '', rendererBackend, modelBuiltin: Boolean(MODEL) };
    if (mode === 'full') {
      // 1) 当前 pro（genzai-v4）正常显示
      const uiPro = await poll(async () => { const b = rendererBackend; const ui = await readUi(); return (b && !['placeholder', 'mesh'].includes(b) && stageVisible(ui)) ? ui : null; }, 16000, 150);
      const capPro = await capture('s9-pro-genzai-v4');
      add('s9-pro-genzai-v4-normal-visible', currentForm() === 'pro' && SKIN_RESOLUTION.activeId === 'genzai-v4' && Boolean(SKIN && SKIN.ok && FRAME_PACK && FRAME_PACK.ok) && motionIsLive() && ['frame', 'live2d', 'hybrid'].includes(rendererBackend) && Boolean(uiPro) && Boolean(capPro && capPro.visible > 100), JSON.stringify({ form: currentForm(), active: SKIN_RESOLUTION.activeId, backend: rendererBackend, framePack: FRAME_PACK && FRAME_PACK.id, live2dOk: Boolean(SKIN && SKIN.live2d && SKIN.live2d.ok), motion: motionGraphInfo.packId, cap: capPro, ui: uiPro && { inner: uiPro.inner, htmlClass: uiPro.htmlClass, stage: uiPro.stage, layerOn: uiPro.layerOn } }));
      record.pro = { form: currentForm(), active: SKIN_RESOLUTION.activeId, backend: rendererBackend, cap: capPro };
      // 2) 新 flash：仅 flash-next motion-only（旧 packs/flash、skins/flash 不存在）
      const oldFlashGone = !fs.existsSync(path.join(DATA_DIR, 'packs', 'fl' + 'ash')) && !fs.existsSync(path.join(DATA_DIR, 'skins', 'fl' + 'ash'));
      const sw = setSkinForm('flash', 's9-selftest');
      const uiFlash = await poll(async () => { const ui = await readUi(); return motionSingle(ui, 'idle') && Number(ui.video && ui.video.currentTime) > 0.02 ? ui : null; }, 18000, 100);
      const capFlash = await capture('s9-flash-next-motion');
      const flashCtxOk = FLASH_CONTEXT && FLASH_CONTEXT.motionOnly === true && FLASH_CONTEXT.id === 'flash-next';
      add('s9-flash-next-motion-only-single-video-playing', Boolean(sw && sw.ok === true) && oldFlashGone && currentForm() === 'flash' && flashCtxOk && flashAvailable() && motionRuntime && motionRuntime.state().form === 'flash' && motionIsLive() && motionSingle(uiFlash, 'idle') && Boolean(capFlash && capFlash.visible > 100), JSON.stringify({ sw, oldFlashGone, form: currentForm(), flashCtx: FLASH_CONTEXT && { id: FLASH_CONTEXT.id, motionOnly: FLASH_CONTEXT.motionOnly, dir: FLASH_CONTEXT.packDir }, flashAvailable: flashAvailable(), backend: rendererBackend, lastRender: motionRuntime && motionRuntime.lastRender(), cap: capFlash, ui: uiFlash }));
      record.flash = { form: currentForm(), flashCtx: FLASH_CONTEXT && { id: FLASH_CONTEXT.id, motionOnly: FLASH_CONTEXT.motionOnly, packDir: FLASH_CONTEXT.packDir }, backend: rendererBackend, cap: capFlash, ui: uiFlash };
      // 3) 水彩小鲸鱼仍在且可切
      const whaleFilesOk = ['whale.png', 'whale-blink.png', 'whale.json'].every((n) => fs.existsSync(path.join(DATA_DIR, 'whale', n)));
      const we = enterWhaleForm('s9-selftest');
      const whaleUi = await poll(async () => { if (petForm !== 'whale' || rendererBackend !== 'whale') return null; const ui = await readUi(); return ui; }, 9000, 120);
      const capWhale = await capture('s9-whale-watercolor');
      add('s9-watercolor-whale-present-and-switchable', whaleFilesOk && Boolean(we && we.ok !== false) && petForm === 'whale' && currentForm() === 'whale' && Boolean(capWhale && capWhale.visible > 30), JSON.stringify({ whaleFilesOk, we, petForm, form: currentForm(), backend: rendererBackend, cap: capWhale, ui: whaleUi && { inner: whaleUi.inner, stage: whaleUi.stage, layerOn: whaleUi.layerOn } }));
      record.whale = { whaleFilesOk, we, form: currentForm(), backend: rendererBackend, cap: capWhale };
      const rh = restoreHumanForm('s9-selftest');
      await poll(async () => { if (currentForm() === 'pro' && petForm === 'human' && stageVisible(await readUi())) return true; return null; }, 14000, 120);
      record.restored = { form: currentForm(), petForm, active: SKIN_RESOLUTION.activeId, backend: rendererBackend };
      // 4) 新 flash 后动作图失效（坏包模拟）→ 回当前 pro（genzai-v4），不白屏、不留 flash 空舞台
      const sw2 = setSkinForm('flash', 's9-fallback-setup');
      const uiFlash2 = await poll(async () => { const ui = await readUi(); return motionSingle(ui, 'idle') ? ui : null; }, 18000, 100);
      const fallbackBeforeOk = Boolean(sw2 && sw2.ok === true) && Boolean(uiFlash2) && currentForm() === 'flash' && motionIsLive();
      motionFallbackToLegacy('s9-bad-pack');
      const uiFallback = await poll(async () => { const ui = await readUi(); return (currentForm() === 'pro' && stageVisible(ui) && ui.video && ui.layerOn !== true) ? ui : null; }, 14000, 120);
      await sleepMs(500);
      const capFallback = await capture('s9-fallback-bad-motion-to-pro');
      add('s9-motion-fallback-flash-to-current-pro-no-white-screen', fallbackBeforeOk && currentForm() === 'pro' && petForm === 'human' && SKIN_RESOLUTION.activeId === 'genzai-v4' && motionRuntime === null && motionGraphInfo.enabled === false && flashAvailable() === false && Boolean(uiFallback) && stageVisible(uiFallback) && !uiFallback.layerOn && Boolean(capFallback && capFallback.visible > 100) && ['frame', 'live2d', 'hybrid'].includes(rendererBackend), JSON.stringify({ fallbackBeforeOk, form: currentForm(), active: SKIN_RESOLUTION.activeId, motionRuntimeNull: motionRuntime === null, motionGraphEnabled: motionGraphInfo.enabled, flashAvailable: flashAvailable(), backend: rendererBackend, cap: capFallback, ui: uiFallback && { inner: uiFallback.inner, stage: uiFallback.stage, layerOn: uiFallback.layerOn, htmlClass: uiFallback.htmlClass } }));
      record.fallback = { form: currentForm(), active: SKIN_RESOLUTION.activeId, backend: rendererBackend, motionEnabled: motionGraphInfo.enabled, flashAvailable: flashAvailable(), cap: capFallback };
    } else if (mode === 'empty') {
      // 无任何皮肤/帧包/动作图/旧回退：只能 placeholder 占位，不崩不白屏；请求 flash 明确失败。
      const uiEmpty = await poll(async () => { const ui = await readUi(); return (rendererBackend === 'placeholder' && ui) ? ui : null; }, 16000, 150);
      const capEmpty = await capture('s9-empty-placeholder');
      const swBad = setSkinForm('flash', 's9-empty');
      const swBad2 = motionSwitchTo('flash', 's9-empty');
      add('s9-empty-no-legacy-assets-falls-to-placeholder-no-white-screen', currentForm() === 'pro' && !(PRO_CONTEXT && PRO_CONTEXT.framePack && PRO_CONTEXT.framePack.ok) && !FLASH_CONTEXT && motionIsLive() === false && rendererBackend === 'placeholder' && Boolean(uiEmpty) && Boolean(capEmpty && capEmpty.visible > 100) && swBad && swBad.ok === false && swBad.code === 'PET_FORM_FLASH_UNAVAILABLE' && swBad2 && swBad2.ok === false, JSON.stringify({ form: currentForm(), proId: PRO_CONTEXT && PRO_CONTEXT.id, frameOk: Boolean(FRAME_PACK && FRAME_PACK.ok), flashContext: null, motionLive: motionIsLive(), motionReason: motionGraphInfo.reason, backend: rendererBackend, cap: capEmpty, ui: uiEmpty && { inner: uiEmpty.inner, stage: uiEmpty.stage, layerOn: uiEmpty.layerOn, htmlClass: uiEmpty.htmlClass }, swBad, swBad2 }));
      record.empty = { form: currentForm(), backend: rendererBackend, cap: capEmpty, swBad, swBad2 };
    } else if (mode === 'no-pro') {
      // 只有 flash-next 动作图、没有 genzai-v4：pro 启动→placeholder；flash 用 motion-only 正常播；fallback 回 placeholder。
      const uiNoPro = await poll(async () => { const ui = await readUi(); return (rendererBackend === 'placeholder' && ui) ? ui : null; }, 16000, 150);
      const capNoPro = await capture('s9-no-pro-placeholder');
      const swToFlash = motionSwitchTo('flash', 's9-no-pro');
      const uiFlashNoPro = await poll(async () => { const ui = await readUi(); return motionSingle(ui, 'idle') ? ui : null; }, 18000, 100);
      const capFlashNoPro = await capture('s9-no-pro-flash-next');
      const okFlash = Boolean(swToFlash && swToFlash.ok === true) && currentForm() === 'flash' && FLASH_CONTEXT && FLASH_CONTEXT.motionOnly === true && Boolean(uiFlashNoPro) && Boolean(capFlashNoPro && capFlashNoPro.visible > 100);
      motionFallbackToLegacy('s9-no-pro-fallback');
      const uiBackPlaceholder = await poll(async () => { const ui = await readUi(); return (currentForm() === 'pro' && rendererBackend === 'placeholder' && ui && ui.layerOn !== true) ? ui : null; }, 12000, 120);
      await sleepMs(700);
      const capBackNoPro = await capture('s9-no-pro-fallback-placeholder');
      add('s9-no-pro-flash-next-works-and-fallback-to-placeholder', okFlash && Boolean(uiNoPro) && Boolean(capNoPro && capNoPro.visible > 100) && Boolean(uiBackPlaceholder) && currentForm() === 'pro' && motionRuntime === null && Boolean(capBackNoPro && capBackNoPro.visible > 100), JSON.stringify({ initialBackend: 'placeholder', capNoPro, swToFlash, okFlash, capFlashNoPro, fallbackBackend: rendererBackend, form: currentForm(), capBackNoPro, uiNoPro: uiNoPro && { stage: uiNoPro.stage, layerOn: uiNoPro.layerOn }, uiFlash: uiFlashNoPro && { snap: uiFlashNoPro.snap && { poseId: uiFlashNoPro.snap.poseId, visible: uiFlashNoPro.snap.visible, playing: uiFlashNoPro.snap.playing }, stage: uiFlashNoPro.stage, layerOn: uiFlashNoPro.layerOn } }));
      record.noPro = { form: currentForm(), backend: rendererBackend, swToFlash, okFlash, capNoPro, capFlashNoPro, capBackNoPro };
    } else {
      add('s9-mode-known', false, `unknown mode ${mode}`);
    }
  } catch (error) {
    add('s9-selftest-exception', false, String(error && error.stack || error).slice(0, 1200));
  }
  const passed = checks.filter((c) => c.ok).length;
  const ok = passed === checks.length && checks.length > 0;
  try { fs.writeFileSync(outFile, JSON.stringify({ ok, at: new Date().toISOString(), mode, checks, shots, record }, null, 2)); } catch { /* ignore */ }
  add('screenshots-captured', shots.length > 0 && shots.every((s) => s.ok));
  try { fs.writeFileSync(outFile, JSON.stringify({ ok, at: new Date().toISOString(), mode, checks, shots, record }, null, 2)); } catch { /* ignore */ }
  app.exit(ok ? 0 : 1);
}

async function runUiUx2SelfTest(outFile) {
  const checks = [];
  const add = (name, ok, detail = '') => { checks.push({ name: String(name), ok: ok === true, detail: String(detail == null ? '' : detail).slice(0, 1600) }); };
  const shots = [];
  const record = {};
  const outDir = path.dirname(outFile);
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const snap = () => (motionRuntime && !motionRuntime.state().dead ? motionRuntime.snapshot() : null);
  const capture = async (name) => {
    try {
      const image = await characterWindow.webContents.capturePage();
      const size = image.getSize();
      const png = image.toPNG();
      fs.writeFileSync(path.join(outDir, `${name}.png`), png);
      shots.push({ name, ok: true, bytes: png.length, width: size.width, height: size.height });
      return true;
    } catch (error) { shots.push({ name, ok: false, error: String(error && error.message || error).slice(0, 100) }); return false; }
  };
  const readUi = async () => {
    try {
      return await characterWindow.webContents.executeJavaScript(`(function(){
        function cs(el){ if(!el) return null; var c=getComputedStyle(el); return { visibility:c.visibility, opacity:c.opacity, pointerEvents:c.pointerEvents, display:c.display, zIndex:c.zIndex }; }
        var stage=document.getElementById('stage'); var layer=document.getElementById('pet-motion-layer'); var video=layer?layer.querySelector('video'):null; var pm=window.PetMotion;
        return { innerWidth:innerWidth, innerHeight:innerHeight, dpr:devicePixelRatio, htmlClass:String(document.documentElement.className||''), bodyClass:String(document.body.className||''), stage:cs(stage), layer:cs(layer), layerOn:!!(layer&&layer.classList.contains('on')), video:video?{src:video.getAttribute('src')||'', width:video.videoWidth, height:video.videoHeight, currentTime:video.currentTime, duration:video.duration, playbackRate:video.playbackRate, paused:video.paused, loop:video.loop}:null, diag:pm&&typeof pm.diag==='function'?pm.diag():null, snap:pm?pm.snapshot():null };
      })()`, true);
    } catch { return null; }
  };
  const pollUi = async (pred, timeoutMs = 4000, stepMs = 60) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) { last = await readUi(); try { if (last && pred(last)) return last; } catch { /* ignore */ } await sleepMs(stepMs); }
    return last;
  };
  const classActive = (ui) => Boolean(ui && /\bpet-motion-active\b/.test(`${ui.htmlClass} ${ui.bodyClass}`));
  const stageVisible = (ui) => Boolean(ui && ui.stage && ui.stage.visibility === 'visible' && Number(ui.stage.opacity) > 0.99);
  const stageHidden = (ui) => Boolean(ui && ui.stage && ui.stage.visibility === 'hidden' && Number(ui.stage.opacity) < 0.01);
  const singleMotion = (ui) => Boolean(ui && ui.layerOn && classActive(ui) && stageHidden(ui) && ui.layer && ui.layer.display !== 'none');
  const gestureState = async () => { try { return await characterWindow.webContents.executeJavaScript('(window.PetGestureState ? window.PetGestureState() : null)', true); } catch { return null; } };
  const reactionsOf = (g) => (g && g.machine && g.machine.total ? Number(g.machine.total.reactions) || 0 : -1);
  const waitMenuOpenState = async (want, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const g = await gestureState();
      if (g && (g.menuOpen === true) === want) return true;
      await sleepMs(50);
    }
    return false;
  };
  const waitSnap = async (pred, timeoutMs = 24000, stepMs = 80) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { const s = snap(); try { if (s && pred(s)) return true; } catch { /* ignore */ } await sleepMs(stepMs); }
    return false;
  };
  const waitUntil = async (fn, timeoutMs = 3000, stepMs = 50) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { try { if (await fn()) return true; } catch { /* ignore */ } await sleepMs(stepMs); }
    return false;
  };
  try {
    add('renderer-ready', (await waitRendererReady(20000)) === true);
    await pollUi((ui) => Boolean(ui && ui.snap), 8000, 150);
    await sleepMs(700);
    add('pack-real-loaded', motionIsLive() === true && motionGraphInfo.packId === 'flash-next-graph' && motionGraphInfo.degraded === false && motionPackState && motionPackState.assets && motionPackState.assets.length === 47, JSON.stringify({ packId: motionGraphInfo.packId, rev: motionGraphInfo.rev, degraded: motionGraphInfo.degraded, assets: motionPackState && motionPackState.assets && motionPackState.assets.length, form: currentForm(), backend: rendererBackend }));

    // ── 1) 电脑任务开始自动切 flash：由 motion idle-loop 单层接管（旧层隐藏），结束自动回 pro 恢复旧层 ──
    const swFlashTask = setSkinForm('flash', 'computer-task');
    const uiTaskFlash = await pollUi((ui) => Boolean(ui && currentForm() === 'flash' && singleMotion(ui) && ui.snap && ui.snap.mode === 'pose' && ui.snap.poseId === 'idle' && ui.video && ui.video.width > 0 && Number(ui.video.currentTime) > 0.05), 5000, 60);
    await capture('uiux2-computer-task-flash');
    add('computer-task-flash-motion-idle-single-layer', Boolean(swFlashTask && swFlashTask.ok === true && swFlashTask.changed === true) && currentForm() === 'flash' && singleMotion(uiTaskFlash) && Boolean(uiTaskFlash && uiTaskFlash.snap && uiTaskFlash.snap.poseId === 'idle') && Boolean(uiTaskFlash && uiTaskFlash.video && uiTaskFlash.video.width === 448 && uiTaskFlash.video.height === 560), JSON.stringify({ sw: swFlashTask && { ok: swFlashTask.ok, changed: swFlashTask.changed }, form: currentForm(), ui: uiTaskFlash && { inner: [uiTaskFlash.innerWidth, uiTaskFlash.innerHeight], htmlClass: uiTaskFlash.htmlClass, stage: uiTaskFlash.stage, layerOn: uiTaskFlash.layerOn, video: uiTaskFlash.video, snap: uiTaskFlash.snap && { mode: uiTaskFlash.snap.mode, poseId: uiTaskFlash.snap.poseId, visible: uiTaskFlash.snap.visible } } }));
    const swProTask = setSkinForm('pro', 'computer-task-end');
    const uiTaskPro = await pollUi((ui) => Boolean(ui && currentForm() === 'pro' && !ui.layerOn && stageVisible(ui) && !classActive(ui)), 5000, 60);
    add('computer-task-end-restores-pro-stage', Boolean(swProTask && swProTask.ok === true) && currentForm() === 'pro' && Boolean(uiTaskPro) && uiTaskPro.layerOn === false && stageVisible(uiTaskPro) && !classActive(uiTaskPro), JSON.stringify({ sw: swProTask && { ok: swProTask.ok, changed: swProTask.changed }, form: currentForm(), ui: uiTaskPro && { inner: [uiTaskPro.innerWidth, uiTaskPro.innerHeight], stage: uiTaskPro.stage, layerOn: uiTaskPro.layerOn } }));
    await sleepMs(250);

    // ── 2) act/pose 旧动作名 → 动作图主路径（自动切 flash 单层新视频；seconds 到点回 idle）──
    const cases = [
      { kind: 'act', motion: 'walk', seconds: 2, target: 'walk', shot: 'uiux2-act-walk' },
      { kind: 'act', motion: 'pat', seconds: 2, target: 'pat', shot: 'uiux2-act-pat' },
      { kind: 'act', motion: 'eat-rice', seconds: 2, target: 'eat', shot: 'uiux2-act-eat-rice' },
      { kind: 'pose', motion: 'happy', seconds: 2, target: 'play', shot: 'uiux2-pose-happy' },
      { kind: 'pose', motion: 'wave', seconds: 2, target: 'wave', shot: 'uiux2-pose-wave' },
      { kind: 'pose', motion: 'pat', seconds: 2, target: 'pat', shot: 'uiux2-pose-pat' },
    ];
    let directiveId = 5100;
    const results = [];
    record.directives = results;
    for (const c of cases) {
      const t0 = Date.now();
      lastDirectiveAck = null;
      applyPetDirective({ id: ++directiveId, kind: c.kind, motion: c.motion, seconds: c.seconds });
      const ack = lastDirectiveAck ? { ...lastDirectiveAck } : null;
      const ackOk = Boolean(ack && ack.ok === true && ack.backend === 'motion' && ack.mode === 'pose' && ack.form === 'flash' && currentForm() === 'flash');
      const arrived = await waitSnap((s) => s.mode === 'pose' && s.poseId === c.target && !s.goalPoseId && !s.edgeId && !s.routeId, 26000, 80);
      const arriveMs = Date.now() - t0;
      let uiArrive = null;
      let uiOk = false;
      if (arrived) {
        for (let k = 0; k < 14; k += 1) {
          const ui = await readUi();
          if (ui && ui.snap && ui.snap.poseId === c.target && ui.snap.visible === true && ui.video && ui.video.width > 0 && Number(ui.video.currentTime) > 0) { uiArrive = ui; break; }
          await sleepMs(60);
        }
        if (!uiArrive) uiArrive = await readUi();
        uiOk = singleMotion(uiArrive) && Boolean(uiArrive && uiArrive.snap) && uiArrive.snap.poseId === c.target && uiArrive.snap.visible === true && uiArrive.snap.playing === true && Boolean(uiArrive.video) && uiArrive.video.width === 448 && uiArrive.video.height === 560 && Number(uiArrive.video.currentTime) > 0;
      }
      if (arrived && uiArrive) await capture(c.shot);
      let backIdle = false;
      if (arrived) backIdle = await waitSnap((s) => s.mode === 'pose' && s.poseId === 'idle' && !s.goalPoseId && !s.edgeId && !s.routeId, 22000, 80);
      const idleMs = Date.now() - t0;
      const row = {
        kind: c.kind, motion: c.motion, target: c.target, ack: ack && { id: ack.id, ok: ack.ok, backend: ack.backend, mode: ack.mode, form: ack.form, code: ack.code || '' },
        ackOk, arrived, arriveMs, uiOk, backIdle, idleMs, form: currentForm(), rendererBackend,
        ui: uiArrive ? { inner: [uiArrive.innerWidth, uiArrive.innerHeight], htmlClass: uiArrive.htmlClass, stage: uiArrive.stage, layerOn: uiArrive.layerOn, poseId: uiArrive.snap && uiArrive.snap.poseId, playing: uiArrive.snap && uiArrive.snap.playing, video: uiArrive.video && { w: uiArrive.video.width, h: uiArrive.video.height, t: Math.round(Number(uiArrive.video.currentTime) * 100) / 100, rate: uiArrive.video.playbackRate, loop: uiArrive.video.loop } } : null,
      };
      results.push(row);
      add(`directive-${c.kind}-${c.motion}-motion-ack`, ackOk, JSON.stringify(row.ack));
      add(`directive-${c.kind}-${c.motion}-flash-single-video`, arrived && uiOk, JSON.stringify(row.ui));
      add(`directive-${c.kind}-${c.motion}-seconds-returns-idle`, backIdle && arriveMs >= 500 && idleMs >= arriveMs, `arriveMs=${arriveMs} idleMs=${idleMs} form=${currentForm()}`);
      if (!arrived) break;
      await sleepMs(160);
    }
    add('directives-all-motion-not-legacy', results.length === cases.length && results.every((r) => r.ackOk && r.arrived && r.uiOk && r.backIdle), JSON.stringify(results.map((r) => ({ m: `${r.kind}:${r.motion}`, ack: r.ackOk, arr: r.arrived, ui: r.uiOk, idle: r.backIdle, arriveMs: r.arriveMs, idleMs: r.idleMs, backend: r.ack && r.ack.backend, mode: r.ack && r.ack.mode }))));

    // 2b) seconds 语义（到站早于 seconds）：等到 idle 停留门打开后发一个 8 秒的 pose wave —— 到站约 5.2s，但应按 8s 保持后才回 idle。
    // R-FLASHALIVE：idle cycle 续圈后 loopsConfirmed 会在下一轮复位，因此不只等瞬时 loopsConfirmed=true；
    // 收到当前（或更新）visit 的 cycles-done 确认、或已进入 next visit（说明上一轮整圈+hold 已完成）即算停留门已开。
    const idleVisitAtWait = motionRuntime && motionRuntime.tempoStatus().pose ? motionRuntime.tempoStatus().pose.visit : 0;
    const idleLoopsReady = await waitUntil(() => {
      const t = motionRuntime ? motionRuntime.tempoStatus() : null;
      if (!t || !t.pose || t.pose.poseId !== 'idle') return false;
      if (t.pose.loopsConfirmed === true || t.pose.visit > idleVisitAtWait) return true;
      return (motionTestConfirmLog || []).some((x) => x && x.type === 'cycles-done' && x.ok === true && x.poseId === 'idle' && Number(x.visit) >= idleVisitAtWait);
    }, 18000, 100);
    let secRec = null;
    if (idleLoopsReady) {
      const t0 = Date.now();
      lastDirectiveAck = null;
      applyPetDirective({ id: ++directiveId, kind: 'pose', motion: 'wave', seconds: 8 });
      const ack = lastDirectiveAck ? { ...lastDirectiveAck } : null;
      const arrived = await waitSnap((s) => s.mode === 'pose' && s.poseId === 'wave' && !s.goalPoseId && !s.edgeId && !s.routeId, 9000, 80);
      const arriveMs = Date.now() - t0;
      const backIdle = arrived && await waitSnap((s) => s.mode === 'pose' && s.poseId === 'idle' && !s.goalPoseId && !s.edgeId && !s.routeId, 12000, 80);
      const idleMs = Date.now() - t0;
      secRec = { ack: ack && { ok: ack.ok, backend: ack.backend, mode: ack.mode, form: ack.form }, arriveMs, idleMs, arrived, backIdle };
      add('seconds-hold-honored-when-arrival-before-deadline', Boolean(ack && ack.ok === true && ack.backend === 'motion' && ack.mode === 'pose') && arrived && backIdle && arriveMs < 7600 && idleMs >= 7600 && idleMs < 11500, JSON.stringify(secRec));
    } else {
      add('seconds-hold-honored-when-arrival-before-deadline', false, 'idle loops not confirmed within 18s: ' + JSON.stringify(motionRuntime ? motionRuntime.tempoStatus().pose : null));
    }
    record.secondsHold = secRec;

    // 回到 flash（idle）状态用于菜单/拖动 UI 验收
    if (currentForm() !== 'flash') { motionSwitchTo('flash', 'uiux2-menu-tests'); }
    const uiReady = await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle'), 5000, 80);
    add('menu-tests-start-flash-single-idle', currentForm() === 'flash' && singleMotion(uiReady), JSON.stringify({ form: currentForm(), ui: uiReady && { htmlClass: uiReady.htmlClass, stage: uiReady.stage, layerOn: uiReady.layerOn, poseId: uiReady.snap && uiReady.snap.poseId } }));

    // 隔离窗 TEST_MODE 初始在屏外（-18725,-18725）；先挪到屏内正常位置，后面的普通拖动/形态切换拖动/落点都按屏内真实坐标验收。
    try { applyContentPosition(360, 320); } catch { /* ignore */ }
    await sleepMs(260);
    // ── 2c) R-DRAG2：普通拖动（flash motion 单层下，不改形态）连续移动 50 次 → 松手：内容尺寸恒定不增长、无 drag-end 重置 ──
    {
      const beforeNormal = { content: contentSizeNow(), bounds: characterWindow.getBounds(), resizeCount: dragEndResizeCount, reasons: dragEndResizeReasons.slice(), form: currentForm() };
      const menuOpened2 = showMenu({ keyboard: false, reason: 'uiux2-drag-normal' });
      const menuStateOn2 = await waitMenuOpenState(true, 3500);
      await sleepMs(240);
      const pick2 = await characterWindow.webContents.executeJavaScript(`(function(){ var p = window.PetPickPoint ? window.PetPickPoint('body') : null; if (!p) p = { x: Math.round(innerWidth * 0.5), y: Math.round(innerHeight * 0.45) }; return { x: p.x, y: p.y }; })()`, true);
      const ob = characterWindow.getBounds();
      const baseCursor = { x: Math.round(ob.x + ob.width * 0.62), y: Math.round(ob.y + ob.height * 0.42) };
      dragTestCursor = { ...baseCursor };
      await characterWindow.webContents.executeJavaScript(`(function(){ var x=${Math.round(Number(pick2 && pick2.x) || 150)}, y=${Math.round(Number(pick2 && pick2.y) || 150)}; function ev(t,x2,y2,sx,sy,buttons){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:x2,clientY:y2,screenX:sx,screenY:sy,button:0,buttons:buttons}); } window.dispatchEvent(ev('mousedown',x,y,1200,600,1)); window.dispatchEvent(ev('mousemove',x+16,y+7,1216,607,1)); })()`, true);
      const normalStarted = await waitUntil(() => Boolean(dragging === true && menuOpen === false && dragSession && dragGrab), 3000, 40);
      await sleepMs(80);
      const cBeforeLoop = contentSizeNow(); const bBeforeLoop = characterWindow.getBounds();
      const outerN = dragSession ? { width: dragSession.outer.width, height: dragSession.outer.height } : null; const grabN = dragGrab ? { ...dragGrab } : null; const offsetN = dragOffset ? { dx: dragOffset.dx, dy: dragOffset.dy } : null;
      const seenContentN = new Set(); const seenActualN = new Set(); let maxDevN = 0; let offsetChangedN = false;
      for (let i = 0; i < 50; i += 1) {
        dragTestCursor = { x: Math.round(baseCursor.x + Math.sin(i / 4) * 55), y: Math.round(baseCursor.y - Math.abs(Math.sin(i / 7)) * 12) };
        moveWindowToCursor();
        const cs = contentSizeNow(); seenContentN.add(`${cs.width}x${cs.height}`);
        const ab = characterWindow.getBounds(); seenActualN.add(`${ab.width}x${ab.height}`);
        if (grabN && outerN) maxDevN = Math.max(maxDevN, Math.abs((dragTestCursor.x - ab.x) - grabN.fx * outerN.width), Math.abs((dragTestCursor.y - ab.y) - grabN.fy * outerN.height));
        if (!dragOffset || !offsetN || Math.abs(dragOffset.dx - offsetN.dx) > 1e-9 || Math.abs(dragOffset.dy - offsetN.dy) > 1e-9) offsetChangedN = true;
      }
      const csDuring = contentSizeNow(); const abDuring = characterWindow.getBounds();
      await capture('uiux2-drag-normal-flash');
      await characterWindow.webContents.executeJavaScript(`(function(){ var x=${Math.round(Number(pick2 && pick2.x) || 150) + 16}, y=${Math.round(Number(pick2 && pick2.y) || 150) + 7}; window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window,clientX:x,clientY:y,screenX:1216,screenY:607,button:0,buttons:0})); })()`, true);
      await sleepMs(700);
      const csEnd = contentSizeNow(); const abEnd = characterWindow.getBounds();
      const bLandN = contentBoundsNow(); const feetN = bLandN ? bLandN.y + feetOffsetFor(bLandN.height) : -1; const groundN = bLandN ? resolveGroundNow('taskbar', bLandN.x) : null; const landErrN = groundN ? Math.abs(feetN - groundN.groundY) : -1;
      const actualWs = [...seenActualN].map((x) => Number(x.split('x')[0])); const actualHs = [...seenActualN].map((x) => Number(x.split('x')[1]));
      const jitterOk = actualWs.length > 0 && Math.max(...actualWs) - Math.min(...actualWs) <= 1 && Math.max(...actualHs) - Math.min(...actualHs) <= 1;
      const normOk = Boolean(menuOpened2) && menuStateOn2 && normalStarted === true && outerN !== null && dragging === false && currentForm() === 'flash' && seenContentN.size === 1 && seenContentN.has(`${cBeforeLoop.width}x${cBeforeLoop.height}`) && jitterOk && csDuring.width === cBeforeLoop.width && csDuring.height === cBeforeLoop.height && Math.abs(cBeforeLoop.width - beforeNormal.content.width) <= 2 && Math.abs(cBeforeLoop.height - beforeNormal.content.height) <= 2 && !offsetChangedN && maxDevN <= 1.5 && dragEndResizeCount === beforeNormal.resizeCount && csEnd.width <= beforeNormal.content.width + 1 && csEnd.height <= beforeNormal.content.height + 1 && Math.abs(csEnd.width - beforeNormal.content.width) <= 2 && Math.abs(csEnd.height - beforeNormal.content.height) <= 2 && landErrN <= 12;
      add('normal-drag-50-moves-content-stable-no-drag-end-reset', normOk, JSON.stringify({ formBefore: beforeNormal.form, formAfter: currentForm(), before: beforeNormal, cBeforeLoop, bBeforeLoop, outerN, grabN, offsetN, offsetAfter: dragOffset, csDuring, abDuring, csEnd, abEnd: { width: abEnd.width, height: abEnd.height }, seenContent: [...seenContentN], seenActual: [...seenActualN], jitterOk, maxDev: Math.round(maxDevN * 100) / 100, offsetChanged: offsetChangedN, dragEndResizeCount, dragEndResizeReasons: dragEndResizeReasons.slice(), bLandN, feetN, groundYN: groundN && groundN.groundY, landErrN }));
      record.normalDrag = { before: beforeNormal, cBeforeLoop, outerN, grabN, offsetN, csDuring, abDuring, csEnd, abEnd: { width: abEnd.width, height: abEnd.height }, seenContent: [...seenContentN], seenActual: [...seenActualN], jitterOk, maxDev: Math.round(maxDevN * 100) / 100, offsetChanged: offsetChangedN, dragEndResizeCount, dragEndResizeReasons: dragEndResizeReasons.slice(), bLandN, feetN, groundYN: groundN && groundN.groundY, landErrN };
    }
    // ── 3) 菜单开着时轻点角色 = 只关闭菜单，不触发反应；拖动=立即关菜单并跟手 ──
    const clickMenuOpened = showMenu({ keyboard: false, reason: 'uiux2-selftest' });
    const clickMenuStateOn = await waitMenuOpenState(true, 3500);
    await sleepMs(260);
    const pick = await characterWindow.webContents.executeJavaScript(`(function(){ var p = window.PetPickPoint ? window.PetPickPoint('body') : null; if (!p) p = { x: Math.round(innerWidth * 0.5), y: Math.round(innerHeight * 0.45) }; return p; })()`, true);
    const gClickBefore = await gestureState();
    await characterWindow.webContents.executeJavaScript(`(function(){ var x=${Math.round(Number(pick && pick.x) || 150)}, y=${Math.round(Number(pick && pick.y) || 150)}; function ev(t,buttons){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:x,clientY:y,screenX:1200,screenY:600,button:0,buttons:buttons}); } window.dispatchEvent(ev('mousedown',1)); window.dispatchEvent(ev('mouseup',0)); })()`, true);
    const clickMenuClosed = await waitUntil(async () => { const g = await gestureState(); return Boolean(g && g.menuOpen === false && menuOpen === false); }, 2500, 60);
    await sleepMs(240);
    const gClickAfter = await gestureState();
    const uiAfterClick = await readUi();
    add('menu-open-light-click-closes-without-reaction', Boolean(clickMenuOpened) && clickMenuStateOn && clickMenuClosed && reactionsOf(gClickAfter) === reactionsOf(gClickBefore) && !(gClickAfter && gClickAfter.dragging === true) && singleMotion(uiAfterClick), JSON.stringify({ menuOpened: clickMenuOpened, stateOn: clickMenuStateOn, closed: clickMenuClosed, reactionsBefore: reactionsOf(gClickBefore), reactionsAfter: reactionsOf(gClickAfter), gesture: gClickAfter && { menuOpen: gClickAfter.menuOpen, dragging: gClickAfter.dragging, last: gClickAfter.last }, pick, ui: uiAfterClick && { htmlClass: uiAfterClick.htmlClass, stage: uiAfterClick.stage, layerOn: uiAfterClick.layerOn } }));
    await sleepMs(200);

    // 隔离窗在 TEST_MODE 初始在屏外（-18725,-18725）；先把角色窗挪到屏内正常位置，拖动/落点才按真实屏内坐标验收。
    try { applyContentPosition(360, 320); } catch { /* ignore */ }
    await sleepMs(260);
    // 开菜单 → 左键按住拖动超过阈值
    const dragMenuOpened = showMenu({ keyboard: false, reason: 'uiux2-selftest' });
    const dragMenuStateOn = await waitMenuOpenState(true, 3500);
    await sleepMs(260);
    const winBefore = characterWindow.getBounds();
    dragTestCursor = { x: Math.round(winBefore.x + winBefore.width * 0.72), y: Math.round(winBefore.y + winBefore.height * 0.38) };
    const gDragBefore = await gestureState();
    await characterWindow.webContents.executeJavaScript(`(function(){ var x=${Math.round(Number(pick && pick.x) || 150)}, y=${Math.round(Number(pick && pick.y) || 150)}; function ev(t,x2,y2,sx,sy,buttons){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:x2,clientY:y2,screenX:sx,screenY:sy,button:0,buttons:buttons}); } window.dispatchEvent(ev('mousedown',x,y,1200,600,1)); window.dispatchEvent(ev('mousemove',x+16,y+7,1216,607,1)); })()`, true);
    const dragStarted = await waitUntil(async () => { const g = await gestureState(); return Boolean(dragging === true && menuOpen === false && dragOffset && dragGrab && g && g.menuOpen === false && g.dragging === true); }, 3000, 50);
    await sleepMs(160);
    const bDuring = characterWindow.getBounds();
    const uiDuringDrag = await readUi();
    const gDragAfter = await gestureState();
    await capture('uiux2-menu-drag');
    add('menu-open-drag-starts-closes-menu-keeps-gesture', Boolean(dragMenuOpened) && dragMenuStateOn && dragStarted === true && dragging === true && menuOpen === false && reactionsOf(gDragAfter) === reactionsOf(gDragBefore) && Boolean(gDragAfter && gDragAfter.dragging === true && gDragAfter.menuOpen === false) && singleMotion(uiDuringDrag) && !(menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible()), JSON.stringify({ opened: dragMenuOpened, stateOn: dragMenuStateOn, dragStarted, dragging, menuOpen, menuVisible: Boolean(menuWindow && !menuWindow.isDestroyed() && menuWindow.isVisible()), dragGrab, dragOffset, reactionsBefore: reactionsOf(gDragBefore), reactionsAfter: reactionsOf(gDragAfter), gesture: gDragAfter && { menuOpen: gDragAfter.menuOpen, dragging: gDragAfter.dragging }, bounds: bDuring, ui: uiDuringDrag && { htmlClass: uiDuringDrag.htmlClass, stage: uiDuringDrag.stage, layerOn: uiDuringDrag.layerOn } }));

    // ── 3b) R-DRAG2：普通连续拖动稳定性（175% DPI：旧实现每 tick 读 getBounds 回填会 331×375→336×380→336×381 越拖越大）──
    // 拖动中不改形态：直接驱动 moveWindowToCursor 80 次（与 30ms 轮询同一函数），每次模拟光标移动；断言稳定外框宽高恒定、
    // 实际 getBounds/contentSize 不增长、dragOffset 不每 tick 重算、光标-抓取点偏差 ≤1.5px。
    {
      const outerStart = dragSession ? { width: dragSession.outer.width, height: dragSession.outer.height } : null;
      const grabStart = dragGrab ? { fx: dragGrab.fx, fy: dragGrab.fy } : null;
      const offsetStart = dragOffset ? { dx: dragOffset.dx, dy: dragOffset.dy } : null;
      const contentStart = contentSizeNow();
      const curBase = { x: dragTestCursor.x, y: dragTestCursor.y };
      const seenOuter = new Set(); const seenContent = new Set(); const seenActual = new Set();
      let maxDev = 0; let offsetChanged = false;
      for (let i = 0; i < 80; i += 1) {
        dragTestCursor = { x: Math.round(curBase.x + Math.sin(i / 5) * 80), y: Math.round(curBase.y - Math.abs(Math.sin(i / 9)) * 16) };
        moveWindowToCursor();
        const s = dragSession ? dragSession.outer : null;
        if (s) seenOuter.add(`${s.width}x${s.height}`);
        const cs = contentSizeNow(); seenContent.add(`${cs.width}x${cs.height}`);
        const ab = characterWindow.getBounds(); seenActual.add(`${ab.width}x${ab.height}`);
        if (dragGrab && dragSession) {
          const devX = Math.abs((dragTestCursor.x - ab.x) - dragGrab.fx * dragSession.outer.width);
          const devY = Math.abs((dragTestCursor.y - ab.y) - dragGrab.fy * dragSession.outer.height);
          maxDev = Math.max(maxDev, devX, devY);
        }
        if (!dragOffset || !offsetStart || Math.abs(dragOffset.dx - offsetStart.dx) > 1e-9 || Math.abs(dragOffset.dy - offsetStart.dy) > 1e-9) offsetChanged = true;
      }
      let innerAfter = null; try { innerAfter = await readUi(); } catch { innerAfter = null; }
      const csAfter = contentSizeNow(); const abAfter = characterWindow.getBounds(); const outerAfter = dragSession ? { width: dragSession.outer.width, height: dragSession.outer.height } : null;
      const actualWs = [...seenActual].map((x) => Number(x.split('x')[0])); const actualHs = [...seenActual].map((x) => Number(x.split('x')[1]));
      const jitterOk = actualWs.length > 0 && Math.max(...actualWs) - Math.min(...actualWs) <= 1 && Math.max(...actualHs) - Math.min(...actualHs) <= 1;
      const longDragOk = Boolean(outerStart && grabStart && offsetStart) && dragging === true && seenOuter.size === 1 && seenContent.size === 1 && jitterOk && seenContent.has(`${contentStart.width}x${contentStart.height}`) && !offsetChanged && outerAfter && outerAfter.width === outerStart.width && outerAfter.height === outerStart.height && abAfter.width <= outerStart.width + 2 && abAfter.height <= outerStart.height + 2 && csAfter.width === contentStart.width && csAfter.height === contentStart.height && maxDev <= 1.5 && dragEndResizeCount === 0;
      add('continuous-drag-80-stable-outer-content-no-growth', longDragOk, JSON.stringify({ outerStart, outerAfter, grabStart, offsetStart, offsetAfter: dragOffset, contentStart, contentAfter: csAfter, actualAfter: { width: abAfter.width, height: abAfter.height }, innerAfter: innerAfter ? [innerAfter.innerWidth, innerAfter.innerHeight] : null, seenOuter: [...seenOuter], seenContent: [...seenContent], seenActual: [...seenActual], jitterOk, maxDev: Math.round(maxDev * 100) / 100, offsetChanged, dragEndResizeCount }));
      record.longDrag = { outerStart, outerAfter, grabStart, offsetStart, offsetAfter: dragOffset, contentStart, contentAfter: csAfter, actualAfter: { width: abAfter.width, height: abAfter.height }, innerAfter: innerAfter ? [innerAfter.innerWidth, innerAfter.innerHeight] : null, seenOuter: [...seenOuter], seenContent: [...seenContent], seenActual: [...seenActual], maxDev: Math.round(maxDev * 100) / 100, offsetChanged };
      // 回到原光标位置（保持抓取点稳定）继续形态切换测试
      dragTestCursor = { x: curBase.x, y: curBase.y }; moveWindowToCursor(); await sleepMs(80);
    }

    // ── 4) 拖动中形态/尺寸切换（等价于授权收回→电脑任务结束→自动 pro）：抓取比例重算，不跳走；松手脚底落地面 ──
    const beforeResize = { cursor: { ...dragTestCursor }, grab: dragGrab ? { ...dragGrab } : null, offset: dragOffset ? { ...dragOffset } : null, bounds: { ...bDuring }, outer: dragSession ? { width: dragSession.outer.width, height: dragSession.outer.height } : null, windowLock: windowOuterLockNow(), form: currentForm(), contentBefore: contentSizeNow() };
    const swDragResize = setSkinForm('pro', 'uiux2-drag-resize');
    const uiResize = await pollUi((ui) => Boolean(ui && currentForm() === 'pro' && !ui.layerOn && stageVisible(ui) && !classActive(ui)), 3500, 80);
    await sleepMs(180);
    const stableAfter = dragSession ? { width: dragSession.outer.width, height: dragSession.outer.height } : null;
    const lockAfter = windowOuterLockNow();
    const bAfterResize = characterWindow.getBounds();
    const offsetAfter = dragOffset ? { ...dragOffset } : null;
    const grabAfter = dragGrab ? { ...dragGrab } : null;
    const expDx = beforeResize.grab && stableAfter ? beforeResize.grab.fx * stableAfter.width : -1;
    const expDy = beforeResize.grab && stableAfter ? beforeResize.grab.fy * stableAfter.height : -1;
    const fxNow = stableAfter ? (beforeResize.cursor.x - bAfterResize.x) / bAfterResize.width : -1;
    const fyNow = stableAfter ? (beforeResize.cursor.y - bAfterResize.y) / bAfterResize.height : -1;
    const contentAfterResize = contentSizeNow();
    await capture('uiux2-drag-resize-pro');
    const oldBugDx = beforeResize.grab ? beforeResize.grab.fx * beforeResize.bounds.width : 0;
    add('drag-form-resize-keeps-grab-and-follows-cursor', Boolean(swDragResize && swDragResize.ok === true) && currentForm() === 'pro' && dragging === true && Boolean(beforeResize.grab) && Math.abs((stableAfter ? stableAfter.width : bAfterResize.width) - beforeResize.bounds.width) > 20 && Boolean(grabAfter) && Math.abs(grabAfter.fx - beforeResize.grab.fx) < 1e-9 && Math.abs(grabAfter.fy - beforeResize.grab.fy) < 1e-9 && Boolean(dragSession && dragSession.sizeChanged === true) && Boolean(stableAfter) && Boolean(offsetAfter) && Math.abs(offsetAfter.dx - expDx) <= 0.02 && Math.abs(offsetAfter.dy - expDy) <= 0.02 && Math.abs(bAfterResize.width - stableAfter.width) <= 10 && Math.abs(bAfterResize.height - stableAfter.height) <= 10 && Math.abs(fxNow - beforeResize.grab.fx) <= 0.05 && Math.abs(fyNow - beforeResize.grab.fy) <= 0.05 && singleMotion(uiResize) === false && Boolean(uiResize) && stageVisible(uiResize) && uiResize.layerOn === false, JSON.stringify({ form: currentForm(), before: { bounds: beforeResize.bounds, outer: beforeResize.outer, windowLock: beforeResize.windowLock, contentBefore: beforeResize.contentBefore, grab: beforeResize.grab, offset: beforeResize.offset, cursor: beforeResize.cursor }, after: { stableAfter, lockAfter, actualBounds: bAfterResize, contentAfterResize, grab: grabAfter, offset: offsetAfter, expDx, expDy, oldBugDx, fxNow: Math.round(fxNow * 1000) / 1000, fyNow: Math.round(fyNow * 1000) / 1000, sizeChanged: dragSession && dragSession.sizeChanged }, ui: uiResize && { htmlClass: uiResize.htmlClass, stage: uiResize.stage, layerOn: uiResize.layerOn } }));
    // 松手
    await characterWindow.webContents.executeJavaScript(`(function(){ var x=${Math.round(Number(pick && pick.x) || 150) + 16}, y=${Math.round(Number(pick && pick.y) || 150) + 7}; window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,cancelable:true,view:window,clientX:x,clientY:y,screenX:1216,screenY:607,button:0,buttons:0})); })()`, true);
    await sleepMs(700);
    const bLand = contentBoundsNow();
    const landForm = currentForm();
    const uiLand = await pollUi((ui) => Boolean(ui && stageVisible(ui) && !ui.layerOn && !classActive(ui)), 2000, 80);
    const feetLand = bLand ? bLand.y + feetOffsetFor(bLand.height) : -1;
    const groundLand = bLand ? resolveGroundNow('taskbar', bLand.x) : null;
    const landErr = groundLand ? Math.abs(feetLand - groundLand.groundY) : -1;
    const expectLeft = beforeResize.cursor.x - beforeResize.grab.fx * (bLand ? bLand.width : 1);
    const xErr = bLand ? Math.abs(bLand.x - expectLeft) : -1;
    await capture('uiux2-drag-landed-pro');
    add('drag-form-resize-releases-lands-ground-near-cursor', dragging === false && landForm === 'pro' && Boolean(bLand) && Math.abs(bLand.width - targetWindowSize().width) <= 8 && landErr <= 12 && xErr <= 15 && Boolean(uiLand) && !uiLand.layerOn && stageVisible(uiLand), JSON.stringify({ dragging, form: landForm, bounds: bLand, target: targetWindowSize(), ground: groundLand && { kind: groundLand.kind, groundY: groundLand.groundY }, feetLand, feetOffsetNow: feetOffsetFor(contentSizeNow().height), groundState: { kind: groundState.kind, groundY: groundState.groundY, feetOffset: groundState.feetOffset }, landErr, expectLeft, xErr, ui: uiLand && { stage: uiLand.stage, layerOn: uiLand.layerOn } }));
    add('drag-form-resize-end-no-unneeded-reset', dragSession === null && (dragEndResizeCount === 0 || dragEndResizeReasons.every((r) => /sizeChanged|formChanged|crossScreen|targetChanged/.test(r))), JSON.stringify({ dragEndResizeCount, dragEndResizeReasons }));
    dragTestCursor = null;
    record.drag = { beforeResize, bAfterResize, stableAfter, lockAfter, contentAfterResize, offsetAfter, grabAfter, expDx, expDy, oldBugDx, bLand, feetLand, groundLand: groundLand && { kind: groundLand.kind, groundY: groundLand.groundY }, landErr, xErr, dragEndResizeCount, dragEndResizeReasons: dragEndResizeReasons.slice(), contentAfterLand: contentSizeNow() };

    // ── 5) 电脑权限图标：未授权=授权（原行为）；有待确认=进权限页；已授权再点=直接收回并中止 + toast ──
    try {
      const calls = [];
      const leaseBase = { active: true, expiresAt: Date.now() + 10 * 60 * 1000, grantedAt: Date.now(), leaseId: 'selftest-lease', remainingMs: 600000, idleRemainingMs: 120000, taskRemainingMs: 600000, stepsUsed: 0, stepsLeft: 20, maxSteps: 20, budget: { maxSteps: 20 } };
      computerTestHostPost = async (route, body) => {
        calls.push({ route: String(route || ''), action: String(body && body.action || ''), source: String(body && body.source || ''), reason: String(body && body.reason || '') });
        if (route === '/computer/lease') return { ...leaseBase, active: true, pendingAsk: null, task: null };
        if (route === '/computer/revoke') return { ...leaseBase, active: false, expiresAt: 0, remainingMs: 0, reason: String(body && body.source || 'menu'), code: 'revoked', pendingAsk: null, task: { id: 'selftest-task', source: 'main', state: 'interrupted', active: false, step: 1, totalSteps: 3, summary: 'selftest', code: '', reason: String(body && body.source || 'menu'), startedAt: Date.now() - 1000, endedAt: Date.now(), updatedAt: Date.now(), remainingMs: 0 } };
        return { ok: true };
      };
      // 5a 未授权点击 → 授权并进入权限页（原行为）
      applyComputerStatus({ active: false, expiresAt: 0, remainingMs: 0, pendingAsk: null, task: null, reason: 'idle' });
      setMenuView('ring'); menuLastToast = null; calls.length = 0;
      const grantRes = await handleMenuIcon('cursor');
      add('menu-icon-unauthorized-click-grants', Boolean(grantRes && grantRes.ok === true && grantRes.active === true) && calls.length === 1 && calls[0].route === '/computer/lease' && calls[0].action === 'grant' && calls[0].source === 'menu' && computerStatus.active === true && menuView === 'permission' && Boolean(menuLastToast && /已授权/.test(menuLastToast.text)), JSON.stringify({ grantRes, calls, menuView, toast: menuLastToast, active: computerStatus.active }));
      // 5b 已授权且有待确认步骤 → 进入权限页（不直接收回）
      calls.length = 0; setMenuView('ring'); menuLastToast = null;
      applyComputerStatus({ ...leaseBase, active: true, pendingAsk: { actionKind: 'delete', at: Date.now(), expiresAt: Date.now() + 30000 }, task: null });
      const pendingRes = await handleMenuIcon('cursor');
      add('menu-icon-pending-approval-opens-permission-page', Boolean(pendingRes && pendingRes.ok === true && pendingRes.pendingAsk === true) && calls.length === 0 && menuView === 'permission' && computerStatus.active === true && Boolean(menuLastToast && /待确认/.test(menuLastToast.text)), JSON.stringify({ pendingRes, calls, menuView, active: computerStatus.active, toast: menuLastToast }));
      // 5c 已授权无待确认 → 直接收回并中止任务 + toast（不进入权限页）
      calls.length = 0; setMenuView('ring'); menuLastToast = null;
      applyComputerStatus({ ...leaseBase, active: true, pendingAsk: null, task: { id: 'selftest-task', source: 'main', state: 'running', active: true, step: 1, totalSteps: 3, summary: 'selftest', code: '', reason: '', startedAt: Date.now() - 1000, endedAt: 0, updatedAt: Date.now(), remainingMs: 600000 } });
      const revokeRes = await handleMenuIcon('cursor');
      const revokeCall = calls.find((x) => x.route === '/computer/revoke');
      add('menu-icon-authorized-click-revokes-and-aborts', Boolean(revokeRes && revokeRes.ok === true && revokeRes.revoked === true) && calls.length === 1 && Boolean(revokeCall) && revokeCall.source === 'menu' && revokeCall.reason === 'menu' && computerStatus.active === false && menuView === 'ring' && Boolean(menuLastToast && menuLastToast.text === '电脑权限已收回，已中止当前电脑任务') && String(computerStatus.task && computerStatus.task.state) === 'interrupted', JSON.stringify({ revokeRes, calls, menuView, toast: menuLastToast, active: computerStatus.active, task: computerStatus.task && { state: computerStatus.task.state, active: computerStatus.task.active, reason: computerStatus.task.reason } }));
      record.permission = { calls, menuLastToast, active: computerStatus.active, task: computerStatus.task && { state: computerStatus.task.state, reason: computerStatus.task.reason } };
    } catch (error) {
      add('menu-icon-permission-selftest-exception', false, String(error && error.stack || error).slice(0, 600));
    } finally {
      computerTestHostPost = null;
      try { applyComputerStatus({ active: false, expiresAt: 0, remainingMs: 0, pendingAsk: null }); } catch { /* ignore */ }
    }
    // ── 6) R-DRAG3：resolveGroundNow 默认 windowX 用当前内容区左边 x（不再中心）；applyContentPosition 贴地只改 y、不横移 ──
    {
      const grResults = [];
      let grOk = true;
      for (const leftX of [194, 497]) {
        if (currentForm() !== 'pro') { try { setSkinForm('pro', 'uiux2-ground-anchor'); } catch { /* ignore */ } await sleepMs(220); }
        applyContentPosition(leftX, 380);
        await sleepMs(260);
        // 等 TEST_MODE 下异步 hit-mask 的 feet 值稳定（真实运行里 feet 变化时 hit-mask 会按同为左边 x 只改 y 重贴；隔离自检禁用了 TEST_MODE 回贴）
        let feetStable = -1;
        for (let k = 0; k < 12; k += 1) {
          const f = feetOffsetFor(contentSizeNow().height);
          if (f === feetStable) break;
          feetStable = f;
          await sleepMs(90);
        }
        const b0 = contentBoundsNow();
        const anchor = currentAnchorX();
        const gDef = resolveGroundNow('taskbar');
        const center = b0 ? b0.x + b0.width / 2 : 0;
        const appliedX = gDef ? gDef.x : -1;
        if (gDef) { rememberGround(gDef); applyContentPosition(gDef.x, gDef.y); }
        await sleepMs(260);
        let b1 = contentBoundsNow();
        let feetNow = b1 ? b1.y + feetOffsetFor(b1.height) : -1;
        let groundNow = b1 ? resolveGroundNow('taskbar', b1.x) : null;
        // TEST_MODE 的 hit-mask 不会自动回贴（真实运行 feet 变化时 hit-mask changed 走同默认锚点只改 y）；这里用同一默认调用模拟最多 2 次 feet 稳定回贴，期间 x 必须始终不变。
        let regrounds = 0;
        let xStayed = true;
        while (groundNow && Math.abs(feetNow - groundNow.groundY) > 3 && regrounds < 2) {
          const gNext = resolveGroundNow('taskbar');
          if (!gNext) break;
          if (Math.abs(gNext.x - leftX) > 1) xStayed = false;
          rememberGround(gNext); applyContentPosition(gNext.x, gNext.y);
          regrounds += 1;
          await sleepMs(200);
          b1 = contentBoundsNow();
          feetNow = b1 ? b1.y + feetOffsetFor(b1.height) : -1;
          groundNow = b1 ? resolveGroundNow('taskbar', b1.x) : null;
        }
        const oneOk = Boolean(b0 && b1 && gDef) && xStayed && Math.abs(b0.x - leftX) <= 1 && Math.abs(anchor - b0.x) <= 0.01 && Math.abs(gDef.x - b0.x) <= 1 && Math.abs(appliedX - b0.x) <= 1 && Math.abs(appliedX - center) > 50 && Math.abs(b1.x - b0.x) <= 1 && Math.abs(b1.x - appliedX) <= 1 && Boolean(groundNow) && Math.abs(feetNow - groundNow.groundY) <= 3;
        if (!oneOk) grOk = false;
        grResults.push({ leftX, b0: b0 && { x: b0.x, y: b0.y, width: b0.width, height: b0.height }, center, anchor, gDef: gDef && { x: gDef.x, y: gDef.y, kind: gDef.kind, displayId: gDef.displayId }, appliedX, b1: b1 && { x: b1.x, y: b1.y, width: b1.width, height: b1.height }, feetNow, groundY: groundNow && groundNow.groundY, regrounds, xStayed });
      }
      add('ground-default-anchor-keeps-left-x-194-497-no-center-jump', grOk, JSON.stringify(grResults));
      record.groundAnchor = grResults;
    }

    // ── 7) R-FLASHALIVE · D/A/B/C：form flash 单层新视频；idle 续圈（普通+task blocked）；旧 scene 不再 yield；授权期间右键不自动收回 ──
    {
      // D. kind=form form=flash（从 pro 主动切）：setSkinForm → motionSyncForm → flash idle-loop 新视频层单层播放（不走旧渲染器）
      motionTestBlocked = '';
      motionAutoOverride = false;
      if (currentForm() !== 'pro') { try { setSkinForm('pro', 'flashalive-setup'); } catch { /* ignore */ } await sleepMs(280); }
      await sleepMs(160);
      lastDirectiveAck = null;
      const formDirRes = applyPetDirective({ id: ++directiveId, kind: 'form', form: 'flash', reason: 'flashalive-form' });
      const formAck = lastDirectiveAck ? { ...lastDirectiveAck } : null;
      const uiFormFlash = await pollUi((ui) => Boolean(ui && currentForm() === 'flash' && singleMotion(ui) && ui.snap && ui.snap.mode === 'pose' && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.playing === true && ui.video && ui.video.width > 0 && Number(ui.video.currentTime) > 0), 16000, 80);
      const formLr = motionRuntime ? motionRuntime.lastRender() : null;
      const formFlashOk = Boolean(formAck && formAck.ok === true && formAck.form === 'flash' && currentForm() === 'flash') && motionIsLive() && motionRuntime.state().form === 'flash' && singleMotion(uiFormFlash) && Boolean(uiFormFlash && uiFormFlash.snap && uiFormFlash.snap.mode === 'pose' && uiFormFlash.snap.poseId === 'idle' && uiFormFlash.snap.visible === true && uiFormFlash.snap.playing === true && uiFormFlash.video && uiFormFlash.video.width > 0 && Number(uiFormFlash.video.currentTime) > 0) && Boolean(formLr && formLr.type === 'pose-enter' && formLr.form === 'flash' && formLr.poseId === 'idle');
      add('form-directive-pro-to-flash-single-motion-idle-video', formFlashOk, JSON.stringify({ formDirRes, formAck, form: currentForm(), runtimeForm: motionRuntime && motionRuntime.state().form, lastRender: formLr ? { type: formLr.type, form: formLr.form, poseId: formLr.poseId, reason: formLr.reason } : null, ui: uiFormFlash ? { inner: [uiFormFlash.innerWidth, uiFormFlash.innerHeight], htmlClass: uiFormFlash.htmlClass, stage: uiFormFlash.stage, layerOn: uiFormFlash.layerOn, snap: uiFormFlash.snap && { mode: uiFormFlash.snap.mode, poseId: uiFormFlash.snap.poseId, visible: uiFormFlash.snap.visible, playing: uiFormFlash.snap.playing, yielded: uiFormFlash.snap.yielded, tempoVisit: uiFormFlash.snap.tempoVisit, loopCycles: uiFormFlash.snap.loopCycles, loopsDone: uiFormFlash.snap.loopsDone }, video: uiFormFlash.video } : null }));
      record.formDirective = { formAck, form: currentForm(), lastRender: formLr ? { type: formLr.type, form: formLr.form, poseId: formLr.poseId, reason: formLr.reason } : null, ui: uiFormFlash && { inner: [uiFormFlash.innerWidth, uiFormFlash.innerHeight], snap: uiFormFlash.snap && { mode: uiFormFlash.snap.mode, poseId: uiFormFlash.snap.poseId, visible: uiFormFlash.snap.visible, playing: uiFormFlash.snap.playing, yielded: uiFormFlash.snap.yielded, tempoVisit: uiFormFlash.snap.tempoVisit }, video: uiFormFlash.video } };
      await capture('flashalive-form-flash');

      // A1. 普通 idle（auto=false）连续 ≥3 次续圈：每次新 visit / 新 pose-enter / 视频在播 / 无空白 / 尺寸不变
      const plan0 = motionRuntime.tempoStatus().pose ? { ...motionRuntime.tempoStatus().pose } : null;
      const initVisit = plan0 ? plan0.visit : 0;
      const visitLog = plan0 ? [{ visit: plan0.visit, at: 0, loops: plan0.loops, playbackRate: plan0.playbackRate, holdMs: plan0.holdMs, poseId: plan0.poseId, loopId: plan0.loopId }] : [];
      const tA = Date.now(); let lastVisit = initVisit; let samplesA = 0; let blankA = 0; let badLayerA = 0; let playingA = 0; let sizeChangesA = 0; const seenSizesA = new Set(); let firstSizeA = null; let lastVideoTimeA = -1; let timeAdvanceA = 0; let minInnerWA = Infinity; let maxInnerWA = -Infinity; let minInnerHA = Infinity; let maxInnerHA = -Infinity;
      let traceKeyA = ''; const traceA = []; let pausedVideoA = 0; let endedA = 0; let loopsDoneSeenA = new Set(); let pausedVideoButSnapPlayingA = 0; let playingButVideoPausedA = 0;
      const seenVisitsA = new Set(); const playingVisitsA = new Set();
      while (Date.now() - tA < 44000) {
        await sleepMs(180);
        const ts = motionRuntime.tempoStatus(); const p = ts.pose; const ui = await readUi();
        if (!ui || !ui.snap) continue;
        samplesA += 1;
        const size = `${ui.innerWidth}x${ui.innerHeight}`; if (!firstSizeA) firstSizeA = size; seenSizesA.add(size); if (size !== firstSizeA) sizeChangesA += 1;
        if (Number.isFinite(Number(ui.innerWidth))) { minInnerWA = Math.min(minInnerWA, Number(ui.innerWidth)); maxInnerWA = Math.max(maxInnerWA, Number(ui.innerWidth)); }
        if (Number.isFinite(Number(ui.innerHeight))) { minInnerHA = Math.min(minInnerHA, Number(ui.innerHeight)); maxInnerHA = Math.max(maxInnerHA, Number(ui.innerHeight)); }
        if (ui.snap.visible !== true) blankA += 1;
        if (!singleMotion(ui)) badLayerA += 1;
        if (ui.snap.playing === true) playingA += 1;
        if (p) { seenVisitsA.add(p.visit); if (ui.snap.playing === true && ui.video && ui.video.paused === false && Number(ui.video.currentTime) > 0) playingVisitsA.add(p.visit); }
        if (ui.video && ui.video.paused === true) pausedVideoA += 1;
        if (ui.snap.videoEnded === true) endedA += 1;
        loopsDoneSeenA.add(`${ui.snap.loopsDone}/${ui.snap.loopCycles}`);
        if (ui.video && ui.video.paused === true && ui.snap.playing === true) pausedVideoButSnapPlayingA += 1;
        if (ui.video && ui.video.paused === false && ui.snap.playing !== true) playingButVideoPausedA += 1;
        { const key = `${ui.snap.playing}/${ui.video ? ui.video.paused : '?'}/${ui.snap.loopsDone}/${ui.snap.loopCycles}/${ui.snap.videoEnded}/${ui.snap.tempoVisit}`; if (key !== traceKeyA) { traceKeyA = key; if (traceA.length < 60) traceA.push({ at: Date.now() - tA, key, ct: ui.video ? Math.round(Number(ui.video.currentTime) * 1000) / 1000 : -1, visit: ui.snap.tempoVisit, visible: ui.snap.visible, yielded: ui.snap.yielded }); } }
        if (ui.video && Number.isFinite(Number(ui.video.currentTime))) { if (lastVideoTimeA >= 0 && Number(ui.video.currentTime) > lastVideoTimeA + 0.001) timeAdvanceA += 1; lastVideoTimeA = Number(ui.video.currentTime); }
        if (p && p.visit !== lastVisit) {
          lastVisit = p.visit;
          visitLog.push({ visit: p.visit, at: Date.now() - tA, poseId: p.poseId, loopId: p.loopId, loops: p.loops, playbackRate: p.playbackRate, holdMs: p.holdMs, playerVisit: ui.snap.tempoVisit, videoTime: ui.video ? ui.video.currentTime : -1, visible: ui.snap.visible, playing: ui.snap.playing });
        }
        if (lastVisit >= initVisit + 3) break;
      }
      const uiAFinal = await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.playing === true && ui.snap.tempoVisit === lastVisit && ui.video && ui.video.width > 0), 4000, 80);
      if (uiAFinal && uiAFinal.snap && uiAFinal.snap.playing === true && uiAFinal.video && uiAFinal.video.paused === false) playingVisitsA.add(lastVisit);
      const lastRenderA = motionRuntime.lastRender();
      const renewA = visitLog.slice(1);
      // Electron innerWidth/Height 在 175% DPI 下允许 ±1px 取整抖动（R-DRAG2 实测）；关键是尺寸不持续增长/跨度 ≤1px，视频尺寸恒定。
      const sizeSpreadOk = Number.isFinite(minInnerWA) && maxInnerWA - minInnerWA <= 1 && maxInnerHA - minInnerHA <= 1 && seenSizesA.size <= 2;
      const normalRenewOk = initVisit >= 1 && lastVisit >= initVisit + 3 && renewA.length >= 3 && renewA.every((x) => x.poseId === 'idle' && x.loopId === 'idle-loop') && visitLog.every((x, i) => i === 0 || x.visit === visitLog[i - 1].visit + 1) && samplesA >= 10 && blankA === 0 && badLayerA === 0 && sizeSpreadOk && seenVisitsA.size >= 4 && playingVisitsA.size >= 4 && timeAdvanceA >= 3 && Boolean(uiAFinal) && singleMotion(uiAFinal) && uiAFinal.snap.visible === true && uiAFinal.snap.playing === true && uiAFinal.snap.yielded === false && uiAFinal.snap.poseId === 'idle' && uiAFinal.video && uiAFinal.video.width > 0 && Boolean(lastRenderA && lastRenderA.type === 'pose-enter' && lastRenderA.poseId === 'idle' && lastRenderA.reason === 'tempo-renew' && lastRenderA.tempo && lastRenderA.tempo.visit === lastVisit);
      add('idle-continuous-3-plans-new-visit-playing-no-blank-size-stable', normalRenewOk, JSON.stringify({ delayMs: Date.now() - tA, initVisit, lastVisit, visitLog, samples: samplesA, playingSamples: playingA, pausedVideoSamples: pausedVideoA, endedSamples: endedA, loopsDoneSeen: [...loopsDoneSeenA], pausedVideoButSnapPlaying: pausedVideoButSnapPlayingA, playingButVideoPaused: playingButVideoPausedA, trace: traceA, blankSamples: blankA, badLayerSamples: badLayerA, sizeChanges: sizeChangesA, sizes: [...seenSizesA], innerRange: { w: [minInnerWA, maxInnerWA], h: [minInnerHA, maxInnerHA] }, sizeSpreadOk, timeAdvanceSamples: timeAdvanceA, lastRender: lastRenderA && { type: lastRenderA.type, poseId: lastRenderA.poseId, reason: lastRenderA.reason, visit: lastRenderA.tempo && lastRenderA.tempo.visit, loops: lastRenderA.tempo && lastRenderA.tempo.loops, rate: lastRenderA.tempo && lastRenderA.tempo.playbackRate, holdMs: lastRenderA.tempo && lastRenderA.tempo.holdMs }, finalSnap: uiAFinal && uiAFinal.snap && { poseId: uiAFinal.snap.poseId, visible: uiAFinal.snap.visible, playing: uiAFinal.snap.playing, yielded: uiAFinal.snap.yielded, tempoVisit: uiAFinal.snap.tempoVisit, loopCycles: uiAFinal.snap.loopCycles, loopsDone: uiAFinal.snap.loopsDone }, finalVideo: uiAFinal && uiAFinal.video }));
      record.idleRenewNormal = { initVisit, lastVisit, visitLog, samples: samplesA, playingSamples: playingA, pausedVideoSamples: pausedVideoA, endedSamples: endedA, loopsDoneSeen: [...loopsDoneSeenA], pausedVideoButSnapPlaying: pausedVideoButSnapPlayingA, playingButVideoPaused: playingButVideoPausedA, trace: traceA, blankSamples: blankA, badLayerSamples: badLayerA, sizeChanges: sizeChangesA, sizes: [...seenSizesA], innerRange: { w: [minInnerWA, maxInnerWA], h: [minInnerHA, maxInnerHA] }, sizeSpreadOk, timeAdvanceSamples: timeAdvanceA, lastRender: lastRenderA && { type: lastRenderA.type, poseId: lastRenderA.poseId, reason: lastRenderA.reason, visit: lastRenderA.tempo && lastRenderA.tempo.visit }, finalVideo: uiAFinal && uiAFinal.video };

      // A2. 电脑任务 blocked='task' 长于一个周期仍持续（≥2 次新 visit/新 pose-enter；视频在播、单层、无空白）
      motionTestBlocked = 'task';
      await sleepMs(160);
      const blockPlan0 = motionRuntime.tempoStatus().pose ? { ...motionRuntime.tempoStatus().pose } : null;
      const blockVisit0 = blockPlan0 ? blockPlan0.visit : 0; const tB = Date.now(); let lastBlockVisit = blockVisit0;
      const blockVisits = blockPlan0 ? [{ visit: blockVisit0, at: 0, poseId: blockPlan0.poseId, loopId: blockPlan0.loopId, loops: blockPlan0.loops, playbackRate: blockPlan0.playbackRate, holdMs: blockPlan0.holdMs, blocked: motionRuntime.state().blocked }] : [];
      const seenVisitsB = new Set(); const playingVisitsB = new Set();
      let samplesB = 0; let blankB = 0; let badLayerB = 0; let playingB = 0; let blockedSeenB = 0;
      while (Date.now() - tB < 32000) {
        await sleepMs(180);
        const ts = motionRuntime.tempoStatus(); const p = ts.pose; const ui = await readUi();
        if (motionRuntime.state().blocked === 'task') blockedSeenB += 1;
        if (!ui || !ui.snap) continue;
        samplesB += 1;
        if (ui.snap.visible !== true) blankB += 1;
        if (!singleMotion(ui)) badLayerB += 1;
        if (ui.snap.playing === true) playingB += 1;
        if (p) { seenVisitsB.add(p.visit); if (ui.snap.playing === true && ui.video && ui.video.paused === false && Number(ui.video.currentTime) > 0) playingVisitsB.add(p.visit); }
        if (p && p.visit !== lastBlockVisit) { lastBlockVisit = p.visit; blockVisits.push({ visit: p.visit, at: Date.now() - tB, poseId: p.poseId, loopId: p.loopId, loops: p.loops, playbackRate: p.playbackRate, holdMs: p.holdMs, playerVisit: ui.snap.tempoVisit, blocked: motionRuntime.state().blocked }); }
        if (lastBlockVisit >= blockVisit0 + 2) break;
      }
      const uiBFinal = await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.playing === true && ui.snap.yielded === false && ui.snap.tempoVisit === lastBlockVisit && ui.video && ui.video.width > 0), 4000, 80);
      if (uiBFinal && uiBFinal.snap && uiBFinal.snap.playing === true && uiBFinal.video && uiBFinal.video.paused === false) playingVisitsB.add(lastBlockVisit);
      const lastRenderB = motionRuntime.lastRender();
      const blockedRenewOk = blockVisit0 >= 1 && lastBlockVisit >= blockVisit0 + 2 && blockVisits.length >= 3 && blockVisits.every((x) => x.poseId === 'idle' && x.loopId === 'idle-loop') && blockVisits.slice(1).every((x) => x.blocked === 'task') && blockedSeenB > 0 && samplesB >= 8 && blankB === 0 && badLayerB === 0 && seenVisitsB.size >= 3 && playingVisitsB.size >= 3 && Boolean(uiBFinal) && singleMotion(uiBFinal) && uiBFinal.snap.visible === true && uiBFinal.snap.playing === true && uiBFinal.snap.yielded === false && uiBFinal.snap.poseId === 'idle' && uiBFinal.video && uiBFinal.video.width > 0 && Boolean(lastRenderB && lastRenderB.type === 'pose-enter' && lastRenderB.poseId === 'idle' && lastRenderB.reason === 'tempo-renew');
      add('idle-renewal-blocked-task-longer-than-cycle-keeps-playing', blockedRenewOk, JSON.stringify({ delayMs: Date.now() - tB, blockVisit0, lastBlockVisit, blockVisits, blockedSeen: blockedSeenB, samples: samplesB, playingSamples: playingB, blankSamples: blankB, badLayerSamples: badLayerB, lastRender: lastRenderB && { type: lastRenderB.type, poseId: lastRenderB.poseId, reason: lastRenderB.reason, visit: lastRenderB.tempo && lastRenderB.tempo.visit, loops: lastRenderB.tempo && lastRenderB.tempo.loops, rate: lastRenderB.tempo && lastRenderB.tempo.playbackRate, holdMs: lastRenderB.tempo && lastRenderB.tempo.holdMs }, finalVideo: uiBFinal && uiBFinal.video }));
      record.idleRenewBlocked = { blockVisit0, lastBlockVisit, blockVisits, samples: samplesB, playingSamples: playingB, blankSamples: blankB, badLayerSamples: badLayerB, blockedSeen: blockedSeenB };
      motionTestBlocked = '';
      await sleepMs(200);
      await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.playing === true), 3000, 80);

      // B. flash 动图 live 时旧 send('pet:scene','work' / 'talk-start') 不再 yield/影响可见性：仍单层、视频在播、不露旧 stage
      const sceneRead = async () => {
        send('pet:scene', 'work');
        await sleepMs(600);
        const uiWork = await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.yielded === false && ui.snap.playing === true && ui.video && ui.video.width > 0), 1400, 80) || await readUi();
        const seenWork = motionLegacySceneSeen;
        send('pet:scene', 'talk-start');
        await sleepMs(600);
        const uiTalk = await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.yielded === false && ui.snap.playing === true && ui.video && ui.video.width > 0), 1400, 80) || await readUi();
        const seenTalk = motionLegacySceneSeen;
        send('pet:scene', 'talk-end');
        await sleepMs(500);
        const uiEnd = await pollUi((ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.yielded === false && ui.snap.playing === true && ui.video && ui.video.width > 0), 1400, 80) || await readUi();
        return { uiWork, uiTalk, uiEnd, seenWork, seenTalk, sceneSeenAfter: motionLegacySceneSeen, gestureYieldUntil: motionGestureYieldUntil, runtimeForm: motionRuntime.state().form };
      };
      const bScene = await sceneRead();
      const sceneUiOk = (ui) => Boolean(ui && singleMotion(ui) && ui.snap && ui.snap.poseId === 'idle' && ui.snap.visible === true && ui.snap.yielded === false && ui.snap.playing === true && ui.video && ui.video.width > 0 && ui.video.height > 0 && !stageVisible(ui));
      const bSceneOk = sceneUiOk(bScene.uiWork) && sceneUiOk(bScene.uiTalk) && sceneUiOk(bScene.uiEnd) && bScene.seenWork === '' && bScene.seenTalk === '' && bScene.sceneSeenAfter === '' && bScene.gestureYieldUntil === 0 && bScene.runtimeForm === 'flash' && currentForm() === 'flash';
      add('flash-live-legacy-scene-work-talk-never-yields-single-video', bSceneOk, JSON.stringify({ seenWork: bScene.seenWork, seenTalk: bScene.seenTalk, sceneSeenAfter: bScene.sceneSeenAfter, gestureYieldUntil: bScene.gestureYieldUntil, runtimeForm: bScene.runtimeForm, form: currentForm(), work: bScene.uiWork && { single: singleMotion(bScene.uiWork), stage: bScene.uiWork.stage, layerOn: bScene.uiWork.layerOn, snap: bScene.uiWork.snap && { visible: bScene.uiWork.snap.visible, playing: bScene.uiWork.snap.playing, yielded: bScene.uiWork.snap.yielded, poseId: bScene.uiWork.snap.poseId, tempoVisit: bScene.uiWork.snap.tempoVisit }, video: bScene.uiWork.video }, talk: bScene.uiTalk && { single: singleMotion(bScene.uiTalk), stage: bScene.uiTalk.stage, layerOn: bScene.uiTalk.layerOn, snap: bScene.uiTalk.snap && { visible: bScene.uiTalk.snap.visible, playing: bScene.uiTalk.snap.playing, yielded: bScene.uiTalk.snap.yielded, poseId: bScene.uiTalk.snap.poseId, tempoVisit: bScene.uiTalk.snap.tempoVisit }, video: bScene.uiTalk.video } }));
      record.legacyScene = { seenWork: bScene.seenWork, seenTalk: bScene.seenTalk, sceneSeenAfter: bScene.sceneSeenAfter, gestureYieldUntil: bScene.gestureYieldUntil, runtimeForm: bScene.runtimeForm, work: bScene.uiWork && { single: singleMotion(bScene.uiWork), stage: bScene.uiWork.stage, layerOn: bScene.uiWork.layerOn, snap: bScene.uiWork.snap && { visible: bScene.uiWork.snap.visible, playing: bScene.uiWork.snap.playing, yielded: bScene.uiWork.snap.yielded, poseId: bScene.uiWork.snap.poseId, tempoVisit: bScene.uiWork.snap.tempoVisit }, video: bScene.uiWork.video }, talk: bScene.uiTalk && { single: singleMotion(bScene.uiTalk), stage: bScene.uiTalk.stage, layerOn: bScene.uiTalk.layerOn, snap: bScene.uiTalk.snap && { visible: bScene.uiTalk.snap.visible, playing: bScene.uiTalk.snap.playing, yielded: bScene.uiTalk.snap.yielded, poseId: bScene.uiTalk.snap.poseId, tempoVisit: bScene.uiTalk.snap.tempoVisit }, video: bScene.uiTalk.video } };
      await capture('flashalive-legacy-scene-ignored');

      // C. 授权期间右键：单击=普通反应、双击=照常开菜单；不自动 revoke、不打断电脑任务、不切回 pro/旧渲染
      {
        const rcCalls = [];
        const rcTask = { id: 'selftest-rightclick-task', source: 'main', state: 'running', active: true, step: 0, totalSteps: 3, startedAt: Date.now(), endedAt: 0, updatedAt: Date.now(), text: 'selftest-rightclick', summary: '', code: '', reason: '' };
        const rcLease = { active: true, expiresAt: Date.now() + 600000, grantedAt: Date.now(), leaseId: 'selftest-rightclick-lease', remainingMs: 600000, idleRemainingMs: 120000, taskRemainingMs: 600000, stepsUsed: 1, stepsLeft: 20, maxSteps: 20, code: '', reason: '', pendingAsk: null, task: rcTask };
        computerTestHostPost = async (route, body) => {
          rcCalls.push({ route: String(route || ''), action: String(body && body.action || ''), source: String(body && body.source || ''), reason: String(body && body.reason || '') });
          if (route === '/computer/revoke') return { ...rcLease, active: false, expiresAt: 0, remainingMs: 0, reason: String(body && body.reason || 'right_click'), code: 'revoked', pendingAsk: null, task: { ...rcTask, state: 'interrupted', active: false, reason: String(body && body.reason || 'right_click'), endedAt: Date.now(), updatedAt: Date.now() } };
          return { ok: true };
        };
        try {
          applyComputerStatus(rcLease);
          await sleepMs(280);
          const rcG0 = await gestureState();
          const rPick = await characterWindow.webContents.executeJavaScript(`(function(){ var p = window.PetPickPoint ? window.PetPickPoint('body') : null; if (!p) p = { x: Math.round(innerWidth * 0.5), y: Math.round(innerHeight * 0.45) }; return { x: p.x, y: p.y }; })()`, true);
          const rx = Math.round(Number(rPick && rPick.x) || 150); const ry = Math.round(Number(rPick && rPick.y) || 150);
          const rightDownUp = async () => characterWindow.webContents.executeJavaScript(`(function(){ function ev(t,buttons){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:${rx},clientY:${ry},screenX:1300,screenY:700,button:2,buttons:buttons}); } window.dispatchEvent(ev('mousedown',2)); window.dispatchEvent(ev('mouseup',0)); })()`, true);
          await rightDownUp();
          await sleepMs(850);
          const rcG1 = await gestureState();
          const uiAfterRightSingle = await readUi();
          const callsAfterSingle = rcCalls.slice();
          const singleOk = computerStatus.active === true && Boolean(computerStatus.task && computerStatus.task.state === 'running') && callsAfterSingle.every((c) => c.route !== '/computer/revoke') && currentForm() === 'flash' && motionIsLive() && motionRuntime.state().form === 'flash' && reactionsOf(rcG1) > reactionsOf(rcG0) && rcG1 && rcG1.last && /right/.test(String(rcG1.last.reaction || rcG1.last.source || '')) && Boolean(uiAfterRightSingle) && singleMotion(uiAfterRightSingle) && uiAfterRightSingle.snap && uiAfterRightSingle.snap.yielded === false;
          // 右键双击：授权期间仍应照常打开菜单；不 revoke、不打断 task
          await rightDownUp();
          await sleepMs(120);
          await rightDownUp();
          const rcMenuOpened = await waitUntil(() => menuOpen === true, 2200, 50);
          const gMenu = await gestureState();
          const rcAfterDouble = { active: computerStatus.active, task: computerStatus.task && { state: computerStatus.task.state, active: computerStatus.task.active }, calls: rcCalls.slice() };
          if (menuOpen) closeMenu('selftest-rightclick');
          await sleepMs(250);
          const doubleOk = rcMenuOpened === true && Boolean(gMenu && gMenu.menuOpen === true) && rcAfterDouble.active === true && Boolean(rcAfterDouble.task && rcAfterDouble.task.state === 'running' && rcAfterDouble.task.active === true) && rcAfterDouble.calls.every((c) => c.route !== '/computer/revoke') && currentForm() === 'flash' && motionIsLive();
          add('right-click-while-lease-active-is-normal-reaction-no-revoke', singleOk, JSON.stringify({ active: computerStatus.active, task: computerStatus.task && { state: computerStatus.task.state, active: computerStatus.task.active, reason: computerStatus.task.reason }, calls: callsAfterSingle, reactionsBefore: reactionsOf(rcG0), reactionsAfter: reactionsOf(rcG1), lastGesture: rcG1 && rcG1.last, form: currentForm(), motionForm: motionRuntime && motionRuntime.state().form, ui: uiAfterRightSingle && { single: singleMotion(uiAfterRightSingle), stage: uiAfterRightSingle.stage, layerOn: uiAfterRightSingle.layerOn, snap: uiAfterRightSingle.snap && { visible: uiAfterRightSingle.snap.visible, yielded: uiAfterRightSingle.snap.yielded, poseId: uiAfterRightSingle.snap.poseId } } }));
          add('right-double-while-lease-active-opens-menu-no-revoke', doubleOk, JSON.stringify({ menuOpened: rcMenuOpened, gMenu: gMenu && { menuOpen: gMenu.menuOpen, machineMenus: gMenu.machine && gMenu.machine.total && gMenu.machine.total.menus, revokes: gMenu.machine && gMenu.machine.total && gMenu.machine.total.revokes }, active: rcAfterDouble.active, task: rcAfterDouble.task, calls: rcAfterDouble.calls, form: currentForm(), motionForm: motionRuntime && motionRuntime.state().form }));
          record.rightClickWhileLease = { single: { active: computerStatus.active, task: computerStatus.task && { state: computerStatus.task.state, active: computerStatus.task.active, reason: computerStatus.task.reason }, calls: callsAfterSingle, reactionsBefore: reactionsOf(rcG0), reactionsAfter: reactionsOf(rcG1), lastGesture: rcG1 && rcG1.last, form: currentForm() }, double: { menuOpened: rcMenuOpened, active: rcAfterDouble.active, task: rcAfterDouble.task, calls: rcAfterDouble.calls, form: currentForm(), motionForm: motionRuntime && motionRuntime.state().form } };
        } catch (error) {
          add('right-click-while-lease-active-selftest-exception', false, String(error && error.stack || error).slice(0, 700));
        } finally {
          computerTestHostPost = null;
          try { if (menuOpen) closeMenu('selftest-rightclick-cleanup'); } catch { /* ignore */ }
          try { applyComputerStatus({ active: false, expiresAt: 0, remainingMs: 0, pendingAsk: null, task: null, reason: 'idle' }); } catch { /* ignore */ }
          motionTestBlocked = '';
          computerTestHostPost = null;
        }
      }
    }
    add('screenshots-captured', shots.filter((x) => x.ok && x.bytes > 0).length >= 6, JSON.stringify(shots));
  } catch (error) {
    add('uiux2-selftest-exception', false, String(error && error.stack || error).slice(0, 900));
  }
  const okAll = checks.length > 0 && checks.every((c) => c.ok);
  try {
    fs.writeFileSync(outFile, JSON.stringify({ ok: okAll, at: Date.now(), pack: { packId: motionGraphInfo.packId, rev: motionGraphInfo.rev, degraded: motionGraphInfo.degraded, assets: motionPackState && motionPackState.assets ? motionPackState.assets.length : -1 }, checks, shots, record }, null, 2));
  } catch (error) { log(`uiux2 自检写结果失败：${String(error && error.message || error)}`); }
  log(`UIUX2 隔离自检：${okAll ? '通过' : '失败'}（${checks.filter((c) => c.ok).length}/${checks.length}）；截图 ${shots.filter((x) => x.ok).length}/${shots.length}`);
  setTimeout(() => { try { app.exit(okAll ? 0 : 1); } catch { app.quit(); } }, 300);
}

/**
 * P72-S2 后续 · 双层重影修复隔离 UI 验收（只由 --uifix-selftest-out 触发；真实 flash 皮肤/旧帧画布 + 真实 flash-next 视频层）。
 * 记录：pro 初始 stage 可见 → POST 等价 motionRequest(pose,idle) 切 flash → 读 DOM/计算样式/截图（修前双人、修后单人）→
 * yield/resume、interrupt、合成拖动/点击手势（旧 frameSetAction('drag'/'done') 不落到旧帧包）、切 pro、回 flash、fallback 都以「同一时刻只有一层可见」校验。
 */
async function runUiFixSelfTest(outFile) {
  const checks = [];
  const add = (name, ok, detail = '') => { checks.push({ name: String(name), ok: ok === true, detail: String(detail == null ? '' : detail).slice(0, 1400) }); };
  const shots = [];
  const uiRecord = {};
  const outDir = path.dirname(outFile);
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const snap = () => (motionRuntime && !motionRuntime.state().dead ? motionRuntime.snapshot() : null);
  const capture = async (name) => {
    try {
      const image = await characterWindow.webContents.capturePage();
      const size = image.getSize();
      const png = image.toPNG();
      const file = path.join(outDir, `${name}.png`);
      fs.writeFileSync(file, png);
      shots.push({ name, ok: true, bytes: png.length, width: size.width, height: size.height });
      return true;
    } catch (error) { shots.push({ name, ok: false, error: String(error && error.message || error).slice(0, 100) }); return false; }
  };
  const readUi = async () => {
    try {
      return await characterWindow.webContents.executeJavaScript(`(function(){
        function cs(el){ if(!el) return null; var c=getComputedStyle(el); return { visibility:c.visibility, opacity:c.opacity, pointerEvents:c.pointerEvents, display:c.display, zIndex:c.zIndex }; }
        function rect(el){ if(!el) return null; var r=el.getBoundingClientRect(); return { x:Math.round(r.x*100)/100, y:Math.round(r.y*100)/100, width:Math.round(r.width*100)/100, height:Math.round(r.height*100)/100 }; }
        var stage=document.getElementById('stage'); var layer=document.getElementById('pet-motion-layer'); var video=layer?layer.querySelector('video'):null; var anchor=layer?layer.querySelector('img'):null; var pm=window.PetMotion;
        return { innerWidth:innerWidth, innerHeight:innerHeight, dpr:devicePixelRatio, htmlClass:String(document.documentElement.className||''), bodyClass:String(document.body.className||''), stage:cs(stage), stageRect:rect(stage), layer:cs(layer), layerOn:!!(layer&&layer.classList.contains('on')), anchor:anchor?{src:anchor.getAttribute('src')||'', rect:rect(anchor), style:cs(anchor)}:null, video:video?{src:video.getAttribute('src')||'', rect:rect(video), style:cs(video), width:video.videoWidth, height:video.videoHeight, fit:getComputedStyle(video).objectFit, position:getComputedStyle(video).objectPosition, playbackRate:video.playbackRate, currentTime:video.currentTime, duration:video.duration, loop:video.loop, paused:video.paused}:null, diag:pm&&typeof pm.diag==='function'?pm.diag():null, snap:pm?pm.snapshot():null };
      })()`, true);
    } catch { return null; }
  };
  const pollUi = async (pred, timeoutMs = 4000, stepMs = 50) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await readUi();
      try { if (last && pred(last)) return last; } catch { /* ignore */ }
      await sleepMs(stepMs);
    }
    return last;
  };
  const classActive = (ui) => Boolean(ui && /\bpet-motion-active\b/.test(`${ui.htmlClass} ${ui.bodyClass}`));
  const stageVisible = (ui) => Boolean(ui && ui.stage && ui.stage.visibility === 'visible' && Number(ui.stage.opacity) > 0.99);
  const stageHidden = (ui) => Boolean(ui && ui.stage && ui.stage.visibility === 'hidden' && Number(ui.stage.opacity) < 0.01);
  const singleMotion = (ui) => Boolean(ui && ui.layerOn && classActive(ui) && stageHidden(ui) && ui.layer && ui.layer.display !== 'none');
  const summary = (ui) => (ui ? { innerWidth: ui.innerWidth, innerHeight: ui.innerHeight, dpr: ui.dpr, htmlClass: ui.htmlClass, bodyClass: ui.bodyClass, stage: ui.stage, stageRect: ui.stageRect, layer: ui.layer, layerOn: ui.layerOn, video: ui.video, anchor: ui.anchor, diag: ui.diag } : null);
  const fmt = (ui) => ({ inner: ui && [ui.innerWidth, ui.innerHeight], dpr: ui && ui.dpr, htmlClass: ui && ui.htmlClass, bodyClass: ui && ui.bodyClass, stage: ui && ui.stage, layerOn: ui && ui.layerOn, layer: ui && ui.layer, video: ui && ui.video && { width: ui.video.width, height: ui.video.height, rect: ui.video.rect, fit: ui.video.fit, position: ui.video.position, rate: ui.video.playbackRate }, diag: ui && ui.diag });
  try {
    add('renderer-ready', (await waitRendererReady(20000)) === true);
    await pollUi((ui) => Boolean(ui && ui.snap), 8000, 150);
    await sleepMs(700);
    add('pack-real-loaded', motionIsLive() === true && motionGraphInfo.packId === 'flash-next-graph' && motionGraphInfo.degraded === false && motionPackState && motionPackState.assets && motionPackState.assets.length === 47, JSON.stringify({ packId: motionGraphInfo.packId, degraded: motionGraphInfo.degraded, assets: motionPackState && motionPackState.assets && motionPackState.assets.length, form: currentForm(), backend: rendererBackend }));
    // A. pro 初始：旧 stage 可见、motion 层隐藏、无 class
    const uiPro = await readUi();
    uiRecord.pro = summary(uiPro);
    await capture('uifix-pro');
    add('pro-initial-stage-visible', currentForm() === 'pro' && !classActive(uiPro) && uiPro && uiPro.layerOn === false && stageVisible(uiPro), JSON.stringify({ form: currentForm(), backend: rendererBackend, cls: classActive(uiPro), layerOn: uiPro && uiPro.layerOn, stage: uiPro && uiPro.stage }));
    // B. 与现场同路径：motionRequest pose idle 切 flash（真实 flash 皮肤旧帧画布在 stge 里 + flash-next 视频层）
    const req = motionRequest('pose', 'idle', { force: true, reason: 'uifix-selftest' });
    add('request-pose-idle-ok', Boolean(req && req.ok === true && currentForm() === 'flash' && motionRuntime && motionRuntime.state().form === 'flash'), JSON.stringify({ ok: req && req.ok, code: req && req.code, form: currentForm(), rtForm: motionRuntime && motionRuntime.state().form }));
    const uiFlashEarly = await pollUi((ui) => Boolean(ui && currentForm() === 'flash' && ui.snap && ui.snap.visible === true && ui.layerOn && ui.video && ui.video.width > 0 && Number(ui.video.currentTime) >= 0.05), 7000, 60);
    uiRecord.flashEarly = summary(uiFlashEarly);
    await sleepMs(900); // 等旧皮肤过渡淡入结束（before 现场 stage opacity 会从 0.1 渐到 1）再读/截图，避免淡入中误判
    let uiFlash = await readUi();
    if (!uiFlash || !uiFlash.layerOn) uiFlash = await pollUi((ui) => Boolean(ui && ui.layerOn && ui.video && ui.video.width > 0), 2500, 60);
    uiRecord.flash = summary(uiFlash);
    await capture('uifix-flash');
    add('flash-window-570x646', Boolean(uiFlash) && Math.abs(uiFlash.innerWidth - 570) <= 1 && Math.abs(uiFlash.innerHeight - 646) <= 1, `inner=${uiFlash && uiFlash.innerWidth}x${uiFlash && uiFlash.innerHeight} dpr=${uiFlash && uiFlash.dpr}`);
    add('flash-single-motion-layer', singleMotion(uiFlash) && Boolean(uiFlash.snap) && uiFlash.snap.mode === 'pose' && uiFlash.snap.poseId === 'idle', JSON.stringify(fmt(uiFlash)));
    add('flash-video-contains-no-crop', Boolean(uiFlash && uiFlash.video) && uiFlash.video.fit === 'contain' && /bottom|100%/.test(String(uiFlash.video.position)) && uiFlash.video.width === 448 && uiFlash.video.height === 560, JSON.stringify(uiFlash && uiFlash.video));
    if (uiFlash && uiFlash.video) {
      const w = uiFlash.innerWidth; const h = uiFlash.innerHeight; const vw = uiFlash.video.width; const vh = uiFlash.video.height;
      const scale = Math.min(w / vw, h / vh);
      uiRecord.geometry = { window: { width: w, height: h }, intrinsic: { width: vw, height: vh }, scale: Math.round(scale * 1000) / 1000, content: { width: Math.round(vw * scale * 10) / 10, height: Math.round(vh * scale * 10) / 10, left: Math.round((w - vw * scale) / 2 * 10) / 10, top: Math.round((h - vh * scale) * 10) / 10 } };
    }
    add('flash-video-geometry', Boolean(uiRecord.geometry) && uiRecord.geometry.content.width <= uiRecord.geometry.window.width + 0.5 && uiRecord.geometry.content.height <= uiRecord.geometry.window.height + 0.5 && Math.abs(uiRecord.geometry.content.height - uiRecord.geometry.window.height) <= 1, JSON.stringify(uiRecord.geometry));
    // C. yield → 旧 stage 恢复；resume → 再次只 motion
    rawSend('pet:motion', { type: 'yield', reason: 'uifix-yield' });
    const uiYield = await pollUi((ui) => Boolean(ui && !ui.layerOn && stageVisible(ui) && !classActive(ui)), 2500, 50);
    uiRecord.yield = summary(uiYield);
    await capture('uifix-yield');
    add('yield-restores-legacy-stage', Boolean(uiYield) && !classActive(uiYield) && uiYield.layerOn === false && stageVisible(uiYield), JSON.stringify(fmt(uiYield)));
    rawSend('pet:motion', { type: 'resume' });
    const uiResume = await pollUi((ui) => Boolean(ui && ui.layerOn && singleMotion(ui)), 2500, 50);
    uiRecord.resume = summary(uiResume);
    add('resume-hides-legacy-again', singleMotion(uiResume), JSON.stringify(fmt(uiResume)));
    // D. 动作图硬打断（interrupt override）：仍单层
    try { motionRuntime.interrupt('override', { force: true }); } catch { /* ignore */ }
    await sleepMs(260);
    const uiInterrupt = await readUi();
    uiRecord.interrupt = summary(uiInterrupt);
    add('interrupt-keeps-single-motion', singleMotion(uiInterrupt), JSON.stringify(fmt(uiInterrupt)));
    // E. 合成鼠标手势：拖动 → 主进程 dragging=true → 动作图 interrupt user-drag；旧 frameSetAction('drag') 被跳过（不报缺 clip）
    const beforeDrag = await readUi();
    const skippedBefore = beforeDrag && beforeDrag.diag ? Number(beforeDrag.diag.legacyFrameSkipped) || 0 : 0;
    const failBefore = beforeDrag && beforeDrag.diag ? Number(beforeDrag.diag.legacyFrameFailures) || 0 : 0;
    const dragPt = await characterWindow.webContents.executeJavaScript(`(function(){ var cx=Math.round(innerWidth*0.5), cy=Math.round(innerHeight*0.42); function ev(t,x,y,sx,sy,btns){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:x,clientY:y,screenX:sx,screenY:sy,button:0,buttons:btns}); } window.dispatchEvent(ev('mousedown',cx,cy,1200,600,1)); window.dispatchEvent(ev('mousemove',cx+16,cy+7,1216,607,1)); return {cx:cx,cy:cy}; })()`, true);
    const dragged = await pollUi((ui) => { try { const s = motionRuntime && motionRuntime.snapshot(); return Boolean(ui && ui.layerOn && stageHidden(ui) && s && s.lastInterrupt && s.lastInterrupt.reason === 'user-drag'); } catch { return false; } }, 2500, 40);
    uiRecord.drag = summary(dragged);
    await capture('uifix-drag');
    const dragInterrupt = motionRuntime ? motionRuntime.snapshot().lastInterrupt : null;
    add('drag-gesture-interrupts-motion-not-legacy', Boolean(dragged) && singleMotion(dragged) && dragged.diag && dragged.diag.legacyFrameSkipped >= skippedBefore + 1 && dragged.diag.legacyFrameFailures === failBefore, JSON.stringify({ pt: dragPt, diagBefore: beforeDrag && beforeDrag.diag, diag: dragged && dragged.diag, interrupt: dragInterrupt && { reason: dragInterrupt.reason, code: dragInterrupt.code } }));
    await characterWindow.webContents.executeJavaScript(`(function(){ var cx=${Math.round(Number(dragPt && dragPt.cx) || 285) + 16}, cy=${Math.round(Number(dragPt && dragPt.cy) || 271) + 7}; function ev(t,x,y,sx,sy,btns){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:x,clientY:y,screenX:sx,screenY:sy,button:0,buttons:btns}); } window.dispatchEvent(ev('mouseup',cx,cy,1216,607,0)); })()`, true).catch(() => {});
    await sleepMs(500);
    add('drag-end-clears-main-dragging', dragging === false, `dragging=${dragging}`);
    // F. 合成点击：反应/场景旧动作也全部在 motion 可见时被跳过，不产生旧失败/回退
    const beforeClick = await readUi();
    const failBeforeClick = beforeClick && beforeClick.diag ? Number(beforeClick.diag.legacyFrameFailures) || 0 : 0;
    const skippedBeforeClick = beforeClick && beforeClick.diag ? Number(beforeClick.diag.legacyFrameSkipped) || 0 : 0;
    await characterWindow.webContents.executeJavaScript(`(function(){ var cx=Math.round(innerWidth*0.5), cy=Math.round(innerHeight*0.42); function ev(t,x,y,sx,sy,btns){ return new MouseEvent(t,{bubbles:true,cancelable:true,view:window,clientX:x,clientY:y,screenX:sx,screenY:sy,button:0,buttons:btns}); } window.dispatchEvent(ev('mousedown',cx,cy,1200,600,1)); window.dispatchEvent(ev('mouseup',cx,cy,1200,600,0)); })()`, true);
    await sleepMs(500);
    const afterClick = await readUi();
    uiRecord.click = summary(afterClick);
    add('click-keeps-single-and-no-legacy-failure', Boolean(afterClick) && singleMotion(afterClick) && afterClick.diag && afterClick.diag.legacyFrameFailures === failBeforeClick && Number(afterClick.diag.runtimeFallbackCount || 0) === Number((beforeClick && beforeClick.diag && beforeClick.diag.runtimeFallbackCount) || 0), JSON.stringify({ diag: afterClick && afterClick.diag, skippedDelta: afterClick && afterClick.diag ? (Number(afterClick.diag.legacyFrameSkipped) || 0) - skippedBeforeClick : -1 }));
    // G. 切回 pro：motion 层 release + 旧 stage 恢复
    const swPro = motionSwitchTo('pro', 'uifix-selftest');
    const uiPro2 = await pollUi((ui) => Boolean(ui && currentForm() === 'pro' && !ui.layerOn && stageVisible(ui) && !classActive(ui) && ui.snap && ui.snap.visible === false), 5000, 60);
    uiRecord.proAgain = summary(uiPro2);
    await capture('uifix-pro-again');
    add('pro-restores-legacy-stage', Boolean(swPro && swPro.ok === true) && currentForm() === 'pro' && Boolean(uiPro2) && !classActive(uiPro2) && uiPro2.layerOn === false && stageVisible(uiPro2) && uiPro2.snap && uiPro2.snap.visible === false, JSON.stringify({ sw: swPro && { ok: swPro.ok, code: swPro.code }, form: currentForm(), ui: fmt(uiPro2) }));
    // H. 再切 flash（pose sit，经真实 5167ms 边到站）：始终只有 motion 一层
    const reqSit = motionRequest('pose', 'sit', { force: true, reason: 'uifix-selftest-sit' });
    add('request-pose-sit-ok', Boolean(reqSit && reqSit.ok === true && currentForm() === 'flash'), JSON.stringify({ ok: reqSit && reqSit.ok, code: reqSit && reqSit.code, form: currentForm() }));
    const duringSit = await pollUi((ui) => Boolean(ui && ui.layerOn && ui.video && Number(ui.video.currentTime) > 0.25 && ui.snap && ui.snap.mode === 'edge'), 3000, 60);
    uiRecord.flashSitEdge = summary(duringSit);
    await capture('uifix-flash-sit-edge');
    add('flash-sit-edge-single-motion', singleMotion(duringSit), JSON.stringify(fmt(duringSit)));
    const arrivedSit = await pollUi((ui) => Boolean(ui && ui.snap && ui.snap.mode === 'pose' && ui.snap.poseId === 'sit' && ui.layerOn), 8000, 120);
    uiRecord.flashSitPose = summary(arrivedSit);
    add('flash-sit-arrived-single-motion', singleMotion(arrivedSit) && Boolean(arrivedSit.snap) && arrivedSit.snap.poseId === 'sit' && arrivedSit.snap.mode === 'pose', JSON.stringify(fmt(arrivedSit)));
    // I. 错误回退（motionFallbackToLegacy → release + 回 pro）：stage 恢复，不黑屏
    motionFallbackToLegacy('uifix-test');
    const uiFallback = await pollUi((ui) => Boolean(ui && currentForm() === 'pro' && !ui.layerOn && stageVisible(ui) && !classActive(ui)), 6000, 60);
    uiRecord.fallback = summary(uiFallback);
    await capture('uifix-fallback-pro');
    add('fallback-restores-legacy-stage', Boolean(uiFallback) && !classActive(uiFallback) && uiFallback.layerOn === false && stageVisible(uiFallback) && !motionIsLive(), JSON.stringify({ form: currentForm(), live: motionIsLive(), ui: fmt(uiFallback) }));
    add('screenshots-captured', shots.filter((x) => x.ok && x.bytes > 0).length >= 4, JSON.stringify(shots));
  } catch (error) {
    add('uifix-selftest-exception', false, String(error && error.stack || error).slice(0, 800));
  }
  const okAll = checks.length > 0 && checks.every((c) => c.ok);
  try {
    fs.writeFileSync(outFile, JSON.stringify({ ok: okAll, at: Date.now(), pack: { packId: motionGraphInfo.packId, rev: motionGraphInfo.rev, degraded: motionGraphInfo.degraded, assets: motionPackState && motionPackState.assets ? motionPackState.assets.length : -1 }, checks, shots, ui: uiRecord }, null, 2));
  } catch (error) { log(`uifix 自检写结果失败：${String(error && error.message || error)}`); }
  log(`双层修复隔离自检：${okAll ? '通过' : '失败'}（${checks.filter((c) => c.ok).length}/${checks.length}）；截图 ${shots.filter((x) => x.ok).length}/${shots.length}`);
  setTimeout(() => { try { app.exit(okAll ? 0 : 1); } catch { app.quit(); } }, 300);
}

async function runRealPackSelfTest(outFile) {
  const checks = [];
  const add = (name, ok, detail = '') => { checks.push({ name: String(name), ok: ok === true, detail: String(detail == null ? '' : detail).slice(0, 500) }); };
  const shots = [];
  const rs = async () => {
    try {
      const value = await characterWindow.webContents.executeJavaScript('(window.PetMotion && window.PetMotion.snapshot && window.PetMotion.snapshot()) || null', true);
      return value && typeof value === 'object' ? value : null;
    } catch { return null; }
  };
  const poll = async (fn, timeoutMs, stepMs = 50) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if (await fn()) return true; } catch { /* ignore */ }
      await wait(stepMs);
    }
    try { return Boolean(await fn()); } catch { return false; }
  };
  const snap = () => (motionRuntime ? motionRuntime.snapshot() : null);
  const tsNow = () => (motionRuntime ? motionRuntime.tempoStatus() : null);
  const pause = (ms) => wait(ms);
  const outDir = path.dirname(outFile);
  const capture = async (name) => {
    try {
      const image = await characterWindow.webContents.capturePage();
      const png = image ? image.toPNG() : null;
      if (!png || !png.length) { shots.push({ name, ok: false, bytes: 0 }); return false; }
      const file = path.join(outDir, `${name}.png`);
      fs.writeFileSync(file, png);
      shots.push({ name, ok: true, bytes: png.length });
      return true;
    } catch (error) { shots.push({ name, ok: false, error: String(error && error.message || error).slice(0, 80) }); return false; }
  };
  const happyMood = Object.freeze({ emotions: Object.freeze({ happiness: 900, anger: 300, sadness: 300, fear: 300 }), feelings: Object.freeze({ justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 6, honesty: 0, love: 8, curiosity: 6 }) });
  const sadMood = Object.freeze({ emotions: Object.freeze({ happiness: 200, anger: 300, sadness: 900, fear: 300 }), feelings: Object.freeze({ justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love: 0, curiosity: -5 }) });
  try {
    add('renderer-ready', (await waitRendererReady(20000)) === true);
    await poll(async () => Boolean(await rs()), 8000, 150);
    const info = { packId: motionGraphInfo.packId, rev: motionGraphInfo.rev, degraded: motionGraphInfo.degraded, reason: motionGraphInfo.reason, assets: motionPackState && motionPackState.assets ? motionPackState.assets.length : -1, dir: motionGraphInfo.packDir };
    add('pack-loaded-real', motionIsLive() === true && info.packId === 'flash-next-graph' && info.rev === 'r17-2' && info.degraded === false, JSON.stringify(info));
    add('pack-assets-47', info.assets === 47, `assets=${info.assets}`);
    let catalog = null;
    let caps = null;
    try { catalog = motionRuntime.catalog(); caps = motionRuntime.capabilities(); } catch { /* ignore */ }
    add('pack-shape', Boolean(catalog) && catalog.poses.length === 12 && catalog.edges.length === 23 && catalog.routes.length === 6 && Boolean(caps) && caps.flash.available === true && caps.flash.poses.length === 12 && caps.flash.edges.length === 23 && caps.flash.routes.length === 6, JSON.stringify({ poses: catalog && catalog.poses.length, edges: catalog && catalog.edges.length, routes: catalog && catalog.routes.length, flash: caps && caps.flash ? { poses: caps.flash.poses.length, edges: caps.flash.edges.length, routes: caps.flash.routes.length } : null }));
    add('startup-form-pro', currentForm() === 'pro', currentForm());
    add('pack-dir-is-real-flash-next', String(info.dir || '').replace(/\\/g, '/').toLowerCase().endsWith('/data/pet/packs/flash-next'), info.dir);

    // ── 1) greet-wave 路线（真实透明 WebM：边 5167ms + wave cycle 循环 + ended 确认 + 回 pro）──
    const gr = motionRequest('route', 'greet-wave', { force: true, entry: 'cut', reason: 'realpack' });
    add('greet-wave-switches-flash', gr.ok === true && currentForm() === 'flash' && Boolean(motionRuntime) && motionRuntime.state().form === 'flash', JSON.stringify({ ok: gr.ok, code: gr.code, form: gr.form }));
    const wave = { edgeSeen: false, edgePlan: null, edgeSamples: [], sawEnded: false, edgeClockStart: 0, sawTimeoutInterrupt: false, edgeArrivedAt: -1, loopSeen: false, loopTempo: null, loopVideo: null, loopMaxLoopsDone: 0, loopsConfirmed: false, routeEnded: false, routeEndMs: -1 };
    const grRouteStart = Date.now();
    let floorsRecorded = [];
    const confirmStart = motionTestConfirmLog.length;
    for (let i = 0; i < 1100; i += 1) {
      const s = snap();
      const t = tsNow();
      const r = await rs();
      if (t && Array.isArray(t.routeTimeouts) && t.routeTimeouts.length > floorsRecorded.length) floorsRecorded = t.routeTimeouts;
      if (s && s.lastInterrupt && s.lastInterrupt.code === 'PET_ROUTE_TIMEOUT') wave.sawTimeoutInterrupt = true;
      if (s && s.mode === 'edge' && s.edgeId === 'idle-to-wave' && !wave.edgeSeen) {
        wave.edgeSeen = true;
        wave.edgePlan = t && t.edge ? { edgeId: t.edge.edgeId, playbackRate: t.edge.playbackRate, wallMs: t.edge.wallMs, clipMs: t.edge.clipMs } : null;
        wave.edgeClockStart = Date.now();
      }
      if (s && s.mode === 'edge' && s.edgeId === 'idle-to-wave' && r && r.visible && r.videoKind === 'edge' && r.videoWidth > 0) {
        if (wave.edgeSamples.length < 400 && (wave.edgeSamples.length === 0 || Date.now() - wave.edgeSamples[wave.edgeSamples.length - 1].at >= 450)) {
          wave.edgeSamples.push({ at: Date.now(), currentTime: r.videoCurrentTime, duration: r.videoDuration, playbackRate: r.playbackRate, ended: r.videoEnded, paused: r.videoPaused, width: r.videoWidth, height: r.videoHeight });
        }
        if (r.videoEnded === true) wave.sawEnded = true;
        if (!wave.shotEdge && r.videoCurrentTime > 1.2) { wave.shotEdge = true; await capture('realpack-frame-greet-edge'); }
      }
      if (s && s.mode === 'pose' && s.poseId === 'wave') {
        if (wave.edgeArrivedAt < 0) wave.edgeArrivedAt = Date.now() - wave.edgeClockStart;
        if (!wave.loopTempo && t && t.pose && t.pose.poseId === 'wave') wave.loopTempo = { isCycle: t.pose.isCycle, loops: t.pose.loops, holdMs: t.pose.holdMs, playbackRate: t.pose.playbackRate, cycleMs: t.pose.cycleMs };
        if (t && t.pose && t.pose.loopsConfirmed === true) wave.loopsConfirmed = true;
        if (r && r.visible && r.videoKind === 'loop' && r.poseId === 'wave' && r.videoWidth > 0) {
          wave.loopSeen = true;
          wave.loopVideo = { playbackRate: r.playbackRate, loop: r.videoLoop, loopCycles: r.loopCycles, loopsDone: r.loopsDone, currentTime: r.videoCurrentTime, duration: r.videoDuration, playing: r.playing, width: r.videoWidth };
          wave.loopMaxLoopsDone = Math.max(wave.loopMaxLoopsDone, r.loopsDone || 0);
          if (!wave.shotLoop && r.videoCurrentTime > 1.2) { wave.shotLoop = true; await capture('realpack-frame-wave-loop'); }
        }
      }
      if (wave.edgeSeen && (!s || !s.routeId)) { wave.routeEnded = true; wave.routeEndMs = Date.now() - grRouteStart; break; }
      await wait(30);
    }
    add('greet-wave-edge-video-played', Boolean(wave.edgePlan) && wave.edgePlan.clipMs === 5167 && wave.edgePlan.playbackRate >= 0.92 && wave.edgePlan.playbackRate <= 1.18 && Math.abs(wave.edgePlan.wallMs - Math.round(5167 / wave.edgePlan.playbackRate)) <= 1 && wave.edgeSamples.length >= 3 && wave.edgeSamples.every((x) => x.width > 0), JSON.stringify({ plan: wave.edgePlan, samples: wave.edgeSamples.slice(0, 6) }));
    add('greet-wave-edge-progresses-to-end', wave.sawEnded === true && wave.edgeSamples.some((x) => x.currentTime >= x.duration - 0.12), JSON.stringify(wave.edgeSamples.slice(-3)));
    const greetConfirms = motionTestConfirmLog.slice(confirmStart);
    const greetEndedOk = greetConfirms.some((x) => x.type === 'edge-ended' && x.edgeId === 'idle-to-wave' && x.ok);
    const greetCyclesOk = greetConfirms.some((x) => x.type === 'cycles-done' && x.poseId === 'wave' && x.ok);
    add('greet-wave-arrived-after-ended', (wave.sawEnded === true || greetEndedOk) && greetEndedOk && wave.edgeArrivedAt >= (wave.edgePlan ? wave.edgePlan.wallMs : 999999) - 80 && wave.edgeArrivedAt < (wave.edgePlan ? wave.edgePlan.wallMs : 0) + 1800, `arrivedAt=${wave.edgeArrivedAt}ms wallMs=${wave.edgePlan && wave.edgePlan.wallMs} sawEnded=${wave.sawEnded} confirmLogged=${greetEndedOk}`);
    add('greet-wave-cycle-loop-played', wave.loopSeen === true && Boolean(wave.loopTempo) && wave.loopTempo.isCycle === true && wave.loopTempo.loops >= 1 && wave.loopTempo.loops <= 4 && wave.loopTempo.holdMs >= Math.ceil(wave.loopTempo.loops * 5167 / wave.loopTempo.playbackRate) - 0.001 && wave.loopTempo.playbackRate >= 0.94 && wave.loopTempo.playbackRate <= 1.10 && wave.loopVideo.loop !== true && wave.loopVideo.loopCycles === wave.loopTempo.loops && wave.loopVideo.width > 0, JSON.stringify({ tempo: wave.loopTempo, video: wave.loopVideo }));
    add('greet-wave-cycle-loops-progress', wave.loopMaxLoopsDone >= 2 && (wave.loopsConfirmed === true || greetCyclesOk), `maxLoopsDone=${wave.loopMaxLoopsDone} loopsConfirmed=${wave.loopsConfirmed} cyclesConfirmLogged=${greetCyclesOk}`);
    add('greet-wave-route-completes-no-timeout', wave.routeEnded === true && wave.sawTimeoutInterrupt === false, `routeEnd=${wave.routeEnded} endMs=${wave.routeEndMs} timeout=${wave.sawTimeoutInterrupt}`);
    add('greet-wave-returns-pro', await poll(() => currentForm() === 'pro' && Boolean(motionRuntime) && motionRuntime.state().form === 'pro', 6000, 60), `${currentForm()}/${motionRuntime && motionRuntime.state().form}`);
    const greetFloor = floorsRecorded.find((x) => x.routeId === 'greet-wave');
    const wakeFloor = floorsRecorded.find((x) => x.routeId === 'wake-greet');
    add('tempo-route-timeout-floors-recorded', Boolean(greetFloor) && greetFloor.baseTimeoutMs === 15000 && greetFloor.engineTimeoutMs > 15000 && Boolean(wakeFloor) && wakeFloor.baseTimeoutMs === 60000 && wakeFloor.engineTimeoutMs > 60000, JSON.stringify(floorsRecorded));

    // ── 2) 417ms fallback 边：idle→walk / idle→eat / idle→work（真 WebM + ended 确认到站）──
    const fallbackCase = async (target, edgeId) => {
      const rec = { target, edgeId, started: false, plan: null, sawEnded: false, endedConfirmedSeen: false, maxTime: 0, width: 0, arrived: false, elapsedMs: -1, graceFallback: false };
      const logFrom = motionTestConfirmLog.length;
      const rr = motionRequest('pose', target, { force: true, reason: 'realpack-fallback' });
      rec.started = rr.ok === true && currentForm() === 'flash';
      const t0 = Date.now();
      for (let i = 0; i < 400; i += 1) {
        const s = snap(); const t = tsNow(); const r = await rs();
        if (!rec.plan && t && t.edge && t.edge.edgeId === edgeId) rec.plan = { edgeId: t.edge.edgeId, playbackRate: t.edge.playbackRate, wallMs: t.edge.wallMs, clipMs: t.edge.clipMs };
        if (t && t.edge && t.edge.edgeId === edgeId && t.edge.endedConfirmed === true) rec.endedConfirmedSeen = true;
        if (s && s.mode === 'edge' && s.edgeId === edgeId && r && r.videoKind === 'edge' && r.videoWidth > 0) {
          rec.width = Math.max(rec.width, r.videoWidth); rec.maxTime = Math.max(rec.maxTime, r.videoCurrentTime);
          if (r.videoEnded === true) rec.sawEnded = true;
        }
        if (s && s.mode === 'pose' && s.poseId === target) { rec.arrived = true; rec.elapsedMs = Date.now() - t0; break; }
        await wait(20);
      }
      rec.confirmLogged = motionTestConfirmLog.slice(logFrom).some((x) => x.type === 'edge-ended' && x.edgeId === edgeId && x.ok);
      rec.graceFallback = rec.arrived && !(rec.sawEnded || rec.endedConfirmedSeen || rec.confirmLogged);
      rec.ok = rec.started && rec.arrived && Boolean(rec.plan) && rec.plan.clipMs === 417 && rec.width > 0 && rec.maxTime > 0.1 && (rec.sawEnded || rec.endedConfirmedSeen || rec.confirmLogged);
      return rec;
    };
    const walkCase = await fallbackCase('walk', 'idle-to-walk');
    add('fallback-idle-to-walk-417-ended-arrive', walkCase.ok === true, JSON.stringify(walkCase));
    // loop-walk：真实 5167ms cycle 循环（loops/hold/loopRate 由 tempo 计划）
    const walkLoop = { seen: false, tempo: null, video: null, maxLoopsDone: 0, confirmed: false, timeAdvanced: 0 };
    {
      const t = tsNow();
      walkLoop.tempo = t && t.pose ? { isCycle: t.pose.isCycle, loops: t.pose.loops, holdMs: t.pose.holdMs, playbackRate: t.pose.playbackRate, cycleMs: t.pose.cycleMs, loopKind: t.pose.loopKind } : null;
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const tt = tsNow(); const r = await rs();
        if (tt && tt.pose && tt.pose.poseId === 'walk') {
          if (tt.pose.loopsConfirmed === true) walkLoop.confirmed = true;
          if (!walkLoop.tempo) walkLoop.tempo = { isCycle: tt.pose.isCycle, loops: tt.pose.loops, holdMs: tt.pose.holdMs, playbackRate: tt.pose.playbackRate, cycleMs: tt.pose.cycleMs, loopKind: tt.pose.loopKind };
        }
        if (r && r.visible && r.videoKind === 'loop' && r.poseId === 'walk' && r.videoWidth > 0) {
          walkLoop.seen = true;
          walkLoop.video = { playbackRate: r.playbackRate, loop: r.videoLoop, loopCycles: r.loopCycles, loopsDone: r.loopsDone, currentTime: r.videoCurrentTime, duration: r.videoDuration, playing: r.playing, width: r.videoWidth };
          walkLoop.maxLoopsDone = Math.max(walkLoop.maxLoopsDone, r.loopsDone || 0);
          walkLoop.timeAdvanced = Math.max(walkLoop.timeAdvanced, r.videoCurrentTime);
          if (!walkLoop.shot && r.videoCurrentTime > 1.5) { walkLoop.shot = true; await capture('realpack-frame-walk-loop'); }
        }
        if (walkLoop.seen && (walkLoop.maxLoopsDone >= (walkLoop.tempo ? walkLoop.tempo.loops : 99) || walkLoop.confirmed || walkLoop.timeAdvanced > 2.2)) break;
        await wait(40);
      }
    }
    add('loop-walk-cycle-loop-plays', walkLoop.seen === true && Boolean(walkLoop.tempo) && walkLoop.tempo.isCycle === true && walkLoop.tempo.loopKind === 'cycle' && walkLoop.tempo.loops >= 1 && walkLoop.tempo.loops <= 4 && walkLoop.tempo.holdMs >= Math.ceil(walkLoop.tempo.loops * 5167 / walkLoop.tempo.playbackRate) - 0.001 && walkLoop.tempo.playbackRate >= 0.94 && walkLoop.tempo.playbackRate <= 1.10 && walkLoop.video.loop !== true && walkLoop.video.loopCycles === walkLoop.tempo.loops && Math.abs(walkLoop.video.playbackRate - walkLoop.tempo.playbackRate) < 0.001 && walkLoop.timeAdvanced > 0.5, JSON.stringify(walkLoop));
    // walk → idle 回程（真实 5167ms 边）
    const back = { plan: null, sawEnded: false, endedConfirmedSeen: false, confirmLogged: false, maxTime: 0, width: 0, arrived: false, elapsedMs: -1 };
    {
      const backLogFrom = motionTestConfirmLog.length;
      const rb = motionRequest('pose', 'idle', { force: true, reason: 'realpack-walk-back' });
      const t0 = Date.now();
      if (rb.ok === true) {
        for (let i = 0; i < 700; i += 1) {
          const s = snap(); const t = tsNow(); const r = await rs();
          if (!back.plan && t && t.edge && t.edge.edgeId === 'walk-to-idle') back.plan = { edgeId: t.edge.edgeId, playbackRate: t.edge.playbackRate, wallMs: t.edge.wallMs, clipMs: t.edge.clipMs };
          if (t && t.edge && t.edge.edgeId === 'walk-to-idle' && t.edge.endedConfirmed === true) back.endedConfirmedSeen = true;
          if (s && s.mode === 'edge' && s.edgeId === 'walk-to-idle' && r && r.videoKind === 'edge' && r.videoWidth > 0) {
            back.width = Math.max(back.width, r.videoWidth); back.maxTime = Math.max(back.maxTime, r.videoCurrentTime);
            if (r.videoEnded === true) back.sawEnded = true;
          }
          if (s && s.mode === 'pose' && s.poseId === 'idle' && back.plan) { back.arrived = true; back.elapsedMs = Date.now() - t0; break; }
          await wait(25);
        }
      }
      back.confirmLogged = motionTestConfirmLog.slice(backLogFrom).some((x) => x.type === 'edge-ended' && x.edgeId === 'walk-to-idle' && x.ok);
    }
    add('walk-to-idle-return-video-arrives', back.arrived === true && Boolean(back.plan) && back.plan.clipMs === 5167 && back.width > 0 && back.maxTime > 1 && back.plan.playbackRate >= 0.92 && back.plan.playbackRate <= 1.18 && (back.sawEnded || back.endedConfirmedSeen || back.confirmLogged) && back.elapsedMs >= back.plan.wallMs - 100, JSON.stringify(back));
    // 从 idle 再进 fallback eat / work（每次后硬打断 override 回 idle）
    const eatCase = await fallbackCase('eat', 'idle-to-eat');
    add('fallback-idle-to-eat-417-ended-arrive', eatCase.ok === true, JSON.stringify(eatCase));
    if (motionRuntime) motionRuntime.interrupt('override', { force: true });
    await poll(() => snap() && snap().poseId === 'idle' && snap().mode === 'pose', 1500, 30);
    await pause(160);
    const workCase = await fallbackCase('work', 'idle-to-work');
    add('fallback-idle-to-work-417-ended-arrive', workCase.ok === true, JSON.stringify(workCase));
    if (motionRuntime) motionRuntime.interrupt('override', { force: true });
    await poll(() => snap() && snap().poseId === 'idle' && snap().mode === 'pose', 1500, 30);
    await pause(180);

    // ── 3) tempo 动态（真实 pack 边 5167ms）：happy 1.18× 提前到站；sad 0.92× 延后到站；都必须 ended 确认后到站 ──
    const tempoEdgeRun = async (target, edgeId, label) => {
      const rec = { label, target, edgeId, started: false, plan: null, rendererRate: 0, sawEnded: false, endedConfirmedSeen: false, confirmLogged: false, arrived: false, arrivedMs: -1, wallMs: -1, clipMs: -1, width: 0, maxTime: 0 };
      const tempoLogFrom = motionTestConfirmLog.length;
      const rr = motionRequest('pose', target, { force: true, reason: 'realpack-tempo' });
      rec.started = rr.ok === true;
      const t0 = Date.now();
      for (let i = 0; i < 800; i += 1) {
        const s = snap(); const t = tsNow(); const r = await rs();
        if (!rec.plan && t && t.edge && t.edge.edgeId === edgeId) { rec.plan = { edgeId: t.edge.edgeId, playbackRate: t.edge.playbackRate, wallMs: t.edge.wallMs, clipMs: t.edge.clipMs, visit: t.edge.visit }; rec.wallMs = t.edge.wallMs; rec.clipMs = t.edge.clipMs; }
        if (t && t.edge && t.edge.edgeId === edgeId && t.edge.endedConfirmed === true) rec.endedConfirmedSeen = true;
        if (s && s.mode === 'edge' && s.edgeId === edgeId && r && r.videoKind === 'edge' && r.videoWidth > 0) {
          rec.width = Math.max(rec.width, r.videoWidth); rec.maxTime = Math.max(rec.maxTime, r.videoCurrentTime);
          if (r.tempo && r.tempo.playbackRate) rec.rendererRate = r.tempo.playbackRate;
          if (r.videoEnded === true) rec.sawEnded = true;
        }
        if (s && s.mode === 'pose' && s.poseId === target && rec.plan) { rec.arrived = true; rec.arrivedMs = Date.now() - t0; break; }
        await wait(25);
      }
      rec.confirmLogged = motionTestConfirmLog.slice(tempoLogFrom).some((x) => x.type === 'edge-ended' && x.edgeId === edgeId && x.ok);
      rec.ok = rec.started && rec.arrived && Boolean(rec.plan) && rec.plan.clipMs === 5167 && rec.width > 0 && Math.abs(rec.rendererRate - rec.plan.playbackRate) < 0.0001 && rec.arrivedMs >= rec.wallMs - 90 && (rec.sawEnded || rec.endedConfirmedSeen || rec.confirmLogged);
      return rec;
    };
    motionTestMood = happyMood;
    await pause(140);
    const happyRun = await tempoEdgeRun('sit', 'idle-to-sit', 'happy');
    add('tempo-happy-edge-rate-1.18-arrives', happyRun.ok === true && happyRun.plan.playbackRate === 1.18 && happyRun.wallMs === Math.round(5167 / 1.18) && happyRun.arrivedMs >= happyRun.wallMs - 90 && happyRun.arrivedMs < 5167 + 350, JSON.stringify(happyRun));
    if (motionRuntime) motionRuntime.interrupt('override', { force: true });
    await poll(() => snap() && snap().poseId === 'idle' && snap().mode === 'pose', 1500, 30);
    await pause(180);
    motionTestMood = sadMood;
    await pause(140);
    const sadRun = await tempoEdgeRun('think', 'idle-to-think', 'sad');
    add('tempo-sad-edge-rate-0.92-arrives-late', sadRun.ok === true && sadRun.plan.playbackRate === 0.92 && sadRun.wallMs === Math.round(5167 / 0.92) && sadRun.arrivedMs >= 5167 && sadRun.arrivedMs >= sadRun.wallMs - 90, JSON.stringify(sadRun));
    if (motionRuntime) motionRuntime.interrupt('override', { force: true });
    motionTestMood = null;
    await poll(() => snap() && snap().poseId === 'idle' && snap().mode === 'pose', 1500, 30);
    add('screenshots-captured', shots.filter((x) => x.ok && x.bytes > 0).length >= 2, JSON.stringify(shots));
  } catch (error) {
    add('realpack-selftest-exception', false, String(error && error.stack || error).slice(0, 500));
  }
  const okAll = checks.length > 0 && checks.every((c) => c.ok);
  try {
    fs.writeFileSync(outFile, JSON.stringify({ ok: okAll, at: Date.now(), pack: { packId: motionGraphInfo.packId, rev: motionGraphInfo.rev, degraded: motionGraphInfo.degraded, assets: motionPackState && motionPackState.assets ? motionPackState.assets.length : -1, dir: motionGraphInfo.packDir }, checks, shots, finalTempo: motionRuntime ? motionRuntime.tempoStatus() : null }, null, 2));
  } catch (error) { log(`realpack 自检写结果失败：${String(error && error.message || error)}`); }
  log(`真实包隔离自检：${okAll ? '通过' : '失败'}（${checks.filter((c) => c.ok).length}/${checks.length}）；截图 ${shots.filter((x) => x.ok).length}/${shots.length}`);
  setTimeout(() => { try { app.exit(okAll ? 0 : 1); } catch { app.quit(); } }, 300);
}

app.whenReady().then(async () => {
    // P68-S1：离屏验「系统深色/亮色下白底气泡都保持白底」时强制主题。
    // （Chromium 的 --force-dark-mode 不改 prefers-color-scheme，必须走 nativeTheme。）
    if (ARGS.includes('--force-prefers-dark-mode')) {
      try { nativeTheme.themeSource = 'dark'; } catch {}
    } else if (ARGS.includes('--force-prefers-light-mode')) {
      try { nativeTheme.themeSource = 'light'; } catch {}
    }
    if (process.platform === 'darwin' && app.dock) app.dock.hide();
    installAssetProtocols();
    log(`窗口合成：${PET_GPU.gpu ? 'GPU（显式 opt-in）' : '软件（已禁用硬件加速；--pet-gpu / GENZAI_PET_GPU=1 可恢复 GPU）'}`);
    forceThrough = Boolean(readState().forceThrough);
    // P68-S2：隐藏态重启仍是小鲸鱼（state.json.form）；没写/非法回人形。
    petForm = whaleRender.formFromState(readState());
    eyesSettings = desktop.normalizeEyes(loadSettings().eyes);
    log(FRAME_PACK.ok
      ? `逐帧包就绪：${FRAME_PACK.id} · ${FRAME_PACK.actions.length} 动作 · ${(FRAME_PACK.totalBytes / 1048576).toFixed(2)}MB @ ${FRAME_PACK.dir}${FRAME_PACK.fallbackFrom ? `（新包不可用 ${FRAME_PACK.fallbackReason} → 回退 aboutme）` : ''}`
      : `未导入逐帧包（${FRAME_PACK.reason}${FRAME_PACK.detail ? `：${FRAME_PACK.detail}` : ''}）→ 回退 mesh/占位 @ ${PACK_DIR}`);
    // P67-S5：皮肤是运行期可选素材；缺 skin.json 不影响默认逐帧路径。
    log(SKIN.ok
      ? `皮肤就绪：${SKIN.id} · frame=${SKIN.frameSource}:${SKIN.framePack || SKIN.frameDir} · live2d=${SKIN.live2d.ok ? SKIN.live2d.model3 : '缺模型'} · backend=${desiredSkinBackend()} · 许可=${SKIN.license.name || '未写'}`
      : `未装皮肤（${SKIN.reason}${SKIN.detail ? `：${SKIN.detail}` : ''}）→ 沿用内置形象 @ ${SKIN_DIR}`);
    if (SKIN_RESOLUTION.fallback) {
      log(`皮肤回退：请求 ${SKIN_RESOLUTION.requestedId} → 实际 ${SKIN_RESOLUTION.activeId}（${SKIN_RESOLUTION.reason}）`);
    } else if (SKIN_RESOLUTION.reason) {
      log(`皮肤提示：${SKIN_RESOLUTION.activeId} · ${SKIN_RESOLUTION.reason}`);
    }
    // 默认逐帧：不取 Cubism Core、不联网、不加载 pixi；只有显式 opt-in 才走 Live2D 可选路径。
    if (live2dOptIn()) {
      await ensureLive2DCore();
    } else {
      live2dCore = { ok: false, source: 'off', bytes: 0, error: '未启用（默认逐帧后端）' };
      log('Live2D 未启用：默认逐帧后端，跳过 Core 下载与 vendor 加载');
    }
    createCharacterWindow();
    // P67-S1：拔屏/改分辨率/任务栏位置变化 → 回可见地面（测试窗在虚拟屏外，不动）。
    try {
      const onDisplayChange = (reason) => {
        if (TEST_MODE) return;
        repositionAfterDisplayChange(reason);
      };
      screen.on('display-added', () => onDisplayChange('display-added'));
      screen.on('display-removed', () => onDisplayChange('display-removed'));
      screen.on('display-metrics-changed', () => onDisplayChange('display-metrics-changed'));
    } catch (error) {
      log(`显示器变化监听不可用：${String(error?.message ?? error).slice(0, 120)}`);
    }
    // P66-S7：气泡/功能键/扳手窗改为第一次使用时创建（启动只留角色窗，省 2–3 个 renderer 进程）。
    createTray();
    startStatePolling();
    // P72-S2：统一动作图（没装运行包/开关关闭 → 什么都不做，旧路径与旧 chain-runner 原样工作）。
    try { motionInit('startup'); } catch (error) { motionLastError = String(error && error.message || error).slice(0, 120); log(`动作图启动失败（已忽略，走旧路径）：${motionLastError}`); }
    if (MOTION_SELFTEST_OUT) setTimeout(() => { void runMotionSelfTest(MOTION_SELFTEST_OUT); }, 1200);
    if (REALPACK_SELFTEST_OUT) setTimeout(() => { void runRealPackSelfTest(REALPACK_SELFTEST_OUT); }, 1200);
    if (UIFIX_SELFTEST_OUT) setTimeout(() => { void runUiFixSelfTest(UIFIX_SELFTEST_OUT); }, 1200);
    if (UIUX2_SELFTEST_OUT) setTimeout(() => { void runUiUx2SelfTest(UIUX2_SELFTEST_OUT); }, 1200);
    if (S9_SELFTEST_OUT) setTimeout(() => { void runS9SelfTest(S9_SELFTEST_OUT); }, 1200);
    // P67-S1 R3：自主行为循环（测试窗不跑，截图/soak 保持确定）。
    if (!TEST_MODE) {
      behaviorTimer = setInterval(behaviorTick, 2000);
      behaviorTimer.unref?.();
    }
    // S5：设置/诊断。设置只经宿主原子写；桌宠只读缓存并热应用。
    void refreshHostSettings(true);
    // P70-S5 phase 2：页面换皮肤/后端要真的热应用（原只有打开菜单/启动才拉）；5 秒一次，值变了才推配置。
    const settingsPollTimer = setInterval(() => { void refreshHostSettings(true); }, 5000);
    settingsPollTimer.unref?.();
    app.on('before-quit', () => clearInterval(settingsPollTimer));
    const diagnosticsTimer = setInterval(() => reportMenuDiagnostics(), 15000);
    diagnosticsTimer.unref?.();
    app.on('before-quit', () => clearInterval(diagnosticsTimer));
    // P66-S4：眼睛。全屏 → 隐藏/只呼吸；锁屏 → 停帧；恢复后回 idle。
    // 测试只跑 fixture/显式 interval，不读用户真实前台。
    scheduleForeground();
    try {
      powerMonitor.on('lock-screen', () => {
        // P71-S8：锁屏 = 立刻收回电脑权限（并中止当前电脑任务）。
        if (computerStatus.active === true) void computerRevokeLease('lock', 'lock');
        desktopLocked = true;
        userHidden = false;
        stopMotion('lock', { snap: true, sendIdle: false });
        setFramePaused(true);
        applyFullscreenAction('lock');
      });
      powerMonitor.on('unlock-screen', () => {
        desktopLocked = false;
        setFramePaused(false);
        send('pet:scene', 'idle');
        behaviorCtl?.interrupt(Date.now(), 'unlock');
        void runForeground('unlock');
      });
      powerMonitor.on('suspend', () => {
        if (computerStatus.active === true) void computerRevokeLease('suspend', 'suspend');
      });
      powerMonitor.on('shutdown', () => {
        if (computerStatus.active === true) void computerRevokeLease('shutdown', 'shutdown');
      });
    } catch (error) {
      log(`锁屏监听不可用：${String(error?.message ?? error).slice(0, 120)}`);
    }
    try {
      globalShortcut.register('Control+Alt+P', () => setForceThrough(!forceThrough));
    } catch (error) {
      log(`全局快捷键注册失败：${String(error?.message ?? error)}`);
    }
    try {
      const registered = globalShortcut.register('Control+Alt+M', openMenuKeyboard);
      log(registered ? '功能键快捷键已注册：Ctrl+Alt+M' : '功能键快捷键 Ctrl+Alt+M 被占用');
    } catch (error) {
      log(`功能键快捷键注册失败：${String(error?.message ?? error)}`);
    }
    maybeTakeScreenshot();
  });

  app.on('window-all-closed', () => {
    // 桌面常驻进程：关窗不等于退出（退出走托盘或宿主 stop）。
  });

  app.on('before-quit', () => {
    app.isQuitting = true;
    // P71-S8：桌宠退出也收回电脑权限（best-effort；宿主 DSH 退出/重启同样会清租约）。
    if (computerStatus.active === true) { try { void postHost('/computer/revoke', { reason: 'pet_quit', source: 'pet' }); } catch {} }
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (stateTimer) { clearInterval(stateTimer); stateTimer = null; }
    if (motionTimer) { clearInterval(motionTimer); motionTimer = null; }
    if (inputPollTimer) { clearInterval(inputPollTimer); inputPollTimer = null; }
    if (behaviorTimer) { clearInterval(behaviorTimer); behaviorTimer = null; }
    if (moveTimer) { clearInterval(moveTimer); moveTimer = null; }
    if (desktopTimer) { clearInterval(desktopTimer); desktopTimer = null; }
    if (foregroundFirstRun) { clearTimeout(foregroundFirstRun); foregroundFirstRun = null; }
    if (shotTimer) { clearTimeout(shotTimer); shotTimer = null; }
    if (followTimer) { clearInterval(followTimer); followTimer = null; }
    if (statusBubbleTimer) { clearTimeout(statusBubbleTimer); statusBubbleTimer = null; }
    if (actResetTimer) { clearTimeout(actResetTimer); actResetTimer = null; }
    // P69：补清 8 个 unref 定时器（退出瞬间不再触发 hide/release/关闭/跟随）。
    if (bubbleHideTimer) { clearTimeout(bubbleHideTimer); bubbleHideTimer = null; }
    if (bubbleTalkTimer) { clearTimeout(bubbleTalkTimer); bubbleTalkTimer = null; }
    if (bubbleHitTimer) { clearInterval(bubbleHitTimer); bubbleHitTimer = null; }
    if (bubbleFollowTimer) { clearTimeout(bubbleFollowTimer); bubbleFollowTimer = null; }
    if (menuToastTimer) { clearTimeout(menuToastTimer); menuToastTimer = null; }
    if (sceneRetriggerTimer) { clearInterval(sceneRetriggerTimer); sceneRetriggerTimer = null; }
    if (shellReleaseTimer) { clearTimeout(shellReleaseTimer); shellReleaseTimer = null; }
    if (menuTickTimer) { clearInterval(menuTickTimer); menuTickTimer = null; }
    // P70-S7：失败诊断合并定时器也清掉。
    if (runtimeDiagTimer) { clearTimeout(runtimeDiagTimer); runtimeDiagTimer = null; }
    clearPeekTimers();
    try { globalShortcut.unregisterAll(); } catch {}
    try { tray?.destroy(); } catch {}
  });
}
