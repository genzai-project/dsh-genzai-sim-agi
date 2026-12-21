/**
 * @file lib/capabilities/routes.js
 * @role P76-S2 主人控制面后端接口：GET/POST /capabilities/{status,preferences,budget,ledger}、POST /capabilities/probe。
 * @exports createCapabilitiesHandler, isOwnerRequest, OWNER_FORBIDDEN_HEADERS
 * @note 挂在既有 DSH 鉴权的 API 前缀下（回环 + 同源 + DSH connection 鉴权由 register.js 的 route 包装负责）；
 *       角色/QQ/微信/画画/桌宠等带各自令牌的请求一律 403 CONSOLE_ONLY；写操作只认主人（body 不接受 updatedBy/createdBy）。
 */
export const OWNER_FORBIDDEN_HEADERS = Object.freeze([
  'x-agent-token', 'x-qq-token', 'x-wechat-token', 'x-weixin-token', 'x-local-text-token', 'x-paint-token',
  'x-music-token', 'x-mobile-token', 'x-capability-token', 'x-pet-token', 'x-role-token', 'x-bridge-token',
]);

export function isOwnerRequest(req) {
  const headers = req?.headers || {};
  for (const name of OWNER_FORBIDDEN_HEADERS) if (headers[name] !== undefined && String(headers[name]) !== '') return false;
  return true;
}

function parseBody(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '{}')); } catch { return null; }
}

export function createCapabilitiesHandler({ json, readBody, service = null, pluginLog = () => {} } = {}) {
  if (typeof json !== 'function') throw new Error('createCapabilitiesHandler: 缺少 json');
  return async function capabilitiesHandler(req, res, url) {
    if (!isOwnerRequest(req)) {
      json(res, 403, { ok: false, code: 'CONSOLE_ONLY', error: '仅主人控制台可访问能力/额度接口' });
      return;
    }
    if (!service) {
      json(res, 503, { ok: false, code: 'CAPABILITY_UNAVAILABLE', error: '能力内核服务还没装配', hint: '重启 DSH 后再看' });
      return;
    }
    let sub = '';
    try { sub = String(url.pathname || '').replace(/^.*\/capabilities(?=\/|$)/, '') || '/'; } catch { sub = '/'; }
    try {
      if (req.method === 'GET' && sub === '/status') { json(res, 200, await service.statusReport()); return; }
      if (req.method === 'GET' && sub === '/preferences') { json(res, 200, await service.getPreferencesView()); return; }
      if (req.method === 'GET' && sub === '/budget') { json(res, 200, await service.getBudgetView()); return; }
      if (req.method === 'GET' && sub === '/ledger') {
        const q = url.searchParams;
        json(res, 200, await service.ledgerView({ day: q.get('day') || undefined, month: q.get('month') || undefined, limit: q.get('limit') || undefined }));
        return;
      }
      if (req.method === 'POST' && sub === '/preferences') {
        let raw; try { raw = await readBody(req, 128 * 1024); } catch { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体过大或读取失败' }); return; }
        const body = parseBody(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体不是合法 JSON 对象' }); return; }
        const result = await service.updatePreferences(body);
        json(res, result.status || 200, result);
        return;
      }
      if (req.method === 'POST' && sub === '/budget') {
        let raw; try { raw = await readBody(req, 256 * 1024); } catch { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体过大或读取失败' }); return; }
        const body = parseBody(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体不是合法 JSON 对象' }); return; }
        const result = await service.updateBudget(body);
        json(res, result.status || 200, result);
        return;
      }
      if (req.method === 'POST' && sub === '/ledger') {
        let raw; try { raw = await readBody(req, 128 * 1024); } catch { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体过大或读取失败' }); return; }
        const body = parseBody(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体不是合法 JSON 对象' }); return; }
        const result = await service.reconcileTask(body);
        json(res, result.status || 200, result);
        return;
      }
      if (req.method === 'POST' && sub === '/probe') {
        let raw = '{}'; try { raw = await readBody(req, 64 * 1024); } catch { json(res, 400, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: '请求体过大或读取失败' }); return; }
        const body = parseBody(raw) || {};
        const result = await service.probe(body);
        json(res, result.status || 200, result);
        return;
      }
      const known = ['/status', '/preferences', '/budget', '/ledger', '/probe'];
      if (known.includes(sub)) { json(res, 405, { ok: false, code: 'CAPABILITY_INVALID_ARGS', error: `该接口不支持 ${req.method}` }); return; }
      json(res, 404, { ok: false, error: `未知能力控制面接口：${sub}` });
    } catch (error) {
      try { pluginLog('[capabilities/routes] 失败：', String(error?.code || error?.name || 'error')); } catch {}
      json(res, 500, { ok: false, code: 'CAPABILITY_INTERNAL', error: '能力控制面处理失败（已脱敏）' });
    }
  };
}
