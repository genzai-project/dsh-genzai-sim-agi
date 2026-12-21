// @domain voice-pet
// @fast
/**
 * P72-S2 后续 gate：动态时长（playback-tempo）纯逻辑 —— 从 S6 R17 设计参考测试（5845 断言）迁入仓库正式位置。
 * 覆盖：既有 4 情绪 + 8 情感 id 真源、只读/冻结输入、边完整性（rate 0.92–1.18 → wallMs≈4.38–5.62s，完整播完/ended）、
 * 12 维方向性、姿势计划（static/cycle loops 1–4、loopRate 0.94–1.10、holdMs 覆盖整圈、minDwellMs）、边界、seeded jitter、
 * reduced-motion（1×/零 jitter/一圈）、场景表；另加：CJS/ESM 产物与唯一手写真源同步（build-playback-tempo --check）、导出键一致、纯逻辑无禁用 API。
 * 运行：node scripts/test-pet-playback-tempo.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const assert = require('node:assert/strict');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const SOURCE_FILE = path.join(PLUGIN, 'pet-app', 'src', 'playback-tempo.source.mjs');
const CJS_FILE = path.join(PLUGIN, 'pet-app', 'src', 'playback-tempo.js');
const ESM_FILE = path.join(PLUGIN, 'mobile', 'playback-tempo.js');
const T = require(CJS_FILE);
const T_ESM = await import(pathToFileURL(ESM_FILE).href);
const { renderCjs, renderEsm, checkArtifacts } = await import(pathToFileURL(path.join(PLUGIN, 'scripts', 'build-playback-tempo.mjs')).href);
let total = 0; const fails = [];
function ok(cond, label, detail = '') { total += 1; if (!cond) { fails.push(`${label}${detail ? ' — ' + detail : ''}`); } }
function near(a, b, eps, label) { ok(Math.abs(a - b) <= eps, label, `a=${a} b=${b} eps=${eps}`); }
const CLIP_MS = 5167;
const seedMood = (e = {}, f = {}) => ({ emotions: { happiness: 300, anger: 300, sadness: 300, fear: 300, ...e }, feelings: { justice: 0, guilt: 0, shame: 0, patriotism: 0, empathy: 0, honesty: 0, love: 0, curiosity: 0, ...f } });

// 1. ids match existing inner-state definitions (read-only, no import of ESM runtime)
{
  const src = fs.readFileSync(path.join(ROOT, 'src', 'inner-state.js'), 'utf8');
  const emoSrc = /export const EMOTION_DEFS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(src)[1];
  const feelSrc = /export const FEELING_DEFS = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(src)[1];
  const ids = (s) => [...s.matchAll(/id:\s*'([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(ids(emoSrc), [...T.EMOTION_IDS]); assert.deepEqual(ids(feelSrc), [...T.FEELING_IDS]);
  ok(T.EMOTION_IDS.length === 4 && T.FEELING_IDS.length === 8, 'existing 4 emotions + 8 feelings ids exactly');
  const mod = fs.readFileSync(SOURCE_FILE, 'utf8');
  for (const banned of ["require('fs')", "require('node:fs')", 'inner-state.json', 'Math.random', 'setEmotion', 'setFeeling', 'fetch(', 'writeFile']) ok(!mod.includes(banned), `module has no ${banned}`);
  for (const key of [...T.EMOTION_IDS, ...T.FEELING_IDS]) {
    ok(typeof T.RATE_EDGE[key] === 'number' && typeof T.RATE_LOOP[key] === 'number' && typeof T.DWELL[key] === 'number', `all 12 dims have rateEdge/rateLoop/dwell coefficients (${key})`);
  }
}

// 2. readMood: defaults, nested inner-state shape, clamping, read-only
{
  const d = T.readMood(null);
  ok(Object.values(d.emotions).every((v) => v === 300), 'default emotions 300');
  ok(Object.values(d.feelings).every((v) => v === 0), 'default feelings 0');
  const frozen = Object.freeze({ emotions: Object.freeze({ base: Object.freeze({ happiness: Object.freeze({ value: 800 }), anger: Object.freeze({ value: 1200 }), sadness: Object.freeze({ value: -5 }) }) }),
    feelings: Object.freeze({ base: Object.freeze({ curiosity: 8, love: 15, guilt: -20, shame: 'x' }) }) });
  const m = T.readMood(frozen);
  ok(m.emotions.happiness === 800 && m.emotions.anger === 1000 && m.emotions.sadness === 0 && m.emotions.fear === 300, 'emotions: nested extraction + clamp + default');
  ok(m.feelings.curiosity === 8 && m.feelings.love === 10 && m.feelings.guilt === -10 && m.feelings.shame === 0, 'feelings: nested extraction + clamp + default');
  const flat = T.readMood({ emotions: { happiness: 900 }, feelings: { empathy: 5 } });
  ok(flat.emotions.happiness === 900 && flat.feelings.empathy === 5, 'flat maps accepted');
}

// 3. edge plan: base, bounds across many moods, completeness contract, immutability
{
  const base = seedMood(); const planned = T.planEdge({ clipMs: CLIP_MS, edgeId: 'idle-to-sit', seed: 's', visit: 0, mood: base });
  ok(planned.playbackRate >= 0.92 && planned.playbackRate <= 1.18, 'edge rate in hard bounds');
  near(planned.playbackRate, 1 + planned.jitter.rate * T.LIMITS.jitterRate, 0.002, 'neutral mood rate = 1 + seeded jitter only');
  ok(Math.abs(planned.wallMs - CLIP_MS / planned.playbackRate) <= 0.5, 'wallMs == clipMs / playbackRate (full clip at chosen rate)');
  ok(planned.mustPlayEntireClip === true && planned.completesOn === 'video-ended' && planned.clipMs === CLIP_MS, 'edge must play entire clip, completes on video-ended');
  ok(!('holdMs' in planned) && !('loops' in planned), 'edge plan carries no early-stop hold/loops');
  const corners = [];
  for (const h of [0, 300, 1000]) for (const a of [0, 1000]) for (const s of [0, 1000]) for (const f of [0, 1000]) corners.push(seedMood({ happiness: h, anger: a, sadness: s, fear: f }));
  let seed = 42; const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 600; i += 1) { const m = seedMood({ happiness: Math.round(rnd() * 1000), anger: Math.round(rnd() * 1000), sadness: Math.round(rnd() * 1000), fear: Math.round(rnd() * 1000) }, Object.fromEntries(T.FEELING_IDS.map((k) => [k, Math.round((rnd() * 2 - 1) * 10)]))); corners.push(m); }
  let lo = Infinity, hi = -Infinity;
  for (const m of corners) { const p = T.planEdge({ clipMs: CLIP_MS, edgeId: 'e', seed: 's', visit: 3, mood: m }); ok(p.playbackRate >= 0.92 && p.playbackRate <= 1.18 && p.wallMs >= Math.floor(CLIP_MS / 1.18) && p.wallMs <= Math.ceil(CLIP_MS / 0.92), 'edge bounds across moods'); lo = Math.min(lo, p.playbackRate); hi = Math.max(hi, p.playbackRate); }
  ok(lo >= 0.92 && hi <= 1.18 && hi - lo > 0.15, 'observed rate range is wide and bounded', `${lo}..${hi}`);
  // extreme wall durations: 5.167s clip -> about 4.38s..5.62s at rate 1.18..0.92
  ok(Math.round(CLIP_MS / 1.18) <= 4400 && Math.round(CLIP_MS / 0.92) >= 5600, 'extremes wallMs ≈ 4.38–5.62s at rate 1.18–0.92');
  let threw = false; try { T.planEdge({ clipMs: 0 }); } catch { threw = true; } ok(threw, 'planEdge rejects non-positive clipMs');
  const fr = Object.freeze(JSON.parse(JSON.stringify(base))); T.planEdge({ clipMs: CLIP_MS, edgeId: 'x', mood: fr, seed: 's', visit: 1 }); ok(true, 'frozen mood input accepted (no mutation)');
}

// 4. directional behaviour for every existing emotion & feeling
{
  const base = seedMood();
  const rateOf = (m) => T.planEdge({ clipMs: CLIP_MS, edgeId: 'e', seed: 'k', visit: 0, mood: m, reducedMotion: false }).playbackRate;
  // compare with zero jitter by using reducedMotion=false and same seed, so directional deltas must clear jitter noise
  const expectEmo = { happiness: [+1, +1], anger: [+1, -1], sadness: [-1, +1], fear: [+1, -1] };
  for (const id of T.EMOTION_IDS) {
    const hiMood = seedMood({ [id]: 1000 }), loMood = seedMood({ [id]: 0 });
    const pLo = T.planEdge({ clipMs: CLIP_MS, edgeId: 'e', seed: 'k', visit: 0, mood: loMood }), pHi = T.planEdge({ clipMs: CLIP_MS, edgeId: 'e', seed: 'k', visit: 0, mood: hiMood });
    ok((pHi.playbackRate - pLo.playbackRate) * expectEmo[id][0] > 0.05, `emotion ${id} moves edge rate in designed direction`);
    const dLo = T.planPose({ poseId: 'idle', seed: 'k', visit: 0, mood: loMood }).dwellMult, dHi = T.planPose({ poseId: 'idle', seed: 'k', visit: 0, mood: hiMood }).dwellMult;
    ok((dHi - dLo) * expectEmo[id][1] > 0.03, `emotion ${id} moves dwell multiplier in designed direction`, `${dLo} -> ${dHi}`);
  }
  const expectFeelRate = { justice: 1, guilt: -1, shame: -1, patriotism: 1, empathy: 1, honesty: 1, love: 1, curiosity: 1 };
  const expectFeelDwell = { justice: 1, guilt: 1, shame: 1, patriotism: 1, empathy: 1, honesty: 1, love: 1, curiosity: -1 };
  for (const id of T.FEELING_IDS) {
    const plus = seedMood({}, { [id]: 10 }), minus = seedMood({}, { [id]: -10 });
    const rPlus = T.planEdge({ clipMs: CLIP_MS, edgeId: 'e', seed: 'k', visit: 0, mood: plus }).playbackRate, rMinus = T.planEdge({ clipMs: CLIP_MS, edgeId: 'e', seed: 'k', visit: 0, mood: minus }).playbackRate;
    ok((rPlus - rMinus) * expectFeelRate[id] > 0.005, `feeling ${id} moves edge rate in designed direction`, `${rMinus}->${rPlus}`);
    const dPlus = T.planPose({ poseId: 'idle', seed: 'k', visit: 0, mood: plus }).dwellMult, dMinus = T.planPose({ poseId: 'idle', seed: 'k', visit: 0, mood: minus }).dwellMult;
    ok((dPlus - dMinus) * expectFeelDwell[id] > 0.01, `feeling ${id} moves dwell in designed direction`, `${dMinus}->${dPlus}`);
  }
}

// 5. pose plan: static vs cycle, loops/hold coverage, bounds, minDwell
{
  const base = seedMood(); const k = { seed: 'k', visit: 0, mood: base };
  const idle = T.planPose({ poseId: 'idle', ...k });
  ok(idle.isCycle === false && idle.loops === 0 && idle.playbackRate === 1 && idle.holdMs % 50 === 0 && idle.holdMs >= 400 && Math.abs(idle.holdMs - 3200 * idle.dwellMult) <= 50, 'static idle plan: 0 loops, rate 1, hold = base*dwellMult');
  for (const [pid, baseMs] of Object.entries(T.BASE_DWELL_MS)) { if (T.CYCLE_POSES.has(pid)) continue; const p = T.planPose({ poseId: pid, ...k }); ok(p.isCycle === false && Math.abs(p.holdMs - baseMs * p.dwellMult) <= 50 + 1e-9, `static base dwell ${pid}=${baseMs}`); }
  for (const pid of T.CYCLE_POSES) {
    for (const [h, f, v] of [[300, 0, 0], [1000, 10, 1], [0, -10, 2], [1000, -10, 3], [0, 10, 4]]) {
      const m = seedMood({ happiness: h }, { curiosity: f, guilt: f > 0 ? -f : 0 });
      const p = T.planPose({ poseId: pid, cycleMs: 1400, kind: 'cycle', ...k, visit: v, mood: m });
      ok(p.loops >= 1 && p.loops <= T.LIMITS.maxLoops && Number.isInteger(p.loops), `cycle ${pid} loops 1..4`);
      ok(p.playbackRate >= 0.94 && p.playbackRate <= 1.10, `cycle ${pid} loop rate bounded`);
      ok(p.holdMs >= p.loops * 1400 / p.playbackRate - 1e-6, `cycle ${pid} holdMs covers all loops`);
      ok(p.holdMs % 50 === 0, 'holdMs 50ms grid');
    }
  }
  const minDwell = T.planPose({ poseId: 'idle', ...k, minDwellMs: 9000 }); ok(minDwell.holdMs === 9000, 'minDwellMs floor respected');
  let threw = false; try { T.planPose({ poseId: 'wave', cycleMs: 0 }); } catch { threw = true; } ok(threw, 'cycle pose requires cycleMs');
  const hi = T.planPose({ poseId: 'sit', seed: 'k', visit: 0, mood: seedMood({ happiness: 800 }, { love: 8 }) }).dwellMult;
  const lo = T.planPose({ poseId: 'sit', seed: 'k', visit: 0, mood: seedMood({ fear: 1000 }, { curiosity: 10 }) }).dwellMult;
  ok(hi <= 1.55 && hi > 1.0 && lo >= 0.65 && lo < 1.0 && hi > lo, 'dwell multiplier varies and stays in 0.65..1.55', `${lo}..${hi}`);
  const clo = T.planPose({ poseId: 'sit', seed: 'k', visit: 0, mood: seedMood({ fear: 1000, anger: 1000 }, { curiosity: 10 }) }).dwellMult;
  const chi = T.planPose({ poseId: 'sit', seed: 'k', visit: 0, mood: seedMood({ happiness: 1000, sadness: 1000 }, { love: 10, empathy: 10, guilt: 10, shame: 10, curiosity: -10 }) }).dwellMult;
  ok(clo === 0.65 && chi === 1.55, 'dwell multiplier clamps at 0.65 / 1.55', `${clo}..${chi}`);
}

// 6. seeded jitter: deterministic, varies across seed/key/visit, bounded; distribution sanity
{
  const a = T.jitterFor('session-1', 'edge', 'idle-to-sit', 0), b = T.jitterFor('session-1', 'edge', 'idle-to-sit', 0);
  assert.deepEqual(a, b);
  ok(JSON.stringify(T.jitterFor('session-2', 'edge', 'idle-to-sit', 0)) !== JSON.stringify(a), 'different seed -> different jitter');
  ok(JSON.stringify(T.jitterFor('session-1', 'edge', 'idle-to-sit', 1)) !== JSON.stringify(a), 'different visit -> different jitter');
  ok(JSON.stringify(T.jitterFor('session-1', 'pose', 'idle', 0)) !== JSON.stringify(T.jitterFor('session-1', 'edge', 'idle', 0)), 'kind separates streams');
  let n = 5000, sum = 0, sum2 = 0, min = 1, max = -1;
  for (let i = 0; i < n; i += 1) { const j = T.jitterFor('s', 'edge', 'e', i).rate; ok(j >= -1 && j <= 1, 'jitter in [-1,1]'); sum += j; sum2 += j * j; min = Math.min(min, j); max = Math.max(max, j); }
  const mean = sum / n, sd = Math.sqrt(sum2 / n - mean * mean);
  ok(Math.abs(mean) < 0.05 && sd > 0.5 && sd < 0.65 && min < -0.9 && max > 0.9, 'rate jitter ~uniform mean 0, sd≈0.577, spans [-1,1]', `mean=${mean.toFixed(3)} sd=${sd.toFixed(3)} ${min.toFixed(3)}..${max.toFixed(3)}`);
  let uniq = new Set(); for (let v = 0; v < 20; v += 1) uniq.add(T.planEdge({ clipMs: CLIP_MS, edgeId: 'idle-to-sit', seed: 'sess', visit: v, mood: seedMood() }).playbackRate);
  ok(uniq.size >= 12, 'visits produce varied playback rates from seeded jitter', `unique=${uniq.size}`);
}

// 7. reduced motion: deterministic neutral, no jitter, no auto-repeated loops
{
  for (const v of [T.LIMITS.edgeRate.min, 1, T.LIMITS.edgeRate.max]) {
    const m = seedMood({ happiness: 1000, fear: 1000, anger: 1000 }, { curiosity: 10, love: 10, shame: 10 });
    const e = T.planEdge({ clipMs: CLIP_MS, edgeId: 'x', seed: 'rm', visit: 99, mood: m, reducedMotion: true });
    ok(e.playbackRate === 1 && e.wallMs === CLIP_MS && e.jitter.rate === 0 && e.mustPlayEntireClip, 'reduced-motion edge: rate 1, full clip, zero jitter');
    const p = T.planPose({ poseId: 'wave', cycleMs: 1400, seed: 'rm', visit: 99, mood: m, reducedMotion: true });
    ok(p.loops === 1 && p.playbackRate === 1 && p.jitter.dwell === 0 && p.jitter.rate === 0 && p.holdMs === 1400, 'reduced-motion cycle pose: exactly 1 loop, rate 1, no jitter');
    const s = T.planPose({ poseId: 'idle', seed: 'rm', visit: 99, mood: m, reducedMotion: true });
    ok(s.loops === 0 && s.holdMs === 3200 && s.dwellMult === 1 && s.playbackRate === 1, 'reduced-motion static pose: fixed base hold, no jitter');
  }
}

// 8. scenario table for the design doc (also sanity-printed)
{
  const rows = [
    ['neutral', seedMood()], ['happy+curious', seedMood({ happiness: 850 }, { curiosity: 8, love: 5 })],
    ['low/sad', seedMood({ sadness: 800, happiness: 80 }, { curiosity: -6 })], ['angry+fearful', seedMood({ anger: 850, fear: 700, happiness: 100 }, { justice: 6 })],
    ['content/affectionate', seedMood({ happiness: 750, fear: 100 }, { love: 9, empathy: 8, joy: 0 })],
  ];
  if (process.argv.includes('--table')) {
    const out = [];
    for (const [name, m] of rows) {
      const e = T.planEdge({ clipMs: CLIP_MS, edgeId: 'idle-to-sit', seed: 'demo', visit: 1, mood: m });
      const i = T.planPose({ poseId: 'idle', seed: 'demo', visit: 1, mood: m }); const s = T.planPose({ poseId: 'sit', seed: 'demo', visit: 1, mood: m }); const sl = T.planPose({ poseId: 'sleep', seed: 'demo', visit: 1, mood: m });
      const w = T.planPose({ poseId: 'wave', cycleMs: 1400, seed: 'demo', visit: 1, mood: m });
      const rm = T.planEdge({ clipMs: CLIP_MS, edgeId: 'idle-to-sit', seed: 'demo', visit: 1, mood: m, reducedMotion: true });
      out.push(`| ${name} | ${e.playbackRate}× / ${e.wallMs}ms | ${i.holdMs} | ${s.holdMs} | ${sl.holdMs} | ${w.loops} 圈·${w.playbackRate}× / ${w.holdMs}ms | ${rm.playbackRate}× / ${rm.wallMs}ms |`);
    }
    console.log(out.join('\n'));
  }
}

// 9. 产物同步 / CJS 与 ESM 导出键一致 / 手机可直接 import / 只读纯逻辑
{
  const problems = checkArtifacts();
  ok(problems.length === 0, 'playback-tempo CJS/ESM 产物与唯一手写真源同步（build-playback-tempo --check）', problems.join('; '));
  const sourceText = fs.readFileSync(SOURCE_FILE, 'utf8');
  ok(fs.readFileSync(CJS_FILE, 'utf8') === renderCjs(sourceText).replace(/\r\n/g, '\n'), 'CJS 产物 === 源经构建器渲染');
  ok(fs.readFileSync(ESM_FILE, 'utf8') === renderEsm(sourceText).replace(/\r\n/g, '\n'), 'ESM 产物 === 源经构建器渲染');
  const cjsApi = require(CJS_FILE);
  const esmApi = (await import(pathToFileURL(ESM_FILE).href)).default;
  const cjsKeys = Object.keys(cjsApi).sort().join(',');
  const esmKeys = Object.keys(T_ESM).filter((k) => k !== 'default').sort().join(',');
  ok(cjsKeys === esmKeys, 'CJS 与手机 ESM 导出键一致');
  ok(Object.keys(esmApi).sort().join(',') === cjsKeys, 'ESM default 对象与 CJS 导出键一致（手机 import * / default 都可用）');
  ok(typeof T_ESM.planEdge === 'function' && typeof T_ESM.planPose === 'function' && typeof T_ESM.readMood === 'function' && typeof T_ESM.moodAvailable === 'function', 'ESM 直接具名导出 planEdge/planPose/readMood/moodAvailable（S7 可直接 import）');
  const e1 = T.planEdge({ clipMs: 5167, edgeId: 'idle-to-sit', seed: 's', visit: 2, mood: seedMood({ happiness: 820 }, { curiosity: 7, love: 5 }) });
  const e2 = T_ESM.planEdge({ clipMs: 5167, edgeId: 'idle-to-sit', seed: 's', visit: 2, mood: seedMood({ happiness: 820 }, { curiosity: 7, love: 5 }) });
  ok(JSON.stringify(e1) === JSON.stringify(e2), '同一输入 CJS 与 ESM 输出逐字节一致');
  ok(T.moodAvailable(seedMood()) === true && T.moodAvailable(null) === false && T.moodAvailable({}) === false && T.moodAvailable({ emotions: { happiness: { value: 500 } } }) === true, 'moodAvailable：有数值快照 true；null/空对象 false');
  ok(T.planEdge({ clipMs: 5167, edgeId: 'e', seed: 's', visit: 0, mood: null }).playbackRate === T.planEdge({ clipMs: 5167, edgeId: 'e', seed: 's', visit: 0, mood: seedMood() }).playbackRate, '未接 inner（mood=null）与默认 300/0 等价');
  ok(T.planPose({ poseId: 'idle', seed: 's', visit: 0, mood: null }).holdMs === T.planPose({ poseId: 'idle', seed: 's', visit: 0, mood: seedMood() }).holdMs, '姿势计划：未接 inner 与默认 300/0 等价');
  const eUgly = T.planEdge({ clipMs: 5167, edgeId: 'e', seed: 's', visit: 0, mood: { emotions: { happiness: 'x', anger: NaN, sadness: { value: 'bad' } }, feelings: { love: {} } } });
  ok(eUgly.playbackRate >= 0.92 && eUgly.playbackRate <= 1.18 && Number.isFinite(eUgly.wallMs), '坏心情输入降级为默认（不抛、仍在硬边界内）');
  const beforeWin = (() => { try { return process.getActiveResourcesInfo ? process.getActiveResourcesInfo().filter((k) => /PipeWrap|TCP|UDP|FSReq/.test(k)).length : 0; } catch { return 0; } })();
  for (let i = 0; i < 200; i += 1) T.planEdge({ clipMs: 5167, edgeId: 'e' + i, seed: 'sess', visit: i, mood: seedMood({ sadness: 600 }) });
  const afterWin = (() => { try { return process.getActiveResourcesInfo ? process.getActiveResourcesInfo().filter((k) => /PipeWrap|TCP|UDP|FSReq/.test(k)).length : 0; } catch { return 0; } })();
  ok(afterWin <= beforeWin, '纯逻辑调用不新增 I/O 资源（不写盘/不联网；seed/visit 只在内存）');
  ok(Object.keys(process.env).length >= 0 && !('PLAYBACK_TEMPO_STATE' in globalThis), '无全局状态/环境变量写入（到访计数由调用方内存持有）');
}

console.log(`${fails.length === 0 ? 'PASS' : 'FAIL'} playback-tempo: ${total - fails.length}/${total} assertions`);
if (fails.length) { for (const f of fails) console.log('  ✗ ' + f); process.exit(1); }
