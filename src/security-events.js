/**
 * @file src/security-events.js
 * @role 安全事件的**唯一写入器**：插件宿主与桥接进程写同一种 JSONL，格式不会漂移
 * @exports SECURITY_EVENTS_FILE, EVENTS_MAX_BYTES, securityEventsPath, appendSecurityEvent,
 *          readSecurityEvents, sanitizeEventNote, sanitizeEventMeta
 * @depends node:fs, node:path
 * @note 事件只记「谁在什么时候做了什么」，不记聊天原文、不记令牌。
 *       文件在项目 `state/`（发布清单已排除；删除我的数据时会保护它）。
 * @ai 改这里前：① 字段集保持 {at, action, note, meta}；② 任何新字段都要能容忍旧行缺失；
 *     ③ 写入必须是 append（多进程同时写也不要重写整份文件）。
 */
import fs from 'node:fs';
import path from 'node:path';

export const SECURITY_EVENTS_FILE = 'security-events.jsonl';

/** 体积上限：超过就把当前文件改名成 `.1`（只留一份上一代），重新开一份。 */
export const EVENTS_MAX_BYTES = 512 * 1024;

const NOTE_MAX = 200;
const META_MAX_KEYS = 8;
const META_KEY_MAX = 40;
const META_VALUE_MAX = 120;
const TAIL_DEFAULT = 20;
const TAIL_MAX = 200;

/** 某个 state 目录下的事件文件路径。 */
export function securityEventsPath(stateDir) {
  return path.join(String(stateDir ?? ''), SECURITY_EVENTS_FILE);
}

/** 理由：压成单行、去首尾空白、限长。 */
export function sanitizeEventNote(value, max = NOTE_MAX) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, Math.max(0, Number(max) || NOTE_MAX));
}

/**
 * meta：只留基础类型，键名限字符集，最多 8 个键。
 * 对象/数组一律转成字符串，避免把整段结构塞进事件文件。
 */
export function sanitizeEventMeta(meta) {
  const out = {};
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return out;
  for (const [key, raw] of Object.entries(meta).slice(0, META_MAX_KEYS)) {
    const name = String(key).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, META_KEY_MAX);
    if (!name) continue;
    if (typeof raw === 'number' && Number.isFinite(raw)) { out[name] = raw; continue; }
    if (typeof raw === 'boolean') { out[name] = raw; continue; }
    out[name] = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, META_VALUE_MAX);
  }
  return out;
}

function rotateIfNeeded(file, maxBytes) {
  try {
    const st = fs.statSync(file);
    if (st.size <= maxBytes) return;
    try { fs.rmSync(`${file}.1`, { force: true }); } catch {}
    try { fs.renameSync(file, `${file}.1`); } catch {}
  } catch {}
}

/**
 * 追加一条安全事件。
 * @param {string} stateDir 项目 state 目录（桥接与插件各自传自己的）
 * @param {{action:string, note?:string, meta?:object, at?:number}} event
 * @returns {boolean} 是否写入成功（失败静默：安全事件不能反过来拖垮主流程）
 */
export function appendSecurityEvent(stateDir, { action, note = '', meta = {}, at = Date.now() } = {}) {
  const dir = String(stateDir ?? '').trim();
  if (!dir) return false;
  const file = securityEventsPath(dir);
  const line = JSON.stringify({
    at: new Date(Number(at) || Date.now()).toISOString(),
    action: String(action ?? '').trim().slice(0, 40) || 'unknown',
    note: sanitizeEventNote(note),
    meta: sanitizeEventMeta(meta),
  });
  try {
    fs.mkdirSync(dir, { recursive: true });
    rotateIfNeeded(file, EVENTS_MAX_BYTES);
    fs.appendFileSync(file, `${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 读最近 N 条事件（新的在后）。
 * @param {string} stateDir
 * @param {number} limit
 */
export function readSecurityEvents(stateDir, limit = TAIL_DEFAULT) {
  const dir = String(stateDir ?? '').trim();
  if (!dir) return [];
  const want = Math.min(TAIL_MAX, Math.max(1, Number(limit) || TAIL_DEFAULT));
  try {
    const text = fs.readFileSync(securityEventsPath(dir), 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean).slice(-want);
    const out = [];
    for (const line of lines) {
      try {
        const row = JSON.parse(line);
        if (!row || typeof row !== 'object') continue;
        out.push({
          at: String(row.at ?? ''),
          action: String(row.action ?? ''),
          note: String(row.note ?? ''),
          meta: row.meta && typeof row.meta === 'object' ? row.meta : {},
        });
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}
