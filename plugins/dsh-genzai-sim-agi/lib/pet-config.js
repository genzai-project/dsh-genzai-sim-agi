/**
 * @file lib/pet-config.js
 * @role 桌宠配置：聊天默认值 / data/pet/settings.json 读写 / 旧 config.json 迁移
 * @exports DEFAULT_PET_CHAT, normalizePetChat, DEFAULT_PET_SETTINGS, normalizePetSettings,
 *          petRoot, settingsFile, readPetSettings, writePetSettings, migrateLegacyPetConfig,
 *          normalizeSkinManifest（P67-S5 皮肤包 schema 2 校验）
 * @depends (仅 node:*)
 * @note P66-R1：从退役的 lib/pet.js 拆出聊天默认值与设置文件契约；
 *       pet-chat.js 只依赖这里的 normalizePetChat，不再 import 旧安装器模块。
 * @ai 改默认值先看 _work/plans/P66-PLAN.md §13.3；设置文件格式变了要同时改页面与宠物主进程。
 */
import fs from 'node:fs';
import path from 'node:path';

/** data/pet 在宿主数据目录下（STATE_DIR 由 src/data-home.js 解析）。 */
export function petRoot(stateDir) {
  return path.join(String(stateDir || ''), 'pet');
}

export function settingsFile(stateDir) {
  return path.join(petRoot(stateDir), 'settings.json');
}

function legacyConfigFile(stateDir) {
  return path.join(petRoot(stateDir), 'config.json');
}

/**
 * 桌宠对话设置（第三方时代存 pet/config.json，现在存 pet/settings.json 的 chat 段）。
 * 字段范围与旧版保持一致，保证已聊过的用户升级后行为不变。
 */
export const DEFAULT_PET_CHAT = Object.freeze({
  enabled: true,
  remember: true,
  maxReplyChars: 300,
  voiceMaxChars: 120,
  historyTurns: 20,
  temperature: 1,
  reasoningEffort: 'low',
  maxChatsPerMinute: 20,
  maxChatsPerDay: 500,
});

export function normalizePetChat(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const clampInt = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  return {
    enabled: src.enabled !== false,
    remember: src.remember !== false,
    maxReplyChars: clampInt(src.maxReplyChars, DEFAULT_PET_CHAT.maxReplyChars, 40, 800),
    voiceMaxChars: clampInt(src.voiceMaxChars, DEFAULT_PET_CHAT.voiceMaxChars, 20, 300),
    historyTurns: clampInt(src.historyTurns, DEFAULT_PET_CHAT.historyTurns, 2, 60),
    temperature: Number.isFinite(Number(src.temperature))
      ? Math.min(2, Math.max(0, Number(src.temperature)))
      : DEFAULT_PET_CHAT.temperature,
    reasoningEffort: ['off', 'low', 'high', 'max'].includes(String(src.reasoningEffort))
      ? String(src.reasoningEffort)
      : DEFAULT_PET_CHAT.reasoningEffort,
    maxChatsPerMinute: clampInt(src.maxChatsPerMinute, DEFAULT_PET_CHAT.maxChatsPerMinute, 1, 120),
    maxChatsPerDay: clampInt(src.maxChatsPerDay, DEFAULT_PET_CHAT.maxChatsPerDay, 1, 5000),
  };
}

/**
 * P67-S5：皮肤包 `data/pet/skins/<id>/skin.json`（schema 2，计划 §13.4）。
 * 运行期文件（不进 git），这里只做纯校验/归一；文件读取在各调用方。
 * 一套皮肤两个部分：frame（现有 aboutme 帧包，可换烘好的包）与 live2d（A8 Q 版模型）。
 */
export const PET_SKIN_SCHEMA = 2;
/** P70-S5：新增 hybrid（Live2D 实时层 + 帧包动作层）；auto 仍是帧包优先，旧后端语义不变。 */
export const PET_SKIN_BACKENDS = Object.freeze(['auto', 'frame', 'live2d', 'hybrid']);
export const PET_SKIN_PARTS = Object.freeze(['head', 'face', 'body', 'tail', 'feet']);
/** P70-S5：hybrid 的逐项开关（方向 / 表情 / 口型）：live2d 优先、frame 回退、off 关掉。 */
export const PET_HYBRID_MODES = Object.freeze(['live2d', 'frame', 'off']);
/** 语义动作：帧包动作名与 Live2D motion group 都从这里映射（计划 §4.6/§13.4）。 */
export const PET_SKIN_ACTIONS = Object.freeze([
  'idle', 'walk', 'run', 'sit', 'sleep', 'work', 'click', 'pat', 'poke', 'drag',
  'scared', 'done', 'angry', 'shy', 'wave', 'tail', 'tickle', 'hold', 'dizzy', 'startle',
  'selfie', 'peek', 'caught', 'right',
  // P71-S4：pro 飞行 + 闪版动作链（动作 id 与 S3 的 flash 动作包同名）。
  'fly', 'fly-hover', 'eat-rice', 'basin-lift',
]);
export const PET_SKIN_EXPRESSIONS = Object.freeze([
  'happy', 'star', 'love', 'question', 'sweat', 'angry', 'sad', 'dizzy', 'shy', 'think', 'sleep',
  // P68-S7：逐帧原创皮肤的 6 个真表情（值可以是帧包动作 id，例如 expr-smile）。
  'smile', 'sleepy', 'shocked', 'blush', 'thinking',
  // P71-S4：8 个夸张表情（star 上面已有）；pro 映射到同名 exp3，闪版走基础表情 + 共用特效层。
  'laugh', 'cry', 'rage', 'faint', 'aggrieved', 'speechless', 'soul',
]);

const SKIN_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SKIN_REL_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,159}$/;

/** 只接受相对路径（不许 .. / 绝对路径 / 盘符 / URL）；空或非法返回 ''。 */
function skinRelPath(value) {
  const text = String(value ?? '').trim();
  if (!text || text.includes('..') || text.startsWith('/') || text.startsWith('\\') || /^[a-z]:/i.test(text)) return '';
  return SKIN_REL_RE.test(text) ? text : '';
}

function skinText(value, max, fallback = '') {
  const text = String(value ?? '').trim();
  return (text || fallback).slice(0, max);
}

/**
 * P70-S5：hybrid 每层对齐参数（实测 alpha 掩膜/脚底后写进 skin.json，不硬抄旧值）。
 * scale 是围绕内容区中心的附加倍率，x/y 是 CSS 像素偏移；缺省 1/0/0 = 完全沿用引擎原取景。
 */
function normalizeHybridAlign(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const number = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : fallback;
  };
  return {
    scale: clamp(number(src.scale, 1), 0.3, 2),
    x: clamp(number(src.x, 0), -240, 240),
    y: clamp(number(src.y, 0), -240, 240),
  };
}

/** P70-S5：hybrid 的动作路由/方向/表情/口型（缺省与旧皮肤兼容）。 */
function normalizeHybrid(raw, actions) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const routesSrc = src.actions && typeof src.actions === 'object' ? src.actions : {};
  const routes = {};
  for (const key of Object.keys(actions || {})) {
    const route = String(routesSrc[key] ?? '');
    routes[key] = route === 'live2d' || route === 'frame' ? route : (key === 'idle' ? 'live2d' : 'frame');
  }
  const mode = (value, fallback = 'live2d') => (PET_HYBRID_MODES.includes(String(value)) ? String(value) : fallback);
  const alignSrc = src.align && typeof src.align === 'object' ? src.align : {};
  // P70-S5 phase 2：表情可逐项回落（如 thinking 没有 exp3 → frame 的 expr-thinking）；其余仍按 expressions 全局口径。
  const exprRoutesSrc = src.expressionRoutes && typeof src.expressionRoutes === 'object' ? src.expressionRoutes : {};
  const expressionRoutes = {};
  for (const key of Object.keys(exprRoutesSrc)) {
    if (!PET_SKIN_EXPRESSIONS.includes(key)) continue;
    const route = String(exprRoutesSrc[key] ?? '');
    if (PET_HYBRID_MODES.includes(route)) expressionRoutes[key] = route;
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
 * 校验/归一 skin.json（schema 2）。不抛异常，失败返回 {ok:false, errors, skin}。
 * 只认识契约里的字段；未知字段忽略（方便以后加字段），已知字段不合法记一条错误。
 */
export function normalizeSkinManifest(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const errors = [];
  const schema = Number(src.schema);
  if (schema !== PET_SKIN_SCHEMA) errors.push(`schema 必须是 ${PET_SKIN_SCHEMA}`);
  const id = String(src.id ?? '').trim();
  if (!SKIN_ID_RE.test(id)) errors.push('id 只能是小写字母/数字/短横线（≤32 字）');

  const licenseSrc = src.license && typeof src.license === 'object' ? src.license : {};
  const sources = Array.isArray(licenseSrc.sources)
    ? licenseSrc.sources.map((item) => String(item ?? '').trim()).filter((item) => /^https?:\/\//i.test(item)).slice(0, 8)
    : [];
  const license = {
    name: skinText(licenseSrc.name, 60, ''),
    commercialUse: licenseSrc.commercialUse === true,
    attribution: skinText(licenseSrc.attribution, 240, ''),
    sources,
  };
  if (!license.name) errors.push('license.name 不能为空');
  if (!license.attribution) errors.push('license.attribution 不能为空（CC BY-NC-SA 必须署名）');

  const backendsSrc = src.backends && typeof src.backends === 'object' ? src.backends : {};
  const frameSrc = backendsSrc.frame && typeof backendsSrc.frame === 'object' ? backendsSrc.frame : {};
  const live2dSrc = backendsSrc.live2d && typeof backendsSrc.live2d === 'object' ? backendsSrc.live2d : {};
  const framePack = String(frameSrc.pack ?? '').trim();
  const frameManifest = skinRelPath(frameSrc.manifest);
  if (framePack && !SKIN_ID_RE.test(framePack)) errors.push('backends.frame.pack 只能是小写 id');
  if (frameSrc.manifest !== undefined && !frameManifest) errors.push('backends.frame.manifest 必须是皮肤目录内相对路径');
  // P68-S7：Live2D 段可为空（纯逐帧皮肤）。只有想用 live2d 时才要求合法 model3；
  // 两个后端都空仍然非法（皮肤得至少能画点什么）。
  const model3 = skinRelPath(live2dSrc.model3);
  if (live2dSrc.model3 !== undefined && !model3) errors.push('backends.live2d.model3 必须是相对路径');
  else if (model3 && !/\.model3\.json$/i.test(model3)) errors.push('backends.live2d.model3 必须是 .model3.json');
  if (!model3 && !framePack && !frameManifest) errors.push('backends.frame 或 backends.live2d 至少要有一个');
  const modelScale = Number(live2dSrc.scale);
  const backends = {
    frame: { pack: framePack, manifest: frameManifest },
    live2d: {
      model3,
      scale: Number.isFinite(modelScale) ? Math.min(2, Math.max(0.3, modelScale)) : 1,
    },
  };

  const groundSrc = src.ground && typeof src.ground === 'object' ? src.ground : {};
  const feetRaw = Number(groundSrc.feetOffset);
  const heightRaw = Number(groundSrc.modelHeight);
  const ground = {
    feetOffset: Number.isFinite(feetRaw) ? Math.min(4000, Math.max(0, Math.round(feetRaw))) : null,
    modelHeight: Number.isFinite(heightRaw) ? Math.min(4000, Math.max(40, Math.round(heightRaw))) : 340,
  };

  const hitSrc = src.hit && typeof src.hit === 'object' ? src.hit : {};
  const hit = {
    maskSize: Math.round(Math.min(512, Math.max(64, Number(hitSrc.maskSize) || 256))),
    parts: (Array.isArray(hitSrc.parts) ? hitSrc.parts : PET_SKIN_PARTS)
      .map((item) => String(item ?? '').trim())
      .filter((item, index, list) => PET_SKIN_PARTS.includes(item) && list.indexOf(item) === index),
  };
  if (!hit.parts.length) hit.parts = [...PET_SKIN_PARTS];

  const actionsSrc = src.actions && typeof src.actions === 'object' ? src.actions : {};
  const actions = {};
  for (const key of Object.keys(actionsSrc)) {
    if (!PET_SKIN_ACTIONS.includes(key)) continue;
    const value = actionsSrc[key] && typeof actionsSrc[key] === 'object' ? actionsSrc[key] : {};
    const frame = skinText(value.frame, 32, '');
    const live2d = skinText(value.live2d, 48, '');
    if (!frame && !live2d) continue;
    actions[key] = { frame, live2d };
  }
  if (!actions.idle) errors.push('actions.idle 必须映射（帧包与 Live2D 至少一个）');

  const expressionsSrc = src.expressions && typeof src.expressions === 'object' ? src.expressions : {};
  const expressions = {};
  for (const key of Object.keys(expressionsSrc)) {
    if (!PET_SKIN_EXPRESSIONS.includes(key)) continue;
    const name = skinText(expressionsSrc[key], 48, '');
    if (name) expressions[key] = name;
  }

  const transitionSrc = src.transition && typeof src.transition === 'object' ? src.transition : {};
  const msRaw = Number(transitionSrc.ms);
  const transition = {
    ms: Number.isFinite(msRaw) ? Math.round(Math.min(1000, Math.max(0, msRaw))) : 200,
    style: String(transitionSrc.style) === 'none' ? 'none' : 'fade',
  };

  const fallback = ['frame', 'live2d'].includes(String(src.fallback)) ? String(src.fallback) : 'frame';
  const name = skinText(src.name, 60, id);
  const version = skinText(src.version, 20, '1.0.0');
  const hybrid = normalizeHybrid(src.hybrid, actions);

  return {
    ok: errors.length === 0,
    errors,
    skin: {
      schema: PET_SKIN_SCHEMA,
      id,
      name,
      version,
      license,
      backends,
      ground,
      hit,
      actions,
      expressions,
      transition,
      fallback,
      // P70-S5：旧皮肤没有 hybrid 段也归一成默认值（idle→Live2D、其余→帧包），旧后端行为不变。
      hybrid,
    },
  };
}

/**
 * 皮肤后端决策（与 pet-app character.js `pickBackend()` 同一套规则，单测在这里钉住）：
 *   auto   = 帧包优先（默认；aboutme 站姿/脚底 312，不许被 A8 桌前构图抢走）
 *   frame  = 只要帧包，缺帧包才退 Live2D，再退 mesh
 *   live2d = 只要 A8 模型，缺模型/Core 退帧包，再退 mesh
 *   hybrid = 两层都在才混合；缺一层就退到能用的那一层，再退 mesh（P70-S5）
 * 返回 'frame' | 'live2d' | 'hybrid' | 'mesh'，永不返回空（renderer 永远有东西可画，不白屏）。
 */
export function pickSkinBackend({ pref = 'auto', frameReady = false, live2dReady = false } = {}) {
  const preference = PET_SKIN_BACKENDS.includes(String(pref)) ? String(pref) : 'auto';
  if (preference === 'live2d') return live2dReady ? 'live2d' : (frameReady ? 'frame' : 'mesh');
  if (preference === 'frame') return frameReady ? 'frame' : (live2dReady ? 'live2d' : 'mesh');
  if (preference === 'hybrid') {
    if (frameReady && live2dReady) return 'hybrid';
    if (frameReady) return 'frame';
    if (live2dReady) return 'live2d';
    return 'mesh';
  }
  return frameReady ? 'frame' : (live2dReady ? 'live2d' : 'mesh');
}

/**
 * data/pet/settings.json 的默认值（P66 计划 §13.3）。
 * S1 只需要渲染占位形象；模型/眼睛/说话字段先按契约留位，S2–S6 再实现。
 * P67-S2：版本升到 2（menu.activation 默认 right-double），旧 v1 的 double 由
 * `migratePetSettings()` 一次性迁移。
 * P67-S5：新增 skin 段（id/backend/transitionMs）；缺省 auto = 帧包优先，不联网。
 */
export const PET_SETTINGS_VERSION = 2;

/**
 * P77-FIX2：人形形态选择。auto = 现有自动语义（安静/聊天 pro，复杂动作/任务 flash，flash 缺失回 pro）；
 * pro = 始终 pro（复杂动作也不切 flash，按 pro 子集走）；flash = 始终 flash，flash 不可用时明确告知原因并回 pro。
 * 非法值/缺省一律回 auto（设置真源仍是 data/pet/settings.json，不另存第二份）。
 */
export const PET_FORM_MODES = Object.freeze(['auto', 'pro', 'flash']);

export const DEFAULT_PET_SETTINGS = Object.freeze({
  version: PET_SETTINGS_VERSION,
  enabled: true,
  autoStart: true,
  scale: 0.9,
  /** P71-S5：三形态各自大小（30%–300%）；pro 缺省沿用旧 scale（0.9），flash/小鲸鱼默认 1.0。 */
  formSizes: { pro: 0.9, flash: 1.0, whale: 1.0 },
  /** P77-FIX2：形态选择（auto/pro/flash）；默认 auto，与既有自动切换行为完全一致。 */
  formMode: 'auto',
  opacity: 1,
  alwaysOnTop: true,
  clickThrough: true,
  /** S1 占位形象；S2 换 whale-maid（mesh 后端）。 */
  model: { id: 'placeholder', backend: 'placeholder', local: '' },
  quiet: { enabled: true, from: '23:00', to: '08:00' },
  /**
   * P71-S6：主动开口默认开（主人第 24 题选「A 比现在主动一点、懂分寸」）。
   * 仍受 ≥20 分钟、≤3 次/小时、安静/专注/全屏/工作/忙/离开互锁；页面/菜单可关。
   */
  talk: { proactive: true, perHour: 3, maxChars: 120, localFallback: true, statusBubble: true },
  /**
   * P67-S4：自主时间感/桌面感。
   * P71-S6：主动关心（喝水/护眼/催睡）+ 记得你们的事 + 按内心心情表现；默认开、可单独关。
   */
  autonomy: {
    enabled: true, morningGreeting: true, desktopSensing: true, sitReminder: true,
    drinkReminder: true, eyeReminder: true, lateNightReminder: true, rememberMoments: true, innerMood: true,
    // P71-S7：看窗口好奇/装睡 + 空闲/离开时自主生活（默认开、可单独关；守全部闸门）。
    curious: true, life: true,
  },
  /**
   * P71-S6：主动关心/记得事的节奏（分钟；缺省按此，旧设置没有该段 → 用默认）。
   * 频率仍受既有 ≥20 分钟 / ≤3 次/小时硬闸门约束，不能靠调大变成刷屏。
   */
  companion: {
    drinkAfterMinutes: 90, eyeAfterMinutes: 60, careRepeatMinutes: 60,
    lateNightBeforeMinutes: 60,
    rememberIdleMinutes: 120, rememberMinGapMinutes: 180, rememberMaxPerDay: 2,
    moodMinGapMinutes: 10, moodRetryMinutes: 30,
  },
  /**
   * P71-S7：看窗口好奇（同一应用稳定多久→好奇、冷却、装睡时长）与自主生活（停手/离开时的节奏与上限）。
   * 全部是节奏常量，夹紧范围见 normalizePetSettings；页面/菜单只读露出，可在 settings.json 改。
   */
  curiosity: {
    observeMinutes: 8, cooldownMinutes: 40, maxMinutes: 1, pretendSleepSeconds: 12,
  },
  life: {
    idleTriggerSeconds: 60, minGapMinutes: 20, awayMinGapMinutes: 45,
    perHour: 2, awayPerHour: 1, maxPerDay: 6,
    quietAfterMinutes: 10, returnTtlMinutes: 15,
  },
  /** P67-S2：全屏光标与触摸反应（页面/菜单可关单项；默认全开）。 */
  interaction: {
    gaze: true,
    proximity: true,
    startle: true,
    approach: true,
    reactions: { pat: true, poke: true, tickle: true, tail: true, hold: true, dizzy: true },
  },
  eyes: {
    intervalMs: 300000,
    /** P67-S3：她心里的桌面摘要（默认 15 分钟）；旧 intervalMs 仍是前台轮询。 */
    summaryIntervalMs: 900000,
    peek: true,
    /** P66-S4：全屏时 hide（默认）| breathe（保留角色但只待机）。 */
    fullscreen: 'hide',
    /** 页面默认只显示 app 名；打开后才显示截断 80 字的标题。 */
    showTitle: false,
    mask: { phone: true, id: true, bank: true, email: true, ip: true, key: true, address: true },
    keepShots: false,
  },
  menu: { activation: 'right-double', hotkey: 'Ctrl+Alt+M', tooltips: true },
  voice: { enabled: false },
  /** P72-S9：皮肤选择默认=当前保留 pro genzai-v4（旧 ds-whale-girl/genzai-whale 已归档）。auto = 帧包优先，其它按皮肤自身层。 */
  skin: { id: 'genzai-v4', backend: 'auto', transitionMs: 200 },
  /** P66-S6：桌面新文件观察；默认关，只读一级目录的名字/大小/时间，不读内容。 */
  desktopFile: { enabled: false, debounceMs: 2000, pollMs: 5000, maxEvents: 20 },
  /**
   * P71-S8：电脑权限（DSH 自带 CUA）的桌宠侧租约/任务预算与主人在用键鼠时先等。
   * 菜单点「电脑权限」= 授权；总时长默认 15 分钟、连续 2 分钟无电脑动作/授权活动自动收回；
   * 单任务默认 20 步/10 分钟；先问确认默认 60 秒内有效。全部可调（页面 电脑权限 卡）。
   * 注意：系统键鼠开关在 DSH profile 的 `ui-cua.blockSystemInput`（默认禁），不在桌宠设置里。
   */
  computer: {
    leaseMinutes: 15, idleMinutes: 2, taskMinutes: 10, maxSteps: 20, approvalSeconds: 60,
    pauseWhileUserActive: true,
  },
  /** Electron 沙箱：本机实测 Electron 45 带沙箱 + DSH 子进程会在启动阶段崩；
   *  只对桌宠进程关（app 只加载本地文件/CSP/无 Node），要恢复改成 true 重新实测。 */
  sandbox: false,
  /**
   * P72-S2：统一动作图（新调度真源）。enabled=true 但只有装了合规运行包才会接管；
   * 没包/坏包 → 旧路径与旧 chain-runner 原样工作。auto 默认 false（本地自动调度必须显式打开，且仍受自主开关/闸门约束）。
   * pack 留空 = 自动找 data/pet/motion-graph 或 data/pet/packs/flash-next（P72-S9：旧 packs/flash 已归档；绝对路径仅本机设置可用）。
   */
  // tempo=true：flash 视频层启用 S6 动态时长（只读 inner 数值 + 进程内 seed；rate/wallMs/loops/holdMs）；false=1×/固定停留。
  motionGraph: { enabled: true, pack: '', auto: false, tempo: true },
});

const clampNum = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const timeText = (value, fallback) => {
  const text = String(value ?? '').trim();
  // 只认合法 24 小时时间（旧实现会放行 24:99，安静时段会算错）。
  return /^([01]?\d|2[0-3]):[0-5]\d$/.test(text) ? text : fallback;
};

/** 把任意输入归一成合法的 settings（缺省/越界一律回默认，不抛错）。 */
export function normalizePetSettings(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const model = src.model && typeof src.model === 'object' ? src.model : {};
  const quiet = src.quiet && typeof src.quiet === 'object' ? src.quiet : {};
  const talk = src.talk && typeof src.talk === 'object' ? src.talk : {};
  const interaction = src.interaction && typeof src.interaction === 'object' ? src.interaction : {};
  const reactions = interaction.reactions && typeof interaction.reactions === 'object' ? interaction.reactions : {};
  const eyes = src.eyes && typeof src.eyes === 'object' ? src.eyes : {};
  const mask = eyes.mask && typeof eyes.mask === 'object' ? eyes.mask : {};
  const menu = src.menu && typeof src.menu === 'object' ? src.menu : {};
  const computer = src.computer && typeof src.computer === 'object' ? src.computer : {};
  const voice = src.voice && typeof src.voice === 'object' ? src.voice : {};
  const skin = src.skin && typeof src.skin === 'object' ? src.skin : {};
  const formSizes = src.formSizes && typeof src.formSizes === 'object' ? src.formSizes : {};
  const companion = src.companion && typeof src.companion === 'object' ? src.companion : {};
  const curiosity = src.curiosity && typeof src.curiosity === 'object' ? src.curiosity : {};
  const life = src.life && typeof src.life === 'object' ? src.life : {};
  // P71-S5：旧 scale 迁移到 pro（formSizes.pro 缺省时用旧 scale；flash/小鲸鱼缺省 1.0）。
  const legacyScale = Number.isFinite(Number(src.scale)) ? Number(src.scale) : DEFAULT_PET_SETTINGS.scale;
  const desktopFile = src.desktopFile && typeof src.desktopFile === 'object' ? src.desktopFile : {};
  const modelId = String(model.id || '').trim() || DEFAULT_PET_SETTINGS.model.id;
  const backend = ['mesh', 'live2d', 'sprite', 'placeholder'].includes(String(model.backend))
    ? String(model.backend)
    : DEFAULT_PET_SETTINGS.model.backend;
  return {
    version: PET_SETTINGS_VERSION,
    enabled: bool(src.enabled, DEFAULT_PET_SETTINGS.enabled),
    autoStart: bool(src.autoStart, DEFAULT_PET_SETTINGS.autoStart),
    scale: clampNum(src.scale, DEFAULT_PET_SETTINGS.scale, 0.4, 1.8),
    formSizes: {
      pro: clampNum(formSizes.pro, legacyScale, 0.3, 3),
      flash: clampNum(formSizes.flash, DEFAULT_PET_SETTINGS.formSizes.flash, 0.3, 3),
      whale: clampNum(formSizes.whale, DEFAULT_PET_SETTINGS.formSizes.whale, 0.3, 3),
    },
    // P77-FIX2：形态选择只认 auto/pro/flash；缺省/非法/大小写外的值一律回 auto（不抛错、不写坏设置）。
    formMode: PET_FORM_MODES.includes(String(src.formMode)) ? String(src.formMode) : DEFAULT_PET_SETTINGS.formMode,
    opacity: clampNum(src.opacity, DEFAULT_PET_SETTINGS.opacity, 0.2, 1),
    alwaysOnTop: bool(src.alwaysOnTop, DEFAULT_PET_SETTINGS.alwaysOnTop),
    clickThrough: bool(src.clickThrough, DEFAULT_PET_SETTINGS.clickThrough),
    model: { id: modelId, backend, local: String(model.local || '') },
    /** 本机 electron.exe 路径（空 = 自动检测）。 */
    electronPath: String(src.electronPath || '').trim(),
    quiet: {
      enabled: bool(quiet.enabled, DEFAULT_PET_SETTINGS.quiet.enabled),
      from: timeText(quiet.from, DEFAULT_PET_SETTINGS.quiet.from),
      to: timeText(quiet.to, DEFAULT_PET_SETTINGS.quiet.to),
    },
    talk: {
      proactive: bool(talk.proactive, DEFAULT_PET_SETTINGS.talk.proactive),
      perHour: Math.round(clampNum(talk.perHour, DEFAULT_PET_SETTINGS.talk.perHour, 0, 12)),
      maxChars: Math.round(clampNum(talk.maxChars, DEFAULT_PET_SETTINGS.talk.maxChars, 20, 500)),
      localFallback: bool(talk.localFallback, DEFAULT_PET_SETTINGS.talk.localFallback),
      statusBubble: bool(talk.statusBubble, DEFAULT_PET_SETTINGS.talk.statusBubble),
    },
    autonomy: {
      enabled: bool(src.autonomy?.enabled, DEFAULT_PET_SETTINGS.autonomy.enabled),
      morningGreeting: bool(src.autonomy?.morningGreeting, DEFAULT_PET_SETTINGS.autonomy.morningGreeting),
      desktopSensing: bool(src.autonomy?.desktopSensing, DEFAULT_PET_SETTINGS.autonomy.desktopSensing),
      sitReminder: bool(src.autonomy?.sitReminder, DEFAULT_PET_SETTINGS.autonomy.sitReminder),
      // P71-S6：新增开关缺省按默认（旧 settings 没有这些键 → 开）；页面/菜单可单独关。
      drinkReminder: bool(src.autonomy?.drinkReminder, DEFAULT_PET_SETTINGS.autonomy.drinkReminder),
      eyeReminder: bool(src.autonomy?.eyeReminder, DEFAULT_PET_SETTINGS.autonomy.eyeReminder),
      lateNightReminder: bool(src.autonomy?.lateNightReminder, DEFAULT_PET_SETTINGS.autonomy.lateNightReminder),
      rememberMoments: bool(src.autonomy?.rememberMoments, DEFAULT_PET_SETTINGS.autonomy.rememberMoments),
      innerMood: bool(src.autonomy?.innerMood, DEFAULT_PET_SETTINGS.autonomy.innerMood),
      curious: bool(src.autonomy?.curious, DEFAULT_PET_SETTINGS.autonomy.curious),
      life: bool(src.autonomy?.life, DEFAULT_PET_SETTINGS.autonomy.life),
    },
    // P71-S6：关心/记得事的节奏（分钟，夹紧；页面只读展示，写入口仍是设置文件/后续页面表单）。
    companion: {
      drinkAfterMinutes: Math.round(clampNum(companion.drinkAfterMinutes, DEFAULT_PET_SETTINGS.companion.drinkAfterMinutes, 30, 240)),
      eyeAfterMinutes: Math.round(clampNum(companion.eyeAfterMinutes, DEFAULT_PET_SETTINGS.companion.eyeAfterMinutes, 30, 240)),
      careRepeatMinutes: Math.round(clampNum(companion.careRepeatMinutes, DEFAULT_PET_SETTINGS.companion.careRepeatMinutes, 15, 240)),
      lateNightBeforeMinutes: Math.round(clampNum(companion.lateNightBeforeMinutes, DEFAULT_PET_SETTINGS.companion.lateNightBeforeMinutes, 10, 180)),
      rememberIdleMinutes: Math.round(clampNum(companion.rememberIdleMinutes, DEFAULT_PET_SETTINGS.companion.rememberIdleMinutes, 30, 720)),
      rememberMinGapMinutes: Math.round(clampNum(companion.rememberMinGapMinutes, DEFAULT_PET_SETTINGS.companion.rememberMinGapMinutes, 30, 720)),
      rememberMaxPerDay: Math.round(clampNum(companion.rememberMaxPerDay, DEFAULT_PET_SETTINGS.companion.rememberMaxPerDay, 1, 5)),
      moodMinGapMinutes: Math.round(clampNum(companion.moodMinGapMinutes, DEFAULT_PET_SETTINGS.companion.moodMinGapMinutes, 5, 120)),
      moodRetryMinutes: Math.round(clampNum(companion.moodRetryMinutes, DEFAULT_PET_SETTINGS.companion.moodRetryMinutes, 5, 240)),
    },
    // P71-S7：好奇/自主生活节奏（分钟/秒/次数，夹紧；页面只读展示，写入口仍是设置文件/后续页面表单）。
    curiosity: {
      observeMinutes: Math.round(clampNum(curiosity.observeMinutes, DEFAULT_PET_SETTINGS.curiosity.observeMinutes, 2, 30)),
      cooldownMinutes: Math.round(clampNum(curiosity.cooldownMinutes, DEFAULT_PET_SETTINGS.curiosity.cooldownMinutes, 10, 180)),
      maxMinutes: Math.round(clampNum(curiosity.maxMinutes, DEFAULT_PET_SETTINGS.curiosity.maxMinutes, 1, 5)),
      pretendSleepSeconds: Math.round(clampNum(curiosity.pretendSleepSeconds, DEFAULT_PET_SETTINGS.curiosity.pretendSleepSeconds, 5, 30)),
    },
    life: {
      idleTriggerSeconds: Math.round(clampNum(life.idleTriggerSeconds, DEFAULT_PET_SETTINGS.life.idleTriggerSeconds, 30, 300)),
      minGapMinutes: Math.round(clampNum(life.minGapMinutes, DEFAULT_PET_SETTINGS.life.minGapMinutes, 5, 120)),
      awayMinGapMinutes: Math.round(clampNum(life.awayMinGapMinutes, DEFAULT_PET_SETTINGS.life.awayMinGapMinutes, 15, 240)),
      perHour: Math.round(clampNum(life.perHour, DEFAULT_PET_SETTINGS.life.perHour, 1, 6)),
      awayPerHour: Math.round(clampNum(life.awayPerHour, DEFAULT_PET_SETTINGS.life.awayPerHour, 1, 3)),
      maxPerDay: Math.round(clampNum(life.maxPerDay, DEFAULT_PET_SETTINGS.life.maxPerDay, 1, 20)),
      quietAfterMinutes: Math.round(clampNum(life.quietAfterMinutes, DEFAULT_PET_SETTINGS.life.quietAfterMinutes, 1, 60)),
      returnTtlMinutes: Math.round(clampNum(life.returnTtlMinutes, DEFAULT_PET_SETTINGS.life.returnTtlMinutes, 1, 60)),
    },
    interaction: {
      gaze: bool(interaction.gaze, DEFAULT_PET_SETTINGS.interaction.gaze),
      proximity: bool(interaction.proximity, DEFAULT_PET_SETTINGS.interaction.proximity),
      startle: bool(interaction.startle, DEFAULT_PET_SETTINGS.interaction.startle),
      approach: bool(interaction.approach, DEFAULT_PET_SETTINGS.interaction.approach),
      reactions: {
        pat: bool(reactions.pat, true),
        poke: bool(reactions.poke, true),
        tickle: bool(reactions.tickle, true),
        tail: bool(reactions.tail, true),
        hold: bool(reactions.hold, true),
        dizzy: bool(reactions.dizzy, true),
      },
    },
    eyes: {
      intervalMs: Math.round(clampNum(eyes.intervalMs, DEFAULT_PET_SETTINGS.eyes.intervalMs, 60000, 3600000)),
      summaryIntervalMs: Math.round(clampNum(eyes.summaryIntervalMs, DEFAULT_PET_SETTINGS.eyes.summaryIntervalMs, 60000, 3600000)),
      peek: bool(eyes.peek, DEFAULT_PET_SETTINGS.eyes.peek),
      fullscreen: String(eyes.fullscreen) === 'breathe' ? 'breathe' : 'hide',
      showTitle: bool(eyes.showTitle, DEFAULT_PET_SETTINGS.eyes.showTitle),
      mask: {
        phone: bool(mask.phone, true),
        id: bool(mask.id, true),
        bank: bool(mask.bank, true),
        email: bool(mask.email, true),
        ip: bool(mask.ip, true),
        key: bool(mask.key, true),
        address: bool(mask.address, true),
      },
      keepShots: bool(eyes.keepShots, DEFAULT_PET_SETTINGS.eyes.keepShots),
    },
    menu: {
      // P67-S2：默认改成“右键连点两下”；旧 double/both/hotkey 继续可用（左双击=扳手的是旧 double）。
      activation: ['right-double', 'double', 'hotkey', 'both'].includes(String(menu.activation))
        ? String(menu.activation)
        : DEFAULT_PET_SETTINGS.menu.activation,
      hotkey: String(menu.hotkey || '').trim() || DEFAULT_PET_SETTINGS.menu.hotkey,
      tooltips: bool(menu.tooltips, DEFAULT_PET_SETTINGS.menu.tooltips),
    },
    voice: { enabled: bool(voice.enabled, false) },
    skin: {
      id: SKIN_ID_RE.test(String(skin.id ?? '').trim())
        ? String(skin.id).trim()
        : DEFAULT_PET_SETTINGS.skin.id,
      backend: PET_SKIN_BACKENDS.includes(String(skin.backend))
        ? String(skin.backend)
        : DEFAULT_PET_SETTINGS.skin.backend,
      transitionMs: Math.round(clampNum(skin.transitionMs, DEFAULT_PET_SETTINGS.skin.transitionMs, 0, 800)),
    },
    desktopFile: {
      enabled: bool(desktopFile.enabled, false),
      debounceMs: Math.round(clampNum(desktopFile.debounceMs, 2000, 500, 10000)),
      pollMs: Math.round(clampNum(desktopFile.pollMs, 5000, 2000, 60000)),
      maxEvents: Math.round(clampNum(desktopFile.maxEvents, 20, 1, 50)),
    },
    // P71-S8：电脑权限预算（与 src/computer-lease.js COMPUTER_DEFAULTS 同值；test-pet-computer 对账）。
    computer: {
      leaseMinutes: Math.round(clampNum(computer.leaseMinutes, DEFAULT_PET_SETTINGS.computer.leaseMinutes, 1, 60)),
      idleMinutes: Math.round(clampNum(computer.idleMinutes, DEFAULT_PET_SETTINGS.computer.idleMinutes, 1, 10)),
      taskMinutes: Math.round(clampNum(computer.taskMinutes, DEFAULT_PET_SETTINGS.computer.taskMinutes, 1, 30)),
      maxSteps: Math.round(clampNum(computer.maxSteps, DEFAULT_PET_SETTINGS.computer.maxSteps, 1, 40)),
      approvalSeconds: Math.round(clampNum(computer.approvalSeconds, DEFAULT_PET_SETTINGS.computer.approvalSeconds, 10, 300)),
      pauseWhileUserActive: bool(computer.pauseWhileUserActive, DEFAULT_PET_SETTINGS.computer.pauseWhileUserActive),
    },
    sandbox: bool(src.sandbox, DEFAULT_PET_SETTINGS.sandbox),
    // P72-S2：统一动作图开关（只这三个键；pack 只收相对/绝对路径文本，禁止换行/控制字符）。
    motionGraph: {
      enabled: bool(src.motionGraph?.enabled, DEFAULT_PET_SETTINGS.motionGraph.enabled),
      pack: String(src.motionGraph?.pack ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200),
      auto: bool(src.motionGraph?.auto, DEFAULT_PET_SETTINGS.motionGraph.auto),
      tempo: bool(src.motionGraph?.tempo, DEFAULT_PET_SETTINGS.motionGraph.tempo),
    },
    chat: normalizePetChat(src.chat),
  };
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

function writeJsonAtomic(file, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch {}
}

/**
 * 旧第三方 config.json → settings.json 迁移（只做一次，幂等）。
 * 旧文件里的 chat/focus 字段不丢：chat 写进 settings.chat；focus 先落到 focus.json 旁边由 pet-chat 继续读。
 * 旧文件改名 `config.json.bak-p66`（备份目录 `_work/P66/old-pet/data-pet/` 已另有整包）。
 */
export function migrateLegacyPetConfig(stateDir) {
  const root = petRoot(stateDir);
  const legacy = legacyConfigFile(stateDir);
  const result = { ok: true, migrated: false, backup: '', chatMigrated: false };
  if (!fs.existsSync(legacy)) return result;

  const raw = readJson(legacy, {}) || {};
  const currentFile = settingsFile(stateDir);
  const current = readJson(currentFile, null);
  const patch = {};
  if (!current) {
    if (raw.chat && typeof raw.chat === 'object') patch.chat = raw.chat;
    if (raw.focus && typeof raw.focus === 'object') patch.focus = raw.focus;
    // 旧安装器的 electronPath 还能用：留给首次启动少一步。
    if (typeof raw.electronPath === 'string' && raw.electronPath.trim()) patch.electronPath = raw.electronPath.trim();
  }
  if (Object.keys(patch).length) {
    const base = normalizePetSettings(raw);
    const next = normalizePetSettings({ ...base, ...patch });
    if (patch.focus) next.focus = patch.focus;
    writeJsonAtomic(currentFile, next);
    result.migrated = true;
    result.chatMigrated = Boolean(patch.chat);
  }
  // 旧配置文件退役：改名备份，不硬删（`_work/P66/old-pet/data-pet/` 里也有整包）。
  const backup = `${legacy}.bak-p66`;
  try {
    if (!fs.existsSync(backup)) fs.renameSync(legacy, backup);
    else fs.rmSync(legacy, { force: true });
    result.backup = backup;
  } catch (error) {
    result.ok = false;
    result.error = String(error?.message ?? error);
  }
  return result;
}

/**
 * P67-S2 一次性迁移：P66 的 `version:1` + `menu.activation:'double'` 是旧默认
 * （左键双击开菜单）；新默认是“右键连点两下”。只迁移这一种；`version>=2` 的
 * `double` 视为用户显式保留的旧习惯，不动。
 *
 * 幂等：迁移后 version=2 + right-double，再读不会重复写。
 * 备份：`settings.json.bak-p67s2`（已存在不覆盖，保留最早的原件）；原子写。
 * 日志只记“migrated”，不打印设置内容（更不含聊天/标题）。
 */
export function migratePetSettings(stateDir, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const version = Number(src.version);
  const menu = src.menu && typeof src.menu === 'object' ? src.menu : {};
  const activation = String(menu.activation || '');
  const isLegacyVersion = !Number.isFinite(version) || version < PET_SETTINGS_VERSION;
  if (!isLegacyVersion || activation !== 'double') {
    return { migrated: false, backup: '', settings: null };
  }
  const file = settingsFile(stateDir);
  const backup = `${file}.bak-p67s2`;
  try {
    if (fs.existsSync(file) && !fs.existsSync(backup)) fs.copyFileSync(file, backup);
  } catch {}
  const next = normalizePetSettings({
    ...src,
    version: PET_SETTINGS_VERSION,
    menu: { ...menu, activation: DEFAULT_PET_SETTINGS.menu.activation },
  });
  writeJsonAtomic(file, next);
  // 只记一句“迁移过”，不写设置内容。
  console.log('[pet-config] settings migrated v1 → v2（menu.activation → right-double）');
  return { migrated: true, backup, settings: next };
}

/** 读设置（不存在就返回默认值；旧 config.json 与旧激活方式会自动迁移一次）。 */
export function readPetSettings(stateDir) {
  try { migrateLegacyPetConfig(stateDir); } catch {}
  const raw = readJson(settingsFile(stateDir), null);
  let migrated = null;
  try { migrated = migratePetSettings(stateDir, raw); } catch {}
  const source = migrated && migrated.migrated ? migrated.settings : raw;
  const settings = normalizePetSettings(source || {});
  // focus 是聊天服务的单一真相，保留旧字段透传。
  if (raw && raw.focus && typeof raw.focus === 'object') settings.focus = raw.focus;
  return settings;
}

/** 合并写设置（深合并在 normalize 里完成）；返回归一后的完整设置。 */
export function writePetSettings(stateDir, patch = {}) {
  const current = readPetSettings(stateDir);
  const next = normalizePetSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  if (patch && typeof patch === 'object' && patch.focus && typeof patch.focus === 'object') next.focus = patch.focus;
  writeJsonAtomic(settingsFile(stateDir), next);
  return next;
}
