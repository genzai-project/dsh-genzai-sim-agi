/**
 * @file src/mobile/pet-motion-assets.js
 * @role P72-S7 手机端「统一动作图素材包」服务端契约（Node-only；不进 `/m/shared/`，浏览器不加载本文件）：
 *       校验动作图 manifest（`genzai.pet-motion-mobile`）、派生内容版本、生成给手机的公开视图
 *       （graph 里的 src 改写成 `asset:<entryId>` 不透明引用，去掉内部 file/绝对路径/来源），
 *       以及 compact 摘要。素材本身仍是旧 `genzai-mobile-pet` 缓存里的普通条目（按 id 走既有加密下载）。
 * @exports PET_MOTION_SCHEMA, PET_MOTION_KIND, PET_MOTION_PACK_ID, PET_MOTION_VERSION_RE,
 *          PET_MOTION_MAX_FILE_BYTES, PET_MOTION_MAX_TOTAL_BYTES, PET_MOTION_MAX_ENTRIES,
 *          PET_MOTION_MAX_MANIFEST_BYTES, PET_MOTION_ROLES, petMotionSha256, petMotionVersionOf,
 *          motionEntryMaps, motionFileOk, validatePetMotionManifest, publicPetMotionManifest, petMotionSummary
 * @depends node:crypto；S1 动作图内核（CJS 生成物，只做结构与交叉校验）
 * @note ① 旧 `manifest.json`（genzai-pet-assets：pro/flash 帧包 + 鲸鱼）保持原样不动；动作图素材放
 *       `<数据根>/mobile/pet-assets/motion/`（自己一份 manifest.json），由读取器合并进 `pet.assets` 的 `motion` 字段；
 *       旧客户端忽略新字段。② 单文件上限沿用下载服务的 2MB；总量上限只约束 manifest/缓存预算，手机按需下载。
 */
import crypto from 'node:crypto';
import mg from '../../plugins/dsh-genzai-sim-agi/pet-app/src/motion-graph.js';

export const PET_MOTION_SCHEMA = 1;
export const PET_MOTION_KIND = 'genzai.pet-motion-mobile';
export const PET_MOTION_PUBLIC_KIND = 'genzai.pet-motion-public';
export const PET_MOTION_PACK_ID = 'genzai-motion-assets';
export const PET_MOTION_VERSION_RE = /^petm-v1-[a-f0-9]{12}$/;
/** 与下载服务 `PET_ASSET_MAX_FILE_BYTES` 同口径（为什么：`/m/api/download {petAsset}` 硬顶 2MB）。 */
export const PET_MOTION_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 动作图整包预算（手机只按需下载；12 姿态 + 边/循环的预算上限）。 */
export const PET_MOTION_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
export const PET_MOTION_MAX_ENTRIES = 128;
export const PET_MOTION_MAX_MANIFEST_BYTES = 1024 * 1024;
export const PET_MOTION_ROLES = Object.freeze(['anchor', 'loop', 'edge']);
const ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const ENTRY_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
const SHA_RE = /^[a-f0-9]{64}$/;
const FORM_RE = /^[a-z][a-z0-9-]{0,15}$/;
const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const FILE_EXT = Object.freeze({ png: 'image/png', webm: 'video/webm' });

function fail(error, code = 'PET_MOTION_MANIFEST_INVALID') {
  return { ok: false, code, error: String(error ?? '动作图素材清单校验失败'), hint: '在电脑上重新生成手机动作图素材后再试' };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function isInt(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function shortString(value, max, re) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && re.test(value);
}

/** SHA-256 hex（小写）；接受 Buffer/Uint8Array/string。 */
export function petMotionSha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** 内部相对文件路径：2–5 段 posix 安全段，扩展名只允许 png/webm（不允许 .. / 盘符 / 反斜杠）。 */
export function motionFileOk(file) {
  const text = String(file ?? '');
  if (!text || text.length > 140 || text.includes('\\') || text.startsWith('/') || text.includes(':')) return false;
  const parts = text.split('/');
  if (parts.length < 2 || parts.length > 5) return false;
  for (const part of parts) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) || part === '.' || part === '..') return false;
  }
  const ext = parts[parts.length - 1].split('.').pop().toLowerCase();
  return Object.prototype.hasOwnProperty.call(FILE_EXT, ext);
}

/** 内容版本：graphId#graphRev + entries（按 id 排序的 id:sha256）→ petm-v1-<12hex>。 */
export function petMotionVersionOf(graphId, graphRev, entries) {
  const rows = (Array.isArray(entries) ? entries : [])
    .map((entry) => `${String(entry?.id ?? '')}:${String(entry?.sha256 ?? '')}`)
    .sort();
  const seed = `${String(graphId ?? '')}#${String(graphRev ?? '')}\n${rows.join('\n')}`;
  return `petm-v1-${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 12)}`;
}

/** 条目索引（服务端公开视图/手机运行时映射共用同一份语义：role + poseId/loopId/edgeId）。 */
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
    if (row.role === 'anchor' && typeof row.poseId === 'string') anchors.set(row.poseId, row);
    if (row.role === 'loop' && typeof row.loopId === 'string') loops.set(row.loopId, row);
    if (row.role === 'edge' && typeof row.edgeId === 'string') edges.set(row.edgeId, row);
  }
  return { byId, anchors, loops, edges };
}

/**
 * 校验动作图素材 manifest：结构、上限、版本、交叉引用（graph nodes/loops/edges 与 entries 一一对应）。
 * @returns {{ok:true, manifest:object}|{ok:false, code:string, error:string, hint:string}}
 */
export function validatePetMotionManifest(raw) {
  const src = asObject(raw);
  if (!src) return fail('manifest 不是对象');
  if (src.schema !== PET_MOTION_SCHEMA) return fail('manifest schema 不支持');
  if (src.kind !== PET_MOTION_KIND) return fail('manifest kind 不对');
  if (src.id !== PET_MOTION_PACK_ID) return fail('素材包 id 不对');
  if (typeof src.version !== 'string' || !PET_MOTION_VERSION_RE.test(src.version)) return fail('版本格式不对');
  if (typeof src.generatedAt !== 'string' || !Number.isFinite(Date.parse(src.generatedAt))) return fail('generatedAt 不对');
  if (typeof src.form !== 'string' || !FORM_RE.test(src.form)) return fail('form 不合法');
  for (const key of ['packId', 'packVersion']) {
    if (typeof src[key] !== 'string' || !TOKEN_RE.test(src[key]) || src[key].length > 64) return fail(`${key} 不合法`);
  }
  if (typeof src.graphId !== 'string' || !TOKEN_RE.test(src.graphId)) return fail('graphId 不合法');
  if (typeof src.graphRev !== 'string' || !src.graphRev || src.graphRev.length > 64) return fail('graphRev 不合法');
  if (!Array.isArray(src.entries) || src.entries.length === 0 || src.entries.length > PET_MOTION_MAX_ENTRIES) {
    return fail('素材条目数不对');
  }
  const ids = new Set();
  const entries = [];
  let totalBytes = 0;
  for (const item of src.entries) {
    const entry = asObject(item);
    if (!entry) return fail('素材条目不是对象');
    if (typeof entry.id !== 'string' || !ENTRY_ID_RE.test(entry.id)) return fail('素材条目 id 不合法');
    if (ids.has(entry.id)) return fail('素材条目 id 重复');
    if (!PET_MOTION_ROLES.includes(entry.role)) return fail('素材 role 不合法');
    if (entry.form !== src.form) return fail('素材条目形态与包不一致');
    if (entry.kind !== 'video' && entry.kind !== 'image') return fail('素材类型不合法');
    if (!motionFileOk(entry.file)) return fail('素材内部文件路径不合法');
    const ext = String(entry.file).split('.').pop().toLowerCase();
    if (FILE_EXT[ext] !== entry.mime) return fail('素材类型与扩展名不一致');
    if ((entry.kind === 'video') !== (entry.mime === 'video/webm')) return fail('素材 kind 与 mime 不一致');
    if (!isInt(entry.bytes, 1, PET_MOTION_MAX_FILE_BYTES)) return fail('素材条目大小超限');
    if (typeof entry.sha256 !== 'string' || !SHA_RE.test(entry.sha256)) return fail('素材 sha256 不合法');
    if (entry.role === 'anchor' && (typeof entry.poseId !== 'string' || !ID_RE.test(entry.poseId))) return fail('anchor 缺 poseId');
    if (entry.role === 'loop' && (typeof entry.loopId !== 'string' || !ID_RE.test(entry.loopId))) return fail('loop 缺 loopId');
    if (entry.role === 'edge' && (typeof entry.edgeId !== 'string' || !ID_RE.test(entry.edgeId))) return fail('edge 缺 edgeId');
    if (entry.label !== undefined && (typeof entry.label !== 'string' || entry.label.length > 40)) return fail('label 不合法');
    if (entry.durationMs !== undefined && (!Number.isFinite(entry.durationMs) || entry.durationMs <= 0 || entry.durationMs > 600000)) return fail('durationMs 不合法');
    if (entry.loop !== undefined && typeof entry.loop !== 'boolean') return fail('loop 不合法');
    if (entry.loopKind !== undefined && !['cycle', 'static'].includes(String(entry.loopKind))) return fail('loopKind 不合法');
    ids.add(entry.id);
    entries.push(entry);
    totalBytes += entry.bytes;
  }
  if (totalBytes > PET_MOTION_MAX_TOTAL_BYTES) return fail('动作图素材总体积超限');
  if (src.version !== petMotionVersionOf(src.graphId, src.graphRev, entries)) return fail('版本与内容不一致');

  const graphRaw = asObject(src.graph);
  if (!graphRaw) return fail('缺少动作图 graph');
  const graphCheck = mg.validateGraph(graphRaw);
  if (!graphCheck.ok) return fail(`graph 不合法：${String(graphCheck.errors?.[0]?.code || 'GRAPH_INVALID')}`);
  if (String(graphRaw.id) !== src.graphId) return fail('graphId 与 graph 不一致');
  if (String(graphRaw.rev ?? '') !== src.graphRev) return fail('graphRev 与 graph 不一致');
  const graph = mg.normalizeGraph(graphRaw);
  const maps = motionEntryMaps({ entries });
  const poseIds = new Set(graph.nodes.map((node) => node.id));
  const loopIds = new Set();
  for (const node of graph.nodes) for (const loop of node.loops) loopIds.add(loop.id);
  const edgeIds = new Set(graph.edges.map((edge) => edge.id));
  for (const entry of entries) {
    if (entry.role === 'anchor' && !poseIds.has(entry.poseId)) return fail('anchor 指向不存在的姿势');
    if (entry.role === 'loop' && !loopIds.has(entry.loopId)) return fail('loop 指向不存在的循环');
    if (entry.role === 'edge' && !edgeIds.has(entry.edgeId)) return fail('edge 指向不存在的边');
  }
  for (const pose of poseIds) if (!maps.anchors.has(pose)) return fail(`缺少姿势锚点素材：${pose}`);
  for (const loopId of loopIds) if (!maps.loops.has(loopId)) return fail(`缺少循环素材：${loopId}`);
  for (const edgeId of edgeIds) if (!maps.edges.has(edgeId)) return fail(`缺少过渡边素材：${edgeId}`);
  if (graph.capabilities && typeof graph.capabilities === 'object') {
    const cap = graph.capabilities[src.form];
    if (!cap || !Array.isArray(cap.poses) || cap.poses.length === 0) return fail('动作图没有声明该形态的能力');
  }
  for (const key of ['core', 'onDemand']) {
    if (!Array.isArray(src[key])) return fail(`缺少 ${key}`);
  }
  const coreIds = src.core.map((id) => String(id));
  const demandIds = src.onDemand.map((id) => String(id));
  if (new Set(coreIds).size !== coreIds.length || new Set(demandIds).size !== demandIds.length) return fail('core/onDemand 有重复');
  for (const id of [...coreIds, ...demandIds]) if (!ids.has(id)) return fail('core/onDemand 引用了不存在的条目');
  if (coreIds.length + demandIds.length !== ids.size) return fail('core/onDemand 必须覆盖全部条目');
  if (src.safetyPose !== undefined && src.safetyPose !== graph.safetyPose) return fail('safetyPose 与 graph 不一致');
  if (src.poses !== undefined) {
    if (!Array.isArray(src.poses) || src.poses.some((id) => !poseIds.has(id))) return fail('poses 与 graph 不一致');
  }
  if (src.routes !== undefined) {
    const routeIds = new Set(graph.routes.map((route) => route.id));
    if (!Array.isArray(src.routes) || src.routes.some((id) => !routeIds.has(id))) return fail('routes 与 graph 不一致');
  }
  return { ok: true, manifest: src };
}

function sanitizeWhen(when) {
  if (!when || typeof when !== 'object') return undefined;
  const out = {};
  for (const key of ['contextAll', 'contextNone']) {
    if (Array.isArray(when[key])) out[key] = when[key].map(String).slice(0, 12);
  }
  for (const key of ['minIdleMs', 'maxIdleMs']) {
    if (typeof when[key] === 'number' && Number.isFinite(when[key])) out[key] = when[key];
  }
  if (Number.isInteger(when.minLoops)) out.minLoops = when.minLoops;
  return Object.keys(out).length ? out : undefined;
}

function tagsOf(value) {
  return (Array.isArray(value) ? value : []).filter((tag) => typeof tag === 'string' && tag.length <= 24).slice(0, 12);
}

/**
 * 给手机的公开 graph：只留 S1 已知字段；所有素材 src 改写成 `asset:<entryId>`（不暴露内部相对路径）。
 * 返回的图仍应通过 `validateGraph`。
 */
function publicGraphOf(graphRaw, manifest) {
  const graph = mg.normalizeGraph(graphRaw);
  const maps = motionEntryMaps(manifest);
  const ref = (entry) => (entry ? `asset:${entry.id}` : 'asset:missing');
  const nodes = graph.nodes.map((node) => ({
    id: node.id,
    label: node.label,
    role: node.role,
    direction: node.direction,
    anchor: {
      src: ref(maps.anchors.get(node.id)),
      ...(Number.isFinite(node.anchor?.width) ? { width: node.anchor.width } : {}),
      ...(Number.isFinite(node.anchor?.height) ? { height: node.anchor.height } : {}),
      ...(Number.isFinite(node.anchor?.feetX) ? { feetX: node.anchor.feetX } : {}),
      ...(Number.isFinite(node.anchor?.feetY) ? { feetY: node.anchor.feetY } : {}),
    },
    defaultLoop: node.defaultLoop,
    loops: node.loops.map((loop) => ({
      id: loop.id, kind: loop.kind, src: ref(maps.loops.get(loop.id)), durationMs: loop.durationMs,
    })),
    tags: tagsOf(node.tags),
    interruptible: node.interruptible !== false,
    minDwellMs: Number.isFinite(node.minDwellMs) ? Math.max(0, node.minDwellMs) : 0,
  }));
  const edges = graph.edges.map((edge) => ({
    id: edge.id, label: edge.label, from: edge.from, to: edge.to, src: ref(maps.edges.get(edge.id)),
    durationMs: edge.durationMs, weight: edge.weight, priority: edge.priority, cooldownMs: edge.cooldownMs,
    interruptible: edge.interruptible !== false, interruptAfterMs: edge.interruptAfterMs || 0,
    tags: tagsOf(edge.tags), ...(sanitizeWhen(edge.when) ? { when: sanitizeWhen(edge.when) } : {}),
  }));
  const routes = graph.routes.map((route) => ({
    id: route.id, label: route.label,
    steps: route.steps.map((step) => (step.kind === 'edge'
      ? { kind: 'edge', edge: step.edge }
      : {
        kind: 'pose', pose: step.pose, ...(step.loop ? { loop: step.loop } : {}),
        holdMs: Number.isFinite(step.holdMs) ? Math.max(0, step.holdMs) : 0,
        loops: Number.isInteger(step.loops) ? Math.max(0, step.loops) : 0,
      })),
    repeat: route.repeat, endPose: route.endPose, ...(route.timeoutMs ? { timeoutMs: route.timeoutMs } : {}),
    weight: route.weight, priority: route.priority, cooldownMs: route.cooldownMs,
    interruptible: route.interruptible !== false, tags: tagsOf(route.tags),
    ...(sanitizeWhen(route.when) ? { when: sanitizeWhen(route.when) } : {}),
  }));
  const capabilities = {};
  for (const [form, cap] of Object.entries(graph.capabilities || {})) {
    capabilities[form] = {
      poses: Array.isArray(cap.poses) ? cap.poses.slice() : [],
      edges: Array.isArray(cap.edges) ? cap.edges.slice() : [],
      routes: Array.isArray(cap.routes) ? cap.routes.slice() : [],
      ...(Array.isArray(cap.loops) ? { loops: cap.loops.slice() } : {}),
    };
  }
  const selection = {};
  if (Number.isFinite(graph.selection?.autoAfterMs)) selection.autoAfterMs = graph.selection.autoAfterMs;
  if (typeof graph.selection?.avoidRepeat === 'boolean') selection.avoidRepeat = graph.selection.avoidRepeat;
  const chainAliases = {};
  for (const [key, value] of Object.entries(graph.legacy?.chainAliases || {})) chainAliases[String(key)] = String(value);
  const unsupportedChains = {};
  for (const [key, value] of Object.entries(graph.legacy?.unsupportedChains || {})) unsupportedChains[String(key)] = String(value).slice(0, 80);
  return {
    schema: 1,
    kind: 'genzai.pet-motion-graph',
    id: String(graph.id),
    rev: String(graph.rev),
    safetyPose: String(graph.safetyPose),
    nodes,
    edges,
    routes,
    capabilities,
    legacy: { chainAliases, unsupportedChains },
    selection,
  };
}

/** 给手机的公开动作图素材清单（无 file/绝对路径/来源；graph src = `asset:<entryId>`）。 */
export function publicPetMotionManifest(manifest) {
  const src = asObject(manifest) ?? {};
  const entries = (Array.isArray(src.entries) ? src.entries : []).map((entry) => ({
    id: entry.id, role: entry.role, form: entry.form, kind: entry.kind, mime: entry.mime,
    bytes: entry.bytes, sha256: entry.sha256,
    ...(entry.label ? { label: String(entry.label) } : {}),
    ...(entry.poseId ? { poseId: entry.poseId } : {}),
    ...(entry.loopId ? { loopId: entry.loopId } : {}),
    ...(entry.edgeId ? { edgeId: entry.edgeId } : {}),
    ...(entry.loop !== undefined ? { loop: entry.loop === true } : {}),
    ...(entry.loopKind ? { loopKind: String(entry.loopKind) } : {}),
    ...(Number.isFinite(entry.durationMs) ? { durationMs: Number(entry.durationMs) } : {}),
  }));
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    schema: PET_MOTION_SCHEMA,
    kind: PET_MOTION_PUBLIC_KIND,
    id: src.id,
    version: src.version,
    generatedAt: src.generatedAt,
    form: src.form,
    packId: src.packId,
    packVersion: src.packVersion,
    graphId: src.graphId,
    graphRev: src.graphRev,
    safetyPose: src.safetyPose,
    poses: Array.isArray(src.poses) ? src.poses.slice() : [],
    routes: Array.isArray(src.routes) ? src.routes.slice() : [],
    core: Array.isArray(src.core) ? src.core.slice() : [],
    onDemand: Array.isArray(src.onDemand) ? src.onDemand.slice() : [],
    limits: { maxFileBytes: PET_MOTION_MAX_FILE_BYTES, maxTotalBytes: PET_MOTION_MAX_TOTAL_BYTES },
    count: entries.length,
    totalBytes,
    entries,
    graph: publicGraphOf(src.graph, src),
  };
}

/** `pet.status.assets.motion` 用的紧凑摘要（无 entries/graph/路径）。 */
export function petMotionSummary(manifest) {
  const src = asObject(manifest);
  if (!src) return { available: false, code: 'PET_ASSETS_MISSING' };
  return {
    available: true,
    id: src.id,
    version: src.version,
    graphId: src.graphId,
    graphRev: src.graphRev,
    form: src.form,
    count: Array.isArray(src.entries) ? src.entries.length : 0,
    totalBytes: Array.isArray(src.entries) ? src.entries.reduce((sum, entry) => sum + (Number(entry?.bytes) || 0), 0) : 0,
  };
}

export default {
  PET_MOTION_SCHEMA,
  PET_MOTION_KIND,
  PET_MOTION_PUBLIC_KIND,
  PET_MOTION_PACK_ID,
  PET_MOTION_VERSION_RE,
  PET_MOTION_MAX_FILE_BYTES,
  PET_MOTION_MAX_TOTAL_BYTES,
  PET_MOTION_MAX_ENTRIES,
  PET_MOTION_MAX_MANIFEST_BYTES,
  PET_MOTION_ROLES,
  petMotionSha256,
  petMotionVersionOf,
  motionEntryMaps,
  motionFileOk,
  validatePetMotionManifest,
  publicPetMotionManifest,
  petMotionSummary,
};
