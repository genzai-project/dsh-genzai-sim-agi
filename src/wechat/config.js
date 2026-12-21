/**
 * @file src/wechat/config.js
 * @role P73-S1：桥接配置顶层 `wechat` 块的出厂默认值 + 归一（纯函数、不读环境变量/不写文件）
 * @exports DEFAULT_WECHAT_CONFIG, normalizeWechatConfig
 * @note 默认值逐条对应主人拍板的 §1：只服务主人和白名单、群里只在被 @/叫名字/引用时醒、
 *       自由插话默认关（开时 6% / 30 秒冷却 / 每分钟最多 10 条）、后台优先、分条、
 *       朋友圈自动三项与发布全关且每日上限保守（3/2/1）、语音 ASR/TTS 默认关、
 *       表情语义选图默认开、自动收藏默认关。
 * @note 这个对象是 `wechat` 块唯一真源：`src/config-defaults.js` 把它并进出厂默认树，
 *       `config.example.json` 由生成器产出；S2 再把 `subsystems.wechat.enabled` 接进子系统表。
 * @note 归一策略（脏值不抛错、不崩桥接）：
 *       · 布尔只认真正的 true/false，别的一律回默认（避免 "false" 字符串被当 true）；
 *       · 数字接受有限数字或数字字符串，NaN/Infinity/非数字回默认，越界夹到边界，整数字段四舍五入；
 *       · id 名单接受数组或逗号/空白分隔字符串，去空白、去重、丢掉不能进会话键的脏项；
 *       · 名字名单保留内部空格，只按逗号/分号/换行拆，去掉前导 @；
 *       · 未知键全部丢弃（返回固定形状），调用方拿到的永远是完整配置。
 */
import { isValidWechatSegment } from './key.js';
import { DEFAULT_WECHAT_FISH_GUARD, normalizeWechatFishGuard } from './same-protection.js';

/** 名单条数上限：再大就说明配置写错了；防止一份脏配置把每次判定拖慢。 */
const MAX_LIST_ITEMS = 1000;
const MAX_NAMES = 64;
const MAX_NAME_CHARS = 64;

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * `wechat` 块出厂默认值（冻结）。
 * 字段取值理由见各段注释；完整默认值表另见 `_work/P73/CONTRACT.md`。
 */
export const DEFAULT_WECHAT_CONFIG = deepFreeze({
  // 管理员 = 主人自己的微信 id（支持多管理员）；在她这里，管理员私聊始终允许，但黑名单优先。
  // 注：下面故意用带引号的键名——既固定契约字段名，也让 check-config-keys 的「引号读点」能识别每个 wechat.* 叶子。
  'admin': [],
  // P74-R4：单一主人身份（仅主人本人的私聊可按需直查记忆）。留空时只有 admin 恰好 1 条才迁移认定为主人；
  // 0 条或多条管理员且没显式 ownerId → 无法确定主人 → 按普通人处理（fail-closed，不自动提权）。
  'ownerId': '',
  // 白名单：好友/联系人 id + 群 id；管理员不受私聊白名单限制，群聊仍须群在白名单里。
  'allow': {
    'private': [],
    'groups': [],
  },
  // 黑名单：用户 id；入站与发送侧都最先生效（管理员被列进来也照样拦）。
  'deny': {
    'users': [],
  },
  'group': {
    // true = 群里只被直接点名（@ / 叫名字或别名 / 引用她的消息）才醒；false = 白名单群消息都醒。
    'requireAt': true,
    // 她自己的微信昵称/群昵称；aliases 是群友叫她的别的称呼；匹配时合并。
    'names': [],
    'aliases': [],
    // 自由插话：默认关；开时每条群消息 6% 概率，且受 30 秒冷却与每分钟 10 条上限约束。
    'freeChat': {
      'enabled': false,
      'chance': 0.06,
      'cooldownSec': 30,
      'maxRepliesPerMinute': 10,
    },
  },
  'send': {
    // 默认先试后台窗口消息；兜底通道与是否碰前台如实回报。
    'backgroundFirst': true,
    // 默认把回复拆成短消息：显式 bubbles[] 优先，否则按句/长度自动拆。
    'splitReplies': true,
    'maxBubbles': 4,
    'maxCharsPerBubble': 180,
    'minIntervalMs': 800,
    'maxIntervalMs': 2200,
    // P74-S9 R29：微信草稿占位（"正在输入"实验）默认关。只有主人显式改为 true 才在纯文字首条气泡上尝试：
    // 先把真实待发正文放进当前会话输入框，保持按统一节奏估算的 holdMs（夹在 minHoldMs..maxHoldMs，上限 15s），
    // 再逐字回读/只按一次回车。关闭时发送路径、时序、返回与旧版完全一致；不通过 R30 真机验证就一直保持关。
    'typingDraft': {
      'enabled': false,
      'minHoldMs': 800,
      'maxHoldMs': 15000,
    },
    // 每个会话每分钟最多 6 条、全局每分钟最多 20 条（含分条后的每一条）。
    'perChatPerMinute': 6,
    'globalPerMinute': 20,
    // 小助手离线/失败的 outbox：最多重试 3 次，指数退避基数 2s，超过 10 分钟不再重发。
    'outbox': {
      'maxAttempts': 3,
      'retryBaseMs': 2000,
      'maxAgeMs': 600000,
    },
  },
  'helper': {
    // 桥接托管小助手：默认随微信子系统自动拉起；python 路径可由用户改成绝对路径。
    'autoStart': true,
    'pythonPath': 'python',
    'startTimeoutMs': 15000,
    'healthIntervalMs': 10000,
    'healthTimeoutMs': 1500,
    'restartBackoffMs': 3000,
    'maxRestarts': 3,
  },
  'moments': {
    // 读朋友圈与手动互动默认开（手动动作仍由主人在对话里逐次发起）；发布与所有自动动作默认关。
    'read': true,
    'manualLike': true,
    'manualComment': true,
    'manualPublish': false,
    // 发布总闸：与 manualPublish 同时为 true 才允许手动发布；autoPublish 也受它约束。
    'publish': {
      'enabled': false,
    },
    'autoLike': { 'enabled': false, 'maxPerDay': 3 },
    'autoComment': { 'enabled': false, 'maxPerDay': 2 },
    'autoPublish': { 'enabled': false, 'maxPerDay': 1 },
  },
  'voice': {
    // 语音识别与语音回复默认都关；provider/model/keyRef 留空表示未配置，key 本体不进配置。
    'asr': { 'enabled': false, 'provider': '', 'model': '', 'keyRef': '' },
    'tts': { 'enabled': false, 'provider': '', 'model': '', 'voice': '', 'keyRef': '' },
  },
  'stickers': {
    // 按意思选图是核心体验，默认开；自动收藏收到的表情默认关（工具手动收藏仍可用）。
    'semantic': true,
    'autoCollect': false,
  },
  // P77-S5：微信群同类保护（默认关闭；关闭时运行时零行为变化）。字段默认值唯一真源在 same-protection.js。
  'fishGuard': DEFAULT_WECHAT_FISH_GUARD,
});

/** 布尔归一：只认真正的 boolean；缺失/脏值回默认。 */
function toBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** 数字归一：有限数字或数字字符串；越界夹紧；整数字段取整；脏值回默认。 */
function toNumber(value, { fallback, min, max, integer = false }) {
  let n = NaN;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  let out = integer ? Math.round(n) : n;
  if (out < min) out = min;
  if (out > max) out = max;
  if (Object.is(out, -0)) out = 0;
  return out;
}

/** 字符串归一：非字符串回默认；trim；超长截断。 */
function toText(value, fallback, maxChars) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  if (!text) return fallback;
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/** 可选字符串（provider/model 等）：非字符串回默认（通常是空串）；trim；超长截断；空串保留。 */
function toOptionalText(value, fallback, maxChars) {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

/**
 * 归一名单（管理员/白名单/黑名单）：只保留能进会话键的 id；去重、保序、限量。
 * 返回新数组，不修改入参。
 */
export function normalizeWechatIdList(value) {
  let items = [];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[\s,，;；]+/);
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const id = String(raw).trim();
    if (!isValidWechatSegment(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_LIST_ITEMS) break;
  }
  return out;
}

/** R4：显式主人 id 只接受唯一一个合法微信 id；多个/非法/空 → 空串（fail-closed）。 */
function normalizeWechatOwnerId(value) {
  if (typeof value !== 'string' && !Array.isArray(value)) return '';
  const list = normalizeWechatIdList(value);
  return list.length === 1 ? list[0] : '';
}

/** 名字/别名归一：保留内部空格（群昵称可能有空格），只按逗号/分号/换行拆；去掉前导 @。 */
export function normalizeWechatNameList(value) {
  let items = [];
  if (Array.isArray(value)) items = value;
  else if (typeof value === 'string') items = value.split(/[,，;；\r\n]+/);
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    let name = String(raw).trim().replace(/^@+/, '').trim();
    if (!name) continue;
    if (name.length > MAX_NAME_CHARS) name = name.slice(0, MAX_NAME_CHARS);
    // 匹配时忽略空白/大小写，所以去重也按同一口径，避免「小 助手」和「小助手」重复占位。
    const key = name.normalize('NFKC').replace(/[\s\u200b-\u200d\ufeff]+/g, '').toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_NAMES) break;
  }
  return out;
}

/**
 * 把任意来源的 `wechat` 块归一成完整、可用的配置（固定形状，未知键丢弃）。
 * 入参不是对象也返回一份完整默认值。
 */
export function normalizeWechatConfig(raw) {
  const D = DEFAULT_WECHAT_CONFIG;
  const src = isPlainObject(raw) ? raw : {};
  const srcAllow = isPlainObject(src.allow) ? src.allow : {};
  const srcDeny = isPlainObject(src.deny) ? src.deny : {};
  const srcGroup = isPlainObject(src.group) ? src.group : {};
  const srcFree = isPlainObject(srcGroup.freeChat) ? srcGroup.freeChat : {};
  const srcSend = isPlainObject(src.send) ? src.send : {};
  const srcOutbox = isPlainObject(srcSend.outbox) ? srcSend.outbox : {};
  const srcTypingDraft = isPlainObject(srcSend.typingDraft) ? srcSend.typingDraft : {};
  const srcHelper = isPlainObject(src.helper) ? src.helper : {};
  const srcMoments = isPlainObject(src.moments) ? src.moments : {};
  const srcPublish = isPlainObject(srcMoments.publish) ? srcMoments.publish : {};
  const srcAutoLike = isPlainObject(srcMoments.autoLike) ? srcMoments.autoLike : {};
  const srcAutoComment = isPlainObject(srcMoments.autoComment) ? srcMoments.autoComment : {};
  const srcAutoPublish = isPlainObject(srcMoments.autoPublish) ? srcMoments.autoPublish : {};
  const srcVoice = isPlainObject(src.voice) ? src.voice : {};
  const srcAsr = isPlainObject(srcVoice.asr) ? srcVoice.asr : {};
  const srcTts = isPlainObject(srcVoice.tts) ? srcVoice.tts : {};
  const srcStickers = isPlainObject(src.stickers) ? src.stickers : {};
  const srcFishGuard = isPlainObject(src.fishGuard) ? src.fishGuard : {};

  const minIntervalMs = toNumber(srcSend.minIntervalMs, { fallback: D.send.minIntervalMs, min: 0, max: 60000, integer: true });
  let maxIntervalMs = toNumber(srcSend.maxIntervalMs, { fallback: D.send.maxIntervalMs, min: 0, max: 60000, integer: true });
  // 间隔上限不能小于下限：脏配置写反时把上限抬到下限，避免调用方算出负数延迟。
  if (maxIntervalMs < minIntervalMs) maxIntervalMs = minIntervalMs;
  // R29 草稿占位保持时长：夹在 200..15000ms（与 protocol/helper 的 holdMs 校验同口径）；
  // min > max 的脏配置把 min 收到 max，保证区间永不反转。
  const draftMaxHoldMs = toNumber(srcTypingDraft.maxHoldMs, { fallback: D.send.typingDraft.maxHoldMs, min: 200, max: 15000, integer: true });
  const draftMinHoldMs = Math.min(
    toNumber(srcTypingDraft.minHoldMs, { fallback: D.send.typingDraft.minHoldMs, min: 200, max: 15000, integer: true }),
    draftMaxHoldMs,
  );

  return {
    admin: normalizeWechatIdList(src.admin),
    ownerId: normalizeWechatOwnerId(src.ownerId),
    allow: {
      private: normalizeWechatIdList(srcAllow.private),
      groups: normalizeWechatIdList(srcAllow.groups),
    },
    deny: {
      users: normalizeWechatIdList(srcDeny.users),
    },
    group: {
      requireAt: toBool(srcGroup.requireAt, D.group.requireAt),
      names: normalizeWechatNameList(srcGroup.names),
      aliases: normalizeWechatNameList(srcGroup.aliases),
      freeChat: {
        enabled: toBool(srcFree.enabled, D.group.freeChat.enabled),
        chance: toNumber(srcFree.chance, { fallback: D.group.freeChat.chance, min: 0, max: 1 }),
        cooldownSec: toNumber(srcFree.cooldownSec, { fallback: D.group.freeChat.cooldownSec, min: 0, max: 3600, integer: true }),
        maxRepliesPerMinute: toNumber(srcFree.maxRepliesPerMinute, {
          fallback: D.group.freeChat.maxRepliesPerMinute, min: 1, max: 600, integer: true,
        }),
      },
    },
    send: {
      backgroundFirst: toBool(srcSend.backgroundFirst, D.send.backgroundFirst),
      splitReplies: toBool(srcSend.splitReplies, D.send.splitReplies),
      maxBubbles: toNumber(srcSend.maxBubbles, { fallback: D.send.maxBubbles, min: 1, max: 10, integer: true }),
      maxCharsPerBubble: toNumber(srcSend.maxCharsPerBubble, {
        fallback: D.send.maxCharsPerBubble, min: 1, max: 2000, integer: true,
      }),
      minIntervalMs,
      maxIntervalMs,
      typingDraft: {
        enabled: toBool(srcTypingDraft.enabled, D.send.typingDraft.enabled),
        minHoldMs: draftMinHoldMs,
        maxHoldMs: draftMaxHoldMs,
      },
      perChatPerMinute: toNumber(srcSend.perChatPerMinute, {
        fallback: D.send.perChatPerMinute, min: 1, max: 600, integer: true,
      }),
      globalPerMinute: toNumber(srcSend.globalPerMinute, {
        fallback: D.send.globalPerMinute, min: 1, max: 1000, integer: true,
      }),
      outbox: {
        maxAttempts: toNumber(srcOutbox.maxAttempts, { fallback: D.send.outbox.maxAttempts, min: 1, max: 10, integer: true }),
        retryBaseMs: toNumber(srcOutbox.retryBaseMs, { fallback: D.send.outbox.retryBaseMs, min: 100, max: 600000, integer: true }),
        maxAgeMs: toNumber(srcOutbox.maxAgeMs, { fallback: D.send.outbox.maxAgeMs, min: 1000, max: 86400000, integer: true }),
      },
    },
    helper: {
      autoStart: toBool(srcHelper.autoStart, D.helper.autoStart),
      pythonPath: toText(srcHelper.pythonPath, D.helper.pythonPath, 512),
      startTimeoutMs: toNumber(srcHelper.startTimeoutMs, { fallback: D.helper.startTimeoutMs, min: 1000, max: 120000, integer: true }),
      healthIntervalMs: toNumber(srcHelper.healthIntervalMs, {
        fallback: D.helper.healthIntervalMs, min: 1000, max: 300000, integer: true,
      }),
      healthTimeoutMs: toNumber(srcHelper.healthTimeoutMs, {
        fallback: D.helper.healthTimeoutMs, min: 100, max: 60000, integer: true,
      }),
      restartBackoffMs: toNumber(srcHelper.restartBackoffMs, {
        fallback: D.helper.restartBackoffMs, min: 500, max: 300000, integer: true,
      }),
      maxRestarts: toNumber(srcHelper.maxRestarts, { fallback: D.helper.maxRestarts, min: 0, max: 20, integer: true }),
    },
    moments: {
      read: toBool(srcMoments.read, D.moments.read),
      manualLike: toBool(srcMoments.manualLike, D.moments.manualLike),
      manualComment: toBool(srcMoments.manualComment, D.moments.manualComment),
      manualPublish: toBool(srcMoments.manualPublish, D.moments.manualPublish),
      publish: {
        enabled: toBool(srcPublish.enabled, D.moments.publish.enabled),
      },
      autoLike: {
        enabled: toBool(srcAutoLike.enabled, D.moments.autoLike.enabled),
        maxPerDay: toNumber(srcAutoLike.maxPerDay, { fallback: D.moments.autoLike.maxPerDay, min: 0, max: 100, integer: true }),
      },
      autoComment: {
        enabled: toBool(srcAutoComment.enabled, D.moments.autoComment.enabled),
        maxPerDay: toNumber(srcAutoComment.maxPerDay, { fallback: D.moments.autoComment.maxPerDay, min: 0, max: 100, integer: true }),
      },
      autoPublish: {
        enabled: toBool(srcAutoPublish.enabled, D.moments.autoPublish.enabled),
        maxPerDay: toNumber(srcAutoPublish.maxPerDay, { fallback: D.moments.autoPublish.maxPerDay, min: 0, max: 100, integer: true }),
      },
    },
    voice: {
      asr: {
        enabled: toBool(srcAsr.enabled, D.voice.asr.enabled),
        provider: toOptionalText(srcAsr.provider, D.voice.asr.provider, 64),
        model: toOptionalText(srcAsr.model, D.voice.asr.model, 128),
        keyRef: toOptionalText(srcAsr.keyRef, D.voice.asr.keyRef, 128),
      },
      tts: {
        enabled: toBool(srcTts.enabled, D.voice.tts.enabled),
        provider: toOptionalText(srcTts.provider, D.voice.tts.provider, 64),
        model: toOptionalText(srcTts.model, D.voice.tts.model, 128),
        voice: toOptionalText(srcTts.voice, D.voice.tts.voice, 128),
        keyRef: toOptionalText(srcTts.keyRef, D.voice.tts.keyRef, 128),
      },
    },
    stickers: {
      semantic: toBool(srcStickers.semantic, D.stickers.semantic),
      autoCollect: toBool(srcStickers.autoCollect, D.stickers.autoCollect),
    },
    fishGuard: normalizeWechatFishGuard(srcFishGuard),
  };
}
