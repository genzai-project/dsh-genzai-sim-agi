/**
 * GENZAI 桌宠 · PetDriver（P66-S2）
 *
 * 纯 JS 状态机 + 动作导演：输入宿主状态/指针/点击/拖拽，输出 §13.6 的 `Pose` 与
 * `MotionCue`。渲染后端只认 Pose/Cue，不认识状态机；因此这里可单测、可回放，
 * 也不会把“什么时候动/怎么收”写死在 WebGL 代码里。
 *
 * 状态：idle / listen / think / work / wait / happy / shy / surprised / sleep / drag / hide
 * 安全：动作有冷却、包络和硬上限；任何动作结束回 idle；10 分钟模拟无 NaN/无越界；
 *       隐藏时冻结；`prefers-reduced-motion` 交给 MotionDirector 降幅。
 *
 * 输入事件（均带可选 `at`，默认用上一次 tick 的时间）：
 *   {type:'state', state} / {type:'pointer', x, y, active}
 *   {type:'click', region:'head'|'body'|'tail'} / {type:'double'}
 *   {type:'drag-start'} / {type:'drag-move', dx, dy} / {type:'drag-end'}
 *   {type:'visibility', hidden} / {type:'scene', name}
 * 输出：tick(now) -> {pose, cues:[MotionCue]}
 */
(function (root, factory) {
  const api = factory(typeof globalThis !== 'undefined' ? globalThis : root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PetDriver = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function (global) {
  'use strict';

  const STATES = Object.freeze([
    'idle', 'listen', 'think', 'work', 'wait', 'happy', 'shy', 'surprised', 'sleep', 'drag', 'hide',
    // P66-S3：9 相位里的 done/failed/helper/queued 有各自的体态/表情，不硬塞进 work/wait。
    'done', 'failed', 'helper', 'queued',
  ]);
  const STATE_SET = new Set(STATES);
  const EXPRESSIONS = Object.freeze([
    'normal', 'closed', 'open', 'blush', 'sweat', 'star', 'question', 'dots',
  ]);
  const EXPRESSION_SET = new Set(EXPRESSIONS);
  const SLEEP_AFTER_MS = 120000;
  /** 外部状态切换冷却：同一状态 1.5s 内不重入（脚本序列用 force 跳过）。 */
  const STATE_COOLDOWN_MS = 1500;
  const COOLDOWN_MS = Object.freeze({ pat: 550, poke: 380, double: 420 });
  const DURATION_MS = Object.freeze({ pat: 900, poke: 800, land: 520, wave: 900, blinkHold: 2000, dragHold: 2500 });
  const CUE_PRIORITY = Object.freeze({ pat: 2, poke: 2, jump: 2, land: 2, wave: 2, sleep: 1, wake: 2, shiver: 2, cue: 2 });
  /** 表情：状态 → 矢量表情名（渲染层画脸红/流汗/星星/问号/省略号；闭眼/张嘴由 Pose 驱动）。 */
  const EXPRESSION_BY_STATE = Object.freeze({
    idle: 'normal', listen: 'normal', think: 'dots', work: 'normal', wait: 'normal',
    happy: 'star', shy: 'blush', surprised: 'open', sleep: 'closed', drag: 'normal', hide: 'normal',
    done: 'star', failed: 'sweat', helper: 'star', queued: 'dots',
  });
  /** 相位体态的小幅偏移（不替代 MotionDirector，只是让 9 相位互相看得出差别）。 */
  const STATE_NUDGE = Object.freeze({
    think: { gazeX: -0.14, gazeY: -0.26, lean: 0.004 },
    work: { gazeX: 0.04, gazeY: 0.12, mouth: 0.05 },
    wait: { gazeX: 0, gazeY: -0.06, lean: 0.003 },
    listen: { gazeX: 0, gazeY: -0.08, lean: 0.006 },
    helper: { gazeX: 0, gazeY: -0.14, mouth: 0.08 },
    queued: { gazeX: 0, gazeY: 0.22, lean: -0.004 },
    done: { gazeX: 0, gazeY: -0.1 },
    failed: { gazeX: 0, gazeY: -0.04 },
    happy: { gazeX: 0, gazeY: -0.06 },
    shy: { gazeX: 0.18, gazeY: 0.12 },
    surprised: { gazeX: 0, gazeY: -0.1 },
  });


  const clamp = (value, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  };
  const clamp01 = (value) => clamp(value, 0, 1);

  function smoothstep(a, b, x) {
    const t = clamp01((x - a) / (b - a || 1e-6));
    return t * t * (3 - 2 * t);
  }

  function cue(name, durationMs, priority, loop) {
    return {
      name: String(name),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
      loop: loop === true,
      blendInMs: 60,
      blendOutMs: 300,
      priority: Number(priority) || CUE_PRIORITY[name] || 1,
    };
  }

  /** A pose that is always legal; used before the first tick and as a NaN fallback. */
  function safePose() {
    return {
      mood: 'idle',
      expression: 'normal',
      gaze: { x: 0, y: 0 },
      breath: 0,
      blink: 0,
      mouth: 0,
      tail: 0,
      lean: 0,
      squash: 0,
      lag: { x: 0, y: 0 },
      opacity: 1,
    };
  }

  function sanitizePose(source) {
    const src = source && typeof source === 'object' ? source : {};
    const gaze = src.gaze && typeof src.gaze === 'object' ? src.gaze : {};
    const lag = src.lag && typeof src.lag === 'object' ? src.lag : {};
    return {
      mood: STATES.includes(String(src.mood)) ? String(src.mood) : 'idle',
      expression: EXPRESSION_SET.has(String(src.expression)) ? String(src.expression) : 'normal',
      gaze: { x: clamp(gaze.x, -1, 1), y: clamp(gaze.y, -1, 1) },
      breath: clamp(src.breath, -1, 1),
      blink: clamp01(src.blink),
      mouth: clamp01(src.mouth),
      tail: clamp(src.tail, -1, 1),
      lean: clamp(src.lean, -0.03, 0.03),
      squash: clamp01(src.squash),
      lag: { x: clamp(lag.x, -0.05, 0.05), y: clamp(lag.y, -0.05, 0.05) },
      opacity: clamp(src.opacity, 0.2, 1),
    };
  }

  function finitePose(pose) {
    const flat = [
      pose.gaze.x, pose.gaze.y, pose.breath, pose.blink, pose.mouth,
      pose.tail, pose.lean, pose.squash, pose.lag.x, pose.lag.y, pose.opacity,
    ];
    return flat.every((value) => Number.isFinite(value));
  }

  /**
   * @param {object} [options]
   * @param {number} [options.seed]
   * @param {number} [options.sleepAfterMs]
   * @param {boolean} [options.reducedMotion]
   * @param {object} [options.motion] MotionDirector instance (defaults to PetMotion)
   */
  function createPetDriver(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const motionApi = opts.motionApi
      || (typeof require === 'function' && typeof module === 'object' ? require('./motion-director.js') : null)
      || (global && global.PetMotion ? global.PetMotion : null);
    const motion = opts.motion
      || (motionApi && motionApi.createMotionDirector
        ? motionApi.createMotionDirector({ seed: opts.seed, reducedMotion: opts.reducedMotion })
        : null);
    if (!motion) throw new Error('PetDriver 需要 MotionDirector（先加载 motion-director.js）');
    let reducedMotion = opts.reducedMotion === true;

    const sleepAfterMs = clamp(opts.sleepAfterMs === undefined ? SLEEP_AFTER_MS : opts.sleepAfterMs, 1000, 3600000);
    let now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : 0;
    let lastTickAt = null;
    let lastInputAt = 0;
    let baseState = 'idle';
    let state = 'idle';
    let sleeping = false;
    let dragging = false;
    let hidden = false;
    let transient = null;
    let lastPatAt = -Infinity;
    let lastPokeAt = -Infinity;
    let lastDoubleAt = -Infinity;
    let lastStateChangeAt = -Infinity;
    let pose = safePose();
    const pointer = { x: 0.5, y: 0.5, active: false };
    const lag = { x: 0, y: 0 };
    const lagVelocity = { x: 0, y: 0 };
    const lagTarget = { x: 0, y: 0 };
    const pendingCues = [];
    const stats = { transitions: 0, ticks: 0, errors: 0, cues: 0, blinks: 0, wakes: 0 };

    function stamp(event) {
      if (event && Number.isFinite(Number(event.at))) now = Number(event.at);
      return now;
    }

    function enter(next, reason) {
      if (!STATE_SET.has(next) || next === state) return false;
      state = next;
      stats.transitions += 1;
      if (reason === 'sleep') pendingCues.push(cue('sleep', 0, CUE_PRIORITY.sleep, true));
      if (reason === 'wake') {
        stats.wakes += 1;
        pendingCues.push(cue('wake', 500, CUE_PRIORITY.wake, false));
      }
      return true;
    }

    function desiredState() {
      if (hidden) return 'hide';
      if (transient) return transient.state;
      if (dragging) return 'drag';
      if (sleeping) return 'sleep';
      return baseState;
    }

    function wake() {
      if (!sleeping) return;
      sleeping = false;
      if (baseState === 'sleep') baseState = 'idle';
      motion.reset(now);
      enter(desiredState(), 'wake');
    }

    function trigger(kind, at, durationOverride) {
      const kindDuration = durationOverride || DURATION_MS[kind] || 800;
      let nextState = 'idle';
      if (kind === 'pat') nextState = 'happy';
      else if (kind === 'poke') nextState = 'surprised';
      else if (kind === 'wave') nextState = 'happy';
      else if (kind === 'blinkHold' || kind === 'dragHold') nextState = 'idle';
      if (kind === 'dragHold') nextState = 'drag';
      transient = { kind, state: nextState, start: at, duration: kindDuration };
      if (kind === 'pat') pendingCues.push(cue('pat', kindDuration, CUE_PRIORITY.pat, false));
      if (kind === 'poke') {
        pendingCues.push(cue('poke', kindDuration, CUE_PRIORITY.poke, false));
        pendingCues.push(cue('jump', Math.min(650, kindDuration), CUE_PRIORITY.jump, false));
      }
      if (kind === 'wave') pendingCues.push(cue('wave', kindDuration, CUE_PRIORITY.wave, false));
      if (kind === 'land') pendingCues.push(cue('land', kindDuration, CUE_PRIORITY.land, false));
      enter(desiredState(), kind);
      return true;
    }

    function applyScene(name, at) {
      transient = null;
      dragging = false;
      sleeping = false;
      hidden = false;
      lag.x = 0;
      lag.y = 0;
      lagVelocity.x = 0;
      lagVelocity.y = 0;
      lagTarget.x = 0;
      lagTarget.y = 0;
      if (name === 'sleep') {
        sleeping = true;
        baseState = 'sleep';
        enter('sleep', 'sleep');
        return;
      }
      baseState = 'idle';
      if (name === 'idle') {
        enter('idle', 'scene');
        return;
      }
      if (name === 'blink') {
        trigger('blinkHold', at, 2600);
        return;
      }
      if (name === 'pat' || name === 'poke') {
        trigger(name, at, 2600);
        return;
      }
      if (name === 'drag') {
        transient = { kind: 'dragHold', state: 'drag', start: at, duration: 2600 };
        lagTarget.x = 0.03;
        lagTarget.y = -0.012;
        enter('drag', 'scene');
        return;
      }
      // Unknown scene: settle to idle.
      enter('idle', 'scene');
    }

    /**
     * @param {object} event
     * @returns {{ok:boolean,state?:string,code?:string}}
     */
    function input(event) {
      if (!event || typeof event !== 'object') return { ok: false, code: 'PET_INPUT_INVALID' };
      const type = String(event.type || '');
      const at = stamp(event);
      if (type !== 'tick' && type !== 'visibility') lastInputAt = at;
      if (type === 'state') {
        const next = String(event.state || '');
        if (!STATE_SET.has(next)) return { ok: false, code: 'PET_STATE_UNKNOWN' };
        // S3：外部相位切换 1.5s 内不重入；脚本/调试/证据用 force 跳过。
        if (event.force !== true && next !== baseState && at - lastStateChangeAt < STATE_COOLDOWN_MS) {
          return { ok: false, code: 'PET_STATE_COOLDOWN', state };
        }
        baseState = next;
        lastStateChangeAt = at;
        sleeping = next === 'sleep';
        if (!sleeping) hidden = false;
        if (sleeping && !transient) enter('sleep', 'sleep');
        else if (!sleeping) enter(desiredState(), 'state');
        return { ok: true, state: state };
      }
      if (type === 'cue') {
        // 相位短片段的显式 cue（jump/shiver/wave…）；只接受安全名字，不播任意脚本。
        const name = String(event.name || '').slice(0, 24);
        if (!/^[a-z][a-z0-9-]{0,23}$/.test(name)) return { ok: false, code: 'PET_CUE_INVALID' };
        pendingCues.push(cue(name, event.durationMs, event.priority, event.loop === true));
        return { ok: true, state };
      }
      if (type === 'pointer') {
        pointer.x = clamp(event.x, 0, 1);
        pointer.y = clamp(event.y, 0, 1);
        pointer.active = event.active !== false;
        wake();
        return { ok: true };
      }
      if (type === 'click') {
        wake();
        const region = String(event.region || 'body');
        if (region === 'head') {
          if (at - lastPatAt < COOLDOWN_MS.pat) return { ok: false, code: 'PET_COOLDOWN' };
          lastPatAt = at;
          trigger('pat', at);
        } else {
          if (at - lastPokeAt < COOLDOWN_MS.poke) return { ok: false, code: 'PET_COOLDOWN' };
          lastPokeAt = at;
          trigger('poke', at);
        }
        return { ok: true, state };
      }
      if (type === 'double') {
        wake();
        if (at - lastDoubleAt < COOLDOWN_MS.double) return { ok: false, code: 'PET_COOLDOWN' };
        lastDoubleAt = at;
        trigger('wave', at);
        return { ok: true, state };
      }
      if (type === 'drag-start') {
        wake();
        dragging = true;
        lag.x = 0;
        lag.y = 0;
        lagVelocity.x = 0;
        lagVelocity.y = 0;
        lagTarget.x = 0;
        lagTarget.y = 0;
        enter('drag', 'drag');
        return { ok: true, state };
      }
      if (type === 'drag-move') {
        const dx = clamp(event.dx, -200, 200);
        const dy = clamp(event.dy, -200, 200);
        lagTarget.x = clamp(-dx * 0.0016, -0.04, 0.04);
        lagTarget.y = clamp(-dy * 0.0016, -0.04, 0.04);
        return { ok: true };
      }
      if (type === 'drag-end') {
        const wasDragging = dragging;
        dragging = false;
        lagTarget.x = 0;
        lagTarget.y = 0;
        if (wasDragging) trigger('land', at);
        return { ok: true, state };
      }
      if (type === 'visibility') {
        hidden = event.hidden === true;
        if (hidden && dragging) {
          dragging = false;
          lagTarget.x = 0;
          lagTarget.y = 0;
        }
        enter(desiredState(), 'visibility');
        return { ok: true, state };
      }
      if (type === 'scene') {
        applyScene(String(event.name || 'idle'), at);
        return { ok: true, state };
      }
      return { ok: false, code: 'PET_INPUT_UNKNOWN' };
    }

    function updateSpring(dt) {
      const dtSec = dt / 1000;
      if (!dragging && (!transient || transient.kind !== 'dragHold')) {
        lagTarget.x = 0;
        lagTarget.y = 0;
      }
      const stiffness = 90;
      const damping = Math.pow(0.82, dt / 16);
      lagVelocity.x += (lagTarget.x - lag.x) * stiffness * dtSec;
      lagVelocity.y += (lagTarget.y - lag.y) * stiffness * dtSec;
      lagVelocity.x *= damping;
      lagVelocity.y *= damping;
      lag.x = clamp(lag.x + lagVelocity.x * dtSec, -0.05, 0.05);
      lag.y = clamp(lag.y + lagVelocity.y * dtSec, -0.05, 0.05);
      if (Math.abs(lag.x) < 0.0002 && Math.abs(lagVelocity.x) < 0.0002) {
        lag.x = 0;
        lagVelocity.x = 0;
      }
      if (Math.abs(lag.y) < 0.0002 && Math.abs(lagVelocity.y) < 0.0002) {
        lag.y = 0;
        lagVelocity.y = 0;
      }
    }

    function transientPose(at) {
      if (!transient) return null;
      const p = clamp01((at - transient.start) / Math.max(1, transient.duration));
      const inRamp = smoothstep(0, 0.08, p);
      const outRamp = 1 - smoothstep(0.5, 1, p);
      const envelope = inRamp * outRamp;
      if (transient.kind === 'pat') {
        return {
          squash: 0.55 * envelope,
          blink: p < 0.55 ? 1 : null,
          mood: 'happy',
          expression: 'closed',
          tail: null,
          gazeY: -0.18 * envelope,
        };
      }
      if (transient.kind === 'poke') {
        return {
          squash: 0.12 * envelope,
          mouth: 0.35 * envelope * (0.65 + 0.35 * Math.sin(at / 45)),
          blink: 0,
          mood: 'surprised',
          expression: 'open',
          gazeY: -0.22 * envelope,
        };
      }
      if (transient.kind === 'land') {
        return {
          squash: 0.4 * (1 - p) * (0.55 + 0.45 * Math.cos(p * Math.PI * 2)),
          mood: 'idle',
          expression: 'normal',
        };
      }
      if (transient.kind === 'wave') {
        return {
          mood: 'happy',
          expression: 'normal',
          leanAdd: 0.012 * Math.sin(p * Math.PI * 2) * envelope,
          gazeY: -0.1 * envelope,
        };
      }
      if (transient.kind === 'blinkHold') {
        return { blink: 1, mood: 'idle', expression: 'closed' };
      }
      if (transient.kind === 'dragHold') {
        return { mood: 'drag', expression: 'normal', leanAdd: 0.02 * envelope };
      }
      return null;
    }

    /**
     * Advance the driver and produce a pose. The caller owns rAF.
     * @param {number} at ms (performance.now)
     */
    function tick(at) {
      if (Number.isFinite(Number(at))) now = Number(at);
      let dt = lastTickAt === null ? 16 : now - lastTickAt;
      dt = clamp(dt, 0, 100);
      lastTickAt = now;
      stats.ticks += 1;

      if (hidden) {
        // Hidden: freeze the animation clock; do not emit cues.
        pendingCues.length = 0;
        return { pose: { ...pose, gaze: { ...pose.gaze }, lag: { ...pose.lag } }, cues: [] };
      }
      if (lastInputAt === 0) lastInputAt = now;

      // Sleep after a long untouched idle; any input already woke us in input().
      if (!sleeping && !transient && !dragging && baseState === 'idle' && now - lastInputAt >= sleepAfterMs) {
        sleeping = true;
        enter('sleep', 'sleep');
      }

      // Interaction deadline: every transient ends and returns to the base state.
      if (transient && now - transient.start >= transient.duration) {
        transient = null;
        enter(desiredState(), 'transient-end');
      }

      updateSpring(dt);
      const desired = desiredState();
      const isSleeping = desired === 'sleep';
      const base = motion.update(now, {
        pointer,
        state: desired,
        reducedMotion,
      });
      stats.blinks = motion.getStats ? motion.getStats().blinks : stats.blinks;

      let mood = desired;
      let expression = EXPRESSION_BY_STATE[desired] || 'normal';
      let blink = isSleeping ? 1 : base.blink;
      let breath = base.breath;
      let tail = base.tail;
      let lean = base.lean;
      let squash = 0;
      let mouth = 0;
      let gazeX = isSleeping ? 0 : base.gaze.x;
      let gazeY = isSleeping ? 0 : base.gaze.y;

      // 9 相位的小幅体态差异：思考看上方、排队低头、干活认真、帮忙抬头。
      const nudge = STATE_NUDGE[desired];
      if (nudge && !isSleeping) {
        if (nudge.gazeX !== undefined) gazeX += nudge.gazeX;
        if (nudge.gazeY !== undefined) gazeY += nudge.gazeY;
        if (nudge.lean !== undefined) lean += nudge.lean;
        if (nudge.mouth !== undefined) mouth = Math.max(mouth, nudge.mouth);
      }

      const extra = transientPose(now);
      if (extra) {
        if (extra.squash !== undefined) squash = Math.max(squash, extra.squash);
        if (extra.mouth !== undefined) mouth = extra.mouth;
        if (extra.blink === null) { /* keep director blink */ } else if (extra.blink !== undefined) blink = extra.blink;
        if (extra.mood) mood = extra.mood;
        if (extra.expression) expression = extra.expression;
        if (extra.gazeY !== undefined) gazeY += extra.gazeY;
        if (extra.leanAdd !== undefined) lean += extra.leanAdd;
      }

      // Drag: the lower body lags; the director's sway is damped while held.
      if (desired === 'drag') {
        lean += lag.x * 0.25;
        tail *= 0.6;
        mood = 'drag';
      }

      const nextPose = sanitizePose({
        mood,
        expression,
        gaze: { x: gazeX, y: gazeY },
        breath,
        blink,
        mouth,
        tail,
        lean,
        squash,
        lag: { x: lag.x, y: lag.y },
        opacity: 1,
      });
      pose = finitePose(nextPose) ? nextPose : (stats.errors += 1, safePose());

      const cues = pendingCues.splice(0, pendingCues.length);
      stats.cues += cues.length;
      return { pose: { ...pose, gaze: { ...pose.gaze }, lag: { ...pose.lag } }, cues };
    }

    function setState(next) {
      if (!STATE_SET.has(String(next))) return false;
      baseState = String(next);
      lastStateChangeAt = now;
      sleeping = baseState === 'sleep';
      if (!sleeping) hidden = false;
      enter(desiredState(), 'set-state');
      return true;
    }

    function reset(at) {
      const start = Number.isFinite(Number(at)) ? Number(at) : now;
      now = start;
      lastTickAt = null;
      lastInputAt = start;
      baseState = 'idle';
      state = 'idle';
      sleeping = false;
      dragging = false;
      hidden = false;
      transient = null;
      lastPatAt = -Infinity;
      lastPokeAt = -Infinity;
      lastDoubleAt = -Infinity;
      lastStateChangeAt = -Infinity;
      lag.x = 0;
      lag.y = 0;
      lagVelocity.x = 0;
      lagVelocity.y = 0;
      lagTarget.x = 0;
      lagTarget.y = 0;
      pendingCues.length = 0;
      pose = safePose();
      if (motion.reset) motion.reset(start);
      stats.transitions = 0;
      stats.ticks = 0;
      stats.errors = 0;
      stats.cues = 0;
      stats.blinks = 0;
      stats.wakes = 0;
    }

    return {
      input,
      tick,
      setState,
      reset,
      getState() {
        return state;
      },
      getBaseState() {
        return baseState;
      },
      getPose() {
        return { ...pose, gaze: { ...pose.gaze }, lag: { ...pose.lag } };
      },
      getStats() {
        return { ...stats, state, sleeping, dragging, hidden, hasTransient: Boolean(transient) };
      },
      isSleeping() {
        return sleeping;
      },
      setReducedMotion(next) {
        reducedMotion = next === true;
        if (motion.setReducedMotion) motion.setReducedMotion(reducedMotion);
      },
      applyScene(name) {
        applyScene(String(name || 'idle'), now);
        return { ok: true, state };
      },
      /** Test/evidence hook: run one scene without the pointer/window plumbing. */
      getMotion() {
        return motion;
      },
    };
  }

  return {
    createPetDriver,
    safePose,
    STATES,
    EXPRESSIONS,
    STATE_COOLDOWN_MS,
    SLEEP_AFTER_MS,
    COOLDOWN_MS,
    DURATION_MS,
  };
});
