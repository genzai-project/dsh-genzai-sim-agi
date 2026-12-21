/**
 * GENZAI 桌宠 · 电脑端动作图运行时适配（P72-S2 R4–R6）
 *
 * 纯逻辑（零 Electron / DOM / fs / 定时器；时间与随机数可注入）：包一层 motion-graph 内核，
 * 负责电脑端接入需要、但内核故意不做的部分：
 *   · 形态能力裁剪：pro 只保留「现有 Live2D/帧包真能播的动作」（不重建模型）；whale 空能力；
 *     flash 用包声明的能力。被剪掉的姿势/边/路线不参与调度；请求不支持 → 明确 code。
 *   · 事件 → 渲染消息：flash = 视频层（pose-enter / loop-change / edge-start / edge-end），
 *     pro = 旧渲染器的语义动作（pro-action → 主进程发 pet:scene action:<id>），whale = 释放。
 *   · 宿主闸门：blocked（drag/menu/hidden/lock/fullscreen/focus/quiet/whale/window/main-phase/task）
 *     → 硬打断回安全姿势 + 关 auto；闸门解除后由 autoRequested/autoAllowed 恢复。
 *   · 自动调度默认关（autoRequested=false），由宿主设置/自主开关打开；不读系统时间、不写情绪。
 *   · 运行期素材坏掉（解码失败等）：剪掉该边/循环/姿势后重建引擎并回安全姿势；安全姿势坏 → fatal 交宿主回 pro/旧路径。
 * 不新造情绪/好感度、不写 inner-state；调用方只传入只读派生的 context 标签。
 */
'use strict';

const mg = require('./motion-graph.js');
const pack = require('./motion-pack.js');
// P72-S6 DURATION-DESIGN 正式落点（单一手写真源 playback-tempo.source.mjs 生成的 CJS）；只读纯逻辑，无 I/O。
const tempoCore = require('./playback-tempo.js');

/** pro 姿势 id → 现有皮肤/帧包动作键（P71 genzai-v4 / hybrid 实测可用；没有的姿势不进 pro 能力）。 */
const PRO_POSE_ACTION = Object.freeze({
  idle: 'idle',
  sit: 'sit',
  sleep: 'sleep',
  walk: 'walk',
  pat: 'pat',
  work: 'work',
  wave: 'wave',
  stretch: 'stretch',
  shy: 'shy',
});

/** 宿主互锁原因 → 内核硬打断原因（S1 HARD_INTERRUPT_REASONS）。 */
const BLOCK_REASONS = Object.freeze({
  drag: 'user-drag',
  menu: 'menu-open',
  hidden: 'hidden',
  lock: 'lock-screen',
  fullscreen: 'fullscreen',
  focus: 'focus-mode',
  quiet: 'quiet',
  whale: 'whale',
  window: 'error',
  'main-phase': 'focus-mode',
  task: 'task-cancel',
  error: 'error',
});

function blockReasonToInterrupt(reason) {
  const key = String(reason || '');
  return BLOCK_REASONS[key] || key || 'override';
}

function normalizeContext(tags) {
  const list = Array.isArray(tags) ? tags : (tags && Array.isArray(tags.tags) ? tags.tags : []);
  const out = [];
  for (const item of list) {
    const tag = String(item == null ? '' : item).trim();
    if (!/^[a-z][a-z0-9-]{0,23}$/.test(tag) || out.includes(tag)) continue;
    if (out.length >= 24) break;
    out.push(tag);
  }
  return out;
}

function formsWithCaps(baseGraph) {
  const caps = baseGraph && baseGraph.capabilities;
  if (!caps || typeof caps !== 'object') return null;
  return caps;
}

function emptyCap() {
  return { poses: [], loops: [], edges: [], routes: [] };
}

/**
 * 为某个形态生成「有效图」（只改 capabilities[form]，其它形态保持原样）。
 *   · 非 pro：原样返回（whale 空能力由包声明；缺省=整包支持）。
 *   · pro：poses 必须是已映射且现有渲染器真能播的动作；循环/边/路线随之裁剪；不合法 → 该形态空能力。
 */
function graphForForm(baseGraph, form, options = {}) {
  const caps = formsWithCaps(baseGraph);
  if (!caps) return baseGraph; // 开放图：宿主可按需使用任意能力
  if (form !== 'pro') return baseGraph;
  const cap = caps.pro;
  if (!cap || !Array.isArray(cap.poses) || cap.poses.length === 0) return baseGraph; // 已是空能力
  const map = { ...PRO_POSE_ACTION, ...(options.proMap && typeof options.proMap === 'object' ? options.proMap : {}) };
  const legacy = options.legacyActions ? new Set(Array.from(options.legacyActions)) : null;
  const nodeById = new Map(baseGraph.nodes.map((n) => [n.id, n]));
  const actionFor = (poseId) => {
    const action = map[poseId];
    if (!action) return '';
    if (legacy && !legacy.has(action)) return '';
    return action;
  };
  const keepPoses = cap.poses.filter((id) => {
    const node = nodeById.get(id);
    if (!node || !actionFor(id)) return false;
    if (Array.isArray(cap.loops)) return cap.loops.some((lid) => node.loops.some((l) => l.id === lid));
    return node.loops.length > 0;
  });
  const out = JSON.parse(JSON.stringify(baseGraph));
  const nextCap = { poses: keepPoses, edges: [], routes: [] };
  if (Array.isArray(cap.loops)) {
    const keepLoopPose = new Set(keepPoses);
    nextCap.loops = cap.loops.filter((lid) => {
      for (const pid of keepLoopPose) if ((nodeById.get(pid)?.loops || []).some((l) => l.id === lid)) return true;
      return false;
    });
  }
  const edgeById = new Map(baseGraph.edges.map((e) => [e.id, e]));
  nextCap.edges = (cap.edges || []).filter((id) => {
    const e = edgeById.get(id);
    return Boolean(e) && keepPoses.includes(e.from) && keepPoses.includes(e.to);
  });
  const allowedLoops = new Set(Array.isArray(nextCap.loops) ? nextCap.loops : keepPoses.flatMap((pid) => (nodeById.get(pid)?.loops || []).map((l) => l.id)));
  nextCap.routes = (cap.routes || []).filter((rid) => {
    const route = baseGraph.routes.find((r) => r.id === rid);
    if (!route) return false;
    for (const step of route.steps) {
      if (step.kind === 'pose') {
        if (!keepPoses.includes(step.pose)) return false;
        const loopId = step.loop || nodeById.get(step.pose)?.defaultLoop;
        if (loopId && !allowedLoops.has(loopId)) return false;
      } else if (step.kind === 'edge') {
        if (!nextCap.edges.includes(step.edge)) return false;
      } else return false;
    }
    return true;
  });
  if (!nextCap.poses.length) { out.capabilities.pro = emptyCap(); return out; }
  out.capabilities.pro = nextCap;
  const probe = JSON.parse(JSON.stringify(out));
  for (const key of Object.keys(probe.capabilities)) if (key !== 'pro') probe.capabilities[key] = emptyCap();
  const validation = mg.validateGraph(probe);
  if (!validation.ok) out.capabilities.pro = emptyCap();
  return out;
}

/** 某形态是否支持某个姿势/边/路线（按有效图的能力声明；不消耗 rng、不改状态）。 */
function supports(baseGraph, form, kind, id, options = {}) {
  const g = graphForForm(baseGraph, form, options);
  const caps = formsWithCaps(g);
  let cap = null;
  if (!caps) cap = { poses: g.nodes.map((n) => n.id), edges: g.edges.map((e) => e.id), routes: g.routes.map((r) => r.id) };
  else {
    const c = caps[form];
    if (!c || !Array.isArray(c.poses) || c.poses.length === 0) return false;
    cap = c;
  }
  if (kind === 'pose') return cap.poses.includes(String(id));
  if (kind === 'edge') return (cap.edges || []).includes(String(id));
  if (kind === 'route') {
    if (!(cap.routes || []).includes(String(id))) return false;
    const route = g.routes.find((r) => r.id === id);
    if (!route) return false;
    return route.steps.every((step) => {
      if (step.kind === 'pose') return cap.poses.includes(step.pose);
      if (step.kind === 'edge') return (cap.edges || []).includes(step.edge);
      return false;
    });
  }
  return false;
}

function summarizeCapabilities(baseGraph, options = {}) {
  const out = {};
  const forms = ['flash', 'pro', 'whale'];
  const caps = formsWithCaps(baseGraph);
  if (caps) for (const key of Object.keys(caps)) if (!forms.includes(key)) forms.push(key);
  for (const form of forms) {
    const g = graphForForm(baseGraph, form, options);
    const allCaps = formsWithCaps(g);
    const c = allCaps ? allCaps[form] : null;
    let cap = null;
    if (!allCaps) cap = { poses: g.nodes.map((n) => n.id), edges: g.edges.map((e) => e.id), routes: g.routes.map((r) => r.id) };
    else cap = c && Array.isArray(c.poses) && c.poses.length ? c : null;
    const available = Boolean(cap);
    const nodeById = new Map(baseGraph.nodes.map((n) => [n.id, n]));
    const loops = available
      ? (Array.isArray(cap.loops) ? cap.loops.slice() : cap.poses.flatMap((pid) => (nodeById.get(pid)?.loops || []).map((l) => l.id)))
      : [];
    out[form] = {
      available,
      poses: available ? cap.poses.slice() : [],
      loops,
      edges: available ? (cap.edges || []).slice() : [],
      routes: available ? (cap.routes || []).slice() : [],
    };
  }
  return out;
}

/**
 * @param {object} options
 *   · graph：已清洗的动作图（loadMotionPack().graph 或测试图）
 *   · form：'pro'|'flash'|'whale'（缺省 'pro'）
 *   · auto：是否请求自动调度（缺省 false）
 *   · now/rng：可注入
 *   · legacyActions：pro 现有渲染器实际可播的动作键集合（缺省不限制）
 *   · proMap：额外/覆盖的 pro 姿势→动作映射
 *   · assetUrl：src → URL（缺省 motion-pack.assetUrl）
 *   · onRender(cmd)：渲染消息（flash clip 消息带 form:'flash'；pro 动作带 form:'pro' + type:'pro-action'；释放 type:'release'）
 *   · log(msg)
 */
function createMotionRuntime(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const rng = typeof opts.rng === 'function' ? opts.rng : undefined;
  const assetUrl = typeof opts.assetUrl === 'function' ? opts.assetUrl : (src) => pack.assetUrl(src);
  const onRender = typeof opts.onRender === 'function' ? opts.onRender : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const initialValidation = mg.validateGraph(opts.graph);
  if (!initialValidation.ok) {
    const error = new Error(`动作图校验未通过（${initialValidation.errors.slice(0, 3).map((e) => `${e.code}@${e.path || '(root)'}`).join(', ')}）`);
    error.code = 'PET_GRAPH_INVALID';
    error.errors = initialValidation.errors;
    throw error;
  }
  const proMap = { ...PRO_POSE_ACTION, ...(opts.proMap && typeof opts.proMap === 'object' ? opts.proMap : {}) };
  // 动态时长选项：不传 = 旧行为（rate 1、无 jitter、无停留门控，旧 gate 223 断言与旧路径完全不变）；
  // 主进程传 { enabled:true, seed:<进程内 session seed>, mood:<只读数值快照|null>, reducedMotion } 即启用。
  const tempoOpts = opts.tempo && typeof opts.tempo === 'object' ? opts.tempo : (opts.tempo === true ? {} : null);
  const tempoEnabled = Boolean(tempoOpts) && tempoOpts.enabled !== false;
  const state = {
    baseGraph: mg.normalizeGraph(opts.graph),
    form: String(opts.form || 'pro'),
    autoRequested: opts.auto === true,
    autoAllowed: opts.autoAllowed !== false,
    blocked: '',
    context: normalizeContext(opts.context),
    legacyActions: opts.legacyActions ? new Set(Array.from(opts.legacyActions)) : null,
    removed: opts.removed && typeof opts.removed === 'object' ? JSON.parse(JSON.stringify(opts.removed)) : { poses: [], loops: [], edges: [], routes: [] },
    degraded: opts.degraded === true,
    dead: false,
    deadReason: '',
    generation: 1,
    suppressRender: false,
    lastRender: null,
    tempo: {
      enabled: tempoEnabled,
      seed: tempoOpts && tempoOpts.seed !== undefined && tempoOpts.seed !== null ? String(tempoOpts.seed) : 'session-default',
      mood: tempoOpts && tempoOpts.mood !== undefined ? tempoOpts.mood : null,
      reducedMotion: Boolean(tempoOpts && tempoOpts.reducedMotion === true),
      baseLoops: tempoOpts && tempoOpts.baseLoops !== undefined ? tempoOpts.baseLoops : 2,
      maxLoops: tempoOpts && Number.isFinite(Number(tempoOpts.maxLoops)) ? Number(tempoOpts.maxLoops) : tempoCore.LIMITS.maxLoops,
      endedGraceMs: tempoOpts && Number.isFinite(Number(tempoOpts.endedGraceMs)) ? Math.max(0, Number(tempoOpts.endedGraceMs)) : 500,
      cycleGraceMs: tempoOpts && Number.isFinite(Number(tempoOpts.cycleGraceMs)) ? Math.max(0, Number(tempoOpts.cycleGraceMs)) : 500,
      visits: { edge: {}, pose: {} },
      edgePlan: null,
      posePlan: null,
      realNow: now(),
      engineNow: now(),
      lastTickReal: null,
      pausedAtReal: 0,
      lastError: '',
    },
  };
  let engine = null;

  /**
   * tempo 下路线 hard timeout 的安全下界：S1 的 route.timeoutMs 按「引擎时间」计（边=clipMs、pose=真实 holdMs），
   * 动态停留（static holdMs 最大 ×1.55；cycle loops 可达 4 圈≈4×clipMs）会把整条路线的引擎 elapsed 拉长，
   * 真实包的 timeoutMs 往往按旧固定 5s 时长/路线 hold 估的 → 会在路线走完前 PET_ROUTE_TIMEOUT。
   * 这里只改运行时喂给引擎的图副本里 route.timeoutMs（放大到按最坏动态时长估算的下界），不改磁盘图/真实 data/内核。
   */
  function tempoRouteTimeoutFloor(route, baseGraph, t) {
    const grace = Math.max(Number(t.endedGraceMs) || 0, Number(t.cycleGraceMs) || 0);
    const nodeById = new Map(baseGraph.nodes.map((n) => [n.id, n]));
    let total = 0;
    for (const step of Array.isArray(route.steps) ? route.steps : []) {
      if (!step || typeof step !== 'object') continue;
      if (step.kind === 'edge') {
        const edge = baseGraph.edges.find((e) => e.id === step.edge);
        total += (edge ? Math.max(1, Number(edge.durationMs) || 0) : 0) + 150 + grace;
      } else if (step.kind === 'pose') {
        const node = nodeById.get(step.pose);
        if (!node) continue;
        const loop = node.loops.find((l) => l.id === (step.loop || node.defaultLoop)) || node.loops[0] || null;
        const loopMs = loop ? Number(loop.durationMs) || 0 : 0;
        const minDwell = Number(node.minDwellMs) || 0;
        let worst;
        if (loop && loop.kind === 'cycle' && loopMs > 0) {
          const b = t.baseLoops && typeof t.baseLoops === 'object' ? (Number(t.baseLoops[step.pose]) || 2) : (Number(t.baseLoops) || 2);
          const loopsMax = Math.max(1, Math.min(tempoCore.LIMITS.maxLoops, Math.ceil(Math.max(b, Number(step.loops) || 0) * tempoCore.LIMITS.dwellMult.max)));
          worst = Math.ceil((loopsMax * loopMs) / tempoCore.LIMITS.loopRate.min / 50) * 50 + 100 + grace;
          if (Number(step.loops) > 0) worst = Math.max(worst, Math.ceil((Number(step.loops) * loopMs) / 50) * 50 + 150);
        } else {
          const base = tempoCore.BASE_DWELL_MS[step.pose] || tempoCore.DEFAULT_BASE_DWELL_MS;
          worst = Math.ceil((base * tempoCore.LIMITS.dwellMult.max) / 50) * 50 + 100 + minDwell;
          if (Number(step.loops) > 0 && loopMs > 0) worst = Math.max(worst, Math.ceil((Number(step.loops) * loopMs) / 50) * 50 + 150);
        }
        total += Math.max(worst, minDwell);
      }
    }
    total *= Math.max(1, Number(route.repeat) || 1);
    return Math.ceil(total * 1.15 + 3000);
  }
  /** 运行时引擎图副本：tempo 只放大带 timeoutMs 的路线硬超时下界（结构不变；校验不过则不采用）。 */
  function adjustGraphForTempo(baseGraph) {
    const t = state.tempo;
    if (!t.enabled) return baseGraph;
    let changed = false;
    const routes = baseGraph.routes.map((route) => {
      if (!(Number(route.timeoutMs) > 0)) return route;
      const floor = tempoRouteTimeoutFloor(route, baseGraph, t);
      if (floor > route.timeoutMs) { changed = true; return { ...route, timeoutMs: floor }; }
      return route;
    });
    if (!changed) return baseGraph;
    const next = { ...baseGraph, routes };
    return mg.validateGraph(next).ok ? next : baseGraph;
  }
  function effectiveGraph(form = state.form) {
    const g = graphForForm(state.baseGraph, form, { legacyActions: state.legacyActions, proMap });
    return state.tempo.enabled && form === 'flash' ? adjustGraphForTempo(g) : g;
  }
  function actionFor(poseId) {
    const action = proMap[poseId] || '';
    return action && (!state.legacyActions || state.legacyActions.has(action)) ? action : '';
  }
  function autoWanted() {
    return state.autoRequested === true && state.autoAllowed === true && !state.blocked;
  }
  function emit(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    state.lastRender = cmd;
    try { onRender(cmd); } catch (error) { log(`motion render 回调失败：${String(error && error.message || error)}`); }
  }
  function nodeOf(id) {
    return state.baseGraph.nodes.find((n) => n.id === id) || null;
  }
  function loopOf(poseId, loopId) {
    const node = nodeOf(poseId);
    if (!node) return null;
    return node.loops.find((l) => l.id === loopId) || node.loops.find((l) => l.id === node.defaultLoop) || node.loops[0] || null;
  }
  function loopView(loop) {
    if (!loop) return null;
    return {
      id: loop.id, kind: loop.kind, durationMs: loop.durationMs,
      src: loop.src ? assetUrl(loop.src) : '',
    };
  }
  function poseRenderCmd(poseId, loopId, cut, viaEdge, reason) {
    const node = nodeOf(poseId);
    if (!node) return null;
    const loop = loopOf(poseId, loopId);
    const cmd = {
      type: 'pose-enter', form: 'flash', poseId, loopId: loop ? loop.id : '', cut: cut === true,
      viaEdge: String(viaEdge || ''), reason: String(reason || ''),
      anchorSrc: assetUrl(pack.assetSrcOf(node.anchor)), loop: loopView(loop),
    };
    const tv = tempoPoseView(poseId);
    if (tv) cmd.tempo = tv;
    return cmd;
  }
  function proAction(poseId, reason) {
    const action = actionFor(poseId);
    if (!action) return;
    emit({ type: 'pro-action', form: 'pro', poseId: String(poseId || ''), action, reason: String(reason || '') });
  }

  // ── 动态时长（tempo）：只读 inner 数值 + 进程内 seed/到访计数 → playbackRate / wallMs / loops / holdMs ──────────
  // 只对 flash 视频层生效；pro/whale/旧链完全不受影响。不写 inner-state、不落盘；mood 只读、坏输入回默认 300/0。
  function syncTempoRealNow() {
    const t = state.tempo;
    if (!t.enabled) return;
    try { const n = Number(now()); if (Number.isFinite(n)) t.realNow = Math.max(t.realNow, n); } catch { /* ignore */ }
  }
  function tempoLive() {
    const t = state.tempo;
    if (!t.enabled) return false;
    if (state.form !== 'flash') return false;
    try { return engine.snapshot(t.engineNow).available === true; } catch { return false; }
  }
  function tempoBaseLoopsFor(poseId) {
    const b = state.tempo.baseLoops;
    if (b && typeof b === 'object') return Number.isFinite(Number(b[poseId])) ? Number(b[poseId]) : 2;
    return Number.isFinite(Number(b)) ? Number(b) : 2;
  }
  function tempoBeginEdge(edge, engineAt) {
    const t = state.tempo;
    t.edgePlan = null;
    if (!t.enabled || state.form !== 'flash' || !edge) return null;
    t.posePlan = null;
    const visit = (t.visits.edge[edge.id] || 0) + 1;
    t.visits.edge[edge.id] = visit;
    const clipMs = Math.max(1, Number(edge.durationMs) || 1);
    let plan = null;
    try {
      plan = tempoCore.planEdge({ clipMs, edgeId: edge.id, seed: t.seed, visit, mood: t.mood, reducedMotion: t.reducedMotion });
    } catch (error) {
      t.lastError = `edge-plan:${String(error && error.message || error).slice(0, 80)}`;
    }
    if (!plan) plan = { kind: 'edge', id: edge.id, clipMs, playbackRate: 1, wallMs: clipMs, mustPlayEntireClip: true, completesOn: 'video-ended', jitter: { rate: 0 }, reducedMotion: false, fallback: true };
    t.edgePlan = {
      edgeId: edge.id, visit, clipMs: Math.max(1, Number(plan.clipMs) || clipMs), playbackRate: Number(plan.playbackRate) || 1,
      wallMs: Math.max(1, Math.round(Number(plan.wallMs) || clipMs)), plan,
      expectEnded: plan.reducedMotion !== true && state.form === 'flash', endedConfirmed: false,
      engineBase: engineAt === undefined || engineAt === null ? t.engineNow : Number(engineAt) || 0, realBase: t.realNow,
    };
    return t.edgePlan;
  }
  function tempoBeginPose(poseId, loopId, engineAt) {
    const t = state.tempo;
    t.posePlan = null;
    if (!t.enabled || state.form !== 'flash') return null;
    t.edgePlan = null;
    const node = nodeOf(poseId);
    if (!node) return null;
    const loop = loopOf(poseId, loopId) || null;
    const visit = (t.visits.pose[poseId] || 0) + 1;
    t.visits.pose[poseId] = visit;
    const isCycle = Boolean(loop && loop.kind === 'cycle');
    let plan = null;
    try {
      plan = tempoCore.planPose({
        poseId, cycleMs: loop && isCycle ? Number(loop.durationMs) || 0 : 0, kind: isCycle ? 'cycle' : 'static',
        baseLoops: tempoBaseLoopsFor(poseId), maxLoops: t.maxLoops, seed: t.seed, visit, mood: t.mood,
        reducedMotion: t.reducedMotion, minDwellMs: Number(node.minDwellMs) || 0,
      });
    } catch (error) {
      t.lastError = `pose-plan:${String(error && error.message || error).slice(0, 80)}`;
    }
    if (!plan) plan = { kind: 'pose', id: poseId, isCycle: false, playbackRate: 1, loops: 0, holdMs: Math.max(0, Math.ceil(Number(node.minDwellMs) || 0)), dwellMult: 1, jitter: { dwell: 0, rate: 0 }, reducedMotion: false, fallback: true };
    t.posePlan = {
      poseId, loopId: loop ? loop.id : '', visit, isCycle: plan.isCycle === true, loops: plan.isCycle === true ? Math.max(1, Number(plan.loops) || 1) : 0,
      playbackRate: plan.isCycle === true ? Number(plan.playbackRate) || 1 : 1, holdMs: Math.max(0, Number(plan.holdMs) || 0), cycleMs: loop ? Number(loop.durationMs) || 0 : 0,
      loopKind: loop ? loop.kind : '', plan, jitter: plan.jitter || null, dwellMult: plan.dwellMult === undefined ? 1 : plan.dwellMult,
      expectCycles: plan.isCycle === true && t.reducedMotion !== true && plan.reducedMotion !== true, cyclesConfirmed: false,
      engineBase: engineAt === undefined || engineAt === null ? t.engineNow : Number(engineAt) || 0, realBase: t.realNow,
    };
    return t.posePlan;
  }
  function tempoPoseView(expectPoseId) {
    const t = state.tempo;
    if (!t.enabled) return null;
    const p = t.posePlan;
    if (!p || (expectPoseId !== undefined && p.poseId !== expectPoseId)) return null;
    return {
      isCycle: p.isCycle, loops: p.loops, holdMs: p.holdMs, playbackRate: p.playbackRate, cycleMs: p.cycleMs, visit: p.visit,
      reducedMotion: Boolean(p.plan && p.plan.reducedMotion === true), expectCycles: p.expectCycles === true,
      jitter: p.jitter, dwellMult: p.dwellMult,
    };
  }
  function tempoEdgeView() {
    const t = state.tempo;
    if (!t.enabled) return null;
    const p = t.edgePlan;
    if (!p) return null;
    return {
      playbackRate: p.playbackRate, wallMs: p.wallMs, clipMs: p.clipMs, visit: p.visit,
      mustPlayEntireClip: true, completesOn: 'video-ended', expectEnded: p.expectEnded === true,
      reducedMotion: Boolean(p.plan && p.plan.reducedMotion === true), jitter: p.plan ? p.plan.jitter : null,
    };
  }

  /**
   * tempo 模式下给引擎的虚拟时间戳（毫秒）：
   *   · 边：引擎时钟按 clipMs/wallMs 缩放，使引擎的 edge elapsed 恰在真实 wallMs 时到 clipMs；
   *         到站门 = 真实已过 wallMs 且（video ended 已确认，或超过 endedGraceMs 兜底）；门未开就停在到站前一瞬。
   *   · 姿势：真实停留 < 计划 holdMs（或 cycle 整圈未确认且未过 cycleGraceMs）→ 返回 null（本 tick 不推进引擎：
   *         自动选边/路线步进/目标下一跳都不会提前抢跑）；门开后引擎时钟跳到 engineBase + 真实已停留时长（1:1 继续）。
   *   · 返回 null 表示本 tick 不调用 engine.tick；硬打断仍由 interrupt(force) 立即生效（不经过这里）。
   */
  function tempoEngineStamp(realNow) {
    const t = state.tempo;
    const snap = engine.snapshot(t.engineNow);
    if (snap.paused) return null;
    if (snap.mode === 'edge' && t.edgePlan && t.edgePlan.edgeId === snap.edgeId) {
      const p = t.edgePlan;
      const elapsedReal = Math.max(0, realNow - p.realBase);
      const ratio = p.clipMs / Math.max(1, p.wallMs);
      let elapsedEngine = Math.min(p.clipMs, elapsedReal * ratio);
      const expectEnded = p.expectEnded && !t.reducedMotion;
      const endedOk = !expectEnded || p.endedConfirmed === true || elapsedReal >= p.wallMs + t.endedGraceMs;
      const gateOpen = elapsedReal >= p.wallMs && endedOk;
      if (elapsedEngine >= p.clipMs && !gateOpen) elapsedEngine = Math.max(0, p.clipMs - 0.001);
      return p.engineBase + elapsedEngine;
    }
    if (snap.mode === 'pose' && t.posePlan) {
      const p = t.posePlan;
      const elapsedReal = Math.max(0, realNow - p.realBase);
      const expectCycles = p.expectCycles && !t.reducedMotion;
      const cyclesOk = !expectCycles || p.cyclesConfirmed === true || elapsedReal >= p.holdMs + t.cycleGraceMs;
      if (elapsedReal < p.holdMs || !cyclesOk) return null;
      return p.engineBase + elapsedReal;
    }
    // 兜底（理论上 pose-enter/edge-start 都会建计划）：按真实增量 1:1 推进。
    const last = t.lastTickReal === null ? realNow : t.lastTickReal;
    return t.engineNow + Math.max(0, realNow - last);
  }

  function tempoStatusView() {
    const t = state.tempo;
    if (!t.enabled) return { enabled: false, active: false };
    const e = t.edgePlan;
    const p = t.posePlan;
    let mood = null;
    try { mood = tempoCore.readMood(t.mood); } catch { mood = null; }
    let available = false;
    try { available = tempoCore.moodAvailable(t.mood); } catch { available = false; }
    return {
      enabled: true, active: tempoLive(), seed: t.seed, reducedMotion: t.reducedMotion === true, moodAvailable: available, mood,
      visits: { edge: { ...t.visits.edge }, pose: { ...t.visits.pose } }, lastError: t.lastError || '',
      edge: e ? {
        edgeId: e.edgeId, visit: e.visit, playbackRate: e.playbackRate, clipMs: e.clipMs, wallMs: e.wallMs,
        endedConfirmed: e.endedConfirmed === true, jitter: e.plan ? e.plan.jitter : null, reducedMotion: Boolean(e.plan && e.plan.reducedMotion === true),
      } : null,
      pose: p ? {
        poseId: p.poseId, loopId: p.loopId, visit: p.visit, isCycle: p.isCycle, loops: p.loops, holdMs: p.holdMs, playbackRate: p.playbackRate,
        cycleMs: p.cycleMs, loopsConfirmed: p.cyclesConfirmed === true, loopKind: p.loopKind, jitter: p.jitter, dwellMult: p.dwellMult,
        reducedMotion: Boolean(p.plan && p.plan.reducedMotion === true),
      } : null,
      // tempo 下被放大硬超时的路线（只读证据：原始值 vs 运行时引擎值；不改磁盘图）。
      routeTimeouts: state.tempo.enabled && state.form === 'flash'
        ? state.baseGraph.routes.filter((r) => Number(r.timeoutMs) > 0).map((r) => ({ routeId: r.id, baseTimeoutMs: r.timeoutMs, engineTimeoutMs: Math.max(r.timeoutMs, tempoRouteTimeoutFloor(r, state.baseGraph, state.tempo)) })).filter((x) => x.engineTimeoutMs > x.baseTimeoutMs)
        : [],
    };
  }

  /**
   * R-FLASHALIVE · A：仍停留在同一个 cycle 姿势时持续活着。
   *
   * 背景：motion-player 在 tempo cycle 计划里播满 loops 后 `cycles-done` 并停在末帧；tempoEngineStamp 在 holdMs 后放行，
   * 但 auto=false / 电脑任务 blocked='task' 时引擎不会离开这个 pose，也不会有新的 pose-enter → 视频永久定格。
   *
   * 规则（只在引擎推进后且仍原地时）：
   *   · 必须 tempo 开启、form=flash、非 reducedMotion（减少动效只播一圈/锚点静态，不自动重复）、
   *     当前 posePlan 是 cycle、整圈确认 cyclesConfirmed=true、真实停留已过 holdMs；
   *   · engine.snapshot() 仍是同一 poseId + loopId，mode=pose，无 edgeId/routeId/goalPoseId，且 auto 没有启用
   *     （auto=true 时让引擎/路线自己安排下一动作，续圈绝不抢 auto/route 的下一步；被任务/菜单等 blocked 时 autoWanted=false，照常续圈）；
   *   · 开启新一次 visit：tempoBeginPose 重新 planPose（新 loops/playbackRate/holdMs），发一次同 pose/loop 的新 pose-enter（cut=true,
   *     reason='tempo-renew', viaEdge:''）；player 看到 visit 变化就会从首帧重播并重置 loopsDone，不会重复快进旧圈或累计。
   *   · 新计划 cyclesConfirmed=false → 下一轮必须等新的 cycles-done + 新 holdMs 才再续，不会每 tick 连续快进/狂发事件。
   */
  function tempoMaybeRenewStillCycle(realNow) {
    const t = state.tempo;
    if (!t.enabled || state.form !== 'flash' || state.dead) return null;
    if (t.reducedMotion === true) return null;
    const p = t.posePlan;
    if (!p || p.isCycle !== true || p.expectCycles !== true || p.cyclesConfirmed !== true) return null;
    if (p.plan && p.plan.reducedMotion === true) return null;
    const elapsedReal = Math.max(0, realNow - p.realBase);
    if (elapsedReal < p.holdMs) return null;
    if (autoWanted() === true) return null; // auto 已请求且放行：交给引擎选边/路线，不续圈抢下一步
    let snap;
    try { snap = engine.snapshot(t.engineNow); } catch { return null; }
    if (!snap || snap.available !== true || snap.paused === true) return null;
    if (snap.mode !== 'pose' || snap.poseId !== p.poseId || snap.loopId !== p.loopId) return null;
    if (snap.edgeId || snap.routeId || snap.goalPoseId) return null;
    if (snap.auto === true) return null;
    const prevVisit = p.visit;
    const prevLoops = p.loops;
    const prevRate = p.playbackRate;
    const next = tempoBeginPose(p.poseId, p.loopId, t.engineNow);
    if (!next || !(next.visit > prevVisit)) return null;
    const cmd = poseRenderCmd(next.poseId, next.loopId, true, '', 'tempo-renew');
    if (!cmd) return null;
    emit(cmd);
    return { poseId: next.poseId, loopId: next.loopId, visit: next.visit, previousVisit: prevVisit, loops: next.loops, playbackRate: next.playbackRate, holdMs: next.holdMs, previousLoops: prevLoops, previousRate: prevRate };
  }

  /** 引擎事件 → 渲染消息 / pro 动作。 */
  function onEngineEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (state.suppressRender) return;
    const form = state.form;
    const type = String(evt.type || '');
    if (form === 'flash') {
      if (type === 'pose-enter') {
        tempoBeginPose(evt.poseId, evt.loopId, evt.at);
        const cmd = poseRenderCmd(evt.poseId, evt.loopId, evt.cut, evt.viaEdge, evt.reason);
        if (cmd) emit(cmd);
      } else if (type === 'loop-change') {
        const node = nodeOf(evt.poseId);
        if (!node) return;
        tempoBeginPose(evt.poseId, evt.to, evt.at);
        const loop = node.loops.find((l) => l.id === evt.to) || loopOf(evt.poseId, evt.to);
        const cmd = { type: 'loop', form: 'flash', poseId: evt.poseId, loopId: loop ? loop.id : '', anchorSrc: assetUrl(pack.assetSrcOf(node.anchor)), loop: loopView(loop) };
        const tv = tempoPoseView(evt.poseId);
        if (tv) cmd.tempo = tv;
        emit(cmd);
      } else if (type === 'edge-start') {
        const edge = state.baseGraph.edges.find((e) => e.id === evt.edgeId);
        if (!edge) return;
        tempoBeginEdge(edge, evt.at);
        const toNode = nodeOf(edge.to);
        const cmd = { type: 'edge-start', form: 'flash', edgeId: edge.id, from: edge.from, to: edge.to, durationMs: edge.durationMs, src: assetUrl(String(edge.src || '')), toAnchorSrc: toNode ? assetUrl(pack.assetSrcOf(toNode.anchor)) : '', routeId: String(evt.routeId || ''), reason: String(evt.reason || '') };
        const ev = tempoEdgeView();
        if (ev) cmd.tempo = ev;
        emit(cmd);
      } else if (type === 'edge-end') {
        if (evt.completed !== true && state.tempo.edgePlan && state.tempo.edgePlan.edgeId === evt.edgeId) state.tempo.edgePlan = null;
        emit({ type: 'edge-end', form: 'flash', edgeId: String(evt.edgeId || ''), completed: evt.completed === true, reason: String(evt.reason || '') });
      }
      return;
    }
    if (form === 'pro') {
      if (type === 'edge-start') {
        const edge = state.baseGraph.edges.find((e) => e.id === evt.edgeId);
        if (edge) proAction(edge.to, 'edge');
      } else if (type === 'pose-enter') {
        // 走边到达的姿势：边开始那一刻已把目标动作交给旧渲染器，到站不重播（避免把过渡片段重头再演一次）。
        if (!evt.viaEdge) proAction(evt.poseId, evt.reason || 'pose');
      } else if (type === 'loop-change') {
        proAction(evt.poseId, 'loop');
      }
      return;
    }
    // whale / 其它不可用形态：不驱动画面
  }

  function buildEngine() {
    const graph = effectiveGraph();
    engine = mg.createMotionEngine({
      // tempo 启用时引擎只认运行时的虚拟时钟（state.tempo.engineNow）；否则保持真实时钟（旧行为）。
      graph, form: state.form, now: state.tempo.enabled ? () => state.tempo.engineNow : now, rng, auto: autoWanted(), context: state.context,
      hooks: { onEvent: onEngineEvent },
    });
  }

  /** 重建后的画面同步：flash → 当前姿势锚点+循环；pro → 释放视频层并让旧渲染器演当前姿势；whale → 只释放。 */
  function emitResync(reason) {
    const snap = engine.snapshot(state.tempo.enabled ? state.tempo.engineNow : now());
    if (state.form === 'flash') {
      if (!snap.available) { emit({ type: 'release', form: 'whale', reason: String(reason || 'unavailable') }); return; }
      if (snap.mode === 'pose') {
        if (state.tempo.enabled) tempoBeginPose(snap.poseId, snap.loopId, snap.poseEnteredAt);
        const cmd = poseRenderCmd(snap.poseId, snap.loopId, true, '', reason || 'resync');
        if (cmd) emit(cmd);
      } else if (snap.mode === 'edge' && snap.edgeId) {
        const edge = state.baseGraph.edges.find((e) => e.id === snap.edgeId);
        if (edge) {
          if (state.tempo.enabled) tempoBeginEdge(edge, snap.edgeStartedAt);
          const toNode = nodeOf(edge.to);
          const cmd = { type: 'edge-start', form: 'flash', edgeId: edge.id, from: edge.from, to: edge.to, durationMs: edge.durationMs, src: assetUrl(String(edge.src || '')), toAnchorSrc: toNode ? assetUrl(pack.assetSrcOf(toNode.anchor)) : '', routeId: String(snap.routeId || ''), reason: 'resync' };
          const ev = tempoEdgeView();
          if (ev) cmd.tempo = ev;
          emit(cmd);
        }
      }
      return;
    }
    // pro / whale：不走动态时长（清计划，避免残留门控影响切回 flash 前的状态）。
    state.tempo.edgePlan = null;
    state.tempo.posePlan = null;
    emit({ type: 'release', form: state.form, reason: String(reason || 'resync') });
    if (state.form === 'pro' && snap.available) {
      if (snap.mode === 'edge' && snap.edgeTo) {
        const edge = state.baseGraph.edges.find((e) => e.id === snap.edgeId);
        proAction(edge ? edge.to : snap.edgeTo, 'resync');
      } else if (snap.poseId) proAction(snap.poseId, reason || 'resync');
    }
  }

  function resyncEngine(reason) {
    if (state.tempo.enabled && state.form !== 'flash') state.tempo.engineNow = Math.max(state.tempo.engineNow, state.tempo.realNow);
    const wasSuppressed = state.suppressRender;
    state.suppressRender = true;
    try { buildEngine(); } finally { state.suppressRender = wasSuppressed; }
    emitResync(reason);
  }
  function clearBufferedEvents() {
    try { engine.takeEvents(); } catch { /* ignore */ }
  }

  state.suppressRender = true;
  try { buildEngine(); } finally { state.suppressRender = false; }
  clearBufferedEvents();
  emitResync('init');

  function snapshot() {
    return engine.snapshot(state.tempo.enabled ? state.tempo.engineNow : now());
  }
  function isBusy(snap) {
    const s = snap || snapshot();
    return s.mode === 'edge' || Boolean(s.edgeId) || Boolean(s.routeId) || Boolean(s.goalPoseId) || (s.mode === 'pose' && s.poseId !== s.safetyPose);
  }
  function setContext(tags) {
    const next = normalizeContext(tags);
    if (next.join(',') === state.context.join(',')) return { ok: true, context: next.slice(), changed: false };
    state.context = next;
    const result = engine.setContext(next);
    return { ...result, changed: true };
  }

  /** 主进程每 50ms 调：闸门硬打断、auto 跟随闸门、推进内核。 */
  function tick(nowInput, facts = {}) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    const f = facts && typeof facts === 'object' ? facts : {};
    if (f.context !== undefined) setContext(f.context);
    // 动态时长输入（只读）：mood = 既有 inner-state 数值的只读快照（可为 null → 默认 300/0）；reducedMotion = 宿主系统偏好。
    if (f.mood !== undefined) state.tempo.mood = f.mood;
    if (f.reducedMotion !== undefined) state.tempo.reducedMotion = f.reducedMotion === true;
    // autoRequested：宿主设置/会话开关是否请求自动调度；autoAllowed：自主总开关与安静/专注等闸门是否放行。
    if (f.autoRequested !== undefined) state.autoRequested = f.autoRequested === true;
    if (f.autoAllowed !== undefined) state.autoAllowed = f.autoAllowed === true;
    const stamp = nowInput === undefined || nowInput === null ? now() : Number(nowInput);
    const realStamp = Number.isFinite(stamp) ? stamp : now();
    state.tempo.realNow = realStamp;
    let interrupted = null;
    if (f.blocked !== undefined) {
      const blocked = String(f.blocked || '');
      state.blocked = blocked;
      if (blocked && isBusy()) {
        const reason = blockReasonToInterrupt(blocked);
        const result = engine.interrupt(reason, { force: true });
        if (result && result.ok === true) interrupted = reason;
      }
    }
    engine.setAuto(autoWanted());
    let advanced;
    if (!tempoLive()) {
      // 旧行为（未启用 tempo / pro / whale / 不可用）：真实时间 1:1 推进，不建动态计划。
      if (state.tempo.enabled) { state.tempo.edgePlan = null; state.tempo.posePlan = null; }
      state.tempo.engineNow = realStamp;
      state.tempo.lastTickReal = realStamp;
      advanced = engine.tick(realStamp);
      return { ok: true, blocked: state.blocked, auto: autoWanted(), interrupted, advanced };
    }
    // tempo 模式：先决定本 tick 引擎能推进到哪（停留门/到站门未开就不推进；硬打断已在上面立即执行）。
    const engineStamp = tempoEngineStamp(realStamp);
    state.tempo.lastTickReal = realStamp;
    if (engineStamp === null) {
      return { ok: true, blocked: state.blocked, auto: autoWanted(), interrupted, advanced: { ok: true, changed: false, held: true, reason: 'tempo-hold' } };
    }
    state.tempo.engineNow = Math.max(state.tempo.engineNow, engineStamp);
    advanced = engine.tick(engineStamp);
    // R-FLASHALIVE · A：仍停留的 cycle 姿势（auto=false 或任务 blocked，无 route/goal/auto 切走）→ 开新 visit 续播同 loop。
    let renewed = null;
    try { renewed = tempoMaybeRenewStillCycle(realStamp); } catch (error) { state.tempo.lastError = `renew:${String(error && error.message || error).slice(0, 80)}`; }
    return { ok: true, blocked: state.blocked, auto: autoWanted(), interrupted, advanced, renewed };
  }

  function requestPose(poseId, o = {}) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    syncTempoRealNow();
    return engine.requestPose(String(poseId == null ? '' : poseId), o && typeof o === 'object' ? o : {});
  }
  function startRoute(routeId, o = {}) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    syncTempoRealNow();
    return engine.startRoute(String(routeId == null ? '' : routeId), o && typeof o === 'object' ? o : {});
  }
  function interrupt(reason, o = {}) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    syncTempoRealNow();
    return engine.interrupt(String(reason || 'override'), o && typeof o === 'object' ? o : {});
  }
  function resumeInterrupted(o = {}) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    syncTempoRealNow();
    return engine.resumeInterrupted(o && typeof o === 'object' ? o : {});
  }
  function pause(reason) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD' };
    const result = engine.pause(String(reason || 'pause'));
    state.tempo.pausedAtReal = now();
    return result;
  }
  function resume(reason) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD' };
    const realNow = now();
    if (!state.tempo.enabled) return engine.resume(String(reason || 'resume'), realNow);
    // tempo 时钟下：暂停期间引擎时间不前进；恢复时把 tempo 门的 realBase 顺延真实暂停时长（暂停不计入停留/到站）。
    const pausedMs = state.tempo.pausedAtReal ? Math.max(0, realNow - state.tempo.pausedAtReal) : 0;
    state.tempo.pausedAtReal = 0;
    const result = engine.resume(String(reason || 'resume'), state.tempo.engineNow);
    if (pausedMs > 0) {
      for (const p of [state.tempo.edgePlan, state.tempo.posePlan]) if (p) p.realBase += pausedMs;
      if (state.tempo.lastTickReal !== null) state.tempo.lastTickReal += pausedMs;
      state.tempo.realNow = realNow;
    }
    return result;
  }

  /** 渲染层确认边视频自然播完（video 'ended'）：到站门据此放行（还须真实已过 wallMs）。 */
  function confirmEdgeEnded(edgeId, info = {}) {
    syncTempoRealNow();
    const p = state.tempo.edgePlan;
    const id = String(edgeId == null ? '' : edgeId);
    if (!p || p.edgeId !== id) return { ok: false, code: 'PET_MOTION_STALE_ENDED', edgeId: id };
    if (info && info.visit !== undefined && info.visit !== null && Number(info.visit) !== p.visit) return { ok: false, code: 'PET_MOTION_STALE_ENDED', edgeId: id };
    p.endedConfirmed = true;
    return { ok: true, edgeId: id, visit: p.visit };
  }
  /** 渲染层确认 cycle 姿势已播满指定整圈：停留门据此放行（还须真实已到 holdMs）。 */
  function confirmCyclesDone(poseId, loopId, info = {}) {
    syncTempoRealNow();
    const p = state.tempo.posePlan;
    const id = String(poseId == null ? '' : poseId);
    if (!p || !p.isCycle || p.poseId !== id) return { ok: false, code: 'PET_MOTION_STALE_CYCLES', poseId: id };
    if (info && info.visit !== undefined && info.visit !== null && Number(info.visit) !== p.visit) return { ok: false, code: 'PET_MOTION_STALE_CYCLES', poseId: id };
    p.cyclesConfirmed = true;
    return { ok: true, poseId: id, loopId: p.loopId, visit: p.visit };
  }
  function setAuto(on) {
    state.autoRequested = on === true;
    return { ok: true, auto: autoWanted(), requested: state.autoRequested };
  }
  function setAutoAllowed(on) {
    state.autoAllowed = on === true;
    return { ok: true, auto: autoWanted() };
  }
  function availableEdges(o = {}) { return engine.availableEdges(o && typeof o === 'object' ? o : {}); }
  function availableRoutes(o = {}) { return state.dead ? [] : engine.availableRoutes(o && typeof o === 'object' ? o : {}); }
  function selectRoute(o = {}) { return engine.selectRoute(o && typeof o === 'object' ? o : {}); }
  function selectEdge(o = {}) { return engine.selectEdge(o && typeof o === 'object' ? o : {}); }

  /**
   * 形态切换（主进程在 setSkinForm 成功后调）。必回到安全姿势并重同步画面：
   * 不同形态用不同能力图重建引擎；同形态重建（legacyActions 变了）也走这里。
   */
  function setForm(form, o = {}) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    syncTempoRealNow();
    const next = String(form == null ? '' : form);
    if (!/^[a-z][a-z0-9-]{0,15}$/.test(next)) return { ok: false, code: 'PET_MOTION_BAD_FORM', form: next };
    const prev = state.form;
    const sameGraph = next === prev;
    if (sameGraph && !(o && o.force === true)) {
      const snap = snapshot();
      return { ok: true, form: next, changed: false, available: snap.available === true, fallback: false, poseId: snap.poseId, loopId: snap.loopId };
    }
    state.form = next;
    state.blocked = '';
    state.generation += 1;
    resyncEngine('form-change');
    clearBufferedEvents();
    const snap = snapshot();
    return {
      ok: true, form: next, from: prev, changed: next !== prev, available: snap.available === true,
      fallback: next !== prev && snap.mode === 'pose' && snap.poseId === snap.safetyPose, poseId: snap.poseId, loopId: snap.loopId,
      generation: state.generation,
    };
  }

  /** 主进程报告现有渲染器/pro 可用动作集合变化（皮肤/后端切换）。 */
  function setLegacyActions(actions) {
    if (state.dead) return { ok: false, code: 'PET_MOTION_RUNTIME_DEAD' };
    syncTempoRealNow();
    const next = actions ? new Set(Array.from(actions)) : null;
    const a = next ? Array.from(next).sort().join(',') : '*';
    const b = state.legacyActions ? Array.from(state.legacyActions).sort().join(',') : '*';
    if (a === b) return { ok: true, changed: false };
    state.legacyActions = next;
    state.generation += 1;
    resyncEngine('capability-change');
    clearBufferedEvents();
    const snap = snapshot();
    return { ok: true, changed: true, available: snap.available === true, poseId: snap.poseId };
  }

  /**
   * 渲染层报告素材播放失败（解码错误/加载错误，不是契约错误）：
   * 剪掉该素材条目并重建引擎回安全姿势；安全姿势也坏 → dead（宿主回 pro/旧路径）。
   */
  function handleAssetError(kind, id) {
    syncTempoRealNow();
    if (state.dead) return { ok: false, fatal: true, code: 'PET_MOTION_RUNTIME_DEAD', reason: state.deadReason };
    const k = String(kind || '');
    const assetId = String(id || '');
    let remove = null;
    if (k === 'edge') remove = { edges: [assetId] };
    else if (k === 'loop') remove = { loops: [assetId] };
    else if (k === 'anchor') remove = { poses: [assetId] };
    else return { ok: false, code: 'PET_MOTION_BAD_ASSET_KIND', kind: k };
    if (!assetId) return { ok: false, code: 'PET_MOTION_BAD_ASSET_ID' };
    const pruned = pack.pruneGraph(state.baseGraph, remove);
    const validation = mg.validateGraph(pruned.graph);
    const safety = state.baseGraph.safetyPose;
    const survived = validation.ok && Array.isArray(pruned.graph.nodes) && pruned.graph.nodes.some((n) => n.id === safety);
    if (!survived) {
      state.dead = true;
      state.deadReason = `asset-failed:${k}:${assetId}`;
      emit({ type: 'release', form: state.form, reason: 'pack-unusable' });
      return { ok: false, fatal: true, code: 'PET_MOTION_PACK_UNUSABLE', kind: k, id: assetId, reason: state.deadReason };
    }
    state.baseGraph = validation.ok ? mg.normalizeGraph(pruned.graph) : state.baseGraph;
    for (const key of ['poses', 'loops', 'edges', 'routes']) {
      if (!Array.isArray(state.removed[key])) state.removed[key] = [];
      for (const item of pruned.removed[key] || []) if (!state.removed[key].includes(item)) state.removed[key].push(item);
    }
    state.degraded = true;
    state.generation += 1;
    resyncEngine('asset-fallback');
    clearBufferedEvents();
    const snap = snapshot();
    return {
      ok: true, fatal: false, kind: k, id: assetId, removed: pruned.removed,
      form: state.form, poseId: snap.poseId, available: snap.available === true,
      capabilityFallback: snap.available !== true, mode: snap.mode,
    };
  }

  function statusFields() {
    const snap = engine.snapshot(state.tempo.enabled ? state.tempo.engineNow : now());
    const base = mg.motionStatusFields(snap);
    const caps = summarizeCapabilities(state.baseGraph, { legacyActions: state.legacyActions, proMap });
    const cap = caps[state.form] || null;
    return {
      ...base,
      graphId: String(state.baseGraph.id || ''),
      graphRev: String(state.baseGraph.rev || ''),
      form: state.form,
      available: snap.available === true,
      safetyPose: state.baseGraph.safetyPose,
      loopKind: state.form === 'flash' ? (loopOf(snap.poseId, snap.loopId)?.kind || '') : '',
      overlay: state.form === 'flash' && snap.available === true,
      capability: state.form === 'pro' ? 'pro-subset' : (state.form === 'flash' ? 'flash-full' : (state.form === 'whale' ? 'none' : 'other')),
      capabilityReady: Boolean(cap && cap.available),
      autoRequested: state.autoRequested === true,
      autoAllowed: state.autoAllowed === true,
      blocked: state.blocked,
      generation: state.generation,
      degraded: state.degraded === true,
      runtimeReason: state.dead ? state.deadReason : (state.blocked ? `blocked:${state.blocked}` : ''),
      dead: state.dead === true,
      removed: JSON.parse(JSON.stringify(state.removed)),
      lastInterrupt: snap.lastInterrupt ? JSON.parse(JSON.stringify(snap.lastInterrupt)) : null,
      resumable: snap.resumable ? JSON.parse(JSON.stringify(snap.resumable)) : null,
      paused: snap.paused === true,
      routeStepKind: snap.routeStepKind || '',
      edgeFrom: snap.edgeFrom || '',
      edgeTo: snap.edgeTo || '',
      // 动态时长只读摘要（rate / wallMs / holdMs / loops / 到访计数 / 是否确认；不暴露写入能力）。
      tempo: tempoStatusView(),
    };
  }

  return {
    tick,
    requestPose,
    startRoute,
    interrupt,
    resumeInterrupted,
    pause,
    resume,
    setAuto,
    setAutoAllowed,
    setContext,
    availableEdges,
    availableRoutes,
    selectEdge,
    selectRoute,
    setForm,
    setLegacyActions,
    handleAssetError,
    confirmEdgeEnded,
    confirmCyclesDone,
    tempoStatus: tempoStatusView,
    snapshot,
    statusFields,
    catalog: () => mg.graphCatalog(state.baseGraph),
    capabilities: () => summarizeCapabilities(state.baseGraph, { legacyActions: state.legacyActions, proMap }),
    supports: (kind, id, form) => supports(state.baseGraph, form === undefined ? state.form : form, kind, id, { legacyActions: state.legacyActions, proMap }),
    effectiveGraph: (form) => effectiveGraph(form === undefined ? state.form : form),
    rawGraph: () => state.baseGraph,
    state: () => ({ form: state.form, autoRequested: state.autoRequested, autoAllowed: state.autoAllowed, blocked: state.blocked, context: state.context.slice(), dead: state.dead, deadReason: state.deadReason, generation: state.generation, degraded: state.degraded }),
    // 只读诊断：最近一次发出的渲染消息（含 pose-enter/edge-start 的 tempo visit/loops/rate 与 reason；返回副本不可改内部状态）。
    lastRender: () => (state.lastRender ? JSON.parse(JSON.stringify(state.lastRender)) : null),
    isActive: () => !state.dead,
    dispose: () => { state.dead = true; state.deadReason = 'disposed'; emit({ type: 'release', reason: 'dispose' }); },
  };
}

module.exports = {
  PRO_POSE_ACTION,
  BLOCK_REASONS,
  blockReasonToInterrupt,
  normalizeContext,
  graphForForm,
  supports,
  summarizeCapabilities,
  createMotionRuntime,
};
