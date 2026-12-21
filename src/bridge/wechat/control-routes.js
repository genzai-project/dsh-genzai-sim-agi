/**
 * @file src/bridge/wechat/control-routes.js
 * @role P73-S7：桥接侧微信受控端点（小助手启停/重启、朋友圈预览/读取刷新/手动点赞评论发布）
 * @exports createWechatControlRoutes
 * @note 只在 console-server 的控制台令牌 + 智能体隔离之后可达：`/api/wechat/*` 默认不进
 *       agentAllowed 白名单，带 x-agent-token 的调用会被 403（CONSOLE_ONLY）；不新增旁路。
 *       朋友圈动作直接调 S4/S6 同一个 svc.moments 实例：read/manualLike/manualComment/
 *       manualPublish+publish.enabled 门控、每日上限、未知锁、审计全部同源，不绕过。
 *       返回前再按公开字段重排（剥掉 authorId 等内部字段）；不吐 token / 正文以外的内容。
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function fail(sendJson, status, code, error, hint) {
  sendJson({ ok: false, code, error, hint }, status);
}

/**
 * @param {object} deps
 * @param {object} deps.runtime createWechatRuntime 实例（用它的 controlHelper / overview）
 * @param {object} deps.svc 共享的 createWechatToolService 实例（用它的 moments 服务）
 * @param {Function} deps.readBody 读取 JSON body（console-boot 的 readBodyCached）
 * @param {Function} [deps.log]
 */
export function createWechatControlRoutes({ runtime, svc, readBody, log = () => {} } = {}) {
  if (!runtime || typeof runtime.controlHelper !== 'function') throw new Error('createWechatControlRoutes: 缺少 runtime.controlHelper');
  if (!svc || !svc.moments || typeof svc.moments.list !== 'function') throw new Error('createWechatControlRoutes: 缺少 svc.moments');
  if (typeof readBody !== 'function') throw new Error('createWechatControlRoutes: 缺少 readBody');

  async function jsonBody(req, sendJson) {
    let raw;
    try { raw = await readBody(req); } catch (error) {
      fail(sendJson, Number(error?.statusCode) || 400, 'WECHAT_INVALID_REQUEST', '请求体读不出来', '请求体必须是 JSON 对象（application/json）');
      return null;
    }
    let body = raw;
    if (typeof raw === 'string') {
      if (!raw.trim()) return {};
      try { body = JSON.parse(raw); } catch {
        fail(sendJson, 400, 'WECHAT_INVALID_REQUEST', '请求体不是合法 JSON', '请求体必须是 JSON 对象（application/json）');
        return null;
      }
    }
    if (body === undefined || body === null) return {};
    if (!isPlainObject(body)) {
      fail(sendJson, 400, 'WECHAT_INVALID_REQUEST', '请求体必须是 JSON 对象', '例如 {"action":"restart"} 或 {"momentId":"…"}');
      return null;
    }
    return body;
  }

  /** 朋友圈公开字段重排：即使上游返回内部对象，也剥掉 authorId 等字段。 */
  function publicMoments(list) {
    const map = typeof svc.moments._publicMoment === 'function' ? svc.moments._publicMoment : null;
    const out = [];
    for (const m of Array.isArray(list) ? list : []) {
      if (!isPlainObject(m) || typeof m.momentId !== 'string' || !m.momentId.trim()) continue;
      if (map) {
        try { out.push(map(m)); continue; } catch { /* 落到手工重排 */ }
      }
      out.push({
        momentId: String(m.momentId),
        authorName: typeof m.authorName === 'string' ? m.authorName : '',
        text: typeof m.text === 'string' ? m.text : '',
        timestamp: Number(m.timestamp) || 0,
        media: Array.isArray(m.media) ? m.media.map((x) => ({ mediaId: String(x?.mediaId ?? ''), type: String(x?.type ?? ''), mime: String(x?.mime ?? ''), width: Number(x?.width) || 0, height: Number(x?.height) || 0 })) : [],
        likeCount: Number(m.likeCount) || 0,
        likedByMe: m.likedByMe === true,
        comments: Array.isArray(m.comments) ? m.comments.map((c) => ({ commentId: String(c?.commentId ?? ''), authorName: String(c?.authorName ?? ''), text: String(c?.text ?? ''), timestamp: Number(c?.timestamp) || 0 })) : [],
        cursor: typeof m.cursor === 'string' ? m.cursor : '',
      });
    }
    return out;
  }

  function momentsPayload(result) {
    const r = isPlainObject(result) ? result : { ok: false, code: 'WECHAT_MOMENTS_ERROR', error: '朋友圈服务没返回结果', hint: '查看桥接日志后重试' };
    if (r.ok !== true) {
      return {
        ok: false, code: String(r.code || 'WECHAT_MOMENTS_ERROR'), error: String(r.error || '朋友圈操作失败'),
        hint: String(r.hint || '看桥接日志；失败不会自动重试'), ...(r.retryAfterMs ? { retryAfterMs: r.retryAfterMs } : {}),
      };
    }
    const moments = publicMoments(r.moments);
    return {
      ok: true, readOnly: true, moments, count: moments.length,
      snapshot: isPlainObject(r.snapshot) ? r.snapshot : {
        updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
        fetchedAt: Number(r.fetchedAt) || 0, stale: false, fromCache: false,
      },
      ...(typeof r.note === 'string' && r.note ? { note: r.note } : {}),
    };
  }

  /** POST /api/wechat/helper {action:'start'|'stop'|'restart'} */
  async function helper(req, res, url, sendJson) {
    if (req.method !== 'POST') {
      fail(sendJson, 405, 'WECHAT_HELPER_METHOD', '只支持 POST', '请求体 {"action":"start"|"stop"|"restart"}');
      return;
    }
    const body = await jsonBody(req, sendJson);
    if (!body) return;
    const action = String(body.action ?? '').trim().toLowerCase();
    if (!['start', 'stop', 'restart'].includes(action)) {
      fail(sendJson, 400, 'WECHAT_HELPER_ACTION', 'action 只支持 start / stop / restart', 'start=启动小助手，stop=停止，restart=重启');
      return;
    }
    try {
      const result = await runtime.controlHelper(action);
      sendJson(result, 200);
    } catch (error) {
      log(`[wechat] helper control failed: ${error?.name || 'Error'}`);
      fail(sendJson, 500, 'WECHAT_HELPER_ERROR', '小助手控制失败', '查看桥接日志后重试；不要连续点');
    }
  }

  /** GET /api/wechat/moments —— 只读快照（受 wechat.moments.read 门控） */
  async function momentsList(req, res, url, sendJson) {
    if (req.method !== 'GET') {
      fail(sendJson, 405, 'WECHAT_MOMENTS_METHOD', '只支持 GET', '刷新用 POST /api/wechat/moments/refresh');
      return;
    }
    try {
      sendJson(momentsPayload(await svc.moments.list({ refresh: false })), 200);
    } catch (error) {
      log(`[wechat] moments list failed: ${error?.name || 'Error'}`);
      fail(sendJson, 500, 'WECHAT_MOMENTS_ERROR', '朋友圈快照读不出来', '查看桥接日志后重试');
    }
  }

  /** POST /api/wechat/moments/refresh —— 经小助手重新读取快照（仍受 read 门控） */
  async function momentsRefresh(req, res, url, sendJson) {
    if (req.method !== 'POST') {
      fail(sendJson, 405, 'WECHAT_MOMENTS_METHOD', '只支持 POST', '请求体 {} 即可');
      return;
    }
    const body = await jsonBody(req, sendJson);
    if (!body) return;
    try {
      sendJson(momentsPayload(await svc.moments.list({ refresh: true })), 200);
    } catch (error) {
      log(`[wechat] moments refresh failed: ${error?.name || 'Error'}`);
      fail(sendJson, 500, 'WECHAT_MOMENTS_ERROR', '朋友圈刷新失败', '查看桥接/小助手日志后重试');
    }
  }

  async function momentAction(req, res, sendJson, kind) {
    if (req.method !== 'POST') {
      fail(sendJson, 405, 'WECHAT_MOMENTS_METHOD', '只支持 POST', '请求体必须是 JSON 对象');
      return;
    }
    const body = await jsonBody(req, sendJson);
    if (!body) return;
    try {
      let result;
      if (kind === 'like') {
        result = await svc.moments.like({ momentId: body.momentId });
      } else if (kind === 'comment') {
        result = await svc.moments.comment({
          momentId: body.momentId,
          text: body.text,
          ...(body.replyToCommentId !== undefined && body.replyToCommentId !== null && body.replyToCommentId !== ''
            ? { replyToCommentId: body.replyToCommentId } : {}),
        });
      } else {
        result = await svc.moments.publish({
          ...(typeof body.text === 'string' ? { text: body.text } : {}),
          ...(Array.isArray(body.imageIds) ? { imageIds: body.imageIds.filter((id) => typeof id === 'string') } : {}),
        });
      }
      const r = isPlainObject(result) ? { ...result } : { ok: false, code: 'WECHAT_MOMENTS_ERROR', error: '朋友圈操作没返回结果', hint: '查看桥接日志后重试' };
      delete r.authorId;
      sendJson(r, 200);
    } catch (error) {
      log(`[wechat] moments ${kind} failed: ${error?.name || 'Error'}`);
      fail(sendJson, 500, 'WECHAT_MOMENTS_ERROR', '朋友圈操作失败', '查看桥接日志后重试；结果未知时先只读确认，不要连点');
    }
  }

  const momentsLike = (req, res, url, sendJson) => momentAction(req, res, sendJson, 'like');
  const momentsComment = (req, res, url, sendJson) => momentAction(req, res, sendJson, 'comment');
  const momentsPublish = (req, res, url, sendJson) => momentAction(req, res, sendJson, 'publish');

  return { helper, momentsList, momentsRefresh, momentsLike, momentsComment, momentsPublish };
}
