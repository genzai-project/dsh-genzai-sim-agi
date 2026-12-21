#!/usr/bin/env node
/**
 * @file src/bridge/sticker-store.js
 * @role 表情包本地知识库（QQ 收藏表情同步 / 列表 / 图片字节 / 认知标注 / 收藏 / 群聊推荐）。
 *       `src/bridge.js` 只留 `createStickerStore({...})` 装配一次，再按原函数名解构。
 * @exports createStickerStore
 * @note 库文件读失败时降级为「只读不写」——绝不把损坏当空库回写（原行为不变）。
 * @note 跨 realm：bot/cfg 用取值器晚绑定；sticker-lib / sticker-semantics / media / send-chain 的能力全部注入。
 */
export function createStickerStore(deps) {
  const {
    cfg, getBot, log, STICKER_FILE,
    loadStickerStore, saveStickerStore, mergeStickerLibrary, findSticker, formatStickerList,
    applyStickerNote, ensureStickerIndex, rankStickers, detectEmotions, buildStickerMatchHint,
    getCaptureSendGuard, getSocialV2State, fetchOneBotImage, fetchFaceMedia,
  } = deps;

    // ── 表情包体系（二代仿真）本地知识库 ────────────────────────────────────
    // 库文件损坏/读不动时**不能当成空库继续**：下面任何一次 saveStickerStoreSafe 都会把
    // 「空库」写回去，把 AI 学到的 localNote/tags/usage 永久清零。读失败就显式降级为
    // 「只读不写」，并留下醒目日志（与 loadSlang 的 slangStoreWritable 同一套路）。
    let stickerEntries = [];
    let stickerStoreWritable = true;
    try {
      stickerEntries = loadStickerStore(STICKER_FILE);
    } catch (error) {
      stickerStoreWritable = false;
      log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
    }
    let stickerSyncedAt = 0; // 上次从 SnowLuma 拉取收藏表情的时间戳（毫秒）
    let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

    function stickerEnabled() {
      return cfg.socialV2?.sticker?.enabled !== false;
    }

    function saveStickerStoreSafe() {
      if (!stickerStoreWritable) return; // 读失败时绝不回写，避免把「损坏」当成「空库」落盘
      try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情库失败:', error?.message ?? error); }
    }

    // 启动时补编号 + 情绪/内容/关键词（老库没有这些字段，用户 2026-10-23 要求「已经收藏的也做一下」）。
    // 只补缺失字段：模型看过图后写下的标注永远优先，自动推断只做兜底。
    try {
      const indexed = ensureStickerIndex(stickerEntries);
      stickerEntries = indexed.entries;
      if (indexed.changed) {
        saveStickerStoreSafe();
        log(`[sticker] 已补全表情编号/情绪/内容 ${stickerEntries.length} 条`);
      }
    } catch (error) {
      log(`[sticker] 表情编号/情绪自动补全失败（不影响发送，仅影响推荐）：${error?.message ?? error}`);
    }

    // 从 SnowLuma OneBot 拉取 QQ 账号收藏表情（fetch_custom_face_detail），并合并进本地库。
    // force=true 时忽略 TTL 强制刷新；失败时返回 null（调用方决定是否使用缓存）。
    async function syncStickerLibrary(force = false) {
      if (cfg.socialV2?.sticker?.enabled === false) return null;
      const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
      const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
      const now = Date.now();
      if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
        return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
      }
      try {
        const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
        const response = await getBot().request('fetch_custom_face_detail', { count });
        if (!response || response.status !== 'ok' || response.retcode !== 0) {
          throw new Error(`fetch_custom_face_detail 失败: ${response?.wording || response?.retcode || 'unknown'}`);
        }
        // 只有拿到合法数组才允许合并；data 缺失/异常时不能拿空数组清空本地 QQ 表情库。
        if (!Array.isArray(response.data)) {
          throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
        }
        const fetched = response.data;
        stickerEntries = mergeStickerLibrary(stickerEntries, fetched, { complete: fetched.length < count });
        // 新收藏的表情在这里拿到编号和情绪/内容兜底标注（QQ 端新增的表情本地一条都没有）
        stickerEntries = ensureStickerIndex(stickerEntries).entries;
        stickerSyncedAt = Date.now();
        saveStickerStoreSafe();
        log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 个（本地库 ${stickerEntries.length} 条）`);
        return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false };
      } catch (error) {
        log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
        return null;
      }
    }

    // 返回给 AI 的表情列表（带本地认知）。
    async function listStickersForV2(query = '', count = 48, force = false) {
      const synced = await syncStickerLibrary(force);
      const entries = synced?.entries ?? stickerEntries;
      return formatStickerList(entries, query, count);
    }

    // 取单个表情的图片字节（多模态用）。
    async function getStickerImageData(stickerId) {
      const synced = await syncStickerLibrary(false);
      const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
      if (!entry) {
        // 本地没有时，尝试强制刷新一次再找（收藏可能在会话过程中新增）
        const forced = await syncStickerLibrary(true);
        const entry2 = findSticker(forced?.entries ?? stickerEntries, stickerId);
        if (!entry2) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
        return entry2;
      }
      return entry;
    }

    // 更新本地 AI 认知（含义/标签/用法/情绪/内容/关键词）。
    // patch 形式，方便收藏、备注、控制台三条通道共用同一套字段校验（见 applyStickerNote）。
    function applyStickerNoteV2(stickerId, patch = {}) {
      const clean = {};
      if (patch.note !== undefined && patch.note !== null) clean.note = String(patch.note);
      if (patch.tags !== undefined && patch.tags !== null) clean.tags = Array.isArray(patch.tags) ? patch.tags.map(String) : String(patch.tags).split(/[,，\s]+/);
      if (patch.usage !== undefined && patch.usage !== null) clean.usage = String(patch.usage);
      if (patch.emotion !== undefined && patch.emotion !== null) clean.emotion = String(patch.emotion);
      if (patch.emotionAlt !== undefined && patch.emotionAlt !== null) clean.emotionAlt = Array.isArray(patch.emotionAlt) ? patch.emotionAlt.map(String) : String(patch.emotionAlt).split(/[,，\s]+/);
      if (patch.content !== undefined && patch.content !== null) clean.content = String(patch.content);
      if (patch.keywords !== undefined && patch.keywords !== null) clean.keywords = Array.isArray(patch.keywords) ? patch.keywords.map(String) : String(patch.keywords).split(/[,，\s]+/);
      const updated = applyStickerNote(stickerEntries, stickerId, clean);
      if (!updated.entry) return null;
      stickerEntries = updated.entries;
      saveStickerStoreSafe();
      return updated.entry;
    }

    // 给「刚到的消息」算一条表情推荐（编号 + 情绪 + 内容）。
    //
    // 为什么不能只放在唤醒提示里：消息经常**在 AI 已经醒着的时候**到达（长轮询
    // qq_wait_for_messages、或翻 qq_get_unread_messages），这时不会重新构建唤醒提示，
    // 模型只看得到工具返回的 newMessages。2026-10-24 02:14 实测：402 群里
    // 「求求别再嘲笑我的回复了」正好在 wait 期间到达，唤醒提示里的推荐根本没机会出现，
    // 模型只回了一句文字。所以 wait / unread 的返回里也要带同一份推荐。
    function stickerMatchFor(messages) {
      const stickerCfg = cfg.socialV2?.sticker ?? {};
      if (stickerCfg.enabled === false || stickerCfg.includeInPrompt === false) return null;
      if (!Array.isArray(stickerEntries) || !stickerEntries.length) return null;
      // 只看最近 4 条：未读一次可能几十条，全拼进去会把当前情绪稀释掉
      const list = (Array.isArray(messages) ? messages : []).filter((m) => m && !m.isSelf).slice(-4);
      const windowText = list.map((m) => String(m.text || m.plain || '')).join(' ').replace(/\s+/g, ' ').trim();
      if (!windowText) return null;
      // 优先盯「最新一条」：群聊里要接的通常就是最后这句。
      // 用 4 条窗口时，一句「求求别再嘲笑我的回复」会被前后几条闲聊稀释成只有情绪分，
      // #05/#06 打平后按编号排序，结果推不出最贴切的那张（2026-10-24 实测）。
      // 太短（「哈哈」「[图片]」）就没有语义，退回窗口。
      const lastText = String(list[list.length - 1]?.text || list[list.length - 1]?.plain || '').replace(/\s+/g, ' ').trim();
      const focusText = lastText.length >= 4 ? lastText : windowText;
      const matchCfg = stickerCfg.match ?? {};
      const rankOpts = {
        topK: Math.max(1, Math.min(3, Number(matchCfg.topK) || 2)),
        minScore: Number.isFinite(Number(matchCfg.minScore)) ? Number(matchCfg.minScore) : undefined
      };
      let ranked = rankStickers(stickerEntries, focusText, rankOpts);
      let usedText = focusText;
      if (!ranked.length && focusText !== windowText) {
        ranked = rankStickers(stickerEntries, windowText, rankOpts);
        usedText = windowText;
      }
      if (!ranked.length) return null;
      const moods = detectEmotions(usedText).slice(0, 2).map((h) => h.label);
      return {
        hint: buildStickerMatchHint(ranked, { moods, max: ranked.length }),
        moods,
        matches: ranked.map((r) => ({
          no: r.no,
          ref: `#${String(r.no).padStart(2, '0')}`,
          emotion: r.emotionLabel,
          content: r.content,
          score: r.score
        }))
      };
    }

    // 修改 QQ 账号里的收藏表情备注（modify_custom_face），并同步本地 desc。
    async function setStickerRemarkV2(stickerId, remark) {
      const synced = await syncStickerLibrary(false);
      const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
      if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
      const cleanRemark = String(remark ?? '').trim().slice(0, 50);
      const response = await getBot().request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
      if (!response || response.status !== 'ok' || response.retcode !== 0) {
        throw new Error(`modify_custom_face 失败: ${response?.wording || response?.retcode || 'unknown'}`);
      }
      const updated = applyStickerNote(stickerEntries, entry.id, {});
      // 直接改 desc（保留本地认知）
      const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
      if (idx >= 0) {
        updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
      }
      stickerEntries = updated.entries;
      saveStickerStoreSafe();
      return stickerEntries.find((e) => e.id === entry.id) || null;
    }

    // 收藏聊天里的一张表情（add_custom_face），并按 AI 看到的含义写简短备注（modify_custom_face）。
    async function collectStickerV2(key, messageRef, remark, meta = {}) {
      const assertSendAllowed = getCaptureSendGuard()(key);
      const st = getSocialV2State(key);
      const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))));
      if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
      if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
      const mediaList = Array.isArray(found.media) ? found.media : [];
      if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
      const media = mediaList[0];
      let file = '';
      if (media?.kind === 'image') {
        // 优先取图片字节转 base64，避免 SnowLuma 直接下载聊天图片 URL 失败（带签名/防盗链）。
        // 严禁把消息里的原始 media.url / media.file 直接交给 OneBot 去下载：那会绕过 SSRF/本地文件防护。
        const img = await fetchOneBotImage(media);
        if (img?.buffer) {
          file = 'base64://' + img.buffer.toString('base64');
        } else {
          throw new Error('无法安全获取该图片字节，已拒绝收藏');
        }
      } else if (media?.kind === 'face') {
        const face = await fetchFaceMedia(media);
        if (face?.buffer) file = 'base64://' + face.buffer.toString('base64');
      }
      if (!file) throw new Error('无法获取该表情的图片源');
      assertSendAllowed();
      const addRes = await getBot().request('add_custom_face', { file });
      if (!addRes || addRes.status !== 'ok' || addRes.retcode !== 0) {
        throw new Error(`add_custom_face 失败: ${addRes?.wording || addRes?.retcode || 'unknown'}`);
      }
      const emojiId = String(addRes.data?.emoji_id || '');
      if (!emojiId) throw new Error('add_custom_face 未返回 emoji_id');
      const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
      const cleanRemark = String(remark ?? '').trim().slice(0, maxRemarkChars);
      if (cleanRemark) {
        assertSendAllowed();
        const modRes = await getBot().request('modify_custom_face', { emoji_id: emojiId, desc: cleanRemark });
        if (!modRes || modRes.status !== 'ok' || modRes.retcode !== 0) {
          log(`[sticker] 收藏成功但备注失败 ${emojiId}: ${modRes?.wording || modRes?.retcode || 'unknown'}`);
        }
      }
      // 强制刷新本地库，让刚收藏的表情立即可用（并在合并时拿到编号 + 兜底情绪/内容）。
      const synced = await syncStickerLibrary(true);
      const entry = findSticker(synced?.entries ?? stickerEntries, emojiId);
      // 收藏时模型看过图，顺手给的 emotion/content 比事后自动推断准，直接落到本地库。
      let tagged = entry;
      if (entry && (meta.emotion || meta.content || (Array.isArray(meta.keywords) && meta.keywords.length))) {
        tagged = applyStickerNoteV2(entry.id, {
          emotion: meta.emotion,
          content: meta.content,
          keywords: meta.keywords
        }) || entry;
      }
      return { emojiId, entry: tagged || null, remark: cleanRemark };
    }
  return {
    stickerEnabled, saveStickerStoreSafe, syncStickerLibrary, listStickersForV2, getStickerImageData,
    applyStickerNoteV2, stickerMatchFor, setStickerRemarkV2, collectStickerV2, stickerStoreWritable,
    getStickerEntries: () => stickerEntries,
    setStickerEntries: (value) => { stickerEntries = value; },
    getStickerSyncedAt: () => stickerSyncedAt,
    getLastForcedAgentStickerSync: () => lastForcedAgentStickerSync,
    setLastForcedAgentStickerSync: (value) => { lastForcedAgentStickerSync = value; },
  };
}
