/**
 * GENZAI 桌宠 · 动作链（P71-S4 R16）
 *
 * 纯逻辑解释器 + 内置动作链目录。不读时间、不碰 DOM/Electron、不发 IPC：
 * 主进程（pet-app/src/main.js）负责按 step 事件播动作/移动窗口，再把
 * 「一步动作播完 / 走到目标 / 被拖拽、菜单、全屏、锁屏、专注打断」喂回解释器。
 *
 * 契约来自 S3 的 `assets/pet-character/flash/rig/chains.json`（schema 1）：
 *   chain: { id, label?, form, interruptible?, timeoutMs?, returnTo?, steps[] }
 *   step : { id, action, move?, wait?, until?, timeoutMs?, interruptible?, ifCancelled?, notes? }
 *   common: { positionSpace, interruptOn[], onInterrupt, onError, onFormFallback, serial, maxTotalMs }
 *
 * 与 S3 原文件的关系：
 *   · 两条 flash 链（desk-corner-rice / wake-greet-sit）逐字段照抄；
 *   · 另加一条 pro 演示链（pro-fly-hover），让 pro 飞行在本阶段可单独验收；
 *   · 主进程可读取运行期 `data/pet/chains.json` 覆盖内置目录（同一校验器，坏文件回退内置并报 code）。
 *   · S5 接管「形态切换 / 2D 飞行移动 / 落点坐标」；本阶段把 to.anchor 解析成当前屏工作区 x，
 *     move.mode='fly' 只播动作不位移（见 R16 交接），不假装已经飞过。
 */
'use strict';

const CHAIN_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ACTION_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const UNTIL_TYPES = Object.freeze(['actionEnd', 'elapsedMs', 'positionReached', 'interrupt']);
const MOVE_MODES = Object.freeze(['walk', 'run', 'fly', 'none']);

/** 与 S3 chains.json 的 common 同口径。 */
const DEFAULT_COMMON = Object.freeze({
  positionSpace: 'screen-dip',
  interruptOn: Object.freeze([
    'user-drag', 'menu-open', 'fullscreen', 'lock-screen', 'focus-mode',
    'form-change', 'task-cancel', 'timeout', 'flash-unavailable',
  ]),
  onInterrupt: 'abort-chain',
  onError: 'stop-and-form-fallback',
  onFormFallback: 'pro',
  serial: true,
  maxTotalMs: 60000,
});

const FLASH_CHAIN_DESK_CORNER = Object.freeze({
  id: 'desk-corner-rice',
  label: '走到桌角 → 飞一段 → 落下 → 端盆 → 吃白饭 → 回待机',
  form: 'flash',
  interruptible: true,
  timeoutMs: 30000,
  returnTo: 'pro',
  steps: Object.freeze([
    Object.freeze({
      id: 'walk-to-desk', action: 'walk',
      move: Object.freeze({ mode: 'walk', to: Object.freeze({ anchor: 'desk-left-corner' }), speedPxS: 36 }),
      until: Object.freeze({ type: 'positionReached' }), timeoutMs: 8000,
      notes: '沿任务栏/桌面走到桌角；positionReached 由 S5 2D 移动上报',
    }),
    Object.freeze({
      id: 'takeoff-fly-land', action: 'fly',
      move: Object.freeze({ mode: 'fly', to: Object.freeze({ anchor: 'desk-right-corner' }), durationMs: 2200 }),
      until: Object.freeze({ type: 'actionEnd' }), timeoutMs: 4500,
      notes: 'fly 自带起飞/悬浮/落地；move 由 S5 叠 2D 位移；落地后位置在右桌角',
    }),
    Object.freeze({ id: 'lift-basin', action: 'basin-lift', until: Object.freeze({ type: 'actionEnd' }), timeoutMs: 2500 }),
    Object.freeze({
      id: 'eat-rice', action: 'eat-rice', until: Object.freeze({ type: 'elapsedMs', ms: 4200 }), timeoutMs: 5000,
      notes: '吃白饭循环动画；到时后由解释器切下一步（可在此触发“吃完”气泡事件）',
    }),
    Object.freeze({
      id: 'back-to-idle', action: 'idle', until: Object.freeze({ type: 'elapsedMs', ms: 1200 }), timeoutMs: 2000,
      ifCancelled: Object.freeze({ action: 'idle', returnTo: 'pro' }),
    }),
  ]),
});

const FLASH_CHAIN_WAKE_GREET = Object.freeze({
  id: 'wake-greet-sit',
  label: '起身 → 挥手 → 坐回打盹',
  form: 'flash',
  interruptible: true,
  timeoutMs: 12000,
  returnTo: 'pro',
  steps: Object.freeze([
    Object.freeze({
      id: 'stand-up', action: 'idle', until: Object.freeze({ type: 'elapsedMs', ms: 600 }), timeoutMs: 1000,
      notes: '从打盹/安静态起身（如当时是 sleep，先切 idle 过渡；S4/S5 可加淡入淡出）',
    }),
    Object.freeze({ id: 'wave', action: 'wave', until: Object.freeze({ type: 'actionEnd' }), timeoutMs: 2500 }),
    Object.freeze({
      id: 'pat-nod', action: 'pat', until: Object.freeze({ type: 'elapsedMs', ms: 1600 }), timeoutMs: 2500,
      notes: '可选：被摸式点头/眯眼笑，给主人回应',
    }),
    Object.freeze({
      id: 'sit-back-nap', action: 'sleep', until: Object.freeze({ type: 'elapsedMs', ms: 2400 }), timeoutMs: 3000,
      ifCancelled: Object.freeze({ action: 'idle', returnTo: 'pro' }),
    }),
  ]),
});

/** S4 加的 pro 演示链：走通「飞 → 悬停 → 回待机」，不依赖 S5 的 2D 位移与换形。 */
const PRO_CHAIN_FLY_HOVER = Object.freeze({
  id: 'pro-fly-hover',
  label: '起飞 → 悬停一会儿 → 回待机',
  form: 'pro',
  interruptible: true,
  timeoutMs: 12000,
  returnTo: 'pro',
  steps: Object.freeze([
    Object.freeze({ id: 'takeoff', action: 'fly', until: Object.freeze({ type: 'elapsedMs', ms: 3900 }), timeoutMs: 5000 }),
    Object.freeze({ id: 'hover', action: 'fly-hover', until: Object.freeze({ type: 'elapsedMs', ms: 2400 }), timeoutMs: 4000 }),
    Object.freeze({
      id: 'back-to-idle', action: 'idle', until: Object.freeze({ type: 'elapsedMs', ms: 600 }), timeoutMs: 1500,
      ifCancelled: Object.freeze({ action: 'idle', returnTo: 'pro' }),
    }),
  ]),
});

const DEFAULT_CHAINS = Object.freeze([
  FLASH_CHAIN_DESK_CORNER,
  FLASH_CHAIN_WAKE_GREET,
  PRO_CHAIN_FLY_HOVER,
]);

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function numOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 内置目录文档（每次返回新对象，调用方可改，不会污染常量）。 */
function getDefaultChainDoc() {
  return {
    schema: 1,
    version: 1,
    common: { ...DEFAULT_COMMON, interruptOn: [...DEFAULT_COMMON.interruptOn] },
    chains: JSON.parse(JSON.stringify(DEFAULT_CHAINS)),
  };
}

/** 校验链文档；返回错误字符串数组（空 = 合法）。不抛异常。 */
function validateChainDoc(raw) {
  const errors = [];
  const doc = asObject(raw);
  if (!doc) return ['chains 文档不是对象'];
  if (doc.schema !== undefined && Number(doc.schema) !== 1) errors.push('schema 必须是 1');
  const common = asObject(doc.common) || {};
  const maxTotal = numOr(common.maxTotalMs, DEFAULT_COMMON.maxTotalMs);
  if (!(maxTotal > 0)) errors.push('common.maxTotalMs 必须 > 0');
  if (common.onError !== undefined && common.onError !== 'stop-and-form-fallback') {
    errors.push('common.onError 只支持 stop-and-form-fallback');
  }
  const chains = Array.isArray(doc.chains) ? doc.chains : [];
  if (!chains.length) errors.push('chains 为空');
  const seenChainIds = new Set();
  for (let index = 0; index < chains.length; index += 1) {
    const chain = asObject(chains[index]);
    if (!chain) { errors.push(`chains[${index}] 不是对象`); continue; }
    const cid = String(chain.id || '');
    if (!CHAIN_ID_RE.test(cid)) errors.push(`chains[${index}].id 非法：${cid || '（空）'}`);
    else if (seenChainIds.has(cid)) errors.push(`链 id 重复：${cid}`);
    seenChainIds.add(cid);
    if (chain.form !== undefined && !/^[a-z][a-z0-9-]{0,15}$/.test(String(chain.form))) {
      errors.push(`链 ${cid} 的 form 非法`);
    }
    if (chain.timeoutMs !== undefined && !(Number(chain.timeoutMs) > 0)) errors.push(`链 ${cid} 的 timeoutMs 必须 > 0`);
    if (chain.returnTo !== undefined && !/^[a-z][a-z0-9-]{0,15}$/.test(String(chain.returnTo))) {
      errors.push(`链 ${cid} 的 returnTo 非法`);
    }
    const steps = Array.isArray(chain.steps) ? chain.steps : [];
    if (!steps.length) { errors.push(`链 ${cid} 没有步骤`); continue; }
    const seenStepIds = new Set();
    for (let si = 0; si < steps.length; si += 1) {
      const step = asObject(steps[si]);
      if (!step) { errors.push(`链 ${cid} 的 steps[${si}] 不是对象`); continue; }
      const sid = String(step.id || '');
      if (!sid) errors.push(`链 ${cid} 的 steps[${si}] 缺 id`);
      else if (seenStepIds.has(sid)) errors.push(`链 ${cid} 的步骤 id 重复：${sid}`);
      seenStepIds.add(sid);
      const action = String(step.action || '');
      if (!ACTION_ID_RE.test(action)) errors.push(`链 ${cid}/${sid || si} 的 action 非法：${action || '（空）'}`);
      const until = asObject(step.until);
      if (step.until !== undefined) {
        if (!until || !UNTIL_TYPES.includes(String(until.type))) {
          errors.push(`链 ${cid}/${sid || si} 的 until.type 非法`);
        } else if (until.type === 'elapsedMs' && !(Number(until.ms) >= 0)) {
          errors.push(`链 ${cid}/${sid || si} 的 until.ms 必须 ≥ 0`);
        }
      }
      if (step.timeoutMs !== undefined && !(Number(step.timeoutMs) > 0)) errors.push(`链 ${cid}/${sid || si} 的 timeoutMs 必须 > 0`);
      if (step.wait !== undefined && !(Number(step.wait) >= 0)) errors.push(`链 ${cid}/${sid || si} 的 wait 必须 ≥ 0`);
      const move = asObject(step.move);
      if (step.move !== undefined) {
        if (!move) errors.push(`链 ${cid}/${sid || si} 的 move 不是对象`);
        else {
          if (move.mode !== undefined && !MOVE_MODES.includes(String(move.mode))) {
            errors.push(`链 ${cid}/${sid || si} 的 move.mode 非法`);
          }
          const to = asObject(move.to);
          if (move.to !== undefined) {
            if (!to) errors.push(`链 ${cid}/${sid || si} 的 move.to 不是对象`);
            else {
              const hasXY = Number.isFinite(Number(to.x)) && Number.isFinite(Number(to.y));
              const hasAnchor = typeof to.anchor === 'string' && to.anchor.length > 0;
              if (!hasXY && !hasAnchor) errors.push(`链 ${cid}/${sid || si} 的 move.to 需要 {x,y} 或 {anchor}`);
            }
          }
        }
      }
      if (step.ifCancelled !== undefined) {
        const ic = asObject(step.ifCancelled);
        if (!ic) errors.push(`链 ${cid}/${sid || si} 的 ifCancelled 不是对象`);
        else if (ic.action !== undefined && !ACTION_ID_RE.test(String(ic.action))) {
          errors.push(`链 ${cid}/${sid || si} 的 ifCancelled.action 非法`);
        }
      }
    }
  }
  return errors;
}

/** 主循环/页面用的 motion 值：pose motion='chain:<id>'。 */
function chainMotionIds(doc) {
  const source = asObject(doc) && Array.isArray(doc.chains) ? doc.chains : DEFAULT_CHAINS;
  return source.map((chain) => `chain:${String(chain.id || '')}`);
}

function chainIdFromMotion(motion) {
  const text = String(motion || '').trim().toLowerCase();
  if (!text.startsWith('chain:')) return '';
  return text.slice(6);
}

function findChain(doc, chainId) {
  const chains = asObject(doc) && Array.isArray(doc.chains) ? doc.chains : [];
  return chains.find((chain) => chain && chain.id === chainId) || null;
}

/**
 * 创建解释器。
 * @param {object} options
 *   · doc：链文档（缺省内置）
 *   · now：() => ms（缺省 Date.now）
 *   · hooks：{ onEvent(event) } 纯回调，可缺省（用 takeEvents 取）
 * @returns {{
 *   start(chainId, opts?): object, advance(now?): object, notify(event): object,
 *   interrupt(reason, opts?): object, status(now?): object,
 *   takeEvents(): object[], isActive(): boolean, remainingMs(now?): number
 * }}
 */
function createChainInterpreter(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const doc = asObject(opts.doc) && Array.isArray(opts.doc.chains) ? opts.doc : getDefaultChainDoc();
  const common = asObject(doc.common) || DEFAULT_COMMON;
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const hooks = asObject(opts.hooks) || {};
  const pending = [];
  let active = null;

  function emit(event) {
    const evt = { ...event, at: typeof clock === 'function' ? clock() : Date.now() };
    pending.push(evt);
    if (pending.length > 64) pending.splice(0, pending.length - 64);
    if (typeof hooks.onEvent === 'function') {
      try { hooks.onEvent(evt); } catch { /* 主进程回调失败不能卡死解释器 */ }
    }
    return evt;
  }

  function totalLimitFor(chain) {
    const chainLimit = numOr(chain.timeoutMs, 0);
    const commonLimit = numOr(common.maxTotalMs, DEFAULT_COMMON.maxTotalMs);
    const values = [chainLimit, commonLimit].filter((value) => value > 0);
    return values.length ? Math.min(...values) : DEFAULT_COMMON.maxTotalMs;
  }

  function enterStep(stepIndex, now) {
    const chain = active.chain;
    const step = chain.steps[stepIndex];
    active.stepIndex = stepIndex;
    active.stepStartedAt = now;
    active.actionEnded = false;
    active.positionReached = false;
    emit({
      type: 'step-start',
      chainId: chain.id,
      stepIndex,
      stepId: String(step.id || ''),
      action: String(step.action),
      move: step.move ? JSON.parse(JSON.stringify(step.move)) : null,
      until: step.until ? JSON.parse(JSON.stringify(step.until)) : null,
      timeoutMs: numOr(step.timeoutMs, 0),
    });
  }

  function finish(reason, extra) {
    const current = active;
    active = null;
    if (!current) return { ok: true, active: false, reason: reason || 'idle' };
    const chain = current.chain;
    const step = chain.steps[current.stepIndex] || {};
    const payload = {
      ok: true,
      active: false,
      chainId: chain.id,
      reason,
      stepIndex: current.stepIndex,
      stepId: String(step.id || ''),
      returnTo: String(chain.returnTo || ''),
      ifCancelled: step.ifCancelled ? JSON.parse(JSON.stringify(step.ifCancelled)) : null,
      elapsedMs: Math.max(0, numOr(clock(), 0) - current.startedAt),
      ...(extra && typeof extra === 'object' ? extra : {}),
    };
    emit({ type: 'chain-end', ...payload });
    return payload;
  }

  function start(chainId, startOptions) {
    const wanted = String(chainId || '');
    if (active) {
      return { ok: false, active: true, code: 'PET_CHAIN_BUSY', error: '已经有一条动作链在跑', hint: '等它结束，或先打断它' };
    }
    const chain = findChain(doc, wanted);
    if (!chain) {
      const ids = (Array.isArray(doc.chains) ? doc.chains : []).map((item) => String(item.id || '')).filter(Boolean);
      return { ok: false, code: 'PET_CHAIN_UNKNOWN', error: `未知动作链：${wanted || '（空）'}`, hint: ids.join('/') || '（没有可用链）' };
    }
    const startOpts = asObject(startOptions) || {};
    if (chain.form) {
      const currentForm = String(startOpts.form || '');
      if (currentForm && String(chain.form) !== currentForm) {
        return {
          ok: false, code: 'PET_CHAIN_FORM_MISMATCH',
          error: `这条动作链需要 ${chain.form} 形态，当前是 ${currentForm}`,
          hint: '切到对应形态后再试（形态切换在 S5 接入）', chainId: chain.id, form: chain.form, currentForm,
        };
      }
    }
    const available = startOpts.availableActions;
    const isAvailable = (action) => {
      if (available === undefined || available === null) return true;
      if (typeof available === 'function') return available(action) === true;
      if (available instanceof Set) return available.has(action);
      if (Array.isArray(available)) return available.includes(action);
      if (typeof available === 'object') return Object.prototype.hasOwnProperty.call(available, action);
      return true;
    };
    for (let index = 0; index < chain.steps.length; index += 1) {
      const step = chain.steps[index];
      if (!isAvailable(String(step.action))) {
        return {
          ok: false, code: 'PET_CHAIN_ACTION_UNAVAILABLE',
          error: `当前形态/皮肤没有动作「${step.action}」`,
          hint: `第 ${index + 1} 步 ${String(step.id || '')} 无法播放；换形态或换链`,
          chainId: chain.id, stepIndex: index, stepId: String(step.id || ''), action: String(step.action),
        };
      }
    }
    const now = numOr(startOpts.now, clock());
    active = {
      chain,
      stepIndex: -1,
      startedAt: now,
      stepStartedAt: now,
      actionEnded: false,
      positionReached: false,
      stepCount: chain.steps.length,
      totalLimitMs: totalLimitFor(chain),
    };
    enterStep(0, now);
    return { ok: true, active: true, chainId: chain.id, form: String(chain.form || ''), steps: chain.steps.length, totalLimitMs: active.totalLimitMs };
  }

  function advance(nowInput) {
    const now = numOr(nowInput, clock());
    if (!active) return { ok: true, active: false };
    const chain = active.chain;
    const step = chain.steps[active.stepIndex] || {};
    if (now - active.startedAt >= active.totalLimitMs) {
      return finish('timeout', { code: 'PET_CHAIN_TIMEOUT', interruptReason: 'timeout' });
    }
    const waitMs = numOr(step.wait, 0);
    if (now - active.stepStartedAt < waitMs) {
      return { ok: true, active: true, chainId: chain.id, stepIndex: active.stepIndex, waiting: true };
    }
    const stepTimeout = numOr(step.timeoutMs, 0);
    if (stepTimeout > 0 && now - active.stepStartedAt >= stepTimeout) {
      return finish('timeout', { code: 'PET_CHAIN_STEP_TIMEOUT', interruptReason: 'timeout' });
    }
    const until = asObject(step.until) || { type: 'actionEnd' };
    const type = String(until.type || 'actionEnd');
    let complete = false;
    if (type === 'actionEnd') complete = active.actionEnded === true;
    else if (type === 'elapsedMs') complete = (now - active.stepStartedAt) >= numOr(until.ms, waitMs);
    else if (type === 'positionReached') complete = active.positionReached === true;
    else if (type === 'interrupt') complete = false;
    if (!complete) {
      return { ok: true, active: true, chainId: chain.id, stepIndex: active.stepIndex, stepId: String(step.id || '') };
    }
    if (active.stepIndex + 1 >= chain.steps.length) {
      return finish('done', { code: 'PET_CHAIN_DONE' });
    }
    enterStep(active.stepIndex + 1, now);
    return { ok: true, active: true, chainId: chain.id, stepIndex: active.stepIndex, stepId: String(chain.steps[active.stepIndex].id || '') };
  }

  function notify(event) {
    if (!active) return { ok: false, code: 'PET_CHAIN_IDLE' };
    const src = event && typeof event === 'object' ? event : { type: String(event || '') };
    const type = String(src.type || '');
    if (src.stepIndex !== undefined && Number(src.stepIndex) !== active.stepIndex) {
      return { ok: false, code: 'PET_CHAIN_STALE_EVENT', stepIndex: active.stepIndex };
    }
    if (type === 'actionEnd') active.actionEnded = true;
    else if (type === 'positionReached') active.positionReached = true;
    else return { ok: false, code: 'PET_CHAIN_EVENT_UNKNOWN' };
    return advance(numOr(src.now, clock()));
  }

  function interrupt(reason, interruptOptions) {
    if (!active) return { ok: false, code: 'PET_CHAIN_IDLE' };
    const why = String(reason || 'interrupted');
    const chain = active.chain;
    const step = chain.steps[active.stepIndex] || {};
    const iopts = asObject(interruptOptions) || {};
    // 超时 / 形态失效 / 任务撤销 / 错误永远能打断；其余按链/步骤的 interruptible。
    const hard = ['timeout', 'flash-unavailable', 'form-change', 'task-cancel', 'error', 'whale', 'quiet', 'override']
      .includes(why) || iopts.force === true;
    const allowed = hard || (chain.interruptible !== false && step.interruptible !== false);
    if (!allowed) {
      emit({ type: 'interrupt-ignored', chainId: chain.id, stepIndex: active.stepIndex, reason: why });
      return { ok: false, active: true, code: 'PET_CHAIN_LOCKED', error: '这一步不允许被打断', reason: why };
    }
    return finish('interrupted', {
      code: why === 'timeout' ? 'PET_CHAIN_TIMEOUT' : 'PET_CHAIN_INTERRUPTED',
      interruptReason: why,
    });
  }

  function status(nowInput) {
    const now = numOr(nowInput, clock());
    if (!active) return { active: false };
    const chain = active.chain;
    const step = chain.steps[active.stepIndex] || {};
    return {
      active: true,
      chainId: chain.id,
      form: String(chain.form || ''),
      stepIndex: active.stepIndex,
      stepId: String(step.id || ''),
      action: String(step.action || ''),
      stepElapsedMs: Math.max(0, now - active.stepStartedAt),
      stepTimeoutMs: numOr(step.timeoutMs, 0),
      elapsedMs: Math.max(0, now - active.startedAt),
      totalLimitMs: active.totalLimitMs,
      remainingMs: Math.max(0, active.totalLimitMs - (now - active.startedAt)),
    };
  }

  return {
    start,
    advance,
    notify,
    interrupt,
    status,
    isActive: () => Boolean(active),
    remainingMs: (nowInput) => status(nowInput).active ? Math.max(0, status(nowInput).remainingMs) : 0,
    takeEvents() {
      const out = pending.splice(0, pending.length);
      return out;
    },
  };
}

module.exports = {
  DEFAULT_COMMON,
  DEFAULT_CHAINS,
  UNTIL_TYPES,
  MOVE_MODES,
  getDefaultChainDoc,
  validateChainDoc,
  chainMotionIds,
  chainIdFromMotion,
  findChain,
  createChainInterpreter,
};
