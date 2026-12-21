/**
 * @file src/bridge/wechat/tool-service.js
 * @role P73-S4：微信工具服务层（会话令牌校验 → 三名单/账号硬闸 → 敏感/分条 → 限频/outbox → helper → 审计）
 * @exports WECHAT_CORE_TOOL_NAMES, createWechatToolService
 * @note 本模块不依赖 bridge.js 的全局状态，S5 可直接 createWechatToolService({dataRoot, getWechatConfig, ...})；
 *       所有发送共用同一把进程内串行锁（不同会话也串行，保守但简单）和同一份内存限频器。
 *       自动重试只针对「WECHAT_HELPER_NOT_RUNNING（未连到 helper/状态缺失，helper 从未见过该 clientMsgId）」；
 *       helper 返回的任何失败结果（包括明确未发出的版本/账号/登录/前台拒绝等）都是终态 failed，不自动用旧 id 重试
 *       （S3 幂等表会把旧 id 重放为旧失败）；要重发必须由调用方发起新发送、生成新 clientMsgId。
 *       WECHAT_SEND_UNKNOWN / 超时 / 响应畸形 / 发送中异常 → unknown，永不自动重发，先只读对账。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataPaths } from '../../data-home.js';
import { normalizeWechatConfig } from '../../wechat/config.js';
import { parseSessionKey } from '../../wechat/key.js';
import { evaluateWechatAccess, evaluateWechatSendTarget } from '../../wechat/policy.js';
import { splitWechatReply } from '../../wechat/split.js';
import { createWechatLimits } from '../../wechat/limits.js';
import {
  validateSendRequest, isValidClientMsgId, WECHAT_MAX_TEXT_CHARS, makeWechatError,
} from '../../wechat/protocol.js';
import { SENSITIVE_RE } from '../../sensitive.js';
import { createWechatSessionTokenStore } from '../../wechat/session-tokens.js';
import { createWechatHelperClient, WECHAT_HELPER_SEND_TIMEOUT_MS, WECHAT_HELPER_MEDIA_TIMEOUT_MS } from '../../wechat/helper-client.js';
import { createWechatOutbox, WECHAT_OUTBOX_TERMINAL } from './outbox.js';
import { createWechatAudit } from './audit.js';
import { readJsonFile, atomicWriteJsonFile, ensurePrivateDir } from './file-store.js';
import { createWechatMediaStore, WECHAT_MEDIA_LIMITS, WECHAT_IMAGE_EXTS, sniffImageMime } from '../../wechat/media-store.js';
import { createWechatMomentsService, hashMomentId } from './moments.js';
import { transcribeWithAsr, synthesizeWithTts } from '../../wechat/voice.js';
import { planVisionImage, shrinkForVision, VISION_BASE64_MAX } from '../../vision-image.js';
import { computeBubbleDelay, normalizePacingConfig } from '../../pacing.js';

export const WECHAT_CORE_TOOL_NAMES = Object.freeze([
  'wx_status', 'wx_list_chats', 'wx_get_history', 'wx_get_chat_members',
  'wx_reply', 'wx_send_message', 'wx_mark_read',
  // P74-S5（R14）：统一聊天引擎的微信等待工具（桥接长轮询，不花 token；5 分钟连续静默自动结束；可选补发提醒）。
  'wx_wait_for_messages',
]);

/** P73-S6：富媒体 / 语音 / 朋友圈 11 个工具（仍只注册在 wechat scope，统一走 /api/wechat/tool + 会话令牌）。 */
export const WECHAT_RICH_TOOL_NAMES = Object.freeze([
  'wx_get_message_images', 'wx_list_stickers', 'wx_send_sticker', 'wx_collect_sticker', 'wx_send_image',
  'wx_transcribe_voice', 'wx_send_voice',
  'wx_list_moments', 'wx_like_moment', 'wx_comment_moment', 'wx_publish_moment',
]);
export const WECHAT_ALL_TOOL_NAMES = Object.freeze([...WECHAT_CORE_TOOL_NAMES, ...WECHAT_RICH_TOOL_NAMES]);
const PATH_ARG_KEYS = Object.freeze(['filePath', 'path', 'file', 'localPath', 'mediaPath', 'imagePath', 'sourcePath', 'url', 'fileUrl', 'absPath']);

const DEFAULT_ERROR_TEXT = Object.freeze({
  WECHAT_HELPER_NOT_RUNNING: ['微信小助手未启动或无法连接', '在微信页启动小助手（或等待 S5 托管拉起）后重试；不会改用其它通道'],
  WECHAT_NOT_LOGGED_IN: ['微信未登录 ta 的小号', '请主人先登录对应的小号；不会扫码或改用其它账号'],
  WECHAT_VERSION_UNSUPPORTED: ['微信版本不是已验收的 4.2.0.53', '在已验收的微信 4.2.0.53 上运行；版本闸不绕过'],
  WECHAT_ACCOUNT_GUARD_REJECTED: ['当前登录账号不是绑定的小号，已拒绝发送', '确认登录的是 ta 的小号'],
  WECHAT_FOREGROUND_DENIED: ['需要短暂前台通道但被拒绝，未发送', '保持后台优先；是否允许兜底由主人决定'],
  WECHAT_WINDOW_NOT_FOUND: ['找不到微信主窗口，未发送', '保持微信已登录且主窗口可用后重试'],
  WECHAT_SEND_UNKNOWN: ['发送结果未知', '不要重复发送；先用 wx_get_history 只读查询对账确认是否已发出'],
  // P74-S9 R29：草稿占位阶段确定未发出（用户接管/焦点或窗口切换/草稿被改动/输入框已有内容/回读失败/清理未确认）。
  WECHAT_TYPING_DRAFT_INTERRUPTED: ['草稿占位被中断，消息未发送', '稍后再试；若输入框里仍有草稿请手动删除。本次不会自动重试或改用普通发送'],
  WECHAT_SEND_IN_PROGRESS: ['同一 clientMsgId 正在发送中，结果未知', '稍后只读对账；不要换新 id 立即重发'],
  WECHAT_RATE_LIMITED: ['发送过于频繁，已限频', '按 retryAfterMs 等待后再发'],
  WECHAT_HELPER_ERROR: ['微信小助手内部错误', '查看小助手日志与健康状态'],
  WECHAT_TIMEOUT: ['微信小助手响应超时', '稍后重试；发送类先只读对账'],
  WECHAT_FEATURE_DISABLED: ['该能力在当前小助手未开放', '如实告知用户；不要假装已完成'],
  WECHAT_OUTBOX_EXPIRED: ['消息在 outbox 等待超过最大时效，未再发送', '确认是否还需要发送；要发请重新调用工具生成新的发送'],
  WECHAT_BATCH_ABORTED: ['同批前一条气泡未成功，后续气泡未发送', '先处理前一条的失败/未知，再决定是否补发剩余内容'],
  WECHAT_STORAGE_ERROR: ['微信运行态存储失败，未确认发送', '检查数据根目录权限与磁盘空间；不要重复发送未确认消息'],
  WECHAT_ACCOUNT_MISMATCH: ['当前登录账号/目标会话与令牌账号不一致，已拒绝', '确认小助手登录的是令牌对应的小号，且只操作同账号的允许会话'],
  WECHAT_SENSITIVE_BLOCKED: ['内容含本机路径、凭据或敏感信息，已阻止发送', '删除路径/密钥后再发；不会把敏感内容发到微信'],
  WECHAT_MEDIA_NOT_ALLOWED: ['文件不在受管媒体目录内或类型不符，已拒绝发送', '只允许发送受管图片库/表情库/当前会话收到的媒体/TTS 输出目录里的实际文件'],
  WECHAT_MEDIA_TOO_LARGE: ['媒体文件超过大小上限', '换小一点的文件；语音文本缩短后再合成'],
  WECHAT_MEDIA_UNSUPPORTED: ['媒体格式不支持', '只支持常见图片格式；微信原生 .silk 语音转码待 S8 真机验证'],
  WECHAT_VOICE_ASR_DISABLED: ['语音识别默认关闭，未转写', '没开语音识别：在微信页「语音」开启并配置供应商与 keyRef；不会猜内容'],
  WECHAT_VOICE_TTS_DISABLED: ['语音回复默认关闭，未合成也未发送', '需要主人在微信页「语音」开启语音回复并配置可用合成后再用'],
  WECHAT_VOICE_NOT_CONFIGURED: ['语音供应商未配置或不受支持', '在微信页「语音」里配置 provider/model/keyRef'],
  WECHAT_VOICE_KEY_MISSING: ['语音供应商没有可用密钥', '主人配置 keyRef 对应的密钥（环境变量/凭据存储/model-keys.json）；不要把密钥写进 config.json'],
  WECHAT_VOICE_KEY_REJECTED: ['语音供应商拒绝了密钥', '检查 keyRef 对应密钥是否有效以及是否开通了语音能力'],
  WECHAT_VOICE_ASR_FAILED: ['语音转写失败', '不要编造内容；如实告知用户并稍后重试'],
  WECHAT_VOICE_TTS_FAILED: ['语音合成失败，未发送语音', '检查语音服务/供应商配置；不会假装发出语音'],
  WECHAT_VOICE_UNSUPPORTED_AUDIO: ['语音音频格式暂不支持转写', '微信原生 .silk 语音转码待 S8 真机验证；不会猜内容'],
  WECHAT_VOICE_TEXT_TOO_LONG: ['语音文本超过上限', '缩短内容，或改用文字回复'],
  WECHAT_MOMENTS_READ_DISABLED: ['朋友圈读取已关闭', '需要主人开启 wechat.moments.read 后再读；不会绕过开关'],
  WECHAT_MOMENTS_LIKE_DISABLED: ['朋友圈手动点赞已关闭', '需要主人开启 wechat.moments.manualLike；模型不能绕过开关'],
  WECHAT_MOMENTS_COMMENT_DISABLED: ['朋友圈手动评论已关闭', '需要主人开启 wechat.moments.manualComment；模型不能绕过开关'],
  WECHAT_MOMENTS_PUBLISH_DISABLED: ['发布朋友圈默认关闭', '需要主人同时开启 wechat.moments.manualPublish 与 wechat.moments.publish.enabled；公开动作不能由模型自行开启'],
  WECHAT_MOMENTS_NOT_FOUND: ['快照里没有这条朋友圈动态', '先用 wx_list_moments(refresh=true) 刷新快照；只对存在的动态互动'],
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cpLength(text) {
  return Array.from(String(text ?? '')).length;
}

function fail(code, error, hint, extra = {}) {
  return { ok: false, code: String(code || 'WECHAT_HELPER_ERROR'), error: String(error ?? ''), hint: String(hint ?? ''), ...extra };
}

function defaultDetail(code) {
  const pair = DEFAULT_ERROR_TEXT[code] || ['微信操作失败', '查看桥接/小助手日志；不要重复发送未确认消息'];
  return { code: code || 'WECHAT_HELPER_ERROR', error: pair[0], hint: pair[1] };
}

function defaultSleep(ms) {
  const wait = Number(ms);
  if (!Number.isFinite(wait) || wait <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, Math.min(wait, 60000)));
}

function policyFailure(access) {
  if (access.code === 'WECHAT_BLACKLISTED') {
    return fail('WECHAT_BLACKLISTED', '目标会话/账号在黑名单中，已拒绝', '三名单黑名单最先生效（管理员也不例外）；不会发送/读取');
  }
  if (access.code === 'WECHAT_NOT_WHITELISTED') {
    return fail('WECHAT_NOT_WHITELISTED', '目标会话不在管理员/白名单允许范围内', '私聊需在管理员或 allow.private；群聊必须在 allow.groups（管理员不绕过群白名单）');
  }
  return fail('WECHAT_INVALID_CHAT', '目标会话类型或 id 非法', '用 wechat:<账号>:<private|group>:<对象> 的合法会话 key');
}

/**
 * @param {object} options
 * @param {string} [options.dataRoot] 数据根；测试必须传临时目录。默认 dataPaths().home。
 * @param {(() => any)|object} [options.getWechatConfig] 返回配置的 wechat 块（或 {wechat:{...}}）
 * @param {() => number} [options.now] 可注入时钟（毫秒）
 * @param {(ms:number)=>Promise<void>} [options.sleep] 可注入 sleep（条间节奏）
 * @param {() => number} [options.random] 可注入随机数（条间节奏）
 * @param {object} [options.limiter] 可注入 createWechatLimits 实例（S5 可共享）
 * @param {object} [options.helper] 可注入 helper 客户端
 * @param {object} [options.tokenStore]
 * @param {object} [options.outbox]
 * @param {object} [options.audit]
 * @param {object} [options.helperOptions] 传给 createWechatHelperClient（baseUrl/token/timeouts 等）
 */
export function createWechatToolService(options = {}) {
  const dataRoot = path.resolve(String(options.dataRoot || dataPaths().home));
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const nowMs = () => {
    try { const n = Number(nowFn()); return Number.isFinite(n) ? n : Date.now(); } catch { return Date.now(); }
  };
  const sleep = typeof options.sleep === 'function' ? options.sleep : defaultSleep;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const getWechatConfig = typeof options.getWechatConfig === 'function'
    ? options.getWechatConfig
    : () => (options.wechatConfig !== undefined ? options.wechatConfig : (options.getConfig ? (options.getConfig()?.wechat ?? {}) : {}));
  const readConfig = () => {
    try {
      const raw = getWechatConfig();
      return normalizeWechatConfig(isPlainObject(raw?.wechat) ? raw.wechat : raw);
    } catch {
      // 配置读不了时 fail-closed：空名单（默认拒所有目标），不会误放行。
      return normalizeWechatConfig({});
    }
  };
  const limiter = options.limiter || createWechatLimits({ now: nowFn });
  // helper 超时默认跟随 wechat.helper.healthTimeoutMs（启动时读取；运行中改配置需重建/重启实例）；
  // 读/发请求各自用较宽裕的默认超时，避免 1.5s 的 health 超时误伤历史查询/真实发送。
  const startupConfig = readConfig();
  const helperTimeouts = {
    healthTimeoutMs: startupConfig.helper.healthTimeoutMs,
    timeoutMs: Math.max(15000, startupConfig.helper.healthTimeoutMs),
    // S8 阶段2C：sendTimeout 不再被 30s/healthTimeoutMs 卡住。真机 helper 一次 UIA 发送 41.3s 才真正成功，
    // 旧上限 30s 让桥接提前判 WECHAT_SEND_UNKNOWN（outbox/审计 unknown，但 helper 随后成功发出 → 状态错配、可能重复）。
    // 发送上限 = WECHAT_HELPER_SEND_TIMEOUT_MS(240s)：覆盖 helper 最坏（2 次尝试 × (vendor UIA ~75s + 8s 回读) + 开销 ≈ 166–186s）。
    // 与 healthTimeoutMs 无关；也不降低 helper 侧任何保护。
    sendTimeoutMs: Math.max(WECHAT_HELPER_SEND_TIMEOUT_MS, startupConfig.helper.healthTimeoutMs),
    // S8 阶段2D：取媒体（helper-client.getMedia → GET /v1/messages/:msgId/media/:mediaId）可能要 vendor 驱动界面
    // 点击气泡下载原件（vendor 等待上限 60s + 打开会话/滚动/解密开销），用 120s，不被通用读超时 15s 掐断；
    // 其它只读请求（timeoutMs=15s）与健康请求（healthTimeoutMs）不变。
    mediaTimeoutMs: Math.max(WECHAT_HELPER_MEDIA_TIMEOUT_MS, startupConfig.helper.healthTimeoutMs),
  };
  const helper = options.helper || createWechatHelperClient({ dataRoot, ...helperTimeouts, ...(options.helperOptions || {}) });
  const tokenStore = options.tokenStore || createWechatSessionTokenStore({ dataRoot, now: nowFn });
  const outbox = options.outbox || createWechatOutbox({ dataRoot, now: nowFn, maxEntries: options.maxEntries });
  const audit = options.audit || createWechatAudit({ dataRoot, now: nowFn });
  // P73-S6：受控媒体库（图片库/表情库/收到媒体/TTS 输出）与朋友圈服务（快照/手动门控/自动三项）。
  const mediaStore = options.mediaStore || createWechatMediaStore({ dataRoot, now: nowFn });
  const voiceOptions = isPlainObject(options.voiceOptions) ? options.voiceOptions : {};
  const momentsOptions = isPlainObject(options.momentsOptions) ? options.momentsOptions : {};
  async function resolveImagePathsForPublish(ids) {
    const paths = [];
    for (const id of Array.isArray(ids) ? ids : []) {
      const r = mediaStore.resolveImage(id);
      if (!r.ok) return r;
      paths.push(r.path);
    }
    return { ok: true, paths };
  }
  const moments = options.momentsService || createWechatMomentsService({
    dataRoot, getWechatConfig, helper, audit, now: nowFn, log,
    decider: momentsOptions.decider !== undefined ? momentsOptions.decider : (options.momentsDecider !== undefined ? options.momentsDecider : null),
    manualDailyCaps: momentsOptions.manualDailyCaps,
    maxAutoEvaluatePerRun: momentsOptions.maxAutoEvaluatePerRun,
    maxAutoActionsPerRun: momentsOptions.maxAutoActionsPerRun,
    resolveImagePaths: resolveImagePathsForPublish,
  });

  // 进程内单通道串行锁：同会话必然串行；跨会话也串行（实现简单、避免并发下 outbox/限频竞态）。
  // Node 单线程里 promise 链保证不会有两次真实 helper 发送同时进行。
  let sendChain = Promise.resolve();
  function withSendLock(fn) {
    const run = sendChain.then(fn, fn);
    sendChain = run.then(() => {}, () => {});
    return run;
  }

  function auditResult(tool, sessionKey, result, extra = {}) {
    const r = isPlainObject(result) ? result : fail('WECHAT_HELPER_ERROR', '工具返回异常', '查看桥接日志');
    try {
      audit.record({
        source: tool,
        action: extra.action || 'tool',
        sessionKey,
        ok: r.ok === true,
        code: r.code || '',
        bubbles: Number.isFinite(Number(extra.bubbles)) ? Number(extra.bubbles) : Number(r.bubbles) || 0,
        sent: Number.isFinite(Number(extra.sent)) ? Number(extra.sent) : Number(r.sent) || 0,
        failed: Number.isFinite(Number(extra.failed)) ? Number(extra.failed) : Number(r.failed) || 0,
        channel: extra.channel || r.channel || '',
        foregroundTouched: extra.foregroundTouched !== undefined ? extra.foregroundTouched : (r.foregroundTouched === true),
        retry: extra.retry === true,
        attempt: Number(extra.attempt) || 0,
      });
    } catch {
      // 审计写失败不泄露正文/token，也不让已经确定的结果变成未捕获异常；调用方/日志会看到存储问题。
      log(`[wechat] audit append failed for ${tool}`);
    }
    return r;
  }

  async function checkHelperAccount(record) {
    let res;
    try { res = await helper.health(); } catch { res = fail('WECHAT_HELPER_ERROR', '健康检查异常', '查看桥接/小助手日志'); }
    if (!res || res.ok !== true) return res || fail('WECHAT_HELPER_ERROR', '健康检查失败', '查看小助手日志');
    const health = res.health;
    if (!health || health.loggedIn !== true) {
      return fail('WECHAT_NOT_LOGGED_IN', '微信未登录 ta 的小号', '请主人先登录对应的小号；不会扫码、不会改用其它账号');
    }
    if (!health.account || health.account.id !== record.account) {
      return fail('WECHAT_ACCOUNT_MISMATCH', '当前登录的微信账号与令牌绑定的账号不一致，已拒绝', '确认小助手登录的是令牌对应的小号；不会跨账号读取/发送');
    }
    return { ok: true, health, meta: res.meta || {} };
  }

  function resolveTarget(record, cfg, chatKeyRaw, { forSend = false, requireGroup = false, defaultToToken = true, mustBeExactlyToken = false } = {}) {
    let raw = chatKeyRaw;
    if (raw === undefined || raw === null || raw === '') {
      if (!defaultToToken) return fail('WECHAT_INVALID_REQUEST', '缺少 chatKey', '必须显式给出要操作/发送的会话 key');
      raw = record.key;
    }
    if (typeof raw !== 'string') return fail('WECHAT_INVALID_CHAT', '会话 key 必须是字符串', '用 wechat:<账号>:<private|group>:<对象>');
    const parsed = parseSessionKey(raw.trim());
    if (!parsed) return fail('WECHAT_INVALID_CHAT', '会话 key 格式非法', '用 wechat:<账号>:<private|group>:<对象>；不要传短键');
    if (mustBeExactlyToken && parsed.key !== record.key) {
      return fail('WECHAT_INVALID_REQUEST', 'wx_reply 只能回复当前令牌绑定的会话', '回复当前会话用 wx_reply；给指定白名单会话发用 wx_send_message(chatKey 必填)');
    }
    if (parsed.account !== record.account) {
      return fail('WECHAT_ACCOUNT_MISMATCH', '目标会话不属于令牌绑定的账号，已拒绝跨账号操作', '令牌只可用于同一账号的允许会话');
    }
    const access = forSend
      ? evaluateWechatSendTarget(cfg, { chatType: parsed.kind, chatId: parsed.id })
      : evaluateWechatAccess(cfg, { chatType: parsed.kind, chatId: parsed.id });
    if (!access.allowed) return policyFailure(access);
    if (requireGroup && parsed.kind !== 'group') {
      return fail('WECHAT_INVALID_CHAT', '只有群聊有成员列表（私聊不支持成员查询）', '群聊传群会话 key；私聊联系人信息可由 wx_list_chats 看到');
    }
    return { ok: true, key: parsed.key, account: parsed.account, kind: parsed.kind, id: parsed.id, access };
  }

  async function toolStatus(record) {
    let res;
    try { res = await helper.health(); } catch { res = fail('WECHAT_HELPER_ERROR', '健康检查异常', '查看桥接/小助手日志'); }
    const bridge = { ok: true, gateway: '/api/wechat/tool', session: { key: record.key, account: record.account, chatType: record.chatType, chatId: record.chatId } };
    if (!res || res.ok !== true) {
      return { ...(res || fail('WECHAT_HELPER_ERROR', '健康检查失败', '查看小助手日志')), tool: 'wx_status', bridge };
    }
    const health = res.health;
    if (health.loggedIn === true && health.account && health.account.id !== record.account) {
      return fail('WECHAT_ACCOUNT_MISMATCH', '当前登录的小助手账号与令牌账号不一致', '确认登录的是该会话对应的微信小号', { tool: 'wx_status', bridge });
    }
    const meta = res.meta || {};
    return {
      ok: true,
      tool: 'wx_status',
      bridge,
      helper: {
        ...health,
        ...(meta.adapter ? { adapter: meta.adapter } : {}),
        simulated: meta.simulated === true,
        ...(meta.dependencies ? { dependencies: meta.dependencies } : {}),
      },
      account: health.account,
      loggedIn: health.loggedIn === true,
      windowFound: health.windowFound === true,
      ready: health.loggedIn === true && health.windowFound === true,
      versionSupported: true,
    };
  }

  async function toolListChats(record) {
    const cfg = readConfig();
    const acc = await checkHelperAccount(record);
    if (!acc.ok) return acc;
    const list = await helper.listChats();
    if (!list.ok) return list;
    const chats = [];
    for (const chat of list.chats) {
      const access = evaluateWechatAccess(cfg, { chatType: chat.chatType, chatId: chat.chatId });
      if (!access.allowed) continue;
      chats.push({
        chatKey: `wechat:${record.account}:${chat.chatType}:${chat.chatId}`,
        chatId: chat.chatId,
        chatType: chat.chatType,
        name: chat.name,
        unreadCount: chat.unreadCount,
        lastMessageAt: chat.lastMessageAt,
        lastMessageId: chat.lastMessageId,
        accessReason: access.reason,
      });
    }
    return {
      ok: true,
      tool: 'wx_list_chats',
      account: { id: record.account, ...(acc.health.account?.name ? { name: acc.health.account.name } : {}) },
      chats,
      count: chats.length,
    };
  }

  async function toolGetHistory(record, args) {
    const cfg = readConfig();
    let limit = args.limit;
    if (limit === undefined || limit === null) limit = 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      return fail('WECHAT_INVALID_REQUEST', 'limit 必须是 1–100 的整数', 'limit 取 1–100；默认 50');
    }
    let before;
    if (args.before !== undefined && args.before !== null && args.before !== '') {
      if (typeof args.before !== 'string' || !args.before.trim()) {
        return fail('WECHAT_INVALID_REQUEST', 'before 必须是非空消息 id', '用上一页最早一条消息的 msgId');
      }
      before = args.before.trim();
    }
    const target = resolveTarget(record, cfg, args.chatKey, { forSend: false, defaultToToken: true });
    if (!target.ok) return target;
    const acc = await checkHelperAccount(record);
    if (!acc.ok) return acc;
    const result = await helper.getMessages(target.id, { limit, before });
    if (!result.ok) return result;
    return {
      ok: true,
      tool: 'wx_get_history',
      chatKey: target.key,
      chatId: target.id,
      chatType: target.kind,
      messages: result.messages,
      count: result.messages.length,
      hasMore: result.hasMore === true,
      nextCursor: result.nextCursor ?? null,
      nextBefore: result.messages.length ? result.messages[0].msgId : null,
    };
  }

  async function toolGetMembers(record, args) {
    const cfg = readConfig();
    const target = resolveTarget(record, cfg, args.chatKey, { forSend: false, requireGroup: true, defaultToToken: true });
    if (!target.ok) return target;
    const acc = await checkHelperAccount(record);
    if (!acc.ok) return acc;
    const result = await helper.getMembers(target.id);
    if (!result.ok) return result;
    return { ok: true, tool: 'wx_get_chat_members', chatKey: target.key, chatId: target.id, members: result.members, count: result.members.length };
  }

  async function toolMarkRead(record, args) {
    const cfg = readConfig();
    const target = resolveTarget(record, cfg, args.chatKey, { forSend: true, defaultToToken: true });
    if (!target.ok) return target;
    let upTo;
    if (args.upToMessageId !== undefined && args.upToMessageId !== null && args.upToMessageId !== '') {
      if (typeof args.upToMessageId !== 'string' || !args.upToMessageId.trim()) {
        return fail('WECHAT_INVALID_REQUEST', 'upToMessageId 必须是非空字符串', '不指定时省略');
      }
      upTo = args.upToMessageId.trim();
    }
    const acc = await checkHelperAccount(record);
    if (!acc.ok) return acc;
    const result = await helper.markRead(target.id, upTo ? { upToMessageId: upTo } : {});
    if (!result.ok) return { ...result, chatKey: target.key };
    return { ok: true, tool: 'wx_mark_read', chatKey: target.key, chatId: target.id, marked: true, ...(upTo ? { upToMessageId: upTo } : {}) };
  }

  function entryPublicResult(entry, detail) {
    const base = {
      index: entry.batchIndex,
      clientMsgId: entry.clientMsgId,
      status: entry.status,
      ok: entry.status === 'sent',
    };
    if (entry.status === 'sent') {
      return {
        ...base,
        messageId: entry.messageId || '',
        messageIds: Array.isArray(entry.messageIds) ? entry.messageIds : [],
        channel: entry.channel || 'unknown',
        foregroundTouched: entry.foregroundTouched === true,
        deduplicated: entry.deduplicated === true,
      };
    }
    const info = detail || defaultDetail(entry.lastErrorCode || (entry.status === 'queued' ? 'WECHAT_HELPER_NOT_RUNNING' : 'WECHAT_HELPER_ERROR'));
    return {
      ...base,
      ...(entry.attempts ? { attempts: entry.attempts } : {}),
      ...(entry.nextAttemptAt ? { nextAttemptAt: entry.nextAttemptAt } : {}),
      code: info.code,
      error: info.error,
      hint: info.hint,
      ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
      ...(info.retryExhausted ? { retryExhausted: true } : {}),
      ...(info.channel ? { channel: info.channel } : {}),
      foregroundTouched: info.foregroundTouched === true,
    };
  }

  function summarizeBatch(batchId, details = {}, { errorCode } = {}) {
    const entries = outbox.batchEntries(batchId);
    const results = entries.map((entry) => entryPublicResult(entry, details[entry.clientMsgId]));
    const sentEntries = entries.filter((entry) => entry.status === 'sent');
    const sent = sentEntries.length;
    const failed = entries.filter((entry) => entry.status === 'failed' || entry.status === 'unknown').length;
    const pending = entries.filter((entry) => !WECHAT_OUTBOX_TERMINAL.has(entry.status)).length;
    const messageIds = [];
    for (const entry of sentEntries) {
      const ids = Array.isArray(entry.messageIds) && entry.messageIds.length ? entry.messageIds : (entry.messageId ? [entry.messageId] : []);
      for (const id of ids) if (!messageIds.includes(id)) messageIds.push(id);
    }
    const channels = sentEntries.map((entry) => entry.channel).filter(Boolean);
    const firstUnsent = entries.find((entry) => entry.status !== 'sent') || null;
    const firstDetail = firstUnsent ? details[firstUnsent.clientMsgId] : null;
    const anyFg = entries.some((entry) => entry.foregroundTouched === true);
    const anyChannel = channels[0] || (firstDetail?.channel && firstDetail.channel !== 'unknown' ? firstDetail.channel : '') || 'unknown';
    const base = {
      bubbles: entries.length,
      sent,
      failed,
      pending,
      messageIds,
      channel: anyChannel,
      channels,
      foregroundTouched: anyFg,
    };
    if (entries.length > 0 && sent === entries.length) {
      return { ...base, ok: true, retryScheduled: false, results };
    }
    const code = firstDetail?.code || errorCode || firstUnsent?.lastErrorCode || 'WECHAT_HELPER_ERROR';
    const info = firstDetail || defaultDetail(code);
    const error = sent > 0 ? `已发出 ${sent}/${entries.length} 条；剩余未完成：${info.error}` : info.error;
    const retryScheduled = entries.some((entry) => entry.status === 'retry_wait' || entry.status === 'queued');
    const nextTimes = entries.filter((entry) => entry.status === 'retry_wait' && Number.isFinite(Number(entry.nextAttemptAt)))
      .map((entry) => Number(entry.nextAttemptAt));
    const retryAfterMs = retryScheduled && nextTimes.length ? Math.max(0, Math.min(...nextTimes) - nowMs()) : undefined;
    return {
      ...base,
      ok: false,
      code,
      error,
      hint: info.hint,
      retryScheduled,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(info.retryExhausted ? { retryExhausted: true } : {}),
      results,
    };
  }

  function cancelFollowing(batchId, failedIndex, now) {
    const touched = [];
    for (const entry of outbox.batchEntries(batchId)) {
      if (entry.batchIndex <= failedIndex || WECHAT_OUTBOX_TERMINAL.has(entry.status)) continue;
      const marked = outbox.markFailed(entry.clientMsgId, 'WECHAT_BATCH_ABORTED', now);
      if (marked && marked.ok !== false) touched.push(marked);
    }
    return touched;
  }

  /**
   * 尝试发送一条 outbox 条目。调用方必须持有 sendLock。
   * 返回 {status:'sent'|'retry_wait'|'failed'|'unknown', code, error, hint, ...}
   */
  async function attemptEntry(entry, record, cfg, typingDraft = null) {
    const sendCfg = cfg.send;
    const at = nowMs();
    if (at - entry.queuedAt >= sendCfg.outbox.maxAgeMs) {
      outbox.markFailed(entry.clientMsgId, 'WECHAT_OUTBOX_EXPIRED', at);
      return { status: 'failed', ...defaultDetail('WECHAT_OUTBOX_EXPIRED'), retryExhausted: true };
    }
    const rate = limiter.checkSend(entry.chatKey, { perChatPerMinute: sendCfg.perChatPerMinute, globalPerMinute: sendCfg.globalPerMinute });
    if (!rate.allowed) {
      const wait = Math.max(1, Math.ceil(Number(rate.retryAfterMs) || 1000));
      const detail = defaultDetail('WECHAT_RATE_LIMITED');
      outbox.scheduleRetry(entry.clientMsgId, { code: 'WECHAT_RATE_LIMITED', nextAttemptAt: at + wait }, at);
      return { status: 'retry_wait', ...detail, retryAfterMs: wait, hint: `按 retryAfterMs 等待后再发（本地限频；不会绕过助手侧限频）` };
    }
    const marked = outbox.nextAttempt(entry.clientMsgId, at);
    if (!marked || marked.ok === false) {
      // outbox 写失败/条目已终态：失败即停，绝不把不确定是否持久化的尝试送去 helper。
      return { status: 'failed', ...defaultDetail(marked?.code || 'WECHAT_STORAGE_ERROR') };
    }
    const entryKind = ['image', 'sticker', 'voice'].includes(entry.kind) ? entry.kind : 'text';
    const payload = outbox.payloadFor(entry.clientMsgId);
    const payloadOk = entryKind === 'text'
      ? Boolean(payload && typeof payload.text === 'string')
      : Boolean(payload && payload.kind === entryKind && typeof payload.filePath === 'string' && payload.filePath);
    if (!payloadOk) {
      outbox.markFailed(entry.clientMsgId, 'WECHAT_STORAGE_ERROR', nowMs());
      return { status: 'failed', ...defaultDetail('WECHAT_STORAGE_ERROR') };
    }
    // 1) 桥接侧账号硬闸：令牌账号必须与 helper 当前登录账号一致（防跨账号使用令牌）。
    let healthRes;
    try { healthRes = await helper.health(); } catch { healthRes = fail('WECHAT_HELPER_ERROR', '健康检查异常', '查看桥接/小助手日志'); }
    if (!healthRes || healthRes.ok !== true) {
      const info = healthRes || fail('WECHAT_HELPER_ERROR', '健康检查失败', '查看小助手日志');
      return settleFailure(entry, marked, info, cfg, info.code === 'WECHAT_HELPER_NOT_RUNNING');
    }
    if (healthRes.health.loggedIn !== true) {
      const d = defaultDetail('WECHAT_NOT_LOGGED_IN');
      return settleFailure(entry, marked, fail('WECHAT_NOT_LOGGED_IN', d.error, d.hint), cfg, false);
    }
    if (!healthRes.health.account || healthRes.health.account.id !== record.account) {
      const d = defaultDetail('WECHAT_ACCOUNT_MISMATCH');
      return settleFailure(entry, marked, fail('WECHAT_ACCOUNT_MISMATCH', d.error, d.hint), cfg, false);
    }
    let checked;
    if (entryKind === 'text') {
      checked = validateSendRequest({
        kind: 'text',
        chatId: entry.chatId,
        chatType: entry.chatType,
        clientMsgId: entry.clientMsgId,
        text: payload.text,
        ...(payload.quoteMessageId ? { quoteMessageId: payload.quoteMessageId } : {}),
        // P74-S9 R29：仅本批首条纯文字、开关开启时带 typingDraft；关闭时请求对象与旧版逐字段一致。
        ...(typingDraft && typingDraft.enabled === true ? { typingDraft } : {}),
      });
    } else {
      // P73-S6：媒体条目每次尝试都重新过受管目录真实路径/类型/大小硬闸（防文件被替换/删除/符号链接逃逸）。
      const managed = mediaStore.assertSendableFile(entryKind, payload.filePath);
      if (!managed.ok) return settleFailure(entry, marked, managed, cfg, false);
      checked = validateSendRequest({
        kind: entryKind,
        chatId: entry.chatId,
        chatType: entry.chatType,
        clientMsgId: entry.clientMsgId,
        filePath: managed.path,
        ...(entryKind === 'voice' && Number.isFinite(Number(payload.durationMs)) ? { durationMs: Number(payload.durationMs) } : {}),
      });
    }
    if (!checked.ok) return settleFailure(entry, marked, checked, cfg, false);
    let sendRes;
    try {
      sendRes = entryKind === 'text' ? await helper.sendText(checked.request) : await helper.sendMedia(checked.request);
    } catch {
      sendRes = fail('WECHAT_SEND_UNKNOWN', '发送调用异常，结果未知', '不要重发；先只读对账', { dispatched: true, uncertain: true });
    }
    // P74-S9 R29：草稿占位选项被不支持它的 helper 以 4xx 明确拒绝（请求未进入发送、也未被幂等表记住）时，
    // 只安全回退一次普通发送（同一 clientMsgId、不带 typingDraft）。超时/断连/5xx/200 失败/unknown 一律不重投；
    // 草稿阶段被中断（WECHAT_TYPING_DRAFT_INTERRUPTED）是确定未发的终止失败，不回落也不重试（可能用户已接管）。
    // 注：helper-client 对 4xx 也会标 dispatched=true（HTTP 已到助手），但 4xx 是明确拒绝、未进入发送/未被幂等表记住；
    // 不确定（超时/断连/5xx/SEND_IN_PROGRESS 等，uncertain=true）与 200 失败结果一律不在此列。
    if (typingDraft && checked.request.typingDraft && sendRes && sendRes.ok === false
        && sendRes.uncertain !== true
        && Number(sendRes.status) >= 400 && Number(sendRes.status) < 500) {
      const plainRequest = { ...checked.request };
      delete plainRequest.typingDraft;
      try {
        sendRes = await helper.sendText(plainRequest);
      } catch {
        sendRes = fail('WECHAT_SEND_UNKNOWN', '发送调用异常，结果未知', '不要重发；先只读对账', { dispatched: true, uncertain: true });
      }
    }
    if (sendRes && sendRes.ok === true && sendRes.result) {
      const r = sendRes.result;
      if (r.ok === true) {
        if (sendRes.dispatched !== false) limiter.recordSend(entry.chatKey);
        const doneAt = nowMs();
        outbox.markSent(entry.clientMsgId, r, doneAt);
        return {
          status: 'sent', messageId: r.messageId, messageIds: r.messageIds, channel: r.channel,
          foregroundTouched: r.foregroundTouched, deduplicated: r.deduplicated === true,
        };
      }
      if (sendRes.dispatched !== false) limiter.recordSend(entry.chatKey);
      if (r.code === 'WECHAT_SEND_UNKNOWN' || r.code === 'WECHAT_SEND_IN_PROGRESS') {
        const code = 'WECHAT_SEND_UNKNOWN';
        const d = defaultDetail(code);
        const info = {
          code,
          error: r.error ? `${d.error}：${String(r.error).slice(0, 160)}` : d.error,
          hint: d.hint,
          channel: r.channel || 'unknown',
          foregroundTouched: r.foregroundTouched === true,
        };
        outbox.markUnknown(entry.clientMsgId, code, nowMs());
        return { status: 'unknown', ...info, retryExhausted: false };
      }
      return settleFailure(entry, marked, { ok: false, code: r.code, error: r.error, hint: r.hint, channel: r.channel, foregroundTouched: r.foregroundTouched, retryAfterMs: r.retryAfterMs }, cfg, false);
    }
    if (sendRes && sendRes.ok === false) {
      const dispatched = sendRes.dispatched === true;
      if (dispatched) limiter.recordSend(entry.chatKey);
      const uncertain = sendRes.uncertain === true || sendRes.code === 'WECHAT_SEND_UNKNOWN' || sendRes.code === 'WECHAT_SEND_IN_PROGRESS';
      if (uncertain) {
        const code = 'WECHAT_SEND_UNKNOWN';
        const d = defaultDetail(code);
        const info = {
          code,
          error: `${d.error}${sendRes.error ? `：${String(sendRes.error).slice(0, 160)}` : ''}`,
          hint: d.hint,
          channel: sendRes.channel || 'unknown',
          foregroundTouched: sendRes.foregroundTouched === true,
        };
        outbox.markUnknown(entry.clientMsgId, code, nowMs());
        return { status: 'unknown', ...info, retryExhausted: false };
      }
      return settleFailure(entry, marked, sendRes, cfg, !dispatched);
    }
    // 形状异常：保守按未知处理，不重发。
    const d = defaultDetail('WECHAT_SEND_UNKNOWN');
    outbox.markUnknown(entry.clientMsgId, 'WECHAT_SEND_UNKNOWN', nowMs());
    return { status: 'unknown', ...d, retryExhausted: false };
  }

  /**
   * 写入失败状态或（仅 HELPER_NOT_RUNNING 且未实际派发时）安排有界重试。
   * helper 明确返回的失败（含 NOT_LOGGED_IN/FOREGROUND_DENIED/VERSION...）都是终态，避免用旧 clientMsgId 重放旧失败。
   */
  function settleFailure(entry, marked, info, cfg, neverDispatched) {
    const at = nowMs();
    const outCfg = cfg.send.outbox;
    const code = String(info?.code || 'WECHAT_HELPER_ERROR');
    const d = defaultDetail(code);
    const detail = {
      code,
      error: info?.error ? String(info.error) : d.error,
      hint: info?.hint ? String(info.hint) : d.hint,
      ...(info?.retryAfterMs !== undefined ? { retryAfterMs: Math.max(0, Math.ceil(Number(info.retryAfterMs) || 0)) } : {}),
      channel: info?.channel || 'unknown',
      foregroundTouched: info?.foregroundTouched === true,
    };
    const canRetry = code === 'WECHAT_HELPER_NOT_RUNNING' && neverDispatched === true;
    if (canRetry) {
      const age = at - entry.queuedAt;
      const attempts = Number(marked?.attempts ?? entry.attempts ?? 1);
      if (attempts < outCfg.maxAttempts && age < outCfg.maxAgeMs) {
        const delay = outCfg.retryBaseMs * (2 ** Math.max(0, attempts - 1));
        const nextAttemptAt = at + delay;
        outbox.scheduleRetry(entry.clientMsgId, { code, nextAttemptAt }, at);
        return { status: 'retry_wait', ...detail, retryAfterMs: delay, attempts };
      }
      outbox.markFailed(entry.clientMsgId, code, at);
      return { status: 'failed', ...detail, retryExhausted: true, attempts };
    }
    outbox.markFailed(entry.clientMsgId, code, at);
    return { status: 'failed', ...detail, attempts: marked?.attempts ?? entry.attempts ?? 1 };
  }

  function pacingInterval(sendCfg, prev = null) {
    // P74-S5 R15：统一发送节奏（getPacingConfig 由 console-boot 从 cfg.socialV2.send.pacing 注入）。
    // 有统一配置且未关闭时：第一条短停顿由 runBatch 首条前处理；条间按前一条有效字数 × 每字耗时 + 抖动，1.2–15s；媒体固定短停顿。
    let unified = null;
    try { unified = typeof options.getPacingConfig === 'function' ? options.getPacingConfig() : null; } catch { unified = null; }
    if (unified && typeof unified === 'object' && unified.enabled !== false) {
      return computeBubbleDelay(prev || { kind: 'text', text: '' }, unified, random);
    }
    const min = Math.max(0, Number(sendCfg.minIntervalMs) || 0);
    const max = Math.max(min, Number(sendCfg.maxIntervalMs) || min);
    if (max <= min) return min;
    let r = 0.5;
    try { r = Number(random()); } catch { r = 0.5; }
    if (!Number.isFinite(r)) r = 0.5;
    r = Math.min(1, Math.max(0, r));
    return Math.round(min + (max - min) * r);
  }
  /** 第一条气泡前的短暂阅读/思考停顿（统一节奏开启时；<=0 表示不等）。 */
  function firstBubbleDelay() {
    try {
      const unified = typeof options.getPacingConfig === 'function' ? options.getPacingConfig() : null;
      if (!unified || typeof unified !== 'object' || unified.enabled === false) return 0;
      return normalizePacingConfig(unified).firstDelayMs;
    } catch { return 0; }
  }

  /**
   * P74-S9 R29：给「本批第一条纯文字且不带引用」的气泡算草稿占位选项。
   * 开关关闭 / 媒体·表情·语音 / 带引用 / 非首条 / 算不出 → null（调用方完全走旧路径）。
   * holdMs = 统一 pacing 按这条正文的有效字数估算的延迟，夹在 [minHoldMs, maxHoldMs]（上限 15s）；
   * 开了草稿占位的那一条不再做原来的首批 firstDelay sleep —— 保持时间就是本来要等的延迟，不叠加。
   * 只在内存里传，不写 outbox/payload（重试/重启后的旧节奏不变）。
   */
  function typingDraftFor(snapshot, payload, sendCfg) {
    try {
      const td = sendCfg && sendCfg.typingDraft;
      if (!td || td.enabled !== true) return null;
      if (!snapshot || Number(snapshot.batchIndex) !== 0) return null;
      const entryKind = ['image', 'sticker', 'voice'].includes(snapshot.kind) ? snapshot.kind : 'text';
      if (entryKind !== 'text') return null;
      const text = payload && typeof payload.text === 'string' ? payload.text : '';
      if (!text) return null;
      if (payload.quoteMessageId || snapshot.quoteMessageId) return null;
      let raw = NaN;
      let unified = null;
      try { unified = typeof options.getPacingConfig === 'function' ? options.getPacingConfig() : null; } catch { unified = null; }
      if (unified && typeof unified === 'object' && unified.enabled !== false) {
        raw = computeBubbleDelay({ kind: 'text', text }, unified, random);
      } else {
        raw = pacingInterval(sendCfg, { kind: 'text', text });
      }
      const n = Math.round(Number(raw));
      if (!Number.isFinite(n)) return null;
      return { enabled: true, holdMs: Math.max(td.minHoldMs, Math.min(td.maxHoldMs, n)) };
    } catch { return null; }
  }

  /**
   * 在 sendLock 下处理一批气泡：按 batchIndex 顺序，遇到未成功就停；后续条目保持 queued（重试）/标失败（前条永久失败或未知）。
   */
  async function runBatch(batchId, record, cfg, details = {}) {
    const touched = [];
    let snapshots = outbox.batchEntries(batchId);
    for (let i = 0; i < snapshots.length; i += 1) {
      const snapshot = snapshots[i];
      if (snapshot.status === 'sent') continue;
      if (WECHAT_OUTBOX_TERMINAL.has(snapshot.status)) {
        const cancelled = cancelFollowing(batchId, snapshot.batchIndex, nowMs());
        for (const e of cancelled) { touched.push(e.clientMsgId); details[e.clientMsgId] = defaultDetail('WECHAT_BATCH_ABORTED'); }
        break;
      }
      if (snapshot.status === 'sending') break;
      if (snapshot.status === 'retry_wait' && Number(snapshot.nextAttemptAt || 0) > nowMs()) break;
      if (snapshot.status === 'queued' && Number(snapshot.nextAttemptAt || 0) > nowMs()) break;
      // P74-S5 R15：统一节奏——本批第一条气泡前短暂阅读/思考停顿（统一节奏开启时）。
      // 停顿结束后 attemptEntry 仍会过全部发送安全校验（life/名单/限频/幂等）；中途入睡/被撤权则照旧失败、不发送。
      // P74-S9 R29：主人显式开启草稿占位且本批首条是纯文字（无引用）时，不再在这里睡 firstDelay：
      // holdMs 由统一节奏按正文算出、交给 helper 在输入框里保持（不叠加等待）；其它所有情况与旧路径一致。
      let typingDraft = null;
      if (i === 0 && snapshot.status === 'queued') {
        typingDraft = typingDraftFor(snapshot, outbox.payloadFor(snapshot.clientMsgId), cfg.send);
        if (!typingDraft) {
          const firstDelay = firstBubbleDelay();
          if (firstDelay > 0) { try { await sleep(firstDelay); } catch {} }
        }
      }
      const outcome = await attemptEntry(snapshot, record, cfg, typingDraft);
      touched.push(snapshot.clientMsgId);
      details[snapshot.clientMsgId] = {
        code: outcome.code,
        error: outcome.error,
        hint: outcome.hint,
        ...(outcome.retryAfterMs !== undefined ? { retryAfterMs: outcome.retryAfterMs } : {}),
        ...(outcome.retryExhausted ? { retryExhausted: true } : {}),
        ...(outcome.channel ? { channel: outcome.channel } : {}),
        foregroundTouched: outcome.foregroundTouched === true,
      };
      if (outcome.status === 'sent') {
        // 条间节奏：仅在下一条仍是同批未终态时等待；测试注入 sleep/random，不真等。
        const next = outbox.batchEntries(batchId)[i + 1];
        if (next && !WECHAT_OUTBOX_TERMINAL.has(next.status)) {
          try { await sleep(pacingInterval(cfg.send, { kind: 'text', text: String(snapshot.text ?? snapshot.payload?.text ?? '') })); } catch { /* 注入的 sleep 失败不阻断已成功发送的下一气泡？保守：继续，节奏失败不改变发送结果 */ }
        }
        continue;
      }
      if (outcome.status === 'failed' || outcome.status === 'unknown') {
        const cancelled = cancelFollowing(batchId, snapshot.batchIndex, nowMs());
        for (const e of cancelled) { touched.push(e.clientMsgId); details[e.clientMsgId] = defaultDetail('WECHAT_BATCH_ABORTED'); }
      }
      // retry_wait（包括本地限频）：停止本批，后续保持 queued 等前条重试成功。
      break;
    }
    const summary = summarizeBatch(batchId, details);
    return { summary, touched: [...new Set(touched)] };
  }

  async function sendTool(record, args, reply) {
    const cfg = readConfig();
    const toolName = reply ? 'wx_reply' : 'wx_send_message';
    // 1) 目标会话/三名单硬闸（在触碰 helper / 入 outbox 之前）
    let target;
    if (reply) {
      if (args.chatKey !== undefined && args.chatKey !== null && args.chatKey !== '') {
        if (typeof args.chatKey !== 'string') return fail('WECHAT_INVALID_REQUEST', 'wx_reply 不接受跨会话 chatKey', 'wx_reply 只回复令牌绑定会话；跨会话用 wx_send_message');
        const parsed = parseSessionKey(args.chatKey.trim());
        if (!parsed || parsed.key !== record.key) {
          return fail('WECHAT_INVALID_REQUEST', 'wx_reply 只能回复当前令牌绑定的会话', '不要给 wx_reply 传其它 chatKey；跨会话发送用 wx_send_message');
        }
      }
      target = resolveTarget(record, cfg, record.key, { forSend: true, defaultToToken: false, mustBeExactlyToken: true });
    } else {
      if (args.chatKey === undefined || args.chatKey === null || typeof args.chatKey !== 'string' || !args.chatKey.trim()) {
        return fail('WECHAT_INVALID_REQUEST', 'wx_send_message 必须显式给 chatKey', '用 wx_list_chats 返回的 chatKey；只能是管理员/白名单允许的会话');
      }
      target = resolveTarget(record, cfg, args.chatKey, { forSend: true, defaultToToken: false });
    }
    if (!target.ok) return { ...target, tool: toolName };
    // 2) 文本/气泡形态与敏感内容拦截（任何一条都先拦，整批一条不发）
    const { text, bubbles } = args;
    if (text !== undefined && text !== null && typeof text !== 'string') {
      return fail('WECHAT_INVALID_REPLY', 'text 必须是字符串', '要发送纯文本字符串，或 bubbles 字符串数组');
    }
    if (bubbles !== undefined && bubbles !== null && !Array.isArray(bubbles)) {
      return fail('WECHAT_INVALID_BUBBLES', 'bubbles 必须是字符串数组', '显式分条传 ["第一条","第二条"]');
    }
    const sensitive = (value) => typeof value === 'string' && SENSITIVE_RE.test(value);
    if (sensitive(text) || (Array.isArray(bubbles) && bubbles.some(sensitive))) {
      const d = defaultDetail('WECHAT_SENSITIVE_BLOCKED');
      return fail('WECHAT_SENSITIVE_BLOCKED', d.error, d.hint, { tool: toolName, chatKey: target.key });
    }
    let quoteMessageId = '';
    if (args.quoteMessageId !== undefined && args.quoteMessageId !== null && args.quoteMessageId !== '') {
      if (typeof args.quoteMessageId !== 'string' || !args.quoteMessageId.trim() || args.quoteMessageId.trim().length > 256) {
        return fail('WECHAT_INVALID_REQUEST', 'quoteMessageId 必须是非空字符串（≤256 字符）', '不引用时省略该字段或传 null');
      }
      quoteMessageId = args.quoteMessageId.trim();
    }
    // 3) 分条：显式 bubbles[] 优先；否则按 send.splitReplies / maxBubbles / maxCharsPerBubble 自动拆（不截断）
    const sendCfg = cfg.send;
    let split;
    if (Array.isArray(bubbles)) {
      split = splitWechatReply({ bubbles, ...(typeof text === 'string' ? { text } : {}) }, {
        maxBubbles: sendCfg.maxBubbles, maxCharsPerBubble: sendCfg.maxCharsPerBubble,
      });
    } else if (sendCfg.splitReplies === false) {
      if (typeof text !== 'string' || !text.trim()) {
        return fail('WECHAT_EMPTY_REPLY', '回复内容为空（或只有空白）', '不要发送空气泡；没有要说的就不调用发送工具');
      }
      const single = text.trim();
      if (cpLength(single) > WECHAT_MAX_TEXT_CHARS) {
        return fail('WECHAT_TEXT_TOO_LONG', `单条 text 超过 ${WECHAT_MAX_TEXT_CHARS} 字符上限`, '开启分条或缩短内容；不会自动截断');
      }
      split = { ok: true, bubbles: [single], source: 'single', count: 1 };
    } else {
      if (text === undefined || text === null) {
        return fail('WECHAT_EMPTY_REPLY', '缺少 text 或 bubbles', '给 text 传要说的内容，或给 bubbles 传字符串数组');
      }
      split = splitWechatReply({ text }, { maxBubbles: sendCfg.maxBubbles, maxCharsPerBubble: sendCfg.maxCharsPerBubble });
    }
    if (!split.ok) return { ok: false, code: split.code, error: split.error, hint: split.hint, tool: toolName, chatKey: target.key };
    const outBubbles = split.bubbles;
    // 4) 限频预检（整批原子拒绝，避免只发出去一半才报限频）
    const rate = limiter.checkSend(target.key, { perChatPerMinute: sendCfg.perChatPerMinute, globalPerMinute: sendCfg.globalPerMinute });
    if (!rate.allowed) {
      return fail('WECHAT_RATE_LIMITED', '发送限频：当前会话或全局额度已用完', `按 retryAfterMs 等待后再发（每会话 ${sendCfg.perChatPerMinute} 条/分、全局 ${sendCfg.globalPerMinute} 条/分）`, { tool: toolName, chatKey: target.key, retryAfterMs: Math.max(1, Math.ceil(Number(rate.retryAfterMs) || 1000)), rateScope: rate.scope });
    }
    const available = Math.min(
      Number.isFinite(Number(rate.chat?.remaining)) ? Number(rate.chat.remaining) : 0,
      Number.isFinite(Number(rate.global?.remaining)) ? Number(rate.global.remaining) : 0,
    );
    if (available < outBubbles.length) {
      return fail('WECHAT_RATE_LIMITED', `发送限频：本次需要 ${outBubbles.length} 条，当前窗口仅剩 ${available} 条额度`, `稍后再发或合并气泡（每会话 ${sendCfg.perChatPerMinute} 条/分、全局 ${sendCfg.globalPerMinute} 条/分）`, { tool: toolName, chatKey: target.key, retryAfterMs: 60000, rateScope: 'batch' });
    }
    // 5) 生成稳定幂等键（每条气泡一个），先原子写入 outbox + payload，再动 helper
    const ts = nowMs();
    const batchId = `wb-${ts.toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    const items = outBubbles.map((bubble, index) => {
      let id = '';
      for (let tries = 0; tries < 5; tries += 1) {
        id = `wcm-${ts.toString(36)}-${crypto.randomBytes(9).toString('hex')}-${index + 1}`;
        if (isValidClientMsgId(id) && !outbox.get(id)) break;
        id = '';
      }
      if (!id) id = `wcm-${ts.toString(36)}-${crypto.randomBytes(12).toString('hex')}`;
      return { clientMsgId: id, text: bubble, ...(index === 0 && quoteMessageId ? { quoteMessageId } : {}) };
    });
    const enqueued = outbox.enqueueBatch({
      batchId, chatKey: target.key, chatId: target.id, chatType: target.kind, account: record.account, items, now: ts,
    });
    if (!enqueued.ok) return { ...enqueued, tool: toolName, chatKey: target.key };
    const details = {};
    const { summary } = await runBatch(batchId, record, cfg, details);
    return {
      ...summary,
      tool: toolName,
      chatKey: target.key,
      source: split.source,
    };
  }

  async function toolReply(record, args) {
    return withSendLock(() => sendTool(record, args, true));
  }

  async function toolSendMessage(record, args) {
    return withSendLock(() => sendTool(record, args, false));
  }

  /**
   * 处理 outbox 中到期的 retry_wait/queued 条目（供 S5 定时调度；串行锁内执行，重复调用不会重发已 sent 条目）。
   * 只自动重试 HELPER_NOT_RUNNING；其它失败/未知不重发。返回汇总（永不 throw）。
   */
  async function processWechatOutbox() {
    return withSendLock(async () => {
      if (!outbox.ensureLoaded()) {
        return fail('WECHAT_STORAGE_ERROR', 'outbox 存储损坏或不可读，已停止处理', '检查数据根 wechat/outbox.json 与 outbox-payloads.json');
      }
      const cfg = readConfig();
      const active = outbox.activeEntries();
      const batchIds = [];
      for (const entry of active) if (!batchIds.includes(entry.batchId)) batchIds.push(entry.batchId);
      const results = [];
      let auditLines = 0;
      for (const batchId of batchIds) {
        const entries = outbox.batchEntries(batchId);
        // 找到该批最靠前的未终态条目；若未到期（retry_wait/queued 的 nextAttemptAt 在未来）则整批等待。
        const first = entries.find((entry) => !WECHAT_OUTBOX_TERMINAL.has(entry.status));
        if (!first) continue;
        if (first.status === 'sending') continue;
        if (first.status === 'retry_wait' || first.status === 'queued') {
          if (Number(first.nextAttemptAt || 0) > nowMs()) continue;
        }
        const tokenRecord = findTokenRecordForBatch(entries[0]);
        if (!tokenRecord) {
          // 令牌可能已吊销/过期：不自动重发（找不到原账号归属），保留 outbox 记录但不猜凭据。
          const detail = fail('WECHAT_TOKEN_INVALID', '原会话令牌已失效，暂停自动重试该批消息', '重新唤醒该会话后由它决定是否重发；不会跨会话使用其它令牌');
          for (const entry of entries) if (!WECHAT_OUTBOX_TERMINAL.has(entry.status)) {
            outbox.markFailed(entry.clientMsgId, 'WECHAT_TOKEN_INVALID', nowMs());
            results.push(entryPublicResult({ ...entry, status: 'failed', lastErrorCode: 'WECHAT_TOKEN_INVALID' }, detail));
          }
          auditLines += 1;
          try {
            audit.record({ source: 'outbox', action: 'retry', sessionKey: entries[0].chatKey, ok: false, code: 'WECHAT_TOKEN_INVALID', bubbles: entries.length, sent: 0, failed: entries.length, retry: true });
          } catch { /* audit best-effort */ }
          continue;
        }
        const details = {};
        const { summary, touched } = await runBatch(batchId, tokenRecord, cfg, details);
        const touchedSet = new Set(touched);
        const touchedResults = summary.results.filter((item) => touchedSet.has(item.clientMsgId));
        results.push(...touchedResults);
        if (touched.length > 0) {
          auditLines += 1;
          const maxAttempt = Math.max(0, ...touched.map((id) => Number(outbox.get(id)?.attempts) || 0));
          try {
            audit.record({
              source: 'outbox', action: 'retry', sessionKey: entries[0].chatKey, ok: summary.ok === true, code: summary.code || '',
              bubbles: touched.length, sent: touchedResults.filter((r) => r.ok).length,
              failed: touchedResults.filter((r) => r.status === 'failed' || r.status === 'unknown').length,
              channel: summary.channel || '', foregroundTouched: summary.foregroundTouched === true, retry: true, attempt: maxAttempt,
            });
          } catch { /* audit best-effort */ }
        }
      }
      const after = outbox.activeEntries();
      const nextTimes = after.filter((entry) => entry.status === 'retry_wait' && Number.isFinite(Number(entry.nextAttemptAt)))
        .map((entry) => Number(entry.nextAttemptAt));
      return {
        ok: true,
        processed: results.length,
        sent: results.filter((r) => r.ok === true).length,
        failed: results.filter((r) => r.status === 'failed' && !r.retryScheduled).length,
        unknown: results.filter((r) => r.status === 'unknown').length,
        pending: after.length,
        retryScheduled: after.filter((entry) => entry.status === 'retry_wait').length + after.filter((entry) => entry.status === 'queued').length,
        nextWakeupAt: nextTimes.length ? Math.min(...nextTimes) : null,
        results,
        auditLines,
      };
    });
  }

  function findTokenRecordForBatch(entry) {
    // 用令牌存储里同一会话 key 的当前有效令牌反解记录；已吊销/过期则返回 null（不猜、不跨会话）。
    // 不把 token 暴露给 outbox 文件：outbox 只存 chatKey/account/chatId，重试时借用该会话当前令牌记录做账号校验。
    const tokens = tokenStore.list();
    const match = tokens.find((rec) => rec.key === entry.chatKey && rec.account === entry.account);
    if (!match) return null;
    const verified = tokenStore.verifyWechatSessionToken(match.token, { touch: false });
    return verified.ok ? verified.record : null;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // P73-S6：富媒体（图片/表情/看图）、语音（默认关）、朋友圈
  // ═══════════════════════════════════════════════════════════════════════════
  function rejectPathArgs(args, toolName) {
    for (const key of PATH_ARG_KEYS) {
      if (args[key] !== undefined && args[key] !== null && args[key] !== '') {
        return fail('WECHAT_INVALID_REQUEST', `${toolName} 不接受本机路径/URL 参数（${key}）`, '只接受受控来源：受控图片库 imageId、表情库编号/id，或当前会话收到的 msgId+mediaId；不开放任意本机路径');
      }
    }
    return null;
  }

  /** 在令牌绑定的会话最近消息里找一条消息（最多翻 pages 页×100 条）。只认令牌自己的会话，不跨会话。 */
  async function findMessageInTokenChat(record, cfg, msgId, { pages = 2 } = {}) {
    const target = resolveTarget(record, cfg, record.key, { forSend: false });
    if (!target.ok) return target;
    const acc = await checkHelperAccount(record);
    if (!acc.ok) return acc;
    let before;
    for (let page = 0; page < pages; page += 1) {
      const h = await helper.getMessages(target.id, { limit: 100, ...(before ? { before } : {}) });
      if (!h || h.ok !== true) return h || fail('WECHAT_HELPER_ERROR', '读取消息失败', '查看小助手日志');
      const found = h.messages.find((m) => m.msgId === msgId);
      if (found) return { ok: true, message: found, chatId: target.id, chatKey: target.key, kind: target.kind, account: acc.health.account };
      if (!h.messages.length || h.hasMore !== true) break;
      before = h.messages[0].msgId;
    }
    return fail('WECHAT_NOT_FOUND', '当前会话最近消息里没有这条消息', '用 wx_get_history 返回的 msgId；只能取当前令牌绑定会话里的媒体');
  }

  /**
   * 把当前会话收到的媒体（msgId+mediaId）经 helper 取回到受管目录。
   * purpose: 'vision' | 'image' | 'sticker' | 'voice' | 'transcribe'
   */
  async function resolveReceivedMedia(record, cfg, { msgId, mediaId, purpose = 'image' } = {}) {
    const mid = typeof msgId === 'string' ? msgId.trim() : '';
    const fid = typeof mediaId === 'string' ? mediaId.trim() : '';
    if (!mid || mid.length > 256 || /[\u0000-\u001f\u007f]/.test(mid)) return fail('WECHAT_INVALID_REQUEST', 'msgId 缺失或非法', '用 wx_get_history 返回的 msgId');
    if (!fid || fid.length > 256 || /[\u0000-\u001f\u007f]/.test(fid)) return fail('WECHAT_INVALID_REQUEST', 'mediaId 缺失或非法', '用该消息 media[].mediaId；不接受路径');
    const found = await findMessageInTokenChat(record, cfg, mid);
    if (!found.ok) return found;
    const item = (found.message.media || []).find((m) => m.mediaId === fid);
    if (!item) return fail('WECHAT_NOT_FOUND', '这条消息里没有这个 mediaId 的媒体', '用 wx_get_history 返回的 media[].mediaId；媒体可能已过期或不属于该消息');
    const allowedTypes = purpose === 'voice' || purpose === 'transcribe' ? ['voice'] : ['image', 'sticker'];
    if (!allowedTypes.includes(item.type)) {
      return fail('WECHAT_MEDIA_UNSUPPORTED', purpose === 'voice' || purpose === 'transcribe' ? '这条媒体不是语音消息' : '这条媒体不是图片/表情，不能当图片看或发送', '语音请用 wx_transcribe_voice / wx_send_voice；图片/表情只接受 image/sticker 类型');
    }
    let meta;
    try { meta = await helper.getMedia(mid, fid); } catch { meta = fail('WECHAT_HELPER_ERROR', '获取媒体异常', '稍后重试；持续失败查看小助手日志'); }
    if (!meta || meta.ok !== true) return meta || fail('WECHAT_HELPER_ERROR', '获取媒体失败', '查看小助手日志');
    if (meta.media.type !== item.type) return fail('WECHAT_INVALID_RESPONSE', '小助手返回的媒体类型与消息里的不一致', '不使用该媒体；检查小助手版本');
    const maxBytes = purpose === 'voice' || purpose === 'transcribe' ? 20 * 1024 * 1024
      : (purpose === 'sticker' ? WECHAT_MEDIA_LIMITS.stickerMaxBytes : WECHAT_MEDIA_LIMITS.imageMaxBytes);
    const read = mediaStore.readManagedMedia(meta.media.path, maxBytes);
    if (!read.ok) return read;
    return { ok: true, buffer: read.buffer, sizeBytes: read.sizeBytes, helperPath: meta.media.path, mime: meta.media.mime || '', media: meta.media, item, message: found.message, chatId: found.chatId, chatKey: found.chatKey, chatType: found.kind };
  }

  /** 富媒体发送（同一把 sendLock、同一 limiter/outbox/审计/unknown 语义；每次尝试重过受管路径硬闸）。 */
  async function sendRich(record, cfg, target, { kind, filePath, durationMs, toolName }) {
    const sendCfg = cfg.send;
    const rate = limiter.checkSend(target.key, { perChatPerMinute: sendCfg.perChatPerMinute, globalPerMinute: sendCfg.globalPerMinute });
    if (!rate.allowed) {
      return fail('WECHAT_RATE_LIMITED', '发送限频：当前会话或全局额度已用完', `按 retryAfterMs 等待后再发（每会话 ${sendCfg.perChatPerMinute} 条/分、全局 ${sendCfg.globalPerMinute} 条/分）`, { tool: toolName, chatKey: target.key, retryAfterMs: Math.max(1, Math.ceil(Number(rate.retryAfterMs) || 1000)), rateScope: rate.scope });
    }
    const available = Math.min(
      Number.isFinite(Number(rate.chat?.remaining)) ? Number(rate.chat.remaining) : 0,
      Number.isFinite(Number(rate.global?.remaining)) ? Number(rate.global.remaining) : 0,
    );
    if (available < 1) {
      return fail('WECHAT_RATE_LIMITED', '发送限频：当前窗口已无额度', `按 retryAfterMs 等待后再发（每会话 ${sendCfg.perChatPerMinute} 条/分、全局 ${sendCfg.globalPerMinute} 条/分）`, { tool: toolName, chatKey: target.key, retryAfterMs: 60000, rateScope: 'batch' });
    }
    const ts = nowMs();
    const batchId = `wb-${ts.toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    let id = '';
    for (let tries = 0; tries < 5; tries += 1) {
      id = `wcm-${ts.toString(36)}-${crypto.randomBytes(9).toString('hex')}-1`;
      if (isValidClientMsgId(id) && !outbox.get(id)) break;
      id = '';
    }
    if (!id) id = `wcm-${ts.toString(36)}-${crypto.randomBytes(12).toString('hex')}`;
    const enqueued = outbox.enqueueBatch({
      batchId, chatKey: target.key, chatId: target.id, chatType: target.kind, account: record.account,
      items: [{ clientMsgId: id, kind, filePath, ...(durationMs !== undefined ? { durationMs } : {}) }], now: ts,
    });
    if (!enqueued.ok) return { ...enqueued, tool: toolName, chatKey: target.key };
    const details = {};
    const { summary } = await runBatch(batchId, record, cfg, details);
    return { ...summary, tool: toolName, chatKey: target.key, rich: { kind } };
  }

  async function toolGetMessageImages(record, args) {
    const cfg = readConfig();
    if (args.chatKey !== undefined && args.chatKey !== null && args.chatKey !== '') {
      if (typeof args.chatKey !== 'string' || args.chatKey.trim() !== record.key) {
        return fail('WECHAT_INVALID_REQUEST', 'wx_get_message_images 只能查看当前令牌绑定会话里的图片', '不要传其它 chatKey；令牌只属于当前会话，不能跨会话看图');
      }
    }
    const msgId = typeof args.msgId === 'string' ? args.msgId.trim() : '';
    if (!msgId || msgId.length > 256 || /[\u0000-\u001f\u007f]/.test(msgId)) return fail('WECHAT_INVALID_REQUEST', 'msgId 缺失或非法', '传 wx_get_history 返回的 msgId（只看当前会话）');
    let mediaFilter = '';
    if (args.mediaId !== undefined && args.mediaId !== null && args.mediaId !== '') {
      if (typeof args.mediaId !== 'string' || !args.mediaId.trim() || args.mediaId.trim().length > 256) return fail('WECHAT_INVALID_REQUEST', 'mediaId 非法', '省略 mediaId 看整条消息的图片；或传该消息 media[].mediaId');
      mediaFilter = args.mediaId.trim();
    }
    const found = await findMessageInTokenChat(record, cfg, msgId);
    if (!found.ok) return found;
    const media = (found.message.media || []).filter((m) => (m.type === 'image' || m.type === 'sticker') && (!mediaFilter || m.mediaId === mediaFilter));
    if (!media.length) {
      return {
        ok: true, tool: 'wx_get_message_images', chatKey: found.chatKey, msgId, images: [], count: 0,
        notes: [mediaFilter ? '该消息没有这个 mediaId 对应的图片/表情' : '这条消息没有可查看的图片/表情（语音消息请用 wx_transcribe_voice）'],
      };
    }
    const images = [];
    const notes = [];
    const maxImages = WECHAT_MEDIA_LIMITS.maxVisionImages;
    for (const [idx, item] of media.slice(0, maxImages).entries()) {
      const meta = await helper.getMedia(msgId, item.mediaId);
      if (!meta || meta.ok !== true) { notes.push(`${item.type}#${idx + 1} 获取失败（${meta?.code || 'WECHAT_HELPER_ERROR'}）`); continue; }
      const read = mediaStore.readManagedMedia(meta.media.path, WECHAT_MEDIA_LIMITS.imageMaxBytes);
      if (!read.ok) { notes.push(`${item.type}#${idx + 1} 不可读（${read.code}）`); continue; }
      const sniff = sniffImageMime(read.buffer);
      if (!sniff) { notes.push(`${item.type}#${idx + 1} 不是可查看的图片格式，已跳过`); continue; }
      let data = read.buffer;
      let mimeType = sniff;
      let shrunk = false;
      const plan = planVisionImage({ bytes: data.length });
      if (plan.shrink || Math.ceil((data.length * 4) / 3) > VISION_BASE64_MAX) {
        try {
          const cacheDir = path.join(dataRoot, 'wechat', 'media', 'vision-cache');
          const out = shrinkForVision(read.buffer, { cacheDir, maxSide: plan.maxSide });
          if (out && out.ok && out.data) { data = out.data; mimeType = out.mimeType || 'image/jpeg'; shrunk = true; }
        } catch { /* 缩图失败按下方大小上限判断 */ }
        if (!shrunk && Math.ceil((data.length * 4) / 3) > VISION_BASE64_MAX) { notes.push(`${item.type}#${idx + 1} 图片过大且无法压缩到模型可读范围，已跳过`); continue; }
      }
      images.push({ index: idx + 1, kind: item.type, msgId, mediaId: item.mediaId, mimeType, data: data.toString('base64'), bytes: data.length, shrunk });
    }
    if (media.length > maxImages) notes.push(`这条消息有 ${media.length} 张图片/表情，本次只返回前 ${maxImages} 张`);
    return { ok: true, tool: 'wx_get_message_images', chatKey: found.chatKey, msgId, images, count: images.length, total: media.length, notes };
  }

  async function toolListStickers(record, args) {
    const cfg = readConfig();
    const query = typeof args.query === 'string' ? args.query : (typeof args.meaning === 'string' ? args.meaning : (typeof args.keyword === 'string' ? args.keyword : ''));
    let limit = 12;
    if (args.limit !== undefined && args.limit !== null) {
      if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > WECHAT_MEDIA_LIMITS.maxStickerResults) return fail('WECHAT_INVALID_REQUEST', `limit 必须是 1–${WECHAT_MEDIA_LIMITS.maxStickerResults} 的整数`, '默认 12');
      limit = args.limit;
    }
    const res = mediaStore.listStickers({ query, limit, semantic: cfg.stickers.semantic === true });
    if (!res.ok) return res;
    return { ok: true, tool: 'wx_list_stickers', semanticEnabled: cfg.stickers.semantic === true, ...res };
  }

  async function toolSendSticker(record, args) {
    const cfg = readConfig();
    const bad = rejectPathArgs(args, 'wx_send_sticker'); if (bad) return bad;
    const target = resolveTarget(record, cfg, args.chatKey, { forSend: true, defaultToToken: true });
    if (!target.ok) return { ...target, tool: 'wx_send_sticker' };
    const rawRef = args.ref !== undefined ? args.ref : (args.stickerId !== undefined ? args.stickerId : (args.id !== undefined ? args.id : (args.no !== undefined ? args.no : args.sticker)));
    if ((typeof rawRef !== 'string' && typeof rawRef !== 'number') || String(rawRef).trim() === '') {
      return fail('WECHAT_INVALID_REQUEST', '缺少表情库引用（ref / stickerId / no）', '先用 wx_list_stickers 按意思找表情，再用编号（如 "#03" / 3）或 id 发送；不接受路径', { tool: 'wx_send_sticker', chatKey: target.key });
    }
    const ref = String(rawRef).trim();
    if (ref.length > 128 || /[\u0000-\u001f\u007f/\\]/.test(ref)) return fail('WECHAT_INVALID_REQUEST', '表情引用非法', '只接受微信表情库里的编号或 id', { tool: 'wx_send_sticker', chatKey: target.key });
    const resolved = mediaStore.resolveSticker(ref);
    if (!resolved.ok) return { ...resolved, tool: 'wx_send_sticker', chatKey: target.key };
    const out = await withSendLock(() => sendRich(record, cfg, target, { kind: 'sticker', filePath: resolved.path, toolName: 'wx_send_sticker' }));
    if (out.ok === true) { try { mediaStore.markStickerUsed(resolved.entry.id); } catch { /* 计数失败不影响结果 */ } }
    return { ...out, sticker: { id: resolved.entry.id, no: resolved.entry.no, ref: resolved.entry.no ? `#${String(resolved.entry.no).padStart(2, '0')}` : '' } };
  }

  async function toolCollectSticker(record, args) {
    const cfg = readConfig();
    const bad = rejectPathArgs(args, 'wx_collect_sticker'); if (bad) return bad;
    if (typeof args.msgId !== 'string' || !args.msgId.trim() || typeof args.mediaId !== 'string' || !args.mediaId.trim()) {
      return fail('WECHAT_INVALID_REQUEST', '收藏表情必须给 msgId 与 mediaId', '用当前会话收到的图片/表情消息（wx_get_history 的 msgId 与 media.mediaId）；不接受路径', { tool: 'wx_collect_sticker' });
    }
    const src = await resolveReceivedMedia(record, cfg, { msgId: args.msgId, mediaId: args.mediaId, purpose: 'sticker' });
    if (!src.ok) return { ...src, tool: 'wx_collect_sticker' };
    const meaning = typeof args.meaning === 'string' ? args.meaning.slice(0, 120) : (typeof args.description === 'string' ? args.description.slice(0, 120) : '');
    const keywords = Array.isArray(args.keywords) ? args.keywords.filter((k) => typeof k === 'string').slice(0, 8) : [];
    const note = typeof args.note === 'string' ? args.note.slice(0, 200) : '';
    const collected = mediaStore.collectSticker({
      buffer: src.buffer, mime: src.mime, msgId: src.message.msgId, chatType: src.chatType,
      senderName: typeof src.message.senderName === 'string' ? src.message.senderName : '',
      content: meaning, keywords, emotion: typeof args.emotion === 'string' ? args.emotion : '', localNote: note,
    });
    if (!collected.ok) return { ...collected, tool: 'wx_collect_sticker' };
    const e = collected.entry;
    return {
      ok: true, tool: 'wx_collect_sticker', msgId: src.message.msgId, mediaId: args.mediaId.trim(), duplicate: collected.duplicate === true,
      note: collected.duplicate ? '这张表情已经在微信表情库里了（未重复写入）' : '已收藏到微信表情库（只写微信自己的受管目录，不动 QQ 表情库）',
      sticker: { id: e.id, no: e.no, ref: e.ref, emotion: e.emotion, emotionLabel: e.emotionLabel, content: e.content, keywords: e.keywords, usage: e.usage, origin: e.origin, sourceChatType: e.sourceChatType, sourceMsgHash: e.sourceMsgHash, collectedAt: e.collectedAt },
    };
  }

  async function toolSendImage(record, args) {
    const cfg = readConfig();
    const bad = rejectPathArgs(args, 'wx_send_image'); if (bad) return bad;
    const target = resolveTarget(record, cfg, args.chatKey, { forSend: true, defaultToToken: true });
    if (!target.ok) return { ...target, tool: 'wx_send_image' };
    const hasImageId = typeof args.imageId === 'string' && args.imageId.trim() !== '';
    const hasMsgRef = (typeof args.msgId === 'string' && args.msgId.trim() !== '') || (typeof args.mediaId === 'string' && args.mediaId.trim() !== '');
    if (hasImageId && hasMsgRef) return fail('WECHAT_INVALID_REQUEST', 'imageId 与 msgId/mediaId 只能二选一', '受控图片库用 imageId；当前会话收到的图片/表情用 msgId+mediaId', { tool: 'wx_send_image', chatKey: target.key });
    let filePath = ''; let source = '';
    if (hasImageId) {
      const resolved = mediaStore.resolveImage(args.imageId.trim());
      if (!resolved.ok) return { ...resolved, tool: 'wx_send_image', chatKey: target.key };
      filePath = resolved.path; source = 'library';
    } else if (hasMsgRef) {
      if (typeof args.msgId !== 'string' || !args.msgId.trim() || typeof args.mediaId !== 'string' || !args.mediaId.trim()) {
        return fail('WECHAT_INVALID_REQUEST', '按收到的图片发送必须同时给 msgId 与 mediaId', '不允许只给其中一个；不接受路径', { tool: 'wx_send_image', chatKey: target.key });
      }
      const src = await resolveReceivedMedia(record, cfg, { msgId: args.msgId, mediaId: args.mediaId, purpose: 'image' });
      if (!src.ok) return { ...src, tool: 'wx_send_image', chatKey: target.key };
      const saved = mediaStore.saveReceivedMedia({ buffer: src.buffer, mime: src.mime, type: 'image' });
      if (!saved.ok) return { ...saved, tool: 'wx_send_image', chatKey: target.key };
      filePath = saved.path; source = 'received';
    } else {
      return fail('WECHAT_INVALID_REQUEST', 'wx_send_image 必须给受控来源：imageId（受控图片库）或 msgId+mediaId（当前会话收到的图片/表情）', '不收任意本机路径；可先 wx_list_stickers / wx_get_history 找来源', { tool: 'wx_send_image', chatKey: target.key });
    }
    const checked = mediaStore.assertSendableFile('image', filePath);
    if (!checked.ok) return { ...checked, tool: 'wx_send_image', chatKey: target.key };
    return withSendLock(() => sendRich(record, cfg, target, { kind: 'image', filePath: checked.path, toolName: 'wx_send_image' })).then((out) => ({ ...out, source }));
  }

  async function toolTranscribeVoice(record, args) {
    const cfg = readConfig();
    if (!(cfg.voice.asr.enabled === true)) {
      return fail('WECHAT_VOICE_ASR_DISABLED', '语音识别默认关闭（wechat.voice.asr.enabled=false）', '没开语音识别：不会自动转写、不会调用任何外部服务；需要主人在微信页「语音」里开启并配置供应商与 keyRef', { tool: 'wx_transcribe_voice' });
    }
    if (typeof args.msgId !== 'string' || !args.msgId.trim() || typeof args.mediaId !== 'string' || !args.mediaId.trim()) {
      return fail('WECHAT_INVALID_REQUEST', '转写语音必须给当前会话的 msgId 与 mediaId', '用 wx_get_history 里语音消息的 msgId 与 media.mediaId', { tool: 'wx_transcribe_voice' });
    }
    const src = await resolveReceivedMedia(record, cfg, { msgId: args.msgId, mediaId: args.mediaId, purpose: 'transcribe' });
    if (!src.ok) return { ...src, tool: 'wx_transcribe_voice' };
    const cacheKey = crypto.createHash('sha256').update(`${src.message.msgId}|${args.mediaId.trim()}`).digest('hex').slice(0, 24);
    const cacheFile = path.join(dataRoot, 'wechat', 'voice-transcripts.json');
    let cache = {};
    try {
      const read = readJsonFile(cacheFile, null);
      if (read.exists && !read.error && isPlainObject(read.value) && isPlainObject(read.value.items)) cache = read.value.items;
    } catch { cache = {}; }
    if (cache[cacheKey] && typeof cache[cacheKey].text === 'string' && cache[cacheKey].text) {
      return { ok: true, tool: 'wx_transcribe_voice', msgId: src.message.msgId, mediaId: args.mediaId.trim(), transcript: cache[cacheKey].text, provider: cache[cacheKey].provider || '', model: cache[cacheKey].model || '', cached: true, durationMs: src.media.durationMs || 0 };
    }
    const asr = await transcribeWithAsr({
      asrConfig: cfg.voice.asr, audioPath: src.helperPath, buffer: src.buffer, mime: src.mime,
      env: voiceOptions.env || process.env, dshHome: voiceOptions.dshHome || '', credentials: voiceOptions.credentials || null,
      fetchImpl: voiceOptions.fetchImpl || globalThis.fetch, baseUrl: voiceOptions.asrBaseUrl || '', timeoutMs: voiceOptions.asrTimeoutMs || 30000,
    });
    if (!asr || asr.ok !== true) {
      return { ...(asr || fail('WECHAT_VOICE_ASR_FAILED', '语音转写失败', '稍后重试；不会编造转写内容')), tool: 'wx_transcribe_voice' };
    }
    try {
      const nowAt = nowMs();
      const items = Object.entries(cache); // 保持最近 200 条
      cache[cacheKey] = { text: asr.transcript, provider: asr.provider, model: asr.model, at: nowAt };
      const keys = Object.keys(cache);
      if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete cache[k];
      ensurePrivateDir(path.dirname(cacheFile));
      atomicWriteJsonFile(cacheFile, { version: 1, updatedAt: nowAt, items: cache, _count: items.length });
    } catch { /* 缓存写失败不影响已得到的转写结果 */ }
    return { ok: true, tool: 'wx_transcribe_voice', msgId: src.message.msgId, mediaId: args.mediaId.trim(), transcript: asr.transcript, provider: asr.provider, model: asr.model, cached: false, durationMs: src.media.durationMs || 0 };
  }

  async function toolSendVoice(record, args) {
    const cfg = readConfig();
    if (!(cfg.voice.tts.enabled === true)) {
      return fail('WECHAT_VOICE_TTS_DISABLED', '语音回复默认关闭（wechat.voice.tts.enabled=false）', '需要主人在微信页「语音」里开启语音回复并配置可用合成（本机 voxd 语音服务或供应商 keyRef）后再用；不会偷偷合成/发送', { tool: 'wx_send_voice' });
    }
    const bad = rejectPathArgs(args, 'wx_send_voice'); if (bad) return bad;
    const target = resolveTarget(record, cfg, args.chatKey, { forSend: true, defaultToToken: true });
    if (!target.ok) return { ...target, tool: 'wx_send_voice' };
    if (typeof args.text !== 'string' || !args.text.trim()) return fail('WECHAT_INVALID_REQUEST', 'wx_send_voice 需要非空 text', '给要说的文字（≤500 字）；不会发送空语音', { tool: 'wx_send_voice', chatKey: target.key });
    const text = args.text.trim();
    if (Array.from(text).length > WECHAT_MEDIA_LIMITS.ttsMaxChars) {
      return fail('WECHAT_VOICE_TEXT_TOO_LONG', `语音文本超过 ${WECHAT_MEDIA_LIMITS.ttsMaxChars} 字上限`, '缩短内容，或改用文字回复', { tool: 'wx_send_voice', chatKey: target.key });
    }
    if (SENSITIVE_RE.test(text)) {
      const d = defaultDetail('WECHAT_SENSITIVE_BLOCKED');
      return fail('WECHAT_SENSITIVE_BLOCKED', d.error, d.hint, { tool: 'wx_send_voice', chatKey: target.key });
    }
    const voiceDailyMax = Number.isInteger(Number(options.voiceDailyMax)) && Number(options.voiceDailyMax) > 0 ? Number(options.voiceDailyMax) : 20;
    const cap = limiter.checkDaily('sendVoice', voiceDailyMax);
    if (!cap.allowed) return fail('WECHAT_DAILY_LIMIT', '语音回复达到今日上限', `今天最多 ${cap.maxPerDay} 条语音；明天再试或改发文字`, { tool: 'wx_send_voice', chatKey: target.key, retryAfterMs: cap.retryAfterMs });
    const synth = await synthesizeWithTts({
      ttsConfig: cfg.voice.tts, text, outDir: mediaStore.paths.voiceOutDir,
      fetchImpl: voiceOptions.fetchImpl || globalThis.fetch, env: voiceOptions.env || process.env,
      dshHome: voiceOptions.dshHome || '', credentials: voiceOptions.credentials || null,
      baseUrl: voiceOptions.ttsBaseUrl || '', timeoutMs: voiceOptions.ttsTimeoutMs || 60000,
      character: voiceOptions.character || '', style: voiceOptions.style || null,
    });
    if (!synth || synth.ok !== true) return { ...(synth || fail('WECHAT_VOICE_TTS_FAILED', '语音合成失败', '不会假装发出语音')), tool: 'wx_send_voice', chatKey: target.key };
    const checked = mediaStore.assertSendableFile('voice', synth.path);
    if (!checked.ok) return { ...checked, tool: 'wx_send_voice', chatKey: target.key };
    const durationMs = Number.isFinite(Number(synth.durationMs)) && Number(synth.durationMs) > 0 ? Math.round(Number(synth.durationMs)) : undefined;
    const out = await withSendLock(() => sendRich(record, cfg, target, { kind: 'voice', filePath: checked.path, durationMs, toolName: 'wx_send_voice' }));
    try { limiter.recordDaily('sendVoice'); } catch { /* ignore */ }
    return { ...out, voice: { provider: synth.provider, durationMs: durationMs || 0, cached: synth.cached === true } };
  }

  async function toolListMoments(record, args) {
    if (args.refresh !== undefined && typeof args.refresh !== 'boolean') return fail('WECHAT_INVALID_REQUEST', 'refresh 必须是布尔值', '不刷新时省略或传 false');
    const res = await moments.list({ refresh: args.refresh === true });
    return { ...res, tool: 'wx_list_moments' };
  }
  async function toolLikeMoment(record, args) {
    const res = await moments.like({ momentId: args.momentId });
    return { ...res, tool: 'wx_like_moment' };
  }
  async function toolCommentMoment(record, args) {
    const res = await moments.comment({ momentId: args.momentId, text: args.text, replyToCommentId: args.replyToCommentId });
    return { ...res, tool: 'wx_comment_moment' };
  }
  async function toolPublishMoment(record, args) {
    const bad = rejectPathArgs(args, 'wx_publish_moment'); if (bad) return bad;
    let imageIds;
    if (args.imageIds !== undefined && args.imageIds !== null) {
      if (!Array.isArray(args.imageIds) || !args.imageIds.every((x) => typeof x === 'string' && x.trim())) return fail('WECHAT_INVALID_REQUEST', 'imageIds 必须是受控图片库 id 字符串数组', '用受控图片库里的 imageId（wxi_…）；不接受路径', { tool: 'wx_publish_moment' });
      imageIds = args.imageIds.map((x) => x.trim());
    }
    const res = await moments.publish({ text: args.text, imageIds });
    return { ...res, tool: 'wx_publish_moment' };
  }

  // ── P74-S5 R14：统一聊天等待工具（走桥接长轮询；等待本身零 token；不发送任何内容） ──────────────
  async function toolWait(record, args) {
    const chatRuntime = options.chatRuntime || null;
    const chatOps = isPlainObject(options.chatOps) ? options.chatOps : {};
    const key = String(record?.key || '');
    const out = (extra) => ({ tool: 'wx_wait_for_messages', chatKey: key, ...extra });
    if (!key) return out(fail('WECHAT_TOKEN_INVALID', '会话令牌无效', '用唤醒提示里的当前会话令牌重新调用'));
    if (!chatRuntime || typeof chatRuntime.beginWait !== 'function') {
      return out(fail('WECHAT_WAIT_UNAVAILABLE', '统一聊天引擎未接入，未等待', '如实告诉主人；不要假装已等待或已收消息'));
    }
    const timeoutRaw = args.timeoutMs;
    let timeoutMs;
    if (timeoutRaw !== undefined && timeoutRaw !== null) {
      const n = Number(timeoutRaw);
      if (!Number.isFinite(n) || n < 1000) return out(fail('WECHAT_WAIT_INVALID', 'timeoutMs 必须是 >= 1000 的毫秒数', '省略默认等满剩余静默预算（最多 5 分钟）；可传更小的值只等一小段'));
      timeoutMs = Math.min(300000, Math.round(n));
    }
    const followRaw = args.followUpAfterMs;
    let followUpAfterMs;
    if (followRaw !== undefined && followRaw !== null) {
      const n = Number(followRaw);
      if (!Number.isFinite(n) || n < 1000) return out(fail('WECHAT_WAIT_INVALID', 'followUpAfterMs 必须是 >= 1000 的毫秒数', '补发提醒必须早于静默结束；不填就是普通等待'));
      followUpAfterMs = Math.round(n);
    }
    let res;
    try {
      // 在任何睡眠门之外单独处理：等待中入睡 → 引擎只排队不投递；醒来后若仍在等待会收到排队事件。
      res = await chatRuntime.beginWait(key, { timeoutMs, ...(followUpAfterMs !== undefined ? { followUpAfterMs } : {}), channel: 'wechat' });
    } catch {
      return out(fail('WECHAT_WAIT_FAILED', '等待异常', '稍后重试；不要假装收到新消息'));
    }
    if (!res || res.ok === false) {
      const code = String(res?.code || 'WECHAT_WAIT_FAILED');
      return out({ ...res, ok: false, code, error: res?.error || '本次等待未进行', hint: code === 'ALREADY_WAITING' ? '该会话已有一个等待中的调用，请等它返回' : (code === 'FOLLOW_UP_LIMIT' ? '对方上次发言后已补发 2 次（上限）；等对方新消息清零后再排' : (code === 'FOLLOW_UP_AFTER_SILENCE' ? '补发提醒必须早于 5 分钟静默结束' : '按提示调整参数')) });
    }
    const events = Array.isArray(res.events) ? res.events : [];
    const followUpDue = res.followUpDue === true || events.some((e) => e && e.kind === 'follow_up_due');
    const terminal = res.terminal === true;
    // 等待期间新入站的完整消息：从微信运行时取该会话的未读（等待开始前已交付给本回合的批次不在其中），
    // 随工具结果交给模型并从 unread 移除（不会在下次唤醒重复倒给模型）。
    let newMessages = [];
    try {
      if (!terminal && typeof chatOps.readUnread === 'function') {
        const box = await chatOps.readUnread(key);
        const list = Array.isArray(box?.messages) ? box.messages : [];
        newMessages = list.map((m) => ({
          msgId: m.msgId, senderId: m.senderId, senderName: m.senderName, text: m.text,
          timestamp: m.timestamp, mentionedMe: m.mentionedMe === true, quotedMe: m.quotedMe === true,
        }));
        const ids = list.map((m) => m.msgId).filter(Boolean);
        if (ids.length && typeof chatOps.ackDelivered === 'function') await chatOps.ackDelivered(key, ids);
      }
    } catch { newMessages = []; }
    const engineEvents = events.filter((e) => e && e.kind !== 'inbound');
    const remaining = Number.isFinite(Number(res.state?.silenceDeadlineAt)) ? Math.max(0, Number(res.state.silenceDeadlineAt) - nowMs()) : Number(res.remainingSilenceMs) || 0;
    const message = terminal
      ? `连续 5 分钟没有新消息：本轮已静默结束（${res.reason === 'closed' ? '本轮对话已关闭' : 'silence-expired'}）。不要发消息、不要补“拜拜”，直接结束本回合；对方之后发新消息会照常叫醒你。`
      : followUpDue
        ? '补发提醒：对方还没有新消息。要不要补一句由你决定——想发就用 wx_reply / wx_send_message（内容由你定），不想发也可以继续等或结束本轮；代码不会自动生成或发送。'
        : newMessages.length
          ? '等到新消息了：读完再决定怎么回（继续等、回复或结束本轮都可以）。'
          : res.timedOut
            ? `你选择等待的这段时间没有新消息（还没到 5 分钟静默结束，剩余约 ${Math.ceil(remaining / 1000)} 秒）。可以继续等、决定补一句，或结束本轮。`
            : '等待返回。';
    return out({
      ok: true, waitedMs: Number.isFinite(Number(res.waitedMs)) ? Number(res.waitedMs) : undefined,
      terminal, reason: terminal ? (res.reason || 'silence-expired') : 'wait', timedOut: res.timedOut === true,
      followUpDue, followUp: followUpDue ? { count: Number(res.state?.followUpsSinceInbound) || events.find((e) => e.kind === 'follow_up_due')?.count || null, max: 2 } : undefined,
      engineEvents, newMessages, remainingSilenceMs: remaining,
      ...(res.message ? { message: res.message } : {}),
      hint: message,
      ...(followUpAfterMs !== undefined ? { followUpScheduled: true } : {}),
    });
  }

  async function callTool({ name, token, args } = {}) {
    const toolName = typeof name === 'string' ? name : '';
    const input = isPlainObject(args) ? args : {};
    const verify = tokenStore.verifyWechatSessionToken(token);
    if (!verify.ok) {
      const r = fail(verify.code, verify.error, verify.hint);
      return auditResult(toolName || 'unknown', '', r);
    }
    const record = verify.record;
    if (!WECHAT_ALL_TOOL_NAMES.includes(toolName)) {
      return auditResult(toolName || 'unknown', record.key, fail('WECHAT_INVALID_TOOL', `未知的微信工具：${toolName || '（空）'}`, '只支持 19 个微信工具（8 个核心含 wx_wait_for_messages + 富媒体/语音/朋友圈 11 个）；工具名见唤醒提示与工具 schema'));
    }
    try {
      let result;
      switch (toolName) {
        case 'wx_status': result = await toolStatus(record); break;
        case 'wx_list_chats': result = await toolListChats(record); break;
        case 'wx_get_history': result = await toolGetHistory(record, input); break;
        case 'wx_get_chat_members': result = await toolGetMembers(record, input); break;
        case 'wx_reply': result = await toolReply(record, input); break;
        case 'wx_send_message': result = await toolSendMessage(record, input); break;
        case 'wx_mark_read': result = await toolMarkRead(record, input); break;
        case 'wx_wait_for_messages': result = await toolWait(record, input); break;
        case 'wx_get_message_images': result = await toolGetMessageImages(record, input); break;
        case 'wx_list_stickers': result = await toolListStickers(record, input); break;
        case 'wx_send_sticker': result = await toolSendSticker(record, input); break;
        case 'wx_collect_sticker': result = await toolCollectSticker(record, input); break;
        case 'wx_send_image': result = await toolSendImage(record, input); break;
        case 'wx_transcribe_voice': result = await toolTranscribeVoice(record, input); break;
        case 'wx_send_voice': result = await toolSendVoice(record, input); break;
        case 'wx_list_moments': result = await toolListMoments(record, input); break;
        case 'wx_like_moment': result = await toolLikeMoment(record, input); break;
        case 'wx_comment_moment': result = await toolCommentMoment(record, input); break;
        case 'wx_publish_moment': result = await toolPublishMoment(record, input); break;
        default: result = fail('WECHAT_INVALID_TOOL', '未知工具', '');
      }
      return auditResult(toolName, record.key, result);
    } catch {
      log(`[wechat] ${toolName} failed with unexpected error`);
      return auditResult(toolName, record.key, fail('WECHAT_HELPER_ERROR', '微信工具执行异常', '查看桥接日志；不要重复发送未确认消息'));
    }
  }

  return {
    dataRoot,
    paths: {
      tokens: tokenStore.file,
      helper: helper.helperFile || path.join(dataRoot, 'wechat', 'helper.json'),
      outbox: outbox.file,
      outboxPayloads: outbox.payloadFile,
      audit: audit.file,
    },
    tokenStore,
    helper,
    limiter,
    outbox,
    audit,
    mediaStore,
    moments,
    processWechatMomentsAuto: (input) => moments.processAuto(input),
    issueWechatSessionToken: (input) => tokenStore.issueWechatSessionToken(input),
    verifyWechatSessionToken: (token, opts) => tokenStore.verifyWechatSessionToken(token, opts),
    revokeWechatSessionToken: (selector) => tokenStore.revokeWechatSessionToken(selector),
    callTool,
    sendReply: ({ token, text, bubbles, quoteMessageId, chatKey } = {}) => callTool({ name: 'wx_reply', token, args: { text, bubbles, quoteMessageId, ...(chatKey !== undefined ? { chatKey } : {}) } }),
    sendMessage: ({ token, chatKey, text, bubbles, quoteMessageId } = {}) => callTool({ name: 'wx_send_message', token, args: { chatKey, text, bubbles, quoteMessageId } }),
    processWechatOutbox,
    outboxSnapshot: () => outbox.list(),
  };
}
