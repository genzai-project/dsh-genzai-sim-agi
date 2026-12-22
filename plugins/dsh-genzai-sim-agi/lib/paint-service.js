/**
 * @file lib/paint-service.js
 * @role 画画系统唯一 broker：单队列、启动服务、网关调用、降档重试、成片落盘、今日用量
 * @exports createPaintService
 * @note 只处理画画任务；并发 1；图片/视频/音乐共用队列。任务/用量不存 prompt 正文。
 *       P43-R5：jobs.json 记最近 100 条混合任务（queued/running/done/failed/cancelled/interrupted）；
 *       排队可取消，运行中只标「放弃」；commandId + 参数指纹幂等；自动放大一步；重启标 interrupted。
 *       成片/参考图只增不删；网关/ComfyUI 不在时按 autoStart 启动无界工作台；不杀用户已开的进程。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import {
  choosePaintModel, formatPaintDuration, normalizePaintConfig, outputFileName,
  paintConfigFrom, paintError,
} from './paint.js';
import { createPaintGateway, mapPaintGatewayError } from './paint-gateway.js';
import { paintDateKey, listPaintReferences, resolvePaintReference } from '../../../src/paint-inbox.js';
import { inspectPaintImage, paintImageExt } from '../../../src/paint-image.js';
import {
  normalizePaintKind, paintMediaTypeOf, paintKindLabel, normalizePaintSize, normalizePaintCount,
  normalizePaintSeed, normalizePaintOutpaint, normalizePaintAngle, validatePaintMask, paintVideoExt,
  paintAudioExt, normalizeMusicDuration, validateMusicLyrics,
} from '../../../src/paint-media.js';
import {
  paintJobKey, paintQueueView, recoverPaintJobs, jobPublicView,
} from '../../../src/paint-jobs.js';
import { paintStatePaths, migratePaintRuntime } from '../../../src/paint-store.js';
import { applyPaintStyle } from '../../../src/paint-styles.js';
import { ffmpegPath } from '../tools/lib/ffmpeg.mjs';
import { normalizeTelaSize, normalizeTelaSeconds, TELA_DEFAULT_TIMEOUT_MS, TELA_MODEL_ID } from './capabilities/tela-local.js';

const SERVICE_CACHE_MS = 5000;
const MAX_JOBS = 100;
const START_TIMEOUT_MS = 120000;
const START_POLL_MS = 1000;
const PAINT_LEASE_WAIT_MS = 90_000;
const PAINT_LEASE_EXTRA_MS = 60_000;
const ANGLE_DEFAULT_PROMPT = '保持主体、颜色、材质和画面风格一致，只改变相机视角与构图。';
const VIDEO_DEFAULT_PROMPT = '自然、轻微的运动，保持主体、颜色和风格一致。';
const MUSIC_DEFAULT_TAGS = 'instrumental, calm, ambient, soft piano';
/** P80-S3：视频引擎枚举；auto = ComfyUI 可达且不忙优先，否则 Tela 就绪就用 Tela。 */
export const PAINT_VIDEO_ENGINES = Object.freeze(['auto', 'comfyui', 'tela']);

function normalizeVideoEngine(value) {
  const raw = String(value ?? 'auto').trim().toLowerCase();
  return PAINT_VIDEO_ENGINES.includes(raw) ? raw : '';
}

function normalizeVideoSeconds(value) {
  const n = Math.round(Number(value) || 3);
  return Math.min(5, Math.max(2, n));
}

function parseVideoSize(size) {
  const m = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(String(size ?? '').trim());
  const width = m ? Number(m[1]) : 832;
  const height = m ? Number(m[2]) : 480;
  const snap = (v) => Math.max(256, Math.round(Number(v) / 32) * 32);
  return { width: snap(width), height: snap(height) };
}

/** 视频高度按配置封顶（480p 默认），宽度按原比例缩；不放大用户给的小尺寸。 */
function clampVideoSize(size, maxSide) {
  const max = Math.max(240, Math.round(Number(maxSide) || 480));
  const height = Math.max(240, Number(size?.height) || 480);
  if (height <= max) return { width: Math.max(256, Number(size?.width) || 832), height };
  const scale = max / height;
  return {
    width: Math.max(256, Math.round(((Number(size?.width) || 832) * scale) / 32) * 32),
    height: max,
  };
}

function plain(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sleepDefault(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** P53-R11：画画任务租约 TTL = 该媒体任务超时 + 60s（视频/音乐用各自更长超时）。 */
function leaseTtlFor(config, kind) {
  const fallback = Number(config?.timeoutMs) || 600_000;
  const base = kind === 'video'
    ? Math.max(Number(config?.videoTimeoutMs) || 0, fallback)
    : kind === 'music'
      ? Math.max(Number(config?.musicTimeoutMs) || 0, fallback)
      : fallback;
  return Math.max(60_000, Math.round(base) + PAINT_LEASE_EXTRA_MS);
}

function leaseErrorOf(acquired) {
  const holder = acquired?.holder || null;
  const error = holder
    ? `显存被 ${holder.kind} 占着（最多再等 ${Math.max(0, Math.ceil((Number(holder.expiresInMs) || 0) / 1000))}s）`
    : String(acquired?.error || '显存被别的任务占着');
  return paintError(
    'PAINT_GPU_BUSY',
    error,
    String(acquired?.hint || '等它跑完再试；到视频页可以手动释放租约；租约不会抢占正在跑的任务'),
    { holder },
  );
}

function errorOf(error, fallback = 'PAINT_FAILED') {
  const mapped = mapPaintGatewayError(error);
  if (mapped?.code) return mapped;
  return paintError(fallback, String(error?.message ?? error ?? '画画失败'), String(error?.hint ?? ''));
}

function retryable(error) {
  return error?.code === 'PAINT_OOM' || error?.code === 'PAINT_TIMEOUT';
}

function parseSize(size, fallback = 768) {
  if (size && typeof size === 'object') {
    const w = Math.round(Number(size.width) || 0);
    const h = Math.round(Number(size.height) || 0);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const m = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(String(size ?? '').trim());
  if (m) return { width: Number(m[1]), height: Number(m[2]) };
  return { width: fallback, height: fallback };
}

function clampSize(size, maxSide) {
  const max = Math.max(256, Math.round(Number(maxSide) || 1024));
  const width = Math.max(64, Math.round(Number(size.width) || max));
  const height = Math.max(64, Math.round(Number(size.height) || max));
  const scale = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(64, Math.round((width * scale) / 16) * 16),
    height: Math.max(64, Math.round((height * scale) / 16) * 16),
  };
}

function lowerSize(size, maxSide) {
  const current = parseSize(size);
  return clampSize(current, Math.min(Number(maxSide) || 768, Math.max(current.width, current.height)));
}

export function createPaintService({
  stateDir, getConfig = () => ({}), currentCharacter = () => null,
  gateway = null, spawnImpl = spawn, pluginLog = () => {},
  now = Date.now, sleep = sleepDefault,
  startTimeoutMs = START_TIMEOUT_MS, startPollMs = START_POLL_MS,
  gpuLease = null,
  telaVideo = null,
} = {}) {
  if (!stateDir) throw new Error('createPaintService: 缺少 stateDir');
  if (typeof getConfig !== 'function') throw new Error('createPaintService: 缺少 getConfig');
  const gatewayImpl = gateway || createPaintGateway();
  for (const key of ['health', 'workflows', 'generate', 'edit', 'upscale', 'download']) {
    if (typeof gatewayImpl[key] !== 'function') throw new Error(`createPaintService: 网关缺少 ${key}()`);
  }

  // P43-R6：运行态统一到 <数据根>/paint/；旧 <数据根>/jobs.json、usage.json 只读迁移一次。
  const paths = paintStatePaths(stateDir);
  const jobsPath = paths.jobs;
  const usagePath = paths.usage;
  try {
    const migrated = migratePaintRuntime({ stateDir, now: now() });
    if (migrated.ok && !migrated.skipped && (migrated.jobs || migrated.usage)) {
      pluginLog(`[paint] 旧 jobs/usage 已只读迁到 paint/（jobs=${migrated.jobs} usage=${migrated.usage}）`);
    }
  } catch {}
  const queue = [];
  let running = null;
  let seq = 0;
  let usage = loadUsage();
  let jobs = loadJobs();
  let statusCache = { at: 0, value: null };
  let startCooldownAt = 0;
  let disposed = false;

  function publicConfig() {
    try { return paintConfigFrom(getConfig() ?? {}); } catch { return normalizePaintConfig({}); }
  }

  /** 主人配置里的默认视频引擎（subsystems.paint.videoEngine，缺省 auto）；只读原始配置，不走归一化丢字段。 */
  function configuredVideoEngine() {
    try {
      const raw = getConfig() ?? {};
      const paint = raw.subsystems?.paint && typeof raw.subsystems.paint === 'object'
        ? raw.subsystems.paint
        : (raw.paint && typeof raw.paint === 'object' ? raw.paint : {});
      return normalizeVideoEngine(paint.videoEngine) || 'auto';
    } catch {
      return 'auto';
    }
  }

  function characterName(explicit = '') {
    const given = String(explicit ?? '').trim();
    if (given) return given;
    try {
      const cur = currentCharacter?.();
      return String(cur?.name ?? cur?.character?.name ?? '').trim();
    } catch {
      return '';
    }
  }

  function atomicWrite(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function emptyUsage(date) {
    return {
      version: 2,
      date,
      total: { jobs: 0, ok: 0, failed: 0, ms: 0 },
      byMedia: {},
      byKind: {},
    };
  }

  function usageBucket(source, key) {
    const bucket = source?.[key];
    if (bucket && typeof bucket === 'object') return bucket;
    return { jobs: 0, ok: 0, failed: 0, ms: 0 };
  }

  function loadUsage() {
    const date = today();
    try {
      const raw = JSON.parse(fs.readFileSync(usagePath, 'utf8'));
      if (raw?.date === date) {
        const next = emptyUsage(date);
        next.total = { jobs: 0, ok: 0, failed: 0, ms: 0, ...(raw.total && typeof raw.total === 'object' ? raw.total : {}) };
        for (const [kind, value] of Object.entries(raw.byKind && typeof raw.byKind === 'object' ? raw.byKind : {})) {
          if (!value || typeof value !== 'object') continue;
          next.byKind[kind] = { jobs: 0, ok: 0, failed: 0, ms: 0, ...value };
        }
        if (raw.byMedia && typeof raw.byMedia === 'object') {
          for (const [media, value] of Object.entries(raw.byMedia)) {
            if (!value || typeof value !== 'object') continue;
            next.byMedia[media] = { jobs: 0, ok: 0, failed: 0, ms: 0, ...value };
          }
        } else {
          // 旧 usage 只有 byKind：按 kind 推 media，保留今天的数。
          for (const [kind, value] of Object.entries(next.byKind)) {
            const media = paintMediaTypeOf(kind);
            if (!media) continue;
            const bucket = usageBucket(next.byMedia, media);
            bucket.jobs += Number(value.jobs) || 0;
            bucket.ok += Number(value.ok) || 0;
            bucket.failed += Number(value.failed) || 0;
            bucket.ms += Number(value.ms) || 0;
            next.byMedia[media] = bucket;
          }
        }
        return next;
      }
    } catch {}
    return emptyUsage(date);
  }

  function bumpUsage(bucket, ok, ms) {
    bucket.jobs += 1;
    bucket.ok += ok ? 1 : 0;
    bucket.failed += ok ? 0 : 1;
    bucket.ms += Math.max(0, Number(ms) || 0);
    return bucket;
  }

  function recordUsage(mediaType, kind, { ok, ms }) {
    const date = today();
    if (usage.date !== date) usage = emptyUsage(date);
    const media = ['image', 'video', 'music'].includes(mediaType) ? mediaType : paintMediaTypeOf(kind);
    bumpUsage(usage.total, ok, ms);
    if (media) usage.byMedia[media] = bumpUsage(usageBucket(usage.byMedia, media), ok, ms);
    usage.byKind[kind] = bumpUsage(usageBucket(usage.byKind, kind), ok, ms);
    try { atomicWrite(usagePath, `${JSON.stringify(usage, null, 2)}\n`); } catch {}
  }

  function loadJobs() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(jobsPath, 'utf8')); } catch {}
    const recovered = recoverPaintJobs(Array.isArray(raw?.items) ? raw.items : []);
    const next = { version: 2, items: recovered.items.slice(-MAX_JOBS) };
    if (recovered.interrupted) {
      try { atomicWrite(jobsPath, `${JSON.stringify(next, null, 2)}\n`); } catch {}
      pluginLog(`[paint] 上次有 ${recovered.interrupted} 个任务没跑完，已标 interrupted（不自动重跑）`);
    }
    return next;
  }

  function saveJobs(next) {
    jobs = { version: 2, items: (Array.isArray(next) ? next : []).slice(-MAX_JOBS) };
    try { atomicWrite(jobsPath, `${JSON.stringify(jobs, null, 2)}\n`); } catch {}
  }

  function addJob(entry) {
    const items = jobs.items.filter((item) => item.id !== entry.id);
    items.push(entry);
    saveJobs(items);
  }

  function markJob(id, patch = {}) {
    const items = jobs.items.slice();
    const index = items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    items[index] = { ...items[index], ...patch };
    saveJobs(items);
    return items[index];
  }

  function findLatestJobByKey(key) {
    const wanted = String(key ?? '');
    if (!wanted) return null;
    for (let i = jobs.items.length - 1; i >= 0; i -= 1) {
      if (jobs.items[i].key === wanted) return jobs.items[i];
    }
    return null;
  }

  function listJobs(limit = 20, characterId = '') {
    const n = Math.max(1, Math.min(MAX_JOBS, Number(limit) || 20));
    const owner = String(characterId ?? '').trim();
    return [...jobs.items]
      .filter((item) => !owner || String(item.characterId || '') === owner)
      .sort((a, b) => Number(b.enqueuedAt || b.startedAt) - Number(a.enqueuedAt || a.startedAt))
      .slice(0, n)
      .map((item) => jobPublicView(item));
  }

  /** P59-R14：按调用者角色返回自己的队列；不给 = 全局（页面/排障行为不变）。 */
  function queueSnapshot(characterId = '') {
    const owner = String(characterId ?? '').trim();
    const runEntry = running && (!owner || String(running.entry?.characterId || '') === owner)
      ? { ...running.entry, progress: running.progress } : null;
    const pending = queue
      .filter((item) => !owner || String(item.entry?.characterId || '') === owner)
      .map((item) => item.entry);
    return paintQueueView({
      running: runEntry,
      pending,
      maxQueue: publicConfig().maxQueue,
      now: now(),
    });
  }

  function outputDirFor(config) {
    return path.join(String(config.outputDir || ''), paintDateKey(now()));
  }

  function nextSequence(dir, charName) {
    let max = 0;
    try {
      for (const name of fs.readdirSync(dir)) {
        if (!/\.(png|jpe?g|webp|mp4|webm|mov|flac|wav|mp3|m4a|ogg)$/i.test(name)) continue;
        const m = new RegExp(`^${charName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}_(\\d{3,})\\.`).exec(name);
        if (m) max = Math.max(max, Number(m[1]) || 0);
      }
    } catch {}
    return max + 1;
  }

  function saveOutputFile(config, buffer, mime, {
    mediaType = 'image', kind, model, workflowId = '', gatewayVersion = '',
    seed, prompt, negative = '', style = '', params, inputs = [], parentJobId = '',
    commandId, characterId = '', characterName: ownerName = '', startedAt, gatewayUrl,
  }) {
    const checked = inspectPaintImage(buffer, { maxBytes: 24 * 1024 * 1024, maxPixels: 64_000_000 });
    if (!checked.ok) throw paintError('PAINT_BAD_OUTPUT', checked.error, checked.hint || '');
    const char = characterName(ownerName);
    const dir = outputDirFor(config);
    fs.mkdirSync(dir, { recursive: true });
    const seq = nextSequence(dir, outputFileName({ character: char, seq: 1, ext: 'png' }).replace(/_\d{3}\.png$/, ''));
    let dest = path.join(dir, outputFileName({ character: char, seq, ext: paintImageExt(checked.mime || mime) }));
    let n = 2;
    while (fs.existsSync(dest)) {
      dest = path.join(dir, outputFileName({ character: char, seq: seq + n, ext: paintImageExt(checked.mime || mime) }));
      n += 1;
    }
    fs.writeFileSync(dest, buffer, { mode: 0o600 });
    const sidecar = {
      version: 2,
      mediaType,
      kind, model,
      workflowId: String(workflowId || model || ''),
      gatewayVersion: String(gatewayVersion || ''),
      seed: Number(seed) || 0,
      prompt: String(prompt ?? '').slice(0, 4000),
      negative: String(negative ?? '').slice(0, 2000),
      style: String(style ?? ''),
      params: params && typeof params === 'object' ? params : {},
      inputs: Array.isArray(inputs) ? inputs.slice(0, 8) : [],
      parentJobId: String(parentJobId ?? ''),
      durationMs: Math.max(0, now() - startedAt),
      commandId: String(commandId ?? ''),
      gatewayUrl: String(gatewayUrl || ''),
      // P59-R14：作品归属写进边车；不知道归属时标 ownerUnassigned，不按文件名猜。
      characterId: String(characterId || '').slice(0, 80),
      characterName: String(char || '').slice(0, 80),
      ...(characterId ? {} : { ownerUnassigned: true }),
      at: new Date(now()).toISOString(),
      mime: checked.mime || mime, width: checked.width, height: checked.height, bytes: checked.bytes,
    };
    try { fs.writeFileSync(`${dest}.json`, `${JSON.stringify(sidecar, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch {}
    return {
      path: dest, name: path.basename(dest), bytes: checked.bytes,
      width: checked.width, height: checked.height, mime: checked.mime || mime,
    };
  }

  /** ffmpeg 只读探测媒体时长/分辨率/fps；缺 ffmpeg 或文件坏时返回 null，不阻塞落盘。 */
  function inspectMediaBuffer(buffer, ext = 'mp4') {
    const ff = ffmpegPath();
    if (!ff) return null;
    const tmpDir = path.join(stateDir, 'tmp');
    const file = path.join(tmpDir, `probe-${process.pid}-${Date.now()}.${String(ext || 'mp4')}`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      fs.writeFileSync(file, buffer);
      let text = '';
      try {
        text = execFileSync(ff, ['-hide_banner', '-i', file], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
        });
      } catch (error) {
        text = String(error?.stderr || error?.message || '');
      }
      const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
      const dim = /,\s*(\d{2,5})x(\d{2,5})[,\s]/.exec(text);
      const fps = /(\d+(?:\.\d+)?)\s*fps/.exec(text);
      return {
        durationSec: dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0,
        width: dim ? Number(dim[1]) : 0,
        height: dim ? Number(dim[2]) : 0,
        fps: fps ? Number(fps[1]) : 0,
      };
    } catch {
      return null;
    } finally {
      try { fs.unlinkSync(file); } catch {}
    }
  }

  function inspectVideoBuffer(buffer, mime = 'video/mp4') {
    return inspectMediaBuffer(buffer, paintVideoExt(mime));
  }

  function inspectAudioBuffer(buffer, mime = 'audio/flac') {
    return inspectMediaBuffer(buffer, paintAudioExt(mime));
  }

  function saveVideoFile(config, buffer, mime, {
    model, workflowId = '', gatewayVersion = '', seed, prompt, negative = '', style = '',
    params, inputs = [], parentJobId = '', commandId, characterId = '', characterName: ownerName = '', startedAt, gatewayUrl,
  }) {
    const ext = paintVideoExt(mime);
    const info = inspectVideoBuffer(buffer, mime);
    const char = characterName(ownerName);
    const dir = outputDirFor(config);
    fs.mkdirSync(dir, { recursive: true });
    const seq = nextSequence(dir, outputFileName({ character: char, seq: 1, ext: 'png' }).replace(/_\d{3}\.png$/, ''));
    let dest = path.join(dir, outputFileName({ character: char, seq, ext }));
    let n = 2;
    while (fs.existsSync(dest)) {
      dest = path.join(dir, outputFileName({ character: char, seq: seq + n, ext }));
      n += 1;
    }
    fs.writeFileSync(dest, buffer, { mode: 0o600 });
    const sidecar = {
      version: 2,
      mediaType: 'video',
      kind: 'video',
      model,
      workflowId: String(workflowId || model || ''),
      gatewayVersion: String(gatewayVersion || ''),
      seed: Number(seed) || 0,
      prompt: String(prompt ?? '').slice(0, 4000),
      negative: String(negative ?? '').slice(0, 2000),
      style: String(style ?? ''),
      params: params && typeof params === 'object' ? params : {},
      inputs: Array.isArray(inputs) ? inputs.slice(0, 8) : [],
      parentJobId: String(parentJobId ?? ''),
      durationMs: Math.max(0, now() - startedAt),
      durationSec: Number(info?.durationSec) || 0,
      fps: Number(info?.fps) || 0,
      commandId: String(commandId ?? ''),
      gatewayUrl: String(gatewayUrl || ''),
      // P59-R14：视频同样写归属；不知道归属时标未归属。
      characterId: String(characterId || '').slice(0, 80),
      characterName: String(char || '').slice(0, 80),
      ...(characterId ? {} : { ownerUnassigned: true }),
      at: new Date(now()).toISOString(),
      mime: String(mime || 'video/mp4'),
      width: Number(info?.width) || 0,
      height: Number(info?.height) || 0,
      bytes: buffer.length,
    };
    try { fs.writeFileSync(`${dest}.json`, `${JSON.stringify(sidecar, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch {}
    return {
      path: dest, name: path.basename(dest), bytes: buffer.length,
      width: sidecar.width, height: sidecar.height, mime: sidecar.mime,
      durationSec: sidecar.durationSec, fps: sidecar.fps,
    };
  }

  function saveAudioFile(config, buffer, mime, {
    model = 'yue2', workflowId = 'yue2-song', gatewayVersion = '', seed,
    tags, lyrics = '', instrumental = true, bpm = 120, language = 'zh', keyscale = '',
    params, commandId, characterId = '', characterName: ownerName = '', startedAt, gatewayUrl,
  }) {
    const ext = paintAudioExt(mime);
    const info = inspectAudioBuffer(buffer, mime);
    const char = characterName(ownerName);
    const dir = outputDirFor(config);
    fs.mkdirSync(dir, { recursive: true });
    const seq = nextSequence(dir, outputFileName({ character: char, seq: 1, ext: 'png' }).replace(/_\d{3}\.png$/, ''));
    let dest = path.join(dir, outputFileName({ character: char, seq, ext }));
    let n = 2;
    while (fs.existsSync(dest)) {
      dest = path.join(dir, outputFileName({ character: char, seq: seq + n, ext }));
      n += 1;
    }
    fs.writeFileSync(dest, buffer, { mode: 0o600 });
    const sidecar = {
      version: 2,
      mediaType: 'audio',
      kind: 'music',
      model,
      workflowId: String(workflowId || 'yue2-song'),
      gatewayVersion: String(gatewayVersion || ''),
      seed: Number(seed) || 0,
      prompt: String(tags ?? '').slice(0, 2000),
      tags: String(tags ?? '').slice(0, 2000),
      lyrics: String(lyrics ?? '').slice(0, 4000),
      instrumental: instrumental !== false,
      bpm: Number(bpm) || 0,
      language: String(language || 'zh'),
      keyscale: String(keyscale || ''),
      params: params && typeof params === 'object' ? params : {},
      durationMs: Math.max(0, now() - startedAt),
      durationSec: Number(info?.durationSec) || 0,
      commandId: String(commandId ?? ''),
      gatewayUrl: String(gatewayUrl || ''),
      // P59-R14：音乐同样写归属；不知道归属时标未归属。
      characterId: String(characterId || '').slice(0, 80),
      characterName: String(char || '').slice(0, 80),
      ...(characterId ? {} : { ownerUnassigned: true }),
      at: new Date(now()).toISOString(),
      mime: String(mime || 'audio/flac'),
      width: 0,
      height: 0,
      bytes: buffer.length,
    };
    try { fs.writeFileSync(`${dest}.json`, `${JSON.stringify(sidecar, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 }); } catch {}
    return {
      path: dest, name: path.basename(dest), bytes: buffer.length,
      width: 0, height: 0, mime: sidecar.mime, durationSec: sidecar.durationSec,
    };
  }

  /** 任务记录里的产物快照：够幂等重放，不带 prompt/歌词正文。 */
  function jobArtifacts(files) {
    return (Array.isArray(files) ? files : []).slice(0, 12).map((item) => {
      const file = String(item?.path ?? '');
      const artifact = {
        path: file,
        name: String(item?.name || path.basename(file)),
        bytes: Number(item?.bytes) || 0,
        width: Number(item?.width) || 0,
        height: Number(item?.height) || 0,
        mime: String(item?.mime || ''),
      };
      if (Number(item?.durationSec) > 0) artifact.durationSec = Number(item.durationSec);
      if (Number(item?.fps) > 0) artifact.fps = Number(item.fps);
      if (item?.parentJobId) artifact.parentJobId = String(item.parentJobId);
      return artifact;
    }).filter((item) => item.path);
  }

  /** 同一 commandId + 参数已完成：文件都还在就直接回原产物，不重复出图。 */
  function cachedResultOf(entry) {
    const artifacts = Array.isArray(entry?.artifacts) && entry.artifacts.length
      ? entry.artifacts
      : (Array.isArray(entry?.files) ? entry.files.map((file) => ({ path: file })) : []);
    if (!artifacts.length) return null;
    const files = [];
    for (const item of artifacts) {
      const file = String(item?.path ?? '');
      if (!file) return null;
      try {
        const stat = fs.statSync(file);
        const view = {
          path: file, name: path.basename(file), bytes: Number(stat.size) || 0,
          width: Number(item?.width) || 0, height: Number(item?.height) || 0,
          mime: String(item?.mime || ''),
        };
        if (Number(item?.durationSec) > 0) view.durationSec = Number(item.durationSec);
        if (Number(item?.fps) > 0) view.fps = Number(item.fps);
        if (item?.parentJobId) view.parentJobId = String(item.parentJobId);
        files.push(view);
      } catch {
        return null;
      }
    }
    return {
      ok: true, kind: entry.kind, mediaType: entry.resultMediaType || entry.mediaType,
      model: String(entry.model || ''), seed: Number(entry.seed) || 0,
      ms: Number(entry.ms) || 0, jobId: entry.id, cached: true, files,
    };
  }

  function appendSidecarWarning(file, warning) {
    try {
      const sidecarFile = `${file}.json`;
      const sidecar = JSON.parse(fs.readFileSync(sidecarFile, 'utf8'));
      sidecar.warning = String(warning || '').slice(0, 300);
      fs.writeFileSync(sidecarFile, `${JSON.stringify(sidecar, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
  }

  /**
   * 自动放大一步（R5）：只对 count=1 的首张成片跑一次 2x；失败不推翻主图，sidecar 记 warning。
   */
  async function maybeAutoUpscale({ config, workflows, job, files, first, gatewayVersion, seed, prompt, negative, style }) {
    if (job.autoUpscale !== true || job.kind === 'upscale' || files.length !== 1 || !first?.buffer) return;
    try {
      const pick = choosePaintModel({ kind: 'upscale', workflows, config });
      if (!pick) {
        throw paintError('PAINT_NO_WORKFLOW', '没有可用的放大工作流', '到画画页看「可用工作流」；缺模型时去资源中心装');
      }
      const result = await gatewayImpl.upscale(config.gatewayUrl, {
        model: pick.model,
        image: { buffer: first.buffer, mime: first.mime, filename: files[0].name },
        params: { autoUpscale: true },
        timeoutMs: config.timeoutMs,
      });
      const file = (result.files || [])[0];
      let buffer = null;
      let mime = first.mime;
      if (file?.url) {
        const downloaded = await gatewayImpl.download(file.url);
        buffer = downloaded.buffer;
        mime = downloaded.mime || mime;
      } else if (file?.b64) {
        buffer = Buffer.from(file.b64, 'base64');
        mime = file.mime || mime;
      }
      if (!buffer) throw paintError('PAINT_UPSCALE_EMPTY', '自动放大没有返回图片', '主图已保存；可手动再放大一次');
      const saved = saveOutputFile(config, buffer, mime, {
        mediaType: 'image', kind: 'upscale', model: pick.model, workflowId: pick.model, gatewayVersion,
        seed, prompt, negative, style,
        params: { autoUpscale: true },
        inputs: inputRecords([{ path: files[0].path, width: files[0].width, height: files[0].height }], ['source']),
        parentJobId: job.id, commandId: job.commandId, characterId: job.characterId, characterName: job.characterName,
        startedAt: now(), gatewayUrl: config.gatewayUrl,
      });
      files.push({ ...saved, parentJobId: job.id });
    } catch (error) {
      appendSidecarWarning(files[0].path, `自动放大没成功：${String(error?.message ?? error).slice(0, 200)}`);
    }
  }

  function loadImages(config, images) {
    const list = Array.isArray(images) ? images : [];
    const max = Math.max(1, Number(config.maxReferenceImages) || 4);
    if (list.length > max) {
      throw paintError('PAINT_TOO_MANY_IMAGES', `参考图最多 ${max} 张`, '少放几张；多图编辑也会更慢');
    }
    return list.map((item, index) => {
      if (item && typeof item === 'object' && Buffer.isBuffer(item.buffer)) {
        const checked = inspectPaintImage(item.buffer, { maxBytes: 8 * 1024 * 1024, maxPixels: 40_000_000 });
        if (!checked.ok) throw paintError(checked.code, checked.error, checked.hint || '');
        return {
          buffer: item.buffer, mime: checked.mime,
          filename: String(item.filename || `image${index}.${checked.ext}`),
          path: String(item.path || ''), width: checked.width, height: checked.height,
        };
      }
      const file = typeof item === 'string' ? item : String(item?.path ?? '');
      const resolved = resolvePaintReference({ config, file });
      if (!resolved.ok) throw paintError(resolved.code, resolved.error, resolved.hint || '');
      return {
        buffer: resolved.buffer, mime: resolved.mime,
        filename: path.basename(resolved.path),
        path: resolved.path, width: resolved.width, height: resolved.height,
      };
    });
  }

  /** 蒙版只能从收件箱/成片取；和原图同尺寸的 PNG。 */
  function loadMask(config, mask, source) {
    if (!mask) {
      throw paintError('PAINT_MASK_REQUIRED', '局部重绘/元素移除需要蒙版', '上传一张和原图同尺寸的 PNG 黑白蒙版');
    }
    if (mask && typeof mask === 'object' && Buffer.isBuffer(mask.buffer)) {
      const checked = validatePaintMask(mask.buffer, {
        sourceWidth: source?.width, sourceHeight: source?.height, maxBytes: 8 * 1024 * 1024,
      });
      if (!checked.ok) throw paintError(checked.code, checked.error, checked.hint || '');
      return {
        buffer: mask.buffer, mime: 'image/png', filename: String(mask.filename || 'mask.png'),
        path: String(mask.path || ''), width: checked.width, height: checked.height,
      };
    }
    const file = typeof mask === 'string' ? mask : String(mask?.path ?? '');
    const resolved = resolvePaintReference({ config, file });
    if (!resolved.ok) throw paintError(resolved.code, resolved.error, resolved.hint || '');
    const checked = validatePaintMask(resolved.buffer, {
      sourceWidth: source?.width, sourceHeight: source?.height, maxBytes: 8 * 1024 * 1024,
    });
    if (!checked.ok) throw paintError(checked.code, checked.error, checked.hint || '');
    return {
      buffer: resolved.buffer, mime: 'image/png', filename: path.basename(resolved.path),
      path: resolved.path, width: checked.width, height: checked.height,
    };
  }

  function inputRecords(images, extra = []) {
    const list = Array.isArray(images) ? images : [];
    const out = list.map((img, index) => ({
      path: String(img?.path || ''), role: extra[index] || 'reference',
      width: Number(img?.width) || 0, height: Number(img?.height) || 0,
    }));
    return out.filter((item) => item.path || item.width || item.height).slice(0, 8);
  }

  /** OOM 后先让 ComfyUI 卸载模型/清缓存；失败不影响后续降档重试。 */
  async function freeComfyMemory(config) {
    if (typeof gatewayImpl.free !== 'function') return { ok: false, skipped: true, ms: 0 };
    try {
      return await gatewayImpl.free(config.comfyUrl, { timeoutMs: 8000 });
    } catch (error) {
      return { ok: false, skipped: false, ms: 0, error: String(error?.message || error).slice(0, 200) };
    }
  }

  /** 申请画画显存租约（ComfyUI 与 Tela 共用同一把、同一个单队列）；失败给 PAINT_GPU_BUSY。 */
  async function acquireJobLease(job, config) {
    if (!gpuLease?.acquire) return null;
    let acquired;
    try {
      acquired = await gpuLease.acquire({
        kind: 'paint',
        ttlMs: leaseTtlFor(config, job.kind),
        waitMs: PAINT_LEASE_WAIT_MS,
        estMB: 0,
        note: `${job.kind}${job.engine === 'tela' ? '/tela' : ''}${job.commandId ? ` · ${job.commandId}` : ''}`.slice(0, 120),
      });
    } catch (error) {
      pluginLog(`[paint] 显存租约申请失败（${String(error?.message || error).slice(0, 120)}），继续但不占租约`);
      acquired = { ok: true, degraded: true, lease: null };
    }
    if (!acquired?.ok) throw leaseErrorOf(acquired);
    if (acquired.degraded) pluginLog('[paint] 显存租约不可用，本次 fail-open 不占租约');
    return acquired.lease || null;
  }

  async function releaseJobLease(lease) {
    if (!lease || !gpuLease?.release) return;
    try { await gpuLease.release(lease); } catch (error) {
      pluginLog(`[paint] 显存租约释放失败（${String(error?.message || error).slice(0, 120)}）`);
    }
  }

  /** Tela 运行器错误 → 画画服务错误（人话 + 可操作 hint）；PAINT_* 原样保留。 */
  function mapTelaErrorToPaint(error, { canceled = false } = {}) {
    const code = String(error?.code || '');
    if (code.startsWith('PAINT_')) return error;
    const raw = String(error?.message || error || '').slice(0, 200);
    const hint = String(error?.hint || '').slice(0, 200);
    if (code === 'TELA_CANCELLED' || canceled) return paintError('PAINT_CANCELLED', 'Tela 渲染已取消', '已结束本次自有 tela 进程树；没有保留半成品');
    if (code === 'TELA_TIMEOUT') return paintError('PAINT_TIMEOUT', raw || 'Tela 渲染超时', hint || '首跑含权重加载会更慢；可缩短时长/尺寸后重试');
    if (code === 'TELA_OOM') return paintError('PAINT_OOM', raw || 'Tela 显存不足', hint || '先关掉 ComfyUI/别的占显存程序（不自动杀）；换小尺寸/短时长再试');
    if (code === 'TELA_NOT_CONFIGURED') return paintError('PAINT_VIDEO_ENGINE_UNAVAILABLE', raw || 'Tela 未配置', hint || '需要 Tela 的 bin\\tela.exe 与 5 个权重；不自动下载');
    if (code === 'TELA_UNAVAILABLE') return paintError('PAINT_VIDEO_ENGINE_UNAVAILABLE', raw || 'Tela 当前不可用', hint || '检查 Tela 能否运行、显存是否被占；不自动杀别的进程');
    if (code === 'TELA_BAD_OUTPUT') return paintError('PAINT_BAD_OUTPUT', raw || 'Tela 产物无效（ffprobe 没过）', hint || '重试一次；持续失败看 Tela 日志与磁盘空间');
    if (code === 'TELA_INVALID_ARGS') return paintError('PAINT_VIDEO_ARGS', raw || 'Tela 参数不合法', hint || '按 1–8 秒、32 对齐尺寸修正');
    if (code === 'TELA_MEDIA_INVALID') return paintError('PAINT_REFERENCE_OUTSIDE', raw || '首帧图不合法', hint || '首帧放在收件箱/成片目录内');
    return paintError('PAINT_VIDEO_FAILED', raw || 'Tela 视频失败', hint || '看画画页任务状态/错误码后重试，或换 engine=comfyui');
  }

  /**
   * 解析这一次视频任务的引擎。
   * auto：Tela 未装配/未就绪 → 走 ComfyUI（保持旧行为，可 autoStart）；
   *       Tela 就绪 → ComfyUI 可达且没有别的租约占着就用 ComfyUI，否则用 Tela；
   *       两个都不可用 → 先按旧行为试 ComfyUI（可能拉起工作台），失败时在 runJob 里合成人话。
   */
  async function pickVideoEngine(job, config) {
    const requested = normalizeVideoEngine(job.engine || configuredVideoEngine());
    if (!requested) {
      throw paintError('PAINT_ENGINE_INVALID', `没有这种视频引擎：${String(job.engine ?? '').slice(0, 24) || '(空)'}`, '可用：auto / comfyui / tela');
    }
    if (requested === 'comfyui') return { engine: 'comfyui', auto: false };
    const telaReadyCheck = telaVideo && typeof telaVideo.generate === 'function';
    if (requested === 'tela') {
      if (!telaReadyCheck) throw paintError('PAINT_VIDEO_ENGINE_UNAVAILABLE', 'Tela 视频引擎没装配', '重启 DSH；或先用 engine=comfyui / auto');
      let tela = null;
      try { tela = typeof telaVideo.health === 'function' ? await telaVideo.health() : null; } catch { tela = null; }
      if (tela && tela.state !== 'ready') {
        throw paintError('PAINT_VIDEO_ENGINE_UNAVAILABLE', `Tela 没就绪（${String(tela.state).slice(0, 24)}）`, String(tela.reasons?.[0]?.hint || '检查 Tela 安装/权重/显存').slice(0, 200));
      }
      return { engine: 'tela', auto: false, tela };
    }
    // auto
    if (!telaReadyCheck) return { engine: 'comfyui', auto: true, tela: null };
    let tela = null;
    try { tela = typeof telaVideo.health === 'function' ? await telaVideo.health() : null; } catch { tela = null; }
    if (!tela || tela.state !== 'ready') return { engine: 'comfyui', auto: true, tela };
    let comfy = null;
    try { comfy = await gatewayImpl.health(config.gatewayUrl, { timeoutMs: 1200 }); } catch { comfy = null; }
    const comfyReady = Boolean(comfy?.ok && comfy.comfy?.ok);
    let comfyBusy = false;
    if (comfyReady && gpuLease?.status) {
      try { comfyBusy = Boolean((await gpuLease.status())?.holder); } catch { comfyBusy = false; }
    }
    if (comfyReady && !comfyBusy) return { engine: 'comfyui', auto: true, tela, reason: 'comfy-free' };
    if (comfyReady && comfyBusy) return { engine: 'tela', auto: true, tela, reason: 'comfy-busy' };
    return { engine: 'tela', auto: true, tela, reason: 'comfy-down' };
  }

  /** Tela 分支：仍用同一把 GPU 租约与同一个单队列；不 ensureService（绝不顺手拉起 ComfyUI 抢显存）。 */
  async function runTelaVideoJob(job, config) {
    if (!telaVideo || typeof telaVideo.generate !== 'function') {
      throw paintError('PAINT_VIDEO_ENGINE_UNAVAILABLE', 'Tela 视频引擎没装配', '重启 DSH；或先用 engine=comfyui / auto');
    }
    const startedAt = now();
    const controller = new AbortController();
    const runningRef = running && running.id === job.id ? running : null;
      if (runningRef) { runningRef.engine = 'tela'; runningRef.abort = controller; }
      // P80-S8：把“auto 最终选 Tela”写回任务条目，页面/队列徽标才能显示；ComfyUI 分支不写，保持旧形状。
      markJob(job.id, { engine: 'tela' });
    let jobLease = null;
    try {
      jobLease = await acquireJobLease(job, config);
      const images = loadImages(config, job.images);
      const firstFrame = images[0] || null;
      const prompt = String(job.prompt || '').trim() || VIDEO_DEFAULT_PROMPT;
      const size = normalizeTelaSize(job.size).size;
      const seconds = normalizeTelaSeconds(job.seconds).requestedSeconds;
      const timeoutMs = Math.max(Number(config.videoTimeoutMs) || 0, TELA_DEFAULT_TIMEOUT_MS);
      const result = await telaVideo.generate({
        prompt,
        negative: String(job.negative || ''),
        size,
        seconds: seconds || undefined,
        seed: Number(job.seed) > 0 ? Number(job.seed) : undefined,
        audio: job.audio === 'none' ? 'none' : 'generate',
        firstFrame: firstFrame ? { buffer: firstFrame.buffer, filename: firstFrame.filename } : null,
        commandId: String(job.commandId || ''),
        signal: controller.signal,
        timeoutMs,
        onProgress: (progress) => {
          if (!runningRef || !progress) return;
          const percent = Number(progress.percent);
          if (Number.isFinite(percent)) runningRef.progress = Math.max(0.01, Math.min(0.99, percent / 100));
        },
      });
      const produced = String(result?.mediaRef?.path || result?.path || '');
      if (!produced) throw paintError('PAINT_BAD_OUTPUT', 'Tela 完成但没有可读的 mp4', '看 Tela 日志/磁盘空间；稍后重试');
      let buffer;
      try { buffer = fs.readFileSync(produced); } catch { throw paintError('PAINT_BAD_OUTPUT', 'Tela 产物读不出来', '看磁盘空间/权限；稍后重试'); }
      const saved = saveVideoFile(config, buffer, 'video/mp4', {
        model: String(result?.model || TELA_MODEL_ID), workflowId: String(result?.model || TELA_MODEL_ID), gatewayVersion: '',
        seed: Number(result?.seed) || Number(job.seed) || 0, prompt, negative: job.negative, style: job.style,
        params: {
          ...plain(job.params), engine: 'tela', frames: Number(result?.frames) || 0,
          requestedSeconds: Number(result?.requestedSeconds) || 0, audio: result?.audio === true ? 'generate' : 'none',
        },
        inputs: inputRecords(firstFrame ? [firstFrame] : [], ['firstFrame']),
        commandId: job.commandId, characterId: job.characterId, characterName: job.characterName,
        startedAt, gatewayUrl: '',
      });
      return {
        ok: true, kind: 'video', mediaType: 'video', model: String(result?.model || TELA_MODEL_ID),
        engine: 'tela', seed: Number(result?.seed) || 0, ms: Math.max(0, now() - startedAt),
        files: [saved], mediaRef: result?.mediaRef || null, audio: result?.audio === true,
      };
    } catch (error) {
      throw mapTelaErrorToPaint(error, { canceled: controller.signal.aborted });
    } finally {
      if (runningRef) { runningRef.abort = null; runningRef.engine = ''; }
      await releaseJobLease(jobLease);
    }
  }

  async function runJob(job) {
    const config = publicConfig();
    const enginePick = job.kind === 'video' ? await pickVideoEngine(job, config) : null;
    if (enginePick?.engine === 'tela') return runTelaVideoJob(job, config);
    // 租约不包住网关/工作台启动：先把服务拉起来（不占显存），再申请画的显存租约。
    let startedService;
    try {
      startedService = await ensureService(config);
    } catch (error) {
      // auto 且 Tela 已装配：ComfyUI 起不来时给一句把两边都讲清的人话，而不是只报 ComfyUI。
      if (enginePick?.auto && telaVideo) {
        const telaHint = String(enginePick?.tela?.reasons?.[0]?.hint || 'Tela 未就绪').slice(0, 120);
        throw paintError(
          'PAINT_VIDEO_ENGINE_UNAVAILABLE',
          '两个视频引擎都不可用：ComfyUI/无界工作台起不来，Tela 也没就绪',
          `ComfyUI：${String(error?.message || error).slice(0, 100)}；Tela：${telaHint}；请主人手动启动 ComfyUI/无界工作台，或配置 Tela`,
        );
      }
      throw error;
    }
    const jobLease = await acquireJobLease(job, config);
    try {
      const gatewayVersion = String(startedService?.health?.version || '');
    const workflows = job.kind === 'music' ? [] : await gatewayImpl.workflows(config.gatewayUrl, { timeoutMs: 8000 });
    let model = 'yue2';
    if (job.kind !== 'music') {
      const picked = choosePaintModel({ kind: job.kind, requested: job.model, workflows, config });
      if (!picked) {
        throw paintError(
          'PAINT_NO_WORKFLOW',
          `没有可用的${paintKindLabel(job.kind)}工作流`,
          '到画画页看「可用工作流」；缺模型/节点时去无界工作台资源中心装',
        );
      }
      model = picked.model;
    }
    const needsSize = job.kind === 'image' || job.kind === 'edit';
    let size = needsSize
      ? normalizePaintSize(job.size, { maxSide: config.maxImageSide, fallbackSide: job.kind === 'edit' ? 1024 : 768 })
      : null;
    let params = plain(job.params);
    let seed = normalizePaintSeed(job.seed);
    const videoMaxSeconds = Math.max(2, Math.min(5, Number(config.videoMaxSeconds) || 3));
    const musicMaxSeconds = Math.max(30, Math.min(300, Number(config.musicMaxSeconds) || 120));
    let videoSeconds = Math.min(normalizeVideoSeconds(job.seconds), videoMaxSeconds);
    let videoSize = clampVideoSize(parseVideoSize(job.size), config.videoMaxSide);
    let musicDuration = Math.min(normalizeMusicDuration(job.duration), musicMaxSeconds);
    let musicPrecision = String(job.precision || 'fast');
    let attempt = 0;
    let lastError = null;
    while (attempt < 2) {
      const startedAt = now();
      let inputs = [];
      let effectivePrompt = job.prompt;
      try {
        let result;
        const count = needsSize ? normalizePaintCount(job.count, 4) : 1;
        if (job.kind === 'image') {
          result = await gatewayImpl.generate(config.gatewayUrl, {
            model, prompt: job.prompt, negative: job.negative, size: `${size.width}x${size.height}`,
            count, seed, params, timeoutMs: config.timeoutMs,
          });
        } else if (job.kind === 'edit') {
          const images = loadImages(config, job.images);
          if (!images.length) throw paintError('PAINT_REFERENCE_REQUIRED', '改图至少要一张参考图', '从收件箱挑一张，或让主人在画画页上传');
          inputs = inputRecords(images);
          result = await gatewayImpl.edit(config.gatewayUrl, {
            model, prompt: job.prompt, negative: job.negative, mode: String(job.mode || 'edit'), images,
            size: `${size.width}x${size.height}`, count, seed, params, timeoutMs: config.timeoutMs,
          });
        } else if (job.kind === 'video') {
          const images = loadImages(config, job.images);
          let firstFrame = images[0] || null;
          effectivePrompt = String(job.prompt || '').trim() || VIDEO_DEFAULT_PROMPT;
          if (!firstFrame) {
            const framePick = choosePaintModel({ kind: 'image', workflows, config });
            if (!framePick) {
              throw paintError('PAINT_NO_WORKFLOW', '没有可用的首帧工作流', '到画画页看「可用工作流」；缺模型/节点时去资源中心装');
            }
            const frame = await gatewayImpl.generate(config.gatewayUrl, {
              model: framePick.model, prompt: effectivePrompt, negative: job.negative,
              size: `${videoSize.width}x${videoSize.height}`, count: 1, seed, params, timeoutMs: config.timeoutMs,
            });
            const file = (frame.files || [])[0];
            if (!file) throw paintError('PAINT_VIDEO_FIRST_FRAME', '首帧没有生成出来', '看 ComfyUI 日志；或直接给一张首帧图');
            let buffer;
            let mime = file.mime;
            if (file.url) {
              const downloaded = await gatewayImpl.download(file.url);
              buffer = downloaded.buffer;
              mime = downloaded.mime || mime;
            } else if (file.b64) {
              buffer = Buffer.from(file.b64, 'base64');
            }
            if (!buffer) throw paintError('PAINT_VIDEO_FIRST_FRAME', '首帧是空的', '换一张参考图或重试');
            const first = saveOutputFile(config, buffer, mime, {
              mediaType: 'image', kind: 'image', model: framePick.model, workflowId: framePick.model, gatewayVersion,
              seed: frame.seed || seed, prompt: effectivePrompt, negative: job.negative, style: job.style,
              params: { firstFrame: true }, inputs: [], commandId: job.commandId,
              characterId: job.characterId, characterName: job.characterName,
              startedAt, gatewayUrl: config.gatewayUrl,
            });
            firstFrame = { buffer, mime: first.mime, filename: first.name, path: first.path, width: first.width, height: first.height };
          }
          inputs = inputRecords([firstFrame], ['firstFrame']);
          const task = await gatewayImpl.createVideo(config.gatewayUrl, {
            model, prompt: effectivePrompt, negative: job.negative,
            size: `${videoSize.width}x${videoSize.height}`, seconds: videoSeconds,
            seed, params, image: firstFrame, timeoutMs: 60000,
          });
          const deadline = now() + Math.max(Number(config.videoTimeoutMs) || 900000, Number(config.timeoutMs) || 600000);
          let last = task;
          while (now() < deadline) {
            last = await gatewayImpl.getVideo(config.gatewayUrl, task.id, { timeoutMs: 15000 });
            if (running && running.id === job.id) running.progress = Number(last.progress) || 0;
            if (last.status === 'completed') break;
            if (last.status === 'failed' || last.status === 'cancelled') {
              throw paintError('PAINT_VIDEO_FAILED', last.error || '视频任务失败', '看 ComfyUI 日志；显存不够就换短一点/小一点');
            }
            await sleep(1500);
          }
          if (!last || last.status !== 'completed') {
            throw paintError('PAINT_VIDEO_TIMEOUT', '视频生成超时', '换 2 秒/360p 再试；或先关掉别的占显存任务');
          }
          const downloaded = await gatewayImpl.downloadVideo(config.gatewayUrl, task.id, last.url);
          const saved = saveVideoFile(config, downloaded.buffer, downloaded.mime, {
            model, workflowId: model, gatewayVersion,
            seed: Number(last.raw?.seed) || seed, prompt: effectivePrompt,
            negative: job.negative, style: job.style, params, inputs,
            commandId: job.commandId, characterId: job.characterId, characterName: job.characterName,
            startedAt, gatewayUrl: config.gatewayUrl,
          });
          const ms = now() - startedAt;
          return { ok: true, kind: 'video', mediaType: 'video', model, seed, ms, files: [saved] };
        } else if (job.kind === 'music') {
          const instrumental = job.instrumental != null
            ? job.instrumental !== false
            : config.musicDefaultInstrumental !== false;
          const lyricsCheck = validateMusicLyrics(job.lyrics, { instrumental });
          if (!lyricsCheck.ok) throw paintError(lyricsCheck.code, lyricsCheck.error, lyricsCheck.hint);
          const tags = String(job.prompt || '').trim() || (instrumental ? MUSIC_DEFAULT_TAGS : '');
          if (!tags) {
            throw paintError('PAINT_MUSIC_TAGS', '音乐需要风格/标签', '例如：温柔女声、钢琴、夜空；纯音乐也要写风格');
          }
          const audio = await gatewayImpl.song(config.gatewayUrl, {
            tags, lyrics: lyricsCheck.lyrics, instrumental,
            duration: musicDuration, bpm: job.bpm, language: job.language,
            keyscale: job.keyscale, gender: job.gender, precision: musicPrecision,
            seed, timeoutMs: Math.max(Number(config.musicTimeoutMs) || 900000, Number(config.timeoutMs) || 600000),
          });
          // P80-S5：网关回 X-Audio-Engine（ace-step-1.5 / yue2-comfy）；老网关没有这个头时诚实写 unknown。
          const musicEngine = String(audio?.engine || '').trim().slice(0, 40) || 'unknown';
          const saved = saveAudioFile(config, audio.buffer, audio.mime, {
            model: musicEngine, workflowId: musicEngine, gatewayVersion,
            seed, tags, lyrics: lyricsCheck.lyrics, instrumental,
            bpm: job.bpm, language: job.language, keyscale: job.keyscale,
            params: { ...params, precision: musicPrecision }, commandId: job.commandId,
            characterId: job.characterId, characterName: job.characterName,
            startedAt, gatewayUrl: config.gatewayUrl,
          });
          const ms = now() - startedAt;
          return { ok: true, kind: 'music', mediaType: 'audio', model: musicEngine, seed, ms, files: [saved] };
        } else if (job.kind === 'inpaint' || job.kind === 'remove') {
          const images = loadImages(config, job.images);
          if (!images.length) throw paintError('PAINT_REFERENCE_REQUIRED', `${paintKindLabel(job.kind)}需要一张原图`, '从收件箱/成片里挑一张，再配同尺寸蒙版');
          const source = images[0];
          const mask = loadMask(config, job.mask, source);
          inputs = [...inputRecords([source], ['source']), ...inputRecords([mask], ['mask'])];
          result = await gatewayImpl.edit(config.gatewayUrl, {
            model, prompt: job.prompt, negative: job.negative, mode: job.kind,
            images: [source, mask], count: 1, seed, params, timeoutMs: config.timeoutMs,
          });
        } else if (job.kind === 'outpaint') {
          const images = loadImages(config, job.images);
          if (!images.length) throw paintError('PAINT_REFERENCE_REQUIRED', '扩图需要一张原图', '从收件箱/成片里挑一张');
          const source = images[0];
          const out = normalizePaintOutpaint(job.outpaint, {
            sourceWidth: source.width, sourceHeight: source.height, maxSide: 2048, maxMegapixels: 4,
          });
          if (!out.ok) throw paintError(out.code, out.error, out.hint);
          params = { ...params, ...out.params };
          inputs = inputRecords([source], ['source']);
          result = await gatewayImpl.edit(config.gatewayUrl, {
            model, prompt: job.prompt, negative: job.negative, mode: 'outpaint',
            images: [source], count: 1, seed, params, timeoutMs: config.timeoutMs,
          });
        } else if (job.kind === 'angle') {
          const images = loadImages(config, job.images);
          if (!images.length) throw paintError('PAINT_REFERENCE_REQUIRED', '转角度需要一张原图', '从收件箱/成片里挑一张');
          const source = images[0];
          const angle = normalizePaintAngle(job.angle);
          params = {
            ...params,
            horizontalAngle: angle.horizontal,
            pitchAngle: angle.pitch,
            cameraDistance: angle.distance,
            resolution: Math.min(1024, config.maxImageSide),
          };
          inputs = inputRecords([source], ['source']);
          effectivePrompt = String(job.prompt || '').trim() || ANGLE_DEFAULT_PROMPT;
          result = await gatewayImpl.edit(config.gatewayUrl, {
            model, prompt: effectivePrompt,
            negative: job.negative, mode: angle.mode,
            images: [source], count: 1, seed, params, timeoutMs: config.timeoutMs,
          });
        } else {
          const images = loadImages(config, job.images);
          if (!images.length) throw paintError('PAINT_REFERENCE_REQUIRED', '放大需要一张图', '从收件箱/成片里挑一张');
          inputs = inputRecords(images, ['source']);
          if (job.scale === 4 && !params.upscale_model) params = { ...params, upscale_model: 'RealESRGAN_x4plus.pth' };
          result = await gatewayImpl.upscale(config.gatewayUrl, {
            model, image: images[0], params, timeoutMs: config.timeoutMs,
          });
        }
        const files = [];
        let firstOutput = null;
        for (const file of result.files || []) {
          let buffer;
          let mime = file.mime;
          if (file.url) {
            const downloaded = await gatewayImpl.download(file.url);
            buffer = downloaded.buffer;
            mime = downloaded.mime || mime;
          } else if (file.b64) {
            buffer = Buffer.from(file.b64, 'base64');
          }
          if (!buffer) continue;
          if (!firstOutput) firstOutput = { buffer, mime: mime || 'image/png' };
          files.push(saveOutputFile(config, buffer, mime, {
            mediaType: 'image',
            kind: job.kind, model, workflowId: model, gatewayVersion,
            seed: result.seed || seed, prompt: effectivePrompt, negative: job.negative, style: job.style,
            params, inputs, commandId: job.commandId, characterId: job.characterId, characterName: job.characterName,
            startedAt, gatewayUrl: config.gatewayUrl,
          }));
        }
        if (!files.length) throw paintError('PAINT_GENERATION_FAILED', '网关没有返回图片', '看 ComfyUI 日志；可能是工作流没有 SaveImage 输出');
        await maybeAutoUpscale({
          config, workflows, job, files, first: firstOutput, gatewayVersion,
          seed: result.seed || seed, prompt: effectivePrompt, negative: job.negative, style: job.style,
        });
        const ms = now() - startedAt;
        return { ok: true, kind: job.kind, mediaType: 'image', model, seed: result.seed || seed, ms, files };
      } catch (error) {
        const mapped = errorOf(error);
        lastError = mapped;
        if (attempt === 0 && config.autoRetry && retryable(mapped)) {
          attempt += 1;
          if (mapped.code === 'PAINT_OOM') {
            gpuLease?.record?.('oom', { kind: job.kind, code: mapped.code, message: mapped.message });
            const freed = await freeComfyMemory(config);
            gpuLease?.record?.('free', {
              ok: freed?.ok === true, skipped: freed?.skipped === true,
              ms: Number(freed?.ms) || 0, error: String(freed?.error || '').slice(0, 200),
            });
            pluginLog(`[paint] OOM：已请求 ComfyUI /free（${freed?.ok ? 'ok' : freed?.skipped ? '跳过' : '失败'}），按原逻辑降档重试一次`);
          }
          if (size) size = lowerSize(size, config.retryMaxSide);
          if (job.kind === 'video') {
            videoSize = { width: 640, height: 360 };
            videoSeconds = 2;
          }
          if (job.kind === 'music') {
            musicDuration = 30;
            musicPrecision = 'fast';
          }
          params = { ...params, steps: Math.min(8, Math.max(1, Math.round(Number(params.steps) || 8))) };
          if (job.kind === 'upscale' && /4x/i.test(String(params.upscale_model || ''))) {
            params.upscale_model = 'RealESRGAN_x2plus.pth';
          }
          pluginLog(`[paint] ${job.kind} 失败（${mapped.code}），降档重试一次`);
          continue;
        }
        throw mapped;
      }
    }
    throw lastError || paintError('PAINT_FAILED', '画画失败');
    } finally {
      await releaseJobLease(jobLease);
    }
  }

  function pump() {
    if (disposed || running || !queue.length) return;
    const item = queue.shift();
    if (!item) return;
    clearTimeout(item.waitTimer);
    running = item;
    item.startedAt = now();
    item.entry = markJob(item.id, { status: 'running', startedAt: item.startedAt }) || item.entry;
    Promise.resolve()
      .then(() => runJob(item.job))
      .then((result) => {
        markJob(item.id, {
          status: 'done',
          kind: result.kind || item.job.kind,
          mediaType: item.job.mediaType,
          resultMediaType: String(result.mediaType || item.job.mediaType),
          model: String(result.model || ''),
          seed: Number(result.seed) || 0,
          ms: Number(result.ms) || 0,
          files: (result.files || []).map((file) => file.path),
          artifacts: jobArtifacts(result.files),
          ...(item.abandoned ? { abandoned: true } : {}),
        });
        recordUsage(item.job.mediaType, result.kind || item.job.kind, { ok: true, ms: result.ms });
        item.resolve({ ...result, jobId: item.id });
      })
      .catch((error) => {
        const mapped = errorOf(error);
        const ms = Math.max(0, now() - (item.startedAt || now()));
        markJob(item.id, {
          status: 'failed', code: mapped.code, error: mapped.message, ms,
          ...(item.abandoned ? { abandoned: true } : {}),
        });
        recordUsage(item.job.mediaType, item.job.kind, { ok: false, ms });
        item.reject(mapped);
      })
      .finally(() => {
        running = null;
        pump();
      });
  }

  function enqueue(job) {
    const config = publicConfig();
    if (disposed) return Promise.reject(paintError('PAINT_DISPOSED', '画画服务已停止'));
    const mediaType = paintMediaTypeOf(job.kind);
    const next = { ...job, mediaType };
    const key = paintJobKey(next);
    if (key) {
      const hit = findLatestJobByKey(key);
      if (hit && hit.status === 'done') {
        const cached = cachedResultOf(hit);
        if (cached) return Promise.resolve(cached);
      }
      if (hit && (hit.status === 'queued' || hit.status === 'running')) {
        return Promise.reject(paintError(
          'PAINT_BUSY', '同一命令还在跑', '等它跑完；同一个 commandId 不会重复出图', { retryAfterMs: 3000 },
        ));
      }
    }
    if (queue.length >= config.maxQueue) {
      return Promise.reject(paintError(
        'PAINT_QUEUE_FULL', '画画排队满了', `前面还有 ${queue.length} 个；等它们跑完，或到画画页取消排队中的`,
      ));
    }
    return new Promise((resolve, reject) => {
      const id = `paint-${now().toString(36)}-${++seq}`;
      const entry = {
        id, key, commandId: String(next.commandId || ''), kind: next.kind,
        engine: String(next.engine || ''),
        mediaType, status: 'queued', enqueuedAt: now(),
        // P58-R12：任务归属角色（旧任务为空 = 当时的当前角色）。
        characterId: String(next.characterId || '').slice(0, 80),
        characterName: String(next.characterName || '').slice(0, 80),
      };
      addJob(entry);
      const item = { job: { ...next, id }, id, entry, resolve, reject, progress: null, abandoned: false };
      item.waitTimer = setTimeout(() => {
        const index = queue.indexOf(item);
        if (index >= 0) queue.splice(index, 1);
        markJob(id, {
          status: 'cancelled', code: 'PAINT_BUSY', error: '排队超时（没有开始跑）', cancelledAt: now(),
        });
        reject(paintError('PAINT_BUSY', '画画排队超时', '前面有任务在跑；稍后再试'));
      }, config.queueWaitMs);
      queue.push(item);
      pump();
    });
  }

  /** 只取消排队中的；运行中的请用 abandon()。 */
  function cancel(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) throw paintError('PAINT_JOB_ID', '缺少任务 id', '从队列里拿 id 再取消');
    const item = queue.find((row) => row.id === wanted) || null;
    if (!item) {
      const entry = jobs.items.find((row) => row.id === wanted);
      if (!entry) throw paintError('PAINT_JOB_NOT_FOUND', '没有这个任务', '刷新队列后再看');
      if (entry.status === 'running') {
        // P80-S3：Tela 是自有子进程，运行中也能真取消（结束进程树）；ComfyUI 仍按既有「放弃」语义。
        if (running && running.id === wanted && running.abort) {
          try { running.abort.abort(); } catch {}
          markJob(wanted, { cancelling: true });
          return { ok: true, id: wanted, status: 'cancelling', engine: 'tela' };
        }
        throw paintError('PAINT_JOB_RUNNING', '运行中的任务不能取消', '只能标「放弃」，等它自己跑完（按 12A）');
      }
      return { ok: false, id: wanted, status: entry.status, code: 'PAINT_JOB_DONE', error: '任务已经结束，取消不了' };
    }
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
    clearTimeout(item.waitTimer);
    markJob(wanted, { status: 'cancelled', code: 'PAINT_CANCELLED', error: '已从队列取消', cancelledAt: now() });
    item.reject(paintError('PAINT_CANCELLED', '任务已取消', '还没开始跑，取消不会留下东西'));
    return { ok: true, id: wanted, status: 'cancelled' };
  }

  /** 运行中只标「放弃」，不中断网关调用；跑完仍会落盘。 */
  function abandon(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) throw paintError('PAINT_JOB_ID', '缺少任务 id', '从队列里拿 id 再放弃');
    if (!running || running.id !== wanted) {
      throw paintError('PAINT_JOB_NOT_RUNNING', '只能放弃正在运行的任务', '排队中的直接取消；已结束的不用管');
    }
    running.abandoned = true;
    running.entry = markJob(wanted, { abandoned: true }) || running.entry;
    return { ok: true, id: wanted, status: 'running', abandoned: true };
  }

  async function ensureService(config = publicConfig(), { force = false } = {}) {
    const first = await gatewayImpl.health(config.gatewayUrl, { timeoutMs: 1500 });
    if (first.ok && first.comfy?.ok) return { ok: true, started: false, health: first };
    // 网关在、ComfyUI 不在：工作台启动器只能拉起网关，继续等只会得到模糊超时。
    // 给 ComfyUI 1 秒预热机会，仍不在就直接报可操作错误。
    if (first.ok && !first.comfy?.ok) {
      await sleep(1000);
      const warm = await gatewayImpl.health(config.gatewayUrl, { timeoutMs: 1200 });
      if (warm.ok && warm.comfy?.ok) return { ok: true, started: false, health: warm };
      throw paintError(
        'PAINT_COMFY_DOWN',
        '网关在，但 ComfyUI 没起来',
        '启动无界工作台并确认 ComfyUI 8188 在线；或手动启动 ComfyUI 后重试',
      );
    }
    if (!config.autoStart && !force) {
      throw paintError(
        'PAINT_SERVICE_DOWN',
        first.ok ? 'ComfyUI 没在跑' : '无界工作台/ComfyUI 没在跑',
        '到画画页点「启动服务」，或手动打开无界工作台',
      );
    }
    const launcherScript = path.join(config.launcherDir, 'launcher', 'start.mjs');
    if (!fs.existsSync(launcherScript)) {
      throw paintError(
        'PAINT_LAUNCHER_MISSING',
        '找不到无界工作台启动器',
        `检查路径：${config.launcherDir}（需要 launcher\\start.mjs）`,
      );
    }
    if (now() - startCooldownAt < 60_000) {
      throw paintError('PAINT_SERVICE_STARTING', '无界工作台刚在启动', '等 1 分钟再试；或在画画页看状态');
    }
    startCooldownAt = now();
    const localNode = path.join(config.launcherDir, 'node', 'node.exe');
    const nodeExe = fs.existsSync(localNode) ? localNode : process.execPath;
    try {
      const child = spawnImpl(nodeExe, [launcherScript, '--no-open'], {
        cwd: config.launcherDir, detached: true, windowsHide: true, stdio: 'ignore',
      });
      child?.unref?.();
    } catch (error) {
      throw paintError('PAINT_START_FAILED', `启动无界工作台失败：${String(error?.message ?? error).slice(0, 200)}`, '手动打开无界工作台再试');
    }
    const deadline = now() + Math.max(1000, Number(startTimeoutMs) || START_TIMEOUT_MS);
    while (now() < deadline) {
      await sleep(Math.max(50, Number(startPollMs) || START_POLL_MS));
      const hit = await gatewayImpl.health(config.gatewayUrl, { timeoutMs: 1200 });
      if (hit.ok && hit.comfy?.ok) return { ok: true, started: true, health: hit };
    }
    const after = await gatewayImpl.health(config.gatewayUrl, { timeoutMs: 1200 });
    if (after.ok && !after.comfy?.ok) {
      throw paintError('PAINT_COMFY_DOWN', '网关起来了，但 ComfyUI 没起来', '打开 ComfyUI 桌面版，或在无界工作台里重启 ComfyUI');
    }
    throw paintError('PAINT_START_TIMEOUT', '无界工作台启动超时', '到无界工作台看日志；也可以手动打开后再点刷新');
  }

  async function status({ force = false, characterId = '' } = {}) {
    const at = now();
    const owner = String(characterId ?? '').trim();
    const cacheKey = `${owner}`;
    if (!force && statusCache.value && statusCache.key === cacheKey && at - statusCache.at < SERVICE_CACHE_MS) return statusCache.value;
    const config = publicConfig();
    let health;
    try { health = await gatewayImpl.health(config.gatewayUrl, { timeoutMs: 3000 }); } catch (error) {
      health = { ok: false, code: 'PAINT_GATEWAY_DOWN', error: String(error?.message ?? error) };
    }
    let workflows = [];
    if (health.ok) {
      try { workflows = await gatewayImpl.workflows(config.gatewayUrl, { timeoutMs: 8000 }); } catch {}
    }
    const outputs = listOutputs(5, owner);
    const references = listPaintReferences({ config, limit: 5 });
    const value = {
      ok: true,
      ...(owner ? { owner: { characterId: owner } } : {}),
      service: {
        gateway: health,
        comfy: health.comfy || { ok: false },
        workflows: {
          total: workflows.length,
          available: workflows.filter((item) => item.available).length,
          items: workflows,
        },
      },
      config: { ...config },
      videoEngine: configuredVideoEngine(),
      telaAssembled: Boolean(telaVideo && typeof telaVideo.generate === 'function'),
      queue: queueSnapshot(owner),
      jobs: listJobs(20, owner),
      usage: usageSnapshot(),
      outputs,
      references,
      checkedAt: new Date(at).toISOString(),
    };
    statusCache = { at, key: cacheKey, value };
    return value;
  }

  function listOutputs(limit = 5, characterId = '') {
    const owner = String(characterId ?? '').trim();
    const out = [];
    const seen = new Set();
    for (const item of [...jobs.items].sort((a, b) => Number(b.startedAt) - Number(a.startedAt))) {
      if (owner && String(item.characterId || '') !== owner) continue;
      for (const file of Array.isArray(item.files) ? item.files : []) {
        if (seen.has(file)) continue;
        seen.add(file);
        try {
          const stat = fs.statSync(file);
          out.push({ path: file, name: path.basename(file), bytes: stat.size, at: new Date(Number(item.startedAt) || now()).toISOString(), model: item.model || '' });
        } catch {}
        if (out.length >= Math.max(1, Math.min(50, Number(limit) || 5))) return out;
      }
    }
    return out;
  }

  function usageSnapshot() {
    const date = today();
    if (usage.date !== date) return emptyUsage(date);
    const copyBuckets = (source) => Object.fromEntries(
      Object.entries(source || {}).map(([key, value]) => [key, { ...value }]),
    );
    return {
      version: 2,
      date: usage.date,
      total: { ...usage.total },
      byMedia: copyBuckets(usage.byMedia),
      byKind: copyBuckets(usage.byKind),
    };
  }

  async function generate({
    kind = 'image', prompt = '', model = '', mode = '', images = [], mask = null,
    negative = '', style = '', size = '', count = 1, seed = 0, scale = 2, seconds = undefined,
    instrumental = null, lyrics = '', duration = 60, bpm = 120, language = 'zh',
    keyscale = '', gender = '', precision = 'fast',
    params = {}, outpaint = null, angle = null, autoUpscale = null, commandId = '', engine = '',
    characterId = '', characterName = '',
  } = {}) {
    const rawKind = String(kind ?? '').trim();
    const normalizedKind = normalizePaintKind(rawKind);
    if (rawKind && !normalizedKind) {
      throw paintError('PAINT_KIND_UNKNOWN', `没有这种画画类型：${rawKind}`, '可用：文生图/改图/重绘/扩图/移除/角度/放大/视频/音乐');
    }
    const k = normalizedKind || 'image';
    const mediaType = paintMediaTypeOf(k);
    if (!['image', 'video', 'music'].includes(mediaType)) {
      throw paintError('PAINT_KIND_UNKNOWN', `未知媒体类型：${k}`, '可用：文生图/改图/重绘/扩图/移除/角度/放大/视频/音乐');
    }
    const config = publicConfig();
    const text = String(prompt ?? '').trim();
    if (k === 'music') {
      if (!config.musicEnabled) {
        throw paintError('PAINT_MUSIC_DISABLED', '音乐功能关着', '到画画页设置里打开「音乐」，或让主人在画面前确认');
      }
      const instrumentalFlag = typeof instrumental === 'boolean' ? instrumental : config.musicDefaultInstrumental !== false;
      const lyricsCheck = validateMusicLyrics(lyrics, { instrumental: instrumentalFlag });
      if (!lyricsCheck.ok) throw paintError(lyricsCheck.code, lyricsCheck.error, lyricsCheck.hint);
      const tags = text || String(style ?? '').trim() || (instrumentalFlag ? MUSIC_DEFAULT_TAGS : '');
      if (!tags) throw paintError('PAINT_MUSIC_TAGS', '音乐需要风格/标签', '例如：温柔女声、钢琴、夜空；纯音乐也要写风格');
      const musicCap = Math.max(30, Math.min(300, Number(config.musicMaxSeconds) || 120));
      return enqueue({
        kind: 'music', prompt: tags.slice(0, 2000), lyrics: lyricsCheck.lyrics,
        instrumental: instrumentalFlag, duration: Math.min(normalizeMusicDuration(duration), musicCap),
        bpm: Math.min(300, Math.max(10, Math.round(Number(bpm) || 120))),
        language: String(language || 'zh'), keyscale: String(keyscale || ''),
        gender: String(gender || ''), precision: String(precision || 'fast'),
        seed, commandId,
        characterId: String(characterId || '').slice(0, 80),
        characterName: String(characterName || '').slice(0, 80),
      });
    }
    if (k === 'video') {
      if (!config.videoEnabled) {
        throw paintError('PAINT_VIDEO_DISABLED', '视频功能关着', '到画画页设置里打开「视频」，或让主人在画面前确认');
      }
      if (!text && !(Array.isArray(images) && images.length)) {
        throw paintError('PAINT_PROMPT', '视频需要提示词或一张首帧图', '给一句画面描述，或先选一张图做图生视频');
      }
    } else if (k !== 'upscale' && k !== 'angle' && !text) {
      throw paintError('PAINT_PROMPT', '画画需要提示词', '写清楚要画什么；改图要说明改哪里');
    }
    const styled = applyPaintStyle(style, { prompt: text, negative: String(negative ?? '') });
    if (!styled.ok) throw paintError(styled.code, styled.error, styled.hint);
    const autoUpscaleFlag = typeof autoUpscale === 'boolean' ? autoUpscale : config.autoUpscaleDefault === true;
    // P80-S3：视频引擎（auto/comfyui/tela）。非视频任务传了非 auto 的引擎 → 明确拒绝，不静默忽略。
    let videoEngine = '';
    if (k === 'video') {
      const rawEngine = String(engine ?? '').trim();
      if (rawEngine) {
        videoEngine = normalizeVideoEngine(rawEngine);
        if (!videoEngine) throw paintError('PAINT_ENGINE_INVALID', `没有这种视频引擎：${rawEngine.slice(0, 24)}`, '可用：auto / comfyui / tela');
      }
    } else if (engine !== undefined && engine !== null && String(engine).trim() && normalizeVideoEngine(String(engine).trim()) !== 'auto') {
      throw paintError('PAINT_ENGINE_NOT_VIDEO', '只有视频任务能选视频引擎', '图片/音乐不要传 engine，或传 auto');
    }
    const secondsGiven = seconds !== undefined && seconds !== null && String(seconds).trim() !== '';
    const videoSeconds = secondsGiven ? Math.min(8, Math.max(1, Math.round(Number(seconds) || 3))) : 0;
    return enqueue({
      kind: k, prompt: styled.prompt.slice(0, 4000), negative: styled.negative.slice(0, 2000),
      style: styled.style, model, mode, images, mask,
      size, count, seed, scale: Number(scale) === 4 ? 4 : 2,
      seconds: videoSeconds,
      engine: videoEngine,
      params, outpaint, angle, autoUpscale: autoUpscaleFlag, commandId,
      characterId: String(characterId || '').slice(0, 80),
      characterName: String(characterName || '').slice(0, 80),
    });
  }

  async function startService() {
    return ensureService(publicConfig(), { force: true });
  }

  function dispose() {
    disposed = true;
    for (const item of queue.splice(0)) {
      clearTimeout(item.waitTimer);
      markJob(item.id, { status: 'cancelled', code: 'PAINT_DISPOSED', error: '画画服务已停止', cancelledAt: now() });
      try { item.reject(paintError('PAINT_DISPOSED', '画画服务已停止')); } catch {}
    }
    if (running) {
      // Tela 是自有子进程：服务停止时结束这棵进程树，别留孤儿。
      try { running.abort?.abort(); } catch {}
      try { running.reject?.(paintError('PAINT_DISPOSED', '画画服务已停止')); } catch {}
      running = null;
    }
  }

  return {
    generate, status, ensureService, startService, publicConfig, queue: queueSnapshot,
    usage: usageSnapshot, listOutputs, listJobs, jobs: listJobs, cancel, abandon, dispose,
    _gateway: gatewayImpl,
    _formatDuration: formatPaintDuration,
    _paintDir: paths.dir,
  };
}
