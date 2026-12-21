/**
 * @file src/bridge/routes/social-v2-qq-note.js
 * @role 会话技巧文件（QQ notes）的桥接端点：GET 只读 / POST 读写
 * @exports createSocialV2QqNoteRoutes
 * @note 权限：QQ 会话只能读写自己 key；主循环（subsystem:main 令牌）可读全部、可写全部；
 *       控制台令牌（不带 agent token）只读；B站/工作/画画没有这个工具面，令牌也一律 403。
 * @note 存储逻辑全在 src/qq-notes.js（纯逻辑 + 文件 store）；这里只做鉴权、参数校验和错误映射。
 *       错误契约 `{ok:false, code, error, hint}` + 400/403/404/413/500；不把绝对路径回给调用方。
 */
import {
  normalizeNoteKey, readNote, writeNote, appendNote, removeNote, listNotes, noteStatusFor,
} from '../../qq-notes.js';
import { parseSessionKey } from '../../qq-key.js';
import { sessionNoteReadable, vacuumSafeNote, vacuumSafeNoteResult, vacuumSafeNoteItems } from '../../memory-policy.js';

const ACTIONS = new Set(['list', 'read', 'write', 'append', 'remove']);

function looksLikeConversationKey(value) {
  // 只判断「看起来像 QQ 会话 key」，具体 id 合法性交给 normalizeNoteKey → QQ_NOTE_KEY 400。
  return /^(?:qq:\d{5,12}:)?(?:group|private)\s*[：:]/i.test(String(value ?? '').trim());
}

function headerToken(req) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return '';
  return String(headers['x-agent-token'] ?? '').trim();
}

function sendError(sendJson, status, code, error, hint = '') {
  sendJson({
    ok: false,
    code: String(code || 'QQ_NOTE_ERROR'),
    error: String(error || '技巧文件操作失败'),
    hint: String(hint || ''),
  }, status);
}

export function createSocialV2QqNoteRoutes(deps = {}) {
  const {
    readBody,
    agentTokenOk,
    v2SessionAllowed = null,
    principalFor = null,
    currentCharacterDir,
    // P59-R11：QQ 会话 key → 通道角色目录（没有通道时回退当前角色，单角色不变）。
    characterDirForKey = null,
    // P58-R11：按请求令牌反解角色；不给 = 回落当前角色（单角色不变）。
    resolveRequestCharacter = null,
    log = () => {},
  } = deps;
  for (const [name, value] of Object.entries({
    readBody, agentTokenOk, currentCharacterDir,
  })) {
    if (typeof value !== 'function') throw new Error(`createSocialV2QqNoteRoutes: 缺少依赖 ${name}`);
  }

  function characterDirOf(token = '') {
    const bearer = String(token ?? '').trim();
    if (bearer && typeof resolveRequestCharacter === 'function') {
      try {
        const routed = resolveRequestCharacter(bearer);
        if (routed?.dir) return String(routed.dir);
      } catch {}
    }
    let dir = '';
    try { dir = String(currentCharacterDir() ?? '').trim(); } catch { dir = ''; }
    return dir;
  }

  /**
   * 解析调用方身份。返回 `{principal}` 或 `{error:{status,code,error,hint}}`。
   * console = 带了控制台令牌但没带 agent token（桥接前置关卡已校验控制台令牌）。
   */
  function resolveIdentity(rawKey, token, method) {
    const consolePrincipal = { id: 'console', kind: 'console', key: '' };
    if (!token) {
      if (method !== 'GET') {
        return {
          error: {
            status: 403,
            code: 'CONSOLE_READ_ONLY',
            error: '控制台令牌只能读技巧文件',
            hint: '写入请用 QQ 会话的 home_qq_note（带会话令牌），或由主循环写',
          },
        };
      }
      return { principal: consolePrincipal };
    }
    if (looksLikeConversationKey(rawKey)) {
      let canonical = '';
      try { canonical = normalizeNoteKey(rawKey); } catch (error) {
        return { error: { status: 400, code: 'QQ_NOTE_KEY', error: error.error || error.message, hint: error.hint || '' } };
      }
      if (!agentTokenOk(canonical, token) && !agentTokenOk(rawKey, token)) {
        return {
          error: {
            status: 403,
            code: 'AGENT_TOKEN_INVALID',
            error: 'agent token 无效',
            hint: '令牌只属于当前会话；不要跨会话/跨子系统使用',
          },
        };
      }
      if (typeof v2SessionAllowed === 'function' && !v2SessionAllowed(canonical)) {
        return {
          error: {
            status: 403,
            code: 'QQ_NOTE_SCOPE',
            error: '这个会话不在当前模式允许范围内',
            hint: '等会话恢复允许后再读写',
          },
        };
      }
      return { principal: { id: 'qq', kind: 'qq', key: canonical } };
    }
    const principal = typeof principalFor === 'function' ? principalFor(rawKey, token) : null;
    if (!principal) {
      return {
        error: {
          status: 403,
          code: 'AGENT_TOKEN_INVALID',
          error: '会话令牌无效',
          hint: '只认当前角色的主循环/子系统令牌；QQ 请用本会话 key',
        },
      };
    }
    if (principal.id !== 'main') {
      return {
        error: {
          status: 403,
          code: 'QQ_NOTE_SCOPE',
          error: '只有主循环可以跨 key 读写技巧文件',
          hint: 'QQ/B站/工作/画画只能读写自己的 key；主循环用 subsystem:main',
        },
      };
    }
    return { principal };
  }

  async function qqNote(req, res, url, sendJson) {
    const method = String(req?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') {
      sendError(sendJson, 405, 'QQ_NOTE_METHOD', '只接受 GET / POST', 'GET 只读；POST 传 action');
      return;
    }

    let body = {};
    if (method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch {
        sendError(sendJson, 400, 'QQ_NOTE_JSON', '请求体不是合法 JSON', 'POST 必须是 JSON 对象');
        return;
      }
      if (typeof raw === 'string') {
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          sendError(sendJson, 400, 'QQ_NOTE_JSON', '请求体不是合法 JSON', 'POST 必须是 JSON 对象');
          return;
        }
      } else if (raw && typeof raw === 'object') {
        body = raw;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
    }

    const rawKey = String((method === 'GET' ? url.searchParams.get('key') : body.key) ?? '').trim();
    if (!rawKey) {
      sendError(sendJson, 400, 'QQ_NOTE_KEY', 'key 不能为空', 'QQ 会话传自己的 group:<群号>/private:<QQ号>；主循环传 subsystem:main');
      return;
    }

    const token = headerToken(req);
    const identity = resolveIdentity(rawKey, token, method);
    if (identity.error) {
      sendError(sendJson, identity.error.status, identity.error.code, identity.error.error, identity.error.hint);
      return;
    }
    const principal = identity.principal;

    const actionRaw = method === 'GET'
      ? (url.searchParams.get('action') || 'read')
      : (body.action || 'read');
    const action = String(actionRaw ?? '').trim().toLowerCase();
    if (!ACTIONS.has(action)) {
      sendError(sendJson, 400, 'QQ_NOTE_ACTION', `未知 action：${String(actionRaw ?? '').slice(0, 20)}`, '支持 list / read / write / append / remove');
      return;
    }
    if (principal.id === 'console' && action !== 'list' && action !== 'read') {
      sendError(sendJson, 403, 'CONSOLE_READ_ONLY', '控制台令牌只能读技巧文件', '写入走 QQ 会话的 home_qq_note 或主循环');
      return;
    }

    // targetKey：QQ 缺省=自己、传了必须等于自己；主循环必传；控制台缺省按 key 读。
    const targetRaw = String((method === 'GET' ? url.searchParams.get('targetKey') : body.targetKey) ?? '').trim();
    let targetKey = '';
    if (principal.id === 'qq') {
      if (targetRaw) {
        let other = '';
        try { other = normalizeNoteKey(targetRaw); } catch (error) {
          sendError(sendJson, 400, 'QQ_NOTE_KEY', error.error || error.message, error.hint || '');
          return;
        }
        if (other !== principal.key) {
          sendError(sendJson, 403, 'QQ_NOTE_SCOPE', '只能读写自己会话的技巧文件', '别的群/私聊请回它自己的会话里操作');
          return;
        }
      }
      targetKey = principal.key;
    } else if (principal.id === 'main') {
      if (!targetRaw) {
        sendError(sendJson, 400, 'QQ_NOTE_TARGET', '主循环必须传 targetKey', 'targetKey=group:<群号> 或 private:<QQ号>');
        return;
      }
      try { targetKey = normalizeNoteKey(targetRaw); } catch (error) {
        sendError(sendJson, 400, 'QQ_NOTE_KEY', error.error || error.message, error.hint || '');
        return;
      }
    } else { // console
      if (targetRaw) {
        try { targetKey = normalizeNoteKey(targetRaw); } catch (error) {
          sendError(sendJson, 400, 'QQ_NOTE_KEY', error.error || error.message, error.hint || '');
          return;
        }
      } else if (action !== 'list') {
        try { targetKey = normalizeNoteKey(rawKey); } catch {
          sendError(sendJson, 400, 'QQ_NOTE_TARGET', '控制台读单个会话要传 targetKey', 'targetKey=group:<群号> 或 private:<QQ号>');
          return;
        }
      }
    }

    const chDir = (() => {
      if (principal.kind === 'qq' && typeof characterDirForKey === 'function') {
        try {
          const scoped = String(characterDirForKey(principal.key) || '').trim();
          if (scoped) return scoped;
        } catch {}
      }
      return characterDirOf(token);
    })();
    if (!chDir) {
      sendError(sendJson, 500, 'QQ_NOTE_NO_CHARACTER', '还没有当前角色', '先在角色卡页建一个角色，再读写技巧');
      return;
    }

    // P74-R3：小抄读写也走统一记忆策略（读者×目标会话）。普通 QQ 只能本会话；主循环/控制台按需只读；
    // 群永远读不到私聊或其他群的小抄（旧代码已按 key 限制，这里把判定收口到 policy 并兜住以后新增动作）。
    if (action !== 'list') {
      const reader = principal.id === 'main' ? 'main' : (principal.id === 'console' ? 'owner-console' : '');
      const allowed = principal.id === 'qq'
        ? sessionNoteReadable({ principal: { id: 'qq' }, key: principal.key, targetKey, mode: 'default' })
        : sessionNoteReadable({ reader, key: '', targetKey, mode: 'on-demand' });
      if (!allowed) {
        sendError(sendJson, 403, 'QQ_NOTE_SCOPE', '当前读者/会话不能访问这个技巧文件', '普通会话只能读写自己的 key；别的会话请回它自己的会话里操作');
        return;
      }
    }

    try {
      if (action === 'list') {
        const listed = listNotes(chDir);
        const items = vacuumSafeNoteItems(principal.id === 'qq'
          ? listed.items.filter((item) => item.key === principal.key)
          : listed.items);
        sendJson({
          ok: true,
          action: 'list',
          principal: principal.id,
          items,
          count: items.length,
          updatedAt: items[0]?.updatedAt || '',
        });
        return;
      }
      if (action === 'read') {
        const note = vacuumSafeNote(readNote(chDir, targetKey));
        sendJson({
          ok: true,
          action: 'read',
          principal: principal.id,
          key: note.key,
          file: note.file,
          count: note.count,
          chars: note.chars,
          updatedAt: note.updatedAt,
          body: note.body,
          entries: note.entries,
        });
        return;
      }
      if (action === 'write') {
        const result = vacuumSafeNoteResult(writeNote(chDir, targetKey, body.body));
        sendJson({
          ok: true,
          action: 'write',
          principal: principal.id,
          key: result.key,
          file: result.file,
          count: result.count,
          chars: result.chars,
          updatedAt: result.updatedAt,
          body: result.body,
          entries: result.entries,
        });
        return;
      }
      if (action === 'append') {
        const result = vacuumSafeNoteResult(appendNote(chDir, targetKey, {
          term: body.term,
          meaning: body.meaning,
          confirmed: typeof body.confirmed === 'boolean' ? body.confirmed : undefined,
          section: body.section,
        }));
        sendJson({
          ok: true,
          action: 'append',
          principal: principal.id,
          key: result.key,
          file: result.file,
          count: result.count,
          chars: result.chars,
          updatedAt: result.updatedAt,
          entry: result.entry,
          added: result.added,
          merged: result.merged,
          entries: result.entries,
        });
        return;
      }
      // remove
      const result = vacuumSafeNoteResult(removeNote(chDir, targetKey, { term: body.term, section: body.section }));
      sendJson({
        ok: true,
        action: 'remove',
        principal: principal.id,
        key: result.key,
        file: result.file,
        count: result.count,
        chars: result.chars,
        updatedAt: result.updatedAt,
        removed: result.removed,
        archived: result.archived,
        entries: result.entries,
      });
    } catch (error) {
      const code = String(error?.code || '');
      if (code.startsWith('QQ_NOTE_')) {
        sendError(sendJson, error.status || noteStatusFor(code), code, error.error || error.message, error.hint);
        return;
      }
      try { log(`[qq-note] ${action} 失败：${error?.message ?? error}`); } catch {}
      sendError(sendJson, 500, 'QQ_NOTE_INTERNAL', '技巧文件操作失败', '稍后重试；持续失败检查角色目录权限');
    }
  }

  return { qqNote };
}
