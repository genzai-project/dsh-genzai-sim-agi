/**
 * GENZAI 桌宠 · 9 相位映射（P66-S3）
 *
 * GENZAI 主循环说话用「相位」，桌宠驱动用「状态」；这一层只做翻译，不碰渲染/网络：
 *   phase(thinking/tool/waiting/asking/helper/queued/done/failed/idle)
 *     → PetDriver 状态 + 矢量表情 + 停留时长
 *
 * 约束（BRIEF-S3）：
 *   · 状态切换 1.5s 内不重入；被冷却挡下的「最新相位」排队，冷却到了再补上，不丢；
 *   · done/failed 这类一次性相位到点自动回 idle，不卡在怪姿势；
 *   · 气泡不归这一层：状态气泡只走主进程 /state → showStatusBubble（P69 删掉旧 pet:bubble-show）；
 *   · 「被抓包」是事件不是相位：shy 1.2s → sleep 3s → idle，全程强制切换（脚本序列）；
 *   · 纯 JS（UMD），Node 可直接 require，测试不需要 Electron/DOM。
 *
 * 输入事件：外部（S6 真 supervisor）以后只需按 revision 调 `apply(phase)`。
 * 输出：{phase, expression, bubble?, cue?}；渲染层自己把 expression 交给矢量表情层。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PetPhase = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PHASES = Object.freeze([
    'thinking', 'tool', 'waiting', 'asking', 'helper', 'queued', 'done', 'failed', 'idle',
  ]);
  const PHASE_SET = new Set(PHASES);
  const EXPRESSIONS = Object.freeze([
    'normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots',
  ]);
  const EXPRESSION_SET = new Set(EXPRESSIONS);
  const DEBUG_EVENTS = Object.freeze(['caught']);

  const STATE_COOLDOWN_MS = 1500;
  const CAUGHT_SHY_MS = 1200;
  const CAUGHT_SLEEP_MS = 3000;

  /**
   * holdMs：一次性相位自动回 idle 的毫秒数（0=由 supervisor 后续给 idle）。
   * cue：进入相位时播的 MotionCue（引擎认识 jump/wave/shiver/poke/pat/land）。
   * 气泡/短句不在这里：主进程 /state → showStatusBubble 是唯一状态气泡通路。
   */
  const PHASE_MAP = Object.freeze({
    thinking: Object.freeze({ label: '思考', state: 'think', expression: 'dots', holdMs: 0 }),
    tool: Object.freeze({ label: '干活', state: 'work', expression: 'normal', holdMs: 0 }),
    waiting: Object.freeze({ label: '等你', state: 'wait', expression: 'normal', holdMs: 0 }),
    asking: Object.freeze({ label: '叫你', state: 'listen', expression: 'question', holdMs: 0 }),
    helper: Object.freeze({ label: '帮你', state: 'helper', expression: 'star', holdMs: 0 }),
    queued: Object.freeze({ label: '排队', state: 'queued', expression: 'dots', holdMs: 0 }),
    done: Object.freeze({ label: '完成', state: 'done', expression: 'star', holdMs: 2200, cue: 'jump', cueMs: 900 }),
    failed: Object.freeze({ label: '出错', state: 'failed', expression: 'sweat', holdMs: 2600, cue: 'shiver', cueMs: 1100 }),
    idle: Object.freeze({ label: '闲着', state: 'idle', expression: 'normal', holdMs: 0 }),
  });

  /** 被抓包两段的表情（事件序列，不是相位）。 */
  const CAUGHT_EXPRESSION = Object.freeze({ shy: 'blush', sleep: 'closed' });

  const clamp = (value, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  };

  function isPhase(name) {
    return PHASE_SET.has(String(name || ''));
  }

  function isExpression(name) {
    return EXPRESSION_SET.has(String(name || ''));
  }

  /** 气泡文本硬上限：120 字（码点按字符算，不按字节）。 */
  function clampBubbleText(text, max = 120) {
    const value = String(text === undefined || text === null ? '' : text).replace(/\r\n?/g, '\n').trim();
    const chars = Array.from(value);
    if (chars.length <= max) return value;
    return `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
  }

  /**
   * @param {object} options
   * @param {object} options.driver PetDriver（必需）
   * @param {number} [options.cooldownMs=1500]
   * @param {number} [options.now=0]
   */
  function createPhaseController(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const driver = opts.driver;
    if (!driver || typeof driver.input !== 'function') {
      throw new Error('PhaseController 需要 PetDriver');
    }
    const cooldownMs = clamp(opts.cooldownMs === undefined ? STATE_COOLDOWN_MS : opts.cooldownMs, 0, 60000);
    let now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
    let phase = 'idle';
    let expression = PHASE_MAP.idle.expression;
    let lastSwitchAt = -Infinity;
    let holdUntil = 0;
    let pending = null; // 被冷却挡下的最新相位
    let caught = null; // {start, stage:'shy'|'sleep', until}
    const stats = { switches: 0, cooldown: 0, caught: 0 };

    function applyState(entry, at, force) {
      const result = driver.input({
        type: 'state',
        state: entry.state,
        at,
        // 相位层的 1.5s 冷却已经过；这里强制放行，避免两层冷却互相打架。
        force: true,
      });
      if (entry.cue) {
        driver.input({
          type: 'cue',
          name: entry.cue,
          durationMs: entry.cueMs || 900,
          at,
          force,
        });
      }
      return result;
    }

    function cancelCaught() {
      caught = null;
    }

    /**
     * 切相位。force=true 只给调试/证据/脚本序列用（跳过 1.5s 冷却）。
     * @returns {{ok:boolean, changed?:boolean, queued?:boolean, phase:string, expression:string, code?:string}}
     */
    function apply(nextPhase, at, applyOpts) {
      const flag = applyOpts && typeof applyOpts === 'object' ? applyOpts : {};
      const name = String(nextPhase || '');
      const stamp = Number.isFinite(Number(at)) ? Number(at) : now;
      now = Math.max(now, stamp);
      if (!PHASE_SET.has(name)) {
        return { ok: false, code: 'PET_PHASE_UNKNOWN', phase, expression, error: `未知相位：${name}` };
      }
      if (caught) cancelCaught();
      const force = flag.force === true;
      if (name === phase && !force) {
        return { ok: true, changed: false, phase, expression };
      }
      if (!force && name !== phase && stamp - lastSwitchAt < cooldownMs) {
        pending = { phase: name, at: stamp };
        stats.cooldown += 1;
        return { ok: true, changed: false, queued: true, phase, expression, code: 'PET_PHASE_COOLDOWN' };
      }
      const entry = PHASE_MAP[name];
      applyState(entry, stamp, force);
      phase = name;
      expression = entry.expression;
      lastSwitchAt = stamp;
      holdUntil = entry.holdMs > 0 ? stamp + entry.holdMs : 0;
      stats.switches += 1;
      return { ok: true, changed: true, phase, expression };
    }

    /** 被抓包：shy 1.2s → sleep 3s → idle；强制序列，不受 1.5s 冷却影响。 */
    function playCaught(at) {
      const stamp = Number.isFinite(Number(at)) ? Number(at) : now;
      now = Math.max(now, stamp);
      pending = null;
      phase = 'caught';
      expression = CAUGHT_EXPRESSION.shy;
      lastSwitchAt = stamp;
      holdUntil = 0;
      caught = { start: stamp, stage: 'shy', until: stamp + CAUGHT_SHY_MS };
      stats.caught += 1;
      driver.input({ type: 'state', state: 'shy', at: stamp, force: true });
      driver.input({ type: 'cue', name: 'poke', durationMs: 700, at: stamp });
      return { ok: true, phase, expression, stage: 'shy' };
    }

    /**
     * 推进脚本序列/冷却补发/一次性相位回落。渲染层每帧调一次。
     * @returns {{phase:string, expression:string, changed:boolean, caught?:string}}
     */
    function tick(at) {
      const stamp = Number.isFinite(Number(at)) ? Number(at) : now;
      now = Math.max(now, stamp);
      let changed = false;
      if (caught) {
        if (caught.stage === 'shy' && stamp >= caught.until) {
          caught.stage = 'sleep';
          caught.until = stamp + CAUGHT_SLEEP_MS;
          expression = CAUGHT_EXPRESSION.sleep;
          phase = 'caught';
          driver.input({ type: 'state', state: 'sleep', at: stamp, force: true });
          changed = true;
        } else if (caught.stage === 'sleep' && stamp >= caught.until) {
          cancelCaught();
          apply('idle', stamp, { force: true });
          changed = true;
        }
        return { phase, expression, changed, caught: caught ? caught.stage : '' };
      }
      if (pending && stamp - lastSwitchAt >= cooldownMs) {
        const next = pending;
        pending = null;
        const result = apply(next.phase, stamp, { force: true });
        changed = result.changed === true;
      }
      if (holdUntil > 0 && stamp >= holdUntil) {
        holdUntil = 0;
        apply('idle', stamp, { force: true });
        changed = true;
      }
      return { phase, expression, changed, caught: '' };
    }

    return {
      apply,
      tick,
      playCaught,
      isCaught() {
        return Boolean(caught);
      },
      getPhase() {
        return phase;
      },
      getExpression() {
        return expression;
      },
      getPending() {
        return pending ? { ...pending } : null;
      },
      getStats() {
        return { ...stats, phase, expression, holding: holdUntil > 0 };
      },
      reset(at) {
        const start = Number.isFinite(Number(at)) ? Number(at) : now;
        now = start;
        phase = 'idle';
        expression = PHASE_MAP.idle.expression;
        lastSwitchAt = -Infinity;
        holdUntil = 0;
        pending = null;
        caught = null;
        stats.switches = 0;
        stats.cooldown = 0;
        stats.caught = 0;
      },
    };
  }

  return {
    PHASES,
    PHASE_MAP,
    EXPRESSIONS,
    DEBUG_EVENTS,
    STATE_COOLDOWN_MS,
    CAUGHT_SHY_MS,
    CAUGHT_SLEEP_MS,
    CAUGHT_EXPRESSION,
    isPhase,
    isExpression,
    clampBubbleText,
    createPhaseController,
  };
});
