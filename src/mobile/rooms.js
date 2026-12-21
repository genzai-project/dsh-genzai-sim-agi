/**
 * @file src/mobile/rooms.js
 * @role P56-R3 房间/我的设备/在线/游标/去重/消息形状（纯逻辑，不读盘、不联网）。
 * @exports ROOM_SELF_ID, ROOM_MEMBER_LIMIT, MESSAGE_MAX_CHARS, MESSAGE_IMAGE_MIMES,
 *          roomIdFor, buildRoom, setCursor, cursorFor, appendRoomMessage, roomSummary,
 *          messageShape, createMessageIndex
 * @depends ./crypto.js（sha256/hex/utf8）, ./protocol.js（errorOf）
 * @note 第一代“一个当前角色 + 已配对设备 = 一个房间”。房间里的**我的设备**只含设备 id/名称/在线/
 *       最后在线，绝不把 ed25519Pub、UA、IP、路径放进房间对象。
 *       消息正文保留换行；所有元数据（id/deviceId/clientId/mime）都必须无控制字符。
 * @ai 改这里前：① 消息形状新增字段要同步 protocol.md §8 与 R5 的 console 记录；
 *     ② 去重靠（记录 id）和（deviceId, clientId）两条，缺一条就会重复投递；
 *     ③ 游标按设备隔离，不能共用一把“全局已读”。
 */

import { hex, sha256, utf8 } from './crypto.js';
import { errorOf } from './protocol.js';

export const ROOM_SELF_ID = 'her';
export const ROOM_MEMBER_LIMIT = 32;
export const MESSAGE_MAX_CHARS = 4000;
export const MESSAGE_IMAGE_MIMES = Object.freeze(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
// P57-R12：图片元数据上限 = 服务端明文硬顶 24MB（默认 20MB 由 config 管）。
const IMAGE_MAX_BYTES = 24 * 1024 * 1024;
const MESSAGE_ID_MAX = 128;
const DEVICE_ID_MAX = 64;
const CLIENT_ID_MAX = 64;

function fail(code, error, hint) {
  return errorOf(code, { error, hint });
}

function safeToken(value, max) {
  const text = String(value ?? '').trim();
  if (!text || text.length > max) return '';
  if (/[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function codepoints(text) {
  return Array.from(String(text ?? ''));
}

/**
 * 房间 id 由角色 id 派生（没有 id 时用名称），稳定、不可猜、不含中文/控制字符。
 * 角色改名但 id 不变 → 房间不变；换角色 → 新房间。
 */
export function roomIdFor(character) {
  const id = String(character?.id ?? '').trim();
  const name = String(character?.name ?? '').trim();
  const key = id ? `id:${id}` : (name ? `name:${name}` : 'unknown');
  return `room-${hex(sha256(utf8(key))).slice(0, 16)}`;
}

function isVisibleDevice(device) {
  if (!device || typeof device !== 'object') return false;
  if (Number(device.revokedAt) > 0) return false;
  if (String(device.state ?? 'active') === 'pending') return false;
  return Boolean(safeToken(device.id, DEVICE_ID_MAX));
}

/**
 * 构造房间快照。
 * @param {{character:{id?:string,name?:string}, devices?:object[], online?:string[],
 *   cursors?:object, selfOnline?:boolean, lastMessageId?:string, now?:number}} input
 */
export function buildRoom({ character, devices = [], online = [], cursors = {}, selfOnline = false, lastMessageId = '', now = Date.now() } = {}) {
  const chId = String(character?.id ?? '').trim();
  const chName = String(character?.name ?? '').trim();
  if (!chId && !chName) return fail('MOBILE_STATE_CONFLICT', '没有当前角色', '先在电脑端选一个角色');
  const onlineSet = new Set((Array.isArray(online) ? online : []).map((id) => String(id ?? '')).filter(Boolean));
  const members = [];
  const seen = new Set();
  for (const device of Array.isArray(devices) ? devices : []) {
    if (!isVisibleDevice(device)) continue;
    const id = safeToken(device.id, DEVICE_ID_MAX);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    members.push({
      id,
      kind: 'device',
      name: String(device.name ?? '').trim().slice(0, 40) || '手机',
      online: onlineSet.has(id),
      lastSeenAt: String(device.lastSeenAt ?? '').slice(0, 40),
    });
    if (members.length >= ROOM_MEMBER_LIMIT) break;
  }
  members.push({
    id: ROOM_SELF_ID,
    kind: 'self',
    name: chName || 'ta',
    online: selfOnline === true,
    lastSeenAt: '',
  });
  const safeCursors = {};
  for (const member of members) {
    const value = safeToken(cursors?.[member.id], MESSAGE_ID_MAX);
    if (value) safeCursors[member.id] = value;
  }
  const at = Number(now);
  return {
    ok: true,
    room: {
      id: roomIdFor({ id: chId, name: chName }),
      character: { id: chId, name: chName || 'ta' },
      members,
      online: members.filter((member) => member.online).map((member) => member.id),
      cursors: safeCursors,
      lastMessageId: safeToken(lastMessageId, MESSAGE_ID_MAX),
      memberCount: members.length,
      onlineCount: members.filter((member) => member.online).length,
      updatedAt: new Date(Number.isFinite(at) && at > 0 ? at : Date.now()).toISOString(),
    },
  };
}

/** 设置某台设备的已读游标（返回新房间，不改入参）。设备不在房间里 → MOBILE_DEVICE_UNKNOWN。 */
export function setCursor(room, deviceId, lastMessageId) {
  const id = safeToken(deviceId, DEVICE_ID_MAX);
  const member = Array.isArray(room?.members) ? room.members.find((item) => item.id === id && item.kind === 'device') : null;
  if (!member) return fail('MOBILE_DEVICE_UNKNOWN', '这台设备不在房间里', '刷新设备列表再试');
  const cursor = safeToken(lastMessageId, MESSAGE_ID_MAX);
  return {
    ok: true,
    room: { ...room, cursors: { ...(room.cursors ?? {}), [id]: cursor } },
  };
}

/** 取某台设备的游标（没有就是空字符串）。 */
export function cursorFor(room, deviceId) {
  const id = String(deviceId ?? '');
  return safeToken(room?.cursors?.[id], MESSAGE_ID_MAX);
}

/** 房间最后一条消息前进（返回新房间）。 */
export function appendRoomMessage(room, message) {
  const id = safeToken(message?.id, MESSAGE_ID_MAX);
  if (!id) return fail('MOBILE_ENVELOPE_MALFORMED', '消息缺少 id', '重连一次');
  return { ok: true, room: { ...room, lastMessageId: id } };
}

/** 给电脑端/手机端状态用的安全摘要（不含任何密钥/路径/UA/IP）。 */
export function roomSummary(room) {
  if (!room || typeof room !== 'object') return null;
  return {
    id: String(room.id ?? ''),
    character: { id: String(room.character?.id ?? ''), name: String(room.character?.name ?? '') },
    members: (Array.isArray(room.members) ? room.members : []).map((member) => ({
      id: String(member.id ?? ''),
      kind: member.kind === 'self' ? 'self' : 'device',
      name: String(member.name ?? ''),
      online: member.online === true,
      lastSeenAt: String(member.lastSeenAt ?? ''),
    })),
    online: Array.isArray(room.online) ? room.online.map(String) : [],
    lastMessageId: String(room.lastMessageId ?? ''),
    memberCount: Number(room.memberCount) || 0,
    onlineCount: Number(room.onlineCount) || 0,
    updatedAt: String(room.updatedAt ?? ''),
  };
}

function normalizeImage(image) {
  if (image === undefined || image === null) return { ok: true, image: null };
  if (typeof image !== 'object' || Array.isArray(image)) {
    return fail('MOBILE_UPLOAD_TYPE', '图片信息不对', '重新发一次');
  }
  const id = safeToken(image.id, 64);
  if (!id) return fail('MOBILE_UPLOAD_TYPE', '图片 id 不对', '重新发一次');
  const mime = String(image.mime ?? '').trim().toLowerCase();
  if (!MESSAGE_IMAGE_MIMES.includes(mime)) {
    return fail('MOBILE_UPLOAD_TYPE', '图片类型不支持', '只支持 jpg/png/webp/gif');
  }
  const bytes = Number(image.bytes);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) {
    return fail('MOBILE_UPLOAD_TOO_LARGE', '图片大小不对', '换一张小一点的图片');
  }
  if (bytes > IMAGE_MAX_BYTES) {
    return fail('MOBILE_UPLOAD_TOO_LARGE', '图片太大', '换一张小一点的图片');
  }
  return { ok: true, image: { id, mime, bytes } };
}

/**
 * 记录 → 手机端消息形状（白名单字段）。
 * 丢弃 IP/UA/路径等不在协议里的字段；正文按 4000 码点截断并标 truncated。
 */
export function messageShape(input = {}) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const id = safeToken(src.id, MESSAGE_ID_MAX);
  if (!id) return fail('MOBILE_ENVELOPE_MALFORMED', '消息缺少 id', '重连一次');
  const role = String(src.role ?? 'assistant').trim();
  if (role !== 'owner' && role !== 'assistant') {
    return fail('MOBILE_ENVELOPE_MALFORMED', '消息角色不对', '重连一次');
  }
  const source = String(src.source ?? 'console').trim();
  if (source !== 'console' && source !== 'mobile') {
    return fail('MOBILE_ENVELOPE_MALFORMED', '消息来源不对', '重连一次');
  }
  const deviceId = safeToken(src.deviceId, DEVICE_ID_MAX);
  if (source === 'mobile' && !deviceId) {
    return fail('MOBILE_DEVICE_UNKNOWN', '手机消息缺少设备 id', '重新配对');
  }
  const clientId = safeToken(src.clientId, CLIENT_ID_MAX);
  const points = codepoints(String(src.text ?? '').replace(/\u0000/g, ''));
  const truncated = points.length > MESSAGE_MAX_CHARS;
  const text = truncated ? points.slice(0, MESSAGE_MAX_CHARS).join('') : points.join('');
  const image = normalizeImage(src.image);
  if (!image.ok) return image;
  let at = '';
  if (typeof src.at === 'number' && Number.isFinite(src.at)) at = new Date(src.at).toISOString();
  else if (typeof src.at === 'string') at = src.at.slice(0, 40);
  const thinkingMs = Number(src.thinkingMs);
  const message = {
    id,
    role,
    text,
    at,
    source,
    truncated,
  };
  if (deviceId) message.deviceId = deviceId;
  if (clientId) message.clientId = clientId;
  if (image.image) message.image = image.image;
  if (Number.isFinite(thinkingMs) && thinkingMs >= 0) message.thinkingMs = Math.round(thinkingMs);
  return { ok: true, message };
}

function clientKey(deviceId, clientId) {
  return `${deviceId}\u0000${clientId}`;
}

/**
 * 有界去重索引：记录 id 一份、`(deviceId, clientId)` 一份，各保留最近 limit 条。
 * 同一个 clientId 在不同设备上互不影响（每台手机各自重试）。
 */
export function createMessageIndex({ limit = 512 } = {}) {
  const max = Math.max(1, Math.trunc(Number(limit)) || 512);
  const records = new Map();
  const clients = new Map();

  function touch(map, key) {
    if (map.has(key)) map.delete(key);
    map.set(key, true);
    while (map.size > max) map.delete(map.keys().next().value);
  }

  function hasRecord(id) {
    return Boolean(id) && records.has(String(id));
  }

  function hasClient(deviceId, clientId) {
    if (!deviceId || !clientId) return false;
    return clients.has(clientKey(String(deviceId), String(clientId)));
  }

  function remember(message) {
    const id = safeToken(message?.id, MESSAGE_ID_MAX);
    const deviceId = safeToken(message?.deviceId, DEVICE_ID_MAX);
    const clientId = safeToken(message?.clientId, CLIENT_ID_MAX);
    let reason = '';
    if (id && records.has(id)) reason = 'record';
    else if (deviceId && clientId && clients.has(clientKey(deviceId, clientId))) reason = 'client';
    if (reason) return { ok: true, duplicate: true, reason };
    if (id) touch(records, id);
    if (deviceId && clientId) touch(clients, clientKey(deviceId, clientId));
    return { ok: true, duplicate: false, reason: '' };
  }

  function reset() {
    records.clear();
    clients.clear();
  }

  return {
    remember,
    hasRecord,
    hasClient,
    reset,
    size: () => ({ records: records.size, clients: clients.size }),
    limit: max,
  };
}
