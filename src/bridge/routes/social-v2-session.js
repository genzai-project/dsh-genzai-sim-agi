import { parseSessionKey, sessionKind } from '../../qq-key.js';
/**
 * @file src/bridge/routes/social-v2-session.js
 * @role 二代仿真会话状态：重置全部会话 / 设置下一次唤醒配置
 * @exports createSocialV2SessionRoutes
 * @note sessionEpoch / modelApplied* / seenForwardIds 初始化晚于路由表构造，必须 getter/bump 注入。
 */
export function createSocialV2SessionRoutes(deps) {
  const {
    getCfg, readBody, log,
    bumpSessionEpoch,
    sessionPromises, clearAllSocialV2Timers, drainAllPromptQueues,
    getSocialV2, getState, stopRetiredSessionWork,
    sessionModels, getModelAppliedSessions, getModelAppliedKeys,
    reverse, collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames,
    pendingSendToolCalls, sendToolSucceededSessions,
    api, saveState, pendingWakeKeys, clearAllPendingWakeLeases,
    wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount,
    forgetAgentToken, getSeenForwardIds, atomicWriteJson, SOCIAL_V2_FILE,

    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State,
    requestedReadThroughSeqV2, pickWakeTriggersV2, normalizeSpeakerIdsV2,
    isSleepingConfigV2, preSleepWaitBlockedV2, acknowledgeMessagesV2,
    saveSocialV2State, cancelReplyCheckV2, setupSleepTimerV2,
    computeWakeSafetyV2, readThroughSeqV2,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, readBody, bumpSessionEpoch, sessionPromises, clearAllSocialV2Timers,
    drainAllPromptQueues, getSocialV2, getState, stopRetiredSessionWork,
    sessionModels, getModelAppliedSessions, getModelAppliedKeys, reverse, collectors,
    v2TurnStartAt, turnLeaseNoted, toolCallNames, pendingSendToolCalls,
    sendToolSucceededSessions, api, saveState, pendingWakeKeys,
    clearAllPendingWakeLeases, wakeConfigUpdatedKeys, markReadCalledKeys,
    wakeConfigMissCount, forgetAgentToken, getSeenForwardIds, atomicWriteJson,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State,
    requestedReadThroughSeqV2, pickWakeTriggersV2, normalizeSpeakerIdsV2,
    isSleepingConfigV2, preSleepWaitBlockedV2, acknowledgeMessagesV2,
    saveSocialV2State, cancelReplyCheckV2, setupSleepTimerV2,
    computeWakeSafetyV2, readThroughSeqV2,
  })) {
    if (!value) throw new Error(`createSocialV2SessionRoutes: 缺少依赖 ${name}`);
  }

  async function reset(req, res, url, sendJson) {
    const socialV2 = getSocialV2();
    const state = getState();
    const modelAppliedSessions = getModelAppliedSessions();
    const modelAppliedKeys = getModelAppliedKeys();
    const seenForwardIds = getSeenForwardIds();
    bumpSessionEpoch();
    sessionPromises.clear();
    clearAllSocialV2Timers();
    drainAllPromptQueues('二代状态已重置');
    for (const key of [...socialV2.conversations.keys()]) {
      const sid = state.sessions[key];
      if (sid) {
        delete state.sessions[key];
        // 与 retireSession / session-reset / workspace-reset 一致：先让 DSH 停下这个会话的活。
        // 少了这一步，DSH 会继续跑完在途/排队的 turn（token 照烧、副作用照做），
        // 而桥接这边已经把所有映射删掉 —— 输出被静默丢弃，agentToken 也已轮换（它的 MCP 发送全部 403）。
        stopRetiredSessionWork(sid, key);
        sessionModels.delete(sid);
        modelAppliedSessions.delete(sid);
        modelAppliedKeys.delete(sid);
        reverse.delete(sid);
        collectors.delete(sid);
        v2TurnStartAt.delete(sid);
        turnLeaseNoted.delete(sid);
        toolCallNames.delete(sid);
        pendingSendToolCalls.delete(sid);
        sendToolSucceededSessions.delete(sid);
        // 订阅也要退掉，否则它会在每次重连时被重新 follow 并重发整份快照。
        api.events.forget?.(sid);
      }
      delete state.sessionPolicies[key];
      forgetAgentToken(key);
      socialV2.conversations.delete(key);
      seenForwardIds.delete(key);
    }
    saveState();
    pendingWakeKeys.clear();
    clearAllPendingWakeLeases();
    wakeConfigUpdatedKeys.clear();
    markReadCalledKeys.clear();
    wakeConfigMissCount.clear();
    socialV2.paused = false;
    try { atomicWriteJson(SOCIAL_V2_FILE, { conversations: {} }); } catch (error) { log('重置二代状态：写空状态文件失败:', error?.message ?? error); }
    log('控制台：二代 AI 状态已重置（会话、定时器、唤醒配置已清空，工具日志保留）');
    sendJson({ ok: true });
  }

  async function wakeConfig(req, res, url, sendJson) {
    const cfg = getCfg();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('setWakeConfig')) { sendJson({ ok: false, error: '工具未启用：qq_set_wake_config' }, 403); return; }
    const st = getSocialV2State(key);
    const throughSeq = requestedReadThroughSeqV2(st, body, !!req.headers['x-agent-token']);
    // Preserve the deployed behavior: with markRead disabled, update wake configuration only.
    const acknowledgeOnClose = throughSeq !== null && v2ToolEnabled('markRead');
    const input = body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config : {};
    const current = st.wakeConfig;
    const inputTriggers = input.triggers && typeof input.triggers === 'object' && !Array.isArray(input.triggers) ? input.triggers : {};
    const normalizeTriggerBool = (name, fallback) => {
      if (name in inputTriggers) return inputTriggers[name] === true;
      return fallback;
    };
    const rawKeywords = inputTriggers.keywords;
    const nextKeywords = rawKeywords !== undefined
      ? (Array.isArray(rawKeywords)
          ? rawKeywords.map((k) => String(k ?? '').trim()).filter(Boolean).slice(0, 50).map((k) => k.slice(0, 100))
          : [])
      : (Array.isArray(current.triggers.keywords) ? current.triggers.keywords.slice(0, 50).map((k) => String(k).slice(0, 100)) : []);
    const next = {
      ...current,
      mode: input.mode === 'active' ? 'active' : input.mode === 'diving' ? 'diving' : current.mode,
      infinite: typeof input.infinite === 'boolean' ? input.infinite : current.infinite,
      sleepUntil: current.sleepUntil,
      triggers: {
        // 只带已知字段（见 WAKE_TRIGGER_KEYS 的说明）；未知键一律丢弃。
        ...pickWakeTriggersV2(inputTriggers, current.triggers),
        atMention: normalizeTriggerBool('atMention', current.triggers.atMention === true),
        nameMention: normalizeTriggerBool('nameMention', current.triggers.nameMention === true),
        question: normalizeTriggerBool('question', current.triggers.question === true),
        anyMessage: normalizeTriggerBool('anyMessage', current.triggers.anyMessage === true),
        poke: normalizeTriggerBool('poke', current.triggers.poke === true),
        keywords: nextKeywords
      },
      batchWindowMs: Number.isFinite(Number(input.batchWindowMs)) && Number(input.batchWindowMs) >= 1000
        ? Math.min(3600000, Math.round(Number(input.batchWindowMs)))
        : current.batchWindowMs
    };
    // 从 active 切回 diving 时，若 AI 没显式保留 anyMessage，则清除，避免“潜水=每条都唤醒”的语义矛盾。
    if (next.mode === 'diving' && !('anyMessage' in inputTriggers)) {
      next.triggers.anyMessage = false;
    }
    if (next.mode === 'active') {
      next.infinite = true;
      next.sleepUntil = null;
      next.triggers.anyMessage = true;
    }
    if (typeof input.infinite === 'boolean' && next.mode !== 'active') next.infinite = input.infinite;
    if (next.infinite) {
      next.sleepUntil = null;
    } else if (input.sleepUntil) {
      const d = new Date(String(input.sleepUntil));
      if (!Number.isNaN(d.getTime())) next.sleepUntil = d.toISOString();
    } else if (Number.isFinite(Number(input.sleepMs))) {
      let ms = Math.max(0, Math.round(Number(input.sleepMs)));
      const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
      const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
      if (ms < minMs) ms = minMs;
      if (maxMs > 0 && ms > maxMs) ms = maxMs;
      next.sleepUntil = new Date(Date.now() + ms).toISOString();
    } else if (!next.sleepUntil && !next.infinite) {
      // 既没有无限也没有时间：使用推荐默认有限时长
      const recMin = Number(cfg.socialV2?.wake?.recommendedSleepMinMs) || 300000;
      const recMax = Number(cfg.socialV2?.wake?.recommendedSleepMaxMs) || 7200000;
      const ms = recMin + Math.random() * Math.max(0, recMax - recMin);
      next.sleepUntil = new Date(Date.now() + Math.round(ms)).toISOString();
    }
    // 对有限 sleepUntil 也做 min/max clamp，防止绕过 sleepMaxMs
    if (!next.infinite && next.sleepUntil) {
      const maxMs = Number(cfg.socialV2?.wake?.sleepMaxMs) || 0;
      const minMs = Math.max(0, Number(cfg.socialV2?.wake?.sleepMinMs) || 0);
      let until = Date.parse(next.sleepUntil);
      if (Number.isFinite(until)) {
        if (minMs > 0 && until < Date.now() + minMs) until = Date.now() + minMs;
        if (maxMs > 0 && until > Date.now() + maxMs) until = Date.now() + maxMs;
        next.sleepUntil = new Date(until).toISOString();
      }
    }
    // 归一化概率
    if (next.triggers.probability !== undefined) {
      next.triggers.probability = Math.min(1, Math.max(0, Number(next.triggers.probability) || 0));
    }
    // 归一化拍一拍触发（只接受布尔，防脏字符串被当成 true）
    if (input.triggers && typeof input.triggers === 'object' && 'poke' in input.triggers) {
      next.triggers.poke = input.triggers.poke === true;
    }
    // 归一化“指定成员”触发：只保留正整数 QQ 号，去重，限制数量；
    // null/undefined/非法值统一清空，避免“null”被当成有效唤醒条件绕过防永眠。
    next.triggers.speakerIds = normalizeSpeakerIdsV2(next.triggers.speakerIds);
    // 私聊不适用“指定成员发言醒来”：清除以免误导/脏数据（私聊仍按原有逻辑每次消息都唤醒）。
    if (sessionKind(key) === 'private') {
      next.triggers.speakerIds = [];
    }
    // 防止 AI 永眠：无限期潜水必须至少有一个可触发条件
    if (next.infinite) {
      const tr = next.triggers ?? {};
      const hasTrigger = tr.atMention || tr.nameMention || tr.poke || (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || tr.anyMessage || (Number(tr.probability) > 0) || (Array.isArray(tr.speakerIds) && tr.speakerIds.length > 0);
      if (!hasTrigger) {
        sendJson({ ok: false, error: '无限期潜水必须至少保留一个唤醒条件（@/名字/拍一拍/关键词/提问/anyMessage/概率>0），否则 AI 可能永眠' }, 400);
        return;
      }
    }
    // 沉睡前强制观察窗口：除非对方明确结束、或已经安静/等待足够时间，否则不允许 AI 聊两句就设置潜水。
    if (isSleepingConfigV2(next) && preSleepWaitBlockedV2(st)) {
      const preSleepMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
      const remaining = Math.max(0, preSleepMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0));
      const remainMin = Math.ceil(remaining / 60000);
      sendJson({
        ok: false,
        error: `还不能立刻设置潜水/下一次唤醒：还需等待约 ${remainMin} 分钟无新消息，或调用 qq_wait_for_messages(timeoutMs=${preSleepMs}) 完成一次沉睡前观察。如果等待期间有人发新消息，请先查看返回的 newMessages；判断不需要你参与就可以直接设置并沉睡，若你参与了则需下次再等观察窗口。`,
        preSleepWaitMs: preSleepMs,
        preSleepWaitRemainingMs: remaining
      }, 400);
      return;
    }
    const markedCount = acknowledgeOnClose ? acknowledgeMessagesV2(st, throughSeq) : 0;
    st.wakeConfig = next;
    st.wakeConfig.lastWakeAt = st.wakeConfig.lastWakeAt || 0;
    st.wakeConfig.wakeCount = st.wakeConfig.wakeCount || 0;
    st.wakeConfig.noActionCount = 0;
    st.wakeConfig.confirmedAt = Date.now();
    st.wakeConfig.confirmedBy = 'set_wake_config';
    st.lastActionAt = Date.now();
    // 已成功设置下一次唤醒：本轮沉睡前观察标记作废，下次想再睡需重新走 5 分钟观察。
    st.preSleepWaitSatisfiedAt = 0;
    st.preSleepWaitObservedAt = 0;
    st.preSleepWaitAccumMs = 0;
    saveSocialV2State();
    wakeConfigUpdatedKeys.add(key);
    wakeConfigMissCount.delete(key);
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    cancelReplyCheckV2(key); // AI 已主动设置新的唤醒配置，取消回复检查
    setupSleepTimerV2(key);
    log(`[reserved2] 更新唤醒配置 ${key}: mode=${next.mode} infinite=${next.infinite} sleepUntil=${next.sleepUntil ?? 'null'}`);
    sendJson({ ok: true, key, markedCount, unreadCount: st.unread.length, readThroughSeq: readThroughSeqV2(st), wakeConfig: next, wakeSafety: computeWakeSafetyV2(next) });
  }

  return { reset, wakeConfig };
}
