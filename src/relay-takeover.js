/**
 * @file src/relay-takeover.js
 * @role 主人 QQ 私聊「接管状态」：active（主循环在接管）/ exited（这段让 QQ 自己来）。
 * @exports relayTakeoverPath, readRelayTakeover, ensureRelayTakeover, setRelayTakeover,
 *          resetRelayTakeover
 * @depends node:fs, node:path, ./config-lock.js
 * @note 文件 data/state/relay-takeover.json；无时间 TTL（主循环自己决定退出）；
 *       bridge 启动时重置；换角色按 characterId 忽略。只记会话/角色/原因，不记消息正文。
 * @ai 不要把它和 owner-presence 混用：presence 是“主人还在私聊”的 30 分钟兜底，
 *     只给 B站/诊断；QQ 接管只看这个文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from './config-lock.js';

const MAX_ENTRIES = 40;
const MAX_REASON = 80;

export function relayTakeoverPath(stateDir) {
  return path.join(String(stateDir || ''), 'relay-takeover.json');
}

function nowIso() { return new Date().toISOString(); }

function text(value, max) {
  return String(value ?? '').trim().slice(0, max);
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const platform = text(raw.platform, 20);
  const key = text(raw.key, 120);
  if (!platform || !key) return null;
  return {
    platform,
    key,
    ownerId: text(raw.ownerId, 80),
    characterId: text(raw.characterId, 80),
    active: raw.active !== false,
    reason: text(raw.reason, MAX_REASON),
    by: text(raw.by, 40),
    at: Number(raw.at) || 0,
    lastOwnerAt: Number(raw.lastOwnerAt) || 0,
  };
}

function entryId(platform, key) {
  return `${platform}|${key}`;
}

function readStore(stateDir) {
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(relayTakeoverPath(stateDir), 'utf8')); } catch { raw = null; }
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const entries = {};
  for (const [id, value] of Object.entries(src.entries ?? {})) {
    const entry = normalizeEntry(value);
    if (entry) entries[id] = entry;
  }
  return { version: 1, updatedAt: text(src.updatedAt, 40), entries };
}

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 读一条；换角色/损坏返回 null。 */
export function readRelayTakeover(stateDir, { platform = 'qq', key = '', characterId = '' } = {}) {
  const dir = String(stateDir || '').trim();
  const p = String(platform || '').trim();
  const k = String(key || '').trim();
  if (!dir || !p || !k) return null;
  const store = readStore(dir);
  const entry = store.entries[entryId(p, k)] ?? null;
  if (!entry) return null;
  if (characterId && entry.characterId && String(entry.characterId) !== String(characterId)) return null;
  return entry;
}

/**
 * 主人私聊来了：没有条目/换角色 → 自动进入；已退出 → 保持退出；active → 刷新 lastOwnerAt。
 * 注意：不能把 exited 重新激活——否则主循环说“这段你自己来”会被下一条消息覆盖。
 */
export function ensureRelayTakeover(stateDir, {
  platform = 'qq', key = '', ownerId = '', characterId = '', now = Date.now(),
} = {}) {
  const dir = String(stateDir || '').trim();
  const p = String(platform || '').trim();
  const k = String(key || '').trim();
  if (!dir || !p || !k) return { ok: false, code: 'RELAY_ARGS', error: '需要 stateDir/platform/key' };
  const file = relayTakeoverPath(dir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(dir);
      const id = entryId(p, k);
      const existing = store.entries[id] ?? null;
      if (existing && (!characterId || !existing.characterId || String(existing.characterId) === String(characterId))) {
        if (existing.active === false) {
          // 已退出：只记录“主人又来说话了”，不重新激活。
          const next = { ...existing, lastOwnerAt: now, updatedAt: nowIso() };
          store.entries[id] = next;
          store.updatedAt = next.updatedAt;
          atomicWrite(file, store);
          return { ok: true, entry: next, kept: true };
        }
        const next = { ...existing, lastOwnerAt: now, updatedAt: nowIso() };
        store.entries[id] = next;
        store.updatedAt = next.updatedAt;
        atomicWrite(file, store);
        return { ok: true, entry: next, kept: true };
      }
      const entry = {
        platform: p,
        key: k,
        ownerId: text(ownerId, 80),
        characterId: text(characterId, 80),
        active: true,
        reason: 'owner-private',
        by: 'bridge',
        at: now,
        lastOwnerAt: now,
      };
      store.entries[id] = entry;
      const ids = Object.keys(store.entries);
      if (ids.length > MAX_ENTRIES) {
        ids.sort((a, b) => (store.entries[a].lastOwnerAt || 0) - (store.entries[b].lastOwnerAt || 0));
        for (const old of ids.slice(0, ids.length - MAX_ENTRIES)) delete store.entries[old];
      }
      store.updatedAt = nowIso();
      atomicWrite(file, store);
      return { ok: true, entry, kept: false };
    });
  } catch (error) {
    return { ok: false, code: 'RELAY_WRITE', error: String(error?.message ?? error) };
  }
}

/** 主循环显式继续/退出；true=active，false=exited。 */
export function setRelayTakeover(stateDir, {
  platform = 'qq', key = '', active, reason = '', by = 'main', characterId = '', ownerId = '', now = Date.now(),
} = {}) {
  const dir = String(stateDir || '').trim();
  const p = String(platform || '').trim();
  const k = String(key || '').trim();
  if (!dir || !p || !k) return { ok: false, code: 'RELAY_ARGS', error: '需要 stateDir/platform/key' };
  if (typeof active !== 'boolean') return { ok: false, code: 'RELAY_ACTIVE', error: 'active 必须是 true/false' };
  const file = relayTakeoverPath(dir);
  try {
    return withConfigLock(file, () => {
      const store = readStore(dir);
      const id = entryId(p, k);
      const existing = store.entries[id] ?? null;
      const entry = {
        platform: p,
        key: k,
        ownerId: text(ownerId || existing?.ownerId, 80),
        characterId: text(characterId || existing?.characterId, 80),
        active,
        reason: text(reason || (active ? 'main-continue' : 'main-exit'), MAX_REASON),
        by: text(by, 40),
        at: now,
        lastOwnerAt: Number(existing?.lastOwnerAt) || 0,
      };
      store.entries[id] = entry;
      store.updatedAt = nowIso();
      atomicWrite(file, store);
      return { ok: true, entry };
    });
  } catch (error) {
    return { ok: false, code: 'RELAY_WRITE', error: String(error?.message ?? error) };
  }
}

/** bridge 启动时清空：一次运行内有效；重启后第一条主人私聊自动进入。 */
export function resetRelayTakeover(stateDir) {
  const dir = String(stateDir || '').trim();
  if (!dir) return { ok: false, cleared: false };
  const file = relayTakeoverPath(dir);
  try {
    return withConfigLock(file, () => {
      try { fs.rmSync(file, { force: true }); } catch {}
      return { ok: true, cleared: true };
    });
  } catch (error) {
    return { ok: false, cleared: false, code: 'RELAY_RESET', error: String(error?.message ?? error) };
  }
}
