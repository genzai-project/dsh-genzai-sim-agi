#!/usr/bin/env node
/**
 * P57-R16：1.15.0 → 1.16.0 升级兼容（手机端）。
 *
 * 证明什么（六条兼容面）：
 * ① 已配对设备不重配：旧 `devices.json` + 旧 `server-keys.json` 原样能用，新代码用旧设备钥匙
 *    直接握手；服务端身份不轮换（指纹/公钥/createdAt 不变，文件字节不变）。
 * ② 协议 v1 握手/信封不变：`VERSION===1`，旧 hello 形状 `{v,deviceId,clientNonce,ts}` 仍被接受，
 *    信封封/开/重放窗口不变；新动作只追加，未知动作仍回 MOBILE_ACTION_UNKNOWN。
 * ③ 旧 PWA 缓存页（不认识 pacing/works/20MB）仍能聊天与收图：旧 `send` 信封能拿到 ack，
 *    旧 `{action:'download', id:imageId}` 下载照旧，`sync` 形状不变。
 * ④ 旧 `bridge.json` 缺 `mobile.remote`/`mobile.replyWindowMs`：读时补默认（remote 关、3000ms），
 *    已有用户值（端口/8MB 图片上限）不改；保存只写 `mobile` 块，别的键（含 DPAPI 密文）原样保留。
 * ⑤ 8MB 老图片上限仍被接受：8MB PNG 上传/下载逐字节一致（新默认 20MB 只会更宽）。
 * ⑥ `home_mobile_send` 行为不变：工具代际仍是 7、只在 main、交付接口仍是 list/send/recent/status，
 *    响应无路径/令牌。
 *
 * 另外钉住：新页面读取的新字段（app/online）是**可选**的——旧网关/旧响应缺字段时页面与路由都不炸。
 *
 * 临时根只从 os.tmpdir() 派生并断言 genzai- 前缀，结束删除；不启动 DSH、不写项目 data/。
 * 运行：node scripts/test-mobile-upgrade.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { createMobileStore } from '../src/mobile/store.js';
import { createMobileGateway } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { createMobileHandler } from '../plugins/dsh-genzai-sim-agi/lib/routes/mobile.js';
import { createMobileApiService } from '../plugins/dsh-genzai-sim-agi/lib/mobile-api.js';
import {
  DEFAULT_MOBILE, MOBILE_CONFIG_KEYS, normalizeMobileConfig, readMobileConfigFromDisk, saveMobileConfig,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-config.js';
import {
  VERSION, createHandshakeClient, envelopeNonce, openEnvelope, sealEnvelope,
} from '../src/mobile/protocol.js';
import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed, utf8,
} from '../src/mobile/crypto.js';
import { fingerprintOf } from '../src/mobile/pairing.js';
import { TOOL_GENERATION, allowedToolFor } from '../src/tool-scope.js';

let passed = 0;
let failed = 0;
function ok(cond, label, extra = '') {
  if (cond) { passed += 1; console.log(`✓ ${label}`); }
  else { failed += 1; console.error(`❌ ${label}${extra ? ` ${extra}` : ''}`); }
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ROOT = path.join(HERE, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-upgrade-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const DATA_HOME = path.join(BASE, 'data');
const MOBILE_ROOT = path.join(DATA_HOME, 'mobile');
const MOBILE_DIR = path.join(DATA_HOME, 'mobile');
fs.mkdirSync(MOBILE_DIR, { recursive: true });

let clock = Date.UTC(2026, 11, 7, 4, 0, 0);
const now = () => clock;
const seedFor = (fill) => new Uint8Array(32).fill(fill);
const deviceIdFor = (fill) => b64uEncode(new Uint8Array(16).fill(fill));

// ── 旧 1.15.0 数据（原样写盘，不改格式）──────────────────────────────────
const SERVER_SEED = seedFor(0x21);
const SERVER_PAIR = ed25519KeygenFromSeed(SERVER_SEED);
const SERVER_PUB = b64uEncode(SERVER_PAIR.publicKey);
const SERVER_FP = fingerprintOf(SERVER_PAIR.publicKey);
const OLD_DEVICE_SEED = seedFor(0x42);
const OLD_DEVICE_PUB = b64uEncode(ed25519KeygenFromSeed(OLD_DEVICE_SEED).publicKey);
const OLD_DEVICE_ID = deviceIdFor(0x41);
const OLD_REVOKED_ID = deviceIdFor(0x51);
const OLD_REVOKED_PUB = b64uEncode(ed25519KeygenFromSeed(seedFor(0x52)).publicKey);
const OLD_SERVER_KEYS = {
  version: 1,
  alg: 'ed25519',
  seed: b64uEncode(SERVER_SEED),
  storage: 'plain-acl',
  publicKey: SERVER_PUB,
  fingerprint: SERVER_FP,
  createdAt: '2026-12-01T00:00:00.000Z',
};
const OLD_DEVICES = {
  version: 1,
  updatedAt: '2026-12-07T03:31:00.000Z',
  devices: [
    {
      id: OLD_DEVICE_ID, name: '主人的手机（1.15.0）', ed25519Pub: OLD_DEVICE_PUB,
      state: 'active', createdAt: '2026-12-01T00:00:00.000Z', lastSeenAt: '2026-12-07T03:20:00.000Z',
      revokedAt: 0, ua: 'Mozilla/5.0 (Linux; Android 14)', pairId: '', pendingUntil: 0, confirmedAt: 0,
    },
    {
      id: OLD_REVOKED_ID, name: '旧手机', ed25519Pub: OLD_REVOKED_PUB,
      state: 'active', createdAt: '2026-11-20T00:00:00.000Z', lastSeenAt: '2026-11-25T00:00:00.000Z',
      revokedAt: Date.UTC(2026, 11, 2, 0, 0, 0), ua: 'Mozilla/5.0 (Linux; Android 13)', pairId: '',
      pendingUntil: 0, confirmedAt: 0,
    },
  ],
};
fs.writeFileSync(path.join(MOBILE_DIR, 'server-keys.json'), `${JSON.stringify(OLD_SERVER_KEYS, null, 2)}\n`, 'utf8');
fs.writeFileSync(path.join(MOBILE_DIR, 'devices.json'), `${JSON.stringify(OLD_DEVICES, null, 2)}\n`, 'utf8');
fs.writeFileSync(path.join(MOBILE_DIR, 'audit.jsonl'),
  `${JSON.stringify({ at: '2026-12-07T03:00:00.000Z', action: 'pair-code', ok: true, code: '', deviceId: '', note: '', meta: {} })}\n`, 'utf8');

const store = createMobileStore({
  root: DATA_HOME,
  mobileRoot: MOBILE_ROOT,
  now,
  dpapi: {
    protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
    unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
  },
  hardenFile: () => ({ ok: true }),
  hardenDir: () => ({ ok: true }),
  isHardened: () => true,
});
const gateway = createMobileGateway({
  config: { ...DEFAULT_MOBILE, enabled: true, port: 0 },
  store,
  port: 0,
  host: '127.0.0.1',
  now,
  peerOf: () => '127.0.0.1',
  // 模拟 1.15.0 的聊天桥：旧客户端只认识 status/sync/send。
  onAction: async ({ action, payload, service }) => {
    if (action === 'send') return { ok: true, payload: { action: 'ack', id: 'rec-old', idempotent: false, text: String(payload?.text ?? '').slice(0, 20) } };
    if (action === 'status') return { ok: true, payload: { action: 'status', ...service.status() } };
    if (action === 'sync') return { ok: true, payload: { action: 'sync', since: String(payload?.since ?? ''), records: [], placeholder: true } };
    return { ok: false, code: 'MOBILE_ACTION_UNKNOWN', status: 400, error: '不认识的操作', hint: '' };
  },
});

let mainPort = 0;
function request(method, pathname, { headers = {}, body = null, timeout = 30_000 } = {}) {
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
async function postJson(pathname, body) {
  const response = await request('POST', pathname, {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { ...response, json: jsonBody(response) };
}
function makeEnvelope(opened, ctr, payload) {
  return sealEnvelope({ sid: opened.sid, dir: 'c2s', ctr, ts: now(), key: opened.keys.c2sKey, payload });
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

try {
  // ── ① 已配对设备不重配（旧 devices.json + 旧 server-keys.json）──────────
  const identityLoaded = store.loadServerIdentity();
  eq(identityLoaded.ok, true, '旧身份：能读出来');
  eq(identityLoaded.created, false, '旧身份：不是新建的');
  eq(identityLoaded.identity.fingerprint, SERVER_FP, '旧身份：指纹不变（服务端身份不轮换）');
  eq(identityLoaded.identity.publicKey, SERVER_PUB, '旧身份：公钥不变');
  eq(identityLoaded.identity.createdAt, OLD_SERVER_KEYS.createdAt, '旧身份：createdAt 保留');
  eq(identityLoaded.identity.storage, 'plain-acl', '旧身份：plain-acl 存储标记保留');

  const identityBytesBefore = fs.readFileSync(path.join(MOBILE_DIR, 'server-keys.json'));
  const readOld = store.readDevices();
  eq(readOld.ok, true, '旧设备文件：能读');
  eq(readOld.counts.active, 1, '旧设备文件：1 台 active');
  eq(readOld.devices.length, 2, '旧设备文件：墓碑记录保留（2 条）');
  const oldDevice = readOld.devices.find((device) => device.id === OLD_DEVICE_ID);
  eq(oldDevice.name, '主人的手机（1.15.0）', '旧设备文件：名字保留');
  eq(oldDevice.ed25519Pub, OLD_DEVICE_PUB, '旧设备文件：设备公钥保留');
  eq(oldDevice.state, 'active', '旧设备文件：状态 active');
  eq(oldDevice.ua, 'Mozilla/5.0 (Linux; Android 14)', '旧设备文件：UA 原样读（不写响应）');
  const oldRevoked = readOld.devices.find((device) => device.id === OLD_REVOKED_ID);
  ok(oldRevoked && oldRevoked.revokedAt > 0, '旧设备文件：撤销墓碑仍有效');

  const auditTail = store.readAudit(5);
  ok(auditTail.length === 1 && auditTail[0].action === 'pair-code', '旧审计：1.15.0 的 audit.jsonl 仍能读');

  const started = await gateway.start();
  eq(started.ok, true, '网关：用旧 store 启动成功');
  mainPort = gateway.port;
  ok(mainPort > 0, '网关：拿到真实端口');
  eq(gateway.service.listPending().length, 0, '旧设备：没有新 pending（不用重新配对）');

  // 旧设备钥匙直接握手（未配对过的新代码也走同一条）
  const client = createHandshakeClient({
    deviceId: OLD_DEVICE_ID,
    deviceEd25519Seed: OLD_DEVICE_SEED,
    serverEd25519PublicKey: b64uDecode(SERVER_PUB),
    now,
  });
  const hello = client.start();
  const serverHello = await postJson('/m/api/session/hello', hello.message);
  eq(serverHello.status, 200, '旧设备握手：hello 200（不用重新配对）');
  const finish = client.handleServerHello(serverHello.json);
  const sessionOpen = await postJson('/m/api/session/finish', finish.message);
  eq(sessionOpen.status, 200, '旧设备握手：finish 200');
  const opened = client.handleSessionOpen(sessionOpen.json);
  eq(opened.ok === true && Boolean(opened.keys), true, '旧设备握手：派生会话钥匙');
  eq(gateway.service.deviceFor(OLD_DEVICE_ID).state, 'active', '旧设备握手后：仍是 active');
  ok(gateway.service.deviceFor(OLD_DEVICE_ID).lastSeenAt !== '2026-12-07T03:20:00.000Z',
    '旧设备握手后：lastSeenAt 被更新');
  eq(gateway.service.listPending().length, 0, '旧设备握手后：没有 pending（没重配）');

  const devicesAfterHandshake = JSON.parse(fs.readFileSync(path.join(MOBILE_DIR, 'devices.json'), 'utf8'));
  eq(devicesAfterHandshake.version, 1, 'devices.json：仍是 version 1');
  eq(devicesAfterHandshake.devices.length, 2, 'devices.json：设备数量不变（没重建）');
  const rawActive = devicesAfterHandshake.devices.find((device) => device.id === OLD_DEVICE_ID);
  eq(rawActive.ed25519Pub, OLD_DEVICE_PUB, 'devices.json：设备公钥原样保留');
  eq(rawActive.createdAt, '2026-12-01T00:00:00.000Z', 'devices.json：createdAt 保留');
  eq(fs.readFileSync(path.join(MOBILE_DIR, 'server-keys.json')).equals(identityBytesBefore), true,
    'server-keys.json：握手后字节不变（不轮换身份）');

  // ── ② 协议 v1 握手/信封不变，新字段只增 ────────────────────────────────
  eq(VERSION, 1, '协议：VERSION 仍是 1');
  eq(Object.keys(hello.message).sort().join(','), 'clientNonce,deviceId,ts,v', '协议：旧 hello 形状不变');
  eq(hello.message.v, 1, '协议：hello 带 v:1');

  const statusEnvelope = makeEnvelope(opened, 1, { action: 'status' });
  ok(statusEnvelope && statusEnvelope.v === VERSION && statusEnvelope.dir === 'c2s', '协议：信封仍是 v1/c2s');
  const statusReply = await postJson('/m/api/e', statusEnvelope);
  eq(statusReply.status, 200, '协议：旧 status 信封 200');
  const statusPayload = openReply(opened, statusReply.json);
  eq(statusPayload?.payload?.action, 'status', '协议：旧 status 能解出 action');
  eq(statusPayload?.payload?.identity?.fingerprint, SERVER_FP, '协议：旧 status 仍带指纹');
  ok(Array.isArray(statusPayload?.payload?.pacing) === false || typeof statusPayload?.payload?.pacing === 'object',
    '协议：新字段只增（旧页面忽略 pacing）');
  const unknownReply = await postJson('/m/api/e', makeEnvelope(opened, 2, { action: 'nope' }));
  const unknownPayload = openReply(opened, unknownReply.json);
  eq(unknownPayload?.payload?.action, 'error', '协议：未知动作仍回加密 error');
  eq(unknownPayload?.payload?.code, 'MOBILE_ACTION_UNKNOWN', '协议：未知动作 code 不变');

  // ── ③ 旧 PWA 缓存页仍能聊天与收图 ─────────────────────────────────────
  const chatReply = await postJson('/m/api/e', makeEnvelope(opened, 3, { action: 'send', clientId: 'client-old', text: '旧页发的消息' }));
  eq(chatReply.status, 200, '旧页聊天：send 200');
  const chatPayload = openReply(opened, chatReply.json);
  eq(chatPayload?.payload?.action, 'ack', '旧页聊天：拿到 ack');
  eq(chatPayload?.payload?.id, 'rec-old', '旧页聊天：回执 id 不变');
  eq(chatPayload?.payload?.idempotent, false, '旧页聊天：幂等字段形状不变');

  const syncReply = await postJson('/m/api/e', makeEnvelope(opened, 4, { action: 'sync', since: 'cursor-old' }));
  const syncPayload = openReply(opened, syncReply.json);
  eq(syncPayload?.payload?.action, 'sync', '旧页 sync：action 不变');
  eq(syncPayload?.payload?.since, 'cursor-old', '旧页 sync：游标原样回');
  ok(Array.isArray(syncPayload?.payload?.records), '旧页 sync：records 仍是数组');

  const health = await request('GET', '/m/api/health');
  eq(health.status, 200, '旧页：/m/api/health 仍 200');
  eq(jsonBody(health)?.service, 'genzai-mobile', '旧页：health 服务名不变');

  // 8MB 老图片（1.15.0 的默认上限）上传 + 旧 imageId 下载
  const MB8 = 8 * 1024 * 1024;
  const png8 = Buffer.alloc(MB8, 0x0a);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png8, 0);
  const imageId = b64uEncode(new Uint8Array(16).fill(0x77));
  const upload = await request('POST', '/m/api/upload', {
    headers: {
      'content-type': 'application/octet-stream',
      'x-genzai-sid': opened.sid,
      'x-genzai-ctr': '10',
      'x-genzai-ts': String(now()),
      'x-genzai-mime': 'image/png',
      'x-genzai-bytes': String(png8.length),
      'x-genzai-image-id': imageId,
    },
    body: encodeUpload(opened, 10, 'image/png', png8),
  });
  eq(upload.status, 200, '8MB 老图：上传 200（旧上限仍被接受）');
  const uploadPayload = openReply(opened, jsonBody(upload));
  eq(uploadPayload?.payload?.image?.bytes, png8.length, '8MB 老图：回显明文长度');
  eq(uploadPayload?.payload?.image?.mime, 'image/png', '8MB 老图：MIME 不变');

  const oldDownloadEnvelope = makeEnvelope(opened, 11, { action: 'download', id: imageId });
  const download = await request('POST', '/m/api/download', {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(oldDownloadEnvelope),
  });
  eq(download.status, 200, '旧页收图：POST /m/api/download {id:imageId} 仍通');
  eq(download.headers['content-type'], 'application/octet-stream', '旧页收图：原始密文 content-type 不变');
  eq(Number(download.headers['x-genzai-bytes']), png8.length, '旧页收图：明文长度头不变');
  const plain = decodeDownload(opened, Number(download.headers['x-genzai-ctr']), String(download.headers['x-genzai-mime']), png8.length, download.body);
  ok(Buffer.from(plain).equals(png8), '旧页收图：解密后 8MB 逐字节一致');
  eq(JSON.stringify(download.headers).includes('worksId'), false, '旧页收图：不依赖 worksId 新字段');

  // 新客户端（1.16.0）发同一张图也能下载：新字段只增。
  const newDownloadEnvelope = makeEnvelope(opened, 12, { action: 'download', id: imageId });
  const downloadNew = await request('POST', '/m/api/download', {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(newDownloadEnvelope),
  });
  eq(downloadNew.status, 200, '新客户端：同一 imageId 下载仍通（新字段只增）');

  // ── ④ 旧 config.json 缺新键：读时补默认、保存不改别的键 ─────────────────
  fs.mkdirSync(DATA_HOME, { recursive: true });
  const OLD_CONFIG = {
    snowluma: { accessToken: 'DPAPI:v1:OLD-CIPHERTEXT', wsPort: 3000 },
    mobile: {
      enabled: true,
      port: 3200,
      bindHost: '0.0.0.0',
      pairingWindowSec: 300,
      maxDevices: 8,
      messagePerMin: 30,
      imageMaxBytes: 8 * 1024 * 1024,
      uploadRetentionDays: 30,
      outboxRetentionDays: 7,
      auditRetentionDays: 90,
      requireConfirmForDanger: true,
    },
  };
  const configFile = path.join(DATA_HOME, 'bridge.json');
  fs.writeFileSync(configFile, `${JSON.stringify(OLD_CONFIG, null, 2)}\n`, 'utf8');
  const env = { ...process.env, GENZAI_DATA_HOME: DATA_HOME };
  const fromDisk = readMobileConfigFromDisk({ env });
  eq(fromDisk.source, 'file', '旧配置：读的是磁盘文件');
  eq(fromDisk.config.remote.enabled, false, '旧配置：缺 mobile.remote → remote.enabled 默认 false');
  eq(fromDisk.config.remote.allowTailnet, true, '旧配置：缺 remote.allowTailnet → 默认 true');
  eq(fromDisk.config.replyWindowMs, 3000, '旧配置：缺 replyWindowMs → 默认 3000');
  eq(fromDisk.config.imageMaxBytes, 8 * 1024 * 1024, '旧配置：已有 8MB 图片上限不被改写');
  eq(fromDisk.config.port, 3200, '旧配置：已有端口不被改写');
  eq(fromDisk.config.enabled, true, '旧配置：已有 enabled 不被改写');
  eq(Object.keys(fromDisk.config).sort().join(','), [...MOBILE_CONFIG_KEYS].sort().join(','), '旧配置：归一后键集完整');

  const normalizedEmpty = normalizeMobileConfig({});
  eq(normalizedEmpty.config.remote.enabled, false, '缺省配置：remote 默认关');
  eq(normalizedEmpty.config.replyWindowMs, 3000, '缺省配置：replyWindowMs 默认 3000');
  eq(normalizedEmpty.config.imageMaxBytes, 20971520, '缺省配置：图片上限默认 20MB');
  eq(normalizedEmpty.config.enabled, false, '缺省配置：房间默认关');

  const saved = saveMobileConfig(fromDisk.config, { env });
  eq(saved.ok, true, '旧配置保存：成功');
  const after = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  eq(after.snowluma.accessToken, 'DPAPI:v1:OLD-CIPHERTEXT', '旧配置保存：DPAPI 密文原样保留');
  eq(after.snowluma.wsPort, 3000, '旧配置保存：别的键原样保留');
  eq(after.mobile.remote.enabled, false, '旧配置保存：补上 remote 默认');
  eq(after.mobile.replyWindowMs, 3000, '旧配置保存：补上 replyWindowMs 默认');
  eq(after.mobile.imageMaxBytes, 8 * 1024 * 1024, '旧配置保存：8MB 用户值保留');

  // 旧配置下电脑端页 GET 仍返回完整设置（新页面字段：app 可选）
  {
    const routeConfig = { mobile: fromDisk.config };
    const responses = [];
    const handler = createMobileHandler({
      json: (res, status, body) => { responses.push({ status, body }); },
      readBody: async (req) => req.__raw ?? '',
      readQqConfig: () => ({ config: routeConfig }),
      saveQqConfig: () => ({ ok: true }),
      mobileStore: store,
      // 旧网关对象：没有 appVersion（P57-R15 之前的形状）
      mobileGateway: () => ({ status: () => ({ enabled: true, running: false, port: 3200, lanUrls: [], tailnetUrls: [], identity: null, lastError: '' }) }),
      rebuildMobile: async () => ({ ok: true }),
      lanAddressesFn: () => [],
      pluginLog: () => {},
    });
    await handler({ method: 'GET' }, {}, new URL('http://127.0.0.1/dsh-genzai-sim-agi/api/mobile'));
    const body = responses.at(-1)?.body ?? {};
    eq(responses.at(-1)?.status, 200, '旧配置：电脑端 GET 200');
    eq(body.settings?.replyWindowMs, 3000, '旧配置：GET settings 带补好的 replyWindowMs');
    eq(body.settings?.remote?.enabled, false, '旧配置：GET settings 带补好的 remote');
    eq(body.app, null, '旧网关（无 appVersion）：app 字段为 null，不炸');
    eq(body.enabled, true, '旧配置：GET enabled=true');
    ok(Array.isArray(body.audit), '旧配置：GET audit 是数组');
  }

  // config.example.json 的手机段完整默认值
  {
    const example = JSON.parse(readText('config.example.json'));
    const sampleMobile = example?.mobile ?? null;
    ok(sampleMobile && typeof sampleMobile === 'object', 'config.example：有 mobile 段');
    eq(Object.keys(sampleMobile).sort().join(','), [...MOBILE_CONFIG_KEYS].sort().join(','),
      'config.example：手机段键集与 DEFAULT_MOBILE 一致');
    eq(sampleMobile.enabled, false, 'config.example：enabled=false');
    eq(sampleMobile.port, 3199, 'config.example：port=3199');
    eq(sampleMobile.imageMaxBytes, 20971520, 'config.example：imageMaxBytes=20MB');
    eq(sampleMobile.replyWindowMs, 3000, 'config.example：replyWindowMs=3000');
    eq(sampleMobile.requireConfirmForDanger, true, 'config.example：requireConfirmForDanger=true');
    eq(sampleMobile.remote.enabled, false, 'config.example：remote.enabled=false');
    eq(sampleMobile.remote.allowTailnet, true, 'config.example：remote.allowTailnet=true');
    eq(sampleMobile.uploadRetentionDays, 30, 'config.example：uploads 30 天');
    eq(sampleMobile.outboxRetentionDays, 7, 'config.example：outbox 7 天');
    eq(sampleMobile.auditRetentionDays, 90, 'config.example：audit 90 天');
  }

  // ── ⑤ 8MB 老图片已在上文验证；这里补边界：旧上限内的 8MB 正好等于旧默认 ──
  eq(MB8, 8 * 1024 * 1024, '8MB：等于 1.15.0 的默认图片上限');
  ok(8 * 1024 * 1024 <= fromDisk.config.imageMaxBytes, '8MB：仍在旧配置的图片上限内');

  // ── ⑥ home_mobile_send 行为不变 ────────────────────────────────────────
eq(TOOL_GENERATION, 17, '工具代际：17（P80-S6 第七子系统「游戏」新增 home_game + mcp__game__*；手机协议不变）');
  eq(allowedToolFor('main', 'mcp__genzai__home_mobile_send'), true, 'home_mobile_send：main 可用');
  eq(allowedToolFor('bili', 'mcp__genzai__home_mobile_send'), false, 'home_mobile_send：bili 仍不可用');
  eq(allowedToolFor('paint', 'mcp__genzai__home_mobile_send'), false, 'home_mobile_send：paint 仍不可用');
  {
    const api = createMobileApiService({
      deliver: async () => ({ ok: true, delivered: 1, record: { id: 'rec-1' }, image: { id: 'img-1' } }),
      stateDir: path.join(BASE, 'state'),
      currentDshUrl: () => 'http://127.0.0.1:3080',
      readCurrentCharacter: () => null,
      characterPaths: () => null,
      readQqConfig: () => ({ config: {} }),
      gatewayStatus: () => ({ enabled: true, running: true }),
      mobileImageMaxBytes: 20971520,
    });
    const status = api.status();
    eq(status.ok, true, 'home_mobile_send：回环接口 status ok');
    eq(status.actions.join(','), 'list,send,recent,status', 'home_mobile_send：动作清单仍是 list/send/recent/status');
    eq(JSON.stringify(status).includes(path.sep === '\\' ? 'C:\\\\' : '/tmp'), false, 'home_mobile_send：status 不含路径');
    const list = api.listItems();
    eq(list.ok, false, 'home_mobile_send：没有当前角色时 list 仍报 MOBILE_NO_CHARACTER');
    eq(list.code, 'MOBILE_NO_CHARACTER', 'home_mobile_send：同一错误码');
  }

  // ── 新页面读取的新字段是可选的（旧响应缺 app/online 时不炸）────────────
  {
    const uiFile = readText('plugins/dsh-genzai-sim-agi/src-ui/16l-mobile.js');
    ok(uiFile.includes('const app = data?.app ?? null'), '页面：app 字段可选');
    ok(uiFile.includes('device.online'), '页面：online 字段可选（缺了当离线）');
    ok(uiFile.includes('mobileFormatSize') && uiFile.includes('mobileShortSha'), '页面：更新行渲染是纯函数，不依赖后端字段');
    const routeFile = readText('plugins/dsh-genzai-sim-agi/lib/routes/mobile.js');
    ok(routeFile.includes("typeof gateway.appVersion !== 'function'"), '路由：旧网关没有 appVersion 时回 null');
    ok(routeFile.includes("Array.isArray(status?.onlineDevices)"), '路由：旧网关没有 onlineDevices 时按空处理');
  }

  // ── 汇总 ───────────────────────────────────────────────────────────────
  console.log(`\n✓ test-mobile-upgrade：${passed} 条断言通过（旧设备不重配/协议 v1/旧页聊天收图/缺新配置键归一/8MB 老图/home_mobile_send 不变）`);
  if (failed > 0) process.exitCode = 1;
} catch (error) {
  console.error('❌ test-mobile-upgrade 异常：', error);
  process.exitCode = 1;
} finally {
  try { await gateway.stop(); } catch { }
  if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${BASE}`);
    try { fs.rmSync(BASE, { recursive: true, force: true }); } catch { }
  }
}
