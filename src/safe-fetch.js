// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与主服务的联网工具（web_search / web_fetch）一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

const dnsLookup = dns.promises.lookup;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    if (h === '::' || h === '::1') return true;
    if (h.startsWith('fc') || h.startsWith('fd')) return true;
    if (/^fe[89ab]/.test(h)) return true;
    if (h.startsWith('fec') || h.startsWith('fed') || h.startsWith('fee') || h.startsWith('fef')) return true;
    // 本地 NAT64 前缀的 IPv4 位布局不等同 /96；整个本地前缀均不可供公网抓取。
    if (h.startsWith('64:ff9b:1:')) return true;
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    if (h.startsWith('2001:db8')) return true;
    if (h.startsWith('2001:2:') || h.startsWith('2001:10:') || h.startsWith('2001:20:')) return true;
    const sixth4 = h.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4}):/i);
    if (sixth4) {
      const num = (parseInt(sixth4[1], 16) << 16) + parseInt(sixth4[2], 16);
      const ipv4 = `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
      if (isPrivateIp(ipv4)) return true;
    }
    if (h.startsWith('ff')) return true;
    return false;
  }

  return true;
}

/**
 * 把校验过的地址排成「尝试顺序」。
 *
 * 为什么不能只取第一个：DNS 返回顺序是**轮转/不确定**的，而本机常常只有 IPv4 出口。
 * QQ 的表情 CDN（gxh.vip.qq.com / p.qpic.cn / multimedia.nt.qq.com.cn）和
 * raw.githubusercontent.com 都同时有 AAAA/A 记录 —— 抢到第一个 AAAA 的那次请求会一路
 * 连到 20 秒超时，其余请求正常，于是表现为「**部分**表情包/图片/网页时好时坏」。
 * 这里优先 IPv4，并把两个族交替排布：v4 全部不可用时还能试 v6（v6-only 主机同理）。
 * @param {{address: string, family: number}[]} addresses
 * @returns {string[]} 地址字符串（已按尝试顺序排列）
 */
function orderAddresses(addresses) {
  const v4 = addresses.filter((item) => Number(item?.family) === 4).map((item) => item.address);
  const v6 = addresses.filter((item) => Number(item?.family) === 6).map((item) => item.address);
  const ordered = [];
  const max = Math.max(v4.length, v6.length);
  for (let i = 0; i < max; i += 1) {
    if (v4[i]) ordered.push(v4[i]);
    if (v6[i]) ordered.push(v6[i]);
  }
  return ordered;
}

/** 解析主机名并校验**全部**解析结果，返回可尝试的地址列表（IPv4 优先）。 */
export async function resolveSafeAddresses(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return [h];
  }
  let addresses;
  try {
    addresses = await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      throw new Error('域名解析到内网/本机地址，已阻止');
    }
  }
  const ordered = orderAddresses(addresses);
  return ordered.length ? ordered : [addresses[0].address];
}

export async function resolveSafeHost(hostname) {
  const [first] = await resolveSafeAddresses(hostname);
  return first;
}

export async function validateFetchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const addresses = await resolveSafeAddresses(url.hostname);
  return { url, ip: addresses[0], addresses };
}

const REQUEST_TIMEOUT_MS = 20000;
// 多地址时的单次尝试预算：够一次 TCP+TLS+首字节，又不至于让「第一个地址是坏的 IPv6」
// 把整个 20 秒总预算耗光。
const ATTEMPT_TIMEOUT_MS = 8000;
const MAX_ADDRESS_ATTEMPTS = 4;
// NF-8：大文件下载的独立预算。旧实现沿用文本的 20s 总时限 + 多地址 8s 首字节，
// 慢链路（1.8GB 语音包）必然超时；现在：
//   · 总时限 30 分钟（绝对上限，防无限滴流）；
//   · 首字节 15s（坏 IPv6/死地址快速换下一个）；
//   · 一旦开始收数据，改成 120s **空闲**超时（有进度就续命）。
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;
const DOWNLOAD_ATTEMPT_TIMEOUT_MS = 15_000;
const DOWNLOAD_IDLE_TIMEOUT_MS = 120_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

/**
 * 用**一个**已校验的地址发起一次尝试，保留原始 Host/SNI（禁止重新解析 DNS）。
 * 返回 `{ok:true,result}` 或 `{ok:false,error,retryable}`；retryable 只标记网络层失败
 * （连接失败/超时/正文中断），大小与图片签名等策略性拒绝不重试。
 *
 * `options.idleTimeoutMs`：流式落盘时，收到第一块数据后把定时器改成空闲超时
 * （每来一块续一次）。NF-8：慢链路不能再用「首字节预算」当整次下载的上限。
 */
function attemptOnce(url, address, limit, binary, budgetMs, sink = null, options = {}) {
  const idleTimeoutMs = Math.max(0, Number(options.idleTimeoutMs) || 0);
  return new Promise((resolve) => {
    let settled = false;
    let req;
    let response;
    const settle = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const fail = (error, retryable) => settle({ ok: false, error, retryable: retryable === true });
    const done = (result) => settle({ ok: true, result });
    let timer;
    const armTimer = (ms) => {
      if (settled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req?.destroy(error);
        response?.destroy();
      }, ms);
    };
    armTimer(budgetMs);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    try {
      req = mod.request({
        hostname: address,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          host: url.host,
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36',
          accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: budgetMs,
      }, (res) => {
        response = res;
        res.on('error', (error) => fail(error, true));
        res.on('aborted', () => fail(new Error('响应体读取中断'), true));
        res.on('close', () => {
          if (!res.complete) fail(new Error('响应体读取中断'), true);
        });
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          done({ statusCode, redirect: String(res.headers.location || '') });
          // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
          res.destroy();
          return;
        }
        const chunks = [];
        const decoder = binary ? null : new StringDecoder('utf8');
        let size = 0;
        // S6：流式落盘（语音包等大文件）——边下边写，超限立即中止，不把整包读进内存。
        if (sink) {
          // NF-8：把 content-length 交给调用方算进度（没有就是 0 = 未知总量）。
          try { sink.onStart?.({ contentLength: Number(res.headers['content-length']) || 0 }); } catch {}
          res.on('data', (chunk) => {
            if (settled) return;
            size += chunk.length;
            if (size > limit) {
              fail(new Error(`下载超过大小限制（${limit} 字节）`), false);
              res.destroy();
              return;
            }
            try { sink.write(chunk); } catch (error) { fail(error, false); res.destroy(); return; }
            // 有进度就续命：空闲超时而不是整次预算。
            if (idleTimeoutMs > 0) armTimer(idleTimeoutMs);
          });
          res.on('end', () => { if (!settled) done({ statusCode, bytes: size }); });
          return;
        }
        const appendText = (text) => {
          const points = Array.from(text);
          const remaining = limit - size;
          chunks.push(points.slice(0, remaining).join(''));
          size += Math.min(points.length, remaining);
          if (size >= limit) {
            done({ statusCode, body: chunks.join(''), truncated: true });
            res.destroy();
          }
        };
        res.on('data', (chunk) => {
          if (settled) return;
          if (!binary) { appendText(decoder.write(chunk)); return; }
          size += chunk.length;
          if (size > limit) {
            fail(new Error(`图片超过大小限制（${limit} 字节）`), false);
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (binary) done({ statusCode, buffer: Buffer.concat(chunks) });
          else {
            appendText(decoder.end());
            done({ statusCode, body: chunks.join(''), truncated: false });
          }
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        fail(error, true);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => fail(error, true));
      req.end();
    } catch (error) {
      fail(error, true);
      req?.destroy();
    }
  });
}

/**
 * 依次尝试已校验的地址（IPv4 优先，见 orderAddresses）。
 *
 * 单地址时沿用原来的「整个总预算」，多地址时才启用单次尝试预算与失败切换：
 * 这样「只有一个地址、对方慢慢滴流」仍然会等满总时限（由总 deadline 兜底），
 * 而「第一个地址是坏的 IPv6」不会再白等 20 秒。
 * 所有地址都失败时抛最后一个错误（保留原始错误文案，便于日志排查）。
 *
 * `sinkFactory` 每次尝试都会调用一次：**每次 attempt 必须拿到独立的落盘目标**。
 * 之前把同一个 fd 传给所有 attempt，跨地址重试会把两次响应的字节拼进同一个文件
 * （NF-1：文件损坏 + maxBytes 被绕过）。这里由调用方决定每次尝试写到哪里，
 * 本函数只负责「每 attempt 一次 sink + 非重试错误立即抛出」。
 */
async function runAddressAttempts(url, addresses, limit, binary, attempt, {
  timeoutMs = REQUEST_TIMEOUT_MS,
  attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
  maxAttempts = MAX_ADDRESS_ATTEMPTS,
  // 文本/图片的旧语义：只有一个地址时等满总预算（对方慢慢滴流也等）。
  // 流式下载由调用方关掉它，改用 attemptTimeoutMs 做「首字节」预算。
  singleAddressUsesTotal = true,
  sinkFactory = null,
} = {}) {
  const list = (Array.isArray(addresses) ? addresses : [addresses]).filter(Boolean);
  if (!list.length) throw new Error(`没有可用地址：${url.hostname}`);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  const attempts = Math.min(list.length, maxAttempts);
  for (let i = 0; i < attempts; i += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) break;
    const budget = list.length === 1 && singleAddressUsesTotal
      ? timeoutMs
      : Math.min(attemptTimeoutMs, remaining);
    const sink = sinkFactory ? sinkFactory(i) : null;
    let outcome;
    try {
      outcome = await attempt(list[i], budget, sink);
    } finally {
      try { sink?.close?.(); } catch {}
    }
    if (outcome.ok) return { result: outcome.result, sink };
    lastError = outcome.error;
    if (!outcome.retryable) throw outcome.error;
    if (i < attempts - 1) {
      // 换地址重试：只换连接目标，Host/SNI/路径全部不变（同一个站点）。
      continue;
    }
  }
  if (lastError && attempts > 1) {
    lastError.message = `${lastError.message}（已尝试 ${attempts} 个地址）`;
  }
  throw lastError ?? new Error(`请求失败：${url.hostname}`);
}

/** 文本/图片下载：不落盘，沿用 requestOnce 的对外行为。 */
async function requestOnce(url, addresses, limit, binary = false) {
  const { result } = await runAddressAttempts(
    url,
    addresses,
    limit,
    binary,
    (address, budget, sink) => attemptOnce(url, address, limit, binary, budget, sink),
  );
  return result;
}

/**
 * S6/NF-1/NF-8：把远端文件**流式**下载到本地（地址必须已由调用方校验）。
 *
 * 与 safeFetch 相同的 SSRF 前提（调用方负责）：仅 http(s)、禁止内网/环回、DNS 固定。
 * 这里额外保证：
 * - **每次地址尝试开一个新的临时文件**，跨 attempt 重试不会拼接字节；
 * - 超过 maxBytes 立即中止；成功前核对「实际文件大小 == 本次 attempt 报告的字节数」；
 * - 只有 2xx 且字节核对通过才 rename 到目标路径；任何失败都清掉本次全部 `.part-*`，
 *   目标文件保持原样（不会留下半个文件）；
 * - 超时策略独立于文本/图片：首字节 15s 快速换地址，开始收数据后按 120s 空闲超时续命，
 *   总时长 30 分钟兜底；`onProgress({bytes,total})` 每次写入回调。
 *
 * 重定向不在这里跟随：返回 `{statusCode, redirect}`，由 safeFetchToFile 逐跳重新校验。
 * @returns {Promise<{statusCode:number, bytes:number, redirect?:string}>}
 */
export async function downloadToFile({
  url,
  addresses,
  filePath,
  maxBytes,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  attemptTimeoutMs = DOWNLOAD_ATTEMPT_TIMEOUT_MS,
  idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
  onProgress = null,
} = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const target = (url instanceof URL) ? url : new URL(String(url ?? ''));
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || DOWNLOAD_TIMEOUT_MS);
  fs.mkdirSync(pathDirname(filePath), { recursive: true });
  const parts = [];
  const sinkFactory = () => {
    // 同一进程内并发下载同一目标也不会互相覆盖：带上时间戳 + 序号。
    const path = `${filePath}.part-${process.pid}-${Date.now().toString(36)}-${parts.length}`;
    const fd = fs.openSync(path, 'w');
    const entry = { path, fd, bytes: 0, total: 0 };
    parts.push(entry);
    return {
      path,
      onStart({ contentLength } = {}) {
        entry.total = Number(contentLength) > 0 ? Number(contentLength) : 0;
        try { onProgress?.({ bytes: 0, total: entry.total }); } catch {}
      },
      write(chunk) {
        // 总时限兜底：只要这次下载超过 timeoutMs，无论有没有进度都停。
        if (Date.now() > deadline) throw new Error('下载超时（超过总时长上限）');
        fs.writeSync(fd, chunk);
        entry.bytes += chunk.length;
        try { onProgress?.({ bytes: entry.bytes, total: entry.total }); } catch {}
      },
      close() {
        try { fs.closeSync(fd); } catch {}
      },
    };
  };
  const cleanup = () => {
    for (const part of parts) {
      try { fs.rmSync(part.path, { force: true }); } catch {}
    }
  };
  try {
    const { result, sink } = await runAddressAttempts(
      target,
      addresses,
      maxBytes,
      true,
      (address, budget, attemptSink) => attemptOnce(target, address, maxBytes, true, budget, attemptSink, { idleTimeoutMs }),
      { timeoutMs, attemptTimeoutMs, singleAddressUsesTotal: false, sinkFactory },
    );
    if (REDIRECT_STATUSES.has(result.statusCode)) {
      cleanup();
      return { statusCode: result.statusCode, redirect: String(result.redirect || ''), bytes: 0 };
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      cleanup();
      throw new Error(`下载失败：HTTP ${result.statusCode}`);
    }
    const written = Number(result.bytes) || 0;
    if (!written) {
      cleanup();
      throw new Error('下载内容为空');
    }
    if (written > maxBytes) {
      cleanup();
      throw new Error(`下载超过大小限制（${maxBytes} 字节）`);
    }
    let size = -1;
    try { size = fs.statSync(sink.path).size; } catch {}
    if (size !== written) {
      cleanup();
      throw new Error(`下载字节数不一致（写入 ${size}，报告 ${written}），已拒绝落盘`);
    }
    fs.renameSync(sink.path, filePath);
    cleanup();
    return { statusCode: result.statusCode, bytes: written };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/**
 * S6：把远端文件安全地**流式**下载到本地（语音包/大文件）。
 * 与 safeFetch 相同的 SSRF 防护：仅 http(s)、禁止内网/环回、DNS 固定、逐跳校验重定向；
 * 每次重定向与每次地址尝试都使用独立临时文件（NF-1），成功后才 rename 到目标路径。
 * 超时/进度参数见 downloadToFile（NF-8）。
 */
export async function safeFetchToFile(urlString, filePath, {
  maxBytes,
  timeoutMs = DOWNLOAD_TIMEOUT_MS,
  attemptTimeoutMs = DOWNLOAD_ATTEMPT_TIMEOUT_MS,
  idleTimeoutMs = DOWNLOAD_IDLE_TIMEOUT_MS,
  onProgress = null,
} = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const MAX_REDIRECTS = 5;
  // 总时限要跨重定向累计：否则每一跳都能重新拿满 30 分钟。
  const deadline = Date.now() + Math.max(1, Number(timeoutMs) || DOWNLOAD_TIMEOUT_MS);
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('下载超时（超过总时长上限）');
    const result = await downloadToFile({
      url,
      addresses,
      filePath,
      maxBytes,
      timeoutMs: remaining,
      attemptTimeoutMs,
      idleTimeoutMs,
      onProgress,
    });
    if (!REDIRECT_STATUSES.has(result.statusCode)) {
      return { url: url.toString(), statusCode: result.statusCode, bytes: result.bytes };
    }
    if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
    ({ url, addresses } = await validateFetchUrl(new URL(result.redirect, url).toString()));
  }
  throw new Error('重定向次数过多，已停止');
}

function pathDirname(file) {
  const index = Math.max(String(file).lastIndexOf('/'), String(file).lastIndexOf('\\'));
  return index > 0 ? String(file).slice(0, index) : '.';
}

export async function safeFetch(urlString, maxChars = 50000) {
  validateLimit(maxChars, 'maxChars');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxChars);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      continue;
    }
    const body = result.body || '';
    return {
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: result.truncated,
      body,
    };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

/** 抓取图片字节并返回 Buffer（带 SSRF 防护，且校验确实为图片）。 */
export async function safeFetchBuffer(urlString, maxBytes = 8 * 1024 * 1024) {
  validateLimit(maxBytes, 'maxBytes');
  const MAX_REDIRECTS = 5;
  let { url, addresses } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const result = await requestOnce(url, addresses, maxBytes, true);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      ({ url, addresses } = await validateFetchUrl(next));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`图片抓取失败：HTTP ${result.statusCode}`);
    }
    if (!looksLikeImageBuffer(result.buffer)) {
      throw new Error(`抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}
