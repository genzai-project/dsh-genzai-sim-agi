/* eslint-disable */
/* ============================================================================
 * 自动生成文件 —— 不要手改！
 * 源：src/mcp-snowluma-safe.js（server.tool / registerTool(
 *     'home_capability')）、src/mcp-wechat-tools.js、src/mcp-paint-server.js；
 *     以及 dsh/agent-presets/<preset>/agent.cordis.yml 的 GENZAI_TOOL_SCOPE 与挂载工具包。
 * 重新生成：node scripts/gen-tool-registry.mjs
 * 校验同步：node scripts/gen-tool-registry.mjs --check
 * ========================================================================== */
export const TOOL_REGISTRY_COUNTS = Object.freeze({"genzai":88,"paint":4});
export const GENZAI_MCP_TOOL_META = Object.freeze([
  {
    "rawName": "qq_status",
    "fullName": "mcp__genzai__qq_status",
    "purpose": "查询机器人登录状态与账号（只读）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_gateway_status",
    "fullName": "mcp__genzai__qq_gateway_status",
    "purpose": "检查 SnowLuma（QQ 网关）是否在线（只读探活 get_login_info）…",
    "group": "gateway",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "web_search",
    "fullName": "mcp__genzai__web_search",
    "purpose": "只读联网搜索：优先使用与 DSH 相同的 DeepSeek 联网搜索（结果更准、不把群里的词发给搜索引擎广告网络），不可用时自动回退 Bing。",
    "group": "web",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "web_fetch",
    "fullName": "mcp__genzai__web_fetch",
    "purpose": "只读抓取 HTTP(S) 网页正文，默认返回前 8000 字符；禁止访问内网/本机地址，不执行任何本地操作。",
    "group": "web",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "bili_cli",
    "fullName": "mcp__genzai__bili_cli",
    "purpose": "B站 唯一执行入口：只跑 bili.mjs 已知命令，不过 shell。",
    "group": "bili",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "video_cli",
    "fullName": "mcp__genzai__video_cli",
    "purpose": "视频唯一执行入口：只跑 video.mjs 已知命令，不过 shell。",
    "group": "video",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_list_groups",
    "fullName": "mcp__genzai__qq_list_groups",
    "purpose": "列出机器人所在的群（只读）；带 key+token。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_group_members",
    "fullName": "mcp__genzai__qq_get_group_members",
    "purpose": "列群成员（只读）：key+token+groupId。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_group_history",
    "fullName": "mcp__genzai__qq_get_group_history",
    "purpose": "读群历史消息（只读）；SnowLuma 可能未实现，会返回提示。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_group_message",
    "fullName": "mcp__genzai__qq_send_group_message",
    "purpose": "向群里发一条纯文本；需要引用时传 replyToMessageId。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_reply",
    "fullName": "mcp__genzai__qq_reply",
    "purpose": "引用某条消息回一条文本；只在需要明确“回的是哪条”时用。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_private_message",
    "fullName": "mcp__genzai__qq_send_private_message",
    "purpose": "给好友发私聊；可带 replyToMessageId 引用某条消息。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_prompt",
    "fullName": "mcp__genzai__qq_get_prompt",
    "purpose": "查看当前仿真模式的提示词/角色/工具/唤醒配置（只读）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_context_snapshot",
    "fullName": "mcp__genzai__qq_get_context_snapshot",
    "purpose": "读会话上下文（未读+最近+状态+活跃成员）；精确正文用 qq_get_message_detail。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_read",
    "fullName": "mcp__genzai__qq_read",
    "purpose": "一次读全当前会话（未读+最近+社交状态+活跃成员）；优先用它，别连着调其他读工具。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_unread_messages",
    "fullName": "mcp__genzai__qq_get_unread_messages",
    "purpose": "读未读，不自动标已读；积压时用 afterSeq 从水位补读。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_recent_messages",
    "fullName": "mcp__genzai__qq_get_recent_messages",
    "purpose": "读最近消息（只读）；offset 可扩大范围。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_social_state",
    "fullName": "mcp__genzai__qq_social_state",
    "purpose": "查看会话仿真状态：唤醒配置/未读/上次唤醒/上次发言（只读）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_mark_read",
    "fullName": "mcp__genzai__qq_mark_read",
    "purpose": "把已看到的消息标已读；throughSeq 用 readThroughSeq，别清掉新到的。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_close_conversation",
    "fullName": "mcp__genzai__qq_close_conversation",
    "purpose": "自然收尾这段对话（不是潜水，之后仍会醒）；对方还在提问时别用。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_reply_and_finish",
    "fullName": "mcp__genzai__qq_reply_and_finish",
    "purpose": "回一条并顺手收尾；适合回完这句就结束的情况。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_set_wake_config",
    "fullName": "mcp__genzai__qq_set_wake_config",
    "purpose": "设置唤醒配置：mode、时长、触发条件（@/名字/关键词/提问/拍一拍/概率/指定成员）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_burst",
    "fullName": "mcp__genzai__qq_send_burst",
    "purpose": "群聊分多条发（最多 8 条），桥接按真人间隔；不要拆句刷屏。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_message",
    "fullName": "mcp__genzai__qq_send_message",
    "purpose": "统一发送：字符串=一条、数组=多条（最多 8 条）；中文也必须带引号，不要写裸文本；可引用 replyToMessageId。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_file",
    "fullName": "mcp__genzai__qq_send_file",
    "purpose": "把交付清单里的成品发给主人私聊：list/send/resend/image；只认清单编号，不接受路径。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_poke",
    "fullName": "mcp__genzai__qq_send_poke",
    "purpose": "拍一拍；群聊必传 targetUserId，别频繁。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_wait_for_messages",
    "fullName": "mcp__genzai__qq_wait_for_messages",
    "purpose": "等消息（不耗 token；新消息或明确发给本会话的事件才叫醒你）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_report_feedback",
    "fullName": "mcp__genzai__qq_report_feedback",
    "purpose": "把遇到的问题/困惑反馈给控制台。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_my_recent_messages",
    "fullName": "mcp__genzai__qq_get_my_recent_messages",
    "purpose": "看自己最近发过的话（只读），避免重复。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_message_detail",
    "fullName": "mcp__genzai__qq_get_message_detail",
    "purpose": "看单条消息详情（只读）；正文最多 200 字，长文不是这里读。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_active_members",
    "fullName": "mcp__genzai__qq_get_active_members",
    "purpose": "看最近活跃成员（只读）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_memory_append",
    "fullName": "mcp__genzai__qq_memory_append",
    "purpose": "记一条轻量记忆：进行中的话题/待说的话/对某人的印象。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_memory_query",
    "fullName": "mcp__genzai__qq_memory_query",
    "purpose": "查看本会话轻量记忆（只读）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_memory_remove",
    "fullName": "mcp__genzai__qq_memory_remove",
    "purpose": "删除一条轻量记忆（按原文或名字匹配）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_memory_clear",
    "fullName": "mcp__genzai__qq_memory_clear",
    "purpose": "清空轻量记忆；传类别只清该类。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_character_card",
    "fullName": "mcp__genzai__home_character_card",
    "purpose": "角色卡六维（际/形/喜/识/业/神）：read 读；patch 只写有依据的字段；request 给非主循环用。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_inner_state",
    "fullName": "mcp__genzai__home_inner_state",
    "purpose": "内心/规划与心念：read 默认只给进行中；写默认只回执；view=full 看全量。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_skill",
    "fullName": "mcp__genzai__home_skill",
    "purpose": "技巧库：list/search/read/run/request/results；主循环用 write 沉淀/更新技巧：先查已有、按需 read…",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_skill_admin",
    "fullName": "mcp__genzai__home_skill_admin",
    "purpose": "技巧审核台（仅主循环）：requests/approve/reject。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_subsystem",
    "fullName": "mcp__genzai__home_subsystem",
    "purpose": "子系统（七面，含游戏）：status/wait/checkpoint 轻量台账/sleep+alarm-* 睡眠闹铃/set-rhythm 节奏/start…",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_command",
    "fullName": "mcp__genzai__home_command",
    "purpose": "命令表：主循环创建/派发，子系统回写；list 默认 20 条，status 单条看全量。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_token",
    "fullName": "mcp__genzai__home_token",
    "purpose": "查 token 余额与用量（只读）。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_mailbox",
    "fullName": "mcp__genzai__home_mailbox",
    "purpose": "子系统信箱：主循环/QQ/B站 互发短留言；工作不参与。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_console_say",
    "fullName": "mcp__genzai__home_console_say",
    "purpose": "在控制台对主人说一句话；在群里说话就传 room。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_pet",
    "fullName": "mcp__genzai__home_pet",
    "purpose": "指挥桌宠：说/做动作/安静/偷看，或过来/回去/站/躲/跟随/动作/表情/自拍/报状态/切形态/报电脑任务进度；只给主循环；说话 12 次/小时…",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_eye",
    "fullName": "mcp__genzai__home_eye",
    "purpose": "看桌面：summary=应用/标题/全屏/专注摘要（不截图）；shot=本机打码截图（模型不支持退 OCR）。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_prompt",
    "fullName": "mcp__genzai__home_prompt",
    "purpose": "读规则模块：list 索引，read 正文（id 或 home://prompt/<id>）。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_local_text",
    "fullName": "mcp__genzai__home_local_text",
    "purpose": "把一段文字交给本机小模型（不联网、省钱）：适合草稿/改写/短摘要。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_mobile_send",
    "fullName": "mcp__genzai__home_mobile_send",
    "purpose": "把做好的图片发到主人手机（只发命令产物）：先 list 看编号，再 send item=编号；",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_language_mode",
    "fullName": "mcp__genzai__home_language_mode",
    "purpose": "读语言模式：list/read/examples。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_work_fs",
    "fullName": "mcp__genzai__home_work_fs",
    "purpose": "工作文件层：read/list；write/delete/rename 工作区内直接允许，工作区外需 12 位码。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_music",
    "fullName": "mcp__genzai__home_music",
    "purpose": "音乐：status 看状态；deep 深度听 30 秒（情绪/乐器/流派/描述，第一次会等约 43 秒，用完自动卸）；",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_qq_note",
    "fullName": "mcp__genzai__home_qq_note",
    "purpose": "本会话技巧（群黑话/私聊口癖）：list/read/write/append/remove，只能读写自己 key。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_wechat_note",
    "fullName": "mcp__genzai__home_wechat_note",
    "purpose": "微信会话小抄（词义/口癖/备注）：list/read/write/append/remove。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_memory_deep",
    "fullName": "mcp__genzai__home_memory_deep",
    "purpose": "四层记忆：short 默认给 40 条原文 + 轮次目录（short 也支持 q 搜）；正文用 roundId+full；",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_memory_access",
    "fullName": "mcp__genzai__home_memory_access",
    "purpose": "跨会话记忆申请：普通QQ/微信 submit 提交/list 看自己的授权（正文用 home_memory_deep layer=\"grant\" 读一次）…",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_message_images",
    "fullName": "mcp__genzai__qq_get_message_images",
    "purpose": "取消息里的图片/表情，图片会进视觉上下文。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_list_stickers",
    "fullName": "mcp__genzai__qq_list_stickers",
    "purpose": "列出收藏表情（编号/情绪/描述/关键词）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_sticker_image",
    "fullName": "mcp__genzai__qq_get_sticker_image",
    "purpose": "取收藏表情的图片，会进视觉上下文。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_sticker",
    "fullName": "mcp__genzai__qq_send_sticker",
    "purpose": "发一个收藏表情；不能在同一气泡里附带文字；stickerId 用编号 \"#03\"，或 id/md5/url。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_collect_sticker",
    "fullName": "mcp__genzai__qq_collect_sticker",
    "purpose": "把别人发的表情收藏到自己的收藏；顺手标情绪和内容。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_send_voice",
    "fullName": "mcp__genzai__qq_send_voice",
    "purpose": "发语音：text 现场合成（常用），或 voice 用语音库文件；二选一。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_list_voices",
    "fullName": "mcp__genzai__qq_list_voices",
    "purpose": "看语音库里可发的音频（名字/时长/大小）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_self_image",
    "fullName": "mcp__genzai__qq_get_self_image",
    "purpose": "看自己的形象图（被问长相/要自拍时）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_sticker_note",
    "fullName": "mcp__genzai__qq_sticker_note",
    "purpose": "给收藏表情记本地语义（情绪/内容/关键词）；不改官方备注。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_set_sticker_remark",
    "fullName": "mcp__genzai__qq_set_sticker_remark",
    "purpose": "改收藏表情的官方备注（写操作，默认需管理员开启）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "qq_get_forward_msg",
    "fullName": "mcp__genzai__qq_get_forward_msg",
    "purpose": "读合并转发/聊天记录（只读，是 QQ 记录）。",
    "group": "qq",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "wx_status",
    "fullName": "mcp__genzai__wx_status",
    "purpose": "查询微信小助手/账号/登录就绪状态（只读；不返回令牌）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_list_chats",
    "fullName": "mcp__genzai__wx_list_chats",
    "purpose": "列出管理员/白名单允许的微信会话（chatKey、名称、未读数、最近动态）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_get_history",
    "fullName": "mcp__genzai__wx_get_history",
    "purpose": "读取允许会话的历史消息（默认当前会话；可按 before 翻页，每页最多 100 条）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_get_chat_members",
    "fullName": "mcp__genzai__wx_get_chat_members",
    "purpose": "查询允许的白名单群成员与备注名；私聊会话没有成员列表，会明确报错。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_reply",
    "fullName": "mcp__genzai__wx_reply",
    "purpose": "回复当前令牌绑定的微信会话；text 或 bubbles（显式分条优先）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_send_message",
    "fullName": "mcp__genzai__wx_send_message",
    "purpose": "给指定白名单会话发微信消息（chatKey 必填；仍受令牌账号/三名单/限频/敏感硬闸约束）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_mark_read",
    "fullName": "mcp__genzai__wx_mark_read",
    "purpose": "请求小助手标记会话已读；小助手不开放时会如实返回 WECHAT_FEATURE_DISABLED，不假装已读。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_wait_for_messages",
    "fullName": "mcp__genzai__wx_wait_for_messages",
    "purpose": "等消息（等待本身不花 token；只等当前令牌绑定的会话，不收别的会话/全局消息）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_get_message_images",
    "fullName": "mcp__genzai__wx_get_message_images",
    "purpose": "看当前会话某条消息里的图片/表情（图片会作为视觉内容返回给模型）；只限当前令牌绑定会话，不接受路径。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_list_stickers",
    "fullName": "mcp__genzai__wx_list_stickers",
    "purpose": "按意思/关键词从微信表情库找表情候选（编号 + 说明）；只返回受控库内信息。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_send_sticker",
    "fullName": "mcp__genzai__wx_send_sticker",
    "purpose": "按微信表情库里的编号（如 \"#03\" / \"3\"）或 id 发一张表情到当前/指定允许会话；绝不接受本机路径。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_collect_sticker",
    "fullName": "mcp__genzai__wx_collect_sticker",
    "purpose": "把当前会话收到的一张表情/图片收藏进微信表情库（可带含义说明/关键词）；按 msgId+mediaId 定位，不接受路径。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_send_image",
    "fullName": "mcp__genzai__wx_send_image",
    "purpose": "发图：只按受控来源——受控图片库 imageId，或当前会话收到图片/表情的 msgId+mediaId；绝不接受本机路径。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_transcribe_voice",
    "fullName": "mcp__genzai__wx_transcribe_voice",
    "purpose": "转写当前会话里的一条语音消息（默认关闭：没开语音识别时如实拒绝，不猜内容）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_send_voice",
    "fullName": "mcp__genzai__wx_send_voice",
    "purpose": "用现有语音合成把 text 合成语音并发送（wechat.voice.tts.enabled 默认关；关时如实拒绝，不会偷偷合成/发送）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_list_moments",
    "fullName": "mcp__genzai__wx_list_moments",
    "purpose": "只读查看最近的朋友圈快照摘要（需要 wechat.moments.read 开启，默认开）；可选 refresh=true 让小助手拉最新一页。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_like_moment",
    "fullName": "mcp__genzai__wx_like_moment",
    "purpose": "给朋友圈快照里存在的一条动态点赞（受 wechat.moments.manualLike 与每日上限约束；失败如实返回）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_comment_moment",
    "fullName": "mcp__genzai__wx_comment_moment",
    "purpose": "评论朋友圈快照里存在的一条动态（受 wechat.moments.manualComment 与每日上限约束；内容敏感会被拦）。",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "wx_publish_moment",
    "fullName": "mcp__genzai__wx_publish_moment",
    "purpose": "发布朋友圈（默认关闭：需同时开启 wechat.moments.manualPublish 与 wechat.moments.publish.enabled…",
    "group": "wechat",
    "file": "src/mcp-wechat-tools.js"
  },
  {
    "rawName": "home_capability",
    "fullName": "mcp__genzai__home_capability",
    "purpose": "统一能力入口：先 list 看能力卡；run 按场景：文字 text、看懂视频 understand_video、听音 understand_audio…",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  },
  {
    "rawName": "home_game",
    "fullName": "mcp__genzai__home_game",
    "purpose": "游戏面控制（仅 main）：status/detect/start/stop/switch/settings/recap。",
    "group": "home",
    "file": "src/mcp-snowluma-safe.js"
  }
]);
export const PAINT_MCP_TOOL_META = Object.freeze([
  {
    "rawName": "paint_status",
    "fullName": "mcp__paint__paint_status",
    "purpose": "只读画画状态：服务/网关/ComfyUI、图片/视频/音乐可用性、工作流、队列/进度、今日用量、最近成片/参考图；detail=true 才回原始全量。",
    "group": "paint",
    "file": "src/mcp-paint-server.js"
  },
  {
    "rawName": "paint_image",
    "fullName": "mcp__paint__paint_image",
    "purpose": "生成/编辑图片：kind=text2img 文生图、edit 改图、inpaint 局部重绘、outpaint 扩图、remove 元素移除…",
    "group": "paint",
    "file": "src/mcp-paint-server.js"
  },
  {
    "rawName": "paint_video",
    "fullName": "mcp__paint__paint_video",
    "purpose": "生成视频：有 image 就图生视频，没有就先出首帧再动画。",
    "group": "paint",
    "file": "src/mcp-paint-server.js"
  },
  {
    "rawName": "paint_music",
    "fullName": "mcp__paint__paint_music",
    "purpose": "生成音乐：默认纯音乐，也能带歌词（[Verse]/[Chorus] 两段）。",
    "group": "paint",
    "file": "src/mcp-paint-server.js"
  }
]);
export const PRESET_TOOL_META = Object.freeze([
  {
    "preset": "genzai-bili",
    "profile": "bili",
    "hostTools": [
      "ask_user_question",
      "todo_write"
    ]
  },
  {
    "preset": "genzai-game-mc",
    "profile": "game",
    "hostTools": [
      "todo_write"
    ]
  },
  {
    "preset": "genzai-game-mindustry",
    "profile": "game",
    "hostTools": [
      "todo_write"
    ]
  },
  {
    "preset": "genzai-main",
    "profile": "main",
    "hostTools": [
      "ask_user_question",
      "todo_write"
    ]
  },
  {
    "preset": "genzai-paint",
    "profile": "paint",
    "hostTools": [
      "ask_user_question",
      "todo_write"
    ]
  },
  {
    "preset": "genzai-wechat",
    "profile": "wechat",
    "hostTools": []
  },
  {
    "preset": "genzai-work",
    "profile": "work",
    "hostTools": [
      "read",
      "read_image",
      "write",
      "edit",
      "apply_patch",
      "pwsh",
      "ask_user_question",
      "todo_write"
    ]
  },
  {
    "preset": "genzai-work-danger",
    "profile": "work-danger",
    "hostTools": [
      "read",
      "read_image",
      "write",
      "edit",
      "apply_patch",
      "pwsh",
      "ask_user_question",
      "todo_write"
    ]
  },
  {
    "preset": "genzai-work-safe",
    "profile": "work-safe",
    "hostTools": [
      "ask_user_question",
      "todo_write"
    ]
  },
  {
    "preset": "qq-chat-v2",
    "profile": "qq",
    "hostTools": []
  }
]);
