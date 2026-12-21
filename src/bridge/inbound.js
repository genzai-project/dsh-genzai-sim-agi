/**
 * @file src/bridge/inbound.js
 * @role 入站主流程：handleIncoming / pending 提问审批 / 拍一拍
 * @exports createInboundHandler
 * @note currentMode/state/socialV2/bot 晚初始化，模块内按请求取当前值；pending/maps 由 bridge 共享注入。
 */
import { touchOwnerPresence } from '../owner-presence.js';
import { ensureRelayTakeover } from '../relay-takeover.js';
import { savePaintInboundFromQqMedia } from '../paint-qq.js';

export function createInboundHandler(deps) {
  const {
    log, logThrottled, appendActivity, auditOwner, auditActor, auditOnce, convKey, modeAllowed, getCurrentMode, isSessionAllowedInCurrentMode, senderBlocked, ensureGroupMeta, resolveGroupMemberName, resolveReplyInfo, segmentsToText, extractMediaFromSegments, isQuoteTargetSelf, selfUserId, messageMediaStore, MAX_MEDIA_STORE_PER_KEY, getState, bumpSessionEpoch, getSocialV2, getSocialV2State, saveSocialV2State, pending, seenForwardIds, voiceLastSpeaker, voiceOwnerAt, sessionPromises, queued, noteSecretInInbound, recordMemoryInboxEvent, recordFishWindow, isFishName, evaluateConversationFishGuard, fishGuardReasonText, ensureFishGroupName, readRoleState, writeRoleState, sanitizeRoleName, isSpamCommandText, isDirectAddress, appendSocialV2Message, appendSocialV2Poke, noteClosureReopenV2, closureSuppressesWake, drainPromptQueue, extractForwardIds, getBot, retireSession, forgetConversationCaches, forgetAgentToken, saveState, sendToQQ, api, withTimeout, evaluateWakeTriggerV2, scheduleWakeV2, canConsumePending, isOwnerOnlyFrame, buildQuestionAnswers, APPROVE_WORDS, REJECT_WORDS, getCfg, ROOT, fs, path,
    stateDir, readCurrentCharacter,
    // P74-S6 R18：群聊策略运行时与适配器依赖（可选；未注入时保持旧触发兼容）。
    atInfo = null, chatPolicyRuntime = null, chatPolicyCharDir = null, chatPolicySleeping = null, chatPolicyTimezone = null,
    // D5-BE-M1：QQ 入站已解析媒体的取图函数（由 bridge.js 注入；缺失时仅候选消息记安全错误码）。
    fetchOneBotImage = null,
  } = deps;
  const recordOwnerCode = deps.recordOwnerCode;
  // NF-12：关键工厂运行时 fail-fast。入站是所有 QQ 消息的第一跳，漏注入的后果是
  // 「消息进来就 ReferenceError，被外层吞掉」——启动期直接报错比静默失效好。
  for (const [name, value] of Object.entries({
    log, getCfg, getState, getSocialV2, sendToQQ, api, withTimeout,
    retireSession, forgetConversationCaches, drainPromptQueue,
  })) {
    if (!value) throw new Error(`createInboundHandler: 缺少关键依赖 ${name}`);
  }

  async function handleIncoming(kind, id, event, cfg, channel = null) {
    const currentMode = getCurrentMode();
    const state = getState();
    const socialV2 = getSocialV2();
    const bot = channel?.bot || getBot();
    const key = convKey(kind, id, channel?.uin || '');
    // 群画像：成员数缓存用于小群/大群分层；失败不影响消息处理。
    if (kind === 'group') void ensureGroupMeta(id, channel);
    if (!modeAllowed(key, kind, id, cfg, currentMode)) {
      logThrottled(`unauth:${key}`, 10 * 60_000, `忽略未授权会话 ${key}（当前模式 ${currentMode}，来自 ${event.user_id}；同类日志 10 分钟内只记一次）`);
      return;
    }
    // 人的黑名单（deny.users）：**在一切副作用之前**返回 —— 不入库、不进上下文、
    // 不写记忆卡、不计鱼群、不触发唤醒。放在后面任何一处都等于「他还能叫醒你」。
    if (senderBlocked(event.user_id, cfg.deny?.users)) {
      appendActivity(`${key} [黑名单] 忽略 ${String(event.user_id)} 的消息（deny.users）`);
      log(`[黑名单] 忽略 ${key} 来自 ${event.user_id} 的消息（deny.users）`);
      return;
    }
    const resolveAtName = async (qq) => {
      // 只有群聊才需要把 @QQ号 解析成群名片/昵称；私聊没有群成员概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(event.group_id, qq, channel);
    };
    const resolveReply = (messageId) => resolveReplyInfo(kind, id, messageId, event.self_id, channel);
    // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说”；
    // plainContent 只保留当前消息自己的文字，用于命令/指向性判断，避免被引用原文干扰。
    const textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply });
    const plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false });
    const mediaList = extractMediaFromSegments(event.message ?? []);
    const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 引用对象是机器人自己时，视为直接对 AI 说（即使当前文字没有 @/关键词）。
    // 因此必须先解析 quoteTargetIsSelf 再做空文本过滤，避免“只引用不附文”被漏掉。
    const quoteTargetIsSelf = await isQuoteTargetSelf(event.message ?? [], kind, id, event.self_id ?? channel?.selfUserId ?? selfUserId);
    if (!isSessionAllowedInCurrentMode(key)) return;
    // 任何入站消息（含纯图片/表情/引用）都先记「谁在说话」，且必须在下面的空文本过滤之前：
    // 语音触发判定只认这条记录，漏记就等于给"换个人来喊"留了后门。
    {
      const isOwnerMsg = String(event.user_id) === String(cfg.ownerQQ ?? '');
      const now = Date.now();
      voiceLastSpeaker.set(String(key), { userId: String(event.user_id ?? ''), isOwner: isOwnerMsg, at: now });
      if (isOwnerMsg) voiceOwnerAt.set(String(key), now);
    }
    if (!plainContent && !quoteTargetIsSelf) return;
    const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
    // D5-BE-M1：主人 QQ 私聊带图 + 参考图触发词 → 后台存入画画收件箱（只存不通知）。
    // 不 await：不阻塞后续聊天/回执；条件严格由 savePaintInboundFromQqMedia → shouldSavePaintInbound 判定，
    // 失败只记安全计数/错误码（不记图片 base64、路径、聊天正文）。
    if (mediaList.length > 0) {
      let character = '';
      try { character = String(channel?.characterId || readCurrentCharacter?.()?.id || ''); } catch { character = ''; }
      void savePaintInboundFromQqMedia({
        kind, isOwner, text: plainContent, mediaList, config: cfg, character, caption: plainContent,
        fetchImage: fetchOneBotImage,
      }).then((result) => {
        if (!result || result.skipped) return;
        const saved = Number(result.saved) || 0;
        const duplicates = Number(result.duplicates) || 0;
        if (saved > 0 || duplicates > 0) {
          try { appendActivity(`${key} [画画] 参考图已入收件箱：新增 ${saved} 张、去重 ${duplicates} 张`); } catch {}
        }
        if (result.ok === false) {
          const codes = [...new Set((Array.isArray(result.errors) ? result.errors : [])
            .map((item) => String(item?.code || 'PAINT_SAVE_FAILED'))
            .filter((code) => /^[A-Z0-9_]{2,40}$/.test(code)))].slice(0, 4).join(',') || 'PAINT_SAVE_FAILED';
          try { log(`[画画] QQ 参考图自动保存失败（新增 ${saved}，去重 ${duplicates}）：${codes}`); } catch {}
        }
      }).catch(() => {
        try { log('[画画] QQ 参考图自动保存异常：PAINT_QQ_SAVE_EXCEPTION'); } catch {}
      });
    }
    // P18-R5：只有主人私聊写 presence；群聊/普通私聊不写。
    if (kind === 'private' && isOwner) {
      // P59-R11：主人私聊的 presence/接管按「这个会话所属通道的角色」记，不按当前角色。
      const channelCharacterId = String(channel?.characterId || readCurrentCharacter?.()?.id || '');
      try {
        touchOwnerPresence(stateDir, {
          platform: 'qq',
          key,
          ownerId: String(event.user_id ?? ''),
          characterId: channelCharacterId,
        });
      } catch {}
      // P23：主人私聊自动进入接管；已由主循环退出则保持退出（ensure 不会重新激活）。
      try {
        ensureRelayTakeover(stateDir, {
          platform: 'qq',
          key,
          ownerId: String(event.user_id ?? ''),
          characterId: channelCharacterId,
        });
      } catch {}
    }
    // 主人在私聊只发 6/12 位纯数字 = 验证码入站。硬性入站，不依赖模型是否记得调工具；
    // 码本身不写日志、不回显到 QQ。6 位批准计划，12 位批准工作区外写。
    if (kind === 'private' && isOwner && /^\d{6}$|^\d{12}$/.test(String(plainContent ?? '').trim())) {
      try {
        const saved = recordOwnerCode?.({ code: String(plainContent).trim(), key });
        if (saved?.ok) appendActivity(`${key} [主人码] 已入站`);
      } catch (error) {
        log(`[主人码] 入站失败 ${key}：${String(error?.message ?? error)}`);
      }
    }
    const displayName = kind === 'group'
      ? (event.sender?.card || event.sender?.nickname || String(event.user_id))
      : '私聊';
    // 记忆卡原料：在静默/审批/命令等分支之前记录，避免「主人说的话没进记忆」。
    noteSecretInInbound(key, plainContent || textContent, isOwner);
    recordMemoryInboxEvent({ key, kind, event, plainContent, textContent, isOwner, quoteTargetIsSelf, channel });
    if (kind === 'group') {
      recordFishWindow(key, displayName, event.user_id, { isOwner });
    }
    const senderIsFish = Boolean(!isOwner && (isFishName(displayName, cfg.fishGuard)
      || cfg.fishGuard?.fishIds?.includes(String(event.user_id))));
    const roleState = readRoleState();

    // 若该会话有挂起的提问/审批，先当作回答处理（用当前消息自己的文字，不含引用原文）。
    // 审批只有管理员消息会被消费；群友消息不能因为“审批挂起”而被吞掉，应继续走正常处理。
    const p = pending.get(key);
    if (canConsumePending(p, isOwner)) {
      await handlePendingAnswer(p, plainContent, key, isOwner, String(event.user_id ?? ''), displayName);
      return;
    }
    // 带 [仅主人] 的提问 + 非主人：不消费、不回传答案、不吞消息，继续走正常群聊。
    if (p && p.kind === 'question' && p.ownerOnly === true && !isOwner && auditOnce('question-deny', key, 60_000)) {
      auditOwner('question.answer', {
        actor: auditActor(event.user_id, false),
        rule: 'ownerOnly',
        decision: 'deny',
        ok: false,
        errorCode: 'not-owner',
        ref: { session: key },
      });
    }

    // 静默模式：群友消息不投递给 agent（只记录）；管理员消息照常
    // 群里被刷屏的 # 短指令（#sl 等）：非主人、非 @/引用，直接不唤醒/不回复。
    // 不拦 owner，也不拦带明确指代的消息；普通话题标签（#B站#）不匹配。
    if (kind === 'group' && !isOwner && cfg.socialV2?.ignoreSpamCommands !== false
        && !quoteTargetIsSelf && !isDirectAddress(plainContent, event, kind)
        && isSpamCommandText(plainContent)) {
      if (logThrottled(`ignore-command:${key}`, 10 * 60_000, `[command-spam] 忽略 ${key} 的短指令：${plainContent.slice(0, 40)}`)) {
        appendActivity(`${key} [忽略指令] ${displayName}：${plainContent.slice(0, 80)}（同类 10 分钟内只记一次）`);
      }
      return;
    }

    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`静默模式，忽略群友消息 ${key}`);
      return;
    }

    // 控制类话语：仅管理员（ownerQQ）可下达；群友触发直接拦截
    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return;
    }

    // 管理命令：仅管理员（ownerQQ）可用，且由桥接直接执行（硬性，不经过模型）
    if (plainContent.startsWith('/')) {
      if (!isOwner) {
        if (/^\/role\b/.test(plainContent)) {
          auditOwner('role.switch', {
            actor: auditActor(event.user_id, false),
            rule: 'ownerQQ',
            decision: 'deny',
            ok: false,
            errorCode: 'not-owner',
            ref: { session: key },
          });
        }
        await sendToQQ(key, '管理命令仅管理员可用。');
        return;
      }
      if (plainContent === '/reset' || plainContent === '/new') {
        const old = state.sessions[key];
        if (old) bumpSessionEpoch();
        // 回执必须先发：sendToQQ 成功后会 noteSendSuccess → getSocialV2State(key)
        // 重新建一份会话状态。旧实现先删后发，delete 实际被这次重建抵消了。
        if (old) {
          try { await sendToQQ(key, '已重置会话，下次消息将开新上下文'); }
          catch (error) { log(`/reset 回执发送失败 ${key}：${error?.message ?? error}`); }
        }
        // NF-5：/reset 复用 retireSession，而不是内联复刻。内联版本漏了
        // sessionModels.delete 与 api.events.forget（不退订 follow 流），
        // 以后 retireSession 再补清理也会继续漏。
        // 没有会话映射的 key 同样要清：按 key 记账的内存态与映射无关。
        retireSession(key);
        // reset 专属：retireSession 不负责的「会话内数据 + 队列」。其余按 key 的
        // 内存态（lastSendFailed/voice 两表…）由 forgetConversationCaches 统一清。
        queued.delete(key);
        sessionPromises.delete(key);
        drainPromptQueue(key, '会话已重置');
        messageMediaStore.delete(key);
        // 二代会话状态要整条清掉（retireSession 只轮换 agentToken、不删会话）。
        forgetAgentToken(key);
        socialV2.conversations.delete(key);
        seenForwardIds.delete(key);
        saveSocialV2State();
        saveState();
        return;
      }
      if (plainContent === '/status') {
        const rs = readRoleState();
        await sendToQQ(key, `会话 ${state.sessions[key] ?? '未创建'}；白名单 ${allowed(kind, id, cfg) ? '通过' : '拦截'}；角色 ${rs.role ?? '无'}；模式 ${rs.mode}`);
        return;
      }
      if (plainContent === '/role' || plainContent.startsWith('/role ')) {
        const name = sanitizeRoleName(plainContent.slice(5).trim());
        if (!name || name === 'off' || name === 'clear') {
          writeRoleState(null, roleState.mode);
          auditOwner('role.switch', {
            actor: auditActor(event.user_id, true),
            rule: 'ownerQQ',
            decision: 'allow',
            ref: { session: key, role: '(clear)' },
          });
          await sendToQQ(key, '已清除角色，恢复正常人格。');
        } else {
          const roleFile = path.join(ROOT, 'roles', name + '.md');
          if (!fs.existsSync(roleFile)) {
            await sendToQQ(key, `角色「${name}」不存在。角色文件放 qq-bridge/roles/ 目录。`);
          } else {
            writeRoleState(name, roleState.mode);
            auditOwner('role.switch', {
              actor: auditActor(event.user_id, true),
              rule: 'ownerQQ',
              decision: 'allow',
              ref: { session: key, role: name },
            });
            await sendToQQ(key, `已切换角色：${name}。`);
          }
        }
        return;
      }
      if (plainContent === '/silent' || plainContent === '/quiet') {
        writeRoleState(roleState.role, 'silent');
        await sendToQQ(key, '已进入静默模式：群友消息不再回复，仅管理员可对话。');
        return;
      }
      if (plainContent === '/active' || plainContent === '/speak') {
        writeRoleState(roleState.role, 'active');
        await sendToQQ(key, '已退出静默模式，恢复正常回复。');
        return;
      }
      // 其余 / 开头内容照常发给 DSH（DSH 的斜杠命令原样执行，如 /model）
    }

    // 工具仿真（唯一模式）：唤醒调度（R3 起没有第二模式；旧 chat/reserved 入站分支已删）
    if (kind === 'group' && cfg.fishGuard?.enabled !== false) {
      await ensureFishGroupName(id);
    }
    const sender = displayName;
    appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []));
    if (socialV2.paused) {
      appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
      return;
    }
    const st = getSocialV2State(key);
    const directed = !senderIsFish && (quoteTargetIsSelf || isDirectAddress(textContent, event, kind));
    // 鱼群保护：同一批 bot 同群时先闭嘴。只影响“自动参与群聊”，
    // 被直接叫到/管理员说话仍可回一句（规则可关）。
    const fish = evaluateConversationFishGuard(key, st, {
      directAddress: directed,
      isOwner,
    });
    if (fish.blocked) {
      appendActivity(`${key} [鱼群保护] 本轮不参与：${fishGuardReasonText(fish) || '保护冷却中'}`);
      log(`[鱼群保护] 跳过唤醒 ${key}：${fishGuardReasonText(fish) || '保护冷却中'}`);
      return;
    }
    if (fish.rawBlocked && fish.bypass) {
      st.fishGuardBypass = { at: Date.now(), until: fish.until, reason: fish.reason, direct: !isOwner, owner: isOwner };
      try { saveSocialV2State(); } catch {}
      if (isOwner && auditOnce('fish-bypass', key, 60_000)) {
        auditOwner('fish.bypass', {
          actor: auditActor(event.user_id, true),
          rule: 'ownerQQ',
          decision: 'allow',
          ref: { session: key },
        });
      }
    }
    // 对方又开口：上次的收尾记录保留，但标记为「已重开」（下次提示词会说是新的开始）。
    noteClosureReopenV2(key, st, {
      plain: plainContent, text: textContent,
      quoteSelf: quoteTargetIsSelf, directAddress: directed, media: mediaList,
    });
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else {
      // P74-S6 R18：该角色×群有主人策略时以新策略为唯一触发（旧关键词/概率/提问不再另算，避免双重唤醒）；
      // 未配置的群回退旧触发（默认 called + 现有 @/引用/名字/关键词等行为）。
      let policyDir = ''; let policyOn = false;
      try {
        policyDir = kind === 'group' && typeof chatPolicyCharDir === 'function' ? String(chatPolicyCharDir(key) || '') : '';
        policyOn = Boolean(policyDir && chatPolicyRuntime) && chatPolicyRuntime.getPolicy(policyDir, key).configured === true;
      } catch { policyOn = false; }
      if (policyOn) {
        let decided = null;
        try {
          let atSelf = false;
          try { atSelf = typeof atInfo === 'function' ? atInfo(event?.message, [event?.self_id, selfUserId]).atSelf === true : false; } catch { atSelf = false; }
          let sleeping = false;
          try { sleeping = typeof chatPolicySleeping === 'function' ? chatPolicySleeping(key) === true : false; } catch { sleeping = false; }
          decided = chatPolicyRuntime.processInbound({
            platform: 'qq', charDir: policyDir, key, text: String(plainContent || textContent || ''),
            atMe: atSelf, quotedMe: quoteTargetIsSelf === true, at: Date.now(), sleeping,
            timeZone: typeof chatPolicyTimezone === 'function' ? chatPolicyTimezone(key) : '',
          });
        } catch (error) { log(`[群策略] 判定异常 ${key}: ${String(error?.message ?? error).slice(0, 100)}`); }
        if (decided && decided.wake === true) {
          const reason = decided.reason || 'called';
          if (closureSuppressesWake(st.closure, reason, Date.now()) && decided.immediate !== true) {
            appendActivity(`${key} [收尾] 冷却中，跳过 ${reason} 唤醒：${textContent.slice(0, 60)}`);
            log(`[收尾] ${key} 冷却中，跳过 ${reason} 唤醒`);
          } else {
            scheduleWakeV2(key, reason);
          }
        } else {
          appendActivity(`${key} [群策略] ${decided?.limited || 'called/online 不叫醒'}：只记本群公开上下文：${textContent.slice(0, 60)}`);
        }
      } else {
        const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf);
        if (reason) {
          // 收尾后的软冷却只压普通概率唤醒；@/名字/提问/关键词/指定成员/私聊照常醒。
          if (closureSuppressesWake(st.closure, reason, Date.now())) {
            appendActivity(`${key} [收尾] 冷却中，跳过 ${reason} 唤醒：${textContent.slice(0, 60)}`);
            log(`[收尾] ${key} 冷却中，跳过 ${reason} 唤醒`);
          } else {
            scheduleWakeV2(key, reason);
          }
        }
      }
    }
    appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
  }

  // 取消/拒绝一个挂起的提问或审批，并给 DSH 回执（超时、被新请求覆盖时使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' }
        }), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout(api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } }
        }), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // 回答挂起的提问/审批
  async function handlePendingAnswer(p, answerText, key, isOwner = false, senderId = '', senderName = '') {
    if (p.kind === 'question') {
      // 防御：owner-only 的提问即使被调用也拒绝（正常路径在消费点已经拦住）。
      if (p.ownerOnly === true && !isOwner) return;
      const answers = buildQuestionAnswers(p, answerText, { isOwner, sender: senderName });
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } }
        });
        log(`已回答提问 (${key}):`, receipt);
        auditOwner('question.answer', {
          actor: auditActor(senderId, isOwner),
          rule: p.ownerOnly === true ? 'ownerOnly' : 'anyone',
          decision: 'allow',
          ref: { session: key },
        });
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失败，请再回复一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        auditOwner('approval.answer', {
          actor: auditActor(senderId, isOwner),
          rule: 'ownerQQ',
          decision: outcome === 'allowed-once' ? 'allow' : 'deny',
          ref: { session: key, approvalId: p.approvalId ?? '' },
        });
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
      }
      return;
    }
  }

  // 二代拍一拍（notify/poke）事件处理：写入消息流并按需唤醒。
  async function handlePokeNotice(event, channel = null) {
    const cfg = getCfg();
    const currentMode = getCurrentMode();
    const socialV2 = getSocialV2();
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id ?? channel?.selfUserId ?? selfUserId;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    // 自己发出的拍一拍不回灌给 AI（避免把“我拍了别人”当成群友事件）。
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id, channel?.uin || '');
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id, channel?.uin || '');
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) return;
    // 黑名单用户拍一拍也不响应：否则「戳一下」就成了绕过 deny.users 的唤醒通道。
    if (senderBlocked(senderId, cfg.deny?.users)
      || (kind === 'private' && senderBlocked(id, cfg.deny?.users))) {
      appendActivity(`${key} [黑名单] 忽略拍一拍 ${senderId || id}（deny.users）`);
      log(`[黑名单] 忽略 ${key} 的拍一拍（来自 ${senderId || id}，deny.users）`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId, channel) || senderId;
      } catch {}
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke');
    }
  }

  async function registerPending(key, entry) {
    const cfg = getCfg();
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        // 超时回执是后台发送：失败只能记日志，不能让 reject 逃逸成 unhandledRejection。
        // 用 Promise.resolve().then 同时包住 sendToQQ 同步 throw 与异步 reject。
        void Promise.resolve()
          .then(() => sendToQQ(key, '⏰ 等待回答超时，已取消该请求'))
          .catch((error) => log(`发送超时回执失败 (${key}): ${error?.message ?? error}`));
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    // [仅主人] 是模型写的分类标记，只用于**收窄**谁能回答，绝不作为任何授权凭证。
    if (entry.kind === 'question') entry.ownerOnly = isOwnerOnlyFrame(entry.questions);
    pending.set(key, entry);
  }


  return { handleIncoming, handlePokeNotice, handlePendingAnswer, cancelPendingEntry, registerPending };
}
