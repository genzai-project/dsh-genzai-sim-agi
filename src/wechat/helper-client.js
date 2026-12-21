/**
 * @file src/wechat/helper-client.js
 * @role P73-S4：Node 侧微信小助手回环 HTTP 客户端（状态文件读取/鉴权/超时/响应上限/错误映射）
 * @exports createWechatHelperClient, WECHAT_HELPER_SEND_TIMEOUT_MS, WECHAT_HELPER_MEDIA_TIMEOUT_MS
 * @note 默认从 `<dataRoot>/wechat/helper.json` 读取 {host, port, token}（0600，由 S5 托管写入）；
 *       测试/特殊场景可直接注入 baseUrl + token（仍强制回环地址）。
 *       令牌只放 Authorization: Bearer 头，不放 URL/日志/错误对象。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  normalizeHelperHealth, normalizeErrorResponse, normalizeInboundMessage, normalizeSendResult, validateSendRequest,
} from './protocol.js';
import { readJsonFile } from '../bridge/wechat/file-store.js';

const DEFAULT_TIMEOUT_MS = 15000;
const HEALTH_TIMEOUT_MS = 3000;
/**
 * 桥接→小助手 的发送类 HTTP 超时（S8 阶段2C 真机校准）。
 * helper 发送最坏耗时 = 至多 2 次尝试（1 次首发 + 1 次「库里完全无新 self 行」的安全重试）
 *   × (vendor UIA 打开会话/输入/提交最长约 75s + 自有本地库回读最长 8s + DB/解码开销) ≈ 166–186s；
 * 真机已实测单次 41.3s 才成功。240s 留出余量，不能被 healthTimeoutMs(默认 1.5s) 拖回 30s。
 * 注意：这是「桥接→helper 单次 HTTP」的上限，不是 helper 侧保护；helper 仍按自己的 8s 回读与有界重试执行。
 */
export const WECHAT_HELPER_SEND_TIMEOUT_MS = 240000;
const SEND_TIMEOUT_MS = WECHAT_HELPER_SEND_TIMEOUT_MS;
/**
 * 桥接→小助手 的媒体读取 HTTP 超时（GET /v1/messages/:msgId/media/:mediaId，S8 阶段2D 真机校准）。
 * 入站图片本机没有缓存时，helper 会调用 vendor download_image_original 驱动微信界面点击气泡下载原件：
 * vendor 的 timeout 是点击后等待 _h.dat 落盘的总上限 60s（MEDIA_UI_FETCH_TIMEOUT_SEC），还要加上打开会话/滚动/
 * 解密/写盘开销（数秒到二十余秒）。取 120s 留足余量，不能让通用读超时 15s 先把请求掐断。
 * 只用于媒体读取（getMedia）；其它只读工具仍用 timeoutMs（默认 15s；MCP 只读仍 30s）。
 */
export const WECHAT_HELPER_MEDIA_TIMEOUT_MS = 120000;
const MEDIA_TIMEOUT_MS = WECHAT_HELPER_MEDIA_TIMEOUT_MS;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_HEALTH_BYTES = 128 * 1024;
const MAX_SEND_RESPONSE_BYTES = 256 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function fail(code, error, hint, extra = {}) {
  return { ok: false, code, error, hint, ...extra };
}

const HELPER_NOT_RUNNING_HINT = '在微信页启动小助手（或等待 S5 托管拉起）后重试；不会跨账号/改用其它通道';
const TIMEOUT_HINT = '小助手响应超时；查询类可稍后重试，发送类先只读对账、不要立即重发';

function isLoopbackHostname(hostname) {
  const h = String(hostname ?? '').trim().toLowerCase();
  return LOOPBACK_HOSTS.has(h) || h.startsWith('127.');
}

function readHelperState(helperFile) {
  const read = readJsonFile(helperFile, null);
  if (!read.exists || read.error || !read.value || typeof read.value !== 'object' || Array.isArray(read.value)) {
    return null;
  }
  const raw = read.value;
  const host = typeof raw.host === 'string' && raw.host.trim() ? raw.host.trim() : '127.0.0.1';
  const port = Number(raw.port);
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (!isLoopbackHostname(host) || !Number.isInteger(port) || port < 1 || port > 65535 || !token) return null;
  return { host: host === 'localhost' ? '127.0.0.1' : host, port, token };
}

function parseBaseUrl(raw) {
  try {
    const url = new URL(String(raw ?? ''));
    if (url.protocol !== 'http:' || !isLoopbackHostname(url.hostname)) return null;
    const port = url.port ? Number(url.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: url.hostname.replace(/^\[|\]$/g, ''), port };
  } catch {
    return null;
  }
}

function textField(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function intField(value, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * @param {object} options
 * @param {string} [options.dataRoot] 数据根；状态文件默认 `<dataRoot>/wechat/helper.json`
 * @param {string} [options.helperFile] 直接指定状态文件（优先于 dataRoot）
 * @param {string} [options.baseUrl] 测试/特殊场景直接注入回环地址
 * @param {string} [options.token] 与 baseUrl 配套的 helper 令牌
 * @param {number} [options.timeoutMs] 通用读超时
 * @param {number} [options.healthTimeoutMs]
 * @param {number} [options.sendTimeoutMs]
 * @param {number} [options.mediaTimeoutMs] 取媒体（GET /v1/messages/:msgId/media/:mediaId）专用超时，默认 120000ms
 */
export function createWechatHelperClient(options = {}) {
  const dataRoot = options.dataRoot ? path.resolve(String(options.dataRoot)) : '';
  const helperFile = options.helperFile ? path.resolve(String(options.helperFile)) : (dataRoot ? path.join(dataRoot, 'wechat', 'helper.json') : '');
  const injected = options.baseUrl !== undefined ? { baseUrl: options.baseUrl, token: options.token } : null;
  const fixedBase = injected ? parseBaseUrl(injected.baseUrl) : null;
  const fixedToken = injected && typeof injected.token === 'string' ? injected.token.trim() : '';
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0 ? Math.floor(Number(options.timeoutMs)) : DEFAULT_TIMEOUT_MS;
  const healthTimeoutMs = Number.isFinite(Number(options.healthTimeoutMs)) && Number(options.healthTimeoutMs) > 0 ? Math.floor(Number(options.healthTimeoutMs)) : Math.min(timeoutMs, HEALTH_TIMEOUT_MS);
  const sendTimeoutMs = Number.isFinite(Number(options.sendTimeoutMs)) && Number(options.sendTimeoutMs) > 0 ? Math.floor(Number(options.sendTimeoutMs)) : Math.max(timeoutMs, SEND_TIMEOUT_MS);
  const mediaTimeoutMs = Number.isFinite(Number(options.mediaTimeoutMs)) && Number(options.mediaTimeoutMs) > 0 ? Math.floor(Number(options.mediaTimeoutMs)) : Math.max(timeoutMs, MEDIA_TIMEOUT_MS);
  let lastTarget = null;

  function resolveTarget() {
    if (injected) {
      if (!fixedBase || !fixedToken) {
        return fail('WECHAT_HELPER_NOT_RUNNING', '小助手连接参数无效或缺少令牌', '检查注入的 baseUrl/token；只允许回环地址');
      }
      return { ok: true, ...fixedBase, token: fixedToken };
    }
    const state = helperFile ? readHelperState(helperFile) : null;
    if (!state) {
      return fail('WECHAT_HELPER_NOT_RUNNING', '微信小助手未启动或运行态文件缺失/无效', HELPER_NOT_RUNNING_HINT);
    }
    return { ok: true, ...state };
  }

  /**
   * 发一个 HTTP JSON 请求。永不 throw；返回 {ok:true,status,data,dispatched} 或标准失败对象。
   */
  function requestJson({ method = 'GET', pathname, query = null, body = undefined, timeout = timeoutMs, maxBytes = MAX_RESPONSE_BYTES, send = false }) {
    const target = resolveTarget();
    if (!target.ok) return target;
    lastTarget = target;
    const token = target.token;
    let payload = null;
    let queryString = '';
    try {
      if (query && typeof query === 'object') {
        const qs = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          if (value !== undefined && value !== null && value !== '') qs.set(key, String(value));
        }
        queryString = qs.toString() ? `?${qs.toString()}` : '';
      }
      if (body !== undefined) payload = Buffer.from(JSON.stringify(body), 'utf8');
    } catch {
      return fail('WECHAT_INVALID_REQUEST', '构造小助手请求失败', '检查请求参数');
    }
    const headers = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
    };
    return new Promise((resolve) => {
      let settled = false;
      let connected = false;
      let responseStatus = 0;
      let timer = null;
      let req = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try { req?.destroy(); } catch { /* ignore */ }
        resolve(value);
      };
      const onResponse = (res) => {
        responseStatus = Number(res.statusCode) || 0;
        const chunks = [];
        let total = 0;
        let over = false;
        res.on('data', (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > maxBytes) { over = true; try { res.destroy(); } catch { /* ignore */ } finish(fail('WECHAT_INVALID_RESPONSE', '小助手响应体超过大小上限', '检查小助手日志与版本')); return; }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (over) return;
          const rawText = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = rawText ? JSON.parse(rawText) : null; } catch { data = null; }
          if (responseStatus === 401) {
            finish(fail('WECHAT_UNAUTHORIZED', '小助手拒绝了访问令牌', '小助手可能已重启；重新读取 helper.json 后再试，不猜令牌', { dispatched: true, status: 401 }));
            return;
          }
          if (responseStatus >= 200 && responseStatus < 300) {
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
              finish(fail('WECHAT_INVALID_RESPONSE', '小助手返回的不是 JSON 对象', '检查小助手版本/日志', { dispatched: true, status: responseStatus }));
              return;
            }
            finish({ ok: true, status: responseStatus, data, dispatched: true });
            return;
          }
          if (data && typeof data === 'object' && data.ok === false) {
            const norm = normalizeErrorResponse(data);
            if (norm.ok) {
              finish({ ...norm.error, dispatched: true, status: responseStatus, ...(send && responseStatus >= 500 ? { uncertain: true } : {}) });
              return;
            }
          }
          finish(fail('WECHAT_INVALID_ERROR_RESPONSE', `小助手返回 HTTP ${responseStatus}（不是标准错误对象）`, '查看小助手日志与版本', { dispatched: true, status: responseStatus }));
        });
        res.on('error', () => {
          if (settled) return;
          finish(fail(send ? 'WECHAT_SEND_UNKNOWN' : 'WECHAT_HELPER_ERROR', send ? '读取小助手响应中断，发送结果未知' : '读取小助手响应失败', send ? '先只读对账，不要立即重发' : TIMEOUT_HINT, { dispatched: true, uncertain: send }));
        });
      };
      try {
        req = http.request({
          hostname: target.host,
          port: target.port,
          path: `${pathname}${queryString}`,
          method,
          headers,
          timeout: 0,
          agent: false,
        }, onResponse);
      } catch {
        resolve(fail('WECHAT_HELPER_NOT_RUNNING', '无法连接到微信小助手', HELPER_NOT_RUNNING_HINT, { dispatched: false }));
        return;
      }
      timer = setTimeout(() => {
        if (send || method !== 'GET') {
          finish(fail(send ? 'WECHAT_TIMEOUT' : 'WECHAT_TIMEOUT', send ? '小助手发送请求超时，结果未知' : '小助手请求超时', send ? '不要立即重发；先 wx_get_history 只读对账' : TIMEOUT_HINT, { dispatched: connected || send, uncertain: send || (method !== 'GET'), timedOut: true }));
        } else {
          finish(fail('WECHAT_TIMEOUT', '小助手请求超时', TIMEOUT_HINT, { dispatched: connected, timedOut: true }));
        }
      }, timeout);
      timer.unref?.();
      req.on('socket', (socket) => {
        if (!socket.connecting) { connected = true; return; }
        const onConnect = () => { connected = true; };
        socket.once('connect', onConnect);
        req.once('close', () => { try { socket.off('connect', onConnect); } catch { /* ignore */ } });
      });
      req.on('error', (error) => {
        if (settled) return;
        const code = String(error?.code ?? '');
        const refused = ['ECONNREFUSED', 'ENOENT', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'].includes(code);
        if (refused && !connected) {
          finish(fail('WECHAT_HELPER_NOT_RUNNING', '微信小助手未启动或无法连接', HELPER_NOT_RUNNING_HINT, { dispatched: false }));
          return;
        }
        if (send) {
          finish(fail('WECHAT_SEND_UNKNOWN', '与微信小助手的连接中断，发送结果未知', '不要立即重发；先只读对账', { dispatched: true, uncertain: true }));
        } else {
          finish(fail('WECHAT_HELPER_NOT_RUNNING', '无法连接微信小助手', HELPER_NOT_RUNNING_HINT, { dispatched: connected }));
        }
      });
      try {
        if (payload) req.write(payload);
        req.end();
      } catch {
        finish(fail('WECHAT_HELPER_NOT_RUNNING', '无法连接微信小助手', HELPER_NOT_RUNNING_HINT, { dispatched: false }));
      }
    });
  }

  async function health() {
    const res = await requestJson({ method: 'GET', pathname: '/health', timeout: healthTimeoutMs, maxBytes: MAX_HEALTH_BYTES });
    if (!res.ok) return res;
    const norm = normalizeHelperHealth(res.data);
    if (!norm.ok) return norm;
    const raw = res.data;
    const dependencies = raw.dependencies && typeof raw.dependencies === 'object'
      ? { ok: raw.dependencies.ok === true, missing: Array.isArray(raw.dependencies.missing) ? raw.dependencies.missing.filter((x) => typeof x === 'string').slice(0, 64) : [] }
      : null;
    return {
      ok: true,
      health: norm.health,
      meta: {
        adapter: textField(raw.adapter, ''),
        simulated: raw.simulated === true,
        ...(textField(raw.detail, '') ? { detail: textField(raw.detail, '').slice(0, 64) } : {}),
        ...(dependencies ? { dependencies } : {}),
      },
    };
  }

  async function listChats() {
    const res = await requestJson({ method: 'GET', pathname: '/v1/chats', maxBytes: 512 * 1024 });
    if (!res.ok) return res;
    if (!Array.isArray(res.data.chats)) return fail('WECHAT_INVALID_RESPONSE', '小助手 /v1/chats 缺少 chats 数组', '检查小助手版本与日志');
    const chats = [];
    for (const raw of res.data.chats) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('WECHAT_INVALID_RESPONSE', '/v1/chats 含非法会话项', '检查小助手日志');
      const chatId = typeof raw.chatId === 'string' ? raw.chatId.trim() : '';
      const chatType = raw.chatType;
      if (!chatId || (chatType !== 'private' && chatType !== 'group')) return fail('WECHAT_INVALID_RESPONSE', '/v1/chats 会话项缺少合法 chatId/chatType', '检查小助手日志');
      chats.push({
        chatId,
        chatType,
        name: textField(raw.name, ''),
        unreadCount: intField(raw.unreadCount, 0),
        lastMessageAt: intField(raw.lastMessageAt, 0),
        lastMessageId: textField(raw.lastMessageId, ''),
      });
    }
    return { ok: true, chats };
  }

  async function getMessages(chatId, { limit = 50, before, since } = {}) {
    const id = typeof chatId === 'string' ? chatId.trim() : '';
    if (!id) return fail('WECHAT_INVALID_CHAT', '缺少 chatId', '先获取会话列表');
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return fail('WECHAT_INVALID_REQUEST', 'limit 必须是 1–100 的整数', 'limit 取 1–100；默认 50');
    }
    const query = { limit };
    if (before !== undefined && before !== null && before !== '') {
      if (typeof before !== 'string' || !before.trim()) return fail('WECHAT_INVALID_REQUEST', 'before 必须是非空消息 id', '用上一页最早一条消息的 msgId');
      query.before = before.trim();
    }
    // P73-S5：增量游标（协议 §9.3：since 与 before 不能同时用）。只在 S5 轮询里用；旧调用不传 since 不受影响。
    if (since !== undefined && since !== null && since !== '') {
      if (typeof since !== 'string' || !since.trim()) return fail('WECHAT_INVALID_REQUEST', 'since 必须是非空游标', '把上一次返回的 nextCursor 原样传回来');
      if (query.before) return fail('WECHAT_INVALID_REQUEST', 'since 与 before 不能同时使用', '增量轮询传 since；翻历史传 before');
      query.since = since.trim();
    }
    const res = await requestJson({ method: 'GET', pathname: `/v1/chats/${encodeURIComponent(id)}/messages`, query, maxBytes: 768 * 1024 });
    if (!res.ok) return res;
    if (!Array.isArray(res.data.messages)) return fail('WECHAT_INVALID_RESPONSE', '小助手历史响应缺少 messages 数组', '检查小助手版本与日志');
    const messages = [];
    for (const raw of res.data.messages) {
      const norm = normalizeInboundMessage(raw);
      if (!norm.ok) return norm;
      if (norm.message.chatId !== id) return fail('WECHAT_INVALID_RESPONSE', '小助手返回了不属于所请求会话的消息', '检查小助手日志；不要使用该页数据');
      messages.push(norm.message);
    }
    const nextCursor = typeof res.data.nextCursor === 'string' ? res.data.nextCursor : null;
    return { ok: true, messages, nextCursor, hasMore: res.data.hasMore === true };
  }

  async function getMembers(chatId) {
    const id = typeof chatId === 'string' ? chatId.trim() : '';
    if (!id) return fail('WECHAT_INVALID_CHAT', '缺少 chatId', '先获取会话列表');
    const res = await requestJson({ method: 'GET', pathname: `/v1/chats/${encodeURIComponent(id)}/members`, maxBytes: 512 * 1024 });
    if (!res.ok) return res;
    if (!Array.isArray(res.data.members)) return fail('WECHAT_INVALID_RESPONSE', '小助手成员响应缺少 members 数组', '检查小助手版本与日志');
    const members = [];
    for (const raw of res.data.members) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('WECHAT_INVALID_RESPONSE', '成员列表含非法项', '检查小助手日志');
      const userId = typeof raw.userId === 'string' ? raw.userId.trim() : '';
      if (!userId) return fail('WECHAT_INVALID_RESPONSE', '成员项缺少 userId', '检查小助手日志');
      members.push({
        userId,
        name: textField(raw.name, ''),
        alias: textField(raw.alias, ''),
        isAdmin: raw.isAdmin === true,
      });
    }
    return { ok: true, members };
  }

  async function postSend(pathname, body) {
    const res = await requestJson({
      method: 'POST', pathname, body, timeout: sendTimeoutMs, maxBytes: MAX_SEND_RESPONSE_BYTES, send: true,
    });
    if (!res.ok) {
      // 4xx 是请求被明确拒绝（未发送）；409 SEND_IN_PROGRESS / 5xx / 超时/断连属于结果不确定。
      const uncertain = res.uncertain === true
        || res.code === 'WECHAT_SEND_IN_PROGRESS'
        || res.code === 'WECHAT_SEND_UNKNOWN'
        || res.code === 'WECHAT_TIMEOUT'
        || res.code === 'WECHAT_INVALID_RESPONSE'
        || res.code === 'WECHAT_INVALID_SEND_RESULT'
        || (res.status !== undefined && res.status >= 500);
      return { ...res, uncertain, dispatched: res.dispatched === true };
    }
    const norm = normalizeSendResult(res.data);
    if (!norm.ok) {
      return fail(norm.code, norm.error, norm.hint, { dispatched: true, uncertain: true });
    }
    return { ok: true, result: norm.result, dispatched: true };
  }

  async function sendText(request) {
    const checked = validateSendRequest({ ...request, kind: 'text' });
    if (!checked.ok) return checked;
    const req = checked.request;
    const body = {
      chatId: req.chatId,
      chatType: req.chatType,
      clientMsgId: req.clientMsgId,
      text: req.text,
      ...(req.quoteMessageId ? { quoteMessageId: req.quoteMessageId } : {}),
      // P74-S9 R29：可选草稿占位（仅 pending 的纯文字气泡带；默认关时请求体与旧版逐字段一致）。
      ...(req.typingDraft ? { typingDraft: req.typingDraft } : {}),
    };
    return postSend('/v1/send/text', body);
  }

  /**
   * P73-S6：媒体发送（image / sticker / voice）。filePath 必须由服务层从受管目录解析（realpath 校验后）再传入；
   * 本函数只做协议校验与 uncertain 语义（超时/断连/畸形/5xx → 结果未知，绝不谎报成功）。
   */
  async function sendMedia(request) {
    const raw = { ...(request || {}) };
    if (!['image', 'sticker', 'voice'].includes(raw.kind)) {
      return fail('WECHAT_INVALID_SEND_REQUEST', 'sendMedia 只支持 image / sticker / voice', '文字请用 sendText');
    }
    const checked = validateSendRequest(raw);
    if (!checked.ok) return checked;
    const req = checked.request;
    const body = {
      chatId: req.chatId,
      chatType: req.chatType,
      clientMsgId: req.clientMsgId,
      filePath: req.filePath,
      ...(req.kind === 'voice' && req.durationMs !== undefined ? { durationMs: req.durationMs } : {}),
    };
    return postSend(`/v1/send/${req.kind}`, body);
  }
  const sendImage = (request) => sendMedia({ ...(request || {}), kind: 'image' });
  const sendSticker = (request) => sendMedia({ ...(request || {}), kind: 'sticker' });
  const sendVoice = (request) => sendMedia({ ...(request || {}), kind: 'voice' });

  const SAFE_MEDIA_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@+\-]{0,255}$/;
  /** 取回入站媒体元数据（helper 已把文件落到它自己的受管 media 目录；调用方还要自己校验路径归属）。 */
  async function getMedia(msgId, mediaId) {
    const mid = typeof msgId === 'string' ? msgId.trim() : '';
    const fid = typeof mediaId === 'string' ? mediaId.trim() : '';
    if (!SAFE_MEDIA_ID_RE.test(mid) || !SAFE_MEDIA_ID_RE.test(fid)) {
      return fail('WECHAT_INVALID_REQUEST', 'msgId/mediaId 非法', '从 wx_get_history 的 messages[].media[] 取 mediaId');
    }
    const res = await requestJson({
      method: 'GET',
      pathname: `/v1/messages/${encodeURIComponent(mid)}/media/${encodeURIComponent(fid)}`,
      timeout: mediaTimeoutMs,
      maxBytes: 128 * 1024,
    });
    if (!res.ok) return res;
    const raw = res.data && res.data.ok === true ? res.data.media : null;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('WECHAT_INVALID_RESPONSE', '小助手媒体响应缺少 media 对象', '检查小助手版本与日志');
    }
    const type = raw.type;
    if (!['image', 'sticker', 'voice'].includes(type)) {
      return fail('WECHAT_INVALID_RESPONSE', '小助手媒体响应的 type 非法', '检查小助手版本与日志');
    }
    const mediaPath = typeof raw.path === 'string' ? raw.path.trim() : '';
    if (!mediaPath || !path.isAbsolute(mediaPath)) {
      return fail('WECHAT_INVALID_RESPONSE', '小助手媒体响应缺少绝对 path', '检查小助手版本与日志');
    }
    const nonneg = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
    return {
      ok: true,
      media: {
        mediaId: typeof raw.mediaId === 'string' && raw.mediaId.trim() ? raw.mediaId.trim() : fid,
        type,
        mime: textField(raw.mime, ''),
        sizeBytes: nonneg(raw.sizeBytes),
        durationMs: nonneg(raw.durationMs),
        width: nonneg(raw.width),
        height: nonneg(raw.height),
        path: mediaPath,
      },
    };
  }

  function normalizeMoment(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const momentId = typeof raw.momentId === 'string' ? raw.momentId.trim() : '';
    if (!momentId) return null;
    const media = [];
    if (Array.isArray(raw.media)) {
      for (const item of raw.media.slice(0, 16)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const mediaId = typeof item.mediaId === 'string' ? item.mediaId.trim() : '';
        if (!mediaId || !['image', 'sticker', 'voice'].includes(item.type)) continue;
        media.push({
          mediaId, type: item.type, mime: textField(item.mime, ''),
          sizeBytes: intField(item.sizeBytes, 0), durationMs: intField(item.durationMs, 0),
          width: intField(item.width, 0), height: intField(item.height, 0),
        });
      }
    }
    const comments = [];
    if (Array.isArray(raw.comments)) {
      for (const c of raw.comments.slice(0, 64)) {
        if (!c || typeof c !== 'object' || Array.isArray(c)) continue;
        const commentId = typeof c.commentId === 'string' ? c.commentId.trim() : '';
        if (!commentId) continue;
        comments.push({
          commentId,
          authorId: textField(c.authorId, ''),
          authorName: textField(c.authorName, ''),
          text: textField(c.text, ''),
          timestamp: intField(c.timestamp, 0),
        });
      }
    }
    return {
      momentId,
      authorId: textField(raw.authorId, ''),
      authorName: textField(raw.authorName, ''),
      text: textField(raw.text, ''),
      timestamp: intField(raw.timestamp, 0),
      media,
      likeCount: intField(raw.likeCount, 0),
      likedByMe: raw.likedByMe === true,
      comments,
      cursor: textField(raw.cursor, ''),
    };
  }

  /** 读朋友圈一页（只读；helper 在它的 data_dir/moments/latest.json 留快照）。 */
  async function listMoments({ limit = 20, before } = {}) {
    const lim = Number.isInteger(limit) && limit >= 1 && limit <= 50 ? limit : 20;
    const query = { limit: lim };
    if (before !== undefined && before !== null && before !== '') {
      if (typeof before !== 'string' || !before.trim()) return fail('WECHAT_INVALID_REQUEST', 'before 必须是非空游标', '用上一页返回的 nextCursor');
      query.before = before.trim();
    }
    const res = await requestJson({ method: 'GET', pathname: '/v1/moments', query, maxBytes: 768 * 1024 });
    if (!res.ok) return res;
    if (!Array.isArray(res.data.moments)) return fail('WECHAT_INVALID_RESPONSE', '小助手朋友圈响应缺少 moments 数组', '检查小助手版本与日志');
    const moments = [];
    for (const raw of res.data.moments) {
      const norm = normalizeMoment(raw);
      if (norm) moments.push(norm);
    }
    const nextCursor = typeof res.data.nextCursor === 'string' && res.data.nextCursor ? res.data.nextCursor : null;
    return { ok: true, moments, nextCursor, dropped: res.data.moments.length - moments.length };
  }

  const CONCRETE_CHANNELS = ['bg-window', 'uia', 'clipboard', 'ocr'];
  function normalizeMomentActionData(data, action) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return fail('WECHAT_INVALID_RESPONSE', '小助手朋友圈操作响应不是 JSON 对象', '检查小助手版本与日志');
    }
    if (data.ok === false) {
      if (typeof data.code !== 'string' || !/^[A-Z][A-Z0-9_]{2,63}$/.test(data.code)) {
        return fail('WECHAT_INVALID_RESPONSE', '小助手朋友圈失败结果缺少合法 code', '检查小助手版本与日志');
      }
      const channel = ['bg-window', 'uia', 'clipboard', 'ocr', 'unknown'].includes(data.channel) ? data.channel : 'unknown';
      const code = data.code === 'WECHAT_SEND_IN_PROGRESS' ? 'WECHAT_SEND_UNKNOWN' : data.code;
      return {
        ok: false, code,
        error: textField(data.error, '朋友圈操作失败'),
        hint: textField(data.hint, '失败不自动重试；先用 wx_list_moments 只读查看'),
        channel, foregroundTouched: data.foregroundTouched === true,
        uncertain: code === 'WECHAT_SEND_UNKNOWN',
      };
    }
    if (data.ok !== true) return fail('WECHAT_INVALID_RESPONSE', '小助手朋友圈操作响应缺少布尔 ok', '检查小助手版本与日志');
    const channel = data.channel;
    if (!CONCRETE_CHANNELS.includes(channel)) {
      return fail('WECHAT_SEND_UNKNOWN', '朋友圈操作报告成功但没有给出具体通道，结果未知', '先用 wx_list_moments 只读确认；不要自动重试', { uncertain: true });
    }
    if (typeof data.foregroundTouched !== 'boolean') {
      return fail('WECHAT_SEND_UNKNOWN', '朋友圈操作报告成功但没有报告是否碰前台，结果未知', '先用 wx_list_moments 只读确认；不要自动重试', { uncertain: true });
    }
    const momentId = typeof data.momentId === 'string' ? data.momentId.trim() : '';
    if (!momentId) return fail('WECHAT_SEND_UNKNOWN', '朋友圈操作报告成功但没有返回 momentId，结果未知', '先用 wx_list_moments 只读确认；不要自动重试', { uncertain: true });
    const result = {
      ok: true, clientMsgId: textField(data.clientMsgId, ''), momentId, channel,
      foregroundTouched: data.foregroundTouched, deduplicated: data.deduplicated === true,
    };
    if (action === 'like') {
      if (data.liked !== true) return fail('WECHAT_SEND_UNKNOWN', '朋友圈点赞报告成功但没有 liked:true，结果未知', '先用 wx_list_moments 只读确认', { uncertain: true });
      result.liked = true;
    } else if (action === 'comment') {
      if (typeof data.commentId !== 'string' || !data.commentId.trim()) return fail('WECHAT_SEND_UNKNOWN', '朋友圈评论报告成功但没有返回 commentId，结果未知', '先用 wx_list_moments 只读确认', { uncertain: true });
      result.commentId = data.commentId.trim();
    }
    return { ok: true, result };
  }

  async function momentAction(action, body) {
    if (!['like', 'comment', 'publish'].includes(action)) return fail('WECHAT_INVALID_REQUEST', '未知的朋友圈动作', '只支持 like / comment / publish');
    const res = await requestJson({
      method: 'POST', pathname: `/v1/moments/${action}`, body,
      timeout: sendTimeoutMs, maxBytes: MAX_SEND_RESPONSE_BYTES, send: true,
    });
    if (!res.ok) {
      // 409 FEATURE_DISABLED / 404 / 400 是明确拒绝（未执行）；超时/5xx/断连结果不确定。
      const uncertain = res.uncertain === true || res.code === 'WECHAT_SEND_UNKNOWN' || res.code === 'WECHAT_TIMEOUT'
        || res.code === 'WECHAT_INVALID_RESPONSE' || (res.status !== undefined && res.status >= 500);
      return { ...res, uncertain, dispatched: res.dispatched === true };
    }
    const norm = normalizeMomentActionData(res.data, action);
    if (!norm.ok) return { ...norm, dispatched: true };
    return { ok: true, result: norm.result, dispatched: true };
  }
  const likeMoment = (momentId, { clientMsgId } = {}) => momentAction('like', { momentId, clientMsgId });
  const commentMoment = (momentId, { text, replyToCommentId, clientMsgId } = {}) => momentAction('comment', {
    momentId, text, clientMsgId, ...(replyToCommentId ? { replyToCommentId } : {}),
  });
  const publishMoment = ({ text, mediaPaths, clientMsgId } = {}) => momentAction('publish', {
    ...(typeof text === 'string' ? { text } : {}), ...(Array.isArray(mediaPaths) ? { mediaPaths } : {}), clientMsgId,
  });

  async function markRead(chatId, { upToMessageId } = {}) {
    const id = typeof chatId === 'string' ? chatId.trim() : '';
    if (!id) return fail('WECHAT_INVALID_CHAT', '缺少 chatId', '先获取会话列表');
    const body = {};
    if (upToMessageId !== undefined && upToMessageId !== null && upToMessageId !== '') {
      if (typeof upToMessageId !== 'string' || !upToMessageId.trim()) return fail('WECHAT_INVALID_REQUEST', 'upToMessageId 必须是非空字符串', '不指定时省略');
      body.upToMessageId = upToMessageId.trim();
    }
    const res = await requestJson({ method: 'POST', pathname: `/v1/chats/${encodeURIComponent(id)}/read`, body, maxBytes: 128 * 1024 });
    if (!res.ok) return res;
    if (res.data.ok === false) {
      const norm = normalizeErrorResponse(res.data);
      if (norm.ok) return norm.error;
      return fail('WECHAT_INVALID_ERROR_RESPONSE', '小助手返回了无法识别的错误对象', '检查小助手日志');
    }
    if (res.data.ok !== true) return fail('WECHAT_INVALID_RESPONSE', '小助手已读响应缺少 ok:true', '检查小助手版本与日志');
    return { ok: true, marked: true };
  }

  return {
    helperFile,
    timeoutMs,
    healthTimeoutMs,
    sendTimeoutMs,
    mediaTimeoutMs,
    lastTarget: () => (lastTarget ? { host: lastTarget.host, port: lastTarget.port } : null),
    requestJson,
    health,
    listChats,
    getMessages,
    getMembers,
    sendText,
    sendMedia,
    sendImage,
    sendSticker,
    sendVoice,
    getMedia,
    listMoments,
    momentAction,
    likeMoment,
    commentMoment,
    publishMoment,
    markRead,
  };
}
