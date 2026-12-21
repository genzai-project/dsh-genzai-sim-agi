/**
 * @file lib/routes/mobile.js
 * @role P56-R8 电脑端「系统 → 手机端」回环 API：读网关状态、开关网关、配对码/二维码、
 *       设备确认/取消/撤销、设置、测试连接。只处理 `/dsh-genzai-sim-agi/api/mobile`。
 * @exports createMobileHandler
 * @depends ../mobile-config.js（归一/公开视图）、../plugin-utils.js（readJsonObject）、
 *          ../../../src/mobile/{protocol,pairing,policy}.js、../../../src/exposure-check.js、
 *          qrcode（CJS；只在生成二维码时 require，不拖慢插件装配）
 * @note 回环 + 同源 + DSH connection 鉴权在 `lib/routes/register.js` 的 `route()` 包装里，
 *       本文件不重复；这里只做参数校验与「不做秘密泄漏」：
 *       响应里没有 seed/secret/pendingToken/token/路径/IP 原文；二维码 SVG 与公开指纹除外。
 *       网关默认关闭：`enabled=false` 时**不调用 store/gateway 的磁盘能力**，只回设置与空列表，
 *       设备类写动作一律 `MOBILE_GATEWAY_OFF`（与装配层「关闭不写 data/mobile」一致）。
 * @ai 改这里前：① 任何响应都过白名单（设备/身份/审计），不要把 store 记录整条透出；
 *     ② 二维码只回 SVG，secret 只进二维码 payload，不进 JSON 字段/日志；
 *     ③ 保存设置必须先写盘成功再 rebuild，start 失败要回滚 enabled=false 并停；
 *     ④ 失败统一 `{ok:false,code,error,hint}`，中文短句，不带路径/异常原文。
 */
import { createRequire } from 'node:module';
import { errorOf } from '../../../../src/mobile/protocol.js';
import { encodePairPayload } from '../../../../src/mobile/pairing.js';
import { isPrivatePeer } from '../../../../src/mobile/policy.js';
import { lanAddresses, connectTcp } from '../../../../src/exposure-check.js';
import { readJsonObject } from '../plugin-utils.js';
import { mergeMobileConfig, normalizeMobileConfig, readMobileConfig, readMobileConfigFromDisk, saveMobileConfig } from '../mobile-config.js';

const require = createRequire(import.meta.url);
const ROUTE_ACTIONS = Object.freeze([
  'enable', 'disable', 'settings',
  'pair', 'regen', 'pair-link', 'confirm-pair', 'cancel-pair',
  // P60-R3：`remove` = 彻底移除一台**已撤销**的设备（写前备份；名额算法不变）。
  'rename', 'revoke', 'revoke-all', 'remove', 'test',
]);
const LAN_URL_LIMIT = 6;
const AUDIT_LIMIT = 20;
let qrModule = null;
// P57-R18-fix1：最近一次生成的配对链接（含 #pair= 一次性 secret）。
// 只给电脑端页「复制链接」用（主人显式点击才取）；不进状态/列表/审计/日志，确认或取消后清空。
let lastPairLink = null;

function qrcode() {
  if (!qrModule) qrModule = require('qrcode');
  return qrModule;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function safeText(value, max = 160) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * P65-R18-fix16：配对地址。填了「出门地址」就优先用它（Funnel/隧道/服务器），
 * 否则退回局域网第一条。出门地址末尾自动补 /m/（接受 .../m、.../m/ 或裸域名）。
 */
function pairUrlFor(config, lanUrls) {
  const publicUrl = String(config?.publicUrl || '').trim();
  if (publicUrl) {
    const base = publicUrl.replace(/\/+$/, '');
    return /\/m$/i.test(base) ? `${base}/` : `${base}/m/`;
  }
  return String((Array.isArray(lanUrls) ? lanUrls[0] : '') || '');
}

function safeToken(value, max = 64) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f ]/.test(text)) return '';
  return text;
}

function fail(code, error, hint) {
  return { ...errorOf(code, { error, hint }) };
}

function configStale() {
  return {
    ok: false,
    code: 'CONFIG_STALE',
    status: 409,
    error: '配置已被别处修改，本次没有保存',
    hint: '刷新页面后再点一次',
  };
}

function gatewayOff() {
  return {
    ok: false,
    code: 'MOBILE_GATEWAY_OFF',
    status: 409,
    error: '手机网关还没打开',
    hint: '先点「打开手机网关」，再配对/管理设备',
  };
}

/** 只有这几种启动失败码可以原样告诉页面（不带路径/异常）。 */
const START_FAILURE = Object.freeze({
  MOBILE_PORT_IN_USE: ['端口被占用', '换一个端口，或先关掉占用端口的程序'],
  MOBILE_PORT_INVALID: ['端口不合法', '端口要在 1024–65535 之间'],
  MOBILE_GATEWAY_OFF: ['手机网关没有打开', '点「打开手机网关」再试'],
  MOBILE_INTERNAL: ['手机网关没起来', '稍后重试；一直失败就看插件日志'],
});

function startFailure(code, error) {
  const known = START_FAILURE[code] ?? START_FAILURE.MOBILE_INTERNAL;
  return {
    ok: false,
    code: START_FAILURE[code] ? String(code) : 'MOBILE_INTERNAL',
    status: 500,
    error: known[0],
    hint: known[1],
  };
}

function publicIdentity(identity) {
  if (!isPlainObject(identity)) return null;
  const fingerprint = String(identity.fingerprint ?? '').trim().toLowerCase();
  const storage = identity.storage === 'dpapi' ? 'dpapi' : identity.storage === 'plain-acl' ? 'plain-acl' : '';
  return {
    fingerprint: /^[0-9a-f]{32}$/.test(fingerprint) ? fingerprint : '',
    storage,
    encrypted: storage === 'dpapi',
    hardened: identity.hardened === true,
  };
}

function publicDevice(device) {
  if (!isPlainObject(device)) return null;
  const id = safeToken(device.id, 64);
  if (!id) return null;
  const revokedAt = Number(device.revokedAt) || 0;
  const state = revokedAt > 0 ? 'revoked' : (device.state === 'active' ? 'active' : 'pending');
  return {
    id,
    name: safeText(device.name, 40),
    state,
    createdAt: safeText(device.createdAt, 40),
    lastSeenAt: safeText(device.lastSeenAt, 40),
    revokedAt,
  };
}

function publicAudit(event) {
  if (!isPlainObject(event)) return null;
  return {
    at: safeText(event.at, 40),
    action: safeText(event.action, 40),
    ok: event.ok === true,
    code: safeText(event.code, 40),
    deviceId: safeToken(event.deviceId, 64),
    note: safeText(event.note, 200),
  };
}

function publicPending(item) {
  if (!isPlainObject(item)) return null;
  return {
    id: safeToken(item.id, 64),
    name: safeText(item.name, 40),
    createdAt: safeText(item.createdAt, 40),
    expiresAt: safeText(item.expiresAt, 40),
    pairCode: /^\d{6}$/.test(String(item.pairCode ?? '')) ? String(item.pairCode) : '',
    hasTicket: item.hasTicket === true,
    expired: item.expired === true,
  };
}

/** `<base>/m/` → `<base>/m/api/app/download`；只认 http(s) 的 /m/ 结尾地址。 */
function appDownloadUrlOf(base) {
  const text = String(base ?? '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(text)) return '';
  return text.replace(/\/m\/?$/, '/m/api/app/download');
}

/**
 * P57-R15：安卓壳更新行。只读网关的 `appVersion()`（它读 `<数据根>/mobile/app/version.json`）；
 * 没有安装包/字段不合法就回 null，页面显示空状态，不泄漏路径。
 */
function publicAppInfo(gateway, lanUrls, tailnetUrls) {
  try {
    if (!gateway || typeof gateway.appVersion !== 'function') return null;
    const info = gateway.appVersion();
    if (!isPlainObject(info)) return null;
    const version = safeText(info.version, 20);
    const sha256 = String(info.sha256 ?? '').trim().toLowerCase();
    const size = Number(info.size);
    if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version)) return null;
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    if (!Number.isSafeInteger(size) || size <= 0) return null;
    return {
      version,
      size,
      sha256,
      notes: safeText(info.notes, 200),
      at: safeText(info.at, 40),
      url: appDownloadUrlOf(lanUrls[0]),
      tailnetUrl: appDownloadUrlOf(tailnetUrls[0]),
    };
  } catch {
    return null;
  }
}

/**
 * P65-R15：Tailscale 只读检测的公开形状。
 * 只回 `installed/running/loggedIn/addresses/hint/checkedAt`；地址只收 Tailscale 段内的 IPv4/IPv6，
 * 公网地址、路径、命令输出一律不回。
 */
function publicTailscaleStatus(info) {
  if (!isPlainObject(info)) return null;
  const addresses = (Array.isArray(info.addresses) ? info.addresses : [])
    .map((item) => safeText(item, 64))
    .filter((item) => /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]+)$/i.test(item))
    .slice(0, 4);
  return {
    installed: info.installed === true,
    running: info.running === true,
    loggedIn: info.loggedIn === true,
    addresses,
    hint: safeText(info.hint, 200),
    checkedAt: safeText(info.checkedAt, 40),
  };
}

/**
 * @param {{json:Function, readBody:Function, pluginLog?:Function, readQqConfig:Function,
 *   saveQqConfig:Function, mobileStore?:object,
 *   mobileGateway?:object|Function, mobileChat?:object|Function, mobileControl?:object|Function,
 *   tailscaleStatus?:object|Function,
 *   rebuildMobile?:Function, connectTcpFn?:Function}} deps
 *   `mobileGateway/mobileChat/mobileControl` 可以是 getter（index 在 rebuild 时替换实例）；
 *   `tailscaleStatus` 是 P65-R15 的只读探测器（`{snapshot()}` 或函数），没注入时页面显示「读不到」。
 * @returns {(req:any,res:any,url?:URL)=>Promise<void>}
 */
export function createMobileHandler(deps = {}) {
  const { json, readBody } = deps;
  if (typeof json !== 'function' || typeof readBody !== 'function') {
    throw new TypeError('createMobileHandler 需要 json/readBody');
  }
  if (typeof deps.readQqConfig !== 'function' || typeof deps.saveQqConfig !== 'function') {
    throw new TypeError('createMobileHandler 需要 readQqConfig/saveQqConfig');
  }
  const pluginLog = typeof deps.pluginLog === 'function' ? deps.pluginLog : () => {};
  const rebuildMobile = typeof deps.rebuildMobile === 'function' ? deps.rebuildMobile : null;
  const connect = typeof deps.connectTcpFn === 'function' ? deps.connectTcpFn : connectTcp;
  const lanAddressesFn = typeof deps.lanAddressesFn === 'function' ? deps.lanAddressesFn : lanAddresses;

  const pick = (value) => (typeof value === 'function' ? value() : value);
  const gatewayOf = () => pick(deps.mobileGateway);
  // P65-R15：出门连接只读探测（注入 probe；老装配/单测没注入就不探测，页面显示「读不到」）。
  const tailscaleStatusOf = typeof deps.tailscaleStatus === 'function'
    ? deps.tailscaleStatus
    : (deps.tailscaleStatus && typeof deps.tailscaleStatus.snapshot === 'function'
      ? () => deps.tailscaleStatus.snapshot()
      : null);
  const storeOf = () => pick(deps.mobileStore);
  const chatOf = () => pick(deps.mobileChat);
  const controlOf = () => pick(deps.mobileControl);

  function currentNormalized() {
    try {
      // P56-fix：优先走「只读 mobile 块」的快路径，避免每次请求同步解 QQ 的 DPAPI 秘密；
      // 老测试/老装配没注入时回退到 readQqConfig，保持兼容。
      if (typeof deps.readMobileConfigFromDisk === 'function') return deps.readMobileConfigFromDisk();
      return readMobileConfig(deps.readQqConfig()?.config ?? {});
    } catch {
      return normalizeMobileConfig({});
    }
  }

  function lanUrlsFor(config) {
    try {
      return lanAddressesFn()
        .map((item) => String(item?.address ?? ''))
        .filter((address) => address && isPrivatePeer(address))
        .map((address) => `http://${address.includes(':') ? `[${address}]` : address}:${config.port}/m/`)
        .slice(0, LAN_URL_LIMIT);
    } catch {
      return [];
    }
  }

  async function readTailscaleStatus() {
    if (!tailscaleStatusOf) return null;
    try {
      return publicTailscaleStatus(await tailscaleStatusOf());
    } catch {
      return null;
    }
  }

  /** 状态主体：只在 enabled 时读磁盘；关闭时给空列表（不创建 data/mobile）。 */
  async function statusBody() {
    const normalized = currentNormalized();
    const config = normalized.config;
    const enabled = config.enabled === true;
    const gateway = gatewayOf();
    let status = null;
    if (enabled && gateway) {
      try { status = gateway.status(); } catch { status = null; }
    }
    const lanUrls = Array.isArray(status?.lanUrls) && status.lanUrls.length
      ? status.lanUrls.slice(0, LAN_URL_LIMIT).map((url) => safeText(url, 120))
      : lanUrlsFor(config);
    // P57-R4：只读连接状态（在家 / 出门 / 未开）+ Tailscale 地址；地址只给页面展示，不进审计。
    const tailnetUrls = Array.isArray(status?.tailnetUrls)
      ? status.tailnetUrls.slice(0, LAN_URL_LIMIT).map((url) => safeText(url, 120))
      : [];
    const gatewayMode = status?.gatewayMode === 'remote' || status?.gatewayMode === 'home' || status?.gatewayMode === 'off'
      ? status.gatewayMode
      : (enabled ? 'home' : 'off');
    // P57-R15：在线设备（SSE 连接即在线）；关闭时不读。
    const online = new Set(
      (Array.isArray(status?.onlineDevices) ? status.onlineDevices : [])
        .map((id) => safeToken(id, 64)).filter(Boolean),
    );
    const app = publicAppInfo(gateway, lanUrls, tailnetUrls);
    let devices = [];
    let counts = { active: 0, pending: 0, revoked: 0, total: 0 };
    let pending = [];
    let audit = [];
    if (enabled) {
      const store = storeOf();
      if (store && typeof store.readDevices === 'function') {
        try {
          const read = store.readDevices();
          if (read?.ok) {
            devices = (read.devices ?? [])
              .map(publicDevice)
              .filter(Boolean)
              .map((device) => ({ ...device, online: online.has(device.id) }));
            counts = read.counts ?? counts;
          }
        } catch {}
      }
      try {
        pending = (gateway?.service?.listPending?.() ?? []).map(publicPending).filter(Boolean);
      } catch {}
      if (store && typeof store.readAudit === 'function') {
        try { audit = (store.readAudit(AUDIT_LIMIT) ?? []).map(publicAudit).filter(Boolean); } catch {}
      }
    }
    return {
      ok: true,
      enabled,
      running: status?.running === true,
      port: config.port,
      gatewayMode,
      // P65-R15：电脑端「出门连接」旁的只读检测行（没注入 probe 时为 null）。
      tailscale: await readTailscaleStatus(),
      remote: {
        enabled: config.remote?.enabled === true,
        allowTailnet: config.remote?.allowTailnet !== false,
      },
      lanUrls,
      tailnetUrls,
      app,
      identity: enabled ? publicIdentity(status?.identity) : null,
      devices,
      deviceCounts: {
        active: Math.max(0, Number(counts.active) || 0),
        pending: Math.max(0, Number(counts.pending) || 0),
        revoked: Math.max(0, Number(counts.revoked) || 0),
        total: Math.max(0, Number(counts.total) || 0),
      },
      pending,
      audit,
      lastError: enabled ? safeText(status?.lastError, 120) : '',
      settings: { ...config, allowPublicPeer: false },
      warnings: Array.isArray(normalized.warnings) ? normalized.warnings.map((item) => ({
        code: safeText(item?.code, 40),
        message: safeText(item?.message, 160),
      })) : [],
    };
  }

  function respond(res, status, body) {
    json(res, status, body);
  }

  function respondError(res, error) {
    const status = Number(error?.status) || 500;
    respond(res, status, {
      ok: false,
      code: String(error?.code ?? 'MOBILE_INTERNAL'),
      error: String(error?.error ?? '手机端出错了'),
      hint: String(error?.hint ?? ''),
    });
  }

  async function handlePair(res) {
    const normalized = currentNormalized();
    if (normalized.config.enabled !== true) return respondError(res, gatewayOff());
    const gateway = gatewayOf();
    if (!gateway?.service || typeof gateway.service.createPairing !== 'function') {
      return respondError(res, fail('MOBILE_INTERNAL', '手机网关没接好', '重启 DSH 后再试'));
    }
    let created;
    try { created = gateway.service.createPairing(); }
    catch { return respondError(res, fail('MOBILE_INTERNAL', '生成配对码失败', '稍后重试')); }
    if (!created?.ok) return respondError(res, created);
    let status = null;
    try { status = gateway.status(); } catch {}
    const urls = (status?.lanUrls ?? []).filter(Boolean);
    const url = pairUrlFor(normalized.config, urls);
    if (!url) {
      return respondError(res, {
        ok: false,
        code: 'MOBILE_NO_LAN',
        status: 409,
        error: '没找到可用的配对地址',
        hint: '确认电脑连着 Wi-Fi/网线，或在手机端设置里填「出门地址」（如 Tailscale Funnel / 隧道地址）',
      });
    }
    let svg = '';
    let linkText = '';
    try {
      const payload = encodePairPayload({
        url,
        pairId: created.pairId,
        secret: created.secret,
        fingerprint: created.fingerprint,
        name: 'GENZAI',
      });
      // 二维码给手机相机扫：必须是能直接打开 PWA 的 URL（url 已以 /m/ 结尾），
      // 配对内容放 #pair= 片段（PWA 读 location.hash；decodePairPayload 已兼容完整 URL）。
      // 注意：pair/regen 的 JSON 响应里仍然**不带** secret（见 test-mobile-desktop-ui）；
      // 「复制链接」走单独的 pair-link 动作，主人显式点击才取回这一串。
      linkText = `${url}#pair=${payload}`;
      svg = await qrcode().toString(linkText, { type: 'svg', margin: 1, width: 220 });
    } catch {
      return respondError(res, fail('MOBILE_INTERNAL', '二维码生成失败', '稍后重试'));
    }
    if (!svg || typeof svg !== 'string' || !svg.includes('<svg')) {
      return respondError(res, fail('MOBILE_INTERNAL', '二维码生成失败', '稍后重试'));
    }
    const expiresAtMs = Number(created.expiresAt) || (Date.now() + (Number(created.pairingWindowSec) || normalized.config.pairingWindowSec) * 1000);
    lastPairLink = { link: linkText, expiresAtMs, pairId: String(created.pairId || '') };
    respond(res, 200, {
      ok: true,
      svg,
      url,
      expiresAt: new Date(expiresAtMs).toISOString(),
      pairingWindowSec: Number(created.pairingWindowSec) || normalized.config.pairingWindowSec,
      fingerprint: safeText(created.fingerprint, 32),
    });
  }

  /**
   * P57-R18-fix1：把最近一次配对链接（含 #pair=）交给电脑端「复制链接」。
   * 只回 url + 过期时间，不回 pairId/secret 单独字段；不写审计（避免 secret 进日志）。
   */
  function handlePairLink(res) {
    const item = lastPairLink;
    if (!item || !item.link) {
      return respondError(res, fail('MOBILE_PAIR_NOT_FOUND', '还没有可复制的配对链接', '先点「生成配对码」'));
    }
    if (Number(item.expiresAtMs) > 0 && Date.now() >= Number(item.expiresAtMs)) {
      lastPairLink = null;
      return respondError(res, fail('MOBILE_PAIR_EXPIRED', '配对链接过期了', '重新生成配对码'));
    }
    respond(res, 200, {
      ok: true,
      url: item.link,
      expiresAt: new Date(Number(item.expiresAtMs) || Date.now()).toISOString(),
    });
  }

  async function handleDeviceAction(res, action, body) {
    const normalized = currentNormalized();
    if (normalized.config.enabled !== true) return respondError(res, gatewayOff());
    const gateway = gatewayOf();
    const service = gateway?.service;
    if (!service) return respondError(res, fail('MOBILE_INTERNAL', '手机网关没接好', '重启 DSH 后再试'));
    const deviceId = safeToken(body?.deviceId, 64);
    if (action === 'revoke-all') {
      let result;
      try { result = service.revokeAll(); } catch { return respondError(res, fail('MOBILE_INTERNAL', '全部踢出失败', '稍后重试')); }
      if (!result?.ok) return respondError(res, result);
      return respond(res, 200, {
        ok: true,
        removed: Math.max(0, Number(result.removed) || 0),
        notices: Array.isArray(result.notices) ? result.notices.length : 0,
      });
    }
    if (!deviceId) {
      return respondError(res, fail('MOBILE_STATE_CONFLICT', '缺少设备编号', '刷新页面再试'));
    }
    let result;
    try {
      if (action === 'rename') {
        const name = safeText(body?.name, 40);
        if (!name) return respondError(res, fail('MOBILE_STATE_CONFLICT', '缺少设备名', '输入一个名字再试'));
        result = service.renameDevice(deviceId, name);
        if (!result?.ok) return respondError(res, result);
        return respond(res, 200, { ok: true, deviceId, name, already: result.already === true });
      }
      if (action === 'confirm-pair') result = service.confirmPairing(deviceId);
      else if (action === 'cancel-pair') result = service.cancelPairing(deviceId);
      else if (action === 'remove') {
        // P60-R3：只删已撤销的墓碑行（服务层/存储层都再判一次），失败原样回 code/hint。
        if (typeof service.removeDevice !== 'function') {
          return respondError(res, fail('MOBILE_INTERNAL', '手机网关没接好', '重启 DSH 后再试'));
        }
        result = service.removeDevice(deviceId);
        if (!result?.ok) return respondError(res, result);
        return respond(res, 200, { ok: true, deviceId, removed: true });
      } else result = service.revokeDevice(deviceId);
    } catch { return respondError(res, fail('MOBILE_INTERNAL', '设备操作失败', '稍后重试')); }
    if (!result?.ok) return respondError(res, result);
    if (action === 'revoke') {
      // 只告诉页面「有没有签名通知」，不打印签名内容。
      return respond(res, 200, { ok: true, deviceId, already: result.already === true, notice: Boolean(result.notice) });
    }
    return respond(res, 200, { ok: true, deviceId, already: result.already === true });
  }

  /** 保存设置 → rebuild → 失败回滚 enabled=false。enable/disable 走只写 mobile 块的快路径。 */
  async function saveAndRebuild(res, nextConfig, { directMobile = false } = {}) {
    let saved;
    try {
      saved = directMobile && typeof deps.saveMobileConfig === 'function'
        ? deps.saveMobileConfig(nextConfig)
        : deps.saveQqConfig({ mobile: nextConfig });
    } catch {
      return respondError(res, fail('MOBILE_INTERNAL', '手机端设置没写进去', '稍后重试'));
    }
    if (saved?.conflict) return respondError(res, configStale());
    if (saved && saved.ok === false) return respondError(res, fail('MOBILE_INTERNAL', '手机端设置没写进去', '稍后重试'));
    if (!rebuildMobile) return respondError(res, fail('MOBILE_INTERNAL', '手机网关没有接好', '重启 DSH 后再试'));
    let rebuilt;
    try { rebuilt = await rebuildMobile(); }
    catch { rebuilt = { ok: false, code: 'MOBILE_INTERNAL' }; }
    if (!rebuilt?.ok) {
      await rollbackDisabled();
      return respondError(res, startFailure(rebuilt?.code));
    }
    const started = rebuilt.started;
    if (started && started.ok === false) {
      await rollbackDisabled();
      return respondError(res, startFailure(started.code));
    }
    const body = await statusBody();
    respond(res, 200, {
      ...body,
      saved: true,
      warnings: Array.isArray(rebuilt.warnings) ? rebuilt.warnings.slice(0, 12) : body.warnings,
    });
  }

  async function rollbackDisabled() {
    const normalized = currentNormalized();
    const disabled = { ...normalized.config, enabled: false };
    try {
      if (typeof deps.saveMobileConfig === 'function') deps.saveMobileConfig(disabled);
      else deps.saveQqConfig({ mobile: disabled });
    } catch {}
    if (!rebuildMobile) return;
    try { await rebuildMobile(); } catch {}
  }

  async function handlePost(req, res) {
    const body = await readJsonObject(readBody, req);
    const action = String(body?.action ?? '').trim();
    if (!ROUTE_ACTIONS.includes(action)) {
      return respondError(res, fail('MOBILE_ACTION_UNKNOWN', `不认识的手机端操作：${action || '空'}`, '刷新页面再试'));
    }
    if (action === 'pair' || action === 'regen') return handlePair(res);
    if (action === 'pair-link') return handlePairLink(res);
    if (action === 'confirm-pair' || action === 'cancel-pair' || action === 'rename' || action === 'revoke' || action === 'revoke-all' || action === 'remove') {
      const result = await handleDeviceAction(res, action, body);
      if (action === 'confirm-pair' || action === 'cancel-pair' || action === 'revoke-all' || action === 'remove') lastPairLink = null;
      return result;
    }
    const normalized = currentNormalized();
    if (action === 'enable' || action === 'disable') {
      const want = action === 'enable';
      const gateway = gatewayOf();
      // 生产 gateway 有 running getter；测试/旧装配可能只给 status()，两路都认。
      let running = gateway?.running === true;
      if (!running && gateway && typeof gateway.status === 'function') {
        try { running = gateway.status()?.running === true; } catch {}
      }
      // P56-fix：重复点「打开网关/关闭」不再重建（重建会清掉未确认的 pending，并让页面像断线）。
      if (want === (normalized.config.enabled === true) && running === want) {
        return respond(res, 200, { ...(await statusBody()), already: true });
      }
      const next = normalizeMobileConfig({ ...normalized.config, enabled: want });
      return saveAndRebuild(res, next.config, { directMobile: true });
    }
    if (action === 'settings') {
      const patch = isPlainObject(body?.settings) ? body.settings : {};
      const merged = mergeMobileConfig(normalized.config, patch);
      const next = normalizeMobileConfig(merged);
      // 没有实质变化就不重建；保存设置会取消未确认配对，页面已提示。
      if (JSON.stringify(next.config) === JSON.stringify(normalized.config)) {
        return respond(res, 200, { ...(await statusBody()), already: true, warnings: next.warnings });
      }
      return saveAndRebuild(res, next.config);
    }
    // test：只回答「能不能连上」，不改配置。
    const config = normalized.config;
    const gateway = gatewayOf();
    let urls = [];
    try { urls = gateway?.status?.()?.lanUrls ?? []; } catch { urls = []; }
    if (!Array.isArray(urls) || !urls.length) urls = lanUrlsFor(config);
    if (!urls.length) {
      return respondError(res, {
        ok: false,
        code: 'MOBILE_NO_LAN',
        status: 409,
        error: '没找到局域网地址',
        hint: '确认电脑连着 Wi-Fi/网线；访客网络可能互相隔离',
      });
    }
    const url = String(urls[0]);
    let host = '';
    let port = config.port;
    try {
      const parsed = new URL(url);
      host = parsed.hostname.replace(/^\[|\]$/g, '');
      port = Number(parsed.port) || config.port;
    } catch {}
    let reachable = false;
    if (host) {
      try { reachable = await connect(host, port, 1500) === true; } catch { reachable = false; }
    }
    respond(res, 200, { ok: true, reachable, url, enabled: config.enabled === true });
  }

  return async function handleMobile(req, res, url) {
    try {
      if (req.method === 'GET') {
        respond(res, 200, await statusBody());
        return;
      }
      if (req.method === 'POST') {
        await handlePost(req, res);
        return;
      }
      respond(res, 405, { ok: false, code: 'MOBILE_METHOD', error: '只支持 GET/POST', hint: '' });
    } catch (error) {
      const status = Number(error?.statusCode) || 500;
      pluginLog('[mobile] 请求失败：', safeText(error?.message, 120));
      if (status === 400) {
        respond(res, 400, { ok: false, code: String(error?.code ?? 'INVALID_JSON'), error: '请求体不是合法 JSON', hint: '刷新页面后重试' });
        return;
      }
      respond(res, 500, { ok: false, code: 'MOBILE_INTERNAL', error: '手机端出错了', hint: '稍后重试' });
    }
  };
}
