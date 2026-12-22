# GENZAI 项目设定（本会话确认）

> 来源：2026-11-15 与主人的连续开发会话（R18–R33）。  
> 用途：新对话（尤其前端阶段）先读这一份，避免再从聊天记忆里猜设定。  
> 状态标记：**已实现后端** / **待前端** / **待真实验收**。  
> 版本与现状（版本号、门禁数、工具代际）只看 `PROJECT-STATE.md`，本页不写会变的数字。
> 代码现状看 ROUNDS.md（内部资料，不随公开仓库提供）、SESSION-BRIEF.md（内部资料，不随公开仓库提供）、[SUBSYSTEMS.md](SUBSYSTEMS.md)；
> 当前/历史计划见工作区 `_work/plans/`（项目外，不随包）。

---

## 1. 总原则

- **主循环是唯一的发号施令者**；子系统之间不直接互发命令，只通过命令表/信箱。
- **只有工作子系统能改文件**；主循环/QQ 用现有工具；B站 只能走 `bili_cli`。
- **工作只做被批准的事**；没有 6 位计划码（2/1 级再加 12 位危险码）不执行。
- **主循环不主动结束自己**；QQ 的“收尾”不是潜水；B站 不靠心跳常驻。
- **提示词优先指针化**：重要规则用模块/指针，不把长规则全量内联。
- **所有时间按 `Asia/Shanghai`，显示 `+08:00`**。
- **前端后做**：这轮只完成后端链路，UI 在下一个新对话做。

---

## 2. 通信

| 项 | 设定 | 状态 |
| --- | --- | --- |
| 主循环 ↔ 子系统 | 只走命令表；主循环创建/批准/派发 | 已实现后端 |
| 子系统 ↔ 子系统 | 走信箱 `home_mailbox`；工作不参与 | 已实现后端 |
| 主循环读信箱 | 可读全部（`scope=all`） | 已实现后端 |
| 请求队列 | 每个发送者最多 5 条；重复合并；满了拒绝 | 已实现后端 |
| 请求等待 | 最多 5000ms；超时返回 `MAIN_BUSY` | 已实现后端 |
| QQ 请求超时 | 自动私聊主人；5 分钟限一次 | 已实现后端 |
| 命令级别 | 3=工作区内；2=工作区外安全；1=工作区外危险 | 已实现后端 |

---

## 3. 主循环

- **没有 `dailyMax`**；不再按每日次数停主循环。
- **心跳默认 300 秒**，可在 **60～1800 秒**内调整；常用 60/120/300/600/900/1800 秒。
- **wait-first**：先 `home_subsystem(action="wait")` 等事件；有事件再处理。
- **唤醒单槽（P14-R1）**：命令/记忆/心跳/resume 等唤醒先合并成一个待投递槽位，
  同一时刻最多一条；忙/等待/60 秒冷却时只排队或 poke，不往会话里塞 prompt。
  提示词在**投递那一刻**才合成（时间/命令/记忆都新鲜）；超过 3 分钟（手动 30 分钟）的唤醒直接丢弃。
- **单轮上限（P45-R2 起默认 120 分钟）**：代码默认 `softTurnLimitMs=7200000`（120 分钟，可在参数中心改，
  范围 10–1440 分钟）；常驻 wait 不计时；超时 abort 当前轮并 resume，避免一轮把上下文顶到 40 万。
  上下文预算默认 **30 万** token（P22-R4，2026-11-22 主人定；
  P39 起可在 QQ 页/参数中心改，范围 2 万–100 万）。
- **会话继承（P14-R2）**：关→开、插件重启、DSH 重启都沿用上一个主会话（`mainBootstrapped` 记住引导过）；
  只有「换新会话」或换角色才新建。
- **自动交接（P14-R2 / P22-R4 / P34-R5 / P39）**：上下文到提醒线，先 nudge“写交接”；到强制线或超 5 分钟
  由宿主强制交接：`handoff.json` + 置顶“交接”心念 → 新会话第一条带【上一段交接】→ 旧会话归档。
  模型也可以自己调 `home_subsystem(action="handoff", summary=...)`。
  P39 起 QQ/B站/画画各自有 30/35 万提醒/强制线与交接开关；QQ 按群/私聊 key，B站/画画各一槽；
  工作不参与。交接日志写 `state/context-handoffs-{plugin,bridge}.jsonl`。
- **模型补全（P14-R1）**：子系统只配了强度、没配模型时，自动补 `dsh.provider/dsh.model`，
  再退 `deepseek-official/deepseek-flash`，不再出现“拿不到当前会话模型”。
- **开关开着，当前会话不下线（守在 `wait`）**：没有「结束本轮」这种主循环动作，回合正常收尾后回
  `home_subsystem(action="wait")` 继续等事件。
- **到上下文线照常自动交接（旧会话归档）**：见上「自动交接」——「不下线」≠「不交接」（主人原话与判定见
  `DECISIONS.md` D-001）。
- **已生效（P61-R21 核实，2026-12-10 12:09 重启到 1.20.0）**：`turnEndPhase` 在开关开着时把正常收尾映射成 `waiting`；
  另加 60 秒离线看门狗（冷却 5 分钟、每小时 ≤3 次，只投「回 wait」，不重启/不换会话）兜底。
  实测：开关打开后 12:09 恢复、12:10 在 `wait`（`phase=waiting`、`waitingSince` 非 0）。
- **一个角色只允许一个主循环（P14-R7）**：交接/关开关无条件 abort 旧会话；旧 `genzai-main-*`
  再发事件会被兜底 abort；启动时清扫历史会话。abort 只停回合，不删上下文。
  不要同时开两个 DSH 窗口用同一个 profile（两个宿主会各自起一个总控）。
- **静默时段只影响主动 think/tick**，不影响手动唤醒/命令/计划闹钟。
- **每个事件至少更新两项内心/规划（P14-R4）**；四块（规划/情绪/情感/心念）各自记“上次动过”，
  桥接在只动 1 项或某项超 `innerStaleHours`（默认 6 小时）时给 hint；wait 结果也会 nudge 最久没动的那项。
  心跳做小结；没变化不重复读。
- **心念（P2-R1）**：想好的写进规划；暂时没想好的置顶，其余走流水。
  只有主循环能写，QQ/B站/工作只读；**置顶心念会进主循环首启块/变化项**（P58：≤2 条、单条截 60 字），
  流水心念不进，全文按需 `read`。
  置顶默认 3 槽、总量默认 2000 token，超预算只淘汰最旧流水。
- **表达契约**：第一人称内心活动；规划当备忘录；不写技术表格、排障步骤、接口清单、给主人的长篇建议。
- **模型**：期望默认 `deepseek-flash` + `low`；代码配置留空时跟随 DSH 默认；R32 已支持 `subsystems.main.model/effort`。

---

## 4. QQ

- 由消息驱动，**30 分钟心跳可调**；不靠固定定时刷。
- **收尾 vs 等待**按决策树：
  - 主人私聊：先按【主人私聊 · 接管与分流】判断直接回还是问主循环；简单话直接回。
  - 群聊/普通私聊：对方刚说/提问/没答完 → 先回；发送前只确认补充 → `qq_wait_for_messages(purpose="reply")`，**不 close**；
  - 回复后还期待下一句 → `qq_wait_for_messages(purpose="messages", timeoutMs=300000)`；`reply` 只做短静默，不能代替长等；
  - 决定潜水 → `purpose="messages"` 等满 `300000ms` 再 `set_wake_config`，wait 不是 close；
  - 自然结束 → `qq_close_conversation`（不用沉睡前观察）；
  - 旧话题只是看看 → `qq_mark_read`。
- **wait 配额按回合算**：同一回合只允许 2 次 `messages` 长等待；`reply` 和立即返回的积压不计数；换回合自动重置。返回 `consecutive-wait-limit`/`shouldSleep` 就去 set_wake 或结束，不再循环。
- **续聊短提示词**：同一 QQ 会话之后的唤醒只发「继续 · 同一段对话」+ 新消息快照 + 等待规则，不重发框架/工具/角色卡/记忆清单；首条唤醒或会话重建才发完整版。设置项 `socialV2.continuationPrompt`，默认开。
- **不做额外的“收尾拦截函数”**；硬闸保留“对方提问未答不许 close”+“还有 pending relay ask 不许 close”（409 `RELAY_ASK_PENDING`）。
- **preset 指针化**：`qq-chat-v2` prefix 约 1559 字；长规则走 `home_prompt`。
- **唤醒按段合成（P2-R4）**：时间只留一处（不再 `【当前时间】`+`【现在】`重复）；
  黑话/身份对齐/消息快照/唤醒尾巴都可排序；超预算只裁低优先级段。
- **默认不挂必读**：门禁整体默认下线；即使打开，QQ 默认也没有必读项（`pointer-address` 已撤出 QQ 布局，
  读它会 409，不能再拿它当必读）；保存门禁只接受**本板块已启用**的段。可配 `enforceAt:"off"` 关闭。
- **指针旁有祈使句**；模块 `guide` 可自定义。
- **语言模式直接注入（P14-R4）**：唤醒提示里直接给“当前模式 + 对谁”（私聊=主人、群聊=外人），
  不再只给“去读”的指针；正文仍按需 `home_language_mode(mode, audience)` 读，不内联。
  默认只用场景模式；`prompt-modules.languageMode.qq` 可改。
- 当前 QQ 消息模型默认多模态 `deepseek-flash`；R32 支持 `subsystems.qq.model/effort`。
- **P23 主人私聊“传声筒”**：主人私聊第一条自动进入 relay 接管（`data/state/relay-takeover.json`，
  无时间 TTL，bridge 重启重置）；简单话 QQ 自己回，要拍板/跨系统/拿不准才
  `home_command(ask, context={kind:"takeover"})`。主循环 `answer` 写“要点 + 态度/边界”，
  QQ 用当前语言模式说；`takeover=true/false` 决定继续/退出；不原样复读、不加新事实。
  先静等 8 秒，没回自然说一句；总共 90 秒没回 → 取消 ask、退出接管、说
  “联系不上主循环了”后自己回，并给主循环留信箱。B站 仍用 30 分钟 presence，QQ 不再用它判断接管。
- **P23 私聊收尾护栏**：主人最后一句后 2 分钟内、且没明确道别时，`qq_close_conversation`
  返回 409 `private-too-soon`；先接话/`qq_wait_for_messages(purpose="reply")`，别把“暂时没接话”
  当成对话结束。明确道别或超过 2 分钟没新话才放开；群聊不受这条影响。
- **P24 MCP 只在 GENZAI preset 里挂**：六个 preset 直接列 `@deepseek-ai/dsh-mcp-client`；
  `command: !!js process.execPath` + `ELECTRON_RUN_AS_NODE=1`，args 运行时 realpath 推导。
  普通 DSH 会话不再看到这些工具；`setup-dsh.mjs` 清理旧全局 MCP，`dsh-health.js` 检查直连行。

---

## 4.1 微信（当时第六个子系统，P73；代码/离线验证到 S9，真实微信真机待主人验收）

> 用户指南/风险/启动步骤/错误码/已知限制：[`WECHAT.md`](WECHAT.md)；协议与错误码唯一清单：[`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md)。**默认值真源**是 `src/wechat/config.js` 的 `DEFAULT_WECHAT_CONFIG`（`wechat` 块）与 `src/subsystems/config.js`（`subsystems.wechat`）；`config.example.json` 为生成物；页面 `src-ui/09b-wechat.js` 只展示与保存（`05-schema.js` 的 `WECHAT_FIELDS` 元数据）。下面数值是写文档时的出厂默认值，若以后调整以真源为准。

- **定位与绑定**：ta 自己的微信小号（当时第六个子系统，id `wechat`；界面「微信」页）；同一套角色卡/内心（`inner-state`，数值只由角色自己更新）/技巧/四层记忆与硬边界，按会话隔离（`wechat:<账号>:private:<对象>` / `wechat:<账号>:group:<群>`）；每会话独立 DSH 会话（预设 `genzai-wechat`，工作区 `data/state/wechat-agents`，标题 `GENZAI-微信`/角色名+时间）。一号绑一角色：角色 `profile.wechat.account` 填 ta 的小号 wxid（角色卡 → 对外资料 → 微信小号；留空=未绑定；运行态频道表不含凭据，结构预留多号）。**默认关**：`subsystems.wechat.enabled=false`、`mode:'off'`、`preset:'genzai-wechat'`、`maxWakeChars:60000`、`contextBudgetTokens:300000`、`forceAtTokens:350000`、`handoffEnabled:true`；开启它时主循环必须同时开（`dependent:true`）。不主动搭话、不主动私聊；只被动回 + 主循环 `home_command(target:"wechat")` 派单。
- **三名单（入站与发送同源）**：`admin`（管理员=主人自己的微信 id，可多个，私聊始终允许）；`allow.private`（好友 wxid 白名单）；`allow.groups`（群 id 白名单，通常 `<已脱敏>`）；`deny.users`（用户 wxid 黑名单）。判定顺序：**黑名单最先生效（管理员被列入也拦）→ 管理员私聊豁免 → 白名单 → 其余拒绝**；**群以群白名单为单位，管理员不绕过群白名单**。名单外只记计数/审计，不进模型、不唤醒、不发送。页面「三名单」三张并列卡（管理员 / 白名单（好友+群）/ 黑名单）。
- **群聊与触发**：`group.requireAt:true`（群里只回被点名）：被 @、文字里叫到 ta 的名字（`group.names` 群昵称 + `group.aliases` 别名，纯文本 NFKC/去空白/大小写不敏感匹配）或引用 ta 的消息（`quotedMe`）才醒；未点名只限量进近期上下文、不回复。`group.freeChat.enabled:false` 默认关；打开后每条白名单群消息按 `chance:0.06`（6%）掷骰子，并受 `cooldownSec:30` 冷却与 `maxRepliesPerMinute:10` 上限约束；非白名单群永不插话。**真实入站 `mentionedMe=false`、`quote=null`**：@/引用触发靠名字/别名兜底，真机待验。
- **发送（只有 `wx_*` 工具能发，模型文本不自动发）**：`send.backgroundFirst:true`（后台优先策略；真实适配层目前只有 UIA 且 `foregroundTouched:true`，没有已验证后台通道）；`send.splitReplies:true`；`send.maxBubbles:4`；`send.maxCharsPerBubble:180`；`send.minIntervalMs:800`、`maxIntervalMs:2200`；`send.perChatPerMinute:6`、`send.globalPerMinute:20`。显式 `bubbles[]` 优先，否则自动拆；超限/空/超长报错不截断；引用只挂第一条气泡；敏感内容/本机路径/凭据整批拦截（`SENSITIVE_RE` → `WECHAT_SENSITIVE_BLOCKED`）；每条气泡 `clientMsgId` 幂等。outbox：`send.outbox.maxAttempts:3`、`retryBaseMs:2000`、`maxAgeMs:600000`；**只 `HELPER_NOT_RUNNING` 自动重试**，`SEND_UNKNOWN`/超时/断连永不自动重发；outbox 满（≤1000 条）`WECHAT_OUTBOX_FULL`；审计无正文/令牌/wxid。
- **小助手进程与模型**：独立 Python 3.12 小助手（`wechat-helper/`，回环随机端口 + 每次启动随机令牌，微信固定 4.2.0.53）；`helper.autoStart:true`、`helper.pythonPath:'python'`（建议改为专用 venv 的 `Scripts/python.exe` 绝对路径）、`startTimeoutMs:15000`、`healthIntervalMs:10000`、`healthTimeoutMs:1500`、`restartBackoffMs:3000`、`maxRestarts:3`；专用 venv 与 `requirements.txt` 依赖需主人同意后安装，当前夜间未安装、真实 helper 未运行；`data/wechat/` 真机首次运行才创建（当前不存在）。模型/强度：`subsystems.wechat.model`/`effort`（空=跟随默认），页面「模型与强度」复用 `ModelSettingsCard`。
- **图片与表情**：受控媒体库 `<数据根>/wechat/media/`（`images/`、`stickers/`、`received/`、`voice-out/`、`vision-cache/`），发送前 realpath 包含 + 普通文件 + 扩展名白名单 + 大小上限（图片 10MB / 表情 5MB / 语音 5MB）；模型工具不接受任意路径/URL，只认库 id（`wxi_`/`wxs_`）或当前会话收到的媒体；`wx_get_message_images` 走视觉通道（≤4 张，过大缩图）；`stickers.semantic:true`（按意思选图，默认开）、`stickers.autoCollect:false`（自动收藏默认关；手动 `wx_collect_sticker` 可用）。真实适配层：图片发送尽力实现（未验）、`sticker` 发送仍 `FEATURE_DISABLED`。
- **语音**：`voice.asr.enabled:false`、`voice.tts.enabled:false` 默认都关，关闭时专用码拒绝且零外部请求；开启需选供应商并填 `keyRef`（只填引用名，不填明文；密钥从 DSH 凭据/环境变量/`~/.dsh/.credentials.yaml`/`model-keys.json` 解析）；ASR 可选 `openai`/`dashscope`，TTS 可选 `voxd`/`local`（复用本机语音包）或 `openai`/`dashscope`；`wx_send_voice` 文本 ≤500 字、每日上限 20/日（内存计数）。**真实 `.silk` 不能直接识别**（`WECHAT_VOICE_UNSUPPORTED_AUDIO`）；真实语音发送仍 `FEATURE_DISABLED`；真实外部 key/接口未验、未配置。
- **朋友圈**：`moments.read:true`（读快照 `data/wechat/moments/latest.json`，不写聊天记忆）；`moments.manualLike:true`、`moments.manualComment:true`（手动点赞/评论默认开，但由主人在对话里逐次要求；每日手动上限 like 20 / comment 10，持久计数，超限 `WECHAT_DAILY_LIMIT`）；`moments.manualPublish:false` 且 `moments.publish.enabled:false`（手动发布需 **两开**；默认关；每日手动上限 3）；自动三项 `autoLike`/`autoComment`/`autoPublish` 的 `enabled` 全 `false`、`maxPerDay` 默认 3 / 2 / 1；全关时 `all_disabled` 不调 helper/decider/不写状态；开启后才有每日上限、去重（`seen`）、每轮最多评估 3/执行 1、失败冷却（publish 6 小时）与审计；**当前没有生产 decider**，自动评论/发布开了也不动作；真实点赞/评论/发布仍 `FEATURE_DISABLED`。发布页面暂只提供纯文字（带图暂不提供）。
- **页面与路由**：`src-ui/09b-wechat.js`：顶部开关 + 三张状态卡（小助手/账号/桥接与收发）+ 常显风险告知 + 九个默认折叠卡（三名单/群聊/发送/模型与强度/朋友圈/语音/表情包/提示词模块/小助手与诊断）；宿主 `lib/routes/wechat.js`/`lib/services/wechat.js`（`GET /wechat/overview`、`POST /wechat/helper`、`GET /wechat/moments`、`POST /wechat/moments/{refresh,like,comment,publish}`）+ 桥接 `control-routes.js`／`overview-routes.js`；`stripWechatSecrets` 递归去令牌。真 DSH GUI 与真实路由往返未验。
- **提示词与工具面**：`src/prompt-segments/wechat.js` 追加 18 段专属；默认布局 26 段九节脊梁；`DEFAULT_LAYOUTS.wechat`、`SPINE_LAYOUTS.wechat`；registry 39→40（旧 store 补 `wechat` 布局、保留旧覆盖/定制、写前备份）；5 场景（`wechat:first` 首次 / `wechat:continue` 续接 / `wechat:called` 被叫（默认）/ `wechat:command` 派单 / `wechat:catchup` 补历史）；技能读者独立 `wechat-group`/`wechat-private`（不复用 QQ；未授权读不到；新技巧默认读者为空）。工具：18 个 `wx_*`（7 核心 + 11 富媒体/朋友圈；全名 `mcp__genzai__wx_*`，仅 scope=wechat 注册）+ 11 个受限 `home_*`（`home_character_card`/`home_inner_state`/`home_skill`/`home_subsystem`/`home_command`/`home_token`/`home_mailbox`/`home_prompt`/`home_memory_deep`/`home_local_text`/`home_wechat_note`，只读/申请或明确允许的动作）；只读 `web_*` + `ask_user_question`/`todo_write`；**无本地执行/电脑操作/Office/qq_***；守卫 `dsh/agent-presets/genzai-wechat/wechat-tool-restrict.mjs` + `wechatAllowedToolFor` 双保险、fail-closed。
- **风险与回滚**：个人微信自动化非官方，**可能限流/封号**；只用 ta 的小号、风险自担；不负责扫码/登录、不破解/不注入微信进程/不绕过风控；微信版本非 `4.2.0.53` 拒发（无绕过开关）；发送前账号守卫（不符/认不出拒发，不拿别号凑合）。回滚：关微信开关（停唤醒/收发、吊销会话令牌、会话保留）→「停止小助手」/关小号微信 → 备份后还原配置 → 代码按阶段 `git revert`；**不整删 `data/`、不动角色/记忆/聊天/数据目录**。详见 [`WECHAT.md`](WECHAT.md) §13–§14。
- **手机端**：本版不动手机——手机控制面白名单仍是五个既有子系统（主循环/QQ/B站/工作/画画，**不含微信**），手机没有微信入口/收发/协议（测试钉住）。
- **未验如实**：真实微信 4.2.0.53、真实小助手、真实 DSH API/GUI、真实重启恢复、真实媒体/朋友圈/语音、真实自动 decider 全部待主人（S8/R9 与 R31 验收）；当前只有离线/mock/stub/假 DSH/静态截图与回放演练通过。

---

## 4.2 游戏（第七个子系统，P80；默认关、实验）

- **定位**：左侧栏第七个「游戏」页；MC（Numen MCP）与 Mindustry（伴生模组网关）各一个常驻会话 `subsystem:game:mc` / `subsystem:game:mindustry`，**同一时间只活跃一局**；ta 是**队友 / 参谋 / 观赏**三档（默认队友），**不代打、不操控玩家本体、不模拟键鼠**。
- **默认**：`subsystems.game.enabled=false`、`mode:'off'`；关闭时不检测、不启动、不占额度，`start` 回 `403 GAME_DISABLED`。
- **键**：`enabled`（默认 false）/ `mode` / `model` / `effort` / `preset`（`genzai-game-mc`）/ `presetByGame`（mc→`genzai-game-mc`、mindustry→`genzai-game-mindustry`）/ `allowedGames`（只允许 mc、mindustry）/ `activePriority` / `autoStartOnDetect`（默认 true，**仅在 enabled 时生效**，且只在恰好一个游戏在线时自动起）/ `maxSessionMinutes`（180）/ `idleStopMinutes`（10）/ `recapOnClose`（true）/ `contextBudgetTokens`（300000）/ `forceAtTokens`（350000）/ `handoffEnabled`（true）/ `singleSession`（true）。坏值由 `normalizeSubsystemsConfig` 回落夹取。
- **页面与控制面**：`/api/game`（`detect/start/stop/switch/settings/recap`）仅主人；角色/渠道令牌只允许 `detect`。游戏页 `src-ui/16n-game.js`（P80-S9）读同一份状态：默认关闭时只显示「已关闭（默认）」+ 两张游戏卡（没探活过就写「没测过」，不冒充在线/离线）；起停/切换/保存都走站内确认。**宿主未接线时页面如实显示 `GAME_NOT_WIRED`**，不给假按钮。
- **额度**：`src/token-budget.js` 把游戏算第八个桶（画画之后、其它之前），旧快照缺该桶按 0。
- **工具面**：`mcp__game__*` 10 个只给 `game` profile；`home_game` 只给 `main`（起停/切换/设置是主人的事）。见 [`TOOL-SURFACE.md`](TOOL-SURFACE.md) §3。
- **数据**：会话工作区 `data/state/game-agents`；复盘摘要/历史 `data/characters/<id>/subsystems/game/`（只存摘要，不存原始事件流）；令牌只在 `data/game/` 的本机加密配置或环境变量，页面只显示「已配置/未配置」。
- **回滚**：`subsystems.game.enabled=false` 即停用；删两个 preset 的 patch/目录不影响其它六面；**不整删 `data/`、不动角色/记忆/存档**。
- **未验如实**：真游戏适配（S7）、游戏页（S9）、宿主接线（lead 合并）、真机一局全部未完成/未验；现在只有离线假服务证据。

---

## 5. 工作

### 5.1 三级

| 级别 | 场景 | 权限 | 审批 |
| --- | --- | --- | --- |
| 3 | 工作区内 | 工作区内读写 + `pwsh` | 6 位计划码 |
| 2 | 工作区外安全 | 无 `pwsh`/fs，只 `home_work_fs` | 6 位 + 12 位危险码 |
| 1 | 工作区外危险 | 完全权限（含 `pwsh`） | 6 位 + 12 位 + 主人在场 + 关键节点 |

- 三个 preset：`genzai-work`（3）、`genzai-work-safe`（2）、`genzai-work-danger`（1）。
- **一个任务一个会话**；任务结束归档该任务会话。**同一任务的下一个阶段复用这个会话**，
  不每阶段新建（P14-R3 起）；阶段提示开头带【上一段｜…】的审阅结论/计划摘要。
- **工作永不 wait**；遇到关键节点就停住等主循环批准。
- **取消权限（P14-R3）**：`main_approved / waiting_approval / running` 只有主人能取消；
  主循环只能停手或等关键节点。`planned` 之前主循环仍可撤。
- **防重开**：同 `taskCode` 还有活跃单、或 15 分钟内建过，主循环 `create` 会被 `COMMAND_DUPLICATE` 拒绝；
  主人可以绕过。
- **卡住**：阶段提示发出后 3 分钟没更新、且工作回合已结束 → 补一句“接着做或写 failed 带原因”，最多 2 次；
  仍不动就停掉并给主循环留言，**不自己重开新单**。

### 5.2 流程

`draft → reviewed → planned → main_approved → running → done/failed`

- 工作先审阅：`home_command(action="review", ok=..., reasons=[...])`。
- 计划完成 → 生成 6 位计划码，只给主人看（工作会话里显示明文，主人看过再告诉主循环）。
- 主循环 `approve-plan` 后，2/1 级要**主人在 QQ 私聊发 12 位数字**：桥接把它绑到本命令，
  `home_work_fs` 自动校验并消费；工作会话不再生成、也看不到这串码（P33-R5）。
- 1 级 `approve-danger` 必须 `ownerPresent=true`；它也只认主人私聊进来的 12 位码。
- **批准后核心字段冻结（P33-R6）**：非 draft 改 `goal/files/commands/level/risk/payload` → 409 `COMMAND_CORE_LOCKED`；
  `plan/result/note` 这些过程字段仍可写。要改计划就新建草案单重审。
- 1 级执行到下载/安装/启用/改系统文件/改记忆文件 → `gate` 停下，主循环 `approve-gate` 才继续。
- **不再需要控制台点“批准”**；旧 `owner_approved` 只作兼容读取。
- 1 级主循环失联 3 分钟 → 自动暂停在 `main-offline` 关键节点。

### 5.3 备份/回滚

- 3 级：备份允许根内文件。
- 2/1 级：支持工作区外绝对路径文件，备份到 `_outside/<盘符>/...`。
- `config.json`、`state/`、`~/.dsh`、`.env`、密钥文件跳过。
- 1 级必须确认写前备份和回滚方案；没有就停手。
- 写后必须验证；结果回写 `done/failed`。
- **回写契约（P14-R3）**：`done` 必须带 `result.summary`（建议带 `artifacts`），`failed` 必须带 `result.error`；
  空着会被拒（`COMMAND_RESULT_REQUIRED`）。

### 5.4 画画（P38 起；P43 v2）

- **只听主循环派单**：主循环 `home_command(create, target=paint)`；画画不能自己发起，也不能派别人的单。
- **常驻但空闲不烧 token**：会话 `genzai-paint-<角色>-g3` 只在有命令时投 prompt；完成回写 `done`（`result.summary + artifacts`）或 `failed`（`result.error`）。
- **工具**：`paint_status`（网关/ComfyUI/队列/工作流）、`paint_image`（`kind=text2img|edit|inpaint|outpaint|remove|angle|upscale`）、`paint_video`、`paint_music`。
- **队列**：单队列，一次只跑 1 个；排队可取消、运行中只能标“放弃”（跑完仍落盘）；同 `commandId` 幂等；重启把 running 标 `interrupted`。
- **网关**：无界工作台 `127.0.0.1:8190` → ComfyUI `127.0.0.1:8188`；默认 MOSS 文生图 / Qwen 改图 / ESRGAN 放大，缺的按可用工作流跳；
  视频 Wan2.2（没图先自动出首帧），音乐 YuE2（纯音乐/带歌词）。
- **参考图**：仅主人 QQ 私聊、画画开启、`qqAutoSave !== false`、消息带图且含“存/参考/画这个”等触发词时自动存（其它私聊/群聊/无触发词/无图不存），或画画页上传；存 `inboxDir/QQ私聊/<日期>/<角色>`（默认 `inboxDir` 为 `<本机路径>`）；取图/保存失败只记安全计数与错误码，不打断聊天；只存不通知；收件箱散图也进参考图库。
- **成片**：`chengping/GENZAI/<日期>/<角色>_<序号>.png|.mp4|.flac` + 同名 `.json` sidecar（kind/model/seed/宽高/时长/commandId/歌词）。
- **资产库**：`data/paint/`（jobs/usage/library/library-meta/trash/thumbs/host）；图/视频首帧/音乐波形缩略图；收藏、回收站移入/恢复（冲突 `-2`）。
- **页面上可调**：`videoMaxSeconds`（2–5）、`videoMaxSide`（360–720）、`musicMaxSeconds`（30–300）、`musicDefaultInstrumental`、
  `autoUpscaleDefault`、`maxReferenceImages`（1–4，默认 4）、`maxQueue`（1–10）、`libraryPageSize`（12–100）、`storageWarnBytes`（GB 提醒线）。
- **权限**：B站同档 + `web`；不能发 QQ、不能读任意本地文件、不能碰 office/本地 shell。
- **开关/额度**：总控五开关之一；额度页单独一张「画画」卡，到顶只停新派单，正在生成的跑完。
- **失败**：OOM/超时降一档重试一次；缺模型/缺节点给 `PAINT_MISSING_MODEL` / `PAINT_MISSING_NODE`，到工作台资源中心补；
  缺蒙版/缺参考图/路径越界/未知 kind 都有可读 `code/hint`。

---

## 6. B站

- 内容操作（看视频、评论、动态、分享等）**不需要逐次审批**；账号安全/凭据只由主人管。
- **没有心跳常驻**；由生物钟/主循环命令唤醒。
- **主循环命令优先于生物钟**；命令投递期间生物钟/私信/动态/直播让路。
- **只给 `bili_cli`**：B站 preset 不再挂 fs/pwsh；`bili_cli` 只跑 `bili.mjs` 的已知命令，不经过 shell。
- **唤醒按段合成（P2-R6）**：`bili-workflow` 里全部是 `bili_cli(...)`，不再出现 `node bili.mjs`
  或本地日记路径；两本日记用 `diary show/show --private/write` 读写。
- 任务完成后用 `home_command(action="ask", ...)` 问主循环**是否结束本轮**，不是归档；不自己潜水。
- `bili_cli` 参数：数组、最多 30 个、单个最多 500 字；超时/输出有上限。
- 看图（P47）：`bili_cli` 的 `debrief` / `watch-video` **默认出分镜**：格子里烧编号，文字清单 `INDEX` 给每格时间范围/帧时刻/切点数/台词，另出底部字幕条；不用模型自己再抽帧读图。旧等间隔九宫格加 `--uniform`；长片用 `--from/--to` 分段；`--no-frames` 只读文字/字幕。
- 分镜默认档（`auto chose`）：≤90s `detail`（上限 12 格 / 预算 640k）、≤900s `standard`（20 格 / 640k）、更长 `long`（24 格 / 480k）；实际格数按时长/运动，`--max-cells` / `--budget` 可覆盖。图 token 按 42px 口径估算，单条成本默认低于旧 3×3（见 `_work/P47/measure/`）。
- 字幕条 `SUBS` 按**字幕行中点**取样（连续同文本去重，最多 24 行），不再按格等间隔重复；没有字幕行才退回格中点/硬字幕。
- 本地视频（P47）：放 `<数据根>/videos/`（`data/videos/`），`bili_cli(command="watch-video", args=["--list-local"])` 看列表、`args=["--local","文件名"]` 看；同名 `.srt/.ass/.vtt` 自动读。只读、不递归、不跟链接；只认 `.mp4/.mkv/.webm/.mov/.flv/.ts/.m4v`，≤2GB/≤2 小时。
- 看图边界：B站 这一面仍然没有 fs/pwsh/本地看图工具（P42-R3）；本地视频只能经 `bili_cli --local` 读固定目录。
- 看视频 v3（P49）：默认分镜 **720p 保速度**；小字/界面看不清用 `--at 03:29` 或 `--cell 5` 单帧放大（互斥；源 1080p 出 1920×1080，720p 源按原生出、不放大）；重要片 `--hd` → 1280 宽画布、单格 ≥426×240、≤1.2MB。窗口 **32–240s** 走单次顺序取帧（板一次、字幕条一次），≤31s（默认 31s 样片逐字节回归）/本地/`--pick sharp` 仍逐点，>240s 整片逐点；失败回退并打 `SLOW: sequential-fallback`。
- 扫描缓存 `data/shots/scan-cache/`（7 天，key=BV+cid/窗口/模式/阈值）；同片第二次扫描≈0s，`cache` 默认统计、`cache --scan` 清理、`--days N` 覆盖保留期；`data/videos/.trash/` 同保留期清。清单每格 ≤240 字 / 整份 ≤8000 字，完整台词在 `LINES:` 路径；慢片 285s 自行收口回文字清单（exit 0）。速度线 `max(片长÷2, 20)`；P49-R4 实测 47s 4–6s、29min 窗口 14–19s、252s 热跑 47.6s（见 `_work/P49/measure/r4.*`）。
- 设置键 `watch.*`（`data/bili.config.json`）：`hd` 默认 `false`；`budget`/`maxCells` 默认 `0`（自动档位），上限 1,400,000 / 24；读取顺序 **flag > `watch.*` > 档位**，`--hd` flag 覆盖 `watch.hd`。B站 页「档位与预算」卡（P49-R6）展示。

---

## 6.1 记忆（P25 清晰度 / P26 隔离）

- **短时**：程序自动记；30 分钟无交流切开，单轮最长 2 小时；清晰度 10 起，每天 −1，主动读 +1（每天一次）。
- **长时**：清晰度 10 起，7 天 −1，主动读 +1（每条每天一次）；提示词只给入口，清单用 checklist 工具读，正文按 id 读。
- **保底（P36）**：清晰度只按“角色醒过的日子”衰减。当天一次也没醒（无主循环提示词、无读/写记忆）就保持不变，
  不拿没醒的日历天数补扣；主循环唤醒、对话写入、读记忆都会记当天为“醒过”。
- **关键**：无清晰度；主人点遗忘 → 主循环 `review-forget` 开关；同意归档、拒绝恢复；主人可强制；不限时间。
- **数字生命卡**：`memory-v2/digital-life/{short-term,long-term,critical}/`；0 分/批准遗忘进这里；工作可 `recall-archive` 恢复到 8。
- **展示**：提示词 = 指针一行 + 最近记忆（P58 宽 1500 字/16 轮、窄 300 字/6 轮）；
  6–10/1–5 的清单、标题/时间/场景/id 和正文都由角色用 `home_memory_deep` 读；0 不进清单/提示词。
- **P26 范围**：QQ 一个私聊一份、一个群一份；B站整块（`bili`）+ 私信单独短时桶（`bili-dm`）；空范围/`shared` 只给主循环/工作全权读，QQ/B站看不到。
- **P26 主循环清单**：只列主人 QQ 私聊 + 主人 B站私信；群聊/B站公开活动不列；主循环工具仍可读全部。工作不再注入清单（能力保留）。
- **P26 跨会话**：QQ/B站用 `home_command(ask)` 问主循环；主循环初审后自然语言私聊问主人；同意后给原文片段、只能读一次；拒绝带理由；记录在「安全与隐私」卡片。
- **P26 内心**：QQ 群聊/普通私聊、B站只给情绪/情感；QQ 主人私聊可看规划+心念；注入块与主编排同样收口。
- **容量**：短时 20 万字/会话、长时 20 万字/角色；超了先降最旧/最模糊，不直接删。
- **注入预算**：短时 3 万、长时 1 万、关键 1 万；总上限 5 万；QQ 唤醒硬上限 6 万。
- 设置页在「记忆 → 记忆设置」；旧 `inject.*` 只做兼容，不再驱动新摘要。

## 6.2 技巧（P27，已完成）

- **一条技巧**：稳定书号 `#003`、标题、摘要、标签、读者名单、文本层 + 程序层。
- **提示词**：首轮注入本场景书单 ≤7 本（书号 + 标题 + 一句「什么时候用」，P58 起；每会话每本一次、
  6 小时冷却、场景触发再 ≤3 本），正文仍按需 `home_skill(read)`。
- **读者**：`qq-group / qq-private / qq-owner / bili / pet`；主循环/工作永远全读；新技巧默认只有主循环/工作。
- **常用书单**：每个系统一份，只存书号；优先展示，不是白名单。
- **申请**：子系统 `home_skill(request)` → 主循环 `home_skill_admin(approve/reject)` → 申请方下次唤醒看结果；主人控制台可批/拒/改标题/标签/权限/正文/代码。
- **程序层**：只跑 1 级纯计算；主循环批、主人可撤、总开关保留；小程序只预留 `app/manifest.json`，不执行。
- **功能标签**：`功能:语言模式`（6 条 `lang-*`）、`功能:桌宠` 由系统锁定；语言模式/桌宠按标签取用。
- **高风险**：带程序层由主循环判断；通过后 `report-owner` 私聊主人，并写安全页 `skills/reports.json`。

## 7. 提示词段（v3，P2-R3；P5 可改段）

- 作用域：`global` + `main` / `qq` / `bili` / `work`；注册表共 **92 个唯一段**
  （P18-R2 删 58 个退役定义 + 9 个从未启用段；P18-R3 加共享 `project-map`；
  P18-R5 加 `qq-takeover`/`bili-takeover`；P19-R1 加 `work-tools`；P26-R3 删
  `qq-bili-memory`/`bili-qq-memory`、工作去 `memory-digest`；五板块默认 16/25/38/19/12 段（registry 28）。
  P14-R4 起各板块有一段「必读清单」，QQ 有「语言模式」段，画画只保留任务阶段）。
  （主循环 P7 起不再内联全局七段；QQ P8 起 23 段；B站 P10 起 37 段；工作 P11 起 17 段；P18-R3/R5 加项目地图/接管）。
- **每个板块一份有序布局** `layout[板块]`：顺序可调、可关闭。`project-map` 是唯一的 global 段，
  按板块阶段注入：主循环首轮、QQ 首轮引导、B站 唤醒/事件、工作全阶段。
- 类型：`module`（正文可改，会进提示词）、`dynamic`（运行时生成，默认正文 `{{text}}` 模板）、
  `custom`（主人新建，每作用域最多 20，**只支持纯文本**）。
- **P5R-R1 起**：全局段默认共享 `body`，可写 `segments[id].byPlatform[板块]` 独立覆盖；
  解析顺序 板块 → 共享 → 我的默认 → 出厂。动态数据用 `{{变量}}`；
  `{{owner}}` 读角色卡「际 → 家人 → 主人」，空时回退设置里的管理员显示名。
- **事件**：段可声明 `events`（如 `bili:dm` / `qq:reason:timeout`）；运行时/预览传 event 时
  具体匹配优先，没有匹配才用 `*` 兜底；不传 event 保持旧行为。
- **安全规则只两处（P18-R4）**：
  ① 注入层最前面 `main/qq/bili/work-boundary` 只写本系统“不能做什么”；
  ② 所有系统共用 `data/hard-boundary.md`（主人可改，缺失回落
  `dsh/agent-presets/_shared/hard-boundary.md`），由 `preset-runtime` 以
  `genzai:hard-boundary` context 注入 6 个 preset（`qq-chat-v2` + 5 个 GENZAI；paint 不在名单，待后续阶段核对）。
  6 个 `agent.cordis.yml` 只留 `【身份】`，不再写 `【硬边界】`。
- 旧 7 条全局段（identity/safety/tool-protocol/pointer-address/source/admin/memory-rules）
  在 P18-R2 已删；旧模块 id 不再兼容（定义/覆盖已清），旧数据由 registry 19→20 白名单清洗。
- “不编造/不改旧记忆/不刷屏”属于行为规范，留在框架/清单，不算安全两层。
- **P23 接管（QQ 传声筒）**：QQ 主人私聊用 `relay-takeover.json` 记 `active/exited`；
  `home_command(ask, context={kind:"takeover"})` 问主循环；主循环 `answer` 写要点+态度，
  可用 `takeover=true/false` 或 `home_subsystem(action="takeover")` 决定继续/退出；
  8 秒铺垫、90 秒无回答则取消 ask + 退出接管 + “联系不上主循环了”；pending ask 时 close 409。
- **B站 接管**：仍写 `data/state/owner-presence.json`（30 分钟 TTL，只记会话/角色/时间），
  `bili-takeover` 条件注入，`answer` 后用 `bili_cli dm` 发；QQ 不再用 presence 判断接管。
- **P18-R6 设置页**：角色卡 → 提示词注入 → 系统预设页顶部有「所有系统共用硬边界」：
  显示来源（仓库默认/主人改过/已清空）和字数，可保存、恢复默认、填入默认；
  最多 4000 字，清空 = 不注入（不推荐）。接管段在注入层列表里可单独关。
- **P19-R1 地址化**：项目地图、四份框架、四份工具改成地址段（`inject=address`），
  运行时只注入必读清单里的 `home://prompt/<id>`；正文照旧可在注入层编辑，
  控制台显示“按需读”，预览展开全文并标“实际按指针注入”；工作新增 `work-tools`。
- 自定义段默认 **指针化**：提示词里只出现「标题 + 指引 + home_prompt 地址」，正文按需读；
  可单独切成 `inline`。
- 门禁：**2026-11-17（P5-R1）起默认下线**——界面不显示、QQ 收尾不再拦；
  `requiredReads/requiredTools/enforceAt` 的数据结构与 `src/prompt-gate.js` 保留，
  桥接配置 `promptGate.enabled=true` 并重启后恢复（之后是否重做界面另议）。
  旧行为记录：只在 QQ `qq_close_conversation` 检查，`turn-end/send/close` 未分档。
- 会话令牌：QQ 新会话 32 hex、重置后 48 hex；主循环/工作/B站 48 hex；每次唤醒一行，
  所有工具调用要带。它是会话 bearer token，不是 SnowLuma accessToken 或 consoleToken。
- 数据：`prompt-modules.json` **v4**（layout/segments/byPlatform/defaults/gates）；
  `registryVersion` **26**（P26-R3）。v3/v2/v1 读时自动迁移；
  第一次写 v4 前留 `prompt-modules.v3.bak`，v2 另留 `prompt-modules.v2.bak`；
  旧规则迁移另留 `prompt-modules.v3-pre-rules.bak`。
- 计划：`src/prompt-plan.js` 的 `planFor(platform, stage, event)` 决定“这次收哪些段、
  什么顺序”；运行时与预览共用。平台阶段：主循环 bootstrap/tick、QQ wake/reminder、
  B站 wake/command、工作 6 阶段。P8 起 QQ 不再有固定指针模式。
- 预览：动态段用占位，令牌/6 位码强制打码；12 位码只显示"等主人私聊发码"（P33-R5 起不再生成/不进提示词）；P5-R2 起返回
  `stage/entries/skipped`，顺序与运行时一致；P8-R4 起 QQ 可传 `scene=group|private`，
  返回 `scene`，只换 `qq-head`/`qq-status` 样例。
- 现状：QQ 唤醒/提醒、主循环、B站 唤醒/命令、工作全部走段清单（P5-R2）；
  QQ 23 段、首轮框架/工具、提醒 `qq-reminder`；B站 命令指引 `bili-command-guide`。
- **P11-R3**：工作 3 预设 2 节中文 403/467/449；16 段；17 个工作段 + `global-style` 退役；
  9 个全局段撤出工作；当前角色 40→16；registry 18。
- **P8-R3**：QQ 预设 2 节 351 字；23 段；30 段退役；工具表 41；当前角色迁移 v16。
  **P8-R4**：注入卡分组/其他段折叠/行内悬停 `?`/群私聊预览；预览 API 加 `scene`。
- **P7-R5**：主循环补项目框架（当时四个子系统/命令表/角色之家概念/读取/运行/规范）；工具速查统一
  `中文名：本名，是什么，怎么用`；框架/工具只首轮，tick 精简到约 950～1000 字；registry 15。
- **P7-R4**：收口。文档/类型表/轮次/清单/交接简报同步；主简报把 P6-R5 及更早归档。
- **P7-R3**：主循环心跳 60～1800 秒（常用 60/120/300/600/900/1800）；工具 schema/归一化/
  supervisor 同步；`main-tools` 与当前角色文本改 1800。状态块/回读已在 R2 清掉。
- **P7-R2**：主循环瘦身。系统预设 2 节（身份/硬边界）；注入层 11 段（工具速查/读取顺序/
  状态/首次启动/每次醒来/内心与规划/安全与边界）；`main-tools` 全文段；`main-status` 改模板，
  不再回读；registry 14。QQ/B站/工作不变。
- **P6-R6**：P6 收口；PROMPT-SPEC/TYPES 收口版；术语扫描；全量 315 + UI 112 + 清单/安装器。
  版本仍 1.0.0，发布归发布会话。
- **P6-R5**：注入卡类型胶囊/图例/类型筛选；正文 8 行 + 展开大编辑；预览类型胶囊/虚线指针块。
  R6 收文档/术语/清单。
- **P6-R4**：开关矩阵（逐段 + QQ/B站事件 + 全部关闭）；全部关闭不再走兜底；
  删 wake 旧 `moduleBody/Extra` 死代码；`home_prompt` 边界测试。R5 做 UI。
- **P6-R3**：B站/工作/主循环清零 `{{text}}`；B站命令只走段清单（时间/人设不再重复），
  主编排/对齐/QQ记忆/记忆卡→回读，人设→`home_character_card`，命令表/命令→`home_command`；
  主循环状态块→回读；工作计划→`home_command(status)`。R4 做开关矩阵/清理。
- **P6-R2**：类型接线完成，QQ 先清零 `{{text}}`（26 段）；快照→工具指针，记忆/对齐→运行时回读，
  内心/技巧/黑话/表情/语言模式→工具指针；`qq-rules-pointer` 的 `{{pointerIndex}}` 只列启用细项；
  关闭段不注入/不进索引/不可 read；QQ 预算改为 `maxWakeChars` 全额。R3 再转 B站/工作/主循环。
- **P6-R1**：144 段类型登记在 [PROMPT-TYPES](PROMPT-TYPES.md)（1 全文 / 2 指针 / 3 模板 /
  4 短值 / 5 工具）；类型写死在代码里，主人只控制启用/关闭；R2 起接线，R1 不改运行时。

---

## 8. 模型/强度

- 七子系统各自配置：`subsystems.<id>.model` + `.effort`（main/qq/wechat/bili/work/paint/game）。
- `model` 支持 `provider/model` 或纯 model；留空跟随当前/DSH 默认。
- `effort`：`low | high | max`；留空不强制。
- 期望默认：`deepseek-flash` + `low`；实际以 DSH 目录/配置为准。
- **P14-R1 当前值（本机）**：主循环/工作 `high`，QQ/B站 `low`；只改数据不改代码默认。
  只给 `effort` 时由 `resolveSubsystemModel` 补 `dsh` 默认模型，写配置时可单系统回退。
- 主循环改工作的模型/强度必须主人确认（产品规则）。
- R32 已修：显式模型不再被旧 `lastUsed` 覆盖。

---

## 9. 工具面

| 子系统 | 可用 | 禁止 |
| --- | --- | --- |
| 主循环 | `home_*`、web、ask/todo | 本地工具、`qq_*` |
| QQ | QQ/home/web；群只读：列表/成员/历史（key+token、仅白名单） | 本地工具 |
| B站 | `bili_cli`、home/web | fs/pwsh、`qq_*` |
| 工作 3 级 | fs/pwsh、home | `qq_*`、web |
| 工作 2 级 | 只有 `home_work_fs`、home | fs/pwsh、web、`qq_*` |
| 工作 1 级 | fs/pwsh、home | `qq_*`、web |

**P41 QQ 交付**：QQ 额外有 `qq_send_file`（开关 `socialV2.tools.sendFile`），把画画/工作命令产物发到主人私聊：
- 只认待发清单编号/条目 id，**不接受路径**；群聊/非主人拒绝；控制台「选择本机文件发送…」是唯一任意路径入口。
- 配额 `socialV2.delivery.*`：`enabled`、`maxImageBytes`(10MB)、`maxVideoBytes`(100MB)、`maxFileBytes`(50MB)、
  `maxPer10Min`(3)、`maxPerHour`(10)、`keepRecent`(20)、`pendingTtlDays`(7)、`webImageEnabled`。
- 状态：`data/characters/<角色>/subsystems/delivery.json`（已发 200 条去重 / 失败补发 / 限频窗口）。
- 类型/魔数/敏感名/允许根（画画成片 + `_work`）写死在 `src/owner-delivery.js`，控制台只调大小与频率。

---

## 10. 时间

- 统一 `Asia/Shanghai`；提示词/状态/日志显示 `+08:00`。
- 本地日/跨天/生物钟都按这个时区，不用服务器 UTC。

---

## 11. 前端进度（R34–R39 + P2-R2/R7）

**R34–R39 已完成一部分，不要在旧对话里假装全做完。**

> 2026-11-15 R34–R39：QQ 页合并 SnowLuma、三名单默认折叠、模型卡改子系统 `model/effort`、
> 视频分享从 QQ 页删除、早安问候收进详细设置；B站 页状态栏三卡 + 折叠名单 + 三卡一排 +
> 观看历史列宽；工作页两轮（只读状态 + 命令流水 + 模型/提示词/详细设置 + 逐条归档）；
> 诊断页体检按四组重做；小字/问号/对称/术语收口。
> 2026-11-16 P2-R2：内心活动第四块「心念」上线（置顶卡 + 流水 + 预算条，主人只读）。
> 2026-11-16 P2-R7：提示词注入卡上线（角色卡页，四板块段清单/编辑/排序/恢复；平台页只留入口）。

1. 提示词注入五板块卡片：**已完成（P2-R7/R8/R9 + P4-R1 + UI-R2/R3 + P38）**——角色卡页一份卡，五板块共用
   一套工作台（两行工具栏/分组/行尾 `?`/其他段折叠），顺序/开关/编辑/恢复、自定义段/复制到其他角色；
   P4-R1 删掉旧的「实际注入预览」，六维整行宽，最终提示词预览移到注入卡右侧常显（自动更新 + 手动刷新）；
   UI-R2/R3 去类型数字、删上下变量、左右共享 `--qbw-pi-h` 等高，见
   case。
2. 七个子系统模型/强度下拉框：**部分**——QQ、工作、画画已接；主循环、bilibili 仍只能在「更新与关于 → 高级参数」/配置里改；游戏（P80）随游戏页（S9）接入。
3. B站 系统设置：**未做**（`bili_cli` 命令说明、额度、登录/开关集中一处）。
4. 工作卡：**已完成**（审阅/计划/码状态/关键节点/备份回滚/归档；页面只读）。
5. 工具提示、字段旁小字、悬停问号、对称布局：**已完成本轮范围（P14-R5 补基线）**——
   颜色仍只用 DSH token；圆角/间距/字号/控件高走 `--qbw-*`；常显状态/上限/后果，
   解释类长句进 `?`；不改布局、不改 DOM。见 R5 case。
6. 系统预设可控 + QQ/B站 语言模式：**已完成（P4；P5-R4 改名“系统预设”）**——见
   P4 收口 case。系统预设按小节覆盖并追加系统提示词
   覆盖块；语言模式分极简/仿真/场景 × 主人/外人，正文存技巧库、只注入
   `home_language_mode` 指针；注入卡有语言模式页签、技巧页编辑对话参考。
   P3 的“四平台表达模式”已被取代。
7. 术语统一：**已完成**（界面与文档用 GENZAI / 开关 / 内心活动 / 角色卡）。
8. P5R 提示词源统一（**R1-R8 已收口**）：v4 存储/板块独立/变量与 owner/预览真实文本/事件计划底座；
   注入页有事件下拉、共享独立、真实分段文本、系统预设全文/导出（变量面板已在 UI-R2 删除，
   只保留预览里“有 N 个变量没值”的一行提示）；B站 事件段化、
   指定内容命令 create→dispatch、上下文模板与变量字典、QQ 7 个 reason 尾巴、主循环/工作模板、
   `home_token` 与 `token-usage` 段已接；规范见 [PROMPT-SPEC](PROMPT-SPEC.md)，
   计划见 P5R-PLAN。
   **P12-R2 起**：额度口径是「主循环/QQ/B站/工作/其他 + 总额」，`home_token` 与 `token-usage`
   的说明文字已同步；主循环改用自己的额度，工作有独立额度闸；历史走
   `GET /api/token-budget-history`（90 天）。**P12-R3**：页面改成「一个系统一张卡」
   （3 列六卡 + 7 天迷你柱 + 历史 7/30/90 + 每卡独立保存），见 [UI-GEN3 §16](UI-GEN3-DESIGN.md)。
   **P12-R4**：每系统可填自己的 key（DSH 凭据、只写不读），打开开关后走 `genzai-<系统>` 路由；
   同一账号共用余额，细节与回滚见 [TOKEN-KEYS](TOKEN-KEYS.md)。
   **P12-R5**：已收口（R1–R5）；已知限制见 R5 case。
9. P5 角色之家（已收口）：**R1–R4 通过；R5 完成；2026-11-18 主人暂停后续改动**——7 条身份/安全段就是
   普通可改段（正文进提示词、也能 `home_prompt` 读）；门禁默认下线；`planFor` 统一
   运行时与预览，QQ 提醒/B站 命令改走段清单；注入卡改成扁平清单（序号=清单位置、
   每个模块都有号），右侧按同一份 `entries` 分块、左右点选联动；主循环/QQ/B站
   去掉变体下拉（工作保留阶段）；左右默认展开、同步收起、等高；QQ 固定指针模式
   （13 段合并进【规则指针】，不单独注入）；页签“预设层”已改名“系统预设”，
   问号可点按展开，卡头/操作列/窄屏行已对齐。计划见 P5-PLAN。

---

## 12. 生效/验收/回滚

- 改了 bridge/plugin/preset：**完全重启 DSH** 才生效；旧会话不自动换 preset。
- 全量验证：`node scripts/test-audit.mjs`（当前数字见 ROUNDS/SESSION-BRIEF；P18 每轮重跑）。
- 安装清单：`node scripts/release-manifest.mjs --verify-ref HEAD`；安装器 `--check`。
- P12 收口（2026-11-21）：用量与额度六类记账 + 一系统一卡 + 90 天历史 + 分系统 key；端到端记录见
  R5 case（含「启动回填依赖的 tokenUsage 投影为空」这条已知限制）。
  路由块要覆盖现有 `llm-pi-ai` 的 providers（保留 zai；裸 id 和第二个同名实例都不会注册），见
  路由 provider 合并热修。
- P13（2026-11-21）：QQ 框架两处矛盾文案与默认门禁死引用已修（见
  P13-R1 case）；群列表/成员/历史已升级成 QQ 可用的只读版
  （key+token、白名单、上限，见 P13-R2 case）。
- 版本：**1.7.0，不 tag、不发布**；发布是另一个会话的事。P45 R10 真机仍标未验；P46 控制台对话已收口待验收。
- P45（2026-12-02）：角色内核；主循环常驻/5 分钟心跳/任务台账/steer/短续接；QQ 主人私聊热窗口 + steer；B站/画画/工作三态 `off/ondemand/always`；提示词 registry 30/111 段、六面九节；当前角色 registry 29→30（6 段自定义逐字保留）。
- P44（2026-12-01）：角色一体性与提示词第一人称；六个面共用 `self-who`/`self-unity`；
  提示词 registry 29/106 段；当前角色 registry 26→29（29 段旧覆盖删除、6 段确认后全改）。
- P28（2026-11-25 起）：发布前收口。R2 已删黑话/三套主动搭话/早安/一代接口/20 个死键/更多平台，加同机共存守卫；R3 归档旧文档并重写现行文档；R4 安全页；R5 收口。计划已归档。
- P29（2026-11-26 起）：导航收成 5 组；参数中心从独立页并入「更新与关于」底部（默认折叠、标题行搜索）；About 两栏/更新记录合并/手动 zip 折叠；参数分类中文收口、普通配置全收、复杂设置只给链接。计划已归档。
- P30（2026-11-26 起）：修深色白字白底；About 顶部两栏下加全局外观卡（浅/深/跟随系统）；补 31 项 A 类参数；`updates.*` 只在 About。计划已归档。
- 回滚：每轮独立 commit，可单轮 `git revert`；回滚后重新生成安装清单。
- 用户数据（角色/记忆/config）不要批量改；改前备份。

---

## 13. 明确不做的

- 不做额外“QQ 收尾拦截函数”；只保留提问未答硬闸。
- 不把控制台“批准”当工作流程必经步骤；后端已去 `owner_approved`。
- 不给 B站 fs/pwsh；只给 `bili_cli`。
- 不让工作 wait；工作只停关键节点。
- 不给主循环 `dailyMax`；不主动结束主循环。
- 不 bump 版本、不发布；前端改动按各轮记录（UI-R2/R3 已完成，待目视）。

## 14. P74-S8 控制台四页 + 开关/记忆入口（2026-12-19）

- 通用原语见 [UI-GEN3-DESIGN.md](UI-GEN3-DESIGN.md) §3.4：StatusHero / CardGrid / InfoCard / AdvancedFold / useTickNow；折叠卡新键 genzai.collapse.v2.<id> 不再继承老用户旧「全部收起」，未改页面仍用旧键。
- **开关页**：顶部「ta 的状态」（醒/睡、剩余睡眠倒计时或「无闹铃，等你叫醒」、闹铃数/下次/备注、排队数、立刻唤醒/叫一下、闹铃管理）。立刻唤醒复用 /subsystems {action:"wake-main"}（睡着走 lifeService.wakeNow、醒着叫一下）；闹铃增改撤走 /life（larm-add/update/cancel），时间本地时区转 epoch 毫秒；5 秒轮询 + 1 秒倒计时，卸载清理。
- **记忆页**：顶部「跨会话记忆审批」卡（瞬时层细条、其他层完整卡）；只显示申请元数据；批准必须点名 short:/long:/key: 条目（≤5 条）或限定文本，空表单前端拦截；拒绝直接记；接口 /memory-access。
- **宿主薄转发**：/life、/chat-policies、/memory-access 由插件宿主同源转发桥接 /api/*（鉴权/校验仍在桥接）。
- **QQ / 微信 / 桌宠 / 安全与隐私** 的首屏/2–3 列/旧配置折叠见 docs/WECHAT.md §16、docs/PET.md §24、docs/SECURITY.md §7 与 docs/UI-GEN3-DESIGN.md §3.4；测试见 _work/P74/s8/ 与 docs/PROJECT-STATE.md。
