/**
 * @file src/capabilities/result.js
 * @role 统一信封/错误形状/结果校验与脱敏（纯函数）。
 * @exports truncate, looksLikeSecret, sanitizeText, makeError, errorEnvelope, successEnvelope,
 *          pendingEnvelope, normalizeHookError, validateResult, pickResultKeys, RESULT_KEYS
 * @note 错误只回 code/error/hint/retryable/details（安全字段）；绝不回原始响应头/堆栈/密钥。
 */
import { ERROR_CODES, isKnownErrorCode, MODEL_CAPABILITIES } from './constants.js';

export function truncate(text, max = 240) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

const SECRET_PATTERNS = [
  /(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[baprs]|AKIA|ASIA|AIza)[-_A-Za-z0-9]{6,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]{4,})?\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)\s*[:=]\s*[^\s,;]+/gi,
  /\b[A-Fa-f0-9]{40,}\b/g,
];

/** 任意字符串里是否像密钥/凭据（用于 manifest 校验、错误脱敏、日志兜底）。 */
export function looksLikeSecret(value) {
  const s = String(value ?? '');
  if (!s) return false;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(s)) return true;
  }
  // 高熵单 token（≥32 位字母数字混合、少见分隔符）：只对没有空白/斜杠的整串判。
  if (/^[A-Za-z0-9_\-+=]{32,}$/.test(s) && /[A-Za-z]/.test(s) && /\d/.test(s)) {
    const distinct = new Set(s).size;
    if (distinct >= 10) return true;
  }
  return false;
}

/** 脱敏任意短文本：去掉密钥样片段、Authorization 头、堆栈行与换行。 */
export function sanitizeText(value, max = 240) {
  let s = String(value ?? '').replace(/[\r\n\t]+/g, ' ');
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    s = s.replace(re, '[已隐藏]');
  }
  s = s.replace(/\s+at\s+\S+:\d+:\d+/g, '');
  // 任何残留的超长连续 token 都折叠，避免把假密钥带出去。
  s = s.replace(/[A-Za-z0-9_\-+=]{32,}/g, '[已隐藏]');
  return truncate(s.trim(), max);
}

/**
 * 构造统一错误对象。未知 code 一律落 CAPABILITY_PROVIDER_ERROR（适配器）/ CAPABILITY_INTERNAL（内核由调用方指定）。
 * @param {string} code
 * @param {{message?:string,hint?:string,retryable?:boolean,details?:object,providerFallback?:boolean}} [opts]
 */
export function makeError(code, opts = {}) {
  let safeCode = typeof code === 'string' && code ? code : 'CAPABILITY_INTERNAL';
  if (!isKnownErrorCode(safeCode)) safeCode = opts.providerFallback === false ? 'CAPABILITY_INTERNAL' : 'CAPABILITY_PROVIDER_ERROR';
  const def = ERROR_CODES[safeCode];
  const message = opts.message !== undefined && opts.message !== null && String(opts.message).trim()
    ? sanitizeText(opts.message, 240) : def.human;
  const hint = opts.hint !== undefined && opts.hint !== null && String(opts.hint).trim()
    ? sanitizeText(opts.hint, 240) : def.hint;
  const error = {
    code: safeCode,
    error: message || def.human,
    hint: hint || def.hint,
    retryable: typeof opts.retryable === 'boolean' ? opts.retryable : def.retryable,
  };
  if (opts.details && typeof opts.details === 'object' && !Array.isArray(opts.details)) {
    error.details = safeDetails(opts.details);
  }
  return error;
}

/** details 只放安全字段：标量/小数组；把密钥样值脱敏、长串截断、嵌套限制一层。 */
export function safeDetails(input, depth = 0) {
  const out = {};
  for (const [key, raw] of Object.entries(input || {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)) continue;
    if (raw === null || typeof raw === 'boolean') { out[key] = raw; continue; }
    if (typeof raw === 'number') { if (Number.isFinite(raw)) out[key] = raw; continue; }
    if (typeof raw === 'string') { out[key] = sanitizeText(raw, 240); continue; }
    if (Array.isArray(raw) && depth === 0) {
      out[key] = raw.slice(0, 20).map((item) => {
        if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item))) return item;
        if (typeof item === 'string') return sanitizeText(item, 160);
        if (item && typeof item === 'object' && !Array.isArray(item)) return safeDetails(item, depth + 1);
        return null;
      });
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw) && depth === 0) {
      out[key] = safeDetails(raw, depth + 1);
    }
  }
  return out;
}

/** 归一任意钩子抛出的错误对象：不携带原始 message/stack（除非是内核自己可信构造的）。 */
export function normalizeHookError(error, fallbackCode = 'CAPABILITY_PROVIDER_ERROR') {
  if (error && error.__capability === true && isKnownErrorCode(error.code)) {
    return makeError(error.code, { message: error.message, hint: error.hint, retryable: error.retryable, details: error.details });
  }
  if (error && typeof error.code === 'string' && isKnownErrorCode(error.code) && error.expose === true) {
    return makeError(error.code, { message: error.message, hint: error.hint, retryable: error.retryable });
  }
  // 未受信任的原始异常：只映射已知语义码，不回显 message。
  const raw = String(error?.code ?? error?.name ?? '').toUpperCase();
  let code = fallbackCode;
  if (['ETIMEDOUT', 'TIMEOUT', 'CAPABILITY_TIMEOUT'].includes(raw)) code = 'CAPABILITY_TIMEOUT';
  else if (['ABORTERROR', 'ABORT_ERR', 'CANCELLED', 'CANCELED'].includes(raw)) code = 'CAPABILITY_CANCELLED';
  else if (['RATE_LIMIT', 'RATE_LIMITED', 'TOO_MANY_REQUESTS', '429'].includes(raw)) code = 'CAPABILITY_RATE_LIMITED';
  else if (['QUOTA', 'QUOTA_EXCEEDED', 'INSUFFICIENT_QUOTA', '402'].includes(raw)) code = 'CAPABILITY_QUOTA_EXCEEDED';
  else if (['MEDIA_INVALID', 'CAPABILITY_MEDIA_INVALID'].includes(raw)) code = 'CAPABILITY_MEDIA_INVALID';
  else if (['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'EAI_AGAIN'].includes(raw)) code = 'CAPABILITY_UNAVAILABLE';
  return makeError(code, { providerFallback: isKnownErrorCode(code) && code !== 'CAPABILITY_PROVIDER_ERROR' ? false : true });
}

function baseEnvelope({ capability, taskId, status, adapter, model }) {
  const env = { ok: false };
  if (capability !== undefined) env.capability = capability;
  if (taskId !== undefined) env.taskId = taskId;
  if (status !== undefined) env.status = status;
  if (adapter !== undefined) env.adapter = adapter;
  if (model !== undefined) env.model = model;
  return env;
}

/** 失败信封：`{ok:false, capability?, taskId?, status?:'failed'|'cancelled', error, ...}`。 */
export function errorEnvelope(error, extra = {}) {
  const err = error && error.code && ERROR_CODES[error.code] ? error : makeError('CAPABILITY_INTERNAL');
  const env = baseEnvelope(extra);
  env.ok = false;
  if (extra.status === undefined) env.status = 'failed';
  if (extra.adapter !== undefined) env.adapter = extra.adapter;
  if (extra.model !== undefined) env.model = extra.model;
  if (extra.result !== undefined) env.result = extra.result;
  if (extra.progress !== undefined) env.progress = extra.progress;
  if (extra.usage !== undefined) env.usage = extra.usage;
  if (extra.budget !== undefined) env.budget = extra.budget;
  if (extra.trace !== undefined) env.trace = extra.trace;
  env.error = err;
  return env;
}

/** 成功信封（同步完成或异步中间态）。 */
export function successEnvelope(extra = {}) {
  const env = baseEnvelope(extra);
  env.ok = true;
  if (extra.result !== undefined) env.result = extra.result;
  if (extra.progress !== undefined) env.progress = extra.progress;
  if (extra.usage !== undefined) env.usage = extra.usage;
  if (extra.budget !== undefined) env.budget = extra.budget;
  if (extra.trace !== undefined) env.trace = extra.trace;
  env.error = null;
  return env;
}

/** 各能力成功结果的顶层键（剥离未知字段；避免把适配器私有字段/潜在敏感值带出去）。 */
export const RESULT_KEYS = Object.freeze({
  text: Object.freeze(['text', 'finishReason', 'usage']),
  understand_video: Object.freeze(['text', 'summary', 'segments', 'frames', 'citations', 'source']),
  understand_audio: Object.freeze(['text', 'language', 'segments', 'speakers', 'music', 'separations', 'source']),
  speak: Object.freeze(['media', 'text', 'voice', 'language', 'durationMs', 'format']),
  sing: Object.freeze(['media', 'text', 'voice', 'language', 'durationMs', 'format', 'kind', 'lyrics']),
  song: Object.freeze(['media', 'title', 'lyrics', 'instrumental', 'durationMs']),
  image: Object.freeze(['media', 'revisedPrompt', 'seed']),
  video: Object.freeze(['media', 'poster', 'durationMs', 'width', 'height', 'audio', 'takeId', 'shot']),
});

export function pickResultKeys(capability, result) {
  const keys = RESULT_KEYS[capability];
  if (!keys || !result || typeof result !== 'object' || Array.isArray(result)) return null;
  const out = {};
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(result, key)) out[key] = result[key];
  return out;
}

/**
 * 结果校验（宽松但 fail-closed）：必须是普通对象；关键能力必须有形状对的核心字段。
 * 返回 `{ok:true, result: 剥离合法的结果}` 或 `{ok:false, error: CAPABILITY_PROVIDER_ERROR}`。
 */
export function validateResult(capability, raw) {
  if (!MODEL_CAPABILITIES.includes(capability)) return { ok: false, error: makeError('CAPABILITY_UNKNOWN_CAPABILITY') };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: makeError('CAPABILITY_PROVIDER_ERROR', { message: '适配器返回的结果不是对象', providerFallback: false }) };
  }
  const result = pickResultKeys(capability, raw);
  const bad = (what) => ({ ok: false, error: makeError('CAPABILITY_PROVIDER_ERROR', { message: `适配器返回的结果缺少/弄错了 ${what}`, providerFallback: false }) });
  if (capability === 'text' && typeof result.text !== 'string') return bad('text');
  if (capability === 'understand_video' && typeof result.text !== 'string') return bad('text');
  if (capability === 'understand_audio') {
    const hasAny = typeof result.text === 'string' || Array.isArray(result.segments) || (result.music && typeof result.music === 'object') || Array.isArray(result.separations);
    if (!hasAny) return bad('text/segments/music/separations');
    if (result.source !== undefined && (!result.source || typeof result.source !== 'object')) return bad('source');
  }
  if (['speak', 'sing', 'song', 'image', 'video'].includes(capability)) {
    if (!Array.isArray(result.media) || result.media.length === 0) return bad('media');
    for (const m of result.media) {
      if (!m || typeof m !== 'object' || !['image', 'video', 'audio', 'file'].includes(m.kind)) return bad('media[].kind');
      if (m.mediaId !== undefined && typeof m.mediaId !== 'string') return bad('media[].mediaId');
      if (m.path !== undefined && typeof m.path !== 'string') return bad('media[].path');
      if (m.path && looksLikeSecret(m.path)) return bad('media[].path');
    }
  }
  return { ok: true, result };
}
