/**
 * @file src/capability-tool.js
 * @role P76-S2 `home_capability` 的 MCP 端薄客户端：读 `<DATA_HOME>/capabilities/host.json`，经宿主回环接口调用能力内核。
 * @exports capabilityHostPath, readCapabilityHost, requestCapability
 * @note 纯 IO 小模块：不持账本/密钥/供应商 fetch；不自己算额度/路由；令牌只在本进程内存与请求头里出现。
 */
import fs from 'node:fs';
import path from 'node:path';
import { makeError, errorEnvelope } from './capabilities/result.js';

export function capabilityHostPath(stateDir) {
  return path.join(String(stateDir || ''), 'capabilities', 'host.json');
}

export function readCapabilityHost(stateDir) {
  try { return JSON.parse(fs.readFileSync(capabilityHostPath(stateDir), 'utf8')); } catch { return null; }
}

/**
 * @param {{host:object|null, action:'list'|'run'|'status'|'cancel', args:object, session?:string, fetchImpl?:Function, timeoutMs?:number}} input
 * @returns {Promise<object>} 宿主返回的统一信封/列表对象；通讯失败时回统一错误信封。
 */
export async function requestCapability({ host, action, args = {}, session = '', fetchImpl = globalThis.fetch, timeoutMs = 35000 } = {}) {
  if (!host?.baseUrl || !host?.token || !host?.api) {
    return errorEnvelope(makeError('CAPABILITY_UNAVAILABLE', {
      message: '能力服务还没就绪（宿主还没写出发现文件）',
      hint: '重启 DSH 后宿主会自动写 host.json；若仍不行请主人看插件诊断日志',
    }));
  }
  if (typeof fetchImpl !== 'function') return errorEnvelope(makeError('CAPABILITY_INTERNAL', { message: '本进程没有 fetch' }));
  const url = `${String(host.baseUrl).replace(/\/+$/, '')}${host.api}/invoke`;
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-capability-token': host.token },
    body: JSON.stringify({ action, args: { ...args, action }, session: String(session || '').slice(0, 200) }),
  };
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') init.signal = AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 35000));
  let res;
  try { res = await fetchImpl(url, init); }
  catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR';
    return errorEnvelope(makeError(timedOut ? 'CAPABILITY_TIMEOUT' : 'CAPABILITY_UNAVAILABLE', {
      message: timedOut ? '等待宿主能力服务超时' : '连不上宿主能力服务（回环接口）',
      hint: '请主人确认 DSH 宿主仍在运行、host.json 是最新启动写的；稍后可重试',
    }));
  }
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.status === 401) {
    return errorEnvelope(makeError('CAPABILITY_UNAVAILABLE', { message: '能力服务令牌无效或已轮换', hint: '重启 DSH 后宿主会重写 host.json；MCP 进程会读最新文件' }));
  }
  if (!data || typeof data !== 'object') {
    return errorEnvelope(makeError('CAPABILITY_UNAVAILABLE', { message: `宿主能力服务返回异常（HTTP ${res.status}）` }));
  }
  if (!res.ok && data.ok !== false) {
    return errorEnvelope(makeError('CAPABILITY_UNAVAILABLE', { message: `宿主能力服务返回 HTTP ${res.status}` }));
  }
  return data;
}
