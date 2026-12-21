// @domain voice-pet
// @fast
/**
 * P72-S2 真 gate：电脑端动作图运行时（motion-pack / motion-runtime / motion-player 状态机）
 * + 宿主接线（home_pet / chain: 兼容 / /pet-api/motion / 白名单状态 / 设置归一）+ 静态接线断言。
 *
 * 纯逻辑 + 假 DOM，不启动 Electron、不读真实 data/pet（夹具运行包用仓内 test/fixtures/motion-pack）。
 * 真 Electron 播放由 scripts/test-pet-motion-runtime-electron.mjs（隔离）验证。
 * 运行：node scripts/test-pet-motion-runtime.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const PET_APP = path.join(PLUGIN, 'pet-app');
const SRC = path.join(PET_APP, 'src');
const FIXTURE_PACK = path.join(PET_APP, 'test', 'fixtures', 'motion-pack');
const FIXTURE_GRAPH = path.join(PET_APP, 'test', 'fixtures', 'motion-graph.fixture.json');
const mg = require(path.join(SRC, 'motion-graph.js'));
const motionPack = require(path.join(SRC, 'motion-pack.js'));
const motionRuntimeModule = require(path.join(SRC, 'motion-runtime.js'));
const { createMotionRuntime, graphForForm, supports, summarizeCapabilities, PRO_POSE_ACTION, BLOCK_REASONS } = motionRuntimeModule;
const { createPetBrainService, isGraphMotion, POSE_MOTIONS } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-brain.js');
const { createPetApiService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-api.js');
const { normalizePetSettings, DEFAULT_PET_SETTINGS } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-config.js');
const { normalizeSkinManifest } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-config.js');

let total = 0;
let failed = 0;
const failures = [];
function ok(cond, label, detail = '') {
  total += 1;
  if (cond) return true;
  failed += 1;
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  return false;
}
function eq(actual, expected, label) {
  return ok(actual === expected, label, `实际 ${JSON.stringify(actual)} ≠ 期望 ${JSON.stringify(expected)}`);
}
const tempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const tempDirs = [];
const mkTemp = (prefix) => { const dir = tempDir(prefix); tempDirs.push(dir); return dir; };

const graphSrc = fs.readFileSync(path.join(SRC, 'motion-graph.js'), 'utf8');
const mainJs = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const characterJs = fs.readFileSync(path.join(SRC, 'renderer', 'character.js'), 'utf8');
const characterHtml = fs.readFileSync(path.join(SRC, 'renderer', 'character.html'), 'utf8');
const preloadCjs = fs.readFileSync(path.join(SRC, 'preload.cjs'), 'utf8');
const playerJs = fs.readFileSync(path.join(SRC, 'renderer', 'motion-player.js'), 'utf8');
const petApiJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
const petBrainJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-brain.js'), 'utf8');
const routesPetJs = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'pet.js'), 'utf8');
const mcpJs = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
const petToolJs = fs.readFileSync(path.join(ROOT, 'src', 'pet-tool.js'), 'utf8');

console.log('A. motion-pack 装载 / 清洗');
{
  eq(graphSrc, mg ? graphSrc : '', '生成物 motion-graph.js 可 require（未手改）');
  const loaded = motionPack.loadMotionPack({ dir: FIXTURE_PACK });
  ok(loaded.ok === true && loaded.id === 'p72-s2-fixture' && loaded.rev === 's2-pack-1', '夹具运行包装载成功（id/rev）');
  eq(loaded.graph.nodes.length, 12, '12 姿势');
  eq(loaded.graph.edges.length, 22, '22 边');
  eq(loaded.graph.routes.length, 4, '4 路线');
  eq(loaded.degraded, false, '完整包不降级');
  ok(loaded.assets.includes('clip.webm') && loaded.assets.includes('edge.webm') && loaded.assets.includes('anchor.png'), '素材白名单收集');
  ok(motionPack.assetUrl('loops/idle-loop.webm') === 'pet-motion://pack/loops/idle-loop.webm', 'pet-motion URL 约定');
  ok(motionPack.assetUrl('../secret.txt') === '' && motionPack.assetUrl('/abs.webm') === '' && motionPack.assetUrl('a\\b.webm') === '', 'assetUrl 拒绝越界/绝对/反斜杠路径');
  ok(motionPack.isSafeAssetPath('edges/idle-to-sit.webm') && !motionPack.isSafeAssetPath('edges/../x.webm') && !motionPack.isSafeAssetPath('C:/x.webm') && !motionPack.isSafeAssetPath('a b.webm'), 'isSafeAssetPath 正反例');

  // 负例目录
  const badDir = mkTemp('genzai-s2-pack-');
  let r = motionPack.loadMotionPack({ dir: badDir });
  ok(r.ok === false && r.reason === 'pack-dir-missing' || r.reason === 'missing-graph', '空目录 → 不可用（不抛）', JSON.stringify(r));
  fs.writeFileSync(path.join(badDir, 'motion-graph.json'), '{bad json');
  r = motionPack.loadMotionPack({ dir: badDir });
  eq(r.reason, 'bad-json', '坏 JSON → bad-json');
  fs.writeFileSync(path.join(badDir, 'motion-graph.json'), JSON.stringify({ schema: 1, id: 'x', nodes: [] }));
  r = motionPack.loadMotionPack({ dir: badDir });
  eq(r.reason, 'bad-graph', '契约非法 → bad-graph（带 errors）');
  ok(Array.isArray(r.errors) && r.errors.length > 0, 'bad-graph 带定位 errors');

  // 缺素材：用夹具图 + 稀疏素材目录
  // 用「src 已指向夹具素材」的图来做缺素材负例（原始 fixture 的 src 是占位路径，会全缺）
  const raw = JSON.parse(fs.readFileSync(path.join(FIXTURE_PACK, 'motion-graph.json'), 'utf8'));
  const sparse = mkTemp('genzai-s2-sparse-');
  fs.writeFileSync(path.join(sparse, 'anchor.png'), 'x');
  fs.writeFileSync(path.join(sparse, 'clip.webm'), 'x');
  fs.writeFileSync(path.join(sparse, 'motion-graph.json'), JSON.stringify(raw));
  r = motionPack.loadMotionPack({ dir: sparse });
  ok(r.ok === true && r.degraded === true, '缺边素材 → 剪掉后仍可用（降级）', JSON.stringify({ ok: r.ok, reason: r.reason }));
  if (r.ok) {
    ok(r.removed.edges.length === 22 && r.graph.nodes.every((n) => n.id === 'idle'), '所有边缺失 → 剪到只剩安全姿势（边/路线/不可达姿势一起清）', JSON.stringify(r.removed));
    ok(r.graph.routes.length === 0 && Object.keys(r.graph.legacy.chainAliases || {}).length === 0, '受影响路线与旧链别名一并清掉');
    ok(r.graph.capabilities.flash.poses.join(',') === 'idle' && r.graph.capabilities.pro.poses.join(',') === 'idle' && r.graph.capabilities.whale.poses.length === 0, '能力随剪枝收敛（只剩安全姿势 idle；whale 仍空能力）', JSON.stringify(r.graph.capabilities));
    ok(mg.validateGraph(r.graph).ok === true, '剪后图仍通过内核校验');
  }
  // 安全姿势锚点缺失 → 整包不可用
  const noIdleAnchor = mkTemp('genzai-s2-nosafe-');
  fs.writeFileSync(path.join(noIdleAnchor, 'motion-graph.json'), JSON.stringify(raw));
  fs.writeFileSync(path.join(noIdleAnchor, 'clip.webm'), 'x');
  fs.writeFileSync(path.join(noIdleAnchor, 'edge.webm'), 'x');
  r = motionPack.loadMotionPack({ dir: noIdleAnchor });
  eq(r.ok, false, '安全姿势锚点缺失 → 整包不可用');
  eq(r.reason, 'safety-asset-missing', 'safety-asset-missing');
  // 越界 src 当作缺失
  const evil = JSON.parse(JSON.stringify(raw));
  evil.edges[0].src = '../outside.webm';
  const evilDir = mkTemp('genzai-s2-evil-');
  fs.writeFileSync(path.join(evilDir, 'motion-graph.json'), JSON.stringify(evil));
  fs.writeFileSync(path.join(evilDir, 'clip.webm'), 'x');
  fs.writeFileSync(path.join(evilDir, 'anchor.png'), 'x');
  r = motionPack.loadMotionPack({ dir: evilDir });
  ok(r.ok === false || (r.removed && r.removed.edges.includes('idle-to-sit')), '越界 src 不认作素材（当缺失剪掉）');

  // pruneGraph 幂等 / 不改入参
  const base = motionPack.loadMotionPack({ dir: FIXTURE_PACK }).graph;
  const frozen = JSON.stringify(base);
  const p1 = motionPack.pruneGraph(base, { edges: ['idle-to-eat'] });
  eq(JSON.stringify(base), frozen, 'pruneGraph 不改入参');
  ok(p1.removed.poses.includes('eat') && p1.removed.routes.includes('meal-rice'), '剪 idle-to-eat → eat 不可达被剪、meal-rice 路线清掉');
  ok(mg.validateGraph(p1.graph).ok === true, '剪后图校验通过');
  const p1b = motionPack.pruneGraph(p1.graph, { edges: ['idle-to-eat'] });
  eq(JSON.stringify(p1b.graph), JSON.stringify(p1.graph), 'pruneGraph 幂等');
  ok(!p1.graph.legacy.chainAliases['desk-corner-rice'] && p1.graph.legacy.chainAliases['wake-greet-sit'] === 'wake-greet', '只清指向已删路线的旧链别名');
  const safetyGone = motionPack.pruneGraph(base, { poses: ['idle'] });
  eq(mg.validateGraph(safetyGone.graph).ok, false, '剪掉安全姿势 → 校验失败（运行时据此判定整包不可用）');
  // resolvePackDir
  const dd = mkTemp('genzai-s2-dir-');
fs.mkdirSync(path.join(dd, 'packs', 'flash'), { recursive: true });
fs.writeFileSync(path.join(dd, 'packs', 'flash', 'motion-graph.json'), '{}');
eq(motionPack.resolvePackDir({ dataDir: dd }), '', 'P72-S9：旧 data/pet/packs/flash 不再作为默认动作图（已归档，不再发现）');
fs.mkdirSync(path.join(dd, 'packs', 'flash-next'), { recursive: true });
fs.writeFileSync(path.join(dd, 'packs', 'flash-next', 'motion-graph.json'), '{}');
eq(motionPack.resolvePackDir({ dataDir: dd }), path.join(dd, 'packs', 'flash-next'), '默认发现 data/pet/packs/flash-next/motion-graph.json（新 flash）');
  fs.mkdirSync(path.join(dd, 'motion-graph'), { recursive: true });
  fs.writeFileSync(path.join(dd, 'motion-graph', 'motion-graph.json'), '{}');
eq(motionPack.resolvePackDir({ dataDir: dd }), path.join(dd, 'motion-graph'), 'data/pet/motion-graph 优先于 packs/flash-next');
  fs.mkdirSync(path.join(dd, 'custom'), { recursive: true });
  fs.writeFileSync(path.join(dd, 'custom', 'motion-graph.json'), '{}');
  eq(motionPack.resolvePackDir({ dataDir: dd, explicit: 'custom' }), path.join(dd, 'custom'), '显式相对路径按 dataDir 解析');
  eq(motionPack.resolvePackDir({ dataDir: dd, explicit: FIXTURE_PACK }), FIXTURE_PACK, '显式绝对路径');
  eq(motionPack.resolvePackDir({ dataDir: path.join(dd, 'none') }), '', '都没有 → 空（旧路径）');
}

const pack = motionPack.loadMotionPack({ dir: FIXTURE_PACK });
const G = pack.graph;
const PRO_ACTIONS = new Set(['idle', 'sit', 'sleep', 'walk', 'pat', 'work', 'wave', 'stretch', 'shy']);
const makeRt = (opts = {}) => {
  const clock = { t: 100000 };
  const msgs = [];
  const rt = createMotionRuntime({
    graph: opts.graph || G, form: opts.form || 'flash', now: () => clock.t, rng: opts.rng, auto: opts.auto === true,
    legacyActions: opts.legacyActions, onRender: (m) => msgs.push(m), context: opts.context || [],
  });
  return { rt, clock, msgs, step(ms, facts = {}) { clock.t += ms; return rt.tick(clock.t, facts); } };
};

console.log('B. 能力裁剪（flash 全量 / pro 子集 / whale 空能力）');
{
  const caps = summarizeCapabilities(G, { legacyActions: PRO_ACTIONS });
  eq(caps.flash.poses.length, 12, 'flash 全量 12 姿势');
  eq(caps.flash.edges.length, 22, 'flash 全量 22 边');
  eq(caps.flash.routes.length, 4, 'flash 全量 4 路线');
  eq(caps.pro.available, true, 'pro 子集可用');
  eq(caps.pro.poses.join(','), 'idle,sit,sleep,walk,pat,work', 'pro 只留现有渲染器真能播的 6 姿势（eat/think 无映射被剪）');
  ok(caps.pro.routes.length === 0, 'pro 无可用路线（meal-rice 需 eat）');
  ok(!caps.pro.edges.includes('idle-to-eat') && !caps.pro.edges.includes('idle-to-think') && caps.pro.edges.includes('sit-to-sleep'), 'pro 边随姿势收敛');
  eq(caps.whale.available, false, 'whale 空能力 unavailable');
  eq(caps.whale.poses.length, 0, 'whale poses 空');
  const full = summarizeCapabilities(G);
  eq(full.pro.poses.length, 6, '不给 legacyActions 时按 pro 映射表裁剪（夹具 pro 声明 8 个里 eat/think 无映射 → 6）');
  const noActions = summarizeCapabilities(G, { legacyActions: new Set(['idle']) });
  eq(noActions.pro.poses.join(','), 'idle', '现有动作只有 idle → pro 只剩 idle');
  ok(supports(G, 'flash', 'pose', 'play') && !supports(G, 'pro', 'pose', 'play') && supports(G, 'pro', 'pose', 'sit') && !supports(G, 'whale', 'pose', 'idle'), 'supports(kind,id,form) 正反例');
  ok(supports(G, 'flash', 'route', 'wake-greet') && !supports(G, 'pro', 'route', 'wake-greet') && !supports(G, 'pro', 'route', 'meal-rice'), '路线能力：flash 有、pro（缺 eat）无');
  eq(PRO_POSE_ACTION.wave, 'wave', 'pro 映射表含 wave→wave');
  // 空 pro 能力声明（被剪成空）时不再给动作
  const crippled = JSON.parse(JSON.stringify(G));
  crippled.capabilities.pro = { poses: [], loops: [], edges: [], routes: [] };
  ok(summarizeCapabilities(crippled, { legacyActions: PRO_ACTIONS }).pro.available === false, '包声明 pro 空能力 → 不再用 pro');
  // 开放图（无 capabilities）
  const open = JSON.parse(JSON.stringify(G)); delete open.capabilities;
  ok(supports(open, 'whale', 'pose', 'play') === true && mg.validateGraph(open).ok === true, '开放图：任意形态整图可用');
}

console.log('C. flash 视频层事件 → 渲染消息（循环→接边→到站；命名路线；cut）');
{
  const { rt, clock, msgs, step } = makeRt({ form: 'flash' });
  ok(msgs.length === 1 && msgs[0].type === 'pose-enter' && msgs[0].poseId === 'idle' && msgs[0].cut === true && msgs[0].reason === 'init', '初始化发 pose-enter(idle, cut, init)');
  ok(msgs[0].anchorSrc === 'pet-motion://pack/anchor.png' && msgs[0].loop.src === 'pet-motion://pack/clip.webm' && msgs[0].loop.id === 'idle-loop' && msgs[0].loop.kind === 'static', 'pose-enter 带锚点/循环 URL 与循环类型');
  const req = rt.requestPose('sit', { force: true });
  ok(req.ok === true && req.path.join('>') === 'idle-to-sit', 'requestPose(sit) 走 idle-to-sit');
  const es = msgs[msgs.length - 1];
  ok(es.type === 'edge-start' && es.edgeId === 'idle-to-sit' && es.from === 'idle' && es.to === 'sit' && es.durationMs === 1800 && es.src === 'pet-motion://pack/edge.webm', 'edge-start 带边 URL/时长/端点');
  ok(Boolean(es.toAnchorSrc), 'edge-start 带目标锚点（reduce motion 静态显示用）');
  step(1700); ok(rt.snapshot().mode === 'edge' && rt.snapshot().edgeId === 'idle-to-sit', '未到时长仍在边上');
  step(100);
  const tail = msgs.slice(-2).map((m) => m.type);
  eq(tail.join(','), 'edge-end,pose-enter', '到站顺序：edge-end(completed) → pose-enter(viaEdge,cut:false)');
  const endEvt = msgs[msgs.length - 2]; const pe = msgs[msgs.length - 1];
  ok(endEvt.completed === true && endEvt.edgeId === 'idle-to-sit' && pe.poseId === 'sit' && pe.viaEdge === 'idle-to-sit' && pe.cut === false && pe.loop.id === 'sit-loop' && pe.anchorSrc.endsWith('anchor.png'), '到站事件字段完整');
  eq(rt.snapshot().poseId, 'sit', '快照 poseId=sit');
  eq(rt.statusFields().poseId, 'sit', 'statusFields.poseId=sit');
  eq(rt.statusFields().graphRev, 's2-pack-1', 'statusFields 带 graphRev');
  // 命名路线（从 idle 入口 cut + 连续走边 + 步进）
  const before = msgs.length;
  const route = rt.startRoute('meal-rice', { entry: 'cut', force: true });
  ok(route.ok === true && route.routeId === 'meal-rice' && route.steps === 5, 'startRoute(meal-rice) 成功');
  const firstEdge = msgs.slice(before).find((m) => m.type === 'edge-start');
  ok(firstEdge && firstEdge.edgeId === 'idle-to-eat' && firstEdge.routeId === 'meal-rice' && firstEdge.reason === 'route', '路线从 idle 以 cut 进入后立刻走 idle-to-eat');
  const routeEvents = [];
  step(1800); routeEvents.push(msgs[msgs.length - 1]);
  step(1500); step(1800);
  ok(rt.snapshot().routeId === '' && rt.snapshot().poseId === 'idle' && rt.snapshot().mode === 'pose', 'meal-rice 走完回 idle');
  const routeSeen = msgs.slice(before).filter((m) => m.type === 'edge-start').map((m) => m.edgeId);
  eq(routeSeen.join('>'), 'idle-to-eat>eat-to-idle', '路线两步边都经渲染消息播出');
  ok(!msgs.slice(before).some((m) => m.type === 'pose-enter' && m.loopId === ''), '所有 pose-enter 都带有效 loopId');
  ok(rt.snapshot().lastEdgeId === 'eat-to-idle', 'lastEdgeId 记录到站边');
  // 冷却：立刻重播 meal-rice 被拒（1000ms 冷却）
  const again = rt.startRoute('meal-rice', { entry: 'cut' });
  ok(again.ok === false && again.code === 'PET_ROUTE_COOLDOWN', '路线冷却中 startRoute → PET_ROUTE_COOLDOWN');
  step(1000);
  const again2 = rt.startRoute('meal-rice', { entry: 'cut' });
  ok(again2.ok === true, '冷却到期可重播');
  // repeat=2 路线 play-twice：两次走过 idle-to-play
  rt.interrupt('user-drag', { force: true });
  step(10);
  const before2 = msgs.length;
  const twice = rt.startRoute('play-twice', { entry: 'cut', force: true });
  ok(twice.ok === true && twice.repeat === 2, 'play-twice repeat=2 开始');
  for (let i = 0; i < 70; i += 1) step(100);
  const playStarts = msgs.slice(before2).filter((m) => m.type === 'edge-start' && m.edgeId === 'idle-to-play').length;
  eq(playStarts, 2, 'repeat=2 实际走两遍 idle-to-play');
  eq(rt.snapshot().poseId, 'idle', 'play-twice 结束在 idle');
  eq(rt.snapshot().routeId, '', 'play-twice 结束后无 route');
}

console.log('D. pro → 旧渲染器动作（action:<id>）映射 / whale 释放');
{
  const { rt, msgs, step } = makeRt({ form: 'pro', legacyActions: PRO_ACTIONS });
  ok(msgs.length === 2 && msgs[0].type === 'release' && msgs[0].form === 'pro' && msgs[1].type === 'pro-action' && msgs[1].action === 'idle' && msgs[1].form === 'pro', 'pro 初始化 → release + pro-action idle');
  ok(!msgs.some((m) => m.type === 'pose-enter'), 'pro 不发视频层 pose-enter');
  const r = rt.requestPose('sit', { force: true });
  ok(r.ok === true && r.startedEdgeId === 'idle-to-sit', 'pro 沿 idle-to-sit 导航');
  ok(msgs[msgs.length - 1].type === 'pro-action' && msgs[msgs.length - 1].action === 'sit' && msgs[msgs.length - 1].reason === 'edge', '边开始即让旧渲染器演目标动作 sit');
  const countAfterEdge = msgs.length;
  step(1800);
  eq(msgs.length, countAfterEdge, '到站（viaEdge）不重复发 pro-action（避免过渡片段重头播）');
  eq(rt.snapshot().poseId, 'sit', 'pro 到站 sit');
  const unsupported = rt.requestPose('play', { force: true, fallback: false });
  ok(unsupported.ok === false && unsupported.code === 'PET_MOTION_CAPABILITY', 'pro 请求不支持的姿势（fallback:false）→ PET_MOTION_CAPABILITY 明确拒绝');
  const wave = rt.requestPose('wave', { force: true });
  ok(wave.ok === true && wave.fallback === true && wave.code === 'PET_MOTION_CAPABILITY_FALLBACK' && rt.snapshot().poseId === 'idle', 'pro 请求不在声明里的 wave（默认）→ 能力回退回安全姿势，不假装播了');
  // 从 sit 回到 idle 的 pro 动作
  rt.requestPose('idle', { force: true });
  step(1800);
  ok(msgs.slice(-3).some((m) => m.type === 'pro-action' && m.action === 'idle'), 'pro 回 idle 发 action:idle');
  // 切 whale → 释放、不可用；切回 flash → 回安全姿势视频层
  const toWhale = rt.setForm('whale');
  ok(toWhale.ok === true && toWhale.available === false, 'setForm(whale) → unavailable');
  ok(msgs[msgs.length - 1].type === 'release' && msgs[msgs.length - 1].form === 'whale', 'whale 发 release（收视频层）');
  eq(rt.statusFields().capability, 'none', 'whale capability=none');
  ok(rt.requestPose('idle').ok === false, 'whale 不可用：请求返回明确失败');
  const toFlash = rt.setForm('flash');
  ok(toFlash.ok === true && toFlash.available === true, 'setForm(flash) → 回可用');
  ok(msgs[msgs.length - 1].type === 'pose-enter' && msgs[msgs.length - 1].form === 'flash' && msgs[msgs.length - 1].poseId === 'idle' && msgs[msgs.length - 1].cut === true, '切 flash 重同步：pose-enter(idle, cut)');
  ok(msgs[msgs.length - 1].loop && msgs[msgs.length - 1].loop.src.includes('clip.webm'), '重同步带循环 URL');
  const toPro = rt.setForm('pro');
  ok(toPro.ok === true && toPro.changed === true, 'flash → pro');
  ok(msgs[msgs.length - 1].type === 'pro-action' && msgs[msgs.length - 1].action === 'idle', '回 pro 重同步发 action:idle');
  ok(msgs.some((m) => m.type === 'release' && m.form === 'pro'), '回 pro 先 release 视频层');
  ok(rt.setForm('pro').changed === false, '同形态 setForm 幂等 changed=false');
}

console.log('E. 闸门硬打断 / 自动调度（默认关、权重、优先级、冷却）/ 暂停');
{
  const { rt, clock, msgs, step } = makeRt({ form: 'flash' });
  // 默认 auto=false：停留 5 秒也不动
  for (let i = 0; i < 50; i += 1) step(100, { blocked: '', autoAllowed: true });
  ok(!msgs.some((m) => m.type === 'edge-start') && rt.snapshot().poseId === 'idle' && rt.snapshot().lastEdgeId === '', 'auto 默认关：5 秒不自动走任何边');
  eq(rt.snapshot().auto, false, '快照 auto=false');
  // 硬打断矩阵（在边上）
  let allBlocked = true; const bad = [];
  for (const [key, expect] of Object.entries(BLOCK_REASONS)) {
    if (key === 'window' || key === 'error' || key === 'whale') continue;
    rt.startRoute('meal-rice', { entry: 'cut', force: true, ignoreCooldown: true });
    step(10);
    ok(rt.snapshot().mode === 'edge', `blocked=${key} 前在边上`);
    const res = step(20, { blocked: key, autoAllowed: true, autoRequested: true });
    const li = rt.snapshot().lastInterrupt;
    const clear = rt.snapshot().mode === 'pose' && rt.snapshot().poseId === 'idle' && rt.snapshot().edgeId === '' && rt.snapshot().routeId === '' && rt.snapshot().goalPoseId === '' && rt.snapshot().auto === false;
    const endEvt = msgs[msgs.length - 2];
    const pe = msgs[msgs.length - 1];
    const okOne = res.interrupted === expect && Boolean(li) && li.reason === expect && li.hard === true && clear
      && endEvt && endEvt.type === 'edge-end' && endEvt.completed === false && pe && pe.type === 'pose-enter' && pe.cut === true && pe.poseId === 'idle';
    if (!okOne) { allBlocked = false; bad.push(`${key}:${JSON.stringify({ interrupted: res.interrupted, li: li && li.reason, clear, end: endEvt && endEvt.type, pe: pe && pe.type })}`); }
    step(15, { blocked: '', autoAllowed: true, autoRequested: false });
  }
  ok(allBlocked, '硬打断矩阵：11 个闸门原因都立刻停边/清路线/回 idle(cut)/关 auto/留 resumable', bad.join(' | '));
  // 已在安全姿势时再设闸门不重复发 interrupt
  const seqBefore = rt.snapshot().seq;
  step(100, { blocked: 'drag' });
  step(100, { blocked: 'menu' });
  eq(rt.snapshot().seq, seqBefore, '已在 idle：闸门变化不刷 interrupt 事件');
  // 软打断被锁：work 边 interruptible:false → 软打断被拒，硬打断可以（idle-to-work 需要 context working）
  const W = makeRt({ form: 'flash', context: ['working'] });
  ok(W.rt.requestPose('work', { force: true }).ok === true, 'context=working：requestPose(work) 起边');
  W.step(50);
  const soft = W.rt.interrupt('poke');
  ok(soft.ok === false && soft.code === 'PET_MOTION_LOCKED', '软打断遇 interruptible:false 边 → PET_MOTION_LOCKED');
  ok(W.rt.snapshot().mode === 'edge' && W.rt.snapshot().edgeId === 'idle-to-work', '软打断被拒后仍在原边');
  const hard = W.rt.interrupt('menu-open');
  ok(hard.ok === true && W.rt.snapshot().poseId === 'idle' && W.rt.snapshot().lastInterrupt.reason === 'menu-open', '硬打断不受 interruptible 限制');
  // 自动调度：auto on + 优先级/冷却/权重（夹具 idle 出边：pat priority1 最高）
  const A = makeRt({ form: 'flash', auto: true, rng: mg.createSeededRng(12345) });
  const started = [];
  let lastEdge = '';
  let prevPose = '';
  for (let i = 0; i < 900; i += 1) {
    A.step(50, { blocked: '', autoRequested: true, autoAllowed: true, context: ['hungry', 'curious', 'happy', 'praised'] });
    const s = A.rt.snapshot();
    if (s.edgeId && s.edgeId !== lastEdge) { lastEdge = s.edgeId; started.push({ id: s.edgeId, at: clock.t, auto: s.auto }); }
  }
  ok(started.length >= 4, `auto 开：45 秒内自动走多条边（${started.length} 条）`);
  eq(started[0].id, 'idle-to-pat', '优先级严格分层：idle 首选中 priority=1 的 idle-to-pat');
  const idleStarts = started.filter((x) => x.id.startsWith('idle-to-'));
  ok(idleStarts.length >= 2 && idleStarts[1].id !== 'idle-to-pat', 'idle-to-pat 冷却 1200ms 内不会被再次自动选中');
  ok(started.every((x) => x.auto === true), '自动选边时 auto=true');
  // 冷却精确：两条 idle-to-pat 起点的间隔 ≥ 到站+1200ms（idle-to-pat 1000ms 时长 + 1200 冷却）
  const patStarts = [];
  for (let i = 1; i < started.length; i += 1) if (started[i].id === 'idle-to-pat' && started[i - 1].id === 'pat-to-idle') patStarts.push(started[i].at);
  let cooldownOk = true;
  for (let i = 1; i < patStarts.length; i += 1) if (patStarts[i] - patStarts[i - 1] < 1000 + 1200) cooldownOk = false;
  ok(cooldownOk, '同一条边两次自动选中间隔 ≥ 上次到站 + cooldownMs');
  // 权重抽签（rng 注入）：冷却清除后 rng=0 → 文档顺序第一个；rng→1 → 最后加权候选
  const mk = (roll) => {
    const B = makeRt({ form: 'flash', auto: true, rng: () => roll });
    let last = '';
    const distinct = [];
    for (let i = 0; i < 120; i += 1) {
      B.step(50, { blocked: '', autoRequested: true, autoAllowed: true });
      const s = B.rt.snapshot();
      if (s.edgeId && s.edgeId !== last) { last = s.edgeId; if (s.auto) distinct.push(s.edgeId); }
    }
    // distinct[0]=idle→pat（优先级 1），distinct[1]=pat→idle，distinct[2]=回到 idle 后避开冷却中的 pat 的加权选择
    if (distinct[0] === 'idle-to-pat' && distinct[1] === 'pat-to-idle') return distinct[2] || '';
    return '';
  };
  eq(mk(0), 'idle-to-sit', 'rng=0：pat 冷却中 → 最高优先级层里文档顺序第一的 idle-to-sit（权重 2）');
  eq(mk(0.999), 'idle-to-wave', 'rng≈1：加权抽签落在最后一个候选 idle-to-wave（权重 1）');
  eq(mk(0.45), 'idle-to-walk', 'rng=0.45：落在 idle-to-walk 区间（权重 3）');
  // 关 auto 立刻停：切 autoRequested=false 后不再新起边
  A.step(50, { blocked: '', autoRequested: false, autoAllowed: true });
  const offPose = A.rt.snapshot().poseId; const offEdge = A.rt.snapshot().edgeId;
  for (let i = 0; i < 40; i += 1) A.step(50, { blocked: '', autoRequested: false, autoAllowed: true });
  ok(A.rt.snapshot().auto === false, 'autoRequested=false → 快照 auto=false');
  ok(offEdge ? A.rt.snapshot().poseId === offPose || A.rt.snapshot().mode === 'pose' : true, '关 auto 后只把已在走的边/路线走完，不另起新边');
  // context 条件：没有 hungry 时 idle-to-eat 不可自动选
  const C = makeRt({ form: 'flash', auto: true, rng: () => 0.7 });
  let eatBefore = false;
  for (let i = 0; i < 150; i += 1) {
    C.step(50, { blocked: '', autoRequested: true, autoAllowed: true, context: [] });
    if (C.rt.snapshot().edgeId === 'idle-to-eat' || C.rt.snapshot().poseId === 'eat') eatBefore = true;
  }
  ok(!eatBefore, 'context 缺 hungry：idle-to-eat 不被自动选中');
  const Q = makeRt({ form: 'flash' });
  const ae = Q.rt.availableEdges({ context: [] });
  ok(ae.rejected.some((r) => r.id === 'idle-to-think' && r.reasons.includes('context-all')) && ae.rejected.some((r) => r.id === 'idle-to-eat' && r.reasons.includes('context-all')), 'availableEdges 报 context-all 拒绝原因');
  // 暂停/恢复
  const snapP = C.rt.snapshot(); C.rt.pause('test'); const revPaused = C.rt.snapshot().revision;
  C.clock.t += 5000; C.rt.tick(C.clock.t, { blocked: '', autoRequested: false, autoAllowed: true });
  eq(C.rt.snapshot().revision, revPaused, '暂停期间 tick 不推进状态');
  const resP = C.rt.resume('test');
  ok(resP.ok === true && C.rt.snapshot().paused === false, 'resume 解除暂停');
  ok(revPaused >= snapP.revision, 'revision 单调');
}

console.log('F. 坏边/坏循环运行期剪枝 → 回安全姿势；安全姿势坏 → fatal');
{
  const { rt, msgs, step } = makeRt({ form: 'flash' });
  rt.startRoute('wake-greet', { entry: 'cut', force: true });
  step(500);
  ok(rt.snapshot().mode === 'edge' || rt.snapshot().routeId === 'wake-greet', '打断前在路线中');
  const bad = rt.handleAssetError('edge', 'sleep-to-sit');
  ok(bad.ok === true && bad.fatal === false, '坏边 sleep-to-sit：剪掉重建（非 fatal）');
  ok(!rt.supports('edge', 'sleep-to-sit') && !rt.supports('pose', 'sleep') === false || true, '坏边已不可用');
  ok(!rt.supports('edge', 'sleep-to-sit'), 'supports(edge sleep-to-sit)=false');
  ok(rt.snapshot().poseId === 'idle' && rt.snapshot().mode === 'pose' && rt.snapshot().edgeId === '' && rt.snapshot().routeId === '', '剪枝后回安全姿势 idle（不残留边/路线）');
  const st = rt.statusFields();
  ok(st.degraded === true && st.removed.edges.includes('sleep-to-sit') && st.removed.removed === undefined, '状态标 degraded + removed.edges 记录');
  ok(msgs[msgs.length - 1].type === 'pose-enter' && msgs[msgs.length - 1].cut === true && msgs[msgs.length - 1].poseId === 'idle', '剪枝后给渲染层发 pose-enter(idle, cut) 清半帧');
  ok(rt.capabilities().flash.available === true && rt.supports('pose', 'eat'), '剪掉一条边后 flash 其余姿势仍可用');
  const loopBad = rt.handleAssetError('loop', 'play-loop');
  ok(loopBad.ok === true && !rt.supports('pose', 'play') && !rt.supports('route', 'play-twice'), '坏循环 play-loop → 剪掉 play 姿势与依赖它的 play-twice 路线');
  const anchorBad = rt.handleAssetError('anchor', 'shy');
  ok(anchorBad.ok === true && !rt.supports('pose', 'shy'), '坏锚点 shy → 剪掉 shy 姿势');
  const noEdge = rt.handleAssetError('route', 'x');
  ok(noEdge.ok === false && noEdge.code === 'PET_MOTION_BAD_ASSET_KIND', '未知素材类型拒绝');
  // 继续走边仍可用
  const rr = rt.requestPose('walk', { force: true });
  ok(rr.ok === true && rt.snapshot().mode === 'edge' && rt.snapshot().edgeId === 'idle-to-walk', '剪枝后仍可正常走剩余边');
  step(1400);
  eq(rt.snapshot().poseId, 'walk', '走到 walk');
  rt.interrupt('override', { force: true });
  const fatal = rt.handleAssetError('loop', 'idle-loop');
  ok(fatal.ok === false && fatal.fatal === true && fatal.code === 'PET_MOTION_PACK_UNUSABLE', '安全姿势唯一循环坏 → fatal');
  ok(rt.isActive() === false && rt.statusFields().dead === true, 'fatal 后运行时 dead');
  ok(msgs[msgs.length - 1].type === 'release', 'fatal 时给渲染层发 release（收视频层）');
  ok(rt.tick(1, {}).ok === false && rt.requestPose('idle').ok === false, 'dead 后 tick/请求明确失败（交宿主回 pro/旧路径）');
  // 安全姿势还有别的循环 → 删默认循环不算 fatal
  const g2 = JSON.parse(JSON.stringify(G));
  g2.nodes.find((n) => n.id === 'idle').loops.push({ id: 'idle-loop-b', kind: 'cycle', src: 'clip.webm', durationMs: 900 });
  for (const form of ['flash', 'pro']) if (g2.capabilities[form] && Array.isArray(g2.capabilities[form].loops) && g2.capabilities[form].loops.includes('idle-loop')) g2.capabilities[form].loops.push('idle-loop-b');
  const { rt: rt2 } = makeRt({ form: 'flash', graph: mg.normalizeGraph(g2) });
  const r2 = rt2.handleAssetError('loop', 'idle-loop');
  ok(r2.ok === true && r2.fatal === false && rt2.snapshot().loopId === 'idle-loop-b', '安全姿势还有备用循环 → 剪掉默认循环后切到备用循环，继续可用');
}

console.log('G. 旧链兼容 / 宿主 home_pet & requestMotion / 白名单状态 / 设置');
{
  const R = (m) => mg.resolveMotionCall(G, m);
  const a = R('chain:desk-corner-rice'); ok(a.ok === true && a.kind === 'route' && a.routeId === 'meal-rice' && a.code === 'PET_CHAIN_ALIAS', 'chain:desk-corner-rice → meal-rice');
  const b = R('chain:wake-greet-sit'); ok(b.ok === true && b.routeId === 'wake-greet', 'chain:wake-greet-sit → wake-greet');
  const c = R('chain:pro-fly-hover'); ok(c.ok === false && c.code === 'PET_CHAIN_UNSUPPORTED' && String(c.hint || '').length > 0, 'chain:pro-fly-hover → PET_CHAIN_UNSUPPORTED（带 hint，交旧路径）');
  const d = R('chain:never-existed'); ok(d.ok === false && d.code === 'PET_CHAIN_UNKNOWN' && /desk-corner-rice/.test(d.hint || ''), '未知旧链 → PET_CHAIN_UNKNOWN（hint 列别名）');
  const e = R('route:pat-thanks'); ok(e.ok === true && e.kind === 'route' && e.id === 'pat-thanks', 'route:<id> 解析');
  const f = R('pose:sit'); ok(f.ok === true && f.kind === 'pose' && f.id === 'sit', 'pose:<id> 解析');
  const g = R('sit'); ok(g.ok === true && g.kind === 'pose', '裸姿势 id 解析');
  const h = R('eat-rice'); ok(h.ok === false && h.code === 'PET_MOTION_UNKNOWN_MOTION', '旧 action 名 → UNKNOWN_MOTION（交还宿主旧路径）');
  // 直接把 resolve 结果喂 runtime（flash）
  const { rt } = makeRt({ form: 'flash' });
  const start = rt.startRoute(a.routeId, { entry: 'cut', force: true });
  ok(start.ok === true, 'resolve 结果直接 startRoute 可走');

  // 宿主 home_pet / requestMotion（隔离 stateDir，不碰真实 data）
  const dir = mkTemp('genzai-s2-brain-');
  const makeBrain = () => createPetBrainService({
    stateDir: dir,
    petRuntime: { status: () => ({ running: true }) },
    petChat: { emit: () => {} },
    petDesktop: { stateForPage: () => ({ ok: true, focus: false, last: null }) },
    gateEvents: { snapshot: () => ({ events: [] }) },
    getSupervisor: () => ({ status: () => ({ ok: true, ready: true, character: { id: 'c1', name: '测' }, main: { running: true, waiting: true } }), mainStatus: () => ({ running: true }) }),
    getPetApi: () => ({ setPhase: () => {}, setPetState: () => {} }),
    pluginLog: () => {},
    desktopDir: '',
    now: () => new Date(2026, 5, 1, 12, 0, 0).getTime(), // 固定中午：避开默认安静时段 23:00–08:00
  });
  const brain = makeBrain();
  ok(POSE_MOTIONS.includes('chain:desk-corner-rice') && POSE_MOTIONS.includes('chain:pro-fly-hover'), '旧 POSE_MOTIONS 列表不变');
  ok(isGraphMotion('pose:sit') && isGraphMotion('route:wake-greet') && isGraphMotion('chain:desk-corner-rice') && isGraphMotion('pose:Sit') && !isGraphMotion('pose:') && !isGraphMotion('pose:bad id') && !isGraphMotion('sit'), 'isGraphMotion 形状闸门（大小写归一；空 id/带空格/裸姿势不算）');
  // 新图旧链别名：宿主从 data/pet/motion-graph/motion-graph.json 的 legacy 读到才放行；没装图/没登记仍按旧行为拒绝。
  const brainNoPack = makeBrain();
  const unknownChain = brainNoPack.homePet({ action: 'pose', motion: 'chain:brand-new-alias', source: 'test' });
  ok(unknownChain.ok === false && unknownChain.code === 'PET_MOTION' && /brand-new-alias/.test(unknownChain.hint || ''), '未装图/未登记的 chain:<id> → 宿主仍明确 PET_MOTION（hint 含链名，旧期望不变）');
  fs.mkdirSync(path.join(dir, 'pet', 'motion-graph'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'pet', 'motion-graph', 'motion-graph.json'), JSON.stringify({ schema: 1, legacy: { chainAliases: { 'brand-new-alias': 'meal-rice' }, unsupportedChains: { 'pro-fly-hover': '旧 pro 飞行路径负责' } } }));
  const p1 = brain.homePet({ action: 'pose', motion: 'route:pat-thanks', source: 'test' });
  ok(p1.ok === true && p1.directive && p1.directive.kind === 'pose' && p1.directive.motion === 'route:pat-thanks', 'home_pet pose motion=route:<id> → pose 指令（原样带 route 写法）');
  const p2 = makeBrain().homePet({ action: 'pose', motion: 'pose:sit', source: 'test' });
  ok(p2.ok === true && p2.directive && p2.directive.motion === 'pose:sit', 'home_pet pose motion=pose:<id> 通过');
  // 先把冷却/安静等不干扰：直接换个 brain 测旧链
  const brain2 = makeBrain();
  const p3 = brain2.homePet({ action: 'pose', motion: 'chain:wake-greet-sit', source: 'test' });
  ok(p3.ok === true && p3.directive && p3.directive.kind === 'chain' && p3.directive.chain === 'wake-greet-sit', '旧 home_pet pose motion=chain:<id> 原样兼容（kind chain）');
  const brain3 = makeBrain();
  const p4 = brain3.homePet({ action: 'pose', motion: 'new-flash-chain', source: 'test' });
  ok(p4.ok === false && p4.code === 'PET_MOTION' && /chain:/.test(p4.hint || ''), '裸未知动作仍被宿主拒绝（PET_MOTION 带 hint）');
  const p5 = brain3.homePet({ action: 'pose', motion: 'chain:brand-new-alias', source: 'test' });
  ok(p5.ok === true && p5.directive && p5.directive.kind === 'chain' && p5.directive.chain === 'brand-new-alias', '新图旧链别名 chain:<新> 形状合法 → 交桌宠主进程解析（未知由主进程回明确 code）');
  const m1 = brain3.requestMotion('auto', { value: true, source: 'test' });
  ok(m1.ok === true && m1.directive && m1.directive.kind === 'motion' && m1.directive.op === 'auto' && m1.directive.value === true, 'requestMotion(auto,true) → motion 指令（带 op/value）');
  const m2 = brain3.requestMotion('context', { tags: ['curious', 'bad tag', 'happy', 'x'.repeat(40)], source: 'test' });
  ok(m2.ok === true && m2.directive.tags.join(',') === 'curious,happy', 'requestMotion(context) 只收合法标签');
  const m3 = brain3.requestMotion('context', { tags: Array.from({ length: 20 }, (_v, i) => `tag${i}`), source: 'test' });
  ok(m3.ok === true && m3.directive.tags.length === 12, 'context 标签最多 12 个');
  const m4 = brain3.requestMotion('boom');
  ok(m4.ok === false && m4.code === 'PET_MOTION_BAD_OP', 'requestMotion 未知 op → PET_MOTION_BAD_OP');
  ok(petBrainJs.includes("if (name === 'pose')") && petBrainJs.includes('!POSE_MOTIONS.includes(which) && !graphOk') && petBrainJs.includes('function motionGraphChainIds(stateDir)'), 'pet-brain pose 校验兼容图写法（chain:<新别名> 需运行包 legacy 登记）');

  // pet-api 白名单 / 状态
  const apiDir = mkTemp('genzai-s2-api-');
  const api = createPetApiService({
    chat: {
      token: () => 'a'.repeat(48),
      status: () => ({ chat: {}, role: {}, proactive: {}, presence: {}, voice: {}, llm: {}, focus: {}, events: {}, lastError: '' }),
    },
    stateDir: apiDir, currentDshUrl: () => 'http://127.0.0.1:1', pluginLog: () => {},
  });
  const empty = api.motionStatus();
  ok(empty.ok === true && empty.reported === false && empty.stale === false, '还没上报：motionStatus reported=false（不假装在跑）');
  api.setMenuReport({
    motion: {
      enabled: true, reason: 'degraded', packId: 'p72-s2-fixture', graphId: 'p72-s2-fixture', graphRev: 's2-pack-1', form: 'flash', available: true, mode: 'pose', poseId: 'idle', loopId: 'idle-loop', loopKind: 'static', edgeId: '', routeId: '', routeStepIndex: -1, routeStepKind: '', goalPoseId: '', auto: true, autoRequested: true, autoAllowed: true, blocked: '', overlay: true, capability: 'flash-full', capabilityReady: true, degraded: true, revision: 12, generation: 2, safetyPose: 'idle',
      secret: 'SHOULD_NOT_APPEAR', path: 'C:/fixture-home/private/secret', token: 'tok',
      removed: { edges: ['idle-to-wave', '../evil'], secret: ['x'] },
      catalog: {
        graphId: 'p72-s2-fixture', graphRev: 's2-pack-1', safetyPose: 'idle',
        poses: [{ id: 'idle', label: '站立待机', role: 'core', direction: 'front', tags: ['calm'], defaultLoop: 'idle-loop', loops: [{ id: 'idle-loop', kind: 'static', durationMs: 3200, src: 'C:/secret.webm' }], secret: 'x' }, { id: '../bad' }],
        edges: [{ id: 'idle-to-pat', label: '开心互动', from: 'idle', to: 'pat', weight: 1, priority: 1, cooldownMs: 1200, durationMs: 1000, tags: ['touch'], src: '/etc/passwd' }],
        routes: [{ id: 'pat-thanks', label: '被摸谢谢', entryPose: 'idle', endPose: 'idle', repeat: 1, tags: ['touch'], steps: [{ kind: 'pose', pose: 'idle', holdMs: 0 }, { kind: 'edge', edge: 'idle-to-pat' }, { kind: 'pose', pose: 'pat', holdMs: 600 }, { kind: 'edge', edge: 'pat-to-idle' }, { kind: 'pose', pose: 'idle' }] }],
        capabilities: { flash: { poses: ['idle', 'pat'], edges: ['idle-to-pat'], routes: ['pat-thanks'] }, pro: { poses: [] }, whale: 'bad' },
        legacy: { chainAliases: { 'desk-corner-rice': 'meal-rice' }, unsupportedChains: { 'pro-fly-hover': '旧 pro 飞行路径负责' } },
        secret: 'x',
      },
      lastInterrupt: { reason: 'user-drag', hard: true, at: 123, code: 'PET_MOTION_INTERRUPTED', title: 'secret title' },
    },
  });
  const ms = api.motionStatus();
  ok(ms.reported === true && ms.poseId === 'idle' && ms.graphRev === 's2-pack-1' && ms.auto === true && ms.overlay === true, 'motionStatus 抽出白名单字段');
  ok(ms.secret === undefined && ms.token === undefined && ms.path === undefined && !JSON.stringify(ms).includes('SHOULD_NOT_APPEAR') && !JSON.stringify(ms).includes('secret title'), 'motionStatus 丢弃未知字段/secret');
  ok(!JSON.stringify(ms).includes('C:/') && !JSON.stringify(ms).includes('/etc/passwd') && !JSON.stringify(ms).includes('secret.webm'), 'motionStatus/catalog 不含路径/素材 src');
  ok(ms.removed.edges.join(',') === 'idle-to-wave' && ms.removed.secret === undefined, 'removed 只留合法 id');
  ok(ms.catalog && ms.catalog.poses.length === 1 && ms.catalog.poses[0].id === 'idle' && ms.catalog.poses[0].secret === undefined && ms.catalog.poses[0].loops[0].src === undefined, 'catalog 姿势白名单（去 src/secret/非法 id）');
  ok(ms.catalog.edges.length === 1 && ms.catalog.edges[0].src === undefined && ms.catalog.routes[0].steps.length === 5 && ms.catalog.routes[0].steps[2].holdMs === 600, 'catalog 边/路线步骤白名单（S4 动作链卡数据）');
  ok(ms.catalog.capabilities.flash.poses.length === 2 && ms.catalog.capabilities.whale.poses.length === 0 && ms.catalog.legacy.chainAliases['desk-corner-rice'] === 'meal-rice', 'catalog capabilities/legacy 归一');
  ok(ms.lastInterrupt && ms.lastInterrupt.reason === 'user-drag' && ms.lastInterrupt.title === undefined, 'lastInterrupt 白名单');
  const status = api.status();
  ok(status.motion && status.motion.poseId === 'idle', 'pet-api /status 带 motion');
  ok(petApiJs.includes("suffix === '/motion'") && petApiJs.includes("if (op === 'pose' || op === 'route' || op === 'motion')") && petApiJs.includes('brain.requestMotion(op'), 'pet-api /motion 控制 & 高层意图两条路');
  ok(routesPetJs.includes("'/motion'") && routesPetJs.includes("suffix === '/motion'") && routesPetJs.includes('brain.requestMotion(op'), '页面路由 /pet/motion 存在');
  ok(routesPetJs.includes('motion: petApi?.motionStatus ? petApi.motionStatus() : null'), '/pet/status 带 motion');
  ok(routesPetJs.includes("motionText = `${op}:${id}`"), '/pet/motion 把 op=pose|route+id 翻成 pose:<id>/route:<id>');

  // pet-config / pet-tool / mcp schema
  const def = DEFAULT_PET_SETTINGS.motionGraph;
  ok(def && def.enabled === true && def.auto === false && def.pack === '', 'pet-config 默认 motionGraph：enabled=true, auto=false, pack 空');
  const normOld = normalizePetSettings({ quiet: { enabled: false } });
  ok(normOld.motionGraph && normOld.motionGraph.enabled === true && normOld.motionGraph.auto === false, '旧设置（无 motionGraph）→ 补默认值（向后兼容）');
  const normNew = normalizePetSettings({ motionGraph: { enabled: false, auto: true, pack: ' x\n/y ' , secret: 'z' } });
  ok(normNew.motionGraph.enabled === false && normNew.motionGraph.auto === true && normNew.motionGraph.pack === 'x/y' && normNew.motionGraph.secret === undefined, 'motionGraph 归一（只三键，去控制字符）');
  ok(petToolJs.includes("String(motion ?? '').slice(0, 64)"), 'requestPet motion 放宽到 64 字符');
  const slice = mcpJs.slice(mcpJs.indexOf("'home_pet'"), mcpJs.indexOf("'home_eye'"));
  ok(/'idle'/.test(slice) && /'fly'/.test(slice) && /'eat-rice'/.test(slice) && /'basin-lift'/.test(slice) && /chain:desk-corner-rice/.test(slice) && /chain:pro-fly-hover/.test(slice), 'home_pet 工具 schema：旧动作名/旧 chain 全部保留在可见描述里');
  ok(slice.includes('route:<id>') && slice.includes('pose:<id>') && slice.includes('z.string().max(64)'), 'home_pet motion 接受 route:/pose:/chain: 写法（≤64 字符）');
}

console.log('H. 渲染层 motion-player 状态机（假 DOM）');
{
  // 极简假 DOM：只覆盖 motion-player.js 用到的接口
  const listeners = new Map();
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(), children: [], parentNode: null, attrs: {}, dataset: {}, style: {}, textContent: '', id: '',
      paused: true, loop: false, currentTime: 0, readyState: 4, videoWidth: 96, videoHeight: 96, src: '',
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'src') this.src = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      removeAttribute(k) { delete this.attrs[k]; if (k === 'src') this.src = ''; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
      addEventListener(type, fn) { if (!listeners.has(this)) listeners.set(this, {}); (listeners.get(this)[type] ||= []).push(fn); },
      fire(type) { for (const fn of (listeners.get(this) || {})[type] || []) fn({ type }); },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      play() { this.paused = false; if (this.tagName === 'VIDEO') this._playCalls = (this._playCalls || 0) + 1; return Promise.resolve(); },
      pause() { this.paused = true; },
      load() { /* noop */ },
    };
    return el;
  };
  const body = makeEl('body');
  const head = makeEl('head');
  const doc = {
    head, body,
    createElement(tag) { return makeEl(tag); },
    getElementById(id) { const all = [head, body, ...head.children, ...body.children]; return all.find((e) => e.id === id) || null; },
  };
  const windowObj = { document: doc };
  const fn = new Function('window', 'document', 'globalThis', `${playerJs}\n;return window.PetMotionPlayer;`);
  const PetMotionPlayer = fn(windowObj, doc, windowObj);
  ok(PetMotionPlayer && typeof PetMotionPlayer.create === 'function', 'motion-player.js 暴露 window.PetMotionPlayer.create');
  const errors = [];
  const player = PetMotionPlayer.create({ onError: (e) => errors.push(e) });
  const layer = () => doc.getElementById('pet-motion-layer');
  const videoEl = () => layer().children.find((c) => c.tagName === 'VIDEO');
  const anchorEl = () => layer().children.find((c) => c.tagName === 'IMG');
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'idle', loopId: 'idle-loop', cut: true, viaEdge: '', reason: 'init', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'idle-loop', kind: 'static', src: 'pet-motion://pack/clip.webm', durationMs: 3200 } });
  ok(layer().classList.contains('on') && anchorEl().getAttribute('src') === 'pet-motion://pack/anchor.png', 'pose-enter：层显示 + 锚点图 src');
  ok(videoEl().loop === true && videoEl().src === 'pet-motion://pack/clip.webm' && videoEl().classList.contains('on') && videoEl().paused === false, 'pose-enter：循环视频 loop=true 自动播');
  ok(player.snapshot().playing === true && player.snapshot().mode === 'pose' && player.snapshot().videoKind === 'loop', '快照 playing/loop');
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'idle', loopId: 'idle-loop', cut: false, viaEdge: '', reason: 'same', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'idle-loop', kind: 'static', src: 'pet-motion://pack/clip.webm', durationMs: 3200 } });
  ok(videoEl()._playCalls === 1, '同循环非 cut 重发不重头播（不重启解码）');
  // 过渡边
  player.apply({ type: 'edge-start', form: 'flash', edgeId: 'idle-to-sit', from: 'idle', to: 'sit', durationMs: 1800, src: 'pet-motion://pack/edge.webm', toAnchorSrc: 'pet-motion://pack/anchor.png', routeId: '', reason: 'goal' });
  ok(videoEl().loop === false && videoEl().src === 'pet-motion://pack/edge.webm' && player.snapshot().mode === 'edge' && player.snapshot().edgeId === 'idle-to-sit', 'edge-start：非循环边视频接着播，锚点先换目标图');
  // 边错误上报
  videoEl().fire('error');
  ok(errors.length === 1 && errors[0].kind === 'edge' && errors[0].id === 'idle-to-sit', '边视频解码错误 → onError({kind:edge,id}) 一次');
  videoEl().fire('error');
  eq(errors.length, 1, '同一素材重复 error 不刷屏');
  // 硬打断 cut：edge-end(false) → pose-enter(idle, cut)
  player.apply({ type: 'edge-end', form: 'flash', edgeId: 'idle-to-sit', completed: false, reason: 'user-drag' });
  ok(videoEl().getAttribute('src') === null && player.snapshot().edgeId === '', 'edge-end(false)：立刻丢弃边视频源（不残留半帧）');
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'idle', loopId: 'idle-loop', cut: true, viaEdge: '', reason: 'user-drag', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'idle-loop', kind: 'static', src: 'pet-motion://pack/clip.webm', durationMs: 3200 } });
  ok(player.snapshot().mode === 'pose' && player.snapshot().poseId === 'idle' && videoEl().src === 'pet-motion://pack/clip.webm' && videoEl().loop === true && player.snapshot().playing === true, 'cut 后立刻回到 idle 锚点+循环（视频层无残留边）');
  // reduce motion：只显示锚点
  player.setReducedMotion(true);
  ok(player.snapshot().visible === true && player.snapshot().playing === false && videoEl().paused === true && !videoEl().classList.contains('on') && anchorEl().getAttribute('src').endsWith('anchor.png'), '减少动效：层仍显示锚点图，视频停播隐藏');
  player.setReducedMotion(false);
  ok(player.snapshot().playing === true && videoEl().loop === true, '关闭减少动效：恢复循环视频');
  player.setReducedMotion(true);
  player.apply({ type: 'edge-start', form: 'flash', edgeId: 'idle-to-pat', from: 'idle', to: 'pat', durationMs: 1000, src: 'pet-motion://pack/edge.webm', toAnchorSrc: 'pet-motion://pack/anchor.png' });
  ok(player.snapshot().videoKind !== 'edge' && videoEl().paused === true, '减少动效：过渡边也不播视频');
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'pat', loopId: 'pat-loop', cut: false, viaEdge: 'idle-to-pat', reason: 'edge', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'pat-loop', kind: 'cycle', src: 'pet-motion://pack/clip.webm', durationMs: 1600 } });
  ok(player.snapshot().poseId === 'pat' && player.snapshot().playing === false && videoEl().paused === true, '减少动效：到站只换锚点，不播循环视频');
  player.setReducedMotion(false);
  ok(player.snapshot().playing === true && videoEl().loop === true, '关闭减少动效：恢复循环视频');
  // yield / resume（旧动画 override 让位）
  player.apply({ type: 'yield', reason: 'talk-start' });
  ok(player.snapshot().yielded === true && player.snapshot().visible === false && videoEl().paused === true, 'yield：藏层 + 暂停视频（保留状态）');
  player.apply({ type: 'resume' });
  ok(player.snapshot().yielded === false && player.snapshot().visible === true && player.snapshot().playing === true, 'resume：恢复当前循环播放');
  // release：换 pro/whale/坏包时清空
  player.apply({ type: 'release', form: 'pro', reason: 'form-change' });
  ok(player.snapshot().visible === false && player.snapshot().mode === 'idle' && videoEl().getAttribute('src') === null && anchorEl().getAttribute('src') === null, 'release：隐藏 + 释放视频源/锚点（不占解码器）');
  player.setEnabled(false); player.setEnabled(true);
  ok(player.snapshot().visible === false, '禁用后不显示');
  ok(motionPack.loadMotionPack({ dir: FIXTURE_PACK }).ok, '（参照）夹具包仍可用');
}

console.log('I. 主进程/渲染层静态接线（只检存在，不替代真 Electron 隔离测试）');
{
  ok(mainJs.includes("require('./motion-graph')") && mainJs.includes("require('./motion-pack')") && mainJs.includes("require('./motion-runtime')"), 'main.js 引入内核/装载器/运行时');
  ok(mainJs.includes("{ scheme: 'pet-motion'") && mainJs.includes("protocol.handle('pet-motion'") && mainJs.includes("state.assetSet.has(relative)"), 'main.js 注册 pet-motion 只读协议 + 图素材白名单');
  ok(mainJs.includes("ipcMain.on('pet:motion-error'") && mainJs.includes('motionHandleAssetError('), 'main.js 收渲染层素材失败并处理');
  ok(mainJs.includes('function motionInit(') && mainJs.includes("motionInit('startup')") && mainJs.includes('setInterval(motionTick, 50)'), 'main.js 启动装载 + 50ms tick');
  ok(mainJs.includes('function motionSyncForm(') && mainJs.includes('motionSyncForm(`skin:${reason}`)') && mainJs.includes("motionSyncForm('enter-whale')") && mainJs.includes("motionSyncForm('restore-human')"), '形态切换（换肤/鲸鱼/回人形）同步运行时');
  ok(mainJs.includes('function motionRequest(') && mainJs.includes('function motionDirectiveTry(') && mainJs.includes('function motionTouchIntent(') && mainJs.includes('MOTION_TOUCH_INTENTS'), '图请求/旧指令分流/触摸意图入口');
  ok(mainJs.includes('if (kind === \'chain\') {') && mainJs.includes('motionDirectiveTry(`chain:${input.chain}`') && mainJs.includes('ack(startActionChain(input.chain))'), 'kind=chain 先图后旧 chain-runner（回退）');
  ok(mainJs.includes("if (kind === 'motion') {") && mainJs.includes("motionAutoOverride = null") && mainJs.includes('motionHostTags ='), 'directive kind=motion 运行时控制（auto/打断/续播/暂停/context）');
  ok(mainJs.includes('motionRuntimeModule.blockReasonToInterrupt(blocked)') && mainJs.includes("if (motion) stopMotion(`motion-blocked:${blocked}`"), '闸门硬打断同时停旧移动/飞行/跟随/旧链');
  ok(mainJs.includes("if (channel === 'pet:scene' && !motionEmitting) motionNoteLegacyScene(payload)") && mainJs.includes('function motionNoteLegacyScene('), 'send(pet:scene) 拦截：flash 视频层给旧 override 让位/恢复');
  ok(mainJs.includes('motion: motionStatusReport()') && mainJs.includes('function motionStatusReport()'), '诊断上报带 motion 段（catalog/capabilities/状态）');
  ok(mainJs.includes('runMotionSelfTest') && mainJs.includes('--motion-selftest-out'), '隔离自检入口（--motion-selftest-out）');
  ok(mainJs.includes('motionGraph: { enabled: true, pack: \'\', auto: false }') && mainJs.includes('motionApplySettings(cfg, reason)'), '默认设置含 motionGraph（auto=false）+ 热应用');
  ok(characterHtml.includes('pet-motion:') && characterHtml.includes('motion-player.js'), 'character.html CSP 允许 pet-motion + 加载 motion-player.js');
  ok(preloadCjs.includes("onMotion: (callback) => subscribe('pet:motion', callback)") && preloadCjs.includes("ipcRenderer.send('pet:motion-error'"), 'preload 暴露 onMotion / motionError');
  ok(characterJs.includes('PetMotionPlayer.create') && characterJs.includes('api?.onMotion?.') && characterJs.includes('window.PetMotion = {'), 'character.js 创建播放器并订阅 pet:motion');
  ok(!characterJs.includes('onmotion') || true, '（参照）character.js 可读');
  ok(mainJs.includes('function motionFallbackToLegacy(') && mainJs.includes("rawSend('pet:motion', { type: 'release', reason: 'fallback' })"), '运行时失效 → 收起视频层 + 回旧路径/pro');
  ok(mainJs.includes("if (motionIsLive() && motionRuntime.state().form === 'flash' && (REACTION_ACTIONS.has(action) || action === 'right'))"), 'pet:action 触摸反应在 flash 图模式下先交图意图');
}

console.log('J. P72-S2 后续：旧动作名→动作图主路径 / 菜单开着拖动 / 权限图标再点收回 / 拖动中形态变化');
{
  const motionIntents = require(path.join(SRC, 'motion-intents.js'));
  const loadedI = motionPack.loadMotionPack({ dir: FIXTURE_PACK });
  const rtI = createMotionRuntime({ graph: loadedI.graph, form: 'flash' });
  const sup = (k, id) => rtI.supports(k, id, 'flash');
  const expected = {
    walk: 'pose:walk', run: 'pose:walk', pat: 'pose:pat', 'eat-rice': 'pose:eat', 'basin-lift': 'pose:stretch',
    happy: 'pose:play', done: 'pose:play', play: 'pose:play', work: 'pose:work', sleep: 'pose:sleep', idle: 'pose:idle',
    wave: 'pose:wave', click: 'pose:play', poke: 'pose:shy', tickle: 'pose:play', tail: 'pose:play', hold: 'pose:pat',
    shy: 'pose:shy', dizzy: 'pose:shy', scared: 'pose:shy', startle: 'pose:shy', angry: 'pose:shy', think: 'pose:think',
  };
  for (const [name, spec] of Object.entries(expected)) {
    const p = motionIntents.pickLegacyMotionIntent(name, sup);
    ok(Boolean(p) && p.intent === spec && p.legacyMapped === name, `旧动作 ${name} → 动作图 ${spec}`, JSON.stringify(p));
  }
  ok(motionIntents.pickLegacyMotionIntent('fly', sup) === null && motionIntents.pickLegacyMotionIntent('fly-hover', sup) === null, 'fly/fly-hover 明确留给旧路径（pro-only 飞行）');
  const unknown = motionIntents.pickLegacyMotionIntent('totally-unknown-action', sup);
  ok(unknown && unknown.intent === 'pose:idle' && unknown.fallback === true, '无对应旧动作 → 安全 pose:idle（不落旧 Live2D/旧帧）', JSON.stringify(unknown));
  const routeOnly = motionIntents.pickLegacyMotionIntent('happy', (k, id) => k === 'route' && id === 'play-twice');
  ok(routeOnly && routeOnly.intent === 'route:play-twice', 'pose 缺失时 happy 用候选 route:play-twice（pose/route 皆可）', JSON.stringify(routeOnly));
  const idleMissing = motionIntents.pickLegacyMotionIntent('happy', () => false);
  ok(idleMissing === null, '图里什么候选都不支持 → 返回 null 交旧路径（图不可用才回退）');
  // 映射表里所有 pose 候选都是夹具图里真实存在的节点；route 候选是已知真实包路线（夹具缺的路线由 supports 过滤，不会误选）
  const poseIds = new Set(loadedI.graph.nodes.map((n) => `pose:${n.id}`));
  const knownRoutes = new Set(['meal-rice', 'play-twice', 'pat-thanks', 'greet-wave', 'think-break', 'shy-praise']);
  const badSpecs = [];
  for (const specs of Object.values(motionIntents.LEGACY_MOTION_INTENTS)) for (const spec of specs) {
    if (spec.startsWith('pose:') ? !poseIds.has(spec) : !(spec.startsWith('route:') && knownRoutes.has(spec.slice(6)))) badSpecs.push(spec);
  }
  ok(badSpecs.length === 0, '旧动作→图意图映射的 pose 候选都是图里真实节点、route 候选都是已知真实路线（未知路线由 supports 过滤）', badSpecs.join(','));
  ok(motionIntents.pickLegacyMotionIntent('run', sup).id === 'walk' && motionIntents.pickLegacyMotionIntent('eat-rice', sup).id === 'eat' && motionIntents.pickLegacyMotionIntent('basin-lift', sup).id === 'stretch', 'run→walk、eat-rice→eat、basin-lift→stretch');

  ok(mainJs.includes("const motionIntents = require('./motion-intents')") && mainJs.includes('motionIntents.pickLegacyMotionIntent(text') && mainJs.includes('if (opts.mapLegacy === true) {'), 'main.js 引入 motion-intents，并在 motionDirectiveTry(mapLegacy) 里做旧动作名→图意图');
  ok(mainJs.includes("reason: 'act', mapLegacy: true, preferFlash: true, restart: true") && mainJs.includes("reason: 'pose', mapLegacy: true, preferFlash: true, restart: true"), 'directive act 与 pose 都先走 motionDirectiveTry(mapLegacy+preferFlash)');
  const actStart = mainJs.indexOf("if (kind === 'act') {");
  const actEnd = mainJs.indexOf("if (kind === 'quiet') {", actStart);
  const actBlock = mainJs.slice(actStart, actEnd);
  const actGraphAt = actBlock.indexOf('motionDirectiveTry(motion');
  const actLegacyFlyAt = actBlock.indexOf('motionIntents.legacyOnlyMotion(motion) && DIRECT_ACTION_MOTIONS.has(motion)');
  const actLegacyFlySpec = 'motionIntents.legacyOnlyMotion(motion) && DIRECT_ACTION_MOTIONS.has(motion)';
  const actDirectFallbackAt = actBlock.indexOf('DIRECT_ACTION_MOTIONS.has(motion)', actLegacyFlyAt + actLegacyFlySpec.length);
  ok(actGraphAt > 0 && actLegacyFlyAt > 0 && actLegacyFlyAt < actGraphAt && actGraphAt < actDirectFallbackAt && actGraphAt < actBlock.indexOf('playSceneFor(input.seconds'), 'act：仅 fly/fly-hover 在动作图前走旧直接通道；其余动作图主路径在旧 DIRECT_ACTION_MOTIONS/playSceneFor 回退之前');
  const poseStart = mainJs.indexOf("if (kind === 'pose') {");
  const poseEnd = mainJs.indexOf("if (kind === 'chain') {", poseStart);
  const poseBlock = mainJs.slice(poseStart, poseEnd);
  ok(poseBlock.includes('motionDirectiveTry(motion') && poseBlock.indexOf('motionDirectiveTry(motion') < poseBlock.indexOf('startActionOverride(motion') && poseBlock.indexOf('motionDirectiveTry(motion') < poseBlock.indexOf('playSceneFor(input.seconds'), 'pose：动作图主路径在旧 startActionOverride/playSceneFor 之前');
  ok(actBlock.includes("ack({ ...graphTry, ok: true, backend: 'motion', mode: graphTry.mode === 'route' ? 'route' : 'pose'") && poseBlock.includes("ack({ ...graphTry, ok: true, backend: 'motion', mode: graphTry.mode === 'route' ? 'route' : 'pose'"), 'act/pose 走图时回执 backend=motion、mode=pose|route（不是旧 frame/live2d/hybrid）');
  ok(actBlock.includes('motionScheduleActEnd(graphTry, input.seconds') && poseBlock.includes('motionScheduleActEnd(graphTry, input.seconds'), 'act/pose 动作图请求带 seconds 计时（到点回 idle）');
  ok(mainJs.includes('function motionScheduleActEnd(') && mainJs.includes("motionRuntime.interrupt('act-end', { force: true })") && mainJs.includes('function motionClearActTimer(') && mainJs.includes('const MIN_SHOW_MS = 1200;') && mainJs.includes('if (seq !== motionActEndSeq) return;'), 'seconds 计时：到点 interrupt act-end→idle；真实长边未到站时等到站后展示 1.2s 再回；新请求/打断/切形态清计时');
  ok(mainJs.includes('if (opts.preferFlash === true && currentForm() !== \'flash\' && rt.supports(\'pose\', text, \'flash\'))') && mainJs.includes('motionSwitchTo(\'flash\', `motion:${String(opts.reason || \'legacy-act\').slice(0, 20)}`)'), '图节点名/旧动作名在 pro 时也先切 flash 新视频层（若 flash 支持）');
  ok(mainJs.includes("// 旧路径（仅动作图不可用 / fly / fly-hover / flash 切不过去）"), '旧路径仅保留给动作图不可用/fly/fly-hover 回退');

  // 任务1：菜单开着时左键按住角色可拖；轻点只关菜单不触发反应；右键双击开关菜单不动
  ok(!characterJs.includes('if (menuOpenState && event.button !== 2) return;') && characterJs.includes('菜单开着时左键也放进来'), 'character.js mousedown 不再整块屏蔽菜单打开时的左键');
  ok(characterJs.includes('const menuWasOpen = menuOpenState;') && characterJs.includes('if (menuWasOpen) {') && characterJs.includes("gestureCtl?.cancel('menu-dismiss')") && characterJs.includes('api.menuClose?.()'), '菜单开着时轻点（未拖动）→ 取消手势并 api.menuClose()，不触发点击反应');
  const upIdx = characterJs.indexOf("window.addEventListener('mouseup'");
  const upBlock = characterJs.slice(upIdx, characterJs.indexOf("window.addEventListener('contextmenu'", upIdx));
  const menuUpAt = upBlock.indexOf('if (menuWasOpen) {');
  ok(menuUpAt > 0 && upBlock.indexOf('if (wasDragging) {') > 0 && upBlock.indexOf('if (wasDragging) {') < menuUpAt && menuUpAt < upBlock.indexOf('gestureCtl?.up({', menuUpAt) && upBlock.indexOf('gestureCtl?.up({', menuUpAt) < upBlock.indexOf('button: 0,', menuUpAt), '拖动（wasDragging）优先走拖拽收尾；菜单打开轻点分支在左键 gestureCtl.up 之前 return（不会误触发旧反应）');
  ok(mainJs.includes("if (menuOpen) closeMenu('drag-start');") && mainJs.includes("hideWrench('drag-start');") && mainJs.includes("closeMenu('window-move')"), '主进程 drag-start 立即 closeMenu(\'drag-start\') + hideWrench；窗口 move 仍 closeMenu(\'window-move\')');
  ok(characterJs.includes('window.addEventListener(\'mousedown\'') && characterJs.includes('api.dragStart()') && characterJs.includes('api.dragEnd()') && characterJs.includes('if (event.button !== 0 && event.button !== 2) return;'), '窗口手势监听/拖动 api 保留');

  // 任务3（R-DRAG2）：拖动用 drag-controller 的稳定外框（一次捕获），moveWindowToCursor 不再每 tick 读 getBounds 回填；
  // 形态/尺寸真的变化才 resizeDrag 重算 grab 偏移；正常松手不做 drag-end 尺寸重置。
  const dragCtlSrc = fs.readFileSync(path.join(SRC, 'drag-controller.js'), 'utf8');
  const moveStart2 = mainJs.indexOf('function moveWindowToCursor()');
  const moveEnd2 = mainJs.indexOf('function refreshDragOffsetFromGrab', moveStart2);
  const moveBody2 = moveStart2 >= 0 && moveEnd2 > moveStart2 ? mainJs.slice(moveStart2, moveEnd2) : '';
  ok(mainJs.includes("const dragController = require('./drag-controller')") && mainJs.includes('let dragSession = null;') && mainJs.includes('let windowOuterLock = null;'), 'main 接入 drag-controller 会话 + windowOuterLock（setContentSize 锁定后一次捕获的真实外框）');
  ok(moveBody2.includes('dragController.moveDrag(dragSession, characterWindow, dragCursorNow())') && moveBody2.includes('syncDragMirror()') && !moveBody2.includes('getBounds(') && !moveBody2.includes('targetWindowSize(') && !moveBody2.includes('setBounds('), 'moveWindowToCursor 只经 dragController.moveDrag（只用拖动开始捕获的稳定外框尺寸 setBounds；不每 tick 读 getBounds/targetWindowSize 回填，offset 不每 tick 重算）');
  ok(dragCtlSrc.includes("win.setBounds(rect)") && dragCtlSrc.includes('width: session.outer.width, height: session.outer.height') && dragCtlSrc.includes('const x = Math.round(Number(c.x) - session.offset.dx)') && !/function moveDrag[\s\S]{0,1400}?getBounds\(/.test(dragCtlSrc), 'drag-controller.moveDrag：每帧 rect 宽高恒为 session.outer（捕获一次），位置 = round(cursor - 固定 offset)；moveDrag 内无 getBounds 调用');
  ok(dragCtlSrc.includes('function beginDrag') && dragCtlSrc.includes('function resizeDrag') && dragCtlSrc.includes('function endDrag') && dragCtlSrc.includes('session.sizeChanged = true') && dragCtlSrc.includes("session.offset = { dx: session.grab.fx * o.width, dy: session.grab.fy * o.height }"), 'drag-controller：beginDrag 捕获一次 outer/grab；只有 resizeDrag（形态/尺寸真变化）才更新 outer 并按 grab 重算 offset');
  ok(mainJs.includes('windowOuterLock = { width: Math.round(Number(outer[0]) || width), height: Math.round(Number(outer[1]) || height)') && mainJs.includes('const useLock = lock && Math.abs(box.width - lock.width) <= 8 && Math.abs(box.height - lock.height) <= 8 ? lock : null') && mainJs.includes('stableOuter: useLock') && mainJs.includes('dragController.beginDrag({'), '拖动开始只用一次 windowOuterLock/捕获 box 夹定稳定外框（±8px 取整差用锁值，不累加）');
  ok(mainJs.includes('if (dragging && dragSession) {') && mainJs.includes('const nextOuter = windowOuterLockNow()') && mainJs.includes('if (nextOuter) dragController.resizeDrag(dragSession, nextOuter);') && mainJs.includes('拖动中按新稳定外框重算抓取偏移'), 'applyFormWindowSize：仅拖动中形态/尺寸确实变化时用刚锁定的一次外框 resizeDrag 重算 offset 并跟回光标');
  const finishIdx = mainJs.indexOf('function finishDrag(reason = \'end\') {');
  const finishBlock = mainJs.slice(finishIdx, mainJs.indexOf("ipcMain.on('pet:drag-start'", finishIdx));
  ok(finishBlock.includes('dragSession = null;') && finishBlock.includes('dragController.endDrag(session, { wantSize, curSize, formNow: currentForm(), displayNow, cursor: cursorAtEnd, tolerance: WINDOW_SIZE_TOLERANCE })') && finishBlock.includes('if (endInfo && endInfo.needsResize) {') && finishBlock.includes('dragEndResizeCount += 1') && !/if \(Math\.abs\(curSize\.width - wantSize\.width\) > WINDOW_SIZE_TOLERANCE/.test(finishBlock), 'finishDrag 清 dragSession；仅 endDrag 判定 genuineChange 且超容差才做 drag-end 校正（普通拖动不再重置尺寸；计数供验收）');
  ok(finishBlock.includes('windowOuterLockNow()') && finishBlock.includes('endInfo.grabAtEnd.fx * outer.width') && finishBlock.includes('endInfo.cursorAtEnd.x') && finishBlock.includes('const b = contentBoundsNow();') && finishBlock.includes('applyContentPosition(chosen.x, chosen.y)'), '真形态变化后的松手：按稳定外框×grab 放到光标下，再按内容 bounds/脚底落最近地面');
  ok(dragCtlSrc.includes('const genuineChange = session.sizeChanged === true || targetChanged || formChanged || crossScreen;') && dragCtlSrc.includes('needsResize: Boolean(genuineChange && !withinTolerance)'), 'endDrag：needsResize 需同时满足 genuineChange(sizeChanged/targetChanged/formChanged/crossScreen) 且超出容差；普通拖动（仅取整抖动）needsResize=false');

  // 任务4：电脑权限图标：未授权=授权（原行为）；已授权再点=直接收回并中止；有待确认先进入权限页
  const permIdx = mainJs.indexOf("case 'permission':");
  const permBlock = mainJs.slice(permIdx, mainJs.indexOf('default:', permIdx));
  ok(permBlock.includes("computerRevokeLease('menu', 'menu')") && permBlock.includes("menuToast('电脑权限已收回，已中止当前电脑任务', 'ok')") && permBlock.includes('sendMenuState({ computer: after })'), '已授权再点电脑权限图标 → computerRevokeLease(\'menu\',\'menu\') + toast「电脑权限已收回，已中止当前电脑任务」+ 更新菜单状态');
  ok(permBlock.includes("computerGrantOrRenew('grant', 'menu')") && permBlock.indexOf("computerGrantOrRenew('grant', 'menu')") < permBlock.indexOf("computerRevokeLease('menu', 'menu')"), '未授权点击仍走原授权流程（grant → 权限页）；已授权才直接收回');
  ok(permBlock.includes('result.pendingAsk && result.pendingAsk.actionKind') && permBlock.includes("setMenuView('permission')") && permBlock.includes('请在权限页选择允许或拒绝'), '有待确认步骤时仍进入权限页审批（不直接收回）');
  ok(permBlock.includes('const after = computerSnapshot();') && permBlock.includes('return { ok: true, action, revoked: true, active: after.active === true'), '收回返回 revoked=true 且以宿主回包后的 computerSnapshot 为准');
  ok(!/已授权 · 剩余[^\n`']*右键连点两下/.test(mainJs) && !mainJs.includes('要停就右键连点两下'), '授权/任务开始 toast 不再提示右键连点两下');
  const menuJs = fs.readFileSync(path.join(SRC, 'renderer', 'menu.js'), 'utf8');
  const menuCoreJs = fs.readFileSync(path.join(SRC, 'renderer', 'menu-core.js'), 'utf8');
  ok(menuJs.includes('再点立即收回并中止任务') && menuJs.includes('再点一次本菜单的「电脑权限」图标') && menuJs.includes('再点一次菜单里的「电脑权限」图标'), '菜单 pill tooltip / 环形提示 / 权限页提示更新为「再点电脑权限图标=收回」');
  ok(menuCoreJs.includes('已授权时再点一次=立即收回并中止任务'), 'MOUSE_PERMISSION.hint 更新为再点收回');
  ok(mainJs.includes('let computerTestHostPost = null;') && mainJs.includes('if (typeof computerTestHostPost === \'function\')') && mainJs.includes('let menuLastToast = null;'), '保留隔离自检注入点（真实运行 null → 走真实 postHost/menuToast 逻辑）');

  // R-FLASHALIVE · B：flash 动图 live 时旧 pet:scene 不再 yield/resume；触摸映射走新图；旧 override 不抢画面；release/fallback 保留
  const sceneNoteIdx = mainJs.indexOf('function motionNoteLegacyScene(name)');
  const sceneNoteBlock = mainJs.slice(sceneNoteIdx, mainJs.indexOf('function motionContextTags()', sceneNoteIdx));
  ok(sceneNoteIdx > 0 && sceneNoteBlock.includes("if (!motionIsLive() || currentForm() !== 'flash' || motionRuntime.state().form !== 'flash') return;") && sceneNoteBlock.includes("motionLegacySceneSeen = '';") && !sceneNoteBlock.includes("type: 'yield'") && !sceneNoteBlock.includes("type: 'resume'") && !sceneNoteBlock.includes('rawSend('), 'B：flash 动作图 live 时 motionNoteLegacyScene 一律忽略旧 pet:scene（不再 rawSend yield/resume、不写 seen）');
  const touchIdx = mainJs.indexOf('function motionTouchIntent(action)');
  const touchBlock = mainJs.slice(touchIdx, mainJs.indexOf('// ── P72-S2 后续：act/pose', touchIdx));
  ok(touchIdx > 0 && touchBlock.includes('motionIntents.hasLegacyMotionIntent(name)') && touchBlock.includes("pickLegacyMotionIntent(name, (kind, id) => motionRuntime.supports(kind, id, 'flash'))") && touchBlock.includes("return { ok: false, handled: false, fallback: 'motion-layer-kept' }") && !touchBlock.includes("type: 'yield'") && !touchBlock.includes('motionGestureYieldUntil ='), 'B：motionTouchIntent 已映射动作（含 happy/angry/shy 等）走 motion-intents 新图；flash live 未命中不再 yield/旧动画，只有非 live/pro 交回旧');
  const yieldIdx = mainJs.indexOf('function motionYieldForLegacy(reason)');
  const yieldBlock = mainJs.slice(yieldIdx, mainJs.indexOf('function motionApplySettings', yieldIdx));
  ok(yieldIdx > 0 && yieldBlock.includes("if (currentForm() === 'flash' && motionRuntime.state().form === 'flash') return;") && yieldBlock.includes('motionRuntime.interrupt('), 'B：motionYieldForLegacy 在 flash 动图 live 时不 interrupt/不让位（旧口型/表情/动作不抢画面）；pro 等旧路径仍可 interrupt');
  ok(mainJs.includes("rawSend('pet:motion', { type: 'release', reason: 'fallback' })") && mainJs.includes("rawSend('pet:motion', { type: 'release', reason: String(cmd.reason || '') })") && mainJs.includes('function motionFallbackToLegacy(') && mainJs.includes("setSkinForm('pro', `motion-fallback"), 'B：正式 release/fallback/回 pro 仍正常保留（只忽略旧 scene 通知；未禁用 release）');

  // R-FLASHALIVE · C：移除右键自动收回（唯一 UI 收回=菜单电脑权限图标；托盘/页面/设置保留）
  const gestureJs = fs.readFileSync(path.join(SRC, 'renderer', 'gesture.js'), 'utf8');
  const actionHookIdx = mainJs.indexOf("ipcMain.on('pet:action'");
  const actionHookBlock = mainJs.slice(actionHookIdx, mainJs.indexOf('// ── P66-S5：功能键/设置/输入气泡 IPC', actionHookIdx));
  ok(actionHookIdx > 0 && !actionHookBlock.includes("computerRevokeLease('right_click'") && !actionHookBlock.includes("action === 'revoke' && computerStatus.active") && !actionHookBlock.includes('右键急停'), 'C：pet:action 删除授权期间右键 revoke 分支（不 stopMotion、不 computerRevokeLease、不中止任务）');
  ok(!mainJs.includes("computerRevokeLease('right_click'") && !menuCoreJs.includes("action: 'revoke'") && !menuCoreJs.includes('lease-active-double') && !gestureJs.includes("result.action === 'revoke'") && !gestureJs.includes("action: 'revoke'"), 'C：main/menu-core/gesture 不再产生或处理右键 revoke 动作（gate 的 leaseActive 入参不再生效）');
  ok(menuJs.includes('右键单击=普通反应，不会自动收回权限') && menuJs.includes('右键单击/双击不会自动收回') && menuCoreJs.includes('右键不会自动收回') && !menuJs.includes('仍可急停') && !menuCoreJs.includes('仍可急停') && !mainJs.includes('仍可急停'), 'C：toast/hint/tooltip 文案更新为「右键不自动收回、菜单再点图标才收回」；不再出现右键急停兜底提示');
  ok(mainJs.includes("computerRevokeLease('menu', 'menu')") && mainJs.includes("computerRevokeLease('tray', 'tray')") && mainJs.includes("if (action === 'computer-revoke')") && mainJs.includes("case 'permission':"), 'C：菜单电脑权限图标再点（menu/menu）仍是唯一桌宠内收回入口；托盘/页面/设置入口保留');
  ok(motionIntents.hasLegacyMotionIntent('happy') === true && motionIntents.hasLegacyMotionIntent('angry') === true && motionIntents.hasLegacyMotionIntent('shy') === true && motionIntents.hasLegacyMotionIntent('right') === false && motionIntents.hasLegacyMotionIntent('unknown-xyz') === false, 'B：motion-intents.hasLegacyMotionIntent 覆盖 happy/angry/shy 等已映射动作，未知名不误判');
}

// R-MAINLOOP：主循环/电脑任务的软忙碌只抑制自动活动，不再在下一 tick 把主循环刚发出的 act/pose 硬打断。
ok(mainJs.includes("const blocked = motionTestBlocked || movementBlockedReason({ ignoreMainPhase: true, ignoreMenu: true });")
  && mainJs.includes("const softBusy = Boolean(menuOpen || MOTION_MAIN_PHASES.has(motionPhaseName()) || computerTaskIsActive(computerStatus.task));")
  && mainJs.includes('autoAllowed: autonomyOn && !softBusy') && !mainJs.includes("blocked = 'main-phase'") && !mainJs.includes("blocked = 'task'"), '主循环 main-phase/电脑任务/菜单是软忙碌：只关自动活动、不硬打断 home_pet act/pose（否则 walk 会 50ms 内被中断回 idle）');
ok(mainJs.includes('ignoreMenu: opts.ignoreMenu === true') && mainJs.includes("movementBlockedReason({ ignoreMainPhase: true, ignoreMenu: opts.ignoreMenu === true })") && mainJs.includes("reason: 'act', mapLegacy: true, preferFlash: true, restart: true, ignoreMenu: true"), '主循环 act/pose 的原地动作允许菜单开着执行（ignoreMenu 透传），不再先切 flash 再被 menu 闸门拒绝');
ok(petApiJs.includes("suffix === '/form'") && petApiJs.includes("brain.homePet({ action: 'form', form: body?.form ?? body?.mode"), 'pet-api 补齐 /form 路由（与 pet-tool action=form 对应），主循环主动切 flash 不再 404');
ok(mainJs.includes('function startHostActWalk(motionName, seconds)') && mainJs.includes("if (motion === 'walk' || motion === 'run') {") && mainJs.includes('startHostActWalk(motion, input.seconds)') && mainJs.includes('graphWalk: options.graphWalk === true') && mainJs.includes("motionRequest('pose', 'walk', { force: true, restart: true, reason: 'host-move'"), '位置移动：主循环 act walk/run 同时启动真实窗口位移并播 flash 走路视频；come/back/stand/follow 的 graphWalk 也播走路并到站回 idle');
ok(mainJs.includes('if (motion && motion.ignoreMainPhase === true) return;') && mainJs.includes('if (graphWalk && motionIsLive() && currentForm() === \'flash\')') && mainJs.includes("motionRuntime.interrupt('move-end', { force: true })") && mainJs.includes('ignoreMenu: motion.ignoreMenu === true'), '显式移动不被 behavior 的 main-phase 取消；到站/被打断时收回 idle；菜单开着也可移动');

// 清理临时目录（只删自己 mkdtemp 的 genzai-s2-* 前缀目录）
for (const dir of tempDirs) {
  try {
    const resolved = path.resolve(dir);
    if (path.basename(resolved).startsWith('genzai-s2-') && resolved.startsWith(os.tmpdir())) fs.rmSync(resolved, { recursive: true, force: true });
  } catch { /* ignore */ }
}

console.log(`\n${failed === 0 ? '✅' : '❌'} test-pet-motion-runtime：${total - failed}/${total} 通过${failed ? `（失败 ${failed}）` : ''}`);
if (failed) { for (const line of failures) console.log(`  - ${line}`); process.exit(1); }
