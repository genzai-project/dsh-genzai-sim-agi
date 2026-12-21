/**
 * @file src/mobile/policy.js
 * @role P56-R3 手机网关策略纯逻辑：私网对端、限流/锁定、HTTP 体量/方法/Origin、
 *       写动作白名单与确认串、端口/窗口/保留天数归一。
 * @exports PRIVATE_PEER, TAILNET, GATEWAY_MODE_LABELS, BODY_LIMIT, IMAGE_MAX_BYTES_DEFAULT,
 *          IMAGE_MAX_BYTES_HARD, UPLOAD_OVERHEAD_BYTES, createRateLimiter, createLockout,
 *          checkPrivatePeer, isPrivatePeer, isTailnetPeer, remoteModeEnabled, gatewayModeOf,
 *          parsePeerAddress, checkMethod, checkOrigin, isSameOrigin,
 *          checkBodySize, checkContentType, checkRequest, MOBILE_ACTIONS, SUBSYSTEM_IDS,
 *          STRONG_CONFIRM, requiredConfirmFor, describeAction, checkAction,
 *          normalizePort, normalizePairingWindowSec, normalizeRetentionDays,
 *          normalizeImageMaxBytes, normalizeMessagePerMin, normalizeDeviceLimit,
 *          normalizeReplyWindowMs
 * @depends ./protocol.js（只复用 errorOf / 错误码表）
 * @note 纯函数/纯状态，不读盘、不联网、不读时钟（now 可注入）；失败一律 fail-closed，
 *       不带路径/密钥/异常原文。R4 网关只调用这里，不自己再写一套判断。
 * @ai 改这里前：① 任何“公网/未知地址”都必须拒绝；② 限流与锁定都按 key 隔离，
 *     不要把 IP 写进错误文案；③ 动作白名单只加协议 §3.6 允许的五个，强确认串不得改名。
 */

import { errorOf } from './protocol.js';

/** 只接受这些对端；`allowPublicPeer` 当前版本固定 false，不提供配置开关。 */
export const PRIVATE_PEER = Object.freeze({
  ipv4: Object.freeze(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '127.0.0.0/8']),
  ipv6: Object.freeze(['::1', 'fe80::/10', 'fc00::/7']),
  allowPublicPeer: false,
});

/**
 * P57-R4 出门连接：Tailscale 的地址段（WireGuard 虚拟网卡）。
 * 只在 `mobile.remote.enabled===true && remote.allowTailnet!==false` 时放行；
 * `100.64.0.0/10` 同时也是运营商 CGNAT 段，所以默认不开、开时才认、关掉即回私网。
 * IPv6 ULA `fd7a:115c:a1e0::/48` 是 Tailscale 固定网段。
 */
export const TAILNET = Object.freeze({
  ipv4: Object.freeze(['100.64.0.0/10']),
  ipv6: Object.freeze(['fd7a:115c:a1e0::/48']),
});

/** 网关模式的中文标签（只给展示用；逻辑判断走 gatewayModeOf）。 */
export const GATEWAY_MODE_LABELS = Object.freeze({ off: '未开', home: '在家', remote: '出门' });

/**
 * 远程模式是否打开：`remote.enabled===true` 且 `allowTailnet` 没被明确关掉。
 * `allowPublicPeer` 永远固定 false，这里不接受任何公网开关。
 */
export function remoteModeEnabled(remote) {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) return false;
  return remote.enabled === true && remote.allowTailnet !== false;
}

/**
 * 网关状态模式：
 * - `off`：`mobile.enabled!==true`（没开）；
 * - `remote`：开了远程模式（认 Tailscale 地址段）；
 * - `home`：开了网关但没开远程模式（只私网）。
 * @param {{enabled?:boolean, remote?:object}} config
 * @returns {'off'|'home'|'remote'}
 */
export function gatewayModeOf(config) {
  const value = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  if (value.enabled !== true) return 'off';
  return remoteModeEnabled(value.remote) ? 'remote' : 'home';
}

/**
 * P57-R12：图片上限。明文默认 **20MB**，硬顶 **24MB**（主人原话「图大就发不了」）。
 * 密文上传体量 = 明文硬顶 + 64KB 余量（XChaCha20-Poly1305 tag 16B + 头/边界抖动）。
 */
export const IMAGE_MAX_BYTES_DEFAULT = 20 * 1024 * 1024;
export const IMAGE_MAX_BYTES_HARD = 24 * 1024 * 1024;
export const UPLOAD_OVERHEAD_BYTES = 64 * 1024;

/** 请求体上限：JSON 1MB / 原始密文上传 24MB+64KB（protocol.md §9）。 */
export const BODY_LIMIT = Object.freeze({
  json: 1024 * 1024,
  upload: IMAGE_MAX_BYTES_HARD + UPLOAD_OVERHEAD_BYTES,
});

/** 五子系统 id（与 src/subsystems 白名单同一组；多了/少了都算状态冲突）。 */
export const SUBSYSTEM_IDS = Object.freeze(['main', 'qq', 'bili', 'work', 'paint']);

/** 强确认串（协议 §3.6；手机端弹层用同一个字符串，服务端逐字比较）。 */
export const STRONG_CONFIRM = Object.freeze({
  STOP_MAIN: 'STOP_MAIN',
  STOP_BRIDGE: 'STOP_BRIDGE',
  RESTART_BRIDGE: 'RESTART_BRIDGE',
});

/**
 * 第一代允许的手机端写动作。
 * confirm: none = 不用确认；soft = 手机端普通弹层（confirm 传 true 或 "CONFIRM"）；
 *          strong = 必须带对应强确认串。
 * strongWhen: 仅 subsystems.apply 使用；把主循环从“开”切到“关”时升级为强确认。
 */
export const MOBILE_ACTIONS = Object.freeze({
  'subsystems.apply': Object.freeze({ confirm: 'soft', strongWhen: 'main-off', strongConfirm: STRONG_CONFIRM.STOP_MAIN }),
  'bridge.start': Object.freeze({ confirm: 'none' }),
  'bridge.stop': Object.freeze({ confirm: 'strong', strongConfirm: STRONG_CONFIRM.STOP_BRIDGE }),
  'bridge.restart': Object.freeze({ confirm: 'strong', strongConfirm: STRONG_CONFIRM.RESTART_BRIDGE }),
  'gateway.disable': Object.freeze({ confirm: 'soft', confirmToken: 'CONFIRM' }),
});

const WRITE_ACTIONS = new Set(Object.keys(MOBILE_ACTIONS));

const DEFAULT_PORT = 3199;
const DEFAULT_PAIRING_WINDOW_SEC = 300;
const DEFAULT_MESSAGE_PER_MIN = 30;
const DEFAULT_IMAGE_MAX_BYTES = IMAGE_MAX_BYTES_DEFAULT;
const DEFAULT_REPLY_WINDOW_MS = 3000;
const DEFAULT_RETENTION = Object.freeze({ uploads: 30, outbox: 7, audit: 90 });

function fail(code, error, hint, extra = {}) {
  return { ...errorOf(code, { error, hint }), ...extra };
}

function nowMs(now) {
  const value = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(value) && value >= 0 ? value : Date.now();
}

// ── IP 解析（不依赖 node:net；IPv4 + IPv6，含 IPv4-mapped / zone id / 端口）────────

/** 解析点分 IPv4；非法返回 null。 */
export function parseIPv4(text) {
  const parts = String(text ?? '').split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    out.push(value);
  }
  return out;
}

/**
 * 解析 IPv6 为 8 个 16 位分组；支持 `::` 压缩、IPv4 嵌入、zone id。
 * 非法返回 null。
 */
export function parseIPv6(text) {
  let value = String(text ?? '').trim().toLowerCase();
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (!value) return null;
  if (value === '::') return new Array(8).fill(0);
  const double = value.indexOf('::');
  if (double >= 0 && value.indexOf('::', double + 2) >= 0) return null;
  const head = double >= 0 ? value.slice(0, double) : value;
  const tail = double >= 0 ? value.slice(double + 2) : null;
  const parsePart = (part) => {
    if (part === '') return [];
    const tokens = part.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIPv4(token);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      out.push(parseInt(token, 16));
    }
    return out;
  };
  const left = parsePart(head);
  if (!left) return null;
  if (tail === null) return left.length === 8 ? left : null;
  const right = parsePart(tail);
  if (!right) return null;
  if (left.length + right.length > 8) return null;
  return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
}

function isPrivateIPv4Bytes(bytes) {
  const [a, b] = bytes;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 127) return true;
  return false;
}

function isPrivateIPv6Groups(groups) {
  if (!Array.isArray(groups) || groups.length !== 8) return false;
  // Tailscale ULA（fd7a:115c:a1e0::/48）落在 fc00::/7 里，但它必须由 remote 开关单独控制，
  // 不能当普通 IPv6 私网直接放行。
  if (isTailnetIPv6Groups(groups)) return false;
  // ::（未指定）不是可用对端
  if (groups.every((part) => part === 0)) return false;
  // ::1
  if (groups.slice(0, 7).every((part) => part === 0) && groups[7] === 1) return true;
  // ::ffff:a.b.c.d → 按 IPv4 判断（局域网里 socket 常给这种）
  if (groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff) {
    return isPrivateIPv4Bytes([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }
  // fe80::/10、fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true;
  return false;
}

/** Tailscale IPv4 `100.64.0.0/10`：首字节 100，次字节 64–127。 */
function isTailnetIPv4Bytes(bytes) {
  const [a, b] = bytes;
  return a === 100 && b >= 64 && b <= 127;
}

/** Tailscale IPv6 ULA `fd7a:115c:a1e0::/48`；也认 `::ffff:100.x` 的映射形式。 */
function isTailnetIPv6Groups(groups) {
  if (!Array.isArray(groups) || groups.length !== 8) return false;
  if (groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff) {
    return isTailnetIPv4Bytes([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }
  return groups[0] === 0xfd7a && groups[1] === 0x115c && groups[2] === 0xa1e0;
}

/**
 * 解析对端地址（socket.remoteAddress / 测试字符串）。
 * @param {string} raw `192.168.1.2`、`192.168.1.2:5555`、`::1`、`[::1]:443`、`fe80::1%12`
 * @returns {{ok:true,family:'ipv4'|'ipv6',address:string,private:boolean}|null}
 */
export function parsePeerAddress(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return null;
  let port = '';
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0) return null;
    const rest = text.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    port = rest.replace(/^:/, '');
    text = text.slice(1, end);
  } else {
    const firstColon = text.indexOf(':');
    if (firstColon >= 0) {
      const before = text.slice(0, firstColon);
      if (parseIPv4(before)) {
        port = text.slice(firstColon + 1);
        if (port && !/^\d{1,5}$/.test(port)) return null;
        text = before;
      }
    }
  }
  if (port && Number(port) > 65535) return null;
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  const v4 = parseIPv4(text);
  if (v4) {
    return {
      ok: true,
      family: 'ipv4',
      address: v4.join('.'),
      private: isPrivateIPv4Bytes(v4),
      tailnet: isTailnetIPv4Bytes(v4),
    };
  }
  const v6 = parseIPv6(text);
  if (v6) {
    return {
      ok: true,
      family: 'ipv6',
      address: text.toLowerCase(),
      private: isPrivateIPv6Groups(v6),
      tailnet: isTailnetIPv6Groups(v6),
    };
  }
  return null;
}

/** 只接受 RFC1918 / 链路本地 / 回环 / IPv6 私网；解析不了也拒绝（fail-closed）。 */
export function isPrivatePeer(address) {
  const parsed = parsePeerAddress(address);
  return Boolean(parsed?.ok && parsed.private);
}

/** 是否是 Tailscale 地址段（不判断配置开关；放不放行看 checkPrivatePeer）。 */
export function isTailnetPeer(address) {
  const parsed = parsePeerAddress(address);
  return Boolean(parsed?.ok && parsed.tailnet);
}

/**
 * 带错误码的对端检查（R4 直接用）。`remote` 只接受 `mobile.remote` 这一块：
 * - 私网/链路本地/回环：永远放行（`mode:'lan'`）；
 * - Tailscale 段：仅 `remote.enabled===true && remote.allowTailnet!==false` 放行（`mode:'tailnet'`）；
 * - 其余（含公网 IPv4/IPv6、IPv4-mapped 公网）：拒绝，`allowPublicPeer` 固定 false。
 * @param {string} address
 * @param {{remote?:{enabled?:boolean, allowTailnet?:boolean}}} [options]
 */
export function checkPrivatePeer(address, { remote = null } = {}) {
  const parsed = parsePeerAddress(address);
  if (!parsed) {
    return fail('MOBILE_NOT_PRIVATE_PEER', '无法识别对端地址', '只能在家里 Wi-Fi 或已开启的出门连接使用');
  }
  if (parsed.tailnet) {
    if (remoteModeEnabled(remote)) {
      return { ok: true, family: parsed.family, address: parsed.address, mode: 'tailnet' };
    }
    return fail(
      'MOBILE_NOT_PRIVATE_PEER',
      '出门连接没开，只接受局域网/本机对端',
      '在电脑端打开「出门连接」，或换回家里 Wi-Fi',
    );
  }
  if (parsed.private) {
    return { ok: true, family: parsed.family, address: parsed.address, mode: 'lan' };
  }
  return fail('MOBILE_NOT_PRIVATE_PEER', '只接受局域网/本机对端', '换回主网络，别用访客网络');
}

// ── 滑动窗口限流 / 连续失败锁定（now 可注入）─────────────────────────────────

/**
 * 每 key 的滑动窗口限流。
 * `check` 只判断；`hit` 判断通过才记一次。被限时带 `retryAfterMs`。
 */
export function createRateLimiter({ max = 60, windowMs = 60_000, now = Date.now, maxKeys = 4096 } = {}) {
  const limit = Math.max(1, Math.trunc(Number(max)) || 60);
  const span = Math.max(1, Number(windowMs) || 60_000);
  const keyLimit = Math.max(16, Math.trunc(Number(maxKeys)) || 4096);
  const buckets = new Map();

  function prune(key, at) {
    const list = buckets.get(key);
    if (!list) return null;
    while (list.length && list[0] <= at - span) list.shift();
    if (!list.length) {
      buckets.delete(key);
      return null;
    }
    return list;
  }

  function rememberKey(key) {
    // 简单 LRU：命中时把 key 移到 Map 末尾，超量时淘汰最旧 key。
    const list = buckets.get(key) ?? [];
    if (buckets.has(key)) buckets.delete(key);
    buckets.set(key, list);
    while (buckets.size > keyLimit) buckets.delete(buckets.keys().next().value);
  }

  function check(key, at = nowMs(now)) {
    const name = String(key ?? '').trim();
    if (!name) return fail('MOBILE_RATE_LIMITED', '请求缺少标识', '重新打开手机端页面');
    const list = prune(name, at);
    if (list && list.length >= limit) {
      const wait = Math.max(1, Math.ceil(list[0] + span - at));
      return fail('MOBILE_RATE_LIMITED', '请求太频繁', '等一会儿再试', { retryAfterMs: wait });
    }
    return { ok: true, remaining: limit - (list?.length ?? 0) };
  }

  function hit(key, at = nowMs(now)) {
    const name = String(key ?? '').trim();
    const result = check(name, at);
    if (!result.ok || !name) return result;
    rememberKey(name);
    buckets.get(name).push(at);
    return { ok: true, remaining: Math.max(0, limit - buckets.get(name).length) };
  }

  function reset(key) {
    if (key === undefined) buckets.clear();
    else buckets.delete(String(key ?? '').trim());
  }

  return { check, hit, reset, size: () => buckets.size, limit, windowMs: span };
}

/**
 * 同设备连续失败锁定：默认 5 次锁 10 分钟（protocol.md §4.4）。
 * 成功一次即清零；锁到期后失败计数归零。
 */
export function createLockout({ maxFailures = 5, lockMs = 600_000, now = Date.now, maxKeys = 2048 } = {}) {
  const limit = Math.max(1, Math.trunc(Number(maxFailures)) || 5);
  const span = Math.max(1_000, Number(lockMs) || 600_000);
  const keyLimit = Math.max(16, Math.trunc(Number(maxKeys)) || 2048);
  const entries = new Map();

  function getEntry(key, at) {
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.lockedUntil > at) return entry;
    if (entry.lockedUntil > 0) {
      entries.delete(key);
      return null;
    }
    return entry;
  }

  function check(key, at = nowMs(now)) {
    const name = String(key ?? '').trim();
    if (!name) return { ok: true, failures: 0, lockedUntil: 0 };
    const entry = getEntry(name, at);
    if (entry && entry.lockedUntil > at) {
      return fail('MOBILE_LOCKED', '失败太多次，暂时锁住', '等 10 分钟再试', {
        retryAfterMs: Math.max(1, Math.ceil(entry.lockedUntil - at)),
        lockedUntil: entry.lockedUntil,
      });
    }
    return { ok: true, failures: entry?.failures ?? 0, lockedUntil: 0 };
  }

  function recordFailure(key, at = nowMs(now)) {
    const name = String(key ?? '').trim();
    if (!name) return { ok: true, failures: 0, locked: false };
    const entry = getEntry(name, at) ?? { failures: 0, lockedUntil: 0 };
    entry.failures += 1;
    if (entry.failures >= limit) {
      entry.lockedUntil = at + span;
    }
    if (entries.has(name)) entries.delete(name);
    entries.set(name, entry);
    while (entries.size > keyLimit) entries.delete(entries.keys().next().value);
    return {
      ok: true,
      failures: entry.failures,
      locked: entry.lockedUntil > at,
      lockedUntil: entry.lockedUntil,
    };
  }

  function recordSuccess(key) {
    entries.delete(String(key ?? '').trim());
  }

  function reset(key) {
    if (key === undefined) entries.clear();
    else entries.delete(String(key ?? '').trim());
  }

  return { check, recordFailure, recordSuccess, reset, size: () => entries.size, maxFailures: limit, lockMs: span };
}

// ── HTTP 纯检查：方法 / Origin / 体量 / Content-Type ─────────────────────────

/** 方法白名单；OPTIONS 直接拒绝（403，不返回 CORS 头）。 */
export function checkMethod(method) {
  const value = String(method ?? '').trim().toUpperCase();
  if (value === 'OPTIONS') {
    return fail('MOBILE_METHOD', '不处理跨域预检请求', '从手机端页面直接打开', { status: 403 });
  }
  if (value === 'GET' || value === 'HEAD' || value === 'POST') return { ok: true, method: value };
  return fail('MOBILE_METHOD', '方法不支持', '');
}

function splitHostPort(raw, scheme) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const defaultPort = scheme === 'https' ? 443 : 80;
  const bracket = text.startsWith('[') ? text.slice(0, text.indexOf(']') + 1) : '';
  if (bracket) {
    const rest = text.slice(bracket.length);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: bracket.toLowerCase(), port };
  }
  const match = /^(.*?)(?::(\d{1,5}))?$/.exec(text);
  if (!match) return null;
  const port = match[2] ? Number(match[2]) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: String(match[1]).toLowerCase(), port };
}

/** Origin 是否与请求的 Host 同源；Origin 缺省时由调用方决定是否放行。 */
export function isSameOrigin(origin, { host = '', scheme = 'http' } = {}) {
  const raw = String(origin ?? '').trim();
  if (!raw || raw.toLowerCase() === 'null') return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const schemeName = parsed.protocol.slice(0, -1);
  const expected = splitHostPort(host, schemeName);
  if (!expected) return false;
  const originHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const expectedHost = expected.host.replace(/^\[|\]$/g, '');
  if (originHost !== expectedHost) return false;
  const originPort = parsed.port ? Number(parsed.port) : (schemeName === 'https' ? 443 : 80);
  return originPort === expected.port;
}

/**
 * 写请求的同源检查：浏览器带 Origin 就必须同源；不带 Origin 的非浏览器客户端放行，
 * 但仍要过信封/签名（protocol.md §9）。
 */
export function checkOrigin({ origin, host = '', scheme = 'http' } = {}) {
  const raw = String(origin ?? '').trim();
  if (!raw) return { ok: true, originPresent: false };
  if (isSameOrigin(raw, { host, scheme })) return { ok: true, originPresent: true };
  return fail('MOBILE_ORIGIN', '跨站请求被拒绝', '从手机端页面重新打开');
}

/** 体量检查（Content-Length 或实际读到的字节数）。 */
export function checkBodySize({ bytes, kind = 'json' } = {}) {
  const size = Number(bytes);
  if (!Number.isFinite(size) || size < 0) {
    return fail('MOBILE_ENVELOPE_MALFORMED', '请求体长度不对', '重试一次');
  }
  const limit = kind === 'upload' ? BODY_LIMIT.upload : BODY_LIMIT.json;
  if (size > limit) {
    return fail('MOBILE_BODY_TOO_LARGE', '内容太大', kind === 'upload' ? '换一张小一点的图片' : '压缩一下再试');
  }
  return { ok: true, bytes: size, limit };
}

/** Content-Type 白名单：JSON API / 原始密文上传。 */
export function checkContentType({ contentType, kind = 'json' } = {}) {
  const value = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (kind === 'upload') {
    if (value === 'application/octet-stream') return { ok: true };
    return fail('MOBILE_UPLOAD_TYPE', '上传格式不对', '只接受 application/octet-stream');
  }
  if (value === 'application/json') return { ok: true };
  return fail('MOBILE_ENVELOPE_MALFORMED', '请求格式不对', '从手机端页面重试', { status: 415 });
}

/** 组合检查（R4 按这个顺序：方法 → Origin → 体量 → 类型）。 */
export function checkRequest({ method, origin, host = '', scheme = 'http', contentType, bytes, kind = 'json' } = {}) {
  const m = checkMethod(method);
  if (!m.ok) return m;
  const o = checkOrigin({ origin, host, scheme });
  if (!o.ok) return o;
  const b = checkBodySize({ bytes, kind });
  if (!b.ok) return b;
  if (contentType !== undefined) {
    const c = checkContentType({ contentType, kind });
    if (!c.ok) return c;
  }
  return { ok: true, method: m.method, originPresent: o.originPresent, bytes: b.bytes };
}

// ── 写动作白名单 / 确认串 ──────────────────────────────────────────────────

function validateSwitches(switches) {
  if (!switches || typeof switches !== 'object' || Array.isArray(switches)) {
    return fail('MOBILE_STATE_CONFLICT', '缺少子系统开关', '刷新状态再试');
  }
  const entries = Object.entries(switches);
  if (!entries.length) return fail('MOBILE_STATE_CONFLICT', '没有要改的开关', '至少选一个子系统');
  for (const [id, value] of entries) {
    if (!SUBSYSTEM_IDS.includes(id)) {
      return fail('MOBILE_ACTION_UNKNOWN', `不认识的子系统：${id}`, '刷新状态再试');
    }
    if (typeof value !== 'boolean') {
      return fail('MOBILE_STATE_CONFLICT', `开关值必须是布尔：${id}`, '刷新状态再试');
    }
  }
  return { ok: true };
}

/** 这次 apply 会不会把主循环从开切到关（= 强确认 STOP_MAIN）。 */
export function willTurnOffMain(switches, current = {}) {
  if (!switches || typeof switches !== 'object') return false;
  if (switches.main !== false) return false;
  return current.mainEnabled !== false;
}

/**
 * 动作需要哪种确认：'none' | 'soft' | 'strong'。
 * 未知动作返回 null。
 */
export function requiredConfirmFor(action, { switches, current = {} } = {}) {
  const meta = MOBILE_ACTIONS[String(action ?? '')];
  if (!meta) return null;
  if (meta.confirm === 'strong') return 'strong';
  if (meta.strongWhen === 'main-off' && willTurnOffMain(switches, current)) return 'strong';
  return meta.confirm;
}

/** 动作元数据（不含任何秘密）；未知动作给 MOBILE_ACTION_UNKNOWN。 */
export function describeAction(action) {
  const id = String(action ?? '').trim();
  const meta = MOBILE_ACTIONS[id];
  if (!meta) return fail('MOBILE_ACTION_UNKNOWN', '不认识的操作', '');
  return {
    ok: true,
    action: {
      id,
      confirm: meta.confirm,
      strongWhen: meta.strongWhen ?? '',
      strongConfirm: meta.strongConfirm ?? '',
      write: WRITE_ACTIONS.has(id),
    },
  };
}

function confirmAccepted(level, meta, confirm) {
  if (level === 'none') return { ok: true };
  if (level === 'soft') {
    // P56-R11：soft 必须**显式**确认。旧实现用 `confirm === meta.confirmToken`，没有 confirmToken
    // 的动作（subsystems.apply）在 confirm 缺省（undefined）时会误判为通过——调用方漏检就成缺口。
    if (confirm === true || confirm === 'CONFIRM') return { ok: true };
    if (meta.confirmToken && confirm === meta.confirmToken) return { ok: true };
    return fail('MOBILE_CONFIRM_REQUIRED', '这个操作要再确认一次', '在手机上点二次确认');
  }
  if (confirm === meta.strongConfirm) return { ok: true };
  return fail('MOBILE_CONFIRM_REQUIRED', '这个操作要再确认一次', '在手机上点二次确认');
}

/**
 * R7 直接用：校验动作、状态前置与确认串。
 * current: { mainEnabled?:boolean, bridgeRunning?:boolean }
 */
export function checkAction({ action, switches, confirm, current = {} } = {}) {
  const described = describeAction(action);
  if (!described.ok) return described;
  const id = described.action.id;
  const meta = MOBILE_ACTIONS[id];
  let noop = false;
  let normalizedSwitches;
  if (id === 'subsystems.apply') {
    const checked = validateSwitches(switches);
    if (!checked.ok) return checked;
    normalizedSwitches = { ...switches };
  }
  if (id === 'bridge.stop' || id === 'bridge.restart') {
    if (current.bridgeRunning === false) {
      return fail('MOBILE_STATE_CONFLICT', 'QQ 桥接没在跑', '刷新状态再试');
    }
  }
  if (id === 'bridge.start' && current.bridgeRunning === true) {
    noop = true;
  }
  const level = requiredConfirmFor(id, { switches: normalizedSwitches, current });
  const confirmed = confirmAccepted(level, meta, confirm);
  if (!confirmed.ok) return confirmed;
  return {
    ok: true,
    action: id,
    confirm: level,
    write: true,
    noop,
    switches: normalizedSwitches,
  };
}

/** 动作是否写操作（限流用：写 10/分钟/设备）。 */
export function isWriteAction(action) {
  return WRITE_ACTIONS.has(String(action ?? ''));
}

// ── 配置归一（默认值由 lib/mobile-config.js 传入；这里只保证边界一致）─────────

export function normalizePort(value, fallback = DEFAULT_PORT) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const port = Math.round(n);
  return port >= 1024 && port <= 65535 ? port : fallback;
}

export function normalizePairingWindowSec(value, fallback = DEFAULT_PAIRING_WINDOW_SEC) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(3600, Math.max(60, Math.round(n)));
}

export function normalizeRetentionDays(kind, value, fallback) {
  const defaults = { uploads: DEFAULT_RETENTION.uploads, outbox: DEFAULT_RETENTION.outbox, audit: DEFAULT_RETENTION.audit };
  const key = ['uploads', 'outbox', 'audit'].includes(String(kind)) ? String(kind) : 'uploads';
  const base = Number.isFinite(Number(fallback)) ? Number(fallback) : defaults[key];
  const n = Number(value);
  if (!Number.isFinite(n)) return base;
  return Math.min(3650, Math.max(1, Math.round(n)));
}

/**
 * P57-R13：手机端回话静默窗（主人可能还没说完）。
 * 默认 3000ms，钳 1000–10000ms。QQ 不走这个窗口。
 */
export function normalizeReplyWindowMs(value, fallback = DEFAULT_REPLY_WINDOW_MS) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(10000, Math.max(1000, Math.round(n)));
}

export function normalizeImageMaxBytes(value, fallback = DEFAULT_IMAGE_MAX_BYTES) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(IMAGE_MAX_BYTES_HARD, Math.max(64 * 1024, Math.round(n)));
}

export function normalizeMessagePerMin(value, fallback = DEFAULT_MESSAGE_PER_MIN) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(600, Math.max(1, Math.round(n)));
}

export function normalizeDeviceLimit(value, fallback = 8) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(32, Math.max(1, Math.round(n)));
}
