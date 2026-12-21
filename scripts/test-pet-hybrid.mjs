#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * P70-S5：桌宠混合后端（Live2D 实时层 + 帧包动作层）契约/纯逻辑/协调器回归。
 *
 * 覆盖：
 *  - lib/pet-config.js：schema 2 的 hybrid 段归一（旧皮肤缺省、动作路由、方向/表情/口型开关、
 *    每层对齐夹紧）；settings 接受 hybrid；pickSkinBackend 在 hybrid/auto/frame/live2d 下不返回空。
 *  - live2d-engine：`Group#Index` 解析（确定性动作）；frame-engine：每层对齐纯函数。
 *  - hybrid-engine（注入假引擎，不碰 DOM/Electron）：
 *      启动待机走 Live2D 且拒绝多条随机 Idle；walk→帧包；回 idle→Live2D；one-shot 结束自动回；
 *      hold 结束回；表情/口型/5 方向；掩膜按当前层回传；暂停/减少动画；跨层淡入淡出；
 *      Live2D 创建失败/Idle 不确定/运行中渲染失败 → 帧包；帧动作解码失败/加载超时 → Live2D；
 *      两层都失败 → 抛错（调用方再退 mesh/占位）；对齐参数原样传给两层。
 *  - 源码接线：character.html 脚本顺序、character.js 的 hybrid 分支、main.js 的 hybrid 读取/下发/
 *    Core opt-in/口型/表情/自检钩子、lib/routes/pet.js、live2d/frame 引擎的加法能力。
 *
 * 运行：node scripts/test-pet-hybrid.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  normalizeSkinManifest, normalizePetSettings, pickSkinBackend, PET_SKIN_BACKENDS,
} from '../plugins/dsh-genzai-sim-agi/lib/pet-config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const RENDERER = path.join(PET_APP, 'src', 'renderer');
const require = createRequire(import.meta.url);
const live2dEngine = require(path.join(RENDERER, 'engine', 'live2d-engine.js'));
const frameEngine = require(path.join(RENDERER, 'frame-engine.js'));
const hybridEngine = require(path.join(RENDERER, 'engine', 'hybrid-engine.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else { failures += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ── 1. 皮肤契约：hybrid 段归一（兼容旧皮肤）──────────────────────────────
function baseSkin(extra = {}) {
  return {
    schema: 2,
    id: 'p70-contract',
    name: 'P70 混合契约',
    version: '1.0.0',
    license: { name: 'test', commercialUse: false, attribution: 'test attribution text', sources: [] },
    backends: { frame: { pack: 'genzai-whale' }, live2d: { model3: 'model.model3.json', scale: 1 } },
    ground: { feetOffset: null, modelHeight: 340 },
    hit: { maskSize: 256, parts: ['head', 'body'] },
    actions: {
      idle: { frame: 'idle', live2d: 'Idle#6' },
      walk: { frame: 'walk', live2d: 'Idle#7' },
      work: { frame: 'idle', live2d: 'Idle#6' },
    },
    expressions: { smile: '微笑' },
    transition: { ms: 120, style: 'fade' },
    fallback: 'frame',
    ...extra,
  };
}

{
  const old = normalizeSkinManifest(baseSkin());
  ok(old.ok === true, '旧皮肤（无 hybrid 段）仍然合法', old.errors.join('|'));
  ok(old.skin.hybrid && old.skin.hybrid.actions.idle === 'live2d' && old.skin.hybrid.actions.walk === 'frame',
    '旧皮肤 hybrid 缺省：idle→Live2D，其余动作→帧包');
  ok(old.skin.hybrid.directions === 'live2d' && old.skin.hybrid.expressions === 'live2d' && old.skin.hybrid.mouth === 'live2d',
    '方向/表情/口型默认 live2d（可逐项改）');
  ok(old.skin.hybrid.align.frame.scale === 1 && old.skin.hybrid.align.live2d.y === 0, '每层对齐默认 1/0/0');

  const custom = normalizeSkinManifest(baseSkin({
    hybrid: {
      actions: { idle: 'frame', walk: 'live2d', work: 'nope', unknownAction: 'frame' },
      directions: 'frame',
      expressions: 'off',
      mouth: 'frame',
      align: { frame: { scale: 0.9, x: 1.5, y: -2 }, live2d: { scale: 9, x: 999, y: -999 } },
    },
  }));
  ok(custom.ok === true, '带 hybrid 段的皮肤合法', custom.errors.join('|'));
  ok(custom.skin.hybrid.actions.idle === 'frame' && custom.skin.hybrid.actions.walk === 'live2d'
    && custom.skin.hybrid.actions.work === 'frame', '动作路由逐项覆盖，非法 route 回默认');
  ok(!Object.prototype.hasOwnProperty.call(custom.skin.hybrid.actions, 'unknownAction'),
    'hybrid.actions 里的未知语义不进入路由表');
  ok(custom.skin.hybrid.directions === 'frame' && custom.skin.hybrid.expressions === 'off' && custom.skin.hybrid.mouth === 'frame',
    '方向/表情/口型开关逐项保留（frame/off）');
  ok(custom.skin.hybrid.align.frame.scale === 0.9 && custom.skin.hybrid.align.frame.x === 1.5
    && custom.skin.hybrid.align.frame.y === -2, '对齐偏移按实数保留（像素）');
  ok(custom.skin.hybrid.align.live2d.scale === 2 && custom.skin.hybrid.align.live2d.x === 240
    && custom.skin.hybrid.align.live2d.y === -240, '对齐 scale/x/y 夹紧到 0.3–2 / ±240');
  const routed = normalizeSkinManifest(baseSkin({
    hybrid: {
      expressions: 'live2d',
      expressionRoutes: { thinking: 'frame', think: 'frame', smile: 'live2d', bad: 'nope', mystery: 'frame' },
    },
  }));
  ok(routed.ok === true && routed.skin.hybrid.expressionRoutes.thinking === 'frame'
    && routed.skin.hybrid.expressionRoutes.think === 'frame'
    && routed.skin.hybrid.expressionRoutes.smile === 'live2d', 'hybrid.expressionRoutes 逐项保留（thinking→frame）');
  ok(!Object.prototype.hasOwnProperty.call(routed.skin.hybrid.expressionRoutes, 'bad')
    && !Object.prototype.hasOwnProperty.call(routed.skin.hybrid.expressionRoutes, 'mystery'),
    'expressionRoutes 非法值/未知语义被忽略（不拒皮肤）');
  const badMode = normalizeSkinManifest(baseSkin({ hybrid: { directions: 'evil', expressions: 42, mouth: null } }));
  ok(badMode.ok === true && badMode.skin.hybrid.directions === 'live2d'
    && badMode.skin.hybrid.expressions === 'live2d' && badMode.skin.hybrid.mouth === 'live2d',
    '非法方向/表情/口型 → 回默认 live2d（不拒皮肤）');

  const settings = normalizePetSettings({ skin: { id: 'p70-contract', backend: 'hybrid', transitionMs: 150 } });
  ok(settings.skin.backend === 'hybrid' && settings.skin.id === 'p70-contract', 'settings.skin.backend 接受 hybrid');
  ok(PET_SKIN_BACKENDS.join(',') === 'auto,frame,live2d,hybrid', 'PET_SKIN_BACKENDS 加 hybrid（旧值顺序不变）');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: true, live2dReady: true }) === 'hybrid', 'pick：hybrid 两层就绪 → hybrid');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: true, live2dReady: false }) === 'frame', 'pick：hybrid 缺模型 → frame');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: false, live2dReady: true }) === 'live2d', 'pick：hybrid 缺帧包 → live2d');
  ok(pickSkinBackend({ pref: 'hybrid', frameReady: false, live2dReady: false }) === 'mesh', 'pick：hybrid 两层都缺 → mesh');
  ok(pickSkinBackend({ pref: 'auto', frameReady: true, live2dReady: true }) === 'frame', 'pick：auto 仍帧包优先（默认行为不变）');
}

// ── 2. 纯逻辑：动作引用 / 对齐 ───────────────────────────────────────────
{
  const ref = live2dEngine.parseMotionRef('Idle#6');
  ok(ref && ref.group === 'Idle' && ref.index === 6 && ref.ref === 'Idle#6', 'parseMotionRef：Idle#6 → group+index（0 起始）');
  const plain = live2dEngine.parseMotionRef('Idle');
  ok(plain && plain.group === 'Idle' && plain.index === null, 'parseMotionRef：纯 group 保持旧语义（index=null）');
  ok(live2dEngine.parseMotionRef('Idle#') === null && live2dEngine.parseMotionRef('Idle#x') === null
    && live2dEngine.parseMotionRef('#1') === null && live2dEngine.parseMotionRef('Idle#-1') === null
    && live2dEngine.parseMotionRef('') === null, 'parseMotionRef：非法引用返回 null');

  const rect = frameEngine.fitRect({ x: 0, y: 0, w: 640, h: 720 }, 300, 340, 1);
  const same = frameEngine.alignRect(rect, frameEngine.normalizeAlign({ scale: 1, x: 0, y: 0 }), 300, 340);
  ok(same === rect, 'alignRect：缺省 1/0/0 返回原 rect（旧像素输出不变）');
  const aligned = frameEngine.alignRect(rect, frameEngine.normalizeAlign({ scale: 1.2, x: 4, y: -10 }), 300, 340);
  ok(Math.abs(aligned.width - rect.width * 1.2) < 1e-6 && Math.abs(aligned.height - rect.height * 1.2) < 1e-6,
    'alignRect：scale 绕内容区中心缩放');
  ok(Math.abs(aligned.left - ((300 - rect.width * 1.2) / 2 + 4)) < 1e-6
    && Math.abs(aligned.top - ((340 - rect.height * 1.2) / 2 - 10)) < 1e-6, 'alignRect：x/y 是内容区像素偏移');
  const clamped = frameEngine.normalizeAlign({ scale: 99, x: 9999, y: -9999 });
  ok(clamped.scale === 2 && clamped.x === 240 && clamped.y === -240, 'normalizeAlign：scale/x/y 夹紧');
  const liveAdj = hybridEngine.normalizeAlign({ scale: 0.5, x: 3, y: 4 });
  ok(liveAdj.scale === 0.5 && liveAdj.x === 3 && liveAdj.y === 4, 'hybrid normalizeAlign 同口径');

  const actions = { idle: { frame: 'idle', live2d: 'Idle#6' }, walk: { frame: 'walk', live2d: 'Idle#7' } };
  const cfg = hybridEngine.normalizeHybridConfig({ actions: { walk: 'live2d' } }, actions);
  ok(cfg.actions.idle === 'live2d' && cfg.actions.walk === 'live2d', 'hybrid normalizeHybridConfig：缺省 idle→live2d、覆盖生效');
  const routedConfig = hybridEngine.normalizeHybridConfig({
    expressionRoutes: { thinking: 'frame', think: 'off', evil: 'nope' },
  }, actions);
  ok(routedConfig.expressionRoutes.thinking === 'frame' && routedConfig.expressionRoutes.think === 'off'
    && !Object.prototype.hasOwnProperty.call(routedConfig.expressionRoutes, 'evil'),
    'hybrid normalizeHybridConfig：expressionRoutes 值只留 live2d/frame/off');
  const routeIdle = hybridEngine.resolveHybridRoute(cfg, 'idle', actions);
  const routeWalk = hybridEngine.resolveHybridRoute(cfg, 'walk', actions);
  ok(routeIdle.route === 'live2d' && routeIdle.live2dRef === 'Idle#6', 'route：idle 带 live2d 引用 Idle#6');
  ok(routeWalk.route === 'live2d' && routeWalk.frameId === 'walk', 'route：显式 live2d 仍保留帧包映射供回退');
}

// ── 3. 协调器：注入假引擎（不碰 DOM/Electron）────────────────────────────
const MANIFEST = {
  schema: 1,
  actions: [
    { id: 'idle', file: 'idle.webm', loop: true },
    { id: 'walk', file: 'walk.webm', loop: true },
    { id: 'stretch', file: 'stretch.webm', oneShot: true },
    { id: 'pat', file: 'pat.webm', loop: true },
    { id: 'talk', file: 'talk.webm', loop: true },
    { id: 'idle-left', file: 'idle-left.webm', loop: true },
    { id: 'expr-smile', file: 'expr-smile.webm', loop: true },
    { id: 'expr-thinking', file: 'expr-thinking.webm', loop: true },
  ],
  expressions: { smile: 'expr-smile', thinking: 'expr-thinking' },
};
const ACTIONS = {
  idle: { frame: 'idle', live2d: 'Idle#6' },
  walk: { frame: 'walk', live2d: 'Idle#7' },
  stretch: { frame: 'stretch', live2d: '' },
  pat: { frame: 'pat', live2d: 'Idle#11' },
  talk: { frame: 'talk', live2d: '' },
};

function harness(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const calls = {
    liveActions: [], liveExpressions: [], liveClears: 0, liveDirections: [], livePoses: [],
    frameActions: [], framePaused: [], frameVariants: [], masks: [], reports: [], errors: [], fallbacks: [],
    liveOptions: null, frameOptions: null,
  };
  const state = {
    clock: opts.clock === undefined ? 1000 : opts.clock,
    liveMask: new Uint8Array([1]),
    frameMask: new Uint8Array([2]),
    liveHit: true,
    frameHit: true,
    idleInfo: opts.idleInfo || { ok: true, deterministic: true, ref: 'Idle#6', group: 'Idle', index: 6, count: 20 },
    liveRenderError: false,
    liveFailPlay: false,
    frameActionReady: true,
    frameIdleReady: true,
    frameReducedMotion: false,
    liveReducedMotion: false,
    liveDisposed: false,
    frameDisposed: false,
    liveRenders: 0,
    frameRenders: 0,
    liveOpt: null,
    frameOpt: null,
  };

  function fakeFrame(_canvas, frameOptions) {
    calls.frameOptions = frameOptions;
    state.frameOpt = frameOptions;
    let current = 'idle';
    let oneShotNow = false;
    let paused = false;
    return {
      setAction(name, actionOpts) {
        calls.frameActions.push({ name, options: actionOpts });
        const meta = MANIFEST.actions.find((item) => item.id === name);
        if (!meta) return { ok: false, code: 'FRAME_ACTION_UNKNOWN', action: current, changed: false };
        current = name;
        oneShotNow = meta.oneShot === true;
        return { ok: true, action: name, changed: true, oneShot: oneShotNow };
      },
      setPaused(value) { paused = value === true; calls.framePaused.push(paused); },
      setScale() {},
      setOpacity() {},
      setReducedMotion(value) { state.frameReducedMotion = value === true; },
      render() { state.frameRenders += 1; return true; },
      hitTest() { return state.frameHit; },
      regionAt() { return 'body'; },
      getHitMask() { return state.frameMask; },
      getIdleVariants() { return { front: 'idle', left: 'idle-left' }; },
      setIdleVariant(direction, variantOpts) {
        calls.frameVariants.push({ direction, options: variantOpts });
        return { ok: true, variant: direction, changed: true, from: 'front', loads: 1, blobs: 0 };
      },
      getMetrics() {
        return {
          backend: 'frame', action: current, oneShot: oneShotNow, ended: 0, switches: 1,
          idleVariant: 'front', idleVariants: { front: 'idle', left: 'idle-left' },
          variantLoads: 1, variantBlobs: 0, mask: true, maskError: '',
          reducedMotion: state.frameReducedMotion === true,
          video: { idle: { ready: state.frameIdleReady }, action: { ready: state.frameActionReady } },
        };
      },
      dispose() { state.frameDisposed = true; },
      _paused() { return paused; },
    };
  }

  function fakeLive2d(_canvas, liveOptions) {
    calls.liveOptions = liveOptions;
    state.liveOpt = liveOptions;
    let motion = '';
    let expression = '';
    let direction = 'front';
    return {
      setPose(pose) { calls.livePoses.push(pose); },
      playAction(name) {
        calls.liveActions.push(name);
        const ref = liveOptions.motions && liveOptions.motions[name];
        if (state.liveFailPlay || !ref) return false;
        motion = name === 'idle' ? ref : name;
        return true;
      },
      setExpression(name) { expression = String(name); calls.liveExpressions.push(expression); return true; },
      clearExpression() { expression = ''; calls.liveClears += 1; return true; },
      setDirection(next) { direction = String(next); calls.liveDirections.push(direction); return liveOptions.headTurn === true; },
      setPointer() {},
      setScale() {},
      setOpacity() {},
      setReducedMotion(value) { state.liveReducedMotion = value === true; },
      render() {
        state.liveRenders += 1;
        if (state.liveRenderError) {
          state.liveRenderError = false;
          liveOptions.onError(new Error('mock live2d render error'), false);
          return false;
        }
        return true;
      },
      hitTest() { return state.liveHit; },
      getHitMask() { return state.liveMask; },
      getMotionInfo(name) {
        if (name === 'idle') return state.idleInfo;
        return { ok: true, deterministic: true };
      },
      getEyeOpen() { return 0.8; },
      getMetrics() {
        return {
          backend: 'live2d', motion, expression, modelWidth: 1024, modelHeight: 1024,
          blinkDisabled: false, reducedMotion: state.liveReducedMotion === true,
          direction, headTurn: liveOptions.headTurn === true,
        };
      },
      getDebug() { return { motion, expression, direction, params: [] }; },
      dispose() { state.liveDisposed = true; },
    };
  }

  const frameCanvas = { style: {} };
  const live2dCanvas = { style: {} };
  const handle = hybridEngine.createCharacter({
    frameCanvas,
    live2dCanvas,
    frame: opts.noFrame ? null : { manifest: MANIFEST, baseUrl: 'mock://', width: 300, height: 340 },
    live2d: opts.noLive2d ? null : { enabled: true, settingsUrl: 'mock.model3.json', coreUrl: 'mock', vendorBase: 'mock' },
    actions: ACTIONS,
    hybrid: opts.hybrid || {},
    transitionMs: opts.transitionMs === undefined ? 0 : opts.transitionMs,
    reducedMotion: false,
    scale: 1,
    opacity: 1,
    now: () => state.clock,
    onMask: (mask, layer) => calls.masks.push({ mask, layer }),
    onActionChange: (report) => calls.reports.push(report),
    onError: (error, layer, detail) => calls.errors.push({ message: String(error && error.message || error), layer, detail: detail || null }),
    onFallback: (info) => calls.fallbacks.push(info),
    frameFactory: opts.frameFactory || fakeFrame,
    live2dFactory: opts.live2dFactory || fakeLive2d,
  });
  return { handle, state, calls, canvas: { frameCanvas, live2dCanvas } };
}

async function section(name, fn) {
  console.log(`\n## ${name}`);
  try {
    await fn();
  } catch (error) {
    failures += 1;
    console.error(`❌ ${name} 异常：${String(error && error.stack || error)}`);
  }
}

await section('协调器：启动/待机/切层/回层', async () => {
  const h = harness();
  const handle = await h.handle;
  try {
    ok(handle.getBackend() === 'hybrid', 'getBackend = hybrid');
    const metrics = handle.getMetrics();
    ok(metrics.activeLayer === 'live2d' && metrics.backend === 'hybrid', '启动默认前台是 Live2D 层');
    ok(h.calls.liveActions.includes('idle'), '启动就播放确定性 idle（不是等随机 Idle）');
    ok(metrics.motion === 'Idle#6', 'metrics.motion 是确定性引用 Idle#6（不是裸 Idle）');
    ok(h.calls.liveOptions.idleMotionGroup === '__hybrid_no_random_idle__',
      '传给 live2d 的 idleMotionGroup 是哨兵组：SDK 不会随机待机');
    ok(h.calls.liveOptions.motions && h.calls.liveOptions.motions.idle === 'Idle#6', 'live2d 动作表带 idle→Idle#6');
    ok(h.calls.liveOptions.headTurn === true, '方向策略 live2d → 打开 headTurn');
    ok(h.calls.framePaused[h.calls.framePaused.length - 1] === true, 'Live2D 在台时帧包层暂停（省解码）');
    ok(h.calls.frameOptions.onActionChange && h.calls.frameOptions.onError, '帧包层的报告/错误回调已接');
    ok(handle.hitTest(0.5, 0.5) === true, '命中委托当前层（live2d）');

    ok(handle.perform('walk', { force: true, reason: 'test' }) === true, 'perform(walk) 成功');
    ok(handle.getMetrics().activeLayer === 'frame', 'walk 路由到帧包层');
    ok(h.calls.frameActions.some((item) => item.name === 'walk'), '帧包 setAction(walk) 被调用');
    ok(h.calls.framePaused.includes(false), '切到帧包前先解除暂停');
    handle.render(h.state.clock);
    ok(h.state.frameRenders > 0, '渲染循环画帧包层');
    handle.getHitMask();
    ok(h.calls.masks.length >= 1 && h.calls.masks[h.calls.masks.length - 1].layer === 'frame',
      '切层后命中掩膜回传的是帧包层');

    ok(handle.perform('idle', { force: true, reason: 'test' }) === true, 'perform(idle) 成功');
    ok(handle.getMetrics().activeLayer === 'live2d', 'idle 回 Live2D 层');
    ok(handle.getMetrics().motion === 'Idle#6', '回层后重新播确定性 idle');
    ok(h.calls.framePaused[h.calls.framePaused.length - 1] === true, '回 Live2D 后帧包层暂停');
    handle.render(h.state.clock);
    handle.getHitMask();
    const lastMask = h.calls.masks[h.calls.masks.length - 1];
    ok(lastMask && lastMask.layer === 'live2d', '回层后掩膜切回 Live2D 层');
  } finally {
    handle.dispose();
  }
  ok(h.state.frameDisposed && h.state.liveDisposed, 'dispose 释放两层');
});

await section('协调器：one-shot 自动回 / hold 回 / 取消动作', async () => {
  const h = harness();
  const handle = await h.handle;
  try {
    ok(handle.perform('stretch', { force: true, reason: 'test' }) === true, 'perform(stretch) 成功');
    ok(handle.getMetrics().activeLayer === 'frame', 'one-shot 先走帧包层');
    ok(handle.getMetrics().oneShot === true, '帧包报告 one-shot');
    h.state.frameOpt.onActionChange({ backend: 'frame', action: 'idle', home: 'idle', oneShot: false, reason: 'ended', ended: 1 });
    ok(handle.getMetrics().activeLayer === 'live2d', 'one-shot 播完（ended）自动回 Live2D 待机');
    ok(h.calls.reports.some((report) => report.action === 'idle' && report.layer === 'live2d' && /frame-ended/.test(report.reason)),
      '回层会发一条 action=idle 的合成报告（主进程不用等随机 Idle）');

    ok(handle.perform('pat', { force: true, holdMs: 25 }) === true, 'perform(pat, holdMs=25) 成功');
    ok(handle.getMetrics().activeLayer === 'frame', 'hold 动作先在帧包层');
    await sleep(60);
    ok(handle.getMetrics().activeLayer === 'live2d', 'hold 到点自动回 Live2D（循环动作也有结束点）');

    ok(handle.perform('walk', { force: true }) === true, '再次进帧包 walk');
    h.state.frameOpt.onError(new Error('mock frame decode error'));
    ok(handle.getMetrics().activeLayer === 'live2d', '帧动作解码失败 → 回 Live2D 待机');
    ok(handle.getMetrics().fallbackReason === 'frame-action-failed', '记录回退原因 frame-action-failed');
  } finally {
    handle.dispose();
  }
});

await section('协调器：表情/口型/5 方向/暂停/减少动画', async () => {
  const h = harness();
  const handle = await h.handle;
  try {
    ok(handle.setExpression('smile', { holdMs: 25 }) === true, 'setExpression(smile) 成功');
    ok(h.calls.liveExpressions.includes('smile'), 'Live2D 层收到语义表情（映射在引擎/皮肤表，不在协调器写死）');
    await sleep(60);
    ok(h.calls.liveClears >= 1, '表情 hold 到点清掉，不叠加到下一相位');

    handle.setTalking(true);
    handle.setPose({ gaze: { x: 0, y: 0 }, mouth: 0, blink: 0 });
    const talkingPose = h.calls.livePoses[h.calls.livePoses.length - 1];
    ok(talkingPose && talkingPose.mouth > 0.2, '说话时嘴型参数被驱动（口型走 Live2D 参数）');
    handle.setTalking(false);
    handle.setPose({ gaze: { x: 0, y: 0 }, mouth: 0, blink: 0 });
    const idlePose = h.calls.livePoses[h.calls.livePoses.length - 1];
    ok(idlePose && idlePose.mouth === 0, '不说话时嘴回到 0');

    ok(handle.setDirection('left') === true && h.calls.liveDirections[h.calls.liveDirections.length - 1] === 'left',
      'setDirection(left) → live2d.setDirection(left)');
    ok(handle.getMetrics().direction === 'left', 'metrics 记录当前方向');
    ok(handle.setDirection('front') === true, 'setDirection(front) 收回头部');

    handle.setPaused(true);
    ok(handle.render(h.state.clock) === false, '暂停时 render 不出帧');
    handle.setPaused(false);
    ok(handle.render(h.state.clock) === true, '恢复后可渲染');

    handle.setReducedMotion(true);
    ok(handle.getMetrics().reducedMotion === true && h.state.frameReducedMotion && h.state.liveReducedMotion,
      '减少动画同时传给两层');
    handle.setReducedMotion(false);
    ok(handle.getMetrics().reducedMotion === false, '可恢复动画');
  } finally {
    handle.dispose();
  }
});

await section('协调器：跨层淡入淡出与对齐参数', async () => {
  const h = harness({
    transitionMs: 120,
    hybrid: { align: { frame: { scale: 0.9, x: 1, y: -2 }, live2d: { scale: 1.2, x: 3, y: 4 } } },
  });
  const handle = await h.handle;
  try {
    ok(h.calls.frameOptions.align && h.calls.frameOptions.align.scale === 0.9 && h.calls.frameOptions.align.x === 1
      && h.calls.frameOptions.align.y === -2, 'hybrid.align.frame 原样传给帧包引擎');
    ok(h.calls.liveOptions.align && h.calls.liveOptions.align.scale === 1.2 && h.calls.liveOptions.align.x === 3
      && h.calls.liveOptions.align.y === 4, 'hybrid.align.live2d 原样传给 Live2D 引擎');
    ok(handle.perform('walk', { force: true }) === true, '淡入淡出测试：perform(walk)');
    ok(handle.getMetrics().fading === true, '切层立刻进入 fading');
    h.state.clock += 60;
    handle.render(h.state.clock);
    const mid = handle.getMetrics();
    ok(mid.fading === true && mid.activeLayer === 'frame', '过渡中仍是目标层状态但还在淡化');
    ok(String(h.canvas.frameCanvas.style.opacity) !== '1' && String(h.canvas.live2dCanvas.style.opacity) !== '1',
      '过渡中两层都被渲染且 alpha 在 0–1 之间');
    h.state.clock += 120;
    handle.render(h.state.clock);
    ok(handle.getMetrics().fading === false, '到点结束淡入淡出');
    ok(h.canvas.frameCanvas.style.opacity === '1' && h.canvas.live2dCanvas.style.display === 'none',
      '结束后只显示目标层（Live2D canvas 收掉）');
  } finally {
    handle.dispose();
  }
});

await section('协调器：Live2D 失败/随机 Idle 兜底 → 帧包', async () => {
  {
    const h = harness({ live2dFactory: async () => { throw new Error('mock model load failed'); } });
    const handle = await h.handle.catch((error) => ({ error }));
    ok(handle && !handle.error && handle.getBackend() === 'hybrid', 'Live2D 创建失败仍返回混合句柄（不抛给调用方）');
    if (handle && !handle.error) {
      ok(handle.getMetrics().activeLayer === 'frame', 'Live2D 失败 → 帧包待机');
      ok(handle.getMetrics().fallbackReason === 'live2d-create-failed', '记录 live2d-create-failed');
      ok(h.calls.frameActions.some((item) => item.name === 'idle'), '帧包层播 idle');
      handle.dispose();
    }
  }
  {
    // G0 关键坑：旧导出 Idle group 混入 20 条，直接当待机会随机播。必须拒收。
    const h = harness({ idleInfo: { ok: true, deterministic: false, ref: 'Idle', group: 'Idle', index: null, count: 20 } });
    const handle = await h.handle;
    ok(handle.getMetrics().activeLayer === 'frame', 'Live2D idle 不确定（多条 Idle group）→ 不拿随机 Idle 当待机，退帧包');
    ok(handle.getMetrics().fallbackReason === 'live2d-idle-ambiguous', '记录 live2d-idle-ambiguous');
    ok(!h.calls.liveActions.includes('idle'), '没有对多条 Idle group 调用随机 idle');
    handle.dispose();
  }
  {
    const h = harness({
      noFrame: true,
      idleInfo: { ok: true, deterministic: false, ref: 'Idle', group: 'Idle', index: null, count: 20 },
    });
    const result = await h.handle.then(() => null).catch((error) => error);
    ok(result instanceof Error && /没有可用层/.test(result.message), '随机 Idle 且无帧包 → 拒绝创建（交给调用方退别的后端）');
  }
  {
    const h = harness();
    const handle = await h.handle;
    h.state.liveRenderError = true;
    handle.render(h.state.clock);
    ok(handle.getMetrics().activeLayer === 'frame', 'Live2D 运行中渲染失败 → 帧包待机');
    ok(handle.getMetrics().fallbackReason === 'live2d-render-failed', '记录 live2d-render-failed');
    handle.dispose();
  }
});

await section('协调器：帧动作加载超时 → Live2D；两层都失败 → 抛错', async () => {
  {
    const h = harness({ clock: 1000 });
    const handle = await h.handle;
    h.state.frameActionReady = false;
    ok(handle.perform('walk', { force: true }) === true, 'perform(walk) 发起');
    h.state.clock = 1000 + 5200;
    handle.render(h.state.clock);
    ok(handle.getMetrics().activeLayer === 'live2d', '帧动作 5s 仍没出帧 → 回 Live2D（不长时间停空帧）');
    ok(handle.getMetrics().fallbackReason === 'frame-action-timeout', '记录 frame-action-timeout');
    handle.dispose();
  }
  {
    const h = harness({
      frameFactory: () => { throw new Error('mock frame engine unavailable'); },
      live2dFactory: async () => { throw new Error('mock live2d unavailable'); },
    });
    const result = await h.handle.then(() => null).catch((error) => error);
    ok(result instanceof Error && /没有可用层/.test(result.message), '两层都失败 → 抛错（character 再退 mesh/占位，不白屏）');
  }
});

await section('协调器：S7 运行中失败（帧动作/待机/两层都挂）', async () => {
  {
    const h = harness();
    const handle = await h.handle;
    ok(handle.perform('walk', { force: true }) === true && handle.getMetrics().activeLayer === 'frame', 'walk 先走帧包');
    h.state.frameOpt.onFailure({ code: 'frame-video-error', layer: 'frame', action: 'walk', role: 'action', reason: 'decode' });
    ok(handle.getMetrics().activeLayer === 'live2d' && handle.getMetrics().fallbackReason === 'frame-action-failed',
      '帧动作 onFailure（解码失败）→ 回 Live2D 待机');
    ok(h.calls.fallbacks.some((item) => item.from === 'frame' && item.to === 'live2d' && item.reason === 'frame-action-failed'),
      '层内回退通知 onFallback(frame→live2d)');
    ok(handle.getMetrics().diagnostics.lastFailure && handle.getMetrics().diagnostics.lastFailure.code === 'frame-video-error',
      '诊断记录事件码（不存错误正文）');
    handle.dispose();
  }
  {
    const h = harness();
    const handle = await h.handle;
    handle.perform('walk', { force: true });
    ok(handle.getMetrics().activeLayer === 'frame', '待机视频坏之前在前台是帧包');
    h.state.frameOpt.onFailure({ code: 'frame-video-error', layer: 'frame', action: 'idle', role: 'idle', reason: 'decode' });
    ok(handle.getMetrics().activeLayer === 'live2d' && handle.getMetrics().fallbackReason === 'frame-idle-failed',
      '帧包待机视频坏 → 帧包层判死并切回 Live2D');
    ok(h.calls.fallbacks.some((item) => item.from === 'frame' && item.to === 'live2d' && item.reason === 'frame-idle-failed'),
      '待机失败也发层内回退通知');
    ok(handle.perform('walk', { force: true }) === true && handle.getMetrics().activeLayer === 'live2d',
      '帧包层判死后不再往坏帧包路由（走 Live2D）');
    handle.dispose();
  }
  {
    const h = harness();
    const handle = await h.handle;
    // 先让 Live2D 层判死（运行中渲染失败 → 帧包顶上），再让帧包待机也坏：两层都不可用 → fatal。
    h.state.liveRenderError = true;
    handle.render(h.state.clock);
    ok(handle.getMetrics().activeLayer === 'frame' && handle.getMetrics().live2dBroken === true,
      'Live2D 运行中渲染失败 → live2dBroken=true 且帧包顶上');
    h.state.frameOpt.onFailure({ code: 'frame-video-error', layer: 'frame', action: 'idle', role: 'idle', reason: 'decode' });
    const metrics = handle.getMetrics();
    ok(metrics.fallbackReason === 'hybrid-no-layer', `两层都不可用记录 hybrid-no-layer（${metrics.fallbackReason || '—'}）`);
    ok(h.calls.errors.some((item) => item.detail && item.detail.fatal === true), '两层都挂 → onError(detail.fatal=true) 交给上层');
    handle.dispose();
  }
  {
    const h = harness({ noFrame: true });
    const handle = await h.handle;
    ok(handle.getMetrics().activeLayer === 'live2d', '只有 Live2D 时先起 Live2D');
    for (let index = 0; index < 3; index += 1) {
      h.state.liveRenderError = true;
      handle.render(h.state.clock);
    }
    ok(h.calls.errors.some((item) => item.detail && item.detail.fatal === true),
      '没有帧包可退：Live2D 连续 3 次渲染失败才判死（不每帧重试风暴）');
    ok(handle.getMetrics().diagnostics.fatal === true, 'getMetrics().diagnostics.fatal=true');
    handle.dispose();
  }
});

await section('协调器：方向/表情/口型回退帧包（skin.hybrid 逐项开关）', async () => {
  {
    const h = harness({ hybrid: { directions: 'frame' } });
    const handle = await h.handle;
    ok(h.calls.liveOptions.headTurn === false, '方向回退帧包时不打开 AngleX/Y（旧 Live2D 参数不被写）');
    ok(handle.setDirection('left') === true, 'setDirection(left) 走帧包方向条');
    ok(h.calls.frameVariants.some((item) => item.direction === 'left'), '帧包 setIdleVariant(left) 被调用');
    ok(handle.getMetrics().activeLayer === 'frame', '方向条显示时前台是帧包层');
    ok(handle.setDirection('front') === true && handle.getMetrics().activeLayer === 'live2d',
      '方向回正 → 回 Live2D 待机');
    handle.dispose();
  }
  {
    const h = harness({ hybrid: { expressions: 'frame' } });
    const handle = await h.handle;
    ok(handle.setExpression('smile', { holdMs: 25 }) === true, '表情回退帧包：setExpression 成功');
    ok(h.calls.frameActions.some((item) => item.name === 'expr-smile'), '用 manifest.expressions 映射到帧包 expr-smile');
    ok(handle.getMetrics().activeLayer === 'frame', '帧包表情显示时前台是帧包层');
    await sleep(60);
    ok(handle.getMetrics().activeLayer === 'live2d', '帧包表情 hold 到点回 Live2D 待机');
    handle.dispose();
  }
  {
    // P70-S5 phase 2：thinking 没有 exp3 → 逐项回落帧包；其它表情仍走 Live2D。
    const h = harness({ hybrid: { expressions: 'live2d', expressionRoutes: { thinking: 'frame' } } });
    const handle = await h.handle;
    ok(handle.setExpression('smile', { holdMs: 20 }) === true
      && h.calls.liveExpressions.includes('smile') && handle.getMetrics().activeLayer === 'live2d',
      'expressionRoutes 未列项仍走 Live2D（smile → live2d）');
    ok(handle.setExpression('thinking', { holdMs: 25 }) === true
      && h.calls.frameActions.some((item) => item.name === 'expr-thinking')
      && handle.getMetrics().activeLayer === 'frame',
      'thinking 逐项回落帧包 expr-thinking');
    await sleep(60);
    ok(handle.getMetrics().activeLayer === 'live2d', '帧包 thinking hold 到点回 Live2D 待机');
    handle.dispose();
  }
  {
    const h = harness({ hybrid: { mouth: 'frame' } });
    const handle = await h.handle;
    handle.setTalking(true);
    ok(handle.getMetrics().activeLayer === 'frame' && h.calls.frameActions.some((item) => item.name === 'talk'),
      '口型回退帧包：说话时播帧包 talk');
    handle.setTalking(false);
    ok(handle.getMetrics().activeLayer === 'live2d', '说完回 Live2D 待机');
    handle.dispose();
  }
  {
    const h = harness({ hybrid: { directions: 'off', expressions: 'off', mouth: 'off' } });
    const handle = await h.handle;
    ok(handle.setDirection('left') === false, 'directions=off：不改方向');
    ok(handle.setExpression('smile', { holdMs: 20 }) === false, 'expressions=off：不设表情');
    handle.setTalking(true);
    handle.setPose({ gaze: { x: 0, y: 0 }, mouth: 0 });
    const pose = h.calls.livePoses[h.calls.livePoses.length - 1];
    ok(pose && pose.mouth === 0, 'mouth=off：说话也不驱动嘴型');
    handle.dispose();
  }
});

await section('协调器：只在一层可用时的启动', async () => {
  {
    const h = harness({ noLive2d: true });
    const handle = await h.handle;
    ok(handle.getMetrics().activeLayer === 'frame', '只有帧包：直接起帧包待机');
    handle.dispose();
  }
  {
    const h = harness({ noFrame: true });
    const handle = await h.handle;
    ok(handle.getMetrics().activeLayer === 'live2d', '只有 Live2D：起确定性 idle（不因缺帧包抛错）');
    handle.dispose();
  }
  {
    const h = harness({ noFrame: true, noLive2d: true });
    const result = await h.handle.then(() => null).catch((error) => error);
    ok(result instanceof Error, '一层都没有 → 抛错');
  }
});

await section('协调器：动作路由可配置（live2d 优先/帧包优先/缺映射回退）', async () => {
  {
    const h = harness({ hybrid: { actions: { walk: 'live2d' } } });
    const handle = await h.handle;
    ok(handle.perform('walk', { force: true }) === true, 'walk 显式路由 live2d：perform 成功');
    ok(handle.getMetrics().activeLayer === 'live2d' && h.calls.liveActions.includes('walk'), 'walk 由 Live2D 层播放');
    handle.dispose();
  }
  {
    const h = harness();
    const handle = await h.handle;
    // 没有皮肤动作映射、也没有 Live2D 动作的语义：不假装成功（不白闪/不乱切）。
    ok(handle.perform('run', { force: true }) === false, '没有映射的动作不假装成功');
    handle.dispose();
  }
});

// ── 4. 源码接线断言（不跑 Electron）───────────────────────────────────────
{
  const html = fs.readFileSync(path.join(RENDERER, 'character.html'), 'utf8');
  const character = fs.readFileSync(path.join(RENDERER, 'character.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(PET_APP, 'src', 'main.js'), 'utf8');
  const live2dSrc = fs.readFileSync(path.join(RENDERER, 'engine', 'live2d-engine.js'), 'utf8');
  const frameSrc = fs.readFileSync(path.join(RENDERER, 'frame-engine.js'), 'utf8');
  const hybridSrc = fs.readFileSync(path.join(RENDERER, 'engine', 'hybrid-engine.js'), 'utf8');
  const routesSrc = fs.readFileSync(path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'lib', 'routes', 'pet.js'), 'utf8');

  ok(html.indexOf('engine/hybrid-engine.js') > 0 && html.indexOf('engine/hybrid-engine.js') < html.indexOf('character.js'),
    'character.html 在 character.js 之前加载 hybrid-engine.js');
  ok(html.indexOf('engine/live2d-engine.js') < html.indexOf('engine/hybrid-engine.js'), 'hybrid 在 live2d 引擎之后加载');
  ok(/function startHybrid\(info\)/.test(character), 'character.js 有 startHybrid');
  ok(/if \(pref === 'hybrid'\)/.test(character) && /hybrid: Boolean\(frameReady && live2dReady/.test(character),
    'character.js 的 pickBackend/availability 接 hybrid');
  ok(/function hybridPerform\(/.test(character) && /character\.perform\(/.test(character), 'character.js 通过 hybrid.perform 路由动作');
  ok(/character\?\.setTalking\?\.\(true\)/.test(character) && /character\?\.setTalking\?\.\(false\)/.test(character),
    'character.js talk-start/end 驱动混合口型');
  ok(/playFrameClip/.test(character) && /hybridDirectionMode/.test(character),
    'character.js 接帧包直翻 clip 与混合方向策略');
  ok(character.includes("backend !== 'live2d' && backend !== 'hybrid'"), 'onExpression 仍保留旧断言子串并能进 hybrid');
  ok(/backend === 'frame' \|\| backend === 'hybrid'/.test(character), 'visibilitychange 暂停也覆盖 hybrid');
  ok(/hybridActiveLayer/.test(character) && /hybridFallbackReason/.test(character)
    && /function formTakenByWhale\(\)\s*\{[\s\S]*?if \(petForm !== 'whale'\) return false;[\s\S]*?startWhaleRenderer\(\);[\s\S]*?return true;/.test(character)
    && (character.match(/if \(formTakenByWhale\(\)\) return (?:false)?;/g) || []).length >= 4,
    'renderer stats 带混合层诊断；异步人形后端晚到不盖鲸鱼（formTakenByWhale 保护 await 后路径）');

  ok(/normalizeHybridConfig\(raw\.hybrid, actions\)/.test(mainJs), 'main readSkinPack 解析 hybrid 段');
  ok(/hybrid: SKIN\.hybrid/.test(mainJs), 'main skinPayload 下发 hybrid 配置');
  ok(/\['auto', 'frame', 'live2d', 'hybrid'\]/.test(mainJs), 'main desiredSkinBackend 接受 hybrid');
  ok(/backend === 'live2d' \|\| backend === 'hybrid'/.test(mainJs), 'main live2dOptIn/ensureCoreForSkin 覆盖 hybrid');
  ok(/backendNow === 'hybrid'/.test(mainJs) && /SKIN\.hybrid\.mouth/.test(mainJs), 'main frameTalkAvailable 支持混合口型');
  // P71-S4：表情按 skin.hybrid 的逐项 route（expressionRoutes → expressions）选层，不再只看全局开关。
  ok(/hybridCfg\.expressionRoutes/.test(mainJs) && /hybridCfg\.expressions/.test(mainJs) && /expression-live2d/.test(mainJs),
    'main expression 指令按 hybrid 逐项路由（expressionRoutes/expressions）走 Live2D');
  ok(/expressionRoutes/.test(mainJs) && /SKIN_EXPRESSION_KEYS/.test(mainJs), 'main 解析 hybrid.expressionRoutes（thinking 逐项回落）');
  const didFinishAt = mainJs.indexOf("characterWindow.webContents.on('did-finish-load'");
  const didFinishBlock = didFinishAt >= 0 ? mainJs.slice(didFinishAt, didFinishAt + 800) : '';
  const formMsgAt = didFinishBlock.indexOf("send('pet:form', petForm)");
  const configMsgAt = didFinishBlock.indexOf("send('pet:config'");
  ok(/runHybridSelfTest/.test(mainJs) && /--hybrid-selftest/.test(mainJs)
    && formMsgAt >= 0 && configMsgAt >= 0 && formMsgAt < configMsgAt,
    'main 有离屏混合自检入口（默认不跑）；did-finish-load 先发 pet:form 再发 config（隐藏态重启不先起异步人形）');
  ok(/function readSkinPack\(skinId\)/.test(mainJs) && /path\.join\(DATA_DIR, 'skins', id\)/.test(mainJs)
    && /skinResolution/.test(mainJs), 'main 皮肤素材路径/诊断按实际 skin id 解析（跨皮肤链）');
  ok(/function applyExpression\(/.test(hybridSrc) && /function expressionModeFor\(/.test(hybridSrc)
    && /EXPRESSION_FRAME_ALIASES/.test(hybridSrc), 'hybrid 引擎支持逐项表情回落与 think→expr-thinking 别名');

  ok(/parseMotionRef/.test(live2dSrc) && /getMotionInfo/.test(live2dSrc), 'live2d 引擎暴露 parseMotionRef/getMotionInfo');
  ok(/model\.motion\(resolved\.group, resolved\.index\)/.test(live2dSrc), 'live2d 引擎用 SDK 的 (group,index) 确定性播放');
  ok(/idleMotionGroup/.test(live2dSrc) && /__hybrid_no_random_idle__/.test(hybridSrc),
    'live2d 引擎支持 idleMotionGroup；hybrid 传哨兵组');
  ok(/getMotionInfo\('idle'\)/.test(hybridSrc) && /deterministic/.test(hybridSrc),
    'hybrid 用 deterministic 判定待机，拒收多条随机 Idle');
  ok(/setDirection\(/.test(live2dSrc) && /ParamAngleX/.test(live2dSrc), 'live2d 引擎支持 5 方向 AngleX/Y');
  ok(/fitScale \* userScale \* modelScale \* align\.scale/.test(live2dSrc)
    && /alignRect\(fitRect\(crop, cssW, cssH, scale\)/.test(frameSrc)
    && /alignRect\(fitRect\(crop, size\.width, size\.height, scale\)/.test(frameSrc),
    '两层引擎都支持每层对齐（画面与掩膜同一套取景）');
  ok(/onMask/.test(hybridSrc) && /switchLayer\(/.test(hybridSrc) && /frame-action-failed/.test(hybridSrc),
    'hybrid 切层回传掩膜，帧动作失败回 Live2D');
  ok(/hybrid:\s*\{/.test(routesSrc) && /PET_SKIN_NO_FRAME/.test(routesSrc), 'routes/pet.js 暴露 hybrid 就绪并校验缺帧包');
  ok(/hybrid\.ready|hybrid: \{/.test(routesSrc), 'GET /skin 返回 hybrid 就绪信息');
}

if (failures > 0) {
  console.error(`\n❌ test-pet-hybrid 失败 ${failures} 项`);
  process.exit(1);
}
console.log('\n✅ test-pet-hybrid 通过');
