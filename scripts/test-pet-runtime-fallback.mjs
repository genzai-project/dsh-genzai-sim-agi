#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-runtime-fallback.mjs —— P70-S7 phase 1：运行中失败回退 / 诊断。
 *
 * 不连宿主、不起 Electron。覆盖：
 *   1. 纯逻辑：失败归一脱敏、严重级别、安全后端选择；
 *   2. 诊断记录器：去重、限频、动作/层熔断、环形缓冲上限；
 *   3. 渲染看门狗：只在连续不出帧超时时报一次；
 *   4. frame-engine（假 DOM + 假 video）：视频错误/play 失败/watchdog 走结构化 onFailure，
 *      不把错误正文/路径带进事件；
 *   5. 宿主 pet-api：菜单上报白名单脱敏（hybrid 字段/运行诊断/未知字段丢弃）；
 *   6. 源码契约：character/main/preload/routes/smoke/UI 的接线与文案。
 *
 * 运行：node scripts/test-pet-runtime-fallback.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PET_APP = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app');
const RENDERER = path.join(PET_APP, 'src', 'renderer');
const require = createRequire(import.meta.url);
const PLUGIN = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi');
const runtime = require(path.join(RENDERER, 'runtime-fallback.js'));
const frames = require(path.join(RENDERER, 'frame-engine.js'));

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else {
    failures += 1;
    console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const base = 1_700_000_000_000;
// 发布隐私门禁会扫“本机用户目录”字面量；运行期仍需这个形状验证脱敏，拼接构造即可。
const FAKE_PROFILE = ['C:', 'Users', 'secret'].join('\\');

// ── 1. 纯逻辑：归一/脱敏/级别/回退目标 ────────────────────────────────────
{
  const dirty = runtime.normalizeFailure({
    code: 'frame-video-error', layer: 'frame', action: 'walk', role: 'action', reason: 'decode',
    backend: 'frame', message: `${FAKE_PROFILE}\\walk.webm token=abc`, path: '/home/u/x', url: 'http://x',
    token: 'secret', at: base,
  }, base + 1);
  ok(dirty.code === 'frame-video-error' && dirty.layer === 'frame' && dirty.action === 'walk' && dirty.reason === 'decode',
    '合法失败事件保留 code/layer/action/reason');
  ok(!('message' in dirty) && !('path' in dirty) && !('url' in dirty) && !('token' in dirty)
    && !JSON.stringify(dirty).includes('secret') && !JSON.stringify(dirty).includes('Users'),
  '失败事件丢弃错误正文/路径/URL/token');
  const weird = runtime.normalizeFailure({
    code: 'x'.repeat(200), layer: '../evil', action: '../../etc/passwd', clip: 'a.webm', reason: 'C:\\secret', backend: 'evil', at: base,
  }, base + 2);
  ok(weird.code === 'runtime-unknown' && weird.layer === 'renderer' && weird.action === '' && weird.clip === ''
    && weird.reason === 'unknown' && weird.backend === '',
  '未知枚举/路径形态动作一律收敛成固定安全值');
  const pub = runtime.publicFailure(dirty);
  ok(Object.keys(pub).sort().join(',') === 'action,at,code,layer,reason', '对外失败事件只有 5 个白名单字段');
  const fb = runtime.normalizeFallback({ from: 'frame', to: 'idle', reason: 'frame-action-failed', action: 'walk', code: 'frame-action-error', at: base }, base + 3);
  ok(fb && fb.from === 'frame' && fb.to === 'idle' && fb.reason === 'frame-action-failed' && fb.action === 'walk',
    '回退事件归一（from→to/原因/动作）');
  ok(runtime.normalizeFallback({ from: 'http://evil', to: 'C:\\x' }, base) === null, '非法回退来源/目标被整条丢弃');

  const level = (input) => runtime.failureLevel(input);
  ok(level({ code: 'frame-video-error', layer: 'frame', action: 'walk', role: 'action', reason: 'decode' }) === 'action',
    '帧动作视频解码失败 = 本层退待机（action）');
  ok(level({ code: 'frame-video-error', layer: 'frame', action: 'idle', role: 'idle', reason: 'decode' }) === 'backend',
    '待机视频坏 = 换后端（backend）');
  ok(level({ code: 'frame-play-failed', layer: 'frame', action: 'idle', role: 'idle', reason: 'not-allowed' }) === 'soft',
    '待机 play 被拒先记 soft（等渲染看门狗再换）');
  ok(level({ code: 'frame-action-timeout', layer: 'frame', action: 'walk', role: 'action', reason: 'timeout' }) === 'action',
    '动作 watchdog 超时 = 退待机');
  ok(level({ code: 'frame-clip-missing', layer: 'frame', action: 'walk', role: 'action', reason: 'missing' }) === 'action',
    'clip 缺失 = 退待机');
  ok(level({ code: 'frame-clip-missing', layer: 'frame', action: 'idle', role: 'idle', reason: 'missing' }) === 'backend',
    '待机 clip 缺失 = 换后端');
  ok(level({ code: 'live2d-render-failed', layer: 'live2d', reason: 'render' }) === 'backend', 'Live2D 渲染失败 = 换后端');
  ok(level({ code: 'hybrid-no-layer', layer: 'hybrid', reason: 'both-layers' }) === 'backend', '混合两层都挂 = 换后端');
  ok(level({ code: 'render-loop-error', layer: 'frame', reason: 'exception' }) === 'backend', '渲染循环抛异常 = 换后端');
  ok(level({ code: 'render-stalled', layer: 'live2d', reason: 'stalled' }) === 'backend', '连续不出帧 = 换后端');
  ok(level({ code: 'frame-play-failed', layer: 'frame', action: 'walk', role: 'action', reason: 'not-allowed' }) === 'action',
    '动作 play 失败 = 退待机');

  ok(runtime.pickRecoveryBackend({ layer: 'frame', current: 'frame', available: { frame: true, live2d: true, mesh: true } }) === 'live2d',
    '纯帧失败：有 Live2D → 退 Live2D');
  ok(runtime.pickRecoveryBackend({ layer: 'frame', current: 'frame', available: { frame: true, live2d: false, mesh: true } }) === 'mesh',
    '纯帧失败且无 Live2D → mesh');
  ok(runtime.pickRecoveryBackend({ layer: 'live2d', current: 'live2d', available: { frame: true, live2d: true } }) === 'frame',
    'Live2D 失败：有帧包 → 退帧包');
  ok(runtime.pickRecoveryBackend({ layer: 'frame', current: 'frame', available: { frame: true } }) === 'placeholder',
    '没有可用层 → placeholder（不白屏）');
  ok(runtime.pickRecoveryBackend({ layer: 'hybrid', current: 'hybrid', available: { frame: true, live2d: true } }) === 'frame',
    '混合失败：先退单层帧包');
  // P70-S5 phase 2：跨皮肤候选顺序与恢复计划（主进程只读文件可用性，目标选择走这里）。
  ok(runtime.skinFallbackOrder('genzai-v4').join(',') === 'genzai-v4'
    && runtime.skinFallbackOrder('genzai-whale').join(',') === 'genzai-whale'
    && runtime.skinFallbackOrder('ds-whale-girl').join(',') === 'ds-whale-girl',
    'P72-S9：旧 aboutme/genzai-whale 回退链已移除；皮肤级只解析请求皮肤自身（当前 pro=genzai-v4，请求缺失由主进程回落当前 pro/placeholder）');
  ok(runtime.skinFallbackOrder('').join(',') === 'genzai-v4', '空请求默认 genzai-v4（当前 pro）');
  ok(runtime.nextSkinId('genzai-v4', 'genzai-v4') === ''
    && runtime.nextSkinId('genzai-whale', 'genzai-whale') === ''
    && runtime.nextSkinId('genzai-v4', 'aboutme') === '', 'nextSkinId 不再沿旧链前进（恒为空，不跨回已归档旧皮肤）');
  const planA = runtime.planRecovery({
    eventCode: 'hybrid-no-layer', layer: 'hybrid', current: 'hybrid',
    available: { frame: true, live2d: true, mesh: true }, nextSkinTarget: 'frame',
  });
  ok(planA.target === 'frame' && planA.crossSkin === true && planA.sameSkinTarget === 'mesh',
    'hybrid 两层都挂 → 跨皮肤目标 frame（不落 mesh）');
  const planB = runtime.planRecovery({
    layer: 'frame', current: 'frame', available: { frame: true, live2d: true, mesh: true }, nextSkinTarget: 'frame',
  });
  ok(planB.target === 'live2d' && planB.crossSkin === false, '本皮肤还有另一层 → 先本皮肤换层（不跨皮肤）');
  const planC = runtime.planRecovery({
    layer: 'frame', current: 'frame', available: { frame: true, live2d: false, mesh: true }, nextSkinTarget: 'frame',
  });
  ok(planC.target === 'frame' && planC.crossSkin === true, '本皮肤没有可用另一层 → 用下一个皮肤目标');
  const planD = runtime.planRecovery({
    layer: 'frame', current: 'frame', available: { frame: true, live2d: false, mesh: true }, nextSkinTarget: '',
  });
  ok(planD.target === 'mesh' && planD.crossSkin === false, '链上没有下一个皮肤 → mesh（不无限重试）');
}

// ── 2. 记录器：去重/限频/熔断/环形缓冲上限 ─────────────────────────────────
{
  const tracker = runtime.createFailureTracker({ maxEvents: 3, dedupeMs: 5000, rateWindowMs: 30000, rateMax: 4,
    retryWindowMs: 30000, retryThreshold: 2, blockMs: 60000 });
  const evt = { code: 'frame-video-error', layer: 'frame', action: 'walk', role: 'action', reason: 'decode' };
  const a = tracker.record(evt, base);
  const b = tracker.record(evt, base + 1000);
  ok(a.accepted === true && b.accepted === false && b.duplicate === true, '同一失败 5 秒内去重（只记一次）');
  ok(tracker.record(evt, base + 6000).accepted === true, '去重窗口过后再记一条');
  const blockedNow = tracker.record(evt, base + 6500);
  ok(blockedNow.duplicate === true && tracker.isBlocked('frame', 'walk', base + 6500) === true,
    '同一动作短时间内重复失败 → 动作熔断（防重试风暴）');
  ok(tracker.isBlocked('frame', 'walk', base + 6500 + 61000) === false, '熔断 60 秒后自动解封');
  tracker.noteSuccess('frame', 'walk');
  ok(tracker.isBlocked('frame', 'walk', base + 7000) === false, '动作成功后清掉该动作熔断');
  const blocked2 = runtime.createFailureTracker();
  blocked2.record({ code: 'render-loop-error', layer: 'live2d', reason: 'exception' }, base);
  blocked2.record({ code: 'render-loop-error', layer: 'live2d', reason: 'exception' }, base + 100);
  blocked2.record({ code: 'live2d-render-failed', layer: 'live2d', reason: 'render' }, base + 200);
  ok(blocked2.isLayerBlocked('live2d', base + 300) === true, '层连续失败 → 层熔断');
  blocked2.noteLayerHealthy('live2d');
  ok(blocked2.isLayerBlocked('live2d', base + 400) === false, 'noteLayerHealthy 清层熔断');

  const rate = runtime.createFailureTracker({ rateMax: 3, rateWindowMs: 30000 });
  let accepted = 0;
  let throttled = 0;
  for (let index = 0; index < 6; index += 1) {
    const result = rate.record({ code: 'frame-action-error', layer: 'frame', action: `a${index}`, role: 'action', reason: 'unknown' }, base + index);
    if (result.accepted) accepted += 1;
    if (result.throttled) throttled += 1;
  }
  ok(accepted === 3 && throttled === 3, `30 秒内最多记 3 条（接受 ${accepted}，限频 ${throttled}）`);

  const buffer = runtime.createFailureTracker({ maxEvents: 3 });
  for (let index = 0; index < 6; index += 1) {
    buffer.record({ code: 'frame-action-error', layer: 'frame', action: `b${index}`, role: 'action', reason: 'unknown' }, base + index * 10);
  }
  const snap = buffer.snapshot(base + 100);
  ok(snap.events.length === 3, `环形缓冲最多 3 条（实际 ${snap.events.length}）`);
  ok(snap.trimmed === 3 && snap.total === 6, '溢出条数被计数（trimmed=3）');
  ok(snap.events.every((item) => Object.keys(item).sort().join(',') === 'action,at,code,layer,reason'),
    '快照里不混入正文/路径字段');
}

// ── 3. 渲染看门狗 ──────────────────────────────────────────────────────────
{
  const dog = runtime.createRenderWatchdog({ stallMs: 5000 });
  ok(dog.update(1000, false, true) === false, '看门狗首帧建立基线不报');
  ok(dog.update(3000, false, true) === false, '未到 5 秒不报');
  ok(dog.update(6000, false, true) === true, '连续 5 秒没出帧报一次');
  ok(dog.update(9000, false, true) === false, '已报过不重复刷');
  ok(dog.update(10000, true, true) === false, '重新出帧复位');
  ok(dog.update(16000, false, true) === true, '再次卡住 5 秒还能报');
  ok(dog.update(17000, false, false) === false, '隐藏/暂停时不报');
  ok(dog.update(18000, true, false) === false && dog.state(18000).reported === 2, '隐藏时出的帧不影响看门狗计数');
}

// ── 4. frame-engine：假 DOM + 假 video 触发结构化失败 ─────────────────────
{
  let videoSeq = 0;
  const videos = [];
  class FakeCtx {
    constructor() { this.globalAlpha = 1; }
    setTransform() {}
    clearRect() {}
    save() {}
    restore() {}
    drawImage() {}
    getImageData(x, y, w, h) { return { data: new Uint8ClampedArray(Math.max(1, w * h * 4)) }; }
  }
  class FakeCanvas {
    constructor() { this.width = 300; this.height = 340; this.ctx = new FakeCtx(); }
    getContext() { return this.ctx; }
  }
  class FakeVideo {
    constructor() {
      this.id = ++videoSeq;
      this.dataset = {};
      this.style = {};
      this.readyState = 4;
      this.videoWidth = 640;
      this.videoHeight = 720;
      this.loop = false;
      this.src = '';
      this.currentTime = 0;
      this.paused = true;
      this.listeners = {};
      this.error = null;
      this.failPlay = false;
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    setAttribute() {}
    removeAttribute(name) { if (name === 'src') this.src = ''; }
    play() {
      if (this.failPlay) {
        const error = new Error('blocked');
        error.name = 'NotAllowedError';
        return Promise.reject(error);
      }
      this.paused = false;
      return Promise.resolve();
    }
    pause() { this.paused = true; }
    load() {}
    remove() {}
  }
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = {
    createElement(tag) {
      if (tag === 'video') {
        const video = new FakeVideo();
        videos.push(video);
        return video;
      }
      return new FakeCanvas();
    },
    body: { appendChild() {} },
    addEventListener() {},
    hidden: false,
  };
  const manifest = {
    schema: 1,
    crop: { x: 0, y: 0, w: 640, h: 720 },
    hit: { maskSize: 32 },
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true },
      { id: 'walk', file: 'walk.webm', loop: true },
      { id: 'click', file: 'click.webm', oneShot: true },
    ],
  };
  const make = (extra = {}) => {
    const before = videos.length;
    const failures = [];
    const legacy = [];
    const character = frames.createCharacter(new FakeCanvas(), {
      manifest, baseUrl: 'pet-pack://pack/', width: 300, height: 340,
      onFailure: (event) => failures.push(event),
      onError: (error) => legacy.push(error),
      ...extra,
    });
    const created = videos.slice(before);
    return { character, failures, legacy, idle: created[0], action: created[1], alt: created[2] };
  };
  const fireError = (video) => { for (const fn of video.listeners.error || []) fn(); };

  {
    const ctx = make();
    ok(ctx.idle.dataset.role === 'idle' && ctx.action.dataset.role === 'action' && ctx.alt.dataset.role === 'idle-variant',
      'frame-engine 三个 video 标了 idle/action/idle-variant 角色');
    ctx.character.setAction('walk', { force: true });
    ok(ctx.action.dataset.action === 'walk', '切到 walk 后 action video 标了动作 id');
    ctx.action.error = { code: 3, message: 'MEDIA_ELEMENT_ERROR: Format error C:\\secret\\walk.webm' };
    fireError(ctx.action);
    const last = ctx.failures[ctx.failures.length - 1];
    ok(last && last.code === 'frame-video-error' && last.layer === 'frame' && last.action === 'walk'
      && last.role === 'action' && last.reason === 'decode', '视频解码失败 → frame-video-error/decode/walk/action');
    ok(ctx.legacy.length === 0, '传了 onFailure 时不再调用旧 onError（不重复上报）');
    ok(!JSON.stringify(ctx.failures).includes('secret') && !JSON.stringify(ctx.failures).includes('Format error'),
      '结构化失败事件不含错误正文/路径');
    ctx.character.setAction('idle', { force: true });
    ctx.action.failPlay = true;
    ctx.character.setAction('walk', { force: true });
    await sleep(10);
    const playFail = ctx.failures[ctx.failures.length - 1];
    ok(playFail && playFail.code === 'frame-play-failed' && playFail.action === 'walk'
      && playFail.role === 'action' && playFail.reason === 'not-allowed', 'play() 被拒 → frame-play-failed/not-allowed');
    ctx.character.dispose();
  }
  {
    const ctx = make({ actionTimeoutMs: 30 });
    ctx.action.readyState = 0;
    ctx.action.videoWidth = 0;
    ctx.character.setAction('walk', { force: true });
    await sleep(70);
    const timeout = ctx.failures.find((item) => item.code === 'frame-action-timeout');
    ok(timeout && timeout.action === 'walk' && timeout.role === 'action' && timeout.reason === 'timeout',
      '动作视频超时没出帧 → frame-action-timeout');
    ctx.character.dispose();
  }
  {
    const ctx = make();
    ctx.idle.error = { code: 2, message: 'network' };
    fireError(ctx.idle);
    const idleFail = ctx.failures[ctx.failures.length - 1];
    ok(idleFail && idleFail.code === 'frame-video-error' && idleFail.action === 'idle' && idleFail.role === 'idle'
      && idleFail.reason === 'network', '待机视频网络错误 → action=idle/role=idle');
    ok(runtime.failureLevel(idleFail) === 'backend', '待机视频错误被判为后端级（要换后端，不是只回待机）');
    ctx.character.dispose();
  }
  {
    // 旧调用方只传 onError 仍能收到可读 Error（向后兼容）。
    const before = videos.length;
    const legacy = [];
    const character = frames.createCharacter(new FakeCanvas(), {
      manifest, baseUrl: 'pet-pack://pack/', width: 300, height: 340,
      onError: (error) => legacy.push(String(error && error.message || error)),
    });
    const created = videos.slice(before);
    const idle = created[0];
    idle.error = { code: 2, message: 'net' };
    for (const fn of idle.listeners.error || []) fn();
    ok(legacy.length === 1 && /视频加载失败/.test(legacy[0]), '只传 onError 的旧调用方仍收到可读错误（兼容）');
    character.dispose();
  }
  {
    // character 侧把 clip 缺失（FRAME_ACTION_UNKNOWN）也接进失败链：源码契约在下面单独断言。
    globalThis.document = undefined;
    globalThis.window = undefined;
  }
}

// ── 5. 宿主 pet-api：上报白名单脱敏 ────────────────────────────────────────
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-pet-runtime-fallback-'));
  if (!tmpDir.startsWith(os.tmpdir())) throw new Error(`临时目录越界：${tmpDir}`);
  try {
    const apiMod = await import(pathToFileURL(path.join(PLUGIN, 'lib', 'pet-api.js')).href);
    const api = apiMod.createPetApiService({
      chat: { token: () => 'a'.repeat(48) },
      stateDir: tmpDir,
      currentDshUrl: 'http://127.0.0.1:1',
      pluginLog: () => {},
    });
    api.setMenuReport({
      backend: 'hybrid',
      skinBackend: 'hybrid',
      hybridActiveLayer: 'live2d',
      hybridFading: true,
      hybridFallbackReason: 'frame-action-failed',
      packId: 'genzai-whale',
      packFallback: true,
      packFallbackReason: 'missing-file',
      skinId: 'genzai-whale',
      runtime: {
        failureCount: 3, fallbackCount: 2, duplicates: 1, throttled: 0, trimmed: 0,
        lastFailure: {
          code: 'frame-video-error', layer: 'frame', action: 'walk', reason: 'decode', at: base,
          message: `${FAKE_PROFILE}\\walk.webm`, path: '/home/u/x', token: 'secret-token', url: 'http://x',
        },
        lastFallback: { from: 'frame', to: 'live2d', reason: 'frame-action-failed', action: 'walk', code: '', at: base + 1 },
        recent: Array.from({ length: 10 }, (_, index) => ({
          code: 'frame-video-error', layer: 'frame', action: `clip${index}`, reason: 'decode', at: base + index,
        })),
      },
      arbitraryExtra: 'should-not-be-copied',
    });
    const report = api.menuReport();
    ok(report.skinBackend === 'hybrid' && report.hybridActiveLayer === 'live2d'
      && report.hybridFallbackReason === 'frame-action-failed', '宿主接受并保留 hybrid 诊断字段');
    ok(report.packId === 'genzai-whale' && report.packFallback === true && report.packFallbackReason === 'missing-file',
      '宿主保留帧包 id/启动回退原因');
    ok(report.runtime && report.runtime.lastFailure && report.runtime.lastFailure.code === 'frame-video-error'
      && report.runtime.lastFailure.action === 'walk' && report.runtime.lastFallback.to === 'live2d',
    '宿主保留运行诊断 lastFailure/lastFallback');
    const text = JSON.stringify(report);
    ok(!text.includes('secret') && !text.includes('http://x') && !text.includes('Users') && !text.includes('/home'),
      '宿主上报脱敏：正文/路径/URL/token 全被丢弃');
    ok(report.runtime.recent.length === 6, `宿主 recent 上限 6 条（实际 ${report.runtime.recent.length}）`);
    ok(!('arbitraryExtra' in report), '未知字段不进 menuReport 状态');

    const bad = api.setMenuReport({
      skinBackend: 'evil', hybridActiveLayer: '../x', runtime: { lastFailure: { code: 'HTTP://evil', layer: 'C:\\x', action: '../secret', reason: 'token=abc' } },
    });
    ok(bad.skinBackend === '' && bad.hybridActiveLayer === '' && bad.runtime.lastFailure === null,
      '宿主对非法 backend/layer/code/action 一律拒绝');
  } catch (error) {
    failures += 1;
    console.error(`❌ 宿主上报用例异常：${String(error?.stack || error)}`);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// ── 5.5 页面文案函数（直接执行 UI 源码里的纯函数）────────────────
{
  const uiSource = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');
  const start = uiSource.indexOf('    const PET_RUNTIME_LAYERS');
  const end = uiSource.indexOf('    function PetTab');
  let view = null;
  try {
    if (start > 0 && end > start) {
      const factory = new Function(`${uiSource.slice(start, end)}; return { petRuntimeDiagView, petSkinFallbackText };`);
      view = factory();
    }
  } catch (error) {
    failures += 1;
    console.error(`❌ 页面文案函数抽取失败：${String(error?.message || error)}`);
  }
  ok(Boolean(view && typeof view.petRuntimeDiagView === 'function'), '页面运行诊断函数可从源码抽出执行');
  if (view) {
    const cases = [
      {
        name: '未启动', info: { running: {} },
        expect: ['还没启动'],
      },
      {
        name: '正常运行（混合 Live2D 层）',
        info: { running: { backend: 'hybrid', activeLayer: 'live2d' } },
        expect: ['运行正常', 'Live2D'],
      },
      {
        name: '帧包动作解码失败 → Live2D',
        info: {
          running: {
            backend: 'hybrid', activeLayer: 'live2d',
            runtime: {
              failureCount: 2, fallbackCount: 1,
              lastFailure: { code: 'frame-video-error', layer: 'frame', action: 'walk', reason: 'decode' },
              lastFallback: { from: 'frame', to: 'live2d', reason: 'frame-action-failed', action: 'walk' },
            },
          },
        },
        expect: ['帧包', '走路', '视频解码失败', '已切到Live2D'],
      },
      {
        name: '帧包动作超时 → 回待机',
        info: {
          running: {
            backend: 'frame', activeLayer: 'frame',
            runtime: {
              failureCount: 1, fallbackCount: 1,
              lastFailure: { code: 'frame-action-timeout', layer: 'frame', action: 'walk', reason: 'timeout' },
              lastFallback: { from: 'frame', to: 'idle', reason: 'frame-action-timeout', action: 'walk' },
            },
          },
        },
        expect: ['帧包', '走路', '动作没加载出来', '已回到待机'],
      },
      {
        name: 'Live2D 渲染失败 → 帧包',
        info: {
          running: {
            backend: 'live2d', activeLayer: 'live2d',
            runtime: {
              failureCount: 1, fallbackCount: 1,
              lastFailure: { code: 'live2d-render-failed', layer: 'live2d', reason: 'render' },
              lastFallback: { from: 'live2d', to: 'frame', reason: 'live2d-render-failed' },
            },
          },
        },
        expect: ['Live2D', '渲染失败', '已切到帧包'],
      },
      {
        name: '混合两层都挂 → 备用形象',
        info: {
          running: {
            backend: 'hybrid', activeLayer: 'live2d',
            runtime: {
              failureCount: 1, fallbackCount: 1,
              lastFailure: { code: 'hybrid-no-layer', layer: 'hybrid', reason: 'both-layers' },
              lastFallback: { from: 'hybrid', to: 'mesh', reason: 'hybrid-no-layer' },
            },
          },
        },
        expect: ['混合', '混合两层都不可用', '已切到备用形象'],
      },
      {
        name: '启动期帧包回退',
        info: { running: { backend: 'frame', packFallback: true } },
        expect: ['帧包不完整', '备用帧包'],
      },
      {
        name: '启动期皮肤回退（无运行失败）',
        info: { running: { backend: 'frame', activeLayer: 'frame', skinFallback: true, activeSkinName: 'GENZAI 原创小鲸鱼' } },
        expect: ['设置的形象不可用', 'GENZAI 原创小鲸鱼', '已自动换用'],
      },
      {
        name: '未知动作/层不暴露内部 id',
        info: {
          running: {
            backend: 'secret-backend-id', activeLayer: 'evil-layer',
            runtime: {
              failureCount: 1, fallbackCount: 1,
              lastFailure: { code: 'frame-video-error', layer: 'evil-layer', action: 'secret-action', reason: 'decode' },
              lastFallback: { from: 'evil-layer', to: 'frame' },
            },
          },
        },
        forbid: ['secret-action', 'evil-layer', 'secret-backend-id', 'frame-video-error'],
        expect: ['某个动作', '视频解码失败'],
      },
    ];
    for (const item of cases) {
      const result = view.petRuntimeDiagView(item.info);
      const text = String(result && result.text || '');
      const hint = String(result && result.hint || '');
      ok(text.length > 0 && text.length <= 80, `页面常显 ≤80 字：${item.name}（${text.length} 字）`);
      ok(item.expect.every((part) => text.includes(part)), `页面文案含「${item.expect.join('/')}」：${item.name}`, text);
      ok(!/P\d{2}|https?:\/\/|[A-Za-z]:\\|\/home\//.test(text), `页面常显无轮次号/URL/路径：${item.name}`);
      for (const banned of item.forbid || []) {
        ok(!text.includes(banned) && !hint.includes(banned), `页面不暴露内部 id「${banned}」：${item.name}`);
      }
      ok(hint.length > 0 && hint.includes('不记'), `问号详情说明脱敏口径：${item.name}`);
    }
    ok(view.petSkinFallbackText('fallback-bad-skin').includes('文件有问题')
      && view.petSkinFallbackText('live2d-model-missing').includes('缺 Live2D 模型')
      && view.petSkinFallbackText('runtime-hybrid-no-layer').includes('运行中出错'),
      '皮肤回退原因文案：坏皮肤/缺模型/运行中出错都是大白话');
  }
}

// ── 6. 源码契约：接线/防重试/接口 ──────────────────────────────────────────
{
  const html = fs.readFileSync(path.join(RENDERER, 'character.html'), 'utf8');
  const character = fs.readFileSync(path.join(RENDERER, 'character.js'), 'utf8');
  const frameSrc = fs.readFileSync(path.join(RENDERER, 'frame-engine.js'), 'utf8');
  const hybridSrc = fs.readFileSync(path.join(RENDERER, 'engine', 'hybrid-engine.js'), 'utf8');
  const mainJs = fs.readFileSync(path.join(PET_APP, 'src', 'main.js'), 'utf8');
  const preload = fs.readFileSync(path.join(PET_APP, 'src', 'preload.cjs'), 'utf8');
  const routes = fs.readFileSync(path.join(PLUGIN, 'lib', 'routes', 'pet.js'), 'utf8');
  const petApi = fs.readFileSync(path.join(PLUGIN, 'lib', 'pet-api.js'), 'utf8');
  const smoke = fs.readFileSync(path.join(PET_APP, 'test', 'smoke.mjs'), 'utf8');
  const ui = fs.readFileSync(path.join(PLUGIN, 'src-ui', '16p-pet.js'), 'utf8');

  ok(html.indexOf('runtime-fallback.js') > 0 && html.indexOf('runtime-fallback.js') < html.indexOf('character.js'),
    'character.html 在 character.js 之前加载 runtime-fallback.js');
  ok(/function reportRuntimeFailure\(/.test(character) && /function requestRuntimeFallback\(/.test(character)
    && /function applyRuntimeFallback\(/.test(character), 'character 有失败上报/请求回退/换后端三件套');
  ok(/onFailure: \(detail\) => handleFrameFailure\(detail\)/.test(character), '纯帧后端接 frame-engine onFailure');
  ok(/function handleLive2dRuntimeError\(/.test(character) && /onError: \(\) => handleLive2dRuntimeError\(\)/.test(character),
    '纯 Live2D 运行中渲染失败接回退');
  ok(/onFallback: \(info\) =>/.test(character) && /onError: \(error, layer, detail\) => handleHybridError\(error, layer, detail\)/.test(character),
    'hybrid 层内回退/致命失败分别上报');
  ok(/api\.runtimeFailure\?\.\(/.test(character) && /api\.onRuntimeFallback\?\.\(/.test(character),
    'renderer 经窄 IPC 上报失败并接收主进程安全后端目标');
  ok(/FRAME_ACTION_BLOCKED/.test(character) && /runtimeTracker\.isBlocked\('frame', actionId, now\)/.test(character),
    '被熔断的动作不再反复喂给坏 clip');
  const catchCall = character.indexOf('handleRenderLoopError();');
  const nextFrameCall = catchCall > 0 ? character.indexOf('requestAnimationFrame(frame);', catchCall) : -1;
  ok(/function handleRenderLoopError\(/.test(character) && /code: 'render-loop-error'/.test(character)
    && catchCall > 0 && nextFrameCall > catchCall, '渲染循环抛异常被捕获且 rAF 继续');
  ok(/renderWatchdog\.update\(at, drew, watching\)/.test(character) && /render-stalled/.test(character),
    'character 有连续不出帧看门狗');
  ok(/runtimeFallbackOverride/.test(character) && /!String\(reason \|\| ''\)\.startsWith\('runtime:'\)/.test(character),
    '运行回退有临时覆盖，设置同步不会立刻拉回坏后端');
  ok(/runtimeFailureCode:/.test(character) && /runtimeFallbackCount/.test(character), 'stats 带运行诊断字段');
  ok(/frame-video-error/.test(frameSrc) && /frame-play-failed/.test(frameSrc) && /frame-action-timeout/.test(frameSrc)
    && /onFailure/.test(frameSrc) && /actionTimeoutMs/.test(frameSrc), 'frame-engine 上报解码/play/watchdog 结构化失败');
  ok(/MEDIA_REASONS/.test(frameSrc) && !/reportFailure\(\{[\s\S]{0,160}?message:/.test(frameSrc),
    'frame-engine 失败事件只带固定原因码（不带 message 字段）');
  ok(/function frameFailure\(/.test(hybridSrc) && /onFallback/.test(hybridSrc) && /emitFatal/.test(hybridSrc)
    && /LIVE2D_FAILURE_LIMIT/.test(hybridSrc), 'hybrid 有结构化失败/层内回退通知/两层都挂的 fatal');
  ok(/actionTimeoutMs: 0/.test(hybridSrc), 'hybrid 关掉 frame-engine 自己的 watchdog（避免重复计时）');
  ok(/ipcMain\.on\('pet:runtime-failure'/.test(mainJs) && /kind === 'fallback'/.test(mainJs)
    && /runtimeFallback\.planRecovery/.test(mainJs), 'main 接收失败/回退事件并决定安全目标');
  ok(/send\('pet:runtime-fallback', \{ target, from: current, code: event\.code, at: now \}\)/.test(mainJs),
    'main 经窄通道下发安全后端目标（启动/回退中不二次触发）');
  ok(/event\.startup === true \|\| event\.recovering === true/.test(mainJs), 'main 跳过启动期/回退中事件的二次回退指令');
  // P72-S9：旧跨皮肤链（genzai-v4→genzai-whale→aboutme）已移除，只保留当前 pro/placeholder 承接。
  ok(/function nextSkinCandidateAfter\(activeId\) \{\s*return null;\s*\}/.test(mainJs) && /runtimeFallback\.skinFallbackOrder/.test(mainJs)
    && /plan\.crossSkin/.test(mainJs),
    'main 皮肤候选只含请求皮肤自身；nextSkinCandidateAfter 返回 null（无旧跨皮肤链），planRecovery 仍可用');
  ok(/if \(skinChanged\) \{[\s\S]{0,1600}?send\('pet:config', \{ settings: rendererSettingsSnapshot\(\), model: rendererModel\(\) \}\)/.test(mainJs)
    && /skinChanged: true/.test(mainJs), '跨皮肤回退先推新 pet:config，再发 skinChanged（renderer 不套旧目标）');
  ok(/function effectiveBackendForActiveSkin\(/.test(mainJs) && /effectiveBackend: effectiveBackendForActiveSkin\(\)/.test(mainJs),
    'main 给实际皮肤算 effectiveBackend（缺模型/跨皮肤时不让 Live2D 落到内置鲸鱼）');
  ok(/if \(REQUESTED_SKIN_ID !== SAFE_PRO_SKIN_ID && SKIN_ID !== SAFE_PRO_SKIN_ID\) return '';/.test(mainJs),
    '当前 pro(genzai-v4 或回落到 genzai-v4) 按自身层解析；其它自定义皮肤走 renderer 原规则（无旧内置鲸鱼模型）');
  ok(/requestedKey !== LAST_REQUESTED_SKIN_KEY/.test(mainJs) && /resolveSkinContext\(requestedId, \{ reason: 'settings' \}\)/.test(mainJs),
    'main 只在用户改皮肤/后端时重走请求皮肤链（运行回退不被设置同步拉回）');
  ok(/setInterval\(\(\) => \{ void refreshHostSettings\(true\); \}, 5000\)/.test(mainJs),
    'main 每 5 秒拉一次宿主设置（页面换皮肤/后端真能热应用）');
  ok(/function resolveSkinContext\(/.test(mainJs) && /requestedSkinId:/.test(mainJs) && /activeSkinId:/.test(mainJs)
    && /skinFallback:/.test(mainJs) && /skinFallbackReason:/.test(mainJs),
    'main 区分请求皮肤/实际皮肤并上报回退原因（不改写设置）');
  ok(/if \(changed\) \{[\s\S]{0,340}?switchBackendTo\(pickBackend\(model\), 'model-changed', \{ force: true \}\)/.test(character)
    && /payload\.skinChanged === true/.test(character) && /effectiveBackendPref/.test(character),
    'renderer 换 model 后强制重建，跨皮肤回退不套旧皮肤目标');
  ok(/requestedSkinId: String\(report\?\.requestedSkinId/.test(routes) && /activeSkinId: String\(report\?\.activeSkinId/.test(routes)
    && /skinFallback: report\?\.skinFallback/.test(routes), 'routes/pet.js 把实际皮肤/回退原因暴露给页面');
  ok(/requestedSkinId: str\(src\.requestedSkinId/.test(petApi) && /activeSkinName: str\(src\.activeSkinName/.test(petApi)
    && /skinFallback: src\.skinFallback === true/.test(petApi), 'pet-api 白名单接收实际皮肤/回退原因');
  ok(/installedSkins: installedSkinList\(\)/.test(routes) && /function installedSkinList\(/.test(routes),
    'GET /skin 列出已装皮肤（页面可换皮肤）');
  ok(/installedSkins/.test(ui) && /switchSkinById/.test(ui) && /petSkinFallbackText/.test(ui)
    && /skinFallbackHint/.test(ui), '页面有已装皮肤切换/实际皮肤/回退提示');
  ok(/hybridActiveLayer: String\(stats\.hybridActiveLayer/.test(mainJs) && /hybridFallbackReason: String\(stats\.hybridFallbackReason/.test(mainJs),
    'main 的 pet:stats 真正存下 hybrid 诊断（S5 漏存修复）');
  ok(/runtime: runtimeDiagPayload\(\)/.test(mainJs) && /packId: String\(FRAME_PACK\.ok/.test(mainJs)
    && /packFallback: Boolean/.test(mainJs), 'main 诊断上报带 packId/packFallback/runtime');
  ok(/renderer-crashed/.test(mainJs) && /characterRendererReloads/.test(mainJs), 'main 角色窗 renderer 崩溃计时重载（有上限）');
  ok(/runtimeFailure: \(payload\) => ipcRenderer\.send\('pet:runtime-failure'/.test(preload)
    && /onRuntimeFallback: \(callback\) => subscribe\('pet:runtime-fallback'/.test(preload), 'preload 暴露最小运行时失败通道');
  ok(/running/.test(routes) && /runtime: report\?\.runtime/.test(routes) && /requestedBackend: String\(report\?\.skinBackend/.test(routes),
    'routes/pet.js 把运行诊断暴露给页面');
  ok(/skinBackend: \['auto', 'frame', 'live2d', 'hybrid'\]/.test(petApi) && /failureOf/.test(petApi),
    'pet-api 接受 hybrid 并做运行诊断白名单脱敏');
  ok(/SOAK_HIDDEN/.test(smoke) && /--soak-hidden/.test(smoke) && /windowsMax/.test(smoke) && /hiddenSamples/.test(smoke),
    'smoke 支持 --soak-hidden 并断言窗口数/隐藏态');
  ok(/SOAK_HIDDEN/.test(mainJs) && /mode: hiddenSoak \? 'hidden' : 'visible'/.test(mainJs)
    && /memTotalMaxMB/.test(mainJs) && /windowsMax/.test(mainJs) && /hiddenSamplesAll/.test(mainJs),
    'main soak 输出全进程内存/CPU/窗口数/隐藏态');
  // P70-S7 phase 2：隐藏 pause / 帧层按需释放 / 预取竞态 / 证据 JSON。
  ok(/let paused = opts\.paused === true/.test(frameSrc) && /releaseVideosOnPause/.test(frameSrc)
    && /function releasePausedMedia/.test(frameSrc) && /if \(paused\) return;/.test(frameSrc),
    'frame-engine 支持 hybrid 常驻时的初始暂停/释放视频源');
  ok(/variantPrefetchToken/.test(frameSrc) && /token !== variantPrefetchToken/.test(frameSrc),
    '待机变体预取带代次，暂停后返回的旧 fetch 不会写回 blob');
  ok(/paused: true,\s*releaseVideosOnPause: true/.test(hybridSrc),
    'hybrid 帧层默认暂停并在退后台/隐藏时释放视频源');
  ok(/characterWindow\.on\('hide'[\s\S]{0,520}?setFramePaused\(true\)/.test(mainJs)
    && /characterWindow\.on\('show'[\s\S]{0,220}?setFramePaused\(false\)/.test(mainJs),
    'main 在 window hide/show 明确暂停/恢复 renderer（hide() 不保证 visibilitychange）');
  ok(/TAG\}-soak\.json/.test(smoke) && /JSON\.stringify\(soakReport/.test(smoke),
    'smoke soak 把完整 PET_SOAK_JSON 落盘（内存/CPU/隐藏态可复核）');
  ok(/function petRuntimeDiagView\(/.test(ui) && /qbw-hint/.test(ui) && /HoverHint/.test(ui)
    && /slice\(0, 80\)/.test(ui), '页面有 ≤80 字常显 + 问号详情的运行诊断');
  ok(/视频解码失败/.test(ui) && /已回到待机/.test(ui) && /运行正常 · 当前在/.test(ui) && /已切到/.test(ui),
    '页面诊断文案是大白话（哪层/哪个动作/退到哪）');
  ok(/value: "hybrid"/.test(ui) && /混合（Live2D 待机 \+ 帧包动作）/.test(ui), '页面后端下拉能显示/选择混合（只读诊断配套）');
  ok(!/height:\s*["']100%["']/.test(ui), '新增页面内容没有 height:100%');
  ok(!/http:\/\/|https:\/\//.test(ui.slice(ui.indexOf('PET_RUNTIME_LAYERS'), ui.indexOf('function PetTab'))),
    '运行诊断文案不含 URL/源码路径');
}

if (failures === 0) {
  console.log('\n✅ test-pet-runtime-fallback 通过');
} else {
  console.error(`\n❌ test-pet-runtime-fallback 失败 ${failures} 项`);
}
process.exit(failures === 0 ? 0 : 1);
