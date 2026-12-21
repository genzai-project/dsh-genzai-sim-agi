/**
 * @file src/memory-access.js
 * @role 跨会话记忆申请/授权：建档、问主人、同意/拒绝、一次性授权、过期、统计
 * @exports memoryAccessPath, requesterKindOfKey, isMemoryAccessRequesterKey,
 *          MEMORY_ACCESS_STATUSES, MEMORY_ACCESS_LIMITS,
 *          readMemoryAccess, createMemoryAccessRequest, markOwnerAsked,
 *          resolveMemoryAccessRequest, consumeMemoryGrant,
 *          pendingAccessLines, pendingOwnerRequests, listMemoryAccess, memoryAccessSummary
 * @depends node:fs, node:path, node:crypto, ./config-lock.js, ./subsystems/state.js
 * @note 记忆正文只进 grant，且只给申请方 key 读一次；申请记录只存“想读什么/为什么/主人怎么说”，
 *       不存已授权正文的副本。任何写盘都在每角色锁内原子替换，文件 0600。
 *       P75-R6 / D5-BP74-09 保留窗口（按设计，观察项）：grant 正文上限 4000 字、有效期 24h；
 *       grant 被消费或过期后正文不立即擦除，仍随角色目录 subsystems/memory-access.json（0600）保留到
 *       “该角色 grant 超过 20 条”触发 trimGrants：优先保留 active，其余按 createdAt 从最旧开始淘汰，
 *       即窗口 = 条数上限（≤20 条，时间上不设自动擦除；新 grant 少时可能长期保留）。
 *       读侧 listMemoryAccess / memoryAccessSummary / pendingAccessLines 只回元数据，不回正文；
 *       正文只在有效期内由 consumeMemoryGrant 给绑定申请方读一次。本策略只描述运行态，不迁移真实文件。
 * @ai 改这个文件前：① 不要在这里发 QQ；发消息由桥接路由做；② 状态只能按 pending-main→pending-owner→
 *      granted/denied 走；③ 一次性 grant 不能被第二个 key 消费；④ 失败给 code/error/hint。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from './config-lock.js';
import { ensureSubsystemDirs, subsystemsDir } from './subsystems/state.js';
import { parseSessionKey } from './qq-key.js';
import { memoryRequesterLabel } from './memory-labels.js';

export const MEMORY_ACCESS_VERSION = 1;
export const MEMORY_ACCESS_STATUSES = Object.freeze([
  'pending-main', 'pending-owner', 'granted', 'denied', 'expired',
]);
export const MEMORY_ACCESS_LIMITS = Object.freeze({
  maxPending: 10,
  maxPendingPerRequester: 3,
  maxRequests: 200,
  maxGrants: 20,
  ownerTtlMs: 72 * 60 * 60 * 1000,
  grantTtlMs: 24 * 60 * 60 * 1000,
  deniedVisibleMs: 24 * 60 * 60 * 1000,
  maxQuery: 1000,
  maxReason: 400,
  maxOwnerAnswer: 1000,
  maxContent: 4000,
  maxTitle: 120,
  maxTarget: 240,
  maxAskId: 80,
  maxHistory: 30,
  maxLines: 5,
});

const ALLOWED_REQUESTER = /^(?:private|group):\d+$/;
const ALLOWED_QQ_UIN_REQUESTER = /^qq:\d{5,12}:(?:private|group):\d+$/;
const ALLOWED_WECHAT_REQUESTER = /^wechat:[^:]+:(?:private|group):.+$/;

function iso(ms = Date.now()) {
  const d = new Date(Number(ms) || Date.now());
  return d.toISOString();
}

function clean(value, max = 400) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, Math.max(0, Number(max) || 0));
}

function oneLine(value, max = 400) {
  return clean(value, max).replace(/\s+/g, ' ').trim();
}

function fail(code, error, hint = '') {
  return { ok: false, code, error, ...(hint ? { hint } : {}) };
}

function emptyStore() {
  return { version: MEMORY_ACCESS_VERSION, updatedAt: '', requests: [], grants: [] };
}

export function memoryAccessPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'memory-access.json');
}

/** 申请方 key → qq/wechat/bili；pet/工作/画画等不允许申请。R4：微信私聊/群与 QQ 新键也纳入同一申请链。 */
export function requesterKindOfKey(key) {
  const value = String(key ?? '').trim();
  if (value === 'bili') return 'bili';
  if (ALLOWED_REQUESTER.test(value) || ALLOWED_QQ_UIN_REQUESTER.test(value)) return 'qq';
  if (ALLOWED_WECHAT_REQUESTER.test(value)) return 'wechat';
  return '';
}

export function isMemoryAccessRequesterKey(key) {
  return Boolean(requesterKindOfKey(key));
}

/** 同一 QQ 会话的新旧 key（qq:<uin>:private:1 / private:1）视作同一申请方；微信/其他必须全等。 */
export function sameRequesterKey(a, b) {
  const left = String(a ?? '').trim();
  const right = String(b ?? '').trim();
  if (!left || !right) return false;
  if (left === right) return true;
  const pa = parseSessionKey(left);
  const pb = parseSessionKey(right);
  return Boolean(pa && pb && pa.kind === pb.kind && pa.id === pb.id);
}

function newId(prefix, now) {
  return `${prefix}-${Number(now || Date.now()).toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function pushHistory(item, event, note = '', now = Date.now()) {
  if (!item) return;
  if (!Array.isArray(item.history)) item.history = [];
  item.history.push({ at: iso(now), event: clean(event, 40), note: clean(note, 200) });
  if (item.history.length > MEMORY_ACCESS_LIMITS.maxHistory) {
    item.history = item.history.slice(-MEMORY_ACCESS_LIMITS.maxHistory);
  }
}

function normalizeHistory(raw) {
  return (Array.isArray(raw) ? raw : [])
    .map((item) => ({
      at: String(item?.at ?? '').slice(0, 40),
      event: clean(item?.event, 40),
      note: clean(item?.note, 200),
    }))
    .filter((item) => item.event)
    .slice(-MEMORY_ACCESS_LIMITS.maxHistory);
}

function normalizeRequest(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = clean(raw.id, 80);
  const requesterKey = String(raw.requesterKey ?? '').trim();
  const requester = requesterKindOfKey(requesterKey);
  if (!id || !requester) return null;
  const status = MEMORY_ACCESS_STATUSES.includes(raw.status) ? raw.status : 'pending-main';
  return {
    id,
    requester,
    requesterKey,
    query: clean(raw.query, MEMORY_ACCESS_LIMITS.maxQuery),
    reason: clean(raw.reason, MEMORY_ACCESS_LIMITS.maxReason),
    askId: clean(raw.askId, MEMORY_ACCESS_LIMITS.maxAskId),
    status,
    createdAt: String(raw.createdAt ?? '').slice(0, 40),
    ownerAskedAt: String(raw.ownerAskedAt ?? '').slice(0, 40),
    ownerAnswer: clean(raw.ownerAnswer, MEMORY_ACCESS_LIMITS.maxOwnerAnswer),
    decidedAt: String(raw.decidedAt ?? '').slice(0, 40),
    decidedBy: clean(raw.decidedBy, 40),
    note: clean(raw.note, MEMORY_ACCESS_LIMITS.maxReason),
    grantId: clean(raw.grantId, 80),
    history: normalizeHistory(raw.history),
  };
}

function normalizeGrant(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = clean(raw.id, 80);
  const requesterKey = String(raw.requesterKey ?? '').trim();
  const content = String(raw.content ?? '').replace(/\r\n/g, '\n').slice(0, MEMORY_ACCESS_LIMITS.maxContent);
  if (!id || !requesterKindOfKey(requesterKey) || !content.trim()) return null;
  return {
    id,
    requestId: clean(raw.requestId, 80),
    requesterKey,
    title: oneLine(raw.title, MEMORY_ACCESS_LIMITS.maxTitle),
    target: oneLine(raw.target, MEMORY_ACCESS_LIMITS.maxTarget),
    content,
    truncated: raw.truncated === true,
    createdAt: String(raw.createdAt ?? '').slice(0, 40),
    expiresAt: String(raw.expiresAt ?? '').slice(0, 40),
    consumedAt: String(raw.consumedAt ?? '').slice(0, 40),
    consumedBy: clean(raw.consumedBy, 80),
  };
}

function normalizeStore(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const requests = (Array.isArray(src.requests) ? src.requests : [])
    .map(normalizeRequest)
    .filter(Boolean)
    .slice(-MEMORY_ACCESS_LIMITS.maxRequests);
  const grants = (Array.isArray(src.grants) ? src.grants : [])
    .map(normalizeGrant)
    .filter(Boolean)
    .slice(-MEMORY_ACCESS_LIMITS.maxGrants);
  return {
    version: MEMORY_ACCESS_VERSION,
    updatedAt: String(src.updatedAt ?? '').slice(0, 40),
    requests,
    grants,
  };
}

function readRaw(characterDir) {
  if (!characterDir) return { store: emptyStore(), corrupt: false, file: '' };
  const file = memoryAccessPath(characterDir);
  if (!fs.existsSync(file)) return { store: emptyStore(), corrupt: false, file };
  try {
    return { store: normalizeStore(JSON.parse(fs.readFileSync(file, 'utf8'))), corrupt: false, file };
  } catch {
    return { store: emptyStore(), corrupt: true, file };
  }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(2).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function writeStore(file, store, now) {
  store.version = MEMORY_ACCESS_VERSION;
  store.updatedAt = iso(now);
  atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
}

function withStore(characterDir, now, mutator) {
  if (!characterDir) return fail('MEMORY_ACCESS_NO_CHARACTER', '还没有当前角色', '先在「角色卡」页新建一个角色');
  try {
    ensureSubsystemDirs(characterDir);
  } catch (error) {
    return fail('MEMORY_ACCESS_DIR', `申请目录创建失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
  const file = memoryAccessPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const { store } = readRaw(characterDir);
      const result = mutator(store, now);
      if (result && result.ok !== false) writeStore(file, store, now);
      return result;
    });
  } catch (error) {
    const timeout = String(error?.code ?? '') === 'CONFIG_LOCK_TIMEOUT';
    return fail(
      timeout ? 'MEMORY_ACCESS_LOCK' : 'MEMORY_ACCESS_WRITE',
      timeout ? '记忆申请文件正被占用，稍后再试' : `记忆申请写入失败：${String(error?.message ?? error)}`,
      timeout ? '等一两秒重试；不要连续提交' : '检查角色目录/磁盘空间',
    );
  }
}

export function effectiveRequestStatus(request, now = Date.now()) {
  if (!request) return '';
  if (request.status === 'pending-owner') {
    const asked = Date.parse(request.ownerAskedAt || request.createdAt);
    if (Number.isFinite(asked) && asked + MEMORY_ACCESS_LIMITS.ownerTtlMs <= now) return 'expired';
  }
  return MEMORY_ACCESS_STATUSES.includes(request.status) ? request.status : 'pending-main';
}

export function effectiveGrantState(grant, now = Date.now()) {
  if (!grant) return '';
  if (grant.consumedAt) return 'consumed';
  const created = Date.parse(grant.createdAt);
  const expires = Date.parse(grant.expiresAt);
  const deadline = Number.isFinite(expires) ? expires : (Number.isFinite(created) ? created + MEMORY_ACCESS_LIMITS.grantTtlMs : 0);
  if (deadline && deadline <= now) return 'expired';
  return 'active';
}

function findRequest(store, requestId) {
  const id = String(requestId ?? '').trim();
  if (!id) return null;
  return store.requests.find((item) => item.id === id) ?? null;
}

function findGrant(store, grantId) {
  const id = String(grantId ?? '').trim();
  if (!id) return null;
  return store.grants.find((item) => item.id === id) ?? null;
}

function trimRequests(store) {
  const max = MEMORY_ACCESS_LIMITS.maxRequests;
  if (store.requests.length <= max) return;
  const pending = store.requests.filter((item) => ['pending-main', 'pending-owner'].includes(item.status));
  const done = store.requests.filter((item) => !['pending-main', 'pending-owner'].includes(item.status))
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  store.requests = [...done.slice(-(max - pending.length)), ...pending];
  if (store.requests.length > max) store.requests = store.requests.slice(-max);
}

function trimGrants(store) {
  const max = MEMORY_ACCESS_LIMITS.maxGrants;
  if (store.grants.length <= max) return;
  const active = store.grants.filter((item) => effectiveGrantState(item) === 'active');
  const rest = store.grants.filter((item) => effectiveGrantState(item) !== 'active')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  store.grants = [...rest.slice(-(max - active.length)), ...active].slice(-max);
}

export function readMemoryAccess(characterDir) {
  const { store, corrupt } = readRaw(characterDir);
  return { ...store, corrupt };
}

export function createMemoryAccessRequest(characterDir, {
  requesterKey = '', query = '', reason = '', askId = '', now = Date.now(),
} = {}) {
  const key = String(requesterKey ?? '').trim();
  const requester = requesterKindOfKey(key);
  if (!requester) return fail('MEMORY_ACCESS_REQUESTER', '申请方必须是 QQ 私聊/群、微信私聊/群或 B站', 'requesterKey 用 private:<QQ> / group:<群号> / qq:<号>:<private|group>:<id> / wechat:<账号>:<private|group>:<对象> / bili');
  const text = clean(query, MEMORY_ACCESS_LIMITS.maxQuery);
  if (!text) return fail('MEMORY_ACCESS_QUERY', '要写清想读什么', '一句话说明目标：哪个会话/哪段时间/什么话题');
  const why = clean(reason, MEMORY_ACCESS_LIMITS.maxReason);
  const ask = clean(askId, MEMORY_ACCESS_LIMITS.maxAskId);
  return withStore(characterDir, now, (store) => {
    const pending = store.requests.filter((item) => ['pending-main', 'pending-owner'].includes(effectiveRequestStatus(item, now)));
    const dup = pending.find((item) => item.requesterKey === key && item.query === text);
    if (dup) {
      if (why) dup.reason = why;
      if (ask) dup.askId = ask;
      pushHistory(dup, 'merged', '同一申请方重复提交，已合并', now);
      return { ok: true, merged: true, request: dup, pending: pending.length };
    }
    const senderPending = pending.filter((item) => item.requesterKey === key).length;
    if (senderPending >= MEMORY_ACCESS_LIMITS.maxPendingPerRequester) {
      return fail('MEMORY_ACCESS_QUEUE_FULL', `${key} 还有 ${senderPending} 条申请没处理`, '等主循环处理完再提；重复请求会合并');
    }
    if (pending.length >= MEMORY_ACCESS_LIMITS.maxPending) {
      return fail('MEMORY_ACCESS_QUEUE_FULL', `待处理申请已有 ${pending.length} 条`, '等主循环处理完再提');
    }
    const request = {
      id: newId('ma', now),
      requester,
      requesterKey: key,
      query: text,
      reason: why,
      askId: ask,
      status: 'pending-main',
      createdAt: iso(now),
      ownerAskedAt: '',
      ownerAnswer: '',
      decidedAt: '',
      decidedBy: '',
      note: '',
      grantId: '',
      history: [{ at: iso(now), event: 'created', note: '' }],
    };
    store.requests.push(request);
    trimRequests(store);
    return { ok: true, request, merged: false, pending: pending.length + 1 };
  });
}

export function markOwnerAsked(characterDir, requestId, { now = Date.now() } = {}) {
  return withStore(characterDir, now, (store) => {
    const request = findRequest(store, requestId);
    if (!request) return fail('MEMORY_ACCESS_NOT_FOUND', '这条申请不存在或已被清理', '刷新安全页后重试');
    const status = effectiveRequestStatus(request, now);
    if (status === 'pending-owner') return { ok: true, already: true, request };
    if (status !== 'pending-main') return fail('MEMORY_ACCESS_DONE', `这条申请已经是 ${status}`, '不要重复问主人');
    request.status = 'pending-owner';
    request.ownerAskedAt = iso(now);
    pushHistory(request, 'asked-owner', '', now);
    return { ok: true, request };
  });
}

export function resolveMemoryAccessRequest(characterDir, requestId, {
  approve = false, reason = '', ownerAnswer = '', grant = null, by = 'main', now = Date.now(),
} = {}) {
  return withStore(characterDir, now, (store) => {
    const request = findRequest(store, requestId);
    if (!request) return fail('MEMORY_ACCESS_NOT_FOUND', '这条申请不存在或已被清理', '刷新安全页后重试');
    const status = effectiveRequestStatus(request, now);
    if (status === 'granted' || status === 'denied') return fail('MEMORY_ACCESS_DONE', `这条申请已经是 ${status}`, '不要重复处理');
    if (status === 'expired') return fail('MEMORY_ACCESS_EXPIRED', '这条申请已过期', '让申请方重新提；不要直接授权旧申请');
    const answer = clean(ownerAnswer, MEMORY_ACCESS_LIMITS.maxOwnerAnswer);
    const note = clean(reason, MEMORY_ACCESS_LIMITS.maxReason);
    if (approve) {
      const content = String(grant?.content ?? '').replace(/\r\n/g, '\n').trim();
      if (!content) return fail('MEMORY_ACCESS_GRANT_REQUIRED', '同意时必须给原文片段', 'items 读不到原文时用 text 传；不要空授权');
      const limited = content.slice(0, MEMORY_ACCESS_LIMITS.maxContent);
      const gid = newId('g', now);
      const object = {
        id: gid,
        requestId: request.id,
        requesterKey: request.requesterKey,
        title: oneLine(grant?.title, MEMORY_ACCESS_LIMITS.maxTitle),
        target: oneLine(grant?.target, MEMORY_ACCESS_LIMITS.maxTarget),
        content: limited,
        truncated: grant?.truncated === true || content.length > limited.length,
        createdAt: iso(now),
        expiresAt: iso(now + MEMORY_ACCESS_LIMITS.grantTtlMs),
        consumedAt: '',
        consumedBy: '',
      };
      store.grants.push(object);
      trimGrants(store);
      request.status = 'granted';
      request.grantId = gid;
      request.decidedAt = iso(now);
      request.decidedBy = clean(by, 40) || 'main';
      request.ownerAnswer = answer;
      request.note = note;
      pushHistory(request, 'granted', object.truncated ? '授权原文超长已截断' : '', now);
      return { ok: true, request, grant: object };
    }
    request.status = 'denied';
    request.decidedAt = iso(now);
    request.decidedBy = clean(by, 40) || 'main';
    request.ownerAnswer = answer;
    request.note = note || '主人没同意';
    pushHistory(request, 'denied', request.note, now);
    return { ok: true, request, grant: null };
  });
}

export function consumeMemoryGrant(characterDir, grantId, requesterKey, { now = Date.now() } = {}) {
  const key = String(requesterKey ?? '').trim();
  return withStore(characterDir, now, (store) => {
    const grant = findGrant(store, grantId);
    if (!grant) return fail('GRANT_NOT_FOUND', '这条授权不存在或已被清理', '让主循环重新申请');
    if (!sameRequesterKey(grant.requesterKey, key)) return fail('GRANT_SCOPE', '这条授权只属于申请它的会话', '不要跨会话读授权');
    const state = effectiveGrantState(grant, now);
    if (state === 'consumed') return fail('GRANT_CONSUMED', '这条授权已经读过了', '一次性授权；需要再读请让主循环重新申请');
    if (state === 'expired') return fail('GRANT_EXPIRED', '这条授权已过期', '让主循环重新申请');
    grant.consumedAt = iso(now);
    grant.consumedBy = key;
    const request = findRequest(store, grant.requestId);
    if (request) pushHistory(request, 'grant-consumed', key, now);
    return {
      ok: true,
      grantId: grant.id,
      requestId: grant.requestId,
      title: grant.title,
      target: grant.target,
      content: grant.content,
      truncated: grant.truncated === true,
      consumedAt: grant.consumedAt,
    };
  });
}

/** 申请方下次醒来时注入的短行：主人同意的授权 + 最近被拒的结果。 */
export function pendingAccessLines(characterDir, requesterKey, { now = Date.now() } = {}) {
  const key = String(requesterKey ?? '').trim();
  if (!key) return [];
  const { store } = readRaw(characterDir);
  const grants = store.grants
    .filter((item) => sameRequesterKey(item.requesterKey, key) && effectiveGrantState(item, now) === 'active')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((item) => ({
      kind: 'grant',
      grantId: item.id,
      title: item.title || '（未命名授权）',
      createdAt: item.createdAt,
    }));
  const denied = store.requests
    .filter((item) => sameRequesterKey(item.requesterKey, key) && effectiveRequestStatus(item, now) === 'denied')
    .filter((item) => {
      const at = Date.parse(item.decidedAt);
      return Number.isFinite(at) && now - at <= MEMORY_ACCESS_LIMITS.deniedVisibleMs;
    })
    .sort((a, b) => String(b.decidedAt).localeCompare(String(a.decidedAt)))
    .map((item) => ({
      kind: 'denied',
      requestId: item.id,
      reason: item.note || '主人没同意',
      decidedAt: item.decidedAt,
    }));
  return [...grants, ...denied].slice(0, MEMORY_ACCESS_LIMITS.maxLines);
}

/** 等主人回复的申请（QQ 主人私聊状态行用）。 */
export function pendingOwnerRequests(characterDir, { now = Date.now() } = {}) {
  const { store } = readRaw(characterDir);
  return store.requests
    .filter((item) => effectiveRequestStatus(item, now) === 'pending-owner')
    .sort((a, b) => String(a.ownerAskedAt).localeCompare(String(b.ownerAskedAt)));
}

export function memoryAccessStats(characterDir, { now = Date.now() } = {}) {
  const { store, corrupt } = readRaw(characterDir);
  const requests = store.requests.map((item) => ({ ...item, status: effectiveRequestStatus(item, now) }));
  const grants = store.grants.map((item) => ({ ...item, state: effectiveGrantState(item, now) }));
  return {
    totalRequests: requests.length,
    pendingMain: requests.filter((item) => item.status === 'pending-main').length,
    pendingOwner: requests.filter((item) => item.status === 'pending-owner').length,
    granted: requests.filter((item) => item.status === 'granted').length,
    denied: requests.filter((item) => item.status === 'denied').length,
    expired: requests.filter((item) => item.status === 'expired').length,
    totalGrants: grants.length,
    activeGrants: grants.filter((item) => item.state === 'active').length,
    consumedGrants: grants.filter((item) => item.state === 'consumed').length,
    expiredGrants: grants.filter((item) => item.state === 'expired').length,
    corrupt,
  };
}

export function listMemoryAccess(characterDir, { status = '', limit = 50, now = Date.now() } = {}) {
  const max = Math.max(1, Math.min(200, Number(limit) || 50));
  const { store, corrupt } = readRaw(characterDir);
  const wanted = String(status ?? '').trim();
  const requests = store.requests
    // P77-FIX2：控制面只显示短的可辨名（QQ/微信 · 私聊/群聊），完整 requesterKey 仍随对象返回但界面不铺开。
    .map((item) => ({
      ...item,
      status: effectiveRequestStatus(item, now),
      requesterLabel: memoryRequesterLabel(item.requester, item.requesterKey),
    }))
    .filter((item) => !wanted || item.status === wanted)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, max);
  const grants = store.grants
    .map((item) => ({
      id: item.id,
      requestId: item.requestId,
      requesterKey: item.requesterKey,
      title: item.title,
      target: item.target,
      createdAt: item.createdAt,
      expiresAt: item.expiresAt,
      consumedAt: item.consumedAt,
      state: effectiveGrantState(item, now),
    }))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 10);
  return { ok: true, requests, grants, stats: memoryAccessStats(characterDir, { now }), updatedAt: store.updatedAt, corrupt };
}

/** 安全与隐私页用：统计 + 最近申请；不返回授权正文。 */
export function memoryAccessSummary(characterDir, { now = Date.now(), limit = 20 } = {}) {
  if (!characterDir) return { ok: true, stats: memoryAccessStats('', { now }), requests: [], grants: [], updatedAt: '', corrupt: false };
  const listed = listMemoryAccess(characterDir, { limit, now });
  return {
    ok: true,
    stats: listed.stats,
    requests: listed.requests,
    grants: listed.grants,
    updatedAt: listed.updatedAt,
    corrupt: listed.corrupt,
  };
}
