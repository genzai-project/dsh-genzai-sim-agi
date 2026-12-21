// P57-R4：出门连接（Tailscale）开关/网段/审计/限流/即时生效测试。
//
// 覆盖（lead 指定的判定矩阵 + 计划 R4）：
//   · remote.enabled=false：CGNAT（100.64/10）与 Tailscale ULA（fd7a:115c:a1e0::/48）都拒；
//   · enabled=true + allowTailnet=false：仍拒；
//   · enabled=true + allowTailnet=true：CGNAT/ULA/映射形式放行；公网 IPv4/IPv6 一律 403；
//   · IPv4-mapped IPv6 不能绕过（::ffff:8.8.8.8 拒；::ffff:100.64.0.1 按 Tailscale 处理）；
//   · 地址段边界：100.63/100.128、fd7a:…:a1df/a1e1 都不算；
//   · 审计只记事件+结果，不落 IP 原文；对端拒绝审计有 60 秒节流；
//   · 限流：CGNAT 对端同样受 pair/status、hello、未知会话限流；
//   · 即时生效：同一进程内经电脑端 settings 路由 rebuild 后开关立刻生效（不重启 DSH）；
//   · 默认关不回归：enabled=false 不监听、gatewayMode=off、默认 remote 关；
//   · 可用地址/模式：status 的 gatewayMode（off/home/remote）与 tailnetUrls 形状。
//
// 不依赖真实 Tailscale 网卡（用假对端地址）；只打 127.0.0.1 临时网关；临时目录从 os.tmpdir() 派生。
// 运行：node scripts/test-mobile-remote.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createMobileStore } from '../src/mobile/store.js';
import { createMobileGateway } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { createMobileHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/mobile.js';
import {
  DEFAULT_MOBILE, mergeMobileConfig, normalizeMobileConfig, readMobileConfig, readMobileConfigFromDisk, saveMobileConfig,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-config.js';
import {
  TAILNET, checkPrivatePeer, gatewayModeOf, isPrivatePeer, isTailnetPeer, parsePeerAddress,
  remoteModeEnabled,
} from '../src/mobile/policy.js';
// P65-R15：出门连接只读探测（fake run；本文件不真跑 sc/tailscale 命令）。
import { createTailscaleStatusProbe, evaluateTailscaleStatus } from '../plugins/dsh-genzai-sim-agi/lib/tailscale-status.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; return; }
  throw new Error(`❌ ${label} ${extra}`);
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-remote-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
let clock = 1_700_000_000_000;
const now = () => clock;

function makeStore(name) {
  return createMobileStore({
    root: path.join(BASE, name),
    now,
    maxActiveDevices: 32,
    dpapi: {
      protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
      unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
    },
    hardenFile: () => ({ ok: true }),
    hardenDir: () => ({ ok: true }),
    isHardened: () => true,
  });
}

let peer = '127.0.0.1';
const remoteOff = { enabled: true, port: 0, remote: { enabled: false, allowTailnet: true } };
const remoteOn = { enabled: true, port: 0, remote: { enabled: true, allowTailnet: true } };
const remoteNoTailnet = { enabled: true, port: 0, remote: { enabled: true, allowTailnet: false } };

function makeGateway(store, config) {
  return createMobileGateway({ config, store, port: 0, host: '127.0.0.1', now, peerOf: () => peer });
}

function request(method, pathname, { port, headers = {}, body = null, timeout = 8_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null
      : (Buffer.isBuffer(body) || body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body)));
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: { ...(data ? { 'content-length': data.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeout, () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const jsonOf = (response) => {
  try { return JSON.parse(response.body.toString('utf8')); } catch { return null; }
};
async function postJson(port, pathname, body) {
  const response = await request('POST', pathname, {
    port,
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { ...response, json: jsonOf(response) };
}
async function getJson(port, pathname) {
  const response = await request('GET', pathname, { port });
  return { ...response, json: jsonOf(response) };
}

const sockets = [];
const gateways = [];

function localAddressOf(server) {
  return Number(server.address()?.port) || 0;
}

/** 进程内 mini server：把 handler 暴露成真实 HTTP，用来测「settings 保存后即时生效」。 */
function startHandlerServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      handler(req, res, new URL(req.url ?? '/', 'http://localhost')).catch(() => {
        if (!res.headersSent) { res.statusCode = 500; res.end('{}'); }
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
    sockets.push(server);
  });
}

try {
  // ── A. 纯策略：地址段边界 + 模式 ─────────────────────────────────────────
  eq(TAILNET.ipv4[0], '100.64.0.0/10', 'TAILNET IPv4 段固定');
  eq(TAILNET.ipv6[0], 'fd7a:115c:a1e0::/48', 'TAILNET IPv6 段固定');

  const tailnetAllowed = [
    '100.64.0.0', '100.64.0.1', '100.100.100.100', '100.127.255.255',
    'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ffff:1:2:3:4', '::ffff:100.64.0.1',
    '[fd7a:115c:a1e0::1]:3199', '100.64.0.1:3199',
  ];
  for (const address of tailnetAllowed) {
    ok(isTailnetPeer(address), `识别 Tailscale 段：${address}`);
    ok(!isPrivatePeer(address), `Tailscale 段不算 RFC1918：${address}`);
    const denied = checkPrivatePeer(address, { remote: { enabled: false, allowTailnet: true } });
    eqCode(denied, 'MOBILE_NOT_PRIVATE_PEER', `remote 关时拒绝：${address}`);
    const allowed = checkPrivatePeer(address, { remote: { enabled: true, allowTailnet: true } });
    ok(allowed.ok === true && allowed.mode === 'tailnet', `remote 开时放行：${address}`);
    const noTailnet = checkPrivatePeer(address, { remote: { enabled: true, allowTailnet: false } });
    eqCode(noTailnet, 'MOBILE_NOT_PRIVATE_PEER', `allowTailnet=false 时拒绝：${address}`);
  }

  const notTailnet = [
    '100.63.255.255', '100.128.0.0', '101.64.0.1',
    '::ffff:100.63.0.1', '::ffff:100.128.0.1',
  ];
  for (const address of notTailnet) {
    ok(!isTailnetPeer(address), `不算 Tailscale 段：${address}`);
    const denied = checkPrivatePeer(address, { remote: { enabled: true, allowTailnet: true } });
    eqCode(denied, 'MOBILE_NOT_PRIVATE_PEER', `边界外拒绝：${address}`);
  }
  // 非 Tailscale 的 ULA 仍按「IPv6 私网」处理（fc00::/7 照旧），但不能被误当成 Tailscale 段。
  for (const address of ['fd7a:115c:a1df:ffff::1', 'fd7a:115c:a1e1::1', 'fd00::1']) {
    ok(!isTailnetPeer(address), `不算 Tailscale 段：${address}`);
    const allowed = checkPrivatePeer(address, { remote: { enabled: false, allowTailnet: true } });
    ok(allowed.ok === true && allowed.mode === 'lan', `普通 IPv6 ULA 仍按私网：${address}`);
  }

  const publicPeers = [
    '8.8.8.8', '1.1.1.1', '203.0.113.9',
    '240e:658:a22::13', '2001:4860:4860::8888', '2a00:1450:4001::1',
    '::ffff:8.8.8.8',
  ];
  for (const address of publicPeers) {
    const denied = checkPrivatePeer(address, { remote: { enabled: true, allowTailnet: true, allowPublicPeer: true } });
    eqCode(denied, 'MOBILE_NOT_PRIVATE_PEER', `公网一律拒绝（即使误传 allowPublicPeer）：${address}`);
  }

  const lanPeers = ['192.168.1.5', '10.0.0.2', '172.16.0.9', '127.0.0.1', '::1', 'fe80::1%12', '::ffff:192.168.1.9'];
  for (const address of lanPeers) {
    const allowed = checkPrivatePeer(address, { remote: { enabled: false, allowTailnet: true } });
    ok(allowed.ok === true && allowed.mode === 'lan', `局域网/回环永远放行：${address}`);
  }
  for (const address of ['', 'not-an-ip', '100.64.0.256', 'fd7a:115c:a1e0::zz', '999.1.1.1']) {
    eqCode(checkPrivatePeer(address, { remote: { enabled: true } }), 'MOBILE_NOT_PRIVATE_PEER', `非法地址 fail-closed：${address}`);
  }

  eq(gatewayModeOf({ enabled: false }), 'off', 'gatewayMode：未开');
  eq(gatewayModeOf({ enabled: true }), 'home', 'gatewayMode：开了但没开远程 = 在家');
  eq(gatewayModeOf({ enabled: true, remote: { enabled: false } }), 'home', 'gatewayMode：remote.enabled=false = 在家');
  eq(gatewayModeOf({ enabled: true, remote: { enabled: true, allowTailnet: false } }), 'home', 'gatewayMode：allowTailnet=false = 在家');
  eq(gatewayModeOf({ enabled: true, remote: { enabled: true, allowTailnet: true } }), 'remote', 'gatewayMode：remote = 出门');
  eq(gatewayModeOf({ enabled: false, remote: { enabled: true } }), 'off', 'gatewayMode：关网关优先 off');
  eq(remoteModeEnabled({ enabled: true }), true, 'remoteModeEnabled 默认 allowTailnet=true');
  eq(remoteModeEnabled({ enabled: true, allowTailnet: false }), false, 'remoteModeEnabled 尊重 allowTailnet=false');
  eq(remoteModeEnabled(null), false, 'remoteModeEnabled(null)=false');
  eq(remoteModeEnabled(true), false, 'remoteModeEnabled(非对象)=false');
  const parsed = parsePeerAddress('fd7a:115c:a1e0::1');
  ok(parsed?.tailnet === true && parsed?.private === false, 'parsePeerAddress 标记 tailnet');

  // ── B. 配置默认值 / 归一 / 落盘读回 ─────────────────────────────────────
  eq(DEFAULT_MOBILE.remote.enabled, false, '默认 remote.enabled=false');
  eq(DEFAULT_MOBILE.remote.allowTailnet, true, '默认 remote.allowTailnet=true');
  const defaultConfig = readMobileConfig({}).config;
  eq(defaultConfig.remote.enabled, false, '缺配置时 remote 关');
  eq(defaultConfig.remote.allowTailnet, true, '缺配置时 allowTailnet=true');
  const normalized = normalizeMobileConfig({ remote: { enabled: true, allowTailnet: false, allowPublicPeer: true, junk: 1 } });
  eq(normalized.config.remote.enabled, true, '归一保留 enabled=true');
  eq(normalized.config.remote.allowTailnet, false, '归一保留 allowTailnet=false');
  eq('allowPublicPeer' in normalized.config.remote, false, '归一丢弃 allowPublicPeer（永远 false）');
  eq('junk' in normalized.config.remote, false, '归一丢弃未知键');
  eq(normalizeMobileConfig({ remote: { enabled: 'true' } }).config.remote.enabled, false, '字符串 true 不算开');
  eq(normalizeMobileConfig({ remote: null }).config.remote.enabled, false, 'remote=null 按默认关');
  const mergedRemote = mergeMobileConfig(
    { ...DEFAULT_MOBILE, remote: { enabled: true, allowTailnet: false } },
    { remote: { enabled: false } },
  );
  eq(mergedRemote.remote.enabled, false, 'remote 深合并：改 enabled');
  eq(mergedRemote.remote.allowTailnet, false, 'remote 深合并：保留 allowTailnet');

  const saveEnv = { GENZAI_DATA_HOME: path.join(BASE, 'data-home') };
  const saved = saveMobileConfig({ ...DEFAULT_MOBILE, remote: { enabled: true, allowTailnet: false } }, { env: saveEnv });
  ok(saved.ok === true, 'saveMobileConfig 写入临时数据根');
  const fromDisk = readMobileConfigFromDisk({ env: saveEnv });
  eq(fromDisk.config.remote.enabled, true, '落盘后 remote.enabled=true');
  eq(fromDisk.config.remote.allowTailnet, false, '落盘后 allowTailnet=false');

  // ── C. 真实 HTTP：remote 关 / 开 / 只开一半 ─────────────────────────────
  const store = makeStore('main');
  const gatewayOffRemote = makeGateway(store, remoteOff);
  const startedOffRemote = await gatewayOffRemote.start();
  ok(startedOffRemote.ok === true, 'remote 关的网关能启动');
  const offPort = startedOffRemote.port;
  gateways.push(gatewayOffRemote);
  eq(gatewayOffRemote.status().gatewayMode, 'home', 'remote 关时 gatewayMode=home');

  peer = '100.64.0.1';
  let res = await getJson(offPort, '/m/api/health');
  eq(res.status, 403, 'remote 关：CGNAT 健康检查 403');
  eqCode(res.json, 'MOBILE_NOT_PRIVATE_PEER', 'remote 关：CGNAT 拒绝码');
  res = await getJson(offPort, '/m/');
  eq(res.status, 403, 'remote 关：CGNAT 拿不到页面');
  peer = 'fd7a:115c:a1e0::1';
  res = await getJson(offPort, '/m/api/health');
  eq(res.status, 403, 'remote 关：ULA 403');
  peer = '192.168.1.5';
  res = await getJson(offPort, '/m/api/health');
  eq(res.status, 200, 'remote 关：局域网照旧 200');
  eq(res.json?.service, 'genzai-mobile', 'remote 关：健康检查形状不变');
  peer = '8.8.8.8';
  res = await getJson(offPort, '/m/');
  eq(res.status, 403, 'remote 关：公网 IPv4 403');
  peer = '240e:658:a22::13';
  res = await getJson(offPort, '/m/');
  eq(res.status, 403, 'remote 关：公网 IPv6 GUA 403');
  peer = '::ffff:8.8.8.8';
  res = await getJson(offPort, '/m/');
  eq(res.status, 403, 'remote 关：IPv4-mapped 公网 403');

  const gatewayOn = makeGateway(store, remoteOn);
  const startedOn = await gatewayOn.start();
  ok(startedOn.ok === true, 'remote 开的网关能启动');
  const onPort = startedOn.port;
  gateways.push(gatewayOn);
  const onStatus = gatewayOn.status();
  eq(onStatus.gatewayMode, 'remote', 'remote 开时 gatewayMode=remote');
  eq(onStatus.remote.enabled, true, 'status.remote.enabled=true');
  eq(onStatus.remote.allowTailnet, true, 'status.remote.allowTailnet=true');
  ok(Array.isArray(onStatus.tailnetUrls), 'status.tailnetUrls 是数组');
  ok(Array.isArray(onStatus.lanUrls), 'status.lanUrls 是数组');

  for (const address of ['100.64.0.1', '100.127.255.255', 'fd7a:115c:a1e0::1', '::ffff:100.64.0.1']) {
    peer = address;
    res = await getJson(onPort, '/m/api/health');
    eq(res.status, 200, `remote 开：Tailscale 放行 ${address}`);
    eq(res.json?.service, 'genzai-mobile', `remote 开：健康检查 200 ${address}`);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '240e:658:a22::13', '2001:4860::8888', '::ffff:8.8.8.8', '100.128.0.1']) {
    peer = address;
    res = await getJson(onPort, '/m/api/health');
    eq(res.status, 403, `remote 开：公网/边界外仍 403 ${address}`);
    eqCode(res.json, 'MOBILE_NOT_PRIVATE_PEER', `remote 开：公网/边界外拒绝码 ${address}`);
  }
  peer = '100.64.0.1';
  res = await getJson(onPort, '/m/');
  eq(res.status, 200, 'remote 开：CGNAT 能拿到 PWA 页面');
  ok(String(res.headers['content-security-policy'] || '').includes("default-src 'self'"), 'remote 开：页面仍有 CSP');

  const gatewayNoTailnet = makeGateway(store, remoteNoTailnet);
  const startedNoTailnet = await gatewayNoTailnet.start();
  ok(startedNoTailnet.ok === true, 'allowTailnet=false 的网关能启动');
  gateways.push(gatewayNoTailnet);
  eq(gatewayNoTailnet.status().gatewayMode, 'home', 'allowTailnet=false 时 gatewayMode=home');
  peer = '100.64.0.1';
  res = await getJson(startedNoTailnet.port, '/m/api/health');
  eq(res.status, 403, 'allowTailnet=false：CGNAT 仍 403');

  // ── D. 审计：不落 IP 原文 + 节流 ───────────────────────────────────────
  const auditStore = makeStore('audit');
  const auditGateway = makeGateway(auditStore, remoteOff);
  const startedAudit = await auditGateway.start();
  gateways.push(auditGateway);
  peer = '203.0.113.77';
  await getJson(startedAudit.port, '/m/');
  let audit = auditStore.readAudit(100);
  const rejects = audit.filter((event) => event.action === 'mobile-peer-reject');
  eq(rejects.length, 1, '公网拒绝对端写一条审计（60 秒节流窗口内只一条）');
  eq(rejects[0].ok, false, '拒绝对端审计 ok=false');
  eq(rejects[0].code, 'MOBILE_NOT_PRIVATE_PEER', '拒绝对端审计只记错误码');
  ok(!JSON.stringify(audit).includes('203.0.113.77'), '审计不含拒绝对端 IP 原文');
  clock += 10_000;
  peer = '198.51.100.9';
  await getJson(startedAudit.port, '/m/');
  eq(auditStore.readAudit(100).filter((e) => e.action === 'mobile-peer-reject').length, 1, '60 秒内第二次拒绝不再写');
  clock += 60_000;
  peer = '198.51.100.10';
  await getJson(startedAudit.port, '/m/');
  audit = auditStore.readAudit(100);
  eq(audit.filter((e) => e.action === 'mobile-peer-reject').length, 2, '超过 60 秒后再写一条');
  ok(!JSON.stringify(audit).includes('198.51.100.'), '节流后审计仍不含 IP');
  ok(!JSON.stringify(audit).includes('100.64.'), '审计不含 Tailscale 地址原文');

  // ── E. 限流：CGNAT 对端不能因为换了地址段就绕过 ────────────────────────
  const limitStore = makeStore('limit');
  const limitGateway = makeGateway(limitStore, remoteOn);
  const startedLimit = await limitGateway.start();
  gateways.push(limitGateway);
  peer = '100.64.9.9';
  let got429 = false;
  for (let i = 0; i < 61; i += 1) {
    const response = await postJson(startedLimit.port, '/m/api/pair/status', {});
    if (response.status === 429) { got429 = true; break; }
  }
  ok(got429, 'pair/status 第 61 次/CGNAT → 429');
  peer = '100.64.9.10';
  got429 = false;
  for (let i = 0; i < 31; i += 1) {
    const response = await postJson(startedLimit.port, '/m/api/session/hello', {});
    if (response.status === 429) { got429 = true; break; }
  }
  ok(got429, '握手第 31 次/CGNAT → 429');
  peer = '100.64.9.11';
  got429 = false;
  for (let i = 0; i < 61; i += 1) {
    const sid = Buffer.from(`${i}`.padStart(16, '0')).toString('base64url');
    const response = await postJson(startedLimit.port, '/m/api/e', { sid });
    if (response.status === 429) { got429 = true; break; }
  }
  ok(got429, '未知会话第 61 次/CGNAT → 429');

  // ── F. 即时生效：电脑端 settings 保存 → rebuild → 不用重启 DSH ──────────
  let currentConfig = normalizeMobileConfig({ ...remoteOff }).config;
  const liveStore = makeStore('live');
  let liveGateway = makeGateway(liveStore, currentConfig);
  let startedLive = await liveGateway.start();
  gateways.push(liveGateway);
  const livePorts = [startedLive.port];
  const handler = createMobileHandler({
    json(res, status, body) {
      const text = JSON.stringify(body ?? {});
      res.statusCode = status;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('content-length', Buffer.byteLength(text));
      res.end(text);
    },
    readBody(req, limit = 1024 * 1024) {
      return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
          chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
      });
    },
    readQqConfig: () => ({ config: { mobile: currentConfig } }),
    saveQqConfig: (patch = {}) => {
      if (patch.mobile) currentConfig = normalizeMobileConfig(patch.mobile).config;
      return { ok: true };
    },
    readMobileConfigFromDisk: () => ({ config: currentConfig, warnings: [] }),
    mobileStore: liveStore,
    mobileGateway: () => liveGateway,
    // P65-R15：桌面只读检测用 fake（不真跑 sc/tailscale 命令）。
    tailscaleStatus: async () => ({
      installed: false, running: false, loggedIn: false, addresses: [],
      hint: '电脑上还没装 Tailscale：去 tailscale.com/download 装 Windows 版', checkedAt: '2026-12-12T00:00:00.000Z',
    }),
    rebuildMobile: async () => {
      try { await liveGateway.stop(); } catch {}
      liveGateway = makeGateway(liveStore, currentConfig);
      gateways.push(liveGateway);
      const started = await liveGateway.start();
      livePorts.push(started.port);
      return { ok: started.ok === true, started, config: currentConfig, warnings: [] };
    },
  });
  const handlerServer = await startHandlerServer(handler);
  const handlerPort = localAddressOf(handlerServer);
  let statusRes = await getJson(handlerPort, '/dsh-genzai-sim-agi/api/mobile');
  eq(statusRes.json?.gatewayMode, 'home', '电脑端状态：初始在家');
  // P65-R15：电脑端「出门连接」旁的只读检测行（fake 探测 → 未安装）。
  eq(statusRes.json?.tailscale?.installed, false, '电脑端状态：Tailscale 未安装检测');
  eq(statusRes.json?.tailscale?.running, false, '电脑端状态：未运行');
  eq(statusRes.json?.tailscale?.loggedIn, false, '电脑端状态：未登录');
  ok(Array.isArray(statusRes.json?.tailscale?.addresses) && statusRes.json.tailscale.addresses.length === 0,
    '电脑端状态：没有 tailnet 地址');
  ok(statusRes.json?.tailscale?.hint.includes('还没装'), '电脑端状态：给安装说明');
  ok(!JSON.stringify(statusRes.json?.tailscale).includes('8.8.8.8'), '电脑端状态：不泄漏公网 IP');
  peer = '100.64.0.1';
  res = await getJson(startedLive.port, '/m/api/health');
  eq(res.status, 403, '即时生效前：CGNAT 403');
  const toggled = await postJson(handlerPort, '/dsh-genzai-sim-agi/api/mobile', { action: 'settings', settings: { remote: { enabled: true, allowTailnet: true } } });
  eq(toggled.status, 200, '电脑端保存出门连接设置 200');
  eq(toggled.json?.gatewayMode, 'remote', '保存后状态立刻变 remote');
  eq(toggled.json?.remote?.enabled, true, '保存后 remote.enabled=true');
  ok(toggled.json?.saved === true, '保存后标记 saved=true');
  const newPort = livePorts[livePorts.length - 1];
  ok(newPort && newPort !== startedLive.port, '保存后网关用新配置重建');
  res = await getJson(newPort, '/m/api/health');
  eq(res.status, 200, '即时生效后：CGNAT 立刻能连（无需重启 DSH）');
  peer = '8.8.8.8';
  res = await getJson(newPort, '/m/api/health');
  eq(res.status, 403, '即时生效后：公网仍然 403');
  const reverted = await postJson(handlerPort, '/dsh-genzai-sim-agi/api/mobile', { action: 'settings', settings: { remote: { enabled: false, allowTailnet: true } } });
  eq(reverted.json?.gatewayMode, 'home', '再关掉立刻回在家');
  const revertPort = livePorts[livePorts.length - 1];
  peer = '100.64.0.1';
  res = await getJson(revertPort, '/m/api/health');
  eq(res.status, 403, '关掉后 CGNAT 立刻恢复拒绝');
  peer = '192.168.1.5';
  res = await getJson(revertPort, '/m/api/health');
  eq(res.status, 200, '关掉后局域网仍然可用');

  // ── G. 默认关不回归 ───────────────────────────────────────────────────
  const offGateway = createMobileGateway({
    config: { enabled: false }, store: makeStore('off'), port: 0, host: '127.0.0.1', now, peerOf: () => '127.0.0.1',
  });
  const offStarted = await offGateway.start();
  eq(offStarted.ok, false, '默认关：start() 拒绝');
  eqCode(offStarted, 'MOBILE_GATEWAY_OFF', '默认关：MOBILE_GATEWAY_OFF');
  eq(offGateway.running, false, '默认关：不监听');
  eq(offGateway.status().gatewayMode, 'off', '默认关：gatewayMode=off');
  eq(offGateway.config.remote.enabled, false, '默认关：remote 仍关');
  ok(!fs.existsSync(path.join(BASE, 'off', 'mobile', 'server-keys.json')), '默认关：不生成服务端身份');

  // ── H. P65-R15：只读探测纯逻辑（未装/已登录/超时/缓存/地址段）──────────
  {
    const RUNNING = { ok: true, stdout: 'SERVICE_NAME: Tailscale\n        STATE              : 4  RUNNING\n' };
    const calls = [];
    const fakeRun = (file, args) => {
      calls.push(`${file} ${args.join(' ')}`);
      if (args[0] === 'query') return Promise.resolve(RUNNING);
      if (args[0] === 'ip' && args[1] === '-4') return Promise.resolve({ ok: true, stdout: '100.101.102.103\n' });
      if (args[0] === 'ip' && args[1] === '-6') return Promise.resolve({ ok: true, stdout: 'fd7a:115c:a1e0::1\n' });
      return Promise.resolve({ ok: false, stdout: '' });
    };
    let clock = 1_700_000_000_000;
    const probe = createTailscaleStatusProbe({
      platform: 'win32', run: fakeRun, exists: () => true, now: () => clock, interfaces: () => ({}),
    });
    const first = await probe.snapshot();
    eq(first.installed, true, '探测：已装');
    eq(first.running, true, '探测：在运行');
    eq(first.loggedIn, true, '探测：已登录');
    eq(first.addresses.join(','), '100.101.102.103,fd7a:115c:a1e0::1', '探测：只给 tailnet 地址');
    ok(!JSON.stringify(first).includes('100.64.0.0/10') && !JSON.stringify(first).includes('8.8.8.8'),
      '探测：不含公网 IP/网段字符串');
    await probe.snapshot();
    eq(calls.filter((line) => line.startsWith('sc query Tailscale')).length, 1, '探测：30 秒缓存不重复起命令');
    clock += 30_001;
    await probe.snapshot();
    eq(calls.filter((line) => line.startsWith('sc query Tailscale')).length, 2, '探测：缓存过期后重探');

    const notInstalled = evaluateTailscaleStatus({ platform: 'win32', exeExists: false, service: {} });
    ok(notInstalled.installed === false && notInstalled.hint.includes('还没装'), '探测：未安装给人话');
    const timeoutProbe = createTailscaleStatusProbe({
      platform: 'win32',
      run: () => Promise.resolve({ ok: false, timedOut: true, stdout: '' }),
      exists: () => true,
      now: () => clock,
      interfaces: () => ({}),
    });
    const timeout = await timeoutProbe.snapshot();
    eq(timeout.loggedIn, false, '探测：超时当未登录（不抛错）');
    eq(timeout.installed, true, '探测：超时仍按 exe 判已装');
  }
} finally {
  for (const gateway of gateways) { try { await gateway.stop(); } catch {} }
  for (const server of sockets) { try { server.close(); } catch {} }
  try { fs.rmSync(BASE, { recursive: true, force: true }); } catch {}
}

console.log(`\n✅ test-mobile-remote 通过：${passed} 断言`);
