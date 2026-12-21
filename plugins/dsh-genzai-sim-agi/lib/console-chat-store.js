/**
 * @file lib/console-chat-store.js
 * @role P46 控制台记录存储：`<角色>/memory-v2/console-log.jsonl` 追加/尾读/去重/轮转
 * @exports CONSOLE_LOG_MAX_BYTES, CONSOLE_LOG_MAX_LINES, CONSOLE_READ_MAX_BYTES,
 *          consoleLogPath, appendConsoleRecord, readConsoleRecords, readConsoleLog,
 *          countConsoleRecords, rotateConsoleLog, consoleLogStats
 * @depends node:fs, node:path, ../../../src/console-chat.js
 * @note 不是记忆层：不注入提示词、不进短时注入。追加写 0600；>5MB 或 >8000 行轮转到 `.1`。
 *       读只取尾 2MB；页面再按 limit 取最近 N 条。
 * @ai 改这个文件前：① 写盘前必须走 normalizeConsoleRecord（含打码/截断）；
 *     ② 去重窗口 500 条，优先 callId（宿主重启后仍有效）；③ 不要整份读进内存再重写；
 *     ④ 轮转只在追加前做，避免把刚写入的记录搬走。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CONSOLE_DEDUPE_WINDOW, consoleDedupeKey, normalizeConsoleRecord,
} from '../../../src/console-chat.js';

export const CONSOLE_LOG_MAX_BYTES = 5 * 1024 * 1024;
export const CONSOLE_LOG_MAX_LINES = 8000;
export const CONSOLE_READ_MAX_BYTES = 2 * 1024 * 1024;

export function consoleLogPath(characterDir) {
  return path.join(String(characterDir || ''), 'memory-v2', 'console-log.jsonl');
}

function readTail(file, maxBytes = CONSOLE_READ_MAX_BYTES) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - Math.max(1, Number(maxBytes) || CONSOLE_READ_MAX_BYTES));
    const length = stat.size - start;
    const buffer = Buffer.alloc(length);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buffer, 0, length, start);
    } finally {
      fs.closeSync(fd);
    }
    let text = buffer.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    return text;
  } catch {
    return '';
  }
}

function parseJsonl(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {}
  }
  return out;
}

function validRecord(item) {
  return item && item.v === 1
    && (item.role === 'owner' || item.role === 'assistant')
    && typeof item.text === 'string' && item.text.length > 0;
}

function countLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function chmod600(file) {
  try { fs.chmodSync(file, 0o600); } catch {}
}

/**
 * 追加一条记录。返回 `{ok, record, duplicate}` 或 `{ok:false, code, error, hint}`。
 * @param {string} characterDir
 * @param {object} raw
 * @param {{now?:number, ownerQQ?:string, groupIds?:string[]}} [options]
 */
export function appendConsoleRecord(characterDir, raw = {}, { now = Date.now(), ownerQQ = '', groupIds = [] } = {}) {
  const record = normalizeConsoleRecord(raw, { now, ownerQQ, groupIds });
  if (!record) {
    return { ok: false, code: 'CONSOLE_RECORD', error: '控制台记录为空或角色不合法', hint: '正文至少 1 个字；role 只能是 owner/assistant' };
  }
  const file = consoleLogPath(characterDir);
  const recent = readConsoleRecords(characterDir, { limit: CONSOLE_DEDUPE_WINDOW });
  const key = consoleDedupeKey(record);
  if (key) {
    const hit = recent.find((item) => consoleDedupeKey(item) === key);
    if (hit) return { ok: true, duplicate: true, record: hit };
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    rotateConsoleLog(characterDir);
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
    chmod600(file);
    return { ok: true, duplicate: false, record };
  } catch (error) {
    return {
      ok: false, code: 'CONSOLE_WRITE',
      error: `控制台记录写入失败：${String(error?.message ?? error)}`,
      hint: '检查角色目录是否可写、磁盘空间是否足够',
    };
  }
}

/** 读最近 N 条（按文件顺序；非法行丢弃）。 */
export function readConsoleRecords(characterDir, { limit = 80, maxBytes = CONSOLE_READ_MAX_BYTES } = {}) {
  const n = Math.max(1, Math.round(Number(limit) || 80));
  const list = parseJsonl(readTail(consoleLogPath(characterDir), maxBytes)).filter(validRecord);
  return list.slice(-n);
}

/** 页面用：最近 N 条 + 当前文件总数 + 是否还有更早（去短时记忆看）。 */
export function readConsoleLog(characterDir, { limit = 80 } = {}) {
  const n = Math.max(1, Math.round(Number(limit) || 80));
  const total = countConsoleRecords(characterDir);
  const messages = readConsoleRecords(characterDir, { limit: n });
  return { messages, total, hasMore: total > messages.length, count: total };
}

/** 当前文件有效记录数；轮转文件 `.1` 不算。 */
export function countConsoleRecords(characterDir) {
  const file = consoleLogPath(characterDir);
  return parseJsonl(readTail(file, Number.MAX_SAFE_INTEGER)).filter(validRecord).length;
}

/**
 * 追加前轮转：>5MB 或 >8000 行 → 覆盖 `.1` 后把当前文件改名过去。
 * 测试可传更小阈值直接触发。
 */
export function rotateConsoleLog(characterDir, {
  maxBytes = CONSOLE_LOG_MAX_BYTES, maxLines = CONSOLE_LOG_MAX_LINES,
} = {}) {
  const file = consoleLogPath(characterDir);
  let stat;
  try { stat = fs.statSync(file); } catch { return { rotated: false, bytes: 0, lines: 0 }; }
  const bytes = Number(stat.size) || 0;
  const lines = countLines(file);
  const bytesLimit = Math.max(1, Number(maxBytes) || CONSOLE_LOG_MAX_BYTES);
  const linesLimit = Math.max(1, Number(maxLines) || CONSOLE_LOG_MAX_LINES);
  if (bytes <= bytesLimit && lines <= linesLimit) return { rotated: false, bytes, lines };
  const rotated = `${file}.1`;
  try { fs.rmSync(rotated, { force: true }); } catch {}
  try {
    fs.renameSync(file, rotated);
    chmod600(rotated);
    return { rotated: true, bytes, lines, to: rotated };
  } catch (error) {
    return { rotated: false, bytes, lines, error: String(error?.message ?? error) };
  }
}

/** 当前文件字节/行数（不含 `.1`）。 */
export function consoleLogStats(characterDir) {
  const file = consoleLogPath(characterDir);
  try {
    return { bytes: fs.statSync(file).size, lines: countLines(file) };
  } catch {
    return { bytes: 0, lines: 0 };
  }
}
