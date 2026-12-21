import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/social-v2-read.js
 * @role 二代仿真读取/收尾：prompt / snapshot / unread / recent / mark-read / close
 * @exports createSocialV2ReadRoutes
 * @note selfDisplayName/selfUserId 是 late let，slang/sticker 数组会被重新赋值，必须 getter 注入。
 */
export function createSocialV2ReadRoutes(deps) {
  const {
    getCfg, getCurrentMode, readBody, log,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State,
    syncStickerLibrary, readRoleState, readRoleStateFor = null,
    getSelfDisplayName, getSelfUserId, getSelfDisplayNameFor = null, getSelfUserIdFor = null,
    selfIdentityTextV2,
    groupProfile, currentRoleHintV2, currentRoleHint,
    characterHomeMemoryBlock, memoryCardPromptBlock, characterHomeInnerBlock,
    characterHomeSkillsBlock, personaSceneFromKey, homeAddresses, readCurrentCharacter,
    characterIdForKey = null,
    replyTimingV2, computeWakeSafetyV2, formatMemoryV2, formatParticipationV2,
    getStickerEntries, buildStickerContext, buildStickerStrategyHint, stickerEnabled,
    closureConfigV2, assessClosureV2, closureStatus,
    voiceLibrary, voiceCfg, buildContextSnapshot, unreadNoticeV2,
    noteModelMessagesV2, readThroughSeqV2, stickerMatchFor,
    requestedReadThroughSeqV2, isSleepingConfigV2, preSleepWaitBlockedV2,
    acknowledgeMessagesV2, ensureWakeableV2, markReadCalledKeys,
    saveSocialV2State, closeConversationV2,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, readBody, agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    getSocialV2State, syncStickerLibrary, readRoleState, getSelfDisplayName, getSelfUserId,
    selfIdentityTextV2, groupProfile, currentRoleHintV2, currentRoleHint,
    characterHomeMemoryBlock, memoryCardPromptBlock, characterHomeInnerBlock,
    characterHomeSkillsBlock, personaSceneFromKey, homeAddresses, readCurrentCharacter,
    replyTimingV2, computeWakeSafetyV2, formatMemoryV2, formatParticipationV2,
    getStickerEntries,
    buildStickerContext, buildStickerStrategyHint, stickerEnabled, closureConfigV2,
    assessClosureV2, closureStatus, voiceLibrary, voiceCfg, buildContextSnapshot,
    unreadNoticeV2, noteModelMessagesV2, readThroughSeqV2, stickerMatchFor,
    requestedReadThroughSeqV2, isSleepingConfigV2, preSleepWaitBlockedV2,
    acknowledgeMessagesV2, ensureWakeableV2, saveSocialV2State, closeConversationV2,
  })) {
    if (!value) throw new Error(`createSocialV2ReadRoutes: 缺少依赖 ${name}`);
  }

  async function prompt(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getPrompt')) { sendJson({ ok: false, error: '工具未启用：qq_get_prompt' }, 403); return; }
    const st = getSocialV2State(key);
    // 让 prompt 里的表情摘要尽量新鲜：按 TTL 同步一次 QQ 收藏表情（失败不阻塞）。
    if (cfg.socialV2?.sticker?.enabled !== false) {
      try { await syncStickerLibrary(false); } catch {}
    }
    const roleState = (typeof readRoleStateFor === 'function' ? readRoleStateFor(key) : readRoleState());
    const selfDisplayNameFor = (k) => (typeof getSelfDisplayNameFor === 'function' ? getSelfDisplayNameFor(k) : getSelfDisplayName());
    const selfUserIdFor = (k) => (typeof getSelfUserIdFor === 'function' ? getSelfUserIdFor(k) : getSelfUserId());
    const characterIdNow = (() => {
      if (typeof characterIdForKey === 'function') {
        try { return String(characterIdForKey(key) || ''); } catch { return ''; }
      }
      try { return String(readCurrentCharacter()?.id || ''); } catch { return ''; }
    })();
    const toolMap = {
      getPrompt: 'qq_get_prompt',
      getUnread: 'qq_get_unread_messages',
      getRecent: 'qq_get_recent_messages',
      socialState: 'qq_social_state',
      sendGroup: 'qq_send_group_message',
      sendPrivate: 'qq_send_private_message',
      reply: 'qq_reply',
      sendBurst: 'qq_send_burst',
      sendMessage: 'qq_send_message',
      waitMessages: 'qq_wait_for_messages',
      feedback: 'qq_report_feedback',
      getMyRecent: 'qq_get_my_recent_messages',
      getMessageDetail: 'qq_get_message_detail',
      getActiveMembers: 'qq_get_active_members',
      setWakeConfig: 'qq_set_wake_config',
      markRead: 'qq_mark_read',
      closeConversation: 'qq_close_conversation',
      memory: 'qq_memory_append / qq_memory_query / qq_memory_remove / qq_memory_clear',
      characterCard: 'home_character_card',
      innerState: 'home_inner_state',
      skills: 'home_skill',
      deepMemory: 'home_memory_deep',
      getImages: 'qq_get_message_images',
      getForwardMsg: 'qq_get_forward_msg',
      sendPoke: 'qq_send_poke',
      listStickers: 'qq_list_stickers',
      getStickerImage: 'qq_get_sticker_image',
      sendSticker: 'qq_send_sticker',
      setStickerRemark: 'qq_set_sticker_remark',
      stickerNote: 'qq_sticker_note',
      collectSticker: 'qq_collect_sticker',
      getSelfImage: 'qq_get_self_image',
      sendVoice: 'qq_send_voice / qq_list_voices'
    };
    const tools = cfg.socialV2?.tools ?? {};
    const stickerToolFlags = new Set(['listStickers', 'getStickerImage', 'sendSticker', 'setStickerRemark', 'stickerNote', 'collectSticker']);
    const enabledTools = [];
    for (const [flag, name] of Object.entries(toolMap)) {
      if (tools[flag] !== false && !(stickerToolFlags.has(flag) && !stickerEnabled())) enabledTools.push(name);
    }
    const stickerEntries = getStickerEntries();
    sendJson({
      ok: true,
      key,
      time: new Date().toISOString(),
      // 机器人自己的身份：agent 需要它才能把「@樰」对到自己身上（issue #29）。
      self: {
        nickname: selfDisplayNameFor(key) || null,
        userId: selfUserIdFor(key) || null,
        line: selfIdentityTextV2(key).trim() || null
      },
      conversation: (() => {
        const parsedConv = parseSessionKey(key);
        if (!parsedConv || parsedConv.kind !== 'group') return { key, kind: 'private', name: '', memberCount: 0 };
        const profile = groupProfile(key, getSocialV2State(key));
        return { key, kind: 'group', name: profile.name || '', memberCount: Number(profile.memberCount) || 0 };
      })(),
      role: (() => {
        const personaMode = url.searchParams.get('mode') === 'full' ? 'full' : (sessionKind(key) === 'group' ? 'tone' : 'full');
        return { name: roleState.role ?? null, mode: personaMode, hint: currentMode === 'reserved2' ? currentRoleHintV2(key, personaMode) : currentRoleHint(key, personaMode) };
      })(),
      memoryCard: cfg.characterHome?.pointerMode !== false ? '' : (characterHomeMemoryBlock(key) || memoryCardPromptBlock(key)),
      innerState: cfg.characterHome?.pointerMode !== false ? '' : characterHomeInnerBlock(key),
      skills: cfg.characterHome?.pointerMode !== false ? '' : characterHomeSkillsBlock(key),
      home: cfg.characterHome?.pointerMode !== false
        ? { addresses: homeAddresses(characterIdNow), note: '读角色卡/记忆/技巧请用对应 home_* 工具；地址不是内容。' }
        : null,
      recommended: cfg.socialV2?.provideRecommendations === false ? null : {
        wake: cfg.socialV2?.wake ?? {},
        send: cfg.socialV2?.send ?? {},
        wait: cfg.socialV2?.wait ?? {}
      },
      enabledTools,
      replyTiming: replyTimingV2(st),
      unreadCount: st.unread.length,
      recentCount: st.recentMessages.length,
      currentWakeConfig: st.wakeConfig,
      wakeSafety: computeWakeSafetyV2(st.wakeConfig),
      memory: formatMemoryV2(st),
      participation: formatParticipationV2(st),
      stickers: {
        enabled: cfg.socialV2?.sticker?.enabled !== false,
        total: stickerEntries.length,
        context: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerContext(stickerEntries, cfg.socialV2?.sticker?.promptMaxStickers ?? 8) : '',
        strategy: cfg.socialV2?.sticker?.includeInPrompt !== false ? buildStickerStrategyHint() : ''
      },
      // 对话收尾：给模型的当前判断参数 + 上次结束点；收不收由模型决定。
      closure: {
        config: closureConfigV2(),
        assessment: (() => {
          const a = assessClosureV2(key, st);
          return { verdict: a.verdict, score: a.score, reasons: a.reasons, signals: a.signals };
        })(),
        last: closureStatus(st.closure, Date.now())
      },
      // 语音库摘要：让 AI 一开始就知道有哪些语音可发（真发之前用 qq_list_voices 看详情）。
      voices: cfg.socialV2?.voice?.enabled === false ? { enabled: false } : {
        enabled: true,
        total: voiceLibrary().length,
        names: voiceLibrary().slice(0, 12).map((v) => v.name),
        maxSeconds: voiceCfg().maxSeconds,
        hint: '可用 qq_list_voices 查看语音库，再用 qq_send_voice 把其中一个当语音发出去'
      }
    });
  }

  async function snapshot(req, res, url, sendJson) {
    const cfg = getCfg();
    const key = String(url.searchParams.get('key') ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getSnapshot')) { sendJson({ ok: false, error: '工具未启用：qq_get_context_snapshot' }, 403); return; }
    const include = String(url.searchParams.get('include') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const st = getSocialV2State(key);
    const configured = cfg.socialV2?.snapshot ?? {};
    const caps = {
      unread: url.searchParams.get('unreadLimit') ?? configured.unread,
      recent: url.searchParams.get('recentLimit') ?? configured.recent,
      activeMembers: url.searchParams.get('activeLimit') ?? configured.activeMembers,
      textChars: url.searchParams.get('textChars') ?? configured.textChars,
    };
    const snapshot = buildContextSnapshot({
      key,
      st,
      groupName: groupProfile(key, st).name || '',
      include,
      caps,
      afterSeq: Number(url.searchParams.get('afterSeq') ?? 0) || 0,
    });
    sendJson({ ...snapshot, ...(unreadNoticeV2(st) || {}) });
  }

  async function unread(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 30));
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getUnread')) { sendJson({ ok: false, error: '工具未启用：qq_get_unread_messages' }, 403); return; }
    const afterRaw = url.searchParams.get('afterSeq');
    const afterSeq = afterRaw === null ? null : Number(afterRaw);
    if (afterRaw !== null && (!/^\d+$/.test(afterRaw) || !Number.isSafeInteger(afterSeq) || afterSeq < 0)) {
      sendJson({ ok: false, error: 'afterSeq 必须是非负安全整数；从最早未读开始请传 0' }, 400);
      return;
    }
    const st = getSocialV2State(key);
    // Preserve the old tail read by default; cursor paging lets a backlog
    // larger than one response be read completely, even outside recent.
    const messages = afterSeq === null ? st.unread.slice(-limit)
      : st.unread.filter((m) => Number.isSafeInteger(m.seq) && m.seq > afterSeq).slice(0, limit);
    const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
    // 翻未读是最常见的新消息入口，同样带上表情推荐
    const stickerMatch = stickerMatchFor(messages);
    sendJson({ ok: true, key, unreadCount: st.unread.length, ...(stickerMatch ? { stickerMatch } : {}), messages, readThroughSeq, ...(unreadNoticeV2(st) || {}) });
  }

  async function recent(req, res, url, sendJson) {
    const key = String(url.searchParams.get('key') ?? '').trim();
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20));
    const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('getRecent')) { sendJson({ ok: false, error: '工具未启用：qq_get_recent_messages' }, 403); return; }
    const st = getSocialV2State(key);
    const start = Math.max(0, st.recentMessages.length - offset - limit);
    const end = Math.max(0, st.recentMessages.length - offset);
    const messages = st.recentMessages.slice(start, end);
    const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, messages) : readThroughSeqV2(st);
    sendJson({ ok: true, key, messages, readThroughSeq, ...(unreadNoticeV2(st) || {}) });
  }

  async function markRead(req, res, url, sendJson) {
    const cfg = getCfg();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('markRead')) { sendJson({ ok: false, error: '工具未启用：qq_mark_read' }, 403); return; }
    const st = getSocialV2State(key);
    // 注意：不带 throughSeq 的调用会清空全部未读，这是**有意保留的兼容语义**
    // （旧 preset 与「没有水位」的收尾调用；见 acknowledgeMessagesV2 的注释与
    // test-token-economy 的 legacy 用例）。当前 preset 会明确要求带上 readThroughSeq 水位。
    const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
    // 如果当前已经是“潜水”唤醒配置，且最近还有对话/刚被唤醒，不允许用 mark_read 直接回到潜水；
    // 必须先等够沉睡前观察窗口，避免“聊两句又去潜水”。
    if (isSleepingConfigV2(st.wakeConfig) && preSleepWaitBlockedV2(st)) {
      const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
      const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
      const remainMin = Math.ceil(remaining / 60000);
      sendJson({
        ok: false,
        code: 'PRE_SLEEP_WAIT_REQUIRED',
        error: `还不能通过 qq_mark_read 直接回到潜水：还需等待约 ${remainMin} 分钟无新消息，或调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察。如果等待期间有人发新消息，请先查看返回的 newMessages；判断不需要你参与就可以直接收尾沉睡，若你参与了则需下次再等观察窗口。`,
        hint: '不要重复 mark_read；先 wait，等返回 shouldSleep=true 后再设置唤醒/收尾。',
        nextStep: 'qq_wait_for_messages',
        preSleepWaitMs: preSleepMs,
        preSleepWaitRemainingMs: remaining,
        retryAfterMs: remaining
      }, 400);
      return;
    }
    const markedCount = acknowledgeMessagesV2(st, throughSeq);
    st.lastActionAt = Date.now();
    st.wakeConfig.noActionCount = 0;
    // 防止“有限潜水被 timeout 唤醒后 sleepUntil 被清空、又 mark_read 收尾”导致无定时器无触发条件的静默态。
    if (!st.wakeConfig.infinite && !st.wakeConfig.sleepUntil) {
      st.wakeConfig.infinite = true;
    }
    ensureWakeableV2(st, { key });
    st.wakeConfig.confirmedAt = Date.now();
    st.wakeConfig.confirmedBy = 'mark_read';
    markReadCalledKeys.add(key);
    saveSocialV2State();
    log(`[reserved2] 控制台/工具标记 ${key} 未读已读：${markedCount} 条，已确认下一次唤醒配置`);
    sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig).guaranteed, wakeSafety: computeWakeSafetyV2(st.wakeConfig), wakeConfig: st.wakeConfig });
  }

  async function close(req, res, url, sendJson) {
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('closeConversation')) { sendJson({ ok: false, error: '工具未启用：qq_close_conversation' }, 403); return; }
    try {
      const result = closeConversationV2(key, body);
      sendJson(result);
    } catch (error) {
      sendJson({
        ok: false,
        error: error?.message ?? String(error),
        code: error?.code,
        hint: error?.hint,
        nextStep: error?.nextStep,
        assessment: error?.assessment,
      }, Number(error?.statusCode) || 400);
    }
  }

  return { prompt, snapshot, unread, recent, markRead, close };
}
