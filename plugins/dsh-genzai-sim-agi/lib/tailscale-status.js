/**
 * @file lib/tailscale-status.js
 * @role P65-R15 出门连接只读探测：电脑上装没装/登没登录 Tailscale、tailnet 地址。
 * @exports TAILSCALE_EXE, TAILSCALE_CACHE_MS, TAILSCALE_TIMEOUT_MS, parseTailscaleIpOutput,
 *          detectTailnetAddresses, evaluateTailscaleStatus, createTailscaleStatusProbe
 * @note 只读、不安装、不登录、不改网络；**不打印/不落盘任何本机公网 IP**。
 *       只承认 Tailscale 地址段（100.64.0.0/10、fd7a:115c:a1e0::/48，判定复用
 *       `src/mobile/policy.js#isTailnetPeer`）；命令失败/超时一律当「没登录」，不抛错。
 *       结果缓存 30 秒；每条命令超时 ≤3 秒（`tailscale ip -4/-6` 并发）。
 * @ai 改这里前：① 不要把 `ipconfig`/全量网卡地址回给页面；② 不要在提示/日志里打地址；
 *     ③ 缺 exe/服务只算「未安装」，不要在这里尝试安装；④ 探测失败用 hint 说人话，别抛异常。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { isTailnetPeer } from '../../../src/mobile/policy.js';

/** Windows 默认安装路径（只读检测；不自动装）。 */
export const TAILSCALE_EXE = 'C:\\Program Files\\Tailscale\\tailscale.exe';
/** 探测结果缓存（毫秒）；电脑端页面 2 秒轮询也不会反复起命令。 */
export const TAILSCALE_CACHE_MS = 30_000;
/** 单条命令超时（毫秒），硬上限 3 秒。 */
export const TAILSCALE_TIMEOUT_MS = 3_000;

const MAX_ADDRESSES = 4;
const MAX_OUTPUT = 4 * 1024;

export const TAILSCALE_HINTS = Object.freeze({
  notInstalled: '电脑上还没装 Tailscale：去 tailscale.com/download 装 Windows 版（手机也装安卓版），登录后回来刷新',
  notRunning: '装了但 Tailscale 没在运行：点任务栏的 Tailscale 图标（或开始菜单）打开，登录后回来刷新',
  notLoggedIn: 'Tailscale 在运行，但还没登录：点任务栏图标登录同一个账号，等出现 100.x 地址再刷新',
  loggedIn: '已登录：手机也装 Tailscale 登录同一账号，用下面的 100.x / fd7a 地址打开；公网地址仍会被拒绝',
  probeFailed: '这次没探测到：可以看电脑任务栏的 Tailscale 图标状态；点「刷新状态」再试',
});

function clamp(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 去掉 IPv6 的方括号/端口/zone，以及 IPv4 的端口；只留 Tailscale 段内的地址。 */
function cleanAddress(raw) {
  let text = String(raw ?? '').trim();
  if (!text || text.length > 64) return '';
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(text);
  if (bracketed) text = bracketed[1];
  const zone = text.indexOf('%');
  if (zone > 0) text = text.slice(0, zone);
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?$/.exec(text);
  if (v4) text = v4[1];
  return isTailnetPeer(text) ? text : '';
}

function dedupe(list) {
  const out = [];
  for (const item of list) {
    const address = cleanAddress(item);
    if (address && !out.includes(address)) out.push(address);
  }
  // IPv4 排前面，手机照抄地址时更省事。
  out.sort((a, b) => (a.includes(':') ? 1 : 0) - (b.includes(':') ? 1 : 0));
  return out.slice(0, MAX_ADDRESSES);
}

/** `tailscale ip -4/-6` 的 stdout → tailnet 地址（空/失败/公网 IP 一律忽略）。 */
export function parseTailscaleIpOutput(stdout) {
  const text = String(stdout ?? '').slice(0, MAX_OUTPUT);
  return dedupe(text.split(/\s+/));
}

/** `os.networkInterfaces()` → Tailscale 网卡地址（只认 100.64/10 与 fd7a:…）。 */
export function detectTailnetAddresses(interfaces) {
  const out = [];
  const table = interfaces && typeof interfaces === 'object' ? interfaces : {};
  for (const list of Object.values(table)) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || item.internal === true) continue;
      out.push(item.address);
    }
  }
  return dedupe(out);
}

/**
 * 纯判定：输入各探测结果，输出页面用的白名单形状。
 * @param {{platform?:string, exeExists?:boolean, service?:{exists?:boolean,running?:boolean},
 *   ipResults?:{v4?:string[],v6?:string[]}, interfaceAddresses?:string[]}} input
 */
export function evaluateTailscaleStatus(input = {}) {
  const platform = String(input.platform || process.platform);
  const exeExists = input.exeExists === true;
  const serviceExists = input.service?.exists === true;
  const serviceRunning = input.service?.running === true;
  const addresses = dedupe([
    ...(Array.isArray(input.ipResults?.v4) ? input.ipResults.v4 : []),
    ...(Array.isArray(input.ipResults?.v6) ? input.ipResults.v6 : []),
    ...(Array.isArray(input.interfaceAddresses) ? input.interfaceAddresses : []),
  ]);
  const loggedIn = addresses.length > 0;
  // Windows 以服务状态为准；其他平台以「拿不拿得到 tailnet 地址」为准（没有服务概念）。
  const installed = platform === 'win32'
    ? (exeExists || serviceExists || loggedIn)
    : (addresses.length > 0 || input.commandFound === true);
  const running = platform === 'win32'
    ? (serviceRunning || loggedIn)
    : (loggedIn || input.commandFound === true);
  let hint = TAILSCALE_HINTS.probeFailed;
  if (!installed) hint = TAILSCALE_HINTS.notInstalled;
  else if (!running) hint = TAILSCALE_HINTS.notRunning;
  else if (!loggedIn) hint = TAILSCALE_HINTS.notLoggedIn;
  else hint = TAILSCALE_HINTS.loggedIn;
  return { installed, running, loggedIn, addresses, hint };
}

function execFileText(file, args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_OUTPUT }, (error, stdout) => {
        if (error) {
          const timedOut = error.killed === true || error.signal === 'SIGTERM';
          resolve({ ok: false, code: timedOut ? 'TIMEOUT' : String(error.code ?? 'ERROR'), stdout: String(stdout ?? '') });
          return;
        }
        resolve({ ok: true, code: 0, stdout: String(stdout ?? '') });
      });
    } catch {
      resolve({ ok: false, code: 'ERROR', stdout: '' });
    }
  });
}

function runOf(result) {
  const out = result && typeof result === 'object' ? result : {};
  return { ok: out.ok === true && out.timedOut !== true, stdout: String(out.stdout ?? '').slice(0, MAX_OUTPUT) };
}

async function probeOnce({ platform, run, exists, interfaces }) {
  let interfaceAddresses = [];
  try { interfaceAddresses = detectTailnetAddresses(interfaces()); } catch { interfaceAddresses = []; }

  if (platform !== 'win32') {
    const [v4, v6] = await Promise.all([
      run('tailscale', ['ip', '-4']).then(runOf).catch(() => ({ ok: false, stdout: '' })),
      run('tailscale', ['ip', '-6']).then(runOf).catch(() => ({ ok: false, stdout: '' })),
    ]);
    const commandFound = v4.ok || v6.ok;
    return evaluateTailscaleStatus({
      platform,
      commandFound,
      ipResults: {
        v4: v4.ok ? parseTailscaleIpOutput(v4.stdout) : [],
        v6: v6.ok ? parseTailscaleIpOutput(v6.stdout) : [],
      },
      interfaceAddresses,
    });
  }

  let exeExists = false;
  try { exeExists = exists(TAILSCALE_EXE) === true; } catch { exeExists = false; }

  const service = await run('sc', ['query', 'Tailscale']).then(runOf).catch(() => ({ ok: false, stdout: '' }));
  const serviceExists = service.ok || /SERVICE_NAME\s*:/i.test(service.stdout);
  const serviceRunning = serviceExists && /STATE\s*:\s*\d+\s+RUNNING/i.test(service.stdout);

  let ipResults = { v4: [], v6: [] };
  if (exeExists || serviceExists) {
    const file = exeExists ? TAILSCALE_EXE : 'tailscale';
    const [v4, v6] = await Promise.all([
      run(file, ['ip', '-4']).then(runOf).catch(() => ({ ok: false, stdout: '' })),
      run(file, ['ip', '-6']).then(runOf).catch(() => ({ ok: false, stdout: '' })),
    ]);
    ipResults = {
      v4: v4.ok ? parseTailscaleIpOutput(v4.stdout) : [],
      v6: v6.ok ? parseTailscaleIpOutput(v6.stdout) : [],
    };
  }

  return evaluateTailscaleStatus({
    platform,
    exeExists,
    service: { exists: serviceExists, running: serviceRunning },
    ipResults,
    interfaceAddresses,
  });
}

/**
 * 带 30 秒缓存、3 秒超时的只读探测器。
 * @param {{platform?:string, run?:Function, exists?:Function, interfaces?:Function,
 *   now?:Function, cacheMs?:number, timeoutMs?:number}} [options]
 *   `run(file,args,timeoutMs)` 在测试里用 fake 实现，**不真跑系统命令**。
 * @returns {{snapshot:Function}}
 */
export function createTailscaleStatusProbe(options = {}) {
  const platform = String(options.platform || process.platform);
  const timeoutMs = clamp(options.timeoutMs, 250, TAILSCALE_TIMEOUT_MS, TAILSCALE_TIMEOUT_MS);
  const cacheMs = clamp(options.cacheMs, 0, 10 * 60_000, TAILSCALE_CACHE_MS);
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const exists = typeof options.exists === 'function'
    ? options.exists
    : (file) => { try { return fs.existsSync(file); } catch { return false; } };
  const interfaces = typeof options.interfaces === 'function'
    ? options.interfaces
    : () => { try { return os.networkInterfaces(); } catch { return {}; } };
  const rawRun = typeof options.run === 'function' ? options.run : execFileText;
  const run = (file, args) => rawRun(file, args, timeoutMs);

  let cached = null;
  let cachedAt = 0;
  let inFlight = null;

  async function refresh() {
    let result;
    try {
      result = await probeOnce({ platform, run, exists, interfaces });
    } catch {
      result = evaluateTailscaleStatus({ platform });
    }
    cached = { ...result, checkedAt: new Date(now()).toISOString() };
    cachedAt = now();
    return cached;
  }

  async function snapshot() {
    const at = now();
    if (cached && at - cachedAt < cacheMs) return cached;
    if (inFlight) return inFlight;
    inFlight = refresh().finally(() => { inFlight = null; });
    return inFlight;
  }

  return { snapshot };
}
