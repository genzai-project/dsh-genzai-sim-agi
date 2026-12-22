/**
 * @file lib/capabilities/mirli-voice.js
 * @role P80-S4 Mirli 发声（speak）HTTP 客户端：只连 127.0.0.1:17494 的 Mirli 工作台，
 *       健康/模型目录/说话任务/轮询/取消/取音频/建克隆音色；模型 id 运行时读 `/api/models`，不写死猜测。
 * @exports MIRLI_ADAPTER_ID, DEFAULT_MIRLI_URL, MIRLI_CSRF_HEADER, MIRLI_MAX_CHARS, MIRLI_MAX_AUDIO_BYTES,
 *          MIRLI_MODELS, MIRLI_MODEL_KINDS, MIRLI_TIMEOUTS, MIRLI_ERROR_CODES, mirliError, sanitizeMirliText,
 *          mapMirliErrorToCapability, resolveMirliBaseUrl, resolveMirliOptions, normalizeMirliModels,
 *          pickMirliModel, pickLanguageParam, parseSoundFilename, buildSpeakBody, createMirliClient
 * @note 三条硬约束（S1 已核源码，不是猜的）：
 *       ① Mirli 的 onRequest 只服务回环 Host（`app.ts` 的 LOOPBACK_HOSTS），所以只允许 127.0.0.1/localhost/::1；
 *       ② 变更型 `/api/*` 请求必须带 JSON Content-Type 或 `x-soundbox` 头（`app.ts` 的 CSRF 分支），否则 403；
 *          Node 的 fetch（undici）会按 Fetch 规范丢掉手写的 `Host` 头，Host 由 URL 决定——
 *          这里仍显式传一份作契约自证与离线测试可见，真实请求的 Host 由 baseUrl 保证是 127.0.0.1:17494；
 *       ③ `/api/speak` 返回 202 {job_id}，`result.sounds[]` 是**音色库 sound id**（不是文件路径），
 *          要再 GET /api/sounds/{id} 拿 `file`，再 GET /files/{file} 取音频字节。
 *       错误文案只给人话与错误码：不打印本机路径、不打印被合成的正文、不打印 token。
 */
import { parseWavInfo } from './voice-local.js';

export const MIRLI_ADAPTER_ID = 'local.mirli.tts';
/** 本机回环地址；改端口请用 GENZAI_MIRLI_URL（仍必须是回环主机名）。 */
export const DEFAULT_MIRLI_URL = 'http://127.0.0.1:17494';
/** 变更型 /api 请求的 CSRF 头（Mirli 只判断“有没有”，值不参与校验）。 */
export const MIRLI_CSRF_HEADER = 'x-soundbox';
export const MIRLI_CSRF_VALUE = '1';
/** 单次说话最多 300 字（与本地 VoxCPM2 适配器同口径；更长请拆句）。 */
export const MIRLI_MAX_CHARS = 300;
/** 取回来的音频字节上限（10 分钟 48kHz 单声道 16bit ≈ 57MB，留余量）。 */
export const MIRLI_MAX_AUDIO_BYTES = 96 * 1024 * 1024;
export const MIRLI_MAX_REFERENCE_BYTES = 10 * 1024 * 1024;

/**
 * 适配器对角色声明的“稳定模型 id”（manifest 里就是这两个）→ 运行时再按 `/api/models` 解析成 Mirli 的真实模型 id。
 * 这样模型族改名/换权重时不用改代码或 manifest。
 */
export const MIRLI_MODELS = Object.freeze({ voxcpm2: 'mirli-voxcpm2', cosyvoice3: 'mirli-cosyvoice3' });
export const MIRLI_MODEL_KINDS = Object.freeze({
  [MIRLI_MODELS.voxcpm2]: Object.freeze({ kind: 'default', match: /voxcpm\s*-?\s*2/i, label: 'VoxCPM2（默认音色）' }),
  [MIRLI_MODELS.cosyvoice3]: Object.freeze({ kind: 'clone', match: /cosyvoice\s*-?\s*3?/i, label: 'CosyVoice3（参考音频克隆）' }),
});

export const MIRLI_TIMEOUTS = Object.freeze({
  /** 健康探测要短：首页/能力列表会调它。 */
  healthMs: 1200,
  /** 单次 HTTP 请求（提交、查询、取文件元数据）。 */
  requestMs: 15000,
  /** 一次说话任务的总等待（含排队与推理）。 */
  jobMs: 300000,
  /** 轮询间隔。 */
  pollMs: 700,
});

/** 客户端自己产生的错误码（全部大写、稳定；上层再映射成 CAPABILITY_*）。 */
export const MIRLI_ERROR_CODES = Object.freeze({
  notConfigured: 'MIRLI_NOT_CONFIGURED',
  unavailable: 'MIRLI_UNAVAILABLE',
  timeout: 'MIRLI_TIMEOUT',
  forbidden: 'MIRLI_FORBIDDEN',
  rateLimited: 'MIRLI_RATE_LIMITED',
  rejected: 'MIRLI_REJECTED',
  serviceError: 'MIRLI_SERVICE_ERROR',
  badResponse: 'MIRLI_BAD_RESPONSE',
  jobFailed: 'MIRLI_JOB_FAILED',
  jobTimeout: 'MIRLI_JOB_TIMEOUT',
  jobLost: 'MIRLI_JOB_LOST',
  cancelled: 'MIRLI_CANCELLED',
  badAudio: 'MIRLI_BAD_AUDIO',
  modelNotFound: 'MIRLI_MODEL_NOT_FOUND',
  invalidArgs: 'MIRLI_INVALID_ARGS',
  urlNotLoopback: 'MIRLI_URL_NOT_LOOPBACK',
});

export function mirliError(code, message = '', hint = '', extra = {}) {
  const error = new Error(sanitizeMirliText(message || code, 220));
  error.__capability = true;
  error.code = String(code || 'MIRLI_UNAVAILABLE');
  if (hint) error.hint = sanitizeMirliText(hint, 220);
  Object.assign(error, extra);
  return error;
}

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * 日志/错误脱敏：抹掉 Bearer、密钥样串、Windows/POSIX 绝对路径、控制字符，并截断。
 * 只用于“给人看的字”，不用于恢复原文。
 */
export function sanitizeMirliText(text, maxLen = 240) {
  let s = String(text ?? '').replace(CONTROL_CHARS, ' ').replace(/\r?\n+/g, ' ');
  s = s.replace(/Bearer\s+[A-Za-z0-9._:-]+/gi, 'Bearer ***').replace(/\bsk-[A-Za-z0-9._:-]{6,}/g, 'sk-***');
  // Windows 绝对路径 / UNC（音频引擎的错误里常见）
  s = s.replace(/[A-Za-z]:[\\/][^\s"'<>|]+/g, '<本机路径>');
  s = s.replace(/\\\\[^\s"'<>|]+/g, '<共享路径>');
  // POSIX 常见绝对路径
  s = s.replace(/(^|\s)\/(?:home|root|tmp|opt|var|mnt|usr|etc|Users)\/[^\s"'<>|]+/g, '$1<本机路径>');
  s = s.trim();
  return s.slice(0, Math.max(16, Number(maxLen) || 240));
}

/**
 * Mirli 侧错误 → 统一能力错误码 + 人话 hint（不泄漏路径/正文）。
 * 映射口径：能自救的给“去发声页启动 Mirli / 检查 17494 / 检查 token”，不能自救的如实说失败。
 */
export function mapMirliErrorToCapability(error) {
  const code = String(error?.code || '');
  const message = sanitizeMirliText(error?.message || 'Mirli 发声失败（已脱敏）', 220);
  const hintOf = (fallback) => sanitizeMirliText(error?.hint || fallback, 220);
  if (code === MIRLI_ERROR_CODES.notConfigured) return { code: 'CAPABILITY_NOT_CONFIGURED', error: message, hint: hintOf('本机没找到 Mirli 的运行/启动文件；不会自动下载安装') };
  if (code === MIRLI_ERROR_CODES.forbidden) return { code: 'CAPABILITY_UNAVAILABLE', error: message, hint: hintOf('Mirli 拒绝了请求：确认它监听 127.0.0.1:17494；若设了 MIRLI_API_TOKEN，需要同值才能调用'), retryable: false };
  if (code === MIRLI_ERROR_CODES.rateLimited) return { code: 'CAPABILITY_RATE_LIMITED', error: message, hint: hintOf('Mirli 限流，稍后再试'), retryable: true };
  if (code === MIRLI_ERROR_CODES.invalidArgs) return { code: 'CAPABILITY_INVALID_ARGS', error: message, hint: hintOf('检查 text/voice/language 后再试') };
  if (code === MIRLI_ERROR_CODES.modelNotFound) return { code: 'CAPABILITY_NOT_CONFIGURED', error: message, hint: hintOf('Mirli 里没有可用的 VoxCPM2 / CosyVoice3 模型；先在 Mirli 模型页启用并加载') };
  if (code === MIRLI_ERROR_CODES.cancelled) return { code: 'CAPABILITY_CANCELLED', error: message, hint: '' };
  if (code === MIRLI_ERROR_CODES.timeout) return { code: 'CAPABILITY_TIMEOUT', error: message, hint: hintOf('Mirli 响应超时；稍后重试或缩短文本'), retryable: true };
  if (code === MIRLI_ERROR_CODES.jobTimeout) return { code: 'CAPABILITY_TIMEOUT', error: message, hint: hintOf('说话任务超时，已请求 Mirli 取消；稍后重试或缩短文本'), retryable: true };
  if (code === MIRLI_ERROR_CODES.jobLost) return { code: 'CAPABILITY_UNAVAILABLE', error: message, hint: hintOf('Mirli 可能重启过或任务已过期；重新发起一次'), retryable: true };
  if (code === MIRLI_ERROR_CODES.badAudio) return { code: 'CAPABILITY_MEDIA_INVALID', error: message, hint: hintOf('Mirli 产出的不是有效 WAV；换一句或换模型重试') };
  if (code === MIRLI_ERROR_CODES.jobFailed || code === MIRLI_ERROR_CODES.serviceError) return { code: 'CAPABILITY_PROVIDER_ERROR', error: message, hint: hintOf('Mirli 侧合成失败；看 Mirli 日志（本适配器不回显原始输出）'), retryable: true };
  if (code === MIRLI_ERROR_CODES.badResponse || code === MIRLI_ERROR_CODES.rejected) return { code: 'CAPABILITY_PROVIDER_ERROR', error: message, hint: hintOf('Mirli 返回的结构不对；确认版本匹配后再试'), retryable: false };
  return { code: 'CAPABILITY_UNAVAILABLE', error: message, hint: hintOf('Mirli 不可达：确认它在本机运行（发声页可按需启动），或稍后重试'), retryable: true };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

/** 归一 Mirli 地址：只允许回环（Mirli 本身也只服务回环 Host）；末尾去斜杠。 */
export function resolveMirliBaseUrl(raw) {
  const fallback = DEFAULT_MIRLI_URL;
  const text = String(raw ?? '').trim() || fallback;
  let url;
  try { url = new URL(text); } catch { return fallback; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return fallback;
  if (!isLoopbackHost(url.hostname)) return fallback;
  return `${url.protocol}//${url.host}`.replace(/\/+$/, '');
}

/**
 * 解析运行期参数（env 可覆盖，便于测试/换机）。token 只在这里读一次，绝不进日志/错误/返回。
 * @param {{env?:object}} [options]
 */
export function resolveMirliOptions({ env = process.env } = {}) {
  const e = env || {};
  const baseUrl = resolveMirliBaseUrl(e.GENZAI_MIRLI_URL || DEFAULT_MIRLI_URL);
  const token = String(e.GENZAI_MIRLI_TOKEN || e.MIRLI_API_TOKEN || '').trim();
  const num = (value, fallback, min, max) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  };
  return {
    baseUrl,
    // 只保留“有没有 token”这一事实给健康/诊断用；值不外传。
    hasToken: Boolean(token),
    token,
    startScript: String(e.GENZAI_MIRLI_START_SCRIPT || '<本机路径>').trim(),
    timeouts: {
      healthMs: num(e.GENZAI_MIRLI_HEALTH_TIMEOUT_MS, MIRLI_TIMEOUTS.healthMs, 100, 30000),
      requestMs: num(e.GENZAI_MIRLI_REQUEST_TIMEOUT_MS, MIRLI_TIMEOUTS.requestMs, 500, 120000),
      jobMs: num(e.GENZAI_MIRLI_JOB_TIMEOUT_MS, MIRLI_TIMEOUTS.jobMs, 5000, 1800000),
      pollMs: num(e.GENZAI_MIRLI_POLL_MS, MIRLI_TIMEOUTS.pollMs, 50, 10000),
    },
  };
}

function shortString(value, max = 120) {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

/** 归一 `/api/models` 的一项（只留说话要用的字段；原始大对象不往上层传）。 */
export function normalizeMirliModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = shortString(raw.id, 160).trim();
  if (!id) return null;
  const params = Array.isArray(raw.params)
    ? raw.params
      .filter((p) => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim())
      .slice(0, 80)
      .map((p) => ({ name: String(p.name).trim().slice(0, 60), type: shortString(p.type, 20), group: shortString(p.group, 20) }))
    : [];
  return {
    id,
    name: shortString(raw.name, 120),
    vendor: shortString(raw.vendor, 80),
    family: shortString(raw.family, 60),
    task: shortString(raw.task, 16),
    status: shortString(raw.status, 32),
    voiceIds: Array.isArray(raw.voice_ids) ? raw.voice_ids.filter((v) => typeof v === 'string' && v).slice(0, 50) : [],
    requiresVoiceReference: raw.requires_voice_reference === true,
    maxDurationS: Number(raw.max_duration_s) || 0,
    sampleRate: Number(raw.sample_rate) || 0,
    channels: Number(raw.channels) || 0,
    params,
  };
}

/** `/api/models` 的返回可能是数组，也可能是 { models:[...] }；两种都吃。 */
export function normalizeMirliModels(payload) {
  const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.models) ? payload.models : []);
  return list.map(normalizeMirliModel).filter(Boolean);
}

/**
 * 把“适配器模型 id”解析成 Mirli 的真实模型（运行时读目录的结果）。
 * 先按 kind 的正则匹配 id/name/family，再退到“task=tts 且 voice_ids/克隆语义”的兜底；仍无 → MIRLI_MODEL_NOT_FOUND。
 */
export function pickMirliModel(models, capabilityModelId) {
  const meta = MIRLI_MODEL_KINDS[String(capabilityModelId || '')];
  const list = Array.isArray(models) ? models.filter((m) => m && m.task === 'tts') : [];
  if (!meta) {
    throw mirliError(MIRLI_ERROR_CODES.modelNotFound, '未知的 Mirli 说话模型', '用 capability list 查看该适配器声明的模型');
  }
  const hit = list.find((m) => meta.match.test(`${m.id} ${m.name} ${m.family}`));
  if (hit) return hit;
  // 兜底：默认音色 = 有内置 voice_ids 且不要求参考音频的那一个。
  if (meta.kind === 'default') {
    const fallback = list.find((m) => m.voiceIds.length > 0 && m.requiresVoiceReference !== true);
    if (fallback) return fallback;
  }
  throw mirliError(
    MIRLI_ERROR_CODES.modelNotFound,
    `Mirli 的模型目录里没有 ${meta.label} 对应的说话模型`,
    '先在 Mirli 里装好/启用该模型；适配器不写死模型 id，也不自动下载权重',
    { details: { model: String(capabilityModelId || '') } },
  );
}

/** 该族模型是否暴露语言参数（Mirli 把语言放在 per-family request_options 里）。 */
export function pickLanguageParam(model) {
  const params = Array.isArray(model?.params) ? model.params : [];
  const hit = params.find((p) => /^(language|lang|language_id|locale)$/i.test(String(p?.name || '')));
  return hit ? String(hit.name) : '';
}

/** 音色库 sound 的 `file` 可以是 `/files/<name>`（实测 Mirli 0.10 就是这样），也可以只是文件名。 */
export function parseSoundFilename(sound) {
  let file = String(sound?.file ?? '').trim();
  if (!file) return '';
  if (file.startsWith('/files/')) file = file.slice('/files/'.length);
  if (file.startsWith('files/')) file = file.slice('files/'.length);
  if (/[\\/]/.test(file) || file.includes('..') || file.length > 200) return '';
  return file;
}

/** 组装 `/api/speak` 请求体（纯函数，便于钉契约）。 */
export function buildSpeakBody({ modelId, text, voiceId = '', gapS = 0.4, name = '', requestOptions = null } = {}) {
  const say = String(text ?? '').trim();
  const body = {
    model: String(modelId || ''),
    lines: [{ text: say, ...(voiceId ? { voice_id: String(voiceId) } : {}) }],
    gap_s: Number.isFinite(Number(gapS)) ? Math.max(0, Math.min(5, Number(gapS))) : 0.4,
  };
  if (name) body.name = String(name).slice(0, 200);
  if (requestOptions && typeof requestOptions === 'object' && Object.keys(requestOptions).length) {
    body.request_options = requestOptions;
  }
  return body;
}

function joinUrl(baseUrl, pathname) {
  return `${String(baseUrl).replace(/\/+$/, '')}${pathname}`;
}

function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));
}

/**
 * 建 Mirli 客户端。所有 IO 可注入（离线测试用 fake fetch / fake sleep）。
 * @param {{baseUrl?:string, token?:string, fetchImpl?:Function, now?:Function, sleep?:Function,
 *          timeouts?:object, pluginLog?:Function}} [options]
 */
export function createMirliClient(options = {}) {
  const baseUrl = resolveMirliBaseUrl(options.baseUrl);
  const hostHeader = new URL(baseUrl).host;
  const token = String(options.token ?? '').trim();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const sleep = options.sleep || ((ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }));
  const timeouts = { ...MIRLI_TIMEOUTS, ...(options.timeouts || {}) };
  const pluginLog = typeof options.pluginLog === 'function' ? options.pluginLog : () => {};

  function log(line) {
    try { pluginLog(`[mirli-voice] ${sanitizeMirliText(line, 200)}`); } catch { /* 记日志失败不影响发声 */ }
  }

  /**
   * 发一次请求并返回原始 Response（不解包）。超时/中止/连不上都在这里归一。
   * @returns {Promise<Response>}
   */
  async function rawRequest(pathname, { method = 'GET', body, contentType = 'application/json', signal = null, timeoutMs = timeouts.requestMs, accept = 'application/json' } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw mirliError(MIRLI_ERROR_CODES.unavailable, 'Mirli 客户端不可用：宿主没有 HTTP 客户端', '检查运行环境后重启 DSH');
    }
    const headers = {
      accept,
      [MIRLI_CSRF_HEADER]: MIRLI_CSRF_VALUE,
      // Node fetch 会按规范丢掉这个头（Host 由 URL 决定）；显式写出只为让契约与离线测试可断言。
      host: hostHeader,
      ...(body === undefined ? {} : { 'content-type': contentType }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { ctl.abort(); } catch { /* 已结束 */ } }, Math.max(100, Number(timeoutMs) || timeouts.requestMs));
    timer.unref?.();
    const onAbort = () => { try { ctl.abort(); } catch { /* 已结束 */ } };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    try {
      const res = await fetchImpl(joinUrl(baseUrl, pathname), {
        method, headers, body, signal: ctl.signal, redirect: 'manual',
      });
      if (signal?.aborted) throw mirliError(MIRLI_ERROR_CODES.cancelled, 'Mirli 请求已取消', '');
      return res;
    } catch (error) {
      if (error && error.__capability === true) throw error;
      if (signal?.aborted) throw mirliError(MIRLI_ERROR_CODES.cancelled, 'Mirli 请求已取消', '');
      if (timedOut || isAbortError(error)) {
        throw mirliError(MIRLI_ERROR_CODES.timeout, `Mirli 响应超时（${Math.round(timeoutMs / 1000)} 秒内没有回应）`, '确认 Mirli 还在运行；任务可能仍在跑，必要时用 cancel');
      }
      // fetch 的 TypeError 通常是连接被拒/服务没起（消息里可能带本机地址，已脱敏）。
      throw mirliError(MIRLI_ERROR_CODES.unavailable, `连不上本机 Mirli（${sanitizeMirliText(error?.message || 'fetch failed', 120)}）`, 'Mirli 没在运行时可去发声页按需启动；本适配器不自行下载/安装');
    } finally {
      clearTimeout(timer);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch { /* 忽略 */ } }
    }
  }

  /** Mirli 的错误体是 {detail} 或 {error,code}；只取一段人话，脱敏后截断。 */
  async function readErrorDetail(res) {
    let text = '';
    try { text = await res.text(); } catch { text = ''; }
    let detail = '';
    if (text) {
      try {
        const json = JSON.parse(text);
        detail = String(json?.detail ?? json?.error?.message ?? json?.error?.code ?? json?.error ?? '');
      } catch { detail = text; }
    }
    return sanitizeMirliText(detail, 160);
  }

  /** 非 2xx → 统一错误。403 单独给“Host/CSRF/token”提示，因为这是最容易踩的一个。 */
  async function throwForStatus(res, what) {
    const status = Number(res?.status) || 0;
    const detail = await readErrorDetail(res);
    const suffix = detail ? `：${detail}` : '';
    if (status === 401 || status === 403) {
      throw mirliError(MIRLI_ERROR_CODES.forbidden, `${what}被 Mirli 拒绝（HTTP ${status}）${suffix}`, '确认 127.0.0.1:17494 是本机 Mirli；变更请求要带 JSON 或 x-soundbox；设了 MIRLI_API_TOKEN 时要同值', { details: { httpStatus: status } });
    }
    if (status === 404) throw mirliError(MIRLI_ERROR_CODES.jobLost, `${what}：Mirli 找不到这条记录（可能已重启或任务过期）`, '重新发起一次；不要假设服务端仍在跑', { details: { httpStatus: status } });
    if (status === 422 || status === 400) throw mirliError(MIRLI_ERROR_CODES.invalidArgs, `${what}被 Mirli 拒绝（HTTP ${status}）${suffix}`, '检查参数（模型/音色/文本）后重试', { details: { httpStatus: status } });
    if (status === 429) throw mirliError(MIRLI_ERROR_CODES.rateLimited, `Mirli 限流（HTTP 429）`, '稍后再试', { details: { httpStatus: status } });
    if (status >= 500) throw mirliError(MIRLI_ERROR_CODES.serviceError, `Mirli 内部错误（HTTP ${status}）${suffix}`, '看 Mirli 日志；本适配器不回显原始输出', { details: { httpStatus: status } });
    throw mirliError(MIRLI_ERROR_CODES.rejected, `${what}失败（HTTP ${status || '未知'}）${suffix}`, '检查 Mirli 版本与参数后再试', { details: { httpStatus: status || null } });
  }

  async function readJson(res, what) {
    try { return await res.json(); } catch {
      throw mirliError(MIRLI_ERROR_CODES.badResponse, `${what} 返回的不是合法 JSON（已脱敏）`, '确认 Mirli 版本匹配；必要时重启 Mirli');
    }
  }

  /** GET /api/health：永不抛错，连不上就是 reachable:false（能力健康钩子据此如实报 unavailable）。 */
  async function health({ signal = null, timeoutMs = timeouts.healthMs } = {}) {
    try {
      const res = await rawRequest('/api/health', { signal, timeoutMs });
      if (!(Number(res.status) >= 200 && Number(res.status) < 300)) {
        return { reachable: false, status: '', version: '', reason: `HTTP ${Number(res.status) || 0}` };
      }
      const body = await readJson(res, '健康检查');
      return {
        reachable: String(body?.status || '') === 'ok',
        status: String(body?.status || ''),
        version: shortString(body?.version, 40),
        device: shortString(body?.device, 40),
        gpuName: shortString(body?.gpu_name, 80),
        vramTotalMb: Number(body?.vram_total_mb) || 0,
        vramFreeMb: Number(body?.vram_free_mb) || 0,
        loadedModel: body?.loaded_model ? shortString(body.loaded_model, 120) : null,
        queueLength: Number(body?.queue_length) || 0,
      };
    } catch (error) {
      return { reachable: false, status: '', version: '', reason: sanitizeMirliText(error?.message || 'unreachable', 80), code: String(error?.code || MIRLI_ERROR_CODES.unavailable) };
    }
  }

  /** GET /api/models → 归一后的模型数组（说话只看 task==='tts'）。 */
  async function models({ signal = null } = {}) {
    const res = await rawRequest('/api/models', { signal });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '读取 Mirli 模型目录');
    const body = await readJson(res, '读取 Mirli 模型目录');
    return normalizeMirliModels(body);
  }

  /** POST /api/speak → 202 {job_id}。body 见 buildSpeakBody。 */
  async function submitSpeak({ body, signal = null } = {}) {
    if (!body || typeof body !== 'object') throw mirliError(MIRLI_ERROR_CODES.invalidArgs, '缺少 /api/speak 请求体', '适配器装配错误');
    const res = await rawRequest('/api/speak', { method: 'POST', body: JSON.stringify(body), signal });
    if (Number(res.status) !== 202 && !(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '提交说话任务');
    const json = await readJson(res, '提交说话任务');
    const jobId = shortString(json?.job_id, 120).trim();
    if (!jobId) throw mirliError(MIRLI_ERROR_CODES.badResponse, 'Mirli 接受了任务但没有返回 job_id', '确认 Mirli 版本匹配；重启 Mirli 后再试');
    return { jobId, status: Number(res.status) };
  }

  /** GET /api/jobs/{id}（含终态）。 */
  async function job(jobId, { signal = null } = {}) {
    const id = String(jobId || '').trim();
    if (!id) throw mirliError(MIRLI_ERROR_CODES.invalidArgs, '缺少 job id', '适配器装配错误');
    const res = await rawRequest(`/api/jobs/${encodeURIComponent(id)}`, { signal });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '查询说话任务');
    const raw = await readJson(res, '查询说话任务');
    return normalizeJob(raw, id);
  }

  /** POST /api/jobs/{id}/cancel（Mirli 的取消是真的；返回取消后的 job）。 */
  async function cancel(jobId, { signal = null } = {}) {
    const id = String(jobId || '').trim();
    if (!id) throw mirliError(MIRLI_ERROR_CODES.invalidArgs, '缺少 job id', '适配器装配错误');
    const res = await rawRequest(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: JSON.stringify({}), signal });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '取消说话任务');
    const raw = await readJson(res, '取消说话任务');
    return normalizeJob(raw, id);
  }

  /** GET /api/sounds/{id} → { file, durationS, sampleRate, channels }（只留取文件要用的字段）。 */
  async function sound(soundId, { signal = null } = {}) {
    const id = String(soundId || '').trim();
    if (!id) throw mirliError(MIRLI_ERROR_CODES.badResponse, 'Mirli 没有给出音频 id', '确认 Mirli 版本匹配；必要时重启 Mirli');
    const res = await rawRequest(`/api/sounds/${encodeURIComponent(id)}`, { signal });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '读取音频元数据');
    const raw = await readJson(res, '读取音频元数据');
    const file = parseSoundFilename(raw);
    if (!file) throw mirliError(MIRLI_ERROR_CODES.badResponse, 'Mirli 的音频记录里没有可用的文件名', '确认 Mirli 版本匹配；必要时重启 Mirli');
    return {
      id, file,
      durationS: Number(raw?.duration_s) || 0,
      sampleRate: Number(raw?.sample_rate) || 0,
      channels: Number(raw?.channels) || 0,
    };
  }

  /** GET /files/{name} → Buffer（有大小上限）。 */
  async function soundFile(filename, { signal = null, maxBytes = MIRLI_MAX_AUDIO_BYTES } = {}) {
    const name = parseSoundFilename({ file: filename });
    if (!name) throw mirliError(MIRLI_ERROR_CODES.badResponse, '音频文件名不合法', '确认 Mirli 版本匹配');
    const res = await rawRequest(`/files/${encodeURIComponent(name)}`, { signal, accept: 'audio/wav, application/octet-stream' });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '下载音频');
    let buffer;
    try {
      const ab = await res.arrayBuffer();
      buffer = Buffer.from(ab);
    } catch {
      throw mirliError(MIRLI_ERROR_CODES.badResponse, '读取 Mirli 音频响应失败', '稍后重试');
    }
    if (!buffer.length) throw mirliError(MIRLI_ERROR_CODES.badAudio, 'Mirli 返回了空音频', '换一句或换模型重试');
    if (buffer.length > maxBytes) throw mirliError(MIRLI_ERROR_CODES.badAudio, 'Mirli 返回的音频过大', '缩短文本后重试');
    return buffer;
  }

  /**
   * 等任务到终态；超时会先请求取消，再把错误抛给上层。
   * @param {string} jobId
   * @param {{signal?:AbortSignal|null, jobTimeoutMs?:number, pollMs?:number, onProgress?:Function, stillAlive?:Function}} [opts]
   */
  async function waitForJob(jobId, { signal = null, jobTimeoutMs = timeouts.jobMs, pollMs = timeouts.pollMs, onProgress = null } = {}) {
    const started = now();
    const deadline = started + Math.max(1000, Number(jobTimeoutMs) || timeouts.jobMs);
    for (;;) {
      if (signal?.aborted) throw mirliError(MIRLI_ERROR_CODES.cancelled, '说话任务已取消', '');
      const current = await job(jobId, { signal });
      if (typeof onProgress === 'function') { try { onProgress(current); } catch { /* 进度回报失败不影响任务 */ } }
      if (current.status === 'done') return current;
      if (current.status === 'cancelled') throw mirliError(MIRLI_ERROR_CODES.cancelled, '说话任务已被取消', '');
      if (current.status === 'error') {
        throw mirliError(
          MIRLI_ERROR_CODES.jobFailed,
          `Mirli 合成失败${current.errorText ? `：${current.errorText}` : ''}`,
          '看 Mirli 日志（本适配器不回显原始输出）；可换模型或缩短文本重试',
        );
      }
      if (now() >= deadline) {
        // 服务端可能是长排队；超时先让它停下，避免白占 GPU。
        try { await cancel(jobId); } catch { /* 取消失败不覆盖超时结论 */ }
        throw mirliError(MIRLI_ERROR_CODES.jobTimeout, `说话任务超时（${Math.round((Number(jobTimeoutMs) || timeouts.jobMs) / 1000)} 秒仍未完成）`, '已请求 Mirli 取消；稍后重试或缩短文本');
      }
      await sleep(Math.max(10, Number(pollMs) || timeouts.pollMs));
    }
  }

  /**
   * 一次完整说话：提交 → 轮询 → 取 sound 元数据 → 取音频字节 → 校验 WAV。
   * 返回 buffer（不落盘，落盘由调用方 storeArtifact 决定），不含任何路径给上层日志。
   */
  async function speak({ modelId, text, voiceId = '', gapS = 0.4, name = '', requestOptions = null, signal = null, jobTimeoutMs = timeouts.jobMs, pollMs = timeouts.pollMs, onProgress = null } = {}) {
    const body = buildSpeakBody({ modelId, text, voiceId, gapS, name, requestOptions });
    const submitted = await submitSpeak({ body, signal });
    log(`已提交说话任务（模型 ${sanitizeMirliText(body.model, 60)}，${String(text ?? '').trim().length} 字）`);
    const finished = await waitForJob(submitted.jobId, { signal, jobTimeoutMs, pollMs, onProgress });
    const result = finished.result || {};
    const soundIds = Array.isArray(result.sounds) ? result.sounds.filter((s) => typeof s === 'string' && s) : [];
    if (!soundIds.length) {
      throw mirliError(MIRLI_ERROR_CODES.badResponse, 'Mirli 报告完成但没有产出音频', '换一句或换模型重试；仍失败请查看 Mirli 日志');
    }
    const meta = await sound(soundIds[0], { signal });
    const buffer = await soundFile(meta.file, { signal });
    const wav = parseWavInfo(buffer);
    if (!wav.ok || !(wav.durationMs > 0)) {
      throw mirliError(MIRLI_ERROR_CODES.badAudio, 'Mirli 产出的文件不是有效 WAV 音频（或时长为 0）', '换一句/换模型重试；仍失败请查看 Mirli 日志');
    }
    return {
      jobId: submitted.jobId,
      soundId: meta.id,
      modelId: String(modelId || ''),
      buffer,
      filename: meta.file,
      durationMs: wav.durationMs,
      sampleRate: wav.sampleRate,
      channels: wav.channels,
      bitsPerSample: wav.bitsPerSample || 0,
      metaDurationS: meta.durationS,
    };
  }

  /**
   * 把一个 WAV 导进 Mirli 的音色库（POST /api/sounds/upload，body 是裸 WAV；`source=import`）。
   * 用途：主人给「她的声音」的参考音频还在我们自己的数据目录里，先入 Mirli 库，再拿 sound id 建 clone 音色。
   */
  async function importSound({ buffer, name = '', signal = null } = {}) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw mirliError(MIRLI_ERROR_CODES.invalidArgs, '参考音频为空', '重新上传一段 1–60 秒的 WAV');
    const query = new URLSearchParams({ name: String(name || 'GENZAI 参考音频').slice(0, 120), source: 'import' });
    const res = await rawRequest(`/api/sounds/upload?${query.toString()}`, {
      method: 'POST', body: buffer, contentType: 'audio/wav', signal, accept: 'application/json',
    });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '把参考音频导入 Mirli 音色库');
    const raw = await readJson(res, '导入参考音频');
    const soundId = shortString(raw?.id, 120).trim();
    if (!soundId) throw mirliError(MIRLI_ERROR_CODES.badResponse, 'Mirli 收了参考音频但没有返回 sound id', '确认 Mirli 版本匹配；必要时重启 Mirli');
    return { soundId, file: parseSoundFilename(raw) };
  }

  /**
   * 用参考音频在 Mirli 里建一个克隆音色。真机链路（lead 2026-12-22 实测，Mirli 0.10.0）：
   *   ① POST /api/sounds/upload（body=WAV，source=import）→ sound id
   *   ② POST /api/voices（JSON：kind=clone、model_id、source_sound_id、reference_text、tidy:true）→ voice id
   *   ③ 之后 /api/speak 的 lines[].voice_id 用这个 voice id
   * `reference_text` 必填（没有它 Mirli 拒绝建 clone）；只在“她的声音”配置好后调用一次，voice id 写回档案缓存。
   */
  async function createCloneVoice({ name, modelId, referenceText = '', buffer = null, soundId = '', signal = null } = {}) {
    if (!String(referenceText ?? '').trim()) {
      throw mirliError(MIRLI_ERROR_CODES.invalidArgs, 'CosyVoice3 建克隆音色需要参考音频的转写文本（reference_text）', '到发声页「她的声音」填上这段参考音频里说的那句话');
    }
    let sourceSoundId = String(soundId || '').trim();
    if (!sourceSoundId) {
      if (!Buffer.isBuffer(buffer) || !buffer.length) throw mirliError(MIRLI_ERROR_CODES.invalidArgs, '缺少参考音频', '重新上传一段 1–60 秒的 WAV');
      const imported = await importSound({ buffer, name: `${String(name || 'GENZAI 音色').slice(0, 100)}（参考）`, signal });
      sourceSoundId = imported.soundId;
    }
    const label = String(name ?? '').trim().slice(0, 120) || 'GENZAI 音色';
    const body = {
      name: label,
      kind: 'clone',
      model_id: modelId ? String(modelId) : null,
      source_sound_id: sourceSoundId,
      reference_text: String(referenceText).slice(0, 20000),
      // 清理 DC/削波（Mirli 的 tidy 只做这些，不改音色）
      tidy: true,
    };
    const res = await rawRequest('/api/voices', {
      method: 'POST', body: JSON.stringify(body), signal, accept: 'application/json',
    });
    if (!(Number(res.status) >= 200 && Number(res.status) < 300)) await throwForStatus(res, '创建克隆音色');
    const raw = await readJson(res, '创建克隆音色');
    const voiceId = shortString(raw?.id, 120).trim();
    if (!voiceId) throw mirliError(MIRLI_ERROR_CODES.badResponse, 'Mirli 建了音色但没有返回 voice id', '确认 Mirli 版本匹配；重启后再试');
    log('已在 Mirli 建立克隆音色（id 已记录，不打印内容）');
    return { voiceId, kind: shortString(raw?.kind, 20), modelId: shortString(raw?.model_id, 120), sourceSoundId };
  }

  return {
    baseUrl, timeouts,
    health, models, submitSpeak, job, cancel, waitForJob, speak, sound, soundFile,
    importSound, createCloneVoice,
    buildSpeakBody: (input) => buildSpeakBody(input),
    pickModel: (modelsList, capabilityModelId) => pickMirliModel(modelsList, capabilityModelId),
  };
}

/** job 归一：只留状态机要用的字段；error 只留脱敏后的人话。 */
export function normalizeJob(raw, fallbackId = '') {
  const job = raw && typeof raw === 'object' ? raw : {};
  const status = shortString(job.status, 20) || 'queued';
  return {
    id: shortString(job.id, 120) || String(fallbackId || ''),
    status,
    phase: shortString(job.phase, 40),
    progress: Number(job.progress) || 0,
    result: job.result && typeof job.result === 'object' ? job.result : null,
    errorText: job.error ? sanitizeMirliText(String(job.error), 160) : '',
    createdAt: shortString(job.created_at, 40),
  };
}