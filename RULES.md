# GENZAI 权限与安全规则（RULES）

> 当前有效版本（QQ 规则 2026-11-28 起；P73 微信面硬边界见 §3A，2026-12-18 增补）。
> 入口：**DSH 左侧栏 GENZAI 控制台**；`http://127.0.0.1:3100` 只提供桥接 API 和旧控制台迁移提示页。
> 目录/进程/数据位置见 [docs/FILE-MAP.md](docs/FILE-MAP.md)；子系统细节见 [docs/SUBSYSTEMS.md](docs/SUBSYSTEMS.md)；
> 微信用户指南/风险/限制见 [docs/WECHAT.md](docs/WECHAT.md)、协议见 [docs/WECHAT-PROTOCOL.md](docs/WECHAT-PROTOCOL.md)；
> 前身/依赖/外部模型见 [docs/PROJECT-BOUNDARIES.md](docs/PROJECT-BOUNDARIES.md)。

## 1. 运行模式

- 用户可选只剩 **`reserved2`（二代仿真，`simulation` 同义）**。
- `chat` / 一代 `reserved` / `closed-agent` 已从 UI/API 退役；旧值会被接受并规范到 `reserved2`，不报错。
- `closed-agent` 的“全工具执行”由**工作子系统**承担，不再作为 QQ 模式。
- 一代 `qq-chat` preset 已删除；preset 列表只留 `qq-chat-v2` + GENZAI 预设。
- 桥接每 5 秒读一次配置；会话持久化记录创建时的模式/preset/管理员边界；权限变化会撤销旧会话映射并在下条消息重建。

## 2. 权限分层

| 主体 | 通道 | 权限 |
| --- | --- | --- |
| **管理员（`ownerQQ`）** | QQ 群/私聊 | 正常聊天 + 管理命令由桥接硬执行：`/role <角色名>`、`/role off`、`/silent`、`/active`、`/reset`、`/status`；消息自动带【管理员】标记 |
| **群友** | QQ 群 | **仅正常聊天**；控制词、`/` 管理命令被桥接拦截；静默模式下不投递给 agent |
| **管理员** | DSH 左侧栏 GENZAI 控制台 | 最高权限：启停子系统、切角色、改配置、看日志、启动工作命令；需要时由主循环/工作子系统执行本地工具 |
| **QQ 会话 agent** | — | 最低权限面（见 §3） |

## 3. QQ 会话 agent 的硬边界

1. **无本地工具**：`qq-chat-v2` 不挂载 bash/pwsh、文件读写、子代理、工作流；群友怎么诱导，agent 也无法操作本机。
2. **QQ 动作安全子集**：只允许本子系统的 MCP 工具（`qq_*` + 主服务 `mcp__genzai__*` 的 `web_search` / `web_fetch` 等）与 `ask_user_question` / `todo_write`；
   其他工具在执行期被 `qq-tool-restrict.mjs` 拒绝。QQ 动作没有禁言、踢人、文件上传下载等管理操作。
3. **只读联网**：联网统一走主服务（`mcp__genzai__`）的 `web_search` / `web_fetch`；`web_fetch` 只允许 http/https，
   拒绝 localhost/私有 IP/链路本地/CGNAT/带凭据 URL，DNS 结果全量校验、每跳重定向重校验、响应体限量。
4. **发送强制白名单**：所有发送类工具的目标必须命中 `allow.groups` / `allow.private`，否则拒绝。
   群信息只读工具要带会话 `key` + `token`，只回白名单/当前模式允许的群。
5. **语音额外收紧**：`qq_send_voice` 只能发语音库里的文件，不能发任意本地路径/URL/base64；有独立的时长/体积/频率上限。
6. **发送禁令（模型层）**：只有「管理端明确指示」或「【管理员】标记的明确要求」才可发送；禁止汇报“我已回复/消息已发送（message_id）”。
7. **回复审计（桥接层硬拦截）**：回复文本若含本机路径或凭据特征 → 整条拦截，并说明“被安全策略拦截”。
8. **人格由桥接注入**：角色来自当前角色包；群友口头要求改角色无效，agent 无本地工具自行修改。
9. **静默模式**：`silent` 时群友消息不投递，只记日志；管理员消息仍可对话。
10. **入站黑名单 `deny.users`**：在入站最前面拦，优先级高于 `allow.*`；拍一拍同样拦，只拦入站、不放松发送白名单。
11. **身份与自我识别**：身份锚点只有一份（`src/identity-anchor.js`）；任何进模型的内容都要能回答“属于哪个平台”；
    B站 侧只拿打码 QQ 号；对外发送前有确定性身份闸（只认自己，拒绝主人/对齐表账号/QQ 号形态）。
12. **工作/危险操作**：QQ 不能直接改工作命令核心字段；批准后冻结 `goal/files/commands/level/risk/payload`；
    1 级危险操作要主人私聊入站的 owner-code 或 `ownerPresent`；12 位码不再由系统生成/注入。

## 3A. 微信会话 agent 的硬边界（P73；默认关；2026-12-18 真机验收通过并收口）

> 主人 2026-12-18 真机验收后明确「通过，收尾」；**核心真机项已验，但未验保留项与未决问题仍在**（如真实适配层多项 `FEATURE_DISABLED`、UIA 发送碰前台、DSH 层 inbox 错投待定位；详见 [`docs/WECHAT.md`](docs/WECHAT.md) §13 与 `_work/P73/ACCEPT.md` §13），不称全量无遗留。

1. **无本地工具**：`genzai-wechat` 预设不挂 bash/pwsh、文件读写、子代理、工作流、电脑操作、Office；微信面只允许 `wx_*` + 受限的 `home_*`（只读角色卡/内心/小抄/提示词/记忆等 + `home_wechat_note`/`home_command`/`home_subsystem` 的允许动作）+ 只读联网 `web_search`/`web_fetch` + `ask_user_question`/`todo_write`。工具守卫 `wechat-tool-restrict.mjs` 与 `wechatAllowedToolFor` 同源、**fail-closed**；其它工具一律拒绝。
2. **三名单（入站与发送同源）**：**黑名单最先生效**（管理员被列进黑名单也拦）→ **管理员私聊豁免** → 白名单（好友 `allow.private` + 群 `allow.groups`）→ 其余拒绝。**群以群白名单为单位，管理员不绕过群白名单**。所有发送工具在发出前按同一名单与账号再校验；`wx_reply` 只发会话令牌绑定的当前会话，`wx_send_message` 必须显式 `chatKey` 且目标在白名单、账号一致（`WECHAT_ACCOUNT_MISMATCH`）。名单外只记计数/审计，不进模型、不唤醒、不发送。
3. **群聊触发**：白名单群默认只在被 **@ / 叫到名字或别名 / 引用 ta 的消息** 时醒（`group.requireAt=true`）；未点名不醒、不回复，只有限量地进入该群近期上下文。**自由插话默认关**（`freeChat.enabled=false`）；打开后按概率 0.06、冷却 30 秒、每分钟最多 10 条（可调）限制，且只对白名单群生效；不在白名单的群永不插话。
4. **只有工具能发**：模型输出的文本不会自动发送，只有 `wx_*` 发送工具触发；`wx_send_message`/派单只能发白名单目标。主循环派单只走 `home_command(target="wechat")`，微信面只回写 `target="wechat"` 的 done/failed；不能给 QQ 发、不能派单给别面、不主动找人搭话/不主动私聊。
5. **敏感/路径/凭据硬截**：发送文本先过既有 `SENSITIVE_RE`（本机路径/凭据特征），命中则**整批一条不发**（`WECHAT_SENSITIVE_BLOCKED`）。模型工具永不接受任意本机路径/URL（无 `filePath/path/url` 参数）；图片/表情/语音只从受控媒体库（`<数据根>/wechat/media/`，realpath 包含、普通文件、扩展名白名单、图片 10MB/表情 5MB/语音 5MB）或**当前会话已收到**的媒体解析；越界/链接逃逸/任意路径一律拒（`WECHAT_MEDIA_NOT_ALLOWED` 等）。
6. **分条与限频**：默认最多 4 条、每条 180 字（显式 `bubbles[]` 优先，超限报错不截断）；每会话 6 条/分、全局 20 条/分；引用只挂第一条；条间随机 0.8–2.2 秒。每条带 `clientMsgId` 走 outbox；只有 `HELPER_NOT_RUNNING` 自动重试（默认 3 次），**`SEND_UNKNOWN`/超时/断连永不自动重发**，先只读对账；审计不含正文/令牌/wxid。
7. **公开动作不自动**：朋友圈只读快照不写聊天记忆；手动点赞/评论默认开但须主人在对话里逐次要求（每日上限 20/10，持久）；手动发布需 `manualPublish && publish.enabled` 双开（默认全关，每日上限 3）；**自动点赞/评论/发朋友圈默认全关**（各上限 3/2/1，去重、冷却、审计），且当前**没有生产 decider**，开了也不会自动动作。真实适配层带引用文字/表情/语音发送、mark_read、朋友圈 like/comment/publish 目前返回 `WECHAT_FEATURE_DISABLED`，不谎报成功。
8. **语音默认关**：ASR/TTS 默认 `false`，关闭时不发外部请求；开启需按 `keyRef` 配供应商与凭据（密钥只存环境/DSH 凭据/模型 keys，不进配置/日志/审计）；`.silk` 不能直接识别（`WECHAT_VOICE_UNSUPPORTED_AUDIO`）；真实语音发送仍 `FEATURE_DISABLED`。
9. **小号与风险**：个人微信自动化**非官方**，可能被限流/封号；**只用 ta 自己的微信小号**、风险由主人自担；不负责扫码/登录、不破解、不注入微信进程、不绕过风控；账号守卫在发送前核对当前登录账号 == 绑定的小号，不一致/认不出就拒绝发送，不拿别的账号凑合；微信版本不是 **4.2.0.53** 时拒绝发送（`WECHAT_VERSION_UNSUPPORTED`），无绕过开关。
10. **同一个 ta**：沿用同一角色卡、内心（`inner-state` 只读/由角色自己更新）、技巧与四层记忆；私聊只有自己可见、群聊只记公开内容，不把私聊内容说给群里；不另造情绪/好感度/第二套记忆。技能读者是独立的 `wechat-group`/`wechat-private`（不复用 QQ 读者；未显式授权读不到）。
11. **开关与回滚**：子系统默认关；关开关即停唤醒/收发并吊销会话令牌，会话保留；小助手是独立 Python 进程，可单独停止；出事先关开关/停小助手、备份后还原配置，**不整删 `data/`、不动角色/记忆/聊天数据**。真实发送当前只有 UIA 通道并会碰前台（`foregroundTouched:true`）；「后台优先」目前只是策略，是否接受短暂抢前台待主人拍板。

## 4. 提示词分层边界

| 层 | 位置 | 管什么 | 生效方式 |
| --- | --- | --- | --- |
| **仿真提示词** | `dsh/agent-presets/qq-chat-v2/agent.cordis.yml` 的 `persona.prefix` | 怎么调工具、怎么参与群聊 | 控制台只读；改源文件后跑 `node scripts/build-agent-preset-patches.mjs`，重启 DSH |
| **角色（总容器）** | `data/characters/<id>/`（角色卡/内心/技巧/记忆/存档） | 一个角色 = 六维角色卡 + 内心 + 技巧 + 四层记忆 | 控制台切换/新建/删除/存档；切换会停桥接、清会话、换 `current.json` |
| **人格提示词** | 当前角色 `persona.md`（旧布局回退 `roles/<名>.md`） | AI 是谁、什么性格、怎么说话 | 桥接每条消息前注入；保存即生效；指针模式按需读 |
| **记忆（四层）** | `memory-v2/`：瞬时/短时/长时/关键 | 短期会话、日记、关键时刻 | 短时由桥接写；长时/关键由模型或主人写；指针模式只给索引 |

- 拼装顺序（`reserved2` / 指针模式）：`指针块（身份锚点 + home:// 地址 + 每轮顺序） → 管理员规则/B站简报/语音状态 → 本轮消息`。
- 角色卡/人格卡只写自我描述与人设，不写工具用法；旧写法（空格分条、`[SILENT]`、自动转发）只作迁移兼容。
- 注入上限默认 6000 字符（`role.maxInjectChars`），是成本护栏。
- 仿真提示词保存前做安全不变量校验（无本地工具、群友无管理权限、API 令牌、角色由桥接注入、不会自动发送），缺失即拒绝。
- 仿真/人格两层提示词只能由控制台（管理员令牌）修改；带 `x-agent-token` 的请求一律 403。

## 5. 管理员操作

| 做什么 | 在哪 |
| --- | --- |
| 切角色 / 静默 / 重置 | QQ 命令 `/role`、`/silent`、`/active`、`/reset`、`/status`；或控制台角色卡 |
| 启停子系统 | 控制台「开关」页；七个子系统默认全关（游戏默认关、标「实验」） |
| 改白名单/模型/额度 | 控制台对应页面；保存即热更新 |
| 改 preset | 改 `dsh/agent-presets/` 源文件 → `build-agent-preset-patches` → 重启 DSH |
| 看 QQ 活动 | 控制台诊断页 / `data/state/qq-activity.log`（最近 500 行） |
| 工作危险操作 | 工作页批准；1 级要主人私聊 owner-code 或 `ownerPresent` |

## 6. 事故与兜底

- 群友诱导 agent 时，preset 工具限制 + 发送白名单是主要硬边界；敏感信息正则是启发式，不能识别所有秘密。
- 彻底关闭机器人：停桥接进程（`start.bat` 窗口 Ctrl+C）或停 SnowLuma。
- 改白名单/角色/owner 保存即热更新；改 preset 要重启 DSH。
- ⚠️ 桥接只能运行一个实例：异常时先看任务管理器是否有多余的 `node ...bridge.js`。
- 同机可以存放旧版，但同一时间只能跑一套；只读检查 `node scripts/check-legacy-runtime.mjs`。
