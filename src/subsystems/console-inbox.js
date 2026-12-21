/**
 * @file src/subsystems/console-inbox.js
 * @role P46 控制台投递收件箱：主人在控制台说的话先落这里，主循环 wait 时取走
 * @exports CONSOLE_INBOX_MAX, CONSOLE_INBOX_TTL_MS, normalizeConsoleImage, normalizeConsoleInbox,
 *          consoleInboxPath, readConsoleInbox, appendConsoleMessage, peekConsoleMessages,
 *          takeConsoleMessages, markConsoleConsumed, cleanConsoleInbox
 * @depends ../config-lock.js, ./state.js
 * @note 文件是 `<角色目录>/subsystems/console-inbox.json`；追加/取走都在每角色一把锁里做，
 *       原子写（临时文件 + rename）且 0600。坏 JSON 当空箱，绝不整份删掉（用户数据）。
 *       条目 `{id, at, text, consumedAt}`：`consumedAt=0` 表示还没被主循环取走。
 *       P56-R6a：条目可选 `image:{path,mime,bytes}`——**只存绝对路径 + 元数据，不存 base64**；
 *       路径/ mime / bytes 不合法就不带 image（条目照收）。取走方（桥接 wait → MCP）负责
 *       再校验 realpath 在 `<数据根>/mobile/uploads` 内。
 * @ai 改这个文件前：① 不要删掉整份收件箱来“修坏文件”；② take 只标记取走，不立刻删
 *     （留到 cleanConsoleInbox，方便排查）；③ 上限淘汰优先丢已消费的，别丢主人刚说的；
 *     ④ 失败一定带 code/error/hint，调用方要能告诉主人“没送到”。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from '../config-lock.js';
import { ensureSubsystemDirs, subsystemsDir } from './state.js';
// P76-S2 G2：条目可带可信来源 `origin`（owner/spontaneous/external/system），供主循环 wait 返回后判定当次来源。
import { MAIN_TURN_ORIGINS } from './main-turn-origin.js';

export const CONSOLE_INBOX_MAX = 20;
export const CONSOLE_INBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** 单条文本上限：block 含抬头/尾注，比正文 4000 稍宽。 */
const MAX_TEXT = 8000;

export function consoleInboxPath(characterDir) {
  return path.join(subsystemsDir(characterDir), 'console-inbox.json');
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function toMs(value) {
  const parsed = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function isoOf(value, fallback = Date.now()) {
  const ms = toMs(value);
  return new Date(ms > 0 ? ms : fallback).toISOString();
}

/** 按码点截断，避免劈开 emoji。 */
function clampText(value, max = MAX_TEXT) {
  const points = Array.from(String(value ?? '').trim());
  return points.length > max ? points.slice(0, max).join('') : points.join('');
}

function consumedMs(value) {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** P56-R6a：图片 mime 白名单 + 单张上限（与 src/console-chat.js / 协议 §11 一致）。 */
const IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
// P57-R12：手机图片默认 20MB、硬顶 24MB；收件箱按硬顶收口，默认值由网关先挡。
const IMAGE_MAX_BYTES = 24 * 1024 * 1024;
const MAX_IMAGE_PATH = 4096;

/**
 * P56-R6a：收件箱条目里的图片 = 绝对路径 + mime + bytes（**不存 base64**）。
 * 不合法（相对路径/白名单外 mime/非正 bytes）返回 null，条目照收但不带图。
 */
export function normalizeConsoleImage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const file = String(value.path ?? '').trim();
  if (!file || file.length > MAX_IMAGE_PATH) return null;
  if (/[\u0000-\u001f\u007f]/.test(file) || !path.isAbsolute(file)) return null;
  const mime = String(value.mime ?? '').trim().toLowerCase();
  if (!IMAGE_MIMES.includes(mime)) return null;
  const bytes = Math.round(Number(value.bytes));
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > IMAGE_MAX_BYTES) return null;
  return { path: file, mime, bytes };
}

/**
 * 归一收件箱；坏内容返回空箱（不抛）。保留最近 `CONSOLE_INBOX_MAX` 条。
 * @param {object|null} raw
 * @param {{now?:number}} [options]
 */
export function normalizeConsoleInbox(raw, { now = Date.now() } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = (Array.isArray(src.items) ? src.items : [])
    .map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
      const id = String(item?.id ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 80);
      const text = clampText(item?.text);
      if (!id || !text) return null;
      // P56-R6a：旧条目没有 image 也能读；带坏 image 的条目保留文本、丢掉图片。
      const image = normalizeConsoleImage(item?.image);
      return {
        id,
        at: isoOf(item?.at, now),
        text,
        ...(image ? { image } : {}),
        ...(MAIN_TURN_ORIGINS.includes(item?.origin) ? { origin: item.origin } : {}),
        consumedAt: consumedMs(item?.consumedAt),
      };
    })
    .filter(Boolean)
    .slice(-CONSOLE_INBOX_MAX);
  return { version: 1, items, updatedAt: isoOf(src.updatedAt, now) };
}

/** 读收件箱（坏 JSON 当空箱）。 */
export function readConsoleInbox(characterDir, { now = Date.now() } = {}) {
  if (!characterDir) return normalizeConsoleInbox(null, { now });
  return normalizeConsoleInbox(readJson(consoleInboxPath(characterDir), null), { now });
}

function expired(item, now, ttlMs) {
  const at = toMs(item?.at);
  if (!at) return false;
  return now - at > Math.max(1, Number(ttlMs) || CONSOLE_INBOX_TTL_MS);
}

function lockError(error) {
  const detail = String(error?.message ?? error).slice(0, 200);
  return {
    ok: false,
    status: 500,
    code: 'CONSOLE_INBOX',
    error: `控制台收件箱写入失败：${detail}`,
    hint: '检查角色目录是否可写；消息还没送进主循环，稍后可重发',
  };
}

/**
 * 追加一条待取消息。超过 24h 的过期条目先淘汰；超过 20 条时优先淘汰已消费的，
 * 没有已消费的才淘汰最旧的未消费条目（容量兜底，正常 wait 很快会取走）。
 *
 * @param {string} characterDir
 * @param {{id?:string, at?:string|number, text:string, image?:{path:string,mime:string,bytes:number}}} input
 *   `image` 可选（P56-R6a）：只存路径 + mime + bytes，不存 base64。
 * @param {{now?:number}} [options]
 * @returns {{ok:true, entry:object, evicted:number, expired:number}|{ok:false, code:string, status?:number, error:string, hint?:string}}
 */
export function appendConsoleMessage(characterDir, { id = '', at = 0, text = '', image = null, origin = '' } = {}, { now = Date.now() } = {}) {
  const characterId = String(characterDir ?? '').trim();
  if (!characterId) {
    return {
      ok: false, status: 400, code: 'CONSOLE_INBOX_NO_CHARACTER',
      error: '还没有当前角色，控制台消息没地方放',
      hint: '先在「角色卡」页建一个角色，再发消息',
    };
  }
  const body = clampText(text);
  if (!body) {
    return { ok: false, status: 400, code: 'CONSOLE_INBOX_ENTRY', error: '控制台消息正文为空', hint: '正文至少 1 个字' };
  }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const idText = String(id ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 80)
    || `cm-${nowMs.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const imageMeta = normalizeConsoleImage(image);
  const entry = {
    id: idText,
    at: isoOf(at, nowMs),
    text: body,
    ...(imageMeta ? { image: imageMeta } : {}),
    ...(MAIN_TURN_ORIGINS.includes(origin) ? { origin } : {}),
    consumedAt: 0,
  };
  try {
    ensureSubsystemDirs(characterDir);
    const file = consoleInboxPath(characterDir);
    return withConfigLock(file, () => {
      const store = readConsoleInbox(characterDir, { now: nowMs });
      const kept = [];
      let expiredCount = 0;
      for (const item of store.items) {
        if (expired(item, nowMs, CONSOLE_INBOX_TTL_MS)) { expiredCount += 1; continue; }
        kept.push(item);
      }
      kept.push(entry);
      let evicted = 0;
      while (kept.length > CONSOLE_INBOX_MAX) {
        const consumedIndex = kept.findIndex((item) => Number(item.consumedAt) > 0);
        kept.splice(consumedIndex >= 0 ? consumedIndex : 0, 1);
        evicted += 1;
      }
      const next = { version: 1, items: kept, updatedAt: new Date(nowMs).toISOString() };
      atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, entry, evicted, expired: expiredCount };
    });
  } catch (error) {
    return lockError(error);
  }
}

/** 看未消费的消息（不改状态）；按时间升序，最多 `limit` 条。 */
export function peekConsoleMessages(characterDir, { limit = 10 } = {}) {
  const n = Math.max(1, Math.min(CONSOLE_INBOX_MAX, Math.round(Number(limit) || 10)));
  const store = readConsoleInbox(characterDir);
  return {
    ok: true,
    messages: store.items.filter((item) => Number(item.consumedAt) === 0).slice(0, n),
  };
}

/**
 * 取走未消费的消息并标记 `consumedAt=now`（先标记、不立刻删，留给 cleanConsoleInbox）。
 * wait 每次最多取 10 条；空箱直接返回，不写盘。
 *
 * @param {string} characterDir
 * @param {{limit?:number, now?:number}} [options]
 */
export function takeConsoleMessages(characterDir, { limit = 10, now = Date.now() } = {}) {
  const n = Math.max(1, Math.min(CONSOLE_INBOX_MAX, Math.round(Number(limit) || 10)));
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const before = readConsoleInbox(characterDir, { now: nowMs });
  const pending = before.items.filter((item) => Number(item.consumedAt) === 0);
  if (!pending.length) return { ok: true, messages: [], count: 0 };
  try {
    const file = consoleInboxPath(characterDir);
    return withConfigLock(file, () => {
      const store = readConsoleInbox(characterDir, { now: nowMs });
      const messages = [];
      for (const item of store.items) {
        if (Number(item.consumedAt) > 0) continue;
        if (messages.length >= n) break;
        item.consumedAt = nowMs;
        messages.push(item);
      }
      if (!messages.length) return { ok: true, messages: [], count: 0 };
      const next = { version: 1, items: store.items, updatedAt: new Date(nowMs).toISOString() };
      atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, messages, count: messages.length };
    });
  } catch (error) {
    return lockError(error);
  }
}

/**
 * 标记一条已被直接送达（steer/queue）。找不到/已消费都算成功（幂等），
 * 调用方不用为“别人先取走了”报错。
 */
export function markConsoleConsumed(characterDir, id, { now = Date.now() } = {}) {
  const messageId = String(id ?? '').trim();
  if (!messageId) {
    return { ok: false, status: 400, code: 'CONSOLE_INBOX_ID', error: '缺少控制台消息 id', hint: '用 sendOwner 返回的 inboxId' };
  }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const before = readConsoleInbox(characterDir, { now: nowMs });
  const hit = before.items.find((item) => item.id === messageId);
  if (!hit) return { ok: true, changed: false, entry: null };
  if (Number(hit.consumedAt) > 0) return { ok: true, changed: false, entry: hit };
  try {
    const file = consoleInboxPath(characterDir);
    return withConfigLock(file, () => {
      const store = readConsoleInbox(characterDir, { now: nowMs });
      const entry = store.items.find((item) => item.id === messageId);
      if (!entry || Number(entry.consumedAt) > 0) return { ok: true, changed: false, entry: entry ?? null };
      entry.consumedAt = nowMs;
      const next = { version: 1, items: store.items, updatedAt: new Date(nowMs).toISOString() };
      atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, changed: true, entry };
    });
  } catch (error) {
    return lockError(error);
  }
}

/**
 * 清理：过期（默认 24h）和已消费的条目删掉，再按 `max` 留最近几条。
 * 正常路径不需要主动调；append/take 已兜底。测试和诊断可直接调。
 */
export function cleanConsoleInbox(characterDir, {
  now = Date.now(), ttlMs = CONSOLE_INBOX_TTL_MS, max = CONSOLE_INBOX_MAX,
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const limit = Math.max(1, Math.min(200, Math.round(Number(max) || CONSOLE_INBOX_MAX)));
  const ttl = Math.max(1, Number(ttlMs) || CONSOLE_INBOX_TTL_MS);
  try {
    const file = consoleInboxPath(characterDir);
    if (!fs.existsSync(file)) return { ok: true, removed: 0, kept: 0 };
    return withConfigLock(file, () => {
      const store = readConsoleInbox(characterDir, { now: nowMs });
      const before = store.items.length;
      const kept = store.items.filter((item) => Number(item.consumedAt) === 0 && !expired(item, nowMs, ttl));
      while (kept.length > limit) kept.shift();
      const removed = before - kept.length;
      if (!removed) return { ok: true, removed: 0, kept: kept.length };
      const next = { version: 1, items: kept, updatedAt: new Date(nowMs).toISOString() };
      atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, removed, kept: kept.length };
    });
  } catch (error) {
    return lockError(error);
  }
}
