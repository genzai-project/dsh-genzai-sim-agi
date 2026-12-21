/**
 * @file mobile/pet-motion.js
 * @role P72-S7 手机端统一动作图**纯逻辑**（无 DOM / 无网络 / 无 IndexedDB）：
 *       - 公开动作图素材清单校验与条目索引（role + poseId/loopId/edgeId ↔ 缓存条目）；
 *       - 按「手机实际已缓存条目」裁剪动作图（复用 S1 校验；不把没缓存的姿势/边/路线当成能播）；
 *       - 手机本地引擎（S1 ESM 内核 `./motion-graph.js`，只跑裁剪后的缓存子图；auto/点击反应/路线）；
 *       - 在线（电脑权威）vs 手机本地模式/文案；PC 姿势/小剧场/旧动作 命令可用性与所需缓存；
 *       - 减少动态/缺素材时的播放候选顺序（视频→锚点/预览静态，不假装播）。
 * @exports PET_MOTION_PUBLIC_KIND, validatePublicMotionManifest, motionEntryMaps, motionCacheKey,
 *          motionPlaybackCandidates, pruneMotionGraphForCache, buildLocalMotionEngine, localTapReaction,
 *          petSyncMode, petPresence, describeMotionState, pcMotionChoices, legacyActionChoices
 * @note 不写任何情绪/情感/记忆；不排队离线命令；不伪造电脑回执。手机本地状态只在本页内存。
 */
import {
  validateGraph, normalizeGraph, createMotionEngine, createSeededRng, graphCatalog,
} from './motion-graph.js';
import { petFormOf, resolvePetAssets } from './pet-sync.js';
// P72-S7-tempo：手机本地动态时长控制器（悬浮层 overlay-core 仍只依赖本模块的旧契约）。
export { createTempoSeed, createTempoClock, createPetTempoController, createTempoEngineBridge } from './pet-tempo.js';

export const PET_MOTION_PUBLIC_KIND = 'genzai.pet-motion-public';
export const PET_MOTION_PACK_ID = 'genzai-motion-assets';
export const PET_MOTION_MAX_FILE_BYTES = 2 * 1024 * 1024;
const ENTRY_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const VERSION_RE = /^petm-v1-[a-f0-9]{12}$/;
const ROLE_ID_FIELD = Object.freeze({ anchor: 'poseId', loop: 'loopId', edge: 'edgeId' });

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function fail(code, error) {
  return { ok: false, code, error };
}

/**
 * 校验服务端 `pet.assets.motion` 公开清单（结构/版本号/图校验/条目交叉引用）。
 * @returns {{ok:true, manifest:object}|{ok:false, code:string, error:string}}
 */
export function validatePublicMotionManifest(raw) {
  const src = asObject(raw);
  if (!src) return fail('PET_MOTION_MANIFEST', '动作图素材清单为空');
  if (src.schema !== 1 || src.kind !== PET_MOTION_PUBLIC_KIND) return fail('PET_MOTION_MANIFEST', '动作图素材清单版本不认');
  if (typeof src.version !== 'string' || !VERSION_RE.test(src.version)) return fail('PET_MOTION_MANIFEST', '动作图素材版本不对');
  if (!Array.isArray(src.entries) || !src.entries.length) return fail('PET_MOTION_MANIFEST', '动作图素材清单没有条目');
  const ids = new Set();
  const maps = { byId: new Map(), anchors: new Map(), loops: new Map(), edges: new Map() };
  for (const item of src.entries) {
    const entry = asObject(item);
    if (!entry) return fail('PET_MOTION_MANIFEST', '动作图素材条目不对');
    if (typeof entry.id !== 'string' || !ENTRY_ID_RE.test(entry.id) || ids.has(entry.id)) return fail('PET_MOTION_MANIFEST', '动作图素材条目标识不对');
    if (!['anchor', 'loop', 'edge'].includes(String(entry.role))) return fail('PET_MOTION_MANIFEST', '动作图素材角色不对');
    if (!['video/webm', 'image/png'].includes(String(entry.mime))) return fail('PET_MOTION_MANIFEST', '动作图素材类型不对');
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > PET_MOTION_MAX_FILE_BYTES) return fail('PET_MOTION_MANIFEST', '动作图素材大小不对');
    if (typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) return fail('PET_MOTION_MANIFEST', '动作图素材校验值不对');
    const field = ROLE_ID_FIELD[entry.role];
    const key = String(entry[field] || '');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(key)) return fail('PET_MOTION_MANIFEST', `动作图素材缺 ${field}`);
    ids.add(entry.id);
    maps.byId.set(entry.id, entry);
    if (entry.role === 'anchor') maps.anchors.set(key, entry);
    if (entry.role === 'loop') maps.loops.set(key, entry);
    if (entry.role === 'edge') maps.edges.set(key, entry);
  }
  const graph = asObject(src.graph);
  if (!graph) return fail('PET_MOTION_MANIFEST', '动作图素材清单缺少图');
  const check = validateGraph(graph);
  if (!check.ok) return fail('PET_MOTION_GRAPH', `动作图不合法：${String(check.errors?.[0]?.code || 'GRAPH_INVALID')}`);
  if (String(graph.id) !== String(src.graphId || '') || String(graph.rev ?? '') !== String(src.graphRev ?? '')) {
    return fail('PET_MOTION_GRAPH', '动作图版本与清单不一致');
  }
  for (const node of graph.nodes) {
    if (!maps.anchors.has(node.id)) return fail('PET_MOTION_MANIFEST', '动作图素材清单缺少姿势锚点');
    for (const loop of node.loops || []) if (!maps.loops.has(loop.id)) return fail('PET_MOTION_MANIFEST', '动作图素材清单缺少姿势循环');
  }
  for (const edge of graph.edges || []) if (!maps.edges.has(edge.id)) return fail('PET_MOTION_MANIFEST', '动作图素材清单缺少过渡边');
  for (const key of ['core', 'onDemand']) {
    if (!Array.isArray(src[key]) || src[key].some((id) => !ids.has(String(id)))) return fail('PET_MOTION_MANIFEST', `动作图素材 ${key} 列表不对`);
  }
  if (!String(src.form || '') || !graph.capabilities || !graph.capabilities[src.form]) {
    // 开放图（没写 capabilities）时按整图；正式包必须声明该形态。
    if (graph.capabilities && !graph.capabilities[src.form]) return fail('PET_MOTION_GRAPH', '动作图没有当前形态的能力');
  }
  return { ok: true, manifest: src };
}

/** 条目索引：role + poseId/loopId/edgeId → 条目（与 `src/mobile/pet-motion-assets.js` 同语义）。 */
export function motionEntryMaps(manifest) {
  const src = asObject(manifest) ?? {};
  const byId = new Map();
  const anchors = new Map();
  const loops = new Map();
  const edges = new Map();
  for (const entry of Array.isArray(src.entries) ? src.entries : []) {
    const row = asObject(entry);
    if (!row || typeof row.id !== 'string') continue;
    byId.set(row.id, row);
    if (row.role === 'anchor' && row.poseId) anchors.set(String(row.poseId), row);
    if (row.role === 'loop' && row.loopId) loops.set(String(row.loopId), row);
    if (row.role === 'edge' && row.edgeId) edges.set(String(row.edgeId), row);
  }
  return { byId, anchors, loops, edges };
}

/** 缓存键：`${packId}@${version}/${entryId}`（沿用 pet-cache.js 约定；动作图包固定 id）。 */
export function motionCacheKey(motionManifest, entryId) {
  const ver = String(motionManifest?.version || '').trim();
  const id = String(entryId || '').trim();
  if (!ver || !id) return '';
  return `${PET_MOTION_PACK_ID}@${ver}/${id}`;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyCaps() {
  return { poses: [], loops: [], edges: [], routes: [], extra: [] };
}

// 以下 prune/settle 逻辑与电脑端 S2 `motion-pack.js` 的 pruneGraph/settleCapability 同口径
// （纯逻辑移植；让手机本地只保留「缓存里真有的」姿势/循环/边/路线，内核才不会调度到缺素材的条目）。
function settleCapability(graph, form, safetyPose) {
  const caps = graph.capabilities;
  if (!caps || typeof caps !== 'object') return;
  const cap = caps[form];
  if (!cap || typeof cap !== 'object') return;
  const poseIds = new Set(graph.nodes.map((n) => n.id));
  const loopOwner = new Map();
  for (const n of graph.nodes) for (const l of n.loops) loopOwner.set(l.id, n.id);
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  const routeIds = new Set(graph.routes.map((r) => r.id));
  const poses = (Array.isArray(cap.poses) ? cap.poses : []).filter((id) => poseIds.has(id));
  let loops;
  if (Array.isArray(cap.loops)) loops = cap.loops.filter((id) => loopOwner.has(id) && poses.includes(loopOwner.get(id)));
  const edges = (Array.isArray(cap.edges) ? cap.edges : []).filter((id) => {
    const e = edgeById.get(id);
    return Boolean(e) && poses.includes(e.from) && poses.includes(e.to);
  });
  const routes = (Array.isArray(cap.routes) ? cap.routes : []).filter((id) => routeIds.has(id));
  const next = { poses, edges, routes };
  if (loops !== undefined) next.loops = loops;
  const finalLoops = loops !== undefined ? loops : graph.nodes.filter((n) => poses.includes(n.id)).flatMap((n) => n.loops.map((l) => l.id));
  const loopsByPose = new Map();
  for (const id of finalLoops) {
    const owner = loopOwner.get(id);
    if (!owner) continue;
    if (!loopsByPose.has(owner)) loopsByPose.set(owner, []);
    loopsByPose.get(owner).push(id);
  }
  for (const pose of poses) {
    if (!(loopsByPose.get(pose) || []).length) {
      cloneJson(graph);
      return settleCapability({ ...graph, capabilities: { ...caps, [form]: { poses: poses.filter((p) => p !== pose), loops, edges, routes } } }, form, safetyPose);
    }
  }
  caps[form] = next;
  if (!poses.length) {
    caps[form] = { poses: [], loops: [], edges: [], routes: [] };
    return;
  }
  const probe = cloneJson(graph);
  for (const key of Object.keys(probe.capabilities)) {
    if (key !== form) probe.capabilities[key] = { poses: [], loops: [], edges: [], routes: [] };
  }
  if (!validateGraph(probe).ok) caps[form] = { poses: [], loops: [], edges: [], routes: [] };
}

function pruneGraph(rawGraph, remove = {}) {
  const graph = cloneJson(asObject(rawGraph) ?? {});
  const pending = {
    poses: new Set(remove.poses || []), loops: new Set(remove.loops || []),
    edges: new Set(remove.edges || []), routes: new Set(remove.routes || []),
  };
  const removed = { poses: [], loops: [], edges: [], routes: [], capabilities: [] };
  const mark = (kind, id) => {
    const value = String(id);
    if (!pending[kind].has(value)) pending[kind].add(value);
    if (!removed[kind].includes(value)) removed[kind].push(value);
  };
  for (const kind of Object.keys(pending)) for (const id of pending[kind]) if (!removed[kind].includes(String(id))) removed[kind].push(String(id));
  for (let pass = 0; pass < 16; pass += 1) {
    let changed = false;
    const nodes = [];
    for (const node of Array.isArray(graph.nodes) ? graph.nodes : []) {
      if (!node || typeof node !== 'object') continue;
      if (pending.poses.has(node.id)) { mark('poses', node.id); changed = true; continue; }
      const loops = (Array.isArray(node.loops) ? node.loops : []).filter((loop) => {
        if (loop && pending.loops.has(loop.id)) { mark('loops', loop.id); changed = true; return false; }
        return true;
      });
      if (!loops.length) { mark('poses', node.id); changed = true; continue; }
      node.loops = loops;
      if (node.defaultLoop && !loops.some((l) => l.id === node.defaultLoop)) node.defaultLoop = loops[0].id;
      nodes.push(node);
    }
    graph.nodes = nodes;
    const poseIds = new Set(nodes.map((n) => n.id));
    const edges = [];
    for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
      if (!edge || typeof edge !== 'object') continue;
      if (pending.edges.has(edge.id) || !poseIds.has(edge.from) || !poseIds.has(edge.to)) { mark('edges', edge.id); changed = true; continue; }
      edges.push(edge);
    }
    graph.edges = edges;
    const edgeById = new Map(edges.map((e) => [e.id, e]));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const routes = [];
    for (const route of Array.isArray(graph.routes) ? graph.routes : []) {
      if (!route || typeof route !== 'object') continue;
      if (pending.routes.has(route.id)) { mark('routes', route.id); changed = true; continue; }
      let ok = Array.isArray(route.steps) && route.steps.length > 0;
      if (ok) for (const step of route.steps) {
        if (!step || typeof step !== 'object') { ok = false; break; }
        if (step.kind === 'pose') {
          const node = nodeById.get(step.pose);
          if (!node) { ok = false; break; }
          if (step.loop && !node.loops.some((l) => l.id === step.loop)) { ok = false; break; }
        } else if (step.kind === 'edge') {
          if (!edgeById.has(step.edge)) { ok = false; break; }
        } else { ok = false; break; }
      }
      if (!ok) { mark('routes', route.id); changed = true; continue; }
      routes.push(route);
    }
    graph.routes = routes;
    const routeIds = new Set(routes.map((r) => r.id));
    if (graph.legacy && typeof graph.legacy === 'object' && graph.legacy.chainAliases && typeof graph.legacy.chainAliases === 'object') {
      for (const key of Object.keys(graph.legacy.chainAliases)) {
        if (!routeIds.has(graph.legacy.chainAliases[key])) { delete graph.legacy.chainAliases[key]; changed = true; }
      }
    }
    const safety = graph.safetyPose;
    if (!nodeById.has(safety)) break;
    const out = new Map(nodes.map((n) => [n.id, []]));
    const inn = new Map(nodes.map((n) => [n.id, []]));
    for (const e of edges) { out.get(e.from).push(e.to); inn.get(e.to).push(e.from); }
    const walk = (start, adj) => {
      const seen = new Set([start]);
      const queue = [start];
      while (queue.length) {
        const cur = queue.shift();
        for (const nxt of adj.get(cur) || []) if (!seen.has(nxt)) { seen.add(nxt); queue.push(nxt); }
      }
      return seen;
    };
    const fromSafety = walk(safety, out);
    const toSafety = walk(safety, inn);
    for (const node of nodes) if (!fromSafety.has(node.id) || !toSafety.has(node.id)) { mark('poses', node.id); changed = true; }
    if (!changed) break;
  }
  if (graph.capabilities && typeof graph.capabilities === 'object') {
    for (const form of Object.keys(graph.capabilities)) settleCapability(graph, form, graph.safetyPose);
  }
  return { graph, removed };
}

/**
 * 按手机实际可用的缓存条目裁剪动作图（缺锚点/循环/边的姿势/边/路线被剪掉，能力子集重新收敛）。
 * @param {object} graph 公开动作图
 * @param {object} manifest 公开动作图素材清单
 * @param {(entry:object)=>boolean} hasEntry 该条目是否已缓存且校验通过
 * @returns {{ok:true, graph:object, removed:object, missing:object, availablePoses:string[], availableRoutes:string[], availableEdges:string[]}
 *   | {ok:false, code:string, error:string, removed?:object, missing?:object}}
 */
export function pruneMotionGraphForCache(graph, manifest, hasEntry) {
  const raw = asObject(graph);
  if (!raw) return fail('PET_MOTION_GRAPH', '没有动作图');
  const check = validateGraph(raw);
  if (!check.ok) return fail('PET_MOTION_GRAPH', '动作图不合法');
  const maps = motionEntryMaps(manifest);
  const usable = typeof hasEntry === 'function' ? hasEntry : () => false;
  const missing = { poses: [], loops: [], edges: [] };
  for (const node of raw.nodes) {
    const anchor = maps.anchors.get(node.id);
    if (!anchor || !usable(anchor)) missing.poses.push(node.id);
    for (const loop of node.loops) {
      const entry = maps.loops.get(loop.id);
      if (!entry || !usable(entry)) missing.loops.push(loop.id);
    }
  }
  for (const edge of raw.edges) {
    const entry = maps.edges.get(edge.id);
    if (!entry || !usable(entry)) missing.edges.push(edge.id);
  }
  const pruned = pruneGraph(raw, { poses: missing.poses, loops: missing.loops, edges: missing.edges });
  if (!pruned.graph.nodes.some((node) => node.id === raw.safetyPose)) {
    return { ok: false, code: 'PET_LOCAL_NO_SAFETY', error: '手机上还没有缓存安全姿势的素材', removed: pruned.removed, missing };
  }
  const finalCheck = validateGraph(pruned.graph);
  if (!finalCheck.ok) return { ok: false, code: 'PET_LOCAL_GRAPH_INVALID', error: '缓存子图不合法', removed: pruned.removed, missing };
  const normalized = normalizeGraph(pruned.graph);
  const caps = asObject(normalized.capabilities) ?? {};
  const form = String(manifest?.form || '');
  const cap = asObject(caps[form]) || Object.values(caps).find((item) => Array.isArray(item?.poses) && item.poses.length) || emptyCaps();
  return {
    ok: true,
    graph: normalized,
    removed: pruned.removed,
    missing,
    availablePoses: Array.isArray(cap.poses) ? cap.poses.slice() : [],
    availableEdges: Array.isArray(cap.edges) ? cap.edges.slice() : [],
    availableRoutes: Array.isArray(cap.routes) ? cap.routes.slice() : [],
  };
}

/**
 * 建立手机本地动作图引擎（只跑裁剪后的缓存子图；自动活动受 auto 控制；不联网/不写任何状态）。
 * @param {{manifest:object, hasEntry:(entry:object)=>boolean, now?:Function, rng?:Function, auto?:boolean, seed?:number, form?:string}} options
 */
export function buildLocalMotionEngine(options = {}) {
  const manifest = asObject(options.manifest);
  if (!manifest) return fail('PET_MOTION_MANIFEST', '手机上还没有动作图素材');
  const pruned = pruneMotionGraphForCache(manifest.graph, manifest, options.hasEntry);
  if (!pruned.ok) return pruned;
  const form = String(options.form || manifest.form || '').trim();
  if (!form) return fail('PET_MOTION_GRAPH', '动作图形态未知');
  const caps = asObject(pruned.graph.capabilities);
  if (caps && (!caps[form] || !Array.isArray(caps[form].poses) || caps[form].poses.length === 0)) {
    return { ok: false, code: 'PET_LOCAL_NO_CAPABILITY', error: '缓存里的素材凑不出一个可用的动作图形态' };
  }
  let engine = null;
  try {
    engine = createMotionEngine({
      graph: pruned.graph,
      form,
      ...(typeof options.now === 'function' ? { now: options.now } : {}),
      rng: typeof options.rng === 'function' ? options.rng : createSeededRng(Number.isFinite(Number(options.seed)) ? Number(options.seed) : 20261217),
      auto: options.auto !== false,
    });
  } catch (error) {
    return fail(String(error?.code || 'PET_LOCAL_ENGINE'), String(error?.message || '手机本地动作图启动不了'));
  }
  let catalog = null;
  try { catalog = graphCatalog(pruned.graph); } catch { catalog = null; }
  return { ok: true, engine, graph: pruned.graph, form, removed: pruned.removed, missing: pruned.missing, catalog,
    availablePoses: pruned.availablePoses, availableEdges: pruned.availableEdges, availableRoutes: pruned.availableRoutes };
}

/**
 * 手机本地点她的反应（纯本地；绝不发网络请求/不排队给电脑）：
 *   优先带 `touch` 标签的可用路线 → `pat-thanks` 路线 → `pose:pat`；都没有则 `{ok:false}` 由 UI 老实说「手机上没有这个素材」。
 */
export function localTapReaction(engine, { now, tag = 'touch' } = {}) {
  if (!engine || typeof engine.availableRoutes !== 'function') return { ok: false, code: 'PET_LOCAL_NO_ENGINE' };
  const opts = Number.isFinite(Number(now)) ? { now: Number(now) } : {};
  let picked = null;
  try {
    const routes = engine.availableRoutes(opts) || [];
    picked = routes.find((route) => Array.isArray(route.tags) && route.tags.includes(tag))
      || routes.find((route) => route.id === 'pat-thanks')
      || null;
  } catch { picked = null; }
  if (picked) {
    try {
      const res = engine.startRoute(picked.id, { ...opts, entry: 'cut', force: true, reason: 'touch' });
      if (res && res.ok === true) return { ok: true, kind: 'route', id: picked.id, label: String(picked.label || picked.id) };
    } catch { /* 走 pose 兜底 */ }
  }
  try {
    const res = engine.requestPose('pat', { ...opts, force: true, reason: 'touch' });
    if (res && res.ok === true) return { ok: true, kind: 'pose', id: 'pat', already: res.already === true };
  } catch { /* ignore */ }
  return { ok: false, code: 'PET_LOCAL_NO_TOUCH' };
}

/**
 * 当前是「电脑权威在线」还是「手机本地」。
 * 只有 已连上 + 电脑说桌宠在跑 + 近期有上报（responsive）才算电脑在线；其余一律手机本地（标清来源）。
 */
export function petSyncMode({ connection = '', snapshot = null } = {}) {
  return connection === 'online' && snapshot && snapshot.online === true && snapshot.responsive === true ? 'pc' : 'local';
}

/** 在线/手机本地/离线/连接中的展示口径（不假装实时）。 */
export function petPresence({ connection = '', snapshot = null, lastAt = 0 } = {}) {
  const mode = petSyncMode({ connection, snapshot });
  const at = Number(lastAt) > 0 ? Number(lastAt) : 0;
  if (mode === 'pc') {
    return { kind: 'online', mode: 'pc', local: false, canCommand: true, dot: 'is-ok', label: '电脑在线', detail: '和电脑上的 ta 是同一个 ta' };
  }
  if (connection === 'online' && snapshot) {
    if (snapshot.online === true) {
      return { kind: 'stale', mode: 'local', local: true, canCommand: false, dot: 'is-warn', label: '手机本地', detail: '电脑上的 ta 还没回神，先用手机里存的样子' };
    }
    return { kind: 'away', mode: 'local', local: true, canCommand: false, dot: 'is-warn', label: '手机本地', detail: 'ta 不在电脑前，手机用存好的素材自己动' };
  }
  if (connection === 'online') {
    return { kind: 'loading', mode: 'local', local: true, canCommand: false, dot: 'is-warn', label: '手机本地', detail: '正在等电脑回话，先看手机里存的样子' };
  }
  if (connection === 'offline' || connection === 'unverified') {
    return { kind: 'offline', mode: 'local', local: true, canCommand: false, dot: 'is-bad', label: '手机本地', detail: '电脑没开，手机用存好的素材自己动' };
  }
  return { kind: 'connecting', mode: 'local', local: true, canCommand: false, dot: 'is-muted', label: '手机本地', detail: '正在连电脑，先看手机里存的样子' };
}

function labelMapOf(list, fallback) {
  const map = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const row = asObject(item);
    if (row && row.id) map.set(String(row.id), String(row.label || fallback || row.id));
  }
  return map;
}

/**
 * 「她现在在做什么」中文（只读；电脑在线用电脑状态，手机本地用本地引擎状态并标「手机本地」）。
 * @param {{motion?:object, graph?:object, local?:boolean}} args motion = 电脑 `snapshot.motion` 或本地引擎 `statusFields`
 */
export function describeMotionState({ motion = null, graph = null, local = false } = {}) {
  const src = asObject(motion);
  if (!src || (src.available !== true && src.mode === 'unavailable' && !src.poseId)) return { ok: false, doing: '' };
  const poseLabels = labelMapOf(graph?.nodes, '');
  const edgeLabels = labelMapOf(graph?.edges, '');
  const routeLabels = labelMapOf(graph?.routes, '');
  for (const pose of src.catalog?.poses || []) if (!poseLabels.has(pose.id)) poseLabels.set(pose.id, String(pose.label || pose.id));
  for (const edge of src.catalog?.edges || []) if (!edgeLabels.has(edge.id)) edgeLabels.set(edge.id, String(edge.label || edge.id));
  for (const route of src.catalog?.routes || []) if (!routeLabels.has(route.id)) routeLabels.set(route.id, String(route.label || route.id));
  const who = local ? '手机本地' : '电脑上';
  const poseId = String(src.poseId || '');
  const routeId = String(src.routeId || '');
  const edgeId = String(src.edgeId || '');
  const poseLabel = poseLabels.get(poseId) || '';
  const routeLabel = routeLabels.get(routeId) || '';
  const edgeLabel = edgeLabels.get(edgeId) || '';
  let doing = '';
  if (routeId) doing = `${who}正在演「${routeLabel || '小剧场'}」`;
  else if (src.mode === 'edge' && edgeId) {
    const to = src.edgeTo ? (poseLabels.get(String(src.edgeTo)) || '') : '';
    doing = `${who}正要${to ? `去「${to}」` : `过渡${edgeLabel ? `：${edgeLabel}` : ''}`}`;
  } else if (poseId) doing = `${who}：${poseLabel || '在待着'}`;
  return {
    ok: Boolean(doing), doing,
    poseId, poseLabel: poseLabel || poseId,
    loopId: String(src.loopId || ''),
    edgeId, edgeLabel: edgeLabel || edgeId,
    routeId, routeLabel: routeLabel || routeId,
    graphRev: String(src.graphRev || ''),
    mode: String(src.mode || ''),
    auto: src.auto === true,
    paused: src.paused === true,
  };
}

function needsForPose(poseId, graph, maps) {
  const out = [];
  const node = (graph?.nodes || []).find((item) => item.id === poseId);
  const anchor = maps.anchors.get(poseId); if (anchor) out.push(anchor);
  if (node) {
    const loopId = node.defaultLoop || (node.loops && node.loops[0] && node.loops[0].id);
    const loop = loopId ? maps.loops.get(loopId) : null; if (loop) out.push(loop);
  }
  return out;
}

function needsForEdge(edgeId, maps) {
  const edge = maps.edges.get(edgeId);
  return edge ? [edge] : [];
}

function needsForRoute(route, graph, maps) {
  const out = [];
  const nodes = new Map((graph?.nodes || []).map((node) => [node.id, node]));
  for (const step of Array.isArray(route?.steps) ? route.steps : []) {
    if (step.kind === 'edge') { out.push(...needsForEdge(step.edge, maps)); continue; }
    const node = nodes.get(step.pose);
    const anchor = maps.anchors.get(step.pose); if (anchor) out.push(anchor);
    const loopId = step.loop || node?.defaultLoop || (node?.loops && node.loops[0] && node.loops[0].id);
    const loop = loopId ? maps.loops.get(loopId) : null; if (loop) out.push(loop);
  }
  return out;
}

function uniqueById(entries) {
  const seen = new Set();
  const out = [];
  for (const entry of entries) {
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/**
 * 电脑在线时的「想让她…」命令清单（姿势 + 小剧场）：
 *   - PC 侧能力来自 `snapshot.motion.catalog.capabilities`（当前形态没有时退到 flash：S2 会为 flash 能力自动换形）；
 *   - 手机侧要求动作图素材包里有对应的锚点/循环/边（没有 → 置灰 + reason）；有但未缓存 → 可点（联网会先按需下载再发命令）。
 * @returns {{poses:Array, routes:Array, form:string, hasPack:boolean, packReady:boolean}}
 */
export function pcMotionChoices(motion, motionManifest, cachedIds) {
  const src = asObject(motion) ?? {};
  const catalog = asObject(src.catalog);
  const manifest = asObject(motionManifest);
  const graph = asObject(manifest?.graph) ?? asObject(catalog ? { nodes: [], edges: [], routes: [] } : null);
  const hasPack = Boolean(manifest && Array.isArray(manifest.entries));
  const maps = motionEntryMaps(manifest || { entries: [] });
  const cached = cachedIds instanceof Set ? cachedIds : new Set(Array.isArray(cachedIds) ? cachedIds : []);
  const formNow = String(src.form || '').slice(0, 16);
  const caps = asObject(catalog?.capabilities) ?? {};
  let form = formNow;
  if (!caps[form] || !Array.isArray(caps[form].poses) || !caps[form].poses.length) {
    if (caps.flash && Array.isArray(caps.flash.poses) && caps.flash.poses.length) form = 'flash';
  }
  const cap = asObject(caps[form]) ?? null;
  const poseSet = new Set(Array.isArray(cap?.poses) ? cap.poses : []);
  const routeSet = new Set(Array.isArray(cap?.routes) ? cap.routes : []);
  const poses = [];
  for (const pose of Array.isArray(catalog?.poses) ? catalog.poses : []) {
    if (!poseSet.has(pose.id)) continue;
    const needs = uniqueById(needsForPose(pose.id, manifest?.graph || graph, maps));
    const inPack = needs.length > 0 && needs.every((entry) => entry);
    const cachedAll = inPack && needs.every((entry) => cached.has(entry.id));
    poses.push({
      kind: 'pose', id: pose.id, label: String(pose.label || pose.id), motion: `pose:${pose.id}`,
      available: Boolean(src.available) && hasPack && inPack, cached: cachedAll,
      reason: !src.available ? '电脑上的动作图还没启用' : !hasPack ? '手机上还没有动作图素材包' : !inPack ? '手机素材包里没有这个姿势' : '',
      needs: needs.map((entry) => entry.id),
    });
  }
  const routes = [];
  for (const route of Array.isArray(catalog?.routes) ? catalog.routes : []) {
    if (!routeSet.has(route.id)) continue;
    const fullRoute = (graph?.routes || []).find((item) => item.id === route.id) || route;
    const needs = uniqueById(needsForRoute(fullRoute, manifest?.graph || graph, maps));
    const inPack = needs.length > 0 && needs.every((entry) => entry);
    const cachedAll = inPack && needs.every((entry) => cached.has(entry.id));
    routes.push({
      kind: 'route', id: route.id, label: String(route.label || route.id), motion: `route:${route.id}`,
      available: Boolean(src.available) && hasPack && inPack, cached: cachedAll,
      reason: !src.available ? '电脑上的动作图还没启用' : !hasPack ? '手机上还没有动作图素材包' : !inPack ? '手机素材包里没有这条小剧场' : '',
      needs: needs.map((entry) => entry.id),
    });
  }
  return { poses, routes, form, hasPack, packReady: Boolean(src.available) && hasPack, routesInPack: routes.filter((item) => item.available).length };
}

/**
 * 旧宿主（没有动作图）时，电脑下发的 `commands.actions` → 当前形态素材映射（旧 S11 口径；缺素材 available:false）。
 * @returns {Array<{id:string,label:string,motion:string,assetId:string,available:boolean,cached:boolean}>}
 */
export function legacyActionChoices(snapshot, legacyManifest, cachedIds, { limit = 12 } = {}) {
  const src = asObject(snapshot) ?? {};
  const manifest = asObject(legacyManifest);
  const form = petFormOf(src);
  const formDoc = asObject(manifest?.forms?.[form]);
  const entries = new Map((Array.isArray(manifest?.entries) ? manifest.entries : []).map((entry) => [entry.id, entry]));
  const cached = cachedIds instanceof Set ? cachedIds : new Set(Array.isArray(cachedIds) ? cachedIds : []);
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(src.commands?.actions) ? src.commands.actions : []) {
    const id = String(raw || '');
    if (!id || seen.has(id)) continue;
    if (/^(idle|pat|click|wave|sleep|talk|walk|celebrate|happy|shy|hold|work)$/.test(id) === false) continue;
    const assetId = String(formDoc?.actions?.[id] || '');
    const entry = assetId ? entries.get(assetId) : null;
    if (!entry) continue;
    seen.add(id);
    out.push({ id, label: String(entry.label || id), motion: id, assetId, available: true, cached: cached.has(assetId) });
    if (out.length >= limit) break;
  }
  return out;
}

/** 缺素材/坏缓存时的备选：退回当前形态预览图（pro/flash）或占位（不知形态 → 空）。 */
export function formPreviewEntryId(legacyManifest, form) {
  const doc = asObject(legacyManifest?.forms?.[form]);
  if (!doc) return '';
  if (doc.preview) return String(doc.preview);
  if (form === 'whale' && doc.default) return String(doc.default);
  return String(doc.default || '');
}

/**
 * 动作图一帧该按什么顺序取素材（纯函数；不读缓存/不联网）：
 *   - 减少动态：锚点静态（再退旧帧包预览图）；绝不播视频；
 *   - 边：边成片（不循环）→ 目标锚点 → 出发锚点 → 旧帧包预览；
 *   - 姿势：当前/默认循环成片/图 → 该姿势锚点 → 旧帧包预览。
 * 返回候选数组；播放器逐个尝试（缓存→按需下载），全失败才显示占位并说明，不假装播。
 * @returns {Array<{source:'motion'|'legacy', entryId:string, loop:boolean, reduced:boolean}>}
 */
export function motionPlaybackCandidates(state, manifest, { reducedMotion = false, legacyManifest = null, legacyForm = '' } = {}) {
  const src = asObject(state) ?? {};
  const motionManifest = asObject(manifest);
  const maps = motionEntryMaps(motionManifest || { entries: [] });
  const graph = asObject(motionManifest?.graph);
  const form = String(src.form || motionManifest?.form || legacyForm || '');
  const out = [];
  const add = (source, entry, loop) => {
    if (!entry || !entry.id) return;
    if (out.some((item) => item.source === source && item.entryId === entry.id)) return;
    out.push({ source, entryId: entry.id, loop: loop === true, reduced: reducedMotion === true });
  };
  const previewId = legacyManifest ? formPreviewEntryId(legacyManifest, form) : '';
  const addPreview = () => { if (previewId) add('legacy', { id: previewId }, false); };
  const poseId = String(src.poseId || '');
  const node = (graph?.nodes || []).find((item) => item.id === poseId) || null;
  const anchor = poseId ? maps.anchors.get(poseId) : null;
  if (reducedMotion) {
    add('motion', anchor, false);
    addPreview();
    return out;
  }
  if (src.mode === 'edge' && src.edgeId) {
    const edge = maps.edges.get(String(src.edgeId));
    add('motion', edge, false);
    add('motion', maps.anchors.get(String(src.edgeTo || '')), false);
    add('motion', anchor, false);
    addPreview();
    return out;
  }
  const loopId = String(src.loopId || node?.defaultLoop || (node?.loops && node.loops[0]?.id) || '');
  const loopEntry = loopId ? maps.loops.get(loopId) : null;
  add('motion', loopEntry, true);
  add('motion', anchor, false);
  addPreview();
  return out;
}

export default {
  PET_MOTION_PUBLIC_KIND, PET_MOTION_PACK_ID, PET_MOTION_MAX_FILE_BYTES,
  validatePublicMotionManifest, motionEntryMaps, motionCacheKey, motionPlaybackCandidates,
  pruneMotionGraphForCache, buildLocalMotionEngine, localTapReaction, petSyncMode, petPresence,
  describeMotionState, pcMotionChoices, legacyActionChoices, formPreviewEntryId,
};
