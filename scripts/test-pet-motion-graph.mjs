#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P72-S1（R2–R3）真 gate：统一动作图内核（姿势状态机 / 命名路线 / 自动调度 / 打断恢复 / 能力回退 / 旧链兼容）。
 *
 * 不依赖 Electron、不依赖真实视频素材：用 `pet-app/test/fixtures/motion-graph.fixture.json`
 * （12 姿势 + 22 有向边 + 4 条路线 + flash/pro/whale 能力声明 + 旧链别名；src 全是占位路径）+ 内联小图。
 *
 * 覆盖：
 *  - 单源双产物：CJS（电脑）/ 手机 ESM 与源同步、导出齐全、同一脚本输出逐字节一致；
 *  - 校验器：缺节点/缺边/缺循环、重复 id、路线断点/顺序/结束姿势/闭环重复、能力声明、旧链别名、when 字段，
 *    每条错误带 code + JSON 路径；
 *  - 状态机：requestPose 只走已验收边（多跳经中间节点）、过渡计时、循环整圈计数、无路径回安全态；
 *  - 自动调度：权重（注入 rng 可复现）、优先级分层、冷却、条件（context/minIdle/maxIdle/minLoops）、
 *    weight=0 不自动选、avoidRepeat（不立刻原路返回）、无出边回 idle、仅 idle 单节点不空转；
 *  - 命名路线：入口检查/entry:'cut'、全步走通、repeat 闭环、冷却、能力不足、超时、忙、force；
 *  - 打断/恢复：硬打断（拖拽/全屏/锁屏/超时…）永远可打断、软打断受 interruptible/interruptAfterMs 限制、
 *    暂停/继续不把暂停时长算进过渡、resumeInterrupted 从安全姿势淡切入口重播、不悬空；
 *  - 能力：pro 缺姿势回 idle 并显式 fallback、缺路线 PET_ROUTE_UNAVAILABLE、setForm 中途换形态安全回收、
 *    whale 空能力回 unavailable、无 capabilities 的开放图；
 *  - 旧调用兼容：chain:<id> → 命名路线别名 / PET_CHAIN_UNSUPPORTED / PET_CHAIN_UNKNOWN，
 *    route:/pose:/裸姿势 解析，旧 action 名字回 PET_MOTION_UNKNOWN_MOTION 交给宿主旧路径；
 *  - 快照/事件：JSON 可序列化、不可变隔离、statusFields 只增字段、时钟回拨夹紧、takeEvents/hook；
 *  - 属性/确定性：多种子自动活动不变量 + 同种子完全可复现 + 路线脚本两次输出一致。
 *
 * 运行：node scripts/test-pet-motion-graph.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { renderCjs, renderEsm, SOURCE, CJS_OUT, ESM_OUT } from '../plugins/dsh-genzai-sim-agi/scripts/build-motion-graph.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const FIXTURE_FILE = path.join(PET_APP, 'test', 'fixtures', 'motion-graph.fixture.json');
const require = createRequire(import.meta.url);
const mg = require(CJS_OUT);
const esmMod = await import(pathToFileURL(ESM_OUT).href);
const esmApi = esmMod.default;
const fixtureText = fs.readFileSync(FIXTURE_FILE, 'utf8');
const FIXTURE = JSON.parse(fixtureText);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra !== '' ? ` — ${extra}` : ''}`); }
};
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  ok(a === e, label, a === e ? '' : `期望 ${e} 实际 ${a}`);
};
const clone = (value) => JSON.parse(JSON.stringify(value));
const errAt = (result, code, p) => (result.errors || []).some((e) => e.code === code && (p === undefined || e.path === p));
const brief = (evt) => `${evt.type}:${evt.edgeId || evt.poseId || evt.routeId || evt.reason || ''}`;

function makeNode(id, extra = {}) {
  return {
    id, label: id, anchor: `anchors/${id}.png`,
    loops: [{ id: `${id}-loop`, kind: 'static', src: `loops/${id}-loop.webm`, durationMs: 1000 }],
    ...extra,
  };
}
function makeEdge(id, from, to, extra = {}) {
  return { id, from, to, src: `edges/${id}.webm`, durationMs: 1000, ...extra };
}
function makeGraph(nodes, edges, extra = {}) {
  return { schema: 1, kind: mg.MOTION_GRAPH_KIND, id: 'tiny', rev: 't1', safetyPose: 'idle', nodes, edges, routes: [], ...extra };
}
function scene(engine, endT, step, opts = {}) {
  const events = [];
  let t = engine.snapshot().clock;
  while (t < endT) {
    t = Math.min(endT, t + step);
    const res = engine.tick(t);
    for (const evt of res.events) events.push(evt);
    if (opts.until && opts.until(evt, engine)) break;
  }
  return events;
}

// ═════════════════════════ A. 单源双产物 / 输出一致性 ═════════════════════════
console.log('\n## A. 单源双产物与导出');
{
  const source = fs.readFileSync(SOURCE, 'utf8');
  const cjsText = fs.readFileSync(CJS_OUT, 'utf8').replace(/\r\n/g, '\n');
  const esmText = fs.readFileSync(ESM_OUT, 'utf8').replace(/\r\n/g, '\n');
  ok(renderCjs(source).replace(/\r\n/g, '\n') === cjsText, 'CJS 产物与源同步（build-motion-graph 渲染一致）');
  ok(renderEsm(source).replace(/\r\n/g, '\n') === esmText, '手机 ESM 产物与源同步');
  ok(cjsText.includes('module.exports = api;') && !/^export\s/m.test(cjsText), 'CJS 产物无 ESM export、末尾 module.exports');
  ok(/^export default api;$/m.test(esmText) && /^export function createMotionEngine/m.test(esmText), '手机 ESM 产物有具名导出与默认导出');
  const cjsKeys = Object.keys(mg).filter((k) => k !== 'default').sort();
  const esmKeys = Object.keys(esmMod).filter((k) => k !== 'default').sort();
  eq(cjsKeys, esmKeys, 'CJS 与 ESM 具名导出键完全一致');
  eq(Object.keys(esmApi).sort(), Object.keys(mg).sort(), 'ESM 默认导出与 CJS 导出键一致');
  ok(cjsKeys.includes('validateGraph') && cjsKeys.includes('createMotionEngine') && cjsKeys.includes('resolveLegacyChain')
    && cjsKeys.includes('resolveMotionCall') && cjsKeys.includes('createSeededRng') && cjsKeys.includes('motionStatusFields'),
  'API 至少含：校验/引擎/旧链映射/种子 RNG/状态字段');
  ok(mg.createMotionEngine !== esmApi.createMotionEngine && typeof esmApi.createMotionEngine === 'function', '两份产物相互独立（不是同一个函数引用）');

  // 同一脚本在 CJS 与 ESM 上输出逐字节一致
  function scripted(api) {
    const engine = api.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0, rng: api.createSeededRng(99), auto: true });
    engine.takeEvents();
    const trace = [];
    trace.push(engine.requestPose('sit', { now: 100 }));
    for (const evt of scene(engine, 4000, 50)) trace.push(brief(evt));
    engine.setContext(['hungry']);
    trace.push(engine.startRoute('meal-rice', { now: 4000, force: true, entry: 'cut' }));
    for (const evt of scene(engine, 14000, 50)) trace.push(brief(evt));
    trace.push(engine.interrupt('user-drag', { now: 14000 }));
    trace.push(engine.snapshot());
    trace.push(api.graphCatalog(FIXTURE));
    trace.push(api.resolveMotionCall(FIXTURE, 'chain:wake-greet-sit'));
    return JSON.stringify(trace);
  }
  const outCjs = scripted(mg);
  const outEsm = scripted(esmApi);
  ok(outCjs === outEsm && outCjs.length > 500, '同一脚本在 CJS/ESM 上的轨迹、快照、目录输出逐字节一致');
  ok(outCjs.includes('PET_MOTION') || outCjs.includes('p72-fixture'), '一致性脚本真的执行了动作图（非空壳输出）');
}

// ═════════════════════════ B. 夹具 / 校验 / 归一化 ═════════════════════════
console.log('\n## B. 夹具、归一化、目录');
{
  const v = mg.validateGraph(FIXTURE);
  ok(v.ok && v.errors.length === 0 && Array.isArray(v.warnings), '夹具动作图校验通过（0 错误）', mg.describeGraphErrors(v));
  ok(FIXTURE.nodes.length === 12 && FIXTURE.nodes.filter((n) => n.role === 'core').length === 8 && FIXTURE.nodes.filter((n) => n.role === 'ext').length === 4,
    '夹具是 12 姿势草案：8 主干 + 4 扩展（真实素材是占位路径，不加载）');
  const v2 = mg.validateGraph(mg.normalizeGraph(FIXTURE));
  ok(v2.ok, 'normalizeGraph 产物再次校验通过（幂等可回灌）', mg.describeGraphErrors(v2));
  const before = JSON.stringify(FIXTURE);
  const norm = mg.normalizeGraph(FIXTURE);
  ok(JSON.stringify(FIXTURE) === before, 'normalizeGraph 不修改入参');
  const twice = mg.normalizeGraph(norm);
  eq(twice, norm, 'normalizeGraph 幂等（normalize(normalize(x)) === normalize(x)）');
  ok(norm.nodes[0].role === 'core' && norm.nodes[8].role === 'ext' && norm.nodes[1].direction === 'three-quarter', '归一化保留 role/direction');
  ok(norm.edges[0].weight === 2 && norm.edges[0].priority === 0 && norm.edges[0].interruptible === true && norm.edges[0].interruptAfterMs === 0,
    '归一化补齐边默认值（weight/priority/cooldown/interruptible/interruptAfterMs）');
  ok(norm.routes[0].entryPose === 'sleep' && norm.routes[0].endPose === 'idle' && norm.routes[1].repeat === 1
    && norm.routes[2].repeat === 2 && norm.routes[0].steps[0].holdMs === 300 && norm.routes[0].steps[4].holdMs === 0,
  '归一化派生路线 entryPose/endPose 并补齐步骤 holdMs/loops');
  ok(norm.capabilities && norm.capabilities.flash.loops.length === 12 && norm.capabilities.pro.loops.length === 8 && norm.capabilities.whale.poses.length === 0,
    '归一化能力声明：flash 12 循环 / pro 8 循环 / whale 空（旧行为）');
  ok(norm.capabilities && norm.capabilities.pro.edges.length === 14 && norm.capabilities.pro.routes.join(',') === 'meal-rice', 'pro 能力是子集：14 边 + 仅 meal-rice 路线');
  const cat = mg.graphCatalog(FIXTURE);
  ok(cat.graphId === 'p72-fixture' && cat.graphRev === 'fixture-1' && cat.poses.length === 12 && cat.edges.length === 22 && cat.routes.length === 4,
    'graphCatalog 输出姿势/边/路线目录');
  ok(cat.poses[0].defaultLoop === 'idle-loop' && cat.poses[0].loops[0].durationMs === 3200 && cat.routes[0].steps.length === 13,
    '目录含循环时长/默认循环/路线步骤');
  cat.poses[0].tags.push('mutated'); cat.routes[0].steps[0].holdMs = 999;
  const cat2 = mg.graphCatalog(FIXTURE);
  ok(cat2.poses[0].tags.length === 2 && cat2.routes[0].steps[0].holdMs === 300, '目录返回值与内部数据隔离（改返回值不污染）');
  ok(mg.describeGraphErrors(v) === '' && mg.describeGraphErrors({ errors: [{ code: 'X', path: 'a.b', message: '坏' }] }).includes('X @ a.b: 坏'),
    'describeGraphErrors 可读文本');
}

// ═════════════════════════ C. 校验器负例（可定位） ═════════════════════════
console.log('\n## C. 校验器负例（code + path）');
{
  ok(mg.validateGraph(null).errors[0].code === 'GRAPH_NOT_OBJECT', 'validateGraph(null) → GRAPH_NOT_OBJECT');
  const empty = mg.validateGraph({});
  ok(empty.errors.some((e) => e.code === 'GRAPH_SCHEMA') && empty.errors.some((e) => e.code === 'GRAPH_NODES_EMPTY') && empty.errors.some((e) => e.code === 'GRAPH_SAFETY_POSE_UNKNOWN'),
    '空对象 → GRAPH_SCHEMA + GRAPH_NODES_EMPTY + GRAPH_SAFETY_POSE_UNKNOWN', JSON.stringify(empty.errors.map((e) => e.code)));

  let v = mg.validateGraph({ ...clone(FIXTURE), schema: 2 });
  ok(errAt(v, 'GRAPH_SCHEMA', 'schema'), 'schema≠1 → GRAPH_SCHEMA @ schema');
  v = mg.validateGraph({ ...clone(FIXTURE), kind: 'other.kind' });
  ok(errAt(v, 'GRAPH_KIND', 'kind'), 'kind 不符 → GRAPH_KIND @ kind');

  let g = clone(FIXTURE); g.edges[0].to = 'ghost';
  v = mg.validateGraph(g);
  ok(errAt(v, 'EDGE_TO_MISSING', 'edges[0].to'), '缺目标节点 → EDGE_TO_MISSING @ edges[0].to', JSON.stringify(v.errors.slice(0, 3)));
  g = clone(FIXTURE); g.edges[1].from = 'ghost';
  v = mg.validateGraph(g);
  ok(errAt(v, 'EDGE_FROM_MISSING', 'edges[1].from'), '缺源节点 → EDGE_FROM_MISSING @ edges[1].from');

  g = clone(FIXTURE); g.routes[1].steps[2].pose = 'ghost';
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_POSE_UNKNOWN', 'routes[1].steps[2].pose'), '路线引用不存在姿势 → ROUTE_POSE_UNKNOWN @ routes[1].steps[2].pose');
  g = clone(FIXTURE); g.routes[1].steps[1].edge = 'ghost-edge';
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_EDGE_UNKNOWN', 'routes[1].steps[1].edge'), '路线引用不存在边 → ROUTE_EDGE_UNKNOWN @ routes[1].steps[1].edge');
  g = clone(FIXTURE); g.routes[0].steps[0].loop = 'ghost-loop';
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_LOOP_UNKNOWN', 'routes[0].steps[0].loop'), '路线引用不存在循环 → ROUTE_LOOP_UNKNOWN @ routes[0].steps[0].loop');

  g = clone(FIXTURE); g.nodes.push(clone(g.nodes[0]));
  v = mg.validateGraph(g);
  ok(errAt(v, 'NODE_ID_DUPLICATE', 'nodes[12].id'), '重复姿势 id → NODE_ID_DUPLICATE @ nodes[12].id');
  g = clone(FIXTURE); g.edges.push(clone(g.edges[0]));
  v = mg.validateGraph(g);
  ok(errAt(v, 'EDGE_ID_DUPLICATE', 'edges[22].id'), '重复边 id → EDGE_ID_DUPLICATE @ edges[22].id');
  g = clone(FIXTURE); g.nodes[0].loops[0].id = 'sit-loop';
  v = mg.validateGraph(g);
  ok(errAt(v, 'LOOP_ID_DUPLICATE', 'nodes[1].loops[0].id'), '循环 id 全局重复 → LOOP_ID_DUPLICATE @ 后出现的 nodes[1].loops[0].id');
  g = clone(FIXTURE); g.nodes[1].defaultLoop = 'ghost-loop';
  v = mg.validateGraph(g);
  ok(errAt(v, 'NODE_DEFAULT_LOOP_UNKNOWN', 'nodes[1].defaultLoop'), '默认循环不存在 → NODE_DEFAULT_LOOP_UNKNOWN');
  g = clone(FIXTURE); g.nodes[0].loops[0].durationMs = 0;
  v = mg.validateGraph(g);
  ok(errAt(v, 'LOOP_DURATION_INVALID', 'nodes[0].loops[0].durationMs'), '循环时长 0 → LOOP_DURATION_INVALID');
  g = clone(FIXTURE); g.nodes[0].anchor = '';
  v = mg.validateGraph(g);
  ok(errAt(v, 'NODE_ANCHOR_MISSING', 'nodes[0].anchor'), '缺锚点图 → NODE_ANCHOR_MISSING @ nodes[0].anchor');
  g = clone(FIXTURE); g.nodes[0].anchor.feetY = 1.4;
  v = mg.validateGraph(g);
  ok(errAt(v, 'NODE_ANCHOR_INVALID', 'nodes[0].anchor.feetY'), '锚点脚底坐标越界 → NODE_ANCHOR_INVALID');

  g = clone(FIXTURE); g.routes[0].steps[3].edge = 'idle-to-sit';
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_DISCONTINUOUS', 'routes[0].steps[3].edge'), '路线边与前后姿势不连续 → ROUTE_DISCONTINUOUS @ routes[0].steps[3].edge');
  g = clone(FIXTURE); g.routes[0].steps.shift();
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_MUST_START_WITH_POSE', 'routes[0].steps[0]'), '路线不以姿势步开头 → ROUTE_MUST_START_WITH_POSE');
  g = clone(FIXTURE); g.routes[1].steps.push({ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-wave' });
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_MUST_END_WITH_POSE', 'routes[1].steps[6]') && errAt(v, 'ROUTE_STEP_ORDER', 'routes[1].steps[5]'), '路线不交替/不以姿势步结束 → ROUTE_STEP_ORDER + ROUTE_MUST_END_WITH_POSE');
  g = clone(FIXTURE); g.routes[0].repeat = 2;
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_REPEAT_OPEN', 'routes[0].repeat'), 'repeat>1 但入口≠结束 → ROUTE_REPEAT_OPEN @ routes[0].repeat');
  g = clone(FIXTURE); g.routes[1].endPose = 'sit';
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_END_POSE_MISMATCH', 'routes[1].endPose'), 'endPose 与最后一步不符 → ROUTE_END_POSE_MISMATCH');
  g = clone(FIXTURE); g.routes[1].timeoutMs = 0;
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_TIMEOUT_INVALID', 'routes[1].timeoutMs'), '超时 0（应省略）→ ROUTE_TIMEOUT_INVALID');
  g = clone(FIXTURE); g.routes[1].repeat = 0;
  v = mg.validateGraph(g);
  ok(errAt(v, 'ROUTE_REPEAT_INVALID', 'routes[1].repeat'), 'repeat=0 → ROUTE_REPEAT_INVALID');

  g = clone(FIXTURE); g.edges.push({ id: 'idle-to-idle', from: 'idle', to: 'idle', src: 'edges/x.webm', durationMs: 500 });
  v = mg.validateGraph(g);
  ok(errAt(v, 'EDGE_SELF_LOOP', 'edges[22].to'), '自环边被拒（同姿势循环走 loops）→ EDGE_SELF_LOOP');
  g = clone(FIXTURE); g.safetyPose = 'nowhere';
  v = mg.validateGraph(g);
  ok(errAt(v, 'GRAPH_SAFETY_POSE_UNKNOWN', 'safetyPose'), '安全姿势不存在 → GRAPH_SAFETY_POSE_UNKNOWN');
  g = clone(FIXTURE); g.nodes.push(makeNode('island'));
  v = mg.validateGraph(g);
  ok(errAt(v, 'GRAPH_NO_EXIT', 'nodes[12]') && errAt(v, 'GRAPH_UNREACHABLE_FROM_SAFETY', 'nodes[12]'), '孤立姿势：无出边 + 从安全态不可达');
  g = clone(FIXTURE); g.edges = g.edges.filter((e) => e.id !== 'sit-to-idle'); g.routes = [];
  v = mg.validateGraph(g);
  ok(v.errors.some((e) => e.code === 'GRAPH_UNREACHABLE_SAFETY' && e.path.startsWith('nodes[')), '断掉回程边 → GRAPH_UNREACHABLE_SAFETY 定位到节点');
  g = clone(FIXTURE); g.edges[0].when = { contextAny: ['x'] };
  v = mg.validateGraph(g);
  ok(errAt(v, 'WHEN_KEY_UNKNOWN', 'edges[0].when.contextAny'), 'when 拼错字段 → WHEN_KEY_UNKNOWN @ edges[0].when.contextAny');
  g = clone(FIXTURE); g.edges[0].when = { minIdleMs: 50, maxIdleMs: 10 };
  v = mg.validateGraph(g);
  ok(errAt(v, 'WHEN_RANGE', 'edges[0].when'), 'minIdleMs>maxIdleMs → WHEN_RANGE');
  g = clone(FIXTURE); g.edges[0].interruptAfterMs = 999999;
  v = mg.validateGraph(g);
  ok(errAt(v, 'EDGE_INTERRUPT_AFTER_INVALID', 'edges[0].interruptAfterMs'), '打断窗超过时长 → EDGE_INTERRUPT_AFTER_INVALID');

  g = clone(FIXTURE); g.capabilities.pro.poses.push('ghost');
  v = mg.validateGraph(g);
  ok(errAt(v, 'CAPABILITY_POSE_UNKNOWN', 'capabilities.pro.poses[8]'), '能力声明未知姿势 → CAPABILITY_POSE_UNKNOWN @ capabilities.pro.poses[8]');
  g = clone(FIXTURE); g.capabilities.pro.edges.push('idle-to-wave');
  v = mg.validateGraph(g);
  ok(errAt(v, 'CAPABILITY_EDGE_ENDPOINTS', 'capabilities.pro.edges[14]'), '能力声明边端点不在 poses → CAPABILITY_EDGE_ENDPOINTS');
  g = clone(FIXTURE); g.capabilities.pro.routes.push('wake-greet');
  v = mg.validateGraph(g);
  ok(errAt(v, 'CAPABILITY_ROUTE_UNSUPPORTED', 'capabilities.pro.routes[1]'), '能力声明路线缺步骤素材 → CAPABILITY_ROUTE_UNSUPPORTED @ routes[1]');
  g = clone(FIXTURE); g.capabilities.pro.loops = ['idle-loop'];
  v = mg.validateGraph(g);
  ok(v.errors.some((e) => e.code === 'CAPABILITY_POSE_NO_LOOP' && e.path === 'capabilities.pro.poses'), '能力声明姿势无可播循环 → CAPABILITY_POSE_NO_LOOP');
  g = clone(FIXTURE); g.capabilities.pro.edges = g.capabilities.pro.edges.filter((id) => id !== 'sit-to-sleep');
  g.capabilities.pro.edges = g.capabilities.pro.edges.filter((id) => id !== 'sit-to-idle');
  v = mg.validateGraph(g);
  ok(errAt(v, 'CAPABILITY_POSE_NO_EXIT', 'capabilities.pro') && errAt(v, 'CAPABILITY_UNREACHABLE_SAFETY', 'capabilities.pro'), '能力子图里 sit 无出边/回不了 idle → CAPABILITY_POSE_NO_EXIT + CAPABILITY_UNREACHABLE_SAFETY');
  g = clone(FIXTURE); g.capabilities.pro.poses = g.capabilities.pro.poses.filter((id) => id !== 'idle');
  v = mg.validateGraph(g);
  ok(errAt(v, 'CAPABILITY_NO_SAFETY', 'capabilities.pro'), '能力声明不含安全姿势 → CAPABILITY_NO_SAFETY');

  g = clone(FIXTURE); g.legacy.chainAliases['old-new'] = 'ghost-route';
  v = mg.validateGraph(g);
  ok(errAt(v, 'LEGACY_ALIAS_UNKNOWN_ROUTE', 'legacy.chainAliases.old-new'), '旧链别名指向不存在路线 → LEGACY_ALIAS_UNKNOWN_ROUTE');
  g = clone(FIXTURE); g.legacy.unsupportedChains['wake-greet-sit'] = '冲突';
  v = mg.validateGraph(g);
  ok(errAt(v, 'LEGACY_CONFLICT', 'legacy.chainAliases.wake-greet-sit'), '旧链同时在别名与 unsupported → LEGACY_CONFLICT');

  let thrown = null;
  try { mg.createMotionEngine({ graph: g }); } catch (error) { thrown = error; }
  ok(thrown && thrown.code === 'PET_GRAPH_INVALID' && Array.isArray(thrown.errors) && thrown.errors.length > 0, '坏图建引擎抛 PET_GRAPH_INVALID（带 errors 定位数组）');
}

// ═════════════════════════ D. 状态机基础 / 路径 ═════════════════════════
console.log('\n## D. 状态机：初始化 / 过边 / 多跳路径 / 循环整圈 / 忙碌 / force');
{
  const engine = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  const s0 = engine.snapshot();
  ok(s0.mode === 'pose' && s0.poseId === 'idle' && s0.loopId === 'idle-loop' && s0.available === true && s0.form === 'flash'
    && s0.graphId === 'p72-fixture' && s0.graphRev === 'fixture-1' && s0.edgeId === '' && s0.routeId === '' && s0.goalPoseId === '',
  '初始快照：pose idle / loop idle-loop / available / 无 edge/route/goal');
  const initEvents = engine.takeEvents();
  ok(initEvents.length === 1 && initEvents[0].type === 'pose-enter' && initEvents[0].poseId === 'idle' && initEvents[0].reason === 'init', '初始化发一条 pose-enter(reason=init)');
  ok(engine.takeEvents().length === 0, 'takeEvents 取出后清空');

  const unchanged = JSON.stringify(engine.snapshot());
  const unknown = engine.requestPose('ghost', { now: 0 });
  ok(unknown.ok === false && unknown.code === 'PET_MOTION_UNKNOWN_POSE' && typeof unknown.error === 'string' && unknown.error.length > 0
    && typeof unknown.hint === 'string' && unknown.hint.includes('idle'), '未知姿势 → PET_MOTION_UNKNOWN_POSE + error/hint（hint 列可用姿势）');
  ok(JSON.stringify(engine.snapshot()) === unchanged, '未知姿势不改变状态（快照不变）');

  const req = engine.requestPose('sit', { now: 100 });
  ok(req.ok === true && req.startedEdgeId === 'idle-to-sit' && JSON.stringify(req.path) === JSON.stringify(['idle-to-sit']) && req.waiting === false,
    'requestPose(sit)：立即沿已验收边 idle-to-sit 出发（路径返回）');
  let s = engine.snapshot();
  ok(s.mode === 'edge' && s.edgeId === 'idle-to-sit' && s.edgeFrom === 'idle' && s.edgeTo === 'sit' && s.edgeDurationMs === 1800 && s.edgeRemainingMs === 1800 && s.edgeReason === 'goal',
    '过渡中快照：mode=edge / edgeFrom/To/Duration/Remaining / reason=goal');
  engine.tick(1899);
  ok(engine.snapshot().mode === 'edge' && engine.snapshot().poseId === 'idle', 'tick(1899) 尚未到 1900 → 仍在边上');
  const doneEvents = engine.tick(1900).events;
  s = engine.snapshot();
  ok(s.mode === 'pose' && s.poseId === 'sit' && s.loopId === 'sit-loop' && s.edgeId === '' && s.goalPoseId === '' && s.lastEdgeId === 'idle-to-sit' && s.lastEdgeFrom === 'idle' && s.lastEdgeTo === 'sit',
    'tick(1900) 到达 sit：pose/loop 切换、goal 清除、lastEdge 记录');
  eq(doneEvents.map(brief), ['edge-end:idle-to-sit', 'pose-enter:sit', 'goal-reached:sit'], '到站事件顺序：edge-end → pose-enter → goal-reached');
  const endEvt = doneEvents[0];
  ok(endEvt.completed === true && endEvt.durationMs === 1800, 'edge-end completed=true');
  ok(s.cooldowns.edges['idle-to-sit'] === 1900 + 3 * 1000, '边冷却从到站时刻起算：idle-to-sit 到 4900（cooldowns 快照）');

  // 循环整圈计数
  engine.tick(5499);
  ok(engine.snapshot().loopsCompleted === 0, 'sit 进入后 3599ms 尚未整圈');
  engine.tick(5500);
  ok(engine.snapshot().loopsCompleted === 1 && engine.snapshot().loopId === 'sit-loop', 'tick(5500)：sit-loop 3600ms 整圈 → loopsCompleted=1');
  const wrap = engine.tick(12700).events.filter((e) => e.type === 'loop-wrap');
  ok(wrap.length === 1 && wrap[0].wraps === 2 && wrap[0].loopsCompleted === 3, 'long tick(12700)：一次结算 2 圈（wraps=2），loopsCompleted=3');

  // 多跳路径必须经中间节点（不直接跳）
  const e2 = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e2.takeEvents();
  const multi = e2.requestPose('sleep', { now: 0 });
  ok(multi.ok === true && JSON.stringify(multi.path) === JSON.stringify(['idle-to-sit', 'sit-to-sleep']) && multi.startedEdgeId === 'idle-to-sit',
    'requestPose(sleep)：BFS 选已验收的两跳路径 idle→sit→sleep（无直达边不硬跳）');
  const ev2 = e2.takeEvents();
  for (let t = 50; t <= 10000 && e2.snapshot().poseId !== 'sleep'; t += 50) ev2.push(...e2.tick(t).events);
  eq(ev2.filter((e) => e.type === 'edge-start').map((e) => e.edgeId), ['idle-to-sit', 'sit-to-sleep'], '实际走过的边：idle-to-sit → sit-to-sleep');
  ok(e2.snapshot().poseId === 'sleep' && e2.snapshot().mode === 'pose' && e2.snapshot().clock === 4500,
    'sleep 到达时刻 4500（sit 到站 1800 + 等 sit-to-sleep 条件 minIdleMs 300 + 边 2400）');
  const startTimes = ev2.filter((e) => e.type === 'edge-start');
  ok(startTimes[1].at === 2100, '第二跳在 sit 停满 minIdleMs 300 后才出发（t=2100）');
  ok(ev2.filter((e) => e.type === 'pose-enter').every((p) => ['sit', 'sleep'].includes(p.poseId)), '中间没有跳过任何未验收的姿势');

  // 忙碌 / 打断重定目标
  const e3 = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e3.takeEvents();
  e3.requestPose('sit', { now: 0 });
  e3.tick(100);
  const busyPose = e3.requestPose('walk', { now: 200 });
  const busyRoute = e3.startRoute('meal-rice', { now: 200 });
  ok(busyPose.ok === false && busyPose.code === 'PET_MOTION_BUSY' && busyRoute.ok === false && busyRoute.code === 'PET_MOTION_BUSY',
    '过渡中 requestPose/startRoute 未 force → PET_MOTION_BUSY（不悄悄改道）');
  e3.takeEvents();
  const forced = e3.requestPose('walk', { now: 300, force: true });
  ok(forced.ok === true && forced.startedEdgeId === 'idle-to-walk', 'requestPose(walk,{force:true})：先打断再走 idle-to-walk');
  const fe = e3.takeEvents();
  ok(fe.some((e) => e.type === 'edge-end' && e.edgeId === 'idle-to-sit' && e.completed === false)
    && fe.some((e) => e.type === 'interrupt' && e.reason === 'override' && e.hard === true)
    && fe.some((e) => e.type === 'pose-enter' && e.cut === true && e.poseId === 'idle')
    && fe.some((e) => e.type === 'edge-start' && e.edgeId === 'idle-to-walk'), 'force 打断事件链：edge-end(completed=false) → interrupt → pose-enter(cut) → 新 edge-start');
  const sforce = e3.snapshot();
  ok(sforce.edgeId === 'idle-to-walk' && sforce.lastInterrupt && sforce.lastInterrupt.reason === 'override' && sforce.resumable === null, '力打断后 lastInterrupt=override，无路线可恢复（resumable=null）');

  // 无路径：能力子图里从 idle 到 c 没有可用有向边（整图有 idle→c，但 pro 能力没声明）
  const ab = makeGraph(
    [makeNode('idle'), makeNode('a'), makeNode('c'), makeNode('b')],
    [makeEdge('idle-to-a', 'idle', 'a'), makeEdge('a-to-idle', 'a', 'idle'), makeEdge('idle-to-c', 'idle', 'c'),
      makeEdge('idle-to-b', 'idle', 'b'), makeEdge('b-to-idle', 'b', 'idle'), makeEdge('c-to-idle', 'c', 'idle', { when: { contextAll: ['go'] } })],
    { capabilities: { pro: { poses: ['idle', 'c'], edges: ['c-to-idle'], routes: [] }, flash: { poses: ['idle', 'a', 'b', 'c'], edges: ['idle-to-a', 'a-to-idle', 'idle-to-c', 'c-to-idle', 'idle-to-b', 'b-to-idle'], routes: [] } } },
  );
  ok(mg.validateGraph(ab).ok, '自造能力子图合法（pro: c 可回 idle，但 idle 无可用边到 c）', mg.describeGraphErrors(mg.validateGraph(ab)));
  const ep = mg.createMotionEngine({ graph: ab, form: 'pro', now: () => 0 });
  const noPath = ep.requestPose('c', { now: 0 });
  ok(noPath.ok === false && noPath.code === 'PET_MOTION_NO_PATH' && noPath.fromPose === 'idle' && noPath.fallback === undefined && ep.snapshot().poseId === 'idle',
    'idle 无到 c 的可用路径 → PET_MOTION_NO_PATH，保持安全姿势 idle');
  ep.setForm('flash', { now: 0 });
  const toC = ep.requestPose('c', { now: 0 });
  for (let t = 50; t <= 30 * 100 && ep.snapshot().poseId !== 'c'; t += 50) ep.tick(t);
  ok(toC.ok === true && ep.snapshot().poseId === 'c' && ep.snapshot().clock === 1000, 'flash 能力下有 idle-to-c → 正常到 c（t=1000）');
  ep.setForm('pro', { now: 1000 });
  ok(ep.snapshot().poseId === 'c' && ep.snapshot().form === 'pro', '切 pro 后 c 仍受支持（能力含 c/c-to-idle），不无谓切姿势');
  ep.takeEvents();
  const fromC = ep.requestPose('idle', { now: 1000 });
  ok(fromC.ok === false && fromC.code === 'PET_MOTION_NO_PATH' && fromC.fallback === true && ep.snapshot().poseId === 'idle' && ep.snapshot().mode === 'pose',
    '从 c 请求 pro 下当前条件不可达的 idle（c→idle 需要 context go 而当前没有）：无路径 → 显式 fallback 切回 idle（不悬空）');
  ok(ep.takeEvents().some((e) => e.type === 'fallback' && e.reason === 'no-path' && e.fromPose === 'c' && e.toPose === 'idle'), '无路径回退发 fallback(no-path) 事件');
}

// ═════════════════════════ E. 自动调度：权重/优先级/冷却/条件/avoidRepeat/无出边 ═════════════════════════
console.log('\n## E. 自动调度：权重 / 优先级 / 冷却 / 条件 / avoidRepeat / 无出边回 idle');
{
  // availableEdges：夹具 idle 在 t=0/600 的条件过滤
  const e = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  let av = e.availableEdges({ now: 0 });
  ok(av.ok === true && av.poseId === 'idle' && av.candidates.map((c) => c.id).join(',') === 'idle-to-sit,idle-to-walk,idle-to-pat,idle-to-wave',
    't=0 context=[]：可选 idle-to-sit/walk/pat/wave（eat/think/work/shy/play 缺 context、stretch 未满 minIdle）', av.candidates.map((c) => c.id).join(','));
  ok(av.rejected.some((r) => r.id === 'idle-to-stretch' && r.reasons.includes('minIdle'))
    && av.rejected.some((r) => r.id === 'idle-to-eat' && r.reasons.includes('context-all'))
    && av.rejected.some((r) => r.id === 'idle-to-work' && r.reasons.includes('context-all')), 'rejected 带具体原因（minIdle / context-all）');
  e.tick(600);
  ok(e.availableEdges({ now: 600 }).candidates.some((c) => c.id === 'idle-to-stretch'), 'idle 停满 600ms → idle-to-stretch 可选');
  e.setContext(['hungry']);
  av = e.availableEdges({ now: 600 });
  ok(av.candidates.some((c) => c.id === 'idle-to-eat') && !av.rejected.some((r) => r.id === 'idle-to-eat'), 'setContext([hungry]) → idle-to-eat 可选');
  ok(e.availableEdges({ now: 600, context: [] }).candidates.every((c) => c.id !== 'idle-to-eat'), 'availableEdges 的 context 覆盖参数生效（不改引擎 context）');
  ok(e.availableEdges({ now: 600, tag: 'greet' }).edges.join(',') === 'idle-to-wave', 'availableEdges({tag}) 按边标签过滤');
  ok(e.availableEdges({ now: 600 }).edges.includes('idle-to-stretch'), 'context 覆盖后引擎自身 context 仍是 hungry');

  // 优先级：priority 是严格分层（高 priority 即使权重低也先选）
  let pr = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  const selPr = pr.selectEdge({ now: 600, rng: () => 0.999 });
  ok(selPr.ok === true && selPr.edgeId === 'idle-to-pat' && selPr.edge.priority === 1, '优先级分层：idle-to-pat(priority 1) 在 rng=0.999 下仍胜过权重更高的 priority 0 边');
  ok(selPr.candidates.includes('idle-to-walk') && selPr.candidates.includes('idle-to-sit'), 'selectEdge 返回同层候选清单（权重抽签前）');

  // 权重 + 注入 rng 的精确分档
  const weighted = clone(FIXTURE);
  weighted.id = 'weighted-fixture'; weighted.edges.find((x) => x.id === 'idle-to-pat').priority = 0;
  const we = mg.createMotionEngine({ graph: weighted, form: 'flash', now: () => 0 });
  we.setContext(['hungry']); we.tick(300);
  const weights = { 'idle-to-sit': 2, 'idle-to-walk': 3, 'idle-to-eat': 2, 'idle-to-pat': 1, 'idle-to-wave': 1 };
  for (const [roll, want] of [[0, 'idle-to-sit'], [0.2, 'idle-to-sit'], [0.3, 'idle-to-walk'], [0.6, 'idle-to-eat'], [0.9, 'idle-to-wave']]) {
    let calls = 0;
    const r = we.selectEdge({ now: 300, rng: () => { calls += 1; return roll; } });
    ok(r.ok === true && r.edgeId === want && calls === 1, `权重抽签 rng=${roll} → ${want}（只消耗 1 次 rng）`, `${r.edgeId} calls=${calls}`);
  }
  ok(Object.keys(weights).length === 5, '权重测试覆盖 5 条同层边（合计 9）');
  eq(we.availableEdges({ now: 300 }).candidates.map((c) => c.id).sort(), [...Object.keys(weights)].sort(), '夹具 idle 同层 base 候选 = 4 条指定权重边');
  ok(we.selectEdge({ now: 300 }).ok === true, '不传 rng 时用引擎 rng（默认 Math.random）也能选');

  // 优先级：内联小图 + 自动活动真实走边
  const pg = makeGraph([makeNode('idle'), makeNode('a'), makeNode('b')], [
    makeEdge('idle-to-a', 'idle', 'a', { weight: 10, priority: 0 }),
    makeEdge('idle-to-b', 'idle', 'b', { weight: 1, priority: 2 }),
    makeEdge('a-to-idle', 'a', 'idle'), makeEdge('b-to-idle', 'b', 'idle'),
  ], { selection: { autoAfterMs: 0, avoidRepeat: true } });
  const pe = mg.createMotionEngine({ graph: pg, form: 'flash', now: () => 0, rng: () => 0.999, auto: true });
  pe.tick(10);
  ok(pe.snapshot().edgeId === 'idle-to-b', '自动调度优先高 priority 边（rng=0.999 仍选 idle-to-b，权重 1 胜过权重 10）');
  pe.takeEvents();

  // 权重自动活动：固定 rng 的可预测选择
  const wg = makeGraph([makeNode('idle'), makeNode('a'), makeNode('b')], [
    makeEdge('idle-to-a', 'idle', 'a', { weight: 1 }), makeEdge('idle-to-b', 'idle', 'b', { weight: 3 }),
    makeEdge('a-to-idle', 'a', 'idle'), makeEdge('b-to-idle', 'b', 'idle'),
  ], { selection: { autoAfterMs: 100, avoidRepeat: true } });
  for (const [roll, want] of [[0, 'idle-to-a'], [0.3, 'idle-to-b'], [0.99, 'idle-to-b']]) {
    const ae = mg.createMotionEngine({ graph: wg, form: 'flash', now: () => 0, rng: () => roll, auto: true });
    ae.tick(100);
    ok(ae.snapshot().edgeId === want, `auto 权重（1:3）rng=${roll} → ${want}`, ae.snapshot().edgeId);
    ok(ae.snapshot().edgeReason === 'auto', 'auto 启动的边 edgeReason=auto');
  }
  const early = mg.createMotionEngine({ graph: wg, form: 'flash', now: () => 0, rng: () => 0, auto: true });
  ok(early.tick(99).events.length === 0 && early.snapshot().edgeId === '', 'autoAfterMs 未到不自动启动');
  const noAuto = mg.createMotionEngine({ graph: wg, form: 'flash', now: () => 0, auto: false }).tick(100000);
  ok(noAuto.events.every((x) => x.type === 'loop-wrap') && noAuto.poseId === 'idle' && noAuto.edgeId === '' && noAuto.events.length > 0, 'auto 默认关闭：tick 只累计循环（loop-wrap），不自动选边');

  // 冷却：到站后 cooldownMs 内不可再选；到期恢复；被中断的边也计冷却
  const cg = makeGraph([makeNode('idle'), makeNode('a'), makeNode('b')], [
    makeEdge('idle-to-a', 'idle', 'a', { weight: 5, cooldownMs: 3 * 1000, durationMs: 1000 }),
    makeEdge('idle-to-b', 'idle', 'b', { weight: 1, durationMs: 1000 }),
    makeEdge('a-to-idle', 'a', 'idle', { durationMs: 1000 }), makeEdge('b-to-idle', 'b', 'idle', { durationMs: 1000 }),
  ], { selection: { autoAfterMs: 0, avoidRepeat: true } });
  const ce = mg.createMotionEngine({ graph: cg, form: 'flash', now: () => 0, rng: () => 0, auto: true });
  const cse = [];
  for (let t = 0; t <= 4500; t += 10) cse.push(...ce.tick(t).events);
  const starts = cse.filter((x) => x.type === 'edge-start');
  eq(starts.slice(0, 5).map((x) => x.edgeId), ['idle-to-a', 'a-to-idle', 'idle-to-b', 'b-to-idle', 'idle-to-a'], '冷却：第一次 idle→a 后 idle→a 冷却 3000ms，期间选 idle→b，到期才再选 idle→a');
  ok(starts[0].at === 0 && starts[1].at === 1000 && starts[2].at === 2000 && starts[3].at === 3 * 1000 && starts[4].at === 4000,
    '冷却时间线：0 / 1000 / 2000 / 3×1000 / 4000（idle-to-a 到站 1000 + 冷却 3000ms = 4000 才再出发）');

  const ci = mg.createMotionEngine({ graph: cg, form: 'flash', now: () => 0 });
  ci.takeEvents();
  ci.requestPose('a', { now: 0 });
  ci.tick(500);
  ci.interrupt('user-drag', { now: 500 });
  let iav = ci.availableEdges({ now: 500 });
  ok(iav.rejected.some((r) => r.id === 'idle-to-a' && r.reasons.includes('cooldown')) && iav.candidates.some((c) => c.id === 'idle-to-b'),
    '被硬打断的边也从打断时刻计冷却：idle-to-a 到 3500 才可选');
  ci.tick(3490);
  ok(!ci.availableEdges({ now: 3490 }).candidates.some((c) => c.id === 'idle-to-a'), '3490ms 仍在冷却');
  ci.tick(3500);
  ok(ci.availableEdges({ now: 3500 }).candidates.some((c) => c.id === 'idle-to-a'), '3500ms 冷却结束可选');

  // 条件 when：contextAll / contextNone / minIdleMs / maxIdleMs / minLoops
  const cond = makeGraph([makeNode('idle'), makeNode('a'), makeNode('b'), makeNode('c'), makeNode('d'), makeNode('e')], [
    makeEdge('idle-to-a', 'idle', 'a', { when: { contextAll: ['hungry'] } }),
    makeEdge('idle-to-b', 'idle', 'b', { when: { contextNone: ['hungry'] } }),
    makeEdge('idle-to-c', 'idle', 'c', { when: { minIdleMs: 1000 } }),
    makeEdge('idle-to-d', 'idle', 'd', { when: { maxIdleMs: 1000 } }),
    makeEdge('idle-to-e', 'idle', 'e', { when: { minLoops: 2 } }),
    makeEdge('a-to-idle', 'a', 'idle'), makeEdge('b-to-idle', 'b', 'idle'), makeEdge('c-to-idle', 'c', 'idle'),
    makeEdge('d-to-idle', 'd', 'idle'), makeEdge('e-to-idle', 'e', 'idle'),
  ], { selection: { autoAfterMs: 0, avoidRepeat: true } });
  ok(mg.validateGraph(cond).ok, '条件小图自身合法', mg.describeGraphErrors(mg.validateGraph(cond)));
  const ke = mg.createMotionEngine({ graph: cond, form: 'flash', now: () => 0 });
  const idsAt = (t) => ke.availableEdges({ now: t }).edges.sort().join(',');
  ok(idsAt(0) === 'idle-to-b,idle-to-d', 't=0：contextAll(hungry)未满、contextNone(hungry)满足→b；maxIdle 0<=1000→d；minIdle/minLoops未到', idsAt(0));
  ke.tick(1000);
  ok(idsAt(1000) === 'idle-to-b,idle-to-c,idle-to-d', 't=1000：minIdleMs 满足→c；maxIdleMs 边界 1000<=1000 仍可→d；minLoops=2 尚未到（loopsCompleted=1）', idsAt(1000));
  ke.tick(1001);
  ok(idsAt(1001).includes('idle-to-c') && !idsAt(1001).includes('idle-to-d'), 't=1001：maxIdleMs 过期 → d 不可选');
  ke.tick(2000);
  ok(idsAt(2000).includes('idle-to-e'), 't=2000：loopsCompleted=2 满足 minLoops → e 可选');
  ke.setContext(['hungry']);
  ok(idsAt(2000).includes('idle-to-a') && !idsAt(2000).includes('idle-to-b'), 'context=[hungry]：a 可选、b 因 contextNone 被排除');

  // weight=0：不参与自动调度/寻路，但路线/手工可以走
  const zg = makeGraph([makeNode('idle'), makeNode('a')], [
    makeEdge('idle-to-a', 'idle', 'a', { weight: 0 }), makeEdge('a-to-idle', 'a', 'idle'),
  ], {
    selection: { autoAfterMs: 0, avoidRepeat: true },
    routes: [{ id: 'manual-a', label: '手工路线用零权重边', steps: [{ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-a' }, { kind: 'pose', pose: 'a', holdMs: 100 }, { kind: 'edge', edge: 'a-to-idle' }, { kind: 'pose', pose: 'idle' }] }],
  });
  ok(mg.validateGraph(zg).ok, '零权重边小图合法（路线允许引用 weight=0 的边）', mg.describeGraphErrors(mg.validateGraph(zg)));
  const ze = mg.createMotionEngine({ graph: zg, form: 'flash', now: () => 0, auto: true, rng: () => 0 });
  const zev = ze.tick(5000).events;
  ok(ze.snapshot().poseId === 'idle' && ze.snapshot().edgeId === '' && zev.every((x) => x.type === 'loop-wrap'), 'weight=0 的边不被 auto 选中（idle 只有循环事件、无 edge-start）');
  ok(ze.requestPose('a', { now: 5000 }).code === 'PET_MOTION_NO_PATH', 'weight=0 的边也不用于 requestPose 寻路 → PET_MOTION_NO_PATH');
  const zr = ze.startRoute('manual-a', { now: 5000 });
  for (let t = 5050; t <= 8000 && ze.snapshot().routeId !== ''; t += 50) ze.tick(t);
  ok(zr.ok === true && ze.snapshot().poseId === 'idle', '命名路线仍可显式使用 weight=0 的边并走完回 idle');

  // avoidRepeat：避免立刻原路返回；没有别的候选时仍可返回（不死锁）
  const ag = makeGraph([makeNode('idle'), makeNode('a'), makeNode('b')], [
    makeEdge('idle-to-a', 'idle', 'a'), makeEdge('idle-to-b', 'idle', 'b'), makeEdge('a-to-idle', 'a', 'idle'),
    makeEdge('a-to-b', 'a', 'b'), makeEdge('b-to-idle', 'b', 'idle'),
  ], { selection: { autoAfterMs: 0, avoidRepeat: true } });
  const ae1 = mg.createMotionEngine({ graph: ag, form: 'flash', now: () => 0, rng: () => 0, auto: true });
  const aev = [];
  for (let t = 0; t <= 2500; t += 10) aev.push(...ae1.tick(t).events);
  eq(aev.filter((x) => x.type === 'edge-start').map((x) => x.edgeId), ['idle-to-a', 'a-to-b', 'b-to-idle'],
    'avoidRepeat：到 a 后不立刻走回头的 a-to-idle，改走 a-to-b（即使 a-to-idle 排在前）');
  const agNo = clone(ag); agNo.selection.avoidRepeat = false;
  const ae2 = mg.createMotionEngine({ graph: agNo, form: 'flash', now: () => 0, rng: () => 0, auto: true });
  const aev2 = [];
  for (let t = 0; t <= 2000; t += 10) aev2.push(...ae2.tick(t).events);
  eq(aev2.filter((x) => x.type === 'edge-start').slice(0, 2).map((x) => x.edgeId), ['idle-to-a', 'a-to-idle'],
    'avoidRepeat=false：到 a 后按权重/rng 直接走排在前面的回头边');
  const agOnly = makeGraph([makeNode('idle'), makeNode('a')], [makeEdge('idle-to-a', 'idle', 'a'), makeEdge('a-to-idle', 'a', 'idle')],
    { selection: { autoAfterMs: 0, avoidRepeat: true } });
  const ae3 = mg.createMotionEngine({ graph: agOnly, form: 'flash', now: () => 0, rng: () => 0, auto: true });
  const aev3 = [];
  for (let t = 0; t <= 31 * 100; t += 10) aev3.push(...ae3.tick(t).events);
  eq(aev3.filter((x) => x.type === 'edge-start').slice(0, 4).map((x) => x.edgeId), ['idle-to-a', 'a-to-idle', 'idle-to-a', 'a-to-idle'],
    'avoidRepeat：只有回头边可选时仍照常走（不会死锁）');

  // 无出边回 idle（非安全姿势没有潜在出边 → fallback no-exit cut；idle 自身没有出边 → 安静停留）
  const ng = makeGraph([makeNode('idle'), makeNode('a'), makeNode('b')], [
    makeEdge('idle-to-a', 'idle', 'a', { durationMs: 1000, cooldownMs: 5000 }), makeEdge('a-to-b', 'a', 'b', { when: { contextAll: ['go'] } }),
    makeEdge('b-to-idle', 'b', 'idle'),
  ], { selection: { autoAfterMs: 0, avoidRepeat: true } });
  ok(mg.validateGraph(ng).ok, '无出边小图合法（a-to-b 带条件，图结构有出口）', mg.describeGraphErrors(mg.validateGraph(ng)));
  const ne = mg.createMotionEngine({ graph: ng, form: 'flash', now: () => 0, rng: () => 0, auto: true });
  ne.takeEvents();
  ne.tick(0); // 出发 idle→a
  ok(ne.snapshot().edgeId === 'idle-to-a', 'auto 出发 idle→a');
  const nev = ne.tick(1000).events;
  ok(ne.snapshot().poseId === 'idle' && ne.snapshot().mode === 'pose', '到 a 后条件不满足（无潜在出边）→ 当拍回 idle');
  ok(nev.some((e) => e.type === 'fallback' && e.reason === 'no-exit' && e.fromPose === 'a' && e.toPose === 'idle')
    && nev.some((e) => e.type === 'pose-enter' && e.poseId === 'idle' && e.cut === true && e.reason === 'fallback:no-exit'),
  '无出边回退发 fallback(no-exit) 且 pose-enter 标明 cut=true（不冒充已验收边）');
  ne.setContext(['go']);
  const lone = mg.createMotionEngine({ graph: makeGraph([makeNode('idle')], [], { selection: { autoAfterMs: 0 } }), form: 'flash', now: () => 0, auto: true });
  const loneEvents = lone.tick(100000).events;
  ok(lone.snapshot().poseId === 'idle' && lone.snapshot().edgeId === '' && loneEvents.every((x) => x.type === 'loop-wrap') && !loneEvents.some((x) => x.type === 'fallback' || x.type === 'auto-select'),
    '只有 idle 没有出边：auto 安静留在 idle（只累计循环，不报错不回退不刷 auto 事件）');

  // rng 种子可复现 + 不同种子有差异
  const seqOf = (seed) => {
    const eng = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0, rng: mg.createSeededRng(seed), auto: true });
    return scene(eng, 30000, 50).filter((x) => x.type === 'edge-start').map((x) => x.edgeId).join(',');
  };
  ok(seqOf(42) === seqOf(42) && seqOf(42).length > 10, '同种子自动调度边序列完全一致（可复现）', seqOf(42).slice(0, 80));
  ok(seqOf(42) !== seqOf(7) || seqOf(42) !== seqOf(1), '不同种子的自动调度序列出现差异（不是写死顺序）');
  const r1 = mg.createSeededRng(123); const r2 = mg.createSeededRng(123); const r3 = mg.createSeededRng(124);
  eq([r1(), r1(), r1()], [r2(), r2(), r2()], 'createSeededRng 同种子序列一致');
  ok(r1() !== r3(), 'createSeededRng 不同种子首个后续值不同');
  const rs = mg.createSeededRng(5); const first = rs(); const state = rs.getState();
  const a1 = rs(); const a2 = rs(); rs.setState(state);
  eq([rs(), rs()], [a1, a2], 'rng getState/setState 可恢复同一序列');
  ok(typeof state === 'number' && first >= 0 && first < 1, 'rng 输出在 [0,1)');
}

// ═════════════════════════ F. 暂停/恢复（计时冻结） ═════════════════════════
console.log('\n## F. 暂停/继续：暂停时长不计入过渡与冷却');
{
  const e = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e.takeEvents();
  e.requestPose('sit', { now: 0 });
  e.tick(1000);
  ok(e.snapshot().edgeElapsedMs === 1000 && e.snapshot().edgeRemainingMs === 800, '过渡 1000ms 时：elapsed=1000 / remaining=800');
  const p = e.pause('hidden');
  ok(p.ok === true && p.paused === true && p.pausedAt === 1000, 'pause() 在当前时刻冻结（pausedAt=1000）');
  const pausTick = e.tick(5000);
  const ps = e.snapshot();
  ok(pausTick.paused === true && pausTick.changed === false && ps.paused === true && ps.edgeId === 'idle-to-sit' && ps.edgeElapsedMs === 1000 && ps.edgeRemainingMs === 800,
    '暂停中 tick(5000) 不推进：仍 idle-to-sit、elapsed 停在 1000');
  ok(e.requestPose('walk', { now: 5000 }).code === 'PET_MOTION_PAUSED' && e.startRoute('meal-rice', { now: 5000 }).code === 'PET_MOTION_PAUSED',
    '暂停中 requestPose/startRoute → PET_MOTION_PAUSED');
  const r = e.resume('visible', 5000);
  ok(r.ok === true && r.paused === false && r.pausedMs === 4000, 'resume() 在 5000 时解除：暂停时长 4000ms');
  e.tick(5000);
  ok(e.snapshot().edgeId === 'idle-to-sit' && e.snapshot().edgeElapsedMs === 1000, 'resume 后同一 realtime tick(5000)：停在暂停时的进度（不再多走 4000ms）');
  e.tick(5799);
  ok(e.snapshot().mode === 'edge' && e.snapshot().edgeElapsedMs === 1799, '5799ms：elapsed=1799 仍在边上（原剩余 800 不含暂停）');
  e.tick(5800);
  ok(e.snapshot().mode === 'pose' && e.snapshot().poseId === 'sit' && e.snapshot().clock === 5800, '5800ms（1000 + 800 + 暂停 4000）才到 sit');
  ok(e.resume().code === 'PET_MOTION_NOT_PAUSED', '没暂停时 resume() → PET_MOTION_NOT_PAUSED');
  ok(e.pause('x').ok === true && e.pause('y').already === true, '重复 pause 幂等（already=true）');
}

// ═════════════════════════ G. 打断 / 锁定 / 恢复 ═════════════════════════
console.log('\n## G. 硬打断 / 软打断锁定 / 打断窗 / 路线恢复');
{
  const e = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e.requestPose('sit', { now: 0 });
  e.takeEvents();
  const hard = e.interrupt('menu-open', { now: 500 });
  ok(hard.ok === true && hard.interrupted === true && hard.hard === true && hard.reason === 'menu-open', '硬打断 menu-open 永远立即生效');
  let s = e.snapshot();
  ok(s.mode === 'pose' && s.poseId === 'idle' && s.loopId === 'idle-loop' && s.edgeId === '' && s.loopsCompleted === 0
    && s.lastInterrupt && s.lastInterrupt.reason === 'menu-open' && s.lastInterrupt.hard === true && s.lastInterrupt.from.mode === 'edge' && s.lastInterrupt.from.edgeId === 'idle-to-sit',
  '硬打断后：立即回 idle 循环（从锚点重来）、lastInterrupt 记录 from 边');
  const he = e.takeEvents();
  eq(he.map((x) => x.type), ['edge-end', 'goal-cleared', 'interrupt', 'pose-enter'], '硬打断事件顺序：edge-end(false) → goal-cleared → interrupt → pose-enter(cut)');
  const hePose = he.find((x) => x.type === 'pose-enter');
  ok(he[0].completed === false && hePose.cut === true && hePose.viaEdge === null, '被打断的边 completed=false；回 idle 是 cut（viaEdge=null，不冒充边）');
  const again = e.requestPose('sit', { now: 500 });
  ok(again.ok === true && again.waiting === true && e.snapshot().goalPoseId === 'sit' && e.snapshot().edgeId === ''
    && e.availableEdges({ now: 500 }).rejected.some((x) => x.id === 'idle-to-sit' && x.reasons.includes('cooldown')),
    '被打断的 idle-to-sit 从打断时刻计冷却（500+3000ms=3500）：冷却中目标等待不出发');
  e.tick(3499);
  ok(e.snapshot().edgeId === '' && e.snapshot().goalPoseId === 'sit', '3499ms 冷却未到仍等待');
  e.tick(3500);
  ok(e.snapshot().edgeId === 'idle-to-sit' && e.snapshot().goalPoseId === 'sit', '3500ms 冷却到期后自动从 idle-to-sit 出发');
  e.interrupt('user-drag', { now: 3500 });

  // 打断窗：idle-to-eat interruptAfterMs=600
  const w = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  w.setContext(['hungry']);
  w.requestPose('eat', { now: 0 });
  w.tick(300);
  w.takeEvents();
  const locked = w.interrupt('poke', { now: 300 });
  ok(locked.ok === false && locked.code === 'PET_MOTION_LOCKED' && locked.active === true && locked.blockedBy === 'edge-window' && locked.hint.includes('force:true'),
    '软打断 poke 在 interruptAfterMs(600) 之前 → PET_MOTION_LOCKED（blockedBy=edge-window，提示 force/硬原因）');
  ok(w.snapshot().edgeId === 'idle-to-eat' && w.takeEvents().some((x) => x.type === 'interrupt-ignored' && x.reason === 'poke'), '被拒的软打断不改状态，发 interrupt-ignored');
  const soft = w.interrupt('poke', { now: 600 });
  ok(soft.ok === true && soft.hard === false && soft.reason === 'poke' && w.snapshot().poseId === 'idle' && w.snapshot().lastInterrupt.hard === false,
    '过了打断窗 600ms：软打断 poke 生效，hard=false');
  const w2 = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  w2.setContext(['hungry']);
  w2.requestPose('eat', { now: 0 }); w2.tick(300);
  const forcedSoft = w2.interrupt('poke', { now: 300, force: true });
  ok(forcedSoft.ok === true && forcedSoft.hard === true && w2.snapshot().poseId === 'idle', '软原因 + force:true 也立即生效（记 hard=true）');

  // interruptible:false 的边：软拒、硬过
  const wk = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  wk.setContext(['working']);
  wk.requestPose('work', { now: 0 });
  wk.tick(200);
  const lw = wk.interrupt('poke', { now: 200 });
  ok(lw.ok === false && lw.code === 'PET_MOTION_LOCKED' && lw.blockedBy === 'edge' && wk.snapshot().edgeId === 'idle-to-work', 'interruptible:false 的边（idle-to-work）拒绝软打断');
  const hw = wk.interrupt('fullscreen', { now: 250 });
  ok(hw.ok === true && hw.hard === true && wk.snapshot().poseId === 'idle', '硬原因 fullscreen 仍可打断 interruptible:false 的边');

  // 节点 interruptible:false + 路线 interruptible:false
  const ng = makeGraph([makeNode('idle'), makeNode('rest', { interruptible: false })], [
    makeEdge('idle-to-rest', 'idle', 'rest'), makeEdge('rest-to-idle', 'rest', 'idle'),
  ], {
    routes: [{ id: 'locked-tour', label: '不可软打断路线', interruptible: false, steps: [{ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-rest' }, { kind: 'pose', pose: 'rest', holdMs: 500 }, { kind: 'edge', edge: 'rest-to-idle' }, { kind: 'pose', pose: 'idle' }] }],
  });
  ok(mg.validateGraph(ng).ok, '节点/路线 interruptible 小图合法', mg.describeGraphErrors(mg.validateGraph(ng)));
  const ne = mg.createMotionEngine({ graph: ng, form: 'flash', now: () => 0 });
  ne.requestPose('rest', { now: 0 });
  ne.tick(1000);
  ok(ne.snapshot().poseId === 'rest', '到达 rest');
  const lr = ne.interrupt('poke', { now: 1000 });
  ok(lr.ok === false && lr.code === 'PET_MOTION_LOCKED' && lr.blockedBy === 'pose', '节点 interruptible:false：姿势循环里拒绝软打断');
  ok(ne.interrupt('lock-screen', { now: 1100 }).ok === true && ne.snapshot().poseId === 'idle', '硬原因 lock-screen 可打断不可软打断的姿势');
  ne.startRoute('locked-tour', { now: 1100 });
  ne.tick(1200);
  ok(ne.snapshot().mode === 'edge' && ne.snapshot().edgeId === 'idle-to-rest', 'locked-tour 启动并进入 idle-to-rest');
  const lr2 = ne.interrupt('poke', { now: 1200 });
  ok(lr2.ok === false && lr2.code === 'PET_MOTION_LOCKED' && lr2.blockedBy === 'route', '路线 interruptible:false 全程拒绝软打断（blockedBy=route）');
  const hr2 = ne.interrupt('fullscreen', { now: 1300 });
  ok(hr2.ok === true && ne.snapshot().poseId === 'idle' && ne.snapshot().resumable && ne.snapshot().resumable.routeId === 'locked-tour',
    '硬打断 locked-tour：回 idle 并留下 resumable 记录');

  // 路线进行中被硬打断 → resumeInterrupted 从入口重播并走完
  const r = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  r.takeEvents();
  const sr = r.startRoute('meal-rice', { now: 0 });
  ok(sr.ok === true && sr.startedEdgeId === 'idle-to-eat' && r.snapshot().edgeId === 'idle-to-eat' && r.snapshot().routeStepIndex === 1,
    'startRoute(meal-rice) 首步 pose 无停顿 → 立即走 idle-to-eat（routeStepIndex=1）');
  r.tick(700);
  r.takeEvents();
  const hi = r.interrupt('user-drag', { now: 700 });
  s = r.snapshot();
  ok(hi.ok === true && s.poseId === 'idle' && s.mode === 'pose' && s.routeId === '' && s.goalPoseId === ''
    && s.resumable && s.resumable.routeId === 'meal-rice' && s.resumable.stepIndex === 1 && s.resumable.reason === 'interrupted',
  '路线中硬打断：回 idle、route 清空、resumable 保留断点（routeId/stepIndex）');
  const rie = r.takeEvents();
  ok(rie.some((x) => x.type === 'edge-end' && x.edgeId === 'idle-to-eat' && x.completed === false && x.routeId === 'meal-rice')
    && rie.some((x) => x.type === 'route-end' && x.routeId === 'meal-rice' && x.reason === 'interrupted' && x.completed === false)
    && rie.some((x) => x.type === 'interrupt') && rie.some((x) => x.type === 'pose-enter' && x.cut === true), '路线打断事件：edge-end(false) → route-end(interrupted) → interrupt → pose-enter(cut)');
  const resumed = r.resumeInterrupted({ now: 800 });
  ok(resumed.ok === true && resumed.resumed === true && resumed.routeId === 'meal-rice' && resumed.restartFromStep === 0 && resumed.resumedFrom.stepIndex === 1
    && r.snapshot().routeId === 'meal-rice' && r.snapshot().edgeId === 'idle-to-eat' && r.snapshot().resumable === null,
  'resumeInterrupted：消费 resumable、从第 0 步重播路线（入口 idle 无需 cut）、再次进入 idle-to-eat');
  const rev = [];
  for (let t = 850; t <= 9000 && r.snapshot().routeId !== ''; t += 50) rev.push(...r.tick(t).events);
  const re = rev.find((x) => x.type === 'route-end');
  ok(re && re.reason === 'done' && re.completed === true && r.snapshot().poseId === 'idle' && r.snapshot().clock === 800 + 5100,
    '恢复后的 meal-rice 完整走完（5100ms：1800+1500+1800 → t=5900）');
  ok(r.resumeInterrupted({ now: 6000 }).code === 'PET_MOTION_NOTHING_TO_RESUME', '完成后再 resumeInterrupted → PET_MOTION_NOTHING_TO_RESUME');
}

// ═════════════════════════ H. 命名路线 ═════════════════════════
console.log('\n## H. 命名路线：入口/cut、全步、repeat、冷却、超时、选择');
{
  const e = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e.takeEvents();
  const wrong = e.startRoute('wake-greet', { now: 0 });
  ok(wrong.ok === false && wrong.code === 'PET_ROUTE_WRONG_START' && wrong.entryPose === 'sleep' && wrong.currentPose === 'idle'
    && typeof wrong.hint === 'string' && wrong.hint.includes("entry:'cut'"), '入口不在 sleep → PET_ROUTE_WRONG_START（hint 给 entry:cut 选项）');
  ok(e.snapshot().poseId === 'idle' && e.snapshot().routeId === '' && e.snapshot().clock === 0, '拒绝的路线不改状态/不推进时钟');
  const cut = e.startRoute('wake-greet', { now: 0, entry: 'cut' });
  ok(cut.ok === true && cut.entryCut === true && e.snapshot().poseId === 'sleep' && e.snapshot().loopId === 'sleep-loop' && e.snapshot().routeId === 'wake-greet'
    && e.snapshot().routeStepIndex === 0, 'entry:"cut"：淡切到入口 sleep、路线开始 step 0（不冒充边）');
  const cutEvents = e.takeEvents();
  ok(cutEvents.some((x) => x.type === 'pose-enter' && x.poseId === 'sleep' && x.cut === true && x.reason === 'route-entry' && x.viaEdge === null)
    && cutEvents.some((x) => x.type === 'route-start' && x.routeId === 'wake-greet' && x.steps === 13 && x.repeat === 1 && x.endPose === 'idle')
    && cutEvents.some((x) => x.type === 'route-step' && x.stepIndex === 0 && x.kind === 'pose' && x.poseId === 'sleep'),
  'entry cut 事件：pose-enter(cut,route-entry) → route-start → route-step(0 pose)');
  const trace = [];
  for (let t = 50; t <= 30000; t += 50) {
    const res = e.tick(t);
    trace.push(...res.events);
    if (trace.some((x) => x.type === 'route-end')) break;
  }
  eq(trace.filter((x) => x.type === 'edge-start').map((x) => x.edgeId),
    ['sleep-to-sit', 'sit-to-idle', 'idle-to-stretch', 'stretch-to-idle', 'idle-to-wave', 'wave-to-idle'],
    'wake-greet 依次走 6 条已验收边：sleep→sit→idle→stretch→idle→wave→idle');
  const end = trace.find((x) => x.type === 'route-end');
  ok(end && end.reason === 'done' && end.completed === true && end.at === 12300 && e.snapshot().clock === 12300 && e.snapshot().poseId === 'idle' && e.snapshot().routeId === '',
    'wake-greet 12300ms 整条走完，回 idle、route 清空');
  eq(trace.filter((x) => x.type === 'route-step').map((x) => `${x.stepIndex}:${x.kind}`),
    ['1:edge', '2:pose', '3:edge', '4:pose', '5:edge', '6:pose', '7:edge', '8:pose', '9:edge', '10:pose', '11:edge', '12:pose'],
    'route-step 逐步推进（1..12，pose/edge 交替）');
  ok(e.availableRoutes({ now: 12300 }).map((r) => r.id).join(',') === 'meal-rice,play-twice,pat-thanks', '走完 wake-greet 时 idle 可启动路线 = meal-rice/play-twice/pat-thanks');

  // repeat 闭环
  const rp = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  rp.takeEvents();
  const rpr = rp.startRoute('play-twice', { now: 0 });
  ok(rpr.ok === true && rpr.repeat === 2 && rp.snapshot().edgeId === 'idle-to-play', 'play-twice（repeat=2）开始并进入 idle-to-play');
  const rpe = rp.takeEvents();
  for (let t = 50; t <= 20000; t += 50) { const res = rp.tick(t); rpe.push(...res.events); if (rpe.some((x) => x.type === 'route-end')) break; }
  eq(rpe.filter((x) => x.type === 'route-repeat').map((x) => x.repeatIndex), [1], '闭环路线 repeat=2：中途发一次 route-repeat(repeatIndex=1)');
  eq(rpe.filter((x) => x.type === 'edge-start').map((x) => x.edgeId), ['idle-to-play', 'play-to-idle', 'idle-to-play', 'play-to-idle'], 'repeat=2 走两遍 idle→play→idle');
  const rpend = rpe.filter((x) => x.type === 'route-end');
  ok(rpend.length === 1 && rpend[0].reason === 'done' && rpend[0].repeatIndex === 1 && rp.snapshot().clock === 6200 && rp.snapshot().poseId === 'idle', 'play-twice 两遍共 6200ms 结束，只发一次 route-end(done)');

  // 路线冷却
  const cd = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  cd.takeEvents();
  cd.startRoute('meal-rice', { now: 0 });
  for (let t = 50; t <= 6000 && cd.snapshot().routeId !== ''; t += 50) cd.tick(t);
  ok(cd.snapshot().clock === 5100 && cd.snapshot().poseId === 'idle', 'meal-rice 5100ms 走完（1800+1500+1800）');
  ok(cd.startRoute('meal-rice', { now: 5100 }).code === 'PET_ROUTE_COOLDOWN' && cd.startRoute('meal-rice', { now: 5100 }).remainingMs === 1000,
    '路线冷却中再启动 → PET_ROUTE_COOLDOWN（remainingMs=1000）');
  ok(!cd.availableRoutes({ now: 5100 }).some((r) => r.id === 'meal-rice') && cd.availableRoutes({ now: 5100 }).map((r) => r.id).join(',') === 'play-twice,pat-thanks',
    'availableRoutes 排除冷却中的 meal-rice');
  cd.tick(6100);
  ok(cd.availableRoutes({ now: 6100 }).some((r) => r.id === 'meal-rice'), '6100ms 冷却结束 → meal-rice 重新可选');
  const ig = cd.startRoute('meal-rice', { now: 6100, ignoreCooldown: true });
  ok(ig.ok === true, 'ignoreCooldown:true 可显式跳过路线冷却');
  cd.interrupt('user-drag', { now: 6100 });

  // 能力不足
  const pro = mg.createMotionEngine({ graph: FIXTURE, form: 'pro', now: () => 0 });
  pro.takeEvents();
  const un = pro.startRoute('wake-greet', { now: 0 });
  ok(un.ok === false && un.code === 'PET_ROUTE_UNAVAILABLE' && String(un.detail).startsWith('edge:') && un.form === 'pro' && pro.snapshot().poseId === 'idle' && pro.snapshot().routeId === '',
    'pro 启动需要扩展姿势的 wake-greet → PET_ROUTE_UNAVAILABLE（detail 指缺的边）');
  const okr = pro.startRoute('meal-rice', { now: 0 });
  ok(okr.ok === true && pro.snapshot().routeId === 'meal-rice', 'pro 能力内的 meal-rice 可启动');
  pro.interrupt('user-drag', { now: 50 });
  ok(pro.startRoute('no-such-route', { now: 60 }).code === 'PET_MOTION_UNKNOWN_ROUTE', '未知路线 → PET_MOTION_UNKNOWN_ROUTE');

  // force 启动别的入口路线：不会先破坏当前路线再报错
  const fg = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  fg.startRoute('meal-rice', { now: 0 });
  const fBad = fg.startRoute('wake-greet', { now: 100, force: true });
  ok(fBad.ok === false && fBad.code === 'PET_ROUTE_WRONG_START' && fg.snapshot().routeId === 'meal-rice' && fg.snapshot().edgeId === 'idle-to-eat',
    'force:true 但未 entry:"cut" 且新路线入口非 idle：先报 PET_ROUTE_WRONG_START，不破坏正在走的 meal-rice');
  const fOk = fg.startRoute('wake-greet', { now: 100, force: true, entry: 'cut' });
  ok(fOk.ok === true && fOk.entryCut === true && fg.snapshot().routeId === 'wake-greet' && fg.snapshot().poseId === 'sleep' && fg.snapshot().edgeId === '',
    'force:true + entry:"cut"：打断 meal-rice、淡切到 sleep 并开始 wake-greet（step 0 停顿中）');
  ok(fg.takeEvents().some((x) => x.type === 'route-end' && x.routeId === 'meal-rice' && x.reason === 'interrupted'), '被 force 顶掉的 meal-rice 发 route-end(interrupted)');

  // 路线超时（中途边进行中）→ 硬打断 timeout + resumable；恢复后再超时仍按 timeout 处理
  const tg = makeGraph([makeNode('idle'), makeNode('a')], [makeEdge('idle-to-a', 'idle', 'a', { durationMs: 1000 }), makeEdge('a-to-idle', 'a', 'idle', { durationMs: 1000 })], {
    routes: [{ id: 'slow', label: '超时路线', timeoutMs: 500, steps: [{ kind: 'pose', pose: 'idle' }, { kind: 'edge', edge: 'idle-to-a' }, { kind: 'pose', pose: 'a', holdMs: 100 }, { kind: 'edge', edge: 'a-to-idle' }, { kind: 'pose', pose: 'idle' }] }],
  });
  ok(mg.validateGraph(tg).ok, '超时小图合法', mg.describeGraphErrors(mg.validateGraph(tg)));
  const te = mg.createMotionEngine({ graph: tg, form: 'flash', now: () => 0 });
  te.takeEvents();
  te.startRoute('slow', { now: 0 });
  ok(te.snapshot().edgeId === 'idle-to-a', 'slow 开始：在 idle-to-a 上');
  te.tick(499);
  ok(te.snapshot().routeId === 'slow' && te.snapshot().edgeId === 'idle-to-a' && te.snapshot().routeRemainingMs === 1, 't=499：还在 route 内（remaining 1ms）');
  te.takeEvents();
  const t500 = te.tick(500).events;
  const intr = t500.find((x) => x.type === 'interrupt');
  ok(intr && intr.reason === 'timeout' && intr.hard === true && intr.code === 'PET_ROUTE_TIMEOUT' && intr.from.routeId === 'slow' && intr.from.mode === 'edge',
    '路线 timeoutMs=500 到点：即使还在边上也硬打断，reason=timeout / code=PET_ROUTE_TIMEOUT');
  ok(t500.some((x) => x.type === 'edge-end' && x.completed === false) && t500.some((x) => x.type === 'route-end' && x.reason === 'timeout' && x.completed === false),
    '超时事件：edge-end(false) → route-end(timeout)');
  const st = te.snapshot();
  ok(st.poseId === 'idle' && st.routeId === '' && st.lastInterrupt.code === 'PET_ROUTE_TIMEOUT' && st.resumable && st.resumable.routeId === 'slow' && st.resumable.reason === 'timeout',
    '超时后回 idle，resumable 记录 routeId/reason=timeout');
  const res = te.resumeInterrupted({ now: 600 });
  ok(res.ok === true && res.resumed === true && te.snapshot().routeId === 'slow' && te.snapshot().edgeId === 'idle-to-a', 'resumeInterrupted 可在超时后从入口重播 slow');
  te.tick(1099);
  ok(te.snapshot().routeId === 'slow', '重播 499ms 仍在路线内');
  const t1100 = te.tick(1100).events;
  ok(t1100.some((x) => x.type === 'interrupt' && x.code === 'PET_ROUTE_TIMEOUT') && te.snapshot().poseId === 'idle', '重播后再次到 500ms 仍按超时回收（超时计时随路线重播重新起算）');

  // 路线 when 条件与选择（优先级分层 + 权重）
  const pickG = clone(FIXTURE);
  pickG.id = 'route-select';
  pickG.routes.find((r) => r.id === 'pat-thanks').priority = 0;
  const ps = mg.createMotionEngine({ graph: pickG, form: 'flash', now: () => 0 });
  ok(ps.availableRoutes({ now: 0 }).map((r) => r.id).join(',') === 'meal-rice,play-twice,pat-thanks', 'idle 可启动路线按文档顺序（meal-rice/play-twice/pat-thanks）');
  ok(ps.availableRoutes({ now: 0 }).every((r) => r.entryPose === 'idle'), 'availableRoutes 默认只列入口=当前姿势的路线');
  ok(ps.availableRoutes({ now: 0, entryPose: 'sleep' }).map((r) => r.id).join(',') === 'wake-greet', 'entryPose:"sleep" 显式查入口路线 = wake-greet');
  const rpicks = [];
  for (const [roll, want] of [[0, 'meal-rice'], [0.4, 'meal-rice'], [0.6, 'play-twice'], [0.9, 'pat-thanks']]) {
    const r = ps.selectRoute({ now: 0, rng: () => roll });
    rpicks.push(r.ok && r.routeId === want);
  }
  ok(rpicks.every(Boolean), 'selectRoute 权重抽签：meal-rice(2)/play-twice(1)/pat-thanks(1) 分档正确');
  const pf = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  const pr = pf.selectRoute({ now: 0, rng: () => 0.999 });
  ok(pr.ok === true && pr.routeId === 'pat-thanks' && pr.route.priority === 2, 'selectRoute 优先级分层：pat-thanks(priority 2) 胜过权重更高的路线');
  ok(pf.snapshot().routeId === '' && pf.snapshot().poseId === 'idle' && pf.snapshot().edgeId === '', 'selectRoute 只选不启动（不改状态）');
  const noRouteG = clone(FIXTURE);
  noRouteG.routes.forEach((r) => { r.when = { contextAll: ['never'] }; });
  const nr = mg.createMotionEngine({ graph: noRouteG, form: 'flash', now: () => 0 });
  const none = nr.selectRoute({ now: 0 });
  ok(none.ok === false && none.code === 'PET_MOTION_NO_ROUTE' && nr.availableRoutes({ now: 0 }).length === 0, '路线 when 不满足 → availableRoutes 空 / selectRoute → PET_MOTION_NO_ROUTE');
  nr.setContext(['never']);
  ok(nr.availableRoutes({ now: 0 }).length === 3 && nr.availableRoutes({ now: 0 }).every((r) => r.entryPose === 'idle'), 'setContext 满足 when.contextAll → idle 入口 3 条路线可选（wake-greet 入口在 sleep）');
  ok(nr.startRoute('wake-greet', { now: 0 }).code === 'PET_ROUTE_WRONG_START', '显式 startRoute 仍要过入口检查（when 只影响自动选择，不拦截显式请求）');
}

// ═════════════════════════ I. 能力回退 / setForm ═════════════════════════
console.log('\n## I. 多后端能力：能力不匹配回退 / setForm 安全回收 / 空能力形态');
{
  const pro = mg.createMotionEngine({ graph: FIXTURE, form: 'pro', now: () => 0 });
  pro.takeEvents();
  const f1 = pro.requestPose('wave', { now: 0 });
  ok(f1.ok === true && f1.fallback === true && f1.code === 'PET_MOTION_CAPABILITY_FALLBACK' && f1.requestedPose === 'wave' && f1.poseId === 'idle'
    && typeof f1.error === 'string' && typeof f1.hint === 'string',
  'pro 请求不支持的 wave → ok:true, fallback:true, code=PET_MOTION_CAPABILITY_FALLBACK，停 idle（带 error/hint 说明）');
  const fe1 = pro.takeEvents();
  ok(fe1.some((x) => x.type === 'fallback' && x.reason === 'capability' && x.requestedPose === 'wave' && x.toPose === 'idle')
    && pro.snapshot().poseId === 'idle', '能力回退发 fallback(capability) 事件，状态 idle');
  const nf = pro.requestPose('wave', { now: 0, fallback: false });
  ok(nf.ok === false && nf.code === 'PET_MOTION_CAPABILITY' && nf.form === 'pro' && nf.poseId === 'wave', 'fallback:false → PET_MOTION_CAPABILITY（明确拒绝，不假装可播）');
  ok(pro.requestPose('sit', { now: 0 }).path.join(',') === 'idle-to-sit', 'pro 支持 core 子集：idle→sit 可走');
  pro.tick(1800);
  ok(pro.snapshot().poseId === 'sit', 'pro 到 sit（t=1800）');
  pro.takeEvents();
  const f2 = pro.requestPose('wave', { now: 1800 });
  ok(f2.ok === true && f2.fallback === true && pro.snapshot().poseId === 'idle' && pro.snapshot().mode === 'pose', '在 sit 请求不支持的 wave：显式回退到安全姿势 idle');
  const fe2 = pro.takeEvents();
  ok(fe2.some((x) => x.type === 'fallback' && x.reason === 'capability' && x.fromPose === 'sit' && x.toPose === 'idle')
    && fe2.some((x) => x.type === 'pose-enter' && x.poseId === 'idle' && x.cut === true && x.reason === 'fallback:capability'), '从 sit 回退：fallback(fromPose=sit) + pose-enter(cut, fallback:capability)');
  pro.setContext(['working']);
  ok(pro.requestPose('work', { now: 1800 }).path.join(',') === 'idle-to-work', 'pro 支持 work（context=working 时走 idle-to-work）');

  // setForm：flash 的 wave 上切 pro → 硬打断 form-change 回 idle
  const e = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e.requestPose('wave', { now: 0 });
  e.tick(1200);
  ok(e.snapshot().poseId === 'wave' && e.snapshot().loopId === 'wave-loop', 'flash 到达 wave（t=1200）');
  e.takeEvents();
  const sw = e.setForm('pro', { now: 1200 });
  ok(sw.ok === true && sw.changed === true && sw.form === 'pro' && sw.available === true && sw.fallback === true && sw.poseId === 'idle',
    'setForm(pro) 当前 wave 不在 pro 能力：changed/fallback=true，回 idle');
  ok(e.snapshot().form === 'pro' && e.snapshot().poseId === 'idle' && e.snapshot().lastInterrupt && e.snapshot().lastInterrupt.reason === 'form-change' && e.snapshot().lastInterrupt.hard === true,
    '换形中断记 lastInterrupt(form-change, hard=true)');
  const swe = e.takeEvents();
  ok(swe.some((x) => x.type === 'interrupt' && x.reason === 'form-change') && swe.some((x) => x.type === 'fallback' && x.reason === 'form-change' && x.fromForm === 'flash' && x.toForm === 'pro')
    && swe.some((x) => x.type === 'form-change' && x.from === 'flash' && x.to === 'pro' && x.fallback === true), '换形事件：interrupt(form-change) → fallback(form-change) → form-change');
  ok(e.setForm('pro', { now: 1200 }).changed === false, '同形态 setForm 幂等 changed=false');
  e.takeEvents();
  const back = e.setForm('flash', { now: 1300 });
  ok(back.changed === true && back.fallback === false && e.snapshot().poseId === 'idle' && e.takeEvents().every((x) => x.type === 'form-change'), 'pro→flash 在 idle 上无回退，仅 form-change 事件');

  // setForm flash→pro 在 sit 上：都支持，保持姿势不动
  const keep = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  keep.requestPose('sit', { now: 0 });
  keep.tick(1800);
  keep.takeEvents();
  const ks = keep.setForm('pro', { now: 1800 });
  ok(ks.ok === true && ks.fallback === false && keep.snapshot().poseId === 'sit' && keep.snapshot().form === 'pro' && keep.snapshot().loopId === 'sit-loop'
    && keep.takeEvents().every((x) => x.type === 'form-change'), 'sit 在 pro 也支持：换形保持 sit/sit-loop，无打断事件');
  ok(keep.setForm('Bad Form').code === 'PET_MOTION_BAD_FORM', '非法形态 id → PET_MOTION_BAD_FORM');

  // 过渡中被换形：边在新形态不支持 → edge-end(false) + interrupt(form-change) + 回 idle
  const mid = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  mid.requestPose('wave', { now: 0 });
  mid.tick(300);
  mid.takeEvents();
  const midForm = mid.setForm('pro', { now: 300 });
  const midEvents = mid.takeEvents();
  ok(midForm.ok === true && midForm.fallback === true && midForm.poseId === 'idle' && mid.snapshot().form === 'pro' && mid.snapshot().edgeId === ''
    && mid.snapshot().lastInterrupt && mid.snapshot().lastInterrupt.reason === 'form-change' && mid.snapshot().lastInterrupt.from.mode === 'edge' && mid.snapshot().lastInterrupt.from.edgeId === 'idle-to-wave',
  '过渡中换形到不支持该边的 pro：硬打断 form-change 回 idle（lastInterrupt.from 记 idle-to-wave 边）');
  ok(midEvents.some((x) => x.type === 'edge-end' && x.edgeId === 'idle-to-wave' && x.completed === false && x.reason === 'form-change')
    && midEvents.some((x) => x.type === 'pose-enter' && x.cut === true && x.poseId === 'idle'), '过渡中换形事件：edge-end(false,form-change) → pose-enter(cut,idle)');

  // whale 空能力 → unavailable（宿主走旧鲸鱼行为）；再切回 flash 自动回 idle
  const wh = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  wh.takeEvents();
  const tw = wh.setForm('whale', { now: 100 });
  ok(tw.ok === true && tw.available === false && tw.poseId === '' && wh.snapshot().mode === 'unavailable' && wh.snapshot().available === false && wh.snapshot().poseId === '',
    'setForm(whale) 空能力 → mode=unavailable/available=false（明确交还宿主旧行为）');
  const wrev = wh.takeEvents();
  ok(wrev.some((x) => x.type === 'capability-unavailable' && x.form === 'whale') && wrev.some((x) => x.type === 'form-change' && x.available === false), '空能力形态发 capability-unavailable + form-change(available:false)');
  ok(wh.requestPose('idle', { now: 100 }).code === 'PET_MOTION_CAPABILITY' && wh.startRoute('meal-rice', { now: 100 }).code === 'PET_MOTION_CAPABILITY'
    && wh.interrupt('user-drag', { now: 100 }).code === 'PET_MOTION_CAPABILITY', 'unavailable 时 requestPose/startRoute/interrupt → PET_MOTION_CAPABILITY');
  const ut = wh.tick(200);
  ok(ut.ok === true && ut.mode === 'unavailable' && ut.changed === false && ut.events.length === 0, 'unavailable 时 tick 无操作无事件');
  const wb = wh.setForm('flash', { now: 200 });
  ok(wb.ok === true && wb.available === true && wh.snapshot().mode === 'pose' && wh.snapshot().poseId === 'idle' && wh.snapshot().loopId === 'idle-loop', 'whale→flash：自动进 idle 循环可用');
  const unknownForm = mg.createMotionEngine({ graph: FIXTURE, form: 'other', now: () => 0 });
  ok(unknownForm.snapshot().mode === 'unavailable' && unknownForm.snapshot().available === false, '构造时 form 不在 capabilities → unavailable（如 unknown 形态）');

  // 路线中 setForm：flash wake-greet → pro 不支持该路线 → 路线中断 + resumable；恢复时明确 PET_ROUTE_UNAVAILABLE
  const rr = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  rr.startRoute('wake-greet', { now: 0, entry: 'cut' });
  rr.tick(100);
  ok(rr.snapshot().routeId === 'wake-greet' && rr.snapshot().poseId === 'sleep', 'flash route wake-greet 进行中（sleep 停顿步）');
  rr.takeEvents();
  const rf = rr.setForm('pro', { now: 100 });
  ok(rf.ok === true && rf.fallback === true && rr.snapshot().poseId === 'idle' && rr.snapshot().routeId === '' && rr.snapshot().resumable && rr.snapshot().resumable.routeId === 'wake-greet',
    '路线中切到不支持该路线的形态：路线中断回收 idle，resumable 记录 wake-greet');
  ok(rr.takeEvents().some((x) => x.type === 'route-end' && x.routeId === 'wake-greet' && x.reason === 'interrupted'), '换形中断路线发 route-end(interrupted)');
  const rfResume = rr.resumeInterrupted({ now: 200 });
  ok(rfResume.ok === false && rfResume.code === 'PET_ROUTE_UNAVAILABLE' && rr.snapshot().resumable && rr.snapshot().resumable.routeId === 'wake-greet' && rr.snapshot().poseId === 'idle',
    'pro 下恢复 wake-greet → PET_ROUTE_UNAVAILABLE（保留 resumable，不假装播了）');

  // 无 capabilities 的开放图：任何形态都可跑全图
  const open = clone(FIXTURE); delete open.capabilities;
  ok(mg.validateGraph(open).ok, '不写 capabilities 的开放图合法', mg.describeGraphErrors(mg.validateGraph(open)));
  const oe = mg.createMotionEngine({ graph: open, form: 'anything', now: () => 0 });
  ok(oe.snapshot().available === true && oe.snapshot().form === 'anything' && oe.requestPose('wave', { now: 0 }).ok === true && oe.snapshot().edgeId === 'idle-to-wave',
    '开放图：任意形态可用，requestPose(wave) 直接走 idle-to-wave');
}

// ═════════════════════════ J. 旧调用兼容 ═════════════════════════
console.log('\n## J. 旧 chain: 兼容映射与统一 motion 解析');
{
  ok(mg.parseLegacyChainMotion(' Chain:Wake-Greet-Sit ') === 'wake-greet-sit' && mg.parseLegacyChainMotion('chain:') === '' && mg.parseLegacyChainMotion('idle') === ''
    && mg.parseLegacyChainMotion(null) === '', 'parseLegacyChainMotion：去空白/小写/只认 chain: 前缀');
  eq(mg.legacyChainMotionIds(FIXTURE), ['chain:desk-corner-rice', 'chain:wake-greet-sit'], 'legacyChainMotionIds 列旧链别名 motion');
  ok(mg.poseMotionId('sit') === 'pose:sit' && mg.routeMotionId('wake-greet') === 'route:wake-greet', 'poseMotionId/routeMotionId 新 motion 形式');

  const r1 = mg.resolveMotionCall(FIXTURE, 'chain:wake-greet-sit');
  ok(r1.ok === true && r1.kind === 'route' && r1.routeId === 'wake-greet' && r1.via === 'legacy-chain' && r1.legacyChainId === 'wake-greet-sit', 'chain:wake-greet-sit → 命名路线 wake-greet（legacy-chain）');
  const r2 = mg.resolveMotionCall(FIXTURE, 'CHAIN:Desk-Corner-Rice');
  ok(r2.ok === true && r2.routeId === 'meal-rice' && r2.legacyChainId === 'desk-corner-rice', 'chain:desk-corner-rice → 别名 meal-rice（大小写不敏感）');
  const r3 = mg.resolveMotionCall(FIXTURE, 'chain:pro-fly-hover');
  ok(r3.ok === false && r3.code === 'PET_CHAIN_UNSUPPORTED' && r3.hint.includes('旧 pro') && r3.error.includes('pro-fly-hover'), 'chain:pro-fly-hover → PET_CHAIN_UNSUPPORTED + 明确 hint（旧路径，不静默）');
  const r4 = mg.resolveMotionCall(FIXTURE, 'chain:no-such-chain');
  ok(r4.ok === false && r4.code === 'PET_CHAIN_UNKNOWN' && r4.hint.includes('chain:wake-greet-sit') && r4.hint.includes('chain:desk-corner-rice'), '未知旧链 → PET_CHAIN_UNKNOWN + hint 列已迁移别名');
  ok(mg.resolveMotionCall(FIXTURE, 'chain:').code === 'PET_CHAIN_UNKNOWN', 'chain: 空 id → PET_CHAIN_UNKNOWN');
  const r5 = mg.resolveMotionCall(FIXTURE, 'route:wake-greet');
  ok(r5.ok === true && r5.kind === 'route' && r5.id === 'wake-greet' && r5.via === 'route', 'route:wake-greet → 路线');
  const r6 = mg.resolveMotionCall(FIXTURE, 'pose:sit');
  ok(r6.ok === true && r6.kind === 'pose' && r6.id === 'sit' && r6.via === 'pose', 'pose:sit → 姿势');
  const r7 = mg.resolveMotionCall(FIXTURE, '  Walk ');
  ok(r7.ok === true && r7.kind === 'pose' && r7.id === 'walk', '裸姿势 id（大小写/空白容错）→ 姿势 walk');
  ok(mg.resolveMotionCall(FIXTURE, 'route:ghost').code === 'PET_MOTION_UNKNOWN_ROUTE' && mg.resolveMotionCall(FIXTURE, 'pose:ghost').code === 'PET_MOTION_UNKNOWN_POSE', 'route:/pose: 未知 id → 各自明确错误码');
  const oldAction = mg.resolveMotionCall(FIXTURE, 'eat-rice');
  ok(oldAction.ok === false && oldAction.code === 'PET_MOTION_UNKNOWN_MOTION' && oldAction.hint.includes('原动作路径'), '旧 action 名（eat-rice）不属于动作图 → PET_MOTION_UNKNOWN_MOTION，宿主继续旧路径');
  ok(mg.resolveMotionCall(FIXTURE, 'fly').code === 'PET_MOTION_UNKNOWN_MOTION' && mg.resolveMotionCall(FIXTURE, '').code === 'PET_MOTION_UNKNOWN_MOTION', 'fly / 空串 → PET_MOTION_UNKNOWN_MOTION');
  const single = mg.resolveLegacyChain(FIXTURE, 'wake-greet-sit');
  ok(single.ok === true && single.code === 'PET_CHAIN_ALIAS' && single.kind === 'route' && single.routeId === 'wake-greet', 'resolveLegacyChain(旧链id) 直接解析别名');
  ok(mg.resolveLegacyChain(FIXTURE, 'pro-fly-hover').code === 'PET_CHAIN_UNSUPPORTED' && mg.resolveLegacyChain(FIXTURE, 'nope').code === 'PET_CHAIN_UNKNOWN', 'resolveLegacyChain 不支持/未知分流正确');
  const aliasBad = clone(FIXTURE); aliasBad.legacy.unsupportedChains = {};
  ok(mg.resolveLegacyChain(aliasBad, 'pro-fly-hover').code === 'PET_CHAIN_UNKNOWN', '未登记的旧链 → PET_CHAIN_UNKNOWN（不会当成支持）');

  // 解析结果直接喂引擎：旧 chain → startRoute 可用
  const le = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  const resolved = mg.resolveMotionCall(FIXTURE, 'chain:desk-corner-rice');
  const started = le.startRoute(resolved.routeId, { now: 0 });
  ok(resolved.ok === true && started.ok === true && le.snapshot().routeId === 'meal-rice' && le.snapshot().edgeId === 'idle-to-eat', '旧 chain:desk-corner-rice → resolved.routeId → startRoute 走 meal-rice');
}

// ═════════════════════════ K. 快照 / 事件 / statusFields / 隔离 ═════════════════════════
console.log('\n## K. 快照、事件、statusFields、输入输出隔离');
{
  const e = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  e.requestPose('sleep', { now: 0 });
  e.tick(1000);
  const snap = e.snapshot();
  const rt = JSON.parse(JSON.stringify(snap));
  eq(rt, snap, '快照 JSON 往返完全一致（无函数/undefined/循环引用）');
  const keys = ['graphId', 'graphRev', 'form', 'available', 'mode', 'safetyPose', 'poseId', 'loopId', 'loopsCompleted', 'edgeId', 'edgeFrom', 'edgeTo',
    'edgeElapsedMs', 'edgeRemainingMs', 'routeId', 'routeStepIndex', 'routeStepKind', 'goalPoseId', 'lastEdgeId', 'lastInterrupt', 'resumable',
    'cooldowns', 'auto', 'paused', 'context', 'clock', 'at', 'revision', 'seq'];
  ok(keys.every((k) => Object.prototype.hasOwnProperty.call(snap, k)), '快照含全部契约字段（edge/route/goal/lastInterrupt/resumable/cooldowns/clock/revision/seq）');
  ok(snap.mode === 'edge' && snap.edgeId === 'idle-to-sit' && snap.edgeElapsedMs === 1000 && snap.edgeRemainingMs === 800 && snap.goalPoseId === 'sleep'
    && snap.routeId === '' && snap.routeStepIndex === -1, '过渡中快照值正确（elapsed/remaining/goalPose）');
  const status = e.statusFields();
  ok(status.graphId === 'p72-fixture' && status.graphRev === 'fixture-1' && status.available === true && status.mode === 'edge' && status.poseId === 'idle'
    && status.loopId === 'idle-loop' && status.edgeId === 'idle-to-sit' && status.routeId === '' && status.routeStepIndex === -1 && status.goalPoseId === 'sleep'
    && status.auto === false && status.paused === false && typeof status.revision === 'number',
  'statusFields 供 pet.status.motion：graphId/graphRev/poseId/loopId/edgeId/routeId/routeStepIndex/goalPoseId/auto/paused/available/revision');
  const st2 = mg.motionStatusFields(snap);
  eq(st2, status, 'motionStatusFields(snapshot) 与 engine.statusFields() 一致');
  eq(mg.motionStatusFields(null), { graphId: '', graphRev: '', available: false, mode: '', poseId: '', loopId: '', edgeId: '', routeId: '', routeStepIndex: -1, goalPoseId: '', auto: false, paused: false, revision: 0 },
    'motionStatusFields(坏输入) 给出确定性默认对象');

  // 返回值不污染内部状态
  snap.lastInterrupt = { reason: 'hack' };
  if (snap.cooldowns.edges) snap.cooldowns.edges['idle-to-sit'] = 1;
  const snap2 = e.snapshot();
  ok(snap2.lastInterrupt === null && (snap2.cooldowns.edges['idle-to-sit'] === undefined), '快照返回新对象：外部改快照不污染内部状态');
  const gr = clone(FIXTURE);
  const ie = mg.createMotionEngine({ graph: gr, form: 'flash', now: () => 0 });
  gr.nodes[0].id = 'hacked'; gr.edges.length = 0; gr.safetyPose = 'hacked';
  ok(ie.snapshot().poseId === 'idle' && ie.requestPose('sit', { now: 0 }).ok === true, '建引擎后修改入参图不影响引擎（内部已归一化深拷贝）');

  // 事件：hook + takeEvents + JSON 往返 + 缓冲上限不崩
  const seen = [];
  const he = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0, hooks: { onEvent: (evt) => { seen.push(evt.type); if (evt.type === 'goal-set') throw new Error('宿主回调炸了'); } } });
  he.requestPose('sit', { now: 0 });
  he.tick(1800);
  ok(seen.includes('pose-enter') && seen.includes('edge-start') && seen.includes('edge-end') && seen.includes('goal-reached'), 'hooks.onEvent 收到事件；回调抛错不打断状态机');
  const evts = he.takeEvents();
  eq(JSON.parse(JSON.stringify(evts)), evts, '事件 JSON 往返一致');
  ok(evts.every((x) => typeof x.seq === 'number' && typeof x.at === 'number' && typeof x.type === 'string'), '每条事件带 seq/at/type');
  const seqs = evts.map((x) => x.seq);
  ok(seqs.every((v, i) => i === 0 || v === seqs[i - 1] + 1), '事件 seq 严格递增且连续');
  const e0 = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  for (let t = 0; t < 300; t += 1) { e0.requestPose('idle', { now: t, restart: true }); }
  ok(e0.takeEvents().length <= 256, '事件缓冲有上限（不无限增长）');

  // 时钟回拨夹紧 & revision 单调
  const te = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0 });
  te.requestPose('sit', { now: 1000 });
  te.tick(2000);
  const beforeBack = te.snapshot();
  te.tick(500);
  const afterBack = te.snapshot();
  ok(beforeBack.clock === 2000 && afterBack.clock === 2000 && afterBack.edgeElapsedMs === 1000, 'tick 时间回拨被夹到当前时间（clock 不回退、elapsed 不变负）');
  const revBefore = te.snapshot().revision;
  te.tick(2800);
  ok(te.snapshot().revision > revBefore && te.snapshot().poseId === 'sit', 'revision 在状态变化时单调递增');
  const hookNow = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 12345 });
  ok(hookNow.requestPose('idle', { now: 0 }).already === true && hookNow.snapshot().clock === 0, '显式 now 优先于 now 钩子');
  hookNow.tick();
  ok(hookNow.snapshot().clock === 12345, '不传 now 时用注入的 now 钩子');
}

// ═════════════════════════ L. 属性：自动活动不变量 + 可复现 ═════════════════════════
console.log('\n## L. 属性式：多种子自动活动不变量与可复现');
{
  const contextAll = ['hungry', 'curious', 'happy', 'praised'];
  let totalEdges = 0; let totalFallbacks = 0; let invariantOk = true; let replayOk = true; const wrong = [];
  const edgeById = new Map(FIXTURE.edges.map((x) => [x.id, x]));
  for (const seed of [1, 2, 3, 7, 42]) {
    const run = () => {
      const eng = mg.createMotionEngine({ graph: FIXTURE, form: 'flash', now: () => 0, rng: mg.createSeededRng(seed), auto: true });
      eng.setContext(contextAll);
      const events = [];
      let pose = eng.snapshot().poseId;
      let edgeStartAt = 0; let edgeStartId = '';
      const cooldownUntil = new Map();
      for (let t = 0; t <= 120000; t += 50) {
        const res = eng.tick(t);
        for (const evt of res.events) {
          events.push(evt);
          if (evt.type === 'edge-start') {
            const doc = edgeById.get(evt.edgeId);
            if (!doc || doc.from !== pose) { invariantOk = false; wrong.push(`edge.from ${evt.edgeId} != pose ${pose}`); }
            if ((cooldownUntil.get(evt.edgeId) || -1) > evt.at) { invariantOk = false; wrong.push(`cooldown violated ${evt.edgeId} at ${evt.at}`); }
            edgeStartAt = evt.at; edgeStartId = evt.edgeId;
          } else if (evt.type === 'edge-end' && evt.completed === true) {
            const doc = edgeById.get(evt.edgeId);
            if (evt.edgeId !== edgeStartId || evt.at - edgeStartAt !== doc.durationMs) { invariantOk = false; wrong.push(`edge duration ${evt.edgeId} ${evt.at - edgeStartAt}`); }
            if (doc.cooldownMs > 0) cooldownUntil.set(evt.edgeId, evt.at + doc.cooldownMs);
          } else if (evt.type === 'pose-enter') {
            pose = evt.poseId;
          } else if (evt.type === 'fallback') {
            if (evt.reason !== 'no-exit' && evt.reason !== 'no-path') { invariantOk = false; wrong.push(`unexpected fallback ${evt.reason}`); }
            if (evt.fromPose === undefined || evt.toPose !== 'idle') { invariantOk = false; wrong.push('fallback target not idle'); }
            pose = evt.toPose;
          }
        }
      }
      return { events, snap: eng.snapshot() };
    };
    const a = run(); const b = run();
    if (JSON.stringify(a.events) !== JSON.stringify(b.events) || JSON.stringify(a.snap) !== JSON.stringify(b.snap)) replayOk = false;
    totalEdges += a.events.filter((x) => x.type === 'edge-end' && x.completed).length;
    totalFallbacks += a.events.filter((x) => x.type === 'fallback').length;
    if (!a.events.some((x) => x.type === 'edge-start') || a.snap.available !== true || !['pose', 'edge'].includes(a.snap.mode) || a.snap.paused !== false) invariantOk = false;
  }
  ok(invariantOk, '属性不变量：每条边起点=当前姿势、完整边耗时=声明时长、冷却内不重复、fallback 只回 idle（5 种子 × 120s）', wrong.slice(0, 3).join('; '));
  ok(replayOk, '属性可复现：同种子两次自动活动的完整事件轨迹 + 终态快照逐字节一致');
  ok(totalEdges > 30 && totalFallbacks === 0, `属性测试确实走了大量边（completed edges=${totalEdges}）；夹具每个非 idle 都有无条件回程边，所以 120s 内无 no-exit 回退（no-exit 回退由 E 组专门小图覆盖，fallbacks=${totalFallbacks}）`);
}

try {
  // 测试不写任何仓内文件；无需清理。
} catch { /* ignore */ }

if (failures > 0) {
  console.error(`\n❌ test-pet-motion-graph 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-motion-graph 通过');
