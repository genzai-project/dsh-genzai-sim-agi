/**
 * @file src/mobile/pairing.js
 * @role P56 配对纯逻辑：二维码 payload、pairCode 派生、指纹、设备名清洗、设备记录形状
 * @exports PAIR_VERSION, PAIR_CODE_LENGTHS, encodePairPayload, decodePairPayload, pairCodeOf,
 *          pairSecretMatches, fingerprintOf, verifyFingerprint, normalizeDeviceName,
 *          deviceRecordShape, sanitizeUa
 * @depends ./crypto.js, ./protocol.js（只用 errorOf/常量）
 * @note 与 protocol.md §3 一致：pairCode 用**原始字节** LP；撤销通知的 deviceId 才用字符串。
 *       浏览器/Node 同构，禁止 import 'node:*'。
 * @ai 改这里前：① pairCode 的输入编码改动 = 配对失败，必须同步 protocol.md 与冻结向量；
 *     ② 二维码里只放公开信息 + 一次性 secret，不放设备私钥；③ 名称/UA 一律去控制字符。
 */

import {
  b64uDecode, b64uEncode, concatBytes, constantTimeEqual, equalBytes, hex, sha256, utf8,
} from './crypto.js';
import { errorOf } from './protocol.js';

export const PAIR_VERSION = 1;

/** pairId/deviceId = 16B，pairSecret/公钥 = 32B，pairCode = 6 位十进制。 */
export const PAIR_CODE_LENGTHS = Object.freeze({
  pairId: 16, deviceId: 16, pairSecret: 32, publicKey: 32, codeLength: 6,
});

const NAME_MAX = 40;
const UA_MAX = 80;
const FINGERPRINT_HEX = 32;

function bytesOf(value, length, label) {
  const bytes = value instanceof Uint8Array ? value : b64uDecode(String(value ?? ''));
  if (length !== undefined && bytes.length !== length) throw new RangeError(`${label} 长度不对`);
  return bytes;
}

/**
 * 生成二维码里的 payload（不含设备私钥）：
 * `{v,url,pairId,secret,fingerprint,name}`。
 * @returns {string} base64url(JSON)，无 padding
 */
export function encodePairPayload({ url, pairId, secret, fingerprint, name } = {}) {
  const payload = {
    v: PAIR_VERSION,
    url: String(url ?? ''),
    pairId: String(pairId ?? ''),
    secret: String(secret ?? ''),
    fingerprint: String(fingerprint ?? ''),
    name: normalizeDeviceName(name),
  };
  bytesOf(payload.pairId, PAIR_CODE_LENGTHS.pairId, 'pairId');
  bytesOf(payload.secret, PAIR_CODE_LENGTHS.pairSecret, 'secret');
  if (!/^[0-9a-f]{32}$/.test(payload.fingerprint)) throw new RangeError('fingerprint 必须是 32 位小写 hex');
  return b64uEncode(utf8(JSON.stringify(payload)));
}

/** 从扫码文本里取 payload：允许完整 URL（#pair=）或纯 payload。 */
function extractPayloadText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const marker = text.indexOf('#pair=');
  if (marker >= 0) return text.slice(marker + 6);
  if (text.startsWith('pair=')) return text.slice(5);
  return text;
}

/**
 * 解析二维码 payload；失败返回 `{ok:false, code:'MOBILE_PAIR_SECRET'}`。
 * @param {string} raw
 */
export function decodePairPayload(raw) {
  const text = extractPayloadText(raw);
  if (!text) return errorOf('MOBILE_PAIR_SECRET', { error: '没有配对内容' });
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64uDecode(text)));
  } catch {
    return errorOf('MOBILE_PAIR_SECRET', { error: '二维码内容坏了' });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return errorOf('MOBILE_PAIR_SECRET');
  if (payload.v !== PAIR_VERSION) return errorOf('MOBILE_VERSION');
  const pairId = String(payload.pairId ?? '');
  const secret = String(payload.secret ?? '');
  const fingerprint = String(payload.fingerprint ?? '');
  const url = String(payload.url ?? '');
  const name = normalizeDeviceName(payload.name);
  try {
    bytesOf(pairId, PAIR_CODE_LENGTHS.pairId, 'pairId');
    bytesOf(secret, PAIR_CODE_LENGTHS.pairSecret, 'secret');
  } catch {
    return errorOf('MOBILE_PAIR_SECRET', { error: '配对内容不完整' });
  }
  if (!/^[0-9a-f]{32}$/.test(fingerprint)) return errorOf('MOBILE_PAIR_SECRET', { error: '指纹格式不对' });
  if (!/^https?:\/\//i.test(url)) return errorOf('MOBILE_PAIR_SECRET', { error: '地址格式不对' });
  return { ok: true, payload: { v: PAIR_VERSION, url, pairId, secret, fingerprint, name } };
}

/**
 * 6 位配对确认码（双端各自算，不走网络）。
 * ```
 * SHA256("genzai-mobile/v1 pair-code" || LP(pairId) || LP(pairSecret)
 *        || LP(serverEd25519Pub) || LP(deviceId) || LP(deviceEd25519Pub))
 * 取前 8 字节大端 % 1000000，padStart(6,'0')
 * ```
 * LP 参数一律**原始字节**：16/32/32/16/32。
 */
export function pairCodeOf({ pairId, pairSecret, serverEd25519Pub, deviceId, deviceEd25519Pub } = {}) {
  const idBytes = bytesOf(pairId, PAIR_CODE_LENGTHS.pairId, 'pairId');
  const secretBytes = bytesOf(pairSecret, PAIR_CODE_LENGTHS.pairSecret, 'pairSecret');
  const serverPub = bytesOf(serverEd25519Pub, PAIR_CODE_LENGTHS.publicKey, 'serverEd25519Pub');
  const deviceIdBytes = bytesOf(deviceId, PAIR_CODE_LENGTHS.deviceId, 'deviceId');
  const devicePub = bytesOf(deviceEd25519Pub, PAIR_CODE_LENGTHS.publicKey, 'deviceEd25519Pub');
  const lp = (bytes) => concatBytes(new Uint8Array([0, 0, 0, bytes.length]), bytes);
  const digest = sha256(concatBytes(
    utf8('genzai-mobile/v1 pair-code'),
    lp(idBytes), lp(secretBytes), lp(serverPub), lp(deviceIdBytes), lp(devicePub),
  ));
  const view = new DataView(digest.buffer, digest.byteOffset, digest.byteLength);
  const n = view.getBigUint64(0, false) % 1000000n;
  return String(n).padStart(PAIR_CODE_LENGTHS.codeLength, '0');
}

/** 常数时间比较 pairSecret（按 32B 解码；长度/格式不对直接 false）。 */
export function pairSecretMatches(a, b) {
  try {
    const left = bytesOf(a, PAIR_CODE_LENGTHS.pairSecret, 'a');
    const right = bytesOf(b, PAIR_CODE_LENGTHS.pairSecret, 'b');
    return equalBytes(left, right);
  } catch {
    return false;
  }
}

/** 指纹 = SHA-256(公钥) 前 16 字节的小写 hex（32 字符）。 */
export function fingerprintOf(publicKey) {
  const bytes = bytesOf(publicKey, PAIR_CODE_LENGTHS.publicKey, 'publicKey');
  return hex(sha256(bytes)).slice(0, FINGERPRINT_HEX);
}

/** 比较两个指纹（小写 hex；常数时间，长度不等 false）。 */
export function verifyFingerprint(expected, actual) {
  const left = String(expected ?? '').trim().toLowerCase();
  const right = String(actual ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(left) || !/^[0-9a-f]{32}$/.test(right)) return false;
  return constantTimeEqual(left, right);
}

/** 设备名：去控制字符、压单行、按码点截 40；空则「手机」。 */
export function normalizeDeviceName(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(cleaned);
  const capped = points.length > NAME_MAX ? points.slice(0, NAME_MAX).join('') : points.join('');
  return capped || '手机';
}

/** UA：只留可打印 ASCII，压单行，≤80。 */
export function sanitizeUa(raw) {
  const cleaned = String(raw ?? '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const points = Array.from(cleaned);
  return points.length > UA_MAX ? points.slice(0, UA_MAX).join('') : points.join('');
}

/**
 * 归一设备记录；只接受协议里有的字段，不存 IP。
 * @param {object} input
 */
export function deviceRecordShape(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const id = String(src.id ?? '');
  try {
    bytesOf(id, PAIR_CODE_LENGTHS.deviceId, 'deviceId');
  } catch {
    return errorOf('MOBILE_DEVICE_UNKNOWN', { error: '设备 id 不合法' });
  }
  const state = String(src.state ?? 'active');
  if (state !== 'pending' && state !== 'active') return errorOf('MOBILE_STATE_CONFLICT', { error: '设备状态未知' });
  const revokedAt = Number(src.revokedAt ?? 0) || 0;
  let ed25519Pub = '';
  if (src.ed25519Pub) {
    const value = String(src.ed25519Pub);
    try { bytesOf(value, PAIR_CODE_LENGTHS.publicKey, 'ed25519Pub'); } catch {
      return errorOf('MOBILE_DEVICE_UNKNOWN', { error: '设备公钥不合法' });
    }
    ed25519Pub = value;
  }
  if (!ed25519Pub && !revokedAt) return errorOf('MOBILE_DEVICE_UNKNOWN', { error: '缺少设备公钥' });
  return {
    ok: true,
    record: {
      id,
      name: normalizeDeviceName(src.name),
      ed25519Pub,
      state,
      createdAt: String(src.createdAt ?? ''),
      lastSeenAt: String(src.lastSeenAt ?? ''),
      revokedAt,
      ua: sanitizeUa(src.ua),
      pairId: String(src.pairId ?? ''),
      pendingUntil: Number(src.pendingUntil ?? 0) || 0,
      confirmedAt: Number(src.confirmedAt ?? 0) || 0,
    },
  };
}
