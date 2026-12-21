/**
 * @file lib/routes/qq-channels.js
 * @role P59-R9：`GET /api/genzai/qq-channels`（只读运行态；不回 token/明文 uin）
 * @exports createQqChannelsHandler
 * @note 默认读内存/磁盘快照；`?refresh=1` 才重新探测（页面不要每次轮询都打 SnowLuma）。
 *       失败统一 `{ok:false, code, error, hint}`；不把异常堆栈/路径回给前端。
 */
export function createQqChannelsHandler({ service, json } = {}) {
  if (!service || typeof service.snapshot !== 'function' || typeof service.refresh !== 'function') {
    throw new Error('createQqChannelsHandler: 缺少 qq-channels 服务');
  }
  if (typeof json !== 'function') throw new Error('createQqChannelsHandler: 缺少 json');

  return async function qqChannels(req, res, url) {
    if (req.method !== 'GET') {
      json(res, 405, { ok: false, code: 'QQ_CHANNELS_METHOD', error: '只支持 GET', hint: '只读接口；刷新用 ?refresh=1' });
      return;
    }
    try {
      const force = url?.searchParams?.get('refresh') === '1';
      let snap = service.snapshot();
      if (force) snap = await service.refresh({ force: true, probe: true });
      else if (!snap || !snap.updatedAt) snap = await service.refresh({ force: false, probe: false });
      json(res, 200, { ok: true, ...snap });
    } catch (error) {
      json(res, 500, {
        ok: false,
        code: 'QQ_CHANNELS_READ',
        error: 'QQ 通道状态没读出来',
        hint: '刷新页面后重试；仍然失败请检查角色资料与 SnowLuma 配置',
      });
    }
  };
}
