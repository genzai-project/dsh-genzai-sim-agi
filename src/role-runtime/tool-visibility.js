/**
 * @file src/role-runtime/tool-visibility.js
 * @role P74-S7 R22：按 profile + 角色/场景 + 当前能力开关计算“模型可见且执行期可调”的工具（注册期与 guard 同源）。
 * @exports RETIRED_CONTEXT_TOOLS, QQ_LEGACY_CLOSURE_TOOLS, QQ_STICKER_FLAG_BY_TOOL, QQ_DELIVERY_TOOL,
 *          WECHAT_CAPABILITY_TOOLS, capabilityState, capabilityAllows,
 *          capabilityDeniedTools, effectiveToolAllowed, toolSurfaceFingerprint, visibleToolNames
 * @depends ../tool-scope.js
 * @note 纯函数：配置由调用方传入（MCP 进程/宿主守卫/桥接各自读当前 config 后传入）；不读盘。
 *       静态 profile 白名单仍由 tool-scope.js 负责；这里只加“能力开关/已退役/聊天面无关工具”这一层。
 * @ai 新增开关或可选工具时只改这里 + tool-scope.js 名单；测试见 scripts/test-tool-visibility-p74.mjs。
 */
import {
  QQ_TOOL_NAMES, WX_TOOL_NAMES, MCP_PREFIX, allowedToolFor, qqAllowedToolFor, wechatAllowedToolFor,
} from '../tool-scope.js';

export const RETIRED_CONTEXT_TOOLS = Object.freeze(['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache']);
/**
 * QQ 旧收尾/设唤醒工具（P77-S6 对账）：运行时**实际仍注册、仍可调用**（受 closeConversation/sendMessage/
 * setWakeConfig 开关与 TOOL_PROFILE 约束），只是默认提示词不再要求 —— 见 docs/ROLE-RUNTIME-RELATIONS.md
 * 「chat.qq.legacy-closure：兼容保留 schema/guard」。以前这里的注释写成“不进 schema/不执行”与
 * mcp-snowluma-safe.js / qqAllowedToolFor / 测试（test-qq-model-view、test-mcp-composite-tools）矛盾；
 * 以运行时为准：它们是 legacy 兼容工具，不是 hidden/retired。真实隐藏原因码 qq-legacy-closure 仅保留在码表里。
 */
export const QQ_LEGACY_CLOSURE_TOOLS = Object.freeze(['qq_close_conversation', 'qq_reply_and_finish', 'qq_set_wake_config']);

const QQ_VOICE = Object.freeze(['qq_send_voice', 'qq_list_voices'].map((n) => `${MCP_PREFIX}${n}`));
const QQ_STICKER_FLAG = Object.freeze({
  qq_list_stickers: 'listStickers', qq_get_sticker_image: 'getStickerImage', qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker', qq_sticker_note: 'stickerNote', qq_set_sticker_remark: 'setStickerRemark',
  qq_get_self_image: 'getSelfImage', qq_get_message_images: 'getImages', qq_get_forward_msg: 'getForwardMsg',
});
const QQ_DELIVERY = `${MCP_PREFIX}qq_send_file`;
const WECHAT_TOOLS = Object.freeze({
  asr: `${MCP_PREFIX}wx_transcribe_voice`, tts: `${MCP_PREFIX}wx_send_voice`,
  listMoments: `${MCP_PREFIX}wx_list_moments`, likeMoment: `${MCP_PREFIX}wx_like_moment`,
  commentMoment: `${MCP_PREFIX}wx_comment_moment`, publishMoment: `${MCP_PREFIX}wx_publish_moment`,
});
const QQ_LEGACY = new Set(QQ_LEGACY_CLOSURE_TOOLS.map((n) => `${MCP_PREFIX}${n}`));
const RETIRED = new Set(RETIRED_CONTEXT_TOOLS);
const CHAT_PROFILES = new Set(['qq', 'wechat']);
/** 供 tool-surface-runtime.js 生成精确隐藏原因（单一映射，不在别处再抄一份）。 */
export const QQ_STICKER_FLAG_BY_TOOL = QQ_STICKER_FLAG;
export const QQ_DELIVERY_TOOL = QQ_DELIVERY;
export const WECHAT_CAPABILITY_TOOLS = WECHAT_TOOLS;

/** 当前能力开关快照（纯；缺省值与原业务默认一致，未开的语音/朋友圈/旧收尾默认不下发）。 */
export function capabilityState(config = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const sv = c.socialV2 && typeof c.socialV2 === 'object' ? c.socialV2 : {};
  const tools = sv.tools && typeof sv.tools === 'object' ? sv.tools : {};
  const sticker = sv.sticker && typeof sv.sticker === 'object' ? sv.sticker : {};
  const wx = c.wechat && typeof c.wechat === 'object' ? c.wechat : {};
  const voice = wx.voice && typeof wx.voice === 'object' ? wx.voice : {};
  const moments = wx.moments && typeof wx.moments === 'object' ? wx.moments : {};
  const publish = moments.publish && typeof moments.publish === 'object' ? moments.publish : {};
  return {
    qqVoice: sv.voice?.enabled === true && tools.sendVoice !== false,
    qqSticker: sticker.enabled !== false,
    qqDelivery: tools.sendFile !== false,
    wechatAsr: voice.asr?.enabled === true,
    wechatTts: voice.tts?.enabled === true,
    wechatMomentsRead: moments.read === true,
    wechatMomentLike: moments.read === true && moments.manualLike !== false,
    wechatMomentComment: moments.read === true && moments.manualComment !== false,
    wechatMomentPublish: moments.read === true && moments.manualPublish === true && publish.enabled === true,
    // P76-S2：统一能力入口开关（socialV2.tools.capability，默认开；关=注册期不注册+守卫拒绝，旧工具照常）。
    capabilityTool: tools.capability !== false,
  };
}

function stripPrefix(name) {
  const s = String(name ?? '');
  return s.startsWith(MCP_PREFIX) ? s.slice(MCP_PREFIX.length) : s;
}

/**
 * 能力层判断：返回 false = 即使静态 profile 允许，这个工具当前也不应可见/可调。
 * 对未登记能力开关的工具返回 true（由静态 tool-scope 决定）。
 */
export function capabilityAllows(profile, toolName, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const name = String(toolName ?? '').trim();
  if (!name) return false;
  if (RETIRED.has(name)) return false;
  if ((name === 'ask_user_question' || name === 'todo_write') && CHAT_PROFILES.has(p)) return false;
  const caps = capabilityState(config);
  // P76-S2：统一能力入口只给 main；关掉 socialV2.tools.capability 后连 main 也不可见/不可调（旧工具照常）。
  if (name === `${MCP_PREFIX}home_capability`) return p === 'main' && caps.capabilityTool === true;
  if (p === 'qq') {
    if (name === `${MCP_PREFIX}home_language_mode`) return false;
    if (QQ_VOICE.includes(name)) return caps.qqVoice;
    const short = stripPrefix(name);
    if (Object.prototype.hasOwnProperty.call(QQ_STICKER_FLAG, short)) {
      const flag = QQ_STICKER_FLAG[short];
      const tools = config?.socialV2?.tools && typeof config.socialV2.tools === 'object' ? config.socialV2.tools : {};
      if (tools[flag] === false) return false;
      if (!caps.qqSticker && !['getImages', 'getForwardMsg'].includes(flag)) return false;
    }
    if (name === QQ_DELIVERY) return caps.qqDelivery;
  }
  if (p === 'wechat') {
    if (name === WECHAT_TOOLS.asr) return caps.wechatAsr;
    if (name === WECHAT_TOOLS.tts) return caps.wechatTts;
    if (name === WECHAT_TOOLS.listMoments) return caps.wechatMomentsRead;
    if (name === WECHAT_TOOLS.likeMoment) return caps.wechatMomentLike;
    if (name === WECHAT_TOOLS.commentMoment) return caps.wechatMomentComment;
    if (name === WECHAT_TOOLS.publishMoment) return caps.wechatMomentPublish;
  }
  return true;
}

/** 该能力层额外要 deny 的工具名（供 tools.restrict / guard 与注册期共用）。 */
export function capabilityDeniedTools(profile, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const out = new Set(RETIRED_CONTEXT_TOOLS);
  if (CHAT_PROFILES.has(p)) { out.add('ask_user_question'); out.add('todo_write'); }
  if (p === 'qq') {
    out.add(`${MCP_PREFIX}home_language_mode`);
    for (const n of QQ_VOICE) out.add(n);
    for (const short of Object.keys(QQ_STICKER_FLAG)) out.add(`${MCP_PREFIX}${short}`);
    out.add(QQ_DELIVERY);
  }
  if (p === 'wechat') for (const n of Object.values(WECHAT_TOOLS)) out.add(n);
  // P76-S2：统一能力入口受开关/仅 main 约束（关掉开关后 main 也隐藏+拒绝）。
  if (!capabilityAllows(p, `${MCP_PREFIX}home_capability`, config)) out.add(`${MCP_PREFIX}home_capability`);
  return [...out].filter((name) => !capabilityAllows(p, name, config));
}

/** 静态 profile 白名单 + 能力层 = 最终“可见且可调”。 */
export function effectiveToolAllowed(profile, toolName, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const name = String(toolName ?? '').trim();
  if (!name) return false;
  let base = false;
  if (p === 'qq') base = qqAllowedToolFor(name);
  else if (p === 'wechat') base = wechatAllowedToolFor(name);
  else if (['main', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'dev'].includes(p)) base = allowedToolFor(p, name);
  if (!base) return false;
  return capabilityAllows(p, name, config);
}

/** 供测试/展示：某 profile 当前最终可见的 genzai MCP 工具（不含可选语音/朋友圈等关闭项）。 */
export function visibleToolNames(profile, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const names = [...new Set([...QQ_TOOL_NAMES, ...WX_TOOL_NAMES])];
  return names.filter((name) => effectiveToolAllowed(p, name, config));
}

/** 轻量指纹：工具代际/静态名单/能力开关变化都能让旧 DSH 会话按既有预设指纹机制退役。 */
export function toolSurfaceFingerprint(profile, config = {}) {
  const p = String(profile ?? '').trim().toLowerCase();
  const caps = capabilityState(config);
  const hidden = capabilityDeniedTools(p, config).sort();
  // 不引入 crypto 以保持纯函数；调用方再哈希即可（这里给稳定串）。
  return JSON.stringify({ p, caps, hidden, mask: config?.socialV2?.tools ?? null });
}
