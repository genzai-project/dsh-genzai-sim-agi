/**
 * @file src/subsystems/self-work-store.js
 * @role P62-R12：自选任务队列/日志的读写（`<角色>/subsystems/self-work.json` + `self-work-log.jsonl`）
 * @exports selfWorkPath, selfWorkLogPath, readSelfWork, patchSelfWork, appendSelfWorkLog, readSelfWorkLogSince
 * @depends ./self-work.js, ./state.js, ../config-lock.js
 * @note 默认关时**不建目录、不写盘**：read 只读（文件不存在回空文档），写入口只在功能开着且
 *       确实排期/唤醒/收尾时才被调用。写都在每角色子系统锁里做（宿主/桥接两个进程共用）。
 *       日志只记种类/结果/相对产物路径，不记绝对路径、不记令牌/密钥。
 * @ai 改这个文件前：① 不要在这里放正文/密钥；② 日志行要能被人读懂，别塞 JSON 大对象；
 *     ③ 坏 JSON 当空文档，绝不整份删（用户数据）；④ 轮转只在追加前做。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from '../config-lock.js';
import { ensureSubsystemDirs, subsystemsDir } from './state.js';
import { emptySelfWorkDoc, normalizeSelfWorkDoc, SELF_WORK_LIMITS, normalizeArtifactPath } from './self-work.js';

export const SELF_WORK_LOG_MAX_BYTES = 512 * 1024;
export const SELF_WORK_LOG_READ_BYTES = 256 * 1024;

export function selfWorkPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'self-work.json');
}

export function selfWorkLogPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'self-work-log.jsonl');
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

/** 只读；文件不存在/坏 JSON → 空文档（不创建目录）。 */
export function readSelfWork(characterDir, { characterId = '' } = {}) {
  if (!characterDir) return emptySelfWorkDoc(characterId);
  const raw = readJson(selfWorkPath(characterDir), null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptySelfWorkDoc(characterId);
  return normalizeSelfWorkDoc(raw, { characterId: characterId || raw.characterId || '' });
}

/**
 * 锁内读-改-写。mutator 返回新文档或 undefined（只改传入对象）。
 * @returns {object} 新文档（读失败/锁失败时回退到当前文档）
 */
export function patchSelfWork(characterDir, characterId, mutator) {
  if (!characterDir || typeof mutator !== 'function') return readSelfWork(characterDir, { characterId });
  const file = selfWorkPath(characterDir);
  try {
    ensureSubsystemDirs(characterDir);
    return withConfigLock(file, () => {
      const current = readSelfWork(characterDir, { characterId });
      const next = mutator(current) ?? current;
      const value = {
        ...normalizeSelfWorkDoc(next, { characterId }),
        version: 1,
        updatedAt: Date.now(),
      };
      atomicWrite(file, `${JSON.stringify(value, null, 2)}\n`);
      return value;
    });
  } catch {
    return readSelfWork(characterDir, { characterId });
  }
}

function clampEntry(entry) {
  const src = entry && typeof entry === 'object' ? entry : {};
  const atMs = Number(src.atMs) || Date.now();
  const out = {
    at: new Date(atMs).toISOString(),
    atMs,
    action: String(src.action ?? '').slice(0, 40),
  };
  const id = String(src.id ?? '').trim();
  if (id) out.id = id.slice(0, 60);
  const kind = String(src.kind ?? '').trim();
  if (kind) out.kind = kind.slice(0, 20);
  if (Number(src.dueAt) > 0) out.dueAt = Number(src.dueAt);
  if (Number(src.budgetMinutes) > 0) out.budgetMinutes = Math.round(Number(src.budgetMinutes));
  if (src.reason) out.reason = String(src.reason).slice(0, 80);
  if (src.result) out.result = String(src.result).slice(0, SELF_WORK_LIMITS.maxResultChars);
  const artifact = normalizeArtifactPath(src.artifact);
  if (artifact) out.artifact = artifact;
  return out;
}

function rotateLog(characterDir) {
  const file = selfWorkLogPath(characterDir);
  let size = 0;
  try { size = fs.statSync(file).size; } catch { return; }
  if (size <= SELF_WORK_LOG_MAX_BYTES) return;
  try {
    try { fs.rmSync(`${file}.1`, { force: true }); } catch {}
    fs.renameSync(file, `${file}.1`);
  } catch {}
}

/** 追加一条日志（失败不抛：自选任务不能因为记日志失败就瘫）。 */
export function appendSelfWorkLog(characterDir, entry = {}) {
  if (!characterDir) return false;
  try {
    ensureSubsystemDirs(characterDir);
    const file = selfWorkLogPath(characterDir);
    rotateLog(characterDir);
    fs.appendFileSync(file, `${JSON.stringify(clampEntry(entry))}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return true;
  } catch {
    return false;
  }
}

function readTail(file, maxBytes = SELF_WORK_LOG_READ_BYTES) {
  try {
    const stat = fs.statSync(file);
    const length = Math.min(stat.size, Math.max(1024, maxBytes));
    const start = Math.max(0, stat.size - length);
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, buffer, 0, length, start); } finally { fs.closeSync(fd); }
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } catch {
    return '';
  }
}

/**
 * 读最近日志（含轮转前 `.1` 的边缘）；按时间升序，最多 `limit` 条。
 * @param {string} characterDir
 * @param {{sinceMs?:number, limit?:number}} [options]
 */
export function readSelfWorkLogSince(characterDir, { sinceMs = 0, limit = 200 } = {}) {
  if (!characterDir) return [];
  const file = selfWorkLogPath(characterDir);
  const text = `${readTail(`${file}.1`)}\n${readTail(file)}`;
  const n = Math.max(1, Math.min(1000, Math.round(Number(limit) || 200)));
  const since = Number(sinceMs) || 0;
  const items = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (!parsed || typeof parsed !== 'object') continue;
      if (Number(parsed.atMs) >= since) items.push(parsed);
    } catch {}
  }
  items.sort((a, b) => Number(a.atMs) - Number(b.atMs));
  return items.slice(-n);
}
