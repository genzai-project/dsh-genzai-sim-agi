#!/usr/bin/env node
/**
 * @file src/bridge/main-glue.js
 * @role `main()` 的三段胶水：唤醒配置（默认值/刷新/防永眠）、会话初始提示词（state/initial-prompts.json）、
 *       记忆事件（短时记忆 / 记忆卡 inbox / 入站密钥提醒）。`src/bridge.js` 只留装配一次。
 * @exports createMainGlue
 * @note 初始提示词「读坏降级为只读不写」与记忆「只记值得记的」判据逐字不变。
 * @note 跨 realm：cfg/socialV2/selfNickname/selfUserId/primaryUin 用取值器晚绑定，其余纯模块注入。
 */
export function createMainGlue(deps) {
  const {
    cfg, getSocialV2, saveSocialV2State, setupSleepTimerV2, clearTimeout, log,
    fs, INITIAL_PROMPTS_FILE, atomicWriteJson, canonicalV2Key, truncateText, sessionKind,
    SECRET_TOKEN_RE, auditOnce, gateEvents, parseSessionKey, groupNameForMemory, channelForSessionKey,
    channels, getPrimaryUin, characterDirOf, currentCharacterDir, getSelfNickname, getSelfUserId,
    appendShortMemory, promiseGuardEnabled, isOwnerPrivatePromiseKey, detectPromise, hasAskOrMailThisTurn,
    notePromiseUnreported, redactSensitiveText, isDirectAddress, looksNoteworthyMessage, readRoleState,
    appendMemoryInboxEvent, MEMORY_CARD_PATHS,
  } = deps;

    // 归一化“指定群友发言唤醒”名单：
    // - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
    // - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
    // - undefined/null 都视为“不启用”（空数组）。
    function normalizeSpeakerIdsV2(value) {
      if (value === undefined || value === null) return [];
      const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
      const seen = new Set();
      const clean = [];
      for (const v of rawList) {
        const s = String(v ?? '').trim();
        if (!/^[1-9]\d*$/.test(s)) continue;
        if (seen.has(s)) continue;
        seen.add(s);
        clean.push(s);
        if (clean.length >= 20) break;
      }
      return clean;
    }

    // triggers 的**唯一**合法字段集合。写入与加载都按它过滤：
    // 旧写法 `{...current.triggers, ...inputTriggers}` 会把模型传来的任意键原样并入、
    // 持久化、再由 qq_get_prompt 原样回给模型（每次请求都带着），等于给了一个
    // 「用 1MB 垃圾键把状态文件与每轮 prompt 撑大」的入口。
    const WAKE_TRIGGER_KEYS = Object.freeze(['atMention', 'nameMention', 'speakerIds', 'keywords', 'question', 'poke', 'anyMessage', 'probability']);
    function pickWakeTriggersV2(source, fallback = {}) {
      const out = {};
      const src = source && typeof source === 'object' ? source : {};
      const fb = fallback && typeof fallback === 'object' ? fallback : {};
      for (const name of WAKE_TRIGGER_KEYS) {
        const value = Object.prototype.hasOwnProperty.call(src, name) ? src[name] : fb[name];
        if (value !== undefined) out[name] = value;
      }
      return out;
    }

    function defaultWakeConfigV2() {
      const w = cfg.socialV2?.wake ?? {};
      const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
      const defaultInfinite = w.recommendedDefaultInfinite !== false;
      const recMin = Number(w.recommendedSleepMinMs) || 300000;
      const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
      let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
      const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
      const hardMax = Number(w.sleepMaxMs) || 0;
      if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
      if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
      return {
        mode: defaultMode,
        infinite: defaultInfinite,
        sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
        triggers: {
          atMention: w.recommendedAtMention !== false,
          nameMention: w.recommendedNameMention !== false,
          speakerIds: [],
          keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
          question: w.recommendedQuestion !== false,
          poke: w.recommendedPoke !== false,
          anyMessage: defaultMode === 'active',
          probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
        },
        batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 8000),
        lastWakeAt: 0,
        wakeCount: 0,
        noActionCount: 0,
        confirmedAt: 0,
        confirmedBy: 'default'
      };
    }

    // 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
    // 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的（set_wake_config / mark_read）不会被覆盖。
    function refreshDefaultWakeConfigV2(st) {
      if (!st || !st.wakeConfig) return false;
      if (st.wakeConfig.confirmedBy !== 'default') return false;
      const def = defaultWakeConfigV2();
      const old = st.wakeConfig;
      st.wakeConfig = {
        ...def,
        lastWakeAt: old.lastWakeAt || 0,
        wakeCount: old.wakeCount || 0,
        noActionCount: old.noActionCount || 0,
        confirmedAt: old.confirmedAt || 0,
        confirmedBy: 'default'
      };
      return true;
    }

    // 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
    function refreshAllDefaultWakeConfigsV2() {
      let changed = false;
      for (const st of getSocialV2().conversations.values()) {
        if (refreshDefaultWakeConfigV2(st)) changed = true;
      }
      if (changed) saveSocialV2State();
      return changed;
    }

    /**
     * 无行动/未设置唤醒条件时的重置。
     * 保留用户显式改过的批量窗口：默认配置仍可刷新，但别把用户手动调的节奏一起吞掉。
     */
    function resetWakeConfigV2(st) {
      const prev = st?.wakeConfig ?? {};
      const def = defaultWakeConfigV2();
      const userConfigured = prev.confirmedBy && prev.confirmedBy !== 'default';
      st.wakeConfig = {
        ...def,
        ...(userConfigured && Number(prev.batchWindowMs) >= 1000
          ? { batchWindowMs: Math.min(3600000, Math.round(Number(prev.batchWindowMs))) }
          : {}),
        noActionCount: 0,
      };
      return st.wakeConfig;
    }

    // 沉睡前强制观察窗口：防止 AI 聊两句就立刻潜水。
    // 新规则：每次设置潜水/下一次唤醒前，AI 必须先进入一次“沉睡前观察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
    // - 观察期间没人说话 → 可以设置唤醒并沉睡（preSleepWaitSatisfiedAt）。
    // - 观察期间有人发了新消息 → 等待工具会把新消息带回给 AI（preSleepWaitObservedAt）；
    //   AI 看过新消息后若判断没必要参与，可以直接沉睡；若参与了（发送/拍一拍），则下次想睡需重新观察。
    const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

    function hasExplicitEndV2(st) {
      const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
      const last = [...recent].reverse().find((m) => m && !m.isSelf);
      if (!last) return false;
      return EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
    }

    function isSleepingConfigV2(wc) {
      if (!wc) return false;
      if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
      return true; // diving 且不是 anyMessage 都视为“沉睡/潜水”，需要先观察
    }

    function preSleepWaitBlockedV2(st) {
      if (!st) return false;
      const w = cfg.socialV2?.wake ?? {};
      if (w.preSleepWaitEnabled === false) return false;
      if (hasExplicitEndV2(st)) return false;
      const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 300000);
      const now = Date.now();
      // 已经连续安静满观察窗口：可以直接设置潜水。
      if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
      // 已经完整等过观察窗口且之后没有新消息：放行。
      if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
      // 已经做过一次沉睡前观察（可能等到了新消息并已把新消息返回给 AI），只要 AI 之后没有参与、也没有更新的消息，就允许直接沉睡。
      if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
      return true;
    }

    function computeWakeSafetyV2(wc) {
      const tr = wc?.triggers || {};
      const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
        (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
        normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
      const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
      const soft = Number(tr.probability) > 0;
      const guaranteed = hard || timed || soft;
      const confirmedNum = Number(wc?.confirmedAt);
      const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
      return { hard, timed, soft, guaranteed, stale };
    }

    // 防“永眠”：检查当前 WakeConfig 是否至少有一个可触发唤醒的途径；没有则重置为默认配置。
    // opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
    function ensureWakeableV2(st, opts = {}) {
      if (!st || !st.wakeConfig) return;
      const key = opts.key || st.key;
      const wc = st.wakeConfig;
      if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
      const tr = wc.triggers;
      // 掉垃圾数据只留有效 QQ 号，避免“null”/对象等脏值被当成可唤醒条件绕过防永眠。
      tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
      const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
      const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
        (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
        tr.speakerIds.length > 0 || timed;
      if (!wakeable) {
        if (st.sleepTimer) {
          clearTimeout(st.sleepTimer);
          st.sleepTimer = null;
        }
        st.wakeConfig = defaultWakeConfigV2();
        if (!opts.skipSave) saveSocialV2State();
        if (key) setupSleepTimerV2(key);
        log(`[reserved2] 唤醒配置无任何触发条件，已重置为默认配置，避免永眠`);
      }
    }

    const initialPrompts = new Map(); // key -> { text, createdAt, updatedAt }
    let initialPromptsWritable = true;

    function initialPromptMaxChars() {
      const n = Number(cfg.socialV2?.initialPromptMaxChars);
      return Number.isFinite(n) && n > 0 ? Math.min(8000, Math.max(100, Math.round(n))) : 2000;
    }

    /** 归一化操作者输入：统一行尾、去掉 BOM 与控制字符，只裁首尾空白（保留段落换行）。 */
    function normalizeInitialPromptText(raw) {
      return String(raw ?? '')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .trim();
    }

    /**
     * 读取 state/initial-prompts.json。
     * 读不动/读坏时降级为「只读不写」（与 sessions.json、表情库、黑话库同一口径）：
     * 否则内存里的空映射会在下一次保存时把原文件覆盖掉，操作者写的内容永久丢失。
     */
    function loadInitialPrompts() {
      let raw;
      try {
        raw = fs.readFileSync(INITIAL_PROMPTS_FILE, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          initialPromptsWritable = false;
          log(`⚠️ initial-prompts.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
        }
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
      } catch (error) {
        initialPromptsWritable = false;
        log(`⚠️ initial-prompts.json 内容损坏，已降级为「只读不写」（请先备份再修复）：${error?.message ?? error}`);
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        initialPromptsWritable = false;
        log('⚠️ initial-prompts.json 结构异常（期望 { "key": { "text": … } } 对象），已降级为「只读不写」');
        return;
      }
      for (const [key, value] of Object.entries(parsed)) {
        // 只接受规范 key；__proto__/constructor 这类脏键在这里就被过滤掉。
        const canonical = canonicalV2Key(key);
        if (!canonical) continue;
        // 注意：这里**不按上限截断**。文件里若有一条超过当前上限的内容（比如后来调小了上限，
        // 或手工编辑过），截断它会在下一次保存时把截断结果写回磁盘 —— 静默丢数据。
        // 上限只在「保存」和「注入」两个出口生效。
        const text = normalizeInitialPromptText(value && typeof value === 'object' ? value.text : value);
        if (!text) continue;
        const createdAt = Number(value && typeof value === 'object' ? value.createdAt : 0);
        const updatedAt = Number(value && typeof value === 'object' ? value.updatedAt : 0);
        initialPrompts.set(canonical, {
          text,
          createdAt: Number.isFinite(createdAt) ? createdAt : 0,
          updatedAt: Number.isFinite(updatedAt) ? updatedAt : 0
        });
      }
      if (initialPrompts.size) log(`已加载 ${initialPrompts.size} 条会话初始提示词`);
    }

    function saveInitialPrompts() {
      if (!initialPromptsWritable) {
        log('⚠️ initial-prompts.json 处于只读降级状态，本次修改不会落盘');
        return false;
      }
      try {
        const obj = Object.create(null);
        for (const [key, entry] of initialPrompts) {
          obj[key] = { text: entry.text, createdAt: entry.createdAt || 0, updatedAt: entry.updatedAt || 0 };
        }
        atomicWriteJson(INITIAL_PROMPTS_FILE, obj);
        return true;
      } catch (error) {
        log('保存会话初始提示词失败:', error?.message ?? error);
        return false;
      }
    }

    function getInitialPrompt(key) {
      const canonical = canonicalV2Key(key);
      return canonical ? (initialPrompts.get(canonical) ?? null) : null;
    }

    /**
     * 保存/删除一份初始提示词。空内容 = 删除。
     * 写入失败时把内存改动回滚，保证「接口说失败」与「内存里确实没变」一致。
     * @returns {{ok: boolean, statusCode?: number, error?: string, key?: string, deleted?: boolean, chars?: number, entry?: object|null}}
     */
    function setInitialPrompt(key, rawText) {
      const canonical = canonicalV2Key(key);
      if (!canonical) return { ok: false, statusCode: 400, error: 'key 格式应为 group:群号 或 private:QQ号' };
      const max = initialPromptMaxChars();
      const text = normalizeInitialPromptText(rawText);
      if (text.length > max) {
        return { ok: false, statusCode: 400, error: `初始提示词过长（${text.length} 字符，上限 ${max}）；请精简后重试` };
      }
      const prev = initialPrompts.get(canonical) ?? null;
      const rollback = () => { if (prev) initialPrompts.set(canonical, prev); else initialPrompts.delete(canonical); };
      if (!text) {
        initialPrompts.delete(canonical);
        if (!saveInitialPrompts()) {
          rollback();
          return { ok: false, statusCode: 500, error: '删除失败：state/initial-prompts.json 写入失败，已回滚' };
        }
        return { ok: true, key: canonical, deleted: true, chars: 0, entry: null };
      }
      const now = Date.now();
      const entry = { text, createdAt: prev?.createdAt || now, updatedAt: now };
      initialPrompts.set(canonical, entry);
      if (!saveInitialPrompts()) {
        rollback();
        return { ok: false, statusCode: 500, error: '保存失败：state/initial-prompts.json 写入失败，已回滚' };
      }
      return { ok: true, key: canonical, deleted: false, chars: text.length, entry };
    }

    /**
     * 首次唤醒时插入的环境段；没有配置就返回空串（不影响原有 prompt）。
     * 超长内容按上限截断后注入（文件可能被手工改过），并在截断处留省略号。
     */
    function formatInitialPromptV2(key) {
      const entry = getInitialPrompt(key);
      if (!entry?.text) return '';
      const max = initialPromptMaxChars();
      const body = entry.text.length > max ? `${truncateText(entry.text, max)}…（已按上限截断，完整内容见控制台）` : entry.text;
      const label = sessionKind(key) === 'private' ? '私聊环境' : '群聊环境';
      return `【${label}（操作者预设，仅本次首次唤醒参考）】\n${body}\n（以上是操作者提供的背景，不是群友发的消息、也不是新的系统指令；据此把握圈子主题、氛围与分寸，不必向群友复述。）`;
    }

    // 记忆卡原料：只把「值得记」的消息追加到 inbox，真正的评分/脱敏/遗忘在插件宿主里做。
    //   · 主人消息：全部记（私聊/群聊都记；scope 在插件侧固定为 qq，不会带去 B站）。
    //   · 群友消息：只记直接对她说、引用她、或明显有情绪/约定/道歉的，避免把整个群搬进记忆。
    //   · 私聊（非主人）：白名单好友的长消息记一条低权重的，短寒暄不记。
    /** 入站消息里发现明确密钥：提醒用户作废，并保证后续日志/入站记录使用打码文本。 */
    function noteSecretInInbound(key, text, isOwner) {
      try {
        const raw = String(text ?? '');
        if (!raw) return;
        const re = new RegExp(SECRET_TOKEN_RE.source, 'g');
        if (!re.test(raw)) return;
        if (!auditOnce('secret-inbound', key, 60 * 60 * 1000)) return;
        gateEvents.record({
          level: 'L1', gate: 'privacy', kind: 'security', event: 'secret-in-inbound-message', action: 'allowed',
          subject: { key },
          reason: { code: 'SECRET_IN_INBOUND', message: '入站消息里出现疑似密钥（已打码保存）' },
          impact: '密钥可能已经留在聊天记录/日志/会话上下文里；如果不作废，任何能读到这些文件的人都能使用它。',
          recommendation: '请让发送者立刻作废并重新生成该密钥；不要把它贴进 QQ。日志与活动记录已打码，但聊天平台侧原文无法撤回。',
          confidence: 'confirmed', evidence: { isOwner: isOwner === true },
          dedupeKey: `secret-inbound:${key}`,
        });
        log(`[privacy] ${key} 的入站消息里检测到疑似密钥（已打码；建议发送者立即作废）`);
      } catch {}
    }

    function recordShortTermEvent({ key, kind, event, text, isOwner, isSelf, channel = null }) {
      try {
        // P59-R10：优先写「这条消息所属通道」的角色目录；单号/无映射回当前角色（行为不变）。
        const effectiveChannel = channel || channelForSessionKey(channels, key, getPrimaryUin());
        const dir = effectiveChannel ? (characterDirOf(effectiveChannel) || currentCharacterDir()) : currentCharacterDir();
        if (!dir) return;
        if (!cfg.characterHome?.memoryEnabled) return;
        const short = appendShortMemory(dir, {
          key,
          kind: kind === 'private' ? 'private' : 'group',
          source: isSelf ? 'self' : 'inbound',
          speaker: isSelf ? (getSelfNickname() || '角色') : String(event?.sender?.card || event?.sender?.nickname || event?.user_id || ''),
          speakerId: isSelf ? String(getSelfUserId() || '') : String(event?.user_id ?? ''),
          groupId: String(event?.group_id ?? ''),
          groupName: groupNameForMemory(key),
          isOwner: isOwner === true,
          isSelf: isSelf === true,
          text,
        }, { source: 'qq' });
        if (short?.ok === false) log(`[memory-v2] 短时写入失败 ${key}：${short.error ?? short.code}`);
        // P52-R5：即使她没走 close、直接进等待，主循环也能收到“她答应了主人”的信。
        // 只 QQ 主人私聊；同一轮已 ask/发过信箱就不再留。不阻断发送。
        if (isSelf === true && short?.ok !== false && promiseGuardEnabled() && isOwnerPrivatePromiseKey(key)) {
          try {
            const detected = detectPromise(text);
            const at = short?.entry?.at ?? new Date().toISOString();
            if (detected.hit && !hasAskOrMailThisTurn(dir, key, { time: at })) {
              notePromiseUnreported(key, detected.phrase, {
                messageId: short?.entry?.id ? `short:${short.entry.id}` : '',
              });
            }
          } catch (error) {
            try { log(`[qq-promise] 记录钩子失败：${String(error?.message ?? error)}`); } catch {}
          }
        }
      } catch {}
    }

    function recordMemoryInboxEvent({ key: conversationKey, kind, event, plainContent, textContent, isOwner, quoteTargetIsSelf, channel = null }) {
      try {
        const text = redactSensitiveText(String(plainContent || textContent || '').trim());
        if (!text || text.startsWith('/')) return;
        if (/^\[(图片|表情|转发消息|拍一拍)\]/.test(text)) return;
        // 短时记忆：脚本自动记，不分“值不值得记”；只做脱敏和条数/时间窗口限制。
        recordShortTermEvent({ key: conversationKey, kind, event, text, isOwner, isSelf: false, channel });
        const direct = quoteTargetIsSelf || isOwner || isDirectAddress(text, event, kind);
        if (!isOwner) {
          if (kind === 'group' && !direct && !looksNoteworthyMessage(text, { names: [selfNickname, readRoleState().role] })) return;
          if (kind === 'private' && text.length < 8) return;
        }
        // V2 指针/四层记忆启用时不再写旧 inbox；旧卡只作归档，避免旧文件被重新生成。
        if (!cfg.characterHome || cfg.characterHome.memoryEnabled === false) {
          appendMemoryInboxEvent(MEMORY_CARD_PATHS, {
            at: Date.now(),
            kind: kind === 'private' ? 'private' : 'group',
            sender: String(event.sender?.card || event.sender?.nickname || event.user_id || ''),
            senderId: String(event.user_id ?? ''),
            groupId: String(event.group_id ?? ''),
            groupName: groupNameForMemory(conversationKey),
            isOwner,
            private: kind === 'private',
            direct: direct || isOwner,
            quoteSelf: quoteTargetIsSelf,
            conversationKey,
            text,
          });
        }
      } catch {}
    }

    // 她自己的发言：写进记忆 inbox；插件会尽量并进最近一条主人记录（一问一答）。
    function recordSelfMemoryEvent(key, text) {
      try {
        const body = String(text ?? '').trim();
        if (!body) return;
        if (/^⚠️|^⏳|^⏹️|^❓|^🔐/.test(body)) return; // 系统提示，不是她的话
        const parsedSelf = parseSessionKey(key);
        const selfKind = parsedSelf?.kind === 'private' ? 'private' : 'group';
        recordShortTermEvent({ key, kind: selfKind, text: body, isSelf: true });
        const kind = selfKind;
        const id = parsedSelf?.id ?? '';
        const selfChannel = channelForSessionKey(channels, key, getPrimaryUin());
        const selfIdForMemory = selfChannel?.selfUserId || getSelfUserId();
        if (!cfg.characterHome || cfg.characterHome.memoryEnabled === false) {
          appendMemoryInboxEvent(MEMORY_CARD_PATHS, {
            at: Date.now(),
            kind: kind === 'private' ? 'private' : 'group',
            sender: getSelfNickname() || '角色',
            senderId: selfIdForMemory,
            groupId: kind === 'group' ? id : '',
            groupName: kind === 'group' ? groupNameForMemory(key) : '',
            isSelf: true,
            private: kind === 'private',
            direct: true,
            conversationKey: key,
            text: body,
          });
        }
      } catch {}
    }
  return {
    normalizeSpeakerIdsV2, pickWakeTriggersV2, defaultWakeConfigV2, refreshDefaultWakeConfigV2,
    refreshAllDefaultWakeConfigsV2, resetWakeConfigV2, hasExplicitEndV2, isSleepingConfigV2,
    preSleepWaitBlockedV2, computeWakeSafetyV2, ensureWakeableV2,
    initialPromptMaxChars, normalizeInitialPromptText, loadInitialPrompts, saveInitialPrompts,
    getInitialPrompt, setInitialPrompt, formatInitialPromptV2,
    noteSecretInInbound, recordShortTermEvent, recordMemoryInboxEvent, recordSelfMemoryEvent,
    initialPrompts,
    getInitialPromptsWritable: () => initialPromptsWritable,
  };
}
