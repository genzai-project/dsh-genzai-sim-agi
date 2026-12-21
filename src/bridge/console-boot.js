/**
 * @file src/bridge/console-boot.js
 * @role 本地控制台 HTTP 的装配层：34 个路由工厂 + 路由表 + 请求处理器 + listen。
 *       从 src/bridge.js 的 startConsoleServer() 整段搬出（P60-R5，只搬不改）。
 * @exports createConsoleBoot
 * @depends ./console-auth.js、./console-server.js、./console-listen.js、./route-assembly.js、
 *          ./routes/*.js（34 个路由工厂）——都已经是小模块，这里只做装配。
 * @note 依赖方向：bridge.js → bridge/console-boot.js → 更小的 bridge/<模块>.js；
 *       本文件**不得** import { isLifeSleeping, lifeSleepingDenial } from '../life-gate.js';
import ../bridge.js，也不得 import plugins/**（门禁 test-bridge-import-direction）。
 *       所有桥接进程内的运行时依赖（cfg/state/socialV2/发送函数/通道快照…）由 createConsoleBoot(deps)
 *       显式注入；缺一个就立刻 throw，并在错误里点名缺哪个（不静默降级）。
 * @ai 改这里之前先读 docs/ROUTES.md 与 _work/P60/R5.md：路由路径/handler 行为/日志文案/启动时序
 *       一律不许变；可变状态的读取必须走注入的 getXxx / bumpXxx 访问器，不能改成启动时快照。
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { normalizeAllowlist } from '../allowlist.js';
import { readCharacterCard, writeCharacterCard } from '../character-card-store.js';
import { applyCardPatch, cardStats, renderCharacterCard } from '../character-card.js';
import { backupBeforeWrite, innerSizeProblem, scanCard, scanMemoryText, scanPlans, scanSkillText, scanThoughts } from '../character-home-guard.js';
import { homeAddresses } from '../character-home-pointer.js';
import { characterPaths, listCharacters } from '../character-persona.js';
import { buildContextSnapshot } from '../context-snapshot.js';
import { closureStatus } from '../conversation-closure.js';
import { unwrap, NodeApiClient } from '../dsh-client.js';
import { effectiveChatModel, writesGlobalDefault } from '../dsh-model-follow.js';
import { formatForwardResponse } from '../forward.js';
import { normalizeGroupPolicy } from '../group-policy.js';
import { normalizeHistoryConfig } from '../history-catchup.js';
import { addCustomEmotion, addCustomFeeling, addPlan, addThought, applyThoughtLimits, clearCompletedPlans, completedBuckets, countActivePlans, findPlan, findThought, innerFreshness, innerFreshnessHint, innerStats, normalizeInnerState, normalizePlanCaps, normalizeThoughtConfig, removePlan, removeThought, renderInnerState, setEmotion, setFeeling, thoughtsStats, updatePlan, updateThought } from '../inner-state.js';
import { truncateText } from '../md-to-plain.js';
import { canSeeScope, criticalCategories, filterMemoryIndexByKey, readCritical, readCriticalComments, readCriticalIndex, readLongTerm, readLongTermIndex, readShortTerm, searchCritical, searchLongTerm } from '../memory-v2.js';
import { appendCommentMemory, appendKeyMemory, appendLongMemory } from '../memory-write-service.js';
import { catalogChoices, findCatalogModel } from '../model-options.js';
import { resolvePriceTable } from '../model-prices.js';
import { filterFieldMeta, projectCardValues } from '../model-visibility.js';
import { commitSendTime as commitDeliverySendTime, deleteTempFile as deleteDeliveryTemp, rateCheck as deliveryRateCheck, fetchWebImage, findDelivered, flushFailedDeliveries, inspectItem as inspectDeliveryItem, listPending as listPendingDeliveries, recentRecords as recentDeliveries, recordDelivery, recordFailure as recordDeliveryFailure } from '../owner-delivery-store.js';
import { personaSceneFromKey } from '../persona-layers.js';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from '../preset-prompt.js';
import { parseSessionKey } from '../qq-key.js';
import { roleCharStats, roleSectionReport } from '../role-card.js';
import { safeFetchBuffer } from '../safe-fetch.js';
import { describeAudio, inspectAudio, listAudioFiles, parseTargetKey, resolveAudioProcessing } from '../send-voice-lib.js';
import { SENSITIVE_RE } from '../sensitive.js';
import { runSkillCode } from '../skill-runner.js';
import { readSkill, readSkillsIndex, renderSkillsIndex, sanitizeSkillId, saveSkill, visibleSkillEntries } from '../skills.js';
import { manualDirCommand } from '../state-acl.mjs';
import { buildStickerContext, buildStickerStrategyHint, formatStickerList } from '../sticker-lib.js';
import { requireCapability } from '../subsystems/capabilities.js';
import { principalForKey, verifyPrincipalToken } from '../subsystems/principal.js';
import { addInnerRequest, readInnerRequests } from '../subsystems/requests.js';
import { evaluateBudget } from '../token-budget.js';
import { localDayStart } from '../token-guard.js';
import { officialBalance } from '../token-official.js';
import { looksLikeUnfinished, selectWaitBatch } from '../v2-wait.js';
import { classifyVoiceError } from '../voice-diagnostics.js';
import { createVoicePacks } from '../voice-packs.js';
import { channelForSessionKey } from './channels.js';
import { createConsoleAuth } from './console-auth.js';
import { listenConsole } from './console-listen.js';
import { createConsoleRequestHandler } from './console-server.js';
import { createGroupSpeechGate } from './group-speech-gate.js';
import { readJsonBody, sendJsonResponse } from './http-kit.js';
import { isAllowedHost, isSameOrigin, SECURITY_HEADERS, tokenMatches } from './http-security.js';
import { buildQueueSnapshot } from './queue-snapshot.js';
import { createBridgeRouteMap } from './route-assembly.js';
import { createAdminRoutes } from './routes/admin.js';
import { createBiliAuthorizeRoutes } from './routes/bili-authorize.js';
import { createBiliRoutes } from './routes/bili.js';
import { createConsoleHandlers } from './routes/console.js';
import { createDshModelRoutes } from './routes/dsh-model.js';
import { createImageRoutes } from './routes/images.js';
import { createLifecycleRoutes } from './routes/lifecycle.js';
import { createMemoryCardRoutes } from './routes/memory-card.js';
import { createNotificationRoutes } from './routes/notifications.js';
import { createOwnerDeliveryRoutes } from './routes/owner-delivery.js';
import { createPlanAlarmRoutes } from './routes/plan-alarms.js';
import { createLifeRoutes } from './routes/life.js';
import { createChatPolicyRoutes } from './routes/chat-policies.js';
import { createChatPolicyRuntime } from '../conversation/chat-policy-runtime.js';
import { createPresetRoutes } from './routes/presets.js';
import { createRoleRoutes } from './routes/roles.js';
import { createSendRoutes } from './routes/send.js';
import { createSocialV2AdminRoutes } from './routes/social-v2-admin.js';
import { createSocialV2GroupReadRoutes } from './routes/social-v2-groups.js';
import { createSocialV2HomeToolRoutes } from './routes/social-v2-home-tools.js';
import { createSocialV2InfoRoutes } from './routes/social-v2-info.js';
import { createSocialV2MemoryRoutes } from './routes/social-v2-memory.js';
import { createSocialV2ObserveRoutes } from './routes/social-v2-observe.js';
import { createSocialV2QqNoteRoutes } from './routes/social-v2-qq-note.js';
import { createSocialV2ReadRoutes } from './routes/social-v2-read.js';
import { createSocialV2SendRoutes } from './routes/social-v2-send.js';
import { createSocialV2SessionRoutes } from './routes/social-v2-session.js';
import { createSocialV2StickerSendRoutes } from './routes/social-v2-sticker-send.js';
import { createSocialV2StickerTools } from './routes/social-v2-sticker-tools.js';
import { createSocialV2TokenRoutes } from './routes/social-v2-token.js';
import { createSocialV2WaitRoutes } from './routes/social-v2-wait.js';
import { createStickerAdminRoutes } from './routes/stickers.js';
import { createSubsystemRoutes } from './routes/subsystems.js';
import { createTokenHandler } from './routes/tokens.js';
import { createVoiceSendRoutes } from './routes/voice-send.js';
import { createVoiceRoutes } from './routes/voice.js';
import { createWechatToolRoutes } from './wechat/tool-routes.js';
import { createChatRuntime } from '../conversation/runtime.js';
import { isLifeSleeping, lifeSleepingDenial } from '../life-gate.js';
// P73-S5：独立微信运行时（入站/唤醒/会话/交接/小助手托管/概览/小抄）——QQ 路径不动，只在这里薄接线启动/停止。
import { createWechatRuntime } from './wechat/runtime.js';
import { createWechatHelperSupervisor } from './wechat/helper-supervisor.js';
import { createWechatNoteRoutes } from './wechat/note-routes.js';
import { createWechatOverviewRoutes } from './wechat/overview-routes.js';
import { createWechatControlRoutes } from './wechat/control-routes.js';
import { readPresetFingerprints } from '../preset-fingerprint.js';
import { listCommands } from '../subsystems/commands.js';
import { qqToolChannelGate } from './tool-channel.js';
import { text } from '@snowluma/sdk';

/**
 * 严格依赖注入：只接受显式白名单里的键。
 * 缺依赖立即 throw（报出缺的是哪个），避免 undefined 被当成「没有」继续跑。
 */
function strictDeps(deps) {
  const source = deps && typeof deps === 'object' ? deps : {};
  return new Proxy(source, {
    get(target, key) {
      if (typeof key === 'string' && !(key in target)) {
        throw new Error(`createConsoleBoot: 缺少依赖 ${key}`);
      }
      return target[key];
    },
  });
}

export function createConsoleBoot(deps) {
  const {
  ACTIVE_WAIT_LEASE_MS, ACTIVITY_LOG, CONFIG_FILE, CONVERSATION_TOKENS, DSH_CONTROL_TIMEOUT_MS, DSH_HOME,
    FEEDBACK_FILE, GROUP_POLICY_FILE, KNOWN_AGENT_TOKENS, LIMIT_MUTE_FILE, MAX_MEDIA_BYTES, MAX_MEDIA_PIXELS,
    PRESET_BACKUP_DIR, PRESET_NAMES, REASONING_EFFORT_DEFAULT, REASONING_EFFORT_OPTIONS, ROLE_CONTENT_MAX_BYTES,
    ROLE_NAME_MAX, ROOT, SEND_TIMEOUT_MS, SOCIAL_V2_FILE, STATE_DIR, SURFCORE_DIR, TOOL_LOG_FILE, WAIT_STREAK_LIMIT,
    WAIT_STREAK_RESET_MS, acknowledgeMessagesV2, activeWaits, allowed, api, appendActivity, appendFeedbackEntry,
    appendMemoryV2, applyRoleInjectLimit, applyStickerNoteV2, assertGroupMember, assessClosureV2, atomicWriteJson,
    atomicWriteText, auditOwner, backupPresetFile, biliCharacterEnabled, biliDynamics, biliMemory, biliOwnerGateInfo,
    biliShare, bot, bridgeBudgetLimits, bridgeDailyUsage, bumpModelSelectionEpoch, bumpSessionEpoch,
    cancelPendingEntry, cancelReplyCheckV2, canonicalV2Key, captureSendGuard, cfg, channelBlockedCode, channels,
    characterForSessionKey, characterHomeInnerBlock, characterHomeMemoryBlock, characterHomeMemoryDigest,
    characterHomeSkillsBlock, characterIdForSession, clearAllPendingWakeLeases, clearAllSocialV2Timers,
    clearSocialV2Timers, closeConversationV2, closureConfigV2, collectStickerV2, collectors, computeGapsV2,
    computeWakeSafetyV2, currentCharacterDir, currentMode, currentRoleHint, currentRoleHintV2, deliverPrompt,
    drainAllPromptQueues, drainPromptQueue, ensureGroupMeta, ensureSession, ensureWakeableV2, escapeCqText,
    feedbackTimes, fetchMediaData, fetchModelCatalog, findCjkSpaceWarning, findMessageMedia,
    findSplitBoundaryWarning, fishGuardSendBlock, followsDefaultModel, forgetAgentToken, formatMemoryV2,
    formatParticipationV2, gateEvents, getDefaultModelCacheError, getDshReady, getImageDimensions,
    getImageInputSupport, getInitialPromptsWritable, getLastForcedAgentStickerSync, getModelStatusState,
    getRoleInjectMaxChars, getSelfDisplayName, getSelfUserId, getSocialV2State, getStateDirHardened,
    getStickerEntries, getStickerImageData, getStickerSyncedAt, groupProfile, hardenStateDirAcl,
    initialPromptMaxChars, initialPrompts, installedPresetYaml, invalidateDefaultModel, isConnectionSendError,
    isConversationBusyV2, isDirectedAtAi, isSessionAllowedInCurrentMode, isSleepingConfigV2, knownPresetName,
    lastSendFailed, listPresetBackups, loadConfig, loadOrCreateConsoleToken, log, markReadCalledKeys,
    mediaFallbackText, memoryCardNotifyAt, memoryCardPromptBlock, messageMediaStore, mimeFromBuffer, mimeFromUrl,
    modeAllowed, modelAppliedKeys, modelAppliedSessions, normalizeIdList, normalizeOwnerQQ, normalizeReasoningEffort,
    normalizeSpeakerIdsV2, noteModelMessagesV2, notePromptReadV2, outbox, ownerAudit, pending, pendingSendToolCalls,
    pendingWakeKeys, pickWakeTriggersV2, preSleepWaitBlockedV2, presetSourceYaml, presetStatus, priceTable,
    primaryUin, promptQueues, queued, queuedHintAt, readActivityTail, readBiliTimeoutMutes, readCharacterProfileRaw,
    readConfigObject, readCurrentCharacter, readFeedbackEntries, readGroupPolicy, readLimitMutes,
    readPresetPromptText, readRoleContent, readRoleState, readThroughSeqV2, readToolLog, reconcileSessionPolicies,
    recordModelRequested, recordSentMessagesV2, redactKnownTokensOnly, refreshAllDefaultWakeConfigsV2, releaseLock,
    replyTimingV2, reportLimitEvent, requestedReadThroughSeqV2, resolveDefaultModel, resolveReplyInfo,
    resolveReplyTargetV2, resolveRequestCharacterByToken, resolveVoicePathForOperator, resolveVoicePathForV2,
    reverse, roleFilePath, roleSummaries, roleWarnings, runHistoryCatchUp, sanitizeRoleName, saveSocialV2State,
    saveState, scheduleReplyCheckV2, seenForwardIds, selfIdentityTextV2, selfUserId, sendMessagesV2,
    sendOwnerAttachment, sendRateLimitInfo, sendStickerV2, sendToQQ, sendToolSucceededSessions, sendVoiceForV2,
    sendVoiceV2, sendWakePromptV2, sessionModels, sessionPromises, setGroupPolicyCache, setImageInputSupport,
    setInitialPrompt, setLastForcedAgentStickerSync, setRoleInjectMaxChars, setStateDirHardened, setStickerRemarkV2,
    setupSleepTimerV2, shouldBlockSilentReply, silentTurns, sleep, snowlumaHealthSnapshot, socialV2, state,
    stickerEnabled, stickerMatchFor, stickerStoreWritable, stopRetiredSessionWork, suggestQuietMsV2,
    syncStickerLibrary, synthesizeVoiceText, tokenGuardSendBlock, tokenGuardWakeBlock, tokenLedger, toolCallNames,
    turnLeaseNoted, unquoteJsonString, unreadNoticeV2, updateConfigObject, v2ToolEnabled, v2TurnStartAt,
    validateRoleContent, validateRoleName, verifyVoiceMessageSent, voiceBudgetCheck, voiceBudgetCommit, voiceCfg,
    voiceCloudSettings, voiceLastSentAt, voiceLibrary, voiceSendTimes, voiceTriggerBlock, waitStreaks,
    wakeConfigMissCount, wakeConfigUpdatedKeys, wakeGuardSnapshot, withTimeout, writeConfigFilePreservingSecrets,
    writeRoleContent, writeRoleState
  } = strictDeps(deps);

  // P74-S5：统一聊天引擎运行时（QQ/微信共享；按角色目录持久化；睡眠时只排队不投递）。
  // wake 回调只在「有 active lease 或明确定向/补发提醒事件」时由引擎调用；普通入站仍走 QQ/微信各自的触发与防抖。
  const chatRuntime = createChatRuntime({
    storeDir: () => { try { const d = currentCharacterDir?.(); return d ? path.join(d, 'subsystems') : STATE_DIR; } catch { return STATE_DIR; } },
    isSleeping: () => { try { const d = currentCharacterDir?.(); return Boolean(d) && isLifeSleeping(d); } catch { return false; } },
    log,
    wake: async ({ key, channel, events }) => {
      const list = Array.isArray(events) ? events : [];
      const nonInbound = list.filter((e) => e && e.kind !== 'inbound');
      if (!nonInbound.length) return { ok: true, delivered: false };
      const reason = nonInbound.some((e) => e.kind === 'follow_up_due') ? 'follow-up' : 'directed';
      if (channel === 'wechat') {
        try {
          if (wechatRuntime && typeof wechatRuntime.notifyDirected === 'function') return await wechatRuntime.notifyDirected(key, reason, nonInbound);
          return { ok: false, deferred: true, retryAfterMs: 15000 };
        } catch { return { ok: false, deferred: true }; }
      }
      if (channel === 'qq') {
        try {
          // 补发提醒/定向事件是「同一会话的继续」：直接给同一个 DSH 会话投一条短消息（不重建会话、不新开会话）。
          // 普通入站的新消息仍走 QQ 原有唤醒路径（触发规则/防抢话/限频/防重复），不在引擎这里重复投。
          const lines = nonInbound.map((e) => (e.kind === 'follow_up_due'
            ? `【补发提醒 · 第 ${Math.max(1, Number((String(e.summary || '').match(/第 (\d)\//) || [])[1]) || 1)}/2 次】${e.summary || '你之前设的补发定时到了：对方还没有新消息。要不要补一句由你决定（用正常发送工具，内容由你定）；不发也可以继续等或结束本轮。代码不会自动生成或发送。'}`
            : `【定向事件 · 来自 ${e.source || 'main'}】${e.summary || '主循环/子系统给您发来了一条事件，请查看后决定是否处理或回复。'}`)).join('\n');
          const result = await deliverPrompt(key, lines, { includeAgentToken: true, mode: 'queue' });
          void reason;
          if (result && (result.skipped === 'sleep' || result.deferred === true)) return { ok: false, deferred: true, retryAfterMs: 15000 };
          if (result && result.ok === false) return { ok: false, retryAfterMs: 15000 };
          return { ok: true };
        } catch { return { ok: false, deferred: true }; }
      }
      return { ok: false, deferred: true, retryAfterMs: 15000 };
    },
    // P74-S5 R16 补丁：静默到期（引擎已 closed、lease 已清）→ 取消对应 DSH 会话里仍在等待工具/生成的当前回合。
    // 目的：工具返回 terminal 后 DSH 不再为「工具结果」多调一次模型；不发任何告别；新消息仍可重新打开同一会话。
    // 取消失败（无 API/网络）时保留原兜底：terminal 文案「不要发消息」+ 引擎 closed 不重唤醒。
    onSilenceExpired: async ({ key, channel }) => {
      try {
        if (channel === 'qq') {
          try { cancelReplyCheckV2?.(key); } catch {}
          try { pendingWakeKeys?.delete?.(key); } catch {}
          try {
            const st = getSocialV2State(key);
            if (st) {
              if (st.pendingWakeTimer) { clearTimeout(st.pendingWakeTimer); st.pendingWakeTimer = null; }
              if (st.sleepTimer) { clearTimeout(st.sleepTimer); st.sleepTimer = null; }
              if (st.replyCheckTimer) { clearTimeout(st.replyCheckTimer); st.replyCheckTimer = null; }
              if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
            }
          } catch {}
          const sid = String(state?.sessions?.[key] || '');
          if (sid && typeof api?.cancelTurn === 'function') {
            await api.cancelTurn(sid, { timeoutMs: 8000 });
          }
        } else if (channel === 'wechat') {
          if (wechatRuntime && typeof wechatRuntime.cancelChatTurn === 'function') await wechatRuntime.cancelChatTurn(key, 'silence');
        }
      } catch (error) {
        log(`[chat-engine] 静默到期取消当前回合失败 ${key}：${String(error?.message ?? error).slice(0, 120)}（保留 terminal 兜底，不重唤醒）`);
      }
    },
  });
  try { chatRuntime.start(); } catch {}

  const auth = createConsoleAuth({
    cfg,
    log,
    loadOrCreateConsoleToken,
    canonicalV2Key,
    getSocialV2: () => socialV2,
    isSessionAllowedInCurrentMode,
  });
  const { port, agentTokenOk, isLiveAgentToken, v2SessionAllowed } = auth;
  /**
   * P59-R11：请求体只读一次并缓存（按 req 对象）。
   * 通道闸门要在 dispatch 前读 body.key；各路由仍拿 `readBody(req)`，没有缓存就会二次读流并挂死。
   */
  const bodyPromises = new WeakMap();
  const readBodyCached = (req) => {
    if (!req || typeof req !== 'object') return readJsonBody(req);
    if (!bodyPromises.has(req)) {
      const promise = readJsonBody(req);
      promise.catch(() => {});
      bodyPromises.set(req, promise);
    }
    return bodyPromises.get(req);
  };
  // P74-R9 / P75-R4：共享出站生命闸门（路由级与交付 handler 级共用）。
  // 按目标 key / 角色目录读 life.json；睡眠 → 403 LIFE_SLEEPING，先于任何发送/副作用。
  const routeLifeGate = async (req, url) => {
    try {
      let raw = await readBodyCached(req);
      let body = raw;
      if (typeof raw === 'string') body = raw.trim() ? JSON.parse(raw) : {};
      body = body && typeof body === 'object' ? body : {};
      const key = String(body.key || url?.searchParams?.get('key') || '');
      let dir = '';
      try { dir = typeof currentCharacterDir === 'function' ? (currentCharacterDir(key || undefined) || currentCharacterDir() || '') : ''; } catch {}
      if (!dir) { try { dir = String(readCurrentCharacter?.()?.dir || ''); } catch {} }
      if (dir && isLifeSleeping(dir)) return lifeSleepingDenial('QQ/微信/子系统对外发送或派单');
    } catch {}
    return null;
  };
  // 语音包服务实例：按 config.json 的 mtime 缓存（既热生效，又保住安装进度）。
  // 必须放在请求回调**外面**：每次请求新建实例会把 activeInstalls（进度）随实例丢掉，
  // 前端就只看到"开始安装…"、永远没有进度条（2026-10-28 用户反馈）。
  let vpCache = { key: '', vp: null };
  function getVoicePacksCached() {
    let key = 'default';
    try {
      const st = fs.statSync(CONFIG_FILE);
      key = `${st.mtimeMs}:${st.size}`;
    } catch {}
    if (!vpCache.vp || vpCache.key !== key) {
      let freshCfg = cfg;
      try { freshCfg = readConfigObject(CONFIG_FILE); } catch {}
      vpCache = { key, vp: createVoicePacks(freshCfg) };
    }
    return vpCache.vp;
  }

  const biliRoutes = createBiliRoutes({
    getCfg: () => cfg,
    biliMemory,
    getBiliDynamics: () => biliDynamics,
    getBiliShare: () => biliShare,
    currentRoleHint,
  });
  const adminRoutes = createAdminRoutes({
    getCfg: () => cfg,
    getStateDirHardened,
    setStateDirHardened,
    api, unwrap, readBody: readBodyCached,
    state, pending, STATE_DIR, ROOT, CONFIG_FILE,
    readConfigObject, atomicWriteJson, writeConfigFile: writeConfigFilePreservingSecrets,
    normalizeOwnerQQ, normalizeAllowlist, selfUserId,
    reconcileSessionPolicies, log, manualDirCommand, hardenStateDirAcl,
  });
  const roleRoutes = createRoleRoutes({
    getCfg: () => cfg, readBody: readBodyCached, ROOT, STATE_DIR, CONFIG_FILE,
    readRoleState, writeRoleState, sanitizeRoleName, roleSummaries,
    validateRoleName, validateRoleContent, roleFilePath, readRoleContent, writeRoleContent,
    roleWarnings, roleCharStats, roleSectionReport, applyRoleInjectLimit,
    ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES,
    getRoleInjectMaxChars,
    setRoleInjectMaxChars,
    readConfigObject, atomicWriteJson, writeConfigFile: writeConfigFilePreservingSecrets, log,
  });
  const presetRoutes = createPresetRoutes({
    readBody: readBodyCached, PRESET_NAMES, PRESET_BACKUP_DIR,
    knownPresetName, readPresetPromptText, renderPresetPromptYaml,
    presetPromptWarnings, presetPromptBlockers, presetStatus,
    presetSourceYaml, installedPresetYaml, extractPresetPrefix,
    backupPresetFile, listPresetBackups, atomicWriteText, log,
  });
const planAlarmRoutes = createPlanAlarmRoutes({
    readBody: readBodyCached,
    deliverPrompt, getSocialV2State, isConversationBusyV2, getCurrentMode: () => currentMode,
    tokenGuardWakeBlock, log,
});
// P74-R8：主人控制面生命路由（只读当前角色 life + 经 state.lifeIntent 交给宿主 life-service 唯一写）。
const lifeRoutes = createLifeRoutes({
  readBody: readBodyCached,
  readCurrentCharacter,
  currentCharacterDir,
});
  const dshModelRoutes = createDshModelRoutes({
    getCfg: () => cfg, readBody: readBodyCached, ROOT, CONFIG_FILE,
    readConfigObject, atomicWriteJson, writeConfigFile: writeConfigFilePreservingSecrets, log,
    followsDefaultModel, resolveDefaultModel, effectiveChatModel,
    writesGlobalDefault, invalidateDefaultModel, recordModelRequested,
    normalizeReasoningEffort, catalogChoices, findCatalogModel,
    resolvePriceTable, fetchModelCatalog, withTimeout, unwrap,
    REASONING_EFFORT_OPTIONS, REASONING_EFFORT_DEFAULT,
    getDefaultModelCacheError,
    getModelStatusState,
    bumpModelSelectionEpoch,
    setImageInputSupport,
  });
  const voiceRoutes = createVoiceRoutes({
    getCfg: () => cfg,
    readBody: readBodyCached,
    ROOT, CONFIG_FILE, readConfigObject, atomicWriteJson, writeConfigFile: writeConfigFilePreservingSecrets,
    voiceCfg, synthesizeVoiceText, classifyVoiceError,
    voiceSendTimes, getVoicePacksCached,
    STATE_DIR, updateConfigObject, voiceCloudSettings,
  });
  const voiceSendRoutes = createVoiceSendRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    readBody: readBodyCached, log, appendActivity,
    voiceCfg, synthesizeVoiceText, resolveVoicePathForOperator, resolveAudioProcessing,
    inspectAudio, describeAudio, sendVoiceV2, voiceBudgetCheck, voiceBudgetCommit,
    verifyVoiceMessageSent, parseTargetKey, modeAllowed,
    agentTokenOk, v2ToolEnabled, v2SessionAllowed, shouldBlockSilentReply,
    voiceTriggerBlock, auditOwner, getSocialV2State,
    fishGuardSendBlock, tokenGuardSendBlock, resolveVoicePathForV2, sendVoiceForV2,
    voiceLastSentAt, listAudioFiles,
  });
  const ownerDeliveryRoutes = createOwnerDeliveryRoutes({
    getCfg: () => cfg,
    readBody: readBodyCached,
    // P75-R4（D5-BP74-02）：交付 handler 只对发送动作（send/resend/image）调用同一生命闸门；
    // 不把 /api/socialV2/deliver 整条加进 __OUTBOUND_RE（否则 action=list 在睡眠时也被拦死）。
    lifeGate: routeLifeGate,
    log, appendActivity,
    principalFor: (key, token, characterDir) => principalForKey(key, token, { characterDir: characterDir || currentCharacterDir(), qqTokenOk: agentTokenOk }),
    requireCapability,
    toolEnabled: v2ToolEnabled,
    currentCharacterDir,
    characterDirForKey: (key) => currentCharacterDir(key),
    workspaceRoot: () => String(process.env.GENZAI_WORKSPACE_ROOT || process.cwd()),
    listPending: listPendingDeliveries,
    inspectItem: inspectDeliveryItem,
    recordDelivery,
    recordFailure: recordDeliveryFailure,
    findDelivered,
    rateCheck: deliveryRateCheck,
    commitSendTime: commitDeliverySendTime,
    recentRecords: recentDeliveries,
    fetchWebImage,
    deleteTempFile: deleteDeliveryTemp,
    sendAttachment: sendOwnerAttachment,
    isConnectionError: isConnectionSendError,
  });
  // P41：启动后补发一次“连接失败”的交付（30s / 120s 各试一轮；tries≥3 不再试）。
  for (const delay of [30000, 120000]) {
    try {
      const timer = setTimeout(() => {
        const chDir = String(currentCharacterDir() || '').trim();
        if (!chDir) return;
        void flushFailedDeliveries({
          characterDir: chDir,
          cfg,
          workspaceRoot: String(process.env.GENZAI_WORKSPACE_ROOT || process.cwd()),
          send: (record) => sendOwnerAttachment({ kind: record.kind, filePath: record.path, name: record.name }),
        }).catch((error) => log(`[交付] 启动补发异常：${String(error?.message ?? error)}`));
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
    } catch {}
  }
  const consoleHandlers = createConsoleHandlers({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    getDshReady, getState: () => state, getSocial: () => ({ silentTurns }),
    getBot: () => bot, setConsoleToken: auth.setConsoleToken,
    readBody: readBodyCached, log, appendActivity,
    ROOT, STATE_DIR, CONFIG_FILE, readConfigObject, atomicWriteJson, writeConfigFile: writeConfigFilePreservingSecrets, atomicWriteText,
    normalizeIdList, allowed, modeAllowed,
    SENSITIVE_RE, escapeCqText, redactKnownTokensOnly, text,
    readRoleState, getSocialV2State, ensureSession, deliverPrompt,
  });
  const socialV2InfoRoutes = createSocialV2InfoRoutes({
    getCfg: () => cfg, getSocialV2: () => socialV2,
    readBody: readBodyCached, log, ROOT, CONFIG_FILE, readConfigObject, atomicWriteJson, writeConfigFile: writeConfigFilePreservingSecrets,
    normalizeHistoryConfig, refreshAllDefaultWakeConfigsV2,
    clearAllSocialV2Timers, setupSleepTimerV2, saveSocialV2State,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State,
    computeWakeSafetyV2, unreadNoticeV2, closureStatus, assessClosureV2,
    wakeGuardSnapshot,
  });
  const socialV2AdminRoutes = createSocialV2AdminRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode, getSocialV2: () => socialV2,
    readBody: readBodyCached, log,
    modeAllowed, getSocialV2State, saveSocialV2State, sendWakePromptV2,
    readGroupPolicy, ensureGroupMeta, groupProfile, normalizeGroupPolicy,
    atomicWriteJson, GROUP_POLICY_FILE,
    setGroupPolicyCache,
    readLimitMutes, LIMIT_MUTE_FILE, gateEvents,
    runHistoryCatchUp,
    getInitialPrompts: () => initialPrompts,
    getInitialPromptMaxChars: initialPromptMaxChars,
    getInitialPromptsWritable,
    canonicalV2Key, setInitialPrompt,
  });
  const socialV2SessionRoutes = createSocialV2SessionRoutes({
    getCfg: () => cfg, readBody: readBodyCached, log,
    bumpSessionEpoch,
    sessionPromises, clearAllSocialV2Timers, drainAllPromptQueues,
    getSocialV2: () => socialV2, getState: () => state, stopRetiredSessionWork,
    sessionModels, getModelAppliedSessions: () => modelAppliedSessions,
    getModelAppliedKeys: () => modelAppliedKeys,
    reverse, collectors, v2TurnStartAt, turnLeaseNoted, toolCallNames,
    pendingSendToolCalls, sendToolSucceededSessions,
    api, saveState, pendingWakeKeys, clearAllPendingWakeLeases,
    wakeConfigUpdatedKeys, markReadCalledKeys, wakeConfigMissCount,
    forgetAgentToken, getSeenForwardIds: () => seenForwardIds,
    atomicWriteJson, SOCIAL_V2_FILE,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State,
    requestedReadThroughSeqV2, pickWakeTriggersV2, normalizeSpeakerIdsV2,
    isSleepingConfigV2, preSleepWaitBlockedV2, acknowledgeMessagesV2,
    saveSocialV2State, cancelReplyCheckV2, setupSleepTimerV2,
    computeWakeSafetyV2, readThroughSeqV2,
  });
  const socialV2ReadRoutes = createSocialV2ReadRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    readBody: readBodyCached, log,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, getSocialV2State,
    syncStickerLibrary, readRoleState,
    readRoleStateFor: (key) => (String(key ?? '').trim() && characterForSessionKey(key))
      ? { role: characterForSessionKey(key).name, characterId: characterForSessionKey(key).id }
      : readRoleState(),
    getSelfDisplayName, getSelfUserId,
    getSelfDisplayNameFor: (key) => {
      const ch = channelForSessionKey(channels, key, primaryUin);
      return (ch && ch.selfDisplayName) ? ch.selfDisplayName : getSelfDisplayName();
    },
    getSelfUserIdFor: (key) => {
      const ch = channelForSessionKey(channels, key, primaryUin);
      return (ch && ch.selfUserId) ? ch.selfUserId : getSelfUserId();
    },
    selfIdentityTextV2, groupProfile, currentRoleHintV2, currentRoleHint,
    characterHomeMemoryBlock, characterHomeMemoryDigest, memoryCardPromptBlock, characterHomeInnerBlock,
    characterHomeSkillsBlock, personaSceneFromKey, homeAddresses, readCurrentCharacter,
    characterIdForKey: (key) => characterIdForSession(key),
    replyTimingV2, computeWakeSafetyV2, formatMemoryV2, formatParticipationV2,
    getStickerEntries, buildStickerContext,
    buildStickerStrategyHint, stickerEnabled,
    closureConfigV2, assessClosureV2, closureStatus,
    voiceLibrary, voiceCfg, buildContextSnapshot, unreadNoticeV2,
    noteModelMessagesV2, readThroughSeqV2, stickerMatchFor,
    requestedReadThroughSeqV2, isSleepingConfigV2, preSleepWaitBlockedV2,
    acknowledgeMessagesV2, ensureWakeableV2, markReadCalledKeys,
    saveSocialV2State, closeConversationV2,
  });
  // P13-R2：群列表/成员/历史（只读，必须带会话令牌，按当前模式白名单过滤）。
  const socialV2GroupRoutes = createSocialV2GroupReadRoutes({
    getCfg: () => cfg,
    readBody: readBodyCached,
    log,
    agentTokenOk,
    v2SessionAllowed,
    isSessionAllowed: isSessionAllowedInCurrentMode,
  });
  const socialV2SendRoutes = createSocialV2SendRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    getSocialV2: () => socialV2, getBot: () => bot,
    readBody: readBodyCached, log, appendActivity,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, modeAllowed,
    shouldBlockSilentReply, getSocialV2State, fishGuardSendBlock, tokenGuardSendBlock,
    sendRateLimitInfo, reportLimitEvent, computeGapsV2, sendMessagesV2,
    recordSentMessagesV2, resolveReplyTargetV2, saveSocialV2State,
    scheduleReplyCheckV2, findCjkSpaceWarning, findSplitBoundaryWarning,
    assertGroupMember, captureSendGuard, SENSITIVE_RE,
  });
  const socialV2StickerTools = createSocialV2StickerTools({
    getCfg: () => cfg, readBody: readBodyCached, log, ROOT,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, stickerEnabled,
    getStickerImageData, getImageInputSupport,
    mediaFallbackText, safeFetchBuffer,
    getMaxMediaBytes: () => MAX_MEDIA_BYTES, getMaxMediaPixels: () => MAX_MEDIA_PIXELS,
    getImageDimensions, mimeFromBuffer, mimeFromUrl,
    applyStickerNoteV2, setStickerRemarkV2,
    syncStickerLibrary, getStickerEntries,
    getStickerSyncedAt, formatStickerList,
    getLastForcedAgentStickerSync,
    setLastForcedAgentStickerSync,
  });
  const socialV2StickerSend = createSocialV2StickerSendRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    readBody: readBodyCached, log, appendActivity,
    stickerEnabled, agentTokenOk, v2SessionAllowed, v2ToolEnabled, modeAllowed,
    shouldBlockSilentReply, getSocialV2State, fishGuardSendBlock, tokenGuardSendBlock,
    sendRateLimitInfo, reportLimitEvent, resolveReplyTargetV2, sendStickerV2,
    truncateText, saveSocialV2State, scheduleReplyCheckV2, collectStickerV2,
  });
  const socialV2ObserveRoutes = createSocialV2ObserveRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    readBody: readBodyCached, log, appendActivity,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled, modeAllowed,
    getSocialV2State, readToolLog, TOOL_LOG_FILE, readFeedbackEntries,
    FEEDBACK_FILE, atomicWriteJson, feedbackTimes, truncateText,
    appendFeedbackEntry, resolveReplyInfo, formatForwardResponse,
    getBot: () => bot, getSeenForwardIds: () => seenForwardIds, fetchMediaData,
    readThroughSeqV2,
  });
  const socialV2WaitRoutes = createSocialV2WaitRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    readBody: readBodyCached,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    getSocialV2: () => socialV2, getState: () => state, getSocialV2State,
    canonicalV2Key, readThroughSeqV2, suggestQuietMsV2, cancelReplyCheckV2,
    saveSocialV2State, preSleepWaitBlockedV2, v2TurnStartAt, sleep,
    selectWaitBatch, isDirectedAtAi, acknowledgeMessagesV2, noteModelMessagesV2,
    unreadNoticeV2, stickerMatchFor, looksLikeUnfinished,
    waitStreaks, activeWaits, WAIT_STREAK_RESET_MS, WAIT_STREAK_LIMIT,
    ACTIVE_WAIT_LEASE_MS,
    chatRuntime,
  });
  const socialV2TokenRoutes = createSocialV2TokenRoutes({
    tokenLedger,
    bridgeDailyUsage,
    bridgeBudgetLimits,
    evaluateBudget,
    localDayStart,
    officialBalance: () => officialBalance({ dshHome: DSH_HOME }),
    // P62-R7：峰谷只读判定要读 `pricing.peak`；路由里不缓存，每次取当前配置。
    getPricingConfig: () => cfg,
    log,
  });
  // P59-R16：群发言闸门（桥接是独立进程，直接读同一份 groups.json；读不到 fail-closed）。
  const groupSpeechGate = createGroupSpeechGate({ dataRoot: SURFCORE_DIR, log: (message) => log(message) });
  const socialV2HomeToolRoutes = createSocialV2HomeToolRoutes({
    readBody: readBodyCached,
    atomicWriteJson,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    principalFor: (key, token, characterDir) => principalForKey(key, token, { characterDir: characterDir || currentCharacterDir(), qqTokenOk: agentTokenOk }),
    // P74-R5：微信面 home_memory_deep/home_memory_access 用会话令牌（wxs_...）绑定本会话 key；此处懒取后面的 wechatRuntime。
    verifyWechatSessionToken: (token, opts) => {
      try { return wechatRuntime.verifyWechatSessionToken(token, opts || { touch: false }); } catch { return { ok: false }; }
    },
    requireCapability, addInnerRequest, readInnerRequests,
    // P26：主循环问主人时走 QQ 私聊；短消息 sendToQQ 内部吞错，用 lastSendFailed 回成功/失败。
    // P79-S5：>1500 字的长消息分段失败会 reject（带已发 k/n 段），这里统一兜成 ok:false，
    // 不改变 sendPrivate 的旧契约（调用方只认 { ok }）。
    sendPrivate: async (key, text) => {
      try { await sendToQQ(key, text); } catch { /* lastSendFailed 已在 sendLongText 里置位 */ }
      return { ok: lastSendFailed.get(key) !== true };
    },
    currentCharacterDir, readCurrentCharacter, characterPaths,
    readCharacterCard, writeCharacterCard, applyCardPatch, cardStats, renderCharacterCard,
    projectCardValues, filterFieldMeta, scanCard, backupBeforeWrite,
    normalizeInnerState, renderInnerState, innerStats, innerFreshness, innerFreshnessHint,
    setEmotion, setFeeling, addPlan, updatePlan, removePlan,
    addThought, updateThought, removeThought, applyThoughtLimits, thoughtsStats, normalizeThoughtConfig, findThought,
    normalizePlanCaps, findPlan, countActivePlans, completedBuckets, clearCompletedPlans,
    getPlanCaps: () => cfg.characterHome?.planCaps,
    getThoughtCaps: () => cfg.characterHome?.thoughts,
    addCustomEmotion, addCustomFeeling, innerSizeProblem, scanPlans, scanThoughts,
    readSkillsIndex, renderSkillsIndex, readSkill, saveSkill, visibleSkillEntries,
    runSkillCode, getCfg: () => cfg,
    sanitizeSkillId, scanSkillText,
    readShortTerm, readLongTermIndex, filterMemoryIndexByKey, readCriticalIndex,
    searchLongTerm, readLongTerm, readCritical, canSeeScope, searchCritical,
    criticalCategories, appendLongMemory, appendKeyMemory, scanMemoryText,
    readCriticalComments, appendCommentMemory,
    notePromptRead: (key, id) => notePromptReadV2(key, id),
    // P58-R11：多角色隔离——先按令牌反解角色，命中即用该角色目录。
    resolveRequestCharacter: resolveRequestCharacterByToken,
    // P59-R16：群发言同步闸门（成员/长度/速率/冷却）；被拒回非 2xx 让工具失败。
    groupSpeechGate: (args) => groupSpeechGate.check(args),
    characterNameOf: (id) => {
      try { return String(listCharacters().find((item) => item.id === id)?.name || ''); } catch { return ''; }
    },
    // P74-S5 R16 补丁：home_mailbox 的 to 指向聊天会话 → 定向事件进统一引擎（仅主循环/子系统令牌；普通会话令牌 403）。
    chatRuntime,
    hasConversation: (target) => {
      try {
        if (!target) return false;
        if (target.channel === 'wechat') return wechatRuntime?.peekUnread?.(target.key)?.ok === true;
        return true;
      } catch { return false; }
    },
  });
  let lastOwnerBusyNoticeAt = 0;
  // P55-R5：会话技巧文件（每个群/私聊一份）；QQ 同 key、主循环跨 key、控制台只读。
  const socialV2QqNoteRoutes = createSocialV2QqNoteRoutes({
    readBody: readBodyCached,
    agentTokenOk, v2SessionAllowed,
    principalFor: (key, token, characterDir) => principalForKey(key, token, { characterDir: characterDir || currentCharacterDir(), qqTokenOk: agentTokenOk }),
    currentCharacterDir,
    characterDirForKey: (key) => currentCharacterDir(key),
    resolveRequestCharacter: resolveRequestCharacterByToken,
    log,
  });
  // P73-S4：微信工具网关/服务层（按次读取 config.json 的 wechat 块；不在此处写盘或联网）。
  // 与 S5 共用同一份 dataRoot（SURFCORE_DIR = 数据根）和服务实例（wechatToolRoutes.runtime）。
  const getWechatConfigNow = () => { try { return loadConfig()?.wechat ?? {}; } catch { return cfg?.wechat ?? {}; } };
  const wechatToolRoutes = createWechatToolRoutes({
    dataRoot: SURFCORE_DIR,
    getWechatConfig: getWechatConfigNow,
    readBody: readBodyCached,
    log,
    // P74-S5 R14：wx_wait_for_messages 走统一聊天引擎；未读/定向唤回钩子懒引用稍后创建的 wechatRuntime。
    chatRuntime,
    // P74-S5 R15：统一发送节奏（cfg.socialV2.send.pacing；WeChat outbox 也走它）。
    getPacingConfig: () => { try { return loadConfig()?.socialV2?.send?.pacing || null; } catch { return null; } },
    chatOps: {
      readUnread: (key) => { try { return wechatRuntime.peekUnread(key); } catch { return { ok: false, messages: [] }; } },
      ackDelivered: (key, ids) => { try { return wechatRuntime.ackWaitDelivered(key, ids); } catch { return { ok: false }; } },
    },
  });
  // P73-S5：微信运行态根（独立于 QQ 的 state；由运行时自己读写 state/wechat-runtime.json 与 wechat-sessions.json）。
  const wechatStateDir = path.join(SURFCORE_DIR, 'state');
  const listCharactersSafe = () => { try { return listCharacters() || []; } catch { return []; } };
  const readProfileAny = (arg) => {
    try {
      const dir = typeof arg === 'string' ? arg : arg?.dir;
      return dir ? readCharacterProfileRaw({ dir }) : null;
    } catch { return null; }
  };
  // 托管小助手的 expected-account：优先当前角色绑定的小号，其次任一角色的 profile.wechat.account。
  const wechatExpectedAccount = () => {
    try {
      const cur = readCurrentCharacter?.();
      const currentAccount = cur?.dir ? String(readProfileAny(cur)?.wechat?.account || '').trim() : '';
      if (currentAccount) return currentAccount;
      for (const ch of listCharactersSafe()) {
        const account = String(readProfileAny(ch)?.wechat?.account || '').trim();
        if (account) return account;
      }
    } catch {}
    return '';
  };
  const wechatHelperSupervisor = createWechatHelperSupervisor({
    dataRoot: SURFCORE_DIR,
    repoRoot: ROOT,
    getConfig: () => { try { return loadConfig(); } catch { return cfg; } },
    resolveExpectedAccount: wechatExpectedAccount,
    log,
  });
  // P73-S5：微信运行时**不能**和 QQ 共用同一个 NodeApiClient 的 remote.mux：事件泵的 _muxSendOpen 是单槽，
  // 第二个 mux 连接会抢走 QQ 后开 session 的 follow 推送（QQ 收不到新会话事件）。真实 DSH 下给微信运行时
  // 单独建一个同配置客户端（独立 _desiredFollows/_muxSendOpen）；测试注入的假 api 不是 NodeApiClient，原样用。
  let wechatApi = api;
  try {
    if (api instanceof NodeApiClient && cfg?.dsh?.baseUrl) {
      wechatApi = new NodeApiClient(cfg.dsh.baseUrl, undefined, {
        token: cfg.dsh.authToken,
        tokenExplicit: cfg.dsh.authTokenExplicit === true,
        header: cfg.dsh.authHeader,
        prefix: cfg.dsh.authPrefix,
        allowRemote: cfg.dsh.allowRemote === true,
      });
    }
  } catch { wechatApi = api; }
  // P74-S6 R17：群聊策略运行时（读写 <角色>/subsystems/chat-policies.json；主人 HTTP 与 QQ/微信适配器共用）。
  const chatPolicyRuntime = createChatPolicyRuntime({ log: (message) => log(message) });
  const wechatRuntime = createWechatRuntime({
    dataRoot: SURFCORE_DIR,
    stateDir: wechatStateDir,
    getConfig: () => { try { return loadConfig(); } catch { return cfg; } },
    svc: wechatToolRoutes.runtime,
    api: wechatApi,
    listCharacters: listCharactersSafe,
    readProfile: readProfileAny,
    log,
    repoRoot: ROOT,
    dshHome: DSH_HOME,
    readFingerprints: () => { try { return readPresetFingerprints(ROOT); } catch { return {}; } },
    helperSupervisor: wechatHelperSupervisor,
    findCommand: (chDir, id) => { try { return listCommands(chDir).find((item) => item.id === id) || null; } catch { return null; } },
    chatRuntime,
    chatPolicyRuntime,
  });
  const wechatOverviewRoutes = createWechatOverviewRoutes({ runtime: wechatRuntime, log });
  // P73-S7：控制台受控端点（小助手启停/重启、朋友圈预览/刷新/手动动作）；走控制台令牌鉴权，直接调同一 runtime/svc。
  const wechatControlRoutes = createWechatControlRoutes({
    runtime: wechatRuntime,
    svc: wechatToolRoutes.runtime,
    readBody: readBodyCached,
    log,
  });
  const wechatNoteRoutes = createWechatNoteRoutes({
    readBody: readBodyCached,
    svc: wechatToolRoutes.runtime,
    currentCharacterDir,
    characterDirForToken: (token) => resolveRequestCharacterByToken(token),
    characterDirById: (id) => {
      try { return String(listCharactersSafe().find((item) => item.id === id)?.dir || ''); } catch { return ''; }
    },
    log,
  });
  // 运行只写状态/发请求，不在这里启动：listen() 里按环境守卫启动定时器（SURFCORE_SKIP_AUTOSTART=1 不自动起）。
  const wechatDispatchCommand = async (command, characterDir) => wechatRuntime.dispatchCommand(command, characterDir);
  const subsystemRoutes = createSubsystemRoutes({
    readBody: readBodyCached,
    readCurrentCharacter, currentCharacterDir,
    principalFor: (key, token, characterDir) => principalForKey(key, token, { characterDir: characterDir || currentCharacterDir(), qqTokenOk: agentTokenOk }),
    resolveRequestCharacter: resolveRequestCharacterByToken,
    // P58-R13：前台锁。桥接独立进程读同一份 data/state/fleet.json；单角色/无名册时 gate 直接放行。
    readFleet: () => {
      try { return JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'fleet.json'), 'utf8')); } catch { return null; }
    },
    resolveBiliOwner: biliOwnerGateInfo,
    characterNameOf: (id) => {
      try { return String(listCharacters().find((item) => item.id === id)?.name || ''); } catch { return ''; }
    },
    // home_subsystem 每次重新读 config：宿主保存开关后桥接不重启也能看到。
    getCfg: () => { try { return loadConfig(); } catch { return cfg; } },
    deliverPrompt: (key, text, opts) => deliverPrompt(key, text, opts),
    // P73-S5：target=wechat 派单 → 微信运行时排一个 command 唤醒（tick 投递，走 wechat:command 场景）。
    dispatchWechat: (command, characterDir) => wechatDispatchCommand(command, characterDir),
    stateDir: STATE_DIR,
    notifyOwner: async (text) => {
      // 主循环 5 秒没回应时给主人私聊一条；同一类提示 5 分钟最多一次。
      if (Date.now() - lastOwnerBusyNoticeAt < 5 * 60_000) return { ok: false, skipped: 'rate' };
      const owner = String(cfg.ownerQQ ?? '').trim();
      if (!owner) return { ok: false, skipped: 'no-owner' };
      lastOwnerBusyNoticeAt = Date.now();
      try { return await sendToQQ(`private:${owner}`, text); } catch { return { ok: false }; }
    },
    log,
  });
  const socialV2MemoryRoutes = createSocialV2MemoryRoutes({
    readBody: readBodyCached,
    agentTokenOk, v2SessionAllowed, v2ToolEnabled,
    getSocialV2State, appendMemoryV2, formatMemoryV2, saveSocialV2State,
    redactKnownTokensOnly,
  });
  const stickerAdminRoutes = createStickerAdminRoutes({
    getCfg: () => cfg,
    readBody: readBodyCached,
    syncStickerLibrary,
    getStickerEntries,
    getStickerSyncedAt,
    getStickerStoreWritable: () => stickerStoreWritable,
    formatStickerList, applyStickerNoteV2, setStickerRemarkV2,
  });
  const tokenHandler = createTokenHandler({
    tokenLedger, priceTable, bridgeDailyUsage, bridgeBudgetLimits,
    evaluateBudget, localDayStart, log,
  });
  const sendRoutes = createSendRoutes({
    readBody: readBodyCached,
    getCfg: () => cfg, getCurrentMode: () => currentMode, getSocialV2: () => socialV2,
    agentTokenOk, v2ToolEnabled, shouldBlockSilentReply, modeAllowed,
    getSocialV2State, resolveReplyTargetV2, sendRateLimitInfo, reportLimitEvent,
    sendMessagesV2, recordSentMessagesV2, saveSocialV2State, scheduleReplyCheckV2,
    log, appendActivity, unquoteJsonString, SENSITIVE_RE,
  });
  const imageRoutes = createImageRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    agentTokenOk, modeAllowed, v2ToolEnabled,
    findMessageMedia, fetchMediaData, log,
  });
  const notificationRoutes = createNotificationRoutes({
    getCfg: () => cfg, getCurrentMode: () => currentMode,
    readBody: readBodyCached,
    agentTokenOk, modeAllowed, redactKnownTokensOnly,
    readLimitMutes, readBiliTimeoutMutes, LIMIT_MUTE_FILE, atomicWriteJson, gateEvents,
    getBot: () => bot, withTimeout, text, escapeCqText, SEND_TIMEOUT_MS, log, SENSITIVE_RE,
  });
  const lifecycleRoutes = createLifecycleRoutes({
    readBody: readBodyCached,
    STATE_DIR, path, api, unwrap, log,
    clearAllSocialV2Timers, clearSocialV2Timers,
    drainAllPromptQueues, drainPromptQueue, getSocialV2: () => socialV2,
    getState: () => state, bumpSessionEpoch,
    getModelAppliedSessions: () => modelAppliedSessions, getModelAppliedKeys: () => modelAppliedKeys,
    getSeenForwardIds: () => seenForwardIds, sessionPromises, reverse, collectors,
    sendToolSucceededSessions, pendingSendToolCalls, v2TurnStartAt, turnLeaseNoted,
    toolCallNames, pending, cancelPendingEntry, queued, queuedHintAt,
    messageMediaStore,
    pendingWakeKeys, wakeConfigUpdatedKeys,
    markReadCalledKeys, wakeConfigMissCount, forgetAgentToken,
    saveSocialV2State, saveState, withTimeout, DSH_CONTROL_TIMEOUT_MS,
    CONVERSATION_TOKENS, KNOWN_AGENT_TOKENS, fs, ACTIVITY_LOG, releaseLock,
    scheduleRestart: (fn) => setTimeout(fn, 500), exit: (code) => process.exit(code),
  });
  const memoryCardRoutes = createMemoryCardRoutes({
    getCfg: () => cfg, readBody: readBodyCached,
    memoryCardNotifyAt, getBot: () => bot,
    withTimeout, text, escapeCqText, SEND_TIMEOUT_MS, log, auditOwner,
  });
  const biliAuthorizeRoutes = createBiliAuthorizeRoutes({
    readBody: readBodyCached,
    listCharacters,
    resolveCharacterByToken: resolveRequestCharacterByToken,
    readProfile: readCharacterProfileRaw,
    readCurrentCharacter,
    isCharacterEnabled: biliCharacterEnabled,
    log,
  });
const chatPolicyRoutes = createChatPolicyRoutes({
  readBody: readBodyCached,
  readCurrentCharacter,
  currentCharacterDir,
  characterDirById: (id) => { try { return String(listCharactersSafe().find((item) => item.id === id)?.dir || ''); } catch { return ''; } },
  runtime: chatPolicyRuntime,
  log,
});
const bridgeRoutes = createBridgeRouteMap({
  lifeRoutes: lifeRoutes,
  chatPolicyRoutes,
  // P74-R9：共享发送/派单出口的 life gate（与交付 handler 级共用 routeLifeGate；按目标 key/角色目录读 life.json）。
  lifeGate: async (req, url) => routeLifeGate(req, url),
    biliRoutes: biliRoutes,
    biliAuthorizeRoutes: biliAuthorizeRoutes,
    adminRoutes: adminRoutes,
    roleRoutes: roleRoutes,
    presetRoutes: presetRoutes,
    planAlarmRoutes: planAlarmRoutes,
    dshModelRoutes: dshModelRoutes,
    socialV1Routes: undefined,
    voiceRoutes: voiceRoutes,
    voiceSendRoutes: voiceSendRoutes,
    ownerDeliveryRoutes: ownerDeliveryRoutes,
    consoleHandlers: consoleHandlers,
    socialV2InfoRoutes: socialV2InfoRoutes,
    socialV2AdminRoutes: socialV2AdminRoutes,
    socialV2SessionRoutes: socialV2SessionRoutes,
    socialV2ReadRoutes: socialV2ReadRoutes,
    socialV2GroupRoutes: socialV2GroupRoutes,
    socialV2SendRoutes: socialV2SendRoutes,
    socialV2StickerTools: socialV2StickerTools,
    socialV2StickerSend: socialV2StickerSend,
    socialV2ObserveRoutes: socialV2ObserveRoutes,
    socialV2WaitRoutes: socialV2WaitRoutes,
    socialV2HomeToolRoutes: socialV2HomeToolRoutes,
    socialV2QqNoteRoutes: socialV2QqNoteRoutes,
    socialV2TokenRoutes: socialV2TokenRoutes,
  subsystemRoutes: subsystemRoutes,
    socialV2MemoryRoutes: socialV2MemoryRoutes,
    lifecycleRoutes: lifecycleRoutes,
    notificationRoutes: notificationRoutes,
    imageRoutes: imageRoutes,
    sendRoutes: sendRoutes,
    memoryCardRoutes: memoryCardRoutes,
    stickerAdminRoutes: stickerAdminRoutes,
    tokenHandler: tokenHandler,
    wechatToolRoutes: wechatToolRoutes,
    wechatOverviewRoutes: wechatOverviewRoutes,
    wechatControlRoutes: wechatControlRoutes,
    wechatNoteRoutes: wechatNoteRoutes,
  });
  let server = null;
  /**
   * P59-R11：`qq_*` 工具面的通道闸门（只对「活跃 QQ 会话令牌 + qq 会话 key」生效）。
   * 子系统令牌（home_*）不是 QQ 会话令牌，直接放行给各路由自己的 principal 校验。
   * 多通道下：key 的号没有通道 → QQ_CHANNEL_NOT_SET；通道没连上 → QQ_CHANNEL_OFFLINE；
   * 单通道保持 1.17.0 的旧行为（发送失败由既有发送路径回报）。
   */
  const requestChannelGate = ({ url, headers = {}, body = null, method = 'GET' } = {}) => {
    try {
      const pathname = String(url?.pathname ?? '');
      if (!pathname.startsWith('/api/socialV2/')) return null;
      const token = String(headers['x-agent-token'] ?? '').trim();
      if (!token || !isLiveAgentToken(token)) return null;
      const key = String((method === 'GET' ? url?.searchParams?.get('key') : body?.key) ?? '').trim();
      if (!parseSessionKey(key)) return null;
      return qqToolChannelGate(channels, key, {
        primaryUin,
        requireOnline: channels.size > 1,
        channelBlockedCode,
      });
    } catch {
      return null;
    }
  };
  const handleRequest = createConsoleRequestHandler({
    getConsoleToken: auth.getConsoleToken, getPort: () => port, getServer: () => server,
    getCfg: () => cfg, getSocialV2: () => socialV2, getCurrentMode: () => currentMode, getDshReady,
    getOwnerAudit: () => ownerAudit, getStickerStoreWritable: () => stickerStoreWritable,
    closureStatus, agentTokenOk, isLiveAgentToken, isAllowedHost, isSameOrigin, tokenMatches,
    isSubsystemToken: (token) => {
      // P58-R11：多角色时令牌可能属于任一角色；先逐角色反解，再回落当前角色。
      if (resolveRequestCharacterByToken(token)) return true;
      const dir = currentCharacterDir();
      if (!dir) return false;
      // 必须覆盖全部子系统；漏掉 paint 时 home_* 会在控制台前置关卡被误杀成
      // “智能体调用携带的会话令牌无效”，而子系统路由自己的 principal 检查其实能过。
      if (['main', 'wechat', 'bili', 'work', 'paint'].some((id) => verifyPrincipalToken(dir, id, token))) return true;
      // P73-S5：home_wechat_note 用 S4 微信会话令牌（wxs_...）作 x-agent-token。这里只放行控制台前置关卡；
      // 各路由自己仍做真正的鉴权（/api/wechat/note 校验会话令牌绑定 key；/api/socialV2/* 的 principal 校验不认 wxs_*）。
      try {
        const verified = wechatToolRoutes.runtime.verifyWechatSessionToken(token, { touch: false });
        if (verified?.ok === true) return true;
      } catch {}
      return false;
    },
    sendJsonResponse, readJsonBody: readBodyCached, log, SECURITY_HEADERS, fs, path, ROOT, bridgeRoutes,
    // P59-R11：qq_* 工具的通道闸门（多通道时禁止静默改用主通道）。
    requestChannelGate,
    getSocialV2State, assessClosureV2, closureConfigV2, readActivityTail, readRoleState,
    snowlumaHealthSnapshot, wakeGuardSnapshot,
    getQueues: () => buildQueueSnapshot({ promptQueues, retryQueues: queued, pendingWakeKeys, outbox }),
    // P15-R2：安全事件写到项目 state/security-events.jsonl，与插件安全页共用同一种格式。
    stateDir: STATE_DIR,
  });
  return {
    /** 启动控制台 HTTP（原 startConsoleServer() 的 listen 部分；返回 http.Server）。 */
    listen() {
      server = listenConsole({ http, port, handleRequest, log });
      // P73-S5：微信运行时的定时 tick（轮询入站/outbox/健康/回合看门狗）。测试环境用 SURFCORE_SKIP_AUTOSTART=1 不自动起；
      // 没有 config / wechat 关闭时 tick 自己快速返回，不轮询不唤醒。
      try {
        if (process.env.SURFCORE_SKIP_AUTOSTART !== '1') wechatRuntime.start();
      } catch (error) { log(`[wechat] 运行时启动失败（不影响 QQ/控制台）：${String(error?.message ?? error).slice(0, 120)}`); }
      return server;
    },
    /** 关闭控制台 HTTP；未启动/已关闭时是空操作。 */
    close() {
      try { server?.close(); } catch {}
      server = null;
      try { wechatRuntime.stop(); } catch {}
      try { chatRuntime.stop(); } catch {}
    },
    /** P73-S5：微信运行时（宿主/测试可直接 tick；页面/宿主只读 overview()）。 */
    wechatRuntime,
    /** P74-S5：统一聊天引擎运行时（等待/补发/lease；按角色目录持久化）。 */
    chatRuntime,
  };
}
