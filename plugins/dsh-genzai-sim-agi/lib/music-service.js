/**
 * @file lib/music-service.js
 * @role P54-R8「音乐」页宿主服务：曲库/识曲/标签/深度听懂只读状态 + 设置保存（stamps/409）+
 *       测试动作（标签/CLAP/识曲，薄封装复用 video-service 的同名测试）+ 最近笔记/曲库列表。
 * @exports createMusicService
 * @note 不复制算法：标签/识曲/笔记/理解都在 `tools/lib/video/*.mjs`；本模块只做路径、计数、脱敏、
 *       把 video-service 的 sharedStatus 投影成音乐页要的形状。
 *       默认数据根 `<数据根>/music`（P54-R8 迁移自 `data/video/music`，旧根保留；preferLegacy 回退）。
 *       R10 前「深度听懂」只读「未安装」：开关只存配置，不启动进程。
 *       响应里永远没有 key/token：识曲 key 只给「已配置/未配置」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { dataPaths, resolveDataHome } from '../../../src/data-home.js';
import {
  DEFAULT_MUSIC,
  mergeMusicSettings,
  normalizeMusicSettings,
  readMusicConfig,
  publicMusicConfig,
  musicRootInfo,
} from './music-config.js';
import {
  musicTagsRoot,
  musicNotesFile,
  musicAcoustidCacheFile,
  musicUsageFile,
  musicTtsRoot,
} from '../tools/lib/video/store.mjs';
import { readMusicNotes } from '../tools/lib/video/music-notes.mjs';
import { acoustidKeyStatus } from '../tools/lib/video/identify.mjs';
import { diarizeBin, diarizeModelPaths, diarizeCacheDir } from '../tools/lib/video/diarize.mjs';
import { videoRoot } from '../tools/lib/video/models.mjs';
import { resolveSource } from '../tools/lib/video/source.mjs';
import { extractWav } from '../tools/lib/video/audio.mjs';
import { normalizeLabelGroups, labelGroupSummary } from '../tools/lib/video/music-labels.mjs';
import {
  qwenAudioStatus, startQwenAudio, stopQwenAudio, understandQwenAudio,
} from '../tools/lib/video/qwen-audio.mjs';
import { streamModelStatus } from '../tools/lib/video/asr-stream.mjs';
import { synthesizeToFile, DEFAULT_BASE_URL as TTS_DEFAULT_BASE_URL } from '../../../src/voice-tts.js';

const STATUS_CACHE_MS = 10_000;
const NOTES_MAX = 200;
const NOTES_PAGE_DEFAULT = 50;
const TAGS_READ_MAX = 300;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function countLines(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return 0;
    return text.split(/\r?\n/).filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function safeStat(file) {
  try { return fs.statSync(file); } catch { return null; }
}

function latestIso(files) {
  let last = 0;
  for (const file of files) {
    const st = safeStat(file);
    if (st && Number.isFinite(st.mtimeMs)) last = Math.max(last, st.mtimeMs);
  }
  return last > 0 ? new Date(last).toISOString() : '';
}

/** 四组语义标签的空形状（页面/路由共用，避免 undefined）。 */
function emptyGroups() {
  return { emotion: [], instruments: [], genre: [], scene: [] };
}

/** 缓存里四组 top3 的归一（旧缓存没有这些字段 → 空数组，不报错）。 */
function normalizedGroups(entry) {
  try {
    return normalizeLabelGroups(entry);
  } catch {
    return emptyGroups();
  }
}

function groupSummary(groups) {
  try { return labelGroupSummary(groups); } catch { return ''; }
}

/**
 * @param {object} deps
 * @param {string} deps.stateDir 数据根（兼容旧参数；实际路径仍走 data-home）
 * @param {string} deps.QQBOT_ROOT
 * @param {string} deps.unifiedFile
 * @param {Function} deps.readUnified
 * @param {Function} deps.saveUnified
 * @param {Function} deps.fileStamp
 * @param {Function} deps.isStale
 * @param {Function} [deps.pluginLog]
 * @param {object} [deps.video] createVideoService() 返回（复用 sharedStatus / testMusic / testIdentify / testClap）
 * @param {object} [deps.gpuLease] P53-R11 共享显存租约（深度听懂启动前申请 voice，停止/卸载释放）
 * @param {object} [deps.deepListenApi] 测试注入 {qwenAudioStatus,startQwenAudio,stopQwenAudio,understandQwenAudio}
 * @param {object} [deps.sourceApi] 测试注入 {resolveSource,extractWav}（home_music deep 的取源/抽 wav）
 * @param {object} [deps.ttsApi] 测试注入 {synthesizeToFile,DEFAULT_BASE_URL}
 * @param {object} [deps.identifyApi] 测试可注入 {acoustidKeyStatus}
 * @param {Function} [deps.now]
 */
export function createMusicService(deps = {}) {
  const {
    stateDir = '',
    unifiedFile = '',
    readUnified,
    saveUnified,
    fileStamp,
    isStale,
    pluginLog = () => {},
    video = null,
    gpuLease = null,
    audioCenter = null,
    understandAudioMusic = null,
    deepListenApi = null,
    sourceApi = null,
    ttsApi = null,
    identifyApi = null,
    now = Date.now,
  } = deps;
  if (typeof readUnified !== 'function') throw new Error('createMusicService: 缺少 readUnified');
  if (typeof saveUnified !== 'function') throw new Error('createMusicService: 缺少 saveUnified');
  if (!video || typeof video.sharedStatus !== 'function') throw new Error('createMusicService: 缺少 video.sharedStatus');
  if (!video || typeof video.testMusic !== 'function') throw new Error('createMusicService: 缺少 video.testMusic');

  const identify = { acoustidKeyStatus, ...(identifyApi || {}) };
  const deepApi = {
    qwenAudioStatus, startQwenAudio, stopQwenAudio, understandQwenAudio,
    ...(deepListenApi || {}),
  };
  const mediaApi = { resolveSource, extractWav, ...(sourceApi || {}) };
  const tts = { synthesizeToFile, DEFAULT_BASE_URL: TTS_DEFAULT_BASE_URL, ...(ttsApi || {}) };
  const home = () => dataPaths(resolveDataHome()).home;
  const unifiedConfigFile = String(unifiedFile || path.join(home(), 'config.json'));
  let statusCache = { at: 0, value: null };
  // 深度听懂：本次宿主进程持有的租约 + OOM 冷却（不重试第二次）。
  let deepLease = null;
  let deepDisabledUntil = 0;
  let deepLast = { at: 0, ms: 0, vramMiB: 0, code: '', error: '' };

  function acoustidStatus() {
    try {
      return identify.acoustidKeyStatus({ root: videoRoot() });
    } catch (error) {
      return { configured: false, source: '', invalid: false, error: String(error?.message ?? error).slice(0, 200) };
    }
  }

  function resolveMusic() {
    let unified = {};
    try { unified = readUnified()?.config ?? {}; } catch {}
    const resolved = readMusicConfig(unified);
    const acoustid = acoustidStatus();
    return {
      config: resolved.config,
      valid: resolved.valid,
      warnings: resolved.warnings,
      legacy: resolved.legacy === true,
      source: resolved.source,
      acoustid,
      rootInfo: musicRootInfo(resolved.config, { home: home() }),
      publicConfig: publicMusicConfig(resolved.config, { acoustidConfigured: acoustid.configured === true }),
    };
  }

  function currentStamps() {
    return { unified: typeof fileStamp === 'function' ? fileStamp(unifiedConfigFile) : null };
  }

  function tagSnapshot() {
    const dir = musicTagsRoot();
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((name) => /^[0-9a-f]{40}\.json$/i.test(name));
    } catch {}
    const entries = [];
    let latest = null;
    for (const name of names.slice(0, TAGS_READ_MAX)) {
      const file = path.join(dir, name);
      const item = readJson(file);
      if (!item || typeof item !== 'object') {
        entries.push({ hash: name.replace(/\.json$/i, ''), at: latestIso([file]), bpm: null, key: '', labels: [], groups: emptyGroups() });
        continue;
      }
      const labels = Array.isArray(item.labels) ? item.labels.map((label) => String(label?.label ?? label)).filter(Boolean) : [];
      const clapLabels = Array.isArray(item.clap?.labels) ? item.clap.labels.map((label) => String(label?.label ?? label)).filter(Boolean) : [];
      const entry = {
        hash: name.replace(/\.json$/i, ''),
        at: String(item.createdAt || latestIso([file]) || ''),
        bpm: Number(item.bpm) || null,
        key: String(item.key || ''),
        voice: item.voice ?? null,
        labels: [...clapLabels, ...labels].slice(0, 6),
        clap: item.clap?.ok === true,
        clapReady: item.clap?.ready === true,
        groups: normalizedGroups(item),
        file,
      };
      entries.push(entry);
      if (!latest || Date.parse(entry.at) > Date.parse(latest.at)) latest = entry;
    }
    return {
      files: names.length,
      lastAt: latestIso(names.map((name) => path.join(dir, name))),
      entries,
      dir,
      groups: latest ? latest.groups : emptyGroups(),
      latestHash: latest?.hash || '',
      latestAt: latest?.at || '',
      clapReady: Boolean(latest?.clapReady),
    };
  }

  function noteRows(limit = NOTES_PAGE_DEFAULT) {
    const file = musicNotesFile();
    const total = countLines(file);
    const notes = readMusicNotes({ file, limit: Math.max(1, Math.min(NOTES_MAX, limit)) });
    return {
      file,
      total,
      notes: notes.map((note) => ({
        sourceId: note.sourceId,
        title: note.title || note.sourceId || '一首歌',
        at: note.at,
        note: String(note.note || '').slice(0, 200),
        model: note.model,
        kind: /^BV[0-9A-Za-z]+$/.test(note.sourceId) ? 'bili' : 'local',
      })),
    };
  }

  function migrationSnapshot(root) {
    const marker = path.join(root, '.migration.json');
    const raw = readJson(marker);
    if (!raw || typeof raw !== 'object') {
      return { present: false, at: '', copied: 0, skipped: 0, conflicts: 0, files: 0, bytes: 0, source: '', manifestName: '' };
    }
    return {
      present: true,
      at: String(raw.migratedAt || ''),
      copied: Number(raw.copied) || 0,
      skipped: Number(raw.skipped) || 0,
      conflicts: Number(raw.conflicts) || 0,
      files: Number(raw.totals?.files) || 0,
      bytes: Number(raw.totals?.bytes) || 0,
      source: String(raw.source || ''),
      manifestName: path.basename(marker),
    };
  }

  function usageSnapshot(root) {
    const value = readJson(musicUsageFile(), null);
    const base = isPlainObject(value) ? value : {};
    const stat = safeStat(musicAcoustidCacheFile());
    return {
      calls: Number(base.calls) || 0,
      deepListen: Number(base.deepListen) || 0,
      lastAt: Number(base.lastAt) || 0,
      lastTestAt: Number(base.lastTestAt) || 0,
      acoustidCacheBytes: stat?.isFile() ? stat.size : 0,
      acoustidCacheFile: musicAcoustidCacheFile(),
      file: musicUsageFile(),
      root,
    };
  }

  /** 最近一次深度听懂的耗时/显存（先看本次进程，再退 usage.json）。 */
  function deepLastSnapshot(root) {
    const usage = readJson(musicUsageFile(), null);
    const base = isPlainObject(usage) ? usage : {};
    const at = Number(deepLast.at) || Number(base.lastDeepAt) || 0;
    const ms = Number(deepLast.at ? deepLast.ms : base.lastDeepMs) || 0;
    const vramMiB = Number(deepLast.at ? deepLast.vramMiB : base.lastDeepVramMiB) || 0;
    return {
      at: at ? new Date(at).toISOString() : '',
      ms,
      vramMiB,
      code: String(deepLast.at ? deepLast.code : base.lastDeepCode || ''),
      error: String(deepLast.at ? deepLast.error : base.lastDeepError || ''),
      root,
    };
  }

  /**
   * P54-R10：深度听懂只读状态。默认关 → **不启动进程、不申请显存**，只读 venv/模型/pid/租约。
   * 真实状态：未装 / 已安装（没跑）/ 运行中 / 已退回 CLAP（冷却中）。
   */
  async function deepListenSnapshot(config, videoSnap) {
    const cfg = config?.deepListen ?? DEFAULT_MUSIC.deepListen;
    const enabled = cfg.enabled === true;
    const root = String(videoSnap?.paths?.videoRoot || '');
    const port = Number(cfg.port) || DEFAULT_MUSIC.deepListen.port;
    const idleMs = Number(cfg.idleMs) || DEFAULT_MUSIC.deepListen.idleMs;
    const maxMemoryGiB = Number(cfg.maxMemoryGiB) || DEFAULT_MUSIC.deepListen.maxMemoryGiB;
    let probe = { installed: false, running: false, loaded: false, warming: false, pid: 0, vramMiB: 0, uptimeMs: 0, idleMs: 0, quant: '', device: '', model: 'Qwen2-Audio-7B-Instruct', code: 'QWEN_AUDIO_MODEL', error: '', hint: '' };
    if (deepApi.qwenAudioStatus) {
      try {
        probe = await deepApi.qwenAudioStatus({
          home: home(), root: root || undefined, port, timeoutMs: 1200,
        }) ?? probe;
      } catch (error) {
        probe = { ...probe, code: 'QWEN_AUDIO_STATUS', error: String(error?.message || error).slice(0, 200) };
      }
    }
    const cooling = deepDisabledUntil > now();
    const last = deepLastSnapshot(root);
    const status = cooling ? 'cooling' : !probe.installed ? 'missing' : probe.running && probe.loaded ? 'running' : probe.running ? 'loading' : 'ready';
    const noteMap = {
      missing: '未安装；可选，跑 install-qwen2-audio.mjs --check 看缺什么；装不上不影响 CLAP/BPM/调性',
      ready: '已安装，没在跑；打开开关后点「启动」才占显存',
      loading: '边车在跑，4bit 正在加载',
      running: '运行中；空闲到点会自动卸载并释放显存',
      cooling: '刚 OOM，已退回 CLAP；10 分钟内不重试',
    };
    return {
      installed: probe.installed === true,
      running: probe.running === true,
      loaded: probe.loaded === true,
      ready: probe.installed === true && probe.loaded === true,
      enabled,
      port,
      idleMs,
      maxMemoryGiB,
      quant: String(probe.quant || ''),
      device: String(probe.device || ''),
      model: String(probe.model || 'Qwen2-Audio-7B-Instruct'),
      modelDir: String(probe.paths?.modelDir || ''),
      venvPython: String(probe.paths?.python || ''),
      vramMiB: Number(probe.vramMiB) || 0,
      uptimeMs: Number(probe.uptimeMs) || 0,
      idleForMs: Number(probe.idleMs) || 0,
      pid: Number(probe.pid) || 0,
      status,
      note: noteMap[status] || '',
      code: String(probe.code || ''),
      error: String(probe.error || ''),
      hint: String(probe.hint || ''),
      coolingMs: cooling ? Math.max(0, deepDisabledUntil - now()) : 0,
      last,
      leaseHeld: Boolean(deepLease),
      quarter: 'R10',
    };
  }

  /** 写一次深度听懂用量（成功/失败都记；失败不改「已退回」语义）。 */
  function recordDeepUsage({ ms = 0, vramMiB = 0, code = '', error = '' } = {}) {
    const at = now();
    deepLast = { at, ms: Math.max(0, Number(ms) || 0), vramMiB: Math.max(0, Number(vramMiB) || 0), code: String(code || ''), error: String(error || '') };
    const file = musicUsageFile();
    const current = readJson(file, null);
    const base = isPlainObject(current) ? current : {};
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({
        ...base,
        version: 1,
        deepListen: (Number(base.deepListen) || 0) + 1,
        lastDeepAt: at,
        lastDeepMs: deepLast.ms,
        lastDeepVramMiB: deepLast.vramMiB,
        lastDeepCode: deepLast.code,
        lastDeepError: deepLast.error.slice(0, 200),
      })}\n`, 'utf8');
    } catch {}
  }

  async function deepStart() {
    const resolved = resolveMusic();
    const cfg = resolved.config.deepListen;
    if (cfg.enabled !== true) {
      return {
        ok: false, code: 'QWEN_AUDIO_OFF', error: '深度听懂默认关',
        hint: '先打开「启用深度听懂」并保存；关着不会启动进程、不占显存',
      };
    }
    if (deepDisabledUntil > now()) {
      return {
        ok: false, code: 'QWEN_AUDIO_OOM', error: '刚 OOM，10 分钟冷却中',
        hint: '已退回 CLAP；等冷却结束或把显存上限调低再试',
      };
    }
    let videoSnap = {};
    try { videoSnap = await video.sharedStatus({}) ?? {}; } catch {}
    const root = String(videoSnap?.paths?.videoRoot || '');
    const result = await deepApi.startQwenAudio({
      home: home(), root: root || undefined, port: cfg.port, enabled: true,
      config: { quant: 'bnb4', maxMemoryGiB: cfg.maxMemoryGiB, idleMs: cfg.idleMs },
      gpuLease,
    });
    if (result.ok) {
      deepLease = result.lease || null;
      deepDisabledUntil = 0;
      statusCache = { at: 0, value: null };
      return {
        ok: true, running: true, loaded: result.health?.loaded === true,
        pid: result.pid, port: result.port, vramMiB: Number(result.health?.vramMiB) || 0,
        quant: String(result.health?.quant || ''), already: result.already === true,
        hint: result.already ? '深度听懂本来就在跑' : '已启动；首次加载 4bit 会慢一点',
      };
    }
    if (result.code === 'QWEN_AUDIO_OOM') deepDisabledUntil = now() + 10 * 60 * 1000;
    return { ...result, action: 'deep-start' };
  }

  async function deepStop() {
    const resolved = resolveMusic();
    const cfg = resolved.config.deepListen;
    let videoSnap = {};
    try { videoSnap = await video.sharedStatus({}) ?? {}; } catch {}
    const root = String(videoSnap?.paths?.videoRoot || '');
    const result = await deepApi.stopQwenAudio({
      home: home(), root: root || undefined, port: cfg.port,
      gpuLease, lease: deepLease,
    });
    deepLease = null;
    statusCache = { at: 0, value: null };
    return { ...result, action: 'deep-stop' };
  }

  /**
   * 深度理解：先确保启动（同一次请求内），再 POST /audio/understand。
   * OOM 置 10 分钟冷却、页面提示「已退回 CLAP」，不自动重试。
   */
  async function deepUnderstand({ path: wavPath = '', question = '', fromSec = 0, toSec = 0, maxNewTokens = 256 } = {}) {
    const resolved = resolveMusic();
    const cfg = resolved.config.deepListen;
    if (cfg.enabled !== true) {
      return {
        ok: false, code: 'QWEN_AUDIO_OFF', error: '深度听懂默认关',
        hint: '先打开「启用深度听懂」并保存；关着不会启动进程、不占显存',
      };
    }
    if (!String(wavPath || '').trim()) {
      return { ok: false, code: 'MUSIC_DEEP_PATH', error: '缺少音频路径', hint: '给数据根内的 wav（或先用 listen 抽 16k wav）' };
    }
    if (deepDisabledUntil > now()) {
      return {
        ok: false, code: 'QWEN_AUDIO_OOM', error: '刚 OOM，10 分钟冷却中',
        hint: '已退回 CLAP；等冷却结束或把显存上限调低再试',
      };
    }
    let videoSnap = {};
    try { videoSnap = await video.sharedStatus({}) ?? {}; } catch {}
    const root = String(videoSnap?.paths?.videoRoot || '');
    // 没在跑就先启动（会申请 voice 租约）；已跑则复用。
    const status = await deepApi.qwenAudioStatus({ home: home(), root: root || undefined, port: cfg.port, timeoutMs: 1200 }).catch(() => null);
    if (!(status?.running === true)) {
      const started = await deepStart();
      if (!started.ok) return { ...started, action: 'deep-understand' };
    }
    const result = await deepApi.understandQwenAudio({
      path: wavPath, question, fromSec, toSec, maxNewTokens,
      home: home(), root: root || undefined, port: cfg.port,
    });
    if (result.ok) {
      recordDeepUsage({ ms: result.ms, vramMiB: result.vramMiB });
      statusCache = { at: 0, value: null };
      return { ...result, action: 'deep-understand' };
    }
    if (result.code === 'QWEN_AUDIO_OOM') deepDisabledUntil = now() + 10 * 60 * 1000;
    recordDeepUsage({ code: result.code, error: result.error });
    return { ...result, action: 'deep-understand' };
  }

  /**
   * P54-R14：角色入口 `home_music deep` 的宿主侧实现。
   * 角色只给 source（BV 或本地文件名）+ kind + from/to，宿主用现有 source/audio 模块
   * 解析片源并抽 30 秒 wav，再走 deepUnderstand（未启动会自动 deepStart + voice 租约）。
   * 临时 wav 只落在视频根 tmp，请求结束即删。
   */
  async function deepFromSource({ source = '', kind = 'bili', from = 0, to = 30, question = '' } = {}) {
    const spec = String(source || '').trim();
    if (!spec) {
      return { ok: false, code: 'MUSIC_DEEP_SOURCE', error: '缺少 source（BV 号或本地文件名）', hint: '例如 source=BV1xx / source=song.mp4 kind=local' };
    }
    if (spec.length > 300) return { ok: false, code: 'MUSIC_DEEP_SOURCE', error: 'source 太长', hint: '只给 BV 号或文件名' };
    const rawKind = String(kind || '').trim().toLowerCase();
    const kindId = rawKind === 'local' || rawKind === 'file' ? 'file' : (rawKind === 'bili' ? 'bili' : '');
    if (!kindId) return { ok: false, code: 'MUSIC_DEEP_SOURCE', error: `未知 kind：${kind}`, hint: 'kind 只支持 bili / local' };
    let videoSnap = {};
    try { videoSnap = await video.sharedStatus({}) ?? {}; } catch {}
    const ffmpeg = String(videoSnap?.paths?.ffmpeg || '');
    const root = String(videoSnap?.paths?.videoRoot || '');
    if (!ffmpeg) {
      return { ok: false, code: 'MUSIC_DEEP_FFMPEG', error: '没找到 ffmpeg，抽不了音频', hint: '在视频页检查 ffmpeg，或装到 <本机路径>' };
    }
    const resolved = await mediaApi.resolveSource({ kind: kindId, spec, opts: { ffmpeg } });
    if (!resolved.ok) {
      return { ok: false, code: String(resolved.code || 'MUSIC_DEEP_SOURCE'), error: String(resolved.error || '取源失败'), hint: '本地文件要在「视频 → 本地片库」里；B站 给 BV 号' };
    }
    const src = resolved.src;
    const start = Math.max(0, Number(from) || 0);
    const spanEnd = Math.max(start + 1, Math.min(start + 60, Number(to) || start + 30));
    const tmpDir = path.join(root || videoRoot(), 'tmp');
    const outPath = path.join(tmpDir, `genzai-music-deep-${process.pid}-${Date.now()}.wav`);
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
    } catch (error) {
      return { ok: false, code: 'MUSIC_DEEP_TMP', error: `临时目录不可写：${String(error?.message || error).slice(0, 160)}`, hint: '检查视频根 tmp 权限' };
    }
    const extracted = mediaApi.extractWav({ src: src.video || src, from: start, to: spanEnd, outPath, ffmpeg });
    if (!extracted.ok) return { ...extracted, action: 'deep' };
    try {
      // P76-S4：本地音乐新栈（HeartTranscriptor）就绪且注入了统一能力委托时，deep 走 understand_audio(mode=music)；
      // 否则（未验证/未就绪/失败）回退旧深度听懂 Qwen2-Audio，旧响应形状字段保持不变并额外标注 engine。
      try {
        const hear = audioCenter ? await audioCenter.status({ force: false }) : null;
        if (typeof understandAudioMusic === 'function' && hear?.routing?.modeDefaults?.music) {
          const env = await understandAudioMusic({ path: outPath, question: String(question || '').slice(0, 500) });
          if (env && env.ok === true && env.result && env.result.music) {
            const music = env.result.music || {};
            const tags = Array.isArray(music.tags) ? music.tags.map((x) => String(x)).filter(Boolean) : [];
            const lyrics = typeof music.lyrics === 'string' ? music.lyrics : '';
            const summary = typeof music.summary === 'string' ? music.summary : '';
            return {
              ok: true, action: 'deep', engine: 'local.hearttranscriptor.music', model: String(env.model || 'hearttranscriptor'), taskId: String(env.taskId || ''),
              ms: 0, vramMiB: 0,
              source: { kind: kindId, title: String(src.title || ''), id: String(src.id || '') },
              window: { from: start, to: spanEnd },
              emotion: null, instruments: [], genre: [], scene: [],
              description: summary || (lyrics ? `歌词：${lyrics.slice(0, 800)}` : ''),
              segments: Array.isArray(music.segments) ? music.segments.map((sg) => ({ text: String(sg?.text ?? sg ?? '') })).slice(0, 12) : [],
              music: { lyrics, tags, summary, ...(Array.isArray(music.segments) ? { segments: music.segments } : {}) },
              text: String(env.result.text || ''),
              verified: { lyrics: lyrics.length > 0 || summary.length > 0, tags: tags.length > 0 },
              unverified: { emotion: true, instruments: true, genre: true, scene: true },
            };
          }
        }
      } catch { /* 新栈失败不报假成功，继续旧栈回退 */ }
      const result = await deepUnderstand({ path: outPath, question: String(question || '').slice(0, 500) });
      return {
        ...result,
        action: 'deep',
        ...(audioCenter ? { fallbackEngine: 'legacy.qwen2-audio' } : {}),
        source: { kind: kindId, title: String(src.title || ''), id: String(src.id || '') },
        window: { from: start, to: spanEnd },
      };
    } finally {
      try { fs.rmSync(outPath, { force: true }); } catch {}
    }
  }

  /** P54-R9：说话人分离只读状态（CPU、0 显存；不 spawn）。 */
  function diarizationSnapshot() {
    const paths = diarizeModelPaths();
    const bin = diarizeBin();
    const exists = (file) => {
      try { return fs.statSync(String(file)).isFile(); } catch { return false; }
    };
    const installed = exists(bin) && exists(paths.segmentation) && exists(paths.embedding);
    let cacheFiles = 0;
    let lastAt = '';
    try {
      const dir = diarizeCacheDir();
      let last = 0;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        cacheFiles += 1;
        const st = safeStat(path.join(dir, name));
        if (st && Number.isFinite(st.mtimeMs)) last = Math.max(last, st.mtimeMs);
      }
      if (last > 0) lastAt = new Date(last).toISOString();
    } catch {}
    return {
      installed,
      running: false,
      ready: installed,
      model: 'sherpa-onnx-pyannote-3.0 + 3dspeaker',
      lastAt,
      cache: { files: cacheFiles, dir: diarizeCacheDir() },
      bin: path.basename(bin),
      note: installed ? 'CPU 分离，0 显存；listen --speakers 才跑' : '未安装；运行 install-video-env.mjs --diarization',
    };
  }

  function tagsSnapshot(config, videoSnap) {
    const tags = tagSnapshot();
    const models = Array.isArray(videoSnap?.models) ? videoSnap.models : [];
    const modelReady = (id) => models.find((model) => model.id === id)?.ready === true;
    const packages = (videoSnap?.install?.items || []).find((item) => item.id === 'packages')?.packages || {};
    const toggles = config?.tags ?? DEFAULT_MUSIC.tags;
    const enabledCount = ['emotion', 'instruments', 'genre', 'scene'].filter((key) => toggles[key] !== false).length;
    return {
      enabled: config?.tags?.enabled !== false,
      toggles: {
        emotion: toggles.emotion !== false,
        instruments: toggles.instruments !== false,
        genre: toggles.genre !== false,
        scene: toggles.scene !== false,
      },
      enabledCount,
      librosa: packages?.librosa?.ok === true || videoSnap?.music?.librosa === true,
      clap: {
        enabled: config?.clap?.enabled === true,
        // P54-R14：native（transformers）优先；laion 旧权重只作 fallback。
        kind: modelReady('clap-native') ? 'native' : (modelReady('clap-package') && modelReady('clap-ckpt') ? 'laion' : 'none'),
        packageReady: modelReady('clap-native') || modelReady('clap-package'),
        checkpointReady: modelReady('clap-native') || modelReady('clap-ckpt'),
        ready: modelReady('clap-native') || (modelReady('clap-package') && modelReady('clap-ckpt')),
        sizeLabel: models.find((model) => model.id === 'clap-native')?.sizeLabel
          || models.find((model) => model.id === 'clap-ckpt')?.sizeLabel || '',
        nativePath: models.find((model) => model.id === 'clap-native')?.path || '',
      },
      files: tags.files,
      lastAt: tags.lastAt,
      dir: tags.dir,
      entries: tags.entries,
      // P54-R10：最近一条缓存里的四组 top3（旧缓存/未跑过 → 全空，页面显示「未下载/暂无」）。
      groups: tags.groups,
      latestHash: tags.latestHash,
      latestAt: tags.latestAt,
      labelSummary: groupSummary(tags.groups),
    };
  }

  function identifySnapshot(config, videoSnap) {
    const models = Array.isArray(videoSnap?.models) ? videoSnap.models : [];
    const fpcalc = models.find((model) => model.id === 'fpcalc') || null;
    const acoustid = acoustidStatus();
    const usage = usageSnapshot(home());
    return {
      enabled: config?.identify?.enabled === true,
      configured: acoustid.configured === true,
      source: String(acoustid.source || ''),
      invalid: acoustid.invalid === true,
      keyRef: String(config?.identify?.acoustidKeyRef || DEFAULT_MUSIC.identify.acoustidKeyRef),
      fpcalc: { ready: fpcalc?.ready === true, path: String(fpcalc?.path || ''), sizeLabel: String(fpcalc?.sizeLabel || '') },
      lastAt: usage.lastTestAt ? new Date(usage.lastTestAt).toISOString() : '',
      cacheFile: usage.acoustidCacheFile,
      cacheBytes: usage.acoustidCacheBytes,
    };
  }

  function librarySnapshot(config, noteInfo, tagInfo) {
    const tagRows = (tagInfo.entries || []).map((entry) => ({
      sourceId: '',
      title: `标签缓存 ${entry.hash.slice(0, 8)}`,
      at: entry.at,
      note: [entry.bpm ? `BPM ${entry.bpm}` : '', entry.key || '', ...(entry.labels || [])].filter(Boolean).join(' · '),
      kind: 'tag',
      tags: [entry.bpm ? `BPM ${entry.bpm}` : '', entry.key || ''].filter(Boolean),
    }));
    const rows = noteInfo.notes.length ? noteInfo.notes.map((note) => ({ ...note, tags: [] })) : tagRows;
    const recent = noteInfo.notes.slice(0, 3);
    return {
      songs: noteInfo.total || tagInfo.files,
      notes: noteInfo.total,
      tagged: tagInfo.files,
      recentTagged: recent.length,
      lastAt: noteInfo.notes[0]?.at || tagInfo.lastAt || '',
      rows: rows.slice(0, NOTES_PAGE_DEFAULT),
      recent,
      // 页面空态/错误态判断用；不读大文件。
      file: noteInfo.file,
      hasLegacy: fs.existsSync(path.join(home(), 'video', 'music')),
    };
  }

  async function status({ force = false } = {}) {
    if (!force && statusCache.value && now() - statusCache.at < STATUS_CACHE_MS) return statusCache.value;
    const resolved = resolveMusic();
    const config = resolved.config;
    let videoSnap = {};
    try { videoSnap = await video.sharedStatus({ force }) ?? {}; } catch (error) {
      pluginLog(`[music] sharedStatus 失败：${String(error?.message || error).slice(0, 160)}`);
      videoSnap = {};
    }
    const noteInfo = noteRows(NOTES_PAGE_DEFAULT);
    const tagInfo = tagSnapshot();
    const paths = dataPaths(resolveDataHome());
    const rootInfo = resolved.rootInfo;
    const legacyRoot = path.join(paths.home, 'video', 'music');
    const value = {
      ok: true,
      checkedAt: new Date(now()).toISOString(),
      configValid: resolved.valid,
      warnings: resolved.warnings,
      legacyConfig: resolved.legacy,
      configSource: resolved.source,
      config: resolved.publicConfig,
      stamps: currentStamps(),
      service: {
        sidecar: videoSnap.sidecar ?? {},
        install: videoSnap.install ?? {},
        paths: {
          dataHome: paths.home,
          musicRoot: rootInfo.root,
          musicTags: musicTagsRoot(),
          musicNotes: musicNotesFile(),
          musicAcoustidCache: musicAcoustidCacheFile(),
          musicUsage: musicUsageFile(),
          legacyRoot,
          videoRoot: String(videoSnap.paths?.videoRoot || ''),
          modelsRoot: String(videoSnap.paths?.modelsRoot || ''),
          pythonHome: String(videoSnap.paths?.pythonHome || ''),
        },
      },
      data: {
        home: paths.home,
        root: rootInfo.root,
        legacyRoot,
        mode: rootInfo.mode,
        outside: rootInfo.outside,
        migration: migrationSnapshot(rootInfo.root),
      },
      library: librarySnapshot(config, noteInfo, tagInfo),
      tags: tagsSnapshot(config, videoSnap),
      identify: identifySnapshot(config, videoSnap),
      deepListen: await deepListenSnapshot(config, videoSnap),
      stream: streamSnapshot(config),
      tts: ttsSnapshot(config),
      diarization: diarizationSnapshot(),
      // P76-S4：听音状态真源（本地新栈 + 云端未配置/未核价 + 旧栈回退说明）；只读、不运行模型。
      hear: audioCenter ? await audioCenter.status({ force: force === true }).catch(() => null) : null,
      gpu: videoSnap.gpu ?? {},
      usage: usageSnapshot(rootInfo.root),
      models: Array.isArray(videoSnap.models) ? videoSnap.models : [],
    };
    statusCache = { at: now(), value };
    return value;
  }

  function notesList({ limit = NOTES_PAGE_DEFAULT } = {}) {
    const count = Math.max(1, Math.min(NOTES_MAX, Math.floor(Number(limit) || NOTES_PAGE_DEFAULT)));
    const info = noteRows(count);
    return { ok: true, total: info.total, notes: info.notes, file: info.file };
  }

  function recent({ limit = 3 } = {}) {
    const count = Math.max(1, Math.min(20, Math.floor(Number(limit) || 3)));
    const info = noteRows(count);
    return { ok: true, notes: info.notes, total: info.total };
  }

  function saveSettings(settings, baseStamp = null) {
    const resolved = resolveMusic();
    const merged = mergeMusicSettings(resolved.config, isPlainObject(settings) ? settings : {});
    const normalized = normalizeMusicSettings(merged);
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
    // 只写 music 组：旧 video.music.* 原样保留（不删旧键）。
    const saved = saveUnified({ music: normalized.config }, { baseStamp: baseStamp?.unified });
    if (saved?.conflict) {
      return {
        ok: false, status: 409, code: 'CONFIG_STALE',
        error: '统一配置已被别处修改',
        hint: '点「重新读取」后再改',
        stamps: currentStamps(),
      };
    }
    statusCache = { at: 0, value: null };
    const acoustid = acoustidStatus();
    return {
      ok: true,
      config: publicMusicConfig(normalized.config, { acoustidConfigured: acoustid.configured === true }),
      stamps: currentStamps(),
      hint: '已保存；新任务下一次调用生效',
    };
  }

  /** P54-R11：流式听写只读状态（CPU、0 显存；模型没装给中性提示）。 */
  function streamSnapshot(config) {
    let model = { installed: false, ready: false, model: '', dir: '', missing: ['install-video-env.mjs --streaming'] };
    try { model = streamModelStatus(); } catch (error) {
      model = { ...model, error: String(error?.message || error).slice(0, 200) };
    }
    return {
      installed: model.installed === true,
      ready: model.ready === true,
      enabled: config?.stream?.enabled === true,
      model: String(model.model || ''),
      dir: String(model.dir || ''),
      missing: Array.isArray(model.missing) ? model.missing : [],
      note: model.installed
        ? 'CPU、0 显存；listen --stream 才启动，60 秒无请求自动停'
        : '未装；运行 install-video-env.mjs --streaming（约 74MB + 2.2MB）',
    };
  }

  /** P54-R11：TTS 只读状态（不请求服务；是否可用等 speak 时才知道）。 */
  function ttsSnapshot(config) {
    const dir = (() => { try { return musicTtsRoot(); } catch { return ''; } })();
    let files = 0;
    try {
      files = fs.readdirSync(dir).filter((name) => name.endsWith('.wav')).length;
    } catch {}
    const usage = readJson(musicUsageFile(), null);
    const base = isPlainObject(usage) ? usage : {};
    return {
      enabled: config?.tts?.enabled === true,
      maxChars: Number(config?.tts?.maxChars) || DEFAULT_MUSIC.tts.maxChars,
      configured: true,
      ready: config?.tts?.enabled === true,
      dir,
      files,
      last: {
        at: Number(base.lastSpeakAt) ? new Date(Number(base.lastSpeakAt)).toISOString() : '',
        ms: Number(base.lastSpeakMs) || 0,
        chars: Number(base.lastSpeakChars) || 0,
        cached: base.lastSpeakCached === true,
      },
      note: config?.tts?.enabled === true
        ? '复用语音页引擎（voxd 8765）；只把文字发过去，音频缓存到音乐根 tts/'
        : '默认关；打开后可把最近一条笔记念出来',
    };
  }

  function findNoteText(sourceId = '') {
    const info = noteRows(NOTES_MAX);
    const wanted = String(sourceId || '').trim();
    const hit = wanted
      ? (info.notes.find((note) => String(note.sourceId || '') === wanted) || info.notes[0])
      : info.notes[0];
    return hit ? { text: String(hit.note || ''), sourceId: String(hit.sourceId || ''), title: String(hit.title || '') } : null;
  }

  /**
   * P54-R11：把一段文字 / 最近一条音乐笔记交给 TTS。
   * 不把 wav 塞进模型上下文；缓存由 voice-tts 内容寻址负责。
   */
  async function speak({ text = '', sourceId = '' } = {}) {
    const resolved = resolveMusic();
    const cfg = resolved.config.tts;
    if (cfg.enabled !== true) {
      return {
        ok: false, code: 'MUSIC_TTS_OFF', error: '念笔记默认关',
        hint: '先在音乐页打开「念给我听（TTS）」并保存',
      };
    }
    let spoken = String(text || '').trim();
    let fromSource = String(sourceId || '').trim();
    let title = '';
    if (!spoken) {
      const note = findNoteText(fromSource);
      if (!note || !note.text.trim()) {
        return { ok: false, code: 'MUSIC_SPEAK_EMPTY', error: '没有可念的笔记', hint: '先在看视频时留一条音乐笔记' };
      }
      spoken = note.text;
      fromSource = note.sourceId;
      title = note.title;
    }
    const maxChars = Math.max(1, Number(cfg.maxChars) || DEFAULT_MUSIC.tts.maxChars);
    const truncated = spoken.length > maxChars;
    if (truncated) spoken = spoken.slice(0, maxChars);
    const outDir = (() => { try { return musicTtsRoot(); } catch { return ''; } })();
    if (!outDir) return { ok: false, code: 'MUSIC_TTS_DIR', error: '没有解析到音乐 TTS 目录', hint: '重启 DSH 后重试' };
    let result;
    try {
      result = await tts.synthesizeToFile({
        text: spoken,
        baseUrl: tts.DEFAULT_BASE_URL,
        outDir,
      });
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      return {
        ok: false, code: 'MUSIC_TTS_DOWN', error: `念笔记失败：${message}`,
        hint: '先去语音页配引擎（voxd 8765 要在跑）；本地/云端 TTS 都行',
      };
    }
    if (!result?.path) return { ok: false, code: 'MUSIC_TTS_DOWN', error: 'TTS 没有返回音频', hint: '看语音服务日志' };
    const file = path.relative(outDir, result.path).split(path.sep).join('/');
    const at = now();
    const usage = readJson(musicUsageFile(), null);
    const base = isPlainObject(usage) ? usage : {};
    try {
      fs.mkdirSync(path.dirname(musicUsageFile()), { recursive: true });
      fs.writeFileSync(musicUsageFile(), `${JSON.stringify({
        ...base, version: 1, speak: (Number(base.speak) || 0) + 1,
        lastSpeakAt: at, lastSpeakMs: Number(result.durationMs) || 0,
        lastSpeakChars: spoken.length, lastSpeakCached: result.cached === true,
      })}\n`, 'utf8');
    } catch {}
    statusCache = { at: 0, value: null };
    return {
      ok: true,
      action: 'speak',
      path: result.path,
      file: `tts/${file}`,
      url: `/music/media?path=${encodeURIComponent(`tts/${file}`)}`,
      durationMs: Math.max(0, Number(result.durationMs) || 0),
      cached: result.cached === true,
      chars: spoken.length,
      truncated,
      sourceId: fromSource,
      title,
    };
  }

  function withAction(result, action) {
    return { ...(result && typeof result === 'object' ? result : {}), action };
  }

  async function testTags() {
    const result = withAction(await video.testMusic(), 'test-tags');
    statusCache = { at: 0, value: null };
    return result;
  }

  async function testIdentify() {
    const result = withAction(await video.testIdentify(), 'test-identify');
    statusCache = { at: 0, value: null };
    return result;
  }

  async function testClap() {
    const result = withAction(await video.testClap(), 'test-clap');
    statusCache = { at: 0, value: null };
    return result;
  }

  function dispose() {
    statusCache = { at: 0, value: null };
  }

  return {
    status,
    saveSettings,
    testTags,
    testIdentify,
    testClap,
    deepStart,
    deepStop,
    deepUnderstand,
    deepFromSource,
    speak,
    notesList,
    recent,
    publicConfig: () => resolveMusic().publicConfig,
    dispose,
    // 给路由/测试用的只读钩子（不是 HTTP 契约）。
    _internal: { resolveMusic, tagSnapshot, noteRows, acoustidStatus, deepListenSnapshot, deepLastSnapshot },
  };
}

// 拷贝一份默认值给页面/测试断言用（避免 import 方误改共享对象）。
export { DEFAULT_MUSIC };
