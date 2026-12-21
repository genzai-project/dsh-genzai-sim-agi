/**
 * @file src/tool-surface-rules.js
 * @role P77-S6：工具面的**注册期规则真源**（MCP 注册包装器 / 守卫 / 页面共用；唯一一份）。
 * @exports TOOL_PROFILE_VALUES, TOOL_CONFIG_FLAGS, PROFILE_HIDDEN, CALL_TIME_TOOL_FLAGS, ALL_TOOL_FLAGS,
 *          DEFAULT_TOOL_FLAGS, TOOL_DEFAULTS, resolveToolProfile, profileHiddenFor, flagsForTool, requiredFlagsForTool
 * @depends 无（纯数据/纯函数；不读盘、不读环境、不依赖其它模块）
 * @note 以前这三张表（TOOL_CONFIG_FLAGS / PROFILE_HIDDEN / 默认档位）只写在 mcp-snowluma-safe.js 里，
 *       页面与守卫各猜一份 → 工具页计数与模型实际 schema 不一致（P77-S1 审计）。现在只此一份：
 *       mcp-snowluma-safe.js 的 server.tool 包装器、守卫的 deny/allow、/api/tools 与工具页都走这里。
 * @ai 新增工具或开关：先改 tool-scope.js 名单 → 跑 scripts/gen-tool-registry.mjs 重生成注册表 → 在这里补映射（如有）→ 跑 P77-S6 门禁。
 */

export const TOOL_PROFILE_VALUES = Object.freeze(['full', 'balanced', 'compact']);

/**
 * 工具开关映射（注册期）：工具短名 → socialV2.tools 的 flag（可多个，全部为 true 才注册）。
 * 未登记的工具不看任何 socialV2.tools.* 开关（由静态 profile 名单 + 能力层决定）。
 * 与旧 mcp-snowluma-safe.js 的 TOOL_CONFIG_FLAGS 逐项一致；页面/守卫/测试只认这一份。
 */
export const TOOL_CONFIG_FLAGS = Object.freeze({
  qq_get_prompt: 'getPrompt',
  qq_get_context_snapshot: 'getSnapshot',
  qq_read: 'getSnapshot',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_close_conversation: 'closeConversation',
  qq_reply_and_finish: ['sendMessage', 'closeConversation'],
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_memory_remove: 'memory',
  qq_memory_clear: 'memory',
  home_character_card: 'characterCard',
  home_inner_state: 'innerState',
  home_skill: 'skills',
  home_memory_deep: 'deepMemory',
  home_subsystem: 'subsystems',
  home_command: 'commands',
  home_local_text: 'localText',
  home_capability: 'capability',
  qq_send_voice: 'sendVoice',
  qq_list_voices: 'sendVoice',
  qq_send_file: 'sendFile',
  qq_send_poke: 'sendPoke',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
});

/** 只存在于调用期（桥接 v2ToolEnabled → 403）的开关：关闭不会隐藏工具定义。 */
export const CALL_TIME_TOOL_FLAGS = Object.freeze(['sendGroup', 'sendPrivate', 'reply']);

/** TOOL_CONFIG_FLAGS 用到的全部 flag（去重，稳定顺序）。 */
export const MAPPED_TOOL_FLAGS = Object.freeze([...new Set(Object.values(TOOL_CONFIG_FLAGS).flat())]);

/** 所有真实存在、会被读取的 socialV2.tools flag（映射 + 调用期）。 */
export const ALL_TOOL_FLAGS = Object.freeze([...new Set([...MAPPED_TOOL_FLAGS, ...CALL_TIME_TOOL_FLAGS])]);

/**
 * 出厂默认值（与 src/config-defaults.js / config.example.json 的 socialV2.tools 对账；
 * 测试 test-p77-s6-tools-surface 会直接比对 DEFAULT_CONFIG，漂移即红）。
 * 只有 sendVoice / setStickerRemark 默认关，其余默认开；capability/commands/subsystems 不在默认树里、缺省视为开。
 */
export const DEFAULT_TOOL_FLAGS = Object.freeze(Object.fromEntries(ALL_TOOL_FLAGS.map((flag) => [
  flag, !(flag === 'sendVoice' || flag === 'setStickerRemark'),
])));

/** 工具面相关的其它出厂默认（同样由 P77-S6 门禁与 DEFAULT_CONFIG 对账）。 */
export const TOOL_DEFAULTS = Object.freeze({
  toolProfile: 'balanced',
  socialV2: Object.freeze({
    voiceEnabled: false,
    stickerEnabled: true,
    localTextRoles: Object.freeze({ main: true, work: true, qq: true, bili: true }),
  }),
  wechat: Object.freeze({
    voiceAsrEnabled: false,
    voiceTtsEnabled: false,
    momentsRead: true,
    momentsManualLike: true,
    momentsManualComment: true,
    momentsManualPublish: false,
    momentsPublishEnabled: false,
  }),
});

/** 旧 PROFILE_HIDDEN：按 toolProfile 在**注册期**隐藏的 QQ 读取/列表工具（短名）。 */
export const PROFILE_HIDDEN = Object.freeze({
  balanced: Object.freeze([
    'qq_get_unread_messages', 'qq_get_recent_messages', 'qq_social_state',
    'qq_get_active_members', 'qq_get_my_recent_messages',
  ]),
  compact: Object.freeze([
    'qq_get_unread_messages', 'qq_get_recent_messages', 'qq_social_state',
    'qq_get_active_members', 'qq_get_my_recent_messages',
    'qq_get_group_members', 'qq_get_group_history',
    'qq_list_stickers', 'qq_list_voices',
  ]),
});

/**
 * 生效的 toolProfile：socialV2.toolProfile 非空则用它（未知值收回到 balanced，避免“写错=全开”）；
 * 否则 getSnapshot === false 时回落 full，默认 balanced（与旧 MCP 启动时的判定同义）。
 */
export function resolveToolProfile(config = {}) {
  const sv = config && typeof config === 'object' && config.socialV2 && typeof config.socialV2 === 'object' ? config.socialV2 : {};
  const tools = sv.tools && typeof sv.tools === 'object' ? sv.tools : {};
  const raw = String(sv.toolProfile ?? '').trim().toLowerCase();
  if (raw) return TOOL_PROFILE_VALUES.includes(raw) ? raw : 'balanced';
  return tools.getSnapshot === false ? 'full' : 'balanced';
}

/** 该档位在注册期隐藏的工具短名（full = 空）。 */
export function profileHiddenFor(toolProfile) {
  const tp = String(toolProfile ?? '').trim().toLowerCase();
  if (!tp || tp === 'full') return [];
  return PROFILE_HIDDEN[tp] ?? [];
}

/** 工具短名 → 注册期要求的 flag 数组（空 = 不受任何 tools.* 开关控制）。 */
export function requiredFlagsForTool(rawName) {
  const value = TOOL_CONFIG_FLAGS[String(rawName ?? '')];
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}
