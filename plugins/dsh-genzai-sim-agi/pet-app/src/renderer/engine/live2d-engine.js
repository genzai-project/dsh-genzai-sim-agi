/**
 * GENZAI 桌宠 · Live2D 渲染后端（P66-S3；P67-S5 接 A8 Q 版皮肤）
 *
 * 用 pixi-live2d-display（Cubism 4 UMD，MIT）把 Live2D `.moc3` 渲染成真 Live2D：
 * Idle motion、EyeBlink 组、hair/eye physics 全由模型自己跑；本层只做
 * 「窗口/DPI/缩放/视线/嘴型/强制眨眼/动作 cue」的桥接，**不写全身 Angle/Body 参数**，
 * 因此不会出现 mesh 那种整张图被扭的感觉。
 *
 * P67-S5：模型可以来自运行期皮肤包（`pet-asset://skin/<id>/…`）。额外的模型无关能力：
 *   - 语义动作表（皮肤 skin.json actions → Cubism motion group）与表情表（→ expression 名）；
 *   - 切动作时把参数复位到模型默认值（A8 的道具参数会残留，不修模型）；
 *   - 真 alpha 命中掩膜（WebGL 画布采样）、模型自带 EyeBlink（闭眼策略由皮肤 payload.disableBlink 决定）。
 *
 * 依赖（运行时按顺序 `<script>` 加载，不是 npm 依赖）：
 *   vendor/pixi.min.js → pet-core://core/live2dcubismcore.min.js
 *   → vendor/cubism4.min.js → vendor/cubism4-color-compat.js
 * Core 不进 git；由主进程取到数据目录后经自定义协议提供。
 *
 * 接口与 mesh-engine 保持一致：createCharacter(canvas, options) →
 *   {setPose, playMotion, playAction, setExpression, clearExpression, setPointer, setScale,
 *    setOpacity, setReducedMotion, render, hitTest, getHitMask, getEyeOpen, getBackend,
 *    getMetrics, getDebug, dispose}
 *
 * P70-S5（hybrid 接入，均为向后兼容的加法）：
 *   - 动作引用支持 `Group#Index`（0 起始，确定性选组内第几条；`Idle#6`），
 *     旧皮肤的 `Group` 仍然走 SDK 原随机取法，行为不变；
 *   - `idleMotionGroup` 可关掉 SDK 的随机 Idle 兜底（hybrid 传哨兵组，绝不随机待机）；
 *   - `headTurn:true` + `setDirection(5 方向)` 写 ParamAngleX/Y（不传则完全不写头身角度，旧行为不变）；
 *   - `align {scale,x,y}` 按实测脚底/画幅做每层锚点（默认 1/0/0 = 原取景）；
 *   - `getMotionInfo()` 暴露动作是否确定（hybrid 用来拒收多条的随机 Idle）；
 *   - `onMotionFinish` 回调：非循环动作播完由 hybrid 回确定性待机。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PetLive2D = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // P69：命中盒判定唯一来源（主进程 require；renderer 由 <script> 挂 window.PetHitbox）。
  const hitboxApi = (typeof module === 'object' && module.exports && typeof require === 'function')
    ? require('../hitbox')
    : (typeof globalThis !== 'undefined' ? globalThis.PetHitbox : null);

  const clamp = (value, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
  };
  const clamp01 = (value) => clamp(value, 0, 1);

  // P71-S2：genzai-v4 的次级运动微风。模型里若存在这些参数，就按各自独立相位/频率注入；
  // 它们只作为 moc3 物理链（尾巴/呆毛/中国结/流苏/腰间飘带/左臂/右臂）的输入，不直接改画面层。
  // 旧皮肤没有这些参数时完全不生效（逐项按参数表过滤）。reduced-motion 时时间不前进，风停。
  // P72-R8：待机微风一次有界微调——仅把注入的微风驱动幅度放大 12%（WIND_GAIN），输出仍按既有 ±1 上限封顶。
  // 不改参数范围、物理数据、moc3/贴图，不加滑杆；breeze:false / 无 ParamWind* 的旧皮肤 / reduced-motion 行为不变。
  const WIND_GAIN = 1.12;
  const BREEZE = Object.freeze([
    { id: 'ParamWindTail', amp: 0.90, freq: 1.30, phase: 0.0, harmonic: 0.15, harmonicFreq: 2.15, harmonicPhase: 1.1 },
    { id: 'ParamWindAhoge', amp: 0.95, freq: 1.55, phase: 1.7, harmonic: 0.05, harmonicFreq: 2.50, harmonicPhase: 0.4 },
    { id: 'ParamWindKnot', amp: 0.95, freq: 1.00, phase: 2.6, harmonic: 0.05, harmonicFreq: 1.90, harmonicPhase: 2.0 },
    { id: 'ParamWindTassel', amp: 0.95, freq: 1.80, phase: 0.9, harmonic: 0.08, harmonicFreq: 2.60, harmonicPhase: 1.5 },
    { id: 'ParamWindWaist', amp: 0.95, freq: 0.95, phase: 3.4, harmonic: 0.05, harmonicFreq: 1.80, harmonicPhase: 0.7 },
    { id: 'ParamWindArmL', amp: 0.95, freq: 1.15, phase: 4.2, harmonic: 0.05, harmonicFreq: 1.95, harmonicPhase: 1.9 },
    { id: 'ParamWindArmR', amp: 0.95, freq: 1.30, phase: 5.1, harmonic: 0.05, harmonicFreq: 2.10, harmonicPhase: 2.7 },
  ]);

  /** P70-S5：动作引用 `Group` 或 `Group#Index`（0 起始）。非法引用返回 null。 */
  function parseMotionRef(value) {
    const text = String(value == null ? '' : value).trim();
    if (!text) return null;
    const hash = text.indexOf('#');
    if (hash < 0) return { group: text, index: null, ref: text };
    const group = text.slice(0, hash).trim();
    const indexText = text.slice(hash + 1).trim();
    if (!group || !/^\d+$/.test(indexText)) return null;
    const index = Number(indexText);
    if (!Number.isSafeInteger(index) || index < 0) return null;
    return { group, index, ref: `${group}#${index}` };
  }

  let vendorPromise = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.onload = () => resolve(src);
      script.onerror = () => reject(new Error(`脚本加载失败：${src}`));
      document.head.appendChild(script);
    });
  }

  /** 依次加载 pixi → Core → cubism4 → 颜色兼容层；失败抛出可读原因。 */
  function ensureVendor(vendorBase, coreUrl) {
    if (typeof window !== 'undefined' && window.PIXI && window.PIXI.live2d) return Promise.resolve();
    if (!vendorPromise) {
      vendorPromise = (async () => {
        const base = String(vendorBase || '../../vendor/').replace(/\/?$/, '/');
        await loadScript(`${base}pixi.min.js`);
        await loadScript(coreUrl);
        if (!window.Live2DCubismCore) throw new Error('Cubism Core 未加载');
        await loadScript(`${base}cubism4.min.js`);
        await loadScript(`${base}cubism4-color-compat.js`);
      })().catch((error) => {
        vendorPromise = null;
        throw error;
      });
    }
    return vendorPromise.then(() => {
      if (!window.PIXI || !window.PIXI.live2d) throw new Error('pixi-live2d-display 未挂到 PIXI.live2d');
    });
  }

  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} options {coreUrl, settingsUrl, vendorBase, width, height, scale, opacity,
   *   reducedMotion, hitboxes, onError}
   * @returns {Promise<object>} Live2D 角色句柄
   */
  async function createCharacter(canvas, options) {
    const opts = options && typeof options === 'object' ? options : {};
    await ensureVendor(opts.vendorBase, opts.coreUrl);
    if (!canvas) throw new Error('Live2D 需要 canvas');
    let width = Math.max(1, Math.round(Number(opts.width) || 240));
    let height = Math.max(1, Math.round(Number(opts.height) || 335));
    const win = window;
    const dpr = clamp(opts.dpr || win.devicePixelRatio || 1, 1, 3);
    const alignSrc = opts.align && typeof opts.align === 'object' ? opts.align : {};
    const alignNumber = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    const align = {
      scale: clamp(alignNumber(alignSrc.scale, 1), 0.3, 2),
      x: clamp(alignNumber(alignSrc.x, 0), -240, 240),
      y: clamp(alignNumber(alignSrc.y, 0), -240, 240),
    };
    const headTurn = opts.headTurn === true;
    const idleMotionGroup = opts.idleMotionGroup === undefined ? 'Idle' : String(opts.idleMotionGroup);

    const app = new window.PIXI.Application({
      view: canvas,
      width,
      height,
      resolution: dpr,
      autoDensity: true,
      autoStart: false,
      antialias: true,
      backgroundAlpha: 0,
      // PIXI 默认清屏色是白色；alpha=0 时 RGB 仍是白，网格/贴图接缝的细小间隙会透出白线。
      // 改成黑色清屏（alpha 仍 0），接缝就是透明黑，不会再出现白色网格/矩形。
      backgroundColor: 0x000000,
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
    });
    // pixi-live2d-display 的 shader 按预乘 alpha 混合（ONE / ONE_MINUS_SRC_ALPHA），
    // 但它自己上传贴图时不置 UNPACK_PREMULTIPLY_ALPHA_WEBGL；模型贴图透明区是白 RGB，
    // 不预乘就会在每个 drawable 边缘出现一圈白线（截图里的“细网格线”）。
    try {
      const gl = app.renderer && app.renderer.gl;
      if (gl) gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    } catch {}
    const model = await window.PIXI.live2d.Live2DModel.from(opts.settingsUrl, {
      autoInteract: false,
      autoUpdate: false,
      idleMotionGroup,
    });
    app.stage.addChild(model);

    const internal = model.internalModel;
    const core = internal && internal.coreModel ? internal.coreModel : null;
    // P71-S2 微风：只在模型确实带上这些参数时启用（旧皮肤逐项不命中）。
    const breezeEnabled = opts.breeze !== false;
    const coreParamIds = new Set();
    if (core && breezeEnabled) {
      try {
        const count = typeof core.getParameterCount === 'function' ? Number(core.getParameterCount()) || 0 : 0;
        for (let index = 0; index < count; index += 1) {
          const id = (Array.isArray(core._parameterIds) && core._parameterIds[index])
            || (typeof core.getParameterId === 'function' ? core.getParameterId(index) : '');
          if (id) coreParamIds.add(String(id));
        }
      } catch { /* 参数表读不到就不注入微风 */ }
    }
    const breezeParams = BREEZE.filter((item) => coreParamIds.has(item.id));
    let breezeClock = 0;
    // P66-S3 历史第三方模型的自动绑定没有闭眼美术，ParamEyeLOpen→0 会把
    // 虹膜/眼白/睫毛挤成“蝴蝶”。默认沿用旧行为（关自动眨眼），只有明确 disableBlink:false
    // 的模型（P67-S5 的 A8 Q 版自带 EyeBlink 组）才让模型自己眨眼。
    let blinkDisabled = false;
    try {
      if (internal && 'eyeBlink' in internal && opts.disableBlink !== false) {
        internal.eyeBlink = null;
        blinkDisabled = true;
      }
    } catch { /* 不同版本没有 eyeBlink 字段时忽略 */ }
    const modelWidth = Math.max(1, Number(internal && internal.width) || 1);
    const modelHeight = Math.max(1, Number(internal && internal.height) || 1);
    let userScale = clamp(opts.scale === undefined ? 0.9 : opts.scale, 0.4, 1.2);
    const modelScale = clamp(opts.modelScale === undefined ? 1 : opts.modelScale, 0.3, 2);
    let opacity = clamp(opts.opacity === undefined ? 1 : opts.opacity, 0.2, 1);
    let reducedMotion = opts.reducedMotion === true;
    let disposed = false;
    let pose = { gaze: { x: 0, y: 0 }, blink: 0, mouth: 0 };
    let lastFrameAt = null;
    const hitboxes = Array.isArray(opts.hitboxes) ? opts.hitboxes : [];
    const stats = { frames: 0, backend: 'live2d', modelWidth, modelHeight, fitScale: 1, motion: '', expression: '', blinkDisabled, direction: 'front', headTurn, idleMotionGroup };
    // P70-S5：5 方向转头（AngleX/Y，模型参数存在时由 hybrid 打开；旧皮肤不写）。
    const HEAD_ANGLES = Object.freeze({
      left: { x: -15, y: 0 },
      right: { x: 15, y: 0 },
      up: { x: 0, y: 15 },
      down: { x: 0, y: -15 },
    });
    let headDirection = 'front';
    let headAngle = { x: 0, y: 0 };

    // P67-S5：皮肤的动作表（语义动作 → Cubism motion group）与表情表（语义 → expression 名）。
    // 不认识的语义动作直接返回 false，由 character 决定是否退回默认 cue。
    const motionMap = opts.motions && typeof opts.motions === 'object' ? opts.motions : {};
    const expressionMap = opts.expressions && typeof opts.expressions === 'object' ? opts.expressions : {};

    function fit() {
      const fitScale = Math.min(width / modelWidth, height / modelHeight);
      const scale = fitScale * userScale * modelScale * align.scale;
      model.scale.set(scale);
      model.x = (width - modelWidth * scale) / 2 + align.x;
      model.y = (height - modelHeight * scale) / 2 + align.y;
      model.alpha = opacity;
      stats.fitScale = scale;
    }
    fit();

    function applyParameters() {
      if (!core || typeof core.setParameterValueById !== 'function') return;
      const set = (id, value) => {
        try { core.setParameterValueById(id, value); } catch { /* 不同 Core/参数名差异不影响出画 */ }
      };
      // 只有眼睛/嘴；Idle motion 已经负责头身呼吸，这里不再写全身角度。
      set('ParamEyeBallX', clamp(pose.gaze.x, -1, 1) * 0.9);
      set('ParamEyeBallY', clamp(pose.gaze.y, -1, 1) * 0.8);
      set('ParamMouthOpenY', clamp01(pose.mouth));
      // P70-S5：hybrid 的 5 方向转头。front 时不写，交还 Idle motion 自己的头部微动。
      reapplyHeadTurn();
    }
    // P71-S2：转头角度要在 motion 之后、物理之前写入（afterMotionUpdate），这样尾巴/呆毛/飘带的
    // 物理链才能把「头/身体在动」当输入；beforeModelUpdate 再写一次只负责覆盖 focus 的叠加。
    function reapplyHeadTurn() {
      if (!headTurn || !core) return;
      if (headAngle.x !== 0 || headAngle.y !== 0) {
        try {
          core.setParameterValueById('ParamAngleX', headAngle.x);
          core.setParameterValueById('ParamAngleY', headAngle.y);
          core.setParameterValueById('ParamBodyAngleX', headAngle.x * 0.22);
        } catch { /* ignore */ }
      }
    }
    function updateHeadTurn() {
      if (!headTurn) return;
      const target = HEAD_ANGLES[headDirection];
      if (target) {
        const ease = reducedMotion ? 1 : 0.25;
        headAngle.x += (target.x - headAngle.x) * ease;
        headAngle.y += (target.y - headAngle.y) * ease;
      } else if (headAngle.x !== 0 || headAngle.y !== 0) {
        headAngle.x = 0;
        headAngle.y = 0;
      }
      reapplyHeadTurn();
    }
    if (internal && typeof internal.on === 'function') {
      // 与 gawuwuwu/dsh-live2d 同样的时序：motion/eyeBlink/physics 之后、core.update() 之前写参数。
      internal.on('beforeModelUpdate', applyParameters);
      if (headTurn) internal.on('afterMotionUpdate', updateHeadTurn);
    }
    // 微风参数必须在 motion 更新之前写入，物理（在 motion 之后求值）才能把它当输入；
    // 当前参数不参与任何 motion3 曲线，所以不会被 motion 覆写。
    function applyBreeze() {
      if (!breezeParams.length || !core) return;
      const t = breezeClock;
      for (const item of breezeParams) {
        const value = reducedMotion ? 0 : clamp(
          WIND_GAIN * (
            item.amp * Math.sin(item.freq * t + item.phase)
            + item.amp * item.harmonic * Math.sin(item.harmonicFreq * t + item.harmonicPhase)),
          -1, 1);
        try { core.setParameterValueById(item.id, value); } catch { /* 参数不存在不影响 */ }
      }
    }
    if (breezeParams.length && internal && typeof internal.on === 'function') {
      internal.on('beforeMotionUpdate', applyBreeze);
    }

    // 命中：P67-S5 起优先用真 alpha 掩膜（主进程同款）；掩膜还没生成时退回 manifest 命中盒。
    function hitTest(nx, ny) {
      if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) return false;
      const mask = buildHitMask();
      if (mask) {
        const px = Math.min(255, Math.max(0, Math.floor(nx * 256)));
        const py = Math.min(255, Math.max(0, Math.floor(ny * 256)));
        return mask[py * 256 + px] === 1;
      }
      for (const box of hitboxes) {
        if (!box || typeof box !== 'object') continue;
        if (hitboxApi && hitboxApi.hitboxContains && hitboxApi.hitboxContains(box, nx, ny)) return true;
      }
      return false;
    }

    const MOTION_BY_CUE = Object.freeze({
      jump: 'Nod', wave: 'Nod', wake: 'Nod', poke: 'Shake', shiver: 'Shake',
    });

    /** 皮肤语义动作 → (group,index)；没有皮肤表时退回旧 cue 表；语义名本身是 group 时直接试。 */
    function resolveMotion(name) {
      const key = String(name || '');
      if (!key) return null;
      let ref = '';
      if (motionMap[key]) ref = String(motionMap[key]);
      else if (MOTION_BY_CUE[key]) ref = MOTION_BY_CUE[key];
      else ref = key;
      const parsed = parseMotionRef(ref);
      if (!parsed) return null;
      const manager = model.internalModel && model.internalModel.motionManager;
      const definitions = manager && manager.definitions ? manager.definitions : null;
      if (!definitions) return { ...parsed, count: 0, definition: null };
      const list = definitions[parsed.group];
      if (!Array.isArray(list) || !list.length) return null;
      if (parsed.index !== null && parsed.index >= list.length) return null;
      return { ...parsed, count: list.length, definition: list[parsed.index === null ? 0 : parsed.index] || null };
    }

    /**
     * P67-S5：切动作前把参数恢复到默认值。
     * A8 模型的道具（锤子/泡泡糖/自拍手机）是普通参数驱动的；上一段动作结束后
     * 新动作不一定会重写这些参数，不重置就会出现“锤子一直举着”。这里只复位到模型
     * 自带默认值，不修模型、不改美术（不属“深修模型”）。
     */
    function resetParameters() {
      if (!core || typeof core.getParameterCount !== 'function' || typeof core.setParameterValueByIndex !== 'function') return false;
      try {
        const count = Number(core.getParameterCount()) || 0;
        for (let index = 0; index < count; index += 1) {
          const value = typeof core.getParameterDefaultValue === 'function' ? core.getParameterDefaultValue(index) : NaN;
          if (Number.isFinite(value)) core.setParameterValueByIndex(index, value);
        }
        return true;
      } catch {
        return false;
      }
    }

    /** 诊断：哪些参数还在默认值之外（皮肤截图/排障用；不含用户数据）。 */
    function paramDebug(limit = 12) {
      if (!core || typeof core.getParameterCount !== 'function') return null;
      try {
        const count = Number(core.getParameterCount()) || 0;
        const out = [];
        for (let index = 0; index < count && out.length < limit; index += 1) {
          const id = (Array.isArray(core._parameterIds) ? String(core._parameterIds[index] || '') : '')
            || (typeof core.getParameterId === 'function' ? String(core.getParameterId(index) || '') : '');
          const value = core.getParameterValueByIndex(index);
          const def = typeof core.getParameterDefaultValue === 'function' ? core.getParameterDefaultValue(index) : NaN;
          if (!Number.isFinite(value) || !Number.isFinite(def)) continue;
          if (Math.abs(value - def) <= 0.05) continue;
          out.push({ id, value: Math.round(value * 100) / 100, def: Math.round(def * 100) / 100 });
        }
        return out;
      } catch {
        return null;
      }
    }

    function startMotion(name) {
      const resolved = resolveMotion(name);
      if (!resolved) return false;
      try {
        // 先停掉上一段 motion（否则上一段的参数会每帧写回），再播新的。
        try {
          const manager = model.internalModel && model.internalModel.motionManager;
          if (manager && typeof manager.stopAllMotions === 'function') manager.stopAllMotions();
        } catch {}
        // 物理/Idle 继续跑：只切换 motion group，不改身体参数。
        // P70-S5：Group#Index 用 SDK 的确定性选条目；旧 Group 不传 index，保持原随机语义。
        const result = resolved.index === null ? model.motion(resolved.group) : model.motion(resolved.group, resolved.index);
        resetParameters();
        if (result && typeof result.catch === 'function') result.catch(() => {});
        stats.motion = resolved.ref;
        return true;
      } catch {
        return false;
      }
    }
    /** P70-S5：给 hybrid 判定某个动作引用是否确定（单条 group 或 Group#Index）。 */
    function getMotionInfo(name) {
      const resolved = resolveMotion(name);
      if (!resolved) return { ok: false, deterministic: false, reason: 'motion-missing', name: String(name || '') };
      return {
        ok: true,
        name: String(name || ''),
        ref: resolved.ref,
        group: resolved.group,
        index: resolved.index,
        count: resolved.count,
        deterministic: resolved.index !== null || resolved.count === 1,
      };
    }

    // P70-S5：非循环动作播完的通知（hybrid 用它回确定性待机；旧皮肤不传就不触发）。
    let motionFinishListener = null;
    try {
      const manager = internal && internal.motionManager;
      if (manager && typeof manager.on === 'function') {
        motionFinishListener = () => {
          try {
            if (typeof opts.onMotionFinish === 'function') opts.onMotionFinish({ motion: stats.motion, at: Date.now() });
          } catch {}
        };
        manager.on('motionFinish', motionFinishListener);
      }
    } catch {}

    /** P67-S5：Live2D 命中掩膜（256×256 alpha）；渲染 2 帧后从 WebGL 画布取一次。 */
    let hitMaskCache = null;
    let hitMaskTried = false;
    function buildHitMask() {
      if (hitMaskCache || hitMaskTried || stats.frames < 2) return hitMaskCache;
      hitMaskTried = true;
      try {
        const size = 256;
        const off = document.createElement('canvas');
        off.width = size;
        off.height = size;
        const ctx = off.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(app.view, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        const mask = new Uint8Array(size * size);
        let hit = 0;
        for (let index = 0; index < mask.length; index += 1) {
          if (data[index * 4 + 3] >= 12) { mask[index] = 1; hit += 1; }
        }
        // 少于 80 个不透明格 = 还没画出来/全透明；下一帧再试。
        if (hit > 80) hitMaskCache = mask;
        else hitMaskTried = false;
      } catch {
        hitMaskTried = false;
        return null;
      }
      return hitMaskCache;
    }

    return {
      setPose(next) {
        const src = next && typeof next === 'object' ? next : {};
        const gaze = src.gaze && typeof src.gaze === 'object' ? src.gaze : {};
        pose = {
          gaze: { x: clamp(gaze.x, -1, 1), y: clamp(gaze.y, -1, 1) },
          blink: clamp01(src.blink),
          mouth: clamp01(src.mouth),
        };
      },
      playMotion(cue) {
        if (!cue || typeof cue !== 'object') return false;
        return startMotion(cue.name);
      },
      /** P67-S5：语义动作（idle/walk/click/pat/sleep/selfie…）→ motion group（或 Group#Index）。 */
      playAction(name) {
        return startMotion(name);
      },
      /** P70-S5：动作引用解析信息；deterministic=false 的多条 group 不能当混合层待机。 */
      getMotionInfo,
      /** P70-S5：5 方向转头（仅 headTurn:true 时生效；front 交还 Idle motion）。 */
      setDirection(direction) {
        const dir = String(direction || 'front').trim().toLowerCase();
        if (!headTurn) return false;
        if (dir !== 'front' && !HEAD_ANGLES[dir]) return false;
        headDirection = dir;
        stats.direction = dir;
        return true;
      },
      /** P67-S5：语义表情（happy/star/question/shy…）→ model3 Expressions 名。 */
      setExpression(name) {
        const key = String(name || '');
        const expression = expressionMap[key] || (key && !expressionMap[key] ? key : '');
        if (!expression) return false;
        try {
          const result = model.expression(expression);
          if (result && typeof result.catch === 'function') result.catch(() => {});
          stats.expression = expression;
          return true;
        } catch {
          return false;
        }
      },
      getExpression() {
        return stats.expression;
      },
      /** P67-S5：反应表情到点后清掉，回到模型默认表情（不叠加到下一相位）。 */
      clearExpression() {
        try {
          const manager = internal && internal.motionManager ? internal.motionManager.expressionManager : null;
          if (manager && typeof manager.resetExpression === 'function') manager.resetExpression();
          stats.expression = '';
          return true;
        } catch {
          return false;
        }
      },
      setPointer(x, y, active) {
        if (active === false) return;
        if (Number.isFinite(Number(x)) && Number.isFinite(Number(y))) {
          // 只看不转头：直接改眼睛注视（beforeModelUpdate 里写 ParamEyeBallX/Y）。
          pose.gaze.x = clamp((Number(x) - 0.5) * 2, -1, 1);
          pose.gaze.y = clamp((Number(y) - 0.37) * 2, -0.8, 0.8);
        }
      },
      setScale(next) {
        userScale = clamp(next, 0.4, 1.2);
        fit();
      },
      /** P71 验收后修：窗口内容区随形态大小改变时，PIXI 画布/取景一起跟着新尺寸；否则窗口变大人物不动。 */
      setSize(nextWidth, nextHeight) {
        if (disposed) return false;
        const w = Math.max(1, Math.round(Number(nextWidth) || width));
        const h = Math.max(1, Math.round(Number(nextHeight) || height));
        if (w === width && h === height) return false;
        width = w;
        height = h;
        try {
          app.renderer.resize(width, height);
        } catch {
          return false;
        }
        fit();
        return true;
      },
      setOpacity(next) {
        opacity = clamp(next, 0.2, 1);
        model.alpha = opacity;
      },
      setReducedMotion(next) {
        reducedMotion = next === true;
      },
      render(now) {
        if (disposed) return false;
        const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
        let dt = lastFrameAt === null ? 16 : at - lastFrameAt;
        dt = clamp(dt, 0, 100);
        lastFrameAt = at;
        try {
          if (!reducedMotion) breezeClock += dt / 1000;
          // P69：reduced-motion 停帧——dt=0 让 idle motion/physics 不再推进（与 frame 后端停帧同口径），
          // 但仍走 update 应用当前表情/参数，不会因为跳过 update 而卡在旧姿势。
          model.update(reducedMotion ? 0 : dt);
          app.render();
          stats.frames += 1;
          return true;
        } catch (error) {
          if (typeof opts.onError === 'function') opts.onError(error, false);
          return false;
        }
      },
      hitTest,
      getHitMask() {
        // P67-S5：真 alpha 掩膜（A8 模型轮廓与帧包不同，主进程命中/脚底都靠它）。
        return buildHitMask();
      },
      /** 当前眼睛开合（0=闭）：角色窗用它补画“闭眼”矢量，盖住自动绑定模型的闭眼缺陷。 */
      getEyeOpen() {
        try { return clamp01(core && core.getParameterValueById('ParamEyeLOpen')); } catch { return 1; }
      },
      getBackend() {
        return 'live2d';
      },
      getMetrics() {
        return {
          ...stats,
          reducedMotion,
          direction: headDirection,
          headTurn,
          align: { ...align },
          canvas: { width, height, dpr },
        };
      },
      /** 诊断：当前动作/表情/参数偏离默认值（皮肤截图与排障用）。 */
      getDebug() {
        return { motion: stats.motion, expression: stats.expression, direction: headDirection, params: paramDebug() };
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        try { if (internal && typeof internal.off === 'function') internal.off('beforeModelUpdate', applyParameters); } catch {}
        try { if (internal && typeof internal.off === 'function') internal.off('afterMotionUpdate', updateHeadTurn); } catch {}
        try { if (internal && typeof internal.off === 'function') internal.off('beforeMotionUpdate', applyBreeze); } catch {}
        try {
          if (motionFinishListener && internal && internal.motionManager && typeof internal.motionManager.off === 'function') {
            internal.motionManager.off('motionFinish', motionFinishListener);
          }
        } catch {}
        try { model.destroy(); } catch {}
        try { app.destroy(false, { children: true }); } catch {}
      },
    };
  }

  return { createCharacter, ensureVendor, loadScript, parseMotionRef };
});
