// P57-R10：手机端「作品」只读接口 + 路径守门 + 权限 + 限流 + 头像。
//
// 证明什么：
//   · works.list 只归一已登记且 realpath 在允许根内的真实文件；源不存在 = 空列表，不报错；
//   · 返回给手机的是 opaque id，不含绝对路径；mediaUrl/thumbUrl 永远是 null（字节走加密信封）；
//   · 作品媒体只能按 worksId 走 POST /m/api/download 的密文响应，不能拿路径/任意 id 取；
//   · 扩展名白名单、符号链接/越界/坏 JSON 全部跳过；
//   · GET /m/avatar.png 优先 assets/deepseek娘.png；缺 assets/（公开仓库/发行 zip）时退回随包
//     mobile/icons/icon-192.png（200/图片字节/cache-control，未配对可看、HEAD/405）；
//   · 没有明文 GET /m/api/works*；作品动作需已配对会话；按设备限流。
//
// 运行：node scripts/test-mobile-works.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createMobileStore } from '../src/mobile/store.js';
import { createMobileGateway, MOBILE_CSP, MOBILE_CSP_NONCE } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { WORKS_MAX_BYTES, WORKS_MEDIA_MIMES, createWorksReader } from '../src/mobile/works.js';
import { VERSION, createHandshakeClient, envelopeNonce, openEnvelope, sealEnvelope } from '../src/mobile/protocol.js';
import { aeadDecrypt, b64uDecode, b64uEncode, ed25519KeygenFromSeed } from '../src/mobile/crypto.js';
import { fingerprintOf } from '../src/mobile/pairing.js';
import { WORKS_MAX_BYTES as CLIENT_WORKS_MAX_BYTES, WORKS_MIMES, openDownloadBody } from '../plugins/dsh-genzai-sim-agi/mobile/client-core.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);
const seq = (start, length) => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-mobile-works-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const PAINT = path.join(BASE, 'paint-out');
const CLIPS = path.join(BASE, 'video', 'clips');
const DATA = path.join(BASE, 'data');
const OUTSIDE = path.join(BASE, 'outside');
for (const dir of [PAINT, CLIPS, DATA, OUTSIDE, path.join(DATA, 'paint'), path.join(DATA, 'music')]) {
  fs.mkdirSync(dir, { recursive: true });
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const MP4 = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
const COVER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const goodImage = path.join(PAINT, '小鲸鱼_001.png');
const goodClip = path.join(CLIPS, 'clip-0123456789', 'clip.mp4');
const goodCover = path.join(CLIPS, 'clip-0123456789', 'cover.jpg');
fs.writeFileSync(goodImage, PNG);
fs.mkdirSync(path.dirname(goodClip), { recursive: true });
fs.writeFileSync(goodClip, MP4);
fs.writeFileSync(goodCover, COVER);
fs.writeFileSync(path.join(CLIPS, 'clip-0123456789', 'meta.json'), `${JSON.stringify({
  id: 'clip-0123456789',
  source: { title: '小鲸鱼的高光' },
  durationSec: 12.5,
  createdAt: Date.UTC(2026, 11, 7, 12, 0, 0),
  clip: goodClip,
  cover: goodCover,
})}\n`);
fs.writeFileSync(path.join(OUTSIDE, 'outside.png'), PNG);
fs.writeFileSync(path.join(PAINT, 'not-media.txt'), 'nope');
fs.writeFileSync(path.join(DATA, 'paint', 'library.json'), `${JSON.stringify({
  version: 1,
  items: [
    { id: 'p1', path: goodImage, mediaType: 'image', character: '小鲸鱼', at: '2026-12-07T05:03:41.880Z' },
    { id: 'p2', path: path.join(OUTSIDE, 'outside.png'), mediaType: 'image', character: '外面', at: '2026-12-07T05:00:00.000Z' },
    { id: 'p3', path: path.join(PAINT, 'not-media.txt'), mediaType: 'image', character: '坏', at: '2026-12-07T04:00:00.000Z' },
    { id: 'p4', path: 'relative/evil.png', mediaType: 'image', character: '相对', at: '2026-12-07T03:00:00.000Z' },
  ],
  stats: {},
})}\n`);
fs.writeFileSync(path.join(DATA, 'music', 'notes.jsonl'), [
  JSON.stringify({ at: '2026-12-06T08:00:00.000Z', title: '她写的第一首歌', sourceId: 'song-1' }),
  '{bad json',
  '',
  JSON.stringify({ at: '2026-12-06T09:00:00.000Z', title: '她写的第一首歌', sourceId: 'song-1' }),
].join('\n'));

let symlinkMade = false;
try {
  fs.symlinkSync(path.join(OUTSIDE, 'outside.png'), path.join(PAINT, 'link.png'));
  symlinkMade = true;
} catch {}

// ── 1. 纯读取：归一 / 守门 / 空态 ───────────────────────────────────────
const reader = createWorksReader({
  dataRoot: DATA,
  paintRoots: [PAINT],
  videoRoot: CLIPS,
  musicNotes: path.join(DATA, 'music', 'notes.jsonl'),
});
const listed = reader.list();
ok(listed.ok === true, 'list 永远 ok');
eq(listed.counts.image, 1, '画：只收允许根内的图片');
eq(listed.counts.video, 1, '视频：收 1 个片段');
eq(listed.counts.music, 1, '音乐：同歌同 source 去重');
eq(listed.counts.total, 3, '总数 3');
const image = listed.items.find((item) => item.type === 'image');
const video = listed.items.find((item) => item.type === 'video');
const music = listed.items.find((item) => item.type === 'music');
ok(image && /^p_[0-9a-f]{20}$/.test(image.id), '画 id 是 opaque p_<hex20>');
ok(video && /^v_[0-9a-f]{20}$/.test(video.id), '视频 id 是 opaque v_<hex20>');
ok(video && /^vc_[0-9a-f]{20}$/.test(video.thumbId), '视频封面是独立 vc_ id');
eq(video.durationMs, 12500, '视频时长转 ms');
eq(music.mediaId, null, '音乐笔记没有可播放文件时 mediaId=null');
for (const item of listed.items) {
  eq(item.mediaUrl, null, `${item.type} mediaUrl 不是明文 URL`);
  eq(item.thumbUrl, null, `${item.type} thumbUrl 不是明文 URL`);
}
const serialized = JSON.stringify(listed);
for (const bad of [BASE, PAINT, 'C:\\\\', '/tmp/']) ok(!serialized.includes(bad), `列表不泄露路径：${bad}`);
ok(!serialized.includes('outside.png'), '越界文件没进列表');
ok(!serialized.includes('not-media.txt'), '非白名单扩展名没进列表');
ok(symlinkMade ? !serialized.includes('link.png') : true, '符号链接没进列表');

const resolved = reader.resolve(image.id);
ok(resolved.ok === true && resolved.mime === 'image/png', '按 id 解析真实图片');
ok(fs.realpathSync(goodImage) === resolved.file, '解析结果只给服务端内部 file');
const resolvedCover = reader.resolve(video.thumbId);
ok(resolvedCover.ok === true && resolvedCover.mime === 'image/jpeg', '按缩略图 id 解析封面');
for (const bad of ['../../server-keys.json', 'p_' + '0'.repeat(20), '', 'p;rm', 'C:\\Windows\\win.ini']) {
  eqCode(reader.resolve(bad), 'MOBILE_WORKS_NOT_FOUND', `拒绝非法作品 id：${bad || '(空)'}`);
}
const emptyReader = createWorksReader({ dataRoot: path.join(BASE, 'nope') });
const emptyList = emptyReader.list();
ok(emptyList.ok === true && emptyList.items.length === 0 && emptyList.counts.total === 0, '源不存在 = 空列表，不报错');

const smallReader = createWorksReader({
  dataRoot: DATA, paintRoots: [PAINT], videoRoot: CLIPS,
  musicNotes: path.join(DATA, 'music', 'notes.jsonl'), maxMediaBytes: 4,
});
ok(!smallReader.list().items.some((item) => item.type === 'image'), '超过大小上限的媒体被跳过');

// ── 1b. P65-R11：音乐笔记可选 audio（只读；根守门与画/视频同口径）─────────
const MUSIC_AUDIO_DIR = path.join(DATA, 'music', 'audio');
fs.mkdirSync(MUSIC_AUDIO_DIR, { recursive: true });
const mp3File = path.join(MUSIC_AUDIO_DIR, '夜曲.mp3');
const MP3 = Buffer.from([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
fs.writeFileSync(mp3File, MP3);
const audioNotes = path.join(BASE, 'music-audio.jsonl');
fs.writeFileSync(audioNotes, [
  JSON.stringify({ at: '2026-12-06T10:00:00.000Z', title: '能听的夜曲', sourceId: 'song-audio', audio: 'audio/夜曲.mp3' }),
  JSON.stringify({ at: '2026-12-06T11:00:00.000Z', title: '越界的音频', sourceId: 'song-evil', audio: path.join(OUTSIDE, 'outside.png') }),
].join('\n'));
const audioReader = createWorksReader({
  dataRoot: DATA, paintRoots: [PAINT], videoRoot: CLIPS, musicNotes: audioNotes,
});
const audioList = audioReader.list();
const audioItem = audioList.items.find((item) => item.type === 'music' && item.title === '能听的夜曲');
const evilItem = audioList.items.find((item) => item.type === 'music' && item.title === '越界的音频');
ok(audioItem && /^mu_[0-9a-f]{20}$/.test(String(audioItem.mediaId)), '音乐笔记带 audio → 可播放 mediaId（opaque）');
ok(evilItem && evilItem.mediaId === null, '音乐 audio 越界/非音频 → mediaId=null（只有文字）');
const audioResolved = audioItem ? audioReader.resolve(audioItem.mediaId) : { ok: false };
ok(audioResolved.ok === true && audioResolved.mime === 'audio/mpeg', '音乐 audio 按 id 解析为 audio/mpeg');
ok(audioResolved.ok === true && fs.realpathSync(mp3File) === audioResolved.file, '音乐 audio 解析到真实文件（file 只给服务端）');
ok(!JSON.stringify(audioList).includes(MUSIC_AUDIO_DIR), '音乐列表不带音频目录/路径');

// 常量必须和服务端一致（两边各写一份，靠这条钉住）。
eq(JSON.stringify([...WORKS_MIMES].sort()), JSON.stringify([...WORKS_MEDIA_MIMES].sort()), '客户端/服务端作品 mime 白名单一致');
eq(CLIENT_WORKS_MAX_BYTES, WORKS_MAX_BYTES, '客户端/服务端作品大小上限一致');
ok(MOBILE_CSP.includes("media-src 'self' blob:") && MOBILE_CSP_NONCE.includes("media-src 'self' blob:"), 'CSP 允许 blob 媒体（不放宽脚本/style）');

// ── 2. HTTP：头像 / 无明文作品接口 ───────────────────────────────────────
const store = createMobileStore({
  root: BASE,
  dpapi: {
    protect: (plain) => `mock:${Buffer.from(String(plain), 'utf8').toString('base64')}`,
    unprotect: (blob) => Buffer.from(String(blob).slice(5), 'base64').toString('utf8'),
  },
  hardenFile: () => ({ ok: true }),
  hardenDir: () => ({ ok: true }),
  isHardened: () => true,
});

function request(port, method, pathname, { headers = {}, body = null } = {}) {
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
    req.setTimeout(8_000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const jsonBody = (response) => {
  try { return JSON.parse(response.body.toString('utf8')); } catch { return null; }
};
async function postJson(port, pathname, body) {
  const response = await request(port, 'POST', pathname, { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { ...response, json: jsonBody(response) };
}

let gateway = null;
let limitedGateway = null;
try {
  gateway = createMobileGateway({
    config: { enabled: true, port: 0 },
    store,
    port: 0,
    host: '127.0.0.1',
    peerOf: () => '127.0.0.1',
    works: reader,
    onAction: async ({ action }) => {
      if (action === 'works.list') return { ok: true, payload: { action: 'works', ...reader.list() } };
      return { ok: false, code: 'MOBILE_ACTION_UNKNOWN', error: '不认识的动作', hint: '' };
    },
  });
  const started = await gateway.start();
  ok(started.ok === true && started.port > 0, '作品网关临时端口启动');
  const port = gateway.port;

  const avatar = await request(port, 'GET', '/m/avatar.png');
  eq(avatar.status, 200, '未配对可看头像');
  eq(avatar.headers['content-type'], 'image/png', '头像 content-type');
  // P77-FIX2：公开仓库/发行 zip 不带 assets/；原图在就逐字节比对原图，不在就必须是随包兜底图。
  const legacyAvatar = path.join(process.cwd(), 'assets', 'deepseek娘.png');
  const fallbackAvatar = path.join(process.cwd(), 'plugins', 'dsh-genzai-sim-agi', 'mobile', 'icons', 'icon-192.png');
  if (fs.existsSync(legacyAvatar)) {
    ok(avatar.body.equals(fs.readFileSync(legacyAvatar)), '头像逐字节来自 assets/deepseek娘.png');
    ok(avatar.headers['x-genzai-avatar-source'] === undefined, '原图存在时不是兜底图');
  } else {
    ok(avatar.body.equals(fs.readFileSync(fallbackAvatar)), '缺 assets/ 时头像逐字节来自随包星汐鲸兜底图');
    eq(avatar.headers['x-genzai-avatar-source'], 'bundled', '缺 assets/ 时标记 bundled');
    ok(/max-age=300/.test(String(avatar.headers['cache-control'] ?? '')), '兜底头像带 cache-control');
  }
  const avatarHead = await request(port, 'HEAD', '/m/avatar.png');
  eq(avatarHead.status, 200, '头像 HEAD 200');
  eq(avatarHead.body.length, 0, '头像 HEAD 无响应体');
  eq((await request(port, 'POST', '/m/avatar.png')).status, 405, '头像 POST 405');
  const avatarTraversal = await request(port, 'GET', '/m/avatar.png/../server-keys.json');
  ok(avatarTraversal.status === 403 || avatarTraversal.status === 404, '头像路径穿越被拒（403/404）');
  ok(['MOBILE_PATH_DENIED', 'MOBILE_DOWNLOAD_NOT_FOUND'].includes(jsonBody(avatarTraversal)?.code), '头像路径穿越不返回文件');

  for (const pathname of ['/m/api/works', '/m/api/works/media', '/m/api/works/media?id=x']) {
    const response = await request(port, 'GET', pathname);
    ok(response.status === 404, `没有明文作品接口：${pathname}`);
    eqCode(jsonBody(response), 'MOBILE_ACTION_UNKNOWN', `明文作品接口返回未知动作：${pathname}`);
  }

  // ── 3. 配对 + 握手 + works.list / 加密下载 ─────────────────────────────
  const pairing = gateway.service.createPairing();
  const deviceSeed = seq(0x41, 32);
  const devicePub = b64uEncode(ed25519KeygenFromSeed(deviceSeed).publicKey);
  const deviceId = b64uEncode(seq(0x61, 16));
  const pair = await postJson(port, '/m/api/pair', {
    v: VERSION, pairId: pairing.pairId, pairSecret: pairing.secret,
    deviceId, deviceName: '假手机（作品）', ed25519Pub: devicePub, ua: 'fake-works',
  });
  ok(pair.json?.pending === true, '作品测试配对 pending');
  ok(gateway.service.confirmPairing(deviceId).ok === true, '作品测试配对确认');
  const active = await postJson(port, '/m/api/pair/status', { v: VERSION, deviceId, pendingToken: pair.json.pendingToken });
  eq(active.json?.state, 'active', '作品测试配对 active');

  const client = createHandshakeClient({
    deviceId, deviceEd25519Seed: deviceSeed,
    serverEd25519PublicKey: b64uDecode(pairing.serverEd25519Pub),
  });
  const hello = await postJson(port, '/m/api/session/hello', client.start().message);
  eq(hello.status, 200, '作品测试 hello 200');
  const finish = client.handleServerHello(hello.json);
  ok(finish.ok === true, '作品测试 server_hello 验签');
  const openedReply = await postJson(port, '/m/api/session/finish', finish.message);
  eq(openedReply.status, 200, '作品测试 finish 200');
  const opened = client.handleSessionOpen(openedReply.json);
  ok(opened.ok === true && opened.keys, '作品测试派生会话 key');

  let ctr = 0;
  function envelopeFor(payload) {
    ctr += 1;
    return sealEnvelope({ sid: opened.sid, dir: 'c2s', ctr, ts: Date.now(), key: opened.keys.c2sKey, payload });
  }
  function openReply(response) {
    const openedBody = openEnvelope(response.json, {
      key: opened.keys.s2cKey, sid: opened.sid, dir: 's2c', now: Date.now(),
    });
    ok(openedBody.ok === true, 's2c 信封可解开', JSON.stringify(openedBody));
    return openedBody.payload;
  }
  const postEnvelope = async (payload, pathname = '/m/api/e') => postJson(port, pathname, envelopeFor(payload));

  const worksReply = await postEnvelope({ action: 'works.list' });
  eq(worksReply.status, 200, 'works.list 200');
  const worksPayload = openReply(worksReply);
  eq(worksPayload.action, 'works', 'works.list 返回 action=works');
  eq(worksPayload.items.length, 3, 'works.list 条目数');
  eq(worksPayload.counts.total, 3, 'works.list counts.total');
  ok(!JSON.stringify(worksPayload).includes(BASE), '加密回包也不含路径');

  const mediaReply = await postEnvelope({ action: 'download', worksId: image.id }, '/m/api/download');
  eq(mediaReply.status, 200, '作品媒体下载 200');
  eq(mediaReply.headers['content-type'], 'application/octet-stream', '作品媒体固定 octet-stream');
  const mime = String(mediaReply.headers['x-genzai-mime']);
  const bytes = Number(mediaReply.headers['x-genzai-bytes']);
  const s2cCtr = Number(mediaReply.headers['x-genzai-ctr']);
  const s2cTs = Number(mediaReply.headers['x-genzai-ts']);
  const download = openDownloadBody({
    headers: {
      sid: mediaReply.headers['x-genzai-sid'], ctr: s2cCtr, ts: s2cTs, mime, bytes,
    },
    body: mediaReply.body,
    sid: opened.sid,
    mimes: WORKS_MIMES,
    maxBytes: WORKS_MAX_BYTES,
    decrypt: (aad, downloadCtr, data) => aeadDecrypt(opened.keys.s2cKey, envelopeNonce('s2c', downloadCtr), new TextEncoder().encode(aad), data),
  });
  ok(download.ok === true, '作品媒体能被手机端解密', JSON.stringify(download));
  ok(Buffer.from(download.bytes).equals(PNG), '作品媒体解密后逐字节一致');

  const coverReply = await postEnvelope({ action: 'download', worksId: video.thumbId }, '/m/api/download');
  eq(coverReply.status, 200, '作品封面下载 200');
  const coverDownload = openDownloadBody({
    headers: {
      sid: coverReply.headers['x-genzai-sid'],
      ctr: Number(coverReply.headers['x-genzai-ctr']),
      ts: Number(coverReply.headers['x-genzai-ts']),
      mime: String(coverReply.headers['x-genzai-mime']),
      bytes: Number(coverReply.headers['x-genzai-bytes']),
    },
    body: coverReply.body,
    sid: opened.sid,
    mimes: WORKS_MIMES,
    maxBytes: WORKS_MAX_BYTES,
    decrypt: (aad, downloadCtr, data) => aeadDecrypt(opened.keys.s2cKey, envelopeNonce('s2c', downloadCtr), new TextEncoder().encode(aad), data),
  });
  ok(coverDownload.ok === true && Buffer.from(coverDownload.bytes).equals(COVER), '封面解密后逐字节一致');

  for (const bad of ['../../server-keys.json', 'p_' + '0'.repeat(20), 'p;rm']) {
    const response = await postEnvelope({ action: 'download', worksId: bad }, '/m/api/download');
    eqCode(jsonBody(response), 'MOBILE_WORKS_NOT_FOUND', `作品媒体拒绝非法 id：${bad}`);
  }
  const plainId = await postEnvelope({ action: 'download', id: image.id }, '/m/api/download');
  eqCode(jsonBody(plainId), 'MOBILE_DOWNLOAD_NOT_FOUND', '作品 id 不能当聊天图片 id 取');

  const unknownSid = b64uEncode(seq(0x99, 16));
  const unknownEnv = sealEnvelope({
    sid: unknownSid, dir: 'c2s', ctr: 1, ts: Date.now(), key: opened.keys.c2sKey, payload: { action: 'works.list' },
  });
  const unknown = await postJson(port, '/m/api/e', unknownEnv);
  eq(unknown.status, 401, '未知会话的 works.list 401');

  // ── 4. 限流：messagePerMin=2 时第 3 个信封请求 429 ─────────────────────
  limitedGateway = createMobileGateway({
    config: { enabled: true, port: 0, messagePerMin: 2 },
    store,
    port: 0,
    host: '127.0.0.1',
    peerOf: () => '127.0.0.2',
    works: reader,
    onAction: async () => ({ ok: true, payload: { action: 'works', items: [], counts: { image: 0, video: 0, music: 0, total: 0 } } }),
  });
  const limitedStarted = await limitedGateway.start();
  ok(limitedStarted.ok === true, '限流网关启动');
  const lport = limitedGateway.port;
  const lpair = limitedGateway.service.createPairing();
  const lSeed = seq(0x71, 32);
  const lPub = b64uEncode(ed25519KeygenFromSeed(lSeed).publicKey);
  const lDeviceId = b64uEncode(seq(0x81, 16));
  await postJson(lport, '/m/api/pair', {
    v: VERSION, pairId: lpair.pairId, pairSecret: lpair.secret,
    deviceId: lDeviceId, deviceName: '限流手机', ed25519Pub: lPub, ua: 'fake-rate',
  });
  limitedGateway.service.confirmPairing(lDeviceId);
  const lclient = createHandshakeClient({
    deviceId: lDeviceId, deviceEd25519Seed: lSeed,
    serverEd25519PublicKey: b64uDecode(lpair.serverEd25519Pub),
  });
  const lhello = await postJson(lport, '/m/api/session/hello', lclient.start().message);
  const lfinish = lclient.handleServerHello(lhello.json);
  const lopenReply = await postJson(lport, '/m/api/session/finish', lfinish.message);
  const lopen = lclient.handleSessionOpen(lopenReply.json);
  ok(lopen.ok === true, '限流会话握手');
  let lctr = 0;
  let limited = false;
  for (let i = 0; i < 4; i += 1) {
    lctr += 1;
    const env = sealEnvelope({ sid: lopen.sid, dir: 'c2s', ctr: lctr, ts: Date.now(), key: lopen.keys.c2sKey, payload: { action: 'works.list' } });
    const response = await postJson(lport, '/m/api/e', env);
    if (response.status === 429) {
      eqCode(response.json, 'MOBILE_RATE_LIMITED', '作品动作按设备限流');
      ok(Number(response.json?.retryAfterMs) > 0, '429 带 retryAfterMs');
      limited = true;
      break;
    }
  }
  ok(limited, 'messagePerMin=2 时第 3 个请求 429');

  console.log(`✓ test-mobile-works（${passed} 断言）`);
} finally {
  try { await gateway?.stop(); } catch {}
  try { await limitedGateway?.stop(); } catch {}
  try {
    if (BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) {
      console.log(`将删除：${BASE}`);
      fs.rmSync(BASE, { recursive: true, force: true });
    }
  } catch {}
}
