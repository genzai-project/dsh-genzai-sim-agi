/**
 * @file video/clips.mjs
 * @role P54-R6 高光片段：3s 窗/1s 步进评分（能量/切点/台词）→ 非重叠 15–45s 选段 →
 *       ffmpeg 重编码 `data/video/clips/<id>/{clip.mp4,cover.jpg,meta.json}`；列表/回收站。
 * @exports CLIPS_VERSION, CLIP_DEFAULT_WEIGHTS, CLIP_DEFAULT_OPTIONS, CLIP_MAX_BYTES,
 *          normalizeClipWeights, rmsBins, p95, scoreClipWindows, selectHighlightClips,
 *          clipsRoot, isInsideClipsRoot, listClips, removeClip, createClips
 * @note 只剪本地源：B站 源需要 playurl/WBI 直链，当前返回 `CLIPS_SOURCE_LOCAL_ONLY`，不假装能剪、
 *       不下载整片。本地源必须在 `<数据根>/video/videos/`；输出必须在 `<数据根>/video/clips/`。
 *       删除只移到 `<数据根>/video/trash/<本地日期>/`，不硬删。纯逻辑与 IO 分开，测试可注入
 *       probe/scan/audio/render/now；30s/47s 真跑用真实 ffmpeg。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { dataPaths, resolveDataHome } from '../../../../../src/data-home.js';
import { videoPaths } from './store.mjs';
import { isInsideVideosDir } from './library.mjs';
import { resolveLocalVideo } from '../local-video.mjs';
import { probeVideo, scanVideo } from '../video-scan.mjs';
import { ffmpegPath } from '../ffmpeg.mjs';
import { parseClock } from '../frame-plan.mjs';
import { readRawWatchRows, parseIndexText, parseLinesJson, formatTimecode } from './qa.mjs';

export const CLIPS_VERSION = 1;
/** 默认权重：能量 0.45 / 切点 0.35 / 台词 0.20。 */
export const CLIP_DEFAULT_WEIGHTS = Object.freeze({ energy: 0.45, scene: 0.35, line: 0.20 });
/** 默认选段：top 3、15–45s。 */
export const CLIP_DEFAULT_OPTIONS = Object.freeze({ count: 3, minSec: 15, maxSec: 45 });
/** 单个片段上限 200MB。 */
export const CLIP_MAX_BYTES = 200 * 1024 * 1024;
const CLIP_WINDOW_SEC = 3;
const CLIP_STEP_SEC = 1;
const CLIP_MAX_COUNT = 10;
const CLIP_MIN_SEC = 6;
const CLIP_MAX_SEC = 45;
const RENDER_TIMEOUT_MS = 180_000;
const AUDIO_SAMPLE_RATE = 4000;

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, error: String(error ?? '').slice(0, 400), hint: String(hint ?? '').slice(0, 400), ...extra };
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : Number(now);
  return Number.isFinite(value) ? value : Date.now();
}

function localDate(ms) {
  const d = new Date(ms);
  const pad = (value) => String(value).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

function parseJsonText(text) {
  return JSON.parse(String(text ?? '').replace(/^\uFEFF/, ''));
}

/** `<数据根>/video/clips`。 */
export function clipsRoot() {
  return path.join(videoPaths().root, 'clips');
}

function norm(file) {
  const resolved = path.resolve(String(file ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 输出路径必须在 `<数据根>/video/clips/` 内。 */
export function isInsideClipsRoot(file, root = '') {
  const base = norm(root || clipsRoot());
  const target = norm(file);
  if (!target) return false;
  return target === base || target.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/** 权重归一：非法/负数/全 0 回默认；不会把权重和强行归 1（设计要保留 0.45/0.35/0.20）。 */
export function normalizeClipWeights(input) {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const out = {};
  for (const key of ['energy', 'scene', 'line']) {
    const value = Number(raw[key] ?? CLIP_DEFAULT_WEIGHTS[key]);
    if (!Number.isFinite(value) || value < 0) return { ...CLIP_DEFAULT_WEIGHTS };
    out[key] = value;
  }
  if (out.energy + out.scene + out.line <= 0) return { ...CLIP_DEFAULT_WEIGHTS };
  return out;
}

/** 排序后取 p95（空数组 0）。 */
export function p95(values = []) {
  const list = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!list.length) return 0;
  const index = Math.min(list.length - 1, Math.max(0, Math.ceil(list.length * 0.95) - 1));
  return list[index];
}

/**
 * 16-bit LE PCM → 每秒 RMS（0..1），并给出 p95/max。
 * @param {Buffer} buffer
 * @param {{sampleRate?:number, binSec?:number, maxBins?:number}} [opts]
 */
export function rmsBins(buffer, { sampleRate = AUDIO_SAMPLE_RATE, binSec = 1, maxBins = 4 * 3600 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return { rms: [], p95: 0, max: 0, seconds: 0 };
  const rate = Math.max(1000, Math.round(asNumber(sampleRate, AUDIO_SAMPLE_RATE)));
  const perBin = Math.max(1, Math.round(rate * Math.max(0.1, asNumber(binSec, 1))));
  const bins = [];
  const totalSamples = Math.floor(buffer.length / 2);
  for (let start = 0; start < totalSamples && bins.length < maxBins; start += perBin) {
    const count = Math.min(perBin, totalSamples - start);
    let sum = 0;
    for (let i = 0; i < count; i += 1) {
      const sample = buffer.readInt16LE((start + i) * 2) / 32768;
      sum += sample * sample;
    }
    bins.push(Number(Math.sqrt(sum / Math.max(1, count)).toFixed(6)));
  }
  return {
    rms: bins,
    p95: p95(bins),
    max: bins.length ? Math.max(...bins) : 0,
    seconds: Number((totalSamples / rate).toFixed(3)),
  };
}

const LAUGH_RE = /哈|笑|草|绷不住|乐|233/g;
const TURN_RE = /原来|其实|所以|但是|结果/g;
const PUNCT_RE = /[，。！？、；：,.!?;:…“”"'（）()]/g;

/** 窗口内台词分：0.5 笑声密度 + 0.3 转折词 + 0.2 标点密度；无字幕 0。 */
export function lineScoreForWindow(lines = [], start = 0, end = 0) {
  const texts = (Array.isArray(lines) ? lines : [])
    .filter((line) => asNumber(line?.t ?? line?.from, 0) >= start && asNumber(line?.t ?? line?.from, 0) < end)
    .map((line) => String(line.text ?? ''));
  if (!texts.length) return { line: 0, laugh: 0, turn: 0, punct: 0, texts: [] };
  const text = texts.join(' ');
  const laugh = Math.min(1, (text.match(LAUGH_RE) ?? []).length / 3);
  const turn = Math.min(1, (text.match(TURN_RE) ?? []).length / 3);
  const punct = Math.min(1, (text.match(PUNCT_RE) ?? []).length / 10);
  return {
    line: Number((0.5 * laugh + 0.3 * turn + 0.2 * punct).toFixed(6)),
    laugh,
    turn,
    punct,
    texts,
  };
}

/**
 * 3s 窗/1s 步进评分（纯函数）。
 * @param {{duration:number, energy?:number[], cuts?:number[], lines?:Array, weights?:object,
 *          windowSec?:number, stepSec?:number}} opts
 * @returns {{windows:Array, stats:object}}
 */
export function scoreClipWindows({
  duration = 0, energy = [], cuts = [], lines = [], weights = CLIP_DEFAULT_WEIGHTS,
  windowSec = CLIP_WINDOW_SEC, stepSec = CLIP_STEP_SEC,
} = {}) {
  const total = Math.max(0, asNumber(duration, 0));
  const win = Math.max(1, Math.min(10, asNumber(windowSec, CLIP_WINDOW_SEC)));
  const step = Math.max(0.5, Math.min(win, asNumber(stepSec, CLIP_STEP_SEC)));
  const w = normalizeClipWeights(weights);
  const energyList = (Array.isArray(energy) ? energy : []).map((value) => Math.max(0, asNumber(value, 0)));
  const cutList = (Array.isArray(cuts) ? cuts : []).map((value) => asNumber(value, -1)).filter((value) => value >= 0 && value < total).sort((a, b) => a - b);
  const lineList = (Array.isArray(lines) ? lines : []).map((line) => ({ ...line, t: asNumber(line?.t ?? line?.from, -1) })).filter((line) => line.t >= 0 && line.t < total);
  const raw = [];
  const energyP95 = Math.max(1e-6, p95(energyList));
  let maxCuts = 1;
  const starts = [];
  for (let t = 0; t < total; t += step) starts.push(Number(t.toFixed(3)));
  if (!starts.length) starts.push(0);
  for (const t of starts) {
    const end = Math.min(total, t + win);
    const fromBin = Math.floor(t);
    const toBin = Math.max(fromBin + 1, Math.ceil(end));
    const slice = energyList.slice(fromBin, toBin);
    const e = slice.length ? slice.reduce((sum, value) => sum + value, 0) / slice.length : 0;
    const sceneCuts = cutList.filter((cut) => cut >= t && cut < end).length;
    if (sceneCuts > maxCuts) maxCuts = sceneCuts;
    const line = lineScoreForWindow(lineList, t, end);
    raw.push({
      t: Number(t.toFixed(3)),
      end: Number(end.toFixed(3)),
      energy: Math.min(1, e / energyP95),
      sceneCuts,
      line: line.line,
      lineTexts: line.texts,
    });
  }
  const windows = raw.map((item) => ({
    ...item,
    scene: Number((item.sceneCuts / maxCuts).toFixed(6)),
    score: Number((w.energy * item.energy + w.scene * (item.sceneCuts / maxCuts) + w.line * item.line).toFixed(6)),
  }));
  return {
    windows,
    stats: {
      duration: total,
      windowSec: win,
      stepSec: step,
      energyP95,
      cuts: cutList.length,
      lines: lineList.length,
      maxCuts,
      weights: w,
    },
  };
}

function nearestCut(cutList, time, maxDistance = 5) {
  let best = null;
  for (const cut of cutList) {
    if (Math.abs(cut - time) > maxDistance) continue;
    if (best == null || Math.abs(cut - time) < Math.abs(best - time)) best = cut;
  }
  return best;
}

/**
 * 选段（纯函数）：非重叠、15–45s、可 snap 切点 ≤5s；短片自适应。
 * 30s/47s 样片的期望：30s→2 段、47s→3 段（短片刻数按原 min 收缩）。
 * @param {{duration:number, windows:Array, cuts?:number[], count?:number, minSec?:number, maxSec?:number}} opts
 */
export function selectHighlightClips({
  duration = 0, windows = [], cuts = [], count = CLIP_DEFAULT_OPTIONS.count,
  minSec = CLIP_DEFAULT_OPTIONS.minSec, maxSec = CLIP_DEFAULT_OPTIONS.maxSec,
} = {}) {
  const total = Math.max(0, asNumber(duration, 0));
  const requested = Math.max(1, Math.min(CLIP_MAX_COUNT, Math.round(asNumber(count, 3))));
  let min = Math.max(CLIP_MIN_SEC, Math.min(CLIP_MAX_SEC, Math.round(asNumber(minSec, 15))));
  let max = Math.max(min, Math.min(CLIP_MAX_SEC, Math.round(asNumber(maxSec, 45))));
  const list = (Array.isArray(windows) ? windows : []).filter((item) => Number.isFinite(item?.t) && Number.isFinite(item?.score));
  if (!list.length || total < CLIP_MIN_SEC) {
    return { ok: false, code: 'CLIPS_SELECT', error: `选不出片段：时长 ${total.toFixed(1)}s / 窗口 ${list.length} 个`, hint: '至少 6 秒、且能读到音频/切点/台词；换更长的片或用 --from/--to' };
  }
  const shortFilm = requested * min > total;
  let effective = requested;
  if (shortFilm) {
    // design：片短时把段数/时长收下来；30s 默认 3×15 → 2 段，47s 仍 3 段。
    effective = Math.max(1, Math.min(requested, Math.floor(total / min)));
    min = Math.max(CLIP_MIN_SEC, Math.floor(total / effective));
    max = Math.max(min, Math.min(max, min * 3));
  }
  if (effective * min > total) {
    effective = Math.max(1, Math.floor(total / Math.max(CLIP_MIN_SEC, min)));
  }
  const cutList = (Array.isArray(cuts) ? cuts : []).map((value) => asNumber(value, -1)).filter((value) => value > 0 && value < total).sort((a, b) => a - b);
  const tight = effective * min >= total - 0.5;
  const seeds = [...list].sort((a, b) => (b.score - a.score) || (a.t - b.t));
  const selected = [];
  const makeClip = (start, end) => {
    const inside = list.filter((item) => item.t >= start - 0.01 && item.t < end - 0.01);
    const avg = (key) => (inside.length ? inside.reduce((sum, item) => sum + asNumber(item[key], 0), 0) / inside.length : 0);
    const hitLines = [...new Set(inside.flatMap((item) => item.lineTexts || []))].slice(0, 5);
    return {
      startSec: Number(start.toFixed(3)),
      endSec: Number(end.toFixed(3)),
      durationSec: Number((end - start).toFixed(3)),
      score: Number(avg('score').toFixed(6)),
      reasons: {
        energy: Number(avg('energy').toFixed(6)),
        scene: Number(avg('scene').toFixed(6)),
        line: Number(avg('line').toFixed(6)),
        cuts: inside.reduce((sum, item) => sum + asNumber(item.sceneCuts, 0), 0),
        hitLines,
      },
    };
  };
  if (tight) {
    // 时长刚好够 effective×min（30s→2×15）：固定分区，避免高分窗把另一段挤掉。
    const step = total / effective;
    for (let index = 0; index < effective; index += 1) {
      const sliceStart = Number((index * step).toFixed(3));
      const sliceEnd = index === effective - 1 ? total : Number(((index + 1) * step).toFixed(3));
      let start = sliceStart;
      let end = Math.min(sliceEnd, start + min);
      if (index === effective - 1) end = sliceEnd;
      if (!(end > start)) continue;
      selected.push(makeClip(start, end));
    }
  }
  for (const seed of seeds) {
    if (selected.length >= effective) break;
    if (tight) break;
    let start = Math.max(0, asNumber(seed.t, 0));
    if (start + min > total) start = Math.max(0, total - min);
    let end = Math.min(total, start + min);
    if (!tight && cutList.length) {
      const snapStart = nearestCut(cutList, start, 5);
      const snapEnd = nearestCut(cutList, end, 5);
      if (snapStart != null && snapStart < end - min + 0.5) {
        const candidateEnd = Math.max(end, snapStart + min);
        if (candidateEnd <= total) { start = snapStart; end = candidateEnd; }
      }
      if (snapEnd != null && snapEnd > start + min - 0.5 && snapEnd <= total) end = snapEnd;
      if (!(end - start >= min - 0.05) || end > total) {
        start = Math.max(0, Math.min(start, total - min));
        end = Math.min(total, start + min);
      }
    }
    if (!(end > start) || end - start < min - 0.05) continue;
    if (selected.some((clip) => start < clip.endSec - 0.05 && end > clip.startSec + 0.05)) continue;
    selected.push(makeClip(start, end));
  }
  // 高分窗挤不进第二段时，用分区兜底，保证总时长够就尽量给满 count。
  if (selected.length < effective && total >= effective * min) {
    const step = total / effective;
    const filled = [];
    for (let index = 0; index < effective; index += 1) {
      const sliceStart = Number((index * step).toFixed(3));
      const sliceEnd = index === effective - 1 ? total : Number(((index + 1) * step).toFixed(3));
      const lo = sliceStart;
      const hi = Math.max(lo, sliceEnd - min);
      const candidates = list.filter((item) => item.t >= lo - 0.01 && item.t <= hi + 0.01)
        .sort((a, b) => (b.score - a.score) || (a.t - b.t));
      let start = candidates.length ? asNumber(candidates[0].t, lo) : lo;
      if (cutList.length) {
        const snap = nearestCut(cutList, start, 5);
        if (snap != null && snap >= lo && snap <= hi) start = snap;
      }
      start = Math.max(lo, Math.min(hi, start));
      const end = Math.min(total, start + min);
      if (!(end > start)) continue;
      filled.push(makeClip(start, end));
    }
    if (filled.length > selected.length) {
      selected.splice(0, selected.length, ...filled);
    }
  }
  if (!selected.length) {
    return { ok: false, code: 'CLIPS_SELECT', error: '没有满足时长的非重叠片段', hint: '把 --min 调小或放宽 --from/--to；短片最少 6 秒' };
  }
  return {
    ok: true,
    clips: selected.sort((a, b) => a.startSec - b.startSec),
    shortFilm,
    countRequested: requested,
    countEffective: effective,
    minSec: min,
    maxSec: max,
    note: shortFilm ? '片短，段数/时长已收' : '',
  };
}

/* ───────────────────────────── 真实 IO ───────────────────────────── */

/**
 * 从 ffmpeg 拉单声道 16-bit PCM，算每秒 RMS。失败返回 ok:false（调用方降级为 0）。
 */
export function analyzeAudio({
  file = '', ffmpeg = '', start = 0, span = 0, sampleRate = AUDIO_SAMPLE_RATE,
  timeoutMs = 120_000, spawn = spawnSync,
} = {}) {
  if (!file || !ffmpeg) return { ok: false, error: '没有文件/ffmpeg' };
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(Math.max(0, asNumber(start, 0))),
    ...(Number(span) > 0 ? ['-t', String(Math.max(0.1, Number(span)))] : []),
    '-i', file,
    '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-',
  ];
  try {
    const result = spawn(ffmpeg, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 * 1024, encoding: 'buffer' });
    if (result.status !== 0 || !result.stdout?.length) {
      return { ok: false, error: String(result.stderr || `ffmpeg exit ${result.status}`).slice(0, 200) };
    }
    const bins = rmsBins(result.stdout, { sampleRate });
    return { ok: true, ...bins };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error).slice(0, 200) };
  }
}

function sourceNameOf(source) {
  if (source && typeof source === 'object') {
    if (String(source.kind ?? '') === 'bili' || source.bvid) return { kind: 'bili', bvid: String(source.bvid ?? source.source ?? '') };
    return { kind: 'local', name: String(source.name ?? source.file ?? '') };
  }
  const text = String(source ?? '').trim();
  if (/^BV[0-9A-Za-z]{10}$/.test(text)) return { kind: 'bili', bvid: text };
  return { kind: 'local', name: text };
}

function findRecord(rows, { name = '', bvid = '' }) {
  const list = Array.isArray(rows) ? rows : [];
  if (bvid) {
    return list.find((item) => String(item?.bvid ?? '') === bvid)
      || list.find((item) => String(item?.bvid ?? '').toLowerCase() === bvid.toLowerCase()) || null;
  }
  const stem = path.basename(name).replace(/\.[^./\\]+$/, '');
  const wanted = new Set([name.toLowerCase(), stem.toLowerCase()]);
  return list.find((item) => item?.local === true && wanted.has(String(item.title ?? '').trim().toLowerCase()))
    || list.find((item) => item?.local === true && String(item.title ?? '').trim()) || null;
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

function linesFromRecord(record) {
  if (!record) return [];
  const out = [];
  if (record.index) {
    const parsed = parseIndexText(readText(record.index));
    out.push(...parsed.lines);
  }
  if (record.subs && /\.json$/i.test(String(record.subs))) {
    const text = readText(record.subs);
    if (text) out.push(...parseLinesJson(text));
  }
  return out;
}

async function detectCuts({ file, duration, ffmpeg, rows, start = 0, span = 0 }) {
  const record = findRecord(rows, { name: path.basename(file) });
  if (record?.index) {
    const parsed = parseIndexText(readText(record.index));
    const cuts = parsed.cells.map((cell) => asNumber(cell.from, -1)).filter((t) => t > 0 && t < duration);
    if (cuts.length) return { ok: true, cuts, source: 'index' };
  }
  if (Array.isArray(record?.cells) && record.cells.length) {
    const cuts = record.cells.map((cell) => asNumber(cell?.from, -1)).filter((t) => t > 0 && t < duration);
    if (cuts.length) return { ok: true, cuts, source: 'history-cells' };
  }
  if (!ffmpeg) return { ok: false, cuts: [], error: '没有 ffmpeg，切点按 0 处理' };
  try {
    const scan = await scanVideo(ffmpeg, { kind: 'file', file }, {
      duration, start, span: span || duration, timeoutMs: 120_000,
    });
    if (scan?.ok) return { ok: true, cuts: (scan.cuts ?? []).map((cut) => asNumber(cut.t, -1)).filter((t) => t > 0 && t < duration), source: 'scan' };
    return { ok: false, cuts: [], error: String(scan?.error || scan?.code || 'scan 失败') };
  } catch (error) {
    return { ok: false, cuts: [], error: String(error?.message ?? error).slice(0, 200) };
  }
}

function readClipsPrefs() {
  try {
    const file = dataPaths(resolveDataHome()).pluginConfig;
    const raw = parseJsonText(fs.readFileSync(file, 'utf8'));
    const clips = raw?.video?.clips && typeof raw.video.clips === 'object' ? raw.video.clips : {};
    return {
      count: Math.max(1, Math.min(CLIP_MAX_COUNT, Math.round(asNumber(clips.count, CLIP_DEFAULT_OPTIONS.count)))),
      minSec: Math.max(CLIP_MIN_SEC, Math.min(CLIP_MAX_SEC, Math.round(asNumber(clips.minSec, CLIP_DEFAULT_OPTIONS.minSec)))),
      maxSec: Math.max(CLIP_MIN_SEC, Math.min(CLIP_MAX_SEC, Math.round(asNumber(clips.maxSec, CLIP_DEFAULT_OPTIONS.maxSec)))),
      weights: normalizeClipWeights(clips.weights),
    };
  } catch {
    return { ...CLIP_DEFAULT_OPTIONS, weights: { ...CLIP_DEFAULT_WEIGHTS } };
  }
}

function defaultRender({ ffmpeg, file, start, end, dir, noCover }) {
  if (!ffmpeg) return { ok: false, error: '没有 ffmpeg' };
  const clip = path.join(dir, 'clip.mp4');
  const cover = noCover ? '' : path.join(dir, 'cover.jpg');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (error) {
    return { ok: false, error: `建片段目录失败：${String(error?.message ?? error).slice(0, 160)}` };
  }
  const duration = Math.max(0.1, end - start);
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-ss', String(start), '-t', String(duration), '-i', file,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-y', clip,
  ];
  const result = spawnSync(ffmpeg, args, { timeout: RENDER_TIMEOUT_MS, windowsHide: true, encoding: 'utf8' });
  if (result.status !== 0) return { ok: false, error: String(result.stderr || `ffmpeg exit ${result.status}`).slice(0, 300) };
  let sizeBytes = 0;
  try { sizeBytes = fs.statSync(clip).size; } catch {}
  if (!sizeBytes) return { ok: false, error: 'clip.mp4 是空文件' };
  if (sizeBytes > CLIP_MAX_BYTES) return { ok: false, error: `片段 ${(sizeBytes / 1024 / 1024).toFixed(1)}MB 超过 200MB`, code: 'CLIPS_SIZE', clip };
  if (cover) {
    const coverResult = spawnSync(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-ss', String(start), '-i', file,
      '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '3', '-y', cover,
    ], { timeout: 30_000, windowsHide: true, encoding: 'utf8' });
    if (coverResult.status !== 0) return { ok: true, clip, cover: '', sizeBytes, warning: '封面抽取失败' };
  }
  return { ok: true, clip, cover, sizeBytes };
}

/**
 * 剪一次高光（本地源）。返回 `{ok, source, clips:[...], shortFilm, stats, warnings}`。
 * @param {object} opts
 * @param {string|object} opts.source 本地文件名 / `{kind:'local',name}`；BV → CLIPS_SOURCE_LOCAL_ONLY
 * @param {number} [opts.count/minSec/maxSec]
 * @param {string|number} [opts.from/to]
 * @param {boolean} [opts.noCover]
 * @param {object} [opts.weights]
 * @param {Function} [opts.now]
 * @param {object} [opts.deps] probe/cuts/lines/rms/audio/render/rows/scan
 */
export async function createClips({
  source = '', count = null, minSec = null, maxSec = null,
  from = '', to = '', noCover = false, weights = null, now = Date.now, deps = {},
} = {}) {
  const started = nowMs(now);
  const src = sourceNameOf(source);
  if (src.kind === 'bili') {
    return fail('CLIPS_SOURCE_LOCAL_ONLY', 'B站 源暂不支持直接剪：需要 playurl/WBI 直链，容易失效', '先把视频下载到 <数据根>/video/videos/，再 --local 文件名；本工具不重新拉整条 B站 视频');
  }
  if (!src.name) return fail('CLIPS_SOURCE', '缺少本地片源', '写法：clips --local 文件名.mp4');
  const resolved = typeof deps.resolveLocal === 'function'
    ? deps.resolveLocal(src.name)
    : resolveLocalVideo(src.name, { checkDuration: false });
  if (!resolved?.ok) return fail('CLIPS_SOURCE', String(resolved?.error || '本地片找不到'), String(resolved?.hint || '只认 <数据根>/video/videos/ 下的文件'));
  if (!isInsideVideosDir(resolved.file)) return fail('CLIPS_PATH', '本地片不在 <数据根>/video/videos/ 内', '把视频放进 videos/ 再用 --local 文件名');
  const prefs = readClipsPrefs();
  const opts = {
    count: count == null ? prefs.count : asNumber(count, prefs.count),
    minSec: minSec == null ? prefs.minSec : asNumber(minSec, prefs.minSec),
    maxSec: maxSec == null ? prefs.maxSec : asNumber(maxSec, prefs.maxSec),
    weights: weights ? normalizeClipWeights(weights) : prefs.weights,
  };
  const ffmpeg = String(deps.ffmpeg || ffmpegPath() || '');
  const probe = typeof deps.probe === 'function' ? deps.probe(resolved.file) : probeVideo(ffmpeg, resolved.file);
  if (!probe?.ok) return fail('CLIPS_PROBE', `读不出视频信息：${String(probe?.error ?? '探针失败').slice(0, 200)}`, '确认文件是视频、ffmpeg 可用；本工具不下载 B站 视频');
  const fullDuration = Math.max(0, asNumber(probe.duration, 0));
  if (!(fullDuration > 0)) return fail('CLIPS_PROBE', '视频时长为 0', '确认文件完整；ffmpeg -i 能读到 Duration');
  const fromSec = from == null || from === '' ? 0 : (typeof from === 'number' ? from : parseClock(from));
  const toSec = to == null || to === '' ? fullDuration : (typeof to === 'number' ? to : parseClock(to));
  if (fromSec == null || toSec == null) return fail('CLIPS_SELECT', '--from/--to 不是合法时间', '写成 mm:ss（03:20）');
  const rangeStart = Math.max(0, Math.min(fromSec, fullDuration));
  const rangeEnd = Math.max(rangeStart, Math.min(toSec, fullDuration));
  const duration = rangeEnd - rangeStart;
  if (!(duration >= CLIP_MIN_SEC)) return fail('CLIPS_SELECT', `窗口只有 ${duration.toFixed(1)}s，短于 ${CLIP_MIN_SEC}s`, '放宽 --from/--to；短片最少 6 秒');
  const warnings = [];
  const rows = Array.isArray(deps.rows) ? deps.rows : (() => { try { return readRawWatchRows({ limit: 500 }); } catch { return []; } })();
  let cuts = Array.isArray(deps.cuts) ? deps.cuts.map((value) => asNumber(value, -1)).filter((value) => value >= 0) : null;
  if (!cuts) {
    const detected = await detectCuts({ file: resolved.file, duration: fullDuration, ffmpeg, rows, start: rangeStart, span: duration });
    cuts = detected.cuts;
    if (!detected.ok) warnings.push(`切点不可用：${detected.error}`);
  }
  cuts = cuts.map((value) => asNumber(value, -1)).filter((value) => value > rangeStart && value < rangeEnd).map((value) => Number((value - rangeStart).toFixed(3)));
  let lines = Array.isArray(deps.lines) ? deps.lines : linesFromRecord(findRecord(rows, { name: src.name }));
  lines = lines.map((line) => ({ ...line, t: asNumber(line?.t ?? line?.from, -1) })).filter((line) => line.t >= rangeStart && line.t < rangeEnd).map((line) => ({ ...line, t: Number((line.t - rangeStart).toFixed(3)) }));
  let energy = Array.isArray(deps.rms) ? deps.rms : null;
  if (!energy) {
    if (probe.hasAudio === false) { energy = []; warnings.push('源没有音轨，能量记 0'); }
    else {
      const audio = typeof deps.audio === 'function'
        ? deps.audio({ file: resolved.file, start: rangeStart, span: duration })
        : analyzeAudio({ file: resolved.file, ffmpeg, start: rangeStart, span: duration });
      if (audio?.ok) energy = audio.rms ?? [];
      else { energy = []; warnings.push(`音频读不出：${String(audio?.error ?? '未知').slice(0, 120)}`); }
    }
  }
  const scored = scoreClipWindows({ duration, energy, cuts, lines, weights: opts.weights });
  const selected = selectHighlightClips({
    duration, windows: scored.windows, cuts, count: opts.count, minSec: opts.minSec, maxSec: opts.maxSec,
  });
  if (!selected.ok) return fail(selected.code, selected.error, selected.hint);
  const root = clipsRoot();
  const ffmpegForRender = ffmpeg || String(deps.ffmpeg || '');
  const created = [];
  for (const clip of selected.clips) {
    const start = Number((rangeStart + clip.startSec).toFixed(3));
    const end = Number((rangeStart + clip.endSec).toFixed(3));
    const id = `clip-${crypto.createHash('sha1').update(`${resolved.name}\u0000${start}\u0000${end}`).digest('hex').slice(0, 10)}`;
    const dir = path.join(root, id);
    if (!isInsideClipsRoot(dir, root)) return fail('CLIPS_PATH', '片段输出路径越界', '检查 <数据根>/video/clips');
    let rendered;
    try {
      rendered = typeof deps.render === 'function'
        ? deps.render({ ffmpeg: ffmpegForRender, file: resolved.file, start, end, dir, noCover })
        : defaultRender({ ffmpeg: ffmpegForRender, file: resolved.file, start, end, dir, noCover });
    } catch (error) {
      return fail('CLIPS_RENDER', `ffmpeg 渲染失败：${String(error?.message ?? error).slice(0, 200)}`, '看 ffmpeg 是否可用、磁盘是否够；已渲染片段留在 clips/ 供排查');
    }
    if (!rendered?.ok) {
      return fail(String(rendered?.code || 'CLIPS_RENDER'), String(rendered?.error || 'ffmpeg 渲染失败').slice(0, 300), '确认 ffmpeg 可用；片段输出在 <数据根>/video/clips/');
    }
    const sizeBytes = Math.max(0, asNumber(rendered.sizeBytes, (() => { try { return fs.statSync(rendered.clip).size; } catch { return 0; } })()));
    const meta = {
      version: CLIPS_VERSION,
      id,
      source: {
        kind: 'local',
        file: `videos/${resolved.name}`.replace(/\\/g, '/'),
        title: path.basename(resolved.name).replace(/\.[^.]+$/, ''),
      },
      startSec: start,
      endSec: end,
      durationSec: Number((end - start).toFixed(3)),
      score: clip.score,
      reasons: clip.reasons,
      width: Math.max(0, asNumber(probe.width, 0)),
      height: Math.max(0, asNumber(probe.height, 0)),
      sizeBytes,
      createdAt: nowMs(now),
      shortFilm: selected.shortFilm,
      clip: rendered.clip,
      cover: rendered.cover || '',
    };
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
    } catch (error) {
      return fail('CLIPS_RENDER', `meta.json 写不了：${String(error?.message ?? error).slice(0, 160)}`, '检查 <数据根>/video/clips 可写');
    }
    created.push({
      ...meta,
      clip: rendered.clip,
      cover: rendered.cover || '',
      time: `${formatTimecode(start)}–${formatTimecode(end)}`,
      warning: rendered.warning || '',
    });
  }
  return {
    ok: true,
    source: {
      kind: 'local',
      file: `videos/${resolved.name}`.replace(/\\/g, '/'),
      title: path.basename(resolved.name).replace(/\.[^.]+$/, ''),
      durationSec: fullDuration,
    },
    clips: created,
    shortFilm: selected.shortFilm,
    note: selected.note,
    stats: {
      windows: scored.windows.length,
      cuts: cuts.length,
      lines: lines.length,
      countRequested: selected.countRequested,
      countEffective: selected.countEffective,
      minSec: selected.minSec,
      maxSec: selected.maxSec,
      weights: opts.weights,
      ms: Math.max(0, nowMs(now) - started),
      warnings,
    },
  };
}

/** 列出已有片段（meta.json 坏了跳过并给 warnings）。 */
export function listClips({ root = '' } = {}) {
  const dir = String(root || clipsRoot());
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, root: dir, clips: [], warnings: [] };
    return fail('CLIPS_PATH', `列不了 ${dir}：${String(error?.message ?? error).slice(0, 160)}`, '检查 <数据根>/video/clips');
  }
  const clips = [];
  const warnings = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (!/^clip-[0-9a-f]{10}$/.test(entry.name)) continue;
    const folder = path.join(dir, entry.name);
    try {
      const meta = parseJsonText(fs.readFileSync(path.join(folder, 'meta.json'), 'utf8'));
      if (!meta || meta.id !== entry.name) { warnings.push(`${entry.name} meta id 不符`); continue; }
      const clip = String(meta.clip || path.join(folder, 'clip.mp4'));
      const cover = String(meta.cover || '');
      clips.push({
        ...meta,
        clip: fs.existsSync(clip) ? clip : '',
        cover: cover && fs.existsSync(cover) ? cover : '',
        exists: fs.existsSync(path.join(folder, 'clip.mp4')),
      });
    } catch (error) {
      warnings.push(`${entry.name} 读不了：${String(error?.message ?? error).slice(0, 80)}`);
    }
  }
  clips.sort((a, b) => (asNumber(b.createdAt, 0) - asNumber(a.createdAt, 0)));
  return { ok: true, root: dir, clips, warnings };
}

/** 删除片段到 `<数据根>/video/trash/<本地日期>/`（不硬删）。 */
export function removeClip(id, { now = Date.now, root = '' } = {}) {
  const text = String(id ?? '').trim();
  if (!/^clip-[0-9a-f]{10}$/.test(text)) return fail('CLIPS_NOT_FOUND', `片段的 id 不合法：${text || '(empty)'}`, '先 clips --list 看 id');
  const clipsDir = String(root || clipsRoot());
  const source = path.join(clipsDir, text);
  if (!isInsideClipsRoot(source, clipsDir)) return fail('CLIPS_PATH', '片段路径越界', '先 clips --list 看 id');
  let stat = null;
  try { stat = fs.lstatSync(source); } catch {}
  if (!stat || !stat.isDirectory()) return fail('CLIPS_NOT_FOUND', `没有这个片段：${text}`, '先 clips --list 看列表');
  const trash = path.join(videoPaths().root, 'trash', localDate(nowMs(now)));
  const target = path.join(trash, text);
  try {
    fs.mkdirSync(trash, { recursive: true });
    let dest = target;
    let index = 2;
    while (fs.existsSync(dest)) { dest = path.join(trash, `${text}-${index}`); index += 1; }
    fs.renameSync(source, dest);
    return { ok: true, id: text, movedTo: dest, trash: true };
  } catch (error) {
    return fail('CLIPS_PATH', `移到回收站失败：${String(error?.message ?? error).slice(0, 160)}`, '检查文件占用/权限；不会硬删');
  }
}
