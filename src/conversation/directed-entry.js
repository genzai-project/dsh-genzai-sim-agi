/**
 * @file src/conversation/directed-entry.js
 * @role P74-S5 R16 补丁：主循环/子系统 → 某个聊天会话的「定向事件」生产入口（由 home_mailbox `to` 目标触发）。
 * @exports CONVERSATION_TARGET_PREFIX, parseConversationTarget, isDirectedEventPrincipal, deliverDirectedFromMailbox
 *
 * 口径：
 *  - 只有「明确投给该聊天 key」的条目才进入该会话的定向事件队列（绝不按广播/全量灌给别的会话）。
 *  - 发送者必须是角色级「主循环/子系统」令牌（principal.kind === 'subsystem'：main / bili / paint / work …）；
 *    普通 QQ 会话令牌（kind: 'qq'，带自己的 key）与微信会话令牌（kind: 'wechat-session'）一律拒绝——它们不能向别的聊天会话伪造/注入事件。
 *  - 目标写法：`conversation:<chatKey>`，或直接写合法聊天 key（QQ：`private:<id>` / `group:<id>` / `qq:<uin>:<kind>:<id>`；微信：`wechat:<account>:<private|group>:<id>`）。
 *  - 事件写入统一聊天引擎的持久队列（conversation-engine.json）：等待中即时返回；active lease 内唤回同一 DSH 会话；睡眠只排队、醒后交付；按 eventId 幂等。
 */
import { parseSessionKey as parseQqKey } from '../qq-key.js';
import { parseSessionKey as parseWechatKey } from '../wechat/key.js';

export const CONVERSATION_TARGET_PREFIX = 'conversation:';

/** 解析 `to`：是聊天定向事件目标就返回 {channel, key}，否则 null（按普通信箱处理）。 */
export function parseConversationTarget(to) {
  const raw = String(to ?? '').trim();
  if (!raw) return null;
  let body = raw;
  if (raw.startsWith(CONVERSATION_TARGET_PREFIX)) {
    body = raw.slice(CONVERSATION_TARGET_PREFIX.length).trim();
    if (!body) return null;
  }
  if (/^wechat:/.test(body)) {
    const parsed = parseWechatKey(body);
    return parsed && parsed.key ? { channel: 'wechat', key: parsed.key } : null;
  }
  const parsed = parseQqKey(body);
  return parsed && parsed.key ? { channel: 'qq', key: parsed.key } : null;
}

/** 只有角色级子系统令牌（main / bili / paint / work …）可以投定向事件；普通 QQ/微信会话令牌不行。 */
export function isDirectedEventPrincipal(principal) {
  if (!principal || typeof principal !== 'object') return false;
  if (principal.kind !== 'subsystem') return false;
  const id = String(principal.id ?? '').trim();
  return Boolean(id) && id !== 'qq' && id !== 'wechat';
}

/**
 * 统一入口：mailbox 的 `send` 若 `to` 是聊天目标就投定向事件（返回 matched:true）；否则 matched:false 交给普通信箱。
 * @returns {{matched:false}|{matched:true, ok:boolean, code?:string, status?:number, error?:string, delivered?:object, message?:string}}
 */
export function deliverDirectedFromMailbox({
  principal, chDir = '', to, text, kind = 'note', refs = [], chatRuntime = null, hasConversation = null, eventId = '', now = Date.now, random = Math.random,
} = {}) {
  const target = parseConversationTarget(to);
  if (!target) return { matched: false };
  if (!isDirectedEventPrincipal(principal)) {
    return {
      matched: true, ok: false, code: 'MAILBOX_DIRECTED_FORBIDDEN', status: 403,
      error: '只有主循环/子系统角色令牌可以向聊天会话投递定向事件；普通 QQ/微信会话令牌不能向其他会话注入事件',
    };
  }
  if (!chatRuntime || typeof chatRuntime.directed !== 'function') {
    return { matched: true, ok: false, code: 'CHAT_ENGINE_UNAVAILABLE', status: 503, error: '统一聊天引擎未就绪，未投递' };
  }
  const summary = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 2000);
  if (!summary) return { matched: true, ok: false, code: 'MAILBOX_TEXT_REQUIRED', status: 400, error: '定向事件需要 text（要告诉该聊天会话的内容/结果）' };
  if (typeof hasConversation === 'function') {
    let exists = true;
    try { exists = hasConversation(target) !== false; } catch { exists = true; }
    if (!exists) {
      return { matched: true, ok: false, code: 'MAILBOX_CHAT_NOT_FOUND', status: 404, error: '目标聊天会话不存在（该会话还没有被建立/唤醒过，无法投递定向事件）' };
    }
  }
  const id = String(eventId || '').trim() || `mailbox:${String(principal.id || 'main')}:${Number(now()).toString(36)}:${Math.floor(random() * 0x7fffffff).toString(36)}`;
  const res = chatRuntime.directed(target.key, {
    eventId: id, source: String(principal.id || 'main').slice(0, 40), kind: String(kind || 'note').slice(0, 24), summary, channel: target.channel,
  });
  return {
    matched: true, ok: true,
    delivered: {
      conversationKey: target.key, channel: target.channel, eventId: id,
      queued: res.state?.queued ?? null, engineStatus: res.state?.status ?? null, duplicate: res.duplicate === true,
    },
    message: '已作为「定向事件」投到该聊天会话的持久队列：它在等待中会立即收到；在活跃静默窗内会唤回同一个 DSH 会话；睡眠时只排队、醒后交付；不会广播给别的会话。',
    ...(Array.isArray(refs) && refs.length ? { refs } : {}),
  };
}
