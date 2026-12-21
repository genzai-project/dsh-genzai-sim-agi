/**
 * @file src/paint-media.js
 * @role 画画多媒体的纯归一/校验（P43-R2）：kind/尺寸/张数/种子/扩图/角度/蒙版
 * @exports PAINT_MEDIA_TYPES, PAINT_IMAGE_KINDS, PAINT_KIND_LABELS, PAINT_COMMAND_KINDS,
 *          normalizePaintKind, paintMediaTypeOf, paintKindLabel, normalizePaintCommand,
 *          normalizePaintSize, normalizePaintCount, normalizePaintSeed,
 *          normalizePaintOutpaint, normalizePaintAngle, validatePaintMask
 * @depends ./paint-image.js
 * @note 纯函数、无 IO；不读配置、不写文件；错误统一 code/error/hint。
 */

import { inspectPaintImage, formatPaintBytes } from './paint-image.js';

export const PAINT_MEDIA_TYPES = Object.freeze(['image', 'video', 'music']);

export const PAINT_VIDEO_TYPES = Object.freeze([
  Object.freeze({ mime: 'video/mp4', ext: 'mp4' }),
  Object.freeze({ mime: 'video/webm', ext: 'webm' }),
  Object.freeze({ mime: 'video/quicktime', ext: 'mov' }),
]);

export const PAINT_AUDIO_TYPES = Object.freeze([
  Object.freeze({ mime: 'audio/flac', ext: 'flac' }),
  Object.freeze({ mime: 'audio/wav', ext: 'wav' }),
  Object.freeze({ mime: 'audio/mpeg', ext: 'mp3' }),
  Object.freeze({ mime: 'audio/mp4', ext: 'm4a' }),
  Object.freeze({ mime: 'audio/ogg', ext: 'ogg' }),
]);

/** 视频 mime → 扩展名；未知回 mp4。 */
export function paintVideoExt(mime = '') {
  const hit = PAINT_VIDEO_TYPES.find((item) => item.mime === String(mime).toLowerCase());
  return hit?.ext || 'mp4';
}

/** 音频 mime → 扩展名；未知回 flac。 */
export function paintAudioExt(mime = '') {
  const hit = PAINT_AUDIO_TYPES.find((item) => item.mime === String(mime).toLowerCase());
  return hit?.ext || 'flac';
}

/** 音乐时长：30–300 秒，默认 60；不足 30 按 30，过长按 300。 */
export function normalizeMusicDuration(value) {
  const n = Math.round(Number(value) || 60);
  return Math.min(300, Math.max(30, n));
}

/**
 * 带歌词校验：instrumental=true 时忽略歌词；否则必须有 [Verse] 和 [Chorus]。
 * @param {string} lyrics
 * @param {{instrumental?:boolean}} options
 */
export function validateMusicLyrics(lyrics, { instrumental = true } = {}) {
  if (instrumental) return { ok: true, lyrics: '' };
  const text = String(lyrics ?? '').trim();
  if (!text) {
    return {
      ok: false, code: 'PAINT_LYRICS_REQUIRED',
      error: '带歌词的歌需要歌词',
      hint: '按 [Verse] 和 [Chorus] 两段写；只要曲子就把“纯音乐”打开',
    };
  }
  if (!/\[Verse\]/.test(text) || !/\[Chorus\]/.test(text)) {
    return {
      ok: false, code: 'PAINT_LYRICS_FORMAT',
      error: '歌词格式不对：需要 [Verse] 和 [Chorus] 两段',
      hint: '例如：[Verse]\\n第一句\\n第二句\\n\\n[Chorus]\\n副歌一句\\n副歌两句',
    };
  }
  return { ok: true, lyrics: text.slice(0, 4000) };
}

export const PAINT_IMAGE_KINDS = Object.freeze([
  'image', 'edit', 'inpaint', 'outpaint', 'remove', 'angle', 'upscale',
]);

export const PAINT_KIND_LABELS = Object.freeze({
  image: '文生图',
  edit: '参考图改图',
  inpaint: '局部重绘',
  outpaint: '扩图',
  remove: '元素移除',
  angle: '转角度',
  upscale: '放大',
  video: '视频',
  music: '音乐',
});

const IMAGE_KIND_SET = new Set(PAINT_IMAGE_KINDS);
const ALL_KIND_SET = new Set([...PAINT_IMAGE_KINDS, 'video', 'music']);
const RATIOS = Object.freeze({
  '1:1': [1, 1],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '16:9': [16, 9],
  '9:16': [9, 16],
  '3:2': [3, 2],
  '2:3': [2, 3],
});

function intValue(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function snap16(value) {
  return Math.max(64, Math.round(value / 16) * 16);
}

/** 任意输入 → 规范 kind；未知返回 null。 */
export function normalizePaintKind(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'text2img' || raw === 'txt2img') return 'image';
  if (raw === 'img2img') return 'edit';
  return ALL_KIND_SET.has(raw) ? raw : null;
}

/** kind 属于哪一类媒体；未知返回空串。 */
export function paintMediaTypeOf(kind) {
  const k = normalizePaintKind(kind);
  if (!k) return '';
  if (k === 'video') return 'video';
  if (k === 'music') return 'music';
  return IMAGE_KIND_SET.has(k) ? 'image' : '';
}

export function paintKindLabel(kind) {
  return PAINT_KIND_LABELS[normalizePaintKind(kind)] || String(kind ?? '') || '未知';
}

/** 主循环 payload 能派的全部类型（P43-R5；3D 明确不做）。 */
export const PAINT_COMMAND_KINDS = Object.freeze([...PAINT_IMAGE_KINDS, 'video', 'music']);

const MEDIA_ALIASES = Object.freeze({
  image: 'image', img: 'image', picture: 'image', photo: 'image', text2img: 'image', txt2img: 'image',
  video: 'video', movie: 'video', clip: 'video',
  music: 'music', audio: 'music', song: 'music', sound: 'music',
});

function mediaAlias(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  const base = raw.split('/')[0].split('+')[0];
  return MEDIA_ALIASES[base] || '';
}

/**
 * 主循环命令 payload → 规范 kind/mediaType（R5）。
 * 接受 kind（image/text2img/edit/inpaint/outpaint/remove/angle/upscale/video/music）
 * 和 media/mediaType（image|video|music，也认 video/mp4、audio/flac 这类 mime）。
 * 3D 一律拒收，并给可读错误。
 * @param {object} payload
 * @returns {{ok:true,kind:string,mediaType:string}|{ok:false,code:string,error:string,hint:string}}
 */
export function normalizePaintCommand(payload = {}) {
  const raw = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const kindRaw = String(raw.kind ?? '').trim().toLowerCase();
  const mediaRaw = String(raw.mediaType ?? raw.media ?? '').trim().toLowerCase();
  if (kindRaw === '3d' || mediaRaw.includes('3d')) {
    return {
      ok: false, code: 'PAINT_MEDIA_UNSUPPORTED',
      error: '画画只做图片、视频、音乐，不做 3D',
      hint: '本代按拍板不做 3D；视频派 kind=video，音乐派 kind=music',
    };
  }
  const media = mediaAlias(mediaRaw);
  if (mediaRaw && !media) {
    return {
      ok: false, code: 'PAINT_MEDIA_UNKNOWN',
      error: `没有这种媒体类型：${String(raw.mediaType ?? raw.media).slice(0, 40)}`,
      hint: '可用：image / video / music',
    };
  }
  let kind = '';
  if (kindRaw) {
    kind = normalizePaintKind(kindRaw);
    if (!kind) {
      return {
        ok: false, code: 'PAINT_KIND_UNKNOWN',
        error: `没有这种画画类型：${kindRaw.slice(0, 40)}`,
        hint: '可用：image/text2img/edit/inpaint/outpaint/remove/angle/upscale/video/music',
      };
    }
  }
  if (kind && media && paintMediaTypeOf(kind) !== media) {
    return {
      ok: false, code: 'PAINT_KIND_MISMATCH',
      error: `kind=${kind} 和 media=${media} 对不上`,
      hint: '图片用 media=image，视频用 kind=video，音乐用 kind=music',
    };
  }
  const resolved = kind || media || 'image';
  return { ok: true, kind: resolved, mediaType: paintMediaTypeOf(resolved) };
}

/**
 * 尺寸归一：支持 "1024x1024" / {width,height} / "16:9"；maxSide 为长边上限。
 * 返回 16 的倍数，最小 64。
 */
export function normalizePaintSize(size, { maxSide = 1024, fallbackSide = 768 } = {}) {
  const max = Math.max(256, intValue(maxSide, 1024));
  const fallback = snap16(Math.min(max, intValue(fallbackSide, 768)));
  if (size && typeof size === 'object' && !Array.isArray(size)) {
    const w = intValue(size.width, 0);
    const h = intValue(size.height, 0);
    if (w > 0 && h > 0) {
      const scale = Math.min(1, max / Math.max(w, h));
      return { width: snap16(w * scale), height: snap16(h * scale) };
    }
    return { width: fallback, height: fallback };
  }
  const raw = String(size ?? '').trim().toLowerCase();
  if (!raw) return { width: fallback, height: fallback };
  const ratio = RATIOS[raw.replace(/\s+/g, '')];
  if (ratio) {
    const [rw, rh] = ratio;
    const long = max;
    return rw >= rh
      ? { width: snap16(long), height: snap16((long * rh) / rw) }
      : { width: snap16((long * rw) / rh), height: snap16(long) };
  }
  const m = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(raw);
  if (m) {
    const w = Number(m[1]);
    const h = Number(m[2]);
    const scale = Math.min(1, max / Math.max(w, h));
    return { width: snap16(w * scale), height: snap16(h * scale) };
  }
  return { width: fallback, height: fallback };
}

export function normalizePaintCount(value, max = 4) {
  return clamp(intValue(value, 1), 1, Math.max(1, intValue(max, 4)));
}

export function normalizePaintSeed(value) {
  const n = intValue(value, 0);
  return n > 0 ? Math.min(n, 2147483647) : 0;
}

/**
 * 扩图四方向归一 + 4MP 上限。
 * @param {{left?:number,top?:number,right?:number,bottom?:number}} input
 * @param {{sourceWidth?:number,sourceHeight?:number,maxSide?:number,maxMegapixels?:number}} options
 * @returns {{ok:true,params:{left:number,top:number,right:number,bottom:number,megapixels:number},
 *   outputWidth:number,outputHeight:number,megapixels:number,clamped:boolean}
 *   | {ok:false,code:string,error:string,hint:string}}
 */
export function normalizePaintOutpaint(input, {
  sourceWidth = 0, sourceHeight = 0, maxSide = 2048, maxMegapixels = 4,
} = {}) {
  const srcW = intValue(sourceWidth, 0);
  const srcH = intValue(sourceHeight, 0);
  if (!(srcW > 0 && srcH > 0)) {
    return {
      ok: false, code: 'PAINT_OUTPAINT_NO_SOURCE',
      error: '扩图需要先知道原图宽高', hint: '先选一张收件箱/成片里的图，再填四边像素',
    };
  }
  const sideMax = clamp(intValue(maxSide, 2048), 16, 4096);
  const maxPixels = Math.max(0.25, Number(maxMegapixels) || 4) * 1_000_000;
  if (srcW * srcH > maxPixels) {
    return {
      ok: false, code: 'PAINT_OUTPAINT_TOO_LARGE',
      error: `原图已经 ${(srcW * srcH / 1e6).toFixed(1)}MP，超过扩图上限 ${(maxPixels / 1e6).toFixed(1)}MP`,
      hint: '先把原图缩到 4MP 以内再扩；8GB 显存建议长边 ≤2048',
    };
  }
  const readSide = (value) => clamp(intValue(value, 0), 0, sideMax);
  let left = readSide(input?.left);
  let top = readSide(input?.top);
  let right = readSide(input?.right);
  let bottom = readSide(input?.bottom);
  let clamped = [left, top, right, bottom].some((value, index) => value !== intValue(
    [input?.left, input?.top, input?.right, input?.bottom][index], 0,
  ));
  if (!left && !top && !right && !bottom) {
    return {
      ok: false, code: 'PAINT_OUTPAINT_PARAMS',
      error: '扩图至少要有一个方向大于 0',
      hint: '例如右扩 256、上扩 128；四边都是 0 等于没扩',
    };
  }
  let width = srcW + left + right;
  let height = srcH + top + bottom;
  if (width * height > maxPixels) {
    const scale = Math.sqrt(maxPixels / (width * height));
    left = Math.round(left * scale);
    top = Math.round(top * scale);
    right = Math.round(right * scale);
    bottom = Math.round(bottom * scale);
    width = srcW + left + right;
    height = srcH + top + bottom;
    clamped = true;
    // 四舍五入后可能还差一点；从最大边往下收，保证不超过上限。
    while (width * height > maxPixels) {
      if (right >= left && right >= top && right >= bottom && right > 0) right -= 1;
      else if (left >= top && left >= bottom && left > 0) left -= 1;
      else if (top >= bottom && top > 0) top -= 1;
      else if (bottom > 0) bottom -= 1;
      else break;
      width = srcW + left + right;
      height = srcH + top + bottom;
    }
  }
  const megapixels = Number(((width * height) / 1e6).toFixed(3));
  return {
    ok: true,
    params: { left, top, right, bottom, megapixels },
    outputWidth: width,
    outputHeight: height,
    megapixels,
    clamped,
  };
}

/**
 * 角度归一：水平 0–360、俯仰 -30~60、远近 1–10；mode=scene|character。
 * 超范围先夹紧并标记 clamped，不直接失败（滑杆更顺手）。
 */
export function normalizePaintAngle(input = {}) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const hRaw = intValue(raw.horizontal ?? raw.horizontalAngle, 0);
  const pRaw = intValue(raw.pitch ?? raw.pitchAngle, 0);
  const dRaw = Number(raw.distance ?? raw.cameraDistance ?? 5);
  const horizontal = clamp(hRaw, 0, 360);
  const pitch = clamp(pRaw, -30, 60);
  const distance = clamp(Number.isFinite(dRaw) ? Math.round(dRaw * 10) / 10 : 5, 1, 10);
  const mode = String(raw.mode ?? '').trim().toLowerCase() === 'character' ? 'character' : 'scene';
  return {
    ok: true,
    horizontal,
    pitch,
    distance,
    mode,
    clamped: horizontal !== hRaw || pitch !== pRaw || distance !== (Number.isFinite(dRaw) ? Math.round(dRaw * 10) / 10 : 5),
  };
}

/**
 * 蒙版校验：只收 PNG、尺寸与原图一致、≤8MB。
 * @param {Buffer|Uint8Array} buffer
 * @param {{sourceWidth?:number,sourceHeight?:number,maxBytes?:number}} options
 */
export function validatePaintMask(buffer, {
  sourceWidth = 0, sourceHeight = 0, maxBytes = 8 * 1024 * 1024,
} = {}) {
  const checked = inspectPaintImage(buffer, { maxBytes, maxPixels: 40_000_000 });
  if (!checked.ok) {
    const code = checked.code === 'PAINT_TOO_LARGE' ? 'PAINT_MASK_TOO_LARGE' : 'PAINT_MASK_INVALID';
    return {
      ok: false, code,
      error: checked.error || '蒙版不是有效图片',
      hint: checked.hint || `蒙版要 PNG 黑白图，最大 ${formatPaintBytes(maxBytes)}`,
    };
  }
  if (checked.mime !== 'image/png') {
    return {
      ok: false, code: 'PAINT_MASK_INVALID',
      error: '蒙版只收 PNG 黑白图',
      hint: 'JPEG/WebP 会把边缘压糊；请导出 PNG 再传',
    };
  }
  const srcW = intValue(sourceWidth, 0);
  const srcH = intValue(sourceHeight, 0);
  if (srcW > 0 && srcH > 0 && (checked.width !== srcW || checked.height !== srcH)) {
    return {
      ok: false, code: 'PAINT_MASK_MISMATCH',
      error: `蒙版尺寸 ${checked.width}×${checked.height} 和原图 ${srcW}×${srcH} 不一致`,
      hint: '蒙版必须和原图同尺寸；先按原图尺寸导出黑白蒙版',
    };
  }
  return { ok: true, ...checked };
}
