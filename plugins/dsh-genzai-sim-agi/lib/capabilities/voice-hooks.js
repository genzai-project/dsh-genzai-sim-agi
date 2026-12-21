/**
 * @file lib/capabilities/voice-hooks.js
 * @role P76-S5 发声（speak）适配器宿主钩子：本地 VoxCPM2 + 云端 MiniMax T2A v2（主）+ 火山引擎声音复刻 2.0（备选）。
 * @exports VOICE_ADAPTER_IDS, createVoiceHooks, MINIMAX_TTS_URL, MINIMAX_TTS_MODELS, MINIMAX_DEFAULT_VOICE,
 *          MINIMAX_LANGUAGE_BOOST, VOLC_TTS_MODEL_ID, VOLC_TTS_UNIT_PRICE_MICROS, estimateMinimaxMicros,
 *          buildMinimaxTtsBody, parseMinimaxTtsResponse, mapMinimaxErrorCode
 * @note 本地免费、不出网；云端付费适配器只在“主人显式选择 + 已启用 + 三档额度足 + 主人来源”时才会被内核调用 execute。
 *       凭据只用宿主 resolveSecret（DSH 凭据引用 MINIMAX_API_KEY）或火山备选的本机 DPAPI 加密配置（<DATA_HOME>/state/voice-cloud.json，经发声页主人配置接口保存，与 QQ/微信旧发送链路同一份）；日志/错误/返回不回显密钥。
 *       Python/Node 侧没有任何自动重试：失败按契约披露/结算；不自动发送（结果只给主循环/页面）。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {
  resolveVoicePaths, readVoiceStackStatus, synthesizeVoxCpm2, VOICE_LOCAL_ADAPTER_IDS, VOXCPM2_MODEL_ID, VOICE_VERIFICATION, parseWavInfo,
} from './voice-local.js';
import {
  SONG_ADAPTER_IDS, ACESTEP_MODEL_ID, ACESTEP_DEFAULT_DURATION_SEC, readSongStackStatus, synthesizeAceStep,
} from './voice-song.js';
import { withTempDir, storeArtifact } from './audio-media.js';
import { buildVolcRequest, parseVolcStream, pcmToWav, DEFAULT_RESOURCE } from '../../../../src/voice-volcengine.js';
import { readVoiceCloudSettings, voiceCloudFile } from '../../../../src/voice-cloud-config.js';

export const VOICE_ADAPTER_IDS = Object.freeze({
  local: VOICE_LOCAL_ADAPTER_IDS.speak,
  minimax: VOICE_LOCAL_ADAPTER_IDS.minimax,
  volcengine: VOICE_LOCAL_ADAPTER_IDS.volcengine,
  // P76-S5 D1：本地歌曲/纯音乐生成（ACE-Step 1.5 Turbo，仅 song；不是 sing）。
  song: SONG_ADAPTER_IDS.song,
});

// ── 云端常量（官方公开文档核实于 2026-12-20；见 _work/P76/s5/R15.md）──────────────────────────
export const MINIMAX_TTS_URL = 'https://api.minimax.cn/v1/t2a_v2';
export const MINIMAX_DEFAULT_VOICE = 'male-qn-qingse';
/** 单位：微元 / 计费字符（1 元 = 1,000,000 微元）。3.50 元/万字符 = 350 微元/字符；2.00 元/万字符 = 200。 */
export const MINIMAX_TTS_MODELS = Object.freeze({
  'speech-2.8-hd': Object.freeze({ unitPriceMicros: 350, label: 'MiniMax speech-2.8-hd' }),
  'speech-2.8-turbo': Object.freeze({ unitPriceMicros: 200, label: 'MiniMax speech-2.8-turbo' }),
});
/** 适配器的语言入参 → 官方 language_boost 枚举（只列已核实可用的常用项）。 */
export const MINIMAX_LANGUAGE_BOOST = Object.freeze({ zh: 'Chinese', en: 'English', yue: 'Chinese,Yue', ja: 'Japanese', ko: 'Korean', auto: 'auto' });
export const VOLC_TTS_MODEL_ID = 'volc-seed-icl-2.0';
/** 豆包声音复刻模型 2.0 后付费 API 调用 3 元/万字符 = 300 微元/字符（官方价目页）。 */
export const VOLC_TTS_UNIT_PRICE_MICROS = 300;
export const VOLC_TTS_MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const MAX_CLOUD_INPUT_CHARS = 3000;

function capError(code, message, hint = '', extra = {}) {
  const e = new Error(String(message || code).slice(0, 220));
  e.__capability = true;
  e.code = code;
  if (hint) e.hint = String(hint).slice(0, 220);
  Object.assign(e, extra);
  return e;
}

function failReturned(error, { defaultCharged = undefined } = {}) {
  const e = error && error.__capability === true ? error : null;
  const charged = e && e.charged === false ? false : defaultCharged;
  if (e) {
    return {
      status: 'failed', ...(charged === false ? { charged: false } : {}),
      error: {
        __capability: true, code: e.code, message: String(e.message || e.code).slice(0, 240), error: String(e.message || e.code).slice(0, 240),
        hint: String(e.hint || '').slice(0, 240) || undefined, retryable: typeof e.retryable === 'boolean' ? e.retryable : undefined,
        ...(e.details && typeof e.details === 'object' ? { details: e.details } : {}),
      },
    };
  }
  return {
    status: 'failed', ...(charged === false ? { charged: false } : {}),
    error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '发声适配器失败（脱敏）', hint: '稍后重试，或查看发声状态后换本地/其他适配器' },
  };
}

function stripped(result) {
  if (!result || typeof result !== 'object') return result;
  const { _meta, ...rest } = result;
  return rest;
}

/** 计费字符上界：官方口径「汉字 2 字符，其余 1 字符」；按 UTF-16 长度 ×2 取最坏上界（估高不估低）。 */
export function estimateMinimaxMicros(text, model) {
  const rate = MINIMAX_TTS_MODELS[String(model || '')];
  const qty = Math.max(1, String(text ?? '').length * 2);
  if (!rate) return { ok: false, quantity: 0, unit: 'char', estimateMicros: 0 };
  return { ok: true, quantity: qty, unit: 'char', estimateMicros: qty * rate.unitPriceMicros };
}

/** 构造 MiniMax T2A v2 请求体（纯函数；不含密钥）。 */
export function buildMinimaxTtsBody({ model, text, voice = '', speed = 1, language = '' } = {}) {
  const textValue = String(text ?? '').trim();
  const body = {
    model: String(model || ''),
    text: textValue,
    stream: false,
    output_format: 'hex',
    voice_setting: {
      voice_id: String(voice || '').trim() || MINIMAX_DEFAULT_VOICE,
      speed: Number(speed) || 1,
      vol: 1,
      pitch: 0,
    },
    audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'wav', channel: 1 },
    subtitle_enable: false,
  };
  const boost = MINIMAX_LANGUAGE_BOOST[String(language || '').trim().toLowerCase()];
  if (boost) body.language_boost = boost;
  return body;
}

/** base_resp.status_code → 统一能力错误（只带安全字段）。 */
export function mapMinimaxErrorCode(code, statusMsg = '') {
  const c = Number(code);
  if (c === 1002 || c === 1039) return capError('CAPABILITY_RATE_LIMITED', 'MiniMax 云端语音限流（请稍后再试或改用本地说话）', '稍后再试或换本地免费说话；不要自动循环重试', { retryable: true, details: { providerCode: c } });
  if (c === 1004) return capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音鉴权失败（凭据无效、未开通语音合成或账号不可用）', '请主人到 MiniMax 开放平台确认 MINIMAX_API_KEY 对应账号的语音合成开通/余额；不要把密钥贴进对话', { retryable: false, details: { providerCode: c } });
  if (c === 1001) return capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音合成超时（供应商返回 1001）', '稍后重试或改用本地免费说话', { retryable: true, details: { providerCode: c } });
  if (c === 1042) return capError('CAPABILITY_INVALID_ARGS', 'MiniMax 云端语音拒绝：文本非法字符超过 10%', '清理控制字符后重试', { details: { providerCode: c } });
  if (c === 2013) return capError('CAPABILITY_INVALID_ARGS', 'MiniMax 云端语音拒绝：参数不被支持（如音色不存在、模型/参数不匹配）', '检查 voice/model/speed/language 是否为官方支持值', { details: { providerCode: c } });
  void statusMsg;
  return capError('CAPABILITY_PROVIDER_ERROR', `MiniMax 云端语音返回错误（供应商码 ${Number.isFinite(c) ? c : '未知'}；原始消息已脱敏）`, '稍后重试或改用本地免费说话', { retryable: false, details: { providerCode: Number.isFinite(c) ? c : null } });
}

/** 解析 MiniMax 非流式响应（纯函数）：hex 音频 → Buffer + 时长 + 计费用量。 */
export function parseMinimaxTtsResponse(json) {
  if (!json || typeof json !== 'object') throw capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音返回不是 JSON 对象', '稍后重试或改用本地免费说话', { retryable: true });
  const br = json.base_resp && typeof json.base_resp === 'object' ? json.base_resp : null;
  if (!br || !Number.isFinite(Number(br.status_code))) throw capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音返回缺少 base_resp（响应不完整）', '稍后重试或改用本地免费说话', { retryable: true });
  const code = Number(br.status_code);
  if (code !== 0) throw mapMinimaxErrorCode(code, String(br.status_msg || ''));
  const hex = json.data && json.data.audio;
  if (typeof hex !== 'string' || !hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音返回里没有有效音频数据', '稍后重试或改用本地免费说话', { retryable: true });
  }
  const buffer = Buffer.from(hex, 'hex');
  if (!buffer.length) throw capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音返回了空音频', '稍后重试或改用本地免费说话', { retryable: true });
  const info = json.extra_info && typeof json.extra_info === 'object' ? json.extra_info : {};
  const usageCharacters = Number(info.usage_characters);
  const durationMs = Math.round(Number(info.audio_length) || 0);
  return {
    buffer,
    durationMs: Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0,
    usageCharacters: Number.isFinite(usageCharacters) && usageCharacters >= 0 ? Math.round(usageCharacters) : null,
    format: String(info.audio_format || 'wav').toLowerCase(),
    sampleRate: Number(info.audio_sample_rate) || 0,
  };
}

function mapHttpStatus(status) {
  const s = Number(status);
  if (s === 401 || s === 402 || s === 403) return capError('CAPABILITY_PROVIDER_ERROR', '云端语音鉴权/账户不可用（凭据无效、未开通或余额不足）', '请主人到供应商控制台确认凭据、开通与余额；不要把密钥贴进对话', { retryable: false, details: { httpStatus: s } });
  if (s === 429) return capError('CAPABILITY_RATE_LIMITED', '云端语音限流（HTTP 429）', '稍后再试或改用本地免费说话', { retryable: true, details: { httpStatus: s } });
  if (s >= 500) return capError('CAPABILITY_PROVIDER_ERROR', `云端语音服务异常（HTTP ${s}）`, '稍后重试或改用本地免费说话', { retryable: true, details: { httpStatus: s } });
  return capError('CAPABILITY_PROVIDER_ERROR', `云端语音请求被拒绝（HTTP ${Number.isFinite(s) ? s : '未知'}）`, '检查参数/模型后重试；原始响应已脱敏', { retryable: false, details: { httpStatus: Number.isFinite(s) ? s : null } });
}

/** 统一的带超时/取消 POST（不重试）。externalSignal 中止 → CANCELLED；内部超时 → TIMEOUT；其它异常 → UNAVAILABLE。 */
async function httpPost(fetchImpl, url, headers, body, { signal = null, timeoutMs = 60000 } = {}) {
  if (typeof fetchImpl !== 'function') throw capError('CAPABILITY_UNAVAILABLE', '云端语音不可用：宿主没有 HTTP 客户端', '请主人检查运行环境');
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { ctl.abort(); } catch {} }, Math.max(50, Number(timeoutMs) || 60000));
  timer.unref?.();
  const onAbort = () => { try { ctl.abort(); } catch {} };
  if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  try {
    const res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal });
    if (signal?.aborted) throw capError('CAPABILITY_CANCELLED', '云端语音请求已取消', '');
    return { res, timedOut };
  } catch (e) {
    if (e && e.__capability === true) throw e;
    if (signal?.aborted) throw capError('CAPABILITY_CANCELLED', '云端语音请求已取消', '');
    if (timedOut) throw capError('CAPABILITY_TIMEOUT', '云端语音请求超时（已中止本地等待；供应商可能仍会计费）', '稍后先用 status 查任务/账本；不要自动循环重试', { retryable: true });
    throw capError('CAPABILITY_UNAVAILABLE', '云端语音服务不可达（网络错误，已脱敏）', '稍后再试或改用本地免费说话', { retryable: true });
  } finally {
    clearTimeout(timer);
    if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
  }
}

/** 把云端返回的音频字节落到临时目录 → storeArtifact（<DATA_HOME>/capabilities/media）。 */
async function persistAudio({ buffer, adapterId, modelId, taskId, dataHome, workspaceRoot, now, durationMs, mime = 'audio/wav', ext = '.wav' }) {
  return withTempDir({ prefix: 'genzai-voice-', baseDir: os.tmpdir() }, async (tmp) => {
    const out = path.join(tmp, `speech${ext}`);
    fs.writeFileSync(out, buffer);
    return storeArtifact({
      dataHome, workspaceRoot, srcPath: out, kind: 'audio', mime, ext, durationMs,
      provenance: { adapter: adapterId, model: modelId, taskId }, prefix: 'voice', now,
    });
  });
}

function checkText(text, maxChars, who) {
  const say = String(text ?? '').trim();
  if (!say) throw capError('CAPABILITY_INVALID_ARGS', '要合成的内容是空的', '给 params.text 一段非空文字', { charged: false });
  if (say.length > maxChars) throw capError('CAPABILITY_INVALID_ARGS', `${who} 单次最多 ${maxChars} 字（收到 ${say.length} 字）`, '把文本拆成更短的几句分别合成', { charged: false });
  return say;
}

/**
 * @param {{repoRoot?:string,dataHome:string,env?:object,paths?:object,run?:Function,now?:Function,fetchImpl?:Function,
 *          resolveSecret?:Function, credentialPresence?:Function, readVolcSettings?:Function, volcStateDir?:string,
 *          cloudTimeoutMs?:number}} options
 */
export function createVoiceHooks(options = {}) {
  const env = options.env || process.env;
  const repoRoot = options.repoRoot || '';
  const paths = options.paths || resolveVoicePaths({ repoRoot, env });
  const workspaceRoot = options.workspaceRoot || paths.workspaceRoot;
  const dataHome = String(options.dataHome || '');
  const run = options.run || undefined;
  const now = options.now || Date.now;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const resolveSecret = options.resolveSecret || (async () => null);
  const credentialPresence = options.credentialPresence || (async () => false);
  const cloudTimeoutMs = Math.max(50, Number(options.cloudTimeoutMs) || 60000);
  const volcStateDir = options.volcStateDir || path.join(dataHome, 'state');
  const readVolcSettings = options.readVolcSettings || (() => {
    try { return readVoiceCloudSettings(voiceCloudFile(volcStateDir)); } catch { return { configured: false, appId: '', accessKey: '', speaker: '', resource: DEFAULT_RESOURCE }; }
  });

  const jobs = new Map();
  function startJob(taskId, billable, fn) {
    const ac = new AbortController();
    const job = { ac, billable: Boolean(billable), done: false, outcome: null };
    job.promise = Promise.resolve().then(() => fn(ac.signal)).then((result) => {
      job.outcome = { kind: 'success', result: stripped(result), meta: result?._meta || {}, usage: result?._usage || null };
    }, (error) => { job.outcome = { kind: 'error', error }; }).finally(() => { job.done = true; });
    jobs.set(taskId, job);
    return job;
  }

  async function poll({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { status: 'failed', charged: false, error: { __capability: true, code: 'CAPABILITY_PROVIDER_ERROR', error: '本地/云端发声任务状态丢失（宿主可能已重启）', hint: '重新发起一次即可；付费任务请用 status 查账本，不要假设未计费' } };
    if (!job.done) {
      if (task?.deadlineAt && Number(task.deadlineAt) <= now()) {
        try { job.ac.abort(); } catch {}
        return { status: 'pending', providerTaskId: taskId, pollAfterMs: 80 };
      }
      return { status: 'pending', providerTaskId: taskId, pollAfterMs: 80, progress: { stage: job.billable ? 'cloud' : 'running', percent: 50 } };
    }
    jobs.delete(taskId);
    const out = job.outcome;
    if (out.kind === 'success') {
      return { status: 'succeeded', result: out.result, providerUsage: out.usage || null, progress: { stage: 'done', percent: 100 } };
    }
    return failReturned(out.error, { defaultCharged: job.billable ? undefined : false });
  }

  async function cancelJob({ task } = {}) {
    const taskId = String(task?.taskId || '');
    const job = jobs.get(taskId);
    if (!job) return { ok: false, error: { code: 'CAPABILITY_TASK_FINISHED', message: '任务已不在运行' } };
    const wasBillable = job.billable;
    try { job.ac.abort(); } catch {}
    jobs.delete(taskId);
    // 免费本地：确定未计费 → charged:false（释放）；付费云：请求可能已到达供应商 → 不声明未计费，由内核按预估保守结算 unverified。
    return wasBillable ? { ok: true, providerUsage: null } : { ok: true, charged: false, providerUsage: null };
  }

  function baseExecute(kind, hookCtx) {
    if (!dataHome) return failReturned(capError('CAPABILITY_INTERNAL', '宿主缺少 dataHome', '发声适配器装配错误', { charged: false }));
    const taskId = String(hookCtx.taskId || '');
    if (!taskId) return failReturned(capError('CAPABILITY_INTERNAL', '缺少 taskId', '发声适配器装配错误', { charged: false }));
    const params = hookCtx.params || {};
    const billable = kind !== 'local' && kind !== 'songLocal';
    let fn;
    if (kind === 'local') {
      if (hookCtx.model !== VOXCPM2_MODEL_ID) return failReturned(capError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的本地说话模型', '用 action="list" 查看候选', { charged: false }));
      if (params.speed !== undefined) return failReturned(capError('CAPABILITY_INVALID_ARGS', 'VoxCPM2 本地适配器不支持调语速（speed）', '省略 speed；需要变速可在下游用音频工具处理', { charged: false }));
      fn = (signal) => synthesizeVoxCpm2({
        text: params.text, voice: params.voice ?? 'default', language: params.language ?? '', format: params.format ?? 'wav',
        dataHome, workspaceRoot, paths, run: run || undefined, signal, taskId, now, env,
      });
    } else if (kind === 'songLocal') {
      if (hookCtx.model !== ACESTEP_MODEL_ID) return failReturned(capError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的本地歌曲模型', '用 action="list" 查看候选', { charged: false }));
      // ACE-Step 目录 supports.text=false：不接受 prompt/风格标签等它读不了的参数（fail-closed，不静默忽略）。
      const unsupported = ['prompt', 'genre', 'mood', 'vocals'].filter((k) => params[k] !== undefined);
      if (unsupported.length) {
        return failReturned(capError('CAPABILITY_INVALID_ARGS', `ACE-Step 本地歌曲适配器不支持参数：${unsupported.join('/')}`, '只接受 lyrics、instrumental、durationSec；模型不读风格 prompt/标签，也不支持指定音色（clone）', { charged: false }));
      }
      fn = (signal) => synthesizeAceStep({
        lyrics: params.lyrics ?? '', instrumental: params.instrumental === true, durationSec: params.durationSec,
        dataHome, workspaceRoot, paths, run: run || undefined, signal, taskId, now, env,
      });
    } else if (kind === 'minimax') {
      fn = (signal) => runMinimax(hookCtx, signal);
    } else if (kind === 'volcengine') {
      fn = (signal) => runVolcengine(hookCtx, signal);
    } else {
      return failReturned(capError('CAPABILITY_INTERNAL', '未知的发声适配器', '', { charged: false }));
    }
    startJob(taskId, billable, fn);
    return {
      status: 'pending', pending: true, taskId, providerTaskId: taskId, pollAfterMs: 80,
      progress: { stage: 'running', percent: 5 },
      timeoutMs: billable
        ? Math.min(115000, cloudTimeoutMs + 15000)
        : (kind === 'songLocal'
          ? Math.min(28 * 60 * 1000, (Number(paths.songTimeoutMs) || 900000) + 60000)
          : Math.min(115000, (Number(paths.ttsTimeoutMs) || 105000) + 5000)),
    };
  }

  async function runMinimax(hookCtx, signal) {
    const p = hookCtx.params || {};
    const model = String(hookCtx.model || '');
    const rate = MINIMAX_TTS_MODELS[model];
    if (!rate) throw capError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的 MiniMax 语音模型', '用 action="list" 查看该适配器声明的模型', { charged: false });
    const text = checkText(p.text, MAX_CLOUD_INPUT_CHARS, 'MiniMax 云端语音');
    const voice = String(p.voice ?? '').trim() || MINIMAX_DEFAULT_VOICE;
    if (!/^[A-Za-z0-9_.:\-]{1,128}$/.test(voice)) throw capError('CAPABILITY_INVALID_ARGS', 'voice 音色 ID 格式不合法', '用官方音色 ID（字母/数字/-/_）或省略用默认音色', { charged: false });
    const speed = p.speed === undefined ? 1 : Number(p.speed);
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw capError('CAPABILITY_INVALID_ARGS', 'speed 必须在 0.5–2 之间（官方范围）', '省略 speed（默认 1）或传 0.5–2', { charged: false });
    const fmt = String(p.format ?? 'wav').trim().toLowerCase() || 'wav';
    if (fmt !== 'wav') throw capError('CAPABILITY_INVALID_ARGS', `MiniMax 适配器当前只请求 wav 输出（收到 ${fmt}）`, '省略 format 或传 "wav"', { charged: false });
    let language = String(p.language ?? '').trim().toLowerCase();
    if (language && !MINIMAX_LANGUAGE_BOOST[language]) throw capError('CAPABILITY_INVALID_ARGS', `language 只支持 zh/en/yue/ja/ko/auto（收到 ${language.slice(0, 16)}）`, '省略 language 或传受支持的语言码', { charged: false });
    if (language === 'auto') language = '';
    const key = await resolveSecret('MINIMAX_API_KEY');
    if (!key) throw capError('CAPABILITY_NOT_CONFIGURED', 'MiniMax 云端语音未配置（缺 MINIMAX_API_KEY）', '请主人在 DSH 凭据里配置后再用；本地说话不受影响', { charged: false });
    const body = buildMinimaxTtsBody({ model, text, voice, speed, language });
    const { res } = await httpPost(fetchImpl, MINIMAX_TTS_URL, { 'content-type': 'application/json', Authorization: `Bearer ${key}` }, body, { signal, timeoutMs: cloudTimeoutMs });
    const status = Number(res?.status);
    if (!(status >= 200 && status < 300)) throw mapHttpStatus(status);
    let json;
    try { json = await res.json(); } catch { throw capError('CAPABILITY_PROVIDER_ERROR', 'MiniMax 云端语音返回不是合法 JSON（已脱敏）', '稍后重试或改用本地免费说话', { retryable: true }); }
    let parsed;
    try { parsed = parseMinimaxTtsResponse(json); } catch (e) { if (e && e.details && typeof e.details === 'object') e.charged = false; throw e; }
    const wavInfo = parseWavInfo(parsed.buffer);
    const durationMs = parsed.durationMs || (wavInfo.ok ? wavInfo.durationMs : 0);
    const ref = await persistAudio({ buffer: parsed.buffer, adapterId: VOICE_ADAPTER_IDS.minimax, modelId: model, taskId: String(hookCtx.taskId || ''), dataHome, workspaceRoot, now, durationMs, mime: 'audio/wav', ext: '.wav' });
    // 只在供应商回传 usage_characters 时把它当作“实际用量”；没回就不能拿估价冒充实际（否则 unverified 会被错标为 false）。
    const usageChars = parsed.usageCharacters !== null ? parsed.usageCharacters : null;
    return {
      media: [ref], text, voice, ...(language ? { language } : {}), ...(durationMs > 0 ? { durationMs } : {}), format: 'wav',
      _meta: { chars: usageChars, durationMs, estimateQuantity: body.text.length * 2 },
      _usage: usageChars !== null ? { unit: 'char', quantity: usageChars, chars: usageChars } : { unit: 'char' },
    };
  }

  async function runVolcengine(hookCtx, signal) {
    const p = hookCtx.params || {};
    if (hookCtx.model !== VOLC_TTS_MODEL_ID) throw capError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的火山语音模型', '用 action="list" 查看该适配器声明的模型', { charged: false });
    const settings = readVolcSettings() || {};
    if (!settings.configured) throw capError('CAPABILITY_NOT_CONFIGURED', '火山云端语音未配置（缺 AppID / AccessKey / 音色 ID）', '请主人在发声页的「云端发声 · 火山引擎备选」里填写并保存；或改用本地免费说话', { charged: false });
    const text = checkText(p.text, 1000, '火山云端语音');
    if (p.voice !== undefined && String(p.voice).trim() && String(p.voice).trim() !== 'default' && String(p.voice).trim() !== String(settings.speaker)) {
      throw capError('CAPABILITY_INVALID_ARGS', '火山备用适配器使用已保存的音色，不支持按次换音色', '省略 voice；要换音色请主人在发声页的火山备选配置里修改保存', { charged: false });
    }
    if (p.speed !== undefined) throw capError('CAPABILITY_INVALID_ARGS', '火山备用适配器当前不支持调语速（speed）', '省略 speed', { charged: false });
    if (p.language !== undefined && String(p.language).trim() && String(p.language).trim().toLowerCase() !== 'auto' && String(p.language).trim().toLowerCase() !== 'zh') {
      throw capError('CAPABILITY_INVALID_ARGS', '火山备用适配器当前只支持中文（可省略 language 或传 zh/auto）', '省略 language 或传 zh', { charged: false });
    }
    const fmt = String(p.format ?? 'wav').trim().toLowerCase() || 'wav';
    if (fmt !== 'wav') throw capError('CAPABILITY_INVALID_ARGS', `火山备用适配器只输出 wav（收到 ${fmt}）`, '省略 format 或传 "wav"', { charged: false });
    let req;
    try { req = buildVolcRequest({ text, appId: settings.appId, accessKey: settings.accessKey, speaker: settings.speaker, resource: settings.resource || DEFAULT_RESOURCE, sampleRate: 24000 }); }
    catch (e) { throw capError('CAPABILITY_NOT_CONFIGURED', '火山云端语音未配置完整（缺 AppID/AccessKey/音色 ID）', '请主人在发声页的火山备选配置里补全并保存；或改用本地免费说话', { charged: false }); }
    const { res } = await httpPost(fetchImpl, req.url, req.headers, req.body, { signal, timeoutMs: cloudTimeoutMs });
    const status = Number(res?.status);
    if (!(status >= 200 && status < 300)) throw mapHttpStatus(status);
    let raw;
    try { raw = Buffer.from(await res.arrayBuffer()); } catch { throw capError('CAPABILITY_PROVIDER_ERROR', '火山云端语音响应读取失败（已脱敏）', '稍后重试或改用本地免费说话', { retryable: true }); }
    if (raw.length > VOLC_TTS_MAX_RESPONSE_BYTES) throw capError('CAPABILITY_PROVIDER_ERROR', '火山云端语音返回音频过大（超过 20MB）', '缩短文本或改用本地免费说话', { charged: false });
    let pcm;
    try { pcm = parseVolcStream(raw); }
    catch (e) {
      const msg = String(e?.message || '');
      const m = /返回错误\s*(\d+)/.exec(msg);
      const code = m ? Number(m[1]) : 0;
      if (code === 401 || code === 403 || /unauthor|forbidden|invalid.*token/i.test(msg)) throw capError('CAPABILITY_PROVIDER_ERROR', '火山云端语音鉴权失败（凭据无效或未开通）', '请主人检查发声页火山备选的 AppID / AccessKey / 音色 ID 与开通状态', { retryable: false, charged: false });
      if (code === 429 || /rate.?limit|too many/i.test(msg)) throw capError('CAPABILITY_RATE_LIMITED', '火山云端语音限流', '稍后再试或改用本地免费说话', { retryable: true, charged: false });
      throw capError('CAPABILITY_PROVIDER_ERROR', '火山云端语音返回错误（原始消息已脱敏）', '检查发声页火山备选配置（音色/资源 ID）后重试，或改用本地免费说话', { retryable: false, charged: false });
    }
    if (!pcm || !pcm.length) throw capError('CAPABILITY_PROVIDER_ERROR', '火山云端语音返回里没有音频数据', '稍后重试或改用本地免费说话', { retryable: true });
    const wav = pcmToWav(pcm, { sampleRate: 24000 });
    const info = parseWavInfo(wav);
    if (!info.ok || !(info.durationMs > 0)) throw capError('CAPABILITY_PROVIDER_ERROR', '火山云端语音返回的是空/无效音频', '稍后重试或改用本地免费说话', { retryable: true });
    const ref = await persistAudio({ buffer: wav, adapterId: VOICE_ADAPTER_IDS.volcengine, modelId: VOLC_TTS_MODEL_ID, taskId: String(hookCtx.taskId || ''), dataHome, workspaceRoot, now, durationMs: info.durationMs, mime: 'audio/wav', ext: '.wav' });
    return {
      media: [ref], text, language: 'zh', durationMs: info.durationMs, format: 'wav',
      _meta: { chars: text.length, durationMs: info.durationMs },
      _usage: { unit: 'char', quantity: text.length, chars: text.length, unverified: true },
    };
  }

  // ── 钩子集合 ────────────────────────────────────────────────────────────────
  async function healthLocal() {
    const st = readVoiceStackStatus({ paths, now });
    if (st.speak.state === 'ready') return { state: 'ready', reasons: [] };
    return { state: 'unconfigured', reasons: st.speak.state === 'unconfigured' ? (st.deps.cli ? [] : [{ code: 'VOICE_CLI_MISSING', hint: '本机缺少 audio.cpp 运行时' }]).concat(st.deps.voxcpm2Model ? [] : [{ code: 'VOXCPM2_MODEL_MISSING', hint: '本机未安装 VoxCPM2 权重（不自动下载）' }]) : [] };
  }
  async function healthMinimax() {
    let present = false;
    try { present = Boolean(await credentialPresence('MINIMAX_API_KEY')); } catch { present = false; }
    if (present) return { state: 'ready', reasons: [] };
    return { state: 'unconfigured', reasons: [{ code: 'MINIMAX_CREDENTIAL_MISSING', hint: 'DSH 凭据里没有 MINIMAX_API_KEY；未配置不会发起任何云端请求' }] };
  }
  async function healthVolc() {
    let s = null;
    try { s = readVolcSettings(); } catch { s = null; }
    if (s && s.configured) return { state: 'ready', reasons: [] };
    return { state: 'unconfigured', reasons: [{ code: 'VOLC_TTS_NOT_CONFIGURED', hint: '火山备选未配置（缺 AppID / AccessKey / 音色 ID）；未配置不会发起任何云端请求' }] };
  }
  async function healthSong() {
    const st = readSongStackStatus({ paths, now });
    if (st.song.state === 'ready') return { state: 'ready', reasons: [] };
    const reasons = [];
    if (!st.deps.cli) reasons.push({ code: 'VOICE_CLI_MISSING', hint: '本机缺少 audio.cpp 运行时 audiocpp_cli.exe' });
    if (!st.deps.aceStepModel) reasons.push({ code: 'ACESTEP_MODEL_MISSING', hint: '本机未安装 ACE-Step 1.5 Turbo q8_0 权重（需主人批准后下载）' });
    if (!st.song.verified) {
      if (st.deps.cli && st.deps.aceStepModel) reasons.push({ code: 'ACESTEP_SMOKE_FAILED', hint: '权重已安装，但本机 audio.cpp 0.9.8-mr3 加载阶段崩溃（Vulkan/CPU 皆 0xC0000409，无音频产出）；真实冒烟未通过，不注册为可用' });
      else reasons.push({ code: 'ACESTEP_NOT_VERIFIED', hint: 'ACE-Step 1.5 Turbo 尚未通过真实本地冒烟（不把“文件存在”当可用）' });
    }
    return { state: 'unconfigured', reasons };
  }

  const localEstimate = async ({ params } = {}) => ({ ok: true, quantity: Math.max(1, String(params?.text || '').length), unit: 'char', estimateMicros: 0 });
  const songEstimate = async ({ params } = {}) => ({ ok: true, quantity: Math.max(1, Number(params?.durationSec) || ACESTEP_DEFAULT_DURATION_SEC), unit: 'second', estimateMicros: 0 });
  const minimaxEstimate = async ({ model, params } = {}) => estimateMinimaxMicros(params?.text, model);
  const volcEstimate = async ({ params } = {}) => ({ ok: true, quantity: Math.max(1, String(params?.text || '').length), unit: 'char', estimateMicros: Math.max(1, String(params?.text || '').length) * VOLC_TTS_UNIT_PRICE_MICROS });

  function settleMinimax({ task, outcome, providerUsage } = {}) {
    const rate = MINIMAX_TTS_MODELS[String(task?.model || '')];
    const est = Math.max(0, Number(task?.estimateMicros) || 0);
    if (!rate) return { ok: true, quantity: 1, unit: 'char', settledMicros: est, unverified: true };
    const chars = Number(providerUsage?.chars ?? providerUsage?.quantity);
    if (outcome === 'success' && providerUsage && Number.isFinite(chars) && chars >= 0) {
      return { ok: true, quantity: Math.round(chars), unit: 'char', settledMicros: Math.round(chars) * rate.unitPriceMicros, unverified: false };
    }
    return { ok: true, quantity: Math.max(1, Math.ceil(est / rate.unitPriceMicros)), unit: 'char', settledMicros: est, unverified: true };
  }
  function settleVolc({ task, outcome, providerUsage } = {}) {
    const est = Math.max(0, Number(task?.estimateMicros) || 0);
    const chars = Number(providerUsage?.chars ?? providerUsage?.quantity);
    if (outcome === 'success' && providerUsage && Number.isFinite(chars) && chars >= 0) {
      return { ok: true, quantity: Math.round(chars), unit: 'char', settledMicros: Math.round(chars) * VOLC_TTS_UNIT_PRICE_MICROS, unverified: true };
    }
    return { ok: true, quantity: Math.max(1, Math.ceil(est / VOLC_TTS_UNIT_PRICE_MICROS)), unit: 'char', settledMicros: est, unverified: true };
  }
  const localSettle = async ({ providerUsage } = {}) => ({
    ok: true, quantity: Number(providerUsage?.quantity ?? providerUsage?.seconds ?? 0) || 0,
    unit: typeof providerUsage?.unit === 'string' ? providerUsage.unit : 'char', settledMicros: 0, unverified: false,
  });

  return {
    [VOICE_ADAPTER_IDS.local]: {
      health: healthLocal, estimate: localEstimate,
      execute: (ctx) => baseExecute('local', ctx), poll, cancel: cancelJob, settle: localSettle,
    },
    [VOICE_ADAPTER_IDS.song]: {
      health: healthSong, estimate: songEstimate,
      execute: (ctx) => baseExecute('songLocal', ctx), poll, cancel: cancelJob, settle: localSettle,
    },
    [VOICE_ADAPTER_IDS.minimax]: {
      health: healthMinimax, estimate: minimaxEstimate,
      execute: (ctx) => baseExecute('minimax', ctx), poll, cancel: cancelJob, settle: settleMinimax,
    },
    [VOICE_ADAPTER_IDS.volcengine]: {
      health: healthVolc, estimate: volcEstimate,
      execute: (ctx) => baseExecute('volcengine', ctx), poll, cancel: cancelJob, settle: settleVolc,
    },
  };
}

// 仅为静态扫描方便而重导出，避免未使用告警。
export const VOICE_HOOKS_INTERNALS = Object.freeze({ VOXCPM2_MODEL_ID, VOICE_VERIFICATION });
