// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as forward from '../src/forward.js';
import * as selfIdentity from '../src/self-identity.js';
import * as sticker from '../src/sticker-lib.js';
// P61-R13：表情库的表情推荐依赖语义层（ensureStickerIndex/rankStickers/buildStickerMatchHint/detectEmotions），
// 以前 VM 里缺这几个绑定，启动补编号那段一直静默走 catch；现在表情库工厂把函数当值传给模块，必须注入。
import * as stickerSemantics from '../src/sticker-semantics.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as voiceLib from '../src/send-voice-lib.js';
import * as voiceDiagnostics from '../src/voice-diagnostics.js';
import * as allowlist from '../src/allowlist.js';
import * as callname from '../src/callname.js';
import * as personaIdentity from '../src/persona-identity.js';
import { SECURITY_HEADERS, isAllowedHost, isSameOrigin, tokenMatches } from '../src/bridge/http-security.js';
// P40：bridge.js 用 MCP_PREFIX 拼发送工具正则/剥前缀；VM 里靠 context 注入提供绑定。
import { MCP_PREFIX } from '../src/tool-scope.js';
// P15-R3：桥接写日志前会读「日志内容开关」；VM 里靠 context 注入，必须在这里放进去。
import * as logContentPolicy from '../src/log-content-policy.js';
import * as mailbox from '../src/subsystems/mailbox.js';
import * as subsystemState from '../src/subsystems/state.js';
import * as qqPromise from '../src/qq-promise.js';
import { sendJsonResponse, readJsonBody } from '../src/bridge/http-kit.js';
import { createBridgeRouteTable } from '../src/bridge/route-table.js';
// P59-R10：多通道纯逻辑 / 装配辅助 / 旧键迁移（VM 里 import 被剥掉，必须注入）。
import { maskUin } from '../src/qq-channels.js';
import {
  loadChannelPlan as loadChannelPlanReal,
  channelForSessionKey, channelForEvent, channelForCharacter, primaryChannelOf, channelsForStatus,
} from '../src/bridge/channels.js';
import { runChannelKeyMigration } from '../src/bridge/channel-migration.js';
import { parseSessionKey, makeSessionKey, sessionKind, sessionId } from '../src/qq-key.js';
import { createBiliRoutes } from '../src/bridge/routes/bili.js';
import { createAdminRoutes } from '../src/bridge/routes/admin.js';
import { createRoleRoutes } from '../src/bridge/routes/roles.js';
import { createPresetRoutes } from '../src/bridge/routes/presets.js';
import { createPlanAlarmRoutes } from '../src/bridge/routes/plan-alarms.js';
import { runSkillCode, runSkillCodeSync } from '../src/skill-runner.js';
import { createDshModelRoutes } from '../src/bridge/routes/dsh-model.js';
import { createVoiceRoutes } from '../src/bridge/routes/voice.js';
import { createVoiceSendRoutes } from '../src/bridge/routes/voice-send.js';
import { createConsoleHandlers } from '../src/bridge/routes/console.js';
import { createSocialV2InfoRoutes } from '../src/bridge/routes/social-v2-info.js';
import { createSocialV2AdminRoutes } from '../src/bridge/routes/social-v2-admin.js';
import { createSocialV2SessionRoutes } from '../src/bridge/routes/social-v2-session.js';
import { createSocialV2ReadRoutes } from '../src/bridge/routes/social-v2-read.js';
import { createSocialV2GroupReadRoutes } from '../src/bridge/routes/social-v2-groups.js';
import { createSocialV2SendRoutes } from '../src/bridge/routes/social-v2-send.js';
import { createSocialV2StickerTools } from '../src/bridge/routes/social-v2-sticker-tools.js';
import { createSocialV2StickerSendRoutes } from '../src/bridge/routes/social-v2-sticker-send.js';
import { createSocialV2ObserveRoutes } from '../src/bridge/routes/social-v2-observe.js';
import { createSocialV2WaitRoutes } from '../src/bridge/routes/social-v2-wait.js';
import { createSocialV2HomeToolRoutes } from '../src/bridge/routes/social-v2-home-tools.js';
// P59-R16：群发言同步闸门（bridge.js 顶层 new 它；VM 里 import 被剥掉，必须注入）。
import { createGroupSpeechGate } from '../src/bridge/group-speech-gate.js';
import { createBiliAuthorizeRoutes } from '../src/bridge/routes/bili-authorize.js';
import { resolveBiliAccountOwner } from '../src/bili-account.js';
import { createSocialV2QqNoteRoutes } from '../src/bridge/routes/social-v2-qq-note.js';
import { createSocialV2TokenRoutes } from '../src/bridge/routes/social-v2-token.js';
import * as tokenOfficial from '../src/token-official.js';
import { createSubsystemRoutes } from '../src/bridge/routes/subsystems.js';
import { principalForKey } from '../src/subsystems/principal.js';
import { requireCapability } from '../src/subsystems/capabilities.js';
import { addInnerRequest, readInnerRequests } from '../src/subsystems/requests.js';
import { formatSessionTitle } from '../src/subsystems/registry.js';
import { appendShortMemory, appendLongMemory, appendKeyMemory, appendCommentMemory, migrateMemory } from '../src/memory-write-service.js';
import { promptModuleBody, promptModuleExtra } from '../src/prompt-modules.js';
import { createSocialV2MemoryRoutes } from '../src/bridge/routes/social-v2-memory.js';
import { createSendRoutes } from '../src/bridge/routes/send.js';
import { createImageRoutes } from '../src/bridge/routes/images.js';
import { createNotificationRoutes } from '../src/bridge/routes/notifications.js';
import { createLifecycleRoutes } from '../src/bridge/routes/lifecycle.js';
import { createMemoryCardRoutes } from '../src/bridge/routes/memory-card.js';
import { createOwnerDeliveryRoutes } from '../src/bridge/routes/owner-delivery.js';
import { normalizeDeliveryConfig } from '../src/owner-delivery.js';
import {
  listPending as listPendingDeliveries,
  inspectItem as inspectDeliveryItem,
  recordDelivery,
  recordFailure as recordDeliveryFailure,
  findDelivered,
  rateCheck as deliveryRateCheck,
  commitSendTime as commitDeliverySendTime,
  recentRecords as recentDeliveries,
  fetchWebImage,
  deleteTempFile as deleteDeliveryTemp,
  flushFailedDeliveries,
} from '../src/owner-delivery-store.js';
import { createInboundHandler } from '../src/bridge/inbound.js';
import { createAuditOnce } from '../src/bridge/audit-once.js';
// P74-S6 R18：bridge.js 内联代码用到群策略运行时与生命总闸读取；夹具注入真模块。
import { createChatPolicyRuntime } from '../src/conversation/chat-policy-runtime.js';
import { isLifeSleeping as isLifeSleepingForPolicy } from '../src/life-gate.js';
import { createMediaService } from '../src/bridge/media.js';
import { reconcileSessionPolicies as reconcileSessionPoliciesService } from '../src/bridge/session-policies.js';
import { createConsoleAuth } from '../src/bridge/console-auth.js';
import { listenConsole } from '../src/bridge/console-listen.js';
import { createTurnService } from '../src/bridge/turn.js';
import { createWakeService } from '../src/bridge/wake.js';
import { createWakeTimerService } from '../src/bridge/wake-timers.js';
import { createHistoryService } from '../src/bridge/history.js';
import { createPromptService } from '../src/bridge/prompt.js';
import { createSocialV2StateService } from '../src/bridge/social-v2-state.js';
import { createLifecycleService } from '../src/bridge/lifecycle.js';
import { createTokenHealService } from '../src/bridge/token-heal.js';
import { createConsoleRequestHandler } from '../src/bridge/console-server.js';
import { createBridgeRouteMap } from '../src/bridge/route-assembly.js';
import { createConsoleBoot } from '../src/bridge/console-boot.js';
// P60-R6：发送链路整段搬进 src/bridge/send-chain.js（VM 里 import 被剥掉，注入真模块 + 顶层纯助手）。
// createSendChain 的装配语句仍在 bridge.js 源码里（main 内），deps 由 VM 词法作用域提供，跨 realm 调函数没问题。
import { createSendChain, escapeCqText, isSilentMarker, isSendToolName, unquoteJsonString } from '../src/bridge/send-chain.js';
// P60-R7：通道健康/重连整块搬进 src/bridge/channel-health.js（VM 里 import 被剥掉，注入真模块）。
// 装配语句仍在 bridge.js 源码里（main 内），deps 由 VM 词法作用域提供，跨 realm 调函数没问题。
import { createChannelHealth } from '../src/bridge/channel-health.js';
// P61-R11：配置读/原子写/备份 + loadConfig 搬进 src/bridge/config-io.js（VM 里 import 被剥掉，注入真模块）。
// 装配语句仍在 bridge.js 源码里（顶层），deps 由 VM 词法作用域提供，跨 realm 调函数没问题。
import { createConfigIo } from '../src/bridge/config-io.js';
// P61-R12：人格/预设清单 + 发送守卫（鱼群保护、Token 防爆破/额度）搬进 src/bridge/roles.js / send-guards.js。
// 装配语句仍在 bridge.js 源码里（roles 在顶层、send-guards 在 main 内），deps 由 VM 词法作用域提供。
import { createRoles } from '../src/bridge/roles.js';
import { createSendGuards } from '../src/bridge/send-guards.js';
// P61-R13：表情库 / 主流程胶水 / 群目录与引用解析搬进 src/bridge/sticker-store.js、main-glue.js、chat-support.js。
// 装配语句仍在 bridge.js 源码里（main 内），deps 由 VM 词法作用域提供。
import { createStickerStore } from '../src/bridge/sticker-store.js';
import { createMainGlue } from '../src/bridge/main-glue.js';
import { createChatSupport } from '../src/bridge/chat-support.js';
import { attachBotRuntime } from '../src/bridge/bot-runtime.js';
import { createStickerAdminRoutes } from '../src/bridge/routes/stickers.js';
import { createTokenHandler } from '../src/bridge/routes/tokens.js';
import { synthesizeToFile } from '../src/voice-tts.js';
import * as presetPrompt from '../src/preset-prompt.js';
import * as fishGuard from '../src/fish-guard.js';
import * as tokenGuard from '../src/token-guard.js';
import * as tokenBudget from '../src/token-budget.js';
import * as turnGuard from '../src/turn-guard.js';
import * as gateEvents from '../src/gate-events.js';
import * as dshModelFollow from '../src/dsh-model-follow.js';
import * as commandSpam from '../src/command-spam.js';
import * as adminIdentity from '../src/admin-identity.js';
import * as questionAnswers from '../src/question-answers.js';
import * as ownerAudit from '../src/owner-audit.js';
import * as roleCard from '../src/role-card.js';
import * as personaLayers from '../src/persona-layers.js';
import { homeAddresses } from '../src/character-home-pointer.js';
import { buildContextSnapshot } from '../src/context-snapshot.js';
import * as wakePolicy from '../src/wake-policy.js';
import * as groupPolicy from '../src/group-policy.js';
import * as actionPlanner from '../src/action-planner.js';
import * as sessionMap from '../src/session-map.js';
import * as dshHealth from '../src/dsh-health.js';
import * as contextTelemetry from '../src/context-telemetry.js';
import * as memoryCard from '../src/memory-card.js';
// P74-R3：bridge.js 的旧 memory-card 兼容读会问 memory-policy.resolveMemoryReader；VM 无模块解析，显式注入。
import * as memoryPolicy from '../src/role-runtime/memory-policy.js';
import * as characterStore from '../src/character-persona.js';
import * as characterCardStore from '../src/character-card-store.js';
import * as characterCard from '../src/character-card.js';
import * as modelVisibility from '../src/model-visibility.js';
import * as innerState from '../src/inner-state.js';
import * as skills from '../src/skills.js';
import * as memoryV2 from '../src/memory-v2.js';
import * as characterHomeGuard from '../src/character-home-guard.js';
import * as biliCard from '../src/bili-card.js';
import * as historyCatchup from '../src/history-catchup.js';
import * as conversationClosure from '../src/conversation-closure.js';
import { fetchVideoInfo } from '../src/bili-api.js';
import * as stateAcl from '../src/state-acl.mjs';
import * as qqAt from '../src/qq-at.js';
import * as modelOptions from '../src/model-options.js';
import { createBiliMemory } from '../src/bili-memory.js';
import { createOutbox } from '../src/outbox.js';
import { buildQueueSnapshot } from '../src/bridge/queue-snapshot.js';
import { CONFIG_SECRET_PATHS, decodeConfigSecrets, encodeConfigSecrets } from '../src/config-secrets.js';
import * as configCache from '../src/config-cache.js';
import * as configLock from '../src/config-lock.js';
import { isLoopbackBaseUrl, assessDshEndpoint } from '../src/dsh-port.js';
import { unwrap, createTurnCollector } from '../src/dsh-client.js';
import { ensureWorkspace as ensureDshWorkspace, migrateWorkspaceSet } from '../src/subsystems/workspace.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** 0.1s / 16k 单声道的最小 wav（只要头正确，voice-tts 就不会当成空文件）。 */
function wavFixture() {
  const n = 1600;
  const data = Buffer.alloc(n * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24);
  h.writeUInt32LE(32000, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

export async function bridgeHarness({ config = {}, savedState, files = {}, globals = {}, history = {}, currentCharacter = null } = {}) {
  // 每次 harness 都是新临时目录；清掉上一个夹具可能留下的 config 缓存。
  configCache.clearConfigCache();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  const harnessConfig = {
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false }, ...config,
  };
  // 旧审计用例按“每条消息都能醒”写；Token 防爆破默认会让部分用例被 2 分钟间隔拦住。
  // 这里默认关掉，专门的 test-token-guard 覆盖开启逻辑，需要开启的用例显式覆盖。
  harnessConfig.socialV2 = { tokenGuard: { enabled: false }, ...(config.socialV2 ?? {}) };
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify(harnessConfig));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  // 额外状态文件（用于测试"启动时读到损坏/旧版文件"这类路径）。
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(temp, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], forgot: [], cancelled: [], images: [], faces: [], http: [] };
  // 语音发送在桥接里是**直接 fetch 网关**（与文本/表情共用 sendChain，但要自己带 record 段），
  // 所以这里给 VM 注入一个记录型 fetch：既不让测试真的发 QQ 消息，又能断言发出的段内容。
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    // 本地 TTS（voxd）：返回一个最小合法 wav，别让测试去连真实服务。
    if (String(url).includes('/v1/speak/file')) {
      return {
        ok: true,
        status: 200,
        headers: { get: (h) => (String(h).toLowerCase() === 'x-duration-ms' ? '1500' : null) },
        arrayBuffer: async () => wavFixture()
      };
    }
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    // 上线补历史：按会话 key 返回夹具消息（默认空），不访问真实 QQ。
    if (action === 'get_group_msg_history' || action === 'get_friend_msg_history') {
      // 夹具：history.__error 让这个接口抛错，用来验证「请求异常」路径的节流与 deps 接线。
      if (history.__error) throw new Error(String(history.__error));
      const key = action === 'get_group_msg_history' ? `group:${body.group_id}` : `private:${body.user_id}`;
      const messages = Array.isArray(history[key]) ? history[key] : [];
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { messages } }) };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: {
      follow: (id) => calls.follows.push(id),
      // NF-5：退役/重置必须退订 follow 流；测试要能断言这一步确实发生。
      forget: (id) => calls.forgot.push(id),
    },
    // settings.describe 的默认桩：没有 qq-mode 命名空间 ⇒ migrateLegacyMode() 读不到旧值。
    // 测试可覆盖它来验证「DSH 设置里的空 ownerQQ 不得覆盖 config.json」等契约。
    settings: {
      describe: async () => success({ namespaces: [] }),
      update: async () => success({ updated: true })
    },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      create: async (params) => { calls.created.push(params); return success({ sessionId: `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async () => success({}),
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    cancelTurn: async (sessionId) => { calls.cancelled.push({ cancelTurn: sessionId }); return { ok: true }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot {
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k3ioAAAAASUVORK5CYII=' };
    }
    async fetchFaceEntity(id) { calls.faces.push(id); return null; }
    async request() { return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] }; }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2.voice = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  // P60-R5：console 装配语句在 main 末尾（startDshWatch 之后），而 harness 在 attachBotRuntime 处
  // 注入 return 提前结束 main；把装配语句挪到 return 之前，保持「启动时装配一次、测试可按需再 listen」。
  const consoleCall = source.match(/^\s*const consoleServer = createConsoleBoot\(\{[\s\S]*?\}\)\.listen\(\);\s*$/m);
  if (!consoleCall) throw new Error('audit-bridge-harness: 找不到 createConsoleBoot 装配语句');
  source = source.replace(consoleCall[0], '');
  source = source.replace(/^\s*attachBotRuntime\((?:channel\.bot|bot), \{/m, `
  ${consoleCall[0].trim()}
  // 夹具的 console 是随机端口；unref 让测试进程不被这个 listener 拖住不退出（测试仍可按需请求）。
  try { consoleServer.unref?.(); } catch {}
  return {
    ensureSession, resolvePresetName, deliverPrompt, drainPromptQueue,
    sendToQQ, sendStickerV2, handleIncoming, cfg, state, api, promptQueues,
    chatPolicyRuntime, currentCharacterDir, isConversationBusyV2,
    getSocialV2State, appendSocialV2Message, recordSentMessagesV2, flushSocialV2State, saveSocialV2State, lastSendSucceeded,
    fishChatWindows, evaluateConversationFishGuard, fishGuardSendBlock, recordFishWindow,
    tokenGuardWakeBlock, tokenGuardSendBlock, bridgeDailyUsage, bridgeBudgetLimits,
    buildWakePromptV2, buildWakeSnapshotV2, wakeFoldedNoticeV2, sendWakePromptV2, socialV2,
    currentRoleHint, currentRoleHintV2, adminPromptLine, ownerMessageTag,
    memoryCardPromptBlock, recordMemoryInboxEvent, recordSelfMemoryEvent,
    migrateLegacyMode, modeAllowed, trackTurnEvent, replayPendingWakeReasonsV2,
    // 人的黑名单（deny.users）：入站按发送者拦截，见 test-blacklist.mjs
    senderBlocked, handlePokeNotice,
    collectors, setupSleepTimerV2,
    getInitialPrompt, setInitialPrompt, loadInitialPrompts, formatInitialPromptV2,
    initialPrompts, initialPromptMaxChars,
    extractMediaFromSegments, segmentsToText, fetchOneBotImage, fetchMediaData, resolveMediaList,
    emojiCdnCandidates, mediaFallbackText, getImageDimensions, acceptImageBuffer, MAX_MEDIA_BYTES, bot,
    isConversationBusyV2, v2TurnStartAt, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    settingFromDshNamespace, selfIdentityTextV2, buildWakeReminderPromptV2,
    getMode() { return currentMode; },
    setSnowlumaHealth(patch = {}) { Object.assign(channelHealth.snowlumaHealth, patch); },
    setSelfIdentity(display, id) {
      selfDisplayName = String(display ?? '');
      selfUserId = String(id ?? '');
      selfNickname = selfDisplayName.toLowerCase() || 'deepseek';
    },
    flushQueue, retireSession,
    // NF-5：/reset 收口断言用（按 key 的语音上下文、模型映射、forward 去重）。
    // calls 由 harness 在返回值外层合并，不能放进这段注入到 bridge 的源码里。
    sessionModels, voiceLastSpeaker, voiceOwnerAt, seenForwardIds,
    // 上线补历史：测试可手动触发，不依赖真实 WebSocket / QQ。
    runHistoryCatchUp, historyCatchUpConfig, appendHistoryCatchupV2, fetchOneBotHistory,
    // 对话收尾判断：测试可直接调内部函数（不连真 QQ）。
    closeConversationV2, assessClosureV2, closureConfigV2, closureSuppressesWake, noteClosureReopenV2,
    voiceCfg, voiceLibrary, resolveVoicePathForV2, resolveVoicePathForOperator, synthesizeVoiceText,
    voiceBudgetCheck, sendVoiceV2, sendVoiceForV2, assertOutboundAuditOk,
    setPresets(value) { dshPresetIds = value; },
    setReady(value) { dshReady = value; },
    resetEpoch() { sessionEpoch++; },
    startConsoleServer: () => consoleServer,
  };
  attachBotRuntime(bot, {`);
  const timers = new Set();
  // P16-R1：bridge.js 顶层用 src/data-home.js 解析路径；VM 里 import 被剥掉，必须注入夹具版本。
  // 夹具仍是旧布局：数据根 temp/dsh/surfcore，桥接配置 temp/config.json，运行态 temp/state。
  const fixtureHome = path.join(temp, 'dsh', 'surfcore');
  const fixtureResolution = () => ({
    program: temp,
    dshHome: path.join(temp, 'dsh'),
    home: fixtureHome,
    legacyHome: fixtureHome,
    layout: 'legacy',
    source: 'legacy',
    marker: null,
    migratedFrom: '',
    readOnly: false,
  });
  const fixtureDataPaths = () => {
    const program = temp;
    const home = fixtureHome;
    return {
      program,
      dshHome: path.join(temp, 'dsh'),
      home,
      layout: 'legacy',
      source: 'legacy',
      marker: null,
      migratedFrom: '',
      readOnly: false,
      legacyHome: home,
      pluginConfig: path.join(home, 'config.json'),
      bridgeConfig: path.join(program, 'config.json'),
      bridgeConfigExample: path.join(program, 'config.example.json'),
      biliConfig: path.join(home, 'bili.config.json'),
      state: path.join(program, 'state'),
      stateIsLegacy: true,
      characters: path.join(home, 'characters'),
      memory: path.join(home, 'memory'),
      backups: path.join(home, 'backups'),
      bili: path.join(home, 'bili'),
      pet: path.join(home, 'pet'),
      runtime: path.join(home, 'runtime'),
      extensions: path.join(home, 'extensions'),
      staging: path.join(home, 'staging'),
      updatesInbox: path.join(home, 'updates-inbox'),
      updatesApplied: path.join(home, 'updates-applied'),
      billing: path.join(home, 'billing'),
      trash: path.join(home, 'trash'),
      exports: path.join(home, 'exports'),
      roles: path.join(program, 'roles'),
      assets: path.join(program, 'assets'),
      agentPresets: path.join(program, 'dsh', 'agent-presets'),
    };
  };
  const context = vm.createContext({
    resolveDataHome: fixtureResolution,
    dataPaths: fixtureDataPaths,
    bridgeConfigFile: () => fixtureDataPaths().bridgeConfig,
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal, console: { log() {}, error() {} },
    fetch: fakeFetch,
    // P75-R6 / D5-BE-L6：桥接顶层审计节流改用有界 LRU helper（VM 里 import 被剥掉，注入真模块）。
    createAuditOnce,
    SECURITY_HEADERS, isAllowedHost, isSameOrigin, tokenMatches, MCP_PREFIX,
    // P15-R3：日志内容开关（readLogContentMode / redactForLog）在 VM 里是可注入绑定。
    ...logContentPolicy,
    // P52-R5：承诺守卫（close/记录 self 消息）与信箱/子系统状态在 VM 里靠注入。
    ...qqPromise,
    listMailbox: mailbox.listMailbox,
    sendMailbox: mailbox.sendMailbox,
    readSubsystemState: subsystemState.readSubsystemState,
    patchSubsystemState: subsystemState.patchSubsystemState,
    runSkillCode,
    runSkillCodeSync,
    sendJsonResponse, readJsonBody, createBridgeRouteTable, createBiliRoutes, createAdminRoutes, createRoleRoutes, createPresetRoutes, createPlanAlarmRoutes, createDshModelRoutes, createVoiceRoutes, createVoiceSendRoutes, createConsoleHandlers, createSocialV2InfoRoutes, createSocialV2AdminRoutes, createSocialV2SessionRoutes, createSocialV2ReadRoutes, createSocialV2GroupReadRoutes, createSocialV2SendRoutes, createSocialV2StickerTools, createSocialV2StickerSendRoutes, createSocialV2ObserveRoutes, createSocialV2WaitRoutes, createSocialV2HomeToolRoutes, createSocialV2QqNoteRoutes, createSocialV2TokenRoutes, createBiliAuthorizeRoutes, resolveBiliAccountOwner, createSubsystemRoutes, principalForKey, requireCapability, addInnerRequest, readInnerRequests, formatSessionTitle, appendShortMemory, appendLongMemory, appendKeyMemory, appendCommentMemory, migrateMemory, readPromptModuleBody: promptModuleBody, readPromptModuleExtra: promptModuleExtra, createSocialV2MemoryRoutes, createSendRoutes, createImageRoutes, createNotificationRoutes, createLifecycleRoutes, createMemoryCardRoutes, createOwnerDeliveryRoutes, normalizeDeliveryConfig, listPendingDeliveries, inspectDeliveryItem, recordDelivery, recordDeliveryFailure, findDelivered, deliveryRateCheck, commitDeliverySendTime, recentDeliveries, fetchWebImage, deleteDeliveryTemp, flushFailedDeliveries, createInboundHandler, createMediaService, createTurnService, createWakeService, createWakeTimerService, createHistoryService, createPromptService, createSocialV2StateService, createLifecycleService, createTokenHealService, createConsoleRequestHandler, createBridgeRouteMap, attachBotRuntime, createStickerAdminRoutes, createTokenHandler, reconcileSessionPoliciesService, createConsoleAuth, listenConsole, createGroupSpeechGate,
    // P60-R5：控制台整段装配搬进 src/bridge/console-boot.js（VM 里 import 被剥掉，注入真模块）。
    // 装配语句已在上面的源码预处理里挪到注入 return 之前，所以这里直接给真函数即可。
    createConsoleBoot,
    createChatPolicyRuntime, isLifeSleepingForPolicy,
    // P60-R6：真 createSendChain + 随它搬走的 4 个顶层纯助手（bridge.js 源码里已没有定义）。
    createSendChain, escapeCqText, isSilentMarker, isSendToolName, unquoteJsonString,
    // P60-R7：真 createChannelHealth（bridge.js 源码里只留装配 + 解构）。
    createChannelHealth,
    // P61-R11：真 createConfigIo（bridge.js 顶层只留 `const configIo = createConfigIo({...})` + 解构）。
    createConfigIo,
    // P61-R12：真 createRoles / createSendGuards（bridge.js 只留装配 + 解构）。
    createRoles, createSendGuards,
    // P61-R13：真 createStickerStore / createMainGlue / createChatSupport。
    createStickerStore, createMainGlue, createChatSupport,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    // DSH_HOME 指向临时目录：记忆卡的 inbox / 注入块只能写在 fixture 里，绝不能碰真实用户数据。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: { DSH_HOME: path.join(temp, 'dsh') }, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class { constructor() { return api; } },
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector, createBiliMemory, fetchVideoInfo,
    ensureDshWorkspace, migrateWorkspaceSet,
    persistSnowLumaEndpoint: () => ({ ok: true }), persistToken: () => ({ ok: true }),
    discoverSnowLumaConnection: async () => ({ ok: false, error: 'fixture' }),
    discoverOneBotConnectionForUin: async () => ({ ok: false, error: 'fixture' }),
    // P59-R10：夹具里没有角色/onebot_*.json → 空通道计划（等价于旧单通道配置）。
    loadChannelPlan: () => ({ version: 1, channels: [], issues: [], primaryUin: '' }),
    loadChannelPlanReal,
    maskUin, channelForSessionKey, channelForEvent, channelForCharacter, primaryChannelOf, channelsForStatus,
    runChannelKeyMigration, parseSessionKey, makeSessionKey, sessionKind, sessionId,
    // DSH 端口兜底：isLoopbackBaseUrl 是真身（纯函数），两条探测是桩——
    // 测试不该在宿主机上真跑 netstat / 真去连 3080。
    isLoopbackBaseUrl,
    assessDshEndpoint,
    probeDshBaseUrl: async () => true,
    discoverDshBaseUrl: async () => null,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...selfIdentity, ...sticker, ...stickerSemantics,
    ...modelPrices, ...tokenLedger, ...tokenOfficial, ...voiceLib, ...stateAcl, ...presetPrompt, ...fishGuard, ...tokenGuard,
    ...qqAt,
    ...modelOptions,
    ...dshModelFollow,
    ...commandSpam,
    createOutbox,
    buildQueueSnapshot,
    decodeConfigSecrets,
    encodeConfigSecrets,
    CONFIG_SECRET_PATHS,
    // bridge.js 的 config 读取走 config-cache（按 mtime 命中、写后失效）。
    ...configCache,
    // M-2：写 config 前要拿跨进程锁；VM 里没有 Node 模块解析，必须显式注入。
    ...configLock,
    ...voiceDiagnostics,
    ...allowlist,
    ...callname,
    ...personaIdentity,
    ...dshHealth,
    synthesizeToFile,
    ...tokenBudget,
    ...memoryPolicy,
    ...adminIdentity, ...roleCard, ...personaLayers, ...wakePolicy, ...groupPolicy, ...actionPlanner, ...sessionMap, ...contextTelemetry, ...memoryCard, ...biliCard, ...characterStore, ...characterCardStore, ...characterCard, ...modelVisibility, ...innerState, ...skills, ...memoryV2, ...characterHomeGuard, ...historyCatchup,
    homeAddresses,
    buildContextSnapshot,
    ...questionAnswers, ...ownerAudit, ...turnGuard, ...gateEvents,
    ...conversationClosure,
    // 角色系统在 fixture 里等价于「没有角色」：当前角色 null，记忆卡指向 temp/dsh/surfcore/memory。
    // 不能直接用真实 character-store 的 DSH_HOME（它在主进程 import 时已固定）。
    // P60-R8：桥接不再有自己的“前台叠加”副本；/api/status 等只认这一处注入。
    // P74-S6 R18：可选注入夹具角色（默认仍是 null；群策略接线测试传 {id,name,dir} 到临时角色目录，不碰真实 data）。
    readCurrentCharacter: () => currentCharacter,
    activePersonaFile: () => '',
    readPersonaLayerText: () => '',
    activeBiliDir: () => path.join(temp, 'dsh', 'surfcore', 'bili'),
    activePlatformStateDir: (legacyDir) => legacyDir,
    activeMemoryPaths: () => {
      const dir = path.join(temp, 'dsh', 'surfcore', 'memory');
      return {
        dir,
        json: path.join(dir, 'memory-card.json'),
        markdown: path.join(dir, 'memory-card.md'),
        promptQq: path.join(dir, 'memory-card-prompt-qq.md'),
        promptBili: path.join(dir, 'memory-card-prompt-bili.md'),
        inbox: path.join(dir, 'memory-inbox.jsonl'),
        fullJsonl: path.join(dir, 'memory-card-full.jsonl'),
        fullStats: path.join(dir, 'memory-card-full-stats.json'),
        fullJson: path.join(dir, 'memory-card-full.json'),
        fullMarkdown: path.join(dir, 'memory-card-full.md'),
      };
    },
    isCurrentEpoch: () => true,
    // ACL 收紧会 spawn icacls 去改**真实**文件系统；测试不该做这件事（同理见下面的
    // cleanupTemp / processAudioVolume 桩）。桩成成功，让 hardenStateDirAcl 走正常分支。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    // 音量靠 ffmpeg；测试环境不该真跑 ffmpeg（也不该在沙箱里 spawn）。
    // 默认桩成"按倍数记账但不转码"，调用方可用 globals 覆盖来断言真实行为。
    processAudioVolume: async (file, { volume = 1, normalize = false, loudness = 'normal' } = {}) => {
      const v = Number(volume);
      const changed = normalize === true || Math.abs(v - 1) > 1e-9;
      return {
        path: changed ? `${file}.vol` : file,
        converted: changed,
        applied: changed,
        volume: normalize ? 1 : v,
        loudness: normalize ? -16 : null,
        mode: normalize ? 'loudnorm' : (changed ? 'volume' : 'original'),
        detail: normalize ? `智能音量（响度归一 ${loudness === 'loud' ? -13 : loudness === 'quiet' ? -20 : -16} LUFS）`
          : (changed ? `音量 ${Math.round(v * 100)}%` : '原始音量')
      };
    },
    cleanupTemp: () => {},
    ...globals,
  });
  // 夹具里的 config 是明文 fixture：把编码换成恒等，避免每次写配置都起 PowerShell DPAPI
  // （单次 1~3 秒，会让走真实控制台路由的测试超时）。真实 DPAPI 由 test-config-secrets-io 覆盖。
  context.encodeConfigSecrets = (value) => value;
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  // 夹具默认模拟“SnowLuma 已连接”；通道断开用例会显式 setSnowlumaHealth({connected:false})。
  bridge.setSnowlumaHealth({ connected: true, lastSendOkAt: Date.now(), lastSendFailAt: 0 });
  bridge.setPresets(['standard', 'qq-chat', 'qq-chat-v2']);
  bridge.setReady(true);
  return { ...bridge, calls, temp, async close() {
    for (const timer of timers) clearTimeout(timer);
    try { const server = bridge.startConsoleServer?.(); if (server?.listening) server.close(); } catch {}
    fs.rmSync(temp, { recursive: true, force: true });
  } };
}
