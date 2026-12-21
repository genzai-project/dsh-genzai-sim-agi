/**
 * @file src/exposure-check.js
 * @role 判断「这个界面是不是只对这台电脑开放」：列本机网卡地址 + 逐个 TCP 试连
 * @exports lanAddresses, connectTcp, assessExposure, createExposureCache
 * @depends node:net, node:os
 * @note 结论只用来喂给 src/security-policy.js 的硬闸；本模块不认识「拦不拦」。
 *       探测必须在请求热路径之外（启动 / 手动 / 定时），一次最多几百毫秒。
 * @ai 改这里前：① connect 必须可注入，否则测试只能靠真实网卡，等于没测；
 *     ② 任何异常都要收敛成「连不上」，不能把异常冒到路由层；
 *     ③ 不要读环境变量里的代理设置——这里只要本机 TCP 结果。
 */
import net from 'node:net';
import os from 'node:os';

/** 一次探测最多试几个地址（家庭网络通常 1–3 个，多余的是虚拟网卡）。 */
const MAX_ADDRESSES = 6;

/** 单个地址的默认超时：连不上要快，别让页面等太久。 */
const DEFAULT_TIMEOUT_MS = 800;

/** 结论缓存时长：外网可达不是瞬变状态，5 分钟内不用反复测。 */
const DEFAULT_TTL_MS = 5 * 60_000;

function isPrivateV4(address) {
  const parts = String(address ?? '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
  return parts[0] === 10
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
    || (parts[0] === 192 && parts[1] === 168)
    || (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127);
}

/**
 * 列出「局域网/外网能到达本机」的地址。
 *
 * 只排除明确不该算的：回环、链路本地（169.254 / fe80）、未指定地址。
 * 私网地址（192.168.x 等）**要留下**——同一 Wi-Fi 下的另一台设备正是从这些地址进来。
 *
 * @param {object} [ifaces] node:os 的 networkInterfaces() 形态（可注入）
 * @returns {Array<{address:string, family:string, iface:string}>}
 */
export function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  const seen = new Set();
  for (const [iface, list] of Object.entries(ifaces ?? {})) {
    for (const item of Array.isArray(list) ? list : []) {
      const address = String(item?.address ?? '').trim();
      if (!address || item?.internal === true) continue;
      const family = String(item?.family ?? '');
      const isV4 = family === 'IPv4' || family === 4;
      const isV6 = family === 'IPv6' || family === 6;
      if (!isV4 && !isV6) continue;
      if (isV4) {
        if (address.startsWith('127.')) continue;
        if (address.startsWith('169.254.')) continue;
        if (address === '0.0.0.0') continue;
      } else {
        const low = address.toLowerCase();
        if (low === '::1' || low === '::') continue;
        if (low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb')) continue;
      }
      const key = `${address}|${iface}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ address, family: isV4 ? 'IPv4' : 'IPv6', iface });
    }
  }
  // 私网优先：它们才是「同一局域网里其他设备」最可能走的路。
  out.sort((a, b) => Number(isPrivateV4(b.address)) - Number(isPrivateV4(a.address)));
  return out.slice(0, MAX_ADDRESSES);
}

/**
 * 试连一个 host:port，只回答「能不能连上」。
 * 任何错误/超时都返回 false，绝不 reject。
 */
export function connectTcp(host, port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(value);
    };
    const socket = net.connect({ host: String(host), port: Number(port) });
    socket.setTimeout(Math.max(100, Number(timeoutMs) || DEFAULT_TIMEOUT_MS));
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * 体检：本机网卡地址上能不能连到我们的端口。
 *
 * @param {{port?:number, ifaces?:object, timeoutMs?:number, connect?:Function, now?:number, maxAddresses?:number}} opts
 * @returns {Promise<{status:'loopback'|'exposed'|'unknown', port:number, addresses:Array<{address:string,family:string,iface:string,reachable:boolean}>, checkedAt:string, reason:string}>}
 */
export async function assessExposure({
  port = 0,
  ifaces = os.networkInterfaces(),
  timeoutMs = DEFAULT_TIMEOUT_MS,
  connect = connectTcp,
  now = Date.now(),
  maxAddresses = MAX_ADDRESSES,
} = {}) {
  const boundPort = Number(port) || 0;
  const checkedAt = new Date(Number(now) || Date.now()).toISOString();
  if (!boundPort) {
    return { status: 'unknown', port: 0, addresses: [], checkedAt, reason: '拿不到 DSH 的端口，无法判断' };
  }
  const candidates = lanAddresses(ifaces).slice(0, Math.max(1, Number(maxAddresses) || MAX_ADDRESSES));
  if (!candidates.length) {
    return { status: 'loopback', port: boundPort, addresses: [], checkedAt, reason: '本机没有可用的局域网地址' };
  }
  const addresses = [];
  for (const item of candidates) {
    let reachable = false;
    try {
      reachable = await connect(item.address, boundPort, timeoutMs) === true;
    } catch {
      reachable = false;
    }
    addresses.push({ ...item, reachable });
  }
  const reachableList = addresses.filter((item) => item.reachable);
  return {
    status: reachableList.length ? 'exposed' : 'loopback',
    port: boundPort,
    addresses,
    checkedAt,
    reason: reachableList.length
      ? `有 ${reachableList.length} 个本机地址能连到端口 ${boundPort}`
      : `试了 ${addresses.length} 个本机地址，都连不上端口 ${boundPort}`,
  };
}

/**
 * 带 TTL 的结论缓存：页面/路由只读缓存，不每次探测。
 *
 * @param {{ttlMs?:number, probe?:Function, now?:Function}} opts
 */
export function createExposureCache({
  ttlMs = DEFAULT_TTL_MS,
  probe = (options) => assessExposure(options),
  now = () => Date.now(),
} = {}) {
  let cached = null;
  let inflight = null;
  return {
    /** 读缓存；没有或过期就探测一次。force=true 无条件重测。 */
    async get(options = {}, { force = false } = {}) {
      const at = now();
      if (!force && cached && at - cached.at < ttlMs) return { ...cached.value, cached: true };
      if (inflight) return inflight;
      inflight = (async () => {
        try {
          const value = await probe(options);
          cached = { at: now(), value };
          return { ...value, cached: false };
        } finally {
          inflight = null;
        }
      })();
      return inflight;
    },
    /** 不探测，只看已有结论（没有就 null）。 */
    peek() {
      return cached ? { ...cached.value, cached: true } : null;
    },
    clear() {
      cached = null;
      inflight = null;
    },
  };
}
