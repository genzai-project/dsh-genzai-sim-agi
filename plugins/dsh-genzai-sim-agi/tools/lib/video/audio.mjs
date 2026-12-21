/**
 * @file video/audio.mjs
 * @role 本地耳朵的音频面：ffmpeg 抽 16k 单声道 PCM16 WAV、读时长、切窗/切段、临时目录清理。
 * @exports AUDIO_SAMPLE_RATE, AUDIO_CHANNELS, DEFAULT_WINDOW_SEC, DEFAULT_OVERLAP_SEC,
 *          inputArgs, buildExtractArgs, extractWav, probeDuration, sliceWav,
 *          planChunks, chunkWav, makeTempDir, cleanupTempDir, tempDirIsSafe, formatTime
 * @note 只认统一取源形状（`{kind:'url',url,headers}` / `{kind:'file',file}`），不认 B站；
 *       直链用 `-headers`（Referer/UA，R1 实测只带这两个就够）+ 输入侧 `-ss`（Range，不下载整片）。
 *       临时目录只从 `data/video/tmp` 或 `$env:TEMP` 派生，名字必须是 `genzai-*`；删前打印并断言。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

export const AUDIO_SAMPLE_RATE = 16000;
export const AUDIO_CHANNELS = 1;
export const DEFAULT_WINDOW_SEC = 30;
export const DEFAULT_OVERLAP_SEC = 0.3;
export const MIN_WINDOW_SEC = 1;
export const MAX_WINDOW_SEC = 600;

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** `0` → `0.0s`；`65.4` → `1:05.4`（给台词时间码用）。 */
export function formatTime(sec) {
  const total = Math.max(0, asNumber(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = s.toFixed(1).padStart(4, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

/** 取源 → ffmpeg 输入参数（`-i` 在内；直链带 `-headers`）。纯函数。 */
export function inputArgs(source) {
  if (!source) throw Object.assign(new Error('没有音频源'), { code: 'ASR_AUDIO_NO_SOURCE' });
  if (typeof source === 'string') return ['-i', source];
  if (source.kind === 'url') {
    return ['-headers', String(source.headers ?? ''), '-i', String(source.url ?? '')];
  }
  const file = source.file || source.path;
  if (!file) throw Object.assign(new Error('音频源缺少 file/url'), { code: 'ASR_AUDIO_NO_SOURCE' });
  return ['-i', String(file)];
}

/**
 * 抽 WAV 的完整参数（纯函数，测试用）。
 * 先 `-ss`（输入侧 seek）再 `-t`；输出固定 16k 单声道 PCM16。
 */
export function buildExtractArgs({ src, from = 0, to = null, outPath = '' } = {}) {
  if (!outPath) throw Object.assign(new Error('缺少输出路径'), { code: 'ASR_AUDIO_NO_OUT' });
  const start = Math.max(0, asNumber(from));
  const end = to == null ? null : Math.max(start, asNumber(to));
  const seek = start > 0.001 ? ['-ss', start.toFixed(3)] : [];
  const span = end != null && end > start + 0.001 ? ['-t', (end - start).toFixed(3)] : [];
  return [
    '-hide_banner', '-loglevel', 'error', '-y',
    ...seek, ...inputArgs(src), ...span,
    '-vn', '-ac', String(AUDIO_CHANNELS), '-ar', String(AUDIO_SAMPLE_RATE), '-c:a', 'pcm_s16le',
    String(outPath),
  ];
}

function stderrTail(error) {
  const raw = String(error?.stderr ?? error?.message ?? error ?? '');
  return raw.split(/\r?\n/).filter((line) => line.trim()).slice(-4).join(' ').slice(-400);
}

/**
 * 抽音频到 `outPath`（16k 单声道 PCM16 wav）。
 * @returns {{ok:true,outPath:string,bytes:number,ms:number}|{ok:false,code:string,error:string}}
 */
export function extractWav({
  src, from = 0, to = null, outPath = '', ffmpeg = '', timeoutMs = 180000,
  spawnSyncImpl = execFileSync, now = Date.now,
} = {}) {
  const started = now();
  try {
    const args = buildExtractArgs({ src, from, to, outPath });
    fs.mkdirSync(path.dirname(String(outPath)), { recursive: true });
    spawnSyncImpl(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: Math.max(1000, asNumber(timeoutMs, 180000)) });
    const bytes = fs.statSync(String(outPath)).size;
    if (!(bytes > 44)) {
      try { fs.rmSync(String(outPath), { force: true }); } catch {}
      return { ok: false, code: 'ASR_AUDIO_EMPTY', error: '抽出来的音频是空的（可能没有音轨）' };
    }
    return { ok: true, outPath: String(outPath), bytes, ms: Math.max(0, now() - started) };
  } catch (error) {
    try { fs.rmSync(String(outPath), { force: true }); } catch {}
    const timedOut = error?.code === 'ETIMEDOUT' || /timed out/i.test(String(error?.message ?? ''));
    return {
      ok: false,
      code: timedOut ? 'ASR_AUDIO_TIMEOUT' : 'ASR_AUDIO_FAILED',
      error: timedOut
        ? `抽音频超过 ${Math.round(asNumber(timeoutMs, 180000) / 1000)} 秒`
        : `ffmpeg 抽音频失败：${stderrTail(error)}`,
    };
  }
}

/**
 * 读时长（秒）。`input` 可以是文件路径或统一取源对象；直链带 headers。
 * 失败返回 0（调用方自己决定报什么错）。
 */
export function probeDuration(input, {
  ffmpeg = '', timeoutMs = 30000, spawnSyncImpl = spawnSync,
} = {}) {
  try {
    const args = ['-hide_banner', ...inputArgs(input)];
    const r = spawnSyncImpl(ffmpeg, args, { encoding: 'utf8', windowsHide: true, timeout: Math.max(1000, timeoutMs) });
    const text = `${r?.stderr ?? ''}\n${r?.stdout ?? ''}`;
    const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  } catch {
    return 0;
  }
}

/** 本地 wav 切片（给测试/调试用；生产走 extractWav）。 */
export function sliceWav({
  input, outPath = '', from = 0, to = null, ffmpeg = '', timeoutMs = 60000, spawnSyncImpl = execFileSync,
} = {}) {
  return extractWav({ src: { kind: 'file', file: input }, from, to, outPath, ffmpeg, timeoutMs, spawnSyncImpl });
}

/**
 * 30s 窗口规划（纯函数）：`[start, end]` 列表，最后一段覆盖到片尾。
 * `overlapSec=0.3` 时相邻段重叠；返回的 start 就是回填全片时间轴的偏移。
 */
export function planChunks({
  duration, windowSec = DEFAULT_WINDOW_SEC, overlapSec = 0,
} = {}) {
  const dur = Math.max(0, asNumber(duration));
  if (!(dur > 0.01)) return [];
  const win = Math.min(MAX_WINDOW_SEC, Math.max(MIN_WINDOW_SEC, asNumber(windowSec, DEFAULT_WINDOW_SEC)));
  const overlap = Math.min(win * 0.5, Math.max(0, asNumber(overlapSec)));
  const step = Math.max(0.5, win - overlap);
  const out = [];
  let start = 0;
  let index = 0;
  while (start < dur - 0.001 && index < 10000) {
    const end = Math.min(dur, start + win);
    out.push({ index, start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), offset: Number(start.toFixed(3)) });
    if (end >= dur - 0.001) break;
    start += step;
    index += 1;
  }
  return out;
}

/**
 * 把 wav 切成 30s 窗口文件；时间轴按 `start` 回填。
 * @returns {{ok:true,duration:number,chunks:Array<{file:string,start:number,end:number,offset:number,index:number}>,ms:number}
 *          |{ok:false,code:string,error:string}}
 */
export function chunkWav({
  wavPath, outDir, windowSec = DEFAULT_WINDOW_SEC, overlapSec = 0,
  ffmpeg = '', timeoutMs = 60000, spawnSyncImpl = execFileSync, now = Date.now,
  probeImpl = probeDuration,
} = {}) {
  const started = now();
  const duration = probeImpl(wavPath, { ffmpeg });
  if (!(duration > 0)) return { ok: false, code: 'ASR_PROBE_FAILED', error: '读不出音频时长' };
  const plan = planChunks({ duration, windowSec, overlapSec });
  if (!plan.length) return { ok: false, code: 'ASR_PROBE_FAILED', error: '音频太短，切不出窗口' };
  try { fs.mkdirSync(String(outDir), { recursive: true }); } catch {}
  const chunks = [];
  for (const item of plan) {
    const file = path.join(String(outDir), `chunk-${String(item.index).padStart(3, '0')}.wav`);
    const one = extractWav({
      src: { kind: 'file', file: wavPath },
      from: item.start, to: item.end, outPath: file, ffmpeg,
      timeoutMs, spawnSyncImpl, now,
    });
    if (!one.ok) return { ok: false, code: one.code, error: `${one.error}（切窗 @${item.start}s）` };
    chunks.push({ ...item, file });
  }
  return { ok: true, duration, chunks, ms: Math.max(0, now() - started) };
}

/** 临时目录是否可安全递归删除：必须是 `genzai-*` 命名，且在临时根下。 */
export function tempDirIsSafe(dir, { baseDir = os.tmpdir() } = {}) {
  const target = path.resolve(String(dir || ''));
  const base = path.resolve(String(baseDir || os.tmpdir()));
  if (!target || target === base) return false;
  if (!path.basename(target).startsWith('genzai-')) return false;
  return target.startsWith(`${base}${path.sep}`);
}

/**
 * 建唯一临时目录。`baseDir` 给 `data/video/tmp` 时也允许（仍在 `genzai-*` 下）。
 * @returns {string}
 */
export function makeTempDir({ baseDir = '', prefix = 'genzai-asr-' } = {}) {
  const base = baseDir ? path.resolve(String(baseDir)) : os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  if (!tempDirIsSafe(dir, { baseDir: base })) {
    try { fs.rmdirSync(dir); } catch {}
    throw Object.assign(new Error(`临时目录越界：${dir}`), { code: 'ASR_TEMP_UNSAFE' });
  }
  return dir;
}

/** 删临时目录：断言 + 打印 + 只删创建的目录（不碰用户目录）。 */
export function cleanupTempDir(dir, { baseDir = '', log = console.log } = {}) {
  if (!dir) return { ok: true, removed: false };
  const base = baseDir ? path.resolve(String(baseDir)) : os.tmpdir();
  if (!tempDirIsSafe(dir, { baseDir: base })) {
    return { ok: false, removed: false, error: `拒绝清理非临时目录：${dir}` };
  }
  try {
    log(`将删除：${dir}`);
    fs.rmSync(String(dir), { recursive: true, force: true });
    return { ok: true, removed: true };
  } catch (error) {
    return { ok: false, removed: false, error: String(error?.message ?? error) };
  }
}
