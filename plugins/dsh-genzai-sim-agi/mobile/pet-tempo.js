/**
 * @file mobile/pet-tempo.js
 * @role P72-S7-tempo：手机本地动作图（角色页「桌宠」子页签 + 安卓悬浮层）的动态时长接线：
 *       - 复用 S2 单一纯逻辑 `./playback-tempo.js` 的 `planEdge` / `planPose`（不重写、无 I/O、无二次随机）；
 *       - 每会话内存 seed 一次、每边/姿势进程序号 visit（不落盘）；mood 只读数值（null → 默认 300/0）；
 *       - 给现有 `motion-graph.js` 引擎套一个虚拟时钟门（同 S2 口径）：
 *         · 边：引擎时钟按 edgeDuration/wallMs 缩放，真实已过 wallMs 且收到播放器 `ended`（或 wallMs+endedGraceMs 兜底）才到站；
 *         · cycle 姿势：真实停留 ≥ holdMs 且播放器整圈确认（或 holdMs+cycleGraceMs 兜底）才允许引擎离开；
 *         · static 姿势：真实停留 ≥ holdMs；reducedMotion：rate=1/零抖动/cycle 1 圈/不等待 ended/整圈确认。
 *       - 不写 inner-state/记忆/设置/磁盘；断线/旧缓存/坏输入安全回退（1×/默认停留），不修改协议。
 * @exports createTempoSeed, createTempoClock, createPetTempoController, createTempoEngineBridge
 * @deps ./playback-tempo.js（S2 生成物，自包含 ESM）
 */
import {
  planEdge, planPose, readMood, moodAvailable, LIMITS,
} from './playback-tempo.js';

/** 每会话内存随机一次（只在没有 crypto 时才用一次 Math.random；不用于每次计划/不落盘）。 */
export function createTempoSeed() {
  try {
    const c = globalThis.crypto;
    if (c && typeof c.randomUUID === 'function') return String(c.randomUUID());
    if (c && typeof c.getRandomValues === 'function') {
      const buf = new Uint8Array(8);
      c.getRandomValues(buf);
      return Array.from(buf).map((v) => v.toString(16).padStart(2, '0')).join('');
    }
  } catch { /* fall through */ }
  // 仅会话启动调用一次；计划计算永远不用 Math.random（jitterFor 是确定性哈希）。
  return `s7-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** 引擎虚拟时钟（毫秒；手机本地从 0 起算，时间轴只在内存，不落盘）。 */
export function createTempoClock(start = 0) {
  let value = Number.isFinite(Number(start)) ? Number(start) : 0;
  return {
    peek: () => value,
    set: (next) => {
      const n = Number(next);
      if (Number.isFinite(n) && n > value) value = n;
      return value;
    },
    reset: (next = 0) => { value = Number.isFinite(Number(next)) ? Number(next) : 0; return value; },
  };
}

/**
 * 只读心情来源选择（纯逻辑，便于单测）：在线且拿到最新 status → 只信 statusMood（缺失即 null，默认 300/0）；
 * 离线/手机本地/没有 status → 最近离线缓存，再退本页最后一次 status，再退 null。
 */
export function chooseTempoMood({ connection = '', hasSnapshot = false, statusMood = null, cachedMood = null } = {}) {
  if (connection === 'online' && hasSnapshot === true) return statusMood || null;
  return cachedMood || statusMood || null;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function safeId(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * @param {object} options
 * @param {object} options.engine 现有 motion-graph 引擎（只通过虚拟时钟调用）
 * @param {object} options.graph 归一后的动作图（读 edges/nodes 的 durationMs/kind/minDwellMs）
 * @param {object} options.clock createTempoClock()
 * @param {string} [options.seed] 会话内存 seed
 * @param {{edge:object,pose:object}} [options.visits] 进程内 visit 计数（跨重建保留，可选）
 * @param {() => object|null} [options.getMood] 只读数值心情（null/默认 300/0）
 * @param {() => boolean} [options.getReducedMotion] 系统/设置减少动效
 * @param {number|object} [options.baseLoops] 默认 2（或按 poseId 映射）
 * @param {number} [options.maxLoops] 默认 LIMITS.maxLoops
 * @param {number} [options.endedGraceMs] ended 丢失兜底（默认 500）
 * @param {number} [options.cycleGraceMs] 整圈确认丢失兜底（默认 500）
 * @param {() => number} [options.now] 真实墙钟（毫秒）
 */
export function createPetTempoController(options = {}) {
  const raw = asObject(options.engine);
  if (!raw) throw new TypeError('createPetTempoController 需要 engine');
  const graph = asObject(options.graph) || {};
  const clock = options.clock && typeof options.clock.peek === 'function' ? options.clock : createTempoClock(0);
  const fallbackNow = Date.now;
  const now = typeof options.now === 'function' ? options.now : fallbackNow;
  const getMood = typeof options.getMood === 'function' ? options.getMood : () => null;
  const getReducedMotion = typeof options.getReducedMotion === 'function' ? options.getReducedMotion : () => false;
  const seed = options.seed === undefined || options.seed === null ? 'default' : String(options.seed);
  const visits = options.visits && typeof options.visits === 'object'
    ? { edge: (options.visits.edge && typeof options.visits.edge === 'object') ? options.visits.edge : {}, pose: (options.visits.pose && typeof options.visits.pose === 'object') ? options.visits.pose : {} }
    : { edge: {}, pose: {} };
  const maxLoops = Number.isFinite(Number(options.maxLoops)) ? Math.max(1, Math.min(LIMITS.maxLoops, Number(options.maxLoops))) : LIMITS.maxLoops;
  const endedGraceMs = Number.isFinite(Number(options.endedGraceMs)) ? Math.max(0, Number(options.endedGraceMs)) : 500;
  const cycleGraceMs = Number.isFinite(Number(options.cycleGraceMs)) ? Math.max(0, Number(options.cycleGraceMs)) : 500;
  const baseLoops = options.baseLoops;

  let realNow = 0;
  try { const n = Number(now()); realNow = Number.isFinite(n) ? n : 0; } catch { realNow = 0; }
  let lastTickReal = realNow;
  let edgePlan = null;
  let posePlan = null;
  let lastError = '';
  let destroyed = false;

  const nodeById = new Map((Array.isArray(graph.nodes) ? graph.nodes : []).map((n) => [String(n && n.id || ''), n]));
  const edgeById = new Map((Array.isArray(graph.edges) ? graph.edges : []).map((e) => [String(e && e.id || ''), e]));

  function syncRealNow() {
    try {
      const n = Number(now());
      if (Number.isFinite(n) && n > realNow) realNow = n;
    } catch { /* keep last */ }
    return realNow;
  }

  function moodNow() {
    try { return getMood(); } catch { return null; }
  }

  function reducedNow() {
    try { return getReducedMotion() === true; } catch { return false; }
  }

  function baseLoopsFor(poseId) {
    if (baseLoops && typeof baseLoops === 'object') {
      const n = Number(baseLoops[poseId]);
      return Number.isFinite(n) ? n : 2;
    }
    const n = Number(baseLoops);
    return Number.isFinite(n) ? n : 2;
  }

  function beginEdge(edgeId, durationMs, engineAt) {
    edgePlan = null;
    if (!edgeId) return null;
    posePlan = null;
    const visit = (Number(visits.edge[edgeId]) || 0) + 1;
    visits.edge[edgeId] = visit;
    const clipMs = Math.max(1, Number(durationMs) || 1);
    const reduced = reducedNow();
    let plan = null;
    try {
      plan = planEdge({ clipMs, edgeId, seed, visit, mood: moodNow(), reducedMotion: reduced });
    } catch (error) {
      lastError = `edge:${String(error && error.message || error).slice(0, 80)}`;
    }
    if (!plan || !(Number(plan.playbackRate) > 0)) {
      plan = {
        kind: 'edge', id: edgeId, clipMs, playbackRate: 1, wallMs: clipMs, mustPlayEntireClip: true,
        completesOn: 'video-ended', jitter: { rate: 0 }, reducedMotion: reduced === true, fallback: true,
      };
    }
    edgePlan = {
      edgeId, visit, clipMs: Math.max(1, Number(plan.clipMs) || clipMs),
      playbackRate: Number(plan.playbackRate) || 1,
      wallMs: Math.max(1, Math.round(Number(plan.wallMs) || clipMs)),
      expectEnded: plan.reducedMotion !== true,
      endedConfirmed: false, plan,
      engineBase: Number.isFinite(Number(engineAt)) ? Number(engineAt) : clock.peek(),
      realBase: realNow,
    };
    return edgePlan;
  }

  function beginPose(poseId, loopId, engineAt) {
    posePlan = null;
    if (!poseId) return null;
    edgePlan = null;
    const node = nodeById.get(poseId);
    if (!node) return null;
    const loops = Array.isArray(node.loops) ? node.loops : [];
    const loop = loops.find((l) => l && String(l.id) === String(loopId))
      || loops.find((l) => l && l.id === node.defaultLoop)
      || loops[0] || null;
    const visit = (Number(visits.pose[poseId]) || 0) + 1;
    visits.pose[poseId] = visit;
    const isCycle = Boolean(loop && loop.kind === 'cycle');
    const cycleMs = loop ? Math.max(0, Number(loop.durationMs) || 0) : 0;
    const reduced = reducedNow();
    let plan = null;
    try {
      plan = planPose({
        poseId, cycleMs: isCycle ? cycleMs : 0, kind: isCycle ? 'cycle' : 'static',
        baseLoops: baseLoopsFor(poseId), maxLoops, seed, visit, mood: moodNow(),
        reducedMotion: reduced, minDwellMs: Number(node.minDwellMs) || 0,
      });
    } catch (error) {
      lastError = `pose:${String(error && error.message || error).slice(0, 80)}`;
    }
    if (!plan) {
      plan = {
        kind: 'pose', id: poseId, isCycle: false, playbackRate: 1, loops: 0,
        holdMs: Math.max(0, Math.ceil(Number(node.minDwellMs) || 0)), dwellMult: 1,
        jitter: { dwell: 0, rate: 0 }, reducedMotion: reduced === true, fallback: true,
      };
    }
    const isCyclePlan = plan.isCycle === true;
    posePlan = {
      poseId, loopId: loop ? String(loop.id) : String(loopId || ''), visit,
      isCycle: isCyclePlan, loops: isCyclePlan ? Math.max(1, Number(plan.loops) || 1) : 0,
      playbackRate: isCyclePlan ? (Number(plan.playbackRate) || 1) : 1,
      holdMs: Math.max(0, Number(plan.holdMs) || 0), cycleMs,
      loopKind: loop ? String(loop.kind || '') : '',
      expectCycles: isCyclePlan && plan.reducedMotion !== true,
      cyclesConfirmed: false, plan, jitter: plan.jitter || null,
      dwellMult: plan.dwellMult === undefined ? 1 : plan.dwellMult,
      engineBase: Number.isFinite(Number(engineAt)) ? Number(engineAt) : clock.peek(),
      realBase: realNow,
    };
    return posePlan;
  }

  function processEvents(events) {
    for (const evt of Array.isArray(events) ? events : []) {
      if (!evt || typeof evt !== 'object') continue;
      const type = String(evt.type || '');
      if (type === 'pose-enter') {
        beginPose(safeId(evt.poseId), safeId(evt.loopId), evt.at);
      } else if (type === 'loop-change') {
        beginPose(safeId(evt.poseId), safeId(evt.to), evt.at);
      } else if (type === 'edge-start') {
        const edge = edgeById.get(safeId(evt.edgeId));
        if (edge) beginEdge(String(edge.id), edge.durationMs, evt.at);
      } else if (type === 'edge-end') {
        if (evt.completed !== true && edgePlan && edgePlan.edgeId === safeId(evt.edgeId)) edgePlan = null;
      }
    }
  }

  function drainEvents() {
    try {
      const events = raw.takeEvents ? raw.takeEvents() : [];
      if (Array.isArray(events) && events.length) processEvents(events);
    } catch { /* ignore */ }
  }

  function snapshot() {
    try { return raw.snapshot(clock.peek()) || {}; } catch { return {}; }
  }

  function ensurePlan() {
    const snap = snapshot();
    if (snap.mode === 'edge' && snap.edgeId) {
      if (!edgePlan || edgePlan.edgeId !== String(snap.edgeId)) {
        const edge = edgeById.get(String(snap.edgeId));
        if (edge) beginEdge(String(edge.id), Number(snap.edgeDurationMs) || edge.durationMs, snap.edgeStartedAt);
      }
    } else if (snap.mode === 'pose' && snap.poseId) {
      if (!posePlan || posePlan.poseId !== String(snap.poseId) || posePlan.loopId !== String(snap.loopId || '')) {
        beginPose(String(snap.poseId), String(snap.loopId || ''), snap.poseEnteredAt);
      }
    }
  }

  // 初始化：丢掉建引擎时的缓冲事件 → 建立首个姿势计划（visit=1）。
  drainEvents();
  ensurePlan();

  function engineStamp(realTs) {
    const snap = snapshot();
    if (snap.paused === true) return null;
    if (snap.mode === 'edge' && edgePlan && edgePlan.edgeId === String(snap.edgeId || '')) {
      const p = edgePlan;
      const elapsedReal = Math.max(0, realTs - p.realBase);
      const engineDur = Math.max(1, Number(snap.edgeDurationMs) || p.clipMs);
      const ratio = engineDur / Math.max(1, p.wallMs);
      let elapsedEngine = Math.min(engineDur, elapsedReal * ratio);
      const expectEnded = p.expectEnded && p.plan.reducedMotion !== true && !reducedNow();
      const endedOk = !expectEnded || p.endedConfirmed === true || elapsedReal >= p.wallMs + endedGraceMs;
      const gateOpen = elapsedReal >= p.wallMs && endedOk;
      if (elapsedEngine >= engineDur && !gateOpen) elapsedEngine = Math.max(0, engineDur - 0.001);
      return p.engineBase + elapsedEngine;
    }
    if (snap.mode === 'pose' && posePlan && posePlan.poseId === String(snap.poseId || '')) {
      const p = posePlan;
      const elapsedReal = Math.max(0, realTs - p.realBase);
      const expectCycles = p.expectCycles && p.plan.reducedMotion !== true && !reducedNow();
      const cyclesOk = !expectCycles || p.cyclesConfirmed === true || elapsedReal >= p.holdMs + cycleGraceMs;
      if (elapsedReal < p.holdMs || !cyclesOk) return null;
      return p.engineBase + elapsedReal;
    }
    // 兜底：理论上事件都会建计划；按真实增量 1:1 前进。
    const last = lastTickReal === null ? realTs : lastTickReal;
    return clock.peek() + Math.max(0, realTs - last);
  }

  function tick(realInput) {
    if (destroyed) return { ok: false, code: 'PET_TEMPO_DESTROYED' };
    const n = Number(realInput);
    if (Number.isFinite(n) && n > realNow) realNow = n;
    if (!Number.isFinite(realNow)) realNow = 0;
    drainEvents();
    ensurePlan();
    const stamp = engineStamp(realNow);
    lastTickReal = realNow;
    if (stamp === null) {
      return { ok: true, changed: false, held: true, mode: snapshot().mode || 'pose', events: [] };
    }
    clock.set(stamp);
    let result = null;
    try {
      result = raw.tick(clock.peek());
    } catch (error) {
      lastError = `tick:${String(error && error.message || error).slice(0, 80)}`;
      result = { ok: false, changed: false, events: [] };
    }
    drainEvents();
    ensurePlan();
    return result || { ok: true, changed: false, events: [] };
  }

  /** 当前状态对应的播放计划视图（交给 pet-player；只读，不含 seed/原始心情）。 */
  function tempoFor(state) {
    const src = asObject(state) || {};
    if (src.mode === 'edge' && edgePlan && edgePlan.edgeId === String(src.edgeId || '')) {
      const p = edgePlan;
      return {
        kind: 'edge', edgeId: p.edgeId, visit: p.visit, clipMs: p.clipMs,
        playbackRate: p.playbackRate, wallMs: p.wallMs,
        reducedMotion: p.plan.reducedMotion === true,
        expectEnded: p.expectEnded === true,
        mustPlayEntireClip: true, completesOn: 'video-ended', jitter: p.plan.jitter || null,
      };
    }
    if (src.mode === 'pose' && posePlan && posePlan.poseId === String(src.poseId || '')) {
      const p = posePlan;
      return {
        kind: 'pose', poseId: p.poseId, loopId: p.loopId, visit: p.visit,
        isCycle: p.isCycle === true, loops: p.loops, playbackRate: p.playbackRate,
        holdMs: p.holdMs, cycleMs: p.cycleMs, expectCycles: p.expectCycles === true,
        reducedMotion: p.plan.reducedMotion === true, jitter: p.jitter || null,
        dwellMult: p.dwellMult, cyclesConfirmed: p.cyclesConfirmed === true,
      };
    }
    return null;
  }

  function confirmEdgeEnded(edgeId, info = {}) {
    syncRealNow();
    const p = edgePlan;
    const id = safeId(edgeId);
    if (!p || p.edgeId !== id) return { ok: false, code: 'PET_TEMPO_STALE_EDGE' };
    if (info && info.visit !== undefined && Number(info.visit) !== p.visit) return { ok: false, code: 'PET_TEMPO_STALE_EDGE' };
    p.endedConfirmed = true;
    return { ok: true, edgeId: id, visit: p.visit };
  }

  function confirmCyclesDone(poseId, loopId, info = {}) {
    syncRealNow();
    const p = posePlan;
    const id = safeId(poseId);
    if (!p || p.poseId !== id) return { ok: false, code: 'PET_TEMPO_STALE_CYCLES' };
    if (loopId !== undefined && loopId !== null && String(loopId) !== p.loopId) return { ok: false, code: 'PET_TEMPO_STALE_CYCLES' };
    if (info && info.visit !== undefined && Number(info.visit) !== p.visit) return { ok: false, code: 'PET_TEMPO_STALE_CYCLES' };
    p.cyclesConfirmed = true;
    return { ok: true, poseId: id, loopId: p.loopId, visit: p.visit };
  }

  function status() {
    let moodOk = false;
    try { moodOk = moodAvailable(moodNow()); } catch { moodOk = false; }
    let moodView = null;
    try { moodView = moodOk ? readMood(moodNow()) : null; } catch { moodView = null; }
    return {
      enabled: true, seed,
      reducedMotion: reducedNow(), moodAvailable: moodOk, mood: moodView,
      visits: { edge: { ...visits.edge }, pose: { ...visits.pose } },
      edge: edgePlan ? { ...edgePlan, plan: undefined, endedConfirmed: edgePlan.endedConfirmed === true } : null,
      pose: posePlan ? { ...posePlan, plan: undefined, cyclesConfirmed: posePlan.cyclesConfirmed === true } : null,
      lastError: lastError || '',
      engine: { now: clock.peek(), realNow, lastTickReal },
    };
  }

  function destroy() {
    destroyed = true;
    edgePlan = null;
    posePlan = null;
  }

  return {
    rawEngine: raw, graph, clock, visits, seed,
    tick, tempoFor, confirmEdgeEnded, confirmCyclesDone, status, syncRealNow, destroy,
    snapshot, drainEvents,
    get realNow() { return realNow; },
  };
}

/**
 * 给角色页/悬浮层用的引擎门面：调用方仍传真实 `now`，这里统一换成虚拟时钟，
 * 并在每次引擎命令后把事件喂给 tempo 控制器（建计划/到访计数）。
 */
export function createTempoEngineBridge(controller) {
  if (!controller || typeof controller.tick !== 'function') throw new TypeError('createTempoEngineBridge 需要 controller');
  const raw = controller.rawEngine;
  const clock = controller.clock;
  const withEngineNow = (opts) => {
    controller.syncRealNow();
    const base = opts && typeof opts === 'object' ? opts : {};
    return { ...base, now: clock.peek() };
  };
  const after = (value) => { controller.drainEvents(); return value; };
  const bridge = {
    tick(realInput) { return controller.tick(realInput); },
    statusFields() { return raw.statusFields(); },
    snapshot(nowInput) {
      // 忽略调用方的真实 epoch（只影响 elapsed 的计算）；以虚拟时钟为准。
      void nowInput;
      return raw.snapshot(clock.peek());
    },
    availableRoutes(opts) { return after(raw.availableRoutes(withEngineNow(opts))); },
    availablePoses(opts) { return after(raw.availablePoses(withEngineNow(opts))); },
    startRoute(id, opts) { return after(raw.startRoute(id, withEngineNow(opts))); },
    requestPose(id, opts) { return after(raw.requestPose(id, withEngineNow(opts))); },
    interrupt(reason, opts) { return after(raw.interrupt(reason, withEngineNow(opts))); },
    resumeInterrupted(opts) { return after(raw.resumeInterrupted(withEngineNow(opts))); },
    pause(reason) { return raw.pause(reason); },
    resume(reason, nowInput) { void nowInput; return after(raw.resume(reason, clock.peek())); },
    setAuto(value) { return raw.setAuto(value); },
    setForm(form, opts) { return after(raw.setForm(form, withEngineNow(opts))); },
    setContext(tags) { return raw.setContext(tags); },
    takeEvents() { return raw.takeEvents(); },
    get tempo() { return controller; },
    get raw() { return raw; },
  };
  return bridge;
}

export default {
  createTempoSeed, createTempoClock, chooseTempoMood, createPetTempoController, createTempoEngineBridge,
};
