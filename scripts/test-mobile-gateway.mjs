// P56-R4：手机网关真实 HTTP 测试（127.0.0.1 临时端口）。
//
// 证明什么：
//   · 默认不监听；start/stop、EADDRINUSE、真实端口；
//   · 私网闸门、方法/Origin/Content-Type/体量/限流、CSP/nosniff、静态 no-cache+弱 ETag/304、接口 no-store、OPTIONS 403、无 CORS；
//   · 静态只出 mobile/ 与 crypto/protocol/pairing 三个同构文件，路径穿越/符号链接被拒；
//   · 配对 pending/status/confirm/cancel/expired、pending 不能握手、客户端不能直接建 active；
//   · 握手 hello/finish、SSE ready/revoked、签名撤销、撤销后 401 带 notice；
//   · /e 信封 status/sync/未知动作、s2c ctr 串行；
//   · 原始密文上传/下载（magic/大小/AAD/计数器）；
//   · status 不含 seed/secret/pendingToken。
// 不证明什么：R5 聊天/R7 控制/真机；vendor 只校验哈希与 import map。
//
// 临时根只从 os.tmpdir() 派生并断言 genzai- 前缀，结束删除。
// 运行：node scripts/test-mobile-gateway.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { createMobileStore } from '../src/mobile/store.js';
import {
  MOBILE_CSP, MOBILE_CSP_NONCE, createMobileGateway, cspForNonce, pipeStreamWithCleanup,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import {
  VERSION, createHandshakeClient, envelopeNonce, openEnvelope, sealEnvelope, verifyRevokeNotice,
} from '../src/mobile/protocol.js';
import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed, utf8,
} from '../src/mobile/crypto.js';
import { pairCodeOf } from '../src/mobile/pairing.js';
import { checkVendor } from './build-mobile-vendor.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);
const noSecrets = (text, label) => {
  const value = String(text);
  ok(!/server-keys\.json|pairSecret|pendingToken|secretKey|"seed"/.test(value), label);
};

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-gw-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const MOBILE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'plugins', 'dsh-genzai-sim-agi', 'mobile');
let clock = 1_700_000_000_000;
const now = () => clock;
let peer = '127.0.0.1';
const seedFor = (fill) => new Uint8Array(32).fill(fill);
const deviceIdFor = (fill) => b64uEncode(new Uint8Array(16).fill(fill));
const publicKeyFor = (fill) => b64uEncode(ed25519KeygenFromSeed(seedFor(fill)).publicKey);

const store = createMobileStore({
  root: BASE,
  now,
  dpapi: {
    protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
    unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
  },
  hardenFile: () => ({ ok: true }),
  hardenDir: () => ({ ok: true }),
  isHardened: () => true,
});
const groupAvatarFile = path.join(BASE, 'group-avatar.png');
fs.writeFileSync(groupAvatarFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const groupAvatars = {
  readAvatar: (id) => (String(id) === 'room-demo'
    ? { ok: true, file: groupAvatarFile, mime: 'image/png', size: fs.statSync(groupAvatarFile).size, sha256: 'abc123' }
    : { ok: false }),
};
const gateway = createMobileGateway({
  config: { enabled: true, port: 0 },
  store,
  port: 0,
  host: '127.0.0.1',
  now,
  peerOf: () => peer,
  groupAvatars,
});
const offline = createMobileGateway({ config: { enabled: false }, store, port: 0, host: '127.0.0.1', now });

let mainPort = 0;
function request(method, pathname, { headers = {}, body = null, timeout = 8_000 } = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? null
      : (Buffer.isBuffer(body) || body instanceof Uint8Array ? Buffer.from(body) : Buffer.from(String(body)));
    const req = http.request({
      host: '127.0.0.1', port: mainPort, path: pathname, method,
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
function jsonBody(response) {
  try { return JSON.parse(response.body.toString('utf8')); } catch { return null; }
}
async function postJson(pathname, body, extra = {}) {
  const response = await request('POST', pathname, {
    headers: { 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });
  return { ...response, json: jsonBody(response) };
}
function pairBody(pairing, deviceFill) {
  return {
    v: VERSION,
    pairId: pairing.pairId,
    pairSecret: pairing.secret,
    deviceId: deviceIdFor(deviceFill),
    deviceName: `手机${deviceFill}`,
    ed25519Pub: publicKeyFor(deviceFill),
  };
}
async function pairDevice(deviceFill) {
  const pairing = gateway.service.createPairing();
  const response = await postJson('/m/api/pair', pairBody(pairing, deviceFill));
  return { pairing, response, deviceId: deviceIdFor(deviceFill), seed: seedFor(deviceFill) };
}
async function handshake(deviceFill, serverEd25519Pub) {
  const deviceId = deviceIdFor(deviceFill);
  const client = createHandshakeClient({
    deviceId,
    deviceEd25519Seed: seedFor(deviceFill),
    serverEd25519PublicKey: b64uDecode(serverEd25519Pub),
    now,
  });
  const hello = client.start();
  const serverHello = await postJson('/m/api/session/hello', hello.message);
  const finish = client.handleServerHello(serverHello.json);
  const sessionOpen = await postJson('/m/api/session/finish', finish.message);
  const opened = client.handleSessionOpen(sessionOpen.json);
  return { client, serverHello, sessionOpen, opened, deviceId };
}
function makeEnvelope(opened, ctr, payload) {
  return sealEnvelope({
    sid: opened.sid, dir: 'c2s', ctr, ts: now(), key: opened.keys.c2sKey, payload,
  });
}
function openReply(opened, envelope) {
  return openEnvelope(envelope, { key: opened.keys.s2cKey, sid: opened.sid, dir: 's2c', now });
}
function encodeUpload(opened, ctr, mime, bytes) {
  const aad = utf8(`genzai-mobile/v1 upload\n${VERSION}\n${opened.sid}\n${ctr}\n${now()}\n${mime}\n${bytes.length}`);
  return aeadEncrypt(opened.keys.c2sKey, envelopeNonce('c2s', ctr), aad, bytes);
}
function decodeDownload(opened, ctr, mime, bytes, body) {
  const aad = utf8(`genzai-mobile/v1 download\n${VERSION}\n${opened.sid}\n${ctr}\n${now()}\n${mime}\n${bytes}`);
  return aeadDecrypt(opened.keys.s2cKey, envelopeNonce('s2c', ctr), aad, body);
}
function openSse(pathname) {
  const state = { text: '', status: 0, headers: {}, res: null, req: null, waiters: [] };
  state.ready = new Promise((resolve, reject) => {
    state.req = http.get({ host: '127.0.0.1', port: mainPort, path: pathname }, (res) => {
      state.res = res;
      state.status = res.statusCode;
      state.headers = res.headers;
      res.on('data', (chunk) => {
        state.text += chunk.toString('utf8');
        for (const waiter of [...state.waiters]) {
          if (waiter.predicate(state.text)) {
            waiter.resolve(state.text);
            state.waiters.splice(state.waiters.indexOf(waiter), 1);
          }
        }
      });
      res.on('end', () => {
        for (const waiter of state.waiters.splice(0)) waiter.reject(new Error('SSE ended'));
      });
      resolve(state);
    });
    state.req.on('error', reject);
  });
  state.waitFor = (predicate, timeout = 4_000) => new Promise((resolve, reject) => {
    if (predicate(state.text)) return resolve(state.text);
    const timer = setTimeout(() => reject(new Error('SSE waitFor 超时')), timeout);
    state.waiters.push({
      predicate,
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
  });
  state.close = () => { try { state.req?.destroy(); } catch {} };
  return state;
}

try {
  // ── 0. 默认不监听 + enabled 硬闸 + vendor ─────────────────────────────
  eq(offline.status().running, false, '默认不启动：running=false');
  eq(offline.status().enabled, false, '默认配置 enabled=false');
  const disabledStart = await offline.start();
  ok(disabledStart.ok === false && disabledStart.code === 'MOBILE_GATEWAY_OFF' && disabledStart.status === 409, 'enabled=false start 被 MOBILE_GATEWAY_OFF 拒绝');
  eq(offline.status().running, false, 'disabled start 后仍未监听');
  const forced = createMobileGateway({
    config: { enabled: false }, store, port: 0, host: '127.0.0.1', now, peerOf: () => peer, force: true,
  });
  const forcedStart = await forced.start();
  ok(forcedStart.ok === true && forcedStart.port > 0, 'force:true 才允许 disabled 配置监听（测试/显式装配）');
  eq(forced.status().enabled, false, 'force 启动不改写 enabled');
  await forced.stop();
  const vendor = checkVendor();
  ok(vendor.ok, 'mobile vendor --check 一致', JSON.stringify(vendor.issues?.slice(0, 2)));

  const start = await gateway.start();
  ok(start.ok && start.port > 0, '显式 start 后拿到真实端口');
  mainPort = gateway.port;
  eq(gateway.status().running, true, 'status.running=true');
  ok(gateway.status().lanUrls.every((url) => /^http:\/\/[^/]+\/m\/$/.test(url)), 'LAN URL 形状正确');
  ok(gateway.status().lanUrls.every((url) => url.includes(':') && !url.includes('[object Object]')), 'LAN URL 不含 [object Object]');
  noSecrets(JSON.stringify(gateway.status()), 'status 不含 seed/secret/pendingToken');

  // ── 1. 健康 / 静态 / 安全头 / 路径守门 ────────────────────────────────
  const health = await request('GET', '/m/api/health');
  eq(health.status, 200, 'health 200');
  ok(jsonBody(health)?.ok === true, 'health ok');
  noSecrets(health.body.toString('utf8'), 'health 不含秘密');
  eq(health.headers['cache-control'], 'no-store', 'health no-store');
  eq(health.headers['x-content-type-options'], 'nosniff', 'health nosniff');
  eq(health.headers['referrer-policy'], 'no-referrer', 'health no-referrer');
  ok(String(health.headers['content-security-policy'] ?? '').includes("frame-ancestors 'none'"), 'CSP frame-ancestors none');

  const index = await request('GET', '/m/');
  eq(index.status, 200, 'GET /m/ 200');
  const indexHtml = index.body.toString('utf8');
  ok(indexHtml.includes('GENZAI'), 'PWA 首页含 GENZAI');
  eq(index.headers['cache-control'], 'no-store', '静态 no-store');
  ok(indexHtml.includes('type="importmap"') && indexHtml.includes('/m/boot-loader.js'), 'index 有 import map + boot-loader');
  ok(!indexHtml.includes('__CSP_NONCE__'), 'index 的 nonce 占位符已被替换');
  const nonceMatch = indexHtml.match(/nonce="([A-Za-z0-9_-]{16,128})"/);
  ok(Boolean(nonceMatch), 'index 的 import map 带 nonce');
  const indexCsp = String(index.headers['content-security-policy'] ?? '');
  ok(indexCsp.includes(`'nonce-${nonceMatch[1]}'`), 'CSP 与 HTML nonce 一致');
  ok(indexCsp.includes("script-src 'self'"), 'CSP 仍允许 self 模块');
  ok(!/unsafe-inline|unsafe-eval/i.test(indexCsp), 'index CSP 无 unsafe');
  ok(indexCsp.includes("frame-ancestors 'none'") && indexCsp.includes("base-uri 'none'"), 'index CSP 其余指令不变');
  ok(!/access-control-allow/i.test(Object.keys(index.headers).join(',')), 'index 无 CORS 头');

  const indexDirect = await request('GET', '/m/index.html');
  eq(indexDirect.status, 200, 'GET /m/index.html 200');
  ok(/nonce="[A-Za-z0-9_-]{16,128}"/.test(indexDirect.body.toString('utf8')), 'index.html 也替换 nonce');
  const directCsp = String(indexDirect.headers['content-security-policy'] ?? '');
  ok(directCsp.includes("'nonce-"), 'index.html 也有 nonce CSP');

  const indexAgain = await request('GET', '/m/');
  const secondNonce = String(indexAgain.body.toString('utf8').match(/nonce="([A-Za-z0-9_-]{16,128})"/)?.[1] ?? '');
  ok(secondNonce && secondNonce !== nonceMatch[1], '每次请求 nonce 不同');
  ok(String(indexAgain.headers['content-security-policy'] ?? '').includes(`'nonce-${secondNonce}'`), '第二次 CSP 跟随新 nonce');

  const headIndex = await request('HEAD', '/m/');
  eq(headIndex.status, 200, 'HEAD /m/ 200');
  eq(headIndex.body.length, 0, 'HEAD /m/ 无 body');
  ok(String(headIndex.headers['content-security-policy'] ?? '').includes("'nonce-"), 'HEAD /m/ 也带 nonce CSP');

  const appJs = await request('GET', '/m/app.js');
  eq(appJs.status, 200, 'GET /m/app.js 200');
  ok(String(appJs.headers['content-type'] ?? '').includes('javascript'), 'app.js content-type');
  eq(appJs.headers['cache-control'], 'private, no-cache', 'app.js 每次回源确认（no-cache）');
  eq(appJs.headers['x-content-type-options'], 'nosniff', 'app.js nosniff');
  eq(appJs.headers['content-security-policy'], MOBILE_CSP, 'app.js 用基础 CSP（无 nonce）');
  ok(/^W\/"\d+-\d+"$/.test(String(appJs.headers.etag ?? '')), 'app.js 弱 ETag（size-mtimeMs）');
  const appEtag = String(appJs.headers.etag ?? '');
  const appJs304 = await request('GET', '/m/app.js', { headers: { 'if-none-match': appEtag } });
  eq(appJs304.status, 304, 'If-None-Match 命中 → 304');
  eq(appJs304.body.length, 0, '304 无 body');
  eq(appJs304.headers.etag, appEtag, '304 仍回同一 ETag');
  eq(appJs304.headers['cache-control'], 'private, no-cache', '304 保留 cache-control');
  const appJs304Weak = await request('GET', '/m/app.js', { headers: { 'if-none-match': `"other", ${appEtag}` } });
  eq(appJs304Weak.status, 304, 'If-None-Match 多项/带逗号也能命中');
  const appJsStale = await request('GET', '/m/app.js', { headers: { 'if-none-match': 'W/"1-1"' } });
  eq(appJsStale.status, 200, 'ETag 不匹配 → 200 全量');
  ok(String(appJsStale.headers['cache-control'] ?? '') === 'private, no-cache', '200 仍 no-cache（不会被长期缓存）');
// P65-R18-fix：文本资源支持 gzip（Tailscale 中继下首屏体积约 1/4）；vendor 允许 1 小时缓存。
const appPlain = fs.readFileSync(path.join(MOBILE_DIR, 'app.js'));
const appGzip = await request('GET', '/m/app.js', { headers: { 'accept-encoding': 'gzip' } });
eq(appGzip.status, 200, 'gzip 请求 200');
eq(appGzip.headers['content-encoding'], 'gzip', 'app.js gzip content-encoding');
eq(appGzip.headers.vary, 'accept-encoding', 'gzip 带 vary');
ok(zlib.gunzipSync(appGzip.body).equals(appPlain), 'gzip 解压后与源文件逐字节一致');
const appNoGzip = await request('GET', '/m/app.js', { headers: { 'accept-encoding': 'identity' } });
eq(appNoGzip.headers['content-encoding'], undefined, '不支持 gzip 时不压缩');

// BE-51：客户端中断 → 上游读流 + gzip 管道被销毁（弱网下不挂住 fs 句柄）。
{
  const makeFakes = () => {
    const destroyed = { source: 0, transform: 0, target: 0 };
    const source = {
      handlers: {},
      pipe(dest) { return dest; },
      once(event, fn) { this.handlers[event] = fn; return this; },
      destroy() { destroyed.source += 1; },
    };
    const transform = {
      handlers: {},
      pipe(dest) { return dest; },
      once(event, fn) { this.handlers[event] = fn; return this; },
      destroy() { destroyed.transform += 1; },
    };
    const target = {
      handlers: {},
      once(event, fn) { this.handlers[event] = fn; return this; },
      destroy() { destroyed.target += 1; },
    };
    return { source, transform, target, destroyed };
  };
  const gzipCase = makeFakes();
  pipeStreamWithCleanup(gzipCase.source, gzipCase.target, gzipCase.transform);
  gzipCase.target.handlers.close?.();
  ok(gzipCase.destroyed.source === 1 && gzipCase.destroyed.transform === 1, '客户端 close → 销毁上游读流与 gzip 管道');
  const plainCase = makeFakes();
  pipeStreamWithCleanup(plainCase.source, plainCase.target);
  plainCase.target.handlers.close?.();
  ok(plainCase.destroyed.source === 1, '非 gzip 分支同样销毁上游读流');
  const errorCase = makeFakes();
  pipeStreamWithCleanup(errorCase.source, errorCase.target, errorCase.transform);
  errorCase.source.handlers.error?.();
  ok(errorCase.destroyed.source === 1 && errorCase.destroyed.target === 1, '上游读流出错 → 销毁响应，不留半截');
}
eq(Number(appNoGzip.headers['content-length']), appPlain.length, '不压缩时有 content-length');
const vendorJs = await request('GET', '/m/vendor/noble/hashes/utils.js', { headers: { 'accept-encoding': 'gzip' } });
eq(vendorJs.status, 200, 'vendor 文件可读');
ok(String(vendorJs.headers['cache-control'] ?? '').includes('max-age=3600'), 'vendor 允许 1 小时缓存');
eq(vendorJs.headers['content-encoding'], 'gzip', 'vendor 也 gzip');
// P65-R18-fix7：群头像路由（只读、ETag/304、未知群 404）。
const groupAvatar = await request('GET', '/m/group-avatar/room-demo');
eq(groupAvatar.status, 200, '群头像 200');
eq(groupAvatar.headers['content-type'], 'image/png', '群头像 content-type');
eq(groupAvatar.headers.etag, '"abc123"', '群头像 ETag');
ok(groupAvatar.body.equals(fs.readFileSync(groupAvatarFile)), '群头像字节一致');
const groupAvatar304 = await request('GET', '/m/group-avatar/room-demo', { headers: { 'if-none-match': '"abc123"' } });
eq(groupAvatar304.status, 304, '群头像 If-None-Match → 304');
const groupAvatar404 = await request('GET', '/m/group-avatar/room-nope');
eq(groupAvatar404.status, 404, '群头像未知群 404');
  const manifest = await request('GET', '/m/manifest.webmanifest');
  eq(manifest.status, 200, 'GET manifest 200');
  ok(String(manifest.headers['content-type'] ?? '').includes('application/manifest+json'), 'manifest MIME');
  eq(manifest.headers['cache-control'], 'private, no-cache', 'manifest 每次回源确认（no-cache）');
  // P77-FIX2：manifest 在响应时注入 ?v=<版本>，ETag 改为「变换后内容」的弱哈希。
  ok(/^W\/"[0-9a-f]{40}"$/.test(String(manifest.headers.etag ?? '')), 'manifest 有弱 ETag');
  const icon = await request('GET', '/m/icon.svg');
  eq(icon.status, 200, 'GET icon 200');
  ok(String(icon.headers['content-type'] ?? '').includes('image/svg+xml'), 'icon MIME');

  const shared = await request('GET', '/m/shared/crypto.js');
  eq(shared.status, 200, 'GET /m/shared/crypto.js 200');
  ok(String(shared.headers['content-type'] ?? '').includes('javascript'), 'shared JS content-type');
  eq(shared.headers['content-security-policy'], MOBILE_CSP, 'shared 仍用基础 CSP');
  ok(!/unsafe-inline|unsafe-eval/i.test(String(shared.headers['content-security-policy'] ?? '')), 'shared CSP 无 unsafe');
  ok(!String(MOBILE_CSP).includes("'nonce-"), '基础 CSP 模板不含 nonce');
  ok(String(MOBILE_CSP_NONCE).includes("'nonce-__CSP_NONCE__'"), 'nonce CSP 模板含占位符');
  ok(cspForNonce('n'.repeat(22)).includes(`'nonce-${'n'.repeat(22)}'`), 'cspForNonce 正常生成');
  for (const name of ['store.js', 'policy.js', 'rooms.js', 'frames.js']) {
    const denied = await request('GET', `/m/shared/${name}`);
    ok([403, 404].includes(denied.status), `不暴露 ${name}`);
  }
  const importMap = await request('GET', '/m/vendor/noble/importmap.json');
  eq(importMap.status, 200, 'vendor importmap 200');
  const map = jsonBody(importMap);
  ok(map?.imports?.['@noble/post-quantum/'] === '/m/vendor/noble/post-quantum/', 'importmap 映射 post-quantum');
  const traversal = await request('GET', '/m/%2e%2e/server-keys.json');
  ok([403, 404].includes(traversal.status), '静态路径穿越被拒');
  noSecrets(traversal.body.toString('utf8'), '穿越响应不含 seed');
  const options = await request('OPTIONS', '/m/api/health');
  eq(options.status, 403, 'OPTIONS 403');
  ok(!options.headers['access-control-allow-origin'], 'OPTIONS 无 CORS 头');
  const put = await request('PUT', '/m/api/health');
  eq(put.status, 405, '未定义方法 405');
  ok(!health.headers['access-control-allow-origin'], '普通响应无 CORS 头');

  peer = '8.8.8.8';
  const publicPeer = await request('GET', '/m/api/health');
  eq(publicPeer.status, 403, '公网对端 403');
  eqCode(jsonBody(publicPeer), 'MOBILE_NOT_PRIVATE_PEER', '公网对门 code');
  peer = '127.0.0.1';

  const crossOrigin = await postJson('/m/api/pair', {}, { origin: 'http://evil.example' });
  eq(crossOrigin.status, 403, '跨站 Origin 403');
  eqCode(crossOrigin.json, 'MOBILE_ORIGIN', '跨站 code');
  const plainType = await request('POST', '/m/api/pair', { headers: { 'content-type': 'text/plain' }, body: '{}' });
  eq(plainType.status, 415, '非 JSON Content-Type 415');
  const huge = await request('POST', '/m/api/pair', {
    headers: { 'content-type': 'application/json' }, body: 'x'.repeat(1024 * 1024 + 64),
  });
  eq(huge.status, 413, 'JSON 超 1MB 413');

  // 429：5/分钟/IP（上面的请求已消耗；换一个 peer 并重置窗口）
  clock += 61_000;
  peer = '127.0.0.9';
  for (let i = 0; i < 5; i += 1) {
    const response = await postJson('/m/api/pair', {});
    eq(response.status, 400, `配对预检 ${i + 1} 走业务错误`);
  }
  const limited = await postJson('/m/api/pair', {});
  eq(limited.status, 429, '配对第 6 次 429');
  eqCode(limited.json, 'MOBILE_RATE_LIMITED', '限流 code');
  peer = '127.0.0.10';
  clock += 61_000;

  // ── 2. 配对 pending / status / 确认 / 取消 / 过期 ─────────────────────
  const first = await pairDevice(0x21);
  eq(first.response.status, 200, 'POST pair 200');
  ok(first.response.json?.pending === true, 'pair 只返回 pending');
  ok(/^\d{6}$/.test(first.response.json?.pairCode ?? ''), 'pairCode 6 位');
  eq((first.response.json?.pendingToken ?? '').length, 43, 'pendingToken 32B base64url');
  eq(first.response.json?.fingerprint, gateway.service.identity.fingerprint, 'pair 返回服务端指纹');
  const expectedPairCode = pairCodeOf({
    pairId: first.pairing.pairId,
    pairSecret: first.pairing.secret,
    serverEd25519Pub: first.pairing.serverEd25519Pub,
    deviceId: first.deviceId,
    deviceEd25519Pub: publicKeyFor(0x21),
  });
  eq(first.response.json?.pairCode, expectedPairCode, 'pairCode 与双端派生一致');
  eq(gateway.service.deviceFor(first.deviceId)?.state, 'pending', '客户端不能直接建 active');

  const pendingList = gateway.service.listPending();
  ok(pendingList.some((item) => item.id === first.deviceId && item.pairCode === expectedPairCode), 'listPending 带 pairCode');
  const pendingStatus = await postJson('/m/api/pair/status', { v: VERSION, deviceId: first.deviceId, pendingToken: first.response.json.pendingToken });
  eq(pendingStatus.status, 200, 'pair/status pending 200');
  eq(pendingStatus.json?.state, 'pending', 'pair/status state=pending');
  const badToken = await postJson('/m/api/pair/status', { v: VERSION, deviceId: first.deviceId, pendingToken: 'x' });
  eq(badToken.status, 401, '错 pendingToken 401');
  eqCode(badToken.json, 'MOBILE_PAIR_TOKEN', '错 token code');

  const pendingClient = createHandshakeClient({
    deviceId: first.deviceId, deviceEd25519Seed: first.seed,
    serverEd25519PublicKey: b64uDecode(first.pairing.serverEd25519Pub), now,
  });
  const pendingHello = await postJson('/m/api/session/hello', pendingClient.start().message);
  eq(pendingHello.status, 409, 'pending 不能握手 409');
  eqCode(pendingHello.json, 'MOBILE_PAIR_PENDING', 'pending 握手 code');

  const retry = await postJson('/m/api/pair', { ...pairBody(first.pairing, 0x21), state: 'active' });
  eq(retry.status, 200, '同设备幂等重发 200');
  eq(gateway.service.deviceFor(first.deviceId)?.state, 'pending', '重发仍不激活');
  ok(retry.json?.pendingToken !== first.response.json?.pendingToken, '幂等重发换新 pendingToken');
  eq(gateway.service.confirmPairing(first.deviceId).ok, true, '电脑端确认 active');
  const activeStatus = await postJson('/m/api/pair/status', { v: VERSION, deviceId: first.deviceId, pendingToken: retry.json.pendingToken });
  eq(activeStatus.status, 200, '确认后 status 200');
  eq(activeStatus.json?.state, 'active', '确认后 state=active');

  const second = await pairDevice(0x22);
  eq(second.response.status, 200, '第二台 pending');
  ok(gateway.service.cancelPairing(second.deviceId).ok, '取消 pending');
  const cancelled = await postJson('/m/api/pair/status', { v: VERSION, deviceId: second.deviceId, pendingToken: second.response.json.pendingToken });
  eq(cancelled.status, 410, '取消后 410');
  eqCode(cancelled.json, 'MOBILE_PAIR_CANCELLED', '取消 code');

  const third = await pairDevice(0x23);
  clock += 301_000;
  const expired = await postJson('/m/api/pair/status', { v: VERSION, deviceId: third.deviceId, pendingToken: third.response.json.pendingToken });
  eq(expired.status, 410, '过期 pending 410');
  eqCode(expired.json, 'MOBILE_PAIR_EXPIRED', '过期 code');
  clock += 61_000;
  peer = '127.0.0.20';

  // ── 3. 握手 / 信封 status/sync/未知 / s2c 串行 ────────────────────────
  const fourth = await pairDevice(0x31);
  eq(fourth.response.status, 200, '第三台设备 pending');
  eq(gateway.service.confirmPairing(fourth.deviceId).ok, true, '第三台确认');
  const hs = await handshake(0x31, fourth.pairing.serverEd25519Pub);
  eq(hs.serverHello.status, 200, 'hello 200');
  eq(hs.sessionOpen.status, 200, 'finish 200');
  ok(hs.opened?.ok === true && hs.opened.keys, '客户端派生会话 key');
  eq(hs.opened.sid, hs.sessionOpen.json.sid, 'session_open sid 一致');
  eq(gateway.service.deviceFor(fourth.deviceId)?.state, 'active', '握手设备 active');

  const statusEnvelope = makeEnvelope(hs.opened, 1, { action: 'status' });
  const statusReply = await postJson('/m/api/e', statusEnvelope);
  eq(statusReply.status, 200, '/e status 200');
  const statusPayload = openReply(hs.opened, statusReply.json);
  eq(statusPayload?.payload?.action, 'status', 's2c status action');
  eq(statusPayload?.payload?.identity?.fingerprint, gateway.service.identity.fingerprint, 'status 含指纹');
  noSecrets(JSON.stringify(statusPayload), 'status 信封不含秘密');

  const syncReply = await postJson('/m/api/e', makeEnvelope(hs.opened, 2, { action: 'sync', since: 'x' }));
  const syncPayload = openReply(hs.opened, syncReply.json);
  eq(syncPayload?.payload?.action, 'sync', 'sync action');
  ok(Array.isArray(syncPayload?.payload?.records) && syncPayload.payload.records.length === 0, 'sync 占位空记录');

  const unknownReply = await postJson('/m/api/e', makeEnvelope(hs.opened, 3, { action: 'nope' }));
  const unknownPayload = openReply(hs.opened, unknownReply.json);
  eq(unknownPayload?.payload?.action, 'error', '未知动作回加密 error');
  eq(unknownPayload?.payload?.code, 'MOBILE_ACTION_UNKNOWN', '未知动作 code');

  const [a, b] = await Promise.all([
    postJson('/m/api/e', makeEnvelope(hs.opened, 4, { action: 'status' })),
    postJson('/m/api/e', makeEnvelope(hs.opened, 5, { action: 'status' })),
  ]);
  eq(a.status, 200, '并发 /e A 200');
  eq(b.status, 200, '并发 /e B 200');
  const ctrA = a.json?.ctr; const ctrB = b.json?.ctr;
  ok(Number.isSafeInteger(ctrA) && Number.isSafeInteger(ctrB) && ctrA !== ctrB, '并发 s2c ctr 不重复');
  ok(Math.abs(Number(ctrA) - Number(ctrB)) === 1, '并发 s2c ctr 连续（串行队列）');

  // ── 4. 上传 / 下载（原始密文）────────────────────────────────────────
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44]);
  const imageId = b64uEncode(new Uint8Array(16).fill(0x77));
  const upload = await request('POST', '/m/api/upload', {
    headers: {
      'content-type': 'application/octet-stream',
      'x-genzai-sid': hs.opened.sid,
      'x-genzai-ctr': '6',
      'x-genzai-ts': String(now()),
      'x-genzai-mime': 'image/png',
      'x-genzai-bytes': String(png.length),
      'x-genzai-image-id': imageId,
    },
    body: encodeUpload(hs.opened, 6, 'image/png', png),
  });
  if (upload.status !== 200) console.error('upload debug', upload.status, upload.body.toString('utf8'));
  eq(upload.status, 200, 'upload 200');
  const uploadPayload = openReply(hs.opened, jsonBody(upload));
  eq(uploadPayload?.payload?.image?.mime, 'image/png', 'upload 返回图片 MIME');
  eq(uploadPayload?.payload?.image?.bytes, png.length, 'upload 返回明文长度');

  const downloadRequest = makeEnvelope(hs.opened, 7, { action: 'download', id: imageId });
  const download = await request('POST', '/m/api/download', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(downloadRequest),
  });
  eq(download.status, 200, 'download 200');
  eq(download.headers['content-type'], 'application/octet-stream', 'download 原始密文 content-type');
  eq(Number(download.headers['x-genzai-bytes']), png.length, 'download 明文长度头');
  const plain = decodeDownload(hs.opened, Number(download.headers['x-genzai-ctr']), String(download.headers['x-genzai-mime']), png.length, download.body);
  ok(Buffer.from(plain).equals(png), 'download 解密后逐字节一致');

  const badMagic = await request('POST', '/m/api/upload', {
    headers: {
      'content-type': 'application/octet-stream',
      'x-genzai-sid': hs.opened.sid,
      'x-genzai-ctr': '8',
      'x-genzai-ts': String(now()),
      'x-genzai-mime': 'image/png',
      'x-genzai-bytes': '12',
      'x-genzai-image-id': imageId,
    },
    body: encodeUpload(hs.opened, 8, 'image/png', Buffer.from('not-a-png!!!')),
  });
  eq(badMagic.status, 415, '假 PNG magic 415');
  eqCode(jsonBody(badMagic), 'MOBILE_UPLOAD_MAGIC', 'magic code');

  // ── 5. SSE ready / 签名撤销 / 撤销后 401 带 notice ────────────────────
  const sse = await openSse(`/m/api/stream?sid=${encodeURIComponent(hs.opened.sid)}&token=${encodeURIComponent(hs.sessionOpen.json.streamToken)}`);
  await sse.ready;
  eq(sse.status, 200, 'SSE 200');
  ok(String(sse.headers['content-type'] ?? '').includes('text/event-stream'), 'SSE content-type');
  await sse.waitFor((text) => text.includes('event: ready'), 3_000);
  const revoke = gateway.service.revokeDevice(fourth.deviceId);
  ok(revoke.ok && revoke.notice, '撤销生成签名 notice');
  const revokedFrame = await sse.waitFor((text) => text.includes('event: revoked'), 3_000);
  ok(revokedFrame.includes('event: revoked'), 'SSE 收到 revoked');
  const revokedBlock = revokedFrame.split(/\n\n/).find((block) => block.includes('event: revoked')) ?? '';
  const noticeLine = revokedBlock.split(/\r?\n/).find((line) => line.startsWith('data:')) ?? '';
  const notice = JSON.parse(noticeLine.slice(5).trim());
  const verified = verifyRevokeNotice({
    notice,
    serverEd25519PublicKey: b64uDecode(fourth.pairing.serverEd25519Pub),
    expectedDeviceId: fourth.deviceId,
  });
  ok(verified.ok === true, '撤销 notice 验签通过');
  sse.close();

  const afterRevoke = await postJson('/m/api/e', makeEnvelope(hs.opened, 9, { action: 'status' }));
  eq(afterRevoke.status, 401, '撤销后旧 sid 401');
  eqCode(afterRevoke.json, 'MOBILE_DEVICE_REVOKED', '撤销后 code');
  ok(afterRevoke.json?.notice && verifyRevokeNotice({
    notice: afterRevoke.json.notice,
    serverEd25519PublicKey: b64uDecode(fourth.pairing.serverEd25519Pub),
    expectedDeviceId: fourth.deviceId,
  }).ok === true, '撤销后 401 带可验签 notice');
  const oldStream = await request('GET', `/m/api/stream?sid=${encodeURIComponent(hs.opened.sid)}&token=x`);
  eq(oldStream.status, 401, '撤销后旧 SSE 401');
  ok(jsonBody(oldStream)?.notice, '撤销后 SSE 401 带 notice');

  const allRevoked = gateway.service.revokeAll();
  ok(allRevoked.ok === true && Array.isArray(allRevoked.notices) && allRevoked.notices.length >= 1, 'revokeAll 生成签名 notice');
  eq(gateway.status().devices.active, 0, 'revokeAll 后没有 active 设备');

  // ── 6. 端口冲突 / 关闭 ────────────────────────────────────────────────
  const conflict = createMobileGateway({ config: { enabled: true }, store, port: mainPort, host: '127.0.0.1', now });
  const conflictStart = await conflict.start();
  ok(conflictStart.ok === false && conflictStart.code === 'MOBILE_PORT_IN_USE', 'EADDRINUSE 返回端口占用');
  await conflict.stop();
  await gateway.stop();
  eq(gateway.status().running, false, 'stop 后 running=false');
  let refused = false;
  try { await request('GET', '/m/api/health', { timeout: 1_500 }); } catch { refused = true; }
  ok(refused, 'stop 后端口不再接受连接');
  await offline.stop();

  console.log(`✓ test-mobile-gateway（${passed} 断言）`);
} finally {
  if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${BASE}`);
    fs.rmSync(BASE, { recursive: true, force: true });
  }
}
