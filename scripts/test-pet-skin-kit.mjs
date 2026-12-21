#!/usr/bin/env node
// @domain voice-pet
/**
 * P72-S3（R8–R9）皮肤工具包 gate：
 *  - R8：live2d-engine.js 的待机微风一次有界微调（WIND_GAIN=1.12，仍按既有 ±1 封顶；breeze:false/reduced-motion 不变）。
 *  - R9：模板 init / check / pack 三件套；正例（ffmpeg 现生成的小透明 WebM/PNG 夹具，非角色美术）+ 负例
 *        （模板占位、缺文件、坏片、错边、超体积、空能力、缺循环、路线断点、内部透明洞、边缘溢色、无透明通道、错帧率、时长不符、路径越界、许可/来源缺失）。
 * 夹具全部建在系统临时目录 genzai-skin-kit-*，结束清理；不读写 data/pet，不联网。
 * 运行：node scripts/test-pet-skin-kit.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const APP_DIR = path.join(PLUGIN, 'pet-app');
const TOOL = path.join(APP_DIR, 'tools', 'skin-kit.mjs');
const TEMPLATE = path.join(APP_DIR, 'templates', 'skin-kit');
const ENGINE = path.join(APP_DIR, 'src', 'renderer', 'engine', 'live2d-engine.js');
const kit = await import(pathToFileURL(TOOL).href);
const { initKit, checkKit, packKit, validateKitManifest, resolveInside, describeIssue, DEFAULT_LIMITS, PLACEHOLDER_MARK } = kit;
const motionGraph = (await import('node:module')).createRequire(import.meta.url)(path.join(APP_DIR, 'src', 'motion-graph.js'));
const petAssets = await import(pathToFileURL(path.join(ROOT, 'src', 'mobile', 'pet-assets.js')).href);

let passed = 0; const failures = [];
function ok(cond, label) { if (cond) { passed += 1; return true; } failures.push(label); console.error('  ✗ ' + label); return false; }
function hasIssue(result, code, pathPart = '') { return result.issues.some((i) => i.code === code && (!pathPart || String(i.path).includes(pathPart))); }
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function writeJson(file, value) { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); }
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-skin-kit-'));
if (!tmpRoot.startsWith(os.tmpdir())) throw new Error('临时目录越界：' + tmpRoot);

function ff(args) {
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { encoding: 'utf8', windowsHide: true });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error('ffmpeg 失败：' + String(r.stderr || '').slice(0, 300));
}
function probeMs(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8', windowsHide: true });
  return Math.round(Number(String(r.stdout || '').trim()) * 1000);
}
const ANCHOR_FILTERS = {
  idle: 'color=c=0xff8040:s=80x80,format=rgba[fg];color=c=black@0.0:s=160x160,format=rgba[bg];[bg][fg]overlay=40:40:format=auto,format=rgba',
  sit: 'color=c=0x4f8cff:s=72x64,format=rgba[fg];color=c=black@0.0:s=160x160,format=rgba[bg];[bg][fg]overlay=44:56:format=auto,format=rgba',
  wave: 'color=c=0x7ac943:s=72x84,format=rgba[fg];color=c=black@0.0:s=160x160,format=rgba[bg];[bg][fg]overlay=44:36:format=auto,format=rgba',
};
function makeAnchor(dir, name, extra = []) { ff([...extra, '-filter_complex', ANCHOR_FILTERS[name], '-frames:v', '1', path.join(dir, 'anchors', name + '.png')]); }
function vp9Args(out, fps = 24) { return ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', '40', '-an', '-r', String(fps), out]; }
function encodeLoop(dir, name, fps = 24) {
  const out = path.join(dir, 'loops', `${name}-loop.webm`);
  ff(['-loop', '1', '-framerate', String(fps), '-t', '0.5', '-i', path.join(dir, 'anchors', name + '.png'), '-vf', 'format=yuva420p', '-t', '0.5', ...vp9Args(out, fps)]);
  return out;
}
function encodeEdge(dir, id, from, to) {
  const out = path.join(dir, 'edges', id + '.webm');
  ff(['-loop', '1', '-framerate', '24', '-t', '0.25', '-i', path.join(dir, 'anchors', from + '.png'), '-loop', '1', '-framerate', '24', '-t', '0.25', '-i', path.join(dir, 'anchors', to + '.png'),
    '-filter_complex', '[0:v]format=yuva420p[a];[1:v]format=yuva420p[b];[a][b]concat=n=2:v=1:a=0[out]', '-map', '[out]', '-t', '0.5', ...vp9Args(out, 24)]);
  return out;
}
function buildPositiveKit(dir) {
  const init = initKit(dir, { id: 'demo-skin', name: '演示皮肤（测试夹具）', form: 'flash' });
  if (!init.ok) throw new Error(init.error);
  for (const name of Object.keys(ANCHOR_FILTERS)) makeAnchor(dir, name);
  const measured = {};
  for (const name of Object.keys(ANCHOR_FILTERS)) measured[`loop:${name}-loop`] = probeMs(encodeLoop(dir, name));
  for (const [id, from, to] of [['idle-to-sit', 'idle', 'sit'], ['sit-to-idle', 'sit', 'idle'], ['idle-to-wave', 'idle', 'wave'], ['wave-to-idle', 'wave', 'idle']]) measured[`edge:${id}`] = probeMs(encodeEdge(dir, id, from, to));
  fs.copyFileSync(path.join(dir, 'anchors', 'idle.png'), path.join(dir, 'preview.png'));
  const graph = readJson(path.join(dir, 'motion-graph.json'));
  for (const n of graph.nodes) for (const l of n.loops) l.durationMs = measured[`loop:${l.id}`];
  for (const e of graph.edges) e.durationMs = measured[`edge:${e.id}`];
  writeJson(path.join(dir, 'motion-graph.json'), graph);
  const manifest = readJson(path.join(dir, 'skin-kit.json'));
  manifest.status = 'ready';
  manifest.license = { name: '原创·测试夹具', commercialUse: false, attribution: 'P72-S3 自动生成的几何色块夹具（非角色美术）' };
  manifest.sources = [{ kind: 'original', tool: 'ffmpeg lavfi 色块', note: 'P72-S3 正例夹具：纯几何透明色块，无角色/无第三方素材' }];
  writeJson(path.join(dir, 'skin-kit.json'), manifest);
  const skin = readJson(path.join(dir, 'skin.json'));
  skin.license = { ...manifest.license, sources: [] };
  writeJson(path.join(dir, 'skin.json'), skin);
  writeJson(path.join(dir, 'sources', 'ledger.json'), { schema: 1, entries: [{ asset: 'anchors/* + loops/* + edges/*', kind: 'original', tool: 'ffmpeg lavfi', note: '几何色块夹具（非角色美术）', count: 11, license: manifest.license.name }] });
  return { measured };
}
function cloneKit(name, from) {
  const dest = path.join(tmpRoot, name);
  fs.cpSync(from, dest, { recursive: true });
  return dest;
}
const cloneGraph = (dir, fn) => { const f = path.join(dir, 'motion-graph.json'); const g = readJson(f); fn(g); writeJson(f, g); return g; };
const cloneKitJson = (dir, fn) => { const f = path.join(dir, 'skin-kit.json'); const j = readJson(f); fn(j); writeJson(f, j); return j; };

try {
  // ── A. R8 微风有界档（源码契约；改前/改后 Electron 实测证据在 _work/P72/s3/） ──
  const engineSrc = fs.readFileSync(ENGINE, 'utf8');
  ok(/const WIND_GAIN = 1\.12;/.test(engineSrc), 'R8: engine declares WIND_GAIN = 1.12');
  ok((engineSrc.match(/WIND_GAIN \* \(/g) || []).length === 1, 'R8: WIND_GAIN is applied exactly once in applyBreeze');
  ok(engineSrc.includes('WIND_GAIN * (\n            item.amp * Math.sin(item.freq * t + item.phase)'), 'R8: wind gain multiplies the existing sin + harmonic inputs');
  ok(engineSrc.includes('reducedMotion ? 0 : clamp('), 'R8: reduced-motion still forces 0 before the clamp (test-pet-sway contract)');
  ok(engineSrc.includes('opts.breeze !== false'), 'R8: breeze:false opt-out untouched');
  ok(!engineSrc.includes('applyIdleBoost') && !engineSrc.includes('resetIdleDrivers'), 'R8: no driver-gain experiment left in production engine');
  ok((engineSrc.match(/id: 'ParamWind/g) || []).length === 7, 'R8: BREEZE still has the 7 ParamWind inputs');
  ok(engineSrc.includes("off('beforeMotionUpdate', applyBreeze)"), 'R8: breeze listener still removed on dispose');
  ok(!engineSrc.includes('applyOptimized') && engineSrc.length > 20000, 'R8: engine smoke sanity');

  // ── B. 模板：复制、可读、占位绝不假装通过 ──
  const templateManifest = readJson(path.join(TEMPLATE, 'skin-kit.json'));
  ok(templateManifest.status === 'template' && templateManifest.kind === kit.KIT_KIND, 'template skin-kit.json is a template manifest of the expected kind');
  const tplGraph = readJson(path.join(TEMPLATE, 'motion-graph.json'));
  ok(motionGraph.validateGraph(tplGraph).ok === true, 'template motion-graph.json passes S1 validateGraph');
  ok(tplGraph.nodes.length === 3 && tplGraph.edges.length === 4 && tplGraph.routes.length === 1, 'template graph has 3 poses / 4 edges / 1 route');
  for (const rel of ['anchors/idle.png', 'anchors/sit.png', 'anchors/wave.png', 'loops/idle-loop.webm', 'loops/wave-loop.webm', 'edges/idle-to-sit.webm', 'preview.png']) {
    ok(fs.readFileSync(path.join(TEMPLATE, rel)).toString('utf8').includes(PLACEHOLDER_MARK), 'template placeholder is explicit text: ' + rel);
  }
  const tplCheck = await checkKit(TEMPLATE);
  ok(tplCheck.ok === false, 'template check fails (never pretends media passed)');
  ok(hasIssue(tplCheck, 'KIT_STATUS_TEMPLATE'), 'template reports KIT_STATUS_TEMPLATE');
  ok(hasIssue(tplCheck, 'SOURCES_PLACEHOLDER'), 'template reports SOURCES_PLACEHOLDER');
  ok(hasIssue(tplCheck, 'LICENSE_NAME_MISSING') && hasIssue(tplCheck, 'LICENSE_ATTRIBUTION_MISSING'), 'template reports license placeholders');
  ok(tplCheck.issues.filter((i) => i.code === 'PLACEHOLDER_ASSET').length === 11, 'template reports all 11 placeholder assets with clear hint');
  ok(tplCheck.issues.every((i) => i.code && i.path && i.message), 'every issue has code/path/message');
  ok(describeIssue(tplCheck.issues[0]).includes('@') && describeIssue(tplCheck.issues[0]).includes('→'), 'describeIssue prints CODE @ path with an actionable hint');
  const initNew = path.join(tmpRoot, 'fresh-init');
  const inited = initKit(initNew, { id: 'fresh-skin', name: '全新皮肤', form: 'flash' });
  ok(inited.ok === true && readJson(path.join(initNew, 'skin-kit.json')).id === 'fresh-skin' && readJson(path.join(initNew, 'skin.json')).id === 'fresh-skin', 'init copies template and rewrites id/name');
  ok(readJson(path.join(initNew, 'motion-graph.json')).id === 'fresh-skin-graph', 'init rewrites motion-graph id');
  ok(initKit(initNew, { id: 'x' }).code === 'INIT_DEST_NOT_EMPTY', 'init refuses non-empty directory');
  ok(initKit(path.join(tmpRoot, 'bad-id'), { id: 'Bad Id' }).code === 'INIT_BAD_ID', 'init rejects bad id');
  ok(resolveInside(tmpRoot, '../x.webm') === '' && resolveInside(tmpRoot, 'C:/x.webm') === '' && resolveInside(tmpRoot, 'a\\b.webm') === '' && resolveInside(tmpRoot, 'anchors/idle.png') !== '', 'resolveInside rejects traversal/absolute/backslash');

  // ── C. 正例：合成透明色块夹具走通校验与打包 ──
  const posDir = path.join(tmpRoot, 'pos-kit');
  buildPositiveKit(posDir);
  const pos = await checkKit(posDir);
  if (!pos.ok) for (const i of pos.issues) console.error('  positive unexpected:', i.code, i.path, i.message);
  ok(pos.ok === true && pos.issues.length === 0, 'positive synthetic kit passes check');
  ok(Object.keys(pos.info.anchors).length === 3 && pos.info.loops.length === 3 && pos.info.edges.length === 4, 'positive kit checked 3 anchors / 3 loops / 4 edges');
  ok(pos.info.canvas.width === 160 && pos.info.canvas.height === 160, 'positive kit reports unified canvas 160x160');
  ok([...pos.info.loops, ...pos.info.edges].every((c) => c.frames === 12 && c.fps === 24 && c.measuredMs === 500), 'positive clips decoded: 12 frames @24fps / 500ms');
  ok([...pos.info.loops, ...pos.info.edges].every((c) => c.maxUnexpectedHolePx === 0), 'positive clips: zero unexpected internal holes');
  ok([...pos.info.loops, ...pos.info.edges].every((c) => c.spill.maxSpillRatio <= DEFAULT_LIMITS.maxSpillRatio && c.spill.maxGreenRatio <= DEFAULT_LIMITS.maxGreenSpillRatio), 'positive clips: edge spill within limits');
  ok([...pos.info.loops, ...pos.info.edges].every((c) => c.seamStart.iou >= 0.99 && c.seamEnd.iou >= 0.99 && (c.wrap === undefined || c.wrap.iou >= 0.99)), 'positive clips: first/last frames align with anchors');
  ok(pos.info.totals.bytes > 0 && pos.info.totals.bytes <= pos.info.limits.maxTotalBytes, 'positive kit total bytes within budget');
  const cliPos = spawnSync(process.execPath, [TOOL, 'check', posDir], { encoding: 'utf8', windowsHide: true });
  ok(cliPos.status === 0 && /校验通过/.test(cliPos.stdout), 'CLI check exits 0 and prints pass summary');

  // ── D. 清单/许可/来源的纯结构负例 ──
  const goodKit = readJson(path.join(posDir, 'skin-kit.json'));
  ok(validateKitManifest(goodKit, { root: posDir }).length === 0, 'good manifest has no structural issues');
  const m1 = JSON.parse(JSON.stringify(goodKit)); delete m1.license.attribution;
  ok(validateKitManifest(m1, { root: posDir }).some((i) => i.code === 'LICENSE_ATTRIBUTION_MISSING'), 'missing license attribution is rejected');
  const m2 = JSON.parse(JSON.stringify(goodKit)); m2.sources = [{ kind: 'generated', tool: '某模型', note: '首尾帧生成' }];
  const m2i = validateKitManifest(m2, { root: posDir });
  ok(m2i.some((i) => i.code === 'SOURCE_PROMPT_MISSING') && m2i.some((i) => i.code === 'SOURCE_COUNT_INVALID'), 'generated source without prompt/count is rejected');
  const m3 = JSON.parse(JSON.stringify(goodKit)); m3.sources = [];
  ok(validateKitManifest(m3, { root: posDir }).some((i) => i.code === 'SOURCES_MISSING'), 'empty sources is rejected');
  const m4 = JSON.parse(JSON.stringify(goodKit)); m4.files.graph = '../outside.json';
  ok(validateKitManifest(m4, { root: posDir }).some((i) => i.code === 'KIT_PATH_UNSAFE'), 'unsafe manifest file path is rejected');
  const m5 = JSON.parse(JSON.stringify(goodKit)); m5.limits = { madeUp: 3 };
  ok(validateKitManifest(m5, { root: posDir }).some((i) => i.code === 'KIT_LIMIT_UNKNOWN'), 'unknown limit key is rejected');
  const m6 = JSON.parse(JSON.stringify(goodKit)); m6.status = 'template';
  ok(validateKitManifest(m6, { root: posDir }).some((i) => i.code === 'KIT_STATUS_TEMPLATE'), 'status=template cannot pass as ready');

  // ── E. 动作图负例：空能力 / 缺循环 / 路线断点 / 未知能力引用 ──
  const emptyCap = cloneKit('neg-empty-cap', posDir);
  cloneGraph(emptyCap, (g) => { g.capabilities.flash = { poses: [], edges: [], routes: [], loops: [] }; });
  const rEmpty = await checkKit(emptyCap);
  ok(rEmpty.ok === false && hasIssue(rEmpty, 'CAPABILITY_EMPTY', 'capabilities/flash/poses'), 'empty capability (poses=[]) is rejected with path');

  const noCaps = cloneKit('neg-no-caps', posDir);
  cloneGraph(noCaps, (g) => { delete g.capabilities; });
  const rNoCaps = await checkKit(noCaps);
  ok(rNoCaps.ok === false && hasIssue(rNoCaps, 'CAPABILITIES_MISSING'), 'open graph without capabilities is rejected for real packs');

  const graphBad = cloneKit('neg-graph-struct', posDir);
  cloneGraph(graphBad, (g) => {
    g.nodes[1].loops = []; delete g.nodes[1].defaultLoop;
    g.routes[0].steps[1].edge = 'sit-to-idle';
    g.capabilities.flash.routes.push('ghost-route');
    g.capabilities.flash.edges.push('ghost-edge');
  });
  const rGraph = await checkKit(graphBad);
  ok(rGraph.ok === false, 'broken graph is rejected');
  ok(rGraph.issues.some((i) => i.code === 'GRAPH_NODE_LOOPS_EMPTY' || i.code === 'GRAPH_NODE_DEFAULT_LOOP_UNKNOWN'), 'missing loops on a pose is reported (GRAPH_*)');
  ok(rGraph.issues.some((i) => /^GRAPH_ROUTE_(STEP_ORDER|DISCONTINUOUS|EDGE_UNKNOWN)$/.test(i.code)), 'discontinuous route edge is reported (GRAPH_ROUTE_*)');
  ok(rGraph.issues.some((i) => /^GRAPH_CAPABILITY_(ROUTE_UNKNOWN|EDGE_UNKNOWN)$/.test(i.code)), 'unknown capability route/edge is reported (GRAPH_CAPABILITY_*)');
  ok(rGraph.issues.every((i) => i.path && i.path.startsWith('motion-graph.json#')), 'graph issues are path-located');

  // ── F. 媒体负例（各自独立夹具，一次校验覆盖多类） ──
  const mix1 = cloneKit('neg-mix1', posDir);
  fs.rmSync(path.join(mix1, 'edges', 'wave-to-idle.webm'));
  fs.writeFileSync(path.join(mix1, 'loops', 'idle-loop.webm'), Buffer.from('this is not a webm file, truncated garbage'));
  fs.copyFileSync(path.join(mix1, 'edges', 'sit-to-idle.webm'), path.join(mix1, 'edges', 'idle-to-sit.webm'));
  cloneGraph(mix1, (g) => { g.edges[2].src = '../evil.webm'; g.edges[0].durationMs = 2000; });
  cloneKitJson(mix1, (j) => { j.limits.maxEdgeBytes = 512; });
  const rMix1 = await checkKit(mix1);
  ok(rMix1.ok === false, 'mixed media-negative kit fails');
  ok(hasIssue(rMix1, 'CLIP_MISSING', 'edges/wave-to-idle.webm'), 'missing edge file is located (CLIP_MISSING @ edges/wave-to-idle.webm)');
  ok(rMix1.issues.find((i) => i.code === 'CLIP_MISSING' && i.path === 'edges/wave-to-idle.webm').hint.includes('edges/wave-to-idle.webm'), 'missing-file hint names the exact expected path');
  ok(hasIssue(rMix1, 'CLIP_DECODE_FAILED', 'loops/idle-loop.webm'), 'garbage/truncated clip is rejected as undecodable');
  ok(hasIssue(rMix1, 'SEAM_EDGE_START_DRIFT', 'edges/idle-to-sit.webm'), 'wrong edge clip is caught by first-frame≈source-anchor seam check');
  ok(hasIssue(rMix1, 'DURATION_MISMATCH', 'edges/0'), 'declared duration mismatch is caught');
  ok(rMix1.issues.some((i) => i.code === 'CLIP_PATH_UNSAFE' && i.path.includes('../evil.webm')), 'path traversal in graph src is rejected');
  ok(rMix1.issues.filter((i) => i.code === 'BYTES_OVER_LIMIT').length >= 2 && rMix1.issues.some((i) => i.code === 'BYTES_OVER_LIMIT' && i.path.startsWith('edges/')), 'over-budget edge is rejected with path');
  ok(rMix1.issues.some((i) => i.code === 'CLIP_MISSING' && i.hint) && rMix1.issues.length >= 7, 'negative report lists actionable issues');

  const mix2 = cloneKit('neg-mix2', posDir);
  // hole：中间 16×16 全透明；spill：绿色半透明光晕；no-alpha：不透明 yuv420p；anchor no alpha：rgb24 PNG
  ff(['-loop', '1', '-framerate', '24', '-t', '1.0', '-i', path.join(mix2, 'anchors', 'idle.png'), '-filter_complex', '[0:v]format=rgba[base];color=c=white:s=160x160:r=24:d=1,format=gray,drawbox=x=72:y=72:w=16:h=16:color=black:t=fill[mask];[base][mask]alphamerge,format=yuva420p[out]', '-map', '[out]', '-t', '1.0', ...vp9Args(path.join(mix2, 'loops', 'idle-loop.webm'))]);
  ff(['-filter_complex', 'color=c=black@0.0:s=160x160:r=24:d=1,format=rgba[bg];color=c=0x00ff00@0.5:s=100x100:r=24:d=1,format=rgba[g];color=c=0xff8040:s=80x80:r=24:d=1,format=rgba[o];[bg][g]overlay=30:30:format=auto[t];[t][o]overlay=40:40:format=auto,format=yuva420p[out]', '-map', '[out]', '-t', '1.0', ...vp9Args(path.join(mix2, 'loops', 'wave-loop.webm'), 24)]);
  ff(['-loop', '1', '-framerate', '24', '-t', '1.0', '-i', path.join(mix2, 'anchors', 'sit.png'), '-t', '1.0', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuv420p', '-auto-alt-ref', '0', '-b:v', '0', '-crf', '40', '-an', '-r', '24', path.join(mix2, 'loops', 'sit-loop.webm')]);
  ff(['-filter_complex', ANCHOR_FILTERS.sit.replace(/,format=rgba$/, ',format=rgb24'), '-frames:v', '1', path.join(mix2, 'anchors', 'sit.png')]);
  const rMix2 = await checkKit(mix2);
  ok(rMix2.ok === false, 'hole/spill/no-alpha kit fails');
  ok(hasIssue(rMix2, 'INTERNAL_HOLE', 'loops/idle-loop.webm'), 'internal transparent hole (16x16) is detected and located');
  ok(hasIssue(rMix2, 'SPILL_EDGE', 'loops/wave-loop.webm') && hasIssue(rMix2, 'SPILL_GREEN', 'loops/wave-loop.webm'), 'green translucent fringe triggers spill/green-spill checks');
  ok(hasIssue(rMix2, 'ALPHA_MISSING', 'loops/sit-loop.webm'), 'opaque WebM without alpha channel is rejected');
  ok(hasIssue(rMix2, 'ANCHOR_NO_ALPHA', 'anchors/sit.png'), 'opaque anchor PNG is rejected (ANCHOR_NO_ALPHA)');

  const mix3 = cloneKit('neg-fps', posDir);
  encodeLoop(mix3, 'sit', 12);
  const rMix3 = await checkKit(mix3);
  ok(rMix3.ok === false && hasIssue(rMix3, 'FPS_OUT_OF_RANGE', 'loops/sit-loop.webm'), '12fps clip is rejected as out of fps range');

  const mixStruct = cloneKit('neg-struct', posDir);
  cloneGraph(mixStruct, (g) => { g.nodes[0].loops[0].durationMs = 2000; g.nodes[2].loops[0].sha256 = '0'.repeat(64); g.nodes[2].loops[0].bytes = 1; });
  ff(['-filter_complex', 'color=c=0xff8040:s=64x64,format=rgba[fg];color=c=black@0.0:s=120x120,format=rgba[bg];[bg][fg]overlay=28:28:format=auto,format=rgba', '-frames:v', '1', path.join(mixStruct, 'anchors', 'wave.png')]);
  const rStruct = await checkKit(mixStruct);
  ok(rStruct.ok === false && hasIssue(rStruct, 'DURATION_MISMATCH', 'nodes/idle/loops/idle-loop'), 'loop durationMs mismatch is rejected with declared path');
  ok(hasIssue(rStruct, 'SHA256_MISMATCH', 'nodes/wave/loops/wave-loop') && hasIssue(rStruct, 'BYTES_MISMATCH', 'nodes/wave/loops/wave-loop'), 'declared sha256/bytes mismatches are caught');
  ok(hasIssue(rStruct, 'CANVAS_MISMATCH', 'anchors/wave.png'), 'anchor with a different canvas size is rejected (CANVAS_MISMATCH)');

  const cliBad = spawnSync(process.execPath, [TOOL, 'check', emptyCap, '--json'], { encoding: 'utf8', windowsHide: true });
  ok(cliBad.status === 1, 'CLI check exits 1 on bad kit');
  let cliJson = null; try { cliJson = JSON.parse(cliBad.stdout); } catch {}
  ok(cliJson && cliJson.ok === false && Array.isArray(cliJson.issues) && cliJson.issues.some((i) => i.code === 'CAPABILITY_EMPTY'), 'CLI --json returns machine-readable issues');
  const cliHelp = spawnSync(process.execPath, [TOOL, '--help'], { encoding: 'utf8', windowsHide: true });
  ok(cliHelp.status === 0 && /退出码/.test(cliHelp.stdout), 'CLI --help exits 0');
  const cliUnknown = spawnSync(process.execPath, [TOOL, 'nonsense'], { encoding: 'utf8', windowsHide: true });
  ok(cliUnknown.status === 2, 'CLI unknown command exits 2');

  // ── G. 打包：只收校验通过的包；手机清单版本/哈希/核心裁剪；坏包不写出 ──
  const outDir = path.join(tmpRoot, 'pack-out');
  const packed = await packKit(posDir, outDir);
  if (!packed.ok) console.error('  pack unexpected:', packed.code, packed.error);
  ok(packed.ok === true && packed.packId === 'demo-skin', 'pack succeeds for valid kit');
  ok(fs.existsSync(path.join(outDir, 'motion-graph.json')) && fs.existsSync(path.join(outDir, 'skin.json')) && fs.existsSync(path.join(outDir, 'sources', 'ledger.json')) && fs.existsSync(path.join(outDir, 'mobile-manifest.json')) && fs.existsSync(path.join(outDir, 'pack-report.json')), 'pack writes kit files + mobile manifest + report');
  const mobile = readJson(path.join(outDir, 'mobile-manifest.json'));
  const report = readJson(path.join(outDir, 'pack-report.json'));
  ok(mobile.kind === kit.MOBILE_PLAN_KIND && mobile.packId === 'demo-skin' && mobile.form === 'flash' && mobile.render === 'motion-graph', 'mobile manifest has expected kind/pack/form');
  ok(mobile.entries.length === 10 && mobile.entries.every((e) => petAssets.PET_ASSET_ID_RE.test(e.id) && petAssets.PET_ASSET_SHA256_RE.test(e.sha256) && petAssets.petAssetSha256 && e.bytes <= petAssets.PET_ASSET_MAX_FILE_BYTES), 'mobile entries satisfy existing pet-assets id/sha/bytes contracts');
  ok(mobile.version === petAssets.petAssetVersionOf(mobile.entries) && /^pet-v1-[a-f0-9]{12}$/.test(mobile.version), 'mobile version derived by existing petAssetVersionOf()');
  ok(mobile.version === report.mobileVersion && report.mobileEntries === 10, 'pack-report mobile version/entries match mobile manifest');
  ok(['anchor-idle', 'loop-idle-loop', 'edge-idle-to-sit', 'edge-idle-to-wave'].every((id) => mobile.core.includes(id)) && ['anchor-sit', 'loop-sit-loop', 'anchor-wave', 'loop-wave-loop'].every((id) => mobile.onDemand.includes(id)), 'mobile plan splits core (safety pose loops + incident edges) vs on-demand');
  ok(mobile.core.length + mobile.onDemand.length === mobile.entries.length && mobile.totalBytes === mobile.entries.reduce((n, e) => n + e.bytes, 0), 'mobile core + on-demand covers every entry and totals bytes');
  const reportOk = report.files.every((f) => petAssets.petAssetSha256(fs.readFileSync(path.join(outDir, ...f.file.split('/')))) === f.sha256 && fs.statSync(path.join(outDir, ...f.file.split('/'))).size === f.bytes);
  ok(reportOk && report.files.length === 15, 'pack-report hashes/bytes match the 15 copied kit files');
  const repacked = await packKit(posDir, outDir);
  ok(repacked.ok === false && repacked.code === 'OUT_NOT_EMPTY', 'pack refuses non-empty output without --force');
  const badOut = path.join(tmpRoot, 'pack-bad-out');
  const badPack = await packKit(emptyCap, badOut);
  ok(badPack.ok === false && badPack.code === 'KIT_CHECK_FAILED' && !fs.existsSync(badOut), 'bad kit is not packaged (no output dir created)');
  ok(badPack.issues && badPack.issues.length >= 1 && badPack.issues.some((i) => i.code === 'CAPABILITY_EMPTY'), 'failed pack returns the locating issues');
  const cliPack = spawnSync(process.execPath, [TOOL, 'pack', posDir, '--out', path.join(tmpRoot, 'pack-cli-out'), '--json'], { encoding: 'utf8', windowsHide: true });
  let cliPackJson = null; try { cliPackJson = JSON.parse(cliPack.stdout); } catch {}
  ok(cliPack.status === 0 && cliPackJson && cliPackJson.ok === true && cliPackJson.mobileVersion === packed.mobileVersion, 'CLI pack exits 0 and reports the same mobile version');

  // ── H. 文档/衔接：手册存在且引用模板与 CLI；现有素材契约常量未被放宽 ──
  const docFile = path.join(ROOT, 'docs', 'PET-SKIN-PIPELINE.md');
  ok(fs.existsSync(docFile), 'docs/PET-SKIN-PIPELINE.md exists');
  const docText = fs.existsSync(docFile) ? fs.readFileSync(docFile, 'utf8') : '';
  ok(docText.includes('skin-kit.mjs') && docText.includes('templates/skin-kit') && docText.includes('genzai-v4') && docText.includes('flash-next') && docText.includes('水彩鲸'), 'pipeline doc covers CLI/template + three example skins');
  ok(DEFAULT_LIMITS.maxEdgeBytes === petAssets.PET_ASSET_MAX_FILE_BYTES && DEFAULT_LIMITS.maxLoopBytes === petAssets.PET_ASSET_MAX_FILE_BYTES && DEFAULT_LIMITS.maxTotalBytes === 45 * 1024 * 1024, 'default byte budgets: 2MiB per clip / 45MiB total');
  ok(pos.info.limits.maxEdgeBytes <= petAssets.PET_ASSET_MAX_FILE_BYTES, 'per-clip budget can never exceed the mobile 2MiB hard cap');
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

if (failures.length) {
  console.error(`❌ test-pet-skin-kit：${passed} 通过，${failures.length} 失败`);
  for (const f of failures) console.error('   - ' + f);
  process.exit(1);
}
console.log(`✅ test-pet-skin-kit 通过：${passed} 项断言（含合成正例 + 负例 + 打包/手机清单 + R8 契约）`);
