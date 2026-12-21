#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-pet-gaze-variant.mjs —— P68-S7 待机 5 方向（眼睛跟鼠标）门禁。
 *
 * 不连宿主、不起 Electron、不读真实桌面。两段：
 *  1. 纯逻辑：方位阈值/死区、80ms 防抖、变体映射（老包不接线）；
 *  2. 引擎行为（假 DOM）：第三个 video `idleAltVideo` + blob 预取 + 120ms 淡化；
 *     断言“front↔left 切 10 次只 load 1 次、idleVideo 不重载、actionVideo 不参与”；
 *     pause/reduced-motion 释放变体（blob 归零、不预取）。
 *
 * 运行：node scripts/test-pet-gaze-variant.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const ENGINE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'pet-app', 'src', 'renderer', 'frame-engine.js');
const frames = require(ENGINE);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else {
    failures += 1;
    console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  }
};

// ── 1. 方位阈值 / 死区 / 防抖 / 映射 ──────────────────────────────────────
{
  const manifest = {
    schema: 1,
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true },
      { id: 'idle-front', file: 'idle-front.webm', loop: true },
      { id: 'idle-left', file: 'idle-left.webm', loop: true },
      { id: 'idle-right', file: 'idle-right.webm', loop: true },
      { id: 'idle-up', file: 'idle-up.webm', loop: true },
      { id: 'idle-down', file: 'idle-down.webm', loop: true },
    ],
  };
  const map = frames.idleVariants(manifest);
  ok(map.front === 'idle-front' && map.left === 'idle-left' && map.right === 'idle-right'
    && map.up === 'idle-up' && map.down === 'idle-down', '5 方向 → idle-<dir> 映射');

  ok(frames.gazeDirection(0, 0) === 'front', '中心 → front');
  ok(frames.gazeDirection(0.1, -0.1) === 'front', '斜向小位移仍在死区');
  ok(frames.gazeDirection(-0.9, 0.2) === 'left', '鼠标在左 → left');
  ok(frames.gazeDirection(0.9, 0.2) === 'right', '鼠标在右 → right');
  ok(frames.gazeDirection(0.2, -0.9) === 'up', '鼠标在上 → up');
  ok(frames.gazeDirection(0.2, 0.9) === 'down', '鼠标在下 → down');
  ok(frames.gazeDirection(-0.6, -0.65) === 'up', '斜向以主方向为准（上下优先）');

  const gate = frames.createGazeVariantGate({ debounceMs: 80 });
  ok(gate.feed('left', 1000).changed === false, '首帧只记 pending');
  ok(gate.feed('right', 1040).changed === false, '40ms 内换方向 → 重新计时');
  ok(gate.feed('right', 1119).changed === false, '79ms 不切');
  ok(gate.feed('right', 1120).changed === true, '稳定 80ms → 切 right');
  ok(gate.feed('front', 1200).changed === false, '回正面先防抖');
  ok(gate.feed('front', 1280).changed === true, '回正面稳定后切 front');

  const oldPack = { actions: [{ id: 'idle', file: 'idle.webm', loop: true }] };
  ok(Object.keys(frames.idleVariants(oldPack)).length === 1, '老包只有 front（不接管视线变体）');
}

// ── 2. 引擎行为：第三个 video + blob 预取 + 切 10 次不 load ────────────────
const realURL = globalThis.URL;
let blobSeq = 0;
let videoSeq = 0;
const videos = [];
const canvases = [];

class FakeCtx {
  constructor() { this.globalAlpha = 1; this.imageSmoothingEnabled = true; }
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
    this.loop = true;
    this.src = '';
    this.currentTime = 0;
    this.paused = true;
    this.loads = 0;
    this.removed = false;
    this.listeners = {};
  }
  addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
  setAttribute() {}
  removeAttribute(name) { if (name === 'src') this.src = ''; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  load() { this.loads += 1; }
  remove() { this.removed = true; }
}

globalThis.document = {
  createElement(tag) {
    if (tag === 'video') { const v = new FakeVideo(); videos.push(v); return v; }
    const c = new FakeCanvas(); canvases.push(c); return c;
  },
  body: { appendChild() {} },
  addEventListener() {},
  hidden: false,
};
globalThis.window = { devicePixelRatio: 2 };
realURL.createObjectURL = () => `blob:mock-${++blobSeq}`;
realURL.revokeObjectURL = () => {};
globalThis.fetch = async () => ({ ok: true, status: 200, blob: async () => ({ size: 1024 }) });

const NEW_PACK_MANIFEST = path.join(ROOT, 'data', 'pet', 'packs', 'genzai-whale', 'manifest.json');
const manifest = fs.existsSync(NEW_PACK_MANIFEST)
  ? JSON.parse(fs.readFileSync(NEW_PACK_MANIFEST, 'utf8'))
  : {
    schema: 1,
    crop: { x: 0, y: 0, w: 640, h: 720 },
    hit: { maskSize: 64 },
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true },
      { id: 'idle-left', file: 'idle-left.webm', loop: true },
      { id: 'idle-right', file: 'idle-right.webm', loop: true },
      { id: 'idle-up', file: 'idle-up.webm', loop: true },
      { id: 'idle-down', file: 'idle-down.webm', loop: true },
      { id: 'talk', file: 'talk.webm', loop: true },
    ],
  };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runEngineChecks() {
  const canvas = document.createElement('canvas');
  const character = frames.createCharacter(canvas, {
    manifest,
    baseUrl: 'pet-pack://pack/',
    width: 300,
    height: 340,
    scale: 1,
  });
  ok(videos.length === 3, `第三个 video 是 idleAltVideo（共 ${videos.length} 路：idle/action/idleAlt）`);
  const idleVideo = videos[0];
  const actionVideo = videos[1];
  const idleAltVideo = videos[2];
  character.render();
  await sleep(60);
  const metrics = character.getMetrics();
  ok(metrics.idleVariants && Object.keys(metrics.idleVariants).length >= 5, '引擎识别到 5 个待机变体');
  ok(metrics.variantPrefetch.fetched >= 4, `blob 预取完成（${metrics.variantPrefetch.fetched} 条）`);
  ok(metrics.variantBlobs >= 4, `blob URL 缓存（${metrics.variantBlobs}）`);

  const idleLoadsBefore = idleVideo.loads;
  const actionLoadsBefore = actionVideo.loads;
  const altLoadsBefore = idleAltVideo.loads;
  const switches = ['left', 'front', 'left', 'front', 'left', 'front', 'left', 'front', 'left', 'front'];
  for (const dir of switches) {
    character.setIdleVariant(dir, { crossfadeMs: 120 });
    character.render();
    await sleep(1);
  }
  ok(idleAltVideo.loads - altLoadsBefore === 1, `切 10 次只 load 变体 1 次（实际 ${idleAltVideo.loads - altLoadsBefore}）`);
  ok(idleVideo.loads === idleLoadsBefore, 'idleVideo 的 src 一次都没重载');
  ok(actionVideo.loads === actionLoadsBefore && !actionVideo.dataset.action, 'actionVideo 完全不参与待机变体');
  ok(String(idleAltVideo.src).startsWith('blob:mock-'), '变体走 blob URL 播放（不是每次读协议）');
  const after = character.getMetrics();
  ok(after.variantLoads === 1, `diagnostics variantLoads=1（实际 ${after.variantLoads}）`);
  ok(after.idleVariant === 'front', '最后一帧回到 front');

  // 换一个方向才需要再 load 一次（不同 blob）。
  character.setIdleVariant('right', { crossfadeMs: 0 });
  ok(character.getMetrics().variantLoads === 2, '换到新方向 +1 load（缓存按方向复用）');

  // 隐藏/暂停 → 释放 blob 与变体解码。
  character.setPaused(true);
  const paused = character.getMetrics();
  ok(paused.variantBlobs === 0 && paused.variantPrefetch.released >= 4, '暂停时释放变体 blob（隐藏态 soak 不占内存）');
  character.setPaused(false);
  await sleep(30);
  ok(character.getMetrics().variantBlobs >= 4, '恢复可见后重新预取');

  character.setReducedMotion(true);
  const reduced = character.setIdleVariant('left');
  ok(reduced.ok === false && reduced.code === 'FRAME_REDUCED_MOTION', 'reduced-motion 不切变体（不回退也不 load）');
  ok(character.getMetrics().variantBlobs === 0, 'reduced-motion 释放预取');
  character.dispose();
  ok(videos.every((video) => video.removed || !video.src), 'dispose 后 video 都被移除/释放');
}

await runEngineChecks();

// ── 3. P70-S7 phase 2：hybrid 常驻 Live2D 时帧层暂停/释放 + 预取竞态 ───────────
async function runPauseRaceChecks() {
  const normalFetch = globalThis.fetch;
  const before = videos.length;
  const character = frames.createCharacter(document.createElement('canvas'), {
    manifest, baseUrl: 'pet-pack://pack/', width: 300, height: 340,
    paused: true, releaseVideosOnPause: true,
  });
  const created = videos.slice(before);
  ok(created.length === 3 && created[0].src === '' && created[1].src === '',
    'paused:true 创建时不加载 idle/action 视频（hybrid 常驻 Live2D 时省解码器）');
  ok(character.getMetrics().variantBlobs === 0, 'paused:true 创建时不预取待机变体');
  const pending = [];
  globalThis.fetch = () => new Promise((resolve) => {
    pending.push(() => resolve({ ok: true, status: 200, blob: async () => ({ size: 1024 }) }));
  });
  try {
    character.setPaused(false);
    ok(created[0].src !== '', 'setPaused(false) 后按需加载 idle 视频源');
    ok(character.getMetrics().variantBlobs === 0, '变体预取还在等网络（未落 blob）');
    await sleep(10);
    character.setPaused(true);
    ok(created[0].src === '' && created[1].src === '', 'releaseVideosOnPause：暂停时释放 idle/action 视频源');
    while (pending.length) pending.shift()();
    await sleep(30);
    ok(character.getMetrics().variantBlobs === 0
      && character.getMetrics().variantPrefetch.fetched === 0,
    '暂停后才返回的变体 fetch 结果被作废（不把 blob 存回已释放容器/不泄漏）');
    globalThis.fetch = normalFetch;
    character.setPaused(false);
    await sleep(80);
    ok(character.getMetrics().variantBlobs >= 4, '恢复可见后重新预取待机变体');
    ok(character.getMetrics().variantPrefetch.released >= 0, '释放计数可读');
  } finally {
    globalThis.fetch = normalFetch;
    character.dispose();
  }
}
await runPauseRaceChecks();

if (failures === 0) {
  console.log('\n✅ test-pet-gaze-variant 全部通过');
} else {
  console.error(`\n❌ test-pet-gaze-variant 失败 ${failures} 项`);
}
process.exit(failures === 0 ? 0 : 1);
