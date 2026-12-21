import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/images.js
 * @role /api/images/message：按消息 id 读取图片/表情元数据（qq_get_message_images）
 * @exports createImageRoutes
 */
export function createImageRoutes(deps) {
  const {
    getCfg, getCurrentMode, agentTokenOk, modeAllowed, v2ToolEnabled,
    findMessageMedia, fetchMediaData, log,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, agentTokenOk, modeAllowed, v2ToolEnabled,
    findMessageMedia, fetchMediaData, log,
  })) {
    if (!value) throw new Error(`createImageRoutes: 缺少依赖 ${name}`);
  }

  async function message(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const key = String(url.searchParams.get('key') ?? '').trim();
    const messageId = String(url.searchParams.get('messageId') ?? '').trim();
    const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    if (!messageId) { sendJson({ ok: false, error: 'messageId 不能为空' }, 400); return; }
    if (currentMode === 'reserved2' && !agentToken) {
      sendJson({ ok: false, error: 'reserved2 模式读取图片必须携带 agent token' }, 403);
      return;
    }
    if (agentToken && !agentTokenOk(key, agentToken)) {
      sendJson({ ok: false, error: 'agent token 无效' }, 403);
      return;
    }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
      return;
    }
    if (agentToken && !v2ToolEnabled('getImages')) {
      sendJson({ ok: false, error: '工具未启用：qq_get_message_images' }, 403);
      return;
    }
    const media = findMessageMedia(key, messageId);
    if (!media.length) {
      sendJson({ ok: true, messageId, media: [], images: [], note: '该消息没有可读取的图片/表情元数据' });
      return;
    }
    try {
      const images = await fetchMediaData(media);
      sendJson({ ok: true, messageId, media, images });
    } catch (error) {
      log(`图片查询失败 ${key} ${messageId}: ${error?.message ?? error}`);
      sendJson({ ok: false, error: `图片查询失败：${error?.message ?? error}` }, 500);
    }
  }

  return { message };
}
