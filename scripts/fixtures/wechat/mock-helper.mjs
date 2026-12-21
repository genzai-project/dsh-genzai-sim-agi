// @domain config-security,bridge
// 微信小助手 HTTP mock（P73-S3）——给 S4/S5/S6 的 Node 测试用；与真实 helper 走同一份
// docs/WECHAT-PROTOCOL.md 契约与 scripts/fixtures/wechat/*.json 夹具。
//
// 用法 A（测试内导入）：
//   import { createMockHelper } from './scripts/fixtures/wechat/mock-helper.mjs';
//   const h = await createMockHelper({ expectedAccount: 'wxid_bot_fixture', sendScript: ['ok-bg-window', 'fail-send-unknown'] });
//   h.url / h.token / h.port / h.state / h.pushMessage(chatId, msg) / h.setHealth({...}) / h.queueSend(...) / h.requests / await h.stop()
// 用法 B（独立进程/给桥接联调）：
//   node scripts/fixtures/wechat/mock-helper.mjs --data-dir <临时目录>            # 写 <data-dir>/helper.json（0600 原子写）
//   node scripts/fixtures/wechat/mock-helper.mjs --state-file <路径> --media-dir <目录>
//
// 与真实 helper 的相同点：只绑 127.0.0.1；每次启动随机令牌；所有端点（含 /health）要
// Authorization: Bearer <token>；错误一律 {ok:false, code, error, hint}；发送端点 200 + 发送结果
// （含 ok:false 的失败结果、clientMsgId 进程内幂等、同 id 发送中 409、换内容 409）；游标/去重/
// 消息结构/发送结果形状都通过 S1 的 normalize* 测试；/v1/moments 互动与 /read 默认 FEATURE_DISABLED。
// 与真实 helper 的不同点：不连真微信（health.adapter='mock', simulated:true）；发送脚本可注入；
// 行为完全确定。它不是真机验证的替身，只用于契约与集成测试。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

export const MOCK_HELPER_VERSION = '0.1.0-s3-mock';
export const MOCK_PROTOCOL_VERSION = 1;
export const MOCK_SUPPORTED_WECHAT_VERSION = '4.2.0.53';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEND_KINDS = ['text', 'image', 'sticker', 'voice'];
const CHAT_TYPES = ['private', 'group'];
const SEND_CHANNELS = ['bg-window', 'uia', 'clipboard', 'ocr', 'unknown'];
const CLIENT_MSG_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,79}$/;
const MAX_BODY_BYTES = 1024 * 1024;
const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;

const readFixture = (rel) => JSON.parse(fs.readFileSync(path.join(HERE, rel), 'utf8'));
const listFixtureDir = (dir) => fs.readdirSync(path.join(HERE, dir)).filter((n) => n.endsWith('.json')).sort().map((n) => readFixture(`${dir}/${n}`));
const copy = (value) => JSON.parse(JSON.stringify(value));
const dedupeByMsgId = (list) => {
  const seen = new Set();
  return list.filter((msg) => {
    const id = msg && msg.msgId;
    if (typeof id !== 'string' || !id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
};
const codePointLength = (text) => Array.from(text).length;
const nonEmptyString = (value) => (typeof value === 'string' ? value.trim() : '');
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const truncId = (value) => {
  const text = String(value ?? '');
  return text.length <= 5 ? (text ? '***' : '') : `${text.slice(0, 3)}***${text.slice(-2)}`;
};

/** 发送脚本字符串 → 共用夹具（send-result/*.json）。也可直接给对象。 */
const SEND_FIXTURE_BY_NAME = {
  'ok-bg-window': 'send-result/ok-bg-window.json',
  'bg-window': 'send-result/ok-bg-window.json',
  'ok-clipboard-multiple': 'send-result/ok-clipboard-multiple.json',
  clipboard: 'send-result/ok-clipboard-multiple.json',
  'fail-foreground-denied': 'send-result/fail-foreground-denied.json',
  'foreground-denied': 'send-result/fail-foreground-denied.json',
  'fail-send-unknown': 'send-result/fail-send-unknown.json',
  'send-unknown': 'send-result/fail-send-unknown.json',
  'fail-version-unsupported': 'send-result/fail-version-unsupported.json',
  'version-unsupported': 'send-result/fail-version-unsupported.json',
};

export function normalizeSendEntry(entry) {
  let value = entry;
  if (typeof entry === 'string') {
    const rel = SEND_FIXTURE_BY_NAME[entry];
    if (!rel) throw new Error(`mock-helper: 未知的发送脚本名 ${JSON.stringify(entry)}`);
    value = { ...readFixture(rel) };
    delete value.clientMsgId;
    delete value.deduplicated;
    if (value.ok === true) { delete value.messageId; delete value.messageIds; } // 成功脚本由 mock 生成自己的 out id
  }
  if (!isPlainObject(value)) throw new Error('mock-helper: 发送脚本项必须是字符串名或对象');
  return copy(value);
}

const DEFAULT_ERROR_TEXT = {
  WECHAT_HELPER_ERROR: ['小助手内部错误', '查看 mock 日志/脚本'],
  WECHAT_FEATURE_DISABLED: ['该能力在当前小助手未开放', 'S3 只返回明确错误，不假装成功'],
  WECHAT_SEND_UNKNOWN: ['发送结果未知', '先只读查询最近消息确认是否已发出；不要立即重发'],
  WECHAT_FOREGROUND_DENIED: ['需要短暂前台通道但被拒绝', '保持后台优先；由主人决定是否开启兜底'],
  WECHAT_VERSION_UNSUPPORTED: ['微信版本不是已验收的 4.2.0.53', '在已验收的微信 4.2.0.53 上运行；版本闸不绕过'],
  WECHAT_NOT_LOGGED_IN: ['微信未登录', '请主人先登录她的小号'],
  WECHAT_ACCOUNT_GUARD_REJECTED: ['当前登录账号不是绑定的微信小号（或认不出）', '确认登录的是她的小号'],
  WECHAT_WINDOW_NOT_FOUND: ['找不到微信主窗口', '保持微信已登录且主窗口可用后重试'],
  WECHAT_RATE_LIMITED: ['限频', '按 retryAfterMs 等待后重试'],
  WECHAT_SEND_IN_PROGRESS: ['同一 clientMsgId 正在发送中', '稍后用同一 clientMsgId 重试以取回结果'],
  WECHAT_INVALID_REQUEST: ['请求非法', '见 docs/WECHAT-PROTOCOL.md'],
  WECHAT_INVALID_SEND_REQUEST: ['发送请求非法', '见 docs/WECHAT-PROTOCOL.md §5'],
  WECHAT_NOT_FOUND: ['对象不存在', '见 docs/WECHAT-PROTOCOL.md'],
  WECHAT_UNAUTHORIZED: ['缺少或错误的访问令牌', '从运行态文件读取本次启动的令牌，用 Authorization: Bearer <token>'],
  WECHAT_TEXT_TOO_LONG: ['单条 text 超过 4000 字符上限', '先分条，缩短后再发'],
};
function errorBody(code, error, hint, extra = {}) {
  const [defaultError, defaultHint] = DEFAULT_ERROR_TEXT[code] ?? ['小助手错误', '见 docs/WECHAT-PROTOCOL.md'];
  return { ok: false, code, error: error ?? defaultError, hint: hint ?? defaultHint, ...extra };
}

function tinyPng() {
  const chunk = (tag, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(tag, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0]))), chunk('IEND', Buffer.alloc(0))]);
}
const TINY_PNG = tinyPng();

const CURSOR_PREFIX = 'mc1.';
const encodeCursor = (index) => CURSOR_PREFIX + Buffer.from(JSON.stringify({ v: 1, i: index })).toString('base64url');
function decodeCursor(cursor, maxIndex) {
  try {
    if (typeof cursor !== 'string' || !cursor.startsWith(CURSOR_PREFIX)) return null;
    const obj = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), 'base64url').toString('utf8'));
    if (!obj || obj.v !== 1 || !Number.isInteger(obj.i) || obj.i < 0 || obj.i > maxIndex) return null;
    return obj.i;
  } catch { return null; }
}

function ensureChat(state, chatId, chatType = 'private', name = '') {
  let chat = state.chats.get(chatId);
  if (!chat) {
    chat = { chatId, chatType: chatId.endsWith('@chatroom') ? 'group' : chatType, name, unreadCount: 0, lastMessageAt: 0, lastMessageId: '' };
    state.chats.set(chatId, chat);
  }
  return chat;
}

/** 构建 mock 的可变状态（纯数据 + Map/Set）。测试可直接通过 handle.state 改。 */
export function createMockState(options = {}) {
  const health = {
    ...readFixture('health/ok-logged-in.json'),
    helperVersion: MOCK_HELPER_VERSION,
    adapter: 'mock',
    simulated: true,
    ...(isPlainObject(options.health) ? options.health : {}),
  };
  if (options.account !== undefined) health.account = options.account;
  if (options.wechatVersion !== undefined) health.wechatVersion = options.wechatVersion;
  if (options.loggedIn !== undefined) health.loggedIn = options.loggedIn;
  if (options.windowFound !== undefined) health.windowFound = options.windowFound;
  const chats = new Map();
  const defaultChats = [
    { chatId: 'wxid_owner_fixture', chatType: 'private', name: '主人', unreadCount: 1 },
    { chatId: 'wxid_friend_fixture', chatType: 'private', name: '朋友', unreadCount: 0 },
    { chatId: '10001@chatroom', chatType: 'group', name: '测试群', unreadCount: 3 },
  ];
  for (const chat of [...defaultChats, ...(Array.isArray(options.chats) ? options.chats : [])]) {
    chats.set(chat.chatId, { chatId: chat.chatId, chatType: chat.chatType, name: chat.name ?? '', unreadCount: chat.unreadCount ?? 0, lastMessageAt: chat.lastMessageAt ?? 0, lastMessageId: chat.lastMessageId ?? '' });
  }
  const messages = new Map();
  const addMessage = (chatId, payload, { fromSelf = false } = {}) => {
    if (!messages.has(chatId)) messages.set(chatId, []);
    messages.get(chatId).push({ fromSelf, payload: copy(payload) });
  };
  if (options.includeFixtureMessages !== false) {
    for (const msg of listFixtureDir('inbound')) {
      if (!chats.has(msg.chatId)) ensureChat({ chats }, msg.chatId, msg.chatType, msg.chatId.endsWith('@chatroom') ? '测试群' : msg.senderName);
      addMessage(msg.chatId, msg);
    }
  }
  const extra = options.messages;
  if (Array.isArray(extra)) for (const msg of extra) { ensureChat({ chats }, msg.chatId, msg.chatType); addMessage(msg.chatId, msg); }
  else if (isPlainObject(extra)) for (const [chatId, list] of Object.entries(extra)) {
    ensureChat({ chats }, chatId, chatId.endsWith('@chatroom') ? 'group' : 'private');
    for (const msg of list ?? []) addMessage(chatId, msg, { fromSelf: Boolean(msg && msg._fromSelf) });
  }
  // 与真实 helper 一致：同一会话内按 timestamp 升序（夹具文件名顺序≠时间顺序；稳定排序保留同刻顺序）。
  for (const list of messages.values()) list.sort((x, y) => (Number(x.payload?.timestamp) || 0) - (Number(y.payload?.timestamp) || 0));
  const members = new Map(Object.entries(options.members ?? {
    '10001@chatroom': [
      { userId: 'wxid_bot_fixture', name: '小助手（夹具）', alias: '', isAdmin: false },
      { userId: 'wxid_friend_fixture', name: '朋友', alias: 'friend', isAdmin: true },
    ],
  }));
  return {
    health, chats, messages, members,
    sendScript: (options.sendScript ?? []).map(normalizeSendEntry),
    defaultSend: normalizeSendEntry(options.defaultSend ?? 'ok-bg-window'),
    expectedAccount: options.expectedAccount ?? null,
    enforceGuards: options.enforceGuards !== false,
    allowUnknownChats: options.allowUnknownChats === true,
    // P74-S9 R29：模拟旧/严格 helper 在发送前 400 拒绝 typingDraft（用于 Node 安全回退普通发送的测试）。
    rejectTypingDraft: options.rejectTypingDraft === true,
    sent: [],
    idem: new Map(),
    outCounter: 0,
    moments: copy(options.moments ?? []),
    momentsEnabled: options.momentsEnabled !== false,
    momentActions: options.momentActions === true,
    momentIdem: new Map(),
    momentActionLog: [],
    momentCounter: 0,
    // P73-S6：朋友圈动作脚本（与发送脚本类似：字符串名/对象；ok:false → HTTP 200 失败结果；raise → HTTP 500 错误对象）
    momentScript: Array.isArray(options.momentScript) ? options.momentScript.map(copy) : [],
    markRead: options.markRead === true,
    readMarkers: [],
    mediaFail: new Set(options.mediaFail ?? []),
    mediaBytes: new Map(Object.entries(options.mediaBytes ?? {})),
  };
}

function guardFailure(state) {
  if (!state.enforceGuards) return null;
  const h = state.health;
  if (h.ok === false) return { code: typeof h.code === 'string' && h.code ? h.code : 'WECHAT_HELPER_ERROR', error: h.error, hint: h.hint };
  if (h.wechatVersion !== MOCK_SUPPORTED_WECHAT_VERSION) return { code: 'WECHAT_VERSION_UNSUPPORTED', error: `微信版本 ${h.wechatVersion} 不在已验收范围（只支持 ${MOCK_SUPPORTED_WECHAT_VERSION}）`, hint: '不要绕过版本闸；在已验收的微信 4.2.0.53 上运行' };
  if (h.loggedIn !== true) return { code: 'WECHAT_NOT_LOGGED_IN' };
  const accountId = isPlainObject(h.account) ? nonEmptyString(h.account.id) : '';
  if (!accountId) return { code: 'WECHAT_ACCOUNT_GUARD_REJECTED', error: '认不出当前登录的小号' };
  if (!state.expectedAccount) return null; // mock 默认不强制账号绑定；真实 helper 未配置 --expected-account 时会拒绝发送
  if (accountId !== state.expectedAccount) return { code: 'WECHAT_ACCOUNT_GUARD_REJECTED', error: '当前登录账号不是绑定的微信小号，未发送' };
  if (h.windowFound !== true) return { code: 'WECHAT_WINDOW_NOT_FOUND' };
  return null;
}

/** 校验发送请求（严格按协议 §5；kind 来自路径）；返回 {ok:true, request} 或 {ok:false,status,body}。 */
export function validateSendBody(kind, raw) {
  const bad = (code, error, hint) => ({ ok: false, status: 400, body: errorBody(code, error, hint) });
  if (!SEND_KINDS.includes(kind)) return bad('WECHAT_INVALID_SEND_REQUEST', `未知的发送类型：${JSON.stringify(kind)}`, 'kind 只允许 text / image / sticker / voice');
  if (!isPlainObject(raw)) return bad('WECHAT_INVALID_SEND_REQUEST', '发送请求必须是 JSON 对象', '见 docs/WECHAT-PROTOCOL.md §5');
  const chatId = nonEmptyString(raw.chatId);
  if (!chatId) return bad('WECHAT_INVALID_SEND_REQUEST', 'chatId 缺失或为空', '必须指明发送目标会话');
  if (!CHAT_TYPES.includes(raw.chatType)) return bad('WECHAT_INVALID_SEND_REQUEST', 'chatType 非法', 'chatType 只允许 private 或 group');
  if (typeof raw.clientMsgId !== 'string' || !CLIENT_MSG_ID_RE.test(raw.clientMsgId)) return bad('WECHAT_INVALID_SEND_REQUEST', 'clientMsgId 缺失或格式不符', '幂等键：8–80 位，以字母或数字开头，只含字母数字与 . _ : -');
  const base = { kind, chatId, chatType: raw.chatType, clientMsgId: raw.clientMsgId };
  if (kind === 'text') {
    if (typeof raw.text !== 'string' || raw.text.trim() === '') return bad('WECHAT_INVALID_SEND_REQUEST', 'text 发送必须有非空 text 字符串', '空文本不要发送');
    if (codePointLength(raw.text) > 4000) return bad('WECHAT_TEXT_TOO_LONG', '单条 text 超过 4000 字符上限', '先分条；每条气泡不能超过单条上限');
    const request = { ...base, text: raw.text };
    if (raw.quoteMessageId !== undefined && raw.quoteMessageId !== null && raw.quoteMessageId !== '') {
      const q = nonEmptyString(raw.quoteMessageId);
      if (!q) return bad('WECHAT_INVALID_SEND_REQUEST', 'quoteMessageId 必须是非空字符串', '不引用时省略该字段或传 null');
      request.quoteMessageId = q;
    }
    // P74-S9 R29：可选草稿占位（与 src/wechat/protocol.js 同口径）；enabled=false/省略不进请求。
    if (raw.typingDraft !== undefined && raw.typingDraft !== null) {
      const td = raw.typingDraft;
      if (!isPlainObject(td)) return bad('WECHAT_INVALID_SEND_REQUEST', 'typingDraft 必须是对象或 null', '形如 {"enabled": true, "holdMs": 3200}');
      if (typeof td.enabled !== 'boolean') return bad('WECHAT_INVALID_SEND_REQUEST', 'typingDraft.enabled 必须是布尔值', '只接受 true/false');
      if (td.enabled === true && !request.quoteMessageId) {
        if (!Number.isInteger(td.holdMs) || td.holdMs < 200 || td.holdMs > 15000) {
          return bad('WECHAT_INVALID_SEND_REQUEST', 'typingDraft.holdMs 必须是 200–15000 的整数毫秒', '由桥接按统一发送节奏算好再传');
        }
        request.typingDraft = { enabled: true, holdMs: td.holdMs };
      }
    }
    return { ok: true, request };
  }
  const filePath = nonEmptyString(raw.filePath);
  if (!filePath) return bad('WECHAT_INVALID_SEND_REQUEST', `${kind} 发送必须有非空 filePath`, '由桥接从受控媒体解析成本地绝对路径后再交给小助手');
  if (filePath.length > 1024 || /[\u0000\r\n]/.test(filePath)) return bad('WECHAT_INVALID_SEND_REQUEST', 'filePath 过长或含非法控制字符', '传本地绝对路径（≤1024 字符），不要带换行或 NUL');
  const request = { ...base, filePath };
  if (kind === 'voice' && raw.durationMs !== undefined && raw.durationMs !== null) {
    if (typeof raw.durationMs !== 'number' || !Number.isFinite(raw.durationMs) || raw.durationMs < 0 || raw.durationMs > 600000) return bad('WECHAT_INVALID_SEND_REQUEST', 'voice.durationMs 必须是 0–600000 的有限数字', '可选字段；不知道时长就省略');
    request.durationMs = Math.round(raw.durationMs);
  }
  return { ok: true, request };
}

/**
 * 创建并启动 mock 小助手（绑 127.0.0.1，随机端口）。
 * @param {object} options 见文件头；常用：token, port, expectedAccount, health, sendScript, defaultSend, mediaDir, moments, momentsEnabled, momentActions, markRead, mediaFail, mediaBytes
 * @returns {Promise<{url:string, port:number, token:string, state:object, requests:Array, pushMessage:Function, setHealth:Function, queueSend:Function, stop:Function}>}
 */
export async function createMockHelper(options = {}) {
  const token = typeof options.token === 'string' && options.token ? options.token : crypto.randomBytes(32).toString('base64url');
  const state = createMockState(options);
  let mediaDir = options.mediaDir;
  let ownMediaDir = false;
  if (!mediaDir) { mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-s3-mock-media-')); ownMediaDir = true; }
  fs.mkdirSync(mediaDir, { recursive: true });
  const requests = [];

  const sendJson = (res, status, payload, close = false) => {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' };
    if (close) headers.Connection = 'close';
    res.writeHead(status, headers);
    res.end(data);
  };

  async function readBody(req, res) {
    return await new Promise((resolve) => {
      const chunks = []; let size = 0; let over = false;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) { over = true; chunks.length = 0; return; }
        if (!over) chunks.push(chunk);
      });
      req.on('end', () => resolve(over ? { over: true } : { buffer: Buffer.concat(chunks) }));
      req.on('error', () => resolve({ error: true }));
    });
  }
  const parseJson = (buffer, code) => {
    if (!buffer || !buffer.length) return { error: errorBody(code, '请求体为空，需要 JSON 对象', '请求体必须是 JSON 对象') };
    try {
      const parsed = JSON.parse(buffer.toString('utf8'));
      if (!isPlainObject(parsed)) return { error: errorBody(code, '请求体必须是 JSON 对象', '不要传数组/字符串/数字') };
      return { value: parsed };
    } catch { return { error: errorBody(code, '请求体不是合法的 UTF-8 JSON', '请求体必须是单个 JSON 对象') }; }
  };

  function pruneIdem(map, now) {
    for (const [key, entry] of map) if (entry.state === 'done' && now - entry.at > IDEMPOTENCY_TTL_MS) map.delete(key);
  }

  /** 返回 {status, body}；由路由统一写回。 */
  async function handleSend(kind, raw) {
    // P74-S9 R29 测试钩子：模拟「不支持 typingDraft 的旧/严格 helper」在进入发送与幂等表之前 400 拒绝。
    if (state.rejectTypingDraft === true && isPlainObject(raw) && Object.prototype.hasOwnProperty.call(raw, 'typingDraft')) {
      return { status: 400, body: errorBody('WECHAT_INVALID_REQUEST', 'unknown field typingDraft', 'mock: 该 helper 不支持草稿占位') };
    }
    const checked = validateSendBody(kind, raw);
    if (!checked.ok) return { status: checked.status, body: checked.body };
    const req = checked.request;
    let chat = state.chats.get(req.chatId);
    if (!chat) {
      if (!state.allowUnknownChats) return { status: 404, body: errorBody('WECHAT_NOT_FOUND', '会话不存在', '先调用 GET /v1/chats 获取有效 chatId') };
      chat = { chatId: req.chatId, chatType: req.chatType, name: '' };
    }
    if (chat.chatType !== req.chatType) return { status: 400, body: errorBody('WECHAT_INVALID_SEND_REQUEST', 'chatType 与目标会话的真实类型不符', '群聊传 group，私聊传 private') };
    const fingerprint = JSON.stringify([kind, req.chatId, req.chatType, req.text ?? null, req.quoteMessageId ?? null, req.filePath ?? null, req.durationMs ?? null]);
    const now = Date.now();
    pruneIdem(state.idem, now);
    const existing = state.idem.get(req.clientMsgId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return { status: 409, body: errorBody('WECHAT_INVALID_REQUEST', 'clientMsgId 已被用于另一条不同的发送请求', '每个不同的气泡/发送动作使用新的 clientMsgId；同一请求重试才复用') };
      if (existing.state === 'pending') return { status: 409, body: errorBody('WECHAT_SEND_IN_PROGRESS') };
      return { status: 200, body: { ...copy(existing.result), deduplicated: true } };
    }
    const entry = { state: 'pending', fingerprint, result: null, at: now };
    state.idem.set(req.clientMsgId, entry);
    const cid = req.clientMsgId;
    let result;
    try {
      const guard = guardFailure(state);
      if (guard) {
        result = { ok: false, clientMsgId: cid, code: guard.code, error: guard.error ?? DEFAULT_ERROR_TEXT[guard.code]?.[0] ?? '', hint: guard.hint ?? DEFAULT_ERROR_TEXT[guard.code]?.[1] ?? '', channel: 'unknown', foregroundTouched: false };
      } else {
        const behavior = state.sendScript.length ? state.sendScript.shift() : copy(state.defaultSend);
        state.sent.push({ kind, chatId: req.chatId, chatType: req.chatType, clientMsgId: cid, text: req.text ?? null, quoteMessageId: req.quoteMessageId ?? null, filePath: req.filePath ?? null, durationMs: req.durationMs ?? null, ...(req.typingDraft ? { typingDraft: copy(req.typingDraft) } : {}), at: Date.now() });
        const delayMs = Number(behavior.sleepMs ?? 0);
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        if (behavior.raise) {
          if (behavior.raise === 'Error') throw new Error('mock send raised');
          result = { ok: false, clientMsgId: cid, code: behavior.raise, error: behavior.error ?? '适配层抛出异常', hint: behavior.hint ?? '先只读对账', channel: 'unknown', foregroundTouched: false };
        } else if (behavior.ok !== true) {
          result = {
            ok: false, clientMsgId: cid, code: behavior.code ?? 'WECHAT_HELPER_ERROR',
            error: behavior.error ?? DEFAULT_ERROR_TEXT[behavior.code]?.[0] ?? '发送失败',
            hint: behavior.hint ?? DEFAULT_ERROR_TEXT[behavior.code]?.[1] ?? '',
            channel: SEND_CHANNELS.includes(behavior.channel) ? behavior.channel : 'unknown',
            foregroundTouched: behavior.foregroundTouched === true,
          };
          if (typeof behavior.retryAfterMs === 'number' && Number.isFinite(behavior.retryAfterMs) && behavior.retryAfterMs >= 0) result.retryAfterMs = Math.ceil(behavior.retryAfterMs);
          } else {
          let ids = Array.isArray(behavior.messageIds) ? [...behavior.messageIds] : (typeof behavior.messageId === 'string' && behavior.messageId ? [behavior.messageId] : null);
          if (ids === null && behavior.omitIds !== true) ids = [`wxmsg-mock-out-${String(++state.outCounter).padStart(4, '0')}`];
          if (!ids || !ids.length) {
            // 报告成功却拿不到可验证的消息 id：绝不报成功（与真实 helper 同口径）
            result = { ok: false, clientMsgId: cid, code: 'WECHAT_SEND_UNKNOWN', error: '发送通道报告成功但没有给出可验证的消息 id，结果未知', hint: '先只读查询最近消息确认是否已经发出；不要当作已发送', channel: 'unknown', foregroundTouched: false };
          } else {
            const outMsg = { msgId: ids[0], chatId: req.chatId, chatType: req.chatType, senderId: nonEmptyString(state.health.account?.id) || 'wxid_bot_fixture', senderName: typeof state.health.account?.name === 'string' ? state.health.account.name : '', text: req.text ?? '', timestamp: Date.now(), mentionedMe: false, quote: null, quotedMe: false, media: [] };
            if (!state.messages.has(req.chatId)) state.messages.set(req.chatId, []);
            state.messages.get(req.chatId).push({ fromSelf: true, payload: outMsg });
            result = { ok: true, clientMsgId: cid, messageId: ids[0], messageIds: ids, channel: behavior.channel !== undefined ? behavior.channel : 'uia', foregroundTouched: 'foregroundTouched' in behavior ? behavior.foregroundTouched : true, deduplicated: false };
          }
        }
      }
    } catch (error) {
      result = { ok: false, clientMsgId: cid, code: 'WECHAT_SEND_UNKNOWN', error: '发送过程中出现异常，结果未知', hint: '先只读对账；不要立即重发', channel: 'unknown', foregroundTouched: false };
    }
    state.idem.set(cid, { state: 'done', fingerprint, result: copy(result), at: Date.now() });
    return { status: 200, body: result };
  }

  function getMessagesPage(chatId, query) {
    if (!state.chats.has(chatId)) return { status: 404, body: errorBody('WECHAT_NOT_FOUND', '会话不存在', '先调用 GET /v1/chats 获取有效 chatId') };
    const since = query.get('since') || null;
    const before = query.get('before') || null;
    if (since && before) return { status: 400, body: errorBody('WECHAT_INVALID_REQUEST', 'since 与 before 不能同时使用', '增量轮询传 since；翻历史传 before') };
    let limit = 50;
    const rawLimit = query.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^[+-]?\d+$/.test(rawLimit.trim())) return { status: 400, body: errorBody('WECHAT_INVALID_REQUEST', 'limit 必须是整数', 'limit 取值 1–100，越界会被夹紧') };
      limit = Math.max(1, Math.min(100, Number.parseInt(rawLimit.trim(), 10)));
    }
    const raw = state.messages.get(chatId) ?? [];
    const inbound = raw.map((entry, index) => ({ index, payload: entry.payload })).filter((_, i) => !raw[i].fromSelf);
    if (since) {
      const idx = decodeCursor(since, raw.length);
      if (idx === null) return { status: 404, body: errorBody('WECHAT_NOT_FOUND', '游标无效或已失效', '重新不带 since 拉取最近一页，再用返回的 nextCursor；桥接按 msgId 去重') };
      const cand = inbound.filter((item) => item.index >= idx);
      const taken = cand.slice(0, limit);
      const nextIndex = taken.length ? taken[taken.length - 1].index + 1 : idx;
      return { status: 200, body: { ok: true, messages: dedupeByMsgId(taken.map((item) => copy(item.payload))), nextCursor: encodeCursor(nextIndex), hasMore: inbound.some((item) => item.index >= nextIndex) } };
    }
    if (before) {
      const target = raw.findIndex((entry) => entry.payload && entry.payload.msgId === before);
      if (target < 0) return { status: 404, body: errorBody('WECHAT_NOT_FOUND', 'before 指定的消息不存在', '用上一页 messages[0].msgId 作为 before') };
      const cand = inbound.filter((item) => item.index < target);
      const hasMore = cand.length > limit;
      return { status: 200, body: { ok: true, messages: dedupeByMsgId(cand.slice(-limit).map((item) => copy(item.payload))), nextCursor: null, hasMore } };
    }
    const hasMore = inbound.length > limit;
    return { status: 200, body: { ok: true, messages: dedupeByMsgId(inbound.slice(-limit).map((item) => copy(item.payload))), nextCursor: encodeCursor(raw.length), hasMore } };
  }

  function getMoments(query) {
    if (!state.momentsEnabled) return { status: 409, body: errorBody('WECHAT_FEATURE_DISABLED', '朋友圈读取在当前适配层未启用', 'S6 真机验证后开放') };
    let limit = 20;
    const rawLimit = query.get('limit');
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^[+-]?\d+$/.test(rawLimit.trim())) return { status: 400, body: errorBody('WECHAT_INVALID_REQUEST', 'limit 必须是整数', 'limit 1–50，越界夹紧') };
      limit = Math.max(1, Math.min(50, Number.parseInt(rawLimit.trim(), 10)));
    }
    const before = query.get('before') || null;
    let offset = 0;
    if (before !== null) {
      if (!/^\d+$/.test(before)) return { status: 404, body: errorBody('WECHAT_NOT_FOUND', 'before 游标无效', '使用上一页返回的 nextCursor') };
      offset = Number.parseInt(before, 10);
      if (offset > state.moments.length) return { status: 404, body: errorBody('WECHAT_NOT_FOUND', 'before 游标无效', '使用上一页返回的 nextCursor') };
    }
    const page = state.moments.slice(offset, offset + limit);
    const nextCursor = offset + limit < state.moments.length ? String(offset + limit) : null;
    return { status: 200, body: { ok: true, moments: copy(page), nextCursor } };
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const rawSegs = url.pathname.split('/').slice(1);
    let segs = null;
    try { segs = rawSegs.map((s) => decodeURIComponent(s)); } catch { segs = null; }
    const method = req.method || 'GET';
    const record = { method, pathname: url.pathname, status: 500 };
    requests.push(record);
    if (requests.length > 500) requests.shift();
    // 鉴权：所有端点（含 /health）
    const auth = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    const match = /^bearer\s+(.+)$/i.exec(auth);
    if (!match || match[1].trim() !== token) {
      record.status = 401;
      await readBody(req, res);
      return sendJson(res, 401, errorBody('WECHAT_UNAUTHORIZED'));
    }
    const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readBody(req, res) : null;
    if (body && body.over) { record.status = 400; return sendJson(res, 400, errorBody('WECHAT_INVALID_REQUEST', '请求体过大（上限 1 MiB）', '媒体文件不内嵌 base64'), true); }
    if (segs === null || segs.some((s) => s === '')) { record.status = 404; return sendJson(res, 404, errorBody('WECHAT_NOT_FOUND', '接口不存在', '见 docs/WECHAT-PROTOCOL.md 的端点清单')); }
    const [a, b, c, d, e] = segs;
    const wrongMethod = (allowed) => { record.status = 405; return sendJson(res, 405, errorBody('WECHAT_INVALID_REQUEST', `方法 ${method} 不被该端点支持`, `该端点只支持 ${allowed}`)); };
    try {
      if (segs.length === 1 && a === 'health') {
        if (method !== 'GET') return wrongMethod('GET');
        record.status = 200;
        return sendJson(res, 200, copy(state.health));
      }
      if (segs.length === 2 && a === 'v1' && b === 'chats') {
        if (method !== 'GET') return wrongMethod('GET');
        const chats = [...state.chats.values()].map((chat) => {
          const raw = state.messages.get(chat.chatId) ?? [];
          let lastMessageAt = chat.lastMessageAt ?? 0; let lastMessageId = chat.lastMessageId ?? '';
          if (!lastMessageAt) for (let i = raw.length - 1; i >= 0; i -= 1) { const p = raw[i].payload; if (p && typeof p.timestamp === 'number') { lastMessageAt = p.timestamp; lastMessageId = p.msgId ?? ''; break; } }
          return { chatId: chat.chatId, chatType: chat.chatType, name: chat.name ?? '', lastMessageAt, unreadCount: chat.unreadCount ?? 0, lastMessageId };
        }).sort((x, y) => (y.lastMessageAt - x.lastMessageAt) || x.chatId.localeCompare(y.chatId));
        record.status = 200;
        return sendJson(res, 200, { ok: true, chats });
      }
      if (segs.length === 2 && a === 'v1' && b === 'moments') {
        if (method !== 'GET') return wrongMethod('GET');
        const out = getMoments(url.searchParams); record.status = out.status; return sendJson(res, out.status, out.body);
      }
      if (segs.length === 4 && a === 'v1' && b === 'chats' && d === 'messages') {
        if (method !== 'GET') return wrongMethod('GET');
        const out = getMessagesPage(c, url.searchParams); record.status = out.status; return sendJson(res, out.status, out.body);
      }
      if (segs.length === 4 && a === 'v1' && b === 'chats' && d === 'members') {
        if (method !== 'GET') return wrongMethod('GET');
        const chat = state.chats.get(c);
        if (!chat) { record.status = 404; return sendJson(res, 404, errorBody('WECHAT_NOT_FOUND', '会话不存在', '先调用 GET /v1/chats 获取有效 chatId')); }
        if (chat.chatType !== 'group') { record.status = 404; return sendJson(res, 404, errorBody('WECHAT_NOT_FOUND', '私聊会话没有群成员列表', '只有群聊支持成员查询')); }
        const members = (state.members.get(c) ?? []).map((m) => ({ userId: m.userId, name: m.name ?? '', alias: m.alias ?? '', isAdmin: m.isAdmin === true }));
        record.status = 200; return sendJson(res, 200, { ok: true, members });
      }
      if (segs.length === 4 && a === 'v1' && b === 'chats' && d === 'read') {
        if (method !== 'POST') return wrongMethod('POST');
        const chat = state.chats.get(c);
        if (!chat) { record.status = 404; return sendJson(res, 404, errorBody('WECHAT_NOT_FOUND', '会话不存在', '先调用 GET /v1/chats 获取有效 chatId')); }
        let parsed = {};
        if (body.buffer.length) { const p = parseJson(body.buffer, 'WECHAT_INVALID_REQUEST'); if (p.error) { record.status = 400; return sendJson(res, 400, p.error); } parsed = p.value; }
        if (parsed.upToMessageId !== undefined && parsed.upToMessageId !== null && (typeof parsed.upToMessageId !== 'string' || !parsed.upToMessageId.trim())) { record.status = 400; return sendJson(res, 400, errorBody('WECHAT_INVALID_REQUEST', 'upToMessageId 必须是非空字符串', '不指定时省略或传 null')); }
        if (!state.markRead) { record.status = 409; return sendJson(res, 409, errorBody('WECHAT_FEATURE_DISABLED', '标记已读在当前小助手未开放', 'S3 不假报成功；真机已读回写待验证')); }
        state.readMarkers.push({ chatId: c, upToMessageId: parsed.upToMessageId ?? null });
        record.status = 200; return sendJson(res, 200, { ok: true });
      }
      if (segs.length === 5 && a === 'v1' && b === 'messages' && d === 'media') {
        if (method !== 'GET') return wrongMethod('GET');
        const msgId = c; const mediaId = e;
        let found = null; let foundMsg = null;
        for (const list of state.messages.values()) {
          for (const entry of list) {
            const p = entry.payload;
            if (p && p.msgId === msgId) { foundMsg = p; const m = (p.media ?? []).find((x) => x && x.mediaId === mediaId); if (m) { found = m; break; } }
          }
          if (found) break;
        }
        if (!found) { record.status = 404; return sendJson(res, 404, errorBody('WECHAT_NOT_FOUND', '媒体不存在或不属于该消息', '用该消息 media[].mediaId 重试')); }
        if (state.mediaFail.has(mediaId) || state.mediaFail.has(`${msgId}|${mediaId}`)) { record.status = 500; return sendJson(res, 500, errorBody('WECHAT_HELPER_ERROR', '媒体下载失败（mock 脚本注入）', '稍后重试')); }
        const key = `${msgId}|${mediaId}`;
        let data; let mime; let width = 0; let height = 0;
        let forcedMime = ''; let forcedExt = '';
        if (state.mediaBytes.has(key)) {
          const raw = state.mediaBytes.get(key);
          if (raw && typeof raw === 'object' && !Buffer.isBuffer(raw) && !(raw instanceof Uint8Array) && raw.bytes !== undefined) {
            data = Buffer.from(raw.bytes);
            if (typeof raw.mime === 'string') forcedMime = raw.mime;
            if (typeof raw.ext === 'string' && /^[a-z0-9]{1,8}$/i.test(raw.ext)) forcedExt = raw.ext.toLowerCase();
          } else data = Buffer.from(raw);
        } else if (found.type === 'voice') data = Buffer.concat([Buffer.from('#!SILK_V3mock-'), crypto.createHash('sha256').update(key).digest().subarray(0, 16)]); else data = TINY_PNG;
        if (found.type === 'voice') { mime = 'audio/silk'; } else { mime = 'image/png'; width = 1; height = 1; }
        if (forcedMime) mime = forcedMime;
        const ext = forcedExt || (mime === 'audio/wav' || mime === 'audio/x-wav' ? 'wav' : (mime === 'audio/mpeg' ? 'mp3' : (found.type === 'voice' ? 'silk' : 'png')));
        const filename = `${crypto.createHash('sha256').update(key).digest('hex').slice(0, 24)}.${ext}`;
        const outPath = path.join(path.resolve(mediaDir), filename);
        fs.writeFileSync(outPath, data);
        record.status = 200;
        return sendJson(res, 200, { ok: true, media: { mediaId, type: found.type, mime, sizeBytes: data.length, durationMs: Math.max(0, Math.trunc(Number(found.durationMs ?? 0))), width, height, path: outPath } });
      }
      if (segs.length === 3 && a === 'v1' && b === 'send') {
        if (method !== 'POST') return wrongMethod('POST');
        const p = parseJson(body.buffer, 'WECHAT_INVALID_SEND_REQUEST');
        if (p.error) { record.status = 400; return sendJson(res, 400, p.error); }
        const out = await handleSend(c, p.value);
        record.status = out.status;
        return sendJson(res, out.status, out.body);
      }
      if (segs.length === 3 && a === 'v1' && b === 'moments' && ['like', 'comment', 'publish'].includes(c)) {
        if (method !== 'POST') return wrongMethod('POST');
        const p = parseJson(body.buffer, 'WECHAT_INVALID_REQUEST');
        if (p.error) { record.status = 400; return sendJson(res, 400, p.error); }
        const action = c; const rawBody = p.value;
        const bad = (error, hint) => { record.status = 400; return sendJson(res, 400, errorBody('WECHAT_INVALID_REQUEST', error, hint)); };
        if (typeof rawBody.clientMsgId !== 'string' || !CLIENT_MSG_ID_RE.test(rawBody.clientMsgId)) return bad('clientMsgId 缺失或格式不符', '8–80 位，以字母或数字开头，只含字母数字与 . _ : -');
        if ((action === 'like' || action === 'comment') && !nonEmptyString(rawBody.momentId)) return bad('momentId 缺失', '给出要互动的朋友圈动态 id');
        if (action === 'comment' && (typeof rawBody.text !== 'string' || !rawBody.text.trim())) return bad('评论 text 必须是非空字符串', '空评论不要发送');
        if (action === 'comment' && rawBody.text.length > 4000) return bad('评论 text 过长', '缩短到 4000 字以内');
        if (action === 'comment' && rawBody.replyToCommentId !== undefined && rawBody.replyToCommentId !== null && nonEmptyString(rawBody.replyToCommentId) === '') return bad('replyToCommentId 必须是非空字符串', '不回复具体评论时省略');
        if (action === 'publish') {
          if (typeof rawBody.text !== 'string' && rawBody.mediaPaths === undefined) return bad('发布需要 text 或 mediaPaths', '至少给出文字或媒体列表');
          if (rawBody.mediaPaths !== undefined && (!Array.isArray(rawBody.mediaPaths) || !rawBody.mediaPaths.every((x) => typeof x === 'string'))) return bad('mediaPaths 必须是字符串数组', '见协议 §6');
        }
        if (!state.momentActions) { record.status = 409; return sendJson(res, 409, errorBody('WECHAT_FEATURE_DISABLED', '朋友圈互动在当前小助手未开放', 'mock 默认同 S3：momentActions:true 才开放成功路径')); }
        const fingerprint = JSON.stringify([action, rawBody.momentId ?? null, rawBody.text ?? null, rawBody.replyToCommentId ?? null, rawBody.mediaPaths ?? null]);
        const existing = state.momentIdem.get(rawBody.clientMsgId);
        if (existing) {
          if (existing.fingerprint !== fingerprint) { record.status = 409; return sendJson(res, 409, errorBody('WECHAT_INVALID_REQUEST', 'clientMsgId 已被用于另一条不同的朋友圈请求', '不同动作使用新的 clientMsgId')); }
          record.status = 200; return sendJson(res, 200, { ...copy(existing.result), deduplicated: true });
        }
        const behavior = state.momentScript.length ? copy(state.momentScript.shift()) : {};
        if (behavior.raise) {
          const code = typeof behavior.raise === 'string' && /^WECHAT_/.test(behavior.raise) ? behavior.raise : 'WECHAT_HELPER_ERROR';
          record.status = 500; return sendJson(res, 500, errorBody(code, behavior.error, behavior.hint));
        }
        const n = ++state.momentCounter;
        let result;
        if (behavior.ok === false) {
          const code = typeof behavior.code === 'string' && behavior.code ? behavior.code : 'WECHAT_HELPER_ERROR';
          result = { ok: false, clientMsgId: rawBody.clientMsgId, code, error: behavior.error ?? DEFAULT_ERROR_TEXT[code]?.[0] ?? '朋友圈操作失败', hint: behavior.hint ?? DEFAULT_ERROR_TEXT[code]?.[1] ?? '', channel: SEND_CHANNELS.includes(behavior.channel) ? behavior.channel : 'unknown', foregroundTouched: behavior.foregroundTouched === true, deduplicated: false };
          if (typeof behavior.retryAfterMs === 'number' && Number.isFinite(behavior.retryAfterMs) && behavior.retryAfterMs >= 0) result.retryAfterMs = Math.ceil(behavior.retryAfterMs);
        } else if (action === 'like') result = { ok: true, clientMsgId: rawBody.clientMsgId, momentId: behavior.momentId ?? rawBody.momentId.trim(), liked: 'liked' in behavior ? behavior.liked : true, channel: 'channel' in behavior ? behavior.channel : 'uia', foregroundTouched: 'foregroundTouched' in behavior ? behavior.foregroundTouched : true, deduplicated: false };
        else if (action === 'comment') result = { ok: true, clientMsgId: rawBody.clientMsgId, momentId: behavior.momentId ?? rawBody.momentId.trim(), commentId: 'commentId' in behavior ? behavior.commentId : `mock-comment-${n}`, channel: 'channel' in behavior ? behavior.channel : 'uia', foregroundTouched: 'foregroundTouched' in behavior ? behavior.foregroundTouched : true, deduplicated: false };
        else result = { ok: true, clientMsgId: rawBody.clientMsgId, momentId: 'momentId' in behavior ? behavior.momentId : `mock-moment-${n}`, channel: 'channel' in behavior ? behavior.channel : 'uia', foregroundTouched: 'foregroundTouched' in behavior ? behavior.foregroundTouched : true, deduplicated: false };
        state.momentIdem.set(rawBody.clientMsgId, { fingerprint, result: copy(result) });
        state.momentActionLog.push({ action, ...copy(rawBody), at: Date.now() });
        record.status = 200; return sendJson(res, 200, result);
      }
      record.status = 404;
      return sendJson(res, 404, errorBody('WECHAT_NOT_FOUND', '接口不存在', '见 docs/WECHAT-PROTOCOL.md 的端点清单'));
    } catch (error) {
      record.status = 500;
      try { console.error(`mock-helper internal error: ${typeOf(error)}`); } catch { /* ignore */ }
      if (!res.headersSent) return sendJson(res, 500, errorBody('WECHAT_HELPER_ERROR'));
      try { res.end(); } catch { /* ignore */ }
    }
  }
  function typeOf(error) { return error && error.name ? String(error.name) : 'Error'; }

  const server = http.createServer((req, res) => { handleRequest(req, res).catch(() => { try { if (!res.headersSent) sendJson(res, 500, errorBody('WECHAT_HELPER_ERROR')); else res.end(); } catch { /* ignore */ } }); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(options.port ?? 0, options.host ?? '127.0.0.1', resolve); });
  const port = server.address().port;
  const handle = {
    url: `http://127.0.0.1:${port}`, host: '127.0.0.1', port, token, state, requests, mediaDir,
    /** 追加一条消息（模拟新入站/自己发出的）。 */
    pushMessage(chatId, msg, { fromSelf = false } = {}) {
      ensureChat(state, chatId, msg?.chatType ?? 'private');
      if (!state.messages.has(chatId)) state.messages.set(chatId, []);
      state.messages.get(chatId).push({ fromSelf: Boolean(fromSelf), payload: copy(msg) });
    },
    /** 改健康状态，如 { loggedIn:false } / { wechatVersion:'4.2.1.1' } / { windowFound:false } / { ok:false, code:'WECHAT_HELPER_ERROR', ... } */
    setHealth(patch = {}) { Object.assign(state.health, copy(patch)); },
    /** 追加发送脚本（排在现有脚本末尾）：字符串夹具名或对象（可带 sleepMs/omitIds/raise/messageIds/retryAfterMs）。 */
    queueSend(...entries) { state.sendScript.push(...entries.map(normalizeSendEntry)); },
    /** P73-S6：追加朋友圈动作脚本（对象：{ok:false,code,...} / {raise:'WECHAT_X'} / {channel,foregroundTouched,liked,commentId,momentId}）。 */
    queueMoment(...entries) { state.momentScript.push(...entries.map(copy)); },
    /** P73-S6：往朋友圈快照列表头部插入一条动态。 */
    pushMoment(moment) { state.moments.unshift(copy(moment)); },
    getMomentActions() { return copy(state.momentActionLog); },
    getSent() { return copy(state.sent); },
    async stop() {
      await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
      if (ownMediaDir && options.cleanupMediaDir !== false) { try { fs.rmSync(mediaDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    },
  };
  return handle;
}

// ── 独立进程 CLI：写运行态文件，给桥接/手工联调用 ─────────────────────────────
function parseCli(argv) {
  const args = { stateFile: null, dataDir: null, mediaDir: null, token: null, port: 0, expectedAccount: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { i += 1; if (i >= argv.length) throw new Error(`${a} 缺少参数`); return argv[i]; };
    if (a === '--state-file') args.stateFile = next();
    else if (a === '--data-dir') args.dataDir = next();
    else if (a === '--media-dir') args.mediaDir = next();
    else if (a === '--token') args.token = next();
    else if (a === '--expected-account') args.expectedAccount = next();
    else if (a === '--port') { args.port = Number.parseInt(next(), 10); if (!Number.isInteger(args.port) || args.port < 0 || args.port > 65535) throw new Error('--port 非法'); }
    else if (a === '--help' || a === '-h') { args.help = true; }
    else throw new Error(`未知参数 ${a}`);
  }
  return args;
}

async function runCli() {
  let args;
  try { args = parseCli(process.argv.slice(2)); } catch (error) { console.error(`mock-helper: ${error.message}`); process.exit(2); }
  if (args.help) {
    console.log('用法: node scripts/fixtures/wechat/mock-helper.mjs --data-dir <目录> [--token <固定令牌>] [--expected-account <wxid>] [--port <端口>]');
    console.log('   或: node scripts/fixtures/wechat/mock-helper.mjs --state-file <helper.json> [--media-dir <目录>] ...');
    return;
  }
  if (!args.dataDir && !args.stateFile) { console.error('mock-helper: 必须显式给 --data-dir 或 --state-file（不写仓库/当前目录）'); process.exit(2); }
  const dataDir = args.dataDir ? path.resolve(args.dataDir) : null;
  const stateFile = args.stateFile ? path.resolve(args.stateFile) : path.join(dataDir, 'helper.json');
  const mediaDir = args.mediaDir ? path.resolve(args.mediaDir) : path.join(path.dirname(stateFile), 'media');
  fs.mkdirSync(dataDir ?? path.dirname(stateFile), { recursive: true });
  fs.mkdirSync(mediaDir, { recursive: true });
  const helper = await createMockHelper({ token: args.token ?? undefined, port: args.port, mediaDir, expectedAccount: args.expectedAccount });
  const state = { port: helper.port, token: helper.token, pid: process.pid, version: MOCK_HELPER_VERSION, startedAt: new Date().toISOString(), host: '127.0.0.1', protocolVersion: MOCK_PROTOCOL_VERSION, adapter: 'mock', simulated: true };
  const tmp = `${stateFile}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, stateFile);
  console.log(`mock-helper ${MOCK_HELPER_VERSION} listening on ${helper.url} pid=${process.pid} adapter=mock stateFile=${stateFile}`);
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    try { await helper.stop(); } catch { /* ignore */ }
    try { const cur = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (cur && cur.token === helper.token) fs.unlinkSync(stateFile); } catch { /* ignore */ }
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) { try { process.on(sig, () => { stop(); }); } catch { /* ignore */ } }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) { runCli().catch((error) => { console.error(`mock-helper: ${error?.name ?? 'Error'}`); process.exit(1); }); }
