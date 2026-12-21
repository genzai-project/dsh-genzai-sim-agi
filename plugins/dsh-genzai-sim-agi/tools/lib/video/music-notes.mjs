/**
 * @file video/music-notes.mjs
 * @role R10 音乐笔记：`听懂了什么` 的落盘、脱敏、去重、最近 3 条。
 * @exports MUSIC_NOTE_MAX_CHARS, MUSIC_NOTES_KEEP, sanitizeNote, materialsHash,
 *          readMusicNotes, appendMusicNote
 * @note 默认写 `data/music/notes.jsonl`（P54-R8 新根）；`music.preferLegacy=true` 时回退
 *       `data/video/music/notes.jsonl`。记录里只有 sourceId/标题/笔记/model/材料 hash，
 *       **不写材料原文、不写路径/token**。同一 sourceId + 材料 hash 去重（30 天内）。
 *       文件损坏行跳过；超过 KEEP 条只保留最近 KEEP 条（原子重写）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { musicNotesFile } from './store.mjs';

export const MUSIC_NOTE_MAX_CHARS = 500;
export const MUSIC_NOTES_KEEP = 200;
export const MUSIC_NOTE_DEDUPE_DAYS = 30;

function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * 笔记脱敏 + 截断（≤500 字）：去本机路径、URL 查询串、token/密钥样式，压空白。
 * @param {string} text
 * @param {{max?:number}} [opts]
 */
export function sanitizeNote(text, { max = MUSIC_NOTE_MAX_CHARS } = {}) {
  const limit = Math.max(1, Math.floor(asNumber(max, MUSIC_NOTE_MAX_CHARS)));
  let out = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/https?:\/\/[^\s)】]+/g, (url) => {
      try {
        const parsed = new URL(url);
        return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, '');
      } catch {
        return '（链接已省略）';
      }
    })
    .replace(/[A-Za-z]:\\[^\s，。；、）)】\n]+/g, '（本机路径已省略）')
    .replace(/\\\\[^\s，。；、）)】\n]+/g, '（本机路径已省略）')
    .replace(/(?<![\w.])\/(?:home|mnt|Users|tmp|var)\/[^\s，。；、）)】\n]*/g, '（本机路径已省略）')
    .replace(/\b(Bearer|token|access_token|client_secret|api_key|authorization)\s*[=:：]\s*[^\s，。；、）)】]+/gi, '$1=***')
    .replace(/\b[0-9a-f]{32,64}\b/gi, '***')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (out.length > limit) out = `${out.slice(0, limit - 1)}…`;
  return out;
}

/** 材料 hash（用于去重；不把材料写进笔记）。 */
export function materialsHash(materials) {
  return crypto.createHash('sha256').update(String(materials ?? '')).digest('hex');
}

function notesFile(file = '') {
  return path.resolve(String(file || musicNotesFile()));
}

/**
 * 读笔记（最新在前）。损坏行跳过；`limit` 默认 3。
 * @returns {Array<{at:string,sourceId:string,title:string,note:string,model:string,materialsHash:string}>}
 */
export function readMusicNotes({ file = '', limit = 3, now = Date.now } = {}) {
  const target = notesFile(file);
  let raw = '';
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of String(raw).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let record = null;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== 'object') continue;
    const note = String(record.note ?? '').trim();
    if (!note) continue;
    records.push({
      at: String(record.at ?? ''),
      sourceId: String(record.sourceId ?? ''),
      title: String(record.title ?? ''),
      note: sanitizeNote(note),
      model: String(record.model ?? ''),
    });
  }
  const max = Math.max(1, Math.floor(asNumber(limit, 3)));
  return records.slice(-max).reverse();
}

function rewriteRecent(target, records) {
  if (records.length <= MUSIC_NOTES_KEEP) return;
  const kept = records.slice(-MUSIC_NOTES_KEEP);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${kept.map((item) => JSON.stringify(item)).join('\n')}\n`, 'utf8');
    fs.renameSync(temp, target);
  } catch {
    try { fs.rmSync(temp, { force: true }); } catch {}
  }
}

/**
 * 追加一条笔记（去重：同 sourceId + 材料 hash + 模型，30 天内重复直接返回已有记录）。
 * 换模型时不走旧模型的去重，允许用更强的模型重写同一首。
 * @returns {{ok:true,file:string,duplicate:boolean,record:object}
 *          |{ok:false,code:string,error:string}}
 */
export function appendMusicNote({
  sourceId = '', title = '', note = '', model = '', materialsHash: hash = '',
  file = '', now = Date.now,
} = {}) {
  const text = sanitizeNote(note);
  if (!text) return { ok: false, code: 'MUSIC_NOTE_EMPTY', error: '笔记是空的' };
  const target = notesFile(file);
  const at = new Date(now()).toISOString();
  const record = {
    at,
    sourceId: String(sourceId ?? '').slice(0, 80),
    title: String(title ?? '').slice(0, 120),
    note: text,
    model: String(model ?? '').slice(0, 80),
    materialsHash: String(hash ?? '').slice(0, 64),
  };
  const floor = now() - MUSIC_NOTE_DEDUPE_DAYS * 24 * 60 * 60 * 1000;
  const existing = [];
  try {
    const raw = fs.readFileSync(target, 'utf8');
    for (const line of String(raw).split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const item = JSON.parse(line);
        if (item && typeof item === 'object') existing.push(item);
      } catch {}
    }
  } catch {}
  if (record.materialsHash) {
    const hit = existing.find((item) => String(item.sourceId ?? '') === record.sourceId
      && String(item.materialsHash ?? '') === record.materialsHash
      && String(item.model ?? '') === record.model
      && Date.parse(String(item.at ?? '')) >= floor);
    if (hit) {
      return {
        ok: true,
        file: target,
        duplicate: true,
        record: {
          at: String(hit.at ?? ''),
          sourceId: String(hit.sourceId ?? ''),
          title: String(hit.title ?? ''),
          note: sanitizeNote(hit.note),
          model: String(hit.model ?? ''),
          materialsHash: String(hit.materialsHash ?? ''),
        },
      };
    }
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
    rewriteRecent(target, [...existing, record]);
    return { ok: true, file: target, duplicate: false, record };
  } catch (error) {
    return { ok: false, code: 'MUSIC_NOTE_WRITE_FAILED', error: String(error?.message ?? error).slice(0, 300) };
  }
}
