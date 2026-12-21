/**
 * @file src/vision-image.js
 * @role P57-R18-fix2：给模型看的图片先过体积闸——DSH 的 MCP 图片准入用一条 base64 正则
 *       `/^(?:[A-Za-z0-9+/]{4})*(?:…)?$/` 校验，base64 超过约 2.7MB 时 V8 会抛
 *       `Maximum call stack size exceeded`，整张图被替换成「image unavailable」。
 *       实测：2.67MB base64 通过、5.33MB 抛错；官方压缩发生在正则**之后**，救不了。
 *       所以这里在网关/MCP 这一侧把超阈值的图用 ffmpeg 缩成 JPEG 预览（长边 ≤1600），
 *       原图仍原样留在 uploads/ 里，只在给模型看时用预览。
 * @exports VISION_BASE64_MAX, VISION_RAW_BYTES, VISION_MAX_SIDE, planVisionImage,
 *          ffmpegPathOf, shrinkForVision
 * @depends node:fs / node:path / node:crypto / node:child_process（ffmpeg）
 * @note 缓存只写 `<数据根>/cache/mobile-vision/`；失败不抛，返回 {ok:false, reason}，调用方降级成一行说明。
 *       不把任何路径/ffmpeg 输出写进模型正文。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** base64 安全上限：实测 2,796,202（2.67MB）通过；留余量取 2.4MB。 */
export const VISION_BASE64_MAX = 2_400_000;
/** 原始字节上限（≈2.4MB base64）。超过就走 ffmpeg 预览。 */
export const VISION_RAW_BYTES = 1_800_000;
export const VISION_MAX_SIDE = 1600;
const JPEG_QUALITY = '3';

/** 只看长度决定要不要缩；纯函数，测试直接调。 */
export function planVisionImage({ bytes = 0, base64Length = 0 } = {}) {
  const raw = Math.max(0, Number(bytes) || 0);
  const b64 = Math.max(0, Number(base64Length) || 0) || Math.ceil((raw * 4) / 3);
  return { shrink: b64 > VISION_BASE64_MAX, maxSide: VISION_MAX_SIDE };
}

/** ffmpeg 位置：显式 env → PATH（本机 <本机路径>）。 */
export function ffmpegPathOf(env = process.env) {
  const explicit = String(env?.FFMPEG_PATH ?? '').trim();
  return explicit || 'ffmpeg';
}

function hashOf(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 24);
}

function runFfmpeg(ffmpegPath, inputFile, outputFile, maxSide, timeoutMs) {
  const scale = `scale=${maxSide}:${maxSide}:force_original_aspect_ratio=decrease`;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', inputFile,
    '-vf', scale,
    '-q:v', JPEG_QUALITY,
    '-map_metadata', '-1',
    '-frames:v', '1',
    outputFile,
  ];
  const result = spawnSync(ffmpegPath, args, { timeout: timeoutMs, windowsHide: true, stdio: 'ignore' });
  return result && result.status === 0;
}

/**
 * 把一张超阈值图片缩成 JPEG 预览并缓存。
 * @param {Buffer} buffer 原图字节
 * @param {{cacheDir?:string, ffmpegPath?:string, maxSide?:number, timeoutMs?:number}} [options]
 * @returns {{ok:true, data:Buffer, mimeType:'image/jpeg', cached:boolean, maxSide:number}|
 *           {ok:false, reason:string}}
 */
export function shrinkForVision(buffer, options = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length <= 0) return { ok: false, reason: '图片是空的' };
  const maxSide = Math.max(240, Math.min(4096, Math.round(Number(options.maxSide) || VISION_MAX_SIDE)));
  const cacheDir = String(options.cacheDir ?? '').trim();
  const ffmpegPath = String(options.ffmpegPath ?? '').trim() || ffmpegPathOf();
  const timeoutMs = Math.max(3000, Math.min(60000, Math.round(Number(options.timeoutMs) || 20000)));
  if (!cacheDir) return { ok: false, reason: '没有可用的预览缓存目录' };
  let dirReady = false;
  try { fs.mkdirSync(cacheDir, { recursive: true }); dirReady = true; } catch { dirReady = false; }
  if (!dirReady) return { ok: false, reason: '预览缓存目录不可写' };
  const stem = `${hashOf(buffer)}-${maxSide}`;
  const cachedFile = path.join(cacheDir, `${stem}.jpg`);
  try {
    const stat = fs.statSync(cachedFile);
    if (stat.isFile() && stat.size > 0 && stat.size <= VISION_RAW_BYTES * 2) {
      return { ok: true, data: fs.readFileSync(cachedFile), mimeType: 'image/jpeg', cached: true, maxSide };
    }
  } catch { /* 没缓存，继续生成 */ }
  const tmpInput = path.join(cacheDir, `.${stem}.in.img`);
  // 输出必须带 .jpg：ffmpeg 靠扩展名选封装器（.tmp 会报「Unable to find a suitable output format」）。
  const tmpOutput = path.join(cacheDir, `.${stem}.out.jpg`);
  try {
    fs.writeFileSync(tmpInput, buffer);
    if (!runFfmpeg(ffmpegPath, tmpInput, tmpOutput, maxSide, timeoutMs)) {
      return { ok: false, reason: 'ffmpeg 缩图失败' };
    }
    let out = null;
    try { out = fs.readFileSync(tmpOutput); } catch { out = null; }
    if (!out || out.length <= 0) return { ok: false, reason: '缩图结果为空' };
    if (out.length > VISION_RAW_BYTES) {
      // 一刀 q3 还不够小：再降一档（1200 宽 / q6），只试一次。
      const smaller = Math.min(maxSide, 1200);
      if (smaller < maxSide) {
        try { fs.unlinkSync(tmpOutput); } catch {}
        if (!runFfmpeg(ffmpegPath, tmpInput, tmpOutput, smaller, timeoutMs)) {
          return { ok: false, reason: 'ffmpeg 二次缩图失败' };
        }
        try { out = fs.readFileSync(tmpOutput); } catch { out = null; }
      }
      if (!out || out.length > VISION_RAW_BYTES) return { ok: false, reason: '缩图后仍然太大' };
    }
    try { fs.renameSync(tmpOutput, cachedFile); } catch {
      try { fs.writeFileSync(cachedFile, out); } catch {}
    }
    return { ok: true, data: out, mimeType: 'image/jpeg', cached: false, maxSide };
  } finally {
    for (const file of [tmpInput, tmpOutput]) {
      try { fs.unlinkSync(file); } catch {}
    }
  }
}
