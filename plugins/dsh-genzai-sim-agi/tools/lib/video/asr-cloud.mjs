/**
 * @file video/asr-cloud.mjs
 * @role 云端升级位：DashScope `qwen3-asr-flash`（OpenAI 兼容 chat/completions）。
 * @exports CLOUD_PROVIDER, CLOUD_MODEL, CLOUD_KEY_REF, CLOUD_BASE_URL_DEFAULT,
 *          CLOUD_PRICE_CNY_PER_SEC, CLOUD_MAX_AUDIO_BYTES, cloudKey, cloudBaseUrl, cloudPrice,
 *          buildCloudRequest, parseCloudReply, redactCloud, transcribeCloud,
 *          readCloudUsage, recordCloudUsage, cloudUsageSnapshot
 * @note 默认 **0 出网**：只有 `cloud=true` 的自动兜底或显式 `provider='cloud-dashscope'` 才会调用。
 *       key 只从 `GENZAI_ASR_KEY` 读，只放 `Authorization` 头，**不进日志/返回值/usage.json**。
 *       价格按官方北京地域 `0.00022 元/秒`（2026-12 文档）；可用 `GENZAI_ASR_PRICE_CNY_PER_SEC` 覆盖。
 *       Qwen3-ASR-Flash 通过 OpenAI 兼容接口不返回时间戳，所以段就是 `[0, 窗口]`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { videoUsageFile } from './store.mjs';

export const CLOUD_PROVIDER = 'cloud-dashscope';
export const CLOUD_MODEL = 'qwen3-asr-flash';
export const CLOUD_KEY_REF = 'GENZAI_ASR_KEY';
export const CLOUD_BASE_URL_DEFAULT = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const CLOUD_PRICE_CNY_PER_SEC = 0.00022;
export const CLOUD_MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const CLOUD_TIMEOUT_MS = 120000;
export const CLOUD_USAGE_VERSION = 1;

/** 读 key（只给请求头；不要打印/返回给页面）。 */
export function cloudKey(env = process.env) {
  return String(env?.[CLOUD_KEY_REF] ?? '').trim();
}

/** 接口 base（可换 Workspace 专属域名：`GENZAI_ASR_BASE_URL`）。 */
export function cloudBaseUrl(env = process.env) {
  return String(env?.GENZAI_ASR_BASE_URL || CLOUD_BASE_URL_DEFAULT).replace(/\/+$/, '');
}

/** 单价（元/秒）。 */
export function cloudPrice(env = process.env) {
  const n = Number(env?.GENZAI_ASR_PRICE_CNY_PER_SEC);
  return Number.isFinite(n) && n >= 0 ? n : CLOUD_PRICE_CNY_PER_SEC;
}

/** 抹掉 key/Authorization（云端错误兜底）。 */
export function redactCloud(text, key = '') {
  let out = String(text ?? '');
  if (key) out = out.split(key).join('***');
  return out
    .replace(/\b(bearer)\s+\S+/gi, '$1 ***')
    .replace(/\b(api[_-]?key|token|authorization)\s*[:=]\s*\S+/gi, '$1=***')
    .slice(0, 500);
}

function timeoutSignal(ms) {
  const value = Math.max(1000, Number(ms) || CLOUD_TIMEOUT_MS);
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(value) : undefined;
}

/**
 * 组装 OpenAI 兼容请求体（纯函数，测试用）。
 * @param {{wavBuffer:Buffer, language?:string, model?:string, enableItn?:boolean}} p
 */
export function buildCloudRequest({ wavBuffer, language = 'zh', model = CLOUD_MODEL, enableItn = false } = {}) {
  const b64 = Buffer.from(wavBuffer ?? Buffer.alloc(0)).toString('base64');
  const lang = String(language ?? '').trim();
  const asrOptions = {};
  if (lang && lang !== 'auto') asrOptions.language = lang;
  asrOptions.enable_itn = enableItn === true;
  return {
    model: String(model || CLOUD_MODEL),
    messages: [{
      role: 'user',
      content: [{
        type: 'input_audio',
        input_audio: { data: `data:audio/wav;base64,${b64}` },
      }],
    }],
    stream: false,
    asr_options: asrOptions,
  };
}

/**
 * DashScope 回包 → 统一结果（纯函数）。
 * @param {object} body
 * @param {{durationSec?:number, ms?:number, pricePerSec?:number, model?:string}} [opts]
 */
export function parseCloudReply(body, { durationSec = 0, ms = 0, pricePerSec = CLOUD_PRICE_CNY_PER_SEC, model = CLOUD_MODEL } = {}) {
  const base = { provider: CLOUD_PROVIDER, model: String(model || CLOUD_MODEL), cached: false };
  if (!body || body.error) {
    const message = body?.error?.message || body?.message || '云端 ASR 返回错误';
    return { ok: false, ...base, code: 'ASR_CLOUD_API', error: String(message).slice(0, 400), hint: '看 DashScope 控制台/网络；云端失败不会静默换本地重试' };
  }
  const content = body?.choices?.[0]?.message?.content;
  const text = String(content ?? '').trim();
  const annotation = Array.isArray(body?.choices?.[0]?.message?.annotations)
    ? body.choices[0].message.annotations.find((a) => a && a.language)
    : null;
  const lang = String(annotation?.language || body?.language || '');
  const seconds = Math.max(0, Number(body?.usage?.seconds ?? body?.usage?.audio_seconds ?? durationSec) || 0);
  const price = Number.isFinite(Number(pricePerSec)) ? Number(pricePerSec) : CLOUD_PRICE_CNY_PER_SEC;
  const cny = Number((seconds * price).toFixed(6));
  const dur = Math.max(0, Number(durationSec) || 0);
  const segments = text ? [{ from: 0, to: Number(dur.toFixed(3)), text }] : [];
  return {
    ok: true,
    ...base,
    text,
    segments,
    lang,
    ms: Math.max(0, Number(ms) || 0),
    cost: { seconds, cny, pricePerSec: price, model: base.model },
    usage: { seconds },
  };
}

/** usage 文件默认路径（测试可传 file）。 */
function usageFileOf(file = '') {
  return file ? path.resolve(String(file)) : videoUsageFile();
}

function emptyUsage() {
  return { v: CLOUD_USAGE_VERSION, updatedAt: '', total: { calls: 0, seconds: 0, cny: 0, failedCalls: 0 }, byDay: {}, last: null };
}

function normalizeUsage(raw) {
  const base = emptyUsage();
  if (!raw || typeof raw !== 'object') return base;
  const total = raw.total && typeof raw.total === 'object' ? raw.total : {};
  const num = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0);
  return {
    v: CLOUD_USAGE_VERSION,
    updatedAt: String(raw.updatedAt || ''),
    total: {
      calls: Math.round(num(total.calls)),
      seconds: Number(num(total.seconds).toFixed(3)),
      cny: Number(num(total.cny).toFixed(6)),
      failedCalls: Math.round(num(total.failedCalls)),
    },
    byDay: raw.byDay && typeof raw.byDay === 'object' ? raw.byDay : {},
    last: raw.last && typeof raw.last === 'object' ? raw.last : null,
  };
}

/** 读记账（坏 JSON 当空账本，不抛）。 */
export function readCloudUsage({ file = '' } = {}) {
  const target = usageFileOf(file);
  try {
    return { ok: true, file: target, usage: normalizeUsage(JSON.parse(fs.readFileSync(target, 'utf8'))) };
  } catch (error) {
    return { ok: false, file: target, usage: emptyUsage(), error: error?.code === 'ENOENT' ? '' : String(error?.message || error) };
  }
}

function dayOf(now = Date.now) {
  const d = new Date(now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 记一次云端调用（原子写；只写秒/元/次数，不写 key/音频/文本）。
 * @returns {{ok:boolean,file:string,usage:object,error?:string}}
 */
export function recordCloudUsage({
  file = '', seconds = 0, cny = 0, ok = true, sourceId = '', now = Date.now,
} = {}) {
  const target = usageFileOf(file);
  const current = readCloudUsage({ file: target }).usage;
  const sec = Math.max(0, Number(seconds) || 0);
  const cost = Math.max(0, Number(cny) || 0);
  const day = dayOf(now);
  const dayEntry = current.byDay[day] && typeof current.byDay[day] === 'object'
    ? { ...current.byDay[day] }
    : { calls: 0, seconds: 0, cny: 0 };
  if (ok === false) {
    current.total.failedCalls += 1;
  } else {
    current.total.calls += 1;
    current.total.seconds = Number((current.total.seconds + sec).toFixed(3));
    current.total.cny = Number((current.total.cny + cost).toFixed(6));
    dayEntry.calls += 1;
    dayEntry.seconds = Number((Number(dayEntry.seconds || 0) + sec).toFixed(3));
    dayEntry.cny = Number((Number(dayEntry.cny || 0) + cost).toFixed(6));
  }
  current.byDay[day] = dayEntry;
  current.updatedAt = new Date(now()).toISOString();
  current.last = { at: current.updatedAt, ok: ok !== false, seconds: sec, cny: cost, sourceId: String(sourceId || '').slice(0, 120) };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, target);
    return { ok: true, file: target, usage: current };
  } catch (error) {
    try { fs.rmSync(`${target}.${process.pid}.tmp`, { force: true }); } catch {}
    return { ok: false, file: target, usage: current, error: String(error?.message || error) };
  }
}

/** 给页面/状态的只读快照（不含 key/音频/文本）。 */
export function cloudUsageSnapshot({ file = '' } = {}) {
  const { usage, file: target } = readCloudUsage({ file });
  return {
    file: target,
    calls: usage.total.calls,
    failedCalls: usage.total.failedCalls,
    seconds: usage.total.seconds,
    cny: usage.total.cny,
    cnyLabel: `¥${usage.total.cny.toFixed(4)}`,
    last: usage.last,
  };
}

/**
 * 调 DashScope 转写一个 wav（只允许 cloud=true 的调用方使用）。
 * @returns {Promise<object>} 统一结果 / `{ok:false,code,error,hint}`
 */
export async function transcribeCloud({
  wavPath = '', durationSec = 0, language = 'zh', env = process.env, key = '',
  baseUrl = '', fetchImpl = globalThis.fetch, timeoutMs = CLOUD_TIMEOUT_MS,
  usageFile = '', sourceId = '', now = Date.now, pricePerSec = undefined, record = true,
} = {}) {
  const started = now();
  const base = { provider: CLOUD_PROVIDER, model: CLOUD_MODEL, cached: false };
  const account = (ok, seconds = 0, cny = 0) => {
    if (record) recordCloudUsage({ file: usageFile, ok, seconds, cny, sourceId, now });
  };
  const token = String(key || cloudKey(env));
  if (!token) {
    return {
      ok: false, ...base, code: 'ASR_CLOUD_KEY_MISSING',
      error: `没有配置云端 ASR key（${CLOUD_KEY_REF}）`,
      hint: `要在页面/环境变量里配置 ${CLOUD_KEY_REF}；默认 0 出网，本地耳朵不受影响`,
    };
  }
  if (!wavPath || !fs.existsSync(String(wavPath))) {
    return { ok: false, ...base, code: 'ASR_FILE_MISSING', error: `找不到音频：${String(wavPath)}`, hint: '' };
  }
  let buffer;
  try { buffer = fs.readFileSync(String(wavPath)); } catch (error) {
    return { ok: false, ...base, code: 'ASR_FILE_READ', error: String(error?.message || error), hint: '' };
  }
  const encodedBytes = Math.ceil((buffer.length / 3) * 4);
  if (buffer.length > CLOUD_MAX_AUDIO_BYTES || encodedBytes > CLOUD_MAX_AUDIO_BYTES) {
    return {
      ok: false, ...base, code: 'ASR_CLOUD_AUDIO_TOO_LARGE',
      error: `云端单次音频上限 10MB（当前 ${(buffer.length / 1024 / 1024).toFixed(1)}MB，base64 后 ${(encodedBytes / 1024 / 1024).toFixed(1)}MB）`,
      hint: '云端升级位只适合片段（约 ≤3 分钟 16k wav）；长片请用本地 SenseVoice',
    };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, ...base, code: 'ASR_NO_FETCH', error: '当前 Node 没有 fetch', hint: '' };
  }
  const price = Number.isFinite(Number(pricePerSec)) ? Number(pricePerSec) : cloudPrice(env);
  const url = `${String(baseUrl || cloudBaseUrl(env)).replace(/\/+$/, '')}/chat/completions`;
  let res = null;
  let body = null;
  let failure = null;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(buildCloudRequest({ wavBuffer: buffer, language })),
      signal: timeoutSignal(timeoutMs),
    });
    try { body = await res.json(); } catch {}
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    failure = timedOut
      ? { code: 'ASR_CLOUD_TIMEOUT', error: `云端 ${Math.round(timeoutMs / 1000)} 秒没响应`, hint: '检查网络；云端默认关，失败不会静默改本地' }
      : { code: 'ASR_CLOUD_UNREACHABLE', error: redactCloud(error?.message || error, token), hint: '检查网络/代理；不需要云端就关掉 cloud' };
  }
  if (failure) {
    account(false);
    return { ok: false, ...base, ...failure };
  }
  if (res.status === 401 || res.status === 403) {
    account(false);
    return { ok: false, ...base, code: 'ASR_CLOUD_AUTH', error: `云端鉴权失败 HTTP ${res.status}`, hint: `检查 ${CLOUD_KEY_REF}（只写引用名，不打印值）与地域` };
  }
  if (!res.ok || !body || body.error) {
    const message = body?.error?.message || body?.message || `HTTP ${res.status}`;
    account(false);
    return {
      ok: false, ...base, code: 'ASR_CLOUD_HTTP',
      error: redactCloud(message, token),
      hint: 'DashScope 控制台看额度/模型权限；云端失败不静默改本地',
    };
  }
  const parsed = parseCloudReply(body, { durationSec, ms: now() - started, pricePerSec: price });
  if (parsed.ok) {
    account(true, parsed.cost?.seconds || 0, parsed.cost?.cny || 0);
  } else {
    account(false);
  }
  return parsed;
}
