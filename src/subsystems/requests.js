/**
 * @file src/subsystems/requests.js
 * @role 非主循环子系统的“内心/角色卡更新请求”队列
 * @exports requestsPath, readInnerRequests, addInnerRequest, resolveInnerRequest
 * @depends ../config-lock.js, ./state.js
 * @note 只有主循环能直接写内心/角色卡；QQ/B站/工作只能往这里写请求。
 *       队列是“建议”，不是授权；主循环可以拒绝。
 * @ai 改这个文件前：① 不要把请求直接应用；② 只收 inner/card 两类；
 *     ③ changes 是对象，不能是整段提示词/脚本；④ 最多 50 条 pending。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from '../config-lock.js';
import { ensureSubsystemDirs, subsystemsDir } from './state.js';

const MAX_PENDING = 50;
export const MAX_PENDING_PER_SENDER = 5;
const KINDS = Object.freeze(['inner', 'card', 'subsystem', 'work']);
const STATUSES = Object.freeze(['pending', 'applied', 'rejected']);

export function requestsPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'inner-requests.json');
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = (Array.isArray(src.items) ? src.items : [])
    .map((item) => {
      const id = String(item?.id ?? '').trim();
      const kind = KINDS.includes(item?.kind) ? item.kind : '';
      const changes = item?.changes && typeof item.changes === 'object' && !Array.isArray(item.changes) ? item.changes : null;
      if (!id || !kind || !changes) return null;
      return {
        id,
        from: String(item?.from ?? 'unknown').slice(0, 40),
        kind,
        changes,
        requestHash: String(item?.requestHash ?? '').slice(0, 40),
        mergedCount: Math.max(0, Math.round(Number(item?.mergedCount) || 0)),
        reason: String(item?.reason ?? '').slice(0, 400),
        status: STATUSES.includes(item?.status) ? item.status : 'pending',
        at: String(item?.at ?? '').slice(0, 40) || new Date().toISOString(),
        resolvedAt: String(item?.resolvedAt ?? '').slice(0, 40),
        resolvedBy: String(item?.resolvedBy ?? '').slice(0, 40),
        note: String(item?.note ?? '').slice(0, 400),
      };
    })
    .filter(Boolean)
    .slice(-200);
  return { version: 1, items, updatedAt: String(src.updatedAt ?? '').slice(0, 40) };
}

export function readInnerRequests(characterDir, { status = '' } = {}) {
  const store = normalize(readJson(requestsPath(characterDir), null));
  const wanted = String(status ?? '').trim();
  if (!wanted) return store;
  return { ...store, items: store.items.filter((item) => item.status === wanted) };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/** 同一发送方 + 同 kind + 同 changes → 同 hash；reason 允许更新，不参与去重。 */
export function requestHash(kind, changes) {
  return crypto.createHash('sha1').update(`${kind}\n${stableJson(changes ?? {})}`).digest('hex').slice(0, 32);
}

/**
 * 追加一条更新请求（锁内）。
 * @param {string} characterDir
 * @param {{from:string, kind:'inner'|'card', changes:object, reason?:string}} input
 */
export function addInnerRequest(characterDir, { from = 'unknown', kind, changes, reason = '' } = {}) {
  if (!characterDir) return { ok: false, code: 'REQUEST_NO_CHARACTER', error: '还没有当前角色' };
  const k = String(kind ?? '').trim();
  if (!KINDS.includes(k)) return { ok: false, code: 'REQUEST_KIND', error: '请求类型必须是 inner / card / subsystem / work' };
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    return { ok: false, code: 'REQUEST_CHANGES', error: 'changes 必须是对象' };
  }
  ensureSubsystemDirs(characterDir);
  const file = requestsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = normalize(readJson(file, null));
      const sender = String(from || 'unknown').slice(0, 40);
      const hash = requestHash(k, changes);
      const pending = store.items.filter((item) => item.status === 'pending');
      // 同一发送方、同类型、同 changes 的重复请求合并，避免重复请求挤掉重要请求。
      const dup = pending.find((item) => item.from === sender && item.kind === k
        && (item.requestHash || requestHash(item.kind, item.changes)) === hash);
      if (dup) {
        dup.requestHash = hash;
        dup.at = new Date().toISOString();
        dup.reason = String(reason ?? '').slice(0, 400) || dup.reason;
        dup.mergedCount = Math.max(1, Number(dup.mergedCount) || 0) + 1;
        store.updatedAt = dup.at;
        atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
        return { ok: true, merged: true, request: dup, pending: pending.length };
      }
      const senderPending = pending.filter((item) => item.from === sender);
      if (senderPending.length >= MAX_PENDING_PER_SENDER) {
        return {
          ok: false, code: 'REQUEST_QUEUE_FULL',
          error: `${sender} 的待处理请求已有 ${senderPending.length} 条，先让主循环处理`,
          hint: '重复请求会合并；重要的事请合并成一条再提交',
        };
      }
      if (pending.length >= MAX_PENDING) {
        return { ok: false, code: 'REQUEST_QUEUE_FULL', error: `待处理请求已有 ${pending.length} 条，先让主循环处理` };
      }
      const item = {
        id: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        from: sender,
        kind: k,
        changes,
        requestHash: hash,
        mergedCount: 0,
        reason: String(reason ?? '').slice(0, 400),
        status: 'pending',
        at: new Date().toISOString(),
        resolvedAt: '',
        resolvedBy: '',
        note: '',
      };
      store.items.push(item);
      store.items = store.items.slice(-200);
      store.updatedAt = new Date().toISOString();
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, request: item, pending: pending.length + 1 };
    });
  } catch (error) {
    return { ok: false, code: 'REQUEST_WRITE', error: `请求写入失败：${String(error?.message ?? error)}` };
  }
}

/** 主循环/主人处理请求：applied / rejected。 */
export function resolveInnerRequest(characterDir, id, { status = 'applied', by = 'main', note = '' } = {}) {
  const requestId = String(id ?? '').trim();
  if (!requestId) return { ok: false, code: 'REQUEST_ID', error: '缺少请求 id' };
  const nextStatus = String(status ?? '').trim();
  if (nextStatus !== 'applied' && nextStatus !== 'rejected') {
    return { ok: false, code: 'REQUEST_STATUS', error: 'status 只能是 applied / rejected' };
  }
  const file = requestsPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = normalize(readJson(file, null));
      const item = store.items.find((entry) => entry.id === requestId);
      if (!item) return { ok: false, code: 'REQUEST_NOT_FOUND', error: '请求不存在或已被处理' };
      if (item.status !== 'pending') return { ok: false, code: 'REQUEST_DONE', error: `请求已经是 ${item.status}` };
      item.status = nextStatus;
      item.resolvedAt = new Date().toISOString();
      item.resolvedBy = String(by || 'main').slice(0, 40);
      item.note = String(note ?? '').slice(0, 400);
      store.updatedAt = new Date().toISOString();
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, request: item };
    });
  } catch (error) {
    return { ok: false, code: 'REQUEST_WRITE', error: `请求处理失败：${String(error?.message ?? error)}` };
  }
}
