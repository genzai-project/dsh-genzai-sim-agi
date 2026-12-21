#!/usr/bin/env node
// @domain voice-pet
/**
 * test-pet-driver.mjs —— P66-S2 `PetDriver`/`MotionDirector`/网格引擎纯函数测试。
 *
 * 不连宿主、不起 Electron、不写用户数据。覆盖：
 *   · 状态机/冷却/回 idle；摸头/戳/拖拽/双击/睡眠/隐藏；
 *   · 呼吸/轻晃/眨眼/尾巴/视线幅度与 10 分钟模拟（无 NaN/无越界/不卡状态）；
 *   · prefers-reduced-motion 降幅、异常输入不崩；
 *   · manifest/许可/网格 rig 契约（whale-maid 素材必须带署名许可）。
 *
 * 运行：node scripts/test-pet-driver.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const DRIVER_DIR = path.join(PET_APP, 'src', 'renderer', 'driver');
const MODEL_DIR = path.join(PET_APP, 'assets', 'models', 'whale-maid');

const { createPetDriver, STATES, SLEEP_AFTER_MS, STATE_COOLDOWN_MS, EXPRESSIONS } = require(path.join(DRIVER_DIR, 'pet-driver.js'));
const { createMotionDirector, MOTION_DEFAULTS } = require(path.join(DRIVER_DIR, 'motion-director.js'));
const phaseMap = require(path.join(DRIVER_DIR, 'phase-map.js'));
const engine = require(path.join(PET_APP, 'src', 'renderer', 'engine', 'mesh-engine.js'));
const whale = require(path.join(PET_APP, 'src', 'renderer', 'engine', 'whale-renderer.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else {
    failures += 1;
    console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  }
};

function poseOk(pose) {
  if (!pose || typeof pose !== 'object') return false;
  const values = [
    pose.gaze?.x, pose.gaze?.y, pose.breath, pose.blink, pose.mouth,
    pose.tail, pose.lean, pose.squash, pose.lag?.x, pose.lag?.y, pose.opacity,
  ];
  if (!values.every((value) => Number.isFinite(value))) return false;
  return Math.abs(pose.gaze.x) <= 1 && Math.abs(pose.gaze.y) <= 1
    && Math.abs(pose.breath) <= 1 && pose.blink >= 0 && pose.blink <= 1
    && pose.mouth >= 0 && pose.mouth <= 1 && Math.abs(pose.tail) <= 1
    && Math.abs(pose.lean) <= 0.03 && pose.squash >= 0 && pose.squash <= 1
    && Math.abs(pose.lag.x) <= 0.05 && Math.abs(pose.lag.y) <= 0.05
    && pose.opacity >= 0.2 && pose.opacity <= 1;
}

function simulate(driver, from, to, step = 16, onTick = null) {
  let last = null;
  for (let at = from; at <= to; at += step) {
    last = driver.tick(at);
    if (onTick) onTick(at, last);
  }
  return last;
}

// ── 1. 默认待机：呼吸/轻晃/眨眼/尾巴/视线都在安全范围 ─────────────────────
{
  const driver = createPetDriver({ seed: 20261212 });
  driver.reset(0);
  const first = driver.tick(0);
  ok(driver.getState() === 'idle', '初始状态 idle');
  ok(STATES.includes('listen') && STATES.includes('drag') && STATES.includes('hide'), '状态表含 S2 全部 11 个状态');
  ok(poseOk(first.pose), '首帧 Pose 字段齐全且在范围内');

  let blinkSamples = 0;
  let maxBreath = 0;
  let maxLean = 0;
  let maxTail = 0;
  let gazeOk = true;
  const result = simulate(driver, 16, 20000, 16, (_at, frame) => {
    if (!poseOk(frame.pose)) gazeOk = false;
    if (frame.pose.blink > 0.9) blinkSamples += 1;
    maxBreath = Math.max(maxBreath, Math.abs(frame.pose.breath));
    maxLean = Math.max(maxLean, Math.abs(frame.pose.lean));
    maxTail = Math.max(maxTail, Math.abs(frame.pose.tail));
  });
  const motionStats = driver.getMotion().getStats();
  ok(poseOk(result.pose) && gazeOk, '20 秒待机每一帧 Pose 都在安全范围');
  ok(maxBreath <= 1 && maxBreath > 0.5, `呼吸幅度像活着（峰值 ${maxBreath.toFixed(2)}）`);
  ok(maxLean <= 0.0141, `轻晃 ≤0.8°（峰值 ${(maxLean * 180 / Math.PI).toFixed(2)}°）`);
  ok(maxTail > 0.5 && maxTail <= 1, `尾巴慢摆（峰值 ${maxTail.toFixed(2)}）`);
  ok(motionStats.blinks >= 2, `2–6 秒眨眼（20 秒内 ${motionStats.blinks} 次）`);
  ok(motionStats.lastBlinkDurationMs >= 80 && motionStats.lastBlinkDurationMs <= 120,
    `眨眼时长 80–120ms（${motionStats.lastBlinkDurationMs}ms）`);
  ok(blinkSamples > 0, '采样到闭眼帧');
  ok(driver.getStats().transitions === 0, '无输入时不乱切状态');
}

// ── 2. 视线跟随与边界 ─────────────────────────────────────────────────────
{
  const driver = createPetDriver({ seed: 7 });
  driver.reset(1000);
  driver.tick(1000);
  driver.input({ type: 'pointer', x: 1, y: 1, active: true, at: 1010 });
  simulate(driver, 1016, 1500, 16);
  const right = driver.getPose();
  driver.input({ type: 'pointer', x: 0, y: 0, active: true, at: 1510 });
  simulate(driver, 1516, 2000, 16);
  const left = driver.getPose();
  ok(right.gaze.x > 0.5 && right.gaze.y > 0.25, `视线跟右上（${right.gaze.x.toFixed(2)}, ${right.gaze.y.toFixed(2)}）`);
  ok(left.gaze.x < -0.5 && left.gaze.y < -0.2, `视线跟左下（${left.gaze.x.toFixed(2)}, ${left.gaze.y.toFixed(2)}）`);
  ok(poseOk(right) && poseOk(left), '视线边界仍在 Pose 契约内');
}

// ── 3. 摸头：压扁 + 闭眼 + 开心，结束回 idle ─────────────────────────────
{
  const driver = createPetDriver({ seed: 3 });
  driver.reset(5000);
  driver.tick(5000);
  const click = driver.input({ type: 'click', region: 'head', at: 5010 });
  ok(click.ok === true && click.state === 'happy', '摸头 → happy');
  const cooldown = driver.input({ type: 'click', region: 'head', at: 5040 });
  ok(cooldown.ok === false && cooldown.code === 'PET_COOLDOWN', '摸头冷却生效（不会连击乱切）');
  const frame = driver.tick(5020);
  ok(frame.cues.some((item) => item.name === 'pat'), '输出 pat MotionCue');
  simulate(driver, 5036, 5300, 16);
  const peak = driver.getPose();
  ok(peak.squash > 0.3 && peak.blink > 0.9 && peak.mood === 'happy', `摸头时压扁/闭眼（squash=${peak.squash.toFixed(2)}）`);
  simulate(driver, 5316, 6200, 16);
  ok(driver.getState() === 'idle' && driver.getPose().squash < 0.02, '摸头结束 300ms 内回 idle、压扁归零');
}

// ── 4. 戳身体：惊讶/张嘴/跳，结束回 idle ─────────────────────────────────
{
  const driver = createPetDriver({ seed: 4 });
  driver.reset(7000);
  driver.tick(7000);
  const click = driver.input({ type: 'click', region: 'body', at: 7010 });
  ok(click.ok === true && click.state === 'surprised', '戳身体 → surprised');
  const frame = driver.tick(7020);
  const names = frame.cues.map((item) => item.name);
  ok(names.includes('poke') && names.includes('jump'), '戳身体输出 poke + jump cue');
  simulate(driver, 7036, 7500, 16);
  const peak = driver.getPose();
  ok(peak.mouth > 0.05 && peak.blink < 0.2, `戳时张嘴/睁眼（mouth=${peak.mouth.toFixed(2)}）`);
  simulate(driver, 7516, 8300, 16);
  ok(driver.getState() === 'idle', '戳完回 idle');
}

// ── 5. 拖拽：滞后弹簧 + 落地回弹 ─────────────────────────────────────────
{
  const driver = createPetDriver({ seed: 5 });
  driver.reset(9000);
  driver.tick(9000);
  ok(driver.input({ type: 'drag-start', at: 9010 }).ok, '拖拽开始');
  driver.input({ type: 'drag-move', dx: 40, dy: -20, at: 9020 });
  simulate(driver, 9036, 9500, 16);
  const held = driver.getPose();
  ok(driver.getState() === 'drag', '拖拽中状态 drag');
  ok(held.lag.x < -0.02 && held.lag.y > 0.01, `拖拽时身体滞后（lag=${held.lag.x.toFixed(3)}, ${held.lag.y.toFixed(3)}）`);
  driver.input({ type: 'drag-end', at: 9510 });
  const land = driver.tick(9520);
  ok(land.cues.some((item) => item.name === 'land'), '松手输出 land cue');
  simulate(driver, 9536, 11500, 16);
  const settled = driver.getPose();
  ok(Math.abs(settled.lag.x) < 0.002 && Math.abs(settled.lag.y) < 0.002, '松手 2 秒内弹簧归零');
  ok(driver.getState() === 'idle', '拖拽结束回 idle');
}

// ── 6. 双击：先抬手（S5 才接菜单）────────────────────────────────────────
{
  const driver = createPetDriver({ seed: 6 });
  driver.reset(12000);
  driver.tick(12000);
  const res = driver.input({ type: 'double', at: 12010 });
  ok(res.ok === true, '双击被接受');
  const frame = driver.tick(12020);
  ok(frame.cues.some((item) => item.name === 'wave'), '双击输出 wave cue（抬手）');
  ok(driver.getState() === 'happy', '双击时是开心姿态');
}

// ── 7. 长待机睡眠 + 唤醒 ─────────────────────────────────────────────────
{
  const driver = createPetDriver({ seed: 8 });
  driver.reset(200000);
  driver.tick(200000);
  simulate(driver, 200016, 200000 + SLEEP_AFTER_MS + 2000, 1000);
  ok(driver.getState() === 'sleep' && driver.isSleeping(), '120 秒不动 → sleep');
  ok(driver.getPose().blink > 0.95, '睡眠时闭眼');
  driver.input({ type: 'pointer', x: 0.5, y: 0.5, active: true, at: 200000 + SLEEP_AFTER_MS + 2100 });
  const wake = driver.tick(200000 + SLEEP_AFTER_MS + 2116);
  ok(!driver.isSleeping() && driver.getState() !== 'sleep', '指针唤醒');
  ok(wake.cues.some((item) => item.name === 'wake'), '唤醒输出 wake cue');
}

// ── 8. 隐藏时冻结、恢复后继续 ────────────────────────────────────────────
{
  const driver = createPetDriver({ seed: 9 });
  driver.reset(300000);
  driver.tick(300000);
  simulate(driver, 300016, 301000, 16);
  driver.input({ type: 'visibility', hidden: true, at: 301010 });
  const frozen = driver.tick(301020);
  const later = driver.tick(310000);
  ok(driver.getState() === 'hide', '隐藏 → hide');
  ok(JSON.stringify(frozen.pose) === JSON.stringify(later.pose), '隐藏期间 Pose 冻结（停动画）');
  ok(later.cues.length === 0, '隐藏期间不产生 cue');
  driver.input({ type: 'visibility', hidden: false, at: 310010 });
  const resumed = simulate(driver, 310020, 312000, 16);
  ok(driver.getState() === 'idle' && poseOk(resumed.pose), '恢复显示后回 idle 且 Pose 合法');
}

// ── 9. prefers-reduced-motion 降幅 ───────────────────────────────────────
{
  const normal = createPetDriver({ seed: 10 });
  const reduced = createPetDriver({ seed: 10, reducedMotion: true });
  normal.reset(400000);
  reduced.reset(400000);
  let normalLean = 0;
  let reducedLean = 0;
  simulate(normal, 400016, 410000, 16, (_a, frame) => { normalLean = Math.max(normalLean, Math.abs(frame.pose.lean)); });
  simulate(reduced, 400016, 410000, 16, (_a, frame) => { reducedLean = Math.max(reducedLean, Math.abs(frame.pose.lean)); });
  ok(reducedLean > 0 && reducedLean < normalLean * 0.5, `reduced-motion 降幅（${(reducedLean * 180 / Math.PI).toFixed(3)}° < ${(normalLean * 180 / Math.PI).toFixed(3)}°）`);
}

// ── 10. 异常输入不崩、Pose 始终合法 ──────────────────────────────────────
{
  const driver = createPetDriver({ seed: 11 });
  driver.reset(500000);
  driver.tick(500000);
  let threw = false;
  try {
    driver.input({ type: 'pointer', x: Number.NaN, y: Number.POSITIVE_INFINITY, active: true, at: 500010 });
    driver.input({ type: 'drag-start', at: 500020 });
    driver.input({ type: 'drag-move', dx: 1e9, dy: -1e9, at: 500030 });
    driver.input({ type: 'click', region: 'unknown', at: 500040 });
    driver.input({ type: 'state', state: 'not-a-state', at: 500050 });
    driver.input({ type: 'scene', name: 'unknown', at: 500060 });
    driver.input({ type: 'nonsense', at: 500070 });
    driver.input(null);
    driver.tick(Number.NaN);
    const frame = driver.tick(500080);
    if (!poseOk(frame.pose)) threw = true;
  } catch {
    threw = true;
  }
  ok(!threw, '异常输入不抛错、Pose 仍合法');
  ok(driver.getStats().errors === 0, '没触发 NaN 兜底（errors=0）');
}

// ── 11. 10 分钟 soak：无 NaN/无越界/不乱切/不卡睡眠 ──────────────────────
{
  const driver = createPetDriver({ seed: 12 });
  const start = 600000;
  driver.reset(start);
  driver.tick(start);
  let allOk = true;
  let maxLean = 0;
  let maxSquash = 0;
  let maxLag = 0;
  let pointerAt = start;
  const end = start + 10 * 60 * 1000;
  for (let at = start + 16; at <= end; at += 16) {
    if (at - pointerAt > 10000) {
      pointerAt = at;
      driver.input({
        type: 'pointer',
        x: 0.15 + ((at / 16) % 7) * 0.1,
        y: 0.2 + ((at / 16) % 5) * 0.12,
        active: true,
        at,
      });
    }
    const frame = driver.tick(at);
    if (!poseOk(frame.pose)) allOk = false;
    maxLean = Math.max(maxLean, Math.abs(frame.pose.lean));
    maxSquash = Math.max(maxSquash, frame.pose.squash);
    maxLag = Math.max(maxLag, Math.abs(frame.pose.lag.x), Math.abs(frame.pose.lag.y));
  }
  const stats = driver.getStats();
  ok(allOk, '10 分钟模拟每帧 Pose 合法（无 NaN/无越界）');
  ok(stats.errors === 0, '10 分钟模拟零 NaN 兜底');
  ok(stats.transitions <= 10, `10 分钟不乱切状态（${stats.transitions} 次）`);
  ok(!driver.isSleeping(), '每 10 秒有指针输入时不误睡');
  ok(maxLean <= 0.0141 && maxSquash <= 0.01 && maxLag <= 0.0001, '10 分钟无怪动作（无突然压扁/大幅滞后）');
  ok(stats.blinks >= 30, `10 分钟有正常眨眼（${stats.blinks} 次）`);
}

// ── 12. 引擎纯函数：rig 合并与权重（P72-S9：旧 whale-maid 素材归档，改用合成 rig 夹具测同一纯函数契约）──
{
  const rig = { grid: { cols: 24, rows: 44 }, canvas: { width: 240, height: 335 }, influences: [
    { name: 'head', cx: 0.5, cy: 0.25, rx: 0.2, ry: 0.2, amp: 1 },
    { name: 'eyeL', cx: 0.45, cy: 0.3, rx: 0.05, ry: 0.04, amp: 1 },
    { name: 'tail', cx: 0.8, cy: 0.6, rx: 0.1, ry: 0.1, amp: 1 },
    { name: 'skirt', cx: 0.5, cy: 0.7, rx: 0.2, ry: 0.1, amp: 1 },
  ] };
  const overrides = { influences: [{ name: 'head', cy: 0.3 }, { name: 'fin', cx: 0.2, cy: 0.2, rx: 0.05, ry: 0.05, amp: 1 }] };
  const merged = engine.mergeRig(rig, overrides);
  const names = merged.influences.map((item) => item.name);
  ok(merged.grid.cols === 24 && merged.grid.rows === 44, 'rig：24×44 网格');
  ok(names.includes('head') && names.includes('eyeL') && names.includes('tail') && names.includes('skirt') && names.includes('fin'), 'rig：head/eyeL/tail/skirt/fin 都在');
  ok(merged.influences.length === 5, `rig：4 个基准 + 1 个 override 追加 = ${merged.influences.length} 个区域`);
  ok(merged.canvas.width === 240 && merged.canvas.height === 335, 'rig：canvas 保持 240×335');
  ok(merged.influences.find((item) => item.name === 'tail')?.cy === 0.6, 'rig：未被 override 的 tail 区域原值保留');
  const head = merged.influences.find((item) => item.name === 'head');
  ok(head && Math.abs(head.cy - 0.3) < 1e-6, 'rig：rig.overrides 的 head 修正生效');
  ok(engine.weightAt(0.5, 0.3, head) === 1, '权重：区域中心=1');
  ok(engine.weightAt(0, 0, head) === 0, '权重：区域外=0');
  ok(Math.abs(engine.smoothstep(0, 1, 0.5) - 0.5) < 1e-9, 'smoothstep 羽毛边正确');
  ok(engine.weightAt(0.45, 0.3, merged.influences.find((item) => item.name === 'eyeL')) === 1, '权重：eyeL 中心=1');
  ok(Math.abs(engine.smoothstep(1, 0, 0.5) - 0.5) < 1e-9, 'smoothstep 反向边缘（1→0）仍为 0.5');
}

// ── 13. 素材/manifest/许可契约（P72-S9：旧 whale-maid 已归档，活跃内置回退=placeholder；许可/来源原件在归档 MANIFEST+reference）──
{
  const PLACEHOLDER_DIR = path.join(PET_APP, 'assets', 'models', 'placeholder');
  const manifest = JSON.parse(fs.readFileSync(path.join(PLACEHOLDER_DIR, 'manifest.json'), 'utf8'));
  ok(manifest.schema === 1 && manifest.id === 'placeholder' && manifest.backend === 'placeholder', '占位 manifest：schema/id/backend（placeholder）');
  ok(Array.isArray(manifest.art?.size) && manifest.art.size[0] === 256 && manifest.art.size[1] === 256, '占位 manifest：256×256 占位小鱼画布');
  ok(Array.isArray(manifest.hitboxes) && manifest.hitboxes.length >= 2, '占位 manifest：身体/尾巴命中盒');
  ok(fs.existsSync(path.join(PLACEHOLDER_DIR, manifest.art.preview)) && manifest.art.preview === 'fish.png', '占位图 fish.png 仍在（回退不白屏）');
  ok(manifest.license?.name && /待确认/.test(manifest.license.name) && manifest.license?.redistributable === false, '占位图许可：项目内自制但权利待确认（D-06），不随公开包、不列 Apache');
  ok(manifest.note && /回退|placeholder/i.test(manifest.note), '占位 manifest note 说明仅作回退/占位');
  ok(!fs.existsSync(path.join(MODEL_DIR, 'manifest.json')), '旧内置 whale-maid 已移出 pet-app/assets/models（活跃代码不再引用）');
  const petAssetsDoc = fs.readFileSync(path.join(ROOT, 'docs', 'PET-ASSETS.md'), 'utf8');
  ok(petAssetsDoc.includes('不适用 MIT') && petAssetsDoc.includes('修改'), 'PET-ASSETS：保留旧第三方许可「不适用 MIT」+ 修改说明（历史/归档）');
  const thirdParty = fs.readFileSync(path.join(PET_APP, 'assets', 'THIRD-PARTY.md'), 'utf8');
  ok(thirdParty.includes('whale-maid') && thirdParty.includes('YunYueSama') && /归档/.test(thirdParty), 'THIRD-PARTY：保留 whale-maid 署名/来源并标明已归档');
}

// ── 14. MotionDirector 参数自检 ──────────────────────────────────────────
{
  ok(MOTION_DEFAULTS.breathAmplitude === 1, 'MotionDirector：呼吸幅度 ±1（对应 ±1.1%）');
  ok(MOTION_DEFAULTS.swayDegrees === 0.8, 'MotionDirector：轻晃 ±0.8°');
  ok(MOTION_DEFAULTS.blinkMinMs === 2000 && MOTION_DEFAULTS.blinkMaxMs === 6000, 'MotionDirector：眨眼 2–6 秒');
  const a = createMotionDirector({ seed: 99 });
  const b = createMotionDirector({ seed: 99 });
  let same = true;
  for (let at = 0; at < 20000; at += 16) {
    const pa = a.update(at, { state: 'idle', pointer: { active: false } });
    const pb = b.update(at, { state: 'idle', pointer: { active: false } });
    if (Math.abs(pa.blink - pb.blink) > 1e-12 || Math.abs(pa.breath - pb.breath) > 1e-12) same = false;
  }
  ok(same, 'MotionDirector：同 seed 可复现（回放/测试）');
}

// ── 15. 9 相位映射：每相位都有状态/表情；状态/表情合法 ─────────────────────
{
  ok(phaseMap.PHASES.length === 9, `9 相位齐全（${phaseMap.PHASES.join('/')}）`);
  ok(phaseMap.PHASES.every((name) => phaseMap.PHASE_MAP[name]), '每相位都有 PHASE_MAP 条目');
  let shapesOk = true;
  let noBubbleOk = true;
  for (const name of phaseMap.PHASES) {
    const entry = phaseMap.PHASE_MAP[name];
    if (!STATES.includes(entry.state)) shapesOk = false;
    if (!EXPRESSIONS.includes(entry.expression)) shapesOk = false;
    if (typeof entry.lines !== 'undefined' || typeof entry.quiet !== 'undefined') noBubbleOk = false;
  }
  ok(shapesOk, '每相位的 driver 状态/表情都在白名单里');
  ok(noBubbleOk, '相位表不带本地气泡字段（P69 只走主进程 /state 状态气泡）');
  ok(phaseMap.PHASE_MAP.done.holdMs > 0 && phaseMap.PHASE_MAP.failed.holdMs > 0, 'done/failed 有自动回 idle 的停留时长');
}

// ── 16. 9 相位 × Pose：切过去、姿态合法、互不相同、结束回 idle ───────────
{
  const driver = createPetDriver({ seed: 21 });
  driver.reset(1000);
  driver.tick(1000);
  const ctl = phaseMap.createPhaseController({ driver, seed: 21, now: 1000 });
  const poses = [];
  let allOk = true;
  let at = 1000;
  for (const name of phaseMap.PHASES) {
    at += 2000; // 超过 1.5s 冷却
    const applied = ctl.apply(name, at);
    if (!applied.ok || applied.changed !== true) allOk = false;
    const frame = driver.tick(at + 16);
    if (!poseOk(frame.pose)) allOk = false;
    if (driver.getState() !== phaseMap.PHASE_MAP[name].state) allOk = false;
    poses.push(JSON.stringify(frame.pose));
  }
  ok(allOk, '9 相位都切得进去、Pose 合法、driver 状态与映射一致');
  ok(new Set(poses).size === poses.length, `9 相位画面互不相同（${new Set(poses).size}/9）`);

  // done/failed 到点回 idle；其余等 supervisor 给 idle。
  const doneAt = at + 1000;
  ctl.apply('done', doneAt, { force: true });
  driver.tick(doneAt + 16);
  ctl.tick(doneAt + phaseMap.PHASE_MAP.done.holdMs + 50);
  driver.tick(doneAt + phaseMap.PHASE_MAP.done.holdMs + 66);
  ok(ctl.getPhase() === 'idle' && driver.getBaseState() === 'idle', 'done 到点自动回 idle（不卡在完成姿势）');
  const failedAt = doneAt + 4000;
  ctl.apply('failed', failedAt, { force: true });
  driver.tick(failedAt + 16);
  ok(driver.getPose().expression === 'sweat', 'failed 表情=流汗');
  ctl.tick(failedAt + phaseMap.PHASE_MAP.failed.holdMs + 50);
  driver.tick(failedAt + phaseMap.PHASE_MAP.failed.holdMs + 66);
  ok(ctl.getPhase() === 'idle' && driver.getBaseState() === 'idle', 'failed 到点自动回 idle');
}

// ── 17. 1.5s 冷却：挡住就排队，冷却到了补上最新相位；force 可重播 ─────────
{
  const driver = createPetDriver({ seed: 22 });
  driver.reset(10000);
  driver.tick(10000);
  const ctl = phaseMap.createPhaseController({ driver, seed: 22, now: 10000 });
  ok(ctl.apply('thinking', 10010).changed === true, '第一次切相位成功');
  const blocked = ctl.apply('tool', 10200);
  ok(blocked.queued === true && blocked.code === 'PET_PHASE_COOLDOWN', '1.5s 内再切被冷却挡下（排队，不丢）');
  ok(ctl.getPhase() === 'thinking', '冷却期间保持原相位');
  const frame = ctl.tick(10010 + STATE_COOLDOWN_MS + 50);
  ok(frame.phase === 'tool' && driver.getBaseState() === 'work', '冷却到了自动补上最新相位（tool）');
  const before = driver.getState();
  const replay = ctl.apply('tool', 12000, { force: true });
  ok(replay.changed === true && driver.getState() === before, 'force 可重播同一相位（调试/证据）');

  // driver 自身也有一道 1.5s 状态冷却（外部直接 set 时）。
  const direct = createPetDriver({ seed: 23 });
  direct.reset(0);
  direct.tick(0);
  const firstState = direct.input({ type: 'state', state: 'work', at: 100 });
  const secondState = direct.input({ type: 'state', state: 'wait', at: 300 });
  ok(firstState.ok === true && secondState.ok === false && secondState.code === 'PET_STATE_COOLDOWN', 'PetDriver 状态切换同样 1.5s 冷却');
  ok(direct.input({ type: 'state', state: 'wait', at: 1700, force: true }).ok === true, '脚本序列 force 可跳过冷却');
}

// ── 18. 被抓包：shy 1.2s → sleep 3s → idle ───────────────────────────────
{
  const driver = createPetDriver({ seed: 24 });
  driver.reset(20000);
  driver.tick(20000);
  const ctl = phaseMap.createPhaseController({ driver, seed: 24, now: 20000 });
  ctl.playCaught(20010);
  ok(ctl.getPhase() === 'caught' && ctl.getExpression() === 'blush', '被抓包第一段：害羞/脸红');
  ok(driver.getState() === 'shy', '被抓包先切 shy');
  let frame = ctl.tick(20010 + phaseMap.CAUGHT_SHY_MS - 50);
  ok(frame.caught === 'shy' && driver.getState() === 'shy', '1.2 秒内保持害羞');
  frame = ctl.tick(20010 + phaseMap.CAUGHT_SHY_MS + 50);
  ok(frame.caught === 'sleep' && driver.getState() === 'sleep' && ctl.getExpression() === 'closed', '1.2 秒后装睡（闭眼）');
  frame = ctl.tick(20010 + phaseMap.CAUGHT_SHY_MS + phaseMap.CAUGHT_SLEEP_MS + 100);
  ok(frame.caught === '' && ctl.getPhase() === 'idle' && driver.getBaseState() === 'idle', '装睡 3 秒后回 idle');
  ok(ctl.isCaught() === false, '被抓包序列结束');
}

// ── 19. 短句文本工具：≤120 字、保留换行（P69 删掉 pet:bubble-show 死链路后只留纯工具）──
{
  ok(phaseMap.clampBubbleText('字'.repeat(200)).length <= 120, '气泡文本硬裁到 ≤120 字');
  ok(phaseMap.clampBubbleText('a\nb').includes('\n'), '气泡保留换行（纯文本）');
  ok(typeof phaseMap.PHASE_MAP.asking.lines === 'undefined'
    && typeof phaseMap.PHASE_MAP.asking.quiet === 'undefined', '相位表不再带本地气泡字段（lines/quiet 已删）');
}

// ── 20. 矢量表情：Pose.expression 合法；摸头闭眼/戳张嘴有表情覆盖 ─────────
{
  const driver = createPetDriver({ seed: 26 });
  driver.reset(40000);
  driver.tick(40000);
  ok(EXPRESSIONS.length >= 6 && EXPRESSIONS.includes('blush') && EXPRESSIONS.includes('sweat') && EXPRESSIONS.includes('star'), '6+ 矢量表情：普通/闭眼/张嘴/脸红/流汗/星星（+问号/省略号）');
  driver.input({ type: 'click', region: 'head', at: 40010 });
  driver.tick(40036);
  ok(driver.getPose().expression === 'closed', '摸头时闭眼表情');
  driver.input({ type: 'state', state: 'idle', at: 42000, force: true });
  driver.input({ type: 'click', region: 'body', at: 42010 });
  driver.tick(42036);
  ok(driver.getPose().expression === 'open', '戳身体时张嘴表情');
  driver.input({ type: 'state', state: 'failed', at: 44000, force: true });
  driver.tick(44016);
  ok(driver.getPose().expression === 'sweat', 'failed 状态表情=流汗');
}

// ── 21. P68-S2 小鲸鱼：几何/呼吸摆尾/位置夹取/形态判定/绘制管线 ────────────
function mockCtx() {
  const calls = { fill: 0, stroke: 0, arc: 0, ellipse: 0, bezier: 0, drawImage: 0, drawImageArgs: [] };
  const noop = () => {};
  // P70-S6：记录 drawImage 的参数（水彩鲸图片几何/摆尾条带断言用）。
  const ctx = {
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop,
    bezierCurveTo: () => { calls.bezier += 1; },
    arc: () => { calls.arc += 1; },
    ellipse: () => { calls.ellipse += 1; },
    fill: () => { calls.fill += 1; },
    stroke: () => { calls.stroke += 1; },
    clip: noop, save: noop, restore: noop, translate: noop, scale: noop, rotate: noop,
    clearRect: noop, setTransform: noop,
    drawImage: (...args) => { calls.drawImage += 1; calls.drawImageArgs.push(args); },
    fillStyle: '', strokeStyle: '', lineWidth: 1,
  };
  return { ctx, calls };
}
{
  // 形态常量与配色（与 S1 白底气泡同一套 token）。
  ok(whale.WHALE.width === 96 && whale.WHALE.height === 80, `鲸鱼视觉盒子 96×80（${whale.WHALE.width}×${whale.WHALE.height}）`);
  ok(whale.WHALE.bottomPad === 12 && whale.WHALE.maskSize === 256, '贴底 12px / 掩膜 256×256');
  ok(whale.COLORS.body === '#5B8FB9', `鲸蓝主体 ${whale.COLORS.body}`);
  ok(whale.COLORS.belly === '#FBFDFF', `肚皮奶白 ${whale.COLORS.belly}`);
  ok(whale.COLORS.eye === '#2C4A63', `深蓝眼睛 ${whale.COLORS.eye}`);
  ok(whale.COLORS.tail === '#4A7FA8', `尾鳍略深 ${whale.COLORS.tail}`);

  // 画布底部居中：300×340 → 左上 (102,248)。
  const bounds = whale.whaleBounds(300, 340);
  ok(bounds.x === 102 && bounds.y === 248 && bounds.width === 96 && bounds.height === 80,
    `底部居中包围盒（${bounds.x},${bounds.y},${bounds.width}×${bounds.height}）`);
  ok(whale.whaleBounds(300, 340).x + 96 / 2 === 150, '水平居中（x 中心 150）');
  ok(whale.whaleBounds(300, 340).y + 80 === 328, '底边离窗口底 12px（328）');
  const wide = whale.whaleBounds(320, 360);
  ok(wide.x === 112 && wide.y === 268, `窗口变大仍居中贴底（${wide.x},${wide.y}）`);

  // 呼吸 3s（scaleY 1↔1.02）/ 摆尾 2.4s（±8°）；reduced-motion 停基准帧。
  const base = whale.whalePose(0, false);
  ok(Math.abs(base.breathScaleY - 1) < 1e-9 && Math.abs(base.tailDeg) < 1e-9, '基准帧 1 / 0°');
  const peakBreath = whale.whalePose(750, false);
  ok(Math.abs(peakBreath.breathScaleY - 1.02) < 1e-9, `呼吸峰值 1.02（${peakBreath.breathScaleY.toFixed(4)}）`);
  const peakTail = whale.whalePose(600, false);
  ok(Math.abs(peakTail.tailDeg - 8) < 1e-9, `摆尾峰值 +8°（${peakTail.tailDeg.toFixed(3)}）`);
  const lowTail = whale.whalePose(1800, false);
  ok(Math.abs(lowTail.tailDeg + 8) < 1e-9, `摆尾谷值 -8°（${lowTail.tailDeg.toFixed(3)}）`);
  const still = whale.whalePose(4321, true);
  ok(still.breathScaleY === 1 && still.tailDeg === 0, 'reduced-motion 停帧（1 / 0°）');
  ok(Math.abs(whale.whalePose(3000, false).breathScaleY - 1) < 1e-6, '呼吸 3 秒一个周期');
  ok(Math.abs(whale.whalePose(2400, false).tailDeg) < 1e-6, '摆尾 2.4 秒一个周期');

  // 位置：默认地面右端附近；夹回可见区（DPI 无关，全 DIP）。
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  const dprDefault = whale.defaultTarget(area, { width: 300, height: 340 });
  ok(dprDefault.x === 1116 && dprDefault.y === 560, `默认落点工作区右下（${dprDefault.x},${dprDefault.y}）`);
  const keep = whale.clampTarget({ x: 1116, y: 560, size: { width: 300, height: 340 }, area });
  ok(keep.x === 1116 && keep.y === 560 && keep.clamped === false, '合法位置原样保留');
  const out = whale.clampTarget({ x: -50, y: 2000, size: { width: 300, height: 340 }, area });
  ok(out.x === 0 && out.y === 560 && out.clamped === true, `越界位置夹回（${out.x},${out.y}）`);
  const leftScreen = { x: -1280, y: 0, width: 1280, height: 800 };
  const multi = whale.clampTarget({ x: -500, y: 900, size: { width: 300, height: 340 }, area: leftScreen });
  ok(multi.x === -500 && multi.y === 460, `多屏副屏用副屏工作区（${multi.x},${multi.y}）`);
  const tooSmall = whale.clampTarget({ x: 200, y: 200, size: { width: 300, height: 340 }, area: { x: 0, y: 0, width: 200, height: 200 } });
  ok(tooSmall.x === 0 && tooSmall.y === 0, '工作区比窗口还小时不越界（回左上）');
  ok(whale.clampTarget({}).clamped === false && Number.isFinite(whale.clampTarget({}).x), '空输入安全');

  // state.json 契约：form / whale:{x,y,displayId}。
  ok(whale.formFromState({ form: 'whale' }) === 'whale' && whale.formFromState({ form: 'human' }) === 'human', 'form 读取');
  ok(whale.formFromState({}) === 'human' && whale.formFromState({ form: 'evil' }) === 'human', '缺/非法 form 回人形');
  const point = whale.pointFromState({ whale: { x: 12, y: 34, displayId: 'd1' } });
  ok(point && point.x === 12 && point.y === 34 && point.displayId === 'd1', 'whale:{x,y,displayId} 读取');
  ok(whale.pointFromState({ whale: { x: 'a', y: 1 } }) === null && whale.pointFromState({}) === null, '非法/缺失位置返回 null');

  // 绘制管线（mock ctx；真 canvas 在 smoke 里跑）。
  const { ctx, calls } = mockCtx();
  ok(whale.drawWhale(ctx, { at: 0, box: bounds, reducedMotion: false }) === true, 'drawWhale 能画');
  ok(calls.fill >= 5 && calls.bezier >= 2, `身体/肚皮/眼/水珠都画了（fill=${calls.fill}，bezier=${calls.bezier}）`);
  ok(calls.fill >= 13, `R5b：双胸鳍/双高光都在（fill=${calls.fill}）`);
  ok(whale.COLORS.fin === '#4A7FA8' && whale.COLORS.line.includes('0.55') && whale.WHALE.lineWidth === 1.6,
    `R5b：胸鳍同尾色、深蓝 1.6px 描边（${whale.COLORS.line}）`);
  const silhouette = mockCtx();
  whale.drawWhale(silhouette.ctx, { at: 0, box: bounds, silhouette: true });
  ok(silhouette.calls.fill > 0 && silhouette.calls.ellipse === 0, '剪影模式只填形（不画肚皮椭圆/脚鳍描边）');
  ok(whale.drawWhale(null) === false, '无 ctx 安全返回 false');

  // R5b 眨眼：眼睛压成两条短横线（120ms）；reduced-motion 不眨。
  ok(whale.WHALE.blinkMinMs === 4000 && whale.WHALE.blinkMaxMs === 6000 && whale.WHALE.blinkDurationMs === 120,
    '眨眼参数 4–6 秒 / 120ms');
  const blinkCtx = mockCtx();
  whale.drawWhale(blinkCtx.ctx, { at: 0, box: bounds, blink: true });
  ok(blinkCtx.calls.arc < calls.arc, `眨眼时不再画圆眼（arc ${blinkCtx.calls.arc} < ${calls.arc}）`);
  ok(blinkCtx.calls.stroke > calls.stroke, `眨眼画两道短横线（stroke ${blinkCtx.calls.stroke} > ${calls.stroke}）`);
  const firstGap = whale.blinkGap(7, 0);
  ok(firstGap >= 4000 && firstGap <= 6000, `第一次眨眼间隔 4–6s（${Math.round(firstGap)}ms）`);
  const plan0 = whale.whaleBlinkState({ at: 0, seed: 7 });
  ok(plan0.blink === false && plan0.nextAt >= 4000 && plan0.nextAt <= 6000,
    `0ms 不眨，安排在 ${Math.round(plan0.nextAt)}ms`);
  const plan1 = whale.whaleBlinkState({ at: plan0.nextAt, nextAt: plan0.nextAt, until: 0, seed: 7 });
  ok(plan1.blink === true && plan1.until - plan0.nextAt === 120, '到点眨 120ms');
  const plan2 = whale.whaleBlinkState({ at: plan0.nextAt + 130, nextAt: plan1.nextAt, until: plan1.until, seed: 7 });
  ok(plan2.blink === false, '120ms 后弹回');
  const secondGap = plan1.nextAt - plan0.nextAt;
  ok(secondGap >= 4000 && secondGap <= 6000, `下一次间隔 4–6s（${Math.round(secondGap)}ms）`);
  ok(whale.whaleBlinkState({ at: 999999, nextAt: 1, until: 0, reducedMotion: true }).blink === false,
    'reduced-motion 永不眨眼');

  // Node 没有 canvas 读像素：掩膜为空时退回身体椭圆，保证第一次点得动。
  const rendererCtx = mockCtx();
  const renderer = whale.createWhaleRenderer({ width: 0, height: 0, getContext: () => rendererCtx.ctx }, { width: 300, height: 340, reducedMotion: true });
  ok(Boolean(renderer), '浏览器侧渲染器可创建（mock ctx）');
  ok(renderer.render(1000) === true, 'render 画一帧');
  ok(renderer.getHitMask() === null, 'Node 无离屏 canvas → 掩膜空（浏览器里才有）');
  const center = whale.whaleBounds(300, 340);
  ok(renderer.hitTest(0.5, (center.y + center.height / 2) / 340) === true, '掩膜缺失时椭圆兜底命中鲸鱼中心');
  ok(renderer.hitTest(0.02, 0.02) === false, '鲸鱼外不命中');
  const state = renderer.state();
  ok(state.form === 'whale' && state.bounds.width === 96 && state.paused === false, 'renderer state 形态/包围盒');
  ok(state.blink === false, 'reduced-motion 渲染器不眨眼');
  const blinkRendererCtx = mockCtx();
  const blinkRenderer = whale.createWhaleRenderer(
    { width: 0, height: 0, getContext: () => blinkRendererCtx.ctx },
    { width: 300, height: 340, reducedMotion: false },
  );
  blinkRenderer.render(1000);
  const b1 = blinkRenderer.state();
  ok(b1.blink === false && b1.blinkNextAt >= 5000 && b1.blinkNextAt <= 7000,
    `正常模式安排第一次眨眼（${b1.blinkNextAt}ms）`);
  blinkRenderer.render(b1.blinkNextAt);
  ok(blinkRenderer.state().blink === true, '到点闭眼（两条短横线）');
  blinkRenderer.render(b1.blinkNextAt + 200);
  ok(blinkRenderer.state().blink === false, '120ms 后弹回睁眼');
  blinkRenderer.dispose();
  renderer.setPaused(true);
  renderer.react('poke', 1200);
  ok(renderer.state().paused === true, 'setPaused 生效（锁屏停帧）');
  renderer.dispose();
  ok(whale.createWhaleRenderer(null) === null, '无画布安全返回 null');
}

// ── 22. P70-S6 水彩鲸透明图层：默认/参数/轻动画/加载/回退（断言只增不减）────
{
  const mockImage = (width, height) => ({ width, height, naturalWidth: width, naturalHeight: height });
  ok(whale.IMAGE_WHALE.imageUrl === 'pet-asset://whale/whale.png'
    && whale.IMAGE_WHALE.blinkUrl === 'pet-asset://whale/whale-blink.png'
    && whale.IMAGE_WHALE.styleUrl === 'pet-asset://whale/style.txt',
    '水彩鲸运行期素材走 pet-asset://whale/（whale.png/whale-blink.png/style.txt）');
  ok(whale.IMAGE_WHALE.fitWidth === 96 && whale.IMAGE_WHALE.tailRootX > 0.5 && whale.IMAGE_WHALE.tailRootX < 0.9,
    `水彩鲸仍在 96 宽视觉盒内、尾根 ${whale.IMAGE_WHALE.tailRootX}`);

  // whale.json 参数：合法值生效、越界夹取、缺失走默认。
  const cfg = whale.normalizeImageConfig({
    tail: { rootX: 0.8, ampPx: 2, ms: 2000 },
    breath: { ms: 4000, scaleY: 0.01, scaleX: 0.002 },
    strips: 99,
  });
  ok(cfg.tailRootX === 0.8 && cfg.tailAmpPx === 2 && cfg.tailMs === 2000 && cfg.breathMs === 4000
    && cfg.breathScaleY === 0.01 && cfg.breathScaleX === 0.002 && cfg.strips === 40,
  'whale.json 参数生效（strips 夹到 40）');
  const badCfg = whale.normalizeImageConfig({ tail: { rootX: 99, ampPx: 999, ms: -5 }, breath: { ms: 1, scaleY: 9 } });
  ok(badCfg.tailRootX === 0.95 && badCfg.tailAmpPx === 8 && badCfg.tailMs === 1200
    && badCfg.breathMs === 2000 && badCfg.breathScaleY === 0.04, '非法参数被夹到安全范围');
  ok(whale.normalizeImageConfig(null).tailRootX === whale.IMAGE_WHALE.tailRootX, '缺 whale.json 用默认参数');

  // 呼吸（3.2s 周期）/摆尾（2.6s 周期）；reduced-motion 静帧。
  const p0 = whale.imageWhalePose(0, false);
  ok(Math.abs(p0.breathScaleY - 1) < 1e-9 && Math.abs(p0.tailPhase) < 1e-9, '水彩鲸基准帧 1/0');
  const pPeak = whale.imageWhalePose(800, false);
  ok(Math.abs(pPeak.breathScaleY - (1 + whale.IMAGE_WHALE.breathScaleY)) < 1e-6, '水彩鲸呼吸峰值 +1.8%');
  const tPeak = whale.imageWhalePose(650, false);
  ok(Math.abs(tPeak.tailPhase - 1) < 1e-6, '水彩鲸摆尾相位峰值');
  const pStill = whale.imageWhalePose(4321, true);
  ok(pStill.breathScaleY === 1 && pStill.breathScaleX === 1 && pStill.tailPhase === 0 && pStill.reducedMotion === true,
    '水彩鲸 reduced-motion 静帧（1/1/0）');

  // 摆尾错位：尾根左 0、尾尖 ±3px、中段按 x² 衰减。
  ok(whale.imageTailOffset(0.5, { tailPhase: 1 }) === 0 && whale.imageTailOffset(0.72, { tailPhase: 1 }) === 0,
    '尾根左侧不错位');
  ok(Math.abs(whale.imageTailOffset(1, { tailPhase: 1 }) + 3) < 1e-9
    && Math.abs(whale.imageTailOffset(1, { tailPhase: -1 }) - 3) < 1e-9, '尾尖相位 ±3px');
  const mid = Math.abs(whale.imageTailOffset(0.86, { tailPhase: 1 }));
  ok(mid > 0 && mid < 3, `尾中段位移小于尾尖（${mid.toFixed(3)}px）`);
  ok(whale.imageTailOffset(1, { tailPhase: 1 }, cfg) === -2, '自定义尾幅生效');

  // 绘制管线：384×256 图按宽 96、底边对齐 96×80 盒底（fitY=264, fitH=64）。
  const bounds = whale.whaleBounds(300, 340);
  const image = mockImage(384, 256);
  const imgCtx = mockCtx();
  ok(whale.drawWhaleImage(imgCtx.ctx, image, { at: 0, box: bounds, reducedMotion: false }) === true,
    'drawWhaleImage 能画');
  ok(imgCtx.calls.drawImage === 1 && imgCtx.calls.drawImageArgs[0][1] === 102
    && imgCtx.calls.drawImageArgs[0][2] === 264 && imgCtx.calls.drawImageArgs[0][3] === 96
    && imgCtx.calls.drawImageArgs[0][4] === 64,
  `水彩鲸 96×64 底边对齐（${JSON.stringify(imgCtx.calls.drawImageArgs[0]?.slice(1, 5))}）`);
  const swayCtx = mockCtx();
  whale.drawWhaleImage(swayCtx.ctx, image, { at: 650, box: bounds, reducedMotion: false });
  ok(swayCtx.calls.drawImage >= 9, `摆尾时身体 1 次 + 尾巴条带重采样（drawImage=${swayCtx.calls.drawImage}）`);
  const stillCtx = mockCtx();
  whale.drawWhaleImage(stillCtx.ctx, image, { at: 650, box: bounds, reducedMotion: true });
  ok(stillCtx.calls.drawImage === 1, 'reduced-motion 不摆尾、一次画完');
  const blinkCtx = mockCtx();
  const blinkImage = mockImage(384, 256);
  whale.drawWhaleImage(blinkCtx.ctx, image, { at: 0, box: bounds, blink: true, blinkImage });
  ok(blinkCtx.calls.drawImage === 1 && blinkCtx.calls.drawImageArgs[0][0] === blinkImage,
    '眨眼帧可用时替换图片绘制');
  const sizeMismatch = mockCtx();
  whale.drawWhaleImage(sizeMismatch.ctx, image, { at: 0, box: bounds, blink: true, blinkImage: mockImage(96, 64) });
  ok(sizeMismatch.calls.drawImage === 1, '眨眼帧尺寸不符时不替换（安全）');
  const silhouetteCtx = mockCtx();
  whale.drawWhaleImage(silhouetteCtx.ctx, image, { at: 650, box: bounds, silhouette: true });
  ok(silhouetteCtx.calls.drawImage === 1 && silhouetteCtx.calls.fill === 0, '掩膜模式只画图片一次（不走矢量绘制）');
  ok(whale.drawWhaleImage(imgCtx.ctx, null, {}) === false, '无图安全返回 false');

  // 加载器注入：style.txt=vector → 旧矢量鲸；图缺失 → 自动回退；图到了 → 切图片并回调掩膜。
  const flush = async (times = 20) => { for (let i = 0; i < times; i += 1) await Promise.resolve(); };
  {
    const c = mockCtx();
    const r = whale.createWhaleRenderer({ width: 0, height: 0, getContext: () => c.ctx }, {
      width: 300, height: 340, reducedMotion: false,
      loader: {
        readStyle: () => 'vector\n',
        readManifest: () => ({ tail: { ampPx: 2 } }),
        loadImage: () => Promise.resolve(mockImage(384, 256)),
      },
    });
    await flush();
    const s = r.state();
    ok(s.style === 'vector' && s.fallbackReason === 'style-vector' && s.imageReady === false,
      'style.txt=vector → 旧矢量鲸（style-vector）');
    r.render(1000);
    ok(c.calls.fill > 0 && c.calls.drawImage === 0, 'fallback 时仍画旧矢量鲸');
    r.dispose();
  }
  {
    const c = mockCtx();
    const r = whale.createWhaleRenderer({ width: 0, height: 0, getContext: () => c.ctx }, {
      width: 300, height: 340, reducedMotion: false,
      loader: { readStyle: () => '', readManifest: () => null, loadImage: () => Promise.reject(new Error('404')) },
    });
    await flush();
    const s = r.state();
    ok(s.style === 'vector' && s.fallbackReason === 'image-error' && s.imageReady === false,
      '图缺失/加载失败 → 自动回退旧矢量鲸（image-error）');
    r.render(1000);
    ok(c.calls.fill > 0, '自动回退后继续画矢量鲸（不白屏）');
    r.dispose();
  }
  {
    // 假 OffscreenCanvas：让掩膜走读写路径，验证“图片加载后重建掩膜 + onMask 回传”。
    const hadOffscreen = Object.prototype.hasOwnProperty.call(globalThis, 'OffscreenCanvas');
    const prevOffscreen = globalThis.OffscreenCanvas;
    globalThis.OffscreenCanvas = class {
      constructor(w, h) { this.width = w; this.height = h; }
      getContext() {
        const base = { getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }) };
        return new Proxy(base, { get: (target, prop) => (prop in target ? target[prop] : () => {}) });
      }
    };
    try {
      const c = mockCtx();
      const masks = [];
      const r = whale.createWhaleRenderer({ width: 0, height: 0, getContext: () => c.ctx }, {
        width: 300, height: 340, reducedMotion: false,
        loader: {
          readStyle: () => '',
          readManifest: () => ({ tail: { rootX: 0.7, ampPx: 2 }, strips: 12 }),
          loadImage: (url) => (String(url).endsWith('whale-blink.png')
            ? Promise.reject(new Error('no-blink'))
            : Promise.resolve(mockImage(384, 256))),
        },
        onMask: (next) => masks.push(next),
      });
      const initial = r.getHitMask();
      ok(initial && initial.length === 256 * 256, '水彩鲸加载前先回传矢量掩膜（点得动）');
      await flush(30);
      const s = r.state();
      ok(s.style === 'image' && s.imageReady === true && s.fallbackReason === '',
        'whale.png 加载成功 → style=image');
      ok(masks.length === 1 && masks[0] && masks[0].length === 256 * 256,
        `图片加载后重建 alpha 掩膜并回调 onMask（${masks.length} 次）`);
      ok(s.blinkReady === false && s.imageSize && s.imageSize.width === 384, '眨眼帧缺失不阻塞；记录图片尺寸');
      r.render(1000);
      ok(c.calls.drawImage >= 1, '水彩鲸图片被绘制（drawImage）');
      r.dispose();
    } finally {
      if (hadOffscreen) globalThis.OffscreenCanvas = prevOffscreen;
      else delete globalThis.OffscreenCanvas;
    }
  }
}

process.exit(failures === 0 ? 0 : 1);
