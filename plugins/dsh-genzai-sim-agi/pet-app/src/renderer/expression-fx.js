/**
 * GENZAI 桌宠 · 共用表情特效层（P71-S4 R14）
 *
 * 叠在任意形态（pro Live2D / flash 帧包 / 混合层）上的程序化 2D 贴片：
 * 泪、汗、怒气、星星、黑线、灵魂等；**不新增图片素材、不依赖第三方库**。
 * 画在 character.html 的 `#emote` 透明 canvas 上（角色画面之上），与既有矢量表情层并存
 * （既有层先清屏并画脸红/问号/省略号，本层随后叠加；两层的绘制互不覆盖）。
 *
 * 纯函数 drawFx + 有状态 createFxLayer（set/clear/active/draw）；时间由调用方传入（rAF 的 at），
 * 不读真实时钟，方便门禁用假 ctx 断言每个特效都真的画了东西、reduced-motion 不抖动。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PetExpressionFx = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function buildExpressionFx() {
  'use strict';

  const FX_NAMES = Object.freeze(['laugh', 'cry', 'rage', 'faint', 'star', 'aggrieved', 'speechless', 'soul']);
  const DEFAULT_HOLD_MS = 4000;
  const MIN_HOLD_MS = 300;
  const TAU = Math.PI * 2;

  function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function starPath(ctx, x, y, radius, innerRatio) {
    const inner = radius * (innerRatio || 0.42);
    ctx.beginPath();
    for (let index = 0; index < 8; index += 1) {
      const angle = -Math.PI / 2 + (index * Math.PI) / 4;
      const r = index % 2 === 0 ? radius : inner;
      const sx = x + Math.cos(angle) * r;
      const sy = y + Math.sin(angle) * r;
      if (index === 0) ctx.moveTo(sx, sy);
      else ctx.lineTo(sx, sy);
    }
    ctx.closePath();
  }

  function fillStar(ctx, x, y, radius, color) {
    starPath(ctx, x, y, Math.max(0.5, radius));
    ctx.fillStyle = color;
    ctx.fill();
  }

  /** 水滴形：尖头朝上（泪/汗）。 */
  function dropPath(ctx, x, y, w, h) {
    ctx.beginPath();
    ctx.moveTo(x, y - h * 0.55);
    ctx.quadraticCurveTo(x + w * 0.95, y - h * 0.05, x, y + h * 0.5);
    ctx.quadraticCurveTo(x - w * 0.95, y - h * 0.05, x, y - h * 0.55);
    ctx.closePath();
  }

  function fillDrop(ctx, x, y, w, h, color, outline, lineWidth) {
    dropPath(ctx, x, y, w, h);
    ctx.fillStyle = color;
    ctx.fill();
    if (outline) {
      ctx.strokeStyle = outline;
      ctx.lineWidth = Math.max(0.6, lineWidth || 1);
      ctx.stroke();
    }
  }

  function fillEllipse(ctx, x, y, rx, ry, color, rotation) {
    ctx.beginPath();
    ctx.ellipse(x, y, Math.max(0.4, rx), Math.max(0.4, ry), rotation || 0, 0, TAU);
    ctx.fillStyle = color;
    ctx.fill();
  }

  /** 四瓣怒气符号（漫画青筋）。 */
  function strokeAnger(ctx, cx, cy, size, color, lineWidth) {
    const sx = size;
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let quadrant = 0; quadrant < 4; quadrant += 1) {
      const dx = quadrant === 0 || quadrant === 3 ? -1 : 1;
      const dy = quadrant === 0 || quadrant === 1 ? -1 : 1;
      const ox = cx + dx * sx * 0.22;
      const oy = cy + dy * sx * 0.22;
      ctx.beginPath();
      ctx.moveTo(ox - dx * sx * 0.30, oy);
      ctx.quadraticCurveTo(ox, oy, ox, oy - dy * sx * 0.30);
      ctx.stroke();
    }
  }

  function strokeSpiral(ctx, cx, cy, radius, turns, color, lineWidth) {
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.beginPath();
    const steps = 36;
    for (let index = 0; index <= steps; index += 1) {
      const p = index / steps;
      const angle = p * turns * TAU;
      const r = radius * p;
      const x = cx + Math.cos(angle) * r;
      const y = cy + Math.sin(angle) * r;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  function strokeLine(ctx, x1, y1, x2, y2, color, lineWidth) {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  /**
   * 画一个特效。
   * @param {CanvasRenderingContext2D|object} ctx
   * @param {string} name 8 个特效名之一
   * @param {{ width:number, height:number, elapsedMs?:number, durationMs?:number,
   *           reducedMotion?:boolean, faceY?:number }} options
   * @returns {boolean} 是否真的绘制（未知名字返回 false）
   */
  function drawFx(ctx, name, options) {
    if (!ctx || typeof ctx !== 'object') return false;
    const key = String(name || '').toLowerCase();
    if (!FX_NAMES.includes(key)) return false;
    const opts = options && typeof options === 'object' ? options : {};
    const width = Math.max(1, num(opts.width, 300));
    const height = Math.max(1, num(opts.height, 340));
    const elapsed = Math.max(0, num(opts.elapsedMs, 0));
    const duration = Math.max(MIN_HOLD_MS, num(opts.durationMs, DEFAULT_HOLD_MS));
    const reduced = opts.reducedMotion === true;
    const faceY = clamp(num(opts.faceY, 0.38), 0.12, 0.8);
    const t = elapsed / 1000;
    const mt = reduced ? 0 : t;
    // 淡入 140ms；最后 320ms 淡出；用 globalAlpha 叠加，最后 restore。
    const fadeIn = clamp(elapsed / 140, 0, 1);
    const fadeOut = clamp((duration - elapsed) / 320, 0, 1);
    const alpha = Math.min(1, Math.min(fadeIn, fadeOut));
    if (alpha <= 0.001) return false;

    const X = (nx) => nx * width;
    const Y = (ny) => ny * height;
    const eyeL = 0.37;
    const eyeR = 0.63;
    const lineWidth = Math.max(1, width * 0.008);
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (key === 'laugh') {
      // 笑出的眼泪 + 头顶笑的抖动线
      const bob = Math.sin(mt * 7) * height * 0.006;
      for (const [ex, dir] of [[eyeL - 0.055, -1], [eyeR + 0.055, 1]]) {
        fillDrop(ctx, X(ex) + dir * width * 0.008, Y(faceY + 0.10) + bob * dir, width * 0.032, height * 0.05,
          'rgba(132,198,255,0.9)', 'rgba(64,128,200,0.55)', lineWidth);
      }
      for (let index = 0; index < 3; index += 1) {
        const side = index === 0 ? 0.18 : index === 1 ? 0.82 : 0.31;
        const phase = Math.sin(mt * 5 + index * 1.9) * height * 0.012;
        const yy = Y(faceY - 0.24) + phase;
        ctx.strokeStyle = 'rgba(255,186,80,0.85)';
        ctx.lineWidth = Math.max(1.4, width * 0.012);
        ctx.beginPath();
        ctx.moveTo(X(side), yy);
        ctx.quadraticCurveTo(X(side) + (side < 0.5 ? -1 : 1) * width * 0.015, yy - height * 0.022,
          X(side) + (side < 0.5 ? -1 : 1) * width * 0.02, yy - height * 0.04);
        ctx.stroke();
      }
      fillStar(ctx, X(0.72), Y(faceY - 0.2) + bob, width * 0.026, 'rgba(255,222,120,0.9)');
      fillStar(ctx, X(0.28), Y(faceY - 0.17) - bob, width * 0.02, 'rgba(255,222,120,0.75)');
    } else if (key === 'cry') {
      // 两条泪流 + 落下的泪滴 + 脚下小水洼
      const puddle = 0.5 + 0.12 * Math.sin(mt * 2.2);
      fillEllipse(ctx, X(0.5), Y(faceY + 0.36), width * 0.22 * puddle, height * 0.028, 'rgba(120,188,255,0.35)');
      for (const ex of [eyeL, eyeR]) {
        ctx.strokeStyle = 'rgba(120,190,255,0.75)';
        ctx.lineWidth = Math.max(1.6, width * 0.014);
        ctx.beginPath();
        ctx.moveTo(X(ex), Y(faceY + 0.04));
        ctx.bezierCurveTo(X(ex - 0.012), Y(faceY + 0.14), X(ex + 0.012), Y(faceY + 0.22), X(ex), Y(faceY + 0.31));
        ctx.stroke();
        for (let index = 0; index < 4; index += 1) {
          const p = ((mt * 1.1 + index / 4) % 1 + 1) % 1;
          const dy = faceY + 0.06 + p * 0.28;
          const dx = ex + Math.sin((p * 3 + index) * Math.PI) * 0.016;
          fillDrop(ctx, X(dx), Y(dy), width * 0.026, height * 0.042, `rgba(140,205,255,${0.85 - p * 0.35})`,
            'rgba(64,128,200,0.45)', Math.max(0.6, lineWidth * 0.7));
        }
      }
      fillDrop(ctx, X(0.4), Y(faceY + 0.045), width * 0.036, height * 0.058, 'rgba(160,215,255,0.95)',
        'rgba(64,128,200,0.55)', lineWidth);
      fillDrop(ctx, X(0.6), Y(faceY + 0.045), width * 0.036, height * 0.058, 'rgba(160,215,255,0.95)',
        'rgba(64,128,200,0.55)', lineWidth);
    } else if (key === 'rage') {
      // 青筋 + 头顶冒气
      const pulse = reduced ? 0 : Math.sin(mt * 9) * 0.08;
      strokeAnger(ctx, X(0.70), Y(faceY - 0.16), width * 0.075 * (1 + pulse), 'rgba(226,64,64,0.92)', Math.max(1.8, width * 0.016));
      for (let index = 0; index < 3; index += 1) {
        const p = reduced ? 0.35 + index * 0.18 : ((mt * 0.55 + index / 3) % 1 + 1) % 1;
        const cx = X(0.47 + index * 0.035);
        const cy = Y(faceY - 0.25) - p * height * 0.10;
        const r = width * (0.022 + p * 0.02);
        fillEllipse(ctx, cx, cy - height * 0.02, r, r * 0.85, `rgba(255,255,255,${0.55 - p * 0.25})`);
        fillEllipse(ctx, cx - r * 0.45, cy + height * 0.012, r * 0.78, r * 0.66, `rgba(255,255,255,${0.42 - p * 0.2})`);
      }
      strokeLine(ctx, X(0.73), Y(faceY - 0.29), X(0.76), Y(faceY - 0.33), 'rgba(255,160,120,0.8)', lineWidth);
      strokeLine(ctx, X(0.78), Y(faceY - 0.26), X(0.82), Y(faceY - 0.29), 'rgba(255,160,120,0.8)', lineWidth);
    } else if (key === 'faint') {
      // 头顶转圈 + 两鬓冷汗
      strokeSpiral(ctx, X(0.5), Y(faceY - 0.26), width * 0.075, 2.2, 'rgba(150,180,235,0.85)', Math.max(1.4, width * 0.011));
      const wobble = reduced ? 0 : Math.sin(mt * 2.6) * height * 0.006;
      for (const [cx, dir] of [[0.28, -1], [0.74, 1]]) {
        fillDrop(ctx, X(cx), Y(faceY - 0.08) + wobble, width * 0.034, height * 0.055,
          'rgba(132,193,255,0.88)', 'rgba(70,130,200,0.55)', lineWidth);
      }
      for (const ex of [eyeL, eyeR]) {
        // 眼睛变成 > < 的抖动小叉
        const yy = Y(faceY);
        const s = width * 0.016;
        const xx = X(ex) + (ex === eyeL ? -1 : 1) * width * 0.42;
        strokeLine(ctx, xx - s, yy - s, xx + s * 0.6, yy, 'rgba(80,90,120,0.7)', lineWidth);
        strokeLine(ctx, xx + s * 0.6, yy, xx - s, yy + s, 'rgba(80,90,120,0.7)', lineWidth);
      }
    } else if (key === 'star') {
      // 星星眼：头顶/周围闪亮星星
      const stars = [
        [0.20, 0.10, 0.05], [0.80, 0.08, 0.044], [0.30, 0.03, 0.03],
        [0.70, 0.025, 0.026], [0.5, 0.07, 0.018],
      ];
      for (let index = 0; index < stars.length; index += 1) {
        const [nx, ny, size] = stars[index];
        const twinkle = reduced ? 0.85 : 0.55 + 0.45 * Math.sin(mt * 3.2 + index * 1.7);
        fillStar(ctx, X(nx), Y(ny), width * size * (0.85 + 0.2 * twinkle), `rgba(255,214,96,${0.55 + 0.35 * twinkle})`);
      }
      for (const [nx, ny] of [[0.37, faceY + 0.035], [0.63, faceY + 0.035]]) {
        fillStar(ctx, X(nx), Y(ny), width * 0.022, 'rgba(255,246,190,0.95)');
      }
    } else if (key === 'aggrieved') {
      // 含泪的大眼睛 + 发抖的波纹 + 头顶阴沉线
      const quiver = reduced ? 0 : Math.sin(mt * 12) * width * 0.004;
      for (const ex of [eyeL, eyeR]) {
        fillEllipse(ctx, X(ex) + quiver, Y(faceY + 0.085), width * 0.026, height * 0.036,
          'rgba(150,210,255,0.9)');
        fillEllipse(ctx, X(ex) + quiver - width * 0.008, Y(faceY + 0.072), width * 0.009, height * 0.012,
          'rgba(255,255,255,0.85)');
      }
      for (let index = 0; index < 3; index += 1) {
        const yy = Y(faceY - 0.2) + index * height * 0.022;
        strokeLine(ctx, X(0.16 + index * 0.02), yy, X(0.26 + index * 0.02), yy + height * 0.012,
          'rgba(120,135,170,0.5)', Math.max(1, width * 0.008));
      }
      const wob = reduced ? 0 : Math.sin(mt * 10) * width * 0.006;
      strokeLine(ctx, X(0.47) + wob, Y(faceY + 0.16), X(0.47) + wob, Y(faceY + 0.2), 'rgba(120,140,180,0.6)', lineWidth);
      strokeLine(ctx, X(0.53) - wob, Y(faceY + 0.16), X(0.53) - wob, Y(faceY + 0.2), 'rgba(120,140,180,0.6)', lineWidth);
    } else if (key === 'speechless') {
      // 黑线 + 省略号
      for (let index = 0; index < 5; index += 1) {
        const x = 0.12 + index * 0.032;
        const len = 0.12 + (index % 3) * 0.035;
        const flick = reduced ? 0 : Math.sin(mt * 2 + index * 0.6) * height * 0.006;
        strokeLine(ctx, X(x), Y(faceY - 0.24) + flick, X(x), Y(faceY - 0.24 + len) + flick,
          `rgba(56,60,78,${0.55 + (index % 2) * 0.15})`, Math.max(1.6, width * 0.014));
      }
      for (let index = 0; index < 3; index += 1) {
        const phase = reduced ? 0.7 : 0.35 + 0.65 * Math.max(0, Math.sin(mt * 2.6 - index * 0.8));
        fillEllipse(ctx, X(0.64 + index * 0.045), Y(faceY - 0.19), width * 0.014, width * 0.014,
          `rgba(70,76,96,${phase * 0.8})`);
      }
    } else if (key === 'soul') {
      // 灵魂出窍：从头顶升起的小幽灵
      const float = reduced ? 0 : Math.sin(mt * 1.4) * height * 0.014;
      const cx = X(0.5);
      const top = Y(faceY - 0.5) - Math.max(0, 0.04) * height + float;
      const w = width * 0.20;
      const h = height * 0.22;
      ctx.beginPath();
      ctx.moveTo(cx, top);
      ctx.bezierCurveTo(cx + w * 0.75, top + h * 0.05, cx + w * 0.72, top + h * 0.82, cx + w * 0.45, top + h * 0.86);
      ctx.lineTo(cx + w * 0.18, top + h);
      ctx.lineTo(cx, top + h * 0.86);
      ctx.lineTo(cx - w * 0.18, top + h);
      ctx.lineTo(cx - w * 0.45, top + h * 0.86);
      ctx.bezierCurveTo(cx - w * 0.72, top + h * 0.82, cx - w * 0.75, top + h * 0.05, cx, top);
      ctx.closePath();
      ctx.fillStyle = 'rgba(205,230,255,0.55)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(150,200,255,0.85)';
      ctx.lineWidth = Math.max(1, width * 0.009);
      ctx.stroke();
      fillEllipse(ctx, cx - w * 0.28, top + h * 0.34, w * 0.11, h * 0.1, 'rgba(60,84,128,0.75)');
      fillEllipse(ctx, cx + w * 0.28, top + h * 0.34, w * 0.11, h * 0.1, 'rgba(60,84,128,0.75)');
      fillEllipse(ctx, cx, top + h * 0.58, w * 0.08, h * 0.06, 'rgba(60,84,128,0.55)');
      for (let index = 0; index < 3; index += 1) {
        const p = reduced ? index / 3 : ((mt * 0.5 + index / 3) % 1 + 1) % 1;
        fillEllipse(ctx, cx + Math.sin(mt + index) * width * 0.06, top + h + p * height * 0.12,
          width * 0.012 * (1 - p), height * 0.012 * (1 - p), `rgba(190,222,255,${0.6 - p * 0.4})`);
      }
    }

    ctx.restore();
    return true;
  }

  /**
   * 有状态的特效层：同一时间只显示一个特效，到时自动结束。
   * 不创建 DOM、不读时钟；now 由调用方传（renderer 用 performance.now() 的 rAF at）。
   */
  function createFxLayer(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const defaultHold = num(opts.defaultHoldMs, DEFAULT_HOLD_MS);
    let state = null;

    return {
      /** 设置当前特效；未知名字会清掉当前特效并返回 false。 */
      set(name, durationMs, now) {
        const key = String(name || '').toLowerCase();
        if (!FX_NAMES.includes(key)) { state = null; return false; }
        const stamp = num(now, 0);
        const hold = clamp(num(durationMs, defaultHold), MIN_HOLD_MS, 15000);
        state = { name: key, startedAt: stamp, durationMs: hold };
        return true;
      },
      clear() { state = null; },
      /** 当前仍在生效的特效名（过期/没有 → ''）。 */
      name(now) {
        if (!state) return '';
        if (num(now, 0) >= state.startedAt + state.durationMs) { state = null; return ''; }
        return state.name;
      },
      active(now) { return Boolean(this.name(now)); },
      /** 画当前特效；过期自动清掉并返回 false。 */
      draw(ctx, drawOptions) {
        if (!state) return false;
        const options2 = drawOptions && typeof drawOptions === 'object' ? drawOptions : {};
        const now = num(options2.at, 0);
        const elapsed = now - state.startedAt;
        if (elapsed >= state.durationMs) { state = null; return false; }
        return drawFx(ctx, state.name, {
          ...options2,
          elapsedMs: Math.max(0, elapsed),
          durationMs: state.durationMs,
        });
      },
    };
  }

  return {
    FX_NAMES,
    DEFAULT_HOLD_MS,
    MIN_HOLD_MS,
    drawFx,
    createFxLayer,
  };
});
