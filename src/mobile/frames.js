/**
 * @file src/mobile/frames.js
 * @role P56-R3 SSE framing 纯逻辑：事件名/字段校验、data 多行拆分、event/id、
 *       心跳/就绪/信封/撤销/过期帧、空闲过期判断。
 * @exports SSE_HEADERS, SSE_EVENTS, HEARTBEAT_MS, SSE_IDLE_MS, sanitizeSseId,
 *          sanitizeSseEventName, formatSseEvent, readyFrame, envelopeFrame, heartbeatFrame,
 *          revokedFrame, expiredFrame, isSseStale, isHeartbeatDue
 * @depends 无（不 import node:*；服务端与测试共用）
 * @note SSE 是“行协议”：任何用户可控字符串都不能直接拼进 `event:` / `id:`；
 *       `data:` 里的对象走 JSON.stringify（换行会被转义），字符串按 CR/LF 拆成多行 data。
 *       输出只含 LF，不含 CR；事件名白名单外的输入直接抛 RangeError（编程错误，不是运行时错误）。
 * @ai 改这里前：① 不要信任 event/id 来自网络；② 不要为了“兼容”放开换行；
 *     ③ 心跳/空闲阈值与 protocol.md §7.2 保持一致（25s / 60s）。
 */

export const SSE_HEADERS = Object.freeze({
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-store',
  connection: 'keep-alive',
  'x-accel-buffering': 'no',
});

/** 协议 §7.2 定义的事件；新增事件必须同步 protocol.md 与手机端。 */
export const SSE_EVENTS = Object.freeze(['ready', 'e', 'hb', 'revoked', 'expired']);

export const HEARTBEAT_MS = 25_000;
export const SSE_IDLE_MS = 60_000;

const EVENT_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ID_MAX = 64;

/** id 只保留可打印 ASCII，去掉 CR/LF/NUL；超长截断。 */
export function sanitizeSseId(value) {
  if (value === undefined || value === null || value === '') return '';
  return String(value)
    .replace(/[\u0000\r\n]/g, '')
    .replace(/[^\x20-\x7e]/g, '')
    .slice(0, ID_MAX);
}

/** 事件名必须是白名单里的小写名；非法直接抛错（不静默改写，避免客户端状态机错位）。 */
export function sanitizeSseEventName(value) {
  const name = String(value ?? '').trim();
  if (!EVENT_RE.test(name) || !SSE_EVENTS.includes(name)) {
    throw new RangeError('SSE 事件名非法');
  }
  return name;
}

function dataLines(data) {
  if (data === undefined) return ['data:'];
  if (typeof data === 'string') {
    const text = data.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lines = text.split('\n');
    return lines.map((line) => (line ? `data: ${line}` : 'data:'));
  }
  // 对象：JSON.stringify 会把字符串里的换行转义成 \n，单行安全。
  const text = JSON.stringify(data);
  if (text === undefined) return ['data:'];
  return text.split('\n').map((line) => (line ? `data: ${line}` : 'data:'));
}

/**
 * 生成一个完整 SSE 帧（末尾空行）。
 * @param {{event:string,data?:any,id?:string|number,retry?:number}} input
 * @returns {string}
 */
export function formatSseEvent({ event, data, id, retry } = {}) {
  const name = sanitizeSseEventName(event);
  const lines = [`event: ${name}`];
  const safeId = sanitizeSseId(id);
  if (safeId) lines.push(`id: ${safeId}`);
  if (retry !== undefined && retry !== null) {
    const value = Math.trunc(Number(retry));
    if (Number.isFinite(value) && value >= 0) lines.push(`retry: ${value}`);
  }
  lines.push(...dataLines(data));
  return `${lines.join('\n')}\n\n`;
}

/** `event: ready`（建立 SSE 后的第一帧）。 */
export function readyFrame(sid, serverTime = Date.now()) {
  return formatSseEvent({ event: 'ready', data: { v: 1, sid: String(sid ?? ''), serverTime: Number(serverTime) || Date.now() } });
}

/** `event: e`，id = 信封 ctr（客户端按 ctr 去重/补洞）。 */
export function envelopeFrame(envelope) {
  const ctr = Number(envelope?.ctr);
  return formatSseEvent({
    event: 'e',
    id: Number.isSafeInteger(ctr) && ctr > 0 ? ctr : '',
    data: envelope && typeof envelope === 'object' ? envelope : {},
  });
}

/** `event: hb`。 */
export function heartbeatFrame(serverTime = Date.now()) {
  return formatSseEvent({ event: 'hb', data: { t: Number(serverTime) || Date.now() } });
}

/** `event: revoked`，data 是签名通知（手机验签通过才清缓存）。 */
export function revokedFrame(notice) {
  return formatSseEvent({ event: 'revoked', data: notice && typeof notice === 'object' ? notice : {} });
}

/** `event: expired`（换钥）；手机只清会话状态，不清消息缓存/设备钥匙。 */
export function expiredFrame({ code = 'MOBILE_SESSION_EXPIRED', rekey = true } = {}) {
  return formatSseEvent({ event: 'expired', data: { v: 1, code: String(code ?? 'MOBILE_SESSION_EXPIRED'), rekey: rekey !== false } });
}

/** 距上次事件超过空闲阈值（60s）→ 服务端关连接。 */
export function isSseStale({ lastEventAt, now = Date.now(), idleMs = SSE_IDLE_MS } = {}) {
  const last = Number(lastEventAt);
  const at = Number(now);
  if (!Number.isFinite(last) || !Number.isFinite(at)) return true;
  return at - last > Number(idleMs);
}

/** 是否该发心跳（默认 25s）。 */
export function isHeartbeatDue({ lastEventAt, now = Date.now(), heartbeatMs = HEARTBEAT_MS } = {}) {
  const last = Number(lastEventAt);
  const at = Number(now);
  if (!Number.isFinite(last) || !Number.isFinite(at)) return true;
  return at - last >= Number(heartbeatMs);
}
