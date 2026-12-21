#!/usr/bin/env node
// @domain voice-pet
// @fast
/**
 * test-frame-engine.mjs —— P66-S3.5 逐帧后端纯逻辑测试。
 *
 * 不连宿主、不起 Electron、不写用户数据。覆盖：
 *   · frame-engine 无 import/require/pixi/Core 依赖；
 *   · manifest 校验（schema/动作/oneShot 冲突/路径安全）与真实帧包契约；
 *   · crop 取景/DPI、alpha 掩膜、命中矩形；
 *   · 动作导演：切动作、one-shot 播完回 home、强制重播、冷却；
 *   · 9 相位/场景 → 动作映射；character.html 默认加载 frame-engine 且 CSP 放行 pet-pack。
 *
 * 帧包在 data/pet/packs/aboutme/（不进 git）；缺失时只跳过真实包断言，其余照跑。
 * 运行：node scripts/test-frame-engine.mjs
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
const FRAME_ENGINE = path.join(PET_APP, 'src', 'renderer', 'frame-engine.js');
const CHARACTER_HTML = path.join(PET_APP, 'src', 'renderer', 'character.html');
const PACK_DIR = path.join(ROOT, 'data', 'pet', 'packs', 'aboutme');
const PACK_MANIFEST = path.join(PACK_DIR, 'manifest.json');

// P69：frame-engine 保持零 require；命中盒由 renderer 的 hitbox.js 先挂到全局，
// Node 测试在这里补同一步（顺序与 character.html 一致）。
globalThis.PetHitbox = require(path.join(PET_APP, 'src', 'renderer', 'hitbox.js'));
const frames = require(FRAME_ENGINE);

let failures = 0;
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`✅ ${label}`);
  else {
    failures += 1;
    console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`);
  }
};

// ── 1. 依赖红线：默认路径只 Electron + DOM ────────────────────────────────
{
  const source = fs.readFileSync(FRAME_ENGINE, 'utf8');
  ok(!/^\s*(?:import|export)\s/m.test(source), 'frame-engine 无 ESM import/export');
  ok(!/\brequire\s*\(/.test(source), 'frame-engine 无 require()');
  ok(!/\bPIXI\b|Live2DCubismCore|pixi\.min|live2d-engine|cubism4/.test(source), 'frame-engine 不引用 pixi/Core/Live2D');
  ok(!/\bhttp\.createServer\b/.test(source), 'frame-engine 不起服务');
  // P68-S7：变体用 fetch 读本地 pet-pack://（不是联网）；红线是“不 fetch 远程 URL”。
  ok(!/fetch\s*\(\s*[`'"]https?:/.test(source), 'frame-engine 不 fetch 远程 URL（只读本地 pet-pack 变体）');
}

// ── 2. character.html：默认加载 frame-engine，CSP 放行 pet-pack 视频 ─────
{
  const html = fs.readFileSync(CHARACTER_HTML, 'utf8');
  ok(html.includes('src="frame-engine.js"'), 'character.html 加载 frame-engine.js');
  ok(/media-src\s+pet-pack:/.test(html), 'CSP media-src 放行 pet-pack:');
  ok(/media-src[^;]*blob:/.test(html), 'CSP media-src 放行 blob:（预取的变体 blob URL）');
  ok(/connect-src[^;]*pet-pack:/.test(html), 'CSP connect-src 放行 pet-pack:（待机变体 blob 预取）');
  ok(!/src="vendor\/pixi/.test(html), 'character.html 不直接 <script> vendor/pixi');
}

// ── 3. manifest 校验 ─────────────────────────────────────────────────────
{
  const good = {
    schema: 1,
    id: 'test',
    crop: { x: 160, y: 0, w: 320, h: 360 },
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true },
      { id: 'click', file: 'click.webm', oneShot: true },
    ],
    phaseActions: { done: 'click', idle: 'idle', failed: 'missing' },
  };
  const valid = frames.validateManifest(good);
  ok(valid.ok === true, '合法 manifest 通过校验');
  ok(valid.ids.join(',') === 'idle,click', '动作顺序保留');
  ok(valid.actions.find((item) => item.id === 'click').oneShot === true, 'oneShot 标记保留');
  ok(frames.validateManifest(null).ok === false, 'null manifest 被拒');
  ok(frames.validateManifest({ schema: 2, actions: good.actions }).errors.some((item) => /schema/.test(item)), 'schema≠1 被拒');
  ok(frames.validateManifest({ schema: 1, actions: [{ id: 'click', file: 'click.webm', oneShot: true }] }).errors.some((item) => /idle/.test(item)), '缺 idle 被拒');
  ok(frames.validateManifest({ schema: 1, actions: [good.actions[0], { id: 'idle', file: 'x.webm' }] }).errors.some((item) => /重复/.test(item)), '重复 id 被拒');
  ok(frames.validateManifest({ schema: 1, actions: [good.actions[0], { id: 'bad', file: '../x.webm' }] }).errors.some((item) => /文件名非法/.test(item)), '路径穿越被拒');
  ok(frames.validateManifest({ schema: 1, actions: [good.actions[0], { id: 'both', file: 'both.webm', loop: true, oneShot: true }] }).errors.some((item) => /oneShot/.test(item)), 'oneShot+loop 冲突被拒');
  ok(frames.validateManifest({ schema: 1, actions: [good.actions[0], { id: 'notwebm', file: 'x.json' }] }).errors.some((item) => /webm/.test(item)), '非 webm 被拒');
}

// ── 4. 真实帧包契约（本机有 data/pet/packs/aboutme 才验）──────────────────
if (fs.existsSync(PACK_MANIFEST)) {
  const manifest = JSON.parse(fs.readFileSync(PACK_MANIFEST, 'utf8'));
  const valid = frames.validateManifest(manifest);
  const ids = valid.ids.join(',');
  ok(valid.ok === true, `真实帧包 manifest 合法（${ids}）`, valid.errors.join('；'));
  ok(valid.ids.length === 7, `7 个动作（${valid.ids.length}）`);
  ok(valid.ids[0] === 'idle' && valid.ids.includes('done'), '含 idle/done');
  ok(valid.actions.filter((item) => item.oneShot).map((item) => item.id).sort().join(',') === 'click,done,scared',
    'one-shot 动作 = click/done/scared');
  for (const action of valid.actions) {
    const file = path.join(PACK_DIR, action.file);
    ok(fs.existsSync(file) && fs.statSync(file).size > 100_000, `动作文件存在且非空：${action.file}（${fs.existsSync(file) ? Math.round(fs.statSync(file).size / 1024) : 0}KB）`);
  }
  ok(manifest.license?.commercialUse === false, '许可标明非商用');
  ok(/aboutme|dsh/i.test(String(manifest.license?.attribution || '')), '许可含上游署名');
  ok(Array.isArray(manifest.license?.sources) && manifest.license.sources.length >= 2, '许可含上游仓库地址');
  ok(manifest.source?.fps === 12 && manifest.source?.frames === 120, '帧率/帧数契约 12fps/120 帧');
  ok(frames.normalizeCrop(manifest.crop, manifest.source).w === 320, 'manifest crop 宽 320');
} else {
  console.log(`⏭️  未找到 ${path.relative(ROOT, PACK_DIR)}（帧包不进 git），跳过真实包文件断言`);
}

// ── 5. 取景 / DPI ────────────────────────────────────────────────────────
{
  const crop = { x: 160, y: 0, w: 320, h: 360 };
  const rect1 = frames.fitRect(crop, 300, 340, 1);
  ok(Math.abs(rect1.width - 300) < 1e-6 && Math.abs(rect1.height - 337.5) < 1e-6, '300×340 内容区等比取景（300×337.5）');
  ok(Math.abs(rect1.left - 0) < 1e-6 && Math.abs(rect1.top - 1.25) < 1e-6, '取景水平居中、垂直 1.25px letterbox');
  const rect09 = frames.fitRect(crop, 300, 340, 0.9);
  ok(Math.abs(rect09.width - 270) < 1e-6 && Math.abs(rect09.left - 15) < 1e-6, 'scale 0.9 = 270 宽、左右各 15');
  const clampRect = frames.fitRect(crop, 300, 340, 9);
  ok(clampRect.width <= 300 + 1e-6 && clampRect.height <= 340 + 1e-6, 'scale 上限被夹住，不出窗口');
  const tall = frames.fitRect({ x: 0, y: 0, w: 100, h: 600 }, 300, 340, 1);
  ok(tall.height <= 340 + 1e-6 && tall.width < 60, '竖长 crop 按高度适配');
  const clamped = frames.normalizeCrop({ x: -50, y: 999, w: 9999, h: 9999 }, { width: 640, height: 360 });
  ok(clamped.x >= 0 && clamped.y >= 0 && clamped.w <= 640 && clamped.h <= 360, '非法 crop 被夹进源尺寸');
  ok(frames.pixelSize(300, 1) === 300 && frames.pixelSize(300, 1.5) === 450 && frames.pixelSize(300, 2) === 600,
    '100/150/200% DPI 背板像素正确');
  ok(frames.pixelSize(300, 8) === 900, 'DPI 上限 3 倍，避免 8K 背板');
}

// ── 6. alpha 掩膜 ────────────────────────────────────────────────────────
{
  const rgba = new Uint8ClampedArray(4 * 4 * 4);
  rgba[3] = 255;
  rgba[7] = 50;
  rgba[11] = 12;
  rgba[15] = 11;
  const mask = frames.maskFromRgba(rgba, 4, 12);
  ok(mask instanceof Uint8Array && mask.length === 16, '掩膜尺寸 4×4');
  ok(mask[0] === 1 && mask[1] === 1 && mask[2] === 1 && mask[3] === 0, 'alpha 阈值 12：11 判透明、12 判命中');
  // P69/BE-29：alpha 平面采样只是测试工具，已从运行时的 frame-engine 导出面移到这里。
  function maskFromAlphaPlane(alpha, srcW, srcH, size, threshold) {
    const side = Math.max(1, Math.round(size));
    const width = Math.max(1, Math.round(srcW));
    const height = Math.max(1, Math.round(srcH));
    const limit = Number(threshold);
    const out = new Uint8Array(side * side);
    if (!alpha || alpha.length < width * height) return out;
    for (let y = 0; y < side; y += 1) {
      const sy = Math.min(height - 1, Math.floor(((y + 0.5) * height) / side));
      for (let x = 0; x < side; x += 1) {
        const sx = Math.min(width - 1, Math.floor(((x + 0.5) * width) / side));
        out[y * side + x] = alpha[sy * width + sx] >= limit ? 1 : 0;
      }
    }
    return out;
  }
  const alpha = new Uint8Array(8 * 8);
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 4; x += 1) alpha[y * 8 + x] = 255;
  const plane = maskFromAlphaPlane(alpha, 8, 8, 4, 1);
  ok(plane[0] === 1 && plane[3] === 0 && plane[12] === 1 && plane[15] === 0, 'alpha 平面最近邻采样到 4×4');
  ok(maskFromAlphaPlane(null, 8, 8, 4, 1).every((value) => value === 0), '缺 alpha 时掩膜全 0（主进程回退矩形）');
}

// ── 7. 动作导演：one-shot 回 home ────────────────────────────────────────
{
  const manifest = {
    schema: 1,
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true },
      { id: 'click', file: 'click.webm', oneShot: true },
      { id: 'drag', file: 'drag.webm', loop: true },
      { id: 'work', file: 'work.webm', loop: true },
      { id: 'done', file: 'done.webm', oneShot: true },
    ],
  };
  const director = frames.createActionDirector(manifest, { cooldownMs: 120 });
  ok(director.getAction() === 'idle' && director.getHome() === 'idle', '初始动作 idle/home idle');
  let step = director.request('click', { now: 1000, reason: 'click' });
  ok(step.changed === true && step.action === 'click' && step.oneShot === true, '切到 click（one-shot）');
  ok(director.getHome() === 'idle', 'one-shot 不改变 home');
  ok(director.request('click', { now: 1100 }).changed === false, '同动作不重入（除非 force）');
  step = director.request('work', { now: 2000, reason: 'phase:tool' });
  ok(step.changed === true && step.action === 'work' && director.getHome() === 'work', 'loop 动作成为 home（work）');
  step = director.ended(3500);
  ok(step.changed === false, 'loop 动作 ended 不切换');
  step = director.request('done', { now: 4000 });
  ok(step.changed === true && step.oneShot === true, 'done 以 one-shot 播放');
  step = director.ended(5000);
  ok(step.ok === true && step.action === 'work' && step.changed === true, 'one-shot 播完回 home（work）');
  director.setHome('idle');
  step = director.request('done', { now: 6000, force: true });
  ok(step.changed === true, 'force 可重播同动作');
  step = director.ended(7000);
  ok(step.action === 'idle', 'home 改回 idle 后 one-shot 回 idle');
  ok(director.request('missing', { now: 8000 }).ok === false, '未定义动作被拒');
  ok(director.request('drag', { now: 8010, force: true }).changed === true, 'force 不受冷却限制');
  const cooldown = frames.createActionDirector(manifest, { cooldownMs: 500 });
  cooldown.request('work', { now: 1000, force: true });
  ok(cooldown.request('drag', { now: 1100 }).changed === false, '冷却窗口内不抖动');
  ok(cooldown.request('drag', { now: 1700 }).changed === true, '冷却结束可切换');
  ok(director.snapshot().switches > 0 && typeof director.snapshot().lastReason === 'string', '导演快照可诊断');
}

// ── 8. 相位 / 场景映射 ───────────────────────────────────────────────────
{
  const manifest = {
    schema: 1,
    actions: [
      { id: 'idle', file: 'idle.webm', loop: true },
      { id: 'click', file: 'click.webm', oneShot: true },
      { id: 'drag', file: 'drag.webm', loop: true },
      { id: 'work', file: 'work.webm', loop: true },
      { id: 'sleep', file: 'sleep.webm', loop: true },
      { id: 'scared', file: 'scared.webm', oneShot: true },
      { id: 'done', file: 'done.webm', oneShot: true },
    ],
    phaseActions: {
      thinking: 'work', tool: 'work', helper: 'work', waiting: 'idle', asking: 'idle',
      queued: 'idle', done: 'done', failed: 'scared', caught: 'scared', idle: 'idle',
    },
  };
  ok(frames.actionForScene('idle', manifest) === 'idle', '场景 idle → idle');
  ok(frames.actionForScene('pat', manifest) === 'click', '场景 pat → click');
  ok(frames.actionForScene('poke', manifest) === 'click', '场景 poke → click');
  ok(frames.actionForScene('sleep', manifest) === 'sleep', '场景 sleep → sleep');
  ok(frames.actionForScene('caught', manifest) === 'scared', '场景 caught → scared');
  ok(frames.actionForScene('nonsense', manifest) === null, '未知场景不抢动作');
  ok(frames.actionForPhase('thinking', manifest) === 'work', '相位 thinking → work');
  ok(frames.actionForPhase('done', manifest) === 'done', '相位 done → done');
  ok(frames.actionForPhase('failed', manifest) === 'scared', '相位 failed → scared');
  ok(frames.actionForPhase('unknown-phase', manifest) === 'idle', '未知相位回 idle');
  ok(frames.actionForPhase('failed', manifest, { failed: 'not-exist' }) === 'idle', 'phaseActions 指向不存在动作时回 idle');
}

// ── 9. 命中回退矩形 ─────────────────────────────────────────────────────
{
  const manifest = { hit: { fallback: [{ id: 'head', shape: 'rect', x: 0.3, y: 0.04, w: 0.4, h: 0.36 }] } };
  ok(frames.hitTestFallback(0.5, 0.2, manifest) === 'head', '头部矩形命中');
  ok(frames.hitTestFallback(0.05, 0.2, manifest) === '', '矩形外不命中');
  ok(frames.hitTestFallback(0.5, 0.8, {}) === 'body', '无 manifest 时默认身体区域可点');
}

// ── 11. 待机 5 方向 / 方位防抖 / 交叉淡化（P68-S7）────────────────────────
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
      { id: 'click', file: 'click.webm', oneShot: true },
    ],
  };
  const map = frames.idleVariants(manifest);
  ok(Object.keys(map).length === 5, `5 个待机方向都识别（${Object.keys(map).join(',')}）`);
  ok(map.front === 'idle-front' && map.left === 'idle-left' && map.down === 'idle-down', '方向 → idle-<dir> 映射');
  ok(frames.idleVariantFor(manifest, 'nonsense') === '', '非法方向返回空');
  const oldPack = { actions: [{ id: 'idle', file: 'idle.webm', loop: true }] };
  ok(frames.idleVariantFor(oldPack, 'front') === 'idle', '老包 front 回落到 idle 本体');
  ok(Object.keys(frames.idleVariants(oldPack)).length === 1, '老包只有 front（行为不变）');

  ok(frames.gazeDirection(0, 0) === 'front', '死区内正面');
  ok(frames.gazeDirection(0.11, 0.11) === 'front', '0.11 仍在 0.12 死区');
  ok(frames.gazeDirection(-0.5, 0.1) === 'left' && frames.gazeDirection(0.5, 0.1) === 'right', '左右方位');
  ok(frames.gazeDirection(0.1, -0.5) === 'up' && frames.gazeDirection(0.1, 0.5) === 'down', '上下方位（屏幕 y 向下）');
  ok(frames.gazeDirection(2, 0) === 'right' && frames.gazeDirection(-9, -9) === 'up', '越界输入被夹到 ±1');

  const gate = frames.createGazeVariantGate({ debounceMs: 80 });
  ok(gate.feed('left', 0).changed === false, '第一次看到左：只记 pending，不切');
  ok(gate.feed('left', 50).changed === false, '50ms 还没稳定满 80ms，不切');
  const step = gate.feed('left', 80);
  ok(step.changed === true && step.variant === 'left', '稳定 80ms 才切到 left');
  ok(gate.feed('right', 100).changed === false, '斜划到右：先不切（防抖）');
  ok(gate.feed('left', 120).changed === false, '抖回左：方向没变，不重切');
  ok(gate.feed('front', 200).changed === false, '回正面也要等 80ms');
  ok(gate.feed('front', 280).changed === true && gate.snapshot().current === 'front', '回正面稳定后切回');
  gate.reset('left');
  ok(gate.snapshot().current === 'left' && gate.feed('left', 400).changed === false, 'reset 后同方向不重切');

  ok(frames.crossfadeProgress(1000, 1000, 120) === 0, '淡化 0ms 起始 alpha=0');
  ok(Math.abs(frames.crossfadeProgress(1000, 1060, 120) - 0.5) < 1e-9, '淡化中点 alpha=0.5');
  ok(frames.crossfadeProgress(1000, 1200, 120) === 1, '120ms 后 alpha=1');
  ok(frames.crossfadeProgress(1000, 1300, 0) === 1, '0ms 淡化直接切');
}

// ── 11b. 新包契约（genzai-whale：22 动作 / 5 变体 / 6 表情 / 尾部命中）────────
{
  const NEW_PACK = path.join(ROOT, 'data', 'pet', 'packs', 'genzai-whale');
  const newManifest = path.join(NEW_PACK, 'manifest.json');
  if (fs.existsSync(newManifest)) {
    const manifest = JSON.parse(fs.readFileSync(newManifest, 'utf8'));
    const valid = frames.validateManifest(manifest);
    ok(valid.ok === true, `新包 manifest 合法（${valid.ids.length} 动作）`, valid.errors.join('；'));
    ok(valid.ids.length === 22, `新包 22 条动作（${valid.ids.length}）`);
    const variants = frames.idleVariants(manifest);
    ok(Object.keys(variants).length === 5, `新包 5 个待机方向（${Object.keys(variants).join(',')}）`);
    ok(variants.left === 'idle-left' && variants.front === 'idle-front', '新包方向映射 idle-<dir>');
    const expressions = manifest.expressions && typeof manifest.expressions === 'object' ? manifest.expressions : {};
    ok(Object.keys(expressions).length === 6, `manifest.expressions 6 个表情（${Object.keys(expressions).join(',')}）`);
    ok(Object.values(expressions).every((id) => valid.ids.includes(id)), '表情映射都指向真实动作（无死映射）');
    ok(valid.ids.includes('talk'), '新包含 talk 口型动作');
    ok(manifest.source?.width === 640 && manifest.source?.height === 720 && manifest.source?.fps === 24, '2× 素材 640×720/24fps');
    const parts = manifest.hit?.parts || [];
    ok(parts.some((p) => p.id === 'tail') && parts.some((p) => p.id === 'head') && parts.some((p) => p.id === 'body'),
      '命中分区含 tail/head/body');
    ok(manifest.ground?.feetOffset === 333 && manifest.ground?.modelHeight === 327, '脚底契约 feetOffset=333/modelHeight=327');
    for (const action of valid.actions) {
      ok(fs.existsSync(path.join(NEW_PACK, action.file)), `新包文件存在：${action.file}`);
    }
  } else {
    console.log('⏭️  未找到 genzai-whale 帧包（运行期素材），跳过新包断言');
  }
}

// ── 10. 主进程默认：帧包协议 + Live2D opt-in 才取 Core ──────────────────
{
  const mainSource = fs.readFileSync(path.join(PET_APP, 'src', 'main.js'), 'utf8');
  ok(mainSource.includes("protocol.handle('pet-pack'"), 'main 注册 pet-pack 协议');
  ok(mainSource.includes('--pack-dir'), 'main 支持 --pack-dir');
  ok(/live2dOptIn\(\)/.test(mainSource) && /GENZAI_PET_LIVE2D/.test(mainSource), 'main 的 Live2D 需显式 opt-in');
  ok(/renderer:\s*\{\s*backend:\s*'frame'/.test(mainSource), '默认 settings.renderer.backend=frame');
}

if (failures === 0) {
  console.log('\n✅ test-frame-engine 全部通过');
} else {
  console.error(`\n❌ test-frame-engine 失败 ${failures} 项`);
}
process.exit(failures === 0 ? 0 : 1);
