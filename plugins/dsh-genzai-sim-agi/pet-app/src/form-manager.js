/**
 * GENZAI 桌宠 · 形态管理器（P71-S5 R18）
 *
 * 纯逻辑，不 require Electron、不碰 DOM、不读时间（时间由调用方给）：
 *   · 形态只有三个语义 id：pro（少女版 Live2D/混合身体）、flash（Q 版帧包身体）、whale（隐藏成小鲸鱼）。
 *     具体用哪套 skin.json / 帧包由主进程按当前皮肤/后端解析后喂给这里（不写死 skin 名/PNG）。
 *   · 规则（P71 计划 §3.3，主人第 16 题）：
 *       安静待机 / 被摸 / 被戳 / 被拖 / 普通聊天        → pro
 *       动作链（chain.form）/ 复杂移动 / 指令任务 / 自主生活 → flash（flash 不可用 → 回 pro 并给 code）
 *       完成 / 结束                                     → chain.returnTo 或 pro
 *       简单单步飞行/动作（pro 的 fly/fly-hover 等）      → 保持当前形态（keep）
 *   · flash 缺失 / 加载失败 → 自动回 pro；本模块只做状态与规则，画面/窗口由 main.js 执行。
 *
 * 与 S4 的接缝：main.js 的 chainCurrentForm() 改为 currentForm()；chain 启动前 request('chain', {chainForm})
 * 决定目标形态，chain-end 时 complete({returnTo}) 回 pro；打断用 reason 'form-change' / 'flash-unavailable'。
 */
'use strict';

const FORMS = Object.freeze(['pro', 'flash', 'whale']);
/** 人类形态的两副身体；whale 是隐藏形态（与旧 state.form='human'/'whale' 并存）。 */
const BODY_FORMS = Object.freeze(['pro', 'flash']);
const NEUTRAL_FORM = 'pro';
const CODE_FLASH_UNAVAILABLE = 'PET_FORM_FLASH_UNAVAILABLE';
/** P77-FIX2：人形形态手动选择（auto=现有自动语义；pro/flash=强制单一形态）。 */
const FORM_MODES = Object.freeze(['auto', 'pro', 'flash']);

/**
 * 事件 → 目标形态：
 *   'pro'   强制回 pro（安静/被摸/被戳/被拖/普通聊天/自拍/表情…）
 *   'flash' 需要 flash（复杂移动/指令任务/自主生活）
 *   'chain' 由链文档的 form 决定
 *   'return' 由 returnTo 决定（缺省 pro）
 *   'keep'  保持当前（简单单步动作/飞行；pro 的 fly/fly-hover 仍可用）
 */
const EVENT_TARGETS = Object.freeze({
  // 安静/互动/普通聊天 = pro
  idle: 'pro', quiet: 'pro', sleep: 'pro', rest: 'pro', calm: 'pro',
  pat: 'pro', poke: 'pro', tickle: 'pro', tail: 'pro', hold: 'pro', drag: 'pro', startle: 'pro', wave: 'pro',
  chat: 'pro', talk: 'pro', expression: 'pro', selfie: 'pro', look: 'pro',
  // 复杂动作/指令/任务/自主 = flash
  chain: 'chain', task: 'flash', instruction: 'flash', command: 'flash', autonomy: 'flash',
  complexMove: 'flash', complex: 'flash', run: 'flash', crossScreen: 'flash', life: 'flash',
  // 简单单步（保持当前）
  simpleMove: 'keep', simpleFly: 'keep', fly: 'keep', flyHover: 'keep', singleAction: 'keep', act: 'keep', pose: 'keep',
  // 完成/结束（returnTo 决定）
  complete: 'return', done: 'return', finish: 'return', end: 'return', return: 'return',
  // 隐藏形态/恢复人形由主进程显式 setCurrent
  whale: 'whale', human: 'keep', form: 'keep',
});

function finite(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 任意输入 → 'pro' | 'flash' | 'whale'；不认识的回 ''（调用方决定缺省）。 */
function normalizeForm(value) {
  const text = String(value == null ? '' : value).trim().toLowerCase();
  if (text === 'pro' || text === 'flash' || text === 'whale') return text;
  return '';
}

/** 任意输入 → 'auto' | 'pro' | 'flash'；缺省/非法一律 auto（与宿主 normalizePetSettings 同口径）。 */
function normalizeFormMode(value) {
  const text = String(value == null ? '' : value).trim();
  return FORM_MODES.includes(text) ? text : 'auto';
}

/**
 * P77-FIX2：按形态偏好求一次身体形态转换是否允许 / 需要回退（不改 state）。
 *   auto  = 保留现有自动行为（change 由调用方继续）；
 *   pro   = 拦着去 flash 的请求，始终 pro（复杂动作按 pro 子集走）；
 *   flash = 拦着去 pro 的请求，始终 flash；flash 不可用 → fallback pro + 原因。
 *
 * @param {{mode?:string, current?:string, flashAvailable?:boolean, flashReason?:string}} state
 * @param {'pro'|'flash'|string} target 想转去的身体
 */
function resolveModeRequest(state, target) {
  const src = state && typeof state === 'object' ? state : {};
  const mode = normalizeFormMode(src.mode);
  const current = normalizeForm(src.current) || NEUTRAL_FORM;
  const want = normalizeForm(target);
  const flashAvailable = src.flashAvailable === true;
  const reason = String(src.flashReason || '').slice(0, 40);
  const base = { mode, target: want, form: current, allow: true, decision: 'allow', changed: false };
  if (!want || want === 'whale') return { ...base, allow: false, decision: 'keep', reason: 'unsupported-target' };
  if (mode === 'auto') return base;
  if (mode === 'pro') {
    if (want === 'flash') {
      return { ...base, allow: false, decision: 'blocked', code: 'PET_FORM_MODE_PRO', reason: 'form-mode-pro', form: 'pro', hint: '形态设置是「只用 pro」；想用 flash 请把形态改成「自动」或「只用 flash」' };
    }
    return { ...base, decision: current === 'pro' ? 'keep' : 'switch', changed: current !== 'pro', form: 'pro' };
  }
  // mode === 'flash'
  if (!flashAvailable) {
    return { ...base, allow: false, decision: 'fallback', code: CODE_FLASH_UNAVAILABLE, reason: reason || 'missing', form: 'pro', fallback: true, changed: current !== 'pro' };
  }
  if (want === 'pro') return { ...base, allow: false, decision: 'blocked', code: 'PET_FORM_MODE_FLASH', reason: 'form-mode-flash', form: 'flash', hint: '形态设置是「只用 flash」；想用 pro 请把形态改成「自动」或「只用 pro」' };
  return { ...base, decision: current === 'flash' ? 'keep' : 'switch', changed: current !== 'flash', form: 'flash' };
}

/** 事件名归一：大小写/连字符 → 驼峰查表键（complex-move → complexMove）。 */
function normalizeEventName(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  if (Object.prototype.hasOwnProperty.call(EVENT_TARGETS, raw)) return raw;
  const camel = raw.replace(/[-_\s]+([a-z0-9])/gi, (_m, c) => c.toUpperCase());
  if (Object.prototype.hasOwnProperty.call(EVENT_TARGETS, camel)) return camel;
  const lower = raw.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EVENT_TARGETS, lower)) return lower;
  const camelLower = raw.toLowerCase().replace(/[-_\s]+([a-z0-9])/g, (_m, c) => c.toUpperCase());
  return Object.prototype.hasOwnProperty.call(EVENT_TARGETS, camelLower) ? camelLower : '';
}

function eventTarget(event) {
  const name = normalizeEventName(event);
  return name ? EVENT_TARGETS[name] : '';
}

/**
 * 皮肤是否像 flash 候选（语义优先，不写死具体名字）：
 *   1. skin.json 声明 form/role/variant = 'flash' → 是；
 *   2. 声明 = 'pro' → 否；
 *   3. 没有 Live2D 后端（只有帧包）= 可能是 flash（调用方再按帧包可用性确认）。
 * @param {{id?:string, declaredForm?:string, hasLive2d?:boolean}} input
 */
function isFlashCandidate(input) {
  const src = input && typeof input === 'object' ? input : {};
  const declared = String(src.declaredForm || '').trim().toLowerCase();
  if (declared === 'flash') return true;
  if (declared === 'pro') return false;
  return src.hasLive2d === false;
}

/** 当前是否可以把 flash 当目标：需要 flash 可用且当前不在 whale。 */
function flashReady(state) {
  return Boolean(state && state.flashAvailable === true && state.current !== 'whale');
}

/**
 * 计算一次形态请求的结果（不改 state；createFormManager 调它后再落 state）。
 * @param {{current?:string, flashAvailable?:boolean}} state
 * @param {string} event
 * @param {{chainForm?:string, returnTo?:string, fallback?:string}} [options]
 * @returns {{ok:boolean, event:string, form:string, decision:'keep'|'switch'|'fallback'|'reject', reason:string,
 *   code?:string, from:string, fallback?:boolean, changed?:boolean}}
 */
function resolveFormRequest(state, event, options) {
  const current = normalizeForm(state && state.current) || NEUTRAL_FORM;
  const flashAvailable = Boolean(state && state.flashAvailable === true);
  const opts = options && typeof options === 'object' ? options : {};
  const name = normalizeEventName(event);
  const target = eventTarget(event);
  const base = { ok: true, event: name || String(event || ''), from: current, form: current, decision: 'keep', reason: 'keep', changed: false };
  if (!name) return { ...base, reason: 'unknown-event' };

  if (target === 'keep' || target === 'human' || target === 'form') return { ...base, reason: target === 'keep' ? 'keep-current' : target };
  if (target === 'whale') {
    return { ...base, form: 'whale', decision: current === 'whale' ? 'keep' : 'switch', reason: 'whale', changed: current !== 'whale' };
  }
  let wanted = target;
  if (target === 'chain') {
    wanted = normalizeForm(opts.chainForm) || NEUTRAL_FORM;
    if (wanted === 'whale') wanted = 'pro';
  } else if (target === 'return') {
    wanted = normalizeForm(opts.returnTo) || NEUTRAL_FORM;
    if (wanted === 'whale') wanted = 'pro';
  }
  if (wanted === 'pro') {
    // 从 flash 回 pro：永远可回（pro 是基底）；当前在 whale 时由主进程先恢复人形。
    const form = current === 'whale' ? 'whale' : 'pro';
    return {
      ...base, form, decision: form === current ? 'keep' : 'switch',
      reason: target === 'return' ? 'return-pro' : 'pro', changed: form !== current,
    };
  }
  // wanted === 'flash'
  if (!flashAvailable) {
    return {
      ...base, ok: false, form: 'pro', decision: 'fallback', reason: 'flash-unavailable',
      code: CODE_FLASH_UNAVAILABLE, fallback: true, changed: current === 'flash',
      error: 'flash 形态不可用（未安装或加载失败）', hint: '已保持/回到 pro；装好 flash 帧包后再用复杂动作',
    };
  }
  return {
    ...base, form: 'flash', decision: current === 'flash' ? 'keep' : 'switch',
    reason: target === 'return' ? 'return-flash' : 'flash', changed: current !== 'flash',
  };
}

/**
 * 状态机（主进程持有一个实例；纯逻辑可单测）。
 * @param {{current?:string, flashAvailable?:boolean, now?:()=>number, log?:(msg:string)=>void}} [options]
 */
function createFormManager(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  let state = {
    current: normalizeForm(opts.current) || NEUTRAL_FORM,
    flashAvailable: opts.flashAvailable === true,
    flashReason: '',
    reason: 'init',
    since: now(),
    switches: 0,
    lastError: '',
    history: [],
  };

  function stamp(entry) {
    state.since = now();
    state.history.push({ at: state.since, ...entry });
    if (state.history.length > 24) state.history.splice(0, state.history.length - 24);
  }

  function snapshot() {
    return {
      form: state.current,
      flashAvailable: state.flashAvailable,
      flashReason: state.flashReason,
      reason: state.reason,
      since: state.since,
      switches: state.switches,
      lastError: state.lastError,
      available: state.flashAvailable ? ['pro', 'flash', 'whale'] : ['pro', 'whale'],
    };
  }

  function setCurrent(form, reason) {
    const next = normalizeForm(form);
    if (!next || next === 'human') return { ok: false, code: 'PET_FORM_UNKNOWN', form: state.current };
    if (state.current === next) return { ok: true, form: next, changed: false, reason: state.reason };
    state.current = next;
    state.reason = String(reason || 'set').slice(0, 40);
    state.switches += 1;
    stamp({ type: 'set', form: next, reason: state.reason });
    log(`形态 ${state.current}（${state.reason}）`);
    return { ok: true, form: next, changed: true, reason: state.reason };
  }

  function setFlashAvailable(available, reason) {
    const next = available === true;
    const changed = next !== state.flashAvailable;
    state.flashAvailable = next;
    state.flashReason = next ? '' : String(reason || 'flash-unavailable').slice(0, 40);
    if (changed) stamp({ type: 'flash', available: next, reason: state.flashReason });
    // flash 中途失效：当前若是 flash 立刻落回 pro（不让画面悬在坏形态）。
    let fallback = null;
    if (!next && state.current === 'flash') {
      state.current = 'pro';
      state.reason = 'flash-unavailable';
      state.lastError = CODE_FLASH_UNAVAILABLE;
      state.switches += 1;
      fallback = { ok: false, form: 'pro', from: 'flash', changed: true, code: CODE_FLASH_UNAVAILABLE, reason: 'flash-unavailable' };
      stamp({ type: 'fallback', form: 'pro', reason: state.reason });
      log('flash 不可用 → 回 pro');
    }
    return { ok: true, available: next, changed, fallback };
  }

  /** 应用一次请求；返回决策（含 changed）。不会调用画面/窗口。 */
  function request(event, requestOptions) {
    const decision = resolveFormRequest(state, event, requestOptions);
    if (decision.decision === 'switch' && decision.form && decision.form !== state.current) {
      state.current = decision.form;
      state.reason = String(decision.reason || 'request').slice(0, 40);
      state.switches += 1;
      stamp({ type: 'switch', form: decision.form, reason: state.reason, event: decision.event });
      log(`形态 ${state.current}（${state.reason} / ${decision.event}）`);
      decision.changed = true;
    } else {
      decision.changed = false;
    }
    if (decision.decision === 'fallback') {
      state.lastError = decision.code || CODE_FLASH_UNAVAILABLE;
      state.reason = 'flash-unavailable';
      if (state.current !== 'pro') {
        const from = state.current;
        state.current = 'pro';
        state.switches += 1;
        decision.from = from;
        decision.changed = true;
        stamp({ type: 'fallback', form: 'pro', reason: state.reason, event: decision.event });
        log(`形态请求 ${decision.event}：flash 不可用 → pro`);
      }
    }
    return decision;
  }

  /** 动作链/任务结束：按 returnTo（缺省 pro）回；flash 不可用回 pro。 */
  function complete(completeOptions) {
    const o = completeOptions && typeof completeOptions === 'object' ? completeOptions : {};
    return request('return', { returnTo: o.returnTo || NEUTRAL_FORM });
  }

  /** 交给外部用的只读状态（状态上报/自拍/记录）。 */
  function formState() {
    return snapshot();
  }

  return {
    form: () => state.current,
    snapshot,
    state: formState,
    setCurrent,
    setFlashAvailable,
    request,
    complete,
    isFlashAvailable: () => state.flashAvailable === true,
    history: () => state.history.slice(),
  };
}

module.exports = {
  FORMS,
  BODY_FORMS,
  NEUTRAL_FORM,
  CODE_FLASH_UNAVAILABLE,
  FORM_MODES,
  EVENT_TARGETS,
  normalizeForm,
  normalizeFormMode,
  normalizeEventName,
  eventTarget,
  isFlashCandidate,
  flashReady,
  resolveFormRequest,
  resolveModeRequest,
  createFormManager,
};
