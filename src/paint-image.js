/**
 * @file src/paint-image.js
 * @role 画画参考图/成片的纯校验：类型、宽高、大小、像素上限（不写文件）
 * @exports PAINT_IMAGE_TYPES, detectPaintImageType, paintImageDimensions,
 *          inspectPaintImage, paintImageExt, formatPaintBytes
 * @note 只接受 PNG/JPEG/WebP；GIF/HEIC/视频一律拒绝，提示先转 PNG。
 *       不做解码/缩放，避免把大图整块解到内存；只读文件头。
 */

export const PAINT_IMAGE_TYPES = Object.freeze([
  Object.freeze({ mime: 'image/png', ext: 'png', label: 'PNG' }),
  Object.freeze({ mime: 'image/jpeg', ext: 'jpg', label: 'JPEG' }),
  Object.freeze({ mime: 'image/webp', ext: 'webp', label: 'WebP' }),
]);

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 40_000_000;

function asBuffer(value) {
  return Buffer.isBuffer(value) ? value : (value instanceof Uint8Array ? Buffer.from(value) : null);
}

/** 从文件头识别 PNG/JPEG/WebP；未知返回 null。 */
export function detectPaintImageType(buffer) {
  const buf = asBuffer(buffer);
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return PAINT_IMAGE_TYPES[0];
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return PAINT_IMAGE_TYPES[1];
  }
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return PAINT_IMAGE_TYPES[2];
  }
  return null;
}

/** 读 PNG/JPEG/WebP 的宽高；读不到返回 null。 */
export function paintImageDimensions(buffer, type = null) {
  const buf = asBuffer(buffer);
  if (!buf || buf.length < 24) return null;
  const hit = type || detectPaintImageType(buf);
  if (!hit) return null;
  try {
    if (hit.mime === 'image/png') {
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    }
    if (hit.mime === 'image/jpeg') {
      let offset = 2;
      while (offset + 9 < buf.length) {
        if (buf[offset] !== 0xff) { offset += 1; continue; }
        const marker = buf[offset + 1];
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
          offset += 2;
          continue;
        }
        const len = buf.readUInt16BE(offset + 2);
        if (len < 2) return null;
        // SOF0–SOF15，排除 DHT/DAC/DNL/DRI
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
        }
        offset += 2 + len;
      }
      return null;
    }
    // WebP：VP8X / VP8L / VP8
    const fourcc = buf.toString('ascii', 12, 16);
    if (fourcc === 'VP8X' && buf.length >= 30) {
      const width = 1 + buf[24] + (buf[25] << 8) + (buf[26] << 16);
      const height = 1 + buf[27] + (buf[28] << 8) + (buf[29] << 16);
      return { width, height };
    }
    if (fourcc === 'VP8L' && buf.length >= 25) {
      const bits = [buf[21], buf[22], buf[23], buf[24]];
      const width = 1 + (((bits[1] & 0x3f) << 8) | bits[0]);
      const height = 1 + (((bits[3] & 0x0f) << 10) | (bits[2] << 2) | ((bits[1] & 0xc0) >> 6));
      return { width, height };
    }
    if (fourcc === 'VP8 ' && buf.length >= 30) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return { width, height };
    }
  } catch {}
  return null;
}

/**
 * 校验一张图；成功返回 `{ok:true,mime,ext,label,width,height,bytes}`，失败返回 `{ok:false,code,error,hint}`。
 * @param {Buffer|Uint8Array} buffer
 * @param {{maxBytes?:number,maxPixels?:number}} [limits]
 */
export function inspectPaintImage(buffer, { maxBytes = MAX_BYTES, maxPixels = MAX_PIXELS } = {}) {
  const buf = asBuffer(buffer);
  if (!buf || !buf.length) {
    return { ok: false, code: 'PAINT_BAD_IMAGE', error: '图片是空的', hint: '重新导出 PNG/JPEG/WebP 再传' };
  }
  if (buf.length > maxBytes) {
    return {
      ok: false, code: 'PAINT_TOO_LARGE',
      error: `图片太大（${formatPaintBytes(buf.length)}，上限 ${formatPaintBytes(maxBytes)}）`,
      hint: '压到 8MB 以内再传；参考图不需要原图分辨率',
    };
  }
  const type = detectPaintImageType(buf);
  if (!type) {
    return {
      ok: false, code: 'PAINT_BAD_IMAGE',
      error: '不是支持的图片（只收 PNG / JPEG / WebP）',
      hint: 'GIF/HEIC/视频请先转成 PNG 再传',
    };
  }
  const dims = paintImageDimensions(buf, type);
  if (!dims || !dims.width || !dims.height) {
    return { ok: false, code: 'PAINT_BAD_IMAGE', error: '读不出图片宽高，文件可能损坏', hint: '重新导出一次' };
  }
  if (dims.width * dims.height > maxPixels) {
    return {
      ok: false, code: 'PAINT_TOO_LARGE',
      error: `图片像素太大（${dims.width}×${dims.height}）`,
      hint: '缩到 4000 万像素以内；8GB 显存建议长边 ≤2048',
    };
  }
  return {
    ok: true, mime: type.mime, ext: type.ext, label: type.label,
    width: dims.width, height: dims.height, bytes: buf.length,
  };
}

/** 给未知 mime 的扩展名兜底；未知返回 png。 */
export function paintImageExt(mime = '') {
  const hit = PAINT_IMAGE_TYPES.find((item) => item.mime === String(mime).toLowerCase());
  return hit?.ext || 'png';
}

/** 人类可读大小。 */
export function formatPaintBytes(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  if (n >= 1024) return `${Math.round(n / 1024)}KB`;
  return `${n}B`;
}
