/**
 * @file src/bridge/wechat/note-routes.js
 * @role P73-S5：`/api/wechat/note` 桥接端点（home_wechat_note 的落地；微信会话小抄读写）
 * @exports createWechatNoteRoutes
 * @note 权限（同 home_qq_note 规矩）：
 *   - 微信会话：只能读写自己令牌绑定的 key（x-agent-token = S4 微信会话令牌 wxs_...）；
 *     若带的是角色级 `wechat` 角色令牌，则必须同时用 body.token 的微信会话令牌绑定 key。
 *   - 主循环（subsystem:main 角色令牌）：可跨 key，targetKey 必传；
 *   - 控制台（只有控制台令牌、无 x-agent-token）：只读 list/read；写 403 CONSOLE_READ_ONLY。
 *   错误契约 `{ok:false, code, error, hint}` + 400/403/404/413/500；不吐绝对路径、不吐令牌。
 */
import {
  normalizeWechatNoteKey, readWechatNote, writeWechatNote, appendWechatNote, removeWechatNote,
  listWechatNotes, wechatNoteStatusFor,
} from '../../wechat-notes.js';
import { sessionNoteReadable, vacuumSafeNote, vacuumSafeNoteResult, vacuumSafeNoteItems } from '../../memory-policy.js';

const ACTIONS = new Set(['list', 'read', 'write', 'append', 'remove']);

function sendError(sendJson, status, code, error, hint = '') {
  sendJson({ ok: false, code: String(code || 'WECHAT_NOTE_ERROR'), error: String(error || '微信小抄操作失败'), hint: String(hint || '') }, status);
}

function headerToken(req) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return '';
  return String(headers['x-agent-token'] ?? '').trim();
}

export function createWechatNoteRoutes(deps = {}) {
  const {
    readBody, svc, currentCharacterDir = () => '', characterDirForToken = null, characterDirById = null, log = () => {},
  } = deps;
  if (typeof readBody !== 'function') throw new Error('createWechatNoteRoutes: 缺少 readBody');
  if (!svc || typeof svc.verifyWechatSessionToken !== 'function') throw new Error('createWechatNoteRoutes: 缺少 svc');

  function dirFor(identity) {
    // 微信会话令牌带 characterId：按令牌绑定角色取目录；角色不存在 → 拒绝（不回落当前角色，防跨角色）。
    if (identity.kind === 'wechat' && identity.characterId) {
      if (typeof characterDirById !== 'function') return '';
      try { return String(characterDirById(identity.characterId) || ''); } catch { return ''; }
    }
    if (identity.headerToken && typeof characterDirForToken === 'function') {
      try { const routed = characterDirForToken(identity.headerToken); if (routed?.dir) return String(routed.dir); } catch {}
    }
    try { return String(currentCharacterDir() || ''); } catch { return ''; }
  }

  function resolveIdentity(header, body) {
    const rawKey = String((body && (body.key ?? body.targetKey)) ?? '').trim();
    if (!header) {
      // 控制台：外层 console-server 已校验控制台令牌。
      return { ok: true, identity: { kind: 'console', id: 'console', key: '', headerToken: '', isConsole: true }, rawKey };
    }
    // 1) 微信会话令牌（wx_* / home_wechat_note 共用）
    const wx = svc.verifyWechatSessionToken(header, { touch: false });
    if (wx?.ok) {
      return { ok: true, identity: { kind: 'wechat', id: 'wechat', key: String(wx.record.key || ''), characterId: String(wx.record.characterId || ''), headerToken: header }, rawKey, boundKey: String(wx.record.key || '') };
    }
    // 2) 角色令牌：main 可跨 key；wechat 角色令牌需再带会话令牌绑定 key
    let routed = null;
    if (typeof characterDirForToken === 'function') { try { routed = characterDirForToken(header); } catch {} }
    if (routed?.subsystemId === 'main') {
      return { ok: true, identity: { kind: 'main', id: 'main', key: '', headerToken: header, resolvedCharacterId: String(routed.id || '') }, rawKey };
    }
    if (routed?.subsystemId === 'wechat') {
      const sessionToken = String(body?.token ?? '').trim();
      if (sessionToken && sessionToken !== header) {
        const w2 = svc.verifyWechatSessionToken(sessionToken, { touch: false });
        if (w2?.ok && (!w2.record.characterId || !routed.id || w2.record.characterId === routed.id)) {
          return { ok: true, identity: { kind: 'wechat', id: 'wechat', key: String(w2.record.key || ''), characterId: String(w2.record.characterId || routed.id || ''), resolvedCharacterId: String(routed.id || ''), headerToken: sessionToken }, rawKey, boundKey: String(w2.record.key || '') };
        }
      }
      return { ok: false, status: 403, code: 'WECHAT_NOTE_TOKEN', error: '微信小抄要用【会话令牌】（它会绑定当前会话）', hint: 'home_wechat_note 的 token 参数请传唤醒提示里的【会话令牌】，不要传角色令牌' };
    }
    return { ok: false, status: 403, code: 'AGENT_TOKEN_INVALID', error: '令牌无效', hint: '只认当前微信会话令牌；主循环用角色 main 令牌；不要跨角色使用' };
  }

  async function note(req, res, url, sendJson) {
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') { sendError(sendJson, 405, 'WECHAT_NOTE_METHOD', '只接受 GET / POST', 'GET 只读；POST 传 action'); return; }
    let body = {};
    if (method === 'POST') {
      let raw;
      try { raw = await readBody(req); } catch { sendError(sendJson, 400, 'WECHAT_NOTE_JSON', '请求体不是合法 JSON', 'POST 必须是 JSON 对象'); return; }
      if (typeof raw === 'string') {
        try { body = JSON.parse(raw || '{}'); } catch { sendError(sendJson, 400, 'WECHAT_NOTE_JSON', '请求体不是合法 JSON', 'POST 必须是 JSON 对象'); return; }
      } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) body = raw;
      else { sendError(sendJson, 400, 'WECHAT_NOTE_JSON', '请求体不是合法 JSON 对象', 'POST 必须是 JSON 对象'); return; }
    } else {
      body = {
        key: url.searchParams.get('key') || '',
        targetKey: url.searchParams.get('targetKey') || '',
        action: url.searchParams.get('action') || 'read',
      };
    }
    const actionRaw = method === 'GET' ? (url.searchParams.get('action') || 'read') : (body.action || 'read');
    const action = String(actionRaw ?? '').trim().toLowerCase();
    if (!ACTIONS.has(action)) { sendError(sendJson, 400, 'WECHAT_NOTE_ACTION', `未知 action：${String(actionRaw ?? '').slice(0, 20)}`, '支持 list / read / write / append / remove'); return; }

    const header = headerToken(req);
    const resolved = resolveIdentity(header, body);
    if (!resolved.ok) { sendError(sendJson, resolved.status, resolved.code, resolved.error, resolved.hint); return; }
    const identity = resolved.identity;
    if (identity.kind === 'console' && action !== 'list' && action !== 'read') {
      sendError(sendJson, 403, 'CONSOLE_READ_ONLY', '控制台只能读微信小抄', '写入走微信会话的 home_wechat_note 或主循环'); return;
    }

    const rawKey = String(method === 'GET' ? (url.searchParams.get('key') || '') : (body.key ?? '')).trim();
    const targetRaw = String(method === 'GET' ? (url.searchParams.get('targetKey') || '') : (body.targetKey ?? '')).trim();
    let targetKey = '';
    if (identity.kind === 'wechat') {
      if (rawKey) {
        let given = '';
        try { given = normalizeWechatNoteKey(rawKey); } catch (error) { sendError(sendJson, 400, 'WECHAT_NOTE_KEY', error.error || error.message, error.hint || ''); return; }
        if (given !== identity.key && given !== shortKeyOf(identity.key)) {
          sendError(sendJson, 403, 'WECHAT_NOTE_SCOPE', '只能读写自己会话的小抄', '别的群/私聊要在它自己的会话里操作'); return;
        }
      }
      if (targetRaw) {
        let other = '';
        try { other = normalizeWechatNoteKey(targetRaw); } catch (error) { sendError(sendJson, 400, 'WECHAT_NOTE_KEY', error.error || error.message, error.hint || ''); return; }
        if (other !== identity.key && other !== shortKeyOf(identity.key)) {
          sendError(sendJson, 403, 'WECHAT_NOTE_SCOPE', '只能读写自己会话的小抄', '别的群/私聊要在它自己的会话里操作'); return;
        }
      }
      targetKey = identity.key;
    } else if (identity.kind === 'main') {
      if (!targetRaw) { sendError(sendJson, 400, 'WECHAT_NOTE_TARGET', '主循环必须传 targetKey', 'targetKey=wechat:<账号>:<private|group>:<对象>' ); return; }
      try { targetKey = normalizeWechatNoteKey(targetRaw); } catch (error) { sendError(sendJson, 400, 'WECHAT_NOTE_KEY', error.error || error.message, error.hint || ''); return; }
    } else {
      if (targetRaw) {
        try { targetKey = normalizeWechatNoteKey(targetRaw); } catch (error) { sendError(sendJson, 400, 'WECHAT_NOTE_KEY', error.error || error.message, error.hint || ''); return; }
      } else if (action !== 'list') {
        sendError(sendJson, 400, 'WECHAT_NOTE_TARGET', '控制台读单个会话要传 targetKey', 'targetKey=wechat:<账号>:<private|group>:<对象>'); return;
      }
    }

    const chDir = dirFor(identity);
    if (!chDir) { sendError(sendJson, 403, 'WECHAT_NOTE_SCOPE', '令牌与角色不一致，或还没有当前角色', '用当前角色自己的微信会话令牌/角色令牌'); return; }

    // P74-R3：微信小抄同样走统一记忆策略。微信会话只本会话；主循环/控制台按需只读；群读不到私聊或别的群。
    if (action !== 'list') {
      const allowed = identity.kind === 'wechat'
        ? sessionNoteReadable({ principal: { id: 'wechat' }, key: identity.key, targetKey, mode: 'default' })
        : sessionNoteReadable({ reader: identity.kind === 'main' ? 'main' : 'owner-console', key: '', targetKey, mode: 'on-demand' });
      if (!allowed) {
        sendError(sendJson, 403, 'WECHAT_NOTE_SCOPE', '当前读者/会话不能访问这个小抄', '微信会话只能读写自己的 key；主循环/控制台按需只读'); return;
      }
    }

    try {
      if (action === 'list') {
        const listed = listWechatNotes(chDir);
        const items = vacuumSafeNoteItems(identity.kind === 'wechat'
          ? listed.items.filter((item) => item.key === identity.key || item.key === shortKeyOf(identity.key))
          : listed.items);
        sendJson({ ok: true, action: 'list', principal: identity.id, items, count: items.length, updatedAt: items[0]?.updatedAt || '' });
        return;
      }
      if (action === 'read') {
        const note = vacuumSafeNote(readWechatNote(chDir, targetKey));
        sendJson({ ok: true, action: 'read', principal: identity.id, key: note.key, file: note.file, count: note.count, chars: note.chars, updatedAt: note.updatedAt, body: note.body, entries: note.entries });
        return;
      }
      if (action === 'write') {
        const result = vacuumSafeNoteResult(writeWechatNote(chDir, targetKey, body.body));
        sendJson({ ok: true, action: 'write', principal: identity.id, key: result.key, file: result.file, count: result.count, chars: result.chars, updatedAt: result.updatedAt, body: result.body, entries: result.entries });
        return;
      }
      if (action === 'append') {
        const result = vacuumSafeNoteResult(appendWechatNote(chDir, targetKey, { term: body.term, meaning: body.meaning, confirmed: typeof body.confirmed === 'boolean' ? body.confirmed : undefined, section: body.section }));
        sendJson({ ok: true, action: 'append', principal: identity.id, key: result.key, file: result.file, count: result.count, chars: result.chars, updatedAt: result.updatedAt, entry: result.entry, added: result.added, merged: result.merged, entries: result.entries });
        return;
      }
      if (action === 'remove') {
        const result = vacuumSafeNoteResult(removeWechatNote(chDir, targetKey, { term: body.term, section: body.section }));
        sendJson({ ok: true, action: 'remove', principal: identity.id, key: result.key, file: result.file, count: result.count, chars: result.chars, updatedAt: result.updatedAt, removed: result.removed, archived: result.archived, entries: result.entries });
        return;
      }
    } catch (error) {
      const code = String(error?.code || 'WECHAT_NOTE_ERROR');
      const status = Number(error?.status) || wechatNoteStatusFor(code) || 500;
      log(`[wechat-note] ${action} 失败 code=${code}`);
      sendError(sendJson, status, code, error?.error || error?.message || '微信小抄操作失败', error?.hint || '稍后重试；本次未改动文件');
    }
  }

  return { note };
}

function shortKeyOf(key) {
  const text = String(key ?? '');
  const m = /^wechat:[^:]+:(private|group):(.+)$/.exec(text);
  return m ? `${m[1]}:${m[2]}` : text;
}
