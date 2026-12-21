/**
 * @file src/bridge/turn.js
 * @role DSH 事件流与回合状态机：track / guard / pumpMux
 * @exports createTurnService
 * @note cfg 每次 pumpMux 取当前值；currentMode 必须**每帧**重读（pumpMux 是进程级循环，
 *       模式切换不会重进；长期捕获旧值会让 reserved2/chat 的转发与计数全部错位）。
 *       其余状态表由 bridge 共享注入。
 */
import { errorText } from '../error-text.js';
import { sessionKind } from '../qq-key.js';
import {
  MALFORMED_RETRY_MAX, isMalformedToolCallError, canRetryMalformed, noteMalformedRetry, buildMalformedRetryPrompt,
} from './malformed-retry.js';

export function isFailedTurnReason(kind) {
  return kind === 'error' || kind === 'aborted';
}

export function createTurnService(deps) {
  const { collectors, v2TurnStartAt, v2TurnActivityAt = null, turnLeaseNoted, toolCallNames, pendingSendToolCalls, sendToolSucceededSessions, turnGuard, gateEvents, bridgeDailyUsage, bridgeBudgetLimits, evaluateBudget, api, recordSessionSnapshot, recordSessionUsage, reverse, sessionWakeIds, sessionCharacterIds, contextTelemetry, isCurrentSession, createTurnCollector, sanitizeToolArgs, appendToolLog, isSendToolName, getSocialV2State, resetWakeConfigV2, saveSocialV2State, isSilentMarker, SILENT_MARKER, silentTurns, SILENT_TURN_TIMEOUT_MS, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount, ensureWakeableV2, armPendingWakeLease, disarmPendingWakeLease, clearAllPendingWakeLeases, deliverPrompt, buildWakeReminderPromptV2, replayPendingWakeReasonsV2, sendToQQ, appendActivity, mdToPlain, log, shouldAuditKey, SENSITIVE_RE, KNOWN_AGENT_TOKENS, registerPending, cancelPendingEntry, activeWaits, getCfg, getCurrentMode, sleep, noteGateToolCall = null } = deps;
  for (const [name, value] of Object.entries({ collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames, pendingSendToolCalls, sendToolSucceededSessions, turnGuard, gateEvents, bridgeDailyUsage, bridgeBudgetLimits, evaluateBudget, api, recordSessionSnapshot, recordSessionUsage, reverse, sessionWakeIds, sessionCharacterIds, contextTelemetry, isCurrentSession, createTurnCollector, sanitizeToolArgs, appendToolLog, isSendToolName, getSocialV2State, resetWakeConfigV2, saveSocialV2State, isSilentMarker, SILENT_MARKER, silentTurns, SILENT_TURN_TIMEOUT_MS, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount, ensureWakeableV2, armPendingWakeLease, disarmPendingWakeLease, clearAllPendingWakeLeases, deliverPrompt, buildWakeReminderPromptV2, replayPendingWakeReasonsV2, sendToQQ, appendActivity, mdToPlain, log, shouldAuditKey, SENSITIVE_RE, KNOWN_AGENT_TOKENS, registerPending, cancelPendingEntry, activeWaits, getCfg, getCurrentMode, sleep })) {
    if (!value) throw new Error(`createTurnService: 缺少依赖 ${name}`);
  }

  // P23：工具参数 JSON 坏掉（MALFORMED_RESPONSE）的私聊自动重试计数；窗口内最多 2 次。
  const malformedRetryStates = new Map();

  function trackTurnEvent(sessionId, event) {
    let collector = collectors.get(sessionId);
    if (!collector && event?.type === 'turn/start') {
      collector = createTurnCollector();
      collectors.set(sessionId, collector);
    }
    const ended = collector ? collector.push(event) : null;
    if (ended) {
      // 回合正常收尾：collector 立刻释放。v2TurnStartAt 留给调用方（无行动判定要用它），
      // 调用方在 `if (ended)` 分支里用完再删。
      collectors.delete(sessionId);
    } else if (event?.type === 'turn/end' && (!collector || collector.size?.() === 0)) {
      collectors.delete(sessionId);
      v2TurnStartAt.delete(sessionId);
      v2TurnActivityAt?.delete?.(sessionId);
      turnLeaseNoted.delete(sessionId);
    }
    return { collector, ended };
  }

  // ── 回合安全控制器（L3 止血）─────────────────────────────────────────────
  // 只做三件事：步数、同一工具错误重复、回合内每日额度。
  // 单轮费用上限还没接价格表；先不做“看起来有、实际不准”的假上限。
  let lastTurnBudgetProbeAt = 0;

  function turnBudgetHits() {
    if (Date.now() - lastTurnBudgetProbeAt < 5000) return [];
    lastTurnBudgetProbeAt = Date.now();
    try {
      const usage = bridgeDailyUsage();
      const limits = bridgeBudgetLimits();
      const result = evaluateBudget(usage, limits, { scopes: ['qq', 'total'] });
      return result.blocked ? result.hits ?? [] : [];
    } catch (error) {
      log('[turn-guard] 额度检查失败：', String(error?.message ?? error).slice(0, 160));
      return [];
    }
  }

  function recordTurnStop(sessionId, key, stop) {
    if (!stop) return;
    const code = String(stop.code ?? 'TURN_ABORTED');
    const kind = code === 'TURN_BUDGET_EXHAUSTED' ? 'cost' : 'fault';
    const impact = code === 'TURN_BUDGET_EXHAUSTED'
      ? '回合进行中每日额度已耗尽；继续调用会继续产生费用。'
      : code === 'TURN_REPEATED_TOOL_ERROR'
        ? '同一工具和错误反复出现，模型可能陷入重试循环；本轮已停止。'
        : '单轮工具步数超过上限，任务可能已失控；本轮已停止。';
    const settingPath = '更新与关于 → 高级参数 → 单轮保护';
    gateEvents.record({
      gate: 'turn-guard',
      kind,
      event: code,
      action: 'stopped',
      subject: { session: sessionId, key },
      reason: { code, message: stop.reason },
      impact,
      recommendation: `到「${settingPath}」调整上限；修好后回复「继续」再开新回合。`,
      confidence: 'confirmed',
      dedupeKey: `turn-guard:${code}:${sessionId}`,
      evidence: { ...(stop.evidence ?? {}), path: settingPath, tab: 'about' },
    });
    log(`⛔ 回合止血 ${key || sessionId}：${stop.reason}`);
    // 先排通知再取消：取消后会话队列可能被拆，通知会丢。
    if (key) {
      const notice = `【GENZAI】本轮已停止，避免继续消耗：${stop.reason}。设置：${settingPath}；修好后回复「继续」可开新回合。`;
      void sendToQQ(key, notice).catch((error) => {
        log(`⚠️ 回合止血通知发送失败 ${key}：${errorText(error, '未知错误', 300)}`);
      });
    }
    void (async () => {
      try { await api.cancelTurn(sessionId); }
      catch (error) { log(`⚠️ 取消回合失败 ${key || sessionId}：${errorText(error, '未知错误', 300)}`); }
    })();
  }

  /** 处理一条会话事件；返回 true 表示本回合已停止，调用方应跳过后续处理。 */
  function guardTurnEvent(sessionId, key, event) {
    if (!sessionId || !key) return false;
    const type = event?.type;
    if (type === 'turn/start') {
      turnGuard.begin(sessionId, key);
      return false;
    }
    if (type === 'turn/end') {
      turnGuard.end(sessionId);
      return false;
    }

    const state = turnGuard.get(sessionId);
    if (!state) return false;

    let stop = null;
    if (type === 'tool/call') {
      stop = turnGuard.noteStep(sessionId);
    } else if (type === 'tool/result') {
      const callId = event.data?.message?.source?.callId;
      const toolName = callId != null ? (toolCallNames.get(sessionId)?.get(String(callId)) ?? '') : '';
      const resultBlock = event.data?.message?.content?.[0];
      const resultError = event.data?.message?.isError === true || resultBlock?.isError === true;
      if (resultError) {
        const toolErrorText = errorText(
          resultBlock?.text ?? resultBlock?.error ?? event.data?.message?.error,
          '工具返回了错误，但没有可读信息',
          400,
        );
        stop = turnGuard.noteToolError(sessionId, toolName, toolErrorText);
      }
    }
    if (!stop && (type === 'assistant/message' || type === 'tool/result')) {
      const hits = turnBudgetHits();
      if (hits.length) stop = turnGuard.noteBudgetExhausted(sessionId, hits);
    }
    if (stop) {
      recordTurnStop(sessionId, key, stop);
      return true;
    }
    return false;
  }

  async function pumpMux() {
    const cfg = getCfg();
    // 事件流重连退避：DSH 侧流被立刻关闭时（例如版本不兼容，见 issue #34），
    // 固定 3 秒重连会以每分钟 20 行的速度刷屏，真正有用的错误反而被淹没。
    let retryMs = 3000;
    let failureStreak = 0;
    let snapshotNoticeLogged = false;
    for (;;) {
      let framesThisStream = 0;
      try {
        log('连接 DSH 事件流…');
        const stream = api.events.mux({});
        if (api.eventTransport === 'snapshot' && !snapshotNoticeLogged) {
          snapshotNoticeLogged = true;
          log('⚠️ 宿主没有 /api/remote.mux，已降级为 /api/events 快照轮询：事件最多延迟约 1.5 秒；审批/提问若不在快照里仍可能收不到。');
        }
        for await (const envelope of stream) {
          framesThisStream += 1;
          const frame = envelope.payload;
          // 每帧读一次模式：pumpMux 只在流断开时重进，模式切换不会重启事件流。
          // 用 pumpMux 入口捕获的旧值会让 reserved2/chat 判定永久过期（H-3）。
          const modeNow = getCurrentMode();
          // 会话开场快照：只喂 token 账本。它含**历史** turn/end，绝不能让它们走
          // session/event 通道 —— 否则桥接会把早已结束的回合当成新回合去发 QQ 回复。
          if (frame.type === 'session/snapshot') {
            recordSessionSnapshot(frame.sessionId, frame.snapshot);
            continue;
          }
          if (frame.type === 'session/event') {
            // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
            // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
            recordSessionUsage(frame.sessionId, frame.event);
            const key = reverse.get(frame.sessionId);
            if (key) {
              try {
                const wakeId = sessionWakeIds.get(frame.sessionId) ?? '';
                const characterId = sessionCharacterIds.get(frame.sessionId) ?? '';
                contextTelemetry.ingestEvent({ id: frame.sessionId }, frame.event, { wakeId, key, characterId });
                if (frame.event.type === 'turn/end') {
                  sessionWakeIds.delete(frame.sessionId);
                  sessionCharacterIds.delete(frame.sessionId);
                }
              } catch {}
            }
            if (key && guardTurnEvent(frame.sessionId, key, frame.event)) continue;
            if (!key) continue;
            // 追踪当前 turn 是否成功调用过 MCP 发送类工具：
            if (!isCurrentSession(key, frame.sessionId)) continue;
            // P74 R30：任何属于当前会话的真实事件（turn/start、tool/call、tool/result、assistant/*…）都是该回合的进展，
            // 刷新「回合判忙租约」的活跃时钟（不改变 v2TurnStartAt 的无行动判定语义）。
            // 这样 S5 合法长回合（在等待工具里持续 >15 分钟、反复被新消息重置）不会被当成「不忙」而重复 wake/重复投 prompt。
            if (v2TurnActivityAt) v2TurnActivityAt.set(frame.sessionId, Date.now());
            // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
            if (frame.event.type === 'turn/start') {
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              v2TurnStartAt.set(frame.sessionId, Date.now());
              turnLeaseNoted.delete(frame.sessionId);
            }
            if (frame.event.type === 'tool/call') {
              const toolName = String(frame.event.data?.name ?? '');
              const callId = frame.event.data?.callId;
              const args = sanitizeToolArgs(frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data);
              appendToolLog({ type: 'call', time: new Date().toISOString(), key, sessionId: frame.sessionId, tool: toolName, args });
              if (typeof noteGateToolCall === 'function') {
                try { noteGateToolCall(key, toolName); } catch {}
              }
              if (callId != null) {
                if (isSendToolName(toolName)) {
                  let pending = pendingSendToolCalls.get(frame.sessionId);
                  if (!pending) {
                    pending = new Set();
                    pendingSendToolCalls.set(frame.sessionId, pending);
                  }
                  pending.add(callId);
                }
                let nameMap = toolCallNames.get(frame.sessionId);
                if (!nameMap) {
                  nameMap = new Map();
                  toolCallNames.set(frame.sessionId, nameMap);
                }
                nameMap.set(String(callId), toolName);
              }
            }
            if (frame.event.type === 'tool/result') {
              const callId = frame.event.data?.message?.source?.callId;
              const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
              const resultBlock = frame.event.data?.message?.content?.[0];
              const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
              const resultErrorMessage = resultError
                ? errorText(resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error, '工具返回错误', 400)
                : '';
              appendToolLog({
                type: 'result',
                time: new Date().toISOString(),
                key,
                sessionId: frame.sessionId,
                tool: toolName,
                ok: !resultError,
                error: resultErrorMessage ? sanitizeToolArgs(resultErrorMessage) : null
              });
              if (callId != null) {
                toolCallNames.get(frame.sessionId)?.delete(String(callId));
                const pending = pendingSendToolCalls.get(frame.sessionId);
                if (pending?.has(callId)) {
                  pending.delete(callId);
                  if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                  if (!resultError) {
                    sendToolSucceededSessions.add(frame.sessionId);
                  }
                }
              }
            }
            // collector 生命周期见 trackTurnEvent()：只为 turn/start 建、空壳 turn/end 即清。
            const { ended } = trackTurnEvent(frame.sessionId, frame.event);
            if (ended) {
              // 2026-11-11 13:20：群唤醒回合因模型流 `tool input is invalid JSON` 失败，
              // 旧逻辑仍会累计 noAction 并再发「未设置唤醒条件」提醒，让坏回合再坏一次。
              // 失败/中止回合不做无行动计数、不发提醒；清 pending 并保留已有唤醒配置。
              const turnFailed = isFailedTurnReason(ended.reason.kind);
              // reserved2 无行动兜底：普通唤醒回合若既没发消息、也没 mark_read / set_wake_config，
              // 则累计 noActionCount；达到阈值后自动重置 WakeConfig，避免 AI 卡死。
              if (!turnFailed && modeNow === 'reserved2' && key) {
                const st = getSocialV2State(key);
                const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const sendToolHit = sendToolSucceededSessions.has(frame.sessionId);
                // turn/start 丢了（重连后由快照补发的回合）就无从判断「这一轮有没有行动」：
                // 此时记 miss 会冤枉 AI，连续 3 次就把 AI 自己设的唤醒配置重置成默认值。
                if (turnStart > 0 || sendToolHit) {
                  const actionTaken = sendToolHit || (turnStart > 0 && st.lastActionAt >= turnStart);
                  if (actionTaken) {
                    st.wakeConfig.noActionCount = 0;
                  } else {
                    st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                    const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                    if (st.wakeConfig.noActionCount >= limit) {
                      log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                      resetWakeConfigV2(st);
                      st.bootstrapSent = true;
                      st.wakeConfig.noActionCount = 0;
                    }
                  }
                  saveSocialV2State();
                } else {
                  log(`[reserved2] ${key} 回合结束但缺少 turn/start（重连补发），跳过无行动计数`);
                }
              }
              v2TurnStartAt.delete(frame.sessionId);
              v2TurnActivityAt?.delete?.(frame.sessionId);
              collectors.delete(frame.sessionId);
              turnLeaseNoted.delete(frame.sessionId);
              const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              toolCallNames.delete(frame.sessionId);
              // 控制台「后台提醒」触发的 turn：回复静默（reserved2 本来就不自动转发，这里再跳过
              // noAction 计数与唤醒配置提醒，避免把管理端提醒当成"AI 不行动"）。
              // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回合。
              const silentQueue = silentTurns.get(frame.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) silentTurns.set(frame.sessionId, silentQueue);
                else silentTurns.delete(frame.sessionId);
                log(`控制台后台提醒 turn 结束，静默 (${key})`);
                continue;
              }
              // reserved2 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
              // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。
              if (!turnFailed && pendingWakeKeys.has(key)) {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key)) {
                  ensureWakeableV2(getSocialV2State(key), { key });
                  wakeConfigUpdatedKeys.delete(key);
                  markReadCalledKeys.delete(key);
                  wakeConfigMissCount.delete(key);
                } else {
                  const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
                  const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 2;
                  if (currentMiss < maxReminders) {
                    wakeConfigMissCount.set(key, currentMiss);
                    pendingWakeKeys.add(key);
                    armPendingWakeLease(key);
                    deliverPrompt(key, buildWakeReminderPromptV2(key)).then((result) => {
                      if (result && result.ok === false) {
                        pendingWakeKeys.delete(key);
                        disarmPendingWakeLease(key);
                      }
                    }).catch((error) => {
                      pendingWakeKeys.delete(key);
                      disarmPendingWakeLease(key);
                      log(`[reserved2] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
                    });
                    log(`[reserved2] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
                  } else {
                    const st = getSocialV2State(key);
                    resetWakeConfigV2(st);
                    saveSocialV2State();
                    log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
                  }
                }
              }
              // 失败/中止回合：不补发提醒，也不立即 replay 暂存原因（同一个坏输入很可能再坏一次）。
              // 清掉 pending/租约，保留并确保已有唤醒配置，等下一次正常触发。
              if (turnFailed) {
                if (pendingWakeKeys.has(key)) {
                  pendingWakeKeys.delete(key);
                  disarmPendingWakeLease(key);
                  wakeConfigMissCount.delete(key);
                  wakeConfigUpdatedKeys.delete(key);
                  markReadCalledKeys.delete(key);
                  ensureWakeableV2(getSocialV2State(key), { key });
                  log(`[reserved2] ${key} 回合失败，跳过无行动计数/唤醒提醒，保留唤醒配置`);
                }
              } else {
                malformedRetryStates.delete(key);
                // 繁忙期间被暂存的唤醒原因：当前 turn 结束后补一次（定时器类与消息类语义不同，
                // 详见 replayPendingWakeReasonsV2 的注释）。
                replayPendingWakeReasonsV2(key);
              }
              if (ended.reason.kind === 'completed' && ended.text.trim()) {
                const plain = mdToPlain(ended.text);
                // 纯 Markdown/空白输出按“无文本”处理，避免下游拿空串做判断。
                if (!plain.trim()) {
                  log(`agent 回复为空（仅格式/空白）(${key})`);
                  continue;
                }
                // 模型主动选择“潜水/不接话”（[SILENT]）：不发送到 QQ。
                if (isSilentMarker(plain)) {
                  log(`AI 选择静默（${SILENT_MARKER}）(${key})`);
                  continue;
                }
                // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
                if (sendToolSucceeded) {
                  log(`工具已发送消息，跳过自动转发 (${key})`);
                  continue;
                }
                // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
                const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && plain.includes(t));
                if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
                  log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
                  appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
                  if (cfg.security?.interceptNotify !== false) {
                    await sendToQQ(key, '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。');
                  }
                  continue;
                }
                // reserved2：AI 必须用发送工具发言；回合文本只作内部输出记录，不自动转发。
                log(`[reserved2] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
                appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
              } else if (ended.reason.kind === 'error') {
                const err = ended.reason.error ?? {};
                const msg = err.message ?? '未知错误';
                const safeMsg = shouldAuditKey(key) && SENSITIVE_RE.test(msg) ? '（含敏感信息，已隐藏）' : msg.slice(0, 500);
                // 以前这里只发 QQ、不写日志：出问题时 bridge.log 里什么都没有，排查只能靠猜（PR #24）。
                log(`⚠️ agent 处理出错 (${key})：${safeMsg}`);
                appendActivity(`${key} agent 处理出错：${safeMsg.slice(0, 80)}`);
                // P23：工具参数 JSON 坏了（例如 messages 写成裸中文）时，整轮 error；
                // 不把原始错误/半截文本发给主人，而是让模型按正确 JSON 重发一次。
                if (isMalformedToolCallError(err) && sessionKind(key) === 'private') {
                  const prev = malformedRetryStates.get(key);
                  if (canRetryMalformed(prev)) {
                    const next = noteMalformedRetry(prev);
                    malformedRetryStates.set(key, next);
                    log(`[relay] ${key} 发送参数不是合法 JSON，自动重试 (${next.count}/${MALFORMED_RETRY_MAX})`);
                    appendActivity(`${key} [发送重试] 参数格式错误，自动重试 ${next.count}/${MALFORMED_RETRY_MAX}`);
                    void deliverPrompt(key, buildMalformedRetryPrompt(key), {}).catch((error) => {
                      log(`[relay] ${key} 重试投递失败：${error?.message ?? error}`);
                    });
                  } else {
                    malformedRetryStates.delete(key);
                    log(`[relay] ${key} 发送参数连续出错，停止自动重试`);
                    await sendToQQ(key, '⚠️ 刚才那条没发出去（我这边格式卡了一下）；你再说一句，我重新接。');
                  }
                } else if (sessionKind(key) === 'private') {
                  // 群聊只记日志：模型/工具错误对群友无意义，还会泄露内部实现细节。
                  // 私聊仍回给当事人，便于他/她知道这次没处理成功。
                  await sendToQQ(key, `⚠️ agent 处理出错：${safeMsg}`);
                }
              } else if (ended.reason.kind === 'aborted') {
                log(`⏹️ 回合被中止 (${key})`);
                await sendToQQ(key, '⏹️ 已停止');
              } else if (!ended.text.trim()) {
                // completed 但没文本（纯工具调用回合）
                log(`回合完成但无文本 (${key})`);
              }
            }
          } else if (frame.type === 'question/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); continue; }
            const lines = frame.questions.map((q, i) => {
              const qText = String(q.question ?? '');
              const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
              if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
              const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
              let s = `${i + 1}. ${safeQuestion}`;
              if (q.options?.length) {
                const opts = q.options.map((o) => {
                  const label = String(o.label ?? '');
                  const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
                  if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
                  return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
                });
                s += '\n   ' + opts.join(' ');
              }
              return s;
            });
            await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
            await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
          } else if (frame.type === 'approval/requested') {
            const key = reverse.get(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); continue; }
            const rawReason = frame.reason ?? '';
            const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
            if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
            const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
            const reason = safeReason ? `\n理由：${safeReason}` : '';
            const rawToolName = frame.toolName ?? '';
            const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
            if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
            const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
            await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
            await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
          } else if (frame.type === 'stream/error') {
            log('事件流错误:', frame.error);
          }
        }
        // 流正常关闭（服务端主动断开）不会抛错。以前这里什么都不打，日志看起来
        // 就像「连上了、然后又连一次」，完全看不出 DSH 把流关了。
        log(`DSH 事件流已结束（本次收到 ${framesThisStream} 帧）`);
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
      } finally {
        // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
        // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
        collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
        silentTurns.clear(); // 清除未消费的静默名额，避免重连后吞掉正常回复
        sendToolSucceededSessions.clear();
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
        wakeConfigMissCount.clear();
        // S3：按会话的唤醒/角色归属表也必须在重连时清掉，否则会话退役后仍会残留（慢性泄漏）。
        sessionWakeIds.clear();
        sessionCharacterIds.clear();
        // 长轮询（qq_wait_for_messages）的租约也要清：它的 req.on('close') 在事件流
        // 断开时不一定触发，残留租约会用 429 卡住该会话最长 15 分钟的等待工具。
        activeWaits.clear();
      }
      if (framesThisStream > 0) {
        failureStreak = 0;
        retryMs = 3000;
      } else {
        failureStreak += 1;
        retryMs = Math.min(30000, retryMs * 2);
        if (failureStreak === 3) {
          log('⚠️ 连续多次连上 DSH 事件流后一帧都没收到就断开：多半是 DSH 侧事件流协议/版本不匹配'
            + '（可在 DSH 里核对版本，或查看 issue #34）。已改为指数退避重连，不再每 3 秒刷屏。');
        }
      }
      await sleep(retryMs);
    }
  }


  return { trackTurnEvent, guardTurnEvent, pumpMux };
}
