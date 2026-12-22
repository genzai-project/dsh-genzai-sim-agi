/**
 * @file src/role-runtime/tool-catalog.js
 * @role 工具能力目录骨架（P74-R2）：能力 → 现有静态工具 / present profile / 开关落点
 * @exports TOOL_CAPABILITY_STATUSES, PROFILE_SURFACES, TOOL_CAPABILITIES, TOOL_CAPABILITY_IDS,
 *          toolCapabilityDef, isToolCapabilityId, toolCapabilityFor, capabilitiesForProfile,
 *          visibleToolNamesForProfile, TOOL_SCOPE_GENERATION, TOOL_CAPABILITY_NAMES
 * @depends ../tool-scope.js（现有静态名单/代际的唯一真源，仍由它执行注册期/守卫过滤）；
 *          ../subsystems/catalog.js（只用于核对 profile → 子系统 id）
 * @note 本目录是 **P74 目标能力面** 的注册骨架：`presentProfiles` 一律由现有 `tool-scope.js`
 *       的静态名单现场推导（不从别处抄一份），所以它反映“今天实际会下发什么”；
 *       待 S7 接入动态开关后，`switch`/`targetProfiles` 才会被 MCP 注册期/守卫/预设消费。
 *       本轮**不替换** `src/tool-scope.js`，不改任何工具注册/隐藏/拒绝逻辑。
 *       `dev` 是开发规则 profile（当前没有对应 genzai preset），只登记在 PROFILE_SURFACES 为 null。
 * @ai 新增/删除工具名时先改 tool-scope.js（S7 之前仍是执行真源），再同步这里的 tools 分组；
 *     `scripts/test-role-architecture.mjs` 会核对 85 个静态 MCP 工具一个不漏、不重复归属。
 */

import {
  PROFILES,
  TOOL_GENERATION,
  MCP_PREFIX,
  QQ_TOOL_NAMES,
  WX_TOOL_NAMES,
  BILI_TOOL_NAMES,
  VIDEO_TOOL_NAMES,
  HOME_TOOL_NAMES,
  GATEWAY_TOOL_NAMES,
  WEB_TOOL_NAMES,
  LOCAL_TOOL_NAMES,
  OFFICE_TOOL_NAMES,
  DOCUMENT_TOOL_NAMES,
  CUA_TOOL_NAMES,
  MODEL_SAFE_EXACT,
  mcpToolInScope,
  hiddenToolsFor,
} from '../tool-scope.js';
import { SUBSYSTEM_IDS } from '../subsystems/catalog.js';

export const TOOL_CAPABILITY_STATUSES = Object.freeze(['active', 'legacy', 'retire']);

/**
 * 角色运行层的全部工具 profile：tool-scope 的 PROFILES 不含 qq（QQ 走独立 qq-tool-restrict），
 * 但 QQ 也是真实可用的工具面，所以这里把 qq 显式补进总表（不修改 tool-scope 的 PROFILES）。
 */
// P80-S6：加 game（第七个子系统的工具面；只挂 mcp__game__* + 受限 home_*）。
export const TOOL_PROFILES = Object.freeze(['main', 'qq', 'wechat', 'bili', 'paint', 'work', 'work-safe', 'work-danger', 'game', 'dev']);

/** 现有 tool-scope profile → 角色运行层七子系统（dev 为规则 profile，不是角色面）。 */
export const PROFILE_SURFACES = Object.freeze({
  main: 'main',
  qq: 'qq',
  wechat: 'wechat',
  bili: 'bili',
  paint: 'paint',
  work: 'work',
  'work-safe': 'work',
  'work-danger': 'work',
  game: 'game',
  dev: null,
});

export const TOOL_SCOPE_GENERATION = TOOL_GENERATION;

const full = (names) => names.map((name) => (name.startsWith('mcp__') ? name : `${MCP_PREFIX}${name}`));
const named = (prefix, names) => names.map((name) => `${prefix}${name}`);

// QQ 家族的细分（都来自 QQ_TOOL_NAMES 的子集；core 用差集，避免漏工具）。
const QQ_VOICE = named(MCP_PREFIX, ['qq_send_voice', 'qq_list_voices']);
const QQ_MEDIA = named(MCP_PREFIX, [
  'qq_get_message_images', 'qq_list_stickers', 'qq_get_sticker_image', 'qq_send_sticker',
  'qq_collect_sticker', 'qq_get_self_image', 'qq_sticker_note', 'qq_set_sticker_remark',
]);
const QQ_DELIVERY = named(MCP_PREFIX, ['qq_send_file']);
const QQ_MEMORY = named(MCP_PREFIX, ['qq_memory_append', 'qq_memory_query', 'qq_memory_remove', 'qq_memory_clear']);
const QQ_LEGACY_CLOSURE = named(MCP_PREFIX, ['qq_close_conversation', 'qq_reply_and_finish', 'qq_set_wake_config']);
const QQ_SPECIAL = new Set([...QQ_VOICE, ...QQ_MEDIA, ...QQ_DELIVERY, ...QQ_MEMORY, ...QQ_LEGACY_CLOSURE]);
const QQ_CORE = QQ_TOOL_NAMES.filter((name) => !QQ_SPECIAL.has(name));

const WX_CORE = named(MCP_PREFIX, [
  'wx_status', 'wx_list_chats', 'wx_get_history', 'wx_get_chat_members',
  'wx_reply', 'wx_send_message', 'wx_mark_read',
]);
const WX_MEDIA = named(MCP_PREFIX, [
  'wx_get_message_images', 'wx_list_stickers', 'wx_send_sticker', 'wx_collect_sticker', 'wx_send_image',
]);
const WX_VOICE = named(MCP_PREFIX, ['wx_transcribe_voice', 'wx_send_voice']);
const WX_MOMENTS = named(MCP_PREFIX, ['wx_list_moments', 'wx_like_moment', 'wx_comment_moment', 'wx_publish_moment']);
// P74-S5 R14：统一聊天等待工具（桥接长轮询；补发提醒 followUpAfterMs；不自动发送内容）。
const WX_WAIT = named(MCP_PREFIX, ['wx_wait_for_messages']);

const home = (names) => full(names);
const NON_DEV_PROFILES = Object.freeze(TOOL_PROFILES.filter((profile) => profile !== 'dev'));

const DEFAULTS = Object.freeze({
  surface: null,
  tools: Object.freeze([]),
  presentProfiles: null,
  targetProfiles: Object.freeze([]),
  switch: null,
  switchNote: '',
  status: 'active',
  planned: false,
  note: '',
});

function mcpVisibleIn(profile, toolName) {
  if (!toolName.startsWith('mcp__')) return false;
  return mcpToolInScope(profile, toolName) && !hiddenToolsFor(profile).includes(toolName);
}

/** 纯构造：有工具名的能力现场从 tool-scope 推导 presentProfiles；无工具名的（如画画 MCP）显式给。 */
function capability(def) {
  const tools = Object.freeze([...(def.tools ?? [])]);
  const presentProfiles = Object.freeze(def.presentProfiles
    ? [...new Set(def.presentProfiles)]
    : TOOL_PROFILES.filter((profile) => tools.some((tool) => mcpVisibleIn(profile, tool))));
  return Object.freeze({
    ...DEFAULTS,
    ...def,
    tools,
    presentProfiles,
    targetProfiles: Object.freeze([...(def.targetProfiles ?? [])]),
  });
}

/**
 * 工具能力目录。`presentProfiles` 是“今天静态会被 tool-scope 放行/隐藏后的实际面”；
 * `targetProfiles`（若有）是 P74 目标；`switch` 为 null 表示“尚无接入开关，S7 接能力目录时补”。
 */
export const TOOL_CAPABILITIES = Object.freeze([
  // ── QQ ──
  capability({ id: 'chat.qq.core', label: 'QQ 私聊/群聊天核心', surface: 'qq', tools: QQ_CORE,
    note: '核心收发、读取、等待、状态；S5 改造 qq_wait_for_messages 并接入统一聊天引擎（保留兼容入口）。' }),
  capability({ id: 'chat.qq.voice', label: 'QQ 语音', surface: 'qq', tools: QQ_VOICE, switch: 'socialV2.voice.enabled', switchNote: 'R22 已接：默认关，未开不下发；guard 同源拒绝' }),
  capability({ id: 'chat.qq.media', label: 'QQ 图片/表情/贴纸', surface: 'qq', tools: QQ_MEDIA,
    note: '含表情收藏/备注/看图；S7 按能力/开关决定是否下发。' }),
  capability({ id: 'chat.qq.delivery', label: 'QQ 成品交付（只发主人私聊清单）', surface: 'qq', tools: QQ_DELIVERY, switch: 'socialV2.tools.sendFile',
    note: '发送路径受 src/owner-delivery*.js 四道锁；工具名保留。' }),
  capability({ id: 'chat.qq.memory', label: 'QQ 二代轻量记忆（本会话）', surface: 'qq', tools: QQ_MEMORY,
    note: 'activeTopic/pendingThought/memberImpression；S2 纳入统一记忆策略（本会话内围）。' }),
  capability({ id: 'chat.qq.legacy-closure', label: 'QQ 旧收尾/潜水工具（兼容保留，默认手册不再要求）', surface: 'qq', tools: QQ_LEGACY_CLOSURE,
    status: 'legacy', note: 'R22/R24：统一聊天引擎 5 分钟静默/补发接管，默认提示词不再要求；旧调用方兼容保留 schema/guard（最终退场由后续阶段决定）。' }),
  capability({ id: 'chat.qq.gateway', label: 'SnowLuma 网关探活（工具名 qq_*，仅 B站）', surface: 'bili', tools: GATEWAY_TOOL_NAMES }),

  // ── 微信 ──
  capability({ id: 'chat.wechat.core', label: '微信私聊/群聊天核心', surface: 'wechat', tools: WX_CORE,
    note: '19 个 wx_* 里 7 个核心；第 8 个核心 wx_wait_for_messages 登记在 chat.wechat.wait（P74-S5 R14）。' }),
  capability({ id: 'chat.wechat.media', label: '微信图片/表情/富媒体', surface: 'wechat', tools: WX_MEDIA, switch: 'wechat.stickers（语义开关）/受控库',
    note: '真实适配层部分 FEATURE_DISABLED；S7 按开关/能力决定是否下发。' }),
  capability({ id: 'chat.wechat.voice', label: '微信语音（默认关；按开关下发）', surface: 'wechat', tools: WX_VOICE,
    switch: 'wechat.voice.asr.enabled / wechat.voice.tts.enabled', switchNote: 'R22 已接：转写看 asr.enabled，发语音看 tts.enabled；关闭不下发 schema/guard 拒绝' }),
  capability({ id: 'chat.wechat.moments', label: '微信朋友圈（读/赞/评/发；默认关）', surface: 'wechat', tools: WX_MOMENTS,
    switch: 'wechat.moments.read/manualLike/manualComment/manualPublish+publish.enabled', switchNote: 'R22 已接：逐工具按开关下发；发布需同时开 manualPublish 与 publish.enabled' }),
  capability({ id: 'chat.wechat.wait', label: '微信等待与补发提醒', surface: 'wechat', tools: WX_WAIT,
    switchNote: 'P74-S5 R14 已接入：wx_wait_for_messages + 工具代际 14',
    note: '等消息/补发提醒（followUpAfterMs）；桥接长轮询，等待零 token，连续 5 分钟静默自动结束本轮；不自动生成/发送内容。' }),

  // ── B站/视频/画画/工作/联网 ──
  capability({ id: 'bili.cli', label: 'B站 CLI', surface: 'bili', tools: BILI_TOOL_NAMES }),
  capability({ id: 'video.cli', label: '视频/音乐 CLI（主循环与 B站）', tools: VIDEO_TOOL_NAMES }),
  capability({ id: 'paint.cli', label: '画画 MCP 四工具（paint_status/image/video/music）', surface: 'paint',
    presentProfiles: ['paint'], switch: 'subsystems.paint.enabled',
    note: '工具由 src/mcp-paint-server.js 独立注册（mcp__paint__*），不在 genzai 85 个静态名单内。' }),
  capability({ id: 'web.readonly', label: '只读联网（web_search/web_fetch）', tools: WEB_TOOL_NAMES }),
  capability({ id: 'work.local', label: '工作本地执行/文件工具', surface: 'work', tools: LOCAL_TOOL_NAMES,
    presentProfiles: ['work', 'work-danger'], switch: 'subsystems.work.enabled',
    note: 'work-safe 隐藏/拒绝；dev 规则里也允许但无交付 preset。' }),
  capability({ id: 'office.docs', label: '工作 Office/文档工具', surface: 'work',
    tools: [...OFFICE_TOOL_NAMES, ...DOCUMENT_TOOL_NAMES], presentProfiles: ['work', 'work-danger'],
    note: '仅工作 3 级/1 级（work / work-danger）；work-safe 不给。' }),

  // ── 角色之家/共享 home_*（每个工具只归一个能力）──
  capability({ id: 'home.character', label: '角色卡/内心（读与申请）', tools: home(['home_character_card', 'home_inner_state']) }),
  capability({ id: 'home.skill', label: '技巧读取/申请', tools: home(['home_skill']) }),
  capability({ id: 'home.skill-admin', label: '技巧审核台（仅主循环）', surface: 'main', tools: home(['home_skill_admin']) }),
  capability({ id: 'home.subsystem', label: '子系统状态/请求/等待/交接等动作', tools: home(['home_subsystem']),
    note: 'S3 扩展 sleep/wake/闹铃动作时仍复用本工具名（不新增无谓工具名）。' }),
  capability({ id: 'home.command', label: '命令表/审批/派单', tools: home(['home_command']) }),
  capability({ id: 'home.token', label: '用量/额度只读', tools: home(['home_token']) }),
  capability({ id: 'home.mailbox', label: '子系统信箱', tools: home(['home_mailbox']) }),
  capability({ id: 'home.prompt', label: '提示词段读取（按需全文）', tools: home(['home_prompt']) }),
  capability({ id: 'home.language', label: '语言模式（目标只给 B站）', surface: 'bili', tools: home(['home_language_mode']),
    targetProfiles: ['bili'],
    note: 'R1 实测：qqAllowedToolFor 前缀白名单 + QQ_EXTRA_HIDDEN/DENY_HOME_TOOLS 都不含它，当前 QQ 也可见可调；S7 R22 修正。' }),
  capability({ id: 'home.workfs', label: '工作区外文件工具（仅工作）', surface: 'work', tools: home(['home_work_fs']) }),
  capability({ id: 'memory.deep', label: '深度记忆读写/搜索/清单', tools: home(['home_memory_deep']) }),
  capability({ id: 'memory.access', label: '跨会话记忆申请/审批（当前仅主循环）', surface: 'main', tools: home(['home_memory_access']),
    switchNote: 'S2：主循环/主人本人管理员私聊按需直查 + 普通私聊/群申请链路（微信接入、电脑/手机批准）' }),
  capability({ id: 'home.local-text', label: '本地文字模型', tools: home(['home_local_text']) }),
  capability({ id: 'home.console', label: '控制台发言（仅主循环）', surface: 'main', tools: home(['home_console_say']) }),
  capability({ id: 'home.music', label: '深度听音乐/念笔记（主循环与 B站）', tools: home(['home_music']) }),
  capability({ id: 'home.notes-qq', label: 'QQ 会话小抄', surface: 'qq', tools: home(['home_qq_note']) }),
  capability({ id: 'home.notes-wechat', label: '微信会话小抄', surface: 'wechat', tools: home(['home_wechat_note']) }),
  capability({ id: 'home.mobile', label: '把命令产物发到主人手机（仅主循环）', surface: 'main', tools: home(['home_mobile_send']) }),
  capability({ id: 'home.pet', label: '桌宠说/做/安静/电脑任务回报（仅主循环）', surface: 'main', tools: home(['home_pet']) }),
  capability({ id: 'home.eye', label: '桌面摘要/打码截图（仅主循环）', surface: 'main', tools: home(['home_eye']) }),
  // P76-S2：主循环唯一统一能力入口（list/run/status/cancel）；开关关闭=不注册+守卫拒绝，旧工具照常。
  capability({ id: 'chat.home.capability', label: '统一能力入口（仅主循环；列能力/执行/查状态/取消）', surface: 'main', tools: home(['home_capability']),
    switch: 'socialV2.tools.capability', switchNote: 'P76-S2：默认开；关=注册期不注册+守卫拒绝（旧工具照常）' }),
  // P80-S6：游戏面控制入口（探活/起停/切换/设置/复盘）；只给主循环，game 会话用 mcp__game__* 工具。
  capability({ id: 'home.game', label: '游戏面控制（仅主循环；探活/起停/切换/复盘）', surface: 'game', tools: home(['home_game']),
    switchNote: 'P80-S6：默认随游戏子系统开关；关=注册期不注册+守卫拒绝' }),

  // ── 原生/条件/待清退 ──
  capability({ id: 'model.ask-user', label: 'DSH 原生弹窗提问（QQ/微信已移除）', tools: ['ask_user_question'],
    presentProfiles: ['main', 'bili', 'paint', 'work', 'work-safe', 'work-danger'],
    targetProfiles: ['main', 'bili', 'paint', 'work', 'work-safe', 'work-danger'],
    note: '8 个 preset 都挂 tool-ask-user；P74 S7 R21/R22 要求 QQ/微信聊天面移除。' }),
  capability({ id: 'model.todo', label: 'DSH 原生待办（QQ/微信已移除）', tools: ['todo_write'],
    presentProfiles: ['main', 'bili', 'paint', 'work', 'work-safe', 'work-danger'],
    targetProfiles: ['main', 'bili', 'paint', 'work', 'work-safe', 'work-danger'],
    note: '8 个 preset 都挂 tool-todo；P74 S7 要求 QQ/微信聊天面移除。' }),
  capability({ id: 'context.third-party', label: '第三方上下文压缩工具（compress 等）', tools: MODEL_SAFE_EXACT.filter((name) => !['ask_user_question', 'todo_write'].includes(name)),
    status: 'retire', presentProfiles: [], targetProfiles: [],
    note: '仅当第三方压缩插件安装时注入；tool-scope 的 MODEL_SAFE_EXACT 目前对 QQ/微信也放行，S7 R22 要求聊天面移除。' }),
  capability({ id: 'cua.main', label: 'DSH 原生 CUA 电脑操作（仅主循环+租约）', surface: 'main', tools: CUA_TOOL_NAMES,
    presentProfiles: ['main'], targetProfiles: ['main'],
    note: '8 preset 不直接挂 CUA；DSH ui-cua 全局开启时由 genzai-tool-restrict 仅对 main 且 computerLeaseAllowsMain 放行，其它 profile 隐藏/拒绝。' }),
]);

export const TOOL_CAPABILITY_IDS = Object.freeze(TOOL_CAPABILITIES.map((item) => item.id));
export const TOOL_CAPABILITY_NAMES = TOOL_CAPABILITY_IDS;

const CAPABILITY_BY_ID = new Map(TOOL_CAPABILITIES.map((item) => [item.id, item]));
const CAPABILITY_BY_TOOL = (() => {
  const map = new Map();
  for (const cap of TOOL_CAPABILITIES) for (const tool of cap.tools) map.set(tool, cap.id);
  return map;
})();

/** genzai MCP 静态工具全集（来自 tool-scope.js 的各名单，不含原生/本地/paint）。 */
const GENZAI_MCP_TOOL_NAMES = Object.freeze([...new Set([
  ...QQ_TOOL_NAMES,
  ...WX_TOOL_NAMES,
  ...BILI_TOOL_NAMES,
  ...VIDEO_TOOL_NAMES,
  ...HOME_TOOL_NAMES,
  ...GATEWAY_TOOL_NAMES,
  ...WEB_TOOL_NAMES,
])]);

export function toolCapabilityDef(id) {
  return CAPABILITY_BY_ID.get(String(id ?? '').trim()) ?? null;
}

export function isToolCapabilityId(id) {
  return CAPABILITY_BY_ID.has(String(id ?? '').trim());
}

/** 工具名 → 能力 id；未知/未归属返回 null。 */
export function toolCapabilityFor(toolName) {
  return CAPABILITY_BY_TOOL.get(String(toolName ?? '').trim()) ?? null;
}

/** 某 profile 当前静态会下发的 genzai MCP 工具（与 tool-scope 的 allowed + hidden 一致；不含原生/本地/paint）。 */
export function visibleToolNamesForProfile(profile) {
  const p = String(profile ?? '').trim();
  if (!TOOL_PROFILES.includes(p)) return [];
  return GENZAI_MCP_TOOL_NAMES.filter((name) => mcpToolInScope(p, name) && !hiddenToolsFor(p).includes(name));
}

/** 某 profile 的 present 能力（只按能力声明的 presentProfiles，不猜）。 */
export function capabilitiesForProfile(profile) {
  const p = String(profile ?? '').trim();
  return TOOL_CAPABILITIES.filter((cap) => cap.presentProfiles.includes(p));
}

/**
 * 静态校验用的辅助导出：检查能力目录里的工具名是否都属于上述来源、surface 是否合法。
 * （测试也可直接读常量；这里只做纯查询，不读取运行态。）
 */
export function toolCatalogSurfaceIds() {
  return [...SUBSYSTEM_IDS];
}
