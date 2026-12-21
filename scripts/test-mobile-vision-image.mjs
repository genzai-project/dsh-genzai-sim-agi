// P57-R18-fix2：给模型看的图片体积闸（DSH 的 MCP 图片准入正则对 >~2.7MB base64 会栈溢出）。
// 纯函数 + 真 ffmpeg 各测一段；没有 ffmpeg 时只跑纯函数并跳过缩图集成。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VISION_BASE64_MAX, VISION_RAW_BYTES, planVisionImage, shrinkForVision, ffmpegPathOf,
} from '../src/vision-image.js';

let pass = 0;
const failures = [];
function ok(cond, label, extra = '') {
  if (cond) { pass += 1; return; }
  failures.push(`${label}${extra ? `（${extra}）` : ''}`);
}
function eq(actual, expected, label) { ok(Object.is(actual, expected), label, `实际 ${actual} / 期望 ${expected}`); }

function hasFfmpeg() {
  const r = spawnSync(ffmpegPathOf(), ['-version'], { timeout: 5000, windowsHide: true, stdio: 'ignore' });
  return Boolean(r && r.status === 0);
}

const tmpRoot = path.join(os.tmpdir(), `genzai-vision-${Date.now()}`);
if (!tmpRoot.startsWith(os.tmpdir() + path.sep + 'genzai-vision-')) throw new Error(`临时目录越界：${tmpRoot}`);
const cacheDir = path.join(tmpRoot, 'cache');
fs.mkdirSync(cacheDir, { recursive: true });

try {
  // 1) 阈值判断（纯函数）
  eq(planVisionImage({ bytes: 100 }).shrink, false, '小图不缩');
  eq(planVisionImage({ bytes: VISION_RAW_BYTES }).shrink, false, `RAW 上限内不缩（${VISION_RAW_BYTES}）`);
  eq(planVisionImage({ bytes: VISION_RAW_BYTES + 1 }).shrink, true, '超过 RAW 上限要缩');
  eq(planVisionImage({ base64Length: VISION_BASE64_MAX }).shrink, false, 'base64 上限内不缩');
  eq(planVisionImage({ base64Length: VISION_BASE64_MAX + 1 }).shrink, true, '超过 base64 上限要缩');
  ok(planVisionImage({ bytes: 3 * 1024 * 1024 }).maxSide === 1600, '默认长边 1600');

  // 2) 空/坏输入不抛
  ok(shrinkForVision(Buffer.alloc(0), { cacheDir }).ok === false, '空图返回失败');
  ok(shrinkForVision(Buffer.from('not an image'), { cacheDir }).ok === false, '坏图返回失败（不抛）');
  ok(shrinkForVision(Buffer.alloc(1024, 1), { cacheDir: '' }).ok === false, '没有缓存目录返回失败');

  // 3) 真 ffmpeg：生成 3000x2000 PNG → 缩成 JPEG ≤ RAW 上限；第二次命中缓存
  if (hasFfmpeg()) {
    const png = path.join(tmpRoot, 'big.png');
    const gen = spawnSync(ffmpegPathOf(), [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=3000x2000:duration=1:rate=1',
      '-frames:v', '1', png,
    ], { timeout: 30000, windowsHide: true, stdio: 'ignore' });
    ok(gen && gen.status === 0 && fs.existsSync(png), 'ffmpeg 生成测试大图');
    const big = fs.readFileSync(png);
    ok(big.length > 0, '测试图可读', `${big.length} B`);
    const first = shrinkForVision(big, { cacheDir });
    ok(first.ok === true, '大图缩成预览成功', first.ok ? '' : first.reason);
    if (first.ok) {
      ok(first.data.length > 0 && first.data.length <= VISION_RAW_BYTES, '预览 ≤ RAW 上限', `${first.data.length} B`);
      ok(first.data[0] === 0xff && first.data[1] === 0xd8 && first.data[2] === 0xff, '预览是 JPEG');
      ok(Buffer.from(first.data.toString('base64'), 'base64').equals(first.data), '预览 base64 可逆');
      ok(first.cached === false, '第一次不是缓存');
      const second = shrinkForVision(big, { cacheDir });
      ok(second.ok === true && second.cached === true, '第二次命中缓存');
    }
  } else {
    console.log('⚠️ 没有 ffmpeg：跳过缩图集成断言（纯函数部分已测）');
  }
} finally {
  if (tmpRoot.startsWith(os.tmpdir() + path.sep + 'genzai-vision-')) {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

if (failures.length) {
  console.error(`✗ test-mobile-vision-image 失败 ${failures.length} 项`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
}
console.log(`✓ test-mobile-vision-image 通过（${pass} 断言）`);
