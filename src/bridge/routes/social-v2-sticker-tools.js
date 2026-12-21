/**
 * @file src/bridge/routes/social-v2-sticker-tools.js
 * @role 二代表情库工具：取图 / 自画像 / 本地认知 / QQ 备注 / 列表
 * @exports createSocialV2StickerTools
 *       lastForcedAgentStickerSync 均为可变状态，必须 getter/setter 注入。
 */
import fs from 'node:fs';
import path from 'node:path';

export function createSocialV2StickerTools(deps) {
  const {
    getCfg, readBody, log, ROOT,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, stickerEnabled,
    getStickerImageData, getImageInputSupport,
    mediaFallbackText, safeFetchBuffer, getMaxMediaBytes, getMaxMediaPixels,
    getImageDimensions, mimeFromBuffer, mimeFromUrl,
    applyStickerNoteV2, setStickerRemarkV2,
    syncStickerLibrary, getStickerEntries, getStickerSyncedAt, formatStickerList,
    getLastForcedAgentStickerSync, setLastForcedAgentStickerSync,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, readBody, agentTokenOk, v2SessionAllowed, v2ToolEnabled, stickerEnabled,
    getStickerImageData, getImageInputSupport, mediaFallbackText, safeFetchBuffer,
    getMaxMediaBytes, getMaxMediaPixels, getImageDimensions, mimeFromBuffer,
    mimeFromUrl, applyStickerNoteV2,
    setStickerRemarkV2, syncStickerLibrary, getStickerEntries, getStickerSyncedAt,
    formatStickerList, getLastForcedAgentStickerSync, setLastForcedAgentStickerSync,
  })) {
    if (!value) throw new Error(`createSocialV2StickerTools: 缺少依赖 ${name}`);
  }

  async function image(req, res, url, sendJson) {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const key = String(url.searchParams.get('key') ?? '').trim();
    const stickerId = String(url.searchParams.get('stickerId') ?? '').trim();
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getStickerImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_sticker_image' }, 403); return; }
    try {
      const entry = await getStickerImageData(stickerId);
      if (getImageInputSupport() === false) {
        sendJson({
          ok: true,
          key,
          sticker: { id: entry.id, desc: entry.desc || '', localNote: entry.localNote || '', tags: entry.tags || [], url: entry.url, md5: entry.md5 },
          image: null,
          text: mediaFallbackText({ emojiId: entry.id, desc: entry.desc, localNote: entry.localNote }, '表情', { textOnly: true }),
        });
        return;
      }
      const fetched = await safeFetchBuffer(entry.url, getMaxMediaBytes());
      const dims = getImageDimensions(fetched.buffer);
      if (dims && dims.width * dims.height > getMaxMediaPixels()) {
        sendJson({ ok: false, error: `表情图片像素超限（${dims.width}x${dims.height}），已拒绝` }, 400);
        return;
      }
      const mimeType = mimeFromBuffer(fetched.buffer) || mimeFromUrl(entry.url);
      sendJson({
        ok: true,
        key,
        sticker: {
          id: entry.id,
          desc: entry.desc || '',
          localNote: entry.localNote || '',
          tags: entry.tags || [],
          url: entry.url,
          md5: entry.md5
        },
        image: { mimeType, data: fetched.buffer.toString('base64') }
      });
    } catch (error) {
      sendJson({ ok: false, error: `获取表情图片失败：${error?.message ?? error}` }, 500);
    }
  }

  async function selfImage(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getSelfImage')) { sendJson({ ok: false, error: '工具未启用：qq_get_self_image' }, 403); return; }
    const selfPath = path.join(ROOT, 'assets', 'deepseek娘.png');
    try {
      if (getImageInputSupport() === false) {
        sendJson({ ok: true, key, image: null, text: '当前模型不支持图片输入，无法查看 Q 版形象；可以用角色卡/设定里的文字描述自己。' });
        return;
      }
      if (!fs.existsSync(selfPath)) { sendJson({ ok: false, error: '未找到 AI 形象图片 assets/deepseek娘.png' }, 404); return; }
      const buf = fs.readFileSync(selfPath);
      const mimeType = mimeFromBuffer(buf) || 'image/png';
      sendJson({ ok: true, key, image: { mimeType, data: buf.toString('base64') } });
    } catch (error) {
      sendJson({ ok: false, error: `读取 AI 形象图片失败：${error?.message ?? error}` }, 500);
    }
  }

  async function note(req, res, url, sendJson) {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const stickerId = String(body.stickerId ?? '').trim();
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('stickerNote')) { sendJson({ ok: false, error: '工具未启用：qq_sticker_note' }, 403); return; }
    const noteText = body.note !== undefined && body.note !== null ? String(body.note).trim().slice(0, 200) : undefined;
    const tags = body.tags !== undefined && body.tags !== null ? (Array.isArray(body.tags) ? body.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : []) : undefined;
    const usage = body.usage !== undefined && body.usage !== null ? String(body.usage).trim().slice(0, 200) : undefined;
    const emotion = body.emotion !== undefined && body.emotion !== null ? String(body.emotion).trim().slice(0, 24) : undefined;
    // 副情绪：漏了它 → 写入时只更新主情绪，emotionAlt 会被 ensureStickerIndex 用词表反推
    // （2026-10-24 实测 #05 因此拿到「赞同」：localNote 里「就是 wo 自己」命中了 agree）。
    const emotionAlt = body.emotionAlt !== undefined && body.emotionAlt !== null ? (Array.isArray(body.emotionAlt) ? body.emotionAlt.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 2) : String(body.emotionAlt).split(/[,，\s]+/).filter(Boolean).slice(0, 2)) : undefined;
    const content = body.content !== undefined && body.content !== null ? String(body.content).trim().slice(0, 120) : undefined;
    const keywords = body.keywords !== undefined && body.keywords !== null ? (Array.isArray(body.keywords) ? body.keywords.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 8) : String(body.keywords).split(/[,，\s]+/).filter(Boolean).slice(0, 8)) : undefined;
    const entry = applyStickerNoteV2(stickerId, { note: noteText, tags, usage, emotion, emotionAlt, content, keywords });
    if (!entry) { sendJson({ ok: false, error: `找不到表情 ${stickerId}` }, 404); return; }
    log(`[sticker] 更新表情本地认知 ${key}: ${entry.id}`);
    sendJson({ ok: true, key, sticker: entry });
  }

  async function remark(req, res, url, sendJson) {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const stickerId = String(body.stickerId ?? '').trim();
    if (!key || !stickerId) { sendJson({ ok: false, error: 'key 和 stickerId 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('setStickerRemark')) { sendJson({ ok: false, error: '工具未启用：qq_set_sticker_remark' }, 403); return; }
    try {
      const entry = await setStickerRemarkV2(stickerId, String(body.remark ?? ''));
      log(`[sticker] 修改 QQ 收藏表情备注 ${key}: ${entry.id} -> ${entry.desc}`);
      sendJson({ ok: true, key, sticker: entry });
    } catch (error) {
      sendJson({ ok: false, error: `修改备注失败：${error?.message ?? error}` }, 500);
    }
  }

  async function list(req, res, url, sendJson) {
    if (!stickerEnabled()) { sendJson({ ok: false, error: '表情包体系已关闭' }, 403); return; }
    const cfg = getCfg();
    let key;
    let query;
    let count;
    let force;
    if (req.method === 'GET') {
      key = String(url.searchParams.get('key') ?? '').trim();
      query = String(url.searchParams.get('query') ?? '').trim();
      const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
      count = Math.min(500, Math.max(1, Math.min(Number(url.searchParams.get('count')) || 48, maxCount)));
      // GET 上**不再支持** refresh：强制同步是有副作用的写操作（拉 OneBot 收藏表情并落盘），
      // 挂在 GET 上会绕开「非 GET 必须 application/json + 同源 Origin」的 CSRF 防护。
      // 需要强制同步时请用同一路径的 POST，或控制台的 POST /api/stickers/sync。
      force = false;
    } else {
      const body = await readBody(req);
      key = String(body.key ?? '').trim();
      query = String(body.query ?? '').trim();
      const maxCount = Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100);
      count = Math.min(500, Math.max(1, Math.min(Number(body.count) || 48, maxCount)));
      force = body.refresh === true;
    }
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('listStickers')) { sendJson({ ok: false, error: '工具未启用：qq_list_stickers' }, 403); return; }
    // AI 强制刷新加最小间隔，避免反复调用 OneBot 表情接口造成限频/负载。
    if (req.method !== 'GET' && req.headers['x-agent-token'] && force) {
      const now = Date.now();
      if (now - getLastForcedAgentStickerSync() < 10000) force = false;
      else setLastForcedAgentStickerSync(now);
    }
    try {
      const synced = await syncStickerLibrary(force);
      const listResult = formatStickerList(synced?.entries ?? getStickerEntries(), query, count);
      sendJson({ ok: true, key, ...listResult, syncedAt: synced?.syncedAt ?? getStickerSyncedAt(), fromCache: synced?.fromCache ?? false });
    } catch (error) {
      sendJson({ ok: false, error: `获取表情列表失败：${error?.message ?? error}` }, 500);
    }
  }

  return { image, selfImage, note, remark, list };
}
