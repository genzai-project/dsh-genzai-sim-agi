import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/social-v2-send.js
 * @role 二代仿真发送：send-burst / send-message / send-poke
 * @exports createSocialV2SendRoutes
 * @note socialV2/bot 初始化晚于路由表构造，必须 getter 注入。
 */
export function createSocialV2SendRoutes(deps) {
  const {
    getCfg, getCurrentMode, getSocialV2, getBot, readBody, log, appendActivity,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, modeAllowed,
    shouldBlockSilentReply, getSocialV2State, fishGuardSendBlock, tokenGuardSendBlock,
    sendRateLimitInfo, reportLimitEvent, computeGapsV2, sendMessagesV2,
    recordSentMessagesV2, resolveReplyTargetV2, saveSocialV2State,
    scheduleReplyCheckV2, findCjkSpaceWarning, findSplitBoundaryWarning,
    assertGroupMember, captureSendGuard, SENSITIVE_RE,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, getSocialV2, getBot, readBody,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, modeAllowed,
    shouldBlockSilentReply, getSocialV2State, fishGuardSendBlock, tokenGuardSendBlock,
    sendRateLimitInfo, reportLimitEvent, computeGapsV2, sendMessagesV2,
    recordSentMessagesV2, resolveReplyTargetV2, saveSocialV2State,
    scheduleReplyCheckV2, findCjkSpaceWarning, findSplitBoundaryWarning,
    assertGroupMember, captureSendGuard,
  })) {
    if (!value) throw new Error(`createSocialV2SendRoutes: 缺少依赖 ${name}`);
  }
  const SENSITIVE = SENSITIVE_RE ?? /(?!)/;
  // C1b：模型发完消息就结束、不 mark_read/close，unread 会一直累积。
  // 在工具结果里给一个可执行的下一步（比只写在长提示词里更容易被看到）。
  const CLOSING_NEXT_STEP = '如果这段对话不再处理，调用 qq_mark_read(throughSeq=读到的水位) 或 qq_close_conversation；不要只发消息就结束。';

  async function sendBurst(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    let rawMessages = body.messages;
    if (typeof rawMessages === 'string') {
      const trimmed = rawMessages.trim();
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) rawMessages = parsed.map(String);
        } catch {}
      } else if (trimmed.startsWith('"')) {
        // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
        try {
          const parsed = JSON.parse(trimmed);
          if (typeof parsed === 'string') rawMessages = parsed;
          else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
        } catch {}
      }
    }
    const messages = Array.isArray(rawMessages)
      ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
      : (typeof rawMessages === 'string' ? [String(rawMessages).trim()].filter(Boolean) : []);
    const replyToMessageId = body.replyToMessageId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      sendJson({ ok: false, error: 'qq_send_burst 暂不支持引用，请使用 qq_reply' }, 400);
      return;
    }
    if (!key || !messages.length) {
      sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
      return;
    }
    const sendCfgBurst = cfg.socialV2?.send ?? {};
    if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
      sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
      return;
    }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('sendBurst')) { sendJson({ ok: false, error: '工具未启用：qq_send_burst' }, 403); return; }
    if (currentMode !== 'reserved2') {
      sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403);
      return;
    }
    if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) {
      sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400);
      return;
    }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    if (shouldBlockSilentReply(key)) {
      sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
      return;
    }
    const sendCfg = cfg.socialV2?.send ?? {};
    const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (messages.length > maxMsgs) {
      sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
      return;
    }
    for (const msg of messages) {
      if (msg.length > maxChars) {
        sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字；内容太长先总结/挑重点，不要拆成 10 条刷屏` }, 400);
        return;
      }
      if (SENSITIVE.test(msg)) {
        sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
        return;
      }
    }
    const st = getSocialV2State(key);
    const fishBlock = fishGuardSendBlock(key, st);
    if (fishBlock) { sendJson({ ok: false, ...fishBlock }, 403); return; }
    const tokenBlock = tokenGuardSendBlock(key, st, messages.length);
    if (tokenBlock) { sendJson({ ok: false, ...tokenBlock }, 429); return; }
    const now = Date.now();
    try {
      const rateLimit = sendRateLimitInfo(key, st, sendCfg, messages.length);
      if (rateLimit) { reportLimitEvent(key, rateLimit); sendJson(rateLimit, 429); return; }
      // 先预占发送额度，避免并发绕过限频
      for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      const delays = computeGapsV2(messages, 'auto', undefined, undefined, sendCfg);
      const sentMessages = await sendMessagesV2(key, messages, delays);
      recordSentMessagesV2(key, sentMessages);
      st.lastAiReplyAt = now;
      st.lastActionAt = now;
      st.wakeConfig.noActionCount = 0;
      saveSocialV2State();
      log(`[reserved2] 工具分条发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
      appendActivity(`${key} [reserved2] 工具分条发送：成功 ${sentMessages.length}/${messages.length} 条`);
      if (sentMessages.length > 0) scheduleReplyCheckV2(key);
      const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
      const spaceWarn = findCjkSpaceWarning(messages);
      const splitWarn = findSplitBoundaryWarning(messages);
      sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, nextStep: CLOSING_NEXT_STEP, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
    } catch (error) {
      if (error?.sent?.length) {
        recordSentMessagesV2(key, error.sent);
        log(`[reserved2] 工具分条发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
      }
      // 失败/未发出的消息回滚预占的发送额度，避免假 429。
      const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
      const failedCount = Math.max(0, messages.length - sentCount);
      for (let i = 0; i < failedCount; i++) {
        const idx = st.sendTimes.indexOf(now);
        if (idx >= 0) st.sendTimes.splice(idx, 1);
      }
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      saveSocialV2State();
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  async function sendMessage(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    let rawMessages = body.messages;
    if (typeof rawMessages === 'string') {
      const trimmed = rawMessages.trim();
      // 兼容模型把数组序列化成 JSON 字符串传入的情况，例如 "[...]"。
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) rawMessages = parsed.map(String);
        } catch {}
      } else if (trimmed.startsWith('"')) {
        // 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
        try {
          const parsed = JSON.parse(trimmed);
          if (typeof parsed === 'string') rawMessages = parsed;
          else if (Array.isArray(parsed)) rawMessages = parsed.map(String);
        } catch {}
      }
    }
    const isRawString = typeof rawMessages === 'string';
    const messages = Array.isArray(rawMessages)
      ? rawMessages.map((m) => String(m ?? '').trim()).filter(Boolean)
      : (isRawString ? [String(rawMessages).trim()].filter(Boolean) : []);
    const replyToMessageId = body.replyToMessageId;
    const atUserId = body.atUserId ?? null;
    // 二代不再按空格自动分条：字符串就是一条消息，数组模式原样使用调用方间隔。
    const gapMode = (body.gapMode === 'fixed' || body.gapMode === 'byLength') ? body.gapMode : 'auto';
    const gapMs = Number(body.gapMs);
    const gaps = Array.isArray(body.gaps) ? body.gaps.map(Number) : [];
    if (!key || !messages.length) {
      sendJson({ ok: false, error: 'key 和 messages 不能为空' }, 400);
      return;
    }
    const sendCfgBurst = cfg.socialV2?.send ?? {};
    if (sendCfgBurst.burstEnabled === false && messages.length > 1) {
      sendJson({ ok: false, error: '已禁用多条发送，请合并为一条消息' }, 403);
      return;
    }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('sendMessage')) { sendJson({ ok: false, error: '工具未启用：qq_send_message' }, 403); return; }
    if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    if (kind === 'private' && atUserId) {
      sendJson({ ok: false, error: '私聊不需要 @' }, 400);
      return;
    }
    if (shouldBlockSilentReply(key)) {
      sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
      return;
    }
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
      sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
      return;
    }
    const sendCfg = cfg.socialV2?.send ?? {};
    const maxMsgs = Math.max(1, Number(sendCfg.burstMaxMessages) || 8);
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (messages.length > maxMsgs) {
      sendJson({ ok: false, error: `最多发送 ${maxMsgs} 条` }, 400);
      return;
    }
    for (const msg of messages) {
      if (msg.length > maxChars) {
        sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字；内容太长先总结/挑重点，不要拆成 10 条刷屏` }, 400);
        return;
      }
      if (SENSITIVE.test(msg)) {
        sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403);
        return;
      }
    }
    const delays = computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg);
    // 先做发送频率检查并预占额度，再解析引用目标，避免未限流的引用查询打爆 OneBot。
    const st = getSocialV2State(key);
    const fishBlock = fishGuardSendBlock(key, st);
    if (fishBlock) { sendJson({ ok: false, ...fishBlock }, 403); return; }
    const tokenBlock = tokenGuardSendBlock(key, st, messages.length);
    if (tokenBlock) { sendJson({ ok: false, ...tokenBlock }, 429); return; }
    const now = Date.now();
    const rateLimit = sendRateLimitInfo(key, st, sendCfg, messages.length);
    if (rateLimit) { reportLimitEvent(key, rateLimit); sendJson(rateLimit, 429); return; }
    // 先预占发送额度，避免并发绕过限频
    for (let i = 0; i < messages.length; i++) st.sendTimes.push(now);
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
    let quotedInfo = null;
    let actualReplyToMessageId = replyToMessageId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const resolved = await resolveReplyTargetV2(st, kind, id, String(replyToMessageId).trim());
      if (!resolved) {
        // 引用解析失败：回滚已预占的发送额度
        for (let i = 0; i < messages.length; i++) {
          const idx = st.sendTimes.indexOf(now);
          if (idx >= 0) st.sendTimes.splice(idx, 1);
        }
        saveSocialV2State();
        sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
        return;
      }
      quotedInfo = resolved.info;
      actualReplyToMessageId = resolved.messageId;
    }
    try {
      const sentMessages = await sendMessagesV2(key, messages, delays, actualReplyToMessageId, atUserId);
      recordSentMessagesV2(key, sentMessages);
      st.lastAiReplyAt = now;
      st.lastActionAt = now;
      st.wakeConfig.noActionCount = 0;
      saveSocialV2State();
      log(`[reserved2] 工具统一发送 ${key}: 成功 ${sentMessages.length}/${messages.length} 条`);
      appendActivity(`${key} [reserved2] 工具统一发送：成功 ${sentMessages.length}/${messages.length} 条`);
      if (sentMessages.length > 0) scheduleReplyCheckV2(key);
      const burstHint = messages.length >= 3 ? '你已经连发了多条，确认是必要的吗？真人很少一口气补完。' : undefined;
      const spaceWarn = findCjkSpaceWarning(messages);
      const splitWarn = findSplitBoundaryWarning(messages);
      sendJson({ ok: true, key, sent: sentMessages.length, failed: messages.length - sentMessages.length, delays, quoted: quotedInfo, nextStep: CLOSING_NEXT_STEP, ...(burstHint ? { hint: burstHint } : {}), ...(spaceWarn ? { warn: spaceWarn } : {}), ...(splitWarn ? { splitWarn } : {}) });
    } catch (error) {
      if (error?.sent?.length) {
        recordSentMessagesV2(key, error.sent);
        log(`[reserved2] 工具统一发送部分成功 ${error.sent.length}/${messages.length} 条，已记录已发消息`);
      }
      // 失败/未发出的消息回滚预占的发送额度，避免假 429。
      const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
      const failedCount = Math.max(0, messages.length - sentCount);
      for (let i = 0; i < failedCount; i++) {
        const idx = st.sendTimes.indexOf(now);
        if (idx >= 0) st.sendTimes.splice(idx, 1);
      }
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      saveSocialV2State();
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  async function sendPoke(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    const targetUserId = String(body.targetUserId ?? body.userId ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (currentMode !== 'reserved2') { sendJson({ ok: false, error: '该接口仅 reserved2 模式可用' }, 403); return; }
    if (!req.headers['x-agent-token']) { sendJson({ ok: false, error: 'reserved2 模式发送拍一拍必须携带 agent token' }, 403); return; }
    if (!agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (!v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (!v2ToolEnabled('sendPoke')) { sendJson({ ok: false, error: '工具未启用：qq_send_poke' }, 403); return; }
    if (getSocialV2().paused) { sendJson({ ok: false, error: '二代 AI 已暂停，不能发送拍一拍' }, 403); return; }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return; }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '当前模式不允许操作该会话' }, 403);
      return;
    }
    if (shouldBlockSilentReply(key)) { sendJson({ ok: false, error: '静默模式已开启，当前不允许拍一拍' }, 403); return; }
    if (kind === 'group' && !targetUserId) {
      sendJson({ ok: false, error: '群聊拍一拍必须指定 targetUserId（要拍的群友 QQ 号）' }, 400);
      return;
    }
    if (targetUserId && !/^[1-9]\d*$/.test(targetUserId)) {
      sendJson({ ok: false, error: 'targetUserId 必须是正整数 QQ 号' }, 400);
      return;
    }
    // 群聊必须确认目标确实是本群成员（私聊天然只有双方，无需校验）。
    if (kind === 'group') {
      const memberError = await assertGroupMember(id, targetUserId);
      if (memberError) { sendJson({ ok: false, error: memberError }, 403); return; }
    }
    const st = getSocialV2State(key);
    const fishBlock = fishGuardSendBlock(key, st);
    if (fishBlock) { sendJson({ ok: false, ...fishBlock }, 403); return; }
    const tokenBlock = tokenGuardSendBlock(key, st, 1);
    if (tokenBlock) { sendJson({ ok: false, ...tokenBlock }, 429); return; }
    const sendCfg = cfg.socialV2?.send ?? {};
    const now = Date.now();
    const rateLimit = sendRateLimitInfo(key, st, sendCfg, 1);
    if (rateLimit) { reportLimitEvent(key, rateLimit); sendJson(rateLimit, 429); return; }
    st.sendTimes.push(now);
    if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
    // 成员校验是异步的（要问 OneBot）；期间操作者可能切模式/改白名单/开静默。
    // 拍一拍此前完全没有发送守卫，这里补上：真正发之前再确认一次。
    const sendGuard = captureSendGuard(key);
    try {
      sendGuard();
      if (shouldBlockSilentReply(key)) {
        const blocked = new Error('静默模式已开启，当前不允许拍一拍');
        blocked.statusCode = 403;
        throw blocked;
      }
      const bot = getBot();
      if (kind === 'group') {
        await bot.raw('group_poke', { group_id: id, user_id: Number(targetUserId) });
      } else {
        // 私聊拍一拍：send_poke 自动路由到当前私聊对象
        await bot.raw('send_poke', { user_id: id });
      }
      st.lastActionAt = now;
      st.lastAiReplyAt = now;
      st.wakeConfig.noActionCount = 0;
      const pokeText = kind === 'group'
        ? `[拍一拍] 我拍了拍 ${targetUserId}`
        : '[拍一拍] 我拍了拍你';
      st.recentMessages.push({
        messageId: null,
        sender: '我',
        text: pokeText,
        plain: pokeText,
        tail: pokeText,
        kind: 'poke',
        quoteTargetIsSelf: false,
        isOwner: true,
        ownerLabel: '我',
        isSelf: true,
        media: [],
        hasMedia: false,
        forwardIds: [],
        hasForward: false,
        poke: { targetId: targetUserId || String(id), targetIsSelf: false, groupId: kind === 'group' ? String(id) : null },
        time: Date.now()
      });
      const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
      if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
      st.preSleepWaitSatisfiedAt = 0;
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
      saveSocialV2State();
      log(`[reserved2] 工具拍一拍 ${key}${kind === 'group' ? ' -> ' + targetUserId : ''}`);
      appendActivity(`${key} [reserved2] 工具拍一拍${kind === 'group' ? ' -> ' + targetUserId : ''}`);
      sendJson({ ok: true, key, kind, targetUserId: targetUserId || String(id) });
    } catch (error) {
      const idx = st.sendTimes.indexOf(now);
      if (idx >= 0) st.sendTimes.splice(idx, 1);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      log(`[reserved2] 工具拍一拍失败 ${key}:`, error?.message ?? error);
      sendJson({ ok: false, error: `拍一拍失败：${error?.message ?? error}` }, error?.statusCode ?? 500);
    }
  }

  return { sendBurst, sendMessage, sendPoke };
}
