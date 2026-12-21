/**
 * @file lib/mobile-config.js
 * @role P56-R3「手机端」配置：`mobile.*` 默认值 / 归一（钳制 + 白名单）/ 公开视图（不回 seed/secret）。
 * @exports DEFAULT_MOBILE, MOBILE_CONFIG_KEYS, normalizeRemoteConfig, normalizeMobileConfig,
 *          mergeMobileConfig, readMobileConfig, readMobileConfigFromDisk, saveMobileConfig, publicMobileConfig
 * @note 手机网关配置放在桥接/Q Q 配置根（旧布局 `config.json`，新布局 `bridge.json`）的
 *       `mobile` 块；默认**关闭**。这里不读秘密：服务端整定 seed 在 `<数据根>/mobile/server-keys.json`，
 *       配对 secret/pendingToken 只在进程内存。
 * @ai 改这里前：① 新增键必须同时进 config.example.json 与 scripts/test-config-keys.mjs 的
 *     ALLOWED_TEMPLATE_ONLY；② 公开视图只白名单字段，永远不要把 `seed/secret/token` 透出去；
 *     ③ `enabled` 默认 false，不能因为配置缺失自动打开网关。
 */

import fs from 'node:fs';
import path from 'node:path';
import { dataPaths, resolveDataHome } from '../../../src/data-home.js';
import {
  IMAGE_MAX_BYTES_DEFAULT,
  IMAGE_MAX_BYTES_HARD,
  normalizeDeviceLimit,
  normalizeImageMaxBytes,
  normalizeMessagePerMin,
  normalizePairingWindowSec,
  normalizePort,
  normalizeReplyWindowMs,
  normalizeRetentionDays,
} from '../../../src/mobile/policy.js';

const MAX_MOBILE_DEVICES = 8;
/** P57-R12：明文图片默认 20MB、硬顶 24MB。 */
const MAX_IMAGE_BYTES = IMAGE_MAX_BYTES_HARD;
const BIND_HOST = '0.0.0.0';

/** P57-R4 出门连接：默认关；`allowTailnet` 只在 `remote.enabled=true` 时生效。 */
const DEFAULT_REMOTE = Object.freeze({ enabled: false, allowTailnet: true });

/** 默认值（协议 §3.10；config.example.json 与 readDefaults().qq.mobile 必须是同一份）。 */
export const DEFAULT_MOBILE = Object.freeze({
  enabled: false,
  port: 3199,
  bindHost: BIND_HOST,
  pairingWindowSec: 300,
  maxDevices: MAX_MOBILE_DEVICES,
  messagePerMin: 30,
  imageMaxBytes: IMAGE_MAX_BYTES_DEFAULT,
  // P57-R13：手机端回话静默窗（毫秒）；1000–10000，QQ 不受影响。
  replyWindowMs: 3000,
  uploadRetentionDays: 30,
  outboxRetentionDays: 7,
  auditRetentionDays: 90,
  requireConfirmForDanger: true,
  // P65-R18-fix16：出门地址（可选）。配对二维码/链接优先用它；留空 = 局域网。
  // 只存 URL，不存 secret；建议填固定地址（Tailscale Funnel / 隧道 / 服务器 IP）。
  publicUrl: '',
  remote: DEFAULT_REMOTE,
});

/** 本模块认识的键；公开视图/合并只碰这些。 */
export const MOBILE_CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_MOBILE));

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function warning(code, message) {
  return { code, message };
}

/**
 * P65-R18-fix16：出门地址只认 http(s) URL；去掉 hash/query 和末尾 `/`，最长 200。
 * 不合法就回空串（配对退回局域网），并给一条 warning，不抛异常。
 */
function normalizePublicUrl(value) {
  const text = String(value ?? '').trim();
  if (!text) return { url: '', warning: null };
  if (text.length > 200) return { url: '', warning: warning('MOBILE_PUBLIC_URL', '出门地址太长，已忽略（最多 200 字）') };
  let parsed;
  try { parsed = new URL(text); } catch { parsed = null; }
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { url: '', warning: warning('MOBILE_PUBLIC_URL', '出门地址要以 http:// 或 https:// 开头，已忽略') };
  }
  parsed.hash = '';
  parsed.search = '';
  const url = parsed.toString().replace(/\/+$/, '');
  return { url, warning: null };
}

/**
 * 归一 `mobile.remote`：只认两个布尔；缺省 `enabled=false`、`allowTailnet=true`。
 * 未知键丢弃；`allowPublicPeer` 不在配置里（永远 false）。
 */
export function normalizeRemoteConfig(input) {
  const raw = isPlainObject(input) ? input : {};
  return {
    enabled: raw.enabled === true,
    allowTailnet: raw.allowTailnet !== false,
  };
}

/**
 * 归一 mobile.*：默认值兜底、数字钳制、bindHost 固定、未知键丢弃。
 * `ok` 永远为 true（配置坏了按默认起，网关仍默认关）；warnings 给页面显示。
 * @param {object} input
 * @returns {{ok:true, config:object, warnings:Array<{code:string,message:string}>}}
 */
export function normalizeMobileConfig(input) {
  const raw = isPlainObject(input) ? input : {};
  const warnings = [];
  const port = normalizePort(raw.port, DEFAULT_MOBILE.port);
  if (raw.port !== undefined && Number(raw.port) !== port) {
    warnings.push(warning('MOBILE_PORT', `端口不合法，已用 ${DEFAULT_MOBILE.port}`));
  }
  if (raw.bindHost !== undefined && String(raw.bindHost) !== BIND_HOST) {
    warnings.push(warning('MOBILE_BIND_HOST', '当前版本固定监听 0.0.0.0；对端仍只允许私网'));
  }
  const maxDevices = Math.min(MAX_MOBILE_DEVICES, normalizeDeviceLimit(raw.maxDevices, DEFAULT_MOBILE.maxDevices));
  if (raw.maxDevices !== undefined && Number(raw.maxDevices) !== maxDevices) {
    warnings.push(warning('MOBILE_MAX_DEVICES', `设备上限最多 ${MAX_MOBILE_DEVICES} 台，已按上限处理`));
  }
  const imageMaxBytes = Math.min(MAX_IMAGE_BYTES, normalizeImageMaxBytes(raw.imageMaxBytes, DEFAULT_MOBILE.imageMaxBytes));
  if (raw.imageMaxBytes !== undefined && Number(raw.imageMaxBytes) !== imageMaxBytes) {
    warnings.push(warning('MOBILE_IMAGE_MAX', `图片上限最多 ${MAX_IMAGE_BYTES} 字节（24MB），已按上限处理`));
  }
  const replyWindowMs = normalizeReplyWindowMs(raw.replyWindowMs, DEFAULT_MOBILE.replyWindowMs);
  if (raw.replyWindowMs !== undefined && Number(raw.replyWindowMs) !== replyWindowMs) {
    warnings.push(warning('MOBILE_REPLY_WINDOW', '回话静默窗只允许 1000–10000 毫秒，已按边界处理'));
  }
  const publicUrl = normalizePublicUrl(raw.publicUrl);
  if (publicUrl.warning) warnings.push(publicUrl.warning);
  return {
    ok: true,
    config: {
      enabled: asBool(raw.enabled, DEFAULT_MOBILE.enabled),
      port,
      bindHost: BIND_HOST,
      pairingWindowSec: normalizePairingWindowSec(raw.pairingWindowSec, DEFAULT_MOBILE.pairingWindowSec),
      maxDevices,
      messagePerMin: normalizeMessagePerMin(raw.messagePerMin, DEFAULT_MOBILE.messagePerMin),
      imageMaxBytes,
      replyWindowMs,
      uploadRetentionDays: normalizeRetentionDays('uploads', raw.uploadRetentionDays, DEFAULT_MOBILE.uploadRetentionDays),
      outboxRetentionDays: normalizeRetentionDays('outbox', raw.outboxRetentionDays, DEFAULT_MOBILE.outboxRetentionDays),
      auditRetentionDays: normalizeRetentionDays('audit', raw.auditRetentionDays, DEFAULT_MOBILE.auditRetentionDays),
      requireConfirmForDanger: asBool(raw.requireConfirmForDanger, DEFAULT_MOBILE.requireConfirmForDanger),
      publicUrl: publicUrl.url,
      remote: normalizeRemoteConfig(raw.remote),
    },
    warnings,
  };
}

/** 合并补丁（只认已知键；R8 保存表单用；`remote` 做一层深合并，避免只改一个子键丢另一个）。 */
export function mergeMobileConfig(base, patch) {
  const current = isPlainObject(base) ? base : DEFAULT_MOBILE;
  const incoming = isPlainObject(patch) ? patch : {};
  const out = {};
  for (const key of MOBILE_CONFIG_KEYS) {
    if (incoming[key] === undefined) { out[key] = current[key]; continue; }
    if (key === 'remote' && isPlainObject(current[key]) && isPlainObject(incoming[key])) {
      out[key] = { ...current[key], ...incoming[key] };
      continue;
    }
    out[key] = incoming[key];
  }
  return out;
}

/** 从配置对象读 mobile.*（接受 `{mobile:{...}}` 或直接 mobile 对象）。 */
export function readMobileConfig(config) {
  const raw = isPlainObject(config?.mobile) ? config.mobile : config;
  return normalizeMobileConfig(raw);
}

/** 从磁盘桥接配置读 mobile.*（读不到/坏 JSON → 默认值 + warning，不抛、不打印路径）。 */
export function readMobileConfigFromDisk({ env = process.env } = {}) {
  let raw = {};
  let source = 'default';
  try {
    const file = dataPaths(resolveDataHome({ env })).bridgeConfig;
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    source = 'file';
  } catch {
    raw = {};
  }
  const result = readMobileConfig(raw);
  if (source === 'default') {
    return { ...result, source, warnings: [...result.warnings, warning('MOBILE_CONFIG', '还没读到配置，先按默认值显示')] };
  }
  return { ...result, source };
}

/**
 * P56-fix：只写桥接配置的 `mobile` 块；**不碰 DPAPI/秘密字段**。
 * 为什么单独一条：`saveQqConfig` 会同步解密/加密 `snowluma.accessToken`（DPAPI 每次约 1–2 秒），
 * 手机页「打开网关」/保存设置时会把 DSH 事件循环卡住，页面看起来“断线”。
 * 这里直接读整份 bridge.json、只替换 mobile、原子写回；其它键（含 DPAPI 密文）原样保留。
 * @param {object} next 已归一或待归一的 mobile 对象
 * @param {{env?:object}} [options]
 */
export function saveMobileConfig(next, { env = process.env } = {}) {
  try {
    const file = dataPaths(resolveDataHome({ env })).bridgeConfig;
    let current = {};
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
    } catch {
      current = {};
    }
    const normalized = normalizeMobileConfig(next);
    current.mobile = normalized.config;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
      try { fs.chmodSync(file, 0o600); } catch {}
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch {}
      throw error;
    }
    return { ok: true, config: normalized.config, warnings: normalized.warnings };
  } catch {
    return { ok: false, code: 'MOBILE_INTERNAL', error: '手机端设置没写进去', hint: '检查数据目录权限/磁盘后重试' };
  }
}

function safeText(value, max = 200) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, Math.max(0, Number(max) || 200));
}

function safeIdentity(identity) {
  if (!isPlainObject(identity)) return null;
  const publicKey = String(identity.publicKey ?? '').trim();
  const fingerprint = String(identity.fingerprint ?? '').trim().toLowerCase();
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey)) return null;
  if (!/^[0-9a-f]{32}$/.test(fingerprint)) return null;
  const storage = identity.storage === 'dpapi' ? 'dpapi' : identity.storage === 'plain-acl' ? 'plain-acl' : '';
  if (!storage) return null;
  return {
    publicKey,
    fingerprint,
    storage,
    encrypted: storage === 'dpapi',
    hardened: identity.hardened === true,
    createdAt: safeText(identity.createdAt, 40),
  };
}

function safeGateway(gateway) {
  if (!isPlainObject(gateway)) return null;
  const lanAddresses = Array.isArray(gateway.lanAddresses)
    ? gateway.lanAddresses.map((item) => safeText(item, 80)).filter(Boolean).slice(0, 6)
    : [];
  const tailnetUrls = Array.isArray(gateway.tailnetUrls)
    ? gateway.tailnetUrls.map((item) => safeText(item, 120)).filter(Boolean).slice(0, 6)
    : [];
  const gatewayMode = gateway.gatewayMode === 'remote' || gateway.gatewayMode === 'home' || gateway.gatewayMode === 'off'
    ? gateway.gatewayMode
    : (gateway.enabled === true ? 'home' : 'off');
  return {
    enabled: gateway.enabled === true,
    listening: gateway.listening === true,
    port: normalizePort(gateway.port, DEFAULT_MOBILE.port),
    bindHost: BIND_HOST,
    lanAddresses,
    tailnetUrls,
    gatewayMode,
    remoteEnabled: gateway.remote?.enabled === true && gateway.remote?.allowTailnet !== false,
    lastError: safeText(gateway.lastError, 160),
  };
}

/**
 * 给电脑端页/路由的公开视图：只白名单字段，不含 seed/pairSecret/pendingToken/路径。
 * @param {object} config 原始或归一后的 mobile.*
 * @param {{identity?:object, gateway?:object}} [extra]
 */
export function publicMobileConfig(config, { identity = null, gateway = null } = {}) {
  const normalized = readMobileConfig(config);
  return {
    ...normalized.config,
    remote: { ...normalized.config.remote },
    allowPublicPeer: false,
    warnings: normalized.warnings,
    identity: safeIdentity(identity),
    gateway: safeGateway(gateway),
  };
}

export { MAX_MOBILE_DEVICES, MAX_IMAGE_BYTES };
