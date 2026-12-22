/**
 * @file lib/index.js
 * @role 宿主半边（唯一后端）：注册 HTTP API、装配所有服务、调度 B站 与后台任务。
 * @exports name, inject, apply
 * @depends store/paths/characters/privacy/security/persona-view/memory/platforms/scheduler/updates/pet/token-budget…
 * @note 所有路由只接受本机回环 + DSH connection.requestRejection；写操作要求 application/json 且同源。
 * @note `platforms.start.{qq,bili,voice}` 是自动启动开关：默认 false，只影响插件加载时是否拉起（桌宠是第三方模块，不自动启动）；
 *       手动 startComponent / start-qq / start-bili 不再受它拦截，保存配置也不会停掉正在跑的平台。
 * @ai 加接口三步：① 写 async function handleXxx(req,res)（失败带 code/error/hint）；
 *     ② 在文件底部 route('prefix', API_PREFIX, …) 加一行；③ 纯逻辑放独立模块并配 test-*.mjs。
 *
 * dsh-genzai-sim-agi —— 宿主半边（设置窗口 / 侧栏控制台的唯一后端）。
 *
 * 它把 QQ、B站、人格、记忆、语音的能力装进一个进程（桌宠是可选第三方模块，挂在技巧页底部）：
 *   · QQ 侧：读/写 <项目>/config.json、桥接探活/启停/重启、模式与 ownerQQ、
 *            白名单、social/socialV2/chat/slang/webSearch 等全部参数；
 *   · B站侧：读/写数据目录的 bili.config.json、cookie 写入、依赖体检、
 *            待审回复、通知测试、生物钟（scheduler.js）；
 *   · 合体层：人格四层、QQ→B站 脱敏记忆、身份对齐（接口保留）、扩展接口、平台适配器。
 *
 * 安全：
 *   · 所有路由只接受本机回环 + DSH connection.requestRejection；
 *   · 写操作要求 application/json，且 Origin（若有）必须同源；
 *   · 读配置脱敏（********），保存时 ******** 表示保持原值；
 *   · 每次写文件前备份到数据目录的 `backups/`（旧布局回退 `~/.dsh/surfcore/backups/`）。
 *
 * ── 给 AI 的修改指南（先读这段，能省掉通读约 690 行）──────────────────────
 * 结构：一个 apply(ctx) 里装着所有东西。函数顺序 = 「工具函数 → 业务 handler → 路由」。
 * 加接口的标准动作（三步，缺一不可）：
 *   1. 写一个 `async function handleXxx(req, res)`（照抄 handleSecurity 的形状：
 *      GET 直接 json(res,200,...)，POST 先 readBody 再校验，405 兜底，失败带
 *      { ok:false, code, error, hint }）；
 *   2. 在文件底部的 `route('prefix', API_PREFIX, ...)` 里加一行 `if (pathname === ...) ...`；
 *   3. 在 plugins/dsh-genzai-sim-agi/lib/ 里放纯逻辑（不要把所有东西塞回本文件），并配 test-*.mjs。
 * 新接口自查：回环校验有了吗（route() 已统一做）？密钥会不会回显？失败有没有 hint？
 *
 * 主要内部服务（apply 作用域里可见）：bridgeStatus/startBridge/stopBridge、scheduler、
 * platforms、tokenBudget、petService/petChat/petApi、updates、
 * memoryCardTimer、gateEvents、characterTimer、syncTimer。
 *
 * 路由地图（`/dsh-genzai-sim-agi/api` 之后的部分 → handler）：
 *   /overview            → overview()                     开关页聚合
 *   /config              → handleConfig()                 读/写三份配置（带 stamps 防覆盖）
 *   /config/defaults     → readDefaults()                 参数中心的默认值基线
 *   /characters          → handleCharacters()             角色 CRUD/切换/删除/回档
 *   /character-card      → handleCharacterCard()          六维卡/自定义项/隐藏补全/预览/生成
 *   /persona             → handlePersona()                旧人格卡文件读写
 *   /persona/classify    → handlePersonaClassify()        人格文本智能拆分
 *   /memory, /memory-card, /memory-card/full → 记忆同步与记忆卡
 *   /align               → handleAlign()                  身份对齐
 *   /security            → handleSecurity()               安全中心（本版新增）
 *   /diagnostics,/logs,/browse,/gate-events → 诊断类
 *   /bridge,/mode,/group-policy,/limit-mute,/owner-audit,/privacy/explain → 控制类
 *   /voice,/pet（第三方模块）,/bili,/updates,/token-budget,/watch-history,/platforms → 各子系统
 * P76-S8：旧扩展装载器、/extensions 与 /ext/<id>/<path> 路由已退场（能力按 src/capabilities/adapters/ 标准接入）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSessionKey } from '../../../src/qq-key.js';
import { execFile, spawn } from 'node:child_process';
import { portOpen } from './net-probe.js';
import { createRuntimeControl } from './services/runtime-control.js';
import { createSnowLumaService } from './services/snowluma.js';
import { createInstallService } from './services/install.js';
import { createLaunchService } from './services/launch.js';
import { createStartupService } from './services/startup.js';
import { createCharacterRuntime } from './services/character-runtime.js';
import { createBridgeTarget } from './services/bridge-target.js';
import { createBiliRunner } from './services/bili-runner.js';
// P58-R10：角色名册（多角色启用/前台/心跳分账）。
import { createFleetService } from './services/fleet.js';
import { createForegroundSwitch } from './services/foreground-switch.js';
// P60-R8：运行身份的**唯一写入口**（fleet 真源 + current 镜像）与 activate 一次性迁移。
import { createIdentitySwitch } from './services/identity-switch.js';
import { createIdentityMigration } from './services/identity-migrate.js';
// P59-R13：B站 账号归属（角色 profile + 名册启用状态；纯读）。
import { createBiliOwnerService } from './services/bili-owner.js';
import { createRouteRegistrar } from './routes/register.js';
import { registerPresetOverrideRuntime } from './preset-runtime.js';
import { createStatusCache } from './status-cache.js';
import {
  PLUGIN_NAME, VERSION,
  pluginLog, safeBackupName, readTextFile, readTextTail, mtimeIso, fileInfo,
  parseModeState, QQ_STATE_DIR,
} from './plugin-utils.js';
import {
  ALIGN_FILE, BACKUP_DIR, BILI_AI_DIR, BILI_ALIGNMENT_FILE, BILI_CONFIG, BILI_CRED, BILI_DIR, BILI_MJS,
  BILI_TOOLS_DIR, DSH_HOME, MEMORY_DIR, PLUGIN_ROOT, PLUGIN_LOG, QQ_ALIGNMENT_BRIEF,
  QQ_CONFIG, QQBOT_ROOT, DATA_HOME, DATA_HOME_INFO, STATE_DIR, UNIFIED_FILE, ensureDirs, findNodeExe, maskPath,
} from './paths.js';
import { resolvePersonaFile } from './persona.js';
import { discoverSnowLumaConnection } from '../../../src/snowluma-conn.js';
import { unwrapSchemaValue } from '../../../src/schema-values.js';
import { readVoiceCloudPublic, readVoiceCloudSettings, voiceCloudFile } from '../../../src/voice-cloud-config.js';
import { findSnowLumaInstall as findSnowLumaInstallIn, normalizeSnowLumaInstall, snowLumaMissingReport } from './snowluma-install.js';
import { buildInstallChecks, installOk, planDoctorFix } from './doctor.js';
import { VOICE_PORTS, readPackCharacters, validateCharacter } from './voice-health.js';
import {
  autoSnapshot, beforeSwitchSnapshot, characterDetail, characterOverview, createCharacterFromPayload,
  deleteCharacter, deleteSnapshot, manualSnapshot, migrateIfNeeded, renameCharacter, restoreCharacterSnapshot, switchToCharacter,
  updateCharacterFromPayload,
} from './characters.js';
import { activeMemoryPaths, activePersonaLayers, activePlatformStateDir, characterPaths, CURRENT_FILE, listCharacters, readCurrentCharacter, readStoredCurrentCharacter, touchCharacter, writeCurrentMirror } from '../../../src/character-persona.js';
// P74-S6 R18：宿主侧群策略运行时（手机群逐角色策略路由/批处理/主动开话题；与桥接共用 chat-policies.json 真源）。
import { createChatPolicyRuntime } from '../../../src/conversation/chat-policy-runtime.js';
import { localMinuteOfDay, resolveQuietWindows, isQuietMinute } from '../../../src/role-runtime/chat-policy.js';
import { memoryV2Stats, appendShortTerm } from '../../../src/memory-v2.js';
import { automationSnapshot } from './automation.js';
import {
  backupFile, listBackups, pathSummary,
  readAll, readBiliConfig, readDefaults, readJson, readQqConfig, readUnified,
  saveBiliConfig, saveQqConfig, saveUnified, writeJsonAtomic, writeTextAtomic,
} from './store.js';
import {
  PRIVACY_POLICY_VERSION, explainText, scanText,
} from './privacy.js';
import {
  addLink, approveCandidate, exportAlignments, importAlignments, listCandidates,
  listLinks, rejectCandidate, removeLink, stats as alignStats,
  updateLink, writeAlignmentBriefs,
} from './align.js';
import {
  auditTail, biliToQqStatus, memoryStatus, previewQqForBili, rebuildAllPrompts,
  refreshBiliToQq, scanBiliFeedForCandidates, scanQqFeedForCandidates,
  syncQqToBili,
} from './memory.js';
import {
  bridgeLogTail, callBridge, restart as restartBridge, start as startBridge,
  status as bridgeStatus, stop as stopBridge,
  consoleBase, consoleToken } from './bridge.js';
// P60-R3：看护探针（只报告、不自愈）。事件写同一份闸门事件中心（gate:'health'）。
import { createHealthWatch } from './health-watch.js';
import { PlatformRegistry } from './platforms.js';
import { startScheduler } from './scheduler.js';
import { createTokenBudgetService } from './token-budget.js';
import { createTokenKeysService } from './token-keys.js';
import { scanPluginCompatibility } from './compat.js';
import { createGateEventStore } from '../../../src/gate-events.js';
import { normalizeAllowlist } from '../../../src/allowlist.js';
import { createPetRuntime } from './pet-runtime.js';
import { createPetChatService } from './pet-chat.js';
import { createPetApiService } from './pet-api.js';
import { createComputerLeaseService } from './computer-lease.js';
import { createPetDesktopService } from './pet-desktop.js';
import { createPetBrainService } from './pet-brain.js';
import { createPetVisionService } from './pet-vision.js';
import { createLocalTextService } from './local-text-service.js';
import { createGpuLease } from './gpu-lease.js';
import { createLocalTextApiService } from './local-text-api.js';
// P76-S2：能力适配器内核 + 统一入口 home_capability 的宿主回环接口（纯逻辑在 src/capabilities/）。
import { createCapabilityService } from './capabilities/service.js';
import { createCapabilityApiService } from './capabilities/tool-api.js';
import {
  createDshTextSource, createDshTextHooks, validateAssignmentsAgainstCatalog,
  QWEN4_PROVIDER, QWEN4_MODEL, QWEN4_ADAPTER_ID, OLLAMA_ADAPTER_ID, OLLAMA_PROVIDER,
} from './capabilities/text-dsh.js';
import { createQwen4Launcher } from './capabilities/text-launcher.js';
import { createDshTextRunner } from './capabilities/text-runner.js';
import { createTextCenter } from './capabilities/text-center.js';
// P76-S4：本地听音主栈（Fun-ASR-Nano / FireRedVAD / Mel-Band RoFormer / 隔离 venv 侧车）接进统一能力层。
import { createAudioHooks } from './capabilities/audio-hooks.js';
import { createVideoHooks } from './capabilities/video-hooks.js';
import { createAudioCenter } from './capabilities/audio-center.js';
import { createVoiceHooks } from './capabilities/voice-hooks.js';
import { createVoiceCenter } from './capabilities/voice-center.js';
// P80-S4：Mirli 发声（VoxCPM2 默认音色 + CosyVoice3 克隆「她的声音」），本机 127.0.0.1:17494。
import { createMirliHooks } from './capabilities/mirli-hooks.js';
import { createPaintHooks, PAINT_DECLARED_SOURCES } from './capabilities/paint-hooks.js';
import { createPaintCenter } from './capabilities/paint-center.js';
// P80-S3：Tela H3 本地视频引擎（适配器钩子 + 画画 engine 分支共用；直接 spawn tela.exe，不启动常驻服务）。
import { createTelaHooks } from './capabilities/tela-hooks.js';
import { createTelaVideoEngine } from './capabilities/tela-local.js';
import { CLOUD_AUDIO_PROVIDERS, CLOUD_AUDIO_PRICING_VERIFIED } from './capabilities/audio-cloud.js';
// P76-S2 G2：生产来源 = 主循环当次回合的可信标记（<角色>/subsystems/main-turn-origin.json；缺失/过期/损坏→external）。
import { createProductionOriginResolver } from '../../../src/subsystems/main-turn-origin.js';
import { readSelfWorkActive } from '../../../src/subsystems/self-work-active.js';
import { readIntentActive } from '../../../src/subsystems/intent-active.js';
import { isLifeSleeping } from '../../../src/life-gate.js';
// P53-R5：「视频」页宿主服务（状态/测试/边车/设置），只读状态，不做 ASR/音乐编排。
import { createVideoService } from './video-service.js';
// P54-R8：「音乐」页宿主服务（薄封装，复用 video-service 的测试/显存/模型快照）。
import { createMusicService } from './music-service.js';
import { createPaintService } from './paint-service.js';
import { createPaintApiService } from './paint-api.js';
// P80-S6：游戏面主循环工具（home_game）的独立回环接口；与 paint-api 同构，只回环 + x-game-token。
import { createGameApiService } from './game-api.js';
// P54-R14：角色工具 home_music 的独立回环接口（状态/深度听/念笔记/释放 Qwen）。
import { createMusicApiService } from './music-api.js';
import { createUpdatesService, resumePendingApply, isValidComponentId } from './updates.js';
import { createReleaseUpdateService } from './release-engine.js';
import { BILI_WORKSPACE_TITLE, biliWorkspacePath } from './bili-workspace.js';
import {
  adminFromSources, adminSummary, normalizeAdmin, projectAdminSave,
} from '../../../src/admin-identity.js';
import {
  applyMemoryCardAction, compactMemoryCardNow, fullMemoryCardSnapshot, memoryCardIdle, memoryCardSnapshot,
  notifyOwnerIfNeeded, restoreMemoryCardBackup, runMemoryCardMaintenance,
  startMemoryCardTimer,
} from './memory-card.js';
import { readWatchHistory } from '../tools/lib/watch-history.mjs';
import { enrichWatchHistory } from '../tools/lib/watch-actions.mjs';
import { scanPreferences } from '../tools/lib/pref-scan.mjs';
import {
  cancelQrLogin, closeAllQrLogins, pollQrLogin, readFishAccount, readOwnerAccount, startQrLogin, verifyStoredCredentials,
} from './bili-qr-login.mjs';
import { fishGuardStateSummary } from '../tools/lib/fish-guard.mjs';
import { summarizeQqFishGuard } from './qq-fish-guard.js';
import { applySessionPermission } from './scheduler.js';
import { fileStamp, isStale } from '../../../src/config-stamps.js';
import { createContextTelemetry } from '../../../src/context-telemetry.js';
import { createBillingService } from './billing.js';
import { createPersonaClassifier } from './persona-classify.js';
import { createModelComplete } from './model-complete.js';
import { createCharacterCardService } from './character-card.js';
import { createInnerStateService } from './inner-state.js';
import { createConsoleChatService } from './console-chat-service.js';
// P56-R6b：她→手机的独立回环接口（home_mobile_send 用；只回环 + 自己的令牌）。
import { createMobileApiService } from './mobile-api.js';
// P56-R8：手机端（网关/聊天桥/控制面/桌面路由）；默认关闭，装配后仍不监听。
import { createMobileStore } from '../../../src/mobile/store.js';
import { createWorksReader } from '../../../src/mobile/works.js';
import { DEFAULT_PAINT_OUTPUT_DIR } from '../../../src/paint-defaults.js';
import { readMobileConfig, readMobileConfigFromDisk, saveMobileConfig } from './mobile-config.js';
// P65-R15：电脑端「出门连接」只读检测（Tailscale 装没装/登录没；30 秒缓存、3 秒超时）。
import { createTailscaleStatusProbe } from './tailscale-status.js';
import { createMobileGateway } from './mobile-gateway.js';
import { createMobileChatBridge } from './mobile-chat.js';
import { createMobileControl } from './mobile-control.js';
import { appendConsoleRecord } from './console-chat-store.js';
// P59-R15：群聊数据/设置/消息（桌面 API 与手机 group.* 动作共用）。
import { createMobileGroupsService } from './mobile-groups.js';
// P65-R12：作品分组/回收站（只改 data/mobile/works.json；手机动作与桌面接口共用）。
import { createMobileWorksService } from './mobile-works.js';
// P71-S10：手机 ↔ 桌宠互通（pet.* 动作/同一她快照/手机派电脑任务）+ 手机素材包读取器。
import { createMobilePetBridge } from './mobile-pet.js';
import { createMobileMemoryAccess } from './mobile-memory-access.js';
import { createMobileLife } from './mobile-life.js';
import { createMobilePetAssetReader } from './mobile-pet-assets.js';
import { appendConsoleMessage, markConsoleConsumed } from '../../../src/subsystems/console-inbox.js';
// P59-R3：角色「对外资料」+ 头像（桌面 API 与手机 /m/avatar 共用同一个磁盘仓）。
import { createCharacterProfileStore } from './character-profile-store.js';
// P59-R9：多 QQ 通道宿主服务（读角色 profile + SnowLuma onebot_*.json，写运行态快照）。
import { createQqChannelsService } from './services/qq-channels.js';
import { createPlanAlarmService } from './plan-alarms.js';
import { createLifeService } from './role-runtime/life-service.js';
// P74-R11：宿主节律服务（主循环唯一节律调用方；挂在 life-service 的 2 秒 tick 上，不新建定时器）。
import { createRhythmService } from './role-runtime/rhythm-service.js';
import { createSkillsService } from './skills.js';
import { createMemoryV2Service } from './memory-v2.js';
import { createOrchestratorService } from './orchestrator.js';
import { createSubsystemSupervisor } from './subsystems/supervisor.js';
import { registerTurnStopping } from './subsystems/turn-stopping.js';
import { kernelConfig, subsystemsConfig } from '../../../src/subsystems/config.js';
import { planSubsystemApply } from '../../../src/subsystems/apply.js';
import { normalizeKernelState, hasOpenWork } from '../../../src/subsystems/kernel.js';
import { readSubsystemState } from '../../../src/subsystems/state.js';
// P58-R12：画画任务归属按 commandId 反查角色（只读命令表，不写盘）。
import { readCommands } from '../../../src/subsystems/commands.js';
// P60-R8：运行身份解析只剩 `character-persona.readCurrentCharacter()` 一处；这里不再有前台副本。
import { readTelemetryTail, summarizeTelemetry } from './telemetry-report.js';
import { archivePluginLog, hardenSecrets, rebaselineIntegrity, securityReport } from './security.js';
// P15-R3：「我的数据」服务（清单/导出/归档/恢复/日志内容开关）。
import { createPrivacyDataService } from './privacy-data.js';
// P15-R1：安全运行态（外网可达探测缓存、开发者模式、硬闸）。路由只读内存结论。
import * as securityRuntime from './security-runtime.js';
import { personaLayerSnapshot, personaTemplate, savePersonaLayer } from './persona-view.js';

// 版本号只有一个来源：仓库根 package.json（与 plugins/dsh-genzai-sim-agi/package.json 必须一致，
// 由 scripts/version.mjs check 与 test-version.mjs 把关）。
// 这里不做硬编码，避免"改了一处忘了另一处"。
export const name = PLUGIN_NAME;
export const inject = ['webServer', 'connection', 'sessionController'];

export function apply(ctx) {
  ensureDirs();

  // 上次的"退出后应用"可能没跑起来（Electron 宿主没带 ELECTRON_RUN_AS_NODE）：
  // 这里重新排队，用户下次退出 DSH 就会应用（2026-10-28 反馈：点几次都还是旧版本）。
  try { resumePendingApply({ stateDir: STATE_DIR, pluginLog }); } catch (error) { pluginLog('[updates] 启动重试失败：', String(error?.message ?? error)); }

  // 2026-10-22 起：`surface_core` 迁移期的一次性逻辑**已整段删除**。
  // 原因：当年为了把旧工作区改名，留了「有 .legacy-workspace 标记就删/移旧目录」的代码；
  // 这类「启动时按标记动用户目录」的代码风险远大于收益（误删不可逆），迁移也早已完成。
  // 现在的约定：插件**不碰**任何工作区目录；清理旧目录一律由人工或用脚本先备份再动。
  // 相关事故与处置见 docs/PITFALLS.md #1/#3。

  const platforms = new PlatformRegistry();
  platforms.setStatus('qq', () => bridgeStatus());
  platforms.setStatus('bili', () => biliToQqStatus());
  let syncTimer = null;
  let bridgeRepairTimer = null;
  let memoryCardTimer = null;
let legacyMemoryEngine = false;
  let characterTimer = null;
let characterCardTimer = null;

  // ── 每日 token 额度 / 用量采集（2026-10-23 用户要求）────────────────────
  // 插件是唯一能同时看到 QQ、B站、黑话学习会话的地方：用 session/event 实时累计，
  // 设置页展示、B站 调度器拦截、QQ 桥接（读 daily 快照）都共用这一份。
  const tokenBudget = createTokenBudgetService({
    ctx,
    dshHome: DSH_HOME,
    qqStateDir: QQ_STATE_DIR(),
    handoffDir: STATE_DIR,
    getQqConfig: () => readQqConfig().config,
    log: (message) => pluginLog(message),
  });
  // ── 分系统 key（P12-R4）：凭据存/查/测、路由开关、写入 DSH profile 路由 ──
  // 红线：key 只走 DSH 凭据 seam；这里不落明文、不写日志、不进返回体。
  const tokenKeys = createTokenKeysService({
    dshHome: DSH_HOME,
    getCredentials: () => {
      try { return typeof ctx.get === 'function' ? (ctx.get('credentials') ?? null) : (ctx.credentials ?? null); }
      catch { return null; }
    },
    runApplyRoutes: () => new Promise((resolve) => {
      const script = path.join(QQBOT_ROOT, 'scripts', 'setup-dsh-routes.mjs');
      execFile(process.execPath, [script, '--apply', '--json'], {
        cwd: QQBOT_ROOT, timeout: 20000, windowsHide: true, maxBuffer: 1024 * 1024,
      }, (error, stdout, stderr) => {
        const line = String(stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
        try { resolve(JSON.parse(line)); }
        catch {
          resolve({
            ok: false,
            code: 'TOKEN_ROUTES_OUTPUT',
            error: String(error?.message || stderr || '写入脚本没有返回 JSON').slice(0, 200),
          });
        }
      });
    }),
    log: (message) => pluginLog(message),
  });
  // 闸门事件中心：桥接负责写，插件负责展示/确认；同一份文件、同一套分级。
  const gateEvents = createGateEventStore({ dir: STATE_DIR, log: (message) => pluginLog(message) });  // ── 桌宠（P66：本项目自己的 Electron 桌宠；源码在 pet-app/，数据在 data/pet/）────
  // 进程归 pet-runtime 看护；不新增子系统、不开 DSH 会话。旧第三方安装器已退役。
  const petRuntime = createPetRuntime({
    stateDir: STATE_DIR,
    pluginRoot: PLUGIN_ROOT,
    currentDshUrl: () => { try { return bridgeTarget.currentDshUrl(); } catch { return ''; } },
    version: VERSION,
    pluginLog,
  });
  // 桌宠对话：和 QQ / B站 共用当前角色的人格卡、记忆卡；用量记 other，频率有限制。
  // Phase 0A：旁路遥测（只读事件，不改 prompt/工具/会话行为）。
  const contextTelemetry = createContextTelemetry({
    file: path.join(STATE_DIR, 'context-telemetry-plugin.jsonl'),
    source: 'plugin',
    log: (message) => pluginLog(message),
  });
  // A+B 账单：每 10 分钟刷新到数据目录的 billing；只读，不调用模型。
  // P37：本地文字模型 broker 先建，后台轻量任务和角色工具共用。
  // P53-R11：显存租约由画画/本地文字/视频页共用一个实例（进程内 FIFO，跨进程文件锁）。
  const gpuLease = createGpuLease({
    // 注意：STATE_DIR 是数据根别名，不是 data/state；租约/事件必须显式落在数据根下，
    // 否则默认 path.dirname(DATA_HOME)/video/logs 会写进仓库根（2026-12-05 R13 发现）。
    stateDir: path.join(DATA_HOME, 'state'),
    logsDir: path.join(DATA_HOME, 'video', 'logs'),
    getConfig: () => readUnified().config ?? {},
    pluginLog,
  });
  // ══ P76-S3：文字统一到 DSH 真源 ═════════════════════════════════════════════════════════════
  // P76-FIX-S1：DSH ctx.llm/agentDefaultModel 是唯一模型目录/默认；GENZAI 只保存分配。健康探测只读；Qwen4 启动只经项目自己的受控启动器。
  const textSource = createDshTextSource({ ctx, pluginLog });
  // 旧的手动批处理会按镜像名结束其他模型进程并停在 pause：项目不再使用它；启动器直接 spawn 后端脚本（见 text-launcher.js）。
  const textHooks = {
    [QWEN4_ADAPTER_ID]: createDshTextHooks({
      ctx, textSource, provider: QWEN4_PROVIDER, model: QWEN4_MODEL, billable: false,
      hookLog: (message) => pluginLog(`[text-dsh] ${message}`),
    }),
    // P76-FIX-S1：DSH 里配置的 Ollama 小模型恢复为本地免费可分配（适配器级 hooks；具体模型以 DSH 实时目录 + 11434 探测为准）。
    [OLLAMA_ADAPTER_ID]: createDshTextHooks({
      ctx, textSource, provider: OLLAMA_PROVIDER, model: '', billable: false,
      hookLog: (message) => pluginLog(`[text-ollama] ${message}`),
    }),
  };
  // P76-S2 G2：凭据存在性只回布尔（async 真值）；文字/听音状态共用同一个宿主只读实现。
  const credentialGate = {
    credentialPresence: async (ref) => {
      try {
        const creds = ctx.get?.('credentials');
        const v = creds && typeof creds.resolve === 'function' ? await creds.resolve(ref) : null;
        return typeof v === 'string' ? v.trim().length > 0 : Boolean(v);
      } catch { return false; }
    },
  };
  const credentialPresence = credentialGate.credentialPresence;
  // 只有适配器在真正发请求前才经宿主取一次明文引用值；不写日志/任务/账本/公开面。
  const resolveHostSecret = async (ref) => {
    try {
      const creds = ctx.get?.('credentials');
      const v = creds && typeof creds.resolve === 'function' ? await creds.resolve(ref) : null;
      return v || null;
    } catch { return null; }
  };
  // P76-S4：听音适配器的真实宿主钩子（健康只读；execute 走本地 CLI/隔离 venv，免费、不出网）。
  const audioHooks = {
    ...createAudioHooks({
      repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, env: process.env, now: Date.now,
      fetchImpl: typeof fetch === 'function' ? fetch : undefined,
      // P76-FIX：听音页「听写默认语言」= 已保存的 music.language（/api/music settings，真有校验/持久化）。
      // 只在调用方没有显式传 language 时使用；显式参数优先，不支持的语言由 Fun-ASR-Nano 明确报错。
      defaultLanguage: () => { try { return String(readUnified()?.config?.music?.language || 'auto'); } catch { return 'auto'; } },
    }),
    // P76-S4 G4-FIX：本地观影 understand_video 适配器 hooks（与听音 hooks 合并，不改 adapterHooks 合并形态）。
    ...createVideoHooks({ repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, env: process.env, now: Date.now }),
    // P76-S5：发声 hooks（本地 VoxCPM2 说话 + 云端一主一备；付费项默认不会被自动选用）；同样合并进 audioHooks，不改 adapterHooks 形态。
    ...createVoiceHooks({
      repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, env: process.env, now: Date.now,
      fetchImpl: typeof fetch === 'function' ? fetch : undefined, resolveSecret: resolveHostSecret, credentialPresence,
    }),
    // P80-S4：Mirli 发声 hooks。与既有发声同形（health/estimate/execute/poll/cancel/settle），
    // 不新建第 4 个 adapterHooks key；voice="self" 读当前角色的音色档案。
    ...createMirliHooks({
      repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, workspaceRoot: path.dirname(QQBOT_ROOT),
      env: process.env, now: Date.now,
      fetchImpl: typeof fetch === 'function' ? fetch : undefined,
      resolveCharacterId: () => String(readCurrentCharacter()?.id || ''),
      // 说话占一次 voice 租约，避免和画画/Tela 抢 8GB；拿不到就抛，钩子回 CAPABILITY_UNAVAILABLE。
      lease: {
        acquire: async () => {
          const r = await gpuLease.acquire({ kind: 'voice', ttlMs: 5 * 60 * 1000, waitMs: 20000 });
          if (!r || r.ok !== true) {
            throw Object.assign(new Error(String(r?.error || 'GPU_LEASE_BUSY')), { code: String(r?.code || 'GPU_LEASE_BUSY') });
          }
          return r.lease || null;
        },
        release: async (held) => { if (held) { try { await gpuLease.release(held); } catch {} } },
      },
      pluginLog,
    }),
  };
  // P76-S5：发声状态唯一聚合（本地说话 / 唱歌歌曲未配置 / 云端一主一备）；只读、不请求网络、不调用模型。
  // P76-FIX S3：火山备选（cloud.volcengine.tts）的状态直接读正式配置来源——与适配器 hooks、QQ/微信旧发送链路同一份
  // DPAPI 文件 <DATA_HOME>/state/voice-cloud.json（此前这里没注入 readVolcSettings，导致已配置也会显示 unconfigured）。
  const voiceCenter = createVoiceCenter({
    repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, env: process.env, now: Date.now, credentialPresence,
    readVolcSettings: () => readVoiceCloudSettings(voiceCloudFile(path.join(QQ_STATE_DIR))),
    // P80-S5：song 的 ComfyUI/ACE-Step 引擎状态；lazy 读 paintHooks，未接线/未启用时如实 unconfigured。
    // 不在这里写死适配器 id（S5 门禁要求 lib/index.js 不为单个适配器写死分支）。
    comfySongProbe: () => {
      try {
        // 优先 ComfyUI ACE-Step；旧的 local.audiocpp.song 只作兜底，避免把旧的“audio.cpp 崩溃”原因显示成新引擎状态。
        const keys = Object.keys(paintHooks || {});
        const key = keys.find((id) => id.includes('.comfyui.') && id.endsWith('.song'))
          || keys.find((id) => id.endsWith('.song'));
        return key ? (paintHooks[key]?.health?.() ?? null) : null;
      } catch { return null; }
    },
  });
  // P76-S4：听音状态唯一聚合（本地新栈 + 云端未配置/未核价 + 旧栈说明）；页面/home_music 都读它。
  const audioCenter = createAudioCenter({
    repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, env: process.env, credentialPresence,
    fetchImpl: typeof fetch === 'function' ? fetch : undefined, now: Date.now,
  });
  const qwen4Launcher = createQwen4Launcher({
    dataHome: DATA_HOME,
    readConfig: () => capabilityService.readLauncherConfig(),
    probeImpl: () => textSource.probeQwen4(),
    readGpuLease: () => gpuLease.status(),
    pluginLog,
  });
  // 可选「随 DSH 启动常驻」默认关：仅当主人在文字页显式开启后，宿主启动空闲时延后按需尝试一次（不阻塞加载）。
  try { qwen4Launcher.scheduleKeepAlive(); } catch {}
  // P76-S6：画画 hooks（本地 ComfyUI 图片+视频免费适配器 / DSH MiniMax H3 视频按秒付费适配器）。
  // 本地出图/出片经既有 paint 服务（上面声明、下面创建；这里用惰性 getter，不改变单队列/GPU 租约）；
  // DSH 视频只经宿主 ctx.get('tools').execute 调 dsh-video-forge 注册工具，不读 MINIMAX_API_KEY 明文。付费项默认不会被自动选用。
  const paintHooks = createPaintHooks({
    repoRoot: QQBOT_ROOT, dataHome: DATA_HOME, env: process.env, now: Date.now,
    getConfig: () => readQqConfig().config ?? {}, getPaint: () => paint, ctx, credentialPresence,
  });
  // P80-S3：Tela 视频适配器的真实执行钩子（health 读 tela doctor、execute 走自有子进程；免费本地）。
  const telaHooks = createTelaHooks({
    dataHome: DATA_HOME, workspaceRoot: path.resolve(QQBOT_ROOT, '..'),
    env: process.env, now: Date.now,
  });
  const capabilityService = createCapabilityService({
    dataHome: DATA_HOME, repoRoot: QQBOT_ROOT, pluginLog, version: VERSION,
    // P76-S6：视频/画画适配器是长任务（H3 可达数分钟），生产任务超时放宽到 30 分钟；适配器只能用更短的 timeoutMs 收紧。
    defaultTaskTimeoutMs: 30 * 60 * 1000,
    adapterHooks: { ...textHooks, ...audioHooks, ...paintHooks, ...telaHooks },
    // P76-S9：能力卡里“已声明但未注册/未核价”的来源也只来自真实声明（画画 MuzeAI/云备选、云听音骨架），零请求。
    declaredSources: () => ([
      ...PAINT_DECLARED_SOURCES,
      ...CLOUD_AUDIO_PROVIDERS.map((p) => ({
        id: p.id, capability: p.capability, displayName: p.displayName, state: 'unconfigured',
        code: CLOUD_AUDIO_PRICING_VERIFIED[p.role === 'primary' ? 'dashscope' : 'volcengine'] ? 'CLOUD_NOT_ENABLED' : 'PRICE_UNKNOWN',
        billable: true, unit: p.unit, origin: p.origin,
      })),
    ]),
    // P76-S2 G2：绝不默认 owner。只有主循环当次回合可信标记为 owner（主人控制台/手机主人私聊/主人立刻唤醒）才 owner；
    // 自选/意图/节律→spontaneous；外部渠道/他人转交/未知→external；其余内部唤醒→system。标记由宿主/桥接可信 prompt 路径写/清。
    resolveOrigin: createProductionOriginResolver({ readCurrentCharacter }),
    guardContext: (context) => {
      let selfWorkActive = false; let intentActive = false; let lifeSleeping = false;
      try { selfWorkActive = Boolean(readSelfWorkActive()); } catch {}
      try { intentActive = Boolean(readIntentActive()); } catch {}
      try { const dir = String(readCurrentCharacter()?.dir || ''); lifeSleeping = Boolean(dir) && isLifeSleeping(dir); } catch {}
      // 受信任内部文字子任务（起标题/角色卡/桌宠闲聊等）可能发生在自选回合里；它们不是工具调用，不计自选/意图白名单，
      // 但睡眠总闸仍生效；来源仍为 system（付费云一律受 PAID_NOT_ALLOWED / 额度闸约束）。
      if (context?.internalTask === true) { selfWorkActive = false; intentActive = false; }
      return { profile: 'main', selfWorkActive, intentActive, lifeSleeping };
    },
    credentialPresence,
    resolveSecret: resolveHostSecret,
    serviceProbe: (name) => { try { return Boolean(ctx.get?.(name)); } catch { return false; } },
    // 文字分配（主人控制面写入）只能指向 DSH 目录里真实存在的模型，且不能把旧 Ollama 只读路由设成主路径。
    validateTextAssignments: async (assignments) => validateAssignmentsAgainstCatalog(assignments, await textSource.readCatalog({ force: true })),
    // P76-FIX-S1：文字请求/后台任务解析到 Qwen4 且 18200 未就绪时按需自动启动（默认开；并发去重/资源检查/冷却在启动器内）。
    // 健康探测与页面读取永不触发启动；这里只在真正要调用 Qwen4 前 ensureReady。
    beforeRun: async ({ args }) => {
      if (!args || args.capability !== 'text') return null;
      const asksQwen4 = args.adapter === QWEN4_ADAPTER_ID || (!args.adapter && args.model === QWEN4_MODEL);
      if (!asksQwen4) return null;
      let st;
      try { st = qwen4Launcher.status(); } catch { st = null; }
      if (!st || st.valid !== true) return null;
      const pre = await qwen4Launcher.ensureReady({ trigger: 'auto' });
      if (pre && pre.ok === true) {
        try { await capabilityService.refreshHealth({ force: true, adapterId: QWEN4_ADAPTER_ID }); } catch {}
        return null;
      }
      return {
        ok: false, code: 'CAPABILITY_UNAVAILABLE',
        error: String(pre?.error || 'Qwen4 启动器未能就绪').slice(0, 200),
        hint: String(pre?.hint || '请主人到文字页启动 Qwen4，或切回其它可用模型').slice(0, 240),
      };
    },
  });
  const textRunner = createDshTextRunner({ ctx, capabilityService, textSource, pluginLog, tokenBudget });
  // 旧 localText 只是只读兼容壳：home_local_text 的 complete 委托到受控 Qwen4（external 来源，仅本地免费；失败不转付费云）。
  const localText = createLocalTextService({ stateDir: STATE_DIR, readUnified, readQqConfig, pluginLog });
  localText.setDelegate(async ({ source, system, text, maxTokens, temperature }) => {
    const env = await capabilityService.runTextInternal({
      provider: QWEN4_PROVIDER, model: QWEN4_MODEL,
      params: { prompt: String(text ?? ''), system: String(system ?? ''), maxTokens: Number(maxTokens) || 256, temperature: Number(temperature) || 0.2 },
      origin: 'external', session: `legacy-home-local-text:${source || 'unknown'}`, waitMs: 30000,
    });
    if (!env || env.ok !== true) {
      const e = env?.error || {};
      const error = new Error(e.error || '文字模型调用失败'); error.code = e.code || 'LOCAL_TEXT_FAILED'; error.hint = e.hint || '';
      throw error;
    }
    return { text: env.result?.text || '', model: env.model || QWEN4_MODEL, usage: env.result?.usage || null, taskId: env.taskId };
  });
  const textCenter = createTextCenter({
    textSource, capabilityService, launcher: qwen4Launcher, pluginLog,
    readLegacy: () => ({ config: localText.publicConfig(), usage: localText.usage() }),
  });
  // 共用一次性模型调用（角色卡/旧卡提取/记忆标题/人格拆分/R10 听歌理解）统一走 textRunner；不再传旧 localText。
  const modelComplete = createModelComplete({ ctx, log: (message) => pluginLog(message), tokenBudget, label: '角色卡总结', textRunner });
  // 整理层旧调用形状兼容：底层同样走 modelComplete → textRunner（system 来源，不自动转付费云）。
  const textCompletionCompat = {
    complete: async ({ system, text, maxTokens, temperature, task } = {}) => {
      const out = await modelComplete.complete({
        system: String(system || ''), user: String(text || ''),
        maxTokens: Number(maxTokens) || 1024, temperature: Number(temperature) || 0.2,
        task: task || 'memoryConsolidation',
      });
      return { text: String(out || ''), model: modelComplete.resolveModel?.()?.model || '' };
    },
  };
  // P53-R5：「视频」页只读状态聚合（ffmpeg/模型/边车/数据根/显存）+ 测试动作；不迁移数据。
  // P53-R10：把 modelComplete 传进去做“听歌理解”；因此必须先于本服务创建。
  const video = createVideoService({
    stateDir: STATE_DIR,
    QQBOT_ROOT,
    unifiedFile: UNIFIED_FILE,
    readUnified,
    saveUnified,
    fileStamp,
    isStale,
    pluginLog,
    modelComplete,
    gpuLease,
  });
  // P54-R8：音乐页只读状态/设置/测试；复用 video 的 sharedStatus 与 test*，不复制算法。
  const music = createMusicService({
    stateDir: STATE_DIR,
    QQBOT_ROOT,
    unifiedFile: UNIFIED_FILE,
    readUnified,
    saveUnified,
    fileStamp,
    isStale,
    pluginLog,
    video,
    gpuLease,
    audioCenter,
    // 旧 home_music deep 的新栈委托：仅当音乐新栈（HeartTranscriptor）已验活才被 music-service 调用；
    // 来源固定 system（本地免费可走、绝不自动上付费云），失败由 music-service 回退旧深度听懂。
    understandAudioMusic: async ({ path: audioPath, question } = {}) => {
      try {
        return await capabilityService.invoke('run', {
          action: 'run', capability: 'understand_audio', mode: 'music',
          params: { input: { kind: 'path', path: String(audioPath || '') }, ...(question ? { question: String(question).slice(0, 4000) } : {}) },
          waitMs: 30000,
        }, { scope: 'main', __internalTrustedOrigin: true, origin: 'system', internalTask: true, session: 'legacy-home-music' });
      } catch { return null; }
    },
  });
  // P38：画画 broker（单队列/ComfyUI 网关/成片）；配置来自 config.json 的 subsystems.paint。
  // P80-S3：Tela 视频引擎实例交给画画服务（同一个单队列 + 同一把 GPU 租约；不自动启动/杀别的进程）。
  const telaVideo = createTelaVideoEngine({
    dataHome: DATA_HOME, workspaceRoot: path.resolve(QQBOT_ROOT, '..'),
    env: process.env, now: Date.now,
  });
  const paint = createPaintService({
    stateDir: STATE_DIR,
    getConfig: () => readQqConfig().config ?? {},
    currentCharacter: readCurrentCharacter,
    pluginLog,
    gpuLease,
    telaVideo,
  });
  // P76-S6 R20：画画页只读状态（本地/DSH/已声明未注册的云端候选：就绪、模型、价格单位、三档额度与今日用量、统一作品库最近成品）。
  const paintCenter = createPaintCenter({ capabilityService, dataHome: DATA_HOME, now: Date.now });
  // 角色之家 V2：角色卡 / 内心活动 / 技巧 / 四层记忆。模型调用共用 model-complete（失败带 code）。
  const personaClassifier = createPersonaClassifier({
    ctx, log: (message) => pluginLog(message), tokenBudget,
    complete: (args) => modelComplete.complete({ ...args, task: 'personaSplit' }),
    available: () => modelComplete.available(),
  });
const characterCardService = createCharacterCardService();
const innerStateService = createInnerStateService();
let rhythmService = null;
// P74-R7：宿主生命服务（生命状态/闹铃唯一写入口 + 闹铃调度 + 合法唤醒投递）。
const lifeService = createLifeService({
  readCurrentCharacter,
  listCharacters,
  characterPaths,
  readQqConfig,
  wakeMain: (payload) => subsystemSupervisor.wakeMain(payload),
  recoverMain: async () => { try { await subsystemSupervisor.reconcile(); } catch {} },
  // P74-R8：sleep 成功后收束当前主循环回合（同会话保留）；醒来后重放睡眠期耐久唤醒队列。
  onSleep: async ({ characterId } = {}) => { try { await subsystemSupervisor.endMainTurnForSleep(characterId); } catch {} },
  onWake: async ({ characterId } = {}) => { try { await subsystemSupervisor.replayMainWakeQueue(characterId); } catch {} },
  // P74-R11：同一个 2 秒 tick 驱动宿主节律服务（不新建定时器；每角色唯一调用方）。
  onTick: async ({ at } = {}) => {
    if (rhythmService) await rhythmService.tick({ at });
    // P74-S6 R18：手机群策略调度拍复用同一 life tick（不新建定时器）；睡眠由 lifeService 状态在 tick 内逐角色门控。
    try {
      if (mobileGroups && typeof mobileGroups.tickGroupPolicies === 'function') {
        const atNow = at || Date.now();
        let quietNow = false;
        try {
          const mainCfg = readUnified()?.config?.subsystems?.main;
          if (mainCfg) quietNow = isQuietMinute(localMinuteOfDay(atNow, 'Asia/Shanghai'), resolveQuietWindows(mainCfg));
        } catch { quietNow = false; }
        await mobileGroups.tickGroupPolicies({ at: atNow, quiet: quietNow });
      }
    } catch {}
  },
  log: (message) => pluginLog(message),
  intervalMs: 2000,
});
// P74-R11：宿主节律服务。配置读 subsystems.main.rhythm（quietHours 空→沿用主循环 quietStart/quietEnd）；
// 角色 set-rhythm 只改 selfMinutes/activeMinutes 并落主配置（saveQqConfig；enabled 是主人总开关）；
// hasActiveWork 只认 self-work 的 woke 任务 + inner-state 的 doing 计划；额度取 tokenBudget.snapshot 同源。
rhythmService = createRhythmService({
  readCurrentCharacter,
  listCharacters,
  characterPaths,
  readQqConfig,
  readPlans: (characterId) => {
    try {
      const snap = innerStateService.snapshot(characterId);
      if (snap?.ok !== true) return [];
      const out = [];
      for (const layer of ['short', 'medium', 'long']) {
        for (const plan of (snap.state?.plans?.[layer] || [])) out.push({ text: plan.text, status: plan.status, layer });
      }
      return out;
    } catch { return []; }
  },
  saveRhythmConfig: async (cadence) => {
    try {
      // 注意：subsystems.main 的真源是 readQqConfig 读取的配置（与 supervisor config() 同源），必须用 saveQqConfig 落盘。
      const res = saveQqConfig({ subsystems: { main: { rhythm: { selfMinutes: cadence.selfMinutes, activeMinutes: cadence.activeMinutes } } } });
      if (res?.conflict) return { ok: false, code: 'RHYTHM_CONFIG_CONFLICT' };
      return { ok: true };
    } catch (error) {
      pluginLog(`[rhythm] 保存节奏配置失败：${String(error?.message ?? error).slice(0, 120)}`);
      return { ok: false, code: 'RHYTHM_CONFIG_SAVE_FAILED' };
    }
  },
  tokenBudget,
  wakeMain: (payload) => subsystemSupervisor.wakeMain(payload),
  recoverMain: async () => { try { await subsystemSupervisor.reconcile(); } catch {} },
  log: (message) => pluginLog(message),
});
const planAlarms = createPlanAlarmService({
    innerStateService,
    readCurrentCharacter,
    readQqConfig,
    callBridge,
    bridgeStatus,
  // 主循环在跑时优先叫醒主循环；主循环不可用才回落 QQ 私聊。
  wakeMain: (payload) => subsystemSupervisor.wakeMain(payload),
  // P74-R7：生命状态 sleeping 时规划闹钟不触发（不 wakeMain、不回落 QQ 绕过睡眠）。
  isSleeping: (characterId) => lifeService.isSleeping(characterId),
  stateFile: path.join(STATE_DIR, 'plan-alarms.json'),
    log: (message) => pluginLog(message),
  });
  const skillsService = createSkillsService();
  const memoryV2Service = createMemoryV2Service({ complete: modelComplete.complete });
  // 角色之家主编排：总开关状态 + B站内联紧凑块（桌宠仍可内联，但不进平台列表）；QQ 仍走桥接 home_* 工具。
  const orchestrator = createOrchestratorService({ log: (message) => pluginLog(message) });

  // ── 第三十刀：index 收口后的运行时服务 ──────────────────────────────────
  // 顺序有依赖：runtimeControl 先于 launch/startup；snowluma 先于 install/launch/startup。
  // P60-R8：宿主侧“当前角色”也走 `character-persona.readCurrentCharacter()` 的同一解析
  // （fleet.foregroundId 真源 → current.json 镜像回退）。P58-R13 的本地前台叠加副本已删。
  // P59-R13：B站 面按「账号主人」跑。服务在 fleet/资料仓装配后创建；启动前用安全兜底。
  let biliOwnerService = null;
  function resolveBiliRunSafe() {
    if (biliOwnerService) {
      try { return biliOwnerService.resolve(); } catch (error) {
        return { ok: false, code: 'BILI_OWNER', error: `B站 账号归属解析失败：${String(error?.message ?? error).slice(0, 160)}`, hint: '到角色卡重新保存一次 B站 归属' };
      }
    }
    const fallback = (() => { try { return readCurrentCharacter(); } catch { return null; } })();
    return { ok: true, owner: null, character: fallback, source: 'fallback' };
  }
  const runtimeControl = createRuntimeControl({
    ctx, readUnified, readQqConfig, readCurrentCharacter, readForegroundCharacter: readCurrentCharacter,
    resolveBiliRun: () => resolveBiliRunSafe(),
    DSH_HOME, PROJECT_ROOT: QQBOT_ROOT, BILI_CRED, BILI_MJS, BILI_WORKSPACE_TITLE, biliWorkspacePath,
    startScheduler, tokenBudget, orchestrator, pluginLog, fs, path,
    stateDir: STATE_DIR,
  });
  const snowluma = createSnowLumaService({
    readQqConfig, pluginLog, findSnowLumaInstallIn, portOpen, QQBOT_ROOT, fs, path, spawn,
  });
  const bridgeTarget = createBridgeTarget({ ctx, qqbotRoot: QQBOT_ROOT });
  const install = createInstallService({
    readAll, readQqConfig, readUnified, saveQqConfig, saveUnified,
    bridgeStatus, startBridge, currentDshUrl: bridgeTarget.currentDshUrl, diagnoseSnowLuma: snowluma.diagnoseSnowLuma,
    buildInstallChecks, planDoctorFix, discoverSnowLumaConnection,
    normalizeAllowlist, maskPath, pluginLog,
    DSH_HOME, QQBOT_ROOT, UNIFIED_FILE, STATE_DIR, spawn,
  });
  const launch = createLaunchService({
    bridgeStatus, startBridge, stopBridge, restartBridge,
    currentDshUrl: bridgeTarget.currentDshUrl, bridgeStaleReason: bridgeTarget.bridgeStaleReason,
    startSchedulerNow: runtimeControl.startSchedulerNow,
    stopSchedulerNow: runtimeControl.stopSchedulerNow,
    getSchedulerStatus: runtimeControl.getSchedulerStatus,
    callBridge, launchSnowLuma: snowluma.launchSnowLuma, pluginLog,
    readQqConfig, portOpen, QQBOT_ROOT, petService: petRuntime,
  });
  const startup = createStartupService({
    readUnified, bridgeStatus, restartBridge, startBridge,
    currentDshUrl: bridgeTarget.currentDshUrl, bridgeStaleReason: bridgeTarget.bridgeStaleReason,
    platformStartEnabled: runtimeControl.platformStartEnabled,
    platformStartState: runtimeControl.platformStartState,
    anySubsystemOn: runtimeControl.anySubsystemEnabled,
    startComponent: launch.startComponent,
    getSchedulerStatus: runtimeControl.getSchedulerStatus,
    diagnoseSnowLuma: snowluma.diagnoseSnowLuma, pluginLog,
  });
  // P58-R10：角色名册（data/state/fleet.json）。默认最多 3 个、只启用当前角色；
  // 首次安装/升级把默认名册落盘，之后只由 API 显式改。
  const fleetService = createFleetService({
    stateDir: path.join(DATA_HOME, 'state'),
    readCurrentCharacter,
    listCharacters,
    pluginLog,
  });
  try {
    const ensured = fleetService.ensure();
    if (!ensured.ok) pluginLog(`[fleet] 默认名册落盘失败：${ensured.error || ensured.code}`);
  } catch (error) {
    pluginLog(`[fleet] 名册初始化异常：${String(error?.message ?? error).slice(0, 160)}`);
  }
  // P60-R8：运行身份的**唯一写入口**（先写 fleet 真源，再写 current 镜像；失败回滚 fleet）。
  const identitySwitch = createIdentitySwitch({
    fleet: fleetService,
    switchToCharacter,
    pluginLog,
  });
  // P60-R8：activate 时一次性迁移——两指针不一致且前台有效 → 以前台为准写回 current 镜像
  // + `data/backups/current-<ts>.json` + 一条 L1 事件；前台被删/停用 → 不写 current，
  // 只出 L1 事件，并用 fleet 自己的归一化把名册收回 current（不写第二套规则）。
  try {
    const identityMigration = createIdentityMigration({
      fleet: fleetService,
      readStoredCurrent: readStoredCurrentCharacter,
      writeCurrentMirror,
      currentFile: CURRENT_FILE,
      backupDir: BACKUP_DIR,
      gateEvents,
      pluginLog,
    });
    const migrated = identityMigration.runOnce();
    if (migrated?.action === 'migrated') {
      pluginLog(`[identity] 已按运行身份写回 current.json：${migrated.from} → ${migrated.to}（备份 ${maskPath(migrated.backup)}）`);
    } else if (migrated?.action === 'skipped') {
      pluginLog(`[identity] 两指针不一致但前台不可用（${migrated.reason}），未写 current.json；名册已归一到当前角色`);
    }
  } catch (error) {
    pluginLog(`[identity] 一次性迁移失败（继续用旧行为）：${String(error?.message ?? error).slice(0, 160)}`);
  }
  const characterRuntime = createCharacterRuntime({
    readQqConfig, readUnified, readBiliConfig, saveQqConfig,
    adminFromSources, normalizeAdmin, projectAdminSave,
    bridgeStatus, restartBridge, stopBridge, startBridge, callBridge,
    currentDshUrl: bridgeTarget.currentDshUrl,
    runtimeControl,
    readCurrentCharacter, characterDetail, beforeSwitchSnapshot, switchToCharacter,
    identitySwitch,
    migrateIfNeeded, resolvePersonaFile, memoryCardIdle, runMemoryCardMaintenance,
    getLegacyMemoryEngine: () => legacyMemoryEngine,
    maskPath, readJson, writeJsonAtomic,
    QQ_STATE_DIR, MEMORY_DIR, BILI_DIR, BACKUP_DIR, pluginLog, fs, path,
  });
  const biliRunner = createBiliRunner({
    findNodeExe, biliMjs: BILI_MJS, biliToolsDir: BILI_TOOLS_DIR,
  });
  // P59-R3：角色对外资料/头像仓。桌面 API 与手机网关共用这一个实例：
  // 手机 `/m/avatar/<id>` 与桌面 `character-avatar?id=` 读到的是同一份字节与同一个 ETag。
  const characterProfiles = createCharacterProfileStore({
    listCharacters,
    characterPaths,
    readJson,
    log: (message) => pluginLog(message),
  });
  // P59-R13：B站 账号归属服务（profile.bili.accountControl 唯一主人；没勾回退前台角色）。
  try {
    biliOwnerService = createBiliOwnerService({
      charactersRoot: path.join(DATA_HOME, 'characters'),
      listCharacters,
      fleetSnapshot: () => fleetService.snapshot(),
      readCurrentCharacter,
      log: (message) => pluginLog(message),
    });
  } catch (error) {
    pluginLog(`[bili-owner] 服务创建失败（B站 面按当前角色兜底）：${String(error?.message ?? error).slice(0, 160)}`);
  }

  /** P59-R13：开关页「B站 账号归谁」摘要（只读；不含路径/令牌）。 */
  function biliOwnerSummary() {
    try {
      if (!biliOwnerService) return null;
      return biliOwnerService.summary(runtimeControl.getSchedulerStatus());
    } catch (error) {
      return {
        ok: false, source: '', owner: null, character: null, owners: [],
        code: 'BILI_OWNER', error: `B站 账号归属读不出来：${String(error?.message ?? error).slice(0, 120)}`,
        hint: '到角色卡重新保存一次 B站 归属', schedulerRunning: false, schedulerReason: '', schedulerError: '',
      };
    }
  }

  /**
   * P59-R13：accountControl 保存后的 reconcile。
   * 只做「原来在跑才停→按新主人重启」；不新开进程模型。失败只记日志 + 页面可见状态。
   */
  function reconcileBiliOwner() {
    try {
      const run = resolveBiliRunSafe();
      const status = runtimeControl.getSchedulerStatus() || {};
      const running = status.running === true;
      if (run?.ok !== true) {
        if (running) runtimeControl.stopSchedulerNow();
        runtimeControl.setSchedulerStatus({
          running: false, disabled: false, reason: 'bili-owner',
          code: String(run?.code || 'BILI_OWNER'),
          lastError: String(run?.error || 'B站 账号归属不可用'),
          hint: String(run?.hint || ''),
          owner: run?.owner || null,
          startedAt: null, lastTickAt: null, sessionId: null,
        });
        pluginLog(`[bili-owner] B站 已停：${run?.error || run?.code || '归属不可用'}`);
        return { ok: false, code: run?.code || 'BILI_OWNER', error: run?.error || '' };
      }
      if (!running) return { ok: true, running: false, changed: false, source: run.source || '' };
      const desiredId = String(run.character?.id || '');
      const currentId = String(status.characterId || '');
      if (desiredId && currentId === desiredId) return { ok: true, running: true, changed: false, source: run.source || '' };
      runtimeControl.stopSchedulerNow();
      const started = runtimeControl.startSchedulerNow({ manual: true }) || {};
      pluginLog(`[bili-owner] B站 按新主人重启：${currentId || '?'} -> ${desiredId || '?'}（${started.running ? 'ok' : '未起'}）`);
      return { ok: true, running: started.running === true, changed: true, source: run.source || '', characterId: desiredId };
    } catch (error) {
      pluginLog(`[bili-owner] reconcile 失败：${String(error?.message ?? error).slice(0, 160)}`);
      return { ok: false, code: 'BILI_OWNER_RECONCILE', error: String(error?.message ?? error) };
    }
  }
  // P59-R9：多 QQ 通道运行态。只读角色 profile + SnowLuma onebot_*.json；
  // 写 data/state/qq-channels.json（打码 uin/在线/端口/最近错误，不含 token）。
  let qqChannels = null;
  try {
    qqChannels = createQqChannelsService({
      dataHome: DATA_HOME,
      // 插件里的 STATE_DIR 是「数据根」别名；运行态必须落在 <数据根>/state。
      stateDir: path.join(DATA_HOME, 'state'),
      listCharacters,
      characterPaths,
      readCurrentCharacter,
      readConfig: () => readQqConfig().config ?? {},
      pluginLog,
    });
    // 不阻塞插件加载；启动后后台探测一次（失败只写 lastError）。
    void qqChannels.refresh({ force: true, probe: true }).catch((error) => {
      pluginLog(`[qq-channels] 启动刷新失败：${String(error?.message ?? error).slice(0, 160)}`);
    });
  } catch (error) {
    pluginLog(`[qq-channels] 服务创建失败（通道页显示未装配）：${String(error?.message ?? error).slice(0, 160)}`);
  }
  /**
   * P58-R12：按 commandId 找派单角色（画画 job 归属 / 输出命名用）。
   * 命令表本来就按角色目录存；找不到就返回 null（回落当前角色，单角色行为不变）。
   */
  function resolveCommandOwner(commandId) {
    const wanted = String(commandId ?? '').trim();
    if (!wanted) return null;
    const candidates = [];
    const push = (id, name, dir) => {
      const key = String(id ?? '').trim();
      if (!key || candidates.some((item) => item.characterId === key)) return;
      let target = String(dir ?? '').trim();
      if (!target) { try { target = String(characterPaths(key)?.dir ?? ''); } catch { target = ''; } }
      if (target) candidates.push({ characterId: key, characterName: String(name ?? key), dir: target });
    };
    try {
      const cur = readCurrentCharacter();
      if (cur?.id) push(cur.id, cur.name, cur.dir);
    } catch {}
    try {
      for (const item of listCharacters()) push(item?.id, item?.name, item?.dir);
    } catch {}
    for (const candidate of candidates) {
      try {
        if (readCommands(candidate.dir).items.some((item) => String(item?.id ?? '') === wanted)) {
          return { characterId: candidate.characterId, characterName: candidate.characterName, dir: candidate.dir };
        }
      } catch {}
    }
    return null;
  }
  // P58-R13：切前台 = 停 QQ/B站 → 归档会话 → 写 foregroundId → 原来在跑才重启。
  // P60-R8：写指针一步由 identitySwitch 完成（fleet 真源 + current 镜像）。
  const foregroundSwitch = createForegroundSwitch({
    fleet: fleetService,
    // P60-R8：写身份改走唯一入口（fleet 真源 + current 镜像），不再只写 fleet。
    setIdentity: (id) => identitySwitch.apply(id),
    bridgeStatus, stopBridge, startBridge,
    stopAllBridgeSessions: characterRuntime.stopAllBridgeSessions,
    archiveBridgeRuntimeState: characterRuntime.archiveBridgeRuntimeState,
    getSchedulerStatus: runtimeControl.getSchedulerStatus,
    startSchedulerNow: runtimeControl.startSchedulerNow,
    setScheduler: runtimeControl.setScheduler,
    setSchedulerStatus: runtimeControl.setSchedulerStatus,
    currentDshUrl: bridgeTarget.currentDshUrl,
    pluginLog,
  });
  // 四子系统总控：开关来自 QQ config.json 的 subsystems；R2 只接主循环会话，
  // 工作/B站先显示“已开启/待接入”，不假装运行。
  const subsystemSupervisor = createSubsystemSupervisor({
    ctx,
    dshHome: DSH_HOME,
    readQqConfig,
    readCurrentCharacter,
    listCharacters,
    characterPaths,
    pluginLog,
    bridgeStatus,
    startBridge,
    restartBridge,
    bridgeStaleReason: bridgeTarget.bridgeStaleReason,
    callBridge,
    wakeBiliCommand: async (command) => {
      const scheduler = runtimeControl.getScheduler();
      if (!scheduler || typeof scheduler.wakeForCommand !== 'function') {
        return { ok: false, code: 'BILI_COMMAND_CHANNEL', error: 'B站命令通道还没接（R31）' };
      }
      return scheduler.wakeForCommand(command);
    },
    currentDshUrl: bridgeTarget.currentDshUrl,
    getSchedulerStatus: runtimeControl.getSchedulerStatus,
    startBiliScheduler: runtimeControl.startSchedulerNow,
    stopBiliScheduler: runtimeControl.stopSchedulerNow,
    tokenBudget,
    innerStateService,
    stateDir: STATE_DIR,
    // P76-S3：记忆整理旧调用形状由 textCompletionCompat 承接 → modelComplete → textRunner（不再走旧 localText/Ollama）。
    localText: textCompletionCompat,
    fleet: fleetService,
    // P76-S9：主循环提示词的能力卡与 home_capability(list).card 同源（动态由注册表/健康/启用状态生成，不写死）。
    capabilityService,
    // P62-R12：早上汇报的手机出口。只把「她的话」扇给已配对的主人的设备；
    // 手机端关着/设备离线就是没有出口（不重试、不进 QQ 群/外人）。
    notifyPhone: (record) => {
      try { mobileOnRecord?.(record); } catch {}
    },
  });

  // ── P56-R8：手机端装配（默认关闭）──────────────────────────────────────
  // 红线：`mobile.enabled=false` 时**不监听、不写 `<数据根>/mobile`**（R3 的 store 只在
  // enable/startup 时才建目录）。这里先建对象，真正 listen 放到装配完成之后。
  let mobileStore = null;
  let mobileGateway = null;
  let mobileChat = null;
  let mobileControl = null;
  let mobilePetAssets = null;
  let activeWorks = null;
  let mobileOnRecord = null;
  let mobileGroupSink = null;
  let mobileActionHandler = async () => ({
    ok: false, code: 'MOBILE_GATEWAY_OFF', error: '手机端还没接好', hint: '重启 DSH 后再试',
  });
  try {
    // R3 工厂的 root 是「数据根」，mobile/ 由它自己拼（传 DATA_HOME/mobile 会变成 mobile/mobile）。
    mobileStore = createMobileStore({ root: DATA_HOME, mobileRoot: path.join(DATA_HOME, 'mobile') });
  } catch (error) {
    pluginLog('[mobile] 存储初始化失败：', String(error?.message ?? error).slice(0, 160));
  }
  // P71-S10 R41：手机桌宠素材包读取器（只读、懒加载；构造时不建目录/不读盘，网关关着也不碰 data/mobile）。
  try {
    mobilePetAssets = createMobilePetAssetReader({
      root: path.join(DATA_HOME, 'mobile', 'pet-assets'),
      log: (message) => pluginLog(String(message).slice(0, 160)),
    });
  } catch (error) {
    pluginLog('[mobile] 桌宠素材包读取器创建失败：', String(error?.message ?? error).slice(0, 160));
  }

  // P60-R3：看护探针（只报告、不自愈）。事件写同一份闸门事件中心（gate:'health'），
  // 不新建存储；`data/` 只由现有 store 追加 gate-events.jsonl。定时器在 start() 里起，
  // 首跑延迟 15 秒躲开启动自愈时序；装配关闭时 stop() 清掉。
  const healthWatch = createHealthWatch({
    gateEvents,
    log: (message, detail = '') => pluginLog(detail ? `${String(message ?? '')}${String(detail)}` : String(message ?? '')),
    readConfig: () => readQqConfig().config ?? {},
    bridgeStatus,
    mobileService: () => mobileGateway?.service ?? null,
  });

  // P46-R3/R4：控制台对话服务。必须建在总控之后：sendOwner 要读 consoleState()、
  // 调 deliverConsole()；session/event 捕获与下面路由都用同一个实例。
  // P56-R8：onRecord 用可变转接，等手机聊天桥建好后再把 she 的话扇出到手机。
  const consoleChatService = createConsoleChatService({
    readCurrentCharacter, characterPaths, readSubsystemState, readQqConfig, pluginLog,
    innerStateService, appendShortTerm, appendConsoleRecord,
    supervisor: subsystemSupervisor,
    // P59-R16：会话 → 角色（非当前角色回话落自己的目录）；群服务懒取（它在本服务之后建）。
    resolveCharacterBySession: (sid) => subsystemSupervisor.characterOfSession?.(sid),
    mobileGroups: () => mobileGroups,
    onRecord: (record) => { try { mobileOnRecord?.(record); } catch {} },
  });

  // P59-R15：群聊地基（存在即生效；没有群操作时不写 `data/mobile/groups*`）。
  // 构造只算路径，不建目录；第一次 list/send/append 才落盘（见 lib/mobile-groups.js）。
  const hostChatPolicyRuntime = createChatPolicyRuntime({ log: (message) => pluginLog(String(message)) });
  const mobileGroups = createMobileGroupsService({
    dataRoot: DATA_HOME,
    listCharacters,
    characterPaths,
    // P74-S6 R18：注入即启用逐成员/房间策略路由（默认 called；@/引用/称呼暗号即时；online 按批）与主动开话题候选。
    chatPolicyRuntime: hostChatPolicyRuntime,
    isSleeping: (characterId) => { try { return lifeService.isSleeping(characterId) === true; } catch { return false; } },
    fleetSnapshot: () => fleetService.snapshot(),
    profiles: characterProfiles,
    appendShortTerm,
    deliverConsole: (text, opts) => subsystemSupervisor.deliverConsole(text, opts),
    appendConsoleMessage,
    markConsoleConsumed,
    isCharacterOnline: (id) => {
      try { return subsystemSupervisor.consoleState(id)?.running === true; } catch { return false; }
    },
    onGroupRecord: (record, meta) => { try { mobileGroupSink?.(record, meta); } catch {} },
    // P65-R9：群内发图/文件的 opaque id → uploads 里的真实文件（路径不出本服务）。
    resolveUpload: (uploadId) => {
      try { return mobileStore.findImage(uploadId, { scope: 'uploads' }); }
      catch { return { ok: false, code: 'MOBILE_DOWNLOAD_NOT_FOUND' }; }
    },
    pluginLog,
  });

  // P65-R12：作品分组/回收站元数据（只写 data/mobile/works.json；作品字节仍由 works 只读提供）。
  const mobileWorks = createMobileWorksService({
    dataRoot: DATA_HOME,
    listWorks: () => (activeWorks ? activeWorks.list() : null),
    audit: (event) => { try { mobileStore?.audit?.(event); } catch {} },
    pluginLog,
  });

  /** 建一套手机端栈（gateway/chat/control + 组合动作）；缺 store 或创建失败返回 ok:false。 */
  const createMobileStack = (normalizedInput) => {
    if (!mobileStore) return { ok: false, code: 'MOBILE_INTERNAL', error: '手机端存储没接好' };
    let normalized = normalizedInput;
    if (!normalized?.config) {
      try { normalized = readMobileConfigFromDisk(); }
      catch { normalized = { config: readMobileConfig({}).config, warnings: [] }; }
    }
    // P57-R10：作品只读归一。画画成片目录来自配置（默认 <本机路径>），
    // 视频高光与音乐笔记都在数据根；媒体字节只按 opaque id 取，不暴露路径。
    const paintRootsOf = () => {
      const roots = [path.join(DATA_HOME, 'paint'), DEFAULT_PAINT_OUTPUT_DIR];
      try {
        const outputDir = String(readUnified().config?.subsystems?.paint?.outputDir ?? '').trim();
        if (outputDir) roots.push(outputDir);
      } catch {}
      return roots;
    };
    let works;
    try {
      works = createWorksReader({ dataRoot: DATA_HOME, paintRoots: paintRootsOf });
    } catch (error) {
      pluginLog('[mobile] 作品读取器创建失败：', String(error?.message ?? error).slice(0, 160));
      works = null;
    }
    activeWorks = works;
    let gateway;
    try {
      gateway = createMobileGateway({
        config: normalized.config,
        store: mobileStore,
        log: pluginLog,
        onAction: (args) => mobileActionHandler(args),
        ...(works ? { works } : {}),
        // P71-S10 R41：`/m/api/download` 的 `{petAsset:id}` 只按服务端 manifest 取（设备会话/信封/限流不变）。
        ...(mobilePetAssets ? { petAssets: mobilePetAssets } : {}),
        // P59-R3：手机头像 `/m/avatar/<id>`（没有头像就是 404，页面回退首字色块）。
        profiles: characterProfiles,
        // P65-R18-fix7：群头像 `/m/group-avatar/<roomId>`（没有就是 404，页面回退成员叠图）。
        groupAvatars: mobileGroups,
      });
    } catch (error) {
      pluginLog('[mobile] 网关创建失败：', String(error?.message ?? error).slice(0, 160));
      return { ok: false, code: 'MOBILE_INTERNAL', error: '手机网关创建失败' };
    }
    let chat;
    try {
      chat = createMobileChatBridge({
        consoleChat: consoleChatService,
        supervisor: subsystemSupervisor,
        store: mobileStore,
        service: gateway.service,
        readCurrentCharacter,
        characterPaths,
        // P58-R13：手机端列出全部角色；只有名册里 enabled 的能聊。
        listCharacters,
        fleetSnapshot: () => fleetService.snapshot(),
        log: pluginLog,
        // P57-R12/R13：图片上限与回话静默窗都来自 mobile.* 配置（默认 20MB / 3000ms）。
        maxImageBytes: normalized.config.imageMaxBytes,
        replyWindowMs: normalized.config.replyWindowMs,
        // P74-S5 R16 补丁：手机角色回复的在线记录扇出走统一发送节奏（与 QQ/微信同一份 cfg.socialV2.send.pacing）。
        getPacingConfig: () => { try { return readQqConfig().config?.socialV2?.send?.pacing || null; } catch { return null; } },
        // P59-R5：资料摘要 / 最近 3 件作品 / 记忆三个数（与记忆页 inject-view 同源，取不到给 null）。
        profiles: characterProfiles,
        // P59-R11：手机角色行「QQ 在线/离线」小徽标（没有通道不给字段）。
        ...(qqChannels ? { qqChannels } : {}),
        ...(works ? { works } : {}),
        memoryView: (id) => memoryV2Service.injectView(id, { face: 'main', mode: '' }),
        // P65-R13：角色页只读契约（六维/内心/技巧/三类记忆）。服务都已在本宿主里，直接注入即可；
        // 整形与白名单在 src/mobile/character-detail.js，桥接只负责取数。
        characterCard: characterCardService,
        inner: innerStateService,
        skills: skillsService,
        memoryV2: memoryV2Service,
      });
    } catch (error) {
      pluginLog('[mobile] 聊天桥创建失败：', String(error?.message ?? error).slice(0, 160));
      return { ok: false, code: 'MOBILE_INTERNAL', error: '手机聊天桥创建失败' };
    }
    let control;
    try {
      control = createMobileControl({
        readQqConfig, saveQqConfig, subsystemsConfig, planSubsystemApply,
        supervisor: subsystemSupervisor,
        bridge: {
          status: bridgeStatus,
          start: () => startBridge({ dshWebUrl: bridgeTarget.currentDshUrl() }),
          stop: stopBridge,
          restart: () => restartBridge({ dshWebUrl: bridgeTarget.currentDshUrl() }),
        },
        getSchedulerStatus: runtimeControl.getSchedulerStatus,
        audit: mobileStore.audit,
        log: pluginLog,
      });
    } catch (error) {
      pluginLog('[mobile] 控制面创建失败：', String(error?.message ?? error).slice(0, 160));
      return { ok: false, code: 'MOBILE_INTERNAL', error: '手机控制面创建失败' };
    }
    // P71-S10：手机 ↔ 桌宠动作桥。petBrain/petApi/petComputer 在手机栈之后才建（见下方 lazy getter），
    // 这里只传取值函数，不立即调用；网关真正收到 pet.* 请求时它们已初始化。
    let mobilePet = null;
    try {
      mobilePet = createMobilePetBridge({
        getBrain: () => petBrain,
        getPetApi: () => petApi,
        getComputer: () => petComputer,
        getRuntime: () => petRuntime,
        getCurrentCharacter: () => { try { return readCurrentCharacter(); } catch { return null; } },
        assets: mobilePetAssets,
        audit: (event) => { try { mobileStore?.audit?.(event); } catch {} },
        log: pluginLog,
      });
    } catch (error) {
      pluginLog('[mobile] 桌宠动作桥创建失败：', String(error?.message ?? error).slice(0, 160));
    }
    // P74-R4：手机端跨会话记忆申请审批（仅已配对主人设备经加密信封到达；列表/响应不含授权正文）。
    const mobileMemoryAccess = createMobileMemoryAccess({
      currentCharacterDir: () => {
        try {
          const ch = readCurrentCharacter();
          if (!ch) return '';
          return String(ch.dir || (ch.id ? characterPaths(ch.id).dir : '') || '');
        } catch { return ''; }
      },
      audit: (event) => { try { mobileStore?.audit?.(event); } catch {} },
    });
// P74-R8：手机主人生命控制（life.status/wakeNow/alarmAdd/Update/Cancel/List）——只回元数据/闹铃，走 owner 受权方法。
const mobileLife = createMobileLife({
  lifeService,
  audit: (event) => { try { mobileStore?.audit?.(event); } catch {} },
});
// 先聊天（send/sync/status/ack），作品只有一条只读动作，群动作走同一台服务，不认识再交给控制面。
const actionHandler = async (args = {}) => {
  // P74-R8：手机主人生命控制（仅已配对主人设备经加密信封到达；只回元数据/闹铃）。
  if (String(args.action ?? '').startsWith('life.')) {
    if (!mobileLife) return { ok: false, code: 'LIFE_NOT_READY', error: '生命服务未就绪', hint: '重启 DSH 后再试' };
    return mobileLife.onAction(args);
  }
  if (String(args.action ?? '').startsWith('memoryAccess.')) return mobileMemoryAccess.onAction(args);
      // P71-S10：手机 ↔ 桌宠（pet.status / pet.assets / pet.action / pet.expression / pet.task）。
      // 旧宿主没有这个桥 → 回 PET_NOT_READY（旧客户端根本不会发这些动作，忽略即可）。
      if (String(args.action ?? '').startsWith('pet.')) {
        if (!mobilePet) return { ok: false, code: 'PET_NOT_READY', error: '桌宠动作桥没接好', hint: '重启 DSH 后再试' };
        return mobilePet.onAction(args);
      }
      if (String(args.action ?? '') === 'works.list') {
        if (!works) return { ok: true, payload: { action: 'works', items: [], counts: { image: 0, video: 0, music: 0, total: 0 }, groups: [] } };
        // P65-R12：合并 groups/hidden；主列表排除隐藏（回收站只改 works.json，不动文件）。
        return { ok: true, payload: { action: 'works', ...mobileWorks.decorate(works.list()) } };
      }
      // P65-R12：分组/分配/收起/还原/回收站（手机加密信封；桌面接口共用同一服务）。
      if (String(args.action ?? '').startsWith('works.')) return mobileWorks.mobileAction(args);
      // P59-R15：群聊接口先给动作（手机 UI 在阶段八接；这里只保证信封/白名单稳定）。
      if (String(args.action ?? '').startsWith('group.')) return mobileGroups.mobileAction(args);
      const chatResult = await chat.onAction(args);
      if (chatResult && chatResult.ok === false && chatResult.code === 'MOBILE_ACTION_UNKNOWN') {
        return control.onAction(args);
      }
      return chatResult;
    };
    return {
      ok: true, gateway, chat, control, works, pet: mobilePet, normalized, actionHandler,
      // P59-R16：群记录 → 手机/电脑广播（阶段八的界面消费；老客户端会忽略未知 action）。
      groupSink: (record, meta) => { try { void chat.onGroupRecord?.(record, meta); } catch {} },
    };
  };

  /** 保存配置后重建手机端：先停旧网关，再按新配置新建；enabled 才 start（失败返回 ok:false）。 */
  async function rebuildMobile(nextConfig) {
    const previous = mobileGateway;
    // P57-R13：重建/关网关前先 flush 节奏缓冲，别把「她还在听」的几条静默丢掉。
    try { await mobileChat?.dispose?.(); } catch {}
    if (previous) { try { await previous.stop(); } catch {} }
    mobileGateway = null;
    mobileChat = null;
    mobileControl = null;
    mobileOnRecord = null;
    mobileGroupSink = null;
    mobileActionHandler = async () => ({
      ok: false, code: 'MOBILE_GATEWAY_OFF', error: '手机端正在重启', hint: '稍后再试',
    });
    let normalized;
    try {
      normalized = nextConfig?.config ? nextConfig : readMobileConfigFromDisk();
    } catch {
      normalized = { config: readMobileConfig({}).config, warnings: [] };
    }
    const stack = createMobileStack(normalized);
    if (!stack.ok) return stack;
    mobileGateway = stack.gateway;
    mobileChat = stack.chat;
    mobileControl = stack.control;
    mobileActionHandler = stack.actionHandler;
    mobileOnRecord = (record) => { try { stack.chat.onRecord(record); } catch {} };
    mobileGroupSink = stack.groupSink;
    let started = null;
    if (normalized.config.enabled === true) {
      // 明确打开时才初始化目录/清 tmp（关闭状态不碰 data/mobile）。
      try { mobileStore.startup(); } catch {}
      try { started = await mobileGateway.start(); }
      catch (error) {
        pluginLog('[mobile] 网关启动异常：', String(error?.message ?? error).slice(0, 160));
        started = { ok: false, code: 'MOBILE_INTERNAL' };
      }
      if (started?.ok !== true) {
        pluginLog('[mobile] 网关启动失败：', String(started?.code ?? ''), String(started?.error ?? '').slice(0, 120));
        try { await mobileGateway.stop(); } catch {}
        return { ok: false, code: started?.code || 'MOBILE_INTERNAL', config: normalized.config, warnings: normalized.warnings };
      }
    }
    return { ok: true, started, config: normalized.config, warnings: normalized.warnings };
  }

  // 首次装配只建对象，不 listen；enabled=true 的启动放在插件装配完成之后（见文件末尾）。
  let mobileInitial = null;
  if (mobileStore) {
    try {
      const stack = createMobileStack();
      if (stack.ok) {
        mobileGateway = stack.gateway;
        mobileChat = stack.chat;
        mobileControl = stack.control;
        mobileActionHandler = stack.actionHandler;
        mobileOnRecord = (record) => { try { stack.chat.onRecord(record); } catch {} };
        mobileGroupSink = stack.groupSink;
        mobileInitial = stack.normalized;
      } else {
        pluginLog('[mobile] 装配跳过：', String(stack.error ?? stack.code ?? ''));
      }
    } catch (error) {
      pluginLog('[mobile] 装配失败：', String(error?.message ?? error).slice(0, 160));
    }
  }

  /**
   * P56-R6b：把一件命令产物（图片）发到主人的手机。
   * 由 mobile-api 的 `send` 注入调用（模型只给清单编号，这里拿真实文件）：
   * 复制进 `<数据根>/mobile/outbox` → 写一条 assistant 记录（console-log 只有图片元数据）→
   * 复用手机聊天扇出给在线设备（离线设备下次 sync 补）。网关关着直接回 MOBILE_GATEWAY_OFF。
   */
  async function deliverToMobile({ file, mime, bytes, caption = '', itemId = '' } = {}) {
    if (!mobileGateway || mobileGateway.running !== true) {
      return {
        ok: false, code: 'MOBILE_GATEWAY_OFF', error: '手机网关没开',
        hint: '到电脑端「系统 → 手机端」打开网关，再试一次',
      };
    }
    const current = (() => { try { return readCurrentCharacter(); } catch { return null; } })();
    if (!current?.id) {
      return { ok: false, code: 'MOBILE_NO_CHARACTER', error: '还没有当前角色', hint: '先在电脑端选一个角色' };
    }
    let chDir = String(current.dir ?? '').trim();
    if (!chDir) { try { chDir = String(characterPaths(current.id)?.dir ?? '').trim(); } catch { chDir = ''; } }
    if (!chDir) {
      return { ok: false, code: 'MOBILE_NO_CHARACTER', error: '角色目录不可用', hint: '到「角色卡」页重新选一个角色' };
    }
    const sent = mobileGateway.service.sendImageToDevices({ file, mime, bytes, caption, itemId });
    if (!sent?.ok) {
      return {
        ok: false, code: sent?.code || 'MOBILE_INTERNAL',
        error: sent?.error || '图片没存下来', hint: sent?.hint || '稍后重试',
      };
    }
    const text = Array.from(String(caption ?? '').trim()).slice(0, 200).join('') || '【图片】';
    let ownerQQ = '';
    try { ownerQQ = String(readQqConfig()?.config?.ownerQQ ?? '').trim(); } catch { ownerQQ = ''; }
    const written = appendConsoleRecord(chDir, {
      role: 'assistant',
      text,
      at: new Date().toISOString(),
      // 只写元数据（console-log 里没有路径/base64）。
      image: sent.image,
    }, { ownerQQ });
    if (!written || written.ok === false) {
      return {
        ok: false,
        code: String(written?.code || 'CONSOLE_WRITE'),
        error: String(written?.error || '聊天记录写入失败'),
        hint: String(written?.hint || '检查角色目录是否可写、磁盘空间是否足够'),
      };
    }
    let delivered = 0;
    if (written.duplicate !== true) {
      // 复用手机聊天桥的扇出（与 console-chat 的 onRecord 同一条路径）；失败不影响回执。
      try {
        const result = await mobileChat?.onRecord?.(written.record);
        delivered = Math.max(0, Number(result?.delivered?.length) || 0);
      } catch {}
    }
    return {
      ok: true,
      image: sent.image,
      record: { id: written.record.id, at: written.record.at },
      delivered,
    };
  }

  // P45-R2：turn-stopping 钩子只在 kernel.turnStopping=true 时注册；flag 关完全不动。
  // DSH 事件：agent/created -> agent.ctx.on('agent/turn-stopping')；钩子里用 sessionController
  // 的 mode:'steer' 投递（不直接构造 DSH user message，避免 id/source 形状出错）。
  try {
    const kernelNow = () => kernelConfig(readQqConfig().config ?? {});
    const mainSessionId = () => {
      try {
        const ch = readCurrentCharacter();
        if (!ch?.dir || !ch?.id) return '';
        return String(readSubsystemState(ch.dir, ch.id).sessions?.main || '');
      } catch { return ''; }
    };
    const qqPrivateSessionIds = () => {
      try {
        const doc = readJson(path.join(STATE_DIR, 'sessions.json'), {}) ?? {};
        return new Set(Object.entries(doc.sessions || {})
          .filter(([key]) => parseSessionKey(key)?.kind === 'private')
          .map(([, value]) => String(value || ''))
          .filter(Boolean));
      } catch { return new Set(); }
    };
    const characterKernel = (agent) => {
      try {
        const ch = readCurrentCharacter();
        if (!ch?.dir || !ch?.id) return normalizeKernelState();
        return normalizeKernelState(readSubsystemState(ch.dir, ch.id).kernel);
      } catch { return normalizeKernelState(); }
    };
    const steerViaController = async (agent, text) => {
      const controller = (() => { try { return ctx.get?.('sessionController') ?? ctx.sessionController; } catch { return null; } })();
      if (!controller?.prompt) return { ok: false, code: 'SESSION_SERVICE' };
      return controller.prompt({
        requestId: `genzai-kernel-${agent.id}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        sessionId: agent.id,
        mode: 'steer',
        content: [{ type: 'text', text: String(text ?? '') }],
      }, new AbortController().signal);
    };
    registerTurnStopping({
      ctx,
      getKernel: kernelNow,
      getState: characterKernel,
      hasWork: (agent) => hasOpenWork(characterKernel(agent).tasks),
      steer: steerViaController,
      isTarget: (agent) => {
        const id = String(agent?.id || '');
        if (!id) return false;
        if (id === mainSessionId()) return true;
        if (!kernelNow().steerQq) return false;
        return qqPrivateSessionIds().has(id);
      },
      log: (message) => pluginLog(message),
      maxSteers: kernelNow().turnStoppingMaxSteers,
    });
  } catch (error) {
    pluginLog('内核 turn-stopping 注册失败：', String(error?.message ?? error).slice(0, 200));
  }

  const billing = createBillingService({
    stateDir: STATE_DIR,
    qqRoot: QQBOT_ROOT,
    readCurrentCharacter,
    log: (message) => pluginLog(message),
  });
  billing.start();

  const petChat = createPetChatService({ ctx, stateDir: STATE_DIR, pluginLog, tokenBudget, orchestrator, petRuntime, textRunner });
  // P66-S4：眼睛。宿主只保存内存摘要 + 打码图；审计只有事件字段（无标题/OCR）。
  const petDesktop = createPetDesktopService({
    stateDir: STATE_DIR,
    petRuntime,
    getFocus: () => {
      try { return petChat.status()?.focus?.enabled === true; } catch { return false; }
    },
    pluginLog,
  });
  const petVision = createPetVisionService({
    ctx,
    petDesktop,
    tokenBudget,
    textRunner,
    characterName: () => {
      try { return String(petChat.status()?.role?.name || petChat.status()?.role?.id || ''); } catch { return ''; }
    },
    pluginLog,
  });
  // P71-S8：电脑权限租约服务（DSH 自带 CUA 的桌宠侧授权层）。先建服务再建 pet-api，两者共用同一份文件租约。
  const petComputer = createComputerLeaseService({
    stateDir: STATE_DIR,
    ctx,
    pluginLog,
    getSettings: () => (petRuntime?.settings ? petRuntime.settings() : {}),
    getCharacterId: () => {
      try { return String(petChat.status()?.role?.id || readCurrentCharacter()?.id || ''); } catch { return ''; }
    },
  });
  const petApi = createPetApiService({
    chat: petChat,
    petRuntime,
    stateDir: STATE_DIR,
    currentDshUrl: bridgeTarget.currentDshUrl,
    pluginLog,
    version: VERSION,
    desktop: petDesktop,
    vision: petVision,
    brain: null,
    computer: petComputer,
  });
  // P66-S6：桌宠大脑（状态聚合/台词/home_pet 限额/主动与安静/新文件观察）。
  // 放在 pet-api 之后创建，用 lazy getter 回填，避免 pet-api ↔ brain 循环装配。
  const petBrain = createPetBrainService({
    stateDir: STATE_DIR,
    petRuntime,
    petChat,
    petDesktop,
    gateEvents,
    getSupervisor: () => subsystemSupervisor,
    getPetApi: () => petApi,
    // P71-S6/R23：只读当前运行身份（fleet.foregroundId 真源 → readCurrentCharacter）的 inner-state 快照；
    // 失败/无数据由 pet-brain 回落平静，不报错风暴；桌宠/宿主绝不写回数值。
    getInnerSnapshot: () => {
      try {
        const current = readCurrentCharacter();
        if (!current?.id) return null;
        return innerStateService.snapshot(current.id);
      } catch (error) {
        return { ok: false, code: 'PET_INNER_READ' };
      }
    },
    pluginLog,
  });
  petApi.setBrain(petBrain);
  // P71-S9：主人点「继续」→ 电脑服务经 pet-brain 用现有收件箱通道提醒主循环接着做（同一任务，不新派任务）。
  try { petComputer.setTaskResumeNotifier?.((task) => petBrain.noteTaskResumed?.(task)); } catch {}
  // 启动租约服务：清掉旧授权（重启=旧授权作废）、写宿主启动号、订阅 CUA 事件、1s tick 自动收回。
  try { petComputer.start(); } catch (error) { pluginLog('[computer-lease] 启动失败：', String(error?.message ?? error).slice(0, 160)); }
  petBrain.start();
  // P37：角色工具用的独立回环接口（broker 已在上面创建）。
  const localTextApi = createLocalTextApiService({
    service: localText,
    stateDir: STATE_DIR,
    currentDshUrl: bridgeTarget.currentDshUrl,
    pluginLog,
    version: VERSION,
  });
  // P76-S3：capabilityService 已在上方与 DSH 文字真源一起装配（textHooks/beforeRun/文字分配校验）。
  // P76-S2：统一入口的回环接口（x-capability-token + 回环 + 同源；host.json 只由宿主运行时写 <DATA_HOME>/capabilities/）。
  let capabilityApi = null;
  try {
    capabilityApi = createCapabilityApiService({
      service: capabilityService, dataHome: DATA_HOME, currentDshUrl: bridgeTarget.currentDshUrl, pluginLog, version: VERSION,
    });
  } catch (error) {
    pluginLog('[capability-api] 初始化失败：', String(error?.code || 'CAPABILITY_INTERNAL'));
  }
  // P38：画画工具的独立回环接口（MCP 子进程没有 DSH Cookie）。
  const paintApi = createPaintApiService({
    service: paint,
    stateDir: STATE_DIR,
    currentDshUrl: bridgeTarget.currentDshUrl,
    pluginLog,
    version: VERSION,
    // P58-R12：任务归属由宿主按 commandId 反查，不信 MCP 请求体。
    resolveCommandOwner,
    // P59-R14：paint_status 只回当前画画会话（调用者角色）自己的队列。
    resolveStatusOwner: () => {
      try { return subsystemSupervisor?.paintOwner?.()?.characterId || ''; } catch { return ''; }
    },
  });
  // P80-S6：游戏面 home_game 的回环接口（host.json 写在 <DATA_HOME>/game/host.json）。
  const gameApi = createGameApiService({
    dataHome: DATA_HOME,
    currentDshUrl: bridgeTarget.currentDshUrl,
    supervisor: subsystemSupervisor,
    readQqConfig,
    saveQqConfig,
    pluginLog,
    version: VERSION,
  });
  // P54-R14：音乐工具（home_music）的独立回环接口。
  const musicApi = createMusicApiService({
    service: music,
    stateDir: STATE_DIR,
    currentDshUrl: bridgeTarget.currentDshUrl,
    pluginLog,
    version: VERSION,
  });
  // P56-R6b：她→手机（home_mobile_send）的独立回环接口。只回环 + x-mobile-token；
  // send 走 inject 的 deliverToMobile（复制进 outbox + 写记录 + 扇出），不接受路径参数。
  const mobileApi = createMobileApiService({
    deliver: deliverToMobile,
    stateDir: STATE_DIR,
    currentDshUrl: bridgeTarget.currentDshUrl,
    readCurrentCharacter,
    characterPaths,
    readQqConfig,
    gatewayStatus: () => ({
      enabled: mobileGateway?.config?.enabled === true,
      running: mobileGateway?.running === true,
    }),
    workspaceRoot: QQBOT_ROOT,
    pluginLog,
    version: VERSION,
    // P57-R12：她→手机同样按 mobile.imageMaxBytes（默认 20MB，硬顶 24MB）。
    mobileImageMaxBytes: () => {
      try { return readMobileConfigFromDisk().config.imageMaxBytes; } catch { return 20 * 1024 * 1024; }
    },
  });

  // ── 组件更新（2026-10-26 用户要求）──────────────────────────────────────
  // 检查 GENZAI 本体 + 未来登记的扩展：只读 git fetch，更新只允许 --ff-only；桌宠是第三方模块，不在更新列表。
  // 组件清单每次动态解析：换路径 / 新装包 / 新扩展都不用重启插件。
  // 非法 id 每个插件生命周期只解释一次（清单每次调用都会重建，不能每次都刷日志）。
  const warnedInvalidComponentIds = new Set();
  const updates = createUpdatesService({
    stateDir: STATE_DIR,
    pluginLog,
    // P15-R4：手动 zip 安装的落点就是插件本体目录；不再把本体当成旧版 git 仓库。
    installTarget: QQBOT_ROOT,
    githubToken: () => String(readUnified().config?.updates?.githubToken ?? ''),
    // 更新通道：stable（默认，只走正式 Release）/ dev（只走 Pre-release 的 -dev.N）
    channel: () => String(readUnified().config?.updates?.channel ?? 'stable'),
    blockedReason: () => '',
    components: () => {
      const list = [];
      const updCfg = readUnified().config?.updates ?? {};
      // P15-R4：插件本体不再登记成 `Mieksido/surfcore` 的 git 组件（那是历史仓库，
      // 对本项目是错的目标）。本体升级走「手动 zip」（updates-inbox）或自定义组件。
      // 2) 语音包**不进入自动更新列表**：它是离线运行时/模型/vendor 包，
      //    不是 GENZAI 那种代码 zip；统一 updateFromZip 会按 surfcore-* + package.json
      //    解析而必然失败（2026-10-30 用户反馈）。需要新包时在「语音」页重新导入离线包，
      //    由 voice-pack-import 保留 config.toml / .venv / models / vendor。
      //    语音包自己的 version.json / models.json 仍由语音页/包管理读取。
      // 3) 桌宠是第三方模块：不进更新列表；重装走「技巧库 → 第三方模块 · 桌宠」，保留数据。
      // 4) 用户/未来扩展登记的组件：unified config 的 updates.components[]
      try {
        const custom = updCfg.components;
        if (Array.isArray(custom)) {
          for (const item of custom) {
            if (!item || typeof item !== 'object' || !item.dir) continue;
            // id 会拼进 staging/下载/备份目录名 → 字符集白名单（H-4）；非法项直接忽略。
            const id = String(item.id ?? '').trim();
            if (!isValidComponentId(id)) {
              if (!warnedInvalidComponentIds.has(id)) {
                warnedInvalidComponentIds.add(id);
                pluginLog(`[updates] 忽略非法组件 id（只允许 A-Za-z0-9._-，1~60 个字符）：${id.slice(0, 60)}`);
              }
              continue;
            }
            list.push({
              id,
              name: String(item.name ?? id).slice(0, 80),
              dir: String(item.dir),
              kind: ['git', 'release', 'auto'].includes(item.kind) ? item.kind : 'auto',
              branch: item.branch ? String(item.branch).slice(0, 60) : undefined,
              versionUrl: item.versionUrl ? String(item.versionUrl) : '',
            });
          }
        }
      } catch {}
      // 去重（同 id 只留第一个）
      const seen = new Set();
      return list.filter((item) => (seen.has(item.id) ? false : (seen.add(item.id), true)));
    },
  });
  // P77-S2：发行版自更新（独立接口 /api/release-update）。旧组件更新服务/界面保持兼容，
  // 开发工作区（.git）永远优先拒绝；无官方发布源时状态诚实为 unconfigured。
  const releaseUpdates = createReleaseUpdateService({
    targetDir: QQBOT_ROOT,
    stateDir: path.join(STATE_DIR, 'release-update'),
    source: () => readUnified()?.config?.updates?.releaseSource ?? '',
    githubToken: () => String(readUnified()?.config?.updates?.githubToken ?? ''),
    log: pluginLog,
  });
  try { releaseUpdates.recoverOnStartup(); }
  catch (error) { pluginLog('[release-update] 启动恢复失败（已脱敏）：', String(error?.code || 'UPDATE_RECOVERY_FAILED')); }

  let sessionEventOff = null;
  try {
    if (typeof ctx.on === 'function') {
      sessionEventOff = ctx.on('session/event', (session, event) => {
        try { tokenBudget.ingestEvent(session, event); }
        catch (error) { pluginLog('token 用量采集失败：', String(error?.message ?? error).slice(0, 160)); }
        try {
          if (tokenBudget.isTrackedSession(session)) contextTelemetry.ingestEvent(session, event);
        } catch (error) { pluginLog('上下文遥测失败：', String(error?.message ?? error).slice(0, 160)); }
        // P14：主循环的回合/上下文只做观察，用来决定“能不能再投 prompt / 该不该收尾”。
        try {
          if (typeof subsystemSupervisor?.observeSessionEvent === 'function') {
            subsystemSupervisor.observeSessionEvent(session, event);
          }
        } catch (error) { pluginLog('主循环回合观察失败：', String(error?.message ?? error).slice(0, 160)); }
        // P46-R3：控制台发言只认当前角色主会话；工具成功的结果才写记录。
        try { consoleChatService.observeSessionEvent(session, event); }
        catch (error) { pluginLog('控制台发言观察失败：', String(error?.message ?? error).slice(0, 160)); }
      });
    }
  } catch (error) {
    pluginLog('token 用量采集监听注册失败：', String(error?.message ?? error));
  }

  // 启动时先重建身份对齐提示块（bridge 与 B站调度器都读它）。
  try { writeAlignmentBriefs(); } catch (error) { pluginLog('启动时写对齐简报失败：', error?.message ?? error); }

  // ── 自动启动开关（2026-11-07 改语义：只控制插件加载时是否自动拉起）──
  // 唯一真相在合体层 config.json 的 platforms.start.{qq,bili,voice,voicePack}（桌宠已撤出）；
  // 旧 bridge.autoStart 只在 readUnified() 里迁移到 qq。关掉只影响下次插件加载，
  // 不影响手动启停；保存配置时也不再停掉正在跑的平台。
  runtimeControl.startSchedulerNow();

  // 管理员称呼的存量修复：v0.7.2 及以前只把 ownerQQ 投影到 QQ config.json，
  // displayName/biliName/gentle 留在 unified，桥接独立进程读不到 → 叫“管理员”。
  // 启动时补一次投影（有变化才写），桥接在跑就重启让它重新读配置。
  characterRuntime.ensureAdminProjection();
  const characterMigration = characterRuntime.ensureCharacterSystem();
  // 迁移发生在 scheduler 启动之后：用新角色重启一次，换掉旧会话 id 与旧状态路径。
  if (characterMigration?.migrated) {
    try { runtimeControl.getScheduler()?.stop?.(); } catch {}
    runtimeControl.setScheduler(null);
    runtimeControl.setSchedulerStatus({ running: false, startedAt: null, lastError: null, lastTickAt: null });
    runtimeControl.startSchedulerNow();
  }


  // 记忆卡：插件宿主是唯一维护者。启动 8 秒后整理一次（摄取桥接 inbox + B站记忆），
  // 之后每 10 分钟一次；每日衰减由 memory-card 自己按 dailyHour 判断。
  // 旧衰减记忆卡只作归档：V2 四层记忆启用时不再启动旧维护器，避免重新生成 memory/ 文件。
  legacyMemoryEngine = (() => {
    try {
      const ch = readQqConfig().config?.characterHome ?? {};
      return ch.legacyMemoryCard === true || ch.memoryEnabled === false;
    } catch { return false; }
  })();
  memoryCardTimer = legacyMemoryEngine ? startMemoryCardTimer({ log: pluginLog, callBridge }) : null;

  // 角色自动存档：启动 10 秒后跑一次，之后每 6 小时检查（每天最多一份 + 11 个年龄档轮换）。
  const runCharacterAutoSave = () => {
    const cur = readCurrentCharacter();
    if (!cur) return;
    try {
      const result = autoSnapshot(cur.id);
      if (result.pruned?.length) pluginLog(`角色自动存档：${cur.name} 清理 ${result.pruned.length} 个旧档`);
    } catch (error) {
      pluginLog('角色自动存档失败：', error?.message ?? error);
    }
  };
  const characterInitial = setTimeout(runCharacterAutoSave, 10_000);
  characterInitial.unref?.();
  characterTimer = setInterval(runCharacterAutoSave, 6 * 60 * 60 * 1000);
  characterTimer.unref?.();

  // 角色卡自主总结：默认 30 天一次（配置 0=关）；只补空/模型字段，不覆盖主人手写。
  const runCharacterCardAutoRefresh = async () => {
    const cur = readCurrentCharacter();
    if (!cur) return;
    try {
      const result = await characterCardService.autoRefresh({ complete: modelComplete.complete });
      if (result.autoRefreshed) pluginLog(`角色卡自主总结：${cur.name} 更新 ${(result.changed ?? []).length} 个字段`);
      else if (result.ok === false) pluginLog(`角色卡自主总结失败：${result.error ?? result.code ?? '未知'}`);
    } catch (error) {
      pluginLog('角色卡自主总结失败：', error?.message ?? error);
    }
  };
  const characterCardInitial = setTimeout(() => { void runCharacterCardAutoRefresh(); }, 25_000);
  characterCardInitial.unref?.();
  characterCardTimer = setInterval(() => { void runCharacterCardAutoRefresh(); }, 6 * 60 * 60 * 1000);
  characterCardTimer.unref?.();

  // QQ → B站 定时同步（默认关闭；开启后每 30 分钟一次，启动 20 秒后先跑一次）。
  const startSyncTimer = () => {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
    const unified = readUnified().config;
    if (unified.memory?.qqToBili?.enabled !== true) return;
    setTimeout(() => {
      try { syncQqToBili(); } catch (error) { pluginLog('首次 QQ→B站 同步失败：', error?.message ?? error); }
    }, 20_000).unref?.();
    syncTimer = setInterval(() => {
      try { syncQqToBili(); } catch (error) { pluginLog('定时 QQ→B站 同步失败：', error?.message ?? error); }
    }, Math.max(5 * 60_000, Number(unified.memory?.qqToBili?.intervalMs) || 30 * 60_000));
  };

  const disposers = [];
  // P15-R1：安全运行态先配置好端口解析，再装配路由（闸门会读它的同步结论）。
  securityRuntime.configureSecurityRuntime({
    getPort: () => {
      try { return Number(ctx.get('webServer')?.port) || 0; } catch { return 0; }
    },
    pluginLog,
  });
// P74-R8：主人控制面（桌面 host 路由）经 supervisor 访问生命服务（仅 owner 受权；鉴权沿用 DSH 控制台路由）。
subsystemSupervisor.lifeStatus = () => lifeService.listStatus();
subsystemSupervisor.lifeWakeNow = (characterId) => lifeService.wakeNow(characterId, { by: 'owner' });
// P74-R11：主循环只读节律快照（状态视图/诊断用；只回时间/计数/配置摘要，不含正文/路径/令牌）。
subsystemSupervisor.rhythmStatus = (characterId) => rhythmService.status(characterId);
const routeRegistrar = createRouteRegistrar({ ctx, disposers });
  // P65-R15：只读探测器（懒执行；桌面页面轮询时自己缓存 30 秒）。
  const tailscaleStatusProbe = createTailscaleStatusProbe();
  const statusCache = createStatusCache();
  const privacyData = createPrivacyDataService({ pluginLog });
  routeRegistrar.registerRoutes({
    fs, path, ctx, readAll, pathSummary, listBackups, fileStamp, isStale, statusCache,
    QQ_CONFIG, BILI_CONFIG, STATE_DIR, DATA_HOME, QQBOT_ROOT, PLUGIN_ROOT, QQ_STATE_DIR, UNIFIED_FILE, PLUGIN_LOG,
    ALIGN_FILE, QQ_ALIGNMENT_BRIEF, BILI_ALIGNMENT_FILE, BILI_DIR, BILI_CRED, BILI_AI_DIR, BILI_TOOLS_DIR, BILI_MJS, BACKUP_DIR,
    readQqConfig, readBiliConfig, readUnified, readDefaults, readJson, saveQqConfig, saveBiliConfig, saveUnified, writeJsonAtomic, writeTextAtomic,
    adminFromSources, projectAdminSave, normalizeAllowlist, readPackCharacters, validateCharacter, portOpen,
    characterCardService, innerStateService, skillsService, memoryV2Service, modelComplete, personaClassifier, platforms,
    updates, releaseUpdates, tokenBudget, tokenKeys, orchestrator, petRuntime, petService: petRuntime, petChat, petApi, localText, localTextApi, paint, paintApi, gameApi, video, music, musicApi,
    capabilityService, capabilityApi, textCenter, voiceCenter, paintCenter,
    mobileApi,
    // P59-R3：角色对外资料/头像仓（桌面 API 与手机网关共用；register 拿不到会自己建一个）。
    characterProfiles,
    // P59-R9：多 QQ 通道运行态；资料保存后由 register 调 onProfilesChanged 刷新。
    qqChannels,
    onProfilesChanged: () => qqChannels?.onProfilesChanged?.(),
    // P59-R13：资料保存后按新账号主人 reconcile 一次 B站（原来在跑才停→重启）。
    biliOwnerSummary,
    onBiliControlChanged: () => reconcileBiliOwner(),
    bridgeStatus, startBridge, stopBridge, restartBridge, callBridge, bridgeLogTail, consoleBase, consoleToken,
    startSchedulerNow: runtimeControl.startSchedulerNow, resetBiliSchedulerSession: runtimeControl.resetBiliSchedulerSession,
    platformStartState: runtimeControl.platformStartState, getScheduler: runtimeControl.getScheduler,
    setScheduler: runtimeControl.setScheduler, getSchedulerStatus: runtimeControl.getSchedulerStatus,
    subsystems: subsystemSupervisor, supervisor: subsystemSupervisor,
    // P58-R10：角色名册/启用（插件 API 与总控共用同一实例）。
    fleet: fleetService,
    // P58-R13：set-foreground 的运行态编排（停 QQ/B站 → 归档 → 写指针 → 重启）。
    foregroundSwitch,
    consoleChat: consoleChatService,
    // P59-R15：群聊数据/设置/消息（桌面 API 与手机 group.* 动作共用）。
    mobileGroups,
    // P65-R12：作品分组/回收站（桌面 /mobile-works 与手机 works.* 共用）。
    mobileWorks,
    // P56-R8：手机端。gateway/chat/control 用 getter，rebuild 替换实例后路由立刻用新的。
    mobileStore,
    readMobileConfigFromDisk,
    saveMobileConfig,
    mobileGateway: () => mobileGateway,
    mobileChat: () => mobileChat,
    mobileControl: () => mobileControl,
    // P65-R15：只读检测注入路由（register 只透传给 createMobileHandler）。
    tailscaleStatus: tailscaleStatusProbe,
    rebuildMobile,
    setSchedulerStatus: runtimeControl.setSchedulerStatus,
    startComponent: launch.startComponent, runLaunchAction: launch.runLaunchAction, launchStatus: launch.launchStatus,
    localVoiceSnapshot: launch.localVoiceSnapshot,
    launchSnowLuma: snowluma.launchSnowLuma, watchStartupCompletion: startup.watchStartupCompletion,
    findSnowLumaInstall: snowluma.findSnowLumaInstall, diagnoseSnowLuma: snowluma.diagnoseSnowLuma,
    normalizeSnowLumaInstall, snowLumaMissingReport,
    installChecks: install.installChecks, doctorFix: install.doctorFix, runInstall: install.runInstall,
    getInstallJob: install.getInstallJob, setInstallJob: install.setInstallJob,
    switchCharacterEverywhere: characterRuntime.switchCharacterEverywhere,
    writeCharacterRolePointer: characterRuntime.writeCharacterRolePointer,
    ensureCharacterSystem: characterRuntime.ensureCharacterSystem,
    archiveBridgeRuntimeState: characterRuntime.archiveBridgeRuntimeState,
    stopAllBridgeSessions: characterRuntime.stopAllBridgeSessions,
    characterMigration, getLegacyMemoryEngine: () => legacyMemoryEngine,
    currentDshUrl: bridgeTarget.currentDshUrl, bridgeStaleReason: bridgeTarget.bridgeStaleReason,
    runBili: biliRunner.runBili,
    characterDetail, characterOverview, createCharacterFromPayload, updateCharacterFromPayload, renameCharacter,
    manualSnapshot, autoSnapshot, restoreCharacterSnapshot, deleteCharacter, deleteSnapshot, readCurrentCharacter,
    memoryCardIdle, runMemoryCardMaintenance,
    personaLayerSnapshot, personaTemplate, savePersonaLayer, activePersonaLayers, resolvePersonaFile,
    readTextFile, mtimeIso, safeBackupName, backupFile, touchCharacter, scanText, adminSummary, maskPath,
    activeMemoryPaths, memoryStatus, previewQqForBili, biliToQqStatus, auditTail, PRIVACY_POLICY_VERSION,
    syncQqToBili, refreshBiliToQq, scanQqFeedForCandidates, scanBiliFeedForCandidates, rebuildAllPrompts,
    memoryCardSnapshot, compactMemoryCardNow, restoreMemoryCardBackup, notifyOwnerIfNeeded,
    applyMemoryCardAction, fullMemoryCardSnapshot,
    applySessionPermission, automationSnapshot, readFishAccount, readOwnerAccount, pollQrLogin, startQrLogin,
    cancelQrLogin, verifyStoredCredentials, fishGuardStateSummary, activePlatformStateDir, findNodeExe,
    listLinks, listCandidates, alignStats, addLink, updateLink, removeLink, approveCandidate, rejectCandidate,
    importAlignments, exportAlignments, unwrapSchemaValue, parseModeState, securityReport, hardenSecrets, rebaselineIntegrity, archivePluginLog,
    securityRuntime, privacyData,
    summarizeQqFishGuard, readWatchHistory, enrichWatchHistory, scanPreferences, readTextTail,
    memoryV2Stats, characterPaths, scanPluginCompatibility, gateEvents, explainText,
    VOICE_PORTS, installOk, discoverSnowLumaConnection, readTelemetryTail, summarizeTelemetry,
    writeAlignmentBriefs, startSyncTimer, fileInfo,
  });

  // P4-R3：预设层角色级覆盖 → 系统提示词覆盖块。只给 GENZAI 的 agent 挂；
  // DSH 没有 agent/created/systemPrompt.context 时只记日志，预览仍可用。
  try {
    registerPresetOverrideRuntime(ctx, { log: (message) => pluginLog(message) });
  } catch (error) {
    pluginLog('[preset-runtime] 注册失败：', String(error?.message ?? error));
  }

  // 桌宠发现文件（端口漂移 / 令牌轮换都由它兜底）：启动写一次，之后每 2 分钟对一次。
  try { petApi.writeHostFile(true); } catch (error) { pluginLog('[pet-api] 启动写 host.json 失败：', String(error?.message ?? error)); }
  const petHostTimer = setInterval(() => { try { petApi.writeHostFile(false); } catch {} }, 120_000);
  petHostTimer.unref?.();
  // P37：本地文字接口的发现文件（MCP 子进程读它拿 baseUrl + token）。
  try { localTextApi.writeHostFile(true); } catch (error) { pluginLog('[local-text-api] 启动写 host.json 失败：', String(error?.message ?? error)); }
  const localTextHostTimer = setInterval(() => { try { localTextApi.writeHostFile(false); } catch {} }, 120_000);
  localTextHostTimer.unref?.();
  // P76-S2：能力服务就绪（异步发现内置适配器）后写 host.json；宿主退出前若未就绪也不会留下假地址。
  if (capabilityApi) {
    capabilityService.ensureReady()
      .then(() => { try { capabilityApi.writeHostFile(true); } catch {} })
      .catch((error) => { try { pluginLog('[capability-api] 能力服务初始化失败：', String(error?.code || error?.message || 'error').slice(0, 100)); } catch {} });
    const capabilityHostTimer = setInterval(() => { try { if (capabilityService.registry) capabilityApi.writeHostFile(false); } catch {} }, 120_000);
    capabilityHostTimer.unref?.();
  }
  // P38：画画接口的发现文件（MCP 子进程读它拿 baseUrl + token）。
  try { paintApi.writeHostFile(true); } catch (error) { pluginLog('[paint-api] 启动写 host.json 失败：', String(error?.message ?? error)); }
  const paintHostTimer = setInterval(() => { try { paintApi.writeHostFile(false); } catch {} }, 120_000);
  paintHostTimer.unref?.();
  // P80-S6：游戏面 home_game 的发现文件（MCP 子进程读它拿 baseUrl + token）。
  try { gameApi.writeHostFile(true); } catch (error) { pluginLog('[game-api] 启动写 host.json 失败：', String(error?.message ?? error)); }
  const gameHostTimer = setInterval(() => { try { gameApi.writeHostFile(false); } catch {} }, 120_000);
  gameHostTimer.unref?.();
  // P54-R14：音乐工具接口的发现文件（home_music 读它拿 baseUrl + token）。
  try { musicApi.writeHostFile(true); } catch (error) { pluginLog('[music-api] 启动写 host.json 失败：', String(error?.message ?? error)); }
  const musicHostTimer = setInterval(() => { try { musicApi.writeHostFile(false); } catch {} }, 120_000);
  musicHostTimer.unref?.();
  // P56-R6b：手机交付接口的发现文件（home_mobile_send 读它拿 baseUrl + token）。
  try { mobileApi.writeHostFile(true); } catch (error) { pluginLog('[mobile-api] 启动写 host.json 失败：', String(error?.message ?? error)); }
  const mobileApiHostTimer = setInterval(() => { try { mobileApi.writeHostFile(false); } catch {} }, 120_000);
  mobileApiHostTimer.unref?.();
  // P15-R1：外网可达探测（启动 3 秒后一次，之后每 10 分钟）。结论只给安全页与硬闸用。
  try { securityRuntime.startSecurityRuntime(); } catch (error) { pluginLog('[security] 启动探测失败：', String(error?.message ?? error)); }
// 规划闹钟：每 30 秒检查当前角色；到点只叫醒模型，不自动发消息。
try { planAlarms.start(); } catch (error) { pluginLog('[规划闹钟] 启动失败：', String(error?.message ?? error)); }
// 生命状态/闹铃调度：每 2 秒检查所有角色（闹铃到点→awake→叫醒同一会话；意图请求→唯一写 life.json）。
try { lifeService.start(); } catch (error) { pluginLog('[life] 启动失败：', String(error?.message ?? error)); }
  // 四子系统总控：每 5 秒对一次开关；主循环开关打开时建会话并引导。
  try { subsystemSupervisor.start(); } catch (error) { pluginLog('[subsystems] 总控启动失败：', String(error?.message ?? error)); }
  // P60-R3：看护探针（60 秒一轮；只碰端口与 /api/status，不拉起任何进程）。
  try { healthWatch.start(); } catch (error) { pluginLog('[health] 看护启动失败：', String(error?.message ?? error).slice(0, 160)); }
  // P56-R8：手机网关默认关闭；只有配置里 enabled=true 才在装配完成后 listen。
  // 失败只记日志、不拦插件；关闭状态不 startup（不建 data/mobile 目录）。
  if (mobileGateway && mobileInitial?.config?.enabled === true) {
    try { mobileStore.startup(); } catch {}
    void mobileGateway.start().then((result) => {
      if (result?.ok === true) pluginLog(`[mobile] 手机网关已监听端口 ${result.port}（只接受局域网/本机对端）`);
      else pluginLog('[mobile] 网关启动失败：', String(result?.code ?? ''), String(result?.error ?? '').slice(0, 120));
    }).catch((error) => pluginLog('[mobile] 网关启动异常：', String(error?.message ?? error).slice(0, 160)));
  }
  // 启动后异步做的事（不阻塞插件激活）：先按自动启动开关拉起 QQ，再拉语音；桌宠只能手动静默启动。
  void (async () => {
    await startup.maybeAutoStartBridge();
    await startup.autoStartConfiguredComponents();
  })();
  // 组件更新检查（2026-10-26）：DSH 起来后延迟 20 秒查一次，之后每 6 小时一次。
  // 结果缓存在 updates.json；开关页打开时若 showPrompt 就自动弹窗。
  try {
    const updCfg = readUnified().config?.updates ?? {};
    updates.startAutoCheck({
      delayMs: Number(updCfg.startDelayMs ?? 20_000),
      intervalMs: Number(updCfg.intervalMs ?? 6 * 60 * 60 * 1000),
      enabled: updCfg.enabled === true && updCfg.checkOnStart !== false,
    });
  } catch (error) {
    pluginLog('[updates] 启动检查失败：', String(error?.message ?? error));
  }
  // 端口漂移自愈：每 2 分钟检查一次（内部会判断 autoStart 是否开启、是否有并发）。
  bridgeRepairTimer = setInterval(() => { void startup.maybeAutoStartBridge(); }, 120_000);
  bridgeRepairTimer.unref?.();
  startSyncTimer();

  // P66：桌宠自启（data/pet/settings.json 的 autoStart）。让宿主先稳定再拉 Electron；
  // 失败只记日志，不拦插件激活（S1 尚无 pet-app 时这里会安全跳过）。
  const petAutoStartTimer = setTimeout(() => {
    void petRuntime.ensureAutoStart()
      .then((result) => {
        if (result?.running) pluginLog(`[pet-runtime] 桌宠已自启（pid ${result.pid ?? '?'}）`);
        else if (result?.error) pluginLog(`[pet-runtime] 自启跳过：${result.error}`);
      })
      .catch((error) => pluginLog('[pet-runtime] 自启异常：', String(error?.message ?? error).slice(0, 160)));
  }, 5000);
  petAutoStartTimer.unref?.();

  // 保存设置后如果开启了“随插件自动启动”，这里也覆盖一次。
  ctx.effect(() => () => {
    try { runtimeControl.getScheduler()?.stop?.(); } catch {}
    try { updates.dispose(); } catch {}
    try { releaseUpdates.dispose(); } catch {}
    if (petAutoStartTimer) clearTimeout(petAutoStartTimer);
    if (petHostTimer) clearInterval(petHostTimer);
    try { petBrain.stop(); } catch {}
    // P71-S8：DSH 退出/插件卸载 = 立即收回电脑权限并中止正在进行的 CUA 任务。
    try { petComputer.stop(); } catch {}
    try { void petRuntime.dispose(); } catch {}
    if (localTextHostTimer) clearInterval(localTextHostTimer);
    if (mobileApiHostTimer) clearInterval(mobileApiHostTimer);
    try { localText.dispose(); } catch {}
    try { video.dispose(); } catch {}
    try { music.dispose(); } catch {}
    if (paintHostTimer) clearInterval(paintHostTimer);
    try { paint.dispose(); } catch {}
    try { sessionEventOff?.(); } catch {}
    try { billing.dispose(); } catch {}
    try { tokenBudget.dispose(); } catch {}
try { planAlarms.stop(); } catch {}
try { lifeService.stop(); } catch {}
    try { securityRuntime.stopSecurityRuntime(); } catch {}
    try { subsystemSupervisor.stop(); } catch {}
    // P60-R3：清掉看护定时器（探针本身没有进程要收）。
    try { healthWatch.stop(); } catch {}
    // P56-R8：关网关（释放端口/SSE/会话）；stop 内部已吞错。
    try { void mobileChat?.dispose?.(); } catch {}
    try { void mobileGateway?.stop(); } catch {}
    try { memoryCardTimer?.stop?.(); } catch {}
    try { closeAllQrLogins(); } catch {}
    if (characterTimer) clearInterval(characterTimer);
    if (characterCardTimer) clearInterval(characterCardTimer);
    if (syncTimer) clearInterval(syncTimer);
    if (bridgeRepairTimer) clearInterval(bridgeRepairTimer);
    for (const dispose of disposers) { try { dispose(); } catch {} }
  });

  // 诊断日志：证明插件真的被装配，且知道它读的是哪一份配置。
  pluginLog(`已激活 v${VERSION}；data=${maskPath(DATA_HOME)}（${DATA_HOME_INFO.layout}/${DATA_HOME_INFO.source}）；biliTools=${maskPath(BILI_MJS)}；privacy=v${PRIVACY_POLICY_VERSION}`);
  // 语音链路自检：本地音色要 9880（GPT-SoVITS）+ 8765（voxd）两个都在；少了就在日志里说清楚，
  // 免得用户以为"语音功能坏了"（2026-10-27 实测：只起 8765 时发语音全 503）。
  void (async () => {
    try {
      // 语音设置写在 QQ config.json（unified 里没有 socialV2）；以前读 unified 会永远判为关闭。
      const v = readQqConfig().config?.socialV2?.voice?.tts ?? {};
      if (!v.enabled) return;
      if (v.route === 'cloud') {
        let cloud = { configured: false };
        try { cloud = readVoiceCloudPublic(voiceCloudFile(QQ_STATE_DIR)); } catch {}
        if (!cloud.configured) pluginLog('[语音] 路由是云端（火山引擎），但 AppID / AccessKey / 音色 ID 还没配全：发语音会失败');
        return;
      }
      const voxd = await portOpen(8765, 800);
      const gsv = await portOpen(9880, 800);
      if (!voxd) pluginLog('[语音] 8765（voxd）没监听：发语音会失败，先跑 voice-local/run.bat');
      else if (!gsv) pluginLog(`[语音] 8765 在跑但 9880（GPT-SoVITS）没起：角色 ${v.character ?? '(空)'} 走本地音色会 503，先跑 voice-local/gsv.bat 等约 40 秒（也可切到 Piper/云端）`);
    } catch {}
  })();
}

export default { name, inject, apply };
