/**
 * @file lib/routes/token-keys.js
 * @role 分系统 key 的 HTTP 面（P12-R4）：GET 状态 / POST set|clear|test|mode|apply-routes
 * @exports createTokenKeysHandler
 * @note 红线：响应里永远没有密钥值；错误文案再抹一遍 `sk-***`。
 */
function safeMessage(text) {
  return String(text ?? '').replace(/sk-[A-Za-z0-9._:-]{6,}/g, 'sk-***').slice(0, 300);
}

export function createTokenKeysHandler(deps) {
  const { json, readBody, tokenKeys } = deps;
  if (!json || !readBody || !tokenKeys) throw new Error('createTokenKeysHandler: 缺少依赖');

  return async function tokenKeysHandler(req, res) {
    if (req.method === 'GET') {
      try { json(res, 200, await tokenKeys.status()); }
      catch (error) {
        json(res, 500, { ok: false, code: 'TOKEN_KEYS_STATUS', error: safeMessage(error?.message ?? '读取密钥状态失败') });
      }
      return;
    }
    if (req.method !== 'POST') { json(res, 405, { ok: false, error: '只支持 GET / POST' }); return; }
    let body;
    try { body = JSON.parse((await readBody(req)) || '{}'); }
    catch { json(res, 400, { ok: false, code: 'TOKEN_KEYS_BODY', error: '请求体不是合法 JSON' }); return; }

    const action = String(body?.action ?? '').trim();
    const system = String(body?.system ?? '').trim().toLowerCase();
    try {
      if (action === 'set') { json(res, 200, await tokenKeys.setKey(system, body?.key)); return; }
      if (action === 'clear') { json(res, 200, await tokenKeys.clearKey(system)); return; }
      if (action === 'test') { json(res, 200, await tokenKeys.testKey(system)); return; }
      if (action === 'mode') { json(res, 200, await tokenKeys.setMode(system, body?.on === true)); return; }
      if (action === 'apply-routes') { json(res, 200, await tokenKeys.applyRoutes()); return; }
      json(res, 400, { ok: false, code: 'TOKEN_KEYS_ACTION', error: '未知动作（set / clear / test / mode / apply-routes）' });
    } catch (error) {
      json(res, 400, {
        ok: false,
        code: error?.code ?? 'TOKEN_KEYS_FAILED',
        error: safeMessage(error?.message ?? '操作失败'),
        hint: error?.code === 'TOKEN_KEY_MISSING'
          ? '先在对应系统卡片里填 key（或先写入 DSH 路由并重启）'
          : error?.code === 'TOKEN_ROUTES_MISSING'
            ? '点「写入 DSH 路由」，然后完全重启 DSH'
            : undefined,
      });
    }
  };
}
