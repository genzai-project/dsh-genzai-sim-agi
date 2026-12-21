// P77-FIX2：手机端图标/清单的「能拿到新 LOGO + 缓存击穿」门禁。
// @domain mobile
//
// 现象：S10 已把 `mobile/icons/*`、`mobile/icon.svg` 换成星汐鲸，但主人在手机上看到的还是旧 LOGO。
// 根因不在网关 404：静态路由本来就能出图标；问题是 ① 未见得每个请求都命中；
// ② manifest/index 的图标 URL 一直没有版本参数，PWA/壳按 URL 长期缓存；③ 已装 APK 的桌面图标
// 烤在 APK 资源里，服务端换图不会变（步骤写进 docs/ANDROID-APP.md）。
//
// 本门禁证明什么（临时数据根 + 127.0.0.1 随机端口，不启动真实网关、不写真实 data/）：
//   · `/m/icons/*.png`、`/m/icon.svg`、`/m/favicon.ico`：200 + 正确 MIME + `private, no-cache` + 弱 ETag，
//     字节与磁盘文件逐字节一致；带 `?v=` 仍 200；If-None-Match 回 304；HEAD 无 body；
//   · `/m/manifest.webmanifest`：响应里每个图标 src 都带 `?v=<package.json 版本>`（源文件是占位符），
//     MIME 正确、no-cache + ETag、没有残留占位符；
//   · `/m/` 的 manifest/favicon/apple-touch-icon/SVG 链接也带同一版本；
//   · manifest 写的 PNG 尺寸与真实文件 IHDR 尺寸一致（192/512、maskable 192/512、apple-touch 180）；
//   · 缺失图标 404（结构化 code，不抛异常），带 query 也 404。
// 不证明什么：真机安装后的桌面图标刷新（系统行为，见 docs/ANDROID-APP.md §7.5）、APK 构建。
//
// 运行：node scripts/test-mobile-icon-update.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { createMobileStore } from '../src/mobile/store.js';
import {
  ASSET_VERSION_PLACEHOLDER, MOBILE_ASSET_VERSION, createMobileGateway,
} from '../plugins/dsh-genzai-sim-agi/lib/mobile-gateway.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MOBILE = path.join(ROOT, 'plugins', 'dsh-genzai-sim-agi', 'mobile');
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let passed = 0;
function ok(cond, label, extra = '') {
  if (!cond) { console.error(`❌ ${label} ${extra}`); process.exit(1); }
  passed += 1;
}
const eq = (actual, expected, label) => ok(actual === expected, label, `期望 ${expected}，实际 ${actual}`);

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-f1-icon-'));
if (!BASE.startsWith(path.join(os.tmpdir(), 'genzai-'))) throw new Error(`临时目录越界：${BASE}`);
const now = () => 1_700_000_000_000;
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
const gateway = createMobileGateway({ config: { enabled: true, port: 0 }, store, port: 0, host: '127.0.0.1', now });

let port = 0;
function request(method, pathname, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(8_000, () => req.destroy(new Error(`timeout ${pathname}`)));
    req.on('error', reject);
    req.end();
  });
}
const jsonOf = (res) => { try { return JSON.parse(res.body.toString('utf8')); } catch { return null; } };
/** PNG IHDR 像素尺寸（前 24 字节即可判定）。 */
function pngSize(buffer) {
  ok(buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47, '读取 PNG 头成功', '不是 PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
const diskFile = (rel) => fs.readFileSync(path.join(MOBILE, rel));
const stripQuery = (src) => src.split('?')[0];

const started = await gateway.start();
ok(started.ok === true, '隔离网关启动（随机端口）', JSON.stringify(started));
port = started.port;

// ── 1. 版本号来自 package.json，不是文件里写死的数字 ─────────────────────
eq(MOBILE_ASSET_VERSION, PKG.version, '静态资源版本 = package.json version');
eq(ASSET_VERSION_PLACEHOLDER, '__ASSET_VERSION__', '占位符常量导出');
const manifestDiskText = fs.readFileSync(path.join(MOBILE, 'manifest.webmanifest'), 'utf8');
ok(!/\?v=\d/.test(manifestDiskText), 'manifest 源文件没有写死版本号');
ok(manifestDiskText.includes(`?v=${ASSET_VERSION_PLACEHOLDER}`), 'manifest 源文件的图标 src 用占位符');
const indexDisk = fs.readFileSync(path.join(MOBILE, 'index.html'), 'utf8');
ok(!/\/m\/(?:icons\/[^"?]+|icon\.svg|manifest\.webmanifest|favicon\.ico)\?v=\d/.test(indexDisk), 'index.html 源文件没有写死版本号');
eq((indexDisk.match(new RegExp(`\\?v=${ASSET_VERSION_PLACEHOLDER}`, 'g')) ?? []).length, 5,
  'index.html 的 manifest/favicon×2/SVG/apple-touch 五个链接都用占位符');

// ── 2. 图标路由：200 / MIME / 缓存头 / 字节一致 / ?v= 命中 ──────────────
const pngIcons = [
  ['icons/icon-192.png', 192], ['icons/icon-384.png', 384], ['icons/icon-512.png', 512],
  ['icons/icon-maskable-192.png', 192], ['icons/icon-maskable-512.png', 512],
  ['icons/apple-touch-icon.png', 180], ['icons/favicon-16.png', 16], ['icons/favicon-32.png', 32], ['icons/favicon-48.png', 48],
];
for (const [rel, size] of pngIcons) {
  const urlPath = `/m/${rel}`;
  const disk = diskFile(rel);
  const res = await request('GET', urlPath);
  eq(res.status, 200, `${urlPath} 200`);
  eq(String(res.headers['content-type'] ?? ''), 'image/png', `${urlPath} MIME image/png`);
  eq(res.headers['cache-control'], 'private, no-cache', `${urlPath} cache-control 每次回源`);
  ok(/^W\/"\d+-[0-9a-f]+"$|^W\/"\d+-\d+"$/.test(String(res.headers['etag'] ?? '')), `${urlPath} 有弱 ETag`);
  ok(res.body.equals(disk), `${urlPath} 字节与磁盘一致`);
  eq(Number(res.headers['content-length']), disk.length, `${urlPath} content-length = 磁盘字节数`);
  const { width, height } = pngSize(res.body);
  eq(width, size, `${urlPath} 真实宽度 ${size}`);
  eq(height, size, `${urlPath} 真实高度 ${size}`);

  const withV = await request('GET', `${urlPath}?v=${PKG.version}`);
  eq(withV.status, 200, `${urlPath}?v= 仍命中`);
  ok(withV.body.equals(disk), `${urlPath}?v= 字节与磁盘一致`);

  const head = await request('HEAD', urlPath);
  eq(head.status, 200, `HEAD ${urlPath} 200`);
  eq(head.body.length, 0, `HEAD ${urlPath} 无 body`);
  eq(Number(head.headers['content-length']), disk.length, `HEAD ${urlPath} 仍给 content-length`);

  const again = await request('GET', urlPath, { headers: { 'if-none-match': String(res.headers['etag'] ?? '') } });
  eq(again.status, 304, `${urlPath} If-None-Match → 304`);
  eq(again.body.length, 0, `${urlPath} 304 不重复传 body`);
}

const svgDisk = diskFile('icon.svg');
const svgRes = await request('GET', '/m/icon.svg');
eq(svgRes.status, 200, '/m/icon.svg 200');
eq(String(svgRes.headers['content-type'] ?? ''), 'image/svg+xml', '/m/icon.svg MIME');
ok(svgRes.body.equals(svgDisk), '/m/icon.svg 字节与磁盘一致');
eq((await request('GET', `/m/icon.svg?v=${PKG.version}`)).status, 200, '/m/icon.svg?v= 仍命中');

const icoDisk = diskFile('favicon.ico');
const icoRes = await request('GET', '/m/favicon.ico');
eq(icoRes.status, 200, '/m/favicon.ico 200');
eq(String(icoRes.headers['content-type'] ?? ''), 'image/x-icon', '/m/favicon.ico MIME');
ok(icoRes.body.equals(icoDisk), '/m/favicon.ico 字节与磁盘一致');

// ── 3. 缺失图标：404 + 结构化 code，带 query 也 404 ─────────────────────
const missing = await request('GET', '/m/icons/not-a-real-icon.png');
eq(missing.status, 404, '缺失图标 404');
eq(jsonOf(missing)?.code, 'MOBILE_DOWNLOAD_NOT_FOUND', '缺失图标回结构化 code');
eq((await request('GET', '/m/icons/not-a-real-icon.png?v=1.32.0')).status, 404, '缺失图标带 query 仍 404');
eq((await request('GET', '/m/icons/')).status, 403, '目录不列举（403）');

// ── 4. manifest：响应里注入版本，尺寸与文件一致 ──────────────────────────
const manifestRes = await request('GET', '/m/manifest.webmanifest');
eq(manifestRes.status, 200, 'GET /m/manifest.webmanifest 200');
eq(String(manifestRes.headers['content-type'] ?? ''), 'application/manifest+json; charset=utf-8', 'manifest MIME');
eq(manifestRes.headers['cache-control'], 'private, no-cache', 'manifest cache-control no-cache');
ok(/^W\/"[0-9a-f]{40}"$/.test(String(manifestRes.headers['etag'] ?? '')), 'manifest 内容哈希 ETag');
const servedText = manifestRes.body.toString('utf8');
ok(!servedText.includes(ASSET_VERSION_PLACEHOLDER), '响应里没有残留占位符');
const served = jsonOf(manifestRes);
ok(Boolean(served) && Array.isArray(served.icons), '响应的 manifest 是合法 JSON');
ok(served.icons.every((item) => /^\/m\/.+\?v=.+$/.test(item.src)), 'manifest 每个图标 src 都带 ?v=');
ok(served.icons.every((item) => item.src.endsWith(`?v=${PKG.version}`)), `manifest 版本 = package.json（${PKG.version}）`);
ok(!/\/m\/[^"?]+\?v=0\.0\.0/.test(servedText), '响应里的版本不是回退值 0.0.0');
const bySrc = (p) => served.icons.find((item) => stripQuery(item.src) === p);
eq(bySrc('/m/icons/icon-192.png')?.sizes, '192x192', 'manifest icon-192 尺寸声明 192');
eq(bySrc('/m/icons/icon-512.png')?.sizes, '512x512', 'manifest icon-512 尺寸声明 512');
eq(bySrc('/m/icons/icon-maskable-192.png')?.purpose, 'maskable', 'manifest maskable-192 purpose');
eq(bySrc('/m/icons/icon-maskable-512.png')?.purpose, 'maskable', 'manifest maskable-512 purpose');
eq(bySrc('/m/icon.svg')?.type, 'image/svg+xml', 'manifest SVG type');
for (const item of served.icons) {
  const file = path.join(MOBILE, stripQuery(item.src).slice('/m/'.length));
  ok(fs.existsSync(file), `manifest 引用的文件真实存在：${stripQuery(item.src)}`);
  const hit = await request('GET', item.src);
  eq(hit.status, 200, `manifest 引用的图标可取：${item.src}`);
  if (item.type === 'image/png') {
    const { width, height } = pngSize(hit.body);
    eq(`${width}x${height}`, item.sizes, `manifest 声明的 ${item.sizes} = 文件真实 ${width}x${height}`);
    ok(hit.body.equals(fs.readFileSync(file)), `manifest 图标字节与磁盘一致：${stripQuery(item.src)}`);
  }
}

// ── 5. index：serve 时换成同一版本；manifest 链接也带版本 ─────────────────
const indexRes = await request('GET', '/m/');
eq(indexRes.status, 200, 'GET /m/ 200');
const html = indexRes.body.toString('utf8');
ok(!html.includes(ASSET_VERSION_PLACEHOLDER), 'index 响应里没有残留占位符');
ok(html.includes(`<link rel="manifest" href="/m/manifest.webmanifest?v=${PKG.version}">`), 'index：manifest 链接带版本');
ok(html.includes(`<link rel="icon" href="/m/icons/favicon-32.png?v=${PKG.version}" sizes="32x32" type="image/png">`), 'index：favicon-32 带版本');
ok(html.includes(`<link rel="icon" href="/m/icons/favicon-16.png?v=${PKG.version}" sizes="16x16" type="image/png">`), 'index：favicon-16 带版本');
ok(html.includes(`<link rel="icon" href="/m/icon.svg?v=${PKG.version}" type="image/svg+xml">`), 'index：SVG favicon 带版本');
ok(html.includes(`<link rel="apple-touch-icon" href="/m/icons/apple-touch-icon.png?v=${PKG.version}" sizes="180x180">`), 'index：apple-touch-icon 带版本');
ok(!html.includes('href="/m/icons/favicon-32.png"'), 'index：不再有无版本号的 favicon 引用');

// ── 6. 清单本身也接受 query，且同一 ETag ────────────────────────────────
const manifestV = await request('GET', `/m/manifest.webmanifest?v=${PKG.version}`);
eq(manifestV.status, 200, 'manifest 带 query 仍 200');
eq(manifestV.body.toString('utf8'), servedText, 'manifest 带 query 内容一致');
const manifest304 = await request('GET', '/m/manifest.webmanifest', { headers: { 'if-none-match': String(manifestRes.headers['etag'] ?? '') } });
eq(manifest304.status, 304, 'manifest If-None-Match → 304');

await gateway.stop();
try { fs.rmSync(BASE, { recursive: true, force: true }); } catch {}
console.log(`\n✅ test-mobile-icon-update 通过（${passed} 条）`);
