/**
 * @file src/memory-write-service.js
 * @role 四层记忆的唯一写入服务：每角色一把跨进程锁 + 幂等键 + revision
 * @exports memoryWritePaths, withCharacterWriteLock, appendShortMemory, appendLongMemory,
 *          appendKeyMemory, appendCommentMemory, archiveLongMemory, archiveKeyMemory,
 *          readMemoryRevision, readClarityStore, getMemoryClarity, markMemoryRead, markCharacterAwake,
 *          setMemoryClarity, forgetMemory, deleteShortRound, sweepForget, requestCriticalForget,
 *          listMemoryForgetRequests, reviewForget, forceForgetCritical,
 *          restoreMemory, recallArchive, restoreArchiveSafe, listMemoryArchive, memoryArchiveStats
 * @depends ./memory-v2.js, ./memory-clarity.js, ./memory-digital-life.js,
 *          ./subsystems/memory-forget.js, ./config-lock.js
 * @note 所有子系统（QQ/B站/工作/主循环/宿主 UI）都必须走这里，不直接碰 memory-v2 文件。
 *       读路径不需要锁；写路径锁内重读再合并，避免后写覆盖先写/丢评论。
 *       P33-R3（R-7）：宿主"删一轮短时"也必须走 deleteShortRound —— 以前在锁外
 *       读-改-写，与控制台并发的 append 互踩，新行会被 rename 覆盖丢失。
 * @ai 改这个文件前：① 不要在这里做网络/模型调用；② 锁内只做文件读写；
 *     ③ 幂等键只用于“重试不重复写”，不要拿它当业务主键；④ 不写正文到日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from './config-lock.js';
import {
  memoryV2Paths, ensureMemoryV2Dirs,
  appendShortTerm, appendLongTerm, appendCritical, appendCriticalComment,
  archiveLongTerm, unarchiveLongTerm, archiveCriticalEntry, migrateLegacyMemory,
  readShortTerm, readShortTermTitles, groupShortTermRounds, readShortTermRound,
  readLongTerm, readLongTermById, readCritical, MEMORY_V2_VERSION,
} from './memory-v2.js';
import {
  CLARITY_MAX, DAY_MS, clampClarity, normalizeClarityEntry, decayEntry,
  applyReadBonus, clarityValueFor, initialShortClarity, initialLongClarity,
  localDayKey, normalizeWakeDays,
} from './memory-clarity.js';
import {
  digitalLifeStats, listDigitalLife, putDigitalLifeEntry,
  readDigitalLifeEntry, removeDigitalLifeEntry, rebuildDigitalLifeIndex,
} from './memory-digital-life.js';
import {
  createForgetRequest, listForgetRequests, updateForgetRequest,
} from './subsystems/memory-forget.js';
// P58-R8：写入成功后顺手做一次轻量索引体检（只读；不一致由页面「一键修」处理）。
import { checkMemoryIndex } from './memory-index-check.js';

/** 写后体检：只读、失败不影响这次写入（返回值里给 indexCheck 供工具/页面提示）。 */
function indexCheckQuiet(characterDir) {
  try {
    const result = checkMemoryIndex(characterDir, { now: Date.now() });
    if (!result || typeof result !== 'object') return null;
    return {
      ok: result.ok === true,
      long: { disk: result.long?.disk ?? 0, index: result.long?.index ?? 0, missing: result.long?.missing?.length ?? 0, orphans: result.long?.orphans?.length ?? 0 },
      critical: { disk: result.critical?.disk ?? 0, index: result.critical?.index ?? 0, missing: result.critical?.missing?.length ?? 0, orphans: result.critical?.orphans?.length ?? 0 },
    };
  } catch { return null; }
}

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;
const JOURNAL_MAX = 2000;
const JOURNAL_MAX_AGE_MS = 7 * 24 * 3600_000;

export function memoryWritePaths(characterDir) {
  const p = memoryV2Paths(characterDir);
  return {
    ...p,
    journal: path.join(p.dir, 'write-journal.jsonl'),
    revision: path.join(p.dir, 'write-revision.json'),
    lock: path.join(String(characterDir ?? ''), '.write'),
  };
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
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readJournal(characterDir) {
  const p = memoryWritePaths(characterDir);
  let text = '';
  try { text = fs.readFileSync(p.journal, 'utf8'); } catch { return []; }
  const cutoff = Date.now() - JOURNAL_MAX_AGE_MS;
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed);
      if (item && typeof item === 'object' && Number(item.at) >= cutoff) items.push(item);
    } catch {}
  }
  return items.slice(-JOURNAL_MAX);
}

function writeJournal(characterDir, items) {
  const p = memoryWritePaths(characterDir);
  atomicWrite(p.journal, `${items.map((item) => JSON.stringify(item)).join('\n')}\n`);
}

function findIdempotent(characterDir, key) {
  if (!key) return null;
  const items = readJournal(characterDir);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.key === key) return items[i];
  }
  return null;
}

function rememberIdempotent(characterDir, record) {
  if (!record?.key) return;
  const items = readJournal(characterDir);
  items.push(record);
  writeJournal(characterDir, items.slice(-JOURNAL_MAX));
}

export function readMemoryRevision(characterDir) {
  const p = memoryWritePaths(characterDir);
  const raw = readJson(p.revision, null);
  const rev = Math.max(0, Math.round(Number(raw?.rev) || 0));
  return {
    version: 1,
    rev,
    at: String(raw?.at ?? '').slice(0, 40),
    lastSource: String(raw?.lastSource ?? '').slice(0, 40),
    lastKind: String(raw?.lastKind ?? '').slice(0, 40),
    lastScope: String(raw?.lastScope ?? '').slice(0, 80),
    lastAt: String(raw?.lastAt ?? raw?.at ?? '').slice(0, 40),
  };
}

function bumpRevision(characterDir, source = '', meta = {}) {
  const p = memoryWritePaths(characterDir);
  const prev = readMemoryRevision(characterDir);
  const next = {
    version: 1,
    rev: prev.rev + 1,
    at: new Date().toISOString(),
    lastSource: String(source ?? '').slice(0, 40),
    lastKind: String(meta.kind ?? '').slice(0, 40),
    lastScope: String(meta.scope ?? '').slice(0, 80),
    lastAt: new Date().toISOString(),
  };
  atomicWrite(p.revision, `${JSON.stringify(next, null, 2)}\n`);
  return next.rev;
}

/**
 * 每角色一把跨进程锁。所有写记忆/内心/角色卡都应走这里。
 * @param {string} characterDir
 * @param {() => T} fn 同步函数；锁内不要做网络/模型调用
 * @param {{timeoutMs?:number, staleMs?:number}} [options]
 * @template T
 */
export function withCharacterWriteLock(characterDir, fn, options = {}) {
  if (!characterDir) throw new Error('withCharacterWriteLock: 缺少角色目录');
  fs.mkdirSync(String(characterDir), { recursive: true });
  ensureMemoryV2Dirs(characterDir);
  return withConfigLock(memoryWritePaths(characterDir).lock, fn, {
    timeoutMs: LOCK_TIMEOUT_MS,
    staleMs: LOCK_STALE_MS,
    ...options,
  });
}

function lockFailure(error) {
  const code = String(error?.code ?? '');
  if (code === 'CONFIG_LOCK_TIMEOUT') {
    return { ok: false, code: 'MEMORY_LOCK_TIMEOUT', error: '记忆写入排队超时，稍后重试', hint: '同一角色同时写入太多；本机重试通常几秒内恢复' };
  }
  return { ok: false, code: 'MEMORY_WRITE', error: `记忆写入失败：${String(error?.message ?? error)}` };
}

function idempotency(key, kind, source, payload) {
  const explicit = String(key ?? '').trim();
  if (explicit) return explicit.slice(0, 240);
  // 没显式键就不去重：避免把“同一分钟写了两条相似日记”误判成重试。
  void kind; void source; void payload;
  return '';
}

/** 短时事件：高频；锁超时返回错误，由调用方决定是否丢弃。 */
export function appendShortMemory(characterDir, event = {}, { source = 'qq', idempotencyKey = '', now = Date.now(), capChars = DEFAULT_SHORT_SESSION_CAP_CHARS } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      try { noteCurrentWakeLocked(characterDir, readClarityStore(characterDir, { now }), now); } catch {}
      const key = idempotency(idempotencyKey, 'short', source, event);
      const dup = findIdempotent(characterDir, key);
      if (dup) return { ok: true, duplicate: true, entry: { id: dup.id }, revision: readMemoryRevision(characterDir).rev };
      const record = appendShortTerm(characterDir, event, { now });
      if (!record) return { ok: false, code: 'MEMORY_EMPTY', error: '短时记忆正文为空' };
      rememberIdempotent(characterDir, { key, kind: 'short', id: record.id, at: Date.now(), source });
      const capacity = enforceShortCapacityLocked(characterDir, String(event.key ?? ''), capChars, now);
      const revision = bumpRevision(characterDir, source, { kind: 'short', scope: event.scope || event.key || '' });
      return { ok: true, entry: record, revision, capacity };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

export function appendLongMemory(characterDir, entry = {}, { source = 'model', idempotencyKey = '', now = Date.now(), capChars = DEFAULT_LONG_CHARACTER_CAP_CHARS } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      try { noteCurrentWakeLocked(characterDir, readClarityStore(characterDir, { now }), now); } catch {}
      const key = idempotency(idempotencyKey, 'long', source, entry);
      const dup = findIdempotent(characterDir, key);
      if (dup) return { ok: true, duplicate: true, entry: { id: dup.id }, revision: readMemoryRevision(characterDir).rev };
      const record = appendLongTerm(characterDir, entry, { now });
      if (!record) return { ok: false, code: 'MEMORY_EMPTY', error: '长时记忆至少要有 review 或 thought' };
      rememberIdempotent(characterDir, { key, kind: 'long', id: record.id, at: Date.now(), source });
      const capacity = enforceLongCapacityLocked(characterDir, capChars, now);
      const revision = bumpRevision(characterDir, source, { kind: 'long', scope: entry.scope || '' });
      // P58-R8：写完顺手体检（只读）；索引重建本身在 appendLongTerm 里已经做过。
      return { ok: true, entry: record, revision, capacity, indexCheck: indexCheckQuiet(characterDir) };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

export function appendKeyMemory(characterDir, entry = {}, { source = 'model', idempotencyKey = '', now = Date.now() } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      try { noteCurrentWakeLocked(characterDir, readClarityStore(characterDir, { now }), now); } catch {}
      const key = idempotency(idempotencyKey, 'key', source, entry);
      const dup = findIdempotent(characterDir, key);
      if (dup) return { ok: true, duplicate: true, entry: { id: dup.id }, revision: readMemoryRevision(characterDir).rev };
      const record = appendCritical(characterDir, entry, { now });
      if (!record) return { ok: false, code: 'MEMORY_EMPTY', error: '关键记忆不能为空' };
      rememberIdempotent(characterDir, { key, kind: 'key', id: record.id, at: Date.now(), source });
      const revision = bumpRevision(characterDir, source, { kind: 'key', scope: entry.scope || '' });
      // P58-R8：写完顺手体检（只读）；关键索引重建在 appendCritical 里已经做过。
      return { ok: true, entry: record, revision, indexCheck: indexCheckQuiet(characterDir) };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

export function appendCommentMemory(characterDir, payload = {}, { source = 'model', idempotencyKey = '', now = Date.now() } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      const key = idempotency(idempotencyKey, 'comment', source, payload);
      const dup = findIdempotent(characterDir, key);
      if (dup) return { ok: true, duplicate: true, comment: { id: dup.id }, revision: readMemoryRevision(characterDir).rev };
      const comment = appendCriticalComment(characterDir, payload, { now });
      if (!comment) return { ok: false, code: 'MEMORY_COMMENT_LIMIT', error: '这条记忆的评论太多，或内容为空' };
      rememberIdempotent(characterDir, { key, kind: 'comment', id: comment.id, at: Date.now(), source });
      const revision = bumpRevision(characterDir, source, { kind: 'comment', scope: payload.scope || '' });
      return { ok: true, comment, revision };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

export function archiveLongMemory(characterDir, id, { source = 'owner' } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      const entry = readLongTermById(characterDir, id);
      if (entry) {
        putDigitalLifeEntry(characterDir, {
          layer: 'long', id: entry.id, title: entry.title, at: entry.at,
          reason: 'owner', data: entry,
        });
      }
      const result = archiveLongTerm(characterDir, id);
      if (result?.ok === false) return result;
      const revision = bumpRevision(characterDir, source, { kind: 'archive-long' });
      return { ok: true, result, revision };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

export function archiveKeyMemory(characterDir, id, { source = 'owner', now = Date.now() } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      const entry = readCritical(characterDir, id);
      if (entry) {
        putDigitalLifeEntry(characterDir, {
          layer: 'critical', id: entry.id, title: entry.title, at: entry.createdAt,
          reason: 'owner', data: entry, now,
        });
      }
      const result = archiveCriticalEntry(characterDir, id, now);
      if (result?.ok === false) return result;
      const revision = bumpRevision(characterDir, source, { kind: 'archive-key' });
      return { ok: true, result, revision };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

// ── 清晰度 / 数字生命卡 / 遗忘 ─────────────────────────────────────────────

export const DEFAULT_SHORT_SESSION_CAP_CHARS = 200000;
export const DEFAULT_LONG_CHARACTER_CAP_CHARS = 200000;
export const SHORT_CLARITY_PERIOD_DAYS = 1;
export const LONG_CLARITY_PERIOD_DAYS = 7;
const SHORT_ROUND_GAP_MINUTES = 30;
const ARCHIVE_MAX_LOOPS = 500;

function memoryIdOk(id) {
  const value = String(id ?? '');
  return /^[A-Za-z0-9._-]{1,100}$/.test(value)
    && !['__proto__', 'constructor', 'prototype'].includes(value);
}

function clarityPeriod(layer) {
  return layer === 'long' ? LONG_CLARITY_PERIOD_DAYS : SHORT_CLARITY_PERIOD_DAYS;
}

function normalizeClarityMap(raw, { now = Date.now() } = {}) {
  const out = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, entry] of Object.entries(raw)) {
    if (!memoryIdOk(id)) continue;
    out[id] = normalizeClarityEntry(entry, { now });
  }
  return out;
}

export function readClarityStore(characterDir, { now = Date.now() } = {}) {
  const p = memoryV2Paths(characterDir);
  const raw = readJson(p.clarity, null);
  return {
    version: 1,
    updatedAt: String(raw?.updatedAt ?? '').slice(0, 40),
    short: normalizeClarityMap(raw?.short, { now }),
    long: normalizeClarityMap(raw?.long, { now }),
    // P36 保底：角色醒过的本地自然日；只用于“没醒不扣清晰度”。
    wakeDays: normalizeWakeDays(raw?.wakeDays, { now }),
  };
}

function writeClarityStore(characterDir, store, now = Date.now()) {
  const p = memoryV2Paths(characterDir);
  const next = {
    version: 1,
    updatedAt: new Date(Number(now) || Date.now()).toISOString(),
    short: { ...(store.short || {}) },
    long: { ...(store.long || {}) },
    wakeDays: normalizeWakeDays(store.wakeDays, { now }),
  };
  atomicWrite(p.clarity, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** 锁内调用：把“今天醒了”记进 clarity store；同一天只写一次。 */
function addWakeDayLocked(store, now = Date.now()) {
  const day = localDayKey(now);
  const days = normalizeWakeDays(store.wakeDays, { now });
  if (days.includes(day)) return false;
  store.wakeDays = normalizeWakeDays([...days, day], { now });
  return true;
}

/** 锁内调用：记录今天醒过；只在跨天第一次写盘。 */
function noteAwakeLocked(characterDir, store, now = Date.now()) {
  if (!addWakeDayLocked(store, now)) return false;
  writeClarityStore(characterDir, store, now);
  return true;
}

/** 只有“现在”写记忆才算今天醒过；迁移/回填历史记录不写 wakeDays。 */
function noteCurrentWakeLocked(characterDir, store, now = Date.now()) {
  if (localDayKey(now) !== localDayKey(Date.now())) return false;
  return noteAwakeLocked(characterDir, store, now);
}

/** 角色醒了一次（主循环提示词投递/对话写入/读记忆都算）；跨进程锁内写 wakeDays。 */
export function markCharacterAwake(characterDir, { now = Date.now() } = {}) {
  const day = localDayKey(now);
  try {
    // 快路径：今天已经记过就不抢锁（高频唤醒只在跨天第一次写盘）。
    if (readClarityStore(characterDir, { now }).wakeDays.includes(day)) {
      return { ok: true, added: false, day };
    }
  } catch {}
  try {
    ensureMemoryV2Dirs(characterDir);
    return withCharacterWriteLock(characterDir, () => {
      const store = readClarityStore(characterDir, { now });
      const added = noteAwakeLocked(characterDir, store, now);
      return { ok: true, added, day };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 读某条记忆的有效清晰度（不写盘；没有记录按 since 起 10 倒推）。 */
export function getMemoryClarity(characterDir, { layer = 'short', id = '', since = Date.now(), now = Date.now() } = {}) {
  if (!['short', 'long'].includes(layer) || !memoryIdOk(id)) return CLARITY_MAX;
  const store = readClarityStore(characterDir, { now });
  const raw = store[layer][id];
  return clarityValueFor(raw, {
    since, now, periodDays: clarityPeriod(layer),
    wakeDays: store.wakeDays, useWakeDays: true,
  });
}

/** 主动读 +1；同组/条每天只加一次；读也算“醒过一次”。 */
export function markMemoryRead(characterDir, { layer = 'short', id = '', since = Date.now(), now = Date.now() } = {}) {
  if (!['short', 'long'].includes(layer)) return { ok: false, code: 'MEMORY_LAYER', error: 'layer 必须是 short/long' };
  if (!memoryIdOk(id)) return { ok: false, code: 'MEMORY_ID', error: '缺少记忆 id' };
  try {
    return withCharacterWriteLock(characterDir, () => {
      const store = readClarityStore(characterDir, { now });
      addWakeDayLocked(store, now);
      const base = normalizeClarityEntry(store[layer][id], { now, since });
      const next = applyReadBonus(base, {
        now, periodDays: clarityPeriod(layer),
        wakeDays: store.wakeDays, useWakeDays: true,
      });
      store[layer][id] = next;
      writeClarityStore(characterDir, store, now);
      return { ok: true, layer, id, value: next.value, entry: next };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 主人手动调清晰度（UI/修复用），并把衰减基准重置到当下。 */
export function setMemoryClarity(characterDir, { layer = 'short', id = '', value = CLARITY_MAX, now = Date.now() } = {}) {
  if (!['short', 'long'].includes(layer)) return { ok: false, code: 'MEMORY_LAYER', error: 'layer 必须是 short/long' };
  if (!memoryIdOk(id)) return { ok: false, code: 'MEMORY_ID', error: '缺少记忆 id' };
  try {
    return withCharacterWriteLock(characterDir, () => {
      const store = readClarityStore(characterDir, { now });
      const prev = normalizeClarityEntry(store[layer][id], { now });
      store[layer][id] = { ...prev, value: clampClarity(value), decayedAt: new Date(Number(now) || Date.now()).toISOString() };
      writeClarityStore(characterDir, store, now);
      return { ok: true, layer, id, value: store[layer][id].value, entry: store[layer][id] };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

function removeShortRecordsLocked(characterDir, ids, { now = Date.now() } = {}) {
  const p = memoryV2Paths(characterDir);
  const wanted = new Set([...ids].map(String).filter(Boolean));
  if (!wanted.size) return 0;
  const backupDir = path.join(String(characterDir), '_work', 'memory-archive-backup');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date(Number(now) || Date.now()).toISOString().replace(/[:.]/g, '-');
  let removed = 0;
  for (const file of [p.short, `${p.short}.1`]) {
    if (!fs.existsSync(file)) continue;
    const raw = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
    const kept = [];
    let localRemoved = 0;
    for (const line of raw) {
      try {
        if (wanted.has(String(JSON.parse(line)?.id ?? ''))) { localRemoved += 1; continue; }
      } catch {}
      kept.push(line);
    }
    if (!localRemoved) continue;
    const backup = path.join(backupDir, `short-${stamp}-${path.basename(file)}.jsonl`);
    fs.writeFileSync(backup, `${raw.join('\n')}\n`, 'utf8');
    atomicWrite(file, kept.length ? `${kept.join('\n')}\n` : '');
    removed += localRemoved;
  }
  return removed;
}

function removeShortTitleLocked(characterDir, roundId, { now = Date.now() } = {}) {
  const id = String(roundId ?? '').trim();
  if (!id) return false;
  const current = readShortTermTitles(characterDir);
  if (!Object.prototype.hasOwnProperty.call(current.entries ?? {}, id)) return false;
  const entries = { ...current.entries };
  delete entries[id];
  const next = {
    version: MEMORY_V2_VERSION,
    updatedAt: new Date(Number(now) || Date.now()).toISOString(),
    entries,
  };
  atomicWrite(memoryV2Paths(characterDir).shortTitles, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

function archiveShortLocked(characterDir, round, { clarity = 0, reason = 'clarity-0', now = Date.now() } = {}) {
  if (!round?.id) return null;
  const title = readShortTermTitles(characterDir).entries?.[round.id]?.title || '';
  const payload = putDigitalLifeEntry(characterDir, {
    layer: 'short', id: round.id, title, at: round.startedAt,
    reason, now, data: { round, title, clarity },
  });
  removeShortRecordsLocked(characterDir, new Set((round.messages || []).map((item) => item.id)), { now });
  return payload;
}

function archiveLongLocked(characterDir, entry, { clarity = 0, reason = 'clarity-0', now = Date.now() } = {}) {
  if (!entry?.id) return null;
  putDigitalLifeEntry(characterDir, {
    layer: 'long', id: entry.id, title: entry.title, at: entry.at,
    reason, now, data: entry,
  });
  archiveLongTerm(characterDir, entry.id);
  return entry;
}

function archiveCriticalLocked(characterDir, entry, { reason = 'owner', now = Date.now() } = {}) {
  if (!entry?.id) return { ok: false, error: '关键记忆不存在' };
  putDigitalLifeEntry(characterDir, {
    layer: 'critical', id: entry.id, title: entry.title, at: entry.createdAt,
    reason, now, data: entry,
  });
  const result = archiveCriticalEntry(characterDir, entry.id, now);
  if (result?.ok === false) {
    // 归档失败时不要把数字生命卡留成“已经归档”的假象。
    removeDigitalLifeEntry(characterDir, entry.id, { now });
    return result;
  }
  return { ok: true, archived: entry.id };
}

/** 默认/旧的删除入口也要进数字生命卡（短时没有旧入口，长/关键有）。 */
function restoreArchiveLocked(characterDir, archiveId, { now = Date.now() } = {}) {
  const payload = readDigitalLifeEntry(characterDir, archiveId);
  if (!payload) return { ok: false, code: 'ARCHIVE_NOT_FOUND', error: '数字生命卡里没有这条记忆' };
  const layer = payload.layer;
  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
  if (layer === 'short') {
    const messages = Array.isArray(data.round?.messages) ? data.round.messages : [];
    if (!messages.length) return { ok: false, code: 'ARCHIVE_EMPTY', error: '归档里没有短时正文' };
    for (const message of messages) {
      appendShortTerm(characterDir, message, { now });
    }
  } else if (layer === 'long') {
    unarchiveLongTerm(characterDir, payload.id);
  } else if (layer === 'critical') {
    const saved = appendCritical(characterDir, {
      ...data,
      id: payload.id,
      category: data.category || 'highlights',
      source: 'owner',
    }, { now });
    if (!saved) return { ok: false, code: 'ARCHIVE_EMPTY', error: '归档里没有关键正文' };
  } else {
    return { ok: false, code: 'ARCHIVE_LAYER', error: '未知归档层' };
  }
  removeDigitalLifeEntry(characterDir, payload.id, { now });
  let clarity = null;
  if (layer === 'short' || layer === 'long') {
    const store = readClarityStore(characterDir, { now });
    const prev = normalizeClarityEntry(store[layer][payload.id], { now });
    store[layer][payload.id] = { ...prev, value: 8, decayedAt: new Date(Number(now) || Date.now()).toISOString() };
    writeClarityStore(characterDir, store, now);
    clarity = 8;
  }
  return { ok: true, entry: payload, layer, clarity, restored: true };
}

/** 恢复归档：短时回写消息、长时移出 archived、关键回分类目录；短/长恢复到 8 分。 */
export function restoreMemory(characterDir, archiveId, { now = Date.now() } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => restoreArchiveLocked(characterDir, archiveId, { now }));
  } catch (error) {
    return lockFailure(error);
  }
}

/** 工作/主循环读归档并恢复；和 restoreMemory 同一实现，单独命名给工具用。 */
export function recallArchive(characterDir, archiveId, { now = Date.now(), source = 'work' } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      const result = restoreArchiveLocked(characterDir, archiveId, { now });
      if (result?.ok) {
        try { bumpRevision(characterDir, source, { kind: 'recall-archive' }); } catch {}
      }
      return result;
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/**
 * P58-R8：控制台「数字生命卡 → 恢复」用。和 recallArchive 同一套恢复逻辑（不复制），
 * 只是多两件事：① 恢复前把归档件复制一份到 `_work/archive-restore-backup/`（不丢）；
 * ② 重放幂等 —— 归档件已经不在了但原层读得到，就算「已恢复」而不是报错。
 * @param {string} characterDir
 * @param {string} archiveId
 * @param {{now?:number, layer?:'short'|'long'|'critical'}} [options]
 */
export function restoreArchiveSafe(characterDir, archiveId, { now = Date.now(), layer = '' } = {}) {
  const safe = String(archiveId ?? '').trim();
  if (!safe) return { ok: false, code: 'ARCHIVE_ID', error: '缺少归档 id', hint: '刷新数字生命卡后重试' };
  const payload = readDigitalLifeEntry(characterDir, safe);
  if (!payload) {
    // 已经恢复过：归档件在成功恢复后被移走，原层（未归档）读得到就是同一件事。
    // 注意 readLongTermById 连归档条目也能读到，所以这里必须用 readLongTerm（排除 archived）。
    const stillThere = layer === 'long'
      // 内部维护/恢复不是模型读取：读全部 scope（主循环 on-demand 读者），不受提示词注入范围收紧影响。
      ? readLongTerm(characterDir, { limit: 5000, mode: 'on-demand', reader: 'main' }).some((item) => item.id === safe)
      : layer === 'critical'
        ? Boolean(readCritical(characterDir, safe))
        : false;
    if (stillThere) return { ok: true, alreadyRestored: true, id: safe, layer, backupFile: '' };
    return { ok: false, code: 'ARCHIVE_NOT_FOUND', error: '数字生命卡里没有这条记忆', hint: '刷新数字生命卡后重试' };
  }
  let backupFile = '';
  try {
    const dir = path.join(characterDir, '_work', 'archive-restore-backup');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(Number(now) || Date.now()).toISOString().replace(/[:.]/g, '-');
    const name = String(payload.id ?? 'archive').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80);
    const file = path.join(dir, `${stamp}-${name}.json`);
    fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    backupFile = path.relative(characterDir, file).replace(/\\/g, '/');
  } catch (error) {
    return { ok: false, code: 'ARCHIVE_BACKUP', error: `恢复前备份归档件失败：${String(error?.message ?? error).slice(0, 120)}`, hint: '检查角色目录是否可写；没备份就不动归档' };
  }
  const result = recallArchive(characterDir, safe, { now, source: 'owner' });
  if (!result?.ok) return result;
  return { ...result, backupFile };
}

/** 短时容量：超过 cap 就从最模糊/最旧的组开始 −1；到 0 归档。 */
function enforceShortCapacityLocked(characterDir, key, capChars, now = Date.now()) {
  const cap = Math.max(1000, Number(capChars) || DEFAULT_SHORT_SESSION_CAP_CHARS);
  let records = readShortTerm(characterDir, { key, hours: 24 * 365, maxEvents: 5000, now });
  let rounds = groupShortTermRounds(records, { gapMinutes: SHORT_ROUND_GAP_MINUTES, limit: 0 });
  let total = rounds.reduce((sum, round) => sum + Number(round.charCount || 0), 0);
  if (total <= cap) return { ok: true, total, cap, changed: false };
  const store = readClarityStore(characterDir, { now });
  let changed = false;
  let archived = 0;
  let guard = 0;
  while (total > cap && rounds.length && guard < ARCHIVE_MAX_LOOPS) {
    guard += 1;
    let victim = null;
    for (const round of rounds) {
      const raw = store.short[round.id] || { value: CLARITY_MAX, decayedAt: round.endedAt, lastReadDay: '' };
      const value = clarityValueFor(raw, { since: round.endedAt, now, periodDays: SHORT_CLARITY_PERIOD_DAYS });
      if (!victim || value < victim.value || (value === victim.value && String(round.startedAt) < String(victim.round.startedAt))) {
        victim = { round, value, raw };
      }
    }
    if (!victim) break;
    const decayed = decayEntry(victim.raw, { now, periodDays: SHORT_CLARITY_PERIOD_DAYS });
    const nextValue = clampClarity(decayed.value - 1);
    store.short[victim.round.id] = { ...decayed, value: nextValue };
    changed = true;
    if (nextValue <= 0) {
      archiveShortLocked(characterDir, victim.round, { clarity: 0, reason: 'capacity', now });
      delete store.short[victim.round.id];
      archived += 1;
      records = readShortTerm(characterDir, { key, hours: 24 * 365, maxEvents: 5000, now });
      rounds = groupShortTermRounds(records, { gapMinutes: SHORT_ROUND_GAP_MINUTES, limit: 0 });
      total = rounds.reduce((sum, round) => sum + Number(round.charCount || 0), 0);
    }
  }
  if (changed) writeClarityStore(characterDir, store, now);
  return { ok: true, total, cap, changed, archived };
}

/** 长时容量：超过 cap 就从最模糊/最旧的条目开始 −1；到 0 归档。 */
function enforceLongCapacityLocked(characterDir, capChars, now = Date.now()) {
  const cap = Math.max(1000, Number(capChars) || DEFAULT_LONG_CHARACTER_CAP_CHARS);
  let list = readLongTerm(characterDir, { limit: 1000, now, mode: 'on-demand', reader: 'main' });
  let total = list.reduce((sum, entry) => sum + String(entry.review || '').length + String(entry.thought || '').length, 0);
  if (total <= cap) return { ok: true, total, cap, changed: false };
  const store = readClarityStore(characterDir, { now });
  let changed = false;
  let archived = 0;
  let guard = 0;
  while (total > cap && list.length && guard < ARCHIVE_MAX_LOOPS) {
    guard += 1;
    let victim = null;
    for (const entry of list) {
      const raw = store.long[entry.id] || { value: CLARITY_MAX, decayedAt: entry.at, lastReadDay: '' };
      const value = clarityValueFor(raw, { since: entry.at, now, periodDays: LONG_CLARITY_PERIOD_DAYS });
      if (!victim || value < victim.value || (value === victim.value && String(entry.at) < String(victim.entry.at))) {
        victim = { entry, value, raw };
      }
    }
    if (!victim) break;
    const decayed = decayEntry(victim.raw, { now, periodDays: LONG_CLARITY_PERIOD_DAYS });
    const nextValue = clampClarity(decayed.value - 1);
    store.long[victim.entry.id] = { ...decayed, value: nextValue };
    changed = true;
    if (nextValue <= 0) {
      archiveLongLocked(characterDir, victim.entry, { clarity: 0, reason: 'capacity', now });
      delete store.long[victim.entry.id];
      archived += 1;
       list = readLongTerm(characterDir, { limit: 1000, now, mode: 'on-demand', reader: 'main' });
      total = list.reduce((sum, entry) => sum + String(entry.review || '').length + String(entry.thought || '').length, 0);
    }
  }
  if (changed) writeClarityStore(characterDir, store, now);
  return { ok: true, total, cap, changed, archived };
}

/**
 * 主人删掉一轮短时记忆（宿主控制台）：整段在角色写锁内完成。
 *
 * R-7 事故：宿主旧实现是锁外 `readFileSync → filter → renameSync`。在这条窗口里
 * 桥接并发的 append（QQ 入站高频）写进来的新行不在 raw 快照里，rename 之后
 * 直接被覆盖丢失；同时和 2MB 轮转 rename 互踩。现在：
 *   · 锁内重读、按消息 id 精确删（`.1` 轮转文件一起处理）；
 *   · 只删调用方给的那批 id —— 期间新 append 的行不在名单里，必然保留；
 *   · 顺带清掉该轮的清晰度条目与标题缓存（留着会指向已删除的轮次）；
 *   · 写前把原文件备份到 `<角色>/_work/memory-archive-backup/`（与归档同一目录）。
 * @param {string} characterDir
 * @param {{ids?:string[], roundId?:string, now?:number}} payload
 */
export function deleteShortRound(characterDir, { ids = [], roundId = '', now = Date.now() } = {}) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean))];
  const rid = String(roundId ?? '').trim();
  if (!wanted.length && !rid) {
    return { ok: false, code: 'MEMORY_ROUND_MESSAGES', error: '这一轮没有可删除的消息' };
  }
  try {
    return withCharacterWriteLock(characterDir, () => {
      const removed = wanted.length ? removeShortRecordsLocked(characterDir, wanted, { now }) : 0;
      const store = readClarityStore(characterDir, { now });
      const hadClarity = Boolean(rid) && Object.prototype.hasOwnProperty.call(store.short, rid);
      if (hadClarity) {
        delete store.short[rid];
        writeClarityStore(characterDir, store, now);
      }
      const titleCleaned = rid ? removeShortTitleLocked(characterDir, rid, { now }) : false;
      const revision = bumpRevision(characterDir, 'owner', { kind: 'short', scope: rid || 'delete-round' });
      return { ok: true, removed, titleCleaned, clarityCleaned: hadClarity, revision };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 懒衰减 + 0 分归档；桥接启动/定时/写入时调用。 */
export function sweepForget(characterDir, { now = Date.now() } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      const store = readClarityStore(characterDir, { now });
      let archivedShort = 0;
      let archivedLong = 0;
      const records = readShortTerm(characterDir, { hours: 24 * 365, maxEvents: 5000, now });
      const rounds = groupShortTermRounds(records, { gapMinutes: SHORT_ROUND_GAP_MINUTES, limit: 0 });
      for (const round of rounds) {
        const raw = store.short[round.id] || { value: CLARITY_MAX, decayedAt: round.endedAt, lastReadDay: '' };
        const decayed = decayEntry(raw, { now, periodDays: SHORT_CLARITY_PERIOD_DAYS });
        if (decayed.value <= 0) {
          archiveShortLocked(characterDir, round, { clarity: 0, reason: 'clarity-0', now });
          delete store.short[round.id];
          archivedShort += 1;
        } else {
          store.short[round.id] = decayed;
        }
      }
      const longList = readLongTerm(characterDir, { limit: 1000, now, mode: 'on-demand', reader: 'main' });
      for (const entry of longList) {
        const raw = store.long[entry.id] || { value: CLARITY_MAX, decayedAt: entry.at, lastReadDay: '' };
        const decayed = decayEntry(raw, { now, periodDays: LONG_CLARITY_PERIOD_DAYS });
        if (decayed.value <= 0) {
          archiveLongLocked(characterDir, entry, { clarity: 0, reason: 'clarity-0', now });
          delete store.long[entry.id];
          archivedLong += 1;
        } else {
          store.long[entry.id] = decayed;
        }
      }
      writeClarityStore(characterDir, store, now);
      return { ok: true, archivedShort, archivedLong, short: rounds.length, long: longList.length };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 短/长主人遗忘：直接 3 分；关键走申请。 */
export function forgetMemory(characterDir, { layer = 'short', id = '', now = Date.now() } = {}) {
  if (!['short', 'long'].includes(layer)) return { ok: false, code: 'MEMORY_LAYER', error: 'layer 必须是 short/long' };
  if (!memoryIdOk(id)) return { ok: false, code: 'MEMORY_ID', error: '缺少记忆 id' };
  try {
    return withCharacterWriteLock(characterDir, () => {
      const store = readClarityStore(characterDir, { now });
      const prev = normalizeClarityEntry(store[layer][id], { now });
      store[layer][id] = { ...prev, value: 3, decayedAt: new Date(Number(now) || Date.now()).toISOString() };
      writeClarityStore(characterDir, store, now);
      return { ok: true, layer, id, value: 3 };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 主人对关键记忆发起遗忘申请（提醒主循环）。 */
export function requestCriticalForget(characterDir, { memoryId, title = '', now = Date.now() } = {}) {
  if (!memoryIdOk(memoryId)) return { ok: false, code: 'MEMORY_ID', error: '缺少关键记忆 id' };
  try {
    return withCharacterWriteLock(characterDir, () => {
      const entry = readCritical(characterDir, memoryId);
      if (!entry) return { ok: false, code: 'MEMORY_NOT_FOUND', error: '关键记忆不存在' };
      const result = createForgetRequest(characterDir, { memoryId, title: title || entry.title, requestedBy: 'owner', now });
      if (!result.ok) return result;
      return { ok: true, request: result.request, duplicate: result.duplicate === true, entry };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

export function listMemoryForgetRequests(characterDir, { status = '' } = {}) {
  return listForgetRequests(characterDir, { status });
}

/** 主循环开关：同意 → 数字生命卡；不同意 → 恢复原状（本来就没动）。 */
export function reviewForget(characterDir, { requestId, approve = false, by = 'main', now = Date.now() } = {}) {
  try {
    return withCharacterWriteLock(characterDir, () => {
      const store = listForgetRequests(characterDir);
      const request = store.items.find((item) => item.id === String(requestId ?? ''));
      if (!request) return { ok: false, code: 'FORGET_NOT_FOUND', error: '遗忘申请不存在' };
      if (request.status !== 'pending') return { ok: false, code: 'FORGET_DONE', error: `申请已经是 ${request.status}` };
      if (!approve) {
        const updated = updateForgetRequest(characterDir, request.id, { status: 'rejected', decidedBy: by, note: '主循环不同意' }, { now });
        return { ok: true, approved: false, request: updated.request };
      }
      const entry = readCritical(characterDir, request.memoryId);
      if (!entry) {
        const updated = updateForgetRequest(characterDir, request.id, { status: 'rejected', decidedBy: by, note: '记忆已不存在' }, { now });
        return { ok: false, code: 'MEMORY_NOT_FOUND', error: '关键记忆不存在', request: updated.request };
      }
      const archived = archiveCriticalLocked(characterDir, entry, { reason: 'forget-approved', now });
      if (archived?.ok === false) return archived;
      const updated = updateForgetRequest(characterDir, request.id, { status: 'approved', decidedBy: by, note: '主循环同意' }, { now });
      try { bumpRevision(characterDir, by, { kind: 'forget-key' }); } catch {}
      return { ok: true, approved: true, request: updated.request, archived: archived.archived };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 主人可强制归档：不用等主循环。 */
export function forceForgetCritical(characterDir, { memoryId, now = Date.now(), by = 'owner' } = {}) {
  if (!memoryIdOk(memoryId)) return { ok: false, code: 'MEMORY_ID', error: '缺少关键记忆 id' };
  try {
    return withCharacterWriteLock(characterDir, () => {
      const entry = readCritical(characterDir, memoryId);
      if (!entry) return { ok: false, code: 'MEMORY_NOT_FOUND', error: '关键记忆不存在' };
      const created = createForgetRequest(characterDir, { memoryId, title: entry.title, requestedBy: by, now });
      if (!created.ok) return created;
      const archived = archiveCriticalLocked(characterDir, entry, { reason: 'forget-forced', now });
      if (archived?.ok === false) return archived;
      const updated = updateForgetRequest(characterDir, created.request.id, { status: 'forced', decidedBy: by, note: '主人强制归档' }, { now });
      try { bumpRevision(characterDir, by, { kind: 'force-forget-key' }); } catch {}
      return { ok: true, forced: true, request: updated.request, archived: archived.archived };
    });
  } catch (error) {
    return lockFailure(error);
  }
}

/** 数字生命卡查询/统计（宿主 UI 和工具共用）。 */
export function listMemoryArchive(characterDir, options = {}) {
  return listDigitalLife(characterDir, options);
}

export function memoryArchiveStats(characterDir) {
  return digitalLifeStats(characterDir);
}

export function rebuildMemoryArchive(characterDir, options = {}) {
  return rebuildDigitalLifeIndex(characterDir, options);
}

/**
 * 异步版每角色锁：给迁移这类 async 写路径用；和同步锁共用 `<charDir>/.write.lock`。
 * 锁内只做文件/迁移；不要在这里发网络/模型请求。
 */
export async function withCharacterWriteLockAsync(characterDir, fn, options = {}) {
  if (!characterDir) throw new Error('withCharacterWriteLockAsync: 缺少角色目录');
  fs.mkdirSync(String(characterDir), { recursive: true });
  ensureMemoryV2Dirs(characterDir);
  const lock = memoryWritePaths(characterDir).lock + '.lock';
  const token = crypto.randomBytes(8).toString('hex');
  const timeoutMs = Math.max(0, Number(options.timeoutMs ?? LOCK_TIMEOUT_MS));
  const staleMs = Math.max(1000, Number(options.staleMs ?? LOCK_STALE_MS));
  const started = Date.now();
  let fd = null;
  try {
    for (;;) {
      try {
        fd = fs.openSync(lock, 'wx', 0o600);
        break;
      } catch (error) {
        const code = String(error?.code ?? '');
        const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOENT';
        if (code !== 'EEXIST' && !transient) throw error;
        if (Date.now() - started >= timeoutMs) {
          const timeout = new Error(`等待记忆锁超时（${timeoutMs}ms）`);
          timeout.code = 'CONFIG_LOCK_TIMEOUT';
          throw timeout;
        }
        let age = -1;
        try { age = Date.now() - fs.statSync(lock).mtimeMs; } catch {}
        if (age > staleMs) { try { fs.rmSync(lock, { force: true }); } catch {} }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token })); } catch {}
    return await fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
      try {
        const owner = JSON.parse(fs.readFileSync(lock, 'utf8'));
        if (owner?.pid === process.pid && owner?.token === token) fs.rmSync(lock, { force: true });
      } catch {}
    }
  }
}

/** 迁移旧记忆：一次性，但也要在角色锁内跑，避免和正常写入交错。 */
export async function migrateMemory(characterDir, options = {}) {
  let dir = characterDir;
  let opts = options;
  // 兼容旧的“传一个对象”调用；否则 path.join(object) 会生成 [object Object] 目录。
  if (characterDir && typeof characterDir === 'object') {
    dir = characterDir.characterDir;
    opts = { ...characterDir, ...options };
    delete opts.characterDir;
  }
  if (!dir) return { ok: false, code: 'MEMORY_NO_CHARACTER', error: '缺少角色目录' };
  try {
    return await withCharacterWriteLockAsync(dir, () => migrateLegacyMemory({ characterDir: dir, ...opts }));
  } catch (error) {
    return lockFailure(error);
  }
}

/** 给测试/诊断用：读取最近幂等记录（不含正文）。 */
export function readWriteJournal(characterDir) {
  return readJournal(characterDir);
}

/** 仅用于测试/迁移：生成一个稳定的内容哈希键。 */
export function memoryIdempotencyKey(parts = []) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}
