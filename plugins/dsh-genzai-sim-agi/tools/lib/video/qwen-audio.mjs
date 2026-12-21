/**
 * @file video/qwen-audio.mjs
 * @role P54-R10 Qwen2-Audio 7B 边车客户端：探活 / 按需启动 / 停止 / 卸载 / 深度理解请求 / 错误码。
 * @exports QWEN_AUDIO_PORT, QWEN_AUDIO_MODEL, QWEN_AUDIO_QUANT, QWEN_AUDIO_TIMEOUT_MS, QWEN_AUDIO_START_MS,
 *          qwenAudioPaths, qwenAudioInstalled, readQwenToken, ensureQwenToken, qwenAudioStatus,
 *          qwenHealth, startQwenAudio, stopQwenAudio, unloadQwenAudio, understandQwenAudio,
 *          stageWavForQwen, readPidFile, isProcessAlive, redactQwenMessage
 * @note 默认**不启动**：`music.deepListen.enabled=false` 时本模块只做只读探测（0 进程 / 0 显存）。
 *       启动前必须由调用方注入显存租约（`gpuLease`，voice 优先级）；拿不到租约给 `QWEN_AUDIO_BUSY`，
 *       启动失败/超时/OOM 都会释放租约并杀掉子进程，不留下占显存的孤儿。
 *       token 只从 `<数据根>/state/qwen-audio.token` 读，只放请求头 `x-qwen-token`，**不进日志/返回值**。
 *       边车只绑 127.0.0.1；音频路径必须在数据根或视频根 tmp 内，外部 wav 先复制再请求、用完删。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dataPaths, resolveDataHome } from '../../../../../src/data-home.js';
import { videoRoot } from './models.mjs';
import { redactMessage } from './asr-qwen.mjs';

export const QWEN_AUDIO_PORT = 8767;
export const QWEN_AUDIO_MODEL = 'Qwen2-Audio-7B-Instruct';
export const QWEN_AUDIO_QUANT = 'bnb4';
export const QWEN_AUDIO_TIMEOUT_MS = 120000;
// P54-R14：冷启动从磁盘读 15.65GB 权重时实测可超过 120s（热缓存约 43–58s），默认放宽到 180s；
// 角色工具 home_music 的请求超时给到 240s，避免第一次调用被宿主默认值掐断。
export const QWEN_AUDIO_START_MS = 180000;
export const QWEN_AUDIO_HEALTH_MS = 2500;

const TOKEN_RE = /^[0-9a-f]{64}$/i;
const SERVER_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'server', 'qwen2_audio_server.py');

function failure(code, error, hint = '', extra = {}) {
  return { ok: false, code, error, hint, ...extra };
}

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 数据根（测试可传 home 覆盖；不写盘）。 */
function dataHome({ home = '' } = {}) {
  return path.resolve(String(home || dataPaths(resolveDataHome()).home));
}

/**
 * 边车路径快照。
 * @param {{home?:string, root?:string, serverScript?:string}} [opts]
 */
export function qwenAudioPaths({ home = '', root = '', serverScript = '' } = {}) {
  const base = path.resolve(String(root || videoRoot()));
  const homeDir = dataHome({ home });
  const stateDir = path.join(homeDir, 'state');
  return {
    home: homeDir,
    root: base,
    stateDir,
    venvDir: path.join(base, 'venv-qwen'),
    python: path.join(base, 'venv-qwen', 'Scripts', 'python.exe'),
    modelDir: path.join(base, 'models', 'qwen2-audio'),
    tokenFile: path.join(stateDir, 'qwen-audio.token'),
    pidFile: path.join(stateDir, 'qwen2-audio.pid'),
    logFile: path.join(base, 'logs', 'qwen2-audio.log'),
    tmpDir: path.join(base, 'tmp'),
    serverScript: path.resolve(String(serverScript || SERVER_SCRIPT)),
    allowRoots: [homeDir, path.join(base, 'tmp')],
  };
}

/** venv + 模型权重的只读判断（不 spawn、不联网）。 */
export function qwenAudioInstalled({ root = '', modelDir = '' } = {}) {
  const p = qwenAudioPaths({ root });
  const dir = path.resolve(String(modelDir || p.modelDir));
  const has = (file) => {
    try { return fs.statSync(file).isFile(); } catch { return false; }
  };
  const shards = (() => {
    try {
      return fs.readdirSync(dir).filter((name) => /\.safetensors$/i.test(name));
    } catch { return []; }
  })();
  const configReady = has(path.join(dir, 'config.json'));
  const processorReady = has(path.join(dir, 'preprocessor_config.json')) || has(path.join(dir, 'processor_config.json'));
  const pythonReady = has(p.python);
  return {
    installed: pythonReady && configReady && shards.length > 0,
    pythonReady,
    configReady,
    processorReady,
    shards: shards.length,
    modelDir: dir,
    python: p.python,
    serverScript: p.serverScript,
    missing: [
      pythonReady ? '' : 'venv-qwen',
      configReady ? '' : 'config.json',
      shards.length > 0 ? '' : '*.safetensors',
    ].filter(Boolean),
  };
}

/** 读 token；不存在/形状不对返回空串（绝不打印值）。 */
export function readQwenToken(file) {
  try {
    const raw = fs.readFileSync(String(file), 'utf8').trim();
    return TOKEN_RE.test(raw) ? raw : '';
  } catch {
    return '';
  }
}

/** 没有 token 就生成一个（32 字节 hex，0600）；已有合法 token 复用。不返回路径以外的秘密。 */
export function ensureQwenToken(file) {
  const existing = readQwenToken(file);
  if (existing) return { ok: true, token: existing, created: false };
  try {
    const dir = path.dirname(String(file));
    fs.mkdirSync(dir, { recursive: true });
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(file, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return { ok: true, token, created: true };
  } catch (error) {
    return { ok: false, code: 'QWEN_AUDIO_TOKEN', error: `token 文件写不了：${error?.code || 'ERROR'}`, hint: '确认数据根 state 目录可写' };
  }
}

/** 抹掉 token（兜底；正常路径不会出现在错误里）。 */
export function redactQwenMessage(text, token = '') {
  return redactMessage(text, token);
}

export function readPidFile(file) {
  try {
    const value = JSON.parse(fs.readFileSync(String(file), 'utf8'));
    const pid = Number(value?.pid);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, port: Number(value?.port) || QWEN_AUDIO_PORT, startedAt: Number(value?.startedAt) || 0 };
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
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
  const value = Math.max(1000, Number(ms) || QWEN_AUDIO_HEALTH_MS);
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(value) : undefined;
}

function authHeaders(token) {
  return { 'content-type': 'application/json', 'x-qwen-token': token };
}

/**
 * `/health` 探活（2.5s 默认超时）。边车没起/没 token 都回可读 code，不抛。
 * @returns {Promise<{ok:boolean,loaded:boolean,warming:boolean,model:string,quant:string,device:string,
 *          vramMiB:number,idleMs:number,uptimeMs:number,status:number,body:object|null,
 *          code:string,error:string,hint:string}>}
 */
export async function qwenHealth({
  home = '', root = '', port = QWEN_AUDIO_PORT, fetchImpl = globalThis.fetch,
  timeoutMs = QWEN_AUDIO_HEALTH_MS, tokenFile = '',
} = {}) {
  const paths = qwenAudioPaths({ home, root });
  const token = String(tokenFile || readQwenToken(paths.tokenFile));
  const base = {
    ok: false, loaded: false, warming: false, model: QWEN_AUDIO_MODEL, quant: '', device: '',
    vramMiB: 0, idleMs: 0, uptimeMs: 0, status: 0, body: null, code: '', error: '', hint: '',
  };
  if (!token) {
    return { ...base, code: 'QWEN_AUDIO_DOWN', error: '深度听懂边车还没启动（没有 token）', hint: '先打开深度听懂开关，再点「启动」' };
  }
  if (typeof fetchImpl !== 'function') return { ...base, code: 'QWEN_AUDIO_NO_FETCH', error: '当前 Node 没有 fetch' };
  let res;
  try {
    res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_AUDIO_PORT}/health`, {
      headers: authHeaders(token), signal: timeoutSignal(timeoutMs),
    });
  } catch (error) {
    const raw = fetchErrorText(error);
    return {
      ...base,
      code: 'QWEN_AUDIO_DOWN',
      error: isConnRefused(raw) ? `深度听懂边车没在跑（127.0.0.1:${Number(port) || QWEN_AUDIO_PORT} 无响应）` : redactQwenMessage(raw, token),
      hint: '点「启动」；装没装先看 install-qwen2-audio.mjs --check',
    };
  }
  let body = null;
  try { body = await res.json(); } catch {}
  const status = Number(res.status) || 0;
  if (status === 401 || body?.code === 'QWEN_AUDIO_TOKEN_REQUIRED') {
    return { ...base, status, body, code: 'QWEN_AUDIO_TOKEN', error: '深度听懂 token 不匹配', hint: '重启边车会复用 state/qwen-audio.token；不要手删' };
  }
  if (!res.ok || !body || body.ok !== true) {
    return {
      ...base, status, body,
      code: String(body?.code || 'QWEN_AUDIO_HEALTH'),
      error: redactQwenMessage(body?.error || `边车 /health HTTP ${status}`, token),
      hint: String(body?.hint || '看 <本机路径> 最后几行'),
    };
  }
  return {
    ok: true,
    loaded: body.loaded === true || body.ready === true,
    warming: body.warming === true,
    model: String(body.model || QWEN_AUDIO_MODEL),
    quant: String(body.quant || ''),
    device: String(body.device || ''),
    vramMiB: asNumber(body.vramMiB, 0),
    idleMs: asNumber(body.idleMs, 0),
    uptimeMs: asNumber(body.uptimeMs, 0),
    status,
    body,
    code: '',
    error: '',
    hint: '',
  };
}

/** 读日志尾部（OOM 判定；不返回整份日志）。 */
export function readLogTail(file, { maxBytes = 16384 } = {}) {
  try {
    const st = fs.statSync(String(file));
    const start = Math.max(0, st.size - Math.max(1024, Number(maxBytes) || 16384));
    const fd = fs.openSync(String(file), 'r');
    const buf = Buffer.alloc(Math.min(Number(maxBytes) || 16384, st.size - start));
    try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
    return buf.toString('utf8');
  } catch {
    return '';
  }
}

function looksOom(text) {
  return /CUDA out of memory|OutOfMemoryError|CUBLAS_STATUS_ALLOC_FAILED|HIP out of memory/i.test(String(text ?? ''));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}

/**
 * 只读状态（页面/路由用）：不 spawn、不建 token、不加载模型。
 * @returns {Promise<{installed:boolean,running:boolean,loaded:boolean,warming:boolean,pid:number,
 *          vramMiB:number,uptimeMs:number,idleMs:number,quant:string,device:string,
 *          code:string,error:string,hint:string,paths:object}>}
 */
export async function qwenAudioStatus({
  home = '', root = '', port = QWEN_AUDIO_PORT, fetchImpl = globalThis.fetch,
  timeoutMs = QWEN_AUDIO_HEALTH_MS,
} = {}) {
  const paths = qwenAudioPaths({ home, root });
  const install = qwenAudioInstalled({ root });
  const pidInfo = readPidFile(paths.pidFile);
  const alive = Boolean(pidInfo) && isProcessAlive(pidInfo.pid);
  const base = {
    installed: install.installed,
    running: alive,
    loaded: false,
    warming: false,
    pid: alive ? pidInfo.pid : 0,
    vramMiB: 0,
    uptimeMs: 0,
    idleMs: 0,
    quant: '',
    device: '',
    model: QWEN_AUDIO_MODEL,
    code: '',
    error: '',
    hint: '',
    paths,
  };
  if (!alive) {
    return {
      ...base,
      code: install.installed ? 'QWEN_AUDIO_DOWN' : 'QWEN_AUDIO_MODEL',
      error: install.installed ? '深度听懂没在跑' : 'Qwen2-Audio 还没装',
      hint: install.installed ? '打开开关后点「启动」' : '运行 install-qwen2-audio.mjs --check 看缺什么',
    };
  }
  const health = await qwenHealth({ home, root, port: pidInfo.port || port, fetchImpl, timeoutMs });
  return {
    ...base,
    running: health.ok === true,
    loaded: health.ok && health.loaded,
    warming: health.warming,
    vramMiB: health.vramMiB,
    uptimeMs: health.uptimeMs,
    idleMs: health.idleMs,
    quant: health.quant,
    device: health.device,
    code: health.ok ? '' : health.code,
    error: health.ok ? '' : health.error,
    hint: health.ok ? '' : health.hint,
  };
}

function killProcess(pid, { killImpl = process.kill } = {}) {
  try { killImpl(Number(pid), 'SIGTERM'); return true; } catch { return false; }
}

/**
 * 按需启动边车（先申请 voice 租约，再 spawn）。
 * @param {object} opts
 * @param {object} [opts.gpuLease] 宿主共享租约实例（`acquire/release`）；不传则 fail-open 不占租约
 * @param {boolean} [opts.enabled] false → 直接 QWEN_AUDIO_OFF（默认关，0 进程）
 */
export async function startQwenAudio({
  home = '', root = '', port = QWEN_AUDIO_PORT, enabled = true, config = {},
  gpuLease = null, spawnImpl = nodeSpawn, fetchImpl = globalThis.fetch,
  waitMs = QWEN_AUDIO_START_MS, intervalMs = 500, now = Date.now, sleepImpl = sleep,
  env = process.env, log = () => {}, gpuLeaseWaitMs = 5000, killImpl = process.kill,
} = {}) {
  if (enabled === false) {
    return failure('QWEN_AUDIO_OFF', '深度听懂默认关', '先在音乐页打开开关并保存；关着不会启动进程/占显存');
  }
  const paths = qwenAudioPaths({ home, root });
  const install = qwenAudioInstalled({ root });
  if (!install.installed) {
    return failure('QWEN_AUDIO_MODEL', `Qwen2-Audio 还没装（缺 ${install.missing.join(' / ')}）`,
      '运行 node plugins/dsh-genzai-sim-agi/scripts/install-qwen2-audio.mjs --check 看缺什么；装不上就继续用 CLAP');
  }
  const existing = readPidFile(paths.pidFile);
  if (existing && isProcessAlive(existing.pid)) {
    const health = await qwenHealth({ home, root, port: existing.port || port, fetchImpl, timeoutMs: 3000 });
    if (health.ok) {
      return { ok: true, already: true, pid: existing.pid, port: existing.port || Number(port) || QWEN_AUDIO_PORT, health, lease: null };
    }
  }
  const id = `qwen-${process.pid}-${now()}`;
  let lease = null;
  if (gpuLease?.acquire) {
    let acquired;
    try {
      acquired = await gpuLease.acquire({
        kind: 'voice', ttlMs: Math.max(60000, Number(waitMs) || QWEN_AUDIO_START_MS) + 600000,
        estMB: Math.round((asNumber(config?.maxMemoryGiB, 7) || 7) * 1024),
        waitMs: Math.max(1000, Number(gpuLeaseWaitMs) || 5000),
        note: 'Qwen2-Audio 深度听懂', id,
      });
    } catch (error) {
      return failure('QWEN_AUDIO_BUSY', `显存租约申请失败：${String(error?.message || error).slice(0, 160)}`,
        '等画画/本地文字跑完再试；不会抢占别人的显存');
    }
    if (!acquired?.ok) {
      return failure('QWEN_AUDIO_BUSY', String(acquired?.error || '显存租约被占用'),
        String(acquired?.hint || '等画画/本地文字跑完再试；不会抢占正在跑的任务'));
    }
    lease = acquired.lease || null;
  }
  const tokenResult = ensureQwenToken(paths.tokenFile);
  if (!tokenResult.ok) {
    await releaseLease(gpuLease, lease);
    return tokenResult;
  }
  const token = tokenResult.token;
  try {
    fs.mkdirSync(path.join(paths.root, 'logs'), { recursive: true });
    fs.mkdirSync(paths.stateDir, { recursive: true });
  } catch {}
  const childEnv = {
    ...env,
    QWEN_AUDIO_MODEL: install.modelDir,
    QWEN_AUDIO_QUANT: String(config?.quant || QWEN_AUDIO_QUANT),
    QWEN_AUDIO_MAX_MEMORY_GIB: String(asNumber(config?.maxMemoryGiB, 7) || 7),
    QWEN_AUDIO_IDLE_MS: String(Math.max(60000, asNumber(config?.idleMs, 600000) || 600000)),
    QWEN_AUDIO_LOG_FILE: paths.logFile,
    PYTHONIOENCODING: 'utf-8',
    HF_HUB_OFFLINE: '1',
    TRANSFORMERS_OFFLINE: '1',
  };
  const args = [
    paths.serverScript,
    '--host', '127.0.0.1',
    '--port', String(Number(port) || QWEN_AUDIO_PORT),
    '--token-file', paths.tokenFile,
    '--model-dir', install.modelDir,
    '--quant', String(config?.quant || QWEN_AUDIO_QUANT),
    '--max-memory-gib', String(asNumber(config?.maxMemoryGiB, 7) || 7),
    '--idle-ms', String(Math.max(60000, asNumber(config?.idleMs, 600000) || 600000)),
    '--log-file', paths.logFile,
    '--allow-root', paths.home,
    '--allow-root', paths.tmpDir,
  ];
  let child;
  try {
    child = spawnImpl(paths.python, args, { detached: true, windowsHide: true, stdio: 'ignore', env: childEnv });
    if (child?.unref) child.unref();
  } catch (error) {
    await releaseLease(gpuLease, lease);
    return failure('QWEN_AUDIO_START', `边车启动失败：${String(error?.message || error).slice(0, 200)}`,
      '看 install-qwen2-audio.mjs --check；venv-qwen 坏了就重装');
  }
  const pid = Number(child?.pid) || 0;
  try {
    fs.writeFileSync(paths.pidFile, JSON.stringify({ pid, port: Number(port) || QWEN_AUDIO_PORT, startedAt: now() }));
  } catch {}
  const deadline = now() + Math.max(5000, Number(waitMs) || QWEN_AUDIO_START_MS);
  let last = null;
  while (now() <= deadline) {
    if (pid && !isProcessAlive(pid)) {
      const tail = readLogTail(paths.logFile);
      await releaseLease(gpuLease, lease);
      if (looksOom(tail)) {
        return failure('QWEN_AUDIO_OOM', '加载 4bit 模型时显存不够（CUDA out of memory）',
          '已退回 CLAP；别连试第二次。要再试先关掉画画/本地文字，或把显存上限调低', { oom: true });
      }
      return failure('QWEN_AUDIO_START', '边车进程启动后立刻退出', '看 <本机路径> 最后几行');
    }
    last = await qwenHealth({ home, root, port, fetchImpl, timeoutMs: 3000 });
    if (last.ok && last.loaded) {
      log(`[qwen-audio] ready pid=${pid} vram=${last.vramMiB}MiB`);
      return { ok: true, already: false, pid, port: Number(port) || QWEN_AUDIO_PORT, health: last, lease, leaseId: lease?.id || '', createdToken: tokenResult.created };
    }
    // 加载阶段已经报错（缺包/不支持的量化/显存不够）→ 立刻失败，不等启动超时。
    const loadError = String(last.body?.error || '');
    if (last.ok && last.warming !== true && loadError) {
      if (pid) killProcess(pid, { killImpl });
      await releaseLease(gpuLease, lease);
      if (looksOom(loadError)) {
        return failure('QWEN_AUDIO_OOM', '加载 4bit 模型时显存不够（CUDA out of memory）',
          '已退回 CLAP；别连试第二次。要再试先关掉画画/本地文字，或把显存上限调低', { oom: true });
      }
      return failure('QWEN_AUDIO_START', `边车加载失败：${loadError.slice(0, 200)}`,
        '看 <本机路径>；依赖/量化后端问题就重跑 --apply');
    }
    await sleepImpl(intervalMs);
  }
  const tail = readLogTail(paths.logFile);
  if (pid) killProcess(pid, { killImpl });
  await releaseLease(gpuLease, lease);
  if (looksOom(tail)) {
    return failure('QWEN_AUDIO_OOM', '加载 4bit 模型时显存不够（CUDA out of memory）',
      '已退回 CLAP；别连试第二次', { oom: true });
  }
  return failure('QWEN_AUDIO_START', `深度听懂边车 ${Math.round((Number(waitMs) || QWEN_AUDIO_START_MS) / 1000)} 秒还没就绪`,
    '首次加载 4bit 权重会慢；看日志确认在下载/加载，还是已经卡住');
}

async function releaseLease(gpuLease, lease) {
  if (!lease || !gpuLease?.release) return { ok: true };
  try { return await gpuLease.release(lease); } catch (error) { return { ok: false, error: String(error?.message || error) }; }
}

/** 停止边车：先 /shutdown，再杀 pid 兜底；释放租约。 */
export async function stopQwenAudio({
  home = '', root = '', port = QWEN_AUDIO_PORT, fetchImpl = globalThis.fetch,
  timeoutMs = 10000, gpuLease = null, lease = null, killImpl = process.kill,
} = {}) {
  const paths = qwenAudioPaths({ home, root });
  const pidInfo = readPidFile(paths.pidFile);
  const token = readQwenToken(paths.tokenFile);
  let stopped = false;
  if (token && typeof fetchImpl === 'function') {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_AUDIO_PORT}/shutdown`, {
        method: 'POST', headers: authHeaders(token), body: '{}', signal: timeoutSignal(timeoutMs),
      });
      stopped = res.ok;
    } catch {}
  }
  const pid = pidInfo?.pid || 0;
  if (pid && isProcessAlive(pid)) {
    killProcess(pid, { killImpl });
    stopped = true;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isProcessAlive(pid)) await sleep(100);
    if (isProcessAlive(pid)) killProcess(pid, { killImpl: () => process.kill(pid, 'SIGKILL') });
  }
  try { fs.rmSync(paths.pidFile, { force: true }); } catch {}
  const released = await releaseLease(gpuLease, lease);
  return { ok: true, stopped, pid, released: released.ok !== false, hint: stopped ? '深度听懂已停止，显存已释放' : '深度听懂本来就没在跑' };
}

/** 卸载模型但保留边车进程（空闲卸载；释放租约）。 */
export async function unloadQwenAudio({
  home = '', root = '', port = QWEN_AUDIO_PORT, fetchImpl = globalThis.fetch,
  timeoutMs = 10000, gpuLease = null, lease = null,
} = {}) {
  const paths = qwenAudioPaths({ home, root });
  const token = readQwenToken(paths.tokenFile);
  if (!token) return failure('QWEN_AUDIO_DOWN', '深度听懂边车没在跑', '不用卸载');
  try {
    const res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_AUDIO_PORT}/unload`, {
      method: 'POST', headers: authHeaders(token), body: '{}', signal: timeoutSignal(timeoutMs),
    });
    let body = null;
    try { body = await res.json(); } catch {}
    const released = await releaseLease(gpuLease, lease);
    if (!res.ok || body?.ok === false) {
      return failure(String(body?.code || 'QWEN_AUDIO_UNLOAD'), String(body?.error || '卸载失败'), '看边车日志');
    }
    return { ok: true, released: released.ok !== false, hint: '模型已卸载，显存已释放' };
  } catch (error) {
    return failure('QWEN_AUDIO_DOWN', redactQwenMessage(fetchErrorText(error), token), '边车可能已经退出');
  }
}

function insideRoots(file, roots) {
  let real;
  try { real = fs.realpathSync(file); } catch { return false; }
  for (const root of roots) {
    try {
      const base = fs.realpathSync(root);
      if (real === base || real.startsWith(`${base}${path.sep}`)) return true;
    } catch {}
  }
  return false;
}

/**
 * 把外部 wav 复制进边车允许根（数据根或 `<视频根>/tmp`）；返回 {ok,file,staged}。
 * 调用方负责用完删除（`staged=true` 时）。
 */
export function stageWavForQwen(wavPath, { home = '', root = '' } = {}) {
  const paths = qwenAudioPaths({ home, root });
  const source = path.resolve(String(wavPath || ''));
  if (!source) return failure('QWEN_AUDIO_PATH', '没有音频路径');
  try {
    if (!fs.statSync(source).isFile()) return failure('QWEN_AUDIO_PATH', '音频路径不是文件', '给一个 wav');
  } catch {
    return failure('QWEN_AUDIO_PATH', '找不到音频文件', '先抽 16k wav');
  }
  if (insideRoots(source, paths.allowRoots)) return { ok: true, file: source, staged: false };
  try {
    fs.mkdirSync(paths.tmpDir, { recursive: true });
    const dest = path.join(paths.tmpDir, `genzai-qwen-${process.pid}-${Date.now()}-${path.basename(source)}`);
    if (!insideRoots(path.dirname(dest), paths.allowRoots)) return failure('QWEN_AUDIO_PATH', '临时路径越界', '');
    fs.copyFileSync(source, dest);
    return { ok: true, file: dest, staged: true };
  } catch (error) {
    return failure('QWEN_AUDIO_PATH', `音频复制失败：${String(error?.message || error).slice(0, 160)}`, '');
  }
}

/** 边车返回的四个数组 → 纯字符串/对象数组（不含路径/token）。 */
function normalizeUnderstand(body) {
  const str = (value) => String(value ?? '').replace(/[<>]/g, '').trim();
  const list = (value) => (Array.isArray(value) ? value.map(str).filter(Boolean).slice(0, 12) : []);
  const emotionRaw = body?.emotion;
  let emotion = null;
  if (emotionRaw && typeof emotionRaw === 'object') {
    const label = str(emotionRaw.label);
    if (label) emotion = { label, score: Math.max(0, Math.min(1, asNumber(emotionRaw.score, 0))) };
  } else if (typeof emotionRaw === 'string' && emotionRaw.trim()) {
    emotion = { label: str(emotionRaw), score: 0 };
  }
  const segments = (Array.isArray(body?.segments) ? body.segments : [])
    .map((item) => ({
      startSec: Math.max(0, asNumber(item?.startSec ?? item?.start, 0)),
      endSec: Math.max(0, asNumber(item?.endSec ?? item?.end, 0)),
      text: str(item?.text),
    }))
    .filter((item) => item.text)
    .slice(0, 40);
  return {
    emotion,
    instruments: list(body?.instruments),
    genre: list(body?.genre),
    description: str(body?.description).slice(0, 2000),
    segments,
    ms: Math.max(0, asNumber(body?.ms, 0)),
    vramMiB: Math.max(0, asNumber(body?.vramMiB, 0)),
  };
}

/**
 * POST /audio/understand（120s 默认超时）。失败统一 `{ok:false,code,error,hint}`，不抛。
 * OOM 返回 `QWEN_AUDIO_OOM`（调用方置 disabledUntil + 页面提示「已退回 CLAP」，不重试第二次）。
 */
export async function understandQwenAudio({
  path: wavPath = '', question = '', fromSec = 0, toSec = 0, maxNewTokens = 256,
  home = '', root = '', port = QWEN_AUDIO_PORT, fetchImpl = globalThis.fetch,
  timeoutMs = QWEN_AUDIO_TIMEOUT_MS, now = Date.now, log = () => {},
} = {}) {
  const started = now();
  const paths = qwenAudioPaths({ home, root });
  const token = readQwenToken(paths.tokenFile);
  if (!token) return failure('QWEN_AUDIO_DOWN', '深度听懂边车没在跑（没有 token）', '先打开开关并启动');
  const staged = stageWavForQwen(wavPath, { home, root });
  if (!staged.ok) return staged;
  const body = {
    path: staged.file,
    question: String(question || '').slice(0, 500),
    fromSec: Math.max(0, asNumber(fromSec, 0)),
    toSec: Math.max(0, asNumber(toSec, 0)),
    maxNewTokens: Math.max(16, Math.min(1024, Math.round(asNumber(maxNewTokens, 256)))),
  };
  let res = null;
  let payload = null;
  let failureResult = null;
  try {
    log('[qwen-audio] POST /audio/understand（token 不打印）');
    res = await fetchImpl(`http://127.0.0.1:${Number(port) || QWEN_AUDIO_PORT}/audio/understand`, {
      method: 'POST', headers: authHeaders(token), body: JSON.stringify(body), signal: timeoutSignal(timeoutMs),
    });
    try { payload = await res.json(); } catch {}
  } catch (error) {
    const raw = fetchErrorText(error);
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
    failureResult = timedOut
      ? failure('QWEN_AUDIO_TIMEOUT', `深度听懂 ${Math.round(timeoutMs / 1000)} 秒没响应`, '30 秒短音频先试；首次加载会更慢')
      : isConnRefused(raw)
        ? failure('QWEN_AUDIO_DOWN', `深度听懂边车没在跑（127.0.0.1:${Number(port) || QWEN_AUDIO_PORT} 无响应）`, '点「启动」再试')
        : failure('QWEN_AUDIO_FAILED', redactQwenMessage(raw, token), '看边车日志');
  } finally {
    if (staged.staged) {
      try { fs.rmSync(staged.file, { force: true }); } catch {}
    }
  }
  if (failureResult) return failureResult;
  const status = Number(res?.status) || 0;
  if (status === 401) return failure('QWEN_AUDIO_TOKEN', '深度听懂 token 不匹配', '重启边车会复用 token；不要手删');
  if (!res?.ok || !payload || payload.ok === false) {
    const code = String(payload?.code || (status === 503 ? 'QWEN_AUDIO_DOWN' : 'QWEN_AUDIO_FAILED'));
    const extra = code === 'QWEN_AUDIO_OOM' ? { oom: true, disabled: true } : {};
    return failure(code,
      redactQwenMessage(payload?.error || `边车 /audio/understand HTTP ${status}`, token),
      String(payload?.hint || (code === 'QWEN_AUDIO_OOM' ? '已退回 CLAP；别连试第二次' : '看边车日志')),
      extra);
  }
  const normalized = normalizeUnderstand(payload);
  return {
    ok: true,
    ...normalized,
    model: String(payload.model || QWEN_AUDIO_MODEL),
    quant: String(payload.quant || ''),
    ms: Math.max(0, normalized.ms || (now() - started)),
  };
}

export { SERVER_SCRIPT };
