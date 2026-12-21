// P57-R8：壳的自更新端点（GET /m/api/app/version 与 /m/api/app/download）。
//
// 证明什么：
//   · 两条端点**无配对**也能取（更新要在锁屏/未登录时也能用），但仍只收私网对端、按对端限流。
//   · version 只回 version/versionCode/size/sha256/notes/at，不泄露任何路径。
//   · download 只认 <数据根>/mobile/app/genzai-<version>.apk：白名单文件名、大小与 version.json 一致、
//     application/vnd.android.package-archive、no-store；HEAD 只回头。
//   · 坏 version.json / 缺包 / 大小不符 → 404 或 500，不给路径、不目录遍历。
// 不证明什么：真机安装、签名校验（Android 安装器兜底）、网关启动接线（test-mobile-gateway 管）。
// 临时根只从 os.tmpdir() 派生并断言 genzai- 前缀，结束删除。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';

import { createMobileStore } from '../src/mobile/store.js';
import { createMobileGateway } from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) {
    console.error(`❌ ${label} ${extra}`);
    process.exit(1);
  }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);
const eqCode = (body, code, label) => ok(body?.code === code, label, `实际 ${body?.code}`);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-app-update-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const appDir = path.join(BASE, 'mobile', 'app');
fs.mkdirSync(appDir, { recursive: true });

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

let peer = '127.0.0.1';
const gateway = createMobileGateway({
  config: { enabled: true, port: 0 },
  store,
  port: 0,
  host: '127.0.0.1',
  peerOf: () => peer,
});
const started = await gateway.start();
ok(started.ok === true, '网关启动（127.0.0.1 临时端口）', JSON.stringify(started));
const PORT = started.port;

function request(method, pathname, { headers = {}, port = PORT } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}
const jsonOf = (res) => {
  try { return JSON.parse(res.body.toString('utf8')); } catch { return null; }
};
const writeVersion = (value) => fs.writeFileSync(path.join(appDir, 'version.json'), JSON.stringify(value), 'utf8');
const removeVersion = () => {
  try { fs.unlinkSync(path.join(appDir, 'version.json')); } catch { /* 没有就没有 */ }
};

const APK_BYTES = Buffer.concat([Buffer.from('PK\u0003\u0004GENZAI-FAKE-APK\n', 'utf8'), Buffer.alloc(2048, 7)]);
const APK_SHA = crypto.createHash('sha256').update(APK_BYTES).digest('hex');
const APK_NAME = 'genzai-1.16.0.apk';
fs.writeFileSync(path.join(appDir, APK_NAME), APK_BYTES);
const VERSION = {
  version: '1.16.0',
  versionCode: 11600,
  size: APK_BYTES.length,
  sha256: APK_SHA,
  notes: 'P57-R8 测试包\n第二行会被压掉',
  at: '2026-12-07T20:30:00+08:00',
};

// ── 1. 还没有 version.json ───────────────────────────────────────────────
{
  removeVersion();
  const res = await request('GET', '/m/api/app/version');
  eq(res.status, 404, '没有 version.json → 404');
  eqCode(jsonOf(res), 'MOBILE_APP_NOT_FOUND', '没有 version.json → MOBILE_APP_NOT_FOUND');
  ok(!res.body.toString('utf8').includes(BASE), '404 不泄露数据根路径');
}

// ── 2. 正常版本信息（未配对） ────────────────────────────────────────────
{
  writeVersion(VERSION);
  const res = await request('GET', '/m/api/app/version');
  eq(res.status, 200, 'version 200（未配对也可取）');
  const body = jsonOf(res);
  eq(body?.version, '1.16.0', 'version 字段');
  eq(body?.versionCode, 11600, 'versionCode 字段');
  eq(body?.size, APK_BYTES.length, 'size 字段');
  eq(body?.sha256, APK_SHA, 'sha256 字段');
  ok(typeof body?.notes === 'string' && !body.notes.includes('\n'), 'notes 已压成单行');
  ok(typeof body?.at === 'string' && body.at.length > 0, 'at 字段');
  ok(!('file' in (body ?? {})) && !('path' in (body ?? {})), '不回文件名/路径字段');
  ok(!res.body.toString('utf8').includes(BASE), 'version 响应不含数据根路径');
  eq(res.headers['cache-control'], 'no-store', 'version no-store');
  eq(res.headers['content-type'], 'application/json; charset=utf-8', 'version content-type');
}

// ── 3. 正常下载 ─────────────────────────────────────────────────────────
{
  const res = await request('GET', '/m/api/app/download');
  eq(res.status, 200, 'download 200（未配对也可取）');
  eq(res.headers['content-type'], 'application/vnd.android.package-archive', 'download MIME 正确');
  eq(Number(res.headers['content-length']), APK_BYTES.length, 'download content-length 正确');
  ok(res.body.equals(APK_BYTES), 'download 字节与 APK 一致');
  eq(res.headers['cache-control'], 'no-store', 'download no-store');
  ok(String(res.headers['content-disposition'] ?? '').includes(APK_NAME), 'download 带白名单文件名');
  ok(!res.headers['content-disposition'].includes(BASE), 'download 响应头不含数据根路径');
  eq(res.headers['x-content-type-options'], 'nosniff', 'download nosniff');
}

// ── 4. HEAD ─────────────────────────────────────────────────────────────
{
  const res = await request('HEAD', '/m/api/app/download');
  eq(res.status, 200, 'HEAD download 200');
  eq(Number(res.headers['content-length']), APK_BYTES.length, 'HEAD 带 content-length');
  eq(res.body.length, 0, 'HEAD 不回 body');
}

// ── 5. 方法/对端 ────────────────────────────────────────────────────────
{
  let res = await request('POST', '/m/api/app/version');
  eq(res.status, 405, 'POST version → 405');
  eqCode(jsonOf(res), 'MOBILE_METHOD', 'POST version → MOBILE_METHOD');
  res = await request('PUT', '/m/api/app/download');
  eq(res.status, 405, 'PUT download → 405');

  peer = '8.8.8.8';
  res = await request('GET', '/m/api/app/version');
  eq(res.status, 403, '公网对端取 version → 403');
  eqCode(jsonOf(res), 'MOBILE_NOT_PRIVATE_PEER', '公网对端 → MOBILE_NOT_PRIVATE_PEER');
  res = await request('GET', '/m/api/app/download');
  eq(res.status, 403, '公网对端下载 → 403');
  peer = '127.0.0.1';
}

// ── 6. 路径/文件白名单 ──────────────────────────────────────────────────
{
  writeVersion({ ...VERSION, version: '../../server-keys' });
  let res = await request('GET', '/m/api/app/version');
  eq(res.status, 404, 'version 带 ../ → 404');
  res = await request('GET', '/m/api/app/download');
  eq(res.status, 404, 'version 带 ../ → download 404');

  writeVersion({ ...VERSION, version: '1.16.0.exe' });
  res = await request('GET', '/m/api/app/download');
  eq(res.status, 404, '非 .apk 版本名 → 404');

  writeVersion({ ...VERSION, version: '1.16.0' });
  fs.renameSync(path.join(appDir, APK_NAME), path.join(appDir, `${APK_NAME}.bak`));
  res = await request('GET', '/m/api/app/download');
  eq(res.status, 404, 'APK 不在 → download 404');
  fs.renameSync(path.join(appDir, `${APK_NAME}.bak`), path.join(appDir, APK_NAME));
}

// ── 7. 不一致/坏清单 ────────────────────────────────────────────────────
{
  writeVersion({ ...VERSION, size: VERSION.size + 1 });
  const res = await request('GET', '/m/api/app/download');
  eq(res.status, 500, 'size 与 APK 不一致 → 500');
  eqCode(jsonOf(res), 'MOBILE_APP_INVALID', 'size 不一致 → MOBILE_APP_INVALID');

  writeVersion({ ...VERSION, sha256: 'not-a-sha' });
  eq((await request('GET', '/m/api/app/version')).status, 404, 'sha256 非法 → 404');

  writeVersion({ ...VERSION, versionCode: 0 });
  eq((await request('GET', '/m/api/app/version')).status, 404, 'versionCode 非法 → 404');

  fs.writeFileSync(path.join(appDir, 'version.json'), 'x'.repeat(70 * 1024), 'utf8');
  eq((await request('GET', '/m/api/app/version')).status, 404, 'version.json 超过 64KB → 404');

  fs.writeFileSync(path.join(appDir, 'version.json'), '{"version":"1.16.0"}', 'utf8');
  eq((await request('GET', '/m/api/app/version')).status, 404, '缺字段的 version.json → 404');
}

// ── 8. 限流（下载 20/分钟/对端；用新网关实例，避免前面用例消耗计数） ─────
{
  writeVersion(VERSION);
  const limitGateway = createMobileGateway({
    config: { enabled: true, port: 0 },
    store,
    port: 0,
    host: '127.0.0.1',
    peerOf: () => '127.0.0.1',
  });
  const limitStarted = await limitGateway.start();
  ok(limitStarted.ok === true, '限流用网关启动');
  const limitPort = limitStarted.port;
  const statuses = [];
  for (let i = 0; i < 21; i += 1) {
    statuses.push((await request('GET', '/m/api/app/download', { port: limitPort })).status);
  }
  eq(statuses.filter((s) => s === 200).length, 20, '下载前 20 次 200');
  eq(statuses[20], 429, '第 21 次下载 → 429');
  const last = await request('GET', '/m/api/app/download', { port: limitPort });
  eq(last.status, 429, '继续请求仍 429');
  const body = jsonOf(last);
  eqCode(body, 'MOBILE_RATE_LIMITED', '429 → MOBILE_RATE_LIMITED');
  ok(Number(body?.retryAfterMs) > 0, '429 带 retryAfterMs');
  await limitGateway.stop();
}

await gateway.stop();
console.log(`\n✅ test-mobile-app-update 通过：${passed} 条断言`);
console.log(`将删除：${BASE}`);
fs.rmSync(BASE, { recursive: true, force: true });
