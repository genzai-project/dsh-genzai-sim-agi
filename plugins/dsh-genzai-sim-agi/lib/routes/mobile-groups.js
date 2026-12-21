/**
 * @file lib/routes/mobile-groups.js
 * @role P59-R15 桌面端群聊接口：GET 房间/状态（可选一个房间的消息），POST 房间管理/主人发言。
 * @exports createMobileGroupsHandlers
 * @depends ../plugin-utils.js（readJsonObject）, ../../../../src/mobile/groups.js（默认房间 id）
 * @note 鉴权与控制台 API 一致（register.js 已做回环 + 同源 + JSON）；本文件只做动作分发。
 *       响应只给房间/设置/成员/消息白名单字段，**不回**路径、令牌、目录。
 * @ai 改这个文件前：① 错误一律 {ok:false, code, error, hint}，status 透传 service 的；
 *     ② 不认识的动作回 GROUP_ACTION，不要静默 200；③ 新增动作先加到 service 再用。
 */
import { readJsonObject } from '../plugin-utils.js';

const ACTIONS = Object.freeze(['create', 'rename', 'members', 'settings', 'clear', 'send', 'remove']);

function failBody(result) {
  return {
    ok: false,
    code: String(result?.code ?? 'GROUP_ACTION'),
    error: String(result?.error ?? '群操作失败'),
    hint: String(result?.hint ?? ''),
  };
}

function statusOf(result) {
  return Number(result?.status) || 400;
}

export function createMobileGroupsHandlers({ json, readBody, groups }) {
  if (typeof json !== 'function' || typeof readBody !== 'function') {
    throw new Error('createMobileGroupsHandlers: 缺少 json/readBody');
  }
  if (!groups || typeof groups.list !== 'function' || typeof groups.sendOwner !== 'function') {
    throw new Error('createMobileGroupsHandlers: 缺少 groups 服务');
  }

  async function handleGet(req, res, url) {
    const listed = groups.list();
    if (!listed.ok) { json(res, statusOf(listed), failBody(listed)); return; }
    const status = groups.status();
    const search = url?.searchParams ?? null;
    const roomId = String(search?.get('roomId') ?? '').trim();
    const body = {
      ok: true,
      enabled: listed.enabled,
      defaultRoomId: listed.defaultRoomId,
      rooms: listed.rooms,
      roomCount: listed.roomCount,
      memberCount: listed.memberCount,
      status: status.ok ? {
        enabled: status.enabled,
        defaultRoomId: status.defaultRoomId,
        roomCount: status.roomCount,
        memberCount: status.memberCount,
        messages: status.messages,
        lastMessageAt: status.lastMessageAt,
      } : {},
      now: listed.now,
    };
    if (roomId) {
      const synced = groups.sync({
        roomId,
        since: String(search?.get('since') ?? '').trim(),
        limit: search?.get('limit'),
      });
      if (!synced.ok) { json(res, statusOf(synced), failBody(synced)); return; }
      body.roomId = synced.roomId;
      body.messages = synced.messages;
      body.lastMessageId = synced.lastMessageId;
      body.hasMore = synced.hasMore;
    }
    json(res, 200, body);
  }

  async function handlePost(req, res) {
    let body;
    try {
      body = await readJsonObject(readBody, req);
    } catch {
      json(res, 400, { ok: false, code: 'GROUP_JSON', error: '请求体不是合法 JSON', hint: '刷新页面后再试' });
      return;
    }
    const action = String(body?.action ?? '').trim();
    if (!ACTIONS.includes(action)) {
      json(res, 400, { ok: false, code: 'GROUP_ACTION', error: `未知动作：${action || '（空）'}`, hint: `只支持 ${ACTIONS.join(' / ')}` });
      return;
    }
    let result;
    if (action === 'create') result = groups.create({ name: body?.name });
    else if (action === 'rename') result = groups.rename({ roomId: body?.roomId, name: body?.name });
    else if (action === 'members') result = groups.setMembers({ roomId: body?.roomId, add: body?.add, remove: body?.remove });
    else if (action === 'settings') result = groups.settings({ roomId: body?.roomId, settings: body?.settings });
    else if (action === 'clear') result = groups.clear({ roomId: body?.roomId });
    else if (action === 'remove') result = groups.remove({ roomId: body?.roomId });
    else result = groups.sendOwner({ roomId: body?.roomId, text: body?.text });
    if (!result || result.ok !== true) {
      const payload = failBody(result);
      if (Number(result?.until) > 0) payload.retryAfterMs = Math.max(0, Number(result.until) - Date.now());
      json(res, statusOf(result), payload);
      return;
    }
    if (action === 'send') {
      json(res, 200, { ok: true, room: result.room ? { id: result.room.id, name: result.room.name } : null, message: result.message ?? null });
      return;
    }
    if (action === 'clear') {
      json(res, 200, { ok: true, roomId: result.roomId, cleared: result.cleared });
      return;
    }
    if (action === 'remove') {
      json(res, 200, { ok: true, roomId: result.roomId, removed: result.removed === true });
      return;
    }
    json(res, 200, { ok: true, room: result.room ?? null });
  }

  async function mobileGroups(req, res, url) {
    if (req.method === 'GET') return handleGet(req, res, url);
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'GROUP_METHOD', error: `不支持 ${req.method}`, hint: 'GET 读房间/状态；POST 做管理或发言' });
      return;
    }
    return handlePost(req, res);
  }

  return { mobileGroups };
}
