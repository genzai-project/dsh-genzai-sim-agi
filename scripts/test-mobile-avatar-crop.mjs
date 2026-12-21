#!/usr/bin/env node
/**
 * P68-R3：手机端主人头像「圆形裁剪」门禁 — 几何纯函数 / 256×256 映射 / 缩放夹紧 /
 * 超小图提示 / 不产出原图。
 *
 * 钉住：
 * ① `planCrop`：屏幕方形取景框 → 源图正方形矩形，输出恒为 256×256（不取决于源图）；
 * ② `coverScaleFor`：最小缩放让整张图盖住取景框；横图/竖图都贴着短边；
 * ③ `clampCropOffset`：平移不露边（越界自动夹回）；缩放越大可移动范围越大；
 * ④ 超小图（短边 < 256）给提示但不阻止；参数不可用 → `ok:false` + error/hint；
 * ⑤ 「不传原图」：只有 canvas 画的 256×256 会编码成 data URL；原文件只解码，从不
 *    readAsDataURL(file)，也不上传；EXIF 方向用 `imageOrientation: 'from-image'`；
 * ⑥ 接线：app.js 换头像走 `cropOwnerAvatar`；mobile.css 有裁剪器样式（圆形蒙版/滑块/确认）。
 *
 * 只读源码 + 纯函数，不连网关、不写 data/、不碰 DOM。
 * 运行：node scripts/test-mobile-avatar-crop.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const read = (name) => fs.readFileSync(path.join(MOBILE, name), 'utf8');

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  console.error(`❌ ${label}${extra ? `：${extra}` : ''}`);
  process.exit(1);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const near = (actual, expected, label, epsilon = 1e-6) => {
  ok(Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon, label, `期望 ${expected}±${epsilon}，实际 ${actual}`);
};

const {
  AVATAR_CROP_SIZE, AVATAR_CROP_MIN_ZOOM, AVATAR_CROP_MAX_ZOOM, AVATAR_CROP_MIN_EDGE, AVATAR_CROP_PREVIEW_MAX,
  coverScaleFor, clampCropOffset, planCrop, cropOwnerAvatar, compressOwnerAvatar,
} = await import(pathToFileURL(path.join(MOBILE, 'owner.js')).href);

// ── 1. 常量 ───────────────────────────────────────────────────────────────
eq(AVATAR_CROP_SIZE, 256, '产出固定 256×256');
eq(AVATAR_CROP_MIN_ZOOM, 1, '最小缩放 1（至少盖满取景框）');
eq(AVATAR_CROP_MAX_ZOOM, 4, '最大缩放 4');
eq(AVATAR_CROP_MIN_EDGE, 256, '小于 256 的图只提示不阻止');
ok(AVATAR_CROP_PREVIEW_MAX >= 512 && AVATAR_CROP_PREVIEW_MAX <= 2048, '预览图有上限（省内存）');
ok(typeof cropOwnerAvatar === 'function', '导出裁剪入口 cropOwnerAvatar');
ok(typeof compressOwnerAvatar === 'function', '老的压缩链仍导出（无 createImageBitmap 时兜底）');

// ── 2. coverScaleFor：整张图盖住取景框 ────────────────────────────────────
near(coverScaleFor(1000, 500, 300), 0.6, '横图：缩放由短边（高）决定');
near(coverScaleFor(500, 1000, 300), 0.6, '竖图：缩放由短边（宽）决定');
near(coverScaleFor(300, 300, 300), 1, '刚好同尺寸：缩放 1');
near(coverScaleFor(4000, 3000, 300), 0.1, '大图：缩小到盖满');
eq(coverScaleFor(0, 500, 300), 0, '宽 0 → 不可用');
eq(coverScaleFor(500, 0, 300), 0, '高 0 → 不可用');
eq(coverScaleFor(500, 500, 0), 0, '取景框 0 → 不可用');
eq(coverScaleFor('x', null, undefined), 0, '非数字 → 不可用');

// ── 3. clampCropOffset：不露边 ────────────────────────────────────────────
{
  // 1000×500 的图在 300 取景框、cover 0.6：横向可移 (600-300)/2=150，纵向 0。
  const clamped = clampCropOffset(999, 999, 1000, 500, 0.6, 300);
  near(clamped.x, 150, '横向越界夹到边');
  near(clamped.y, 0, '纵向没有余量 → 0');
  const inside = clampCropOffset(-80, 0, 1000, 500, 0.6, 300);
  near(inside.x, -80, '没越界就不动');
  // 放大到 2 倍（scale 1.2）：横向 (1200-300)/2=450。
  near(clampCropOffset(999, 0, 1000, 500, 1.2, 300).x, 450, '放大后可移动范围变大');
  // 正方形图没有余量之外的方向；非法参数回到 0。
  const bad = clampCropOffset(50, 50, 0, 500, 0.6, 300);
  eq(bad.x, 0, '非法宽 → x 归 0');
  eq(bad.y, 0, '非法宽 → y 归 0');
}

// ── 4. planCrop：源矩形是正方形、输出恒 256、映射正确 ─────────────────────
{
  const plan = planCrop({ imageWidth: 1000, imageHeight: 500, viewport: 300 });
  ok(plan.ok === true, '横图计划可用');
  eq(plan.output, 256, '输出 256');
  near(plan.source.sw, 500, '源矩形边长 = 短边（500）');
  near(plan.source.sh, plan.source.sw, '源矩形是正方形');
  near(plan.source.sx, 250, '横图居中裁：左右各留 250');
  near(plan.source.sy, 0, '纵向贴满');
  ok(plan.source.sx >= 0 && plan.source.sx + plan.source.sw <= 1000 + 1e-6, '源矩形不越出图片');
  ok(plan.source.sy >= 0 && plan.source.sy + plan.source.sh <= 500 + 1e-6, '源矩形不越出图片（纵向）');
  ok(plan.tiny === false && plan.hint === '', '大图不提示');

  const square = planCrop({ imageWidth: 500, imageHeight: 500, viewport: 300 });
  near(square.scale, 0.6, '正方形 cover 0.6');
  near(square.source.sx, 0, '正方形裁全图');
  near(square.source.sw, 500, '正方形源边长 = 500');

  const zoom2 = planCrop({ imageWidth: 500, imageHeight: 500, viewport: 300, zoom: 2 });
  near(zoom2.zoom, 2, 'zoom 透传');
  near(zoom2.source.sw, 250, '2 倍 → 源边长减半');
  near(zoom2.source.sx, 125, '2 倍居中');
  near(zoom2.source.sy, 125, '2 倍居中（纵向）');

  const zoomMax = planCrop({ imageWidth: 500, imageHeight: 500, viewport: 300, zoom: 99 });
  eq(zoomMax.zoom, AVATAR_CROP_MAX_ZOOM, 'zoom 上限夹到 4');
  near(zoomMax.source.sw, 125, '4 倍 → 源边长 500/4');
  const zoomMin = planCrop({ imageWidth: 500, imageHeight: 500, viewport: 300, zoom: 0.1 });
  eq(zoomMin.zoom, AVATAR_CROP_MIN_ZOOM, 'zoom 下限夹到 1');
  const zoomNaN = planCrop({ imageWidth: 500, imageHeight: 500, viewport: 300, zoom: 'x' });
  eq(zoomNaN.zoom, 1, 'zoom 非数字 → 1');
}

// ── 5. 平移方向：拖图片向右 = 取景窗往左（sx 变小）──────────────────────────
{
  const base = planCrop({ imageWidth: 1000, imageHeight: 500, viewport: 300 });
  const moved = planCrop({ imageWidth: 1000, imageHeight: 500, viewport: 300, offsetX: -120 });
  ok(moved.source.sx > base.source.sx, 'offsetX 为负（图左移）→ 取景更靠右');
  const clamped = planCrop({ imageWidth: 1000, imageHeight: 500, viewport: 300, offsetX: 9999 });
  near(clamped.offsetX, 150, '拖动越界时 offset 被夹回');
  ok(clamped.source.sx >= 0, '夹回后源矩形仍在图内');
  const squareHigh = planCrop({ imageWidth: 3000, imageHeight: 500, viewport: 300, offsetX: -1000, offsetY: 40 });
  near(squareHigh.offsetY, 0, '纵向没有余量时拖不动');
  ok(squareHigh.source.sy >= 0, '纵向仍贴边');
}

// ── 6. 超小图提示 / 坏参数 ────────────────────────────────────────────────
{
  const tiny = planCrop({ imageWidth: 160, imageHeight: 120, viewport: 300 });
  ok(tiny.ok === true, '超小图仍可裁（不阻止）');
  ok(tiny.tiny === true, '标 tiny');
  ok(tiny.hint.includes('160') && tiny.hint.includes('120'), '提示写清原图尺寸');
  const edge = planCrop({ imageWidth: 256, imageHeight: 256, viewport: 300 });
  ok(edge.tiny === false, '短边正好 256 不算小');
  const missing = planCrop({});
  eq(missing.ok, false, '缺尺寸 → ok:false');
  ok(missing.error && missing.hint, '缺尺寸 → error + hint');
  const zero = planCrop({ imageWidth: 0, imageHeight: 300, viewport: 300 });
  eq(zero.ok, false, '宽 0 → ok:false');
}

// ── 7. 每个缩放/平移组合都满足「正方形 + 在界内 + 输出 256」──────────────────
{
  const sizes = [
    [1000, 500], [500, 1000], [4000, 3000], [300, 300], [257, 1000], [320, 240],
  ];
  const zooms = [1, 1.5, 2.7, 4];
  const offsets = [[0, 0], [120, -80], [-9999, 9999], [40, 40]];
  let cases = 0;
  for (const [width, height] of sizes) {
    for (const zoom of zooms) {
      for (const [offsetX, offsetY] of offsets) {
        const plan = planCrop({ imageWidth: width, imageHeight: height, viewport: 300, zoom, offsetX, offsetY });
        eq(plan.output, 256, '组合：输出 256');
        near(plan.source.sw, plan.source.sh, '组合：正方形');
        ok(plan.source.sx >= -1e-6 && plan.source.sy >= -1e-6, '组合：不越过左上');
        ok(plan.source.sx + plan.source.sw <= width + 1e-6, '组合：不越过右边界');
        ok(plan.source.sy + plan.source.sh <= height + 1e-6, '组合：不越过下边界');
        ok(Math.abs(plan.offsetX) <= (width * plan.scale - 300) / 2 + 1e-6, '组合：横向夹紧生效');
        ok(Math.abs(plan.offsetY) <= (height * plan.scale - 300) / 2 + 1e-6, '组合：纵向夹紧生效');
        cases += 1;
      }
    }
  }
  ok(cases === 96, `组合覆盖 ${cases} 例`);
}

// ── 8. 静态：不产出原图 / 不传原图 / EXIF 方向 ─────────────────────────────
{
  const ownerSource = read('owner.js');
  const appSource = read('app.js');
  const css = read('mobile.css');

  ok(ownerSource.includes("imageOrientation: 'from-image'"), 'EXIF 方向：from-image');
  ok(ownerSource.includes('canvas.width = AVATAR_CROP_SIZE') && ownerSource.includes('canvas.height = AVATAR_CROP_SIZE'),
    '裁剪画布固定 256×256（不按原图尺寸）');
  ok(ownerSource.includes('AVATAR_CROP_SIZE, AVATAR_CROP_SIZE'), 'drawImage 目标恒为 256×256');
  ok(ownerSource.includes("blobOf(canvas, 'image/webp'"), '编码优先 WebP');
  ok(ownerSource.includes("blobOf(canvas, 'image/jpeg', 0.82)") || ownerSource.includes("'image/jpeg', 0.82"),
    'WebP 不支持时退回 JPEG');
  ok(!/readAsDataURL\(\s*file\s*\)/.test(ownerSource), '原文件从不 readAsDataURL（不产出原图）');
  ok(ownerSource.includes('readAsDataURL(blob)'), 'data URL 只来自 canvas 的 blob');
  ok(!/\bfetch\s*\(/.test(ownerSource), '裁剪模块不联网');
  ok(!/https?:\/\//i.test(ownerSource), '裁剪模块不含外部地址');
  ok(ownerSource.includes("id: 'avatar-crop-confirm'") && ownerSource.includes('用这张'), '「用这张」才产出');
  ok(ownerSource.includes("id: 'avatar-crop-cancel'") && ownerSource.includes('取消'), '有「取消」');
  ok(ownerSource.includes("type: 'range'") && ownerSource.includes('缩放'), '有缩放滑块（键盘可达的 range）');
  ok(ownerSource.includes('pointerdown') && ownerSource.includes('pointermove'), '可拖动平移');
  ok(ownerSource.includes('pinch') || ownerSource.includes('pointers.size >= 2'), '支持双指缩放');
  ok(ownerSource.includes('canceled: true'), '取消返回 canceled 标记（页面不当失败）');

  ok(appSource.includes('cropOwnerAvatar'), 'app.js 换头像走裁剪入口');
  ok(appSource.includes('result.canceled === true'), 'app.js 取消不弹错误');
  ok(!/pickOwnerAvatar[\s\S]{0,400}compressOwnerAvatar/.test(appSource), '换头像不再直接压原图');

  for (const marker of ['.crop-overlay', '.crop-stage', '.crop-mask', '.crop-ring', '.crop-zoom', '.crop-actions']) {
    ok(css.includes(marker), `CSS 有裁剪器样式：${marker}`);
  }
  ok(/\.crop-mask\s*\{[^}]*border-radius:\s*50%/.test(css), '圆形蒙版');
  ok(/\.crop-mask\s*\{[^}]*box-shadow:\s*0 0 0 9999px/.test(css), '蒙版外部压暗');
}

console.log(`✓ test-mobile-avatar-crop（${passed} 断言：256×256 映射/缩放夹紧/超小图提示/不传原图）`);
