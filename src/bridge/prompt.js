/**
 * @file src/bridge/prompt.js
 * @role DSH prompt 串行投递 / 社交状态机 / 摘要投喂
 * @exports createPromptService
 */
import { isLifeSleeping } from '../life-gate.js';
import { readCurrentCharacter as readStoredCurrentCharacter } from '../character-persona.js';
import { pendingAccessLines, pendingOwnerRequests } from '../memory-access.js';
import { renderHandoffBlock } from '../subsystems/handoff.js';
import { buildQqCommandAnchor, buildQqSteerEvent } from './qq-steer.js';
import { PROMPT_SEGMENTS, readPromptModules, readLanguageModeDefaults } from '../prompt-modules.js';
import { LANGUAGE_MODES, LANGUAGE_AUDIENCES } from '../language-modes.js';
import { localTimeBlock, resolveTimezone } from '../local-time.js';
import { isOwnerPrivateKey, normalizeKernelConfig } from '../subsystems/config.js';
import { appendSubsystemAudit } from '../subsystems/state.js';
import { renderRecentMemorySections } from '../memory-digest.js';
import { normalizeRecentWindowConfig } from '../memory-window.js';
// P74-S7 R20：QQ 面按角色 × 本地自然日一次完整手册；同日后续/新会话走精简续接。
import { dailyManualDue, markDailyManual, buildDailyManualHash, dailyPromptEnabled } from '../prompt-daily.js';
import { renderWorkLedgerBlock } from '../work-ledger.js';

/**
 * P52-R3：同会话后续唤醒是否走短续聊。
 * 与 bridge 的 session 持久化配合：priorSessionId === sessionId 才续聊；
 * 首轮/新会话/交接/pendingAccess/pendingOwner 都回完整框架。
 */
export function shouldUseContinuationPrompt({
  wakeReason = '', priorSessionId = '', sessionId = '',
  continuationPrompt = true, hasPendingAccess = false, hasPendingOwner = false,
} = {}) {
  return Boolean(
    wakeReason
    && priorSessionId
    && priorSessionId === sessionId
    && continuationPrompt !== false
    && hasPendingAccess !== true
    && hasPendingOwner !== true
  );
}

// P74-R8：life=sleeping 时 QQ 唤醒/投递一律不投 DSH prompt（只读 life.json；缺失/损坏=awake）。
function lifeSleepingNowForPrompt() { try { const c = readStoredCurrentCharacter(); return Boolean(c?.dir) && isLifeSleeping(c.dir); } catch { return false; } }
export function createPromptService(deps) {
  const { getCfg, getCurrentMode, getDshReady, getSocialV2, getSocialV2State, getPromptQueues, getQueued, isSessionAllowedInCurrentMode, pendingWakeKeys, disarmPendingWakeLease, ensureSession, enqueueForRetry, buildWakePromptV2, buildContinuationPromptV2, buildWakeSnapshotV2, wakeFoldedNoticeV2, noteModelMessagesV2, canonicalV2Key, isCurrentSession, sessionWakeIds, sessionCharacterIds, getLastWakePromptMeta, contextTelemetry, resolveMediaList, withAlignmentContext, api, sendToQQ, shouldAuditKey, SENSITIVE_RE, log, readCurrentCharacter, characterDirForKey = null, characterIdForKey = null, QUEUE_MAX, getState, prepareQqHandoff, clearQqHandoff } = deps;
  // NF-12：关键工厂运行时 fail-fast（静态门禁漏登记时的最后一道闸）。
  for (const [name, value] of Object.entries({ getCfg, getSocialV2, getState, api, sendToQQ, log })) {
    if (!value) throw new Error(`createPromptService: 缺少关键依赖 ${name}`);
  }
  const cfg = getCfg();
  let telemetryWakeSeq = 0;

  /**
   * P45-R4：owner private steer / 命令 prompt 的三锚点。
   * 读当前角色覆盖；主人关掉的 qq-checklist/qq-expression 不硬塞回来。
   */
  function qqOwnerAnchors(characterDir) {
    const fallback = (id) => {
      const def = PROMPT_SEGMENTS.find((item) => item.id === id);
      return String(def?.factoryBody ?? '');
    };
    let store = null;
    try { store = readPromptModules(characterDir); } catch {}
    const body = (id) => {
      const layout = Array.isArray(store?.layout?.qq) ? store.layout.qq : [];
      if (layout.length && !layout.includes(id)) return '';
      return String(store?.segments?.[id]?.body || fallback(id));
    };
    let language = '按当前语言模式；对主人，不汇报数据。';
    try {
      const defaults = readLanguageModeDefaults(characterDir);
      const modeId = String(defaults?.qq || 'scene');
      const mode = LANGUAGE_MODES.find((item) => item.id === modeId) || LANGUAGE_MODES[2];
      const audience = LANGUAGE_AUDIENCES.find((item) => item.id === 'owner') || LANGUAGE_AUDIENCES[0];
      language = `${String(mode?.name || '场景').replace(/模式$/, '')}（对${audience?.label || '主人'}）`;
    } catch {}
    return {
      checklist: body('qq-checklist'),
      language,
      expression: body('qq-expression'),
    };
  }

  function isSteerUnavailable(accepted) {
    const error = accepted?.result?.error;
    const text = `${error?.code ?? ''} ${error?.message ?? ''}`.toLowerCase();
    return /steer|busy|unavailable/.test(text);
  }

  function auditSteerFallback(key, code) {
    try {
      const dir = typeof characterDirForKey === 'function' ? characterDirForKey(key) : (readCurrentCharacter?.()?.dir || '');
      appendSubsystemAudit(dir, { action: 'qq-steer-fallback', by: 'bridge', key, code: String(code ?? '').slice(0, 80) });
    } catch {}
  }

  async function deliverPromptNow(key, promptText, opts = {}) {
  if (lifeSleepingNowForPrompt()) return { ok: true, skipped: 'sleep', deferred: true, code: 'LIFE_SLEEPING' };
    const currentMode = getCurrentMode();
    const socialV2 = getSocialV2();
    const dshReady = getDshReady();
    const queued = getQueued();
    const cfgNow = getCfg();
    const ownerPrivate = isOwnerPrivateKey(key, cfgNow);
    // R4：QQ steer 只对 owner private 生效；群聊/别人私聊保持旧 queue。
    const ownerSteer = ownerPrivate && normalizeKernelConfig(cfgNow.kernel).steerQq === true;
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    // P39-R7：先处理 QQ 到线交接/提醒，再取 priorSessionId（交接后应走完整唤醒）。
    const qqCtx = typeof prepareQqHandoff === 'function' ? await prepareQqHandoff(key) : null;
    const priorSessionId = String(getState().sessions?.[key] ?? '');
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    // P2：同一 QQ 会话的后续唤醒只发短续聊块；首条唤醒/会话重建才发完整框架。
    // DSH 会话已保留 system prompt 与上一轮上下文；continuationPrompt=false 可回退旧行为。
    // P26：有待读授权/待主人审批的申请时强制完整唤醒，否则续聊块看不到授权和审批提示。
    const accessDir = (() => {
      try {
        return typeof characterDirForKey === 'function'
          ? String(characterDirForKey(key) || '').trim()
          : (readCurrentCharacter()?.dir || '');
      } catch { return ''; }
    })();
    const hasPendingAccess = Boolean(accessDir) && pendingAccessLines(accessDir, key, { now: Date.now() }).length > 0;
    const ownerQQForAccess = String(cfg.ownerQQ ?? '').trim();
    const isOwnerKey = isOwnerPrivateKey(key, cfg);
    const hasPendingOwner = Boolean(accessDir && isOwnerKey)
      && pendingOwnerRequests(accessDir, { now: Date.now() }).length > 0;
    const dailyEnabled = dailyPromptEnabled(cfgNow) && Boolean(accessDir);
    const dailyGate = dailyEnabled
      ? dailyManualDue({ characterDir: accessDir, surface: 'qq', now: Date.now(), config: cfgNow })
      : { enabled: false, due: false };
    const dailyManual = Boolean(dailyGate.enabled && dailyGate.due);
    const legacyContinuing = shouldUseContinuationPrompt({
      wakeReason: opts.wakeReason,
      priorSessionId,
      sessionId,
      continuationPrompt: cfg.socialV2?.continuationPrompt,
      hasPendingAccess,
      hasPendingOwner,
    });
    // 审核/审批有具体待办时仍走完整信息块；否则每日手册只投一次，同日一律精简续接（含新会话）。
    const continuing = dailyEnabled
      ? (!dailyManual && !hasPendingAccess && !hasPendingOwner)
      : legacyContinuing;
    const steerSameSession = ownerSteer && priorSessionId === sessionId && continuing;
    // P52-R4：只有主人私聊的续聊/插话带最近记忆（≤500）；群聊/普通私聊/首轮完整唤醒都不加。
    // P58-R7：QQ 面固定用「窄」窗（默认 300 字 / 6 轮，可用 characterHome.memory.recent 改）。
    const recentBlock = (() => {
      if (!continuing || !ownerPrivate) return '';
      const dir = accessDir || (() => {
        try {
          return typeof characterDirForKey === 'function'
            ? String(characterDirForKey(key) || '').trim()
            : (readCurrentCharacter()?.dir || '');
        } catch { return ''; }
      })();
      if (!dir) return '';
      const narrow = normalizeRecentWindowConfig(cfgNow);
      try {
        return renderRecentMemorySections(dir, {
          // P74-R3：QQ 私聊（含主人本人的管理员私聊）默认只读本会话自己的最近记忆，不再带 console/B站“别处”。
          mode: 'qq', platform: 'qq', key,
          ownerQQ: String(cfgNow.ownerQQ ?? '').trim(),
          limitChars: narrow.narrowLimitChars, maxRounds: narrow.narrowMaxRounds,
        }).text;
      } catch { return ''; }
    })();
    // 子系统派单（home_command dispatch）不是 QQ 唤醒，没有 buildWakePromptV2
    // 注入令牌；但 QQ 侧的发送/状态工具都必须带【会话令牌】。在这里补，
    // 且必须在 ensureSession 之后取 token（新会话可能刚轮换过）。
    if (opts.includeAgentToken) {
      const token = String(getSocialV2State(key)?.agentToken ?? '').trim();
      if (token) {
        promptText = `【会话令牌】${token}（调用二代状态/发送工具时请在参数中带上此令牌）\n\n${promptText}`;
      }
      // P45-R4：主循环派给 owner private 的命令 prompt 以前像汇报；前置三锚点。
      // 只认 includeAgentToken 且没有 wakeReason 的派单路径，不改命令内容/回写协议。
      if (ownerPrivate) {
        promptText = `${buildQqCommandAnchor(qqOwnerAnchors(accessDir))}\n\n${promptText}`;
      }
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    if (opts.wakeReason) {
      if (wakeBlocked()) return skipWake();
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      // v3：快照/折叠/历史提示作为提示词段传入，和唤醒正文一起按 layout 排序。
      wakeSnapshot = buildWakeSnapshotV2(key);
      const blocks = { snapshotBlock: '', foldedBlock: '', historyBlock: '', recentBlock };
      if (wakeSnapshot) {
        blocks.snapshotBlock = `【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n以上消息已提供，无需重复查询；partial=true 时用 qq_get_context_snapshot(afterSeq=readThroughSeq, include=["unread"]) 继续读取。先处理当前消息；回复前如需确认后续补充，用 qq_wait_for_messages(purpose="reply") 补足短静默，已安静够久会立即返回，不要先长等。收尾只确认你已处理的 readThroughSeq（本地 seq，非 QQ messageId），传给 qq_mark_read 或 qq_set_wake_config 的 throughSeq；新到消息留待处理。`;
        // 2026-10-26：快照只装最近的一窗；更早的未读被折叠了（folded）。必须讲清楚"别回去逐条回"，
        // 否则模型看到 partial 就以为要先补读老消息 —— 那正是"一被叫到先回老远的消息"的来源。
        blocks.foldedBlock = wakeFoldedNoticeV2(wakeSnapshot.folded);
        const hasHistory = [...(wakeSnapshot.messages ?? []), ...(wakeSnapshot.recent ?? [])]
          .some((message) => message && message.history === true);
        if (hasHistory) {
          blocks.historyBlock = '其中 history=true 的是上线补看的历史消息（离线期间发生），只用于补上下文；不要逐条回复旧消息，也不要当成刚刚发生。';
        }
      }
      // P45-R4：owner private 继续用 steer 短事件块（≤1000 字）；群聊/首轮完整唤醒不变。
      promptText = steerSameSession
        ? buildQqSteerEvent({
          timeLine: localTimeBlock(Date.now(), resolveTimezone(cfgNow)),
          reason: opts.wakeReason,
          snapshot: wakeSnapshot,
          recentBlock,
          ...qqOwnerAnchors(accessDir),
        })
        : continuing
          ? buildContinuationPromptV2(key, opts.wakeReason, blocks)
          : buildWakePromptV2(key, dailyManual ? 'bootstrap' : opts.wakeReason, blocks);
      if (steerSameSession) log(`[qq-steer] 主人私聊插话 ${key}（${opts.wakeReason}，${promptText.length} 字）`);
      else if (continuing) log(`[qq] 续聊短提示词 ${key}（${opts.wakeReason}，${promptText.length} 字）`);
    }
    if (qqCtx?.summary) {
      promptText = `${renderHandoffBlock({
        summary: qqCtx.summary,
        at: new Date().toISOString(),
        fromSession: qqCtx.fromSession,
        by: 'qq',
      })}\n\n${promptText}`;
    } else if (qqCtx?.nudge) {
      promptText = `${qqCtx.nudge}\n\n${promptText}`;
    }
    if (opts.wakeReason && accessDir) {
      const ledgerBlock = renderWorkLedgerBlock(accessDir, key, { maxChars: 420 });
      if (ledgerBlock) promptText = `${promptText}\n\n${ledgerBlock}`;
    }
    if (opts.wakeReason) {
      telemetryWakeSeq += 1;
      const telemetryWakeId = `w_${Date.now()}_${telemetryWakeSeq}`;
      sessionWakeIds.set(sessionId, telemetryWakeId);
      const characterId = (() => {
        try {
          if (typeof characterIdForKey === 'function') return String(characterIdForKey(key) || '');
          return readCurrentCharacter()?.id || '';
        } catch { return ''; }
      })();
      sessionCharacterIds.set(sessionId, characterId);
      try {
        contextTelemetry.wake({
          wakeId: telemetryWakeId,
          key,
          sessionId,
          characterId,
          reason: opts.wakeReason,
          promptChars: promptText.length,
          layers: {
            ...(getLastWakePromptMeta() ?? {}),
            prompt: promptText.length,
            snapshot: wakeSnapshot ? JSON.stringify(wakeSnapshot).length : 0,
            media: Array.isArray(opts.media) ? opts.media.length : 0,
            unreadCount: Array.isArray(wakeState?.unread) ? wakeState.unread.length : 0,
            historyCount: Array.isArray(wakeState?.unread) ? wakeState.unread.filter((m) => m?.history).length : 0,
            ownerCount: Array.isArray(wakeState?.unread) ? wakeState.unread.filter((m) => m?.isOwner).length : 0,
            unreadMediaCount: Array.isArray(wakeState?.unread) ? wakeState.unread.filter((m) => m?.hasMedia).length : 0,
            recentCount: Array.isArray(wakeState?.recentMessages) ? wakeState.recentMessages.length : 0,
            oldestUnreadAgeMs: Array.isArray(wakeState?.unread) && wakeState.unread.length
              ? Math.max(0, Date.now() - Math.min(...wakeState.unread.map((m) => Number(m?.time) || Date.now())))
              : 0,
          },
        });
      } catch {}
    }
    let content = [{ type: 'text', text: withAlignmentContext(key, promptText) }];
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const imageParts = await resolveMediaList(opts.media);
      content = [{ type: 'text', text: withAlignmentContext(key, promptText) }, ...imageParts];
    }
    // P45-R4：owner private + steerQq 用 steer；steer 不可用回退 queue 一次，消息不丢。
    const steerMode = ownerSteer && continuing;
    const promptMode = steerMode ? 'steer' : (opts.mode === 'steer' ? 'steer' : 'queue');
    let effectiveMode = promptMode;
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: promptMode, content });
    } catch (error) {
      const errText = String(error?.message ?? error);
      if (!steerMode || !/steer|busy|unavailable/i.test(errText)) {
        throw error;
      }
      auditSteerFallback(key, errText);
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
      effectiveMode = 'queue';
    }
    if (!accepted.result.ok && steerMode && isSteerUnavailable(accepted)) {
      auditSteerFallback(key, accepted.result.error?.code || 'steer-unavailable');
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
      effectiveMode = 'queue';
    }
    const acceptedAt = Date.now();
    if (!accepted.result.ok) {
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      if (!opts.silent) await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}`);
      return { ok: false, error: safeErrText };
    }
    if (dailyManual && accessDir && isCurrentSession(key, sessionId)) {
      try {
        markDailyManual({
          characterDir: accessDir, surface: 'qq', sessionId,
          hash: buildDailyManualHash(promptText), now: acceptedAt, config: cfgNow,
        });
      } catch {}
    }
    if (qqCtx?.summary) clearQqHandoff?.(key);
    if (wakeSnapshot && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent]);
    }
    if (accepted.result.value.command?.text && !opts.silent) {
      // 旧 chat/reserved 会把斜杠命令的文本直接回发到 QQ；reserved2 协议下模型自己用发送工具，
      // 这里不再自动转发（R4 删掉 `currentMode !== 'reserved2'` 这个恒假分支后保持原行为）。
      log(`[reserved2] 命令文本不自动转发 (${key}): ${String(accepted.result.value.command.text).slice(0, 80)}`);
    }
    // sessionId 给「目的机制」收回合回执用；accepted/claimed 分开：accepted 只代表入队，
    // claimed 要等 DSH 的 agent/inbox/claimed 才能填（桥接侧先留 0）。
    return { ok: true, sessionId, installedAt: acceptedAt, acceptedAt, claimedAt: 0, mode: effectiveMode };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  function deliverPrompt(key, promptText, opts = {}) {
  if (lifeSleepingNowForPrompt()) return Promise.resolve({ ok: true, skipped: 'sleep', deferred: true, code: 'LIFE_SLEEPING' });
    const promptQueues = getPromptQueues();
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(key);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(key, entry);
      }
      entry.queue.push({ promptText, opts, resolve, reject, enqueuedAt: Date.now() });
      processPromptQueue(key);
    });
  }

  async function processPromptQueue(key) {
    const promptQueues = getPromptQueues();
    const entry = promptQueues.get(key);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(key);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(key) === entry) {
        if (entry.queue.length) processPromptQueue(key);
        else promptQueues.delete(key);
      }
    }
  }

  return { deliverPromptNow, deliverPrompt, processPromptQueue };
}
