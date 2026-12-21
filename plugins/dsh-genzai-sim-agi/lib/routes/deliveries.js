/**
 * @file lib/routes/deliveries.js
 * @role 控制台「QQ 交付」卡：GET 看清单/最近、POST 手动发/重发（P41-R5）
 * @exports createDeliveriesHandler
 * @note 仅控制台（宿主路由由本机同源 + 控制台令牌保护）；真正的四道锁在桥接
 *       `/api/socialV2/deliveries`（agent token 已被 adminOnlyV2Paths 拦死）。
 *       这里只做转发与错误透传，不读 data/、不拼路径。
 */
export function createDeliveriesHandler(deps) {
  const { json, readBody, callBridge } = deps;
  if (!json || !readBody || !callBridge) throw new Error('createDeliveriesHandler: 缺少依赖 json/readBody/callBridge');

  return async function handleDeliveries(req, res) {
    if (req.method === 'GET') {
      const result = await callBridge('/api/socialV2/deliveries', { timeoutMs: 15000 });
      if (!result.ok) {
        json(res, result.status || 502, {
          ok: false,
          code: result.data?.code || 'DELIVERY_BRIDGE',
          error: result.data?.error || result.error || '读不到交付清单（桥接可能没启动）',
          hint: result.data?.hint || '先启动 QQ 桥接；再刷新这张卡。',
        });
        return;
      }
      json(res, 200, result.data);
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, code: 'DELIVERY_METHOD', error: '只支持 GET/POST', hint: 'GET 看清单；POST 发/重发。' });
      return;
    }
    let body = {};
    try {
      const raw = await readBody(req);
      body = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw && typeof raw === 'object' ? raw : {});
    } catch {
      json(res, 400, { ok: false, code: 'DELIVERY_JSON', error: '请求体不是合法 JSON' });
      return;
    }
    const action = String(body?.action ?? '').trim().toLowerCase();
    if (!['send', 'resend', 'operator-send'].includes(action)) {
      json(res, 400, { ok: false, code: 'DELIVERY_ACTION', error: 'action 只支持 send / resend / operator-send', hint: '看清单里的「发给我」，或先选一个本机文件。' });
      return;
    }
    const payload = action === 'operator-send'
      ? { action, path: String(body?.path ?? '').trim() }
      : { action, item: String(body?.item ?? '').trim() };
    const result = await callBridge('/api/socialV2/deliveries', { method: 'POST', body: payload, timeoutMs: 180000 });
    json(res, result.status || (result.ok ? 200 : 502), result.data ?? {
      ok: false,
      code: 'DELIVERY_BRIDGE',
      error: result.error || '发送失败（桥接没有响应）',
      hint: '确认桥接在跑、QQ 在线；再试一次。',
    });
  };
}
