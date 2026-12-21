/**
 * @file lib/pet-autonomy.js
 * @role P71-S7/R27–R28：桌宠「桌面自主」纯逻辑——看窗口好奇→被发现→装睡状态机、
 *       空闲/离开时的自主生活动作挑选（只用 S3/S4 既有动作与链）、回来摘要与节奏常量。
 * @exports CURIOSITY_PHASES, CURIOSITY_DEFAULTS, LIFE_DEFAULTS, LIFE_ACTIONS,
 *          createCuriosityState, stepCuriosityState, curiosityView,
 *          pickLifeAction, lifeMotionFor, summarizeLifeForReturn, cleanAppName
 * @depends (仅 node:*)
 * @note 只接收应用/进程名（不接收标题/正文），事件只含类型/应用名；纯内存、重启归零。
 *       不建新表/不调模型/不写文件；宿主 brain 每 2 秒 tick 调一次，不新增轮询。
 * @ai 这里的动作 id 必须保持 S3/S4 既有链/动作（chain:desk-corner-rice / wake-greet-sit /
 *     pro-fly-hover、fly-hover / sleep / wave / eat-rice）；不要在此新增 flash 资产或改链格式。
 */

/** 好奇状态机的 4 个相位（事件：curious/caught/timeout/wake/cancelled/disabled，不是相位）。 */
export const CURIOSITY_PHASES = Object.freeze(['idle', 'watching', 'curious', 'sleeping']);

/**
 * 好奇节奏默认值（settings.curiosity 的分钟/秒会被归一后覆盖）：
 *   observeMs      同一个应用（进程名）持续稳定多久才好奇（8 分钟，保守）；
 *   cooldownMs     两次好奇之间至少隔多久（40 分钟，不重复刷）；
 *   maxCuriousMs   好奇最多持续多久没被发现就悄悄回待机（1 分钟）；
 *   pretendSleepMs 被发现后装睡多久再回待机（12 秒，对应 pose sleep）；
 *   quietAfterMs   主动开口/生活动作后多久不因好奇凑过去（不叠加）。
 */
export const CURIOSITY_DEFAULTS = Object.freeze({
  observeMs: 8 * 60 * 1000,
  cooldownMs: 40 * 60 * 1000,
  maxCuriousMs: 60 * 1000,
  pretendSleepMs: 12 * 1000,
  quietAfterMs: 10 * 60 * 1000,
});

/**
 * 自主生活节奏默认值（settings.life 的分钟/次数会被归一后覆盖）：
 *   idleTriggerMs 键鼠空闲多久算“主人停手了”（60 秒；正在打字/操作时不自己找事）；
 *   awayMs        键鼠空闲 ≥5 分钟算“离开”（沿用 S6 主动开口的离开口径）；
 *   minGapMs      主人停手时两次生活动作最少间隔（20 分钟）；
 *   awayMinGapMs  离开时：离开满多久才第一次自己找事、之后每隔多久一次（45 分钟，低频）；
 *   perHour / awayPerHour / maxPerDay 每小时与每天上限；
 *   quietAfterMs  主动开口后多久不自己找事（同一时段不叠“说话 + 生活动作”）；
 *   speechMinGapMs 自己找事后多久不主动开口（让位给生活动作；关心不受限）；
 *   returnTtlMs   回来后最多等多久找机会讲（过了就不翻旧账）；returnMaxActions 一句最多提几件。
 */
export const LIFE_DEFAULTS = Object.freeze({
  idleTriggerMs: 60 * 1000,
  awayMs: 5 * 60 * 1000,
  minGapMs: 20 * 60 * 1000,
  awayMinGapMs: 45 * 60 * 1000,
  perHour: 2,
  awayPerHour: 1,
  maxPerDay: 6,
  quietAfterMs: 10 * 60 * 1000,
  speechMinGapMs: 10 * 60 * 1000,
  returnTtlMs: 15 * 60 * 1000,
  returnMaxActions: 2,
});

/**
 * 自主生活动作目录（**只用既有**动作/链，不新增 flash 资产、不改链格式）：
 *   · mode='chain' 的链会按 S5 形态规则自动换成声明形态、结束 returnTo='pro'；
 *     needsFlash 的链在 flash 不可用时不会选（宿主回退，不假装支持）。
 *   · mode='pose' 是单动作（fly/fly-hover/sleep/wave/eat-rice 等），forms 限定当前形态；
 *     eat-rice 只有 flash 帧包有，所以只在当前形态 flash 时选。
 *   · away=true 的动作适合主人不在时做（不打招呼、不等人回应）；
 *     wake-greet-sit/wave 带“朝你挥手”，离开时不选；离开时也不会有任何气泡。
 *   · what 是回来时“刚才我自己……”的短语，只描述真实下发的动作，不编造。
 */
export const LIFE_ACTIONS = Object.freeze([
  Object.freeze({
    key: 'desk-corner-rice', mode: 'chain', target: 'desk-corner-rice', needsFlash: true,
    label: '去桌角吃白饭', what: '溜达到桌角，飞了一小段，还吃了口白饭',
    weight: 2, away: true,
  }),
  Object.freeze({
    key: 'wake-greet-sit', mode: 'chain', target: 'wake-greet-sit', needsFlash: true,
    label: '起身挥挥手再打盹', what: '起来挥了挥手，又坐下打了个盹',
    weight: 2, away: false,
  }),
  Object.freeze({
    key: 'pro-fly-hover', mode: 'chain', target: 'pro-fly-hover', needsFlash: false,
    label: '飞一小圈', what: '飞了一小圈，又稳稳落回来',
    weight: 2, away: true,
  }),
  Object.freeze({
    key: 'fly-hover', mode: 'pose', target: 'fly-hover', seconds: 7, forms: ['pro', 'flash'],
    label: '悬空发呆', what: '在半空悬了一会儿',
    weight: 1, away: true,
  }),
  Object.freeze({
    key: 'sleep', mode: 'pose', target: 'sleep', seconds: 10, forms: ['pro', 'flash'],
    label: '打盹', what: '打了个小盹',
    weight: 2, away: true,
  }),
  Object.freeze({
    key: 'wave', mode: 'pose', target: 'wave', seconds: 3, forms: ['pro', 'flash'],
    label: '挥挥手', what: '朝你挥了挥手',
    weight: 1, away: false,
  }),
  Object.freeze({
    key: 'eat-rice', mode: 'pose', target: 'eat-rice', seconds: 6, forms: ['flash'], needsFlash: true,
    label: '端盆吃白饭', what: '端盆吃了几口白饭',
    weight: 2, away: true,
  }),
]);

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 只留应用/进程名：去控制字符/换行、去首尾空白、截 40 字；绝不接收标题字段。 */
export function cleanAppName(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
}

function initialState() {
  return {
    phase: 'idle',
    app: '',
    appSince: 0,
    phaseSince: 0,
    lastTriggerAt: 0,
    lastCaughtAt: 0,
    count: 0,
    lastEvent: '',
    lastReason: '',
  };
}

/** 新建状态机状态（内存；重启归零）。 */
export function createCuriosityState() {
  return initialState();
}

function sanitizeState(raw) {
  const src = asObject(raw);
  const phase = CURIOSITY_PHASES.includes(String(src.phase)) ? String(src.phase) : 'idle';
  return {
    phase,
    app: cleanAppName(src.app),
    appSince: Math.max(0, numOr(src.appSince, 0)),
    phaseSince: Math.max(0, numOr(src.phaseSince, 0)),
    lastTriggerAt: Math.max(0, numOr(src.lastTriggerAt, 0)),
    lastCaughtAt: Math.max(0, numOr(src.lastCaughtAt, 0)),
    count: Math.max(0, Math.round(numOr(src.count, 0))),
    lastEvent: String(src.lastEvent || '').slice(0, 24),
    lastReason: String(src.lastReason || '').slice(0, 24),
  };
}

function mergeConfig(config) {
  const src = asObject(config);
  const out = { ...CURIOSITY_DEFAULTS };
  for (const key of Object.keys(CURIOSITY_DEFAULTS)) {
    const n = Number(src[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = n;
  }
  return out;
}

/**
 * 好奇状态机（纯函数，不改入参）：
 *   idle/watching：同一应用稳定 ≥observeMs（且冷却已过）→ curious；
 *   curious：收到 discovered（鼠标靠近/互动/切窗/回来）→ sleeping；超过 maxCuriousMs → 回 watching；
 *   sleeping：超过 pretendSleepMs → 回 watching（需要重新观察）。
 * blocked（安静/专注/全屏/工作/忙/离开/菜单/拖拽/链/飞行…）会直接回 idle 并清空观察进度，
 * 解除后必须重新观察满 observeMs；disabled（开关关）同理。
 *
 * @param {object} state 上一轮状态
 * @param {object} input {now, enabled, blocked, away, app, appChangedAt, discovered, discoveredReason, config}
 * @returns {{state:object, event:null|{type:string, at:number, app?:string, reason?:string, from?:string}}}
 */
export function stepCuriosityState(state, input = {}) {
  const src = asObject(input);
  const now = Math.max(0, numOr(src.now, 0));
  const cfg = mergeConfig(src.config);
  const prev = sanitizeState(state);
  const next = { ...prev };
  const event = (value) => ({ state: next, event: value ? { at: now, ...value } : null });

  if (src.enabled === false) {
    if (prev.phase !== 'idle' || prev.app || prev.appSince) {
      next.phase = 'idle';
      next.app = '';
      next.appSince = 0;
      next.phaseSince = now;
      next.lastEvent = 'disabled';
      next.lastReason = 'disabled';
      return event({ type: 'disabled', from: prev.phase });
    }
    return event(null);
  }

  const blockedReason = String(src.blocked || '').trim().slice(0, 24)
    || (src.away === true ? 'away' : '');
  if (blockedReason) {
    if (prev.phase !== 'idle' || prev.app || prev.appSince) {
      next.phase = 'idle';
      next.app = '';
      next.appSince = 0;
      next.phaseSince = now;
      next.lastEvent = 'cancelled';
      next.lastReason = blockedReason;
      return event({ type: 'cancelled', from: prev.phase, reason: blockedReason });
    }
    next.lastReason = blockedReason;
    return event(null);
  }

  if (prev.phase === 'curious') {
    const reason = String(src.discoveredReason || '').trim().slice(0, 24) || 'found';
    if (src.discovered === true) {
      next.phase = 'sleeping';
      next.phaseSince = now;
      next.lastCaughtAt = now;
      next.appSince = now;
      next.lastEvent = 'caught';
      next.lastReason = reason;
      return event({ type: 'caught', app: prev.app, reason });
    }
    if (now - prev.phaseSince >= cfg.maxCuriousMs) {
      next.phase = 'watching';
      next.phaseSince = now;
      next.appSince = now;
      next.lastEvent = 'timeout';
      next.lastReason = 'curious-timeout';
      return event({ type: 'timeout', app: prev.app });
    }
    return event(null);
  }

  if (prev.phase === 'sleeping') {
    if (now - prev.phaseSince >= cfg.pretendSleepMs) {
      next.phase = prev.app ? 'watching' : 'idle';
      next.phaseSince = now;
      next.appSince = prev.app ? now : 0;
      next.lastEvent = 'wake';
      next.lastReason = '';
      return event({ type: 'wake', app: prev.app });
    }
    return event(null);
  }

  // idle / watching：只按应用（进程）名累计稳定时间；标题从不进入状态。
  const app = cleanAppName(src.app);
  if (!app) {
    next.phase = 'idle';
    next.app = '';
    next.appSince = 0;
    if (prev.phase !== 'idle') next.phaseSince = now;
    return event(null);
  }
  if (app !== prev.app) {
    next.phase = 'watching';
    next.app = app;
    next.appSince = now;
    if (prev.phase !== 'watching') next.phaseSince = now;
    return event(null);
  }
  next.phase = 'watching';
  next.app = app;
  if (!next.appSince) next.appSince = now;
  const changedAt = Math.max(0, numOr(src.appChangedAt, 0));
  const stableSince = changedAt > next.appSince && changedAt <= now ? changedAt : next.appSince;
  const stableFor = Math.max(0, now - stableSince);
  const cooled = !prev.lastTriggerAt || now - prev.lastTriggerAt >= cfg.cooldownMs;
  if (stableFor >= cfg.observeMs && cooled) {
    next.phase = 'curious';
    next.phaseSince = now;
    next.lastTriggerAt = now;
    next.count = prev.count + 1;
    next.lastEvent = 'curious';
    next.lastReason = 'same-app';
    return event({ type: 'curious', app });
  }
  return event(null);
}

/** 对外只读快照（只有事件/应用名/时间；不含标题、正文、路径）。 */
export function curiosityView(state) {
  const s = sanitizeState(state);
  return {
    phase: s.phase,
    app: s.app,
    since: s.phaseSince,
    appSince: s.appSince,
    lastTriggerAt: s.lastTriggerAt,
    lastCaughtAt: s.lastCaughtAt,
    count: s.count,
    lastEvent: s.lastEvent,
    lastReason: s.lastReason,
  };
}

/**
 * 按权重挑一个自主生活动作（纯函数）。
 * @param {{form?:string, flashAvailable?:boolean, away?:boolean, lastKey?:string, random?:()=>number}} input
 * @returns {{ok:true, action:object}|{ok:false, code:string, hint:string}}
 */
export function pickLifeAction(input = {}) {
  const src = asObject(input);
  const form = ['pro', 'flash'].includes(String(src.form)) ? String(src.form) : '';
  const flashAvailable = src.flashAvailable === true;
  const away = src.away === true;
  const lastKey = String(src.lastKey || '');
  const random = typeof src.random === 'function' ? src.random : Math.random;
  const candidates = LIFE_ACTIONS.filter((action) => {
    if (away && action.away !== true) return false;
    if (action.needsFlash === true && !flashAvailable) return false;
    if (action.mode === 'pose') {
      if (!form) return false;
      if (!Array.isArray(action.forms) || !action.forms.includes(form)) return false;
    }
    return true;
  });
  if (!candidates.length) {
    return {
      ok: false, code: 'PET_LIFE_NONE',
      hint: away ? '现在没有适合离开时做的动作（或 flash 不可用）' : '当前形态没有可用的生活动作',
    };
  }
  let pool = candidates;
  if (lastKey && candidates.length > 1) {
    const without = candidates.filter((action) => action.key !== lastKey);
    if (without.length) pool = without;
  }
  const weights = pool.map((action) => Math.max(1, Math.round(numOr(action.weight, 1))));
  const total = weights.reduce((sum, value) => sum + value, 0);
  let roll = numOr(random(), Math.random);
  if (!(roll >= 0)) roll = 0;
  if (roll >= 1) roll = 0.999999;
  let left = roll * total;
  let chosen = pool[pool.length - 1];
  for (let index = 0; index < pool.length; index += 1) {
    left -= weights[index];
    if (left < 0) { chosen = pool[index]; break; }
  }
  return { ok: true, action: chosen };
}

/** 动作 → pulse 指令 motion 值（pose motion=chain:<id> 或单动作 id）。 */
export function lifeMotionFor(action) {
  const src = asObject(action);
  if (src.mode === 'chain') return `chain:${String(src.target || src.chain || '')}`;
  return String(src.target || src.motion || '');
}

function clipChars(text, max) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
}

/**
 * 回来再讲：把离开期间真实做过的动作短语拼成 ≤30 字的一句内容；空 → ''（安静）。
 * @param {Array<string|{what:string}>} actions
 * @param {{max?:number, maxChars?:number}} [options]
 */
export function summarizeLifeForReturn(actions, options = {}) {
  const src = asObject(options);
  const max = Math.max(1, Math.min(4, Math.round(numOr(src.max, LIFE_DEFAULTS.returnMaxActions))));
  const maxChars = Math.max(6, Math.min(30, Math.round(numOr(src.maxChars, 30))));
  const seen = new Set();
  const parts = [];
  for (const item of Array.isArray(actions) ? actions : []) {
    const raw = typeof item === 'string' ? item : (item && typeof item === 'object' ? item.what : '');
    const what = String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!what || seen.has(what)) continue;
    seen.add(what);
    parts.push(what);
    if (parts.length >= max) break;
  }
  if (!parts.length) return '';
  return clipChars(parts.join('，还'), maxChars);
}

export default {
  CURIOSITY_PHASES,
  CURIOSITY_DEFAULTS,
  LIFE_DEFAULTS,
  LIFE_ACTIONS,
  createCuriosityState,
  stepCuriosityState,
  curiosityView,
  pickLifeAction,
  lifeMotionFor,
  summarizeLifeForReturn,
  cleanAppName,
};
