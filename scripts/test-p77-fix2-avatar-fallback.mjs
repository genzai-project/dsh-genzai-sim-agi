// @domain mobile
// P77-FIX2：`GET /m/avatar.png` 的缺素材兜底（公开仓库/发行 zip 不带 assets/）。
//
// 证明什么：
//   · 原图存在：200 + image/png + 字节逐字节一致（不走兜底标记）；
//   · 原图不存在（ENOENT）：200 + 随包星汐鲸头像 `mobile/icons/icon-192.png` + `cache-control` +
//     `x-genzai-avatar-source: bundled`，HEAD 无响应体，ETag 支持 304；
//   · 原图读失败/空文件/路径是目录：同样退兜底，不 500；
//   · 兜底图也缺失：结构化 404（`MOBILE_AVATAR_NOT_FOUND`），不是 500/裸错误；
//   · 真实网关路由：缺 assets/ 时手机端拿到的仍是图片；POST 405、`/m/avatar.png/../...` 403/404 不变；
//   · 兜底图随包：release-excludes 允许 `mobile/icons/icon-192.png`，继续排除 `assets/`。
//
// 运行：node scripts/test-p77-fix2-avatar-fallback.mjs
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { createMobileStore } from '../src/mobile/store.js';
import {
  AVATAR_FALLBACK_REL, AVATAR_SOURCE_HEADER, createMobileGateway, sendLegacyAvatar,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';
import { isReleasePathAllowed } from './release-excludes.mjs';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);

const ROOT = process.cwd();
const LEGACY = path.join(ROOT, 'assets', 'deepseek娘.png');
const FALLBACK = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', AVATAR_FALLBACK_REL);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const fallbackBytes = fs.readFileSync(FALLBACK);

ok(fs.existsSync(FALLBACK) && fallbackBytes.length > 0 && fallbackBytes.subarray(0, 8).equals(PNG_MAGIC), '随包兜底图存在且是 PNG');
ok(isReleasePathAllowed(`plugins/dsh-genzai-sim-agi/${AVATAR_FALLBACK_REL}`) === true, '兜底图随发行包（release-excludes 允许）');
ok(isReleasePathAllowed('assets/deepseek娘.png') === false, '原图仍被 release-excludes 排除');

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-avatar-fallback-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const MISSING = path.join(BASE, 'missing-assets');
fs.mkdirSync(MISSING, { recursive: true });
const PRIMARY = path.join(BASE, 'primary.png');
fs.writeFileSync(PRIMARY, Buffer.concat([PNG_MAGIC, Buffer.from('primary-avatar')]));
const EMPTY = path.join(BASE, 'empty.png');
fs.writeFileSync(EMPTY, Buffer.alloc(0));
const AS_DIR = path.join(BASE, 'avatar-dir.png');
fs.mkdirSync(AS_DIR);

function startServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}
function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}
function request(server, method, pathname, { headers = {} } = {}) {
  const port = server.address().port;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(8_000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
const jsonBody = (response) => {
  try { return JSON.parse(response.body.toString('utf8')); } catch { return null; }
};

// ── 1. 原图存在：字节一致，不走兜底 ──────────────────────────────────────
{
  const server = await startServer((req, res) => sendLegacyAvatar(req, res, { assetFile: PRIMARY, fallbackFile: FALLBACK }));
  const response = await request(server, 'GET', '/m/avatar.png');
  eq(response.status, 200, '原图存在：200');
  eq(response.headers['content-type'], 'image/png', '原图存在：MIME');
  ok(response.body.equals(fs.readFileSync(PRIMARY)), '原图存在：字节一致');
  eq(response.headers[AVATAR_SOURCE_HEADER], undefined, '原图存在：没有兜底标记');
  eq(response.headers['cache-control'], 'private, no-cache', '原图存在：保持 no-cache');
  const head = await request(server, 'HEAD', '/m/avatar.png');
  eq(head.status, 200, '原图存在：HEAD 200');
  eq(head.body.length, 0, '原图存在：HEAD 无响应体');
  await closeServer(server);
}

// ── 2. ENOENT：退随包星汐鲸头像（200 + 缓存头 + 304）────────────────────
{
  const server = await startServer((req, res) => sendLegacyAvatar(req, res, {
    assetFile: path.join(MISSING, 'deepseek娘.png'), fallbackFile: FALLBACK,
  }));
  const response = await request(server, 'GET', '/m/avatar.png');
  eq(response.status, 200, '缺原图：降级 200（不是 404/500）');
  eq(response.headers['content-type'], 'image/png', '缺原图：MIME image/png');
  ok(response.body.equals(fallbackBytes), '缺原图：字节逐字节来自随包兜底图');
  eq(response.headers[AVATAR_SOURCE_HEADER], 'bundled', '缺原图：标记 bundled');
  ok(/private,\s*max-age=300/.test(String(response.headers['cache-control'] ?? '')), '缺原图：cache-control private, max-age=300');
  eq(Number(response.headers['content-length']), fallbackBytes.length, '缺原图：content-length 正确');
  const etag = String(response.headers.etag ?? '');
  ok(etag.startsWith('W/"'), '缺原图：弱 ETag');
  const cached = await request(server, 'GET', '/m/avatar.png', { headers: { 'if-none-match': etag } });
  eq(cached.status, 304, '缺原图：If-None-Match → 304');
  eq(cached.body.length, 0, '缺原图：304 无响应体');
  const head = await request(server, 'HEAD', '/m/avatar.png');
  eq(head.status, 200, '缺原图：HEAD 200');
  eq(head.body.length, 0, '缺原图：HEAD 无响应体');
  await closeServer(server);
}

// ── 3. 读失败：空文件 / 路径是目录 都退兜底，不 500 ──────────────────────
{
  const server = await startServer((req, res) => sendLegacyAvatar(req, res, { assetFile: EMPTY, fallbackFile: FALLBACK }));
  const empty = await request(server, 'GET', '/m/avatar.png');
  eq(empty.status, 200, '原图为空文件：降级 200');
  ok(empty.body.equals(fallbackBytes), '原图为空文件：返回兜底图');
  await closeServer(server);

  const dirServer = await startServer((req, res) => sendLegacyAvatar(req, res, { assetFile: AS_DIR, fallbackFile: FALLBACK }));
  const asDir = await request(dirServer, 'GET', '/m/avatar.png');
  eq(asDir.status, 200, '原图路径是目录：降级 200');
  ok(asDir.body.equals(fallbackBytes), '原图路径是目录：返回兜底图');
  await closeServer(dirServer);
}

// ── 4. 两级都缺失：结构化 404，不 500/裸错误 ─────────────────────────────
{
  const server = await startServer((req, res) => sendLegacyAvatar(req, res, {
    assetFile: path.join(MISSING, 'a.png'), fallbackFile: path.join(MISSING, 'b.png'),
  }));
  const response = await request(server, 'GET', '/m/avatar.png');
  eq(response.status, 404, '原图+兜底都没有：404');
  eq(response.headers['content-type'], 'application/json; charset=utf-8', '原图+兜底都没有：结构化 JSON');
  eqCode(jsonBody(response), 'MOBILE_AVATAR_NOT_FOUND', '原图+兜底都没有：错误码');
  await closeServer(server);
}

// ── 5. 真实网关：缺 assets/ 时手机端仍拿到图片；方法/路径守门不变 ─────────
{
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
  const gateway = createMobileGateway({
    config: { enabled: true, port: 0 },
    store,
    port: 0,
    host: '127.0.0.1',
    peerOf: () => '127.0.0.1',
  });
  const started = await gateway.start();
  ok(started.ok === true && started.port > 0, '头像网关临时端口启动');
  const port = gateway.port;
  const get = (pathname, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });

  const avatar = await get('/m/avatar.png');
  eq(avatar.status, 200, '真实网关：头像 200');
  eq(avatar.headers['content-type'], 'image/png', '真实网关：头像 MIME');
  if (fs.existsSync(LEGACY)) {
    ok(avatar.body.equals(fs.readFileSync(LEGACY)), '真实网关：有原图时字节一致');
    eq(avatar.headers[AVATAR_SOURCE_HEADER], undefined, '真实网关：有原图时不标兜底');
  } else {
    ok(avatar.body.equals(fallbackBytes), '真实网关：缺 assets/ 时返回随包兜底图');
    eq(avatar.headers[AVATAR_SOURCE_HEADER], 'bundled', '真实网关：缺 assets/ 时标 bundled');
  }
  const post = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/m/avatar.png', method: 'POST' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  eq(post, 405, '真实网关：头像 POST 仍 405');
  const traversal = await get('/m/avatar.png/../server-keys.json');
  ok(traversal.status === 403 || traversal.status === 404, '真实网关：路径穿越仍 403/404');
  ok(['MOBILE_PATH_DENIED', 'MOBILE_DOWNLOAD_NOT_FOUND'].includes(jsonBody(traversal)?.code), '真实网关：路径穿越不返回文件');
  await gateway.stop();
}

console.log(`\n✅ test-p77-fix2-avatar-fallback 通过（${passed} 条断言）`);
