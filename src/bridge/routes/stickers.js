/**
 * @file src/bridge/routes/stickers.js
 * @role 表情库管理端：列表 / 同步 / 本地笔记 / QQ 备注
 * @exports createStickerAdminRoutes
 * @note stickerEntries/stickerSyncedAt/stickerStoreWritable 是桥接闭包状态，通过 getter 注入。
 */
export function createStickerAdminRoutes(deps) {
  const {
    getCfg, readBody, syncStickerLibrary,
    getStickerEntries, getStickerSyncedAt, getStickerStoreWritable,
    formatStickerList, applyStickerNoteV2, setStickerRemarkV2,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, readBody, syncStickerLibrary, getStickerEntries, getStickerSyncedAt,
    getStickerStoreWritable, formatStickerList, applyStickerNoteV2, setStickerRemarkV2,
  })) {
    if (!value) throw new Error(`createStickerAdminRoutes: 缺少依赖 ${name}`);
  }

  return {
    async list(req, res, url, sendJson) {
      const query = String(url.searchParams.get('query') ?? '').trim();
      const cfg = getCfg();
      const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
      const count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
      // GET 不再触发强制同步（写副作用不能挂在读接口上）：请用 POST /api/stickers/sync。
      try {
        const synced = await syncStickerLibrary(false);
        const list = formatStickerList(synced?.entries ?? getStickerEntries(), query, count);
        sendJson({ ok: true, ...list, syncedAt: synced?.syncedAt ?? getStickerSyncedAt(), fromCache: synced?.fromCache ?? false, writable: getStickerStoreWritable() });
      } catch (error) {
        sendJson({ ok: false, error: `获取表情失败：${error?.message ?? error}` }, 500);
      }
    },

    async sync(req, res, url, sendJson) {
      try {
        const synced = await syncStickerLibrary(true);
        sendJson({ ok: true, total: synced?.entries?.length ?? getStickerEntries().length, syncedAt: synced?.syncedAt ?? getStickerSyncedAt() });
      } catch (error) {
        sendJson({ ok: false, error: `同步表情失败：${error?.message ?? error}` }, 500);
      }
    },

    async note(req, res, url, sendJson) {
      const body = await readBody(req);
      const stickerId = String(body.stickerId ?? '').trim();
      const note = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
      const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
      const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
      const emotion = body.emotion !== undefined && body.emotion !== null ? String(body.emotion).trim().slice(0, 24) : undefined;
      const emotionAlt = body.emotionAlt !== undefined && body.emotionAlt !== null ? (Array.isArray(body.emotionAlt) ? body.emotionAlt.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 2) : String(body.emotionAlt).split(/[,，\s]+/).filter(Boolean).slice(0, 2)) : undefined;
      const content = body.content !== undefined && body.content !== null ? String(body.content).trim().slice(0, 120) : undefined;
      const keywords = body.keywords !== undefined && body.keywords !== null ? (Array.isArray(body.keywords) ? body.keywords.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 8) : String(body.keywords).split(/[,，\s]+/).filter(Boolean).slice(0, 8)) : undefined;
      if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
      const entry = applyStickerNoteV2(stickerId, { note, tags, usage, emotion, emotionAlt, content, keywords });
      if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
      sendJson({ ok: true, sticker: entry });
    },

    async remark(req, res, url, sendJson) {
      const body = await readBody(req);
      const stickerId = String(body.stickerId ?? '').trim();
      if (!stickerId) { sendJson({ ok: false, error: 'stickerId 不能为空' }, 400); return; }
      try {
        const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
        sendJson({ ok: true, sticker: entry });
      } catch (error) {
        sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
      }
    },
  };
}
