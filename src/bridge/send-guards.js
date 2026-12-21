#!/usr/bin/env node
/**
 * @file src/bridge/send-guards.js
 * @role 发送前的两类硬闸：QQ 群「鱼群保护」（同类 bot 密度/冷却/直呼放行）与 Token 防爆破 + 每日额度
 *       （唤醒次数 / 单次醒来发送条数 / 24h 花费），外加参与度与记忆摘要的提示块。
 *       `src/bridge.js` 只留 `createSendGuards({...})` 装配一次，再按原函数名解构。
 * @exports createSendGuards
 * @note 判定顺序与拒绝文案逐字不变：鱼群先拦、额度再拦；任何一边拒绝都不发。
 * @note 跨 realm：cfg/bot/socialV2 由装配层以取值器注入（晚绑定），fish-guard / token-guard / token-budget 等纯模块注入。
 */
export function createSendGuards(deps) {
  const {
    cfg, getBot, getSocialV2, fishChatWindows, fishGroupNames, gateEvents, tokenLedger, SURFCORE_DIR, log,
    isDirectedAtAi, saveSocialV2State,
    parseSessionKey, sessionKind, isFishName, DEFAULT_QQ_FISH_GUARD, assessFishDensity,
    appendFishGuardTrigger, fishGuardReasonText,
    readBudget, readDailyUsage, localDayKey, localDayStart, evaluateBudget, blockMessage,
    evaluateWakeBudget, evaluateOutbound, looksLikeUnfinished,
  } = deps;

    // ── QQ 群「鱼群保护」 ────────────────────────────────────────────────────
    // 多个同类 bot 同群时，别一起刷屏。判定在 fish-guard.js（纯函数）；
    // 这里负责缓存群名、落盘冷却、唤醒/发送两处硬拦。
    function recordFishWindow(key, sender, userId, { isOwner = false, isSelf = false } = {}) {
      if (cfg.fishGuard?.enabled === false) return;
      if (sessionKind(key) !== 'group') return;
      const arr = fishChatWindows.get(key) ?? [];
      arr.push({
        sender: String(sender ?? ''),
        userId: userId != null ? String(userId) : null,
        time: Date.now(),
        isSelf: !!isSelf,
        isOwner: !!isOwner,
        fish: !isOwner && !isSelf && isFishName(sender, cfg.fishGuard),
      });
      while (arr.length > 500) arr.shift();
      fishChatWindows.set(key, arr);
    }
    async function ensureFishGroupName(groupId) {
      const gid = String(groupId ?? '');
      if (!gid || fishGroupNames.has(gid)) return fishGroupNames.get(gid) ?? '';
      try {
        const info = await getBot().getGroupInfo(Number(gid));
        const name = String(info?.group_name ?? info?.groupName ?? '').trim();
        fishGroupNames.set(gid, name);
        return name;
      } catch {
        fishGroupNames.set(gid, '');
        return '';
      }
    }

    function fishGuardGroupName(key) {
      const parsed = parseSessionKey(key);
      return parsed?.kind === 'group' ? (fishGroupNames.get(parsed.id) ?? '') : '';
    }

    /** 从 unread 里找“人类直接叫本鱼/管理员说话”的证据（发送硬拦时用于放行）。 */
    function fishGuardDirectUnread(st) {
      const unread = Array.isArray(st?.unread) ? st.unread : [];
      return unread.some((m) => m && !m.isSelf
        && (m.isOwner || (m.fish !== true && !isFishName(m.sender, cfg.fishGuard)
          && (m.quoteTargetIsSelf || isDirectedAtAi(String(m.plain || m.text || ''))))));
    }

    function fishGuardOwnerUnread(st) {
      const unread = Array.isArray(st?.unread) ? st.unread : [];
      return unread.some((m) => m && m.isOwner);
    }

    function evaluateConversationFishGuard(key, st, { directAddress = false, isOwner = false, messages = null } = {}) {
      const guard = cfg.fishGuard ?? DEFAULT_QQ_FISH_GUARD;
      const empty = { enabled: false, blocked: false, rawBlocked: false, bypass: false, cooling: false, reason: '', until: 0 };
      if (guard?.enabled === false || sessionKind(key) !== 'group') return empty;
      const state = st && typeof st === 'object' ? st : {};
      const now = Date.now();
      const coolingUntil = Number(state.fishGuard?.until) || 0;
      const cooling = coolingUntil > now;
      const groupMatch = parseSessionKey(key);
      const groupIdText = groupMatch?.kind === 'group' ? groupMatch.id : '';
      const ring = messages ?? fishChatWindows.get(String(key ?? '')) ?? state.recentMessages;
      const assessment = assessFishDensity(ring, {
        now, guard, groupName: fishGuardGroupName(key), groupId: groupIdText,
      });
      let rawBlocked = cooling || assessment.blocked;
      if (assessment.blocked && st) {
        const until = Math.max(coolingUntil, now + guard.cooldownMs);
        // 2026-10-23：鱼一直说话时，旧代码每条消息都重写一次 until + 落盘；
        // 改成“延长超过 30 秒才写”，减少无意义的磁盘写，同时保留冷却续期语义。
        const previousUntil = Number(state.fishGuard?.until) || 0;
        const isNewTrigger = !state.fishGuard || previousUntil <= now;
        if (!state.fishGuard || until - previousUntil > 30_000) {
          state.fishGuard = {
            until,
            at: isNewTrigger ? now : (Number(state.fishGuard?.at) || now),
            reason: assessment.reason,
            fishCount: assessment.fishCount,
            fishMessages: assessment.fishMessages,
            fishRatio: assessment.fishRatio,
            consecutiveFish: assessment.consecutiveFish,
          };
          if (isNewTrigger) {
            // 给设置页的「QQ 鱼群保护 · 最近触发」留一条记录；只在新一轮触发时写，避免刷屏。
            appendFishGuardTrigger(state, {
              key,
              groupName: fishGuardGroupName(key),
              until,
              now,
              assessment,
            });
          }
          try { saveSocialV2State(); } catch {}
        }
      } else if (state.fishGuard && !cooling && st) {
        // 冷却已过、窗口也干净了：清掉旧标记（保留一次用于诊断的最近记录）。
        state.lastFishGuard = state.fishGuard;
        delete state.fishGuard;
        try { saveSocialV2State(); } catch {}
      }
      if (!rawBlocked) delete state.fishGuardBypass;
      rawBlocked = cooling || assessment.blocked;
      const bypass = Boolean(isOwner || (guard.bypassDirectAddress && directAddress));
      return {
        ...assessment,
        enabled: true,
        rawBlocked,
        cooling,
        until: Math.max(coolingUntil, Number(state.fishGuard?.until) || 0),
        bypass,
        blocked: rawBlocked && !bypass,
        reason: assessment.reason || (cooling ? 'cooldown' : ''),
      };
    }

    /** 发送前的硬拦；返回 null 表示允许。 */
    function fishGuardSendBlock(key, st) {
      const guard = cfg.fishGuard ?? DEFAULT_QQ_FISH_GUARD;
      if (!guard.enabled || guard.blockSends === false) return null;
      if (sessionKind(key) !== 'group') return null;
      const bypass = st?.fishGuardBypass;
      const bypassRecent = bypass && Number(bypass.until) > Date.now()
        && Date.now() - Number(bypass.at || 0) < 10 * 60 * 1000;
      const result = evaluateConversationFishGuard(key, st, {
        directAddress: fishGuardDirectUnread(st) || Boolean(bypassRecent && bypass.direct),
        isOwner: fishGuardOwnerUnread(st) || Boolean(bypassRecent && bypass.owner),
      });
      if (!result.blocked) return null;
      const reason = fishGuardReasonText(result) || '鱼群密度保护生效';
      const block = {
        error: `同类账号保护：${reason}。这 ${Math.max(1, Math.round((result.until - Date.now()) / 60000))} 分钟内先不主动发言；`
          + '被直接 @ / 引用 / 管理员点名时才可以回一句。',
        reason: result.reason,
        until: result.until,
        code: 'FISH_GUARD_SEND_BLOCK',
        setting: 'fishGuard.blockSends',
        hint: '去「系统 → 同类账号保护」调整阈值/冷却。',
      };
      reportLimitEvent(key, { ...block, ok: false, error: block.error, path: '系统 → 同类账号保护', current: 0, limit: 0 });
      return block;
    }

    // ── Token 防爆破（2026-10-23 用户定）────────────────────────────────
    // 鱼群守则负责“鱼多不多”；这里负责“这次醒来的次数/发送条数/花费”。
    // 顺序：鱼群守则先拦；这里再拦；任何一边拒绝都不发。
    function tokenGuardCfg() {
      const g = cfg.socialV2?.tokenGuard;
      return g && typeof g === 'object' ? g : {};
    }

    // ── 每日 token 额度（2026-10-23 用户要求）────────────────────────────
    // 权威用量由插件用 session/event 采集并写 token-usage-daily.json（含 B站）；
    // 桥接只读快照，快照超过 10 分钟没更新才回落到自己的 tokenLedger。
    // 这样 QQ 的唤醒闸门也能看到「B站 今天花了多少」，总额度才是真的总额度。
    function bridgeBudgetLimits() {
      const g = tokenGuardCfg();
      const raw = g.maxDailyCostCNY;
      const n = Number(raw);
      // 没填过 → 默认 ¥8；明确 0 → 不限（尊重旧配置语义）。
      const cny = raw === undefined || raw === null || !Number.isFinite(n) ? 8 : (n > 0 ? n : null);
      // P62-R7：fallback 补齐七项（P12 起口径就是六类 + 总额）；没写进文件的一律 null = 不限。
      return readBudget(SURFCORE_DIR, {
        main: { cny: null, tokens: null },
        qq: { cny, tokens: null },
        bili: { cny: null, tokens: null },
        work: { cny: null, tokens: null },
        paint: { cny: null, tokens: null },
        other: { cny: null, tokens: null },
        total: { cny: null, tokens: null },
      });
    }

    function bridgeDailyUsage() {
      const day = localDayKey();
      const snapshot = readDailyUsage(SURFCORE_DIR, day);
      const fresh = snapshot.day === day && !snapshot.stale
        && snapshot.at > 0 && Date.now() - snapshot.at < 10 * 60 * 1000;
      if (fresh) return { ...snapshot, source: snapshot.source ?? 'plugin' };
      const zero = { cost: 0, tokens: 0 };
      const pairOf = (value) => ({
        cost: Number(value?.cost) > 0 ? Number(value.cost) : 0,
        tokens: Number(value?.tokens) > 0 ? Math.round(Number(value.tokens)) : 0
      });
      let ledger = null;
      try {
        ledger = tokenLedger.dailyUsage({ since: localDayStart() });
      } catch (error) {
        log(`[token-budget] 读取桥接账本失败：${String(error?.message ?? error).slice(0, 120)}`);
      }
      // P62-R7：QQ / 其他 仍以桥接账本为准（旧行为）；B站/主循环/工作/画画 从插件快照拿，
      // 拿不到（跨天或从没写过）就是 0。账本若将来带这些分桶也优先用账本的。
      const fromLedger = (scope) => (ledger?.[scope] ? pairOf(ledger[scope]) : null);
      const fromSnapshot = (scope) => (snapshot.day === day ? pairOf(snapshot[scope]) : zero);
      const qq = fromLedger('qq') ?? fromSnapshot('qq');
      const other = fromLedger('other') ?? fromSnapshot('other');
      const bili = fromSnapshot('bili');
      const main = fromLedger('main') ?? fromSnapshot('main');
      const work = fromLedger('work') ?? fromSnapshot('work');
      const paint = fromLedger('paint') ?? fromSnapshot('paint');
      const total = {
        cost: qq.cost + bili.cost + main.cost + work.cost + paint.cost + other.cost,
        tokens: qq.tokens + bili.tokens + main.tokens + work.tokens + paint.tokens + other.tokens,
      };
      return {
        day,
        at: snapshot.at,
        main,
        qq,
        bili,
        work,
        paint,
        other,
        total,
        source: 'bridge-ledger',
        stale: true,
      };
    }

    // 表情库写保护与错误口径见上。
    /** 计入「每天最多醒」的唤醒时间；旧会话没有这个字段时回落到全量 wakeTimes。 */
    function wakeBudgetTimesOf(st) {
      if (Array.isArray(st?.wakeBudgetTimes)) return st.wakeBudgetTimes;
      return Array.isArray(st?.wakeTimes) ? st.wakeTimes : [];
    }

    /** 这个会话的每日唤醒上限（私聊更紧）。0 = 不限。 */
    function wakeCapFor(key, guard = tokenGuardCfg()) {
      const isPrivate = sessionKind(key) === 'private';
      const raw = isPrivate ? guard.privateMaxWakesPerDay : guard.maxWakesPerDay;
      const n = Math.round(Number(raw ?? (isPrivate ? 10 : 20)));
      return Number.isFinite(n) && n > 0 ? n : 0;
    }

    /** 今日唤醒额度快照：给设置页/体检看「还能不能叫醒它」。 */
    function wakeGuardSnapshot(now = Date.now()) {
      const g = tokenGuardCfg();
      const dayStart = localDayStart(now);
      const enabled = g.enabled !== false;
      const rows = [];
      for (const [key, st] of getSocialV2().conversations) {
        const maxDay = wakeCapFor(key, g);
        const dayCount = wakeBudgetTimesOf(st).filter((t) => Number(t) >= dayStart).length;
        rows.push({
          key,
          dayCount,
          maxDay,
          blocked: enabled && maxDay > 0 && dayCount >= maxDay,
          lastBlock: st.lastWakeBlock ?? null,
        });
      }
      return {
        enabled,
        day: localDayKey(now),
        conversations: rows,
        blocked: rows.filter((row) => row.blocked).map((row) => row.key),
      };
    }

    function tokenGuardWakeBlock(key, st, { direct = false, reason = '' } = {}) {
      const g = tokenGuardCfg();
      // 额度是独立的（设置页「Token 额度」），不随「Token 防爆破」总开关一起关掉。
      const usage = bridgeDailyUsage();
      const limits = bridgeBudgetLimits();
      const budget = evaluateBudget(usage, limits, { scopes: ['qq', 'total'] });
      if (budget.blocked) {
        return {
          error: blockMessage(budget.hits, 'Token 额度'),
          retryAfterMs: 0,
          reason: 'budget',
          hits: budget.hits,
          usage,
        };
      }
      if (g.enabled === false) return null;
      const r = evaluateWakeBudget({
        key,
        wakeTimes: st?.wakeTimes,
        budgetTimes: wakeBudgetTimesOf(st),
        reason,
        now: Date.now(),
        guard: g,
        cost: null,
        direct,
      });
      return r.blocked
        ? { error: r.error, retryAfterMs: r.retryAfterMs || 0, reason: r.reason, dayCount: r.dayCount, maxDay: r.maxDay }
        : null;
    }

    /**
     * 发送频率上限：返回“设置路径 + 当前值 + 上限 + 重试时间”，并写一条 L1 限制提醒。
     * 用户不需要从一句“频率超限”里猜是哪项设置。
     */
    function sendRateLimitInfo(key, st, sendCfg, addCount = 1) {
      const now = Date.now();
      const maxPerMinute = Number(sendCfg?.maxSendPerMinute) || 0;
      const maxPerHour = Number(sendCfg?.maxSendPerHour) || 0;
      const recentMinute = (st?.sendTimes || []).filter((t) => now - t < 60000).length;
      const recentHour = (st?.sendTimes || []).filter((t) => now - t < 3600000).length;
      const hitMinute = maxPerMinute > 0 && recentMinute + addCount > maxPerMinute;
      const hitHour = maxPerHour > 0 && recentHour + addCount > maxPerHour;
      if (!hitMinute && !hitHour) return null;
      const setting = hitMinute ? 'socialV2.send.maxSendPerMinute' : 'socialV2.send.maxSendPerHour';
      const current = hitMinute ? recentMinute : recentHour;
      const limit = hitMinute ? maxPerMinute : maxPerHour;
      const windowLabel = hitMinute ? '每分钟' : '每小时';
      const retryAfterMs = hitMinute
        ? Math.max(1000, 60000 - (now - Math.max(...(st?.sendTimes || [now]).filter((t) => now - t < 60000))))
        : Math.max(1000, 3600000 - (now - Math.max(...(st?.sendTimes || [now]).filter((t) => now - t < 3600000))));
      const error = `发送频率超限：这个会话${windowLabel}已经发了 ${current} 条，上限 ${limit} 条；本条（${addCount} 条）没有发出去。`;
      return {
        ok: false,
        code: 'SEND_RATE_LIMIT',
        setting,
        current,
        limit,
        window: hitMinute ? 'minute' : 'hour',
        retryAfterMs,
        error,
        hint: `去「QQ · 详细设置 → 唤醒与收尾 → 发送与节奏」改「${hitMinute ? '每分钟最多发送' : '每小时最多发送'}」；或等约 ${Math.ceil(retryAfterMs / 1000)} 秒再发。`,
        path: `QQ · 详细设置 → 唤醒与收尾 → 发送与节奏 → ${hitMinute ? '每分钟最多发送' : '每小时最多发送'}`,
      };
    }

    function reportLimitEvent(key, info) {
      if (!info || info.ok !== false) return;
      try {
        gateEvents.record({
          level: 'L1',
          gate: 'limit',
          kind: 'limit',
          event: info.code,
          action: 'blocked',
          subject: { key: String(key ?? '') },
          reason: { code: info.code, message: info.error },
          impact: '本条消息没有发出；会话仍可继续，调整设置或等待后重试。',
          recommendation: info.hint,
          confidence: 'confirmed',
          dedupeKey: `limit:${info.code}:${key}:${info.setting}`,
          evidence: {
            setting: info.setting,
            current: info.current,
            limit: info.limit,
            retryAfterMs: info.retryAfterMs,
            path: info.path,
            tab: 'qq',
            group: '发送与节奏',
          },
        });
      } catch {}
    }

    function tokenGuardSendBlock(key, st, count = 1) {
      const g = tokenGuardCfg();
      if (g.enabled === false) return null;
      const r = evaluateOutbound({ used: Number(st?.tokenTurnSent) || 0, count, guard: g });
      if (r.blocked) {
        const block = { error: r.error, reason: 'outbound', code: 'TOKEN_GUARD_SEND_LIMIT', setting: 'socialV2.tokenGuard.maxOutboundPerTurn', hint: '去「QQ · 详细设置 → 群聊与安全 → 唤醒次数保护」调整每次醒来最多发送条数。' };
        reportLimitEvent(key, { ...block, ok: false, path: 'QQ · 详细设置 → 群聊与安全 → 唤醒次数保护', current: Number(st?.tokenTurnSent) || 0, limit: g.maxOutboundPerTurn });
        return block;
      }
      // 先占额度：即使后续网络失败也不放开，防止失败重试刷 token。
      st.tokenTurnSent = r.next;
      return null;
    }

    function resetTokenTurn(st) {
      if (st && typeof st === 'object') st.tokenTurnSent = 0;
    }

    // 只有真正被点名/私聊/管理员才允许绕过每日配额；question 不再算 direct。
    // 小群恢复原来的积极 direct 语义（question 也算）；大群才用严格策略。
    function isSmallGroupDirectWake(reason) {
      const base = String(reason ?? '').split(':')[0];
      return ['atMention', 'nameMention', 'question', 'poke', 'admin', 'bootstrap'].includes(base);
    }

    function formatParticipationV2(st) {
      if (!st) return '';
      const now = Date.now();
      const hour = 60 * 60 * 1000;
      const fiveMin = 5 * 60 * 1000;
      const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
      const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
      if (!aiCount && !otherCount) return '';
      const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
      const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
      const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
      const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
      const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
      let hint = '';
      if (directUnread > 0) {
        hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
      } else if (recentAi2m >= 2) {
        hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
      } else if (lastAiGap < 120000) {
        hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
      } else if (aiCount >= 5) {
        hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
      } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
        hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
      } else if (otherCount >= 10 && aiCount === 0) {
        hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
      } else if (otherCount < 3 && aiCount > 0) {
        hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
      } else if (aiCount <= 1 && otherCount >= 10) {
        hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
      }
      const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
      return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
    }

    function suggestQuietMsV2(st) {
      const defaultMs = Number(cfg.socialV2?.wait?.defaultQuietMs) || 8000;
      if (!st) return defaultMs;
      const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
      const last = [...recent].reverse().find((m) => m && !m.isSelf);
      if (!last) return defaultMs;
      const text = String(last.tail || last.plain || last.text || '').trim();
      if (looksLikeUnfinished(text)) return 12000;
      const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
      if (burst >= 3) return 12000;
      return defaultMs;
    }

    function formatMemoryV2(st) {
      if (!st) return '';
      const lines = [];
      const topics = Array.isArray(st.activeTopics) ? st.activeTopics.filter((t) => t && t.text) : [];
      if (topics.length) {
        lines.push('【进行中的话题】');
        for (const t of topics.slice(-10)) {
          const ago = t.lastMentionAt ? Math.round((Date.now() - t.lastMentionAt) / 60000) : 0;
          const stale = t.lastMentionAt && Date.now() - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
          lines.push(`- ${t.text}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${t.pendingQuestion ? `；待追问：${t.pendingQuestion}` : ''}`);
        }
      }
      const thoughts = Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => t && t.text && (!t.expiresAt || Date.now() < t.expiresAt)) : [];
      if (thoughts.length) {
        lines.push('【你想说但还没说的】');
        for (const t of thoughts.slice(-10)) {
          lines.push(`- ${t.text}${t.motivation ? `（${t.motivation}）` : ''}`);
        }
      }
      const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
      const names = Object.keys(impressions);
      if (names.length) {
        lines.push('【对群友的印象】');
        for (const name of names.slice(-10)) {
          const im = impressions[name] || {};
          const traits = Array.isArray(im.traits) ? im.traits : [];
          lines.push(`- ${name}：${traits.length ? traits.join('、') : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
        }
      }
      return lines.join('\n');
    }
  return {
    recordFishWindow, ensureFishGroupName, fishGuardGroupName, fishGuardDirectUnread, fishGuardOwnerUnread,
    evaluateConversationFishGuard, fishGuardSendBlock, tokenGuardCfg, bridgeBudgetLimits, bridgeDailyUsage,
    wakeBudgetTimesOf, wakeCapFor, wakeGuardSnapshot, tokenGuardWakeBlock, sendRateLimitInfo, reportLimitEvent,
    tokenGuardSendBlock, resetTokenTurn, isSmallGroupDirectWake, formatParticipationV2, suggestQuietMsV2,
    formatMemoryV2,
  };
}
