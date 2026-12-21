/**
 * @file video/asr.mjs
 * @role 本地耳朵的编排层：取音频 → 选 provider（auto/SenseVoice/Qwen）→ 能量 VAD 切句 → 时间轴 → 缓存。
 * @exports ASR_PROVIDERS, ASR_PROVIDER_ALIASES, ASR_MODELS, ASR_WINDOW_SEC, ASR_MAX_QWEN_SEC,
 *          normalizeProvider, providerMeta, chooseProviders, splitBySilence, planSpeechRegions,
 *          transcribe, shouldRunAsr, asrLinesFromResult, ASR_LINES_SOURCE
 * @note `auto`：音乐/唱歌且 Qwen 就绪 → Qwen；说话/未知 → SenseVoice；>10 分钟一律 SenseVoice；
 *       Qwen 失败回 SenseVoice；本地都失败 → `ASR_LOCAL_FAILED`，**绝不偷偷上云**。
 *       `cloud-dashscope` 在 R7 明确返回 `ASR_CLOUD_NOT_READY`（R8 才接）。
 *       返回值统一 `{ok,provider,model,text,segments:[{from,to,text}],lang,ms,cached}`；
 *       时间轴是**相对本次取音频窗口**的（调用方自己加窗口起点）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AUDIO_SAMPLE_RATE, DEFAULT_WINDOW_SEC, extractWav, probeDuration, makeTempDir, cleanupTempDir,
  planChunks,
} from './audio.mjs';
import { wavToFloat32, getSharedSenseVoiceServer } from './asr-sensevoice.mjs';
import { videoPaths } from './store.mjs';
import { sourceIdentity } from './identity.mjs';
import { asrCacheDir, asrCacheKey, readAsrCache, writeAsrCache } from './asr-cache.mjs';
import { QWEN_MODEL, transcribeQwen, qwenHealth } from './asr-qwen.mjs';
import { transcribeCloud, recordCloudUsage, CLOUD_MODEL } from './asr-cloud.mjs';
import { normalizeLanguage, languageSupport } from './asr-language.mjs';

export const ASR_SENSEVOICE_MODEL = 'SenseVoiceSmall-int8';
export const ASR_QWEN_MODEL = QWEN_MODEL;
export const ASR_PROVIDERS = Object.freeze(['auto', 'local-sensevoice', 'local-qwen', 'cloud-dashscope']);
export const ASR_PROVIDER_ALIASES = Object.freeze({
  auto: 'auto',
  sensevoice: 'local-sensevoice',
  'local-sensevoice': 'local-sensevoice',
  sv: 'local-sensevoice',
  qwen: 'local-qwen',
  'local-qwen': 'local-qwen',
  cloud: 'cloud-dashscope',
  dashscope: 'cloud-dashscope',
  'cloud-dashscope': 'cloud-dashscope',
});
export const ASR_MODELS = Object.freeze({
  'local-sensevoice': ASR_SENSEVOICE_MODEL,
  'local-qwen': ASR_QWEN_MODEL,
  'cloud-dashscope': CLOUD_MODEL,
  'local-stream': 'sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23',
});
export const ASR_WINDOW_SEC = DEFAULT_WINDOW_SEC;
export const ASR_MAX_QWEN_SEC = 600;
export const ASR_MAX_SEG_SEC = 30;
export const ASR_MIN_SEG_SEC = 0.6;
export const ASR_VAD_FRAME_MS = 20;
export const ASR_SOURCE_PREFIX = 'asr-';

/** 页面/CLI 的短名 → 计划里的 provider id。非法返回 code/error/hint。 */
export function normalizeProvider(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return { ok: true, provider: 'auto' };
  const provider = ASR_PROVIDER_ALIASES[key];
  if (provider) return { ok: true, provider };
  return {
    ok: false,
    code: 'ASR_PROVIDER_INVALID',
    error: `ASR 引擎不认识：${raw}`,
    hint: '可用 auto / sensevoice / qwen（本地）；云端在 R8 接入',
  };
}

/** provider → 展示信息。 */
export function providerMeta(provider) {
  const id = ASR_PROVIDER_ALIASES[String(provider ?? '').toLowerCase()] || String(provider ?? '');
  return {
    provider: id,
    model: ASR_MODELS[id] || '',
    label: id === 'local-sensevoice' ? 'SenseVoice（本地）'
      : id === 'local-qwen' ? 'Qwen3-ASR（本地）'
        : id === 'local-stream' ? '流式听写（本地）'
          : id === 'local-audiocpp' ? 'Fun-ASR-Nano（本地·audio.cpp）'
            : id === 'cloud-dashscope' ? 'DashScope（云端）'
              : '自动',
  };
}

/**
 * auto 的候选链（纯函数，按偏好排序；真正跑之前还会检查 Qwen/云端是否可用）。
 * `cloud=true` 时云端只排在最后兜底（显式 cloud provider 由调用方直接给 cloud-dashscope）。
 * @returns {string[]}
 */
export function chooseProviders({
  provider = 'auto', contentKind = 'unknown', durationSec = 0, qwenReady = false, cloud = false,
} = {}) {
  const normalized = normalizeProvider(provider);
  if (!normalized.ok) return [];
  const id = normalized.provider;
  if (id !== 'auto') return [id];
  const music = String(contentKind ?? '') === 'music';
  const qwenAllowed = Boolean(qwenReady) && !(Number(durationSec) > ASR_MAX_QWEN_SEC);
  const tail = cloud === true ? ['cloud-dashscope'] : [];
  if (music) return [...(qwenAllowed ? ['local-qwen'] : []), 'local-sensevoice', ...tail];
  // 说话/未知：SenseVoice 优先；Qwen 只作为本地兜底（且不超过 10 分钟）。
  return ['local-sensevoice', 'local-qwen', ...tail];
}

/** 纯 VAD：20ms RMS + 相对阈值 + 静音合并。返回 `{regions,threshold,noiseFloor,peak,speechSec}`。 */
export function splitBySilence(samples, sampleRate = AUDIO_SAMPLE_RATE, {
  frameMs = ASR_VAD_FRAME_MS, minGapSec = 0.35, minSpeechSec = ASR_MIN_SEG_SEC,
  padSec = 0.12, absoluteFloor = 0.003,
} = {}) {
  const rate = Math.max(1000, Number(sampleRate) || AUDIO_SAMPLE_RATE);
  const total = samples?.length ?? 0;
  const duration = total / rate;
  const empty = { regions: [], threshold: 0, noiseFloor: 0, peak: 0, speechSec: 0 };
  if (!(duration > 0.01)) return empty;
  const frame = Math.max(160, Math.round((rate * Math.max(5, Number(frameMs) || ASR_VAD_FRAME_MS)) / 1000));
  const frames = Math.floor(total / frame);
  if (frames < 2) return { ...empty, regions: [{ start: 0, end: duration }], speechSec: duration };
  const rms = new Float64Array(frames);
  for (let i = 0; i < frames; i += 1) {
    let sum = 0;
    const base = i * frame;
    for (let j = 0; j < frame; j += 1) {
      const v = Number(samples[base + j]) || 0;
      sum += v * v;
    }
    rms[i] = Math.sqrt(sum / frame);
  }
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const at = (ratio) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * ratio)))];
  const noiseFloor = at(0.2);
  const peak = at(0.95);
  const threshold = Math.max(absoluteFloor, noiseFloor + Math.max(0.0015, (peak - noiseFloor) * 0.16));
  if (peak < absoluteFloor) return empty;
  const raw = [];
  let start = -1;
  for (let i = 0; i < frames; i += 1) {
    const speech = rms[i] >= threshold;
    if (speech && start < 0) start = i;
    if (!speech && start >= 0) {
      raw.push({ start: (start * frame) / rate, end: (i * frame) / rate });
      start = -1;
    }
  }
  if (start >= 0) raw.push({ start: (start * frame) / rate, end: Math.min(duration, (frames * frame) / rate) });
  const merged = [];
  for (const region of raw) {
    const last = merged[merged.length - 1];
    if (last && region.start - last.end < Math.max(0.05, Number(minGapSec) || 0)) last.end = region.end;
    else merged.push({ ...region });
  }
  const padded = merged
    .map((region) => ({
      start: Math.max(0, region.start - Math.max(0, Number(padSec) || 0)),
      end: Math.min(duration, region.end + Math.max(0, Number(padSec) || 0)),
    }))
    .filter((region) => region.end - region.start >= Math.max(0.1, Number(minSpeechSec) || ASR_MIN_SEG_SEC));
  const speechSec = padded.reduce((sum, region) => sum + (region.end - region.start), 0);
  return { regions: padded, threshold, noiseFloor, peak, speechSec };
}

function splitLongRegion(region, maxSegSec) {
  const span = region.end - region.start;
  const max = Math.max(2, Number(maxSegSec) || ASR_MAX_SEG_SEC);
  if (span <= max + 0.001) return [{ start: region.start, end: region.end }];
  const count = Math.ceil(span / max);
  const step = span / count;
  return Array.from({ length: count }, (_, i) => ({
    start: Number((region.start + i * step).toFixed(3)),
    end: Number((i === count - 1 ? region.end : region.start + (i + 1) * step).toFixed(3)),
  }));
}

/**
 * 切句规划：短音频整段；VAD 找到句间静音就按句；没找到（音乐/纯 BGM）按 30s 窗口。
 * @returns {Array<{start:number,end:number}>}
 */
export function planSpeechRegions(samples, sampleRate = AUDIO_SAMPLE_RATE, {
  vad = true, windowSec = ASR_WINDOW_SEC, maxSegSec = ASR_MAX_SEG_SEC, maxRegions = 48,
} = {}) {
  const rate = Math.max(1000, Number(sampleRate) || AUDIO_SAMPLE_RATE);
  const duration = (samples?.length ?? 0) / rate;
  if (!(duration > 0.01)) return [];
  if (duration <= Math.max(1, Number(windowSec) || ASR_WINDOW_SEC) + 0.01) return [{ start: 0, end: duration }];
  if (!vad) {
    return planChunks({ duration, windowSec, overlapSec: 0 })
      .map((chunk) => ({ start: chunk.start, end: chunk.end }));
  }
  let regions = [];
  const vadOut = splitBySilence(samples, rate);
  // 静音/连续 BGM：VAD 覆盖太少就当整段，再按窗口切。
  if (vadOut.regions.length && vadOut.speechSec >= duration * 0.12) regions = vadOut.regions;
  if (!regions.length) regions = [{ start: 0, end: duration }];
  regions = regions.flatMap((region) => splitLongRegion(region, Math.min(maxSegSec, windowSec)));
  if (regions.length > maxRegions) {
    const merged = regions.slice();
    while (merged.length > maxRegions) {
      let best = 0;
      let bestGap = Infinity;
      for (let i = 1; i < merged.length; i += 1) {
        const gap = merged[i].start - merged[i - 1].end;
        if (gap < bestGap) { bestGap = gap; best = i; }
      }
      merged[best - 1] = { start: merged[best - 1].start, end: merged[best].end };
      merged.splice(best, 1);
    }
    regions = merged;
  }
  return regions
    .filter((region) => region.end - region.start > 0.05)
    .map((region) => ({ start: Number(region.start.toFixed(3)), end: Number(region.end.toFixed(3)) }));
}

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, error, hint, ...extra };
}

function resolveTmpBase() {
  try {
    const dir = videoPaths().tmp;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return os.tmpdir();
  }
}

/** 源身份：本地文件用真实路径 + mtime/size（同名不同文件不会串缓存）。 */
export { sourceIdentity } from './identity.mjs';

function joinTexts(texts) {
  return texts.filter(Boolean).join('');
}

function defaultQwenApi() {
  return { health: qwenHealth, transcribe: transcribeQwen };
}

/**
 * 跑 SenseVoice 常驻 server：16k 整段 → VAD 切句 → 逐句转写，时间轴加回窗口起点。
 * @returns {Promise<object>} 统一结果（窗口相对时间）
 */
async function runSenseVoice(wavPath, {
  deps = {}, root = '', durationSec = 0, vad = true, now = Date.now, log = () => {}, language = 'auto',
} = {}) {
  const started = now();
  let server = deps.sensevoice || null;
  if (!server) {
    try {
      server = await getSharedSenseVoiceServer({ root: root || undefined, language });
    } catch (error) {
      return fail('ASR_UNAVAILABLE', `SenseVoice server 启动失败：${String(error?.message ?? error)}`,
        '运行 node plugins/dsh-genzai-sim-agi/scripts/install-video-env.mjs --check 看缺什么');
    }
  }
  if (!server?.ok) {
    return fail('ASR_UNAVAILABLE', String(server?.error || 'SenseVoice server 不可用'),
      '运行 node plugins/dsh-genzai-sim-agi/scripts/install-video-env.mjs --check；缺二进制就装，不要重复装整个环境');
  }
  let audio;
  try {
    audio = wavToFloat32(fs.readFileSync(wavPath));
  } catch (error) {
    return fail(String(error?.code || 'ASR_BAD_WAV'), `读 WAV 失败：${String(error?.message ?? error)}`, '音频要是 16k 单声道 PCM16 WAV');
  }
  if (audio.sampleRate !== AUDIO_SAMPLE_RATE) {
    return fail('ASR_BAD_SAMPLE_RATE', `需要 16k 单声道 WAV（收到 ${audio.sampleRate}Hz/${audio.channels}ch）`, '先用 audio.extractWav 抽音频');
  }
  const samples = audio.samples;
  const duration = samples.length / audio.sampleRate;
  const regions = planSpeechRegions(samples, audio.sampleRate, { vad, windowSec: ASR_WINDOW_SEC });
  if (!regions.length) return fail('ASR_NO_SPEECH', '没有可识别的音频段');
  const segments = [];
  const texts = [];
  let lang = '';
  let event = '';
  let calls = 0;
  for (const region of regions) {
    const a = Math.max(0, Math.round(region.start * audio.sampleRate));
    const b = Math.min(samples.length, Math.round(region.end * audio.sampleRate));
    if (b - a < Math.round(audio.sampleRate * 0.2)) continue;
    const reply = await server.transcribe(samples.subarray(a, b), audio.sampleRate);
    calls += 1;
    if (!reply?.ok) {
      return fail(String(reply?.code || 'ASR_LOCAL_FAILED'), String(reply?.error || 'SenseVoice 转写失败'),
        '看 <本机路径>；端口 8766 被占用时先停旧的 server');
    }
    const text = String(reply.text ?? '').trim();
    const ts = Array.isArray(reply.timestamps) ? reply.timestamps.map(Number).filter(Number.isFinite) : [];
    if (text) {
      const relStart = ts.length ? Math.max(0, Math.min(region.end - region.start, ts[0])) : 0;
      const relEnd = ts.length ? Math.max(relStart, Math.min(region.end - region.start, ts[ts.length - 1])) : region.end - region.start;
      segments.push({
        from: Number((region.start + relStart).toFixed(3)),
        to: Number((region.start + relEnd).toFixed(3)),
        text,
      });
      texts.push(text);
    }
    if (!lang && reply.lang) lang = String(reply.lang);
    if (!event && reply.event) event = String(reply.event);
  }
  log(`[asr] sensevoice ${regions.length} 段 / ${calls} 次调用`);
  const text = joinTexts(texts);
  return {
    ok: true,
    provider: 'local-sensevoice',
    model: ASR_SENSEVOICE_MODEL,
    text,
    segments,
    lang,
    event,
    ms: Math.max(0, now() - started),
    cached: false,
    durationSec: Number(duration.toFixed(3)) || durationSec,
    regions: regions.length,
  };
}

/** 跑 Qwen：整段单次（音乐/歌词优先），服务端回整段文本，时间轴就是窗口。 */
async function runQwen(wavPath, { deps = {}, root = '', durationSec = 0, language = '', now = Date.now } = {}) {
  const qwen = deps.qwen || defaultQwenApi();
  if (typeof qwen.transcribe !== 'function') return fail('ASR_QWEN_UNAVAILABLE', 'Qwen 适配器不可用');
  const result = await qwen.transcribe({
    wavPath,
    durationSec,
    language: language || '',
    root,
    port: deps.qwenPort,
    fetchImpl: deps.fetchImpl,
    timeoutMs: deps.qwenTimeoutMs,
    now,
  });
  if (!result) return fail('ASR_QWEN_FAILED', 'Qwen 没有返回结果');
  if (result.ok === false) {
    return fail(String(result.code || 'ASR_LOCAL_FAILED'), String(result.error || 'Qwen 转写失败'), String(result.hint || ''));
  }
  return {
    ok: true,
    provider: 'local-qwen',
    model: String(result.model || ASR_QWEN_MODEL),
    text: String(result.text ?? '').trim(),
    segments: Array.isArray(result.segments) ? result.segments : [],
    lang: String(result.lang || ''),
    ms: Math.max(0, Number(result.ms) || (now() - now())),
    cached: false,
    durationSec,
  };
}

/** 跑云端（只在 cloud=true 的兜底或显式 cloud provider 时进入）。 */
async function runCloud(wavPath, {
  deps = {}, durationSec = 0, language = '', now = Date.now,
  cloudKey = '', cloudBaseUrl = '', cloudUsageFile = '', sourceId = '',
} = {}) {
  const cloud = deps.cloud || { transcribe: transcribeCloud };
  if (typeof cloud.transcribe !== 'function') return fail('ASR_CLOUD_UNAVAILABLE', '云端 ASR 适配器不可用');
  const result = await cloud.transcribe({
    wavPath, durationSec, language, key: cloudKey, baseUrl: cloudBaseUrl,
    usageFile: cloudUsageFile, sourceId, env: deps.cloudEnv, fetchImpl: deps.cloudFetchImpl,
    pricePerSec: deps.cloudPricePerSec, now, record: false,
  });
  if (!result) return fail('ASR_CLOUD_FAILED', '云端没有返回结果');
  if (result.ok === false) {
    const code = String(result.code || 'ASR_CLOUD_FAILED');
    // 缺 key / 文件缺失 / 超限不属于“云端调用”，不记失败账。
    if (!['ASR_CLOUD_KEY_MISSING', 'ASR_FILE_MISSING', 'ASR_CLOUD_AUDIO_TOO_LARGE'].includes(code)) {
      recordCloudUsage({ file: cloudUsageFile, ok: false, sourceId, now });
    }
    return fail(code, String(result.error || '云端转写失败'), String(result.hint || ''));
  }
  const seconds = Math.max(0, Number(result.cost?.seconds ?? durationSec) || 0);
  const cny = Math.max(0, Number(result.cost?.cny) || 0);
  recordCloudUsage({ file: cloudUsageFile, ok: true, seconds, cny, sourceId, now });
  return {
    ok: true,
    provider: 'cloud-dashscope',
    model: String(result.model || CLOUD_MODEL),
    text: String(result.text ?? '').trim(),
    segments: Array.isArray(result.segments) ? result.segments : [],
    lang: String(result.lang || ''),
    ms: Math.max(0, Number(result.ms) || (now() - now())),
    cached: false,
    cost: result.cost || null,
    durationSec,
  };
}

/** auto 时 Qwen 是否真的就绪（只有 ready 才用；warming 不阻塞说话路径）。 */
async function qwenReadyForAuto({ deps = {}, root = '' } = {}) {
  if (deps.qwenReady !== undefined) return Boolean(deps.qwenReady);
  const qwen = deps.qwen || defaultQwenApi();
  if (typeof qwen.health !== 'function') return false;
  try {
    const health = await qwen.health({ root, port: deps.qwenPort, fetchImpl: deps.fetchImpl });
    return Boolean(health?.ok && health?.ready);
  } catch {
    return false;
  }
}

/**
 * 统一入口：取音频（或直接给 wavPath）→ 选 provider → 转写 → 缓存。
 *
 * @param {object} opts
 * @param {string} [opts.wavPath] 已抽好的 16k 单声道 wav（给了就不再抽音频）
 * @param {object} [opts.src] 统一片源（`{duration,video:{kind,file|url,headers},meta:*}`）
 * @param {number} [opts.from=0] 取音频起点（秒，源绝对时间）
 * @param {number|null} [opts.to] 取音频终点（秒）
 * @param {string} [opts.provider='auto'] auto/local-sensevoice/local-qwen/cloud-dashscope
 * @param {'music'|'speech'|'unknown'} [opts.contentKind='unknown']
 * @param {string} [opts.language='zh'] 'auto' = 让引擎判断
 * @param {string} [opts.ffmpeg]
 * @param {boolean} [opts.cache=true]
 * @param {string} [opts.cacheDir]
 * @param {string} [opts.root] 视频根（SenseVoice/Qwen 用）
 * @param {object} [opts.deps] 测试注入：{sensevoice,qwen,qwenReady,spawnSyncImpl}
 * @returns {Promise<object>} 统一结果 / `{ok:false,code,error,hint}`
 */
export async function transcribe(opts = {}) {
  const started = Number(opts.now ? opts.now() : Date.now());
  const deps = opts.deps && typeof opts.deps === 'object' ? opts.deps : {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const providerReq = normalizeProvider(opts.provider);
  if (!providerReq.ok) return fail(providerReq.code, providerReq.error, providerReq.hint);
  const requested = providerReq.provider;
  const cloudEnabled = opts.cloud === true;
  const languageReq = normalizeLanguage(opts.language ?? 'zh');
  if (!languageReq.ok) return fail(languageReq.code, languageReq.error, languageReq.hint);
  const language = languageReq.language;
  // 显式 provider：不支持该语言就直接报错，不静默换引擎/降级。
  if (requested !== 'auto') {
    const support = languageSupport(requested, language);
    if (!support.ok) return fail(support.code, support.error, support.hint);
  }
  const from = Math.max(0, Number(opts.from) || 0);
  const to = opts.to == null ? null : Number(opts.to);
  const source = opts.src || null;
  const identity = sourceIdentity(source);
  let durationSec = Math.max(0, Number(opts.durationSec) || Number(source?.duration) || 0);
  let wavPath = opts.wavPath ? path.resolve(String(opts.wavPath)) : '';
  let tempDir = '';
  try {
    if (!wavPath) {
      if (!source) return fail('ASR_NO_AUDIO', '没有音频源（给 src 或 wavPath）');
      const media = source.video || source;
      const tmpBase = resolveTmpBase();
      tempDir = makeTempDir({ baseDir: tmpBase });
      const outPath = path.join(tempDir, 'input.wav');
      const extracted = extractWav({
        src: media, from, to, outPath, ffmpeg: opts.ffmpeg,
        timeoutMs: opts.extractTimeoutMs, spawnSyncImpl: deps.spawnSyncImpl,
      });
      if (!extracted.ok) {
        return fail(extracted.code, extracted.error,
          '检查 ffmpeg 与直链；B站 高清源（--hd/--at/--cell）只有画面，--asr 要用默认 720P 源');
      }
      wavPath = extracted.outPath;
      // 抽出的是窗口音频：时长按窗口算（源总时长只用于自动策略里的 >10 分钟判断）。
      durationSec = to == null
        ? Math.max(0, (Number(source?.duration) || 0) - from)
        : Math.max(0, to - from);
      if (!(durationSec > 0)) durationSec = probeDuration(wavPath, { ffmpeg: opts.ffmpeg, spawnSyncImpl: deps.spawnSyncImpl });
      log(`[asr] 抽出音频 ${(extracted.bytes / 1024).toFixed(0)}KB / ${extracted.ms}ms`);
    }
    if (!(durationSec > 0)) durationSec = probeDuration(wavPath, { ffmpeg: opts.ffmpeg, spawnSyncImpl: deps.spawnSyncImpl });
    if (!(durationSec > 0)) return fail('ASR_PROBE_FAILED', '读不出音频时长', '确认 wav 有音轨');

    const cacheEnabled = opts.cache !== false;
    const cacheDir = opts.cacheDir || asrCacheDir();
    const music = String(opts.contentKind ?? '') === 'music';
    const cloudTail = cloudEnabled ? ['cloud-dashscope'] : [];
    const rawChain = requested === 'auto'
      ? (music ? ['local-qwen', 'local-sensevoice', ...cloudTail] : ['local-sensevoice', 'local-qwen', ...cloudTail])
      : [requested];
    // auto：把不支持该语言的 provider 从候选链里去掉（例如粤语不送云端）；显式 provider 已在上面失败。
    const chain = rawChain.filter((provider) => languageSupport(provider, language).ok);
    if (!chain.length) {
      return fail('ASR_LANGUAGE', `没有支持「${language}」的可用引擎`,
        '粤语/韩语用 SenseVoice 或 Qwen；云端只支持中/英');
    }
    const attempts = [];
    for (const provider of chain) {
      const meta = providerMeta(provider);
      const key = asrCacheKey({
        sourceId: identity.id, sourceStamp: identity.stamp, provider,
        model: meta.model, from, to: to == null ? 0 : to, language,
      });
      if (cacheEnabled) {
        const hit = readAsrCache(key, { dir: cacheDir });
        if (hit.hit) {
          log(`[asr] 缓存命中 ${provider}`);
          return {
            ok: true,
            provider,
            model: String(hit.entry.model || meta.model),
            text: String(hit.entry.text ?? ''),
            segments: Array.isArray(hit.entry.segments) ? hit.entry.segments : [],
            lang: String(hit.entry.lang || ''),
            ms: Math.max(0, Number(hit.entry.ms) || 0),
            cached: true,
            cost: hit.entry.cost || null,
            key,
          };
        }
      }
      let result;
      if (provider === 'local-qwen') {
        if (durationSec > ASR_MAX_QWEN_SEC) {
          attempts.push({ provider, code: 'ASR_TOO_LONG', error: `超过 ${ASR_MAX_QWEN_SEC / 60} 分钟，Qwen 不开` });
          continue;
        }
        if (requested === 'auto') {
          const ready = await qwenReadyForAuto({ deps, root: opts.root || '' });
          if (!ready) {
            attempts.push({ provider, code: 'ASR_QWEN_NOT_READY', error: 'Qwen 边车未就绪（用 SenseVoice）' });
            continue;
          }
        }
        result = await runQwen(wavPath, {
          deps, root: opts.root || '', durationSec, language, now,
        });
      } else if (provider === 'cloud-dashscope') {
        result = await runCloud(wavPath, {
          deps, durationSec, language, now, sourceId: identity.id,
          cloudKey: opts.cloudKey, cloudBaseUrl: opts.cloudBaseUrl, cloudUsageFile: opts.cloudUsageFile,
        });
      } else {
        const support = languageSupport(provider, language);
        result = await runSenseVoice(wavPath, {
          deps, root: opts.root || '', durationSec, vad: opts.vad !== false, now, log,
          language: support.ok ? support.engineCode : 'zh',
        });
      }
      if (result.ok) {
        if (cacheEnabled && String(result.text || '').trim()) {
          writeAsrCache(key, {
            ok: true,
            provider: result.provider,
            model: result.model,
            text: result.text,
            segments: result.segments,
            lang: result.lang,
            ms: result.ms,
            cost: result.cost || null,
            createdAt: new Date(now()).toISOString(),
            source: { id: identity.id, stamp: identity.stamp, from, to: to == null ? 0 : to },
          }, { dir: cacheDir });
        }
        return { ...result, cached: false, key };
      }
      attempts.push({ provider, code: result.code, error: result.error, hint: result.hint });
    }
    const details = attempts.map((item) => `${item.provider}: ${item.code}${item.error ? `（${item.error}）` : ''}`).join('；');
    const cloudAttempt = attempts.find((item) => item.provider === 'cloud-dashscope');
    if (cloudAttempt && cloudAttempt.code === 'ASR_CLOUD_KEY_MISSING') {
      return fail('ASR_CLOUD_KEY_MISSING', `本地识别失败，云端也没有 key：${details}`,
        `配置 ${cloudAttempt.hint || 'GENZAI_ASR_KEY'}`, { attempts });
    }
    if (cloudAttempt) {
      return fail('ASR_ALL_FAILED', `本地和云端都失败：${details}`,
        '云端失败不会静默改本地重试；不想出网就关 cloud；本地环境见 install-video-env --check', { attempts });
    }
    return fail('ASR_LOCAL_FAILED', `本地识别失败：${details || '没有可用 provider'}`,
      'SenseVoice：确认 <本机路径> 环境（install-video-env --check）；Qwen：先起边车。本地失败不会偷偷上云',
      { attempts });
  } finally {
    if (tempDir) {
      cleanupTempDir(tempDir, { baseDir: path.dirname(tempDir), log: () => {} });
    }
    void started;
  }
}

/**
 * pipeline 用：R8 自动听决策。
 * 字幕优先；`--no-asr`/`enabled=false` 关；显式 `--asr` 强制（可越过 autoMaxSec）；
 * 否则 `auto=true` 且窗口 ≤ autoMaxSec 才跑。
 * @param {{force?:boolean, enabled?:boolean, auto?:boolean, autoMaxSec?:number, noAsr?:boolean}} asrOpts
 * @param {{ok?:boolean}} subInfo
 * @param {{durationSec?:number}} [ctx]
 * @returns {{run:boolean, reason:string}}
 */
export function asrDecision(asrOpts = {}, subInfo = null, { durationSec = 0 } = {}) {
  const opts = asrOpts && typeof asrOpts === 'object' ? asrOpts : {};
  if (subInfo && subInfo.ok === true) return { run: false, reason: 'subtitle' };
  if (opts.noAsr === true || opts.enabled === false) return { run: false, reason: 'disabled' };
  if (opts.force === true) return { run: true, reason: 'forced' };
  if (opts.auto !== true) return { run: false, reason: 'auto-off' };
  const limit = Math.max(0, Number(opts.autoMaxSec) || 0);
  if (limit > 0 && Number(durationSec) > limit) return { run: false, reason: 'too-long' };
  return { run: true, reason: 'auto' };
}

/** 旧签名兼容：只回答跑不跑。 */
export function shouldRunAsr(asrOpts = {}, subInfo = null, ctx = {}) {
  return asrDecision(asrOpts, subInfo, ctx).run;
}

/**
 * pipeline 用：把 transcribe() 结果映射成字幕 JSON 同形的行（绝对时间 = 窗口起点 + 段相对时间）。
 * @param {object} result transcribe 返回值
 * @param {{offset?:number}} [opts]
 */
export function asrLinesFromResult(result, { offset = 0 } = {}) {
  const base = Math.max(0, Number(offset) || 0);
  const segments = Array.isArray(result?.segments) ? result.segments : [];
  const lines = segments
    .map((segment) => ({
      from: Number((base + Math.max(0, Number(segment.from) || 0)).toFixed(3)),
      to: Number((base + Math.max(0, Number(segment.to) || 0)).toFixed(3)),
      text: String(segment.text ?? '').trim(),
    }))
    .filter((line) => line.text && line.to >= line.from)
    .sort((a, b) => a.from - b.from);
  return {
    ok: Boolean(result?.ok) && lines.length > 0,
    lines,
    source: `${ASR_SOURCE_PREFIX}${String(result?.provider || 'local-sensevoice').replace(/^local-/, '')}`,
    provider: result?.provider || '',
    model: result?.model || '',
    ms: Math.max(0, Number(result?.ms) || 0),
    cached: result?.cached === true,
    lang: result?.lang || '',
    error: result?.ok === false ? String(result.error || '') : (lines.length ? '' : '没有识别到台词'),
    code: result?.ok === false ? String(result.code || 'ASR_LOCAL_FAILED') : (lines.length ? '' : 'ASR_EMPTY'),
  };
}
