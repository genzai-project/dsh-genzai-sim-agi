/**
 * @file src/owner-presence.js
 * @role 主人私聊在场状态：只记时间/会话/角色，不记消息正文；30 分钟 TTL。
 * @exports OWNER_PRESENCE_TTL_MS, ownerPresencePath, touchOwnerPresence, readOwnerPresence,
 *          isOwnerPresenceActive, clearExpiredOwnerPresence
 * @depends node:fs, node:path, ./config-lock.js
 * @note 只由 QQ 私聊（主人）和 B站 私信（owner.mid）触发；群聊/普通私聊不写。
 *       文件在 data/state/owner-presence.json；损坏当空；换角色后旧条目按 characterId 忽略。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from './config-lock.js';

export const OWNER_PRESENCE_TTL_MS = 30 * 60 * 1000;
const MAX_ENTRIES = 40;

export function ownerPresencePath(stateDir) {
  return path.join(String(stateDir || ''), 'owner-presence.json');
}

function nowIso() { return new Date().toISOString(); }

function normalizeEntry(raw, now) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const platform = String(raw.platform ?? '').trim();
  const key = String(raw.key ?? '').trim();
  const expiresAt = Number(raw.expiresAt) || 0;
  if (!platform || !key || expiresAt <= now) return null;
  return {
    platform,
    key,
    ownerId: String(raw.ownerId ?? '').slice(0, 80),
    characterId: String(raw.characterId ?? '').slice(0, 80),
    at: Number(raw.at) || 0,
    expiresAt,
  };
}

function readStore(stateDir, now = Date.now()) {
  const file = ownerPresencePath(stateDir);
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
  const out = { version: 1, updatedAt: '', entries: {} };
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const [id, value] of Object.entries(src.entries ?? {})) {
    const entry = normalizeEntry(value, now);
    if (entry) out.entries[id] = entry;
  }
  out.updatedAt = String(src.updatedAt ?? '').slice(0, 40);
  return out;
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function entryId(platform, key) { return `${platform}|${key}`; }

/**
 * 记一次主人私聊活跃。只写状态，不写正文。
 * @returns {{ok:boolean, entry?:object, code?:string, error?:string}}
 */
export function touchOwnerPresence(stateDir, {
  platform, key, ownerId = '', characterId = '', ttlMs = OWNER_PRESENCE_TTL_MS, now = Date.now(),
} = {}) {
  const dir = String(stateDir || '').trim();
  const p = String(platform || '').trim();
  const k = String(key || '').trim();
  if (!dir || !p || !k) return { ok: false, code: 'OWNER_PRESENCE_ARGS', error: '需要 stateDir/platform/key' };
  const file = ownerPresencePath(dir);
  const ttl = Math.max(60_000, Number(ttlMs) || OWNER_PRESENCE_TTL_MS);
  try {
    return withConfigLock(file, () => {
      const store = readStore(dir, now);
      const entry = {
        platform: p, key: k,
        ownerId: String(ownerId ?? '').slice(0, 80),
        characterId: String(characterId ?? '').slice(0, 80),
        at: now, expiresAt: now + ttl,
      };
      store.entries[entryId(p, k)] = entry;
      const ids = Object.keys(store.entries);
      if (ids.length > MAX_ENTRIES) {
        ids.sort((a, b) => (store.entries[a].at || 0) - (store.entries[b].at || 0));
        for (const id of ids.slice(0, ids.length - MAX_ENTRIES)) delete store.entries[id];
      }
      store.updatedAt = nowIso();
      atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
      return { ok: true, entry };
    });
  } catch (error) {
    return { ok: false, code: 'OWNER_PRESENCE_WRITE', error: String(error?.message ?? error) };
  }
}

/**
 * 读当前活跃条目；过期/换角色返回 null。
 * @returns {{platform,key,ownerId,characterId,at,expiresAt}|null}
 */
export function readOwnerPresence(stateDir, { platform, key, characterId = '', now = Date.now() } = {}) {
  const dir = String(stateDir || '').trim();
  const p = String(platform || '').trim();
  const k = String(key || '').trim();
  if (!dir || !p || !k) return null;
  const store = readStore(dir, now);
  const entry = store.entries[entryId(p, k)] ?? null;
  if (!entry) return null;
  if (characterId && entry.characterId && String(entry.characterId) !== String(characterId)) return null;
  return entry;
}

export function isOwnerPresenceActive(stateDir, opts = {}) {
  return Boolean(readOwnerPresence(stateDir, opts));
}

/** 清掉过期/换角色的条目；没有变化不写盘。 */
export function clearExpiredOwnerPresence(stateDir, { characterId = '', now = Date.now() } = {}) {
  const dir = String(stateDir || '').trim();
  if (!dir) return { ok: false, removed: 0 };
  const file = ownerPresencePath(dir);
  try {
    return withConfigLock(file, () => {
      let raw = null;
      try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = null; }
      const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const before = Object.keys(src.entries ?? {}).length;
      const next = { version: 1, updatedAt: String(src.updatedAt ?? '').slice(0, 40), entries: {} };
      for (const [id, value] of Object.entries(src.entries ?? {})) {
        const entry = normalizeEntry(value, now);
        if (!entry) continue;
        if (characterId && entry.characterId && String(entry.characterId) !== String(characterId)) continue;
        next.entries[id] = entry;
      }
      const removed = before - Object.keys(next.entries).length;
      if (removed > 0) {
        next.updatedAt = nowIso();
        atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
      }
      return { ok: true, removed };
    });
  } catch (error) {
    return { ok: false, removed: 0, code: 'OWNER_PRESENCE_CLEAR', error: String(error?.message ?? error) };
  }
}
