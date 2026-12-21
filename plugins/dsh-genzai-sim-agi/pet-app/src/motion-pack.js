/**
 * GENZAI 桌宠 · 动作图运行包装载（P72-S2 R4）
 *
 * 纯 Node（不碰 Electron/DOM/定时器/网络）：读取动作图运行包并做**运行时可用性**清洗。
 *   运行包约定（S1 spec §8.4）：<pack root>/motion-graph.json + anchors/ + loops/ + edges/；
 *   graph 里的 src 一律相对包根的 posix 路径（不含 .. / 绝对路径 / 反斜杠）。
 * 与 motion-graph.js 内核的分工：
 *   · 内核 validateGraph 只做结构/契约校验（不碰文件）；
 *   · 这里补「素材在不在」：缺 anchor / 缺 loop / 缺 edge 的条目会被剪掉（连同受影响的边/路线/能力），
 *     而不是让整包不可用；剪完仍能通过内核校验才算可用。
 *   · 安全姿势（或它的默认循环/锚点）素材缺失 = 整包不可用 → 宿主回旧路径 / pro。
 * 不手改生成物 motion-graph.js。
 */
'use strict';

const fsDefault = require('node:fs');
const pathDefault = require('node:path');
const mg = require('./motion-graph.js');

const PACK_GRAPH_FILE = 'motion-graph.json';
const SCHEME = 'pet-motion';
const MAX_ASSET_BYTES = 64 * 1024 * 1024;

/** src 是否为安全的包内相对路径（posix，2–3 段亦可；仅字母数字 . _ - /）。 */
function isSafeAssetPath(src) {
  const text = String(src == null ? '' : src);
  if (!text || text.length > 160) return false;
  if (text.startsWith('/') || text.includes('\\') || /^[A-Za-z]:/.test(text)) return false;
  const parts = text.split('/');
  if (parts.length > 4) return false;
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return false;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)) return false;
  }
  return true;
}

/** 归一化 src：支持 anchor 对象里的 image 别名；返回 '' 表示非法。 */
function assetSrcOf(anchor) {
  if (typeof anchor === 'string') return anchor;
  if (anchor && typeof anchor === 'object') {
    const raw = anchor.src !== undefined ? anchor.src : anchor.image;
    return typeof raw === 'string' ? raw : '';
  }
  return '';
}

/** 收集图里所有素材引用（顺序稳定，便于测试/白名单）。 */
function graphAssetRefs(rawGraph) {
  const g = rawGraph && typeof rawGraph === 'object' ? rawGraph : {};
  const anchors = [];
  const loops = [];
  const edges = [];
  for (const node of Array.isArray(g.nodes) ? g.nodes : []) {
    if (!node || !node.id) continue;
    anchors.push({ poseId: node.id, src: assetSrcOf(node.anchor) });
    for (const loop of Array.isArray(node.loops) ? node.loops : []) {
      if (loop && loop.id) loops.push({ poseId: node.id, loopId: loop.id, src: String(loop.src == null ? '' : loop.src) });
    }
  }
  for (const edge of Array.isArray(g.edges) ? g.edges : []) {
    if (edge && edge.id) edges.push({ edgeId: edge.id, src: String(edge.src == null ? '' : edge.src) });
  }
  return { anchors, loops, edges };
}

/** 绝对 URL：pet-motion://pack/<相对路径>（每段 encode，保留 /）。 */
function assetUrl(src, scheme = SCHEME) {
  const rel = String(src == null ? '' : src);
  if (!isSafeAssetPath(rel)) return '';
  return `${scheme}://pack/${rel.split('/').map((part) => encodeURIComponent(part)).join('/')}`;
}

/**
 * 检查素材是否在包内且像样（存在、是文件、1 <= 字节 <= 上限）。
 * @returns {{missing:{anchors:string[],loops:string[],edges:string[]}, checked:number}}
 */
function checkAssets(rawGraph, dir, options = {}) {
  const fs = options.fs || fsDefault;
  const path = options.path || pathDefault;
  const minBytes = Number.isFinite(Number(options.minBytes)) ? Math.max(0, Number(options.minBytes)) : 1;
  const maxBytes = Number.isFinite(Number(options.maxBytes)) ? Number(options.maxBytes) : MAX_ASSET_BYTES;
  const root = path.resolve(String(dir || ''));
  const missing = { anchors: [], loops: [], edges: [] };
  let checked = 0;
  const ok = (src) => {
    checked += 1;
    if (!isSafeAssetPath(src)) return false;
    const file = path.resolve(root, src);
    if (file !== root && !file.startsWith(`${root}${path.sep}`)) return false;
    try {
      const stat = fs.statSync(file);
      return stat.isFile() && stat.size >= minBytes && stat.size <= maxBytes;
    } catch {
      return false;
    }
  };
  const refs = graphAssetRefs(rawGraph);
  for (const item of refs.anchors) if (!ok(item.src)) missing.anchors.push(item.poseId);
  for (const item of refs.loops) if (!ok(item.src)) missing.loops.push(item.loopId);
  for (const item of refs.edges) if (!ok(item.src)) missing.edges.push(item.edgeId);
  return { missing, checked };
}

function cloneGraph(rawGraph) {
  return JSON.parse(JSON.stringify(rawGraph));
}

function emptyCaps() {
  return { poses: [], loops: [], edges: [], routes: [], extra: [] };
}

/** 给某形态的能力做「还剩什么」收敛；不合法就把该形态降为空能力（宿主走旧行为）。 */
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
  if (Array.isArray(cap.loops)) {
    const keptPoseSet = new Set(poses);
    loops = cap.loops.filter((id) => loopOwner.has(id) && keptPoseSet.has(loopOwner.get(id)));
  }
  const edges = (Array.isArray(cap.edges) ? cap.edges : []).filter((id) => {
    const e = edgeById.get(id);
    return Boolean(e) && poses.includes(e.from) && poses.includes(e.to);
  });
  const routes = (Array.isArray(cap.routes) ? cap.routes : []).filter((id) => routeIds.has(id));
  const next = { poses, edges, routes };
  if (loops !== undefined) next.loops = loops;
  // 每个保留下来的姿势必须在保留下来的循环里有循环；loop 声明缺省时按全部循环展开。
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
      // 没有可用循环的姿势不属于该能力子集
      return settleCapability({ ...graph, capabilities: { ...caps, [form]: { poses: poses.filter((p) => p !== pose), loops, edges, routes } } }, form, safetyPose);
    }
  }
  caps[form] = next;
  if (!poses.length) {
    caps[form] = { poses: [], loops: [], edges: [], routes: [] };
    return;
  }
  // 以「只保留当前形态」的图做校验更直接：把其它形态暂时清空不影响这些错误的定位。
  const probe = cloneGraph(graph);
  for (const key of Object.keys(probe.capabilities)) {
    if (key !== form) probe.capabilities[key] = { poses: [], loops: [], edges: [], routes: [] };
  }
  const result = mg.validateGraph(probe);
  if (!result.ok) {
    caps[form] = { poses: [], loops: [], edges: [], routes: [] };
  }
}

/**
 * 从图里剪掉不可用素材对应的条目（返回新对象，不改入参；幂等）。
 * 剪掉边/循环/姿势后，会继续做收敛：受影响路线 → 旧链别名 → 从安全姿势不可达/不能回安全姿势的姿势
 * （否则内核的 GRAPH_UNREACHABLE_* / LEGACY_ALIAS_UNKNOWN_ROUTE 会让整张图判坏）。
 * @param {object} rawGraph
 * @param {{poses?:Iterable<string>, loops?:Iterable<string>, edges?:Iterable<string>, routes?:Iterable<string>}} remove
 */
function pruneGraph(rawGraph, remove = {}) {
  const graph = cloneGraph(rawGraph && typeof rawGraph === 'object' ? rawGraph : {});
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
    // 1) 循环 → 姿势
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
    // 2) 边依赖端点
    const edges = [];
    for (const edge of Array.isArray(graph.edges) ? graph.edges : []) {
      if (!edge || typeof edge !== 'object') continue;
      if (pending.edges.has(edge.id) || !poseIds.has(edge.from) || !poseIds.has(edge.to)) { mark('edges', edge.id); changed = true; continue; }
      edges.push(edge);
    }
    graph.edges = edges;
    const edgeById = new Map(edges.map((e) => [e.id, e]));
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    // 3) 路线依赖姿势/循环/边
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
    // 3b) 旧链别名指向已删路线 → 一并清掉（否则 LEGACY_ALIAS_UNKNOWN_ROUTE）
    if (graph.legacy && typeof graph.legacy === 'object' && graph.legacy.chainAliases && typeof graph.legacy.chainAliases === 'object') {
      for (const key of Object.keys(graph.legacy.chainAliases)) {
        if (!routeIds.has(graph.legacy.chainAliases[key])) { delete graph.legacy.chainAliases[key]; changed = true; }
      }
    }
    // 4) 连通性：从安全姿势可达、且能回到安全姿势；否则剪掉（连同其边/路线，下一遍收敛）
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
    for (const node of nodes) {
      if (!fromSafety.has(node.id) || !toSafety.has(node.id)) { mark('poses', node.id); changed = true; }
    }
    if (!changed) break;
  }
  // 5) 能力裁剪（每个形态独立收敛；不合法 → 该形态空能力）
  if (graph.capabilities && typeof graph.capabilities === 'object') {
    for (const form of Object.keys(graph.capabilities)) settleCapability(graph, form, graph.safetyPose);
  }
  return { graph, removed };
}

function parseJson(text) {
  try { return { ok: true, value: JSON.parse(String(text || '')) }; } catch (error) { return { ok: false, error: String(error && error.message || error) }; }
}

/**
 * 读取并清洗一个动作图运行包。
 * @returns {{ok:true, id, rev, dir, graph, rawGraph, catalog, assets:string[], removed, degraded:boolean, safetyPose}
 *   | {ok:false, reason:string, detail?:string, errors?:Array, code:'PET_MOTION_PACK_UNAVAILABLE'}}
 */
function loadMotionPack(options = {}) {
  const fs = options.fs || fsDefault;
  const path = options.path || pathDefault;
  const fail = (reason, extra = {}) => ({ ok: false, code: 'PET_MOTION_PACK_UNAVAILABLE', reason, ...extra });
  const dir = path.resolve(String(options.dir || ''));
  if (!options.dir) return fail('pack-dir-empty');
  let stat = null;
  try { stat = fs.statSync(dir); } catch { return fail('pack-dir-missing'); }
  if (!stat.isDirectory()) return fail('pack-dir-missing');
  const graphFile = path.join(dir, PACK_GRAPH_FILE);
  let text = '';
  try { text = fs.readFileSync(graphFile, 'utf8'); } catch { return fail('missing-graph'); }
  const parsed = parseJson(text);
  if (!parsed.ok) return fail('bad-json', { detail: parsed.error });
  const rawGraph = parsed.value;
  const validation = mg.validateGraph(rawGraph);
  if (!validation.ok) return fail('bad-graph', { errors: validation.errors });
  // 重名/覆盖：素材本身是否在包里；缺的剪掉。
  const { missing, checked } = checkAssets(rawGraph, dir, options);
  const safetyPose = String((rawGraph && rawGraph.safetyPose) || mg.MOTION_DEFAULTS.safetyPose);
  const pruned = pruneGraph(rawGraph, {
    poses: missing.anchors,
    loops: missing.loops,
    edges: missing.edges,
  });
  const graph = pruned.graph;
  if (!Array.isArray(graph.nodes) || !graph.nodes.some((n) => n.id === safetyPose)) {
    return fail('safety-asset-missing', { removed: pruned.removed });
  }
  const finalCheck = mg.validateGraph(graph);
  if (!finalCheck.ok) return fail('sanitized-invalid', { errors: finalCheck.errors, removed: pruned.removed });
  const normalized = mg.normalizeGraph(graph);
  const refs = graphAssetRefs(normalized);
  const assets = Array.from(new Set([
    ...refs.anchors.map((x) => x.src), ...refs.loops.map((x) => x.src), ...refs.edges.map((x) => x.src),
  ].filter(isSafeAssetPath))).sort();
  const removed = pruned.removed;
  const degraded = removed.poses.length + removed.loops.length + removed.edges.length + removed.routes.length > 0;
  return {
    ok: true,
    id: String(normalized.id),
    rev: String(normalized.rev),
    safetyPose,
    dir,
    graph: normalized,
    rawGraph,
    catalog: mg.graphCatalog(normalized),
    assets,
    checked,
    missing,
    removed,
    degraded,
  };
}

/** 找默认运行包目录（P72-S9）：显式配置（绝对或相对 dataDir）→ dataDir/motion-graph → dataDir/packs/flash-next。旧 packs/flash 已归档，不再作为默认。 */
function resolvePackDir(options = {}) {
  const fs = options.fs || fsDefault;
  const path = options.path || pathDefault;
  const dataDir = String(options.dataDir || '');
  const explicit = String(options.explicit || '').trim();
  const candidates = [];
  if (explicit) candidates.push(path.isAbsolute(explicit) ? explicit : path.join(dataDir, explicit));
  if (dataDir) {
    candidates.push(path.join(dataDir, 'motion-graph'));
    candidates.push(path.join(dataDir, 'packs', 'flash-next'));
  }
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, PACK_GRAPH_FILE))) return dir;
    } catch { /* ignore */ }
  }
  return '';
}

module.exports = {
  PACK_GRAPH_FILE,
  SCHEME,
  MAX_ASSET_BYTES,
  isSafeAssetPath,
  assetSrcOf,
  graphAssetRefs,
  assetUrl,
  checkAssets,
  pruneGraph,
  loadMotionPack,
  resolvePackDir,
};
