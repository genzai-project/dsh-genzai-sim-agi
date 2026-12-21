#!/usr/bin/env node
// @domain mobile,voice-pet
/**
 * P72-S7-tempo：手机本地动作图 + 安卓悬浮层的动态时长（同一套 S2 纯逻辑）。
 * 覆盖：
 *  A. S2 纯逻辑在手机生成物上可用：rate 0.92/≈1/1.18 边界、cycle loops 1–4 / loopRate / holdMs、static holdMs、reducedMotion。
 *  B. pet-tempo 控制器 + 真实 motion-graph 引擎：静态 holdMs 门、边 wallMs 门（rate<1 不按 clipMs 早切、rate>1 只在 wallMs+ended 后提前）、
 *     ended/整圈确认（错 visit 拒绝）、cycle 保底 holdMs/整圈确认、reducedMotion 无需确认、visit 计数。
 *  C. pet-player 假 DOM：play() 前设 playbackRate（0.92/1/1.18）、边只认 ended、cycle 逐圈重播/播满停末帧并报 cycles-done 一次、
 *     static loop/1×、reducedMotion 静态锚点、无 tempo 旧行为不变。
 *  D. 只读数值心情：src/mobile/pet-sync.buildPetSnapshot 只转 4+8 数字（无文本/未知字段，缺省 null）；pet-cache 独立小库只存数字；
 *     chooseTempoMood（在线信最新/离线读缓存/无则 null）；不写 inner-state/记忆。
 *  E. 真实生成物同步：overlay assets --check 通过、VENDORED 含新文件、overlay.js 仍只 import 3 个模块、overlay 带 tempo 接线。
 *
 * 运行：node scripts/test-pet-mobile-tempo.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  planEdge, planPose, jitterFor, LIMITS, readMood, moodAvailable,
} from '../plugins/dsh-genzai-sim-agi/mobile/playback-tempo.js';
import {
  createTempoSeed, createTempoClock, chooseTempoMood, createPetTempoController, createTempoEngineBridge,
} from '../plugins/dsh-genzai-sim-agi/mobile/pet-tempo.js';
import { sanitizeTempoMood, tempoMoodFromSnapshot, createPetMoodCache } from '../plugins/dsh-genzai-sim-agi/mobile/pet-cache.js';
import { buildPetSnapshot } from '../src/mobile/pet-sync.js';
import { createMotionEngine, validateGraph } from '../plugins/dsh-genzai-sim-agi/mobile/motion-graph.js';
import { createPetPlayer } from '../plugins/dsh-genzai-sim-agi/mobile/pet-player.js';
import { checkOverlayAssets, OVERLAY_VENDOR_FILES } from './build-android-overlay-assets.mjs';
import { createFakeIndexedDB } from './lib/fake-idb.mjs';

let passed = 0;
let failed = 0;
function ok(cond, label, extra = '') {
  if (cond) passed += 1;
  else { failed += 1; console.error(`✗ ${label}${extra ? `：${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
const has = (text, needle, label) => ok(String(text).includes(needle), label, `缺 ${needle}`);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const readMobile = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');
const readAsset = (name) => fs.readFileSync(path.join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'overlay', name), 'utf8');
const DEFAULT_MOOD = { emotions: { happiness: 300, anger: 300, sadness: 300, fear: 300 }, feelings: { justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love: 0, curiosity: 0 } };

// ── 最小 DOM / FakeVideo（pet-player 用）────────────────────────────────────────
class FakeClassList {
  constructor(node) { this.node = node; }
  _set() { return new Set(String(this.node.className || '').split(/\s+/).filter(Boolean)); }
  _save(set) { this.node.className = [...set].join(' '); }
  add(name) { const s = this._set(); s.add(String(name)); this._save(s); }
  remove(name) { const s = this._set(); s.delete(String(name)); this._save(s); }
  contains(name) { return this._set().has(String(name)); }
  toggle(name, force) {
    const s = this._set(); const on = force === undefined ? !s.has(String(name)) : force === true;
    if (on) s.add(String(name)); else s.delete(String(name)); this._save(s); return on;
  }
}
class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = []; this.attrs = {}; this.listeners = {};
    this.className = ''; this.classList = new FakeClassList(this);
    this._text = ''; this.hidden = false; this._parent = null;
  }
  get firstChild() { return this.children[0] || null; }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
  setAttribute(name, value) { this.attrs[String(name)] = String(value); if (name === 'id') this.id = String(value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; }
  removeAttribute(name) { delete this.attrs[String(name)]; }
  append(...nodes) { for (const n of nodes) { if (n == null) continue; this.children.push(n); if (n instanceof FakeNode) n._parent = this; } }
  removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); return n; }
  remove() { if (this._parent) this._parent.removeChild(this); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatch(type) { for (const fn of [...(this.listeners[type] || [])]) fn({ type, target: this }); }
  click() { this.dispatch('click'); }
  focus() {}
  querySelector() { return null; }
  querySelectorAll() { return []; }
}
class FakeVideo extends FakeNode {
  constructor() {
    super('video');
    this.playbackRate = 1; this.defaultPlaybackRate = 1; this.currentTime = 0; this.duration = 0;
    this.paused = true; this.loop = false; this.src = ''; this.error = null; this.playLog = [];
  }
  play() { this.paused = false; this.playLog.push({ rate: this.playbackRate, loop: this.loop, at: this.currentTime }); return Promise.resolve(); }
  pause() { this.paused = true; }
  load() {}
}
function makeDoc() {
  const doc = {
    createElement: (tag) => (String(tag).toLowerCase() === 'video' ? new FakeVideo() : new FakeNode(tag)),
    getElementById: () => null,
  };
  return doc;
}
function makePlayer() {
  const doc = makeDoc();
  globalThis.document = doc;
  const host = new FakeNode('div');
  const events = [];
  const player = createPetPlayer({
    host,
    loader: { load: async () => ({ ok: true, bytes: new Uint8Array([1, 2, 3]), fromCache: true }) },
    createObjectURL: () => 'blob:test', revokeObjectURL: () => {},
    onTempoEvent: (evt) => events.push(evt),
  });
  player.setManifests({ motion: motionManifest() });
  const video = host.children.find((n) => n.tagName === 'VIDEO');
  const image = host.children.find((n) => n.tagName === 'IMG');
  return { host, player, video, image, events };
}
function motionManifest() {
  return {
    form: 'flash', version: '1', graphRev: 'r1',
    graph: {
      nodes: [
        { id: 'idle', defaultLoop: 'idle-loop', loops: [{ id: 'idle-loop', kind: 'static', durationMs: 1000 }] },
        { id: 'pat', defaultLoop: 'pat-loop', loops: [{ id: 'pat-loop', kind: 'cycle', durationMs: 500 }] },
      ],
      edges: [],
    },
    entries: [
      { id: 'edge-idle-to-pat', role: 'edge', kind: 'video', edgeId: 'idle-to-pat', mime: 'video/webm' },
      { id: 'loop-pat-loop', role: 'loop', kind: 'video', loopId: 'pat-loop', mime: 'video/webm' },
      { id: 'loop-idle-loop', role: 'loop', kind: 'video', loopId: 'idle-loop', mime: 'video/webm' },
      { id: 'anchor-idle', role: 'anchor', kind: 'image', poseId: 'idle', mime: 'image/png' },
      { id: 'anchor-pat', role: 'anchor', kind: 'image', poseId: 'pat', mime: 'image/png' },
    ],
  };
}
const sleep = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 最小真实动作图（motion-graph 引擎）────────────────────────────────────────
function tempoGraph(safetyPose = 'idle') {
  return {
    id: 'tempo-test', rev: 'r1', form: 'flash', schema: 1, safetyPose,
    selection: { autoAfterMs: 100, avoidRepeat: false },
    nodes: [
      { id: 'idle', label: '待着', anchor: { src: 'anchor-idle' }, defaultLoop: 'idle-loop', loops: [{ id: 'idle-loop', kind: 'static', durationMs: 1000, src: 'loop-idle-loop' }] },
      { id: 'pat', label: '摸摸', anchor: { src: 'anchor-pat' }, defaultLoop: 'pat-loop', loops: [{ id: 'pat-loop', kind: 'cycle', durationMs: 500, src: 'loop-pat-loop' }] },
    ],
    edges: [
      { id: 'idle-to-pat', from: 'idle', to: 'pat', durationMs: 1000, src: 'edge-idle-to-pat', weight: 1, cooldownMs: 0 },
      { id: 'pat-to-idle', from: 'pat', to: 'idle', durationMs: 800, src: 'edge-pat-to-idle', weight: 1, cooldownMs: 0 },
    ],
    routes: [{
      id: 'pat-thanks', label: '摸摸', tags: ['touch'], timeoutMs: 30000, repeat: 1,
      steps: [
        { kind: 'pose', pose: 'pat', loop: 'pat-loop', loops: 1, holdMs: 0 },
        { kind: 'edge', edge: 'pat-to-idle' },
        { kind: 'pose', pose: 'idle', loop: 'idle-loop', loops: 1, holdMs: 0 },
      ],
    }],
  };
}
function makeCtrlEnv({ seed = 'tempo-test', auto = true, reduced = false, mood = null, safety = 'idle', state = {} } = {}) {
  const graph = tempoGraph(safety);
  const check = validateGraph(graph);
  if (!check.ok) throw new Error(`tempoGraph invalid: ${JSON.stringify(check.errors?.slice(0, 2))}`);
  const real = { t: 100_000 };
  const clock = createTempoClock(0);
  let reducedState = reduced === true;
  let moodState = mood;
  const engine = createMotionEngine({ graph, form: 'flash', auto, now: () => clock.peek(), rng: () => 0.5 });
  const visits = state.visits || { edge: {}, pose: {} };
  const controller = createPetTempoController({
    engine, graph, clock, seed, visits,
    getMood: () => moodState, getReducedMotion: () => reducedState, now: () => real.t,
  });
  const bridge = createTempoEngineBridge(controller);
  return { graph, real, clock, engine, controller, bridge, visits, setReduced: (v) => { reducedState = v === true; }, setMood: (v) => { moodState = v; } };
}

try {
  // ══════════════════════════════════════════════════════════════════════
  // A. S2 纯逻辑（手机生成物）
  ok(LIMITS.edgeRate.min === 0.92 && LIMITS.edgeRate.max === 1.18, 'S2 纯逻辑：边 rate 界限 [0.92,1.18]');
  ok(LIMITS.loopRate.min === 0.94 && LIMITS.loopRate.max === 1.10, 'S2 纯逻辑：loopRate 界限 [0.94,1.10]');
  ok(LIMITS.maxLoops === 4, 'S2 纯逻辑：loops 上限 4');
  const eDefault = planEdge({ clipMs: 5167, edgeId: 'idle-to-pat', seed: 'default', visit: 1, mood: null, reducedMotion: false });
  eq(eDefault.clipMs, 5167, 'planEdge 保留 clipMs');
  ok(eDefault.playbackRate >= 0.92 && eDefault.playbackRate <= 1.18, '默认心情：边 rate 在范围内');
  eq(eDefault.wallMs, Math.round(5167 / eDefault.playbackRate), '边 wallMs = round(clipMs / rate)');
  eq(eDefault.mustPlayEntireClip, true, '边必须整段播完');
  eq(eDefault.completesOn, 'video-ended', '边以 video-ended 完成');
  // mood 两个极端 + jitter 搜索：能覆盖 0.92 慢 / 约 1.0 / 1.18 快（S2 原逻辑 clamp）。
  const slowMood = { ...DEFAULT_MOOD, emotions: { happiness: 0, anger: 0, sadness: 1000, fear: 0 } };
  const fastMood = { ...DEFAULT_MOOD, emotions: { happiness: 1000, anger: 1000, sadness: 0, fear: 1000 } };
  const rates = [];
  for (const seed of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']) {
    for (const mood of [slowMood, fastMood]) rates.push(planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed, visit: 1, mood }).playbackRate);
  }
  ok(rates.includes(0.92), 'planEdge 可达 0.92 慢速（钳制下界）');
  ok(rates.includes(1.18), 'planEdge 可达 1.18 快速（钳制上界）');
  let nearOne = null;
  for (let i = 0; i < 200 && !nearOne; i += 1) {
    const p = planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed: 'near1', visit: i + 1, mood: null });
    if (Math.abs(p.playbackRate - 1) <= 0.002) nearOne = p;
  }
  ok(Boolean(nearOne), 'planEdge 可达 ≈1.0 的中性速率');
  const eSlow = planEdge({ clipMs: 5167, edgeId: 'idle-to-pat', seed: 'a', visit: 1, mood: slowMood });
  ok(eSlow.playbackRate < 1 && eSlow.wallMs > eSlow.clipMs, '慢速（<1）：wallMs 大于 clipMs（不能按 clipMs 提前切走）');
  const eFast = planEdge({ clipMs: 5167, edgeId: 'idle-to-pat', seed: 'a', visit: 1, mood: fastMood });
  ok(eFast.playbackRate > 1 && eFast.wallMs < eFast.clipMs, '快速（>1）：wallMs 小于 clipMs');
  // cycle / static / reduced
  const pCycle = planPose({ poseId: 'pat', cycleMs: 500, kind: 'cycle', baseLoops: 2, seed: 'tempo-test', visit: 1, mood: null, reducedMotion: false });
  eq(pCycle.isCycle, true, 'pat 是 cycle');
  ok(pCycle.loops >= 1 && pCycle.loops <= 4, 'cycle loops 在 1–4');
  ok(pCycle.playbackRate >= 0.94 && pCycle.playbackRate <= 1.10, 'cycle loopRate 在 [0.94,1.10]');
  ok(pCycle.holdMs >= Math.ceil((pCycle.loops * 500) / pCycle.playbackRate) - 50 && pCycle.holdMs % 50 === 0, 'cycle holdMs 覆盖整圈且 50ms 网格');
  const pStatic = planPose({ poseId: 'idle', kind: 'static', seed: 'tempo-test', visit: 1, mood: null, reducedMotion: false });
  ok(pStatic.holdMs >= 400 && pStatic.holdMs % 50 === 0, 'static holdMs ≥400 / 50ms 网格');
  eq(pStatic.loops, 0, 'static loops=0');
  eq(pStatic.playbackRate, 1, 'static rate=1');
  const rEdge = planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed: 'tempo-test', visit: 9, mood: fastMood, reducedMotion: true });
  eq(rEdge.playbackRate, 1, 'reducedMotion：边 1×');
  eq(rEdge.wallMs, 1000, 'reducedMotion：边 wallMs=clipMs');
  eq(rEdge.jitter.rate, 0, 'reducedMotion：边零 jitter');
  eq(rEdge.reducedMotion, true, 'reducedMotion 标记');
  const rCycle = planPose({ poseId: 'pat', cycleMs: 500, kind: 'cycle', baseLoops: 3, seed: 'tempo-test', visit: 9, mood: fastMood, reducedMotion: true });
  eq(rCycle.loops, 1, 'reducedMotion：cycle 只 1 圈');
  eq(rCycle.playbackRate, 1, 'reducedMotion：cycle rate 1×');
  eq(rCycle.jitter.rate, 0, 'reducedMotion：cycle 零 jitter');
  eq(rCycle.dwellMult, 1, 'reducedMotion：dwellMult=1');
  const rStatic = planPose({ poseId: 'idle', kind: 'static', seed: 'tempo-test', visit: 9, mood: fastMood, reducedMotion: true });
  eq(rStatic.holdMs, 3200, 'reducedMotion：static idle 基础停留 3200');
  eq(rStatic.jitter.dwell, 0, 'reducedMotion：static 零 jitter');
  // null mood 与默认 300/0 等价；readMood 只读
  const eNull = planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed: 'mood-eq', visit: 1, mood: null });
  const eDef = planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed: 'mood-eq', visit: 1, mood: DEFAULT_MOOD });
  eq(eNull.playbackRate, eDef.playbackRate, 'mood=null 与默认 300/0 等价');
  const inputMood = { ...DEFAULT_MOOD, extra: 'SECRET_TEXT' };
  const snapshotJSON = JSON.stringify(inputMood);
  const rm = readMood(inputMood);
  eq(JSON.stringify(inputMood), snapshotJSON, 'readMood 不改输入对象');
  ok(moodAvailable(inputMood) && !JSON.stringify(rm).includes('SECRET_TEXT'), 'readMood 只返回数值白名单');

  // ══════════════════════════════════════════════════════════════════════
  // B. 控制器 + 真实 motion-graph 引擎（wallMs / holdMs / ended / cycle / reduced）
  // B1. 静态 holdMs 门 + 慢速边：holdMs 前不自动选边；rate<1 时 clipMs 时刻不能提前到站
  {
    const seedSlow = 'tempo-test';
    // 悲伤拉满的只读数值快照 → 慢速边界（rate 钳制到 0.92）
    const env = makeCtrlEnv({ seed: seedSlow, mood: slowMood });
    const idleHold = planPose({ poseId: 'idle', kind: 'static', seed: seedSlow, visit: 1, mood: slowMood, reducedMotion: false, baseLoops: 2 }).holdMs;
    eq(env.controller.status().pose.holdMs, idleHold, '初始 idle 姿势计划 holdMs 来自 planPose');
    env.real.t += idleHold - 40;
    let res = env.bridge.tick(env.real.t);
    eq(res.held, true, 'static 停留未满 holdMs：引擎本 tick 不推进（不会提前自动选边）');
    eq(env.engine.snapshot(env.clock.peek()).mode, 'pose', '停留未满仍在 pose');
    env.real.t += 60;
    res = env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'edge', 'holdMs 满：自动选边进入 edge');
    const edgePlan = env.controller.status().edge;
    ok(Boolean(edgePlan) && edgePlan.edgeId === 'idle-to-pat', 'edge-start 建立边计划');
    const expected = planEdge({ clipMs: 1000, edgeId: 'idle-to-pat', seed: seedSlow, visit: 1, mood: slowMood, reducedMotion: false });
    eq(edgePlan.playbackRate, expected.playbackRate, '边计划 rate = planEdge(同一个 seed/visit/mood)');
    eq(edgePlan.wallMs, expected.wallMs, '边计划 wallMs = planEdge.wallMs');
    ok(edgePlan.playbackRate < 1 && edgePlan.wallMs > 1000, '慢速：wallMs>clipMs（不固定 clipMs 到站）');
    const startReal = env.real.t;
    // 到 clipMs 时刻（< wallMs）即使提前声称 ended 也不能到站
    env.real.t = startReal + 1000;
    env.controller.confirmEdgeEnded('idle-to-pat', { visit: edgePlan.visit });
    res = env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'edge', 'rate<1：真实时间只到 clipMs（< wallMs）→ 即使已确认 ended 也不提前切走');
    env.real.t = startReal + edgePlan.wallMs - 15;
    res = env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'edge', 'wallMs 前 15ms 仍在边上');
    env.real.t = startReal + edgePlan.wallMs + 15;
    res = env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'pose', 'wallMs 后且已确认 ended → 到站进入目标姿势');
    eq(env.engine.snapshot(env.clock.peek()).poseId, 'pat', '到站姿势为 pat');
    eq(env.controller.status().visits.edge['idle-to-pat'], 1, 'visit 进程计数：边第一次为 1');
    eq(env.controller.status().visits.pose.pat, 1, 'visit 进程计数：pat 第一次为 1');
  }
  // B2. 快速边：wallMs < clipMs，必须 wallMs 后且 ended 确认才到站；无 ended 要等 wallMs+grace
  {
    const seedFast = 'tempo-test';
    const env = makeCtrlEnv({ seed: seedFast, mood: fastMood });
    const hold = env.controller.status().pose.holdMs;
    env.real.t += hold + 10;
    env.bridge.tick(env.real.t);
    const edgePlan = env.controller.status().edge;
    ok(Boolean(edgePlan) && edgePlan.playbackRate > 1 && edgePlan.wallMs < 1000, '快速：wallMs<clipMs');
    const startReal = env.real.t;
    eq(env.controller.confirmEdgeEnded('idle-to-pat', { visit: edgePlan.visit + 1 }).ok, false, '错 visit 的 ended 确认被拒');
    // wallMs 前：即使已确认 ended 也停在边上
    env.real.t = startReal + Math.max(0, edgePlan.wallMs - 30);
    env.controller.confirmEdgeEnded('idle-to-pat', { visit: edgePlan.visit });
    env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'edge', '快速：wallMs 前仍不提前到站');
    env.real.t = startReal + edgePlan.wallMs + 10;
    env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'pose', '快速：wallMs 后且 ended 已确认 → 提前于 clipMs 到站');
    ok(env.real.t - startReal < 1000, '快速到站真实时长早于 clipMs');
    // 无 ended：到 wallMs+endedGrace(500) 才兜底到站
    const env2 = makeCtrlEnv({ seed: seedFast, mood: fastMood });
    env2.real.t += env2.controller.status().pose.holdMs + 10;
    env2.bridge.tick(env2.real.t);
    const ep2 = env2.controller.status().edge;
    const s2 = env2.real.t;
    env2.real.t = s2 + ep2.wallMs + 100;
    env2.bridge.tick(env2.real.t);
    eq(env2.engine.snapshot(env2.clock.peek()).mode, 'edge', 'ended 未到：wallMs+100 仍在边上（不按 clipMs 或 wallMs 早切）');
    env2.real.t = s2 + ep2.wallMs + 560;
    env2.bridge.tick(env2.real.t);
    eq(env2.engine.snapshot(env2.clock.peek()).mode, 'pose', 'ended 丢失：wallMs+endedGrace(500) 后才兜底到站');
  }
  // B3. cycle 姿势：holdMs≥整圈时长；早确认圈也保底 holdMs；无确认到 holdMs+cycleGrace 兜底
  {
    const env = makeCtrlEnv({ seed: 'tempo-test', safety: 'pat' });
    const p = planPose({ poseId: 'pat', cycleMs: 500, kind: 'cycle', baseLoops: 2, seed: 'tempo-test', visit: 1, mood: null, reducedMotion: false });
    const plan = env.controller.status().pose;
    eq(plan.isCycle, true, '初始 pat 姿势计划 isCycle=true');
    eq(plan.loops, p.loops, 'cycle loops 来自 planPose');
    eq(plan.playbackRate, p.playbackRate, 'cycle loopRate 来自 planPose');
    eq(plan.holdMs, p.holdMs, 'cycle holdMs 来自 planPose');
    ok(plan.holdMs >= Math.ceil((plan.loops * 500) / plan.playbackRate), 'cycle holdMs ≥ loops*cycleMs/rate');
    eq(env.controller.confirmCyclesDone('pat', 'pat-loop', { visit: 99 }).ok, false, '错 visit 的整圈确认被拒');
    eq(env.controller.confirmCyclesDone('idle', 'idle-loop', { visit: 1 }).ok, false, '错姿势的整圈确认被拒');
    eq(env.controller.confirmCyclesDone('pat', 'pat-loop', { visit: 1 }).ok, true, '整圈确认匹配 pose/loop/visit');
    env.real.t += plan.holdMs - 30;
    env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'pose', 'cycle 早确认整圈仍保底 holdMs（未满不离开）');
    env.real.t += 45;
    env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'edge', 'cycle holdMs 满且整圈已确认 → 允许离开（auto 选边）');
    // 无整圈确认：holdMs 后仍等 cycleGrace(500)
    const env2 = makeCtrlEnv({ seed: 'tempo-test', safety: 'pat' });
    const hold2 = env2.controller.status().pose.holdMs;
    env2.real.t += hold2 + 30;
    env2.bridge.tick(env2.real.t);
    eq(env2.engine.snapshot(env2.clock.peek()).mode, 'pose', '无整圈确认：holdMs+30 仍停在 cycle 姿势');
    env2.real.t += 520;
    env2.bridge.tick(env2.real.t);
    eq(env2.engine.snapshot(env2.clock.peek()).mode, 'edge', '无整圈确认：holdMs+cycleGrace(500) 兜底后离开');
  }
  // B4. reducedMotion：边 1×/wallMs=clipMs/无需 ended 确认；姿势基础停留
  {
    const env = makeCtrlEnv({ seed: 'tempo-test', reduced: true });
    eq(env.controller.status().pose.holdMs, 3200, 'reducedMotion：初始 idle 基础停留 3200（不抖动）');
    env.real.t += 3200 + 10;
    env.bridge.tick(env.real.t);
    const ep = env.controller.status().edge;
    ok(Boolean(ep), 'reducedMotion：hold 后进入边计划');
    eq(ep.playbackRate, 1, 'reducedMotion：边计划 rate=1');
    eq(ep.wallMs, 1000, 'reducedMotion：边计划 wallMs=clipMs=1000');
    const startReal = env.real.t;
    env.real.t = startReal + 1005;
    env.bridge.tick(env.real.t);
    eq(env.engine.snapshot(env.clock.peek()).mode, 'pose', 'reducedMotion：到 wallMs=clipMs 无需 ended 确认即到站');
  }
  // B5. 会话 seed 随机一次；visit 跨重建保留（同一 visits 对象）；不落盘
  {
    const seed1 = createTempoSeed();
    eq(typeof seed1, 'string', 'createTempoSeed 返回字符串');
    ok(seed1.length >= 8, 'seed 足够长');
    const visits = { edge: {}, pose: {} };
    const env = makeCtrlEnv({ seed: 'visit-test', state: { visits } });
    env.real.t += env.controller.status().pose.holdMs + 10;
    env.bridge.tick(env.real.t);
    const edgeStart = env.controller.status().edge;
    env.real.t += edgeStart.wallMs + 10;
    env.controller.confirmEdgeEnded('idle-to-pat', { visit: edgeStart.visit });
    env.bridge.tick(env.real.t);
    eq(visits.edge['idle-to-pat'], 1, 'visit 记录在内存对对象里');
    // 重建控制器（模拟缓存/连线恢复）仍用同一 visits 对象：同样的边下一次 visit=2
    const env2 = makeCtrlEnv({ seed: 'visit-test', auto: true, state: { visits } });
    env2.real.t += 20000; // 过 hold，进入自动选边
    env2.bridge.tick(env2.real.t);
    eq(env2.controller.status().edge.visit, 2, '重建后 visit 从进程计数继续（2）');
  }

  // ══════════════════════════════════════════════════════════════════════
  // C. pet-player 假 DOM：rate 在 play() 前、边只认 ended、cycle 整圈、static、reducedMotion、无 tempo 旧行为
  {
    const p = makePlayer();
    // 边 rate 0.92 / 1 / 1.18：play() 前已设，loop=false；只认 ended（重复 ended 不重复报）
    for (const rate of [0.92, 1, 1.18]) {
      const visit = Math.round(rate * 100);
      p.events.length = 0;
      await p.player.show({
        kind: 'motion',
        state: { mode: 'edge', edgeId: 'idle-to-pat', edgeFrom: 'idle', edgeTo: 'pat', poseId: 'idle', loopId: 'idle-loop', form: 'flash' },
        tempo: { kind: 'edge', edgeId: 'idle-to-pat', visit, clipMs: 1000, playbackRate: rate, wallMs: Math.round(1000 / rate), reducedMotion: false, expectEnded: true, mustPlayEntireClip: true, completesOn: 'video-ended' },
      });
      eq(p.video.hidden, false, `边 rate=${rate}：视频显示`);
      eq(p.video.playbackRate, rate, `边 rate=${rate}：video.playbackRate=${rate}`);
      eq(p.video.loop, false, `边 rate=${rate}：loop=false`);
      eq(p.video.playLog[p.video.playLog.length - 1].rate, rate, `边 rate=${rate}：play() 调用时 rate 已是 ${rate}`);
      eq(p.events.length, 0, `边 rate=${rate}：ended 前不报 edge-ended`);
      p.video.dispatch('ended');
      eq(p.events.length, 1, `边 rate=${rate}：自然 ended → 报一次 edge-ended`);
      eq(p.events[0].type, 'edge-ended', '事件类型 edge-ended');
      eq(p.events[0].visit, visit, 'edge-ended 带当前 visit');
      p.video.dispatch('ended');
      eq(p.events.length, 1, '重复 ended 不重复报 edge-ended');
    }
    // cycle：loops=3/loopRate=.96，逐圈重播（currentTime=0、rate 不变），第 3 圈后停末帧并只报一次 cycles-done
    p.events.length = 0;
    const playsBefore = p.video.playLog.length;
    await p.player.show({
      kind: 'motion',
      state: { mode: 'pose', poseId: 'pat', loopId: 'pat-loop', form: 'flash' },
      tempo: { kind: 'pose', poseId: 'pat', loopId: 'pat-loop', visit: 4, isCycle: true, loops: 3, playbackRate: 0.96, holdMs: 1600, cycleMs: 500, expectCycles: true, reducedMotion: false },
    });
    eq(p.video.playbackRate, 0.96, 'cycle：首次 play 前设 loopRate=0.96');
    eq(p.video.loop, false, 'cycle：video.loop=false（逐圈重播）');
    eq(p.video.playLog[p.video.playLog.length - 1].rate, 0.96, 'cycle：play() 时 rate 已是 0.96');
    eq(p.video.playLog.length, playsBefore + 1, 'cycle：首圈 play 一次');
    p.video.dispatch('ended');
    eq(p.video.currentTime, 0, 'cycle 第 1 圈结束：currentTime 归零');
    eq(p.video.playLog.length, playsBefore + 2, 'cycle 第 1 圈结束：重播一次');
    eq(p.video.playbackRate, 0.96, 'cycle 重播不改 rate');
    eq(p.video.paused, false, 'cycle 重播中未 pause');
    eq(p.events.length, 0, 'cycle 未播满不报 cycles-done');
    p.video.dispatch('ended');
    eq(p.video.playLog.length, playsBefore + 3, 'cycle 第 2 圈结束：再重播一次');
    eq(p.events.length, 0, 'cycle 播 2/3 圈仍不报');
    p.video.dispatch('ended');
    eq(p.video.playLog.length, playsBefore + 3, 'cycle 播满 3 圈：不再重播');
    eq(p.events.length, 1, 'cycle 播满：报一次 cycles-done');
    eq(p.events[0].type, 'cycles-done', '事件类型 cycles-done');
    ok(p.events[0].loops === 3 && p.events[0].loopsDone === 3, 'cycles-done 带 loops=3/loopsDone=3');
    eq(p.events[0].visit, 4, 'cycles-done 带 visit');
    eq(p.video.paused, true, 'cycle 播满停末帧（paused）');
    p.video.dispatch('ended');
    eq(p.events.length, 1, '播满后重复 ended 不重复报 cycles-done');
    // static：loop=true / rate=1；ended 不报 cycles
    p.events.length = 0;
    await p.player.show({
      kind: 'motion',
      state: { mode: 'pose', poseId: 'idle', loopId: 'idle-loop', form: 'flash' },
      tempo: { kind: 'pose', poseId: 'idle', loopId: 'idle-loop', visit: 5, isCycle: false, loops: 0, playbackRate: 1, holdMs: 3200, cycleMs: 0, expectCycles: false, reducedMotion: false },
    }, { reducedMotion: false });
    eq(p.video.loop, true, 'static 姿势：loop=true');
    eq(p.video.playbackRate, 1, 'static 姿势：rate=1');
    p.video.dispatch('ended');
    eq(p.events.length, 0, 'static 不报 cycles-done/edge-ended');
    // reducedMotion：跳过视频，只显示锚点静态图；无 tempo 旧行为：loop=true/rate1
    p.events.length = 0;
    await p.player.show({
      kind: 'motion',
      state: { mode: 'edge', edgeId: 'idle-to-pat', edgeFrom: 'idle', edgeTo: 'pat', poseId: 'idle', loopId: 'idle-loop', form: 'flash' },
      tempo: { kind: 'edge', edgeId: 'idle-to-pat', visit: 8, clipMs: 1000, playbackRate: 1, wallMs: 1000, reducedMotion: true, expectEnded: false, mustPlayEntireClip: true, completesOn: 'video-ended' },
    }, { reducedMotion: true });
    eq(p.video.hidden, true, 'reducedMotion：不播视频（video hidden）');
    eq(p.image.hidden, false, 'reducedMotion：显示静态锚点图');
    eq(p.events.length, 0, 'reducedMotion：不产生 video tempo 确认事件');
    p.events.length = 0;
    await p.player.show({ kind: 'motion', state: { mode: 'pose', poseId: 'pat', loopId: 'pat-loop', form: 'flash' } }, { reducedMotion: false });
    eq(p.video.hidden, false, '无 tempo（电脑在线镜像/旧调用）：仍播视频');
    eq(p.video.loop, true, '无 tempo：旧行为 loop=true');
    eq(p.video.playbackRate, 1, '无 tempo：旧行为 rate=1');
    p.video.dispatch('ended');
    eq(p.events.length, 0, '无 tempo：不产生 cycles-done/edge-ended');
    p.player.release();
  }

  // ══════════════════════════════════════════════════════════════════════
  // D. 只读数值心情
  {
    const rawStatus = {
      online: true, responsive: true, report: { form: 'flash', action: 'idle', motion: null },
      state: {}, inner: {
        available: true, mood: 'happy', labels: { happiness: '高' },
        tempo: { emotions: { happiness: 720, anger: 120, sadness: 80, fear: 40 }, feelings: { justice: 2, guilt: -3, shame: 1, patriotism: 0, empathy: 4, honesty: 5, love: 6, curiosity: 7 }, note: 'PRIVATE_NOTE' },
      },
      assets: { available: false }, life: {}, curiosity: {}, computer: {}, commands: {},
    };
    const snap = buildPetSnapshot(rawStatus);
    ok(snap.inner && snap.inner.tempo && typeof snap.inner.tempo === 'object', 'buildPetSnapshot 保留 inner.tempo 数值');
    eq(snap.inner.tempo.emotions.happiness, 720, 'tempo.emotions.happiness 数值');
    eq(snap.inner.tempo.feelings.love, 6, 'tempo.feelings.love 数值');
    ok(!JSON.stringify(snap.inner.tempo).includes('PRIVATE_NOTE') && !JSON.stringify(snap.inner.tempo).includes('note'), 'tempo 不转发文本/未知字段');
    ok(Object.keys(snap.inner.tempo.emotions).length === 4 && Object.keys(snap.inner.tempo.feelings).length === 8, 'tempo 只有 4 情绪 + 8 情感数值');
    const old = buildPetSnapshot({ ...rawStatus, inner: { available: true, mood: 'happy', labels: {} } });
    eq(old.inner.tempo, null, '旧宿主/没有 inner.tempo → null（默认 300/0）');
    const unavailable = buildPetSnapshot({ ...rawStatus, inner: { available: false, tempo: rawStatus.inner.tempo } });
    eq(unavailable.inner.tempo, null, 'inner.available=false → tempo null');
    // 坏值/部分值逐项默认
    const partial = sanitizeTempoMood({ emotions: { happiness: 'bad', anger: 9999 }, feelings: { love: 99, guilt: -99 }, labels: { x: 'text' } });
    ok(Boolean(partial), '部分有效数值可读出');
    eq(partial.emotions.happiness, 300, '坏情绪值回默认 300');
    eq(partial.emotions.anger, 1000, '情绪值 clamp 到 1000');
    eq(partial.feelings.love, 10, '情感值 clamp 到 10');
    eq(partial.feelings.guilt, -10, '情感值 clamp 到 -10');
    eq(sanitizeTempoMood({ labels: { happiness: '高' }, text: 'x' }), null, '只有文本/标签 → null');
    eq(sanitizeTempoMood(null), null, 'null → null');
    // pet.status 快照形状提取（含 petState.inner.tempo / 直接 inner）
    const mood = tempoMoodFromSnapshot({ inner: { tempo: rawStatus.inner.tempo }, text: 'SECRET' });
    ok(Boolean(mood) && mood.emotions.happiness === 720, 'tempoMoodFromSnapshot 读 inner.tempo');
    ok(!JSON.stringify(mood).includes('SECRET') && !JSON.stringify(mood).includes('PRIVATE_NOTE'), '提取结果不含文本');
    eq(tempoMoodFromSnapshot({ inner: {} }), null, '快照没有 tempo → null');
    // chooseTempoMood：在线信最新（缺失即 null）；离线读缓存；无缓存 null
    eq(chooseTempoMood({ connection: 'online', hasSnapshot: true, statusMood: mood, cachedMood: null }).emotions.happiness, 720, '在线：用最新 status 数值');
    eq(chooseTempoMood({ connection: 'online', hasSnapshot: true, statusMood: null, cachedMood: mood }), null, '在线最新 status 没 tempo → null（不拿旧缓存冒充最新）');
    eq(chooseTempoMood({ connection: 'offline', hasSnapshot: false, statusMood: null, cachedMood: mood }).feelings.love, 6, '离线：读最近缓存数值');
    eq(chooseTempoMood({ connection: 'offline', hasSnapshot: true, statusMood: mood, cachedMood: null }).emotions.happiness, 720, '离线但有本页最后 status：退内存数值');
    eq(chooseTempoMood({ connection: 'offline', hasSnapshot: false, statusMood: null, cachedMood: null }), null, '离线无缓存 → null（默认 300/0）');
    // 独立小库：只存 4+8 数字；不存文本；坏记录忽略；无 IndexedDB 内存回退
    const rows = new Map();
    const spy = {
      kind: 'spy',
      async get(key) { return rows.get(key) || null; },
      async put(row) { rows.set(row.key, row); return true; },
      async delete(key) { rows.delete(key); return true; },
    };
    const store = createPetMoodCache({ backend: spy });
    eq(store.backendKind(), 'spy', 'mood cache 使用注入 backend');
    const saved = await store.save({ ...mood, text: 'PRIVATE' });
    eq(saved, true, 'save 返回 true');
    const stored = rows.get('tempo');
    ok(stored && stored.key === 'tempo' && stored.tempo, '只存 key=tempo 一条记录');
    ok(!JSON.stringify(stored).includes('PRIVATE') && !JSON.stringify(stored).includes('高'), '缓存记录不含文本/标签');
    ok(Object.keys(stored.tempo.emotions).length === 4 && Object.keys(stored.tempo.feelings).length === 8, '缓存记录只有 4+8 个数字');
    const loaded = await store.load();
    eq(loaded.emotions.sadness, 80, 'load 往返保留数值');
    loaded.emotions.sadness = 999;
    eq((await store.load()).emotions.sadness, 80, 'load 返回副本（改返回值不污染存储）');
    rows.set('tempo', { key: 'tempo', tempo: { text: 'bad' } });
    eq(await store.load(), null, '坏缓存记录 → null');
    rows.delete('tempo');
    eq(await store.load(), null, '无缓存 → null');
    eq(await store.save({ labels: { happiness: 'only text' } }), false, 'save 非数值心情 → false');
    const mem = createPetMoodCache({ indexedDB: null });
    eq(mem.backendKind(), 'memory', '无 IndexedDB 时回退内存');
    eq(await mem.save(DEFAULT_MOOD), true, '内存后端可保存');
    eq((await mem.load()).feelings.curiosity, 0, '内存后端可读取');
    // 真实 IndexedDB 后端（假 IDB 实现）：独立小库可保存/读取；只写 4+8 数字。
    const fakeIdb = createFakeIndexedDB();
    const idbStore = createPetMoodCache({ indexedDB: fakeIdb.indexedDB, dbName: 'genzai-mobile-pet-mood-test' });
    eq(idbStore.backendKind(), 'indexeddb', 'IndexedDB 可用时选独立小库后端');
    eq(await idbStore.save(mood), true, 'IndexedDB 后端 save 成功');
    const idbLoaded = await idbStore.load();
    ok(Boolean(idbLoaded) && idbLoaded.emotions.happiness === 720 && idbLoaded.feelings.love === 6, 'IndexedDB 后端 load 往返数值');
    eq(await idbStore.clear(), true, 'IndexedDB 后端 clear 成功');
    eq(await idbStore.load(), null, 'IndexedDB 清空后无缓存 → null');
  }

  // ══════════════════════════════════════════════════════════════════════
  // E. 静态契约：只读/不落盘/不写 inner-state；overlay 资产同步与接线
  {
    const petTempoSrc = readMobile('pet-tempo.js');
    const playerSrc = readMobile('pet-player.js');
    const cacheSrc = readMobile('pet-cache.js');
    const characterPetSrc = readMobile('pages/character-pet.js');
    const overlayCoreSrc = readAsset('overlay-core.js');
    const overlaySrc = readAsset('overlay.js');
    ok(!/set-emotion|set-feeling|setEmotion|setFeeling|inner-state\.json|home_inner_state/.test(petTempoSrc + playerSrc + cacheSrc), 'tempo/player/cache 不写 inner-state/情绪（只读）');
    ok(!/localStorage|sessionStorage/.test(petTempoSrc + playerSrc + cacheSrc), 'tempo/player/cache 不用同步本地存储落盘');
    ok(!/Math\.random\(/.test(petTempoSrc.replace(/Math\.random\(\)[^;]*;/, '')), 'pet-tempo 计划计算不使用 Math.random（仅会话 seed 回退一次）');
    has(characterPetSrc, 'createPetTempoController', 'character-pet 接入 tempo 控制器');
    has(characterPetSrc, 'applyStatusMood(res.snapshot)', 'character-pet 每次 status 更新只读心情');
    has(characterPetSrc, 'moodStore.save(mood)', 'character-pet 只存数值心情缓存');
    has(characterPetSrc, 'player.show(', 'character-pet 仍通过 player.show 播放');
    has(characterPetSrc, '...(tempo ? { tempo } : {})', 'character-pet 传给 player 的 tempo 计划');
    ok(/tempoFor\(state\)/.test(characterPetSrc), 'character-pet 把 tempoFor(state) 附在本地动作图请求');
    has(playerSrc, 'edgeTempo.playbackRate', 'player 在 play 前应用边计划 rate');
    has(playerSrc, 'cycleTempo.loops', 'player 支持 cycle loops');
    has(playerSrc, "type: 'cycles-done'", 'player 上报 cycles-done');
    has(playerSrc, "type: 'edge-ended'", 'player 上报 edge-ended');
    has(playerSrc, "video.addEventListener('ended'", 'player 自然 ended 触发到站确认/整圈');
    has(overlayCoreSrc, 'createPetTempoController', 'overlay-core（生成源）创建 tempo 控制器');
    has(overlayCoreSrc, 'tempoSeed', 'overlay-core 接受会话 seed');
    has(overlaySrc, 'overlayTempoSeed', 'overlay.js 每会话内存 seed 一次');
    has(overlaySrc, 'overlayTempoVisits', 'overlay.js visit 进程序号');
    has(overlaySrc, 'tempoSeed: overlayTempoSeed, tempoVisits: overlayTempoVisits', 'overlay 把 seed/visits 传给 planOverlayMode');
    has(overlaySrc, 'onTempoEvent', 'overlay basePlayer 接 tempo 确认事件');
    has(overlaySrc, 'tempoFor(state)', 'overlay 本地动作图请求附 tempo 计划');
    has(overlaySrc, '{ kind: \'motion\', state, ...(tempo ? { tempo } : {})', 'overlay show 请求带 tempo');
    ok(OVERLAY_VENDOR_FILES.includes('playback-tempo.js') && OVERLAY_VENDOR_FILES.includes('pet-tempo.js'), 'overlay 打包清单含 playback-tempo.js/pet-tempo.js');
    const overlayCheck = checkOverlayAssets();
    ok(Array.isArray(overlayCheck) && overlayCheck.length === 0, 'overlay assets --check：手写+打包副本与 mobile/ 源一致', JSON.stringify(overlayCheck));
    const vendored = readAsset('VENDORED.md');
    has(vendored, 'playback-tempo.js', 'VENDORED.md 记录 playback-tempo.js');
    has(vendored, 'pet-tempo.js', 'VENDORED.md 记录 pet-tempo.js');
    const kt = fs.readFileSync(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ai', 'genzai', 'mobile', 'PetOverlayService.kt'), 'utf8');
    ok(kt.includes('"playback-tempo.js" to "text/javascript"') && kt.includes('"pet-tempo.js" to "text/javascript"'), '悬浮本地白名单放行两个新 ESM 模块（Kotlin 仅白名单两行，待 S8 重打 APK）');
    // 中文注释里的 "pet-tempo" 等无副作用；ensure overlay-core 只 import pet-motion + overlay 只 import 3 模块（旧 gate 兼容）
    const overlayImports = [...overlaySrc.matchAll(/^\s*import\s+(?:[^'"]*?)\s*from\s*'([^']+)'/gm)].map((m) => m[1]);
    eq(JSON.stringify(overlayImports), JSON.stringify(['./pet-asset-loader.js', './pet-player.js', './overlay-core.js']), 'overlay.js 仍只 import 3 个本地模块');
  }
} catch (error) {
  failed += 1;
  console.error('✗ 测试异常：', error && error.stack ? error.stack : error);
}

if (failed > 0) { console.error(`\ntest-pet-mobile-tempo：${failed} 项失败，${passed} 项通过`); process.exit(1); }
console.log(`✓ test-pet-mobile-tempo（${passed} 断言）`);
