/**
 * @file src/wechat/protocol.js
 * @role P73-S1：微信小助手 ↔ 桥接 JSON 契约的归一/校验（纯函数、无网络、无 fs）
 * @exports SUPPORTED_WECHAT_VERSION, WECHAT_PROTOCOL_VERSION, CHAT_TYPES, SEND_KINDS, SEND_CHANNELS,
 *          MEDIA_TYPES, ERROR_CODES, CLIENT_MSG_ID_RE, isValidClientMsgId, WECHAT_MAX_TEXT_CHARS,
 *          makeWechatError, normalizeInboundMessage, validateSendRequest, normalizeSendResult,
 *          normalizeHelperHealth, normalizeErrorResponse
 * @note 约定：校验函数成功返回 `{ok:true, ...归一后的对象}`；失败返回 `{ok:false, code, error, hint}`。
 *       `normalizeSendResult` 的外层 ok 表示「结果形状合法」；内层 `result.ok` 才是小助手报告的发送成败，
 *       两者不能混（失败结果同样是合法结果，必须被保存/审计，而不是当解析错误丢掉）。
 * @note 版本闸是硬闸：健康握手只接受已验收的微信版本，未知版本一律 `WECHAT_VERSION_UNSUPPORTED`，
 *       不偷偷兼容、不继续发送。
 * @note 协议细节与端点见 docs/WECHAT-PROTOCOL.md（草案，以 S3 真机验证为准）。
 */

/** 开发/验收期唯一允许的微信版本（主人拍板 #6/#18）。 */
export const SUPPORTED_WECHAT_VERSION = '4.2.0.53';
/** JSON 协议主版本；不兼容变更才 +1。 */
export const WECHAT_PROTOCOL_VERSION = 1;
export const CHAT_TYPES = Object.freeze(['private', 'group']);
export const SEND_KINDS = Object.freeze(['text', 'image', 'sticker', 'voice']);
export const SEND_CHANNELS = Object.freeze(['bg-window', 'uia', 'clipboard', 'ocr', 'unknown']);
export const MEDIA_TYPES = Object.freeze(['image', 'sticker', 'voice']);

/** 单条文字请求上限（按 Unicode 码点计；分条后的每条气泡应远小于它）。 */
export const WECHAT_MAX_TEXT_CHARS = 4000;
/** P74-S9 R29：微信草稿占位（"正在输入"实验，默认关）holdMs 上下限；与 Python contract.py 同口径。 */
export const WECHAT_TYPING_DRAFT_MIN_HOLD_MS = 200;
export const WECHAT_TYPING_DRAFT_MAX_HOLD_MS = 15000;
/** 幂等键：8–80 位，字母数字开头，后接字母数字或 . _ : -。由桥接 outbox 生成并在重试中保持不变。 */
export const CLIENT_MSG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,79}$/;

/**
 * 错误码清单（单一真源；文档与夹具引用这里的名字）。
 * 失败对象统一 `{ok:false, code, error, hint}`；retryAfterMs 等附加字段按需另带。
 */
export const ERROR_CODES = Object.freeze({
  // 连接/运行态（多半来自小助手或桥接对 helper 的调用）
  WECHAT_HELPER_NOT_RUNNING: 'WECHAT_HELPER_NOT_RUNNING',
  WECHAT_NOT_LOGGED_IN: 'WECHAT_NOT_LOGGED_IN',
  WECHAT_VERSION_UNSUPPORTED: 'WECHAT_VERSION_UNSUPPORTED',
  WECHAT_PROTOCOL_UNSUPPORTED: 'WECHAT_PROTOCOL_UNSUPPORTED',
  WECHAT_WINDOW_NOT_FOUND: 'WECHAT_WINDOW_NOT_FOUND',
  WECHAT_ACCOUNT_GUARD_REJECTED: 'WECHAT_ACCOUNT_GUARD_REJECTED',
  WECHAT_FOREGROUND_DENIED: 'WECHAT_FOREGROUND_DENIED',
  WECHAT_SEND_UNKNOWN: 'WECHAT_SEND_UNKNOWN',
  WECHAT_SEND_IN_PROGRESS: 'WECHAT_SEND_IN_PROGRESS',
  // P74-S9 R29：草稿占位在按回车前被中断/拒绝（确定未发出；不自动重试、不回落普通发送）。
  WECHAT_TYPING_DRAFT_INTERRUPTED: 'WECHAT_TYPING_DRAFT_INTERRUPTED',
  WECHAT_RATE_LIMITED: 'WECHAT_RATE_LIMITED',
  WECHAT_UNAUTHORIZED: 'WECHAT_UNAUTHORIZED',
  WECHAT_TIMEOUT: 'WECHAT_TIMEOUT',
  WECHAT_NOT_FOUND: 'WECHAT_NOT_FOUND',
  WECHAT_FEATURE_DISABLED: 'WECHAT_FEATURE_DISABLED',
  WECHAT_HELPER_ERROR: 'WECHAT_HELPER_ERROR',
  WECHAT_INVALID_REQUEST: 'WECHAT_INVALID_REQUEST',
  // 本地校验
  WECHAT_INVALID_MESSAGE: 'WECHAT_INVALID_MESSAGE',
  WECHAT_INVALID_SEND_REQUEST: 'WECHAT_INVALID_SEND_REQUEST',
  WECHAT_INVALID_SEND_RESULT: 'WECHAT_INVALID_SEND_RESULT',
  WECHAT_INVALID_HEALTH: 'WECHAT_INVALID_HEALTH',
  WECHAT_INVALID_RESPONSE: 'WECHAT_INVALID_RESPONSE',
  WECHAT_INVALID_ERROR_RESPONSE: 'WECHAT_INVALID_ERROR_RESPONSE',
  WECHAT_TEXT_TOO_LONG: 'WECHAT_TEXT_TOO_LONG',
  // 策略 / 分条 / 限频 / 每日上限（policy.js / split.js / limits.js 共用）
  WECHAT_INVALID_CHAT: 'WECHAT_INVALID_CHAT',
  WECHAT_BLACKLISTED: 'WECHAT_BLACKLISTED',
  WECHAT_NOT_WHITELISTED: 'WECHAT_NOT_WHITELISTED',
  WECHAT_NOT_ADDRESSED: 'WECHAT_NOT_ADDRESSED',
  WECHAT_FREE_CHAT_COOLDOWN: 'WECHAT_FREE_CHAT_COOLDOWN',
  WECHAT_DAILY_LIMIT: 'WECHAT_DAILY_LIMIT',
  WECHAT_INVALID_REPLY: 'WECHAT_INVALID_REPLY',
  WECHAT_EMPTY_REPLY: 'WECHAT_EMPTY_REPLY',
  WECHAT_INVALID_BUBBLES: 'WECHAT_INVALID_BUBBLES',
  WECHAT_TOO_MANY_BUBBLES: 'WECHAT_TOO_MANY_BUBBLES',
  WECHAT_BUBBLE_TOO_LONG: 'WECHAT_BUBBLE_TOO_LONG',
  WECHAT_INVALID_SPLIT_OPTIONS: 'WECHAT_INVALID_SPLIT_OPTIONS',
  // P73-S4：微信工具网关 / 会话令牌 / 发送硬闸 / outbox / 存储
  WECHAT_TOKEN_INVALID: 'WECHAT_TOKEN_INVALID',
  WECHAT_TOKEN_EXPIRED: 'WECHAT_TOKEN_EXPIRED',
  WECHAT_ACCOUNT_MISMATCH: 'WECHAT_ACCOUNT_MISMATCH',
  WECHAT_SENSITIVE_BLOCKED: 'WECHAT_SENSITIVE_BLOCKED',
  WECHAT_OUTBOX_FULL: 'WECHAT_OUTBOX_FULL',
  WECHAT_OUTBOX_EXPIRED: 'WECHAT_OUTBOX_EXPIRED',
  WECHAT_BATCH_ABORTED: 'WECHAT_BATCH_ABORTED',
  WECHAT_STORAGE_ERROR: 'WECHAT_STORAGE_ERROR',
  WECHAT_INVALID_TOOL: 'WECHAT_INVALID_TOOL',
  WECHAT_BRIDGE_UNAVAILABLE: 'WECHAT_BRIDGE_UNAVAILABLE',
  // P73-S6：富媒体（受控库/媒体路径/收藏）、语音、朋友圈
  WECHAT_MEDIA_NOT_ALLOWED: 'WECHAT_MEDIA_NOT_ALLOWED',
  WECHAT_MEDIA_TOO_LARGE: 'WECHAT_MEDIA_TOO_LARGE',
  WECHAT_MEDIA_EMPTY: 'WECHAT_MEDIA_EMPTY',
  WECHAT_MEDIA_UNSUPPORTED: 'WECHAT_MEDIA_UNSUPPORTED',
  WECHAT_MEDIA_NO_IMAGES: 'WECHAT_MEDIA_NO_IMAGES',
  WECHAT_STICKER_LIBRARY_FULL: 'WECHAT_STICKER_LIBRARY_FULL',
  WECHAT_IMAGE_LIBRARY_FULL: 'WECHAT_IMAGE_LIBRARY_FULL',
  WECHAT_VOICE_ASR_DISABLED: 'WECHAT_VOICE_ASR_DISABLED',
  WECHAT_VOICE_TTS_DISABLED: 'WECHAT_VOICE_TTS_DISABLED',
  WECHAT_VOICE_NOT_CONFIGURED: 'WECHAT_VOICE_NOT_CONFIGURED',
  WECHAT_VOICE_KEY_MISSING: 'WECHAT_VOICE_KEY_MISSING',
  WECHAT_VOICE_KEY_REJECTED: 'WECHAT_VOICE_KEY_REJECTED',
  WECHAT_VOICE_ASR_FAILED: 'WECHAT_VOICE_ASR_FAILED',
  WECHAT_VOICE_TTS_FAILED: 'WECHAT_VOICE_TTS_FAILED',
  WECHAT_VOICE_UNSUPPORTED_AUDIO: 'WECHAT_VOICE_UNSUPPORTED_AUDIO',
  WECHAT_VOICE_TEXT_TOO_LONG: 'WECHAT_VOICE_TEXT_TOO_LONG',
  WECHAT_MOMENTS_READ_DISABLED: 'WECHAT_MOMENTS_READ_DISABLED',
  WECHAT_MOMENTS_LIKE_DISABLED: 'WECHAT_MOMENTS_LIKE_DISABLED',
  WECHAT_MOMENTS_COMMENT_DISABLED: 'WECHAT_MOMENTS_COMMENT_DISABLED',
  WECHAT_MOMENTS_PUBLISH_DISABLED: 'WECHAT_MOMENTS_PUBLISH_DISABLED',
  WECHAT_MOMENTS_NOT_FOUND: 'WECHAT_MOMENTS_NOT_FOUND',
  WECHAT_MOMENTS_ALREADY_LIKED: 'WECHAT_MOMENTS_ALREADY_LIKED',
});

/** 构造标准失败对象（纯数据）。 */
export function makeWechatError(code, error = '', hint = '') {
  return { ok: false, code: String(code || 'WECHAT_HELPER_ERROR'), error: String(error ?? ''), hint: String(hint ?? '') };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function codePointLength(text) {
  return Array.from(text).length;
}

function nonEmptyString(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function optionalString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

/** 「布尔化」只认明确的 true/1/'true'；其余（含缺失、'false'、0、随机字符串）都当 false。 */
function looseBool(value) {
  if (value === true || value === 1) return true;
  if (typeof value === 'string') {
    const t = value.trim().toLowerCase();
    return t === 'true' || t === '1';
  }
  return false;
}

/** 时间戳归一为 Unix 毫秒整数；非法返回 null（不把秒悄悄乘 1000，宁可让调用方看到脏数据）。 */
function normalizeTimestamp(value) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && /^\d+$/.test(value.trim())) n = Number(value.trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 8.64e15) return null;
  return n;
}

function normalizeNullableCount(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/** 幂等键格式检查（导出给 outbox 与测试）。 */
export function isValidClientMsgId(value) {
  return typeof value === 'string' && CLIENT_MSG_ID_RE.test(value);
}

/**
 * 入站消息归一与校验。
 * 必填：msgId/chatId（非空）、chatType（private|group）、senderId（非空）、senderName（字符串）、
 *       timestamp（Unix 毫秒整数）。
 * 归一：text 缺省 ''；mentionedMe/quotedMe 布尔化；quote 缺省 null；media 缺省 []。
 * 输出字段固定：{ msgId, chatId, chatType, senderId, senderName, text, timestamp, mentionedMe, quote, quotedMe, media }。
 */
export function normalizeInboundMessage(raw) {
  if (!isPlainObject(raw)) {
    return makeWechatError('WECHAT_INVALID_MESSAGE', '入站消息必须是 JSON 对象', '检查小助手响应外层；单条消息应为对象');
  }
  const msgId = nonEmptyString(raw.msgId);
  if (!msgId) return makeWechatError('WECHAT_INVALID_MESSAGE', 'msgId 缺失或为空', 'msgId 必须是稳定、非空的字符串，同一条消息重取时不变');
  const chatId = nonEmptyString(raw.chatId);
  if (!chatId) return makeWechatError('WECHAT_INVALID_MESSAGE', 'chatId 缺失或为空', 'chatId 必须是非空字符串（私聊为对方 id，群聊为群 id）');
  if (!CHAT_TYPES.includes(raw.chatType)) {
    return makeWechatError('WECHAT_INVALID_MESSAGE', `chatType 非法：${JSON.stringify(raw.chatType)}`, 'chatType 只允许 "private" 或 "group"');
  }
  const senderId = nonEmptyString(raw.senderId);
  if (!senderId) return makeWechatError('WECHAT_INVALID_MESSAGE', 'senderId 缺失或为空', 'senderId 必须是非空字符串（发送者的微信 id）');
  if (typeof raw.senderName !== 'string') {
    return makeWechatError('WECHAT_INVALID_MESSAGE', 'senderName 必须是字符串（可为空串）', '没有昵称时传空字符串，不要传 null 或省略');
  }
  if (raw.text !== undefined && raw.text !== null && typeof raw.text !== 'string') {
    return makeWechatError('WECHAT_INVALID_MESSAGE', 'text 必须是字符串', '语音/图片消息没有文字时传空字符串 ""');
  }
  const timestamp = normalizeTimestamp(raw.timestamp);
  if (timestamp === null) {
    return makeWechatError('WECHAT_INVALID_MESSAGE', 'timestamp 必须是 Unix 毫秒整数（>= 0）', '不要传 ISO 字符串、浮点数或负数；秒级时间请由小助手换算成毫秒');
  }

  let quote = null;
  if (raw.quote !== undefined && raw.quote !== null) {
    if (!isPlainObject(raw.quote)) {
      return makeWechatError('WECHAT_INVALID_MESSAGE', 'quote 必须是对象或 null', '没有引用时传 null 或省略');
    }
    const qMsgId = nonEmptyString(raw.quote.msgId);
    if (!qMsgId) return makeWechatError('WECHAT_INVALID_MESSAGE', 'quote.msgId 缺失或为空', '引用信息必须带被引用消息的 msgId');
    for (const field of ['senderId', 'senderName', 'text']) {
      const value = raw.quote[field];
      if (value !== undefined && value !== null && typeof value !== 'string') {
        return makeWechatError('WECHAT_INVALID_MESSAGE', `quote.${field} 必须是字符串`, '引用里的可选文本字段缺省传空串或省略，不要传数字/对象');
      }
    }
    quote = {
      msgId: qMsgId,
      senderId: optionalString(raw.quote.senderId, '').trim(),
      senderName: optionalString(raw.quote.senderName, ''),
      text: optionalString(raw.quote.text, ''),
      quotedMe: looseBool(raw.quote.quotedMe),
    };
  }

  let media = [];
  if (raw.media !== undefined && raw.media !== null) {
    if (!Array.isArray(raw.media)) {
      return makeWechatError('WECHAT_INVALID_MESSAGE', 'media 必须是数组', '没有媒体时传 [] 或省略');
    }
    media = [];
    for (const item of raw.media) {
      if (!isPlainObject(item)) return makeWechatError('WECHAT_INVALID_MESSAGE', 'media 的每一项必须是对象', '见 docs/WECHAT-PROTOCOL.md 的媒体结构');
      const mediaId = nonEmptyString(item.mediaId);
      if (!mediaId) return makeWechatError('WECHAT_INVALID_MESSAGE', 'media.mediaId 缺失或为空', '每种媒体都要有可供 /v1/messages/:id/media 取回的 mediaId');
      if (!MEDIA_TYPES.includes(item.type)) {
        return makeWechatError('WECHAT_INVALID_MESSAGE', `media.type 非法：${JSON.stringify(item.type)}`, 'media.type 只允许 image / sticker / voice（本代不做文件/视频）');
      }
      if (item.mime !== undefined && item.mime !== null && typeof item.mime !== 'string') {
        return makeWechatError('WECHAT_INVALID_MESSAGE', 'media.mime 必须是字符串', '未知 mime 时省略或传空串');
      }
      const sizeBytes = normalizeNullableCount(item.sizeBytes);
      const durationMs = normalizeNullableCount(item.durationMs);
      const width = normalizeNullableCount(item.width);
      const height = normalizeNullableCount(item.height);
      if (sizeBytes === null || durationMs === null || width === null || height === null) {
        return makeWechatError('WECHAT_INVALID_MESSAGE', 'media 的 sizeBytes/durationMs/width/height 必须是非负数字', '未知时省略或传 0');
      }
      media.push({ mediaId, type: item.type, mime: optionalString(item.mime, ''), sizeBytes, durationMs, width, height });
    }
  }

  const quotedMe = looseBool(raw.quotedMe) || (quote ? quote.quotedMe : false);
  return {
    ok: true,
    message: {
      msgId,
      chatId,
      chatType: raw.chatType,
      senderId,
      senderName: raw.senderName,
      text: typeof raw.text === 'string' ? raw.text : '',
      timestamp,
      mentionedMe: looseBool(raw.mentionedMe),
      quote,
      quotedMe,
      media,
    },
  };
}

/**
 * 发送请求校验与归一（桥接 → 小助手，或 outbox 内的发送项）。
 * 公共必填：kind（text|image|sticker|voice）、chatId、chatType、clientMsgId（幂等键，格式见 CLIENT_MSG_ID_RE）。
 * text：text 非空白且 ≤ WECHAT_MAX_TEXT_CHARS 码点；可选 quoteMessageId（非空字符串）。
 * image/sticker/voice：filePath 非空字符串（由桥接从受控库/会话收到的媒体解析出的本地绝对路径）；voice 可选 durationMs。
 * 返回的 request 只含契约字段；未声明字段不会透传给小助手。
 */
export function validateSendRequest(raw) {
  if (!isPlainObject(raw)) {
    return makeWechatError('WECHAT_INVALID_SEND_REQUEST', '发送请求必须是 JSON 对象', '见 docs/WECHAT-PROTOCOL.md 的发送请求结构');
  }
  if (!SEND_KINDS.includes(raw.kind)) {
    return makeWechatError('WECHAT_INVALID_SEND_REQUEST', `kind 非法：${JSON.stringify(raw.kind)}`, 'kind 只允许 text / image / sticker / voice');
  }
  const chatId = nonEmptyString(raw.chatId);
  if (!chatId) return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'chatId 缺失或为空', '必须指明发送目标会话');
  if (!CHAT_TYPES.includes(raw.chatType)) {
    return makeWechatError('WECHAT_INVALID_SEND_REQUEST', `chatType 非法：${JSON.stringify(raw.chatType)}`, 'chatType 只允许 "private" 或 "group"');
  }
  if (!isValidClientMsgId(raw.clientMsgId)) {
    return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'clientMsgId 缺失或格式不符', '幂等键：8–80 位，以字母或数字开头，只含字母数字与 . _ : -；重试时保持不变');
  }

  const base = { kind: raw.kind, chatId, chatType: raw.chatType, clientMsgId: raw.clientMsgId };
  if (raw.kind === 'text') {
    if (typeof raw.text !== 'string' || raw.text.trim() === '') {
      return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'text 发送必须有非空 text 字符串', '空文本不要发送；回复分条请先调用 splitWechatReply');
    }
    if (codePointLength(raw.text) > WECHAT_MAX_TEXT_CHARS) {
      return makeWechatError('WECHAT_TEXT_TOO_LONG', `单条 text 超过 ${WECHAT_MAX_TEXT_CHARS} 字符上限`, '请先分条；每条气泡不能超过单条上限');
    }
    const request = { ...base, text: raw.text };
    if (raw.quoteMessageId !== undefined && raw.quoteMessageId !== null && raw.quoteMessageId !== '') {
      const q = nonEmptyString(raw.quoteMessageId);
      if (!q) return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'quoteMessageId 必须是非空字符串', '不引用时省略该字段或传 null');
      request.quoteMessageId = q;
    }
    // P74-S9 R29：可选草稿占位（实验性，默认不传）。仅纯文字、不带引用、显式 enabled=true 时进归一结果；
    // enabled=false / null / 省略一律不出现在 request 里（离线/旧调用方零影响）。非文字 kind 不读取该字段。
    const td = raw.typingDraft;
    if (td !== undefined && td !== null) {
      if (!isPlainObject(td)) {
        return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'typingDraft 必须是对象或 null', '形如 {"enabled": true, "holdMs": 3200}；不启用时省略或传 null');
      }
      if (typeof td.enabled !== 'boolean') {
        return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'typingDraft.enabled 必须是布尔值', '只接受 true/false；不启用时省略 typingDraft');
      }
      if (td.enabled === true && !request.quoteMessageId) {
        const holdMs = td.holdMs;
        if (!Number.isInteger(holdMs) || holdMs < WECHAT_TYPING_DRAFT_MIN_HOLD_MS || holdMs > WECHAT_TYPING_DRAFT_MAX_HOLD_MS) {
          return makeWechatError('WECHAT_INVALID_SEND_REQUEST',
            `typingDraft.holdMs 必须是 ${WECHAT_TYPING_DRAFT_MIN_HOLD_MS}–${WECHAT_TYPING_DRAFT_MAX_HOLD_MS} 的整数毫秒`,
            '由桥接按统一发送节奏算好再传；越界/缺失/非整数一律拒绝，不尝试草稿占位');
        }
        request.typingDraft = { enabled: true, holdMs };
      }
    }
    return { ok: true, request };
  }

  const filePath = nonEmptyString(raw.filePath);
  if (!filePath) {
    return makeWechatError('WECHAT_INVALID_SEND_REQUEST', `${raw.kind} 发送必须有非空 filePath`, '由桥接从受控图片库/表情库/当前会话收到的媒体解析成本地绝对路径后再交给小助手');
  }
  if (filePath.length > 1024 || /[\u0000\r\n]/.test(filePath)) {
    return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'filePath 过长或含非法控制字符', '传本地绝对路径（≤1024 字符），不要带换行或 NUL');
  }
  const request = { ...base, filePath };
  if (raw.kind === 'voice' && raw.durationMs !== undefined && raw.durationMs !== null) {
    if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0 || raw.durationMs > 600000) {
      return makeWechatError('WECHAT_INVALID_SEND_REQUEST', 'voice.durationMs 必须是 0–600000 的有限数字', '可选字段；不知道时长就省略');
    }
    request.durationMs = Math.round(raw.durationMs);
  }
  return { ok: true, request };
}

/**
 * 发送结果归一：外层 ok=形状合法；result.ok=小助手报告发送成功/失败。
 * 成功（raw.ok===true）必须带：至少一个 messageId（或非空 messageIds 数组）、合法 channel、布尔 foregroundTouched。
 *   归一出 result.messageId（第一个）、result.messageIds（全部）、channel、foregroundTouched、deduplicated。
 * 失败（raw.ok===false）必须带失败码（形如 WECHAT_*）；channel 缺省 'unknown'，foregroundTouched 缺省 false；
 *   保留 code/error/hint；若小助手报告了 retryAfterMs 也保留（非负数字）。
 */
export function normalizeSendResult(raw) {
  if (!isPlainObject(raw)) {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', '发送结果必须是 JSON 对象', '见 docs/WECHAT-PROTOCOL.md 的发送返回结构');
  }
  if (typeof raw.ok !== 'boolean') {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', '发送结果必须带布尔 ok', '不能用 "ok": "true" 或省略 ok');
  }
  const channel = raw.channel === undefined || raw.channel === null ? 'unknown' : raw.channel;
  if (!SEND_CHANNELS.includes(channel)) {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', `channel 非法：${JSON.stringify(raw.channel)}`, `channel 只允许 ${SEND_CHANNELS.join(' / ')}`);
  }
  if (raw.foregroundTouched !== undefined && typeof raw.foregroundTouched !== 'boolean') {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', 'foregroundTouched 必须是布尔值', '如实报告是否碰过前台；不确定时不要报成功');
  }
  const foregroundTouched = raw.foregroundTouched === true;

  if (raw.ok === false) {
    const code = nonEmptyString(raw.code);
    if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) {
      return makeWechatError('WECHAT_INVALID_SEND_RESULT', '失败结果必须带大写下划线形式的 code', '例如 WECHAT_SEND_UNKNOWN / WECHAT_FOREGROUND_DENIED / WECHAT_WINDOW_NOT_FOUND');
    }
    const result = {
      ok: false,
      code,
      error: optionalString(raw.error, ''),
      hint: optionalString(raw.hint, ''),
      channel,
      foregroundTouched,
    };
    if (raw.retryAfterMs !== undefined && raw.retryAfterMs !== null) {
      if (typeof raw.retryAfterMs !== 'number' || !Number.isFinite(raw.retryAfterMs) || raw.retryAfterMs < 0) {
        return makeWechatError('WECHAT_INVALID_SEND_RESULT', 'retryAfterMs 必须是非负有限数字', '未知时省略该字段');
      }
      result.retryAfterMs = Math.ceil(raw.retryAfterMs);
    }
    return { ok: true, result };
  }

  // 成功结果：channel 必须明确报出（不是 unknown），且至少有一个 messageId。
  if (channel === 'unknown') {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', '成功的发送结果必须报告具体 channel', `channel 应为 ${SEND_CHANNELS.filter((c) => c !== 'unknown').join(' / ')} 之一`);
  }
  if (typeof raw.foregroundTouched !== 'boolean') {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', '成功的发送结果必须带布尔 foregroundTouched', '如实报告这一条有没有碰前台');
  }
  const ids = [];
  if (raw.messageIds !== undefined && raw.messageIds !== null) {
    if (!Array.isArray(raw.messageIds)) {
      return makeWechatError('WECHAT_INVALID_SEND_RESULT', 'messageIds 必须是字符串数组', '没有多个 id 时只传 messageId');
    }
    for (const id of raw.messageIds) {
      const text = nonEmptyString(id);
      if (!text) return makeWechatError('WECHAT_INVALID_SEND_RESULT', 'messageIds 的每一项必须是非空字符串', '去掉空项或改传单个 messageId');
      if (!ids.includes(text)) ids.push(text);
    }
  }
  if (raw.messageId !== undefined && raw.messageId !== null) {
    const single = nonEmptyString(raw.messageId);
    if (!single) return makeWechatError('WECHAT_INVALID_SEND_RESULT', 'messageId 必须是非空字符串', '没有拿到服务端消息 id 时不要报 ok:true');
    // 同时给了 messageId 与 messageIds 时，以 helper 明确给出的 messageId 为首要 id（去重后置首）。
    const at = ids.indexOf(single);
    if (at >= 0) ids.splice(at, 1);
    ids.unshift(single);
  }
  if (ids.length === 0) {
    return makeWechatError('WECHAT_INVALID_SEND_RESULT', '成功的发送结果必须带 messageId 或 non-empty messageIds', '没拿到消息 id 说明结果未知，应返回 ok:false + WECHAT_SEND_UNKNOWN');
  }
  return {
    ok: true,
    result: {
      ok: true,
      messageId: ids[0],
      messageIds: ids,
      channel,
      foregroundTouched,
      deduplicated: raw.deduplicated === true,
    },
  };
}

/**
 * 健康/版本握手归一。
 * 要求：protocolVersion === 1、wechatVersion 必须是已验收版本 4.2.0.53（否则 WECHAT_VERSION_UNSUPPORTED）、
 *       loggedIn/windowFound 缺省按 false（fail-safe）；已登录时必须给出非空 account.id。
 * 未登录不是校验错误：返回 ok:true 且 health.loggedIn=false，由调用方映射为 WECHAT_NOT_LOGGED_IN。
 */
export function normalizeHelperHealth(raw) {
  if (!isPlainObject(raw)) {
    return makeWechatError('WECHAT_INVALID_HEALTH', '健康响应必须是 JSON 对象', 'GET /health 应返回 {ok:true, protocolVersion, wechatVersion, ...}');
  }
  if (raw.ok === false) {
    return makeWechatError(nonEmptyString(raw.code) || 'WECHAT_HELPER_ERROR', optionalString(raw.error, '小助手报告健康检查失败'), optionalString(raw.hint, '查看小助手日志与 /health 原始响应'));
  }
  if (raw.ok !== undefined && raw.ok !== true) {
    return makeWechatError('WECHAT_INVALID_HEALTH', '健康响应的 ok 必须是布尔值', '正常响应应带 "ok": true');
  }
  const protocolVersion = raw.protocolVersion;
  if (typeof protocolVersion !== 'number' || !Number.isInteger(protocolVersion)) {
    return makeWechatError('WECHAT_INVALID_HEALTH', '健康响应缺少数值 protocolVersion', `当前桥接协议版本为 ${WECHAT_PROTOCOL_VERSION}`);
  }
  if (protocolVersion !== WECHAT_PROTOCOL_VERSION) {
    return makeWechatError('WECHAT_PROTOCOL_UNSUPPORTED', `协议版本不符：小助手 ${protocolVersion}，桥接要求 ${WECHAT_PROTOCOL_VERSION}`, '升级/回退小助手到与桥接同一版本的契约；不要绕过握手');
  }
  if (typeof raw.wechatVersion !== 'string' || !raw.wechatVersion.trim()) {
    return makeWechatError('WECHAT_INVALID_HEALTH', '健康响应缺少 wechatVersion', '必须如实报告本机微信版本，例如 4.2.0.53');
  }
  const wechatVersion = raw.wechatVersion.trim();
  if (wechatVersion !== SUPPORTED_WECHAT_VERSION) {
    return makeWechatError(
      'WECHAT_VERSION_UNSUPPORTED',
      `微信版本 ${wechatVersion} 不在已验收范围（只支持 ${SUPPORTED_WECHAT_VERSION}）`,
      `请在本机使用已验收的微信 ${SUPPORTED_WECHAT_VERSION}；版本闸会拒绝发送，不要绕过`,
    );
  }
  if (raw.loggedIn !== undefined && typeof raw.loggedIn !== 'boolean') {
    return makeWechatError('WECHAT_INVALID_HEALTH', 'loggedIn 必须是布尔值', '未知时按未登录处理，不要传字符串');
  }
  if (raw.windowFound !== undefined && typeof raw.windowFound !== 'boolean') {
    return makeWechatError('WECHAT_INVALID_HEALTH', 'windowFound 必须是布尔值', '未知时按 false 处理');
  }
  const loggedIn = raw.loggedIn === true;
  const windowFound = raw.windowFound === true;
  let account = null;
  if (isPlainObject(raw.account)) {
    const id = nonEmptyString(raw.account.id);
    const name = optionalString(raw.account.name, '').trim();
    if (id) account = { id, name };
  }
  if (loggedIn && !account) {
    return makeWechatError('WECHAT_INVALID_HEALTH', 'loggedIn=true 但缺少非空 account.id', '已登录时必须报告当前登录账号的稳定 id（wxid），供账号守卫核对');
  }
  return {
    ok: true,
    health: {
      protocolVersion,
      helperVersion: optionalString(raw.helperVersion, ''),
      wechatVersion,
      supportedVersion: SUPPORTED_WECHAT_VERSION,
      loggedIn,
      windowFound,
      account,
    },
  };
}

/**
 * 小助手标准错误响应归一：`{ok:false, code, error, hint, retryAfterMs?}`。
 * 外层 ok:true 表示形状合法；error 字段是归一后的标准错误对象。
 */
export function normalizeErrorResponse(raw) {
  if (!isPlainObject(raw) || raw.ok !== false) {
    return makeWechatError('WECHAT_INVALID_ERROR_RESPONSE', '错误响应必须是带 "ok": false 的对象', 'HTTP 非 2xx 时仍应返回 JSON 错误体，而不是纯文本/HTML');
  }
  const code = nonEmptyString(raw.code);
  if (!/^[A-Z][A-Z0-9_]{2,63}$/.test(code)) {
    return makeWechatError('WECHAT_INVALID_ERROR_RESPONSE', '错误响应缺少合法 code', '形如 WECHAT_HELPER_NOT_RUNNING 的大写下划线错误码');
  }
  const error = { ok: false, code, error: optionalString(raw.error, ''), hint: optionalString(raw.hint, '') };
  if (raw.retryAfterMs !== undefined && raw.retryAfterMs !== null) {
    if (typeof raw.retryAfterMs !== 'number' || !Number.isFinite(raw.retryAfterMs) || raw.retryAfterMs < 0) {
      return makeWechatError('WECHAT_INVALID_ERROR_RESPONSE', 'retryAfterMs 必须是非负有限数字', '未知时省略该字段');
    }
    error.retryAfterMs = Math.ceil(raw.retryAfterMs);
  }
  return { ok: true, error };
}
