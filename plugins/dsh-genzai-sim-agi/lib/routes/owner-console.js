/**
 * @file lib/routes/owner-console.js
 * @role P74-S8 R25：控制台主人页到桥接控制面的薄转发（只转发、不读 data/、不吐 token）：
 *       /life（生命状态/立刻唤醒/闹铃）、/chat-policies（逐群策略）、/memory-access（记忆审批）。
 * @exports createOwnerConsoleProxy
 * @note 真正的鉴权/校验/审计都在桥接 /api/*（仅 x-console-token）；这里沿用 DSH 宿主路由鉴权，
 *       带 x-agent-token 的请求原样透传给桥接，由桥接继续拒绝（CONSOLE_ONLY）。
 */
const ROUTES = new Set(['life', 'chat-policies', 'memory-access']);

export function createOwnerConsoleProxy({ json, readBody, callBridge } = {}) {
  if (typeof json !== 'function' || typeof readBody !== 'function' || typeof callBridge !== 'function') {
    throw new Error('createOwnerConsoleProxy: 缺少依赖 json/readBody/callBridge');
  }

  async function readJsonBody(req) {
    const raw = await readBody(req);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ok: true, body: raw };
    if (raw === undefined || raw === null || raw === '') return { ok: true, body: {} };
    try {
      const parsed = JSON.parse(String(raw));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { ok: true, body: parsed };
    } catch {}
    return { ok: false };
  }

  return async function handleOwnerConsole(req, res, url) {
    const pathname = String(url?.pathname ?? '');
    const at = pathname.indexOf('/api/');
    const suffix = at >= 0 ? pathname.slice(at + '/api/'.length) : '';
    if (!ROUTES.has(suffix)) {
      json(res, 404, { ok: false, code: 'OWNER_CONSOLE_NOT_FOUND', error: '没有这个主人控制面接口' });
      return;
    }
    const method = String(req?.method || 'GET').toUpperCase();
    const target = `/api/${suffix}`;
    let result;
    if (method === 'GET') {
      result = await callBridge(`${target}${url?.search || ''}`, { timeoutMs: 15000 });
    } else if (method === 'POST') {
      const parsed = await readJsonBody(req);
      if (!parsed.ok) {
        json(res, 400, { ok: false, code: 'OWNER_CONSOLE_JSON', error: '请求体必须是 JSON 对象' });
        return;
      }
      result = await callBridge(target, { method: 'POST', body: parsed.body, timeoutMs: 30000 });
    } else {
      json(res, 405, { ok: false, code: 'OWNER_CONSOLE_METHOD', error: '只支持 GET/POST' });
      return;
    }
    if (!result || result.status === 0) {
      json(res, 503, {
        ok: false, expose: true, code: 'CONSOLE_BRIDGE_DOWN',
        error: '桥接控制台没有响应（QQ 桥接可能没启动）',
        hint: '先到「开关」页启动 QQ 桥接，再点重试；状态没有改变',
      });
      return;
    }
    const data = result.data && typeof result.data === 'object' ? result.data : {
      ok: false, code: 'OWNER_CONSOLE_RELAY_BAD', error: '桥接返回了无法解析的内容', hint: '稍后重试；持续失败看桥接日志',
    };
    const status = Number(result.status) || (result.ok ? 200 : 502);
    json(res, status, data);
  };
}
