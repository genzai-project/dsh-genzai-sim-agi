// P38-R2：画画图片校验（类型/宽高/大小/像素上限）
import assert from 'node:assert/strict';
import {
  PAINT_IMAGE_TYPES, detectPaintImageType, paintImageDimensions, inspectPaintImage,
  paintImageExt, formatPaintBytes,
} from '../src/paint-image.js';

let pass = 0;
function ok(cond, label) { assert.ok(cond, label); pass += 1; }

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

// 合成一个只用于读头的 JPEG：SOF0 在前，宽 3 高 2。
const JPEG = Buffer.concat([
  Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x03,
    0x01, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ]),
  Buffer.alloc(20),
]);

// 合成一个 VP8X WebP 头：canvas 宽 4 / 高 5。
const WEBP = Buffer.alloc(40);
WEBP.write('RIFF', 0, 'ascii');
WEBP.writeUInt32LE(32, 4);
WEBP.write('WEBP', 8, 'ascii');
WEBP.write('VP8X', 12, 'ascii');
WEBP.writeUInt32LE(10, 16);
WEBP[24] = 3; // width - 1
WEBP[27] = 4; // height - 1

ok(PAINT_IMAGE_TYPES.length === 3, '只接受 PNG/JPEG/WebP 三类');
ok(detectPaintImageType(PNG)?.mime === 'image/png', '识别 PNG');
ok(detectPaintImageType(JPEG)?.mime === 'image/jpeg', '识别 JPEG');
ok(detectPaintImageType(WEBP)?.mime === 'image/webp', '识别 WebP');
ok(detectPaintImageType(Buffer.from('GIF89a')) === null, 'GIF 不识别');

ok(paintImageDimensions(PNG)?.width === 1 && paintImageDimensions(PNG)?.height === 1, 'PNG 宽高');
ok(paintImageDimensions(JPEG)?.width === 3 && paintImageDimensions(JPEG)?.height === 2, 'JPEG 宽高');
ok(paintImageDimensions(WEBP)?.width === 4 && paintImageDimensions(WEBP)?.height === 5, 'WebP 宽高');

const png = inspectPaintImage(PNG);
ok(png.ok === true && png.ext === 'png' && png.width === 1, 'inspect PNG 通过');
ok(inspectPaintImage(Buffer.alloc(0)).code === 'PAINT_BAD_IMAGE', '空图拒绝');
ok(inspectPaintImage(Buffer.from('not an image')).code === 'PAINT_BAD_IMAGE', '非图拒绝');
ok(inspectPaintImage(PNG, { maxBytes: 10 }).code === 'PAINT_TOO_LARGE', '大小上限');
ok(inspectPaintImage(PNG, { maxPixels: 0 }).code === 'PAINT_TOO_LARGE', '像素上限');

ok(paintImageExt('image/jpeg') === 'jpg' && paintImageExt('text/plain') === 'png', '扩展名兜底');
ok(formatPaintBytes(2048) === '2KB' && formatPaintBytes(2 * 1024 * 1024) === '2.0MB', '大小可读');

console.log(`✅ test-paint-image：${pass} 项通过`);
