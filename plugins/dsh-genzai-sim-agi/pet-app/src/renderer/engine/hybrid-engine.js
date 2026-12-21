/**
 * GENZAI 桌宠 · 混合后端协调器（P70-S5）
 *
 * 不是第三套渲染：只把现有 `frame-engine.js`（帧包动作层）与 `engine/live2d-engine.js`
 * （Live2D 实时层）拼起来，按状态切层并做短淡入淡出，不自造画面。
 *
 * 分工（默认，皮肤 hybrid 配置可逐项改）：
 *   · Live2D 层：待机呼吸/眨眼/物理、视线、5 方向转头（AngleX/Y）、表情、口型；
 *   · 帧包层：walk/run/sit/sleep/stretch/pat/scared/celebrate/drag/click 等离散动作；
 *   · 离散动作播完 / 循环动作显式结束 → 回 Live2D 确定性待机；
 *   · 帧动作失败（解码/加载超时）→ Live2D 待机；Live2D 失败 → 帧包待机；两边都没有 → 调用方回退。
 *
 * 关键坑（P70-S1 G0）：
 *   · 旧导出的 `Idle` group 混进所有循环 clip，SDK 会随机选。这里要求 live2d 层用确定性待机
 *     （`Group#Index` 或只含一条的 group；由 `getMotionInfo('idle').deterministic` 判定），
 *     并且给 live2d 引擎传哨兵 `idleMotionGroup`，绝不让 SDK 随机 Idle 兜底；
 *   · Live2D 与帧包脚底/画幅不同：按皮肤 `hybrid.align.{live2d,frame}` 给两层各自的
 *     `align {scale,x,y}`，由引擎在画面与命中掩膜同一套取景里应用；
 *   · 切层时把当前可见层的 alpha 掩膜通过 `onMask` 回传（主进程命中/脚底跟着换）。
 *
 * 对外接口与 frame/live2d 引擎同形（character.js 实际用到的都在）：
 *   setPose/playMotion/playAction/setExpression/clearExpression/setPointer/setTalking/setDirection/
 *   perform/playFrameClip/setScale/setOpacity/setReducedMotion/setPaused/render/hitTest/regionAt/
 *   getHitMask/getEyeOpen/getBackend/getMetrics/getDebug/dispose，以及 frame 的
 *   setAction/getIdleVariants/setIdleVariant 兼容别名。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.PetHybrid = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function buildPetHybrid(root) {
  'use strict';

  const DIRECTIONS = Object.freeze(['front', 'left', 'right', 'up', 'down']);
  const DIRECTION_MODE = Object.freeze(['live2d', 'frame', 'off']);
  const ACTION_ROUTES = Object.freeze(['frame', 'live2d']);
  // P70-S5 phase 2：旧语义名 think 在新皮肤帧包里对应 expr-thinking（manifest.expressions 用 thinking）。
  const EXPRESSION_FRAME_ALIASES = Object.freeze({ think: 'thinking' });
  const DEFAULT_TRANSITION_MS = 200;
  const FRAME_TARGET_WAIT_MS = 1600;
// P71 验收后主人反馈：主循环 act walk 在真实进程里 2.4s 内帧视频冷启动未就绪，触发
// frame-action-timeout 并回退；放宽到 5s，给本地 WebM 冷加载/解码留时间（仍保留看门狗兜底）。
const FRAME_ACTION_TIMEOUT_MS = 5000;
  // P70-S7：没有帧包可退时，Live2D 连续渲染失败这么多次才判死（避免每帧报错风暴）。
  const LIVE2D_FAILURE_LIMIT = 3;

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function numberOr(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function normalizeAlign(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      scale: clamp(numberOr(src.scale, 1), 0.3, 2),
      x: clamp(numberOr(src.x, 0), -240, 240),
      y: clamp(numberOr(src.y, 0), -240, 240),
    };
  }

  /**
   * hybrid 配置归一（与宿主 lib/pet-config.js 的 normalizeHybrid 同一口径；旧皮肤没有也补默认值）。
   * actions 传皮肤 actions 表：只给皮肤认识的动作生成路由，缺省 idle→live2d、其余→frame。
   */
  function normalizeHybridConfig(raw, actions) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const routesSrc = src.actions && typeof src.actions === 'object' ? src.actions : {};
    const routes = {};
    for (const key of Object.keys(actions && typeof actions === 'object' ? actions : {})) {
      const route = String(routesSrc[key] ?? '');
      routes[key] = ACTION_ROUTES.includes(route) ? route : (key === 'idle' ? 'live2d' : 'frame');
    }
    const mode = (value, fallback = 'live2d') => (DIRECTION_MODE.includes(String(value)) ? String(value) : fallback);
    const alignSrc = src.align && typeof src.align === 'object' ? src.align : {};
    // P70-S5 phase 2：表情逐项回落（值可为 live2d/frame/off；键只收短语义名）。
    const exprRoutesSrc = src.expressionRoutes && typeof src.expressionRoutes === 'object' ? src.expressionRoutes : {};
    const expressionRoutes = {};
    for (const key of Object.keys(exprRoutesSrc)) {
      const semantic = String(key || '').trim().toLowerCase();
      if (!/^[a-z][a-z0-9-]{0,23}$/.test(semantic)) continue;
      const route = String(exprRoutesSrc[key] ?? '');
      if (DIRECTION_MODE.includes(route)) expressionRoutes[semantic] = route;
    }
    return {
      actions: routes,
      directions: mode(src.directions),
      expressions: mode(src.expressions),
      expressionRoutes,
      mouth: mode(src.mouth),
      align: {
        frame: normalizeAlign(alignSrc.frame),
        live2d: normalizeAlign(alignSrc.live2d),
      },
    };
  }

  /** 语义动作 → 路由与两层映射；缺省 idle→live2d、其余→frame。 */
  function resolveHybridRoute(config, key, actions) {
    const name = String(key || '');
    const entry = actions && actions[name] && typeof actions[name] === 'object' ? actions[name] : null;
    const configured = config && config.actions ? String(config.actions[name] || '') : '';
    const route = ACTION_ROUTES.includes(configured) ? configured : (name === 'idle' ? 'live2d' : 'frame');
    return {
      semantic: name,
      route,
      frameId: entry && entry.frame ? String(entry.frame) : '',
      live2dRef: entry && entry.live2d ? String(entry.live2d) : '',
    };
  }

  function defaultNow() {
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') return performance.now();
    } catch {}
    return Date.now();
  }

  /**
   * @param {object} options
   *   · frameCanvas / live2dCanvas：两层各自 canvas（character.html 的 #fish / #live2d）
   *   · frame：{manifest, baseUrl, width, height, scale, opacity, reducedMotion, align, onError...}
   *   · live2d：{coreUrl, settingsUrl, vendorBase, width, height, motions, expressions,
   *              disableBlink, modelScale, hitboxes, align, ...}
   *   · hybrid：skin.json 的 hybrid 段（已归一/也接受原始）
   *   · actions：skin.actions（语义→{frame,live2d}）
   *   · transitionMs / scale / opacity / reducedMotion / onMask / onActionChange / onError
   *   · frameFactory / live2dFactory：单测注入假引擎（浏览器不传，取 window.PetFrames/PetLive2D）
   * @returns {Promise<object>} 混合角色句柄
   */
  async function createCharacter(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const actions = opts.actions && typeof opts.actions === 'object' ? opts.actions : {};
    const config = normalizeHybridConfig(opts.hybrid, actions);
    const transitionMs = clamp(numberOr(opts.transitionMs, DEFAULT_TRANSITION_MS), 0, 1000);
    const now = typeof opts.now === 'function' ? () => numberOr(opts.now(), 0) : defaultNow;
    const frameCanvas = opts.frameCanvas || (opts.canvases && opts.canvases.frame) || null;
    const live2dCanvas = opts.live2dCanvas || (opts.canvases && opts.canvases.live2d) || null;
    const frameOpts = opts.frame && typeof opts.frame === 'object' ? opts.frame : null;
    const liveOpts = opts.live2d && typeof opts.live2d === 'object' ? opts.live2d : null;
    const frameFactory = typeof opts.frameFactory === 'function'
      ? opts.frameFactory
      : (root && root.PetFrames && typeof root.PetFrames.createCharacter === 'function' ? root.PetFrames.createCharacter : null);
    const live2dFactory = typeof opts.live2dFactory === 'function'
      ? opts.live2dFactory
      : (root && root.PetLive2D && typeof root.PetLive2D.createCharacter === 'function' ? root.PetLive2D.createCharacter : null);
    const motionMap = (() => {
      const out = {};
      for (const key of Object.keys(actions)) {
        const ref = actions[key] && actions[key].live2d;
        if (ref) out[key] = String(ref);
      }
      return out;
    })();
    const expressionMap = (() => {
      if (liveOpts && liveOpts.expressions && typeof liveOpts.expressions === 'object') return liveOpts.expressions;
      if (opts.expressions && typeof opts.expressions === 'object') return opts.expressions;
      return {};
    })();

    const diagnostics = {
      frameError: '',
      live2dError: '',
      fallbackReason: '',
      live2dFailures: 0,
      frameFailures: 0,
      lastFailure: null,
      fatal: false,
      transitions: [],
      errors: [],
    };
    let frame = null;
    let live2d = null;
    let frameBroken = false;
    let live2dBroken = false;
    let disposed = false;
    let paused = opts.paused === true;
    let reducedMotion = opts.reducedMotion === true
      || Boolean(frameOpts && frameOpts.reducedMotion === true)
      || Boolean(liveOpts && liveOpts.reducedMotion === true);
    let currentScale = opts.scale !== undefined ? opts.scale
      : (frameOpts && frameOpts.scale !== undefined ? frameOpts.scale : (liveOpts ? liveOpts.scale : undefined));
    let currentOpacity = opts.opacity !== undefined ? opts.opacity
      : (frameOpts && frameOpts.opacity !== undefined ? frameOpts.opacity : (liveOpts ? liveOpts.opacity : undefined));
    let mode = '';
    let fadeFrom = '';
    let fadeStart = 0;
    let switchAt = 0;
    let frames = 0;
    let talking = false;
    let mouthLive2dFallback = false;
    let direction = 'front';
    let pendingFrame = null;
    let holdTimer = null;
    let expressionTimer = null;
    let lastFrameReport = null;
    let lastLive2dSemantic = '';
    let lastLive2dRef = '';
    let maskLast = null;
    let maskLayer = '';

    function setStyle(canvas, property, value) {
      try {
        if (canvas && canvas.style) canvas.style[property] = value;
      } catch {}
    }

    /**
     * P70-S7：诊断只存事件码/层/动作/原因（不存错误正文/路径/URL）。
     * opts.onError(error, layer, detail) 仍带原始 Error 给调用方打日志，detail 才是给诊断链的窄数据。
     */
    function emitError(layer, error, detail) {
      const info = detail && typeof detail === 'object' ? detail : {};
      const code = String(info.code || (layer === 'live2d' ? 'live2d-render-failed' : 'frame-action-error')).slice(0, 32);
      const action = String(info.action || '').slice(0, 32);
      const reason = String(info.reason || 'unknown').slice(0, 24);
      diagnostics.errors.push({ layer: String(layer || ''), code, action, reason, at: Date.now() });
      if (diagnostics.errors.length > 20) diagnostics.errors.splice(0, diagnostics.errors.length - 20);
      diagnostics.lastFailure = { code, layer: String(layer || ''), action, reason, at: Date.now() };
      try {
        if (typeof opts.onError === 'function') opts.onError(error, layer, { ...info, code, action, reason });
      } catch {}
    }

    /** P70-S7：层内回退动作通知（character 上报给主进程做诊断/页面显示）；不是失败，不触发上层换后端。 */
    function notifyFallback(info) {
      const src = info && typeof info === 'object' ? info : {};
      try {
        if (typeof opts.onFallback === 'function') {
          opts.onFallback({
            from: String(src.from || '').slice(0, 12),
            to: String(src.to || '').slice(0, 12),
            reason: String(src.reason || '').slice(0, 32),
            action: String(src.action || '').slice(0, 32),
          });
        }
      } catch {}
    }

    /** 两层都不可用：交给 character 的 app 级回退链（mesh/占位/以后 phase 2 的跨皮肤）。 */
    function emitFatal(failedLayer, code, action) {
      if (diagnostics.fatal) return;
      diagnostics.fatal = true;
      diagnostics.fallbackReason = String(code || 'hybrid-no-layer');
      const detail = {
        fatal: true, code: String(code || 'hybrid-no-layer'), layer: String(failedLayer || 'hybrid'),
        action: String(action || ''), reason: 'both-layers',
      };
      emitError(failedLayer === 'live2d' ? 'live2d' : 'frame', new Error(detail.code), detail);
    }

    function notifyAction(report) {
      try {
        if (typeof opts.onActionChange === 'function') opts.onActionChange(report);
      } catch {}
    }

    function noteTransition(to, reason) {
      const from = mode;
      diagnostics.transitions.push({ from, to, reason: String(reason || '').slice(0, 48), at: Math.round(now()) });
      if (diagnostics.transitions.length > 24) diagnostics.transitions.shift();
    }

    function clearHold() {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
    }

    function clearExpressionTimer() {
      if (expressionTimer) {
        clearTimeout(expressionTimer);
        expressionTimer = null;
      }
    }

    function setHold(semantic, ms) {
      clearHold();
      const duration = Math.max(1, Math.min(15000, Number(ms) || 0));
      if (!duration) return;
      holdTimer = setTimeout(() => {
        holdTimer = null;
        if (disposed) return;
        if (!pendingFrame || pendingFrame.semantic !== semantic) return;
        returnToLive2dIdle('hold-end', semantic);
      }, duration);
      holdTimer.unref?.();
    }

    function frameActionMeta(clipId) {
      const list = frameOpts && frameOpts.manifest && Array.isArray(frameOpts.manifest.actions)
        ? frameOpts.manifest.actions : [];
      return list.find((item) => item && item.id === clipId) || null;
    }

    function frameExpressionClip(key) {
      const map = frameOpts && frameOpts.manifest && frameOpts.manifest.expressions
        && typeof frameOpts.manifest.expressions === 'object' ? frameOpts.manifest.expressions : {};
      const lower = String(key || '').toLowerCase();
      const clip = map[lower] || map[String(key || '')] || '';
      if (clip) return String(clip);
      // 语义别名（旧相位/反应语义 think → 新帧包 manifest 的 thinking）。
      const alias = EXPRESSION_FRAME_ALIASES[lower] || '';
      if (alias && map[alias]) return String(map[alias]);
      return frameActionMeta(key) ? String(key) : '';
    }

    /* ── 状态/层切换（函数声明会提升；创建期间引擎回调也能安全调用）────────── */

    function finishFade() {
      fadeFrom = '';
      if (mode === 'frame' && frame) {
        setStyle(frameCanvas, 'display', 'block');
        setStyle(frameCanvas, 'opacity', '1');
        setStyle(live2dCanvas, 'display', 'none');
        setStyle(live2dCanvas, 'opacity', '0');
        if (frame.setPaused) frame.setPaused(paused);
      } else if (mode === 'live2d' && live2d) {
        setStyle(live2dCanvas, 'display', 'block');
        setStyle(live2dCanvas, 'opacity', '1');
        setStyle(frameCanvas, 'display', 'none');
        setStyle(frameCanvas, 'opacity', '0');
        if (frame && frame.setPaused) frame.setPaused(true);
      } else {
        setStyle(frameCanvas, 'display', 'none');
        setStyle(live2dCanvas, 'display', 'none');
      }
    }

    function switchLayer(to) {
      if (!to || to === mode) return Boolean(to);
      if (to === 'live2d' && (!live2d || live2dBroken)) return false;
      if (to === 'frame' && (!frame || frameBroken)) return false;
      const from = mode;
      mode = to;
      switchAt = now();
      noteTransition(to, `switch:${from || 'none'}`);
      if (from && transitionMs > 0 && !reducedMotion) {
        fadeFrom = from;
        fadeStart = switchAt;
        // 淡入淡出期间两层都活着：把目标层放出来（旧层保持帧），到点再收掉旧层。
        if (frame) {
          setStyle(frameCanvas, 'display', 'block');
          if (!paused && frame.setPaused) frame.setPaused(false);
        }
        if (live2d) setStyle(live2dCanvas, 'display', 'block');
        if (!from) finishFade();
      } else {
        fadeFrom = '';
        finishFade();
      }
      return true;
    }

    function startLive2dIdle() {
      if (!live2d || live2dBroken) return false;
      if (typeof live2d.getMotionInfo === 'function') {
        let info = null;
        try { info = live2d.getMotionInfo('idle'); } catch { info = null; }
        if (!info || info.ok !== true) {
          diagnostics.live2dError = 'idle-ref-missing';
          diagnostics.fallbackReason = 'live2d-idle-missing';
          return false;
        }
        if (info.deterministic !== true) {
          diagnostics.live2dError = 'idle-ref-ambiguous';
          diagnostics.fallbackReason = 'live2d-idle-ambiguous';
          return false;
        }
      }
      let played = false;
      try { played = live2d.playAction('idle') === true; } catch { played = false; }
      if (!played) {
        diagnostics.live2dError = 'idle-play-failed';
        diagnostics.fallbackReason = 'live2d-idle-play-failed';
        return false;
      }
      lastLive2dSemantic = 'idle';
      lastLive2dRef = metricsMotion(live2d);
      return true;
    }

    function metricsMotion(engine) {
      try {
        const metrics = engine && typeof engine.getMetrics === 'function' ? engine.getMetrics() : null;
        return metrics && metrics.motion ? String(metrics.motion) : '';
      } catch {
        return '';
      }
    }

    function returnToLive2dIdle(reason, semantic) {
      clearHold();
      const wasSemantic = semantic || (pendingFrame ? pendingFrame.semantic : '');
      const fromLayer = mode;
      const failure = /failed|timeout/.test(String(reason || ''));
      pendingFrame = null;
      if (live2d && !live2dBroken && startLive2dIdle()) {
        if (switchLayer('live2d')) {
          if (failure) notifyFallback({ from: fromLayer, to: 'live2d', reason, action: wasSemantic });
          notifyAction({
            backend: 'hybrid', action: 'idle', home: 'idle', oneShot: false,
            reason: `hybrid:${reason || 'idle'}`, layer: 'live2d', semantic: wasSemantic,
            loaded: true, reducedMotion,
          });
          return true;
        }
      }
      if (frame && !frameBroken) {
        setStyle(frameCanvas, 'display', 'block');
        if (!paused && frame.setPaused) frame.setPaused(false);
        const result = frame.setAction ? frame.setAction('idle', { force: true, reason: `hybrid:${reason || 'idle'}` }) : null;
        if (result && result.ok !== false) {
          pendingFrame = { semantic: 'idle', frameId: 'idle', oneShot: false, at: now() };
          if (switchLayer('frame')) {
            if (failure) notifyFallback({ from: fromLayer, to: 'frame', reason, action: wasSemantic });
            notifyAction({
              backend: 'hybrid', action: 'idle', home: 'idle', oneShot: false,
              reason: `hybrid:${reason || 'idle'}`, layer: 'frame', semantic: wasSemantic,
              loaded: true, reducedMotion,
            });
            return true;
          }
        }
      }
      return false;
    }

    function performLive2d(key, o) {
      if (!live2d || live2dBroken) return false;
      const name = String(key || '');
      if (!name) return false;
      if (name === 'idle') {
        if (!startLive2dIdle()) return false;
        if (mode === 'frame') {
          clearHold();
          pendingFrame = null;
        }
        if (!switchLayer('live2d')) return false;
        return true;
      }
      let played = false;
      try { played = live2d.playAction(name) === true; } catch { played = false; }
      if (!played) return false;
      lastLive2dSemantic = name;
      lastLive2dRef = metricsMotion(live2d);
      if (mode === 'frame') {
        clearHold();
        pendingFrame = null;
      }
      if (!switchLayer('live2d')) return false;
      return true;
    }

    function performFrame(key, o) {
      if (!frame || frameBroken) return false;
      const name = String(key || '');
      if (!name) return false;
      const entry = actions[name] && typeof actions[name] === 'object' ? actions[name] : null;
      let frameId = entry && entry.frame ? String(entry.frame) : '';
      // 纯 Live2D 皮肤没有 actions.idle.frame 时，回退到帧包自己的 idle（引擎契约必须有 idle）。
      if (!frameId && name === 'idle' && frameActionMeta('idle')) frameId = 'idle';
      if (!frameId) return false;
      // P70-S7：皮肤把动作映射到一个包里不存在的 clip → 记 frame-clip-missing，让上层换 Live2D 或回待机。
      if (!frameActionMeta(frameId)) {
        diagnostics.frameFailures += 1;
        diagnostics.frameError = 'frame-clip-missing';
        emitError('frame', new Error('frame-clip-missing'), {
          code: 'frame-clip-missing', action: frameId, role: 'action', reason: 'missing',
        });
        return false;
      }
      if (frame.setPaused && !paused) frame.setPaused(false);
      const result = frame.setAction
        ? frame.setAction(frameId, { force: o.force === true, reason: o.reason || `hybrid:${name}` })
        : null;
      if (!result || result.ok === false) {
        diagnostics.frameFailures += 1;
        diagnostics.frameError = 'frame-action-error';
        emitError('frame', new Error('frame-action-error'), {
          code: 'frame-action-error', action: frameId, role: 'action', reason: 'unknown',
        });
        return false;
      }
      const meta = frameActionMeta(frameId);
      pendingFrame = {
        semantic: name,
        frameId,
        oneShot: Boolean(meta && meta.oneShot === true),
        at: now(),
        purpose: 'action',
      };
      clearHold();
      if (Number(o.holdMs) > 0) setHold(name, o.holdMs);
      if (!switchLayer('frame')) return false;
      return true;
    }

    function performFrameClip(clipId, o) {
      if (!frame || frameBroken) return false;
      const clip = String(clipId || '');
      if (!clip) return false;
      const meta = frameActionMeta(clip);
      if (!meta) return false;
      const options = o && typeof o === 'object' ? o : {};
      if (frame.setPaused && !paused) frame.setPaused(false);
      const result = frame.setAction
        ? frame.setAction(clip, { force: options.force === true, reason: options.reason || `hybrid:clip:${clip}` })
        : null;
      if (!result || result.ok === false) {
        diagnostics.frameFailures += 1;
        diagnostics.frameError = 'frame-clip-missing';
        emitError('frame', new Error('frame-clip-missing'), {
          code: 'frame-clip-missing', action: clip, role: 'action', reason: 'missing',
        });
        return false;
      }
      const semantic = String(options.semantic || `clip:${clip}`);
      pendingFrame = {
        semantic,
        frameId: clip,
        oneShot: meta.oneShot === true,
        at: now(),
        purpose: options.purpose || 'action',
      };
      clearHold();
      if (Number(options.holdMs) > 0) setHold(semantic, options.holdMs);
      if (!switchLayer('frame')) return false;
      return true;
    }

    function frameReport(report) {
      if (!report || typeof report !== 'object' || disposed) return;
      lastFrameReport = report;
      const wrapped = { ...report, layer: 'frame', hybridMode: mode };
      if (pendingFrame && (report.reason === 'ended' || report.reason === 'reduced-ended')) {
        const wasOneShot = pendingFrame.oneShot === true;
        const semantic = pendingFrame.semantic;
        if (wasOneShot) {
          pendingFrame = null;
          clearHold();
          returnToLive2dIdle('frame-ended', semantic);
          return;
        }
      }
      notifyAction(wrapped);
    }

    /** 旧接口兼容：只传 onError(Error) 的调用方/测试仍走同一条帧层失败逻辑（只取动作，不存错误正文）。 */
    function frameError() {
      const action = pendingFrame && pendingFrame.frameId ? String(pendingFrame.frameId) : '';
      frameFailure({
        code: action === 'idle' ? 'frame-idle-failed' : 'frame-action-error',
        layer: 'frame', action, role: action === 'idle' ? 'idle' : 'action', reason: 'unknown',
      });
    }

    /** P70-S7：帧层结构化失败（解码/play/watchdog/clip 缺失）。只看事件码，不解析错误正文。 */
    function frameFailure(input) {
      const detail = input && typeof input === 'object' ? input : {};
      const code = String(detail.code || 'frame-action-error').slice(0, 32);
      const action = String(detail.action || '').slice(0, 32);
      const role = String(detail.role || '').slice(0, 16);
      diagnostics.frameFailures += 1;
      diagnostics.frameError = code;
      emitError('frame', new Error(code), { code, action, role, reason: String(detail.reason || 'unknown') });
      if (disposed) return;
      const idleFailure = role === 'idle' || (action === 'idle' && (code === 'frame-video-error' || code === 'frame-play-failed'));
      if (idleFailure) {
        // 帧包待机坏了：这一层不能再当兜底，退 Live2D；Live2D 也不可用时交给上层。
        frameBroken = true;
        diagnostics.fallbackReason = 'frame-idle-failed';
        if (live2d && !live2dBroken) {
          if (mode !== 'frame' || (startLive2dIdle() && switchLayer('live2d'))) {
            if (mode === 'live2d') notifyFallback({ from: 'frame', to: 'live2d', reason: 'frame-idle-failed', action });
            return;
          }
        }
        diagnostics.fallbackReason = 'hybrid-no-layer';
        emitFatal('frame', 'hybrid-no-layer', action);
        return;
      }
      if (mode === 'frame' && pendingFrame && pendingFrame.semantic !== 'idle') {
        diagnostics.fallbackReason = 'frame-action-failed';
        const ok = returnToLive2dIdle('frame-action-failed');
        if (!ok) emitFatal('frame', 'hybrid-no-layer', action || pendingFrame.frameId || '');
      }
    }

    function live2dError(error, fatal) {
      diagnostics.live2dFailures += 1;
      const code = 'live2d-render-failed';
      diagnostics.live2dError = code;
      if (disposed) return;
      const wasBroken = live2dBroken;
      const detail = { code, action: '', role: '', reason: 'render' };
      if (frame && !frameBroken) {
        live2dBroken = true;
        diagnostics.fallbackReason = 'live2d-render-failed';
        if (!wasBroken) emitError('live2d', error, detail);
        if (mode === 'live2d') {
          setStyle(frameCanvas, 'display', 'block');
          const ok = performFrame('idle', { force: true, reason: 'hybrid-live2d-failed' });
          if (ok) notifyFallback({ from: 'live2d', to: 'frame', reason: 'live2d-render-failed' });
          else emitFatal('live2d', 'hybrid-no-layer', '');
        }
      } else {
        // 没有帧包可退：不每帧刷错；连续失败到阈值（或调用方标 fatal）才判死，交给上层。
        if (!wasBroken) emitError('live2d', error, detail);
        diagnostics.fallbackReason = 'live2d-render-failed-no-frame';
        if (fatal === true || diagnostics.live2dFailures >= LIVE2D_FAILURE_LIMIT) {
          live2dBroken = true;
          emitFatal('live2d', 'hybrid-no-layer', '');
        }
      }
    }

    function live2dMotionFinish(info) {
      if (disposed) return;
      if (mode !== 'live2d') return;
      if (!lastLive2dSemantic || lastLive2dSemantic === 'idle') return;
      const finished = info && info.motion ? String(info.motion) : '';
      if (finished && lastLive2dRef && finished !== lastLive2dRef) return;
      lastLive2dSemantic = '';
      startLive2dIdle();
    }

    /* ── 建层 ─────────────────────────────────────────────────────────────── */

    if (frameOpts && frameOpts.manifest && frameFactory) {
      try {
        frame = frameFactory(frameCanvas, {
          manifest: frameOpts.manifest,
          baseUrl: frameOpts.baseUrl || '',
          width: frameOpts.width || opts.width || 300,
          height: frameOpts.height || opts.height || 340,
          scale: currentScale,
          opacity: currentOpacity,
          reducedMotion,
          cooldownMs: frameOpts.cooldownMs,
          align: frameOpts.align || config.align.frame,
          // P70-S7：帧层失败走结构化 onFailure；watchdog 由 hybrid 自己的 pendingFrame 看门狗统一管，
          // 不再让 frame-engine 再报一次（避免同一次超时重复计数）。
          actionTimeoutMs: 0,
          // P70-S7 phase 2：帧包层默认不在前台（Live2D 待机），先暂停并在退到后台/隐藏时释放视频源；
          // 真需要帧层时 performFrame/switchLayer 会 setPaused(false) 按需加载（省解码器/内存）。
          paused: true,
          releaseVideosOnPause: true,
          onActionChange: frameReport,
          onFailure: frameFailure,
          // 兼容旧调用方/测试直接调 onError(Error)；真实 frame-engine 有 onFailure 时只走 onFailure。
          onError: frameError,
        });
      } catch (error) {
        frame = null;
        frameBroken = true;
        diagnostics.frameError = 'frame-create-failed';
        diagnostics.fallbackReason = 'frame-create-failed';
        emitError('frame', error, { code: 'frame-create-failed', action: '', role: '', reason: 'create' });
      }
    } else if (frameOpts) {
      frameBroken = true;
      diagnostics.frameError = frameOpts.manifest ? 'frame-engine-missing' : 'frame-manifest-missing';
      diagnostics.fallbackReason = 'frame-unavailable';
    }

    if (liveOpts && liveOpts.enabled !== false && live2dFactory) {
      try {
        const created = await live2dFactory(live2dCanvas, {
          coreUrl: liveOpts.coreUrl,
          settingsUrl: liveOpts.settingsUrl,
          vendorBase: liveOpts.vendorBase,
          width: liveOpts.width || opts.width || 300,
          height: liveOpts.height || opts.height || 340,
          scale: currentScale,
          opacity: currentOpacity,
          reducedMotion,
          motions: liveOpts.motions && typeof liveOpts.motions === 'object' ? liveOpts.motions : motionMap,
          expressions: expressionMap,
          disableBlink: liveOpts.disableBlink,
          modelScale: liveOpts.modelScale,
          hitboxes: liveOpts.hitboxes,
          align: liveOpts.align || config.align.live2d,
          headTurn: config.directions === 'live2d',
          idleMotionGroup: liveOpts.idleMotionGroup || '__hybrid_no_random_idle__',
          onMotionFinish: live2dMotionFinish,
          onError: live2dError,
        });
        if (created) live2d = created;
      } catch (error) {
        live2d = null;
        live2dBroken = true;
        diagnostics.live2dError = 'live2d-create-failed';
        diagnostics.fallbackReason = 'live2d-create-failed';
        emitError('live2d', error, { code: 'live2d-create-failed', action: '', role: '', reason: 'create' });
      }
    } else if (liveOpts) {
      live2dBroken = true;
      diagnostics.live2dError = liveOpts.enabled === false ? 'disabled' : 'live2d-engine-missing';
      if (liveOpts.enabled !== false) diagnostics.fallbackReason = 'live2d-unavailable';
    }

    if (!frame && !live2d) {
      throw new Error('混合后端没有可用层（帧包与 Live2D 都起不来）');
    }

    if (live2d) {
      let idleInfo = null;
      try {
        idleInfo = typeof live2d.getMotionInfo === 'function' ? live2d.getMotionInfo('idle') : { ok: true, deterministic: true };
      } catch { idleInfo = null; }
      if (!idleInfo || idleInfo.ok !== true || idleInfo.deterministic !== true) {
        live2dBroken = true;
        diagnostics.live2dError = idleInfo && idleInfo.ok === true ? 'idle-ref-ambiguous' : 'idle-ref-missing';
        diagnostics.fallbackReason = idleInfo && idleInfo.ok === true ? 'live2d-idle-ambiguous' : 'live2d-idle-missing';
      } else if (startLive2dIdle() !== true) {
        live2dBroken = true;
      }
    }

    if (!frame && (!live2d || live2dBroken)) {
      throw new Error('混合后端没有可用层（Live2D 待机不可用且没有帧包）');
    }

    mode = live2d && !live2dBroken ? 'live2d' : 'frame';
    if (mode === 'frame') {
      // 走正常动作请求，让 pendingFrame/watchdog/回退链一起生效。
      performFrame('idle', { force: true, reason: 'hybrid-init' });
    } else {
      if (frame && frame.setPaused) frame.setPaused(true);
      lastLive2dSemantic = 'idle';
      lastLive2dRef = metricsMotion(live2d);
    }
    finishFade();
    noteTransition(mode, 'create');

    /* ── 渲染/命中/诊断 ───────────────────────────────────────────────────── */

    function refreshMask() {
      let mask = null;
      try {
        if (mode === 'live2d' && live2d) mask = live2d.getHitMask();
        else if (mode === 'frame' && frame) mask = frame.getHitMask();
      } catch {
        mask = null;
      }
      if (mask && (maskLayer !== mode || mask !== maskLast)) {
        maskLayer = mode;
        maskLast = mask;
        try {
          if (typeof opts.onMask === 'function') opts.onMask(mask, mode);
        } catch {}
      }
      return mask;
    }

    function frameWatchdog(at) {
      if (!pendingFrame || mode !== 'frame' || !frame) return;
      if (pendingFrame.semantic === 'idle') return;
      if (at - pendingFrame.at < FRAME_ACTION_TIMEOUT_MS) return;
      let metrics = null;
      try { metrics = frame.getMetrics ? frame.getMetrics() : null; } catch { metrics = null; }
      const video = metrics && metrics.video ? metrics.video : null;
      if (!video) return;
      const ready = pendingFrame.frameId === 'idle' || pendingFrame.purpose === 'direction'
        ? Boolean(video.idle && video.idle.ready)
        : Boolean(video.action && video.action.ready);
      if (!ready) {
        const action = String(pendingFrame.frameId || '');
        diagnostics.frameFailures += 1;
        diagnostics.frameError = 'frame-action-timeout';
        diagnostics.fallbackReason = 'frame-action-timeout';
        emitError('frame', new Error('frame-action-timeout'), {
          code: 'frame-action-timeout', action, role: 'action', reason: 'timeout',
        });
        const ok = returnToLive2dIdle('frame-action-timeout');
        if (!ok) emitFatal('frame', 'hybrid-no-layer', action);
      }
    }

    function render(nowValue) {
      if (disposed) return false;
      const at = Number.isFinite(Number(nowValue)) ? Number(nowValue) : now();
      if (paused) return false;
      let drew = false;
      if (fadeFrom) {
        let progress = (transitionMs <= 0 || reducedMotion) ? 1 : clamp((at - fadeStart) / transitionMs, 0, 1);
        const targetEngine = mode === 'frame' ? frame : live2d;
        const fromEngine = fadeFrom === 'frame' ? frame : live2d;
        let targetDrew = false;
        let fromDrew = false;
        try {
          if (targetEngine && !(mode === 'live2d' ? live2dBroken : frameBroken)) targetDrew = targetEngine.render(at) === true;
        } catch {}
        try {
          if (fromEngine) fromDrew = fromEngine.render(at) === true;
        } catch {}
        // 目标层还没出帧时先按住旧层（最多 FRAME_TARGET_WAIT_MS），不露出空画布。
        if (!targetDrew && at - switchAt < FRAME_TARGET_WAIT_MS) progress = 0;
        drew = targetDrew || fromDrew;
        if (progress >= 1) {
          fadeFrom = '';
          finishFade();
        } else {
          setStyle(frameCanvas, 'display', frame ? 'block' : 'none');
          setStyle(live2dCanvas, 'display', live2d ? 'block' : 'none');
          const targetAlpha = String(progress);
          const fromAlpha = String(1 - progress);
          if (mode === 'frame') {
            setStyle(frameCanvas, 'opacity', targetAlpha);
            setStyle(live2dCanvas, 'opacity', fromAlpha);
          } else {
            setStyle(live2dCanvas, 'opacity', targetAlpha);
            setStyle(frameCanvas, 'opacity', fromAlpha);
          }
        }
      } else if (mode === 'frame' && frame && !frameBroken) {
        try { drew = frame.render(at) === true; } catch {}
      } else if (mode === 'live2d' && live2d && !live2dBroken) {
        try { drew = live2d.render(at) === true; } catch {}
      }
      frameWatchdog(at);
      refreshMask();
      if (drew) frames += 1;
      return drew;
    }

    function perform(name, options) {
      if (disposed) return false;
      const key = String(name || '');
      if (!key) return false;
      const o = options && typeof options === 'object' ? options : {};
      const resolved = resolveHybridRoute(config, key, actions);
      let done = false;
      let layer = '';
      const frameFailuresBefore = diagnostics.frameFailures;
      if (resolved.route === 'frame') {
        done = performFrame(key, o);
        if (done) layer = 'frame';
        else {
          done = performLive2d(key, o);
          if (done) layer = 'live2d';
          else if (key === 'idle') {
            done = performFrame(key, o);
            if (done) layer = 'frame';
          }
          // P70-S7：帧包这条路由失败、改由 Live2D 顶上 → 记一次层内回退（给页面看“退到了哪”）。
          if (done && layer === 'live2d' && diagnostics.frameFailures > frameFailuresBefore) {
            notifyFallback({ from: 'frame', to: 'live2d', reason: diagnostics.frameError || 'frame-action-failed', action: key });
          }
        }
      } else {
        done = performLive2d(key, o);
        if (done) layer = 'live2d';
        else {
          done = performFrame(key, o);
          if (done) layer = 'frame';
        }
      }
      // 表情按逐项路由（缺省走 skin.hybrid.expressions）：thinking 等没有 exp3 的语义可单独回落帧包。
      if (o.expression) {
        applyExpression(String(o.expression), Number(o.holdMs) || 0, { allowSwitch: false });
      }
      return done;
    }

    /** 表情逐项路由：expressionRoutes 覆盖全局 expressions（值 live2d/frame/off）。 */
    function expressionModeFor(key) {
      const semantic = String(key || '').trim().toLowerCase();
      const routes = config.expressionRoutes && typeof config.expressionRoutes === 'object' ? config.expressionRoutes : {};
      const direct = routes[semantic] || (semantic === 'think' ? routes.thinking : '') || '';
      if (direct) return direct;
      return config.expressions;
    }

    /**
     * 应用一个语义表情。
     * allowSwitch=true（pet:expression 主路径）可切层；perform 的表达式选项用 false，
     * 避免把正在播的帧包动作切走（动作自带表情），只写隐藏层/按逐项 route 回落。
     */
    function applyExpression(semantic, holdMs, options) {
      const key = String(semantic || '').trim();
      if (!key) return false;
      const route = expressionModeFor(key);
      if (route === 'off') return false;
      const allowSwitch = !options || options.allowSwitch !== false;
      if (route === 'frame') {
        if (expressionFrameFallback(key, holdMs)) return true;
        return allowSwitch ? expressionLive2d(key, holdMs) : applyLive2dExpression(key, holdMs);
      }
      if (route === 'live2d') {
        if (allowSwitch ? expressionLive2d(key, holdMs) : applyLive2dExpression(key, holdMs)) return true;
        return expressionFrameFallback(key, holdMs);
      }
      return false;
    }

    function applyLive2dExpression(semantic, holdMs) {
      if (!live2d || live2dBroken) return false;
      const key = String(semantic || '').slice(0, 48);
      if (!key) return false;
      let ok = false;
      try { ok = live2d.setExpression(key) === true; } catch { ok = false; }
      if (!ok) return false;
      clearExpressionTimer();
      const hold = Number(holdMs) > 0 ? Math.min(15000, Number(holdMs)) : 0;
      if (hold > 0) {
        expressionTimer = setTimeout(() => {
          expressionTimer = null;
          if (disposed || !live2d || live2dBroken) return;
          try { if (typeof live2d.clearExpression === 'function') live2d.clearExpression(); } catch {}
        }, hold);
        expressionTimer.unref?.();
      }
      return true;
    }

    function expressionFrameFallback(key, holdMs) {
      const clip = frameExpressionClip(key);
      if (!clip) return false;
      return performFrameClip(clip, {
        force: true,
        reason: `expr:${key}`,
        semantic: `expr:${key}`,
        purpose: 'expression',
        holdMs: holdMs > 0 ? holdMs : 2000,
      });
    }

    function expressionLive2d(key, holdMs) {
      if (!live2d || live2dBroken) return false;
      if (mode !== 'live2d') {
        if (!startLive2dIdle() || !switchLayer('live2d')) return false;
      }
      return applyLive2dExpression(key, holdMs);
    }

    const handle = {
      setPose(next) {
        if (!live2d || live2dBroken) return;
        const src = next && typeof next === 'object' ? next : {};
        let mouth = Number(src.mouth);
        if (!Number.isFinite(mouth)) mouth = 0;
        if (talking && !reducedMotion && (config.mouth === 'live2d' || mouthLive2dFallback)) {
          // 气泡说话期间的口型：不依赖音频，固定节奏开合；ParamMouthOpenY 由 applyParameters 每帧在
          // motion 之后写入，不会被 Idle 曲线盖掉。
          const t = now();
          const flap = 0.2 + 0.4 * (0.5 + 0.5 * Math.sin(t / 55));
          mouth = Math.max(mouth, flap);
        }
        try { live2d.setPose({ ...src, mouth }); } catch {}
      },
      setPointer(x, y, active) {
        if (!live2d || live2dBroken) return false;
        try { if (typeof live2d.setPointer === 'function') { live2d.setPointer(x, y, active); return true; } } catch {}
        return false;
      },
      playMotion(cue) {
        if (!live2d || live2dBroken || mode !== 'live2d') return false;
        try { return live2d.playMotion(cue) === true; } catch { return false; }
      },
      /** 语义动作 → 路由（帧包 / Live2D），与 live2d 引擎的 playAction 同名。 */
      playAction(name, options) {
        return perform(name, options);
      },
      setAction(name, options) {
        return perform(name, options);
      },
      perform,
      playFrameClip: performFrameClip,
      setTalking(next) {
        const value = next === true;
        if (value === talking) return talking;
        talking = value;
        if (config.mouth === 'frame' && frame && !frameBroken) {
          if (value) {
            if (frame.setPaused && !paused) frame.setPaused(false);
            const result = frame.setAction ? frame.setAction('talk', { force: true, reason: 'hybrid:talk' }) : null;
            if (result && result.ok !== false) {
              pendingFrame = { semantic: 'talk', frameId: 'talk', oneShot: false, at: now(), purpose: 'talk' };
              clearHold();
              switchLayer('frame');
            } else {
              mouthLive2dFallback = true;
            }
          } else if (mode === 'frame' && pendingFrame && pendingFrame.semantic === 'talk') {
            returnToLive2dIdle('talk-end');
          }
        }
        return talking;
      },
      setExpression(name, options) {
        const key = String(name || '').trim();
        if (!key) return false;
        const o = options && typeof options === 'object' ? options : {};
        const holdMs = Number(o.holdMs) > 0 ? Number(o.holdMs) : 0;
        return applyExpression(key, holdMs, { allowSwitch: true });
      },
      clearExpression() {
        clearExpressionTimer();
        if (mode === 'frame' && pendingFrame && String(pendingFrame.semantic).indexOf('expr:') === 0) {
          returnToLive2dIdle('expression-end');
        }
        if (live2d && !live2dBroken && typeof live2d.clearExpression === 'function') {
          try { live2d.clearExpression(); } catch {}
        }
        return true;
      },
      getExpression() {
        if (live2d && !live2dBroken) {
          try { const m = live2d.getMetrics(); if (m && m.expression !== undefined) return String(m.expression || ''); } catch {}
        }
        return '';
      },
      /** 5 方向转头：live2d=AngleX/Y；frame=帧包 idle-<dir> 变体；off=不动。 */
      setDirection(next) {
        const dir = String(next || 'front').trim().toLowerCase();
        const normalized = DIRECTIONS.includes(dir) ? dir : 'front';
        if (config.directions === 'off') return false;
        // 帧包方向条只替换待机；正在播离散动作时不抢（等回 idle 再看方向）。
        if (config.directions === 'frame' && mode === 'frame' && pendingFrame && pendingFrame.semantic !== 'idle') return false;
        if (config.directions === 'live2d' && live2d && !live2dBroken && typeof live2d.setDirection === 'function') {
          let ok = false;
          try { ok = live2d.setDirection(normalized) === true; } catch { ok = false; }
          if (ok) {
            direction = normalized;
            return true;
          }
        }
        if (frame && !frameBroken) {
          if (normalized === 'front') {
            if (live2d && !live2dBroken && startLive2dIdle() && switchLayer('live2d')) {
              direction = 'front';
              return true;
            }
            if (!paused && frame.setPaused) frame.setPaused(false);
            const idle = frame.setAction ? frame.setAction('idle', { force: false, reason: 'hybrid:direction' }) : null;
            if (!idle || idle.ok === false) return false;
            if (frame.setIdleVariant) {
              try { frame.setIdleVariant('front', { crossfadeMs: 120, reason: 'gaze' }); } catch {}
            }
            pendingFrame = { semantic: 'idle', frameId: 'idle', oneShot: false, at: now(), purpose: 'direction' };
            clearHold();
            if (!switchLayer('frame')) return false;
            direction = 'front';
            return true;
          }
          let variants = {};
          try { variants = frame.getIdleVariants ? frame.getIdleVariants() : {}; } catch { variants = {}; }
          if (!variants || !variants[normalized]) return false;
          if (frame.setPaused && !paused) frame.setPaused(false);
          const idle = frame.setAction ? frame.setAction('idle', { force: false, reason: 'hybrid:direction' }) : null;
          if (!idle || idle.ok === false) return false;
          let applied = null;
          try { applied = frame.setIdleVariant ? frame.setIdleVariant(normalized, { crossfadeMs: 120, reason: 'gaze' }) : null; } catch { applied = null; }
          if (!applied || applied.ok === false) return false;
          pendingFrame = { semantic: 'idle', frameId: variants[normalized], oneShot: false, at: now(), purpose: 'direction' };
          clearHold();
          if (!switchLayer('frame')) return false;
          direction = normalized;
          return true;
        }
        return false;
      },
      setIdleVariant(next, options) {
        return handle.setDirection(next, options);
      },
      getIdleVariants() {
        try { return frame && frame.getIdleVariants ? frame.getIdleVariants() : {}; } catch { return {}; }
      },
      getDirectionMode() {
        return config.directions;
      },
      setScale(next) {
        currentScale = next;
        if (frame && frame.setScale) frame.setScale(next);
        if (live2d && live2d.setScale) live2d.setScale(next);
      },
      /** P71 验收后修：窗口内容区随形态大小改变时，两层画布都按新内容区重排取景（hybrid 的 idle 是 Live2D，必须一起改）。 */
      setSize(nextWidth, nextHeight) {
        const w = Math.max(1, Math.round(Number(nextWidth) || 0));
        const h = Math.max(1, Math.round(Number(nextHeight) || 0));
        if (!(w > 0) || !(h > 0)) return false;
        let changed = false;
        if (frame && typeof frame.setSize === 'function') changed = frame.setSize(w, h) || changed;
        if (live2d && typeof live2d.setSize === 'function') changed = live2d.setSize(w, h) || changed;
        return changed;
      },
      setOpacity(next) {
        currentOpacity = next;
        if (frame && frame.setOpacity) frame.setOpacity(next);
        if (live2d && live2d.setOpacity) live2d.setOpacity(next);
      },
      setReducedMotion(next) {
        reducedMotion = next === true;
        if (frame && frame.setReducedMotion) frame.setReducedMotion(reducedMotion);
        if (live2d && live2d.setReducedMotion) live2d.setReducedMotion(reducedMotion);
        if (reducedMotion && fadeFrom) {
          fadeFrom = '';
          finishFade();
        }
      },
      setPaused(next) {
        paused = next === true;
        if (frame && frame.setPaused) frame.setPaused(paused ? true : mode !== 'frame');
        return paused;
      },
      render,
      hitTest(nx, ny) {
        try {
          if (mode === 'live2d' && live2d && typeof live2d.hitTest === 'function') return live2d.hitTest(nx, ny) === true;
          if (mode === 'frame' && frame && typeof frame.hitTest === 'function') return frame.hitTest(nx, ny) === true;
        } catch {}
        return false;
      },
      regionAt(nx, ny) {
        try {
          if (frame && typeof frame.regionAt === 'function') return frame.regionAt(nx, ny) || 'body';
        } catch {}
        return 'body';
      },
      getHitMask() {
        return refreshMask();
      },
      getEyeOpen() {
        try { if (live2d && typeof live2d.getEyeOpen === 'function') return live2d.getEyeOpen(); } catch {}
        return 1;
      },
      getBackend() {
        return 'hybrid';
      },
      getMetrics() {
        let frameMetrics = null;
        let liveMetrics = null;
        try { frameMetrics = frame && typeof frame.getMetrics === 'function' ? frame.getMetrics() : null; } catch { frameMetrics = null; }
        try { liveMetrics = live2d && typeof live2d.getMetrics === 'function' ? live2d.getMetrics() : null; } catch { liveMetrics = null; }
        let idleInfo = null;
        try { idleInfo = live2d && typeof live2d.getMotionInfo === 'function' ? live2d.getMotionInfo('idle') : null; } catch { idleInfo = null; }
        return {
          backend: 'hybrid',
          activeLayer: mode,
          mode,
          fading: Boolean(fadeFrom),
          paused,
          reducedMotion,
          scale: currentScale,
          opacity: currentOpacity,
          frames,
          frameAvailable: Boolean(frame),
          live2dAvailable: Boolean(live2d),
          frameBroken,
          live2dBroken,
          fallbackReason: diagnostics.fallbackReason,
          fallbackFrom: diagnostics.fallbackReason ? 'hybrid' : '',
          talking,
          direction,
          hybrid: {
            ...config,
            transitionMs,
            idleMotion: idleInfo,
            live2dUsable: Boolean(live2d && !live2dBroken),
            frameUsable: Boolean(frame && !frameBroken),
          },
          frame: frameMetrics,
          live2d: liveMetrics,
          // 扁平字段：character.js / 既有 smoke 的读取口径（frame/live2d 旧读者不炸）。
          action: frameMetrics ? frameMetrics.action : (lastFrameReport ? String(lastFrameReport.action || '') : 'idle'),
          oneShot: frameMetrics ? frameMetrics.oneShot === true : false,
          ended: frameMetrics ? Number(frameMetrics.ended) || 0 : 0,
          switches: frameMetrics ? Number(frameMetrics.switches) || 0 : 0,
          idleVariant: frameMetrics ? String(frameMetrics.idleVariant || '') : '',
          idleVariants: frameMetrics && frameMetrics.idleVariants ? frameMetrics.idleVariants : {},
          variantLoads: frameMetrics ? Number(frameMetrics.variantLoads) || 0 : 0,
          variantBlobs: frameMetrics ? Number(frameMetrics.variantBlobs) || 0 : 0,
          mask: Boolean(maskLast && maskLayer === mode),
          motion: liveMetrics ? String(liveMetrics.motion || '') : '',
          expression: liveMetrics ? String(liveMetrics.expression || '') : '',
          modelWidth: liveMetrics ? Number(liveMetrics.modelWidth) || 0 : 0,
          modelHeight: liveMetrics ? Number(liveMetrics.modelHeight) || 0 : 0,
          blinkDisabled: liveMetrics ? liveMetrics.blinkDisabled === true : false,
          headTurn: liveMetrics ? liveMetrics.headTurn === true : false,
          live2dDirection: liveMetrics ? String(liveMetrics.direction || '') : '',
          pendingFrame: pendingFrame ? { ...pendingFrame } : null,
          lastFrameReport: lastFrameReport
            ? { action: String(lastFrameReport.action || ''), reason: String(lastFrameReport.reason || ''), oneShot: lastFrameReport.oneShot === true }
            : null,
          diagnostics: {
            frameError: diagnostics.frameError,
            live2dError: diagnostics.live2dError,
            fallbackReason: diagnostics.fallbackReason,
            live2dFailures: diagnostics.live2dFailures,
            frameFailures: diagnostics.frameFailures,
            fatal: diagnostics.fatal === true,
            lastFailure: diagnostics.lastFailure ? { ...diagnostics.lastFailure } : null,
            transitions: diagnostics.transitions.slice(-12),
            errors: diagnostics.errors.slice(-6),
          },
        };
      },
      getDebug() {
        let liveDebug = null;
        let frameMetrics = null;
        try { liveDebug = live2d && typeof live2d.getDebug === 'function' ? live2d.getDebug() : null; } catch { liveDebug = null; }
        try { frameMetrics = frame && typeof frame.getMetrics === 'function' ? frame.getMetrics() : null; } catch { frameMetrics = null; }
        return {
          backend: 'hybrid',
          mode,
          activeLayer: mode,
          paused,
          reducedMotion,
          fallbackReason: diagnostics.fallbackReason,
          hybrid: {
            transitionMs,
            talking,
            direction,
            pendingFrame: pendingFrame ? { ...pendingFrame } : null,
            fallbackReason: diagnostics.fallbackReason,
            fatal: diagnostics.fatal === true,
            lastFailure: diagnostics.lastFailure ? { ...diagnostics.lastFailure } : null,
            transitions: diagnostics.transitions.slice(-12),
          },
          frame: frameMetrics ? {
            action: frameMetrics.action,
            oneShot: frameMetrics.oneShot === true,
            ended: frameMetrics.ended,
            idleVariant: frameMetrics.idleVariant,
            video: frameMetrics.video,
            maskError: frameMetrics.maskError,
          } : null,
          live2d: liveDebug,
        };
      },
      dispose() {
        if (disposed) return;
        disposed = true;
        clearHold();
        clearExpressionTimer();
        try { if (frame && typeof frame.dispose === 'function') frame.dispose(); } catch {}
        try { if (live2d && typeof live2d.dispose === 'function') live2d.dispose(); } catch {}
        frame = null;
        live2d = null;
        maskLast = null;
        maskLayer = '';
        // 交还 canvas 样式（下个后端/占位画布不该继承混合层的透明/隐藏）。
        setStyle(frameCanvas, 'opacity', '1');
        setStyle(frameCanvas, 'display', 'block');
        setStyle(live2dCanvas, 'opacity', '1');
        setStyle(live2dCanvas, 'display', 'none');
      },
    };

    return handle;
  }

  return {
    createCharacter,
    normalizeHybridConfig,
    resolveHybridRoute,
    normalizeAlign,
    DEFAULT_TRANSITION_MS,
    FRAME_TARGET_WAIT_MS,
    FRAME_ACTION_TIMEOUT_MS,
    DIRECTIONS,
    DIRECTION_MODE,
  };
});
