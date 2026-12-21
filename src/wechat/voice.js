/**
 * @file src/wechat/voice.js
 * @role P73-S6：微信语音 ASR / TTS 适配器（默认关由调用方门控；本模块不读开关、不隐式发请求）
 * @exports WECHAT_ASR_PROVIDERS, WECHAT_TTS_PROVIDERS, ASR_AUDIO_MIMES, resolveVoiceKey, transcribeWithAsr, synthesizeWithTts
 * @note 只在工具被调用且 `wechat.voice.asr.enabled` / `voice.tts.enabled` 为 true 时由工具服务调用。
 *       密钥只按 keyRef/供应商默认环境变量从现有配置来源（DSH credentials / 环境变量 / model-keys.json /
 *       ~/.dsh/.credentials.yaml 单行引用）读取；密钥本体绝不写配置、日志、审计、响应。
 *       所有网络调用走可注入 fetchImpl；测试只用本地回环 stub，不访问外网。
 *       TTS 复用现有 `voice-tts.js` 的 synthesizeToFile（本机 voxd 语音服务 `POST {baseUrl}/v1/speak/file`），
 *       或 OpenAI 兼容 `/audio/speech`（需 keyRef）。失败一律如实返回，不产生“假音频”。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSecretEnvelope, decodeSecret } from '../secret-codec.js';
import { readModelKeys } from '../token-official.js';
import { synthesizeToFile, wavDurationMs } from '../voice-tts.js';

export const WECHAT_ASR_PROVIDERS = Object.freeze(['openai', 'dashscope']);
export const WECHAT_TTS_PROVIDERS = Object.freeze(['voxd', 'local', 'openai', 'dashscope']);
export const ASR_AUDIO_MIMES = Object.freeze(['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/mpeg', 'audio/mp3', 'audio/mp4', 'audio/m4a', 'audio/ogg', 'audio/webm', 'audio/flac', 'audio/x-flac', 'audio/aac']);
const ASR_AUDIO_EXTS = ['.wav', '.mp3', '.m4a', '.mp4', '.ogg', '.oga', '.webm', '.flac', '.aac'];
export const ASR_MAX_BYTES = 20 * 1024 * 1024;

const DEFAULT_ASR_MODEL = { openai: 'whisper-1', dashscope: 'qwen3-asr-flash' };
const DEFAULT_ASR_BASE = { openai: 'https://api.openai.com/v1', dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
const DEFAULT_TTS_MODEL = { openai: 'tts-1', dashscope: 'cosyvoice-v2' };
const DEFAULT_TTS_BASE = { openai: 'https://api.openai.com/v1', dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1' };
const DEFAULT_PROVIDER_ENV = { openai: 'OPENAI_API_KEY', dashscope: 'DASHSCOPE_API_KEY' };

function fail(code, error, hint = '') {
  return { ok: false, code, error: String(error ?? ''), hint: String(hint ?? '') };
}

function isNonEmpty(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/** 读取 ~/.dsh/.credentials.yaml 中指定引用名的那一行（只读一行，不解析其它 secret）。 */
function keyFromCredentialsYaml(dshHome, ref) {
  const home = String(dshHome ?? '').trim();
  if (!home || !isNonEmpty(ref)) return '';
  try {
    const text = fs.readFileSync(path.join(home, '.credentials.yaml'), 'utf8');
    const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = text.match(new RegExp(`^\\s*${escaped}:\\s*([^\\s#]+)\\s*$`, 'm'));
    return m && m[1] ? m[1].trim() : '';
  } catch { return ''; }
}

function tryDecode(value) {
  try {
    const text = String(value ?? '').trim();
    if (!text) return '';
    return isSecretEnvelope(text) ? String(decodeSecret(text)).trim() : text;
  } catch { return ''; }
}

/**
 * 按 keyRef 解析语音供应商密钥（异步：可先问注入的 credentials.resolve）。
 * @returns {Promise<{configured:true,key:string,source:string}|{configured:false,code:string,error:string,hint:string}>}
 */
export async function resolveVoiceKey({ keyRef = '', provider = '', env = process.env, dshHome = '', credentials = null } = {}) {
  const ref = typeof keyRef === 'string' ? keyRef.trim() : '';
  const prov = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  const candidates = [];
  if (ref) {
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const hit = await credentials.resolve(ref);
        const value = typeof hit === 'string' ? hit : hit?.value;
        if (isNonEmpty(value)) return { configured: true, key: String(value).trim(), source: `credentials.${ref}` };
      } catch {
        return { configured: false, code: 'WECHAT_VOICE_KEY_MISSING', error: '语音供应商密钥读取失败（credentials 引用不可读）', hint: '在 DSH 凭据里重新填写该 keyRef，或改环境变量/model-keys.json' };
      }
    }
    if (isNonEmpty(env?.[ref])) candidates.push({ value: env[ref], source: `env.${ref}` });
    const fromYaml = keyFromCredentialsYaml(dshHome, ref);
    if (fromYaml) candidates.push({ value: fromYaml, source: 'dsh.credentials' });
    try {
      const keys = readModelKeys(dshHome);
      for (const raw of [keys?.[ref], keys?.bySystem?.[ref]?.key, keys?.bySystem?.[ref]]) {
        if (isNonEmpty(raw)) candidates.push({ value: raw, source: `model-keys.${ref}` });
      }
    } catch { /* 读不了 key 存储按未配置处理 */ }
  } else if (provider) {
    // keyRef 留空：只跟随供应商默认环境变量/现有系统 key（不读任意 key）。
    const envName = DEFAULT_PROVIDER_ENV[prov];
    if (envName && isNonEmpty(env?.[envName])) candidates.push({ value: env[envName], source: `env.${envName}` });
    const fromYaml = envName ? keyFromCredentialsYaml(dshHome, envName) : '';
    if (fromYaml) candidates.push({ value: fromYaml, source: 'dsh.credentials' });
    try {
      const keys = readModelKeys(dshHome);
      for (const raw of [keys?.[prov], keys?.bySystem?.[prov]?.key, keys?.bySystem?.[prov]]) {
        if (isNonEmpty(raw)) candidates.push({ value: raw, source: `model-keys.bySystem.${prov}` });
      }
    } catch { /* ignore */ }
  }
  for (const c of candidates) {
    const decoded = tryDecode(c.value);
    if (decoded) return { configured: true, key: decoded, source: c.source };
  }
  return {
    configured: false, code: 'WECHAT_VOICE_KEY_MISSING',
    error: prov ? `语音供应商 ${prov} 没有可用密钥（keyRef=${ref || '未填'}）` : '语音供应商未配置（provider 为空）',
    hint: '主人可在微信页「语音」配置 provider/model 与 key 引用（keyRef）；密钥只放环境变量/凭据存储/model-keys.json，不要写进 config.json 明文',
  };
}

function normalizeBaseUrl(raw, fallback) {
  const text = typeof raw === 'string' && raw.trim() ? raw.trim() : fallback;
  return text.replace(/\/+$/, '');
}

function extOfFilePath(filePath) {
  return path.extname(String(filePath ?? '')).toLowerCase();
}

function timeoutSignal(ms) {
  try { return AbortSignal.timeout(ms); } catch { return undefined; }
}

/**
 * 语音转写（仅当调用方已确认 wechat.voice.asr.enabled=true）。
 * @returns {Promise<{ok:true,transcript:string,provider:string,model:string}|{ok:false,code:string,error:string,hint:string}>}
 */
export async function transcribeWithAsr({
  asrConfig = {}, audioPath, buffer, mime = '', env = process.env, dshHome = '', credentials = null,
  fetchImpl = globalThis.fetch, baseUrl = '', timeoutMs = 30000,
} = {}) {
  const provider = String(asrConfig.provider ?? '').trim().toLowerCase();
  if (!WECHAT_ASR_PROVIDERS.includes(provider)) {
    return fail('WECHAT_VOICE_NOT_CONFIGURED', '语音识别供应商未配置或不受支持', '在微信页把 wechat.voice.asr.provider 设为 openai 或 dashscope，并填 model 与 keyRef');
  }
  const cfg = { ...asrConfig };
  const ext = extOfFilePath(audioPath);
  const mimeLc = String(mime ?? '').trim().toLowerCase().split(';')[0].trim();
  const mimeOk = ASR_AUDIO_MIMES.includes(mimeLc);
  const extOk = ASR_AUDIO_EXTS.includes(ext);
  if (!mimeOk && !extOk) {
    return fail('WECHAT_VOICE_UNSUPPORTED_AUDIO', `语音音频格式暂不支持转写（${mimeLc || ext || '未知格式'}）`, '微信原生语音多为 .silk，转码能力待 S8 真机验证；当前只支持 wav/mp3/m4a/ogg/webm/flac 等常见格式；不会猜内容');
  }
  let data = buffer;
  if (!Buffer.isBuffer(data)) {
    try { data = fs.readFileSync(audioPath); } catch { return fail('WECHAT_VOICE_ASR_FAILED', '读取语音文件失败', '重新拉取语音消息后再试'); }
  }
  if (!data || data.length === 0) return fail('WECHAT_VOICE_ASR_FAILED', '语音文件为空，无法转写', '重新拉取语音消息后再试');
  if (data.length > ASR_MAX_BYTES) return fail('WECHAT_VOICE_UNSUPPORTED_AUDIO', '语音文件超过转写大小上限（20MB）', '');
  const key = await resolveVoiceKey({ keyRef: cfg.keyRef, provider, env, dshHome, credentials });
  if (!key.configured) return fail('WECHAT_VOICE_KEY_MISSING', key.error, key.hint);
  const model = isNonEmpty(cfg.model) ? cfg.model.trim() : DEFAULT_ASR_MODEL[provider];
  const base = normalizeBaseUrl(baseUrl || env?.WECHAT_ASR_BASE_URL || '', DEFAULT_ASR_BASE[provider]);
  if (typeof fetchImpl !== 'function') return fail('WECHAT_VOICE_ASR_FAILED', '没有可用的 fetch 实现', '');
  let url; let init;
  if (provider === 'openai') {
    const form = new FormData();
    const filename = `voice${ASR_AUDIO_EXTS.includes(ext) ? ext : '.wav'}`;
    form.append('file', new Blob([data], { type: mimeOk ? mimeLc : 'audio/wav' }), filename);
    form.append('model', model);
    form.append('response_format', 'json');
    url = `${base}/audio/transcriptions`;
    init = { method: 'POST', headers: { authorization: `Bearer ${key.key}` }, body: form, signal: timeoutSignal(timeoutMs) };
  } else {
    // dashscope 兼容模式（qwen3-asr-flash）：chat/completions + input_audio（base64），无需上传公网 URL。
    const fmt = extOk ? ext.slice(1) : (mimeLc.split('/')[1] === 'mpeg' ? 'mp3' : 'wav');
    url = `${base}/chat/completions`;
    init = {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: data.toString('base64'), format: fmt === 'oga' ? 'ogg' : fmt } }] }],
        stream: false,
      }),
      signal: timeoutSignal(timeoutMs),
    };
  }
  let res;
  try { res = await fetchImpl(url, init); } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return fail('WECHAT_VOICE_ASR_FAILED', timedOut ? '语音识别请求超时' : '语音识别请求失败（无法连接供应商）', '稍后重试或检查网络/供应商配置；不会猜内容');
  }
  if (!res || typeof res !== 'object') return fail('WECHAT_VOICE_ASR_FAILED', '语音识别供应商返回异常', '');
  if (res.status === 401 || res.status === 403) return fail('WECHAT_VOICE_KEY_REJECTED', `语音识别供应商拒绝了密钥（HTTP ${res.status}）`, '检查 keyRef 对应的密钥是否有效/有语音识别权限');
  if (!res.ok) return fail('WECHAT_VOICE_ASR_FAILED', `语音识别供应商返回 HTTP ${res.status}`, '稍后重试；持续失败检查供应商配置与额度；不会猜内容');
  let payload = null;
  try { payload = await res.json(); } catch { payload = null; }
  let transcript = '';
  if (provider === 'openai') {
    if (payload && typeof payload.text === 'string') transcript = payload.text;
  } else {
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content === 'string') transcript = content;
    else if (Array.isArray(content)) transcript = content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('');
  }
  transcript = transcript.trim();
  if (!transcript) return fail('WECHAT_VOICE_ASR_FAILED', '语音识别供应商返回了空结果或无法解析的响应', '不编造转写内容；稍后重试或人工转述');
  return { ok: true, transcript, provider, model };
}

/**
 * 语音合成（仅当调用方已确认 wechat.voice.tts.enabled=true）。
 * - provider 空/'voxd'/'local'：复用现有 voice-tts.js synthesizeToFile（本机语音服务，默认 http://127.0.0.1:8765）。
 * - provider 'openai'/'dashscope'：OpenAI 兼容 POST {base}/audio/speech（需 keyRef），返回音频二进制写到受管 voice-out 目录。
 * @returns {Promise<{ok:true,path:string,durationMs:number,provider:string,cached:boolean}|{ok:false,code:string,error:string,hint:string}>}
 */
export async function synthesizeWithTts({
  ttsConfig = {}, text = '', outDir, fetchImpl = globalThis.fetch, env = process.env, dshHome = '', credentials = null,
  baseUrl = '', timeoutMs = 60000, character = '', style = null,
} = {}) {
  const say = String(text ?? '').trim();
  if (!say) return fail('WECHAT_INVALID_REQUEST', '要合成的文本为空', '给 wx_send_voice 传非空 text');
  if (!outDir) return fail('WECHAT_VOICE_TTS_FAILED', '缺少受管语音输出目录', '');
  const providerRaw = String(ttsConfig.provider ?? '').trim().toLowerCase();
  const provider = providerRaw || 'voxd';
  if (!WECHAT_TTS_PROVIDERS.includes(provider)) {
    return fail('WECHAT_VOICE_NOT_CONFIGURED', '语音合成供应商未配置或不受支持', 'wechat.voice.tts.provider 可设为 voxd（本机现有语音服务）、local、openai、dashscope');
  }
  if (provider === 'voxd' || provider === 'local') {
    const base = normalizeBaseUrl(baseUrl || env?.WECHAT_TTS_BASE_URL || '', 'http://127.0.0.1:8765');
    try {
      const out = await synthesizeToFile({
        text: say, character, voice: typeof ttsConfig.voice === 'string' ? ttsConfig.voice : '', style,
        baseUrl: base, timeoutMs, outDir, fetchImpl,
      });
      const file = out && typeof out.path === 'string' ? out.path : '';
      if (!file || !fs.existsSync(file)) return fail('WECHAT_VOICE_TTS_FAILED', '语音合成没有产出音频文件', '检查本机语音服务（voxd）是否运行；不会发送空音频');
      return { ok: true, path: file, durationMs: Number(out.durationMs) || 0, provider, cached: out.cached === true };
    } catch (error) {
      const message = String(error?.message ?? error).replace(/Bearer\s+\S+/gi, 'Bearer ***').slice(0, 200);
      return fail('WECHAT_VOICE_TTS_FAILED', `语音合成失败：${message}`, '确认本机语音服务/voxd 在运行且语音包可用；不会假装发出语音');
    }
  }
  // OpenAI 兼容 /audio/speech
  if (typeof fetchImpl !== 'function') return fail('WECHAT_VOICE_TTS_FAILED', '没有可用的 fetch 实现', '');
  const key = await resolveVoiceKey({ keyRef: ttsConfig.keyRef, provider, env, dshHome, credentials });
  if (!key.configured) return fail('WECHAT_VOICE_KEY_MISSING', key.error, key.hint);
  const model = isNonEmpty(ttsConfig.model) ? ttsConfig.model.trim() : DEFAULT_TTS_MODEL[provider];
  const base = normalizeBaseUrl(baseUrl || env?.WECHAT_TTS_BASE_URL || '', DEFAULT_TTS_BASE[provider]);
  const voice = isNonEmpty(ttsConfig.voice) ? ttsConfig.voice.trim() : 'alloy';
  let res;
  try {
    res = await fetchImpl(`${base}/audio/speech`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input: say, voice, response_format: 'wav' }),
      signal: timeoutSignal(timeoutMs),
    });
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    return fail('WECHAT_VOICE_TTS_FAILED', timedOut ? '语音合成请求超时' : '语音合成请求失败（无法连接供应商）', '稍后重试或检查供应商配置；不会假装发出语音');
  }
  if (res.status === 401 || res.status === 403) return fail('WECHAT_VOICE_KEY_REJECTED', `语音合成供应商拒绝了密钥（HTTP ${res.status}）`, '检查 keyRef 对应密钥是否有效/有语音合成权限');
  if (!res.ok) return fail('WECHAT_VOICE_TTS_FAILED', `语音合成供应商返回 HTTP ${res.status}`, '稍后重试；持续失败检查供应商配置与额度');
  let bytes;
  try { bytes = Buffer.from(await res.arrayBuffer()); } catch { bytes = null; }
  if (!bytes || bytes.length === 0) return fail('WECHAT_VOICE_TTS_FAILED', '语音合成供应商返回空音频', '不会发送空音频');
  const ctype = String(res.headers?.get?.('content-type') ?? '').toLowerCase();
  const ext = ctype.includes('mpeg') || ctype.includes('mp3') ? '.mp3' : (ctype.includes('ogg') ? '.ogg' : '.wav');
  const name = `tts_${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 20)}${ext}`;
  const file = path.join(outDir, name);
  try {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(file, bytes, { mode: 0o600 });
  } catch { return fail('WECHAT_VOICE_TTS_FAILED', '语音音频写入受管目录失败', '检查数据目录权限与磁盘空间'); }
  let durationMs = 0;
  if (ext === '.wav') { try { durationMs = wavDurationMs(bytes); } catch { durationMs = 0; } }
  return { ok: true, path: file, durationMs, provider, cached: false };
}
