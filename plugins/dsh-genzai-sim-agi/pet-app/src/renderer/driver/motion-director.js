/**
 * GENZAI 桌宠 · MotionDirector（P66-S2）
 *
 * 纯 JS、无 DOM：负责人体感层面的低频动作——呼吸、轻晃、眨眼、尾巴、视线跟随/东张西望。
 * `PetDriver` 在它上面叠加交互瞬态（摸头/戳/拖拽/睡）。输出是 §13.6 的 `Pose` 分量：
 *   breath -1..1（对应 ±1.1%）、blink 0..1（闭眼程度）、tail -1..1、lean 弧度、
 *   gaze {x,y} -1..1（对应 ±6px/±4.5px）。
 *
 * 安全约定：所有参数有硬上限；动作只用正弦/弹簧/短包络，不随机跳变；
 * `prefers-reduced-motion` 时幅度降到 35%。可单测（seeded RNG，输出确定）。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PetMotion = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEG = Math.PI / 180;
  const TAU = Math.PI * 2;

  const MOTION_DEFAULTS = Object.freeze({
    breathFrequency: 0.22,
    breathAmplitude: 1,
    breathAmplitudeSleeping: 0.45,
    swayDegrees: 0.8,
    swayFrequency: 0.09,
    tailFrequency: 0.18,
    tailPhase: 0.4,
    gazeTauMs: 130,
    glanceMinMs: 2500,
    glanceMaxMs: 6000,
    glanceAmplitude: 0.35,
    blinkMinMs: 2000,
    blinkMaxMs: 6000,
    blinkCloseMs: 38,
    blinkHoldMs: 14,
    blinkOpenMs: 48,
    reducedMotionScale: 0.35,
  });

  function clamp(value, min, max) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  }

  function clamp01(value) {
    return clamp(value, 0, 1);
  }

  /** Small deterministic PRNG so tests and replays see the same blink schedule. */
  function createRandom(seed) {
    let state = (Number(seed) >>> 0) || 0x9e3779b9;
    return function random() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * @param {object} [options]
   * @param {number} [options.seed] deterministic RNG seed
   * @param {object} [options.params] override MOTION_DEFAULTS fields
   */
  function createMotionDirector(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const params = Object.assign({}, MOTION_DEFAULTS, opts.params && typeof opts.params === 'object' ? opts.params : {});
    const random = createRandom(opts.seed);
    let clock = 0;
    let lastTime = null;
    let nextBlinkAt = 0;
    let blinkStart = -1;
    let blinkDuration = params.blinkCloseMs + params.blinkHoldMs + params.blinkOpenMs;
    let blinkBlend = 0;
    let glanceTarget = { x: 0, y: 0 };
    let glanceAt = 0;
    let gaze = { x: 0, y: 0 };
    let sleeping = false;
    let reducedMotion = opts.reducedMotion === true;
    const stats = { blinks: 0, lastBlinkDurationMs: 0, glances: 0 };

    function scheduleBlink(now) {
      const span = Math.max(0, params.blinkMaxMs - params.blinkMinMs);
      nextBlinkAt = now + params.blinkMinMs + random() * span;
      blinkStart = -1;
    }

    function startBlink(now) {
      const close = params.blinkCloseMs * (0.8 + random() * 0.4);
      const hold = params.blinkHoldMs * (0.8 + random() * 0.4);
      const open = params.blinkOpenMs * (0.8 + random() * 0.4);
      blinkStart = now;
      blinkDuration = close + hold + open;
      stats.blinks += 1;
      stats.lastBlinkDurationMs = Math.round(blinkDuration);
    }

    function updateBlink(now) {
      if (sleeping) {
        blinkBlend = 1;
        return 1;
      }
      if (blinkStart < 0) {
        if (now >= nextBlinkAt) startBlink(now);
        else {
          blinkBlend = 0;
          return 0;
        }
      }
      const elapsed = now - blinkStart;
      const close = blinkDuration * 0.44;
      const hold = blinkDuration * 0.12;
      const open = blinkDuration - close - hold;
      if (elapsed < close) blinkBlend = clamp01(elapsed / close);
      else if (elapsed < close + hold) blinkBlend = 1;
      else if (elapsed < blinkDuration) blinkBlend = 1 - clamp01((elapsed - close - hold) / open);
      else {
        blinkBlend = 0;
        scheduleBlink(now);
      }
      return blinkBlend;
    }

    function pickGlance(now) {
      const amp = params.glanceAmplitude * (reducedMotion ? 0.5 : 1);
      glanceTarget = {
        x: (random() * 2 - 1) * amp,
        y: (random() * 2 - 1) * amp * 0.7,
      };
      const span = Math.max(0, params.glanceMaxMs - params.glanceMinMs);
      glanceAt = now + params.glanceMinMs + random() * span;
      stats.glances += 1;
    }

    /**
     * @param {number} now ms
     * @param {object} ctx {pointer:{x,y,active}, state, reducedMotion}
     * @returns {object} Pose components (without interaction transients)
     */
    function update(now, ctx) {
      const context = ctx && typeof ctx === 'object' ? ctx : {};
      const at = Number.isFinite(Number(now)) ? Number(now) : (lastTime === null ? 0 : lastTime);
      let dt = lastTime === null ? 16 : at - lastTime;
      dt = clamp(dt, 0, 100);
      lastTime = at;
      clock += dt / 1000;

      const state = String(context.state || 'idle');
      sleeping = state === 'sleep';
      if (context.reducedMotion !== undefined) reducedMotion = context.reducedMotion === true;
      const motionScale = reducedMotion ? params.reducedMotionScale : 1;
      const stateScale = state === 'wait' ? 0.35
        : state === 'queued' ? 0.35
          : state === 'sleep' ? 0.4
            : state === 'drag' ? 0.55
              : state === 'hide' ? 0
                : state === 'shy' ? 0.65
                  : state === 'failed' ? 0.5
                    : state === 'think' ? 0.8
                      : state === 'work' ? 0.75
                        : state === 'helper' ? 0.9
                          : state === 'listen' ? 0.9
                            : state === 'done' ? 1.1
                              : state === 'happy' ? 1.05
                                : 1;

      if (nextBlinkAt === 0) scheduleBlink(at);
      const blink = updateBlink(at);

      // ---- gaze: pointer wins; otherwise a slow, low-amplitude glance ----
      const pointer = context.pointer && typeof context.pointer === 'object' ? context.pointer : null;
      let targetX = 0;
      let targetY = 0;
      if (sleeping) {
        targetX = 0;
        targetY = 0;
      } else if (pointer && pointer.active === true) {
        targetX = clamp((Number(pointer.x) - 0.5) * 2.2, -1, 1);
        targetY = clamp((Number(pointer.y) - 0.366) * 2.2, -0.9, 0.9);
      } else {
        if (at >= glanceAt) pickGlance(at);
        targetX = glanceTarget.x;
        targetY = glanceTarget.y;
      }
      const blend = 1 - Math.exp(-dt / Math.max(20, params.gazeTauMs));
      gaze.x += (targetX - gaze.x) * blend;
      gaze.y += (targetY - gaze.y) * blend;

      const breathFreq = sleeping ? params.breathFrequency * 0.5 : params.breathFrequency;
      const breathAmp = sleeping ? params.breathAmplitudeSleeping : params.breathAmplitude;
      const breath = Math.sin(clock * TAU * breathFreq) * breathAmp * motionScale * (sleeping ? 1 : stateScale);
      const lean = Math.sin(clock * TAU * params.swayFrequency) * params.swayDegrees * DEG * motionScale * stateScale;
      const tail = Math.sin(clock * TAU * params.tailFrequency + params.tailPhase)
        * motionScale
        * (reducedMotion ? 0.7 : 1)
        * (sleeping ? 0.45 : Math.max(0.35, stateScale));

      return {
        breath: clamp(breath, -1, 1),
        blink: clamp01(blink),
        tail: clamp(tail, -1, 1),
        lean: clamp(lean, -0.03, 0.03),
        gaze: { x: clamp(gaze.x, -1, 1), y: clamp(gaze.y, -1, 1) },
        clock,
        sleeping,
      };
    }

    return {
      update,
      setReducedMotion(next) {
        reducedMotion = next === true;
      },
      isReducedMotion() {
        return reducedMotion;
      },
      reset(now) {
        lastTime = Number.isFinite(Number(now)) ? Number(now) : null;
        clock = 0;
        nextBlinkAt = 0;
        blinkStart = -1;
        blinkBlend = 0;
        gaze = { x: 0, y: 0 };
        glanceTarget = { x: 0, y: 0 };
        glanceAt = 0;
      },
      getParams() {
        return { ...params };
      },
      getStats() {
        return { ...stats };
      },
    };
  }

  return {
    createMotionDirector,
    createRandom,
    MOTION_DEFAULTS,
    DEG,
  };
});
