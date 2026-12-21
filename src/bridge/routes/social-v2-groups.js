/**
 * @file src/bridge/routes/social-v2-groups.js
 * @role 二代仿真：群列表 / 群成员 / 群历史（只读，P13-R2）
 * @exports createSocialV2GroupReadRoutes
 * @note 必须带会话令牌（x-agent-token）。只回当前模式允许的群（白名单）；
 *       结果有硬上限，历史正文截断；SnowLuma 不支持的动作回 `GROUP_API_UNSUPPORTED`。
 */
const GROUP_LIMITS = Object.freeze({
  groups: 200,
  members: 200,
  history: 50,
  textChars: 200,
});

function clampLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

function cleanText(value, max = GROUP_LIMITS.textChars) {
  let text = String(value ?? '');
  text = text.replace(/\[CQ:[^\]]*\]/g, '[媒体]').replace(/\s+/g, ' ').trim();
  if (text.length > max) text = `${text.slice(0, max)}…`;
  return text;
}

function messageText(message) {
  if (typeof message?.raw_message === 'string' && message.raw_message.trim()) return cleanText(message.raw_message);
  const segments = Array.isArray(message?.message) ? message.message : [];
  const parts = [];
  for (const segment of segments) {
    if (!segment || typeof segment !== 'object') continue;
    if (segment.type === 'text') parts.push(String(segment.data?.text ?? ''));
    else parts.push(`[${segment.type || '媒体'}]`);
  }
  return cleanText(parts.join('') || message?.message);
}

export function createSocialV2GroupReadRoutes(deps) {
  const {
    getCfg, readBody, log,
    agentTokenOk, v2SessionAllowed, isSessionAllowed,
  } = deps;
  for (const [name, value] of Object.entries({ getCfg, readBody, log, agentTokenOk, v2SessionAllowed, isSessionAllowed })) {
    if (!value) throw new Error(`createSocialV2GroupReadRoutes: 缺少依赖 ${name}`);
  }

  function snowLuma() {
    const cfg = getCfg();
    return {
      url: String(cfg?.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
      token: String(cfg?.snowluma?.accessToken || ''),
    };
  }

  /** 调 SnowLuma 的 OneBot 动作；失败只回 code/error，不抛。 */
  async function onebot(action, params = {}) {
    const { url, token } = snowLuma();
    let res;
    try {
      res = await fetch(`${url}/${action}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(params ?? {}),
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      return { ok: false, code: 'GROUP_API_FAILED', error: `SnowLuma ${action} 请求失败：${String(error?.message ?? error).slice(0, 160)}` };
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.status !== 'ok' || body?.retcode !== 0) {
      const wording = String(body?.wording ?? body?.message ?? '');
      const unsupported = res.status === 404 || res.status === 405
        || /not\s*(support|implement)|unsupported|unknown action/i.test(wording);
      const code = unsupported ? 'GROUP_API_UNSUPPORTED' : 'GROUP_API_FAILED';
      log(`[socialV2] ${action} 失败：${wording || `HTTP ${res.status}`}`);
      return { ok: false, code, error: `SnowLuma ${action} 失败：${wording || `HTTP ${res.status}`}` };
    }
    return { ok: true, data: body.data };
  }

  /** 统一鉴权：key + 会话令牌必须都有；越权/跨模式一律拒。 */
  function authorize(req, body) {
    const key = String(body?.key ?? '').trim();
    const token = String(req.headers['x-agent-token'] ?? '').trim();
    if (!key) return { error: { status: 400, body: { ok: false, code: 'GROUP_KEY_REQUIRED', error: 'key 不能为空' } } };
    if (!token) return { error: { status: 401, body: { ok: false, code: 'GROUP_TOKEN_REQUIRED', error: '缺少会话令牌：QQ 工具必须带 x-agent-token' } } };
    if (!agentTokenOk(key, token)) return { error: { status: 403, body: { ok: false, code: 'GROUP_TOKEN_INVALID', error: 'agent token 无效或已过期' } } };
    if (!v2SessionAllowed(key)) return { error: { status: 403, body: { ok: false, code: 'GROUP_SESSION_DENIED', error: '目标不在当前模式允许范围内' } } };
    return { key };
  }

  async function groupList(req, res, url, sendJson) {
    const body = await readBody(req);
    const auth = authorize(req, body);
    if (auth.error) { sendJson(auth.error.body, auth.error.status); return; }
    const limit = clampLimit(body?.limit, GROUP_LIMITS.groups, GROUP_LIMITS.groups);
    const result = await onebot('get_group_list');
    if (!result.ok) { sendJson({ ok: false, code: result.code, error: result.error }, 502); return; }
    const list = Array.isArray(result.data) ? result.data : [];
    const groups = list
      .map((item) => ({ groupId: String(item?.group_id ?? ''), groupName: cleanText(item?.group_name, 60) }))
      .filter((item) => item.groupId && isSessionAllowed(`group:${item.groupId}`))
      .slice(0, limit);
    sendJson({ ok: true, key: auth.key, groups, count: groups.length, total: list.length, truncated: list.length > groups.length });
  }

  async function groupMembers(req, res, url, sendJson) {
    const body = await readBody(req);
    const auth = authorize(req, body);
    if (auth.error) { sendJson(auth.error.body, auth.error.status); return; }
    const groupId = String(body?.groupId ?? '').trim();
    if (!/^\d{5,20}$/.test(groupId)) { sendJson({ ok: false, code: 'GROUP_ID_INVALID', error: 'groupId 必须是群号' }, 400); return; }
    if (!isSessionAllowed(`group:${groupId}`)) { sendJson({ ok: false, code: 'GROUP_NOT_ALLOWED', error: '这个群不在白名单/当前模式范围内' }, 403); return; }
    const limit = clampLimit(body?.limit, GROUP_LIMITS.members, GROUP_LIMITS.members);
    const result = await onebot('get_group_member_list', { group_id: Number(groupId) });
    if (!result.ok) { sendJson({ ok: false, code: result.code, error: result.error }, 502); return; }
    const list = Array.isArray(result.data) ? result.data : [];
    const members = list.slice(0, limit).map((item) => ({
      userId: String(item?.user_id ?? ''),
      nickname: cleanText(item?.nickname, 40),
      card: cleanText(item?.card, 40),
      role: String(item?.role ?? ''),
    }));
    sendJson({ ok: true, key: auth.key, groupId, members, count: members.length, total: list.length, truncated: list.length > members.length });
  }

  async function groupHistory(req, res, url, sendJson) {
    const body = await readBody(req);
    const auth = authorize(req, body);
    if (auth.error) { sendJson(auth.error.body, auth.error.status); return; }
    const groupId = String(body?.groupId ?? '').trim();
    if (!/^\d{5,20}$/.test(groupId)) { sendJson({ ok: false, code: 'GROUP_ID_INVALID', error: 'groupId 必须是群号' }, 400); return; }
    if (!isSessionAllowed(`group:${groupId}`)) { sendJson({ ok: false, code: 'GROUP_NOT_ALLOWED', error: '这个群不在白名单/当前模式范围内' }, 403); return; }
    const limit = clampLimit(body?.limit, 20, GROUP_LIMITS.history);
    const params = { group_id: Number(groupId), count: limit };
    if (body?.messageSeq != null && /^\d+$/.test(String(body.messageSeq))) params.message_seq = Number(body.messageSeq);
    const result = await onebot('get_group_msg_history', params);
    if (!result.ok) {
      const status = result.code === 'GROUP_API_UNSUPPORTED' ? 200 : 502;
      sendJson({
        ok: false,
        code: result.code,
        error: result.error,
        hint: result.code === 'GROUP_API_UNSUPPORTED' ? '当前 SnowLuma 没实现群历史；换用 qq_read 看当前会话的最近消息' : undefined,
      }, status);
      return;
    }
    const raw = Array.isArray(result.data) ? result.data : (Array.isArray(result.data?.messages) ? result.data.messages : []);
    const messages = raw.slice(-limit).map((item) => ({
      messageId: item?.message_id != null ? String(item.message_id) : '',
      time: Number(item?.time) || 0,
      userId: String(item?.sender?.user_id ?? ''),
      nickname: cleanText(item?.sender?.card || item?.sender?.nickname, 40),
      text: messageText(item),
    }));
    sendJson({ ok: true, key: auth.key, groupId, messages, count: messages.length, total: raw.length, truncated: raw.length > messages.length });
  }

  return { groupList, groupMembers, groupHistory, GROUP_LIMITS };
}
