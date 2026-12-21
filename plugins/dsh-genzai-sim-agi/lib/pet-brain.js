/**
 * @file lib/pet-brain.js
 * @role P66-S6/R19–R22：宿主“桌宠大脑”——状态聚合、台词/动作下发、home_pet 限额、主动与安静、本地兜底。
 * @exports createPetBrainService, PET_RATE, PROACTIVE_RATE, resolveDesktopDir
 * @depends pet-state.js, pet-lines.js, pet-desktop-file.js, pet-config.js
 * @note 不 import 桥接、不读五子系统内部文件；只消费 supervisor.status()/mainStatus()、闸门事件、
 *       眼睛摘要和已归一设置。台词模板不调模型；home_pet 审计只写 {at,action,result}。
 * @ai 任何“读桌面”都要先确认 settings.desktopFile.enabled===true；日志/审计不得出现文件名/正文。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { petRoot, readPetSettings, normalizeSkinManifest } from './pet-config.js';
import {
  computePetState, publicPetState, isQuietNow, STATE_TIMINGS, normalizeAutonomyState,
} from './pet-state.js';
import {
  createLinePicker, normalizeLinesDoc, DEFAULT_PET_LINES, LINE_LIMITS,
} from './pet-lines.js';
import { createDesktopFileWatcher, normalizeFileWatch, FILE_WATCH_DEFAULTS } from './pet-desktop-file.js';
import { publicDesktopBrief } from './pet-desktop.js';
import expressionCatalog from '../pet-app/src/expression-catalog.js';
import chainCore from '../pet-app/src/chain-core.js';
import {
  deriveInnerMood, innerForPetState, withoutInnerBehavior, INNER_MOOD_LABELS,
} from './pet-inner.js';
import {
  COMPANION_DEFAULTS, createInteractionBatcher, normalizeInteractionAction,
  pickMemoryCandidate, lateNightDue,
} from './pet-companion.js';
import {
  CURIOSITY_DEFAULTS, CURIOSITY_PHASES, LIFE_DEFAULTS, LIFE_ACTIONS,
  createCuriosityState, stepCuriosityState, curiosityView,
  pickLifeAction, lifeMotionFor, summarizeLifeForReturn,
} from './pet-autonomy.js';
import { appendConsoleMessage, markConsoleConsumed } from '../../../src/subsystems/console-inbox.js';
import {
  parseComputerTaskCommand, buildComputerTaskBlock, buildComputerTaskResumeBlock,
  computerTaskReceiptText, computerTaskStateLabel, computerTaskProgressText,
} from '../../../src/computer-task.js';

/** home_pet 说话限额：每小时 12 次（say/act/look 计入；quiet 是安全动作不占额度）。
 *  P71 验收后主人决定：原 6 次/小时抽测时很快用完，主循环操控桌宠/试动作被挡；调到 12。 */
export const PET_RATE = Object.freeze({ perHour: 12, windowMs: 60 * 60 * 1000 });
/** 主动开口：距上次 ≥20 分钟、每小时 ≤3 次，默认关。 */
export const PROACTIVE_RATE = Object.freeze({ perHour: 3, minGapMs: 20 * 60 * 1000, windowMs: 60 * 60 * 1000 });
/** P67-S4：home_pet 动作面（只加动作，不加新工具名/工具代际）。 */
export const HOME_PET_ACTIONS = Object.freeze([
  'say', 'act', 'quiet', 'look',
  'come', 'back', 'stand', 'hide', 'show', 'follow',
  'pose', 'expression', 'selfie', 'status',
  // P71-S5：切形态（pro/flash/whale/human）——主循环/S7/S9 触发 pro↔flash 自动换形用。
  'form',
  // P71-S9：主循环回报电脑任务进度/结果（taskState=running|done|failed；不新增工具名/不换代际）。
  'computer',
]);
/** 移动类动作：30 秒一次、不占说话额度；只截她自己的窗（自拍）也是 30 秒。 */
export const MOVE_ACTIONS = Object.freeze(['come', 'back', 'stand', 'hide', 'show', 'follow']);
/** `act` 沿用 P66 的 7 个帧包动作；P71-S4 追加 pro 飞行与闪版动作链动作 id。 */
export const NEW_ACTION_MOTIONS = Object.freeze(['walk', 'run', 'fly', 'fly-hover', 'eat-rice', 'basin-lift']);
export const ACT_MOTIONS = Object.freeze(['idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done', ...NEW_ACTION_MOTIONS]);
export const POSE_MOTIONS = Object.freeze([
  'idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done',
  'pat', 'poke', 'tickle', 'tail', 'hold', 'dizzy', 'wave', 'happy', 'shy', 'angry',
  ...NEW_ACTION_MOTIONS,
  // P71-S4 R16：动作链用 `pose motion=chain:<id>` 触发（老动作/老调用不变）。
  ...chainCore.chainMotionIds(),
]);
/**
 * P72-S2：动作图高层意图写法 `pose:<id>` / `route:<id>` / `chain:<id>`（id 规则同 S1 spec）。
 * 只做格式闸门；是否真有这个姿势/路线/别名由桌宠主进程的动作图解析后明确回执（未知带 code/hint）。
 */
export function isGraphMotion(motion) {
  return /^(?:pose|route|chain):[a-z][a-z0-9-]{0,31}$/.test(String(motion == null ? '' : motion).trim().toLowerCase());
}

/**
 * P72-S2：宿主侧读取动作图运行包登记的旧链 id（legacy.chainAliases / unsupportedChains 的 key）。
 * P72-S9：只认 data/pet/motion-graph 或 data/pet/packs/flash-next 两个约定位置（旧 packs/flash 已归档）；读不到/坏包 → 空集合（不报错，不假装已知）。
 */
function motionGraphChainIds(stateDir) {
  const ids = new Set();
  let root = '';
  try { root = petRoot(stateDir); } catch { return ids; }
  if (!root) return ids;
    for (const rel of [['motion-graph', 'motion-graph.json'], ['packs', 'flash-next', 'motion-graph.json']]) {
    try {
      const file = path.join(root, ...rel);
      if (!fs.existsSync(file)) continue;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const legacy = raw && typeof raw.legacy === 'object' ? raw.legacy : {};
      for (const key of Object.keys(legacy.chainAliases && typeof legacy.chainAliases === 'object' ? legacy.chainAliases : {})) ids.add(String(key).toLowerCase());
      for (const key of Object.keys(legacy.unsupportedChains && typeof legacy.unsupportedChains === 'object' ? legacy.unsupportedChains : {})) ids.add(String(key).toLowerCase());
    } catch { /* 坏包/读不到 → 不算已知；老别名仍由 POSE_MOTIONS 白名单放行 */ }
  }
  return ids;
}
/** 语义表情全集（旧 8 + P71-S4 夸张 8；`star` 是两者交集）。 */
export const EXPRESSIONS = Object.freeze([...expressionCatalog.ALL_EXPRESSIONS]);
/** 夸张 8（R14）——pro 用同名 exp3，闪版走基础表情 + 共用特效层。 */
export const EXAGGERATED_EXPRESSIONS = expressionCatalog.EXAGGERATED_IDS;
/** P67-S4-hotfix：默认逐帧包没有 star/blush 真表情；只有 Live2D 皮肤才支持（闪版皮肤有真表情映射时走 frame 路由）。 */
export const FRAME_UNSUPPORTED_EXPRESSIONS = Object.freeze(['star', 'blush']);
/** 逐帧包实际存在的 7 个动作（帧包 manifest 同口径）。 */
export const FRAME_ACTIONS = Object.freeze(['idle', 'click', 'drag', 'work', 'sleep', 'scared', 'done']);
/** 逐帧可近似（旧帧包 scene 兜底）的语义；star/blush 明确不在此列（不静默闪一帧）。 */
const FRAME_APPROX_EXPRESSIONS = Object.freeze(['normal', 'closed', 'open', 'sweat', 'question', 'dots']);
export const ACTION_COOLDOWNS = Object.freeze({
  moveMs: 30 * 1000,
  poseMs: 5 * 1000,
  expressionMs: 5 * 1000,
  selfieMs: 30 * 1000,
});
export const STATUS_BUBBLE_PHASES = Object.freeze(['thinking', 'tool', 'waiting', 'helper', 'done', 'failed']);
export const AUTONOMY_DEFAULTS = Object.freeze({
  enabled: true,
  morningGreeting: true,
  desktopSensing: true,
  sitReminder: true,
  sitAfterMs: 50 * 60 * 1000,
  sitRepeatMs: 120 * 60 * 1000,
  categoryStableMs: 10 * 60 * 1000,
  categoryRepeatMs: 45 * 60 * 1000,
  activeGapMs: 5 * 60 * 1000,
  statusBubbleMinAgeMs: 3000,
  statusBubbleRepeatMs: 8000,
  statusBubbleTtlMs: 6000,
});

/** P71-S6：内心快照刷新间隔（宿主每 2 秒 tick，不每轮读盘；换角色/失败都能回退）。 */
export const INNER_REFRESH_MS = 5000;

const TICK_MS = 2000;
const DIRECTIVE_TTL_MS = 30 * 1000;
const MOTIONS = ACT_MOTIONS;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function nowIso(ms) {
  return new Date(ms).toISOString();
}

function clampInt(value, fallback, min, max) {
  const num = Math.round(Number(value));
  return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback;
}

function clipChars(text, max) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

/** mm:ss（状态正文/页面用的倒计时文本；非数字回 00:00）。 */
function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * BE-3（P69-S2）：对外状态快照是否值得再推一次。
 * 只比会变的可下发字段（phase/mood/quiet/allowed/hints/lastEvent/character）；
 * `updatedAt` 每轮聚合都会变，不能拿它当变化依据（否则每 2 秒都推）。
 */
export function petStateNeedsPush(previous, next) {
  if (!previous || !next) return true;
  if (previous.phase !== next.phase) return true;
  if (previous.mood !== next.mood) return true;
  if (previous.quiet !== next.quiet) return true;
  if (previous.allowed !== next.allowed) return true;
  if (String(previous.character?.id || '') !== String(next.character?.id || '')) return true;
  if (String(previous.character?.name || '') !== String(next.character?.name || '')) return true;
  const prevHints = Array.isArray(previous.hints) ? previous.hints.join('|') : '';
  const nextHints = Array.isArray(next.hints) ? next.hints.join('|') : '';
  if (prevHints !== nextHints) return true;
  const prevEvent = previous.lastEvent
    ? `${previous.lastEvent.kind}:${previous.lastEvent.at}:${previous.lastEvent.level || ''}`
    : '';
  const nextEvent = next.lastEvent
    ? `${next.lastEvent.kind}:${next.lastEvent.at}:${next.lastEvent.level || ''}`
    : '';
  if (prevEvent !== nextEvent) return true;
  // P71-S6：内心心情/表情/开口倾向变了也要推（只比签名，不看每轮都变的 updatedAt）。
  const prevInner = String(previous.inner?.signature || '');
  const nextInner = String(next.inner?.signature || '');
  if (prevInner !== nextInner) return true;
  // P71-S7：桌面自主的紧凑状态（好奇/生活相位）变了才推。
  const autonomyText = (value) => JSON.stringify(normalizeAutonomyState(value));
  return autonomyText(previous.autonomy) !== autonomyText(next.autonomy);
}

function localDayKey(ms) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** P67-S4：时间感（早上 6–10；深夜 23–6；晚上 18–23；其余白天）。 */
export function classifyDayPart(nowMs = Date.now()) {
  const hour = new Date(Number(nowMs) || Date.now()).getHours();
  if (hour >= 6 && hour < 10) return 'morning';
  if (hour >= 23 || hour < 6) return 'late';
  if (hour >= 18) return 'evening';
  return 'day';
}

/** P67-S4：桌面感只按应用名/进程名分类（不读标题/内容，不记原文）。 */
export function classifyDesktopApp(app = '', process = '') {
  const text = `${String(app || '')} ${String(process || '')}`.toLowerCase();
  if (!text.trim()) return 'unknown';
  if (/(game|steam|wegame|epicgames|battle\.net|genshin|原神|崩坏|minecraft|league|valorant|dota|csgo|cs2|wow|ffxiv)/.test(text)) return 'game';
  if (/(vlc|potplayer|mpc|bilibili|youtube|netflix|iqiyi|youku|tencentvideo|spotify|foobar|obs|video|player)/.test(text)) return 'video';
  if (/(wechat|qq|tim|telegram|discord|feishu|lark|dingtalk|slack|chat)/.test(text)) return 'chat';
  if (/(code|devenv|idea|webstorm|pycharm|studio|sublime|vim|emacs|word|excel|powerpoint|wps|notion|obsidian|typora|photoshop|figma|terminal|powershell|cmd)/.test(text)) return 'work';
  return 'other';
}

export function autonomySettings(settings = {}) {
  const raw = asObject(asObject(settings).autonomy);
  return {
    enabled: raw.enabled !== false,
    morningGreeting: raw.morningGreeting !== false,
    desktopSensing: raw.desktopSensing !== false,
    sitReminder: raw.sitReminder !== false,
    // P71-S6：主动关心 / 记得你们的事 / 按内心心情表现（缺省开；旧设置没有这些键）。
    drinkReminder: raw.drinkReminder !== false,
    eyeReminder: raw.eyeReminder !== false,
    lateNightReminder: raw.lateNightReminder !== false,
    rememberMoments: raw.rememberMoments !== false,
    innerMood: raw.innerMood !== false,
    // P71-S7：看窗口好奇/装睡 + 空闲/离开时自主生活（缺省开；可单独关）。
    curious: raw.curious !== false,
    life: raw.life !== false,
  };
}

/** P71-S7：看窗口好奇节奏（settings.curiosity 的分钟/秒 → 毫秒；缺省回 CURIOSITY_DEFAULTS）。 */
export function curiositySettings(settings = {}) {
  const raw = asObject(asObject(settings).curiosity);
  const int = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  return {
    observeMs: int(raw.observeMinutes, CURIOSITY_DEFAULTS.observeMs / 60000, 2, 30) * 60000,
    cooldownMs: int(raw.cooldownMinutes, CURIOSITY_DEFAULTS.cooldownMs / 60000, 10, 180) * 60000,
    maxCuriousMs: int(raw.maxMinutes, CURIOSITY_DEFAULTS.maxCuriousMs / 60000, 1, 5) * 60000,
    pretendSleepMs: int(raw.pretendSleepSeconds, CURIOSITY_DEFAULTS.pretendSleepMs / 1000, 5, 30) * 1000,
    quietAfterMs: CURIOSITY_DEFAULTS.quietAfterMs,
  };
}

/** P71-S7：自主生活节奏（settings.life 的秒/分钟/次数；缺省回 LIFE_DEFAULTS）。 */
export function lifeSettings(settings = {}) {
  const raw = asObject(asObject(settings).life);
  const int = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  return {
    idleTriggerMs: int(raw.idleTriggerSeconds, LIFE_DEFAULTS.idleTriggerMs / 1000, 30, 300) * 1000,
    minGapMs: int(raw.minGapMinutes, LIFE_DEFAULTS.minGapMs / 60000, 5, 120) * 60000,
    awayMinGapMs: int(raw.awayMinGapMinutes, LIFE_DEFAULTS.awayMinGapMs / 60000, 15, 240) * 60000,
    perHour: int(raw.perHour, LIFE_DEFAULTS.perHour, 1, 6),
    awayPerHour: int(raw.awayPerHour, LIFE_DEFAULTS.awayPerHour, 1, 3),
    maxPerDay: int(raw.maxPerDay, LIFE_DEFAULTS.maxPerDay, 1, 20),
    quietAfterMs: int(raw.quietAfterMinutes, LIFE_DEFAULTS.quietAfterMs / 60000, 1, 60) * 60000,
    returnTtlMs: int(raw.returnTtlMinutes, LIFE_DEFAULTS.returnTtlMs / 60000, 1, 60) * 60000,
    // 离开判定沿用 S6 主动开口的 5 分钟口径；自己找事后多久不主动开口也走常量。
    awayMs: LIFE_DEFAULTS.awayMs,
    speechMinGapMs: LIFE_DEFAULTS.speechMinGapMs,
  };
}

/** P71-S6：关心/记得事/心情节奏（settings.companion 的分钟 → 毫秒；缺省回 COMPANION_DEFAULTS）。 */
export function companionSettings(settings = {}) {
  const raw = asObject(asObject(settings).companion);
  const minutes = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  return {
    drinkAfterMs: minutes(raw.drinkAfterMinutes, COMPANION_DEFAULTS.drinkAfterMs / 60000, 30, 240) * 60000,
    eyeAfterMs: minutes(raw.eyeAfterMinutes, COMPANION_DEFAULTS.eyeAfterMs / 60000, 30, 240) * 60000,
    careRepeatMs: minutes(raw.careRepeatMinutes, COMPANION_DEFAULTS.careRepeatMs / 60000, 15, 240) * 60000,
    lateNightBeforeMs: minutes(raw.lateNightBeforeMinutes, COMPANION_DEFAULTS.lateNightBeforeQuietMs / 60000, 10, 180) * 60000,
    rememberIdleMs: minutes(raw.rememberIdleMinutes, COMPANION_DEFAULTS.rememberIdleMs / 60000, 30, 720) * 60000,
    rememberMinGapMs: minutes(raw.rememberMinGapMinutes, COMPANION_DEFAULTS.rememberMinGapMs / 60000, 30, 720) * 60000,
    rememberMaxPerDay: minutes(raw.rememberMaxPerDay, COMPANION_DEFAULTS.rememberMaxPerDay, 1, 5),
    moodExpressionMinGapMs: minutes(raw.moodMinGapMinutes, COMPANION_DEFAULTS.moodExpressionMinGapMs / 60000, 5, 120) * 60000,
    moodExpressionRetryMs: minutes(raw.moodRetryMinutes, COMPANION_DEFAULTS.moodExpressionRetryMs / 60000, 5, 240) * 60000,
  };
}

function linesFile(stateDir) {
  return path.join(petRoot(stateDir), 'lines.json');
}

function readLinesFile(stateDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(linesFile(stateDir), 'utf8'));
    return normalizeLinesDoc(raw);
  } catch {
    return normalizeLinesDoc(DEFAULT_PET_LINES);
  }
}

/**
 * 找桌面目录：只用于只读一级目录；找不到就返回 ''（观察器不启动）。
 * 允许测试注入 homedir/env。
 */
export function resolveDesktopDir({ homedir = os.homedir(), env = process.env } = {}) {
  const candidates = [
    env.USERPROFILE ? path.join(env.USERPROFILE, 'Desktop') : '',
    env.OneDrive ? path.join(env.OneDrive, 'Desktop') : '',
    env.OneDriveCommercial ? path.join(env.OneDriveCommercial, 'Desktop') : '',
    homedir ? path.join(homedir, 'Desktop') : '',
  ].filter(Boolean);
  for (const dir of candidates) {
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch {}
  }
  return '';
}

/**
 * @param {object} opts
 * @param {string} opts.stateDir
 * @param {object} [opts.petRuntime]
 * @param {object} [opts.petChat]
 * @param {object} [opts.petDesktop]
 * @param {object} [opts.gateEvents]  createGateEventStore()
 * @param {() => object} [opts.getSupervisor] 返回 createSubsystemSupervisor()
 * @param {() => object} [opts.getPetApi]      lazy（避免 pet-api ↔ brain 循环装配）
 * @param {() => object} [opts.getInnerSnapshot] P71-S6：只读当前运行身份的 innerStateService.snapshot(id)
 * @param {number} [opts.innerRefreshMs]       内心快照刷新间隔（默认 5000ms；测试可调）
 * @param {() => number} [opts.now]
 * @param {(msg:string)=>void} [opts.pluginLog]
 * @param {() => number} [opts.random]            P71-S7：自主生活挑动作的随机源（测试可注入）
 */
export function createPetBrainService({
  stateDir = '',
  petRuntime = null,
  petChat = null,
  petDesktop = null,
  gateEvents = null,
  getSupervisor = () => null,
  getPetApi = () => null,
  getInnerSnapshot = null,
  innerRefreshMs = INNER_REFRESH_MS,
  now = () => Date.now(),
  pluginLog = () => {},
  desktopDir = null,
  random = Math.random,
} = {}) {
  const clock = typeof now === 'function' ? now : () => Date.now();
  const root = petRoot(stateDir);
  const auditFile = path.join(root, 'audit.jsonl');
  const picker = createLinePicker({ doc: readLinesFile(stateDir), seed: 0x66_19 });
  const fileDir = desktopDir === null ? resolveDesktopDir() : String(desktopDir || '');
  const watcher = createDesktopFileWatcher({ dir: fileDir, log: (message) => pluginLog(message) });

  let timer = null;
  let fileTimerOn = false;
  let lastState = publicPetState(computePetState({ settings: readSettings(), now: clock() }));
  let internalState = computePetState({ settings: readSettings(), now: clock() });
  let askingAt = 0;
  let peekAt = 0;
  let peekLine = '';
  let mutedUntil = 0;
  let lastEvent = null; // {kind, at} 不含文件名
  let rateHits = [];
  let proactiveHits = [];
  let lastProactiveAt = 0;
  let lastDirectiveId = 0;
  let directive = null;
  let proactiveLines = 0;
  let proactiveSkipped = '';
  /** P67-S4：最近一条指令回执（桌宠执行完/被拖拽/菜单挡住时回报）。 */
  let lastAck = null;
  /** P67-S4：动作冷却（各动作独立；说话额度另算）。 */
  const cooldowns = new Map();
  /** P67-S4：状态气泡缓存（只文字/相位；页面可关）。 */
  let statusBubbleState = { phase: '', text: '', revision: 0, at: 0, since: 0 };
  /** P67-S4-hotfix：按“相位边沿”只出一次（同一相位不重复 pick）。 */
  let statusBubbleEntry = { phase: '', text: '', at: 0 };
  /** P67-S4：自主时间感/桌面感状态（只在内存）。 */
  const autonomy = {
    activeSince: 0,
    lastIdleMs: null,
    lastSitAt: 0,
    morningDay: '',
    morningAt: 0,
    category: '',
    categorySince: 0,
    categorySaidAt: 0,
    categorySaid: '',
    lastReason: '',
    dayPart: 'day',
    late: false,
    // P71-S6：主动关心/记得事的内存节奏（重启归零；不改用户设置）。
    lastDrinkAt: 0,
    lastEyeAt: 0,
    lateNightDay: '',
    lastRememberAt: 0,
    rememberDay: '',
    rememberCount: 0,
    rememberKind: '',
    lastInteractionFlushAt: 0,
  };
  /** P67-S3：她心里的桌面摘要（只存内存/状态，不截图、不落盘、不派指令）。 */
  let desktopBrief = null;
  let desktopBriefAt = 0;
  let desktopBriefNextAt = 0;
  let desktopBriefIntervalMs = 0;
  /** P71-S6：现有 inner-state 的只读派生（由 getInnerSnapshot 提供；失败/无数据=平静兜底）。 */
  let innerDerived = deriveInnerMood(null);
  let innerEffective = innerDerived;
  let innerCheckedAt = 0;
  let innerErrorCode = 'PET_INNER_EMPTY';
  let lastMoodExpressionKey = '';
  let lastMoodExpressionFailedKey = '';
  let lastMoodExpressionFailedAt = 0;
  let lastMoodExpressionAt = 0;
  /** P71-S6：互动事件批处理（只进 console-inbox；不直写内心）。 */
  const interactionBatcher = createInteractionBatcher({ now: clock });
  let lastInteractionAt = 0;
  /** P71-S6：主动关心/记得事的内存节奏（重启归零；不改用户设置）。 */
  let rememberMentioned = new Set();
  let lastRememberDay = '';
  let rememberCountToday = 0;
  /** P71-S7：看窗口好奇（纯内存；只应用名，不存标题；重启归零）。 */
  let curiosity = createCuriosityState();
  let curiosityChangedAt = 0;
  let curiositySeenChangedAt = false;
  let lastUserSignalAt = 0;
  /** P71-S7：自主生活（纯内存；离开期间真实 ack 的动作只留最近 8 条，回来讲完即清；重启归零）。 */
  const life = {
    createdAt: clock(),
    lastAt: 0,
    lastAttemptAt: 0,
    lastSkip: '',
    lastKey: '',
    lastAction: '',
    lastEvent: '',
    lastAckedAt: 0,
    lastDone: null,
    lastNarratedAt: 0,
    count: 0,
    day: '',
    countToday: 0,
    hits: [],
    away: false,
    awaySince: 0,
    awayActions: [],
    pendingReturn: null,
  };
  /** 正在等桌宠回执的生活指令（ack 成功才算真做过；被新指令顶掉就不算）。 */
  let pendingLife = null;
  /** P71-S9：电脑权限/任务视图的短缓存（tick 内多次判断只读一次宿主服务；失败当 null）。 */
  let computerViewCache = { at: 0, value: null };

  function settings() {
    return readSettings();
  }

  function readSettings() {
    try { return readPetSettings(stateDir); } catch { return {}; }
  }

  /** P71-S6：当前运行身份（沿用 pet-chat 的 roleInfo；拿不到就空，不报错）。 */
  function roleInfoSafe() {
    try {
      const info = petChat?.roleInfo?.() || {};
      return { id: String(info.id || ''), name: String(info.name || ''), dir: String(info.dir || '') };
    } catch {
      return { id: '', name: '', dir: '' };
    }
  }

  /**
   * P71-S6/R23：只读现有 inner-state（4 情绪 + 8 情感）派生当前心情/表现。
   * 每 innerRefreshMs 读一次；失败/无数据只记一次日志（不刷屏），换角色自动换快照。
   */
  function refreshInner(stamp, force = false) {
    const interval = Math.max(0, Number(innerRefreshMs) || 0);
    if (!force && innerCheckedAt > 0 && stamp - innerCheckedAt < interval) return;
    innerCheckedAt = stamp;
    let snapshot = null;
    try {
      snapshot = typeof getInnerSnapshot === 'function' ? getInnerSnapshot(roleInfoSafe().id) : null;
    } catch {
      snapshot = { ok: false, code: 'PET_INNER_READ' };
    }
    const next = deriveInnerMood(snapshot, { now: stamp });
    if (next.available !== true) {
      if (innerErrorCode !== next.code) {
        innerErrorCode = next.code;
        pluginLog(`[pet-brain] 内心读取不可用（${String(next.code || 'PET_INNER_EMPTY').slice(0, 40)}），桌宠用平静兜底`);
      }
    } else if (innerErrorCode) {
      innerErrorCode = '';
      pluginLog('[pet-brain] 内心已接上（只读映射）');
    }
    const previousId = String(innerDerived?.characterId || '');
    innerDerived = next;
    if (previousId && next.available === true && next.characterId && next.characterId !== previousId) {
      pluginLog('[pet-brain] 运行身份已切换，内心快照跟着换人');
    }
    // 页面开关 autonomy.innerMood=false：只清行为提示（仍保留只读心情标签）。
    innerEffective = autonomySettings(settings()).innerMood === false
      ? withoutInnerBehavior(innerDerived)
      : innerDerived;
  }

  function audit(action, result) {
    try {
      fs.mkdirSync(root, { recursive: true });
      fs.appendFileSync(auditFile, `${JSON.stringify({ at: nowIso(clock()), action: String(action).slice(0, 24), result: String(result).slice(0, 32) })}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      pluginLog(`[pet-brain] 写审计失败：${String(error?.message ?? error).slice(0, 120)}`);
    }
  }

  function hourlyHits(list, stamp) {
    return list.filter((at) => stamp - at < PET_RATE.windowMs);
  }

  function remaining(stamp = clock()) {
    return Math.max(0, PET_RATE.perHour - hourlyHits(rateHits, stamp).length);
  }

  function suppression(stamp = clock(), options = {}) {
    const s = settings();
    // BE-47（P69-S2）：桌面快照一轮只取一次，focus / fullscreen 都从这一份读（原来取两次）。
    let desktop = null;
    try { desktop = petDesktop?.stateForPage?.() || null; } catch { desktop = null; }
    const focus = desktop?.focus === true;
    const fullscreen = desktop?.last?.fullscreen === true;
    const sup = (() => { try { return getSupervisor()?.status?.() || null; } catch { return null; } })();
    const work = asObject(sup?.work);
    const paint = asObject(sup?.paint);
    const main = asObject(sup?.main);
    if (stamp < mutedUntil) return { code: 'PET_QUIET', hint: 'ta 刚被要求安静一会儿' };
    if (isQuietNow(s, stamp)) return { code: 'PET_QUIET', hint: `现在是安静时段（${s.quiet?.from || '23:00'}–${s.quiet?.to || '08:00'}）` };
    if (focus) return { code: 'PET_FOCUS', hint: '专注模式开着；关掉专注再让 ta 说话' };
    if (fullscreen) return { code: 'PET_FULLSCREEN', hint: '你在全屏；不想挡画面' };
    if (work.running === true || paint.running === true) return { code: 'PET_WORKING', hint: '工作/画画正在跑；等这一单收尾' };
    if (options.includeBusy !== false && main.turnActive === true) return { code: 'PET_BUSY', hint: 'ta 正在想/干活；完事再说' };
    return null;
  }

  function enqueue(kind, payload = {}) {
    lastDirectiveId += 1;
    // P71-S7：新指令顶掉旧指令 → 旧的生活动作若还没回执，就不算真做过（不编造“刚才做了什么”）。
    if (pendingLife && Number(pendingLife.directiveId) !== lastDirectiveId) pendingLife = null;
    directive = {
      id: lastDirectiveId,
      kind,
      at: clock(),
      ...(payload.text ? { text: String(payload.text).slice(0, 120) } : {}),
      ...(payload.motion ? { motion: String(payload.motion) } : {}),
      ...(payload.expression ? { expression: String(payload.expression) } : {}),
      // P71-S4：夸张表情的共用特效名；动作链 id（由 pose motion=chain:<id> 转成 chain 指令）。
      ...(payload.fx ? { fx: String(payload.fx).slice(0, 24) } : {}),
      ...(payload.chain ? { chain: String(payload.chain).slice(0, 32) } : {}),
      // P71-S5：形态/二维飞行指令字段（pro/flash/whale；供 S6/S7/S9 用）。
      ...(payload.form ? { form: String(payload.form).slice(0, 16) } : {}),
      ...(payload.reason ? { reason: String(payload.reason).slice(0, 32) } : {}),
      ...(payload.action ? { action: String(payload.action).slice(0, 24) } : {}),
      ...(Number.isFinite(Number(payload.x)) && payload.x !== '' && payload.x != null ? { x: Number(payload.x) } : {}),
      ...(Number.isFinite(Number(payload.y)) && payload.y !== '' && payload.y != null ? { y: Number(payload.y) } : {}),
      ...(Number.isFinite(Number(payload.durationMs)) && Number(payload.durationMs) > 0 ? { durationMs: Number(payload.durationMs) } : {}),
      ...(Number.isFinite(Number(payload.speedPxS)) && Number(payload.speedPxS) > 0 ? { speedPxS: Number(payload.speedPxS) } : {}),
      ...(payload.to && typeof payload.to === 'object' ? {
        to: {
          ...(typeof payload.to.anchor === 'string' && payload.to.anchor ? { anchor: payload.to.anchor.slice(0, 32) } : {}),
          ...(Number.isFinite(Number(payload.to.x)) ? { x: Number(payload.to.x) } : {}),
          ...(Number.isFinite(Number(payload.to.y)) ? { y: Number(payload.to.y) } : {}),
        },
      } : {}),
      ...(typeof payload.to === 'string' && payload.to ? { to: String(payload.to) } : {}),
      ...(Number(payload.seconds) > 0 ? { seconds: Number(payload.seconds) } : {}),
    ...(Number(payload.until) > 0 ? { until: Number(payload.until) } : {}),
    ...(payload.source ? { source: String(payload.source).slice(0, 24) } : {}),
    // P72-S2：动作图运行时控制指令（kind='motion'）。
    ...(payload.op ? { op: String(payload.op).slice(0, 24) } : {}),
    ...(typeof payload.value === 'boolean' ? { value: payload.value } : {}),
    ...(payload.entry === 'require' || payload.entry === 'cut' ? { entry: payload.entry } : {}),
    ...(Array.isArray(payload.tags) ? { tags: payload.tags.map((t) => String(t == null ? '' : t)).filter((t) => /^[a-z][a-z0-9-]{0,23}$/.test(t)).slice(0, 12) } : {}),
  };
    return { ...directive };
  }

  function petRunning() {
    try {
      const status = petRuntime?.status?.();
      return status ? status.running === true : true;
    } catch {
      return false;
    }
  }

  function offlineResult(action) {
    return {
      ok: false,
      action,
      remaining: remaining(clock()),
      code: 'PET_OFFLINE',
      error: '桌宠没在运行',
      hint: '先到「桌宠」页点「启动」，等 ta 出来再指挥',
    };
  }

  function cooldownFor(action) {
    if (MOVE_ACTIONS.includes(action)) return ACTION_COOLDOWNS.moveMs;
    if (action === 'pose') return ACTION_COOLDOWNS.poseMs;
    if (action === 'expression') return ACTION_COOLDOWNS.expressionMs;
    if (action === 'selfie') return ACTION_COOLDOWNS.selfieMs;
    return 0;
  }

  function cooldownBlocking(action, stamp) {
    const until = cooldowns.get(action) || 0;
    if (until <= stamp) return null;
    const wait = Math.max(1, Math.ceil((until - stamp) / 1000));
    return {
      ok: false,
      action,
      remaining: remaining(stamp),
      code: 'PET_ACTION_COOLDOWN',
      error: `这个动作刚做过，${wait} 秒后再试`,
    hint: '移动动作 30 秒冷却；不占说话额度（说话仍是 12 次/小时）',
    };
  }

  /**
   * 桌宠当前渲染后端：优先用桌宠 10 秒诊断上报的 backend；没上报时退回设置里的
   * model.backend；都没有按默认逐帧包处理（fail-safe，不假装支持表情）。
   * P71-S4：保留 hybrid（Live2D 实时层 + 帧包层），表情/动作能力按当前皮肤判定。
   */
  function petBackend() {
    const normalize = (value) => {
      const text = String(value || '');
      if (text === 'live2d' || text === 'hybrid') return text;
      if (text) return 'frame';
      return '';
    };
    try {
      const reported = normalize(getPetApi()?.menuReport?.()?.backend);
      if (reported) return reported;
    } catch {}
    try {
      const configured = normalize(petRuntime?.status?.()?.model?.backend);
      if (configured) return configured;
    } catch {}
    return 'frame';
  }

  /**
   * 当前实际皮肤（pet-api 上报的 activeSkinId/skinId → 设置 → data/pet/skins/<id>/skin.json）。
   * 读不到/不合法返回 null（调用方退回旧规则，不假装支持）。
   */
  function activeSkinDoc() {
    let id = '';
    try {
      const report = getPetApi()?.menuReport?.() || {};
      id = String(report.activeSkinId || report.skinId || '').trim();
    } catch {}
    if (!id) {
      try { id = String(settings().skin?.id || '').trim(); } catch { id = ''; }
    }
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(root, 'skins', id, 'skin.json'), 'utf8'));
      const normalized = normalizeSkinManifest(raw);
      return normalized.ok === true ? normalized.skin : null;
    } catch {
      return null;
    }
  }

  /** 当前皮肤绑定的帧包 manifest（读不到 → null；不用于假支持）。 */
  function activePackManifest(skin) {
    const pack = String(skin?.backends?.frame?.pack || '').trim();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(pack)) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(root, 'packs', pack, 'manifest.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  /**
   * 表情逐项能力（P71-S4）：
   *   · 旧 8 语义保持原有支持面（live2d 全支持；frame 里 star/blush 需要真映射）；
   *   · 夸张 8：pro/hybrid-live2d 需 skin.expressions 映射；frame(闪版) 用 manifest/skin 的
   *     基础表情映射（记录 degraded=true，8 夸张美术待 S3 返工）；没有映射就明确不支持。
   * @returns {{known:boolean, supported?:boolean, canonical?:string, exaggerated?:boolean,
   *   route?:string, mode?:string, degraded?:boolean, fx?:string, hint?:string}}
   */
  function expressionSupport(input, backend) {
    const which = expressionCatalog.normalizeExpressionId(input);
    const exaggerated = expressionCatalog.isExaggerated(which);
    const legacy = ['normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots'].includes(which);
    if (!which || (!exaggerated && !legacy)) return { known: false, canonical: which };
    const skin = activeSkinDoc();
    const skinExpr = skin && skin.expressions && typeof skin.expressions === 'object' ? skin.expressions : {};
    const hybrid = skin && skin.hybrid && typeof skin.hybrid === 'object' ? skin.hybrid : null;
    let route = '';
    if (backend === 'live2d') route = 'live2d';
    else if (backend === 'hybrid' && hybrid) {
      const configured = (hybrid.expressionRoutes && hybrid.expressionRoutes[which]) || hybrid.expressions || 'live2d';
      route = configured === 'live2d' || configured === 'frame' || configured === 'off' ? configured : 'live2d';
    } else if (backend === 'hybrid') route = '';
    else route = 'frame';

    // Live2D 层：旧 8 语义按原口径（live2d 全支持；hybrid 需读到皮肤）；夸张 8 必须有皮肤映射
    // （star 既是旧语义又是夸张 8：老 Live2D 皮肤没有映射时仍按旧语义放行，不破旧调用）。
    const live2dOk = route === 'live2d' && (
      (legacy && (backend === 'live2d' || Boolean(skin))) || (exaggerated && Boolean(skinExpr[which]))
    );
    if (live2dOk) {
      return {
        known: true, supported: true, canonical: which, exaggerated, route: 'live2d', mode: 'live2d',
        degraded: false, fx: expressionCatalog.fxFor(which) || '',
      };
    }
    if (route === 'off') {
      return {
        known: true, supported: false, canonical: which, exaggerated, route: '', mode: 'unsupported',
        hint: '当前皮肤把表情关了（hybrid.expressions=off）',
      };
    }
    // 帧包层：先看当前包/皮肤里有没有 this/base 的映射，再看旧帧包近似兜底。
    const manifest = activePackManifest(skin);
    const manifestExpr = manifest && manifest.expressions && typeof manifest.expressions === 'object' ? manifest.expressions : {};
    const actions = new Set(Array.isArray(manifest?.actions) ? manifest.actions.map((item) => String(item?.id || '')) : []);
    const hasAction = (action) => Boolean(action) && actions.has(String(action));
    const directAction = (() => {
      const fromManifest = manifestExpr[which];
      if (hasAction(fromManifest)) return String(fromManifest);
      const fromSkin = skinExpr[which];
      if (hasAction(fromSkin)) return String(fromSkin);
      return '';
    })();
    let frameAction = directAction;
    let frameExplicit = Boolean(directAction);
    if (!frameAction && exaggerated) {
      const base = expressionCatalog.flashBaseFor(which);
      const baseFromManifest = manifestExpr[base];
      const baseFromSkin = skinExpr[base];
      if (hasAction(baseFromManifest)) frameAction = String(baseFromManifest);
      else if (hasAction(baseFromSkin)) frameAction = String(baseFromSkin);
      frameExplicit = false;
    }
    const frameApprox = !exaggerated && FRAME_APPROX_EXPRESSIONS.includes(which);
    if (frameAction || frameApprox) {
      const viaFrame = Boolean(frameAction);
      return {
        known: true, supported: true, canonical: which, exaggerated,
        route: 'frame',
        mode: viaFrame ? 'frame-expression' : 'frame-approx',
        // 夸张 8 在闪版上目前是「基础表情 + 特效层」，美术待 S3 返工 → 如实标 degraded。
        degraded: exaggerated ? true : !frameExplicit,
        fx: expressionCatalog.fxFor(which) || '',
        frameAction,
      };
    }
    return {
      known: true, supported: false, canonical: which, exaggerated, route: '', mode: 'unsupported',
      hint: `当前皮肤/后端（${backend}）没有表情「${which}」；star/新夸张表情需要 Live2D 皮肤（pro），或闪版皮肤带真实帧包表情映射`,
    };
  }

  function actionMeta(name, backend, info) {
    const live2d = backend === 'live2d';
    if (name === 'expression') {
      return {
        backend,
        mode: info && info.mode ? String(info.mode) : (live2d ? 'live2d' : 'frame-approx'),
        degraded: info ? info.degraded === true : !live2d,
      };
    }
    if (name === 'pose' || name === 'act' || name === 'selfie') {
      return { backend, mode: live2d ? 'live2d' : (backend === 'hybrid' ? 'hybrid' : 'frame'), degraded: false };
    }
    return { backend };
  }

  /**
   * home_pet 主入口（宿主 /pet-api/say|act|... 与页面测试共用）。
   * 原有 say/act/quiet/look 行为不变；P67-S4 加移动/表演/表情/自拍/报状态。
   * @returns {{ok:boolean, action:string, remaining:number, code?:string, error?:string, hint?:string,
   *   directive?:object, text?:string, cooldownMs?:number}}
   */
  function homePet({ action = '', text = '', motion = '', expression = '', seconds = 0, form = '', taskState = '', totalSteps = 0, source = 'main', internal = false } = {}) {
    const name = String(action || '').trim().toLowerCase();
    const stamp = clock();
    const backend = petBackend();
    if (!HOME_PET_ACTIONS.includes(name)) {
      return { ok: false, action: name, remaining: remaining(stamp), code: 'PET_ACTION', error: `未知动作：${name || '（空）'}`, hint: HOME_PET_ACTIONS.join('/') };
    }
    if (name === 'say' && !clipChars(text, 120)) {
      return { ok: false, action: name, remaining: remaining(stamp), code: 'PET_TEXT_EMPTY', error: '说一句得带 text（≤120 字）' };
    }
    let expressionInfo = null;
    if (name === 'act') {
      const which = String(motion || '').trim().toLowerCase();
      if (!MOTIONS.includes(which)) {
        return { ok: false, action: name, remaining: remaining(stamp), code: 'PET_MOTION', error: `未知动作：${which || '（空）'}`, hint: MOTIONS.join('/') };
      }
    }
    if (name === 'pose') {
      const which = String(motion || '').trim().toLowerCase();
      // chain:<id>：旧内置链照旧；新图登记的旧链别名（运行包 legacy 里声明）放行；其余未知链仍在这里明确拒绝。
      const chainForm = which.startsWith('chain:');
      const knownChain = POSE_MOTIONS.includes(which) || (chainForm && motionGraphChainIds(stateDir).has(which.slice(6)));
      const graphOk = isGraphMotion(which) && (!chainForm || knownChain);
      if (!POSE_MOTIONS.includes(which) && !graphOk) {
        const chainWanted = chainCore.chainIdFromMotion(which);
        const chainIds = chainCore.chainMotionIds(chainCore.getDefaultChainDoc()).map((item) => item.slice(6));
        const hint = chainWanted
          ? `未知动作链：${chainWanted}；可用：${chainIds.join('/')}`
          : POSE_MOTIONS.join('/');
        return { ok: false, action: name, remaining: remaining(stamp), code: 'PET_MOTION', error: `未知动作：${which || '（空）'}`, hint };
      }
    }
    if (name === 'expression') {
      const which = expressionCatalog.normalizeExpressionId(expression);
      const support = expressionSupport(which, backend);
      if (!support.known) {
        return { ok: false, action: name, remaining: remaining(stamp), code: 'PET_EXPRESSION', error: `未知表情：${which || '（空）'}`, hint: EXPRESSIONS.join('/') };
      }
      if (support.supported !== true) {
        audit('expression', 'PET_EXPRESSION_UNSUPPORTED');
        return {
          ok: false,
          action: 'expression',
          expression: support.canonical,
          remaining: remaining(stamp),
          code: 'PET_EXPRESSION_UNSUPPORTED',
          error: `当前皮肤（${backend}）没有表情「${support.canonical}」`,
          hint: support.hint || '默认逐帧包只有 7 个动作；star/blush 要切 Live2D 皮肤（pro）才有真表情',
          backend,
          mode: 'unsupported',
          degraded: true,
        };
      }
      expressionInfo = support;
    }

    // `status` 只读、不说话也不动：安静/全屏/专注/没运行都能报，方便主循环先确认她在哪。
    if (name === 'status') {
      audit('status', 'ok');
      return { ok: true, action: name, remaining: remaining(stamp), text: statusText(stamp), ...actionMeta(name, backend) };
    }

    // P71-S9：主循环回报电脑任务进度/结果（running/done/failed）。不是表演动作：不受安静/专注/说话额度限制；
    // 真正的校验在宿主电脑服务（必须租约有效、有进行中的任务、暂停中不能覆盖等），这里只转发。
    if (name === 'computer') {
      const svc = getPetApi()?.computer || null;
      if (!svc?.reportTask) {
        audit('computer', 'PET_COMPUTER_NOT_READY');
        return { ok: false, action: name, remaining: remaining(stamp), code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试' };
      }
      const result = svc.reportTask({ state: String(taskState || ''), totalSteps, summary: String(text || ''), source: String(source || 'main') });
      if (result?.ok !== true) {
        const code = String(result?.code || 'PET_COMPUTER_TASK_REPORT').slice(0, 40);
        audit('computer', code);
        return {
          ok: false, action: name, remaining: remaining(stamp), code,
          error: String(result?.error || '电脑任务进度没报上去').slice(0, 160),
          hint: String(result?.hint || '').slice(0, 160),
        };
      }
      audit('computer', result?.taskState === 'failed' ? 'failed' : 'ok');
      return { ok: true, action: name, remaining: remaining(stamp), ...(result?.task ? { task: result.task } : {}), ...(result?.taskState ? { taskState: result.taskState } : {}) };
    }

    // `quiet` 是“别吵”的安全动作：不占 6 次额度，安静/专注/工作/全屏时也一律接受。
    // `hide`/`show` 也只动窗口，不被安静/专注挡住；拖拽/菜单由桌宠执行时拒绝并回执。
    if (name === 'quiet') {
      mutedUntil = stamp + 10 * 60 * 1000;
      const sent = enqueue('quiet', { until: mutedUntil });
      lastEvent = { kind: 'quiet', at: stamp };
      audit(name, 'ok');
      if (!internal) pluginLog(`[pet-brain] home_pet ${name}（${source}），本小时剩余 ${remaining(stamp)} 次`);
      return { ok: true, action: name, remaining: remaining(stamp), directive: sent };
    }
    if (name === 'hide' || name === 'show') {
      if (!petRunning()) return offlineResult(name);
      const sent = enqueue('move', { to: name, source });
      audit(name, 'ok');
      if (!internal) pluginLog(`[pet-brain] home_pet ${name}（${source}）`);
      return { ok: true, action: name, remaining: remaining(stamp), directive: sent };
    }
    // P71-S5：形态切换（pro/flash/whale/human）——display-only，和 hide/show 一样不被安静/专注挡住。
    if (name === 'form') {
      if (!petRunning()) return offlineResult(name);
      const want = String(form || '').trim().toLowerCase();
      if (!['pro', 'flash', 'whale', 'human'].includes(want)) {
        audit(name, 'PET_FORM_UNKNOWN');
        return {
          ok: false, action: name, remaining: remaining(stamp), code: 'PET_FORM_UNKNOWN',
          error: '未知形态', hint: 'form 只能是 pro（少女版）/ flash（Q版）/ whale（小鲸鱼）/ human（人形）',
        };
      }
      const sent = enqueue('form', { form: want, source });
      audit(name, 'ok');
      if (!internal) pluginLog(`[pet-brain] home_pet form=${want}（${source}）`);
      return { ok: true, action: name, remaining: remaining(stamp), form: want, directive: sent };
    }

    // 说话/动作/偷看/移动/表演：安静、专注、全屏、工作/画画时拒绝；
    // 主循环显式调用不在 turnActive 上再挡一次（P66 R27）；只有主动/自主开口受 busy 抑制。
    const busySensitive = source === 'proactive' || source === 'autonomy';
    const blocking = suppression(stamp, { includeBusy: busySensitive });
    if (blocking) {
      audit(name, blocking.code);
      return { ok: false, action: name, remaining: remaining(stamp), code: blocking.code, error: '现在不适合让 ta 出声', hint: blocking.hint };
    }
    if (['come', 'back', 'stand', 'follow', 'pose', 'expression', 'selfie'].includes(name) && !petRunning()) {
      return offlineResult(name);
    }
    const cooldown = cooldownFor(name);
    if (cooldown > 0) {
      const cooling = cooldownBlocking(name, stamp);
      if (cooling) { audit(name, cooling.code); return cooling; }
    }

    // 只有 say/act/look 占 12 次/小时的说话额度；移动/表演/表情/自拍只走冷却。
    if (name === 'say' || name === 'act' || name === 'look') {
      rateHits = hourlyHits(rateHits, stamp);
      if (rateHits.length >= PET_RATE.perHour) {
        audit(name, 'PET_RATE_LIMIT');
        return { ok: false, action: name, remaining: 0, code: 'PET_RATE_LIMIT', error: `一小时最多 ${PET_RATE.perHour} 次，已经用完了`, hint: '等一会儿再说；值得说的话 ta 会自己开口' };
      }
      rateHits.push(stamp);
    }

    let sent = null;
    if (name === 'say') {
      sent = enqueue('say', { text: clipChars(text, 120) });
    } else if (name === 'act') {
      const secs = clampInt(seconds, 3, 1, 15);
      sent = enqueue('act', { motion: String(motion).toLowerCase(), seconds: secs, source });
    } else if (name === 'look') {
      sent = enqueue('look', { seconds: 5, text: picker.pick('peek', { name: stateName(), at: stamp }) });
    } else if (MOVE_ACTIONS.includes(name)) {
      const secs = name === 'follow' ? clampInt(seconds, 30, 5, 120) : 0;
      sent = enqueue('move', { to: name, seconds: secs, source });
    } else if (name === 'pose') {
      const motionText = String(motion).trim().toLowerCase();
      const chainId = chainCore.chainIdFromMotion(motionText);
      if (chainId) {
        // P71-S4 R16：动作链（pose motion=chain:<id>）→ 专用 chain 指令；主进程按当前形态/动作可用性执行。
        sent = enqueue('chain', { chain: chainId, source });
      } else {
        const secs = clampInt(seconds, 3, 1, 15);
        sent = enqueue('pose', { motion: motionText, seconds: secs, source });
      }
    } else if (name === 'expression') {
      const secs = clampInt(seconds, 4, 2, 15);
      const canonical = expressionInfo?.canonical || expressionCatalog.normalizeExpressionId(expression);
      sent = enqueue('expression', {
        expression: canonical, seconds: secs, source,
        ...(expressionInfo?.fx ? { fx: expressionInfo.fx } : {}),
      });
    } else if (name === 'selfie') {
      sent = enqueue('selfie', { seconds: 15, source });
    }
    if (cooldown > 0) cooldowns.set(name, stamp + cooldown);
    audit(name, 'ok');
    if (!internal) pluginLog(`[pet-brain] home_pet ${name}（${source}），本小时剩余 ${remaining(stamp)} 次`);
    const canonicalExpression = name === 'expression'
      ? (expressionInfo?.canonical || expressionCatalog.normalizeExpressionId(expression)) : '';
    return {
      ok: true,
      action: name,
      remaining: remaining(stamp),
      ...actionMeta(name, backend, expressionInfo),
      ...(sent ? { directive: sent } : {}),
      ...(name === 'expression' ? {
        expression: canonicalExpression,
        ...(expressionInfo?.fx ? { fx: expressionInfo.fx } : {}),
      } : {}),
    };
  }

  function say(opts = {}) {
    return homePet({ ...opts, action: 'say' });
  }

  function act(opts = {}) {
    return homePet({ ...opts, action: 'act' });
  }

  /**
   * P71-S5：请桌宠切形态（pro / flash / whale / human）。主循环/S7 自主生活/S9 任务可直接调用，
   * 走同一条 directive 通道（不新增 home_pet 工具动作，不改工具 schema）。
   */
  function requestForm(form, opts = {}) {
    const want = String(form || '').trim().toLowerCase();
    if (!['pro', 'flash', 'whale', 'human'].includes(want)) {
      return { ok: false, code: 'PET_FORM_UNKNOWN', error: '未知形态', hint: 'form 只能是 pro / flash / whale / human' };
    }
    if (!petRunning()) return offlineResult('form');
    const sent = enqueue('form', { form: want, reason: String(opts.reason || opts.source || 'api').slice(0, 32), source: String(opts.source || 'api').slice(0, 24) });
    audit('form', 'ok');
    return { ok: true, action: 'form', form: want, directive: sent };
  }

  /**
   * P72-S2：动作图运行时控制（页面/宿主 API /pet-api/motion 与 /pet/motion 用）：
   *   auto（会话内开自动调度，仍受 autonomy 与全部闸门）、auto-follow（回跟随设置）、interrupt（硬打断回安全姿势）、
   *   resume（续播被硬打断的路线）、pause / resume-pause（冻结计时）、context（只读条件标签，最多 12 个）。
   * 姿势/路线的请求仍走 homePet({action:'pose', motion:'pose:<id>'|'route:<id>'|'chain:<旧别名>'})（同一安静/冷却/闸门）。
   */
  function requestMotion(op = '', opts = {}) {
    const name = String(op || '').trim().toLowerCase();
    const allowed = ['auto', 'auto-follow', 'interrupt', 'resume', 'pause', 'resume-pause', 'context'];
    if (!allowed.includes(name)) {
      return { ok: false, code: 'PET_MOTION_BAD_OP', error: `未知动作图操作：${name || '（空）'}`, hint: allowed.join('/') };
    }
    if (!petRunning()) return offlineResult('motion');
    const o = opts && typeof opts === 'object' ? opts : {};
    const payload = { op: name, source: String(o.source || 'api').slice(0, 24) };
    if (name === 'auto') payload.value = !(o.value === false || o.value === 'off' || o.value === 0 || o.value === '0');
    if (name === 'interrupt') payload.reason = String(o.reason || 'override').replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'override';
    if (name === 'pause') payload.reason = String(o.reason || 'host-pause').replace(/[^a-z0-9-]/gi, '').slice(0, 24) || 'host-pause';
    if (name === 'context') payload.tags = Array.isArray(o.tags) ? o.tags : [];
    const sent = enqueue('motion', payload);
    audit('motion', 'ok');
    return { ok: true, action: 'motion', op: name, directive: sent };
  }

  /**
   * P71-S5：二维飞行/悬浮（pro/flash 都可用；目标可给 {x,y}（屏幕 DIP 内容区左上角）或 {anchor}）。
   * 供 S7 自主生活 / S9 任务用；失败会由桌宠 ack 回 code/reason。
   */
  function requestFly(target = {}, opts = {}) {
    const src = target && typeof target === 'object' ? target : {};
    const to = src.to && typeof src.to === 'object' ? src.to : null;
    const hasXY = Number.isFinite(Number(src.x)) && Number.isFinite(Number(src.y));
    if (!hasXY && !to) {
      return { ok: false, code: 'PET_FLY_TARGET', error: '飞行需要目标', hint: '传 {x,y} 或 {anchor:"desk-left-corner"}' };
    }
    if (!petRunning()) return offlineResult('fly');
    const sent = enqueue('fly', {
      ...(hasXY ? { x: Number(src.x), y: Number(src.y) } : {}),
      ...(to ? { to } : {}),
      durationMs: Number(opts.durationMs || src.durationMs) > 0 ? Number(opts.durationMs || src.durationMs) : 0,
      speedPxS: Number(opts.speedPxS || src.speedPxS) > 0 ? Number(opts.speedPxS || src.speedPxS) : 0,
      action: String(opts.action || src.action || 'fly').toLowerCase(),
      source: String(opts.source || 'api').slice(0, 24),
    });
    return { ok: true, action: 'fly', directive: sent };
  }

  function stateName() {
    return String(lastState?.character?.name || '我');
  }

  /** 桌宠每次轮询 /state 时调用：取走一条指令（ack 前会重复下发，幂等）。 */
  function pendingDirective() {
    if (!directive) return null;
    if (clock() - directive.at > DIRECTIVE_TTL_MS) { directive = null; return null; }
    return { ...directive };
  }

  function ackDirective(id, result = {}) {
    const value = Number(id);
    if (directive && Number(directive.id) === value) {
      lastAck = {
        id: value,
        kind: String(directive.kind || '').slice(0, 24),
        ok: result?.ok !== false,
        code: String(result?.code || '').slice(0, 40),
        reason: String(result?.reason || '').slice(0, 40),
        // P71-S5：回执带形态（pro/flash/whale），页面/主循环能看到她现在是哪副身体。
        form: ['pro', 'flash', 'whale'].includes(String(result?.form)) ? String(result.form) : '',
        at: clock(),
      };
      if (lastAck.ok === false) audit('directive', lastAck.code || 'failed');
      // P71-S7：生活动作以 ack 成功为准；离开期间做过的动作才进“回来再讲”的摘要（仅内存）。
      if (pendingLife && Number(pendingLife.directiveId) === value) {
        if (lastAck.ok) {
          life.lastAckedAt = clock();
          life.lastDone = { key: pendingLife.key, label: pendingLife.label, at: life.lastAckedAt };
          if (pendingLife.away === true) {
            life.awayActions.push({ key: pendingLife.key, what: pendingLife.what, at: life.lastAckedAt });
            if (life.awayActions.length > 8) life.awayActions = life.awayActions.slice(-8);
          }
        } else {
          life.lastSkip = lastAck.code || 'ack-failed';
        }
        pendingLife = null;
      }
      directive = null;
      return { ok: true };
    }
    return { ok: false, code: 'PET_DIRECTIVE_UNKNOWN' };
  }

  /** `home_pet status` 的正文：状态/位置/额度/桌面摘要（永不回标题原文）。 */
  function statusText(stamp = clock()) {
    const s = settings();
    const rt = (() => { try { return petRuntime?.status?.() || null; } catch { return null; } })();
    const st = lastState || {};
    const lines = [];
    lines.push(`状态：${st.phase || internalState.phase || 'idle'} · ${st.mood || 'calm'} · ${st.quiet ? '安静时段' : '可说话'} · ${st.allowed === true ? '允许开口' : '现在不开口'}`);
    // P71-S6：现有 inner-state 的只读映射（不输出数值/趋势；数值只在角色自己那里）。
    if (innerEffective.available === true) {
      const bandText = ['happiness', 'anger', 'sadness', 'fear']
        .filter((key) => innerEffective.labels?.[key])
        .map((key) => `${({ happiness: '快乐', anger: '愤怒', sadness: '悲伤', fear: '恐惧' })[key]} ${innerEffective.labels[key]}`)
        .join(' · ');
      lines.push(`内心：${INNER_MOOD_LABELS[innerEffective.mood] || innerEffective.mood}${bandText ? `（${bandText}）` : ''}${innerEffective.talkBias === 'less' ? ' · 少主动搭话' : ''}；只读，数值只由角色自己更新`);
    } else {
      lines.push('内心：还没读到（用平静兜底；数值只由角色自己更新）');
    }
    if (rt) {
      const pos = rt.position && Number.isFinite(Number(rt.position.x)) ? ` · 位置 ${Math.round(Number(rt.position.x))},${Math.round(Number(rt.position.y))}` : '';
      lines.push(`ta：${rt.running ? '运行中' : '没在运行'} · ${petBackend()}${pos}`);
    }
    // P71-S5：当前形态/大小（来自桌宠脱敏诊断；读不到就不写）。
    try {
      const mr = getPetApi()?.menuReport?.() || null;
      if (mr && ['pro', 'flash', 'whale'].includes(String(mr.form))) {
        const pct = Math.round((Number(mr.formSize) || 0) * 100);
        lines.push(`形态：${mr.form}${pct > 0 ? ` · 大小 ${pct}%` : ''}${mr.formFlashAvailable === false ? ' · flash 不可用' : ''}`);
      }
    } catch { /* 诊断不可用不影响状态正文 */ }
    lines.push(`说话额度：本小时 ${hourlyHits(rateHits, stamp).length}/${PET_RATE.perHour}（剩 ${remaining(stamp)}）；移动/表情/自拍不占说话额度，移动 30 秒一次`);
    const brief = desktopBrief ? publicDesktopBrief(desktopBrief, { showTitle: false }) : null;
    if (brief && brief.ok === true) {
      const appLine = Array.isArray(brief.lines) && brief.lines.length ? brief.lines[0] : '';
      lines.push(`桌面：${appLine || brief.app || '已读到（只看应用名，不读内容）'}`);
    } else {
      lines.push('桌面：还没读到（只看应用名/进程，不读内容/标题）');
    }
    const dayPart = classifyDayPart(stamp);
    const dayText = dayPart === 'morning' ? '早上' : dayPart === 'late' ? '深夜（轻声）' : dayPart === 'evening' ? '晚上' : '白天';
    const activeMinutes = autonomy.activeSince ? Math.max(0, Math.round((stamp - autonomy.activeSince) / 60000)) : 0;
    lines.push(`时间感：${dayText}${activeMinutes >= 1 ? ` · 已连续用电脑 ${activeMinutes} 分钟` : ''}${autonomy.lastSitAt && activeMinutes >= 50 ? '（已提醒久坐）' : ''}`);
    lines.push(`自主：主动开口${s.talk?.proactive === true ? '开' : '关'} · 本小时 ${proactiveHits.filter((at) => stamp - at < PROACTIVE_RATE.windowMs).length}/${PROACTIVE_RATE.perHour}${proactiveSkipped ? ` · 当前跳过：${proactiveSkipped}` : ''}${autonomy.lastReason ? ` · 最近一次：${autonomy.lastReason}` : ''}`);
    // P71-S7：看窗口好奇/自主生活（只状态与次数；标题/正文从不进状态正文）。
    lines.push(`桌面自主：看窗口好奇${s.autonomy?.curious !== false ? '开' : '关'}（${curiosity.phase}）· 自己找事${s.autonomy?.life !== false ? '开' : '关'}（${lifePhase()}${life.lastAction ? ` · 最近：${life.lastAction}` : ''}）${life.lastSkip ? ` · 当前跳过：${life.lastSkip}` : ''}`);
    const interactionStats = interactionBatcher.stats();
    lines.push(`互动事件：待汇总 ${interactionStats.pendingCount} 次 · 已投递 ${interactionStats.delivered} 批${lastInteractionAt ? ` · 最近互动 ${new Date(lastInteractionAt).toLocaleTimeString('zh-CN', { hour12: false })}` : ''}（只进主循环收件箱，不直接改内心）`);
    // P71-S9：电脑权限与任务态（只状态/步数/≤120 字摘要；不读桌面/不调模型）。
    try {
      const cv = computerViewNow(stamp);
      if (cv) {
        const t = cv.task && typeof cv.task === 'object' ? cv.task : null;
        const leaseText = cv.active === true
          ? `已授权（剩余 ${formatCountdown(Number(cv.remainingMs) || 0)}，本授权已用 ${Number(cv.stepsUsed) || 0}/${Number(cv.maxSteps) || 0} 步）`
          : '未授权';
        let taskText = '';
        if (t && String(t.state || '') !== 'idle') {
          const prog = computerTaskProgressText(t);
          taskText = ` · 电脑任务：${computerTaskStateLabel(t.state)}${prog ? `（${prog}）` : ''}${t.summary ? `：${clipChars(t.summary, 120)}` : ''}${t.code ? `（${t.code}）` : ''}`;
        }
        lines.push(`电脑：${leaseText}${taskText}`);
      }
    } catch { /* 电脑服务不可用不影响状态正文 */ }
    if (lastAck) lines.push(`最近指令：${lastAck.kind} ${lastAck.ok ? '已执行' : `失败（${lastAck.code || lastAck.reason || '未知'}）`}`);
    return lines.join('\n');
  }

  /** 主人点她/在气泡发消息：短时间 asking，让动作/表情跟手。 */
  function noteAsking(source = 'click') {
    askingAt = clock();
    lastUserSignalAt = askingAt;
    lastEvent = { kind: 'asking', at: askingAt, source: String(source).slice(0, 16) };
    return { ok: true, at: askingAt };
  }

  /**
   * P71-S6/R24：桌宠互动（摸/戳/拽尾/抱抱/连点/滚轮…）→ 最小事件 + 批处理，稍后只进 console-inbox。
   * 不读 payload 正文、不写 inner-state.json；主循环自己决定要不要用 home_inner_state 更新数值。
   */
  function noteInteraction(action, _payload = {}) {
    const stamp = clock();
    const kind = normalizeInteractionAction(action);
    if (!kind) {
      return { ok: false, code: 'PET_INTERACTION_UNKNOWN', action: String(action || '').slice(0, 24), interaction: false };
    }
    askingAt = stamp;
    lastUserSignalAt = stamp;
    lastEvent = { kind: 'asking', at: stamp, source: kind };
    const role = roleInfoSafe();
    const queued = interactionBatcher.note(kind, { characterId: role.id, at: stamp });
    lastInteractionAt = stamp;
    return {
      ok: true,
      interaction: true,
      action: kind,
      queued: queued.ok === true,
      at: stamp,
      pending: interactionBatcher.pendingCount(),
    };
  }

  /** 主循环是否在跑（不在跑时互动事件留在内存里等，不往收件箱堆）。 */
  function mainRunningNow() {
    try {
      const main = getSupervisor()?.mainStatus?.() || getSupervisor()?.status?.()?.main || {};
      return main.running === true;
    } catch {
      return false;
    }
  }

  /** 汇总一批互动事件投进现有控制台收件箱（主循环 wait 时取走；不直接唤醒/不写内心）。 */
  function maybeFlushInteraction(stamp) {
    if (interactionBatcher.pendingCount() === 0) return false;
    const role = roleInfoSafe();
    if (!role.dir || !role.id) return false;
    const proposal = interactionBatcher.due({
      characterId: role.id,
      at: stamp,
      canDeliver: mainRunningNow() === true,
    });
    if (!proposal) return false;
    const appended = appendConsoleMessage(role.dir, {
      id: proposal.id,
      at: new Date(stamp).toISOString(),
      text: proposal.text,
      origin: 'system',
    }, { now: stamp });
    if (appended && appended.ok === true) {
      interactionBatcher.commit(proposal);
      autonomy.lastInteractionFlushAt = stamp;
      audit('interaction', 'queued');
      return true;
    }
    interactionBatcher.fail(proposal);
    pluginLog(`[pet-brain] 互动事件投递失败（${String(appended?.code || 'CONSOLE_INBOX').slice(0, 32)}），稍后重试`);
    return false;
  }

  /**
   * P71-S9/R36：经现有通道把消息送到主循环（console-inbox 已在调用方写入 + supervisor.deliverConsole 叫醒/排队）。
   * 不新建会话/通道/模型；steer/queue 成功时把收件箱条目标记已消费，避免 wait 再取一次（不重复执行）。
   */
  async function deliverToMain(block, inboxId, role) {
    const sup = (() => { try { return getSupervisor(); } catch { return null; } })();
    if (mainRunningNow() !== true || typeof sup?.deliverConsole !== 'function') {
      return { mode: 'queued', deferred: true, mainOff: true };
    }
    try {
      const delivery = await sup.deliverConsole(block, { inboxId, characterId: role.id, origin: 'system' });
      if (delivery?.ok === true) {
        const mode = String(delivery.mode || 'queued');
        if (mode === 'steer' || mode === 'queue') {
          try { markConsoleConsumed(role.dir, inboxId, { now: clock() }); } catch {}
        }
        return { mode, ...(delivery.deferred === true ? { deferred: true } : {}) };
      }
      return { mode: 'queued', deferred: true, code: String(delivery?.code || 'CONSOLE_SEND').slice(0, 40) };
    } catch {
      return { mode: 'queued', deferred: true };
    }
  }

  /**
   * P71-S9/R36 桌宠气泡入口：识别任务型输入（显式前缀/保守自然语言）→ 宿主电脑服务建任务（须租约有效）
   * → 写现有 console-inbox → 经 supervisor.deliverConsole 叫醒/排队。普通闲聊不走这里（仍 pet-chat）。
   * 不调模型、不新建对话/额度；重复提交由任务服务去重；主循环没运行就留在收件箱等它醒来。
   * P71-S10：`source='mobile'` 复用同一路径（手机 `pet.task` → 这里），任务来源/消息块标注「手机」。
   */
  async function dispatchComputerTask({ text = '', source = 'pet_bubble', clientId = '' } = {}) {
    const parsed = parseComputerTaskCommand(text);
    if (!parsed.isTask) {
      return { ok: false, code: 'PET_COMPUTER_NOT_TASK', error: '这不是电脑任务', hint: '普通聊天仍直接发；电脑任务用「电脑任务：…」或「/电脑 …」' };
    }
    if (parsed.error) return { ok: false, ...parsed.error, kind: 'computer-task' };
    const svc = getPetApi()?.computer || null;
    if (!svc?.requestTask) {
      return { ok: false, code: 'PET_COMPUTER_NOT_READY', error: '电脑权限服务未就绪', hint: '重启 DSH 后再试', kind: 'computer-task' };
    }
    // P71-S10：手机「派任务」也走这里（source='mobile'）；只认已知来源，其余回落桌宠气泡。
    const taskSource = ['pet_bubble', 'mobile', 'page', 'console', 'qq'].includes(String(source ?? '')) ? String(source) : 'pet_bubble';
    const stamp = clock();
    const requested = svc.requestTask({ text: parsed.task, source: taskSource, clientId: String(clientId || '').slice(0, 64), now: stamp });
    if (requested?.ok !== true) {
      return {
        ok: false,
        code: String(requested?.code || 'PET_COMPUTER_TASK_REJECTED').slice(0, 48),
        error: String(requested?.error || '电脑任务没接住').slice(0, 200),
        hint: String(requested?.hint || '').slice(0, 200),
        kind: 'computer-task',
      };
    }
    if (requested.duplicate === true) {
      return {
        ok: true, duplicate: true, kind: 'computer-task', taskId: String(requested.taskId || ''),
        task: requested.task || null, delivery: { mode: 'duplicate' },
        receipt: computerTaskReceiptText({ taskId: requested.taskId, duplicate: true }),
      };
    }
    const role = roleInfoSafe();
    if (!role.dir || !role.id) {
      try { svc.failTask?.({ code: 'PET_COMPUTER_TASK_DELIVERY', reason: 'delivery_failed' }); } catch {}
      return { ok: false, code: 'PET_COMPUTER_NO_CHARACTER', error: '还没有当前角色，电脑任务没地方放', hint: '先在「角色卡」页确认当前角色', kind: 'computer-task' };
    }
    const block = buildComputerTaskBlock({ taskId: requested.taskId, task: parsed.task, source: taskSource });
    const inboxId = `ct-${String(requested.taskId || '').slice(0, 40)}`.slice(0, 80);
    const appended = appendConsoleMessage(role.dir, { id: inboxId, at: new Date(stamp).toISOString(), text: block, origin: 'system' }, { now: stamp });
    if (!appended || appended.ok !== true) {
      try { svc.failTask?.({ code: 'PET_COMPUTER_TASK_DELIVERY', reason: 'delivery_failed', now: stamp }); } catch {}
      return {
        ok: false, code: 'PET_COMPUTER_TASK_DELIVERY', error: '电脑任务没送进主循环收件箱',
        hint: String(appended?.hint || '检查角色目录是否可写；任务没有开始').slice(0, 160), kind: 'computer-task',
      };
    }
    const delivery = await deliverToMain(block, inboxId, role);
    const receipt = computerTaskReceiptText({ taskId: requested.taskId, delivery });
    try { audit('computer-task', 'queued'); } catch {}
    let task = requested.task || null;
    try { task = svc.status?.().task || task; } catch {}
    return { ok: true, kind: 'computer-task', taskId: String(requested.taskId || ''), task, delivery, receipt };
  }

  /** P71-S9：主人点「继续」→ 经现有收件箱给主循环一条继续提示（同一任务；不是新任务/不重新派发）。 */
  async function noteTaskResumed(taskInfo = {}) {
    const role = roleInfoSafe();
    const id = String(taskInfo.taskId || taskInfo.id || '').slice(0, 48);
    if (!role.dir || !role.id || !id) return { ok: false, code: 'PET_COMPUTER_NO_CHARACTER' };
    const stamp = clock();
    const block = buildComputerTaskResumeBlock({ taskId: id, source: String(taskInfo.source || 'pet_bubble') });
    const inboxId = `ct-${id}-r${stamp.toString(36)}`.slice(0, 80);
    const appended = appendConsoleMessage(role.dir, { id: inboxId, at: new Date(stamp).toISOString(), text: block, origin: 'system' }, { now: stamp });
    if (!appended || appended.ok !== true) return { ok: false, code: 'PET_COMPUTER_TASK_DELIVERY' };
    const delivery = await deliverToMain(block, inboxId, role);
    try { audit('computer-task', 'resumed'); } catch {}
    return { ok: true, delivery };
  }

  /** 页面调试/新文件观察：触发一次 peek（桌面文件事件不带文件名进状态）。 */
  function triggerPeek(source = 'file') {
    const stamp = clock();
    peekAt = stamp;
    peekLine = picker.pick('peek', { name: stateName(), at: stamp });
    lastEvent = { kind: 'peek', at: stamp, source: String(source).slice(0, 16) };
    return { ok: true, at: stamp };
  }

  function buildState() {
    const stamp = clock();
    const s = settings();
    const sup = (() => { try { return getSupervisor()?.status?.() || null; } catch { return null; } })();
    const main = (() => { try { return getSupervisor()?.mainStatus?.() || sup?.main || null; } catch { return sup?.main || null; } })();
    let desktop = null;
    try { desktop = petDesktop?.stateForPage?.() || null; } catch {}
    const events = (() => { try { return gateEvents?.snapshot?.()?.events || []; } catch { return []; } })();
    internalState = computePetState({
      supervisorStatus: sup,
      mainStatus: main,
      gateEvents: events,
      desktop,
      settings: s,
      // P71-S6：现有 inner-state 的只读派生（心情/表情/开口倾向；无数据=平静）。
      inner: innerEffective,
      // P71-S7：桌面自主的紧凑相位（好奇/生活；只名字）。
      autonomy: { curious: curiosity.phase, life: lifePhase() },
      now: stamp,
      previous: internalState,
      askingAt,
      peekAt,
    });
    lastState = publicPetState(internalState);
    if (peekAt && stamp - peekAt > STATE_TIMINGS.peekMs) { peekAt = 0; peekLine = ''; }
    return lastState;
  }

  function emitState(state) {
    try {
      const petApi = getPetApi();
      petApi?.setPhase?.(state.phase, 'supervisor');
      petApi?.setPetState?.(state);
    } catch {}
    try { petChat?.emit?.({ type: 'pet-state' }); } catch {}
  }

  function maybeWatchFiles(stamp) {
    const s = settings();
    const config = normalizeFileWatch(s.desktopFile || FILE_WATCH_DEFAULTS);
    if (!config.enabled) {
      if (fileTimerOn) { watcher.stop(); fileTimerOn = false; pluginLog('[pet-brain] 桌面新文件观察已停'); }
      return;
    }
    if (!fileDir) {
      if (!fileTimerOn) pluginLog('[pet-brain] 没找到桌面目录，新文件观察跳过');
      return;
    }
    if (!fileTimerOn) {
      const started = watcher.start({
        pollMs: config.pollMs,
        onEvent: (events) => {
          // 只记“有几个”，绝不记文件名。
          const count = Array.isArray(events) ? events.length : 0;
          if (!count) return;
          triggerPeek('file');
          pluginLog(`[pet-brain] 桌面有新文件（${count} 个），触发 peek`);
        },
      });
      fileTimerOn = started?.ok === true;
      if (fileTimerOn) pluginLog('[pet-brain] 桌面新文件观察已开（只看一级文件名/大小/时间）');
    }
  }

  /**
   * 主动开口/主动关心的硬闸门：开关、相位、安静/全屏/专注/工作/忙、离开、心情、≤3 次/小时、≥20 分钟。
   * P71-S6：care=true 的健康关心不受「烦躁少搭话」抑制；离开（键鼠空闲 ≥5 分钟）一律不主动。
   */
  function proactiveGate(stamp, options = {}) {
    const s = settings();
    const care = options.care === true;
    if (s.talk?.proactive !== true) return { code: 'off' };
    // P71-S9：电脑权限有效/电脑任务进行中 → 主动闲聊、主动关心、记得你们的事全部让位。
    if (computerBusyNow(stamp)) return { code: 'computer-task' };
    if (!['idle', 'waiting', 'done'].includes(internalState.phase)) return { code: 'phase' };
    if (internalState.allowed !== true) return { code: 'quiet' };
    if (autonomy.lastIdleMs !== null && autonomy.lastIdleMs >= AUTONOMY_DEFAULTS.activeGapMs) return { code: 'away' };
    // P71-S7：她正好奇/装睡、生活动作还没回执/刚开始 → 先不叠一句（健康关心也等这几秒/这一分钟）；
    // 刚自己找过事 → 普通主动开口 10 分钟内让位（健康关心不受这条限制）。
    if (curiosity.phase === 'curious' || curiosity.phase === 'sleeping') return { code: 'curious' };
    if (pendingLife || (life.lastAt && stamp - life.lastAt < 15000)) return { code: 'life-active' };
    const ls = lifeSettings(s);
    if (!care && life.lastAt && stamp - life.lastAt < ls.speechMinGapMs) return { code: 'life' };
    if (!care && innerEffective.available === true && innerEffective.talkBias === 'less') return { code: 'mood' };
    proactiveHits = proactiveHits.filter((at) => stamp - at < PROACTIVE_RATE.windowMs);
    if (proactiveHits.length >= PROACTIVE_RATE.perHour) return { code: 'limit' };
    if (lastProactiveAt && stamp - lastProactiveAt < PROACTIVE_RATE.minGapMs) return { code: 'gap' };
    return null;
  }

  /** 自主/主动共用：真走 home_pet say，成功才记额度与间隔。 */
  function speakProactive(text, reason, source = 'proactive') {
    const stamp = clock();
    const line = clipChars(text, 120);
    if (!line) return false;
    const result = homePet({ action: 'say', text: line, source, internal: true });
    if (result.ok) {
      proactiveHits.push(stamp);
      lastProactiveAt = stamp;
      proactiveLines += 1;
      proactiveSkipped = '';
      autonomy.lastReason = String(reason || '').slice(0, 24);
      return true;
    }
    proactiveSkipped = result.code || 'rejected';
    return false;
  }

  /**
   * P71-S6：下一次「健康关心」（久坐/护眼/喝水）大概什么时候到。
   * 主动闲聊在关心前 <20 分钟内让位，避免把 3 次/小时的额度先占满导致关心永远轮不到。
   */
  function nextCareDueAt(stamp) {
    const s = settings();
    const cfg = autonomySettings(s);
    const cc = companionSettings(s);
    if (!cfg.enabled) return Infinity;
    const since = autonomy.activeSince;
    if (!since) return Infinity;
    let next = Infinity;
    const add = (threshold, lastAt, repeat) => {
      let at = since + threshold;
      if (lastAt && at < lastAt + repeat) at = lastAt + repeat;
      if (at < next) next = at;
    };
    if (cfg.sitReminder) add(AUTONOMY_DEFAULTS.sitAfterMs, autonomy.lastSitAt, AUTONOMY_DEFAULTS.sitRepeatMs);
    if (cfg.eyeReminder) add(cc.eyeAfterMs, autonomy.lastEyeAt, cc.careRepeatMs);
    if (cfg.drinkReminder) add(cc.drinkAfterMs, autonomy.lastDrinkAt, cc.careRepeatMs);
    return next;
  }

  function maybeProactive(stamp) {
    const gate = proactiveGate(stamp);
    if (gate) { proactiveSkipped = gate.code; return; }
    if (nextCareDueAt(stamp) - stamp < PROACTIVE_RATE.minGapMs) {
      // 给马上要到点的健康关心留额度（P71-S6）。
      proactiveSkipped = 'care-soon';
      return;
    }
    const text = picker.pick(internalState.phase, { name: stateName(), at: stamp });
    if (!text) return;
    speakProactive(text, `proactive:${internalState.phase}`, 'proactive');
  }

  /**
   * P71-S6/R23：按内心心情自动换一次表情（只读映射，不新增表情系统；用现有 expression 指令通道）。
   * 只在空闲/等待/完成且不忙时；指令队列有货时不覆盖；同一心情至少隔 10 分钟。
   */
  function maybeMoodExpression(stamp) {
    if (innerEffective.available !== true) return false;
    const expression = String(innerEffective.expression || '');
    if (!expression) return false;
    if (!['idle', 'waiting', 'done'].includes(internalState.phase)) return false;
    if (internalState.allowed !== true) return false;
    if (directive) return false; // 说话/移动/形态等指令优先，不覆盖
    // P71-S7：她正看窗口好奇/装睡，或自主生活指令还没回执 → 不拿心情表情盖掉。
    if (curiosity.phase === 'curious' || curiosity.phase === 'sleeping') return false;
    if (pendingLife) return false;
    // P71-S9：电脑权限/任务进行中不拿心情表情去抢形态/指令。
    if (computerBusyNow(stamp)) return false;
    const cc = companionSettings(settings());
    const key = `${innerEffective.mood}|${expression}`;
    if (key === lastMoodExpressionKey) return false;
    if (key === lastMoodExpressionFailedKey
      && stamp - lastMoodExpressionFailedAt < cc.moodExpressionRetryMs) return false;
    if (lastMoodExpressionAt && stamp - lastMoodExpressionAt < cc.moodExpressionMinGapMs) return false;
    lastMoodExpressionAt = stamp;
    const result = homePet({
      action: 'expression',
      expression,
      seconds: COMPANION_DEFAULTS.moodExpressionSeconds,
      source: 'inner',
      internal: true,
    });
    if (result?.ok === true) {
      lastMoodExpressionKey = key;
      lastMoodExpressionFailedKey = '';
      return true;
    }
    // 不支持/冷却/被闸门挡住：记下这次失败，30 分钟后再试；不每 2 秒刷审计。
    lastMoodExpressionFailedKey = key;
    lastMoodExpressionFailedAt = stamp;
    return false;
  }

  /**
   * P71-S6/R25：记得你们的事——只在合适时机、只引用真实候选（pet-chat 历史 / key=pet 四层记忆），
   * 无候选不编造；先过主动开口闸门与 3 小时/每天 2 次冷却。
   */
  function maybeRemember(stamp) {
    const s = settings();
    const cfg = autonomySettings(s);
    const cc = companionSettings(s);
    if (!cfg.enabled || !cfg.rememberMoments) return false;
    const day = localDayKey(stamp);
    if (lastRememberDay !== day) {
      lastRememberDay = day;
      rememberCountToday = 0;
      autonomy.rememberDay = day;
      autonomy.rememberCount = 0;
    }
    if (autonomy.lastRememberAt && stamp - autonomy.lastRememberAt < cc.rememberMinGapMs) return false;
    if (rememberCountToday >= cc.rememberMaxPerDay) return false;
    const gate = proactiveGate(stamp);
    if (gate) { proactiveSkipped = gate.code; return false; }
    // 触发：久未互动 / 情绪低落 / 约定临近（三个都没有就不提）。
    let lastContactAt = lastInteractionAt;
    try {
      const st = petChat?.status?.() || {};
      lastContactAt = Math.max(
        lastContactAt,
        Number(st?.chat?.lastUserAt) || 0,
        Number(st?.chat?.lastAssistantAt) || 0,
      );
    } catch {}
    const idleMs = lastContactAt > 0 ? stamp - lastContactAt : Infinity;
    // 「按心情表现」关掉时，不拿心情当翻旧事的由头（约定临近/久未互动仍可用）。
    const lowMood = cfg.innerMood !== false && innerEffective.available === true && innerEffective.flags?.lowMood === true;
    const planSoon = innerEffective.available === true && innerEffective.planDueSoon === true;
    if (!planSoon && !lowMood && idleMs < cc.rememberIdleMs) return false;
    let candidates = [];
    try { candidates = petChat?.memoryCandidates?.({ limit: 16, now: stamp }) || []; } catch { candidates = []; }
    const chosen = pickMemoryCandidate(candidates, {
      mentioned: rememberMentioned,
      now: stamp,
      maxChars: COMPANION_DEFAULTS.rememberExcerptChars,
    });
    if (!chosen) return false;
    const text = picker.pick('autonomy.remember', { name: stateName(), at: stamp, memory: chosen.text });
    if (!text) return false;
    if (!speakProactive(text, 'remember', 'autonomy')) return false;
    rememberMentioned.add(chosen.id);
    if (rememberMentioned.size > 50) rememberMentioned = new Set([...rememberMentioned].slice(-40));
    autonomy.lastRememberAt = stamp;
    autonomy.rememberKind = chosen.kind;
    rememberCountToday += 1;
    autonomy.rememberCount = rememberCountToday;
    return true;
  }

  /**
   * P67-S4 自主规则（默认保守）：
   *  - 时间感：早上 6–10 打招呼一次/天；深夜不主动开口；久坐 50 分钟提醒一次（2 小时间隔）。
   *  - 桌面感：只按 desktopBrief 的应用名/进程分游戏/视频/工作/聊天；工作闭嘴，其它类别稳定 10 分钟才说一次。
   *  - 全部走 proactiveGate（≥20 分钟、≤3 次/小时、安静/全屏/专注/工作/忙闭嘴）。
   */
  function maybeAutonomy(stamp) {
    const s = settings();
    const cfg = autonomySettings(s);
    const cc = companionSettings(s);
    const dayPart = classifyDayPart(stamp);
    autonomy.dayPart = dayPart;
    autonomy.late = dayPart === 'late';
    // 键鼠空闲：桌宠 5–10 秒上报一次 idleMs；<1 分钟算在用，≥5 分钟算离开。
    let idleMs = null;
    try {
      const report = getPetApi()?.menuReport?.();
      const value = Number(report?.idleMs);
      if (Number.isFinite(value) && value >= 0) idleMs = value;
    } catch {}
    if (idleMs !== null) {
      autonomy.lastIdleMs = idleMs;
      if (idleMs < 60 * 1000) {
        if (!autonomy.activeSince) autonomy.activeSince = stamp;
      } else if (idleMs >= AUTONOMY_DEFAULTS.activeGapMs) {
        autonomy.activeSince = 0;
      }
    }
    if (!cfg.desktopSensing) {
      autonomy.category = '';
      autonomy.categorySince = 0;
    } else {
      let category = 'unknown';
      if (desktopBrief && desktopBrief.ok === true) {
        category = classifyDesktopApp(desktopBrief.app || desktopBrief.process || '', desktopBrief.process || '');
      }
      if (category !== autonomy.category) {
        autonomy.category = category;
        autonomy.categorySince = stamp;
      }
    }
    if (!cfg.enabled) return;
    // 早上打招呼：一天一次，走同一套主动额度/安静闸门。
    if (cfg.morningGreeting && dayPart === 'morning' && autonomy.morningDay !== localDayKey(stamp)) {
      if (!proactiveGate(stamp)) {
        const text = picker.pick('autonomy.morning', { name: stateName(), at: stamp });
        if (speakProactive(text, 'morning', 'autonomy')) {
          autonomy.morningDay = localDayKey(stamp);
          autonomy.morningAt = stamp;
        }
      }
    }
    const activeMs = autonomy.activeSince ? Math.max(0, stamp - autonomy.activeSince) : 0;
    // P71-S6：深夜催睡——安静时段开始前 60 分钟内（还没进安静时段）或安静时段关闭时的 23–6 点；一天一次。
    if (cfg.lateNightReminder) {
      const due = lateNightDue(s, stamp, { beforeMs: cc.lateNightBeforeMs });
      const day = localDayKey(stamp);
      if (due.due && autonomy.lateNightDay !== day) {
        if (!proactiveGate(stamp, { care: true })) {
          const text = picker.pick('autonomy.lateNight', { name: stateName(), at: stamp });
          if (speakProactive(text, 'lateNight', 'autonomy')) autonomy.lateNightDay = day;
        }
      }
    }
    // 久坐：连续用电脑 ≥50 分钟，2 小时内只提醒一次（P67 规则不变）。
    if (cfg.sitReminder && activeMs >= AUTONOMY_DEFAULTS.sitAfterMs
      && (!autonomy.lastSitAt || stamp - autonomy.lastSitAt >= AUTONOMY_DEFAULTS.sitRepeatMs)) {
      if (!proactiveGate(stamp, { care: true })) {
        const text = picker.pick('autonomy.sit', { name: stateName(), at: stamp });
        if (speakProactive(text, 'sit', 'autonomy')) autonomy.lastSitAt = stamp;
      }
    }
    // P71-S6：喝水（连续用电脑 ≥90 分钟）/ 护眼（≥60 分钟）；同类提醒 1 小时内不重复。
    if (cfg.drinkReminder && activeMs >= cc.drinkAfterMs
      && (!autonomy.lastDrinkAt || stamp - autonomy.lastDrinkAt >= cc.careRepeatMs)) {
      if (!proactiveGate(stamp, { care: true })) {
        const text = picker.pick('autonomy.drink', { name: stateName(), at: stamp });
        if (speakProactive(text, 'drink', 'autonomy')) autonomy.lastDrinkAt = stamp;
      }
    }
    if (cfg.eyeReminder && activeMs >= cc.eyeAfterMs
      && (!autonomy.lastEyeAt || stamp - autonomy.lastEyeAt >= cc.careRepeatMs)) {
      if (!proactiveGate(stamp, { care: true })) {
        const text = picker.pick('autonomy.eyes', { name: stateName(), at: stamp });
        if (speakProactive(text, 'eyes', 'autonomy')) autonomy.lastEyeAt = stamp;
      }
    }
    // 桌面感：只有游戏/视频/聊天会搭话；工作/专注/全屏闭嘴。稳定 10 分钟、同类别 45 分钟内不重复。
    const category = autonomy.category;
    if (cfg.desktopSensing && ['game', 'video', 'chat'].includes(category)
      && stamp - autonomy.categorySince >= AUTONOMY_DEFAULTS.categoryStableMs
      && (autonomy.categorySaid !== category || stamp - autonomy.categorySaidAt >= AUTONOMY_DEFAULTS.categoryRepeatMs)) {
      if (!proactiveGate(stamp)) {
        const text = picker.pick(`autonomy.${category}`, { name: stateName(), at: stamp });
        if (speakProactive(text, `desktop:${category}`, 'autonomy')) {
          autonomy.categorySaid = category;
          autonomy.categorySaidAt = stamp;
        }
      }
    }
    // P71-S6：记得你们的事（模板；只在有真实候选时；可关）。
    if (cfg.rememberMoments) maybeRemember(stamp);
  }

  /** P71-S7：桌宠侧信号/桌面视图（只读内存；失败回 null，不抛）。 */
  function desktopViewNow() {
    try { return petDesktop?.stateForPage?.() || null; } catch { return null; }
  }

  function reportNow() {
    try { return getPetApi()?.menuReport?.() || null; } catch { return null; }
  }

  /** P71-S9：电脑权限/任务快照（宿主服务；没接/读不到 = null）。500ms 短缓存，避免一轮 tick 重复读盘。 */
  function computerViewNow(stamp = clock()) {
    const at = Number(stamp) || 0;
    if (computerViewCache.at > 0 && Math.abs(at - computerViewCache.at) < 500) return computerViewCache.value;
    let value = null;
    try { value = getPetApi()?.computer?.status?.() || null; } catch { value = null; }
    computerViewCache = { at, value };
    return value;
  }

  /** P71-S9：电脑权限有效（含只授权还没派任务）或电脑任务进行中/暂停 → 自主行为让位。 */
  function computerBusyNow(stamp = clock()) {
    const view = computerViewNow(stamp);
    if (!view) return false;
    if (view.active === true) return true;
    return ['queued', 'running', 'waiting_confirm', 'paused'].includes(String(view.task?.state || ''));
  }

  function idleMsFromReport(report) {
    const value = Number(report?.idleMs);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }

  function supervisorNow() {
    try { return getSupervisor()?.status?.() || null; } catch { return null; }
  }

  /** P71-S7：自主生活的紧凑相位（active=指令等回执/刚执行；away=离开；idle=在家）。 */
  function lifePhase() {
    if (pendingLife) return 'active';
    return life.away ? 'away' : 'idle';
  }

  /**
   * P71-S7/R27：看窗口好奇 → 被发现 → 装睡 → 回待机。
   * 只看同一应用（进程名）稳定多久；标题从不进入状态/事件/日志；视觉只走现有
   * expression/pose 指令通道（source=autonomy），不调模型、不发工具、不写盘。
   */
  function maybeCuriosity(stamp) {
    const s = settings();
    const cfg = autonomySettings(s);
    const cc = curiositySettings(s);
    const ls = lifeSettings(s);
    const desktop = desktopViewNow();
    const report = reportNow();
    const app = String(desktop?.last?.app || '');
    const changedRaw = Date.parse(String(desktop?.last?.changedAt || '')) || 0;
    const changedAt = changedRaw > 0 && changedRaw <= stamp ? changedRaw : 0;
    const idleMs = idleMsFromReport(report);
    const away = idleMs !== null && idleMs >= ls.awayMs;
    const phase = String(internalState.phase || 'idle');
    const sup = supervisorNow();
    const work = asObject(sup?.work);
    const paint = asObject(sup?.paint);
    const main = asObject(sup?.main);
    const inCuriousPhase = curiosity.phase === 'curious' || curiosity.phase === 'sleeping';
    let blocked = '';
    if (!cfg.enabled) blocked = 'autonomy-off';
    else if (!cfg.curious) blocked = 'switch-off';
    else if (isQuietNow(s, stamp)) blocked = 'quiet';
    else if (stamp < mutedUntil) blocked = 'muted';
    else if (computerBusyNow(stamp)) blocked = 'computer-task';
    else if (desktop?.focus === true) blocked = 'focus';
    else if (desktop?.last?.fullscreen === true) blocked = 'fullscreen';
    else if (desktop?.locked === true) blocked = 'locked';
    else if (work.running === true || paint.running === true) blocked = 'working';
    else if (main.turnActive === true) blocked = 'busy';
    // 主人互动/点击会短暂把相位切到 asking；她正好奇/装睡时这恰恰是“被发现”，不按相位拦。
    else if (!['idle', 'waiting'].includes(phase) && !(inCuriousPhase && phase === 'asking')) blocked = 'phase';
    else if (!petRunning()) blocked = 'offline';
    else if (report?.stale === true) blocked = 'stale';
    else if (report?.menuOpen === true) blocked = 'menu';
    else if (report?.dragging === true) blocked = 'drag';
    else if (report?.chainActive === true || report?.flying === true) blocked = 'moving';
    else if (report?.visible === false) blocked = 'hidden';
    else if (away) blocked = 'away';
    else if (lifePhase() === 'active' || (life.lastAt && stamp - life.lastAt < ls.quietAfterMs)) blocked = 'life';
    else if (lastProactiveAt && stamp - lastProactiveAt < cc.quietAfterMs) blocked = 'speech';
    else if (nextCareDueAt(stamp) - stamp < PROACTIVE_RATE.minGapMs) blocked = 'care-soon';
    if (!blocked && directive) {
      const own = directive.source === 'autonomy';
      if (!own || !inCuriousPhase) blocked = 'directive';
    }
    // 被发现：光标靠近（桌宠诊断回传布尔）/ 近期点击互动 / 切窗（changedAt 变了）。
    const reportFresh = report && Number(report.at) > 0 ? stamp - Number(report.at) <= 20000 : true;
    const cursorNear = report?.cursorNear === true && reportFresh;
    const interactionRecent = lastUserSignalAt > 0 && stamp - lastUserSignalAt <= 60000;
    const windowChanged = curiositySeenChangedAt && changedAt > 0 && changedAt !== curiosityChangedAt;
    if (changedAt > 0) { curiosityChangedAt = changedAt; curiositySeenChangedAt = true; }
    const discovered = cursorNear || interactionRecent || windowChanged;
    const discoveredReason = cursorNear ? 'cursor-near' : (interactionRecent ? 'interaction' : (windowChanged ? 'window-change' : ''));
    const result = stepCuriosityState(curiosity, {
      now: stamp,
      enabled: cfg.enabled && cfg.curious,
      blocked,
      app,
      appChangedAt: changedAt,
      discovered,
      discoveredReason,
      config: {
        observeMs: cc.observeMs, cooldownMs: cc.cooldownMs,
        maxCuriousMs: cc.maxCuriousMs, pretendSleepMs: cc.pretendSleepMs,
      },
    });
    curiosity = result.state;
    const evt = result.event;
    if (!evt) return;
    if (evt.type === 'curious') {
      const res = homePet({ action: 'expression', expression: 'question', seconds: 10, source: 'autonomy', internal: true });
      if (res?.ok !== true) pluginLog(`[pet-brain] 好奇表情没播成（${String(res?.code || 'unknown').slice(0, 32)}）`);
    } else if (evt.type === 'caught') {
      // 被发现 → 装睡：用现有 pose sleep（pro/flash 都有），到点由桌宠自己回宿主相位/待机。
      const seconds = Math.max(2, Math.min(15, Math.ceil(cc.pretendSleepMs / 1000)));
      const res = homePet({ action: 'pose', motion: 'sleep', seconds, source: 'autonomy', internal: true });
      if (res?.ok !== true) pluginLog(`[pet-brain] 装睡没播成（${String(res?.code || 'unknown').slice(0, 32)}）`);
    }
  }

  /**
   * P71-S7/R28：空闲/离开时的自主生活（只用 S3/S4 既有链/动作；复杂链按 S5 自动换 flash、结束回 pro）。
   * 与 S6 主动开口/关心共用 directive 通道并互相让位；离开时不主动叫人，回来再按额度讲一句。
   */
  function maybeAutonomyLife(stamp) {
    const s = settings();
    const cfg = autonomySettings(s);
    const ls = lifeSettings(s);
    const report = reportNow();
    const desktop = desktopViewNow();
    const idleMs = idleMsFromReport(report);
    const away = idleMs !== null && idleMs >= ls.awayMs;
    // 离开/回来边沿（只记内存；离开时没讲完的话作废，不翻旧账）。
    if (away && !life.away) {
      life.away = true; life.awaySince = stamp; life.awayActions = []; life.pendingReturn = null; life.lastEvent = 'away';
    } else if (!away && life.away) {
      life.away = false; life.awaySince = 0;
      const actions = life.awayActions.slice(-Math.max(1, LIFE_DEFAULTS.returnMaxActions));
      life.awayActions = [];
      life.lastEvent = 'return';
      life.pendingReturn = (actions.length && cfg.enabled && cfg.life && s.talk?.proactive === true)
        ? { at: stamp, actions } : null;
    }
    const day = localDayKey(stamp);
    if (life.day !== day) { life.day = day; life.countToday = 0; }
    life.hits = life.hits.filter((at) => stamp - at < 60 * 60 * 1000);
    // 回来再讲：走 S6 主动开口的额度/闸门；只讲离开时真实 ack 过的动作；过时不讲。
    if (life.pendingReturn) {
      if (stamp - life.pendingReturn.at > ls.returnTtlMs) life.pendingReturn = null;
      else if (!cfg.enabled || !cfg.life || s.talk?.proactive !== true || life.away) life.pendingReturn = null;
      else {
        const what = summarizeLifeForReturn(life.pendingReturn.actions, { max: LIFE_DEFAULTS.returnMaxActions, maxChars: 30 });
        if (!what) life.pendingReturn = null;
        else {
          const gate = proactiveGate(stamp);
          if (gate) {
            proactiveSkipped = gate.code;
            if (['off', 'quiet', 'phase', 'away', 'mood'].includes(gate.code)) life.pendingReturn = null;
          } else {
            const text = picker.pick('autonomy.lifeReturn', { name: stateName(), at: stamp, what });
            if (text && speakProactive(text, 'lifeReturn', 'autonomy')) {
              life.pendingReturn = null; life.lastNarratedAt = stamp; life.lastEvent = 'narrated';
            } else if (proactiveSkipped && ['off', 'quiet', 'phase', 'away', 'mood'].includes(proactiveSkipped)) {
              life.pendingReturn = null;
            }
          }
        }
      }
    }
    if (!cfg.enabled) { life.lastSkip = 'autonomy-off'; return; }
    if (!cfg.life) { life.lastSkip = 'switch-off'; return; }
    if (life.pendingReturn) { life.lastSkip = 'narrate'; return; }
    // 主人正在用（键鼠不空闲）→ 不自己找事；停手 ≥idleTrigger 或离开 ≥away 才考虑。
    if (idleMs === null || idleMs < ls.idleTriggerMs) { life.lastSkip = 'user-active'; return; }
    if (life.countToday >= ls.maxPerDay) { life.lastSkip = 'daily-limit'; return; }
    const phase = String(internalState.phase || 'idle');
    const sup = supervisorNow();
    const work = asObject(sup?.work);
    const paint = asObject(sup?.paint);
    const main = asObject(sup?.main);
    let blocked = '';
    if (isQuietNow(s, stamp)) blocked = 'quiet';
    else if (stamp < mutedUntil) blocked = 'muted';
    else if (computerBusyNow(stamp)) blocked = 'computer-task';
    else if (desktop?.focus === true) blocked = 'focus';
    else if (desktop?.last?.fullscreen === true) blocked = 'fullscreen';
    else if (desktop?.locked === true) blocked = 'locked';
    else if (work.running === true || paint.running === true) blocked = 'working';
    else if (main.turnActive === true) blocked = 'busy';
    else if (!['idle', 'waiting'].includes(phase)) blocked = 'phase';
    else if (!petRunning()) blocked = 'offline';
    else if (report?.stale === true) blocked = 'stale';
    else if (report?.menuOpen === true) blocked = 'menu';
    else if (report?.dragging === true) blocked = 'drag';
    else if (report?.chainActive === true || report?.flying === true) blocked = 'moving';
    else if (report?.visible === false) blocked = 'hidden';
    else if (curiosity.phase === 'curious' || curiosity.phase === 'sleeping') blocked = 'curious';
    else if (lastProactiveAt && stamp - lastProactiveAt < ls.quietAfterMs) blocked = 'speech';
    else if (nextCareDueAt(stamp) - stamp < PROACTIVE_RATE.minGapMs) blocked = 'care-soon';
    else if (directive) blocked = 'directive';
    if (blocked) { life.lastSkip = blocked; return; }
    const hourCap = away ? ls.awayPerHour : ls.perHour;
    if (life.hits.length >= hourCap) { life.lastSkip = 'hour-limit'; return; }
    const gap = away ? ls.awayMinGapMs : ls.minGapMs;
    // 离开时从“开始离开”起算（刚离开不动）；平时从上次动作/启动起算（不刚启动就乱跑）。
    const since = Math.max(life.lastAt || 0, away ? life.awaySince : 0, life.createdAt || 0);
    if (stamp - since < gap) { life.lastSkip = 'gap'; return; }
    const rawForm = String(report?.form || '');
    if (rawForm === 'whale') { life.lastSkip = 'whale'; return; }
    const form = ['pro', 'flash'].includes(rawForm) ? rawForm : 'pro';
    const pick = pickLifeAction({
      form, flashAvailable: report?.formFlashAvailable === true, away,
      lastKey: life.lastKey, random,
    });
    if (!pick.ok) { life.lastSkip = pick.code || 'none'; return; }
    const action = pick.action;
    const result = homePet({
      action: 'pose',
      motion: lifeMotionFor(action),
      seconds: action.mode === 'chain' ? 3 : (Number(action.seconds) || 3),
      source: 'autonomy',
      internal: true,
    });
    life.lastAttemptAt = stamp;
    if (result?.ok === true) {
      life.lastAt = stamp;
      life.lastKey = action.key;
      life.lastAction = action.label;
      life.lastEvent = action.key;
      life.lastSkip = '';
      life.count += 1;
      life.countToday += 1;
      life.hits.push(stamp);
      pendingLife = {
        directiveId: Number(result.directive?.id) || 0,
        key: action.key, label: action.label, what: action.what,
        away, mode: action.mode, at: stamp,
      };
      pluginLog(`[pet-brain] 自主生活：${action.label}${away ? '（离开中）' : ''}`);
    } else {
      life.lastSkip = String(result?.code || 'rejected').slice(0, 24);
    }
  }

  /**
   * P67-S4-hotfix 状态气泡：**按相位边沿只出一次**。
   * - done/failed 进入相位立即出一次；thinking/tool/waiting/helper 需持续 ≥3s 出一次；
   * - 同一相位过期/重复 tick 不再 pick、不再 revision++；
   * - 只有相位变化（或重新进入）才允许下一条；页面可关（talk.statusBubble）。
   */
  function refreshStatusBubble(stamp) {
    const enabled = settings().talk?.statusBubble !== false;
    const phase = String(internalState.phase || 'idle');
    const changedAt = Number(internalState.changedAt) || stamp;
    // 相位边沿：清掉上一相位的气泡，允许新相位再出一次。
    if (statusBubbleEntry.phase !== phase) {
      statusBubbleEntry = { phase, text: '', at: 0 };
      if (statusBubbleState.text) {
        statusBubbleState = { ...statusBubbleState, text: '', phase, at: stamp };
      }
    }
    if (!enabled) {
      if (statusBubbleState.text) statusBubbleState = { ...statusBubbleState, text: '', phase, at: stamp };
      return;
    }
    if (!STATUS_BUBBLE_PHASES.includes(phase)) {
      if (statusBubbleState.text) statusBubbleState = { ...statusBubbleState, text: '', phase, at: stamp };
      return;
    }
    // 这一相位已经出过一条：只等 TTL 收文字，绝不再 pick（避免每 6 秒重播）。
    if (statusBubbleEntry.text) {
      if (statusBubbleState.text && stamp - statusBubbleState.since > AUTONOMY_DEFAULTS.statusBubbleTtlMs) {
        statusBubbleState = { ...statusBubbleState, text: '', phase, at: stamp };
      }
      return;
    }
    const minAge = ['thinking', 'tool', 'waiting', 'helper'].includes(phase) ? AUTONOMY_DEFAULTS.statusBubbleMinAgeMs : 0;
    if (stamp - changedAt < minAge) return;
    const text = picker.pick(`status.${phase}`, { name: stateName(), at: stamp });
    if (!text) return;
    statusBubbleState = {
      phase,
      text,
      revision: statusBubbleState.revision + 1,
      at: stamp,
      since: stamp,
    };
    statusBubbleEntry = { phase, text, at: stamp };
  }

  function statusBubble() {
    return {
      enabled: settings().talk?.statusBubble !== false,
      phase: statusBubbleState.phase || String(internalState.phase || ''),
      text: statusBubbleState.text || '',
      revision: statusBubbleState.revision,
      at: statusBubbleState.at,
      ttlMs: AUTONOMY_DEFAULTS.statusBubbleTtlMs,
    };
  }

  /** 她自己的桌面摘要节奏：默认 15 分钟；旧 eyes.intervalMs 仍是前台轮询，两者分开。 */
  function briefIntervalMs() {
    try {
      return clampInt(settings().eyes?.summaryIntervalMs, 900000, 60000, 3600000);
    } catch {
      return 900000;
    }
  }

  /**
   * 每 `eyes.summaryIntervalMs` 采样一次桌面快照（应用名/标题/全屏/专注/锁屏）。
   * 只进内存 + `stateForPage()`；不抓屏、不写盘、不派 directive，也不打断主循环。
   * 标题留在内部对象里，页面/工具由 `publicDesktopBrief()` 按 showTitle 脱敏。
   */
  function refreshDesktopBrief(stamp) {
    const interval = briefIntervalMs();
    if (desktopBriefIntervalMs !== interval) {
      desktopBriefIntervalMs = interval;
      desktopBriefNextAt = desktopBriefAt ? desktopBriefAt + interval : 0;
    }
    if (desktopBriefNextAt > 0 && stamp < desktopBriefNextAt) return;
    let raw = null;
    try { raw = petDesktop?.desktopBriefSnapshot?.() || null; } catch { raw = null; }
    desktopBriefAt = stamp;
    desktopBriefNextAt = stamp + interval;
    if (raw && raw.ok === true) {
      desktopBrief = { ...raw, sampledAt: stamp, intervalMs: interval };
      pluginLog('[pet-brain] 桌面摘要已采样（应用名/标题只在本机内存）');
      return;
    }
    desktopBrief = {
      ok: false,
      code: raw?.code || 'PET_FOREGROUND_EMPTY',
      error: raw?.error || '还没读到前台窗口',
      hint: raw?.hint || '等 ta 下一次读前台，或到「桌宠」页点「测前台」',
      sampledAt: stamp,
      intervalMs: interval,
    };
    pluginLog('[pet-brain] 桌面摘要为空（等下一次）');
  }

  function tick() {
    const stamp = clock();
    refreshInner(stamp);
    refreshDesktopBrief(stamp);
    const state = buildState();
    refreshStatusBubble(stamp);
    maybeWatchFiles(stamp);
    // BE-3（P69-S2）：相位、mood、quiet/allowed、hints、lastEvent 任一翻转都推；
    // 全都没变就不推，避免每 2 秒一次无意义下发。
    const changed = petStateNeedsPush(lastPushed, state);
    if (changed) {
      lastPushed = state;
      emitState(state);
    }
    maybeAutonomy(stamp);
    // P71-S7：先算自主生活/回来再讲（会占主动开口额度），再看窗口好奇，最后才轮到普通主动开口。
    maybeAutonomyLife(stamp);
    maybeCuriosity(stamp);
    maybeProactive(stamp);
    maybeFlushInteraction(stamp);
    maybeMoodExpression(stamp);
    return { ...state, peekLine };
  }

  let lastPushed = null;

  function start() {
    if (timer) return { ok: true, already: true };
    try {
      refreshInner(clock(), true);
      buildState();
      refreshStatusBubble(clock());
      emitState(lastState);
    } catch (error) { pluginLog(`[pet-brain] 首次聚合失败：${String(error?.message ?? error).slice(0, 120)}`); }
    timer = setInterval(() => { try { tick(); } catch (error) { pluginLog(`[pet-brain] tick 失败：${String(error?.message ?? error).slice(0, 120)}`); } }, TICK_MS);
    timer.unref?.();
    pluginLog('[pet-brain] 状态聚合已启动（2 秒一轮；不读桥接）');
    return { ok: true, intervalMs: TICK_MS };
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    watcher.stop();
    fileTimerOn = false;
  }

  function stateForPage() {
    const s = settings();
    const stamp = clock();
    const cfg = autonomySettings(s);
    const activeMinutes = autonomy.activeSince ? Math.max(0, Math.round((stamp - autonomy.activeSince) / 60000)) : 0;
    const cooldownView = {};
    for (const action of [...MOVE_ACTIONS, 'pose', 'expression', 'selfie']) {
      const until = cooldowns.get(action) || 0;
      cooldownView[action] = { until, remainingMs: Math.max(0, until - stamp) };
    }
    return {
      ok: true,
      state: lastState,
      peekLine,
      mutedUntil,
      remaining: remaining(),
      rate: { used: hourlyHits(rateHits, clock()).length, perHour: PET_RATE.perHour },
      proactive: {
        enabled: s.talk?.proactive === true,
        perHour: PROACTIVE_RATE.perHour,
        minGapMinutes: Math.round(PROACTIVE_RATE.minGapMs / 60000),
        used: proactiveHits.filter((at) => clock() - at < PROACTIVE_RATE.windowMs).length,
        lastAt: lastProactiveAt,
        lines: proactiveLines,
        skipped: proactiveSkipped,
      },
      /** P67-S4：主循环与自主（页面卡用；只读、不含标题原文）。 */
      autonomy: {
        enabled: cfg.enabled,
        morningGreeting: cfg.morningGreeting,
        desktopSensing: cfg.desktopSensing,
        sitReminder: cfg.sitReminder,
        // P71-S6：主动关心/记得事/按心情表现（开关与最近一次时间；只读）。
        drinkReminder: cfg.drinkReminder,
        eyeReminder: cfg.eyeReminder,
        lateNightReminder: cfg.lateNightReminder,
        rememberMoments: cfg.rememberMoments,
        innerMood: cfg.innerMood,
        // P71-S7：看窗口好奇/自主生活开关（页面/主循环只读）。
        curious: cfg.curious,
        life: cfg.life,
        dayPart: autonomy.dayPart,
        late: autonomy.late,
        activeMinutes,
        idleMs: autonomy.lastIdleMs,
        lastSitAt: autonomy.lastSitAt,
        lastDrinkAt: autonomy.lastDrinkAt,
        lastEyeAt: autonomy.lastEyeAt,
        lateNightDay: autonomy.lateNightDay,
        lastRememberAt: autonomy.lastRememberAt,
        rememberDay: autonomy.rememberDay,
        rememberCount: autonomy.rememberCount,
        rememberKind: autonomy.rememberKind,
        lastInteractionFlushAt: autonomy.lastInteractionFlushAt,
        morningDay: autonomy.morningDay,
        morningAt: autonomy.morningAt,
        desktopCategory: autonomy.category,
        desktopCategorySince: autonomy.categorySince,
        nextProactiveAt: lastProactiveAt ? lastProactiveAt + PROACTIVE_RATE.minGapMs : 0,
        lastReason: autonomy.lastReason,
      },
      /** P71-S6：现有 inner-state 的只读映射与互动批次（页面/主循环 status 用；不含数值以外的原文）。 */
      inner: innerForPetState(innerEffective),
      interactions: interactionBatcher.stats(),
      // P71-S7：看窗口好奇/装睡状态与自主生活状态（只事件/应用名/动作标签；不含标题/正文）。
      curiosity: (() => {
        const cc = curiositySettings(s);
        return {
          ...curiosityView(curiosity),
          observeMs: cc.observeMs,
          cooldownMs: cc.cooldownMs,
          maxCuriousMs: cc.maxCuriousMs,
          pretendSleepMs: cc.pretendSleepMs,
        };
      })(),
      life: {
        phase: lifePhase(),
        away: life.away,
        awaySince: life.awaySince,
        lastAt: life.lastAt,
        lastAttemptAt: life.lastAttemptAt,
        lastAction: life.lastAction,
        lastKey: life.lastKey,
        lastEvent: life.lastEvent,
        lastSkip: life.lastSkip,
        lastAckedAt: life.lastAckedAt,
        lastNarratedAt: life.lastNarratedAt,
        count: life.count,
        day: life.day,
        countToday: life.countToday,
        awayActionCount: life.awayActions.length,
        pendingReturn: Boolean(life.pendingReturn),
        lastDone: life.lastDone ? { ...life.lastDone } : null,
      },
      actions: HOME_PET_ACTIONS,
      cooldowns: cooldownView,
      lastAck: lastAck ? { ...lastAck } : null,
      statusBubble: statusBubble(),
      fileWatch: { ...watcher.snapshot(), enabled: normalizeFileWatch(s.desktopFile || {}).enabled, dirFound: Boolean(fileDir) },
      // P67-S3：15 分钟桌面摘要（标题默认不对外；页面可看“她刚看到什么”）。
      desktopBrief: desktopBrief ? publicDesktopBrief(desktopBrief, { showTitle: s.eyes?.showTitle === true }) : null,
      desktopBriefAt,
      desktopBriefNextAt,
      desktopBriefIntervalMs: desktopBriefIntervalMs || briefIntervalMs(),
      lines: { keys: Object.keys(picker.getDoc().phases || {}), stats: picker.getStats() },
      directive: directive ? { id: directive.id, kind: directive.kind, at: directive.at } : null,
      updatedAt: lastState?.updatedAt || 0,
    };
  }

  function getLinesDoc() {
    return picker.getDoc();
  }

  function saveLines(doc) {
    const normalized = normalizeLinesDoc(doc);
    try {
      fs.mkdirSync(root, { recursive: true });
      const file = linesFile(stateDir);
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      picker.setDoc(normalized);
      return { ok: true, lines: normalized };
    } catch (error) {
      return { ok: false, code: 'PET_LINES_WRITE', error: String(error?.message ?? error).slice(0, 160) };
    }
  }

  function resetLines() {
    try { fs.rmSync(linesFile(stateDir), { force: true }); } catch {}
    picker.setDoc(normalizeLinesDoc(DEFAULT_PET_LINES));
    return { ok: true, lines: picker.getDoc() };
  }

  function templateReply({ name = '', at = 0 } = {}) {
    return picker.pick('chatFallback', { name, at: at || clock() });
  }

  function snapshot() {
    return {
      ok: true,
      state: lastState,
      ...stateForPage(),
    };
  }

  return {
    start,
    stop,
    tick,
    homePet,
    say,
    act,
    // P71-S5：形态/二维飞行（主循环/S6/S7/S9 用的窄接口；走 directive 通道）。
    requestForm,
    requestFly,
    requestMotion,
    noteAsking,
    // P71-S6：桌宠互动事件（/pet-api/action 调用；只记录+批处理，不写内心）与只读内心摘要。
    noteInteraction,
    // P71-S9：桌宠气泡电脑任务入口（复用现有 console-inbox/主循环投递）与暂停后的继续提示。
    dispatchComputerTask,
    noteTaskResumed,
    innerSnapshot: () => innerForPetState(innerEffective),
    triggerPeek,
    pendingDirective,
    ackDirective,
    stateForPage,
    snapshot,
    getLinesDoc,
    saveLines,
    resetLines,
    templateReply,
    getState: () => lastState,
    /** P67-S4：状态气泡（宿主 /state 下发给桌宠）与审计事件（自拍等外部动作）。 */
    statusBubble,
    auditEvent: (action, result) => audit(action, result),
    LINE_LIMITS,
  };
}
