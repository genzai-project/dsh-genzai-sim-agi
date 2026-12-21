/**
 * GENZAI 桌宠 · 网格形变渲染（P66-S2 默认后端）
 *
 * 参考并移植自 **br0ny4/dsh-live2d-pet**（MIT）：
 *   Copyright (c) 2026 br0ny4 — https://github.com/br0ny4/dsh-live2d-pet
 *   packages/dsh-live2d-pet/src/client/engine.js
 * 保留其核心做法：24×44 网格 + puppet.json 椭圆区域权重（smoothstep 羽毛边）、
 * 睁眼/闭眼双帧 `uBlinkMix` 交叉淡化、直通道 alpha 在片元里预乘、CLAMP_TO_EDGE
 * 避免透明边渗色。本文件按 GENZAI 的 `Pose` 契约重写：不内嵌行为层/React/插件体系，
 * 由 `PetDriver` 每帧给 `setPose()`；WebGL 不可用时退到 Canvas2D 保守回退。
 *
 * 修改说明（相对上游）：网格权重按顶点预计算；新增缩放/透明度/命中掩膜/拖动滞后/动作 cue；
 * 纹理按设备像素比同步 canvas 后备缓冲；Canvas2D 回退只做整体变换不裂格。
 *
 * 许可：本文件代码 MIT（Copyright (c) 2026 br0ny4 与 GENZAI 项目贡献者）；
 * 立绘/角色数据不是 MIT，见 assets/models/whale-maid/LICENSE-ASSET.txt。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PetEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // P69：命中盒判定唯一来源（主进程 require；renderer 由 <script> 挂 window.PetHitbox）。
  const hitboxApi = (typeof module === 'object' && module.exports && typeof require === 'function')
    ? require('../hitbox')
    : (typeof globalThis !== 'undefined' ? globalThis.PetHitbox : null);

  const TAU = Math.PI * 2;
  const MAX_DPR = 3;
  const MASK_SIZE = 256;
  /** Grid default matches puppet.json; the manifest may override. */
  const DEFAULT_GRID = { cols: 24, rows: 44 };
  const DEFAULT_CANVAS = { w: 240, h: 335 };

  const VERTEX_SHADER = `
attribute vec2 aPos;
attribute vec2 aUV;
varying vec2 vUV;
void main() {
  vUV = aUV;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

  const FRAGMENT_SHADER = `
precision mediump float;
varying vec2 vUV;
uniform sampler2D uTex;
uniform sampler2D uTexBlink;
uniform float uBlinkMix;
void main() {
  vec4 c = mix(texture2D(uTex, vUV), texture2D(uTexBlink, vUV), uBlinkMix);
  // 立绘是直通道（straight alpha），画布是预乘。这里显式预乘，
  // 否则半透明阴影会在桌面上变成一圈白雾。
  gl_FragColor = vec4(c.rgb * c.a, c.a);
}`;

  function clamp(value, min, max) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  }

  function clamp01(value) {
    return clamp(value, 0, 1);
  }

  /** Smooth 0→1 ramp; every region edge uses it so the mesh has no seams. */
  function smoothstep(edge0, edge1, x) {
    const t = clamp01((x - edge0) / (edge1 - edge0));
    return t * t * (3 - 2 * t);
  }

  /** Region weight at a normalised point: 1 at the centre, 0 past the rim. */
  function weightAt(u, v, region) {
    const dx = (u - region.cx) / (region.rx || 1e-6);
    const dy = (v - region.cy) / (region.ry || 1e-6);
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d >= 1) return 0;
    return smoothstep(1, 0.4, d);
  }

  function normalizeRegion(region) {
    const src = region && typeof region === 'object' ? region : {};
    return {
      name: String(src.name || ''),
      cx: clamp(src.cx, 0, 1),
      cy: clamp(src.cy, 0, 1),
      rx: clamp(src.rx, 0, 2),
      ry: clamp(src.ry, 0, 2),
      motion: String(src.motion || 'sway'),
      amp: clamp(src.amp, 0, 0.2),
      freq: clamp(src.freq, 0, 8),
      phase: Number.isFinite(Number(src.phase)) ? Number(src.phase) : 0,
    };
  }

  /**
   * Merge puppet.json with rig.overrides.json (by `name`).
   * Overrides are authoritative for every field they mention; regions only found
   * in the overrides are appended (the upstream rig does that for tail/skirt).
   */
  function mergeRig(rig, overrides) {
    const source = rig && typeof rig === 'object' ? rig : {};
    const base = Array.isArray(source.influences) ? source.influences.map(normalizeRegion) : [];
    const byName = new Map();
    for (const region of base) byName.set(region.name, region);
    const patches = overrides && Array.isArray(overrides.influences) ? overrides.influences : [];
    for (const raw of patches) {
      if (!raw || typeof raw !== 'object') continue;
      const name = String(raw.name || '');
      if (!name) continue;
      let target = byName.get(name);
      if (!target) {
        target = normalizeRegion(raw);
        base.push(target);
        byName.set(name, target);
        continue;
      }
      const merged = normalizeRegion({ ...target, ...raw, name });
      target.cx = merged.cx;
      target.cy = merged.cy;
      target.rx = merged.rx;
      target.ry = merged.ry;
      target.amp = merged.amp;
      target.freq = merged.freq;
      target.phase = merged.phase;
      target.motion = merged.motion;
    }
    const grid = source.grid && typeof source.grid === 'object' ? source.grid : {};
    const canvas = source.canvas && typeof source.canvas === 'object' ? source.canvas : {};
    return {
      canvas: {
        width: Math.round(clamp(canvas.width, 1, 4096)) || DEFAULT_CANVAS.w,
        height: Math.round(clamp(canvas.height, 1, 4096)) || DEFAULT_CANVAS.h,
      },
      grid: {
        cols: Math.round(clamp(grid.cols, 4, 64)) || DEFAULT_GRID.cols,
        rows: Math.round(clamp(grid.rows, 4, 64)) || DEFAULT_GRID.rows,
      },
      influences: base,
    };
  }

  function nowMs() {
    try { return performance.now(); } catch { return Date.now(); }
  }

  function readCssSize(el) {
    const parent = el && el.parentElement;
    return {
      w: Math.max(1, Math.round((el && (el.clientWidth || el.offsetWidth)) || (parent && (parent.clientWidth || parent.offsetWidth)) || 300)),
      h: Math.max(1, Math.round((el && (el.clientHeight || el.offsetHeight)) || (parent && (parent.clientHeight || parent.offsetHeight)) || 340)),
    };
  }

  function compileShader(gl, type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`shader compile failed: ${log}`);
    }
    return shader;
  }

  function coarseHit(nx, ny, hitboxes) {
    if (!hitboxApi || typeof hitboxApi.hitboxPick !== 'function') return false;
    return Boolean(hitboxApi.hitboxPick(hitboxes, nx, ny));
  }

  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} options {manifest, rig, rigOverrides, assetBase, dpr, reducedMotion, onReady, onError}
   * @returns {{setPose, playMotion, setPointer, setScale, setOpacity, setReducedMotion,
   *   render, hitTest, getMetrics, getBackend, dispose}}
   */
  function createCharacter(canvas, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const win = typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : {});
    const doc = win.document || (typeof document !== 'undefined' ? document : null);
    if (!canvas || !doc) throw new Error('mesh engine: 需要 canvas 与 DOM');
    const manifest = opts.manifest && typeof opts.manifest === 'object' ? opts.manifest : {};
    const art = manifest.art && typeof manifest.art === 'object' ? manifest.art : {};
    const logical = {
      w: Math.round(clamp(art.canvas && art.canvas.w, 1, 4096)) || DEFAULT_CANVAS.w,
      h: Math.round(clamp(art.canvas && art.canvas.h, 1, 4096)) || DEFAULT_CANVAS.h,
    };
    const rig = mergeRig(opts.rig || { influences: [] }, opts.rigOverrides || {});
    const cols = rig.grid.cols;
    const rows = rig.grid.rows;
    const base = String(opts.assetBase || '').replace(/\/?$/, '/');
    const spriteUrl = base + String(art.sprite || (manifest.model && manifest.model.sprite) || 'character.png');
    const blinkUrl = art.blink || (manifest.model && manifest.model.blink) || '';
    const hasBlinkFrame = typeof blinkUrl === 'string' && blinkUrl !== '';
    const hitboxes = Array.isArray(manifest.hitboxes) ? manifest.hitboxes : [];

    let disposed = false;
    let ready = false;
    let firstFrameReported = false;
    let backend = 'webgl';
    let activeCanvas = canvas;
    let gl = null;
    let program = null;
    let spriteImage = null;
    let spriteLoaded = false;
    let blinkImage = null;
    let blinkReady = false;
    let currentCss = { w: 0, h: 0 };
    let currentDpr = clamp(opts.dpr || (win.devicePixelRatio || 1), 1, MAX_DPR);
    let mask = null;
    let scale = clamp(opts.scale || 0.9, 0.4, 1.8);
    let opacity = clamp(opts.opacity === undefined ? 1 : opts.opacity, 0.2, 1);
    let reducedMotion = opts.reducedMotion === true;
    let autoPose = true;
    // P66-S3：mesh 只做保底。真机反馈“全身都在扭”，保底时关掉 sway/breathe/talk/lag/
    // lean/squash，只留眨眼、视线、尾巴——静态得像一张立绘，不再整张图被扭。
    const staticMesh = opts.deform === false;
    const pose = {
      mood: 'idle',
      gaze: { x: 0, y: 0 },
      breath: 0,
      blink: 0,
      mouth: 0,
      tail: 0,
      lean: 0,
      squash: 0,
      lag: { x: 0, y: 0 },
    };
    const metrics = {
      backend: 'webgl', frames: 0, lastFrameAt: 0, cssW: 0, cssH: 0, dpr: currentDpr,
      vertexCount: (cols + 1) * (rows + 1), triangles: cols * rows * 2, ready: false,
    };
    const motions = new Map();
    const weights = new Map();
    const swayRegions = [];
    const breatheRegions = [];
    const blinkRegions = [];
    const talkRegions = [];
    const waveRegions = [];
    const eyeRegionCentre = { x: 0.5, y: 0.36 };
    const pivot = { x: 0.5, y: 0.955 };

    // ---- static mesh topology ------------------------------------------------
    const vertexCount = (cols + 1) * (rows + 1);
    const baseU = new Float32Array(vertexCount);
    const baseV = new Float32Array(vertexCount);
    const uvs = new Float32Array(vertexCount * 2);
    const positions = new Float32Array(vertexCount * 2);
    for (let row = 0; row <= rows; row += 1) {
      for (let col = 0; col <= cols; col += 1) {
        const index = row * (cols + 1) + col;
        const u = col / cols;
        const v = row / rows;
        baseU[index] = u;
        baseV[index] = v;
        uvs[index * 2] = u;
        uvs[index * 2 + 1] = v;
      }
    }
    const indices = new Uint16Array(cols * rows * 6);
    let cursor = 0;
    for (let row = 0; row < rows; row += 1) {
      for (let col = 0; col < cols; col += 1) {
        const a = row * (cols + 1) + col;
        const b = a + 1;
        const c = a + (cols + 1);
        const d = c + 1;
        indices[cursor++] = a;
        indices[cursor++] = c;
        indices[cursor++] = b;
        indices[cursor++] = b;
        indices[cursor++] = c;
        indices[cursor++] = d;
      }
    }

    // Precompute every region's weight per vertex once: 1125 × 11 per frame is
    // still cheap, but multiplying it by three region passes is not worth it.
    for (const region of rig.influences) {
      const arr = new Float32Array(vertexCount);
      for (let index = 0; index < vertexCount; index += 1) {
        arr[index] = weightAt(baseU[index], baseV[index], region);
      }
      weights.set(region.name, arr);
      if (region.motion === 'sway') swayRegions.push(region);
      else if (region.motion === 'breathe') breatheRegions.push(region);
      else if (region.motion === 'blink') blinkRegions.push(region);
      else if (region.motion === 'talk') talkRegions.push(region);
      if (region.name === 'wingR') waveRegions.push(region);
      if (region.name === 'eyeL' || region.name === 'eyeR') {
        eyeRegionCentre.x = (eyeRegionCentre.x + region.cx) / 2;
        eyeRegionCentre.y = (eyeRegionCentre.y + region.cy) / 2;
      }
    }

    function regionWeights(name) {
      return weights.get(name) || null;
    }

    // ---- canvas / fallback plumbing -----------------------------------------
    function createFallbackCanvas() {
      const alt = doc.createElement('canvas');
      alt.className = canvas.className || '';
      alt.id = canvas.id || 'pet-canvas';
      canvas.removeAttribute('id');
      canvas.style.display = 'none';
      if (canvas.parentElement) canvas.parentElement.appendChild(alt);
      activeCanvas = alt;
      backend = 'canvas2d';
      metrics.backend = backend;
      return alt;
    }

    function syncCanvasSize(force) {
      const css = readCssSize(activeCanvas);
      const dpr = clamp(win.devicePixelRatio || 1, 1, MAX_DPR);
      if (!force && css.w === currentCss.w && css.h === currentCss.h && dpr === currentDpr) return;
      currentCss = css;
      currentDpr = dpr;
      activeCanvas.width = Math.max(1, Math.round(css.w * dpr));
      activeCanvas.height = Math.max(1, Math.round(css.h * dpr));
      metrics.cssW = css.w;
      metrics.cssH = css.h;
      metrics.dpr = dpr;
      if (gl) gl.viewport(0, 0, activeCanvas.width, activeCanvas.height);
    }

    function buildMask(image) {
      try {
        const maskCanvas = doc.createElement('canvas');
        maskCanvas.width = MASK_SIZE;
        maskCanvas.height = MASK_SIZE;
        const ctx = maskCanvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.clearRect(0, 0, MASK_SIZE, MASK_SIZE);
        ctx.drawImage(image, 0, 0, MASK_SIZE, MASK_SIZE);
        const data = ctx.getImageData(0, 0, MASK_SIZE, MASK_SIZE).data;
        const next = new Uint8Array(MASK_SIZE * MASK_SIZE);
        for (let index = 0; index < next.length; index += 1) {
          if (data[index * 4 + 3] > 12) next[index] = 1;
        }
        mask = next;
      } catch {
        mask = null;
      }
    }

    function maskAt(nx, ny) {
      if (!mask) return null;
      const x = Math.min(MASK_SIZE - 1, Math.max(0, Math.floor(nx * MASK_SIZE)));
      const y = Math.min(MASK_SIZE - 1, Math.max(0, Math.floor(ny * MASK_SIZE)));
      // A 3×3 probe tolerates the anti-aliased holes a single sample would miss.
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const sx = x + dx;
          const sy = y + dy;
          if (sx < 0 || sy < 0 || sx >= MASK_SIZE || sy >= MASK_SIZE) continue;
          if (mask[sy * MASK_SIZE + sx] === 1) return true;
        }
      }
      return false;
    }

    function hitTest(nx, ny) {
      const x = Number(nx);
      const y = Number(ny);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return false;
      const byMask = maskAt(x, y);
      if (byMask !== null) return byMask;
      return coarseHit(x, y, hitboxes);
    }

    // ---- WebGL setup ---------------------------------------------------------
    function initWebGL() {
      const context = canvas.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        depth: false,
        preserveDrawingBuffer: false,
      });
      if (!context) return false;
      try {
        const prog = context.createProgram();
        const vs = compileShader(context, context.VERTEX_SHADER, VERTEX_SHADER);
        const fs = compileShader(context, context.FRAGMENT_SHADER, FRAGMENT_SHADER);
        context.attachShader(prog, vs);
        context.attachShader(prog, fs);
        context.linkProgram(prog);
        if (!context.getProgramParameter(prog, context.LINK_STATUS)) {
          throw new Error(`program link failed: ${context.getProgramInfoLog(prog)}`);
        }
        gl = context;
        program = prog;
        gl.useProgram(program);
        gl.enable(gl.BLEND);
        gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.clearColor(0, 0, 0, 0);
        const state = {
          aPos: gl.getAttribLocation(program, 'aPos'),
          aUV: gl.getAttribLocation(program, 'aUV'),
          uTex: gl.getUniformLocation(program, 'uTex'),
          uTexBlink: gl.getUniformLocation(program, 'uTexBlink'),
          uBlinkMix: gl.getUniformLocation(program, 'uBlinkMix'),
          positionBuffer: gl.createBuffer(),
          uvBuffer: gl.createBuffer(),
          indexBuffer: gl.createBuffer(),
          texture: gl.createTexture(),
          blinkTexture: gl.createTexture(),
        };
        gl.bindBuffer(gl.ARRAY_BUFFER, state.positionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, positions, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(state.aPos);
        gl.vertexAttribPointer(state.aPos, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ARRAY_BUFFER, state.uvBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
        gl.enableVertexAttribArray(state.aUV);
        gl.vertexAttribPointer(state.aUV, 2, gl.FLOAT, false, 0, 0);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, state.indexBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
        for (const texture of [state.texture, state.blinkTexture]) {
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        }
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
        gl.uniform1i(state.uTex, 0);
        gl.uniform1i(state.uTexBlink, 1);
        gl.uniform1f(state.uBlinkMix, 0);
        state.vs = vs;
        state.fs = fs;
        return state;
      } catch (error) {
        try { context.getExtension('WEBGL_lose_context')?.loseContext(); } catch {}
        return { error };
      }
    }

    let glState = null;
    const webglResult = initWebGL();
    if (webglResult && webglResult.error) {
      reportError(webglResult.error, true);
      createFallbackCanvas();
    } else if (!webglResult) {
      createFallbackCanvas();
    } else {
      glState = webglResult;
    }
    if (backend === 'canvas2d') {
      const ctx2d = activeCanvas.getContext('2d');
      if (!ctx2d) throw new Error('mesh engine: WebGL 与 Canvas2D 都不可用');
      ctx2d.imageSmoothingEnabled = true;
      ctx2d.imageSmoothingQuality = 'high';
    }

    function reportError(error, fatal = false) {
      if (typeof opts.onError === 'function') {
        try { opts.onError(String(error && error.message ? error.message : error), fatal === true); } catch {}
      } else {
        try { console.error('[pet-engine]', error); } catch {}
      }
    }

    function markReady() {
      if (ready) return;
      ready = true;
      metrics.ready = true;
      if (typeof opts.onReady === 'function') {
        try { opts.onReady({ backend }); } catch {}
      }
    }

    function uploadWebGLTextures() {
      if (!glState || !spriteImage) return;
      syncCanvasSize(true);
      gl = glState ? gl : null;
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, glState.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, spriteImage);
      if (hasBlinkFrame && blinkImage) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, glState.blinkTexture);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, blinkImage);
      }
      gl.activeTexture(gl.TEXTURE0);
    }

    function loadSprite() {
      const image = new Image();
      image.decoding = 'async';
      image.onload = () => {
        if (disposed) return;
        spriteImage = image;
        spriteLoaded = true;
        syncCanvasSize(true);
        if (glState) uploadWebGLTextures();
        buildMask(image);
        markReady();
      };
      image.onerror = () => {
        if (disposed) return;
        reportError(`立绘加载失败：${spriteUrl}`, true);
      };
      image.src = spriteUrl;
      spriteImage = image;
    }

    function loadBlink() {
      if (!hasBlinkFrame) return;
      const image = new Image();
      image.decoding = 'async';
      image.onload = () => {
        if (disposed) return;
        blinkImage = image;
        blinkReady = true;
        if (glState) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, glState.blinkTexture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
          gl.activeTexture(gl.TEXTURE0);
        }
      };
      image.onerror = () => {
        if (disposed) return;
        blinkReady = false;
        reportError(`眨眼帧加载失败：${base + blinkUrl}`, false);
      };
      image.src = base + blinkUrl;
    }

    function sanitizePose(next) {
      const src = next && typeof next === 'object' ? next : {};
      const gaze = src.gaze && typeof src.gaze === 'object' ? src.gaze : {};
      const lag = src.lag && typeof src.lag === 'object' ? src.lag : {};
      pose.mood = typeof src.mood === 'string' ? src.mood.slice(0, 24) : 'idle';
      pose.gaze.x = clamp(gaze.x, -1, 1);
      pose.gaze.y = clamp(gaze.y, -1, 1);
      pose.breath = clamp(src.breath, -1, 1);
      pose.blink = clamp01(src.blink);
      pose.mouth = clamp01(src.mouth);
      pose.tail = clamp(src.tail, -1, 1);
      pose.lean = clamp(src.lean, -0.06, 0.06);
      pose.squash = clamp(src.squash, 0, 1);
      pose.lag.x = clamp(lag.x, -0.05, 0.05);
      pose.lag.y = clamp(lag.y, -0.05, 0.05);
      // Driver already owns opacity via setOpacity; a pose value may override it.
      if (src.opacity !== undefined) opacity = clamp(src.opacity, 0.2, 1);
    }

    function defaultPose(now) {
      // Conservative fallback used before the driver's first tick (and by tests):
      // slow breath, a tail sway and an occasional blink. No random jumps.
      const t = now / 1000;
      const blinkPhase = (t * 0.42) % 1;
      return {
        mood: 'idle',
        gaze: { x: 0, y: 0 },
        breath: Math.sin(t * 1.4),
        blink: blinkPhase > 0.985 ? 1 : 0,
        mouth: 0,
        tail: Math.sin(t * 1.3),
        lean: Math.sin(t * 0.6) * (reducedMotion ? 0.002 : 0.006),
        squash: 0,
        lag: { x: 0, y: 0 },
      };
    }

    function activeMotionAmount(name, now) {
      const motion = motions.get(name);
      if (!motion) return 0;
      if (motion.loop) return 1;
      if (now >= motion.until) {
        motions.delete(name);
        return 0;
      }
      return clamp01((now - motion.start) / Math.max(1, motion.durationMs));
    }

    function drawWebGL(now) {
      if (!glState || !spriteLoaded) return false;
      syncCanvasSize(false);
      const p = pose;
      const t = now / 1000;
      const jumpP = activeMotionAmount('jump', now) || activeMotionAmount('poke', now);
      const hop = jumpP && !staticMesh ? -Math.sin(Math.PI * jumpP) * (reducedMotion ? 0.02 : 0.06) : 0;
      const waveP = activeMotionAmount('wave', now);
      const wave = staticMesh ? 0 : (waveP ? Math.sin(waveP * Math.PI * 2) : 0);
      const shiverP = activeMotionAmount('shiver', now);
      const shake = shiverP && !staticMesh ? Math.sin(now * 0.09) * 0.004 * Math.sin(Math.PI * shiverP) : 0;
      // P71-S5 R19：窗口随形态大小缩放，mesh 也按内容区 fit（与 character.spriteRect/主进程命中同口径）。
      const baseW = Math.min(logical.w * scale, logical.w);
      const baseH = Math.min(logical.h * scale, logical.h);
      const fit = Math.min(
        1,
        logical.w / Math.max(1, baseW),
        logical.h / Math.max(1, baseH),
        (currentCss.w - 8) / Math.max(1, baseW),
        (currentCss.h - 4) / Math.max(1, baseH),
      );
      const drawW = baseW * fit;
      const drawH = baseH * fit;
      const left = (currentCss.w - drawW) / 2;
      const top = (currentCss.h - drawH) / 2;
      const cos = Math.cos(p.lean);
      const sin = Math.sin(p.lean);
      const sq = p.squash;
      const sqX = 1 + sq * 0.045;
      const sqY = 1 - sq * 0.07;
      const blinkMix = blinkReady ? p.blink : 0;

      for (let index = 0; index < vertexCount; index += 1) {
        const u = baseU[index];
        const v = baseV[index];
        let dx = 0;
        let dy = 0;
        let py = v;

        for (const region of swayRegions) {
          const w = weights.get(region.name)[index];
          if (w === 0) continue;
          // 保底模式只留尾巴；其余 sway（头发/裙摆/身体）不扭。
          if (staticMesh) {
            if (region.name === 'tail') dx += p.tail * region.rx * 0.35 * w;
            continue;
          }
          dx += Math.sin(t * region.freq * TAU + region.phase) * region.amp * w;
          if (region.name === 'tail') dx += p.tail * region.rx * 0.35 * w;
        }
        for (const region of breatheRegions) {
          if (staticMesh) break;
          const w = weights.get(region.name)[index];
          if (w === 0) continue;
          dy += (Math.sin(t * region.freq * TAU + region.phase) * region.amp + p.breath * 0.009) * w;
        }
        for (const region of blinkRegions) {
          const w = weights.get(region.name)[index];
          if (w === 0) continue;
          if (!blinkReady) py = region.cy + (py - region.cy) * (1 - w * p.blink);
          dx += p.gaze.x * 0.025 * w;
          dy += p.gaze.y * 0.0134 * w;
        }
        for (const region of talkRegions) {
          if (staticMesh) break;
          const w = weights.get(region.name)[index];
          if (w === 0) continue;
          py = region.cy + (py - region.cy) * (1 + w * p.mouth * 0.8);
        }
        for (const region of waveRegions) {
          const w = weights.get(region.name)[index];
          if (w === 0 || !wave) continue;
          if (staticMesh) break;
          dy -= 0.05 * w * Math.max(0, wave);
          dx += 0.012 * w * Math.sin(now / 70);
        }
        if (!staticMesh) {
          dx += p.lag.x * (0.2 + 0.8 * v) + shake;
          dy += p.lag.y * (0.2 + 0.8 * v);
        }

        let x = u + dx;
        let y = py + dy + hop;
        if (sq > 0 && !staticMesh) {
          x = pivot.x + (x - pivot.x) * sqX;
          y = pivot.y + (y - pivot.y) * sqY;
        }
        if (staticMesh) {
          positions[index * 2] = ((left + x * drawW) / currentCss.w) * 2 - 1;
          positions[index * 2 + 1] = 1 - ((top + y * drawH) / currentCss.h) * 2;
          continue;
        }
        const rx = pivot.x + (x - pivot.x) * cos - (y - pivot.y) * sin;
        const ry = pivot.y + (x - pivot.x) * sin + (y - pivot.y) * cos;
        positions[index * 2] = ((left + rx * drawW) / currentCss.w) * 2 - 1;
        positions[index * 2 + 1] = 1 - ((top + ry * drawH) / currentCss.h) * 2;
      }

      gl.useProgram(program);
      gl.viewport(0, 0, activeCanvas.width, activeCanvas.height);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, glState.texture);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, glState.blinkTexture);
      gl.activeTexture(gl.TEXTURE0);
      if (hasBlinkFrame) gl.uniform1f(glState.uBlinkMix, blinkMix);
      gl.bindBuffer(gl.ARRAY_BUFFER, glState.positionBuffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, positions);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, glState.indexBuffer);
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
      return true;
    }

    function drawCanvas2D(now) {
      if (!spriteLoaded) return false;
      syncCanvasSize(false);
      const ctx = activeCanvas.getContext('2d');
      if (!ctx) return false;
      const t = now / 1000;
      const p = pose;
      const jumpP = activeMotionAmount('jump', now) || activeMotionAmount('poke', now);
      const hop = jumpP ? -Math.sin(Math.PI * jumpP) * 0.06 : 0;
      const baseW = Math.min(logical.w * scale, logical.w);
      const baseH = Math.min(logical.h * scale, logical.h);
      const fit = Math.min(
        1,
        logical.w / Math.max(1, baseW),
        logical.h / Math.max(1, baseH),
        (currentCss.w - 8) / Math.max(1, baseW),
        (currentCss.h - 4) / Math.max(1, baseH),
      );
      const drawW = baseW * fit;
      const drawH = baseH * fit;
      const left = (currentCss.w - drawW) / 2;
      const top = (currentCss.h - drawH) / 2;
      const breath = reducedMotion ? p.breath * 0.4 : p.breath;
      activeCanvas.style.opacity = String(opacity);
      ctx.setTransform(currentDpr, 0, 0, currentDpr, 0, 0);
      ctx.clearRect(0, 0, currentCss.w, currentCss.h);
      ctx.save();
      ctx.translate(left + drawW / 2, top + drawH * pivot.y + hop * drawH);
      if (!staticMesh) {
        ctx.rotate(p.lean + Math.sin(t * 0.6) * 0.002);
        ctx.scale(1 + p.squash * 0.045, 1 - p.squash * 0.07 + breath * 0.011);
      }
      ctx.drawImage(spriteImage, -drawW / 2, -drawH * pivot.y, drawW, drawH);
      if (blinkReady && blinkImage && p.blink > 0.001) {
        ctx.globalAlpha = clamp01(p.blink);
        ctx.drawImage(blinkImage, -drawW / 2, -drawH * pivot.y, drawW, drawH);
        ctx.globalAlpha = 1;
      }
      ctx.restore();
      return true;
    }

    loadSprite();
    loadBlink();

    return {
      /** @param {object} next Pose（见 §13.6，另有可选 lag {x,y}） */
      setPose(next) {
        autoPose = false;
        sanitizePose(next);
      },
      /** @param {{name:string,durationMs?:number,loop?:boolean,priority?:number}} cue */
      playMotion(cue) {
        if (!cue || typeof cue !== 'object') return false;
        const name = String(cue.name || '');
        if (!name || name === 'idle') return false;
        const durationMs = Math.round(clamp(cue.durationMs === undefined ? 700 : cue.durationMs, 30, 15000));
        const priority = Math.round(clamp(cue.priority === undefined ? 1 : cue.priority, 0, 9));
        const now = nowMs();
        const current = motions.get(name);
        if (current && !current.loop && now < current.until && current.priority > priority) return false;
        motions.set(name, {
          start: now,
          until: now + durationMs,
          durationMs,
          priority,
          loop: cue.loop === true,
        });
        return true;
      },
      /** Pointer in normalised sprite coordinates (0..1). */
      setPointer(x, y, active) {
        if (active === false) return;
        if (Number.isFinite(Number(x)) && Number.isFinite(Number(y))) {
          if (autoPose) {
            pose.gaze.x = clamp((Number(x) - eyeRegionCentre.x) * 2, -1, 1);
            pose.gaze.y = clamp((Number(y) - eyeRegionCentre.y) * 2, -1, 1);
          }
        }
      },
      setScale(next) {
        scale = clamp(next, 0.4, 1.8);
      },
      setOpacity(next) {
        opacity = clamp(next, 0.2, 1);
        activeCanvas.style.opacity = String(opacity);
      },
      setReducedMotion(next) {
        reducedMotion = next === true;
      },
      setDpr(next) {
        currentDpr = clamp(next, 1, MAX_DPR);
        syncCanvasSize(true);
      },
      /**
       * Draw one frame. The caller owns requestAnimationFrame so PetDriver and
       * the renderer share a single clock.
       */
      render(now) {
        if (disposed) return false;
        const at = Number.isFinite(Number(now)) ? Number(now) : nowMs();
        if (autoPose) sanitizePose(defaultPose(at));
        let drew = false;
        try {
          drew = backend === 'webgl' ? drawWebGL(at) : drawCanvas2D(at);
        } catch (error) {
          reportError(error);
          if (backend === 'webgl') {
            try { glState = null; } catch {}
            createFallbackCanvas();
            drew = drawCanvas2D(at);
          }
        }
        if (drew && !firstFrameReported) {
          firstFrameReported = true;
          markReady();
        }
        if (drew) {
          metrics.frames += 1;
          metrics.lastFrameAt = at;
        }
        return drew;
      },
      hitTest,
      /** 256×256 alpha 掩膜（1=不透明）；主进程轮询命中用。未加载时返回 null。 */
      getHitMask() {
        return mask ? mask.slice() : null;
      },
      getMetrics() {
        return { ...metrics };
      },
      getBackend() {
        return backend;
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        try {
          if (glState) {
            gl.deleteBuffer(glState.positionBuffer);
            gl.deleteBuffer(glState.uvBuffer);
            gl.deleteBuffer(glState.indexBuffer);
            gl.deleteTexture(glState.texture);
            gl.deleteTexture(glState.blinkTexture);
            gl.deleteProgram(program);
            glState = null;
          }
        } catch {}
        if (activeCanvas !== canvas && activeCanvas.parentElement) {
          try { activeCanvas.parentElement.removeChild(activeCanvas); } catch {}
          canvas.style.display = '';
          canvas.id = activeCanvas.id || canvas.id || 'fish';
        }
      },
    };
  }

  return { createCharacter, mergeRig, weightAt, smoothstep };
});
