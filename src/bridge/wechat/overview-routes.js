/**
 * @file src/bridge/wechat/overview-routes.js
 * @role P73-S5：`GET /api/wechat/overview` 桥接状态接口（供宿主服务/页面读；走控制台令牌鉴权，不对外）
 * @exports createWechatOverviewRoutes
 * @note 只回 runtime.overview() 的脱敏摘要：无 token / 无消息正文 / 无完整 wxid。
 */
export function createWechatOverviewRoutes(deps = {}) {
  const { runtime, log = () => {} } = deps;
  if (!runtime || typeof runtime.overview !== 'function') throw new Error('createWechatOverviewRoutes: 缺少 runtime');
  async function overview(req, res, url, sendJson) {
    try {
      if (req.method && String(req.method).toUpperCase() !== 'GET') {
        sendJson({ ok: false, code: 'WECHAT_OVERVIEW_METHOD', error: '只接受 GET' }, 405);
        return;
      }
      sendJson(runtime.overview(), 200);
    } catch (error) {
      log(`[wechat] overview 失败：${String(error?.message ?? error).slice(0, 120)}`);
      sendJson({ ok: false, code: 'WECHAT_OVERVIEW_ERROR', error: '微信概览生成失败', hint: '查看桥接日志后重试' }, 500);
    }
  }
  return { overview };
}
