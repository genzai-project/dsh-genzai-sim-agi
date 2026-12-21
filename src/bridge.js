// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 2026-11-08：旧浏览器控制台 public/console.html 已退役，`GET /` 只返回
// public/index.html 的迁移提示页；管理面统一走 DSH 侧栏的 GENZAI 控制台，
// 旧 /api/* 写接口保留给兼容调用。
//
// 用法：node src/bridge.js（配置经 data-home 解析为 <数据目录>/bridge.json；
// 旧布局（非数据目录）回退程序根 config.json）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveDataHome, dataPaths } from './data-home.js';
import { MCP_PREFIX } from './tool-scope.js';

import { reconcileSessionPolicies as reconcileSessionPoliciesService } from './bridge/session-policies.js';

import { addOwnerCode } from './subsystems/owner-codes.js';
import { readCommands, hasPendingRelayAsk, listCommands } from './subsystems/commands.js';
import { resetRelayTakeover } from './relay-takeover.js';

// P58-R11：按请求令牌反解角色（多角色隔离；拿不到回落当前角色）。
import { resolveCharacterByToken } from './subsystems/request-character.js';

import { formatSessionTitle } from './subsystems/registry.js';
import { readDesiredHandoff, clearDesiredHandoff, readSubsystemState } from './subsystems/state.js';
import { listMailbox, sendMailbox } from './subsystems/mailbox.js';
import { detectPromise, shouldBlockPromiseClose, promiseGuardMailText, promiseGuardRef, isPromiseGuardMail, promiseGuardSignature } from './qq-promise.js';
import { buildLiteHandoff } from './subsystems/handoff.js';
import { appendContextHandoff } from './context-handoffs.js';
import { ensureWorkspace as ensureDshWorkspace, migrateWorkspaceSet } from './subsystems/workspace.js';

// P59-R16：群发言同步闸门（读 groups.json 快照 + 内存速率；被拒让工具直接失败）。

import { resolveBiliAccountOwner } from './bili-account.js';

import { normalizeDeliveryConfig } from './owner-delivery.js';

import { createInboundHandler } from './bridge/inbound.js';
// P74-S6 R18：群聊策略持久化/调度（逐角色逐群 called|online、批处理、主动开话题）与生命总闸读取。
import { createChatPolicyRuntime } from './conversation/chat-policy-runtime.js';
import { isLifeSleeping as isLifeSleepingForPolicy } from './life-gate.js';
import { localMinuteOfDay, resolveQuietWindows, isQuietMinute } from './role-runtime/chat-policy.js';
import { createMediaService } from './bridge/media.js';
import { createTurnService } from './bridge/turn.js';
import { createWakeService } from './bridge/wake.js';
import { createWakeTimerService } from './bridge/wake-timers.js';
import { createHistoryService } from './bridge/history.js';
import { readPresetFingerprints, PRESET_FINGERPRINT_FILE } from './preset-fingerprint.js';
// P15-R3：日志内容开关（默认 off：只记事件，不落聊天/记忆原文）。
import { readLogContentMode, redactForLog } from './log-content-policy.js';

import { createPromptService } from './bridge/prompt.js';
import { createSocialV2StateService } from './bridge/social-v2-state.js';
import { createLifecycleService } from './bridge/lifecycle.js';
import { createTokenHealService } from './bridge/token-heal.js';

import { createConsoleBoot } from './bridge/console-boot.js';
import { attachBotRuntime } from './bridge/bot-runtime.js';
import {
  createSendChain, escapeCqText, isSendToolName, isSilentMarker, unquoteJsonString,
} from './bridge/send-chain.js';
import { createChannelHealth } from './bridge/channel-health.js';
import { createConfigIo } from './bridge/config-io.js';
import { createRoles } from './bridge/roles.js';
import { createSendGuards } from './bridge/send-guards.js';
import { createStickerStore } from './bridge/sticker-store.js';
import { createMainGlue } from './bridge/main-glue.js';
import { createChatSupport } from './bridge/chat-support.js';

import { execFileSync } from 'node:child_process';

import { extractPresetPrefix } from './preset-prompt.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, selectRoleText } from './role-card.js';
import { fileURLToPath } from 'node:url';
import { SnowLumaWebSocketClient, text } from '@snowluma/sdk';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken } from './dsh-client.js';
import { mdToPlain, truncateText, truncateTextTail } from './md-to-plain.js';
import { SENSITIVE_RE, SECRET_TOKEN_RE } from './sensitive.js';
import { looksLikeUnfinished } from './v2-wait.js';

import { atInfo } from './qq-at.js';
import { historyWatermark, normalizeHistoryConfig, selectMissedHistory, summarizeHistoryCatchup } from './history-catchup.js';
import { safeFetchBuffer, looksLikeImageBuffer } from './safe-fetch.js';
import { SOURCE_DSH_DEFAULT, defaultSelectionOf, effectiveChatModel } from './dsh-model-follow.js';
import { isSpamCommandText } from './command-spam.js';
import { discoverDshBaseUrl, isLoopbackBaseUrl, probeDshBaseUrl, assessDshEndpoint } from './dsh-port.js';
import { cleanupTemp, processAudioVolume } from './send-voice-lib.js';

import { discoverSnowLumaConnection, discoverOneBotConnectionForUin, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';

/**
 * 把 DSH client 的 workspace.* 包成 core workspace helper 要的 controller。
 * 所有子系统（QQ/黑话）都走这一份，不再各自 workspace.create + rename。
 */
function createWorkspaceController(api) {
  return {
    async create({ path: target }) {
      return unwrap(await api.workspace.create({ path: target }), 'workspace.create');
    },
    async rename(workspaceId, title) {
      return unwrap(await api.workspace.rename({ workspaceId, title }), 'workspace.rename');
    },
    async delete(workspaceId) {
      if (typeof api.workspace.delete !== 'function') throw new Error('workspace.delete 不可用');
      return unwrap(await api.workspace.delete({ workspaceId }), 'workspace.delete');
    },
  };
}
import { hardenDir, manualDirCommand } from './state-acl.mjs';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId } from './forward.js';
import { buildProvenanceBlock, buildSelfIdentityBlock, selfIdentityPath, migrateSelfIdentityToPrimary } from './self-identity.js';
import { resolvePriceTable, normalizeUsage, totalTokensOf } from './model-prices.js';
import { catalogChoices, pickCatalogFallback } from './model-options.js';
// P59-R10：多 QQ 通道（纯逻辑 + 装配辅助 + 旧键迁移 + key 解析）。
import { maskUin } from './qq-channels.js';
import { loadChannelPlan, channelForSessionKey, primaryChannelOf } from './bridge/channels.js';
import { runChannelKeyMigration } from './bridge/channel-migration.js';

import { parseSessionKey, makeSessionKey, sessionKind, sessionId } from './qq-key.js';

import { CONFIG_SECRET_PATHS, encodeConfigSecrets } from './config-secrets.js';
import { invalidateConfigCache, readConfigFile } from './config-cache.js';
import { withConfigLock } from './config-lock.js';
import { DEFAULT_QQ_FISH_GUARD, appendFishGuardTrigger, assessFishDensity, fishGuardReasonText, isFishName, normalizeQqFishGuard } from './fish-guard.js';
import { assessConversationClosure, classifyMessage, closeGate, closurePromptBlock, closureSuppressesWake, makeClosureRecord, normalizeClosureConfig, normalizeClosureRecord, reopenClosure } from './conversation-closure.js';
import { adminFromQqConfig, adminMarker, adminPromptBlock } from './admin-identity.js';
import { isOwnerOnlyFrame, canConsumePending, buildQuestionAnswers } from './question-answers.js';
import { createOwnerAudit } from './owner-audit.js';
import { createTokenLedger, usageOfEvent } from './token-ledger.js';
import { createTurnGuard } from './turn-guard.js';
import { createGateEventStore } from './gate-events.js';
import { pickPeerAlias, buildPeerAliasTag } from './callname.js';
import { buildPersonaIdentity, personaNameFromCard } from './persona-identity.js';
import { buildIdentityAnchor } from './identity-anchor.js';
import { evaluateWakeBudget, evaluateOutbound, isFreeWakeReason, localDayStart } from './token-guard.js';
import { blockMessage, evaluateBudget, localDayKey, readBudget, readDailyUsage } from './token-budget.js';
import { createBiliMemory } from './bili-memory.js';
import {
  appendMemoryInboxEvent, loadMemoryCard, looksNoteworthyMessage, normalizeMemoryCardConfig,
  renderMemoryCard, resolveMemoryCardPaths,
} from './memory-card.js';
import { resolveMemoryReader } from './role-runtime/memory-policy.js';
import { activeMemoryPaths, activePlatformStateDir, characterPaths, listCharacters, readCurrentCharacter, readPersonaLayerText } from './character-persona.js';
import { readCharacterCardText } from './character-card-store.js';


import { normalizeInnerState, renderInnerState, normalizeThoughtConfig, DEFAULT_PLAN_CAPS } from './inner-state.js';

import { channelFromKey } from './skill-permissions.js';
import { createAuditOnce } from './bridge/audit-once.js';
import { renderSkillPointer } from './skill-pointer.js';
import { pendingSkillRequests, resolvedSkillRequests } from './skill-requests.js';
import { readSkillRequestSeen, isSkillRequestSeen } from './skill-request-seen.js';
import { renderHomePointer, renderQqPointer } from './character-home-pointer.js';
import { readPromptGates } from './prompt-modules.js';
import { resolveOwner } from './prompt-vars.js';
import { promptGateBlock } from './prompt-gate.js';
import { subsystemModel } from './subsystems/model-config.js';

import { renderMemoryDigest } from './memory-digest.js';
import { pendingAccessLines } from './memory-access.js';
import { resolveImageInputSupport } from './model-capabilities.js';
import { appendShortMemory, migrateMemory } from './memory-write-service.js';

import { composePersonaLayers, personaSceneFromKey } from './persona-layers.js';
import { isHardDirectWakeReason, hasStrictDirectUnread } from './wake-policy.js';
import { normalizeGroupPolicy, groupTier } from './group-policy.js';

import { planClose } from './action-planner.js';
import { dedupeSessionMappings } from './session-map.js';
import { createContextTelemetry } from './context-telemetry.js';
import { createBiliDynamicsSync } from './bili-dynamics.js';
import { createBiliShareScheduler } from './bili-share-scheduler.js';
import { createBiliCardSender, normalizeCardMode } from './bili-card.js';
import { fetchVideoInfo } from './bili-api.js';
import { loadStickerStore, saveStickerStore, mergeStickerLibrary, findSticker, formatStickerList, buildStickerContext, buildStickerStrategyHint, applyStickerNote } from './sticker-lib.js';
import { buildStickerMatchHint, detectEmotions, ensureStickerIndex, rankStickers } from './sticker-semantics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// P16-R1：数据位置只由 src/data-home.js 决定（迁移前仍解析到旧布局）。
const DATA_HOME_INFO = resolveDataHome();
const DATA_PATHS = dataPaths(DATA_HOME_INFO);
const ROOT = DATA_PATHS.program;
/** 桥接配置：旧布局在程序根 config.json，新布局在 <data>/bridge.json。 */
const CONFIG_FILE = DATA_PATHS.bridgeConfig;
const BRIDGE_STATE_DIR = DATA_PATHS.state;
/** @deprecated 桥接运行态用 BRIDGE_STATE_DIR；旧名只做兼容。 */
const STATE_DIR = BRIDGE_STATE_DIR;
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const GROUP_POLICY_FILE = path.join(STATE_DIR, 'group-policy.json');
const LIMIT_MUTE_FILE = path.join(STATE_DIR, 'limit-mutes.json');
function readLimitMutes() {
  try { return JSON.parse(fs.readFileSync(LIMIT_MUTE_FILE, 'utf8')) || {}; } catch { return {}; }
}
function readBiliTimeoutMutes() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(SURFCORE_DIR, 'bili.config.json'), 'utf8'));
    return Array.isArray(cfg?.notify?.timeoutMutes) ? cfg.notify.timeoutMutes.map(String) : [];
  } catch { return []; }
}
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
// 操作者为每个会话预写的「初始提示词」（见 main() 里的 initialPrompts）。
// 单独一个文件：它属于操作者配置，不能随 social-v2.json 的会话状态一起被重置清掉。
const INITIAL_PROMPTS_FILE = path.join(STATE_DIR, 'initial-prompts.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');
// 合体插件（surfcore）用的两个单向文件：
//   · qq-public-feed.jsonl：只追加“允许群里的公开消息”，供 QQ→B站 脱敏记忆用。
//     私信永远不会写进来（handleIncoming 里只处理 kind === 'group'）。
//   · alignment-brief.md：身份对齐提示块，由插件生成，桥接在投递前置顶注入。
//     对齐高于记忆同步开关，所以它不依赖 cfg.biliBridge.memory.enabled。
const PUBLIC_FEED = path.join(STATE_DIR, 'qq-public-feed.jsonl');
const ALIGNMENT_BRIEF = path.join(STATE_DIR, 'alignment-brief.md');
// 记忆卡：插件宿主（DSH）是唯一写卡的人；桥接只追加 inbox + 读现成的 QQ 注入块。
// 位置必须和插件 paths.js 的 MEMORY_DIR 一致，否则会出现「卡在写、桥接读不到」。
const DSH_HOME = DATA_PATHS.dshHome;
// 插件（GENZAI 宿主）与桥接共享的额度目录。插件写 token-usage-daily.json，
// 桥接读它做「QQ 今日额度 / 总额度」闸门；插件没跑时回落到自己的 ledger。
// 路径由 data-home 统一解析，别在 VM 测试里落到真实 ~/.dsh。
const SURFCORE_DIR = DATA_PATHS.home;
// 角色人格：桥接进程启动时解析一次当前角色。切换角色由插件完成「停桥接 → 换指针 → 启桥接」，
// 所以这里不需要在运行中动态换路径；任务开始后也只写自己捕获的这一份目录。
const ACTIVE_CHARACTER = readCurrentCharacter();
const CHARACTER_ID = ACTIVE_CHARACTER?.id ?? '';
const CHARACTER_EPOCH = Number(ACTIVE_CHARACTER?.epoch ?? 0);
const MEMORY_CARD_PATHS = resolveMemoryCardPaths(activeMemoryPaths().dir);
const MEMORY_CARD_GROUP_PROMPTS = path.join(path.dirname(MEMORY_CARD_PATHS.promptQq), 'memory-card-prompt-qq-groups.json');
const PLATFORM_STATE_DIR = activePlatformStateDir(BRIDGE_STATE_DIR);
/**
 * P60-R8：桥接只读运行身份（唯一解析）。
 * 解析在 `src/subsystems/identity.js`（经 `character-persona.readCurrentCharacter()` 暴露）：
 * fleet.foregroundId（角色存在且 enabled）→ 否则 current.json；fleet 缺失/坏 JSON 与旧行为逐字相同。
 * QQ 归属见每个角色自己的通道、B站 归属见账号唯一主人（P59 起），都不在这里。
 */
// 容量告警私聊节流（同一档 10 分钟内最多一条；插件侧还有 12 小时的同档节流）。
const memoryCardNotifyAt = new Map();

/**
 * 桥接的**唯一**运行模式：工具仿真（内部拼写 `reserved2`）。
 *
 * P55-R3 起运行时不读、不切模式：`chat` / 一代 `reserved` / `closed-agent` 的代码分支已删，
 * 每 5 秒轮询 DSH 设置的模式读取也删了。旧值只在启动后第一次连上 DSH 时由
 * `migrateLegacyMode()` 读一次：备份 → 写回 `reserved2` → 写审计，然后不再重复。
 *
 * 内部拼写必须继续是历史拼写 `reserved2`：`currentMode === 'reserved2'` 这类判断遍布发送闸门、
 * 定时器与 preset 解析，把 `simulation` 塞进去会让它们全部变成假。
 */
const BRIDGE_MODE = 'reserved2';
/** 一次性迁移的输入值：`simulation` 是 reserved2 的历史拼写，其余三个是已退役模式。 */
const LEGACY_MODE_VALUES = Object.freeze(['chat', 'reserved', 'closed-agent', 'simulation']);
/** `state/mode.json` 里的「已迁移」标记（写入后即视为只迁过一次）。 */
const MODE_MIGRATED_AT = 'modeMigratedAt';
/** 本进程是否已经完整跑过一次迁移检查（DSH 没读到时保持 false，等下次就绪探活再试）。 */
let legacyModeMigrationRan = false;

/** 迁移备份根：开发工作区的 `_work/P55/backup` > 安装环境的 `state/r3-backup`；可用环境变量覆盖（测试）。 */
function modeBackupRoot() {
  let override = '';
  try { override = String(process.env?.GENZAI_R3_BACKUP_DIR ?? '').trim(); } catch {}
  if (override) return path.resolve(override);
  const devWork = path.join(ROOT, '..', '_work');
  try {
    // 只在本机开发工作区（项目外 _work 存在）时写那里；安装包/测试夹具不往项目外落文件。
    if (fs.existsSync(path.join(devWork, 'plans'))) return path.join(devWork, 'P55', 'backup');
  } catch {}
  return path.join(STATE_DIR, 'r3-backup');
}

/** 旧的 5 秒轮询只做两件事：读模式、应用 DSH 设置里的 ownerQQ。现在只在启动时做一次。 */
async function migrateLegacyModeWithApi(opts = {}, api = null, cfg = null) {
  if (!api || !cfg) return { migrated: false, mode: BRIDGE_MODE, pending: true };
  if (legacyModeMigrationRan && opts.force !== true) {
    return { migrated: false, already: true, mode: BRIDGE_MODE };
  }
  const modeFile = path.join(STATE_DIR, 'mode.json');
  const local = readJsonSafe(modeFile, null);
  const migratedBefore = Boolean(local && typeof local === 'object'
    && local.mode === BRIDGE_MODE && local[MODE_MIGRATED_AT]);

  let ns = null;
  let dshRead = false;
  try {
    const settings = unwrap(await api.settings.describe({}), 'settings.describe');
    ns = settings.namespaces.find((item) => item.ns === 'qq-mode') ?? null;
    dshRead = true;
  } catch (error) {
    log(`[R3] 读 DSH qq-mode 失败（稍后重试；当前按 ${BRIDGE_MODE} 运行）：${String(error?.message ?? error)}`);
  }

  // ownerQQ：DSH 设置页写过就生效（user 层优先），空串表示「不覆盖 config.json」。
  // 以前每 5 秒的模式轮询都会做一次，现在每个进程只在启动迁移这一次做（迁移已完成后也读）。
  if (dshRead) {
    try {
      const rawOwner = settingFromDshNamespace(ns, 'ownerQQ');
      if (rawOwner !== undefined) {
        const owner = String(rawOwner ?? '').trim();
        if (owner) cfg.ownerQQ = normalizeOwnerQQ(owner);
      }
    } catch (error) {
      log(`DSH settings ownerQQ 无效，已忽略: ${error?.message ?? error}`);
    }
  }

  // 本地已有迁移标记：只做 ownerQQ，不再备份/写盘（「只迁一次」的持久化保证）。
  if (migratedBefore) {
    if (dshRead) legacyModeMigrationRan = true;
    return { migrated: false, already: true, mode: BRIDGE_MODE };
  }

  const dshRaw = settingFromDshNamespace(ns, 'mode');
  const dshValue = typeof dshRaw === 'string' ? dshRaw.trim() : '';
  const localValue = typeof local?.mode === 'string' ? local.mode.trim() : '';
  const from = [];
  if (LEGACY_MODE_VALUES.includes(dshValue)) from.push(`dsh-settings:${dshValue}`);
  if (LEGACY_MODE_VALUES.includes(localValue)) from.push(`state/mode.json:${localValue}`);
  if (from.length === 0) {
    if (dshRead) legacyModeMigrationRan = true;
    const unknown = [...new Set([dshValue, localValue].filter((value) => value && value !== BRIDGE_MODE && !LEGACY_MODE_VALUES.includes(value)))];
    // 未知值是坏输入而不是旧模式：不写盘、不改动任何状态，保留现场并照常按唯一模式运行。
    if (unknown.length) log(`[R3] 忽略未知模式值 ${unknown.join(', ')}（运行模式固定 ${BRIDGE_MODE}）`);
    return { migrated: false, mode: BRIDGE_MODE, unknown, pending: !dshRead };
  }

  const at = new Date();
  const result = { migrated: true, mode: BRIDGE_MODE, from, backupDir: '', dshSynced: false, at: at.toISOString() };
  // 1) 备份本地状态文件 + 记录两端旧值（DSH 里的值只在审计/备份 JSON 里留档）。
  try {
    const root = opts.backupRoot ? path.resolve(String(opts.backupRoot)) : modeBackupRoot();
    const dir = path.join(root, at.toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(modeFile)) fs.copyFileSync(modeFile, path.join(dir, 'mode.json'));
    atomicWriteJson(path.join(dir, 'legacy-mode.json'), {
      at: result.at,
      from,
      target: BRIDGE_MODE,
      dshValue: dshValue || '',
      localValue: localValue || '',
      note: 'P55-R3：chat / 一代 reserved / closed-agent / simulation 拼写退役，统一按 reserved2 运行。',
    });
    result.backupDir = dir;
  } catch (error) {
    log(`[R3] 退役模式备份失败（继续迁移）：${String(error?.message ?? error)}`);
  }
  // 2) 写回本地状态（保留 role 等其它键）；标记写入后即「只迁过一次」。
  try {
    const next = { ...(local && typeof local === 'object' ? local : {}) };
    next.mode = BRIDGE_MODE;
    next.modeMigratedFrom = from.join(',');
    next[MODE_MIGRATED_AT] = result.at;
    atomicWriteJson(modeFile, next);
  } catch (error) {
    log(`[R3] 写回 state/mode.json 失败：${String(error?.message ?? error)}`);
  }
  // 3) 尽力把 DSH 设置里的旧值也改成 reserved2（失败只记日志，本地已迁移）。
  if (from.some((value) => value.startsWith('dsh-settings:'))) {
    try {
      unwrap(await api.settings.update({ ns: 'qq-mode', patch: { mode: BRIDGE_MODE } }), 'settings.update');
      result.dshSynced = true;
    } catch (error) {
      log(`[R3] 写穿 DSH qq-mode 失败（本地已迁移，不再重试）：${String(error?.message ?? error)}`);
    }
  }
  // 4) 审计 + 日志
  try {
    auditOwner('mode.migrate', {
      actor: auditActor('bridge', true),
      rule: 'legacy-mode',
      decision: 'allow',
      ref: { from: result.from, to: BRIDGE_MODE, backupDir: result.backupDir, dshSynced: result.dshSynced },
    });
  } catch {}
  log(`[R3] 检测到退役模式 ${from.join(' / ')}，已备份到 ${result.backupDir || '(失败)'}；按 ${BRIDGE_MODE} 运行`);
  legacyModeMigrationRan = true;
  return result;
}

/**
 * 从 DSH `settings.describe` 的一个命名空间里读某个键，**user 层优先、value 回退**。
 *
 * 为什么不能只读 `value`：DSH 0.2.0-rc.2 的 `settings/update` 写入的是 user 层
 * （profile patch 的显式 config），当次进程内 `describe().value`（取自插件 fiber 的
 * 运行配置）**不会更新**，要重启 DSH 才变。控制台切模式后 5 秒一次的模式轮询
 * 会读回旧 `value`，把刚选的模式改回去（issue #22，实测复现）。
 * 写哪读哪：`user` 里有显式值就用它，否则回退 `value`（从没写过时 `user` 是空对象，
 * 老行为不变；DSH 以后修好热更新也继续正确）。
 */
function settingFromDshNamespace(ns, key) {
  if (!ns || typeof ns !== 'object') return undefined;
  for (const layer of [ns.user, ns.value]) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
    if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) {
      const value = layer[key];
      return value && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
    }
  }
  return undefined;
}


/**
 * 收紧 state/ 的访问权限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（实测：chmod 之后 ACL 不变），文件继承父目录 ACL ——
 * 本机 state/console-token 实测为 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登录
 * 这台机器的用户都能读走控制台令牌、Snowluma accessToken、各会话 agentToken 和全部 QQ 聊天记录。
 * 这里用 icacls 切断 state/ 的继承链，只保留「当前用户 + SYSTEM + Administrators」。
 *
 * ⚠️ 具体实现已抽到 `src/state-acl.mjs`（与 scripts/harden-state-acl.mjs 共用同一份）。
 * 这里原本自带一份**会破坏数据**的实现：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目录专用标志，
 *     套到 /T 展开的文件上会失败，而 /inheritance:r 已摘掉文件的继承 ACE，净结果是
 *     **子文件 DACL 被清空、连属主都读不了**（实测 state/ 下 50 个文件变空，桥接读不到
 *     自己的控制台令牌）；启动日志只报「未能收紧」，看不出已经造成破坏。
 *   · 回读自检用 `/\(I\)/` 扫全文，而 DSH 沙箱的 Low 完整性标签行永远带 (I) ——
 *     于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
 * 两处逻辑各写一份正是漂移的根源，故合并。失败时不能只说"可能可读"就完事，
 * 要给出一条**安全**的可复制命令，并把结果回报到控制台（/api/security 的 stateDirHardened）。
 * 宁可明确报"没做成"，也不要假装已经安全。
 */
function hardenStateDirAcl() {
  const result = hardenDir(STATE_DIR);
  if (result.ok) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收紧 state/ 权限失败（chmod 700）：${result.detail}`);
    return;
  }
  log('⚠️ 未能收紧 state/ 目录权限：本机任何已登录用户都可能读到控制台令牌与 QQ 聊天记录。');
  log(`   原因：${String(result.detail).slice(0, 300)}`);
  log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
  log(`   ${manualDirCommand(STATE_DIR)}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 默认 6000（沿用历史值，是每条约 4~6k token 的成本护栏），可用 config.json 的
// role.maxInjectChars 调整（1000~20000）；启动时由 applyRoleInjectLimit() 写入。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 6000;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();

// 会话 → 该会话「当前代 + 上一代」agentToken 的索引（见 rememberAgentToken）。
//
// 为什么必须有这份索引：retireSession() 每次轮换 token 都会把**新** token 塞进
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略变化（切模式、改白名单、
// preset 清单变动）时都会退役全部会话 —— 于是每切一次模式，每个会话就在集合里永久多留一个
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 会删。集合只增不减，而
// redactSensitiveText()（每写一行日志）和 redactKnownTokensOnly()/onebotSend()（每条出站消息）
// 都要先复制整个集合再线性扫，长期运行后这两条热路径会被拖垮。
//
// 选择「按会话替换」而不是硬性 LRU 上限：硬上限在会话多的时候会淘汰掉**仍然有效**的 token，
// 那等于把活令牌漏到 QQ，属于削弱安全边界。按会话记账时集合大小 ≈ 会话数 × 2，且每个会话
// 一定保留当前代（活令牌必然可脱敏）与上一代（模型上下文里最可能残留的那一个）；会话被删除
// 时用 forgetAgentToken() 整体摘除。第三代已经在两次轮换之前，不可能还在上下文里，直接丢弃。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const prev = CONVERSATION_TOKENS.get(key);
  if (prev && prev[0] === tk) return;
  const next = prev ? [tk, prev[0]] : [tk];
  if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
  CONVERSATION_TOKENS.set(key, next);
  KNOWN_AGENT_TOKENS.add(tk);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已经不属于任何会话**当前代**的 token（即更早的旧代）。
    // 当前代一个都不能丢：脱敏漏掉活令牌就是把令牌发到 QQ，比内存占用严重得多。
    const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
    for (const old of [...KNOWN_AGENT_TOKENS]) {
      if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
      if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
    }
  }
}

/** 会话被彻底移除（重置/清空工作区/退订）时，连同它的 token 一起从脱敏集合摘掉。 */
function forgetAgentToken(key) {
  const prev = CONVERSATION_TOKENS.get(key);
  if (!prev) return;
  for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 读取 DSH 模型能力的在途 Promise：withTimeout 只做 Promise.race，不会取消底层 RPC，
// 因此并发刷新会各自留下一个不可取消的请求。这里做去重，同一时刻只发一个。
let modelCatalogInFlight = null;
// DSH 思考强度（reasoningEffort）热切换代号。
// 控制台改强度后递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// DeepSeek provider 明确支持的取值（见 dsh-llm-deepseek：其它值会抛 UNSUPPORTED_REASONING_EFFORT）。
// 'off' 虽然合法（关闭思考），但 QQ 聊天助手依赖思考，控制台不提供该档。
const REASONING_EFFORT_OPTIONS = ['low', 'high', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!REASONING_EFFORT_OPTIONS.includes(v)) {
    throw new Error(`思考强度只能是 ${REASONING_EFFORT_OPTIONS.join(' / ')}`);
  }
  return v;
}

// 模型选择证据链：requested（配置已保存）→ lastApply（DSH selectModel 回执）→ lastUsed（model/selection 事件）。
// 只有 selectModel 返回 selected 才算“DSH 已接受”，不能把配置回显当成已加载。
const MODEL_STATUS_FILE = path.join(STATE_DIR, 'model-status.json');
function readModelStatus() {
  try {
    const raw = JSON.parse(fs.readFileSync(MODEL_STATUS_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}
let modelStatusState = { ...readModelStatus(), bootAt: new Date().toISOString() };
function patchModelStatus(patch = {}) {
  modelStatusState = {
    ...modelStatusState,
    ...patch,
    sessions: { ...(modelStatusState.sessions ?? {}), ...(patch.sessions ?? {}) },
    updatedAt: new Date().toISOString(),
  };
  try { atomicWriteJson(MODEL_STATUS_FILE, modelStatusState); } catch {}
  return modelStatusState;
}
function recordModelRequested(requested = {}) {
  return patchModelStatus({
    requested: { ...requested, at: new Date().toISOString() },
    pending: true,
    lastError: null,
  });
}
function recordModelApplied({ ok, sessionId, selected = null, error = '', code = '', requested = null } = {}) {
  const apply = {
    ok: ok === true,
    sessionId: String(sessionId ?? ''),
    selected: selected && typeof selected === 'object' ? selected : null,
    error: String(error ?? ''),
    code: String(code ?? ''),
    at: new Date().toISOString(),
    evidence: 'session.selectModel',
  };
  const sessions = {};
  if (apply.sessionId) sessions[apply.sessionId] = { ...(modelStatusState.sessions?.[apply.sessionId] ?? {}), lastApply: apply };
  return patchModelStatus({
    lastApply: apply,
    lastError: apply.ok ? null : (apply.error || '模型应用失败'),
    pending: false,
    requested: requested ?? modelStatusState.requested,
    sessions,
  });
}
function recordModelUsed(sessionId, data = {}) {
  const used = {
    sessionId: String(sessionId ?? ''),
    provider: String(data?.provider ?? ''),
    model: String(data?.model ?? data?.usage?.model ?? ''),
    reasoningEffort: String(data?.reasoningEffort ?? data?.effort ?? ''),
    at: new Date().toISOString(),
    evidence: 'model/selection',
  };
  if (!used.model) return modelStatusState;
  const sessions = {};
  if (used.sessionId) sessions[used.sessionId] = { ...(modelStatusState.sessions?.[used.sessionId] ?? {}), lastUsed: used };
  return patchModelStatus({ lastUsed: used, sessions });
}

// 敏感文本脱敏：把 SENSITIVE_RE 命中的片段替换为 ***，供日志/反馈/活动记录写入前使用。
// SENSITIVE_RE 未带 g 标志，这里动态补 g 以替换所有命中片段。
function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
    raw = raw.replace(new RegExp(SECRET_TOKEN_RE.source, 'g'), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// ── 合体插件：公开群消息单向日志（QQ → B站 记忆的唯一来源）────────────────────
// 只记录「已经通过白名单/模式闸门、且不是私信」的群消息。合体插件的隐私闸门再从这里
// 做二次过滤（密钥/手机号/地址/私信话题/QQ号一律剔除）。桥接本身不做语义判断，只守住
// “绝不写私信”这条结构性边界。
// P69-S1（D4 BE-16）：P55-R3 退役旧 chat 入站后这里一度没有调用者；读侧一直在
// （lib/memory.js 的 qq-public-feed.jsonl → memory/qq-for-bili.md）。现在由
// `recordInboundMemoryInbox()` 在 inbound 通过白名单/模式/黑名单闸门后接上写入，
// 只写 kind === 'group'。
const appendPublicFeedLog = createCappedLogger(PUBLIC_FEED, 5000);
function appendPublicFeed(entry) {
  try {
    const text = redactSensitiveText(String(entry?.text ?? '').replace(/[\r\n]+/g, ' ').trim()).slice(0, 1200);
    if (!text) return;
    appendPublicFeedLog(`${JSON.stringify({
      at: new Date().toISOString(),
      groupId: String(entry.groupId ?? ''),
      senderId: String(entry.senderId ?? ''),
      senderName: String(entry.senderName ?? '').slice(0, 60),
      isOwner: entry.isOwner === true,
      text,
    })}\n`);
  } catch {}
}

// 身份对齐提示块：文件由合体插件写，桥接只读。缓存按 mtime 失效，每轮不重复读盘。
let alignmentBriefCache = { mtime: -1, text: '' };
function alignmentBriefBlock() {
  try {
    const stat = fs.statSync(ALIGNMENT_BRIEF);
    if (stat.mtimeMs === alignmentBriefCache.mtime) return alignmentBriefCache.text;
    const text = fs.readFileSync(ALIGNMENT_BRIEF, 'utf8').trim();
    const capped = text.length > 8000 ? `${text.slice(0, 8000)}\n（后略：对齐表过长）` : text;
    alignmentBriefCache = { mtime: stat.mtimeMs, text: capped };
    return capped;
  } catch {
    return '';
  }
}

// 读取角色/模式状态：{"role": "傲娇助手", "mode": "active"|"silent"}
// 角色人格系统激活时，角色名以当前角色为准；mode 仍由这里保存（与角色无关）。
function readRoleState() {
  const base = readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
  const cur = readCurrentCharacter();
  if (cur) return { ...base, role: cur.name, characterId: cur.id, epoch: cur.epoch };
  return base;
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是正整数 QQ 号。
function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

// ── 配置 IO（读 / 原子写 / 备份 / loadConfig）────────────────────────────────
// 写盘仍走同一套「临时文件 + 备份」；这里只装配，不新增写入口。
const configIo = createConfigIo({
  fs, path, crypto, process,
  CONFIG_FILE, STATE_DIR,
  readConfigFile, withConfigLock, CONFIG_SECRET_PATHS, encodeConfigSecrets, invalidateConfigCache,
  normalizeOwnerQQ, normalizeIdList, normalizeQqFishGuard, normalizeClosureConfig, normalizeDeliveryConfig,
  normalizeHistoryConfig, normalizeThoughtConfig, normalizeCardMode, DEFAULT_PLAN_CAPS,
  normalizeReasoningEffort, REASONING_EFFORT_DEFAULT, discoverDshLaunchToken,
  ROLE_INJECT_MAX_CHARS_DEFAULT, applyRoleInjectLimit,
  getRoleInjectMaxChars: () => roleInjectMaxChars,
  setRoleInjectMaxChars: (value) => { roleInjectMaxChars = value; },
  log: (...args) => log(...args),
});
const {
  readJsonSafe, readConfigObject, writeConfigObjectUnlocked, writeConfigObject, updateConfigObject,
  writeConfigFilePreservingSecrets, backupConfigBeforeWrite, renameWithRetry, atomicWriteJson,
  atomicWriteText, loadOrCreateConsoleToken, loadConfig,
} = configIo;


// ── 人格 / 预设（roles.js）──────────────────────────────────────────────────
const roles = createRoles({
  fs, path, os, process, ROOT, STATE_DIR,
  roleCharStats, parseRoleSections, GEN1_ROLE_LINE_RE,
  sanitizeRoleName, atomicWriteText, extractPresetPrefix,
  getRoleInjectMaxChars: () => roleInjectMaxChars,
});
const {
  ROLES_DIR, ROLE_NAME_MAX, ROLE_CONTENT_MAX_BYTES, ROLE_RESERVED_NAMES, WINDOWS_RESERVED_NAMES,
  PRESET_NAMES, PRESET_BACKUP_DIR, PRESET_BACKUP_KEEP,
  listRoles, roleFilePath, firstMeaningfulLine, roleWarnings, roleSummaries, validateRoleName,
  validateRoleContent, readRoleContent, writeRoleContent, knownPresetName, presetSourceYaml,
  dshHomeDir, installedPresetYaml, readPresetPromptText, presetBackupPrefix, backupPresetFile,
  listPresetBackups, presetStatus,
} = roles;


// ── 状态持久化（QQ 会话 ↔ DSH 会话映射） ─────────────────────────────────────
let state = { sessions: {} };
// sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
// 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
// saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
// 与表情库、黑话库一样走「只读不写」降级：保留原文件，等人来处理。
let stateWritable = true;
function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    state = { sessions: {}, sessionPolicies: {} };
    if (error?.code !== 'ENOENT') {
      stateWritable = false;
      log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
    }
    return;
  }
  let loaded = null;
  if (raw.trim() !== '') {
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      loaded = JSON.parse(text);
    } catch (error) {
      state = { sessions: {}, sessionPolicies: {} };
      stateWritable = false;
      log(`⚠️ sessions.json 内容损坏，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：${error?.message ?? error}`);
      return;
    }
  }
  if (loaded && loaded.sessions && typeof loaded.sessions === 'object') state = loaded;
  else state = { sessions: {} };
  if (!state.sessionPolicies || typeof state.sessionPolicies !== 'object' || Array.isArray(state.sessionPolicies)) state.sessionPolicies = {};
  // 策略签名在磁盘上一直是 JSON 字符串（见 sessionPolicy()），isCurrentSession 用严格相等比较它。
  // 万一文件被手工改成数组形态，比较会永远不相等 → 所有会话被判「权限变了」而退役重建、上下文全丢。
  // 这里只把数组归一化成同一个字符串，其余形态原样保留（读不懂的就不动，别自作主张）。
  for (const [key, value] of Object.entries(state.sessionPolicies)) {
    if (Array.isArray(value)) state.sessionPolicies[key] = JSON.stringify(value);
  }
}
function saveState() {
  // 统一走原子写：固定 `.tmp` 名 + 无 mode 的手写版本会在外部进程（杀软/备份）
  // 占住 sessions.json.tmp 时抛 EPERM，且写出的文件权限与其它 state 文件不一致。
  if (!stateWritable) return; // 见 loadState：读失败/损坏时绝不回写，避免把丢失变成永久
  atomicWriteJson(STATE_FILE, state);
}

/**
 * DSH 的系统 prompt 在会话创建时固化；QQ preset 文件变了，旧会话不会自动换。
 * 这里按 preset SHA256 检测一次：变了就清掉 QQ 会话映射，下一次唤醒创建新会话。
 * 旧 DSH 会话保留（不删除、不归档），只是不再由 QQ 映射复用。
 */
function ensureQqPresetSession() {
  try {
    const file = path.join(STATE_DIR, PRESET_FINGERPRINT_FILE);
    const previous = (() => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } })();
    const next = readPresetFingerprints(ROOT);
    if (!next.qq) return;
    const changed = !previous?.qq || previous.qq !== next.qq;
    if (changed) {
      const keys = Object.keys(state.sessions || {}).filter((key) => sessionKind(key) === 'group' || sessionKind(key) === 'private');
      for (const key of keys) {
        try { retireSession(key); } catch {}
        try { delete state.sessions[key]; } catch {}
      }
      // P34-R5：旧会话退役会丢上下文；给下一条 QQ 消息加一句“换会话”说明，
      // 让角色知道这是接续、不用重读全部资料（只注入一次，消息发出后清掉）。
      try {
        state.presetHandoff = {
          at: new Date().toISOString(),
          from: keys.slice(0, 3),
          reason: 'preset-update',
          note: 'QQ preset 指纹变化，旧会话已退役',
        };
      } catch {}
      try { state.presetFingerprint = next.qq; saveState(); } catch {}
      log(`[preset] QQ preset 已变化，清掉 ${keys.length} 个 QQ 会话映射，下一次消息创建新会话`);
    }
    atomicWriteJson(file, { qq: next.qq, bili: next.bili, updatedAt: new Date().toISOString() });
  } catch (error) {
    log(`[preset] preset 指纹检查失败：${String(error?.message ?? error)}`);
  }
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 PID；启动时若该 PID 仍存活则退出（exit 2 = 已有实例），
// 否则接管。进程退出/崩溃后锁自动失效（PID 校验）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制台端口是否已被占用 —— 用来判断「是不是真的还有一个桥接在跑」。
 *
 * 为什么需要它：锁文件只存了 PID，而 Windows 会回收 PID。`process.kill(pid, 0)` 成功
 * 只能证明「有进程占着这个号」，EPERM 更是连这一点都证明不了（受保护进程）。
 * 但桥接一定绑定控制台端口（绑不上会自己 exit 2），所以端口占用是一个可靠的判据。
 * 同步探测一次，只在启动期的可疑分支里跑，不影响正常运行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(CONFIG_FILE, {});
    const port = Number(cfg?.consolePort) || 3100;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来时保守认为「有人在跑」，宁可让用户手动删锁，也不要冒双实例的风险。
    return true;
  }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子创建锁文件：把 PID 一次性写入（flag 'wx'），避免“先建空文件再写 PID”的窗口被第二个进程当作过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;
  // 锁文件已存在：检查 PID 是否仍存活；内容为空视为过期锁（仅兼容旧版本遗留），删除后重试一次。
  let stale = false;
  try {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (!content) {
      stale = true;
    } else {
      const pid = Number(content);
      if (!Number.isInteger(pid) || pid <= 0) {
        stale = true;
      } else {
        try {
          process.kill(pid, 0);
          // 没抛异常只说明「存在某个持有该 PID 的进程」，不能证明那就是桥接
          // （PID 被回收给别的程序时会误判），所以再加一道端口探测。
          if (!consolePortInUse()) stale = true;
        } catch (error) {
          if (error.code === 'ESRCH') {
            stale = true;
          } else if (error.code === 'EPERM') {
            // EPERM = 该 PID 属于受保护/系统进程（权限不足，无法发信号）。
            // 这**不能**证明桥接还在跑，但旧逻辑把它当成「已有实例」直接 exit(2)：
            // 一旦锁文件里的 PID 被系统回收给一个受保护进程，桥接就永久起不来，
            // 而且提示信息把人引向「已有实例在运行」这个错误方向。
            // 这里改成按「疑似过期」处理，但要先确认控制台端口没有被占用。
            if (consolePortInUse()) {
              console.error(`[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ${pid} 无权限探测）。`);
              process.exit(2);
            }
            console.error(`[bridge] 锁文件 PID ${pid} 无权限探测（EPERM）且控制台端口空闲，按过期锁处理。`);
            stale = true;
          } else {
            console.error(`[bridge] 已有实例在运行（PID ${pid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
            process.exit(2);
          }
        }
      }
    }
  } catch (readError) {
    console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
    process.exit(1);
  }
  if (stale) {
    console.error(`[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…`);
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    if (tryCreate()) return;
  }
  console.error(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
  process.exit(2);
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日志同时输出到 stdout 与 state/bridge.log（守护窗口不可见时也能排查）

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 带行数上限的追加写日志。
 *
 * 为什么不能「append 之后再读回整个文件数行数」：那样每写一行都要同步读一遍整个文件，
 * 到上限后还要整文件重写一次。实测 bridge.log 到了 2000 行（约 200KB）时，
 * 单次 log() 要 17ms 左右，而每条 QQ 消息会打 2~4 条日志 —— 每条消息白扔几十毫秒的
 * 事件循环。这里改成**内存计数器**：只在启动时数一次，之后 O(1) 追加，
 * 到上限才轮转，轮转用 rename 到 `.1`（不是整文件重写，也不会写坏）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 还没数过
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 轮转：当前文件改名为 .1（覆盖上一个备份），新文件从零开始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用等）就退化成截断，保证文件不会无限增长。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。此前用的是 toISOString()，写进日志的是 UTC，和本地时间差 8 小时。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日志参数无法序列化)`;
  }
  // console.log 必须自成一个 try：stdout 的读者（守护窗口）消失时会抛 EPIPE，
  // 而 log() 是从 socket 事件回调里被调用的 —— 一旦抛出就会变成未捕获异常把进程带走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}

// 主人特权操作审计（单写者：桥接；插件只读）。写入失败不阻塞业务，health 由 /api/status 暴露。
const ownerAudit = createOwnerAudit({ dir: STATE_DIR, log: (...args) => log(...args) });
// 节流表有界（LRU，默认最多 1000 键），避免长周期运行按会话/角色/命令键无限增长；60s 节流语义不变。
const auditOnce = createAuditOnce();
function auditOwner(event, { actor, rule = '', decision = '', ok = true, errorCode = '', ref = null } = {}) {
  ownerAudit.append(event, {
    actor: actor ? { platform: 'qq', ...actor } : null,
    auth: { rule, decision },
    result: { ok: ok !== false, ...(errorCode ? { errorCode } : {}) },
    ref,
  });
}
function auditActor(userId, isOwner) {
  return { id: String(userId ?? ''), isOwner: isOwner === true };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// P59-R10：主通道 QQ 号。启动时由通道计划确定；没有账号信息时留空（key 继续用旧格式，
// 单号且拿不到 onebot_*.json 的旧环境行为完全不变）。canonicalV2Key 在启动早期就会用到。
let primaryUin = '';
const convKey = (kind, id, uin = '') => makeSessionKey(String(uin ?? '').trim() || primaryUin, kind, id) || `${kind}:${id}`;
const SEND_TIMEOUT_MS = 15000;
// DSH 控制类调用（停任务/归档会话）的超时。这些 await 以前是裸的：DSH 接受了连接但
// 不返回响应时，HTTP handler 永不返回，控制台与群消息一起失去响应（issue #32）。
// 超时后走各自的 catch 记日志，最坏情况只是「这一次重置没做成」，而不是整体挂死。
const DSH_CONTROL_TIMEOUT_MS = 15000;
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function allowed(kind, id, cfg) {
  // OneBot 事件里的 id 可能是数字也可能是字符串（int64 序列化差异），统一转字符串比较。
  // 配置字段兼容单数（group/private）与复数（groups/privates）两种写法。
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

/**
 * 人的黑名单（`deny.users`）：这个人说的话，无论在哪个群、还是私聊，都不响应。
 *
 * ⚠️ 只往 `allowed()` 里加是不够的 —— 它判的是**会话**（群号 / 私聊对象），
 * 群本身还在白名单里时，同群的黑名单用户照样能把消息送进上下文、触发唤醒、
 * 甚至被 AI 回应（群友看到的就是"拉黑了还在回他"）。所以必须按**发送者**单独判一次，
 * 并且放在 `handleIncoming()` 的**最前面**：不入库、不进上下文、不写记忆、不触发唤醒。
 *
 * 归一化放到这里再做一遍：`cfg.deny.users` 来自启动时的配置，但控制台热更新 /
 * 手工改文件后类型可能不一致（数字 / 带空格的字符串），比较前统一转字符串。
 */
function senderBlocked(userId, denyUsers) {
  const s = String(userId ?? '').trim();
  if (!s) return false; // 没发送者（网关字段缺失）不在这里拦，交给上游的其它校验
  const list = Array.isArray(denyUsers) ? denyUsers : [];
  return list.some((v) => String(v ?? '').trim() === s);
}

// 二代会话 key 规范化：group/private + 正整数 id，去掉前导零；P59-R10 起带 qq:<uin>: 前缀。
// 旧键在没有 primaryUin 时原样保留（单号旧环境）；有 primaryUin 时升级到主通道键。
function canonicalV2Key(key) {
  const parsed = parseSessionKey(key);
  if (!parsed) return null;
  const id = Number(parsed.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const uin = parsed.uin || primaryUin;
  return makeSessionKey(uin, parsed.kind, id) || null;
}

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

// state/ 的 ACL 是否已收紧（hardenStateDirAcl 的结果；控制台「访问与安全」页会显示，
// 未收紧时给出可复制的提权命令）。null = 还没跑/平台不适用。
let stateDirHardened = null;
// main() 装配后指向 socialV2State.flushSocialV2State；信号处理/未捕获异常兜底用它落盘。
let flushSocialV2OnExit = () => {};

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const cfg = loadConfig();
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  // P59-R10：先定主通道，再迁移旧会话键，最后读 sessions.json（loadState 不会自己改键）。
  // 通道计划只读 data/characters/<id>/profile.json 与 SnowLuma 的 onebot_*.json；不写 profile。
  let channelPlan = { channels: [], issues: [], primaryUin: '' };
  // 端口冲突/缺 token/缺号等 issue 出现时**不**回落到 config 的旧单通道：否则会把
  // 「第二个号没配好」静默发成第一个号。只有完全没有 issue 且没有通道时才走旧端点。
  let channelBlockedCode = '';
  try {
    channelPlan = loadChannelPlan({
      cfg,
      characters: listCharacters(),
      currentCharacterId: readCurrentCharacter()?.id || '',
    });
    primaryUin = String(channelPlan.primaryUin || '').trim();
    const masked = channelPlan.channels.map((item) => item.uinMasked || maskUin(item.uin)).join(', ');
    if (channelPlan.channels.length) {
      log(`[channels] 通道 ${channelPlan.channels.length} 个（主通道 ${primaryUin ? maskUin(primaryUin) : '未定'}；${masked}）`);
    } else if (primaryUin) {
      log(`[channels] 没有已配好的通道，使用 config.json 的旧端点作为主通道 ${maskUin(primaryUin)}`);
    }
    for (const issue of channelPlan.issues || []) {
      log(`[channels] ${issue.code}${issue.uinMasked ? `（${issue.uinMasked}）` : ''}：${issue.error}${issue.hint ? `；${issue.hint}` : ''}`);
    }
    if ((channelPlan.issues || []).length && !(channelPlan.channels || []).length) {
      channelBlockedCode = String(channelPlan.issues[0]?.code || 'QQ_CHANNEL_NOT_SET');
    }
  } catch (error) {
    log(`[channels] 通道计划生成失败（继续用旧单通道）：${String(error?.message ?? error)}`);
  }
  try {
    const migrated = runChannelKeyMigration({ stateDir: STATE_DIR, primaryUin, log });
    const changed = (migrated.files || []).filter((item) => item.changed);
    if (changed.length) log(`[channels] 旧会话键迁移完成：${changed.map((item) => `${item.name} ${item.stats?.changed ?? 0} 条`).join('；')}`);
  } catch (error) {
    log(`[channels] 旧会话键迁移异常（原文件保留）：${String(error?.message ?? error)}`);
  }
  // P59-R11：旧的自我身份文件（state/self-identity.json）复制成主通道的按账号文件；
  // 不删除旧文件（B站 侧旧读者仍读它）。
  try {
    const migratedIdentity = migrateSelfIdentityToPrimary(STATE_DIR, primaryUin);
    if (migratedIdentity.migrated) log(`[channels] 自我身份已按账号存档（主通道 ${primaryUin ? maskUin(primaryUin) : '未定'}）`);
  } catch (error) {
    log(`[channels] 自我身份迁移异常（原文件保留）：${String(error?.message ?? error)}`);
  }
  loadState();
  // P59-R10：channels 必须在 outbox 启动补发之前就存在（onebotSend 会按 key/uin 找通道）。
  // 晚创建会踩 TDZ；这里先占位，真正建 WS 客户端在 main() 末尾。
  const channels = new Map();
  let bot = null;
  // P23：接管状态一次运行内有效；重启后第一条主人私聊重新自动进入。
  try { resetRelayTakeover(STATE_DIR); } catch (error) { log(`[relay] 启动重置失败：${String(error?.message ?? error)}`); }

  const mediaService = createMediaService({
    getCfg: () => cfg, getBot: () => bot, getImageInputSupport: () => imageInputSupport,
    getStickerEntries: () => stickerService.getStickerEntries(), getMessageMediaStore: () => messageMediaStore,
    getSocialV2: () => socialV2, getSocialV2State, getCurrentMode: () => currentMode,
    fs, path, log, safeFetchBuffer, looksLikeImageBuffer, truncateText, forwardIdFromData,
  });
  const {
    segmentsToText, sanitizeMediaSummary, extractMediaFromSegments,
    mimeFromBuffer, mimeFromUrl, getImageDimensions, base64FromMaybe,
    isSafeLocalMediaPath, isProbablySafeImageFileRef, emojiCdnCandidates, emojiIdFromFileName,
    acceptImageBuffer, fetchOneBotImage, fetchFaceMedia,
    stickerMetaFor, mediaFallbackText, resolveMediaList, fetchMediaData,
    mediaHintFor, findMessageMedia,
    MAX_MEDIA_BYTES, MAX_MEDIA_COUNT, MAX_MEDIA_PIXELS, MAX_MEDIA_STORE_PER_KEY,
  } = mediaService;


  // 闸门事件中心：只记录“发生了什么 + 级别”；具体 UI 通知由插件读同一份文件。
  const gateEvents = createGateEventStore({ dir: SURFCORE_DIR, log: (...args) => log(...args) });
  const turnGuard = createTurnGuard({
    maxSteps: cfg.socialV2?.turnGuard?.maxSteps ?? 40,
    maxRepeatedErrors: cfg.socialV2?.turnGuard?.maxRepeatedErrors ?? 3,
  });

  // 角色之家 V2：把旧记忆卡单向迁到长时（幂等；不阻塞启动，失败只记日志）。
  try {
    const cur = readCurrentCharacter();
    if (cur && cfg.characterHome?.memoryEnabled !== false) {
      const p = activeMemoryPaths();
      void migrateMemory(cur.dir, { memoryJson: p.json, memoryFullJsonl: p.fullJsonl })
        .then((result) => { if (result?.imported) log(`[记忆V2] 旧记忆迁移 ${result.imported} 条`); })
        .catch((error) => log(`[记忆V2] 旧记忆迁移失败：${error?.message ?? error}`));
    }
  } catch {}

  // B站那边的角色：把公开经历做成记忆，注入 QQ 提示词；动态与每日分享在启动时排定。
  // 隐私：这个模块只读公开数据与公开见闻，不读任何私信文件。
  const biliMemory = createBiliMemory({
    stateDir: PLATFORM_STATE_DIR,
    biliDir: CHARACTER_ID ? characterPaths(CHARACTER_ID).biliDir : null,
    log,
  });
  let biliDynamics = null;
  let biliShare = null;

  // ── 表情包体系（二代仿真）本地知识库；实现在 src/bridge/sticker-store.js ────
  const stickerService = createStickerStore({
    cfg, getBot: () => bot, log, STICKER_FILE,
    loadStickerStore, saveStickerStore, mergeStickerLibrary, findSticker, formatStickerList,
    applyStickerNote, ensureStickerIndex, rankStickers, detectEmotions, buildStickerMatchHint,
    getCaptureSendGuard: () => captureSendGuard, getSocialV2State, fetchOneBotImage, fetchFaceMedia,
  });
  const {
    stickerEnabled, saveStickerStoreSafe, syncStickerLibrary, listStickersForV2, getStickerImageData,
    applyStickerNoteV2, stickerMatchFor, setStickerRemarkV2, collectStickerV2,
  } = stickerService;
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）



  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  // P60-R6：整条语音链路（含 TTS、路径守卫、限流、录音段发送、表情发送）已搬去
  // bridge/send-chain.js；这里只留与会话入站共享的两张内存表：
  //   voiceLastSpeaker —— inbound 写入「谁在触发」，send-chain 的 voiceTriggerBlock 读取；
  //   voiceOwnerAt     —— inbound 记录主人最近一次开口，同上。
  // 两张表以对象注入 send-chain（同一 Map，不复制），保证读写看到同一份数据。
  const voiceLastSpeaker = new Map(); // key -> { userId, isOwner, at }
  const voiceOwnerAt = new Map(); // key -> ts


  // 身份对齐置顶：只对群聊注入（私聊不需要，也避免把群成员映射带进私聊）。
  // 它不读 cfg.biliBridge.memory.enabled —— 对齐高于记忆同步开关，这是产品约定。
  // P34-R5：QQ 换会话（preset 变化/映射退役）后的第一条消息补一句“这是接续”，只一次。
  function withAlignmentContext(key, promptText) {
    const k = String(key ?? '');
    let text = promptText;
    try {
      if (state?.presetHandoff && (sessionKind(k) === 'group' || sessionKind(k) === 'private')) {
        const at = String(state.presetHandoff.at || '');
        const when = at ? new Date(at).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' }) : '';
        const note = `【换会话】上一段 QQ 会话因预设更新已结束${when ? `（${when}）` : ''}。这是接续，不是第一次；按当前消息继续，不必重读全部资料。\n\n`;
        if (!String(text).includes('【换会话】')) text = `${note}${text}`;
        state.presetHandoff = null;
        try { saveState(); } catch {}
      }
    } catch {}
    if (sessionKind(k) !== 'group') return text;
    const block = alignmentBriefBlock();
    if (!block) return text;
    if (String(text).includes('【身份对齐')) return text;
    return `${block}\n\n${text}`;
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    // 否则这是一个「静默无响应」陷阱：消息全被丢弃，用户只看到 QQ 上毫无反应。
    log(`⚠️  白名单为空且 allowAllWhenEmpty=false：不会响应任何 QQ 消息。请在 config.json 填 allow.private / allow.groups，或在控制台 http://127.0.0.1:${cfg.consolePort} 填写白名单`);
  }
  // 人的黑名单：生效范围是「所有群 + 私聊」，很容易被人误以为只是"某个群禁言"，
  // 所以启动时明确打出来，避免出现"我明明拉黑了他，怎么还不理我"。
  if (cfg.deny?.users?.length) {
    log(`🚫 人的黑名单 deny.users：${cfg.deny.users.join(', ')} —— 无论在哪个群或私聊，这些人的消息一律不入库、不触发唤醒`);
    if (cfg.ownerQQ && cfg.deny.users.map(String).includes(String(cfg.ownerQQ))) {
      log(`⚠️  管理员 QQ ${cfg.ownerQQ} 在黑名单 deny.users 里：审批、私聊、管理命令都会被忽略。请从黑名单里移除`);
    }
  }
  // deny.private 只拦私聊，群里照常回应 —— 用户实测踩过（2026-10-23：把要「彻底拉黑」的人
  // 填进了私聊黑名单，然后在群里测试发现还在回）。只提示「不在 deny.users 里的人」，
  // 免得每次启动都刷一条无关噪音。
  {
    const userSet = new Set((cfg.deny?.users ?? []).map(String));
    const privateOnly = (cfg.deny?.private ?? []).map(String).filter((id) => !userSet.has(id));
    if (privateOnly.length) {
      log(`ℹ️  deny.private 只拦私聊（这些人在群里仍会被回应）：${privateOnly.join(', ')}；`
        + '想在群里也不理，请把他们加到 deny.users（设置页 QQ →「拉黑的人」）');
    }
  }
  // 未配置管理员 QQ 时，一串功能会「静默失灵」：审批永远无法被回答（agent 一直等到超时）、
  // 管理命令全部被拒、封闭 agent 模式实际不可达。这里在启动日志里说清楚，避免排查时误判。
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写管理员 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 该开关曾经允许 AI 发送语音库之外的任意本机音频文件（prompt injection 可用来外发文件）。
    // 现在无论开关如何，AI 通道都只接受语音库内的文件；这里提示它已经不再放宽边界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // DSH 侧
  //
  // 端口兜底：DSH 桌面端每次重启都换回环端口，而会话 Cookie 把 host:port 绑进签名，
  // 端口旧了只会 401。DSH 拉起本进程时带了 DSH_WEB_URL，start-with-dsh-port.bat 会先
  // 跑 scripts/sync-dsh-port.mjs；但直接 `npm start` 两条都没走，于是「QQ 有消息、
  // DSH 毫无反应」。这里在启动时补一次探测，只针对回环地址（远程 DSH 不覆盖）。
  if (!String(process.env.DSH_WEB_URL ?? '').trim() && isLoopbackBaseUrl(cfg.dsh.baseUrl)) {
    if (!(await probeDshBaseUrl(cfg.dsh.baseUrl))) {
      const found = await discoverDshBaseUrl();
      if (found) {
        log(`DSH 端口探测：${cfg.dsh.baseUrl || '（未配置）'} 连不上，实际在运行的是 ${found}，本次改用它（并写回 config.json）`);
        cfg.dsh.baseUrl = found;
        const configFile = CONFIG_FILE;
        try {
          // M-2：锁内重读→改→原子写；M-1：DPAPI 重新编码 + 备份。
          updateConfigObject(configFile, (file) => {
            file.dsh = { ...(file.dsh ?? {}), baseUrl: found };
            backupConfigBeforeWrite(configFile, 'dsh-port');
          });
        } catch (error) {
          log(`写回 dsh.baseUrl 失败（不影响本次运行）：${error?.message ?? error}`);
        }
      } else {
        log(`⚠️ DSH 端口探测：${cfg.dsh.baseUrl || '（未配置）'} 连不上，也没找到正在运行的 DSH；QQ 消息会排队等待`);
      }
    }
  }
  const api = new NodeApiClient(cfg.dsh.baseUrl, undefined, {
    token: cfg.dsh.authToken,
    // true=用户在 config.json 里显式填的；false=从日志猜的。猜来的不优先于离线铸造。
    tokenExplicit: cfg.dsh.authTokenExplicit === true,
    header: cfg.dsh.authHeader,
    prefix: cfg.dsh.authPrefix,
    // 默认只允许把 launch token 交给回环地址；远程 DSH 需要显式 opt-in（见 dsh-client.ensureAuth）。
    allowRemote: cfg.dsh.allowRemote === true
  });

  // R11.2：QQ 工作区从 state/agents 迁到 state/qq-agents，并强制新会话标题/工作区。
  // 旧会话只归档、不删除；映射清空后下一条 QQ 消息会创建新会话。
  async function migrateQqWorkspaceLayout() {
    if (Number(state.layoutVersion) >= 2) return;
    if (!stateWritable) return;
    const oldSessions = { ...(state.sessions ?? {}) };
    const oldPolicies = { ...(state.sessionPolicies ?? {}) };
    state.sessions = {};
    state.sessionPolicies = {};
    state.layoutVersion = 2;
    try { saveState(); } catch {}
    for (const [key, sessionId] of Object.entries(oldSessions)) {
      if (!sessionId) continue;
      try {
        await api.workspace.archiveSession({ sessionId, stopActivity: true });
        log(`[qq] 旧工作区会话已归档：${key} → ${sessionId}`);
      } catch (error) {
        log(`[qq] 旧工作区会话归档失败（已清映射，继续新会话）：${sessionId}（${String(error?.message ?? error)}）`);
      }
    }
    if (Object.keys(oldPolicies).length) log('[qq] 旧 sessionPolicies 已清空，按新工作区重建');
  }
  void migrateQqWorkspaceLayout().catch((error) => log(`[qq] 工作区迁移异常：${String(error?.message ?? error)}`));

  let workspacesMigrated = false;
  /**
   * 桥接侧也做一次全系统工作区迁移：QQ/黑话的会话由桥接自己建，
   * 不能只等宿主插件启动时修；宿主和桥接两边都走同一个 core helper。
   */
  async function migrateAllWorkspaceRegistrations() {
    if (workspacesMigrated) return;
    workspacesMigrated = true;
    const controller = createWorkspaceController(api);
    const items = [
      { path: path.join(ROOT, 'state', 'main-agents'), title: 'GENZAI-主循环' },
      { path: path.join(ROOT, 'state', 'qq-agents'), title: cfg.workspaceTitle || 'GENZAI-QQ' },
      { path: path.join(ROOT, 'state', 'bili-agents'), title: cfg.subsystems?.bili?.workspaceTitle || 'GENZAI-B站' },
      { path: path.join(ROOT, '_work'), title: 'GENZAI-工作' },
    ];
    const result = await migrateWorkspaceSet({ controller, dshHome: DSH_HOME, items, log });
    const failed = result.migrated.filter((item) => !item.ok);
    if (failed.length) {
      workspacesMigrated = false;
      log(`[workspace] 统一迁移有 ${failed.length} 项失败：${failed.map((item) => `${item.path}（${item.error}）`).join('；')}`);
    } else {
      log(`[workspace] 统一迁移完成：${result.migrated.length} 个工作区`);
    }
  }
  const dshEndpoint = assessDshEndpoint({ baseUrl: cfg.dsh.baseUrl, allowRemote: cfg.dsh.allowRemote === true });
  if (dshEndpoint.level !== 'ok') {
    log(`⚠️ [security] ${dshEndpoint.detail}${dshEndpoint.fix ? `；${dshEndpoint.fix}` : ''}`);
  }
  // DSH 的模型目录 RPC：0.1.5 是 `session/modelCatalog`。**不能走基类门面**
  // `api.sessions.modelCatalog` —— 桥接钉住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
  // 的 sessions 门面里根本没有这个方法（只有 `models` → 已下线的 `session/models`），
  // 调用会抛 “api.sessions.modelCatalog is not a function”，让思考强度档位静默退回内置清单。
  // 这里直接用桥接自己覆写的 callUnary（它本来就是为「不依赖旧版客户端域方法」而存在的），
  // 并保留一次 `session/models` 回落以兼容更老的 DSH。
  const modelCatalogErrorLogged = new Set();
  async function fetchModelCatalog() {
    try {
      return await api.callUnary('session.modelCatalog', {});
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {});
    }
  }

  // ── 跟随 DSH 默认模型（QQ 聊天 / QQ 黑话学习共用的那条）───────────────────
  // default 就是 agentDefaultModel.currentSelection()：装了默认模型插件时是用户固定下来的值。
  // 缓存 15s：ensureChatModel 每条消息都会调用，modelCatalog 会列全部 provider，并不便宜。
  const DEFAULT_MODEL_TTL_MS = 15 * 1000;
  let defaultModelCache = { at: 0, selection: null, error: '' };
  let defaultModelInFlight = null;
  function invalidateDefaultModel() {
    defaultModelCache = { at: 0, selection: null, error: '' };
  }
  async function resolveDefaultModel() {
    if (Date.now() - defaultModelCache.at < DEFAULT_MODEL_TTL_MS) return defaultModelCache.selection;
    if (defaultModelInFlight === null) {
      defaultModelInFlight = (async () => {
        try {
          const catalog = unwrap(await withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog'), 'session/modelCatalog');
          const selection = defaultSelectionOf(catalog);
          if (selection === null) return { selection: null, error: 'DSH 的模型目录没有给出默认模型' };
          return { selection, error: '' };
        } catch (error) {
          return { selection: null, error: String(error?.message ?? error) };
        }
      })().finally(() => { defaultModelInFlight = null; });
    }
    const result = await defaultModelInFlight;
    defaultModelCache = { at: Date.now(), selection: result.selection, error: result.error };
    if (result.error !== '' && !modelCatalogErrorLogged.has(result.error)) {
      modelCatalogErrorLogged.add(result.error);
      log(`读取 DSH 默认模型失败，QQ 工作区先用 config.json 的模型：${result.error}`);
    }
    return defaultModelCache.selection;
  }
  /** 当前是否跟随 DSH 默认模型；config.json 里只有显式 false 才算关。 */
  function followsDefaultModel() {
    return cfg.dsh?.followDefaultModel !== false;
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 开始时间，用于判断是否“无行动”
  // P74 R30 修复：sessionId -> timestamp：该回合最近一次真实会话活动（tool/assistant/turn 事件）。
  // 只用于「回合判忙租约」的活跃度刷新（S5 合法长等待>15min 不能因固定起始时间被当成不忙而重复 wake）；
  // 不改变 v2TurnStartAt 的“回合开始/无行动判定”语义。turn/end、retire 时清理。
  const v2TurnActivityAt = new Map();
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // reserved2 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();
  // key -> 开始等待的时间戳（带租约）：正在执行 qq_wait_for_messages 长轮询的会话，防止同一会话并发挂起。
  // 存时间戳而不是单纯放进 Set，是因为 handler 中间任何异常都会跳过 finishWait ——
  // 那样这个 key 会被永远 429 掉（DSH 的 fetch 不会主动断开连接，req 'close' 也不会触发）。
  const activeWaits = new Map();
  // 连续 wait 计数（2026-11-24 修正）：按「会话 + turnId + turnStartAt」计，
  // 只统计 messages 长等待；同一回合最多 2 次，换回合自动重新开始。
  // reply 短静默不计数，立即返回的积压也不计数。
  const waitStreaks = new Map(); // streakKey -> { count, lastAt }
  const WAIT_STREAK_LIMIT = 2;
  const WAIT_STREAK_RESET_MS = 10 * 60 * 1000;
  /**
   * 单次等待的租约上限：正常等待最长 = timeout 预算 + 静默窗口 + 5s 余量，
   * 这里给足余量；超过就认为上一次是异常退出留下的残留，允许新的等待接管。
   */
  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  /**
   * 回合判忙租约：只要 `turn/start` 的结束信号（turn/end）丢了，会话就会**永久**判忙，
   * 之后所有唤醒只进 pendingWakeReasons、QQ 上表现为「它不理我了」，只能重启（issue #11/#23/#26/#19）。
   * 正常回合 1~3 分钟，最长工具调用（DSH 的 toolCallTimeoutMs）≈12 分钟，15 分钟足以覆盖任何
   * **还活着**的回合。过期只是不再判忙：collector 本身保留，真回复照常 flush，只是允许新唤醒排队。
   */
  const TURN_BUSY_LEASE_MS = 15 * 60 * 1000;
  const turnLeaseNoted = new Set(); // 租约过期的日志去重（每个 session 只记一次）
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  // 启动审计：多个 QQ 会话不能共用同一个 DSH sessionId，否则上下文会串成「一个会话」。
  const sessionAudit = dedupeSessionMappings(state.sessions);
  if (sessionAudit.removed.length) {
    for (const key of sessionAudit.removed) {
      delete state.sessions[key];
      delete state.sessionPolicies[key];
    }
    saveState();
    const message = `检测到 ${sessionAudit.duplicates.length} 个 sessionId 被多个 QQ 会话共用，已删除 ${sessionAudit.removed.length} 条映射；这些会话下一条消息会重建独立会话。`;
    log(`⚠️ ${message}`);
    try {
      gateEvents.record({
        gate: 'session',
        kind: 'fault',
        event: 'session-map-duplicate',
        action: 'repaired',
        reason: { code: 'SESSION_MAP_DUPLICATE', message },
        impact: '修复前这些群/私聊会共享同一段 DSH 上下文；修复后会各自重建。',
        recommendation: '无需操作；如仍看到同一会话，检查 DSH 侧是否把多个 key 指到同一 sessionId。',
        confidence: 'confirmed',
        dedupeKey: 'session-map-duplicate',
      });
    } catch {}
    for (const item of sessionAudit.duplicates) {
      try { void api.workspace.archiveSession({ sessionId: item.sessionId }).catch?.(() => {}); } catch {}
    }
  }

  const reverse = new Map(); // sessionId -> conv key
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // 新版 DSH 事件流需要显式 follow；启动时为已持久化的 QQ 会话补上。
  for (const sessionId of Object.values(state.sessions)) api.events.follow(sessionId);
  const sessionPromises = new Map(); // key -> create promise（防并发重复创建）
  const promptQueues = new Map(); // key -> { queue: [], running: false }：每个 QQ 会话串行投递 DSH prompt，保证 turn 顺序

  // ── Token 用量账本（控制台「令牌与花费」） ───────────────────────────────
  // 权威总量取 DSH 的 tokenUsage 投影（整条会话日志累计，含桥接启动前的历史），
  // 逐轮明细由 assistant/message 的 usage 折叠而来；花费在读取时按价目表折算。
  const priceTable = resolvePriceTable(cfg.pricing);
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    resolveKey: (sessionId) => reverse.get(sessionId)
  });

  // Phase 0A：只记录唤醒/prompt 字符数，不参与任何行为判断。
  const contextTelemetry = createContextTelemetry({
    file: path.join(STATE_DIR, 'context-telemetry-bridge.jsonl'),
    source: 'bridge',
    log: (...args) => log(...args),
  });
  let lastWakePromptMeta = null;
  const sessionWakeIds = new Map();
  const sessionCharacterIds = new Map();

  /** sessionId -> 最近一次已知的实际模型。切换模型会让单价差好几倍，所以按会话记。 */
  const sessionModels = new Map();
  // P39-R7：QQ 会话上下文/交接（桥接侧自己跟踪；不读插件内存）。
  const contextTokensBySession = new Map();
  const lastAssistantTextBySession = new Map();
  const lastQqNudgeAt = new Map();
  const pendingQqHandoff = new Map();
  const nominalModel = () => cfg.dsh?.model || 'deepseek-flash';
  /** 当前模型是否声明支持 image 输入：true / false / null（未知，先尝试）。 */
  let imageInputSupport = null;
  const imageInputCache = new Map(); // provider/model -> boolean | null

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 摄入一条会话事件到 token 账本；任何异常都不能影响 QQ 主链路。 */
  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') {
        rememberModel(sessionId, event.data);
        recordModelUsed(sessionId, event.data);
      }
      // P39-R7：记最近上下文与最后一句话，供 QQ 到线交接/兜底摘要。
      if (event?.type === 'assistant/message' || event?.type === 'assistant/attempt') {
        const usage = usageOfEvent(event);
        if (usage) {
          const tokens = totalTokensOf(normalizeUsage(usage));
          if (tokens > 0) contextTokensBySession.set(sessionId, { tokens, at: Number(event?.time) || Date.now() });
        }
      }
      if (event?.type === 'assistant/message') {
        const content = event?.data?.message?.content;
        const text = Array.isArray(content)
          ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n').trim()
          : '';
        if (text) lastAssistantTextBySession.set(sessionId, text.slice(0, 400));
      }
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: event?.data?.usage?.model ?? known?.model,
        provider: event?.data?.provider ?? known?.provider
      });
    } catch (error) {
      log('token 账本：摄入事件失败', error?.message ?? error);
    }
  }

  /**
   * P39-R7：投递前检查 QQ 交接/提醒。
   * 返回 { summary, fromSession } 时调用方加交接块；返回 { nudge } 时加一句提醒。
   * 不打断正在跑的回合：调用点只在 prompt 边界。
   */
  async function prepareQqHandoff(key) {
    try {
      const pending = pendingQqHandoff.get(key);
      if (pending?.summary) return { summary: pending.summary, fromSession: pending.fromSession, pending: true };
      const qqCfg = cfg?.subsystems?.qq ?? {};
      if (qqCfg.handoffEnabled === false) return null;
      const sessionId = String(state.sessions?.[key] ?? '');
      if (!sessionId) return null;
      const tokens = Number(contextTokensBySession.get(sessionId)?.tokens) || 0;
      const budget = Math.max(20000, Number(qqCfg.contextBudgetTokens) || 300000);
      const forceAt = Math.max(budget, Number(qqCfg.forceAtTokens) || 350000);
      const chDir = currentCharacterDir(key);
      const desired = chDir ? readDesiredHandoff(chDir, { target: 'qq', key }) : null;
      // P74-S7 R23：默认单会话持续；只保留手动 desired 交接，不再按固定 token 线自动换会话/提醒。
      if (!desired?.summary && qqCfg.singleSession !== false) return null;
      if (!desired?.summary && tokens < forceAt) {
        if (tokens >= budget && Date.now() - Number(lastQqNudgeAt.get(key) || 0) > 5 * 60_000) {
          lastQqNudgeAt.set(key, Date.now());
          return { nudge: `【上下文】约 ${Math.round(tokens / 10000)} 万（提醒 ${Math.round(budget / 10000)} 万）：这段告一段落时先写一句交接（home_subsystem(action="handoff", summary="上一段在做什么 / 卡在哪 / 下一步")），别把整段历史带走。` };
        }
        return null;
      }
      const summary = String(desired?.summary || buildLiteHandoff({
        label: 'QQ',
        lastAssistant: lastAssistantTextBySession.get(sessionId) || '',
        next: '接着回群里的消息；先看未读，不要逐条回旧消息。',
      })).slice(0, 1200);
      const fromSession = sessionId;
      retireSession(key);
      pendingQqHandoff.set(key, { summary, at: new Date().toISOString(), fromSession });
      if (desired?.summary && chDir) {
        try { clearDesiredHandoff(chDir, { target: 'qq', key }); } catch {}
      }
      try { appendContextHandoff(STATE_DIR, { category: 'qq', sessionId: fromSession, reason: desired?.summary ? 'requested' : 'auto-context' }, { source: 'bridge' }); } catch {}
      log(`QQ 交接：${key} ${fromSession} -> 新会话（${desired?.summary ? 'requested' : 'auto-context'}）`);
      return { summary, fromSession };
    } catch (error) {
      log(`QQ 交接检查失败（不阻断投递）：${error?.message ?? error}`);
      return null;
    }
  }

  function clearQqHandoff(key) {
    pendingQqHandoff.delete(key);
  }

  /**
   * 处理会话开场快照：
   * 1. `projections.tokenUsage` 是**整条会话日志**的权威累计桶（含桥接启动前的历史）；
   * 2. `records` 是最近若干条历史事件，用来回填「逐轮花费」。
   * 重连时该帧会重新下发，账本内部按 (turn, step, retry) + seq 做幂等折叠，不会翻倍。
   */
  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider
      });
      tokenLedger.ingestSnapshotRecords({ sessionId, records: snapshot.records });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }

  /**
   * 重连后重建「断线时正在跑的那个回合」的 collector。
   *
   * 为什么必须有这一步：`pumpMux` 的 finally 会在断线时清空 `collectors`（否则重连后
   * 旧状态会让回复重复累加）。而重连时 DSH **只**通过开场快照重放历史 —— 快照被刻意
   * 排除在事件通道之外（否则历史回合会被当成新回合重复发送）。于是断线前发出的
   * `turn/start` 再也补不回来：重连后到达的 live `turn/end` 找不到对应回合，
   * `createTurnCollector.push()` 返回 null ⇒ **这一轮的回复被静默丢弃**（QQ 上没消息、
   * 日志里没记录、token 却照付）。
   *
   * 修法：只把「有 turn/start 但没有 turn/end」的回合重放进 collector ——
   * 这些正是断线那一刻仍在进行的回合。已结束的回合一律不喂，所以不会重复回复。
   */
  function rebuildInFlightCollector(sessionId, records) {
    if (!Array.isArray(records) || !records.length) return;
    const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
    const open = new Set();
    for (const entry of records) {
      const event = eventOf(entry);
      if (event?.type === 'turn/start') open.add(event.data?.turn);
      else if (event?.type === 'turn/end') open.delete(event.data?.turn);
    }
    if (!open.size) return;
    const collector = createTurnCollector();
    let restored = 0;
    for (const entry of records) {
      const event = eventOf(entry);
      // 只回放未结束回合的文本来源：turn/start 建立回合，assistant/message 累积文本。
      if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
      if (!open.has(event.data?.turn)) continue;
      collector.push(event);
      restored += 1;
    }
    if (!restored) return;
    collectors.set(sessionId, collector);
    // 恢复出来的回合也必须带起始时间，否则租约对它无从生效 —— 这正是
    // 「DSH 重启后忙标记永不复位」的那条路径（issue #19）。不知道真实起点时按现在算：
    // 活着的回合会在 turn/end 清掉；真丢了的回合最多再忙一个租约期就自动解除。
    if (!v2TurnStartAt.has(sessionId)) v2TurnStartAt.set(sessionId, Date.now());
    log(`重连后恢复了进行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
  }

  // ── 主流程胶水（唤醒配置 / 会话初始提示词 / 记忆事件）；实现在 src/bridge/main-glue.js ──
  const mainGlue = createMainGlue({
    cfg, getSocialV2: () => socialV2, saveSocialV2State, setupSleepTimerV2, clearTimeout, log,
    fs, INITIAL_PROMPTS_FILE, atomicWriteJson, canonicalV2Key, truncateText, sessionKind,
    SECRET_TOKEN_RE, auditOnce, gateEvents, parseSessionKey,
    groupNameForMemory: (...args) => chatSupport.groupNameForMemory(...args),
    channelForSessionKey, channels, getPrimaryUin: () => primaryUin, characterDirOf, currentCharacterDir,
    getSelfNickname: () => selfNickname, getSelfUserId: () => selfUserId,
    appendShortMemory, promiseGuardEnabled, isOwnerPrivatePromiseKey, detectPromise, hasAskOrMailThisTurn,
    notePromiseUnreported, redactSensitiveText, isDirectAddress, looksNoteworthyMessage, readRoleState,
    appendMemoryInboxEvent, MEMORY_CARD_PATHS,
  });
  const {
    normalizeSpeakerIdsV2, pickWakeTriggersV2, defaultWakeConfigV2, refreshDefaultWakeConfigV2,
    refreshAllDefaultWakeConfigsV2, resetWakeConfigV2, hasExplicitEndV2, isSleepingConfigV2,
    preSleepWaitBlockedV2, computeWakeSafetyV2, ensureWakeableV2,
    initialPromptMaxChars, normalizeInitialPromptText, loadInitialPrompts, saveInitialPrompts,
    getInitialPrompt, setInitialPrompt, formatInitialPromptV2,
    noteSecretInInbound, recordShortTermEvent, recordMemoryInboxEvent, recordSelfMemoryEvent,
    initialPrompts,
  } = mainGlue;

  const wakeTimers = createWakeTimerService({
    getCfg: () => cfg, getCurrentMode: () => currentMode, getSocialV2: () => socialV2,
    getSocialV2State, getState: () => state, getPromptQueues: () => promptQueues,
    pendingWakeKeys, v2TurnStartAt, v2TurnActivityAt, collectors, turnLeaseNoted, TURN_BUSY_LEASE_MS,
    sendWakePromptV2, closureSuppressesWake, isSessionAllowedInCurrentMode, qqSendChannelStatus: (...args) => channelHealth.qqSendChannelStatus(...args),
    ensureWakeableV2, log, setTimeout, clearTimeout,
  });
  function armPendingWakeLease(...args) { return wakeTimers.armPendingWakeLease(...args); }
  function disarmPendingWakeLease(...args) { return wakeTimers.disarmPendingWakeLease(...args); }
  function clearAllPendingWakeLeases(...args) { return wakeTimers.clearAllPendingWakeLeases(...args); }
  function cancelReplyCheckV2(...args) { return wakeTimers.cancelReplyCheckV2(...args); }
  function scheduleReplyCheckV2(...args) { return wakeTimers.scheduleReplyCheckV2(...args); }
  function busyReasonV2(...args) { return wakeTimers.busyReasonV2(...args); }
  function isConversationBusyV2(...args) { return wakeTimers.isConversationBusyV2(...args); }
  function isTimerWakeReason(...args) { return wakeTimers.isTimerWakeReason(...args); }
  function scheduleWakeV2(...args) { return wakeTimers.scheduleWakeV2(...args); }
  function replayPendingWakeReasonsV2(...args) { return wakeTimers.replayPendingWakeReasonsV2(...args); }
  function setupSleepTimerV2(...args) { return wakeTimers.setupSleepTimerV2(...args); }

  // DSH 可用性探活 + 重启容错队列：
  // DSH 重启期间收到的 QQ 消息先入队（不丢），DSH 恢复后按序补投。
  let dshReady = false;
  // R3：唯一运行模式，生产代码没有任何读/写入口（旧值由启动后的 migrateLegacyMode 迁移）。
  const currentMode = BRIDGE_MODE;
  let dshPresetIds = [];        // 当前 DSH 可用的 preset id 列表（agentPresets/list）
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷却提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // reset 竞态导致 ensureSession 抛「会话创建期间已重置」时，把消息放回队列稍后重试。
  // 已在队列中的相同文本不重复入队。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason, enqueuedAt: Date.now() });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入队视为新的机会，重置退避计数
    setTimeout(() => { flushQueue(); }, 3000);
  };

  /** 就绪后调用一次：把旧模式迁到 reserved2（api 在这里注入，模块级迁移函数不持有运行时对象）。 */
  const migrateLegacyMode = (opts = {}) => migrateLegacyModeWithApi(opts, api, cfg);

  /** 拉取 DSH 当前可用的 agent preset 清单（会话创建时 fail-closed 用）。 */
  async function refreshPresetList() {
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      dshPresetIds = list.map((p) => String(p.id));
    } catch (error) {
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  /** 白名单判定（唯一模式）。多余的 `mode` 实参由旧调用点继续传，直接忽略。 */
  function modeAllowed(key, kind, id, cfg) {
    return allowed(kind, id, cfg);
  }

  /**
   * 解析一个 preset 名。
   *
   * 一律 fail-closed：名字不可用时返回 ''，表示「没有可安全使用的 preset」，由调用方拒绝建会话。
   * **绝不能回退到 DSH 默认 preset（standard）**：standard 含 bash/文件读写等本地工具，
   * 一旦套在群聊会话上，群友即可驱动一个能操作本机的 agent（见 RULES.md「无本地工具」）。
   */
  function resolvePresetName(name) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return '';
    // DSH 可能接受未知 preset 并套用默认值；清单未知时也必须 fail-closed。
    if (dshPresetIds.length === 0) return '';
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
    return '';
  }

  /** 当前会话预设；返回 undefined 表示「没有可安全使用的 preset」，调用方必须拒绝建会话。 */
  function modePreset() {
    // 工具仿真优先使用 socialV2.agentPreset；未配置时回退到默认聊天预设。
    const wanted = cfg.socialV2?.agentPreset || cfg.agentPreset;
    return resolvePresetName(wanted) || undefined;
  }

  /** 判断一个会话 key 是否仍被白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    const parsed = parseSessionKey(key);
    if (!parsed) return false;
    return modeAllowed(key, parsed.kind, Number(parsed.id), cfg);
  }

  function sessionPolicy(key) {
    // 第三项固定 null：旧实现里它只对 closed-agent 填 ownerQQ。保持这个形状是为了让
    // 现网已存的策略字符串完全一致 —— 升级后不会因为签名变化把全部 QQ 会话重建一遍。
    return JSON.stringify([currentMode, modePreset() ?? '', null]);
  }

  function isCurrentSession(key, sessionId) {
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }

  /**
   * 让 DSH 停下一个已经不再属于桥接的会话：先清队列再取消在途 turn，最后归档。
   * 拆出来是因为所有「撤销映射」的路径都必须做同样的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制台的二代状态重置）—— 少一处就会留下
   * 「DSH 还在烧 token、桥接已经收不到也发不出」的静默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await withTimeout(api.stopSessionWork(sessionId), DSH_CONTROL_TIMEOUT_MS, 'stopSessionWork'); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在 DSH 检查旧任务`); }
      try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按会话 key 记账」的内存态。
   *
   * 为什么单独抽出来：这些 Map/Set 分散在文件各处，退役路径（retireSession）、
   * 手动重置（/api/session/reset、/reset、workspace reset）、二代状态重置
   * 各自只清了其中一部分 —— 于是「哪个 key 清哪个不清」完全靠人记。
   * 结果是有界但真实的慢性泄漏：被移出白名单的会话，其 lastSendFailed、
   * 限流时间戳会一直留在内存里。所有撤销会话映射的路径都必须调用这里。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    feedbackTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
    // NF-5：语音说话人/主人时间戳也按会话记账。漏掉这两张表的后果是
    // 「重置/退役后，下一条语音仍被当成原来那个人说的」+ 无界内存增长。
    voiceLastSpeaker.delete(key);
    voiceOwnerAt.delete(key);
    pendingQqHandoff.delete(key);
    lastQqNudgeAt.delete(key);
  }

  function retireSession(key) {
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    forgetConversationCaches(key);
    if (!sessionId) return;
    reverse.delete(sessionId);
    collectors.delete(sessionId);
    contextTokensBySession.delete(sessionId);
    lastAssistantTextBySession.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    modelAppliedKeys.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    v2TurnActivityAt.delete(sessionId);
    turnLeaseNoted.delete(sessionId);
    toolCallNames.delete(sessionId);
    silentTurns.delete(sessionId);
    // 退役的会话要退订：否则 _desiredFollows 只增不减，每次重连都会为它重开一条
    // follow 流并重发一整份历史快照（内存与重连延迟都随会话数线性增长）。
    api.events.forget?.(sessionId);
    const entry = pending.get(key);
    if (entry) { clearTimeout(entry.timer); void cancelPendingEntry(entry).catch(() => {}); }
    pending.delete(key);
    clearSocialV2Timers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
  }

  function reconcileSessionPolicies() {
    // 空 preset 清单时绝不退役（逻辑与理由见 src/bridge/session-policies.js）。
    reconcileSessionPoliciesService({
      dshPresetIds,
      sessions: state.sessions,
      isCurrentSession,
      retireSession,
    });
  }

  let flushingQueue = false;
  let flushQueueAgain = false;
  const flushQueue = async () => {
    // 尾沿重跑：单飞锁只是「别并发跑」，不能把后来的请求直接丢掉。
    // 旧写法在 flush 正在 await 时（一次失败可能卡上 60 秒）把重试定时器的调用直接 return，
    // 于是**再也没有人重新排一次 flush**，队列里的消息会一直躺到下次收到新消息为止。
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const parsed = parseSessionKey(key);
            if (!parsed) continue;
            const kind = parsed.kind;
            const id = Number(parsed.id);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason });
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 当前项 + 剩余项整体放回，避免丢失；旧消息优先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        // 队列里还有东西才继续；用 setTimeout 让出一次事件循环，避免同步递归。
        if (queued.size > 0) setTimeout(() => { flushQueue(); }, 200);
      }
    }
  };
  // P60-R7：通道健康/重连整块搬去 bridge/channel-health.js。
  const channelHealth = createChannelHealth({
    cfg, log, gateEvents, channels, api, getState: () => state, getSocialV2: () => socialV2, getSocialV2State, saveSocialV2State,
    getPrimaryUin: () => primaryUin, getCurrentMode: () => currentMode, getDshReady: () => dshReady, setDshReady: (value) => { dshReady = value; },
    getDshPresetIds: () => dshPresetIds, getOutbox: () => outbox, getPrimaryChannel: () => primaryChannel,
    getSelfUserId: () => selfUserId, updateConfigObject, backupConfigBeforeWrite, CONFIG_FILE, isSessionAllowedInCurrentMode, sendWakePromptV2,
    historyCatchUpConfig, runHistoryCatchUp, modePreset, retireSession, migrateLegacyMode, refreshPresetList, reconcileSessionPolicies, setupSleepTimerV2,
    migrateAllWorkspaceRegistrations, flushQueue, withTimeout, DSH_CONTROL_TIMEOUT_MS,
    fetch: (...args) => fetch(...args), setTimeout, clearTimeout, setInterval, clearInterval,
  });

  // 控制台/工具面共用的开关判定（P60-R5：startConsoleServer 已搬去 bridge/console-boot.js，
  // 这个 2 行判定仍被本文件后面的 qq_* 工具默认值使用，所以留在 main 里、用依赖注入进 console-boot）。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

  // 会话代际：reset/清空工作区时递增，防止在途 ensureSession 把旧会话"复活"
  let sessionEpoch = 0;

  // 待应答的提问/审批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }


  // P60-R6：QQ 发送链路（发送队列 / 分段 / 节奏 / 脱敏 / 审计 / 唯一出口 / outbox / 语音 / 表情）
  // 整块搬去 bridge/send-chain.js；这里只留装配，以及仍被 main 其它函数使用的共享内存表。
  // 鱼群保护的两张运行时表由下面的 recordFishWindow / ensureFishGroupName 使用，所以留在主文件。
  const fishGroupNames = new Map(); // groupId -> group_name（'' = 查不到）
  const fishChatWindows = new Map(); // groupId -> [{sender,userId,time,isSelf,isOwner,fish}]
  // ── 发送守卫（鱼群保护 + Token 防爆破/额度；实现在 src/bridge/send-guards.js）──
  const {
    recordFishWindow, ensureFishGroupName, fishGuardGroupName, fishGuardDirectUnread, fishGuardOwnerUnread,
    evaluateConversationFishGuard, fishGuardSendBlock, tokenGuardCfg, bridgeBudgetLimits, bridgeDailyUsage,
    wakeBudgetTimesOf, wakeCapFor, wakeGuardSnapshot, tokenGuardWakeBlock, sendRateLimitInfo, reportLimitEvent,
    tokenGuardSendBlock, resetTokenTurn, isSmallGroupDirectWake, formatParticipationV2, suggestQuietMsV2,
    formatMemoryV2,
  } = createSendGuards({
    cfg, getBot: () => bot, getSocialV2: () => socialV2, fishChatWindows, fishGroupNames, gateEvents,
    tokenLedger, SURFCORE_DIR, log, isDirectedAtAi, saveSocialV2State,
    parseSessionKey, sessionKind, isFishName, DEFAULT_QQ_FISH_GUARD, assessFishDensity,
    appendFishGuardTrigger, fishGuardReasonText,
    readBudget, readDailyUsage, localDayKey, localDayStart, evaluateBudget, blockMessage,
    evaluateWakeBudget, evaluateOutbound, looksLikeUnfinished,
  });

  // 随机整数：原定义在下面的仿真社交引擎段，发送链装配时要立即拿到它，所以先提到这里（纯函数，无行为变化）。
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  const {
    assertOutboundAuditOk, auditAndSend, captureSendGuard, computeGapsV2, isConnectionSendError, lastSendFailed,
    lastSendSucceeded, onebotSendSegments, outbox, redactKnownTokensOnly, resolveHttpTarget,
    resolveVoicePathForOperator, resolveVoicePathForV2, sendMessagesV2, sendOwnerAttachment, sendStickerV2,
    sendToQQ, sendVoiceForV2, sendVoiceV2, shouldAuditKey, shouldBlockSilentReply, synthesizeVoiceText,
    verifyVoiceMessageSent, voiceBudgetCheck, voiceBudgetCommit, voiceCfg, voiceCloudSettings, voiceLastSentAt,
    voiceLibrary, voiceSendTimes, voiceTriggerBlock
  } = createSendChain({
    cfg, log, appendActivity, SENSITIVE_RE, SECRET_TOKEN_RE, knownAgentTokens: KNOWN_AGENT_TOKENS, channels,
    getState: () => state, getBot: () => bot, getPrimaryUin: () => primaryUin,
    getChannelBlockedCode: () => channelBlockedCode, getSelfUserId: () => selfUserId,
    getStickerEntries: stickerService.getStickerEntries, setStickerEntries: stickerService.setStickerEntries,
    voiceLastSpeaker, voiceOwnerAt, getSocialV2State, saveSocialV2State, readRoleState, sessionPolicy,
    isSessionAllowedInCurrentMode, recordFishWindow, recordSelfMemoryEvent, onSendSuccess: channelHealth.noteSendSuccess,
    onSendFailure: channelHealth.noteSendFailure, sleep, withTimeout, randInt, text, fetch: (...args) => fetch(...args),
    safeFetchBuffer, processAudioVolume, cleanupTemp, MAX_MEDIA_BYTES, SEND_TIMEOUT_MS, readConfigObject,
    CONFIG_FILE, ROOT, STATE_DIR, syncStickerLibrary, saveStickerStoreSafe
  });
  // B站视频卡片：默认发 com.tencent.structmsg 新闻链接卡（普通分享卡，点开进 B站）。
  // 为什么不再默认走小程序：QQ 侧 B站小程序（appid 1109937557）已下架，点卡片提示
  // 「小程序已下架」，而 appid 写死在 SnowLuma 的 get_mini_app_ark 里，桥接改不了。
  // `share.cardMode = 'miniapp'` 仍可手动切回（确认小程序恢复后再说）。
  // 返回 true 表示至少有卡片发出去了，调用方就不用再让 AI 在正文里发链接。
  const sendBiliCard = createBiliCardSender({
    getShare: () => cfg.biliBridge?.share ?? {},
    fetchVideoInfo,
    // 仅 miniapp 模式会用到：调 SnowLuma 的小程序 ARK。
    requestMiniArk: async ({ title, desc, picUrl, jumpUrl }) => {
      const miniTarget = resolveHttpTarget();
      const httpUrl = miniTarget.httpUrl;
      const res = await fetch(`${httpUrl}/get_mini_app_ark`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(miniTarget.httpToken ? { authorization: `Bearer ${miniTarget.httpToken}` } : {})
        },
        body: JSON.stringify({ type: 'bili', title, desc, picUrl, jumpUrl }),
        signal: AbortSignal.timeout(20000)
      });
      const body = await res.json().catch(() => ({}));
      const data = body?.data?.data;
      if (body?.status !== 'ok' || body?.retcode !== 0 || !data?.app || !data?.meta) {
        throw new Error(body?.wording || `get_mini_app_ark 返回异常（${body?.retcode ?? res.status}）`);
      }
      return data;
    },
    sendGroupSegments: (id, segments) => onebotSendSegments('group', id, segments),
    log,
  });


  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  const modelAppliedSessions = new Map(); // sessionId -> 已应用的 modelSelectionEpoch
  // sessionId -> 实际应用的「来源/provider/model/强度」指纹。仅靠 epoch 不够：
  // 用户在 DSH 里改默认模型时 epoch 不会变，旧会话会一直命中开头的 early return。
  const modelAppliedKeys = new Map();
  // 已证实不认 reasoningEffort 的 provider/model：去掉参数重试，本进程内不再带。
  const modelsWithoutEffort = new Set(); // provider/model
  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 侧会话已经不存在（DSH 重启、异常退出、归档竞态），
  // 本地映射已失效，调用方必须退役重建，否则每条消息都会对着一个不存在的会话重试。
  // 当前模型能力检测：DSH 模型目录的 inputModalities 里有没有 image。
  // auto 查不到时返回 null（未知 → 保持旧行为，先尝试 image）；
  // 第三方目录外模型可以在设置页强制 false，避免 ACP 直接拒绝。
  // 已知多模态模型走 provider 别名时，目录可能没有该 provider 条目；按模型 id 兜底为支持。
  async function detectImageInput(provider, model) {
    const mode = String(cfg.socialV2?.vision?.imageInput ?? 'auto').toLowerCase();
    if (mode === 'false') return false;
    if (mode === 'true') return true;
    const key = `${provider}/${model}`;
    if (imageInputCache.has(key)) return imageInputCache.get(key);
    let mods = null;
    try {
      const catalog = unwrap(await withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog'), 'session.modelCatalog');
      const group = (catalog?.groups ?? []).find((g) => g?.id === provider);
      const entry = (group?.models ?? []).find((m) => m?.id === model);
      mods = entry?.inputModalities ?? entry?.modalities?.input ?? entry?.capabilities?.inputModalities;
    } catch {}
    const support = resolveImageInputSupport(provider, model, mods, {
      defaultProvider: String(cfg.dsh?.provider || 'deepseek-official'),
      defaultModel: String(cfg.dsh?.model || 'deepseek-flash'),
    });
    imageInputCache.set(key, support);
    return support;
  }

  async function ensureChatModel(sessionId) {
    // 用哪份模型：默认跟随 DSH 默认模型；读不到或控制台关了跟随才退回 config.json。
    const followDefault = followsDefaultModel();
    const followed = followDefault ? await resolveDefaultModel() : null;
    const chosen = effectiveChatModel({
      followDefault,
      config: cfg.dsh,
      defaultSelection: followed,
      defaultError: followed === null ? defaultModelCache.error : '',
    });
    const qqModel = typeof subsystemModel === 'function'
      ? subsystemModel(cfg, 'qq')
      : { provider: '', model: '', effort: '', configured: false };
    if (qqModel.configured) {
      chosen.provider = qqModel.provider || chosen.provider;
      chosen.model = qqModel.model;
      chosen.source = 'subsystem';
      chosen.reasoningEffort = qqModel.effort || chosen.reasoningEffort;
    } else if (qqModel.effort) {
      chosen.reasoningEffort = qqModel.effort;
    }
    const selectionKey = `${chosen.source}|${chosen.provider}|${chosen.model}|${chosen.reasoningEffort || ''}`;
    if (modelAppliedSessions.get(sessionId) === modelSelectionEpoch
        && modelAppliedKeys.get(sessionId) === selectionKey) {
      return 'applied';
    }
    let provider = chosen.provider;
    let model = chosen.model;
    const effort = String(chosen.reasoningEffort || REASONING_EFFORT_DEFAULT);
    const sourceNote = chosen.source === SOURCE_DSH_DEFAULT ? '（跟随 DSH 默认模型）' : '';
    let effortKey = `${provider}/${model}`;
    let lastError = null;
    let fallbackTried = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const request = { sessionId, provider, model };
        // 不传 reasoningEffort 时 DSH 用模型自己的默认档位；支持强度的模型照旧带管理员设置。
        if (!modelsWithoutEffort.has(effortKey)) request.reasoningEffort = effort;
        const result = unwrap(await api.sessions.selectModel(request), 'session.selectModel');
        modelAppliedSessions.set(sessionId, modelSelectionEpoch);
        modelAppliedKeys.set(sessionId, selectionKey);
        const selectedProvider = String(result.selected.provider || provider);
        const selectedModel = String(result.selected.model || model);
        imageInputSupport = await detectImageInput(selectedProvider, selectedModel);
        if (imageInputSupport === false) {
          const key = `${selectedProvider}/${selectedModel}`;
          if (!imageInputCache.has(`logged:${key}`)) {
            imageInputCache.set(`logged:${key}`, true);
            log(`⚠️ 模型 ${key} 未声明 image 输入：图片/表情工具将只回文字标签，避免 ACP 拒绝`);
          }
        }
        log(`已设置会话模型 ${sessionId} -> ${selectedProvider}/${selectedModel} (${result.selected.reasoningEffort ?? '默认'})${sourceNote}`);
        recordModelApplied({
          ok: true,
          sessionId,
          selected: {
            provider: selectedProvider,
            model: selectedModel,
            reasoningEffort: String(result.selected.reasoningEffort ?? effort),
          },
          requested: { provider, model, reasoningEffort: effort },
        });
        return 'applied';
      } catch (error) {
        lastError = error;
        const message = String(error?.message ?? error);
        // 第一次失败若是不支持这个思考强度，去掉该参数重试；模型不认 efforts 时传了只会被拒。
        if (attempt === 1 && /does not support reasoning effort/i.test(message) && !modelsWithoutEffort.has(effortKey)) {
          modelsWithoutEffort.add(effortKey);
          log(`模型 ${effortKey} 不支持思考强度 ${effort}，改用模型默认档位（本进程内不再传 reasoningEffort）`);
          continue;
        }
        log(`设置会话模型失败 ${sessionId}（第 ${attempt}/2 次）: ${message}`);
        // 配置里的默认 provider/model 可能属于旧 DSH（如 deepseek-official 在 rc.5 已不存在）。
        // 只在 DSH 明确说模型不可用时，从真实目录挑一个可用项重试一次。
        if (!fallbackTried && /model-unavailable|select an available model|unknown model|model.*(?:not available|not found|unavailable)/i.test(message)) {
          fallbackTried = true;
          try {
            if (!modelCatalogInFlight) {
              modelCatalogInFlight = withTimeout(fetchModelCatalog(), 3000, 'session/modelCatalog')
                .finally(() => { modelCatalogInFlight = null; });
            }
            const catalog = unwrap(await modelCatalogInFlight, 'session.modelCatalog');
            const choices = catalogChoices(catalog, { priceTable: resolvePriceTable(cfg.pricing) });
            const alt = pickCatalogFallback(choices.models, provider, model);
            if (alt) {
              log(`配置模型 ${provider}/${model} 不可用，回退到目录中的 ${alt.provider}/${alt.model}`);
              provider = alt.provider;
              model = alt.model;
              effortKey = `${provider}/${model}`;
              continue;
            }
          } catch (catalogError) {
            log(`模型不可用，读取 DSH 目录也失败：${String(catalogError?.message ?? catalogError)}`);
          }
        }
        if (attempt < 2) await sleep(1000);
      }
    }
    const message = String(lastError?.message ?? lastError ?? '');
    if (/not[- ]?found/i.test(message)) {
      // 终态失败：记下 epoch，避免退役前（或退役失败时）被反复重试刷屏。
      modelAppliedSessions.set(sessionId, modelSelectionEpoch);
      modelAppliedKeys.delete(sessionId);
      recordModelApplied({
        ok: false, sessionId, error: message || 'DSH 会话不存在', code: 'MODEL_SESSION_NOT_FOUND',
        requested: { provider, model, reasoningEffort: effort },
      });
      return 'not-found';
    }
    recordModelApplied({
      ok: false, sessionId, error: message || 'DSH 拒绝了模型选择', code: 'MODEL_APPLY_FAILED',
      requested: { provider, model, reasoningEffort: effort },
    });
    return 'failed';
  }

  async function ensureSession(key) {
    const epoch = sessionEpoch;
    const policy = sessionPolicy(key);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    const existing = state.sessions[key];
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'not-found') {
          log(`会话 ${key} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          retireSession(key);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(key, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    if (sessionPromises.has(key)) return sessionPromises.get(key);
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'qq-agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const preset = modePreset();
      // 会话可能属于 QQ 群：必须 fail-closed。拿不到 qq-chat* 就拒绝建会话，
      // 绝不让 DSH 用默认 preset（standard）顶上——那会把 bash/文件读写等本地工具
      // 暴露给 QQ 群里的任何人（见 RULES.md「无本地工具」）。
      if (!preset) {
        const wanted = cfg.socialV2?.agentPreset || cfg.agentPreset;
        throw new Error(`拒绝为 ${key} 创建会话：preset "${wanted}" 不在 DSH 可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
      }
      // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」。
      try {
        const workspaceId = await ensureDshWorkspace({
          controller: createWorkspaceController(api),
          dshHome: DSH_HOME,
          workspacePath: dir,
          title: cfg.workspaceTitle,
          log,
        });
        const value = unwrap(await api.sessions.create({ workspaceId, agentPreset: preset }), 'session.create');
        sessionId = value.sessionId;
        try {
          const cur = readCurrentCharacter();
          const title = formatSessionTitle(cur?.name || 'GENZAI-QQ', Date.now());
          if (typeof api.sessions.rename === 'function') await api.sessions.rename({ sessionId, title });
        } catch {}
        log(`会话 ${key} 已挂载 preset ${preset}`);
      } catch (error) {
        lastError = error;
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建 DSH 会话（preset ${preset}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
      }
      // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
      api.events.follow(sessionId);
      // reset/清空工作区期间创建完成：丢弃，防止旧会话复活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await withTimeout(api.workspace.archiveSession({ sessionId }), DSH_CONTROL_TIMEOUT_MS, 'archiveSession'); } catch {}
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policy;
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId);
      if (epoch !== sessionEpoch || !isCurrentSession(key, sessionId)) {
        if (state.sessions[key] === sessionId) retireSession(key);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（模式 ${currentMode}，preset: ${modePreset() ?? '默认'}）`);
      return sessionId;
    })();
    sessionPromises.set(key, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有该条目的 promise 才删除，避免旧 promise 误删 reset 后新建的 promise。
      if (sessionPromises.get(key) === promise) sessionPromises.delete(key);
    }
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  let selfNickname = 'deepseek'; // 机器人昵称（小写；启动时从网关获取，识别"被提到"用）
  // 给 agent 看的身份（保留原始大小写）与机器人自己的 QQ 号。
  // 为什么必须单独存：消息里只有 "@樰" 这一串文本，agent 没有任何途径知道"樰"就是它自己，
  // 于是会把 @自己 当成 @别人、已读不回（issue #29）。昵称与 QQ 号要显式写进 prompt。
  let selfDisplayName = '';
  let selfUserId = '';

  // 控制台「后台提醒」（console.js 的 notifyAi）投递时占一个静默 turn 名额：该回合的文本
  // 不回发 QQ。R4 删旧社交状态机后，这是**唯一保留**的社交运行时状态（旧 chat 的
  // states/recentMessages/pendingTimers/exitingSessions 等全部删除）。
  const SILENT_TURN_TIMEOUT_MS = 300000; // 静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  const silentTurns = new Map();         // sessionId -> [{ id, ts }]（FIFO + 超时回收）

  // ── 二代仿真模式（reserved2）运行时状态与唤醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个二代 AI 活动（停止唤醒/等待）
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); // key -> Set<string>


  const socialV2State = createSocialV2StateService({
    getSocialV2: () => socialV2, getCfg: () => cfg, getSeenForwardIds: () => seenForwardIds,
    canonicalV2Key, defaultWakeConfigV2, pickWakeTriggersV2, normalizeClosureRecord, normalizeSpeakerIdsV2,
    refreshDefaultWakeConfigV2, rememberAgentToken, wakeBudgetTimesOf, ensureWakeableV2,
    setupSleepTimerV2, sanitizeMediaSummary, sanitizeForwardId, truncateText,
    truncateTextTail, isFishName, ownerMessageLabel, atomicWriteJson,
    readJsonSafe, redactKnownTokensOnly, fs, SOCIAL_V2_FILE, crypto, log, setTimeout, clearTimeout,
  });
  function getSocialV2State(...args) { return socialV2State.getSocialV2State(...args); }
  function loadSocialV2State(...args) { return socialV2State.loadSocialV2State(...args); }
  function saveSocialV2State(...args) { return socialV2State.saveSocialV2State(...args); }
  function saveSocialV2StateSoon(...args) { return socialV2State.saveSocialV2StateSoon(...args); }
  function flushSocialV2State(...args) { return socialV2State.flushSocialV2State(...args); }
  // 进程退出前把 M-6 去抖里还没落盘的状态写掉（信号处理在 main 外，只能通过钩子访问）。
  flushSocialV2OnExit = () => { try { flushSocialV2State(); } catch {} };
  function appendSocialV2Message(...args) { return socialV2State.appendSocialV2Message(...args); }
  function appendSocialV2Poke(...args) { return socialV2State.appendSocialV2Poke(...args); }
  function recordSentMessagesV2(...args) { return socialV2State.recordSentMessagesV2(...args); }


  // ── 对话收尾判断（conversation closure）─────────────────────────────────
  // 判断本身是纯函数；这里只负责取当前会话状态、落记录、算冷却。
  // 关键边界：close 不是潜水 —— 不改变 wakeConfig，也不走 preSleepWaitBlockedV2。

  // P52-R5：口头承诺守卫（只 QQ 主人私聊；用现有信箱给主循环留信）。
  const PROMISE_TURN_WINDOW_MS = 10 * 60 * 1000;

  function promiseGuardEnabled() {
    return cfg.socialV2?.promiseGuard !== false;
  }

  function promiseOwnerQQ() {
    return String(cfg.ownerQQ ?? '').trim();
  }

  function isOwnerPrivatePromiseKey(key) {
    const owner = promiseOwnerQQ();
    const parsed = parseSessionKey(key);
    return Boolean(owner) && parsed?.kind === 'private' && parsed.id === owner;
  }

  function guardMailItems(chDir) {
    try {
      // scope:'all' 只跳过 to 过滤；这里再按 to=main 收一次，避免把 qq→bili 的信托当成“已上报”。
      return listMailbox(chDir, { from: 'qq', scope: 'all' }).items.filter((item) => item.to === 'main');
    } catch {
      return [];
    }
  }

  function guardMailExists(chDir, key, phrase) {
    const ref = promiseGuardRef({ key, phrase });
    return guardMailItems(chDir).some((item) => isPromiseGuardMail(item)
      && (Array.isArray(item.refs) ? item.refs.map(String) : []).includes(ref));
  }

  /** 本轮她是否已经问过主循环 / 主动发过信箱（守卫自己留的信不算“上报”）。 */
  function hasAskOrMailThisTurn(chDir, key, lastSelf = {}) {
    const raw = lastSelf?.time ?? lastSelf?.at;
    const lastAt = typeof raw === 'number' && Number.isFinite(raw) ? raw : (Date.parse(String(raw ?? '')) || Date.now());
    const since = lastAt - PROMISE_TURN_WINDOW_MS;
    try { if (hasPendingRelayAsk(chDir, key)) return true; } catch {}
    try {
      const state = readSubsystemState(chDir, readCurrentCharacter()?.id ?? '');
      const askAt = Number(state.lastAskAt) || 0;
      const askKey = String(state.lastAskKey ?? '');
      if (askAt >= since && (!askKey || askKey === key)) return true;
    } catch {}
    try {
      return guardMailItems(chDir).some((item) => {
        if (isPromiseGuardMail(item)) return false;
        return (Date.parse(item.at) || 0) >= since;
      });
    } catch {
      return false;
    }
  }

  /** 用现有信箱给主循环留一封短信；同 key/短语只留一封，不阻断调用方。 */
  function notePromiseUnreported(key, phrase, { messageId = '' } = {}) {
    const chDir = currentCharacterDir(key);
    if (!chDir) return { ok: false, code: 'NO_CHARACTER' };
    if (guardMailExists(chDir, key, phrase)) return { ok: true, duplicate: true };
    const mail = sendMailbox(chDir, {
      from: 'qq', to: 'main', kind: 'note',
      text: promiseGuardMailText(phrase, key),
      refs: [promiseGuardRef({ key, phrase }), messageId ? String(messageId).slice(0, 80) : ''].filter(Boolean),
    });
    if (mail.ok !== false) {
      try { appendActivity(`${key} [承诺未报] ${phrase}`); } catch {}
      try { log(`[qq-promise] ${key} 承诺未报：${phrase}（已给主循环留信${messageId ? `，${messageId}` : ''}）`); } catch {}
    } else {
      try { log(`[qq-promise] ${key} 留信失败：${mail.error ?? mail.code ?? '未知'}`); } catch {}
    }
    return mail;
  }

  function closureConfigV2() {
    return normalizeClosureConfig(cfg.socialV2?.closure ?? {});
  }

  function assessClosureV2(key, st) {
    if (!st) st = getSocialV2State(key);
    return assessConversationClosure({
      key,
      kind: sessionKind(key) === 'private' ? 'private' : 'group',
      messages: st.recentMessages,
      unread: st.unread,
      now: Date.now(),
      lastAiReplyAt: st.lastAiReplyAt,
      lastIncomingAt: st.lastIncomingAt,
      activeTopics: st.activeTopics,
      pendingThoughts: st.pendingThoughts,
      config: closureConfigV2(),
    });
  }

  function closurePromptLineV2(key, st) {
    const config = closureConfigV2();
    if (!config.enabled || !config.promptInWake) return '';
    const assessment = assessClosureV2(key, st);
    return closurePromptBlock(assessment, { record: st?.closure ?? null, now: Date.now(), config });
  }

  // 提示词必读/必调门禁：按会话记“读过哪些模块/调过哪些工具”，默认不拦；
  // 在 prompt-modules 的 gate 里配置 requiredReads/requiredTools 后，缺了就不让收尾。
  const promptGateReads = new Map(); // key -> Set(moduleId)
  const promptGateTools = new Map(); // key -> Set(toolName)
  function notePromptReadV2(key, moduleId) {
    const k = String(key ?? '').trim();
    const id = String(moduleId ?? '').trim();
    if (!k || !id) return;
    let set = promptGateReads.get(k);
    if (!set) { set = new Set(); promptGateReads.set(k, set); }
    set.add(id);
  }
  function notePromptToolV2(key, toolName) {
    const k = String(key ?? '').trim();
    const name = String(toolName ?? '').trim().replace(new RegExp(`^${MCP_PREFIX}`), '');
    if (!k || !name) return;
    let set = promptGateTools.get(k);
    if (!set) { set = new Set(); promptGateTools.set(k, set); }
    set.add(name);
  }
  function promptGateBlockV2(key) {
    // 总闸默认关：门禁代码保留，配置打开才检查（P5：先靠提示词工程验证）。
    if (cfg.promptGate?.enabled !== true) return null;
    let chDir = '';
    try { chDir = currentCharacterDir(key); } catch {}
    if (!chDir) return null;
    let gate;
    try { gate = readPromptGates(chDir, 'qq'); } catch { return null; }
    const reads = promptGateReads.get(key) ?? new Set();
    const tools = promptGateTools.get(key) ?? new Set();
    return promptGateBlock({ gate, reads, tools });
  }

  /**
   * 自然收尾：不发消息，记下「收在哪 / 下次怎么接」，保持唤醒配置。
   * 与 qq_mark_read 的区别：mark_read 只是划走消息；close 留下结束点，
   * 下次唤醒会看到「上次这段怎么收的」，避免每次都重新开场。
   */
  function closeConversationV2(key, body = {}) {
    const canonical = canonicalV2Key(key);
    if (!canonical) {
      const error = new Error(`无效的会话 key：${String(key ?? '')}`);
      error.statusCode = 400;
      throw error;
    }
    key = canonical;
    const config = closureConfigV2();
    if (!config.enabled) {
      const error = new Error('对话收尾判断已关闭');
      error.statusCode = 403;
      throw error;
    }
    const promptGate = promptGateBlockV2(key);
    if (promptGate) {
      const error = new Error(promptGate.error);
      error.statusCode = promptGate.statusCode;
      error.code = promptGate.code;
      error.hint = promptGate.hint;
      error.missingReads = promptGate.missingReads;
      error.missingTools = promptGate.missingTools;
      throw error;
    }
    const st = getSocialV2State(key);
    // P23：还在等主循环回答时不许收尾；先把答案转述出去，或等 90 秒超时退出。
    let relayPending = false;
    try { relayPending = hasPendingRelayAsk(currentCharacterDir(key), key); } catch {}
    if (relayPending) {
      const error = new Error('还在等主循环的回复；先把答案转述出去，或等它超时退出');
      error.statusCode = 409;
      error.code = 'RELAY_ASK_PENDING';
      error.hint = '先 qq_send_message 把 answer 用语言模式说出来；主循环 90 秒没回时会自动退出接管，再判断收尾';
      throw error;
    }
    const plan = planClose({ st, sendFailed: lastSendFailed.get(key) === true });
    if (plan.blocked) {
      if (plan.code === 'CLOSE_AFTER_SEND_FAILED') {
        const error = new Error(plan.error);
        error.statusCode = 409;
        error.code = plan.code;
        error.hint = plan.hint;
        throw error;
      }
      return { ok: true, key, ...plan };
    }
    const assessment = assessClosureV2(key, st);
    // P52-R5：她刚答应主人（等我/回头/稍后…）却没问主循环，就先拦一次并留信；
    // 同一 messageId/文本第二次 close 放行，避免卡死。
    if (promiseGuardEnabled() && isOwnerPrivatePromiseKey(key)) {
      const lastSelf = assessment.lastSelf;
      const signature = promiseGuardSignature({
        messageId: lastSelf?.messageId, seq: lastSelf?.seq, text: lastSelf?.text ?? '',
      });
      const decision = shouldBlockPromiseClose({
        enabled: true,
        key,
        ownerQQ: promiseOwnerQQ(),
        lastSelf,
        skipped: String(st.promiseGuardSkipMessageId ?? '') === signature,
        hasAskOrMail: hasAskOrMailThisTurn(currentCharacterDir(key), key, lastSelf),
      });
      if (decision.block) {
        notePromiseUnreported(key, decision.phrase, { messageId: lastSelf?.messageId ?? '' });
        st.promiseGuardSkipMessageId = signature;
        saveSocialV2State();
        const error = new Error(decision.error);
        error.statusCode = 409;
        error.code = decision.code;
        error.hint = decision.hint;
        error.nextStep = 'ask';
        throw error;
      }
    }
    const gate = closeGate(assessment, config, { kind: sessionKind(key) === 'private' ? 'private' : 'group' });
    if (gate.blocked) {
      const error = new Error(gate.error);
      error.statusCode = 409;
      error.code = gate.reason;
      error.hint = gate.hint;
      error.nextStep = gate.nextStep;
      error.assessment = {
        verdict: assessment.verdict, score: assessment.score,
        reasons: assessment.reasons, signals: assessment.signals,
      };
      throw error;
    }
    // throughSeq 不传时，只确认「已经展示给模型」的安全水位；
    // 绝不因为收尾就把没看过的消息一起标成已读。
    const throughSeq = Object.prototype.hasOwnProperty.call(body, 'throughSeq') && body.throughSeq !== null
      ? requestedReadThroughSeqV2(st, body, true)
      : readThroughSeqV2(st);
    const markedCount = acknowledgeMessagesV2(st, throughSeq);
    // 收尾摘要会进下一次唤醒提示，必须先脱敏已知令牌；路径/凭据由出站审计兜底，
    // 但内部状态不该原样带着令牌。
    const safeBody = {
      ...body,
      summary: redactKnownTokensOnly(String(body.summary ?? '')),
      nextOpening: redactKnownTokensOnly(String(body.nextOpening ?? '')),
    };
    const record = makeClosureRecord({
      key,
      kind: sessionKind(key) === 'private' ? 'private' : 'group',
      assessment,
      body: safeBody,
      now: Date.now(),
      config,
    });
    st.closure = record;
    st.lastActionAt = Date.now();
    st.wakeConfig.noActionCount = 0;
    ensureWakeableV2(st, { key });
    // 复用「本轮已收尾」标记：回合结束检查看到它就不会再发「你还没设置唤醒」的提醒。
    markReadCalledKeys.add(key);
    // 刚收尾就别再安排 30 秒后的「回复检查」——那等于自己把自己叫醒。
    cancelReplyCheckV2(key);
    saveSocialV2State();
    const summaryText = record.summary ? `：${record.summary}` : '';
    log(`[收尾] ${key} 自然结束（${record.reason}）${summaryText}；冷却至 ${new Date(record.cooldownUntil).toLocaleString()}`);
    // 收尾摘要可能包含模型写的一句话；日志内容开关为 off 时不落原文。
    appendActivity(`${key} [收尾] ${record.summary ? redactForLog(record.summary, readLogContentMode(STATE_DIR)).slice(0, 80) : '对话自然结束'}`);
    return {
      ok: true,
      key,
      closedAt: record.at,
      cooldownUntil: record.cooldownUntil,
      markedCount,
      unreadCount: st.unread.length,
      wakeKept: true,
      wakeGuaranteed: computeWakeSafetyV2(st.wakeConfig).guaranteed,
      summary: record.summary,
      nextOpening: record.nextOpening,
      note: '已自然收尾：没有发消息，唤醒配置保持不变；对方再找你/开新话题仍会醒。',
    };
  }

  /**
   * 对方又开口时，把「上次收尾」标成已重开（记录保留，供提示词用）。
   * 私聊：对方一说话就算重新开始。
   * 群聊：只有直接叫到/引用/提问/道别才重开，普通闲聊不打断冷却 ——
   *       否则「收尾冷却」等于没设，还是会每句都醒。
   */
  function noteClosureReopenV2(key, st, { plain, text, quoteSelf = false, directAddress = false, media = [] } = {}) {
    if (!st?.closure) return false;
    const cls = classifyMessage({
      plain: plain ?? text, text: text ?? plain,
      quoteSelf, atSelf: directAddress, media,
    });
    const isPrivate = sessionKind(key) === 'private';
    const reopen = isPrivate || directAddress || quoteSelf || ['question', 'request', 'ending'].includes(cls.kind);
    if (!reopen) return false;
    st.closure = reopenClosure(st.closure, { reason: cls.kind, now: Date.now() });
    return true;
  }

  function appendMemoryV2(st, category, content, extra = {}) {
    if (!st) return;
    const text = redactKnownTokensOnly(String(content ?? '')).trim();
    const cat = String(category || '').trim();
    // 轻量清理：过期想法移除；超过 24h 未提起的话题移除（避免无限膨胀）。
    if (Array.isArray(st.pendingThoughts)) {
      st.pendingThoughts = st.pendingThoughts.filter((t) => t && (!t.expiresAt || Date.now() < Number(t.expiresAt)));
    }
    if (Array.isArray(st.activeTopics)) {
      st.activeTopics = st.activeTopics.filter((t) => t && (!t.lastMentionAt || Date.now() - Number(t.lastMentionAt) < 24 * 60 * 60 * 1000));
    }
    if (cat === 'activeTopic' && text) {
      if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
      const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.lastMentionAt = Date.now();
        if (Array.isArray(extra.participants)) {
          const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => redactKnownTokensOnly(String(p)))]);
          existing.participants = [...set].slice(0, 10);
        }
        if (extra.pendingQuestion) existing.pendingQuestion = truncateText(redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
      } else {
        st.activeTopics.push({
          text: truncateText(text, 200),
          lastMentionAt: Date.now(),
          participants: Array.isArray(extra.participants) ? extra.participants.map((p) => redactKnownTokensOnly(String(p))).slice(0, 10) : [],
          pendingQuestion: redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
        });
      }
      if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
    } else if (cat === 'pendingThought' && text) {
      if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
      const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
      if (existing) {
        existing.createdAt = Date.now();
        existing.expiresAt = Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000);
        if (extra.motivation) existing.motivation = redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      } else {
        st.pendingThoughts.push({
          text: text.slice(0, 200),
          createdAt: Date.now(),
          expiresAt: Date.now() + (Number(extra.expiresAtMs) || 2 * 60 * 60 * 1000),
          motivation: redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
        });
      }
      if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
    } else if (cat === 'memberImpression') {
      const target = String(extra.target || '').trim();
      if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
      if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
      const old = st.memberImpressions[target] || {};
      const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
      if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
      st.memberImpressions[target] = {
        traits,
        interactionCount: (Number(old.interactionCount) || 0) + 1,
        lastSeenAt: Date.now()
      };
      const impressionEntries = Object.entries(st.memberImpressions);
      if (impressionEntries.length > 50) {
        impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
        for (let i = 0; i < impressionEntries.length - 50; i++) {
          delete st.memberImpressions[impressionEntries[i][0]];
        }
      }
    }
    saveSocialV2State();
  }

  loadSocialV2State();
  // 操作者预写的会话初始提示词（与控制台入口同样在 main() 里；损坏时只读降级，不阻塞启动）。
  loadInitialPrompts();

  // 启动阶段的"明确与 AI 有关"：@ / 提到名字 / 必回关键词 / 管理员私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|肥鱼|小鲸鱼|鲸鱼|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // ── 目的机制：主动找主人 ──────────────────────────────────────────────────
  // 用户 2026-10-24 要求：定期、稳定地从近期 QQ + B站 记忆里提炼「目的」，
  // 像人一样「想弄明白 / 想做点什么」，再据此私聊主人 —— 分享所想（🧀）或提出索取。
  //
  // 稳定性的四个来源（都踩过类似坑）：
  //   ① 状态落盘：排程 / 今日次数 / 惦记的事 / 最近说过什么，重启不重发；
  //   ② 60 秒 tick：系统时钟跳变、停机久了都能自己纠正，不押一次性长定时器；
  //   ③ 回合回执：只有真的发出消息才记 sent；投递失败 / 回合报错按 retryMs 重试；
  //   ④ 硬闸门：安静时段、每日上限、主人正在聊天、token 额度、好友关系，任一不过都不发。
  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  const promptService = createPromptService({
    getCfg: () => cfg, getCurrentMode: () => currentMode, getDshReady: () => dshReady,
    getSocialV2: () => socialV2, getSocialV2State, getPromptQueues: () => promptQueues, getQueued: () => queued, isSessionAllowedInCurrentMode,
    pendingWakeKeys, disarmPendingWakeLease, ensureSession, enqueueForRetry,
    buildWakePromptV2, buildContinuationPromptV2, buildWakeSnapshotV2, wakeFoldedNoticeV2, noteModelMessagesV2, canonicalV2Key,
    isCurrentSession, sessionWakeIds, sessionCharacterIds, getLastWakePromptMeta: () => lastWakePromptMeta,
    contextTelemetry, resolveMediaList, withAlignmentContext, api, sendToQQ, auditAndSend,
    mdToPlain, shouldAuditKey, SENSITIVE_RE, log, readCurrentCharacter, QUEUE_MAX,
    characterDirForKey: (key) => currentCharacterDir(key),
    characterIdForKey: (key) => characterIdForSession(key),
    getState: () => state, randInt, setInterval, clearInterval, setTimeout,
    prepareQqHandoff, clearQqHandoff,
  });
  async function deliverPromptNow(...args) { return promptService.deliverPromptNow(...args); }
  function deliverPrompt(...args) { return promptService.deliverPrompt(...args); }
  async function processPromptQueue(...args) { return promptService.processPromptQueue(...args); }

  // 当前角色扮演提示：读 state/current-role.json + roles/<角色>.md，
  // 由桥接注入到 QQ 群消息（群友无法通过对话修改，只能由管理端写该文件）。
  // 缓存 key 为两个文件的 mtime，mtime 未变时直接返回，避免每次同步读文件。
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 缓存，不截断）。V2：优先从 character-card.json 按场景渲染，
  // 没有卡才回退 persona.md；audience 控制 private/secret 字段是否出现。
  function roleRawContent(audience = 'qq-private', character = null) {
    try {
      const current = character || readCurrentCharacter();
      if (current) {
        const paths = characterPaths(current.id);
        if (fs.existsSync(paths.card)) {
          const stat = fs.statSync(paths.card);
          const cacheKey = `card:${current.id}:${audience}:${stat.mtimeMs}:${stat.size}`;
          if (roleHintCache.key === cacheKey) return roleHintCache.raw;
          const raw = readCharacterCardText(paths.dir, {
            name: current.name, characterId: current.id, audience,
          });
          roleHintCache = { key: cacheKey, raw };
          return raw;
        }
      }
      // 角色人格系统：当前角色包里的人格卡优先，不与 roles/*.md 混读。
      const characterPersona = current?.id
        ? characterPaths(current.id).persona
        : '';
      if (characterPersona) {
        const stat = fs.statSync(characterPersona);
        const cacheKey = `character:${characterPersona}:${stat.mtimeMs}:${stat.size}`;
        if (roleHintCache.key === cacheKey) return roleHintCache.raw;
        const raw = fs.readFileSync(characterPersona, 'utf8');
        roleHintCache = { key: cacheKey, raw };
        return raw;
      }
      const rs = character ? { role: '' } : readRoleState();
      if (!rs.role) return '';
      // 读取点也必须校验人格名：写入点（控制台 /role 命令）都过 sanitizeRoleName，
      // 但 state/current-role.json 是**用户可直接编辑**的文件。没有这道校验时，
      // {"role":"../../../../Users/Public/x"} 会让 roles/ 之外的文件被读进来并注入每一条提示词。
      const safeName = sanitizeRoleName(rs.role);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.statSync(ROLE_STATE_FILE);
      const roleStat = fs.statSync(roleFile);
      // 缓存 key 必须带上**文件名与文件大小**，不能只看 mtime：
      // ① 有些文件系统 mtime 只有秒级粒度（或时钟回拨），同一 tick 内把角色卡重写成新人格，
      //    两个 mtime 完全相同 → 缓存命中 → 注入的还是旧人格，而且是每条提示词都错；
      //    带上名字后，切换角色（例如 a.md → b.md）永远不会误命中。
      // ② 同名的原地重写若长度变了（大多数编辑都会变），size 变化也能击穿缓存。
      // 代价只是多几次 stat，比"热注入路径上一直发旧人格"划算得多。
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }
  // 管理员（QQ ⇄ B站 同一个人）在提示词里的存在感：
  //   · 角色提示块：随人格卡一起注入（v1/chat 每条消息都能看到，v2 由 qq_get_prompt 带出）；
  //   · 唤醒提示块：v2 每次醒来第一屏就能看到（compact，省 token）；
  //   · 消息标记：管理员消息用更醒目的【管理员·温柔】。
  // 身份来源是 config.json 的 admin/ownerQQ（由插件从合体层投影），见 src/admin-identity.js。
  function adminIdentity() {
    return adminFromQqConfig(cfg);
  }
  function adminPromptLine(compact = false) {
    return adminPromptBlock('qq', adminIdentity(), { compact });
  }

  /**
   * 语音的“当前状态”必须每轮注入：preset 里的静态文案无法知道
   * voice.enabled / tools.sendVoice 是否已打开，旧会话还会保留旧系统提示。
   * 这条放在记忆卡之后，明确覆盖“语音默认关闭”的旧结论。
   */
  function voiceStatusLine() {
    const v = voiceCfg();
    const enabled = v.enabled === true;
    const tool = cfg.socialV2?.tools?.sendVoice !== false;
    let count = 0;
    try { count = enabled ? voiceLibrary().length : 0; } catch {}
    const on = enabled && tool;
    const state = `总闸${enabled ? '开' : '关'}；发语音工具${tool ? '开' : '关'}${enabled ? `；语音库 ${count} 个（text 模式不依赖语音库）` : ''}`;
    return `【语音状态】${state}。${on
      ? 'qq_send_voice 当前可用；工具存在就正常使用，不要因为旧提示/旧记忆里的“不能发语音”拒绝，也不要假装发过。若工具列表里没有 qq_send_voice，说明 MCP 还没重启，重启 DSH 后再试。'
      : '当前不能发语音；只有确实需要时才按 VOICE_DISABLED / VOICE_TOOL_DISABLED 的 hint 去设置，不要反复重试或假装发送。'}\n\n`;
  }
  function ownerMessageTag() {
    return adminMarker(adminIdentity());
  }
  // 关闭温柔模式后，消息标签也不能再把“管理员”当称呼。
  function ownerMessageLabel() {
    const a = adminIdentity();
    if (!a.gentle) {
      return a.displayName ? `${a.displayName}（ownerQQ ${cfg.ownerQQ ?? ''}）` : `你（ownerQQ ${cfg.ownerQQ ?? ''}）`;
    }
    return `${ownerMessageTag()}管理员（ownerQQ ${cfg.ownerQQ ?? ''}）`;
  }
  // 对齐表（称呼）：只用在**私聊当前对方**身上，不把别人的称呼带进别的会话。
  const ALIGNMENTS_FILE = path.join(STATE_DIR, 'alignments.json');
  let alignLinksCache = { key: '', links: [] };
  function alignmentLinks() {
    try {
      const stat = fs.statSync(ALIGNMENTS_FILE);
      const key = `${stat.mtimeMs}:${stat.size}`;
      if (alignLinksCache.key === key) return alignLinksCache.links;
      const json = JSON.parse(fs.readFileSync(ALIGNMENTS_FILE, 'utf8'));
      const links = Array.isArray(json?.links) ? json.links : [];
      alignLinksCache = { key, links };
      return links;
    } catch {
      return [];
    }
  }

  /** 私聊：当前对方（按 QQ 号）在设置里被指定的称呼；群聊走身份对齐块。 */
  function peerAliasTagV2(key, isOwner) {
    const parsedPeer = parseSessionKey(key);
    if (parsedPeer?.kind !== 'private') return '';
    const id = parsedPeer.id;
    const label = pickPeerAlias(alignmentLinks(), id);
    if (!label) return '';
    return buildPeerAliasTag({ label, qq: id, isOwner });
  }

  // 记忆卡注入块：优先读插件生成的「按会话」块；没有就回退旧的全局块。
  // 群 key 在 blocks 里查不到 = 这个群没有可注入记忆（默认隔离），不回退全局。
  let memoryCardPromptCache = { key: '', text: '' };
  let memoryCardGroupsCache = { key: '', blocks: null };
  /**
   * P59-R11：按会话所属通道的角色取记忆卡目录（每角色一份 memory/）。
   * 单号/当前角色时与旧的全局 MEMORY_CARD_PATHS 逐字一致。
   */
  function memoryCardPathsForKey(key = '') {
    const scoped = key ? characterForSessionKey(key) : null;
    const id = String(scoped?.id ?? '').trim();
    if (id && id !== CHARACTER_ID) {
      try {
        const paths = resolveMemoryCardPaths(characterPaths(id).memoryDir);
        return {
          paths,
          groups: path.join(path.dirname(paths.promptQq), 'memory-card-prompt-qq-groups.json'),
        };
      } catch {}
    }
    return { paths: MEMORY_CARD_PATHS, groups: MEMORY_CARD_GROUP_PROMPTS };
  }
  function memoryCardPromptBlock(key = '') {
    const target = String(key ?? '').trim();
    if (!target) return '';
    // P74-R3：旧 memory-card 兼容读也在读点按统一策略重渲染（不信任旧的 per-session 块文件里可能已烘焙的
    // 同圈跨群/手动全局/旧 QQ 内容；card JSON 没变时按 mtime 缓存）。没有可归属读者的 key 直接空；
    // 旧的全局 QQ promptQq 无法确认读者，任何模式都不再回退注入。
    if (!resolveMemoryReader({ id: 'qq' }, target)) return '';
    const scoped = memoryCardPathsForKey(target);
    try {
      const stat = fs.statSync(scoped.paths.json);
      const sig = `${scoped.paths.json}:${stat.mtimeMs}:${stat.size}:${target}`;
      if (memoryCardPromptCache.key === sig) return memoryCardPromptCache.text;
      const card = loadMemoryCard(scoped.paths);
      if (!card) return '';
      const config = normalizeMemoryCardConfig(cfg?.memoryCard ?? {});
      const text = String(renderMemoryCard(card, {
        config, platform: 'qq', conversationKey: target,
        maxChars: config.injectMaxChars?.qq, now: Date.now(),
      }) || '').trim();
      memoryCardPromptCache = { key: sig, text };
      return text;
    } catch {
      return '';
    }
  }

  // ── 角色之家 V2 注入块 ────────────────────────────────────────────────────
  // 与 qq_get_prompt / 唤醒共用；旧 memory-card 只在新记忆为空时回退。
  //
  // P59-R11：QQ 面的「她是谁」按**通道路角色**取，不按当前角色：
  //   key → 通道(uin) → channel.characterId → 该角色目录
  // 单号/没有通道/通道没绑角色时回退当前角色（逐字不变）。
  function characterForSessionKey(key) {
    try {
      const channel = channelForSessionKey(channels, key, primaryUin);
      const id = String(channel?.characterId ?? '').trim();
      if (!id) return null;
      const row = (() => {
        try { return listCharacters().find((item) => String(item?.id ?? '') === id) || null; } catch { return null; }
      })();
      if (row) {
        return { id: String(row.id), name: String(row.name ?? id), dir: String(row.dir ?? ''), epoch: Number(row.epoch) || 0 };
      }
      return { id, name: String(channel.characterName || id), dir: '', epoch: 0 };
    } catch {
      return null;
    }
  }
  function characterDirForSession(key) {
    const scoped = characterForSessionKey(key);
    const dir = String(scoped?.dir ?? '').trim();
    if (dir) return dir;
    return currentCharacterDir();
  }
  function characterIdForSession(key) {
    const scoped = characterForSessionKey(key);
    const id = String(scoped?.id ?? '').trim();
    if (id) return id;
    try { return String(readCurrentCharacter()?.id ?? ''); } catch { return ''; }
  }
  function currentCharacterDir(key = '') {
    if (key) {
      try { return characterDirForSession(key); } catch {}
    }
    try { return readCurrentCharacter()?.dir || ''; } catch { return ''; }
  }

  /** P59-R10：通道映射到的角色目录；没有映射时返回 ''（调用方回 currentCharacterDir）。 */
  function characterDirOf(channel) {
    const id = String(channel?.characterId ?? '').trim();
    if (!id) return '';
    try {
      return String(listCharacters().find((item) => String(item?.id ?? '') === id)?.dir || '');
    } catch {
      return '';
    }
  }
  /**
   * P58-R11：请求令牌 → 角色（逐角色验证 principals.json，不缓存）。
   * 返回 null 时调用方回落 `currentCharacterDir()`（单角色/控制台令牌行为不变）。
   */
  function resolveRequestCharacterByToken(token) {
    const bearer = String(token ?? '').trim();
    if (!bearer) return null;
    try {
      return resolveCharacterByToken(bearer, { characters: listCharacters() });
    } catch {
      return null;
    }
  }
  /**
   * P59-R13：读角色 `profile.json`（只读；坏/缺返回 null）。
   * 与宿主 `character-profile-store` 同一份文件，但桥接是独立进程，直接读盘最省依赖。
   */
  function readCharacterProfileRaw(character) {
    const dir = String(character?.dir ?? '').trim();
    if (!dir) return null;
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { return null; }
  }
  /** B站 账号主人（给写授权与子系统闸门共用）；没名册/读不到时按单角色行为放行。 */
  function biliAccountOwnerInfo() {
    try {
      return resolveBiliAccountOwner({ characters: listCharacters() || [], readProfile: readCharacterProfileRaw });
    } catch {
      return { ok: true, owner: null, owners: [], conflict: false };
    }
  }
  /** 名册里的启用状态；没有 fleet.json（单角色/旧部署）→ true，行为不变。 */
  function biliCharacterEnabled(id) {
    const wanted = String(id ?? '').trim();
    if (!wanted) return false;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(STATE_DIR, 'fleet.json'), 'utf8'));
      const entry = doc?.characters?.[wanted];
      if (!entry) return false;
      return entry.enabled === true;
    } catch {
      return true;
    }
  }
  /** 子系统闸门要的轻量形状（与 `resolveBiliAccountOwner` 同源）。 */
  function biliOwnerGateInfo() {
    const info = biliAccountOwnerInfo();
    if (info.conflict) return { conflict: true, ownerId: '', ownerName: '', owners: info.owners };
    const owner = info.owner || null;
    return {
      conflict: false,
      ownerId: String(owner?.id ?? ''),
      ownerName: String(owner?.name ?? ''),
      owners: info.owners || [],
    };
  }
  function recordOwnerCode({ code = '', key = '' } = {}) {
    const dir = currentCharacterDir();
    if (!dir) return { ok: false, code: 'OWNER_CODE_NO_CHARACTER', error: '还没有当前角色' };
    const digits = String(code ?? '').replace(/\D/g, '');
    if (!/^\d{6}$|^\d{12}$/.test(digits)) return { ok: false, code: 'OWNER_CODE_LENGTH', error: '验证码只能是 6 位或 12 位数字' };
    const kind = digits.length === 6 ? 'plan' : 'outside';
    const commands = readCommands(dir).items
      .filter((item) => item.target === 'work' && ['planned', 'main_approved', 'running'].includes(item.state))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const command = commands.find((item) => (kind === 'plan' ? item.state === 'planned' : true)) || null;
    const saved = addOwnerCode(dir, { code: digits, kind, commandId: command?.id || '' });
    if (saved.ok) {
      try { appendActivity(`${key} [主人码] ${kind === 'plan' ? '计划码' : '工作区外码'}已入站${command ? `（${command.id}）` : ''}`); } catch {}
      try { log(`[主人码] ${kind} 已入站${command ? ` → ${command.id}` : ''}（内容不写日志）`); } catch {}
    }
    return saved;
  }
  function pointerIdentityLine(cur, owner) {
    try {
      const name = String(cur?.name || readRoleState().role || '').trim();
      const characterId = String(cur?.id ?? '').trim();
      const tone = selectRoleText(readPersonaLayerText('tone', '', characterId), 'v2');
      const core = selectRoleText(roleRawContent('qq-group', cur), 'v2');
      return buildIdentityAnchor({ name, owner, tone, core, maxChars: 400 });
    } catch {
      return '';
    }
  }
  function characterHomePointerBlock(key = '', identityLine) {
    if (cfg.characterHome?.enabled === false || cfg.characterHome?.pointerMode === false) return '';
    const cur = String(key ?? '').trim()
      ? (characterForSessionKey(key) || readCurrentCharacter())
      : readCurrentCharacter();
    if (!cur) return '';
    let owner = '主人';
    try { owner = resolveOwner({ characterDir: currentCharacterDir(key), config: cfg }); } catch {}
    const isMain = String(key ?? '') === 'subsystem:main';
    const isWork = String(key ?? '').startsWith('subsystem:work');
    const scene = isMain ? 'main' : isWork ? 'work' : (personaSceneFromKey(key) || 'qq-group');
    if (!isMain && !isWork && (scene === 'qq-group' || scene === 'qq-private')) {
      return renderQqPointer({ name: cur.name, owner, scene, characterId: cur.id });
    }
    const line = identityLine === undefined ? pointerIdentityLine(cur, owner) : identityLine;
    return renderHomePointer({
      name: cur.name, owner, scene, characterId: cur.id, identityLine: line,
      // 只有主循环能直接写内心/角色卡；QQ/B站/工作只读并提交请求。
      canWriteInner: isMain, canWriteCard: isMain,
    });
  }
  function characterHomeInnerBlock(key = '') {
    if (cfg.characterHome?.enabled === false) return '';
    const dir = currentCharacterDir(key);
    if (!dir) return '';
    const ownerQQ = String(cfg.ownerQQ ?? '').trim();
    // P26：只有 QQ 主人私聊能看到规划；群聊/普通私聊只给情绪/情感。
    const includePlans = !key || (Boolean(ownerQQ) && String(key) === `private:${ownerQQ}`);
    const scopedId = characterIdForSession(key);
    try {
      const raw = JSON.parse(fs.readFileSync(characterPaths(scopedId || readCurrentCharacter().id).innerState, 'utf8'));
      return renderInnerState(normalizeInnerState(raw), {
        maxChars: cfg.characterHome?.inject?.innerChars ?? 800,
        includePlans,
      });
    } catch {
      return '';
    }
  }
  function characterHomeSkillsBlock(key = '') {
    if (cfg.characterHome?.enabled === false) return '';
    const dir = currentCharacterDir(key);
    if (!dir) return '';
    try {
      const ownerQQ = String(cfg.ownerQQ ?? '').trim();
      const channel = channelFromKey(key, ownerQQ);
      // P75-R6 / D5-BP74-06：未知/畸形会话 key 不渲染技巧入口与书单（书单场景兜底会把未知当 qq，必须在调用方先拦）。
      if (channel === 'unknown') return '';
      const principalId = channel === 'main' ? 'main' : channel === 'work' ? 'work' : channel === 'bili' ? 'bili' : 'qq';
      const pendingRequests = principalId === 'main'
        ? pendingSkillRequests(listCommands(dir, { state: 'planned' })).length
        : 0;
      let pendingResults = 0;
      if (principalId !== 'main') {
        try {
          const seen = readSkillRequestSeen(dir);
          pendingResults = resolvedSkillRequests(listCommands(dir), { key, limit: 20 })
            .filter((command) => !isSkillRequestSeen(seen, key, command.id))
            .length;
        } catch {}
      }
      return renderSkillPointer({
        canRequest: principalId !== 'main',
        isAdmin: principalId === 'main',
        pendingRequests,
        pendingResults,
        // P58-R5：按当前会话场景补 ≤3 本书单（同会话同书只提一次、6 小时冷却）。
        shelf: { characterDir: dir, scene: channel, sessionKey: key, limit: 3 },
      });
    } catch {
      return '';
    }
  }
  function currentInnerState() {
    const cur = readCurrentCharacter();
    if (!cur?.id) return null;
    try { return normalizeInnerState(JSON.parse(fs.readFileSync(characterPaths(cur.id).innerState, 'utf8'))); } catch { return null; }
  }
  function memoryMemoryConfig() {
    const m = cfg.characterHome?.memory && typeof cfg.characterHome.memory === 'object' ? cfg.characterHome.memory : {};
    return {
      short: m.shortInjectChars ?? 30000,
      long: m.longInjectChars ?? 10000,
      longCatalog: m.longCatalogChars ?? 7000,
      longRecall: m.longRecallChars ?? 3000,
      critical: m.criticalInjectChars ?? 10000,
      preview: m.previewChars ?? 300,
      recallEntry: m.longRecallEntryChars ?? 800,
      maxRecall: m.maxRecallEntries ?? 3,
      total: m.digestMaxChars ?? 50000,
      autoRecall: m.autoRecall !== false,
    };
  }

  function characterHomeMemoryDigest(key = '', { focusText = '', platform = '' } = {}) {
    if (cfg.characterHome?.enabled === false || cfg.characterHome?.memoryEnabled === false) return '';
    if (cfg.characterHome?.legacyMemoryCard === true) return '';
    const dir = currentCharacterDir(key);
    if (!dir) return '';
    const scene = platform
      || (String(key) === 'subsystem:main' ? 'main'
        : String(key).startsWith('subsystem:work') ? 'work'
          : String(key) === 'bili' ? 'bili' : 'qq');
    const mode = scene === 'bili' ? 'bili' : scene === 'main' ? 'owner' : scene === 'work' ? 'work' : 'qq';
    try {
      return renderMemoryDigest(dir, {
        mode, ownerQQ: String(cfg.ownerQQ ?? '').trim(), key, platform: scene, focusText,
        accessLines: mode === 'owner' ? [] : pendingAccessLines(dir, key, { now: Date.now() }),
        budgets: memoryMemoryConfig(),
        autoRecall: memoryMemoryConfig().autoRecall,
      });
    } catch {
      return '';
    }
  }

  function characterHomeMemoryBlock(key = '') {
    if (cfg.characterHome?.enabled === false || cfg.characterHome?.memoryEnabled === false) return '';
    if (cfg.characterHome?.legacyMemoryCard === true) return memoryCardPromptBlock(key);
    return characterHomeMemoryDigest(key);
  }

  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // **再**按上限截断——这样另一模式的内容不会白白占掉本次的注入预算。
  function personaIdentityText(character = null, fallbackName = null) {
    // 主人称呼以角色卡「际 → 家人 → 主人」为准，空时回退设置；不再只读 config。
    let owner = '主人';
    const characterDir = character?.dir ? String(character.dir) : currentCharacterDir();
    try { owner = resolveOwner({ characterDir, config: cfg }); } catch {}
    const fallback = fallbackName !== null ? String(fallbackName || '') : String(selfDisplayName || '');
    return buildPersonaIdentity({ name: personaNameFromCard(roleRawContent('qq-private', character), fallback || '这个角色'), owner });
  }

  function roleHintForMode(mode, key = '', personaMode = 'full', opts = {}) {
    const scoped = String(key ?? '').trim() ? characterForSessionKey(key) : null;
    const character = scoped || readCurrentCharacter();
    const characterId = String(character?.id ?? '').trim();
    const sceneId = personaSceneFromKey(key);
    const audience = sceneId === 'qq-group' || sceneId === 'bili' ? 'qq-group' : 'qq-private';
    const core = roleRawContent(audience, character);
    const scene = sceneId ? readPersonaLayerText('scene', sceneId, characterId) : '';
    const daily = readPersonaLayerText('daily', '', characterId);
    const tone = readPersonaLayerText('tone', '', characterId);
    // 单角色/没有通道映射时用 QQ 昵称兜底（与 1.17.0 逐字一致）；按通道取角色时用该角色名。
    const identity = personaIdentityText(character, scoped ? String(scoped.name || '') : String(selfDisplayName || ''));
    const composed = composePersonaLayers({
      core, scene, daily, tone, identity, personaMode, mode, maxChars: roleInjectMaxChars, sceneId,
    });
    const base = composed.text || '';
    // personaOnly：只要人格卡正文（唤醒提示词用）。管理员规则 / 记忆卡
    // 唤醒侧自己已经各拼过一遍，这里再拼会让同一段内容在一张纸条上出现两次。
    if (opts.personaOnly) return base;
    // 管理员规则放在人格卡之后、记忆之前：优先级高于人格卡，又不会被长记忆挤掉。
    const adminBlock = adminPromptLine(false);
    // 记忆：先 V2 四层；为空才回退旧衰减卡（兼容旧角色/未迁移）。
    const memoryBlock = characterHomeMemoryBlock(key) || memoryCardPromptBlock(key);
    const innerBlock = characterHomeInnerBlock(key);
    const skillsBlock = characterHomeSkillsBlock(key);
    return [base, innerBlock, skillsBlock, adminBlock, memoryBlock, voiceStatusLine()].filter(Boolean).join('\n\n');
  }
  function currentRoleHint(key = '', personaMode = 'full') {
    return roleHintForMode('v1', key, personaMode);
  }


  // 二代仿真模式专用角色提示：去掉一代的 [SILENT] / 空格分句等状态机指令，避免与工具协议冲突。
  // 为了不削减原角色卡内容，示例节不整体删除，而是把“用空格分条”的示范改写成“用逗号表示停顿”，
  // 让二代 AI 既保留原有人格示例，又不会照抄单条消息里的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
  // 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
  // 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 检测二代发送内容里“中文之间用空格”的不自然写法，用于给 AI 返回软提醒。
  // 只检测空格两侧都是中文/中文标点的情况，避免误伤英文单词间隔（如 DeepSeek V3）。
  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
    return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
  }

  // 检测二代发送内容里“分条断点不自然”的情况：某条消息以逗号/顿号等非终止标点结尾，
  // 或以“的/了/吗/呢/吧/是/在/把/被/让/给”等通常需要接后续成分的词结尾，下一条又紧跟中文内容，
  // 说明 AI 很可能把同一句话拆到了两条消息里。这里只做软提醒，不拦截、不改写。
  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
    // 这些是常见“短句但完整”的结尾，不应因为以“的/了”等结尾就被当成半句话。
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了', '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
  }

  function currentRoleHintV2(key = '', personaMode = 'full') {
    // V2 指针模式：只回地址与思考循环；模型用工具读卡/记忆。
    if (cfg.characterHome?.pointerMode !== false) {
      const pointer = characterHomePointerBlock(key);
      if (pointer) return pointer;
    }
    // 先按 〔二代〕/〔一代〕 标记筛小节；下面的逐行过滤只是给「没标记的老卡片」兜底。
    const raw = roleHintForMode('v2', key, personaMode);
    if (!raw) return '';
    // 一代仿真模式专用指令整行过滤，避免污染二代工具协议。
    // 用 role-card.js 导出的那份（文件顶部已 import）：这里原先又抄了一份同源正则，
    // 两份"哪行算一代指令"的安全相关过滤器一旦漂移，就会出现"selectRoleText 认为是二代内容、
    // 这里却把一代指令漏进二代提示词"这种只在特定角色卡上复现的错。
    const lines = raw.split('\n');
    const kept = [];
    let inExampleSection = false;
    for (const line of lines) {
      if (/^##\s*.*回复示例/.test(line)) {
        inExampleSection = true;
        // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
        kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
        continue;
      }
      if (inExampleSection && /^##\s/.test(line)) {
        inExampleSection = false;
      }
      if (inExampleSection) {
        kept.push(convertExampleSpacesToComma(line));
      } else if (!GEN1_ROLE_LINE_RE.test(line)) {
        kept.push(line);
      }
    }
    return kept.join('\n');
  }

  // ── 群成员 / 引用解析 / 群资料 / 反馈与工具日志；实现在 src/bridge/chat-support.js ──
  const chatSupport = createChatSupport({
    fs, log, cfg, getBot: () => bot, segmentsToText, parseSessionKey, fishGroupNames,
    FEEDBACK_FILE, TOOL_LOG_FILE, GROUP_POLICY_FILE, STATE_DIR,
    readJsonSafe, atomicWriteJson, redactSensitiveText, readLogContentMode, redactForLog,
    createCappedLogger, truncateText, normalizeGroupPolicy, groupTier,
  });
  const {
    pruneGroupMemberNameCache, assertGroupMember, resolveGroupMemberName, pruneReplyInfoCache,
    resolveReplyInfo, resolveReplyTargetV2, isQuoteTargetSelf,
    readFeedbackEntries, appendFeedbackEntry, readToolLog, appendToolLog, redactSensitive, sanitizeToolArgs,
    readGroupPolicy, ensureGroupMeta, groupProfile, groupNameForMemory,
  } = chatSupport;
  const setGroupPolicyCache = chatSupport.setGroupPolicyCache;



  const wakeService = createWakeService({
    getCfg: () => cfg, getCurrentMode: () => currentMode, getSocialV2: () => socialV2,
    getSelfNickname: () => selfNickname, getSelfDisplayName: () => selfDisplayName, getSelfUserId: () => selfUserId,
    // P59-R10：唤醒提示里的「我的 QQ 号」按会话所属通道取；单号/无映射回落全局。
    getSelfUserIdFor: (key) => {
      const ch = channelForSessionKey(channels, key, primaryUin);
      return (ch && ch.selfUserId) ? ch.selfUserId : selfUserId;
    },
    // P59-R11：昵称/显示名也按通道取（两个号昵称不同，不能说错自己的名字）。
    getSelfNicknameFor: (key) => {
      const ch = channelForSessionKey(channels, key, primaryUin);
      return (ch && (ch.selfNickname || ch.selfDisplayName)) ? ch.selfNickname || String(ch.selfDisplayName).toLowerCase() : selfNickname;
    },
    getSelfDisplayNameFor: (key) => {
      const ch = channelForSessionKey(channels, key, primaryUin);
      return (ch && ch.selfDisplayName) ? ch.selfDisplayName : selfDisplayName;
    },
    // P59-R11：角色名/目录也按通道取（B 通道的唤醒里必须是 B 的名字/人格/记忆卡）。
    readRoleStateFor: (key) => {
      const scoped = String(key ?? '').trim() ? characterForSessionKey(key) : null;
      if (scoped) return { role: scoped.name, characterId: scoped.id, epoch: Number(scoped.epoch) || 0 };
      return readRoleState();
    },
    characterDirForSession: (key) => (String(key ?? '').trim() ? characterDirForSession(key) : ''),
    characterIdForSession: (key) => (String(key ?? '').trim() ? characterIdForSession(key) : ''),
    getStickerEntries: stickerService.getStickerEntries, getState: () => state, setLastWakePromptMeta: (v) => { lastWakePromptMeta = v; },
    socialV2, pendingWakeKeys, sessionWakeIds, sessionCharacterIds, saveSocialV2State, getSocialV2State,
    armPendingWakeLease, disarmPendingWakeLease, cancelReplyCheckV2, setupSleepTimerV2, deliverPrompt,
    tokenGuardCfg, tokenGuardWakeBlock, resetTokenTurn, isFreeWakeReason, isTimerWakeReason, isConversationBusyV2,
    busyReasonV2, qqSendChannelStatus: channelHealth.qqSendChannelStatus, isSessionAllowedInCurrentMode, evaluateConversationFishGuard, fishGuardReasonText,
    isHardDirectWakeReason, hasStrictDirectUnread, isSmallGroupDirectWake, fishGuardDirectUnread, fishGuardOwnerUnread,
    groupProfile, atInfo, isDirectedAtAi, looksLikeUnfinished, suggestQuietMsV2, readRoleState, roleHintForMode,
    currentRoleHintV2, personaSceneFromKey, composePersonaLayers, readCurrentCharacter, selfIdentityPath,
    buildSelfIdentityBlock, buildProvenanceBlock, adminPromptLine, memoryCardPromptBlock, buildStickerContext,
    buildStickerStrategyHint, stickerMatchFor, characterHomeInnerBlock, characterHomeMemoryBlock,
    characterHomeMemoryDigest, characterHomeSkillsBlock,
    formatMemoryV2, formatParticipationV2, formatInitialPromptV2, closurePromptLineV2,
    voiceStatusLine, v2ToolEnabled, atomicWriteJson, STATE_DIR, biliMemory, log, logThrottled: channelHealth.logThrottled,
  });
  function evaluateWakeTriggerV2(...args) { return wakeService.evaluateWakeTriggerV2(...args); }
  function buildWakeSnapshotV2(...args) { return wakeService.buildWakeSnapshotV2(...args); }
  function wakeFoldedNoticeV2(...args) { return wakeService.wakeFoldedNoticeV2(...args); }
  function selfIdentityTextV2(...args) { return wakeService.selfIdentityTextV2(...args); }
  function personaWakeBlockV2(...args) { return wakeService.personaWakeBlockV2(...args); }
  function buildWakePromptV2(...args) { return wakeService.buildWakePromptV2(...args); }
  function buildContinuationPromptV2(...args) { return wakeService.buildContinuationPromptV2(...args); }
  function buildWakeReminderPromptV2(...args) { return wakeService.buildWakeReminderPromptV2(...args); }
  async function sendWakePromptV2(...args) { return wakeService.sendWakePromptV2(...args); }
  function unseenUnreadV2(...args) { return wakeService.unseenUnreadV2(...args); }
  function unreadNoticeV2(...args) { return wakeService.unreadNoticeV2(...args); }
  function readThroughSeqV2(...args) { return wakeService.readThroughSeqV2(...args); }
  function noteModelMessagesV2(...args) { return wakeService.noteModelMessagesV2(...args); }
  function requestedReadThroughSeqV2(...args) { return wakeService.requestedReadThroughSeqV2(...args); }
  function acknowledgeMessagesV2(...args) { return wakeService.acknowledgeMessagesV2(...args); }
  function replyTimingV2(...args) { return wakeService.replyTimingV2(...args); }
  function conversationIdentityLineV2(...args) { return wakeService.conversationIdentityLineV2(...args); }
  function saveQqSelfIdentity(...args) { return wakeService.saveQqSelfIdentity(...args); }

  // ── 上线补历史消息（socialV2.history） ──────────────────────────────────
  //
  // 用户需求（2026-10-24）：每次上线查看历史消息，防止错过群友在掉线期间发的消息；
  // 设置里可关，默认勾选打开。
  //
  // 为什么必须用历史接口：SnowLuma 只在 WebSocket 在线时推送消息，桥接/QQ 掉线期间
  // 的消息不会补发；它们只存在 QQ 服务端。桥接启动或 QQ 账号重新上线时，对**已经在
  // 二代状态里、且完成过首次唤醒**的白名单会话各取最近 N 条，按 messageId + 时间水位
  // 去重后并入 unread（标 history=true）。只补历史、不重复走 handleIncoming，
  // 所以不会触发鱼群/黑话/唤醒触发器的二次判定（唤醒由这里单独调度一次）。
  const HISTORY_CATCHUP_THROTTLE_MS = 10_000;
  const historyFetchErrorAt = new Map();
  // 按 action 记录「这个运行时没实现」：群历史可用但好友历史不可用时，不能一起关掉。
  const historyService = createHistoryService({
    getCfg: () => cfg, getCurrentMode: () => currentMode, getSocialV2: () => socialV2,
    getSocialV2State, saveSocialV2State, isSessionAllowedInCurrentMode,
    segmentsToText, extractMediaFromSegments, extractForwardIds, truncateText, truncateTextTail,
    isFishName, ownerMessageLabel, selectMissedHistory, summarizeHistoryCatchup, historyWatermark,
    normalizeHistoryConfig, HISTORY_CATCHUP_THROTTLE_MS, historyFetchErrorAt, scheduleWakeV2, getSelfUserId: () => selfUserId,
    // P59-R10：按 uin 找通道（补历史/自己的旧消息判定用各自的 HTTP/self_id）。
    resolveChannelByUin: (uin) => (uin ? channels.get(String(uin)) : primaryChannelOf(channels, primaryUin)),
    fetch, AbortSignal, log,
  });
  function historyCatchUpConfig(...args) { return historyService.historyCatchUpConfig(...args); }
  function historyCatchUpTargets(...args) { return historyService.historyCatchUpTargets(...args); }
  async function fetchOneBotHistory(...args) { return historyService.fetchOneBotHistory(...args); }
  async function historyCandidateFromRaw(...args) { return historyService.historyCandidateFromRaw(...args); }
  function appendHistoryCatchupV2(...args) { return historyService.appendHistoryCatchupV2(...args); }
  async function catchUpHistoryForConversation(...args) { return historyService.catchUpHistoryForConversation(...args); }
  async function runHistoryCatchUp(...args) { return historyService.runHistoryCatchUp(...args); }

  const lifecycleService = createLifecycleService({
    getSocialV2: () => socialV2, pendingWakeKeys, wakeConfigUpdatedKeys, markReadCalledKeys,
    wakeConfigMissCount, getMessageMediaStore: () => messageMediaStore, promptQueues, clearTimeout,
  });
  function clearSocialV2Timers(...args) { return lifecycleService.clearSocialV2Timers(...args); }
  function clearAllSocialV2Timers(...args) { return lifecycleService.clearAllSocialV2Timers(...args); }
  function drainPromptQueue(...args) { return lifecycleService.drainPromptQueue(...args); }
  function drainAllPromptQueues(...args) { return lifecycleService.drainAllPromptQueues(...args); }



  // QQ 消息 → DSH prompt
  // 只传 inbound.js 实际解构的依赖（R4 清掉 R3 后遗留的旧 social/chat 键）。
  // P69-S1（D4 BE-16）：inbound 在「通过白名单/模式/人黑名单闸门、且不是空文本」之后
  // 调 recordMemoryInboxEvent；这里包一层，同一处把群消息写进公开 feed（私信不写）。
  function recordInboundMemoryInbox(args) {
    recordMemoryInboxEvent(args);
    if (args?.kind !== 'group') return;
    appendPublicFeed({
      groupId: args.event?.group_id ?? args.event?.groupId ?? '',
      senderId: args.event?.user_id ?? '',
      senderName: args.event?.sender?.card || args.event?.sender?.nickname || '',
      isOwner: args.isOwner === true,
      text: args.plainContent || args.textContent || '',
    });
  }
  // P74-S6 R18：QQ 群聊策略运行时（与主人 HTTP 共用同一持久化文件；本进程自有 1s 调度拍，仅做到期批次/主动候选）。
  const chatPolicyRuntime = createChatPolicyRuntime({ log: (message) => log(message) });
  let qqGroupPolicyTimer = null;
  async function tickQqGroupPolicies() {
    try {
      const atNow = Date.now();
      // P74-S6 R18：安静时段（主循环 rhythm.quietHours 优先，空则沿用 quietStart/quietEnd）内不产生任何在线批次/主动唤醒；批次 pending 保留到安静结束。
      let quietNow = false;
      try {
        const mainCfg = cfg?.subsystems?.main;
        if (mainCfg) quietNow = isQuietMinute(localMinuteOfDay(atNow, 'Asia/Shanghai'), resolveQuietWindows(mainCfg));
      } catch { quietNow = false; }
      const byDir = new Map();
      for (const item of (listCharacters() || [])) {
        const dir = String(item?.dir ?? '').trim();
        if (dir) byDir.set(dir, new Set());
      }
      for (const key of (socialV2?.conversations?.keys?.() || [])) {
        if (!String(key).startsWith('group:')) continue;
        const dir = String(currentCharacterDir(key) || '').trim();
        if (!dir) continue;
        if (!byDir.has(dir)) byDir.set(dir, new Set());
        byDir.get(dir).add(key);
      }
      for (const [dir, keySet] of byDir) {
        let listed = [];
        try { listed = chatPolicyRuntime.listPolicies(dir).policies || []; } catch { listed = []; }
        for (const p of listed) if (p.platform === 'qq' && p.key) keySet.add(p.key);
        if (!keySet.size) continue;
        let sleeping = false;
        try { sleeping = isLifeSleepingForPolicy(dir) === true; } catch { sleeping = false; }
        await chatPolicyRuntime.tick({
          platform: 'qq', charDir: dir, keys: [...keySet], at: atNow,
          sleeping, quiet: quietNow, frozen: socialV2?.paused === true,
          busyOf: (key) => { try { return isConversationBusyV2(key, getSocialV2State(key)) === true; } catch { return true; } },
          onWake: ({ key, reason }) => {
            if (socialV2?.paused) return false;
            if (!isSessionAllowedInCurrentMode(key)) return false;
            if (isConversationBusyV2(key, getSocialV2State(key))) return false;
            scheduleWakeV2(key, reason);
            return true;
          },
        });
      }
    } catch (error) { log(`[群策略] QQ 调度拍异常：${String(error?.message ?? error).slice(0, 120)}`); }
  }
  const inbound = createInboundHandler({
    log, logThrottled: channelHealth.logThrottled, appendActivity, auditOwner, auditActor, auditOnce,
    convKey, modeAllowed, getCurrentMode: () => currentMode, isSessionAllowedInCurrentMode, senderBlocked, ensureGroupMeta,
    resolveGroupMemberName, resolveReplyInfo, segmentsToText, extractMediaFromSegments, isQuoteTargetSelf, selfUserId,
    messageMediaStore, MAX_MEDIA_STORE_PER_KEY, getState: () => state, bumpSessionEpoch: () => { sessionEpoch += 1; },
    getSocialV2: () => socialV2, getSocialV2State, saveSocialV2State, pending, seenForwardIds,
    voiceLastSpeaker, voiceOwnerAt, sessionPromises, queued,
    noteSecretInInbound, recordMemoryInboxEvent: recordInboundMemoryInbox, recordOwnerCode, recordFishWindow, isFishName, evaluateConversationFishGuard, fishGuardReasonText,
    ensureFishGroupName, readRoleState, writeRoleState, sanitizeRoleName, isSpamCommandText, isDirectAddress,
    appendSocialV2Message, appendSocialV2Poke, noteClosureReopenV2,
    closureSuppressesWake, drainPromptQueue, extractForwardIds,
    getBot: () => bot, retireSession, forgetConversationCaches, forgetAgentToken, saveState, sendToQQ,
    api, withTimeout, evaluateWakeTriggerV2, scheduleWakeV2, canConsumePending,
    isOwnerOnlyFrame, buildQuestionAnswers, APPROVE_WORDS, REJECT_WORDS, getCfg: () => cfg,
    ROOT, fs, path, stateDir: STATE_DIR, readCurrentCharacter,
    atInfo, chatPolicyRuntime, fetchOneBotImage,
    chatPolicyCharDir: (key) => { try { return currentCharacterDir(key); } catch { return ''; } },
    chatPolicySleeping: (key) => { try { return isLifeSleepingForPolicy(currentCharacterDir(key)) === true; } catch { return false; } },
    chatPolicyTimezone: () => 'Asia/Shanghai',
  });
  ensureQqPresetSession();
  async function handleIncoming(...args) { return inbound.handleIncoming(...args); }
  async function handlePokeNotice(...args) { return inbound.handlePokeNotice(...args); }
  async function handlePendingAnswer(...args) { return inbound.handlePendingAnswer(...args); }
  async function cancelPendingEntry(...args) { return inbound.cancelPendingEntry(...args); }
  async function registerPending(...args) { return inbound.registerPending(...args); }

  // DSH 事件流 → QQ

  /**
   * 把一条 session/event 喂给该会话的 turn collector，并维护 collectors 的生命周期。
   *
   * 两条不变量（都曾被真实故障踩过）：
   *   ① 只为 turn/start 建 collector —— 任何事件都建的话，一条重连后补发的
   *      assistant/message 就会留下永不结束的空 collector，而「会话是否繁忙」正是按
   *      collectors.has() 判断的 ⇒ 这个会话从此再也收不到唤醒；
   *   ② turn/end 即使没有匹配的 turn/start（重连快照没带上）也要清掉已成空壳的
   *      collector，否则同样会永久繁忙。
   */
  const turnService = createTurnService({
    collectors, v2TurnStartAt, v2TurnActivityAt, turnLeaseNoted, toolCallNames, pendingSendToolCalls, sendToolSucceededSessions,
    turnGuard, gateEvents, bridgeDailyUsage, bridgeBudgetLimits, evaluateBudget, api,
    recordSessionSnapshot, recordSessionUsage, reverse, sessionWakeIds, sessionCharacterIds, contextTelemetry,
    isCurrentSession, createTurnCollector,
    sanitizeToolArgs, appendToolLog, isSendToolName, getSocialV2State, resetWakeConfigV2, saveSocialV2State,
    isSilentMarker, SILENT_MARKER, silentTurns, SILENT_TURN_TIMEOUT_MS, pendingWakeKeys, wakeConfigUpdatedKeys,
    markReadCalledKeys, wakeConfigMissCount, ensureWakeableV2, armPendingWakeLease, disarmPendingWakeLease,
    clearAllPendingWakeLeases, deliverPrompt, buildWakeReminderPromptV2, replayPendingWakeReasonsV2,
    sendToQQ, appendActivity, mdToPlain, log,
    shouldAuditKey, SENSITIVE_RE, KNOWN_AGENT_TOKENS, registerPending, cancelPendingEntry, activeWaits,
    getCfg: () => cfg, getCurrentMode: () => currentMode, sleep,
    noteGateToolCall: (key, name) => notePromptToolV2(key, name),
  });
  function trackTurnEvent(...args) { return turnService.trackTurnEvent(...args); }
  function guardTurnEvent(...args) { return turnService.guardTurnEvent(...args); }
  async function pumpMux(...args) { return turnService.pumpMux(...args); }

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）：P59-R10 起每个 QQ 号一条 WS。
  // 单号用户仍然只有一条，`bot` 别名指向主通道，所有旧代码路径不用改。
  const specs = (channelPlan.channels && channelPlan.channels.length)
    ? channelPlan.channels
    : ((channelPlan.issues && channelPlan.issues.length) ? [] : [channelHealth.channelSpecFromCfg()]);
  const runtimeList = [];
  for (const spec of specs) {
    const client = new SnowLumaWebSocketClient({
      url: spec.wsUrl || cfg.snowluma?.wsUrl,
      accessToken: spec.wsToken || cfg.snowluma?.accessToken || undefined,
      reconnect: true,
    });
    runtimeList.push({
      uin: String(spec.uin || ''),
      uinMasked: String(spec.uinMasked || (spec.uin ? maskUin(spec.uin) : '')),
      characterId: String(spec.characterId || ''),
      characterName: String(spec.characterName || ''),
      wsUrl: spec.wsUrl || cfg.snowluma?.wsUrl || '',
      wsToken: String(spec.wsToken || ''),
      httpUrl: spec.httpUrl || cfg.snowluma?.httpUrl || '',
      httpToken: String(spec.httpToken || ''),
      ports: { http: Number(spec.ports?.http) || 0, ws: Number(spec.ports?.ws) || 0 },
      source: spec.source === 'profile' ? 'profile' : 'legacy',
      bot: client,
      health: channelHealth.createSnowlumaHealth(),
      selfUserId: '',
      selfNickname: '',
      selfDisplayName: '',
      tokenHealAt: 0,
      lastError: '',
      isPrimary: false,
      tokenHeal: null,
    });
  }
  const primaryChannel = runtimeList.find((channel) => channel.uin && channel.uin === primaryUin) || runtimeList[0] || null;
  // 主通道复用全局 snowlumaHealth 对象：/api/status 的顶层 connected/accountOnline 和旧
  // 控制台字段仍指向主通道（单号用户看到的字段名与旧版完全一致）。
  if (primaryChannel) primaryChannel.health = channelHealth.snowlumaHealth;
  for (const channel of runtimeList) {
    channel.isPrimary = channel === primaryChannel;
    channels.set(channel.uin || '__legacy', channel);
  }
  bot = primaryChannel?.bot ?? null;
  if (primaryChannel && !primaryUin && primaryChannel.uin) primaryUin = primaryChannel.uin;
  if (runtimeList.length > 1) {
    log(`[channels] 已装配 ${runtimeList.length} 条 WS 通道，主通道 ${primaryChannel?.uinMasked || '未定'}`);
  }
  // 通道就绪后再补发启动时积压的 outbox（条目带 uin，会走各自通道）。
  void outbox.flush('startup').catch((error) => log(`[outbox] 启动补发异常：${error?.message ?? error}`));

  // 每通道独立 token 自愈（主通道写回 config.json；第二号只改内存）。
  for (const channel of channels.values()) {
    channel.tokenHeal = createTokenHealService({
      getCfg: () => cfg,
      getBot: () => channel.bot,
      persistSnowLumaEndpoint,
      persistToken,
      discoverSnowLumaConnection,
      discoverOneBotConnectionForUin,
      path,
      ROOT,
      CONFIG_FILE,
      log,
    });
  }

  for (const channel of channels.values()) {
    attachBotRuntime(channel.bot, {
      channel,
      getCfg: () => cfg,
      snowlumaHealth: channel.health,
      handleIncoming,
      handlePokeNotice,
      noteUpstreamPacket: channelHealth.noteUpstreamPacket,
      noteReceiveHealth: channelHealth.noteReceiveHealth,
      setAccountOnline: channelHealth.setAccountOnline,
      reportSnowlumaHealth: channelHealth.reportSnowlumaHealth,
      log,
      notifySendChannelUp: channelHealth.notifySendChannelUp,
      notifySendChannelDown: channelHealth.notifySendChannelDown,
      pollSnowlumaStatus: () => channelHealth.pollChannelStatus(channel),
      reconcileAllowlist: (reason) => { if (channel.isPrimary) channelHealth.reconcileAllowlist(reason); },
      saveQqSelfIdentity: () => saveQqSelfIdentity(channel),
      runHistoryCatchUp: (reason, opts = {}) => runHistoryCatchUp(reason, { ...opts, uin: channel.uin || '' }),
      syncTokenToFile: () => channel.tokenHeal.syncTokenToFile(channel),
      healTokenIfStale: (reason) => channel.tokenHeal.healTokenIfStale(reason, channel),
      setSelfNickname: (v) => { channel.selfNickname = v; if (channel.isPrimary) selfNickname = v; },
      setSelfDisplayName: (v) => { channel.selfDisplayName = v; if (channel.isPrimary) selfDisplayName = v; },
      setSelfUserId: (v) => { channel.selfUserId = String(v); if (channel.isPrimary) selfUserId = String(v); },
    });
  }

  // SnowLuma 尚未就绪时不阻塞桥接启动：SDK 自带后台重连，DSH 侧照常连接。
  for (const channel of channels.values()) {
    channel.bot.connect().catch((error) => {
      // 说明为什么"第一次连不上"在这里几乎是**必然**的，避免用户把它当成故障：
      // SnowLuma 的 **HTTP token（默认 3000）与 WS token（默认 3001）是两个不同的值**
      // （实测：同一个账号，两者不同；config.json 只能存一个，存的是 HTTP 那个）。
      // 所以 WS 首次连接通常会被拒 → close(1006) → 触发 token 自愈（重新发现 WS token）
      // → 重连成功后才是「SnowLuma 已连接」。若 homeDir 没配/被移动/读不到 SnowLuma 的
      // config/onebot_<QQ>.json，自愈就无从下手，这时才会一直连不上 —— 那种情况请查
      // 日志里的「token 自愈失败」与 config.json 的 snowluma.homeDir。
      log(`SnowLuma 首次连接未成功${channel.uinMasked ? `（${channel.uinMasked}）` : ''}（将在后台自动重连并尝试自愈 WS token）: ${error?.message ?? error}`);
    });
  }
  log('桥接已启动。按 Ctrl+C 退出。');
  // 预热表情库：启动时同步一次 QQ 收藏表情，失败不阻塞（AI 首次调用工具时还会再试）。
  if (cfg.socialV2?.sticker?.enabled !== false) {
    syncStickerLibrary(true).catch((error) => log('启动预热表情库失败:', error?.message ?? error));
  }

  // ── B站：记忆注入 / 动态同步 / 每天 8 次分享 ─────────────────────────────
  // groups 为空时默认跟随 allow.groups（白名单群）。这是用户明确要求的“白名单每个群”。
  // 设置页的「启动B站」开关在合体层 config.json（不是桥接 config.json）。
  // 桥接的分享定时器以前只在启动时读一次 biliBridge.enabled，用户关了开关也照发；
  // 这里按 mtime 缓存 30 秒读一次，关了就跳过（2026-10-26 修）。
  let biliStartCache = { at: 0, enabled: true };
  function biliStartEnabledByUnified() {
    const now = Date.now();
    if (now - biliStartCache.at < 30_000) return biliStartCache.enabled;
    let enabled = true;
    try {
      const file = path.join(SURFCORE_DIR, 'config.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      enabled = data?.platforms?.start?.bili !== false;
    } catch {}
    biliStartCache = { at: now, enabled };
    return enabled;
  }

  const biliGroupList = (list) => (Array.isArray(list) ? list : [])
    .map((v) => String(v).trim())
    .filter((v) => /^\d+$/.test(v));
  if (cfg.biliBridge?.enabled) {
    const shareGroups = biliGroupList(cfg.biliBridge.share.groups.length ? cfg.biliBridge.share.groups : cfg.allow.groups);
    const dynamicsGroups = biliGroupList(cfg.biliBridge.dynamics.groups.length ? cfg.biliBridge.dynamics.groups : cfg.allow.groups);
    if (cfg.biliBridge.memory.enabled) {
      void biliMemory.refresh({ force: true });
      const t = setInterval(() => { void biliMemory.refresh(); }, cfg.biliBridge.memory.refreshIntervalMs);
      t.unref?.();
    }
    if (cfg.biliBridge.dynamics.enabled && dynamicsGroups.length) {
      biliDynamics = createBiliDynamicsSync({
        stateDir: PLATFORM_STATE_DIR,
        log,
        sendToQQ,
        groups: dynamicsGroups,
        isReady: () => channelHealth.snowlumaHealth.connected === true,
        intervalMs: cfg.biliBridge.dynamics.pollIntervalMs,
        selfName: biliMemory.selfName?.() ?? '',
      });
      biliDynamics.start();
    } else if (cfg.biliBridge.dynamics.enabled) {
      log('[B站动态] 没有白名单群，未启动');
    }
    if (cfg.biliBridge.share.enabled && shareGroups.length) {
      biliShare = createBiliShareScheduler({
        stateDir: PLATFORM_STATE_DIR,
        log,
        deliverPrompt,
        groups: shareGroups,
        memory: biliMemory,
        isReady: () => dshReady,
        times: cfg.biliBridge.share.times,
        gapMs: cfg.biliBridge.share.gapMs,
        getMode: () => currentMode,
        sendCard: sendBiliCard,
        isEnabled: () => cfg.biliBridge?.enabled !== false && biliStartEnabledByUnified(),
      });
      biliShare.start();
    } else if (cfg.biliBridge.share.enabled) {
      log('[B站分享] 没有白名单群，未启动');
    }
  }

  channelHealth.start();
  // P74-S6 R18：QQ 群策略调度拍（1s；unref 不阻止退出；无策略/无待批时零唤醒零写入）。
  try {
    if (process.env.SURFCORE_SKIP_AUTOSTART !== '1') {
      qqGroupPolicyTimer = setInterval(tickQqGroupPolicies, 1000);
      try { qqGroupPolicyTimer.unref?.(); } catch {}
    }
  } catch {}
  const consoleServer = createConsoleBoot({ ACTIVE_WAIT_LEASE_MS, ACTIVITY_LOG, CONFIG_FILE, CONVERSATION_TOKENS,
    DSH_CONTROL_TIMEOUT_MS, DSH_HOME, FEEDBACK_FILE, GROUP_POLICY_FILE, KNOWN_AGENT_TOKENS, LIMIT_MUTE_FILE,
    MAX_MEDIA_BYTES, MAX_MEDIA_PIXELS, PRESET_BACKUP_DIR, PRESET_NAMES, REASONING_EFFORT_DEFAULT,
    REASONING_EFFORT_OPTIONS, ROLE_CONTENT_MAX_BYTES, ROLE_NAME_MAX, ROOT, SEND_TIMEOUT_MS, SOCIAL_V2_FILE,
    STATE_DIR, SURFCORE_DIR, TOOL_LOG_FILE, WAIT_STREAK_LIMIT, WAIT_STREAK_RESET_MS, acknowledgeMessagesV2,
    activeWaits, allowed, api, appendActivity, appendFeedbackEntry, appendMemoryV2, applyRoleInjectLimit,
    applyStickerNoteV2, assertGroupMember, assessClosureV2, atomicWriteJson, atomicWriteText, auditOwner,
    backupPresetFile, biliCharacterEnabled, biliDynamics, biliMemory, biliOwnerGateInfo, biliShare, bot,
    bridgeBudgetLimits, bridgeDailyUsage, bumpModelSelectionEpoch: () => { modelSelectionEpoch += 1; },
    bumpSessionEpoch: () => { sessionEpoch += 1; }, cancelPendingEntry, cancelReplyCheckV2, canonicalV2Key,
    captureSendGuard, cfg, channelBlockedCode, channels, characterForSessionKey, characterHomeInnerBlock,
    characterHomeMemoryBlock, characterHomeMemoryDigest, characterHomeSkillsBlock, characterIdForSession,
    clearAllPendingWakeLeases, clearAllSocialV2Timers, clearSocialV2Timers, closeConversationV2, closureConfigV2,
    collectStickerV2, collectors, computeGapsV2, computeWakeSafetyV2, currentCharacterDir, currentMode,
    currentRoleHint, currentRoleHintV2, deliverPrompt, drainAllPromptQueues, drainPromptQueue, ensureGroupMeta,
    ensureSession, ensureWakeableV2, escapeCqText, feedbackTimes, fetchMediaData, fetchModelCatalog,
    findCjkSpaceWarning, findMessageMedia, findSplitBoundaryWarning, fishGuardSendBlock, followsDefaultModel,
    forgetAgentToken, formatMemoryV2, formatParticipationV2, gateEvents,
    getDefaultModelCacheError: () => defaultModelCache.error, getDshReady: () => dshReady, getImageDimensions,
    getImageInputSupport: () => imageInputSupport, getInitialPromptsWritable: mainGlue.getInitialPromptsWritable,
    getLastForcedAgentStickerSync: stickerService.getLastForcedAgentStickerSync, getModelStatusState: () => modelStatusState,
    getRoleInjectMaxChars: () => roleInjectMaxChars, getSelfDisplayName: () => selfDisplayName,
    getSelfUserId: () => selfUserId, getSocialV2State, getStateDirHardened: () => stateDirHardened,
    getStickerEntries: stickerService.getStickerEntries, getStickerImageData, getStickerSyncedAt: stickerService.getStickerSyncedAt,
    groupProfile, hardenStateDirAcl, initialPromptMaxChars, initialPrompts, installedPresetYaml,
    invalidateDefaultModel, isConnectionSendError, isConversationBusyV2, isDirectedAtAi,
    isSessionAllowedInCurrentMode, isSleepingConfigV2, knownPresetName, lastSendFailed, listPresetBackups,
    loadConfig, loadOrCreateConsoleToken, log, markReadCalledKeys, mediaFallbackText, memoryCardNotifyAt,
    memoryCardPromptBlock, messageMediaStore, mimeFromBuffer, mimeFromUrl, modeAllowed, modelAppliedKeys,
    modelAppliedSessions, normalizeIdList, normalizeOwnerQQ, normalizeReasoningEffort, normalizeSpeakerIdsV2,
    noteModelMessagesV2, notePromptReadV2, outbox, ownerAudit, pending, pendingSendToolCalls, pendingWakeKeys,
    pickWakeTriggersV2, preSleepWaitBlockedV2, presetSourceYaml, presetStatus, priceTable, primaryUin, promptQueues,
    queued, queuedHintAt, readActivityTail, readBiliTimeoutMutes, readCharacterProfileRaw, readConfigObject,
    readCurrentCharacter, readFeedbackEntries, readGroupPolicy, readLimitMutes, readPresetPromptText,
    readRoleContent, readRoleState, readThroughSeqV2, readToolLog, reconcileSessionPolicies, recordModelRequested,
    recordSentMessagesV2, redactKnownTokensOnly, refreshAllDefaultWakeConfigsV2, releaseLock, replyTimingV2,
    reportLimitEvent, requestedReadThroughSeqV2, resolveDefaultModel, resolveReplyInfo, resolveReplyTargetV2,
    resolveRequestCharacterByToken, resolveVoicePathForOperator, resolveVoicePathForV2, reverse, roleFilePath,
    roleSummaries, roleWarnings, runHistoryCatchUp, sanitizeRoleName, saveSocialV2State, saveState,
    scheduleReplyCheckV2, seenForwardIds, selfIdentityTextV2, selfUserId, sendMessagesV2, sendOwnerAttachment, sendRateLimitInfo,
    sendStickerV2, sendToQQ, sendToolSucceededSessions, sendVoiceForV2, sendVoiceV2, sendWakePromptV2, sessionModels,
    sessionPromises, setGroupPolicyCache,
    setImageInputSupport: (value) => { imageInputSupport = value; }, setInitialPrompt,
    setLastForcedAgentStickerSync: stickerService.setLastForcedAgentStickerSync,
    setRoleInjectMaxChars: (value) => { roleInjectMaxChars = value; },
    setStateDirHardened: (value) => { stateDirHardened = value; }, setStickerRemarkV2, setupSleepTimerV2,
    shouldBlockSilentReply, silentTurns, sleep, snowlumaHealthSnapshot: channelHealth.snapshot, socialV2, state, stickerEnabled,
    stickerMatchFor, stickerStoreWritable: stickerService.stickerStoreWritable, stopRetiredSessionWork, suggestQuietMsV2, syncStickerLibrary,
    synthesizeVoiceText, tokenGuardSendBlock, tokenGuardWakeBlock, tokenLedger, toolCallNames, turnLeaseNoted,
    unquoteJsonString, unreadNoticeV2, updateConfigObject, v2ToolEnabled, v2TurnStartAt, validateRoleContent, validateRoleName,
    verifyVoiceMessageSent, voiceBudgetCheck, voiceBudgetCommit, voiceCfg, voiceCloudSettings, voiceLastSentAt,
    voiceLibrary, voiceSendTimes, voiceTriggerBlock, waitStreaks, wakeConfigMissCount, wakeConfigUpdatedKeys,
    wakeGuardSnapshot, withTimeout, writeConfigFilePreservingSecrets, writeRoleContent, writeRoleState
  }).listen();

  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  flushSocialV2OnExit();
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  flushSocialV2OnExit();
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只记 message 的话，「偶发一次」和「已经坏了六小时」看起来一模一样。
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕获异常兜底。
 *
 * 为什么必须有：`log()` 是从 SnowLuma SDK 的 socket 事件回调里被调用的，而 SDK 的
 * emitter 逐个调用监听器、不做任何保护。stdout 的读者（守护 cmd 窗口）一旦消失，
 * `console.log` 会抛 EPIPE —— 这个异常会一路穿过 log() → 监听器 → emit → socket 回调，
 * 变成 uncaughtException。没有兜底的话整个 24/7 进程直接死掉且不留堆栈，
 * 在 start.bat 的重启循环里就变成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  // M-6 的退出 flush：SIGINT/SIGTERM 早就挂了，只有这条致命路径漏了 ——
  // 崩溃时最近 1.5s 的去抖未读状态会丢。异常处理器本身必须容错。
  try { flushSocialV2OnExit(); } catch {}
  try { saveState(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => {
  // 正常退出（包括测试/宿主主动 process.exit）也要把待写状态落盘。
  try { flushSocialV2OnExit(); } catch {}
  releaseLock();
});

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
