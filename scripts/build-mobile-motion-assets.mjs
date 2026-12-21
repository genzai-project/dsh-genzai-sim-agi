#!/usr/bin/env node
// P72-S7 R22：手机「统一动作图素材包」构建/校验器。
//
// 输入：一个通过 S3 `skin-kit.mjs pack` 产出的皮肤包目录（`motion-graph.json` + `mobile-manifest.json` + 锚点/循环/边素材）。
// 输出：`<out>/manifest.json`（内部 `genzai.pet-motion-mobile`，不进 git）+ 素材文件（`<form>/motion/<role>/<id>.<ext>`）。
// 运行期位置默认 `<数据根>/mobile/pet-assets/motion/`；由 `lib/mobile-pet-assets.js` 读取器合并进 `pet.assets.motion`。
// 真实新 flash 视频包（S6）尚未产出：本脚本只消费已存在的包；仓库里只有合成测试夹具包（见测试/证据，不当作真新 flash）。
//
// 用法：
//   node scripts/build-mobile-motion-assets.mjs --pack <packDir> --out <dir>           构建/更新（内容没变不重写）
//   node scripts/build-mobile-motion-assets.mjs --pack <packDir> --out <dir> --check   校验现有输出是否与 pack 一致
//   node scripts/build-mobile-motion-assets.mjs --out <dir> --check                    只自检现有动作图素材包
//   node scripts/build-mobile-motion-assets.mjs --pack <packDir> --data-home <dataDir> 写 <dataDir>/mobile/pet-assets/motion
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mg from '../plugins/dsh-genzai-sim-agi/pet-app/src/motion-graph.js';
import {
  PET_MOTION_KIND,
  PET_MOTION_MAX_FILE_BYTES,
  PET_MOTION_MAX_TOTAL_BYTES,
  PET_MOTION_PACK_ID,
  PET_MOTION_SCHEMA,
  motionEntryMaps,
  motionFileOk,
  petMotionSha256,
  petMotionVersionOf,
  validatePetMotionManifest,
} from '../src/mobile/pet-motion-assets.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const ROLE_ID_FIELD = Object.freeze({ anchor: 'poseId', loop: 'loopId', edge: 'edgeId' });
const EXT_MIME = Object.freeze({ png: 'image/png', webm: 'video/webm' });

function isInside(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function issue(code, message, extra = {}) {
  return { code, message, ...extra };
}

function readJson(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { ok: false, error: '读不到文件' }; }
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false, error: '不是合法 JSON' }; }
}

function anchorSrcOf(anchor) {
  if (typeof anchor === 'string') return anchor;
  const obj = asObject(anchor);
  return obj ? String(obj.src ?? obj.image ?? '') : '';
}

function safeExtension(file) {
  const ext = String(file).split('.').pop().toLowerCase();
  return Object.prototype.hasOwnProperty.call(EXT_MIME, ext) ? ext : '';
}

function packCandidates(entry, graph, form) {
  const out = [];
  const add = (value) => { const rel = String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, ''); if (rel && !out.includes(rel)) out.push(rel); };
  add(entry.file);
  if (entry.file && entry.file.startsWith(`${form}/`)) add(entry.file.slice(form.length + 1));
  if (entry.role === 'anchor') {
    const node = graph.nodes.find((item) => item.id === entry.poseId);
    if (node) add(anchorSrcOf(node.anchor));
  } else if (entry.role === 'loop') {
    for (const node of graph.nodes) {
      const loop = node.loops.find((item) => item.id === entry.loopId);
      if (loop) { add(loop.src); break; }
    }
  } else if (entry.role === 'edge') {
    const edge = graph.edges.find((item) => item.id === entry.edgeId);
    if (edge) add(edge.src);
  }
  return out;
}

/**
 * 读取一个 S3 皮肤包目录，生成动作图素材 manifest 计划（不写盘）。
 * @returns {{ok:true,manifest:object,files:Array<{rel:string,bytes:number,sha256:string,data:Buffer}>,issues:[],form:string}
 *   | {ok:false,issues:Array,error:string}}
 */
export function planMotionAssetPack(packDir, options = {}) {
  const root = path.resolve(String(packDir || ''));
  const issues = [];
  const done = () => ({ ok: issues.length === 0, issues, error: issues[0] ? `${issues[0].code}: ${issues[0].message}` : '' });
  if (!packDir) { issues.push(issue('PACK_REQUIRED', '缺少 --pack <包目录>')); return { ...done(), files: [] }; }
  let rootReal = '';
  try { rootReal = fs.realpathSync(root); } catch { issues.push(issue('PACK_MISSING', '包目录不存在')); return { ...done(), files: [] }; }
  let rootStat = null;
  try { rootStat = fs.statSync(rootReal); } catch { /* ignore */ }
  if (!rootStat || !rootStat.isDirectory()) { issues.push(issue('PACK_MISSING', '包目录不存在')); return { ...done(), files: [] }; }

  const graphFile = path.join(root, options.graphFile || 'motion-graph.json');
  const graphJSON = readJson(graphFile);
  if (!graphJSON.ok) { issues.push(issue('GRAPH_MISSING', `读不到 motion-graph.json（${graphJSON.error}）`)); return { ...done(), files: [] }; }
  const graphCheck = mg.validateGraph(graphJSON.value);
  if (!graphCheck.ok) {
    for (const err of graphCheck.errors.slice(0, 8)) issues.push(issue(String(err.code || 'GRAPH_INVALID'), `${err.code} @ ${err.path}`));
    return { ...done(), files: [] };
  }
  const graph = mg.normalizeGraph(graphJSON.value);
  const mmJSON = readJson(path.join(root, 'mobile-manifest.json'));
  if (!mmJSON.ok) { issues.push(issue('MOBILE_MANIFEST_MISSING', '读不到 S3 mobile-manifest.json')); return { ...done(), files: [] }; }
  const mm = asObject(mmJSON.value);
  if (!mm || mm.schema !== 1 || mm.kind !== 'genzai.pet-skin-mobile-plan' || !Array.isArray(mm.entries)) {
    issues.push(issue('MOBILE_MANIFEST_INVALID', 'mobile-manifest.json 不是 S3 皮肤手机清单'));
    return { ...done(), files: [] };
  }
  const form = String(options.form || mm.form || '').trim();
  if (!/^[a-z][a-z0-9-]{0,15}$/.test(form)) { issues.push(issue('FORM_INVALID', '形态 id 不合法')); return { ...done(), files: [] }; }
  if (mm.form && mm.form !== form) { issues.push(issue('FORM_MISMATCH', '--form 与 mobile-manifest.form 不一致')); return { ...done(), files: [] }; }
  if (!mm.entries.length) { issues.push(issue('ENTRIES_EMPTY', 'mobile-manifest.entries 为空')); return { ...done(), files: [] }; }

  const graphRefs = {
    anchors: new Map(graph.nodes.map((node) => [node.id, { src: anchorSrcOf(node.anchor), label: node.label, loopKind: '' }])),
    loops: new Map(),
    edges: new Map(graph.edges.map((edge) => [edge.id, { src: edge.src, label: edge.label, durationMs: edge.durationMs }])),
    loopNode: new Map(),
  };
  for (const node of graph.nodes) for (const loop of node.loops) {
    graphRefs.loops.set(loop.id, { src: loop.src, label: loop.id, durationMs: loop.durationMs, loopKind: loop.kind, poseId: node.id });
    graphRefs.loopNode.set(loop.id, node.id);
  }

  const seenIds = new Set();
  const seenKeys = new Set();
  const intended = new Map(mm.entries.map((entry) => {
    const id = String(entry?.id || '');
    const role = String(entry?.role || '');
    return [id, { role, key: role ? String(entry?.[ROLE_ID_FIELD[role]] ?? '') : '' }];
  }));
  const entries = [];
  const files = [];
  for (const raw of mm.entries) {
    const entry = asObject(raw);
    if (!entry) { issues.push(issue('ENTRY_INVALID', '条目不是对象')); continue; }
    const id = String(entry.id || '');
    const role = String(entry.role || '');
    if (!ROLE_ID_FIELD[role]) { issues.push(issue('ENTRY_ROLE_UNKNOWN', `条目 ${id || '?'} 的 role 不是 anchor/loop/edge`)); continue; }
    if (seenIds.has(id)) { issues.push(issue('ENTRY_ID_DUPLICATE', `条目 id 重复：${id}`)); continue; }
    seenIds.add(id);
    if (String(entry.form || form) !== form) { issues.push(issue('ENTRY_FORM_MISMATCH', `条目 ${id} 的 form 与包形态不一致`)); continue; }
    const idField = ROLE_ID_FIELD[role];
    const targetId = String(entry[idField] || '');
    if (!targetId) { issues.push(issue('ENTRY_TARGET_MISSING', `条目 ${id} 缺 ${idField}`)); continue; }
    const refTable = role === 'anchor' ? graphRefs.anchors : role === 'loop' ? graphRefs.loops : graphRefs.edges;
    if (!refTable.has(targetId)) { issues.push(issue('ENTRY_TARGET_UNKNOWN', `条目 ${id} 指向图里不存在的 ${role}：${targetId}`)); continue; }
    const key = `${role}:${targetId}`;
    if (seenKeys.has(key)) { issues.push(issue('ENTRY_TARGET_DUPLICATE', `${key} 有多个素材条目`)); continue; }
    seenKeys.add(key);
    // 找真实文件：S3 manifest 的 file 优先，其次去掉 `<form>/` 前缀，再退到图里引用的相对路径。
    let picked = null;
    const tried = [];
    for (const rel of packCandidates(entry, graph, form)) {
      tried.push(rel);
      if (!motionFileOk(rel) && !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(rel)) continue;
      const full = path.resolve(rootReal, ...rel.split('/'));
      if (!isInside(rootReal, full)) continue;
      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      let real;
      try { real = fs.realpathSync(full); } catch { continue; }
      if (!isInside(rootReal, real)) continue;
      picked = { rel, full: real, stat };
      break;
    }
    if (!picked) { issues.push(issue('ENTRY_FILE_MISSING', `条目 ${id} 在包里找不到素材文件（试过：${tried.join(' / ') || '无候选'}）`)); continue; }
    const ext = safeExtension(picked.rel);
    if (!ext) { issues.push(issue('ENTRY_FILE_TYPE', `条目 ${id} 的素材扩展名不在 png/webm 内`)); continue; }
    const mime = EXT_MIME[ext];
    const expectedMime = String(entry.mime || mime);
    if (expectedMime !== mime) { issues.push(issue('ENTRY_MIME_MISMATCH', `条目 ${id} 的 mime 与素材扩展名不一致`)); continue; }
    if (entry.form && role === 'anchor' && ext !== 'png') { issues.push(issue('ANCHOR_NOT_PNG', `锚点 ${id} 必须是 PNG`)); continue; }
    let data;
    try { data = fs.readFileSync(picked.full); } catch { issues.push(issue('ENTRY_FILE_UNREADABLE', `条目 ${id} 的素材读不出来`)); continue; }
    const sha256 = petMotionSha256(data);
    const declaredBytes = Number(entry.bytes);
    if (Number.isFinite(declaredBytes) && declaredBytes > 0 && declaredBytes !== data.length) {
      issues.push(issue('ENTRY_BYTES_MISMATCH', `条目 ${id} 的包声明大小 ${declaredBytes} 与实际 ${data.length} 不一致`)); continue;
    }
    if (typeof entry.sha256 === 'string' && entry.sha256 && entry.sha256 !== sha256) {
      issues.push(issue('ENTRY_SHA_MISMATCH', `条目 ${id} 的包声明 sha256 与实际不一致`)); continue;
    }
    if (data.length <= 0 || data.length > PET_MOTION_MAX_FILE_BYTES) {
      issues.push(issue('ENTRY_TOO_LARGE', `条目 ${id} 超过单文件上限 ${PET_MOTION_MAX_FILE_BYTES}B（实际 ${data.length}B）`)); continue;
    }
    const ref = refTable.get(targetId);
    const internalRel = `${form}/motion/${role}/${id}.${ext}`;
    if (!motionFileOk(internalRel)) { issues.push(issue('ENTRY_FILE_INVALID', `条目 ${id} 的内部路径不合法`)); continue; }
    const row = {
      id, role, form, kind: mime === 'video/webm' ? 'video' : 'image', mime, bytes: data.length, sha256,
      file: internalRel, [idField]: targetId,
      label: String(entry.label || ref.label || id).slice(0, 40),
      ...(role === 'loop' ? { loop: entry.loop !== false, loopKind: ref.loopKind === 'static' ? 'static' : 'cycle' } : {}),
      ...(Number.isFinite(Number(entry.durationMs)) && Number(entry.durationMs) > 0
        ? { durationMs: Number(entry.durationMs) }
        : (Number.isFinite(Number(ref.durationMs)) && Number(ref.durationMs) > 0 ? { durationMs: Number(ref.durationMs) } : {})),
    };
    entries.push(row);
    files.push({ rel: internalRel, bytes: data.length, sha256, data });
  }

  // 完整性：图里每个姿势/循环/边都要有素材条目。
  const maps = motionEntryMaps({ entries });
  for (const node of graph.nodes) if (!maps.anchors.has(node.id)) issues.push(issue('MISSING_ANCHOR', `缺少姿势锚点素材：${node.id}`));
  for (const node of graph.nodes) for (const loop of node.loops) if (!maps.loops.has(loop.id)) issues.push(issue('MISSING_LOOP', `缺少循环素材：${loop.id}`));
  for (const edge of graph.edges) if (!maps.edges.has(edge.id)) issues.push(issue('MISSING_EDGE', `缺少过渡边素材：${edge.id}`));
  // 反向：图外条目（多出来的）拒绝（避免 manifest 声称支持不存在的图）
  for (const row of entries) {
    if (row.role === 'anchor' && !graphRefs.anchors.has(row.poseId)) issues.push(issue('ENTRY_TARGET_UNKNOWN', `锚点 ${row.id} 不在图里`));
    if (row.role === 'loop' && !graphRefs.loops.has(row.loopId)) issues.push(issue('ENTRY_TARGET_UNKNOWN', `循环 ${row.id} 不在图里`));
    if (row.role === 'edge' && !graphRefs.edges.has(row.edgeId)) issues.push(issue('ENTRY_TARGET_UNKNOWN', `边 ${row.id} 不在图里`));
  }
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (totalBytes > PET_MOTION_MAX_TOTAL_BYTES) issues.push(issue('TOTAL_TOO_LARGE', `动作图素材总量 ${totalBytes}B 超过上限 ${PET_MOTION_MAX_TOTAL_BYTES}B`));

  const entryIds = entries.map((entry) => entry.id);
  const coreList = Array.isArray(mm.core) ? mm.core.map(String).filter((id) => seenIds.has(id)) : [];
  if (!coreList.length) {
    const safety = graph.safetyPose;
    const anchor = maps.anchors.get(safety);
    if (anchor) coreList.push(anchor.id);
    for (const node of graph.nodes) if (node.id === safety) for (const loop of node.loops) { const item = maps.loops.get(loop.id); if (item) coreList.push(item.id); }
    for (const edge of graph.edges) if (edge.from === safety || edge.to === safety) { const item = maps.edges.get(edge.id); if (item) coreList.push(item.id); }
  }
  const core = [...new Set(coreList)].filter((id) => seenIds.has(id));
  const onDemand = entryIds.filter((id) => !core.includes(id));
  const cap = graph.capabilities?.[form] || null;
  const poses = cap ? cap.poses.slice() : graph.nodes.map((node) => node.id);
  const routes = cap && Array.isArray(cap.routes) ? cap.routes.slice() : [];
  const graphId = String(graph.id);
  const graphRev = String(graph.rev);
  const manifest = {
    schema: PET_MOTION_SCHEMA,
    kind: PET_MOTION_KIND,
    id: PET_MOTION_PACK_ID,
    version: petMotionVersionOf(graphId, graphRev, entries),
    generatedAt: new Date(Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now()).toISOString(),
    form,
    packId: String(mm.packId || `${form}-skin`),
    packVersion: String(mm.packVersion || '0'),
    graphId,
    graphRev,
    safetyPose: graph.safetyPose,
    poses,
    routes,
    core,
    onDemand,
    entries,
    graph,
    limits: { maxFileBytes: PET_MOTION_MAX_FILE_BYTES, maxTotalBytes: PET_MOTION_MAX_TOTAL_BYTES },
    totalBytes,
  };
  if (issues.length === 0) {
    const validated = validatePetMotionManifest(manifest);
    if (!validated.ok) issues.push(issue(String(validated.code || 'MANIFEST_INVALID'), String(validated.error || '动作图素材清单校验失败')));
  }
  if (issues.length) return { ...done(), files: [], manifest: null };
  return { ok: true, issues: [], manifest, files, form, version: manifest.version, graphId, graphRev };
}

function sameManifestContent(existing, next) {
  const a = asObject(existing);
  if (!a) return false;
  const { generatedAt: _a, ...restA } = a;
  const { generatedAt: _b, ...restB } = next;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

/** 写入输出目录（内容相同不重写；不删除无关文件）。 */
export function writeMotionAssetPack(plan, outDir) {
  if (!plan || plan.ok !== true) return { ok: false, code: 'PLAN_INVALID', error: plan?.error || '构建计划未通过', issues: plan?.issues || [] };
  const out = path.resolve(String(outDir || ''));
  if (!outDir) return { ok: false, code: 'OUT_REQUIRED', error: '缺少 --out <输出目录>' };
  fs.mkdirSync(out, { recursive: true });
  let written = 0;
  let skipped = 0;
  for (const file of plan.files) {
    const dest = path.resolve(out, ...file.rel.split('/'));
    if (!isInside(out, dest)) return { ok: false, code: 'OUT_PATH_UNSAFE', error: '输出路径越界' };
    let same = false;
    try { same = fs.statSync(dest).isFile() && fs.statSync(dest).size === file.bytes && petMotionSha256(fs.readFileSync(dest)) === file.sha256; } catch { same = false; }
    if (same) { skipped += 1; continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, file.data);
    fs.renameSync(tmp, dest);
    written += 1;
  }
  const manifestDest = path.join(out, 'manifest.json');
  let oldManifest = null;
  try { oldManifest = JSON.parse(fs.readFileSync(manifestDest, 'utf8')); } catch { oldManifest = null; }
  if (oldManifest && sameManifestContent(oldManifest, plan.manifest)) {
    skipped += 1;
  } else {
    const keepAt = oldManifest && typeof oldManifest.generatedAt === 'string' ? oldManifest.generatedAt : plan.manifest.generatedAt;
    const tmp = `${manifestDest}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...plan.manifest, generatedAt: keepAt }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, manifestDest);
    written += 1;
  }
  return { ok: true, out, written, skipped, version: plan.version, form: plan.form, entries: plan.manifest.entries.length };
}

/** 校验输出目录（只读）。可选 plan：同时要求与刚读的 pack 完全一致。 */
export function checkMotionAssetPack(outDir, plan = null) {
  const out = path.resolve(String(outDir || ''));
  const issues = [];
  let json = null;
  try { json = readJson(path.join(out, 'manifest.json')); } catch { json = { ok: false, error: '读不到' }; }
  if (!json.ok) { issues.push(issue('OUT_MANIFEST_MISSING', `输出目录没有合法 manifest.json（${json.error}）`)); return { ok: false, issues, error: issues[0].message }; }
  const validated = validatePetMotionManifest(json.value);
  if (!validated.ok) { issues.push(issue(String(validated.code || 'MANIFEST_INVALID'), String(validated.error || 'manifest 校验失败'))); return { ok: false, issues, error: issues[0].message }; }
  const manifest = validated.manifest;
  let outReal = '';
  try { outReal = fs.realpathSync(out); } catch { issues.push(issue('OUT_MISSING', '输出目录不存在')); return { ok: false, issues, error: issues[0].message }; }
  for (const entry of manifest.entries) {
    const full = path.resolve(out, ...entry.file.split('/'));
    if (!isInside(out, full)) { issues.push(issue('OUT_PATH_UNSAFE', `条目 ${entry.id} 路径越界`)); continue; }
    let stat;
    try { stat = fs.lstatSync(full); } catch { issues.push(issue('OUT_FILE_MISSING', `条目 ${entry.id} 缺文件`)); continue; }
    if (!stat.isFile() || stat.isSymbolicLink()) { issues.push(issue('OUT_FILE_INVALID', `条目 ${entry.id} 不是普通文件`)); continue; }
    let real;
    try { real = fs.realpathSync(full); } catch { issues.push(issue('OUT_FILE_MISSING', `条目 ${entry.id} 缺文件`)); continue; }
    if (!isInside(outReal, real)) { issues.push(issue('OUT_PATH_UNSAFE', `条目 ${entry.id} 文件越界`)); continue; }
    if (stat.size !== entry.bytes) { issues.push(issue('OUT_FILE_SIZE', `条目 ${entry.id} 大小不一致`)); continue; }
    if (petMotionSha256(fs.readFileSync(real)) !== entry.sha256) issues.push(issue('OUT_FILE_SHA', `条目 ${entry.id} 校验没通过`));
  }
  if (plan) {
    if (plan.ok !== true) issues.push(issue('PLAN_INVALID', plan.error || 'pack 计划未通过'));
    else if (manifest.version !== plan.manifest.version) issues.push(issue('OUT_VERSION_STALE', `输出 ${manifest.version} 与 pack 派生 ${plan.manifest.version} 不一致`));
    else if (JSON.stringify(manifest.entries.map((e) => [e.id, e.sha256])) !== JSON.stringify(plan.manifest.entries.map((e) => [e.id, e.sha256]))) {
      issues.push(issue('OUT_ENTRIES_STALE', '输出条目与 pack 不一致'));
    }
  }
  return { ok: issues.length === 0, issues, error: issues[0] ? `${issues[0].code}: ${issues[0].message}` : '', version: manifest.version, form: manifest.form, graphRev: manifest.graphRev, entries: manifest.entries.length, totalBytes: manifest.totalBytes };
}

function parseArgs(argv) {
  const out = { flags: new Set(), values: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    if (['check', 'json', 'help'].includes(key)) { out.flags.add(key); continue; }
    if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) { out.values[key] = argv[i + 1]; i += 1; }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const help = () => {
    console.log('用法：node scripts/build-mobile-motion-assets.mjs --pack <S3包目录> [--out <输出目录> | --data-home <数据根>] [--check] [--json]');
    console.log('  默认输出：<数据根>/mobile/pet-assets/motion（--data-home 必须显式给出；不会自动碰真实 data/）');
  };
  if (args.flags.has('help')) { help(); return 0; }
  const outDir = args.values.out
    ? path.resolve(args.values.out)
    : (args.values['data-home'] ? path.join(path.resolve(args.values['data-home']), 'mobile', 'pet-assets', 'motion') : '');
  const plan = args.values.pack ? planMotionAssetPack(args.values.pack, { form: args.values.form }) : null;
  let result;
  if (args.flags.has('check')) {
    if (!outDir) { console.error('❌ --check 需要 --out 或 --data-home'); return 2; }
    result = checkMotionAssetPack(outDir, plan);
  } else {
    if (!outDir) { console.error('❌ 需要 --out 或 --data-home'); return 2; }
    if (!plan) { console.error('❌ 需要 --pack <S3 皮肤包目录>（含 motion-graph.json + mobile-manifest.json）'); return 2; }
    if (!plan.ok) {
      console.error(`❌ 动作图素材包未通过（${plan.issues.length} 项），未写盘：`);
      for (const item of plan.issues.slice(0, 30)) console.error(`   - ${item.code}: ${item.message}`);
      return 1;
    }
    result = writeMotionAssetPack(plan, outDir);
  }
  if (args.flags.has('json')) { console.log(JSON.stringify(result)); return result.ok ? 0 : 1; }
  if (!result.ok) {
    console.error(`❌ ${result.error || result.code || '失败'}`);
    for (const item of result.issues || []) console.error(`   - ${item.code}: ${item.message}`);
    return 1;
  }
  if (args.flags.has('check')) {
    console.log(`✅ 动作图素材包校验通过：${result.version} · ${result.form} · 图修订 ${result.graphRev} · ${result.entries} 条 · ${result.totalBytes}B`);
  } else {
    console.log(`✅ 已写入：${result.out}\n   ${result.version} · ${result.form} · ${result.entries} 条（写入 ${result.written} 个文件，复用 ${result.skipped} 个）`);
  }
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

export default { planMotionAssetPack, writeMotionAssetPack, checkMotionAssetPack };
