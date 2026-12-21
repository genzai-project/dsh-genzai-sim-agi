/**
 * @file video/music.mjs
 * @role 音乐标签（R9）：边车 `/music/tags`（librosa：BPM/调性/响度/人声频带）+ 可选 `/music/clap`
 *       语义标签 + SenseVoice 事件（BGM/唱歌/掌声/笑声，只作辅助）；统一 schema + 缓存 + 人声分离。
 * @exports MUSIC_CACHE_VERSION, MUSIC_MODEL, MUSIC_TIMEOUT_MS, CLAP_TIMEOUT_MS, DEMUCS_TIMEOUT_MS,
 *          musicCacheKey, musicCacheFile, readMusicCache, writeMusicCache,
 *          sidecarPost, analyzeMusic, separateVocals
 * @note 标签失败不落盘（避免把“没跑成”固化成缓存）；CLAP 缺失/失败同样不缓存（权重装好后重试即可）。
 *       SenseVoice 的 event 区分度弱（R1 三条样片都回 BGM），**不单独判定唱/说**，只写进 events[]。
 *       临时 wav / Demucs 人声都在 `data/video/tmp/` 或 `<视频根>/tmp`，用完清；删前打印并断言 `genzai-*`。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  QWEN_PORT, qwenHealth, qwenPaths, readSidecarToken, redactMessage, stageWavForSidecar,
} from './asr-qwen.mjs';
import {
  cleanupTempDir, extractWav, makeTempDir, probeDuration,
} from './audio.mjs';
import {
  safeFileId, musicTagsRoot, videoTmpRoot,
} from './store.mjs';import { videoRoot } from './models.mjs';
import { ffmpegPath } from '../ffmpeg.mjs';
import { sourceIdentity, wavIdentity } from './identity.mjs';
import { transcribe } from './asr.mjs';
import {
  MUSIC_LABEL_PROMPTS, aggregateClapLabels, normalizeLabelGroups,
} from './music-labels.mjs';

export const MUSIC_MODEL = 'librosa';
export const MUSIC_CACHE_VERSION = 1;
export const MUSIC_TIMEOUT_MS = 120000;
export const CLAP_TIMEOUT_MS = 120000;
export const DEMUCS_TIMEOUT_MS = 300000;
export const MUSIC_SAMPLE_RATE = 16000;

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function round3(value) {
  return Number(Number(value || 0).toFixed(3));
}

function failure(code, error, hint = '', extra = {}) {
  return { ok: false, code, error, hint, ...extra };
}

function fetchErrorText(error) {
  return String(error?.name === 'TimeoutError' || error?.name === 'AbortError'
    ? '请求超时'
    : (error?.message || error || ''));
}

function isConnRefused(text) {
  return /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|socket hang up/i.test(String(text ?? ''));
}

function timeoutSignal(ms) {
  const value = Math.max(1000, Number(ms) || MUSIC_TIMEOUT_MS);
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(value) : undefined;
}

/** 是否为 `genzai-*` 临时目录（递归删除前的唯一断言）。 */
function isGenzaiDir(dir, base) {
  const target = path.resolve(String(dir || ''));
  const root = path.resolve(String(base || ''));
  if (!target || target === root) return false;
  if (!path.basename(target).startsWith('genzai-')) return false;
  return target.startsWith(`${root}${path.sep}`);
}

function removeGenzaiDir(dir, base, { log = console.log } = {}) {
  if (!isGenzaiDir(dir, base)) return { ok: false, error: `拒绝删除非临时目录：${dir}` };
  try {
    log(`将删除：${dir}`);
    fs.rmSync(String(dir), { recursive: true, force: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) };
  }
}

// ── 缓存 ──────────────────────────────────────────────────────────────────
/** 标签缓存 key = sha1(源 + 窗口 + 模型组合)；源身份由 identity.mjs 统一。 */
export function musicCacheKey({
  sourceId = '', sourceStamp = '', from = 0, to = 0, withClap = false, withEvents = true,
} = {}) {
  const payload = JSON.stringify({
    v: MUSIC_CACHE_VERSION,
    sourceId: String(sourceId ?? ''),
    sourceStamp: String(sourceStamp ?? ''),
    from: round3(from),
    to: round3(to),
    model: `${MUSIC_MODEL}${withClap ? '+clap' : ''}${withEvents ? '+events' : ''}`,
  });
  return crypto.createHash('sha1').update(payload).digest('hex');
}

export function musicCacheFile(key, { dir = '' } = {}) {
  const root = dir ? path.resolve(String(dir)) : musicTagsRoot();
  return path.join(root, `${String(key ?? '')}.json`);
}

/** 读标签缓存；形状不对/损坏视为 miss（不抛）。 */
export function readMusicCache(key, { dir = '', now = Date.now } = {}) {
  const file = musicCacheFile(key, { dir });
  if (!/^[0-9a-f]{40}$/i.test(String(key ?? ''))) return { hit: false, file, error: '缓存 key 不是 sha1' };
  let entry = null;
  try {
    entry = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    return { hit: false, file, error: error?.code === 'ENOENT' ? '' : '缓存读取/解析失败' };
  }
  if (!entry || entry.v !== MUSIC_CACHE_VERSION || typeof entry.bpm !== 'number' || typeof entry.key !== 'string') {
    return { hit: false, file, corrupt: true, error: '缓存形状不对' };
  }
  return { hit: true, file, entry, ageMs: Math.max(0, now() - Date.parse(String(entry.createdAt || ''))) };
}

/** 写标签缓存（失败不抛；返回 ok:false 由调用方忽略）。 */
export function writeMusicCache(key, result, { dir = '', now = Date.now } = {}) {
  const file = musicCacheFile(key, { dir });
  const groups = normalizeLabelGroups(result);
  const entry = {
    v: MUSIC_CACHE_VERSION,
    createdAt: new Date(now()).toISOString(),
    bpm: asNumber(result?.bpm, 0),
    key: String(result?.key || ''),
    loudness: result?.loudness ?? null,
    voice: result?.voice ?? null,
    duration: asNumber(result?.duration, 0),
    events: Array.isArray(result?.events) ? result.events : [],
    labels: Array.isArray(result?.labels) ? result.labels : [],
    emotion: groups.emotion,
    instruments: groups.instruments,
    genre: groups.genre,
    scene: groups.scene,
    source: String(result?.source || MUSIC_MODEL),
    models: result?.models || {},
    clap: result?.clap || { ok: false, ready: false, code: '', error: '', labels: [] },
    event: result?.event || { ok: false, value: '', provider: '', model: '', ms: 0 },
    notes: Array.isArray(result?.notes) ? result.notes : [],
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
    return { ok: true, file };
  } catch (error) {
    return { ok: false, file, error: String(error?.message ?? error) };
  }
}

// ── 边车 ──────────────────────────────────────────────────────────────────
/**
 * 调边车 POST（token 只在请求头；失败统一 code/error/hint，不抛）。
 * @returns {Promise<{ok:true,status:number,body:object,ms:number}
 *          |{ok:false,status:number,body:object|null,code:string,error:string,hint:string}>}
 */
export async function sidecarPost({
  pathname = '', body = {}, root = '', port = QWEN_PORT, fetchImpl = globalThis.fetch,
  timeoutMs = MUSIC_TIMEOUT_MS, token = '', now = Date.now,
} = {}) {
  const started = now();
  const authToken = String(token || readSidecarToken(qwenPaths({ root }).tokenFile));
  if (!authToken) {
    return failure('MUSIC_SIDECAR_DOWN', '边车还没启动（没有 token 文件）',
      '先运行 node plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs start（或视频页「启动边车」）', { status: 0 });
  }
  if (typeof fetchImpl !== 'function') return failure('MUSIC_NO_FETCH', '当前 Node 没有 fetch', '', { status: 0 });
  let res = null;
  let payload = null;
  try {
    res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_PORT}${pathname}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${authToken}` },
      body: JSON.stringify(body),
      signal: timeoutSignal(timeoutMs),
    });
    try { payload = await res.json(); } catch {}
  } catch (error) {
    const raw = fetchErrorText(error);
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return failure(
      timedOut ? 'MUSIC_TIMEOUT' : isConnRefused(raw) ? 'MUSIC_SIDECAR_DOWN' : 'MUSIC_SIDECAR_FAILED',
      timedOut ? `边车 ${Math.round(timeoutMs / 1000)} 秒没响应` : redactMessage(raw, authToken),
      timedOut ? '长音频/首次加载会慢；看边车日志确认没卡住' : '先确认边车在跑：node .../video-sidecar.mjs status',
      { status: 0 },
    );
  }
  const status = Number(res.status) || 0;
  const ms = Math.max(0, now() - started);
  if (status === 401 || payload?.code === 'SIDECAR_TOKEN_REQUIRED') {
    return failure('MUSIC_SIDECAR_TOKEN', '边车 token 不匹配', '重启边车会复用 server/token；不要手删 token 文件', { status, body: payload });
  }
  if (!res.ok || !payload || payload.ok === false) {
    const code = String(payload?.code || (status >= 500 ? 'MUSIC_SIDECAR_FAILED' : `MUSIC_HTTP_${status}`));
    return {
      ok: false,
      status,
      body: payload,
      code,
      error: redactMessage(payload?.error || `边车 ${pathname} HTTP ${status}`, authToken).slice(0, 400),
      hint: String(payload?.hint || '看 <本机路径> 最后几行').slice(0, 400),
      ms,
    };
  }
  return { ok: true, status, body: payload, ms };
}

/** 轻量健康：边车在线 + music/demucs 就绪位（2.5s 超时）。 */
async function musicHealth({ root = '', port = QWEN_PORT, fetchImpl = globalThis.fetch } = {}) {
  try {
    return await qwenHealth({ root, port, fetchImpl, timeoutMs: 2500 });
  } catch (error) {
    return { ok: false, ready: false, warming: false, body: null, error: String(error?.message ?? error), code: 'MUSIC_SIDECAR_DOWN', hint: '' };
  }
}

function clapUnavailable(health) {
  const music = health?.body?.music ?? {};
  if (music.clapCheckpoint !== true) {
    return {
      ok: false,
      ready: false,
      code: 'CLAP_CKPT_MISSING',
      error: 'CLAP 权重还没下载（transformers 原生约 586MB，可选）',
      hint: '运行 node plugins/dsh-genzai-sim-agi/scripts/install-video-env.mjs --only music --with-clap-model；不影响 BPM/调性/人声',
    };
  }
  return {
    ok: false,
    ready: false,
    code: 'CLAP_UNAVAILABLE',
    error: String(music.clapError || 'CLAP 运行时未就绪（transformers/ClapModel 或旧 laion-clap）'),
    hint: '可选能力；不影响 librosa 标签与识曲',
  };
}

/**
 * 音乐标签主入口：/music/tags →（可选）/music/clap →（默认）SenseVoice 事件，合并成统一 schema。
 *
 * @param {object} opts
 * @param {object} [opts.source] 统一片源（`{id,duration,video:{kind,url|file,headers}}`）
 * @param {string} [opts.wav] 已抽好的 wav（给了就不再抽；CLI 会先抽一次复用）
 * @param {number} [opts.from=0] 窗口起点（秒）
 * @param {number|null} [opts.to=null] 窗口终点（秒）
 * @param {boolean} [opts.withClap=false] 调 CLAP 语义标签（权重缺失时给可读缺项，不报错）
 * @param {boolean} [opts.events=true] 用 SenseVoice 事件做辅助
 * @returns {Promise<object>} `{ok,bpm,key,loudness,voice,events[],labels[],source,ms,cached,...}`
 */
export async function analyzeMusic({
  source = null, wav = '', from = 0, to = null, withClap = false, events = true,
  env = process.env, root = '', port = QWEN_PORT, ffmpeg = '', cache = true, cacheDir = '',
  fetchImpl = globalThis.fetch, timeoutMs = MUSIC_TIMEOUT_MS, clapTimeoutMs = CLAP_TIMEOUT_MS,
  now = Date.now, deps = {},
} = {}) {
  const started = now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  // 直接吃 wav 的调用方（宿主/脚本）不一定传 ffmpeg：跟 CLI 一样走 ffmpeg.mjs 的定位顺序。
  const ffmpegBin = String(ffmpeg || '') || (() => {
    try { return ffmpegPath() || ''; } catch { return ''; }
  })();
  const withEvents = events !== false;
  const healthImpl = deps.musicHealth || musicHealth;
  const postImpl = deps.sidecarPost || sidecarPost;
  const transcribeImpl = deps.transcribe || transcribe;
  const extractImpl = deps.extractWav || extractWav;
  const probeImpl = deps.probeDuration || probeDuration;
  const identity = source ? sourceIdentity(source) : (wav ? wavIdentity(wav) : { id: '', stamp: '' });
  const key = musicCacheKey({
    sourceId: identity.id, sourceStamp: identity.stamp, from, to, withClap, withEvents,
  });
  if (cache && !deps.noCache) {
    const hit = readMusicCache(key, { dir: cacheDir, now });
    if (hit.hit) {
      log('[music] 缓存命中');
      const groups = normalizeLabelGroups(hit.entry);
      // 旧缓存没有 emotion/instruments/genre/scene：给空数组，页面显示「未下载/还没跑」，
      // 不因为缺字段报错；CLAP 缺项不应让 BPM/调性缓存失效。
      return {
        ...hit.entry,
        emotion: groups.emotion,
        instruments: groups.instruments,
        genre: groups.genre,
        scene: groups.scene,
        ok: true,
        cached: true,
        ms: 0,
      };
    }
  }
  let wavPath = wav ? path.resolve(String(wav)) : '';
  let tempDir = '';
  let staged = null;
  let duration = 0;
  try {
    if (!wavPath) {
      if (!source) return failure('MUSIC_NO_AUDIO', '没有音频源（给 src 或 wav）', '');
      const media = source.video || source;
      const base = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
      tempDir = (deps.makeTempDir || makeTempDir)({ baseDir: base || undefined, prefix: 'genzai-music-' });
      const outPath = path.join(tempDir, 'input.wav');
      const extracted = extractImpl({
        src: media, from, to, outPath, ffmpeg: ffmpegBin,
        timeoutMs: deps.extractTimeoutMs, spawnSyncImpl: deps.spawnSyncImpl,
      });
      if (!extracted?.ok) return failure(extracted?.code || 'MUSIC_AUDIO_FAILED', extracted?.error || '抽音频失败', '检查 ffmpeg/片源');
      wavPath = extracted.outPath;
    }
    duration = probeImpl(wavPath, { ffmpeg: ffmpegBin, spawnSyncImpl: deps.probeSpawnSync });
    if (!(duration > 0)) return failure('MUSIC_PROBE_FAILED', '读不出音频时长', '确认音频有声音');
    staged = (deps.stageWav || stageWavForSidecar)(wavPath, { root });
    if (!staged?.ok) return failure(staged?.code || 'MUSIC_STAGE_FAILED', staged?.error || '音频没落进边车允许根', '确认视频根 tmp 可写');
    const health = await healthImpl({ root, port, fetchImpl });
    if (!health?.ok) {
      return failure('MUSIC_SIDECAR_DOWN', String(health?.error || '边车没在跑'),
        '先运行 node plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs start（或视频页「启动边车」）');
    }
    if (health.body?.music?.librosa === false) {
      return failure('MUSIC_UNAVAILABLE', '边车里的 librosa 不可用',
        '运行 node scripts/install-video-env.mjs --only music');
    }
    const tags = await postImpl({
      pathname: '/music/tags', body: { wav_path: staged.file }, root, port, fetchImpl, timeoutMs, now,
    });
    if (!tags.ok) {
      return failure(String(tags.code || 'MUSIC_FAILED'), String(tags.error || '音乐标签失败'), String(tags.hint || ''),
        { duration: round3(duration) });
    }
    const notes = [];
    let clap = { ok: false, ready: false, code: '', error: '', labels: [], engine: '' };
    if (withClap) {
      if (health.body?.music?.clap !== true || health.body?.music?.clapCheckpoint !== true) {
        // 权重缺失时不要调 /music/clap（边车会 503），直接给可读缺项。
        clap = { ...clapUnavailable(health), labels: [], engine: '' };
      } else {
        const reply = await postImpl({
          pathname: '/music/clap',
          body: { wav_path: staged.file, labels: MUSIC_LABEL_PROMPTS },
          root, port, fetchImpl,
          timeoutMs: clapTimeoutMs, now,
        });
        if (reply.ok) {
          clap = {
            ok: true,
            ready: true,
            labels: (Array.isArray(reply.body?.labels) ? reply.body.labels : [])
              .map((item) => ({ label: String(item?.label ?? ''), score: asNumber(item?.score, 0) }))
              .filter((item) => item.label),
            engine: String(reply.body?.engine || health.body?.music?.clapKind || 'clap'),
          };
        } else {
          clap = { ok: false, ready: false, code: String(reply.code || 'CLAP_FAILED'), error: String(reply.error || 'CLAP 失败'), labels: [], engine: '' };
        }
      }
      if (!clap.ok) notes.push(`CLAP 可选未就绪（${clap.code || 'CLAP_OFF'}）：${clap.error}`);
    }
    const tagGroups = aggregateClapLabels(clap.labels);
    let event = { ok: false, value: '', provider: '', model: '', ms: 0, code: '', error: '' };
    if (withEvents) {
      try {
        const result = await transcribeImpl({
          wavPath: staged.file,
          durationSec: duration,
          provider: deps.sensevoiceProvider || 'local-sensevoice',
          contentKind: 'music',
          language: 'auto',
          ffmpeg: ffmpegBin,
          cache: false,
          root,
          now,
          deps: deps.asrDeps,
        });
        if (result?.ok) {
          event = {
            ok: true,
            value: String(result.event || ''),
            provider: String(result.provider || 'local-sensevoice'),
            model: String(result.model || ''),
            ms: Math.max(0, Number(result.ms) || 0),
          };
        } else {
          event = {
            ok: false, value: '', provider: '', model: '', ms: 0,
            code: String(result?.code || 'ASR_LOCAL_FAILED'), error: String(result?.error || 'SenseVoice 事件不可用'),
          };
          notes.push(`SenseVoice 事件不可用：${event.code}`);
        }
      } catch (error) {
        event = { ok: false, value: '', provider: '', model: '', ms: 0, code: 'ASR_LOCAL_FAILED', error: String(error?.message ?? error) };
        notes.push('SenseVoice 事件不可用');
      }
    }
    const labels = clap.ok ? clap.labels : [];
    const result = {
      ok: true,
      bpm: asNumber(tags.body?.bpm, 0),
      key: String(tags.body?.key || ''),
      loudness: tags.body?.loudness ?? null,
      voice: tags.body?.voice ?? null,
      duration: round3(tags.body?.duration ?? duration),
      events: event.value ? [event.value] : [],
      labels,
      // P54-R10：四组零样本标签（每组 top3；CLAP 未就绪时全空，不影响 BPM/调性/人声）。
      emotion: tagGroups.emotion,
      instruments: tagGroups.instruments,
      genre: tagGroups.genre,
      scene: tagGroups.scene,
      source: String(tags.body?.source || MUSIC_MODEL),
      models: {
        tags: String(tags.body?.source || MUSIC_MODEL),
        clap: withClap ? (clap.ok ? String(clap.engine || 'clap') : String(clap.code || '')) : '',
        events: event.ok ? String(event.model || event.provider) : '',
      },
      clap: { ok: clap.ok, ready: clap.ready === true, engine: clap.engine || '', code: clap.code || '', error: clap.error || '', labels },
      event,
      notes,
      ms: Math.max(0, now() - started),
      cached: false,
    };
    // 失败/缺项不落盘：CLAP 缺失时缓存命中后会永远看不到权重已装好。
    const cacheable = !withClap || clap.ok;
    if (cache && cacheable) writeMusicCache(key, result, { dir: cacheDir, now });
    return result;
  } finally {
    if (staged?.staged) {
      try { fs.rmSync(staged.file, { force: true }); } catch {}
    }
    if (tempDir) cleanupTempDir(tempDir, { baseDir: path.dirname(tempDir), log: () => {} });
  }
}

/**
 * Demucs 人声分离（按需）。边车输出必须落在 `<视频根>/tmp`，再把 vocals 复制到
 * `data/video/tmp/genzai-vocals-*`（默认），临时目录用完由调用方清理。
 * @returns {Promise<{ok:true,vocalsPath:string,ms:number,sidecarMs:number}
 *          |{ok:false,code:string,error:string,hint:string}>}
 */
export async function separateVocals({
  wav = '', outDir = '', env = process.env, root = '', port = QWEN_PORT,
  fetchImpl = globalThis.fetch, timeoutMs = DEMUCS_TIMEOUT_MS, now = Date.now,
  deps = {}, log = console.log,
} = {}) {
  const started = now();
  const postImpl = deps.sidecarPost || sidecarPost;
  const file = path.resolve(String(wav ?? ''));
  if (!file || !fs.existsSync(file)) return failure('DEMUCS_FILE_MISSING', '找不到音频文件', '先抽 16k wav');
  const sidecarRoot = path.resolve(String(root || videoRoot()));
  const sidecarTmp = path.join(sidecarRoot, 'tmp');
  const staged = (deps.stageWav || stageWavForSidecar)(file, { root: sidecarRoot });
  if (!staged?.ok) return failure(staged?.code || 'DEMUCS_STAGE_FAILED', staged?.error || '音频没落进边车允许根', '确认视频根 tmp 可写');
  const outName = `genzai-demucs-${process.pid}-${now()}-${safeFileId(file, { max: 24 })}`;
  const sidecarOut = path.join(sidecarTmp, outName);
  let targetDir = '';
  const cleanup = () => {
    if (staged.staged) {
      try { fs.rmSync(staged.file, { force: true }); } catch {}
    }
    removeGenzaiDir(sidecarOut, sidecarTmp, { log });
  };
  try {
    const reply = await postImpl({
      pathname: '/demucs',
      body: { wav_path: staged.file, out_dir: sidecarOut },
      root: sidecarRoot, port, fetchImpl, timeoutMs, now,
    });
    if (!reply.ok) {
      return failure(String(reply.code || 'DEMUCS_FAILED'), String(reply.error || 'Demucs 分离失败'),
        String(reply.hint || 'Demucs 首次会加载 htdemucs 权重；看边车日志'), { status: reply.status || 0 });
    }
    const vocalsPath = String(reply.body?.vocalsPath || '');
    if (!vocalsPath || !fs.existsSync(vocalsPath)) {
      return failure('DEMUCS_NO_VOCALS', 'Demucs 没返回人声文件', '看边车日志');
    }
    const dataTmp = (() => { try { return videoTmpRoot(); } catch { return ''; } })();
    // 注意：path.resolve('') 会返回 cwd，不能拿它当“没给 outDir”的判据。
    targetDir = String(outDir || '').trim() ? path.resolve(String(outDir)) : '';
    if (!targetDir) {
      targetDir = path.join(dataTmp, `genzai-vocals-${process.pid}-${now()}-${safeFileId(file, { max: 24 })}`);
    }
    const allowed = [dataTmp, sidecarTmp].filter(Boolean).map((item) => path.resolve(item));
    const inside = allowed.some((base) => path.resolve(targetDir).startsWith(`${base}${path.sep}`));
    if (!inside || !path.basename(targetDir).startsWith('genzai-')) {
      return failure('DEMUCS_PATH_DENIED', '人声输出目录越界（只允许 data/video/tmp 或视频根 tmp 下的 genzai-*）', '');
    }
    fs.mkdirSync(targetDir, { recursive: true });
    const targetFile = path.join(targetDir, 'vocals.wav');
    fs.copyFileSync(vocalsPath, targetFile);
    const sidecarMs = Math.max(0, Number(reply.body?.ms) || 0);
    return { ok: true, vocalsPath: targetFile, ms: Math.max(0, now() - started), sidecarMs };
  } catch (error) {
    return failure('DEMUCS_FAILED', String(error?.message ?? error).slice(0, 400), '看边车日志');
  } finally {
    cleanup();
  }
}
