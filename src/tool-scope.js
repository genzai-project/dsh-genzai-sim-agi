/**
 * @file tool-scope.js
 * @role 按子系统 profile 计算“哪些工具应可见 / 应隐藏”（纯数据，无副作用）。
 * @exports MCP_PREFIX, MCP_SERVER_NAME, TOOL_GENERATION, PAINT_TOOL_PREFIX, PAINT_SERVER_NAME,
 *          GAME_TOOL_PREFIX, GAME_SERVER_NAME, GAME_TOOL_NAMES, GAME_ALLOWED_HOME_TOOL_NAMES,
 *          QQ_TOOL_NAMES, WX_TOOL_NAMES, BILI_TOOL_NAMES, VIDEO_TOOL_NAMES, HOME_TOOL_NAMES, GATEWAY_TOOL_NAMES,
 *          OFFICE_TOOL_NAMES, DOCUMENT_TOOL_NAMES, WEB_TOOL_NAMES, LOCAL_TOOL_NAMES, MODEL_SAFE_EXACT,
 *          DEV_ALLOWED_EXACT, CUA_TOOL_NAMES, QQ_EXTRA_HIDDEN, HIDE_BY_PROFILE, hiddenToolsFor, allowedToolFor,
 *          PROFILES, QQ_SAFE_PREFIXES, DENY_MCP_TOOLS, DENY_HOME_TOOLS, qqAllowedToolFor,
 *          GAME_EXTRA_HIDDEN, gameAllowedToolFor,
 *          WECHAT_ALLOWED_HOME_TOOL_NAMES, WECHAT_EXTRA_HIDDEN, wechatAllowedToolFor,
 *          SELF_WORK_ALLOWED_TOOLS, SELF_WORK_ALLOWED_SUBSYSTEM_ACTIONS, selfWorkToolDecision,
 *          INTENT_ALLOWED_TOOLS, INTENT_ALLOWED_SUBSYSTEM_ACTIONS, INTENT_ALLOWED_INTENT_ACTIONS,
 *          intentToolDecision
 * @note 这里只做“注册期隐藏”的名单与“执行期白名单”的纯判断；两边必须同源，
 *       否则会出现“schema 里看得见、调的时候被拒”的诱导重试（P22 实测 36 个 qq_*）。
 *       名字必须使用 DSH 注册后的全名（MCP 工具带 mcp__genzai__ 前缀，规则见 docs/TOOL-NAMING.md）。
 * @ai 改这个文件前：① 不要在这里读配置/读文件；② 不要删掉 QQ/B站 真正要用的工具；
 *     ③ 新增 MCP 工具时同步名单，test-genzai-tool-surface 会拿 src/mcp-snowluma-safe.js 对账；
 *     ④ 隐藏名单与白名单要一起改，test-genzai-tool-surface 会逐个 profile 对账。
 */

export const MCP_PREFIX = 'mcp__genzai__';
export const MCP_SERVER_NAME = 'genzai';
export const PAINT_TOOL_PREFIX = 'mcp__paint__';
export const PAINT_SERVER_NAME = 'paint';
// P80-S6：游戏子系统自己的 MCP 服务（src/mcp-game-server.js）；工具只给 game profile。
export const GAME_TOOL_PREFIX = 'mcp__game__';
export const GAME_SERVER_NAME = 'game';

/**
 * MCP 工具面“代际”：**工具名前缀/服务名变了，或给主循环增删了工具，就 +1**（P41-fix1 / P46-R3）。
 *
 * 为什么需要：主循环会话按 P14-R2 的设计会跨重启继承，而会话里的工具清单是创建时装配的；
 * 改名前创建的旧会话会继续调用**旧服务前缀**的工具，执行期白名单只认新前缀 → 每次调用都被拒
 * （P41 实测：旧会话 503 处旧名，主循环每 5 分钟醒来撞一次墙）。
 * 同理，给主循环新增工具后旧会话的 schema 里没有它；不换代模型永远看不到（P46-R3 新增
 * `home_console_say` 时 2→3；P53-R3 新增 `video_cli` 时 3→4）。
 * P54-R14 新增 `home_music`（主循环/B站 深度听音乐 + 念笔记）时 4→5。
 * P55-R5 新增 `home_qq_note`（主循环/QQ 读写本会话技巧文件）时 5→6。
 * P56-R6b 新增 `home_mobile_send`（主循环把命令产物发到主人手机）时 6→7。
 * P66-R21 新增 `home_pet`（主循环让桌宠说/做/安静/偷看）时 7→8。
 * P67-S3 新增 `home_eye`（主循环看桌面摘要/打码截图）时 8→9。
 * P71-S8 新增 DSH 原生 `cua_run_code`（主循环在电脑权限租约有效时使用）时 9→10。
 * 主循环启动时比对 `mainSessionToolGen` 与本值；不一致就归档旧会话、建新会话。
 * QQ 已有 preset 变化清映射的机制，这里只补主循环这一条。
 */
// P74-R7：home_subsystem 动作变化（去 wake，新增 alarm-add/update/cancel/list；sleep 语义改为真睡）→ 旧主循环会话按代际退役，避免幽灵 schema。
// P74-S5（R14）：微信新增 wx_wait_for_messages 工具 → 工具代际 13 → 14（旧微信会话按代际退役，避免旧 schema 没有等待工具）。
// P74-S7 R22：工具面最小化（QQ/微信移除弹窗提问/待办/第三方压缩/旧收尾，QQ 修正 home_language_mode，
// 微信按语音/朋友圈开关下发，主循环新增 checkpoint 动作属后续同代）→ 14 → 15；各面预设指纹同步含本值。
// P76-S2 新增主循环唯一统一能力入口 `home_capability`（list/run/status/cancel；仅 main）→ 15 → 16。
// P80-S6 新增主循环的游戏面入口 `home_game`（status/detect/start/stop/switch/settings/recap；仅 main）→ 16 → 17。
// （game profile 的 `mcp__game__game_*` 是另一个 MCP 服务，不占主循环 schema，但工具代际按代际定义统一 +1。）
export const TOOL_GENERATION = 17;

/**
 * 支持的 genzai profile；genzai-tool-restrict 的 config.profile 只认这些值。
 * QQ 走 qq-tool-restrict；P73 起微信走 wechat-tool-restrict（wechat profile 的规则也在这里同源）。
 */
export const PROFILES = Object.freeze(['main', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'game', 'dev']);

/** QQ 工具（不含 bili_cli）；来源：src/mcp-snowluma-safe.js 的 server.tool('qq_*')。 */
export const QQ_TOOL_NAMES = Object.freeze([
  'qq_status',
  'qq_list_groups',
  'qq_get_group_members',
  'qq_get_group_history',
  'qq_send_group_message',
  'qq_reply',
  'qq_send_private_message',
  'qq_get_prompt',
  'qq_get_context_snapshot',
  'qq_read',
  'qq_get_unread_messages',
  'qq_get_recent_messages',
  'qq_social_state',
  'qq_mark_read',
  'qq_close_conversation',
  'qq_reply_and_finish',
  'qq_set_wake_config',
  'qq_send_burst',
  'qq_send_message',
  'qq_send_file',
  'qq_send_poke',
  'qq_wait_for_messages',
  'qq_report_feedback',
  'qq_get_my_recent_messages',
  'qq_get_message_detail',
  'qq_get_active_members',
  'qq_memory_append',
  'qq_memory_query',
  'qq_memory_remove',
  'qq_memory_clear',
  'qq_get_message_images',
  'qq_list_stickers',
  'qq_get_sticker_image',
  'qq_send_sticker',
  'qq_collect_sticker',
  'qq_send_voice',
  'qq_list_voices',
  'qq_get_self_image',
  'qq_sticker_note',
  'qq_set_sticker_remark',
  'qq_get_forward_msg',
].map((name) => `${MCP_PREFIX}${name}`));

/**
 * P73：微信面工具名单（全名 mcp__genzai__wx_*；共 19 个 + home_wechat_note = 20 个，见计划 §3.4）。
 * S2 只登记名单/守卫；真正的 MCP 注册在 S4（核心/小抄）与 S6（富媒体/朋友圈）。
 * P74-S5（R14）：新增 wx_wait_for_messages（统一聊天等待/补发提醒；桥接长轮询）。
 */
export const WX_TOOL_NAMES = Object.freeze([
  'wx_status',
  'wx_list_chats',
  'wx_get_history',
  'wx_get_chat_members',
  'wx_reply',
  'wx_send_message',
  'wx_mark_read',
  'wx_wait_for_messages',
  'wx_get_message_images',
  'wx_list_stickers',
  'wx_send_sticker',
  'wx_collect_sticker',
  'wx_send_image',
  'wx_transcribe_voice',
  'wx_send_voice',
  'wx_list_moments',
  'wx_like_moment',
  'wx_comment_moment',
  'wx_publish_moment',
].map((name) => `${MCP_PREFIX}${name}`));

/** B站 专用工具：只给 B站，主循环/QQ/工作都不能有。 */
export const BILI_TOOL_NAMES = Object.freeze([`${MCP_PREFIX}bili_cli`]);

/** 视频工具：只给主循环 / B站（B站 看片、主循环听/识曲/本地库）。 */
export const VIDEO_TOOL_NAMES = Object.freeze([`${MCP_PREFIX}video_cli`]);

/**
 * P80-S6：游戏面工具（`mcp__game__*`；服务 = src/mcp-game-server.js）。
 * 只给 game profile；主循环/QQ/微信/B站/工作/画画/开发连 schema 都没有。
 * 这些工具只经游戏内模组/MCP 看·说·动，不模拟键鼠（拍板 D7）。
 */
export const GAME_TOOL_NAMES = Object.freeze([
  'game_status',
  'game_brief',
  'game_state',
  'game_events',
  'game_say',
  'game_look',
  'game_action',
  'game_mode',
  'game_recap',
  'game_call',
].map((name) => `${GAME_TOOL_PREFIX}${name}`));

/**
 * P80-S6：game profile 允许的 home_* （只读角色之家 + 自己的命令回写/提问 + 邮箱 + 记忆/技巧）。
 * 没有 home_game（那是主循环的控制面）、没有 qq_ 与 wx_ 家族、bili_cli、paint_ 系列、CUA、本地工具、联网。
 */
export const GAME_ALLOWED_HOME_TOOL_NAMES = Object.freeze([
  'home_character_card',
  'home_inner_state',
  'home_skill',
  'home_subsystem',
  'home_command',
  'home_token',
  'home_mailbox',
  'home_prompt',
  'home_memory_deep',
  'home_memory_access',
  'home_local_text',
].map((name) => `${MCP_PREFIX}${name}`));

/** 角色之家工具：四个子系统都可能读，按 profile 只藏其中个别项。 */
export const HOME_TOOL_NAMES = Object.freeze([
  'home_character_card',
  'home_inner_state',
  'home_skill',
  'home_skill_admin',
  'home_subsystem',
  'home_command',
  'home_token',
  'home_mailbox',
  'home_prompt',
  'home_language_mode',
  'home_work_fs',
  'home_memory_deep',
  'home_memory_access',
  'home_local_text',
  // P46-R3：主循环在控制台对主人说话；只给 main，其它 profile 注册期隐藏。
  'home_console_say',
  // P54-R14：深度听音乐/念笔记；只给 main/bili，其它 profile 注册期隐藏。
  'home_music',
  // P55-R5：本会话技巧（群黑话/私聊口癖）；只给 main/qq，其它 profile 注册期隐藏。
  'home_qq_note',
  // P73：微信版会话小抄（wechat-notes）；只给 main/wechat，其它 profile 注册期隐藏。
  'home_wechat_note',
  // P56-R6b：把命令产物（图片）发到主人手机；只给 main，其它 profile 注册期隐藏。
  'home_mobile_send',
  // P66-R21：主循环让桌宠说/做/安静/偷看；只给 main，其它 profile 注册期隐藏。
  'home_pet',
  // P67-S3：主循环看桌面摘要/打码截图；只给 main，其它 profile 注册期隐藏。
  'home_eye',
  // P76-S2：统一能力入口（列能力/执行/查状态/取消）；只给 main，其它 profile/QQ/微信注册期隐藏+执行拒绝。
  'home_capability',
  // P80-S6：游戏面入口（状态/探活/起停/切换/设置/复盘）；只给 main，其它 profile 注册期隐藏+执行拒绝。
  'home_game',
].map((name) => `${MCP_PREFIX}${name}`));

/**
 * P73：微信面允许的 home_*（只读 + 申请；没有本地工具、没有 qq_note、没有语言模式）。
 * 与 QQ 同档：角色卡/内心（只读+request）、技巧（只读+request）、子系统、命令（只回写/ask）、
 * 令牌、信箱、提示词、自己范围记忆、本地文字、自己的会话小抄。
 */
export const WECHAT_ALLOWED_HOME_TOOL_NAMES = Object.freeze([
  'home_character_card',
  'home_inner_state',
  'home_skill',
  'home_subsystem',
  'home_command',
  'home_token',
  'home_mailbox',
  'home_prompt',
  'home_memory_deep',
  'home_memory_access',
  'home_local_text',
  'home_wechat_note',
].map((name) => `${MCP_PREFIX}${name}`));

/** Office 工具：工作子系统与开发会话可用；主循环/QQ/B站 不该看到。 */
export const OFFICE_TOOL_NAMES = Object.freeze([
  'office_open',
  'office_read',
  'office_edit',
  'office_render',
  'office_save',
  'office_close',
  'office_status',
  'office_help',
]);

/**
 * DSH 自带文档工具（渲染/转换/重算）。DSH 0.3.0-rc.2 起三件从 office_* 改名为 document_*；
 * dsh-tool-document 仍对老会话声明 office_* 旧名，所以两边按同一套 profile 规则放行/隐藏。
 * 依据：upgrade-guide v0.2.3-alpha.2/office-tools-renamed-document；install 实测。
 */
export const DOCUMENT_TOOL_NAMES = Object.freeze([
  'document_render',
  'document_convert',
  'document_recalculate',
]);

/** SnowLuma 网关探活：只有 B站 需要（P40 起并入主服务，名字为 qq_gateway_status）。 */
export const GATEWAY_TOOL_NAMES = Object.freeze([`${MCP_PREFIX}qq_gateway_status`]);

/** 联网工具（P40 起并入主服务）：主循环/B站/QQ/画画/开发会话可用；工作 guard 拒绝，顺手隐藏。 */
export const WEB_TOOL_NAMES = Object.freeze([
  `${MCP_PREFIX}web_search`,
  `${MCP_PREFIX}web_fetch`,
]);

/** 本地执行/文件工具：工作 1/3 级与开发会话保留；主循环/QQ/B站/工作 2 级隐藏。 */
export const LOCAL_TOOL_NAMES = Object.freeze([
  'read',
  'read_image',
  'write',
  'edit',
  // DSH 0.2.3-alpha.2 起 dsh-tool-fs 默认随 edit 一起提供 apply_patch（以前默认不提供）。
  'apply_patch',
  'str_replace_editor',
  'glob',
  'grep',
  'pwsh',
  'bash',
  'load_workspace_dependencies',
  'working_directory',
]);

/**
 * P71-S8：DSH 0.3.0 CUA 工具（原生工具，不是 MCP；主循环在租约有效时可用；其它 profile 一律隐藏+拒绝）。
 * 名字来源：@deepseek-ai/dsh-cua 0.3.0-rc.2（非 ptc preset → cua_run_code；ptc → raw cua）。
 * 主循环主循环/其它 profile 不在 allowedToolFor 里直接放行：放行与租约判定在 genzai-tool-restrict.mjs。
 */
export const CUA_TOOL_NAMES = Object.freeze(['cua_run_code', 'cua']);

/** 无害模型侧工具：所有 profile 都放行（不属于任何子系统能力面）。 */
export const MODEL_SAFE_EXACT = Object.freeze([
  'ask_user_question',
  'todo_write',
  // 第三方上下文压缩（billion-context 注入的全局工具）：只操作上下文，不含本地执行/网络写。
  'compress',
  'decompress',
  'search_context',
  'acp_status',
  'acp_cache',
]);

/** 开发会话（genzai-dev）额外保留的“干活”工具：不碰子系统能力面。 */
export const DEV_ALLOWED_EXACT = Object.freeze([
  'skill',
  'present',
  'job_list', 'job_output', 'job_kill',
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
]);

/**
 * QQ 额外隐藏：Office + 宿主状态 + 工作文件工具 + 工作目录切换。
 * 注意：bili_cli 不放在这里——qq-tool-restrict 有自己的 DENY_MCP_TOOLS 专门处理，
 * 两处都放会让 restrict 调两次，test-qq-tool-restrict-events 会按“1 次”断死。
 */
export const QQ_EXTRA_HIDDEN = Object.freeze([
  // P73：微信专用工具（wx_* 与微信小抄）QQ 永远看不到/调不到。
  ...WX_TOOL_NAMES,
  // P80-S6：游戏面工具只给 game profile。
  ...GAME_TOOL_NAMES,
  `${MCP_PREFIX}home_wechat_note`,
  ...OFFICE_TOOL_NAMES,
  ...DOCUMENT_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  // P71-S8：CUA 是主循环能力，QQ 永不显示/永不调用。
  ...CUA_TOOL_NAMES,
  `${MCP_PREFIX}home_work_fs`,
  `${MCP_PREFIX}home_skill_admin`,
  // P46-R3：控制台发言只给主循环。
  `${MCP_PREFIX}home_console_say`,
  // P54-R14：音乐工具只给 main/bili。
  `${MCP_PREFIX}home_music`,
  // P56-R6b：发到手机只给主循环。
  `${MCP_PREFIX}home_mobile_send`,
  // P66-R21：桌宠动作只给主循环。
  `${MCP_PREFIX}home_pet`,
  // P67-S3：桌宠眼睛（桌面摘要/打码截图）只给主循环。
  `${MCP_PREFIX}home_eye`,
  // P76-S2：统一能力入口只给主循环。
  `${MCP_PREFIX}home_capability`,
  // P74-S7 R22：语言模式只给 B站；旧收尾/设唤醒工具由统一聊天引擎接管，不进 schema/不执行。
  `${MCP_PREFIX}home_language_mode`,
  'working_directory',
]);

const MAIN_EXTRA_HIDDEN = Object.freeze([
  ...WX_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  // P80-S6：游戏面工具只给 game 会话（主循环用 home_game 走控制面，不直接调 game_*）。
  ...GAME_TOOL_NAMES,
  ...OFFICE_TOOL_NAMES,
  ...DOCUMENT_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  // P71-S8：默认隐藏；只有主循环且电脑权限租约有效时，genzai-tool-restrict 才把它从隐藏名单里拿掉。
  ...CUA_TOOL_NAMES,
  `${MCP_PREFIX}home_language_mode`,
  `${MCP_PREFIX}home_work_fs`,
  'working_directory',
]);

const BILI_EXTRA_HIDDEN = Object.freeze([
  ...QQ_TOOL_NAMES,
  ...WX_TOOL_NAMES,
  ...GAME_TOOL_NAMES,
  ...OFFICE_TOOL_NAMES,
  ...DOCUMENT_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  `${MCP_PREFIX}home_work_fs`,
  `${MCP_PREFIX}home_memory_access`,
  `${MCP_PREFIX}home_skill_admin`,
  `${MCP_PREFIX}home_console_say`,
  // P55-R5：会话技巧文件只给 main/qq。
  `${MCP_PREFIX}home_qq_note`,
  // P73：微信小抄只给 main/wechat。
  `${MCP_PREFIX}home_wechat_note`,
  // P56-R6b：发到手机只给主循环。
  `${MCP_PREFIX}home_mobile_send`,
  // P66-R21：桌宠动作只给主循环。
  `${MCP_PREFIX}home_pet`,
  // P67-S3：桌宠眼睛只给主循环。
  `${MCP_PREFIX}home_eye`,
  // P76-S2：统一能力入口只给主循环。
  `${MCP_PREFIX}home_capability`,
  // R1 基线发现：B站 schema 里能看到 working_directory（执行期 guard 会拒，但白占 token）。
  'working_directory',
]);

const PAINT_EXTRA_HIDDEN = Object.freeze([
  ...QQ_TOOL_NAMES,
  ...WX_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  ...VIDEO_TOOL_NAMES,
  ...GAME_TOOL_NAMES,
  ...OFFICE_TOOL_NAMES,
  ...DOCUMENT_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  ...LOCAL_TOOL_NAMES,
  `${MCP_PREFIX}home_work_fs`,
  `${MCP_PREFIX}home_memory_access`,
  `${MCP_PREFIX}home_skill_admin`,
  `${MCP_PREFIX}home_language_mode`,
  `${MCP_PREFIX}home_console_say`,
  // P54-R14：音乐工具只给 main/bili。
  `${MCP_PREFIX}home_music`,
  // P55-R5：会话技巧文件只给 main/qq。
  `${MCP_PREFIX}home_qq_note`,
  `${MCP_PREFIX}home_wechat_note`,
  // P56-R6b：发到手机只给主循环。
  `${MCP_PREFIX}home_mobile_send`,
  // P66-R21：桌宠动作只给主循环。
  `${MCP_PREFIX}home_pet`,
  // P67-S3：桌宠眼睛只给主循环。
  `${MCP_PREFIX}home_eye`,
  // P76-S2：统一能力入口只给主循环。
  `${MCP_PREFIX}home_capability`,
  'working_directory',
  // 画画只需要画笔工具；DSH 的 MCP 资源工具不在白名单，隐藏掉避免反复撞拒绝。
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);

const WORK_EXTRA_HIDDEN = Object.freeze([
  ...QQ_TOOL_NAMES,
  ...WX_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  ...VIDEO_TOOL_NAMES,
  ...GAME_TOOL_NAMES,
  ...WEB_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  `${MCP_PREFIX}home_language_mode`,
  `${MCP_PREFIX}home_memory_access`,
  `${MCP_PREFIX}home_skill_admin`,
  `${MCP_PREFIX}home_console_say`,
  // P54-R14：音乐工具只给 main/bili。
  `${MCP_PREFIX}home_music`,
  // P55-R5：会话技巧文件只给 main/qq。
  `${MCP_PREFIX}home_qq_note`,
  // P73：微信小抄只给 main/wechat。
  `${MCP_PREFIX}home_wechat_note`,
  // P56-R6b：发到手机只给主循环。
  `${MCP_PREFIX}home_mobile_send`,
  // P66-R21：桌宠动作只给主循环。
  `${MCP_PREFIX}home_pet`,
  // P67-S3：桌宠眼睛只给主循环。
  `${MCP_PREFIX}home_eye`,
  // P76-S2：统一能力入口只给主循环。
  `${MCP_PREFIX}home_capability`,
]);

const WORK_SAFE_EXTRA_HIDDEN = Object.freeze([
  ...WORK_EXTRA_HIDDEN,
  ...LOCAL_TOOL_NAMES,
]);

/**
 * 开发会话（genzai-dev，P34-R6 启用）：保留 fs/pwsh/检索/web/Office/技能/任务/子智能体，
 * 藏掉子系统能力面与“少用的编排工具”，目标是工具 schema 比默认会话小 30%。
 */
const DEV_EXTRA_HIDDEN = Object.freeze([
  ...QQ_TOOL_NAMES,
  ...WX_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  ...VIDEO_TOOL_NAMES,
  ...GAME_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  ...HOME_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
  'create_goal', 'get_goal', 'update_goal',
  'workflow', 'ralph',
  'plugin_manager',
  'cordis_inspect',
]);

function uniq(list) {
  return Object.freeze([...new Set(list)]);
}

/**
 * P73：wechat profile 的额外隐藏项 = 一切不属于微信面的工具家族。
 * 与 wechatAllowedToolFor 同源：隐藏名单里不含任何 wechatAllowedToolFor 放行的名字。
 */
export const WECHAT_EXTRA_HIDDEN = Object.freeze([
  ...QQ_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  ...VIDEO_TOOL_NAMES,
  ...GAME_TOOL_NAMES,
  ...OFFICE_TOOL_NAMES,
  ...DOCUMENT_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  ...LOCAL_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  ...HOME_TOOL_NAMES.filter((name) => !WECHAT_ALLOWED_HOME_TOOL_NAMES.includes(name)),
]);

/**
 * P80-S6：game profile 的额外隐藏项 = 一切不属于游戏面的工具家族。
 * 与 gameAllowedToolFor 同源：隐藏名单里不含任何 gameAllowedToolFor 放行的名字。
 */
export const GAME_EXTRA_HIDDEN = Object.freeze([
  ...QQ_TOOL_NAMES,
  ...WX_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  ...VIDEO_TOOL_NAMES,
  ...OFFICE_TOOL_NAMES,
  ...DOCUMENT_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  ...LOCAL_TOOL_NAMES,
  ...WEB_TOOL_NAMES,
  ...CUA_TOOL_NAMES,
  ...HOME_TOOL_NAMES.filter((name) => !GAME_ALLOWED_HOME_TOOL_NAMES.includes(name)),
  'working_directory',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);

/** profile → 额外隐藏的工具全名（不含 RESTRICTED_TOOL_NAMES）。 */
export const HIDE_BY_PROFILE = Object.freeze({
  main: uniq([...QQ_TOOL_NAMES, ...MAIN_EXTRA_HIDDEN]),
  qq: uniq([...QQ_EXTRA_HIDDEN]),
  wechat: uniq([...WECHAT_EXTRA_HIDDEN]),
  bili: uniq([...BILI_EXTRA_HIDDEN]),
  paint: uniq([...PAINT_EXTRA_HIDDEN]),
  work: uniq([...WORK_EXTRA_HIDDEN]),
  'work-safe': uniq([...WORK_SAFE_EXTRA_HIDDEN]),
  'work-danger': uniq([...WORK_EXTRA_HIDDEN]),
  game: uniq([...GAME_EXTRA_HIDDEN]),
  dev: uniq([...DEV_EXTRA_HIDDEN]),
});

/** 未知 profile 按 main 处理（fail-closed 的 guard 仍在）。 */
export function hiddenToolsFor(profile) {
  return HIDE_BY_PROFILE[String(profile ?? '').trim().toLowerCase()] ?? HIDE_BY_PROFILE.main;
}

/**
 * 执行期白名单的纯判断（P34-R2：从 genzai-tool-restrict 迁入，schema 与 guard 同源）。
 * 只回答“这个 profile 能不能用这个工具”；不读配置、不看环境变量。
 * 注意：QQ 的语义不同（qq-tool-restrict 自己导出 allowedToolFor），不要拿 main 的规则套 QQ。
 */
export function allowedToolFor(profile, toolName) {
  const name = String(toolName ?? '');
  if (!name) return false;
  if (['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache'].includes(name)) return false;
  if (MODEL_SAFE_EXACT.includes(name)) return true;
  // P73：微信面的执行期白名单（与 wechat-tool-restrict / MCP 注册期过滤同源）。
  if (profile === 'wechat') return wechatAllowedToolFor(name);
  // P80-S6：游戏面的执行期白名单（与 genzai-tool-restrict / MCP 注册期过滤同源）。
  if (profile === 'game') return gameAllowedToolFor(name);
  if (profile === 'dev') {
    if (DEV_ALLOWED_EXACT.includes(name)) return true;
    if (name.startsWith('office_') || DOCUMENT_TOOL_NAMES.includes(name)) return true;
    if (name.startsWith(`${MCP_PREFIX}web_`)) return true;
    if (LOCAL_TOOL_NAMES.includes(name)) return true;
    return false;
  }
  // 语言模式只给 B站（QQ 走 qq-tool-restrict）；主循环/工作只看技巧库，不拿这个工具。
  if (name === `${MCP_PREFIX}home_language_mode`) return profile === 'bili';
  // 技巧审核台只给主循环；其他 profile 连 schema 都看不到。
  if (name === `${MCP_PREFIX}home_skill_admin`) return profile === 'main';
  // 工作区外文件工具只给工作（2 级/1 级/3 级）；主循环/QQ/B站 都没有。
  if (name === `${MCP_PREFIX}home_work_fs`) return profile === 'work' || profile === 'work-safe' || profile === 'work-danger';
  // P74-R4：主循环转交/快照；普通 QQ/微信会话可 submit 自己的申请 / list 自己的授权；B站/工作/画画不暴露。
  if (name === `${MCP_PREFIX}home_memory_access`) return profile === 'main' || profile === 'qq' || profile === 'wechat';
  // P46-R3：控制台发言只给主循环；其它 profile 连 schema 都看不到。
  if (name === `${MCP_PREFIX}home_console_say`) return profile === 'main';
  // P54-R14：深度听音乐/念笔记只给主循环 / B站。
  if (name === `${MCP_PREFIX}home_music`) return profile === 'main' || profile === 'bili';
  // P55-R5：本会话技巧文件只给主循环；QQ 走 qqAllowedToolFor（同 key 鉴权），其它面连 schema 都没有。
  if (name === `${MCP_PREFIX}home_qq_note`) return profile === 'main';
  // P73：微信小抄只给 main 与 wechat；其它面（含 QQ/B站/工作/画画/开发）连 schema 都没有。
  if (name === `${MCP_PREFIX}home_wechat_note`) return profile === 'main' || profile === 'wechat';
  // P56-R6b：发到主人手机只给主循环（她只发命令产物，不走 QQ/工作/画画）。
  if (name === `${MCP_PREFIX}home_mobile_send`) return profile === 'main';
  // P66-R21：让桌宠说/做/安静/偷看只给主循环；其它面连 schema 都没有。
  if (name === `${MCP_PREFIX}home_pet`) return profile === 'main';
  // P67-S3：看桌面摘要/打码截图只给主循环；其它面连 schema 都没有。
  if (name === `${MCP_PREFIX}home_eye`) return profile === 'main';
  // P76-S2：统一能力入口（含付费适配器闸）只给主循环；其它 profile 连 schema 都没有、执行期也拒绝。
  if (name === `${MCP_PREFIX}home_capability`) return profile === 'main';
  // P80-S6：游戏面控制入口（探活/起停/切换/设置/复盘）只给主循环；game 会话用 game_* 工具，不用这个。
  if (name === `${MCP_PREFIX}home_game`) return profile === 'main';
  if (name.startsWith(PAINT_TOOL_PREFIX)) return profile === 'paint';
  if (name.startsWith(`${MCP_PREFIX}home_`)) return true;
  if (GATEWAY_TOOL_NAMES.includes(name)) return profile === 'bili';
  if (name === `${MCP_PREFIX}bili_cli`) return profile === 'bili';
  // P53-R3：视频工具只给主循环 / B站；QQ/画画/工作/开发都不给。
  if (VIDEO_TOOL_NAMES.includes(name)) return profile === 'main' || profile === 'bili';
  if (name.startsWith(`${MCP_PREFIX}qq_`)) return false;
  // 工作 3 级/1 级保留 Office 工具（可能要写文档）；工作 2 级仍不给。
  if (name.startsWith('office_') || DOCUMENT_TOOL_NAMES.includes(name)) return profile === 'work' || profile === 'work-danger';
  if (name.startsWith(`${MCP_PREFIX}web_`)) return profile === 'main' || profile === 'bili' || profile === 'paint';
  if (LOCAL_TOOL_NAMES.includes(name)) return profile === 'work' || profile === 'work-danger';
  return false;
}

// ── QQ 的纯规则（qq-tool-restrict 与本文件的 MCP 注册期过滤共用）────────────────

/** QQ 允许的 MCP 命名空间前缀。 */
export const QQ_SAFE_PREFIXES = Object.freeze([
  MCP_PREFIX,
]);

/** QQ 必须拒绝的 MCP 工具（B站/视频 专用 / 技巧审核台 / 网关探活）。 */
export const DENY_MCP_TOOLS = Object.freeze([
  `${MCP_PREFIX}bili_cli`,
  ...VIDEO_TOOL_NAMES,
  // P73：wx_* 只给微信面；QQ 的白名单按 MCP 前缀放行，所以必须在这里显式拒绝。
  ...WX_TOOL_NAMES,
  `${MCP_PREFIX}home_skill_admin`,
  // P40：网关探活只给 B站（QQ 用 qq_status），保持改名前行为。
  `${MCP_PREFIX}qq_gateway_status`,
]);

/** 角色之家工具里按 profile 分配的几项：QQ 只读自己的 qq_memory_*。 */
export const DENY_HOME_TOOLS = Object.freeze([
  `${MCP_PREFIX}home_work_fs`,
  // P46-R3：控制台发言只给主循环，QQ 执行期再兜底一次。
  `${MCP_PREFIX}home_console_say`,
  // P54-R14：音乐工具只给 main/bili，QQ 执行期兜底。
  `${MCP_PREFIX}home_music`,
  // P56-R6b：发到手机只给主循环，QQ 执行期兜底。
  `${MCP_PREFIX}home_mobile_send`,
  // P66-R21：桌宠动作只给主循环，QQ 执行期再兜底一次。
  `${MCP_PREFIX}home_pet`,
  // P67-S3：桌宠眼睛只给主循环，QQ 执行期再兜底一次。
  `${MCP_PREFIX}home_eye`,
  // P76-S2：统一能力入口只给主循环，QQ 执行期再兜底一次。
  `${MCP_PREFIX}home_capability`,
  // P80-S6：游戏面控制入口只给主循环，QQ 执行期再兜底一次。
  `${MCP_PREFIX}home_game`,
  // P73：微信小抄只给 main/wechat，QQ 执行期兜底拒绝。
  `${MCP_PREFIX}home_wechat_note`,
  // P74-S7 R22：语言模式只给 B站（R1 审计：QQ 这里曾意外放行）。
  `${MCP_PREFIX}home_language_mode`,
]);

/** QQ 执行期白名单的纯判断（与 genzai 的 allowedToolFor 分开：QQ 的语义不同）。 */
export function qqAllowedToolFor(toolName) {
  const name = String(toolName ?? '');
  if (!name) return false;
  // P74-S7 R22：旧收尾/设唤醒、弹窗提问、待办、第三方压缩不再放行（与注册期/预设同源）。
  const short = name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : name;
  if (['ask_user_question', 'todo_write', 'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache'].includes(short)) return false;
  if (DENY_MCP_TOOLS.includes(name) || DENY_HOME_TOOLS.includes(name)) return false;
  if (MODEL_SAFE_EXACT.includes(name)) return true;
  if (QQ_SAFE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return false;
}

// ── P73：微信的纯规则（wechat-tool-restrict 与本文件的 MCP 注册期过滤共用）──────────

/**
 * 微信执行期白名单（全名；与 schema 隐藏同源）。只放行：
 *   - 自己的 wx_*（18 个）与受限 home_*（11 个，含 home_wechat_note）；
 *   - 只读联网 web_search / web_fetch；
 *   - 无害模型侧工具（ask_user_question / todo_write 等 MODEL_SAFE_EXACT）。
 * 其它一律拒：没有本地工具/Office/CUA/子代理，没有 qq_* / bili_cli / video_cli / paint_*，没有 home_qq_note 等。
 */
export function wechatAllowedToolFor(toolName) {
  const name = String(toolName ?? '');
  if (!name) return false;
  if (['ask_user_question', 'todo_write', 'compress', 'decompress', 'search_context', 'acp_status', 'acp_cache'].includes(name)) return false;
  if (WX_TOOL_NAMES.includes(name)) return true;
  if (WECHAT_ALLOWED_HOME_TOOL_NAMES.includes(name)) return true;
  if (WEB_TOOL_NAMES.includes(name)) return true;
  if (MODEL_SAFE_EXACT.includes(name)) return true;
  return false;
}

// ── P80-S6：游戏面的纯规则（genzai-tool-restrict 与 MCP 注册期过滤共用）────────────

/**
 * 游戏面执行期白名单（全名；与 schema 隐藏同源）。只放行：
 *   - 自己的 `mcp__game__game_*`（10 个：status/brief/state/events/say/look/action/mode/recap/call）；
 *   - 受限 home_*（11 个：角色卡/内心/技巧/子系统/命令回写/令牌/邮箱/提示词/记忆/申请/本地文字）；
 *   - 无害模型侧工具（ask_user_question / todo_write 等 MODEL_SAFE_EXACT）。
 * 其它一律拒：没有 qq_ 与 wx_ 家族、bili_cli、video_cli、paint_ 系列、home_game（主循环控制面）、
 * 没有 CUA / 本地工具 / Office / 联网。游戏里动手只走游戏内模组/MCP，不模拟键鼠。
 */
export function gameAllowedToolFor(toolName) {
  const name = String(toolName ?? '');
  if (!name) return false;
  if (['compress', 'decompress', 'search_context', 'acp_status', 'acp_cache'].includes(name)) return false;
  if (GAME_TOOL_NAMES.includes(name)) return true;
  if (GAME_ALLOWED_HOME_TOOL_NAMES.includes(name)) return true;
  if (MODEL_SAFE_EXACT.includes(name)) return true;
  return false;
}

/**
 * MCP 注册期的 scope 判定（纯函数；src/mcp-snowluma-safe.js 的 toolInScope 直接调它）。
 * scope 为空 = 不过滤；qq/wechat/game 各走自己的白名单；其它走 genzai allowedToolFor。
 */
export function mcpToolInScope(scope, toolName) {
  const s = String(scope ?? '').trim().toLowerCase();
  if (!s) return true;
  const full = String(toolName ?? '').startsWith('mcp__') ? String(toolName) : `${MCP_PREFIX}${toolName}`;
  if (s === 'qq') return qqAllowedToolFor(full);
  if (s === 'wechat') return wechatAllowedToolFor(full);
  if (s === 'game') return gameAllowedToolFor(full);
  return allowedToolFor(s, full);
}

// ── P62-R12：自选任务回合的硬白名单（纯判断；宿主层 guard 与测试共用）────────────────

/**
 * 自选任务回合（`mainEnergyMode` 之外的另一个临时闸）只允许这几个工具。
 * 不新增工具名：`self-task` 是 `home_subsystem` 的动作，`home_command` 只放行 target=paint。
 */
export const SELF_WORK_ALLOWED_TOOLS = Object.freeze([
  `${MCP_PREFIX}home_memory_deep`,
  `${MCP_PREFIX}home_inner_state`,
  `${MCP_PREFIX}home_console_say`,
  `${MCP_PREFIX}home_command`,
  `${MCP_PREFIX}home_subsystem`,
]);

/** 自选任务回合允许的 home_subsystem 动作（wait 收工 / self-task 收尾 / sleep 作息 / checkpoint 台账）。
 *  P75-R4（D5-BP74-01）：wake 已从白名单移除——角色不能自己醒来，只能靠自己的闹铃或主人「立刻唤醒」；
 *  路由层（bridge/routes/subsystems.js）的 403 LIFE_WAKE_FORBIDDEN 兜底保留。 */
export const SELF_WORK_ALLOWED_SUBSYSTEM_ACTIONS = Object.freeze(['wait', 'self-task', 'sleep', 'checkpoint']);

/** 允许的 home_command 动作：create（仅 target=paint）与 list/status 只读。 */
const SELF_WORK_READ_COMMAND_ACTIONS = Object.freeze(['list', 'status']);

function plainArgs(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function deniedSelfWork(reason, hint) {
  return `SELF_WORK_TOOL_DENIED：自选任务时段 ${reason}；${hint}`;
}

/**
 * 自选任务回合的工具闸（纯）：返回 null = 放行，返回字符串 = 拒绝原因（宿主 guard 直接回给模型）。
 *
 * 白名单口径（与 docs/CAPABILITY-MAP 的主循环域一致）：
 *   home_memory_deep / home_inner_state / home_console_say
 *   home_command（只能用 create + target=paint 派本地创作，或 list/status 只读）
 *   home_subsystem（只 wait / self-task / sleep / checkpoint；wake 不允许，醒来只能靠闹铃或主人）
 * 其余一律拒：对外发送（qq_* 与 home_mobile_send）、改配置、删文件、读密钥、web 搜索/抓取、
 * office_*、home_work_fs、bili_cli 等都不在名单里。
 *
 * @param {{name?:string, args?:object}} input `args` 是工具调用参数（ToolExecution.arguments）
 * @returns {string|null}
 */
export function selfWorkToolDecision({ name = '', args = null } = {}) {
  const tool = String(name ?? '');
  if (!SELF_WORK_ALLOWED_TOOLS.includes(tool)) {
    const short = tool.startsWith(MCP_PREFIX) ? tool.slice(MCP_PREFIX.length) : tool;
    return deniedSelfWork(
      `不能用 ${short || '（空工具名）'}`,
      '只能用 home_memory_deep / home_inner_state / home_console_say / home_command(target=paint) / home_subsystem(wait|self-task|sleep|checkpoint)；不想做就 home_subsystem(action="wait")',
    );
  }
  if (tool === `${MCP_PREFIX}home_command`) {
    const input = plainArgs(args);
    const action = String(input.action ?? '').trim();
    const command = plainArgs(input.command);
    const target = String(command.target ?? input.target ?? '').trim();
    if (action === 'create' && target === 'paint') return null;
    if (SELF_WORK_READ_COMMAND_ACTIONS.includes(action)) return null;
    return deniedSelfWork(
      `home_command 只能创建 target=paint 的本地创作，或 list/status 只读（收到 action=${action || '空'}${target ? `, target=${target}` : ''}）`,
      '产物进 chengping，不自动发布；不要派 QQ/B站/工作命令',
    );
  }
  if (tool === `${MCP_PREFIX}home_subsystem`) {
    const action = String(plainArgs(args).action ?? '').trim();
    if (SELF_WORK_ALLOWED_SUBSYSTEM_ACTIONS.includes(action)) return null;
    return deniedSelfWork(
      `home_subsystem 只允许 wait / self-task / sleep / checkpoint（收到 ${action || '空'}；wake 已禁用，醒来只能靠闹铃或主人「立刻唤醒」）`,
      '自选时间不做启停子系统/交接/改心跳；做完用 action="self-task" 收尾',
    );
  }
  return null;
}

// ── P63-R5：自主意图回合的硬白名单（纯判断；宿主层 guard 与测试共用）────────────────

/**
 * 意图回合只允许：`home_subsystem`（intent 动作 / wait 收工）与 `home_inner_state`（只读）。
 * 不新增工具名：intent 是 `home_subsystem` 的动作，不是新工具。
 */
export const INTENT_ALLOWED_TOOLS = Object.freeze([
  `${MCP_PREFIX}home_subsystem`,
  `${MCP_PREFIX}home_inner_state`,
]);

/** 意图回合允许的 home_subsystem 动作：intent（提/收）与 wait（收工）。 */
export const INTENT_ALLOWED_SUBSYSTEM_ACTIONS = Object.freeze(['intent', 'wait']);

/**
 * intent 动作里允许的子动作。
 * 意图回合是**没有主人在场**的回合：只允许 today（看一眼）/ propose（提一件），
 * accept/decline/done 必须由主人在聊天里回「行/不行」之后、在正常回合里记录；
 * intent-config 也不在内（意图回合不许改配置）。
 */
export const INTENT_ALLOWED_INTENT_ACTIONS = Object.freeze(['today', 'propose']);

function deniedIntent(reason, hint) {
  return {
    ok: false,
    code: 'INTENT_TURN_TOOL_DENIED',
    error: `INTENT_TURN_TOOL_DENIED：自主意图时段 ${reason}；${hint}`,
    hint,
  };
}

/**
 * 意图回合的工具闸（纯）：返回 `{ok:true}` = 放行，`{ok:false, code, error, hint}` = 拒绝。
 * 只放行 home_subsystem(intent|wait) + home_inner_state(read)；
 * 画画/视频/音乐/QQ/B站/工作/命令/文件/配置一律拒。
 * @param {{name?:string, args?:object}} input `args` 是工具调用参数（ToolExecution.arguments）
 * @returns {{ok:true}|{ok:false, code:string, error:string, hint:string}}
 */
export function intentToolDecision({ name = '', args = null } = {}) {
  const tool = String(name ?? '');
  const hint = '只能用 home_subsystem(action="intent" | "wait") 和 home_inner_state(action="read")；提完立刻 home_subsystem(action="wait")';
  if (!INTENT_ALLOWED_TOOLS.includes(tool)) {
    const short = tool.startsWith(MCP_PREFIX) ? tool.slice(MCP_PREFIX.length) : tool;
    return deniedIntent(`不能用 ${short || '（空工具名）'}`, hint);
  }
  if (tool === `${MCP_PREFIX}home_inner_state`) {
    const action = String(plainArgs(args).action ?? '').trim();
    // 不传 action 时 home_inner_state 默认 read；只读才放行，改内心/申请一律拒。
    if (!action || action === 'read') return { ok: true };
    return deniedIntent(`home_inner_state 只能读（收到 action=${action}）`, '意图回合不改内心/不申请变更，只读一眼就够了');
  }
  // home_subsystem
  const input = plainArgs(args);
  const action = String(input.action ?? '').trim();
  if (!INTENT_ALLOWED_SUBSYSTEM_ACTIONS.includes(action)) {
    return deniedIntent(`home_subsystem 只允许 intent / wait（收到 ${action || '空'}）`, hint);
  }
  if (action === 'intent') {
    const intentAction = String(input.intentAction ?? '').trim();
    if (intentAction && !INTENT_ALLOWED_INTENT_ACTIONS.includes(intentAction)) {
      return deniedIntent(
        `intent 动作只允许 today / propose（收到 ${intentAction}）`,
        'accept/decline/done 要等主人在聊天里回「行/不行」之后、在正常回合里记；意图回合只提一件，然后 home_subsystem(action="wait")',
      );
    }
  }
  return { ok: true };
}
