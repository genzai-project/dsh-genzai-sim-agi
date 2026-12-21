/**
 * @file src/mobile/cache-crypto.js
 * @role P59-R6 手机本地缓存（IndexedDB v2）的对称加密：设备钥匙 → HKDF-SHA256 → XChaCha20-Poly1305。
 * @exports CACHE_VERSION, CACHE_INFO, CACHE_AAD, CACHE_SALT, CACHE_KEY_BYTES, CACHE_NONCE_BYTES,
 *          deriveCacheKey, sealJson, openJson, sealBytes, openBytes, safeOpenBytes, safeOpenJson,
 *          isSealed, fingerprintCacheKey
 * @depends ./crypto.js（noble 的 HKDF / XChaCha20-Poly1305 / SHA-256）
 * @note 这个文件必须**同构**：Node 里可直接 import，浏览器经 `/m/shared/cache-crypto.js` 加载。
 *       禁止 import 'node:*'、不用 Buffer/atob/btoa；随机源走 crypto.js 的 randomBytes（可注入）。
 *       只保护正文/思考/图片字节；id/at/role/characterId/order 保持明文（排序与去重要用）。
 * @ai 改这里前：① 算法只用 noble，不自创；② nonce 必须每条随机 24B，绝不复用；
 *     ③ 错误信息里不出现密钥/明文；④ 密文格式 `{v:1, nonce, ct}`（base64url）——
 *       改格式必须同时改 mobile/db.js 的迁移与 tests。
 */

import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, fromUtf8, hex, hkdfSha256, randomBytes,
  sha256, utf8,
} from './crypto.js';

/** 密文格式版本（与 IndexedDB v2 记录里的 v 一致）。 */
export const CACHE_VERSION = 1;
/** HKDF info：固定字符串，改它等于换钥匙（旧缓存会读不出来）。 */
export const CACHE_INFO = 'genzai-mobile-cache-v1';
/** AEAD AAD：固定字符串；只做版本/域隔离，不绑定单条记录（记录可重排）。 */
export const CACHE_AAD = 'genzai-cache';
/** 默认盐：设备 seed 本身已唯一；固定盐避免“随机盐丢了就永远解不开”。 */
export const CACHE_SALT = 'genzai-mobile-cache-salt-v1';
export const CACHE_KEY_BYTES = 32;
export const CACHE_NONCE_BYTES = 24;

function asBytes(value, label = 'value') {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError(`${label} 必须是 Uint8Array`);
}

function saltBytesOf(salt) {
  if (salt === undefined || salt === null || salt === '') return utf8(CACHE_SALT);
  if (typeof salt === 'string') return utf8(salt);
  return asBytes(salt, 'salt');
}

function aadBytesOf(aad) {
  if (aad === undefined || aad === null || aad === '') return utf8(CACHE_AAD);
  if (typeof aad === 'string') return utf8(aad);
  return asBytes(aad, 'aad');
}

/**
 * 从设备 seed 派生缓存钥匙：HKDF-SHA256(seed, salt, info='genzai-mobile-cache-v1') → 32B。
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} seed 32B 设备钥匙（IndexedDB `device.seed`）
 * @param {string|Uint8Array} [salt] 默认固定盐（db 会从 meta.keySalt 取，缺省即此串）
 * @returns {Uint8Array} 32B
 */
export function deriveCacheKey(seed, salt = CACHE_SALT) {
  const ikm = asBytes(seed, 'seed');
  if (ikm.length !== 32) throw new RangeError('缓存钥匙 seed 必须是 32B');
  return hkdfSha256(ikm, saltBytesOf(salt), utf8(CACHE_INFO), CACHE_KEY_BYTES);
}

/**
 * 加密任意字节。输出 `{v:1, nonce, ct}`（都是 base64url 字符串，便于 IndexedDB / JSON 存）。
 * @param {Uint8Array} key 32B
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} bytes
 * @param {{aad?:string|Uint8Array, random?:Function}} [options]
 * @returns {{v:number, nonce:string, ct:string}}
 */
export function sealBytes(key, bytes, { aad = CACHE_AAD, random } = {}) {
  const k = asBytes(key, 'key');
  if (k.length !== CACHE_KEY_BYTES) throw new RangeError('缓存钥匙必须是 32B');
  const plaintext = asBytes(bytes, 'bytes');
  const nonce = randomBytes(CACHE_NONCE_BYTES, random);
  const ct = aeadEncrypt(k, nonce, aadBytesOf(aad), plaintext);
  return { v: CACHE_VERSION, nonce: b64uEncode(nonce), ct: b64uEncode(ct) };
}

/** 解任意字节；格式/密钥/AAD/tag 任一不对都抛错（调用方要降级请用 safeOpenBytes）。 */
export function openBytes(key, sealed, { aad = CACHE_AAD } = {}) {
  const k = asBytes(key, 'key');
  if (k.length !== CACHE_KEY_BYTES) throw new RangeError('缓存钥匙必须是 32B');
  if (!isSealed(sealed)) throw new TypeError('缓存密文格式不对');
  const nonce = b64uDecode(String(sealed.nonce));
  if (nonce.length !== CACHE_NONCE_BYTES) throw new RangeError('缓存 nonce 长度不对');
  const ct = b64uDecode(String(sealed.ct));
  if (ct.length < 16) throw new RangeError('缓存密文太短');
  return aeadDecrypt(k, nonce, aadBytesOf(aad), ct);
}

/** 坏记录跳过：任何解密失败都返回 null，不把异常抛给整库加载。 */
export function safeOpenBytes(key, sealed, options) {
  try { return openBytes(key, sealed, options); } catch { return null; }
}

/** 加密 JSON 值（对象/数组/字符串都行）。 */
export function sealJson(key, value, options = {}) {
  return sealBytes(key, utf8(JSON.stringify(value ?? null)), options);
}

/** 解密 JSON 值；格式/解密/JSON 任一不对都抛错。 */
export function openJson(key, sealed, options = {}) {
  const bytes = openBytes(key, sealed, options);
  return JSON.parse(fromUtf8(bytes));
}

/** 坏记录跳过版：返回 null（加载缓存时使用）。 */
export function safeOpenJson(key, sealed, options) {
  try {
    const bytes = safeOpenBytes(key, sealed, options);
    if (!bytes) return null;
    return JSON.parse(fromUtf8(bytes));
  } catch {
    return null;
  }
}

/** 是否是本模块生成的密文形状（不看内容，只认字段）。 */
export function isSealed(value) {
  return Boolean(value && typeof value === 'object'
    && value.v === CACHE_VERSION
    && typeof value.nonce === 'string' && value.nonce.length > 0
    && typeof value.ct === 'string' && value.ct.length > 0);
}

/**
 * 钥匙指纹（sha256 前 8 字节 hex）：只用于 meta 里判断“缓存是不是换了钥匙”，
 * 不用于解密、不写日志。seed 是 32B 随机，指纹不构成离线爆破入口。
 */
export function fingerprintCacheKey(key) {
  return hex(sha256(asBytes(key, 'key'))).slice(0, 16);
}
