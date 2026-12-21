/**
 * @file lib/video-sidecar.js
 * @role P53-R5 宿主侧视频边车封装：start/stop/status/health/post
 * @exports createVideoSidecar, sanitizeValue
 * @note 只包 `scripts/video-sidecar.mjs`（隐藏窗口、超时、错误 code/hint）。
 *       token 由本模块自己从 `server/token` 读取并只放进请求头；**绝不写日志、绝不进返回值**。
 *       页面只能看到 tokenConfigured: true/false。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  videoPaths as sidecarPaths,
  healthCheck,
  readPid,
  isProcessAlive,
} from '../scripts/video-sidecar.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SCRIPT = path.resolve(HERE, '..', 'scripts', 'video-sidecar.mjs');

const SECRET_KEY = /^(?:token|authorization|apikey|api_key|password|secret)$/i;

/** 深拷贝并去掉疑似密钥字段；边车响应本来就不带，这层是兜底。 */
export function sanitizeValue(value, depth = 0) {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) continue;
      out[key] = sanitizeValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

function parseJson(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  try { return JSON.parse(raw); } catch {}
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(raw.slice(start, end + 1)); } catch {}
  }
  return null;
}

function withTimeoutSignal(timeoutMs) {
  const ms = Math.max(1000, Number(timeoutMs) || 5000);
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

/**
 * @param {object} deps
 * @param {string} deps.QQBOT_ROOT 仓库根（脚本路径兜底）
 * @param {Function} [deps.execFile] node:child_process.execFile（测试可注入）
 * @param {Function} [deps.fetchImpl]
 * @param {object} [deps.env] 子进程环境（已包含 GENZAI_VIDEO_LEGACY 映射）
 * @param {Function} [deps.pluginLog]
 */
export function createVideoSidecar({
  QQBOT_ROOT = '',
  execFile = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  pluginLog = () => {},
} = {}) {
  if (typeof execFile !== 'function') throw new Error('createVideoSidecar: 缺少 execFile');
  if (typeof fetchImpl !== 'function') throw new Error('createVideoSidecar: fetch 不可用');
  const script = fs.existsSync(DEFAULT_SCRIPT)
    ? DEFAULT_SCRIPT
    : path.join(String(QQBOT_ROOT || ''), 'scripts', 'video-sidecar.mjs');

  function childEnv() {
    return { ...env, ELECTRON_RUN_AS_NODE: '1', PYTHONIOENCODING: 'utf-8' };
  }

  function runArgs(args, { timeoutMs = 120_000, cwd = QQBOT_ROOT || undefined } = {}) {
    return new Promise((resolve) => {
      execFile(process.execPath, [script, ...args], {
        cwd, env: childEnv(), timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
      }, (error, stdout, stderr) => resolve({
        error,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      }));
    });
  }

  function paths() {
    return sidecarPaths(env?.GENZAI_VIDEO_ROOT);
  }

  function readToken() {
    try {
      const raw = fs.readFileSync(paths().tokenFile, 'utf8').trim();
      return /^[0-9a-f]{64}$/i.test(raw) ? raw : '';
    } catch {
      return '';
    }
  }

  /** 同步本地状态：pid / token 是否已生成 / 关键文件是否存在（不读 token 值）。 */
  function localStatus() {
    const p = paths();
    const pid = readPid(p.pidFile);
    return {
      root: p.root,
      pid: pid || null,
      alive: Boolean(pid) && isProcessAlive(pid),
      tokenConfigured: Boolean(readToken()),
      pythonExists: fs.existsSync(p.python),
      scriptExists: fs.existsSync(p.script),
    };
  }

  async function health({ port, timeoutMs = 3000 } = {}) {
    const token = readToken();
    if (!token) {
      return { ok: false, status: 0, error: '边车还没启动（没有 token 文件）' };
    }
    const result = await healthCheck({
      port: Number(port) || 8765,
      token,
      fetchImpl,
      timeoutMs,
    });
    const rawError = String(result.error || '');
    return {
      ok: result.ok === true,
      status: Number(result.status) || 0,
      body: sanitizeValue(result.body ?? null),
      error: /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(rawError)
        ? `边车没在跑（端口 ${Number(port) || 8765} 无响应）`
        : rawError,
    };
  }

  /** POST /asr /music/tags /music/clap /demucs；token 只在请求头里。 */
  async function post(pathname, body = {}, { port, timeoutMs = 60_000 } = {}) {
    const token = readToken();
    if (!token) {
      return { ok: false, status: 0, code: 'SIDECAR_TOKEN_MISSING', error: '边车还没启动（没有 token 文件）' };
    }
    const url = `http://127.0.0.1:${Number(port) || 8765}${pathname}`;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body ?? {}),
        signal: withTimeoutSignal(timeoutMs),
      });
      let data = null;
      try { data = await res.json(); } catch {}
      return {
        ok: res.ok && data?.ok !== false,
        status: Number(res.status) || 0,
        ...sanitizeValue(data ?? {}),
        code: data?.code ? String(data.code) : '',
        error: data?.error ? String(data.error) : (res.ok ? '' : `HTTP ${res.status}`),
      };
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return {
        ok: false,
        status: 0,
        code: timedOut ? 'SIDECAR_TIMEOUT' : 'SIDECAR_UNREACHABLE',
        error: timedOut ? `边车 ${Math.round(timeoutMs / 1000)} 秒没响应` : String(error?.message || error),
      };
    }
  }

  function failure(result, fallbackCode) {
    const stderr = String(result.stderr || '').trim();
    const rawError = String(result.error?.message || stderr || '').trim();
    const data = parseJson(result.stdout);
    const message = String(data?.error || rawError || '边车脚本没有返回 JSON').slice(0, 400);
    if (/venv python 不存在/i.test(message)) {
      return {
        ok: false, code: 'SIDECAR_VENV_MISSING', error: '视频 venv 还没装好',
        hint: '先运行 node scripts/install-video-env.mjs（只装环境，不下载时用 --check 先看缺什么）',
      };
    }
    if (/边车脚本不存在/i.test(message)) {
      return { ok: false, code: 'SIDECAR_SCRIPT_MISSING', error: message, hint: '插件里的 server/video_sidecar.py 缺失，重装插件包' };
    }
    if (!data && !rawError) {
      return { ok: false, code: 'SIDECAR_NO_OUTPUT', error: '边车脚本没有输出', hint: '在宿主机终端运行 node scripts\\video-sidecar.mjs start 看完整输出' };
    }
    return {
      ok: false,
      code: String(data?.code || fallbackCode || 'SIDECAR_FAILED'),
      error: message,
      hint: String(data?.hint || '确认 <本机路径> 环境存在；端口被占用时换一个端口再试').slice(0, 400),
    };
  }

  async function start({ port, timeoutMs = 150_000 } = {}) {
    const p = paths();
    if (!fs.existsSync(p.python)) {
      return { ok: false, code: 'SIDECAR_VENV_MISSING', error: '视频 venv 还没装好', hint: '先运行 node scripts/install-video-env.mjs' };
    }
    const result = await runArgs(['start', '--port', String(Number(port) || 8765)], { timeoutMs });
    const data = parseJson(result.stdout);
    if (!data) return failure(result, 'SIDECAR_START');
    if (data.ok !== true) {
      return {
        ok: false,
        code: data.health?.ok === false ? 'SIDECAR_UNHEALTHY' : 'SIDECAR_START',
        error: String(data.error || data.health?.error || '边车启动失败').slice(0, 400),
        hint: '看 <本机路径> 最后几行；venv 没装先跑 install-video-env.mjs',
        pid: data.pid ?? null,
      };
    }
    pluginLog(`[video-sidecar] 已启动 pid=${data.pid ?? '?'} port=${data.port ?? port}`);
    return {
      ok: true,
      pid: data.pid ?? null,
      port: Number(data.port) || Number(port) || 8765,
      already: data.already === true,
      health: {
        ok: data.health?.ok === true,
        status: Number(data.health?.status) || 0,
        warming: data.health?.warming === true,
        error: String(data.health?.error || ''),
      },
      hint: data.already ? '边车本来就在跑' : '已启动；首次识别 Qwen 需要预热约 13 秒',
    };
  }

  async function stop({ timeoutMs = 30_000 } = {}) {
    const result = await runArgs(['stop'], { timeoutMs });
    const data = parseJson(result.stdout);
    if (!data) return failure(result, 'SIDECAR_STOP');
    return {
      ok: data.ok !== false,
      stopped: data.stopped === true,
      pid: data.pid ?? null,
      hint: data.stopped ? '边车已停止' : '边车本来就没在跑',
    };
  }

  return {
    script,
    localStatus,
    health,
    post,
    start,
    stop,
  };
}
