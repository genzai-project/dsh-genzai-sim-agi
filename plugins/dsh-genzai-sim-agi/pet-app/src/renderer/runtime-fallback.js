/**
 * GENZAI 桌宠 · 运行时失败回退 / 诊断（P70-S7 phase 1）
 *
 * 纯逻辑、零依赖、UMD：renderer（character.js / frame-engine.js / hybrid-engine.js）、
 * Electron 主进程（main.js）和 Node 测试共用同一套规则。
 *
 * 红线：这里只接收「事件码 / 层 / 动作 id / 原因码」，**绝不接收、保存、下发**
 * 错误正文、文件路径、URL 或 token；未知输入一律收敛成固定枚举。
 *
 * 做什么：
 *   · normalizeFailure / normalizeFallback：白名单归一（脱敏）；
 *   · failureLevel：把失败分成 action（本层退回安全待机）/ backend（要换后端）/ soft（只记）；
 *   · createFailureTracker：去重 + 限频 + 动作/层的熔断（防重试风暴）+ 有上限的环形缓冲；
 *   · pickRecoveryBackend：纯函数决定下一个安全后端（frame ↔ live2d → mesh → placeholder）；
 *   · createRenderWatchdog：连续不出帧超时只报一次，恢复出帧自动复位。
 */
(function attachPetRuntimeFallback(root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (root) root.PetRuntimeFallback = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null), function buildRuntimeFallback() {
  'use strict';

  const CODES = Object.freeze([
    'frame-video-error',
    'frame-play-failed',
    'frame-action-timeout',
    'frame-clip-missing',
    'frame-action-error',
    'frame-request-failed',
    'frame-create-failed',
    'frame-render-failed',
    'frame-render-stalled',
    'live2d-create-failed',
    'live2d-render-failed',
    'live2d-idle-ambiguous',
    'live2d-idle-missing',
    'live2d-idle-play-failed',
    'mesh-create-failed',
    'mesh-render-failed',
    'hybrid-no-layer',
    'render-loop-error',
    'render-stalled',
    'renderer-crashed',
    'runtime-unknown',
  ]);
  const LAYERS = Object.freeze(['frame', 'live2d', 'hybrid', 'mesh', 'whale', 'placeholder', 'renderer', 'main']);
  const BACKENDS = Object.freeze(['frame', 'live2d', 'hybrid', 'mesh', 'placeholder', 'whale']);
  const ROLES = Object.freeze(['idle', 'action', 'idle-variant', '']);
  const REASONS = Object.freeze([
    'decode', 'network', 'src', 'aborted', 'not-allowed', 'timeout', 'missing',
    'create', 'render', 'stalled', 'exception', 'both-layers', 'idle', 'unknown',
  ]);
  const BACKEND_CODES = Object.freeze([
    'frame-create-failed', 'live2d-create-failed', 'mesh-create-failed', 'hybrid-no-layer',
    'render-loop-error', 'render-stalled', 'renderer-crashed',
  ]);
  const DEFAULT_LIMITS = Object.freeze({
    maxEvents: 8,
    dedupeMs: 5000,
    rateWindowMs: 30000,
    rateMax: 12,
    retryWindowMs: 30000,
    retryThreshold: 2,
    blockMs: 60000,
  });

  function oneOf(value, list, fallback) {
    const text = String(value == null ? '' : value);
    return list.indexOf(text) >= 0 ? text : fallback;
  }

  /** 动作 / clip 名：只认短 ASCII id（不含路径分隔符、点号、空白）。 */
  function safeActionId(value, max) {
    const text = String(value == null ? '' : value).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9#_-]{0,31}$/.test(text)) return '';
    return text.slice(0, max || 32);
  }

  /** 内部原因码：小写字母/数字/短横线，最长 32。 */
  function safeReasonCode(value) {
    const text = String(value == null ? '' : value).trim();
    return /^[a-z][a-z0-9-]{0,31}$/.test(text) ? text : '';
  }

  function finiteNumber(value) {
    const num = Number(value);
    return Number.isFinite(num) ? Math.round(num) : 0;
  }

  function normalizeFailure(input, now) {
    const src = input && typeof input === 'object' ? input : {};
    const at = finiteNumber(src.at) || finiteNumber(now) || Date.now();
    return {
      code: oneOf(src.code, CODES, 'runtime-unknown'),
      layer: oneOf(src.layer, LAYERS, 'renderer'),
      action: safeActionId(src.action),
      clip: safeActionId(src.clip) || safeActionId(src.action),
      role: oneOf(src.role, ROLES, ''),
      reason: oneOf(src.reason, REASONS, 'unknown'),
      backend: oneOf(src.backend, BACKENDS, ''),
      startup: src.startup === true,
      recovering: src.recovering === true,
      at,
    };
  }

  /** 回退事件：from/to 是后端名或 'idle'（本层回待机）。 */
  function normalizeFallback(input, now) {
    const src = input && typeof input === 'object' ? input : {};
    const layer = (value) => {
      const text = String(value == null ? '' : value);
      return BACKENDS.indexOf(text) >= 0 || text === 'idle' ? text : '';
    };
    const from = layer(src.from);
    const to = layer(src.to);
    if (!from && !to) return null;
    return {
      from,
      to,
      reason: safeReasonCode(src.reason),
      action: safeActionId(src.action),
      code: oneOf(src.code, CODES, ''),
      at: finiteNumber(src.at) || finiteNumber(now) || Date.now(),
    };
  }

  /** 对外（主进程 → 宿主 → 页面）只发这五个字段，别的一律不落地。 */
  function publicFailure(input, now) {
    const ev = normalizeFailure(input, now);
    return { code: ev.code, layer: ev.layer, action: ev.action, reason: ev.reason, at: ev.at };
  }

  function publicFallback(input, now) {
    const fb = normalizeFallback(input, now);
    if (!fb) return null;
    return { from: fb.from, to: fb.to, reason: fb.reason, action: fb.action, code: fb.code, at: fb.at };
  }

  /**
   * 失败的严重级别：
   *   · backend：这一层不能再顶着了，交给上层换后端/安全链路；
   *   · action：只退本层安全待机（one-shot/循环动作失败 → idle），后端还能用；
   *   · soft：只记录/计数，由既有路径兜底（例如待机视频 play() 被拒后等 render 看门狗）。
   */
  function failureLevel(input) {
    const ev = normalizeFailure(input, input && input.at);
    const code = ev.code;
    if (code === 'render-loop-error' || code === 'render-stalled' || code === 'renderer-crashed') return 'backend';
    if (ev.layer === 'frame') {
      if (code === 'frame-create-failed' || code === 'frame-render-failed' || code === 'frame-render-stalled') return 'backend';
      const idle = ev.role === 'idle' || ev.action === 'idle';
      if (code === 'frame-video-error') return idle ? 'backend' : 'action';
      if (code === 'frame-play-failed') return idle ? 'soft' : 'action';
      if (code === 'frame-action-timeout' || code === 'frame-clip-missing' || code === 'frame-action-error' || code === 'frame-request-failed') {
        return idle ? 'backend' : 'action';
      }
      return 'soft';
    }
    if (ev.layer === 'live2d') {
      if (code === 'live2d-render-failed' || code === 'live2d-create-failed'
        || code === 'live2d-idle-ambiguous' || code === 'live2d-idle-missing' || code === 'live2d-idle-play-failed') {
        return 'backend';
      }
      return 'soft';
    }
    if (ev.layer === 'mesh') {
      return code === 'mesh-render-failed' || code === 'mesh-create-failed' ? 'backend' : 'soft';
    }
    if (ev.layer === 'hybrid' && code === 'hybrid-no-layer') return 'backend';
    if (BACKEND_CODES.indexOf(code) >= 0) return 'backend';
    return 'soft';
  }

  /**
   * 下一个安全后端（纯函数）：先试另一层，再试内置 mesh，最后 placeholder。
   * available 里只有 true 才算可用；current 永不再选（避免同后端原地重建循环）。
   */
  function pickRecoveryBackend(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const available = opts.available && typeof opts.available === 'object' ? opts.available : {};
    const current = String(opts.current || '');
    const layer = String(opts.layer || '');
    const order = layer === 'live2d'
      ? ['frame', 'live2d', 'mesh']
      : (layer === 'frame' ? ['live2d', 'frame', 'mesh'] : ['frame', 'live2d', 'mesh']);
    for (const name of order) {
      if (name !== current && available[name] === true) return name;
    }
    return 'placeholder';
  }

  /**
   * P72-S9：旧回退皮肤（genzai-whale/aboutme/ds-whale-girl）已归档，皮肤级只解析请求皮肤自身。
   * 运行失败由同一皮肤的其它后端 / placeholder 承接；主进程可在请求皮肤不可用时回落到当前 pro(genzai-v4)
   * 作为安全默认（不是旧皮肤链）；水彩小鲸鱼由 whales 专用渲染独立保留。
   * 返回的数组仍保留（调用方按 id 顺序读文件判断可用性）。
   */
  function skinFallbackOrder(requestedId) {
    const id = String(requestedId == null ? '' : requestedId).trim();
    return Object.freeze(id ? [id] : ['genzai-v4']);
  }

  /** 当前实际皮肤的下一个候选 id（P72-S9 起没有旧链候选，恒返回 ''；保留 API 兼容）。 */
  function nextSkinId(requestedId, activeId) {
    const order = skinFallbackOrder(requestedId);
    const index = order.indexOf(String(activeId == null ? '' : activeId));
    return index >= 0 && index + 1 < order.length ? order[index + 1] : '';
  }

  /**
   * 运行中失败的后端目标计划：先本皮肤另一层；本皮肤没有可用下一层才用跨皮肤目标。
   * nextSkinTarget 由主进程按下一个已装皮肤/层可用性算好（'frame' | 'live2d' | ''）。
   * 返回 { target, crossSkin, sameSkinTarget }；跨皮肤只认 frame/live2d（P72-S9 旧 aboutme/genzai-whale 已归档，不再作跨皮肤目标）。
   */
  function planRecovery(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const sameSkinTarget = String(opts.eventCode || '') === 'hybrid-no-layer'
      ? 'mesh'
      : pickRecoveryBackend({ layer: opts.layer, current: opts.current, available: opts.available });
    if (sameSkinTarget === 'frame' || sameSkinTarget === 'live2d') {
      return { target: sameSkinTarget, crossSkin: false, sameSkinTarget };
    }
    const next = String(opts.nextSkinTarget || '');
    if (next === 'frame' || next === 'live2d') {
      return { target: next, crossSkin: true, sameSkinTarget };
    }
    return { target: sameSkinTarget, crossSkin: false, sameSkinTarget };
  }

  /**
   * 失败记录器（renderer 与 main 各一份，规则一致）：
   *   · 同一 code+layer+action 在 dedupeMs 内只记一次（重复仍计入熔断尝试次数）；
   *   · rateWindowMs 内最多记 rateMax 条，超了只计数不再入环形缓冲；
   *   · 同一动作/层在 retryWindowMs 内失败 retryThreshold 次 → 熔断 blockMs；
   *   · events 只保留最近 maxEvents 条（有上限的环形缓冲）。
   */
  function createFailureTracker(options) {
    const src = options && typeof options === 'object' ? options : {};
    const cfg = {};
    for (const key of Object.keys(DEFAULT_LIMITS)) {
      const n = Number(src[key]);
      cfg[key] = Number.isFinite(n) && n >= 0 ? n : DEFAULT_LIMITS[key];
    }
    cfg.maxEvents = Math.max(1, Math.min(64, Math.round(cfg.maxEvents)));
    cfg.retryThreshold = Math.max(1, Math.round(cfg.retryThreshold));

    const events = [];
    const lastAtByKey = new Map();
    const retryTimes = new Map();
    const blockedUntil = new Map();
    const blockedInfo = new Map();
    let rateTimes = [];
    let total = 0;
    let duplicates = 0;
    let throttled = 0;
    let trimmed = 0;

    function layerKey(layer) { return `${layer}|*`; }
    function actionKey(layer, action) { return `${layer}|${action || ''}`; }
    function blockedKeyFor(ev, level) {
      return level === 'backend' ? layerKey(ev.layer) : actionKey(ev.layer, ev.action);
    }
    function addRetry(ev, at) {
      const level = failureLevel(ev);
      if (level === 'soft') return { count: 0, key: '', until: 0 };
      const key = blockedKeyFor(ev, level);
      const list = (retryTimes.get(key) || []).filter((time) => at - time < cfg.retryWindowMs);
      list.push(at);
      retryTimes.set(key, list);
      if (list.length >= cfg.retryThreshold) {
        const until = at + cfg.blockMs;
        blockedUntil.set(key, until);
        blockedInfo.set(key, {
          layer: ev.layer,
          action: level === 'backend' ? '*' : ev.action,
          count: list.length,
          at,
          until,
        });
      }
      return { count: list.length, key, until: blockedUntil.get(key) || 0 };
    }

    function record(input, now) {
      const at = finiteNumber(now) || Date.now();
      const ev = normalizeFailure(input, at);
      ev.at = at;
      const dedupeKey = `${ev.code}|${ev.layer}|${ev.action}|${ev.role}`;
      const previous = lastAtByKey.get(dedupeKey);
      const duplicate = previous !== undefined && at - previous < cfg.dedupeMs;
      const retry = duplicate ? addRetry(ev, at) : { count: 0, key: '', until: 0 };
      if (duplicate) {
        duplicates += 1;
        return {
          accepted: false, duplicate: true, throttled: false, event: ev, count: total,
          duplicates, throttled, trimmed, retries: retry.count, blocked: retry.until > at,
        };
      }
      rateTimes = rateTimes.filter((time) => at - time < cfg.rateWindowMs);
      if (rateTimes.length >= cfg.rateMax) {
        throttled += 1;
        const limitRetry = addRetry(ev, at);
        return {
          accepted: false, duplicate: false, throttled: true, event: ev, count: total,
          duplicates, throttled, trimmed, retries: limitRetry.count, blocked: limitRetry.until > at,
        };
      }
      lastAtByKey.set(dedupeKey, at);
      rateTimes.push(at);
      total += 1;
      events.push(ev);
      while (events.length > cfg.maxEvents) {
        events.shift();
        trimmed += 1;
      }
      const acceptedRetry = addRetry(ev, at);
      return {
        accepted: true, duplicate: false, throttled: false, event: ev, count: total,
        duplicates, throttled, trimmed, retries: acceptedRetry.count, blocked: acceptedRetry.until > at,
      };
    }

    function isLayerBlocked(layer, now) {
      const at = finiteNumber(now) || Date.now();
      return (blockedUntil.get(layerKey(String(layer || ''))) || 0) > at;
    }

    function isBlocked(layer, action, now) {
      const at = finiteNumber(now) || Date.now();
      if (isLayerBlocked(layer, at)) return true;
      return (blockedUntil.get(actionKey(String(layer || ''), String(action || ''))) || 0) > at;
    }

    /** 动作成功：清掉这个动作的连续失败计数/动作级熔断（层熔断要显式 noteLayerHealthy）。 */
    function noteSuccess(layer, action) {
      const key = actionKey(String(layer || ''), String(action || ''));
      retryTimes.delete(key);
      blockedUntil.delete(key);
      blockedInfo.delete(key);
    }

    function noteLayerHealthy(layer) {
      const key = layerKey(String(layer || ''));
      retryTimes.delete(key);
      blockedUntil.delete(key);
      blockedInfo.delete(key);
    }

    function reset() {
      events.length = 0;
      lastAtByKey.clear();
      retryTimes.clear();
      blockedUntil.clear();
      blockedInfo.clear();
      rateTimes = [];
      total = 0;
      duplicates = 0;
      throttled = 0;
      trimmed = 0;
    }

    function snapshot(now) {
      const at = finiteNumber(now) || Date.now();
      const blocked = [];
      for (const [key, info] of blockedUntil.entries()) {
        if (info > at) {
          const meta = blockedInfo.get(key) || { layer: '', action: '', count: 0, at: 0, until: info };
          blocked.push({ ...meta, until: info });
        }
      }
      return {
        total,
        duplicates,
        throttled,
        trimmed,
        events: events.map((ev) => publicFailure(ev)),
        blocked: blocked.slice(0, 8),
      };
    }

    return {
      config: Object.freeze({ ...cfg }),
      record,
      isBlocked,
      isLayerBlocked,
      noteSuccess,
      noteLayerHealthy,
      reset,
      snapshot,
    };
  }

  /**
   * 渲染看门狗：active 且连续 stallMs 没有出帧 → 只触发一次；之后必须重新出帧或 reset 才再报。
   * now 由调用方给（renderer 用 rAF 时间戳，测试传数字即可）。
   */
  function createRenderWatchdog(options) {
    const opts = options && typeof options === 'object' ? options : {};
    const stallMs = Math.max(1, finiteNumber(opts.stallMs) || 5000);
    let lastDrewAt = null;
    let fired = false;
    let reported = 0;

    function reset() {
      lastDrewAt = null;
      fired = false;
    }

    function update(now, drew, active) {
      const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      if (active !== true) {
        reset();
        return false;
      }
      if (drew === true) {
        lastDrewAt = at;
        fired = false;
        return false;
      }
      if (lastDrewAt === null) {
        lastDrewAt = at;
        return false;
      }
      if (!fired && at - lastDrewAt >= stallMs) {
        fired = true;
        reported += 1;
        return true;
      }
      return false;
    }

    function state(now) {
      const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      return {
        stallMs,
        fired,
        reported,
        sinceLastDrawMs: lastDrewAt === null ? 0 : Math.max(0, Math.round(at - lastDrewAt)),
      };
    }

    return { update, reset, state };
  }

  return {
    CODES,
    LAYERS,
    BACKENDS,
    ROLES,
    REASONS,
    DEFAULT_LIMITS,
    normalizeFailure,
    normalizeFallback,
    publicFailure,
    publicFallback,
    failureLevel,
    pickRecoveryBackend,
    skinFallbackOrder,
    nextSkinId,
    planRecovery,
    createFailureTracker,
    createRenderWatchdog,
  };
});
