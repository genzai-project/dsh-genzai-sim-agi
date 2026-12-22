// 配置键集一致性：config.json（本机）与 config.example.json（模板）的差异必须可解释。
//
// 原则：
//   · 模板只放用户/新装需要的键；机器特定值（voicePacks.dir 的实际路径）不写死；
//   · config.json 里多出来的键必须显式列入 allowlist（每条一句理由）；
//   · 模板里多出来的键（新默认）也必须 allowlist；
//   · 只打印 key 路径，绝不打印值/token。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bridgeConfigFile } from '../src/data-home.js';
import { scanConfigKeys, flattenLeaves, directReadRe } from './check-config-keys.mjs';

const ROOT = path.resolve('.');
const EXAMPLE = path.join(ROOT, 'config.example.json');
const CONFIG = bridgeConfigFile();

function flatten(value, prefix = '', out = []) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value)) flatten(value[key], prefix ? `${prefix}.${key}` : key, out);
  } else {
    out.push(prefix);
  }
  return out;
}

const example = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));

// 模板形状：admin 必须是对象（不能是 null），voicePacks.dir 必须存在（空 = 用默认）。
assert.ok(example.admin && typeof example.admin === 'object' && !Array.isArray(example.admin), '模板 admin 必须是对象，不能是 null');
for (const key of ['qq', 'biliMid', 'biliName', 'displayName', 'gentle']) {
  assert.ok(Object.prototype.hasOwnProperty.call(example.admin, key), `模板 admin 缺少 ${key}`);
}
assert.ok(example.voicePacks && typeof example.voicePacks === 'object' && Object.prototype.hasOwnProperty.call(example.voicePacks, 'dir'),
  '模板必须包含 voicePacks.dir（空字符串 = 用代码默认 <repo>/state/voice-packs）');

// config.json 里额外出现、但模板有意不写的键：每条都要能解释。
const ALLOWED_CONFIG_ONLY = new Set([
  'subsystems.main.singleSession', 'subsystems.qq.singleSession', 'subsystems.wechat.singleSession', 'subsystems.bili.singleSession', 'subsystems.paint.singleSession',
  // 高级/实验项：代码有默认值，模板保持精简（用户需要时在设置页/参数中心改）
  'chat.presence.onlineShare',
  'chat.proactive.enabled',
  'purpose.carrier',
  'snowluma.webuiPort',
  'snowluma.webuiUrl',
  'socialV2.context.rolloverContextTokens',
  'socialV2.context.rolloverEnabled',
  'socialV2.context.rolloverKeepRecent',
  'socialV2.context.rolloverMinTurns',
  'socialV2.context.rolloverSummary',
  'socialV2.context.rolloverSummaryMaxChars',
  'socialV2.context.rolloverTurns',
  'socialV2.cost.peakOffload',
  'socialV2.engine.machinePreset',
  'socialV2.engine.mode',
  'socialV2.sticker.matchEveryNWakes',
  'socialV2.tokenGuard.perGroupDailyCostCNY',
  'socialV2.tokenGuard.perGroupEnabled',
  'socialV2.vision.imageInput',
  'socialV2.voice.cloud.monthlyQuota',
  'socialV2.voice.cloud.pricePerKChar',
  'socialV2.wait.mode',
  'socialV2.wake.batchWindowDirectMs',
  'socialV2.wake.batchWindowPrivateMs',
  'socialV2.wake.localFilterDryRun',
  'socialV2.wake.localFilterEnabled',
  'socialV2.wake.localFilterJunk',
  'socialV2.wake.localFilterRateMax',
  'socialV2.wake.localFilterRateWindowMs',
  'socialV2.wake.localFilterRecentReplyMs',
  // 旧“完整模式”回退键：只留在旧 config.json 里做兼容，模板/设置页/预览都不再暴露。
  'characterHome.pointerMode',
  // P54-R8：music.* 是新增默认；QQ 配置保存后会把模板默认合并写回，故 config-only 也放行。
  'music.enabled',
  'music.dataRoot',
  'music.preferLegacy',
  'music.tags.enabled',
  'music.tags.emotion',
  'music.tags.instruments',
  'music.tags.genre',
  'music.tags.scene',
  'music.clap.enabled',
  'music.identify.enabled',
  'music.identify.acoustidKeyRef',
  'music.demucs',
  'music.speakers.enabled',
  'music.speakers.maxSpeakers',
  'music.stream.enabled',
  'music.language',
  'music.deepListen.enabled',
  'music.deepListen.port',
  'music.deepListen.idleMs',
  'music.deepListen.maxMemoryGiB',
  'music.tts.enabled',
  'music.tts.maxChars',
]);
// 新默认只写模板、旧用户 config 还没写：允许，等保存时补。
const ALLOWED_TEMPLATE_ONLY = new Set([
  'subsystems.main.singleSession', 'subsystems.qq.singleSession', 'subsystems.wechat.singleSession', 'subsystems.bili.singleSession', 'subsystems.paint.singleSession',
  // P80：游戏第七面与 Tela 视频引擎是新增默认；旧 config.json 没有，normalizeSubsystemsConfig/paint-config 会补默认。
  'subsystems.game.enabled', 'subsystems.game.mode', 'subsystems.game.model', 'subsystems.game.effort',
  'subsystems.game.preset', 'subsystems.game.presetByGame.mc', 'subsystems.game.presetByGame.mindustry',
  'subsystems.game.allowedGames', 'subsystems.game.activePriority', 'subsystems.game.autoStartOnDetect',
  'subsystems.game.maxSessionMinutes', 'subsystems.game.idleStopMinutes', 'subsystems.game.recapOnClose',
  'subsystems.game.contextBudgetTokens', 'subsystems.game.forceAtTokens', 'subsystems.game.handoffEnabled',
  'subsystems.game.singleSession', 'subsystems.paint.videoEngine',
  // P60-R3：看护探针默认值写进模板（与 src/health-watch.js 的 DEFAULT_HEALTH 同源）；
  // 旧 config.json 没有这个块也能用，host 侧 normalizeHealthConfig 会补默认。
  'health.enabled',
  'health.probeMs',
  'health.repeatMs',
  'health.escalateMs',
  'health.quietMs',
  'characterHome.legacyMemoryCard',
  // P65-R18-fix16：手机端「配对用的出门地址」是新增默认；旧 config.json 没有，normalizer 补空串。
  'mobile.publicUrl',
  // P46：控制台对话显示设置是新增默认；旧 config.json 没有，normalizer 按默认补。
  'characterHome.memoryUi.consoleMessages',
  'characterHome.memoryUi.consoleStream',
  // P74-S5 R15：统一发送节奏（新增默认；旧 config.json 没有这块时 QQ/微信按内置默认生效，pacing.enabled=false 可回退旧间隔）。
  'socialV2.send.pacing.enabled',
  'socialV2.send.pacing.firstDelayMs',
  'socialV2.send.pacing.gapBaseMs',
  'socialV2.send.pacing.perCharMinMs',
  'socialV2.send.pacing.perCharMaxMs',
  'socialV2.send.pacing.jitterMinMs',
  'socialV2.send.pacing.jitterMaxMs',
  'socialV2.send.pacing.gapMinMs',
  'socialV2.send.pacing.gapMaxMs',
  'socialV2.send.pacing.mediaDelayMs',
  // P48-R4：空闲回放是新默认（缺省=开）；旧 config.json 没有，读时按默认补。
  'characterHome.memoryUi.consoleReplay',
  // P39：上下文寿命/工具详细度是新增默认；旧 config.json 没有，normalizer 按默认补。
  'context.toolResultDetail',
  'subsystems.qq.contextBudgetTokens',
  'subsystems.qq.forceAtTokens',
  'subsystems.qq.handoffEnabled',
  'subsystems.bili.contextBudgetTokens',
  'subsystems.bili.forceAtTokens',
  'subsystems.bili.handoffEnabled',
  'subsystems.paint.contextBudgetTokens',
  'subsystems.paint.forceAtTokens',
  'subsystems.paint.handoffEnabled',
  // P45：内核开关与三态是新默认；旧 config.json 没有，读时按默认（全关）。
  'kernel.residentMain',
  'kernel.steerQq',
  'kernel.spinePrompt',
  'kernel.spinePlatforms',
  'kernel.ondemand',
  'kernel.turnStopping',
  'kernel.heartbeatMs',
  'kernel.turnStoppingMaxSteers',
  'kernel.softTurnLimitMs',
  'kernel.spinHeartbeats',
  // P54-R2：卡住回合检测/恢复是新默认（safe 开、restart 关）；旧 config.json 没有，读时按默认。
  'kernel.stuckTurnMs',
  'kernel.stuckRecoverMs',
  'kernel.autoSteerStuck',
  'kernel.autoRestartStuck',
  // P45-R4：主人私聊 3 分钟热窗口；旧 config.json 没有，读时按默认 180000。
  'socialV2.wake.ownerHotWindowMs',
  'subsystems.main.mode',
  'subsystems.qq.mode',
  'subsystems.bili.mode',
  'subsystems.work.mode',
  'subsystems.paint.mode',
  // 三档规划上限是新默认；旧 config.json 没有，首次保存/新建时由 normalizer 补。
  'characterHome.planCaps.short',
  'characterHome.planCaps.medium',
  'characterHome.planCaps.long',
  'characterHome.planAlarms.enabled',
  'characterHome.planAlarms.quietStart',
  'characterHome.planAlarms.quietEnd',
  'characterHome.planAlarms.dailyMax',
  // 心念是新默认；旧 config.json 没有，读时由 normalizeThoughtConfig 补默认。
  'characterHome.thoughts.pinSlots',
  'characterHome.thoughts.maxTokens',
  'characterHome.skills.programsEnabled',
  // 记忆页显示上限是新默认；只影响设置页，不写旧 config 也能用。
  'characterHome.memoryUi.transientLines',
  'characterHome.memoryUi.transientSpeed',
  'characterHome.memoryUi.shortGapMinutes',
  'characterHome.memoryUi.shortMaxRounds',
  // P52-R6：短时流水合并是新默认（缺省=开）；旧 config.json 没有，normalizer 按默认补。
  'characterHome.memoryUi.shortCompact',
  'characterHome.memoryUi.longMaxEntries',
  'characterHome.memoryUi.criticalMaxEntries',
  // P25 记忆清晰度/容量/摘要预算是新默认；旧 config.json 没有，normalizer 按默认补。
  'characterHome.memory.digestEnabled',
  'characterHome.memory.shortDecayDays',
  'characterHome.memory.longDecayDays',
  'characterHome.memory.shortSessionCapChars',
  'characterHome.memory.longCharacterCapChars',
  'characterHome.memory.shortInjectChars',
  'characterHome.memory.longInjectChars',
  'characterHome.memory.longCatalogChars',
  'characterHome.memory.longRecallChars',
  'characterHome.memory.longRecallEntryChars',
  'characterHome.memory.criticalInjectChars',
  'characterHome.memory.previewChars',
  'characterHome.memory.autoRecall',
  // P62-R8：主动回忆是新增默认（词法开、向量关）；旧 config.json 没有，main-runtime 按默认补。
  'characterHome.memory.recall.enabled',
  'characterHome.memory.recall.maxItems',
  'characterHome.memory.recall.minScore',
  'characterHome.memory.recall.budgetChars',
  'characterHome.memory.recall.vector.enabled',
  'characterHome.memory.recall.vector.timeoutMs',
  // P52-R10：整理层草稿是新默认；旧 config.json 没有，桥接归一按默认补（每周 3 点后）。
  'characterHome.memoryConsolidation.enabled',
  'characterHome.memoryConsolidation.everyDays',
  'characterHome.memoryConsolidation.hour',
  'characterHome.memoryConsolidation.maxExperiences',
  'characterHome.memoryConsolidation.maxChars',
  'characterHome.memoryConsolidation.timeoutMs',
  'characterHome.memoryConsolidation.keepDays',
  // P54-R8：music.* 是新增默认（音乐独立页）；旧 config.json 没有，读时按默认补。
  'music.enabled',
  'music.dataRoot',
  'music.preferLegacy',
  'music.tags.enabled',
  'music.tags.emotion',
  'music.tags.instruments',
  'music.tags.genre',
  'music.tags.scene',
  'music.clap.enabled',
  'music.identify.enabled',
  'music.identify.acoustidKeyRef',
  'music.demucs',
  'music.speakers.enabled',
  'music.speakers.maxSpeakers',
  'music.stream.enabled',
  'music.language',
  'music.deepListen.enabled',
  'music.deepListen.port',
  'music.deepListen.idleMs',
  'music.deepListen.maxMemoryGiB',
  'music.tts.enabled',
  'music.tts.maxChars',
  // P56-R3：mobile.* 是新增默认（手机网关默认关闭）；旧 config.json 没有，读时由
  // lib/mobile-config.js 归一补默认。首次保存/开启网关后才写回。
  'mobile.enabled',
  'mobile.port',
  'mobile.bindHost',
  'mobile.pairingWindowSec',
  'mobile.maxDevices',
  'mobile.messagePerMin',
  'mobile.imageMaxBytes',
  'mobile.uploadRetentionDays',
  'mobile.outboxRetentionDays',
  'mobile.auditRetentionDays',
  'mobile.requireConfirmForDanger',
  // P25-R8：同会话续聊短提示词是新默认；旧 config.json 没有，读时按默认开。
  'socialV2.continuationPrompt',
  // P52-R5：口头承诺守卫（默认开）是新默认；旧 config.json 没有，桥接归一为开。
  'socialV2.promiseGuard',
  // P37：本地文字模型总开关/四角色开关是新默认；旧 config.json 没有，读时按默认开。
  'socialV2.tools.localText',
  'socialV2.localText.roles.main',
  'socialV2.localText.roles.work',
  'socialV2.localText.roles.qq',
  'socialV2.localText.roles.bili',
  'characterHome.memory.maxRecallEntries',
  'characterHome.memory.forgetClarity',
  'characterHome.memory.restoreClarity',
  'characterHome.memory.digestMaxChars',
  // 回合止血上限是新默认；旧 config.json 没有，保存时补。
  'socialV2.turnGuard.maxSteps',
  'socialV2.turnGuard.maxRepeatedErrors',
  // 提示词门禁总闸是新默认（P5 默认关）；旧 config.json 没有，桥接按默认关处理。
  'promptGate.enabled',
  // P41：QQ 交付是新默认（总闸/大小/频率/历史/网图）；旧 config.json 没有，读时按默认开。
  'socialV2.tools.sendFile',
  'socialV2.delivery.enabled',
  'socialV2.delivery.maxImageBytes',
  'socialV2.delivery.maxVideoBytes',
  'socialV2.delivery.maxFileBytes',
  'socialV2.delivery.maxPer10Min',
  'socialV2.delivery.maxPerHour',
  'socialV2.delivery.keepRecent',
  'socialV2.delivery.pendingTtlDays',
  'socialV2.delivery.webImageEnabled',
  // P75-R3（D5-BE-M2）：默认值与运行时兜底收成单一真源后，这些新默认进入示例；
  // 旧 config.json 没写时由 config-io 按默认树补齐，首次保存才写回。
  'socialV2.tools.getSnapshot',
  'socialV2.tools.characterCard',
  'socialV2.tools.innerState',
  'socialV2.tools.skills',
  'socialV2.tools.deepMemory',
  'socialV2.wait.maxBatchMessages',
  'socialV2.wait.maxBatchChars',
  'socialV2.wake.backlogMaxSessions',
  'socialV2.closure.privateCloseMinIdleMs',
]);

// 四子系统开关是新默认：旧 config.json 没有这个块，首次保存/新建时由 normalizer 补。
for (const key of [
  'subsystems.version',
  'subsystems.main.enabled',
  'subsystems.main.model',
  'subsystems.main.effort',
  'subsystems.main.tickMs',
  'subsystems.main.thinkIntervalMs',
  'subsystems.main.idleThinkIntervalMs',
  'subsystems.main.dailyMax',
  'subsystems.main.quietStart',
  'subsystems.main.quietEnd',
  'subsystems.main.maxWakeChars',
  // P14：主循环上下文/唤醒/单轮上限/内心新鲜度是代码默认值；旧 config.json 没有，保存时补。
  'subsystems.main.contextBudgetTokens',
  'subsystems.main.forceAtTokens',
  'subsystems.main.wakeCoalesceMs',
  'subsystems.main.turnHardLimitMs',
  'subsystems.main.innerStaleHours',
  // P62-R12：自选任务（默认关）。旧 config.json 没有这个块；打开后才有队列/本地创作/早报。
  'subsystems.main.selfWork.enabled',
  'subsystems.main.selfWork.maxTasksPerWindow',
  'subsystems.main.selfWork.maxMinutesPerWindow',
  'subsystems.main.selfWork.gpuMinutesPerWindow',
  'subsystems.main.selfWork.reportHour',
  'subsystems.main.selfWork.allowedKinds',
  'subsystems.main.selfWork.windowMinutes',
  // P63-R4：自主意图（默认关）。旧 config.json 没有这个块；打开后每天最多提 1 件想做的小事。
  'subsystems.main.intent.enabled',
  'subsystems.main.intent.triggerHour',
  'subsystems.main.intent.retryUntilHour',
  'subsystems.main.intent.maxPerDay',
  'subsystems.main.intent.textMaxChars',
  'subsystems.main.intent.minIdleMinutes',
  'subsystems.main.intent.retryCooldownMs',
  'subsystems.main.intent.maxAttempts',
  // P63-R9：心跳闲置退避（默认开）。旧 config.json 没有这个块；读时按默认（开、最长 2 小时）。
  'subsystems.main.heartbeatBackoff.enabled',
  'subsystems.main.heartbeatBackoff.maxMs',
  // P74-R11：主循环节律（默认开）。旧 config.json 没有这个块；读时按默认（30 / 7.5 / 45s / 冷却 5 分钟）。
  'subsystems.main.rhythm.enabled',
  'subsystems.main.rhythm.selfMinutes',
  'subsystems.main.rhythm.activeMinutes',
  'subsystems.main.rhythm.stateIntervalSeconds',
  'subsystems.main.rhythm.quietHours',
  'subsystems.main.rhythm.minBudgetRemaining',
  'subsystems.main.rhythm.realEventCooldownMs',
  'subsystems.qq.enabled',
  'subsystems.qq.model',
  'subsystems.qq.effort',
  'subsystems.qq.preset',
  'subsystems.qq.maxWakeChars',
  'subsystems.bili.enabled',
  'subsystems.bili.model',
  'subsystems.bili.effort',
  'subsystems.bili.preset',
  'subsystems.bili.workspaceTitle',
  'subsystems.bili.share.viaMain',
  'subsystems.bili.share.autoApprove',
  'subsystems.work.enabled',
  'subsystems.work.model',
  'subsystems.work.effort',
  'subsystems.work.preset',
  'subsystems.work.maxConcurrent',
  'subsystems.work.allowedRoots',
  'subsystems.work.includeSecretCard',
  'subsystems.work.codeTtlMs',
  'subsystems.work.maxFiles',
  'subsystems.work.maxCommands',
  'subsystems.work.commandTimeoutMs',
  'subsystems.work.taskTimeoutMs',
  // P38：画画子系统（网关/目录/启动/队列/模型都落 subsystems.paint）。
  'subsystems.paint.enabled',
  'subsystems.paint.model',
  'subsystems.paint.effort',
  'subsystems.paint.preset',
  'subsystems.paint.workspaceTitle',
  'subsystems.paint.gatewayUrl',
  'subsystems.paint.comfyUrl',
  'subsystems.paint.launcherDir',
  'subsystems.paint.outputDir',
  'subsystems.paint.inboxDir',
  'subsystems.paint.autoStart',
  'subsystems.paint.timeoutMs',
  'subsystems.paint.queueWaitMs',
  'subsystems.paint.maxQueue',
  'subsystems.paint.maxReferenceImages',
  'subsystems.paint.maxImageSide',
  'subsystems.paint.autoRetry',
  'subsystems.paint.retryMaxSide',
  'subsystems.paint.qqAutoSave',
  // P43-R5：视频/音乐/自动放大/资产库是新默认；旧 config.json 没有，normalizer 按默认补。
  'subsystems.paint.videoEnabled',
  'subsystems.paint.videoMaxSeconds',
  'subsystems.paint.videoMaxSide',
  'subsystems.paint.videoTimeoutMs',
  'subsystems.paint.musicEnabled',
  'subsystems.paint.musicMaxSeconds',
  'subsystems.paint.musicDefaultInstrumental',
  'subsystems.paint.musicTimeoutMs',
  'subsystems.paint.autoUpscaleDefault',
  'subsystems.paint.libraryPageSize',
  'subsystems.paint.storageWarnBytes',
  'subsystems.paint.defaultModels.image',
  'subsystems.paint.defaultModels.edit',
  'subsystems.paint.defaultModels.upscale',
  // P54-R2：有结果僵尸单回收按 target 分阈值（work 默认 0=关）；新默认，旧 config.json 没有。
  'subsystems.commands.reclaim.enabled',
  'subsystems.commands.reclaim.qqMs',
  'subsystems.commands.reclaim.biliMs',
  'subsystems.commands.reclaim.mainMs',
  'subsystems.commands.reclaim.paintMs',
  'subsystems.commands.reclaim.workMs',
  'subsystems.commands.reclaim.intervalMs',
  'subsystems.commands.reclaim.by',
  // P57-R4：出门连接是新默认（默认关）；旧 config.json 没有，normalizer 按默认补。
  'mobile.remote.enabled',
  'mobile.remote.allowTailnet',
  // P57-R13：回话静默窗是新默认（3000ms）；旧 config.json 没有，normalizer 按默认补。
  'mobile.replyWindowMs',
  // P62-R7：峰谷是新默认（pricing.peak.*）；旧 config.json 没有，src/pricing-window.js 按
  // DeepSeek 内置口径 + 空节假日算，本次不改用户已有配置。
  'pricing.peak.provider',
  'pricing.peak.override',
  'pricing.peak.peakWindows',
  'pricing.peak.holidays',
]) {
  ALLOWED_TEMPLATE_ONLY.add(key);
}

// P73-S1：顶层 `wechat` 桥接策略块是新增默认（P73 计划 §3.1）；旧 config.json 没有这些键，
// 读时由 src/wechat/config.js 的 normalizeWechatConfig 补默认，首次保存后才会写回。逐键列出，
// 新增 wechat 键必须在这里显式登记（不整段放行）。
for (const key of [
  'wechat.admin',
  // P74-R4：微信“主人本人”单一身份字段（记忆管理员私聊按需直查）；老配置缺失时由 normalizeWechatConfig 补空串。
  'wechat.ownerId',
  'wechat.allow.private',
  'wechat.allow.groups',
  'wechat.deny.users',
  'wechat.group.requireAt',
  'wechat.group.names',
  'wechat.group.aliases',
  'wechat.group.freeChat.enabled',
  'wechat.group.freeChat.chance',
  'wechat.group.freeChat.cooldownSec',
  'wechat.group.freeChat.maxRepliesPerMinute',
  'wechat.send.backgroundFirst',
  'wechat.send.splitReplies',
  'wechat.send.maxBubbles',
  'wechat.send.maxCharsPerBubble',
  'wechat.send.minIntervalMs',
  'wechat.send.maxIntervalMs',
  // P74-S9 R29：微信草稿占位（"正在输入"实验，默认关；旧配置缺失时由 normalizeWechatConfig 补默认）。
  'wechat.send.typingDraft.enabled',
  'wechat.send.typingDraft.minHoldMs',
  'wechat.send.typingDraft.maxHoldMs',
  'wechat.send.perChatPerMinute',
  'wechat.send.globalPerMinute',
  'wechat.send.outbox.maxAttempts',
  'wechat.send.outbox.retryBaseMs',
  'wechat.send.outbox.maxAgeMs',
  'wechat.helper.autoStart',
  'wechat.helper.pythonPath',
  'wechat.helper.startTimeoutMs',
  'wechat.helper.healthIntervalMs',
  'wechat.helper.healthTimeoutMs',
  'wechat.helper.restartBackoffMs',
  'wechat.helper.maxRestarts',
  'wechat.moments.read',
  'wechat.moments.manualLike',
  'wechat.moments.manualComment',
  'wechat.moments.manualPublish',
  'wechat.moments.publish.enabled',
  'wechat.moments.autoLike.enabled',
  'wechat.moments.autoLike.maxPerDay',
  'wechat.moments.autoComment.enabled',
  'wechat.moments.autoComment.maxPerDay',
  'wechat.moments.autoPublish.enabled',
  'wechat.moments.autoPublish.maxPerDay',
  'wechat.voice.asr.enabled',
  'wechat.voice.asr.provider',
  'wechat.voice.asr.model',
  'wechat.voice.asr.keyRef',
  'wechat.voice.tts.enabled',
  'wechat.voice.tts.provider',
  'wechat.voice.tts.model',
  'wechat.voice.tts.voice',
  'wechat.voice.tts.keyRef',
  'wechat.stickers.semantic',
  'wechat.stickers.autoCollect',
  // P77-S5：微信群同类保护（默认关闭；读点 src/wechat/same-protection.js + config.js）。
  'wechat.fishGuard.enabled',
  'wechat.fishGuard.windowMs',
  'wechat.fishGuard.cooldownMs',
  'wechat.fishGuard.maxSameSenders',
  'wechat.fishGuard.maxSameMessages',
  'wechat.fishGuard.maxSameRatio',
  'wechat.fishGuard.minSample',
  'wechat.fishGuard.singleSameMaxConsecutive',
  'wechat.fishGuard.maxConsecutiveSame',
  'wechat.fishGuard.namePrefixes',
  'wechat.fishGuard.nameContains',
  'wechat.fishGuard.nameSuffixes',
  'wechat.fishGuard.groupNameContains',
  'wechat.fishGuard.groupNestMaxSameSenders',
  'wechat.fishGuard.sameIds',
  'wechat.fishGuard.exemptIds',
  'wechat.fishGuard.exemptNames',
  'wechat.fishGuard.bypassDirectAddress',
  'wechat.fishGuard.blockWakes',
]) {
  ALLOWED_TEMPLATE_ONLY.add(key);
}

// P73-S2：`subsystems.wechat`（第六子系统开关/模型/额度，默认关）与命令回收阈值 wechatMs 是新增默认；
// 旧 config.json 没有这些键，读时由 normalizeSubsystemsConfig 补默认。逐键列出，不整段放行。
for (const key of [
  'subsystems.wechat.enabled',
  'subsystems.wechat.mode',
  'subsystems.wechat.model',
  'subsystems.wechat.effort',
  'subsystems.wechat.preset',
  'subsystems.wechat.maxWakeChars',
  'subsystems.wechat.contextBudgetTokens',
  'subsystems.wechat.forceAtTokens',
  'subsystems.wechat.handoffEnabled',
  'subsystems.commands.reclaim.wechatMs',
]) {
  ALLOWED_TEMPLATE_ONLY.add(key);
}

// ── P55-R4：模板键必须有读点（slangQuery/slangSubmit/proactive 这类僵尸键不能回流）──
{
  const ex = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  const flatExample = new Set(flattenLeaves(ex));
  assert.ok(!flatExample.has('socialV2.tools.slangQuery'), '模板不再有 slangQuery 工具开关');
  assert.ok(!flatExample.has('socialV2.tools.slangSubmit'), '模板不再有 slangSubmit 工具开关');
  assert.ok(!Object.prototype.hasOwnProperty.call(ex.socialV2 ?? {}, 'proactive'), '模板不再有 socialV2.proactive 段');
  assert.ok(![...flatExample].some((key) => key.startsWith('socialV2.proactive.')), '模板没有 proactive 子键');
  assert.ok(![...flatExample].some((key) => /(^|\.)slang/i.test(key)), '模板没有黑话引擎键');

  const report = scanConfigKeys();
  assert.equal(report.ok, true, `每个模板键都有读点；死键：${report.deadKeys.map((x) => x.key).join('、')}`);
  assert.equal(report.deadKeys.length, 0, `有键无读点 ${report.deadKeys.length} 个`);
  assert.ok(report.checked >= 400, `模板叶子键数量合理（${report.checked}）`);
  assert.ok(report.sourceFiles >= 300, `扫描运行时代码文件数合理（${report.sourceFiles}）`);
  for (const key of ['socialV2.tools.sendVoice', 'socialV2.tools.slangQuery', 'socialV2.proactive.enabled']) {
    assert.equal(report.deadKeys.some((x) => x.key === key), false, `${key} 不应出现在死键报告里`);
  }

  // 纯函数：展平 / 直接读点识别（含可选链）。
  assert.deepEqual(flattenLeaves({ a: { b: 1, c: [1, 2] } }), ['a.b', 'a.c'], '数组按叶子展开');
  assert.equal(directReadRe('a.b').test('cfg?.a?.b'), true, '可选链算读点');
  assert.equal(directReadRe('a.b').test('const x = cfg.a.b;'), true, '点号算读点');
  assert.equal(directReadRe('a.b').test('cfg.ab'), false, '前缀相同的别的键不算');
  assert.equal(directReadRe('fishGuard.maxFish').test('Number(cfg.maxFish)'), false, '改名读取靠叶子启发式，不靠全路径');

  // 合成样本：死键能报出来，动态 key / 工具开关不误报。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-config-keys-'));
  try {
    const exFile = path.join(tmp, 'example.json');
    const srcFile = path.join(tmp, 'runtime.js');
    fs.writeFileSync(exFile, JSON.stringify({
      alpha: { betaGamma: true },
      dead: { neverReadKey: 1 },
      guard: { sendVoiceFlag: true },
      socialV2: { localText: { roles: { qq: true } } },
    }));
    fs.writeFileSync(srcFile, "const x = cfg.alpha.betaGamma; v2ToolEnabled('sendVoiceFlag'); const y = roles?.[role];");
    const r = scanConfigKeys({ exampleFile: exFile, sourceFiles: [srcFile] });
    assert.equal(r.deadKeys.length, 1, '合成样本应只报 1 个死键');
    assert.equal(r.deadKeys[0].key, 'dead.neverReadKey', '报出真正没读点的键');
    assert.equal(r.ok, false, '有死键时 ok=false');
    assert.equal(r.deadKeys.some((x) => x.key.startsWith('socialV2.localText.roles.')), false, '动态 key 不误报');
    assert.equal(r.deadKeys.some((x) => x.key === 'guard.sendVoiceFlag'), false, '工具开关引号读点不误报');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (!fs.existsSync(CONFIG)) {
  console.log('SKIP test-config-keys：本机没有 config.json（CI/新装）；模板形状已检查');
  console.log('✅ 配置模板形状通过');
  process.exit(0);
}

const config = JSON.parse(fs.readFileSync(CONFIG, 'utf8'));
const exampleKeys = new Set(flatten(example));
const configKeys = new Set(flatten(config));
const onlyInConfig = [...configKeys].filter((key) => !exampleKeys.has(key)).sort();
const onlyInTemplate = [...exampleKeys].filter((key) => !configKeys.has(key)).sort();

// 前代 purpose.* 已从运行时删除；旧用户 config.json 里可能还留着，忽略且不读取。
// P28：黑话/早安/一代仿真已删；P55-R4：socialV2.tools.slangQuery/slangSubmit 与
// socialV2.proactive.* 也从运行时/模板删除。旧 config.json 里保留这些组不读，模板不再暴露。
const RETIRED_PREFIXES = ['purpose.', 'greetings.', 'slang.', 'social.', 'socialV2.proactive.'];
const RETIRED_EXACT = new Set(['socialV2.tools.slangQuery', 'socialV2.tools.slangSubmit']);
const isRetiredKey = (key) => RETIRED_EXACT.has(key)
  || RETIRED_PREFIXES.some((p) => key.startsWith(p))
  || key.startsWith('chat.proactive.');
const unexpectedConfig = onlyInConfig.filter((key) => !ALLOWED_CONFIG_ONLY.has(key) && !isRetiredKey(key));
const unexpectedTemplate = onlyInTemplate.filter((key) => !ALLOWED_TEMPLATE_ONLY.has(key));

if (unexpectedConfig.length) {
  console.error('❌ config.json 有模板/allowlist 未覆盖的键：');
  for (const key of unexpectedConfig) console.error(`   - ${key}`);
  console.error('   修法：补进 config.example.json，或加进 ALLOWED_CONFIG_ONLY 并写理由。');
}
if (unexpectedTemplate.length) {
  console.error('❌ config.example.json 有 config.json/allowlist 未覆盖的键：');
  for (const key of unexpectedTemplate) console.error(`   - ${key}`);
  console.error('   修法：加进 ALLOWED_TEMPLATE_ONLY（新默认）或确认是否该删。');
}

console.log(`配置键：config ${configKeys.size} / template ${exampleKeys.size}；`
  + `config-only ${onlyInConfig.length}（allowlist ${ALLOWED_CONFIG_ONLY.size}）/ `
  + `template-only ${onlyInTemplate.length}（allowlist ${ALLOWED_TEMPLATE_ONLY.size}）`);
assert.equal(unexpectedConfig.length, 0, 'config-only 差异必须全部可解释');
assert.equal(unexpectedTemplate.length, 0, 'template-only 差异必须全部可解释');
console.log('✅ 配置键集一致性通过');
