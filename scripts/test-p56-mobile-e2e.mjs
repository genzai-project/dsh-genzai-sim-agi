// P56-R10：假手机端到端（真实 mobile-gateway/service/store + 假 onAction；127.0.0.1 临时端口）。
//
// 覆盖：配对 pending→确认→握手→SSE→send text→record 广播→upload image→send with imageId
//       →works.list / 作品媒体加密下载→control.status→subsystems.apply 强确认→bridge.stop 强确认
//       →revoke→旧 sid 401+签名 notice→手机验签→清内存缓存。
// 不连 DSH/QQ、不写项目 data/、不打印密钥；临时根只从 os.tmpdir() 派生并清理。
//
// 运行：node scripts/test-p56-mobile-e2e.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createMobileStore } from '../src/mobile/store.js';
import { createWorksReader } from '../src/mobile/works.js';
import { createMobileGateway } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import {
  VERSION, createHandshakeClient, envelopeNonce, openEnvelope, sealEnvelope, verifyRevokeNotice,
} from '../src/mobile/protocol.js';
import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed, utf8,
} from '../src/mobile/crypto.js';
import { fingerprintOf, pairCodeOf } from '../src/mobile/pairing.js';
import { buildRoom } from '../src/mobile/rooms.js';
import { downloadAad, uploadAad, WORKS_MAX_BYTES, WORKS_MIMES, openDownloadBody } from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);
const b64 = (bytes) => b64uEncode(bytes);
const seq = (start, length) => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-e2e-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
let clock = Date.now();
const now = () => clock;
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

const state = {
  main: true,
  bridge: { running: true, port: 3100, dshReady: true },
  received: [],
  records: [],
};
const IMAGE_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11, 0x22, 0x33, 0x44]);
const WORKS_PAINT = path.join(BASE, 'paint-out');
fs.mkdirSync(WORKS_PAINT, { recursive: true });
fs.writeFileSync(path.join(WORKS_PAINT, '作品_001.png'), IMAGE_BYTES);
fs.writeFileSync(path.join(BASE, 'paint-library.json'), `${JSON.stringify({
  version: 1,
  items: [{ path: path.join(WORKS_PAINT, '作品_001.png'), mediaType: 'image', character: '她', at: '2026-12-07T05:00:00.000Z' }],
})}\n`);
const worksReader = createWorksReader({
  paintRoots: [WORKS_PAINT],
  paintLibrary: path.join(BASE, 'paint-library.json'),
  videoRoot: path.join(BASE, 'no-clips'),
  musicNotes: '',
});

function controlSnapshot() {
  const main = state.main;
  return {
    action: 'control',
    ok: true,
    subsystems: {
      main: { enabled: main, mode: main ? 'always' : 'off' },
      qq: { enabled: false, mode: 'off' },
      bili: { enabled: false, mode: 'off' },
      work: { enabled: false, mode: 'off' },
      paint: { enabled: false, mode: 'off' },
    },
    bridge: { ...state.bridge },
    scheduler: { running: false },
    services: {
      ready: true,
      main: { running: main, waiting: false, starting: false },
      work: { running: false }, bili: { running: false }, paint: { running: false },
    },
    serverTime: now(),
  };
}

function errorOf(code, message) {
  return { ok: false, code, status: 409, error: message, hint: '' };
}

let gateway = null;
async function onAction({ action, payload, session, service }) {
  state.received.push({ action, payload });
  if (action === 'status') {
    let devices = [];
    try {
      const read = store.readDevices();
      if (read?.ok) devices = read.devices.filter((device) => device.state === 'active' && !device.revokedAt);
    } catch {}
    const room = buildRoom({
      character: { id: 'char-e2e', name: '她' },
      devices,
      online: service.onlineDevices(),
      selfOnline: true,
      lastMessageId: state.records.length ? state.records[state.records.length - 1].id : '',
      now: now(),
    });
    return {
      ok: true,
      payload: {
        action: 'status',
        character: { id: 'char-e2e', name: '她' },
        main: { mainEnabled: true, running: state.main, starting: false, waiting: false, turnActive: false, phase: 'idle' },
        room: room.ok ? room.room : null,
        devices: room.ok ? room.room.members.filter((member) => member.kind === 'device') : [],
        lastMessageId: state.records.length ? state.records[state.records.length - 1].id : '',
      },
    };
  }
  if (action === 'sync') {
    return { ok: true, payload: { action: 'sync', since: String(payload?.since || ''), records: [], lastMessageId: '', count: 0 } };
  }
  if (action === 'send') {
    const record = {
      v: 1,
      id: `rec-${state.records.length + 1}`,
      at: new Date(now()).toISOString(),
      role: 'owner',
      text: String(payload?.text || ''),
      source: 'mobile',
      deviceId: session.deviceId,
      clientId: String(payload?.clientId || ''),
      thinking: '',
      thinkingMs: 0,
      asThought: false,
    };
    if (payload?.imageId) record.image = { id: String(payload.imageId), mime: 'image/png', bytes: IMAGE_BYTES.length };
    state.records.push(record);
    await service.broadcast({ action: 'record', record });
    return {
      ok: true,
      payload: { action: 'result', clientId: record.clientId, ok: true, delivery: 'wait', message: record },
    };
  }
  if (action === 'ack') return { ok: true, payload: { action: 'ack', lastMessageId: String(payload?.lastMessageId || '') } };
  if (action === 'works.list') return { ok: true, payload: { action: 'works', ...worksReader.list() } };
  if (action === 'control.status') {
    const snap = controlSnapshot();
    return { ok: true, payload: snap };
  }
  if (action === 'subsystems.apply') {
    if (payload?.switches?.main === false && payload?.confirm !== 'STOP_MAIN') {
      return errorOf('MOBILE_CONFIRM_REQUIRED', '关主循环需要 STOP_MAIN');
    }
    if (payload?.switches?.main !== undefined) state.main = payload.switches.main === true;
    return { ok: true, payload: { action: 'control', ok: true, changed: ['main'], switches: { main: state.main } } };
  }
  if (action === 'bridge.stop') {
    if (payload?.confirm !== 'STOP_BRIDGE') return errorOf('MOBILE_CONFIRM_REQUIRED', '停桥接需要 STOP_BRIDGE');
    state.bridge.running = false;
    return { ok: true, payload: { action: 'control', ok: true, bridge: { action: 'stop', running: false } } };
  }
  if (action === 'bridge.start') {
    state.bridge.running = true;
    return { ok: true, payload: { action: 'control', ok: true, bridge: { action: 'start', running: true } } };
  }
  if (action === 'bridge.restart') {
    if (payload?.confirm !== 'RESTART_BRIDGE') return errorOf('MOBILE_CONFIRM_REQUIRED', '重启桥接需要 RESTART_BRIDGE');
    state.bridge.running = true;
    return { ok: true, payload: { action: 'control', ok: true, bridge: { action: 'restart', running: true } } };
  }
  return errorOf('MOBILE_ACTION_UNKNOWN', '不认识的动作');
}

gateway = createMobileGateway({
  config: { enabled: true, port: 0 },
  store,
  port: 0,
  host: '127.0.0.1',
  now,
  peerOf: () => '127.0.0.1',
  onAction,
  works: worksReader,
});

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
    req.setTimeout(timeout, () => req.destroy(new Error('timeout')));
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
function openSse(pathname) {
  const sse = { text: '', res: null, req: null, waiters: [] };
  sse.ready = new Promise((resolve, reject) => {
    sse.req = http.get({ host: '127.0.0.1', port: mainPort, path: pathname }, (res) => {
      sse.res = res;
      res.on('data', (chunk) => {
        sse.text += chunk.toString('utf8');
        for (const waiter of [...sse.waiters]) {
          if (waiter.predicate(sse.text)) {
            waiter.resolve(sse.text);
            sse.waiters.splice(sse.waiters.indexOf(waiter), 1);
          }
        }
      });
      res.on('end', () => { for (const waiter of sse.waiters.splice(0)) waiter.reject(new Error('SSE ended')); });
      resolve(sse);
    });
    sse.req.on('error', reject);
  });
  sse.waitFor = (predicate, timeout = 4_000) => new Promise((resolve, reject) => {
    if (predicate(sse.text)) return resolve(sse.text);
    const timer = setTimeout(() => reject(new Error('SSE waitFor 超时')), timeout);
    sse.waiters.push({
      predicate,
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
  });
  sse.close = () => { try { sse.req?.destroy(); } catch {} };
  return sse;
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

try {
  const started = await gateway.start();
  ok(started.ok === true && started.port > 0, '网关临时端口启动');
  mainPort = gateway.port;

  // ── 1. 配对 pending → 确认 ─────────────────────────────────────────────
  const pairing = gateway.service.createPairing();
  ok(pairing.ok === true && pairing.pairId && pairing.secret, '生成一次性配对码');
  const deviceSeed = seq(0x41, 32);
  const devicePub = b64(ed25519KeygenFromSeed(deviceSeed).publicKey);
  const deviceId = b64(seq(0x61, 16));
  const pair = await postJson('/m/api/pair', {
    v: VERSION, pairId: pairing.pairId, pairSecret: pairing.secret,
    deviceId, deviceName: '假手机', ed25519Pub: devicePub, ua: 'fake-mobile',
  });
  ok(pair.status === 200 && pair.json?.pending === true, 'pair 只返回 pending');
  const expectedCode = pairCodeOf({
    pairId: pairing.pairId, pairSecret: pairing.secret,
    serverEd25519Pub: pairing.serverEd25519Pub, deviceId, deviceEd25519Pub: devicePub,
  });
  eq(pair.json?.pairCode, expectedCode, 'pairCode 与双端派生一致');
  ok(/^\d{6}$/.test(pair.json?.pairCode || ''), 'pairCode 6 位');
  eq(pair.json?.fingerprint, fingerprintOf(b64uDecode(pairing.serverEd25519Pub)), '配对响应指纹');
  const pendingStatus = await postJson('/m/api/pair/status', { v: VERSION, deviceId, pendingToken: pair.json.pendingToken });
  eq(pendingStatus.json?.state, 'pending', '确认前 pair/status=pending');
  ok(gateway.service.confirmPairing(deviceId).ok === true, '电脑端确认配对');
  const activeStatus = await postJson('/m/api/pair/status', { v: VERSION, deviceId, pendingToken: pair.json.pendingToken });
  eq(activeStatus.json?.state, 'active', '确认后 pair/status=active');
  eq(activeStatus.json?.fingerprint, pair.json.fingerprint, 'active 指纹一致');

  // ── 2. 握手 + SSE ────────────────────────────────────────────────────
  const client = createHandshakeClient({
    deviceId, deviceEd25519Seed: deviceSeed,
    serverEd25519PublicKey: b64uDecode(pairing.serverEd25519Pub), now,
  });
  const hello = await postJson('/m/api/session/hello', client.start().message);
  eq(hello.status, 200, 'hello 200');
  const finish = client.handleServerHello(hello.json);
  ok(finish.ok === true, '验证 server_hello 签名');
  const openedReply = await postJson('/m/api/session/finish', finish.message);
  eq(openedReply.status, 200, 'finish 200');
  const opened = client.handleSessionOpen(openedReply.json);
  ok(opened.ok === true && opened.keys, '派生会话 key');
  const sse = openSse(`/m/api/stream?sid=${encodeURIComponent(opened.sid)}&token=${encodeURIComponent(openedReply.json.streamToken)}`);
  await sse.ready;
  await sse.waitFor((text) => text.includes('event: ready'));
  ok(true, 'SSE ready');

  const s2cWindow = (() => {
    const seen = new Set();
    return {
      check: (ctr) => ({ ok: !seen.has(Number(ctr)), code: 'MOBILE_REPLAY' }),
      commit: (ctr) => seen.add(Number(ctr)),
    };
  })();
  function openReply(envelope) {
    const check = s2cWindow.check(envelope.ctr);
    if (!check.ok) return check;
    const result = openEnvelope(envelope, { key: opened.keys.s2cKey, sid: opened.sid, dir: 's2c', now });
    if (result.ok) s2cWindow.commit(envelope.ctr);
    return result;
  }
  function makeEnvelope(ctr, payload) {
    return sealEnvelope({
      sid: opened.sid, dir: 'c2s', ctr, ts: now(), key: opened.keys.c2sKey, payload,
    });
  }
  const recordEvents = [];
  const collect = setInterval(() => {
    for (const frame of frames(sse.text)) {
      if (frame.event !== 'e') continue;
      let envelope;
      try { envelope = JSON.parse(frame.data); } catch { continue; }
      if (recordEvents.some((item) => item.ctr === envelope.ctr)) continue;
      const result = openEnvelope(envelope, { key: opened.keys.s2cKey, sid: opened.sid, dir: 's2c', now });
      if (result.ok) recordEvents.push({ ctr: envelope.ctr, payload: result.payload });
    }
  }, 100);

  // ── 3. send text → record 广播 ───────────────────────────────────────
  const sendText = await postJson('/m/api/e', makeEnvelope(1, { action: 'send', text: '你好，假手机', clientId: b64(seq(0x71, 16)) }));
  eq(sendText.status, 200, 'send text 200');
  const sendPayload = openReply(sendText.json);
  eq(sendPayload?.payload?.action, 'result', 'send 回 result');
  eq(sendPayload?.payload?.ok, true, 'send result ok');
  eq(sendPayload?.payload?.message?.text, '你好，假手机', 'send 回显正文');
  await sse.waitFor((text) => text.includes('event: e'));
  await new Promise((resolve) => setTimeout(resolve, 300));
  ok(recordEvents.some((item) => item.payload?.action === 'record' && item.payload?.record?.text === '你好，假手机'), 'SSE 收到 record 广播');

  // ── 4. upload image → send with imageId ──────────────────────────────
  const ctr = 2;
  const ts = now();
  const mime = 'image/png';
  const imageId = b64(seq(0x81, 16));
  const aad = uploadAad({ v: VERSION, sid: opened.sid, ctr, ts, mime, bytes: IMAGE_BYTES.length });
  const cipher = aeadEncrypt(opened.keys.c2sKey, envelopeNonce('c2s', ctr), utf8(aad), IMAGE_BYTES);
  const upload = await request('POST', '/m/api/upload', {
    headers: {
      'content-type': 'application/octet-stream',
      'x-genzai-sid': opened.sid,
      'x-genzai-ctr': String(ctr),
      'x-genzai-ts': String(ts),
      'x-genzai-mime': mime,
      'x-genzai-image-id': imageId,
      'x-genzai-bytes': String(IMAGE_BYTES.length),
    },
    body: cipher,
  });
  eq(upload.status, 200, 'upload 200');
  const uploadPayload = openReply(jsonBody(upload));
  eq(uploadPayload?.payload?.image?.id, imageId, 'upload 回图片 id');
  eq(uploadPayload?.payload?.image?.bytes, IMAGE_BYTES.length, 'upload 回明文长度');

  const sendImage = await postJson('/m/api/e', makeEnvelope(3, {
    action: 'send', text: '（图片）', clientId: b64(seq(0x91, 16)), imageId,
  }));
  eq(sendImage.status, 200, 'send image 200');
  const imagePayload = openReply(sendImage.json);
  eq(imagePayload?.payload?.message?.image?.id, imageId, 'send 回执带 imageId');
  ok(state.received.some((item) => item.action === 'send' && item.payload?.imageId === imageId), '服务端收到 imageId');

  // ── 4b. 她→手机：outbox + record 广播 + 加密下载解密 ──────────────────
  const herUploads = store.findImage(imageId, { scope: 'uploads' });
  ok(herUploads.ok === true, '她发图：源文件在 uploads');
  const outbox = gateway.service.sendImageToDevices({
    file: herUploads.file, mime: 'image/png', bytes: IMAGE_BYTES.length, caption: '给你看', itemId: 'e2e#1',
  });
  ok(outbox.ok === true && Boolean(outbox.image?.id), '她发图：sendImageToDevices 成功');
  ok(String(outbox.file).includes(`${path.sep}mobile${path.sep}outbox${path.sep}`), '她发图：复制进 outbox');
  const herRecord = {
    v: 1,
    id: 'rec-her-1',
    at: new Date(now()).toISOString(),
    role: 'assistant',
    text: '给你看',
    source: 'console',
    thinking: '',
    thinkingMs: 0,
    asThought: false,
    image: outbox.image,
  };
  state.records.push(herRecord);
  await gateway.service.broadcast({ action: 'record', record: herRecord });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const herEvent = recordEvents.find((item) => item.payload?.record?.id === 'rec-her-1');
  ok(Boolean(herEvent), '她发图：手机 SSE 收到 record');
  ok(herEvent?.payload?.record?.image?.id === outbox.image.id && !('path' in (herEvent?.payload?.record?.image ?? {})),
    '她发图：记录只有图片元数据（无路径）');
  ok(!JSON.stringify(herEvent?.payload ?? {}).includes(BASE), '她发图：广播不含数据根路径');

  const downloadEnvelope = makeEnvelope(4, { action: 'download', id: outbox.image.id });
  const downloadResponse = await request('POST', '/m/api/download', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(downloadEnvelope),
  });
  eq(downloadResponse.status, 200, 'download 200');
  eq(String(downloadResponse.headers['x-genzai-mime']), 'image/png', 'download 回 mime');
  eq(Number(downloadResponse.headers['x-genzai-bytes']), IMAGE_BYTES.length, 'download 回明文长度');
  const downloadCtr = Number(downloadResponse.headers['x-genzai-ctr']);
  const downloadTs = Number(downloadResponse.headers['x-genzai-ts']);
  ok(Number.isSafeInteger(downloadCtr) && downloadCtr > 0, 'download 回 s2c ctr');
  ok(s2cWindow.check(downloadCtr).ok === true, 'download ctr 在手机 s2c 窗口内');
  const downloadAadText = downloadAad({
    v: VERSION, sid: opened.sid, ctr: downloadCtr, ts: downloadTs, mime: 'image/png', bytes: IMAGE_BYTES.length,
  });
  const downloaded = aeadDecrypt(
    opened.keys.s2cKey, envelopeNonce('s2c', downloadCtr), utf8(downloadAadText), new Uint8Array(downloadResponse.body),
  );
  ok(Buffer.from(downloaded).equals(IMAGE_BYTES), 'download 解密回原图');
  s2cWindow.commit(downloadCtr);

  // ── 5. works.list → 作品媒体加密下载（P57-R10）──────────────────────
  const worksList = await postJson('/m/api/e', makeEnvelope(5, { action: 'works.list' }));
  eq(worksList.status, 200, 'works.list 200');
  const worksPayload = openReply(worksList.json)?.payload;
  eq(worksPayload?.action, 'works', 'works.list 返回 action=works');
  eq(worksPayload?.counts?.image, 1, 'works.list 只收允许根内的画');
  const worksItem = worksPayload?.items?.[0];
  ok(worksItem && worksItem.mediaUrl === null && worksItem.mediaId, '作品条目只给 opaque mediaId');
  ok(!JSON.stringify(worksPayload).includes(BASE), 'works.list 不泄露绝对路径');
  const worksEnvelope = makeEnvelope(6, { action: 'download', worksId: worksItem.mediaId });
  const worksDownload = await request('POST', '/m/api/download', {
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(worksEnvelope),
  });
  eq(worksDownload.status, 200, '作品媒体下载 200');
  eq(worksDownload.headers['content-type'], 'application/octet-stream', '作品媒体固定 octet-stream');
  const worksCtr = Number(worksDownload.headers['x-genzai-ctr']);
  const worksTs = Number(worksDownload.headers['x-genzai-ts']);
  const worksBytes = Number(worksDownload.headers['x-genzai-bytes']);
  const worksMime = String(worksDownload.headers['x-genzai-mime']);
  const worksOpened = openDownloadBody({
    headers: { sid: opened.sid, ctr: worksCtr, ts: worksTs, mime: worksMime, bytes: worksBytes },
    body: new Uint8Array(worksDownload.body),
    sid: opened.sid,
    mimes: WORKS_MIMES,
    maxBytes: WORKS_MAX_BYTES,
    decrypt: (aad, downloadCtr, data) => aeadDecrypt(
      opened.keys.s2cKey, envelopeNonce('s2c', downloadCtr), utf8(aad), data,
    ),
  });
  ok(worksOpened.ok === true, '作品媒体能被手机端解密');
  ok(Buffer.from(worksOpened.bytes).equals(IMAGE_BYTES), '作品媒体解密后逐字节一致');
  s2cWindow.commit(worksCtr);

  // ── 6. control.status / 强确认 ──────────────────────────────────────
  const control = await postJson('/m/api/e', makeEnvelope(7, { action: 'control.status' }));
  const controlPayload = openReply(control.json)?.payload;
  eq(controlPayload?.action, 'control', 'control.status 动作');
  eq(Object.keys(controlPayload?.subsystems || {}).length, 5, 'control.status 五子系统');
  eq(controlPayload?.bridge?.running, true, 'control.status 桥接在跑');

  const noConfirm = await postJson('/m/api/e', makeEnvelope(8, { action: 'subsystems.apply', switches: { main: false } }));
  eq(noConfirm.status, 200, '缺确认仍走加密信封');
  eqCode(openReply(noConfirm.json)?.payload, 'MOBILE_CONFIRM_REQUIRED', '缺 STOP_MAIN → 加密错误');

  const strong = await postJson('/m/api/e', makeEnvelope(9, { action: 'subsystems.apply', switches: { main: false }, confirm: 'STOP_MAIN' }));
  const strongPayload = openReply(strong.json)?.payload;
  eq(strongPayload?.action, 'control', '强确认 apply 成功');
  ok(Array.isArray(strongPayload?.changed) && strongPayload.changed.includes('main'), 'apply changed 含 main');
  eq(state.main, false, '假服务端主循环已关');

  const stopBridge = await postJson('/m/api/e', makeEnvelope(10, { action: 'bridge.stop', confirm: 'STOP_BRIDGE' }));
  eq(openReply(stopBridge.json)?.payload?.bridge?.running, false, 'STOP_BRIDGE 停桥接成功');

  // ── 7. 撤销：SSE revoked + 旧 sid 401 签名 notice ────────────────────
  const revoked = gateway.service.revokeDevice(deviceId);
  ok(revoked.ok === true && revoked.notice, '撤销生成签名 notice');
  const revokedText = await sse.waitFor((text) => text.includes('event: revoked'));
  const revokedFrame = lastFrame(revokedText, 'revoked');
  const notice = JSON.parse(revokedFrame.data);
  const verifiedNotice = verifyRevokeNotice({
    notice, serverEd25519PublicKey: b64uDecode(pairing.serverEd25519Pub), expectedDeviceId: deviceId,
  });
  ok(verifiedNotice.ok === true, 'SSE revoked 验签通过');

  const afterRevoke = await postJson('/m/api/e', makeEnvelope(11, { action: 'status' }));
  eq(afterRevoke.status, 401, '撤销后旧 sid 401');
  eqCode(afterRevoke.json, 'MOBILE_DEVICE_REVOKED', '撤销后 code');
  ok(afterRevoke.json?.notice, '401 带签名 notice');
  ok(verifyRevokeNotice({
    notice: afterRevoke.json.notice, serverEd25519PublicKey: b64uDecode(pairing.serverEd25519Pub), expectedDeviceId: deviceId,
  }).ok === true, '401 notice 验签通过');

  const phoneCache = new Map([['device', deviceSeed], ['messages', ['m1', 'm2']]]);
  eq(phoneCache.size, 2, '手机内存缓存有内容');
  phoneCache.clear();
  eq(phoneCache.size, 0, '验签通过后清内存缓存（模拟）');
  eq(gateway.status().devices.active, 0, '撤销后没有 active 设备');

  sse.close();
  clearInterval(collect);
  await gateway.stop();
  console.log(`✓ test-p56-mobile-e2e（${passed} 断言）`);
} finally {
  try { await gateway?.stop(); } catch {}
  if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
    console.log(`将删除：${BASE}`);
    fs.rmSync(BASE, { recursive: true, force: true });
  }
}
