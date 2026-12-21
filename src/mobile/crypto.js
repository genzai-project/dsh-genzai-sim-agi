/**
 * @file src/mobile/crypto.js
 * @role P56 手机协议 v1 的纯加密封装：X-Wing / Ed25519 / SHA-256 / HKDF / XChaCha20-Poly1305
 * @exports LENGTHS, randomBytes, sha256, hkdfSha256, ed25519KeygenFromSeed, ed25519Sign,
 *          ed25519Verify, xwingKeygen, xwingEncapsulate, xwingDecapsulate, aeadEncrypt,
 *          aeadDecrypt, b64uEncode, b64uDecode, hex, utf8, fromUtf8, concatBytes, u32be,
 *          u64be, equalBytes, constantTimeEqual
 * @depends @noble/post-quantum/hybrid.js, @noble/curves/ed25519.js, @noble/hashes/{sha2,hkdf}.js,
 *          @noble/ciphers/{chacha,utils}.js, globalThis.crypto.getRandomValues
 * @note 这个文件必须能在浏览器里直接跑：**禁止 import 'node:*'**，不用 Buffer/atob/btoa，
 *       随机源可注入（测试固定），其余全部是纯函数。
 * @ai 改这个文件前：① 算法只用 noble，不自创；② 随机源一定走 randomBytes（可注入）；
 *     ③ 错误信息里不出现密钥/明文；④ 与 protocol.js 的字节约定（LP/十进制整数）保持一致。
 */

import { ml_kem768_x25519 } from '@noble/post-quantum/hybrid.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { xchacha20poly1305 } from '@noble/ciphers/chacha.js';
import { randomBytes as nobleRandomBytes } from '@noble/ciphers/utils.js';

/**
 * 与 protocol.md 一致的长度表（2026-12-06 实测，`scripts/test-mobile-crypto-protocol.mjs` 钉住）。
 * @type {{xwingPublicKey:number,xwingSecretKey:number,xwingCipherText:number,sharedSecret:number,
 *   ed25519PublicKey:number,ed25519Signature:number,ed25519Seed:number,sha256:number,aeadTag:number}}
 */
export const LENGTHS = Object.freeze({
  xwingPublicKey: 1216,
  xwingSecretKey: 32,
  xwingCipherText: 1120,
  sharedSecret: 32,
  ed25519PublicKey: 32,
  ed25519Signature: 64,
  ed25519Seed: 32,
  sha256: 32,
  aeadTag: 16,
});

const B64U = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64U_LOOKUP = (() => {
  const out = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64U.length; i += 1) out[B64U.charCodeAt(i)] = i;
  return out;
})();

function asBytes(value, label = 'value') {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  throw new TypeError(`${label} 必须是 Uint8Array`);
}

/** 默认随机源：globalThis.crypto.getRandomValues（浏览器 HTTP 下也可用；不用 crypto.subtle）。 */
function defaultRandom(n) {
  return nobleRandomBytes(n);
}

/**
 * 取 n 字节随机。测试可注入 `random(n) => Uint8Array`。
 * @param {number} n
 * @param {(n:number)=>Uint8Array} [random]
 */
export function randomBytes(n, random = defaultRandom) {
  const size = Math.trunc(Number(n));
  if (!Number.isFinite(size) || size < 0 || size > 1024 * 1024) throw new RangeError('randomBytes 长度非法');
  const out = random(size);
  if (!(out instanceof Uint8Array) || out.length !== size) throw new TypeError('随机源返回长度不对');
  return out;
}

/** SHA-256（32B）。 */
export function sha256(bytes) {
  return nobleSha256(asBytes(bytes, 'sha256 输入'));
}

/**
 * HKDF-SHA256，默认 64B（协议固定 salt/info 由调用方传字节）。
 * @param {Uint8Array} ikm
 * @param {Uint8Array} salt
 * @param {Uint8Array} info
 * @param {number} [length]
 */
export function hkdfSha256(ikm, salt, info, length = 64) {
  return hkdf(nobleSha256, asBytes(ikm, 'ikm'), asBytes(salt, 'salt'), asBytes(info, 'info'), length);
}

/** 从 32B seed 生成 Ed25519 密钥对（secretKey 就是 seed，和 noble 一致）。 */
export function ed25519KeygenFromSeed(seed) {
  const s = asBytes(seed, 'ed25519 seed');
  if (s.length !== LENGTHS.ed25519Seed) throw new RangeError('Ed25519 seed 必须是 32B');
  return { publicKey: ed25519.getPublicKey(s), secretKey: s };
}

/** Ed25519 签名（64B）。 */
export function ed25519Sign(message, secretKey) {
  return ed25519.sign(asBytes(message, 'message'), asBytes(secretKey, 'secretKey'));
}

/** Ed25519 验签；任何异常都返回 false（不把异常原文抛给对端）。 */
export function ed25519Verify(signature, message, publicKey) {
  try {
    const sig = asBytes(signature, 'signature');
    const pub = asBytes(publicKey, 'publicKey');
    if (sig.length !== LENGTHS.ed25519Signature || pub.length !== LENGTHS.ed25519PublicKey) return false;
    return ed25519.verify(sig, asBytes(message, 'message'), pub) === true;
  } catch {
    return false;
  }
}

/** X-Wing 密钥对；seed 必须 32B（可选，缺省用随机源）。 */
export function xwingKeygen(seed, random = defaultRandom) {
  const s = seed === undefined || seed === null ? randomBytes(32, random) : asBytes(seed, 'xwing seed');
  if (s.length !== 32) throw new RangeError('X-Wing seed 必须是 32B');
  const pair = ml_kem768_x25519.keygen(s);
  if (pair.publicKey.length !== LENGTHS.xwingPublicKey) throw new Error('X-Wing 公钥长度异常');
  // noble 的 X-Wing secretKey 是 32B seed（不是展开后的 decapsulation key）。
  return { publicKey: pair.publicKey, secretKey: pair.secretKey };
}

/**
 * X-Wing 封装。`eseed` 64B 可选（测试固定；生产缺省用随机源）。
 * @param {Uint8Array} publicKey 1216B
 * @param {Uint8Array} [eseed] 64B
 */
export function xwingEncapsulate(publicKey, eseed) {
  const pk = asBytes(publicKey, 'xwing publicKey');
  if (pk.length !== LENGTHS.xwingPublicKey) throw new RangeError('X-Wing 公钥必须是 1216B');
  let rand;
  if (eseed !== undefined && eseed !== null) {
    rand = asBytes(eseed, 'xwing eseed');
    if (rand.length !== 64) throw new RangeError('X-Wing eseed 必须是 64B');
  }
  const result = rand ? ml_kem768_x25519.encapsulate(pk, rand) : ml_kem768_x25519.encapsulate(pk);
  if (result.cipherText.length !== LENGTHS.xwingCipherText) throw new Error('X-Wing 密文长度异常');
  if (result.sharedSecret.length !== LENGTHS.sharedSecret) throw new Error('X-Wing 共享密钥长度异常');
  return { cipherText: result.cipherText, sharedSecret: result.sharedSecret };
}

/** X-Wing 解封装；失败抛错（由 protocol/handshake 转成 MOBILE_DECAP_FAILED）。 */
export function xwingDecapsulate(cipherText, secretKey) {
  const ct = asBytes(cipherText, 'cipherText');
  const sk = asBytes(secretKey, 'secretKey');
  if (ct.length !== LENGTHS.xwingCipherText) throw new RangeError('X-Wing 密文必须是 1120B');
  if (sk.length !== 32) throw new RangeError('X-Wing 私钥必须是 32B');
  const ss = ml_kem768_x25519.decapsulate(ct, sk);
  if (ss.length !== LENGTHS.sharedSecret) throw new Error('X-Wing 共享密钥长度异常');
  return ss;
}

/** XChaCha20-Poly1305 加密（返回 密文||tag，长度 = 明文 + 16）。 */
export function aeadEncrypt(key, nonce, aad, plaintext) {
  const k = asBytes(key, 'key');
  const n = asBytes(nonce, 'nonce');
  if (k.length !== 32) throw new RangeError('AEAD key 必须是 32B');
  if (n.length !== 24) throw new RangeError('XChaCha20 nonce 必须是 24B');
  return xchacha20poly1305(k, n, asBytes(aad, 'aad')).encrypt(asBytes(plaintext, 'plaintext'));
}

/** XChaCha20-Poly1305 解密；失败抛错（tag/AAD 不对）。 */
export function aeadDecrypt(key, nonce, aad, ciphertext) {
  const k = asBytes(key, 'key');
  const n = asBytes(nonce, 'nonce');
  if (k.length !== 32) throw new RangeError('AEAD key 必须是 32B');
  if (n.length !== 24) throw new RangeError('XChaCha20 nonce 必须是 24B');
  return xchacha20poly1305(k, n, asBytes(aad, 'aad')).decrypt(asBytes(ciphertext, 'ciphertext'));
}

/** UTF-8 编码（浏览器/Node 同源）。 */
export function utf8(text) {
  return new TextEncoder().encode(String(text ?? ''));
}

/** UTF-8 解码（坏字节替换为 U+FFFD，不抛）。 */
export function fromUtf8(bytes) {
  return new TextDecoder().decode(asBytes(bytes, 'bytes'));
}

/** 拼接字节。 */
export function concatBytes(...parts) {
  const list = parts.map((item, index) => asBytes(item, `part[${index}]`));
  const total = list.reduce((sum, item) => sum + item.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const item of list) { out.set(item, offset); offset += item.length; }
  return out;
}

/** 4 字节大端（长度前缀）。 */
export function u32be(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) throw new RangeError('u32be 输入非法');
  return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
}

/** 8 字节大端（ctr 用；安全整数范围）。 */
export function u64be(value) {
  let n = BigInt(value);
  if (n < 0n || n > 0xffffffffffffffffn) throw new RangeError('u64be 输入非法');
  const out = new Uint8Array(8);
  for (let i = 7; i >= 0; i -= 1) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

/** 定长比较：长度不等直接 false；等长累计 XOR，不提前 return。 */
export function equalBytes(a, b) {
  try {
    const left = asBytes(a, 'a');
    const right = asBytes(b, 'b');
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
    return diff === 0;
  } catch {
    return false;
  }
}

/** 字符串定长比较（先 UTF-8）；空串永不相等（与 safeEqual 口径一致）。 */
export function constantTimeEqual(a, b) {
  const left = utf8(a);
  const right = utf8(b);
  if (left.length === 0 || right.length === 0 || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

/** base64url 编码（无 padding）。 */
export function b64uEncode(bytes) {
  const input = asBytes(bytes, 'b64u bytes');
  let out = '';
  for (let i = 0; i < input.length; i += 3) {
    const b0 = input[i];
    const b1 = i + 1 < input.length ? input[i + 1] : 0;
    const b2 = i + 2 < input.length ? input[i + 2] : 0;
    out += B64U[b0 >> 2];
    out += B64U[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (i + 1 < input.length) out += B64U[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (i + 2 < input.length) out += B64U[b2 & 0x3f];
  }
  return out;
}

/**
 * base64url 解码（严格）：
 *   · 只认无 padding 字母表；非法字符（含非 ASCII）、长度 %4==1、`=` 一律抛错；
 *   · canonical 校验：末块未用 bit 必须为 0（`AB`/`AAB` 这类非规范串拒绝），
 *     保证同一字节串只有唯一编码。
 * @param {string} text
 */
export function b64uDecode(text) {
  const value = String(text ?? '');
  if (!value) return new Uint8Array(0);
  if (value.includes('=') || value.length % 4 === 1) throw new RangeError('base64url 格式非法');
  // 先整体校验字符：非 ASCII 与表外字符都拒绝（charCodeAt 对中文返回 >127，不能直接查 128 表）。
  const values = new Int16Array(value.length);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 128) throw new RangeError('base64url 字符非法');
    const mapped = B64U_LOOKUP[code];
    if (mapped < 0) throw new RangeError('base64url 字符非法');
    values[i] = mapped;
  }
  // canonical：2/3 字符的末块里，未使用的 bit 必须是 0。
  const rest = value.length % 4;
  if (rest === 2 && (values[value.length - 1] & 0x0f) !== 0) throw new RangeError('base64url 格式非法');
  if (rest === 3 && (values[value.length - 1] & 0x03) !== 0) throw new RangeError('base64url 格式非法');
  const out = new Uint8Array(Math.floor((value.length * 3) / 4));
  let outIndex = 0;
  for (let i = 0; i < value.length; i += 4) {
    const c0 = values[i];
    const c1 = i + 1 < value.length ? values[i + 1] : -1;
    const c2 = i + 2 < value.length ? values[i + 2] : -1;
    const c3 = i + 3 < value.length ? values[i + 3] : -1;
    out[outIndex] = (c0 << 2) | (c1 >> 4);
    outIndex += 1;
    if (i + 2 < value.length) { out[outIndex] = ((c1 & 0x0f) << 4) | (c2 >> 2); outIndex += 1; }
    if (i + 3 < value.length) { out[outIndex] = ((c2 & 0x03) << 6) | c3; outIndex += 1; }
  }
  if (outIndex !== out.length) return out.slice(0, outIndex);
  return out;
}

/** 小写 hex。 */
export function hex(bytes) {
  const input = asBytes(bytes, 'hex bytes');
  let out = '';
  for (const byte of input) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** hex → bytes（测试/向量用；奇数长度或非法字符抛错）。
 * @test-only P79-S6：KAT 向量解码用，测试依赖；保留。 */
export function fromHex(text) {
  const value = String(text ?? '').trim().toLowerCase();
  if (value.length % 2 !== 0 || /[^0-9a-f]/.test(value)) throw new RangeError('hex 格式非法');
  const out = new Uint8Array(value.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(value.slice(i * 2, i * 2 + 2), 16);
  return out;
}
