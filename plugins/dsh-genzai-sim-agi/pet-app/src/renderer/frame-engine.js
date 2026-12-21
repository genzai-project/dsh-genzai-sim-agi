/**
 * GENZAI 桌宠 · 逐帧渲染后端（P66-S3.5，R11a/R11b）
 *
 * 设计目标：默认只依赖 Electron 自带能力（HTML `<video>` + Canvas2D），
 * 不 import / 不加载 pixi、Live2D Cubism Core、第三方运行时。
 *
 * 组成：
 *   · 一个常驻播放的隐藏 idle `<video>`（切动作时不用等加载，回待机无空档）；
 *   · 一个动作 `<video>`（点击/拖拽/工作/睡觉/被吓/庆祝），one-shot 播完 `ended` 自动回 home；
 *   · `requestAnimationFrame` 把当前帧按 manifest.crop 取景、等比缩放到 300×340 内容区，
 *     透明 WebM 的 alpha 由 `drawImage` 原样带到 canvas；
 *   · 命中：idle 首帧绘制成 256×256 alpha 掩膜回传主进程（拿不到 alpha 时退回 manifest 矩形）。
 *
 * 纯逻辑（manifest 校验 / 取景 / 掩膜 / 动作导演）都从 createCharacter 里拆出来，
 * 便于 `scripts/test-frame-engine.mjs` 在 Node 里直接 require 测试。
 */
(function attachPetFrames(root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.PetFrames = api;
})(typeof window !== 'undefined' ? window : null, function buildPetFrames() {
  'use strict';

  // P69：命中盒判定唯一来源。frame-engine 必须保持零 require（test-frame-engine 红线），
  // 所以这里只从全局取：Browser 由 hitbox.js <script> 先挂 window.PetHitbox。
  const hitboxApi = typeof globalThis !== 'undefined' ? globalThis.PetHitbox : null;

  const SCHEMA = 1;
  const FALLBACK_CROP = Object.freeze({ x: 160, y: 0, w: 320, h: 360 });
  const MASK_SIZE = 256;
  const MASK_THRESHOLD = 12;
  const ACTION_ID_RE = /^[a-z][a-z0-9-]{0,23}$/;
  const FILE_RE = /^[A-Za-z0-9._/-]{1,120}$/;
  /** P68-S7：待机 5 方向变体（帧包动作 id = idle-<dir>）。顺序固定，便于诊断/测试。 */
  const IDLE_VARIANTS = Object.freeze(['front', 'left', 'right', 'up', 'down']);
  const IDLE_VARIANT_SET = new Set(IDLE_VARIANTS);
  const DEFAULT_CROSSFADE_MS = 120;
  const DEFAULT_GAZE_DEADZONE = 0.12;
  const DEFAULT_GAZE_DEBOUNCE_MS = 80;
  /** P70-S7：动作视频 watchdog（到点还没出帧就上报，由 character 退安全待机/换后端）。 */
// P71 验收后：与 hybrid 的帧动作看门狗同口径放宽到 5s，避免真实桌面冷启动误判超时。
const DEFAULT_ACTION_TIMEOUT_MS = 5000;
  /** MediaError.code → 固定原因码；错误正文/路径永不进结构化失败事件。 */
  const MEDIA_REASONS = Object.freeze({ 1: 'aborted', 2: 'network', 3: 'decode', 4: 'src' });
  const SCENE_ACTIONS = Object.freeze({
    idle: 'idle',
    blink: 'idle',
    static: 'idle',
    click: 'click',
    pat: 'click',
    poke: 'click',
    drag: 'drag',
    work: 'work',
    sleep: 'sleep',
    scared: 'scared',
    caught: 'scared',
    done: 'done',
    // P66-S6：帧包没有“偷看”素材，先用被吓到→装睡代。
    peek: 'scared',
  });

  function toNumber(value, fallback) {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  /**
   * P70-S5：每层对齐（实测脚底/画幅后写进 skin.json 的 hybrid.align；缺省 1/0/0 = 原取景）。
   * scale 绕内容区中心缩放，x/y 是 CSS 像素偏移；画画面与命中掩膜共用同一套变换。
   */
  function normalizeAlign(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const number = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
    return {
      scale: clamp(number(src.scale, 1), 0.3, 2),
      x: clamp(number(src.x, 0), -240, 240),
      y: clamp(number(src.y, 0), -240, 240),
    };
  }

  /** 把 fitRect 的结果按 align 套一层变换；缺省值返回原 rect（像素完全不变）。 */
  function alignRect(rect, align, width, height) {
    const a = align && typeof align === 'object' ? align : null;
    if (!a || (a.scale === 1 && a.x === 0 && a.y === 0)) return rect;
    const contentW = Math.max(1, toNumber(width, 300));
    const contentH = Math.max(1, toNumber(height, 340));
    const drawW = rect.width * a.scale;
    const drawH = rect.height * a.scale;
    return {
      ...rect,
      left: (contentW - drawW) / 2 + a.x,
      top: (contentH - drawH) / 2 + a.y,
      width: drawW,
      height: drawH,
      factor: rect.factor * a.scale,
    };
  }

  function normalizeCrop(raw, source) {
    const crop = raw && typeof raw === 'object' ? raw : {};
    // 有 source 就夹进源尺寸（manifest 取景必须合法）；没有 source 时只要求正数，
    // 用于测试/自定义取景，不把 640×360 的默认值硬套到别的比例上。
    const hasSource = source && (toNumber(source.width, 0) > 0 || toNumber(source.height, 0) > 0);
    const maxW = hasSource ? toNumber(source.width, 640) : Number.MAX_SAFE_INTEGER;
    const maxH = hasSource ? toNumber(source.height, 360) : Number.MAX_SAFE_INTEGER;
    const w = clamp(toNumber(crop.w, FALLBACK_CROP.w), 16, maxW);
    const h = clamp(toNumber(crop.h, FALLBACK_CROP.h), 16, maxH);
    const x = clamp(toNumber(crop.x, FALLBACK_CROP.x), 0, maxW - w);
    const y = clamp(toNumber(crop.y, FALLBACK_CROP.y), 0, maxH - h);
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  }

  /**
   * 校验 manifest：只认 schema 1、纯相对文件名、必须有 idle、oneShot 与 loop 不冲突。
   * 返回 { ok, errors[], ids[], actions[] }；不抛异常，便于主进程安全降级。
   */
  function validateManifest(raw) {
    const errors = [];
    if (!raw || typeof raw !== 'object') return { ok: false, errors: ['manifest 不是对象'], ids: [], actions: [] };
    if (toNumber(raw.schema, 0) !== SCHEMA) errors.push('schema 必须是 1');
    const list = Array.isArray(raw.actions) ? raw.actions : [];
    if (!list.length) errors.push('actions 为空');
    const ids = [];
    const actions = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') { errors.push('action 不是对象'); continue; }
      const id = String(item.id || '');
      if (!ACTION_ID_RE.test(id)) { errors.push(`动作 id 非法：${id || '（空）'}`); continue; }
      if (ids.includes(id)) { errors.push(`动作 id 重复：${id}`); continue; }
      const file = String(item.file || '');
      if (!FILE_RE.test(file) || file.includes('..') || file.startsWith('/') || file.startsWith('\\')) {
        errors.push(`动作 ${id} 的文件名非法：${file || '（空）'}`);
        continue;
      }
      if (!/\.webm$/i.test(file)) errors.push(`动作 ${id} 不是 .webm：${file}`);
      const oneShot = item.oneShot === true;
      const loop = item.loop === true;
      if (oneShot && loop) errors.push(`动作 ${id} 不能同时 oneShot + loop`);
      ids.push(id);
      actions.push({
        id,
        file,
        label: String(item.label || id).slice(0, 24),
        loop,
        oneShot,
        crop: item.crop && typeof item.crop === 'object' ? item.crop : null,
      });
    }
    if (!ids.includes('idle')) errors.push('缺少 idle 动作');
    return { ok: errors.length === 0, errors, ids, actions };
  }

  function findAction(manifest, id) {
    const list = manifest && Array.isArray(manifest.actions) ? manifest.actions : [];
    return list.find((item) => item && item.id === id) || null;
  }

  function normalizePhaseActions(raw, manifest) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const ids = new Set((manifest && manifest.actions ? manifest.actions : []).map((item) => item.id));
    const out = {};
    for (const [phase, action] of Object.entries(source)) {
      if (typeof phase === 'string' && typeof action === 'string' && ids.has(action)) out[phase] = action;
    }
    return out;
  }

  /** 9 相位 / 调试场景 → 动作 id；未知场景返回 null（不抢当前动作）。 */
  function actionForScene(name, manifest) {
    const scene = String(name || '').trim().toLowerCase();
    if (!scene) return null;
    const mapped = SCENE_ACTIONS[scene];
    if (mapped && findAction(manifest, mapped)) return mapped;
    if (findAction(manifest, scene)) return scene;
    return null;
  }

  function actionForPhase(phase, manifest, phaseActions) {
    const table = phaseActions && typeof phaseActions === 'object' ? phaseActions : normalizePhaseActions(manifest && manifest.phaseActions, manifest);
    const key = String(phase || '');
    const action = table[key] || (key === 'peek' ? 'scared' : '');
    return action && findAction(manifest, action) ? action : 'idle';
  }

  /**
   * P68-S7：待机方向 → 帧包动作 id（front 允许回落到 idle 本体；老包没有变体就是 ''）。
   * 变体只认 manifest 里真实存在的 `idle-<dir>`，不在代码里硬编码文件。
   */
  function idleVariantFor(manifest, direction) {
    const dir = String(direction || '').trim().toLowerCase();
    if (!IDLE_VARIANT_SET.has(dir)) return '';
    if (findAction(manifest, `idle-${dir}`)) return `idle-${dir}`;
    return dir === 'front' && findAction(manifest, 'idle') ? 'idle' : '';
  }

  /** 包里实际可用的待机变体表；空对象 = 老包，行为完全不变。 */
  function idleVariants(manifest) {
    const out = {};
    for (const dir of IDLE_VARIANTS) {
      const id = idleVariantFor(manifest, dir);
      if (id) out[dir] = id;
    }
    return out;
  }

  /**
   * P68-S7：光标方位（-1..1，屏幕坐标 y 向下）→ 5 方向。
   * 死区内一律 front（防斜着划乱切）；横向/纵向按绝对值取主方向。
   */
  function gazeDirection(x, y, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const deadzone = clamp(toNumber(opts.deadzone, DEFAULT_GAZE_DEADZONE), 0, 0.9);
    const nx = clamp(toNumber(x, 0), -1, 1);
    const ny = clamp(toNumber(y, 0), -1, 1);
    const ax = Math.abs(nx);
    const ay = Math.abs(ny);
    if (ax < deadzone && ay < deadzone) return 'front';
    if (ay >= ax) return ny < 0 ? 'up' : 'down';
    return nx < 0 ? 'left' : 'right';
  }

  /**
   * P68-S7：方位防抖——同一个方向稳定 ≥debounceMs 才切，避免斜着划/抖动来回闪。
   * 纯逻辑，不碰 DOM；`feed(direction, now)` 返回 { changed, variant, pending, waited }。
   */
  function createGazeVariantGate(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const debounceMs = Math.max(0, toNumber(opts.debounceMs, DEFAULT_GAZE_DEBOUNCE_MS));
    let current = 'front';
    let pending = '';
    let pendingSince = 0;
    const norm = (value) => (IDLE_VARIANT_SET.has(String(value)) ? String(value) : 'front');
    return {
      feed(direction, now) {
        const dir = norm(direction);
        const at = toNumber(now, 0);
        if (dir !== pending) {
          pending = dir;
          pendingSince = at;
          return { changed: false, variant: current, pending, waited: 0 };
        }
        if (dir !== current && at - pendingSince >= debounceMs) {
          current = dir;
          return { changed: true, variant: current, pending, waited: at - pendingSince };
        }
        return { changed: false, variant: current, pending, waited: at - pendingSince };
      },
      reset(direction) {
        current = norm(direction);
        pending = current;
        pendingSince = 0;
        return current;
      },
      snapshot() {
        return { current, pending, pendingSince, debounceMs };
      },
    };
  }

  /** 交叉淡化进度 0→1（120ms 默认）；用于两路待机视频的 alpha 混合。 */
  function crossfadeProgress(startAt, now, ms) {
    const duration = Math.max(0, toNumber(ms, DEFAULT_CROSSFADE_MS));
    if (duration <= 0) return 1;
    const elapsed = Math.max(0, toNumber(now, 0) - toNumber(startAt, 0));
    return clamp(elapsed / duration, 0, 1);
  }

  /**
   * 动作导演：记录 current/home、one-shot 播完回 home。
   * 纯逻辑，不碰 DOM；`request(id, {force, now, reason})` 有 120ms 切换冷却，
   * 防止宿主相位轮询/连续点击把画面抖成幻灯片。
   */
  function createActionDirector(manifest, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const cooldownMs = Math.max(0, toNumber(opts.cooldownMs, 120));
    const byId = new Map((manifest && manifest.actions ? manifest.actions : []).map((item) => [item.id, item]));
    let home = 'idle';
    let current = 'idle';
    let oneShot = false;
    let changedAt = 0;
    let switches = 0;
    let endedCount = 0;
    let lastReason = 'init';

    function entry(id) {
      return byId.get(id) || null;
    }

    function request(id, requestOptions) {
      const requestOpts = requestOptions && typeof requestOptions === 'object' ? requestOptions : {};
      const next = entry(id);
      if (!next) return { ok: false, code: 'FRAME_ACTION_UNKNOWN', action: current, changed: false };
      const now = toNumber(requestOpts.now, 0);
      const force = requestOpts.force === true;
      if (id === current && !force) {
        return { ok: true, action: current, changed: false, oneShot, reason: 'same' };
      }
      if (!force && changedAt > 0 && now - changedAt < cooldownMs) {
        return { ok: true, action: current, changed: false, oneShot, reason: 'cooldown' };
      }
      if (!next.oneShot) home = next.id;
      current = next.id;
      oneShot = next.oneShot === true;
      changedAt = now;
      switches += 1;
      lastReason = String(requestOpts.reason || 'switch').slice(0, 24);
      return {
        ok: true,
        action: current,
        changed: true,
        oneShot,
        loop: !oneShot,
        entry: next,
        reason: lastReason,
      };
    }

    function ended(now) {
      if (!oneShot) return { ok: true, action: current, changed: false, oneShot: false, reason: 'not-one-shot' };
      const from = current;
      current = home;
      oneShot = false;
      changedAt = toNumber(now, 0);
      switches += 1;
      endedCount += 1;
      lastReason = 'ended';
      return {
        ok: true,
        action: current,
        changed: current !== from,
        from,
        oneShot: false,
        entry: entry(current),
        reason: 'ended',
      };
    }

    function setHome(id) {
      const next = entry(id);
      if (!next || next.oneShot) return false;
      home = next.id;
      return true;
    }

    function snapshot() {
      return {
        action: current,
        home,
        oneShot,
        switches,
        ended: endedCount,
        changedAt,
        lastReason,
      };
    }

    return {
      request,
      ended,
      setHome,
      snapshot,
      getAction() { return current; },
      getHome() { return home; },
      has(id) { return byId.has(id); },
    };
  }

  /** 等比取景：crop → 内容区（letterbox），缩放大只往下缩，绝不超出内容区。 */
  function fitRect(crop, width, height, scale) {
    const normalized = normalizeCrop(crop, null);
    const contentW = Math.max(1, toNumber(width, 300));
    const contentH = Math.max(1, toNumber(height, 340));
    const zoom = clamp(toNumber(scale, 1), 0.4, 1.8);
    const fitFactor = Math.min(contentW / normalized.w, contentH / normalized.h);
    // 第二道保险：即使 settings.scale > 1，画面也不出 300×340 内容区。
    const factor = Math.min(fitFactor, fitFactor * zoom);
    const drawW = normalized.w * factor;
    const drawH = normalized.h * factor;
    return {
      left: (contentW - drawW) / 2,
      top: (contentH - drawH) / 2,
      width: drawW,
      height: drawH,
      factor,
      crop: normalized,
    };
  }

  /** canvas 背板像素：按 DPI 放大并夹在 1–3 倍，100/150/200% 都不糊。 */
  function pixelSize(cssSize, dpr) {
    const css = Math.max(1, toNumber(cssSize, 1));
    const ratio = clamp(toNumber(dpr, 1), 1, 3);
    return Math.max(1, Math.round(css * ratio));
  }

  function maskFromRgba(rgba, size, threshold) {
    const side = Math.max(1, Math.round(toNumber(size, MASK_SIZE)));
    const limit = toNumber(threshold, MASK_THRESHOLD);
    const out = new Uint8Array(side * side);
    if (!rgba || typeof rgba.length !== 'number') return out;
    for (let index = 0; index < out.length; index += 1) {
      const alpha = rgba[index * 4 + 3];
      out[index] = Number.isFinite(alpha) && alpha >= limit ? 1 : 0;
    }
    return out;
  }

  /** manifest.hit.fallback 里的矩形命中盒（掩膜没算出来时的兜底）。 */
  function fallbackHitboxes(manifest) {
    const hit = manifest && manifest.hit && typeof manifest.hit === 'object' ? manifest.hit : {};
    const boxes = Array.isArray(hit.fallback) ? hit.fallback : [];
    return boxes.filter((box) => box && typeof box === 'object');
  }

  function hitTestFallback(nx, ny, manifest) {
    const boxes = fallbackHitboxes(manifest);
    const list = boxes.length ? boxes : [
      { id: 'head', shape: 'rect', x: 0.3, y: 0.04, w: 0.4, h: 0.36 },
      { id: 'body', shape: 'rect', x: 0.12, y: 0.32, w: 0.76, h: 0.66 },
    ];
    const box = hitboxApi && typeof hitboxApi.hitboxPick === 'function'
      ? hitboxApi.hitboxPick(list, nx, ny)
      : null;
    return box ? String(box.id || 'body') : '';
  }

  function nowMs() {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') return performance.now();
    return Date.now();
  }

  /**
   * 浏览器端字符后端。返回与 mesh/live2d 相同的窄接口：
   *   setPose/setPointer/playMotion（逐帧后端不使用，保留空实现）
   *   setAction/setPhase/setScene、render、hitTest、getHitMask、getMetrics、
   *   setScale/setOpacity/setReducedMotion、setPaused、dispose、getBackend。
   */
  function createCharacter(canvas, options) {
    const opts = options && typeof options === 'object' ? options : {};
    const manifest = opts.manifest;
    const validation = validateManifest(manifest);
    if (!validation.ok) throw new Error(`帧包 manifest 不合法：${validation.errors.slice(0, 3).join('；')}`);
    if (typeof document === 'undefined' || !canvas || typeof canvas.getContext !== 'function') {
      throw new Error('逐帧后端需要浏览器 canvas');
    }
    const ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) throw new Error('canvas 2D 不可用');

    const rawBase = String(opts.baseUrl || '');
    const baseUrl = rawBase ? `${rawBase.replace(/\/+$/, '')}/` : '';
    const size = {
      width: Math.max(1, toNumber(opts.width, 300)),
      height: Math.max(1, toNumber(opts.height, 340)),
    };
    let scale = clamp(toNumber(opts.scale, 1), 0.4, 1.8);
    let opacity = clamp(toNumber(opts.opacity, 1), 0.2, 1);
    const align = normalizeAlign(opts.align);
    let reducedMotion = opts.reducedMotion === true;
    // P70-S7 phase 2：hybrid 常驻 Live2D 时帧层一开始就暂停（不加载 idle/不解码/不预取变体），
    // 切到帧包层再 setPaused(false) 按需加载；releaseVideosOnPause 让暂停时连视频源也释放。
    let paused = opts.paused === true;
    const releaseVideosOnPause = opts.releaseVideosOnPause === true;
    let disposed = false;
    let frames = 0;
    let mask = null;
    let maskTriedAt = 0;
    let maskError = '';
    let readyEmitted = false;
    // P70-S7：运行中失败只上报结构化事件（code/layer/action/role/reason），不带上任何错误正文。
    const actionTimeoutMs = opts.actionTimeoutMs === undefined
      ? DEFAULT_ACTION_TIMEOUT_MS
      : Math.max(0, toNumber(opts.actionTimeoutMs, DEFAULT_ACTION_TIMEOUT_MS));
    let actionWatchdogTimer = null;

    const director = createActionDirector(manifest, { cooldownMs: toNumber(opts.cooldownMs, 120) });
    const phaseActions = normalizePhaseActions(manifest.phaseActions, manifest);
    const manifestCrop = manifest.crop && typeof manifest.crop === 'object' ? manifest.crop : FALLBACK_CROP;
    const maskSize = clamp(toNumber(manifest.hit && manifest.hit.maskSize, MASK_SIZE), 32, 512);
    const maskThreshold = clamp(toNumber(manifest.hit && manifest.hit.threshold, MASK_THRESHOLD), 1, 255);

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = maskSize;
    maskCanvas.height = maskSize;
    const maskCtx = maskCanvas.getContext('2d', { alpha: true, willReadFrequently: true });

    function createVideo(loop, role) {
      const video = document.createElement('video');
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.autoplay = false;
      video.loop = loop === true;
      video.preload = 'auto';
      video.dataset.role = String(role || 'action');
      video.crossOrigin = 'anonymous';
      video.setAttribute('playsinline', '');
      video.setAttribute('muted', '');
      video.setAttribute('aria-hidden', 'true');
      video.style.position = 'fixed';
      video.style.left = '-10px';
      video.style.top = '-10px';
      video.style.width = '1px';
      video.style.height = '1px';
      video.style.opacity = '0';
      video.style.pointerEvents = 'none';
      video.style.zIndex = '-1';
      video.addEventListener('error', () => {
        const mediaCode = video.error ? Number(video.error.code) || 0 : 0;
        const reason = MEDIA_REASONS[mediaCode] || 'unknown';
        const actionId = String(video.dataset.action || (role === 'idle' ? 'idle' : ''));
        const code = video.error ? `${mediaCode}:${String(video.error.message || '').slice(0, 60)}` : 'unknown';
        reportFailure({
          code: 'frame-video-error', layer: 'frame', action: actionId, clip: actionId,
          role: String(role || 'action'), reason,
        }, `视频加载失败 ${actionId}（${code}）`);
      });
      if (document.body) document.body.appendChild(video);
      else document.addEventListener('DOMContentLoaded', () => document.body.appendChild(video), { once: true });
      return video;
    }

    const idleEntry = findAction(manifest, 'idle');
    const idleVideo = createVideo(true, 'idle');
    const actionVideo = createVideo(false, 'action');
    // P68-S7：第三个 video —— 待机方向变体（left/right/up/down）。永远不占用 actionVideo，
    // 也不重载 idleVideo；同一时刻最多 idle + idleAlt 两路解码。
    const idleAltVideo = createVideo(true, 'idle-variant');
    const variantMap = idleVariants(manifest);
    const hasIdleVariants = Object.keys(variantMap).some((dir) => dir !== 'front');
    const variantBlobs = new Map(); // action id → blob URL（fetch 预取，免每次 load 都走协议）
    const variantPrefetch = { fetched: 0, failed: 0, released: 0, started: 0 };
    let variantPrefetchStarted = false;
    // 预取代次：暂停/卸载时 +1，让仍在 await fetch 的旧循环立刻作废，不把 blob 存回已释放的容器。
    let variantPrefetchToken = 0;
    let idleVariant = 'front';
    let idleVariantEntryId = '';
    let variantLoads = 0;
    let crossfadeStartedAt = 0;
    let crossfadeMs = 0;
    let snapshotCanvas = null;
    let snapshotCtx = null;
    let actionReleaseTimer = null;
    let reducedOneShotTimer = null;

    /**
     * P70-S7：结构化失败上报。优先 onFailure（含 code/action/role/reason），
     * 旧调用方只传 onError 时仍收到可读 Error（向后兼容）。
     */
    function reportFailure(event, message) {
      try {
        if (typeof opts.onFailure === 'function') opts.onFailure(event);
        else if (typeof opts.onError === 'function') opts.onError(new Error(String(message || event.code)));
      } catch {}
    }

    function clearActionWatchdog() {
      if (actionWatchdogTimer) {
        clearTimeout(actionWatchdogTimer);
        actionWatchdogTimer = null;
      }
    }

    /** 动作视频到点还没出帧 → 只上报一次（不在这里切层；由 character/hybrid 决定退路）。 */
    function scheduleActionWatchdog(actionId) {
      clearActionWatchdog();
      if (!(actionTimeoutMs > 0) || paused || reducedMotion) return;
      actionWatchdogTimer = setTimeout(() => {
        actionWatchdogTimer = null;
        if (disposed || paused || reducedMotion) return;
        if (director.getAction() !== actionId) return;
        if (videoReady(actionVideo) && actionVideo.dataset.action === actionId) return;
        reportFailure({
          code: 'frame-action-timeout', layer: 'frame', action: actionId, clip: actionId,
          role: 'action', reason: 'timeout',
        }, `视频超时未出帧 ${actionId}`);
      }, actionTimeoutMs);
      actionWatchdogTimer.unref?.();
    }

    function videoReady(video) {
      return Boolean(video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0);
    }

    function entryFor(action) {
      return findAction(manifest, action) || (action === 'idle' ? idleEntry : null);
    }

    function cropFor(entry) {
      return normalizeCrop((entry && entry.crop) || manifestCrop, manifest.source);
    }

    /** P68-S7：变体优先用预取的 blob URL（切方向不再读协议/不再等 IO）。 */
    function sourceUrlFor(video, entry) {
      if (video === idleAltVideo && variantBlobs.has(entry.id)) return variantBlobs.get(entry.id);
      return `${baseUrl}${entry.file}`;
    }

    function loadInto(video, entry) {
      if (!video || !entry) return;
      if (video.dataset.action !== entry.id) {
        video.dataset.action = entry.id;
        video.src = sourceUrlFor(video, entry);
        if (video === idleAltVideo) variantLoads += 1;
        try { video.load(); } catch {}
      }
      video.loop = entry.oneShot !== true;
    }

    /**
     * P68-S7：5 个待机变体 fetch → blob URL 预取（只预取，不额外解码）。
     * 同时最多两路解码：idleVideo + idleAltVideo；blob 只是内存里的源，切换时立即可播。
     */
    async function prefetchIdleVariants() {
      if (variantPrefetchStarted || !hasIdleVariants) return;
      if (reducedMotion || paused) return;
      if (typeof fetch !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
      variantPrefetchStarted = true;
      variantPrefetch.started = 1;
      const token = ++variantPrefetchToken;
      let stopped = false;
      for (const dir of IDLE_VARIANTS) {
        if (disposed) return;
        if (paused || reducedMotion || token !== variantPrefetchToken) { stopped = true; break; }
        if (dir === 'front') continue;
        const entry = variantMap[dir] ? findAction(manifest, variantMap[dir]) : null;
        if (!entry || variantBlobs.has(entry.id)) continue;
        try {
          const response = await fetch(`${baseUrl}${entry.file}`);
          if (!response || response.ok === false) throw new Error(`HTTP ${response ? response.status : '?'}`);
          const blob = await response.blob();
          if (disposed) return;
          // 暂停/隐藏/释放发生在 await 期间：丢弃这次结果，不再把 blob 存回去（防泄漏/重复预取）。
          if (paused || reducedMotion || token !== variantPrefetchToken) { stopped = true; break; }
          variantBlobs.set(entry.id, URL.createObjectURL(blob));
          variantPrefetch.fetched += 1;
        } catch {
          variantPrefetch.failed += 1;
        }
      }
      if (stopped && !disposed && token === variantPrefetchToken) variantPrefetchStarted = false;
    }

    /** 释放变体 blob URL（隐藏/暂停/reduced-motion/dispose 时释放，下次可见再预取）。 */
    function releaseIdleVariants(reason) {
      if (idleAltVideo) {
        try { idleAltVideo.pause(); } catch {}
        try {
          idleAltVideo.removeAttribute('src');
          idleAltVideo.dataset.action = '';
          idleAltVideo.load();
        } catch {}
      }
      let closed = 0;
      for (const url of variantBlobs.values()) {
        try { URL.revokeObjectURL(url); closed += 1; } catch {}
      }
      variantBlobs.clear();
      variantPrefetchStarted = false;
      variantPrefetchToken += 1;
      if (closed) variantPrefetch.released += closed;
      if (reason) lastVariantReason = String(reason).slice(0, 24);
    }
    let lastVariantReason = '';

    function playVideo(video) {
      if (!video) return;
      const attempt = video.play();
      if (attempt && typeof attempt.catch === 'function') {
        attempt.catch((error) => {
          // 主进程/动作切换会 pause/load，play() 的 Promise 会以 AbortError 拒绝；
          // 这是正常的抢占，不是播放失败，别刷 renderer:error。
          const name = error && error.name;
          const message = String(error && error.message ? error.message : '');
          if (name === 'AbortError' || /interrupted by a call to pause/i.test(message)) return;
          // 主进程可能暂停过；不把自动播放被拦当成致命错误，交给下一次手势/场景再试。
          if (!paused) {
            const actionId = String(video.dataset.action || '');
            reportFailure({
              code: 'frame-play-failed', layer: 'frame', action: actionId, clip: actionId,
              role: String(video.dataset.role || ''), reason: name === 'NotAllowedError' ? 'not-allowed' : 'unknown',
            }, `视频播放失败 ${actionId}：${message || String(error)}`);
          }
        });
      }
    }

    function ensureIdlePlayback() {
      // 暂停（hybrid 常驻 Live2D 时帧层一开始就暂停）不加载 idle，省一路视频解码/内存。
      if (paused) return;
      // 释放过 src（暂停/隐藏）后 dataset.action 为空：即使旧的 video 元数据还没清掉也要重新加载。
      if (!idleEntry || !idleVideo.dataset.action || videoReady(idleVideo) === false) {
        loadInto(idleVideo, idleEntry);
      }
      if (!paused && !reducedMotion) playVideo(idleVideo);
    }

    /** P68-S7：把当前画面抄一份，交叉淡化时做“上一变体”的淡出帧（不多开解码）。 */
    function captureIdleFrame() {
      try {
        const w = canvas.width;
        const h = canvas.height;
        if (!w || !h) return false;
        if (!snapshotCanvas) { snapshotCanvas = document.createElement('canvas'); snapshotCtx = snapshotCanvas.getContext('2d'); }
        if (!snapshotCtx) return false;
        if (snapshotCanvas.width !== w) snapshotCanvas.width = w;
        if (snapshotCanvas.height !== h) snapshotCanvas.height = h;
        snapshotCtx.setTransform(1, 0, 0, 1, 0, 0);
        snapshotCtx.clearRect(0, 0, w, h);
        snapshotCtx.drawImage(canvas, 0, 0);
        return true;
      } catch {
        return false;
      }
    }

    /**
     * P68-S7：切待机方向（front/left/right/up/down）。
     * 只动第三个 video（idleAltVideo）：不参与 actionVideo、不重载 idleVideo；
     * 前面已有该方向的 blob 就不再 load（切 10 次只 load 一次）。
     */
    function setIdleVariant(direction, options) {
      const opts = options && typeof options === 'object' ? options : {};
      const dir = IDLE_VARIANT_SET.has(String(direction)) ? String(direction) : 'front';
      if (!hasIdleVariants) return { ok: false, code: 'FRAME_NO_IDLE_VARIANTS', variant: 'front', changed: false };
      if (reducedMotion && !opts.force) {
        // reduced-motion 不播变体（停在 idle 首帧），也不 load/预取解码。
        return { ok: false, code: 'FRAME_REDUCED_MOTION', variant: idleVariant, changed: false };
      }
      if (!opts.force && dir === idleVariant) {
        return { ok: true, variant: idleVariant, changed: false, reason: 'same' };
      }
      const entry = dir === 'front' ? null : findAction(manifest, variantMap[dir] || '');
      if (dir !== 'front' && !entry) {
        return { ok: false, code: 'FRAME_IDLE_VARIANT_MISSING', variant: idleVariant, changed: false };
      }
      const from = idleVariant;
      const ms = clamp(toNumber(opts.crossfadeMs, opts.ms === undefined ? DEFAULT_CROSSFADE_MS : opts.ms), 0, 600);
      const idleNow = director.getAction() === 'idle';
      if (ms > 0 && from !== dir && idleNow) captureIdleFrame();
      idleVariant = dir;
      idleVariantEntryId = entry ? entry.id : '';
      // 动作播放期间不顺手起解码：只记下方向，回 idle 时 applyAction 再 load/play（最多两路）。
      if (entry && idleNow) {
        loadInto(idleAltVideo, entry);
        try { idleAltVideo.currentTime = 0; } catch {}
        if (!paused && !reducedMotion) playVideo(idleAltVideo);
      } else if (dir === 'front' && idleAltVideo) {
        // front 回到 idleVideo：暂停 alt，但保留 src（下次切同一方向 0 load / 0 解码启动）。
        try { idleAltVideo.pause(); } catch {}
      }
      crossfadeStartedAt = nowMs();
      crossfadeMs = from === dir || !idleNow ? 0 : ms;
      lastVariantReason = String(opts.reason || 'gaze').slice(0, 24);
      return {
        ok: true,
        variant: idleVariant,
        changed: idleVariant !== from,
        from,
        crossfadeMs,
        loads: variantLoads,
        blobs: variantBlobs.size,
        reason: lastVariantReason,
      };
    }

    function emit(reason) {
      const snap = director.snapshot();
      const report = {
        backend: 'frame',
        action: snap.action,
        home: snap.home,
        oneShot: snap.oneShot,
        reason: String(reason || snap.lastReason || ''),
        switches: snap.switches,
        ended: snap.ended,
        at: Math.round(nowMs()),
        mask: Boolean(mask),
        loaded: videoReady(currentVideo()),
        reducedMotion,
        idleVariant,
        variantLoads,
      };
      try {
        if (typeof opts.onActionChange === 'function') opts.onActionChange(report);
      } catch {}
    }

    function currentVideo() {
      return director.getAction() === 'idle' ? idleVideo : actionVideo;
    }

    /**
     * P66-S7：回到 idle 后过 5 秒释放动作 video 的 src（只保留当前动作/待机的一路解码）。
     * 不删 video 元素本身，下次切动作重新 load，最多少一帧衔接（renderCanvas 会先画 idle）。
     */
    function scheduleActionRelease() {
      if (actionReleaseTimer) { clearTimeout(actionReleaseTimer); actionReleaseTimer = null; }
      actionReleaseTimer = setTimeout(() => {
        actionReleaseTimer = null;
        if (disposed || paused || reducedMotion) return;
        if (director.getAction() !== 'idle') return;
        try { actionVideo.pause(); } catch {}
        try {
          actionVideo.removeAttribute('src');
          actionVideo.dataset.action = '';
          actionVideo.load();
        } catch {}
      }, 5000);
      actionReleaseTimer.unref?.();
    }

    /**
     * P66-S7：reduced-motion 下 one-shot 不播放，video 的 `ended` 永远不会来。
     * 让它在当前帧停 1.5 秒后按“播完”回 home，避免点一下卡在动作首帧。
     */
    function scheduleReducedOneShot() {
      if (reducedOneShotTimer) { clearTimeout(reducedOneShotTimer); reducedOneShotTimer = null; }
      reducedOneShotTimer = setTimeout(() => {
        reducedOneShotTimer = null;
        if (disposed || !reducedMotion) return;
        const before = director.snapshot();
        if (!before.oneShot) return;
        const result = director.ended(nowMs());
        if (result.changed) {
          applyAction(result.action);
          emit('reduced-ended');
        }
      }, 1500);
      reducedOneShotTimer.unref?.();
    }

    function applyAction(action) {
      const entry = entryFor(action);
      if (!entry) return;
      clearActionWatchdog();
      if (reducedOneShotTimer) { clearTimeout(reducedOneShotTimer); reducedOneShotTimer = null; }
      if (action === 'idle') {
        // 回待机后暂停动作视频：桌面常驻时只让 idle 解码，省一份解码器（内存/CPU）。
        try { actionVideo.pause(); } catch {}
        if (!videoReady(idleVideo)) loadInto(idleVideo, idleEntry);
        if (!paused && !reducedMotion) playVideo(idleVideo);
        // P68-S7：变体是待机的一部分；回待机要恢复当前方向（否则会停在 idle 本体）。
        if (idleVariant !== 'front' && idleVariantEntryId) {
          const altEntry = findAction(manifest, idleVariantEntryId);
          if (altEntry && idleAltVideo.dataset.action !== altEntry.id) loadInto(idleAltVideo, altEntry);
          if (!paused && !reducedMotion) playVideo(idleAltVideo);
        } else {
          try { idleAltVideo.pause(); } catch {}
        }
        if (hasIdleVariants && !variantPrefetchStarted) void prefetchIdleVariants();
        scheduleActionRelease();
        return;
      }
      // 动作播放期间暂停 idle（含待机变体）：避免多路同时解码，画面用动作视频，idle 仍留已解码帧兜底。
      try { idleVideo.pause(); } catch {}
      try { idleAltVideo.pause(); } catch {}
      if (actionReleaseTimer) { clearTimeout(actionReleaseTimer); actionReleaseTimer = null; }
      loadInto(actionVideo, entry);
      try { actionVideo.currentTime = 0; } catch {}
      if (!paused && !reducedMotion) playVideo(actionVideo);
      scheduleActionWatchdog(entry.id);
      if (reducedMotion && entry.oneShot === true) scheduleReducedOneShot();
    }

    function setAction(name, actionOptions) {
      const actionOpts = actionOptions && typeof actionOptions === 'object' ? actionOptions : {};
      const result = director.request(String(name || ''), {
        now: nowMs(),
        force: actionOpts.force === true,
        reason: actionOpts.reason || 'action',
      });
      if (result.changed) {
        applyAction(result.action);
        emit(result.reason);
      }
      return result;
    }

    function setPhase(phase, phaseOptions) {
      const action = actionForPhase(phase, manifest, phaseActions);
      const phaseOpts = phaseOptions && typeof phaseOptions === 'object' ? phaseOptions : {};
      const entry = entryFor(action);
      return setAction(action, {
        force: phaseOpts.force === true || (entry && entry.oneShot === true),
        reason: `phase:${String(phase || '').slice(0, 16)}`,
      });
    }

    function setScene(name, sceneOptions) {
      const action = actionForScene(name, manifest);
      if (!action) return { ok: false, code: 'FRAME_SCENE_UNKNOWN', action: director.getAction(), changed: false };
      const sceneOpts = sceneOptions && typeof sceneOptions === 'object' ? sceneOptions : {};
      return setAction(action, { force: true, reason: `scene:${String(name || '')}` });
    }

    actionVideo.addEventListener('ended', () => {
      if (disposed) return;
      const before = director.snapshot();
      if (!before.oneShot) return;
      const result = director.ended(nowMs());
      if (result.changed) {
        applyAction(result.action);
        emit('ended');
      }
    });

    idleVideo.addEventListener('canplay', ensureIdlePlayback);
    idleVideo.addEventListener('loadeddata', ensureIdlePlayback);
    ensureIdlePlayback();
    // P68-S7：待机方向变体 fetch→blob 预取（只预取，不额外解码；老包没有任何变体就跳过）。
    if (hasIdleVariants) void prefetchIdleVariants();
    emit('boot');

    function renderCanvas() {
      if (disposed) return false;
      const cssW = size.width;
      const cssH = size.height;
      const dpr = typeof window !== 'undefined' ? clamp(toNumber(window.devicePixelRatio, 1), 1, 3) : 1;
      const pixelsW = pixelSize(cssW, dpr);
      const pixelsH = pixelSize(cssH, dpr);
      if (canvas.width !== pixelsW || canvas.height !== pixelsH) {
        canvas.width = pixelsW;
        canvas.height = pixelsH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // 先确认有可画帧，再 clear；切动作/重新 load 的瞬间如果两个 video 都还没
      // ready，直接 return 会留下上一帧，而不是先 clear 成透明（真机表现为“闪一下”）。
      let video = currentVideo();
      if (!videoReady(video) && videoReady(idleVideo)) video = idleVideo;
      if (!videoReady(video)) return false;
      ctx.clearRect(0, 0, cssW, cssH);
      const action = director.getAction();
      const entry = entryFor(action);
      const crop = cropFor(entry);
      const rect = alignRect(fitRect(crop, cssW, cssH, scale), align, cssW, cssH);
      const drawFrame = (source, alpha) => {
        if (!videoReady(source)) return false;
        const maxW = source.videoWidth;
        const maxH = source.videoHeight;
        const sx = clamp(crop.x, 0, Math.max(0, maxW - 1));
        const sy = clamp(crop.y, 0, Math.max(0, maxH - 1));
        const sw = clamp(crop.w, 1, maxW - sx);
        const sh = clamp(crop.h, 1, maxH - sy);
        ctx.save();
        ctx.globalAlpha = clamp(opacity * alpha, 0, 1);
        ctx.imageSmoothingEnabled = true;
        try { ctx.imageSmoothingQuality = 'high'; } catch {}
        ctx.drawImage(source, sx, sy, sw, sh, rect.left, rect.top, rect.width, rect.height);
        ctx.restore();
        return true;
      };
      if (action === 'idle' && idleVariant !== 'front' && videoReady(idleAltVideo)) {
        // P68-S7：待机变体 + 120ms 交叉淡化（上一帧快照 → 新方向），两路都不抢 actionVideo。
        const progress = crossfadeMs > 0 ? crossfadeProgress(crossfadeStartedAt, nowMs(), crossfadeMs) : 1;
        if (progress < 1 && snapshotCanvas && snapshotCtx) {
          ctx.save();
          ctx.globalAlpha = clamp(opacity * (1 - progress), 0, 1);
          ctx.drawImage(snapshotCanvas, 0, 0, cssW, cssH);
          ctx.restore();
        }
        if (!drawFrame(idleAltVideo, progress)) drawFrame(video, 1);
      } else {
        drawFrame(video, 1);
      }
      frames += 1;
      if (!readyEmitted) {
        readyEmitted = true;
        emit('ready');
      }
      computeMaskSoon();
      return true;
    }

    /** idle 首帧 → 256×256 alpha 掩膜；跨源导致 getImageData 失败时保留 null，主进程用矩形。 */
    function computeMask() {
      if (mask || disposed || !maskCtx) return mask;
      const source = videoReady(idleVideo) ? idleVideo : (videoReady(actionVideo) ? actionVideo : null);
      if (!source) return null;
      maskTriedAt = Date.now();
      try {
        const crop = cropFor(idleEntry);
        const sx = clamp(crop.x, 0, Math.max(0, source.videoWidth - 1));
        const sy = clamp(crop.y, 0, Math.max(0, source.videoHeight - 1));
        const sw = clamp(crop.w, 1, source.videoWidth - sx);
        const sh = clamp(crop.h, 1, source.videoHeight - sy);
        // 掩膜按“整个 300×340 内容区”归一化：必须和屏幕上的 letterbox 取景一致，
        // 否则边缘命中会横竖错位（主进程按 nx/ny 满窗映射）。
        const rect = alignRect(fitRect(crop, size.width, size.height, scale), align, size.width, size.height);
        const mx = (rect.left / size.width) * maskSize;
        const my = (rect.top / size.height) * maskSize;
        const mw = (rect.width / size.width) * maskSize;
        const mh = (rect.height / size.height) * maskSize;
        maskCtx.setTransform(1, 0, 0, 1, 0, 0);
        maskCtx.clearRect(0, 0, maskSize, maskSize);
        maskCtx.drawImage(source, sx, sy, sw, sh, mx, my, mw, mh);
        const data = maskCtx.getImageData(0, 0, maskSize, maskSize).data;
        mask = maskFromRgba(data, maskSize, maskThreshold);
        return mask;
      } catch (error) {
        maskError = String(error && error.message ? error.message : error).slice(0, 120);
        return null;
      }
    }

    function computeMaskSoon() {
      if (mask || typeof window === 'undefined') return;
      const delay = maskError ? 5000 : 0;
      if (!delay) { computeMask(); return; }
      if (Date.now() - maskTriedAt > delay) computeMask();
    }

    function getHitMask() {
      return computeMask();
    }

    function hitTest(nx, ny) {
      // 保留原始值判边界：越界点（拖拽时 clientX/Y 可能超窗）直接不命中。
      // clamp 只用于取掩膜下标——之前边界判断写在 clamp 之后，看起来像冗余，删掉会改行为。
      if (nx < 0 || ny < 0 || nx > 1 || ny > 1) return false;
      const x = clamp(toNumber(nx, -1), 0, 0.999999);
      const y = clamp(toNumber(ny, -1), 0, 0.999999);
      const currentMask = computeMask();
      if (currentMask) {
        const side = maskSize;
        const px = Math.min(side - 1, Math.floor(x * side));
        const py = Math.min(side - 1, Math.floor(y * side));
        return currentMask[py * side + px] === 1;
      }
      return Boolean(hitTestFallback(x, y, manifest));
    }

    function regionAt(nx, ny) {
      return hitTestFallback(toNumber(nx, 0), toNumber(ny, 0), manifest) || 'body';
    }

    /** P70-S7 phase 2：hybrid 帧层退到后台/隐藏时连 idle/action 视频源一起释放（恢复时按需重载）。 */
    function releasePausedMedia() {
      clearActionWatchdog();
      if (actionReleaseTimer) { clearTimeout(actionReleaseTimer); actionReleaseTimer = null; }
      try { idleVideo.pause(); } catch {}
      try { actionVideo.pause(); } catch {}
      try {
        idleVideo.removeAttribute('src');
        idleVideo.dataset.action = '';
        idleVideo.load();
      } catch {}
      try {
        actionVideo.removeAttribute('src');
        actionVideo.dataset.action = '';
        actionVideo.load();
      } catch {}
      if (hasIdleVariants) releaseIdleVariants('paused');
    }

    function setPaused(next) {
      paused = Boolean(next);
      if (paused) {
        if (releaseVideosOnPause) {
          releasePausedMedia();
        } else {
          try { idleVideo.pause(); } catch {}
          try { actionVideo.pause(); } catch {}
          // P68-S7：隐藏态释放变体预取/解码（soak 时省内存）；可见后自动再预取。
          if (hasIdleVariants) releaseIdleVariants('paused');
        }
      } else if (!reducedMotion) {
        ensureIdlePlayback();
        if (director.getAction() !== 'idle') {
          const entry = entryFor(director.getAction());
          if (entry && actionVideo.dataset.action !== entry.id) loadInto(actionVideo, entry);
          playVideo(actionVideo);
        } else if (idleVariant !== 'front' && idleVariantEntryId) {
          const altEntry = findAction(manifest, idleVariantEntryId);
          if (altEntry && idleAltVideo.dataset.action !== altEntry.id) loadInto(idleAltVideo, altEntry);
          playVideo(idleAltVideo);
        }
        if (hasIdleVariants) void prefetchIdleVariants();
      }
    }

    /** P66-S7：逐帧后端也尊重 prefers-reduced-motion——停住当前帧，不继续播放（不是隐藏）。 */
    function setReducedMotion(next) {
      const value = next === true;
      if (value === reducedMotion) return;
      reducedMotion = value;
      if (reducedMotion) {
        try { idleVideo.pause(); } catch {}
        try { actionVideo.pause(); } catch {}
        // P68-S7：reduced-motion 不播变体（停在 idle 首帧），预取也释放。
        idleVariant = 'front';
        crossfadeMs = 0;
        if (hasIdleVariants) releaseIdleVariants('reduced-motion');
      } else if (!paused) {
        ensureIdlePlayback();
        if (director.getAction() !== 'idle') {
          const entry = entryFor(director.getAction());
          if (entry && actionVideo.dataset.action !== entry.id) loadInto(actionVideo, entry);
          playVideo(actionVideo);
        }
        if (hasIdleVariants) void prefetchIdleVariants();
      }
    }

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (actionReleaseTimer) { clearTimeout(actionReleaseTimer); actionReleaseTimer = null; }
      if (reducedOneShotTimer) { clearTimeout(reducedOneShotTimer); reducedOneShotTimer = null; }
      clearActionWatchdog();
      try { idleVideo.pause(); } catch {}
      try { actionVideo.pause(); } catch {}
      try { idleVideo.removeAttribute('src'); idleVideo.load(); } catch {}
      try { actionVideo.removeAttribute('src'); actionVideo.load(); } catch {}
      // P68-S7：释放变体 blob URL 与第三个 video，别把 4 条待机视频留在 DOM。
      releaseIdleVariants('dispose');
      try { idleVideo.remove(); } catch {}
      try { actionVideo.remove(); } catch {}
      try { idleAltVideo.remove(); } catch {}
      try { idleAltVideo.removeAttribute('src'); } catch {}
      if (snapshotCanvas) { try { snapshotCanvas.width = 0; snapshotCanvas.height = 0; } catch {} }
      snapshotCanvas = null;
      snapshotCtx = null;
      // P66-S7：释放掩膜 canvas 的背板（256×256，虽然小，但别留到进程退出）。
      try { maskCtx.setTransform(1, 0, 0, 1, 0, 0); maskCtx.clearRect(0, 0, maskSize, maskSize); } catch {}
      try { maskCanvas.width = 0; maskCanvas.height = 0; } catch {}
      mask = null;
    }

    return {
      backend: 'frame',
      // 与 mesh/live2d 后端保持同一窄接口：逐帧后端不消费 Pose/MotionCue。
      setPose() {},
      setPointer() {},
      playMotion() {},
      setAction,
      setPhase,
      setScene,
      setIdleVariant,
      /** P68-S7：包里有哪些待机方向；老包返回 {}（character.js 据此不接管 gaze 变体）。 */
      getIdleVariants() { return { ...variantMap }; },
      setScale(next) {
        const value = clamp(toNumber(next, scale), 0.4, 1.8);
        if (value !== scale) {
          scale = value;
          // 命中掩膜是按当时取景算的；改缩放后必须重算，否则 S5 调大小会点偏。
          mask = null;
          maskTriedAt = 0;
        }
      },
      /** P71 验收后修：窗口内容区随形态大小改变时，帧包画布按新内容区重画（不再固定启动尺寸）。 */
      setSize(nextWidth, nextHeight) {
        const w = Math.max(1, Math.round(toNumber(nextWidth, size.width)));
        const h = Math.max(1, Math.round(toNumber(nextHeight, size.height)));
        if (w === size.width && h === size.height) return false;
        size.width = w;
        size.height = h;
        // 取景/命中按 size 归一化：尺寸变了要重算掩膜，避免大小变化后点偏。
        mask = null;
        maskTriedAt = 0;
        return true;
      },
      setOpacity(next) { opacity = clamp(toNumber(next, opacity), 0.2, 1); },
      setReducedMotion,
      setPaused,
      render() { return renderCanvas(); },
      hitTest,
      regionAt,
      getHitMask,
      getBackend() { return 'frame'; },
      getMetrics() {
        const snap = director.snapshot();
        return {
          backend: 'frame',
          action: snap.action,
          home: snap.home,
          oneShot: snap.oneShot,
          switches: snap.switches,
          ended: snap.ended,
          frames,
          mask: Boolean(mask),
          maskError,
          reducedMotion,
          scale,
          opacity,
          align: { ...align },
          content: { width: size.width, height: size.height },
          idleVariant,
          idleVariants: { ...variantMap },
          variantLoads,
          variantBlobs: variantBlobs.size,
          variantPrefetch: { ...variantPrefetch },
          variantReason: lastVariantReason,
          crossfadeMs,
          video: {
            idle: { width: idleVideo.videoWidth, height: idleVideo.videoHeight, ready: videoReady(idleVideo) },
            action: { width: actionVideo.videoWidth, height: actionVideo.videoHeight, ready: videoReady(actionVideo) },
            idleAlt: { width: idleAltVideo.videoWidth, height: idleAltVideo.videoHeight, ready: videoReady(idleAltVideo) },
          },
        };
      },
      dispose,
    };
  }

  return {
    SCHEMA,
    MASK_SIZE,
    FALLBACK_CROP,
    SCENE_ACTIONS,
    IDLE_VARIANTS,
    DEFAULT_CROSSFADE_MS,
    DEFAULT_GAZE_DEADZONE,
    DEFAULT_GAZE_DEBOUNCE_MS,
    validateManifest,
    normalizeCrop,
    normalizePhaseActions,
    actionForScene,
    actionForPhase,
    idleVariantFor,
    idleVariants,
    gazeDirection,
    createGazeVariantGate,
    crossfadeProgress,
    createActionDirector,
    fitRect,
    normalizeAlign,
    alignRect,
    pixelSize,
    maskFromRgba,
    hitTestFallback,
    createCharacter,
  };
});
