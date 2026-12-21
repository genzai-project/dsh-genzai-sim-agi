/**
 * @file lib/video-service.js
 * @role P53-R5「视频」页宿主服务：状态聚合（ffmpeg/python/venv/模型/边车/数据根/磁盘/显存/用量/体检）、
 *       测试动作（ASR / 音乐标签 / CLAP）、边车启停、设置保存（stamps/409）。
 * @exports createVideoService
 * @note 只读状态：不迁移数据、不改用户文件；测试动作只在用户点按钮时跑。
 *       边车 token 由 lib/video-sidecar.js 内部读取，本服务只暴露 tokenConfigured。
 *       状态缓存 10s；`--check` 体检缓存 60s 且首屏不阻塞（返回 pending，后台跑完下一次轮询可见）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile as execFileCallback } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_VIDEO,
  normalizeVideoSettings,
  mergeVideoSettings,
  readVideoConfig,
  publicVideoConfig,
  videoEnv,
} from './video-config.js';
import { listModels, videoRoot, pythonHome, formatBytes } from '../tools/lib/video/models.mjs';
import { videoPaths } from '../tools/lib/video/store.mjs';
import { qwenLanguage } from '../tools/lib/video/asr-qwen.mjs';
import { cloudUsageSnapshot } from '../tools/lib/video/asr-cloud.mjs';
import {
  fingerprint, lookupAcoustId, acoustidKeyStatus, writeAcoustIdKey,
} from '../tools/lib/video/identify.mjs';
import { readMusicNotes } from '../tools/lib/video/music-notes.mjs';
import { understandMusic } from '../tools/lib/video/music-understand.mjs';
import {
  buildQaEvidence, formatQaEvidence, qaEvidenceKey, qaAnswersFile,
  readQaAnswerCache, writeQaAnswerCache, extractQaCitations, sanitizeQaAnswer,
  normalizeQaSource, VIDEO_QA_SYSTEM,
} from '../tools/lib/video/qa.mjs';
import {
  searchLibrary, scanLocal as scanVideoLibrary, addFromWatch as addWatchToLibrary,
  tagLibraryItem, collectLibraryItem, createLibraryCollection, removeLibraryItem,
  libraryStats as readLibraryStats,
} from '../tools/lib/video/library.mjs';
import {
  createClips as createVideoClips, listClips as listVideoClips, removeClip as removeVideoClip,
} from '../tools/lib/video/clips.mjs';
import { DEFAULT_LOCAL_TEXT, isLoopbackUrl } from './local-text.js';
import { createVideoSidecar } from './video-sidecar.js';

const STATUS_CACHE_MS = 10_000;
const INSTALL_CACHE_MS = 60_000;
const FFMPEG_CACHE_MS = 5 * 60_000;
const GPU_CACHE_MS = 5_000;
const SIDECAR_HEALTH_TIMEOUT_MS = 2500;
const ASR_TIMEOUT_MS = 150_000;
const MUSIC_TIMEOUT_MS = 60_000;
const USAGE_FILE = 'video-usage.json';
// 安装/体检脚本在插件自己的 scripts/（不是仓库根 scripts/）。
const INSTALL_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'install-video-env.mjs');

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function errorWith(code, message, hint = '', extra = {}) {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  Object.assign(error, extra);
  return error;
}

function parseJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch {}
  }
  return null;
}

function dirStats(dir, depth = 0) {
  const out = { files: 0, bytes: 0, dirs: 0 };
  if (depth > 6) return out;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue; // 不跟链接（与媒体守门一致）
    if (entry.isDirectory()) {
      out.dirs += 1;
      const sub = dirStats(full, depth + 1);
      out.files += sub.files;
      out.bytes += sub.bytes;
    } else if (entry.isFile()) {
      out.files += 1;
      try { out.bytes += fs.statSync(full).size; } catch {}
    }
  }
  return out;
}

function bytesLabel(bytes) {
  return formatBytes(Number(bytes) || 0);
}

 /**
  * @param {object} deps
  * @param {string} deps.stateDir
  * @param {string} deps.QQBOT_ROOT
  * @param {Function} deps.readUnified
  * @param {Function} deps.saveUnified
  * @param {Function} deps.fileStamp
  * @param {Function} deps.isStale
  * @param {Function} [deps.pluginLog]
  * @param {Function} [deps.execFile] node:child_process.execFile（测试可注入）
  * @param {Function} [deps.fetchImpl]
  * @param {object} [deps.sidecar] 测试可注入 {localStatus,health,post,start,stop}
  * @param {object} [deps.modelsApi] 测试可注入 {listModels,videoRoot,pythonHome,formatBytes}
  * @param {object} [deps.identifyApi] 测试可注入 {fingerprint,lookupAcoustId,acoustidKeyStatus,writeAcoustIdKey}
  * @param {object} [deps.qaApi] 测试可注入问答证据/答案缓存（P54-R4）
  * @param {object} [deps.libraryApi] 测试可注入片库实现（P54-R5）
 * @param {object} [deps.clipApi] 测试可注入高光片段实现（P54-R7）
  * @param {object} [deps.modelComplete] 共用一次性模型调用（createModelComplete）；R10 听歌理解用
  * @param {object} [deps.gpuLease] lib/gpu-lease.js 的共享实例（状态/手动释放）；不传则只读配置
  * @param {string} [deps.samplesDir] 默认 <项目>/../_work/P53/samples
  * @param {Function} [deps.now]
  */
export function createVideoService({
  stateDir,
  QQBOT_ROOT,
  unifiedFile = '',
  readUnified,
  saveUnified,
  fileStamp,
  isStale,
  pluginLog = () => {},
  execFile = execFileCallback,
  fetchImpl = globalThis.fetch,
  sidecar = null,
  modelsApi = null,
  identifyApi = null,
  qaApi = null,
  libraryApi = null,
  clipApi = null,
  modelComplete = null,
  gpuLease = null,
  samplesDir = '',
  now = Date.now,
} = {}) {
  if (!stateDir) throw new Error('createVideoService: 缺少 stateDir');
  if (typeof readUnified !== 'function') throw new Error('createVideoService: 缺少 readUnified');
  if (typeof saveUnified !== 'function') throw new Error('createVideoService: 缺少 saveUnified');
  if (typeof fetchImpl !== 'function') throw new Error('createVideoService: fetch 不可用');
  if (typeof execFile !== 'function') throw new Error('createVideoService: 缺少 execFile');

  const api = { listModels, videoRoot, pythonHome, formatBytes, ...(modelsApi || {}) };
  // R9：识曲三件套（测试可注入，不联网也能测宿主接线）。
  const identify = {
    fingerprint, lookupAcoustId, acoustidKeyStatus, writeAcoustIdKey,
    ...(identifyApi || {}),
  };
  // P54-R4：问答证据/答案缓存（测试可注入；不联网也能验「无材料不编」）。
  const qa = {
    buildQaEvidence, formatQaEvidence, qaEvidenceKey, qaAnswersFile,
    readQaAnswerCache, writeQaAnswerCache, extractQaCitations, sanitizeQaAnswer,
    normalizeQaSource, VIDEO_QA_SYSTEM,
    ...(qaApi || {}),
  };
  // P54-R5：本地片库/合集/搜索（测试可注入；所有写操作走 library.mjs 的锁 + 原子写）。
  const library = {
    searchLibrary, scanVideoLibrary, addWatchToLibrary, tagLibraryItem,
    collectLibraryItem, createLibraryCollection, removeLibraryItem, libraryStats: readLibraryStats,
    ...(libraryApi || {}),
  };
  // P54-R7：高光片段薄封装（页面只拿相对媒体路径，不把绝对路径回给前端）。
  const clipsApi = {
    createClips: createVideoClips, listClips: listVideoClips, removeClip: removeVideoClip,
    ...(clipApi || {}),
  };
  const sidecarApi = sidecar || createVideoSidecar({ QQBOT_ROOT, execFile, fetchImpl, pluginLog });
  const unifiedConfigFile = String(unifiedFile || path.join(String(QQBOT_ROOT || ''), 'data', 'state', 'config.json'));
  const usagePath = path.join(stateDir, USAGE_FILE);
  const samplesRoot = samplesDir || path.join(String(QQBOT_ROOT || ''), '..', '_work', 'P53', 'samples');

  let statusCache = { at: 0, value: null };
  let ffmpegCache = { at: 0, value: null };
  let gpuCache = { at: 0, value: null };
  let ollamaCache = { at: 0, value: null };
  const installCache = { at: 0, value: null, promise: null };
  let usage = loadUsage();

  // ── 配置 ────────────────────────────────────────────────────────────────
  function acoustidStatus() {
    try {
      return identify.acoustidKeyStatus({ root: api.videoRoot() });
    } catch (error) {
      return { configured: false, source: '', invalid: false, error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  function resolveConfig() {
    let unified = {};
    try { unified = readUnified()?.config ?? {}; } catch {}
    const resolved = readVideoConfig(unified);
    const acoustid = acoustidStatus();
    return {
      config: resolved.config,
      valid: resolved.valid,
      warnings: resolved.warnings,
      acoustid,
      publicConfig: publicVideoConfig(resolved.config, { acoustidConfigured: acoustid.configured === true }),
    };
  }

  function currentStamps() {
    return { unified: typeof fileStamp === 'function' ? fileStamp(unifiedConfigFile) : null };
  }

  // 查询时临时把 preferNew=false 映射成 GENZAI_VIDEO_LEGACY=1（映射只来自 video-config.videoEnv），
  // 然后走 R4 同一套 videoRootMode()。
  function withVideoRootEnv(config, fn) {
    const key = 'GENZAI_VIDEO_LEGACY';
    const had = Object.prototype.hasOwnProperty.call(process.env, key);
    const prev = process.env[key];
    const wanted = videoEnv(process.env, config)[key];
    if (wanted === undefined) {
      if (had) delete process.env[key];
    } else {
      process.env[key] = wanted;
    }
    try {
      return fn();
    } finally {
      if (had) process.env[key] = prev;
      else delete process.env[key];
    }
  }

  // ── 外部命令 ────────────────────────────────────────────────────────────
  function runCommand(file, args, { timeoutMs = 10_000, env = process.env } = {}) {
    return new Promise((resolve) => {
      execFile(file, args, {
        timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
        env: { ...env, ELECTRON_RUN_AS_NODE: '1', PYTHONIOENCODING: 'utf-8' },
      }, (error, stdout, stderr) => resolve({
        error,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      }));
    });
  }

  async function ffmpegInfo(force = false) {
    if (!force && ffmpegCache.value && now() - ffmpegCache.at < FFMPEG_CACHE_MS) return ffmpegCache.value;
    const candidates = [];
    for (const name of [process.env.GENZAI_FFMPEG, process.env.FFMPEG_PATH]) {
      if (name) candidates.push(name);
    }
    candidates.push(path.join('<本机路径>', 'tools', 'ffmpeg', 'bin', 'ffmpeg.exe'));
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, 'ffmpeg.exe'));
    }
    let file = '';
    for (const candidate of candidates) {
      try { if (fs.statSync(candidate).isFile()) { file = candidate; break; } } catch {}
    }
    let version = '';
    if (file) {
      const result = await runCommand(file, ['-version'], { timeoutMs: 5000 });
      const match = /ffmpeg version (\S+)/i.exec(result.stdout);
      version = match ? match[1] : '';
    }
    const value = {
      path: file,
      ok: Boolean(file),
      version,
      hint: file ? '' : '没找到 ffmpeg；设置环境变量 GENZAI_FFMPEG，或把 ffmpeg.exe 放进 PATH',
    };
    ffmpegCache = { at: now(), value };
    return value;
  }

  async function gpuInfo(force = false) {
    if (!force && gpuCache.value && now() - gpuCache.at < GPU_CACHE_MS) return gpuCache.value;
    const result = await runCommand('nvidia-smi',
      ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'], { timeoutMs: 5000 });
    let used = null;
    let total = null;
    if (!result.error) {
      const line = String(result.stdout || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean) || '';
      const [u, t] = line.split(',').map((value) => Number(String(value).trim()));
      if (Number.isFinite(u) && Number.isFinite(t)) { used = Math.round(u); total = Math.round(t); }
    }
    const value = {
      ok: used != null && total != null,
      used,
      total,
      usedLabel: used != null ? `${used} MB` : '—',
      totalLabel: total != null ? `${total} MB` : '—',
      error: used != null ? '' : '读不到 nvidia-smi（没有独显或驱动不可用）',
    };
    gpuCache = { at: now(), value };
    return value;
  }

  // P53-R11：Ollama 只读观测（视频页显存卡用）；不点「启动」、不加载/卸载模型。
  async function fetchJson(url, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(200, Number(timeoutMs) || 1500));
    try {
      const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function ollamaInfo(force = false) {
    if (!force && ollamaCache.value && now() - ollamaCache.at < GPU_CACHE_MS) return ollamaCache.value;
    let unified = {};
    try { unified = readUnified()?.config ?? {}; } catch {}
    const raw = String(unified?.localText?.baseUrl || DEFAULT_LOCAL_TEXT.baseUrl).replace(/\/+$/, '');
    const base = isLoopbackUrl(raw) ? raw : DEFAULT_LOCAL_TEXT.baseUrl;
    const version = await fetchJson(`${base}/api/version`, 1200).catch(() => null);
    if (!version) {
      const value = { running: false, baseUrl: base, loaded: [], error: 'Ollama 没在跑', hint: '文字页点「启动服务」；视频页只观测，不主动拉起' };
      ollamaCache = { at: now(), value };
      return value;
    }
    const ps = await fetchJson(`${base}/api/ps`, 1500).catch(() => null);
    const loaded = (Array.isArray(ps?.models) ? ps.models : []).map((item) => ({
      id: String(item?.name ?? item?.model ?? ''),
      sizeVram: Number(item?.size_vram) || 0,
      sizeLabel: api.formatBytes(Number(item?.size_vram) || 0),
      expiresAt: String(item?.expires_at ?? ''),
    })).filter((item) => item.id);
    const value = {
      running: true, baseUrl: base, loaded,
      version: String(version?.version ?? ''),
      error: ps ? '' : '读不到已加载模型',
      hint: ps ? '' : '/api/ps 失败；不影响画画/听歌',
    };
    ollamaCache = { at: now(), value };
    return value;
  }

  async function diskInfo(home) {
    try {
      const stat = fs.statfsSync ? fs.statfsSync(home || process.cwd()) : null;
      if (stat) {
        const freeBytes = Number(stat.bavail) * Number(stat.bsize);
        const totalBytes = Number(stat.blocks) * Number(stat.bsize);
        return { ok: true, freeBytes, totalBytes, freeLabel: bytesLabel(freeBytes), totalLabel: bytesLabel(totalBytes), error: '' };
      }
    } catch {}
    return { ok: false, freeBytes: 0, totalBytes: 0, freeLabel: '—', totalLabel: '—', error: '读不到磁盘空间' };
  }

  // ── 环境体检（--check --json，缓存 60s；首屏不阻塞）────────────────────
  function sanitizeInstall(data) {
    return {
      ok: data.ok === true,
      pending: false,
      checkedAt: new Date(now()).toISOString(),
      root: String(data.root || ''),
      pythonHome: String(data.pythonHome || ''),
      required: Array.isArray(data.required) ? data.required.map(String) : [],
      failed: Array.isArray(data.failed) ? data.failed.map(String) : [],
      items: (Array.isArray(data.items) ? data.items : []).map((item) => ({
        id: String(item.id || ''),
        ok: item.ok === true,
        optional: item.optional === true,
        path: String(item.path || ''),
        version: String(item.version || ''),
        packages: isPlainObject(item.packages)
          ? Object.fromEntries(Object.entries(item.packages).map(([name, value]) => [name, { ok: value?.ok === true, version: String(value?.version || '') }]))
          : null,
      })),
    };
  }

  async function runInstallCheck({ force = false } = {}) {
    if (!force && installCache.value && now() - installCache.at < INSTALL_CACHE_MS) return installCache.value;
    if (installCache.promise) return installCache.promise;
    installCache.promise = (async () => {
      let script = INSTALL_SCRIPT;
      try { if (!fs.existsSync(script)) throw new Error('missing'); } catch {
        script = path.join(String(QQBOT_ROOT || ''), 'plugins', 'dsh-genzai-sim-agi', 'scripts', 'install-video-env.mjs');
      }
      const result = await runCommand(process.execPath, [script, '--check', '--json'], { timeoutMs: 120_000 });
      const data = parseJson(result.stdout);
      const value = data
        ? sanitizeInstall(data)
        : {
          ok: false,
          pending: false,
          checkedAt: new Date(now()).toISOString(),
          root: '',
          pythonHome: '',
          required: [],
          failed: [],
          items: [],
          error: String(result.stderr || result.error?.message || '体检脚本没有返回 JSON').slice(0, 400),
          hint: '在宿主机终端运行 node scripts\\install-video-env.mjs --check --json 看完整输出',
        };
      installCache.value = value;
      installCache.at = now();
      return value;
    })();
    try {
      return await installCache.promise;
    } finally {
      installCache.promise = null;
    }
  }

  function installSnapshot() {
    const value = installCache.value;
    if (!value) {
      if (!installCache.promise) {
        void runInstallCheck().catch((error) => pluginLog(`[video] 环境体检失败：${String(error?.message || error).slice(0, 160)}`));
      }
      return { ok: null, pending: true, checkedAt: null, required: [], failed: [], items: [], error: '正在体检…' };
    }
    if (!installCache.promise && now() - installCache.at > INSTALL_CACHE_MS) {
      void runInstallCheck().catch(() => {});
    }
    return { ...value, pending: Boolean(installCache.promise) };
  }

  // ── 边车 ────────────────────────────────────────────────────────────────
  function localSidecarStatus() {
    try { return sidecarApi.localStatus() ?? {}; } catch { return {}; }
  }

  async function sidecarHealth(port, timeoutMs = SIDECAR_HEALTH_TIMEOUT_MS) {
    try {
      return await sidecarApi.health({ port, timeoutMs });
    } catch (error) {
      return { ok: false, status: 0, body: null, error: String(error?.message || error) };
    }
  }

  async function sidecarSnapshot(config) {
    const port = config.sidecar.port;
    const local = localSidecarStatus();
    const health = await sidecarHealth(port);
    const body = health.body ?? null;
    return {
      running: health.ok || local.alive === true,
      ok: health.ok === true,
      pid: body?.pid ?? local.pid ?? null,
      port,
      tokenConfigured: local.tokenConfigured === true,
      warming: body?.asr?.warming === true,
      ready: body?.asr?.ready === true,
      asr: body?.asr ?? null,
      music: body?.music ?? null,
      demucs: body?.demucs ?? null,
      uptimeSec: body?.uptimeSec ?? null,
      status: Number(health.status) || 0,
      error: health.ok ? '' : String(health.error || body?.error || (health.status ? `HTTP ${health.status}` : '边车没在跑')),
      hint: health.ok ? '' : '点「启动边车」；默认耳朵 SenseVoice 不依赖它（R7 接入）',
    };
  }

  // ── 数据根（R4 唯一路径入口）────────────────────────────────────────────
  function migrationSnapshot(home) {
    const marker = path.join(home, 'video', '.migration.json');
    try {
      const raw = JSON.parse(fs.readFileSync(marker, 'utf8'));
      const manifest = String(raw.manifest || '');
      let manifestAt = '';
      if (manifest) {
        try { manifestAt = new Date(fs.statSync(manifest).mtimeMs).toISOString(); } catch {}
      }
      return {
        present: true,
        at: String(raw.migratedAt || ''),
        copied: Number(raw.copied) || 0,
        skipped: Number(raw.skipped) || 0,
        conflicts: Number(raw.conflicts) || 0,
        manifestName: manifest ? path.basename(manifest) : '',
        manifestAt,
      };
    } catch {
      return { present: false, at: '', copied: 0, skipped: 0, conflicts: 0, manifestName: '', manifestAt: '' };
    }
  }

  function dataSnapshot(config) {
    const paths = withVideoRootEnv(config, () => videoPaths());
    const cache = dirStats(paths.shots);
    const legacyCache = dirStats(paths.legacyShots);
    const videos = dirStats(paths.videos);
    const legacyVideos = dirStats(paths.legacyVideos);
    return {
      mode: paths.mode,
      home: paths.home,
      root: paths.root,
      shots: paths.shots,
      legacyShots: paths.legacyShots,
      activeShots: paths.activeShots,
      videos: paths.videos,
      legacyVideos: paths.legacyVideos,
      activeVideos: paths.activeVideos,
      watchHistory: paths.watchHistory,
      legacyWatchHistory: paths.legacyWatchHistory,
      cache: {
        files: cache.files,
        bytes: cache.bytes,
        label: bytesLabel(cache.bytes),
        legacyFiles: legacyCache.files,
        legacyBytes: legacyCache.bytes,
        legacyLabel: bytesLabel(legacyCache.bytes),
        totalFiles: cache.files + legacyCache.files,
        totalBytes: cache.bytes + legacyCache.bytes,
        totalLabel: bytesLabel(cache.bytes + legacyCache.bytes),
      },
      videosDir: { files: videos.files, bytes: videos.bytes, label: bytesLabel(videos.bytes), legacyFiles: legacyVideos.files, legacyBytes: legacyVideos.bytes },
      migration: migrationSnapshot(paths.home),
    };
  }

  // ── 用量（无则 0）────────────────────────────────────────────────────────
  function emptyUsage() {
    return { date: today(), calls: 0, failures: 0, ms: 0, byAction: { asr: { calls: 0, failures: 0, ms: 0 }, music: { calls: 0, failures: 0, ms: 0 }, clap: { calls: 0, failures: 0, ms: 0 }, identify: { calls: 0, failures: 0, ms: 0 } } };
  }

  function loadUsage() {
    try {
      const raw = JSON.parse(fs.readFileSync(usagePath, 'utf8'));
      if (raw?.date === today() && isPlainObject(raw.byAction)) {
        return {
          date: raw.date,
          calls: Number(raw.calls) || 0,
          failures: Number(raw.failures) || 0,
          ms: Number(raw.ms) || 0,
          byAction: {
            asr: normalizeBucket(raw.byAction.asr),
            music: normalizeBucket(raw.byAction.music),
            clap: normalizeBucket(raw.byAction.clap),
            identify: normalizeBucket(raw.byAction.identify),
          },
        };
      }
    } catch {}
    return emptyUsage();
  }

  function normalizeBucket(value) {
    return {
      calls: Number(value?.calls) || 0,
      failures: Number(value?.failures) || 0,
      ms: Number(value?.ms) || 0,
    };
  }

  function usageSnapshot() {
    if (usage.date !== today()) usage = emptyUsage();
    return JSON.parse(JSON.stringify(usage));
  }

  function recordUsage(action, { ok, ms }) {
    const key = ['asr', 'music', 'clap', 'identify'].includes(action) ? action : 'asr';
    if (usage.date !== today()) usage = emptyUsage();
    usage.calls += 1;
    if (!ok) usage.failures += 1;
    usage.ms += Math.max(0, Number(ms) || 0);
    const bucket = usage.byAction[key] ?? { calls: 0, failures: 0, ms: 0 };
    bucket.calls += 1;
    if (!ok) bucket.failures += 1;
    bucket.ms += Math.max(0, Number(ms) || 0);
    usage.byAction[key] = bucket;
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      const tmp = `${usagePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(usage, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, usagePath);
    } catch {}
  }

  // ── 样片 ────────────────────────────────────────────────────────────────
  // R7：页面「测试」只跑 4s 固定样片（不拿 70s 样片误当预算）；没有就只报 health + hint。
  function firstSample() {
    try {
      const files = fs.readdirSync(samplesRoot).filter((name) => /\.wav$/i.test(name)).sort();
      const four = files.find((name) => /(^|[^0-9])4s([^0-9]|$)/i.test(name)) || files.find((name) => /4s/i.test(name));
      return four ? path.join(samplesRoot, four) : '';
    } catch {
      return '';
    }
  }

  // R9：指纹至少要几十秒才像样（4s 样片留着测 ASR）；识曲优先挑最长的 wav。
  function longestSample() {
    try {
      const wavs = fs.readdirSync(samplesRoot)
        .filter((name) => /\.wav$/i.test(name))
        .map((name) => {
          const file = path.join(samplesRoot, name);
          try { return { file, size: fs.statSync(file).size }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a, b) => b.size - a.size);
      return wavs[0]?.file || '';
    } catch {
      return '';
    }
  }

  /** 样片不在边车允许根里：先复制到 `<视频根>/tmp`，用完删。 */
  function stageSample(sample) {
    const root = api.videoRoot();
    const tmp = path.join(root, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const safe = path.basename(sample).replace(/[^\w.-]+/g, '_');
    const dest = path.join(tmp, `p53-test-${process.pid}-${now()}-${safe}`);
    if (!dest.startsWith(`${root}${path.sep}`)) throw errorWith('VIDEO_SAMPLE_PATH', '样片临时路径越界');
    fs.copyFileSync(sample, dest);
    return dest;
  }

  function cleanupStaged(file) {
    if (!file) return;
    try { fs.rmSync(file, { force: true }); } catch {}
  }

  // ── 状态 ────────────────────────────────────────────────────────────────
  async function buildStatus({ force = false } = {}) {
    const resolved = resolveConfig();
    const config = resolved.config;
    const modelsResult = api.listModels();
    const models = Array.isArray(modelsResult.models) ? modelsResult.models : [];
    const install = installSnapshot();
    const [ffmpeg, gpu, sidecarSnap, ollama, leaseStatus] = await Promise.all([
      ffmpegInfo(force),
      gpuInfo(force),
      sidecarSnapshot(config),
      ollamaInfo(force),
      gpuLease?.status
        ? gpuLease.status().catch((error) => ({
          ok: false, enabled: config.gpu.lease, holder: null, waiting: 0, waitTime: 0, lastOom: null,
          error: String(error?.message || error).slice(0, 200),
        }))
        : Promise.resolve({ ok: true, enabled: config.gpu.lease !== false, holder: null, waiting: 0, waitTime: 0, lastOom: null }),
    ]);
    const modelById = new Map(models.map((model) => [model.id, model]));
    const installItem = (id) => (install.items || []).find((item) => item.id === id) || null;
    const pythonItem = installItem('python');
    const venvItem = installItem('venv');
    const packagesItem = installItem('packages');
    const data = dataSnapshot(config);
    const disk = await diskInfo(data.home);
    const holder = leaseStatus?.holder || null;
    const gpuOut = {
      ...gpu,
      lease: {
        enabled: config.gpu.lease !== false && leaseStatus?.enabled !== false,
        available: Boolean(holder),
        holder: holder ? holder.kind : null,
        kind: holder?.kind || '',
        pid: Number(holder?.pid) || 0,
        sinceMs: Number(holder?.at) || 0,
        untilMs: Number(holder?.untilMs) || 0,
        ttlMs: Number(holder?.ttlMs) || 0,
        waitTime: Number(leaseStatus?.waitTime) || 0,
        waiting: Number(leaseStatus?.waiting) || 0,
        note: holder ? String(holder.note || '') : (gpuLease ? '' : '租约未接入宿主'),
        error: leaseStatus?.ok === false ? String(leaseStatus.error || '').slice(0, 200) : '',
      },
      ollama,
      lastOom: leaseStatus?.lastOom || null,
    };
    const value = {
      ok: true,
      checkedAt: new Date(now()).toISOString(),
      configValid: resolved.valid,
      warnings: resolved.warnings,
      config: resolved.publicConfig,
      stamps: currentStamps(),
      service: {
        ffmpeg,
        python: {
          path: pythonItem?.path || modelById.get('python')?.path || '',
          ok: pythonItem ? pythonItem.ok : modelById.get('python')?.ready === true,
          version: pythonItem?.version || '',
        },
        venv: {
          path: venvItem?.path || modelById.get('venv')?.path || '',
          ok: venvItem ? venvItem.ok : modelById.get('venv')?.ready === true,
          version: venvItem?.version || '',
        },
        sidecar: sidecarSnap,
        install,
        disk,
        paths: {
          videoRoot: String(modelsResult.root || api.videoRoot()),
          pythonHome: String(modelsResult.pythonHome || api.pythonHome()),
          modelsRoot: path.join(String(modelsResult.root || api.videoRoot()), 'models'),
          dataRoot: data.root,
          dataHome: data.home,
          ffmpeg: ffmpeg.path,
        },
      },
      models,
      data,
      music: {
        tags: config.music.tags,
        clap: config.music.clap,
        acoustid: config.music.acoustid,
        demucs: config.music.demucs,
        librosa: packagesItem?.packages?.librosa?.ok === true,
        clapPackage: modelById.get('clap-package')?.ready === true || modelById.get('clap-native')?.ready === true,
        clapCheckpoint: modelById.get('clap-ckpt')?.ready === true || modelById.get('clap-native')?.ready === true,
        demucsWeights: modelById.get('demucs-weights')?.ready === true,
        fpcalc: modelById.get('fpcalc')?.ready === true,
        sidecar: sidecarSnap.music ?? null,
        acoustidKey: resolved.acoustid,
        audioOut: 'fingerprint-only',
        // R10：最近 3 条“听懂了什么”（只读；笔记已脱敏，不含材料原文/路径）。
        notes: (() => { try { return readMusicNotes({ limit: 3 }); } catch { return []; } })(),
        understand: {
          available: (() => { try { return modelComplete?.available?.() === true; } catch { return false; } })(),
        },
      },
      gpu: gpuOut,
      // P54-R7：只读摘要（页面四卡用）。只读答案索引/片库元数据/clips 的 meta，
      // 不读关键帧、视频本体或对话全文；status 自身有 10s 缓存。
      qa: qaSummary(),
      library: librarySummary(),
      clips: clipsSummary(),
      usage: usageSnapshot(),
      cloudUsage: cloudUsageSnapshot(),
    };
    return value;
  }

  async function status({ force = false } = {}) {
    if (!force && statusCache.value && now() - statusCache.at < STATUS_CACHE_MS) return statusCache.value;
    const value = await buildStatus({ force });
    statusCache = { at: now(), value };
    return value;
  }

  /**
   * P54-R8：音乐页只读复用（显存租约/Ollama/模型/边车/安装/路径 + music 摘要）。
   * 同一个 status 缓存；不另跑一套探测，也不复制算法。
   */
  async function sharedStatus({ force = false } = {}) {
    const full = await status({ force });
    const service = full?.service ?? {};
    return {
      ok: full?.ok === true,
      checkedAt: full?.checkedAt,
      config: full?.config ?? {},
      stamps: full?.stamps ?? {},
      gpu: full?.gpu ?? {},
      models: Array.isArray(full?.models) ? full.models : [],
      install: service.install ?? {},
      sidecar: service.sidecar ?? {},
      paths: service.paths ?? {},
      disk: service.disk ?? {},
      music: full?.music ?? {},
    };
  }

  // ── 测试动作 ────────────────────────────────────────────────────────────
  async function testAsr() {
    const { config } = resolveConfig();
    const port = config.sidecar.port;
    const health = await sidecarHealth(port, 3000);
    if (!health.ok) {
      return {
        ok: false, code: 'ASR_SIDECAR_DOWN', error: '边车没在跑，Qwen 没地方跑',
        hint: '先点「启动边车」；默认自动听走 SenseVoice，不依赖边车（页面「测试」测的是 Qwen 边车）',
      };
    }
    const asr = health.body?.asr ?? {};
    const sample = firstSample();
    if (!sample) {
      return {
        ok: true, ready: asr.ready === true, warming: asr.warming === true,
        provider: 'local-qwen', model: String(asr.model || 'Qwen3-ASR-0.6B'), ms: 0,
        hint: '边车健康；把 4s 定长样片（文件名带 4s）放进 _work/P53/samples/ 后点「测试」会真的转写一次；要测 SenseVoice 用 `video listen`',
      };
    }
    const started = now();
    let staged = '';
    try {
      staged = stageSample(sample);
      const result = await sidecarApi.post('/asr', {
        wav_path: staged,
        language: qwenLanguage(config.asr.language),
        wait_ms: 120_000,
      }, { port, timeoutMs: ASR_TIMEOUT_MS });
      const ms = now() - started;
      if (!result.ok) {
        recordUsage('asr', { ok: false, ms });
        return {
          ok: false,
          code: String(result.code || 'ASR_FAILED'),
          error: String(result.error || '边车转写失败').slice(0, 400),
          hint: result.code === 'SIDECAR_TIMEOUT'
            ? 'Qwen 首次预热约 13 秒；等边车就绪后再测'
            : '看 <本机路径> 最后几行',
          ms,
        };
      }
      recordUsage('asr', { ok: true, ms });
      const text = String(result.text ?? '');
      return {
        ok: true,
        provider: 'local-qwen',
        model: String(asr.model || 'Qwen3-ASR-0.6B'),
        ms,
        lang: String(result.lang || ''),
        chars: text.length,
        text: text.slice(0, 200),
        sample: path.basename(sample),
        hint: '',
      };
    } catch (error) {
      recordUsage('asr', { ok: false, ms: now() - started });
      return {
        ok: false, code: String(error?.code || 'ASR_TEST_FAILED'),
        error: String(error?.message || error).slice(0, 400),
        hint: '样片要放在 _work/P53/samples/；视频根 tmp 要可写',
      };
    } finally {
      cleanupStaged(staged);
    }
  }

  async function testMusic() {
    const { config } = resolveConfig();
    const port = config.sidecar.port;
    const health = await sidecarHealth(port, 3000);
    if (!health.ok) {
      return {
        ok: false, code: 'MUSIC_SIDECAR_DOWN', error: '边车没在跑，音乐标签没地方跑',
        hint: '先点「启动边车」；librosa 在视频 venv 里',
      };
    }
    const sample = firstSample();
    if (!sample) {
      return {
        ok: false, code: 'MUSIC_NO_SAMPLE', error: '没有可测的样片',
        hint: '把一段 30–90 秒的 wav 放进 _work/P53/samples/ 再测',
      };
    }
    const started = now();
    let staged = '';
    try {
      staged = stageSample(sample);
      const result = await sidecarApi.post('/music/tags', { wav_path: staged }, { port, timeoutMs: MUSIC_TIMEOUT_MS });
      const ms = now() - started;
      if (!result.ok) {
        recordUsage('music', { ok: false, ms });
        return {
          ok: false, code: String(result.code || 'MUSIC_FAILED'),
          error: String(result.error || '音乐标签失败').slice(0, 400),
          hint: result.code === 'MUSIC_UNAVAILABLE' ? '视频 venv 里缺 librosa：运行 install-video-env.mjs --only music' : '看边车日志',
          ms,
        };
      }
      recordUsage('music', { ok: true, ms });
      return {
        ok: true, ms,
        bpm: result.bpm ?? null,
        key: result.key ?? '',
        loudness: result.loudness ?? null,
        voice: result.voice ?? null,
        duration: result.duration ?? null,
        sample: path.basename(sample),
        hint: '',
      };
    } catch (error) {
      recordUsage('music', { ok: false, ms: now() - started });
      return {
        ok: false, code: String(error?.code || 'MUSIC_TEST_FAILED'),
        error: String(error?.message || error).slice(0, 400),
        hint: '样片要放在 _work/P53/samples/；视频根 tmp 要可写',
      };
    } finally {
      cleanupStaged(staged);
    }
  }

  async function testClap() {
    const { config } = resolveConfig();
    const port = config.sidecar.port;
    const health = await sidecarHealth(port, 3000);
    if (!health.ok) {
      return { ok: false, code: 'CLAP_SIDECAR_DOWN', error: '边车没在跑', hint: '先点「启动边车」' };
    }
    const sample = firstSample();
    if (!sample) {
      return { ok: false, code: 'CLAP_NO_SAMPLE', error: '没有可测的样片', hint: '把一段 30–90 秒的 wav 放进 _work/P53/samples/ 再测' };
    }
    const started = now();
    let staged = '';
    try {
      staged = stageSample(sample);
      const result = await sidecarApi.post('/music/clap', { wav_path: staged }, { port, timeoutMs: MUSIC_TIMEOUT_MS });
      const ms = now() - started;
      if (!result.ok) {
        const code = String(result.code || 'CLAP_FAILED');
        recordUsage('clap', { ok: false, ms });
        if (code === 'CLAP_CKPT_MISSING') {
          return {
            ok: false, code,
            error: 'CLAP 权重还没下载（1.86GB，按需）',
            hint: '可选；需要时运行 node scripts/install-video-env.mjs --only music --with-clap-model',
            ms,
          };
        }
        if (code === 'CLAP_UNAVAILABLE') {
          return { ok: false, code, error: String(result.error || 'laion-clap 未安装'), hint: '可选；不影响听歌/标签', ms };
        }
        return { ok: false, code, error: String(result.error || 'CLAP 失败').slice(0, 400), hint: '看边车日志', ms };
      }
      recordUsage('clap', { ok: true, ms });
      return {
        ok: true, ms,
        labels: Array.isArray(result.labels) ? result.labels.slice(0, 24) : [],
        sample: path.basename(sample),
        hint: '',
      };
    } catch (error) {
      recordUsage('clap', { ok: false, ms: now() - started });
      return { ok: false, code: String(error?.code || 'CLAP_TEST_FAILED'), error: String(error?.message || error).slice(0, 400), hint: '样片要放在 _work/P53/samples/' };
    } finally {
      cleanupStaged(staged);
    }
  }

  // R9：识曲测试——真跑 fpcalc（不出网）；有 key 才查 AcoustID（key 只在内存里用，不返回）。
  async function testIdentify() {
    const sample = longestSample();
    if (!sample) {
      return {
        ok: false, code: 'IDENTIFY_NO_SAMPLE', error: '没有可测的样片',
        hint: '把一段 30–90 秒的 wav 放进 _work/P53/samples/ 再测（指纹需要几十秒音频）',
      };
    }
    const started = now();
    try {
      const fp = identify.fingerprint(sample);
      if (!fp?.ok) {
        recordUsage('identify', { ok: false, ms: now() - started });
        return {
          ok: false, code: String(fp?.code || 'FPCALC_FAILED'),
          error: String(fp?.error || '指纹生成失败').slice(0, 400),
          hint: String(fp?.hint || '确认 fpcalc 在 <本机路径>；运行 install-video-env.mjs --check'),
          sample: path.basename(sample),
        };
      }
      const acoustid = acoustidStatus();
      if (!acoustid.configured) {
        recordUsage('identify', { ok: false, ms: now() - started });
        return {
          ok: false,
          code: 'ACOUSTID_KEY_MISSING',
          configured: false,
          error: acoustid.invalid ? 'AcoustID key 形状不对（按未配置处理）' : 'AcoustID 未配置 key',
          hint: '到 acoustid.org 免费注册应用（1 分钟），在右栏「AcoustID key」填好；不影响标签/听歌',
          duration: Number(fp.duration) || 0,
          fingerprintChars: fp.chars,
          sample: path.basename(sample),
          ms: Math.max(0, now() - started),
        };
      }
      const lookup = await identify.lookupAcoustId({
        fingerprint: fp.fingerprint, duration: fp.duration, root: api.videoRoot(),
      });
      const ms = Math.max(0, now() - started);
      if (!lookup?.ok) {
        recordUsage('identify', { ok: false, ms });
        return {
          ok: false,
          code: String(lookup?.code || 'ACOUSTID_FAILED'),
          error: String(lookup?.error || '识曲失败').slice(0, 400),
          hint: String(lookup?.hint || '').slice(0, 400),
          configured: true,
          duration: Number(fp.duration) || 0,
          fingerprintChars: fp.chars,
          sample: path.basename(sample),
          ms,
        };
      }
      recordUsage('identify', { ok: true, ms });
      return {
        ok: true,
        configured: true,
        matches: Array.isArray(lookup.matches) ? lookup.matches.slice(0, 3) : [],
        duration: Number(fp.duration) || 0,
        fingerprintChars: fp.chars,
        sample: path.basename(sample),
        ms,
        hint: '',
      };
    } catch (error) {
      recordUsage('identify', { ok: false, ms: now() - started });
      return {
        ok: false, code: String(error?.code || 'IDENTIFY_TEST_FAILED'),
        error: String(error?.message || error).slice(0, 400),
        hint: '样片要放在 _work/P53/samples/；fpcalc 要能跑',
      };
    }
  }

  // R9：key 只写 `<视频根>/server/acoustid.key`；页面只回「已配置」，值不进日志/响应。
  function saveAcoustidKey(key) {
    const result = identify.writeAcoustIdKey(String(key ?? ''), { root: api.videoRoot() });
    if (!result?.ok) {
      return {
        ok: false,
        code: String(result?.code || 'ACOUSTID_KEY_INVALID'),
        error: String(result?.error || 'key 保存失败').slice(0, 300),
        hint: String(result?.hint || '到 acoustid.org 免费注册应用后复制 Application key').slice(0, 300),
      };
    }
    statusCache = { at: 0, value: null };
    return { ok: true, configured: true, hint: '已保存 AcoustID key；页面只显示「已配置/未配置」，值不回显' };
  }

  // R10：材料 → modelComplete → ≤500 字笔记；失败带 code，不写日志/返回材料全文。
  async function understand({ materials = '', sourceId = '', title = '' } = {}) {
    const text = String(materials ?? '');
    if (!text.trim()) {
      return {
        ok: false, code: 'UNDERSTAND_NO_MATERIALS', error: '没有材料',
        hint: '先用 video_cli music --materials 拿材料，再调 understand',
      };
    }
    if (text.length > 8000) {
      return {
        ok: false, code: 'UNDERSTAND_TOO_LONG', error: `材料 ${text.length} 字，超过 8000`,
        hint: '按歌词/简介裁剪后再理解；宿主不把整段材料塞给模型',
      };
    }
    const result = await understandMusic({
      materials: text,
      sourceId: String(sourceId ?? '').slice(0, 80),
      title: String(title ?? '').slice(0, 120),
      modelComplete,
      now,
    });
    statusCache = { at: 0, value: null };
    if (!result?.ok) {
      return {
        ok: false,
        code: String(result?.code || 'UNDERSTAND_FAILED'),
        error: String(result?.error || '理解失败').slice(0, 400),
        hint: String(result?.hint || '').slice(0, 400),
      };
    }
    return {
      ok: true,
      note: String(result.note || ''),
      chars: Number(result.chars) || 0,
      ms: Number(result.ms) || 0,
      duplicate: result.duplicate === true,
      model: String(result.model || ''),
      hint: '',
    };
  }

  // P54-R4：页面「试问」—— buildQaEvidence 取证据，注入的 modelComplete 生成答案。
  // 只依据材料、带 [mm:ss]、材料没有就说没有；答案缓存 7 天，--no-cache 透传。
  async function ask({ source = '', question = '', from = '', to = '', frames = 2, kind = '', noCache = false } = {}) {
    const sourceText = String(source ?? '').trim();
    const questionText = String(question ?? '').trim();
    if (!sourceText) {
      return { ok: false, code: 'VIDEO_QA_SOURCE', error: '缺少片源', hint: '给 BV 号，或本地文件名（kind=local）' };
    }
    if (sourceText.length > 200) {
      return { ok: false, code: 'VIDEO_QA_SOURCE', error: `片源 ${sourceText.length} 字，超过 200`, hint: '只给 BV 号或一个本地文件名' };
    }
    if (!questionText) {
      return { ok: false, code: 'VIDEO_QA_QUESTION', error: '缺少问题', hint: '写成「第3分钟为什么好笑」这种具体问题' };
    }
    if (questionText.length > 500) {
      return { ok: false, code: 'VIDEO_QA_QUESTION', error: `问题 ${questionText.length} 字，超过 500`, hint: '缩到 500 字以内再问' };
    }
    const started = now();
    const evidence = await qa.buildQaEvidence({
      source: sourceText,
      question: questionText,
      from,
      to,
      frames,
      noCache: noCache === true,
      deps: kind ? { kind } : {},
    });
    if (!evidence?.ok) {
      return {
        ok: false,
        code: String(evidence?.code || 'VIDEO_QA_EVIDENCE'),
        error: String(evidence?.error || '取证据失败').slice(0, 400),
        hint: String(evidence?.hint || '先 video watch 看一遍；或换有字幕/分镜的片').slice(0, 400),
      };
    }
    const materialCount = (evidence.lines?.length || 0) + (evidence.scenes?.length || 0)
      + (evidence.notes?.length || 0) + (evidence.frames?.length || 0);
    if (!materialCount) {
      return {
        ok: false,
        code: 'QA_NO_MATERIALS',
        error: '材料里没有可回答的内容（只有标题/时长）',
        hint: '先 video watch 看一遍，留下分镜/字幕/音乐笔记再来问；没有材料的画面不能猜',
      };
    }
    const complete = modelComplete?.complete;
    if (typeof complete !== 'function') {
      return {
        ok: false,
        code: 'VIDEO_QA_MODEL',
        error: '模型服务不可用',
        hint: '到「文字」页确认本地/云端模型；证据已生成，不丢',
      };
    }
    const normalizedSource = typeof qa.normalizeQaSource === 'function'
      ? (qa.normalizeQaSource(sourceText, { kind }) || sourceText)
      : sourceText;
    const key = qa.qaEvidenceKey({
      source: normalizedSource, question: questionText, from, to, frames,
    });
    const cacheFile = qa.qaAnswersFile();
    if (noCache !== true) {
      const cached = qa.readQaAnswerCache({ key, file: cacheFile });
      if (cached?.answer) {
        return {
          ok: true,
          answer: String(cached.answer),
          citations: Array.isArray(cached.citations) ? cached.citations : qa.extractQaCitations(cached.answer),
          usedFrames: 0,
          frames: Number(cached.frames) || evidence.frames?.length || 0,
          model: String(cached.model || ''),
          ms: Math.max(0, now() - started),
          cached: true,
          question: questionText,
          source: normalizedSource,
          hint: '',
        };
      }
    }
    let raw = '';
    try {
      raw = await complete({
        system: qa.VIDEO_QA_SYSTEM,
        user: qa.formatQaEvidence(evidence),
        maxTokens: 800,
        temperature: 0.2,
        task: 'videoQa',
      });
    } catch (error) {
      const code = String(error?.code || 'VIDEO_QA_FAILED');
      if (code === 'MODEL_BUDGET') {
        return {
          ok: false,
          code: 'VIDEO_QA_BUDGET',
          error: String(error?.message || '今日模型额度已到上限').slice(0, 300),
          hint: String(error?.hint || '到「用量与额度」调高额度，或等明天再试').slice(0, 300),
        };
      }
      if (code === 'MODEL_UNAVAILABLE' || code === 'MODEL_NO_MODEL') {
        return {
          ok: false,
          code: 'VIDEO_QA_MODEL',
          error: String(error?.message || '模型服务不可用').slice(0, 300),
          hint: '到「文字」页确认本地/云端模型；证据已生成，不丢',
        };
      }
      return {
        ok: false,
        code: code === 'MODEL_EMPTY' ? 'VIDEO_QA_EMPTY' : 'VIDEO_QA_FAILED',
        error: String(error?.message || '视频问答失败').slice(0, 300),
        hint: '重试一次，或换本地/云端模型；证据已生成，不丢',
      };
    }
    const answer = qa.sanitizeQaAnswer(typeof raw === 'string' ? raw : String(raw?.text ?? ''));
    if (!answer) {
      return {
        ok: false,
        code: 'VIDEO_QA_EMPTY',
        error: '模型没有返回内容',
        hint: '重试一次，或换本地/云端模型；证据已生成，不丢',
      };
    }
    const citations = qa.extractQaCitations(answer);
    const model = (() => {
      try { return String(modelComplete?.resolveModel?.()?.model || '').slice(0, 80); } catch { return ''; }
    })();
    const ms = Math.max(0, now() - started);
    const result = {
      ok: true,
      answer,
      citations,
      usedFrames: 0,
      frames: evidence.frames?.length || 0,
      model,
      ms,
      cached: false,
      question: questionText,
      source: normalizedSource,
      hint: evidence.frames?.length
        ? '页面只看文字证据；关键帧在证据里（模型看不到画面），要描述画面请用 video_cli ask 回图'
        : '',
    };
    if (noCache !== true) {
      qa.writeQaAnswerCache({
        key,
        file: cacheFile,
        value: {
          answer, citations, frames: result.frames, model, ms,
          question: questionText, source: normalizedSource,
        },
      });
    }
    return result;
  }

  // P54-R5：片库动作薄封装。所有错误保持 `{ok:false,code,error,hint}`；不在这里拼路径。
  function libraryCall(fn) {
    try {
      const result = fn();
      if (!result || typeof result !== 'object') {
        return { ok: false, code: 'LIBRARY_FAILED', error: '片库没有返回结果', hint: '看宿主日志；失败不会删文件' };
      }
      return result;
    } catch (error) {
      return {
        ok: false,
        code: String(error?.code || 'LIBRARY_FAILED'),
        error: String(error?.message ?? error).slice(0, 400),
        hint: String(error?.hint || '检查 data/video 可写、library.json 没有坏 JSON').slice(0, 400),
      };
    }
  }

  async function libraryList(query = {}) {
    return libraryCall(() => library.searchLibrary({
      q: String(query?.q ?? '').slice(0, 200),
      tag: String(query?.tag ?? '').slice(0, 40),
      collection: String(query?.collection ?? '').slice(0, 80),
      kind: String(query?.kind ?? '').slice(0, 8),
    }));
  }

  async function libraryScan() {
    return libraryCall(() => library.scanVideoLibrary());
  }

  async function libraryAddWatch(bvid) {
    return libraryCall(() => library.addWatchToLibrary(String(bvid ?? '').trim()));
  }

  async function libraryTag({ id = '', tags = [], mode = 'add' } = {}) {
    return libraryCall(() => library.tagLibraryItem(String(id ?? '').trim(), tags, { mode }));
  }

  async function libraryCollect({ id = '', collection = '' } = {}) {
    return libraryCall(() => library.collectLibraryItem(String(id ?? '').trim(), String(collection ?? '').trim()));
  }

  async function libraryCollection(name = '') {
    return libraryCall(() => library.createLibraryCollection(String(name ?? '').trim()));
  }

  async function libraryRemove(id = '') {
    return libraryCall(() => library.removeLibraryItem(String(id ?? '').trim()));
  }

  async function libraryStats() {
    return libraryCall(() => library.libraryStats());
  }

  /** 通用入口：`{action:'list'|'scan'|'add-watch'|'tag'|'collect'|'collection'|'remove'|'stats', ...}`。 */
  async function libraryAction(args = {}) {
    const action = String(args?.action ?? 'list').trim();
    if (action === 'list') return libraryList(args);
    if (action === 'scan') return libraryScan();
    if (action === 'add-watch') return libraryAddWatch(args?.bvid ?? args?.id);
    if (action === 'tag') return libraryTag(args);
    if (action === 'collect') return libraryCollect(args);
    if (action === 'collection') return libraryCollection(args?.name);
    if (action === 'remove') return libraryRemove(args?.id);
    if (action === 'stats') return libraryStats();
    return { ok: false, code: 'LIBRARY_ID', error: `未知片库动作：${action}`, hint: '支持 list / scan / add-watch / tag / collect / collection / remove / stats' };
  }

  // ── P54-R7：高光片段 / 最近问答 / 只读摘要 ──────────────────────────────
  const QA_RECENT_MAX = 5;
  const QA_ANSWERS_MAX_BYTES = 512 * 1024;

  /** 产物绝对路径 → `<数据根>/video/` 下的相对路径（只允许 clips/qa/trash）。 */
  function videoMediaRel(file) {
    const abs = path.resolve(String(file ?? ''));
    if (!String(file ?? '').trim()) return '';
    const root = videoPaths().root;
    const rel = path.relative(root, abs);
    if (!rel || path.isAbsolute(rel) || rel.startsWith('..')) return '';
    const top = rel.split(path.sep)[0];
    if (!['clips', 'qa', 'trash'].includes(top)) return '';
    return rel.split(path.sep).join('/');
  }

  function publicClip(clip = {}) {
    return {
      id: String(clip.id || ''),
      source: clip.source && typeof clip.source === 'object' ? clip.source : {},
      startSec: Number(clip.startSec) || 0,
      endSec: Number(clip.endSec) || 0,
      durationSec: Number(clip.durationSec) || 0,
      score: Number(clip.score) || 0,
      reasons: clip.reasons && typeof clip.reasons === 'object' ? clip.reasons : {},
      width: Number(clip.width) || 0,
      height: Number(clip.height) || 0,
      sizeBytes: Number(clip.sizeBytes) || 0,
      createdAt: Number(clip.createdAt) || 0,
      shortFilm: clip.shortFilm === true,
      time: String(clip.time || ''),
      exists: clip.exists === true,
      clip: videoMediaRel(clip.clip),
      cover: videoMediaRel(clip.cover),
      warning: String(clip.warning || ''),
    };
  }

  function qaAnswersPath() {
    try {
      const file = typeof qa.qaAnswersFile === 'function' ? qa.qaAnswersFile() : '';
      if (file) return String(file);
    } catch {}
    return path.join(videoPaths().root, 'qa', 'answers.json');
  }

  /** 最近 N 条问答摘要（只读 answers.json；答案只留前 200 字，不读帧/视频）。 */
  function qaRecent({ limit = QA_RECENT_MAX } = {}) {
    const count = Math.max(1, Math.min(20, Math.floor(Number(limit) || QA_RECENT_MAX)));
    const file = qaAnswersPath();
    let stat = null;
    try { stat = fs.statSync(file); } catch {
      return { ok: true, total: 0, recent: [], hint: '还没有问答记录；在「问答」页签试问一次就会出现' };
    }
    if (!stat || !stat.isFile()) {
      return { ok: true, total: 0, recent: [], hint: '还没有问答记录；在「问答」页签试问一次就会出现' };
    }
    if (stat.size > QA_ANSWERS_MAX_BYTES) {
      return { ok: true, total: 0, recent: [], hint: '问答缓存过大，先删掉 data/video/qa/answers.json 重建；不影响片库/高光' };
    }
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      return {
        ok: false, code: 'VIDEO_QA_READ', total: 0, recent: [],
        error: '问答记录读不了', hint: 'answers.json 可能坏了；删掉后会让页面重新积累，不影响片库/高光',
      };
    }
    const entries = data && typeof data.entries === 'object' && data.entries ? Object.entries(data.entries) : [];
    const rows = [];
    for (const [key, entry] of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const answer = String(entry.answer ?? '').replace(/\s+/g, ' ').trim();
      if (!answer) continue;
      const at = Number(entry.at) || 0;
      rows.push({
        key,
        at,
        atIso: at > 0 ? new Date(at).toISOString() : '',
        question: String(entry.question ?? '').slice(0, 500),
        source: String(entry.source ?? '').slice(0, 200),
        answer: answer.length > 200 ? `${answer.slice(0, 199)}…` : answer,
        citations: Array.isArray(entry.citations) ? entry.citations.map(String).slice(0, 8) : [],
        model: String(entry.model ?? '').slice(0, 80),
        ms: Number(entry.ms) || 0,
        cached: true,
      });
    }
    rows.sort((a, b) => b.at - a.at);
    return { ok: true, total: rows.length, recent: rows.slice(0, count), hint: '' };
  }

  /** 只读摘要：问答条数 + 最近一条时间 + 最近 5 条（页面四卡/问答页签用）。 */
  function qaSummary() {
    try {
      const result = qaRecent({ limit: QA_RECENT_MAX });
      const recent = Array.isArray(result.recent) ? result.recent : [];
      return {
        n: Number(result.total) || 0,
        lastAt: recent[0]?.atIso || '',
        recent,
        ok: result.ok !== false,
      };
    } catch {
      return { n: 0, lastAt: '', recent: [], ok: false };
    }
  }

  /** 只读摘要：片库条数 / 缺文件 / 最近扫描；不把整份 library.json 回给页面。 */
  function librarySummary() {
    try {
      const stats = library.libraryStats();
      if (!stats || stats.ok === false) {
        return { total: 0, missing: 0, scans: { lastAt: 0, found: 0, added: 0 }, ok: false };
      }
      return {
        total: Number(stats.total) || 0,
        missing: Number(stats.missing) || 0,
        scans: stats.scans && typeof stats.scans === 'object' ? stats.scans : { lastAt: 0, found: 0, added: 0 },
        ok: true,
      };
    } catch {
      return { total: 0, missing: 0, scans: { lastAt: 0, found: 0, added: 0 }, ok: false };
    }
  }

  /** 只读摘要：高光段数 / 最近生成时间。 */
  function clipsSummary() {
    try {
      const result = clipsApi.listClips();
      const list = result && result.ok !== false && Array.isArray(result.clips) ? result.clips : [];
      const lastAt = list.reduce((max, clip) => Math.max(max, Number(clip?.createdAt) || 0), 0);
      return {
        n: list.length,
        lastAt: lastAt > 0 ? new Date(lastAt).toISOString() : '',
        ok: result?.ok !== false,
      };
    } catch {
      return { n: 0, lastAt: '', ok: false };
    }
  }

  /** 生成高光片段（本地源；B站 返回 CLIPS_SOURCE_LOCAL_ONLY，不下载整片）。 */
  async function clips({ source = '', count = null, minSec = null, maxSec = null, from = '', to = '', noCover = false } = {}) {
    const rawSource = String(source ?? '').trim();
    if (!rawSource) {
      return { ok: false, code: 'CLIPS_SOURCE', error: '缺少片源', hint: '选一部本地片，或写 --local 文件名' };
    }
    if (rawSource.length > 200) {
      return { ok: false, code: 'CLIPS_SOURCE', error: `片源 ${rawSource.length} 字，超过 200`, hint: '只给一个本地文件名或 BV 号' };
    }
    // 片库条目存的是 `videos/x.mp4`；clips 的本地源只认 videos/ 下的文件名。
    const localName = rawSource.replace(/^videos[\\/]+/i, '');
    let result;
    try {
      result = await clipsApi.createClips({
        source: localName,
        count: count == null || count === '' ? null : Number(count),
        minSec: minSec == null || minSec === '' ? null : Number(minSec),
        maxSec: maxSec == null || maxSec === '' ? null : Number(maxSec),
        from,
        to,
        noCover: noCover === true,
      });
    } catch (error) {
      return {
        ok: false,
        code: String(error?.code || 'CLIPS_RENDER'),
        error: String(error?.message || error).slice(0, 400),
        hint: String(error?.hint || '看 ffmpeg 是否可用、磁盘是否够；失败不会删源片').slice(0, 400),
      };
    }
    if (!result || result.ok === false) {
      return {
        ok: false,
        code: String(result?.code || 'CLIPS_FAILED'),
        error: String(result?.error || '生成高光失败').slice(0, 400),
        hint: String(result?.hint || '确认视频在 <数据根>/video/videos/ 且 ffmpeg 可用').slice(0, 400),
      };
    }
    return {
      ok: true,
      source: result.source && typeof result.source === 'object' ? result.source : {},
      clips: (Array.isArray(result.clips) ? result.clips : []).map(publicClip),
      shortFilm: result.shortFilm === true,
      note: String(result.note || ''),
      stats: result.stats && typeof result.stats === 'object' ? result.stats : {},
      hint: result.shortFilm ? String(result.note || '片短，段数/时长已收') : '',
    };
  }

  /** 高光列表（只回相对媒体路径，页面用 /video/media 播放/看图）。 */
  function listClips() {
    try {
      const result = clipsApi.listClips();
      if (!result || result.ok === false) {
        return {
          ok: false,
          code: String(result?.code || 'CLIPS_FAILED'),
          error: String(result?.error || '列不了高光片段').slice(0, 400),
          hint: String(result?.hint || '检查 <数据根>/video/clips 可读').slice(0, 400),
        };
      }
      const list = (Array.isArray(result.clips) ? result.clips : []).map(publicClip);
      return {
        ok: true,
        clips: list,
        total: list.length,
        warnings: Array.isArray(result.warnings) ? result.warnings.map(String).slice(0, 10) : [],
        root: videoMediaRel(path.join(videoPaths().root, 'clips')),
        hint: list.length ? '' : '还没有高光；在「高光」页签选一部本地片生成',
      };
    } catch (error) {
      return {
        ok: false,
        code: String(error?.code || 'CLIPS_FAILED'),
        error: String(error?.message || error).slice(0, 400),
        hint: '检查 <数据根>/video/clips 可读；失败不会删文件',
      };
    }
  }

  /** 删除高光到回收站（不硬删）。 */
  function removeClip(id = '') {
    const text = String(id ?? '').trim();
    if (!/^clip-[0-9a-f]{10}$/.test(text)) {
      return { ok: false, code: 'CLIPS_NOT_FOUND', error: '片段 id 不合法', hint: '刷新列表后重试' };
    }
    try {
      const result = clipsApi.removeClip(text);
      if (!result || result.ok === false) {
        return {
          ok: false,
          code: String(result?.code || 'CLIPS_NOT_FOUND'),
          error: String(result?.error || '删除失败').slice(0, 400),
          hint: String(result?.hint || '刷新列表后重试；不会硬删').slice(0, 400),
        };
      }
      return {
        ok: true,
        id: text,
        trash: true,
        movedTo: videoMediaRel(result.movedTo) || 'trash/',
        hint: '已移到回收站（<数据根>/video/trash），不会硬删',
      };
    } catch (error) {
      return {
        ok: false, code: String(error?.code || 'CLIPS_PATH'),
        error: String(error?.message || error).slice(0, 400),
        hint: '检查文件占用/权限；不会硬删',
      };
    }
  }

  // ── 启停 / 设置 / 体检 ──────────────────────────────────────────────────
  async function startSidecar() {
    const { config } = resolveConfig();
    try {
      const result = await sidecarApi.start({ port: config.sidecar.port });
      statusCache = { at: 0, value: null };
      if (!result.ok) {
        return {
          ok: false,
          code: String(result.code || 'SIDECAR_START'),
          error: String(result.error || '边车启动失败').slice(0, 400),
          hint: String(result.hint || '').slice(0, 400),
        };
      }
      return {
        ok: true,
        pid: result.pid ?? null,
        port: result.port ?? config.sidecar.port,
        already: result.already === true,
        health: result.health ?? null,
        hint: String(result.hint || '边车已启动'),
      };
    } catch (error) {
      return { ok: false, code: String(error?.code || 'SIDECAR_START'), error: String(error?.message || error).slice(0, 400), hint: String(error?.hint || '') };
    }
  }

  async function stopSidecar() {
    try {
      const result = await sidecarApi.stop();
      statusCache = { at: 0, value: null };
      return {
        ok: result.ok !== false,
        stopped: result.stopped === true,
        pid: result.pid ?? null,
        hint: String(result.hint || (result.stopped ? '边车已停止' : '边车本来就没在跑')),
      };
    } catch (error) {
      return { ok: false, code: 'SIDECAR_STOP', error: String(error?.message || error).slice(0, 400), hint: '看边车日志或手动结束 python 进程' };
    }
  }

  function saveSettings(settings, baseStamp = null) {
    const resolved = resolveConfig();
    const merged = mergeVideoSettings(resolved.config, isPlainObject(settings) ? settings : {});
    const normalized = normalizeVideoSettings(merged);
    if (!normalized.ok) {
      return { ok: false, status: 400, code: normalized.code, error: normalized.error, hint: normalized.hint };
    }
    const stamps = currentStamps();
    if (baseStamp && typeof isStale === 'function') {
      if (isStale(baseStamp?.unified, stamps.unified)) {
        return {
          ok: false, status: 409, code: 'CONFIG_STALE',
          error: '统一配置已被别处修改',
          hint: '点「重新读取」拿到最新配置后再改',
          stamps,
        };
      }
    }
    const saved = saveUnified({ video: normalized.config }, { baseStamp: baseStamp?.unified });
    if (saved?.conflict) {
      return {
        ok: false, status: 409, code: 'CONFIG_STALE',
        error: '统一配置已被别处修改',
        hint: '点「重新读取」后再改',
        stamps: currentStamps(),
      };
    }
    statusCache = { at: 0, value: null };
    return {
      ok: true,
      config: publicVideoConfig(normalized.config),
      stamps: currentStamps(),
      hint: '已保存；新任务下一次调用生效',
    };
  }

  async function checkEnv() {
    const value = await runInstallCheck({ force: true });
    statusCache = { at: 0, value: null };
    return {
      ok: value.ok === true,
      install: value,
      error: value.ok ? '' : `还缺：${(value.failed || []).join(' / ') || value.error || '未知'}`,
      hint: value.ok ? '核心就绪' : '运行 node scripts/install-video-env.mjs 补齐；只查不装用 --check',
    };
  }

  // P53-R11：页面「释放当前租约」——真删 state/gpu-lease.json 里的租约并记事件。
  async function leaseRelease() {
    if (!gpuLease?.releaseCurrent) {
      return {
        ok: false, code: 'GPU_LEASE_UNAVAILABLE', error: '显存租约服务没有接入',
        hint: '重启 DSH 让插件加载 lib/gpu-lease.js；画画/本地文字仍可正常用',
      };
    }
    const result = await gpuLease.releaseCurrent({ force: true, reason: 'page' });
    statusCache = { at: 0, value: null };
    if (!result?.ok) {
      return {
        ok: false,
        code: String(result?.code || 'GPU_LEASE_NONE'),
        error: String(result?.error || '没有可释放的租约'),
        hint: String(result?.hint || '租约可能已经过期回收；刷新再看'),
      };
    }
    return {
      ok: true,
      released: result.released || null,
      reclaimed: result.reclaimed === true,
      hint: result.reclaimed ? '租约已过期，已自动回收' : '已释放显存租约；画画/本地文字可以重新申请',
    };
  }

  function dispose() {
    statusCache = { at: 0, value: null };
  }

  return {
    status,
    sharedStatus,
    testAsr,
    testMusic,
    testClap,
    testIdentify,
    startSidecar,
    stopSidecar,
    saveSettings,
    saveAcoustidKey,
    understand,
    ask,
    qaRecent,
    clips,
    listClips,
    removeClip,
    library: libraryAction,
    libraryList,
    libraryScan,
    libraryAddWatch,
    libraryTag,
    libraryCollect,
    libraryCollection,
    libraryRemove,
    libraryStats,
    checkEnv,
    leaseRelease,
    publicConfig: () => resolveConfig().publicConfig,
    dispose,
    // 给路由/测试用的只读钩子（不是 HTTP 契约）。
    _internal: { firstSample, longestSample, samplesRoot, runInstallCheck, acoustidStatus },
  };
}
