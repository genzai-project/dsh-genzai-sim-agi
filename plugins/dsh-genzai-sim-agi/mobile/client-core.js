/**
 * @file mobile/client-core.js
 * @role P56-R9 手机 PWA 纯逻辑（无 DOM、无 import）：上传 AAD、计数器、配对核对、错误分类、退避、诊断。
 * @exports PROTOCOL_VERSION, APP_VERSION, MESSAGE_MAX_CHARS, PAIR_POLL_MS, UPLOAD_MIMES,
 *          UPLOAD_DEFAULT_MAX_BYTES, UPLOAD_MAX_BYTES, IMAGE_LONG_EDGE_LIMIT, IMAGE_COMPRESS_MIME,
 *          IMAGE_COMPRESS_BACKGROUND, IMAGE_SOURCE_MAX_BYTES, IMAGE_COMPRESS_QUALITIES,
 *          IMAGE_COMPRESS_SCALES, decideImageSend, planImageCompression,
 *          WORKS_MIMES, WORKS_MAX_BYTES,
 *          uploadAad, downloadAad, openDownloadBody, createCounter, verifyPairReply, verifyPairActive,
 *          classifyErrorBody, retryDecisionFor, backoffDelay, resumePlan, formatDiagnostics, isStrongCode
 * @deps 无（browser PWA 与 Node 测试共用；noble/共享模块由调用方注入）
 * @note 这个文件**不 import 任何东西**：浏览器用 <script type="module"> 加载，Node 测试直接 import；
 *       所有密码学操作都由 app.js 传入共享模块的结果（fingerprintOf 等），这里只做形状/一致性判断。
 * @ai 改这里前：① 上传 AAD 必须与服务端 mobile-service.js 的 uploadAad 逐字节一致；
 *     ② 指纹核对失败一律 MOBILE_FINGERPRINT（不清设备钥匙）；③ 诊断信息不得含 seed/token/路径。
 */

export const PROTOCOL_VERSION = 1;
export const APP_VERSION = '1.0.0';
export const MESSAGE_MAX_CHARS = 4000;
export const PAIR_POLL_MS = 1500;
export const PAIR_WAIT_MS = 330000;
export const UPLOAD_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
// P57-R12：服务端默认 20MB、硬顶 24MB；手机默认发原图，只有超过服务端上限或长边 >8192 才压缩。
export const UPLOAD_DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
export const UPLOAD_MAX_BYTES = 24 * 1024 * 1024;
export const IMAGE_LONG_EDGE_LIMIT = 8192;
/** 压缩后的统一格式/底色（JPEG 没有透明通道，铺白底；画质逐级下降，装得下就停）。 */
export const IMAGE_COMPRESS_MIME = 'image/jpeg';
export const IMAGE_COMPRESS_BACKGROUND = '#ffffff';
/** 超过这个大小的源图不尝试在手机里解码/压缩：先在外面压。 */
export const IMAGE_SOURCE_MAX_BYTES = 64 * 1024 * 1024;
/** 逐级降质：先降画质（保持分辨率），仍装不下再缩边长；实际通常在前几步就停。 */
export const IMAGE_COMPRESS_QUALITIES = Object.freeze([0.9, 0.82, 0.74, 0.66, 0.58, 0.5, 0.42]);
export const IMAGE_COMPRESS_SCALES = Object.freeze([1, 0.85, 0.7, 0.55, 0.42, 0.32]);
// P57-R10：作品媒体（只读）允许的类型/上限；与 src/mobile/works.js 的常量由 test-mobile-works 钉住。
export const WORKS_MIMES = Object.freeze([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/wav', 'audio/mp4',
]);
export const WORKS_MAX_BYTES = 32 * 1024 * 1024;

const FINGERPRINT_RE = /^[0-9a-f]{32}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const PAIR_CODE_RE = /^\d{6}$/;
const FINGERPRINT_HEX = 32;
const CSP_LABELS = Object.freeze(['upload', 'download']);

function safeText(value, max = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function positiveNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * P57-R12：发送前先判断「要不要压」。纯函数，不碰 DOM/File/Canvas，Node 测试直接 import。
 *
 * 规则（主人要求）：**默认发原图**；只有「超过服务端上限」或「长边 >8192」才自动压缩。
 * 超过 64MB 的源图不在手机里压（解码就可能 OOM），直接给可操作错误。
 *
 * @param {{bytes?:number, width?:number, height?:number, maxBytes?:number,
 *   longEdgeLimit?:number, sourceMaxBytes?:number}} [input]
 * @returns {{ok:true, needed:boolean, reasons:string[], bytes:number, width:number,
 *   height:number, longEdge:number, maxBytes:number, maxEdge:number, format:string}|
 *   {ok:false, code:string, error:string, hint:string}}
 */
export function decideImageSend({
  bytes = 0, width = 0, height = 0, maxBytes = UPLOAD_DEFAULT_MAX_BYTES,
  longEdgeLimit = IMAGE_LONG_EDGE_LIMIT, sourceMaxBytes = IMAGE_SOURCE_MAX_BYTES,
} = {}) {
  const size = positiveNumber(bytes);
  const w = Math.round(positiveNumber(width));
  const h = Math.round(positiveNumber(height));
  const limit = positiveNumber(maxBytes) || UPLOAD_DEFAULT_MAX_BYTES;
  const edgeLimit = Math.round(positiveNumber(longEdgeLimit)) || IMAGE_LONG_EDGE_LIMIT;
  const sourceMax = positiveNumber(sourceMaxBytes) || IMAGE_SOURCE_MAX_BYTES;
  if (size > sourceMax) {
    return {
      ok: false, code: 'MOBILE_UPLOAD_TOO_LARGE',
      error: `图片太大（${(size / 1024 / 1024).toFixed(1)}MB），手机里压不动`,
      hint: '先在外面压到 20MB 以内再发',
    };
  }
  const longEdge = Math.max(w, h);
  const reasons = [];
  if (size > limit) reasons.push('too-large');
  if (longEdge > edgeLimit) reasons.push('long-edge');
  if (!reasons.length) {
    return {
      ok: true, needed: false, reasons, bytes: size, width: w, height: h,
      longEdge, maxBytes: limit, maxEdge: longEdge, format: '',
    };
  }
  // 需要压缩时，长边不能超过 8192；长边未知（0）时只靠画质逐级降。
  const maxEdge = longEdge > 0 ? Math.min(longEdge, edgeLimit) : edgeLimit;
  return {
    ok: true, needed: true, reasons, bytes: size, width: w, height: h,
    longEdge, maxBytes: limit, maxEdge, format: IMAGE_COMPRESS_MIME,
  };
}

/**
 * P57-R12：压缩步骤表（纯函数）。按「先降画质、再缩边长」排列，
 * 每一步 `{maxEdge, quality, mime}`；浏览器按顺序试，装得下就停。
 * @param {{maxBytes?:number, longEdge?:number, longEdgeLimit?:number}} [input]
 */
export function planImageCompression({ maxBytes = UPLOAD_DEFAULT_MAX_BYTES, longEdge = 0, longEdgeLimit = IMAGE_LONG_EDGE_LIMIT } = {}) {
  const limit = positiveNumber(maxBytes) || UPLOAD_DEFAULT_MAX_BYTES;
  const edgeLimit = Math.round(positiveNumber(longEdgeLimit)) || IMAGE_LONG_EDGE_LIMIT;
  const base = Math.max(64, Math.min(Math.round(positiveNumber(longEdge) || edgeLimit), edgeLimit));
  const steps = [];
  for (const scale of IMAGE_COMPRESS_SCALES) {
    const maxEdge = Math.max(64, Math.round(base * scale));
    for (const quality of IMAGE_COMPRESS_QUALITIES) {
      steps.push({ maxEdge, quality, mime: IMAGE_COMPRESS_MIME });
    }
  }
  return {
    ok: true,
    maxBytes: limit,
    maxEdge: base,
    background: IMAGE_COMPRESS_BACKGROUND,
    format: IMAGE_COMPRESS_MIME,
    steps,
  };
}

function positiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function rawAad(label, { v = PROTOCOL_VERSION, sid, ctr, ts, mime, bytes } = {}) {
  const kind = String(label ?? '');
  if (!CSP_LABELS.includes(kind)) throw new RangeError('AAD label 只能是 upload/download');
  const sidText = String(sid ?? '');
  const mimeText = String(mime ?? '').trim().toLowerCase();
  const ctrNumber = positiveInt(ctr);
  const tsNumber = positiveInt(ts);
  const bytesNumber = positiveInt(bytes);
  if (!sidText || !BASE64URL_RE.test(sidText) || sidText.length > 64) throw new RangeError('sid 不合法');
  if (!ctrNumber) throw new RangeError('ctr 不合法');
  if (!tsNumber) throw new RangeError('ts 不合法');
  if (!mimeText || mimeText.length > 80 || /[\s]/.test(mimeText)) throw new RangeError('mime 不合法');
  if (!bytesNumber) throw new RangeError('bytes 不合法');
  return `genzai-mobile/v1 ${kind}\n${Number(v)}\n${sidText}\n${ctrNumber}\n${tsNumber}\n${mimeText}\n${bytesNumber}`;
}

/** 手机 → 电脑原始图片上传的 AAD（与 `mobile-service.js` 的 uploadAad 逐字节一致）。 */
export function uploadAad(fields) {
  return rawAad('upload', fields);
}

/** 电脑 → 手机原始图片下载的 AAD（协议 §11.2）。 */
export function downloadAad(fields) {
  return rawAad('download', fields);
}

function downloadFailure(code, error, hint) {
  return { ok: false, code: String(code || 'MOBILE_INTERNAL'), error: String(error || '图片没取回来'), hint: String(hint || '') };
}

/**
 * P56-R6b：解密 `POST /m/api/download` 的原始图片密文（s2c 方向，AAD = downloadAad）。
 *
 * 纯逻辑：解密函数由 app 注入（浏览器用共享 crypto 的 aeadDecrypt），s2c 窗口的
 * check/commit 仍由调用方做（窗口状态在会话里，不在这里）。
 *
 * @param {{headers:object, body:Uint8Array|ArrayBuffer, decrypt:Function, sid:string, v?:number,
 *   mimes?:string[], maxBytes?:number}} input
 *   `headers` = 响应头里的 `{sid, ctr, ts, mime, bytes}`；
 *   `decrypt(aadText, ctr, body) → Uint8Array`（nonce 由 s2c ctr 派生）。
 *   `mimes`/`maxBytes` 默认是聊天图片的白名单/上限；作品媒体显式传 WORKS_MIMES/WORKS_MAX_BYTES。
 * @returns {{ok:true, bytes:Uint8Array, mime:string, ctr:number}|
 *   {ok:false, code:string, error:string, hint:string}}
 */
export function openDownloadBody({
  headers = {}, body = null, decrypt, sid = '', v = PROTOCOL_VERSION,
  mimes = UPLOAD_MIMES, maxBytes = UPLOAD_MAX_BYTES,
} = {}) {
  const mime = String(headers?.mime ?? '').trim().toLowerCase();
  const ctr = positiveInt(headers?.ctr);
  const ts = positiveInt(headers?.ts);
  const bytes = positiveInt(headers?.bytes);
  const remoteSid = String(headers?.sid ?? '');
  const allow = Array.isArray(mimes) ? mimes : UPLOAD_MIMES;
  const limit = positiveInt(maxBytes) || UPLOAD_MAX_BYTES;
  if (!allow.includes(mime) || !ctr || !ts || !bytes || !remoteSid || remoteSid !== String(sid ?? '')
    || bytes > limit) {
    return downloadFailure('MOBILE_ENVELOPE_MALFORMED', '图片回包格式不对', '重连一次再试');
  }
  let aad = '';
  try {
    aad = downloadAad({ v, sid: remoteSid, ctr, ts, mime, bytes });
  } catch {
    return downloadFailure('MOBILE_ENVELOPE_MALFORMED', '图片回包格式不对', '重连一次再试');
  }
  if (typeof decrypt !== 'function') return downloadFailure('MOBILE_INTERNAL', '页面缺少解密能力', '刷新页面再试');
  let plain = null;
  try {
    plain = decrypt(aad, ctr, body);
  } catch {
    return downloadFailure('MOBILE_DECRYPT_FAILED', '图片解密失败', '重连一次再试');
  }
  const data = plain instanceof Uint8Array ? plain : new Uint8Array(plain ?? []);
  if (!data.length || data.length !== bytes) {
    return downloadFailure('MOBILE_ENVELOPE_MALFORMED', '图片长度不对', '重连一次再试');
  }
  return { ok: true, bytes: data, mime, ctr };
}

/** 单方向计数器：ctr 从 1 开始；只在串行队列里调用。 */
export function createCounter(start = 0) {
  let value = Math.max(0, Math.trunc(Number(start) || 0));
  return {
    next() { value += 1; return value; },
    value() { return value; },
    reset() { value = 0; },
  };
}

function pairFailure(code, message, hint, extra = {}) {
  return {
    ok: false,
    code: String(code || 'MOBILE_INTERNAL'),
    error: safeText(message, 200) || '配对没完成',
    hint: safeText(hint, 200),
    ...extra,
  };
}

/**
 * 核对 `POST /m/api/pair` 的响应：pending、pairCode、pendingToken、服务端公钥、指纹。
 * `fingerprintOf(publicKeyBase64Url)` 由 app 注入（共享 pairing.js），保证二维码指纹与
 * 响应里的公钥是同一把钥匙，防局域网中间人。
 *
 * P56-R11 安全修复（配对引导 MITM）：**手机必须用自己屏幕上的码，而不是电脑回什么就显示什么**。
 * 传了 `pairCodeOf` + `deviceId` + `deviceEd25519Pub` 时，用本机设备公钥重算 6 位码并与
 * 响应里的 `pairCode` 比对；不一致说明有人把 `ed25519Pub` 换成了自己的公钥（或电脑存错了），
 * 直接拒绝。只靠服务端下发 pairCode 会让"两端码不同"这道人工校验失效。
 *
 * @param {{payload:object, reply:object, fingerprintOf:Function,
 *   pairCodeOf?:Function, deviceId?:string, deviceEd25519Pub?:string}} input
 */
export function verifyPairReply({
  payload, reply, fingerprintOf, pairCodeOf, deviceId = '', deviceEd25519Pub = '',
} = {}) {
  if (!reply || typeof reply !== 'object') return pairFailure('MOBILE_INTERNAL', '电脑没有回应', '检查电脑网关是否打开');
  if (Number(reply.v) !== PROTOCOL_VERSION) return pairFailure('MOBILE_VERSION', '页面和电脑版本不一致', '刷新手机页面再试');
  if (reply.ok === false) {
    return pairFailure(reply.code || 'MOBILE_INTERNAL', reply.error || '配对没完成', reply.hint || '');
  }
  if (reply.pending !== true) return pairFailure('MOBILE_PAIR_SECRET', '配对响应不完整', '重新在电脑上生成配对码');
  const pairCode = String(reply.pairCode ?? '');
  if (!PAIR_CODE_RE.test(pairCode)) return pairFailure('MOBILE_PAIR_SECRET', '配对确认码不完整', '重新在电脑上生成配对码');
  const pendingToken = String(reply.pendingToken ?? '');
  if (!BASE64URL_RE.test(pendingToken) || pendingToken.length !== 43) {
    return pairFailure('MOBILE_PAIR_TOKEN', '配对凭据不完整', '重新在电脑上生成配对码');
  }
  const fingerprint = String(reply.fingerprint ?? '').trim().toLowerCase();
  if (!FINGERPRINT_RE.test(fingerprint)) return pairFailure('MOBILE_FINGERPRINT', '电脑指纹格式不对', '换回主网络重新配对');
  const expected = String(payload?.fingerprint ?? '').trim().toLowerCase();
  if (expected !== fingerprint) return pairFailure('MOBILE_FINGERPRINT', '电脑指纹对不上', '可能有人在中间；换回主网络重新配对');
  const serverPub = String(reply.serverEd25519Pub ?? '');
  let computed = '';
  try {
    computed = String(fingerprintOf(serverPub) ?? '').trim().toLowerCase();
  } catch {
    computed = '';
  }
  if (computed !== fingerprint) return pairFailure('MOBILE_FINGERPRINT', '电脑指纹对不上', '可能有人在中间；换回主网络重新配对');
  if (deviceId && reply.deviceId && String(reply.deviceId) !== String(deviceId)) {
    return pairFailure('MOBILE_PAIR_SECRET', '配对响应和这台设备对不上', '重新在电脑上生成配对码');
  }
  let verifiedCode = pairCode;
  if (typeof pairCodeOf === 'function' && deviceId && deviceEd25519Pub) {
    let localCode = '';
    try {
      localCode = String(pairCodeOf({
        pairId: payload?.pairId,
        pairSecret: payload?.secret,
        serverEd25519Pub: serverPub,
        deviceId,
        deviceEd25519Pub,
      }) ?? '');
    } catch {
      localCode = '';
    }
    if (!PAIR_CODE_RE.test(localCode)) return pairFailure('MOBILE_PAIR_SECRET', '配对确认码算不出来', '重新扫码配对');
    if (localCode !== pairCode) {
      return pairFailure('MOBILE_PAIR_SECRET', '配对确认码和手机对不上', '可能有人在中间；取消后换回主网络重试');
    }
    verifiedCode = localCode;
  }
  const expiresAt = Date.parse(String(reply.pairExpiresAt ?? ''));
  return {
    ok: true,
    pending: true,
    pairCode: verifiedCode,
    pendingToken,
    fingerprint,
    serverEd25519Pub: serverPub,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
    maxImageBytes: Math.min(UPLOAD_MAX_BYTES, Math.max(64 * 1024, positiveInt(reply.maxImageBytes) || UPLOAD_MAX_BYTES)),
    gatewayName: safeText(reply.gatewayName || 'GENZAI', 40),
  };
}

/**
 * 核对 `pair/status` 的 active 响应（确认后再验一次指纹，防轮询期间被换钥）。
 * @param {{payload:object, reply:object, fingerprintOf:Function}} input
 */
export function verifyPairActive({ payload, reply, fingerprintOf } = {}) {
  if (!reply || typeof reply !== 'object') return pairFailure('MOBILE_INTERNAL', '电脑没有回应', '检查电脑网关是否打开');
  if (Number(reply.v) !== PROTOCOL_VERSION) return pairFailure('MOBILE_VERSION', '页面和电脑版本不一致', '刷新手机页面再试');
  if (reply.ok === false) {
    return pairFailure(reply.code || 'MOBILE_INTERNAL', reply.error || '配对没完成', reply.hint || '');
  }
  if (reply.state !== 'active' || reply.confirmed !== true) {
    return pairFailure('MOBILE_PAIR_PENDING', '电脑还没确认', '在电脑上点「确认配对」');
  }
  const fingerprint = String(reply.fingerprint ?? '').trim().toLowerCase();
  if (!FINGERPRINT_RE.test(fingerprint)) return pairFailure('MOBILE_FINGERPRINT', '电脑指纹格式不对', '换回主网络重新配对');
  const expected = String(payload?.fingerprint ?? '').trim().toLowerCase();
  if (expected !== fingerprint) return pairFailure('MOBILE_FINGERPRINT', '电脑指纹对不上', '可能有人在中间；换回主网络重新配对');
  const serverPub = String(reply.serverEd25519Pub ?? '');
  let computed = '';
  try {
    computed = String(fingerprintOf(serverPub) ?? '').trim().toLowerCase();
  } catch {
    computed = '';
  }
  if (computed !== fingerprint) return pairFailure('MOBILE_FINGERPRINT', '电脑指纹对不上', '可能有人在中间；换回主网络重新配对');
  return {
    ok: true,
    fingerprint,
    serverEd25519Pub: serverPub,
    deviceName: safeText(reply.device?.name || '', 40),
  };
}

/**
 * 明文错误体 → 统一错误。没有 JSON 时按 HTTP 状态给可操作中文。
 * @param {object|null} body
 * @param {number} status
 */
export function classifyErrorBody(body, status = 0) {
  if (body && typeof body === 'object' && body.ok === false) {
    const out = {
      ok: false,
      code: String(body.code || 'MOBILE_INTERNAL'),
      status: Number(body.status) || Number(status) || 0,
      error: safeText(body.error || '电脑那边没做成', 200),
      hint: safeText(body.hint || '', 200),
    };
    if (body.notice && typeof body.notice === 'object') out.notice = body.notice;
    if (body.retryAfterMs !== undefined) out.retryAfterMs = Number(body.retryAfterMs) || 0;
    return out;
  }
  const code = Number(status) >= 500 || Number(status) === 0 ? 'MOBILE_INTERNAL' : 'MOBILE_ENVELOPE_MALFORMED';
  return {
    ok: false,
    code,
    status: Number(status) || 0,
    error: code === 'MOBILE_INTERNAL' ? '电脑没有回应' : '电脑回了个看不懂的响应',
    hint: code === 'MOBILE_INTERNAL' ? '检查电脑是否开着、手机和电脑是不是同一个 Wi-Fi' : '重试一次',
  };
}

/** 手动/自动重试用哪个 clientId：网络类失败同 id 重试；服务端明确拒绝换新 id。 */
export function retryDecisionFor(code, { transport = false } = {}) {
  if (transport) return 'same';
  const value = String(code ?? '');
  if (value === 'MOBILE_MAIN_OFF' || value === 'MOBILE_MAIN_STARTING'
    || value === 'MOBILE_RATE_LIMITED' || value === 'MOBILE_BUSY'
    || value === 'MOBILE_INTERNAL' || value === 'MOBILE_CLOCK_SKEW'
    || value === 'MOBILE_ENVELOPE_MALFORMED') return 'same';
  return 'new';
}

/** 指数退避：1s、2s、4s…最多 30s。 */
export function backoffDelay(attempt) {
  const n = Math.max(1, Math.trunc(Number(attempt) || 1));
  return Math.min(30_000, 1000 * (2 ** Math.min(5, n - 1)));
}

// P68-R1：切后台回来先探测、再决定复用还是重连。
// 心跳超过 4 秒没来 → 不能直接信 EventSource 的 OPEN，先做一次轻量探测；
// 超过 20 秒（手机切走几分钟的常见情况）→ 直接重握手并**重置退避**，不等 30 秒定时器。
export const RESUME_PROBE_MS = 4000;
export const RESUME_RECONNECT_MS = 20_000;
/** P72-S7-fix3：SSE 心跳 25s 一次；前台 focus/online 时给「半死」判定留出心跳宽限（不拿 4s 探测阈值打健康连接）。 */
export const SOCKET_HEARTBEAT_GRACE_MS = 45_000;

/**
 * P68-R1：回前台/页面恢复时的连接处置计划（纯函数，**不碰 DOM、不发请求**）。
 *
 * 覆盖四类现实情况（单位 ms）：
 * - `reuse`：心跳还新鲜（或 EventSource 正在自己重试）→ 不打扰，只补增量同步；
 * - `probe`：socket 看着还开着但心跳 4–20 秒没来 / 后台回来没有心跳记录 → 先发一条最便宜的
 *   `status` 探测，成功就复用（不发重握手），失败再重连；
 * - `reconnect-now`：socket 已关、后台超过 20 秒、或退避已 3 次还卡在 CONNECTING → 立即重握手并
 *   把 `reconnectAttempt` 归零（不等 1s/2s/4s… 的退避定时器）；
 * - `re-auth`：会话被服务端判过期（401 `MOBILE_SID_UNKNOWN`/`MOBILE_HANDSHAKE_EXPIRED`/解封装失败）
 *   → 用本机设备钥匙重新握手，**不重新配对**；
 * - `relogin`：本机设备钥匙没了 / 这台手机被移除 → 必须回配对页（给主人看得懂的原因）。
 *
 * @param {{now?:number, lastPongAt?:number, socketState?:string,
 *   resumedFromBackground?:boolean, backoffAttempt?:number, authed?:boolean}} [input]
 *   `socketState`：`open` / `connecting` / `closed` / `unauthorized` / `expired`（EventSource 归一化）；
 *   `authed`：false = 本机已没有可用设备钥匙（被移除/存储坏了）。
 * @returns {{action:'reuse'|'probe'|'reconnect-now'|'re-auth'|'relogin', delayMs:number, reason:string}}
 */
export function resumePlan({
  now = Date.now(), lastPongAt = 0, socketState = 'closed',
  resumedFromBackground = false, backoffAttempt = 0, authed = true,
} = {}) {
  const at = Number(now) > 0 ? Number(now) : Date.now();
  const pongAt = Number(lastPongAt) > 0 ? Math.min(Number(lastPongAt), at) : 0;
  const age = pongAt ? at - pongAt : Infinity;
  const attempts = Math.max(0, Math.trunc(Number(backoffAttempt) || 0));
  const socket = String(socketState || 'closed').toLowerCase();
  if (authed !== true) return { action: 'relogin', delayMs: 0, reason: 'key-missing' };
  if (socket === 'unauthorized' || socket === 'expired' || socket === 'rejected') {
    return { action: 're-auth', delayMs: 0, reason: 'session-expired' };
  }
  if (socket === 'open') {
    if (!pongAt) return { action: 'probe', delayMs: 0, reason: 'no-heartbeat' };
    if (age >= RESUME_RECONNECT_MS) return { action: 'reconnect-now', delayMs: 0, reason: 'background-long' };
    if (age >= RESUME_PROBE_MS) return { action: 'probe', delayMs: 0, reason: 'stale-heartbeat' };
    return { action: 'reuse', delayMs: 0, reason: 'fresh-heartbeat' };
  }
  if (socket === 'connecting') {
    if (attempts >= 3) return { action: 'reconnect-now', delayMs: 0, reason: 'retry-stuck' };
    if (resumedFromBackground && age >= RESUME_PROBE_MS) {
      return { action: 'reconnect-now', delayMs: 0, reason: 'resume-stale-stream' };
    }
    return { action: 'reuse', delayMs: 0, reason: 'event-source-retrying' };
  }
  return { action: 'reconnect-now', delayMs: 0, reason: 'socket-dead' };
}

/**
 * P72-S7-fix3：把 resumePlan 的结果按「恢复来源」再守一道，避免后台文件选择器/通知栏回来或普通 focus
 * 把健康连接（服务端心跳 25s 才一次）误判成死连接而强制重握手。
 * - 只有真正回到前台（visible/pageshow）或 socket 状态异常时才沿用 resumePlan 的 probe/reconnect-now；
 * - 前台 `focus`/`online` 且 socket 仍 OPEN：心跳 <20s 直接 reuse；≥20s 也最多做一次非破坏性 probe，
 *   **绝不**因为前台 focus/online 直接 forceReconnect。
 * 纯函数，不改 resumePlan 原有分支/阈值（旧测试仍按原语义）。
 */
export function guardResumePlan(plan, {
  origin = 'foreground', socketState = 'closed', lastPongAt = 0, now = Date.now(),
  hiddenForMs = 0, backoffAttempt = 0,
  heartbeatGraceMs = SOCKET_HEARTBEAT_GRACE_MS,
} = {}) {
  const base = plan && typeof plan === 'object' && plan.action
    ? plan
    : { action: 'reuse', delayMs: 0, reason: 'no-plan' };
  const source = String(origin || '');
  const foreground = source === 'focus' || source === 'online';
  const socket = String(socketState);
  // 刚从图库/文件选择器回来（短暂后台，EventSource 正在自己重连）：不要立刻重握手打断会话/上传，
  // 让 EventSource 的自动重试继续（CLOSED 时 onerror 会走 failSession；长后台才立即重连）。
  const hidden = Math.max(0, Number(hiddenForMs) || 0);
  const attempts = Math.max(0, Math.trunc(Number(backoffAttempt) || 0));
  if ((source === 'visible' || source === 'pageshow') && socket === 'connecting'
    && base.action === 'reconnect-now' && attempts < 3 && hidden > 0 && hidden < RESUME_RECONNECT_MS) {
    return { action: 'reuse', delayMs: 0, reason: 'recent-background-connecting' };
  }
  if (!foreground || socket !== 'open') return base;
  if (base.action !== 'probe' && base.action !== 'reconnect-now') return base;
  const at = Number(now) > 0 ? Number(now) : Date.now();
  const pong = Number(lastPongAt) > 0 ? Math.min(Number(lastPongAt), at) : 0;
  const age = pong ? at - pong : Infinity;
  const grace = Number.isFinite(Number(heartbeatGraceMs)) && Number(heartbeatGraceMs) > 0
    ? Number(heartbeatGraceMs) : SOCKET_HEARTBEAT_GRACE_MS;
  // 前台 focus/online + OPEN socket：低于心跳宽限直接复用；超过也只做一次非破坏性探测，绝不强制重连。
  return age < grace
    ? { action: 'reuse', delayMs: 0, reason: 'foreground-open' }
    : { action: 'probe', delayMs: 0, reason: 'foreground-stale' };
}

/**
 * P72-S7-fix3：发送/上传失败的归类——哪些是「连接暂时不在/传输抖动」，消息应保留为待发（pending）
 * 并在连接恢复后用同一 clientId/原文件自动重发；哪些是服务端明确拒绝（进入 failed + 重试按钮）。
 * 只按错误码/transport 标志判断，不改变协议/安全/重试幂等语义。
 */
export function isAutoResumeError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.transport === true) return true;
  const code = String(error.code || '');
  return code === 'MOBILE_GATEWAY_OFF' || code === 'MOBILE_SID_UNKNOWN'
    || code === 'MOBILE_HANDSHAKE_TIMEOUT' || code === 'MOBILE_HANDSHAKE_EXPIRED'
    || code === 'MOBILE_DECAP_FAILED' || code === 'MOBILE_OFFLINE_READONLY';
}

/** 强确认码（只用于 UI 判断，真正的比较在服务端 policy.js）。 */
export function isStrongCode(code) {
  return code === 'STOP_MAIN' || code === 'STOP_BRIDGE' || code === 'RESTART_BRIDGE';
}

/**
 * 「我的 → 复制诊断」文本：只含公开状态，**不含 seed/pendingToken/配对 secret/文件路径**。
 * @param {{version?:string, deviceId?:string, name?:string, fingerprint?:string,
 *   connected?:boolean, lastSyncAt?:number, lastCode?:string, userAgent?:string}} input
 */
export function formatDiagnostics(input = {}) {
  const lines = [];
  lines.push(`GENZAI 手机端 ${safeText(input.version || APP_VERSION, 20)}`);
  lines.push('协议 genzai-mobile/v1');
  lines.push(`设备 ${safeText(input.name || '手机', 40)}`);
  const deviceId = safeText(input.deviceId, 64);
  if (deviceId) lines.push(`设备编号 ${deviceId}`);
  const fingerprint = String(input.fingerprint ?? '').trim().toLowerCase();
  if (FINGERPRINT_RE.test(fingerprint)) {
    lines.push(`电脑指纹 ${fingerprint.slice(0, FINGERPRINT_HEX)}`);
  }
  lines.push(`连接 ${input.connected === true ? '已连接' : '未连接'}`);
  const syncAt = positiveInt(input.lastSyncAt);
  lines.push(`最后同步 ${syncAt ? new Date(syncAt).toISOString() : '尚未同步'}`);
  const lastCode = safeText(input.lastCode, 60);
  if (lastCode) lines.push(`最近状态 ${lastCode}`);
  const ua = safeText(input.userAgent, 120);
  if (ua) lines.push(`系统 ${ua}`);
  return lines.join('\n');
}
