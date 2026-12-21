/**
 * @file src/bridge/wechat/outbox.js
 * @role P73-S4：微信发送 outbox 持久化（有界、原子写、0600；元数据不含正文，正文在独立受限 payload 文件且终态即删）
 * @exports WECHAT_OUTBOX_STATUSES, WECHAT_OUTBOX_TERMINAL, createWechatOutbox
 * @note `<dataRoot>/wechat/outbox.json` 只存路由/幂等键/状态/尝试次数/时间/结果摘要（无正文、无令牌、无完整 wxid 字段名外泄）；
 *       `<dataRoot>/wechat/outbox-payloads.json` 存未终态条目的待发正文，仅用于 S5 恢复后重试，终态立刻清除。
 *       重启恢复：`sending` → `unknown`（不重发）；缺 payload 的 active 条目 → `failed`（不猜内容、不重发）。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { isValidClientMsgId } from '../../wechat/protocol.js';
import { readJsonFile, atomicWriteJsonFile } from './file-store.js';

export const WECHAT_OUTBOX_STATUSES = Object.freeze(['queued', 'retry_wait', 'sending', 'sent', 'failed', 'unknown']);
export const WECHAT_OUTBOX_TERMINAL = Object.freeze(new Set(['sent', 'failed', 'unknown']));
const DEFAULT_MAX_ENTRIES = 1000;

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function normalizedEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.clientMsgId === 'string' ? raw.clientMsgId : '';
  if (!isValidClientMsgId(id)) return null;
  if (!WECHAT_OUTBOX_STATUSES.includes(raw.status)) return null;
  const entry = {
    clientMsgId: id,
    batchId: typeof raw.batchId === 'string' && raw.batchId ? raw.batchId.slice(0, 80) : `legacy-${id}`,
    batchIndex: Number.isInteger(raw.batchIndex) && raw.batchIndex >= 0 ? raw.batchIndex : 0,
    chatKey: typeof raw.chatKey === 'string' ? raw.chatKey : '',
    chatId: typeof raw.chatId === 'string' ? raw.chatId : '',
    chatType: raw.chatType === 'group' ? 'group' : 'private',
    account: typeof raw.account === 'string' ? raw.account : '',
    kind: ['text', 'image', 'sticker', 'voice'].includes(raw.kind) ? raw.kind : 'text',
    status: raw.status,
    attempts: Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
    queuedAt: Number.isFinite(Number(raw.queuedAt)) ? Math.floor(Number(raw.queuedAt)) : 0,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Math.floor(Number(raw.createdAt)) : 0,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Math.floor(Number(raw.updatedAt)) : 0,
  };
  for (const field of ['firstAttemptAt', 'lastAttemptAt', 'nextAttemptAt', 'completedAt']) {
    if (Number.isFinite(Number(raw[field]))) entry[field] = Math.floor(Number(raw[field]));
  }
  if (typeof raw.lastErrorCode === 'string' && raw.lastErrorCode) entry.lastErrorCode = raw.lastErrorCode.slice(0, 64);
  if (typeof raw.textHash === 'string') entry.textHash = raw.textHash.slice(0, 64);
  if (Number.isInteger(raw.textChars) && raw.textChars >= 0) entry.textChars = raw.textChars;
  if (typeof raw.quoteMessageId === 'string' && raw.quoteMessageId) entry.quoteMessageId = raw.quoteMessageId.slice(0, 256);
  if (Array.isArray(raw.messageIds)) entry.messageIds = raw.messageIds.filter((x) => typeof x === 'string' && x).slice(0, 32);
  if (typeof raw.messageId === 'string' && raw.messageId) entry.messageId = raw.messageId;
  if (typeof raw.channel === 'string' && raw.channel) entry.channel = raw.channel;
  if (typeof raw.foregroundTouched === 'boolean') entry.foregroundTouched = raw.foregroundTouched;
  if (typeof raw.deduplicated === 'boolean') entry.deduplicated = raw.deduplicated;
  return entry;
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function pruneTerminal(entries, limit) {
  let excess = entries.length - Math.max(0, limit);
  if (excess <= 0) return entries;
  return entries.filter((entry) => {
    if (excess > 0 && WECHAT_OUTBOX_TERMINAL.has(entry.status)) {
      excess -= 1;
      return false;
    }
    return true;
  });
}

/**
 * @param {{dataRoot:string, now?:()=>number, maxEntries?:number}} options
 */
export function createWechatOutbox({ dataRoot, now = () => Date.now(), maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
  if (!dataRoot) throw new Error('createWechatOutbox: 缺少 dataRoot');
  const dir = path.join(path.resolve(String(dataRoot)), 'wechat');
  const file = path.join(dir, 'outbox.json');
  const payloadFile = path.join(dir, 'outbox-payloads.json');
  const limit = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;
  const clock = () => {
    try { const n = Number(now()); return Number.isFinite(n) ? n : Date.now(); } catch { return Date.now(); }
  };
  let loaded = false;
  let loadError = false;
  let entries = [];
  let payloads = {};

  function persist() {
    const at = clock();
    const activeIds = new Set(entries.filter((entry) => !WECHAT_OUTBOX_TERMINAL.has(entry.status)).map((entry) => entry.clientMsgId));
    const nextPayloads = {};
    for (const [id, payload] of Object.entries(payloads)) {
      if (!activeIds.has(id) || !payload) continue;
      if (typeof payload.text === 'string' && !payload.kind) nextPayloads[id] = { text: payload.text, ...(payload.quoteMessageId ? { quoteMessageId: payload.quoteMessageId } : {}) };
      else if (['image', 'sticker', 'voice'].includes(payload.kind) && typeof payload.filePath === 'string' && payload.filePath) {
        nextPayloads[id] = { kind: payload.kind, filePath: payload.filePath, ...(Number.isFinite(Number(payload.durationMs)) ? { durationMs: Math.round(Number(payload.durationMs)) } : {}) };
      }
    }
    payloads = nextPayloads;
    atomicWriteJsonFile(payloadFile, { version: 1, updatedAt: at, payloads });
    atomicWriteJsonFile(file, { version: 1, updatedAt: at, entries });
  }

  function ensureLoaded() {
    if (loaded) return !loadError;
    loaded = true;
    const read = readJsonFile(file, { version: 1, entries: [] });
    if (read.error) { loadError = true; return false; }
    const raw = read.value;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entries)) { loadError = true; return false; }
    const normalized = [];
    const seen = new Set();
    for (const item of raw.entries) {
      const entry = normalizedEntry(item);
      if (!entry || seen.has(entry.clientMsgId)) continue;
      seen.add(entry.clientMsgId);
      normalized.push(entry);
    }
    const pRead = readJsonFile(payloadFile, { version: 1, payloads: {} });
    if (pRead.error) { loadError = true; return false; }
    const rawPayloads = pRead.value && typeof pRead.value === 'object' && pRead.value.payloads && typeof pRead.value.payloads === 'object' && !Array.isArray(pRead.value.payloads)
      ? pRead.value.payloads : null;
    if (!rawPayloads) { loadError = true; return false; }
    payloads = {};
    for (const [id, payload] of Object.entries(rawPayloads)) {
      if (!payload || typeof payload !== 'object') continue;
      if (['image', 'sticker', 'voice'].includes(payload.kind) && typeof payload.filePath === 'string' && payload.filePath) {
        payloads[id] = { kind: payload.kind, filePath: payload.filePath, ...(Number.isFinite(Number(payload.durationMs)) ? { durationMs: Math.round(Number(payload.durationMs)) } : {}) };
      } else if (typeof payload.text === 'string') {
        payloads[id] = { text: payload.text, ...(typeof payload.quoteMessageId === 'string' && payload.quoteMessageId ? { quoteMessageId: payload.quoteMessageId } : {}) };
      }
    }
    const at = clock();
    let changed = false;
    entries = normalized.map((entry) => {
      if (entry.status === 'sending') {
        changed = true;
        return { ...entry, status: 'unknown', lastErrorCode: 'WECHAT_SEND_UNKNOWN', completedAt: at, updatedAt: at, nextAttemptAt: undefined };
      }
      if (!WECHAT_OUTBOX_TERMINAL.has(entry.status)) {
        const payload = payloads[entry.clientMsgId];
        const payloadOk = entry.kind === 'text'
          ? Boolean(payload && typeof payload.text === 'string' && (!entry.textHash || hashText(payload.text) === entry.textHash))
          : Boolean(payload && payload.kind === entry.kind && typeof payload.filePath === 'string' && payload.filePath);
        if (!payloadOk) {
          changed = true;
          return { ...entry, status: 'failed', lastErrorCode: 'WECHAT_STORAGE_ERROR', completedAt: at, updatedAt: at, nextAttemptAt: undefined };
        }
      }
      return entry;
    });
    entries = pruneTerminal(entries, limit);
    if (changed) {
      try { persist(); } catch { /* 只读/损坏场景不阻断构造；后续 mutation 会再报错 */ }
    }
    return true;
  }

  function mutate(fn) {
    if (!ensureLoaded()) return fail('WECHAT_STORAGE_ERROR', 'outbox 存储损坏或不可读', '检查数据根下 wechat/outbox.json 与 outbox-payloads.json；为防重复发送已拒绝操作');
    try {
      const result = fn();
      persist();
      return result;
    } catch {
      // 内存可能已改了一半：丢掉缓存，下次从磁盘重载（不把内存里的“半次修改”当成已持久化）。
      loaded = false;
      return fail('WECHAT_STORAGE_ERROR', 'outbox 写入失败，未确认发送', '检查数据目录权限与磁盘空间；不要重复发送未确认消息');
    }
  }

  function find(clientMsgId) {
    return entries.find((entry) => entry.clientMsgId === clientMsgId) || null;
  }

  return {
    file,
    payloadFile,
    maxEntries: limit,
    /** 只读健康检查（不写盘）；用于调用方判断损坏。 */
    ensureLoaded,
    list() {
      if (!ensureLoaded()) return [];
      return clone(entries);
    },
    get(clientMsgId) {
      if (!ensureLoaded()) return null;
      const entry = find(String(clientMsgId ?? ''));
      return entry ? clone(entry) : null;
    },
    payloadFor(clientMsgId) {
      if (!ensureLoaded()) return null;
      const payload = payloads[String(clientMsgId ?? '')];
      return payload ? clone(payload) : null;
    },
    activeEntries() {
      if (!ensureLoaded()) return [];
      return clone(entries.filter((entry) => !WECHAT_OUTBOX_TERMINAL.has(entry.status))
        .sort((a, b) => (a.queuedAt - b.queuedAt) || (a.batchIndex - b.batchIndex)));
    },
    batchEntries(batchId) {
      if (!ensureLoaded()) return [];
      return clone(entries.filter((entry) => entry.batchId === batchId).sort((a, b) => a.batchIndex - b.batchIndex));
    },
    /**
     * 原子追加一批气泡（先检查容量；失败不改状态）。
     * items: [{clientMsgId, text, quoteMessageId?}]
     */
    enqueueBatch({ batchId, chatKey, chatId, chatType, account, items, now: at } = {}) {
      if (!ensureLoaded()) return fail('WECHAT_STORAGE_ERROR', 'outbox 存储损坏或不可读', '检查数据根后重试；为防重复发送已拒绝入队');
      if (!Array.isArray(items) || items.length === 0) return fail('WECHAT_INVALID_REQUEST', 'outbox 入队列表为空', '至少一条气泡');
      const ts = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : clock();
      const batch = typeof batchId === 'string' && batchId ? batchId.slice(0, 80) : `wb-${ts}-${crypto.randomBytes(6).toString('hex')}`;
      const newEntries = [];
      const newPayloads = {};
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index] || {};
        const id = typeof item.clientMsgId === 'string' ? item.clientMsgId : '';
        if (!isValidClientMsgId(id)) return fail('WECHAT_INVALID_SEND_REQUEST', 'clientMsgId 缺失或格式不符', '由 outbox 生成 8–80 位幂等键');
        if (find(id) || newEntries.some((entry) => entry.clientMsgId === id)) {
          return fail('WECHAT_INVALID_REQUEST', 'clientMsgId 已存在，拒绝重复入队', '每个气泡用新的 clientMsgId；重试复用已有条目');
        }
        const kind = ['image', 'sticker', 'voice'].includes(item.kind) ? item.kind : 'text';
        if (kind === 'text') {
          if (typeof item.text !== 'string' || !item.text.trim()) return fail('WECHAT_EMPTY_REPLY', '气泡文本为空', '去掉空白气泡');
        } else {
          // 媒体条目：filePath 必须是服务端从受管媒体目录解析出的绝对路径（outbox 永不接收客户端给的路径参数）。
          if (typeof item.filePath !== 'string' || !item.filePath.trim() || !path.isAbsolute(item.filePath) || item.filePath.length > 1024 || /[\u0000\r\n]/.test(item.filePath)) {
            return fail('WECHAT_INVALID_SEND_REQUEST', '媒体条目缺少合法的受管绝对 filePath', '由桥接从受控图片库/表情库/收到的媒体解析后再入队');
          }
        }
        const quote = typeof item.quoteMessageId === 'string' && item.quoteMessageId ? item.quoteMessageId.trim() : '';
        newEntries.push({
          clientMsgId: id,
          batchId: batch,
          batchIndex: index,
          chatKey: String(chatKey ?? ''),
          chatId: String(chatId ?? ''),
          chatType: chatType === 'group' ? 'group' : 'private',
          account: String(account ?? ''),
          kind,
          status: 'queued',
          attempts: 0,
          queuedAt: ts,
          createdAt: ts,
          updatedAt: ts,
          nextAttemptAt: ts,
          ...(kind === 'text' ? { textChars: Array.from(item.text).length, textHash: hashText(item.text) } : {}),
          ...(kind === 'text' && quote ? { quoteMessageId: quote } : {}),
        });
        if (kind === 'text') newPayloads[id] = { text: item.text, ...(quote ? { quoteMessageId: quote } : {}) };
        else {
          const durationMs = Number.isFinite(Number(item.durationMs)) && Number(item.durationMs) >= 0 ? Math.min(600000, Math.round(Number(item.durationMs))) : undefined;
          newPayloads[id] = { kind, filePath: item.filePath, ...(durationMs !== undefined ? { durationMs } : {}) };
        }
      }
      const pruned = pruneTerminal([...entries], limit - newEntries.length);
      if (pruned.length + newEntries.length > limit) {
        return fail('WECHAT_OUTBOX_FULL', `outbox 已满（上限 ${limit} 条，含未完成条目）`, '等待已有发送完成/失败，或清理旧记录后再试');
      }
      entries = [...pruned, ...newEntries];
      payloads = { ...payloads, ...newPayloads };
      try { persist(); } catch { return fail('WECHAT_STORAGE_ERROR', 'outbox 写入失败，未确认发送', '检查数据目录权限与磁盘空间'); }
      return { ok: true, entries: clone(newEntries) };
    },
    /** 开始一次真实 helper 发送尝试：attempts+1，状态 sending（崩溃后重启会转 unknown，不重发）。 */
    nextAttempt(clientMsgId, at) {
      const ts = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : clock();
      return mutate(() => {
        const entry = find(String(clientMsgId));
        if (!entry) return null;
        if (WECHAT_OUTBOX_TERMINAL.has(entry.status) || entry.status === 'sending') return null;
        entry.attempts += 1;
        entry.status = 'sending';
        entry.lastAttemptAt = ts;
        entry.firstAttemptAt = entry.firstAttemptAt ?? ts;
        entry.updatedAt = ts;
        delete entry.nextAttemptAt;
        return clone(entry);
      });
    },
    scheduleRetry(clientMsgId, { code = '', nextAttemptAt = 0 } = {}, at) {
      const ts = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : clock();
      return mutate(() => {
        const entry = find(String(clientMsgId));
        if (!entry || WECHAT_OUTBOX_TERMINAL.has(entry.status)) return null;
        entry.status = 'retry_wait';
        entry.updatedAt = ts;
        entry.nextAttemptAt = Math.max(ts, Math.floor(Number(nextAttemptAt) || ts));
        if (code) entry.lastErrorCode = String(code).slice(0, 64);
        return clone(entry);
      });
    },
    markSent(clientMsgId, result = {}, at) {
      const ts = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : clock();
      return mutate(() => {
        const entry = find(String(clientMsgId));
        if (!entry || entry.status === 'sent') return null;
        entry.status = 'sent';
        entry.updatedAt = ts;
        entry.completedAt = ts;
        delete entry.nextAttemptAt;
        delete entry.lastErrorCode;
        entry.messageIds = Array.isArray(result.messageIds) ? result.messageIds.slice(0, 32) : [];
        entry.messageId = result.messageId || entry.messageIds[0] || '';
        entry.channel = result.channel || 'unknown';
        entry.foregroundTouched = result.foregroundTouched === true;
        entry.deduplicated = result.deduplicated === true;
        delete payloads[entry.clientMsgId];
        return clone(entry);
      });
    },
    markFailed(clientMsgId, code, at) {
      return finishWith('failed', clientMsgId, code, at);
    },
    markUnknown(clientMsgId, code = 'WECHAT_SEND_UNKNOWN', at) {
      return finishWith('unknown', clientMsgId, code, at);
    },
  };

  function finishWith(status, clientMsgId, code, at) {
    const ts = Number.isFinite(Number(at)) ? Math.floor(Number(at)) : clock();
    return mutate(() => {
      const entry = find(String(clientMsgId));
      if (!entry) return null;
      if (entry.status === 'sent') return clone(entry);
      entry.status = status;
      entry.lastErrorCode = String(code || (status === 'unknown' ? 'WECHAT_SEND_UNKNOWN' : 'WECHAT_HELPER_ERROR')).slice(0, 64);
      entry.updatedAt = ts;
      entry.completedAt = ts;
      delete entry.nextAttemptAt;
      delete payloads[entry.clientMsgId];
      return clone(entry);
    });
  }
}
