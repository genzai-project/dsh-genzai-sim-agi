/**
 * @file lib/mobile-groups.js
 * @role P59-R15/R16 群聊宿主：`data/mobile/groups.json`（房间/设置，原子写 + 备份）、
 *       `data/mobile/groups/<roomId>/messages.jsonl`（512KB 轮转、保留 90 天、追加写）、
 *       审计 `data/mobile/groups/audit.jsonl`（只记动作/拒因/条数，不记正文路径令牌）。
 *       同时是手机网关 `group.*` 动作与桌面 `/mobile-groups` 接口的唯一实现。
 *       P62-R10：房间对象加 `topic`（当前话题，30 分钟 TTL），主人/角色发言时更新并
 *       合并保存（同一话题 30 秒内只落一次盘）；投递块先给「当前话题」再给最近 3 条，
 *       无话题时保留最近 5 条兜底；群消息进短时记忆 `group:<roomId>` 的行为不变。
 * @exports createMobileGroupsService, GROUPS_FILE, GROUPS_DIR, GROUPS_BACKUP_KEEP,
 *          MESSAGE_ROTATE_BYTES, MESSAGE_RETAIN_MS, SYNC_LIMIT_DEFAULT, SYNC_LIMIT_MAX, TOPIC_SAVE_MS
 * @depends node:fs/node:path/node:crypto, ../../../src/mobile/groups.js
 * @note 纯判定全在 src/mobile/groups.js（桥接也 import 同一份），这里只做「读 → 判 → 写 → 审计」。
 *       首次写入才创建 `data/mobile/groups*`；构造服务不碰盘。
 *       群消息**不写**私聊 console-log；私聊路径与 R15 之前逐字一致。
 *       话题只存 `{text, by, mentioned, at, messageId}`；审计只记动作/code/条数，不含正文。
 * @ai 改这里前：① 所有写文件必须原子（临时文件 + rename），groups.json 写前备份到
 *     `<数据根>/backups/`（最多 10 份）；② 消息只用 messageShape、话题只用 normalizeTopic
 *     白名单字段，绝不加路径/令牌/思考；③ 发言被拒要同时写审计并把 code 原样返回（让工具同步失败）；
 *     ④ roomId 必须先过 `[A-Za-z0-9_-]{1,64}` 才能拼路径；⑤ 投递失败只记审计，不影响
 *     主人消息落盘；⑥ 群消息进短时记忆用 key=`group:<roomId>`、scene='群聊'，不能因话题少写/漏写。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_ROOM_ID,
  DEFAULT_ROOM_NAME,
  GROUP_FILE_MAX_BYTES,
  GROUP_FILE_MIMES,
  GROUP_IMAGE_MIMES,
  GROUP_MAX_MEMBERS,
  GROUP_OWNER_ID,
  GROUP_SETTING_RANGES,
  GROUP_TOPIC_MAX_CHARS,
  GROUP_TOPIC_TTL_MS,
  GROUP_VERSION,
  buildDefaultRoom,
  evaluateChain,
  evaluateDispatch,
  evaluateSpeech,
  isMember,
  memberRows,
  messageShape,
  normalizeRoomId,
  normalizeRoomSettings,
  normalizeTopic,
  noteDispatch,
  noteSpeech,
  noteTopic,
  publicRoom,
  sanitizeRoomName,
  topicLine,
  topicOf,
} from '../../../src/mobile/groups.js';
import { createChatPolicyRuntime } from '../../../src/conversation/chat-policy-runtime.js';
import { mobileGroupPolicyKey, birthChatPolicy, birthGroupPolicyState, applyPolicyMessage } from '../../../src/role-runtime/chat-policy.js';

export const GROUPS_FILE = 'groups.json';
export const GROUPS_DIR = 'groups';
export const GROUPS_BACKUP_PREFIX = 'mobile-groups';
export const GROUPS_BACKUP_KEEP = 10;
export const MESSAGE_ROTATE_BYTES = 512 * 1024;
export const MESSAGE_RETAIN_MS = 90 * 24 * 60 * 60 * 1000;
export const AUDIT_MAX_BYTES = 1024 * 1024;
export const SYNC_LIMIT_DEFAULT = 50;
export const SYNC_LIMIT_MAX = 200;
export const OWNER_MAX_TEXT = 4000;
export const GROUPS_MAX_ROOMS = 20;
/** 同一话题的 at/messageId/mentioned 更新最多每 30 秒合并落盘一次，避免每条消息重写 groups.json。 */
export const TOPIC_SAVE_MS = 30_000;
const DOC_MAX_BYTES = 1024 * 1024;
const MESSAGE_ID_MAX = 80;
const MEMORY_SCENE = '群聊';
const PURGE_INTERVAL_MS = 60 * 60 * 1000;

const STATUS_OF = Object.freeze({
  GROUP_DATA: 500,
  GROUP_DISABLED: 403,
  GROUP_NOT_MEMBER: 403,
  GROUP_RATE_LIMIT: 429,
  GROUP_CHARACTER_SILENT: 409,
  GROUP_TOO_LONG: 400,
  GROUP_MESSAGE_INVALID: 400,
  GROUP_ROOM_NOT_FOUND: 404,
  GROUP_ROOM_INVALID: 400,
  GROUP_SETTINGS: 400,
  GROUP_WRITE: 500,
  GROUP_ACTION: 400,
  GROUP_CONFIRM_REQUIRED: 400,
  GROUP_LIMIT: 409,
});

function statusOf(code) {
  return STATUS_OF[code] || 400;
}

function fail(code, error, hint = '', extra = {}) {
  return { ok: false, code, status: statusOf(code), error: String(error ?? ''), hint: String(hint ?? ''), ...extra };
}

function isoOf(value, fallback = Date.now()) {
  const n = Number.isFinite(Number(value)) ? Number(value) : Date.parse(String(value ?? ''));
  return new Date(Number.isFinite(n) && n > 0 ? n : fallback).toISOString();
}

function countLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).length; } catch { return 0; }
}

/** P65-R10：单行可选字段（群备注 / 我在本群昵称）——压控制字符/空白、按码点截断。 */
function oneLine(value, max) {
  return Array.from(String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
    .slice(0, Math.max(0, Number(max) || 0)).join('');
}

function readTail(file, maxBytes) {
  try {
    const stat = fs.statSync(file);
    const start = Math.max(0, stat.size - Math.max(1, Number(maxBytes) || 0));
    const length = stat.size - start;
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

/** 原子写（唯一临时文件 + rename；Windows 上 rename 偶发被占用时短暂重试）。 */
function writeFileAtomic(target, data) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
    let lastError;
    for (let i = 0; i < 5; i += 1) {
      try { fs.renameSync(tmp, target); return; } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) break;
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (i + 1)); } catch {}
      }
    }
    throw lastError ?? new Error('rename 失败');
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

/**
 * @param {{dataRoot:string, listCharacters?:Function, characterPaths?:Function,
 *   fleetSnapshot?:Function, profiles?:object, appendShortTerm?:Function,
 *   deliverConsole?:Function, appendConsoleMessage?:Function, markConsoleConsumed?:Function,
 *   isCharacterOnline?:Function, onGroupRecord?:Function, pluginLog?:Function,
 *   now?:Function}} [deps]
 *   `dataRoot` 是**数据根**（构造时不创建任何目录）。
 */
export function createMobileGroupsService(deps = {}) {
  const dataRoot = String(deps.dataRoot ?? '').trim();
  if (!dataRoot) throw new TypeError('createMobileGroupsService 需要 dataRoot');
  const root = path.resolve(dataRoot);
  const mobileDir = path.join(root, 'mobile');
  const groupsFile = path.join(mobileDir, GROUPS_FILE);
  const groupsDir = path.join(mobileDir, GROUPS_DIR);
  const auditFile = path.join(groupsDir, 'audit.jsonl');
  const backupDir = path.join(root, 'backups');

  const listCharacters = typeof deps.listCharacters === 'function' ? deps.listCharacters : () => [];
  const characterPaths = typeof deps.characterPaths === 'function' ? deps.characterPaths : null;
  const fleetSnapshot = typeof deps.fleetSnapshot === 'function' ? deps.fleetSnapshot : null;
  const profiles = deps.profiles ?? null;
  const appendShortTerm = typeof deps.appendShortTerm === 'function' ? deps.appendShortTerm : null;
  const deliverConsole = typeof deps.deliverConsole === 'function' ? deps.deliverConsole : null;
  const appendConsoleMessage = typeof deps.appendConsoleMessage === 'function' ? deps.appendConsoleMessage : null;
  const markConsoleConsumed = typeof deps.markConsoleConsumed === 'function' ? deps.markConsoleConsumed : null;
  const isCharacterOnline = typeof deps.isCharacterOnline === 'function' ? deps.isCharacterOnline : () => true;
  const onGroupRecord = typeof deps.onGroupRecord === 'function' ? deps.onGroupRecord : null;
  // P65-R9：手机群发图/文件时，由宿主注入「按 opaque id 在 uploads 里找文件」的解析器。
  const resolveUpload = typeof deps.resolveUpload === 'function' ? deps.resolveUpload : null;
  const pluginLog = typeof deps.pluginLog === 'function' ? deps.pluginLog : () => {};
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  // P74-S6 R17：逐角色群策略（<角色>/subsystems/chat-policies.json）；手机加密 actionHandler 是主人控制面，可读写。
  const chatPolicyRuntime = deps.chatPolicyRuntime || createChatPolicyRuntime({ now: () => now(), log: (m) => pluginLog(m) });
  // R18：生产装配注入 chatPolicyRuntime 即启用逐成员/房间策略路由（默认 called；@/引用/主人称呼暗号立即投递，online 按批）。
  // 旧单测未注入时保持旧「每个成员都投」兼容；生产装配见 lib/index.js（始终注入）。
  const policyRoutingOn = Boolean(deps.chatPolicyRuntime);
  const isSleeping = typeof deps.isSleeping === 'function' ? deps.isSleeping : () => false;

  /** 进程内速率/投递状态：`${roomId}\0${characterId}` → { replies } / { dispatches }。 */
  const speechState = new Map();
  const dispatchState = new Map();
  /** 最近一次投递给某个角色的消息（R16 互聊链的 replyTo/chainDepth 来源）。 */
  const lastDispatch = new Map();
  /** P62-R10：房间当前话题的内存真值（`null` = 明确定为无话题）；落盘按 TOPIC_SAVE_MS 合并。 */
  const topicCache = new Map();
  const topicSavedAt = new Map();
  /** 已落盘的工具 callId（同一 tool/result 重复提交不重复写群消息）。 */
  const groupCallLog = new Map();
  const lastPurgeAt = new Map();
  /**
   * P59-R17：手机 `group.send` 幂等（device+clientId，10 分钟窗口）。
   * 同一部手机重发/网络重试只落一条；不同设备用同一 clientId 不互相吞。
   * 只在进程内存里（重启清零，不影响已落盘消息）。
   */
  const SEND_IDEMPOTENCY_MS = 10 * 60 * 1000;
  const sendIdempotency = new Map();

  function nowMs() {
    const n = Number(now());
    return Number.isFinite(n) && n > 0 ? n : Date.now();
  }

  function roomDir(roomId) {
    const id = normalizeRoomId(roomId);
    if (!id) return '';
    return path.join(groupsDir, id);
  }

  function messagesFile(roomId) {
    const dir = roomDir(roomId);
    return dir ? path.join(dir, 'messages.jsonl') : '';
  }

  // ── P65-R18-fix7：群头像（≤1MB，jpg/png/webp；只写 groups/<roomId>/avatar.<ext>）──
  const GROUP_AVATAR_MAX_BYTES = 1024 * 1024;
  const GROUP_AVATAR_MIMES = Object.freeze({ png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' });
  const GROUP_AVATAR_EXTS = Object.freeze(['png', 'jpg', 'webp']);

  function isInsideDir(root, target) {
    const base = path.resolve(String(root || ''));
    const full = path.resolve(String(target || ''));
    const rel = path.relative(base, full);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
  }

  function avatarCandidates(roomId) {
    const dir = roomDir(roomId);
    return dir ? GROUP_AVATAR_EXTS.map((ext) => path.join(dir, `avatar.${ext}`)) : [];
  }

  /** 删掉本群所有 avatar.<ext>（keep 指定的保留）；只碰固定文件名。 */
  function purgeAvatars(roomId, keep = '') {
    for (const file of avatarCandidates(roomId)) {
      if (keep && path.resolve(file) === path.resolve(keep)) continue;
      try { fs.rmSync(file, { force: true }); } catch {}
    }
  }

  function avatarMagicOk(ext, bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 12) return false;
    if (ext === 'png') return bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
    if (ext === 'jpg') return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    if (ext === 'webp') return bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
    return false;
  }

  /** data URL → {ext, bytes}；只认 jpg/png/webp、≤1MB、魔数一致。 */
  function decodeAvatarDataUrl(image) {
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(image ?? '').trim());
    if (!match) return fail('GROUP_AVATAR_TYPE', '群头像只支持 jpg/png/webp', '换一张图片');
    const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
    let bytes;
    try { bytes = Buffer.from(match[2], 'base64'); } catch { return fail('GROUP_AVATAR_TYPE', '这张图片读不出来', '换一张图片'); }
    if (!bytes.length) return fail('GROUP_AVATAR_TYPE', '这张图片是空的', '换一张图片');
    if (bytes.length > GROUP_AVATAR_MAX_BYTES) return fail('GROUP_AVATAR_TOO_LARGE', '群头像最大 1MB', '换一张小一点的');
    if (!avatarMagicOk(ext, bytes)) return fail('GROUP_AVATAR_TYPE', '这张图片读不出来', '换一张图片');
    return { ok: true, ext, bytes };
  }

  /** 给网关 `/m/group-avatar/<roomId>` 用的只读解析（文件/类型/大小/哈希，不含目录）。 */
  function readAvatar(roomId) {
    const id = normalizeRoomId(roomId);
    if (!id) return fail('GROUP_ROOM_INVALID', '群 id 不对', '');
    for (const file of avatarCandidates(id)) {
      let stat;
      try { stat = fs.lstatSync(file); } catch { continue; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > GROUP_AVATAR_MAX_BYTES) continue;
      let real;
      try { real = fs.realpathSync(file); } catch { continue; }
      if (!isInsideDir(groupsDir, real)) continue;
      const ext = path.extname(real).slice(1).toLowerCase();
      const mime = GROUP_AVATAR_MIMES[ext];
      if (!mime) continue;
      let sha256 = '';
      try { sha256 = crypto.createHash('sha256').update(fs.readFileSync(real)).digest('hex'); } catch { continue; }
      return { ok: true, file: real, mime, size: stat.size, sha256 };
    }
    return fail('GROUP_AVATAR_NOT_FOUND', '这个群还没有头像', '在群设置里换一张');
  }

  /** 保存群头像：写盘 + 版本号（sha256 前 16 位）+ 审计；不动其它群/文件。 */
  function saveAvatar({ roomId = '', image = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const room = findRoom(read.doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const parsed = decodeAvatarDataUrl(image);
    if (!parsed.ok) return parsed;
    const dir = roomDir(room.id);
    const file = path.join(dir, `avatar.${parsed.ext}`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = path.join(dir, `.avatar.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, parsed.bytes);
      fs.renameSync(tmp, file);
    } catch {
      return fail('GROUP_AVATAR_WRITE', '群头像没保存下来', '检查数据目录是否可写、磁盘空间是否足够');
    }
    purgeAvatars(room.id, file);
    const version = crypto.createHash('sha256').update(parsed.bytes).digest('hex').slice(0, 16);
    const index = read.doc.rooms.findIndex((item) => item.id === room.id);
    read.doc.rooms[index] = touchRoom({ ...room, avatarVersion: version });
    const written = writeDoc(read.doc);
    if (!written.ok) return written;
    audit({ action: 'room-avatar', roomId: room.id, code: 'save' });
    return { ok: true, room: publicOf(written.doc.rooms[index], written.doc) };
  }

  /** 移除群头像（只删固定文件 + 清版本号）。 */
  function removeAvatar({ roomId = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const room = findRoom(read.doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    purgeAvatars(room.id);
    const index = read.doc.rooms.findIndex((item) => item.id === room.id);
    read.doc.rooms[index] = touchRoom({ ...room, avatarVersion: '' });
    const written = writeDoc(read.doc);
    if (!written.ok) return written;
    audit({ action: 'room-avatar', roomId: room.id, code: 'remove' });
    return { ok: true, room: publicOf(written.doc.rooms[index], written.doc) };
  }

  function stateKey(roomId, characterId) {
    return `${roomId}\u0000${String(characterId ?? '')}`;
  }

  function log(message) {
    try { pluginLog(`[mobile-groups] ${message}`); } catch {}
  }

  // ── 审计 ────────────────────────────────────────────────────────────────
  function audit(event = {}) {
    const safe = {
      at: isoOf(nowMs()),
      action: String(event.action ?? '').slice(0, 40),
      roomId: normalizeRoomId(event.roomId) || '',
      characterId: String(event.characterId ?? '').slice(0, 80),
      code: String(event.code ?? '').slice(0, 40),
      reason: String(event.reason ?? '').slice(0, 200),
      mode: String(event.mode ?? '').slice(0, 20),
      count: Number.isFinite(Number(event.count)) ? Number(event.count) : 0,
    };
    try {
      fs.mkdirSync(groupsDir, { recursive: true });
      try {
        const stat = fs.statSync(auditFile);
        if (stat.size > AUDIT_MAX_BYTES) {
          try { fs.rmSync(`${auditFile}.1`, { force: true }); } catch {}
          fs.renameSync(auditFile, `${auditFile}.1`);
        }
      } catch {}
      fs.appendFileSync(auditFile, `${JSON.stringify(safe)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
  }

  function auditTail({ limit = 50 } = {}) {
    const n = Math.max(1, Math.min(200, Math.round(Number(limit) || 50)));
    const rows = [...parseJsonl(readTail(`${auditFile}.1`, AUDIT_MAX_BYTES)), ...parseJsonl(readTail(auditFile, AUDIT_MAX_BYTES))];
    return { ok: true, entries: rows.slice(-n), count: rows.length };
  }

  // ── groups.json 读写 ────────────────────────────────────────────────────
  function normalizeDoc(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const enabled = src.enabled !== false;
    const rooms = [];
    for (const item of Array.isArray(src.rooms) ? src.rooms : []) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = normalizeRoomId(item.id);
      if (!id || rooms.some((room) => room.id === id)) continue;
      const members = [];
      for (const rawMember of Array.isArray(item.members) ? item.members : []) {
        const memberId = String(rawMember ?? '').trim().slice(0, 80);
        if (!memberId || members.includes(memberId)) continue;
        members.push(memberId);
        if (members.length >= GROUP_MAX_MEMBERS) break;
      }
      rooms.push({
        id,
        name: sanitizeRoomName(item.name) || (id === DEFAULT_ROOM_ID ? DEFAULT_ROOM_NAME : '群聊'),
        ownerId: String(item.ownerId ?? GROUP_OWNER_ID).slice(0, 80) || GROUP_OWNER_ID,
        members,
        settings: normalizeRoomSettings(item.settings),
        // P65-R10：新字段默认空串；旧 groups.json 没有这两项也能读（写回时保留）。
        alias: oneLine(item.alias, 20),
        remark: oneLine(item.remark, 30),
        // P65-R18-fix7：群头像版本（空 = 没有头像；旧数据读时补空串）。
        avatarVersion: oneLine(item.avatarVersion, 64),
        createdAt: isoOf(item.createdAt, nowMs()),
        updatedAt: isoOf(item.updatedAt, nowMs()),
        topic: normalizeTopic(item.topic) || null,
      });
    }
    // 内存里的最新话题优先于文件（同一话题的更新可能还没到落盘节流点）。
    for (const room of rooms) {
      if (!topicCache.has(room.id)) continue;
      const cached = normalizeTopic(topicCache.get(room.id));
      if (cached) room.topic = cached;
      else delete room.topic;
    }
    return { version: GROUP_VERSION, enabled, rooms };
  }

  function readDoc() {
    let stat;
    try { stat = fs.lstatSync(groupsFile); } catch {
      return { ok: true, exists: false, doc: { version: GROUP_VERSION, enabled: true, rooms: [] } };
    }
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > DOC_MAX_BYTES) {
      return fail('GROUP_DATA', '群聊数据读不出来', '到电脑端重新打开一次群聊；文件不会被自动删除');
    }
    let raw;
    try { raw = JSON.parse(fs.readFileSync(groupsFile, 'utf8')); } catch {
      return fail('GROUP_DATA', '群聊数据不是合法 JSON', '到电脑端重新打开一次群聊；文件不会被自动删除');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('GROUP_DATA', '群聊数据格式不对', '到电脑端重新打开一次群聊；文件不会被自动删除');
    }
    return { ok: true, exists: true, doc: normalizeDoc(raw) };
  }

  function pruneBackups() {
    try {
      const names = fs.readdirSync(backupDir)
        .filter((name) => name.startsWith(`${GROUPS_BACKUP_PREFIX}-`) && name.endsWith('.json'))
        .map((name) => {
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(path.join(backupDir, name)).mtimeMs; } catch {}
          return { name, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of names.slice(GROUPS_BACKUP_KEEP)) {
        try { fs.rmSync(path.join(backupDir, item.name), { force: true }); } catch {}
      }
    } catch {}
  }

  /** 写前备份 groups.json 到 `<数据根>/backups/`（最多 10 份；没有文件就不备份）。 */
  function backupGroupsFile() {
    try {
      const stat = fs.lstatSync(groupsFile);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return '';
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date(nowMs()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      const name = `${GROUPS_BACKUP_PREFIX}-${stamp}-${crypto.randomBytes(3).toString('hex')}.json`;
      fs.copyFileSync(groupsFile, path.join(backupDir, name));
      pruneBackups();
      return name;
    } catch {
      return '';
    }
  }

  function writeDoc(doc) {
    const next = normalizeDoc(doc);
    try {
      backupGroupsFile();
      writeFileAtomic(groupsFile, `${JSON.stringify(next, null, 2)}\n`);
      return { ok: true, doc: next };
    } catch (error) {
      log(`写 groups.json 失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail('GROUP_WRITE', '群设置没保存下来', '检查数据目录是否可写、磁盘空间是否足够');
    }
  }

  /** 名册：角色 + 名册启用状态（没有 fleet 时默认已启用，单角色行为不变）。 */
  function roster() {
    let list = [];
    try { list = listCharacters() || []; } catch { list = []; }
    const enabledById = new Map();
    try {
      const snap = fleetSnapshot ? fleetSnapshot() : null;
      for (const item of Array.isArray(snap?.characters) ? snap.characters : []) {
        const id = String(item?.id ?? '').trim();
        if (id) enabledById.set(id, item.enabled === true);
      }
    } catch {}
    return (Array.isArray(list) ? list : [])
      .map((item) => {
        const id = String(item?.id ?? '').trim();
        if (!id) return null;
        let dir = String(item?.dir ?? '').trim();
        if (!dir && characterPaths) {
          try { dir = String(characterPaths(id)?.dir ?? '').trim(); } catch { dir = ''; }
        }
        return {
          id,
          name: String(item?.name ?? id).trim() || id,
          dir,
          enabled: enabledById.has(id) ? enabledById.get(id) === true : true,
        };
      })
      .filter(Boolean);
  }

  function characterRow(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return null;
    return roster().find((item) => item.id === wanted) || null;
  }

  function avatarVersionOf(id) {
    if (!profiles || typeof profiles.summary !== 'function') return '';
    try {
      const summary = profiles.summary(id);
      return String(summary?.avatarVersion ?? '').slice(0, 64);
    } catch {
      return '';
    }
  }

  function findRoom(doc, roomId) {
    const id = normalizeRoomId(roomId) || DEFAULT_ROOM_ID;
    return (Array.isArray(doc?.rooms) ? doc.rooms : []).find((room) => room.id === id) || null;
  }

  function roomWithFlag(room, doc) {
    if (!room) return null;
    return { ...room, enabled: doc?.enabled !== false };
  }

  function publicOf(room, doc) {
    return publicRoom(room, { characters: roster(), now: nowMs() });
  }

  function touchRoom(room) {
    return { ...room, updatedAt: isoOf(nowMs()) };
  }

  // ── P62-R10：房间话题（内存真值 + 合并落盘；审计不含正文）──────────────────
  /** 房间已经认过的话题（内存优先；文件里的过期话题也返回，交给 currentTopicOf 判 TTL）。 */
  function topicRawOf(room) {
    const id = String(room?.id ?? '');
    if (topicCache.has(id)) return normalizeTopic(topicCache.get(id));
    return normalizeTopic(room?.topic);
  }

  /** 当前有效话题（没有/过期 → null）；只读，不写盘。 */
  function currentTopicOf(room, at = nowMs()) {
    return topicOf({ topic: topicRawOf(room) }, { now: at, ttlMs: GROUP_TOPIC_TTL_MS });
  }

  /** 把内存话题写回 groups.json（同一话题最多每 TOPIC_SAVE_MS 一次；新建/换话题 force）。 */
  function persistTopic(roomId, { force = false } = {}) {
    const id = normalizeRoomId(roomId);
    if (!id) return false;
    const at = nowMs();
    if (!force && at - (topicSavedAt.get(id) || 0) < TOPIC_SAVE_MS) return false;
    const read = readDoc();
    if (!read.ok || !read.exists) return false;
    const written = writeDoc(read.doc);
    if (!written.ok) return false;
    topicSavedAt.set(id, at);
    return true;
  }

  /**
   * 一条群消息落盘后更新房间话题：TTL 内同话题合并、过期/换话题重开。
   * @returns {object|null} 更新后的话题（同时写回 room.topic，供本次投递 groupBlock 用）
   */
  function noteRoomTopic(room, message, at = nowMs()) {
    const roomId = String(room?.id ?? '');
    if (!roomId || !message) return null;
    const raw = topicRawOf(room);
    const prev = currentTopicOf(room, at);
    const members = memberRows(room, roster()).map((row) => ({ id: row.id, name: row.name }));
    const next = noteTopic(prev, message, {
      now: at,
      members,
      ttlMs: GROUP_TOPIC_TTL_MS,
      maxChars: GROUP_TOPIC_MAX_CHARS,
    });
    if (!next) return prev;
    const actor = String(message?.characterId ?? '').slice(0, 80);
    if (raw && !prev) {
      audit({ action: 'group-topic-expire', roomId, characterId: actor, code: 'ttl' });
    }
    const before = prev ? `${prev.text}\u0000${prev.by}` : '';
    const after = `${next.text}\u0000${next.by}`;
    topicCache.set(roomId, next);
    room.topic = next;
    if (!prev) {
      audit({ action: 'group-topic-update', roomId, characterId: actor, code: 'create', count: next.mentioned.length });
      persistTopic(roomId, { force: true });
    } else if (before !== after) {
      audit({ action: 'group-topic-update', roomId, characterId: actor, code: 'replace', count: next.mentioned.length });
      persistTopic(roomId, { force: true });
    } else {
      const grew = next.mentioned.some((name) => !prev.mentioned.includes(name));
      if (grew) audit({ action: 'group-topic-update', roomId, characterId: actor, code: 'mention', count: next.mentioned.length });
      persistTopic(roomId);
    }
    return next;
  }

  // ── 默认房间（懒建、幂等；启用加入、禁用标 away、不踢人） ────────────────
  function ensureDefaultRoom() {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const characters = roster();
    const index = doc.rooms.findIndex((room) => room.id === DEFAULT_ROOM_ID);
    if (index < 0) {
      const room = buildDefaultRoom({ ownerId: GROUP_OWNER_ID, characters, now: nowMs() });
      doc.rooms.unshift(room);
      const written = writeDoc(doc);
      if (!written.ok) return written;
      audit({ action: 'room-create', roomId: DEFAULT_ROOM_ID, count: room.members.length });
      return { ok: true, created: true, changed: true, room: roomWithFlag(room, doc), doc };
    }
    const room = doc.rooms[index];
    const wanted = characters.filter((item) => item.enabled !== false).map((item) => item.id);
    const missing = wanted.filter((id) => !isMember(room, id));
    if (!missing.length) return { ok: true, created: false, changed: false, room: roomWithFlag(room, doc), doc };
    const members = [...room.members, ...missing].slice(0, GROUP_MAX_MEMBERS);
    doc.rooms[index] = touchRoom({ ...room, members });
    const written = writeDoc(doc);
    if (!written.ok) return written;
    audit({ action: 'room-members', roomId: DEFAULT_ROOM_ID, count: members.length });
    return { ok: true, created: false, changed: true, room: roomWithFlag(doc.rooms[index], doc), doc };
  }

  // ── 消息文件 ────────────────────────────────────────────────────────────
  function rotateMessages(roomId, maxBytes = MESSAGE_ROTATE_BYTES) {
    const file = messagesFile(roomId);
    if (!file) return { rotated: false };
    let stat;
    try { stat = fs.statSync(file); } catch { return { rotated: false }; }
    if (stat.size <= maxBytes) return { rotated: false, bytes: stat.size };
    try {
      fs.rmSync(`${file}.1`, { force: true });
      fs.renameSync(file, `${file}.1`);
      return { rotated: true, bytes: stat.size };
    } catch (error) {
      return { rotated: false, error: String(error?.message ?? error) };
    }
  }

  /** 90 天清理：最多每小时跑一次；只重写当前文件（轮转份等下一次轮转自然覆盖）。 */
  function purgeOldMessages(roomId, at = nowMs()) {
    const last = lastPurgeAt.get(roomId) || 0;
    if (at - last < PURGE_INTERVAL_MS) return { purged: 0 };
    lastPurgeAt.set(roomId, at);
    const file = messagesFile(roomId);
    if (!file) return { purged: 0 };
    let lines;
    try { lines = parseJsonl(readTail(file, MESSAGE_ROTATE_BYTES)); } catch { return { purged: 0 }; }
    if (!lines.length) return { purged: 0 };
    const kept = lines.filter((item) => {
      const parsed = Date.parse(String(item?.at ?? ''));
      return !Number.isFinite(parsed) || at - parsed <= MESSAGE_RETAIN_MS;
    });
    if (kept.length === lines.length) return { purged: 0 };
    try {
      writeFileAtomic(file, kept.map((item) => JSON.stringify(item)).join('\n') + (kept.length ? '\n' : ''));
      return { purged: lines.length - kept.length };
    } catch {
      return { purged: 0 };
    }
  }

  function newMessageId(at = nowMs()) {
    return `gm-${at.toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  }

  function appendMessage(roomId, message) {
    const file = messagesFile(roomId);
    if (!file) return fail('GROUP_ROOM_INVALID', '房间 id 不合法', '刷新群列表再试');
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      purgeOldMessages(roomId);
      rotateMessages(roomId);
      fs.appendFileSync(file, `${JSON.stringify(message)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(file, 0o600); } catch {}
      return { ok: true };
    } catch (error) {
      log(`追加群消息失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail('GROUP_WRITE', '群消息没写下来', '检查数据目录是否可写、磁盘空间是否足够');
    }
  }

  /** 读一个房间最近的消息（轮转份 + 当前文件，按文件顺序，跳过 90 天前与坏行）。 */
  function readRoomMessages(roomId, { at = nowMs(), maxBytes = MESSAGE_ROTATE_BYTES } = {}) {
    const file = messagesFile(roomId);
    if (!file) return [];
    const all = [
      ...parseJsonl(readTail(`${file}.1`, maxBytes)),
      ...parseJsonl(readTail(file, maxBytes)),
    ];
    const shaped = [];
    for (const raw of all) {
      const parsed = messageShape(raw, { now: at });
      if (!parsed.ok) continue;
      const messageAt = Date.parse(parsed.message.at);
      if (Number.isFinite(messageAt) && at - messageAt > MESSAGE_RETAIN_MS) continue;
      shaped.push(parsed.message);
    }
    return shaped;
  }

  function tailMessageId(roomId) {
    const list = readRoomMessages(roomId);
    return list.length ? list[list.length - 1].id : '';
  }

  // ── 群记录广播（手机/电脑共用现有广播路径；P62-R10 附带房间话题）──────────
  function publish(message, roomTopic = null) {
    if (!onGroupRecord || !message) return;
    try {
      const shapedTopic = normalizeTopic(roomTopic);
      const maybe = onGroupRecord({ ...message }, { topic: shapedTopic });
      if (maybe && typeof maybe.then === 'function') maybe.then(() => {}, () => {});
    } catch {}
  }

  // ── 短时记忆：P74-R3 起 key=`mobile:group:<roomId>`（内围手机房间的独立命名空间，不与外部 QQ 群 `group:<群号>` 同形）；
  //    旧数据 `group:<roomId>`（room-* 格式）仍按内围读兼容。scene='群聊'、speaker=发言者 ─────────
  function remember(characterId, roomId, { text, speaker, isSelf = false, isOwner = false, roomName = '', at = nowMs() } = {}) {
    if (!appendShortTerm) return false;
    const row = characterRow(characterId);
    if (!row?.dir) return false;
    try {
      const written = appendShortTerm(row.dir, {
        at: isoOf(at, nowMs()),
        key: `mobile:group:${roomId}`,
        kind: 'group',
        source: isSelf ? 'self' : 'inbound',
        speaker: String(speaker ?? '').slice(0, 80),
        text: String(text ?? ''),
        // P59-R18：记房间名（「她的家」），记忆页按「群聊 · 她的家」分组更好认。
        groupName: sanitizeRoomName(roomName) || MEMORY_SCENE,
        scene: MEMORY_SCENE,
        isSelf: isSelf === true,
        isOwner: isOwner === true,
        // P74-R3 归属标记：手机群=角色内围·特例（读/策略判定处不再靠同形 key 猜）。
        innerScope: 'inner.mobile-room',
        channel: 'mobile',
        mobileRoom: true,
      });
      return Boolean(written);
    } catch {
      return false;
    }
  }

  // ── 读接口 ──────────────────────────────────────────────────────────────
  function list() {
    const ensured = ensureDefaultRoom();
    if (!ensured.ok) return ensured;
    const doc = ensured.doc;
    const rooms = doc.rooms.map((room) => publicOf(room, doc));
    return {
      ok: true,
      version: GROUP_VERSION,
      enabled: doc.enabled !== false,
      defaultRoomId: DEFAULT_ROOM_ID,
      rooms,
      roomCount: rooms.length,
      memberCount: rooms.reduce((sum, room) => sum + room.memberCount, 0),
      now: isoOf(nowMs()),
    };
  }

  function status() {
    const ensured = ensureDefaultRoom();
    if (!ensured.ok) return ensured;
    const doc = ensured.doc;
    let messages = 0;
    let lastMessageAt = '';
    for (const room of doc.rooms) {
      const file = messagesFile(room.id);
      messages += countLines(file);
      const tail = readRoomMessages(room.id, { maxBytes: 64 * 1024 });
      if (tail.length) {
        const at = String(tail[tail.length - 1].at);
        if (!lastMessageAt || at > lastMessageAt) lastMessageAt = at;
      }
    }
    return {
      ok: true,
      enabled: doc.enabled !== false,
      defaultRoomId: DEFAULT_ROOM_ID,
      roomCount: doc.rooms.length,
      memberCount: doc.rooms.reduce((sum, room) => sum + room.members.length, 0),
      messages,
      lastMessageAt,
      now: isoOf(nowMs()),
    };
  }

  function sync({ roomId = '', since = '', limit = SYNC_LIMIT_DEFAULT } = {}) {
    const ensured = ensureDefaultRoom();
    if (!ensured.ok) return ensured;
    const doc = ensured.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const n = Math.max(1, Math.min(SYNC_LIMIT_MAX, Math.round(Number(limit) || SYNC_LIMIT_DEFAULT)));
    const all = readRoomMessages(room.id);
    const cursor = String(since ?? '').trim();
    let records = all;
    let found = false;
    if (cursor) {
      const index = all.findIndex((item) => item.id === cursor);
      if (index >= 0) { records = all.slice(index + 1); found = true; }
    }
    const hasMore = records.length > n;
    if (records.length > n) records = records.slice(-n);
    return {
      ok: true,
      roomId: room.id,
      room: publicOf(room, doc),
      since: cursor,
      sinceFound: found,
      messages: records,
      lastMessageId: all.length ? all[all.length - 1].id : '',
      count: records.length,
      hasMore,
      now: isoOf(nowMs()),
    };
  }

  // ── 写接口 ──────────────────────────────────────────────────────────────
  function sendOwner({ roomId = '', text = '', image = null, file = null, replyTo = '', now: at = nowMs() } = {}) {
    const ensured = ensureDefaultRoom();
    if (!ensured.ok) return ensured;
    const doc = ensured.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    if (doc.enabled === false) return fail('GROUP_DISABLED', '群聊现在是关着的', '到电脑端打开群聊再发');
    const hasMedia = Boolean(image || file);
    // 图片/文件可以不带正文：补一句最简说明，保证消息白名单仍有正文。
    const body = String(text ?? '').trim()
      || (file ? `（文件：${String(file.name || '文件').slice(0, 60)}）` : image ? '（图片）' : '');
    if (!body) return fail('GROUP_MESSAGE_INVALID', '正文为空', '至少说一句话再发');
    const chars = Array.from(body).length;
    if (chars > OWNER_MAX_TEXT) {
      return fail('GROUP_TOO_LONG', `一条最多 ${OWNER_MAX_TEXT} 字（这句 ${chars} 字）`, '拆成几条发');
    }
    const shaped = messageShape({
      id: newMessageId(at),
      at,
      roomId: room.id,
      role: 'owner',
      characterId: '',
      name: '主人',
      text: body,
      // P74-S6 R18：主人可引用某条群消息（尤其引用某角色的话=引用她，策略即时叫醒该角色）。
      replyTo: String(replyTo ?? '').trim(),
      chainDepth: 0,
      ...(image ? { image } : {}),
      ...(file ? { file } : {}),
    }, { now: at });
    if (!shaped.ok) return { ...shaped, status: statusOf(shaped.code) };
    const appended = appendMessage(room.id, shaped.message);
    if (!appended.ok) return appended;
    audit({ action: 'owner-send', roomId: room.id, count: chars, ...(hasMedia ? { media: file ? 'file' : 'image' } : {}) });
    const topic = noteRoomTopic(room, shaped.message, at);
    publish(shaped.message, topic);
    const dispatch = dispatchOwnerMessage({ room: roomWithFlag(room, doc), message: shaped.message, at });
    return { ok: true, room: publicOf(room, doc), message: shaped.message, dispatch };
  }

  /**
   * R16：主人消息落盘后投递给每个成员（禁用/暂离只记记忆不投递；离线跳过）。
   * 投递失败只记审计，不影响主人消息落盘（返回结果里带每人的结果，测试/诊断用）。
   */
  function dispatchOwnerMessage({ room, message, now: at }) {
    const rows = memberRows(room, roster());
    const results = [];
    // P65-R9：群短时记忆里也留一句附件说明（不带路径）；角色仍只能看到这句话。
    const memoryText = message.file
      ? `${message.text}\n（主人发来一个文件：${message.file.name}）`
      : message.image ? `${message.text}\n（主人发来一张图片）` : message.text;
    // P74-S6 R18：引用她=回复了某个成员角色在群里的消息（replyTo 指向该成员作品）；主人消息正文的 @名字 也算点名。
    let quotedBy = null;
    if (policyRoutingOn && message.replyTo) {
      try { quotedBy = readRoomMessages(room.id, { maxBytes: 256 * 1024 }).find((x) => x && x.id === message.replyTo) || null; } catch { quotedBy = null; }
    }
    for (const member of rows) {
      if (member.missing) continue;
      // 群消息进各成员短时记忆（即便暂离也留一条，醒来能接上）。手机群是内围记忆，不按外部群隔离；无论叫不叫醒都先记。
      remember(member.id, room.id, { text: memoryText, speaker: '主人', isOwner: true, roomName: room.name, at });
      if (!member.enabled) {
        audit({ action: 'dispatch-skipped', roomId: room.id, characterId: member.id, code: 'GROUP_CHARACTER_SILENT', reason: 'away' });
        results.push({ ok: false, characterId: member.id, code: 'GROUP_CHARACTER_SILENT', skipped: true });
        continue;
      }
      if (!deliverConsole) {
        results.push({ ok: false, characterId: member.id, code: 'NO_DISPATCHER', skipped: true });
        continue;
      }
      if (policyRoutingOn) {
        // 按成员角色/房间策略决定是否投给该角色（只影响是否叫她，不改变房间公开/内围记忆落盘）。
        const full = characterRow(member.id);
        const dir = String(full?.dir || '');
        if (!dir) { results.push({ ok: false, characterId: member.id, code: 'GROUP_NOT_MEMBER', skipped: true }); continue; }
        const key = mobileGroupPolicyKey(room.id);
        const text = String(message.text ?? '');
        const displayName = String(full?.name || member.name || member.id);
        const atMe = text.includes(`@${displayName}`) || text.includes(`@${member.id}`);
        const quotedMe = Boolean(quotedBy && quotedBy.role === 'character' && String(quotedBy.characterId || '') === String(member.id));
        let sleeping = false;
        try { sleeping = isSleeping(member.id) === true; } catch { sleeping = false; }
        let decided = null;
        try {
          const got = chatPolicyRuntime.getPolicy(dir, key);
          if (got.configured) {
            decided = chatPolicyRuntime.processInbound({ platform: 'mobile', charDir: dir, key, text, atMe, quotedMe, at, sleeping });
          } else {
            // 未配置的新策略默认：called + 空称呼/暗号，只认显式 @ 或引用（不凭名字/猜测）；状态不落盘。
            const d = applyPolicyMessage({ policy: birthChatPolicy(), state: birthGroupPolicyState(), input: { text, atMe, quotedMe }, at, sleeping });
            decided = { configured: false, wake: d.wake, immediate: d.immediate, reason: d.reason, limited: d.limited, state: d.state };
          }
        } catch (error) {
          audit({ action: 'dispatch-failed', roomId: room.id, characterId: member.id, code: 'GROUP_POLICY_ERROR', reason: String(error?.message || error).slice(0, 100) });
          decided = null;
        }
        if (!decided || decided.wake !== true) {
          const code = decided?.limited === 'daily' ? 'GROUP_POLICY_DAILY' : (decided?.limited === 'sleeping' ? 'GROUP_POLICY_SLEEPING' : 'GROUP_POLICY_QUIET');
          audit({ action: 'dispatch-skipped', roomId: room.id, characterId: member.id, code, reason: decided?.reason || decided?.limited || 'not_addressed' });
          results.push({ ok: false, characterId: member.id, code, skipped: true, reason: decided?.reason || decided?.limited || 'not_addressed' });
          continue;
        }
        const built = groupBlock(room, message);
        results.push(dispatchTo(member.id, room, built, {
          messageId: message.id, chainDepth: 0, fromRole: 'owner', at,
        }));
        continue;
      }
      const built = groupBlock(room, message);
      results.push(dispatchTo(member.id, room, built, {
        messageId: message.id, chainDepth: 0, fromRole: 'owner', at,
      }));
    }
    return {
      ok: true,
      delivered: results.filter((item) => item.ok === true).length,
      skipped: results.filter((item) => item.ok !== true).length,
      results,
    };
  }

  function rejectSpeech(reason, room, characterId) {
    audit({ action: 'speech-rejected', roomId: room?.id ?? '', characterId, code: reason.code, reason: reason.reason });
    return {
      ok: false,
      code: reason.code,
      status: statusOf(reason.code),
      error: reason.reason || '群里现在不能说话',
      hint: reason.until ? `最早 ${new Date(reason.until).toLocaleTimeString('zh-CN', { hour12: false })} 可以再说` : '等一会儿再试',
      reason: reason.reason || '',
      until: reason.until || 0,
    };
  }

  /** 决定这条角色消息的 replyTo / chainDepth：显式传入优先，否则用最近一次投递。 */
  function replyContext(roomId, characterId, { replyTo = '', chainDepth } = {}) {
    const explicit = String(replyTo ?? '').trim();
    const recent = readRoomMessages(roomId, { maxBytes: 128 * 1024 });
    if (explicit) {
      const hit = recent.find((item) => item.id === explicit) || null;
      if (hit) {
        const depth = hit.role === 'character' ? Math.max(0, Number(hit.chainDepth) || 0) + 1 : 0;
        return { replyTo: hit.id, chainDepth: depth, parentRole: hit.role };
      }
      const given = Number(chainDepth);
      return { replyTo: explicit, chainDepth: Number.isFinite(given) ? Math.max(0, given) : 0, parentRole: '' };
    }
    const dispatch = lastDispatch.get(stateKey(roomId, characterId));
    if (dispatch) {
      const depth = dispatch.role === 'character' ? Math.max(0, Number(dispatch.chainDepth) || 0) + 1 : 0;
      return { replyTo: dispatch.messageId, chainDepth: depth, parentRole: dispatch.role };
    }
    const given = Number(chainDepth);
    return { replyTo: '', chainDepth: Number.isFinite(given) ? Math.max(0, given) : 0, parentRole: '' };
  }

  /**
   * 角色在群里发言：最终校验（成员/长度/速率/冷却/互聊链）→ 落盘 → 短时记忆 → 广播。
   * 被拒时返回 `{ok:false, code, error, hint, reason, until}`，调用方必须让工具调用失败。
   */
  function appendCharacterMessage({
    roomId = '', characterId = '', name = '', text = '', replyTo = '', chainDepth,
    avatarVersion = '', callId = '', now: at = nowMs(),
  } = {}) {
    const ensured = ensureDefaultRoom();
    if (!ensured.ok) return ensured;
    const doc = ensured.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const row = characterRow(characterId);
    const id = String(characterId ?? '').trim();
    // 同一工具调用重复提交（宿主重放 tool/result）只落一次。
    const loggedCalls = groupCallLog.get(stateKey(room.id, id)) || [];
    const callKey = String(callId ?? '').trim();
    if (callKey && loggedCalls.includes(callKey)) return { ok: true, duplicate: true, message: null };
    const settingsRoom = roomWithFlag(room, doc);
    const evalResult = evaluateSpeech({
      room: settingsRoom,
      characterId: id,
      now: at,
      state: speechState.get(stateKey(room.id, id)) || null,
      text,
    });
    if (!evalResult.ok) return rejectSpeech(evalResult, room, id);
    const context = replyContext(room.id, id, { replyTo, chainDepth });
    if (context.chainDepth > 0 || context.parentRole === 'character') {
      const chain = evaluateChain({ room: settingsRoom, depth: context.chainDepth });
      if (!chain.ok) return rejectSpeech(chain, room, id);
    }
    const displayName = row?.name || String(name ?? '').trim() || id;
    const shaped = messageShape({
      id: newMessageId(at),
      at,
      roomId: room.id,
      role: 'character',
      characterId: id,
      name: displayName,
      avatarVersion: String(avatarVersion || avatarVersionOf(id)),
      text,
      replyTo: context.replyTo,
      chainDepth: context.chainDepth,
    }, { now: at });
    if (!shaped.ok) {
      audit({ action: 'speech-rejected', roomId: room.id, characterId: id, code: shaped.code, reason: shaped.error });
      return { ...shaped, status: statusOf(shaped.code) };
    }
    const appended = appendMessage(room.id, shaped.message);
    if (!appended.ok) return appended;
    if (callKey) {
      groupCallLog.set(stateKey(room.id, id), [...loggedCalls, callKey].slice(-200));
    }
    speechState.set(stateKey(room.id, id), noteSpeech(speechState.get(stateKey(room.id, id)) || null, at));
    audit({ action: 'speech', roomId: room.id, characterId: id, count: Array.from(shaped.message.text).length });
    remember(id, room.id, { text: shaped.message.text, speaker: displayName, isSelf: true, roomName: room.name, at });
    const topic = noteRoomTopic(room, shaped.message, at);
    if (topic) settingsRoom.topic = topic;
    publish(shaped.message, topic);
    return {
      ok: true,
      room: publicOf(room, doc),
      message: shaped.message,
      chain: { replyTo: shaped.message.replyTo, depth: shaped.message.chainDepth },
      dispatch: dispatchCharacterMessage({ room: settingsRoom, message: shaped.message, characterId: id, now: at }),
    };
  }

  /**
   * R16：把角色刚说的话继续投递给房间里的其它成员（可关闭/受链深与投递节流约束）。
   * 投递失败只记审计，不影响已落盘的群消息。
   */
  function dispatchCharacterMessage({ room, message, characterId, now: at }) {
    // 先给其他成员记一条群短时（互聊关着也留档：他们能在记忆里看到这句话）。
    const rows = memberRows(room, roster());
    for (const member of rows) {
      if (member.id === characterId || member.missing) continue;
      remember(member.id, room.id, { text: message.text, speaker: message.name, roomName: room.name, at });
    }
    if (!deliverConsole) return { ok: true, skipped: true, reason: 'no-dispatcher', delivered: 0 };
    const settings = normalizeRoomSettings(room.settings);
    if (settings.allowCharacterToCharacter !== true) {
      audit({ action: 'dispatch-skipped', roomId: room.id, code: 'GROUP_CHARACTER_SILENT', reason: 'allowCharacterToCharacter=false' });
      return { ok: true, skipped: true, reason: 'character-to-character off', delivered: 0 };
    }
    const nextDepth = Math.max(0, Number(message.chainDepth) || 0) + 1;
    const chain = evaluateChain({ room, depth: nextDepth });
    if (!chain.ok) {
      audit({ action: 'dispatch-skipped', roomId: room.id, code: chain.code, reason: chain.reason });
      return { ok: true, skipped: true, reason: chain.reason, delivered: 0 };
    }
    const built = groupBlock(room, message);
    const delivered = [];
    for (const member of rows) {
      if (member.id === characterId) continue;
      if (!member.enabled || member.missing) continue;
      const result = dispatchTo(member.id, room, built, {
        messageId: message.id, chainDepth: message.chainDepth, fromRole: 'character', at,
      });
      delivered.push(result);
    }
    return { ok: true, skipped: false, delivered: delivered.length, results: delivered };
  }

  /** 一条群消息压成一行：说话人 + 正文，空白折叠、**整行**按码点截断（默认 60 字）。 */
  function compressGroupLine(item, maxChars = 60) {
    const who = item?.role === 'owner'
      ? '主人'
      : (String(item?.name ?? '').replace(/\s+/g, ' ').trim() || '群友');
    const prefix = `${who}：`;
    const body = Array.from(String(item?.text ?? '').replace(/\s+/g, ' ').trim());
    const max = Math.max(1, Math.trunc(Number(maxChars) || 60));
    const room = Math.max(1, max - Array.from(prefix).length);
    const clipped = body.length > room ? `${body.slice(0, room - 1).join('')}…` : body.join('');
    return `${prefix}${clipped}`;
  }

  /**
   * P59-R18：投递 block 的「最近 5 条群消息」上下文。
   * 每条 ≤60 字、总 ≤400 字；从最新往回取，最多 5 条，返回按时间正序。
   * 没有更早的记录（只有当前这一句）时返回空数组：block 不再重复当前句。
   */
  function recentGroupLines(roomId, currentId, {
    maxItems = 5, maxPerItem = 60, maxTotal = 400,
  } = {}) {
    let all = [];
    try { all = readRoomMessages(roomId, { maxBytes: 256 * 1024 }); } catch { all = []; }
    const index = currentId ? all.findIndex((item) => String(item?.id ?? '') === String(currentId)) : -1;
    // 当前句之前的历史；找不到当前句（日志轮转/刚清空）就按尾部的往前取。
    const history = index >= 0 ? all.slice(0, index) : all;
    const lines = [];
    let total = 0;
    for (let i = history.length - 1; i >= 0 && lines.length < maxItems; i -= 1) {
      const line = compressGroupLine(history[i], maxPerItem);
      if (!line) continue;
      const add = Array.from(line).length + 1; // +1 换行
      if (total + add > maxTotal) break;
      total += add;
      lines.unshift(line);
    }
    return lines;
  }

  /**
   * 组装投递给角色看的文本块（群名/发言者/正文/当前话题/最近几条/怎么回）。
   * P62-R10：有话题时「当前话题」在上、最近 3 条封顶；无话题时保留最近 5 条兜底。
   * 末尾给合法指针：先 checklist 找「群聊 · 房间名」，再按 roundId 读正文（P25 口径）。
   */
  function groupBlock(room, message) {
    const who = message.role === 'owner' ? '主人' : (message.name || '群成员');
    const roomName = sanitizeRoomName(room?.name) || DEFAULT_ROOM_NAME;
    const lines = [
      `群聊「${roomName}」里${who}说：`,
      String(message.text ?? ''),
    ];
    // P65-R9：附件只给一句话——角色这一轮看不到图片/文件内容（docs/MOBILE.md §5）。
    if (message.image) lines.push('（主人发来一张图片；这一轮只看到这句话，看不到图片内容）');
    if (message.file) {
      lines.push(`（主人发来一个文件：${message.file.name}；这一轮只看到这句话，看不到文件内容）`);
    }
    const topic = topicOf(room, { now: nowMs() });
    const maxItems = topic ? 3 : 5;
    const recent = recentGroupLines(String(room?.id ?? ''), message.id, { maxItems });
    if (topic) lines.push(topicLine(topic));
    if (recent.length) {
      lines.push(`最近 ${maxItems} 条群消息：`);
      lines.push(...recent);
    }
    lines.push(`要翻更早的群消息：home_memory_deep(layer="checklist") 找「群聊 · ${roomName}」，再按 roundId 读正文。`);
    lines.push(`（想说话就用 home_console_say(room="${room.id}")；不想说就继续 home_subsystem(wait)。）`);
    return lines.join('\n');
  }

  /**
   * 投递给一个角色：写入该角色的控制台收件箱（wait 取走）+ supervisor.deliverConsole。
   * @returns {{ok:boolean, characterId:string, mode?:string, code?:string}}
   */
  function dispatchTo(characterId, room, block, { messageId = '', chainDepth = 0, fromRole = 'owner', at = nowMs() } = {}) {
    const roomId = String(room?.id ?? '');
    const row = characterRow(characterId);
    if (!row?.dir) {
      audit({ action: 'dispatch-failed', roomId, characterId, code: 'GROUP_NOT_MEMBER', reason: 'no character dir' });
      return { ok: false, characterId, code: 'GROUP_NOT_MEMBER' };
    }
    let online = true;
    try { online = isCharacterOnline(characterId) === true; } catch { online = false; }
    if (!online) {
      audit({ action: 'dispatch-skipped', roomId, characterId, code: 'CONSOLE_MAIN_OFF', reason: 'offline' });
      return { ok: false, characterId, code: 'CONSOLE_MAIN_OFF', skipped: true };
    }
    const state = dispatchState.get(stateKey(roomId, characterId)) || null;
    const gate = evaluateDispatch({ room, characterId, now: at, state });
    if (!gate.ok) {
      audit({ action: 'dispatch-skipped', roomId, characterId, code: gate.code, reason: gate.reason });
      return { ok: false, characterId, code: gate.code, skipped: true };
    }
    let inboxId = '';
    // P76-S2 G2：只有主人本人发的群聊消息算 owner；其它角色/system 转发一律非主人（付费需主人一次性授权）。
    const turnOrigin = fromRole === 'owner' ? 'owner' : (fromRole === 'system' ? 'system' : 'external');
    if (appendConsoleMessage) {
      inboxId = `group-${roomId}-${at.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      const queued = appendConsoleMessage(row.dir, { id: inboxId, at: isoOf(at), text: block, origin: turnOrigin }, { now: at });
      if (!queued || queued.ok === false) {
        audit({ action: 'dispatch-failed', roomId, characterId, code: 'GROUP_WRITE', reason: String(queued?.code ?? 'inbox') });
        return { ok: false, characterId, code: 'GROUP_WRITE' };
      }
    }
    let delivery = null;
    if (deliverConsole) {
      try {
        delivery = deliverConsole(block, { parts: [{ type: 'text', text: block }], inboxId, characterId, origin: turnOrigin });
      } catch (error) {
        delivery = { ok: false, code: 'CONSOLE_SEND', error: String(error?.message ?? error) };
      }
    } else {
      delivery = { ok: true, mode: 'queued' };
    }
    /** 投递成功后记状态/最近投递（互聊链的 replyTo 来源）；同步/异步各走一次。 */
    const accept = (mode) => {
      if ((mode === 'steer' || mode === 'queue') && markConsoleConsumed && inboxId) {
        try { markConsoleConsumed(row.dir, inboxId, { now: at }); } catch {}
      }
      dispatchState.set(stateKey(roomId, characterId), noteDispatch(state, at));
      lastDispatch.set(stateKey(roomId, characterId), {
        roomId, messageId, chainDepth: Math.max(0, Number(chainDepth) || 0), role: fromRole,
      });
      audit({ action: 'dispatch', roomId, characterId, mode, code: 'ok' });
    };
    // supervisor.deliverConsole 是 async；消息已进收件箱，先按「已受理」记，异步失败补审计。
    if (delivery && typeof delivery.then === 'function') {
      accept('pending');
      delivery.then((settled) => {
        if (settled?.ok === true) return;
        audit({
          action: 'dispatch-failed', roomId, characterId,
          code: String(settled?.code || 'CONSOLE_SEND'),
          reason: String(settled?.error || '').slice(0, 120),
        });
      }, (error) => {
        audit({ action: 'dispatch-failed', roomId, characterId, code: 'CONSOLE_SEND', reason: String(error?.message ?? error).slice(0, 120) });
      });
      return { ok: true, characterId, mode: 'pending' };
    }
    const mode = String(delivery?.mode || (delivery?.ok === true ? 'queued' : ''));
    if (delivery?.ok === true) {
      accept(mode);
      return { ok: true, characterId, mode };
    }
    audit({
      action: 'dispatch-failed', roomId, characterId, mode,
      code: String(delivery?.code || 'CONSOLE_SEND'),
      reason: String(delivery?.error || '').slice(0, 120),
    });
    return { ok: false, characterId, code: String(delivery?.code || 'CONSOLE_SEND'), mode };
  }

  /** 只给节流判定用的房间快照（enabled 已在 sendOwner 上游校验；这里不带 doc）。 */
  // （已由 dispatchTo 直接接收 room；保留注释说明判定不需要再读盘。）

  // ── 房间管理 ────────────────────────────────────────────────────────────
  function create({ name = '', ownerId = GROUP_OWNER_ID, members = undefined } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    if (doc.rooms.length >= GROUPS_MAX_ROOMS) {
      return fail('GROUP_LIMIT', `最多 ${GROUPS_MAX_ROOMS} 个群`, '先删掉不用的群');
    }
    const roomName = sanitizeRoomName(name);
    if (!roomName) return fail('GROUP_ROOM_INVALID', '群名不能为空', '起一个 1–30 字的群名');
    // P65-R5：手机建群可带 members（只允许名册里的角色、去重、≤上限）；桌面老调用不传就保持空群。
    const wantsMembers = Array.isArray(members);
    const known = new Set(roster().map((item) => item.id));
    const nextMembers = [];
    for (const rawId of wantsMembers ? members : []) {
      const id = String(rawId ?? '').trim();
      if (!id || !known.has(id) || nextMembers.includes(id)) continue;
      if (nextMembers.length >= GROUP_MAX_MEMBERS) {
        return fail('GROUP_LIMIT', `一个群最多 ${GROUP_MAX_MEMBERS} 个成员`, '少选几个角色');
      }
      nextMembers.push(id);
    }
    if (wantsMembers && !nextMembers.length) {
      return fail('GROUP_ROOM_INVALID', '至少选一个角色', '勾一个角色再建群');
    }
    let id = '';
    for (let i = 0; i < 8; i += 1) {
      const candidate = `room-${crypto.randomBytes(4).toString('hex')}`;
      if (!doc.rooms.some((room) => room.id === candidate)) { id = candidate; break; }
    }
    if (!id) return fail('GROUP_ROOM_INVALID', '没能生成群 id', '再试一次');
    const at = isoOf(nowMs());
    const room = {
      id, name: roomName, ownerId: String(ownerId || GROUP_OWNER_ID).slice(0, 80),
      members: nextMembers, settings: normalizeRoomSettings(null), createdAt: at, updatedAt: at,
    };
    doc.rooms.push(room);
    const written = writeDoc(doc);
    if (!written.ok) return written;
    audit({ action: 'room-create', roomId: id, count: nextMembers.length });
    return { ok: true, room: publicOf(room, doc) };
  }

  function rename({ roomId = '', name = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const roomName = sanitizeRoomName(name);
    if (!roomName) return fail('GROUP_ROOM_INVALID', '群名不能为空', '起一个 1–30 字的群名');
    const index = doc.rooms.findIndex((item) => item.id === room.id);
    doc.rooms[index] = touchRoom({ ...room, name: roomName });
    const written = writeDoc(doc);
    if (!written.ok) return written;
    audit({ action: 'room-rename', roomId: room.id });
    return { ok: true, room: publicOf(doc.rooms[index], doc) };
  }

  function setMembers({ roomId = '', add = [], remove = [] } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const known = new Set(roster().map((item) => item.id));
    const next = [...room.members];
    for (const rawId of Array.isArray(remove) ? remove : []) {
      const id = String(rawId ?? '').trim();
      const index = next.indexOf(id);
      if (index >= 0) next.splice(index, 1);
    }
    for (const rawId of Array.isArray(add) ? add : []) {
      const id = String(rawId ?? '').trim();
      if (!id || !known.has(id) || next.includes(id)) continue;
      if (next.length >= GROUP_MAX_MEMBERS) return fail('GROUP_LIMIT', `一个群最多 ${GROUP_MAX_MEMBERS} 个成员`, '先移出几个');
      next.push(id);
    }
    const index = doc.rooms.findIndex((item) => item.id === room.id);
    doc.rooms[index] = touchRoom({ ...room, members: next });
    const written = writeDoc(doc);
    if (!written.ok) return written;
    audit({ action: 'room-members', roomId: room.id, count: next.length });
    return { ok: true, room: publicOf(doc.rooms[index], doc) };
  }

  function settings({ roomId = '', settings: patch = {} } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      return fail('GROUP_SETTINGS', '设置格式不对', '只传要改的那几项');
    }
    for (const key of Object.keys(patch)) {
      if (!GROUP_SETTING_RANGES[key]) return fail('GROUP_SETTINGS', `不认识的设置项：${key}`, '');
    }
    const next = normalizeRoomSettings(patch, room.settings);
    const index = doc.rooms.findIndex((item) => item.id === room.id);
    doc.rooms[index] = touchRoom({ ...room, settings: next });
    const written = writeDoc(doc);
    if (!written.ok) return written;
    audit({ action: 'room-settings', roomId: room.id });
    return { ok: true, room: publicOf(doc.rooms[index], doc) };
  }

  function clear({ roomId = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const room = findRoom(doc, roomId || DEFAULT_ROOM_ID);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const file = messagesFile(room.id);
    const removed = countLines(file);
    try {
      if (removed > 0) {
        // 清空是主人的显式动作：先备份一份到 backups/（不拦人，也不静默丢数据）。
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = new Date(nowMs()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
        const name = `mobile-groups-msgs-${room.id}-${stamp}-${crypto.randomBytes(3).toString('hex')}.jsonl`;
        fs.copyFileSync(file, path.join(backupDir, name));
        prettyPruneMessageBackups();
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, '');
    } catch (error) {
      log(`清空群消息失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail('GROUP_WRITE', '群消息没清掉', '稍后再试');
    }
    audit({ action: 'room-clear', roomId: room.id, count: removed });
    // 记录清空后没有「现在在聊什么」：一并清话题（有才写盘/审计）。
    if (topicRawOf(room)) {
      topicCache.set(room.id, null);
      delete room.topic;
      topicSavedAt.delete(room.id);
      audit({ action: 'group-topic-expire', roomId: room.id, code: 'clear' });
      writeDoc(doc);
    }
    return { ok: true, roomId: room.id, cleared: removed };
  }

  function prettyPruneMessageBackups() {
    try {
      const names = fs.readdirSync(backupDir)
        .filter((name) => name.startsWith(`${GROUPS_BACKUP_PREFIX}-msgs-`))
        .map((name) => {
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(path.join(backupDir, name)).mtimeMs; } catch {}
          return { name, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of names.slice(GROUPS_BACKUP_KEEP)) {
        try { fs.rmSync(path.join(backupDir, item.name), { force: true }); } catch {}
      }
    } catch {}
  }

  function remove({ roomId = '' } = {}) {
    const id = normalizeRoomId(roomId);
    if (!id) return fail('GROUP_ROOM_INVALID', '房间 id 不合法', '刷新群列表再试');
    if (id === DEFAULT_ROOM_ID) return fail('GROUP_ROOM_INVALID', '默认的「ta 的家」不能删', '可以改名或清空记录');
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const index = doc.rooms.findIndex((room) => room.id === id);
    if (index < 0) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    // P65-R10：解散前先把消息文件备份到 backups/（失败就中止，不静默丢记录）。
    const file = messagesFile(id);
    try {
      if (fs.existsSync(file) && fs.statSync(file).size > 0) {
        fs.mkdirSync(backupDir, { recursive: true });
        const stamp = new Date(nowMs()).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
        const name = `mobile-groups-msgs-${id}-${stamp}-${crypto.randomBytes(3).toString('hex')}.jsonl`;
        fs.copyFileSync(file, path.join(backupDir, name));
        prettyPruneMessageBackups();
      }
    } catch (error) {
      log(`解散前备份失败：${String(error?.message ?? error).slice(0, 160)}`);
      return fail('GROUP_WRITE', '群消息没备份成功，先不解散', '检查磁盘空间/权限后重试');
    }
    doc.rooms.splice(index, 1);
    const written = writeDoc(doc);
    if (!written.ok) return written;
    topicCache.delete(id);
    topicSavedAt.delete(id);
    audit({ action: 'room-remove', roomId: id });
    return { ok: true, roomId: id, removed: true };
  }

  // ── 手机网关动作（R15 接口；R17 补群卡最后一句 + group.send 幂等） ─────
  /** 群卡预览：该房最后一条消息（只读尾部 64KB，不整文件读）。 */
  function lastMessageOf(roomId) {
    const tail = readRoomMessages(roomId, { maxBytes: 64 * 1024 });
    return tail.length ? { ...tail[tail.length - 1] } : null;
  }

  function pruneSendIdempotency(at = nowMs()) {
    for (const [key, entry] of sendIdempotency) {
      if (at - Number(entry?.at || 0) > SEND_IDEMPOTENCY_MS) sendIdempotency.delete(key);
    }
  }

  /**
   * P65-R9：`group.send` 里 `image:{uploadId}` / `file:{uploadId,name}` → 只认 uploads 里的 opaque id；
   * 返回给消息形状的白名单元数据（id/mime/bytes/name），**路径不进来**。
   */
  function mediaFromPayload(kind, raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
    if (!src) return { ok: true, value: null };
    const uploadId = String(src.uploadId ?? src.id ?? '').trim();
    if (!/^[A-Za-z0-9_-]{22}$/.test(uploadId)) {
      return { ok: false, ...fail('GROUP_MESSAGE_INVALID', '附件编号不对', '重新发一次') };
    }
    if (!resolveUpload) return { ok: false, ...fail('GROUP_WRITE', '附件存储没有接好', '重启后再试') };
    let found = null;
    try { found = resolveUpload(uploadId); } catch { found = null; }
    if (!found || found.ok !== true) return { ok: false, ...fail('GROUP_MESSAGE_INVALID', '附件不在了', '重新发一次') };
    const mime = String(found.mime || '').trim().toLowerCase();
    const bytes = Math.round(Number(found.bytes));
    const allowed = kind === 'image' ? GROUP_IMAGE_MIMES : GROUP_FILE_MIMES;
    if (!allowed.includes(mime)) return { ok: false, ...fail('GROUP_MESSAGE_INVALID', '附件类型不支持', '换一个文件') };
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > GROUP_FILE_MAX_BYTES) {
      return { ok: false, ...fail('GROUP_LIMIT', '附件太大', '最多 20MB') };
    }
    if (kind === 'image') return { ok: true, value: { id: uploadId, mime, bytes } };
    const name = sanitizeRoomName(src.name, 120) || '文件';
    return { ok: true, value: { id: uploadId, mime, bytes, name } };
  }

  // ── P65-R10：群设置字段（备注 / 我在本群昵称 / 群公告=话题 / 搜索）──────────
  const ALIAS_MAX = 20;
  const REMARK_MAX = 30;
  const SEARCH_KEYWORD_MAX = 50;
  const SEARCH_RESULT_MAX = 50;

  /** 单行可选字段：压控制字符/空白、按码点截断；空串=清除。 */
  function optionalLine(value, max) {
    return Array.from(String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim())
      .slice(0, max).join('');
  }

  function setProfileField({ roomId = '', key = '', value = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const isAlias = key === 'alias';
    const max = isAlias ? ALIAS_MAX : REMARK_MAX;
    const points = Array.from(String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim());
    if (points.length > max) {
      return fail('GROUP_SETTINGS', `${isAlias ? '我在本群昵称' : '群备注'}最多 ${max} 字（现在 ${points.length} 字）`, '删短一点再保存');
    }
    const next = points.slice(0, max).join('');
    const index = doc.rooms.findIndex((item) => item.id === room.id);
    const updated = touchRoom({ ...room, [isAlias ? 'alias' : 'remark']: next });
    doc.rooms[index] = updated;
    const written = writeDoc(doc);
    if (!written.ok) return written;
    audit({ action: isAlias ? 'room-alias' : 'room-remark', roomId: room.id, count: Array.from(next).length });
    return { ok: true, room: publicOf(updated, doc) };
  }

  /** 群公告 = 当前话题：设置/清除（≤80 字，白名单形状）。 */
  function setRoomTopic({ roomId = '', text = '' } = {}) {
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const body = String(text ?? '').trim();
    if (Array.from(body).length > GROUP_TOPIC_MAX_CHARS) {
      return fail('GROUP_SETTINGS', `群公告最多 ${GROUP_TOPIC_MAX_CHARS} 字`, '删短一点再保存');
    }
    const index = doc.rooms.findIndex((item) => item.id === room.id);
    if (!body) {
      const cleared = touchRoom({ ...room, topic: undefined });
      delete cleared.topic;
      doc.rooms[index] = cleared;
      const written = writeDoc(doc);
      if (!written.ok) return written;
      topicCache.set(room.id, null);
      audit({ action: 'room-topic', roomId: room.id, code: 'clear' });
      return { ok: true, room: publicOf(cleared, doc) };
    }
    const topic = normalizeTopic({
      text: body, by: '主人', mentioned: [], at: nowMs(), messageId: '',
    });
    if (!topic) return fail('GROUP_SETTINGS', '群公告不能为空或太长', `最多 ${GROUP_TOPIC_MAX_CHARS} 字`);
    const updated = touchRoom({ ...room, topic });
    doc.rooms[index] = updated;
    const written = writeDoc(doc);
    if (!written.ok) return written;
    topicCache.set(room.id, topic);
    audit({ action: 'room-topic', roomId: room.id, count: Array.from(topic.text).length });
    return { ok: true, room: publicOf(updated, doc) };
  }

  /** 查找聊天记录：只读、关键字 ≤50、最多 50 条、只回白名单（脱敏，无路径）。 */
  function searchMessages({ roomId = '', keyword = '' } = {}) {
    const ensured = ensureDefaultRoom();
    if (!ensured.ok) return ensured;
    const doc = ensured.doc;
    const room = findRoom(doc, roomId);
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const rawKeyword = String(keyword ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (Array.from(rawKeyword).length > SEARCH_KEYWORD_MAX) {
      return fail('GROUP_SETTINGS', `关键字最多 ${SEARCH_KEYWORD_MAX} 字`, '删短一点再搜');
    }
    const needle = optionalLine(rawKeyword, SEARCH_KEYWORD_MAX).toLowerCase();
    if (!needle) return fail('GROUP_SETTINGS', '要搜什么？', '输入 1–50 个字');
    const all = readRoomMessages(room.id, { maxBytes: 256 * 1024 });
    const hits = [];
    for (let i = all.length - 1; i >= 0 && hits.length < SEARCH_RESULT_MAX; i -= 1) {
      const message = all[i];
      if (!String(message.text || '').toLowerCase().includes(needle)) continue;
      hits.unshift({
        id: message.id,
        at: message.at,
        role: message.role,
        name: message.name,
        text: message.text,
      });
    }
    audit({ action: 'group-search', roomId: room.id, count: hits.length });
    return { ok: true, roomId: room.id, keyword: needle, messages: hits, count: hits.length };
  }

  /**
   * P74-S6 R18：手机群策略调度拍（由宿主既有 life tick 调用，不新建定时器）：
   * 对每个房间×成员已配置策略的角色：online 批次到期叫醒一次；主动开话题在主人时段/额度/冷却/非睡非忙内产生候选唤醒。
   * 候选事件只是一条明确提示（可决定不说，不发即计一次尝试）；开口仍走正常 home_console_say(room=...)，代码不自动生成或发送。
   */
  async function tickGroupPolicies({ at = nowMs(), sleeping: sleepingOverride = null, quiet = false, frozen = false, budgetOk = true } = {}) {
    if (!policyRoutingOn) return { ok: true, skipped: 'policy-routing-off', woke: [] };
    const read = readDoc();
    if (!read.ok) return read;
    const doc = read.doc;
    const results = []; const woke = [];
    for (const rawRoom of Array.isArray(doc.rooms) ? doc.rooms : []) {
      const room = rawRoom;
      if (!room || !room.id) continue;
      const key = mobileGroupPolicyKey(room.id);
      if (!key) continue;
      const roomView = roomWithFlag(room, doc);
      for (const member of memberRows(room, roster())) {
        if (member.missing) continue;
        const full = characterRow(member.id);
        const dir = String(full?.dir || '');
        if (!dir) continue;
        let configured = false;
        try { configured = chatPolicyRuntime.getPolicy(dir, key).configured === true; } catch { configured = false; }
        if (!configured) continue;
        let sleeping = sleepingOverride;
        if (sleeping === null || sleeping === undefined) {
          try { sleeping = isSleeping(member.id) === true; } catch { sleeping = false; }
        }
        try {
          const res = await chatPolicyRuntime.tick({
            platform: 'mobile', charDir: dir, keys: [key], at, sleeping, quiet, frozen, budgetOk,
            busyOf: () => false,
            onWake: ({ reason, eventId }) => {
              if (!member.enabled) return false;
              if (!deliverConsole) return false;
              let recentLines = [];
              try { recentLines = recentGroupLines(room.id, '', { maxItems: 6 }); } catch { recentLines = []; }
              const lines = [
                reason === 'proactive'
                  ? `【手机群 · 主动开话题候选】群「${room.name}」现在在主人允许的时段内，叫醒你一次，由你决定要不要在群里主动开口。`
                  : (reason === 'online_batch'
                    ? '【手机群 · 长期在线批量窗口】群里的普通消息已经累计到批次窗口/条数，叫醒你一次，由你决定要不要插话。'
                    : `【手机群 · 叫到你了】群「${room.name}」里有人 @你、引用你，或说了主人给你设的称呼/暗号（${reason || 'called'}）；先看本群近期公开/内围上下文再决定回不回。`),
                ...(recentLines.length ? ['最近的群消息：', ...recentLines] : []),
                `可以决定不说：不调用 home_console_say(room="${room.id}") 或直接结束本回合都算一次尝试（不会自动补发，也不会绕过每日上限）；要说就必须用正常发送工具 home_console_say(room="${room.id}") 发到本群，内容由你定；代码不会自动生成或发送。`,
              ];
              const r = dispatchTo(member.id, roomView, lines.join('\n'), { messageId: eventId || '', chainDepth: 0, fromRole: 'system', at });
              return Boolean(r && r.ok === true);
            },
          });
          results.push({ roomId: room.id, characterId: member.id, woke: res.woke || [], skipped: res.skipped || 0 });
          for (const w of res.woke || []) woke.push({ ...w, characterId: member.id });
        } catch (error) {
          results.push({ roomId: room.id, characterId: member.id, ok: false, error: String(error?.message || error).slice(0, 120) });
        }
      }
    }
    return { ok: true, at, woke, results };
  }

  function policyRoomTarget(roomId = '', characterId = '') {
    const read = readDoc();
    const room = read.ok ? read.doc.rooms.find((r) => r.id === String(roomId || '')) : null;
    if (!room) return fail('GROUP_ROOM_NOT_FOUND', '这个群不在了', '刷新群列表再试');
    const key = mobileGroupPolicyKey(room.id);
    if (!key) return fail('GROUP_ROOM_INVALID', '群 id 不合法', '');
    const id = String(characterId || '').trim();
    const member = id ? memberRows(room, roster()).find((m) => m.id === id && !m.missing) : null;
    if (id && !member) return fail('GROUP_NOT_MEMBER', '这个角色不在群里', '只能给群成员设置策略');
    const full = member ? characterRow(member.id) : null;
    const row = member ? { ...member, dir: full?.dir || '' } : null;
    if (member && !row.dir) return fail('GROUP_NOT_MEMBER', '这个角色没有目录', '');
    return { ok: true, room, key, row };
  }

  /** 手机主人控制面：列出本群成员的逐角色群策略（只读）。 */
  function policyList({ roomId = '' } = {}) {
    const t = policyRoomTarget(roomId);
    if (!t.ok) return t;
    const members = memberRows(t.room, roster()).filter((m) => !m.missing);
    const items = members.map((m) => {
      const dir = characterRow(m.id)?.dir || '';
      const got = dir ? chatPolicyRuntime.getPolicy(dir, t.key) : { configured: false, policy: null };
      return { characterId: m.id, key: t.key, configured: got.configured === true, policy: got.configured ? got.policy : null };
    });
    return { ok: true, roomId: t.room.id, key: t.key, members: items };
  }
  function policyGet({ roomId = '', characterId = '' } = {}) {
    const t = policyRoomTarget(roomId, characterId);
    if (!t.ok) return t;
    if (!t.row) return fail('GROUP_NOT_MEMBER', '需要指定群里的角色', '');
    const got = chatPolicyRuntime.getPolicy(t.row.dir, t.key);
    return { ok: true, roomId: t.room.id, characterId: t.row.id, key: t.key, configured: got.configured === true, policy: got.configured ? got.policy : null };
  }
  function policySet({ roomId = '', characterId = '', patch = null } = {}) {
    const t = policyRoomTarget(roomId, characterId);
    if (!t.ok) return t;
    if (!t.row) return fail('GROUP_NOT_MEMBER', '需要指定群里的角色', '');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return fail('GROUP_SETTINGS', '缺少要写入的策略', '');
    const r = chatPolicyRuntime.setPolicy(t.row.dir, t.key, patch, { updatedBy: 'owner-mobile', at: nowMs() });
    if (!r.ok) return { ok: false, code: r.code || 'GROUP_SETTINGS', status: 400, error: r.error || '策略校验失败', hint: r.errors?.[0]?.message || '', errors: r.errors || [] };
    audit({ action: 'group-policy-set', roomId: t.room.id, characterId: t.row.id });
    return { ok: true, roomId: t.room.id, characterId: t.row.id, key: t.key, policy: r.policy, backup: r.backup || '' };
  }

  function mobileAction({ action = '', payload = {}, session = null } = {}) {
    const name = String(action ?? '');
    const ALLOWED = [
      'group.list', 'group.sync', 'group.send', 'group.status', 'group.create',
      // P65-R10：群设置页动作（全部审计；clear/remove 要强确认）。
      'group.rename', 'group.settings', 'group.members', 'group.alias', 'group.remark',
      'group.topic', 'group.search', 'group.clear', 'group.remove',
      // P65-R18-fix7：群头像（保存/移除；同一套审计）。
      'group.avatar', 'group.avatar-remove',
      // P74-S6 R17：逐群模式/称呼暗号/在线批处理/主动开话题（主人加密控制面；同一套策略真源）。
      'group.policy-list', 'group.policy-get', 'group.policy-set',
    ];
    if (!ALLOWED.includes(name)) {
      return fail('GROUP_ACTION', `不认识的群动作：${name || '（空）'}`, '');
    }
    const roomId = String(payload?.roomId ?? '').trim();
    if (name === 'group.rename') {
      const wanted = String(payload?.name ?? '').trim();
      if (!wanted) return fail('GROUP_ROOM_INVALID', '群名不能为空', '起一个 1–30 字的群名');
      if (Array.from(wanted).length > 30) return fail('GROUP_ROOM_INVALID', '群名最多 30 字', '删短一点再保存');
      const result = rename({ roomId, name: wanted });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.settings') {
      const patch = payload?.settings && typeof payload.settings === 'object' ? payload.settings : null;
      if (!patch || !Object.keys(patch).length) return fail('GROUP_SETTINGS', '没有要改的设置项', '只传要改的那几项');
      const result = settings({ roomId, settings: patch });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.members') {
      const add = Array.isArray(payload?.add) ? payload.add : [];
      const remove = Array.isArray(payload?.remove) ? payload.remove : [];
      if (!add.length && !remove.length) return fail('GROUP_SETTINGS', '成员没有变化', '勾选后再保存');
      const result = setMembers({ roomId, add, remove });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.alias' || name === 'group.remark') {
      const result = setProfileField({ roomId, key: name === 'group.alias' ? 'alias' : 'remark', value: payload?.value });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.topic') {
      const result = setRoomTopic({ roomId, text: payload?.text });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    // P65-R18-fix7：群头像（手机选图 → 压缩成 data URL → 只写固定文件）。
    if (name === 'group.avatar') {
      const result = saveAvatar({ roomId, image: payload?.image });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.avatar-remove') {
      const result = removeAvatar({ roomId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.search') {
      const result = searchMessages({ roomId, keyword: payload?.keyword });
      if (!result.ok) return result;
      return {
        ok: true,
        payload: {
          action: 'group.search', roomId: result.roomId, keyword: result.keyword,
          messages: result.messages, count: result.count,
        },
      };
    }
    if (name === 'group.clear' || name === 'group.remove') {
      // 强确认：手机端必须显式带 confirm:true（页面里还要再点一次/输群名）。
      if (payload?.confirm !== true) {
        return fail('GROUP_CONFIRM_REQUIRED', '这是危险动作，需要再确认一次', name === 'group.remove' ? '输入群名确认解散' : '再点一次清空');
      }
      const result = name === 'group.clear' ? clear({ roomId }) : remove({ roomId });
      if (!result.ok) return result;
      audit({ action: name === 'group.clear' ? 'room-clear-confirm' : 'room-remove-confirm', roomId: result.roomId, code: 'confirm' });
      return { ok: true, payload: { action: 'group.result', roomId: result.roomId, ...(name === 'group.clear' ? { cleared: result.cleared } : { removed: true }) } };
    }
    // P65-R5：手机建群（真写 groups.json；审计一条 room-create）。
    if (name === 'group.create') {
      const members = Array.isArray(payload?.members) ? payload.members : [];
      if (!members.length) return fail('GROUP_ROOM_INVALID', '至少选一个角色', '勾一个角色再建群');
      if (members.length > GROUP_MAX_MEMBERS) return fail('GROUP_LIMIT', `一个群最多 ${GROUP_MAX_MEMBERS} 个成员`, '少选几个角色');
      const result = create({ name: payload?.name, members });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.result', room: result.room } };
    }
    if (name === 'group.list') {
      const result = list();
      if (!result.ok) return result;
      // 群卡要「最后一句带说话人」；每房最多读 64KB 尾。
      const rooms = result.rooms.map((room) => ({ ...room, lastMessage: lastMessageOf(room.id) }));
      return {
        ok: true,
        payload: {
          action: 'group.list',
          enabled: result.enabled,
          defaultRoomId: result.defaultRoomId,
          rooms,
          roomCount: result.roomCount,
          memberCount: result.memberCount,
          now: result.now,
        },
      };
    }
    if (name === 'group.status') {
      const result = status();
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.status', ...result } };
    }
    if (name === 'group.sync') {
      const result = sync({
        roomId: String(payload?.roomId ?? '').trim(),
        since: String(payload?.since ?? '').trim(),
        limit: payload?.limit,
      });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.sync', ...result } };
    }
    if (name === 'group.policy-list') {
      const result = policyList({ roomId });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.policy-list', ...result } };
    }
    if (name === 'group.policy-get') {
      const result = policyGet({ roomId, characterId: String(payload?.characterId ?? '').trim() });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.policy-get', ...result } };
    }
    if (name === 'group.policy-set') {
      const patch = payload?.policy && typeof payload.policy === 'object' ? payload.policy : payload?.patch;
      const result = policySet({ roomId, characterId: String(payload?.characterId ?? '').trim(), patch });
      if (!result.ok) return result;
      return { ok: true, payload: { action: 'group.policy-set', ...result } };
    }
    // group.send：device+clientId 幂等（10 分钟窗口，重复直接回第一次结果，不重复落盘/不占限频）。
    const deviceId = String(session?.deviceId ?? '').slice(0, 64);
    const clientId = String(payload?.clientId ?? '').trim().slice(0, 128);
    const idemKey = deviceId && clientId ? `${deviceId}\u0000${clientId}` : '';
    const at = nowMs();
    if (idemKey) {
      pruneSendIdempotency(at);
      const hit = sendIdempotency.get(idemKey);
      if (hit?.payload) return { ok: true, payload: { ...hit.payload, duplicate: true } };
    }
    const imageMeta = mediaFromPayload('image', payload?.image);
    if (!imageMeta.ok) return imageMeta;
    const fileMeta = mediaFromPayload('file', payload?.file);
    if (!fileMeta.ok) return fileMeta;
    const result = sendOwner({
      roomId: String(payload?.roomId ?? '').trim(),
      text: String(payload?.text ?? ''),
      image: imageMeta.value,
      file: fileMeta.value,
      replyTo: String(payload?.replyTo ?? payload?.quoteId ?? '').trim(),
    });
    if (!result.ok) return result;
    const out = {
      action: 'group.result',
      roomId: result.message.roomId,
      message: result.message,
      topic: result.room?.topic || null,
      deviceId,
      ...(clientId ? { clientId } : {}),
    };
    if (idemKey) sendIdempotency.set(idemKey, { at, payload: out });
    return { ok: true, payload: out };
  }

  return {
    paths: { root, mobileDir, groupsFile, groupsDir, auditFile, backupDir },
    ensureDefaultRoom,
    list,
    status,
    sync,
    sendOwner,
    appendCharacterMessage,
    create,
    rename,
    setMembers,
    settings,
    clear,
    remove,
    auditTail,
    mobileAction,
    readAvatar,
    chatPolicyRuntime,
    tickGroupPolicies,
    // 测试/诊断用：只读状态，不改变行为。
    _state: { speechState, dispatchState, lastDispatch },
    // P62-R10：话题/投递块的只读测试入口（不写盘；groupBlock 只读消息文件）。
    _test: {
      groupBlock,
      recentGroupLines,
      topicOf: (room, at = nowMs()) => currentTopicOf(room, at),
      topicLine,
    },
  };
}
