/**
 * @file src/config-defaults.js
 * @role 参数出厂默认值的唯一写处：运行时 loadConfig（src/bridge/config-io.js）与 config.example.json（scripts/gen-config-example.mjs）共用。
 * @exports DEFAULT_CONFIG, DEFAULT_PATHS, readDefaultConfig
 * @depends conversation-closure.js, fish-guard.js, health-watch.js, history-catchup.js,
 *          inner-state.js, memory-consolidation.js, memory-write-service.js, owner-delivery.js,
 *          token-guard.js, turn-guard.js, subsystems/config.js,
 *          plugins/dsh-genzai-sim-agi/lib/{mobile,music,plan-alarms}-config.js
 * @note 纯数据，不读文件/环境变量、不起定时器；config-io、生成器与门禁共用。
 * @note 能 import 的段一律引用模块里的 DEFAULT_*（不复制值）；不能 import 的段
 *       （webSearch 内置地址、pricing 样例等）在这里显式写；D5-BE-M2 起 config-io 的
 *       loadConfig 直接引用本树，不再另写一套内联兜底。
 * @note 说明文字不写在这里：分段说明在 scripts/config-example.template.json 的 `_comment*`。
 */
import { DEFAULT_CLOSURE_CONFIG } from './conversation-closure.js';
import { DEFAULT_QQ_FISH_GUARD } from './fish-guard.js';
import { DEFAULT_HEALTH } from './health-watch.js';
import { DEFAULT_HISTORY_CATCHUP } from './history-catchup.js';
import { DEFAULT_PLAN_CAPS, THOUGHT_LIMITS } from './inner-state.js';
import { CONSOLIDATION_DEFAULTS } from './memory-consolidation.js';
import {
  DEFAULT_LONG_CHARACTER_CAP_CHARS,
  DEFAULT_SHORT_SESSION_CAP_CHARS,
} from './memory-write-service.js';
import { DEFAULT_DELIVERY } from './owner-delivery.js';
import { DEFAULT_TOKEN_GUARD } from './token-guard.js';
import { DEFAULT_TURN_GUARD } from './turn-guard.js';
import { DEFAULT_KERNEL_CONFIG, DEFAULT_SUBSYSTEMS_CONFIG } from './subsystems/config.js';
import { DEFAULT_MOBILE } from '../plugins/dsh-genzai-sim-agi/lib/mobile-config.js';
import { DEFAULT_MUSIC } from '../plugins/dsh-genzai-sim-agi/lib/music-config.js';
import { DEFAULT_PLAN_ALARM_CONFIG } from '../plugins/dsh-genzai-sim-agi/lib/plan-alarms.js';
import { DEFAULT_WECHAT_CONFIG } from './wechat/config.js';

/** 深拷贝（纯数据树只含 JSON 值）。 */
export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

/**
 * 出厂默认配置树（与 config.example.json 一一对应）。
 * 段来源见 `DEFAULT_PATHS`；生成器按 `scripts/config-example.template.json` 的键序输出。
 */
export const DEFAULT_CONFIG = deepFreeze({
  // DSH 连接与鉴权。authToken 留空 = 不带鉴权（默认只连本机回环）。
  "dsh": {
    "baseUrl": "http://127.0.0.1:3080",
    "provider": "deepseek-official",
    "model": "deepseek-flash",
    "reasoningEffort": "max",
    "followDefaultModel": true,
    "authToken": "",
    "authHeader": "authorization",
    "authPrefix": "Bearer",
    "allowRemote": false,
  },
  // 人格注入上限：1000~20000 字符，超出部分会被截掉（启动日志会提示）。
  "role": {
    "maxInjectChars": 6000,
  },
  // 工具结果详细度：`compact`（默认，省 token）/ `full`（排障用）。
  "context": {
    "toolResultDetail": "compact",
  },
  // 看护探针：只看不拉起；默认 60s 探测 / 10min 重复 / 1h 升级 / 10min 静默。
  "health": clone(DEFAULT_HEALTH),
  // 手机网关（第二窗口「她的房间」）：默认关；port 3199；公网对端固定 403。
  "mobile": clone(DEFAULT_MOBILE),
  // 角色之家：记忆、内心、计划、整理层。多数值在 bridge.js 归一函数里兜底。
  "characterHome": {
    "enabled": true,
    "memoryEnabled": true,
    "legacyMemoryCard": false,
    "shortTermHours": 48,
    "shortTermMaxEvents": 200,
    "emotionBaseline": 300,
    "autoRefreshDays": 30,
    // 三档规划上限（short/medium/long）。
    "planCaps": { ...DEFAULT_PLAN_CAPS },
    // 规划闹钟：到点只提醒，不发消息。
    "planAlarms": { ...DEFAULT_PLAN_ALARM_CONFIG },
    // 心念置顶槽位与 token 上限。
    "thoughts": { pinSlots: THOUGHT_LIMITS.defaultPinSlots, maxTokens: THOUGHT_LIMITS.defaultMaxTokens },
    "skills": {
      "programsEnabled": false,
    },
    // 记忆页显示/合并参数（只影响界面与短时流水）。
    "memoryUi": {
      "consoleMessages": 80,
      "consoleStream": false,
      "consoleReplay": true,
      "transientLines": 40,
      "transientSpeed": 2,
      "shortGapMinutes": 30,
      "shortMaxRounds": 40,
      "shortCompact": true,
      "longMaxEntries": 80,
      "criticalMaxEntries": 120,
    },
    // 各段记忆注入上限（字）。
    "inject": {
      "shortTermChars": 1500,
      "longTermChars": 1200,
      "criticalChars": 600,
      "skillsIndexChars": 900,
      "innerChars": 800,
    },
    // 记忆清晰度/容量/摘要预算。
    "memory": {
      "digestEnabled": true,
      "shortDecayDays": 1,
      "longDecayDays": 7,
      "shortSessionCapChars": DEFAULT_SHORT_SESSION_CAP_CHARS,
      "longCharacterCapChars": DEFAULT_LONG_CHARACTER_CAP_CHARS,
      "shortInjectChars": 30000,
      "longInjectChars": 10000,
      "longCatalogChars": 7000,
      "longRecallChars": 3000,
      "longRecallEntryChars": 800,
      "criticalInjectChars": 10000,
      "previewChars": 300,
      "autoRecall": true,
      "maxRecallEntries": 3,
      // P62-R8：主动回忆（相关旧事）。只在相关时给 1–3 行指针；向量默认关，失败/超时退词法。
      "recall": {
        "enabled": true,
        "maxItems": 3,
        "minScore": 4,
        "budgetChars": 300,
        "vector": {
          "enabled": false,
          "timeoutMs": 800,
        },
      },
      "forgetClarity": 3,
      "restoreClarity": 8,
      "digestMaxChars": 50000,
    },
    // 整理层草稿管道（每周一次，本地模型出草稿、主循环审）。
    "memoryConsolidation": { ...CONSOLIDATION_DEFAULTS },
  },
  // 提示词门禁总闸：默认关（P5 先靠提示词工程验证）。
  "promptGate": {
    "enabled": false,
  },
  // 五子系统开关与运行参数：默认全关，升级不自动打开（`enabled`/`mode` 两套口径见 docs/SUBSYSTEMS.md）。
  "subsystems": clone(DEFAULT_SUBSYSTEMS_CONFIG),
  // 内核开关：常驻主循环 / QQ steer / 脊梁 / 按需启停；默认按 P45-R3~R5 打开。
  "kernel": clone(DEFAULT_KERNEL_CONFIG),
  // 音乐页：默认开；dataRoot 空 = <数据根>/music；识曲 key 只存环境变量引用名。
  "music": clone(DEFAULT_MUSIC),
  // B站 桥接：记忆同步 / 动态轮询 / 定时分享；空 groups = 不额外筛选。
  "biliBridge": {
    "enabled": true,
    "memory": {
      "enabled": true,
      "refreshIntervalMs": 600000,
    },
    "dynamics": {
      "enabled": true,
      "pollIntervalMs": 180000,
      "groups": [],
    },
    "share": {
      "enabled": true,
      "times": ["07:00", "11:00", "13:00", "15:00", "17:00", "19:00", "21:00", "23:00"],
      "groups": [],
      "gapMs": 4000,
      "card": true,
      "cardMode": "text",
    },
  },
  // SnowLuma QQ 通道地址与启动方式；accessToken 留空 = 通道不鉴权。
  "snowluma": {
    "wsUrl": "ws://127.0.0.1:3001",
    "httpUrl": "http://127.0.0.1:3000",
    "accessToken": "",
    "followDiscoveredEndpoint": true,
    "silenceWarnMs": 600000,
    "launcherPath": "",
    "launchScript": "",
    "allowLaunch": false,
    "homeDir": "",
    "downloadUrl": "https://github.com/SnowLuma/SnowLuma/releases/latest",
  },
  // 主人 QQ 号（空 = 未配置，白名单/黑名单仍生效）。
  "ownerQQ": null,
  // 管理员身份（QQ ⇄ B站 同一个人）；全空时从 ownerQQ 推导。
  "admin": {
    "qq": "",
    "biliMid": "",
    "biliName": "",
    "displayName": "",
    "gentle": false,
  },
  // 会话工作目录；空 = 每个会话在 state/agents/<key> 下建独立目录。
  "sessionCwd": "",
  // DSH agent preset；旧值 qq-chat 加载时仍映射到 qq-chat-v2（兼容旧配置）。
  "agentPreset": "qq-chat-v2",
  // DSH 工作区标题。
  "workspaceTitle": "GENZAI-QQ",
  // 白名单（QQ 号字符串数组）；空 + allowAllWhenEmpty=false = 谁都不放行。
  "allow": {
    "private": [],
    "groups": [],
  },
  // 黑名单：用户 / 私聊会话 / 群会话三层。
  "deny": {
    "users": [],
    "private": [],
    "groups": [],
  },
  "allowAllWhenEmpty": false,
  // 收到消息的自动回复；空串 = 关闭。P55-R3 删除旧 chat/reserved 分支后已无发送路径，
  // 出厂默认保持关闭（schema/示例同口径）；旧配置里显式写过的字符串仍原样保留。
  "ackMessage": "",
  "sendDelayMs": 300,
  "questionTimeoutMs": 300000,
  "consolePort": 3100,
  "consoleToken": "",
  // 价目表覆盖样例；删掉或留空 = 用 src/model-prices.js 的官方默认价。
  "pricing": {
    "models": {
      "my-relay-model": {
        "label": "我的中转模型",
        "off": {
          "cacheHit": 0.5,
          "cacheMiss": 3,
          "output": 9,
        },
      },
    },
    // P62-R7：峰谷（错峰计价）配置，和价目表分开。默认是 DeepSeek 官方口径
    // （北京时间工作日 09:00–12:00、14:00–18:00 高峰，其余空闲半价）。
    // 规则/判定在 src/pricing-window.js；节假日只能在这里维护（默认空 = 只按工作日窗口算）。
    "peak": {
      // 用哪家 provider 的规则；目前只有 deepseek 有内置规则。
      "provider": "deepseek",
      // 手动覆盖：'peak' 强制高峰 / 'offpeak' 强制空闲半价 / 空 = 自动。
      "override": "",
      // 其他 provider 的高峰窗口：[{start:'09:00',end:'12:00'}] 或 ['09:00-12:00']；空 = 用 provider 内置规则。
      "peakWindows": [],
      // 法定节假日（YYYY-MM-DD）；列在这里的日期整天算空闲半价。
      "holidays": [],
    },
  },
  // 安全相关开关。
  "security": {
    "interceptNotify": true,
  },
  // 鱼群保护：多个同类 bot 同群时防集体刷屏（管「鱼多不多」）。
  "fishGuard": clone(DEFAULT_QQ_FISH_GUARD),
  // 二代仿真：唤醒 / 发送 / 防爆破 / 表情 / 语音 / 交付 / 上下文 / 历史。
  "socialV2": {
    "enabled": true,
    "ignoreSpamCommands": true,
    "continuationPrompt": true,
    "promiseGuard": true,
    "autoReplyCheckMs": 30000,
    "agentPreset": "qq-chat-v2",
    "provideRecommendations": true,
    // 工具开关；缺省由 config-io 按本树补默认。
    "tools": {
      "getPrompt": true,
      "getSnapshot": true,
      "getUnread": true,
      "getRecent": true,
      "socialState": true,
      "sendGroup": true,
      "sendPrivate": true,
      "reply": true,
      "sendBurst": true,
      "sendMessage": true,
      "waitMessages": true,
      "feedback": true,
      "getMyRecent": true,
      "getMessageDetail": true,
      "getActiveMembers": true,
      "setWakeConfig": true,
      "markRead": true,
      "closeConversation": true,
      "memory": true,
      "characterCard": true,
      "innerState": true,
      "skills": true,
      "deepMemory": true,
      "getImages": true,
      "getForwardMsg": true,
      "sendPoke": true,
      "listStickers": true,
      "getStickerImage": true,
      "sendSticker": true,
      "setStickerRemark": false,
      "stickerNote": true,
      "collectSticker": true,
      "getSelfImage": true,
      "sendVoice": false,
      "sendFile": true,
      "localText": true,
    },
    "localText": {
      "roles": {
        "main": true,
        "work": true,
        "qq": true,
        "bili": true,
      },
    },
    // 潜水/唤醒推荐参数（概率、关键词、静默窗）。
    "wake": {
      "defaultMode": "diving",
      "preSleepWaitEnabled": true,
      "preSleepWaitMs": 300000,
      "ownerHotWindowMs": 180000,
      "recommendedDefaultInfinite": true,
      "sleepMinMs": 60000,
      "sleepMaxMs": 0,
      "recommendedSleepMinMs": 300000,
      "recommendedSleepMaxMs": 7200000,
      "recommendedProbability": 0.05,
      "recommendedKeywords": ["小鲸鱼", "DeepSeek", "deepseek", "DS", "D老师", "d老师", "D指导", "d指导", "D师傅", "d师傅", "深度求索", "大肥鱼", "鲸鱼", "DeepSeek V3", "DeepSeek R1", "R1"],
      "recommendedAtMention": true,
      "recommendedNameMention": true,
      "recommendedQuestion": true,
      "recommendedPoke": true,
      "recommendedHint": "如果你要潜水，推荐先调用 qq_wait_for_messages(timeoutMs=300000) 完成一次沉睡前观察：5 分钟内没人说话就可以设置下一次唤醒并沉睡；若期间有人发新消息，先查看 newMessages，判断不需要你参与可直接沉睡，若参与了则下次想睡需再等观察窗口。潜水时长推荐 5~120 分钟，普通消息概率 0.05；@/名字/关键词/提问唤醒建议保持开启。需要等特定某人/某几人时，可额外设置 triggers.speakerIds。",
      "batchWindowMs": 8000,
      "maxWakePerMinute": 1,
      "maxWakePerHour": 12,
      "noActionLimit": 3,
      "backlogMaxSessions": 3,
      "maxWakeConfigReminders": 2,
    },
    // 对话收尾判断参数；收不收仍由模型调工具决定。
    "closure": { ...DEFAULT_CLOSURE_CONFIG },
    // 发送节奏与单条上限。
    "send": {
      "burstEnabled": true,
      "burstMaxMessages": 8,
      "burstIntervalMinMs": 1000,
      "burstIntervalMaxMs": 3000,
      "longGapProbability": 0.2,
      "longGapMinMs": 5000,
      "longGapMaxMs": 10000,
      "maxSendPerMinute": 8,
      "maxSendPerHour": 60,
      "maxMessageChars": 500,
      "maxGapMs": 10000,
      "gapBaseMs": 800,
      "gapPerCharMs": 20,
      // P74-S5 R15：统一发送节奏（第一条短停顿；条间按前一条有效字数×每字耗时 + 抖动，限制 1.2–15s；媒体固定短停顿）。enabled=false 回退旧 burst 间隔。
      "pacing": {
        "enabled": true,
        "firstDelayMs": 800,
        "gapBaseMs": 800,
        "perCharMinMs": 80,
        "perCharMaxMs": 150,
        "jitterMinMs": 0,
        "jitterMaxMs": 0,
        "gapMinMs": 1200,
        "gapMaxMs": 15000,
        "mediaDelayMs": 600,
      },
      "recommendedHint": "普通闲聊建议一次 1~3 条，条间 1~3 秒；讲故事/回忆可以 5~10 秒间隔；不要连续刷屏。",
    },
    // Token 防爆破：唤醒次数 / 间隔 / 花费上限。
    "tokenGuard": { ...DEFAULT_TOKEN_GUARD },
    "turnGuard": { ...DEFAULT_TURN_GUARD },
    // wait 等待默认值与上下限（P74-S5：默认/上限 = 连续静默 5 分钟；角色可用 timeoutMs 选更短）。
    "wait": {
      "defaultMs": 300000,
      "minMs": 1000,
      "maxMs": 300000,
      "defaultQuietMs": 8000,
      "minQuietAfterNewMs": 10000,
      "maxBatchMessages": 20,
      "maxBatchChars": 4000,
    },
    // 表情包体系：同步/列表/提示/匹配/收藏。
    "sticker": {
      "enabled": true,
      "syncTtlMs": 60000,
      "maxListCount": 100,
      "includeInPrompt": true,
      "promptMaxStickers": 8,
      "match": {
        "topK": 2,
        "minScore": 0.34,
      },
      "collect": {
        "enabled": true,
        "maxPerMinute": 2,
        "maxPerHour": 10,
        "maxRemarkChars": 20,
      },
    },
    // 图片能力：auto=查 DSH 模型目录；true/false=操作者强制。
    "vision": {
      "imageInput": "auto",
    },
    // 语音发送与 TTS；默认关（需要先准备语音库）。
    "voice": {
      "enabled": false,
      "dir": "audio",
      "maxSeconds": 300,
      "maxBytes": 20971520,
      "maxPerMinute": 2,
      "maxPerHour": 10,
      "allowAbsolutePath": false,
      "defaultVolume": 1,
      "loudness": "normal",
      "ffmpegPath": "",
      "autoReadback": true,
      "tts": {
        "enabled": false,
        "baseUrl": "http://127.0.0.1:8765",
        "timeoutMs": 60000,
        "maxChars": 120,
        "character": "",
        "route": "local",
        "endpoints": {
          "local": "http://127.0.0.1:8765",
          "cloud": "http://127.0.0.1:8767",
        },
      },
      "trigger": {
        "who": "owner",
        "groups": [],
        "members": [],
      },
    },
    // 成品交付：图片/视频/文件大小与频率、留存。
    "delivery": { ...DEFAULT_DELIVERY },
    // 反馈工具长度与 owner 通知。
    "feedback": {
      "maxLength": 500,
      "notifyOwnerOnError": false,
    },
    // 唤醒快照条数/窗口/字符上限。
    "context": {
      "recentLimit": 100,
      "unreadLimit": 30,
      "contextWindow": 20,
      "inlineWakeMessages": true,
      "wakeMessageLimit": 12,
      "wakeRecentLimit": 4,
      "wakeMaxChars": 6000,
      "wakeFoldOld": true,
    },
    // 上线补历史消息（掉线期间错过的白名单会话）。
    "history": { ...DEFAULT_HISTORY_CATCHUP },
    "initialPromptMaxChars": 2000,
    // 图片/表情数量与体积上限。
    "media": {
      "maxBytes": 8388608,
      "maxPixels": 64000000,
      "maxCount": 5,
    },
  },
  // 联网搜索；apiKey 留空 = 读 apiKeyEnv 指定的环境变量；baseURL 空 = 用内置地址。
  "webSearch": {
    "provider": "auto",
    "apiKey": "",
    "apiKeyEnv": "DEEPSEEK_API_KEY",
    "baseURL": "",
    "apiSearchURL": "",
    "model": "deepseek-v4-flash",
    "maxUses": 5,
    "maxTokens": 4096,
    "maxResults": 8,
    "timeoutMs": 35000,
  },
  // 语音包目录；空 = <repo>/state/voice-packs。
  "voicePacks": {
    "dir": "",
  },
  // 微信桥接策略块（P73-S1 草案）：三名单、群聊触发、分条/限频、小助手、朋友圈、语音、表情。
  // 子系统开关 subsystems.wechat 由 S2 接入；这里的默认值真源是 src/wechat/config.js 的 DEFAULT_WECHAT_CONFIG。
  "wechat": clone(DEFAULT_WECHAT_CONFIG),
});

/** 供生成器/文档用的段来源：path → 代码真源。 */
export const DEFAULT_PATHS = Object.freeze([
  Object.freeze({ path: "health", source: "clone(DEFAULT_HEALTH)" }),
  Object.freeze({ path: "mobile", source: "clone(DEFAULT_MOBILE)" }),
  Object.freeze({ path: "music", source: "clone(DEFAULT_MUSIC)" }),
  Object.freeze({ path: "subsystems", source: "clone(DEFAULT_SUBSYSTEMS_CONFIG)" }),
  Object.freeze({ path: "wechat", source: "clone(DEFAULT_WECHAT_CONFIG)" }),
  Object.freeze({ path: "kernel", source: "clone(DEFAULT_KERNEL_CONFIG)" }),
  Object.freeze({ path: "fishGuard", source: "clone(DEFAULT_QQ_FISH_GUARD)" }),
  Object.freeze({ path: "characterHome.planCaps", source: "{ ...DEFAULT_PLAN_CAPS }" }),
  Object.freeze({ path: "characterHome.planAlarms", source: "{ ...DEFAULT_PLAN_ALARM_CONFIG }" }),
  Object.freeze({ path: "characterHome.thoughts", source: "{ pinSlots: THOUGHT_LIMITS.defaultPinSlots, maxTokens: THOUGHT_LIMITS.defaultMaxTokens }" }),
  Object.freeze({ path: "characterHome.memoryConsolidation", source: "{ ...CONSOLIDATION_DEFAULTS }" }),
  Object.freeze({ path: "characterHome.memory.shortSessionCapChars", source: "DEFAULT_SHORT_SESSION_CAP_CHARS" }),
  Object.freeze({ path: "characterHome.memory.longCharacterCapChars", source: "DEFAULT_LONG_CHARACTER_CAP_CHARS" }),
  Object.freeze({ path: "socialV2.closure", source: "{ ...DEFAULT_CLOSURE_CONFIG }" }),
  Object.freeze({ path: "socialV2.tokenGuard", source: "{ ...DEFAULT_TOKEN_GUARD }" }),
  Object.freeze({ path: "socialV2.turnGuard", source: "{ ...DEFAULT_TURN_GUARD }" }),
  Object.freeze({ path: "socialV2.delivery", source: "{ ...DEFAULT_DELIVERY }" }),
  Object.freeze({ path: "socialV2.history", source: "{ ...DEFAULT_HISTORY_CATCHUP }" }),
  Object.freeze({ path: 'dsh', source: 'src/config-defaults.js（运行时 loadConfig 直接引用本树）' }),
  Object.freeze({ path: 'snowluma', source: 'src/config-defaults.js（运行时 loadConfig 直接引用本树）' }),
  Object.freeze({ path: 'socialV2', source: 'src/config-defaults.js（运行时 loadConfig 直接引用本树；tools/wait/sticker 等子块同源）' }),
  Object.freeze({ path: 'webSearch', source: 'src/config-defaults.js（src/web-search.js 内置默认，空 = 用内置）' }),
  Object.freeze({ path: 'pricing', source: 'src/config-defaults.js（models 是样例价目表、非运行时默认；peak 是峰谷运行时默认，判定在 src/pricing-window.js）' }),
]);

/** 只读默认值快照：每次返回新对象，调用方改不到源数据。 */
export function readDefaultConfig() {
  return clone(DEFAULT_CONFIG);
}
