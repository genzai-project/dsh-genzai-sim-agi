/**
 * @file src/console-chat.js
 * @role P46 控制台对话 · 纯规则：记录归一/打码/时间/截断/去重键/思考用时
 * @exports CONSOLE_KEY, CONSOLE_KIND, CONSOLE_MAX_TEXT, CONSOLE_MAX_THINKING,
 *          CONSOLE_DEDUPE_WINDOW, CONSOLE_DEFAULT_LIMIT, CONSOLE_MAX_LIMIT,
 *          CONSOLE_IMAGE_MIMES, CONSOLE_IMAGE_MAX_BYTES,
 *          maskConsoleText, truncateConsoleText, normalizeConsoleAt, normalizeThinkingMs,
 *          normalizeConsoleImage, normalizeConsoleRecord, consoleDedupeKey, consoleThinkingMs,
 *          readConsoleLimit
 * @depends ./sensitive.js（SENSITIVE_RE / SECRET_TOKEN_RE）
 * @note 纯函数、不读磁盘。打码必须发生在写盘之前；存储层和路由层都只能调这里。
 *       思考全文不进短时/提示词，只进 console-log；正文与思考都按码点截断，避免劈开 emoji。
 *       P56-R5：可选来源字段 `source`（'console'|'mobile'，缺省不写）、`deviceId`/`clientId`
 *       （安全 token，≤64，缺省不写）。电脑控制台不传来源 → 记录字节与 P46 完全一致。
 *       P56-R6a：可选 `image:{id,mime,bytes}`（**只元数据**；不写路径、不写 base64）。
 *       图片 id 是非空安全 token（≤64），mime 只认 jpg/png/webp/gif，bytes 是正整数。
 * @ai 改这个文件前：① 不要放宽打码（密钥/路径/QQ 号）；② 不要只做显示时打码；
 *     ③ 去重键优先 callId（宿主重启后还能防重复）；④ 思考用时从 stream 算，不用轮询时间凑。
 */
import { SENSITIVE_RE, SECRET_TOKEN_RE } from './sensitive.js';

export const CONSOLE_KEY = 'console';
export const CONSOLE_KIND = 'console';
export const CONSOLE_MAX_TEXT = 4000;
export const CONSOLE_MAX_THINKING = 20000;
export const CONSOLE_DEDUPE_WINDOW = 500;
export const CONSOLE_DEFAULT_LIMIT = 80;
export const CONSOLE_MAX_LIMIT = 200;

const MASKED = '[已打码]';
const TEXT_TRUNCATED = '…（已截断）';
const THINKING_TRUNCATED = '\n…（已截断）';
const MAX_THINKING_MS = 60 * 60 * 1000;
const SENSITIVE_GLOBAL = new RegExp(SENSITIVE_RE.source, `${SENSITIVE_RE.flags.replace(/g/g, '')}g`);

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function codePoints(text) {
  return Array.from(String(text ?? ''));
}

/**
 * 写盘前打码：密钥/凭据、本机路径、private/group 形态、ownerQQ、已知群号。
 * @param {string} text
 * @param {{ownerQQ?:string, groupIds?:string[]}} [options]
 * @returns {string}
 */
export function maskConsoleText(text, { ownerQQ = '', groupIds = [] } = {}) {
  let value = String(text ?? '');
  if (!value) return '';
  value = value.replace(SECRET_TOKEN_RE, MASKED);
  value = value.replace(SENSITIVE_GLOBAL, MASKED);
  value = value.replace(/(private|group):\s*\d+/gi, (_, prefix) => `${prefix}:${MASKED}`);
  const owner = String(ownerQQ ?? '').trim();
  if (owner.length >= 5 && /^\d+$/.test(owner)) {
    value = value.replace(new RegExp(`(?<!\\d)${escapeRegExp(owner)}(?!\\d)`, 'g'), MASKED);
  }
  for (const raw of Array.isArray(groupIds) ? groupIds : []) {
    const id = String(raw ?? '').trim();
    if (id.length < 5 || !/^\d+$/.test(id)) continue;
    value = value.replace(new RegExp(`(?<!\\d)${escapeRegExp(id)}(?!\\d)`, 'g'), MASKED);
  }
  // 没有 ownerQQ 时也挡住明确的“群号/QQ 号”写法，避免裸数字进记录。
  value = value.replace(/((?:群号|群|QQ|qq|用户|账号)\s*[:：=]?\s*)\d{5,12}/g, `$1${MASKED}`);
  return value;
}

/** 按码点截断；标记计入上限，返回值长度不超过 max。 */
export function truncateConsoleText(text, max, marker = TEXT_TRUNCATED) {
  const source = String(text ?? '');
  const limit = Math.max(1, Math.round(Number(max) || 0));
  const points = codePoints(source);
  if (points.length <= limit) return source;
  const mark = String(marker ?? '');
  const markPoints = codePoints(mark);
  if (markPoints.length >= limit) return points.slice(0, limit).join('');
  const head = Math.max(0, limit - markPoints.length);
  return `${points.slice(0, head).join('')}${mark}`;
}

/** 时间归一：接受 ISO/数字，非法回落到 now；返回 ISO。 */
export function normalizeConsoleAt(value, now = Date.now()) {
  const parsed = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  const at = Number.isFinite(parsed) ? parsed : Number(now);
  return new Date(Number.isFinite(at) ? at : Date.now()).toISOString();
}

/** 思考用时归一：0–1 小时，非法为 0。 */
export function normalizeThinkingMs(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_THINKING_MS, n);
}

function newConsoleId(now) {
  return `cc-${new Date(Number(now) || Date.now()).getTime().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function safeId(value) {
  return String(value ?? '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 80);
}

/** P56-R5：来源/设备/客户端标识只收安全 token（长度 ≤max、无控制字符、无首尾空白）；不合法一律空。 */
const CONSOLE_SOURCES = Object.freeze(['console', 'mobile']);

function safeToken(value, max) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

/** P56-R6a：图片元数据白名单（与协议 §11、store 的 MIME_BY_EXT 一致）。 */
export const CONSOLE_IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
/**
 * 单张图片上限。P57-R12：手机端默认 20MB、硬顶 24MB（`mobile.imageMaxBytes`），
 * 这里按**硬顶**收口；默认 20MB 由网关/存储层的 config 先挡住。
 */
export const CONSOLE_IMAGE_MAX_BYTES = 24 * 1024 * 1024;

/**
 * P65-R8：文件消息元数据白名单。只留 `{id,mime,bytes,name}`——**路径/base64 一律丢掉**。
 * 文件名去目录、去控制字符、按码点截 120；`../`、绝对路径、空名一律判非法（记录照写，只是没有 file 键）。
 */
export const CONSOLE_FILE_MIMES = Object.freeze([
  'application/pdf', 'text/plain', 'text/markdown', 'application/zip', 'application/x-zip-compressed',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/x-m4a',
]);
export const CONSOLE_FILE_MAX_BYTES = 20 * 1024 * 1024;

export function normalizeConsoleFileName(value) {
  const raw = String(value ?? '').replace(/\\/g, '/');
  const base = raw.split('/').filter(Boolean).pop() || '';
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || clean === '.' || clean === '..' || clean.startsWith('.')) return '';
  if (/[:*?"<>|]/.test(clean)) return '';
  return Array.from(clean).slice(0, 120).join('');
}

export function normalizeConsoleFile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = safeToken(value.id, 64);
  // 文件 id 是服务端生成的 opaque token（与图片 id 同一字母表）；带 / . \ 的一律拒绝。
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) return null;
  const mime = String(value.mime ?? '').trim().toLowerCase();
  const bytes = Math.round(Number(value.bytes));
  const name = normalizeConsoleFileName(value.name);
  if (!CONSOLE_FILE_MIMES.includes(mime)) return null;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > CONSOLE_FILE_MAX_BYTES) return null;
  return { id, mime, bytes, name: name || '文件' };
}


/**
 * P56-R6a：图片元数据归一。只保留 `{id,mime,bytes}`——**路径/base64 一律丢掉**。
 * 缺省或非法都返回 null（记录照写，只是没有 image 键）。
 */
export function normalizeConsoleImage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const id = safeToken(value.id, 64);
  const mime = String(value.mime ?? '').trim().toLowerCase();
  const bytes = Math.round(Number(value.bytes));
  if (!id || !CONSOLE_IMAGE_MIMES.includes(mime)) return null;
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > CONSOLE_IMAGE_MAX_BYTES) return null;
  return { id, mime, bytes };
}

/**
 * 归一一条控制台记录；非法（角色不对/正文为空）返回 null。
 * @param {object} raw
 * @param {{now?:number, ownerQQ?:string, groupIds?:string[]}} [options]
 */
export function normalizeConsoleRecord(raw = {}, { now = Date.now(), ownerQQ = '', groupIds = [] } = {}) {
  const role = String(raw?.role ?? '') === 'assistant' ? 'assistant' : String(raw?.role ?? '') === 'owner' ? 'owner' : '';
  if (!role) return null;
  const maskOpts = { ownerQQ, groupIds };
  const text = truncateConsoleText(maskConsoleText(raw?.text, maskOpts), CONSOLE_MAX_TEXT, TEXT_TRUNCATED).trim();
  if (!text) return null;
  const thinking = truncateConsoleText(maskConsoleText(raw?.thinking, maskOpts), CONSOLE_MAX_THINKING, THINKING_TRUNCATED).trim();
  // P56-R5：可选来源字段。缺省/非法 → 不写字段（电脑控制台的记录形状保持 P46 原样）。
  const source = CONSOLE_SOURCES.includes(String(raw?.source ?? '')) ? String(raw.source) : '';
  const deviceId = safeToken(raw?.deviceId, 64);
  const clientId = safeToken(raw?.clientId, 64);
  // P58-R13：记录归属角色（只 id；旧记录没有这个字段 = 当时当前角色）。
  const characterId = safeToken(raw?.characterId, 80);
  // P56-R6a：只留图片元数据；path/base64 在这里就被丢掉，绝不进 console-log。
  const image = normalizeConsoleImage(raw?.image);
  // P65-R8：文件也只留元数据（id/mime/bytes/name），路径不进记录。
  const file = normalizeConsoleFile(raw?.file);
  return {
    v: 1,
    id: safeId(raw?.id) || newConsoleId(now),
    at: normalizeConsoleAt(raw?.at, now),
    role,
    text,
    thinking,
    thinkingMs: normalizeThinkingMs(raw?.thinkingMs),
    callId: safeId(raw?.callId),
    asThought: raw?.asThought === true,
    ...(source ? { source } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(characterId ? { characterId } : {}),
    ...(image ? { image } : {}),
    ...(file ? { file } : {}),
  };
}

/** 去重键：优先 callId；没有就 id。 */
export function consoleDedupeKey(record) {
  const callId = String(record?.callId ?? '').trim();
  if (callId) return `call:${callId}`;
  const id = String(record?.id ?? '').trim();
  return id ? `id:${id}` : '';
}

/**
 * 从 `assistant/message.data.stream` 算思考用时：
 * reasoning-chunks.time0 → 同 index 的 chunk.block-end.time。
 * 拿不到 stream 或时间时返回 0（UI 显示“已深度思考”但不带秒数）。
 */
export function consoleThinkingMs(data) {
  const stream = Array.isArray(data?.stream) ? data.stream : [];
  const start = stream.find((item) => item?.type === 'reasoning-chunks' && Number.isFinite(item?.time0));
  if (!start) return 0;
  const index = Number.isFinite(start.index) ? start.index : 0;
  const end = stream.find((item) => item?.type === 'chunk'
    && item?.chunk?.type === 'block-end'
    && (Number.isFinite(item?.chunk?.index) ? item.chunk.index === index : item?.chunk?.block?.type === 'reasoning'));
  const endAt = Number(end?.time);
  const startAt = Number(start.time0);
  if (!Number.isFinite(endAt) || !Number.isFinite(startAt) || endAt <= startAt) return 0;
  return normalizeThinkingMs(endAt - startAt);
}

/** 页面条数：默认 80，夹在 10–200。 */
export function readConsoleLimit(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return CONSOLE_DEFAULT_LIMIT;
  return Math.max(10, Math.min(CONSOLE_MAX_LIMIT, n));
}
