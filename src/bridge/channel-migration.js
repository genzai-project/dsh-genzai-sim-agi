/**
 * @file src/bridge/channel-migration.js
 * @role P59-R10：旧会话键（private:/group:）→ 多通道键（qq:<uin>:...）的一次性迁移
 * @exports migrateSessionsDoc, migrateSocialV2Doc, migrateOutboxDoc, migrateKeyedDoc,
 *          runChannelKeyMigration
 * @note 规则：只改键、不动值；先备份、再原子写；幂等（没有旧键就不写）；坏文件/读失败不动原文件。
 *       旧键在被迁移前仍可读（见 src/qq-key.js 的 canonicalSessionKey）。
 * @ai 改这里前：① 没有 primaryUin 时绝不迁移（单号但拿不到账号信息的旧环境保持旧键）；
 *     ② 新键已存在时保留新键的值（不覆盖更新的状态），旧键删除；
 *     ③ 任何失败都 return ok:false 且原文件保持不变。
 */
import fs from 'node:fs';
import path from 'node:path';
import { makeSessionKey, parseSessionKey } from '../qq-key.js';
import { normalizeUin } from '../qq-channels.js';

const BACKUP_KEEP = 5;

function moveKeyedObject(obj, primaryUin, stats) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  let changed = false;
  for (const [key, value] of Object.entries(obj)) {
    const parsed = parseSessionKey(key);
    if (!parsed?.legacy) continue;
    const next = makeSessionKey(primaryUin, parsed.kind, parsed.id);
    if (!next) continue;
    const hadNext = Object.prototype.hasOwnProperty.call(obj, next);
    if (!hadNext) obj[next] = value;
    else stats.collisions += 1; // 新键已存在：保留更新的那份，旧键删除
    delete obj[key];
    stats.changed += 1;
    changed = true;
  }
  return changed;
}

/** sessions.json：sessions + sessionPolicies 两处 key 都迁移。 */
export function migrateSessionsDoc(doc, primaryUin) {
  const stats = { changed: 0, collisions: 0 };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, changed: false, stats };
  if (doc.sessions && typeof doc.sessions === 'object' && !Array.isArray(doc.sessions)) {
    moveKeyedObject(doc.sessions, primaryUin, stats);
  }
  if (doc.sessionPolicies && typeof doc.sessionPolicies === 'object' && !Array.isArray(doc.sessionPolicies)) {
    moveKeyedObject(doc.sessionPolicies, primaryUin, stats);
  }
  return { ok: true, changed: stats.changed > 0, doc, stats };
}

/** social-v2.json：只迁 conversations 的 key；其它字段原样。 */
export function migrateSocialV2Doc(doc, primaryUin) {
  const stats = { changed: 0, collisions: 0 };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, changed: false, stats };
  if (doc.conversations && typeof doc.conversations === 'object' && !Array.isArray(doc.conversations)) {
    moveKeyedObject(doc.conversations, primaryUin, stats);
  }
  return { ok: true, changed: stats.changed > 0, doc, stats };
}

/** outbox.json：条目补 `uin`（历史条目默认归主通道）；不重算 hash，补发后自然消失。 */
export function migrateOutboxDoc(doc, primaryUin) {
  const stats = { changed: 0, collisions: 0 };
  if (!Array.isArray(doc)) return { ok: false, changed: false, stats };
  const uin = normalizeUin(primaryUin);
  if (!uin) return { ok: true, changed: false, doc, stats };
  for (const entry of doc) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.uin) continue;
    const parsed = parseSessionKey(`${entry.kind}:${entry.id}`);
    if (!parsed?.legacy) continue;
    entry.uin = uin;
    stats.changed += 1;
  }
  return { ok: true, changed: stats.changed > 0, doc, stats };
}

/** 通用 key→值 的对象（initial-prompts.json 等）：只迁旧键。 */
export function migrateKeyedDoc(doc, primaryUin) {
  const stats = { changed: 0, collisions: 0 };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, changed: false, stats };
  moveKeyedObject(doc, primaryUin, stats);
  return { ok: true, changed: stats.changed > 0, doc, stats };
}

function stamp(now) {
  return new Date(Number(now) || Date.now()).toISOString().replace(/[:.]/g, '-');
}

function writeFileAtomic(fsImpl, target, text, stat) {
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const mode = stat && Number.isInteger(stat.mode) ? (stat.mode & 0o777) : 0o600;
  fsImpl.writeFileSync(tmp, text, { encoding: 'utf8', mode });
  let lastError;
  try {
    for (let i = 0; i < 5; i += 1) {
      try { fsImpl.renameSync(tmp, target); return; } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1)); } catch {}
      }
    }
    throw lastError ?? new Error('rename 失败');
  } finally {
    try { fsImpl.rmSync(tmp, { force: true }); } catch {}
  }
}

function backupFile(fsImpl, file, backupDir, name, now) {
  fsImpl.mkdirSync(backupDir, { recursive: true });
  const target = path.join(backupDir, `${name}.bak-${stamp(now)}`);
  let chosen = target;
  for (let i = 2; fsImpl.existsSync(chosen); i += 1) {
    chosen = path.join(backupDir, `${name}.bak-${stamp(now)}-${i}`);
  }
  fsImpl.copyFileSync(file, chosen);
  // 只保留最近 N 份本前缀备份；别人的文件不动。
  try {
    const rows = fsImpl.readdirSync(backupDir)
      .filter((entry) => entry.startsWith(`${name}.bak-`))
      .map((entry) => {
        let mtimeMs = 0;
        try { mtimeMs = fsImpl.statSync(path.join(backupDir, entry)).mtimeMs; } catch {}
        return { entry, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const row of rows.slice(BACKUP_KEEP)) {
      try { fsImpl.unlinkSync(path.join(backupDir, row.entry)); } catch {}
    }
  } catch {}
  return chosen;
}

/**
 * 跑一次迁移。返回 `{ok, skipped?, files:[{name,changed,stats,backup?}], error?}`。
 * 只有**确实改了**的文件才备份 + 写盘；第二次调用不会再写。
 */
export function runChannelKeyMigration({
  stateDir,
  primaryUin,
  backupDir = '',
  log = () => {},
  fsImpl = fs,
  pathImpl = path,
  now = Date.now,
} = {}) {
  const uin = normalizeUin(primaryUin);
  if (!stateDir || !uin) return { ok: true, skipped: 'no-primary-uin', files: [] };
  const dir = String(stateDir);
  const baseBackup = String(backupDir || pathImpl.join(dir, 'backups'));
  const files = [
    { name: 'sessions.json', migrate: migrateSessionsDoc },
    { name: 'social-v2.json', migrate: migrateSocialV2Doc },
    { name: 'outbox.json', migrate: migrateOutboxDoc },
    { name: 'initial-prompts.json', migrate: migrateKeyedDoc },
  ];
  const results = [];
  for (const spec of files) {
    const file = pathImpl.join(dir, spec.name);
    let text;
    try {
      text = fsImpl.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') { results.push({ name: spec.name, changed: false, missing: true }); continue; }
      log(`[channels] 迁移跳过 ${spec.name}：读取失败（原文件不动）：${String(error?.message ?? error)}`);
      results.push({ name: spec.name, changed: false, error: 'read' });
      continue;
    }
    const hadBom = text.charCodeAt(0) === 0xFEFF;
    let doc;
    try {
      doc = JSON.parse(hadBom ? text.slice(1) : text);
    } catch (error) {
      log(`[channels] 迁移跳过 ${spec.name}：不是合法 JSON（原文件不动）`);
      results.push({ name: spec.name, changed: false, error: 'corrupt' });
      continue;
    }
    let migrated;
    try {
      migrated = spec.migrate(doc, uin);
    } catch (error) {
      log(`[channels] 迁移跳过 ${spec.name}：${String(error?.message ?? error)}`);
      results.push({ name: spec.name, changed: false, error: 'migrate' });
      continue;
    }
    if (!migrated?.ok || !migrated.changed) {
      results.push({ name: spec.name, changed: false, stats: migrated?.stats || { changed: 0, collisions: 0 } });
      continue;
    }
    let backup = '';
    try {
      backup = backupFile(fsImpl, file, baseBackup, spec.name, now);
    } catch (error) {
      log(`[channels] 迁移 ${spec.name} 前备份失败，本次不写（原文件不动）：${String(error?.message ?? error)}`);
      results.push({ name: spec.name, changed: false, error: 'backup' });
      continue;
    }
    try {
      const stat = (() => { try { return fsImpl.statSync(file); } catch { return null; } })();
      const serialized = `${JSON.stringify(migrated.doc, null, 2)}\n`;
      writeFileAtomic(fsImpl, file, hadBom ? `\uFEFF${serialized}` : serialized, stat);
      results.push({ name: spec.name, changed: true, stats: migrated.stats, backup });
      log(`[channels] 会话键迁移 ${spec.name}：${migrated.stats.changed} 个旧键 → qq:<uin>:...（备份 ${pathImpl.basename(backup)}）`);
    } catch (error) {
      log(`[channels] 迁移 ${spec.name} 写盘失败（原文件保留）：${String(error?.message ?? error)}`);
      results.push({ name: spec.name, changed: false, error: 'write' });
    }
  }
  return { ok: true, files: results };
}
