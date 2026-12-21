/**
 * @file video/asr-qwen.mjs
 * @role Qwen3-ASR 0.6B（bf16、CPU、0 显存）适配：调本机 Python 边车 `127.0.0.1:8765` 的 `/health` 与 `/asr`。
 * @exports QWEN_PORT, QWEN_MODEL, QWEN_PROVIDER, qwenPaths, readSidecarToken, qwenHealth,
 *          waitQwenReady, parseQwenAsrReply, transcribeQwen, redactMessage
 * @note 边车只绑回环、每个请求都要 token；token 只在请求头里，**不进日志/返回值**。
 *       边车允许的音频根只有 `<本机路径>` 与它的 `tmp`：外部 wav 先复制进 `tmp`，用完删。
 *       默认不自动起边车：没启动时返回可读 hint（`video-sidecar.mjs start` / 视频页「启动边车」）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { videoRoot } from './models.mjs';

export const QWEN_PORT = 8765;
export const QWEN_MODEL = 'Qwen3-ASR-0.6B';
export const QWEN_PROVIDER = 'local-qwen';
export const QWEN_TIMEOUT_MS = 300000;
export const QWEN_HEALTH_TIMEOUT_MS = 2500;

/** 页面/CLI 的语言短名 → Qwen3-ASR 认的英文名（R2 实测：传 'zh' 会被拒）。 */
export const QWEN_LANGUAGES = Object.freeze({
  zh: 'Chinese', 'zh-cn': 'Chinese', chinese: 'Chinese',
  en: 'English', english: 'English',
  ja: 'Japanese', jp: 'Japanese', japanese: 'Japanese',
  ko: 'Korean', korean: 'Korean',
  yue: 'Cantonese', cantonese: 'Cantonese',
});

/** `zh`/`auto`/空 → Qwen 语言名；不认识或 auto 返回空串（让模型自己判）。 */
export function qwenLanguage(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key || key === 'auto') return '';
  return QWEN_LANGUAGES[key] || '';
}

const TOKEN_RE = /^[0-9a-f]{64}$/i;

/** 边车路径（token/pid/日志/tmp）。 */
export function qwenPaths({ root = '' } = {}) {
  const base = path.resolve(String(root || videoRoot()));
  return {
    root: base,
    tmpDir: path.join(base, 'tmp'),
    tokenFile: path.join(base, 'server', 'token'),
    pidFile: path.join(base, 'server', 'sidecar.pid'),
    logFile: path.join(base, 'logs', 'sidecar.log'),
  };
}

/** 读 token；不存在/形状不对返回空串（绝不打印值）。 */
export function readSidecarToken(file) {
  try {
    const raw = fs.readFileSync(String(file), 'utf8').trim();
    return TOKEN_RE.test(raw) ? raw : '';
  } catch {
    return '';
  }
}

/** 从任意文本里抹掉 token（兜底，正常路径不会出现）。 */
export function redactMessage(text, token = '') {
  let out = String(text ?? '');
  if (token) out = out.split(token).join('***');
  return out
    .replace(/\b(bearer)\s+\S+/gi, '$1 ***')
    .replace(/\b(token|authorization)\s*[:=]\s*\S+/gi, '$1=***')
    .slice(0, 500);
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
  const value = Math.max(1000, Number(ms) || 3000);
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(value) : undefined;
}

/**
 * `/health`：`ok` 表示边车在线；`ready` 表示 Qwen 预热完成（warming 时 ok=true/ready=false）。
 * @returns {{ok:boolean,ready:boolean,warming:boolean,status:number,body:object|null,error:string,code:string,hint:string}}
 */
export async function qwenHealth({
  root = '', port = QWEN_PORT, fetchImpl = globalThis.fetch, timeoutMs = QWEN_HEALTH_TIMEOUT_MS,
} = {}) {
  const paths = qwenPaths({ root });
  const token = readSidecarToken(paths.tokenFile);
  const base = { ok: false, ready: false, warming: false, status: 0, body: null, error: '', code: '', hint: '' };
  if (!token) {
    return {
      ...base,
      code: 'ASR_SIDECAR_DOWN',
      error: '边车还没启动（没有 token 文件）',
      hint: '先运行 node plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs start（或视频页「启动边车」）',
    };
  }
  if (typeof fetchImpl !== 'function') {
    return { ...base, code: 'ASR_NO_FETCH', error: '当前 Node 没有 fetch' };
  }
  let res;
  try {
    res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_PORT}/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: timeoutSignal(timeoutMs),
    });
  } catch (error) {
    const raw = fetchErrorText(error);
    return {
      ...base,
      code: 'ASR_SIDECAR_DOWN',
      error: isConnRefused(raw) ? `边车没在跑（127.0.0.1:${Number(port) || QWEN_PORT} 无响应）` : redactMessage(raw, token),
      hint: '先运行 node plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs start（或视频页「启动边车」）',
    };
  }
  let body = null;
  try { body = await res.json(); } catch {}
  if (res.status === 401) {
    return {
      ...base,
      status: 401,
      body,
      code: 'ASR_SIDECAR_TOKEN',
      error: '边车 token 不匹配',
      hint: '重启边车会复用 server/token；不要手删 token 文件',
    };
  }
  if (!res.ok || !body || body.ok !== true) {
    return {
      ...base,
      status: Number(res.status) || 0,
      body,
      code: String(body?.code || 'ASR_SIDECAR_HEALTH'),
      error: redactMessage(body?.error || `边车 /health HTTP ${res.status}`, token),
      hint: String(body?.hint || `看 ${paths.logFile} 最后几行`),
    };
  }
  const asr = body.asr ?? {};
  return {
    ok: true,
    ready: asr.ready === true,
    warming: asr.warming === true,
    status: Number(res.status) || 0,
    body,
    error: '',
    code: '',
    hint: asr.ready === true ? '' : 'Qwen 首次预热约 13 秒；就绪后再试',
  };
}

/**
 * 等 Qwen 预热完成（轮询 /health）。测试可注入 sleepImpl/now。
 * @returns {Promise<{ok:boolean,ready:boolean,warming:boolean,error:string,code:string,hint:string,health:object|null}>}
 */
export async function waitQwenReady({
  root = '', port = QWEN_PORT, fetchImpl = globalThis.fetch, timeoutMs = 120000,
  intervalMs = 400, now = Date.now, sleepImpl = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const deadline = now() + Math.max(1000, Number(timeoutMs) || 120000);
  let last = null;
  while (now() <= deadline) {
    last = await qwenHealth({ root, port, fetchImpl, timeoutMs: 3000 });
    if (last.ok && last.ready) return { ...last, health: last };
    if (!last.ok) return { ...last, health: last };
    await sleepImpl(intervalMs);
  }
  return {
    ...(last || { ok: false, ready: false, warming: false, error: '', code: '', hint: '' }),
    ok: false,
    ready: false,
    code: 'ASR_WARMING',
    error: `Qwen 预热超时（${Math.round(timeoutMs / 1000)} 秒）`,
    hint: '看 <本机路径>；首次预热约 13 秒',
    health: last,
  };
}

/**
 * `/asr` 回包 → 统一结果（纯函数）。
 * `segments` 服务端只给 `{start,end,text}`（整段 0..0）；恢复成 `{from,to,text}`，0 长度补全窗口。
 */
export function parseQwenAsrReply(body, { durationSec = 0, ms = 0 } = {}) {
  if (!body || body.ok === false) {
    return {
      ok: false,
      provider: QWEN_PROVIDER,
      model: QWEN_MODEL,
      code: String(body?.code || 'ASR_LOCAL_FAILED'),
      error: String(body?.error || 'Qwen 转写失败'),
      hint: String(body?.hint || ''),
    };
  }
  const text = String(body.text ?? '').trim();
  const lang = String(body.lang ?? '').replace(/[<>|]/g, '');
  const dur = Math.max(0, Number(durationSec) || 0);
  let segments = (Array.isArray(body.segments) ? body.segments : [])
    .map((item) => ({
      from: Math.max(0, Number(item?.start ?? item?.from ?? 0) || 0),
      to: Math.max(0, Number(item?.end ?? item?.to ?? 0) || 0),
      text: String(item?.text ?? '').trim(),
    }))
    .filter((item) => item.text);
  segments = segments.map((item) => ({
    from: Number(item.from.toFixed(3)),
    to: Number((item.to > item.from ? item.to : dur || item.from).toFixed(3)),
    text: item.text,
  }));
  if (text && !segments.length) segments = [{ from: 0, to: Number(dur.toFixed(3)), text }];
  return {
    ok: true,
    provider: QWEN_PROVIDER,
    model: QWEN_MODEL,
    text,
    segments,
    lang,
    ms: Math.max(0, Number(ms) || 0),
    cached: false,
  };
}

function insideRoot(file, root) {
  try {
    const real = fs.realpathSync(file);
    const base = fs.realpathSync(root);
    return real === base || real.startsWith(`${base}${path.sep}`);
  } catch {
    return false;
  }
}

/** 把外部 wav 复制进边车允许根（`<video root>/tmp`）；返回 {ok,file,staged}。 */
export function stageWavForSidecar(wavPath, { root = '' } = {}) {
  const paths = qwenPaths({ root });
  const source = path.resolve(String(wavPath));
  if (insideRoot(source, paths.root)) return { ok: true, file: source, staged: false };
  try {
    fs.mkdirSync(paths.tmpDir, { recursive: true });
    const dest = path.join(paths.tmpDir, `asr-${process.pid}-${Date.now()}-${path.basename(source)}`);
    if (!insideRoot(path.dirname(dest), paths.root)) {
      return { ok: false, code: 'ASR_QWEN_STAGE_DENIED', error: `临时路径越界：${dest}` };
    }
    fs.copyFileSync(source, dest);
    return { ok: true, file: dest, staged: true };
  } catch (error) {
    return { ok: false, code: 'ASR_QWEN_STAGE_FAILED', error: String(error?.message ?? error) };
  }
}

function mapSidecarFailure(status, body, token, timeoutMs) {
  const code = String(body?.code || '');
  if (status === 401 || code === 'SIDECAR_TOKEN_REQUIRED') {
    return {
      code: 'ASR_SIDECAR_TOKEN',
      error: '边车 token 不匹配',
      hint: '重启边车会复用 server/token；不要手删 token 文件',
    };
  }
  if (status === 503 || code === 'ASR_LOCAL_FAILED') {
    return {
      code: 'ASR_LOCAL_FAILED',
      error: redactMessage(body?.error || 'Qwen 未就绪/转写失败', token),
      hint: String(body?.hint || 'Qwen 首次预热约 13 秒；等就绪后再试，或改用 SenseVoice'),
    };
  }
  if (status === 0) {
    return {
      code: 'ASR_TIMEOUT',
      error: `边车 ${Math.round(timeoutMs / 1000)} 秒没响应`,
      hint: '长音频用 SenseVoice 更快；或先用 4s 片段确认边车正常',
    };
  }
  return {
    code: code || 'ASR_QWEN_HTTP',
    error: redactMessage(body?.error || `边车 /asr HTTP ${status}`, token),
    hint: String(body?.hint || '看 <本机路径> 最后几行'),
  };
}

/**
 * 调边车 `/asr` 转写一个 wav（任意采样率由 ffmpeg 抽好的 16k wav 最好）。
 * 失败统一返回 `{ok:false, code, error, hint}`，不抛。
 */
export async function transcribeQwen({
  wavPath = '', durationSec = 0, language = 'zh', root = '', port = QWEN_PORT,
  fetchImpl = globalThis.fetch, timeoutMs = QWEN_TIMEOUT_MS, waitMs = 120000,
  now = Date.now, log = () => {},
} = {}) {
  const started = now();
  const paths = qwenPaths({ root });
  const token = readSidecarToken(paths.tokenFile);
  const base = { provider: QWEN_PROVIDER, model: QWEN_MODEL, cached: false };
  if (!wavPath || !fs.existsSync(String(wavPath))) {
    return { ok: false, ...base, code: 'ASR_FILE_MISSING', error: `找不到音频：${String(wavPath)}`, hint: '' };
  }
  if (!token) {
    return {
      ok: false,
      ...base,
      code: 'ASR_SIDECAR_DOWN',
      error: '边车还没启动（没有 token 文件）',
      hint: '先运行 node plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs start（或视频页「启动边车」）',
    };
  }
  const staged = stageWavForSidecar(wavPath, { root });
  if (!staged.ok) return { ok: false, ...base, code: staged.code, error: staged.error, hint: '' };
  let res = null;
  let body = null;
  let failure = null;
  try {
    log(`[asr-qwen] POST /asr（音频已就位，token 不打印）`);
    res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_PORT}/asr`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ wav_path: staged.file, language: qwenLanguage(language), wait_ms: Math.max(1000, Number(waitMs) || 120000) }),
      signal: timeoutSignal(timeoutMs),
    });
    try { body = await res.json(); } catch {}
  } catch (error) {
    const raw = fetchErrorText(error);
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    failure = timedOut
      ? { code: 'ASR_TIMEOUT', error: `边车 ${Math.round(timeoutMs / 1000)} 秒没响应`, hint: '长音频用 SenseVoice 更快；或先用 4s 片段确认边车正常' }
      : isConnRefused(raw)
        ? { code: 'ASR_SIDECAR_DOWN', error: `边车没在跑（127.0.0.1:${Number(port) || QWEN_PORT} 无响应）`, hint: '先运行 node plugins/dsh-genzai-sim-agi/scripts/video-sidecar.mjs start' }
        : { code: 'ASR_QWEN_FAILED', error: redactMessage(raw, token), hint: '看 <本机路径> 最后几行' };
  } finally {
    if (staged.staged) {
      try { fs.rmSync(staged.file, { force: true }); } catch {}
    }
  }
  if (failure) return { ok: false, ...base, ...failure };
  if (!res || !res.ok || !body || body.ok === false) {
    return { ok: false, ...base, ...mapSidecarFailure(Number(res?.status) || 0, body, token, timeoutMs) };
  }
  const parsed = parseQwenAsrReply(body, { durationSec, ms: body.ms ?? (now() - started) });
  return { ...parsed, ms: Math.max(0, Number(body.ms ?? (now() - started)) || 0) };
}
