/**
 * @file lib/routes/qq-notes.js
 * @role 控制台「本会话技巧」只读代理：GET /qq-notes?action=list|read&targetKey=…
 * @exports createQqNotesHandler
 * @note 仅控制台（宿主本机同源 + 控制台令牌）；真正的权限在桥接
 *       `/api/socialV2/qq-note`（控制台令牌只读、QQ 同 key、主循环跨 key）。
 *       这里只转发与错误透传：不读 data/、不拼路径、不缓存正文。
 */
export function createQqNotesHandler(deps = {}) {
  const { json, callBridge } = deps;
  if (!json || !callBridge) throw new Error('createQqNotesHandler: 缺少依赖 json/callBridge');

  return async function handleQqNotes(req, res, url) {
    if (req.method !== 'GET') {
      json(res, 405, {
        ok: false,
        code: 'QQ_NOTES_METHOD',
        error: '控制台只能读技巧文件',
        hint: '写入由 QQ 会话的 home_qq_note 完成；页面 v1 不提供编辑。',
      });
      return;
    }
    const action = String(url?.searchParams?.get('action') || 'list').trim().toLowerCase();
    if (action !== 'list' && action !== 'read') {
      json(res, 400, {
        ok: false,
        code: 'QQ_NOTES_ACTION',
        error: 'action 只支持 list / read',
        hint: '列表用 action=list；看某一份正文用 action=read&targetKey=group:<群号>。',
      });
      return;
    }
    const targetKey = String(url?.searchParams?.get('targetKey') || '').trim();
    const params = new URLSearchParams({ key: 'console', action });
    if (targetKey) params.set('targetKey', targetKey);
    const result = await callBridge(`/api/socialV2/qq-note?${params.toString()}`, { timeoutMs: 15000 });
    if (!result.ok) {
      const status = Number(result.status) || 502;
      const structured = result.data && typeof result.data === 'object' && (result.data.code || result.data.error);
      // P59-R22-fix4：桥接没在跑时 callBridge 回 status=0 / 无 data；以前会走 502 被 http-guard
      // 脱敏成「服务器内部错误」，页面只能看到一句看不懂的话。这里显式 expose 成可读的离线提示。
      if (!structured && (status === 0 || status >= 500)) {
        json(res, 503, {
          ok: false,
          expose: true,
          code: 'QQ_BRIDGE_OFFLINE',
          error: 'QQ 桥接没在跑，技巧文件读不到',
          hint: '到「开关 → QQ」点「启动」把桥接跑起来，再刷新本页；桥接起来后这里会自动好。',
        });
        return;
      }
      json(res, status, {
        ok: false,
        code: result.data?.code || 'QQ_NOTES_BRIDGE',
        error: result.data?.error || result.error || '读不到技巧文件（桥接可能没启动）',
        hint: result.data?.hint || '稍后重试；持续失败看 `data/state/bridge.log`。',
      });
      return;
    }
    json(res, 200, result.data);
  };
}
