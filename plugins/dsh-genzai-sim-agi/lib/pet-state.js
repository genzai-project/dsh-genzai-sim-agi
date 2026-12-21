/**
 * @file lib/pet-state.js
 * @role P66-S6/R19：把宿主真实状态聚合成桌宠的 9 相位（纯逻辑，不读文件/不发请求）。
 * @exports PET_PHASES, PET_EVENTS, STATE_TIMINGS, PET_MOODS, computePetState,
 *          isQuietNow, quietWindowText, recentGateFailure, phaseAction
 * @depends (仅 node:*；P71-S7 接入 pet-autonomy.js 的相位白名单常量，同为零依赖纯逻辑)
 * @note 输入全部是普通对象：{supervisorStatus, mainStatus, inner, gateEvents, desktop, settings, now}。
 *       宿主 pet-brain 每 2 秒调一次；桌宠只通过 /pet-api/state 的 phase 收到结果。
 *       P71-S6：inner（由 lib/pet-inner.js 从现有 inner-state 只读派生）真正进入状态卡；
 *       数值只由角色自己更新，这里只带只读心情/表现提示。
 *       门禁：scripts/test-pet-state.mjs（假数据覆盖 9 相位/安静/全屏/专注/失败/完成/新文件偷看）。
 * @ai 改映射前先看 _work/plans/P66-PLAN.md §5.6 与 §13.1；不要让本文件读设置文件或日志内容。
 */
import { innerForPetState } from './pet-inner.js';
import { CURIOSITY_PHASES } from './pet-autonomy.js';

/** 9 相位（顺序与 pet-api 的 PET_PHASES 一致；peek/caught 是事件不是相位）。 */
export const PET_PHASES = Object.freeze([
  'thinking', 'tool', 'waiting', 'asking', 'helper', 'queued', 'done', 'failed', 'idle',
]);
export const PET_PHASE_SET = new Set(PET_PHASES);
/** 事件（不进 9 相位统计，但可以临时压过相位）。 */
export const PET_EVENTS = Object.freeze(['peek', 'caught']);

/** P71-S7：桌面自主的紧凑状态（好奇相位 + 生活相位；只名字，不带标题/应用/正文）。 */
export const AUTONOMY_LIFE_STATES = Object.freeze(['idle', 'active', 'away']);

/**
 * 归一桌宠自主状态摘要（白名单纯函数）：只认白名单里的相位名，未知一律回 idle。
 * 好奇相位来自 pet-autonomy.js 的 CURIOSITY_PHASES；生活相位 idle/active/away。
 */
export function normalizeAutonomyState(raw) {
  const src = asObject(raw);
  return {
    curious: CURIOSITY_PHASES.includes(String(src.curious)) ? String(src.curious) : 'idle',
    life: AUTONOMY_LIFE_STATES.includes(String(src.life)) ? String(src.life) : 'idle',
  };
}

/** 相位 → 桌宠心情（只用于状态卡/台词语气，不影响动作）。 */
export const PET_MOODS = Object.freeze({
  thinking: 'curious',
  tool: 'focused',
  waiting: 'patient',
  asking: 'happy',
  helper: 'determined',
  queued: 'calm',
  done: 'happy',
  failed: 'worried',
  idle: 'calm',
  peek: 'curious',
  caught: 'shy',
});

/** 各类“停留”时长：宿主状态不是事件流，靠这些窗口把 done/failed/asking/peek 保持住。 */
export const STATE_TIMINGS = Object.freeze({
  doneMs: 5000,
  failedMs: 15000,
  askingMs: 15000,
  peekMs: 20000,
  /** 闸门事件只有最近 5 分钟内才算“刚刚出错”，避免旧故障长期占着 failed。 */
  gateWindowMs: 5 * 60 * 1000,
  /** 主循环在 wait 里但 45 秒没事件 → 算空闲（§13.1 idle）。 */
  idleAfterMs: 45000,
});

const DEFAULT_QUIET = Object.freeze({ enabled: true, from: '23:00', to: '08:00' });

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function clockMinutes(text) {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function localMinutes(nowMs) {
  const date = new Date(nowMs);
  return date.getHours() * 60 + date.getMinutes();
}

/** 安静时段：支持跨午夜（23:00–08:00）；时间非法时回默认。 */
export function isQuietNow(settings, nowMs = Date.now()) {
  const quiet = settings && typeof settings === 'object' && settings.quiet && typeof settings.quiet === 'object'
    ? settings.quiet
    : DEFAULT_QUIET;
  if (quiet.enabled === false) return false;
  const from = clockMinutes(quiet.from) ?? clockMinutes(DEFAULT_QUIET.from);
  const to = clockMinutes(quiet.to) ?? clockMinutes(DEFAULT_QUIET.to);
  const now = localMinutes(toMs(nowMs) || Date.now());
  if (from === to) return false;
  if (from < to) return now >= from && now < to;
  return now >= from || now < to;
}

export function quietWindowText(settings) {
  const quiet = settings && settings.quiet && typeof settings.quiet === 'object' ? settings.quiet : DEFAULT_QUIET;
  if (quiet.enabled === false) return '安静时段关';
  return `${quiet.from || DEFAULT_QUIET.from}–${quiet.to || DEFAULT_QUIET.to}`;
}

/** 闸门事件 → 最近一次 L2/L3 故障；只返回 {kind, level, at}，不带 subject/reason 正文。 */
export function recentGateFailure(gateEvents, nowMs = Date.now(), windowMs = STATE_TIMINGS.gateWindowMs) {
  const rows = Array.isArray(gateEvents)
    ? gateEvents
    : (gateEvents && Array.isArray(gateEvents.events) ? gateEvents.events : []);
  let latest = null;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const level = String(row.level ?? '');
    if (level !== 'L2' && level !== 'L3') continue;
    const kind = String(row.kind ?? '');
    // 只有故障/费用两类会让她“吓一跳”；安全策略的正常拒绝不演成出错。
    if (kind && kind !== 'fault' && kind !== 'cost') continue;
    const at = toMs(row.at);
    if (!at || nowMs - at > windowMs || at > nowMs) continue;
    if (!latest || at > latest.at) latest = { kind: kind || 'fault', level, at };
  }
  return latest;
}

/** 相位 → 帧包动作（与 manifest.phaseActions 同口径；peek 先用 scared→sleep 代）。 */
export const PHASE_ACTIONS = Object.freeze({
  thinking: 'work',
  tool: 'work',
  waiting: 'idle',
  asking: 'click',
  helper: 'work',
  queued: 'idle',
  done: 'done',
  failed: 'scared',
  idle: 'idle',
  peek: 'scared',
});

/** peek 的“偷看→装睡→回待机”动作序列（帧包暂时没有偷看素材）。 */
export const PEEK_SEQUENCE = Object.freeze(['scared', 'sleep', 'idle']);

export function phaseAction(phase) {
  return PHASE_ACTIONS[String(phase ?? '')] || 'idle';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function bool(value) {
  return value === true;
}

/**
 * 聚合桌宠状态。纯函数：不读文件、不调服务、不写日志。
 *
 * @param {object} input
 * @param {object} [input.supervisorStatus]  supervisor.status() 的结果（含 main/work/paint/character）
 * @param {object} [input.mainStatus]        supervisor.mainStatus() 的结果（缺省取 supervisorStatus.main）
 * @param {object} [input.inner]             P71-S6：lib/pet-inner.js 派生的只读心情/表现（缺省回落平静）
 * @param {Array|{events:Array}} [input.gateEvents] 最近闸门事件（只读 level/kind/at）
 * @param {object} [input.desktop]           petDesktop.stateForPage()/stateForPet() 的结果
 * @param {object} [input.settings]          data/pet/settings.json 归一后的值
 * @param {object} [input.autonomy]          P71-S7：{curious, life}（宿主自主状态；缺省 idle）
 * @param {number} [input.now]
 * @param {object} [input.previous]          上一次 computePetState 的结果（用来识别“回合刚结束”）
 * @param {number} [input.askingAt]          最近一次主人点她/发消息的时间
 * @param {number} [input.peekAt]            最近一次桌面新文件事件的时间
 * @param {boolean} [input.toolActive]       显式工具执行中（没有 supervisor 字段时测试用）
 * @returns {{phase:string,mood:string,character:{id:string,name:string},quiet:boolean,allowed:boolean,
 *   hints:string[],lastEvent:object|null,updatedAt:number,inner:object}}
 */
export function computePetState(input = {}) {
  const nowMs = toMs(input.now) || Date.now();
  const settings = asObject(input.settings);
  const supervisor = asObject(input.supervisorStatus);
  const main = asObject(input.mainStatus && Object.keys(input.mainStatus).length ? input.mainStatus : supervisor.main);
  const work = asObject(supervisor.work);
  const paint = asObject(supervisor.paint);
  const desktop = asObject(input.desktop);
  const previous = asObject(input.previous);

  const quiet = isQuietNow(settings, nowMs);
  const focus = bool(desktop.focus);
  const fullscreen = bool(desktop.fullscreen) || bool(desktop.last && desktop.last.fullscreen);
  const locked = bool(desktop.locked);
  const turnActive = bool(main.turnActive);
  const starting = bool(main.starting);
  const waitingFlag = bool(main.waiting);
  const lastEventAt = toMs(main.lastEventAt);
  const waiting = waitingFlag && (!lastEventAt || nowMs - lastEventAt < STATE_TIMINGS.idleAfterMs);
  const workRunning = bool(work.running);
  const paintRunning = bool(paint.running) || String(paint.state || '') === 'running';
  const toolActive = bool(input.toolActive) || bool(main.toolActive) || workRunning || paintRunning;
  const activeCommands = Number(main.activeCommands) || 0;
  const pendingCommands = Number(work.pendingCommands) || 0;
  const busy = starting || turnActive || workRunning || paintRunning;

  const failure = recentGateFailure(input.gateEvents, nowMs, STATE_TIMINGS.gateWindowMs);
  const askingAt = toMs(input.askingAt);
  const peekAt = toMs(input.peekAt);
  // 回合结束是一个“下降沿”：上一次 turnActive=true、这一次 false；之后 5 秒内保持 done。
  const doneHold = previous.phase === 'done'
    && nowMs - (toMs(previous.updatedAt) || nowMs) <= STATE_TIMINGS.doneMs;
  const justFinished = doneHold
    || (previous.wasTurnActive === true && !turnActive && nowMs - (toMs(previous.updatedAt) || nowMs) <= STATE_TIMINGS.doneMs);

  let phase = 'idle';
  if (peekAt && nowMs - peekAt <= STATE_TIMINGS.peekMs) {
    phase = 'peek';
  } else if (askingAt && nowMs - askingAt <= STATE_TIMINGS.askingMs) {
    phase = 'asking';
  } else if (failure) {
    phase = 'failed';
  } else if (justFinished) {
    phase = 'done';
  } else if (workRunning || paintRunning) {
    phase = 'helper';
  } else if (pendingCommands > 0 || (activeCommands > 0 && !turnActive)) {
    phase = 'queued';
  } else if (turnActive) {
    phase = toolActive ? 'tool' : 'thinking';
  } else if (starting) {
    phase = 'thinking';
  } else if (waiting) {
    phase = 'waiting';
  } else {
    phase = 'idle';
  }

  const hints = [];
  if (quiet) hints.push('quiet');
  if (focus) hints.push('focus');
  if (fullscreen) hints.push('fullscreen');
  if (locked) hints.push('locked');
  if (workRunning || paintRunning) hints.push('work');
  if (turnActive) hints.push('busy');
  if (pendingCommands > 0 || activeCommands > 0) hints.push('queued');
  if (failure) hints.push('failed');

  const allowed = !quiet && !focus && !fullscreen && !locked && !busy;
  const characterSource = asObject(supervisor.character);
  const character = {
    id: String(characterSource.id || main.characterId || ''),
    name: String(characterSource.name || characterSource.id || main.characterName || ''),
  };
  const lastEvent = failure
    ? { kind: 'failed', level: failure.level, at: failure.at }
    : (peekAt ? { kind: 'peek', at: peekAt } : null);
  // P71-S6：现有 inner-state 的只读派生（由宿主 pet-brain 传入；无数据/失败=平静兜底，不写回）。
  const inner = innerForPetState(input.inner);
  const autonomy = normalizeAutonomyState(input.autonomy);

  return {
    phase,
    mood: PET_MOODS[phase] || 'calm',
    inner,
    autonomy,
    character,
    quiet,
    allowed,
    hints,
    lastEvent,
    updatedAt: nowMs,
    // 给下一次调用做“刚结束回合”判定的内部字段（不发给页面/桌宠）。
    wasTurnActive: turnActive,
    changedAt: phase === (previous.phase || '') ? (toMs(previous.changedAt) || nowMs) : nowMs,
  };
}

/** 对外只保留可下发的字段（内部 transition 字段剥掉）。 */
export function publicPetState(state) {
  if (!state || typeof state !== 'object') return null;
  return {
    phase: String(state.phase || 'idle'),
    mood: String(state.mood || 'calm'),
    character: { id: String(state.character?.id || ''), name: String(state.character?.name || '') },
    quiet: state.quiet === true,
    allowed: state.allowed === true,
    hints: Array.isArray(state.hints) ? state.hints.slice(0, 8) : [],
    lastEvent: state.lastEvent ? { kind: String(state.lastEvent.kind || ''), at: Number(state.lastEvent.at) || 0, ...(state.lastEvent.level ? { level: String(state.lastEvent.level) } : {}) } : null,
    updatedAt: Number(state.updatedAt) || 0,
    inner: innerForPetState(state.inner),
    autonomy: normalizeAutonomyState(state.autonomy),
  };
}
