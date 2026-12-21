// GENERATED FILE — do not edit. Source: plugins/dsh-genzai-sim-agi/pet-app/src/motion-graph.source.mjs; build: node plugins/dsh-genzai-sim-agi/scripts/build-motion-graph.mjs
/**
 * GENZAI 桌宠 · 统一动作图内核（P72-S1，R2）
 *
 * 单一真源：本文件是 ESM 源（*.source.mjs），由
 *   plugins/dsh-genzai-sim-agi/scripts/build-motion-graph.mjs
 * 生成两份等价产物（不要手改产物）：
 *   · pet-app/src/motion-graph.js   —— CJS，电脑主进程 require() 用
 *   · mobile/motion-graph.js        —— ESM，手机浏览器 import 用
 *
 * 纯逻辑：不 require/import 任何模块，不读系统时间（Date.now 等）、不读随机数（Math.random 只在
 * 调用方没注入 rng 时作为默认实现）、不碰 DOM/Electron/网络/fs。时钟 now 与 rng 都从 options /
 * 每次调用的参数注入，方便确定性测试与回放。
 *
 * 术语（与 _work/P72/s1/spec.md 对应）：
 *   pose 姿势节点 = 完整关键图（anchor）+ 姿势循环（loops，至少一个）；
 *   edge 有向过渡边 = from → to 的专属首尾帧过渡成片（src/durationMs），带条件/权重/冷却/优先级/打断窗；
 *   route 命名路线（小剧场） = 在图上交替写死的 pose 停顿步与 edge 过渡步；全部引用已存在素材；
 *   capability 能力声明 = 每个形态（flash/pro/…）能播哪些 pose/loop/edge/route；
 *   legacy 旧调用兼容 = 旧 `chain:<id>` → 命名路线别名，或明确的「旧行为不支持」说明。
 */

export const MOTION_GRAPH_SCHEMA = 1;
export const MOTION_GRAPH_KIND = 'genzai.pet-motion-graph';

/** 与旧 chain-core 的硬打断原因同一口径（再加 pet-app 互锁里的 user-drag/menu-open/hidden）。 */
export const HARD_INTERRUPT_REASONS = Object.freeze([
  'user-drag', 'menu-open', 'fullscreen', 'lock-screen', 'focus-mode', 'form-change',
  'task-cancel', 'timeout', 'flash-unavailable', 'error', 'whale', 'quiet', 'hidden', 'override',
]);

export const MOTION_DEFAULTS = Object.freeze({
  selection: Object.freeze({ autoAfterMs: 800, avoidRepeat: true }),
  node: Object.freeze({ direction: 'front', interruptible: true, minDwellMs: 0 }),
  loop: Object.freeze({ kind: 'cycle' }),
  edge: Object.freeze({ weight: 1, priority: 0, cooldownMs: 0, interruptible: true, interruptAfterMs: 0 }),
  route: Object.freeze({ repeat: 1, timeoutMs: 0, weight: 1, priority: 0, cooldownMs: 0, interruptible: true }),
});

const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const FORM_RE = /^[a-z][a-z0-9-]{0,15}$/;
const GRAPH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DIRECTIONS = Object.freeze(['front', 'three-quarter', 'side', 'back', 'other']);
const LOOP_KINDS = Object.freeze(['static', 'cycle']);
const NODE_ROLES = Object.freeze(['core', 'ext', 'safety']);
const WHEN_KEYS = Object.freeze(['contextAll', 'contextNone', 'minIdleMs', 'maxIdleMs', 'minLoops']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isFiniteNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function isNonNegNum(value) {
  return isFiniteNum(value) && value >= 0;
}
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}
function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const tag = item.trim();
    if (tag && !out.includes(tag)) out.push(tag);
  }
  return out;
}
function cloneWhen(when) {
  if (!when || typeof when !== 'object') return null;
  const out = {};
  if (Array.isArray(when.contextAll)) out.contextAll = when.contextAll.slice();
  if (Array.isArray(when.contextNone)) out.contextNone = when.contextNone.slice();
  if (when.minIdleMs !== undefined) out.minIdleMs = when.minIdleMs;
  if (when.maxIdleMs !== undefined) out.maxIdleMs = when.maxIdleMs;
  if (when.minLoops !== undefined) out.minLoops = when.minLoops;
  return out;
}
function normalizeAnchor(anchor) {
  if (typeof anchor === 'string') return { src: anchor };
  if (!isObject(anchor)) return { src: '' };
  const out = { src: typeof anchor.src === 'string' ? anchor.src : (typeof anchor.image === 'string' ? anchor.image : '') };
  for (const key of ['width', 'height']) {
    if (isFiniteNum(anchor[key]) && anchor[key] > 0) out[key] = anchor[key];
  }
  for (const key of ['feetX', 'feetY']) {
    if (isFiniteNum(anchor[key]) && anchor[key] >= 0 && anchor[key] <= 1) out[key] = anchor[key];
  }
  if (typeof anchor.sha256 === 'string' && /^[0-9a-f]{64}$/.test(anchor.sha256)) out.sha256 = anchor.sha256;
  return out;
}

// ───────────────────────────── 校验 ─────────────────────────────

function validateWhen(when, path, err) {
  if (when === undefined || when === null) return;
  if (!isObject(when)) {
    err('WHEN_INVALID', path, 'when 必须是对象');
    return;
  }
  for (const key of Object.keys(when)) {
    if (!WHEN_KEYS.includes(key)) {
      err('WHEN_KEY_UNKNOWN', `${path}.${key}`, `when 不认识字段 ${key}`, `可用字段：${WHEN_KEYS.join('/')}`);
    }
  }
  for (const key of ['contextAll', 'contextNone']) {
    if (when[key] !== undefined) {
      if (!Array.isArray(when[key]) || when[key].some((item) => !isNonEmptyString(item))) {
        err('WHEN_INVALID', `${path}.${key}`, `${key} 必须是非空字符串数组`);
      }
    }
  }
  for (const key of ['minIdleMs', 'maxIdleMs']) {
    if (when[key] !== undefined && !isNonNegNum(when[key])) {
      err('WHEN_INVALID', `${path}.${key}`, `${key} 必须是 ≥0 的有限数字`);
    }
  }
  if (when.minLoops !== undefined && !(Number.isInteger(when.minLoops) && when.minLoops >= 0)) {
    err('WHEN_INVALID', `${path}.minLoops`, 'minLoops 必须是 ≥0 的整数');
  }
  if (isNonNegNum(when.minIdleMs) && isNonNegNum(when.maxIdleMs) && when.minIdleMs > when.maxIdleMs) {
    err('WHEN_RANGE', path, 'minIdleMs 不能大于 maxIdleMs');
  }
}

function validateAnchor(anchor, path, err) {
  if (typeof anchor === 'string') {
    if (!isNonEmptyString(anchor)) err('NODE_ANCHOR_MISSING', path, 'anchor 必须是非空素材路径');
    return;
  }
  if (!isObject(anchor)) {
    err('NODE_ANCHOR_MISSING', path, 'anchor 必须是素材路径字符串或 {src,width,height,feetX,feetY} 对象');
    return;
  }
  const src = typeof anchor.src === 'string' ? anchor.src : (typeof anchor.image === 'string' ? anchor.image : '');
  if (!isNonEmptyString(src)) err('NODE_ANCHOR_MISSING', `${path}.src`, 'anchor.src 必须是非空素材路径');
  for (const key of ['width', 'height']) {
    if (anchor[key] !== undefined && !(isFiniteNum(anchor[key]) && anchor[key] > 0)) {
      err('NODE_ANCHOR_INVALID', `${path}.${key}`, `${key} 必须是 >0 的有限数字`);
    }
  }
  for (const key of ['feetX', 'feetY']) {
    if (anchor[key] !== undefined && !(isFiniteNum(anchor[key]) && anchor[key] >= 0 && anchor[key] <= 1)) {
      err('NODE_ANCHOR_INVALID', `${path}.${key}`, `${key} 必须是 0–1 的归一化坐标`);
    }
  }
  if (anchor.sha256 !== undefined && !(typeof anchor.sha256 === 'string' && /^[0-9a-f]{64}$/.test(anchor.sha256))) {
    err('NODE_ANCHOR_INVALID', `${path}.sha256`, 'sha256 必须是 64 位小写十六进制');
  }
}

/**
 * 校验动作图。不抛异常；返回 { ok, errors:[{code,path,message,hint?}], warnings:[] }。
 * 每条错误都能定位到 JSON 路径（如 edges[3].to / routes[0].steps[2].edge）。
 */
export function validateGraph(raw) {
  const errors = [];
  const warnings = [];
  const err = (code, path, message, hint) => {
    const item = { code, path: String(path || ''), message: String(message || code) };
    if (hint) item.hint = String(hint);
    errors.push(item);
  };
  if (!isObject(raw)) {
    err('GRAPH_NOT_OBJECT', '', '动作图必须是对象');
    return { ok: false, errors, warnings };
  }
  if (raw.schema !== MOTION_GRAPH_SCHEMA) err('GRAPH_SCHEMA', 'schema', `schema 必须是 ${MOTION_GRAPH_SCHEMA}`);
  if (raw.kind !== undefined && raw.kind !== MOTION_GRAPH_KIND) err('GRAPH_KIND', 'kind', `kind 必须是 ${MOTION_GRAPH_KIND}`);
  if (typeof raw.id !== 'string' || !GRAPH_ID_RE.test(raw.id)) {
    err('GRAPH_ID_INVALID', 'id', 'id 必须是 1–64 位字母/数字/._-（字母或数字开头）');
  }
  const rev = raw.rev === undefined ? 'r1' : raw.rev;
  if (!((typeof rev === 'string' && rev.length > 0 && rev.length <= 64) || isFiniteNum(rev))) {
    err('GRAPH_REV_INVALID', 'rev', 'rev 必须是非空字符串（≤64）或有限数字');
  }

  // ── nodes ──
  const nodeInfo = new Map(); // id → { index, id, loops: Map(id→loop), loopIds:Set, defaultLoop, interruptible }
  const loopOwner = new Map();
  if (!Array.isArray(raw.nodes) || raw.nodes.length === 0) {
    err('GRAPH_NODES_EMPTY', 'nodes', 'nodes 必须是非空数组（至少包含安全姿势 idle）');
  }
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  for (let i = 0; i < rawNodes.length; i += 1) {
    const node = rawNodes[i];
    const base = `nodes[${i}]`;
    if (!isObject(node)) { err('NODE_NOT_OBJECT', base, '姿势节点必须是对象'); continue; }
    const id = node.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      err('NODE_ID_INVALID', `${base}.id`, `姿势 id 非法：${String(id === undefined ? '（空）' : id)}`, '小写字母开头，a-z0-9-，≤32 位');
    } else if (nodeInfo.has(id)) {
      err('NODE_ID_DUPLICATE', `${base}.id`, `姿势 id 重复：${id}`);
    }
    validateAnchor(node.anchor, `${base}.anchor`, err);
    if (node.direction !== undefined && !DIRECTIONS.includes(node.direction)) {
      err('NODE_DIRECTION_INVALID', `${base}.direction`, `direction 必须是 ${DIRECTIONS.join('/')}`);
    }
    if (node.role !== undefined && !NODE_ROLES.includes(node.role)) {
      err('NODE_ROLE_INVALID', `${base}.role`, `role 必须是 ${NODE_ROLES.join('/')}`);
    }
    if (node.interruptible !== undefined && typeof node.interruptible !== 'boolean') {
      err('NODE_INTERRUPTIBLE_INVALID', `${base}.interruptible`, 'interruptible 必须是布尔值');
    }
    if (node.minDwellMs !== undefined && !isNonNegNum(node.minDwellMs)) {
      err('NODE_MIN_DWELL_INVALID', `${base}.minDwellMs`, 'minDwellMs 必须是 ≥0 的有限数字');
    }
    if (node.tags !== undefined && (!Array.isArray(node.tags) || node.tags.some((t) => typeof t !== 'string' || !t.trim()))) {
      err('NODE_TAGS_INVALID', `${base}.tags`, 'tags 必须是非空字符串数组');
    }
    const loopMap = new Map();
    const rawLoops = Array.isArray(node.loops) ? node.loops : [];
    if (!Array.isArray(node.loops) || rawLoops.length === 0) {
      err('NODE_LOOPS_EMPTY', `${base}.loops`, `姿势 ${String(id || '')} 至少要有一段姿势循环`);
    }
    for (let j = 0; j < rawLoops.length; j += 1) {
      const loop = rawLoops[j];
      const lp = `${base}.loops[${j}]`;
      if (!isObject(loop)) { err('NODE_LOOP_INVALID', lp, '循环必须是对象'); continue; }
      const lid = loop.id;
      if (typeof lid !== 'string' || !ID_RE.test(lid)) {
        err('LOOP_ID_INVALID', `${lp}.id`, `循环 id 非法：${String(lid === undefined ? '（空）' : lid)}`);
      } else {
        if (loopOwner.has(lid)) err('LOOP_ID_DUPLICATE', `${lp}.id`, `循环 id 全局重复：${lid}（已被 ${loopOwner.get(lid)} 使用）`);
        else loopOwner.set(lid, id);
        if (loopMap.has(lid)) err('LOOP_ID_DUPLICATE', `${lp}.id`, `循环 id 在姿势内重复：${lid}`);
        loopMap.set(lid, loop);
      }
      if (loop.kind !== undefined && !LOOP_KINDS.includes(loop.kind)) {
        err('LOOP_KIND_INVALID', `${lp}.kind`, 'kind 只能是 static（整图微动/静图）或 cycle（周期动作）');
      }
      if (!isNonEmptyString(loop.src)) err('LOOP_SRC_MISSING', `${lp}.src`, '循环必须有素材路径 src');
      if (!(isFiniteNum(loop.durationMs) && loop.durationMs > 0)) err('LOOP_DURATION_INVALID', `${lp}.durationMs`, 'durationMs 必须是 >0 的有限毫秒数');
      if (loop.sha256 !== undefined && !(typeof loop.sha256 === 'string' && /^[0-9a-f]{64}$/.test(loop.sha256))) {
        err('LOOP_SHA256_INVALID', `${lp}.sha256`, 'sha256 必须是 64 位小写十六进制');
      }
      if (loop.bytes !== undefined && !(isFiniteNum(loop.bytes) && loop.bytes > 0)) {
        err('LOOP_BYTES_INVALID', `${lp}.bytes`, 'bytes 必须是 >0 的有限数字');
      }
    }
    let defaultLoop = '';
    if (node.defaultLoop !== undefined) {
      if (typeof node.defaultLoop !== 'string' || !loopMap.has(node.defaultLoop)) {
        err('NODE_DEFAULT_LOOP_UNKNOWN', `${base}.defaultLoop`, `defaultLoop ${String(node.defaultLoop)} 不在该姿势的 loops 里`);
      } else defaultLoop = node.defaultLoop;
    } else if (rawLoops.length > 0 && isObject(rawLoops[0]) && typeof rawLoops[0].id === 'string') {
      defaultLoop = rawLoops[0].id;
    }
    if (typeof id === 'string' && !nodeInfo.has(id)) {
      nodeInfo.set(id, { index: i, id, loopIds: new Set(loopMap.keys()), defaultLoop, interruptible: node.interruptible !== false });
    }
  }

  const safetyPose = raw.safetyPose === undefined ? 'idle' : raw.safetyPose;
  if (typeof safetyPose !== 'string' || !nodeInfo.has(safetyPose)) {
    err('GRAPH_SAFETY_POSE_UNKNOWN', 'safetyPose', `安全姿势 ${String(safetyPose)} 不在 nodes 里`, '缺省是 idle；图里必须有 idle（或显式安全姿势）');
  }

  // ── edges ──
  const edgeInfo = new Map(); // id → { index, from, to }
  const rawEdges = Array.isArray(raw.edges) ? raw.edges : [];
  if (raw.edges !== undefined && !Array.isArray(raw.edges)) err('GRAPH_EDGES_INVALID', 'edges', 'edges 必须是数组');
  const outgoingAll = new Map();
  for (const id of nodeInfo.keys()) outgoingAll.set(id, []);
  for (let i = 0; i < rawEdges.length; i += 1) {
    const e = rawEdges[i];
    const base = `edges[${i}]`;
    if (!isObject(e)) { err('EDGE_NOT_OBJECT', base, '过渡边必须是对象'); continue; }
    const id = e.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      err('EDGE_ID_INVALID', `${base}.id`, `过渡边 id 非法：${String(id === undefined ? '（空）' : id)}`);
    } else if (edgeInfo.has(id)) {
      err('EDGE_ID_DUPLICATE', `${base}.id`, `过渡边 id 重复：${id}`);
    }
    let endpointsOk = true;
    if (typeof e.from !== 'string' || !nodeInfo.has(e.from)) {
      err('EDGE_FROM_MISSING', `${base}.from`, `from 指向不存在的姿势：${String(e.from)}`, `已有姿势：${[...nodeInfo.keys()].join('/')}`);
      endpointsOk = false;
    }
    if (typeof e.to !== 'string' || !nodeInfo.has(e.to)) {
      err('EDGE_TO_MISSING', `${base}.to`, `to 指向不存在的姿势：${String(e.to)}`, `已有姿势：${[...nodeInfo.keys()].join('/')}`);
      endpointsOk = false;
    }
    if (endpointsOk && e.from === e.to) {
      err('EDGE_SELF_LOOP', `${base}.to`, `过渡边 ${String(id)} 的 from 与 to 相同（同姿势内循环请用 loops，不要用边）`);
    }
    if (!isNonEmptyString(e.src)) err('EDGE_SRC_MISSING', `${base}.src`, '过渡边必须有成片素材路径 src');
    if (!(isFiniteNum(e.durationMs) && e.durationMs > 0)) err('EDGE_DURATION_INVALID', `${base}.durationMs`, 'durationMs 必须是 >0 的有限毫秒数');
    if (e.weight !== undefined && !isNonNegNum(e.weight)) err('EDGE_WEIGHT_INVALID', `${base}.weight`, 'weight 必须是 ≥0 的有限数字（0 = 只能被路线/手工使用，不参与自动选择）');
    if (e.priority !== undefined && !isFiniteNum(e.priority)) err('EDGE_PRIORITY_INVALID', `${base}.priority`, 'priority 必须是有限数字（越大越优先）');
    if (e.cooldownMs !== undefined && !isNonNegNum(e.cooldownMs)) err('EDGE_COOLDOWN_INVALID', `${base}.cooldownMs`, 'cooldownMs 必须是 ≥0 的有限数字');
    if (e.interruptible !== undefined && typeof e.interruptible !== 'boolean') err('EDGE_INTERRUPTIBLE_INVALID', `${base}.interruptible`, 'interruptible 必须是布尔值');
    if (e.interruptAfterMs !== undefined) {
      if (!isNonNegNum(e.interruptAfterMs)) err('EDGE_INTERRUPT_AFTER_INVALID', `${base}.interruptAfterMs`, 'interruptAfterMs 必须是 ≥0 的有限数字');
      else if (isFiniteNum(e.durationMs) && e.durationMs > 0 && e.interruptAfterMs > e.durationMs) {
        err('EDGE_INTERRUPT_AFTER_INVALID', `${base}.interruptAfterMs`, 'interruptAfterMs 不能大于 durationMs（完全不可软打断请用 interruptible:false）');
      }
    }
    if (e.tags !== undefined && (!Array.isArray(e.tags) || e.tags.some((t) => typeof t !== 'string' || !t.trim()))) {
      err('EDGE_TAGS_INVALID', `${base}.tags`, 'tags 必须是非空字符串数组');
    }
    validateWhen(e.when, `${base}.when`, err);
    if (typeof id === 'string' && !edgeInfo.has(id)) {
      edgeInfo.set(id, { index: i, from: e.from, to: e.to });
      if (endpointsOk && e.from === e.to && typeof e.from === 'string') {
        // 自环不允许，仍记入边表供路线引用校验报错更明确（不加入邻接，防止连通性误判）。
      }
    }
  }
  // 邻接（仅 from/to 都有效的边）
  const allOut = new Map();
  for (const id of nodeInfo.keys()) allOut.set(id, []);
  for (const [id, info] of edgeInfo) {
    if (info.from !== info.to && allOut.has(info.from)) allOut.get(info.from).push(id);
  }

  // ── 图连通性（整图）──
  if (nodeInfo.has(safetyPose)) {
    for (const [id, info] of nodeInfo) {
      if (id !== safetyPose && allOut.get(id).length === 0) {
        err('GRAPH_NO_EXIT', `nodes[${info.index}]`, `姿势 ${id} 没有任何出边`, '每个非安全姿势至少要有一条回安全状态的已验收有向边');
      }
    }
    // 每个姿势都能回到安全姿势（反向 BFS）
    const rev = new Map();
    for (const id of nodeInfo.keys()) rev.set(id, []);
    for (const [, info] of edgeInfo) {
      if (info.from !== info.to && rev.has(info.to) && nodeInfo.has(info.from)) rev.get(info.to).push(info.from);
    }
    const canReachSafety = new Set([safetyPose]);
    const q1 = [safetyPose];
    while (q1.length) {
      const cur = q1.shift();
      for (const prev of rev.get(cur) || []) {
        if (!canReachSafety.has(prev)) { canReachSafety.add(prev); q1.push(prev); }
      }
    }
    for (const [id, info] of nodeInfo) {
      if (!canReachSafety.has(id)) {
        err('GRAPH_UNREACHABLE_SAFETY', `nodes[${info.index}]`, `姿势 ${id} 无法沿有向边回到安全姿势 ${safetyPose}`, '补一条回安全态/中间节点的已验收边');
      }
    }
    // 安全姿势能到达每个姿势（正向 BFS）
    const reachable = new Set([safetyPose]);
    const q2 = [safetyPose];
    while (q2.length) {
      const cur = q2.shift();
      for (const eid of allOut.get(cur) || []) {
        const info = edgeInfo.get(eid);
        if (info && !reachable.has(info.to)) { reachable.add(info.to); q2.push(info.to); }
      }
    }
    for (const [id, info] of nodeInfo) {
      if (!reachable.has(id)) {
        err('GRAPH_UNREACHABLE_FROM_SAFETY', `nodes[${info.index}]`, `姿势 ${id} 无法从安全姿势 ${safetyPose} 沿有向边到达`, '从安全态补一条已验收边，避免成为进不去的孤岛');
      }
    }
  }

  // ── routes ──
  const routeInfo = new Map(); // id → { index, entryPose, endPose, poseSteps:[...], edgeSteps:[...] }
  const rawRoutes = Array.isArray(raw.routes) ? raw.routes : [];
  if (raw.routes !== undefined && !Array.isArray(raw.routes)) err('GRAPH_ROUTES_INVALID', 'routes', 'routes 必须是数组');
  for (let i = 0; i < rawRoutes.length; i += 1) {
    const r = rawRoutes[i];
    const base = `routes[${i}]`;
    if (!isObject(r)) { err('ROUTE_NOT_OBJECT', base, '路线必须是对象'); continue; }
    const id = r.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      err('ROUTE_ID_INVALID', `${base}.id`, `路线 id 非法：${String(id === undefined ? '（空）' : id)}`);
    } else if (routeInfo.has(id)) {
      err('ROUTE_ID_DUPLICATE', `${base}.id`, `路线 id 重复：${id}`);
    }
    if (r.tags !== undefined && (!Array.isArray(r.tags) || r.tags.some((t) => typeof t !== 'string' || !t.trim()))) {
      err('ROUTE_TAGS_INVALID', `${base}.tags`, 'tags 必须是非空字符串数组');
    }
    validateWhen(r.when, `${base}.when`, err);
    if (r.weight !== undefined && !isNonNegNum(r.weight)) err('ROUTE_WEIGHT_INVALID', `${base}.weight`, 'weight 必须是 ≥0 的有限数字');
    if (r.priority !== undefined && !isFiniteNum(r.priority)) err('ROUTE_PRIORITY_INVALID', `${base}.priority`, 'priority 必须是有限数字');
    if (r.cooldownMs !== undefined && !isNonNegNum(r.cooldownMs)) err('ROUTE_COOLDOWN_INVALID', `${base}.cooldownMs`, 'cooldownMs 必须是 ≥0 的有限数字');
    if (r.interruptible !== undefined && typeof r.interruptible !== 'boolean') err('ROUTE_INTERRUPTIBLE_INVALID', `${base}.interruptible`, 'interruptible 必须是布尔值');
    if (r.timeoutMs !== undefined && !(isFiniteNum(r.timeoutMs) && r.timeoutMs > 0)) err('ROUTE_TIMEOUT_INVALID', `${base}.timeoutMs`, 'timeoutMs 必须是 >0 的有限毫秒数（不设则不填）');
    if (r.repeat !== undefined && !(Number.isInteger(r.repeat) && r.repeat >= 1 && r.repeat <= 99)) err('ROUTE_REPEAT_INVALID', `${base}.repeat`, 'repeat 必须是 1–99 的整数');
    const rawSteps = Array.isArray(r.steps) ? r.steps : [];
    if (!Array.isArray(r.steps) || rawSteps.length === 0) {
      err('ROUTE_STEPS_EMPTY', `${base}.steps`, `路线 ${String(id || '')} 没有步骤`);
      continue;
    }
    const steps = [];
    let stepsOk = true;
    for (let j = 0; j < rawSteps.length; j += 1) {
      const s = rawSteps[j];
      const sp = `${base}.steps[${j}]`;
      if (!isObject(s)) { err('ROUTE_STEP_INVALID', sp, '路线步骤必须是对象'); stepsOk = false; steps.push(null); continue; }
      if (s.kind === 'pose') {
        let good = true;
        if (typeof s.pose !== 'string' || !nodeInfo.has(s.pose)) {
          err('ROUTE_POSE_UNKNOWN', `${sp}.pose`, `路线 ${String(id || '')} 第 ${j + 1} 步引用了不存在的姿势：${String(s.pose)}`);
          good = false;
        }
        if (s.loop !== undefined) {
          const owner = typeof s.pose === 'string' ? nodeInfo.get(s.pose) : null;
          if (!owner || !owner.loopIds.has(s.loop)) {
            err('ROUTE_LOOP_UNKNOWN', `${sp}.loop`, `路线 ${String(id || '')} 第 ${j + 1} 步引用了姿势 ${String(s.pose)} 没有的循环：${String(s.loop)}`);
            good = false;
          }
        }
        if (s.holdMs !== undefined && !isNonNegNum(s.holdMs)) { err('ROUTE_STEP_INVALID', `${sp}.holdMs`, 'holdMs 必须是 ≥0 的有限数字'); good = false; }
        if (s.loops !== undefined && !(Number.isInteger(s.loops) && s.loops >= 0)) { err('ROUTE_STEP_INVALID', `${sp}.loops`, 'loops 必须是 ≥0 的整数'); good = false; }
        steps.push({ kind: 'pose', pose: s.pose, loop: s.loop, holdMs: s.holdMs, loops: s.loops, valid: good });
      } else if (s.kind === 'edge') {
        let good = true;
        if (typeof s.edge !== 'string' || !edgeInfo.has(s.edge)) {
          err('ROUTE_EDGE_UNKNOWN', `${sp}.edge`, `路线 ${String(id || '')} 第 ${j + 1} 步引用了不存在的过渡边：${String(s.edge)}`);
          good = false;
        }
        steps.push({ kind: 'edge', edge: s.edge, valid: good });
      } else {
        err('ROUTE_STEP_KIND', `${sp}.kind`, '路线步骤的 kind 只能是 pose 或 edge');
        steps.push(null);
        stepsOk = false;
      }
    }
    // 结构：pose 开头/结尾、严格交替
    if (steps.length > 0) {
      if (steps[0] && steps[0].kind !== 'pose') err('ROUTE_MUST_START_WITH_POSE', `${base}.steps[0]`, `路线 ${String(id || '')} 必须从姿势步（pose）开始`, '首步写 {kind:"pose",pose:"<入口姿势>"}，后续 edge/pose 交替');
      if (steps[steps.length - 1] && steps[steps.length - 1].kind !== 'pose') err('ROUTE_MUST_END_WITH_POSE', `${base}.steps[${steps.length - 1}]`, `路线 ${String(id || '')} 必须以姿势步（pose）结束`);
      for (let j = 1; j < steps.length; j += 1) {
        if (steps[j] && steps[j - 1] && steps[j].kind === steps[j - 1].kind) {
          err('ROUTE_STEP_ORDER', `${base}.steps[${j}]`, `路线 ${String(id || '')} 的步骤必须 pose / edge 严格交替（第 ${j} 与第 ${j + 1} 步都是 ${steps[j].kind}）`);
        }
      }
      // 连续性：edge.from == 前一 pose，edge.to == 后一 pose
      for (let j = 1; j < steps.length - 1; j += 1) {
        const s = steps[j];
        if (!s || s.kind !== 'edge' || !s.valid) continue;
        const prev = steps[j - 1];
        const next = steps[j + 1];
        const einfo = edgeInfo.get(s.edge);
        if (einfo && prev && prev.kind === 'pose' && stepsOk && prev.valid !== false && prev.pose !== undefined && einfo.from !== prev.pose) {
          err('ROUTE_DISCONTINUOUS', `${base}.steps[${j}].edge`, `路线 ${String(id || '')} 第 ${j + 1} 步：边 ${s.edge} 从 ${String(einfo.from)} 出发，但上一步在 ${String(prev.pose)}`);
        }
        if (einfo && next && next.kind === 'pose' && next.valid !== false && next.pose !== undefined && einfo.to !== next.pose) {
          err('ROUTE_DISCONTINUOUS', `${base}.steps[${j}].edge`, `路线 ${String(id || '')} 第 ${j + 1} 步：边 ${s.edge} 到达 ${String(einfo.to)}，但下一步写的是 ${String(next.pose)}`);
        }
        if (prev && prev.kind === 'pose' && next && next.kind === 'pose' && prev.pose !== undefined && next.pose !== undefined && prev.pose !== next.pose) {
          // 相邻两个姿势步被 edge 隔开时由上面的两条约束覆盖；这里只兜底更远的断点（不会触发）。
          continue;
        }
      }
    }
    const poseSteps = steps.filter((s) => s && s.kind === 'pose');
    const firstPose = poseSteps.length ? poseSteps[0].pose : '';
    const lastPose = poseSteps.length ? poseSteps[poseSteps.length - 1].pose : '';
    const endPose = r.endPose !== undefined ? r.endPose : lastPose;
    if (r.endPose !== undefined && r.endPose !== lastPose) {
      err('ROUTE_END_POSE_MISMATCH', `${base}.endPose`, `路线 ${String(id || '')} 的 endPose=${String(r.endPose)} 与最后一步姿势 ${String(lastPose)} 不一致（结束姿势只能等于最后一步所在姿势，别隐式跳姿势）`);
    }
    const repeat = r.repeat === undefined ? 1 : r.repeat;
    if (Number.isInteger(repeat) && repeat > 1 && endPose !== firstPose) {
      err('ROUTE_REPEAT_OPEN', `${base}.repeat`, `路线 ${String(id || '')} repeat=${repeat} 但入口 ${String(firstPose)} ≠ 结束 ${String(endPose)}`, '要重复播放的路线必须是回到入口的闭环（或把 repeat 设为 1）');
    }
    if (typeof id === 'string' && !routeInfo.has(id)) {
      routeInfo.set(id, { index: i, entryPose: firstPose, endPose, repeat, poseSteps, edgeSteps: steps.filter((s) => s && s.kind === 'edge') });
    }
  }

  // ── capabilities ──
  const rawCaps = raw.capabilities;
  if (rawCaps !== undefined) {
    if (!isObject(rawCaps)) {
      err('CAPABILITIES_INVALID', 'capabilities', 'capabilities 必须是 {form: {poses, loops?, edges, routes}} 对象');
    } else {
      for (const form of Object.keys(rawCaps)) {
        const base = `capabilities.${form}`;
        if (!FORM_RE.test(form)) err('CAPABILITY_FORM_INVALID', base, `形态 id 非法：${form}`);
        const cap = rawCaps[form];
        if (!isObject(cap)) { err('CAPABILITIES_INVALID', base, '能力声明必须是对象'); continue; }
        const poses = Array.isArray(cap.poses) ? cap.poses : null;
        if (!poses) { err('CAPABILITIES_INVALID', `${base}.poses`, 'poses 必须是数组（没有该形态素材时写 []）'); continue; }
        const poseSet = new Set();
        for (let k = 0; k < poses.length; k += 1) {
          const pid = poses[k];
          if (typeof pid !== 'string' || !nodeInfo.has(pid)) {
            err('CAPABILITY_POSE_UNKNOWN', `${base}.poses[${k}]`, `能力声明引用了不存在的姿势：${String(pid)}`);
            continue;
          }
          poseSet.add(pid);
        }
        let allowedLoops = null;
        if (cap.loops !== undefined) {
          if (!Array.isArray(cap.loops)) { err('CAPABILITIES_INVALID', `${base}.loops`, 'loops 必须是循环 id 数组'); }
          else {
            allowedLoops = new Set();
            for (let k = 0; k < cap.loops.length; k += 1) {
              const lid = cap.loops[k];
              if (typeof lid !== 'string' || !loopOwner.has(lid)) {
                err('CAPABILITY_LOOP_UNKNOWN', `${base}.loops[${k}]`, `能力声明引用了不存在的循环：${String(lid)}`);
                continue;
              }
              if (!poseSet.has(loopOwner.get(lid))) {
                err('CAPABILITY_LOOP_ORPHAN', `${base}.loops[${k}]`, `循环 ${lid} 属于姿势 ${loopOwner.get(lid)}，但该姿势不在本形态 poses 里`);
                continue;
              }
              allowedLoops.add(lid);
            }
          }
        }
        const loopsOf = (pid) => {
          const info = nodeInfo.get(pid);
          if (!info) return [];
          return [...info.loopIds].filter((lid) => allowedLoops === null || allowedLoops.has(lid));
        };
        if (poseSet.size > 0) {
          if (!poseSet.has(safetyPose)) err('CAPABILITY_NO_SAFETY', base, `形态 ${form} 的 poses 必须包含安全姿势 ${String(safetyPose)}`, '缺安全回退会让能力不匹配时无路可回');
          for (const pid of poseSet) {
            if (loopsOf(pid).length === 0) err('CAPABILITY_POSE_NO_LOOP', `${base}.poses`, `形态 ${form} 的姿势 ${pid} 没有任何可用循环`);
          }
        }
        const edgesSet = new Set();
        if (cap.edges !== undefined && !Array.isArray(cap.edges)) err('CAPABILITIES_INVALID', `${base}.edges`, 'edges 必须是边 id 数组');
        const capEdges = Array.isArray(cap.edges) ? cap.edges : [];
        for (let k = 0; k < capEdges.length; k += 1) {
          const eid = capEdges[k];
          const einfo = typeof eid === 'string' ? edgeInfo.get(eid) : null;
          if (!einfo) { err('CAPABILITY_EDGE_UNKNOWN', `${base}.edges[${k}]`, `能力声明引用了不存在的过渡边：${String(eid)}`); continue; }
          if (!poseSet.has(einfo.from) || !poseSet.has(einfo.to)) {
            err('CAPABILITY_EDGE_ENDPOINTS', `${base}.edges[${k}]`, `边 ${eid} 的端点（${String(einfo.from)} → ${String(einfo.to)}）必须都在本形态 poses 里`);
            continue;
          }
          edgesSet.add(eid);
        }
        const routes = Array.isArray(cap.routes) ? cap.routes : [];
        if (cap.routes !== undefined && !Array.isArray(cap.routes)) err('CAPABILITIES_INVALID', `${base}.routes`, 'routes 必须是路线 id 数组');
        for (let k = 0; k < routes.length; k += 1) {
          const rid = routes[k];
          const rinfo = typeof rid === 'string' ? routeInfo.get(rid) : null;
          if (!rinfo) { err('CAPABILITY_ROUTE_UNKNOWN', `${base}.routes[${k}]`, `能力声明引用了不存在的路线：${String(rid)}`); continue; }
          const missing = [];
          for (const s of rinfo.poseSteps) {
            if (!poseSet.has(s.pose)) { missing.push(`pose:${s.pose}`); continue; }
            const owner = nodeInfo.get(s.pose);
            const wantLoop = s.loop !== undefined ? s.loop : (owner ? owner.defaultLoop : undefined);
            if (wantLoop !== undefined && !loopsOf(s.pose).includes(wantLoop)) missing.push(`loop:${wantLoop}`);
          }
          for (const s of rinfo.edgeSteps) {
            if (!edgesSet.has(s.edge)) missing.push(`edge:${s.edge}`);
          }
          if (missing.length > 0) {
            err('CAPABILITY_ROUTE_UNSUPPORTED', `${base}.routes[${k}]`, `能力声明说形态 ${form} 支持路线 ${rid}，但缺少：${missing.join(' / ')}`, '要么补齐 poses/loops/edges，要么不要把这条路线列进 routes');
          }
        }
        if (poseSet.size > 0) {
          // 能力子图里每个非安全姿势要有出边，且能回到安全姿势（只走本形态声明的边）
          const capOut = new Map();
          for (const pid of poseSet) capOut.set(pid, []);
          for (const eid of edgesSet) {
            const einfo = edgeInfo.get(eid);
            if (einfo && poseSet.has(einfo.from) && poseSet.has(einfo.to)) capOut.get(einfo.from).push(einfo.to);
          }
          const capCanReach = new Set();
          if (poseSet.has(safetyPose)) {
            capCanReach.add(safetyPose);
            let grew = true;
            while (grew) {
              grew = false;
              for (const pid of poseSet) {
                if (capCanReach.has(pid)) continue;
                if (capOut.get(pid).some((to) => capCanReach.has(to))) { capCanReach.add(pid); grew = true; }
              }
            }
          }
          for (const pid of poseSet) {
            if (pid !== safetyPose && capOut.get(pid).length === 0) {
              err('CAPABILITY_POSE_NO_EXIT', base, `形态 ${form} 的姿势 ${pid} 没有本形态可用的出边`, '缺素材的姿势不要列进 poses，或补上回安全态的边');
            }
            if (poseSet.has(safetyPose) && !capCanReach.has(pid)) {
              err('CAPABILITY_UNREACHABLE_SAFETY', base, `形态 ${form} 的姿势 ${pid} 在能力子图里回不到 ${safetyPose}`, '把回程边也加进本形态 edges');
            }
          }
        }
      }
    }
  }

  // ── legacy ──
  if (raw.legacy !== undefined) {
    if (!isObject(raw.legacy)) err('LEGACY_INVALID', 'legacy', 'legacy 必须是 {chainAliases?, unsupportedChains?} 对象');
    else {
      const aliases = raw.legacy.chainAliases;
      const unsupported = raw.legacy.unsupportedChains;
      if (aliases !== undefined && !isObject(aliases)) err('LEGACY_INVALID', 'legacy.chainAliases', 'chainAliases 必须是 {旧链id: 路线id} 对象');
      if (unsupported !== undefined && !isObject(unsupported)) err('LEGACY_INVALID', 'legacy.unsupportedChains', 'unsupportedChains 必须是 {旧链id: 原因} 对象');
      const aliasKeys = isObject(aliases) ? Object.keys(aliases) : [];
      const unsupportedKeys = isObject(unsupported) ? Object.keys(unsupported) : [];
      for (const key of aliasKeys) {
        if (!ID_RE.test(key)) err('LEGACY_CHAIN_ID_INVALID', `legacy.chainAliases.${key}`, `旧链 id 非法：${key}`);
        const target = aliases[key];
        if (typeof target !== 'string' || !routeInfo.has(target)) {
          err('LEGACY_ALIAS_UNKNOWN_ROUTE', `legacy.chainAliases.${key}`, `旧链 ${key} 的别名指向不存在的路线：${String(target)}`, `已有路线：${[...routeInfo.keys()].join('/')}`);
        }
        if (unsupportedKeys.includes(key)) err('LEGACY_CONFLICT', `legacy.chainAliases.${key}`, `旧链 ${key} 同时出现在 chainAliases 与 unsupportedChains`);
      }
      for (const key of unsupportedKeys) {
        if (!ID_RE.test(key)) err('LEGACY_CHAIN_ID_INVALID', `legacy.unsupportedChains.${key}`, `旧链 id 非法：${key}`);
        if (!isNonEmptyString(unsupported[key])) err('LEGACY_INVALID', `legacy.unsupportedChains.${key}`, 'unsupportedChains 的值必须是非空原因说明（给调用方 hint）');
      }
    }
  }

  // ── selection ──
  if (raw.selection !== undefined) {
    if (!isObject(raw.selection)) err('SELECTION_INVALID', 'selection', 'selection 必须是对象');
    else {
      if (raw.selection.autoAfterMs !== undefined && !isNonNegNum(raw.selection.autoAfterMs)) {
        err('SELECTION_INVALID', 'selection.autoAfterMs', 'autoAfterMs 必须是 ≥0 的有限数字');
      }
      if (raw.selection.avoidRepeat !== undefined && typeof raw.selection.avoidRepeat !== 'boolean') {
        err('SELECTION_INVALID', 'selection.avoidRepeat', 'avoidRepeat 必须是布尔值');
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** 把校验错误转成多行可读文本（CLI/测试/日志用）。 */
export function describeGraphErrors(result) {
  const list = result && Array.isArray(result.errors) ? result.errors : [];
  if (!list.length) return '';
  return list.map((e) => `${e.code} @ ${e.path || '(root)'}: ${e.message}${e.hint ? `（${e.hint}）` : ''}`).join('\n');
}

// ───────────────────────────── 归一化 ─────────────────────────────

/** 补齐默认值并深拷贝（不改入参；可重复调用）。调用前建议先 validateGraph。 */
export function normalizeGraph(raw) {
  const g = isObject(raw) ? raw : {};
  const normWhen = (when) => {
    if (!isObject(when)) return null;
    const out = {};
    if (Array.isArray(when.contextAll)) out.contextAll = normalizeTags(when.contextAll);
    if (Array.isArray(when.contextNone)) out.contextNone = normalizeTags(when.contextNone);
    if (isNonNegNum(when.minIdleMs)) out.minIdleMs = when.minIdleMs;
    if (isNonNegNum(when.maxIdleMs)) out.maxIdleMs = when.maxIdleMs;
    if (Number.isInteger(when.minLoops) && when.minLoops >= 0) out.minLoops = when.minLoops;
    return out;
  };
  const nodes = (Array.isArray(g.nodes) ? g.nodes : []).filter(isObject).map((n) => {
    const loops = (Array.isArray(n.loops) ? n.loops : []).filter(isObject).map((l) => {
      const out = {
        id: typeof l.id === 'string' ? l.id : '',
        kind: l.kind === 'static' ? 'static' : 'cycle',
        src: typeof l.src === 'string' ? l.src : '',
        durationMs: Number(l.durationMs),
      };
      if (typeof l.sha256 === 'string') out.sha256 = l.sha256;
      if (isFiniteNum(l.bytes)) out.bytes = l.bytes;
      return out;
    });
    const loopIds = new Set(loops.map((l) => l.id));
    let defaultLoopId = '';
    if (typeof n.defaultLoop === 'string' && loopIds.has(n.defaultLoop)) defaultLoopId = n.defaultLoop;
    else if (typeof n.defaultLoopId === 'string' && loopIds.has(n.defaultLoopId)) defaultLoopId = n.defaultLoopId;
    else if (loops.length) defaultLoopId = loops[0].id;
    return {
      id: typeof n.id === 'string' ? n.id : '',
      label: typeof n.label === 'string' && n.label ? n.label : (typeof n.id === 'string' ? n.id : ''),
      role: NODE_ROLES.includes(n.role) ? n.role : 'core',
      direction: DIRECTIONS.includes(n.direction) ? n.direction : 'front',
      anchor: normalizeAnchor(n.anchor),
      loops,
      defaultLoopId,
      tags: normalizeTags(n.tags),
      interruptible: n.interruptible !== false,
      minDwellMs: isNonNegNum(n.minDwellMs) ? n.minDwellMs : 0,
    };
  });
  const edges = (Array.isArray(g.edges) ? g.edges : []).filter(isObject).map((e) => ({
    id: typeof e.id === 'string' ? e.id : '',
    from: typeof e.from === 'string' ? e.from : '',
    to: typeof e.to === 'string' ? e.to : '',
    label: typeof e.label === 'string' && e.label ? e.label : (typeof e.id === 'string' ? e.id : ''),
    src: typeof e.src === 'string' ? e.src : '',
    durationMs: Number(e.durationMs),
    weight: isNonNegNum(e.weight) ? e.weight : MOTION_DEFAULTS.edge.weight,
    priority: isFiniteNum(e.priority) ? e.priority : MOTION_DEFAULTS.edge.priority,
    cooldownMs: isNonNegNum(e.cooldownMs) ? e.cooldownMs : MOTION_DEFAULTS.edge.cooldownMs,
    interruptible: e.interruptible !== false,
    interruptAfterMs: isNonNegNum(e.interruptAfterMs) ? e.interruptAfterMs : MOTION_DEFAULTS.edge.interruptAfterMs,
    tags: normalizeTags(e.tags),
    when: normWhen(e.when),
  }));
  const routes = (Array.isArray(g.routes) ? g.routes : []).filter(isObject).map((r) => {
    const steps = (Array.isArray(r.steps) ? r.steps : []).filter(isObject).map((s) => {
      if (s.kind === 'edge') return { kind: 'edge', edge: typeof s.edge === 'string' ? s.edge : '' };
      const step = { kind: 'pose', pose: typeof s.pose === 'string' ? s.pose : '' };
      if (typeof s.loop === 'string' && s.loop) step.loop = s.loop;
      step.holdMs = isNonNegNum(s.holdMs) ? s.holdMs : 0;
      step.loops = Number.isInteger(s.loops) && s.loops >= 0 ? s.loops : 0;
      return step;
    });
    const poseSteps = steps.filter((s) => s.kind === 'pose');
    const entryPose = poseSteps.length ? poseSteps[0].pose : '';
    const lastPose = poseSteps.length ? poseSteps[poseSteps.length - 1].pose : '';
    return {
      id: typeof r.id === 'string' ? r.id : '',
      label: typeof r.label === 'string' && r.label ? r.label : (typeof r.id === 'string' ? r.id : ''),
      entryPose,
      endPose: typeof r.endPose === 'string' && r.endPose ? r.endPose : lastPose,
      steps,
      repeat: Number.isInteger(r.repeat) && r.repeat >= 1 ? r.repeat : MOTION_DEFAULTS.route.repeat,
      timeoutMs: isFiniteNum(r.timeoutMs) && r.timeoutMs > 0 ? r.timeoutMs : 0,
      weight: isNonNegNum(r.weight) ? r.weight : MOTION_DEFAULTS.route.weight,
      priority: isFiniteNum(r.priority) ? r.priority : MOTION_DEFAULTS.route.priority,
      cooldownMs: isNonNegNum(r.cooldownMs) ? r.cooldownMs : MOTION_DEFAULTS.route.cooldownMs,
      interruptible: r.interruptible !== false,
      tags: normalizeTags(r.tags),
      when: normWhen(r.when),
    };
  });
  let capabilities = null;
  if (isObject(g.capabilities)) {
    capabilities = {};
    for (const form of Object.keys(g.capabilities)) {
      const c = isObject(g.capabilities[form]) ? g.capabilities[form] : {};
      const poses = normalizeTags(c.poses);
      const poseSet = new Set(poses);
      let loops;
      if (Array.isArray(c.loops)) loops = normalizeTags(c.loops);
      else {
        loops = [];
        for (const node of nodes) {
          if (!poseSet.has(node.id)) continue;
          for (const loop of node.loops) if (!loops.includes(loop.id)) loops.push(loop.id);
        }
      }
      capabilities[form] = {
        poses,
        loops,
        edges: normalizeTags(c.edges),
        routes: normalizeTags(c.routes),
      };
    }
  }
  const legacyRaw = isObject(g.legacy) ? g.legacy : {};
  const chainAliases = {};
  if (isObject(legacyRaw.chainAliases)) {
    for (const key of Object.keys(legacyRaw.chainAliases)) {
      const target = legacyRaw.chainAliases[key];
      if (typeof target === 'string' && target) chainAliases[key] = target;
    }
  }
  const unsupportedChains = {};
  if (isObject(legacyRaw.unsupportedChains)) {
    for (const key of Object.keys(legacyRaw.unsupportedChains)) {
      const why = legacyRaw.unsupportedChains[key];
      if (typeof why === 'string' && why) unsupportedChains[key] = why;
    }
  }
  const selRaw = isObject(g.selection) ? g.selection : {};
  const selection = {
    autoAfterMs: isNonNegNum(selRaw.autoAfterMs) ? selRaw.autoAfterMs : MOTION_DEFAULTS.selection.autoAfterMs,
    avoidRepeat: selRaw.avoidRepeat !== false,
  };
  return {
    schema: MOTION_GRAPH_SCHEMA,
    kind: MOTION_GRAPH_KIND,
    id: typeof g.id === 'string' ? g.id : '',
    rev: g.rev === undefined ? 'r1' : g.rev,
    safetyPose: typeof g.safetyPose === 'string' && g.safetyPose ? g.safetyPose : 'idle',
    nodes,
    edges,
    routes,
    capabilities,
    legacy: { chainAliases, unsupportedChains },
    selection,
  };
}

/** 目录视图（给页面/工具/manifest 生成器：姿势、路线、可选边、能力、旧链别名）。 */
export function graphCatalog(raw) {
  const g = normalizeGraph(raw);
  const caps = g.capabilities === null ? null : {};
  if (caps) {
    for (const form of Object.keys(g.capabilities)) {
      const c = g.capabilities[form];
      caps[form] = { poses: c.poses.slice(), loops: c.loops.slice(), edges: c.edges.slice(), routes: c.routes.slice() };
    }
  }
  return {
    graphId: g.id,
    graphRev: g.rev,
    safetyPose: g.safetyPose,
    selection: { ...g.selection },
    poses: g.nodes.map((n) => ({
      id: n.id, label: n.label, role: n.role, direction: n.direction, tags: n.tags.slice(),
      defaultLoop: n.defaultLoopId, anchor: n.anchor.src,
      loops: n.loops.map((l) => ({ id: l.id, kind: l.kind, durationMs: l.durationMs, src: l.src })),
    })),
    edges: g.edges.map((e) => ({
      id: e.id, from: e.from, to: e.to, label: e.label, tags: e.tags.slice(), durationMs: e.durationMs,
      weight: e.weight, priority: e.priority, cooldownMs: e.cooldownMs,
    })),
    routes: g.routes.map((r) => ({
      id: r.id, label: r.label, entryPose: r.entryPose, endPose: r.endPose, repeat: r.repeat,
      tags: r.tags.slice(), weight: r.weight, priority: r.priority, cooldownMs: r.cooldownMs,
      timeoutMs: r.timeoutMs, steps: r.steps.map((s) => ({ ...s })),
    })),
    capabilities: caps,
    legacy: {
      chainAliases: { ...g.legacy.chainAliases },
      unsupportedChains: { ...g.legacy.unsupportedChains },
    },
  };
}

// ───────────────────────────── 旧调用兼容 ─────────────────────────────

/** 旧 `chain:<id>` motion 字符串 → 旧链 id（小写去空白）；不是 chain: 前缀返回 ''。 */
export function parseLegacyChainMotion(motion) {
  const text = String(motion === undefined || motion === null ? '' : motion).trim().toLowerCase();
  if (!text.startsWith('chain:')) return '';
  return text.slice(6);
}

/** 旧链别名对应的 motion 字符串列表（给工具 schema / 迁移清单用）。 */
export function legacyChainMotionIds(raw) {
  const g = normalizeGraph(raw);
  return Object.keys(g.legacy.chainAliases).map((id) => `chain:${id}`);
}

export function poseMotionId(poseId) {
  return `pose:${String(poseId || '')}`;
}
export function routeMotionId(routeId) {
  return `route:${String(routeId || '')}`;
}

/** 旧 chain id → 路线别名；不支持/未知给明确 code/error/hint，不静默。 */
export function resolveLegacyChain(raw, chainIdInput) {
  const g = normalizeGraph(raw);
  const chainId = String(chainIdInput === undefined || chainIdInput === null ? '' : chainIdInput).trim().toLowerCase();
  const routeIds = g.routes.map((r) => r.id);
  const aliasIds = Object.keys(g.legacy.chainAliases);
  if (chainId && Object.prototype.hasOwnProperty.call(g.legacy.chainAliases, chainId)) {
    const routeId = g.legacy.chainAliases[chainId];
    if (g.routes.some((r) => r.id === routeId)) {
      return { ok: true, code: 'PET_CHAIN_ALIAS', via: 'alias', chainId, kind: 'route', id: routeId, routeId };
    }
    return {
      ok: false, code: 'PET_CHAIN_UNSUPPORTED', chainId,
      error: `旧动作链 ${chainId} 的别名指向了不存在的路线 ${routeId}`,
      hint: `可用路线：${routeIds.join('/') || '（无）'}`,
    };
  }
  if (chainId && Object.prototype.hasOwnProperty.call(g.legacy.unsupportedChains, chainId)) {
    return {
      ok: false, code: 'PET_CHAIN_UNSUPPORTED', chainId,
      error: `旧动作链 ${chainId} 不在动作图里`,
      hint: `${g.legacy.unsupportedChains[chainId]}；动作图别名：${aliasIds.join('/') || '（无）'}`,
    };
  }
  return {
    ok: false, code: 'PET_CHAIN_UNKNOWN', chainId,
    error: `未知动作链：${chainId || '（空）'}`,
    hint: aliasIds.length ? `已迁移的旧链：${aliasIds.map((id) => `chain:${id}`).join('/')}` : '（这张图没有旧链别名）',
  };
}

/**
 * 统一解析宿主传入的 motion 字符串：
 *   - `chain:<旧链id>` → 旧链别名 → 命名路线（不支持/未知给 PET_CHAIN_* 错）；
 *   - `route:<路线id>` → 命名路线；
 *   - `pose:<姿势id>` → 姿势（requestPose）；
 *   - 裸姿势 id（如 idle/sit/walk）→ 姿势；
 *   - 其它 → {ok:false, code:'PET_MOTION_UNKNOWN_MOTION'}，宿主继续走旧动作路径（不静默吞掉）。
 */
export function resolveMotionCall(raw, motionInput) {
  const g = normalizeGraph(raw);
  const text = String(motionInput === undefined || motionInput === null ? '' : motionInput).trim().toLowerCase();
  const poseIds = g.nodes.map((n) => n.id);
  const routeIds = g.routes.map((r) => r.id);
  if (text.startsWith('chain:')) {
    const res = resolveLegacyChain(g, text.slice(6));
    if (!res.ok) return res;
    return { ok: true, code: 'PET_CHAIN_ALIAS', via: 'legacy-chain', kind: 'route', id: res.routeId, routeId: res.routeId, legacyChainId: res.chainId };
  }
  if (text.startsWith('route:')) {
    const id = text.slice(6);
    if (routeIds.includes(id)) return { ok: true, via: 'route', kind: 'route', id, routeId: id };
    return { ok: false, code: 'PET_MOTION_UNKNOWN_ROUTE', error: `未知路线：${id || '（空）'}`, hint: `可用路线：${routeIds.join('/') || '（无）'}` };
  }
  if (text.startsWith('pose:')) {
    const id = text.slice(5);
    if (poseIds.includes(id)) return { ok: true, via: 'pose', kind: 'pose', id, poseId: id };
    return { ok: false, code: 'PET_MOTION_UNKNOWN_POSE', error: `未知姿势：${id || '（空）'}`, hint: `可用姿势：${poseIds.join('/')}` };
  }
  if (poseIds.includes(text)) return { ok: true, via: 'pose', kind: 'pose', id: text, poseId: text };
  return {
    ok: false, code: 'PET_MOTION_UNKNOWN_MOTION',
    error: `不是动作图的姿势/路线/旧链别名：${text || '（空）'}`,
    hint: `动作图用法：pose:<id> / route:<id> / chain:<旧链id>；可用姿势：${poseIds.join('/')}；可用路线：${routeIds.join('/') || '（无）'}。其它旧 action 继续走原动作路径。`,
  };
}

// ───────────────────────────── 随机数 ─────────────────────────────

/**
 * 可复现 RNG（mulberry32，32-bit 种子）。返回 function() → [0,1)；附带 getState()/setState(n)。
 * 测试/回放用；生产可以不传 rng（引擎默认 Math.random）。
 */
export function createSeededRng(seed) {
  let state = (Number(seed) >>> 0);
  if (state === 0) state = 0x9e3779b9;
  const rng = function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.getState = () => state >>> 0;
  rng.setState = (value) => { state = (Number(value) >>> 0) || 0x9e3779b9; };
  return rng;
}

// ───────────────────────────── 状态机引擎 ─────────────────────────────

function motionFail(code, error, hint, extra) {
  const out = { ok: false, code, error: String(error || code), hint: String(hint || '') };
  if (extra && typeof extra === 'object') {
    for (const key of Object.keys(extra)) if (extra[key] !== undefined) out[key] = extra[key];
  }
  return out;
}

/**
 * 创建动作图状态机。
 * @param {object} options
 *   · graph：动作图 JSON（先校验；非法抛 Error，err.code='PET_GRAPH_INVALID'，err.errors=定位错误数组）
 *   · form：'flash' | 'pro' | 'whale' | …（缺省 'flash'）；能力以 graph.capabilities[form] 为准
 *   · now：() => ms 时钟钩子（可选；不传则用每次调用显式传入的 now / 上次 tick 的时间）
 *   · rng：() => [0,1) 随机钩子（可选；缺省 Math.random；测试注入 createSeededRng(seed)）
 *   · auto：是否开启自动选边（缺省 false；开启后 tick 会在姿势停留满足 autoAfterMs/minDwellMs 时自动选一条出边）
 *   · context：初始条件标签数组（也可 setContext）
 *   · hooks：{onEvent(evt)} 同步回调（可选；takeEvents() 也能取）
 */
export function createMotionEngine(options) {
  const opts = isObject(options) ? options : {};
  const validation = validateGraph(opts.graph);
  if (!validation.ok) {
    const error = new Error(`动作图校验未通过（${validation.errors.length} 项）：${validation.errors.slice(0, 3).map((e) => `${e.code}@${e.path || '(root)'}`).join(', ')}`);
    error.code = 'PET_GRAPH_INVALID';
    error.errors = validation.errors;
    error.warnings = validation.warnings;
    throw error;
  }
  const graph = normalizeGraph(opts.graph);
  const hooks = isObject(opts.hooks) ? opts.hooks : {};
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const loopById = new Map();
  for (const n of graph.nodes) for (const l of n.loops) loopById.set(l.id, { loop: l, poseId: n.id });
  const edgeById = new Map(graph.edges.map((e) => [e.id, e]));
  const routeById = new Map(graph.routes.map((r) => [r.id, r]));
  const outgoing = new Map(graph.nodes.map((n) => [n.id, []]));
  for (const e of graph.edges) if (outgoing.has(e.from)) outgoing.get(e.from).push(e);

  const nowHook = typeof opts.now === 'function' ? opts.now : null;
  const rngHook = typeof opts.rng === 'function' ? opts.rng : Math.random;
  const initialForm = opts.form === undefined || opts.form === null ? 'flash' : String(opts.form);
  if (!FORM_RE.test(initialForm)) {
    const error = new Error(`形态 id 非法：${initialForm || '（空）'}`);
    error.code = 'PET_MOTION_BAD_FORM';
    throw error;
  }
  let form = initialForm;

  function capFor(f) {
    if (graph.capabilities === null) {
      return {
        open: true,
        poses: new Set(graph.nodes.map((n) => n.id)),
        loops: new Set(loopById.keys()),
        edges: new Set(graph.edges.map((e) => e.id)),
        routes: new Set(graph.routes.map((r) => r.id)),
      };
    }
    const c = graph.capabilities[f];
    if (!c || c.poses.length === 0) return null;
    return { open: false, poses: new Set(c.poses), loops: new Set(c.loops), edges: new Set(c.edges), routes: new Set(c.routes) };
  }
  let cap = capFor(form);

  // 时钟：now = 当前时间线（未暂停时的游戏时间）；lastNow = 最近一次收到的真实时间戳。
  let now = 0;
  let lastNow = 0;
  let paused = false;
  let pausedAt = 0;
  let pauseReason = '';
  let mode = cap ? 'pose' : 'unavailable';
  let poseId = '';
  let loopId = '';
  let poseEnteredAt = 0;
  let loopStartedAt = 0;
  let loopsCompleted = 0;
  let edge = null; // { id, from, to, startedAt, endsAt, durationMs, reason, routeId, routeStepIndex }
  let route = null; // { id, stepIndex, repeatIndex, startedAt, stepStartedAt, stepLoops }
  let goal = null; // { poseId, requestedAt, reason }
  let lastEdgeId = '';
  let lastEdgeFrom = '';
  let lastEdgeTo = '';
  let lastInterrupt = null;
  let resumable = null;
  const edgeReadyAt = new Map();
  const routeReadyAt = new Map();
  let auto = opts.auto === true;
  let contextTags = normalizeTags(opts.context);
  let revision = 0;
  let seq = 0;
  const buffered = [];
  let tickSink = null;

  function _touch() { revision += 1; }
  function _emit(type, payload) {
    const evt = { seq: (seq += 1), type: String(type), at: now };
    if (payload && typeof payload === 'object') {
      for (const key of Object.keys(payload)) {
        if (key !== 'seq' && key !== 'type' && key !== 'at' && payload[key] !== undefined) evt[key] = payload[key];
      }
    }
    Object.freeze(evt);
    buffered.push(evt);
    if (buffered.length > 256) buffered.splice(0, buffered.length - 256);
    if (tickSink) tickSink.push(evt);
    if (typeof hooks.onEvent === 'function') {
      try { hooks.onEvent(evt); } catch { /* 宿主回调失败不能卡死状态机 */ }
    }
    return evt;
  }
  function _resolveReal(nowInput) {
    if (nowInput !== undefined && nowInput !== null) {
      const n = Number(nowInput);
      if (Number.isFinite(n)) return n;
    }
    if (nowHook) {
      const n = Number(nowHook());
      if (Number.isFinite(n)) return n;
    }
    return lastNow;
  }
  function _effectiveNow(nowInput) {
    if (paused) return pausedAt;
    if (nowInput !== undefined && nowInput !== null) {
      const n = Number(nowInput);
      if (Number.isFinite(n)) return Math.max(now, n);
    }
    if (nowHook) {
      const n = Number(nowHook());
      if (Number.isFinite(n)) return Math.max(now, n);
    }
    return now;
  }
  function _tagsOf(contextInput) {
    return contextInput === undefined ? contextTags : normalizeTags(Array.isArray(contextInput) ? contextInput : (isObject(contextInput) ? contextInput.tags : []));
  }
  function _resolveLoop(pid, wanted) {
    const node = nodeById.get(pid);
    if (!node) return null;
    const wantedId = typeof wanted === 'string' ? wanted : node.defaultLoopId;
    if (loopById.has(wantedId) && loopById.get(wantedId).poseId === pid && cap && cap.loops.has(wantedId)) return node.loops.find((l) => l.id === wantedId);
    if (loopById.has(node.defaultLoopId) && loopById.get(node.defaultLoopId).poseId === pid && cap && cap.loops.has(node.defaultLoopId)) return node.loops.find((l) => l.id === node.defaultLoopId);
    if (cap) for (const l of node.loops) if (cap.loops.has(l.id)) return l;
    return node.loops.find((l) => l.id === node.defaultLoopId) || node.loops[0] || null;
  }
  function _edgeSupported(e) {
    return Boolean(cap && cap.edges.has(e.id) && cap.poses.has(e.from) && cap.poses.has(e.to));
  }
  function _routeUnsupportedReason(r, c) {
    for (const s of r.steps) {
      if (s.kind === 'pose') {
        if (!c.poses.has(s.pose)) return `pose:${s.pose}`;
        const wantLoop = s.loop || nodeById.get(s.pose).defaultLoopId;
        if (!c.loops.has(wantLoop)) return `loop:${wantLoop}`;
      } else if (s.kind === 'edge') {
        const e = edgeById.get(s.edge);
        if (!e || !c.edges.has(s.edge) || !c.poses.has(e.from) || !c.poses.has(e.to)) return `edge:${s.edge}`;
      }
    }
    return '';
  }
  function _whenReasons(when, tags, elapsed) {
    const out = [];
    if (!when) return out;
    if (when.contextAll) for (const tag of when.contextAll) if (!tags.includes(tag)) { out.push('context-all'); break; }
    if (when.contextNone) for (const tag of when.contextNone) if (tags.includes(tag)) { out.push('context-none'); break; }
    if (when.maxIdleMs !== undefined && elapsed > when.maxIdleMs) out.push('maxIdle');
    if (when.minIdleMs !== undefined && elapsed < when.minIdleMs) out.push('minIdle');
    if (when.minLoops !== undefined && loopsCompleted < when.minLoops) out.push('minLoops');
    return out;
  }
  /** 结构上可走（不看 minIdle/minLoops/冷却）；checkMaxIdle 只给「当前姿势的第一跳」用。 */
  function _edgePotential(e, tags, checkMaxIdle) {
    if (!_edgeSupported(e)) return false;
    if (!(e.weight > 0)) return false;
    const w = e.when;
    if (w) {
      if (w.contextAll) for (const tag of w.contextAll) if (!tags.includes(tag)) return false;
      if (w.contextNone) for (const tag of w.contextNone) if (tags.includes(tag)) return false;
      if (checkMaxIdle && w.maxIdleMs !== undefined && (now - poseEnteredAt) > w.maxIdleMs) return false;
    }
    return true;
  }
  function _edgeReasons(e, tags, at) {
    const out = [];
    if (!_edgeSupported(e)) return ['capability'];
    if (!(e.weight > 0)) out.push('weight-zero');
    const elapsed = Math.max(0, at - poseEnteredAt);
    const w = e.when;
    if (w) {
      if (w.contextAll) for (const tag of w.contextAll) if (!tags.includes(tag)) { out.push('context-all'); break; }
      if (w.contextNone) for (const tag of w.contextNone) if (tags.includes(tag)) { out.push('context-none'); break; }
      if (w.maxIdleMs !== undefined && elapsed > w.maxIdleMs) out.push('maxIdle');
      if (w.minIdleMs !== undefined && elapsed < w.minIdleMs) out.push('minIdle');
      if (w.minLoops !== undefined && loopsCompleted < w.minLoops) out.push('minLoops');
    }
    if ((edgeReadyAt.get(e.id) || 0) > at) out.push('cooldown');
    return out;
  }
  function _edgeSelectable(e, tags, at) {
    return _edgeReasons(e, tags, at).length === 0;
  }
  function _findPath(fromPid, toPid, tags) {
    if (fromPid === toPid) return [];
    const queue = [fromPid];
    const seen = new Set([fromPid]);
    const via = new Map();
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head];
      head += 1;
      const isCurrentPose = cur === poseId && mode === 'pose' && !paused;
      for (const e of outgoing.get(cur) || []) {
        if (!_edgePotential(e, tags, isCurrentPose)) continue;
        if (seen.has(e.to)) continue;
        seen.add(e.to);
        via.set(e.to, e);
        if (e.to === toPid) {
          const path = [];
          let at = toPid;
          while (at !== fromPid) {
            const pe = via.get(at);
            if (!pe) return null;
            path.unshift(pe);
            at = pe.from;
          }
          return path;
        }
        queue.push(e.to);
      }
    }
    return null;
  }
  function _pickEdge(candidates, rngFn) {
    let list = candidates.slice();
    if (!list.length) return null;
    if (graph.selection.avoidRepeat && list.length > 1 && (lastEdgeId || lastEdgeFrom)) {
      const filtered = list.filter((e) => e.id !== lastEdgeId && !(lastEdgeTo === poseId && e.to === lastEdgeFrom));
      if (filtered.length > 0) list = filtered;
    }
    let best = -Infinity;
    for (const e of list) if (e.priority > best) best = e.priority;
    list = list.filter((e) => e.priority === best);
    let total = 0;
    for (const e of list) total += e.weight;
    if (!(total > 0)) return null;
    let r = Number(typeof rngFn === 'function' ? rngFn() : rngHook());
    if (!Number.isFinite(r)) r = 0;
    if (r < 0) r = 0;
    if (r >= 1) r = 0.9999999999999999;
    let acc = 0;
    for (const e of list) {
      acc += e.weight;
      if (r * total < acc) return e;
    }
    return list[list.length - 1];
  }
  function _where() {
    return {
      mode,
      poseId,
      loopId,
      edgeId: edge ? edge.id : '',
      routeId: route ? route.id : '',
      routeStepIndex: route ? route.stepIndex : -1,
      repeatIndex: route ? route.repeatIndex : 0,
      goalPoseId: goal ? goal.poseId : '',
    };
  }

  function _enterPose(pid, lid, info) {
    const i = info && typeof info === 'object' ? info : {};
    const loop = _resolveLoop(pid, lid);
    poseId = pid;
    loopId = loop ? loop.id : '';
    mode = 'pose';
    edge = null;
    poseEnteredAt = now;
    loopStartedAt = now;
    loopsCompleted = 0;
    if (i.cut === true) { lastEdgeId = ''; lastEdgeFrom = ''; lastEdgeTo = ''; }
    _touch();
    _emit('pose-enter', {
      poseId: pid,
      loopId,
      viaEdge: typeof i.viaEdge === 'string' && i.viaEdge ? i.viaEdge : null,
      cut: i.cut === true,
      reason: String(i.reason || 'enter'),
    });
  }
  function _setLoop(wanted, reason) {
    const resolved = _resolveLoop(poseId, wanted);
    if (!resolved || resolved.id === loopId) return false;
    const fromLoop = loopId;
    loopId = resolved.id;
    loopStartedAt = now;
    _touch();
    _emit('loop-change', { poseId, from: fromLoop, to: loopId, reason: String(reason || '') });
    return true;
  }
  function _clearGoal(reason) {
    if (!goal) return false;
    const g = goal;
    goal = null;
    _touch();
    _emit('goal-cleared', { poseId: g.poseId, reason: String(reason || '') });
    return true;
  }
  function _startEdge(e, info) {
    const i = info && typeof info === 'object' ? info : {};
    edge = {
      id: e.id, from: e.from, to: e.to,
      startedAt: now, endsAt: now + e.durationMs, durationMs: e.durationMs,
      reason: String(i.reason || 'auto'),
      routeId: route ? route.id : '',
      routeStepIndex: route ? route.stepIndex : -1,
    };
    mode = 'edge';
    _touch();
    _emit('edge-start', {
      edgeId: e.id, from: e.from, to: e.to, durationMs: e.durationMs,
      routeId: edge.routeId, routeStepIndex: edge.routeStepIndex, reason: edge.reason,
    });
  }
  function _completeEdge() {
    const finished = edge;
    const e = edgeById.get(finished.id);
    edge = null;
    if (e.cooldownMs > 0) edgeReadyAt.set(e.id, now + e.cooldownMs); else edgeReadyAt.delete(e.id);
    lastEdgeId = e.id;
    lastEdgeFrom = e.from;
    lastEdgeTo = e.to;
    _touch();
    _emit('edge-end', {
      edgeId: e.id, from: e.from, to: e.to, completed: true, durationMs: e.durationMs,
      routeId: finished.routeId || '', routeStepIndex: finished.routeStepIndex,
    });
    let lid = nodeById.get(e.to).defaultLoopId;
    let routeStepIndex = -1;
    if (route) {
      const r = routeById.get(route.id);
      const nextIndex = route.stepIndex + 1;
      const next = r.steps[nextIndex];
      route.stepIndex = nextIndex;
      route.stepStartedAt = now;
      route.stepLoops = 0;
      if (next && next.kind === 'pose') {
        if (next.loop) lid = next.loop;
        routeStepIndex = nextIndex;
      }
    }
    mode = 'pose';
    _enterPose(e.to, lid, { viaEdge: e.id, reason: 'edge', cut: false });
    if (routeStepIndex >= 0 && route) {
      const r = routeById.get(route.id);
      _emit('route-step', {
        routeId: r.id, stepIndex: routeStepIndex, repeatIndex: route.repeatIndex,
        kind: 'pose', poseId: r.steps[routeStepIndex].pose, loopId: r.steps[routeStepIndex].loop || nodeById.get(r.steps[routeStepIndex].pose).defaultLoopId,
      });
    }
  }
  function _finishRoute(reason) {
    if (!route) return;
    const r = routeById.get(route.id);
    const state = route;
    if (r.cooldownMs > 0) routeReadyAt.set(r.id, now + r.cooldownMs);
    if (reason !== 'done') {
      resumable = { routeId: r.id, stepIndex: state.stepIndex, repeatIndex: state.repeatIndex, at: now, reason: String(reason) };
    }
    route = null;
    _touch();
    _emit('route-end', {
      routeId: r.id, reason: String(reason), stepIndex: state.stepIndex,
      repeatIndex: state.repeatIndex, completed: reason === 'done',
    });
  }
  function _routeStepAdvance() {
    const r = routeById.get(route.id);
    const nextIndex = route.stepIndex + 1;
    if (nextIndex >= r.steps.length) {
      if (route.repeatIndex + 1 < r.repeat) {
        route.repeatIndex += 1;
        route.stepIndex = 0;
        route.stepStartedAt = now;
        route.stepLoops = 0;
        _touch();
        _emit('route-repeat', { routeId: r.id, repeatIndex: route.repeatIndex, repeat: r.repeat });
        const first = r.steps[0];
        _setLoop(first.loop || nodeById.get(poseId).defaultLoopId, 'route');
        const node = nodeById.get(first.pose);
        _emit('route-step', {
          routeId: r.id, stepIndex: 0, repeatIndex: route.repeatIndex, kind: 'pose',
          poseId: first.pose, loopId: first.loop || node.defaultLoopId,
        });
        return;
      }
      _finishRoute('done');
      return;
    }
    const next = r.steps[nextIndex];
    route.stepIndex = nextIndex;
    route.stepStartedAt = now;
    route.stepLoops = 0;
    if (next.kind === 'edge') {
      const e = edgeById.get(next.edge);
      _touch();
      _emit('route-step', {
        routeId: r.id, stepIndex: nextIndex, repeatIndex: route.repeatIndex,
        kind: 'edge', edgeId: e ? e.id : String(next.edge),
      });
      if (e) _startEdge(e, { reason: 'route' });
    }
  }
  function _fallbackToSafety(reason, extra) {
    const fromPose = poseId;
    const fb = { reason: String(reason), fromPose, toPose: graph.safetyPose, ...(extra && typeof extra === 'object' ? extra : {}) };
    _touch();
    _emit('fallback', fb);
    mode = 'pose';
    edge = null;
    _enterPose(graph.safetyPose, _resolveLoop(graph.safetyPose, null).id, { reason: `fallback:${reason}`, cut: true });
    return fb;
  }
  /** 硬中断/软中断共用的内部执行：收尾过渡与路线 → 停目标 → 切回安全姿势（cut，不冒充边）。 */
  function _interruptInternal(reason, iopts) {
    const io = iopts && typeof iopts === 'object' ? iopts : {};
    const from = _where();
    const code = typeof io.code === 'string' && io.code ? io.code : 'PET_MOTION_INTERRUPTED';
    if (edge) {
      const e = edgeById.get(edge.id);
      if (e && e.cooldownMs > 0) edgeReadyAt.set(e.id, now + e.cooldownMs);
      if (e) _emit('edge-end', {
        edgeId: e.id, from: e.from, to: e.to, completed: false, durationMs: e.durationMs, reason: String(reason),
        routeId: from.routeId || '', routeStepIndex: from.routeStepIndex === undefined ? -1 : from.routeStepIndex,
      });
      edge = null;
    }
    if (route) _finishRoute(reason === 'timeout' ? 'timeout' : 'interrupted');
    else resumable = null;
    if (goal) _clearGoal('interrupted');
    mode = 'pose';
    lastInterrupt = { reason: String(reason), hard: io.hard === true, at: now, from, code };
    _touch();
    _emit('interrupt', { reason: String(reason), hard: io.hard === true, from, code });
    _enterPose(graph.safetyPose, _resolveLoop(graph.safetyPose, null).id, { reason: String(reason), cut: true });
    return { ok: true, interrupted: true, reason: String(reason), hard: io.hard === true, code, from, poseId };
  }
  function _softInterruptBlockedBy() {
    if (route) {
      const r = routeById.get(route.id);
      if (r.interruptible === false) return 'route';
    }
    if (mode === 'edge' && edge) {
      const e = edgeById.get(edge.id);
      if (e && e.interruptible === false) return 'edge';
      if (e && (now - edge.startedAt) < e.interruptAfterMs) return 'edge-window';
      return '';
    }
    if (mode === 'pose') {
      const n = nodeById.get(poseId);
      if (n && n.interruptible === false) return 'pose';
    }
    return '';
  }
  function _interruptDecision(reason, hard, io) {
    if (hard) {
      const res = _interruptInternal(reason, { hard: true, code: typeof io.code === 'string' && io.code ? io.code : undefined });
      return { ...res, ...(io.code ? { code: io.code } : {}) };
    }
    const blockedBy = _softInterruptBlockedBy();
    if (blockedBy) {
      _emit('interrupt-ignored', { reason, hard: false, blockedBy });
      return motionFail('PET_MOTION_LOCKED', '这一步不允许被打断', '硬打断（拖拽/菜单/全屏/锁屏/专注/超时/形态变化等）或 force:true 仍会立即回安全姿势', { active: true, reason, blockedBy, poseId, loopId, mode });
    }
    return _interruptInternal(reason, { hard: false });
  }

  function _driveGoal() {
    if (!goal) return 'none';
    if (poseId === goal.poseId && mode === 'pose' && !route) {
      const g = goal;
      goal = null;
      _touch();
      _emit('goal-reached', { poseId: g.poseId });
      return 'reached';
    }
    if (mode !== 'pose' || route) return 'busy';
    const g = goal;
    const path = _findPath(poseId, g.poseId, contextTags);
    if (!path || path.length === 0) {
      const from = poseId;
      goal = null;
      _touch();
      _emit('goal-cleared', { poseId: g.poseId, reason: 'no-path' });
      if (from !== graph.safetyPose) {
        _fallbackToSafety('no-path', { requestedPose: g.poseId });
        return 'stuck';
      }
      return 'stuck';
    }
    const first = path[0];
    if (!_edgeSelectable(first, contextTags, now)) return 'wait';
    _startEdge(first, { reason: 'goal' });
    return 'started';
  }

  function _advance(tInput) {
    const sink = [];
    const prevSink = tickSink;
    tickSink = sink;
    try {
      const t = Number.isFinite(Number(tInput)) ? Number(tInput) : lastNow;
      if (t > now) now = t;
      if (t > lastNow) lastNow = t;
      let changed = false;
      let guard = 0;
      while (guard < 64) {
        guard += 1;
        if (route) {
          const r = routeById.get(route.id);
          if (r.timeoutMs > 0 && (now - route.startedAt) >= r.timeoutMs) {
            _interruptInternal('timeout', { hard: true, code: 'PET_ROUTE_TIMEOUT' });
            changed = true;
            continue;
          }
        }
        if (mode === 'edge' && edge) {
          if (now >= edge.endsAt) { _completeEdge(); changed = true; continue; }
          break;
        }
        if (mode !== 'pose') break;
        // 姿势循环：一次性结算已过去的整圈数（loop-wrap 事件带 wraps）
        const lrec = loopById.get(loopId);
        if (lrec) {
          const dur = lrec.loop.durationMs;
          const elapsed = now - loopStartedAt;
          if (elapsed >= dur) {
            const wraps = Math.floor(elapsed / dur);
            loopStartedAt += wraps * dur;
            loopsCompleted += wraps;
            if (route) {
              const rs = routeById.get(route.id).steps[route.stepIndex];
              if (rs && rs.kind === 'pose') route.stepLoops += wraps;
            }
            _touch();
            _emit('loop-wrap', { poseId, loopId, wraps, loopsCompleted });
            changed = true;
          }
        }
        if (route) {
          const r = routeById.get(route.id);
          const step = r.steps[route.stepIndex];
          if (!step) { _finishRoute('done'); changed = true; continue; }
          if (step.kind === 'pose' && (now - route.stepStartedAt) >= step.holdMs && route.stepLoops >= step.loops) {
            _routeStepAdvance();
            changed = true;
            continue;
          }
          break;
        }
        if (goal) {
          const g = _driveGoal();
          if (g === 'started' || g === 'reached' || g === 'stuck') { changed = true; continue; }
          break;
        }
        if (auto) {
          const node = nodeById.get(poseId);
          if (node && (now - poseEnteredAt) >= Math.max(graph.selection.autoAfterMs, node.minDwellMs || 0)) {
            const candidates = (outgoing.get(poseId) || []).filter((e) => _edgePotential(e, contextTags, true));
            if (candidates.length === 0) {
              if (poseId !== graph.safetyPose) { _fallbackToSafety('no-exit'); changed = true; continue; }
            } else {
              const ready = candidates.filter((e) => _edgeSelectable(e, contextTags, now));
              if (ready.length > 0) {
                const pick = _pickEdge(ready);
                if (pick) {
                  _emit('auto-select', { edgeId: pick.id, poseId, candidates: ready.map((x) => x.id) });
                  _startEdge(pick, { reason: 'auto' });
                  changed = true;
                  continue;
                }
              }
            }
          }
        }
        break;
      }
      return { changed, events: sink };
    } finally {
      tickSink = prevSink;
    }
  }

  function _cmdNow(nowInput) {
    if (paused) return pausedAt;
    const t = _resolveReal(nowInput);
    _advance(t);
    return now;
  }
  function _tickSummary(changed, sink, extra) {
    return {
      ok: true,
      changed: changed === true,
      paused,
      mode,
      poseId,
      loopId,
      edgeId: edge ? edge.id : '',
      routeId: route ? route.id : '',
      goalPoseId: goal ? goal.poseId : '',
      events: sink || [],
      ...(extra && typeof extra === 'object' ? extra : {}),
    };
  }

  // ── 初始化 ──
  if (cap) {
    _enterPose(graph.safetyPose, _resolveLoop(graph.safetyPose, null).id, { reason: 'init', cut: false });
  }

  // ─────────────────────── 公共 API ───────────────────────

  /** 推进到 now（毫秒，单调；回拨会被夹到当前时间）。返回 {ok,changed,paused,mode,poseId,loopId,edgeId,routeId,goalPoseId,events}。 */
  function tick(nowInput) {
    if (!cap) {
      const t = _resolveReal(nowInput);
      if (!paused && t > lastNow) lastNow = t;
      return _tickSummary(false, [], { mode: 'unavailable', available: false });
    }
    if (paused) {
      const t = _resolveReal(nowInput);
      if (t > lastNow) lastNow = t;
      return _tickSummary(false, [], { available: true });
    }
    const t = _resolveReal(nowInput);
    const res = _advance(t);
    return _tickSummary(res.changed, res.events, { available: true });
  }

  /**
   * 请求到达某姿势：不直接跳，沿已验收且当前可用的有向边用 BFS 找最短路径，逐条走过去。
   * 选项：{ now?, force?: 打断当前路线/过渡后执行, reason?, fallback?: false 禁止能力不符回退 }。
   * 能力不匹配 → 回安全姿势并返回 {ok:true,fallback:true,code:'PET_MOTION_CAPABILITY_FALLBACK'}。
   * 无路径 → 非安全姿势回安全姿势（fallback），返回 ok:false code:'PET_MOTION_NO_PATH'。
   */
  function requestPose(poseIdInput, reqOpts) {
    const ro = isObject(reqOpts) ? reqOpts : {};
    if (paused) return motionFail('PET_MOTION_PAUSED', '动作图已暂停', '先 resume() 再请求姿势', { poseId: String(poseIdInput || '') });
    const t = _cmdNow(ro.now);
    if (!cap) return motionFail('PET_MOTION_CAPABILITY', `当前形态 ${form} 没有动作图能力`, '用 setForm 切到有能力的形态，或走旧行为', { form, poseId: String(poseIdInput || '') });
    const pid = String(poseIdInput === undefined || poseIdInput === null ? '' : poseIdInput);
    const node = nodeById.get(pid);
    if (!node) {
      return motionFail('PET_MOTION_UNKNOWN_POSE', `未知姿势：${pid || '（空）'}`, `可用姿势：${[...cap.poses].join('/')}`, { poseId: pid, form });
    }
    if (!cap.poses.has(pid)) {
      if (ro.fallback === false) {
        return motionFail('PET_MOTION_CAPABILITY', `形态 ${form} 不支持姿势 ${pid}`, '换形态或选当前形态支持的姿势', { form, poseId: pid });
      }
      if (goal) _clearGoal('capability');
      if (mode === 'edge' || route) {
        _interruptInternal('capability', { hard: true, code: 'PET_MOTION_CAPABILITY_FALLBACK' });
        _emit('fallback', { reason: 'capability', fromPose: lastInterrupt && lastInterrupt.from ? lastInterrupt.from.poseId : '', toPose: graph.safetyPose, requestedPose: pid });
      } else if (poseId !== graph.safetyPose) {
        _fallbackToSafety('capability', { requestedPose: pid });
      } else {
        _touch();
        _emit('fallback', { reason: 'capability', fromPose: poseId, toPose: poseId, requestedPose: pid, noop: true });
      }
      return {
        ok: true, fallback: true, code: 'PET_MOTION_CAPABILITY_FALLBACK',
        requestedPose: pid, poseId, loopId, form, reason: 'capability', error: `形态 ${form} 不支持姿势 ${pid}，停在安全姿势 ${poseId}`, hint: '补该形态素材/能力，或换形态',
      };
    }
    if (mode === 'edge' || route) {
      if (ro.force !== true) {
        return motionFail('PET_MOTION_BUSY', '正在走过渡或路线，不能直接改去别的姿势', '等它结束；或传 force:true / 先 interrupt(reason,{force:true})', { poseId: pid, mode, routeId: route ? route.id : '' });
      }
      _interruptInternal(String(ro.reason || 'override'), { hard: true });
    }
    if (goal) _clearGoal('replaced');
    if (poseId === pid) {
      if (ro.restart === true) _enterPose(pid, _resolveLoop(pid, null).id, { reason: 'request-restart', cut: true });
      return { ok: true, already: true, changed: ro.restart === true, poseId, loopId, goalPoseId: '' };
    }
    const path = _findPath(poseId, pid, contextTags);
    if (!path || path.length === 0) {
      const fromPose = poseId;
      if (fromPose === graph.safetyPose) {
        return motionFail('PET_MOTION_NO_PATH', `没有从 ${fromPose} 到 ${pid} 的已验收有向边路径`, '可改走命名路线，或补上中间节点/边', { poseId: pid, fromPose, goalPoseId: '' });
      }
      _fallbackToSafety('no-path', { requestedPose: pid });
      return motionFail('PET_MOTION_NO_PATH', `没有从 ${fromPose} 到 ${pid} 的已验收有向边路径`, `已回安全姿势 ${graph.safetyPose}；可改走命名路线或补边`, { poseId: pid, fromPose, fallback: true, goalPoseId: '' });
    }
    goal = { poseId: pid, requestedAt: t, reason: String(ro.reason || 'request') };
    _touch();
    _emit('goal-set', { poseId: pid, path: path.map((e) => e.id) });
    const drive = _driveGoal();
    return {
      ok: true, goalPoseId: goal ? goal.poseId : pid, requestedPose: pid, poseId,
      path: path.map((e) => e.id),
      startedEdgeId: mode === 'edge' && edge ? edge.id : '',
      waiting: drive === 'wait',
    };
  }

  /**
   * 启动命名路线（小剧场）。选项：{ now?, entry?: 'require'|'cut', force?: 打断当前过渡/路线, ignoreCooldown?, reason? }。
   * 默认要求当前就在路线入口姿势（否则 PET_ROUTE_WRONG_START）；entry:'cut' 允许渲染层淡切到入口（cut 事件，不冒充边）。
   */
  function startRoute(routeIdInput, startOpts) {
    const ro = isObject(startOpts) ? startOpts : {};
    if (paused) return motionFail('PET_MOTION_PAUSED', '动作图已暂停', '先 resume() 再启动路线', { routeId: String(routeIdInput || '') });
    const t = _cmdNow(ro.now);
    if (!cap) return motionFail('PET_MOTION_CAPABILITY', `当前形态 ${form} 没有动作图能力`, '用 setForm 切到有能力的形态，或走旧行为', { form, routeId: String(routeIdInput || '') });
    const rid = String(routeIdInput === undefined || routeIdInput === null ? '' : routeIdInput);
    const r = routeById.get(rid);
    if (!r) return motionFail('PET_MOTION_UNKNOWN_ROUTE', `未知路线：${rid || '（空）'}`, `可用路线：${graph.routes.map((x) => x.id).join('/') || '（无）'}`, { routeId: rid });
    if ((mode === 'edge' || route) && ro.force !== true) {
      return motionFail('PET_MOTION_BUSY', '已有过渡或路线在走', '等它结束；或传 force:true / 先 interrupt(reason,{force:true})', { routeId: rid });
    }
    const unsupported = _routeUnsupportedReason(r, cap);
    if (unsupported) {
      return motionFail('PET_ROUTE_UNAVAILABLE', `当前形态 ${form} 缺少路线 ${rid} 的素材：${unsupported}`, '换有该路线能力的形态/后端，或选别的路线', { routeId: rid, form, detail: unsupported });
    }
    const readyAt = routeReadyAt.get(rid) || 0;
    if (readyAt > t && ro.ignoreCooldown !== true) {
      return motionFail('PET_ROUTE_COOLDOWN', `路线 ${rid} 还在冷却`, `等到 ${readyAt}（还有 ${readyAt - t}ms）再试`, { routeId: rid, readyAt, remainingMs: readyAt - t });
    }
    if ((mode === 'edge' || route) && ro.force === true) {
      if (r.entryPose !== graph.safetyPose && ro.entry !== 'cut') {
        return motionFail('PET_ROUTE_WRONG_START', `路线 ${rid} 要从 ${r.entryPose} 开始；打断当前动作后会回到 ${graph.safetyPose}`, `传 force:true 时请同时传 entry:'cut'，或先 requestPose('${r.entryPose}') 等到达后再启动`, { routeId: rid, entryPose: r.entryPose, currentPose: poseId });
      }
      _interruptInternal('override', { hard: true });
    }
    let entryCut = false;
    if (poseId !== r.entryPose) {
      if (ro.entry === 'cut') {
        if (goal) _clearGoal('route-entry');
        mode = 'pose';
        edge = null;
        _enterPose(r.entryPose, r.steps[0].loop || nodeById.get(r.entryPose).defaultLoopId, { reason: 'route-entry', cut: true });
        entryCut = true;
      } else {
        return motionFail('PET_ROUTE_WRONG_START', `路线 ${rid} 要从 ${r.entryPose} 开始，当前在 ${poseId}`, `先 requestPose('${r.entryPose}')，或传 entry:'cut'（渲染层淡切到入口，不冒充已验收边）`, { routeId: rid, entryPose: r.entryPose, currentPose: poseId });
      }
    }
    if (goal) _clearGoal('route-start');
    resumable = null;
    route = { id: rid, stepIndex: 0, repeatIndex: 0, startedAt: t, stepStartedAt: t, stepLoops: 0 };
    _touch();
    _emit('route-start', {
      routeId: rid, entryPose: r.entryPose, endPose: r.endPose, repeat: r.repeat,
      steps: r.steps.length, reason: String(ro.reason || 'request'),
    });
    const first = r.steps[0];
    if (first && first.kind === 'pose') {
      _setLoop(first.loop || nodeById.get(first.pose).defaultLoopId, 'route');
      const node = nodeById.get(first.pose);
      _emit('route-step', {
        routeId: rid, stepIndex: 0, repeatIndex: 0, kind: 'pose',
        poseId: first.pose, loopId: first.loop || node.defaultLoopId,
      });
    }
    _advance(now);
    return {
      ok: true, routeId: rid, entryPose: r.entryPose, endPose: r.endPose, repeat: r.repeat, steps: r.steps.length,
      entryCut, startedEdgeId: mode === 'edge' && edge ? edge.id : '', ended: route === null,
    };
  }

  /** 打断：硬原因（HARD_INTERRUPT_REASONS）或 force:true 永远立即生效；其它软打断受当前节点/边/路线 interruptible 与 interruptAfterMs 约束。 */
  function interrupt(reasonInput, optsInput) {
    const io = isObject(optsInput) ? optsInput : {};
    if (!cap) return motionFail('PET_MOTION_CAPABILITY', `当前形态 ${form} 没有动作图能力，没有可打断的动作`, '无需打断；宿主走旧行为', { form });
    const reason = String(reasonInput === undefined || reasonInput === null || reasonInput === '' ? 'override' : reasonInput);
    const hard = io.force === true || HARD_INTERRUPT_REASONS.includes(reason);
    if (!paused) {
      if (io.now !== undefined) {
        const t = Number(io.now);
        if (Number.isFinite(t)) _advance(t);
      } else if (nowHook) _cmdNow(undefined);
    }
    return _interruptDecision(reason, hard, io);
  }

  /** 恢复最近一次被打断/超时的命名路线：从安全姿势淡切回路线入口、从第 0 步重播（不悬空）。 */
  function resumeInterrupted(resumeOpts) {
    const ro = isObject(resumeOpts) ? resumeOpts : {};
    if (paused) return motionFail('PET_MOTION_PAUSED', '动作图已暂停', '先 resume() 再恢复路线');
    _cmdNow(ro.now);
    if (!resumable) return motionFail('PET_MOTION_NOTHING_TO_RESUME', '没有可恢复的被打断路线', '只有被硬打断/超时的命名路线才会留下可恢复记录');
    if (!cap) return motionFail('PET_MOTION_CAPABILITY', `当前形态 ${form} 没有动作图能力`, '切回有能力的形态再恢复', { form });
    if (mode === 'edge' || route) return motionFail('PET_MOTION_BUSY', '已有过渡或路线在走', '等它结束或先打断', { routeId: route ? route.id : '' });
    const info = resumable;
    const res = startRoute(info.routeId, { entry: 'cut', reason: 'resume', ignoreCooldown: true });
    if (!res.ok) return res;
    return { ...res, resumed: true, resumedRouteId: info.routeId, resumedFrom: { stepIndex: info.stepIndex, repeatIndex: info.repeatIndex, reason: info.reason }, restartFromStep: 0 };
  }

  /** 暂停计时（隐藏/临时挂起）：暂停期间 tick 不推进任何计时、不读 rng；resume 时平移所有时间戳，暂停时长不计入。 */
  function pause(reason) {
    if (!cap) return motionFail('PET_MOTION_IDLE', '当前形态没有动作图，无需暂停', '');
    if (paused) return { ok: true, already: true, paused: true, pausedAt, reason: pauseReason };
    paused = true;
    pausedAt = now;
    pauseReason = String(reason || 'paused');
    _touch();
    _emit('pause', { reason: pauseReason });
    return { ok: true, paused: true, pausedAt, reason: pauseReason };
  }

  /** 恢复计时（与 pause 配对）；不是恢复路线，路线恢复用 resumeInterrupted()。nowInput 可显式给解除时刻（缺省用注入时钟/上次 tick 的真实时间）。 */
  function resume(resumeReason, nowInput) {
    if (!paused) return motionFail('PET_MOTION_NOT_PAUSED', '当前没有暂停', '只有 pause() 之后才能 resume()');
    const t = Math.max(_resolveReal(nowInput), pausedAt);
    const delta = t - pausedAt;
    const shift = (value) => (Number.isFinite(value) ? value + delta : value);
    if (edge) { edge.startedAt = shift(edge.startedAt); edge.endsAt = shift(edge.endsAt); }
    if (route) { route.startedAt = shift(route.startedAt); route.stepStartedAt = shift(route.stepStartedAt); }
    if (goal) goal.requestedAt = shift(goal.requestedAt);
    poseEnteredAt = shift(poseEnteredAt);
    loopStartedAt = shift(loopStartedAt);
    for (const [k, v] of edgeReadyAt) edgeReadyAt.set(k, shift(v));
    for (const [k, v] of routeReadyAt) routeReadyAt.set(k, shift(v));
    if (lastInterrupt) { lastInterrupt.at = shift(lastInterrupt.at); if (lastInterrupt.from && Number.isFinite(lastInterrupt.from.at)) lastInterrupt.from.at = shift(lastInterrupt.from.at); }
    if (resumable) resumable.at = shift(resumable.at);
    now = Math.max(pausedAt, t);
    if (now > lastNow) lastNow = now;
    paused = false;
    const prevReason = pauseReason;
    pauseReason = '';
    _touch();
    _emit('resume', { reason: String(resumeReason || 'resume'), pausedMs: delta });
    return { ok: true, paused: false, pausedMs: delta, now, reason: String(resumeReason || 'resume'), pauseReason: prevReason };
  }

  /** 切换形态/后端。能力不匹配时：边/路线/姿势不可用 → 硬打断（form-change）淡切回安全姿势；仅循环不可用 → 换到可用循环。 */
  function setForm(nextForm, formOpts) {
    const fo = isObject(formOpts) ? formOpts : {};
    const nf = String(nextForm === undefined || nextForm === null ? '' : nextForm);
    if (!FORM_RE.test(nf)) return motionFail('PET_MOTION_BAD_FORM', `形态 id 非法：${nf || '（空）'}`, '形态 id 形如 flash / pro / whale（小写字母开头，a-z0-9-）', { form: nf });
    if (nf === form) return { ok: true, form, changed: false, available: Boolean(cap), fallback: false, poseId };
    if (!paused) _cmdNow(fo.now);
    const fromForm = form;
    const fromPose = poseId;
    form = nf;
    cap = capFor(nf);
    if (!cap) {
      if (edge) {
        const e = edgeById.get(edge.id);
        if (e && e.cooldownMs > 0) edgeReadyAt.set(e.id, now + e.cooldownMs);
        if (e) _emit('edge-end', { edgeId: e.id, from: e.from, to: e.to, completed: false, durationMs: e.durationMs, reason: 'form-change' });
        edge = null;
      }
      if (route) _finishRoute('interrupted');
      if (goal) _clearGoal('form-change');
      mode = 'unavailable';
      poseId = '';
      loopId = '';
      loopsCompleted = 0;
      _touch();
      _emit('form-change', { from: fromForm, to: nf, changed: true, available: false, fallback: false });
      _emit('capability-unavailable', { form: nf });
      return { ok: true, form: nf, changed: true, available: false, fallback: false, poseId: '', loopId: '' };
    }
    if (mode === 'unavailable' || !poseId) {
      mode = 'pose';
      _enterPose(graph.safetyPose, _resolveLoop(graph.safetyPose, null).id, { reason: 'form-change', cut: true });
      _touch();
      _emit('form-change', { from: fromForm, to: nf, changed: true, available: true, fallback: false });
      return { ok: true, form: nf, changed: true, available: true, fallback: false, poseId, loopId };
    }
    const edgeOk = !edge || (cap.edges.has(edge.id) && cap.poses.has(edgeById.get(edge.id).from) && cap.poses.has(edgeById.get(edge.id).to));
    const routeOk = !route || (cap.routes.has(route.id) && !_routeUnsupportedReason(routeById.get(route.id), cap));
    const poseOk = cap.poses.has(poseId);
    let fallback = false;
    if (!edgeOk || !routeOk || !poseOk) {
      fallback = true;
      _interruptInternal('form-change', { hard: true });
      _emit('fallback', { reason: 'form-change', fromPose, toPose: poseId, requestedPose: fromPose, fromForm, toForm: nf });
    } else if (route) {
      const r = routeById.get(route.id);
      const step = r.steps[route.stepIndex];
      if (!cap.loops.has(loopId)) {
        let want = _resolveLoop(poseId, null).id;
        if (step && step.kind === 'pose' && step.loop && cap.loops.has(step.loop)) want = step.loop;
        _setLoop(want, 'form-change');
      }
    } else if (!cap.loops.has(loopId)) {
      _setLoop(_resolveLoop(poseId, null).id, 'form-change');
    }
    _emit('form-change', { from: fromForm, to: nf, changed: true, available: true, fallback });
    return { ok: true, form: nf, changed: true, available: true, fallback, poseId, loopId };
  }

  function setAuto(enabled) {
    auto = enabled === true;
    return { ok: true, auto };
  }
  function setContext(tagsInput) {
    contextTags = normalizeTags(Array.isArray(tagsInput) ? tagsInput : (isObject(tagsInput) ? tagsInput.tags : []));
    return { ok: true, context: contextTags.slice() };
  }

  /** 当前姿势当前可选的自动出边（已应用能力/条件/冷却/权重；不含 avoidRepeat 与优先级过滤）。 */
  function availableEdges(edgeOpts) {
    const eo = isObject(edgeOpts) ? edgeOpts : {};
    if (!cap) return motionFail('PET_MOTION_CAPABILITY', `当前形态 ${form} 没有动作图能力`, '用 setForm 切到有能力的形态', { form });
    const t = _effectiveNow(eo.now);
    const tags = _tagsOf(eo.context);
    const base = {
      ok: true, poseId, mode, routeId: route ? route.id : '', at: t,
      blocked: route ? 'route' : (mode !== 'pose' ? 'edge' : ''),
      candidates: [], edges: [], rejected: [],
    };
    if (mode !== 'pose' || route) return base;
    const wantTag = typeof eo.tag === 'string' && eo.tag ? eo.tag : '';
    for (const e of outgoing.get(poseId) || []) {
      const reasons = _edgeReasons(e, tags, t);
      if (wantTag && !e.tags.includes(wantTag)) reasons.push('tag');
      if (reasons.length === 0) {
        base.candidates.push({ id: e.id, from: e.from, to: e.to, weight: e.weight, priority: e.priority, tags: e.tags.slice() });
        base.edges.push(e.id);
      } else {
        base.rejected.push({ id: e.id, reasons });
      }
    }
    return base;
  }

  /** 纯查询：按 avoidRepeat → 优先级分层 → 权重随机 从当前可选出边里选一条（会消耗 rng 一次）。不改变状态。 */
  function selectEdge(edgeOpts) {
    const eo = isObject(edgeOpts) ? edgeOpts : {};
    const avail = availableEdges(eo);
    if (!avail.ok) return avail;
    if (avail.blocked) {
      return motionFail('PET_MOTION_NO_EDGE', `现在不在姿势循环中（${avail.blocked === 'route' ? '路线进行中' : '过渡中'}），没有自动出边`, '等过渡走完，或路线结束后再选', { poseId, mode, blocked: avail.blocked });
    }
    const wantTag = typeof eo.tag === 'string' && eo.tag ? eo.tag : '';
    const ids = new Set(avail.edges);
    let pool = graph.edges.filter((e) => ids.has(e.id));
    if (wantTag) pool = pool.filter((e) => e.tags.includes(wantTag));
    if (pool.length === 0) {
      return motionFail('PET_MOTION_NO_EDGE', `姿势 ${poseId} 当前没有可用出边`, '检查能力、条件（when/context）、冷却或补边', { poseId, rejected: avail.rejected });
    }
    // 每次调用允许 options.rng 覆盖（测试注入）
    const localRng = typeof eo.rng === 'function' ? eo.rng : rngHook;
    const pick = _pickEdge(pool, localRng);
    if (!pick) return motionFail('PET_MOTION_NO_EDGE', `姿势 ${poseId} 的可选出边权重合计为 0`, '提高 weight 或检查 when 条件', { poseId });
    return { ok: true, edgeId: pick.id, edge: { ...pick, tags: pick.tags.slice(), when: cloneWhen(pick.when) }, candidates: pool.map((e) => e.id), poseId };
  }
  /** 当前可启动的命名路线（入口=当前姿势；能力、when、冷却、weight>0 均满足）。 */
  function availableRoutes(routeOpts) {
    const ro = isObject(routeOpts) ? routeOpts : {};
    if (!cap) return [];
    const t = _effectiveNow(ro.now);
    const tags = _tagsOf(ro.context);
    const explicitEntry = ro.entryPose !== undefined;
    const inPose = mode === 'pose' && !route;
    if (!explicitEntry && !inPose) return [];
    const entry = explicitEntry ? String(ro.entryPose) : poseId;
    const out = [];
    for (const r of graph.routes) {
      if (r.entryPose !== entry) continue;
      if (!cap.routes.has(r.id)) continue;
      if (_routeUnsupportedReason(r, cap)) continue;
      if ((routeReadyAt.get(r.id) || 0) > t) continue;
      if (!ro.includeZeroWeight && !(r.weight > 0)) continue;
      if (r.when) {
        const reasonsForWhen = _whenReasons(r.when, tags, inPose && entry === poseId ? Math.max(0, t - poseEnteredAt) : 0);
        if (reasonsForWhen.length > 0) continue;
        if (r.when.minIdleMs !== undefined && !(inPose && entry === poseId)) continue;
        if (r.when.minLoops !== undefined && !(inPose && entry === poseId)) continue;
        if (r.when.maxIdleMs !== undefined && !(inPose && entry === poseId)) continue;
      }
      out.push(_routePublic(r));
    }
    return out;
  }
  function _routePublic(r) {
    return {
      id: r.id, label: r.label, entryPose: r.entryPose, endPose: r.endPose, repeat: r.repeat,
      weight: r.weight, priority: r.priority, cooldownMs: r.cooldownMs, timeoutMs: r.timeoutMs,
      tags: r.tags.slice(), steps: r.steps.map((s) => ({ ...s })),
    };
  }
  /** 纯查询：从当前可启动路线里按优先级分层 + 权重随机选一条（消耗 rng 一次）。不启动。 */
  function selectRoute(routeOpts) {
    const ro = isObject(routeOpts) ? routeOpts : {};
    const list = availableRoutes({ ...ro, includeZeroWeight: false });
    if (list.length === 0) {
      return motionFail('PET_MOTION_NO_ROUTE', '当前没有可选的命名路线', '检查路线能力、入口姿势、when 条件与冷却', { entryPose: ro.entryPose !== undefined ? String(ro.entryPose) : poseId, poseId });
    }
    let pool = list.slice();
    let best = -Infinity;
    for (const r of pool) if (r.priority > best) best = r.priority;
    pool = pool.filter((r) => r.priority === best);
    let total = 0;
    for (const r of pool) total += r.weight;
    let roll = Number(typeof ro.rng === 'function' ? ro.rng() : rngHook());
    if (!Number.isFinite(roll)) roll = 0;
    roll = Math.min(Math.max(roll, 0), 0.9999999999999999);
    let acc = 0;
    let pick = pool[pool.length - 1];
    for (const r of pool) {
      acc += r.weight;
      if (roll * total < acc) { pick = r; break; }
    }
    return { ok: true, routeId: pick.id, route: _routePublic(pick), candidates: pool.map((r) => r.id), entryPose: pick.entryPose };
  }

  function _sortedCooldowns(map, at) {
    const out = {};
    const keys = [...map.keys()].filter((k) => map.get(k) > at).sort();
    for (const k of keys) out[k] = map.get(k);
    return out;
  }

  /** 纯只读快照（不推进状态机）。传 now 只影响 elapsed/remaining 的计算，不触发边完成/超时。 */
  function snapshot(nowInput) {
    let at = now;
    if (!paused && nowInput !== undefined && nowInput !== null) {
      const n = Number(nowInput);
      if (Number.isFinite(n)) at = Math.max(now, n);
    }
    const routeDoc = route ? routeById.get(route.id) : null;
    const step = route && routeDoc ? routeDoc.steps[route.stepIndex] : null;
    const edgeDoc = edge ? edgeById.get(edge.id) : null;
    return {
      graphId: graph.id,
      graphRev: graph.rev,
      form,
      available: Boolean(cap),
      mode,
      safetyPose: graph.safetyPose,
      poseId,
      loopId,
      poseEnteredAt: poseId ? poseEnteredAt : 0,
      loopStartedAt: loopId ? loopStartedAt : 0,
      loopsCompleted: poseId ? loopsCompleted : 0,
      poseElapsedMs: poseId ? Math.max(0, at - poseEnteredAt) : 0,
      edgeId: edge ? edge.id : '',
      edgeFrom: edgeDoc ? edgeDoc.from : '',
      edgeTo: edgeDoc ? edgeDoc.to : '',
      edgeStartedAt: edge ? edge.startedAt : 0,
      edgeDurationMs: edge ? edge.durationMs : 0,
      edgeElapsedMs: edge ? Math.max(0, at - edge.startedAt) : 0,
      edgeRemainingMs: edge ? Math.max(0, edge.endsAt - at) : 0,
      edgeReason: edge ? edge.reason : '',
      routeId: route ? route.id : '',
      routeStepIndex: route ? route.stepIndex : -1,
      routeStepKind: step ? step.kind : '',
      routeRepeatIndex: route ? route.repeatIndex : 0,
      routeRepeat: routeDoc ? routeDoc.repeat : 0,
      routeStartedAt: route ? route.startedAt : 0,
      routeStepStartedAt: route ? route.stepStartedAt : 0,
      routeElapsedMs: route ? Math.max(0, at - route.startedAt) : 0,
      routeRemainingMs: route && routeDoc.timeoutMs > 0 ? Math.max(0, route.startedAt + routeDoc.timeoutMs - at) : 0,
      routeStepLoops: route ? route.stepLoops : 0,
      goalPoseId: goal ? goal.poseId : '',
      lastEdgeId,
      lastEdgeFrom,
      lastEdgeTo,
      lastInterrupt: lastInterrupt ? { reason: lastInterrupt.reason, hard: lastInterrupt.hard, at: lastInterrupt.at, code: lastInterrupt.code, from: { ...lastInterrupt.from } } : null,
      resumable: resumable ? { ...resumable } : null,
      cooldowns: {
        edges: _sortedCooldowns(edgeReadyAt, at),
        routes: _sortedCooldowns(routeReadyAt, at),
      },
      auto,
      paused,
      pausedAt: paused ? pausedAt : 0,
      pauseReason: paused ? pauseReason : '',
      context: contextTags.slice(),
      clock: now,
      at,
      revision,
      seq,
    };
  }

  function takeEvents() {
    return buffered.splice(0, buffered.length);
  }

  return {
    tick,
    requestPose,
    startRoute,
    interrupt,
    resumeInterrupted,
    pause,
    resume,
    setForm,
    setAuto,
    setContext,
    availableEdges,
    selectEdge,
    availableRoutes,
    selectRoute,
    snapshot,
    takeEvents,
    statusFields: () => motionStatusFields(snapshot()),
  };
}

/** 纯字段映射：给宿主 pet.status / 手机同步做 `motion` 子对象（只增字段，确定性、可 JSON 序列化）。 */
export function motionStatusFields(snap) {
  const s = isObject(snap) ? snap : {};
  return {
    graphId: typeof s.graphId === 'string' ? s.graphId : '',
    graphRev: s.graphRev === undefined || s.graphRev === null ? '' : s.graphRev,
    available: s.available === true,
    mode: typeof s.mode === 'string' ? s.mode : '',
    poseId: typeof s.poseId === 'string' ? s.poseId : '',
    loopId: typeof s.loopId === 'string' ? s.loopId : '',
    edgeId: typeof s.edgeId === 'string' ? s.edgeId : '',
    routeId: typeof s.routeId === 'string' ? s.routeId : '',
    routeStepIndex: Number.isInteger(s.routeStepIndex) ? s.routeStepIndex : -1,
    goalPoseId: typeof s.goalPoseId === 'string' ? s.goalPoseId : '',
    auto: s.auto === true,
    paused: s.paused === true,
    revision: Number.isFinite(s.revision) ? s.revision : 0,
  };
}

const api = {
  MOTION_GRAPH_SCHEMA,
  MOTION_GRAPH_KIND,
  HARD_INTERRUPT_REASONS,
  MOTION_DEFAULTS,
  validateGraph,
  describeGraphErrors,
  normalizeGraph,
  graphCatalog,
  parseLegacyChainMotion,
  legacyChainMotionIds,
  poseMotionId,
  routeMotionId,
  resolveLegacyChain,
  resolveMotionCall,
  createSeededRng,
  createMotionEngine,
  motionStatusFields,
};

export default api;
