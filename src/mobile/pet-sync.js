/**
 * @file src/mobile/pet-sync.js
 * @role P71-S10 手机 ↔ 桌宠「同一个她」的只读状态快照纯逻辑：
 *       白名单整形（形态/在做什么/心情摘要/在线/电脑任务摘要/素材包摘要/可用命令/冷却）、
 *       状态摘要脱敏（不输出桌面标题、聊天正文、任务正文、路径、token）、
 *       `rev` 内容指纹（手机带 `since=rev` 轮询，没变就不下整包）。
 * @exports PET_SYNC_SCHEMA, PET_SYNC_MIN_POLL_MS, PET_SYNC_FORMS, PET_SYNC_TASK_STATES,
 *          sanitizePetStatusText, sanitizePetTaskView, sanitizePetMotionView, buildPetSnapshot, petSnapshotRev
 * @depends node:crypto（Node-only；不进 `/m/shared/`）
 * @note 本模块只做归一，不读盘/不调模型/不写任何数值：
 *       - 形态/动作/表情/在线/任务摘要来自 pet-brain/pet-api/computer-lease 现有状态；
 *       - 心情来自 `lib/pet-inner.js` 的只读摘要（不输出 4 情绪/8 情感原值）；
 *       - 电脑任务 `summary` 是主循环用 home_pet(action="computer") 写给气泡/菜单看的 ≤120 字状态，
 *         与桌宠页面/菜单同源；这里再做一次白名单与路径/URL 擦除，不含任务正文/标题。
 * @ai 改这里前：① 只增字段；新字段先想清楚会不会带标题/正文/路径/号码/token；
 *     ② 不要把 lastState.updatedAt / report.at / remainingMs 之类每秒变的值放进快照，否则 since 永远命中不了；
 *     ③ rev 只覆盖快照本身（serverTime/reportAgeMs 由桥接加在 rev 之外）。
 */
import crypto from 'node:crypto';

/** 快照 schema（手机端按它判断有没有新字段；当前 1）。 */
export const PET_SYNC_SCHEMA = 1;
/** 建议的最短轮询间隔（手机房间可见时；隐藏/离线不轮询）。 */
export const PET_SYNC_MIN_POLL_MS = 5000;
export const PET_SYNC_FORMS = Object.freeze(['pro', 'flash', 'whale']);
export const PET_SYNC_TASK_STATES = Object.freeze([
  'idle', 'queued', 'running', 'waiting_confirm', 'paused', 'done', 'failed', 'interrupted', 'expired',
]);
const TASK_SOURCES = Object.freeze(['pet_bubble', 'main', 'console', 'qq', 'mobile', 'page', 'unknown']);
// P71-S11 小修：与 lib/pet-inner.js 的 INNER_MOODS（唯一真源：4 情绪 + 8 情感派生出的 7 个当前心情）对齐；
// 之前漏了 fearful/affectionate/curious，导致这 3 个心情被静默归一成 calm（不是新语义）。
const INNER_MOODS = Object.freeze(['calm', 'happy', 'angry', 'sad', 'fearful', 'affectionate', 'curious']);

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function token(value, max = 32, fallback = '') {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return fallback;
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(text) ? text : fallback;
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function timestamp(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 状态摘要清洗：压控制字符/换行/空白，擦掉 URL 与 Windows 盘符/UNC 路径，按码点截断。
 * 用于电脑任务 summary（主循环给的 ≤120 字状态）等短文本；不是给正文用的。
 */
export function sanitizePetStatusText(input, max = 120) {
  const limit = Math.max(1, Math.min(240, Math.round(Number(max) || 120)));
  let text = String(input ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  text = text
    .replace(/https?:\/\/[^\s]+/gi, '…')
    .replace(/(?:[A-Za-z]:\\|\\\\)[^\s]+/g, '…')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  return `${chars.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

/**
 * 电脑任务摘要（给手机）：白名单字段 + 状态/步数夹紧 + summary 脱敏。
 * 不含任务请求正文；`summary` 是主循环写给桌宠的进度/结果短句。
 */
export function sanitizePetTaskView(task) {
  const src = asObject(task);
  if (!src) return null;
  const state = PET_SYNC_TASK_STATES.includes(String(src.state ?? '')) ? String(src.state) : 'idle';
  const view = {
    id: token(src.id, 48),
    source: TASK_SOURCES.includes(String(src.source ?? '')) ? String(src.source) : 'unknown',
    state,
    active: src.active === true,
    step: Math.max(0, Math.min(999, Math.round(toNumber(src.step, 0)))),
    totalSteps: Math.max(0, Math.min(50, Math.round(toNumber(src.totalSteps, 0)))),
    summary: sanitizePetStatusText(src.summary, 120),
    code: token(src.code, 48),
    reason: token(src.reason, 32),
    startedAt: timestamp(src.startedAt),
    endedAt: timestamp(src.endedAt),
    updatedAt: timestamp(src.updatedAt),
  };
  return view;
}

function formOf(value) {
  const text = String(value ?? '');
  return PET_SYNC_FORMS.includes(text) ? text : '';
}

function bodyFormOf(value) {
  const text = String(value ?? '');
  return ['pro', 'flash'].includes(text) ? text : '';
}

function stringsOf(list, { maxItems = 64, maxLen = 40 } = {}) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const value = token(item, maxLen);
    if (value && !out.includes(value)) out.push(value);
    if (out.length >= maxItems) break;
  }
  return out;
}

function labelsOf(raw) {
  const out = {};
  const src = asObject(raw);
  if (!src) return out;
  let count = 0;
  for (const [key, value] of Object.entries(src)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,23}$/.test(key)) continue;
    const label = String(value ?? '').trim();
    if (!label || label.length > 8) continue;
    out[key] = label;
    count += 1;
    if (count >= 16) break;
  }
  return out;
}

// P72-S7-tempo：只读转发既有 inner-state 的 4 情绪 + 8 情感数值（与 lib/pet-inner.innerForPetState 同口径）。
// 只保留白名单里的数字；没有/坏值 → null（手机播放计划按默认 300/0）；不转发任何文本/标签/未知字段。
const TEMPO_EMOTION_IDS = Object.freeze(['happiness', 'anger', 'sadness', 'fear']);
const TEMPO_FEELING_IDS = Object.freeze(['justice', 'guilt', 'shame', 'patriotism', 'empathy', 'honesty', 'love', 'curiosity']);
function tempoNumberOf(value, min, max, fallback) {
  const raw = value && typeof value === 'object' ? value.value : value;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}
function tempoOf(raw) {
  const src = asObject(raw);
  if (!src) return null;
  let compact = src;
  if (!src.emotions && !src.feelings && src.tempo) compact = asObject(src.tempo);
  if (!compact) return null;
  const emo = asObject(compact.emotions && compact.emotions.base ? compact.emotions.base : compact.emotions);
  const feel = asObject(compact.feelings && compact.feelings.base ? compact.feelings.base : compact.feelings);
  const anyNumber = (root, ids) => Boolean(root && ids.some((id) => {
    const v = root[id];
    const inner = v && typeof v === 'object' ? v.value : v;
    return typeof inner === 'number' && Number.isFinite(inner);
  }));
  if (!anyNumber(emo, TEMPO_EMOTION_IDS) && !anyNumber(feel, TEMPO_FEELING_IDS)) return null;
  const out = { emotions: {}, feelings: {} };
  for (const id of TEMPO_EMOTION_IDS) out.emotions[id] = tempoNumberOf(emo && emo[id], 0, 1000, 300);
  for (const id of TEMPO_FEELING_IDS) out.feelings[id] = tempoNumberOf(feel && feel[id], -10, 10, 0);
  return out;
}

function innerOf(raw) {
  const src = asObject(raw) ? raw : {};
  const available = src.available === true;
  return {
    available,
    mood: available && INNER_MOODS.includes(String(src.mood)) ? String(src.mood) : 'calm',
    expression: available ? token(src.expression, 24) : '',
    talkBias: available ? token(src.talkBias, 16, 'normal') : 'normal',
    approach: available ? token(src.approach, 16, 'normal') : 'normal',
    labels: available ? labelsOf(src.labels) : {},
    planDueSoon: available && src.planDueSoon === true,
    tempo: available ? tempoOf(src.tempo) : null,
  };
}

// ── P72-S7：统一动作图运行状态（只增字段；白名单/脱敏，不含路径/正文/token）──────────
const PET_MOTION_MODES = Object.freeze(['pose', 'edge', 'unavailable']);
const PET_MOTION_LOOP_KINDS = Object.freeze(['cycle', 'static']);
const PET_MOTION_STEP_KINDS = Object.freeze(['pose', 'edge']);
const PET_MOTION_CAPABILITY = Object.freeze(['flash-full', 'pro-subset', 'none', 'other']);

function motionId(value) {
  const text = String(value ?? '').trim();
  return /^[a-z][a-z0-9-]{0,31}$/.test(text) ? text : '';
}

function motionRev(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9._:-]/g, '').slice(0, 64);
}

function motionLabel(value, max = 24) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function motionIds(value, maxItems = 64) {
  return stringsOf(value, { maxItems, maxLen: 40 }).filter((id) => /^[a-z][a-z0-9-]{0,31}$/.test(id));
}

function motionCatalogOf(raw) {
  const src = asObject(raw);
  if (!src) return null;
  const poses = (Array.isArray(src.poses) ? src.poses : []).slice(0, 64).map((item) => {
    const row = asObject(item) ?? {};
    const id = motionId(row.id);
    if (!id) return null;
    return {
      id,
      label: motionLabel(row.label, 24) || id,
      role: token(row.role, 12),
      direction: token(row.direction, 16),
      tags: motionIds(row.tags, 12),
    };
  }).filter(Boolean);
  const edges = (Array.isArray(src.edges) ? src.edges : []).slice(0, 128).map((item) => {
    const row = asObject(item) ?? {};
    const id = motionId(row.id);
    if (!id) return null;
    return { id, label: motionLabel(row.label, 24) || id, from: motionId(row.from), to: motionId(row.to) };
  }).filter(Boolean);
  const routes = (Array.isArray(src.routes) ? src.routes : []).slice(0, 64).map((item) => {
    const row = asObject(item) ?? {};
    const id = motionId(row.id);
    if (!id) return null;
    return {
      id,
      label: motionLabel(row.label, 24) || id,
      entryPose: motionId(row.entryPose),
      endPose: motionId(row.endPose),
      repeat: Math.max(1, Math.min(99, Math.round(toNumber(row.repeat, 1)))),
      tags: motionIds(row.tags, 12),
    };
  }).filter(Boolean);
  const capabilities = {};
  const capsSrc = asObject(src.capabilities) ?? {};
  for (const form of ['flash', 'pro', 'whale']) {
    const cap = asObject(capsSrc[form]) ?? {};
    capabilities[form] = {
      poses: motionIds(cap.poses, 64),
      edges: motionIds(cap.edges, 128),
      routes: motionIds(cap.routes, 64),
    };
  }
  const chainAliases = {};
  const aliasSrc = asObject(src.legacy?.chainAliases) ?? {};
  for (const key of Object.keys(aliasSrc).slice(0, 32)) {
    const to = motionId(aliasSrc[key]);
    if (/^[a-z][a-z0-9-]{0,31}$/.test(key) && to) chainAliases[key] = to;
  }
  return {
    graphId: token(src.graphId, 64),
    graphRev: motionRev(src.graphRev),
    safetyPose: motionId(src.safetyPose),
    poses,
    edges,
    routes,
    capabilities,
    legacy: { chainAliases },
  };
}

/**
 * P72-S7：桌宠进程上报的 `motion` 状态（经 pet-api 白名单后的子集）再做一次快照层白名单。
 * 只留短 id/中文标签/布尔/计数；绝不收路径/URL/正文/token。缺省/坏输入返回确定性默认对象。
 */
export function sanitizePetMotionView(raw) {
  const src = asObject(raw) ?? {};
  const interrupt = asObject(src.lastInterrupt);
  const resumable = asObject(src.resumable);
  const removed = asObject(src.removed) ?? {};
  return {
    available: src.available === true,
    enabled: src.enabled === true,
    reason: token(src.reason, 40),
    packId: token(src.packId, 40),
    graphId: token(src.graphId, 64),
    graphRev: motionRev(src.graphRev),
    form: formOf(src.form),
    mode: PET_MOTION_MODES.includes(String(src.mode ?? '')) ? String(src.mode) : 'unavailable',
    safetyPose: motionId(src.safetyPose),
    poseId: motionId(src.poseId),
    loopId: motionId(src.loopId),
    loopKind: PET_MOTION_LOOP_KINDS.includes(String(src.loopKind ?? '')) ? String(src.loopKind) : '',
    edgeId: motionId(src.edgeId),
    edgeFrom: motionId(src.edgeFrom),
    edgeTo: motionId(src.edgeTo),
    routeId: motionId(src.routeId),
    routeStepIndex: Math.max(-1, Math.min(999, Math.round(toNumber(src.routeStepIndex, -1)))),
    routeStepKind: PET_MOTION_STEP_KINDS.includes(String(src.routeStepKind ?? '')) ? String(src.routeStepKind) : '',
    goalPoseId: motionId(src.goalPoseId),
    auto: src.auto === true,
    autoAllowed: src.autoAllowed === true,
    paused: src.paused === true,
    overlay: src.overlay === true,
    capability: PET_MOTION_CAPABILITY.includes(String(src.capability ?? '')) ? String(src.capability) : '',
    capabilityReady: src.capabilityReady === true,
    degraded: src.degraded === true,
    revision: Math.max(0, Math.min(1e12, Math.round(toNumber(src.revision, 0)))),
    removed: {
      poses: motionIds(removed.poses, 32),
      loops: motionIds(removed.loops, 32),
      edges: motionIds(removed.edges, 32),
      routes: motionIds(removed.routes, 32),
    },
    lastInterrupt: interrupt
      ? {
        reason: token(interrupt.reason, 32),
        hard: interrupt.hard === true,
        code: token(interrupt.code, 40),
        at: timestamp(interrupt.at),
      }
      : null,
    resumable: resumable
      ? {
        routeId: motionId(resumable.routeId),
        stepIndex: Math.max(0, Math.min(999, Math.round(toNumber(resumable.stepIndex, 0)))),
        repeatIndex: Math.max(0, Math.min(999, Math.round(toNumber(resumable.repeatIndex, 0)))),
        reason: token(resumable.reason, 32),
      }
      : null,
    lastError: token(src.lastError, 40),
    catalog: motionCatalogOf(src.catalog),
  };
}

function computerOf(raw) {
  const src = asObject(raw);
  if (!src) return { leaseActive: false, task: null };
  return {
    leaseActive: src.leaseActive === true || src.active === true,
    task: sanitizePetTaskView(src.task),
  };
}

function assetsOf(raw) {
  const src = asObject(raw) ? raw : {};
  if (src.available !== true) {
    return {
      available: false,
      version: '',
      count: 0,
      totalBytes: 0,
      forms: [],
      ...(token(src.code, 40) ? { code: token(src.code, 40) } : {}),
    };
  }
  const motion = asObject(src.motion);
  return {
    available: true,
    id: token(src.id, 40, 'genzai-pet-assets'),
    version: token(src.version, 40),
    count: Math.max(0, Math.round(toNumber(src.count, 0))),
    totalBytes: Math.max(0, Math.round(toNumber(src.totalBytes, 0))),
    forms: stringsOf(src.forms, { maxItems: 8, maxLen: 16 }).filter((name) => PET_SYNC_FORMS.includes(name)),
    ...(motion ? {
      motion: {
        available: motion.available === true,
        version: token(motion.version, 40),
        graphId: token(motion.graphId, 64),
        graphRev: motionRev(motion.graphRev),
        form: formOf(motion.form),
        ...(motion.available === true ? {} : { code: token(motion.code, 40) || 'PET_ASSETS_MISSING' }),
      },
    } : {}),
  };
}

function cooldownView(page = {}) {
  const cooldowns = asObject(page.cooldowns) ?? {};
  const untilOf = (key) => timestamp(cooldowns?.[key]?.until);
  const moveKeys = ['come', 'back', 'stand', 'hide', 'show', 'follow'];
  const moveUntil = Math.max(0, ...moveKeys.map(untilOf));
  return {
    poseUntil: untilOf('pose'),
    expressionUntil: untilOf('expression'),
    moveUntil,
  };
}

/**
 * 组装只读快照（不含 serverTime / reportAgeMs）。
 * @param {object} raw
 * @param {boolean} [raw.online] 桌宠进程是否在跑（pet-runtime.status().running）
 * @param {boolean} [raw.responsive] 桌宠近期是否在上报（≤60s）
 * @param {{id?:string,name?:string}} [raw.character]
 * @param {object} [raw.report] pet-api.menuReport()（只在新鲜时传入）
 * @param {object} [raw.lastAck] pet-brain 最近一次指令回执（只取 form）
 * @param {object} [raw.state] pet-brain lastState（phase/mood/quiet/allowed/lastEvent）
 * @param {object} [raw.inner] pet-inner.innerForPetState 摘要
 * @param {object} [raw.life] pet-brain life 摘要
 * @param {object} [raw.curiosity] pet-brain curiosity 摘要
 * @param {object} [raw.computer] computer.status()（只取 active/task）
 * @param {object} [raw.assets] 素材包摘要（petAssetSummary()）
 * @param {{actions?:string[],expressions?:string[]}} [raw.commands]
 * @param {object} [raw.cooldowns] pet-brain stateForPage().cooldowns
 * @param {number} [raw.mutedUntil]
 * @param {{used?:number,perHour?:number}} [raw.rate]
 */
export function buildPetSnapshot(raw = {}) {
  const src = asObject(raw) ?? {};
  const report = asObject(src.report) ?? {};
  const lastAck = asObject(src.lastAck) ?? {};
  const state = asObject(src.state) ?? {};
  const life = asObject(src.life) ?? {};
  const curiosity = asObject(src.curiosity) ?? {};
  const character = asObject(src.character) ?? {};
  const commands = asObject(src.commands) ?? {};
  const rate = asObject(src.rate) ?? {};
  const lastEvent = asObject(state.lastEvent);
  const body = {
    schema: PET_SYNC_SCHEMA,
    online: src.online === true,
    responsive: src.responsive === true,
    character: { id: token(character.id, 64), name: String(character.name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64) },
    form: formOf(report.form) || formOf(lastAck.form),
    bodyForm: bodyFormOf(report.bodyForm),
    formFlashAvailable: report.formFlashAvailable === true,
    formFlashReason: token(report.formFlashReason, 40),
    state: {
      phase: token(state.phase, 24, 'idle'),
      mood: token(state.mood, 24, 'calm'),
      quiet: state.quiet === true,
      allowed: state.allowed === true,
      ...(lastEvent ? { lastEvent: { kind: token(lastEvent.kind, 24), at: timestamp(lastEvent.at) } } : {}),
    },
    // 注意：不能用 `action` 当键（会和信封的 `action:'pet.status'` 响应判别字段撞名）。
    activity: {
      motion: token(report.action ?? report.live2dMotion, 32),
      expression: token(report.live2dExpression, 24),
      chain: token(report.chain, 32),
      chainActive: report.chainActive === true,
      flying: report.flying === true,
      visible: report.visible !== false,
    },
    inner: innerOf(src.inner),
    life: {
      phase: token(life.phase, 24),
      away: life.away === true,
      lastAction: token(life.lastAction, 32),
      lastEvent: token(life.lastEvent, 32),
    },
    curiosity: { phase: token(curiosity.phase, 24) },
    computer: computerOf(src.computer),
    assets: assetsOf(src.assets),
    commands: {
      actions: stringsOf(commands.actions, { maxItems: 64, maxLen: 40 }),
      expressions: stringsOf(commands.expressions, { maxItems: 64, maxLen: 40 }),
    },
    cooldowns: cooldownView(src),
    mutedUntil: timestamp(src.mutedUntil),
    rate: {
      used: Math.max(0, Math.round(toNumber(rate.used, 0))),
      perHour: Math.max(0, Math.round(toNumber(rate.perHour, 0))),
    },
    // P72-S7：统一动作图当前状态（只增字段；旧客户端忽略；旧宿主不传 → available:false 默认对象）。
    motion: sanitizePetMotionView(src.motion),
    minPollMs: PET_SYNC_MIN_POLL_MS,
  };
  return { schema: body.schema, rev: petSnapshotRev(body), ...body };
}

/** `rev`：快照内容（不含 rev/serverTime/age）的 SHA-256 前 16 位 hex，带 `r-` 前缀。 */
export function petSnapshotRev(snapshot) {
  const src = asObject(snapshot) ?? {};
  const { rev: _rev, serverTime: _serverTime, reportAgeMs: _age, ...rest } = src;
  return `r-${crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 16)}`;
}

export default {
  PET_SYNC_SCHEMA,
  PET_SYNC_MIN_POLL_MS,
  PET_SYNC_FORMS,
  PET_SYNC_TASK_STATES,
  sanitizePetStatusText,
  sanitizePetTaskView,
  sanitizePetMotionView,
  buildPetSnapshot,
  petSnapshotRev,
};
