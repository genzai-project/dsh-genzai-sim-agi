/**
 * @file video/diarize.mjs
 * @role P54-R9 说话人分离：调 sherpa-onnx 离线分离 CLI → 解析 start/end/speaker → 归一「说话人1/2…」→
 *       给 ASR/字幕行按重叠时长打 `speaker` → 缓存 `<数据根>/video/asr/speakers/<sha1>.json`。
 * @exports DIARIZE_VERSION, DIARIZE_CACHE_TTL_MS, DIARIZE_TIMEOUT_MS, DIARIZE_MIN_OVERLAP,
 *          diarizeBin, diarizeModelPaths, parseDiarizationOutput, normalizeDiarizationSegments,
 *          speakerSpans, speakersLine, assignSpeakers, diarizeCacheDir, ensureDiarizeCacheDir,
 *          diarizeCacheKey, readDiarizeCache, writeDiarizeCache, diarizeWav
 * @note 只读本地模型/音频；CPU、0 显存，不申请 GPU 租约。失败统一 `{ok:false,code,error,hint}`，不抛。
 *       模型缺失 → DIARIZE_MODEL；CLI 失败 → DIARIZE_RUN；输出无法解析 → DIARIZE_PARSE；没有段 → DIARIZE_EMPTY。
 *       缓存 7 天；损坏/形状不对当 miss；`--no-cache` 由调用方传 cache:false。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { formatTime } from './audio.mjs';
import { videoRoot } from './models.mjs';
import { videoPaths } from './store.mjs';

export const DIARIZE_VERSION = 1;
export const DIARIZE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DIARIZE_TIMEOUT_MS = 300_000;
export const DIARIZE_MIN_OVERLAP = 0.15;
export const DIARIZE_DEFAULT_THRESHOLD = 0.9;

/** CLI 路径（`<视频根>/bin/sherpa-onnx/sherpa-onnx-offline-speaker-diarization.exe`）。 */
export function diarizeBin({ root = '' } = {}) {
  return path.join(String(root || videoRoot()), 'bin', 'sherpa-onnx', 'sherpa-onnx-offline-speaker-diarization.exe');
}

/** 模型路径：分割 + 说话人嵌入；测试可传 root。 */
export function diarizeModelPaths({ root = '' } = {}) {
  const base = path.join(String(root || videoRoot()), 'models', 'diarization');
  return {
    dir: base,
    segmentation: path.join(base, 'pyannote-segmentation-3-0', 'model.onnx'),
    embedding: path.join(base, '3dspeaker_eres2net_base.onnx'),
    embeddingLong: path.join(base, '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx'),
  };
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function fileOk(file) {
  try { return fs.statSync(String(file)).isFile(); } catch { return false; }
}

function fileMtimeMs(file) {
  try { return Math.round(fs.statSync(String(file)).mtimeMs); } catch { return 0; }
}

function failure(code, error, hint = '', extra = {}) {
  return { ok: false, code, error: String(error).slice(0, 400), hint: String(hint).slice(0, 400), ...extra };
}

function round3(value) {
  return Number(asNumber(value).toFixed(3));
}

/** CLI 输出里的一行：`1.583 -- 3.406 speaker_00` / `1.583-3.406 spk0`。 */
const SEGMENT_RE = /^\s*(\d+(?:\.\d+)?)\s*(?:--|–|—|-|~|to)\s*(\d+(?:\.\d+)?)\s+(?:(?:speaker|spk|s)[_\s-]*)?(\d+)\s*(?:confidence[=:]\s*[\d.]+)?\s*$/i;

/**
 * 解析分离 CLI 输出（stdout+stderr 都可传入）。忽略 progress/config/Duration 等噪声行。
 * @param {string} raw
 * @returns {{ok:true, segments:Array<{start:number,end:number,rawSpeaker:string,speakerIndex:number}>}
 *          |{ok:false,code:string,error:string,hint:string}}
 */
export function parseDiarizationOutput(raw) {
  const text = String(raw ?? '');
  const segments = [];
  for (const line of text.split(/\r?\n/)) {
    const hit = SEGMENT_RE.exec(line);
    if (!hit) continue;
    const start = asNumber(hit[1], NaN);
    const end = asNumber(hit[2], NaN);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    segments.push({
      start: round3(start),
      end: round3(end),
      rawSpeaker: String(hit[3]).padStart(2, '0'),
      speakerIndex: Number(hit[3]) || 0,
    });
  }
  if (!segments.length) {
    return {
      ok: false,
      code: /speaker|spk\d/i.test(text) ? 'DIARIZE_PARSE' : 'DIARIZE_EMPTY',
      error: /speaker|spk\d/i.test(text) ? '分离输出里找不到可解析的 start/end/speaker 行' : '分离没有输出任何说话人段',
      hint: '看 sherpa-onnx 输出；确认模型路径和 wav 是 16k 单声道',
      segments: [],
    };
  }
  segments.sort((a, b) => a.start - b.start || a.end - b.end);
  return { ok: true, segments };
}

/** 按首次出现顺序归一成「说话人1/2/…」。 */
export function normalizeDiarizationSegments(segments = []) {
  const order = new Map();
  const out = [];
  for (const segment of Array.isArray(segments) ? segments : []) {
    const raw = String(segment?.rawSpeaker ?? segment?.speakerIndex ?? '0');
    if (!order.has(raw)) order.set(raw, order.size + 1);
    const index = order.get(raw);
    out.push({
      start: round3(segment.start),
      end: round3(segment.end),
      rawSpeaker: raw,
      speakerIndex: index,
      speaker: `说话人${index}`,
    });
  }
  return { ok: out.length > 0, segments: out, speakers: [...order.keys()].map((raw) => `说话人${order.get(raw)}`) };
}

/** 每个说话人的合并时间跨度（按首次出现顺序），给 `SPEAKERS:` 一行用。 */
export function speakerSpans(segments = []) {
  const map = new Map();
  for (const segment of Array.isArray(segments) ? segments : []) {
    const label = String(segment?.speaker || '');
    if (!label) continue;
    const start = asNumber(segment.start);
    const end = asNumber(segment.end);
    const current = map.get(label);
    if (!current) map.set(label, { speaker: label, start, end });
    else {
      current.start = Math.min(current.start, start);
      current.end = Math.max(current.end, end);
    }
  }
  return [...map.values()].sort((a, b) => a.start - b.start);
}

/** `说话人1 00:00–00:12 / 说话人2 00:12–00:30`。 */
export function speakersLine(segments = []) {
  return speakerSpans(segments)
    .map((item) => `${item.speaker} ${formatTime(item.start)}–${formatTime(item.end)}`)
    .join(' / ');
}

function overlap(a0, a1, b0, b1) {
  return Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
}

/**
 * 给 ASR/字幕行打说话人。
 * 行区间 `[t, next.t)`（最后一行 +3s）；按与分离段的重叠总时长取最大；
 * 最大重叠 < `minOverlap` → 空串；并列（误差 <1e-6）保持上一行 speaker。
 * @param {Array<{from:number,to:number,text?:string}>} lines
 * @param {Array<{start:number,end:number,speaker?:string}>} segments
 * @param {{tailSec?:number, minOverlap?:number}} [opts]
 */
export function assignSpeakers(lines = [], segments = [], { tailSec = 3, minOverlap = DIARIZE_MIN_OVERLAP } = {}) {
  const list = Array.isArray(lines) ? lines : [];
  const spans = Array.isArray(segments) ? segments : [];
  const tail = Math.max(0, asNumber(tailSec, 3));
  const min = Math.max(0, asNumber(minOverlap, DIARIZE_MIN_OVERLAP));
  const out = [];
  let previous = '';
  for (let index = 0; index < list.length; index += 1) {
    const line = list[index] || {};
    const start = asNumber(line.from);
    const nextStart = index + 1 < list.length ? asNumber(list[index + 1]?.from) : start + tail;
    const end = Math.max(start, nextStart > start ? nextStart : start + tail);
    const scores = new Map();
    for (const segment of spans) {
      const label = String(segment?.speaker || '');
      if (!label) continue;
      const duration = overlap(start, end, asNumber(segment.start), asNumber(segment.end));
      if (duration > 0) scores.set(label, (scores.get(label) || 0) + duration);
    }
    let best = '';
    let bestScore = -1;
    let tied = false;
    for (const [label, score] of scores) {
      if (score > bestScore + 1e-6) { best = label; bestScore = score; tied = false; }
      else if (Math.abs(score - bestScore) <= 1e-6) tied = true;
    }
    const speaker = bestScore < min ? '' : (tied && previous ? previous : best);
    if (speaker) previous = speaker;
    out.push({ ...line, speaker });
  }
  return out;
}

/** 缓存目录（默认 `<数据根>/video/asr/speakers`；测试可传 dir）。 */
export function diarizeCacheDir(dir = '') {
  if (dir) return path.resolve(String(dir));
  return path.join(videoPaths().asr, 'speakers');
}

export function ensureDiarizeCacheDir(dir = '') {
  try {
    const target = diarizeCacheDir(dir);
    fs.mkdirSync(target, { recursive: true });
    return { ok: true, dir: target };
  } catch (error) {
    return { ok: false, dir: diarizeCacheDir(dir), error: String(error?.message ?? error) };
  }
}

/** 缓存 key = sha1(wav bytes + 分割模型 mtime + 嵌入模型 mtime + 人数模式 + 阈值)。 */
export function diarizeCacheKey({
  wav = '', model = '', embedding = '', numSpeakers = 0, threshold = DIARIZE_DEFAULT_THRESHOLD,
} = {}) {
  const hash = crypto.createHash('sha1');
  try {
    const fd = fs.openSync(String(wav), 'r');
    const buf = Buffer.alloc(1024 * 1024);
    try {
      let bytes;
      while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, bytes));
    } finally { fs.closeSync(fd); }
  } catch {
    hash.update(`missing:${String(wav)}`);
  }
  hash.update(`|${fileMtimeMs(model)}|${fileMtimeMs(embedding)}|${Number(numSpeakers) > 0 ? `n${Math.floor(Number(numSpeakers))}` : 'auto'}|${round3(threshold)}`);
  return hash.digest('hex');
}

export function readDiarizeCache(key, { dir = '', now = Date.now, ttlMs = DIARIZE_CACHE_TTL_MS } = {}) {
  const root = diarizeCacheDir(dir);
  const file = path.join(root, `${String(key ?? '')}.json`);
  if (!/^[0-9a-f]{40}$/i.test(String(key ?? ''))) return { hit: false, file, error: '缓存 key 不是 sha1' };
  let entry;
  try { entry = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) {
    return {
      hit: false,
      file,
      ...(error?.code === 'ENOENT' ? {} : { corrupt: true }),
      error: error?.code === 'ENOENT' ? '' : '缓存读取/解析失败',
    };
  }
  if (!entry || entry.v !== DIARIZE_VERSION || !Array.isArray(entry.segments) || !entry.createdAt) {
    return { hit: false, file, corrupt: true, error: '缓存形状不对' };
  }
  const age = Math.max(0, now() - Date.parse(String(entry.createdAt)));
  if (!Number.isFinite(age) || age > Math.max(0, ttlMs)) return { hit: false, file, expired: true, error: '缓存已过期' };
  return { hit: true, file, entry, ageMs: age };
}

export function writeDiarizeCache(key, entry, { dir = '', now = Date.now } = {}) {
  const root = diarizeCacheDir(dir);
  const file = path.join(root, `${String(key ?? '')}.json`);
  if (!/^[0-9a-f]{40}$/i.test(String(key ?? ''))) return { ok: false, file, error: '缓存 key 不是 sha1' };
  if (!entry || !Array.isArray(entry.segments)) return { ok: false, file, error: '没有可写的说话人段' };
  try {
    fs.mkdirSync(root, { recursive: true });
    const payload = {
      v: DIARIZE_VERSION,
      createdAt: new Date(now()).toISOString(),
      model: String(entry.model || ''),
      ms: Math.max(0, asNumber(entry.ms)),
      segments: entry.segments,
    };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, file };
  } catch (error) {
    try { fs.rmSync(`${file}.${process.pid}.tmp`, { force: true }); } catch {}
    return { ok: false, file, error: String(error?.message ?? error) };
  }
}

/**
 * 跑一次分离（带缓存）。
 * @param {{wav:string, root?:string, bin?:string, model?:string, embedding?:string, numSpeakers?:number,
 *          threshold?:number, cache?:boolean, cacheDir?:string, timeoutMs?:number,
 *          spawnSyncImpl?:Function, now?:Function}} opts
 * @returns {{ok:true,segments:Array,speakers:Array,ms:number,cached:boolean,model:string}
 *          |{ok:false,code:string,error:string,hint:string}}
 */
export function diarizeWav({
  wav = '', root = '', bin = '', model = '', embedding = '', numSpeakers = 0,
  threshold = DIARIZE_DEFAULT_THRESHOLD, cache = true, cacheDir = '',
  timeoutMs = DIARIZE_TIMEOUT_MS, spawnSyncImpl = spawnSync, now = Date.now,
} = {}) {
  const wavPath = String(wav || '');
  if (!wavPath || !fileOk(wavPath)) {
    return failure('DIARIZE_MODEL', '没有可分离的 wav 文件', '先用 ffmpeg 抽 16k/mono wav（listen 会自动抽）');
  }
  const paths = diarizeModelPaths({ root });
  const binPath = String(bin || diarizeBin({ root }));
  const segmentation = String(model || paths.segmentation);
  const embed = String(embedding || (fileOk(paths.embedding) ? paths.embedding : paths.embeddingLong));
  if (!fileOk(binPath)) {
    return failure('DIARIZE_MODEL', '缺少 sherpa-onnx 分离 CLI', '运行 node scripts/install-video-env.mjs --diarization（只查用 --check）');
  }
  if (!fileOk(segmentation) || !fileOk(embed)) {
    return failure('DIARIZE_MODEL', '缺少说话人分离模型（分割或嵌入）', '运行 node scripts/install-video-env.mjs --diarization 下载约 46.5MB');
  }
  const clusters = Math.floor(asNumber(numSpeakers));
  const key = diarizeCacheKey({ wav: wavPath, model: segmentation, embedding: embed, numSpeakers: clusters, threshold });
  if (cache) {
    const hit = readDiarizeCache(key, { dir: cacheDir, now });
    if (hit.hit) {
      return {
        ok: true,
        segments: hit.entry.segments,
        speakers: normalizeDiarizationSegments(hit.entry.segments).speakers,
        ms: 0,
        cached: true,
        model: String(hit.entry.model || 'sherpa-onnx'),
        file: hit.file,
      };
    }
  }
  const args = [
    `--segmentation.pyannote-model=${segmentation}`,
    `--embedding.model=${embed}`,
    '--segmentation.provider=cpu',
    '--embedding.provider=cpu',
    '--print-args=false',
  ];
  if (clusters > 0) args.push(`--clustering.num-clusters=${clusters}`);
  else args.push(`--clustering.cluster-threshold=${round3(threshold)}`);
  args.push(wavPath);
  const started = now();
  const r = spawnSyncImpl(binPath, args, { encoding: 'utf8', timeout: Math.max(1000, Number(timeoutMs) || DIARIZE_TIMEOUT_MS), windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const ms = Math.max(0, now() - started);
  if (r?.error || r?.status !== 0) {
    const detail = String(r?.stderr || r?.stdout || r?.error?.message || '').split(/\r?\n/).filter((line) => line.trim()).slice(-3).join(' ').slice(-300);
    const timedOut = r?.error?.code === 'ETIMEDOUT' || /timed out/i.test(String(r?.error?.message || ''));
    return failure(timedOut ? 'DIARIZE_TIMEOUT' : 'DIARIZE_RUN', detail || `分离 CLI 退出 ${r?.status}`, 'CPU 分离失败不阻断 listen；检查模型/wav 是否 16k 单声道');
  }
  const parsed = parseDiarizationOutput(`${r.stdout || ''}\n${r.stderr || ''}`);
  if (!parsed.ok) return failure(parsed.code, parsed.error, parsed.hint);
  const normalized = normalizeDiarizationSegments(parsed.segments);
  if (!normalized.ok) return failure('DIARIZE_EMPTY', '分离没有输出任何说话人段', '换一段有清晰人声的音频再试');
  const result = {
    ok: true,
    segments: normalized.segments,
    speakers: normalized.speakers,
    ms,
    cached: false,
    model: 'sherpa-onnx-pyannote-3.0+3dspeaker',
    command: binPath,
  };
  if (cache) {
    const written = writeDiarizeCache(key, result, { dir: cacheDir, now });
    if (written.ok) result.file = written.file;
  }
  return result;
}
