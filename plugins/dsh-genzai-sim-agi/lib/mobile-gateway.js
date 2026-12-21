/**
 * @file lib/mobile-gateway.js
 * @role P56-R4 手机网关唯一 HTTP 入口：默认不监听；静态/PWA 占位、配对、握手、SSE、信封、
 *       上传/下载、健康检查、限流/私网/Origin/体量/安全头。
 *       P59-R3：新增 `GET /m/avatar/<characterId>`（角色头像，只读、无需配对，与 P57 的
 *       `/m/avatar.png` 同一个「只是图」口径：不含昵称/签名/路径）。
 *       P77-FIX2：`/m/avatar.png` 在 `assets/deepseek娘.png` 缺失/读失败时退回随包的星汐鲸头像
 *       （`mobile/icons/icon-192.png`），保证公开仓库/发行 zip 不含 `assets/` 时手机端仍有头像。
 * @exports createMobileGateway, MOBILE_CSP, MOBILE_CSP_NONCE, CSP_NONCE_PLACEHOLDER, cspForNonce,
 *          MOBILE_MIME, SHARED_FILES, sendLegacyAvatar, AVATAR_FALLBACK_REL
 * @depends node:http/fs/path, ./mobile-service.js, ./mobile-config.js, ./paths.js,
 *          ../../../src/mobile/{policy,frames,protocol}.js, ../../../src/exposure-check.js
 * @note 默认关闭：createMobileGateway 只建对象；只有显式 start() 才 listen。R8 才在
 *       lib/index.js 里按配置装配。本文件不 import 到浏览器。
 * @ai 改这里前：① 任何 /m/* 先过私网/方法/Origin/体量；② 静态只出 mobile/ 与三个同构
 *     文件，绝不出 store/policy/rooms/frames/keys；③ 响应不加 CORS、CSP 不变；
 *     ④ 错误只回 code/error/hint，日志不打印 query（含 token）/正文/密钥；
 *     ⑤ `/m/avatar/<id>` 只认已知角色（资料仓自己按名册/角色目录校验），id 必须是
 *       `[A-Za-z0-9_-]{1,80}`，不列举目录、不拼路径、越界一律 404。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';

import { createMobileService } from './mobile-service.js';
import { readMobileConfig } from './mobile-config.js';
import { PLUGIN_ROOT, QQBOT_ROOT } from './paths.js';
import {
  BODY_LIMIT, checkContentType, checkMethod, checkOrigin, checkPrivatePeer, createRateLimiter, gatewayModeOf,
  isPrivatePeer, isTailnetPeer,
} from '../../../src/mobile/policy.js';
import { errorOf } from '../../../src/mobile/protocol.js';
import { SSE_HEADERS } from '../../../src/mobile/frames.js';
import { lanAddresses } from '../../../src/exposure-check.js';

export const MOBILE_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
/**
 * P56-R9：index.html 的 import map 必须内联（浏览器不支持外部 import map），
 * 所以 `/m/` 每请求生成 nonce，把 HTML 里的占位符替换成随机值，并给该响应单独下发
 * `script-src 'self' 'nonce-…'`。外部 app.js/shared 模块仍走 'self'；其余指令不变。
 * 不要退回 `unsafe-inline`。
 */
export const MOBILE_CSP_NONCE = "default-src 'self'; script-src 'self' 'nonce-__CSP_NONCE__'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
export const CSP_NONCE_PLACEHOLDER = '__CSP_NONCE__';
/**
 * P77-FIX2：图标/清单引用的缓存击穿版本参数占位符。
 * manifest 与 index.html 里写 `?v=__ASSET_VERSION__`，由网关在响应时换成 package.json 的版本；
 * **不在文件里写死版本数字**（版本 bump 后重启宿主即生效）。
 */
export const ASSET_VERSION_PLACEHOLDER = '__ASSET_VERSION__';

/** 生成带 nonce 的 CSP；nonce 只允许 base64url 字符，避免头注入。 */
export function cspForNonce(nonce) {
  const value = String(nonce ?? '');
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw new RangeError('CSP nonce 非法');
  return MOBILE_CSP_NONCE.split(CSP_NONCE_PLACEHOLDER).join(value);
}
export const MOBILE_MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
});
export const SHARED_FILES = Object.freeze(['crypto.js', 'protocol.js', 'pairing.js', 'cache-crypto.js']);
const MOBILE_DIR = path.join(PLUGIN_ROOT, 'mobile');
const SHARED_DIR = path.join(QQBOT_ROOT, 'src', 'mobile');
const MAX_JSON_BYTES = BODY_LIMIT.json;
// P57-R12：密文体量 = 明文硬顶 24MB + 64KB 余量；20MB 图片在一般 Wi-Fi 上要几秒，
// 上传给 60 秒预算（JSON 仍是 10 秒）。
export const MAX_UPLOAD_BYTES = BODY_LIMIT.upload;

/**
 * 手机端静态资源版本号（唯一来源：程序根 package.json 的 version）。
 * 只用于 `?v=` 缓存击穿；不是发布版本真源（那份仍是 docs/PROJECT-STATE.md）。
 */
function readMobileAssetVersion() {
  for (const file of [path.join(QQBOT_ROOT, 'package.json'), path.join(PLUGIN_ROOT, 'package.json')]) {
    try {
      const version = String(JSON.parse(fs.readFileSync(file, 'utf8'))?.version ?? '').trim();
      if (/^\d{1,3}\.\d{1,3}\.\d{1,3}(?:[-+][0-9A-Za-z.-]{1,32})?$/.test(version)) return version;
    } catch {}
  }
  return '0.0.0';
}
export const MOBILE_ASSET_VERSION = readMobileAssetVersion();
export const UPLOAD_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
// P57-R8：壳的自更新包只从 <数据根>/mobile/app/ 出；只认 genzai-<版本>.apk，
// 大小上限 200MB（正常包 ~2–5MB），版本清单 64KB 上限。无配对也能取（更新要在锁屏/未登录时也能用），
// 所以这两条只读端点单独限流，且不返回任何路径。
const APP_VERSION_FILE = 'version.json';
const APP_FILE_RE = /^genzai-[0-9A-Za-z][0-9A-Za-z._-]*\.apk$/;
const MAX_APP_BYTES = 200 * 1024 * 1024;
const MAX_APP_VERSION_BYTES = 64 * 1024;
const APP_PACKAGE_MIME = 'application/vnd.android.package-archive';
// P57-R10：她的头像只服务仓库里的这一个只读资源（未配对可看，不开放目录）。
const AVATAR_DIR = path.join(QQBOT_ROOT, 'assets');
const AVATAR_FILE = 'deepseek娘.png';
/**
 * P77-FIX2：发行 zip 与公开仓库都不带 `assets/`，干净安装里 `assets/deepseek娘.png` 不存在。
 * `/m/avatar.png` 读不到原图时退回随包的星汐鲸头像（`mobile/icons/icon-192.png`，Apache-2.0 原创 LOGO，
 * 一定随插件/发行包），不让手机端拿到 404/500 或裂图。原图仍本机保留、不删不改。
 */
export const AVATAR_FALLBACK_REL = 'mobile/icons/icon-192.png';
const AVATAR_FALLBACK = path.join(PLUGIN_ROOT, 'mobile', 'icons', 'icon-192.png');
const AVATAR_FALLBACK_CACHE = 'private, max-age=300';
export const AVATAR_SOURCE_HEADER = 'x-genzai-avatar-source';

function fail(code, error, hint, extra = {}) {
  return { ...errorOf(code, { error, hint }), ...extra };
}

function ownError(code, status, error, hint) {
  return { ok: false, code, status, error, hint };
}

function safeText(value, max = 160) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function isInside(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  const rel = path.relative(base, full);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * P77-FIX2：同步读一张只读小图（头像 ≤0.5MB），把「不存在 / 读失败 / 符号链接越界 / 空文件」
 * 统一变成 null，绝不把异常抛给 HTTP 层。头像这一条故意不用流式 sendFile：
 * 流在响应头发出后再报 EACCES/ENOENT 就只能毁连接，退不回兜底图。
 * @returns {{bytes:Buffer, size:number, mtimeMs:number}|null}
 */
function readImageFile(root, file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const real = fs.realpathSync(file);
    if (!isInside(root, real)) return null;
    const bytes = fs.readFileSync(real);
    if (!bytes.length) return null;
    return { bytes, size: bytes.length, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/** 发送一张内存里的 PNG（200/HEAD/304；cache-control 由调用方定）。 */
function sendImageBuffer(req, res, image, cacheControl, extra = {}) {
  const etag = `W/"${image.size}-${Math.floor(image.mtimeMs)}"`;
  res.setHeader('cache-control', cacheControl);
  res.setHeader('etag', etag);
  for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304;
    return res.end();
  }
  res.statusCode = 200;
  res.setHeader('content-type', MOBILE_MIME['.png']);
  res.setHeader('content-length', image.size);
  if (req.method === 'HEAD') return res.end();
  return res.end(image.bytes);
}

/**
 * P57-R10 + P77-FIX2：`/m/avatar.png`。
 * 首选 `assets/deepseek娘.png`（本机开发仓库有，公开仓库/发行 zip 没有）；
 * 缺失或读失败时退回随包的星汐鲸头像（`mobile/icons/icon-192.png`）→ **200 + image/png**，
 * 并带 `cache-control: private, max-age=300` 与 `x-genzai-avatar-source: bundled`；
 * 两级都读不到才回结构化 404（`MOBILE_AVATAR_NOT_FOUND`），不会 500、不会裸错误。
 * `paths` 只给测试注入（默认就是上两条真实路径）。
 */
export function sendLegacyAvatar(req, res, paths = {}) {
  const assetFile = String(paths.assetFile ?? path.join(AVATAR_DIR, AVATAR_FILE));
  const fallbackFile = String(paths.fallbackFile ?? AVATAR_FALLBACK);
  const primary = readImageFile(path.dirname(assetFile), assetFile);
  if (primary) return sendImageBuffer(req, res, primary, 'private, no-cache');
  const fallback = readImageFile(path.dirname(fallbackFile), fallbackFile);
  if (fallback) {
    return sendImageBuffer(req, res, fallback, AVATAR_FALLBACK_CACHE, { [AVATAR_SOURCE_HEADER]: 'bundled' });
  }
  return sendError(res, ownError('MOBILE_AVATAR_NOT_FOUND', 404, '头像暂时没有', '检查安装包是否完整，或重启插件后再试'));
}

function commonHeaders() {
  return {
    'content-security-policy': MOBILE_CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };
}

function sendJson(res, status, body, extra = {}) {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(body ?? {});
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(text));
  for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
  res.end(text);
}

function sendError(res, error) {
  if (!error || typeof error !== 'object') error = fail('MOBILE_INTERNAL', '服务端出错了', '重试一次');
  const status = Number(error.status) || 500;
  const body = {
    ok: false,
    code: String(error.code ?? 'MOBILE_INTERNAL'),
    error: String(error.error ?? '服务端出错了'),
    hint: String(error.hint ?? ''),
  };
  if (error.retryAfterMs !== undefined) body.retryAfterMs = Number(error.retryAfterMs) || 0;
  if (error.notice && typeof error.notice === 'object') body.notice = error.notice;
  sendJson(res, status, body);
}

/** 弱 ETag：`W/"<size>-<mtimeMs>"`；index.html 的 nonce 页面仍 no-store，不走这里。 */
function fileEtag(stat) {
  return `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
}

/** If-None-Match 弱比较：剥掉 W/ 后逐项比 opaque-tag。命中返回 true。 */
function etagMatches(header, etag) {
  const target = String(etag).replace(/^W\//, '');
  return String(header ?? '').split(',').map((item) => item.trim().replace(/^W\//, '')).includes(target);
}

/**
 * BE-51（P69-S2）：把上游读流接到响应，并在客户端中断/响应出错时销毁上游（含 gzip 管道）。
 * 不做这一步时，弱网/客户端中途退出会把 fs 读流（和 gzip 流）一直挂着。
 * 正常结束也会触发 close；销毁已结束的流是幂等的。
 */
export function pipeStreamWithCleanup(source, target, transform = null) {
  const cleanup = () => {
    try { transform?.destroy?.(); } catch {}
    try { source.destroy?.(); } catch {}
  };
  target.once('close', cleanup);
  target.once('error', cleanup);
  source.once('error', () => {
    cleanup();
    try { target.destroy?.(); } catch {}
  });
  if (transform) {
    transform.once('error', () => {
      cleanup();
      try { target.destroy?.(); } catch {}
    });
    source.pipe(transform).pipe(target);
  } else {
    source.pipe(target);
  }
  return cleanup;
}

function sendFile(req, res, root, relative) {
  let decoded;
  try { decoded = decodeURIComponent(String(relative ?? '')); } catch { return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', '')); }
  if (!decoded || decoded.includes('\u0000') || decoded.includes('\\')) {
    return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', ''));
  }
  const parts = decoded.split('/').filter(Boolean);
  if (!parts.length) return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', ''));
  for (const part of parts) {
    if (part === '.' || part === '..' || part.startsWith('.')) {
      return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', ''));
    }
  }
  const file = path.resolve(root, ...parts);
  if (!isInside(root, file)) return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', ''));
  let stat;
  try { stat = fs.lstatSync(file); } catch { return sendError(res, fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', '')); }
  if (!stat.isFile() || stat.isSymbolicLink()) return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', ''));
  let real;
  try { real = fs.realpathSync(file); } catch { return sendError(res, fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', '')); }
  if (!isInside(root, real)) return sendError(res, fail('MOBILE_PATH_DENIED', '路径不允许', ''));
  const type = MOBILE_MIME[path.extname(real).toLowerCase()];
  if (!type) return sendError(res, fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', ''));
  // 静态资源（/m/** 的 js/css/vendor 与 shared）：允许浏览器存，但每次使用前必须回源确认。
  // 以前这里什么都不发，浏览器按启发式缓存，改完刷新不保证拿到新脚本；no-cache + 弱 ETag
  // 让「刷新即新」成立，而 304 又不重复传 body（模块子路径同样覆盖）。
  // P65-R18-fix：Tailscale 中继（约 90ms RTT、带宽低）下首屏要拉 30+ 个模块，文本资源 gzip 后约 1/4；
  // vendor（noble 加密库）不随业务改动，允许缓存 1 小时减少重复回源；其它仍 no-cache。
  const isVendor = String(relative ?? '').startsWith('vendor/');
  const etag = fileEtag(stat);
  const headers = {
    etag,
    'cache-control': isVendor ? 'private, max-age=3600' : 'private, no-cache',
    'x-content-type-options': 'nosniff',
    vary: 'accept-encoding',
  };
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    return res.end();
  }
  const compressible = /^(?:text\/|application\/(?:javascript|json|manifest\+json|xml)|image\/svg)/i.test(type);
  const useGzip = compressible && stat.size > 1024 && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''));
  res.statusCode = 200;
  res.setHeader('content-type', type);
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  if (useGzip) res.setHeader('content-encoding', 'gzip');
  else res.setHeader('content-length', stat.size);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(real);
  if (useGzip) {
    const gz = zlib.createGzip({ level: 6 });
    pipeStreamWithCleanup(stream, res, gz);
    return;
  }
  pipeStreamWithCleanup(stream, res);
}

/**
 * P59-R3：角色头像 `/m/avatar/<characterId>`。
 * 只读、无需配对（和 `/m/avatar.png` 一样只是图：不含昵称/签名/路径/设备信息）。
 * id 只允许 `[A-Za-z0-9_-]{1,80}`；是否真有这个角色、文件是否在角色目录里，全部由资料仓判定。
 */
function sendAvatar(req, res, profiles, id) {
  if (!profiles || typeof profiles.readAvatar !== 'function') {
    return sendError(res, ownError('MOBILE_AVATAR_NOT_FOUND', 404, '这个角色还没有头像', '在电脑端「角色卡 → 对外资料」上传一张'));
  }
  let found;
  try { found = profiles.readAvatar(id); } catch { found = null; }
  if (!found || found.ok !== true) {
    return sendError(res, ownError('MOBILE_AVATAR_NOT_FOUND', 404, '这个角色还没有头像', '在电脑端「角色卡 → 对外资料」上传一张'));
  }
  const etag = `"${String(found.sha256)}"`;
  const headers = {
    etag,
    'cache-control': 'private, max-age=300',
    'x-content-type-options': 'nosniff',
  };
  const inm = String(req.headers['if-none-match'] ?? '').replace(/^W\//, '').trim();
  if (inm && (inm === etag || inm.split(',').map((item) => item.trim()).includes(etag))) {
    res.statusCode = 304;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    return res.end();
  }
  res.statusCode = 200;
  res.setHeader('content-type', String(found.mime || 'application/octet-stream'));
  res.setHeader('content-length', String(found.size));
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(found.file);
  stream.on('error', () => { try { res.destroy(); } catch {} });
  return stream.pipe(res);
}

/**
 * P65-R18-fix7：群头像 `/m/group-avatar/<roomId>`。
 * 和角色头像同一个口径：只读、无需配对、只回图片；是否存在由群服务判定，不拼路径。
 */
function sendGroupAvatar(req, res, groupAvatars, id) {
  if (!groupAvatars || typeof groupAvatars.readAvatar !== 'function') {
    return sendError(res, ownError('MOBILE_GROUP_AVATAR_NOT_FOUND', 404, '这个群还没有头像', '在群设置里换一张'));
  }
  let found;
  try { found = groupAvatars.readAvatar(id); } catch { found = null; }
  if (!found || found.ok !== true) {
    return sendError(res, ownError('MOBILE_GROUP_AVATAR_NOT_FOUND', 404, '这个群还没有头像', '在群设置里换一张'));
  }
  const etag = `"${String(found.sha256)}"`;
  const headers = {
    etag,
    'cache-control': 'private, max-age=300',
    'x-content-type-options': 'nosniff',
  };
  const inm = String(req.headers['if-none-match'] ?? '').replace(/^W\//, '').trim();
  if (inm && (inm === etag || inm.split(',').map((item) => item.trim()).includes(etag))) {
    res.statusCode = 304;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    return res.end();
  }
  res.statusCode = 200;
  res.setHeader('content-type', String(found.mime || 'application/octet-stream'));
  res.setHeader('content-length', String(found.size));
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(found.file);
  stream.on('error', () => { try { res.destroy(); } catch {} });
  return stream.pipe(res);
}

/**
 * `/m` 与 `/m/index.html`：每请求 nonce + 内联 import map。
 * 只在这一条响应上把 CSP 换成带 nonce 的版本；静态 JS/CSS/图片仍用 MOBILE_CSP。
 */
function sendIndex(req, res) {
  let html;
  try {
    html = fs.readFileSync(path.join(MOBILE_DIR, 'index.html'), 'utf8');
  } catch {
    return sendError(res, fail('MOBILE_DOWNLOAD_NOT_FOUND', '页面不在了', '重启插件后再试'));
  }
  if (!html.includes(CSP_NONCE_PLACEHOLDER)) {
    return sendError(res, fail('MOBILE_INTERNAL', '页面模板不完整', '重启插件后再试'));
  }
  const nonce = crypto.randomBytes(16).toString('base64url');
  const body = html.split(CSP_NONCE_PLACEHOLDER).join(nonce)
    .split(ASSET_VERSION_PLACEHOLDER).join(MOBILE_ASSET_VERSION);
  res.statusCode = 200;
  res.setHeader('content-type', MOBILE_MIME['.html']);
  res.setHeader('content-length', Buffer.byteLength(body));
  res.setHeader('content-security-policy', cspForNonce(nonce));
  res.setHeader('cache-control', 'no-store');
  if (req.method === 'HEAD') return res.end();
  return res.end(body);
}

/**
 * P77-FIX2：`/m/manifest.webmanifest` 响应时把 `?v=__ASSET_VERSION__` 换成真实版本。
 * 为什么不用 sendFile 直出：文件里写死版本会过期；只在服务端替换才能「版本 bump → 图标 URL 变」。
 * 仍是 no-cache + 弱 ETag（内容哈希），304 不重复传 body；带 query 的请求同样命中这一条。
 */
function sendManifest(req, res) {
  let text;
  try {
    text = fs.readFileSync(path.join(MOBILE_DIR, 'manifest.webmanifest'), 'utf8');
  } catch {
    return sendError(res, fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', ''));
  }
  const body = Buffer.from(text.split(ASSET_VERSION_PLACEHOLDER).join(MOBILE_ASSET_VERSION), 'utf8');
  try { JSON.parse(body.toString('utf8')); }
  catch { return sendError(res, fail('MOBILE_INTERNAL', '页面清单不完整', '重启插件后再试')); }
  const etag = `W/"${crypto.createHash('sha1').update(body).digest('hex')}"`;
  const headers = {
    etag,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
  };
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304;
    for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
    return res.end();
  }
  res.statusCode = 200;
  res.setHeader('content-type', MOBILE_MIME['.webmanifest']);
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  res.setHeader('content-length', body.length);
  if (req.method === 'HEAD') return res.end();
  return res.end(body);
}

/**
 * 读请求体（带上限与超时）。导出给测试：超时/超限都要回结构化错误，不能挂住连接。
 * @param {import('node:http').IncomingMessage} req
 * @param {{maxBytes?:number, timeoutMs?:number}} [options]
 * @returns {Promise<Buffer>}
 */
export function readBody(req, { maxBytes, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const limit = Number(maxBytes) || MAX_JSON_BYTES;
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      reject(fail('MOBILE_BODY_TOO_LARGE', '内容太大', '压缩一下或换张小图'));
      try { req.resume(); } catch {}
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        finish(reject, fail('MOBILE_BODY_TOO_LARGE', '内容太大', '压缩一下或换张小图'));
        try { req.pause(); } catch {}
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(resolve, Buffer.concat(chunks));
    const onError = () => finish(reject, fail('MOBILE_INTERNAL', '读取请求失败', '重试一次'));
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.setTimeout(timeoutMs, () => {
      finish(reject, fail('MOBILE_INTERNAL', '请求超时', '重试一次'));
      try { req.destroy(); } catch {}
    });
  });
}

/**
 * @param {{config?:object, store:object, log?:Function, now?:Function, random?:Function,
 *   onAction?:Function, works?:object, petAssets?:object, profiles?:object, peerOf?:Function, port?:number, host?:string,
 *   requestTimeoutMs?:number, sweepMs?:number, force?:boolean}} options
 *   `force:true` 只给测试/显式装配用；正常路径必须 config.enabled === true 才能 start。
 *   `profiles`（P59-R3）是 lib/character-profile-store.js 的实例，只用来读 `/m/avatar/<id>`。
 */
export function createMobileGateway(options = {}) {
  if (!options.store || typeof options.store.readDevices !== 'function') {
    throw new TypeError('createMobileGateway 需要 R3 的 store');
  }
  const normalized = readMobileConfig(options.config ?? {});
  const config = normalized.config;
  const force = options.force === true;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const random = typeof options.random === 'function' ? options.random : undefined;
  // P59-R3：角色头像仓（可选；没接时 /m/avatar/<id> 一律 404，页面回退首字色块）。
  const profiles = options.profiles ?? null;
  // P65-R18-fix7：群头像解析（lib/mobile-groups.js#readAvatar；只读、不含目录）。
  const groupAvatars = options.groupAvatars ?? null;
  const peerOf = typeof options.peerOf === 'function' ? options.peerOf : ((req) => req.socket?.remoteAddress ?? '');
  const requestTimeoutMs = Math.max(1_000, Number(options.requestTimeoutMs) || REQUEST_TIMEOUT_MS);
  const sweepMs = Math.max(250, Number(options.sweepMs) || 1_000);
  const host = String(options.host ?? config.bindHost ?? '0.0.0.0');
  const fixedPort = options.port === undefined ? null : Number(options.port);

  const service = createMobileService({
    config, store: options.store, log, now, random, onAction: options.onAction,
    works: options.works,
    // P71-S10：手机桌宠素材包读取器（`/m/api/download` 的 `{petAsset:id}` 分支用；没接就是 PET_ASSETS_MISSING）。
    petAssets: options.petAssets,
  });

  const pairMin = createRateLimiter({ max: 5, windowMs: 60_000, now });
  const pairHour = createRateLimiter({ max: 20, windowMs: 3_600_000, now });
  // P56-R11：状态轮询按**对端**限流，不能按客户端可控的 pendingToken 分桶（否则换 token 即绕过）。
  // 手机端每 1.5s 轮询一次 ≈ 40/分钟，留到 60。
  const pairStatusLimit = createRateLimiter({ max: 60, windowMs: 60_000, now });
  const helloLimit = createRateLimiter({ max: 30, windowMs: 60_000, now });
  const finishLimit = createRateLimiter({ max: 30, windowMs: 60_000, now });
  const envelopeLimit = createRateLimiter({ max: Math.max(1, Number(config.messagePerMin) || 30), windowMs: 60_000, now });
  const writeLimit = createRateLimiter({ max: 10, windowMs: 60_000, now });
  // P56-R11：未知/过期会话的请求没有 deviceId 可分桶，按对端兜底限流，避免无认证垃圾请求
  // 无限打满 CPU（不改认证逻辑，只加一层 DoS 上限）。
  const anonLimit = createRateLimiter({ max: 60, windowMs: 60_000, now });
  // P57-R8：APK 版本/下载是匿名只读端点（更新要在未配对/锁屏时也能用），
  // 单独按对端限流：版本 120/分钟（启动时静默查一次 + 设置页点），下载 20/分钟。
  const appVersionLimit = createRateLimiter({ max: 120, windowMs: 60_000, now });
  const appDownloadLimit = createRateLimiter({ max: 20, windowMs: 60_000, now });

  // 壳的更新包目录：<数据根>/mobile/app/（数据根来自 store.paths，不信任请求参数）。
  const storeRoot = String(options.store?.paths?.root ?? '');
  const mobileRoot = String(options.store?.paths?.mobile ?? (storeRoot ? path.join(storeRoot, 'mobile') : ''));

  let server = null;
  let running = false;
  let actualPort = 0;
  let lastError = '';
  let sweepTimer = null;
  const sockets = new Set();

  function setLastError(error) {
    lastError = safeText(typeof error === 'string' ? error : (error?.error ?? error?.message ?? ''), 160);
  }

  function lanUrls(port) {
    try {
      return lanAddresses()
        .map((item) => String(item?.address ?? ''))
        .filter((address) => address && isPrivatePeer(address))
        .map((address) => `http://${address.includes(':') ? `[${address}]` : address}:${port}/m/`)
        .slice(0, 6);
    } catch {
      return [];
    }
  }

  /** P57-R4：本机 Tailscale 网卡的可用地址（只展示；是否放行看 checkPrivatePeer）。 */
  function tailnetUrls(port) {
    try {
      return lanAddresses()
        .map((item) => String(item?.address ?? ''))
        .filter((address) => address && isTailnetPeer(address))
        .map((address) => `http://${address.includes(':') ? `[${address}]` : address}:${port}/m/`)
        .slice(0, 6);
    } catch {
      return [];
    }
  }

  function methodNotAllowed(res) {
    return sendError(res, fail('MOBILE_METHOD', '方法不支持', ''));
  }

  function notFound(res) {
    return sendError(res, ownError('MOBILE_ACTION_UNKNOWN', 404, '页面不存在', ''));
  }

  function originAndType(req, kind) {
    const origin = checkOrigin({
      origin: req.headers.origin,
      host: req.headers.host ?? '',
      scheme: 'http',
    });
    if (!origin.ok) return origin;
    const type = checkContentType({ contentType: req.headers['content-type'], kind });
    if (!type.ok) return type;
    return { ok: true };
  }

  async function readJson(req) {
    const type = checkContentType({ contentType: req.headers['content-type'], kind: 'json' });
    if (!type.ok) return { ok: false, error: type };
    let buffer;
    try { buffer = await readBody(req, { maxBytes: MAX_JSON_BYTES, timeoutMs: requestTimeoutMs }); }
    catch (error) { return { ok: false, error }; }
    try { return { ok: true, value: JSON.parse(buffer.toString('utf8')) }; }
    catch { return { ok: false, error: fail('MOBILE_ENVELOPE_MALFORMED', '消息格式不对', '重连一次') }; }
  }

  function sessionError(res, sid, fallbackCode = 'MOBILE_SID_UNKNOWN') {
    const notice = service.noticeForSid(sid);
    if (notice) return sendError(res, { ...fail('MOBILE_DEVICE_REVOKED', '这台设备已被移出', '在电脑上重新配对'), notice });
    return sendError(res, fail(fallbackCode, '会话不存在', '重新连接'));
  }

  /** 未知/过期会话按对端限流；返回 true 表示已经回过 429。 */
  function anonymousLimited(res, peer) {
    const limited = anonLimit.hit(peer);
    if (!limited.ok) {
      sendError(res, limited);
      return true;
    }
    return false;
  }

  async function handlePair(req, res, peer) {
    const gate = originAndType(req, 'json');
    if (!gate.ok) return sendError(res, gate);
    const minute = pairMin.hit(peer);
    if (!minute.ok) return sendError(res, minute);
    const hour = pairHour.hit(peer);
    if (!hour.ok) return sendError(res, hour);
    const body = await readJson(req);
    if (!body.ok) return sendError(res, body.error);
    const result = service.pairRequest(body.value);
    if (!result.ok) return sendError(res, result);
    return sendJson(res, 200, result.reply);
  }

  async function handlePairStatus(req, res, peer) {
    const gate = originAndType(req, 'json');
    if (!gate.ok) return sendError(res, gate);
    const body = await readJson(req);
    if (!body.ok) return sendError(res, body.error);
    const limited = pairStatusLimit.hit(peer);
    if (!limited.ok) return sendError(res, limited);
    const result = service.pairStatus(body.value);
    if (!result.ok) return sendError(res, result);
    return sendJson(res, 200, result.reply);
  }

  async function handleHello(req, res, peer) {
    const gate = originAndType(req, 'json');
    if (!gate.ok) return sendError(res, gate);
    const limited = helloLimit.hit(peer);
    if (!limited.ok) return sendError(res, limited);
    const body = await readJson(req);
    if (!body.ok) return sendError(res, body.error);
    const result = service.handleHello(body.value);
    if (!result.ok) return sendError(res, result);
    return sendJson(res, 200, result.reply);
  }

  async function handleFinish(req, res, peer) {
    const gate = originAndType(req, 'json');
    if (!gate.ok) return sendError(res, gate);
    const limited = finishLimit.hit(peer);
    if (!limited.ok) return sendError(res, limited);
    const body = await readJson(req);
    if (!body.ok) return sendError(res, body.error);
    const result = service.handleFinish(body.value);
    if (!result.ok) return sendError(res, result);
    return sendJson(res, 200, result.reply);
  }

  async function handleEnvelope(req, res, peer) {
    const gate = originAndType(req, 'json');
    if (!gate.ok) return sendError(res, gate);
    const body = await readJson(req);
    if (!body.ok) return sendError(res, body.error);
    const envelope = body.value;
    const sid = String(envelope?.sid ?? '');
    const found = service.getSession(sid);
    if (!found.ok) {
      if (anonymousLimited(res, peer)) return;
      return sessionError(res, sid);
    }
    const session = found.session;
    const limited = envelopeLimit.hit(session.deviceId);
    if (!limited.ok) return sendError(res, limited);
    const received = service.receive(session, envelope);
    if (!received.ok) return sendError(res, received);
    const payload = received.payload;
    if (String(payload?.action ?? '') === 'download') {
      return sendError(res, fail('MOBILE_ACTION_UNKNOWN', '下载走 /m/api/download', ''));
    }
    const handled = await service.handleAction(session, payload);
    let reply;
    try {
      reply = handled.ok
        ? await service.sealReply(session, handled.payload)
        : await service.actionErrorEnvelope(session, handled);
    } catch {
      return sessionError(res, session.sid);
    }
    return sendJson(res, 200, reply);
  }

  async function handleDownload(req, res, peer) {
    const gate = originAndType(req, 'json');
    if (!gate.ok) return sendError(res, gate);
    const body = await readJson(req);
    if (!body.ok) return sendError(res, body.error);
    const envelope = body.value;
    const sid = String(envelope?.sid ?? '');
    const found = service.getSession(sid);
    if (!found.ok) {
      if (anonymousLimited(res, peer)) return;
      return sessionError(res, sid);
    }
    const session = found.session;
    const limited = envelopeLimit.hit(session.deviceId);
    if (!limited.ok) return sendError(res, limited);
    const received = service.receive(session, envelope);
    if (!received.ok) return sendError(res, received);
    if (String(received.payload?.action ?? '') !== 'download') {
      return sendError(res, fail('MOBILE_ACTION_UNKNOWN', '这个请求不是下载', ''));
    }
    const result = service.download(session, received.payload);
    if (!result.ok) return sendError(res, result);
    const raw = await service.rawReply(session, result.raw);
    if (res.writableEnded || res.destroyed) return;
    res.statusCode = 200;
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-length', raw.body.length);
    res.setHeader('x-genzai-sid', session.sid);
    res.setHeader('x-genzai-ctr', String(raw.ctr));
    res.setHeader('x-genzai-ts', String(raw.ts));
    res.setHeader('x-genzai-mime', raw.mime);
    res.setHeader('x-genzai-bytes', String(raw.bytes));
    res.setHeader('x-genzai-image-id', raw.imageId);
    res.end(raw.body);
  }

  async function handleUpload(req, res, url, peer) {
    const gate = originAndType(req, 'upload');
    if (!gate.ok) return sendError(res, gate);
    // P65-R8：`?kind=file` → 文件上传（白名单/魔数/20MB）；不带就是原来的图片上传（行为逐字不变）。
    const kind = url.searchParams.get('kind') === 'file' ? 'file' : 'image';
    const sid = String(req.headers['x-genzai-sid'] ?? '');
    const found = service.getSession(sid);
    if (!found.ok) {
      if (anonymousLimited(res, peer)) return;
      return sessionError(res, sid);
    }
    const session = found.session;
    const limited = writeLimit.hit(session.deviceId);
    if (!limited.ok) return sendError(res, limited);
    // P57-R12：大图上传给 60 秒；req.setTimeout 同时抬高底层 socket 超时。
    try { req.setTimeout(UPLOAD_TIMEOUT_MS); } catch {}
    let body;
    try { body = await readBody(req, { maxBytes: MAX_UPLOAD_BYTES, timeoutMs: UPLOAD_TIMEOUT_MS }); }
    catch (error) { return sendError(res, error); }
    const result = service.upload(session, req.headers, body, { kind });
    if (!result.ok) return sendError(res, result);
    let reply;
    const payload = result.kind === 'file'
      ? { ok: true, file: result.image }
      : { ok: true, image: result.image };
    try { reply = await service.sealReply(session, payload); }
    catch { return sessionError(res, session.sid); }
    return sendJson(res, 200, reply);
  }

  // ── P57-R8：壳的自更新（匿名只读；不返回路径） ────────────────────────

  function appDir() {
    return mobileRoot ? path.join(mobileRoot, 'app') : '';
  }

  /** 读 <数据根>/mobile/app/version.json；字段不合法就当作没有（fail-closed）。 */
  function readAppVersion() {
    const dir = appDir();
    if (!dir) return null;
    const file = path.join(dir, APP_VERSION_FILE);
    let stat;
    try { stat = fs.lstatSync(file); } catch { return null; }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_APP_VERSION_BYTES) return null;
    let json;
    try { json = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    const version = String(json.version ?? '');
    const versionCode = Number(json.versionCode);
    const size = Number(json.size);
    const sha256 = String(json.sha256 ?? '').toLowerCase();
    const notes = safeText(json.notes ?? '', 500);
    const at = safeText(json.at ?? '', 40);
    if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version)) return null;
    if (!Number.isInteger(versionCode) || versionCode <= 0) return null;
    if (!Number.isInteger(size) || size <= 0 || size > MAX_APP_BYTES) return null;
    if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
    const fileName = `genzai-${version}.apk`;
    if (!APP_FILE_RE.test(fileName)) return null;
    return { version, versionCode, size, sha256, notes, at, fileName };
  }

  function appNotFound(res) {
    return sendError(res, ownError('MOBILE_APP_NOT_FOUND', 404, '电脑上还没有可安装的版本', '先在电脑上构建 release APK'));
  }

  async function handleAppVersion(req, res, peer) {
    const limited = appVersionLimit.hit(peer);
    if (!limited.ok) return sendError(res, limited);
    const info = readAppVersion();
    if (!info) return appNotFound(res);
    return sendJson(res, 200, {
      ok: true,
      version: info.version,
      versionCode: info.versionCode,
      size: info.size,
      sha256: info.sha256,
      notes: info.notes,
      at: info.at,
    });
  }

  async function handleAppDownload(req, res, peer) {
    const limited = appDownloadLimit.hit(peer);
    if (!limited.ok) return sendError(res, limited);
    const info = readAppVersion();
    const dir = appDir();
    if (!info || !dir) return appNotFound(res);
    const file = path.resolve(dir, info.fileName);
    if (!isInside(dir, file)) return appNotFound(res);
    let stat;
    try { stat = fs.lstatSync(file); } catch { return appNotFound(res); }
    if (!stat.isFile() || stat.isSymbolicLink()) return appNotFound(res);
    if (stat.size !== info.size || stat.size > MAX_APP_BYTES) {
      return sendError(res, ownError('MOBILE_APP_INVALID', 500, '电脑上的安装包不完整', '重新构建一次'));
    }
    let real;
    try { real = fs.realpathSync(file); } catch { return appNotFound(res); }
    if (!isInside(dir, real)) return appNotFound(res);
    res.statusCode = 200;
    res.setHeader('content-type', APP_PACKAGE_MIME);
    res.setHeader('content-length', stat.size);
    res.setHeader('content-disposition', `attachment; filename="${info.fileName}"`);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(real);
    stream.on('error', () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
  }

  function handleStream(req, res, url, peer) {
    const sid = String(url.searchParams.get('sid') ?? '');
    const token = String(url.searchParams.get('token') ?? '');
    const found = service.streamSession(sid, token);
    if (!found.ok) {
      if (anonymousLimited(res, peer)) return;
      return sessionError(res, sid);
    }
    const session = found.session;
    res.writeHead(200, { ...commonHeaders(), ...SSE_HEADERS });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    service.attachSse(session, res);
    res.on('close', () => service.detachSse(session, res));
    res.on('error', () => service.detachSse(session, res));
  }

  async function route(req, res) {
    const peer = safeText(peerOf(req), 80);
    const peerCheck = checkPrivatePeer(peer, { remote: config.remote });
    if (!peerCheck.ok) {
      // P57-R4：只记「被拒事件 + 结果」，不记 IP 原文；service 内部做 60 秒节流防刷审计。
      try { service.notePeerRejected(peerCheck.code); } catch {}
      return sendError(res, peerCheck);
    }
    const method = checkMethod(req.method);
    if (!method.ok) return sendError(res, method);
    let url;
    try { url = new URL(req.url ?? '/', 'http://localhost'); }
    catch { return notFound(res); }
    const pathname = url.pathname;
    if (pathname === '/m') {
      res.statusCode = 302;
      res.setHeader('location', '/m/');
      return res.end();
    }
    if (!pathname.startsWith('/m/')) return notFound(res);
    if (pathname === '/m/api/health') {
      if (req.method !== 'GET') return methodNotAllowed(res);
      return sendJson(res, 200, { ok: true, service: 'genzai-mobile', version: 1, time: Number(now()) || Date.now() });
    }
    // P57-R10：她的头像（只读、无秘密、可未配对）。只出 assets/deepseek娘.png 一个文件。
    if (pathname === '/m/avatar.png') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res);
      // P77-FIX2：原图不在（公开仓库/发行包）时走随包兜底图，不 404/500。
      return sendLegacyAvatar(req, res);
    }
    // P65-R18-fix7：群头像 `/m/group-avatar/<roomId>`（只读、无需配对，同角色头像口径）。
    if (pathname.startsWith('/m/group-avatar/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res);
      if (anonymousLimited(res, peer)) return;
      let groupId = '';
      try { groupId = decodeURIComponent(pathname.slice('/m/group-avatar/'.length)); } catch { return notFound(res); }
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(groupId)) return notFound(res);
      return sendGroupAvatar(req, res, groupAvatars, groupId);
    }
    // P59-R3：角色头像 `/m/avatar/<characterId>`。必须在 `/m/` 静态之前，且 id 只认
    // `[A-Za-z0-9_-]{1,80}`（不列举目录、不拼路径；未知角色/没上传 = 404，页面回退首字）。
    if (pathname.startsWith('/m/avatar/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res);
      if (anonymousLimited(res, peer)) return;
      let id = '';
      try { id = decodeURIComponent(pathname.slice('/m/avatar/'.length)); } catch { return notFound(res); }
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return notFound(res);
      return sendAvatar(req, res, profiles, id);
    }
    if (pathname === '/m/api/pair') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handlePair(req, res, peer);
    }
    // P57-R8：壳自更新（匿名只读，放在配对/会话之前；无配对也要能取）。
    if (pathname === '/m/api/app/version') {
      if (req.method !== 'GET') return methodNotAllowed(res);
      return handleAppVersion(req, res, peer);
    }
    if (pathname === '/m/api/app/download') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res);
      return handleAppDownload(req, res, peer);
    }
    if (pathname === '/m/api/pair/status') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handlePairStatus(req, res, peer);
    }
    if (pathname === '/m/api/session/hello') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handleHello(req, res, peer);
    }
    if (pathname === '/m/api/session/finish') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handleFinish(req, res, peer);
    }
    if (pathname === '/m/api/e') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handleEnvelope(req, res, peer);
    }
    if (pathname === '/m/api/download') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handleDownload(req, res, peer);
    }
    if (pathname === '/m/api/upload') {
      if (req.method !== 'POST') return methodNotAllowed(res);
      return handleUpload(req, res, url, peer);
    }
    if (pathname === '/m/api/stream') {
      if (req.method !== 'GET') return methodNotAllowed(res);
      return handleStream(req, res, url, peer);
    }
    if (pathname.startsWith('/m/api/')) return notFound(res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res);
    if (pathname === '/m/' || pathname === '/m/index.html') return sendIndex(req, res);
    // P77-FIX2：清单也要在响应里注入 `?v=`（PWA/壳长期缓存图标，靠 URL 变化击穿）。
    if (pathname === '/m/manifest.webmanifest') return sendManifest(req, res);
    if (pathname.startsWith('/m/shared/')) {
      const name = pathname.slice('/m/shared/'.length);
      if (!SHARED_FILES.includes(name)) return notFound(res);
      return sendFile(req, res, SHARED_DIR, name);
    }
    const relative = pathname === '/m/' ? 'index.html' : pathname.slice('/m/'.length);
    return sendFile(req, res, MOBILE_DIR, relative);
  }

  const serverFor = () => {
    const instance = http.createServer((req, res) => {
      for (const [key, value] of Object.entries(commonHeaders())) res.setHeader(key, value);
      Promise.resolve(route(req, res)).catch((error) => {
        try { log(`[mobile] 请求失败 ${safeText(req.method, 8)} ${safeText(new URL(req.url ?? '/', 'http://localhost').pathname, 80)}`); } catch {}
        if (!res.headersSent) sendError(res, fail('MOBILE_INTERNAL', '服务端出错了', '重试一次'));
        else try { res.destroy(); } catch {}
      });
    });
    instance.maxConnections = 32;
    // P57-R12：上传预算 60 秒；HTTP 层整体请求超时也要盖住它（JSON 仍由 readBody 10 秒兜底）。
    instance.requestTimeout = Math.max(requestTimeoutMs, UPLOAD_TIMEOUT_MS + 5_000);
    instance.headersTimeout = Math.max(requestTimeoutMs + 5_000, instance.requestTimeout + 5_000);
    instance.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      try { socket.setTimeout(requestTimeoutMs); } catch {}
    });
    instance.on('clientError', (error, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch {}
    });
    return instance;
  };

  async function start() {
    if (running && server) return { ok: true, already: true, port: actualPort, host };
    // 第二道锁：电脑端明确打开（config.enabled=true）才允许监听；force 只给测试/显式装配。
    if (config.enabled !== true && !force) {
      setLastError('手机网关默认关闭');
      return ownError('MOBILE_GATEWAY_OFF', 409, '手机网关默认关闭', '在电脑端「系统 → 手机端」打开后再启动');
    }
    const ensured = service.start();
    if (!ensured.ok) {
      setLastError(ensured);
      return { ...ensured, running: false };
    }
    const requestedPort = fixedPort === null ? config.port : Math.trunc(fixedPort);
    if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      setLastError('端口不合法');
      return ownError('MOBILE_PORT_INVALID', 500, '端口不合法', '1024–65535；0 仅测试');
    }
    server = serverFor();
    const result = await new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        server.removeListener('error', onError);
        server.removeListener('listening', onListening);
      };
      const onError = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ ok: false, error });
      };
      const onListening = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ ok: true });
      };
      server.once('error', onError);
      server.once('listening', onListening);
      try { server.listen(requestedPort, host); } catch (error) { onError(error); }
    });
    if (!result.ok) {
      const code = result.error?.code === 'EADDRINUSE' ? 'MOBILE_PORT_IN_USE' : 'MOBILE_INTERNAL';
      const message = result.error?.code === 'EADDRINUSE' ? '端口被占用' : '网关启动失败';
      setLastError(message);
      try { server.close(); } catch {}
      server = null;
      running = false;
      actualPort = 0;
      return ownError(code, 500, message, result.error?.code === 'EADDRINUSE' ? '换一个端口，或先关掉占用端口的程序' : '稍后重试');
    }
    running = true;
    actualPort = Number(server.address()?.port) || requestedPort;
    lastError = '';
    sweepTimer = setInterval(() => {
      try { service.sweep(); } catch {}
    }, sweepMs);
    if (typeof sweepTimer.unref === 'function') sweepTimer.unref();
    return { ok: true, port: actualPort, host };
  }

  async function stop() {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    service.dispose();
    for (const socket of sockets) {
      try { socket.destroy(); } catch {}
    }
    sockets.clear();
    if (!server) {
      running = false;
      actualPort = 0;
      return { ok: true, already: true };
    }
    const instance = server;
    server = null;
    running = false;
    actualPort = 0;
    await new Promise((resolve) => {
      try { instance.close(() => resolve()); } catch { resolve(); }
      setTimeout(resolve, 500);
    });
    return { ok: true };
  }

  function status() {
    const base = service.status();
    const port = running ? actualPort : config.port;
    const urls = lanUrls(port);
    const tails = tailnetUrls(port);
    // P57-R15：电脑端「我的设备」要标在线；只给 deviceId，不暴露会话/地址。
    let onlineDevices = [];
    try {
      onlineDevices = (service.onlineDevices() ?? []).map((id) => safeText(id, 64)).filter(Boolean).slice(0, 32);
    } catch { onlineDevices = []; }
    return {
      enabled: config.enabled === true,
      running,
      port,
      bindHost: host,
      gatewayMode: gatewayModeOf(config),
      remote: {
        enabled: config.remote?.enabled === true,
        allowTailnet: config.remote?.allowTailnet !== false,
      },
      lanUrls: urls,
      tailnetUrls: tails,
      onlineDevices,
      identity: base.identity,
      devices: base.devices,
      pending: base.pending,
      sessions: base.sessions,
      sse: base.sse,
      lastError,
    };
  }

  /** P57-R15：电脑端「安卓壳更新」行（只读 version.json；没有就 null，不返回路径）。 */
  function appVersion() {
    const info = readAppVersion();
    if (!info) return null;
    return {
      version: info.version,
      versionCode: info.versionCode,
      size: info.size,
      sha256: info.sha256,
      notes: info.notes,
      at: info.at,
    };
  }

  const gateway = {
    config,
    service,
    start,
    stop,
    dispose: stop,
    status,
    appVersion,
    get running() { return running; },
    get port() { return running ? actualPort : config.port; },
  };
  return gateway;
}
