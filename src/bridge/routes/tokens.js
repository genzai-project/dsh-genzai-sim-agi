/**
 * @file src/bridge/routes/tokens.js
 * @role Token 账本/当日用量诊断（控制台专用）
 * @exports createTokenHandler
 * @note 路由用 method '*' + `/api/tokens/summary` / `/^\/api\/tokens\//` 保留旧语义：
 *       `/api/tokens`（无斜杠）仍落到通用 404。
 */
export function createTokenHandler(deps) {
  const {
    tokenLedger, priceTable, bridgeDailyUsage, bridgeBudgetLimits,
    evaluateBudget, localDayStart, log,
  } = deps;
  for (const [name, value] of Object.entries({
    tokenLedger, bridgeDailyUsage, bridgeBudgetLimits, evaluateBudget, localDayStart,
  })) {
    if (!value) throw new Error(`createTokenHandler: 缺少依赖 ${name}`);
  }

  return async function tokens(req, res, url, sendJson) {
    // 路径刻意不放在 /api/socialV2/ 下：那一整个前缀对持有 x-agent-token 的
    // QQ 侧 AI 是放行的（见 bridge 的 agentAllowed 白名单），而跨群花费属于管理信息，
    // 不应让某个群里的 AI 读到别的群烧了多少钱。这里再显式拒绝一次做双保险。
    if (req.headers['x-agent-token']) { sendJson({ ok: false, error: '该接口仅控制台可用' }, 403); return; }
    if (req.method === 'GET' && url.pathname === '/api/tokens/summary') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      sendJson({ ...tokenLedger.summary({ limit }), ledger: tokenLedger.stats() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/tokens/daily') {
      const usage = bridgeDailyUsage();
      const limits = bridgeBudgetLimits();
      const qqGate = evaluateBudget(usage, limits, { scopes: ['qq', 'total'] });
      sendJson({ ok: true, usage, limits, gate: { blocked: qqGate.blocked, hits: qqGate.hits }, cutoff: localDayStart() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/tokens/series') {
      const hours = Math.min(24 * 90, Math.max(1, Number(url.searchParams.get('hours')) || 24));
      const maxBuckets = Math.min(120, Math.max(6, Number(url.searchParams.get('buckets')) || 48));
      sendJson(tokenLedger.series({ hours, maxBuckets }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/tokens/turns') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 200));
      const detail = tokenLedger.conversation(key, { turnLimit: limit });
      if (!detail) { sendJson({ ok: false, error: '未找到该会话的用量记录' }, 404); return; }
      sendJson(detail);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/tokens/recent') {
      const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 50));
      sendJson({ ok: true, symbol: priceTable.symbol, entries: tokenLedger.recent(limit) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/tokens/reset') {
      tokenLedger.reset();
      log('控制台：token 用量账本已重置');
      sendJson({ ok: true });
      return;
    }
    sendJson({ ok: false, error: 'not found' }, 404);
  };
}
