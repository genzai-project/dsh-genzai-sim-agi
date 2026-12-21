/**
 * @file src/bridge/history.js
 * @role 上线补历史：拉取 OneBot 历史、过滤错过消息、写回 socialV2 并唤醒
 * @exports createHistoryService
 */
import { parseSessionKey } from '../qq-key.js';

/** P75-R6 / D5-BE-L8：接口被判定「未实现」后的重试窗口。窗口内零请求，到期最多探测一次。 */
export const HISTORY_UNSUPPORTED_RETRY_MS = 30 * 60 * 1000;

export function createHistoryService(deps) {
  const { getCfg, getCurrentMode, getSocialV2, getSocialV2State, saveSocialV2State, isSessionAllowedInCurrentMode, segmentsToText, extractMediaFromSegments, extractForwardIds, truncateText, truncateTextTail, isFishName, ownerMessageLabel, selectMissedHistory, summarizeHistoryCatchup, historyWatermark, normalizeHistoryConfig, HISTORY_CATCHUP_THROTTLE_MS, historyFetchErrorAt, scheduleWakeV2, getSelfUserId, fetch, AbortSignal, log } = deps;
  // P59-R10：按会话 key 里的 uin 找通道；找不到就回当前主通道（单号零回归）。
  const resolveChannel = typeof deps.resolveChannelByUin === 'function' ? deps.resolveChannelByUin : () => null;
  // 失败日志节流表由 bridge 持有（跨模块共享同一份进程级状态）。漏注入时这里 fail-fast：
  // 否则错误会抛进 catch 自己的 catch 分支，把「补历史整段失效」变成又一层静默。
  // 用鸭子类型而不是 `instanceof Map`：VM 夹具里的 Map 来自另一个 realm，跨 realm 会误判。
  if (!historyFetchErrorAt || typeof historyFetchErrorAt.get !== 'function' || typeof historyFetchErrorAt.set !== 'function') {
    throw new Error('createHistoryService: 缺少依赖 historyFetchErrorAt（Map 兼容对象）');
  }

  // 不支持判定按 action 记「最近一次确认时间」而不是永久集合：SnowLuma 升级/重启后无需重启桥接即可自愈。
  // 窗口内 fetchOneBotHistory 直接跳过（不发请求）；到期后只允许一个在途探测（单飞），其余调用本轮跳过；
  // 正常批量补历史仍由 runHistoryCatchUp 的 historyCatchUpRunning 单飞 + HISTORY_CATCHUP_THROTTLE_MS 限频。
  const historyUnsupportedAt = new Map();
  const historyUnsupportedProbe = new Set();
  const nowMs = typeof deps.now === 'function' ? deps.now : () => Date.now();
  let historyCatchUpRunning = null;
  let historyCatchUpStartedAt = 0;

  function historyCatchUpConfig() {
    const cfg = getCfg();
    return normalizeHistoryConfig(cfg.socialV2?.history);
  }

  function historyCatchUpTargets(conf) {
    const socialV2 = getSocialV2();
    const targets = [];
    for (const [key, st] of socialV2.conversations) {
      // 没完成首次唤醒的会话不补：bootstrap 提示词还没发过，直接补历史会让模型
      // 在缺少二代协议说明的情况下被唤醒。等它先正常醒过一次再说。
      if (!st || st.bootstrapSent !== true) continue;
      const parsed = parseSessionKey(key);
      if (!parsed) continue;
      const kind = parsed.kind;
      if (kind === 'private' && conf.includePrivate === false) continue;
      if (!isSessionAllowedInCurrentMode(key)) continue;
      targets.push({ key, kind, id: parsed.id, uin: parsed.uin || '' });
    }
    return targets;
  }

  async function fetchOneBotHistory(kind, id, count, channel = null) {
    const cfg = getCfg();
    const action = kind === 'private' ? 'get_friend_msg_history' : 'get_group_msg_history';
    const unsupportedAt = historyUnsupportedAt.get(action);
    let retryProbe = false;
    if (unsupportedAt !== undefined) {
      if (nowMs() - unsupportedAt < HISTORY_UNSUPPORTED_RETRY_MS) return null;
      // 重试窗口到期：保留旧时间戳直到探测有结果，这样在途期间其它调用仍会命中「窗口已过」并因单飞跳过。
      if (historyUnsupportedProbe.has(action)) return null;
      retryProbe = true;
      historyUnsupportedProbe.add(action);
    }
    try {
      const params = kind === 'private'
        ? { user_id: Number(id), count }
        : { group_id: Number(id), count };
      // P59-R10：优先用该会话所属通道的 HTTP 端点/token；没有通道时回落到全局配置。
      const httpUrl = String(channel?.httpUrl || cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
      const httpToken = channel?.httpToken || cfg.snowluma?.accessToken || '';
      try {
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(httpToken ? { authorization: `Bearer ${httpToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const wording = String(body.wording ?? body.message ?? '');
          if (res.status === 404 || res.status === 405
            || /not\s*(support|implement)|unsupported|unknown action/i.test(wording)) {
            historyUnsupportedAt.set(action, nowMs());
            log(`⚠️ 当前 SnowLuma 未实现 ${action}，上线补历史已跳过该接口（不影响正常收消息；${Math.round(HISTORY_UNSUPPORTED_RETRY_MS / 60000)} 分钟后重试一次）`);
          } else {
            // 到期探测遇到的是别的错误（如 500/限流）：撤掉旧「不支持」判定，回到普通失败路径。
            if (retryProbe) historyUnsupportedAt.delete(action);
            // 断线重连风暴时同一个错误会反复出现；每个 action 最多 5 分钟报一次。
            const now = Date.now();
            if (now - (historyFetchErrorAt.get(action) || 0) > 300_000) {
              historyFetchErrorAt.set(action, now);
              log(`[history] ${action} ${kind}:${id} 失败：${wording || `HTTP ${res.status}`}`);
            }
          }
          return null;
        }
        if (retryProbe) historyUnsupportedAt.delete(action);
        return Array.isArray(body.data?.messages) ? body.data.messages : [];
      } catch (error) {
        if (retryProbe) historyUnsupportedAt.delete(action);
        const now = Date.now();
        if (now - (historyFetchErrorAt.get(action) || 0) > 300_000) {
          historyFetchErrorAt.set(action, now);
          log(`[history] ${action} ${kind}:${id} 请求异常：${error?.message ?? error}`);
        }
        return null;
      }
    } finally {
      if (retryProbe) historyUnsupportedProbe.delete(action);
    }
  }

  async function historyCandidateFromRaw(raw, channel = null) {
    const cfg = getCfg();
    const selfUserId = channel?.selfUserId || getSelfUserId();
    if (!raw || typeof raw !== 'object') return null;
    const segments = Array.isArray(raw.message) ? raw.message : (typeof raw.message === 'string' ? raw.message : []);
    let text = '';
    let plain = '';
    try {
      // 历史消息里的引用/at 不在这里解析（解析器会逐条打网关）；引用用占位符即可，
      // 真要看那条消息 AI 仍可按 messageId 调 qq_get_message_detail。
      text = await segmentsToText(segments, { includeReply: true });
      plain = await segmentsToText(segments, { includeReply: false });
    } catch {}
    const senderInfo = raw.sender && typeof raw.sender === 'object' ? raw.sender : {};
    const senderId = String(senderInfo.user_id ?? raw.user_id ?? '').trim();
    const self = String(selfUserId || '').trim();
    const isSelf = Boolean(self) && senderId === self;
    const sender = isSelf ? '我' : (String(senderInfo.card || senderInfo.nickname || '').trim() || senderId || '未知');
    const messageIdRaw = raw.message_id ?? raw.real_id ?? raw.message_seq;
    const messageId = messageIdRaw != null ? String(messageIdRaw).trim() : '';
    const time = Number(raw.time) > 0 ? Number(raw.time) * 1000 : 0;
    if (!messageId || !time) return null;
    const media = extractMediaFromSegments(segments);
    const forwardIds = extractForwardIds(Array.isArray(segments) ? segments : []);
    const isOwner = Boolean(cfg.ownerQQ) && senderId === String(cfg.ownerQQ);
    return {
      messageId,
      time,
      userId: senderId || null,
      sender,
      text: truncateText(text || '[消息]', 200),
      plain: truncateText(plain || text || '[消息]', 200),
      tail: truncateTextTail(plain || text || '', 200),
      isSelf,
      isOwner,
      fish: !isSelf && !isOwner && isFishName(sender, cfg.fishGuard),
      media,
      forwardIds
    };
  }

  function appendHistoryCatchupV2(key, candidates, { trigger = 'online', watermark = 0, maxAgeMs, fetched = 0 } = {}) {
    const cfg = getCfg();
    const st = getSocialV2State(key);
    const recentLimit = Number(cfg.socialV2?.context?.recentLimit) || 100;
    const unreadLimit = Number(cfg.socialV2?.context?.unreadLimit) || 30;
    const existingIds = new Set();
    for (const message of [...(st.recentMessages || []), ...(st.unread || [])]) {
      const id = String(message?.messageId ?? '').trim();
      if (id) existingIds.add(id);
    }
    const picked = selectMissedHistory(candidates, {
      watermark,
      maxAgeMs,
      limit: historyCatchUpConfig().limit,
      existingIds,
      blockedUsers: cfg.deny?.users ?? []
    });
    const caughtUpAt = Date.now();
    for (const candidate of picked) {
      const media = Array.isArray(candidate.media) ? candidate.media.slice(0, 20) : [];
      const forwardIds = Array.isArray(candidate.forwardIds) ? candidate.forwardIds.slice(0, 20) : [];
      const msg = {
        seq: null,
        messageId: candidate.messageId,
        sender: candidate.sender,
        userId: candidate.userId,
        text: candidate.text,
        plain: candidate.plain,
        tail: candidate.tail,
        quoteTargetIsSelf: false,
        isOwner: candidate.isOwner,
        ownerLabel: candidate.isOwner ? ownerMessageLabel() : '',
        isSelf: candidate.isSelf,
        history: true,
        fish: candidate.fish,
        media,
        hasMedia: media.length > 0,
        forwardIds,
        hasForward: forwardIds.length > 0,
        time: candidate.time
      };
      if (candidate.isSelf) {
        // 自己以前发的消息只进 recent 帮助理解上下文，不进未读（不需要“处理”）。
        st.recentMessages.push(msg);
        continue;
      }
      msg.seq = (st.lastUnreadSeq || 0) + 1;
      st.lastUnreadSeq = msg.seq;
      st.recentMessages.push(msg);
      st.unread.push(msg);
    }
    if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
    if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
    // 水位按「本次看到的最新历史消息」推进（而不是 now）：历史接口返回后、下一次检查前
    // 到达的消息时间一定更大，不会被误跳；同一批消息也不会二次灌入。
    // 未来时间（时钟漂移/异常网关）不参与水位，否则会把之后正常的消息全跳过去。
    const newestFetched = (Array.isArray(candidates) ? candidates : [])
      .reduce((max, item) => {
        const time = Number(item?.time) || 0;
        return time > 0 && time <= caughtUpAt ? Math.max(max, time) : max;
      }, 0);
    if (newestFetched > (st.lastHistoryMessageTime || 0)) st.lastHistoryMessageTime = newestFetched;
    st.lastHistoryCheckedAt = caughtUpAt;
    const summary = summarizeHistoryCatchup(picked);
    st.lastHistoryCatchup = {
      at: new Date(caughtUpAt).toISOString(),
      trigger,
      fetched: Number(fetched) || 0,
      ...summary
    };
    saveSocialV2State();
    return summary;
  }

  async function catchUpHistoryForConversation({ key, kind, id, uin = '' }, conf, trigger) {
    const st = getSocialV2State(key);
    const channel = resolveChannel(uin) || resolveChannel('');
    const maxAgeMs = conf.maxAgeMinutes * 60_000;
    // 水位必须在 fetch 之前算：fetch 期间可能来实时消息，把 lastIncomingAt 推到现在；
    // 如果 fetch 后再算，会把真正错过的历史消息误判成“太旧”而丢掉。
    const watermark = historyWatermark(st, { now: Date.now(), maxAgeMs });
    const raw = await fetchOneBotHistory(kind, id, conf.limit, channel);
    if (!raw) return { key, ok: false };
    const candidates = [];
    for (const item of raw) {
      const candidate = await historyCandidateFromRaw(item, channel);
      if (candidate) candidates.push(candidate);
    }
    if (!candidates.length) {
      return { key, ok: true, fetched: 0, incoming: 0, self: 0, total: 0, wakeScheduled: false };
    }
    const summary = appendHistoryCatchupV2(key, candidates, { trigger, watermark, maxAgeMs, fetched: candidates.length });
    let wakeScheduled = false;
    if (summary.incoming > 0 && conf.wake !== false) {
      scheduleWakeV2(key, 'history');
      wakeScheduled = true;
    }
    if (summary.total > 0) {
      log(`[history] ${key} 补回 ${summary.incoming} 条群友消息 / ${summary.self} 条自己的旧消息（${trigger}）`);
    }
    return { key, ok: true, fetched: candidates.length, ...summary, wakeScheduled };
  }

  async function runHistoryCatchUp(trigger = 'online', { force = false, uin = '' } = {}) {
    const cfg = getCfg();
    const selfUserId = getSelfUserId();
    const conf = historyCatchUpConfig();
    if (!conf.enabled) return { ok: true, disabled: true, results: [] };
    if (cfg.socialV2?.enabled === false) return { ok: true, skipped: 'disabled', results: [] };
    // 没有自己的 QQ 号时无法区分「群友」和「自己以前发的消息」；宁可等下一次
    // （open 的 getLoginInfo 完成后会再触发一次），也不要先把历史消息错灌进未读。
    if (!String(selfUserId || '').trim() && !uin) {
      return { ok: true, skipped: 'no-self-id', results: [] };
    }
    if (historyCatchUpRunning) return historyCatchUpRunning;
    const now = Date.now();
    if (!force && now - historyCatchUpStartedAt < HISTORY_CATCHUP_THROTTLE_MS) {
      return { ok: true, throttled: true, results: [] };
    }
    historyCatchUpStartedAt = now;
    historyCatchUpRunning = (async () => {
      const wantedUin = String(uin || '').trim();
      const targets = historyCatchUpTargets(conf).filter((target) => !wantedUin || target.uin === wantedUin || !target.uin);
      const results = [];
      for (const target of targets) {
        try {
          results.push(await catchUpHistoryForConversation(target, conf, trigger));
        } catch (error) {
          results.push({ key: target.key, ok: false, error: error?.message ?? String(error) });
          log(`[history] ${target.key} 补历史异常：${error?.message ?? error}`);
        }
      }
      const summary = results.reduce((acc, item) => ({
        incoming: acc.incoming + (Number(item?.incoming) || 0),
        self: acc.self + (Number(item?.self) || 0),
        total: acc.total + (Number(item?.total) || 0)
      }), { incoming: 0, self: 0, total: 0 });
      if (summary.total > 0) {
        log(`[history] 上线补历史完成（${trigger}）：${results.filter((item) => Number(item?.total) > 0).length} 个会话，共 ${summary.total} 条`);
      }
      return { ok: true, trigger, targets: targets.length, results, ...summary };
    })().finally(() => { historyCatchUpRunning = null; });
    return historyCatchUpRunning;
  }


  return { historyCatchUpConfig, historyCatchUpTargets, fetchOneBotHistory, historyCandidateFromRaw, appendHistoryCatchupV2, catchUpHistoryForConversation, runHistoryCatchUp };
}
