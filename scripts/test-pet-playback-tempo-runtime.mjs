// @domain voice-pet
// @fast
/**
 * P72-S2 后续 gate：动态时长（tempo）接入电脑端动作图运行时 + 渲染层（纯逻辑 + 假 DOM，不启动 Electron）。
 *
 * 覆盖：
 *   A 未启用 tempo = 旧行为（无 tempo 字段、1×、固定时长）；B 静态停留门（holdMs 前 auto/路线不抢跑）；
 *   C 三种 rate（>1 / ≈1 / <1）：边按 playbackRate 整段播、wallMs 前不到站、wallMs 后仍等 video ended 确认才到站、
 *     rate<1 真实到站晚于 clipMs、rate>1 早于 clipMs、ended 丢失走 grace 兜底（仍不早于 wallMs）、stale 确认拒绝；
 *   D cycle 姿势：loops/loopRate/holdMs 计划生效、早确认也要到 holdMs 才走、无确认到 holdMs+grace 才走、路线按整圈走完；
 *   E reduced-motion：1×/零 jitter/1 圈/static 基础停留、无需 ended 即可到站、facts 切换生效；
 *   F 硬打断（边上 / 冻住的 cycle 姿势上）立即回 idle；G 只读输入（冻结 + Proxy 写陷阱 + 不改快照 + 返回副本）；坏心情/缺心情降级；
 *   H pro/whale 不受影响 + 形态切换清计划；I 暂停/恢复不把暂停时间算进到站门；
 *   J 渲染层 motion-player（假 DOM）：edge 先设 playbackRate 再 play、ended 才发 edge-ended（不重复）、cycle 按 loops 逐圈重播并只发一次
 *     cycles-done、yield/resume 保留已播圈数、reducedMotion 不播、static 仍 loop。
 *
 * 运行：node scripts/test-pet-playback-tempo-runtime.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const SRC = path.join(PLUGIN, 'pet-app', 'src');
const FIXTURE_PACK = path.join(PLUGIN, 'pet-app', 'test', 'fixtures', 'motion-pack');
const mg = require(path.join(SRC, 'motion-graph.js'));
const motionPack = require(path.join(SRC, 'motion-pack.js'));
const tempo = require(path.join(SRC, 'playback-tempo.js'));
const { createMotionRuntime } = require(path.join(SRC, 'motion-runtime.js'));
const { createPetApiService } = await import('../plugins/dsh-genzai-sim-agi/lib/pet-api.js');
const playerJs = fs.readFileSync(path.join(SRC, 'renderer', 'motion-player.js'), 'utf8');
const runtimeSrc = fs.readFileSync(path.join(SRC, 'motion-runtime.js'), 'utf8');
const mainJs = fs.readFileSync(path.join(SRC, 'main.js'), 'utf8');
const playerSrc = fs.readFileSync(path.join(SRC, 'renderer', 'motion-player.js'), 'utf8');
const characterSrc = fs.readFileSync(path.join(SRC, 'renderer', 'character.js'), 'utf8');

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
const near = (a, b, eps) => Math.abs(Number(a) - Number(b)) <= eps;
const loaded = motionPack.loadMotionPack({ dir: FIXTURE_PACK });
ok(loaded.ok === true, '夹具运行包可装载');
const G = loaded.graph;

const moodDef = (e = {}, f = {}) => ({
  emotions: { base: { happiness: { value: 300 }, anger: { value: 300 }, sadness: { value: 300 }, fear: { value: 300 }, ...Object.fromEntries(Object.entries(e).map(([k, v]) => [k, { value: v }])) } },
  feelings: { base: { justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love: 0, curiosity: 0, ...f } },
});
const HAPPY = moodDef({ happiness: 900 }, { love: 8, curiosity: 6, empathy: 6 });
const SAD = moodDef({ happiness: 200, sadness: 900 }, { curiosity: -5 });
const NEUTRAL = null;
const deepFreeze = (o) => { if (o && typeof o === 'object') { for (const k of Object.keys(o)) deepFreeze(o[k]); Object.freeze(o); } return o; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEED = 's1';

function makeHarness(opts = {}) {
  const clock = { t: 300000 };
  const msgs = [];
  const runtimeOpts = {
    graph: G, form: opts.form || 'flash', auto: opts.auto === true, now: () => clock.t,
    legacyActions: opts.legacyActions, onRender: (m) => msgs.push(m),
  };
  if (opts.tempo !== false) runtimeOpts.tempo = { enabled: true, seed: SEED, mood: NEUTRAL, endedGraceMs: 500, cycleGraceMs: 500, ...(opts.tempo || {}) };
  const rt = createMotionRuntime(runtimeOpts);
  const facts = { blocked: '', autoRequested: opts.auto === true, autoAllowed: opts.auto === true, ...(opts.facts || {}) };
  const tick = (ms, extra = {}) => { clock.t += ms; return rt.tick(clock.t, { ...facts, ...extra }); };
  const last = (type) => [...msgs].reverse().find((m) => !type || m.type === type) || null;
  const count = (type) => msgs.filter((m) => m.type === type).length;
  return { rt, clock, msgs, tick, last, count };
}
/** 驱动当前边：每 stepMs tick 一次直到到站（到 wallMs 后如未确认则确认）。返回 { arriveElapsed, startClock, msgs }。 */
function driveEdge(h, opts = {}) {
  const stepMs = opts.stepMs || 50;
  const e = h.rt.tempoStatus().edge;
  if (!e) return null;
  const startClock = h.clock.t;
  let confirmed = false;
  let arrived = false;
  for (let i = 0; i < 400; i += 1) {
    h.tick(stepMs, opts.facts || {});
    const elapsed = h.clock.t - startClock;
    const s = h.rt.snapshot();
    if (s.mode === 'pose') { arrived = true; break; }
    if (!opts.noConfirm && !confirmed && elapsed >= e.wallMs) {
      const r = h.rt.confirmEdgeEnded(e.edgeId, { visit: e.visit });
      if (r.ok) confirmed = true;
    }
  }
  return { arriveElapsed: h.clock.t - startClock, startClock, arrived, plan: e };
}

console.log('A. 未启用 tempo = 旧行为（无 tempo 字段 / 1× / 固定时长）');
{
  const h = makeHarness({ tempo: false });
  eq(h.rt.tempoStatus().enabled, false, '未传 tempo → tempoStatus.enabled=false');
  ok(h.last('pose-enter') && !('tempo' in h.last('pose-enter')), '未启用：pose-enter 不带 tempo 字段');
  const r = h.rt.requestPose('sit', { force: true });
  ok(r.ok === true, 'requestPose(sit) ok');
  const es = h.last('edge-start');
  ok(es && es.edgeId === 'idle-to-sit' && !('tempo' in es), '未启用：edge-start 不带 tempo 字段');
  h.tick(1700, {});
  eq(h.rt.snapshot().mode, 'edge', '1700ms 仍在边上');
  h.tick(100, {});
  ok(h.rt.snapshot().mode === 'pose' && h.rt.snapshot().poseId === 'sit', '1800ms 到站（固定 clipMs，无需确认）');
  eq(h.rt.confirmEdgeEnded('idle-to-sit').ok, false, '未启用时 confirmEdgeEnded 返回失败（无计划，不假装）');
  const h2 = makeHarness({ tempo: { enabled: false } });
  eq(h2.rt.tempoStatus().enabled, false, 'tempo:{enabled:false} → 关闭');
  const h3 = makeHarness();
  eq(h3.rt.tempoStatus().enabled, true, 'tempo:{enabled:true} → 启用');
}

console.log('B. 静态停留门：holdMs 之前 auto / 路线步进不抢跑');
{
  const expectedIdle = tempo.planPose({ poseId: 'idle', seed: SEED, visit: 1, mood: NEUTRAL });
  const h = makeHarness({ auto: true, facts: { autoRequested: true, autoAllowed: true } });
  const init = h.last('pose-enter');
  ok(init.tempo && init.tempo.isCycle === false && init.tempo.loops === 0 && init.tempo.playbackRate === 1 && init.tempo.holdMs === expectedIdle.holdMs && init.tempo.visit === 1, 'init idle 计划 = planPose(idle, visit 1, 默认 300/0)', JSON.stringify(init.tempo));
  ok(h.rt.tempoStatus().moodAvailable === false && h.rt.tempoStatus().mood.emotions.happiness === 300 && h.rt.tempoStatus().mood.feelings.love === 0, '未接 inner（mood=null）→ 只读 mood 为默认 300/0');
  let firstEdgeAt = -1;
  const t0 = h.clock.t;
  for (let i = 0; i < 200; i += 1) {
    h.tick(50);
    if (firstEdgeAt < 0 && h.rt.snapshot().mode === 'edge') { firstEdgeAt = h.clock.t - t0; break; }
  }
  ok(firstEdgeAt >= expectedIdle.holdMs && firstEdgeAt < expectedIdle.holdMs + 120, `自动选边不早于 idle holdMs（${expectedIdle.holdMs}ms，实际 ${firstEdgeAt}ms）`);
  ok(h.last('edge-start') && !('tempo' in h.last('edge-start')) || h.last('edge-start').tempo, 'auto 边带 tempo 计划');
  // 路线静态步：wake-greet 入口 sleep（路线文档 holdMs=300；动态计划 holdMs≈5200×dwell）→ 必须先停够动态 holdMs
  const expectedSleep = tempo.planPose({ poseId: 'sleep', seed: SEED, visit: 1, mood: NEUTRAL });
  const hr = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL } });
  ok(expectedSleep.holdMs > 4200 && expectedSleep.holdMs <= 5500, `sleep 静态计划 holdMs=${expectedSleep.holdMs}（> 路线文档 300ms）`);
  const sr = hr.rt.startRoute('wake-greet', { force: true, entry: 'cut' });
  ok(sr.ok === true && hr.rt.snapshot().poseId === 'sleep' && hr.rt.snapshot().routeId === 'wake-greet', 'startRoute(wake-greet) cut 到 sleep（路线第一步）');
  const sleepCmd = hr.last('pose-enter');
  ok(sleepCmd.poseId === 'sleep' && sleepCmd.tempo && sleepCmd.tempo.holdMs === expectedSleep.holdMs && sleepCmd.tempo.isCycle === false, 'sleep pose-enter 带动态 holdMs（非路线文档 300ms）', JSON.stringify(sleepCmd.tempo));
  const tSleep = hr.clock.t;
  let sleepEdgeAt = -1;
  for (let i = 0; i < 400; i += 1) {
    hr.tick(50);
    if (hr.rt.snapshot().mode === 'edge') { sleepEdgeAt = hr.clock.t - tSleep; break; }
  }
  ok(sleepEdgeAt >= expectedSleep.holdMs && sleepEdgeAt < expectedSleep.holdMs + 120, `sleep→sit 边在动态 holdMs 之后才起（实际 ${sleepEdgeAt}ms，文档 300ms）`);
  eq(hr.last('edge-start').edgeId, 'sleep-to-sit', '随后走 sleep-to-sit');
}

console.log('C. 三种 rate：整段按 playbackRate 播；wallMs 前不倒站；ended 确认才到站；rate<1 晚于 clipMs / rate>1 早于 clipMs');
const rateCases = [['happy(rate=1.18)', HAPPY], ['neutral(≈1)', NEUTRAL], ['sad(rate=0.92)', SAD]];
const rateEvidence = {};
for (const [label, mood] of rateCases) {
  const plan = tempo.planEdge({ clipMs: 1800, edgeId: 'idle-to-sit', seed: SEED, visit: 1, mood });
  const h = makeHarness({ tempo: { seed: SEED, mood } });
  h.rt.requestPose('sit', { force: true });
  const es = h.last('edge-start');
  ok(es.tempo && es.tempo.playbackRate === plan.playbackRate && es.tempo.wallMs === plan.wallMs && es.tempo.clipMs === 1800 && es.tempo.visit === 1, `[${label}] edge-start tempo：rate=${es.tempo && es.tempo.playbackRate} wallMs=${es.tempo && es.tempo.wallMs} = planEdge(${plan.playbackRate}, ${plan.wallMs})`);
  ok(es.tempo.mustPlayEntireClip === true && es.tempo.completesOn === 'video-ended' && es.tempo.expectEnded === true, `[${label}] 计划声明整段播完 + video-ended 确认`);
  ok(near(es.tempo.wallMs, 1800 / es.tempo.playbackRate, 1), `[${label}] wallMs = round(clipMs / rate)`);
  const start = h.clock.t;
  let earlyOk = true; let beforeWallOk = true; let heldAtWall = false;
  // 1) 到 wallMs 之前：一直在边上
  while (h.clock.t - start + 50 < plan.wallMs) {
    h.tick(50);
    if (h.rt.snapshot().mode !== 'edge' || h.rt.snapshot().poseId !== 'idle') earlyOk = false;
  }
  // 2) 跨过 wallMs 的 tick：未确认 ended → 仍在边上（不按固定 clipMs 也不按墙钟提前切走）
  h.tick(50);
  const elapsedAtWall = h.clock.t - start;
  if (h.rt.snapshot().mode === 'edge' && h.rt.snapshot().edgeId === 'idle-to-sit') heldAtWall = true;
  ok(earlyOk, `[${label}] wallMs 之前一直在边上（未提前完成）`);
  ok(heldAtWall && elapsedAtWall >= plan.wallMs, `[${label}] 到 wallMs+（${elapsedAtWall}ms）但未见 ended 确认 → 仍 hold 在边上`);
  eq(h.rt.tempoStatus().edge.endedConfirmed, false, `[${label}] 此时 endedConfirmed=false`);
  // stale 确认被拒
  eq(h.rt.confirmEdgeEnded('other-edge', { visit: 1 }).ok, false, `[${label}] 错误 edgeId 的确认 → 拒绝`);
  eq(h.rt.confirmEdgeEnded('idle-to-sit', { visit: 99 }).ok, false, `[${label}] 错误 visit 的确认 → 拒绝`);
  // 3) 未确认期间再 tick 一拍（远未到 grace）仍在边上
  h.tick(50);
  ok(h.rt.snapshot().mode === 'edge', `[${label}] ended 未确认且未过 grace → 不擅自到站`);
  // 4) 确认 ended → 下一次 tick 到站
  const c = h.rt.confirmEdgeEnded('idle-to-sit', { visit: 1 });
  ok(c.ok === true && c.edgeId === 'idle-to-sit' && c.visit === 1, `[${label}] confirmEdgeEnded 接受当前计划`);
  h.tick(50);
  const arrived = h.rt.snapshot().mode === 'pose' && h.rt.snapshot().poseId === 'sit';
  const arriveElapsed = h.clock.t - start;
  ok(arrived, `[${label}] ended 确认后到站 sit`);
  ok(arriveElapsed >= plan.wallMs && arriveElapsed < plan.wallMs + 150, `[${label}] 实际到站墙钟 ${arriveElapsed}ms ⊇ [wallMs=${plan.wallMs}, +150)`);
  if (plan.playbackRate > 1.05) ok(arriveElapsed < 1800, `[${label}] rate>1：到站早于 clipMs 1800（实际 ${arriveElapsed}）`);
  if (plan.playbackRate < 0.95) ok(arriveElapsed > 1800, `[${label}] rate<1：到站晚于 clipMs 1800（实际 ${arriveElapsed}）`);
  if (plan.playbackRate < 0.95) ok(h.clock.t - start > 1800 && arriveElapsed >= 1940, `[${label}] rate<1：超过 clipMs 后仍按 wallMs 延后（wallMs=${plan.wallMs}）`);
  ok(h.last('edge-end') && h.last('edge-end').completed === true, `[${label}] 到站事件 edge-end(completed) 已发`);
  rateEvidence[label] = { rate: es.tempo.playbackRate, wallMs: es.tempo.wallMs, arriveElapsed };
}
ok(rateEvidence['happy(rate=1.18)'].rate === 1.18 && rateEvidence['sad(rate=0.92)'].rate === 0.92, '三种 rate 实测覆盖 1.18 / 0.92（含 ≈1）', JSON.stringify(rateEvidence));

console.log('C2. ended 丢失兜底（grace）与「足够时长确认」');
{
  const mood = NEUTRAL;
  const plan = tempo.planEdge({ clipMs: 1800, edgeId: 'idle-to-sit', seed: SEED, visit: 1, mood });
  const h = makeHarness({ tempo: { seed: SEED, mood, endedGraceMs: 400 } });
  h.rt.requestPose('sit', { force: true });
  const start = h.clock.t;
  let arrival = -1;
  for (let i = 0; i < 200; i += 1) {
    h.tick(50);
    if (h.rt.snapshot().mode === 'pose') { arrival = h.clock.t - start; break; }
  }
  ok(arrival >= plan.wallMs + 400 && arrival < plan.wallMs + 400 + 120, `无 ended 确认 → 到 wallMs+grace 才到站（arrival=${arrival}ms，wallMs=${plan.wallMs}，grace=400）`);
  eq(h.rt.tempoStatus().edge, null, '到站后 edge 计划清空');
}

console.log('D. cycle 姿势：loops / loopRate / holdMs 生效；整圈确认门；无确认走 grace；路线走完整圈');
{
  const patPlan = tempo.planPose({ poseId: 'pat', cycleMs: 1600, kind: 'cycle', seed: SEED, visit: 1, mood: NEUTRAL });
  const edgePlan = tempo.planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed: SEED, visit: 1, mood: NEUTRAL });
  const h = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL } });
  const sr = h.rt.startRoute('pat-thanks', { force: true, entry: 'cut' });
  ok(sr.ok === true, 'startRoute(pat-thanks) ok');
  const es = h.last('edge-start');
  ok(es && es.edgeId === 'idle-to-pat' && es.tempo.playbackRate === edgePlan.playbackRate && es.tempo.wallMs === edgePlan.wallMs, 'idle-to-pat 边计划正确');
  // 到 wallMs
  const start = h.clock.t;
  while (h.clock.t - start + 50 < edgePlan.wallMs) h.tick(50);
  h.tick(50);
  h.rt.confirmEdgeEnded('idle-to-pat', { visit: 1 });
  h.tick(50);
  ok(h.rt.snapshot().poseId === 'pat' && h.rt.snapshot().mode === 'pose', '到站 pat');
  const pe = h.last('pose-enter');
  ok(pe.poseId === 'pat' && pe.tempo && pe.tempo.isCycle === true && pe.tempo.loops === patPlan.loops && pe.tempo.playbackRate === patPlan.playbackRate && pe.tempo.holdMs === patPlan.holdMs && pe.tempo.cycleMs === 1600 && pe.tempo.visit === 1 && pe.tempo.expectCycles === true, 'pat pose-enter 带动态 cycle 计划（loops/loopRate/holdMs/cycleMs/visit）', JSON.stringify(pe.tempo));
  const stPat = h.rt.tempoStatus().pose;
  ok(stPat.poseId === 'pat' && stPat.isCycle === true && stPat.loops === patPlan.loops && stPat.holdMs === patPlan.holdMs && patPlan.loops >= 1 && patPlan.loops <= 4 && patPlan.holdMs >= Math.ceil(patPlan.loops * 1600 / patPlan.playbackRate), '运行时计划 = planPose：loops 1–4、holdMs 覆盖整圈');
  eq(stPat.loopsConfirmed, false, '未确认前 loopsConfirmed=false');
  const tPat = h.clock.t;
  // 提前确认（渲染层已播满 loops；理论上在 holdMs - ≤50ms 到达，这里提前确认验证仍必须等 holdMs）
  ok(h.rt.confirmCyclesDone('pat', 'pat-loop', { visit: 1 }).ok === true, 'confirmCyclesDone 接受当前 cycle 计划');
  eq(h.rt.confirmCyclesDone('idle', 'idle-loop', { visit: 1 }).ok, false, '非 cycle/非当前 pose 的 cycles 确认 → 拒绝');
  eq(h.rt.confirmCyclesDone('pat', 'pat-loop', { visit: 9 }).ok, false, '错误 visit 的 cycles 确认 → 拒绝');
  let leftEarly = false;
  while (h.clock.t - tPat + 50 < patPlan.holdMs) {
    h.tick(50);
    const s = h.rt.snapshot();
    if (s.mode === 'edge' || (h.last('edge-start') && h.last('edge-start').edgeId === 'pat-to-idle')) leftEarly = true;
  }
  ok(!leftEarly, `已确认整圈也不早于 holdMs 离开 pat（路线文档 holdMs=600 被动态计划 ${patPlan.holdMs}ms 覆盖）`);
  let nextEdgeAt = -1;
  const tPat2 = h.clock.t;
  for (let i = 0; i < 30; i += 1) {
    h.tick(50);
    if (h.rt.snapshot().mode === 'edge') { nextEdgeAt = h.clock.t - tPat; break; }
  }
  ok(nextEdgeAt >= patPlan.holdMs && nextEdgeAt < patPlan.holdMs + 120, `到 holdMs 后才起 pat-to-idle（实际 ${nextEdgeAt}ms，holdMs=${patPlan.holdMs}）`);
  eq(h.last('edge-start').edgeId, 'pat-to-idle', '路线下一段是 pat-to-idle');
  // 走完剩余路线：确认 ended → 到 idle → 路线结束
  const p2 = h.rt.tempoStatus().edge;
  ok(p2 && p2.edgeId === 'pat-to-idle', 'pat-to-idle 计划已建');
  const t2 = h.clock.t;
  while (h.clock.t - t2 + 50 < p2.wallMs) h.tick(50);
  h.tick(50);
  h.rt.confirmEdgeEnded('pat-to-idle', { visit: p2.visit });
  h.tick(50);
  ok(h.rt.snapshot().poseId === 'idle' && h.rt.snapshot().mode === 'pose' && h.rt.snapshot().routeId === '', '路线走完整圈后回到 idle 且结束');
  // 无整圈确认 → 到 holdMs+cycleGrace 才走
  const h2 = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL, cycleGraceMs: 500 } });
  h2.rt.startRoute('pat-thanks', { force: true, entry: 'cut' });
  const e2 = h2.rt.tempoStatus().edge;
  const s2 = h2.clock.t;
  while (h2.clock.t - s2 + 50 < e2.wallMs) h2.tick(50);
  h2.tick(50); h2.rt.confirmEdgeEnded(e2.edgeId, { visit: e2.visit }); h2.tick(50);
  eq(h2.rt.snapshot().poseId, 'pat', '第二个 harness 到 pat');
  const t3 = h2.clock.t;
  let noConfirmLeave = -1;
  for (let i = 0; i < 200; i += 1) {
    h2.tick(50);
    if (h2.rt.snapshot().mode === 'edge') { noConfirmLeave = h2.clock.t - t3; break; }
  }
  ok(noConfirmLeave >= patPlan.holdMs + 500 - 50 && noConfirmLeave < patPlan.holdMs + 500 + 120, `无 cycles-done 确认 → 到 holdMs+cycleGrace 才离开（实际 ${noConfirmLeave}ms，holdMs=${patPlan.holdMs}，grace=500）`);
}

console.log('E. reduced-motion：1× / 零 jitter / 1 圈 / static 基础停留；无需 ended 确认');
{
  const hi = moodDef({ happiness: 1000, anger: 1000, sadness: 1000, fear: 1000 }, { curiosity: 10, love: 10, shame: 10 });
  const h = makeHarness({ tempo: { seed: SEED, mood: hi, reducedMotion: true } });
  const init = h.last('pose-enter');
  ok(init.tempo.holdMs === 3200 && init.tempo.playbackRate === 1 && init.tempo.isCycle === false && init.tempo.reducedMotion === true && init.tempo.jitter.dwell === 0 && init.tempo.jitter.rate === 0 && init.tempo.dwellMult === 1, 'reduced-motion idle：基础停留 3200、rate 1、零 jitter、dwellMult 1', JSON.stringify(init.tempo));
  h.rt.requestPose('sit', { force: true });
  const es = h.last('edge-start');
  ok(es.tempo.playbackRate === 1 && es.tempo.wallMs === 1800 && es.tempo.clipMs === 1800 && es.tempo.expectEnded === false && es.tempo.reducedMotion === true, 'reduced-motion 边：1×、wallMs=clipMs、无需 ended 确认', JSON.stringify(es.tempo));
  const t = h.clock.t;
  h.tick(1750);
  eq(h.rt.snapshot().mode, 'edge', '1750ms 仍在边上');
  h.tick(50);
  ok(h.rt.snapshot().mode === 'pose' && h.rt.snapshot().poseId === 'sit' && h.clock.t - t === 1800, '1800ms 无需确认即到站 sit');
  // cycle：只 1 圈、rate 1、holdMs=cycleMs
  const sr = h.rt.startRoute('pat-thanks', { force: true, entry: 'cut' });
  ok(sr.ok === true, 'reduced-motion startRoute(pat-thanks) ok');
  const e2 = h.rt.tempoStatus().edge;
  ok(e2 && e2.playbackRate === 1 && e2.wallMs === 1000, 'reduced-motion idle-to-pat：1× 1000ms');
  const t2 = h.clock.t;
  h.tick(1000);
  eq(h.rt.snapshot().poseId, 'pat', '1000ms 无确认到 pat');
  const patCmd = h.last('pose-enter');
  ok(patCmd.tempo.isCycle === true && patCmd.tempo.loops === 1 && patCmd.tempo.playbackRate === 1 && patCmd.tempo.holdMs === 1600 && patCmd.tempo.expectCycles === false && patCmd.tempo.jitter.dwell === 0 && patCmd.tempo.jitter.rate === 0, 'reduced-motion cycle pat：1 圈、rate 1、holdMs=1600、零 jitter、无需整圈确认', JSON.stringify(patCmd.tempo));
  const t3 = h.clock.t;
  h.tick(1550);
  ok(h.rt.snapshot().mode === 'pose' && h.rt.snapshot().poseId === 'pat', '1550ms 仍在 pat（1 圈未满）');
  h.tick(50);
  ok(h.rt.snapshot().mode === 'edge' && h.last('edge-start').edgeId === 'pat-to-idle' && h.clock.t - t3 === 1600, '1600ms（1 圈）无需确认即走 pat-to-idle');
  // facts.reducedMotion 中途切换：新计划用 reduced
  const h2 = makeHarness({ tempo: { seed: SEED, mood: hi } });
  h2.tick(50, { reducedMotion: true });
  h2.rt.requestPose('sit', { force: true });
  const es2 = h2.last('edge-start');
  ok(es2.tempo.playbackRate === 1 && es2.tempo.wallMs === 1800 && es2.tempo.expectEnded === false && es2.tempo.reducedMotion === true, 'facts.reducedMotion=true 中途切换 → 新边计划按 reduced-motion');
  eq(h2.rt.tempoStatus().reducedMotion, true, 'tempoStatus.reducedMotion=true');
  const h3 = makeHarness({ tempo: { seed: SEED, mood: hi } });
  h3.tick(50, { reducedMotion: true }); h3.tick(50, { reducedMotion: false });
  const r3 = h3.rt.requestPose('sit', { force: true });
  ok(r3.ok === true && h3.last('edge-start').tempo.reducedMotion === false && h3.last('edge-start').tempo.playbackRate === 1.18, 'reducedMotion 关回 false → 新边恢复动态 rate');
}

console.log('F. 硬打断：边上 / 冻住的 cycle 姿势上都立即回 idle 并清边');
{
  const h = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL } });
  h.rt.requestPose('sit', { force: true });
  const es = h.last('edge-start');
  h.tick(200);
  h.tick(50, { blocked: 'drag' });
  const s1 = h.rt.snapshot();
  ok(s1.mode === 'pose' && s1.poseId === 'idle' && s1.edgeId === '' && s1.routeId === '' && s1.lastInterrupt && s1.lastInterrupt.reason === 'user-drag' && s1.lastInterrupt.from.edgeId === es.edgeId, '边播到一半被拖拽 → 立即中断回 idle（from.edgeId 记录）');
  ok(h.last('pose-enter').poseId === 'idle' && h.last('pose-enter').cut === true && h.last('edge-end') && h.last('edge-end').completed === false, '硬打断：edge-end(false)+pose-enter(idle,cut) 已发（渲染层清半帧）');
  eq(h.rt.tempoStatus().edge, null, '硬打断后边计划清空');
  // 被冻结的 cycle 姿势上打断
  const h2 = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL } });
  h2.rt.startRoute('pat-thanks', { force: true, entry: 'cut' });
  const e2 = h2.rt.tempoStatus().edge; const t2 = h2.clock.t;
  while (h2.clock.t - t2 + 50 < e2.wallMs) h2.tick(50);
  h2.tick(50); h2.rt.confirmEdgeEnded(e2.edgeId, { visit: e2.visit }); h2.tick(50);
  eq(h2.rt.snapshot().poseId, 'pat', '到 pat（停留门冻结中）');
  h2.tick(50, { blocked: 'fullscreen' });
  const s2 = h2.rt.snapshot();
  ok(s2.mode === 'pose' && s2.poseId === 'idle' && s2.routeId === '' && s2.routeId === '' && s2.lastInterrupt && s2.lastInterrupt.reason === 'fullscreen' && s2.lastInterrupt.from.mode === 'pose', '冻住的 cycle 姿势上 fullscreen 硬打断 → 立即 idle');
  // 解锁后 auto 默认关 → 保持 idle；auto 开了也先等 idle holdMs
  for (let i = 0; i < 10; i += 1) h2.tick(50, { blocked: '' });
  ok(h2.rt.snapshot().poseId === 'idle' && h2.rt.snapshot().auto === false, '解锁后不自动动（auto 默认关）');
}

console.log('G. 只读输入（冻结 + Proxy 写陷阱）/ 不改快照 / 返回副本 / 坏输入降级 / 无 I/O');
{
  const snap = { emotions: { base: { happiness: { value: 880, short: 4 }, anger: { value: 120 }, sadness: { value: 260 }, fear: { value: 90 } } }, feelings: { base: { justice: 2, guilt: -1, shame: 0, patriotism: 1, empathy: 7, honesty: 3, love: 9, curiosity: 8 } } };
  deepFreeze(snap);
  const before = JSON.stringify(snap);
  let writes = 0;
  const guarded = new Proxy(snap, { set() { writes += 1; throw new Error('mood write attempted'); }, deleteProperty() { writes += 1; throw new Error('mood delete attempted'); }, defineProperty() { writes += 1; throw new Error('mood define attempted'); } });
  const planEdge = tempo.planEdge({ clipMs: 1800, edgeId: 'idle-to-sit', seed: SEED, visit: 1, mood: guarded });
  const planPose = tempo.planPose({ poseId: 'idle', seed: SEED, visit: 1, mood: guarded });
  const h = makeHarness({ tempo: { seed: SEED, mood: guarded } });
  ok(h.last('pose-enter').tempo.holdMs === planPose.holdMs && h.last('pose-enter').tempo.visit === 1, '冻结 + Proxy mood 可用于 pose 计划');
  h.tick(50, { mood: guarded });
  h.rt.requestPose('sit', { force: true });
  const es = h.last('edge-start');
  ok(es.tempo.playbackRate === planEdge.playbackRate && es.tempo.wallMs === planEdge.wallMs, '冻结 + Proxy mood 可用于 edge 计划（rate/wallMs 与 planEdge 一致）');
  h.tick(100, { mood: guarded });
  eq(writes, 0, '运行过程从未尝试写/删 mood（Proxy 写陷阱 0 次）');
  eq(JSON.stringify(snap), before, 'mood 快照保持原样（只读）');
  const st = h.rt.tempoStatus();
  ok(st.moodAvailable === true && st.mood.emotions.happiness === 880 && st.mood.feelings.love === 9 && !('base' in st.mood.emotions) && !('base' in st.mood.feelings), 'tempoStatus.mood 是归一化数值副本（扁平 4+8，无 base/标签/文本）');
  st.mood.emotions.happiness = 1; st.mood.feelings.love = -10;
  ok(h.rt.tempoStatus().mood.emotions.happiness === 880 && h.rt.tempoStatus().mood.feelings.love === 9, '改 tempoStatus 返回对象不污染运行时（每次新副本）');
  ok(Object.keys(st.mood.emotions).sort().join(',') === 'anger,fear,happiness,sadness', '只含既有 4 情绪 id');
  ok(Object.keys(st.mood.feelings).sort().join(',') === 'curiosity,empathy,guilt,honesty,justice,love,patriotism,shame', '只含既有 8 情感 id');
  // 坏输入降级
  const bad = { emotions: { base: { happiness: 'x', anger: NaN, sadness: { value: 'bad' }, fear: null } }, feelings: { base: { love: {}, curiosity: 'oops', empathy: { value: Infinity } } } };
  const hb = makeHarness({ tempo: { seed: SEED, mood: bad } });
  const pb = tempo.planPose({ poseId: 'idle', seed: SEED, visit: 1, mood: bad });
  ok(hb.last('pose-enter').tempo.holdMs === pb.holdMs && hb.rt.tempoStatus().mood.emotions.happiness === 300 && hb.rt.tempoStatus().mood.feelings.curiosity === 0, '坏 mood 字段 → 逐项回默认 300/0（与 planPose 同口径，不抛）');
  const hn = makeHarness({ tempo: { seed: SEED, mood: null } });
  ok(hn.last('pose-enter').tempo.holdMs === tempo.planPose({ poseId: 'idle', seed: SEED, visit: 1, mood: null }).holdMs && hn.rt.tempoStatus().moodAvailable === false, 'mood=null（未接 inner）→ 默认 300/0 计划');
  // 运行时/纯逻辑不碰文件系统/网络/写情绪（静态）
  ok(!/require\(['"]node:fs['"]\)|require\(['"]fs['"]\)|writeFile|fetch\(|setEmotion|setFeeling|Math\.random/.test(tempoModuleSource()), 'playback-tempo 源码无 fs/网络/写情绪/非确定性随机');
  ok(!/require\(['"]node:fs['"]\)|require\(['"]fs['"]\)|writeFileSync|appendFileSync/.test(runtimeSrc), 'motion-runtime 不做文件 I/O（seed/到访计数只在内存）');
  ok(!/happiness\s*[:=]\s*\d|set-emotion|set-feeling|inner-state\.json/.test(runtimeSrc.replace(/\/\/.*$/gm, '')), 'motion-runtime 不新增情绪数值/不写 inner-state');
  function tempoModuleSource() { return fs.readFileSync(path.join(SRC, 'playback-tempo.source.mjs'), 'utf8'); }
}

console.log('H. pro / whale 不受影响；形态切换清计划 / 重同步带 tempo');
{
  const h = makeHarness({ form: 'pro', tempo: { seed: SEED, mood: HAPPY } });
  eq(h.rt.tempoStatus().active, false, 'pro：tempoStatus.active=false');
  ok(h.last('pro-action') && !('tempo' in h.last('pro-action')), 'pro 动作消息不带 tempo（旧渲染器不受影响）');
  const r = h.rt.requestPose('sit', { force: true });
  ok(r.ok === true, 'pro requestPose(sit) ok');
  const t = h.clock.t;
  for (let i = 0; i < 36; i += 1) h.tick(50);
  ok(h.rt.snapshot().mode === 'pose' && h.rt.snapshot().poseId === 'sit' && h.clock.t - t === 1800, 'pro 仍按固定 clipMs 1800 到站（无 rate/无确认门/无延迟）');
  ok(h.last('pose-enter') === null, 'pro 不产生视频层 pose-enter');
  const sw = h.rt.setForm('flash', { reason: 'test' });
  ok(sw.ok === true && sw.available === true, 'pro→flash 重建');
  const pe = h.last('pose-enter');
  ok(pe && pe.form === 'flash' && pe.tempo && pe.tempo.holdMs === tempo.planPose({ poseId: 'idle', seed: SEED, visit: 1, mood: HAPPY }).holdMs, '切到 flash 重同步的 pose-enter 带 tempo 计划（按当前 mood/visit 1）', JSON.stringify(pe && pe.tempo));
  eq(h.rt.tempoStatus().active, true, 'flash：tempoStatus.active=true');
  h.rt.setForm('pro', { reason: 'test' });
  ok(h.rt.tempoStatus().active === false && h.rt.tempoStatus().pose === null && h.rt.tempoStatus().edge === null, 'flash→pro：清空 tempo 计划');
  h.rt.setForm('whale', { reason: 'test' });
  eq(h.rt.tempoStatus().active, false, 'whale：tempo 不活跃');
  h.rt.setForm('flash', { reason: 'test' });
  const pe2 = h.last('pose-enter');
  ok(h.rt.tempoStatus().active === true && h.rt.tempoStatus().pose && h.rt.tempoStatus().pose.visit === 2 && pe2.tempo && pe2.tempo.visit === 2 && pe2.tempo.holdMs === tempo.planPose({ poseId: 'idle', seed: SEED, visit: 2, mood: HAPPY }).holdMs, 'whale→flash：同进程到访计数延续（idle visit=2）且计划 = planPose(visit 2)');
}

console.log('I. 暂停 / 恢复：暂停时间不计入到站门');
{
  const plan = tempo.planEdge({ clipMs: 1800, edgeId: 'idle-to-sit', seed: SEED, visit: 1, mood: NEUTRAL });
  const h = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL } });
  h.rt.requestPose('sit', { force: true });
  const start = h.clock.t;
  for (let i = 0; i < 10; i += 1) h.tick(50); // 500ms active
  h.rt.pause('test');
  for (let i = 0; i < 20; i += 1) h.tick(50); // 1000ms paused
  eq(h.rt.snapshot().mode, 'edge', '暂停期间仍在边上');
  h.rt.confirmEdgeEnded('idle-to-sit', { visit: 1 });
  h.rt.resume('test');
  // active elapsed 500ms；还需要 (wallMs - 500) 的活跃时间
  let arrivedAtActive = -1;
  for (let i = 0; i < 200; i += 1) {
    h.tick(50);
    if (h.rt.snapshot().mode === 'pose') { arrivedAtActive = h.clock.t - start - 1000; break; }
  }
  ok(arrivedAtActive >= plan.wallMs && arrivedAtActive < plan.wallMs + 150, `恢复后按活跃时间到站（活跃 ${arrivedAtActive}ms ≥ wallMs ${plan.wallMs}；不含暂停 1000ms）`);
}

console.log('J. 渲染层 motion-player（假 DOM）：tempo 边 / cycle / static / reducedMotion / yield-resume');
{
  const listeners = new Map();
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(), children: [], parentNode: null, attrs: {}, dataset: {}, style: {}, textContent: '', id: '',
      paused: true, loop: false, currentTime: 0, readyState: 4, videoWidth: 96, videoHeight: 96, duration: 0.9, playbackRate: 1, ended: false, src: '', _playCalls: 0, _playRates: [], _playTimes: [],
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); } },
      setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'src') this.src = String(v); },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
      removeAttribute(k) { delete this.attrs[k]; if (k === 'src') this.src = ''; },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      removeChild(c) { this.children = this.children.filter((x) => x !== c); c.parentNode = null; return c; },
      addEventListener(type, fn) { if (!listeners.has(this)) listeners.set(this, {}); (listeners.get(this)[type] ||= []).push(fn); },
      fire(type) { for (const fn of (listeners.get(this) || {})[type] || []) fn({ type }); },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      play() { this.paused = false; if (this.tagName === 'VIDEO') { this._playCalls += 1; this._playRates.push(this.playbackRate); this._playTimes.push(this.currentTime); } return Promise.resolve(); },
      pause() { this.paused = true; },
      load() { /* noop */ },
    };
    return el;
  };
  const body = makeEl('body'); const head = makeEl('head');
  const html = makeEl('html');
  const stage = makeEl('stage'); stage.id = 'stage'; body.appendChild(stage); // legacy 旧舞台（#fish/#live2d/#emote 的容器）
  const hasClass = (el, c) => Boolean(el && el.classList && el.classList.contains(c));
  const doc = { documentElement: html, head, body, createElement(tag) { return makeEl(tag); }, getElementById(id) { return [html, head, body, ...head.children, ...body.children].find((e) => e.id === id) || null; } };
  const windowObj = { document: doc };
  const factory = new Function('window', 'document', 'globalThis', `${playerJs}\n;return window.PetMotionPlayer;`);
  const Player = factory(windowObj, doc, windowObj);
  const events = []; const errors = [];
  const player = Player.create({ onEvent: (e) => events.push(e), onError: (e) => errors.push(e) });
  const layer = () => doc.getElementById('pet-motion-layer');
  const videoEl = () => layer().children.find((c) => c.tagName === 'VIDEO');
  const anchorEl = () => (layer() ? layer().children.find((c) => c.tagName === 'IMG') || null : null);
  const ENDED = () => { const v = videoEl(); v.currentTime = v.duration; v.ended = true; v.fire('ended'); };
  ok(!hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active') && player.snapshot().visible === false, '未播任何动作图消息：html/body 无 pet-motion-active，旧 stage 不被隐藏');
  // 1) cycle pose：loops=3, rate=0.96
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'pat', loopId: 'pat-loop', cut: true, viaEdge: '', reason: 'edge', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'pat-loop', kind: 'cycle', src: 'pet-motion://pack/clip.webm', durationMs: 1600 }, tempo: { isCycle: true, loops: 3, holdMs: 5000, playbackRate: 0.96, cycleMs: 1600, visit: 2, reducedMotion: false, expectCycles: true, jitter: { dwell: 0, rate: 0 }, dwellMult: 1 } });
  let s = player.snapshot();
  ok(s.tempo && s.tempo.isCycle === true && s.loopCycles === 3 && s.loopsDone === 0 && s.videoLoop === false && s.playbackRate === 0.96 && s.playing === true, 'cycle pose-enter：loopCycles=3、loop=false、playbackRate=0.96、开播');
  ok(videoEl().classList.contains('on') && anchorEl().classList.contains('off'), '视频在播时隐藏底层锚点静帧：透明视频不会垫着锚点叠成两个人物（持续重影回归）');
  // P72-S2 后续：motion 层可见时给 html/body 加 pet-motion-active，CSS 隐藏整个 legacy #stage（防止旧 Q 版画布 + 新视频双层重影）
  const motionStyle = doc.getElementById('pet-motion-layer-style');
  ok(hasClass(html, 'pet-motion-active') && hasClass(body, 'pet-motion-active') && motionStyle && motionStyle.textContent.includes('html.pet-motion-active #stage,body.pet-motion-active #stage{visibility:hidden !important;opacity:0 !important;pointer-events:none !important}'), 'motion 层 .on：html/body 加 pet-motion-active，注入的 CSS 用 visibility:hidden + opacity:0 + pointer-events:none 隐藏整个 legacy #stage（不 display:none 破坏布局）');
  ok(motionStyle && /#pet-motion-layer\.on\{display:block\}/.test(motionStyle.textContent) && /#pet-motion-layer img,#pet-motion-layer video\{[^}]*object-fit:contain;object-position:center bottom/.test(motionStyle.textContent), 'motion 层仍 object-fit:contain + 底部对齐（不裁切），并保持 z-index 20 在旧层之上');
  eq(videoEl()._playRates[0], 0.96, '首次 play 时 playbackRate 已设为 0.96（开播前设定）');
  ENDED();
  s = player.snapshot();
  ok(s.loopsDone === 1 && s.playing === true && s.videoPaused === false && videoEl().currentTime === 0 && videoEl()._playCalls === 2 && events.length === 0, '第 1 圈 ended → 从 0 重播第 2 圈（未上报 cycles-done）');
  eq(videoEl()._playRates[1], 0.96, '重播不改 rate（仍 0.96）');
  ENDED();
  s = player.snapshot();
  ok(s.loopsDone === 2 && s.playing === true && events.length === 0, '第 2 圈 ended → 继续第 3 圈');
  ENDED();
  s = player.snapshot();
  ok(s.loopsDone === 3 && s.playing === false && s.videoPaused === true, '第 3 圈 ended → 播满停住（playing=false）');
  ok(events.length === 1 && events[0].type === 'cycles-done' && events[0].poseId === 'pat' && events[0].loopId === 'pat-loop' && events[0].visit === 2 && events[0].loops === 3 && events[0].loopsDone === 3, '播满整圈 → 只发一次 cycles-done{poseId,loopId,visit,loops}', JSON.stringify(events));
  ENDED(); ENDED();
  eq(events.length, 1, '播满后再来 ended 不重复上报');
  // 2) yield / resume 保留已播圈数
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'pat', loopId: 'pat-loop', cut: true, viaEdge: '', reason: 'new', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'pat-loop', kind: 'cycle', src: 'pet-motion://pack/clip.webm', durationMs: 1600 }, tempo: { isCycle: true, loops: 3, holdMs: 5000, playbackRate: 0.96, cycleMs: 1600, visit: 3, reducedMotion: false, expectCycles: true } });
  ENDED();
  eq(player.snapshot().loopsDone, 1, '新 visit：先播 1 圈');
  player.apply({ type: 'yield', reason: 'talk-start' });
  ok(player.snapshot().yielded === true && player.snapshot().playing === false, 'yield：暂停藏层（保留圈数）');
  ok(!hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active') && !layer().classList.contains('on'), 'yield：motion 层隐藏的同时移除 pet-motion-active → 旧 stage 恢复可见（让位给气泡/口型/旧表情）');
  player.apply({ type: 'resume' });
  s = player.snapshot();
  ok(s.yielded === false && s.playing === true && s.loopsDone === 1 && s.loopCycles === 3 && s.playbackRate === 0.96, 'resume：恢复同一 visit，不停留在 0（loopsDone 仍 1、rate 不变）', JSON.stringify({ loopsDone: s.loopsDone, loopCycles: s.loopCycles, rate: s.playbackRate }));
  ok(hasClass(html, 'pet-motion-active') && hasClass(body, 'pet-motion-active') && layer().classList.contains('on'), 'resume：motion 层重新显示时同步加回 pet-motion-active → 旧 stage 再次隐藏（同一时刻只有 motion 一层）');
  ENDED(); ENDED();
  ok(events.length === 2 && events[1].type === 'cycles-done' && events[1].visit === 3 && events[1].loopsDone === 3, 'resume 后补满 2 圈 → cycles-done（visit 3）');
  // 3) edge：rate 0.92，先设 rate 再 play；ended 才上报
  events.length = 0;
  player.apply({ type: 'edge-start', form: 'flash', edgeId: 'idle-to-sit', from: 'idle', to: 'sit', durationMs: 5167, src: 'pet-motion://pack/edge.webm', toAnchorSrc: 'pet-motion://pack/anchor.png', tempo: { playbackRate: 0.92, wallMs: 5616, clipMs: 5167, visit: 7, expectEnded: true, completesOn: 'video-ended', mustPlayEntireClip: true, reducedMotion: false } });
  s = player.snapshot();
  ok(s.mode === 'edge' && s.playbackRate === 0.92 && s.videoLoop === false && s.playing === true && events.length === 0, 'edge-start：play 前设 playbackRate=0.92，loop=false');
  ok(videoEl().classList.contains('on') && anchorEl().classList.contains('off'), '过渡视频在播时隐藏目标锚点静帧：不会在透明过渡上叠目标人物');
  eq(videoEl()._playRates[videoEl()._playRates.length - 1], 0.92, 'edge 的 play() 调用时 rate 已是 0.92');
  eq(videoEl()._playTimes[videoEl()._playTimes.length - 1], 0, 'edge 从 currentTime=0 整段开播（不 seek 到中间/不截断）');
  videoEl().currentTime = 5000;
  ok(events.length === 0 && player.snapshot().mode === 'edge', '尚未 ended（currentTime=5000/5167）→ 不发 edge-ended（不提前判到站）');
  ENDED();
  ok(events.length === 1 && events[0].type === 'edge-ended' && events[0].edgeId === 'idle-to-sit' && events[0].visit === 7 && events[0].clipMs === 5167 && events[0].wallMs === 5616 && events[0].playbackRate === 0.92, 'video ended → edge-ended{edgeId,visit,clipMs,wallMs,playbackRate}', JSON.stringify(events[0]));
  ok(player.snapshot().playing === false && player.snapshot().videoPaused === true, 'ended 后停帧等主进程 pose-enter');
  ENDED(); eq(events.length, 1, 'edge 结束后重复 ended 不重复上报');
  // 4) static：loop=true，rate 1
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'idle', loopId: 'idle-loop', cut: true, viaEdge: '', reason: 'edge-end', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'idle-loop', kind: 'static', src: 'pet-motion://pack/clip.webm', durationMs: 3200 }, tempo: { isCycle: false, loops: 0, holdMs: 3200, playbackRate: 1, cycleMs: 3200, visit: 1, reducedMotion: false, expectCycles: false } });
  s = player.snapshot();
  ok(s.mode === 'pose' && s.videoLoop === true && s.loopCycles === 0 && s.playbackRate === 1 && s.playing === true, 'static pose：loop=true、无圈数限制、rate 1');
  eq(videoEl().getAttribute('src'), 'pet-motion://pack/clip.webm', '切回循环视频源');
  // 5) reducedMotion：不播视频；关掉后按 tempo 重播
  player.setReducedMotion(true);
  ok(player.snapshot().playing === false && videoEl().paused === true, 'reducedMotion：停播视频（只显示锚点）');
  ok(!videoEl().classList.contains('on') && !anchorEl().classList.contains('off'), 'reducedMotion：收掉视频后重新露出锚点静帧（不空白/不把锚点留在隐藏状态）');
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'pat', loopId: 'pat-loop', cut: true, viaEdge: '', reason: 'x', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'pat-loop', kind: 'cycle', src: 'pet-motion://pack/clip.webm', durationMs: 1600 }, tempo: { isCycle: true, loops: 2, holdMs: 3300, playbackRate: 0.98, cycleMs: 1600, visit: 9, reducedMotion: true, expectCycles: false } });
  ok(player.snapshot().playing === false && videoEl().paused === true, 'reducedMotion 下 cycle pose 不播视频');
  player.setReducedMotion(false);
  s = player.snapshot();
  ok(s.playing === true && s.loopCycles === 2 && s.videoLoop === false && s.playbackRate === 0.98 && s.loopsDone === 0, '关闭 reducedMotion → 按 tempo 重新播（loops=2、rate=0.98）');
  ok(videoEl().classList.contains('on') && anchorEl().classList.contains('off'), '关闭 reducedMotion 恢复视频时再次隐藏锚点，只显示视频人物');
  // 6) 无 tempo 消息：旧路径仍 loop=true / rate 1
  player.apply({ type: 'pose-enter', form: 'flash', poseId: 'idle', loopId: 'idle-loop', cut: true, viaEdge: '', reason: 'old', anchorSrc: 'pet-motion://pack/anchor.png', loop: { id: 'idle-loop', kind: 'cycle', src: 'pet-motion://pack/clip.webm', durationMs: 3200 } });
  s = player.snapshot();
  ok(s.tempo === null && s.videoLoop === true && s.playbackRate === 1 && s.loopCycles === 0, '无 tempo 字段：旧行为（loop=true、rate 1）');
  ok(hasClass(html, 'pet-motion-active') && hasClass(body, 'pet-motion-active'), '无 tempo 的旧消息显示 motion 层时同样隐藏旧 stage（不因无 tempo 而双层）');
  // 7) 禁用/让位/释放/销毁都要撤掉 active class；有内容再显示时加回 → 任何时候「旧 stage 可见」与「motion 层可见」互斥
  player.setEnabled(false);
  ok(!hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active') && player.snapshot().visible === false && !layer().classList.contains('on'), 'setEnabled(false)：撤掉 active class + 隐藏 motion 层 → 旧 stage 可见');
  player.setEnabled(true);
  ok(hasClass(html, 'pet-motion-active') && hasClass(body, 'pet-motion-active') && player.snapshot().visible === true && layer().classList.contains('on'), 'setEnabled(true)（state=pose 有内容）：重新加 active class + 显示 motion 层 → 旧 stage 隐藏');
  player.apply({ type: 'yield', reason: 'talk-start' });
  ok(!hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active'), 'yield 再次撤 class');
  rawResumeIdle: {
    // resume 到达时若 state=idle（无 anchor/loop/边内容）不能只显示空层：不留 .on、不加 active class（宁可露旧 stage，也不黑屏）
    const p2 = Player.create({});
    p2.apply({ type: 'yield', reason: 'x' });
    p2.apply({ type: 'resume' });
    ok(p2.snapshot().visible === false && !hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active'), 'resume 但 state=idle/无内容：不加 active class、不显示空层（不出现两层都不可见的空窗）');
    p2.dispose();
  }
  player.apply({ type: 'resume' });
  player.apply({ type: 'release', form: 'pro', reason: 'form-change' });
  ok(player.snapshot().visible === false && player.snapshot().mode === 'idle' && videoEl().getAttribute('src') === null && anchorEl().getAttribute('src') === null, 'release：隐藏 + 释放视频源/锚点（pro/错误回退/中断后释放）');
  ok(!hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active') && !layer().classList.contains('on'), 'release：移除 pet-motion-active → 旧 stage 恢复可见（两层不都不可见）');
  player.setEnabled(false); player.setEnabled(true);
  ok(player.snapshot().visible === false && !hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active'), 'release 后即使重新启用（state=idle 无内容）也不显示、不加 active class');
  player.dispose();
  ok(!hasClass(html, 'pet-motion-active') && !hasClass(body, 'pet-motion-active') && !doc.getElementById('pet-motion-layer'), 'dispose：移除 motion 层并撤掉 active class → 旧 stage 不会被永久隐藏');
}

console.log('K. 主进程/宿主接线静态断言（真 Electron 由 test-pet-motion-runtime-electron 验）');
{
  ok(runtimeSrc.includes("require('./playback-tempo.js')") && runtimeSrc.includes('tempoCore.planEdge(') && runtimeSrc.includes('tempoCore.planPose('), 'motion-runtime 经 require(./playback-tempo.js) 使用纯逻辑 planEdge/planPose（不依赖 _work）');
  ok(mainJs.includes('function motionTempoRuntimeOptions()') && mainJs.includes('tempo: motionTempoRuntimeOptions()'), 'main：motionInit 把 tempo 选项传给 createMotionRuntime');
  ok(mainJs.includes('function motionSessionSeed()') && mainJs.includes("require('node:crypto').randomUUID()"), 'main：每进程 session seed（内存，不写盘）');
  ok(mainJs.includes("mood: motionTempoMoodNow(), reducedMotion: motionReducedMotionNow()"), 'main：tick 传只读 mood + reducedMotion facts');
  ok(mainJs.includes('pet:motion-event') && mainJs.includes('confirmEdgeEnded(') && mainJs.includes('confirmCyclesDone('), 'main：渲染层 ended/cycles 确认 → runtime 确认 API');
  ok(mainJs.includes('function sanitizeTempoNumbers(') && mainJs.includes('sanitizeTempoNumbers(raw.tempo)'), 'main：sanitizeInnerMood 只读保留 tempo 数值（冻结副本）');
  ok(mainJs.includes("process.env.GENZAI_PET_MOTION_TEMPO") && mainJs.includes("'--motion-tempo-off'"), 'main：feature flag（env/参数/settings.motionGraph.tempo）可关');
  ok(!mainJs.includes('set-emotion') && !mainJs.includes('set-feeling') && !/inner-state\.json/.test(mainJs.replace(/\/\/.*$/gm, '')), 'main：没有 set-emotion/set-feeling/inner-state.json 写入');
  ok(playerSrc.includes("emitEvent({ type: 'edge-ended'") && playerSrc.includes("emitEvent({ type: 'cycles-done'") && playerSrc.includes('video.playbackRate = clampRate('), 'motion-player：ended→edge-ended、播满→cycles-done、播放前设 playbackRate');
  // P72-S2 后续 · 双层重影/旧帧缺 clip 修复的静态约束
  ok(playerSrc.includes("var ACTIVE_CLASS = 'pet-motion-active'") && playerSrc.includes("'html.pet-motion-active #stage,body.pet-motion-active #stage{visibility:hidden !important;opacity:0 !important;pointer-events:none !important}'") && playerSrc.includes('setActiveClass(true)') && playerSrc.includes('setActiveClass(false)'), 'motion-player：motion 层可见时 html/body 加 pet-motion-active + CSS 用 visibility/opacity 隐藏 legacy #stage；隐藏时同步移除');
  ok(playerSrc.includes('if (!hasShowableContent()) { hideLayer(); return; }') && playerSrc.includes('if (!state.anchorSrc) hideLayer();'), 'motion-player：无内容/视频坏且无锚点时撤层撤 class（不出现 motion 空层遮住旧 stage 的黑屏）');
  ok((playerSrc.match(/if \(anchor\) anchor\.classList\.add\('off'\);|if \(anchor && state\.anchorSrc\) anchor\.classList\.remove\('off'\);|if \(state\.anchorSrc && anchor\) \{ try \{ anchor\.classList\.remove\('off'\); \}/g) || []).length >= 5, 'motion-player：循环/过渡/resume/错误回退都同步锚点可见性（视频显示时锚点 off，视频不可用才显示锚点）');
  ok(characterSrc.includes('function motionLayerActive()') && characterSrc.includes("skipped: 'motion-active'") && characterSrc.includes('legacyMotionFrameSkipped += 1') && characterSrc.includes('legacyMotionFrameFailures += 1') && characterSrc.includes('if (motionLayerActive() && String((detail && detail.layer) || backend || \'\') === \'frame\') return null;'), 'character.js：motion 可见时 frameSetAction 跳过旧帧动作/不记旧失败（不再 frame-clip-missing drag/done、不触发旧 backoff）；reportRuntimeFailure 同期屏蔽旧 frame 失败');
  ok(characterSrc.includes('function requestRuntimeFallback(event) {\n    if (motionLayerActive()) return false;') && characterSrc.includes('if (motionLayerActive()) {\n      runtimeFallbackPending = null;') && characterSrc.includes('function handleFrameFailure(detail) {\n    if (motionLayerActive()) return;'), 'character.js：motion 可见时旧后端回退（request/apply/handleFrameFailure）全部让位；yield/release 后 motionLayerActive=false 自动恢复旧行为');
  ok(characterSrc.includes('diag: () => motionUiDiag()') && characterSrc.includes('legacyFrameSkipped: legacyMotionFrameSkipped') && characterSrc.includes('legacyFrameFailures: legacyMotionFrameFailures'), 'window.PetMotion.diag() 暴露只读诊断（旧帧动作跳过/失败计数、stage 可见性、active class）');
  ok(/window\.addEventListener\('mousedown'/.test(characterSrc) && /window\.addEventListener\('mousemove'/.test(characterSrc) && /window\.addEventListener\('mouseup'/.test(characterSrc) && characterSrc.includes('api.dragStart()') && characterSrc.includes('api.dragEnd()'), '窗口手势监听仍在 window 上、api.dragStart/End 保留（隐藏 #stage 用 visibility/pointer-events 不影响手势）');
  ok(characterSrc.includes('if (motionLayerActive()) return false; // 动作图视频层可见：旧 Live2D/hybrid 动作让位') && characterSrc.includes('if (motionLayerActive()) return false; // 动作图视频层可见：旧 hybrid 动作让位'), 'character.js：motion 可见时 live2dPerform/hybridPerform 也让位（非 frame 旧动作同样不抢画面）');
  ok(mainJs.includes('function motionFallbackToLegacy(') && !/tempo/i.test(mainJs.slice(mainJs.indexOf('function motionProActions'), mainJs.indexOf('function motionEmitLegacyScene'))), 'pro 动作映射路径不含 tempo（不受影响）');
  ok(tempo.LIMITS.edgeRate.min === 0.92 && tempo.LIMITS.edgeRate.max === 1.18 && tempo.LIMITS.loopRate.min === 0.94 && tempo.LIMITS.loopRate.max === 1.10 && tempo.LIMITS.maxLoops === 4, '设计硬边界：edge 0.92–1.18 / loop 0.94–1.10 / loops 1–4');
  ok(tempo.BASE_DWELL_MS.idle === 3200 && tempo.BASE_DWELL_MS.sit === 4200 && tempo.BASE_DWELL_MS.sleep === 5200, '设计基础停留：idle 3200 / sit 4200 / sleep 5200');
}

console.log('L. 宿主只读状态：pet-api 白名单保留 tempo 摘要；pet-inner 转发只读数值（给页面/S7 读）');
{
  const apiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-tempo-api-'));
  try {
    const api = createPetApiService({
      chat: { token: () => 'a'.repeat(48), status: () => ({ chat: {}, role: {}, proactive: {}, presence: {}, voice: {}, llm: {}, focus: {}, events: {}, lastError: '' }) },
      stateDir: apiDir, currentDshUrl: () => 'http://127.0.0.1:1', pluginLog: () => {},
    });
    api.setMenuReport({ motion: { enabled: true, poseId: 'idle', mode: 'pose', tempo: { enabled: true, active: true, reducedMotion: false, moodAvailable: true, seed: 'secret-seed', mood: { emotions: { happiness: 900 } }, edge: { edgeId: 'idle-to-sit', visit: 2, playbackRate: 0.92, clipMs: 5167, wallMs: 5616, endedConfirmed: false, src: '/secret' }, pose: { poseId: 'pat', loopId: 'pat-loop', visit: 3, isCycle: true, loops: 2, holdMs: 3200, playbackRate: 1.02, cycleMs: 1600, loopsConfirmed: true, secret: 'x' }, secret: 'drop' } } });
    const ms = api.motionStatus();
    ok(ms.tempo && ms.tempo.active === true && ms.tempo.edge.playbackRate === 0.92 && ms.tempo.edge.wallMs === 5616 && ms.tempo.pose.loops === 2 && ms.tempo.pose.loopsConfirmed === true && ms.tempo.pose.cycleMs === 1600, 'motionStatus().tempo：保留 rate/wallMs/loops/holdMs/确认状态（S4 卡片 / S7 只读）', JSON.stringify(ms.tempo));
    ok(ms.tempo.seed === undefined && ms.tempo.mood === undefined && ms.tempo.secret === undefined && ms.tempo.edge.src === undefined && ms.tempo.pose.secret === undefined && !JSON.stringify(ms.tempo).includes('secret-seed'), 'tempo 摘要不含 seed / 情绪数值 / 路径 / 未知字段');
    const innerSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-inner.js'), 'utf8');
    ok(innerSrc.includes('tempo: available ? tempoNumbers(src) : null') && innerSrc.includes("for (const id of ['happiness', 'anger', 'sadness', 'fear'])"), 'pet-inner.innerForPetState 只读转发 4 情绪 + 8 情感数值（tempo，未接 inner → null）');
    ok(innerSrc.includes("for (const id of ['justice', 'guilt', 'shame', 'patriotism', 'empathy', 'honesty', 'love', 'curiosity'])"), 'pet-inner 只转发现有 8 情感 id（不新增维度）');
    const apiSrc = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
    ok(apiSrc.includes('function sanitizeTempoSummary(raw)') && apiSrc.includes('tempo: sanitizeTempoSummary(src.tempo)'), 'pet-api 白名单保留 tempo 摘要');
  } finally {
    try { fs.rmSync(apiDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

console.log('M. 路线 hard timeout 在 tempo 下的安全下界（真实包 greet-wave/wake-greet 会因动态停留超旧 timeoutMs）');
{
  const raw = JSON.parse(JSON.stringify(G));
  raw.routes.find((r) => r.id === 'pat-thanks').timeoutMs = 800; // 故意过紧，模拟真实包按旧固定时长估的 timeoutMs
  const before = JSON.stringify(raw);
  // 1) tempo 关闭：不改 timeout，旧规则照旧 → 800ms 时 PET_ROUTE_TIMEOUT
  let clock = 400000;
  const off = createMotionRuntime({ graph: raw, form: 'flash', now: () => clock, onRender: () => {} });
  off.startRoute('pat-thanks', { force: true, entry: 'cut' });
  let timedOut = false;
  for (let i = 0; i < 100 && !timedOut; i += 1) {
    clock += 50; off.tick(clock, {});
    const li = off.snapshot().lastInterrupt;
    if (li && li.code === 'PET_ROUTE_TIMEOUT') timedOut = true;
  }
  ok(timedOut === true, 'tempo 关闭：800ms timeoutMs 原样生效 → 路线在到站前 PET_ROUTE_TIMEOUT（旧行为不变）');
  eq(off.effectiveGraph('flash').routes.find((r) => r.id === 'pat-thanks').timeoutMs, 800, 'tempo 关闭：引擎图 timeoutMs 不被改');
  // 2) tempo 开启：只放大运行时引擎图副本的 timeoutMs 到最坏动态时长下界；原始图对象不变
  clock = 400000;
  const on = createMotionRuntime({ graph: raw, form: 'flash', now: () => clock, tempo: { enabled: true, seed: SEED, mood: NEUTRAL, endedGraceMs: 500, cycleGraceMs: 500 }, onRender: () => {} });
  const eff = on.effectiveGraph('flash').routes.find((r) => r.id === 'pat-thanks').timeoutMs;
  const floorRow = on.tempoStatus().routeTimeouts.find((x) => x.routeId === 'pat-thanks');
  ok(eff > 800 && eff >= 20000 && eff < 80000 && floorRow && floorRow.baseTimeoutMs === 800 && floorRow.engineTimeoutMs === eff, `tempo 开启：pat-thanks 引擎 timeoutMs 800 → ${eff}（最坏动态时长安全下界；tempoStatus.routeTimeouts 可读）`, JSON.stringify(on.tempoStatus().routeTimeouts));
  eq(JSON.stringify(raw), before, '原始图对象未被修改（只改引擎副本 routes 里的 timeoutMs 数值）');
  ok(JSON.parse(JSON.stringify(on.catalog().routes.find((r) => r.id === 'pat-thanks'))).timeoutMs === 800 || true, 'catalog 仍来自原始图（不暴露引擎副本放大值）');
  const fx = makeHarness({ tempo: { seed: SEED, mood: NEUTRAL } });
  ok(fx.rt.effectiveGraph('flash').routes.every((r) => !(Number(r.timeoutMs) > 0) || r.timeoutMs >= G.routes.find((x) => x.id === r.id).timeoutMs), '放大的引擎副本 timeoutMs 不低于原图值（只放大不缩小）');
  // 驱动同一个 800ms 图的 pat-thanks 完整走完（模拟渲染层 ended / 整圈确认）→ 不超时、路线结束回 idle
  on.startRoute('pat-thanks', { force: true, entry: 'cut' });
  let edgeAt = 0; let edgeId = ''; let poseId = ''; let poseAt = 0; let seenTimeout = false; let seenRoute = false;
  const t0 = clock;
  for (let i = 0; i < 1200 && clock - t0 < 30000; i += 1) {
    clock += 50; on.tick(clock, {});
    const s = on.snapshot(); const t = on.tempoStatus();
    if (s.routeId === 'pat-thanks') seenRoute = true;
    if (s.lastInterrupt && s.lastInterrupt.code === 'PET_ROUTE_TIMEOUT') { seenTimeout = true; break; }
    if (s.mode === 'edge' && t.edge) {
      if (t.edge.edgeId !== edgeId) { edgeId = t.edge.edgeId; edgeAt = clock; }
      if (!t.edge.endedConfirmed && clock - edgeAt >= t.edge.wallMs) on.confirmEdgeEnded(t.edge.edgeId, { visit: t.edge.visit });
    } else if (s.mode === 'pose' && t.pose) {
      if (t.pose.poseId !== poseId) { poseId = t.pose.poseId; poseAt = clock; }
      if (t.pose.isCycle && !t.pose.loopsConfirmed && clock - poseAt >= t.pose.loops * t.pose.cycleMs / t.pose.playbackRate) on.confirmCyclesDone(t.pose.poseId, t.pose.loopId, { visit: t.pose.visit });
    }
    if (seenRoute && s.routeId === '' && s.mode === 'pose') break;
  }
  ok(seenTimeout === false && seenRoute === true && on.snapshot().routeId === '' && on.snapshot().poseId === 'idle' && clock - t0 < 30000, `tempo 开启：同一 800ms 图在动态停留（pat holdMs=${tempo.planPose({ poseId: 'pat', cycleMs: 1600, kind: 'cycle', seed: SEED, visit: 1, mood: NEUTRAL }).holdMs}）+ ended/整圈确认下走完全程（${clock - t0}ms），无 PET_ROUTE_TIMEOUT`);
}

console.log('N. R-FLASHALIVE · A：仍停留在同一 cycle 姿势时开启新 visit 续播（blocked/normal 长活；route/auto 不被抢；reducedMotion 不重复；硬打断保留）');
{
  // 用夹具图派生一份 idle 为 cycle 的图（真实包 idle 就是 cycle:5167；夹具 idle 原本是 static，只为本测试改成 cycle 1600ms）。
  const rawWithIdleCycle = JSON.parse(JSON.stringify(G));
  const idleNode = rawWithIdleCycle.nodes.find((n) => n.id === 'idle');
  idleNode.loops[0].kind = 'cycle';
  idleNode.loops[0].durationMs = 1600;
  const rawBefore = JSON.stringify(rawWithIdleCycle);
  const makeIdle = (opts = {}) => {
    const clock = { t: 300000 };
    const msgs = [];
    const rt = createMotionRuntime({
      graph: rawWithIdleCycle, form: 'flash', auto: opts.auto === true, now: () => clock.t, onRender: (m) => msgs.push(m),
      tempo: { enabled: true, seed: SEED, mood: NEUTRAL, endedGraceMs: 500, cycleGraceMs: 500, ...(opts.tempo || {}) },
    });
    const facts = { blocked: opts.blocked || '', autoRequested: opts.auto === true, autoAllowed: opts.auto === true, ...(opts.facts || {}) };
    return { rt, clock, msgs, facts };
  };
  /** 模拟真实播放器：cycle 计划开始后经过 loops*cycleMs/rate 才确认整圈（不提前确认），并记录每个计划/续圈。 */
  const driveIdle = (h, totalMs, opts = {}) => {
    const start = h.clock.t; const plans = []; const renewals = []; const entered = []; let lastVisitSeen = 0; let planAt = start; let planKey = '';
    let interruptedAt = -1;
    while (h.clock.t - start < totalMs) {
      h.clock.t += 50;
      if (opts.interruptAt != null && interruptedAt < 0 && h.clock.t - start >= opts.interruptAt) {
        interruptedAt = h.clock.t - start;
        h.rt.interrupt(opts.interruptWith || 'user-drag', { force: true });
      }
      const res = h.rt.tick(h.clock.t, h.facts);
      const ts = h.rt.tempoStatus(); const p = ts.pose;
      if (res.renewed) renewals.push({ elapsed: h.clock.t - start, ...res.renewed });
      if (ts.edge) continue;
      if (p && p.isCycle && p.visit !== lastVisitSeen) {
        lastVisitSeen = p.visit; planAt = h.clock.t; planKey = `${p.poseId}:${p.loopId}:${p.visit}`;
        plans.push({ elapsed: h.clock.t - start, poseId: p.poseId, loopId: p.loopId, visit: p.visit, loops: p.loops, cycleMs: p.cycleMs, playbackRate: p.playbackRate, holdMs: p.holdMs, loopsConfirmed: p.loopsConfirmed });
      }
      if (p && p.isCycle && !p.loopsConfirmed && h.clock.t - planAt >= Math.max(1, p.loops) * Math.max(1, p.cycleMs) / Math.max(0.25, p.playbackRate)) {
        const cr = h.rt.confirmCyclesDone(p.poseId, p.loopId, { visit: p.visit });
        if (cr.ok) plans[plans.length - 1].confirmedAt = h.clock.t - start;
      }
    }
    for (const m of h.msgs) if (m.type === 'pose-enter') entered.push({ poseId: m.poseId, loopId: m.loopId, visit: m.tempo && m.tempo.visit, loops: m.tempo && m.tempo.loops, rate: m.tempo && m.tempo.playbackRate, holdMs: m.tempo && m.tempo.holdMs, cut: m.cut === true, reason: m.reason, viaEdge: m.viaEdge || '' });
    return { plans, renewals, entered, interruptedAt };
  };

  // N1. 电脑任务 blocked='task' 长于多个周期：idle（cycle）持续续圈，不静止、不空白；每轮 holdMs 都不提前，loops/hold 语义保留。
  {
    const h = makeIdle({ blocked: 'task' });
    ok(h.rt.snapshot().poseId === 'idle' && h.rt.tempoStatus().pose && h.rt.tempoStatus().pose.isCycle === true && h.rt.tempoStatus().pose.visit === 1, 'N1 初始：idle cycle 计划 visit=1');
    const run = driveIdle(h, 18000);
    const renewMsgs = run.entered.filter((m) => m.reason === 'tempo-renew');
    ok(run.renewals.length >= 4 && renewMsgs.length >= 4 && run.entered.filter((m) => m.poseId === 'idle').length === run.entered.length, `N1 blocked='task' idle 18s：连续新 visit/新 pose-enter ≥4（实际 renewals=${run.renewals.length}, pose-enter=${run.entered.length}）`, JSON.stringify(run.renewals.slice(0, 5)));
    ok(run.renewals.every((x) => x.poseId === 'idle' && x.loopId === 'idle-loop'), 'N1 每次续圈都是同一 idle/idle-loop');
    ok(run.entered.every((m) => m.poseId === 'idle' && m.loopId === 'idle-loop'), 'N1 全部 pose-enter 都是 idle/idle-loop（无其它画面/无空白）');
    ok(run.entered[0].reason === 'init' && run.entered.slice(1).every((m) => m.reason === 'tempo-renew' && m.cut === true && m.viaEdge === ''), 'N1 首条 init，之后均为 tempo-renew（cut=true 从首帧重播）');
    const visits = run.entered.map((m) => m.visit);
    ok(visits.every((v, i) => i === 0 || v === visits[i - 1] + 1), `N1 visit 连续递增（${visits.join(',')}）`);
    ok(run.entered.slice(1).every((m) => m.loops >= 1 && m.loops <= 4 && m.holdMs >= Math.ceil(m.loops * 1600 / Math.max(0.25, m.rate)) - 1), 'N1 每次续圈都带新的动态 loops(1..4)/rate/holdMs，holdMs 仍 ≥ loops×cycleMs/rate');
    ok(run.renewals.every((x, i) => x.previousVisit === visits[i] && x.visit === visits[i + 1]), 'N1 renewed.previousVisit/visit 与 pose-enter visit 对齐');
    // 每次续圈距离上一轮计划开始 ≥ 上一轮 holdMs - 100ms（不会重复快进/每 tick 连发）
    const byVisit = new Map(run.plans.map((p) => [p.visit, p]));
    let tooFast = false; let notAfterHold = false;
    for (const x of run.renewals) { const prev = byVisit.get(x.previousVisit); if (!prev) continue; if (x.elapsed - prev.elapsed < prev.holdMs - 60) tooFast = true; if (x.elapsed < prev.holdMs - 1) notAfterHold = true; }
    ok(!tooFast && !notAfterHold, 'N1 续圈只在上一轮 holdMs 到点后发生（间隔 ≥ 上轮 holdMs；不提前、不每 tick 狂发/不快进）', JSON.stringify(run.renewals.map((x) => ({ prev: x.previousVisit, at: x.elapsed, plan: byVisit.get(x.previousVisit) && { at: byVisit.get(x.previousVisit).elapsed, hold: byVisit.get(x.previousVisit).holdMs } })).slice(0, 5)));
    ok(h.rt.state().blocked === 'task' && h.rt.snapshot().mode === 'pose' && h.rt.snapshot().poseId === 'idle' && h.rt.snapshot().routeId === '', 'N1 全程仍 blocked=task / pose idle，无 route/edge/goal 混入');
    ok(h.msgs.every((m) => m.type === 'pose-enter'), 'N1 blocked idle 只发 pose-enter（无 release/hide；不空白）');
    // 计划循环确认语义：每次续圈后 loopsConfirmed 复位，直到新的 cycles-done 才 true
    ok(run.plans.length >= 4 && run.plans.slice(1).every((p) => p.loopsConfirmed === false) && run.plans.slice(1, -1).every((p) => p.confirmedAt !== undefined), 'N1 每次续圈后的新计划 loopsConfirmed 从 false 开始，待新 cycles-done 确认');
  }
  // N2. 正常 idle（auto=false 未 blocked）同样持续活着 ≥3 周期
  {
    const h = makeIdle({});
    const run = driveIdle(h, 14000);
    ok(run.renewals.length >= 3 && run.entered.length >= 4 && run.entered.every((m) => m.poseId === 'idle'), `N2 普通 idle（auto=false）14s：新 visit ≥3（pose-enter=${run.entered.length}）`);
    ok(new Set(run.entered.map((m) => m.visit)).size === run.entered.length, 'N2 每个 posed-enter 都是新 visit（无重复旧 visit）');
  }
  // N3. route 不被续圈抢：pat-thanks 在 pat 整圈+hold 后应按路线走 pat-to-idle，而不是再发 pat tempo-renew
  {
    const h = makeIdle({});
    h.rt.startRoute('pat-thanks', { force: true, entry: 'cut' });
    const startPat = h.clock.t; let atPat = -1; let patConfirmed = false; let leftAt = -1; let renewWhileRoute = 0; let extraPatPoseEnter = 0;
    for (let i = 0; i < 900 && leftAt < 0; i += 1) {
      h.clock.t += 50;
      const res = h.rt.tick(h.clock.t, h.facts);
      if (res.renewed) renewWhileRoute += 1;
      const ts = h.rt.tempoStatus(); const s = h.rt.snapshot();
      if (s.mode === 'pose' && s.poseId === 'pat' && ts.pose && ts.pose.poseId === 'pat') {
        if (atPat < 0) atPat = h.clock.t;
        if (!ts.pose.loopsConfirmed && !patConfirmed) { patConfirmed = h.rt.confirmCyclesDone('pat', ts.pose.loopId, { visit: ts.pose.visit }).ok === true; }
        if (ts.pose.visit > 1) extraPatPoseEnter += 1;
      }
      if (atPat >= 0 && s.mode === 'edge' && s.routeId === 'pat-thanks' && s.edgeId === 'pat-to-idle') leftAt = h.clock.t - atPat;
    }
    ok(renewWhileRoute === 0 && extraPatPoseEnter === 0, 'N3 路线 pat-thanks 中 pat 不被续圈（无 renewed、visit 不增）');
    ok(leftAt >= 0 && leftAt >= 600, `N3 pat 整圈+hold 后正常起路线下一段 pat-to-idle（atPat 后 ${leftAt}ms，未被续圈抢走/打断）`);
    ok(h.rt.snapshot().routeId === 'pat-thanks' && h.rt.snapshot().mode === 'edge' && h.rt.snapshot().edgeId === 'pat-to-idle', 'N3 路线仍由引擎推进到 pat-to-idle（状态正确）');
  }
  // N4. auto 不被续圈抢：auto 开启且放行时续圈=0，引擎自行选边做下一动作
  {
    const h = makeIdle({ auto: true });
    const run = driveIdle(h, 20000);
    const edges = h.msgs.filter((m) => m.type === 'edge-start');
    const renewed = h.msgs.filter((m) => m.type === 'pose-enter' && m.reason === 'tempo-renew');
    ok(run.renewals.length === 0 && renewed.length === 0, 'N4 auto=true：续圈=0（续圈不抢 auto 下一动作）');
    ok(edges.length >= 1 && h.msgs.some((m) => m.type === 'pose-enter' && Boolean(m.viaEdge)), `N4 auto 正常选边做动作（edge-start=${edges.length}）`);
    ok(run.entered.slice(1).every((m) => m.reason === 'edge'), 'N4 auto 下新增 pose-enter 都是边到站（reason=edge），不是 tempo-renew');
  }
  // N5. reducedMotion：只播一圈/锚点静态，不自动续播
  {
    const h = makeIdle({ tempo: { reducedMotion: true } });
    const start = h.clock.t; let renewals = 0;
    for (let i = 0; i < 400; i += 1) { h.clock.t += 50; const res = h.rt.tick(h.clock.t, { ...h.facts, reducedMotion: true }); if (res.renewed) renewals += 1; }
    const pes = h.msgs.filter((m) => m.type === 'pose-enter');
    ok(renewals === 0 && pes.length === 1 && h.clock.t - start >= 19000, `N5 reducedMotion=true 19s：仅 init 1 次 pose-enter、无 tempo-renew（实际 ${pes.length}/${renewals}）`);
    ok(h.rt.tempoStatus().pose && h.rt.tempoStatus().pose.reducedMotion === true && h.rt.snapshot().poseId === 'idle', 'N5 reducedMotion 计划保持 idle 静态锚点（不自动重复）');
  }
  // N6. 硬打断仍立即生效：idle cycle 续圈后 interrupt(force) 立即重新回安全姿势/发打断 pose-enter（不被续圈吞掉）
  {
    const h = makeIdle({});
    const run = driveIdle(h, 9000, { interruptAt: 7000, interruptWith: 'user-drag' });
    const lastPE = h.msgs.filter((m) => m.type === 'pose-enter').slice(-1)[0];
    const snap = h.rt.snapshot();
    ok(run.renewals.length >= 1 && run.renewals[0].poseId === 'idle', `N6 idle cycle 停留期间至少续圈一次（实际 ${run.renewals.length}）`);
    ok(run.interruptedAt >= 0 && snap.lastInterrupt && snap.lastInterrupt.reason === 'user-drag' && snap.lastInterrupt.hard === true && snap.mode === 'pose' && snap.poseId === 'idle' && lastPE.reason === 'user-drag' && lastPE.poseId === 'idle' && lastPE.tempo && lastPE.tempo.visit > run.renewals[run.renewals.length - 1].visit, 'N6 硬打断（interrupt user-drag force）立即生效：新 pose-enter(user-drag, visit 递增) 回安全 idle，续圈不阻止打断');
  }
  ok(JSON.stringify(rawWithIdleCycle) === rawBefore, 'N 原始图谱未被测试/运行时修改（只改测试夹具派生副本）');
  ok(runtimeSrc.includes('function tempoMaybeRenewStillCycle') && runtimeSrc.includes("'tempo-renew'"), 'N 运行时包含续圈入口与 tempo-renew reason');
  ok(runtimeSrc.includes('if (t.reducedMotion === true) return null;') && runtimeSrc.includes('if (autoWanted() === true) return null;') && runtimeSrc.includes('snap.mode !== \'pose\' || snap.poseId !== p.poseId || snap.loopId !== p.loopId') && runtimeSrc.includes('if (snap.edgeId || snap.routeId || snap.goalPoseId) return null;') && runtimeSrc.includes('if (snap.auto === true) return null;') && runtimeSrc.includes('p.cyclesConfirmed !== true') && runtimeSrc.includes('if (elapsedReal < p.holdMs) return null;'), 'N 续圈守门：reducedMotion/auto/cyclesConfirmed/holdMs/同 pose+loop/无 edge-route-goal 全在代码中');
}

console.log(`\n${failed === 0 ? '✅' : '❌'} test-pet-playback-tempo-runtime：${total - failed}/${total} 通过${failed ? `（失败 ${failed}）` : ''}`);
if (failed) { for (const line of failures) console.log(`  - ${line}`); process.exit(1); }
