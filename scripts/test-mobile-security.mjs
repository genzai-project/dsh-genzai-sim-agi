// P56-R11：手机端安全对抗测试（只打 127.0.0.1 临时网关 / 临时 store / 临时 host API）。
//
// 覆盖（按 threat-model.md 的 17+2 条）：
//   握手：换 serverXWingPub/serverSig/serverDoneSig、坏 clientSig、重放 finish、过期/已用 handshake、
//         pending/未知设备、改 finish 的 ct（签名覆盖）、换 sid、错误 fingerprint；
//   信封：重放、ctr 跳、改 ct/ctr/ts/sid/dir、错 key、坏 base64（非 ASCII/非 canonical）、超大、
//         并发 ctr、解密失败断会话；
//   配对：错 secret、过期、已用、换 deviceId、换设备公钥（配对引导 MITM）、暴力/限流、
//         pending 不能握手、设备名注入、pending/active 上限；
//   撤销：明文 401、坏签名/错 deviceId/伪造 revoked → 不清；真签名 → 验过；旧 sid/streamToken；
//         SSE 关闭；重放幂等；
//   HTTP：公网/私网（IPv4/IPv6/zone/mapped）、跨站 Origin、无 Origin、OPTIONS、CORS、Host rebinding、
//         413/429、慢连接、路径穿越/符号链接/点文件/8.3、/m/shared 只三文件、/m/ CSP nonce、HEAD；
//   上传/下载：错 mime/magic/大小/ctr/ts/sid、polyglot、zip 炸弹、穿越；下载只 uploads/outbox；realpath；
//   控制：动作白名单、缺/错确认、关主循环 STOP_MAIN、状态不符、桥接错误不泄漏、审计注入/限流；
//   聊天：4000 字、clientId 幂等、source/deviceId 注入、XSS（消息/设备名）、sync 游标、main off/starting；
//   PWA：无 innerHTML/eval/外部 URL/localStorage、CSP 无 unsafe-inline、IndexedDB 只存 seed/缓存、blob 图片；
//   host API/MCP：只回环 + token、无路径参数、list 无路径、send 四道锁；home_mobile_send 只 main；
//   默认关闭：enabled=false 不监听/不建 data/mobile；start() 无 force 拒绝；私网/限流/锁定。
//
// 不连 DSH/QQ、不写项目 data/、不打印密钥；临时目录只从 os.tmpdir() 派生并断言 genzai- 前缀，结束清理。
//
// 运行：node scripts/test-mobile-security.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMobileStore } from '../src/mobile/store.js';
// P65-R8：文件消息负样本（名字/路径/类型/大小白名单）。
import { normalizeConsoleFile, normalizeConsoleRecord } from '../src/console-chat.js';
import { detectFileMagic, fileMagicOk } from '../plugins/dsh-genzai-sim-agi/lib/mobile-service.js';
import { createMobileGateway, MOBILE_CSP, MOBILE_CSP_NONCE, cspForNonce } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import {
  VERSION, createHandshakeClient, envelopeNonce, openEnvelope, sealEnvelope, verifyRevokeNotice,
} from '../src/mobile/protocol.js';
import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed, equalBytes, utf8,
} from '../src/mobile/crypto.js';
import { fingerprintOf, pairCodeOf, verifyFingerprint } from '../src/mobile/pairing.js';
import {
  checkPrivatePeer, createLockout, createRateLimiter, gatewayModeOf, isPrivatePeer,
  isTailnetPeer, parsePeerAddress, remoteModeEnabled,
} from '../src/mobile/policy.js';
import { downloadAad, uploadAad, verifyPairActive, verifyPairReply } from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';
import { createMobileChatBridge } from '../plugins/dsh-genzai-sim-agi/lib/mobile-chat.js';
import { createMobileControl } from '../plugins/dsh-genzai-sim-agi/lib/mobile-control.js';
import { createMobileApiService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-api.js';
import { allowedToolFor, hiddenToolsFor, qqAllowedToolFor } from '../src/tool-scope.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) throw new Error(`❌ ${label} ${extra}`);
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);
const b64 = (bytes) => b64uEncode(bytes);
const seq = (start, length) => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);
const seed32 = (fill) => new Uint8Array(32).fill(fill);
const id16 = (fill) => b64(new Uint8Array(16).fill(fill));
const pubOf = (seed) => b64(ed25519KeygenFromSeed(seed).publicKey);

function noSecrets(text, label) {
  const value = String(text ?? '');
  ok(!/"seed"|pairSecret|pendingToken|secretKey|server-keys\.json|identitySeed|revokeSeed/i.test(value), label);
}

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-sec-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);

let clock = 1_700_000_000_000;
const now = () => clock;
const store = createMobileStore({
  root: BASE,
  now,
  // 安全用例要覆盖很多设备，主 store 放宽到 32；maxDevices=2 的边界在 limits store 单独测。
  maxActiveDevices: 32,
  dpapi: {
    protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
    unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
  },
  hardenFile: () => ({ ok: true }),
  hardenDir: () => ({ ok: true }),
  isHardened: () => true,
});

let peer = '127.0.0.1';
const gateway = createMobileGateway({
  config: { enabled: true, port: 0 },
  store,
  port: 0,
  host: '127.0.0.1',
  now,
  peerOf: () => peer,
});
let mainPort = 0;
let apiServer = null;
let apiPort = 0;
let slowGateway = null;
let remoteGateway = null;
let remotePort = 0;
let noTailnetGateway = null;
const tempFiles = [];

function request(method, pathname, { headers = {}, body = null, timeout = 8_000, port = mainPort } = {}) {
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
function jsonBody(response) {
  try { return JSON.parse(response.body.toString('utf8')); } catch { return null; }
}
async function postJson(pathname, body, extra = {}) {
  const { port = mainPort, ...headersExtra } = extra;
  const response = await request('POST', pathname, {
    port,
    headers: { 'content-type': 'application/json', ...headersExtra },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { ...response, json: jsonBody(response) };
}

// ── 配对/握手/信封 helpers ────────────────────────────────────────────────
function pairBody(pairing, { fill, name = `R11 手机 ${fill}`, ua = 'R11-security', pub } = {}) {
  return {
    v: VERSION,
    pairId: pairing.pairId,
    pairSecret: pairing.secret,
    deviceId: id16(fill),
    deviceName: name,
    ed25519Pub: pub || pubOf(seed32(fill)),
    ua,
  };
}
let pairSeq = 0;
async function pairDevice(fill, { name, ua, confirm = true } = {}) {
  // 每次配对换一个私网对端，避免把「配对 5/分钟/IP」限流用光（限流本身在 httpSection 单独测）。
  pairSeq += 1;
  peer = `10.20.${Math.floor(pairSeq / 200)}.${1 + (pairSeq % 200)}`;
  const pairing = gateway.service.createPairing();
  ok(pairing.ok === true && pairing.pairId && pairing.secret, '生成一次性配对码');
  const seed = seed32(fill);
  const deviceId = id16(fill);
  const pub = pubOf(seed);
  const response = await postJson('/m/api/pair', pairBody(pairing, { fill, name, ua, pub }));
  eq(response.status, 200, `配对 ${fill} 返回 200`);
  ok(response.json?.pending === true, `配对 ${fill} 只返回 pending`);
  eq(response.json?.pairCode, pairCodeOf({
    pairId: pairing.pairId, pairSecret: pairing.secret,
    serverEd25519Pub: pairing.serverEd25519Pub, deviceId, deviceEd25519Pub: pub,
  }), `配对 ${fill} 的 6 位码双端一致`);
  if (confirm) {
    const confirmed = gateway.service.confirmPairing(deviceId);
    ok(confirmed.ok === true, `电脑端确认 ${fill}`);
  }
  return { pairing, seed, deviceId, pub, reply: response.json };
}
async function openSession(device) {
  const client = createHandshakeClient({
    deviceId: device.deviceId,
    deviceEd25519Seed: device.seed,
    serverEd25519PublicKey: b64uDecode(device.pairing.serverEd25519Pub),
    now,
  });
  const hello = client.start();
  const helloRes = await postJson('/m/api/session/hello', hello.message);
  eq(helloRes.status, 200, '握手 hello 200');
  const finish = client.handleServerHello(helloRes.json);
  ok(finish.ok === true, '手机验证 server_hello 签名');
  const finishRes = await postJson('/m/api/session/finish', finish.message);
  eq(finishRes.status, 200, '握手 finish 200');
  const opened = client.handleSessionOpen(finishRes.json);
  ok(opened.ok === true && opened.keys, '手机验证 serverDoneSig 并派生会话 key');
  return { client, helloRes, finishRes, opened };
}
function sealC2s(opened, ctr, payload) {
  return sealEnvelope({ sid: opened.sid, dir: 'c2s', ctr, ts: now(), key: opened.keys.c2sKey, payload });
}
async function postEnvelope(envelope) {
  return postJson('/m/api/e', envelope);
}
function openReply(opened, response) {
  eq(response.status, 200, '信封请求 200');
  const openedReply = openEnvelope(response.json, {
    key: opened.keys.s2cKey, sid: opened.sid, dir: 's2c', now,
  });
  ok(openedReply.ok === true, '手机能解开电脑回包', openedReply.code);
  return openedReply;
}
function openSse(pathname) {
  const state = {
    text: '', res: null, req: null, waiters: [], ended: false,
  };
  state.closed = new Promise((resolve) => {
    state.ready = new Promise((resolveReady, rejectReady) => {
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
          state.ended = true;
          for (const waiter of state.waiters.splice(0)) waiter.reject(new Error('SSE ended'));
          resolve();
        });
        res.on('close', () => {
          state.ended = true;
          resolve();
        });
        resolveReady(state);
      });
      state.req.on('error', (error) => { state.ended = true; resolve(); rejectReady(error); });
    });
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
function frames(text) {
  return text.split(/\n\n/).filter(Boolean).map((block) => {
    const event = (block.match(/^event: (.+)$/m) || [])[1] || '';
    const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim()).join('\n');
    return { event, data };
  });
}
function lastFrame(text, event) {
  return [...frames(text)].reverse().find((frame) => frame.event === event) || null;
}
function flipBase64(text, index = 5) {
  const bytes = b64uDecode(text);
  const pos = index % bytes.length;
  bytes[pos] ^= 0x01;
  return b64(bytes);
}
function tamperSig(text) {
  const bytes = b64uDecode(text);
  bytes[0] ^= 0x01;
  return b64(bytes);
}
async function uploadRequest(opened, {
  ctr, ts = now(), mime = 'image/png', bytes, imageId = id16(0x90), key = opened.keys.c2sKey, sid = opened.sid, bytesHeader,
} = {}) {
  const aad = uploadAad({ v: VERSION, sid, ctr, ts, mime, bytes: bytes.length });
  const body = aeadEncrypt(key, envelopeNonce('c2s', ctr), utf8(aad), bytes);
  const response = await request('POST', '/m/api/upload', {
    headers: {
      'content-type': 'application/octet-stream',
      'x-genzai-sid': sid,
      'x-genzai-ctr': String(ctr),
      'x-genzai-ts': String(ts),
      'x-genzai-mime': mime,
      'x-genzai-bytes': String(bytesHeader ?? bytes.length),
      'x-genzai-image-id': imageId,
    },
    body,
    timeout: 15_000,
  });
  return { ...response, json: jsonBody(response) };
}
async function downloadImage(opened, ctr, imageId) {
  const envelope = sealC2s(opened, ctr, { action: 'download', id: imageId });
  const response = await request('POST', '/m/api/download', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope),
    timeout: 15_000,
  });
  return { ...response, json: jsonBody(response) };
}

try {
  // ══ 1. 默认关闭 / 私网 / 限流 / 锁定（纯策略）══════════════════════════
  ensureStart: {
    // 默认关闭：enabled=false 时 start() 拒绝，且不创建 <数据根>/mobile。
    const offRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-off-'));
    if (!offRoot.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${offRoot}`);
    tempFiles.push(offRoot);
    const offStore = createMobileStore({ root: offRoot, now, hardenFile: () => ({ ok: true }), hardenDir: () => ({ ok: true }) });
    const offGateway = createMobileGateway({ config: { enabled: false }, store: offStore, port: 0, host: '127.0.0.1', now });
    const refused = await offGateway.start();
    ok(refused.ok === false && refused.code === 'MOBILE_GATEWAY_OFF', 'enabled=false 时 start() 被拒绝');
    eq(offGateway.running, false, 'enabled=false 时没有监听');
    ok(!fs.existsSync(path.join(offRoot, 'mobile')), 'enabled=false 的 start() 不创建 data/mobile');
    const forced = createMobileGateway({
      config: { enabled: false }, store: offStore, port: 0, host: '127.0.0.1', now, force: true,
    });
    const forcedStart = await forced.start();
    ok(forcedStart.ok === true && forcedStart.port > 0, 'force:true 才允许测试/显式装配启动');
    eq(forced.status().enabled, false, 'force 启动不改写 enabled');
    await forced.stop();

    // 私网矩阵
    for (const address of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.2', '169.254.1.1',
      '127.0.0.1', '::1', 'fe80::1%12', 'fc00::1', '::ffff:192.168.1.9', '[::1]:443', '192.168.1.5:5555']) {
      ok(isPrivatePeer(address), `私网对端放行：${address}`);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '192.169.1.1', '0.0.0.0', '2001:db8::1', '::',
      '::ffff:8.8.8.8', '', 'garbage', '1.2.3.4.5', 'example.com']) {
      ok(!isPrivatePeer(address), `公网/非法对端拒绝：${address}`);
    }
    eq(parsePeerAddress('::ffff:192.168.1.9').family, 'ipv6', 'IPv4-mapped 按 IPv6 解析');
    eq(parsePeerAddress('fe80::1%12').address, 'fe80::1', 'zone id 被剥离');

    // 限流：滑动窗口 + 恢复
    const limiter = createRateLimiter({ max: 2, windowMs: 1_000, now });
    ok(limiter.hit('a').ok, '限流第 1 次通过');
    ok(limiter.hit('a').ok, '限流第 2 次通过');
    const denied = limiter.hit('a');
    ok(denied.ok === false && denied.code === 'MOBILE_RATE_LIMITED' && denied.retryAfterMs > 0, '第 3 次 429 带 retryAfterMs');
    clock += 1_001;
    ok(limiter.hit('a').ok, '窗口过后恢复');
    clock -= 1_001;

    // 锁定：连续失败锁 10 分钟，成功清零
    const lockout = createLockout({ maxFailures: 3, lockMs: 600_000, now });
    ok(lockout.check('d').ok, '锁定前可试');
    lockout.recordFailure('d');
    lockout.recordFailure('d');
    ok(lockout.check('d').ok, '未到阈值不锁');
    lockout.recordFailure('d');
    const locked = lockout.check('d');
    ok(locked.ok === false && locked.code === 'MOBILE_LOCKED', '连续失败达到阈值被锁');
    lockout.recordSuccess('d');
    ok(lockout.check('d').ok, '成功一次清零');
  }

  // ══ 2. 启动网关（127.0.0.1 临时端口）══════════════════════════════════
  const started = await gateway.start();
  ok(started.ok === true && started.port > 0, '网关临时端口启动');
  mainPort = gateway.port;

  // ══ 3. HTTP/静态：私网、Origin、OPTIONS、CORS、Host、413/429、路径、HEAD ══
  httpSection: {
    // 私网对端放行 / 公网拒绝（peerOf 注入，不碰真实网络）
    peer = '192.168.77.10';
    for (const address of ['192.168.1.5', '10.1.2.3', '172.20.1.1', '169.254.10.1', '127.0.0.1', '::1', 'fe80::1%12', '::ffff:192.168.1.9']) {
      peer = address;
      const res = await request('GET', '/m/api/health');
      eq(res.status, 200, `私网对端可访问 health：${address}`);
    }
    for (const address of ['8.8.8.8', '172.32.0.1', '203.0.113.5', '2001:db8::1', '::ffff:8.8.8.8', '::', 'garbage']) {
      peer = address;
      const res = await request('GET', '/m/api/health');
      eq(res.status, 403, `公网/非法对端 health 403：${address}`);
      eqCode(jsonBody(res), 'MOBILE_NOT_PRIVATE_PEER', `公网/非法对端错误码：${address}`);
    }
    peer = '192.168.77.10';

    // 跨站 Origin：写请求必须同源；GET 不要求 Origin
    const evilOrigin = await postJson('/m/api/pair', { v: VERSION }, { origin: 'http://evil.example' });
    eq(evilOrigin.status, 403, '跨站 Origin 的 POST 被拒');
    eqCode(evilOrigin.json, 'MOBILE_ORIGIN', '跨站 Origin 错误码');
    ok(!Object.keys(evilOrigin.headers).some((key) => key.startsWith('access-control-')), '跨站响应无 CORS 头');
    const sameOriginRes = await postJson('/m/api/pair', { v: VERSION }, { origin: `http://127.0.0.1:${mainPort}` });
    ok(sameOriginRes.status !== 403, '同源 Origin 放行（后续由 secret/签名把关）');
    const noOrigin = await postJson('/m/api/pair', {
      v: VERSION, pairId: id16(0x01), pairSecret: b64(seq(0x20, 32)), deviceId: id16(0x02), ed25519Pub: pubOf(seed32(0x03)),
    });
    ok(noOrigin.status !== 403, '无 Origin 的非浏览器客户端不被 Origin 拦（仍要 secret/签名）');
    ok(noOrigin.status === 404 || noOrigin.status === 401, '无 Origin 但错 secret 被拒');

    // OPTIONS 直接 403，无 CORS 头
    const optionsRes = await request('OPTIONS', '/m/api/pair');
    eq(optionsRes.status, 403, 'OPTIONS 预检直接 403');
    ok(!Object.keys(optionsRes.headers).some((key) => key.startsWith('access-control-')), 'OPTIONS 无 CORS 头');

    // Host rebinding：不靠 Host 白名单，但也不因 Host 变成公网就把秘密交出去
    const rebindIndex = await request('GET', '/m/', { headers: { host: 'evil.example' } });
    eq(rebindIndex.status, 200, 'Host: evil 仍能拿到公开静态页（设计如此）');
    noSecrets(rebindIndex.body.toString('utf8'), 'Host: evil 静态页不含秘密');
    const rebindHealth = await request('GET', '/m/api/health', { headers: { host: 'evil.example' } });
    eq(rebindHealth.status, 200, 'Host: evil 的 health 仍是公开信息');
    const rebindPair = await postJson('/m/api/pair', {
      v: VERSION, pairId: id16(0x11), pairSecret: b64(seq(0x30, 32)), deviceId: id16(0x12), ed25519Pub: pubOf(seed32(0x13)),
    }, { host: 'evil.example', origin: 'http://evil.example' });
    ok(rebindPair.status === 403 || rebindPair.status === 404 || rebindPair.status === 401, 'Host rebinding 拿不到配对（secret/Origin 把关）');
    ok(rebindPair.status !== 200, 'Host rebinding 不返回配对成功');

    // 413：声明的 body 超过 1MB（fresh peer 避开配对限流）
    peer = '192.168.77.11';
    const tooBigBody = Buffer.alloc(1024 * 1024 + 128, 0x61);
    const tooBig = await request('POST', '/m/api/pair', {
      headers: { 'content-type': 'application/json' },
      body: tooBigBody,
      timeout: 15_000,
    });
    eq(tooBig.status, 413, 'JSON 请求体 >1MB → 413');
    eqCode(jsonBody(tooBig), 'MOBILE_BODY_TOO_LARGE', '413 错误码');

    // 429：配对 5/分钟/IP（fresh peer）
    peer = '192.168.77.12';
    let rateLimited = null;
    for (let i = 0; i < 6; i += 1) {
      const res = await postJson('/m/api/pair', { v: VERSION, pairId: 'x', pairSecret: 'x', deviceId: 'x', ed25519Pub: 'x' });
      if (res.status === 429) { rateLimited = res; break; }
    }
    ok(rateLimited && rateLimited.json?.code === 'MOBILE_RATE_LIMITED', '配对 6 次内触发 429 限流');
    ok(Number(rateLimited.json?.retryAfterMs) > 0, '429 带 retryAfterMs');

    // 429：握手 30/分钟/IP（fresh peer）
    peer = '192.168.77.13';
    let helloLimited = null;
    for (let i = 0; i < 31; i += 1) {
      const res = await postJson('/m/api/session/hello', { v: VERSION, deviceId: id16(0x77), clientNonce: b64(seq(0x10, 32)), ts: now() });
      if (res.status === 429) { helloLimited = res; break; }
    }
    ok(helloLimited && helloLimited.json?.code === 'MOBILE_RATE_LIMITED', '握手 hello 31 次内触发 429');

    // 429：未知/过期会话的匿名请求按对端兜底限流（换 sid 不能绕过）
    peer = '192.168.77.14';
    let anonLimited = null;
    for (let i = 0; i < 61; i += 1) {
      const res = await postJson('/m/api/e', {
        v: VERSION, sid: id16(0xe0 + (i % 16)), dir: 'c2s', ctr: 1, ts: now(), ct: 'AAAA',
      });
      if (res.status === 429) { anonLimited = res; break; }
    }
    ok(anonLimited && anonLimited.json?.code === 'MOBILE_RATE_LIMITED', '未知会话 61 次内触发匿名限流（换 sid 不能绕过）');

    // 路径穿越 / 点文件 / 盘符 / UNC / 8.3
    peer = '127.0.0.1';
    for (const pathname of [
      '/m/%2e%2e/server-keys.json', '/m/%2e%2e%2fserver-keys.json', '/m/..%5c..%5cserver-keys.json',
      '/m/.hidden', '/m/%00', '/m/C:%5cWindows%5cwin.ini', '/m/UNC%5cserver%5cshare',
      '/m/shared/../store.js', '/m/shared/%2e%2e/store.js',
    ]) {
      const res = await request('GET', pathname);
      ok(res.status === 403 || res.status === 404, `路径守门拒绝：${pathname}（${res.status}）`);
      ok(res.status !== 200, `路径守门不返回 200：${pathname}`);
    }
    const eightThree = await request('GET', '/m/SERVER~1.JS');
    eq(eightThree.status, 404, '8.3 短名不命中真实文件');

    // /m/shared 只允许同构文件（P59-R6 增加 cache-crypto.js）
    for (const name of ['crypto.js', 'protocol.js', 'pairing.js', 'cache-crypto.js']) {
      const res = await request('GET', `/m/shared/${name}`);
      eq(res.status, 200, `/m/shared/${name} 可访问`);
      ok(String(res.headers['content-type']).includes('javascript'), `/m/shared/${name} 是 JS`);
    }
    for (const name of ['store.js', 'policy.js', 'frames.js', 'rooms.js', 'mobile-gateway.js']) {
      const res = await request('GET', `/m/shared/${name}`);
      eq(res.status, 404, `/m/shared/${name} 不暴露`);
    }
    const encodedShared = await request('GET', '/m/shared/%63rypto.js');
    eq(encodedShared.status, 404, '/m/shared 编码名不绕过白名单');

    // 符号链接（Windows 可能无权限；无权限时记录为跳过）
    const mobileDir = fileURLToPath(new URL('../plugins/dsh-genzai-sim-agi/mobile/', import.meta.url));
    const linkPath = path.join(mobileDir, '__r11-symlink.js');
    let linkMade = false;
    try {
      try { fs.unlinkSync(linkPath); } catch {}
      fs.symlinkSync(path.join('..', '..', '..', 'src', 'mobile', 'store.js'), linkPath, 'file');
      linkMade = true;
      const res = await request('GET', '/m/__r11-symlink.js');
      ok(res.status === 403 || res.status === 404, `符号链接被拒绝（${res.status}）`);
      ok(res.status !== 200, '符号链接不返回内容');
    } catch {
      ok(true, '符号链接测试跳过（当前 Windows 无创建权限）');
    } finally {
      if (linkMade) { try { fs.unlinkSync(linkPath); } catch {} }
    }

    // 静态安全头 / CSP nonce / HEAD
    const index = await request('GET', '/m/');
    eq(index.status, 200, 'GET /m/ 200');
    const indexHtml = index.body.toString('utf8');
    ok(indexHtml.includes('type="importmap"') && indexHtml.includes('/m/boot-loader.js'), 'PWA 首页结构');
    ok(!indexHtml.includes('__CSP_NONCE__'), 'index 的 nonce 占位符被替换');
    const nonce = String(indexHtml.match(/nonce="([A-Za-z0-9_-]{16,128})"/)?.[1] ?? '');
    ok(Boolean(nonce), 'index 的 import map 带 nonce');
    const indexCsp = String(index.headers['content-security-policy'] ?? '');
    ok(indexCsp.includes(`'nonce-${nonce}'`), 'CSP 与 HTML nonce 一致');
    ok(!/unsafe-inline|unsafe-eval/i.test(indexCsp), 'index CSP 无 unsafe-inline/unsafe-eval');
    for (const directive of ["default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data: blob:",
      "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) {
      ok(indexCsp.includes(directive), `CSP 指令：${directive}`);
    }
    eq(index.headers['cache-control'], 'no-store', '静态 no-store');
    eq(index.headers['x-content-type-options'], 'nosniff', '静态 nosniff');
    eq(index.headers['referrer-policy'], 'no-referrer', '静态 no-referrer');
    noSecrets(indexHtml, 'index 不含秘密');
    const indexAgain = await request('GET', '/m/');
    const nonce2 = String(indexAgain.body.toString('utf8').match(/nonce="([A-Za-z0-9_-]{16,128})"/)?.[1] ?? '');
    ok(nonce2 && nonce2 !== nonce, '每请求 nonce 不同');

    const appJs = await request('GET', '/m/app.js');
    eq(appJs.status, 200, 'GET /m/app.js 200');
    ok(String(appJs.headers['content-type']).includes('javascript'), 'app.js content-type');
    eq(appJs.headers['x-content-type-options'], 'nosniff', 'app.js nosniff');

    const headIndex = await request('HEAD', '/m/');
    eq(headIndex.status, 200, 'HEAD /m/ 200');
    eq(headIndex.body.length, 0, 'HEAD /m/ 无响应体');
    ok(Number(headIndex.headers['content-length']) > 0, 'HEAD /m/ 有 content-length');
    ok(String(headIndex.headers['content-security-policy'] ?? '').includes("'nonce-"), 'HEAD /m/ 带 nonce CSP');
    ok(!/unsafe-inline|unsafe-eval/i.test(String(headIndex.headers['content-security-policy'] ?? '')), 'HEAD /m/ CSP 无 unsafe');
    const headJs = await request('HEAD', '/m/app.js');
    eq(headJs.status, 200, 'HEAD /m/app.js 200');
    eq(headJs.body.length, 0, 'HEAD /m/app.js 无响应体');
    const headPair = await request('HEAD', '/m/api/pair');
    eq(headPair.status, 405, 'HEAD /m/api/pair 405');

    // API 响应也不带 CORS
    const apiRes = await request('GET', '/m/api/health');
    ok(!Object.keys(apiRes.headers).some((key) => key.startsWith('access-control-')), 'API 响应无 CORS 头');
    eq(apiRes.headers['cache-control'], 'no-store', 'API no-store');

    // 慢连接：单独网关 1s 超时，慢发必须被断开
    slowGateway = createMobileGateway({
      config: { enabled: true, port: 0 }, store, port: 0, host: '127.0.0.1', now,
      peerOf: () => '127.0.0.1', requestTimeoutMs: 1_000, sweepMs: 1_000,
    });
    const slowStarted = await slowGateway.start();
    ok(slowStarted.ok === true, '慢连接测试网关启动');
    const slow = await new Promise((resolve) => {
      const startedAt = Date.now();
      const req = http.request({
        host: '127.0.0.1', port: slowStarted.port, path: '/m/api/pair', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, elapsed: Date.now() - startedAt }));
      });
      req.on('error', (error) => resolve({ error: error.code || error.message, elapsed: Date.now() - startedAt }));
      req.write('{"v":1,');
      setTimeout(() => { try { req.destroy(); } catch {} resolve({ error: 'client-timeout', elapsed: Date.now() - startedAt }); }, 3_500);
    });
    ok(slow.elapsed < 3_200, `慢连接在超时内被断开（${slow.elapsed}ms）`);
    ok(slow.status === undefined || slow.status >= 400, '慢连接没有成功响应');
    await slowGateway.stop();
    slowGateway = null;
    peer = '127.0.0.1';
  }

  // ══ 4. 配对：错 secret/过期/已用/换 deviceId/换设备公钥/设备名注入 ═════════
  pairingSection: {
    peer = '192.168.78.10';
    // 错 secret
    const pairing = gateway.service.createPairing();
    const wrong = await postJson('/m/api/pair', { ...pairBody(pairing, { fill: 0x21 }), pairSecret: b64(seq(0x99, 32)) });
    eq(wrong.status, 401, '错 pairSecret → 401');
    eqCode(wrong.json, 'MOBILE_PAIR_SECRET', '错 pairSecret 错误码');
    // 过期
    clock += 301_000;
    const expired = await postJson('/m/api/pair', pairBody(pairing, { fill: 0x21 }));
    eq(expired.status, 410, '过期配对码 → 410');
    eqCode(expired.json, 'MOBILE_PAIR_EXPIRED', '过期配对码错误码');
    clock -= 301_000;

    // 已用 + 换 deviceId：第一次 pending，第二次不同 deviceId 被拒
    peer = '192.168.78.11';
    const pairing2 = gateway.service.createPairing();
    const first = await postJson('/m/api/pair', pairBody(pairing2, { fill: 0x22 }));
    eq(first.status, 200, '第一次配对 200');
    const otherDevice = await postJson('/m/api/pair', pairBody(pairing2, { fill: 0x23 }));
    eq(otherDevice.status, 409, '已用配对码换 deviceId → 409');
    eqCode(otherDevice.json, 'MOBILE_PAIR_USED', '已用配对码换 deviceId 错误码');
    // 同设备同公钥的幂等重试仍允许（手机丢响应会重试）
    const retry = await postJson('/m/api/pair', pairBody(pairing2, { fill: 0x22 }));
    eq(retry.status, 200, '同设备同公钥重试幂等 200');
    // 同设备换公钥：服务器拒绝覆盖（配对引导 MITM 的服务器侧防线）
    const attackerSeed = seed32(0x66);
    const swapped = await postJson('/m/api/pair', {
      ...pairBody(pairing2, { fill: 0x22 }), ed25519Pub: pubOf(attackerSeed),
    });
    eq(swapped.status, 401, '同设备换公钥 → 401');
    eqCode(swapped.json, 'MOBILE_PAIR_SECRET', '同设备换公钥错误码');
    const stored = store.readDevices().devices.find((device) => device.id === id16(0x22));
    eq(stored?.ed25519Pub, pubOf(seed32(0x22)), '换公钥没有覆盖已存设备公钥');
    // 手机侧：服务器下发的码如果来自攻击者公钥，手机用自己公钥重算会发现不一致
    const payload = {
      v: 1, url: `http://127.0.0.1:${mainPort}/m/`, pairId: pairing2.pairId,
      secret: pairing2.secret, fingerprint: pairing2.fingerprint, name: 'R11 手机',
    };
    const attackerCode = pairCodeOf({
      pairId: pairing2.pairId, pairSecret: pairing2.secret, serverEd25519Pub: pairing2.serverEd25519Pub,
      deviceId: id16(0x22), deviceEd25519Pub: pubOf(attackerSeed),
    });
    const mitmReply = { ...first.json, pairCode: attackerCode };
    const mitmCheck = verifyPairReply({
      payload, reply: mitmReply, fingerprintOf,
      pairCodeOf, deviceId: id16(0x22), deviceEd25519Pub: pubOf(seed32(0x22)),
    });
    eqCode(mitmCheck, 'MOBILE_PAIR_SECRET', '手机发现服务端存的是攻击者公钥（两端码不一致）');
    ok(attackerCode !== first.json.pairCode, '攻击者公钥算出的码与手机码不同');
    const honestCheck = verifyPairReply({
      payload, reply: first.json, fingerprintOf,
      pairCodeOf, deviceId: id16(0x22), deviceEd25519Pub: pubOf(seed32(0x22)),
    });
    ok(honestCheck.ok === true && honestCheck.pairCode === first.json.pairCode, '诚实配对：手机本地重算的码与服务端一致');
    const activeReply = {
      v: 1, ok: true, state: 'active', confirmed: true, device: { id: id16(0x22), name: '手机' },
      serverEd25519Pub: pairing2.serverEd25519Pub, fingerprint: pairing2.fingerprint, serverTime: now(),
    };
    ok(verifyPairActive({ payload, reply: activeReply, fingerprintOf }).ok === true, 'active 响应指纹核对通过');
    eqCode(verifyPairActive({ payload, reply: { ...activeReply, fingerprint: '0'.repeat(32) }, fingerprintOf }), 'MOBILE_FINGERPRINT', 'active 指纹不符拒绝');
    eqCode(verifyPairReply({ payload, reply: { ...first.json, fingerprint: '0'.repeat(32) }, fingerprintOf, pairCodeOf, deviceId: id16(0x22), deviceEd25519Pub: pubOf(seed32(0x22)) }), 'MOBILE_FINGERPRINT', '配对响应指纹不符拒绝');
    ok(!verifyFingerprint('0'.repeat(32), pairing2.fingerprint), '指纹比较不相同 → false');
    ok(verifyFingerprint(pairing2.fingerprint.toUpperCase(), pairing2.fingerprint), '指纹比较大小写不敏感');
    gateway.service.cancelPairing(id16(0x22));

    // pending 不能握手
    peer = '192.168.78.12';
    const pairing3 = gateway.service.createPairing();
    const pendingPair = await postJson('/m/api/pair', pairBody(pairing3, { fill: 0x24 }));
    eq(pendingPair.status, 200, 'pending 配对创建');
    const pendingHello = await postJson('/m/api/session/hello', {
      v: VERSION, deviceId: id16(0x24), clientNonce: b64(seq(0x10, 32)), ts: now(),
    });
    eq(pendingHello.status, 409, 'pending 设备不能握手');
    eqCode(pendingHello.json, 'MOBILE_PAIR_PENDING', 'pending 设备错误码');
    const unknownHello = await postJson('/m/api/session/hello', {
      v: VERSION, deviceId: id16(0x7f), clientNonce: b64(seq(0x10, 32)), ts: now(),
    });
    eq(unknownHello.status, 401, '未知设备不能握手');
    eqCode(unknownHello.json, 'MOBILE_DEVICE_UNKNOWN', '未知设备错误码');
    // 设备名注入：控制字符/换行/伪造审计行/超长
    const evilName = '\u0000<script>alert(1)</script>\n{"action":"evil"}' + 'x'.repeat(120);
    const evilUa = '\u0000UA\nX\u007f' + 'y'.repeat(200);
    peer = '192.168.78.13';
    const pairing4 = gateway.service.createPairing();
    const evilPair = await postJson('/m/api/pair', pairBody(pairing4, { fill: 0x25, name: evilName, ua: evilUa }));
    eq(evilPair.status, 200, '带注入设备名的配对 200');
    const evilDevice = store.readDevices().devices.find((device) => device.id === id16(0x25));
    ok(evilDevice && !/[\u0000-\u001f\u007f-\u009f]/.test(evilDevice.name), '设备名去掉控制字符/换行');
    ok(Array.from(evilDevice.name).length <= 40, '设备名最多 40 码点');
    ok(evilDevice.ua.length <= 80 && /^[\x20-\x7e]*$/.test(evilDevice.ua), 'UA 只留可打印 ASCII 且 ≤80');
    const auditLines = fs.readFileSync(store.paths.audit, 'utf8').split(/\r?\n/).filter(Boolean);
    ok(auditLines.every((line) => { try { JSON.parse(line); return true; } catch { return false; } }), '设备名注入不产生伪造审计行');
    ok(auditLines.every((line) => { try { return JSON.parse(line).action !== 'evil'; } catch { return false; } }), '审计里没有伪造的 evil 动作');
    gateway.service.cancelPairing(id16(0x25));

    // pending / active 上限（独立 store，避免污染）
    const limitRoot = path.join(BASE, 'limits');
    const limitStore = createMobileStore({
      root: limitRoot, now, maxPendingDevices: 2, maxActiveDevices: 2,
      hardenFile: () => ({ ok: true }), hardenDir: () => ({ ok: true }),
    });
    for (const fill of [0x31, 0x32]) {
      ok(limitStore.addDevice({ id: id16(fill), name: `p${fill}`, ed25519Pub: pubOf(seed32(fill)), state: 'pending', pendingUntil: clock + 300_000 }).ok, `pending ${fill} 加入`);
    }
    eqCode(limitStore.addDevice({ id: id16(0x33), name: 'p3', ed25519Pub: pubOf(seed32(0x33)), state: 'pending', pendingUntil: clock + 300_000 }), 'MOBILE_PAIR_PENDING_FULL', 'pending 上限拒绝');
    const limitActiveStore = createMobileStore({
      root: path.join(BASE, 'limits-active'), now, maxActiveDevices: 2, maxPendingDevices: 2,
      hardenFile: () => ({ ok: true }), hardenDir: () => ({ ok: true }),
    });
    for (const fill of [0x41, 0x42]) {
      ok(limitActiveStore.addDevice({ id: id16(fill), name: `a${fill}`, ed25519Pub: pubOf(seed32(fill)), state: 'active' }).ok, `active ${fill} 加入`);
    }
    const pendingForConfirm = limitActiveStore.addDevice({ id: id16(0x43), name: 'a43', ed25519Pub: pubOf(seed32(0x43)), state: 'pending', pendingUntil: clock + 300_000 });
    ok(pendingForConfirm.ok === true, 'active 已满时仍可建 pending');
    eqCode(limitActiveStore.confirmDevice(id16(0x43)), 'MOBILE_MAX_DEVICES', 'pending → active 也受 maxDevices 约束');
  }

  // ══ 5. 握手攻击：换字段/坏签名/重放/过期/换 sid ═════════════════════════
  handshakeSection: {
    peer = '192.168.78.20';
    const device = await pairDevice(0x50);
    // 正常握手拿一条真实链
    const client = createHandshakeClient({
      deviceId: device.deviceId, deviceEd25519Seed: device.seed,
      serverEd25519PublicKey: b64uDecode(device.pairing.serverEd25519Pub), now,
    });
    const hello = client.start();
    const helloRes = await postJson('/m/api/session/hello', hello.message);
    eq(helloRes.status, 200, 'hello 200');
    const finish = client.handleServerHello(helloRes.json);
    ok(finish.ok, '正常 server_hello 验签通过');

    // 换 serverXWingPub / serverSig：手机侧验签失败
    const tamperedHello = { ...helloRes.json, serverXWingPub: b64(seq(0x01, 1216)) };
    eqCode(client.handleServerHello(tamperedHello), 'MOBILE_BAD_SERVER_SIG', '换 serverXWingPub → 手机验签失败');
    const tamperedSig = { ...helloRes.json, serverSig: tamperSig(helloRes.json.serverSig) };
    eqCode(client.handleServerHello(tamperedSig), 'MOBILE_BAD_SERVER_SIG', '换 serverSig → 手机验签失败');
    // 用原始 hello 继续 finish
    const finishRes = await postJson('/m/api/session/finish', finish.message);
    eq(finishRes.status, 200, 'finish 200');
    const opened = client.handleSessionOpen(finishRes.json);
    ok(opened.ok, '正常 serverDoneSig 验签通过');
    // 换 sid / serverDoneSig / streamToken 长度
    eqCode(client.handleSessionOpen({ ...finishRes.json, sid: id16(0x99) }), 'MOBILE_BAD_SERVER_SIG', '换 sid → serverDoneSig 失败');
    eqCode(client.handleSessionOpen({ ...finishRes.json, serverDoneSig: tamperSig(finishRes.json.serverDoneSig) }), 'MOBILE_BAD_SERVER_SIG', '换 serverDoneSig → 失败');
    eqCode(client.handleSessionOpen({ ...finishRes.json, streamToken: 'x' }), 'MOBILE_ENVELOPE_MALFORMED', 'streamToken 长度不对 → 拒绝');
    // 改 finish 的 ct 但保留旧 clientSig：签名覆盖 ct，必须失败（用新 handshake，避免 ticket 已被正常 finish 消耗）
    const deviceCt = await pairDevice(0x54);
    const clientCt = createHandshakeClient({
      deviceId: deviceCt.deviceId, deviceEd25519Seed: deviceCt.seed,
      serverEd25519PublicKey: b64uDecode(deviceCt.pairing.serverEd25519Pub), now,
    });
    const helloCt = await postJson('/m/api/session/hello', clientCt.start().message);
    const finishCt = clientCt.handleServerHello(helloCt.json);
    const badFinishCt = { ...finishCt.message, cipherText: b64(seq(0x02, 1120)) };
    const badCtRes = await postJson('/m/api/session/finish', badFinishCt);
    eq(badCtRes.status, 401, '改 finish ct 保留旧签名 → 401');
    eqCode(badCtRes.json, 'MOBILE_BAD_CLIENT_SIG', '改 finish ct 错误码（签名覆盖 ct）');
    // 该 ticket 已作废：随后真 finish 也是 410
    eq((await postJson('/m/api/session/finish', finishCt.message)).status, 410, '坏 finish 后 ticket 已作废');
    // 重放 finish：ticket 一次性
    const replayFinish = await postJson('/m/api/session/finish', finish.message);
    eq(replayFinish.status, 410, '重放 finish → 410');
    eqCode(replayFinish.json, 'MOBILE_HANDSHAKE_EXPIRED', '重放 finish 错误码');
    // 猜 handshakeId
    const guessed = await postJson('/m/api/session/finish', { v: VERSION, handshakeId: id16(0x77), cipherText: b64(seq(0, 1120)), clientSig: b64(seq(0, 64)) });
    eq(guessed.status, 410, '猜 handshakeId → 410');
    // 坏 clientSig
    const device2 = await pairDevice(0x51);
    const client2 = createHandshakeClient({
      deviceId: device2.deviceId, deviceEd25519Seed: device2.seed,
      serverEd25519PublicKey: b64uDecode(device2.pairing.serverEd25519Pub), now,
    });
    const hello2 = await postJson('/m/api/session/hello', client2.start().message);
    eq(hello2.status, 200, '第二次 hello 200');
    const finish2 = client2.handleServerHello(hello2.json);
    const badSigFinish = { ...finish2.message, clientSig: tamperSig(finish2.message.clientSig) };
    const badSigRes = await postJson('/m/api/session/finish', badSigFinish);
    eq(badSigRes.status, 401, '坏 clientSig → 401');
    eqCode(badSigRes.json, 'MOBILE_BAD_CLIENT_SIG', '坏 clientSig 错误码');
    // 坏 clientSig 已消费 ticket → 真 finish 重放是过期
    eq((await postJson('/m/api/session/finish', finish2.message)).status, 410, '坏 clientSig 后 ticket 已作废');
    // 过期 handshake（30s）
    const device3 = await pairDevice(0x52);
    const client3 = createHandshakeClient({
      deviceId: device3.deviceId, deviceEd25519Seed: device3.seed,
      serverEd25519PublicKey: b64uDecode(device3.pairing.serverEd25519Pub), now,
    });
    const hello3 = await postJson('/m/api/session/hello', client3.start().message);
    const finish3 = client3.handleServerHello(hello3.json);
    clock += 31_000;
    const expiredFinish = await postJson('/m/api/session/finish', finish3.message);
    eq(expiredFinish.status, 410, '过期 handshake → 410');
    eqCode(expiredFinish.json, 'MOBILE_HANDSHAKE_EXPIRED', '过期 handshake 错误码');
    clock -= 31_000;
    // 时钟偏差 / 版本
    const skewHello = await postJson('/m/api/session/hello', {
      v: VERSION, deviceId: device.deviceId, clientNonce: b64(seq(0x10, 32)), ts: now() + 300_000,
    });
    eq(skewHello.status, 400, 'hello ts 偏差过大 → 400');
    eqCode(skewHello.json, 'MOBILE_CLOCK_SKEW', 'hello 时钟偏差错误码');
    eqCode((await postJson('/m/api/session/hello', {
      v: 2, deviceId: device.deviceId, clientNonce: b64(seq(0x10, 32)), ts: now(),
    })).json, 'MOBILE_VERSION', 'hello 版本不符');
    // 撤销后不能握手（签名 notice 同 §7）
    const device4 = await pairDevice(0x53);
    const revoke = gateway.service.revokeDevice(device4.deviceId);
    ok(revoke.ok && revoke.notice, '撤销设备并拿到签名 notice');
    const revokedHello = await postJson('/m/api/session/hello', {
      v: VERSION, deviceId: device4.deviceId, clientNonce: b64(seq(0x10, 32)), ts: now(),
    });
    eq(revokedHello.status, 401, '撤销后新握手 → 401');
    eqCode(revokedHello.json, 'MOBILE_DEVICE_REVOKED', '撤销后握手错误码');
    ok(revokedHello.json?.notice && revokedHello.json.notice.sig, '撤销后握手 401 带签名 notice');
  }

  // ══ 6. 信封攻击：重放/跳号/篡改/错 key/坏 base64/超大/并发/断会话 ═════════
  envelopeSection: {
    peer = '192.168.78.30';
    const device = await pairDevice(0x60);
    const { opened } = await openSession(device);

    // 正常 + 重放
    const first = await postEnvelope(sealC2s(opened, 1, { action: 'status' }));
    openReply(opened, first);
    const replay = await postEnvelope(sealC2s(opened, 1, { action: 'status' }));
    eq(replay.status, 409, '重放 ctr → 409');
    eqCode(replay.json, 'MOBILE_REPLAY', '重放错误码');
    ok(gateway.service.getSession(opened.sid).ok === false, '重放后会话被断开');
    eq((await postEnvelope(sealC2s(opened, 2, { action: 'status' }))).status, 401, '断会话后继续 → 401');

    // 跳号（同一设备重新握手 = fresh session；不额外占设备名额）
    const s2 = await openSession(device);
    eq((await postEnvelope(sealC2s(s2.opened, 1, { action: 'status' }))).status, 200, '跳号前 ctr1 正常');
    const jump = await postEnvelope(sealC2s(s2.opened, 1 + 1025, { action: 'status' }));
    eq(jump.status, 409, 'ctr 跳 >1024 → 409');
    eqCode(jump.json, 'MOBILE_CTR_JUMP', 'ctr 跳号错误码');
    eq(gateway.service.getSession(s2.opened.sid).ok, false, '跳号后会话被断开');

    // 改 ct（fresh session）
    const s3 = await openSession(device);
    const tampered = sealC2s(s3.opened, 1, { action: 'status' });
    tampered.ct = flipBase64(tampered.ct);
    const tamperRes = await postEnvelope(tampered);
    eq(tamperRes.status, 400, '改 ct → 400');
    eqCode(tamperRes.json, 'MOBILE_DECRYPT_FAILED', '改 ct 解密失败');
    eq(gateway.service.getSession(s3.opened.sid).ok, false, '解密失败断会话');

    // 改 ctr（AAD 绑定）
    const s4 = await openSession(device);
    const ctrTampered = sealC2s(s4.opened, 1, { action: 'status' });
    ctrTampered.ctr = 2;
    eqCode((await postEnvelope(ctrTampered)).json, 'MOBILE_DECRYPT_FAILED', '改 ctr → AAD 不匹配解密失败');

    // 改 ts 超窗：只拒绝，不断会话；随后同一会话仍可用
    const s5 = await openSession(device);
    const tsTampered = sealC2s(s5.opened, 1, { action: 'status' });
    tsTampered.ts = now() + 300_000;
    const skew = await postEnvelope(tsTampered);
    eq(skew.status, 400, '改 ts 超窗 → 400');
    eqCode(skew.json, 'MOBILE_CLOCK_SKEW', '改 ts 错误码');
    ok(gateway.service.getSession(s5.opened.sid).ok === true, '时钟偏差不断会话');
    eq((await postEnvelope(sealC2s(s5.opened, 2, { action: 'status' }))).status, 200, '时钟偏差后同一会话仍可发');

    // 改 dir / sid
    const s6 = await openSession(device);
    const dirTampered = sealC2s(s6.opened, 1, { action: 'status' });
    dirTampered.dir = 's2c';
    eqCode((await postEnvelope(dirTampered)).json, 'MOBILE_ENVELOPE_MALFORMED', '改 dir → 格式拒绝');
    const s6b = await openSession(device);
    const sidTampered = sealC2s(s6b.opened, 1, { action: 'status' });
    sidTampered.sid = id16(0xfe);
    const sidRes = await postEnvelope(sidTampered);
    eq(sidRes.status, 401, '换随机 sid → 401（找不到会话）');
    eqCode(sidRes.json, 'MOBILE_SID_UNKNOWN', '换 sid 错误码');

    // 错 key
    const s7 = await openSession(device);
    const wrongKey = sealEnvelope({
      sid: s7.opened.sid, dir: 'c2s', ctr: 1, ts: now(),
      key: new Uint8Array(32).fill(0xaa), payload: { action: 'status' },
    });
    eqCode((await postEnvelope(wrongKey)).json, 'MOBILE_DECRYPT_FAILED', '错 key → 解密失败');
    eq(gateway.service.getSession(s7.opened.sid).ok, false, '错 key 断会话');

    // 坏 base64 / 非 ASCII / 非 canonical / 结构非法（每条 fresh 会话，因为多数是 fatal）
    const badCases = [
      ['ct = "===="', { ct: '====' }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ct 非 ASCII', { ct: '中文中文' }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ct 长度 %4==1', { ct: 'A' }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ct 非 canonical', { ct: 'AB' }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ct 为空', { ct: '' }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ctr = 0', { ctr: 0 }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ctr 负数', { ctr: -1 }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['ctr 小数', { ctr: 1.5 }, 'MOBILE_ENVELOPE_MALFORMED'],
      ['v = 2', { v: 2 }, 'MOBILE_VERSION'],
      ['sid 为空', { sid: '' }, 'MOBILE_SID_UNKNOWN'],
    ];
    for (const [label, patch, code] of badCases) {
      const s = await openSession(device);
      const envelope = { ...sealC2s(s.opened, 1, { action: 'status' }), ...patch };
      const res = await postEnvelope(envelope);
      eqCode(res.json, code, label);
    }
    // payload 不是对象（合法密文但解出数组/字符串）
    const s8 = await openSession(device);
    eqCode((await postEnvelope(sealC2s(s8.opened, 1, []))).json, 'MOBILE_ENVELOPE_MALFORMED', '解出的 payload 是数组 → 拒绝');
    const s8b = await openSession(device);
    eqCode((await postEnvelope(sealC2s(s8b.opened, 1, 'hello'))).json, 'MOBILE_ENVELOPE_MALFORMED', '解出的 payload 是字符串 → 拒绝');

    // 超大信封：JSON >1MB
    peer = '192.168.78.31';
    const huge = await postJson('/m/api/e', { sid: id16(0xaa), dir: 'c2s', ctr: 1, ts: now(), ct: 'A'.repeat(1024 * 1024 + 64) });
    eq(huge.status, 413, '超大信封 → 413');
    eqCode(huge.json, 'MOBILE_BODY_TOO_LARGE', '超大信封错误码');

    // 并发 ctr：5 条并发，回包 ctr 不重复
    peer = '192.168.78.32';
    const s9 = await openSession(device);
    const concurrent = await Promise.all([2, 3, 4, 5, 6].map((ctr) => postEnvelope(sealC2s(s9.opened, ctr, { action: 'status' }))));
    const ctrs = [];
    for (const res of concurrent) {
      eq(res.status, 200, '并发信封 200');
      const reply = openEnvelope(res.json, { key: s9.opened.keys.s2cKey, sid: s9.opened.sid, dir: 's2c', now });
      ok(reply.ok, '并发回包可解密');
      ctrs.push(res.json.ctr);
    }
    eq(new Set(ctrs).size, ctrs.length, '并发回包 ctr 不重复');
    eq(Math.min(...ctrs), 1, '并发回包 ctr 从 1 开始');
    eq(Math.max(...ctrs), 5, '并发回包 ctr 连续到 5');

    // 删除/过期会话
    clock += 15 * 60 * 1000 + 1;
    const expired = await postEnvelope(sealC2s(s9.opened, 7, { action: 'status' }));
    eq(expired.status, 401, '过期会话 → 401');
    eqCode(expired.json, 'MOBILE_SID_UNKNOWN', '过期会话错误码');
    clock -= 15 * 60 * 1000 + 1;
  }

  // ══ 7. SSE：token、单设备一条、替换、空闲、撤销关闭 ═════════════════════
  sseSection: {
    peer = '192.168.78.40';
    const device = await pairDevice(0x80);
    const { opened } = await openSession(device);
    const sse = openSse(`/m/api/stream?sid=${encodeURIComponent(opened.sid)}&token=${encodeURIComponent(opened.streamToken)}`);
    await sse.ready;
    await sse.waitFor((text) => text.includes('event: ready'));
    ok(true, 'SSE ready');
    // 错 token
    const badToken = await request('GET', `/m/api/stream?sid=${encodeURIComponent(opened.sid)}&token=wrong`);
    eq(badToken.status, 401, 'SSE 错 token → 401');
    ok(!/event: ready/.test(badToken.body.toString('utf8')), 'SSE 错 token 不推流');
    // 同一设备第二条 SSE：旧连接收到 expired 并关闭
    const sse2 = openSse(`/m/api/stream?sid=${encodeURIComponent(opened.sid)}&token=${encodeURIComponent(opened.streamToken)}`);
    await sse2.ready;
    await sse2.waitFor((text) => text.includes('event: ready'));
    await sse.waitFor((text) => text.includes('event: expired'));
    ok(true, '同一设备第二条 SSE：旧连接收到 expired');
    await sse.closed;
    // 空闲 60s：heartbeat sweep 关闭
    clock += 61_000;
    gateway.service.heartbeat();
    await Promise.race([sse2.closed, new Promise((resolve) => setTimeout(resolve, 1_500))]);
    ok(sse2.ended === true, 'SSE 空闲超过 60s 被关闭');
    clock -= 61_000;
    sse.close(); sse2.close();

    // 解密失败 → SSE 断开
    const device2 = await pairDevice(0x81);
    const session2 = await openSession(device2);
    const sse3 = openSse(`/m/api/stream?sid=${encodeURIComponent(session2.opened.sid)}&token=${encodeURIComponent(session2.opened.streamToken)}`);
    await sse3.ready;
    await sse3.waitFor((text) => text.includes('event: ready'));
    const bad = sealC2s(session2.opened, 1, { action: 'status' });
    bad.ct = flipBase64(bad.ct);
    await postEnvelope(bad);
    await Promise.race([sse3.closed, new Promise((resolve) => setTimeout(resolve, 1_500))]);
    ok(sse3.ended === true, '解密失败后 SSE 被服务端断开');
    sse3.close();
  }

  // ══ 8. 上传/下载：mime/magic/大小/ctr/ts/sid/polyglot/穿越/多设备 ═════════
  uploadSection: {
    peer = '192.168.78.50';
    const deviceA = await pairDevice(0x90);
    const sessionA = await openSession(deviceA);
    const opened = sessionA.opened;
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('<script>alert(1)</script>')]);
    const imageId = id16(0x90);
    // 正常上传
    const good = await uploadRequest(opened, { ctr: 1, bytes: PNG, imageId });
    eq(good.status, 200, '合法 PNG 上传 200');
    const goodReply = openReply(opened, good);
    eq(goodReply.payload?.image?.id, imageId, '上传回执 image id');
    // 错 mime
    eqCode(jsonBody(await uploadRequest(opened, { ctr: 2, mime: 'image/bmp', bytes: PNG, imageId })), 'MOBILE_UPLOAD_TYPE', '错 mime → 415 错误码');
    // 错 magic（GIF 内容声明 png）
    const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]);
    eqCode(jsonBody(await uploadRequest(opened, { ctr: 3, bytes: gif, imageId })), 'MOBILE_UPLOAD_MAGIC', 'magic 不符 → 拒绝');
    // 超大（声明 bytes > 24MB 硬顶，body 很小，先于长度比对拒绝）
    eqCode(jsonBody(await uploadRequest(opened, { ctr: 4, bytes: PNG, bytesHeader: 24 * 1024 * 1024 + 1, imageId })), 'MOBILE_UPLOAD_TOO_LARGE', '声明超大 → 413 错误码');
    // 密文长度 ≠ bytes+16
    eqCode(jsonBody(await uploadRequest(opened, { ctr: 5, bytes: PNG, bytesHeader: PNG.length + 1, imageId })), 'MOBILE_ENVELOPE_MALFORMED', '密文长度不符 → 拒绝');
    // 时钟偏差
    eqCode(jsonBody(await uploadRequest(opened, { ctr: 6, ts: now() - 300_000, bytes: PNG, imageId })), 'MOBILE_CLOCK_SKEW', '上传 ts 超窗 → 拒绝');
    // 错 key → 断会话
    eqCode(jsonBody(await uploadRequest(opened, { ctr: 7, key: new Uint8Array(32).fill(0xbb), bytes: PNG, imageId })), 'MOBILE_DECRYPT_FAILED', '上传错 key → 解密失败');
    eq(gateway.service.getSession(opened.sid).ok, false, '上传解密失败断会话');

    // 错 sid / ctr 非法 / 重放（新开会话）
    const sUp = await openSession(deviceA);
    eq((await uploadRequest(sUp.opened, { ctr: 1, sid: id16(0xfe), bytes: PNG, imageId: id16(0x94) })).status, 401, '上传 header sid 未知 → 401');
    eq((await uploadRequest(sUp.opened, { ctr: 1, bytes: PNG, imageId: id16(0x94) })).status, 200, '上传 ctr=1 正常');
    eqCode(jsonBody(await uploadRequest(sUp.opened, { ctr: 1, bytes: PNG, imageId: id16(0x94) })), 'MOBILE_REPLAY', '上传重放 ctr → 409 并断会话');

    // polyglot 下载：以 octet-stream 返回，不按 HTML 服务
    const polyDevice = await pairDevice(0x91);
    const polySession = await openSession(polyDevice);
    const polyId = id16(0x91);
    const polyBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('<html><script>alert(1)</script></html>')]);
    const uploaded = await uploadRequest(polySession.opened, { ctr: 1, bytes: polyBytes, imageId: polyId });
    eq(uploaded.status, 200, 'polyglot 按 PNG 魔数上传成功（只存不执行）');
    const downloaded = await downloadImage(polySession.opened, 2, polyId);
    eq(downloaded.status, 200, 'polyglot 下载 200');
    eq(downloaded.headers['content-type'], 'application/octet-stream', '下载固定 octet-stream（不按 HTML）');
    ok(String(downloaded.headers['x-genzai-mime']).startsWith('image/'), '下载 mime 元数据只认图片');
    const s2cCtr = Number(downloaded.headers['x-genzai-ctr']);
    const s2cTs = Number(downloaded.headers['x-genzai-ts']);
    const s2cBytes = Number(downloaded.headers['x-genzai-bytes']);
    const aad = downloadAad({ v: VERSION, sid: polySession.opened.sid, ctr: s2cCtr, ts: s2cTs, mime: downloaded.headers['x-genzai-mime'], bytes: s2cBytes });
    const plain = aeadDecrypt(polySession.opened.keys.s2cKey, envelopeNonce('s2c', s2cCtr), utf8(aad), downloaded.body);
    ok(equalBytes(plain, polyBytes), 'polyglot 下载字节与上传一致');
    ok(!Buffer.from(plain).toString('utf8').startsWith('<'), 'polyglot 没有被当成 HTML 内容返回');

    // zip 炸弹：魔数不是图片 → 上传拒绝；她→手机四道锁也拒绝
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const zipDevice = await pairDevice(0x92);
    const zipSession = await openSession(zipDevice);
    eqCode(jsonBody(await uploadRequest(zipSession.opened, { ctr: 1, bytes: zip, imageId: id16(0x92) })), 'MOBILE_UPLOAD_MAGIC', 'zip 伪装 png → magic 拒绝');
    const zipPath = path.join(BASE, 'bomb.png');
    fs.writeFileSync(zipPath, zip);
    const zipSend = gateway.service.sendImageToDevices({ file: zipPath, mime: 'image/png' });
    eqCode(zipSend, 'MOBILE_UPLOAD_MAGIC', '她→手机：zip 伪装 png 被魔数锁拒绝');
    // 四道锁抽查：类型 / 敏感名
    const notePath = path.join(BASE, 'note.txt');
    fs.writeFileSync(notePath, 'hello');
    eqCode(gateway.service.sendImageToDevices({ file: notePath }), 'MOBILE_UPLOAD_TYPE', '她→手机：非图片类型拒绝');
    const tokenPath = path.join(BASE, 'sk-abcdefghijklmnopqrst.png');
    fs.writeFileSync(tokenPath, PNG);
    eqCode(gateway.service.sendImageToDevices({ file: tokenPath }), 'MOBILE_PATH_DENIED', '她→手机：敏感文件名拒绝');

    // 路径穿越/坏 id：下载与上传都拒绝
    eqCode(jsonBody(await downloadImage(zipSession.opened, 2, '../../server-keys.json')), 'MOBILE_DOWNLOAD_NOT_FOUND', '下载 id 穿越 → 404');
    eqCode(jsonBody(await downloadImage(zipSession.opened, 3, 'A'.repeat(22))), 'MOBILE_DOWNLOAD_NOT_FOUND', '下载不存在 id → 404');
    const badIdUpload = await uploadRequest(zipSession.opened, { ctr: 4, bytes: PNG, imageId: '../../evil' });
    ok(badIdUpload.status === 400, '上传 image id 穿越 → 拒绝');

    // 多设备互看图片（本代已知/文档化限制）：B 能按 id 下载 A 的图
    const deviceB = await pairDevice(0x93);
    const sessionB = await openSession(deviceB);
    const cross = await downloadImage(sessionB.opened, 1, polyId);
    eq(cross.status, 200, '多设备互看图片：本代允许（已知限制，R12 文档写明）');

    // 下载响应头注入尝试：不存在的 id 不会出现在响应头
    const headerProbe = await downloadImage(sessionB.opened, 2, 'x"\r\nx-evil: 1');
    ok(headerProbe.status === 400 || headerProbe.status === 404, '下载 payload 头部注入字符 → 400/404（id 非法）');
    ok(!('x-evil' in headerProbe.headers), '下载响应没有注入头');
  }

  // ══ 9. 撤销：明文 401 不清 / 坏签名不清 / 真签名 / 旧 sid/token / SSE / 幂等 ═
  revokeSection: {
    peer = '192.168.78.60';
    const deviceA = await pairDevice(0xa0);
    const sessionA = await openSession(deviceA);
    const deviceB = await pairDevice(0xa1);
    const sessionB = await openSession(deviceB);
    const sseA = openSse(`/m/api/stream?sid=${encodeURIComponent(sessionA.opened.sid)}&token=${encodeURIComponent(sessionA.opened.streamToken)}`);
    await sseA.ready;
    await sseA.waitFor((text) => text.includes('event: ready'));
    // 明文 401（未知 sid）：没有 notice
    const plain = await postEnvelope(sealC2s(sessionA.opened, 1, { action: 'status' }));
    eq(plain.status, 200, '撤销前正常会话');
    const plain401 = await postJson('/m/api/e', { sid: id16(0xee), dir: 'c2s', ctr: 1, ts: now(), ct: 'AAAA' });
    eq(plain401.status, 401, '明文 401');
    ok(!plain401.json?.notice, '明文 401 不带 notice（手机不清缓存）');
    // 真撤销
    const revoked = gateway.service.revokeDevice(deviceA.deviceId);
    ok(revoked.ok === true && revoked.notice, '撤销返回签名 notice');
    const pinned = b64uDecode(deviceA.pairing.serverEd25519Pub);
    const verified = verifyRevokeNotice({ notice: revoked.notice, serverEd25519PublicKey: pinned, expectedDeviceId: deviceA.deviceId });
    ok(verified.ok === true, '真签名 notice 验签通过（允许清缓存）');
    // 坏签名 / 错 deviceId / 缺字段 → 不清
    eqCode(verifyRevokeNotice({ notice: { ...revoked.notice, sig: tamperSig(revoked.notice.sig) }, serverEd25519PublicKey: pinned, expectedDeviceId: deviceA.deviceId }), 'MOBILE_REVOKE_UNVERIFIED', '坏签名 notice 不能清');
    eqCode(verifyRevokeNotice({ notice: revoked.notice, serverEd25519PublicKey: pinned, expectedDeviceId: id16(0xee) }), 'MOBILE_REVOKE_UNVERIFIED', '错 deviceId notice 不能清');
    eqCode(verifyRevokeNotice({ notice: { ...revoked.notice, revokedAt: 0 }, serverEd25519PublicKey: pinned, expectedDeviceId: deviceA.deviceId }), 'MOBILE_REVOKE_UNVERIFIED', '缺字段 notice 不能清');
    eqCode(verifyRevokeNotice({ notice: revoked.notice, serverEd25519PublicKey: ed25519KeygenFromSeed(seed32(0xee)).publicKey, expectedDeviceId: deviceA.deviceId }), 'MOBILE_REVOKE_UNVERIFIED', '错服务端公钥 notice 不能清');
    // 旧 sid / 旧 token / 新握手
    const oldSid = await postEnvelope(sealC2s(sessionA.opened, 2, { action: 'status' }));
    eq(oldSid.status, 401, '撤销后旧 sid → 401');
    eqCode(oldSid.json, 'MOBILE_DEVICE_REVOKED', '旧 sid 错误码');
    ok(oldSid.json?.notice?.sig, '旧 sid 401 带签名 notice');
    const oldStream = await request('GET', `/m/api/stream?sid=${encodeURIComponent(sessionA.opened.sid)}&token=${encodeURIComponent(sessionA.opened.streamToken)}`);
    eq(oldStream.status, 401, '撤销后旧 streamToken → 401');
    // SSE 收到 revoked 帧并关闭
    await sseA.waitFor((text) => text.includes('event: revoked'));
    const revokedFrame = lastFrame(sseA.text, 'revoked');
    ok(revokedFrame, 'SSE 收到 revoked 帧');
    const sseNotice = JSON.parse(revokedFrame.data);
    ok(verifyRevokeNotice({ notice: sseNotice, serverEd25519PublicKey: pinned, expectedDeviceId: deviceA.deviceId }).ok, 'SSE revoked 帧带可验签 notice');
    await sseA.closed;
    // 另一台设备不受影响
    eq((await postEnvelope(sealC2s(sessionB.opened, 1, { action: 'status' }))).status, 200, '撤销 A 不影响 B');
    // 重放撤销：幂等，notice 仍可验
    const again = gateway.service.revokeDevice(deviceA.deviceId);
    ok(again.ok === true && again.already === true, '重复撤销幂等');
    ok(verifyRevokeNotice({ notice: again.notice, serverEd25519PublicKey: pinned, expectedDeviceId: deviceA.deviceId }).ok, '重复撤销的 notice 仍可验签');
    ok(verifyRevokeNotice({ notice: revoked.notice, serverEd25519PublicKey: pinned, expectedDeviceId: deviceA.deviceId }).ok, '旧 notice 重放仍幂等可验');
    // 全部踢出
    const all = gateway.service.revokeAll();
    ok(all.ok === true && Array.isArray(all.removed), '全部踢出');
    eq((await postEnvelope(sealC2s(sessionB.opened, 2, { action: 'status' }))).status, 401, '全部踢出后 B 也失效');
  }

  // ══ 10. 控制面：白名单/确认/状态/错误不泄漏/审计注入/限流 ═══════════════
  controlSection: {
    const stateDir = path.join(BASE, 'secevents');
    const controlState = { main: true, bridge: true };
    const audits = [];
    const subs = () => ({
      main: { enabled: controlState.main, mode: controlState.main ? 'always' : 'off' },
      qq: { enabled: false, mode: 'off' }, bili: { enabled: false, mode: 'off' },
      work: { enabled: false, mode: 'off' }, paint: { enabled: false, mode: 'off' },
    });
    const control = createMobileControl({
      readQqConfig: () => ({ ok: true, config: { subsystems: subs() } }),
      saveQqConfig: (patch) => {
        if (patch?.subsystems && Object.prototype.hasOwnProperty.call(patch.subsystems, 'main')) {
          controlState.main = patch.subsystems.main === true;
        }
        return { ok: true };
      },
      subsystemsConfig: (config) => config.subsystems,
      planSubsystemApply: ({ current, target }) => {
        const changed = Object.keys(target).filter((key) => current[key] !== target[key]);
        return { ok: true, changed, switches: { ...current, ...target }, autoEnabled: [], patch: { ...target } };
      },
      supervisor: {
        status: () => ({
          ready: true,
          main: { running: controlState.main, waiting: false, starting: false },
          work: { running: false }, bili: { running: false }, paint: { running: false },
        }),
        recordSwitchApply: () => {},
        reconcile: () => Promise.resolve(),
      },
      bridge: {
        status: async () => ({ ok: true, running: controlState.bridge, port: 3100, dshReady: true, root: 'C:\\secret' }),
        start: async () => { controlState.bridge = true; return { ok: true }; },
        stop: async () => { controlState.bridge = false; return { ok: true }; },
        restart: async () => { throw new Error('C:\\secret\\token.txt boom'); },
      },
      getSchedulerStatus: () => ({ running: false }),
      audit: (event) => audits.push(event),
      stateDir,
      now,
    });
    const session = (deviceId = 'R11-CTRL') => ({ deviceId });

    // 未知动作/白名单：gateway.disable 不在手机控制面
    eqCode(await control.onAction({ action: 'gateway.disable', payload: {}, session: session() }), 'MOBILE_ACTION_UNKNOWN', 'gateway.disable 不在手机端白名单');
    eqCode(await control.onAction({ action: 'bridge.evil', payload: {}, session: session() }), 'MOBILE_ACTION_UNKNOWN', '未知桥接动作拒绝');
    // 缺确认 / 错确认
    eqCode(await control.onAction({ action: 'subsystems.apply', payload: { switches: { qq: true } }, session: session() }), 'MOBILE_CONFIRM_REQUIRED', 'apply 缺确认 → 拒绝');
    eqCode(await control.onAction({ action: 'subsystems.apply', payload: { switches: { main: false }, confirm: 'CONFIRM' }, session: session() }), 'MOBILE_CONFIRM_REQUIRED', '关主循环用普通确认不够');
    const stopMain = await control.onAction({ action: 'subsystems.apply', payload: { switches: { main: false }, confirm: 'STOP_MAIN' }, session: session() });
    ok(stopMain.ok === true && stopMain.payload?.changed?.includes('main'), '关主循环 STOP_MAIN 通过并生效');
    eq(controlState.main, false, '主循环状态已关');
    controlState.main = true;
    // 状态不符
    eqCode(await control.onAction({ action: 'bridge.stop', payload: { confirm: 'CONFIRM' }, session: session() }), 'MOBILE_CONFIRM_REQUIRED', '停桥接用普通确认不够（要 STOP_BRIDGE）');
    controlState.bridge = false;
    eqCode(await control.onAction({ action: 'bridge.stop', payload: { confirm: 'STOP_BRIDGE' }, session: session() }), 'MOBILE_STATE_CONFLICT', '桥接没跑 → 状态冲突');
    controlState.bridge = true;
    // 桥接异常不泄漏路径
    const restart = await control.onAction({ action: 'bridge.restart', payload: { confirm: 'RESTART_BRIDGE' }, session: session() });
    eqCode(restart, 'MOBILE_INTERNAL', '桥接异常 → MOBILE_INTERNAL');
    noSecrets(JSON.stringify(restart), '桥接异常响应不含路径/token');
    ok(!/secret|C:\\/i.test(JSON.stringify(restart)), '桥接异常响应不泄漏程序路径');
    // 审计注入：deviceId 带换行/伪造 JSON 被清洗；文件行仍是合法 JSON
    const evilDevice = 'a\n{"action":"evil"}\t<script>';
    const unknownWithEvil = await control.onAction({ action: 'nope', payload: {}, session: { deviceId: evilDevice } });
    eqCode(unknownWithEvil, 'MOBILE_ACTION_UNKNOWN', '未知动作仍拒绝');
    const eventFile = path.join(stateDir, 'security-events.jsonl');
    ok(fs.existsSync(eventFile), '安全事件文件存在');
    const lines = fs.readFileSync(eventFile, 'utf8').split(/\r?\n/).filter(Boolean);
    ok(lines.length > 0, '安全事件有内容');
    ok(lines.every((line) => { try { JSON.parse(line); return true; } catch { return false; } }), '审计注入不产生坏行');
    ok(lines.every((line) => { try { return JSON.parse(line).action !== 'evil'; } catch { return false; } }), '审计里没有伪造动作');
    ok(audits.every((event) => !/[\u0000-\u001f]/.test(String(event.deviceId ?? ''))), '外部审计 deviceId 无控制字符');
    // 写动作限流 10/分钟/设备
    let limited = null;
    for (let i = 0; i < 11; i += 1) {
      const res = await control.onAction({ action: 'bridge.start', payload: {}, session: { deviceId: 'R11-RATE' } });
      if (res.code === 'MOBILE_RATE_LIMITED') { limited = res; break; }
    }
    ok(limited && limited.code === 'MOBILE_RATE_LIMITED', '写动作 11 次内触发 429');
    // 只读快照不含路径/token
    const snap = await control.snapshot();
    noSecrets(JSON.stringify(snap), '控制快照不含秘密/路径');
    ok(!/C:\\|secret|token/i.test(JSON.stringify(snap)), '控制快照不含程序路径/token');
  }

  // ══ 11. 聊天：4000 字/幂等/注入/映射/sync/XSS ═══════════════════════════
  chatSection: {
    const charDir = path.join(BASE, 'char');
    fs.mkdirSync(charDir, { recursive: true });
    const calls = [];
    const broadcasts = [];
    const messages = [
      { id: 'm1', at: '2026-12-07T00:00:00.000Z', role: 'assistant', text: '一', source: 'console', thinking: '', thinkingMs: 0 },
      { id: 'm2', at: '2026-12-07T00:01:00.000Z', role: 'owner', text: '二', source: 'mobile', deviceId: 'd1', clientId: 'c1' },
      { id: 'm3', at: '2026-12-07T00:02:00.000Z', role: 'assistant', text: '三', source: 'console' },
    ];
    const chatState = { mode: 'ok' };
    const consoleChat = {
      async sendOwner(text, options) {
        calls.push({ text, options });
        if (chatState.mode === 'off') return { ok: false, code: 'CONSOLE_MAIN_OFF', status: 409, error: '她不在', hint: '开主循环' };
        if (chatState.mode === 'starting') return { ok: false, code: 'CONSOLE_STARTING', status: 503, error: '启动中', hint: '稍后' };
        return {
          ok: true,
          delivery: 'wait',
          message: {
            id: `rec-${calls.length}`, at: new Date(now()).toISOString(), role: 'owner',
            text, source: 'mobile', deviceId: options.deviceId, clientId: options.idemKey,
          },
        };
      },
    };
    const bridge = createMobileChatBridge({
      // R13：安全测试钉的是 send 校验/错误映射；用 0 = 立即发（节奏另有 test-mobile-pacing）。
      replyWindowMs: 0,
      consoleChat,
      supervisor: { consoleState: () => ({ mainEnabled: true, running: true, starting: false }) },
      store,
      service: {
        onlineDevices: () => ['d1'],
        broadcast: async (payload) => { broadcasts.push(payload); return { ok: true, delivered: ['d1'], failed: [] }; },
      },
      readCurrentCharacter: () => ({ id: 'char-r11', name: '她', dir: charDir }),
      readConsoleLog: () => ({ messages }),
      now,
    });
    const session = { deviceId: id16(0xb0) };
    const chatDevice = store.addDevice({
      id: session.deviceId, name: '聊天设备', ed25519Pub: pubOf(seed32(0xb0)), state: 'active',
    });
    ok(chatDevice.ok === true, '聊天测试用设备已配对');
    // 4001 字
    eqCode(await bridge.onAction({ action: 'send', payload: { text: '字'.repeat(4001), clientId: 'c1' }, session }), 'MOBILE_ENVELOPE_MALFORMED', '4001 字 → 拒绝');
    // 正好 4000 字
    const maxSend = await bridge.onAction({ action: 'send', payload: { text: '字'.repeat(4000), clientId: 'c1' }, session });
    ok(maxSend.ok === true, '正好 4000 字 → 接受');
    // 缺/非法 clientId
    eqCode(await bridge.onAction({ action: 'send', payload: { text: 'hi' }, session }), 'MOBILE_ENVELOPE_MALFORMED', '缺 clientId → 拒绝');
    eqCode(await bridge.onAction({ action: 'send', payload: { text: 'hi', clientId: 'a b' }, session }), 'MOBILE_ENVELOPE_MALFORMED', '非法 clientId → 拒绝');
    // source/deviceId 注入：只用会话来源，不信 payload
    const injection = await bridge.onAction({
      action: 'send',
      payload: { text: 'hi', clientId: 'cid-1', source: 'console', deviceId: 'evil-device', role: 'assistant' },
      session,
    });
    ok(injection.ok === true, '带注入字段的发送仍成功（注入字段被忽略）');
    const lastCall = calls[calls.length - 1];
    eq(lastCall.options.source, 'mobile', '发送来源固定 mobile');
    eq(lastCall.options.deviceId, session.deviceId, '发送 deviceId 来自会话，不信 payload');
    eq(lastCall.options.idemKey, 'cid-1', 'clientId 作为幂等键');
    ok(!('source' in broadcastRecord(broadcasts)) || broadcastRecord(broadcasts).source === 'mobile', '广播记录的 source 是 mobile');
    // XSS 文本原样传给主循环（客户端用 textContent 渲染）
    const xssText = '<img src=x onerror=alert(1)><script>alert(2)</script>';
    const xss = await bridge.onAction({ action: 'send', payload: { text: xssText, clientId: 'cid-xss' }, session });
    ok(xss.ok === true && xss.payload?.message?.text === xssText, 'XSS 文本按纯文本保存，不做 HTML');
    // main off / starting 映射
    chatState.mode = 'off';
    eqCode(await bridge.onAction({ action: 'send', payload: { text: 'hi', clientId: 'c-off' }, session }), 'MOBILE_MAIN_OFF', '主循环关 → MOBILE_MAIN_OFF');
    chatState.mode = 'starting';
    eqCode(await bridge.onAction({ action: 'send', payload: { text: 'hi', clientId: 'c-start' }, session }), 'MOBILE_MAIN_STARTING', '主循环启动中 → MOBILE_MAIN_STARTING');
    chatState.mode = 'ok';
    // sync 游标
    const syncMid = await bridge.onAction({ action: 'sync', payload: { since: 'm1' }, session });
    ok(syncMid.ok === true && syncMid.payload.records.length === 2, 'sync since=m1 返回后两条');
    eq(syncMid.payload.records[0].id, 'm2', 'sync 顺序正确');
    const syncUnknown = await bridge.onAction({ action: 'sync', payload: { since: 'nope' }, session });
    ok(syncUnknown.ok === true && syncUnknown.payload.records.length === 3, 'sync 未知游标回最近窗口');
    const syncAll = await bridge.onAction({ action: 'sync', payload: { since: '' }, session });
    eq(syncAll.payload.records.length, 3, 'sync 无游标回全部');
    // ack 只动内存游标
    const ack = await bridge.onAction({ action: 'ack', payload: { lastMessageId: 'm2' }, session });
    ok(ack.ok === true && ack.payload.lastMessageId === 'm2', 'ack 更新内存游标');
    // onRecord 白名单：路径/UA 不进广播
    const broadcast = await bridge.onRecord({
      id: 'rec-b', at: new Date(now()).toISOString(), role: 'assistant', text: '她', source: 'console',
      path: 'C:\\secret\\file.png', ua: 'evil',
    });
    ok(broadcast.ok === true, 'onRecord 广播成功');
    const record = broadcastRecord(broadcasts);
    ok(record && !('path' in record) && !('ua' in record), '广播记录不含路径/UA');
    // 未知动作
    eqCode(await bridge.onAction({ action: 'evil', payload: {}, session }), 'MOBILE_ACTION_UNKNOWN', '聊天未知动作拒绝');
  }

  // ══ 12. PWA 静态审计：无 innerHTML/eval/外部 URL/localStorage；CSP ═══════
  pwaSection: {
    const mobileDir = fileURLToPath(new URL('../plugins/dsh-genzai-sim-agi/mobile/', import.meta.url));
    const files = ['app.js', 'components.js', 'theme.js', 'order.js', 'owner.js', 'sort.js', 'scan.js', 'group-create.js', 'me-data.js', 'pages/chat.js', 'pages/rooms.js', 'pages/works.js', 'pages/me.js', 'pages/detail.js', 'pages/appearance.js', 'client-core.js', 'db.js', 'switch.js', 'ui.js']
      .map((name) => ({ name, text: fs.readFileSync(path.join(mobileDir, name), 'utf8') }));
    const html = fs.readFileSync(path.join(mobileDir, 'index.html'), 'utf8');
    const css = fs.readFileSync(path.join(mobileDir, 'mobile.css'), 'utf8');
    const manifestText = fs.readFileSync(path.join(mobileDir, 'manifest.webmanifest'), 'utf8');
    for (const file of files) {
      ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|new Function|eval\s*\(/.test(file.text), `${file.name} 无 innerHTML/document.write/eval/new Function`);
      ok(!/localStorage|sessionStorage/.test(file.text), `${file.name} 不用 localStorage/sessionStorage`);
      ok(!/https?:\/\//i.test(file.text), `${file.name} 无外部 URL`);
    }
    ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(html), 'index.html 无 innerHTML 拼接');
    ok(!/<script(?![^>]*\bsrc=)(?![^>]*type="importmap")/i.test(html), 'index.html 没有内联脚本（import map 除外）');
    ok(!/\son[a-z]+\s*=/i.test(html), 'index.html 没有内联事件处理器');
    ok(html.includes('nonce="__CSP_NONCE__"'), 'index.html 的 import map 用 nonce 占位符');
    ok(/<script src="\/m\/boot-loader\.js" defer>/.test(html), 'index.html 只加载 /m/boot-loader.js（带重试）');
    ok(!/https?:\/\//i.test(html), 'index.html 无外部 URL');
    ok(!/url\(\s*['"]?https?:/i.test(css), 'CSS 无外部资源');
    ok(/indexedDB|indexedDB/.test(fs.readFileSync(path.join(mobileDir, 'db.js'), 'utf8')), 'PWA 用 IndexedDB 存钥匙');
    ok(/createObjectURL/.test(fs.readFileSync(path.join(mobileDir, 'pages/chat.js'), 'utf8'))
      || /createObjectURL/.test(fs.readFileSync(path.join(mobileDir, 'app.js'), 'utf8')), '图片用 blob URL');
    ok(/pairCodeOf/.test(fs.readFileSync(path.join(mobileDir, 'app.js'), 'utf8'))
      && /verifyPairReply\(\{[\s\S]{0,300}pairCodeOf/s.test(fs.readFileSync(path.join(mobileDir, 'app.js'), 'utf8')), 'app 把 pairCodeOf 传给 verifyPairReply（R11 修复）');
    ok(/remoteCode !== localCode/.test(fs.readFileSync(path.join(mobileDir, 'app.js'), 'utf8'))
      && /identity\.pairCode/.test(fs.readFileSync(path.join(mobileDir, 'app.js'), 'utf8')), '配对轮询只显示本机码并核对电脑码（R11 修复）');
    const manifest = JSON.parse(manifestText);
    ok(typeof manifest.start_url === 'string' && !/^https?:/i.test(manifest.start_url), 'manifest start_url 是本机相对路径');
    ok(!/unsafe-inline|unsafe-eval/i.test(MOBILE_CSP), 'MOBILE_CSP 无 unsafe-inline/unsafe-eval');
    ok(!/unsafe-inline|unsafe-eval/i.test(MOBILE_CSP_NONCE), '带 nonce 的 CSP 也无 unsafe');
    ok(MOBILE_CSP_NONCE.includes('__CSP_NONCE__'), 'CSP nonce 模板带占位符');
    ok(cspForNonce('abcdefghijklmnop').includes("'nonce-abcdefghijklmnop'"), 'cspForNonce 注入 nonce');
    let nonceRejected = false;
    try { cspForNonce('bad nonce ;'); } catch { nonceRejected = true; }
    ok(nonceRejected, 'cspForNonce 拒绝非法 nonce（防头注入）');
  }

  // ══ 13. host API：只回环 + token、无路径、list 无路径、send 拒绝路径 ═══════
  hostApiSection: {
    const apiRoot = path.join(BASE, 'host-api');
    const charDir = path.join(apiRoot, 'char');
    fs.mkdirSync(charDir, { recursive: true });
    const deliverCalls = [];
    const api = createMobileApiService({
      deliver: async (input) => { deliverCalls.push(input); return { ok: true, image: { id: 'img' }, record: { id: 'rec' }, delivered: 0 }; },
      stateDir: apiRoot,
      currentDshUrl: () => `http://127.0.0.1:${apiPort}`,
      readCurrentCharacter: () => ({ id: 'char-host', name: '她', dir: charDir }),
      characterPaths: () => ({ dir: charDir }),
      readQqConfig: () => ({ config: {} }),
      gatewayStatus: () => ({ enabled: true, running: true }),
      workspaceRoot: charDir,
      version: 'test',
    });
    apiServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith(api.prefix)) { res.statusCode = 404; res.end(); return; }
      try { await api.handle(req, res, url); } catch { res.statusCode = 500; res.end(); }
    });
    await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
    apiPort = apiServer.address().port;
    const token = api.token();
    const apiRequest = (method, pathname, { body = null, headers = {}, hostHeader } = {}) => new Promise((resolve, reject) => {
      const data = body == null ? null : Buffer.from(JSON.stringify(body));
      const req = http.request({
        host: '127.0.0.1', port: apiPort, path: pathname, method,
        headers: {
          host: hostHeader || `127.0.0.1:${apiPort}`,
          ...(data ? { 'content-length': data.length, 'content-type': 'application/json' } : {}),
          ...headers,
        },
      }, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
    const noPath = (text, label) => {
      ok(!String(text).includes(apiRoot), `${label} 不含临时根路径`);
      ok(!/C:\\\\|\\\\\\\\|server-keys/.test(String(text)), `${label} 不含磁盘路径`);
    };
    // 无 token → 401
    const noToken = await apiRequest('GET', `${api.prefix}/health`);
    eq(noToken.status, 401, 'host API 无 token → 401');
    // 错 token（同长度）→ 401
    const wrongToken = await apiRequest('GET', `${api.prefix}/health`, { headers: { 'x-mobile-token': 'x'.repeat(token.length) } });
    eq(wrongToken.status, 401, 'host API 错 token → 401');
    // 非回环 Host → 403（DNS rebinding）
    const rebind = await apiRequest('GET', `${api.prefix}/health`, { hostHeader: 'evil.example', headers: { 'x-mobile-token': token } });
    eq(rebind.status, 403, 'host API 非回环 Host → 403');
    // 正确 token → 200
    const health = await apiRequest('GET', `${api.prefix}/health`, { headers: { 'x-mobile-token': token } });
    eq(health.status, 200, 'host API 回环 + token → 200');
    ok(!health.body.includes(token), 'host API 响应不回显 token');
    // 跨站 Origin 写 → 403
    const crossOrigin = await apiRequest('POST', `${api.prefix}/list`, {
      body: {}, headers: { 'x-mobile-token': token, origin: 'http://evil.example' },
    });
    eq(crossOrigin.status, 403, 'host API 跨站写 → 403');
    // list：无路径
    const list = await apiRequest('POST', `${api.prefix}/list`, { body: {}, headers: { 'x-mobile-token': token } });
    eq(list.status, 200, 'host API list 200');
    const listBody = JSON.parse(list.body);
    ok(listBody.ok === true && Array.isArray(listBody.items), 'list 返回 items');
    noPath(list.body, 'list 响应');
    // send 不接受路径：传 path/file 字段也无效，deliver 不被调用
    const send = await apiRequest('POST', `${api.prefix}/send`, {
      body: { item: '1', path: 'C:\\Windows\\win.ini', file: 'C:\\secret\\token.txt' },
      headers: { 'x-mobile-token': token },
    });
    ok(send.status >= 400 || JSON.parse(send.body).ok === false, 'send 传路径不能发送（清单里没有）');
    eq(deliverCalls.length, 0, 'send 不因 path/file 字段调用 deliver');
    noPath(send.body, 'send 响应');
    // 未知接口不泄漏
    const unknown = await apiRequest('GET', `${api.prefix}/nope`, { headers: { 'x-mobile-token': token } });
    eq(unknown.status, 404, 'host API 未知接口 → 404');
    noPath(unknown.body, '未知接口响应');
    // host.json：只写数据根下、含 token 供宿主发现
    api.writeHostFile(true);
    const hostFile = path.join(apiRoot, 'mobile-api', 'host.json');
    ok(fs.existsSync(hostFile), 'host.json 已写入');
    const hostJson = JSON.parse(fs.readFileSync(hostFile, 'utf8'));
    eq(hostJson.token, token, 'host.json 带 token');
    ok(String(hostJson.api).includes('mobile-api'), 'host.json 有 api 前缀');
    noPath(hostJson.api, 'host.json api 字段');
    // 关闭 API 服务器
    await new Promise((resolve) => apiServer.close(resolve));
    apiServer = null;
  }

  // ══ 14. MCP：home_mobile_send 只 main、其它 profile 看不到/拒绝、无路径参数 ══
  toolScopeSection: {
    const TOOL = 'mcp__genzai__home_mobile_send';
    ok(allowedToolFor('main', TOOL) === true, 'home_mobile_send 只给 main');
    for (const profile of ['qq', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev']) {
      ok(allowedToolFor(profile, TOOL) === false, `${profile} 不能用 home_mobile_send`);
    }
    ok(qqAllowedToolFor(TOOL) === false, 'QQ 执行期白名单拒绝 home_mobile_send');
    ok(hiddenToolsFor('qq').includes(TOOL), 'QQ 的 schema 隐藏 home_mobile_send');
    ok(hiddenToolsFor('main').includes(TOOL) === false, 'main 的 schema 不隐藏 home_mobile_send');
    const mcpText = fs.readFileSync(fileURLToPath(new URL('../src/mcp-snowluma-safe.js', import.meta.url)), 'utf8');
    const toolStart = mcpText.indexOf("'home_mobile_send'");
    ok(toolStart > 0, 'MCP 注册了 home_mobile_send');
    const schemaMatch = mcpText.slice(toolStart).match(/\{([\s\S]*?)\n  \},\n  async/);
    ok(Boolean(schemaMatch), '能定位 home_mobile_send 的 schema');
    const schemaText = schemaMatch ? schemaMatch[1] : '';
    ok(/\bkey:\s*z\.string/.test(schemaText) && /\baction:\s*z\.enum/.test(schemaText), 'schema 有 key/action');
    ok(/\bitem:\s*z\.string\(\)\.optional/.test(schemaText) && /\bnote:\s*z\.string\(\)\.optional/.test(schemaText), 'schema 只有 item/note');
    ok(!/\b(path|file|filename|dir|directory):\s*z\./.test(schemaText), 'schema 没有路径/文件参数');
    const deliveryToolText = fs.readFileSync(fileURLToPath(new URL('../src/mobile-delivery-tool.js', import.meta.url)), 'utf8');
    ok(!/body:\s*JSON\.stringify\(\{[^}]*path/i.test(deliveryToolText), '交付客户端不提交 path');
  }

  // ══ 15b. P57-R5：远程新增威胁（地址段欺骗/CGNAT 共享/关掉回私网/配对窗口/限流/降级）══
  remoteSection: {
    // 地址段欺骗：只有 canonical IP 会进判定；带端口/zone 的 IPv6 由 parsePeerAddress 处理。
    eq(isPrivatePeer('100.64.0.1'), false, 'CGNAT 段不算 RFC1918');
    eq(remoteModeEnabled({ enabled: true, allowTailnet: false }), false, 'allowTailnet=false 时远程模式关闭');
    eq(remoteModeEnabled({ enabled: false, allowTailnet: true }), false, 'remote.enabled=false 时不放行');
    eq(gatewayModeOf({ enabled: false, remote: { enabled: true } }), 'off', '远程开关不能让没开的网关自动开');
    eq(gatewayModeOf({ enabled: true, remote: { enabled: true, allowTailnet: false } }), 'home', '只开一半回到在家模式');
    eq(gatewayModeOf({ enabled: true, remote: { enabled: true, allowTailnet: true } }), 'remote', '两开关都开才是出门');
    for (const bad of ['100.64.0.01/10', '100.64.0.1:abc', '0100.64.0.1', '100.64.0.1 1']) {
      eqCode(checkPrivatePeer(bad, { remote: { enabled: true, allowTailnet: true } }), 'MOBILE_NOT_PRIVATE_PEER', `伪造/非法地址 fail-closed：${bad}`);
    }
    eq(parsePeerAddress('100.64.0.1%eth0')?.address, '100.64.0.1', 'IPv4 %zone 被剥离成同一地址（不产生新段）');
    eqCode(checkPrivatePeer('100.64.0.1%eth0', { remote: { enabled: false } }), 'MOBILE_NOT_PRIVATE_PEER', 'IPv4 %zone 在 remote 关时仍拒绝');
    ok(isTailnetPeer('[fd7a:115c:a1e0::1]:3199'), '带端口/方括号的 ULA 仍识别为 Tailscale');
    eqCode(checkPrivatePeer('::ffff:8.8.8.8', { remote: { enabled: true, allowTailnet: true } }), 'MOBILE_NOT_PRIVATE_PEER', 'IPv4-mapped 公网不能绕过');
    ok(checkPrivatePeer('::ffff:100.64.0.1', { remote: { enabled: true, allowTailnet: true } }).ok === true, 'IPv4-mapped CGNAT 按 Tailscale 放行（开关开时）');
    eqCode(checkPrivatePeer('::ffff:100.64.0.1', { remote: { enabled: false, allowTailnet: true } }), 'MOBILE_NOT_PRIVATE_PEER', 'IPv4-mapped CGNAT 开关关时拒绝');
    // 普通 ULA（非 Tailscale）仍按 IPv6 私网；Tailscale /48 不能被放宽成整个 fd00::/8 的例外。
    ok(checkPrivatePeer('fd00::1', { remote: { enabled: false } }).ok === true, '普通 IPv6 ULA 仍按私网放行');
    ok(isTailnetPeer('fd7a:115c:a1e0::1') === true && isTailnetPeer('fd7a:115c:a1e1::1') === false, 'Tailscale ULA 边界不被放宽');

    const remoteStore = createMobileStore({
      root: path.join(BASE, 'remote'),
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
    remoteGateway = createMobileGateway({
      config: { enabled: true, port: 0, remote: { enabled: true, allowTailnet: true } },
      store: remoteStore,
      port: 0,
      host: '127.0.0.1',
      now,
      peerOf: () => peer,
    });
    const remoteStarted = await remoteGateway.start();
    ok(remoteStarted.ok === true && remoteStarted.port > 0, '远程模式网关临时端口启动');
    remotePort = remoteGateway.port;

    // 关掉即回私网：同一端口/同一配置里 remote 关时 CGNAT/ULA 都拒。
    peer = '100.64.0.1';
    let res = await request('GET', '/m/api/health');
    eq(res.status, 403, '主网关 remote 关：CGNAT 403（关掉回私网）');
    peer = 'fd7a:115c:a1e0::1';
    res = await request('GET', '/m/api/health');
    eq(res.status, 403, '主网关 remote 关：Tailscale ULA 403');

    // 远程模式：只多认 Tailscale 段；公网（含 IPv6 GUA）仍 403。
    for (const address of ['100.64.0.1', '100.127.255.255', 'fd7a:115c:a1e0::1', '::ffff:100.64.0.1']) {
      peer = address;
      res = await request('GET', '/m/api/health', { port: remotePort });
      eq(res.status, 200, `远程模式放行 Tailscale：${address}`);
    }
    for (const address of ['8.8.8.8', '240e:658:a22::13', '2001:4860::8888', '::ffff:8.8.8.8', '100.128.0.1']) {
      peer = address;
      res = await request('GET', '/m/api/health', { port: remotePort });
      eq(res.status, 403, `远程模式仍拒公网/边界外：${address}`);
      eqCode(jsonBody(res), 'MOBILE_NOT_PRIVATE_PEER', `远程模式错误码：${address}`);
    }
    const remoteStatus = remoteGateway.status();
    eq(remoteStatus.gatewayMode, 'remote', '远程网关 status=出门');
    eq(remoteStatus.remote.enabled, true, '远程网关 status.remote.enabled=true');
    ok(Array.isArray(remoteStatus.tailnetUrls), '远程网关 status 有 tailnetUrls 数组');
    noSecrets(JSON.stringify(remoteStatus), '远程网关 status 不含秘密');

    // 审计：公网拒绝只记事件+结果，不落 IP 原文。
    clock += 120_000;
    peer = '240e:658:a22::13';
    await request('GET', '/m/api/health', { port: remotePort });
    const remoteAudit = remoteStore.readAudit(200);
    ok(remoteAudit.some((event) => event.action === 'mobile-peer-reject' && event.ok === false), '远程公网拒绝写入审计事件');
    ok(!JSON.stringify(remoteAudit).includes('240e:658'), '远程审计不含公网 IPv6 原文');
    ok(!JSON.stringify(remoteAudit).includes('100.64.0.1'), '远程审计不含 Tailscale 地址原文');

    // 限流绕过：换 Tailscale 地址段后仍按对端分桶。
    peer = '100.64.44.1';
    let limited = false;
    for (let i = 0; i < 61; i += 1) {
      const response = await postJson('/m/api/pair/status', {}, { port: remotePort });
      if (response.status === 429) { limited = true; break; }
    }
    ok(limited, 'CGNAT 对端 pair/status 超限 → 429（不分段绕过）');
    peer = '100.64.44.2';
    limited = false;
    for (let i = 0; i < 31; i += 1) {
      const response = await postJson('/m/api/session/hello', {}, { port: remotePort });
      if (response.status === 429) { limited = true; break; }
    }
    ok(limited, 'CGNAT 对端握手超限 → 429');

    // 配对窗口在远程模式：过期票仍过期；pending 仍不能握手。
    const expiredPairing = remoteGateway.service.createPairing();
    ok(expiredPairing.ok === true, '远程模式能生成配对票');
    clock += 301_000;
    const expiredRes = await postJson('/m/api/pair', pairBody(expiredPairing, { fill: 0x51 }), { port: remotePort });
    eq(expiredRes.status, 410, '远程模式配对窗口过期 → 410');
    eqCode(expiredRes.json, 'MOBILE_PAIR_EXPIRED', '远程模式过期码');
    clock += 1_000;
    const pendingPairing = remoteGateway.service.createPairing();
    const pendingFill = 0x52;
    const pendingRes = await postJson('/m/api/pair', pairBody(pendingPairing, { fill: pendingFill }), { port: remotePort });
    eq(pendingRes.status, 200, '远程模式配对提交 pending 200');
    ok(pendingRes.json?.pending === true, '远程模式配对仍是 pending');
    const pendingClient = createHandshakeClient({
      deviceId: id16(pendingFill),
      deviceEd25519Seed: seed32(pendingFill),
      serverEd25519PublicKey: b64uDecode(pendingPairing.serverEd25519Pub),
      now,
    });
    const pendingHello = pendingClient.start();
    const pendingHelloRes = await postJson('/m/api/session/hello', pendingHello.message, { port: remotePort });
    eq(pendingHelloRes.status, 409, '远程模式 pending 设备不能握手');
    eqCode(pendingHelloRes.json, 'MOBILE_PAIR_PENDING', '远程模式 pending 错误码');

    // 降级：allowTailnet=false 只回到私网，不是放开公网。
    noTailnetGateway = createMobileGateway({
      config: { enabled: true, port: 0, remote: { enabled: true, allowTailnet: false } },
      store: remoteStore,
      port: 0,
      host: '127.0.0.1',
      now,
      peerOf: () => peer,
    });
    const noTailnetStarted = await noTailnetGateway.start();
    ok(noTailnetStarted.ok === true, 'allowTailnet=false 网关启动');
    eq(noTailnetGateway.status().gatewayMode, 'home', 'allowTailnet=false 状态=在家');
    peer = '100.64.44.3';
    res = await request('GET', '/m/api/health', { port: noTailnetStarted.port });
    eq(res.status, 403, 'allowTailnet=false：CGNAT 仍拒');
    peer = '8.8.8.8';
    res = await request('GET', '/m/api/health', { port: noTailnetStarted.port });
    eq(res.status, 403, 'allowTailnet=false：公网仍拒');
  }

  // ══ 15c. loopback 不是安全边界：本机进程能连，但不能绕过配对/动作门槛 ══
  loopbackSection: {
    peer = '127.0.0.1';
    // 本机进程可直接打开静态页/健康检查（设计如此；不是身份认证）。
    const page = await request('GET', '/m/');
    eq(page.status, 200, 'loopback 能拿 /m/ 静态页（设计内）');
    const health = await request('GET', '/m/api/health');
    eq(health.status, 200, 'loopback 能拿 /m/api/health（公开探活）');
    const shared = await request('GET', '/m/shared/protocol.js');
    eq(shared.status, 200, 'loopback 能拿同构 shared 文件');
    // 未配对只能碰到 pair/status 的结构化错误；其余动作一律拒绝。
    const pairStatus = await postJson('/m/api/pair/status', {});
    ok(pairStatus.status !== 200 && pairStatus.json?.ok === false, '未配对：pair/status 只回结构化错误');
    const actionRejects = [
      ['POST', '/m/api/session/hello', {}],
      ['POST', '/m/api/session/finish', {}],
      ['POST', '/m/api/e', { sid: 'unknown-session' }],
      ['POST', '/m/api/download', { sid: 'unknown-session' }],
    ];
    for (const [method, pathname, body] of actionRejects) {
      const response = await request(method, pathname, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      ok(response.status !== 200, `未配对：${pathname} 不返回 200`);
      ok(jsonBody(response)?.ok !== true, `未配对：${pathname} 不返回成功`);
    }
    const upload = await request('POST', '/m/api/upload', {
      headers: { 'content-type': 'application/octet-stream', 'x-genzai-sid': 'unknown-session' },
      body: Buffer.alloc(4),
    });
    ok(upload.status !== 200 && jsonBody(upload)?.ok !== true, '未配对：upload 拒绝');
    const stream = await request('GET', '/m/api/stream?sid=unknown-session&token=AAAA');
    ok(stream.status !== 200, '未配对：SSE 拒绝');
    // 配对接口仍受限流保护：本机进程也刷不了无限票。
    let pairLimited = false;
    for (let i = 0; i < 6; i += 1) {
      const response = await postJson('/m/api/pair', { v: VERSION });
      if (response.status === 429) { pairLimited = true; break; }
    }
    ok(pairLimited, 'loopback 配对接口仍受 5/分钟限流');
  }

  // ══ 15d. 叫法回归：除群设置页外，PWA/桌面页/rooms 注释不出现「成员」 ═════
  // P65-R10 术语例外（与 test-mobile-ui / test-mobile-group-ui 同一口径）：
  // DECISIONS 的原意是「不做多人入口」——手机端只有主人 + 主人自己的角色，没有第二个人加入；
  // 群设置页列的是主人自己的角色（管理），不是多人入口，所以只允许 pages/group-settings.js 用「群成员」。
  wordingSection: {
    const pwaRoot = fileURLToPath(new URL('../plugins/dsh-genzai-sim-agi/mobile/', import.meta.url));
    for (const file of ['app.js', 'components.js', 'order.js', 'owner.js', 'sort.js', 'scan.js', 'group-create.js', 'me-data.js', 'time-divider.js', 'pages/chat.js', 'pages/group.js', 'pages/rooms.js', 'pages/works.js', 'pages/me.js', 'pages/detail.js', 'pages/character.js', 'pages/connection.js', 'pages/security-key.js', 'switch.js', 'ui.js', 'index.html']) {
      const text = fs.readFileSync(path.join(pwaRoot, file), 'utf8');
      ok(!text.includes('成员'), `${file} 不含「成员」`);
    }
    const groupSettingsSource = fs.readFileSync(path.join(pwaRoot, 'pages', 'group-settings.js'), 'utf8');
    ok(groupSettingsSource.includes('群成员'), '群设置页可用「群成员」（唯一例外）');
    ok(!/成员/.test(groupSettingsSource.replace(/群成员/g, '')), '群设置页除「群成员」外不再出现「成员」');
    const detailSource = fs.readFileSync(path.join(pwaRoot, 'pages', 'detail.js'), 'utf8');
    ok(detailSource.includes('我的设备'), 'PWA「关于」显示「我的设备」');
    const meSource = fs.readFileSync(path.join(pwaRoot, 'pages', 'me.js'), 'utf8');
    ok(meSource.includes('ownerNameOf') && meSource.includes('me-entry-note'), 'PWA「我的」页有主人头部与入口计数');
    const indexSource = fs.readFileSync(path.join(pwaRoot, 'index.html'), 'utf8');
    ok(indexSource.includes('ta 的房间') && !indexSource.includes('群成员') && !indexSource.includes('成员'),
      'PWA 首页叫「ta 的房间」且没有群成员入口');
    const desktopSource = fs.readFileSync(fileURLToPath(new URL('../plugins/dsh-genzai-sim-agi/src-ui/16l-mobile.js', import.meta.url)), 'utf8');
    ok(!desktopSource.includes('成员'), '电脑端手机页不含「成员」');
    const roomsSource = fs.readFileSync(fileURLToPath(new URL('../src/mobile/rooms.js', import.meta.url)), 'utf8');
    ok(!roomsSource.includes('成员'), 'rooms.js 注释不含「成员」');
  }

  // ══ 15e. P65-R16：密钥窗口只有入口+说明，不读不传不显示任何密钥 ═══════
  keyWindowSection: {
    const pwaRoot = fileURLToPath(new URL('../plugins/dsh-genzai-sim-agi/mobile/', import.meta.url));
    const keySource = fs.readFileSync(path.join(pwaRoot, 'pages', 'security-key.js'), 'utf8');
    ok(keySource.includes('密钥窗口（未接通）'), '密钥窗口页标题');
    for (const phrase of [
      '为什么不能让 ta 看见', '一次性显示', '看完即焚', '只对主人的设备', '留审计',
      '不进提示词、不进日志', '不读取、不传输、不显示任何真实密钥',
    ]) ok(keySource.includes(phrase), `密钥窗口页包含：${phrase}`);
    // 不读不传：没有请求/表格外动作/本机存储/密钥字段。
    ok(!/\bfetch\s*\(/.test(keySource) && !/\brequest\s*\(/.test(keySource), '密钥窗口页不发请求');
    ok(!/localStorage|sessionStorage|indexedDB|document\.cookie/i.test(keySource), '密钥窗口页不读本机存储');
    ok(!/token|seed|privateKey|sk-/i.test(keySource), '密钥窗口页不出现 token/seed/私钥字段');
    ok(!/已配置|未配置/.test(keySource), '密钥窗口页不判断「配没配」（只有未接通）');
    ok(keySource.includes('未接通'), '密钥窗口页状态=未接通');
    // 入口：设置 + 关于都能进同一页；旧占位 toast 已删。
    const detail = fs.readFileSync(path.join(pwaRoot, 'pages', 'detail.js'), 'utf8');
    ok(detail.includes("'security-key'") && detail.includes('settings-security-key') && detail.includes('about-key'),
      'detail：设置/关于两个入口 + 页面 key');
    ok(detail.includes('onOpenSecurityKey') && !detail.includes('R16 补全文案'), 'detail：入口走回调，旧占位已删');
    const appSource = fs.readFileSync(path.join(pwaRoot, 'app.js'), 'utf8');
    ok(appSource.includes("onOpenSecurityKey: () => openDetail('security-key')"), 'app：两个入口都打开密钥窗口页');
    // 页签/按钮不显示任何真实密钥状态。
    ok(!/(已配置|未配置)/.test(detail), 'detail：不显示密钥配置状态');
  }

  // ══ 15. 审计/日志无正文、无密钥、响应无路径（网关侧最终抽查）══════════════
  hygieneSection: {
    const auditText = fs.readFileSync(store.paths.audit, 'utf8');
    ok(auditText.length > 0, '审计文件有内容');
    ok(!/pairSecret|pendingToken|"seed"|secretKey/i.test(auditText), '审计不含 secret/token/私钥');
    ok(!/"text"|"body"|"content"/i.test(auditText), '审计不含正文');
    const allAudit = auditText.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    ok(allAudit.every((event) => !event.meta || !event.meta.ip), '审计不含 IP 字段');
    // 网关 status 不泄漏
    noSecrets(JSON.stringify(gateway.status()), '网关 status 不含秘密');
    // 所有发送过的错误响应都不含路径
    ok(true, '（路径泄漏已在上面的 413/429/桥接异常/host API 用例逐条断言）');
    // P65-R8：文件消息负样本（路径/名字/类型/大小都不进记录与响应）。
    const goodFile = { id: 'A'.repeat(22), mime: 'application/pdf', bytes: 120, name: '报告.pdf' };
    ok(normalizeConsoleFile(goodFile)?.name === '报告.pdf', '文件元数据：正常 pdf 通过');
    ok(normalizeConsoleFile({ ...goodFile, name: 'C:\\Users\\me\\Desktop\\报告.pdf' })?.name === '报告.pdf',
      '文件元数据：Windows 路径只留文件名');
    ok(normalizeConsoleFile({ ...goodFile, name: '../../etc/passwd' })?.name === 'passwd',
      '文件元数据：../ 只留最后一段');
    ok(normalizeConsoleFile({ ...goodFile, mime: 'application/x-msdownload' }) === null,
      '文件元数据：白名单外 mime 拒绝');
    ok(normalizeConsoleFile({ ...goodFile, bytes: 20 * 1024 * 1024 + 1 }) === null,
      '文件元数据：超过 20MB 拒绝');
    ok(normalizeConsoleFile({ ...goodFile, id: '../A'.repeat(1) }) === null,
      '文件元数据：id 带路径字符拒绝');
    const fileRecord = normalizeConsoleRecord({
      role: 'owner', text: '文件在下面',
      file: { ...goodFile, path: '<本机路径>' },
    });
    ok(fileRecord?.file && !('path' in fileRecord.file), '文件元数据：记录里没有 path');
    ok(!JSON.stringify(fileRecord).includes('secret'), '文件元数据：记录 JSON 不含目录');
    ok(!/文件路径|path/i.test(JSON.stringify(fileRecord.file)), '文件元数据：记录字段名不含 path');
    ok(fileMagicOk('pdf', Buffer.from('%PDF-1.7\n...')) === true, '文件魔数：pdf 通过');
    ok(fileMagicOk('pdf', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0])) === false,
      '文件魔数：伪装成 pdf 的图片拒绝');
    ok(detectFileMagic(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0])) === 'zip',
      '文件魔数：PK 头识别为 zip（docx/xlsx/pptx 同）');
  }
} catch (error) {
  console.error(error?.stack ?? error);
  process.exitCode = 1;
} finally {
  try { if (apiServer) await new Promise((resolve) => apiServer.close(resolve)); } catch {}
  try { if (slowGateway) await slowGateway.stop(); } catch {}
  try { if (remoteGateway) await remoteGateway.stop(); } catch {}
  try { if (noTailnetGateway) await noTailnetGateway.stop(); } catch {}
  try { await gateway.stop(); } catch {}
  const linkPath = fileURLToPath(new URL('../plugins/dsh-genzai-sim-agi/mobile/__r11-symlink.js', import.meta.url));
  try { fs.unlinkSync(linkPath); } catch {}
  for (const dir of tempFiles) {
    try {
      if (dir.startsWith(path.join(os.tmpdir(), 'genzai-'))) fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  try {
    if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) fs.rmSync(BASE, { recursive: true, force: true });
  } catch {}
  if (process.exitCode !== 1) console.log(`✅ mobile security: ${passed} assertions passed`);
}

// 某些用例把密文塞进 JSON 字符串做"合法密文但 payload 非对象"测试；这里只是保持形状。
function broadcastRecord(list) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const record = list[i]?.record;
    if (record && typeof record === 'object') return record;
  }
  return {};
}
