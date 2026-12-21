/**
 * @file src/skill-request-seen.js
 * @role 技巧申请结果“已读”标记：避免每次醒来重复看到同一条通过/拒绝。
 * @exports skillRequestSeenPath, readSkillRequestSeen, isSkillRequestSeen,
 *          markSkillRequestSeen, pruneSkillRequestSeen
 * @depends node:fs, node:path
 * @note 存 `data/characters/<id>/skills/request-seen.json`：`{version,updatedAt,seen:{"key|commandId":at}}`。
 *       最多 500 条，超了按时间丢最旧；不存申请正文。
 * @ai 改这个文件前：① key 必须带 requesterKey，不能用角色级 key；② 原子写；③ 失败不阻塞唤醒。
 */
import fs from 'node:fs';
import path from 'node:path';

const MAX_SEEN = 500;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export function skillRequestSeenPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'skills', 'request-seen.json');
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function readSkillRequestSeen(characterDir) {
  const raw = readJson(skillRequestSeenPath(characterDir), null);
  const seen = {};
  if (raw && typeof raw === 'object' && raw.seen && typeof raw.seen === 'object') {
    for (const [key, value] of Object.entries(raw.seen)) {
      const at = String(value ?? '');
      if (key && at) seen[key] = at;
    }
  }
  return { version: 1, updatedAt: String(raw?.updatedAt ?? ''), seen };
}

export function seenKey(requesterKey, commandId) {
  return `${String(requesterKey ?? '').trim()}|${String(commandId ?? '').trim()}`;
}

export function isSkillRequestSeen(store, requesterKey, commandId) {
  const key = seenKey(requesterKey, commandId);
  return Boolean(store?.seen?.[key]);
}

export function pruneSkillRequestSeen(store, now = Date.now()) {
  const cutoff = Number(now) - KEEP_MS;
  const entries = Object.entries(store?.seen ?? {})
    .filter(([, at]) => {
      const time = Date.parse(String(at));
      return Number.isFinite(time) ? time >= cutoff : false;
    })
    .sort((a, b) => String(b[1]).localeCompare(String(a[1])))
    .slice(0, MAX_SEEN);
  return Object.fromEntries(entries);
}

export function markSkillRequestSeen(characterDir, requesterKey, commandIds, now = Date.now()) {
  const current = readSkillRequestSeen(characterDir);
  const stamp = new Date(Number(now) || Date.now()).toISOString();
  for (const commandId of Array.isArray(commandIds) ? commandIds : []) {
    const id = String(commandId ?? '').trim();
    if (!id) continue;
    current.seen[seenKey(requesterKey, id)] = stamp;
  }
  const seen = pruneSkillRequestSeen(current, now);
  const next = { version: 1, updatedAt: stamp, seen };
  const file = skillRequestSeenPath(characterDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
  return next;
}
