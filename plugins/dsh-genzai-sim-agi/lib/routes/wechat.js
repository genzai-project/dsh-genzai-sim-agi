/**
 * @file lib/routes/wechat.js
 * @role P73-S7：控制台「微信」页的宿主 API（/wechat/overview|helper|moments|moments/refresh|like|comment|publish）
 * @exports createWechatHandler
 * @note 只做转发与错误映射：真正的桥接代理在 lib/services/wechat.js，鉴权在 DSH webServer（auth:'required'）
 *       与桥接控制台令牌；不读 data/、不吐 token、不拼路径。
 *       失败一律 `{ok:false, code, error, hint}`；桥接不可达 → 503 WECHAT_BRIDGE_DOWN（expose 保可读）。
 */
import { createWechatService } from '../services/wechat.js';

function failBody(result) {
  const r = result && typeof result === 'object' ? result : {};
  const { transport: _transport, ...rest } = r;
  return {
    ...rest,
    ok: false,
    code: String(r.code || 'WECHAT_ERROR'),
    error: String(r.error || '微信操作失败'),
    hint: String(r.hint || '稍后重试；持续失败看桥接日志（data/state/bridge.log）'),
  };
}

export function createWechatHandler(deps = {}) {
  const { json, readBody } = deps;
  if (typeof json !== 'function' || typeof readBody !== 'function') throw new Error('createWechatHandler: 缺少依赖 json/readBody');
  const service = deps.service || createWechatService({ callBridge: deps.callBridge });
  if (!service || typeof service.overview !== 'function') throw new Error('createWechatHandler: 缺少 wechat 服务');

  function send(res, result) {
    const r = result && typeof result === 'object' ? result : { ok: false, code: 'WECHAT_ERROR', error: '微信服务没有返回结果' };
    if (r.ok === true) { json(res, 200, r); return; }
    const body = failBody(r);
    let status = 409;
    if (r.transport === true || body.code === 'WECHAT_BRIDGE_DOWN') status = 503;
    else if (/^WECHAT_BRIDGE_HTTP_/.test(body.code)) status = 502;
    else if (/INVALID|_ACTION$|_METHOD$/.test(body.code)) status = 400;
    json(res, status, { ...body, expose: true });
  }

  async function jsonBody(req) {
    let raw;
    try { raw = await readBody(req); } catch { return { ok: false, code: 'WECHAT_INVALID_REQUEST', error: '请求体读不出来', hint: '请求体必须是 JSON 对象' }; }
    if (raw === undefined || raw === null || raw === '') return { ok: true, body: {} };
    if (typeof raw === 'object') return { ok: true, body: raw };
    try {
      const body = JSON.parse(String(raw));
      if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, code: 'WECHAT_INVALID_REQUEST', error: '请求体必须是 JSON 对象', hint: '例如 {"action":"restart"} 或 {"momentId":"…"}' };
      return { ok: true, body };
    } catch {
      return { ok: false, code: 'WECHAT_INVALID_REQUEST', error: '请求体不是合法 JSON', hint: '请求体必须是 JSON 对象' };
    }
  }

  return async function handleWechat(req, res, url) {
    const pathname = String(url?.pathname ?? '');
    const at = pathname.indexOf('/wechat/');
    const tail = at >= 0 ? pathname.slice(at + '/wechat/'.length).replace(/\/+$/, '') : '';
    const method = String(req.method || 'GET').toUpperCase();
    try {
      if (tail === 'overview') {
        if (method !== 'GET') { json(res, 405, { ok: false, code: 'WECHAT_OVERVIEW_METHOD', error: '只支持 GET', hint: '刷新就是重新读一次状态' }); return; }
        send(res, await service.overview());
        return;
      }
      if (tail === 'helper') {
        if (method !== 'POST') { json(res, 405, { ok: false, code: 'WECHAT_HELPER_METHOD', error: '只支持 POST', hint: '请求体 {"action":"start"|"stop"|"restart"}' }); return; }
        const parsed = await jsonBody(req);
        if (!parsed.ok) { json(res, 400, parsed); return; }
        send(res, await service.helper(parsed.body.action));
        return;
      }
      if (tail === 'moments') {
        if (method !== 'GET') { json(res, 405, { ok: false, code: 'WECHAT_MOMENTS_METHOD', error: '只支持 GET', hint: '刷新用 POST /wechat/moments/refresh' }); return; }
        send(res, await service.moments());
        return;
      }
      if (tail === 'moments/refresh') {
        if (method !== 'POST') { json(res, 405, { ok: false, code: 'WECHAT_MOMENTS_METHOD', error: '只支持 POST', hint: '请求体 {} 即可' }); return; }
        const parsed = await jsonBody(req);
        if (!parsed.ok) { json(res, 400, parsed); return; }
        send(res, await service.momentsRefresh());
        return;
      }
      if (tail === 'moments/like' || tail === 'moments/comment' || tail === 'moments/publish') {
        if (method !== 'POST') { json(res, 405, { ok: false, code: 'WECHAT_MOMENTS_METHOD', error: '只支持 POST', hint: '手动点赞/评论/发布都要主人的开关开着才会执行' }); return; }
        const parsed = await jsonBody(req);
        if (!parsed.ok) { json(res, 400, parsed); return; }
        const body = parsed.body;
        if (tail === 'moments/like') send(res, await service.momentsLike({ momentId: body.momentId }));
        else if (tail === 'moments/comment') send(res, await service.momentsComment({ momentId: body.momentId, text: body.text, replyToCommentId: body.replyToCommentId }));
        else send(res, await service.momentsPublish({ text: body.text, imageIds: body.imageIds }));
        return;
      }
      json(res, 404, { ok: false, code: 'WECHAT_NOT_FOUND', error: '没有这个微信接口', hint: '支持 overview / helper / moments / moments/refresh|like|comment|publish' });
    } catch (error) {
      json(res, 500, { ok: false, code: 'WECHAT_ROUTE_ERROR', error: '微信接口处理失败', hint: '看插件日志后重试', expose: true });
    }
  };
}
