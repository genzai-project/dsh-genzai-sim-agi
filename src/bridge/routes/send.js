import { isLifeSleeping, lifeSleepingDenial } from '../../life-gate.js';
import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/send.js
 * @role 旧版 /api/send/{group,private,reply} 发送端点（MCP 旧发送工具仍走这里）
 * @exports createSendRoutes
 * @note socialV2/currentMode/cfg 初始化晚于路由表构造，必须 getter 注入。
 */
export function createSendRoutes(deps) {
  const {
    readBody, getCfg, getCurrentMode, getSocialV2,
    agentTokenOk, v2ToolEnabled, shouldBlockSilentReply, modeAllowed,
    getSocialV2State, resolveReplyTargetV2, sendRateLimitInfo, reportLimitEvent,
    sendMessagesV2, recordSentMessagesV2, saveSocialV2State, scheduleReplyCheckV2,
    log, appendActivity, unquoteJsonString, SENSITIVE_RE,
  } = deps;
  for (const [name, value] of Object.entries({
    readBody, getCfg, getCurrentMode, getSocialV2,
    agentTokenOk, v2ToolEnabled, shouldBlockSilentReply, modeAllowed,
    getSocialV2State, resolveReplyTargetV2, sendRateLimitInfo, reportLimitEvent,
    sendMessagesV2, recordSentMessagesV2, saveSocialV2State, scheduleReplyCheckV2,
    log, appendActivity, unquoteJsonString,
  })) {
    if (!value) throw new Error(`createSendRoutes: 缺少依赖 ${name}`);
  }
  const SENSITIVE = SENSITIVE_RE ?? /(?!)/;

  async function send(req, res, url, sendJson) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const socialV2 = getSocialV2();
    const body = await readBody(req);
    // M-4：只认 header。body.token 是旧发送面的遗留（MCP 同时发 header+body），
    // 只带 body 的请求过去会被当成「管理端」或绕过总开关，现在一律不认。
    const token = String(req?.headers?.['x-agent-token'] ?? '').trim();
    const isPrivate = url.pathname === '/api/send/private';
    const isReply = url.pathname === '/api/send/reply';
    const targetId = isPrivate ? String(body.userId ?? '').trim() : String(body.groupId ?? '').trim();
    const message = unquoteJsonString(String(body.message ?? '').trim());
    // 引用 id 与端点无关：/api/send/reply 与另两个端点都允许带（是否真的引用由下游按 id 判断）。
    const replyToMessageId = body.replyToMessageId;
    const atUserId = body.atUserId ?? null;
    const key = isPrivate ? `private:${targetId}` : `group:${targetId}`;
  // P74-R8：life=sleeping 时 QQ 出站（文本/媒体等经本发送面）在真正发送前拒绝（不依赖模型自觉）。
  try {
    const chDir = typeof currentCharacterDir === 'function' ? currentCharacterDir(key) : '';
    if (chDir && isLifeSleeping(chDir)) { const denial = lifeSleepingDenial('QQ 发送'); sendJson(denial, denial.status || 403); return; }
  } catch {}
    // 安全边界：发送工具只在 reserved2（工具仿真，必须带会话令牌）下使用。
    // 一代 chat/reserved 的自动转发已退役（P55-R3），没有免令牌发送入口。
    // 总开关/暂停对**所有**发送生效，不再用 `&& token` 让旧 body.token 面绕过去。
    if (socialV2.enabled === false) {
      sendJson({ ok: false, error: '二代仿真总开关已关闭，当前不允许发送' }, 403);
      return;
    }
    if (socialV2.paused) {
      sendJson({ ok: false, error: 'AI 已暂停，当前不允许执行发送工具' }, 403);
      return;
    }
    if (!targetId || !message) { sendJson({ ok: false, error: '目标 id 和 message 不能为空' }, 400); return; }
    if (isPrivate && atUserId) { sendJson({ ok: false, error: '私聊不需要 @' }, 400); return; }
    if (isReply && (replyToMessageId === undefined || replyToMessageId === null || String(replyToMessageId).trim() === '')) {
      sendJson({ ok: false, error: 'replyToMessageId 不能为空' }, 400);
      return;
    }
    if (currentMode === 'reserved2' && !token) { sendJson({ ok: false, error: 'reserved2 模式发送必须携带 agent token' }, 403); return; }
    if (token && !agentTokenOk(key, token)) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    const flag = isPrivate ? 'sendPrivate' : (isReply ? 'reply' : 'sendGroup');
    if (token && !v2ToolEnabled(flag)) { sendJson({ ok: false, error: `工具未启用：${flag}` }, 403); return; }
    if (shouldBlockSilentReply(key)) {
      sendJson({ ok: false, error: '静默模式已开启，当前不允许发送' }, 403);
      return;
    }
    const parsedKey = parseSessionKey(key);
    if (!parsedKey) { sendJson({ ok: false, error: 'key 格式无效' }, 400); return; }
    const kind = parsedKey.kind;
    const id = Number(parsedKey.id);
    if (!Number.isFinite(id) || id <= 0 || !modeAllowed(key, kind, id, cfg, currentMode)) {
      sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
      return;
    }
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '' && !/^-?[1-9]\d*$/.test(String(replyToMessageId).trim())) {
      sendJson({ ok: false, error: 'replyToMessageId 必须是非零整数（消息 id 可能为负数）' }, 400);
      return;
    }
    let quotedInfo = null;
    let actualReplyToMessageId = replyToMessageId;
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const stForReply = getSocialV2State(key);
      const resolved = await resolveReplyTargetV2(stForReply, kind, id, String(replyToMessageId).trim());
      if (!resolved) {
        sendJson({ ok: false, error: '无法解析被引用消息，请确认 message id 正确且属于当前会话（可用 qq_get_message_detail 查看）' }, 400);
        return;
      }
      quotedInfo = resolved.info;
      actualReplyToMessageId = resolved.messageId;
    }
    const sendCfg = cfg.socialV2?.send ?? {};
    const maxChars = Math.max(1, Number(sendCfg.maxMessageChars) || 500);
    if (message.length > maxChars) { sendJson({ ok: false, error: `单条消息不能超过 ${maxChars} 字；内容太长先总结/挑重点，不要拆成 10 条刷屏` }, 400); return; }
    if (SENSITIVE.test(message)) { sendJson({ ok: false, error: '消息含敏感信息，已阻止发送' }, 403); return; }
    // st/now 必须声明在 try **之外**：下面的 catch 要用它们回滚预占的发送额度。
    // 写在 try 里时 catch 拿到的是块作用域外的名字 ⇒ ReferenceError（send-burst
    // 曾整段踩过同型问题，见体检报告 #1 / R2）。后果不是"少一行日志"，而是
    // 失败响应变成「st is not defined」、额度不回滚（接下来一分钟全是假 429），
    // 且部分成功的已发消息不会被记进 recentMessages。
    const st = getSocialV2State(key);
    const now = Date.now();
    try {
      const maxPerMinute = Number(sendCfg.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg.maxSendPerHour) || 0;
      const recentMinute = (st.sendTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st.sendTimes || []).filter((t) => now - t < 3600000).length;
      const rateLimit = sendRateLimitInfo(key, st, sendCfg, 1);
      if (rateLimit) { reportLimitEvent(key, rateLimit); sendJson(rateLimit, 429); return; }
      st.sendTimes.push(now);
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      const sentMessages = await sendMessagesV2(key, [message], [], actualReplyToMessageId, atUserId);
      recordSentMessagesV2(key, sentMessages);
      st.lastAiReplyAt = now;
      st.lastActionAt = now;
      st.wakeConfig.noActionCount = 0;
      saveSocialV2State();
      log(`[send] ${url.pathname} ${key}: 成功 ${sentMessages.length}/1 条`);
      appendActivity(`${key} [send] 成功 ${sentMessages.length}/1 条：${message.slice(0, 80)}`);
      if (sentMessages.length > 0) scheduleReplyCheckV2(key);
      sendJson({ ok: true, key, sent: sentMessages.length, failed: sentMessages.length ? 0 : 1, quoted: quotedInfo, nextStep: '如果这段对话不再处理，调用 qq_mark_read(throughSeq=读到的水位) 或 qq_close_conversation；不要只发消息就结束。' });
    } catch (error) {
      if (error?.sent?.length) {
        recordSentMessagesV2(key, error.sent);
        log(`[send] ${url.pathname} ${key} 部分成功 ${error.sent.length}/1 条，已记录已发消息`);
      }
      // 失败/未发出的消息回滚预占的发送额度，避免假 429。
      const sentCount = Array.isArray(error?.sent) ? error.sent.length : 0;
      const failedCount = Math.max(0, 1 - sentCount);
      for (let i = 0; i < failedCount; i++) {
        const idx = st.sendTimes.indexOf(now);
        if (idx >= 0) st.sendTimes.splice(idx, 1);
      }
      if (st.sendTimes.length > 500) st.sendTimes = st.sendTimes.slice(-500);
      saveSocialV2State();
      sendJson({ ok: false, error: error?.message ?? String(error) }, 500);
    }
  }

  return { send };
}
