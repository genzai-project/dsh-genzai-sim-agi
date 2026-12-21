import { parseSessionKey, sessionKind } from '../../qq-key.js';
import { createChatRuntime } from '../../conversation/runtime.js';
/**
 * @file src/bridge/routes/social-v2-wait.js
 * @role 二代长轮询：等新消息 / 回复前短静默。P74-S5 R13 起接入统一聊天引擎：
 *       - 静默锚点 = 最后一条对方新入站（没有则从本轮开始/开始等待起算），默认连续 5 分钟没有新消息 → 静默结束（terminal，不催、不补话）；
 *       - 角色可选更短 timeoutMs；可用 followUpAfterMs 让代码到点提醒她决定要不要补一句（最多 2 次，新消息清零）；
 *       - 旧 consecutive-wait-limit / shouldSleep / nextStep 催收尾已移除（waitStreaks 只做兼容记账，不再拦）；
 *       - 潜水的沉睡前观察字段仍保留给 qq_set_wake_config / qq_mark_read 旧闸门用（不参与正常等待收尾）。
 * @exports createSocialV2WaitRoutes
 * @note socialV2 与内层 state 初始化晚于路由表构造，必须 getter 注入。
 */
const DEFAULT_SILENCE_MS = 5 * 60 * 1000;

export function createSocialV2WaitRoutes(deps) {
  const {
    getCfg, getCurrentMode, readBody,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    getSocialV2, getState, getSocialV2State, canonicalV2Key,
    readThroughSeqV2, suggestQuietMsV2, cancelReplyCheckV2, saveSocialV2State,
    preSleepWaitBlockedV2, v2TurnStartAt, sleep, selectWaitBatch, isDirectedAtAi,
    acknowledgeMessagesV2, noteModelMessagesV2, unreadNoticeV2, stickerMatchFor,
    looksLikeUnfinished,
    waitStreaks, activeWaits, WAIT_STREAK_RESET_MS, WAIT_STREAK_LIMIT,
    ACTIVE_WAIT_LEASE_MS,
  } = deps;
  for (const [name, value] of Object.entries({
    getCfg, getCurrentMode, readBody, agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    getSocialV2, getState, getSocialV2State, canonicalV2Key, readThroughSeqV2,
    suggestQuietMsV2, cancelReplyCheckV2, saveSocialV2State, preSleepWaitBlockedV2,
    v2TurnStartAt, sleep, selectWaitBatch, isDirectedAtAi, acknowledgeMessagesV2,
    noteModelMessagesV2, unreadNoticeV2, stickerMatchFor, looksLikeUnfinished,
    waitStreaks, activeWaits,
  })) {
    if (!value) throw new Error(`createSocialV2WaitRoutes: 缺少依赖 ${name}`);
  }
  // 运行时共享（console-boot 注入）；独立测试/旧装配没注入时用内存态兜底（不落盘、不唤醒）。
  const fallbackRuntime = deps.chatRuntime ? null : createChatRuntime({ storeDir: '', silenceMs: () => DEFAULT_SILENCE_MS });
  const runtime = deps.chatRuntime || fallbackRuntime;
  void WAIT_STREAK_RESET_MS; void WAIT_STREAK_LIMIT;

  async function wait(req, res, url, sendJson) {
    const cfg = getCfg();
    const socialV2 = getSocialV2();
    const body = await readBody(req);
    const key = String(body.key ?? '').trim();
    if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return; }
    if (body.purpose !== undefined && !['messages', 'reply'].includes(body.purpose)) {
      sendJson({ ok: false, error: 'purpose 必须是 messages（等后续消息）或 reply（回复前短静默）' }, 400);
      return;
    }
    const replyWait = body.purpose === 'reply';
    if (replyWait && body.followUpAfterMs !== undefined && body.followUpAfterMs !== null) {
      sendJson({ ok: false, code: 'FOLLOW_UP_INVALID', error: 'followUpAfterMs 只用于 purpose=messages（等消息时到点提醒自己要不要补一句）' }, 400);
      return;
    }
    if (req.headers['x-agent-token'] && !agentTokenOk(key, req.headers['x-agent-token'])) { sendJson({ ok: false, error: 'agent token 无效' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2SessionAllowed(key)) { sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403); return; }
    if (req.headers['x-agent-token'] && !v2ToolEnabled('waitMessages')) { sendJson({ ok: false, error: '工具未启用：qq_wait_for_messages' }, 403); return; }
    if (socialV2.paused) {
      const st = getSocialV2State(key);
      sendJson({ ok: true, key, paused: true, arrived: false, timeout: false, waitedMs: 0, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length });
      return;
    }
    const waitCfg = cfg.socialV2?.wait ?? {};
    const minNew = Math.max(1, Math.round(Number(body.minNewMessages) || 1));
    // P74-S5：默认等待 = 连续静默 5 分钟；上限也夹在剩余静默预算里（角色可以选更短，不能更长）。
    const defaultMs = Math.max(100, Math.min(DEFAULT_SILENCE_MS, Number(waitCfg.defaultMs) || DEFAULT_SILENCE_MS));
    const minMs = Math.max(100, Number(waitCfg.minMs) || 1000);
    const maxMs = Math.max(minMs, Math.min(DEFAULT_SILENCE_MS, Number(waitCfg.maxMs) || DEFAULT_SILENCE_MS));
    const timeoutMs = Math.min(maxMs, Math.max(minMs, Math.round(Number(body.timeoutMs) || defaultMs)));
    const st = getSocialV2State(key);
    // 同一会话只允许一个长轮询等待，避免并发挂起耗尽 HTTP handler。
    // 租约按**归一后的** key 记账：`group:0123` 与 `group:123` 是同一个会话。
    const leaseKey = canonicalV2Key(key) ?? key;
    const streakTurnSid = String(getState().sessions?.[key] ?? '');
    const streakTurnStartedAt = streakTurnSid ? (Number(v2TurnStartAt.get(streakTurnSid)) || 0) : 0;
    const streakKey = `${leaseKey}|${streakTurnSid || 'outside'}|${streakTurnStartedAt || 0}`;
    // ── 统一聊天引擎：同步最后入站锚点 + 推进等待/补发（不注册 runtime 等待者，本路由自己轮询 unread） ──
    const start = Date.now();
    const lastIn = Number(st.lastIncomingAt);
    if (Number.isFinite(lastIn) && lastIn > 0) {
      const cur = runtime.status(key);
      if (!cur || Number(cur.lastInboundAt) !== Math.floor(lastIn)) {
        runtime.observeInbound(key, { at: Math.min(lastIn, start), deliver: false, channel: 'qq' });
      }
    }
    const followUpRaw = body.followUpAfterMs;
    const engineWait = runtime.beginWaitState(key, {
      at: start, timeoutMs, channel: 'qq',
      ...(followUpRaw !== undefined && followUpRaw !== null ? { followUpAfterMs: followUpRaw } : {}),
    });
    if (!engineWait.ok) {
      sendJson({
        ok: false, key, code: engineWait.code || 'FOLLOW_UP_INVALID', error: engineWait.error || '补发提醒无法安排',
        ...(engineWait.remainingSilenceMs !== undefined ? { remainingSilenceMs: engineWait.remainingSilenceMs } : {}),
        ...(engineWait.max ? { max: engineWait.max, followUpsSinceInbound: engineWait.followUpsSinceInbound } : {}),
      }, 400);
      return;
    }
    if (engineWait.terminal) {
      if (!replyWait) runtime.tick();
      sendJson({
        ok: true, key, purpose: replyWait ? 'reply' : 'messages',
        arrived: false, quiet: false, timeout: true, terminal: true, stopped: true,
        reason: engineWait.code === 'CONVERSATION_CLOSED' ? 'closed' : 'silence-expired',
        code: engineWait.code || 'SILENCE_EXPIRED', waitedMs: 0, newMessages: [],
        readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length,
        message: engineWait.code === 'CONVERSATION_CLOSED'
          ? '本轮对话已结束；等对方发新消息会照常叫醒你，不需要再调用等待工具。'
          : '连续 5 分钟没有新消息：本轮已静默结束。不要发消息、不要为了告别再叫醒自己，直接结束本回合；对方之后发新消息会照常叫醒你。',
      });
      return;
    }
    if (activeWaits.has(leaseKey) && Date.now() - activeWaits.get(leaseKey) < ACTIVE_WAIT_LEASE_MS) {
      sendJson({ ok: false, error: '该会话已有一个等待中的 qq_wait_for_messages，请等待它结束' }, 429);
      return;
    }
    const leaseStamp = Date.now();
    activeWaits.set(leaseKey, leaseStamp);
    // 只由「自己那一份租约」负责删除：超时接管后，旧等待结束时不能把新租约删掉。
    const finishWait = () => {
      if (activeWaits.get(leaseKey) === leaseStamp) activeWaits.delete(leaseKey);
      try { runtime.releaseWait?.(key); } catch {}
    };
    runtime.holdWait?.(key);
    req.on('close', finishWait);
    res.on('close', finishWait);
    // 本次等待的实际预算 = 角色请求的等待与剩余静默预算的较小值（引擎已算好）。
    const waitBudget = Math.max(0, Number(engineWait.waitMs) || 0);
    const minQuietAfterNewMs = Number.isFinite(Number(waitCfg.minQuietAfterNewMs)) ? Math.max(0, Number(waitCfg.minQuietAfterNewMs)) : 10000;
    const suggestedQuietMs = Math.max(suggestQuietMsV2(st), minQuietAfterNewMs);
    const rawQuietMs = body.quietMs != null ? Number(body.quietMs) : suggestedQuietMs;
    // 收到新消息后至少再等 minQuietAfterNewMs（默认 10 秒），防止抢话；
    // 即使 AI 传了 quietMs=0，也会被抬升到最小静默窗口（测试配置 minQuietAfterNewMs 可设小）。
    const maxQuietMs = Math.max(minQuietAfterNewMs, Math.min(120000, Number(waitCfg.maxMs) || DEFAULT_SILENCE_MS));
    const quietMs = Math.min(maxQuietMs, Math.max(minQuietAfterNewMs, Math.round(rawQuietMs) || 0));
    const maxBatchMessages = Math.max(1, Math.min(50, Number(waitCfg.maxBatchMessages) || 20));
    const maxBatchChars = Math.max(500, Math.min(20000, Number(waitCfg.maxBatchChars) || 4000));
    if (st.pendingWakeTimer) {
      clearTimeout(st.pendingWakeTimer);
      st.pendingWakeTimer = null;
    }
    cancelReplyCheckV2(key); // AI 正在主动等待，取消回复检查定时器避免重复唤醒
    // 基线必须是「模型已经看过的水位」，不是「请求这一刻的 lastUnreadSeq」。
    const turnSid = getState().sessions[key];
    const turnActive = Boolean(turnSid) && Number(v2TurnStartAt.get(turnSid)) > 0;
    const canReadHistory = v2ToolEnabled('getUnread') || v2ToolEnabled('getRecent');
    const agentWait = Boolean(req.headers['x-agent-token']);
    const readThroughAtStart = readThroughSeqV2(st);
    const historyAtStart = [
      ...(v2ToolEnabled('getUnread') ? st.unread : []),
      ...(v2ToolEnabled('getRecent') && Array.isArray(st.recentMessages) ? st.recentMessages : []),
    ];
    const backlogAtStart = [...new Map(historyAtStart
      .filter((m) => m && !m.isSelf && (m.seq || 0) > readThroughAtStart)
      .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
    const baseline = (replyWait || turnActive || (agentWait && backlogAtStart.length))
      && canReadHistory
      ? readThroughAtStart
      : (st.lastUnreadSeq || 0);
    let observedSeq = st.lastUnreadSeq || 0;
    let arrived = false;
    let lastNewAt = 0;
    let aborted = false;
    let backlogImmediate = false;
    req.on('close', () => { aborted = true; });
    // 工具契约：已有本轮没看过的消息应立即返回，不应再从“现在”重新等静默。
    if (!replyWait && agentWait && backlogAtStart.length >= minNew) {
      const latest = backlogAtStart[backlogAtStart.length - 1];
      const latestAt = Number(latest?.time) || Number(st.lastIncomingAt) || Date.now();
      arrived = true;
      lastNewAt = Math.min(latestAt, Date.now());
      backlogImmediate = true;
    }
    if (!backlogImmediate && replyWait) {
      const incomingAt = () => {
        const value = Number(st.lastIncomingAt);
        return Number.isFinite(value) && value > 0 ? Math.min(value, Date.now()) : start;
      };
      lastNewAt = incomingAt();
      // Batch delay and model reading time already count towards quiet.
      // New arrivals restart quiet, but the budget = min(requested, remaining silence).
      while (!aborted && Date.now() - start < waitBudget) {
        if ((st.lastUnreadSeq || 0) !== observedSeq) {
          observedSeq = st.lastUnreadSeq || 0;
          lastNewAt = incomingAt();
          runtime.observeInbound(key, { at: Date.now(), deliver: false, channel: 'qq' });
        }
        const remaining = quietMs - (Date.now() - lastNewAt);
        if (remaining <= 0) break;
        await sleep(Math.max(1, Math.min(100, remaining, waitBudget - (Date.now() - start))));
      }
      // A message may arrive during the final sleep, exactly at timeout.
      lastNewAt = incomingAt();
      arrived = (st.lastUnreadSeq || 0) > baseline;
    } else if (!backlogImmediate) while (Date.now() - start < waitBudget && !aborted) {
      // P74-S5：统一引擎队列里的定向事件 / 补发到期提醒到达 → 结束这次等待，把事件交给模型。
      if (typeof runtime.peekEvents === 'function' && runtime.peekEvents(key).some((e) => e.kind !== 'inbound')) break;
      const nowSeq = st.lastUnreadSeq || 0;
      if (nowSeq > observedSeq) {
        observedSeq = nowSeq;
        // 任意新入站：重置静默锚点、清零补发计数、撤销待到期补发提醒。
        runtime.observeInbound(key, { at: Date.now(), deliver: false, channel: 'qq' });
      }
      if (nowSeq - baseline >= minNew) {
        arrived = true;
        lastNewAt = Date.now();
        // 已等到新消息：继续等到“最后一条新消息之后 quietMs 内不再有新消息”再返回（防抢话）。
        while (Date.now() - lastNewAt < quietMs && Date.now() - start < waitBudget + maxQuietMs + 5000 && !aborted) {
          if ((st.lastUnreadSeq || 0) > nowSeq) {
            nowSeq = st.lastUnreadSeq || 0;
            lastNewAt = Date.now();
            runtime.observeInbound(key, { at: Date.now(), deliver: false, channel: 'qq' });
          }
          await sleep(200);
        }
        break;
      }
      await sleep(Math.min(300, Math.max(1, waitBudget - (Date.now() - start))));
    }
    const waitedMs = Date.now() - start;
    if (socialV2.conversations.get(canonicalV2Key(key)) !== st ||
        (req.headers['x-agent-token'] && (getCurrentMode() !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false
          || !agentTokenOk(key, req.headers['x-agent-token']) || !v2SessionAllowed(key) || !v2ToolEnabled('waitMessages')))) {
      finishWait();
      sendJson({ ok: false, error: '等待期间会话已重置或权限已变化，请重新读取会话' }, 403);
      return;
    }
    const quiet = (replyWait || (arrived && quietMs > 0)) && (Date.now() - lastNewAt >= quietMs);
    // P74-S5：等满剩余静默预算且没有可交付的新消息 → 静默结束（terminal，零额外唤醒；不催收尾/不补话）。
    const silenceLeftNow = runtime.remainingSilenceMs(key, Date.now());
    if (!replyWait && !arrived && silenceLeftNow <= 0) {
      runtime.tick();
      finishWait();
      sendJson({
        ok: true, key, purpose: 'messages', arrived: false, quiet: false, timeout: true,
        terminal: true, stopped: true, reason: 'silence-expired', code: 'SILENCE_EXPIRED',
        waitedMs, newMessages: [], readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length,
        message: '连续 5 分钟没有新消息：本轮已静默结束。不要发消息、不要补“拜拜”，也不要调用 qq_set_wake_config 或 close，直接结束本回合；对方之后发新消息会照常叫醒你。',
      });
      return;
    }
    // P74-S5：统一引擎队列里的非入站事件（补发到期提醒 / 主循环或子系统定向事件）。
    const engineEvents = !replyWait && typeof runtime.peekEvents === 'function'
      ? runtime.peekEvents(key).filter((e) => e && e.kind !== 'inbound')
      : [];
    const followUpDue = engineEvents.some((e) => e.kind === 'follow_up_due');
    if (!replyWait && followUpDue && !arrived) {
      const fuEvent = engineEvents.find((e) => e.kind === 'follow_up_due');
      const engineStatus = runtime.status(key);
      runtime.drainQueue(key);
      const left = runtime.remainingSilenceMs(key, Date.now());
      if (left > 0) runtime.armLease(key, { at: Date.now(), leaseMs: left });
      finishWait();
      sendJson({
        ok: true, key, purpose: 'messages', arrived: false, quiet: false, timeout: false, terminal: false, timedOut: false,
        followUpDue: true,
        followUp: { dueAt: fuEvent.at, count: engineStatus?.followUpsSinceInbound ?? null, max: 2 },
        message: '补发提醒：对方还没有新消息。要不要补一句由你决定——想发就用正常的发送工具（内容由你定），不想发也可以继续等或结束本轮；代码不会自动生成或发送。',
        engineEvents, newMessages: [], waitedMs: Date.now() - start,
        readThroughSeq: readThroughSeqV2(st), unreadCount: st.unread.length, remainingSilenceMs: left,
      });
      return;
    }
    // ── 以下为旧「沉睡前观察」记账（只服务潜水 qq_set_wake_config/qq_mark_read 旧闸门；不催 active 收尾） ──
    const preSleepWaitMs = Math.max(0, Number(cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
    const preSleepRemainingMs = preSleepWaitBlockedV2(st)
      ? Math.max(0, preSleepWaitMs - ((st.lastIncomingAt || 0) ? Date.now() - st.lastIncomingAt : 0))
      : 0;
    const preSleepAttempt = !replyWait && timeoutMs >= preSleepWaitMs;
    const preSleepSatisfiedNow = !replyWait && (!arrived
      ? waitedMs >= preSleepWaitMs
      : (quiet && (Date.now() - lastNewAt) >= preSleepWaitMs));
    if (preSleepSatisfiedNow) {
      st.preSleepWaitSatisfiedAt = Date.now();
      st.preSleepWaitObservedAt = 0;
      st.preSleepWaitAccumMs = 0;
    } else if (!replyWait && !arrived) {
      st.preSleepWaitAccumMs = 0;
    } else if (!replyWait) {
      if (preSleepAttempt) st.preSleepWaitObservedAt = Date.now();
      st.preSleepWaitAccumMs = 0;
    }
    if (!replyWait) saveSocialV2State();
    // Each buffer is governed by its own tool switch.
    const history = [
      ...(v2ToolEnabled('getUnread') ? st.unread : []),
      ...(v2ToolEnabled('getRecent') && Array.isArray(st.recentMessages) ? st.recentMessages : []),
    ];
    const pending = [...new Map(history
      .filter((m) => m && !m.isSelf && (m.seq || 0) > baseline)
      .map((m) => [m.seq, m])).values()].sort((a, b) => a.seq - b.seq);
    const batch = selectWaitBatch(pending, {
      maxMessages: maxBatchMessages,
      maxChars: maxBatchChars,
      isImportant: (m) => Boolean(m && (
        m.isOwner === true
        || m.quoteTargetIsSelf === true
        || (m.kind === 'poke' && m.poke?.targetIsSelf === true)
        || isDirectedAtAi(String(m.plain || m.text || ''))
      )),
    });
    if (!replyWait && batch.folded.length && sessionKind(key) === 'group') {
      const cutoff = Math.max(...batch.folded.map((m) => Number(m.seq) || 0).filter(Boolean));
      if (cutoff > 0) {
        try { acknowledgeMessagesV2(st, cutoff); } catch {}
      }
    }
    const newMessages = replyWait ? batch.selected : (arrived ? batch.selected : []);
    const readThroughSeq = req.headers['x-agent-token'] ? noteModelMessagesV2(st, newMessages) : readThroughSeqV2(st);
    const unreadNotice = unreadNoticeV2(st);
    const foldedPreview = batch.folded.length
      ? batch.folded.slice(-2).map((m) => `${m.sender || '未知'}：${String(m.plain || m.text || '').slice(0, 40)}`).join(' / ')
      : '';
    const lastNew = newMessages.length ? newMessages[newMessages.length - 1]
      : replyWait ? [...st.recentMessages].reverse().find((m) => m && !m.isSelf) : null;
    const lastMessageUnfinished = lastNew ? looksLikeUnfinished(String(lastNew.tail || lastNew.plain || lastNew.text || '')) : false;
    const stickerMatch = newMessages.length ? stickerMatchFor(newMessages) : null;
    // waitStreaks 只做兼容记账（不再拦截/不再催收尾）。
    if (arrived) {
      waitStreaks.delete(streakKey);
    } else if (!replyWait && waitedMs >= 1000) {
      const prev = waitStreaks.get(streakKey);
      const count = Math.min(WAIT_STREAK_LIMIT, (Number(prev?.count) || 0) + 1);
      waitStreaks.set(streakKey, { count, lastAt: Date.now() });
      if (waitStreaks.size > 500) {
        const cutoff = Date.now() - 6 * 60 * 60 * 1000;
        for (const [k, v] of waitStreaks) if (!v || Number(v.lastAt) < cutoff) waitStreaks.delete(k);
      }
    }
    // 非 terminal 返回后：记 active lease 到静默到期（新消息/定向事件在静默窗内可唤回同一会话；5 分钟到点不再唤醒）。
    const leaseLeft = runtime.remainingSilenceMs(key, Date.now());
    if (leaseLeft > 0) runtime.armLease(key, { at: Date.now(), leaseMs: leaseLeft });
    if (engineEvents.length && typeof runtime.drainQueue === 'function') runtime.drainQueue(key);
    finishWait();
    const timedOut = !replyWait && !arrived && engineEvents.length === 0;
    sendJson({
      ok: true,
      key,
      purpose: replyWait ? 'reply' : 'messages',
      arrived,
      quiet,
      quietMs,
      suggestedQuietMs,
      speakerLikelyDone: quiet,
      lastMessageUnfinished,
      timeout: replyWait ? !quiet : (!arrived && engineEvents.length === 0),
      terminal: false,
      timedOut,
      waitedMs,
      ...(engineEvents.length ? { engineEvents, directed: engineEvents.some((e) => e.kind !== 'follow_up_due') } : {}),
      ...(timedOut ? {
        remainingSilenceMs: leaseLeft,
        hint: `你选择的这段等待里没有新消息（还没到连续 5 分钟静默结束，剩余约 ${Math.ceil(leaseLeft / 1000)} 秒）。可以继续等、决定补一句，或结束本轮；不需要设置下一次唤醒。`,
      } : engineEvents.length && !arrived ? {
        remainingSilenceMs: leaseLeft,
        hint: '主循环/子系统发给本会话的事件已到达（见 engineEvents）；处理完可以继续等、补一句或结束本轮。',
      } : { remainingSilenceMs: leaseLeft }),
      ...(engineWait.follow ? { followUp: { scheduled: true, dueAt: engineWait.follow.dueAt } } : {}),
      // 旧字段保留给潜水闸门测试/旧控制台读取；不再带 shouldSleep / nextStep 催收尾。
      preSleepWaitSatisfied: preSleepSatisfiedNow,
      preSleepWaitObserved: !replyWait && !!st.preSleepWaitObservedAt,
      ...(!replyWait ? { preSleepWaitMs, preSleepWaitRemainingMs: preSleepRemainingMs } : {}),
      ...(stickerMatch ? { stickerMatch } : {}),
      ...(unreadNotice || {}),
      batchTruncated: batch.folded.length > 0,
      foldedCount: batch.folded.length,
      ...(foldedPreview ? { foldedPreview } : {}),
      newMessages,
      readThroughSeq,
      unreadCount: st.unread.length
    });
    return;
  }

  return { wait };
}
