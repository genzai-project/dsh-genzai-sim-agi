/**
 * @file lib/security-runtime.js
 * @role 安全运行态：外网可达探测的缓存与定时刷新、开发者模式动作、给路由用的同步闸门
 * @exports configureSecurityRuntime, startSecurityRuntime, stopSecurityRuntime,
 *          exposureSnapshot, exposurePeek, securityGate, securitySummary,
 *          applyDevMode, applyExposureAck, recentEvents
 * @depends ./security-state.js, ../../../src 的 security-policy/exposure-check（相对本文件三层上到仓库根）
 * @note 路由请求只读 `securityGate()`（同步、纯内存）；探测永远发生在启动/手动/定时。
 * @ai 改这里前：① 别在请求里 await 探测；② 端口要每次从回调拿（DSH 端口会漂移）；
 *     ③ 探测失败只能是 unknown，不能变成 exposed，也不能把异常抛给调用方。
 */
import { createExposureCache, assessExposure } from '../../../src/exposure-check.js';
import { evaluateGate, normalizeMode } from '../../../src/security-policy.js';
import {
  readMode, setDeveloperMode, setExposureAck, recordEvent, eventsTail,
} from './security-state.js';

const REFRESH_MS = 10 * 60_000;
const FIRST_DELAY_MS = 3_000;

let config = {
  getPort: () => 0,
  pluginLog: () => {},
  probe: (options) => assessExposure(options),
  now: () => Date.now(),
};
const cache = createExposureCache({
  ttlMs: 5 * 60_000,
  probe: (options) => config.probe(options),
  now: () => config.now(),
});
let timer = null;
let firstTimer = null;
let lastError = '';

export function configureSecurityRuntime(next = {}) {
  const before = config.getPort;
  config = {
    ...config,
    ...(typeof next.getPort === 'function' ? { getPort: next.getPort } : {}),
    ...(typeof next.pluginLog === 'function' ? { pluginLog: next.pluginLog } : {}),
    ...(typeof next.probe === 'function' ? { probe: next.probe } : {}),
    ...(typeof next.now === 'function' ? { now: next.now } : {}),
  };
  if (before !== config.getPort) cache.clear();
  return config;
}

async function probeOnce({ force = false } = {}) {
  let port = 0;
  try { port = Number(config.getPort()) || 0; } catch { port = 0; }
  try {
    const value = await cache.get({ port }, { force });
    lastError = '';
    return value;
  } catch (error) {
    lastError = String(error?.message ?? error).slice(0, 200);
    config.pluginLog('[security] 外网可达探测失败：', lastError);
    return { status: 'unknown', port, addresses: [], checkedAt: new Date().toISOString(), reason: '探测失败' };
  }
}

/** 读结论；没有或过期就测一次（路由不调这个）。 */
export async function exposureSnapshot({ force = false } = {}) {
  return probeOnce({ force });
}

/** 只读已有结论；没有就是 unknown。 */
export function exposurePeek() {
  const value = cache.peek();
  if (value) return value;
  return { status: 'unknown', port: 0, addresses: [], checkedAt: '', reason: '还没探测过' };
}

/** 路由守门用的同步结论：不探测、不抛错。 */
export function securityGate() {
  const exposure = exposurePeek();
  const mode = readMode();
  return evaluateGate({ exposure, mode, now: config.now() });
}

export function securitySummary() {
  const exposure = exposurePeek();
  const gate = securityGate();
  return {
    developerMode: gate.devMode,
    exposureStatus: gate.exposureStatus,
    blocked: gate.blocked,
    ackRemainingMs: gate.ackRemainingMs,
    code: gate.code,
    reason: gate.reason,
    checkedAt: exposure.checkedAt ?? '',
    lastError,
  };
}

export function recentEvents(limit = 20) {
  return eventsTail(limit);
}

/** 开/关开发者模式：落盘 + 审计 + 立刻重新判定。 */
export function applyDevMode(input = {}) {
  const saved = setDeveloperMode(input);
  if (saved.developerMode.enabled) refreshSoon();
  return saved;
}

/** 临时放行：落盘 + 审计。 */
export function applyExposureAck(input = {}) {
  return setExposureAck(input);
}

export function refreshSoon() {
  void probeOnce({ force: true });
}

export function startSecurityRuntime() {
  stopSecurityRuntime();
  firstTimer = setTimeout(() => { void probeOnce({ force: true }); }, FIRST_DELAY_MS);
  firstTimer.unref?.();
  timer = setInterval(() => { void probeOnce({ force: true }); }, REFRESH_MS);
  timer.unref?.();
}

export function stopSecurityRuntime() {
  if (timer) { clearInterval(timer); timer = null; }
  if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
}

/** 测试用：清空缓存与配置。 */
export function resetSecurityRuntimeForTests() {
  stopSecurityRuntime();
  cache.clear();
  lastError = '';
  config = {
    getPort: () => 0,
    pluginLog: () => {},
    probe: (options) => assessExposure(options),
    now: () => Date.now(),
  };
}

/** 记录一条安全事件（路由/桥接共用同一种格式）。 */
export { recordEvent, readMode, normalizeMode };
