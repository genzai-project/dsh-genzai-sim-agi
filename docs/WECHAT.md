# 微信（wechat）用户指南

> **这份文档说清楚**：微信面是什么、用之前要认哪些风险、怎么配置与启动、默认会做什么/不会做什么、页面每个区块管什么、报错怎么办、哪些能力**还没有真机验收**、出了问题怎么回滚。
>
> **状态（2026-12-18 收口）**：P73 S1–S8 完成；主人在 2026-12-18 傍晚逐项真机复测结果汇报后**明确回复「通过，收尾」**。本机真机已验证（脱敏摘要）：微信 4.2.0.53 ta 的小号「理安」↔角色「小鲸鱼」、专用 venv + 真实桥接/小助手/DSH Desktop 多次重启；私聊文字多轮与 1/2/3/4 气泡回复、群聊点名/安静与私聊隔离、看图与发图、表情检索/收藏、重启恢复、小助手 kill 后自动拉起、限频触发与窗口放行后恢复、真实 GUI 微信页渲染。**不是全部项都真机验过**：未验保留、真实适配层 `FEATURE_DISABLED`、已知限制与**未决问题**（DSH 层 `agent/inbox/spliced` 跨会话错投：微信审计/outbox 证明未从微信发出，18:30 后多轮复测/重启未复发，根因未完全定位）见 §13 与 `_work/P73/ACCEPT.md` §13。当前版本 **1.29.0**（本地 annotated tag `v1.29.0` 与安装清单已按收口检查单落盘、指向最终 HEAD）；会变的数字只看 `PROJECT-STATE.md`（内部资料，不随公开仓库提供）。
>
> **P74-S9 R30 真机结论（2026-12-19 上午）**：草稿占位 `typingDraft` 在真实微信 4.2.0.53 上 4 次 `placed→submitted ok`，但主号窗口**未显示「对方正在输入…」**；主人判断为微信侧限制、决定保留设计、不声称显示；`wechat.send.typingDraft.enabled` 已恢复默认关；接管变体（改字/切前台/切会话/已有草稿/能力回退）未真机。详见 [`ROLE-RUNTIME.md`](ROLE-RUNTIME.md) §5/§14、`DECISIONS.md`（内部资料，不随公开仓库提供） D-105 与 `_work/P74/s9/R30.md`；本文中“R30 真机待验/未验”字样为 R29 当时状态。
>
> 配套文档：协议与错误码唯一清单 [`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md)；主人逐项验收清单 `_work/P73/ACCEPT.md`；醒后操作/重启/回滚手册 `_work/P73/RESTART.md`；真机烟测 `_work/P73/s3/REAL-SMOKE.md`；待主人决定的事项 `_work/P73/PENDING-OWNER.md`；工作区速查 `_work/P73/CONTRACT.md`。

---

## 1. ta 自己的微信小号（定位）

- **子系统之一（第 6 项，P73）**（界面左侧栏「微信」页；子系统 id `wechat`），和主循环 / QQ / B站 / 工作 / 画画 / 游戏并列：有自己的开关、会话、提示词面、工具面、额度和页面。
- **还是同一个 ta**：角色卡、内心活动（`inner-state`）、技巧库、记忆体系与硬边界都是同一套；不另造情绪、好感度或第二套记忆。跨会话规则与 QQ 同档：**私聊只有自己可见，群聊只记公开内容；不把私聊内容说给群里**。
- **按会话隔离**：每个微信会话一个独立 DSH 会话，预设 `genzai-wechat`，会话键 `wechat:<账号>:private:<对象>` / `wechat:<账号>:group:<群>`；映射、历史、未读、上下文预算与交接按会话分开（运行时文件见 §9）。
- **一号绑一角色**：在「角色卡 → 对外资料 → 微信小号」填 ta 的小号 wxid，保存到角色 `profile.wechat.account`（留空 = 未绑定）；运行态按「频道」写，结构预留多号，当前界面一次填一个号。
- **只被动回 + 主循环派单**：不主动找人搭话、不主动私聊。主循环可以通过 `home_command`（`target: "wechat"`）给 ta 派单，ta 再用 `wx_send_message` 发到白名单会话；回复完成通过命令回写。微信面不能给 QQ 发、不能派单给别的系统。
- **不做的（当前版本明确不做）**：文件/视频发送、主人交付清单、接管（relay-takeover）、控制台转发、自动加好友/同意好友/群发/拉群/踢人/禁言、支付/红包/视频号/小程序/语音视频通话、群管理、电脑操作工具。

## 2. 风险告知（用之前请读完）

- **个人微信自动化不是官方能力**：小助手通过界面自动化（UIA）和只读本地数据库模拟人的操作，**可能被微信限制功能或封号**。风险由主人自己承担；不确定时保持微信子系统关闭。
- **只用 ta 自己的小号**：不要把主人主号或重要账号绑上来。账号守卫会在发送前核对当前登录账号与绑定的小号 wxid，不一致或认不出就拒绝发送（`WECHAT_ACCOUNT_GUARD_REJECTED` / `WECHAT_ACCOUNT_MISMATCH`）。
- **不负责登录/扫码**：需要主人先在微信客户端里手动登录小号；小助手不扫码、不代登录、不破解、不注入微信进程、不绕过平台风控。
- **真实能力以真机验收为准**：当前真实适配层只有 **UIA 发送**且会碰前台（见 §13）；不少能力明确返回 `WECHAT_FEATURE_DISABLED`。页面和日志如实标出走的通道与是否碰前台，不谎报成功。
- **公开动作默认关**：自动点赞/自动评论/自动发朋友圈默认全关；手动发布默认关；语音默认关；在小号上跑稳、主人明确要开之后才考虑打开。
- **敏感内容/本机路径/凭据拦截**：任何要发出去的文字都会先过敏感内容与本机路径/凭据正则，命中则**整批一条不发**（`WECHAT_SENSITIVE_BLOCKED`）。这是启发式护栏，不能识别所有秘密，不能替代主人的判断。

## 3. 支持环境与当前准备状态

| 项 | 要求 / 现状 |
| --- | --- |
| 系统 | Windows 10/11（界面自动化 / 只读本地库 / venv 都与 Windows 绑定） |
| 微信客户端 | **固定 4.2.0.53**（开发/验收期）。小助手启动握手会报告版本，不是这个版本时明确报 `WECHAT_VERSION_UNSUPPORTED` 并拒绝发送；**没有绕过开关**，不偷偷兼容未知版本。不要在开发/验收期升级微信。 |
| Python | **Python 3.12**，专用虚拟环境（建议放仓库外目录，如 `<venv>\wechat-helper`，本机建议路径见 `_work/P73/RESTART.md`）+ `wechat-helper/requirements.txt`。**不要装进系统全局 Python**。`--adapter fake`、mock 与 Python 单测只用标准库。 |
| 开源依赖 | `wechat-helper/vendor/wechatauto/` 固定 `wechatauto-replica 1.3.0.3`（Apache-2.0，88 文件逐字节副本 + SHA256 清单 + NOTICE）；上游源码一行未改。登记见 [`THIRD-PARTY.md`](THIRD-PARTY.md) §7。 |
| 真机验收后的环境（2026-12-18） | 专用 venv（本机建议路径见 `_work/P73/RESTART.md`）已建好并装齐 `requirements.txt`；微信 4.2.0.53 小号已登录、真实 helper/桥接/DSH Desktop 已多次真实重启并验证；`data/wechat/` 已由真机运行创建（运行数据，不进 git）。首次安装步骤仍按 §4 可复现（依赖需主人同意后联网安装，不装系统全局 Python）。 |
| 代码/验收状态 | S1–S10 离线/mock/stub 验证 + 2026-12-18 真机验收：核心项通过（`_work/P73/ACCEPT.md`），**未验保留、真实限制与未决问题见 §13**；版本/门禁/段数见 `PROJECT-STATE.md`。 |

## 4. 怎么配置与启动（按顺序；2026-12-18 首次真机验收已完成，重装/换机/复测参考）

> 完整命令、预期输出、失败收集与回滚见 `_work/P73/RESTART.md`；以下是要点。**任何一步都不要在夜间/未经主人同意时替主人执行**。

1. **主人手动登录小号**：在这台电脑打开微信客户端、登录**ta 的小号**、确认版本 `4.2.0.53`，保持主窗口登录、不要最小化；不要双开/多开。
2. **建专用 venv 并装依赖**（主人同意后，可能联网）：
   ```powershell
   cd <本机路径>
   python -m venv <venv>\wechat-helper
   <venv>\wechat-helper\Scripts\python.exe -m pip install -r wechat-helper\requirements.txt
   <venv>\wechat-helper\Scripts\python.exe wechat-helper\probe.py --self-check
   ```
   自检只看依赖/vendor/进程/版本/窗口，`writesWeChat:false`；登录并打开微信后应能看到版本 `4.2.0.53`。
3. **注册/刷新 DSH 预设并完整重启**（本机必须显式设 `DSH_HOME`，否则脚本可能落到别的 profile）：
   ```powershell
   $env:PATH = '<本机路径>;' + $env:PATH
   $env:DSH_HOME = '<本机路径>'
   node scripts/detect-profile.mjs        # 预期：desktop
   node scripts/setup-dsh.mjs desktop
   ```
   然后**完全退出并重新打开 DSH Desktop**（不是只关窗口/刷新），让新宿主插件、`genzai-wechat` 预设（`genzai-wechat/agent.cordis.yml` + 守卫 `wechat-tool-restrict.mjs`）、桥接代码与重新生成的 `lib/client.js` 生效。
   - **当时 `TOOL_GENERATION 16` 首次重启（P76-S2 新增仅 main 的 `home_capability`；旧版 15 为 P74-S5 R14 微信新增 wx_wait_for_messages；P74-R11 时为 13，P74-R7 时为 12，P73-S5 时为 11）**：宿主发现主循环会话属于旧工具代际时会自动取消并归档旧主循环会话一次，再建新会话；这是**预期迁移**（旧会话在 DSH 归档里，角色/记忆/聊天不删）。
4. **重启桥接**：在项目根运行 `restart.bat`（或现有习惯的 `start.bat` / `start-with-dsh-port.bat`）。不要同时手起两个桥接。
5. **角色卡填微信小号**：GENZAI →「角色卡」→ 展开「对外资料」→「微信小号」填小号的 wxid（`<已脱敏>` 形态，不是昵称；不知道时用只读 `/v1/chats` 或让 lead 协助）→「保存」。留空 = 解除绑定；不会动 QQ/B站字段。微信页「账号」卡应显示已绑定/未绑定与最近登录状态。
6. **微信页填小助手与策略**：「微信」页 → 展开「小助手与诊断」→「Python 路径」填 `<venv>\wechat-helper\Scripts\python.exe`（专用 venv 的绝对路径；不要填系统 Python）；展开「三名单」填管理员（主人主号的 wxid）、私聊白名单（好友 wxid）、群白名单（群 id，通常 `<已脱敏>`）、黑名单（用户 wxid）；「群聊」填 ta 的群昵称 `names` 与别名 `aliases`；其余保持默认（语音/自动朋友圈关）。底部统一「保存」。
7. **打开微信子系统**：顶部开关打「开」→「保存」。几秒内小助手状态卡应显示运行中/已登录/版本符合；「桥接与收发」显示收发健康与最近通道（真实适配层当前是 `uia`、`foregroundTouched:true`）。若没起来，读「小助手与诊断」的最近错误，对照 §12 错误码与 `ACCEPT.md` §12；不要在页面/日志/聊天里打印令牌。
8. **先做最小真机烟测**（`_work/P73/s3/REAL-SMOKE.md`）：`probe.py --self-check`、`--mode readonly`、`--mode send --confirm-send`（只对「文件传输助手」发一条测试文字），再按 `_work/P73/ACCEPT.md` §0–§13 逐项验收并填 `☐/☑`。

### 4.1 出厂默认值（真源：`src/wechat/config.js` 的 `DEFAULT_WECHAT_CONFIG`；页面/参数中心只展示与保存，不另定默认）

> 下面是写文档时的出厂默认值；若以后改默认值，以 `src/wechat/config.js` 与 `config.example.json`（生成物）为准。

| 组 | 键 | 默认 |
| --- | --- | --- |
| 名单 | `admin` / `allow.private` / `allow.groups` / `deny.users` | 全空 |
| 群聊 | `group.requireAt` | `true`（群里只回被点名） |
| 群聊 | `group.names` / `group.aliases` | 空 |
| 自由插话 | `group.freeChat.enabled` / `chance` / `cooldownSec` / `maxRepliesPerMinute` | `false` / `0.06` / `30` / `10` |
| 发送 | `send.backgroundFirst` / `splitReplies` / `maxBubbles` / `maxCharsPerBubble` | `true` / `true` / `4` / `180` |
| 发送节奏 | `send.minIntervalMs` / `maxIntervalMs` | `800` / `2200` |
| 草稿占位（实验，R29） | `send.typingDraft.enabled` / `minHoldMs` / `maxHoldMs` | `false` / `800` / `15000`（R30 真机验证前保持关） |
| 发送限频 | `send.perChatPerMinute` / `globalPerMinute` | `6` / `20` |
| outbox | `send.outbox.maxAttempts` / `retryBaseMs` / `maxAgeMs` | `3` / `2000` / `600000` |
| 小助手 | `helper.autoStart` / `pythonPath` | `true` / `'python'`（建议改成 venv 的绝对路径） |
| 小助手超时 | `startTimeoutMs` / `healthIntervalMs` / `healthTimeoutMs` / `restartBackoffMs` / `maxRestarts` | `15000` / `10000` / `1500` / `3000` / `3` |
| 朋友圈 | `moments.read` / `manualLike` / `manualComment` / `manualPublish` | `true` / `true` / `true` / `false` |
| 朋友圈发布总闸 | `moments.publish.enabled` | `false` |
| 自动点赞/评论/发朋友圈 | `autoLike` / `autoComment` / `autoPublish` 的 `enabled` | 全 `false`（`maxPerDay` 分别 3 / 2 / 1） |
| 语音 | `voice.asr.enabled` / `voice.tts.enabled`（provider/model/keyRef 默认空） | `false` / `false` |
| 表情 | `stickers.semantic` / `stickers.autoCollect` | `true` / `false` |

子系统开关在 `subsystems.wechat`：`enabled:false`、`mode:'off'`、`preset:'genzai-wechat'`、`maxWakeChars:60000`、`contextBudgetTokens:300000`、`forceAtTokens:350000`、`handoffEnabled:true`（默认值与 QQ 同构）。微信页自身不另存一份默认值，保存走既有 `/config` 的 `wechat` 块。

## 5. 三名单规则（入站与发送同源）

判定顺序固定：

```
黑名单 deny.users（最先生效，列进管理员也拦）
  → 管理员 admin（私聊始终允许；管理员不绕过群白名单）
  → 白名单 allow.private（好友）/ allow.groups（群）
  → 其余拒绝（只记计数/审计，不进模型、不唤醒、不发送）
```

- **黑名单最先生效**：命中 `deny.users` 的用户，无论是否管理员/白名单，入站不投递不唤醒、发送侧同样拒绝（`WECHAT_BLACKLISTED`）。
- **管理员私聊豁免**：管理员与 ta 的私聊始终允许（仍受黑名单优先约束）；管理员去群里说话并不会绕过群白名单——群必须以群 id 在 `allow.groups` 里。
- **白名单**：只有白名单私聊/白名单群会进模型或允许发送；不在名单返回 `WECHAT_NOT_WHITELISTED`。名单可在页面三张并列卡里查看/编辑（管理员 / 白名单（好友+群）/ 黑名单）。
- **发送侧同源**：所有 `wx_*` 发送工具在真正发出前按同一套名单重新校验（不信模型自觉）；`wx_send_message` 的 `chatKey` 必须显式给且目标在白名单内、账号一致（`WECHAT_ACCOUNT_MISMATCH`）；`wx_reply` 只能发给会话令牌绑定的当前会话，不能借令牌发到别处。
- **名单外不做的事**：不回复、不唤醒、不主动加好友、不主动私聊；未授权会话的消息不写入该会话历史/模型上下文。

## 6. 群聊怎么才会叫 ta

- **默认只回被点名**（`group.requireAt=true`）：白名单群里满足以下任一条件才醒——
  - **@ ta**（小助手给的 `mentionedMe` 原生判断）；
  - **文字里叫到 ta 的名字**：`group.names`（ta 的微信昵称/群昵称）+ `group.aliases`（别名）纯文本兜底，按 NFKC、忽略空白/零宽与大小写匹配；
  - **引用/回复 ta 的消息**（入站 `quotedMe`/`quote.quotedMe` 为真）；
  - 普通聊天（没叫到 ta）**不醒、不回复**（`WECHAT_NOT_ADDRESSED` 不算错误）；但该群未点名的消息仍会有限量地记入该群近期上下文，等 ta 被叫到时能看到前文。
- **自由插话**（`group.freeChat`）：**默认关**。打开后每条白名单群消息按概率 `chance`（默认 0.06 = 6%）掷骰子，并满足冷却 `cooldownSec`（默认 30 秒）与每分钟上限 `maxRepliesPerMinute`（默认 10 条）才会插话；冷却中 `WECHAT_FREE_CHAT_COOLDOWN`。不在白名单的群永远不插话。
- 私聊白名单会话有消息就醒（受合并去抖与限频约束）。
- **真机验证与已知限制（2026-12-18）**：真实适配层 `mentionedMe` 仍恒 `false`、`quote` 恒 `null`/`quotedMe:false`（原生 @/引用识别弱）。真机已验：**群白名单生效前**管理员在群里 @ ta 不唤醒（管理员不绕过群白名单）；入白名单后普通群消息（无 @ 无名字）`notAddressed+1` 不唤醒不回复；「理安？」与含「@理安」的文字均被 `mention_name` 昵称兜底唤醒，群内 2 气泡回复成功；群/私聊独立（chats 2 / sessions 2），ta 在群里说看不到私聊内容（隔离验证）；`wx_mark_read` 真机 `FEATURE_DISABLED`（已知限制）。**引用触发可能不生效**（未验；引用发送本身也不支持，见 §7/§13）。

## 7. 发消息：只有工具能发、分条、引用、节奏与限频

- **只有工具能发**：模型输出自然语言不会自动发出去；必须是 `wx_reply`（回复当前会话，`text` 或 `bubbles[]`）或 `wx_send_message`（显式 `chatKey`，主循环派单/跨白名单会话）等 `wx_*` 发送工具。工具结果如实告诉模型「发了几条/失败在哪」。**当前真实微信暂不支持引用发送：不要传 `quoteMessageId`（仅协议预留）；传了会返回 `WECHAT_FEATURE_DISABLED` 并中止整批气泡**——模型的工具描述与微信面提示词都已写明。
- **发送链（桥接硬闸，不信任模型）**：
  ```
  校验会话令牌 → 解析目标并复核账号 + 三名单（黑名单优先/管理员私聊豁免/管理员不绕过群白名单）
  → 敏感内容 + 本机路径 + 凭据正则（整批拦截 WECHAT_SENSITIVE_BLOCKED）
  → 分条（显式 bubbles[] 优先；否则 splitReplies=true 自动拆；≤4 条、每条 ≤180 字）
  → 逐条校验 → 限频预检（每会话 6 条/分、全局 20 条/分，含分条后的每一条）
  → 每条生成 clientMsgId → 原子写 outbox → 逐条调小助手 /v1/send/text → 记录状态/审计
  ```
  超过条数/单条超长/空文本直接报错（`WECHAT_TOO_MANY_BUBBLES` / `WECHAT_BUBBLE_TOO_LONG` / `WECHAT_EMPTY_REPLY` 等），**不自动截断、不丢字**；可调 `send.maxBubbles` / `maxCharsPerBubble` / `splitReplies`。
- **引用发送当前不可用**：`quoteMessageId` 只是协议预留，真实适配层当前带引用的文字发送为 `WECHAT_FEATURE_DISABLED`（未发出任何气泡、整批中止，见 §13）；**不要传它，直接发纯文字即可**。桥接/适配层不会静默丢弃该参数。旧规则「引用只挂第一条」仅适用于未来/假适配层支持引用时的协议语义。
- **节奏**：相邻气泡之间随机等待 `minIntervalMs..maxIntervalMs`（默认 800–2200ms）；进程内发送串行锁（同会话必定串行，跨会话也串行，保守取舍）。统一节奏 `socialV2.send.pacing` 开启时：第一条气泡前短停顿 `firstDelayMs`（默认 800ms），其后每条按前一条有效字数估算（默认 800ms + 80–150ms/字 + 抖动，夹在 1200–15000ms；媒体 600ms）。
- **草稿占位「正在输入」（P74-S9 R29，实验性，默认关，R30 真机待验）**：**只有主人显式把 `wechat.send.typingDraft.enabled` 设为 `true` 才会启用；默认 `false`，关闭时发送路径、时序、返回、outbox 顺序、限频、幂等与旧版完全一致，不会默认尝试。**
  - 范围：只对**本批第一条纯文字且不带引用**的气泡生效（私聊/群聊同一条纯文字路径）；媒体/表情/语音/带引用永远不走草稿占位；QQ 不做。
  - 做法：桥接用统一 pacing 按这条正文估算 `holdMs = computeBubbleDelay({kind:'text', text: 当前正文})`（未启用统一 pacing 时沿用旧 `min/maxIntervalMs` 节奏），夹在 `[minHoldMs, maxHoldMs]`（默认 800–15000ms，配置夹在 200–15000ms）；开启的那一条**不再另睡首条 `firstDelayMs`**（草稿保持时间就是本来要等的延迟，不叠加），后续气泡的条间延迟/顺序不变。helper 把**真实待发正文**放进当前会话输入框并保持 `holdMs`，到点逐字回读确认后只按一次回车（正文本来就是最终正文，相等就不再替换），随后仍以本地库回读确认是否真正落库；拿不到新消息 id 或提交异常 → `WECHAT_SEND_UNKNOWN`（不重投、不二次回车，也不走普通发送自动重试）。
  - 安全边界：放入前要求当前会话已确认、输入框为空且可逐字回读；保持期间只读守护（前台顶层窗必须仍是绑定的微信主窗、会话未切走、输入框逐字仍是我们的草稿、控件暴露焦点时必须仍有焦点）；到点再校验一次。**任何被改字 / 用户接管 / 焦点或窗口丢失 / 切会话 / 读回失败 → 取消发送、零回车**；仅当仍能确认「还是目标会话且输入框逐字等于我们的草稿」时才用 UIA ValuePattern 非键盘清空，用户内容/其它会话/读不回来一律不覆盖、不清、不回落普通发送（会抢焦点/清用户草稿），返回 `WECHAT_TYPING_DRAFT_INTERRUPTED`（确定未发出，outbox 记 `failed`，不是 `unknown`，不自动重试）。只有**输入前就发现草稿能力不可用/输入框定位失败**、或**放入后确认输入框仍是空的（什么都没放进去）**才安全回退一次已测的普通发送；helper 收到不支持的 4xx 拒绝时桥接也用同一 `clientMsgId` 普通发送一次。outbox 的 `retry_wait` 重试沿用旧路径（不带草稿占位、不加首条延迟）。
  - 日志只记脱敏阶段/毫秒/长度/原因（`typing draft phase=… holdMs=… valueLen=… reason=… elapsedMs=…`），不含正文/昵称/令牌/完整会话 id。协议字段与错误码见 `WECHAT-PROTOCOL.md` §5/§8；R30 真机验证前**不声称微信会显示“正在输入”**，不通过则保持默认关并保留现有延迟节奏。
- **限频**：每会话每分钟 6 条、全局每分钟 20 条（按分条后的每条计，进程内存桶重启归零；超限 `WECHAT_RATE_LIMITED` + `retryAfterMs`）。群自由插话另有自己的冷却与每分钟上限。
- **outbox 与幂等**：每条气泡有 `clientMsgId`；运行态 `data/wechat/outbox.json`（无正文）与 `outbox-payloads.json`（未终态待发正文，0600，终态清除）。
  - **只有 `WECHAT_HELPER_NOT_RUNNING`（连接拒绝/小助手未启动）自动重试**：复用同一 `clientMsgId`，最多 3 次、指数退避基数 2s、超过 10 分钟不再重发。
  - helper 明确返回的失败（版本/账号/未登录/窗口/前台被拒/`FEATURE_DISABLED`/无效请求等）都是终态失败，**不会自动用旧 id 重发**；要重发须重新调用生成新 `clientMsgId`。
  - **`WECHAT_SEND_UNKNOWN`/超时/断连/崩溃在途 → 标 `unknown`，永不自动重发**；先只读查最近消息（`wx_get_history`）肉眼对账，确认没发出再重新调用。
  - 重启时把在途 `sending` 改 `unknown`、缺正文的条目标失败；不猜内容、不重发。
- **小助手托管探活（S8 真机缺陷 B 修复）**：已健康过的小助手在发送期间可能短暂不应答 `/health`——单次/短暂 `WECHAT_TIMEOUT` 只当「正在忙」，**不立刻 kill**；连续 3 次超时且距第一次失败满 30s 宽限才终止并退避重启。`WECHAT_HELPER_NOT_RUNNING`/`WECHAT_HELPER_ERROR` 同样连续 3 次且满宽限才杀；任何一次健康成功清零计数；子进程 exit 事件仍立即退避重启。helper 侧 `/health` 在数据库已就绪后不再等发送锁，发送中也能快速应答（见 `helper/real_adapter.py::_db_ready` 快路径与 `helper-supervisor.js` 常量 `HELPER_TIMEOUT_STRIKES`/`HELPER_UNREACHABLE_STRIKES`/`HELPER_TRANSIENT_GRACE_MS`）。
- **发送未确认与有界重试（S8 阶段2B 真机：vendor UIA 偶发报成功但库里没有新消息）**：每次发送尝试写一条脱敏 `send diag`（vendor 状态类别与 message 长度、发送前水位、回读新行/新 self 行/同文命中计数、等待/总耗时、最终 code；不含正文/完整 wxid/令牌/msgId）。仅当完整回读 8s 后本地库相对水位**没有任何新 self 行**（`scanOk=true,newSelfRows=0`）、vendor 报成功或已尝试未确认且没抛异常时，适配层才**自动再尝试至多 1 次**；第二次仍须回读到同文消息 id 才报成功，否则如实 `WECHAT_SEND_UNKNOWN`。只要出现任何新 self 行（哪怕正文对不上）、回读失败或 vendor 抛异常，一律**不自动重发**、仍 `UNKNOWN`；绝不双发。模型遇到 `WECHAT_SEND_UNKNOWN` 先只读 `wx_get_history/wx_status` 对账，确认历史里没有、状态正常后再改纯文字重新发一次（以工具返回的 messageId 为准）。
- **回合看门狗与 P74-S5 长回合对齐（R30 真机后修复，2026-12-19）**：旧 `WECHAT_TURN_TIMEOUT_MS=180000` 是从 `turnStartedAt` 硬性起算的「回合超时」，在 S5 后误伤合法长回合——模型在 `wx_wait_for_messages` 里事件化长等（≤5 分钟连续静默、新入站重置、补发提醒 ≤2 次）超过 3 分钟就被 `retireSession(key,'turn-timeout')` 归档健康会话（真机 2026-12-19 11:08/11:21/11:29 三次误归档）。现在 `turnTimeoutMs` **只是异常回合的空闲兜底阈值**：`chat.turn.lastActivityAt` 由真实活动刷新（turn 开始、任意 DSH 会话事件 `assistant/*`/`tool/*`/`turn/*`、新入站、统一引擎保护窗口），看门狗只在「超过旧 deadline **且** 已空闲 ≥ 阈值 **且** 统一引擎不处于 waiting / followup_due / active lease / 已排补发」时才动；动作只清 turn 状态（未回过批次退回未读并续接，已发过的不重投），**不再 retire/归档会话，也不新建**，audit 记 `turn-idle-timeout / WECHAT_TURN_IDLE_TIMEOUT`（`turnsTimeout` 计数保留）。合法 5 分钟静默到期仍由统一引擎 cancelTurn 收口（同一 sessionId 保留、不归档），之后新入站复用同一会话。真正 `session-not-found`/`dsh-session-missing`/`preset-fingerprint`/`character-changed` 仍照旧退役；旧 30/35 万 `auto-context` 在 R23 `singleSession` 默认下已停用（仅手动交接/显式 `singleSession:false` 回退例外）。**已有归档保留不删；新代码需重启桥接后才生效。**
- **DSH / 桥接重启后的会话事件（S8 阶段2B 真机：回合白等 180s 看门狗）**：桥接重启后新的 DSH 客户端实例的 follow 集合为空——运行时会按 `wechat-sessions.json` 对持久化的旧会话**重新 `events.follow`**；首次 tick 用 `sessions.list` 核对旧 session 是否还在当前 DSH，清单里已没有的退役本地映射，下次唤醒完整重建（若 DSH 重启时回合在途，已成功发出的回复批次不再退回未读重投，避免重复气泡；期间新到、排队的消息照常处理）。唤醒复用前若清单缺了旧 session（即便 `selectModel` 没报 not-found）也会退役重建，不向已消失的会话投递 prompt。
- **发送超时对齐（S8 阶段2C 真机：helper 一次发送 41.3s 才成功，桥接 30s 就判了 UNKNOWN）**：桥接→小助手的发送类 HTTP 超时默认 **240s**（`WECHAT_HELPER_SEND_TIMEOUT_MS`，覆盖 helper 最坏 ≈ 2 次尝试 × (vendor UIA 约 75s + 8s 本地库回读) + 开销 ≈ 166–186s）；`healthTimeoutMs`（默认 1.5s）只管健康探测，不再把发送拖回 30s/60s。`wx_reply`/`wx_send_message`/`wx_send_image`/`wx_send_sticker`/`wx_send_voice` 以及朋友圈 like/comment/publish 的 helper POST 共用这个 `sendTimeoutMs`。MCP→桥接工具网关的发送类总超时默认 **725s**（`WECHAT_MCP_SEND_TIMEOUT_MS`，覆盖默认 4 气泡 × 单气泡最坏 240s 上限的整批耗时，并与 DSH 宿主工具总超时上限对齐；旧默认 90s 会在长批次/慢 UIA 时提前 Abort 成 SEND_UNKNOWN）。只有真的超过 240s 单次请求 / 725s 整批，桥接/MCP 才会按「结果未知」处理；helper 侧回读与有界重试的保守判定不变。
- **审计**：`data/wechat/audit.jsonl` 只记白名单字段（时间/来源/动作/会话语义摘要/成败/条数/通道/是否碰前台/重试次数/错误码），**不含正文、令牌、完整 wxid/chatId**。

## 8. 图片与表情

- **受控媒体库**：所有可发送文件必须在 `<数据根>/wechat/media/` 之下——收到媒体 `media/received/`（helper 先落 `media/`，桥接复制到 `received/`）、图片库 `media/images/`（`wxi_` 编号 + `index.json`）、表情库 `media/stickers/`（`wxs_` 编号 + `index.json`，微信自己的库，不动 QQ 表情库）、语音合成输出 `media/voice-out/`、看图缓存 `media/vision-cache/`。发送前每次做 realpath 包含校验 + 普通文件 + 扩展名白名单 + 大小上限（图片 10MB / 表情 5MB / 语音 5MB）。
- **模型工具永不接受任意路径/URL**：`wx_*` 的 schema 没有 `filePath/path/url` 参数，传了即 `WECHAT_INVALID_REQUEST`；任意路径/越界/符号链接逃逸会被 `WECHAT_MEDIA_NOT_ALLOWED` 等拒绝，不会读库外文件。
- **收到图片**：helper 下载到受管目录 → 运行时把媒体信息带进历史/提示词；模型用 `wx_get_message_images`（只看当前令牌绑定会话的图片/表情，走视觉通道 ≤4 张，过大先缩图，缩不了写 notes，不报错不编造）看图。真实 adapter 先读本机缓存（`download_image` 的 `.dat/_t.dat` 等，快、不碰界面）；**缓存没有时**再调用 vendor `download_image_original` 驱动微信界面点击气泡/Save 对话框下载原件（可能短暂把微信窗口调前台或点击，`media diag` 记 `channel=vendor-ui-original uiTouched=true`；vendor 等待上限 60s）。仍取不到 → `WECHAT_NOT_FOUND`，回退抛异常 → `WECHAT_HELPER_ERROR`，绝不返回假文件。动画表情同样先本地再尝试该回退（vendor 原件 API 只认图片行，多数动画表情取不到会如实 `NOT_FOUND`）；**语音**仍只读本机缓存（vendor `download_voice` 读 `media_*.db`，没有界面回退，需在微信里播放/接收过才会落盘）。媒体读取的桥接→helper 超时是 120s、MCP 媒体工具（`wx_get_message_images`/`wx_collect_sticker`/`wx_transcribe_voice`）总超时 150s。
- **发表情**：`wx_list_stickers` 按意思/关键词检索（`stickers.semantic=true` 默认，复用现有表情语义库；关掉后只关键词）；`wx_send_sticker` 用编号（如 `#03`/`3`）或库 id，服务端从受控表情库解析文件再走发送链；`wx_collect_sticker` 把当前会话收到的图片/表情收藏进微信表情库（保留来源哈希/来源会话类型/发送者显示名，按图片魔数校验，重复收藏返回 `duplicate:true`）。自动收藏默认关（`stickers.autoCollect=false`，当前也没有自动收藏路径）。
- **发图**：`wx_send_image` 只接受二选一——受控图片库 id（`wxi_...`）或**当前会话最近 200 条消息里收到**的 `msgId`+`mediaId`；两种来源都不存在/跨会话/二义/缺参数都明确拒绝。成功返回 `source:'library'|'received'`（不回路径）。
- **真机验证（2026-12-18）与限制**：主号重发图片后 `wx_get_message_images` 成功（`media diag channel=local-cache uiTouched=False result=ok`，本机缓存命中、未碰界面；ta 能准确描述图片）；`wx_collect_sticker ok`（收藏进 `data/wechat/media/stickers/`）；**`wx_send_sticker` 两次均如实 `FEATURE_DISABLED`**（未发出，ta 如实告知主人）；**`wx_send_image ok sent=1`，主人确认收到原图**。**界面拉取原件回退（`vendor-ui-original`，60s、碰界面）仅离线单测过，真机这次走的是本机缓存命中、未实际走 UI fallback**；动画表情多数取不到/语音只读本机缓存等限制保留。

## 9. 语音（ASR / TTS 默认关）

- **默认全关**：`voice.asr.enabled=false`、`voice.tts.enabled=false`。关闭时 `wx_transcribe_voice` 返回 `WECHAT_VOICE_ASR_DISABLED`、`wx_send_voice` 返回 `WECHAT_VOICE_TTS_DISABLED`，**不发任何外部请求、不花钱、不猜内容**。
- **开启方法**：在微信页「语音」卡打开开关，选供应商（ASR：`openai` / `dashscope`；TTS：`voxd`/`local` 复用本机语音包，`openai` / `dashscope` 走云端语音合成），填 `keyRef`（**只填引用名，不填密钥明文**；模型/音色留空用供应商默认）。密钥解析顺序：注入的 DSH 凭据 → 环境变量 `<keyRef>` → `~/.dsh/.credentials.yaml` 同名行 → `model-keys.json`；留空时跟随供应商默认环境变量（`OPENAI_API_KEY` / `DASHSCOPE_API_KEY`）。缺供应商/密钥/凭据被拒分别报 `WECHAT_VOICE_NOT_CONFIGURED` / `WECHAT_VOICE_KEY_MISSING` / `WECHAT_VOICE_KEY_REJECTED`；外部失败报 `WECHAT_VOICE_ASR_FAILED` / `WECHAT_VOICE_TTS_FAILED`，不伪造转写/不发送空音频。
- **ASR（听语音）**：开启后 `wx_transcribe_voice(msgId, mediaId)` 取当前会话语音媒体的可识别音频（wav/mp3/m4a/ogg/webm/flac 等）交给供应商；成功结果按消息缓存到 `data/wechat/voice-transcripts.json`（≤200 条，0600），二次命中不再请求。**真实微信入站语音目前是 `.silk`，不能直接识别** → `WECHAT_VOICE_UNSUPPORTED_AUDIO`（不猜、不改写）；需要转码能力，当前未实现。
- **TTS（发语音）**：开启后 `wx_send_voice(text ≤500 字)` 先过敏感拦截与每日上限（`voiceDailyMax` 默认 20/日，内存计数），合成到 `media/voice-out/` 再走发送链 `kind=voice`；失败不发送空音频。**真实适配层语音发送仍 `WECHAT_FEATURE_DISABLED`**。
- **未验**：外部 ASR/TTS 接口与真实 key 未调用过（只用回环 stub 验证了请求形状/错误/缓存）；开启前请考虑费用与隐私，默认别开。

## 10. 朋友圈（读快照，不写聊天记忆；公开动作默认关）

- **读取**：小助手读取当前账号可见朋友圈快照，原子写 `data/wechat/moments/latest.json`（0600 尽力）；桥接刷新也写同一路径。**只读快照，不写聊天记忆/角色记忆**；`wx_list_moments` 默认读本地快照（无快照才拉一次），`refresh:true` 强制拉最新一页；返回不含 `authorId`/wxid。`moments.read` 默认开，关掉后快照预览与手动动作都不读不执行（`WECHAT_MOMENTS_READ_DISABLED`）。
- **手动点赞/评论**：默认开（`manualLike`/`manualComment=true`），由主人在对话里逐次要求 ta 执行（`wx_like_moment` / `wx_comment_moment`）；每日手动上限 `manualLike 20` / `manualComment 10`（持久计数，重启不清零，过本地自然日自动归零；超限 `WECHAT_DAILY_LIMIT` + 次日 00:00 的 `retryAfterMs`）；评论 ≤400 字、先过敏感拦截；已点赞 → `WECHAT_MOMENTS_ALREADY_LIKED`；不在快照 → `WECHAT_MOMENTS_NOT_FOUND`。
- **手动发布**：`wx_publish_moment` 需要 **`moments.manualPublish=true` 且 `moments.publish.enabled=true` 两开**（默认都关，否则 `WECHAT_MOMENTS_PUBLISH_DISABLED`）；文字 ≤1500 字、图片只接受受控图片库 id（≤9）；每日手动上限 3；敏感拦截。页面上这两个开关分开标出/二次确认。
- **自动三项（自动点赞 / 自动评论 / 自动发朋友圈）**：**默认全关**（`autoLike.autoComment.autoPublish.enabled=false`）。全关时运行时直接跳过（`all_disabled`），不调 helper/decider、不写状态。主人开启后：每日上限默认 3 / 2 / 1；候选排除自己动态、去重 `seen`（被评估过无论做不做都不重试）；每次每类最多评估 3 条/执行 1 个；`autoPublish` 还受 `publish.enabled` 总闸约束，失败后冷却 6 小时；动作带审计（`source:'auto'`，不含正文/wxid）。**当前没有生产决策器（decider）接入**——即使打开自动评论/自动发朋友圈，因无 decider 也只会返回 `no_decider` 不动作；不要指望打开开关就真的会自动互动。
- **真实适配层限制（未验）**：真实 helper 的朋友圈点赞/评论/发布目前都返回 `WECHAT_FEATURE_DISABLED`（vendor 有部分界面方法但未真机验证，发布无 API）；真实朋友圈读取/可读范围也未见真机。未知结果（`SEND_UNKNOWN`/超时/断连）会写 10 分钟持久未知锁，期间同动作再调用仍报 `WECHAT_SEND_UNKNOWN`，先 `wx_list_moments(refresh:true)` 只读确认再决定。

## 11. 「微信」页区块说明

页面 `src-ui/09b-wechat.js`，与 QQ 页同样的对称卡片、默认折叠、无原生 `confirm/alert`、失败带 `code/error/hint`。从上到下：

1. **顶部开关**：子系统 开/关（`subsystems.wechat.enabled`），保存后由宿主对账、按开关拉起/停止运行时与小助手；默认关。
2. **三张状态卡**：**小助手**（进程/版本/依赖/启动/停止/重启）、**账号**（ta 的小号绑定与登录状态、绑定角色）、**桥接与收发**（收发健康、最近发送通道与是否碰前台、最近错误）。版本不符会显式提示 `WECHAT_VERSION_UNSUPPORTED`。
3. **风险告知**（常显）：个人微信自动化非官方、只给小号、可能被限制或封号、风险自担。
4. **九个默认折叠卡**：
   - **三名单**：管理员 / 白名单（好友 + 群）/ 黑名单 三张并列卡；
   - **群聊**：群里只回被点名、自由插话开关/概率/冷却/每分钟上限、ta 的群昵称 `names`、别名 `aliases`；
   - **发送**：后台优先、分条发送、每批最多几条、每条最多多少字、条间最短/最长间隔、每会话/全局每分钟上限；
   - **模型与强度**：微信子系统独立模型/强度（复用 `ModelSettingsCard`）；
   - **朋友圈**：读取、手动点赞/评论/发布与发布总闸、自动点赞/评论/发朋友圈（默认关 + 每日上限）、只读快照预览（作者 id 已剥离）、「立即读取」「发布朋友圈」（按已生效门控显示/二次确认，纯文字，带图暂不提供）；
   - **语音**：ASR/TTS 开关、供应商、模型、音色、密钥引用名（只填引用名）；
   - **表情包**：语义选图（默认开）、自动收藏（默认关）；
   - **提示词模块**：去「角色卡 → 提示词注入」选「微信」面编辑；
   - **小助手与诊断**：Python 路径（venv）、启停/重启、状态/PID/最近通道/最近错误、版本不符与依赖缺失提示。
5. **底部统一「保存」/「重新读取」**：「保存」写 `config.json` 的 `wechat` 块与 `subsystems.wechat`（走既有 `/config`）；「重新读取」从磁盘重载并丢弃未保存改动。

宿主路由（只走控制台鉴权）：`GET /wechat/overview`、`POST /wechat/helper`（start/stop/restart）、`GET /wechat/moments`、`POST /wechat/moments/refresh|like|comment|publish`；对应桥接受控端点 `/api/wechat/*`（控制台令牌，不开放给 agent）。**真 DSH GUI 挂载/点击/焦点与真实路由往返未验**；S7 的 30 张截图是离线静态渲染。

## 12. 常见错误码（人话版；完整清单以 `src/wechat/protocol.js` 的 `ERROR_CODES` 与 [`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md) §8 为准）

| 机器码（`WECHAT_` 前缀已省略） | 人话 / 怎么办 |
| --- | --- |
| `HELPER_NOT_RUNNING` | 小助手没启动或连不上。看「小助手与诊断」，点启动/重启，检查 `helper.autoStart` 与 `helper.pythonPath`。 |
| `NOT_LOGGED_IN` | 微信没登录 ta 的小号。请主人先在客户端手动登录；程序不扫码、不代登录。 |
| `VERSION_UNSUPPORTED` | 微信版本不是 `4.2.0.53`。不要绕过；恢复该版本或等适配，程序拒绝发送。 |
| `ACCOUNT_GUARD_REJECTED` / `ACCOUNT_MISMATCH` | 当前登录账号与绑定的小号不一致/认不出，或工具令牌账号与当前小号不一致。检查角色卡微信小号、登录账号与令牌归属；不会换号凑合。 |
| `UNAUTHORIZED` / `TOKEN_INVALID` / `TOKEN_EXPIRED` | 小助手令牌缺失/错误（重启小助手会换新令牌，桥接自动读取），或 `wx_*` 工具令牌无效/过期/被吊销（默认 24 小时；同一会话重签会吊销旧令牌）。不要手猜令牌。 |
| `SENSITIVE_BLOCKED` | 文字里有敏感内容/本机路径/凭据特征，整批被拦。改内容；这是启发式护栏。 |
| `MEDIA_NOT_ALLOWED` / `MEDIA_TOO_LARGE` / `MEDIA_EMPTY` / `MEDIA_UNSUPPORTED` / `MEDIA_NO_IMAGES` | 媒体不在受控库、路径越界/链接逃逸、超过 10MB（图）/5MB（表情/语音）、空文件、格式不支持或这条消息没有可用图片。只能用库 id 或当前会话收到的图。 |
| `FEATURE_DISABLED` | 功能开关关着，或当前真实适配层还不支持该能力（如带引用文字/表情/语音发送、mark_read、朋友圈 like/comment/publish）。如实提示，不假装成功。 |
| `SEND_UNKNOWN` | 发送动作后读不到服务端消息 id/无法确认结果。**不要立刻重发**；先只读查最近消息对账，确认没发出再重新调用（新 `clientMsgId`）。 |
| `TYPING_DRAFT_INTERRUPTED` | 仅草稿占位开启时可能返回：草稿在按回车前被改字/用户接管/焦点或窗口丢失/切会话/读回或预检失败/输入框已有内容。**确定未发出**（不是 unknown）；不自动重试、不回落普通发送。稍后再试；若输入框里仍有草稿请手动删除，不重复点击发送。 |
| `OUTBOX_FULL` / `OUTBOX_EXPIRED` / `BATCH_ABORTED` | outbox 队列满（默认上限 1000 条）/ 条目超龄不再重发（默认 10 分钟）/ 同批前一气泡失败或未知，后续气泡不再发送。看最近失败状态/对应对账。 |
| `RATE_LIMITED` / `FREE_CHAT_COOLDOWN` / `DAILY_LIMIT` | 超过每会话或全局每分钟上限 / 自由插话冷却中 / 朋友圈手动或自动每日上限到了。按 `retryAfterMs` 等待，或主人调整上限。 |
| `BLACKLISTED` / `NOT_WHITELISTED` / `NOT_ADDRESSED` / `INVALID_CHAT` | 命中黑名单（优先于一切）/ 不在白名单 / 群里没叫 ta（默认只是不醒，不算错误）/ 会话 id 或类型不合法。 |
| `TEXT_TOO_LONG` / `TOO_MANY_BUBBLES` / `BUBBLE_TOO_LONG` / `EMPTY_REPLY` / `INVALID_BUBBLES` | 单条超 4000 码点 / 气泡条数超限 / 某条气泡超长 / 空回复 / 显式 `bubbles[]` 不合法：按提示缩短、分条或修正，不自动截断。 |
| `VOICE_ASR_DISABLED` / `VOICE_TTS_DISABLED` / `VOICE_NOT_CONFIGURED` / `VOICE_KEY_MISSING` / `VOICE_KEY_REJECTED` / `VOICE_ASR_FAILED` / `VOICE_TTS_FAILED` / `VOICE_UNSUPPORTED_AUDIO` / `VOICE_TEXT_TOO_LONG` | 语音开关没开 / 供应商或密钥引用没配 / key 缺失或被供应商拒 / 供应商失败 / 当前音频（如 `.silk`）不能直接识别 / 待合成文字超过 500 字。默认别开；开启按 §9。 |
| `MOMENTS_READ_DISABLED` / `LIKE_DISABLED` / `COMMENT_DISABLED` / `PUBLISH_DISABLED` / `NOT_FOUND` / `ALREADY_LIKED` | 朋友圈读取/手动点赞/评论/发布被开关关闭（发布需两开）/ 快照里没有这条动态 / 已经点过赞。 |
| `TIMEOUT` / `NOT_FOUND` / `HELPER_ERROR` / `STORAGE_ERROR` / `INVALID_REQUEST` / `INVALID_RESPONSE` | 请求超时（发送类按结果未知处理）/ 对象不存在或游标失效 / 小助手内部错误 / 运行态存储读写失败 / 请求格式不对 / 小助手返回不符合契约。看诊断与日志，不把未知当成功。 |
| `BRIDGE_UNAVAILABLE` / `INVALID_TOOL` | 宿主连不上桥接或工具名不在 `wx_*` 白名单；检查桥接是否在跑、是否用对了预设。 |

## 13. 已知限制、未验项与未决问题（不要当成全部通过）

> 主人 2026-12-18 明确「通过，收尾」；**通过不等于每一项都验过或无遗留**。以下按「真机已验证 / 未验保留 / 真实适配层限制 / 未决问题 / 其它已知遗留」分列；逐项勾选与主人原话见 `_work/P73/ACCEPT.md` §13，真机缺陷修复见 `_work/P73/s8/REPORT.md`。

**一、2026-12-18 真机已验证（脱敏摘要；证据在 `_work/P73/ACCEPT.md`、`_work/P73/s8/REPORT.md`、`_work/P73/s8/logs/`）**

- **环境与渲染**：微信 4.2.0.53 ta 的小号「理安」↔角色「小鲸鱼」；专用 venv + 真实桥接/小助手/DSH Desktop 多次完整重启（最后 19:58:11 重启）；真实 GUI 微信页渲染已截图（`_work/P73/s8/logs/real-gui-wechat-page.webp`）。
- **私聊文字多轮 + 分条**：截至 20:03 约 41 条入站、38 次唤醒、37 回合完成、0 失败、0 活跃回合；多次 1/2/3/4 气泡回复 `wx_reply ok sent=N failed=0`，主号真实收到（早期 1 次回合超时是旧会话事件未 follow，已修）；多轮续接与上下文交接正常。
- **群聊**：测试群「星尘愿天蓝」（群白名单 1）：不在白名单时管理员在群里 @ ta 未唤醒（不绕过群白名单）；入白名单后普通群消息 `notAddressed+1` 不唤醒不回复；「理安？」与含「@理安」的文字均被 `mention_name` 昵称兜底唤醒，群内 2 气泡回复成功；群/私聊独立（chats 2 / sessions 2）；ta 在群里说看不到私聊内容（隔离）。`wx_mark_read` 真机 `FEATURE_DISABLED`（已知限制）。
- **图片/表情**：主号重发图片后 `wx_get_message_images` 成功（本机缓存命中，`channel=local-cache uiTouched=False`，ta 能准确描述图片）；`wx_collect_sticker ok`（收藏入受控表情库）；`wx_send_image ok sent=1`，主人确认收到原图；`wx_send_sticker` 两次均 `FEATURE_DISABLED`（ta 如实告知主人）。
- **重启恢复 / 自愈**：桥接与 DSH 多次完整重启后微信配置、绑定、计数、会话恢复，消息续接/补 follow 正常、无重复发送；重启回合的 requested handoff 与 auto-context handoff 均正常续接；小助手被真实 kill 后托管自动拉起恢复（PID 变化；约 3 秒重启、17 秒内 healthy）；真机手动「重启小助手」控制接口已验。
- **限频**：20:00:40–20:01:08 ta 在 60s 窗口内（3 气泡 + 发图 + 两次 sticker 尝试）触发 `WECHAT_RATE_LIMITED` 连续重试，20:01:11 窗口放行后自动恢复成功，之后多次发送 ok；限频按配置生效、无丢/无重复（行为观察，不算失败）。
- **真机暴露并已修复的缺陷**（详见 §7 与 `_work/P73/s8/REPORT.md`）：真实发送改用自有本地库回读确认（避开上游 `sender_id==2` 误判）；桥接 loadConfig 带上 `wechat` 配置块（此前白名单/管理员为空、Python 路径回落系统 Python）；引用诱导 → 提示词/工具描述明确真实微信暂不支持引用发送（不静默丢参）；健康探测误杀 → 连续 3 次超时且 30s 宽限才重启 + helper 健康无锁快路径；桥接/DSH 重启后重新 follow 持久化 DSH 会话 + `sessions.list` 核对/失效退役 + 超时不重投已成功气泡；vendor UIA 报成功但没落地 → 脱敏 send diag + 仅当 8s 回读无任何新 self 行才安全重试一次，否则 `SEND_UNKNOWN` 不重发；发送超时对齐（helper 实测 41.3s → 桥接 240s / MCP 发送 725s，真机 35.1s 慢发送成功）；入站图片 404 → `mediaId` 校验取错下标（把 shard 当 kind）修复 + 本机缓存优先 + 缺失时回退 vendor 界面拉原件（60s；**真机这次缓存命中，UI fallback 未实际走**）+ 媒体超时桥接 120s / MCP 150s。

**二、未验保留（真机未点过；ACCEPT 保持 ☐，不能当通过）**

- 三名单的其余边界：**管理员私聊豁免、黑名单最优先、非白名单陌生人私聊**（主人说名单先不验了；验收当时配置已恢复：管理员=主号、私聊白名单=主号、群白名单=测试群、黑名单空）。
- **语音默认关的真机表现**（未发语音测）；ASR/TTS 真实供应商 key/接口（只有回环 stub）；真实 `.silk` 不能直接 ASR。
- **朋友圈只读/点赞评论/发布真实通道未测**（真实 like/comment/publish 仍 `FEATURE_DISABLED`；自动三项无生产 decider 保持默认关）。
- **微信客户端退出/重新登录**；**真实 GUI 按钮点击/保存往返**（页面渲染已真实截图看过；小助手启停/重启控制经 HTTP + 真实进程验过，页面按钮点击未逐项点过）。
- **表情包发送**（真实 `FEATURE_DISABLED`；检索/收藏已真机 ok）；**图片界面拉取原件回退路径**仅离线单测（真机本地缓存命中）；动画表情原件多数取不到、语音仅本机缓存。
- **微信「正在输入」草稿占位（P74-S9 R30，待主人配合真机）**：R29 只完成默认关的代码/协议/单测（Python 24 例 + Node 159 断言，均假 GUI/mock），**没有在真实微信 4.2.0.53 上跑过**；是否真的向对方显示“正在输入”、真实控件 `HasKeyboardFocus`/ValuePattern 读回与清空是否可靠、保持期间用户碰键鼠/切窗/独立聊天窗能否全部识别、到点是否只发一次最终正文——全部待 R30 记录结论。未通过/不稳定 → 开关保持 `false`，保留现有延迟节奏，不影响聊天。
- 其它未逐项真机验：`home_*` 角色级 wechat 令牌彻底绑定单一会话、`memory-card.js` 旧 scope、10 分钟 CPU/内存 soak、自由插话概率/冷却实机、真实日志/隐私全量抽查等。

**三、真实适配层当前明确不支持（`WECHAT_FEATURE_DISABLED`）**

- 带 `quoteMessageId` 的文字发送（引用；模型提示词/schema 已明确不要传，避免诱导；不会静默丢参）；
- `sticker`、`voice` 发送（表情收藏/检索/发图可用，表情发送与语音回复不可用）；
- `mark_read` 标记已读（本地库只读）；
- 朋友圈 `like` / `comment` / `publish`（真实适配层继承基类返回 `FEATURE_DISABLED`）；
- **真实发送只有 UIA 通道且会碰前台**：`channel:'uia'`、`foregroundTouched:true`；上游 Apache-2.0 库无已验证后台窗口消息通道，页面「后台优先」只是策略/结果字段与 mock，**没有真实后台通道**。主人已明确选择 ①：**接受第一版用 UIA 短暂把微信提上前台（仅小号、页面标出）**；
- **真实入站 `mentionedMe=false`、`quote=null`**：原生 @ 通过文本里的「理安」昵称兜底才唤醒；引用触发可能失效；
- **`.silk` 不能直接 ASR**（`WECHAT_VOICE_UNSUPPORTED_AUDIO`）；**自动朋友圈无生产 decider**（开了也不动作，保持默认关）；真实外部 ASR/TTS 接口未验。

**四、未决问题（如实保留；不要写成「全部通过/无遗留」）**

- **DSH `agent/inbox/spliced` 跨会话错投**：约 18:06–18:07，微信会话助手两次失败回复的草稿文字被 DSH 的 `agent/inbox/spliced` 机制错投进 lead 的开发会话（`source kind=user` 带 `rpcId`，约 2 秒后插入）；**微信审计/outbox 证明没有从微信发出**；此后 18:30、19:00、19:59 多轮复测、回合与 DSH 重启均未复发（lead 会话日志检查只有合法消息）。**根因未完全定位（DSH 层 agent inbox 跨会话注入，非微信 outbound）；保留观察/未决**，后续如再出现应保留脱敏日志给 lead/DSH 侧定位。

**五、其它已知遗留（不阻塞当前门禁）**

- `home_*` 角色级 wechat 令牌不能完全绑定到单一微信会话（已限缩 targetKey/记忆 scope，彻底绑定留后续）；`memory-card.js` 旧 scope 未扩 wechat；限频/日上限部分内存态重启归零、outbox 由 tick 驱动非精确调度；关闭子系统会吊销全部微信会话令牌，待重试 outbox 下次会标 `failed(WECHAT_TOKEN_INVALID)`；`test-client-contract.mjs` manual 旧断言基线红未修；`wechat-helper/tests` 用 venv Python 跑 e2e 曾因 launcher pid 差异超时（系统 Python 全过，文档/测试备注保留）。

## 14. 回滚（出问题时怎么退）

**运行期先止损（不改代码、不删数据）**

1. 在「微信」页把顶部开关关掉 →「保存」（关停收发/唤醒；会话保留；不再轮询/唤醒）。
2. 「小助手与诊断」点「停止小助手」（不会自动重启，直到再点启动）；必要时直接关掉 ta 的小号微信客户端/退出登录。
3. 想保留现场先备份 `data/wechat/`、`data/state/wechat-*.json`、角色 `profile.json`，再还原之前备份的 `config.json` / `profile.json`（备份按 `_work/P73/backup/<时间>/` 约定，不进 git）；**不要整删 `data/`**，不动角色/记忆/聊天/数据目录。
4. 只读检查 `wx_status` / 页面状态卡；未确认前不要打开自动朋友圈/语音，不要手猜令牌或直接改 `helper.json`。

5. **只回退草稿占位（P74-S9 R29，默认本来就关）**：把 `wechat.send.typingDraft.enabled` 设回 `false`（或删掉整段让归一补默认 `false`）并保存 → 若小助手/桥接已运行，按既有方式重启小助手（及需要时的桥接/DSH）使旧进程换新代码；关闭后完全不走草稿占位，发送、时序、outbox、限频、幂等恢复旧路径。若真机验证失败，保持 `enabled:false` 即可，不需要删数据/降级微信；协议字段 `typingDraft` 旧 helper 会忽略、旧请求不带该字段。

**代码回滚（由 lead 执行；按阶段小提交，可逐段 `git revert`）**

- S1 `e3c66323`、S2 `6cd28fe5`、S3 `e2a2ad53`、S4 `a4f785e6`、S5 `58b65c23`、S6 `958eeb22`、S7 `39b9c42b`、S9 `f2cf2cbf`、S10 R30 `78fe651d`；S8 真机修复 `480fa7ad`（读库健壮性/自有本地库回读确认发送）、`810726b0`（桥接 loadConfig 带 `wechat` 块）、`28b98e36`（引用提示/健康探测误杀）、`d82abc8a`（重启补 follow/sessions 核对/超时不重投/有界安全重试）、`c759b416`（发送超时 240s/725s）、`105be0ec`（媒体 404 修复/缓存优先与 UI 回退/媒体超时）；其后的版本收口提交与各阶段安装清单刷新按 `_work/P73/STATUS.md`/git 为准；基线修复 `227b42b5`（intent 日期注入）、`bb21f108`（桌宠夹具路径）等清单提交按需保留/还原。逐段 revert 时先关子系统、停小助手、备份运行态；回滚后重新走 `setup-dsh` + 完整重启 DSH + `restart.bat`。不自动降级微信客户端；不删角色/记忆/聊天/数据目录。
- 更详细步骤见 `_work/P73/RESTART.md` §6。

## 15. 文档索引

| 文档 | 内容 |
| --- | --- |
| [`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md) | 小助手 ↔ 桥接 JSON 协议（v1）、错误码清单、S3/S4/S6 实现补充、幂等/通道/真实适配层边界 |
| [`SUBSYSTEMS.md`](SUBSYSTEMS.md) | 七子系统开关、身份/权限、命令表、工具守卫、加下一个系统的步骤 |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 进程/链路、不变量、七个子系统会话、微信进程与数据流 |
| [`FOUR-SUBSYSTEM-SESSIONS.md`](FOUR-SUBSYSTEM-SESSIONS.md) | 微信会话/唤醒/续接/交接/派单（§1.6、§2.7） |
| [`GENZAI-SETTINGS.md`](GENZAI-SETTINGS.md) | 设定全集：微信设置/三名单/群聊/发送/朋友圈/语音/表情/绑定/默认值（§4.1） |
| [`PROMPT-SPEC.md`](PROMPT-SPEC.md) / [`PROMPT-TYPES.md`](PROMPT-TYPES.md) | registry、微信 18 段专属 / 26 段默认布局 / 5 场景 / 技能读者 |
| [`FILE-MAP.md`](FILE-MAP.md) / [`DATA-HOME.md`](DATA-HOME.md) | `src/wechat/*`、`src/bridge/wechat/*`、`wechat-helper/*`、`dsh/agent-presets/genzai-wechat/*` 与数据位置 |
| [`CAPABILITY-MAP.md`](CAPABILITY-MAP.md) | 微信能力/工具/页面/额度/提示词登记（手机不含微信） |
| `_work/P73/ACCEPT.md` | 主人逐项验收清单（真机项全部 `☐` 待勾，当前为草案） |
| `_work/P73/RESTART.md` | 主人醒后准备/重启/失败收集/回滚手册 |
| `_work/P73/s3/REAL-SMOKE.md` | S3 真机最小烟测步骤与结果模板 |
| `_work/P73/STATUS.md`、`s*/REPORT.md` | 各阶段交付报告、证据、未验与风险 |

## 16. P74-S8（R27）控制台「微信」页首屏重做（2026-12-19）

- 顶部开关 + 三张状态卡（小助手 / 账号 / 桥接与收发）+ 运行摘要 + 风险告知仍常显。
- 三名单改成 **3 列常显小卡**（管理员 / 白名单·私聊+群 / 黑名单）；黑色名单最先生效等提示常显。
- 常用设置 **2 列默认展开**：逐群策略·微信群（wechat:<账号>:group:<群>，called/online、名字/别名、**主人暗号（只主人能设）**、online 批处理、主动开话题开关/时段/每日上限；保存/删除走 /chat-policies，错误显示 code/error/hint）、发送与通道（原 send.* 字段与碰前台风险警示保留）、发送与节奏（socialV2.send.pacing 全部字段可改 + 摘要）、模型与强度、朋友圈（原全部开关/上限/快照/手动动作）、语音（ASR/TTS 全部字段）、表情包、提示词模块入口。
- 旧全局群聊 equireAt/freeChat/names/aliases 收进「群聊（旧兼容设置）」折叠，作为没有逐群策略时的回退；「小助手与诊断」收进 v2 新键折叠，原诊断/启停/重启/日志路径全保留。
- 移除「真机待验/真机待验证/还没在真机验证（S8）/未验/待接入」等过时文案；对真实适配层不支持的朋友圈动作如实写 FEATURE_DISABLED、不假装成功。个人微信自动化风险告知与所有危险确认保留。
