/**
 * @file lib/mobile-service.js
 * @role P56-R4 手机网关业务层：内存配对票、设备状态、握手会话、SSE、信封/上传/下载、签名撤销。
 * @exports createMobileService
 * @depends ../../../src/mobile/{protocol,pairing,crypto,frames,policy}.js, ./store.js, ./mobile-config.js
 * @note Node-only；不监听端口（HTTP 在 mobile-gateway.js）。配对 secret/pendingToken 只在内存；
 *       会话/握手/SSE 全在内存；不写项目 data/（store 只管 `<数据根>/mobile`）。
 *       R4 的动作分发只实现 `status` / `sync` 占位，聊天/控制由 R5/R7 通过 `onAction` hook 填。
 *       P56-R5：`broadcast(payload)`/`onlineDevices()` —— 把记录扇出给在线设备（每会话 s2c 串行
 *       队列 + SSE）；离线不补，靠手机端 `sync`。
 * @ai 改这里前：① 配对只允许 store.addDevice(state:'pending')，不能信客户端 state；
 *     ② s2c 计数器必须每会话串行（sealReply/rawReply 共用 sendQueue）；③ 任何错误给
 *     code/error/hint，不把 seed/secret/token/路径放进响应；④ 撤销要杀会话并给签名 notice。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  MAX_MESSAGES, REKEY_AFTER_MS, VERSION, buildRevokeNotice, createHandshakeServer,
  createReplayWindow, envelopeNonce, errorOf, receiveEnvelope, sealEnvelope,
} from '../../../src/mobile/protocol.js';
import {
  aeadDecrypt, aeadEncrypt, b64uDecode, b64uEncode, constantTimeEqual, randomBytes, utf8,
} from '../../../src/mobile/crypto.js';
import { normalizeDeviceName, pairCodeOf, pairSecretMatches, sanitizeUa } from '../../../src/mobile/pairing.js';
import {
  HEARTBEAT_MS, SSE_IDLE_MS, envelopeFrame, expiredFrame, heartbeatFrame, readyFrame, revokedFrame,
} from '../../../src/mobile/frames.js';
import {
  checkSize, checkType, hasSensitiveName, isSensitivePath, looksLikeImageHead,
} from '../../../src/owner-delivery.js';
import { gatewayModeOf } from '../../../src/mobile/policy.js';
import { MAX_FILE_BYTES } from '../../../src/mobile/store.js';
import { WORKS_MAX_BYTES } from '../../../src/mobile/works.js';
import { PET_ASSET_MAX_FILE_BYTES } from '../../../src/mobile/pet-assets.js';
import { readMobileConfig } from './mobile-config.js';

/** 上传 mime → 扩展名/魔数（只允许协议 §11 的四种）。 */
const IMAGE_TYPES = Object.freeze({
  'image/jpeg': { ext: 'jpg', magic: 'jpg' },
  'image/png': { ext: 'png', magic: 'png' },
  'image/webp': { ext: 'webp', magic: 'webp' },
  'image/gif': { ext: 'gif', magic: 'gif' },
});
/**
 * P65-R8：文件白名单（扩展名 → 魔数判定）。
 * 魔数能判的必须判：pdf / zip（含 docx/xlsx/pptx）/ 图片 / mp3 / wav / mp4 / webm / m4a；
 * txt/md 没有魔数，只要求首 512 字节没有 NUL（挡二进制伪装）。
 */
const FILE_TYPES = Object.freeze({
  pdf: { magic: 'pdf' },
  txt: { magic: 'text' },
  md: { magic: 'text' },
  zip: { magic: 'zip' },
  docx: { magic: 'zip' },
  xlsx: { magic: 'zip' },
  pptx: { magic: 'zip' },
  jpg: { magic: 'jpg' },
  png: { magic: 'png' },
  webp: { magic: 'webp' },
  gif: { magic: 'gif' },
  mp4: { magic: 'mp4' },
  webm: { magic: 'webm' },
  mp3: { magic: 'mp3' },
  wav: { magic: 'wav' },
  m4a: { magic: 'mp4' },
});
const MIME_BY_FILE_EXT = Object.freeze({
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
});
const EXT_BY_FILE_MIME = Object.freeze({
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
});
const FATAL_RECEIVE = new Set([
  'MOBILE_REPLAY', 'MOBILE_CTR_JUMP', 'MOBILE_DECRYPT_FAILED', 'MOBILE_ENVELOPE_MALFORMED', 'MOBILE_SID_UNKNOWN',
]);
const FATAL_UPLOAD = new Set(['MOBILE_REPLAY', 'MOBILE_CTR_JUMP']);

function fail(code, error, hint, extra = {}) {
  return { ...errorOf(code, { error, hint }), ...extra };
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function nowMs(now) {
  const value = Number(typeof now === 'function' ? now() : now);
  return Number.isFinite(value) && value > 0 ? value : Date.now();
}

function safeText(value, max = 80) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function detectMagic(bytes) {
  if (!bytes || bytes.length < 12) return '';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'webp';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'gif';
  return '';
}

/** P65-R8：文件魔数（能判的必须判；判不了返回 ''，由调用方按扩展名+首字节兜底）。 */
function detectFileMagic(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 8) return '';
  const image = detectMagic(bytes);
  if (image) return image;
  const ascii = (start, length) => bytes.subarray(start, start + length).toString('latin1');
  if (ascii(0, 5) === '%PDF-') return 'pdf';
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return 'zip';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && ascii(8, 4) === 'WAVE') return 'wav';
  if (ascii(4, 4) === 'ftyp') return 'mp4';
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  if (ascii(0, 3) === 'ID3') return 'mp3';
  // MPEG 音频帧同步：11111111 111xxxxx（无 ID3 的 mp3）。
  if (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3';
  // txt/md：前 512 字节没有 NUL 就按文本放行（无魔数可判）。
  if (!bytes.subarray(0, Math.min(512, bytes.length)).includes(0)) return 'text';
  return '';
}

function fileMagicOk(ext, bytes) {
  const type = FILE_TYPES[ext];
  if (!type) return false;
  const detected = detectFileMagic(bytes);
  if (!detected) return false;
  if (type.magic === 'text') return detected === 'text';
  if (type.magic === 'mp4') return detected === 'mp4';
  return detected === type.magic;
}

/** 文件上传的扩展名：显式 header 优先，其次由 mime 推断（两者都只认白名单）。 */
function fileExtOf(headers) {
  const explicit = String(headers['x-genzai-file-ext'] ?? '').trim().toLowerCase().replace(/^\./, '');
  if (explicit && FILE_TYPES[explicit]) return explicit;
  const mime = String(headers['x-genzai-mime'] ?? '').trim().toLowerCase();
  return EXT_BY_FILE_MIME[mime] || '';
}

function uploadAad({ label, sid, ctr, ts, mime, bytes }) {
  return utf8(`genzai-mobile/v1 ${label}\n${VERSION}\n${sid}\n${ctr}\n${ts}\n${mime}\n${bytes}`);
}

/**
 * @param {{config:object, store:object, log?:Function, now?:Function, random?:Function,
 *   onAction?:Function, maxImageBytes?:number, works?:object, maxWorksBytes?:number,
 *   petAssets?:object}} options
 *   `works` = P57-R10 createWorksReader()：只按 opaque id 解析作品媒体，调用方给不了路径。
 *   `petAssets` = P71-S10 createMobilePetAssetReader()：只按服务端自己 manifest 的条目 id 取手机桌宠素材。
 */
export function createMobileService(options = {}) {
  const { store } = options;
  if (!store || typeof store.loadServerIdentity !== 'function') {
    throw new TypeError('createMobileService 需要 R3 的 store');
  }
  const normalized = readMobileConfig(options.config ?? {});
  const config = normalized.config;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const random = typeof options.random === 'function' ? options.random : undefined;
  const onAction = typeof options.onAction === 'function' ? options.onAction : null;
  const works = options.works && typeof options.works.resolve === 'function' ? options.works : null;
  const petAssets = options.petAssets && typeof options.petAssets.resolve === 'function' ? options.petAssets : null;
  const maxImageBytes = Math.min(config.imageMaxBytes, Number(options.maxImageBytes) || config.imageMaxBytes);
  const maxWorksBytes = Math.max(0, Number(options.maxWorksBytes) || WORKS_MAX_BYTES);

  let identity = null;
  let handshake = null;
  let ticket = null;
  const sessions = new Map();
  const sseByDevice = new Map();
  /** 已取消的 deviceId → 过期时间（取消后设备记录已删，轮询仍要能回 CANCELLED）。 */
  const cancelledDevices = new Map();
  /** 已撤销 sid → 签名 notice（吊销后旧 sid 的 401 也要带通知；只留最近 128 条）。 */
  const sidNotices = new Map();

  function rememberSidNotice(session, notice) {
    if (!session || !notice) return;
    sidNotices.delete(session.sid);
    sidNotices.set(session.sid, notice);
    while (sidNotices.size > 128) sidNotices.delete(sidNotices.keys().next().value);
  }

  function noticeForSid(sid) {
    return sidNotices.get(String(sid ?? '')) ?? null;
  }

  function audit(event) {
    try { store.audit({ ...event, at: nowMs(now) }); } catch {}
  }

  // P57-R4：对端地址被拒只记「事件 + 结果」，不记 IP 原文；并做 60 秒节流，
  // 防止公网扫描器把 audit.jsonl（512KB 轮转）刷满。这里只计数，不改变拒绝逻辑。
  let peerRejectAuditAt = 0;
  let peerRejectCount = 0;
  function notePeerRejected(code = 'MOBILE_NOT_PRIVATE_PEER') {
    peerRejectCount += 1;
    const at = nowMs(now);
    if (at - peerRejectAuditAt < 60_000) return { ok: true, counted: true };
    peerRejectAuditAt = at;
    audit({ action: 'mobile-peer-reject', ok: false, code, meta: { count: peerRejectCount } });
    peerRejectCount = 0;
    return { ok: true };
  }

  function readDevices() {
    try {
      const result = store.readDevices();
      return result?.ok ? result.devices : [];
    } catch {
      return [];
    }
  }

  function deviceFor(deviceId) {
    const id = String(deviceId ?? '');
    return readDevices().find((device) => device.id === id) ?? null;
  }

  function publicIdentity() {
    if (!identity) return null;
    return {
      fingerprint: identity.fingerprint,
      storage: identity.storage,
      encrypted: identity.encrypted === true,
      hardened: identity.hardened === true,
    };
  }

  function ensureStarted() {
    if (handshake && identity) return { ok: true, identity: publicIdentity() };
    const loaded = store.loadServerIdentity();
    if (!loaded.ok) return loaded;
    identity = loaded.identity;
    let seed;
    try { seed = store.identitySeed(); } catch (error) {
      return fail('MOBILE_INTERNAL', '服务端身份不可用', '检查 Windows 用户/数据目录后重试');
    }
    handshake = createHandshakeServer({
      identitySeed: seed,
      getDevice: (deviceId) => deviceFor(deviceId),
      now,
      random,
    });
    const pruned = store.pruneOrphanPending({
      hasTicket: (device) => Boolean(ticket && ticket.deviceId === device.id && Number(ticket.expiresAt) > nowMs(now)),
    });
    return { ok: true, identity: publicIdentity(), pruned: pruned?.removed ?? [] };
  }

  function start() {
    return ensureStarted();
  }

  // ── 配对（内存票）─────────────────────────────────────────────────────

  function ticketPublic() {
    if (!ticket) return null;
    return {
      pairId: ticket.pairId,
      expiresAt: new Date(Number(ticket.expiresAt)).toISOString(),
      deviceId: ticket.deviceId || '',
    };
  }

  function createPairing() {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const at = nowMs(now);
    for (const [id, expiresAt] of cancelledDevices) {
      if (Number(expiresAt) <= at) cancelledDevices.delete(id);
    }
    const pairId = b64uEncode(randomBytes(16, random));
    const secret = b64uEncode(randomBytes(32, random));
    ticket = {
      pairId,
      secret,
      createdAt: at,
      expiresAt: at + config.pairingWindowSec * 1000,
      deviceId: '',
      pendingToken: '',
      used: false,
    };
    // 新码作废旧码：没有票的 pending 直接清掉（R8 页面会提示重新生成）。
    try {
      store.pruneOrphanPending({ hasTicket: (device) => Boolean(ticket && ticket.deviceId === device.id) });
    } catch {}
    audit({ action: 'pair-code', ok: true });
    return {
      ok: true,
      pairId,
      secret,
      expiresAt: ticket.expiresAt,
      pairingWindowSec: config.pairingWindowSec,
      fingerprint: identity?.fingerprint ?? '',
      serverEd25519Pub: identity?.publicKey ?? '',
    };
  }

  function pairCodeForDevice(device) {
    if (!ticket || !device?.ed25519Pub) return '';
    try {
      return pairCodeOf({
        pairId: ticket.pairId,
        pairSecret: ticket.secret,
        serverEd25519Pub: identity.publicKey,
        deviceId: device.id,
        deviceEd25519Pub: device.ed25519Pub,
      });
    } catch {
      return '';
    }
  }

  function validatePairBody(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('MOBILE_ENVELOPE_MALFORMED', '配对请求格式不对', '重新扫码');
    if (Number(body.v) !== VERSION) return fail('MOBILE_VERSION');
    const pairId = String(body.pairId ?? '').trim();
    const pairSecret = String(body.pairSecret ?? '').trim();
    const deviceId = String(body.deviceId ?? '').trim();
    const ed25519Pub = String(body.ed25519Pub ?? '').trim();
    try {
      if (b64uDecode(pairId).length !== 16) throw new Error('pairId');
      if (b64uDecode(pairSecret).length !== 32) throw new Error('pairSecret');
      if (b64uDecode(deviceId).length !== 16) throw new Error('deviceId');
      if (b64uDecode(ed25519Pub).length !== 32) throw new Error('ed25519Pub');
    } catch {
      return fail('MOBILE_PAIR_SECRET', '配对内容不完整', '重新扫码');
    }
    return {
      ok: true,
      pairId,
      pairSecret,
      deviceId,
      ed25519Pub,
      deviceName: normalizeDeviceName(body.deviceName),
      ua: sanitizeUa(body.ua),
    };
  }

  function pairRequest(body) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const checked = validatePairBody(body);
    if (!checked.ok) {
      audit({ action: 'pair', ok: false, code: checked.code, deviceId: safeText(body?.deviceId, 64) });
      return checked;
    }
    const at = nowMs(now);
    if (!ticket || ticket.pairId !== checked.pairId) {
      audit({ action: 'pair', ok: false, code: 'MOBILE_PAIR_NOT_FOUND', deviceId: checked.deviceId });
      return fail('MOBILE_PAIR_NOT_FOUND', '配对码不对', '在电脑上重新生成一个');
    }
    if (Number(ticket.expiresAt) <= at) {
      ticket = null;
      audit({ action: 'pair', ok: false, code: 'MOBILE_PAIR_EXPIRED', deviceId: checked.deviceId });
      return fail('MOBILE_PAIR_EXPIRED', '配对码过期了', '让电脑重新生成');
    }
    if (ticket.used && ticket.deviceId && ticket.deviceId !== checked.deviceId) {
      audit({ action: 'pair', ok: false, code: 'MOBILE_PAIR_USED', deviceId: checked.deviceId });
      return fail('MOBILE_PAIR_USED', '这个码用过了', '重新生成一个');
    }
    if (!pairSecretMatches(checked.pairSecret, ticket.secret)) {
      audit({ action: 'pair', ok: false, code: 'MOBILE_PAIR_SECRET', deviceId: checked.deviceId });
      return fail('MOBILE_PAIR_SECRET', '扫码内容不完整', '重新扫一次');
    }
    // P56-R11：同一张票、同一个 deviceId 不允许换公钥。MITM 截获 pairSecret 后把 ed25519Pub
    // 换成自己的公钥再重放，是"配对引导 MITM"；两端的 6 位码会不同，但这里再堵一层：
    // 第一次提交后公钥已落盘，后续只接受同一把公钥（设备重试幂等），不覆盖。
    if (ticket.used && ticket.deviceId === checked.deviceId) {
      const existing = deviceFor(checked.deviceId);
      const existingPub = String(existing?.ed25519Pub ?? '');
      if (existing && existing.state === 'pending' && existingPub && existingPub !== checked.ed25519Pub) {
        audit({ action: 'pair', ok: false, code: 'MOBILE_PAIR_SECRET', deviceId: checked.deviceId, note: '设备公钥被替换' });
        return fail('MOBILE_PAIR_SECRET', '设备公钥和第一次提交的不一致', '在电脑上取消后重新扫码');
      }
    }
    const added = store.addDevice({
      id: checked.deviceId,
      name: checked.deviceName,
      ed25519Pub: checked.ed25519Pub,
      state: 'pending',
      pairId: checked.pairId,
      pendingUntil: Number(ticket.expiresAt),
      ua: checked.ua,
      createdAt: new Date(at).toISOString(),
    });
    if (!added.ok) {
      audit({ action: 'pair', ok: false, code: added.code, deviceId: checked.deviceId });
      return added;
    }
    ticket.deviceId = checked.deviceId;
    ticket.used = true;
    ticket.pendingToken = b64uEncode(randomBytes(32, random));
    const pairCode = pairCodeForDevice(added.device);
    audit({ action: 'pair', ok: true, deviceId: checked.deviceId });
    return {
      ok: true,
      reply: {
        v: VERSION,
        ok: true,
        pending: true,
        pairCode,
        pendingToken: ticket.pendingToken,
        pairExpiresAt: new Date(Number(ticket.expiresAt)).toISOString(),
        serverTime: at,
        deviceId: checked.deviceId,
        serverEd25519Pub: identity.publicKey,
        fingerprint: identity.fingerprint,
        gatewayName: 'GENZAI',
        maxImageBytes,
        pollAfterMs: 1500,
      },
    };
  }

  function pairStatus(body) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('MOBILE_ENVELOPE_MALFORMED', '状态请求格式不对', '重新扫码');
    if (Number(body.v) !== VERSION) return fail('MOBILE_VERSION');
    const deviceId = String(body.deviceId ?? '').trim();
    const token = String(body.pendingToken ?? '').trim();
    if (!deviceId) return fail('MOBILE_PAIR_NOT_FOUND', '配对不存在', '重新扫码');
    const device = deviceFor(deviceId);
    if (!device) {
      const cancelledUntil = cancelledDevices.get(deviceId);
      if (cancelledUntil && cancelledUntil > nowMs(now)) {
        return fail('MOBILE_PAIR_CANCELLED', '电脑上取消了配对', '重新生成一个码');
      }
      if (cancelledUntil) cancelledDevices.delete(deviceId);
      return fail('MOBILE_PAIR_NOT_FOUND', '配对不存在', '在电脑上重新生成一个');
    }
    if (Number(device.revokedAt) > 0) {
      const notice = noticeFor(device);
      return fail('MOBILE_DEVICE_REVOKED', '这台设备已被移出', '在电脑上重新配对', notice ? { notice } : {});
    }
    if (device.state === 'active') {
      return {
        ok: true,
        reply: {
          v: VERSION, ok: true, state: 'active', confirmed: true,
          device: { id: device.id, name: device.name },
          serverEd25519Pub: identity.publicKey,
          fingerprint: identity.fingerprint,
          serverTime: nowMs(now),
        },
      };
    }
    if (!ticket || ticket.deviceId !== deviceId) {
      const expired = Number(device.pendingUntil) > 0 && Number(device.pendingUntil) <= nowMs(now);
      return fail(expired ? 'MOBILE_PAIR_EXPIRED' : 'MOBILE_PAIR_CANCELLED',
        expired ? '配对码过期了' : '电脑上取消了配对',
        expired ? '让电脑重新生成' : '重新生成一个码');
    }
    if (!token || !constantTimeEqual(token, ticket.pendingToken)) {
      return fail('MOBILE_PAIR_TOKEN', '配对凭据不对', '重新扫码配对');
    }
    if (Number(ticket.expiresAt) <= nowMs(now) || Number(device.pendingUntil) <= nowMs(now)) {
      return fail('MOBILE_PAIR_EXPIRED', '配对码过期了', '让电脑重新生成');
    }
    return {
      ok: true,
      reply: {
        v: VERSION, ok: true, state: 'pending',
        pairCode: pairCodeForDevice(device),
        expiresAt: new Date(Number(ticket.expiresAt)).toISOString(),
        serverTime: nowMs(now),
      },
    };
  }

  function listPending() {
    const at = nowMs(now);
    return readDevices()
      .filter((device) => device.state === 'pending' && !device.revokedAt)
      .map((device) => {
        const hasTicket = Boolean(ticket && ticket.deviceId === device.id);
        return {
          id: device.id,
          name: device.name,
          createdAt: device.createdAt,
          pendingUntil: Number(device.pendingUntil) || 0,
          expiresAt: Number(device.pendingUntil) ? new Date(Number(device.pendingUntil)).toISOString() : '',
          expired: Number(device.pendingUntil) > 0 && Number(device.pendingUntil) <= at,
          hasTicket,
          pairCode: hasTicket ? pairCodeForDevice(device) : '',
        };
      });
  }

  function confirmPairing(deviceId) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const result = store.confirmDevice(String(deviceId ?? ''));
    if (result.ok && ticket && ticket.deviceId === String(deviceId ?? '')) ticket = null;
    if (result.ok) cancelledDevices.delete(String(deviceId ?? ''));
    audit({
      action: 'pair-confirm',
      ok: result.ok === true,
      code: result.ok ? '' : result.code,
      deviceId: safeText(deviceId, 64),
    });
    return result;
  }

  function cancelPairing(deviceId) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const result = store.cancelPending(String(deviceId ?? ''));
    if (result.ok && ticket && ticket.deviceId === String(deviceId ?? '')) ticket = null;
    if (result.ok) {
      cancelledDevices.set(String(deviceId ?? ''), nowMs(now) + config.pairingWindowSec * 1000);
      while (cancelledDevices.size > 64) cancelledDevices.delete(cancelledDevices.keys().next().value);
    }
    audit({
      action: 'pair-cancel',
      ok: result.ok === true,
      code: result.ok ? '' : result.code,
      deviceId: safeText(deviceId, 64),
    });
    return result;
  }

  // ── 会话 / SSE ─────────────────────────────────────────────────────────

  function writeFrame(session, frame) {
    const res = session?.sse?.res;
    if (!res || res.writableEnded || res.destroyed) return false;
    try {
      res.write(frame);
      session.sse.lastEventAt = nowMs(now);
      return true;
    } catch {
      return false;
    }
  }

  function endSse(session, frame = '') {
    const state = session?.sse;
    if (!state) return;
    if (frame) {
      try { state.res.write(frame); } catch {}
    }
    try { state.res.end(); } catch {}
    session.sse = null;
    if (sseByDevice.get(session.deviceId) === session) sseByDevice.delete(session.deviceId);
  }

  function closeSession(session, { frame = '', auditAction = 'mobile-session', code = '' } = {}) {
    if (!session || session.closed) return;
    session.closed = true;
    sessions.delete(session.sid);
    endSse(session, frame);
    if (code) audit({ action: auditAction, ok: false, code, deviceId: session.deviceId });
  }

  function expireSession(session) {
    if (!session || session.closed) return;
    closeSession(session, { frame: expiredFrame(), auditAction: 'mobile-rekey', code: 'MOBILE_SESSION_EXPIRED' });
  }

  function getSession(sid) {
    const value = String(sid ?? '');
    if (!value) return fail('MOBILE_SID_UNKNOWN', '会话不存在', '重新连接');
    const session = sessions.get(value);
    if (!session || session.closed) return fail('MOBILE_SID_UNKNOWN', '会话不存在', '重新连接');
    if (Number(nowMs(now)) >= Number(session.expiresAt)) {
      expireSession(session);
      return fail('MOBILE_SID_UNKNOWN', '会话已过期', '会自动重连');
    }
    return { ok: true, session };
  }

  function streamSession(sid, token) {
    const found = getSession(sid);
    if (!found.ok) return found;
    if (!constantTimeEqual(String(token ?? ''), found.session.streamToken)) {
      return fail('MOBILE_SID_UNKNOWN', '会话凭据不对', '重新连接');
    }
    const device = deviceFor(found.session.deviceId);
    if (!device) return fail('MOBILE_DEVICE_UNKNOWN', '设备不存在', '重新配对');
    if (Number(device.revokedAt) > 0) {
      const notice = noticeFor(device);
      return fail('MOBILE_DEVICE_REVOKED', '这台设备已被移出', '在电脑上重新配对', notice ? { notice } : {});
    }
    return { ok: true, session: found.session, device };
  }

  function attachSse(session, res) {
    // P56-R11：同一设备只保留一条 SSE。旧实现只在“旧会话不是当前对象”时关闭旧连接；
    // 用同一个 sid 重开一条时旧连接既没关也没人引用（泄漏，最多可占满 32 个连接名额）。
    // 现在无论旧连接属于同一会话还是旧会话，都先发 expired 并结束。
    const old = sseByDevice.get(session.deviceId);
    if (old?.sse) endSse(old, expiredFrame());
    session.sse = { res, lastEventAt: nowMs(now) };
    sseByDevice.set(session.deviceId, session);
    writeFrame(session, readyFrame(session.sid, nowMs(now)));
    return { ok: true };
  }

  function detachSse(session, res) {
    if (!session?.sse) return;
    // P56-R11：旧连接的 close 事件可能晚于新连接 attach 到达；只允许"当前这条"被 detach，
    // 否则会把刚建立的新 SSE 状态清掉（心跳/撤销帧再也发不出去）。
    if (res && session.sse.res !== res) return;
    session.sse = null;
    if (sseByDevice.get(session.deviceId) === session) sseByDevice.delete(session.deviceId);
  }

  /** P56-R5：在线设备（协议：SSE 连接即在线）。离线设备不在这里，靠手机端 `sync` 补。 */
  function onlineDevices() {
    const ids = [];
    for (const [deviceId, session] of sseByDevice) {
      if (session && session.closed !== true && session.sse) ids.push(String(deviceId));
    }
    return ids;
  }

  /**
   * P56-R5：把一条动作扇出到所有**在线**设备（每会话独立 s2c 串行队列 + SSE）。
   * 发送方也在内（手机按记录 id 去重）；离线设备不补（下次 `sync` 按 console-log 游标补）。
   * 单个设备失败不影响其它设备，也不抛出（扇出是尽力而为）。
   * @param {object} payload 明文动作体，例如 `{action:'record', record}`
   * @returns {Promise<{ok:true, delivered:string[], failed:string[]}>}
   */
  async function broadcast(payload) {
    const delivered = [];
    const failed = [];
    const targets = [...sseByDevice.entries()]
      .filter(([, session]) => Boolean(session) && session.closed !== true && session.sse);
    await Promise.all(targets.map(async ([deviceId, session]) => {
      try {
        const envelope = await sealReply(session, payload);
        if (writeFrame(session, envelopeFrame(envelope))) delivered.push(String(deviceId));
        else failed.push(String(deviceId));
      } catch {
        failed.push(String(deviceId));
      }
    }));
    return { ok: true, delivered, failed };
  }

  function heartbeat() {
    const at = nowMs(now);
    for (const session of [...sseByDevice.values()]) {
      if (!session.sse) continue;
      const idle = at - Number(session.sse.lastEventAt ?? at);
      if (idle > SSE_IDLE_MS) {
        endSse(session);
        continue;
      }
      if (idle >= HEARTBEAT_MS) writeFrame(session, heartbeatFrame(at));
    }
  }

  function sweep() {
    heartbeat();
    const at = nowMs(now);
    for (const session of [...sessions.values()]) {
      if (session.closed) continue;
      const messages = Math.max(Number(session.c2sCount) || 0, Number(session.s2cCount) || 0);
      if (Number(at) >= Number(session.expiresAt) || messages >= Number(session.maxMessages)) {
        expireSession(session);
      }
    }
  }

  function handleHello(body) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('MOBILE_ENVELOPE_MALFORMED', '握手格式不对', '重试一次');
    if (Number(body.v) !== VERSION) return fail('MOBILE_VERSION');
    const deviceId = String(body.deviceId ?? '').trim();
    const device = deviceFor(deviceId);
    if (!device) return fail('MOBILE_DEVICE_UNKNOWN', '这台设备没配对', '重新扫码配对');
    if (Number(device.revokedAt) > 0) {
      const notice = noticeFor(device);
      return fail('MOBILE_DEVICE_REVOKED', '这台设备已被移出', '在电脑上重新配对', notice ? { notice } : {});
    }
    if (device.state === 'pending') return fail('MOBILE_PAIR_PENDING', '还在等电脑确认', '在电脑上点「确认配对」后会自动继续');
    const result = handshake.handleHello(body);
    if (!result.ok) return result;
    return { ok: true, reply: result.reply };
  }

  function handleFinish(body) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('MOBILE_ENVELOPE_MALFORMED', '握手格式不对', '重试一次');
    const result = handshake.handleFinish(body);
    if (!result.ok) return result;
    const deviceId = String(result.session.deviceId ?? '');
    const touched = store.touchDevice(deviceId, { now: nowMs(now) });
    if (!touched.ok) {
      audit({ action: 'mobile-session', ok: false, code: touched.code, deviceId });
      return touched;
    }
    // 同一设备重新握手：旧会话立即失效（避免两个 sid 同时活着）。
    for (const old of [...sessions.values()]) {
      if (old.deviceId === deviceId) closeSession(old, { frame: expiredFrame(), auditAction: 'mobile-rekey', code: 'MOBILE_SESSION_REPLACED' });
    }
    const session = {
      ...result.session,
      c2sWindow: createReplayWindow(),
      sendCtr: 0,
      sendQueue: Promise.resolve(),
      c2sCount: 0,
      s2cCount: 0,
      sse: null,
      closed: false,
      deviceName: touched.device?.name ?? '',
      maxMessages: Number(result.session.maxMessages) || MAX_MESSAGES,
      expiresAt: Number(result.session.expiresAt) || (nowMs(now) + REKEY_AFTER_MS),
    };
    sessions.set(session.sid, session);
    audit({ action: 'mobile-session', ok: true, deviceId });
    return {
      ok: true,
      session,
      reply: { ...result.reply, device: { id: deviceId, name: touched.device?.name ?? '' } },
    };
  }

  function receive(session, envelope) {
    const result = receiveEnvelope(envelope, {
      key: session.keys.c2sKey,
      sid: session.sid,
      dir: 'c2s',
      window: session.c2sWindow,
      now: nowMs(now),
    });
    if (!result.ok) {
      if (FATAL_RECEIVE.has(result.code)) closeSession(session, { code: result.code, auditAction: 'mobile-envelope' });
      return result;
    }
    session.c2sCount += 1;
    return result;
  }

  function queueS2c(session, build) {
    const run = session.sendQueue.then(() => {
      if (session.closed) {
        const error = new Error('会话已关闭');
        error.code = 'MOBILE_SID_UNKNOWN';
        throw error;
      }
      const ctr = session.sendCtr + 1;
      session.sendCtr = ctr;
      session.s2cCount += 1;
      return build(ctr, nowMs(now));
    });
    session.sendQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  function sealReply(session, payload) {
    return queueS2c(session, (ctr, ts) => sealEnvelope({
      sid: session.sid, dir: 's2c', ctr, ts, key: session.keys.s2cKey, payload,
    }));
  }

  function rawReply(session, { mime, imageId, data }) {
    return queueS2c(session, (ctr, ts) => {
      const bytes = data.length;
      const key = session.keys.s2cKey;
      const aad = uploadAad({ label: 'download', sid: session.sid, ctr, ts, mime, bytes });
      const body = aeadEncrypt(key, envelopeNonce('s2c', ctr), aad, data);
      return { ctr, ts, mime, bytes, imageId, body };
    });
  }

  async function handleAction(session, payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail('MOBILE_ENVELOPE_MALFORMED', '消息格式不对', '重连一次');
    }
    const action = String(payload.action ?? '');
    if (onAction) {
      const result = await onAction({ action, payload, session, service });
      if (result?.ok === false) return result;
      return { ok: true, payload: result?.payload ?? result };
    }
    if (action === 'status') {
      return { ok: true, payload: { action: 'status', ...status() } };
    }
    if (action === 'sync') {
      return {
        ok: true,
        payload: {
          action: 'sync',
          since: safeText(payload.since, 128),
          records: [],
          placeholder: true,
        },
      };
    }
    return fail('MOBILE_ACTION_UNKNOWN', '不认识的操作', '');
  }

  async function actionErrorEnvelope(session, error) {
    return sealReply(session, {
      action: 'error',
      code: error.code,
      error: error.error,
      hint: error.hint,
    });
  }

  function upload(session, headers, body, { kind = 'image' } = {}) {
    if (!Buffer.isBuffer(body) || body.length === 0) return fail('MOBILE_ENVELOPE_MALFORMED', '上传内容为空', '重试一次');
    const sid = String(headers['x-genzai-sid'] ?? '');
    if (!constantTimeEqual(sid, session.sid)) return fail('MOBILE_SID_UNKNOWN', '会话不存在', '重新连接');
    const ctr = Number(headers['x-genzai-ctr']);
    const ts = Number(headers['x-genzai-ts']);
    const mime = String(headers['x-genzai-mime'] ?? '').trim().toLowerCase();
    const bytes = Number(headers['x-genzai-bytes']);
    const imageId = String(headers['x-genzai-image-id'] ?? '').trim();
    const isFile = kind === 'file';
    const ext = isFile ? fileExtOf(headers) : '';
    const type = isFile ? null : IMAGE_TYPES[mime];
    // P65-R16：文件上传失败也写一条审计（只记错误码/大小/扩展名；不记文件名/路径）。
    // 受网关每设备 10 次/分钟写限流约束，不会被刷爆 audit.jsonl。
    const auditRejected = (code) => {
      if (!isFile) return;
      audit({
        action: 'upload-file',
        ok: false,
        code: String(code || 'MOBILE_UPLOAD_TYPE'),
        deviceId: session.deviceId,
        meta: {
          ...(Number.isSafeInteger(bytes) && bytes > 0 ? { bytes } : {}),
          ...(ext ? { type: ext } : {}),
        },
      });
    };
    if (isFile && !ext) {
      auditRejected('MOBILE_UPLOAD_TYPE');
      return fail('MOBILE_UPLOAD_TYPE', '文件类型不支持', '只支持 pdf/txt/md/zip/office 文档/图片/音视频');
    }
    if (!isFile && !type) return fail('MOBILE_UPLOAD_TYPE', '图片类型不支持', '只支持 jpg/png/webp/gif');
    if (!Number.isSafeInteger(ctr) || ctr < 1) return fail('MOBILE_ENVELOPE_MALFORMED', '上传序号不对', '重试一次');
    if (!Number.isSafeInteger(ts) || Math.abs(nowMs(now) - ts) > 120_000) return fail('MOBILE_CLOCK_SKEW');
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > (isFile ? MAX_FILE_BYTES : maxImageBytes)) {
      auditRejected('MOBILE_UPLOAD_TOO_LARGE');
      return fail('MOBILE_UPLOAD_TOO_LARGE', isFile ? '文件太大' : '图片太大', isFile ? '最多 20MB' : '换一张小一点的图片');
    }
    if (body.length !== bytes + 16) {
      auditRejected('MOBILE_ENVELOPE_MALFORMED');
      return fail('MOBILE_ENVELOPE_MALFORMED', '上传密文长度不对', '重试一次');
    }
    const pre = session.c2sWindow.check(ctr);
    if (!pre.ok) {
      if (FATAL_UPLOAD.has(pre.code)) closeSession(session, { code: pre.code, auditAction: 'mobile-envelope' });
      return pre;
    }
    let plain;
    try {
      plain = aeadDecrypt(session.keys.c2sKey, envelopeNonce('c2s', ctr), uploadAad({
        label: 'upload', sid: session.sid, ctr, ts, mime, bytes,
      }), body);
    } catch {
      closeSession(session, { code: 'MOBILE_DECRYPT_FAILED', auditAction: 'mobile-envelope' });
      return fail('MOBILE_DECRYPT_FAILED', '解密失败', '重连一次');
    }
    session.c2sWindow.commit(ctr);
    session.c2sCount += 1;
    if (plain.length !== bytes) {
      auditRejected('MOBILE_ENVELOPE_MALFORMED');
      return fail('MOBILE_ENVELOPE_MALFORMED', '文件长度不对', '重试一次');
    }
    if (isFile) {
      const buffer = Buffer.from(plain);
      if (!fileMagicOk(ext, buffer)) {
        auditRejected('MOBILE_UPLOAD_MAGIC');
        return fail('MOBILE_UPLOAD_MAGIC', '文件内容不对', '换一个文件；扩展名和内容要一致');
      }
      const writtenFile = store.writeUpload({ imageId, ext, bytes: plain, at: nowMs(now), kind: 'file' });
      if (!writtenFile.ok) {
        auditRejected(writtenFile.code || 'MOBILE_INTERNAL');
        return writtenFile;
      }
      // 审计只记动作/结果/大小/类型（不记文件名与路径）。
      audit({ action: 'upload-file', ok: true, deviceId: session.deviceId, meta: { bytes, type: ext } });
      return { ok: true, kind: 'file', image: { id: writtenFile.image.id, mime: MIME_BY_FILE_EXT[ext] || mime, bytes: writtenFile.image.bytes } };
    }
    if (detectMagic(plain) !== type.magic) return fail('MOBILE_UPLOAD_MAGIC', '图片内容不对', '换一张图');
    const written = store.writeUpload({ imageId, ext: type.ext, bytes: plain, at: nowMs(now) });
    if (!written.ok) return written;
    audit({ action: 'upload', ok: true, deviceId: session.deviceId, meta: { bytes } });
    return { ok: true, kind: 'image', image: written.image };
  }

  function download(session, payload) {
    // P71-S10 R41：手机桌宠素材包。只认服务端自己 manifest 里的条目 id（payload.petAsset），不信任客户端路径/manifest；
    // 读取器每次校验 size/sha256；权限仍走本函数的设备会话/信封/限流，审计只记 id+字节数，不记文件路径。
    const petAssetId = String(payload?.petAsset ?? '').trim();
    if (petAssetId) {
      if (!petAssets) return fail('PET_ASSETS_MISSING', '电脑上的手机素材包还没生成', '在电脑上重新生成手机素材包后再试');
      const found = petAssets.resolve(petAssetId);
      if (!found || found.ok !== true) {
        return fail(
          String(found?.code || 'PET_ASSET_NOT_FOUND').slice(0, 40),
          String(found?.error || '素材不存在'),
          String(found?.hint || ''),
        );
      }
      if (!Buffer.isBuffer(found.data) || !found.data.length || found.data.length > PET_ASSET_MAX_FILE_BYTES) {
        return fail('PET_ASSET_CORRUPT', '素材校验没通过', '在电脑上重新生成手机素材包后再试');
      }
      if (!['video/webm', 'image/png', 'application/json'].includes(String(found.mime ?? ''))) {
        return fail('PET_ASSET_CORRUPT', '素材类型不支持', '在电脑上重新生成手机素材包后再试');
      }
      audit({
        action: 'pet-asset-download', ok: true, deviceId: session.deviceId,
        meta: { asset: String(found.id || petAssetId).slice(0, 48), bytes: found.data.length },
      });
      return { ok: true, raw: { mime: found.mime, imageId: String(found.id || petAssetId), data: found.data } };
    }
    // P57-R10：作品媒体只认服务端生成的 opaque id（works.list 里给），不接受路径。
    const worksId = String(payload?.worksId ?? '').trim();
    if (worksId) {
      if (!works) return fail('MOBILE_WORKS_NOT_FOUND', '作品不在了', '刷新作品页再试');
      const found = works.resolve(worksId);
      if (!found.ok) return found;
      let data;
      try { data = fs.readFileSync(found.file); } catch { return fail('MOBILE_WORKS_NOT_FOUND', '这件作品不在了', '刷新作品页再试'); }
      if (!data.length) return fail('MOBILE_WORKS_NOT_FOUND', '这件作品是空的', '刷新作品页再试');
      if (data.length > maxWorksBytes) return fail('MOBILE_UPLOAD_TOO_LARGE', '这个文件太大', '换一件看');
      audit({ action: 'works-download', ok: true, deviceId: session.deviceId, meta: { type: safeText(found.type, 10), bytes: data.length } });
      return { ok: true, raw: { mime: found.mime, imageId: worksId, data } };
    }
    const id = String(payload?.id ?? '').trim();
    if (!id) return fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', '');
    const found = store.findImage(id, { scope: 'any' });
    if (!found.ok) return found;
    let data;
    try { data = fs.readFileSync(found.file); } catch { return fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件不在了', ''); }
    if (data.length > maxImageBytes) return fail('MOBILE_UPLOAD_TOO_LARGE', '图片太大', '');
    return { ok: true, raw: { mime: found.mime, imageId: id, data } };
  }

  // ── P56-R6b：她 → 手机（outbox）────────────────────────────────────────

  /** 扩展名 → mime（只这四种；与协议 §11.1 / store MIME_BY_EXT 一致）。 */
  const OUTBOX_MIME_BY_EXT = Object.freeze({
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  });

  function readHead(file) {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(16);
      const read = fs.readSync(fd, head, 0, 16, 0);
      return head.subarray(0, read);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  }

  /**
   * P56-R6b：把一件「命令产物」复制进 `<数据根>/mobile/outbox/<imageId>/<imageId>.<ext>`，
   * 返回可下发的图片元数据。**不直接广播**：调用方（lib/index.js 的 deliver）负责写记录 + 扇出。
   *
   * 四道锁（与 QQ 交付同一口径，见 docs/P41-PLAN §3.3）：
   *   ① 类型白名单（只图片）；② 大小上限；③ 敏感路径/文件名；④ 真实文件 + 图片魔数。
   *   路径是否属于「命令产物目录」由调用链上游的 owner-delivery-store（listPending 的 roots）保证。
   *
   * @param {{file:string, mime?:string, bytes?:number, caption?:string, itemId?:string}} input
   * @returns {{ok:true, image:{id:string,mime:string,bytes:number}, file:string}|{ok:false, code:string, error:string, hint:string}}
   */
  function sendImageToDevices({ file = '', mime = '', bytes = 0, caption = '', itemId = '' } = {}) {
    const target = String(file ?? '').trim();
    if (!target) return fail('MOBILE_DOWNLOAD_NOT_FOUND', '没有可发的文件', '先 home_mobile_send(action="list") 看成品');
    let real = '';
    let stat = null;
    try {
      stat = fs.statSync(target);
      if (!stat.isFile()) return fail('MOBILE_DOWNLOAD_NOT_FOUND', '这个路径不是文件', '');
      real = fs.realpathSync(target);
    } catch {
      return fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件已不在（可能被移动/删除）', '重新做一份再发');
    }
    if (!stat.size) return fail('MOBILE_DOWNLOAD_NOT_FOUND', '文件是空的', '重新做一份再发');
    if (isSensitivePath(real)) {
      return fail('MOBILE_PATH_DENIED', '这个位置属于配置/凭据，不允许发送', '');
    }
    const name = path.basename(real);
    if (hasSensitiveName(name)) {
      return fail('MOBILE_PATH_DENIED', '文件名疑似包含令牌/凭据', '改个名字再发');
    }
    const type = checkType(name);
    if (!type.ok) return fail('MOBILE_UPLOAD_TYPE', String(type.error || '这个类型不能发'), '只发图片');
    if (type.kind !== 'image') return fail('MOBILE_UPLOAD_TYPE', '手机端只发图片', '');
    const extMime = OUTBOX_MIME_BY_EXT[String(type.ext ?? '').toLowerCase()] || '';
    if (!extMime) return fail('MOBILE_UPLOAD_TYPE', '图片类型不支持', '只支持 jpg/png/webp/gif');
    const declared = String(mime ?? '').trim().toLowerCase();
    if (declared && declared !== extMime) {
      return fail('MOBILE_UPLOAD_TYPE', '声明的图片类型和文件对不上', '重新选一张图');
    }
    // P57-R12：她→手机同样按 mobile.imageMaxBytes（默认 20MB、硬顶 24MB），不再单独钉 8MB。
    const size = checkSize(stat.size, 'image', { maxImageBytes });
    if (!size.ok) return fail('MOBILE_UPLOAD_TOO_LARGE', String(size.error || '图片太大'), '换一张小一点的图片');
    try {
      const head = readHead(real);
      if (!looksLikeImageHead(head)) return fail('MOBILE_UPLOAD_MAGIC', '文件内容不是有效图片', '换一张图');
    } catch {
      return fail('MOBILE_DOWNLOAD_NOT_FOUND', '图片读不出来', '重新做一份再发');
    }
    const imageId = b64uEncode(randomBytes(16, random));
    const created = store.createOutboxDir(imageId);
    if (!created.ok) return created;
    const outboxFile = path.join(created.dir, `${imageId}${type.ext}`);
    try {
      const tmp = path.join(created.dir, `.tmp-${process.pid}-${Date.now().toString(36)}`);
      fs.copyFileSync(real, tmp);
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, outboxFile);
      try { fs.chmodSync(outboxFile, 0o600); } catch {}
    } catch {
      return fail('MOBILE_INTERNAL', '保存图片失败', '稍后重试；一直失败请检查磁盘空间');
    }
    let outBytes = stat.size;
    try { outBytes = fs.statSync(outboxFile).size; } catch {}
    audit({ action: 'mobile-outbox', ok: true, meta: { bytes: outBytes, itemId: safeText(itemId, 80) } });
    return { ok: true, image: { id: imageId, mime: extMime, bytes: outBytes }, file: outboxFile };
  }

  // ── 撤销 / 状态 ────────────────────────────────────────────────────────

  function noticeFor(device) {
    if (!identity || !device?.revokedAt) return null;
    try {
      return buildRevokeNotice({
        identitySeed: store.identitySeed(),
        deviceId: device.id,
        revokedAt: Number(device.revokedAt),
        ts: nowMs(now),
      });
    } catch {
      return null;
    }
  }

  function killDeviceSessions(deviceId, notice) {
    for (const session of [...sessions.values()]) {
      if (session.deviceId !== deviceId) continue;
      rememberSidNotice(session, notice);
      closeSession(session, { frame: notice ? revokedFrame(notice) : '', auditAction: 'mobile-revoke', code: 'MOBILE_DEVICE_REVOKED' });
    }
  }

  function revokeDevice(deviceId) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const result = store.revokeDevice(String(deviceId ?? ''), { now: nowMs(now) });
    if (!result.ok) {
      audit({ action: 'mobile-revoke', ok: false, code: result.code, deviceId: safeText(deviceId, 64) });
      return result;
    }
    const notice = noticeFor(result.device);
    killDeviceSessions(String(deviceId ?? ''), notice);
    audit({ action: 'mobile-revoke', ok: true, deviceId: safeText(deviceId, 64) });
    return { ok: true, already: result.already === true, notice };
  }

  /** P57-R15：设备改名（只改显示名；不换钥匙、不踢会话）。 */
  function renameDevice(deviceId, name) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const result = store.renameDevice(String(deviceId ?? ''), name, { now: nowMs(now) });
    if (!result.ok) {
      audit({ action: 'mobile-rename', ok: false, code: result.code, deviceId: safeText(deviceId, 64) });
      return result;
    }
    audit({ action: 'mobile-rename', ok: true, deviceId: safeText(deviceId, 64) });
    return { ok: true, already: result.already === true, device: result.device };
  }

  function revokeAll() {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const result = store.revokeAll({ now: nowMs(now) });
    if (!result.ok) return result;
    const notices = [];
    for (const id of result.removed ?? []) {
      const device = deviceFor(id);
      const notice = device ? noticeFor(device) : null;
      if (notice) notices.push(notice);
      killDeviceSessions(id, notice);
    }
    audit({ action: 'mobile-revoke-all', ok: true, meta: { count: notices.length } });
    return { ok: true, removed: result.removed ?? [], notices };
  }

  /**
   * P60-R3（P3-1）：彻底移除一台已撤销的设备（写前备份；store 层只认 revokedAt>0）。
   * 撤销时会话已经关掉，这里不再发通知，只清墓碑行 + 写一条审计。
   */
  function removeDevice(deviceId) {
    const ensured = ensureStarted();
    if (!ensured.ok) return ensured;
    const result = store.removeDevice(String(deviceId ?? ''), { now: nowMs(now) });
    if (!result.ok) {
      audit({ action: 'mobile-remove', ok: false, code: result.code, deviceId: safeText(deviceId, 64) });
      return result;
    }
    audit({ action: 'mobile-remove', ok: true, deviceId: safeText(deviceId, 64) });
    return { ok: true, removed: result.removed, counts: result.counts };
  }

  function status() {
    if (!identity) {
      try {
        const loaded = store.loadServerIdentity({ create: false });
        if (loaded.ok) identity = loaded.identity;
      } catch {}
    }
    const devices = readDevices();
    const active = devices.filter((device) => device.state === 'active' && !device.revokedAt).length;
    const pending = devices.filter((device) => device.state === 'pending' && !device.revokedAt).length;
    const revoked = devices.filter((device) => Number(device.revokedAt) > 0).length;
    return {
      enabled: config.enabled === true,
      port: config.port,
      bindHost: config.bindHost,
      gatewayMode: gatewayModeOf(config),
      remote: {
        enabled: config.remote?.enabled === true,
        allowTailnet: config.remote?.allowTailnet !== false,
      },
      identity: publicIdentity(),
      devices: { active, pending, revoked, total: devices.length },
      pending: listPending(),
      sessions: sessions.size,
      sse: sseByDevice.size,
      ticket: ticketPublic(),
      lastError: '',
    };
  }

  function dispose() {
    ticket = null;
    for (const session of [...sessions.values()]) closeSession(session, { frame: '', code: '' });
    sessions.clear();
    for (const session of [...sseByDevice.values()]) endSse(session);
    sseByDevice.clear();
    sidNotices.clear();
    cancelledDevices.clear();
    handshake = null;
    identity = null;
  }

  const service = {
    config,
    start,
    ensureStarted,
    createPairing,
    pairRequest,
    pairStatus,
    listPending,
    confirmPairing,
    cancelPairing,
    renameDevice,
    revokeDevice,
    revokeAll,
    removeDevice,
    handleHello,
    handleFinish,
    getSession,
    streamSession,
    noticeForSid,
    deviceFor,
    noticeForDevice: (deviceId) => {
      const device = deviceFor(deviceId);
      return device ? noticeFor(device) : null;
    },
    receive,
    sealReply,
    rawReply,
    handleAction,
    actionErrorEnvelope,
    upload,
    download,
    sendImageToDevices,
    attachSse,
    detachSse,
    onlineDevices,
    broadcast,
    heartbeat,
    sweep,
    notePeerRejected,
    status,
    dispose,
    get identity() { return identity; },
    get ticket() { return ticket ? clone(ticketPublic()) : null; },
  };
  return service;
}

export { IMAGE_TYPES, FILE_TYPES, MAX_FILE_BYTES, detectMagic, detectFileMagic, fileMagicOk };
