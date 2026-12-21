/**
 * @file src/subsystems/memory-forget.js
 * @role 关键记忆“遗忘申请”：主人发起 → 主循环用开关同意/拒绝 → 同意归档，拒绝恢复
 * @exports forgetRequestsPath, readForgetRequests, listForgetRequests, pendingForgetCount,
 *          createForgetRequest, updateForgetRequest
 * @depends node:fs, node:path
 * @note 只存申请状态，不搬记忆正文；真正归档/恢复由 memory-write-service 在角色锁内做。
 *       不限时间，不自动过期；主人可强制归档。
 * @ai 改这里前：① 同一 memoryId 只能有一个 pending；② 状态只允许 pending/approved/rejected/forced；
 *     ③ 不写正文/密钥；④ 清旧申请不能删当前 pending。
 */
import fs from 'node:fs';
import path from 'node:path';

export const FORGET_STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'forced']);
const MAX_ITEMS = 500;

function forgetPath(characterDir) {
  return path.join(String(characterDir || ''), 'memory-v2', 'forget-requests.json');
}

function iso(now) {
  return new Date(Number(now) || Date.now()).toISOString();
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

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function text(value, max = 200) {
  return String(value ?? '').replace(/\r\n/g, '\n').trim().slice(0, max);
}

export function forgetRequestsPath(characterDir) {
  return forgetPath(characterDir);
}

export function readForgetRequests(characterDir) {
  const raw = readJson(forgetPath(characterDir), null);
  const items = Array.isArray(raw?.items) ? raw.items : [];
  return {
    version: 1,
    updatedAt: String(raw?.updatedAt ?? '').slice(0, 40),
    items: items
      .filter((item) => item && typeof item === 'object' && item.id && item.memoryId)
      .map((item) => ({
        id: text(item.id, 80),
        layer: item.layer === 'critical' ? 'critical' : 'critical',
        memoryId: text(item.memoryId, 100),
        title: text(item.title, 80),
        status: FORGET_STATUSES.includes(item.status) ? item.status : 'pending',
        requestedAt: text(item.requestedAt, 40),
        requestedBy: text(item.requestedBy, 40) || 'owner',
        decidedAt: text(item.decidedAt, 40),
        decidedBy: text(item.decidedBy, 40),
        note: text(item.note, 200),
      }))
      .slice(-MAX_ITEMS),
  };
}

function writeForgetRequests(characterDir, items, now = Date.now()) {
  const next = { version: 1, updatedAt: iso(now), items: (Array.isArray(items) ? items : []).slice(-MAX_ITEMS) };
  atomicWrite(forgetPath(characterDir), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

export function listForgetRequests(characterDir, { status = '' } = {}) {
  const store = readForgetRequests(characterDir);
  return {
    ...store,
    items: store.items.filter((item) => !status || item.status === status),
  };
}

export function pendingForgetCount(characterDir) {
  return listForgetRequests(characterDir, { status: 'pending' }).items.length;
}

/** 建申请；同一 memoryId 已有 pending 时返回原申请（幂等）。 */
export function createForgetRequest(characterDir, { memoryId, title = '', requestedBy = 'owner', now = Date.now() } = {}) {
  const id = text(memoryId, 100);
  if (!id) return { ok: false, error: '缺少关键记忆 id' };
  const store = readForgetRequests(characterDir);
  const existing = store.items.find((item) => item.memoryId === id && item.status === 'pending');
  if (existing) return { ok: true, request: existing, duplicate: true };
  const request = {
    id: `fr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    layer: 'critical',
    memoryId: id,
    title: text(title, 80),
    status: 'pending',
    requestedAt: iso(now),
    requestedBy: text(requestedBy, 40) || 'owner',
    decidedAt: '',
    decidedBy: '',
    note: '',
  };
  store.items.push(request);
  writeForgetRequests(characterDir, store.items, now);
  return { ok: true, request, duplicate: false };
}

/** 更新申请状态；只允许 pending → approved/rejected/forced。 */
export function updateForgetRequest(characterDir, requestId, patch = {}, { now = Date.now() } = {}) {
  const id = text(requestId, 80);
  const store = readForgetRequests(characterDir);
  const item = store.items.find((entry) => entry.id === id);
  if (!item) return { ok: false, error: '遗忘申请不存在' };
  const nextStatus = String(patch.status ?? '');
  if (nextStatus && !FORGET_STATUSES.includes(nextStatus)) return { ok: false, error: '非法申请状态' };
  if (nextStatus && item.status !== 'pending' && item.status !== nextStatus) {
    return { ok: false, error: `申请已经是 ${item.status}，不能再改` };
  }
  if (nextStatus) item.status = nextStatus;
  item.decidedAt = nextStatus ? iso(now) : item.decidedAt;
  item.decidedBy = nextStatus ? (text(patch.decidedBy, 40) || 'main') : item.decidedBy;
  if (patch.note !== undefined) item.note = text(patch.note, 200);
  writeForgetRequests(characterDir, store.items, now);
  return { ok: true, request: item, items: store.items };
}
