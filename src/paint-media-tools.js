/**
 * @file src/paint-media-tools.js
 * @role 画画缩略图/首帧/波形与媒体探测（P43-R6）：ffmpeg 命令拼装 + 容错执行
 * @exports paintThumbExt, paintThumbArgs, parsePaintMediaProbe, makePaintThumb, probePaintMedia
 * @depends node:fs/node:path/node:child_process
 * @note 只读源文件、只写缩略图缓存目录；缺 ffmpeg/失败返回可读错误，不阻塞作品库列表。
 *       命令拼装与结果解析是纯函数，测试不依赖本机 ffmpeg。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const PAINT_THUMB_EXT = 'jpg';
const THUMB_TIMEOUT_MS = 20000;

export function paintThumbExt() {
  return PAINT_THUMB_EXT;
}

/** 缩略图命令：图片缩放、视频抽首帧、音乐画波形。 */
export function paintThumbArgs({ source = '', output = '', mediaType = 'image', size = 360 } = {}) {
  const src = String(source || '');
  const out = String(output || '');
  const width = Math.min(1024, Math.max(120, Math.round(Number(size) || 360)));
  const base = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (mediaType === 'music' || mediaType === 'audio') {
    const height = Math.max(60, Math.round(width * 0.375));
    return [...base, '-i', src, '-filter_complex', `showwavespic=s=${width}x${height}:colors=#4d6bfe`, '-frames:v', '1', out];
  }
  if (mediaType === 'video') {
    return [
      ...base, '-ss', '0.3', '-i', src,
      '-vf', `scale=${width}:-2:force_original_aspect_ratio=decrease`,
      '-frames:v', '1', '-q:v', '4', out,
    ];
  }
  return [
    ...base, '-i', src,
    '-vf', `scale=${width}:-2:force_original_aspect_ratio=decrease`,
    '-frames:v', '1', '-q:v', '4', out,
  ];
}

/** ffmpeg -i 的 stderr → 时长/宽高/fps；读不到回 0。 */
export function parsePaintMediaProbe(text = '') {
  const raw = String(text || '');
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(raw);
  const dim = /,\s*(\d{2,5})x(\d{2,5})[,\s]/.exec(raw);
  const fps = /(\d+(?:\.\d+)?)\s*fps/.exec(raw);
  return {
    durationSec: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0,
    width: dim ? Number(dim[1]) : 0,
    height: dim ? Number(dim[2]) : 0,
    fps: fps ? Number(fps[1]) : 0,
  };
}

function runFfmpeg(run, ffmpeg, args, timeoutMs = THUMB_TIMEOUT_MS) {
  return run(ffmpeg, args, {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: Math.max(1000, Number(timeoutMs) || THUMB_TIMEOUT_MS),
  });
}

/**
 * 生成一张缩略图（jpg）；失败返回 code/error/hint，不抛。
 * @param {{source:string, output:string, mediaType?:string, size?:number,
 *   ffmpeg?:string, run?:Function, timeoutMs?:number}} input
 */
export function makePaintThumb({
  source = '', output = '', mediaType = 'image', size = 360,
  ffmpeg = '', run = execFileSync, timeoutMs = THUMB_TIMEOUT_MS,
} = {}) {
  const src = String(source || '');
  const out = String(output || '');
  if (!src || !out) return { ok: false, code: 'PAINT_THUMB_ARGS', error: '缺少缩略图源文件/输出路径' };
  if (!ffmpeg) {
    return {
      ok: false, code: 'PAINT_FFMPEG_MISSING',
      error: '找不到 ffmpeg，缩略图生成不了',
      hint: '装 ffmpeg（winget install ffmpeg）或设置 FFMPEG 环境变量；列表仍可看原图',
    };
  }
  try {
    fs.mkdirSync(path.dirname(out), { recursive: true });
    runFfmpeg(run, ffmpeg, paintThumbArgs({ source: src, output: out, mediaType, size }), timeoutMs);
    if (!fs.existsSync(out)) {
      return { ok: false, code: 'PAINT_THUMB_EMPTY', error: '缩略图没生成出来', hint: '看源文件是否损坏；列表仍可看原图' };
    }
    return { ok: true, path: out };
  } catch (error) {
    return {
      ok: false, code: 'PAINT_THUMB_FAILED',
      error: `缩略图失败：${String(error?.message ?? error).slice(0, 200)}`,
      hint: '源文件可能损坏或 ffmpeg 不支持该格式；列表仍可看原图',
    };
  }
}

/** 读媒体时长/宽高/fps；失败返回 null，不阻塞索引。 */
export function probePaintMedia({ source = '', ffmpeg = '', run = execFileSync } = {}) {
  if (!ffmpeg) return null;
  try {
    const text = runFfmpeg(run, ffmpeg, ['-hide_banner', '-i', String(source || '')], 15000);
    return parsePaintMediaProbe(text);
  } catch (error) {
    return parsePaintMediaProbe(String(error?.stderr || error?.message || ''));
  }
}
