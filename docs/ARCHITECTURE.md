# GENZAI 架构与运行逻辑（当前版本见 `PROJECT-STATE.md`；P60 地基修正 + 能力框架已收口；P59 手机端升级 + 多角色运行；P73 微信面代码/离线到 S9、真机待验收）

> 只写当前运行链路。文件级职责见 [FILE-MAP](FILE-MAP.md)；提示词规范见 [PROMPT-SPEC](PROMPT-SPEC.md)；
> 数据位置见 [DATA-HOME](DATA-HOME.md)；前身/依赖/外部模型见 [PROJECT-BOUNDARIES](PROJECT-BOUNDARIES.md)。

> **P74 现行指针（S10 R31 落盘）**：角色运行层（生命总闸/节律/统一聊天与群策略/记忆围栏/动态工具/按日提示词/前端四页）以
> [`ROLE-RUNTIME.md`](ROLE-RUNTIME.md) + 架构图 [`architecture/P74-role-runtime.mmd`](architecture/P74-role-runtime.mmd)
> （[SVG](architecture/P74-role-runtime.svg) / [PNG](architecture/P74-role-runtime.png)）+ 关系表 [`ROLE-RUNTIME-RELATIONS.md`](ROLE-RUNTIME-RELATIONS.md) 为准（见 §3.3）。
> **本文中 P45/P55/P73 时代关于「主循环 5 分钟心跳 / wait 10 类事件 / 固定 30·35 万交接 / 微信 18 个工具含 `ask_user_question`·`todo_write`」等现状口径已被 P74 取代**；
> 原文保留作历史追溯，读到这些旧数字请改看 §3.3 与 ROLE-RUNTIME。自动检查：`node scripts/test-role-architecture.mjs`（注册表）+
> `node scripts/test-role-architecture-delivery.mjs`（图/表/尺寸/幂等，含漏登记负例）；重生成：`node scripts/gen-role-architecture.mjs`。

## 0. 一句话

GENZAI = **一个 DSH 插件 + 一个独立桥接进程 + 两个 MCP server（genzai / paint）** 的本地智能体运行环境。
控制台在 DSH 左侧栏；角色/记忆/技巧在 `data/`；主循环/QQ/微信/B站/工作/画画/游戏是同一个我的七个子系统（七个面），各有自己的会话、开关、提示词面与工具面，工作负责改文件。

**P45 内核（P45 当时口径，已被 P74 取代 → 见 §3.3 与 ROLE-RUNTIME）**：主循环一个长回合 + 5 分钟心跳 + 任务台账（不靠 tick prompt）；QQ 主人私聊 3 分钟热窗口 + `mode:'steer'` 插话；B站/画画/工作三态 `off/ondemand/always` 按需启停；六面提示词共用九节脊梁（`registry`/段数/布局最新值见 `PROJECT-STATE.md` 与 `PROMPT-SPEC.md`）；开关页“启动/停止”同时写 `enabled` 与 `mode`。R10 真机未验，`turnStopping` 默认关。

**P73 微信（当时第六个子系统；默认关；代码/离线验证到 S9，真实微信 4.2.0.53 真机待主人验收）**：新增独立 Python 小助手 `wechat-helper/`（Python 3.12，专用 venv，只监听 `127.0.0.1` 随机端口 + 每次启动随机令牌；只做手和眼：读历史/收发/取媒体/读朋友圈，不带模型/人设/记忆），桥接 `src/bridge/wechat/*` 管入站/历史/唤醒/DSH 会话/交接/outbox/审计/小助手托管，`genzai-wechat` 预设 + 守卫把工具面限制为 `wx_*`（18 个）+ 受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`。三名单（黑名单优先、管理员私聊豁免、管理员不绕过群白名单）、群内只在被 @/叫名字/引用时醒（自由插话默认关）、分条/引用/节奏/限频、受控媒体库/表情语义、ASR/TTS 默认关、朋友圈只读快照与默认关的自动公开动作；不主动搭话、不本地执行、手机端不含微信。真实适配层当前只有 UIA 发送且会碰前台，多项能力返回 `FEATURE_DISABLED`；详见 [`WECHAT.md`](WECHAT.md)、[`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md)。
**P46 控制台**：`记忆 → 瞬时` 是主人和主循环的对话终端；主循环用 `home_console_say` 回话，wait 新增 `console` 事件 + `console-inbox`；思考折叠、流式开关、80 条/空闲回放；短时 `console` 场景「主循环」，主循环/QQ 主人私聊可见，群聊/普通私聊/B站/工作不可见。
**P55 事件树/瘦身（真机细项按 MORNING-2 抽查）**：运行时模式固定 `reserved2`；`chat`/`reserved`/`closed-agent` 分支和每 5 秒读模式删除，旧值启动时一次性迁移；旧社交状态机/chat 上下文/僵尸配置清掉；P55 当时提示词注册表 39 / 100 段（P73 当前值见 `PROJECT-STATE.md`）；QQ 事件收 4 类（首次/被叫/定时/补历史 + 兜底）+ 中文场景；除工作外每个会话首次完整、后续短续接（`turn` + `spine-continue`）；会话技巧每群/每私聊一份（`qq-notes/` + `home_qq_note`）；同类账号只留代码硬闸，配置进「系统 → 同类账号保护」。
**P56 手机端（R12 起；R13 收口）**：默认关闭的局域网手机网关（端口 3199）+ PWA
（`/m/`）+ 电脑端「系统 → 手机端」页；手机和电脑控制台进**同一条主循环**，控制面只白名单
（五个既有子系统 + QQ 桥接启停/重启，不含微信）；ta→手机 `home_mobile_send`（只 main、只命令产物）。**手机端是第二窗口，不是子系统（P80 七面之后也不是第八个）**，
不新建会话/提示词面/危险工具。协议见 [MOBILE-PROTOCOL](MOBILE-PROTOCOL.md)，用户指南见 [MOBILE](MOBILE.md)。
**P58 角色之家 + 多角色**：角色卡 173→核心 107/冷门 66（默认隐藏可补全）；内心首启块 ≤450 字、
之后按指纹只发变化；技巧首轮注入本场景书单 ≤7 本（6 小时冷却、每会话每本一次）；记住最近窗口分宽窄、
页面三数 + 索引体检 + 归档可搜可恢复 + 草稿闸门；运行时支持**最多 3 个角色各跑各的主循环**，
QQ/B站 的执行身份见 §3.2（P59 起 QQ 按通道、B站 按账号主人）。

## 1. 进程与端口

```
DSH Desktop / Electron
├─ Web GUI（端口会漂移）
│   └─ 客户端插件 lib/client.js（`src-ui/*.js` 按文件名拼接而成；只从左侧栏进入；含「微信」页 `09b-wechat.js`）
├─ 宿主插件 lib/index.js（配置/角色之家/诊断/安全/B站生物钟/语音/更新/微信总览与路由 `lib/routes/wechat.js`）
└─ DSH 会话（主循环 / QQ / 微信 / B站 / 画画 / 工作 六类 preset；微信每会话一个 `genzai-wechat` 会话）

桥接进程 src/bridge.js（独立 Node，HTTP 3100）
├─ QQ：SnowLuma OneBot（WS 3001 / HTTP 3000）
├─ 微信：`src/bridge/wechat/*` 运行时（轮询小助手、唤醒/会话/交接/outbox/审计/托管）→ `wechat-helper/`（Python 3.12 独立进程，仅 127.0.0.1 随机端口 + 每次启动随机令牌）
├─ B站：tools/bili.mjs
└─ MCP server（stdio）：`genzai`（主：QQ/微信 `wx_*`/角色之家/B站 CLI/联网/网关探活）+ `paint`（画画）

微信客户端 4.2.0.53（ta 的小号，主人先手动登录）
↔ wechat-helper/（Python 小助手：界面自动化发送 + 只读本地库收消息 + UIA 读取；vendor 固定 Apache-2.0 的 wechatauto-replica，版本/许可见 THIRD-PARTY.md §7）
↔ 桥接（loopback HTTP/JSON，协议见 docs/WECHAT-PROTOCOL.md）
↔ DSH `genzai-wechat` 会话 + 宿主「微信」页（`/wechat/*` / `/api/wechat/*`，控制台令牌）
```

- 桥接不是插件的一部分；宿主通过 HTTP/文件控制它，不 `import`。
- 同一个 QQ 号只能被一个 SnowLuma 登录；微信小助手只服务绑定 ta 的小号（发送前账号守卫 + 版本闸 4.2.0.53）；同机不要同时开两个桥接/两个 DSH。
- 端口：桥接 3100；SnowLuma 3000/3001；DSH GUI 端口会漂移（以运行时为准）；手机网关默认 3199（默认关）；微信小助手端口由系统随机分配、只绑 `127.0.0.1`（运行态 `data/wechat/helper.json`，0600，不进日志/git）。
- 手机网关是**插件宿主里的第二个 HTTP 监听**，只在 `mobile.enabled=true` 时监听；不新增进程、不新增子会话。
  PWA 静态资源在 `plugins/dsh-genzai-sim-agi/mobile/`；`/m/shared/` 只挂 `crypto/protocol/pairing` 三个同构文件。
- 微信小助手是独立 Python 进程（默认由桥接 supervisor 按开关/`helper.autoStart`/绑定账号托管；可单独停）；崩了不连带 QQ/桥接；`data/wechat/` 仅在真机运行后创建。

## 2. 八个不变量

| # | 不变量 | 违反后的现象 |
| --- | --- | --- |
| 1 | `data/characters/<id>/` 是角色唯一真相；`character-card.json` 是卡，`persona.md` 是 public 快照 | 改 persona 不回写卡 / 换角色串台 |
| 2 | 桥接独立进程；宿主只走 HTTP/文件 | 插件重启带崩桥接 / 两套会话状态 |
| 3 | QQ 文本输出不会自动发；发言必须调 `qq_*` 工具 | 模型以为说了、群友没收到 |
| 4 | 指针模式：只注入地址/工具，正文靠 `home_*` 读 | 模型不知道身份 / 又把全文拼回去爆 token |
| 5 | QQ 仿真会话没有本地执行能力（preset 无本地工具 + 工具守卫双保险） | 群友用提示注入读文件/跑命令 |
| 6 | 角色切换 = `current.json` 的 `epoch + 1`；旧 epoch 会话不再发消息 | 切角色后旧人格还在发 |
| 7 | 成品只能从「交付清单」发，且只发主人私聊（P41，`qq_send_file` 无路径参数） | 角色被注入后把本机配置/任意文件传出去 |
| 8 | 微信面（P73）没有任何本地执行/电脑操作工具：只 `wx_*` + 受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`；只有 `wx_*` 发送工具能发，且发送链在桥接层复核三名单/敏感/路径/限频/受控媒体；账号守卫只认绑定的小号，微信版本不是 4.2.0.53 拒发 | 被群友/联系人注入后读本机文件、借小号群发或发到未授权对象；模型以为说了其实没发 |

## 3. 七个面（七个子系统会话族）

| 面 | 触发 | 工具面 | 关键约束 |
| --- | --- | --- | --- |
| 主循环 | 心跳 / 命令 / 记忆 / 交接 | `home_*`、web | 唯一发号施令者；不自己结束；30/35 万上下文交接 |
| QQ | 消息驱动 | QQ 工具 + home（无本地工具） | 主人私聊传声筒；群/私聊硬隔离；按会话 key 交接；成品交付只走 `qq_send_file`（清单 + 主人私聊） |
| 微信（P73） | 小助手轮询入站：白名单私聊有消息 / 白名单群被 @、叫名字或引用（自由插话默认关）/ 主循环派单命令 | 只 `wx_*`（18 个）+ 受限 `home_*`（11 个）+ 只读 `web_*` + `ask_user_question`/`todo_write`（无本地工具） | 默认关；三名单（黑名单优先、管理员私聊豁免、管理员不绕过群白名单）；每会话独立 `genzai-wechat` 会话 + 交接槽；只有 `wx_*` 工具能发；真实适配层仅 UIA 并碰前台，多项 `FEATURE_DISABLED`；真机待验收 |
| B站 | 生物钟 / 主循环命令 | 只 `bili_cli` + home | 无 fs/pwsh；命令优先于生物钟；到线换段；听音频/识曲/音乐材料用 `video_cli`，B站 操作仍 `bili_cli` |
| 工作 | 主循环派单 | 3/2/1 级不同工具面 | 只做被批准的事；6 位/12 位码；关键节点停；不交接 |
| 画画 | 只按主循环派单 | `paint_*`（status/image/video/music）+ home + web | 常驻但空闲不烧 token；单队列；ComfyUI 网关；到线换段（g3） |

子系统清单只有一份 `src/subsystems/catalog.js`；开关、会话、权限、命令表、排队见 [SUBSYSTEMS](SUBSYSTEMS.md)；会话地图见 [FOUR-SUBSYSTEM-SESSIONS](FOUR-SUBSYSTEM-SESSIONS.md)；微信细节见 [WECHAT](WECHAT.md)（§1.6 会话、§2.7 唤醒/续接/交接/派单）。

> **上表已被 P74 取代的旧口径（原文保留；现行见 §3.3）**：主循环触发不再是「心跳/命令/记忆/交接」而是事件驱动长等待 + 主循环专属自驱节律；不再有固定「30/35 万上下文交接」；微信工具面已加入 `wx_wait_for_messages` 并移除 `ask_user_question`/`todo_write`/第三方压缩（聊天面工具面按能力开关动态给）；B站/画画/QQ/微信聊天等待统一走 `src/conversation/*` 引擎，群聊按逐群 `called|online`。

> **手机端是「ta 的房间 / 第二窗口」，不是第八个面/子系统**（P80 七面之后）：它没有独立会话，不占 `subsystems.catalog`；手机消息进主循环，
> 控制面只允许五个既有子系统（主循环/QQ/B站/工作/画画，不含微信）+ QQ 桥接的少量动作；只允许**主人的设备和角色**接入。P56 不改六面结构，P73 也不给手机加微信入口。

### 3.2 角色名册与运行身份（P58 起；P59 扩到多通道/分账/群聊；P60 收敛为单指针）

P58 之前，运行时是「一个当前角色独占整套」：`current.json` 指谁，桥接就给谁的人格/记忆/会话。
P58 起多了两个东西，但**六个面的结构没变**：

- **角色名册** `data/state/fleet.json`（服务 `lib/services/fleet.js`，路由 `lib/routes/fleet.js`）：
  `version`、`foregroundId`、`maxConcurrent`（默认 **3**，可改 1–9）、
  `characters[<id>] = {enabled, heartbeatMs, lastTickAt, lastError, cost:{cny,tokens,day}}`。
  原子写 + 写前备份 + 只认已存在角色；越界/未启用/角色不存在分别给 `FLEET_LIMIT` / `FLEET_FOREGROUND` /
  `FLEET_CHARACTER_NOT_FOUND`。删掉这份文件或 `maxConcurrent=1` 就回单实例。
- **主循环多实例**：`supervisor.js`（P64-R14 起为装配根 + `supervisor/` 域模块）的 `runtime.main` 变成 `runtime.mains: Map<characterId, MainState>`，
  `runtime.main` 保留为**兼容别名**（在 `mainContext`（`AsyncLocalStorage`）里取该角色的状态，否则取当前角色）。
  调度串行：一个 tick 里按「当前角色 + enabled（按 maxConcurrent 截断）」逐个 `if (idle && due) wake`，
  不并发压模型。每个角色分开存会话/bootstrap 标记/上下文计数/心跳/花费。
- **令牌反解角色**（`src/subsystems/request-character.js`）：桥接所有 `home_*` 请求先按 `x-agent-token`
  逐角色验证（`verifyPrincipalToken` 本来就是按角色目录发令牌），把 `chDir/characterId` 显式传给下游；
  伪造/空令牌回落当前角色。**这是多角色的正确性边界**：不这么做，B 的 `home_*` 会写进 A 的目录。
- **运行身份（P60-R8 起，唯一指针）**：`fleet.foregroundId` 是**唯一真源**（角色存在且 `enabled===true` 才有效），
  `current.json` 降级为**镜像**。读只有一个入口：`src/subsystems/identity.js` → `character-persona.readCurrentCharacter()`
  （fleet → 否则 current；fleet 缺失/坏 JSON 与升级前逐字相同）；写只有一个入口：`lib/services/identity-switch.js`
  （先写 fleet 真源，再写 current 镜像并 epoch+1；镜像失败回滚 fleet，错误码 `IDENTITY_MIRROR`）。
  激活时一次性迁移：两指针不一致且前台有效 → 写前备份 `data/backups/current-<ts>.json` + 以前台写回镜像 +
  L1 `identity-migrated`；前台被删/停用 → 不写 current，L1 `identity-migrate-skipped` 并用名册归一化收回。
  回滚 `scripts/identity-rollback.mjs`（默认 dry-run，`--apply` 才写、写前各备份 `*-rollback-<ts>.json`）。
- **切换 = 一次确认干两件事**（写指针 + 让 ta 上线）：走 `lib/services/foreground-switch.js`——停 B站调度/QQ 会话
  → 停桥接 → 归档 `sessions.json`/`social-v2.json` → 写运行身份（经上面的唯一写入口）→ 原来在跑才重启。
  QQ 的 `home_command`/`home_subsystem` 兼容闸仍按运行身份判（不是运行身份 → 403 `FOREGROUND_ONLY`）；
  **QQ/B站 的归属不在这里**：QQ 见 §3.2.1 每角色通道、B站 见 §3.2.2 账号唯一主人
  （B站 写命令不是主人是 403 `BILI_ACCOUNT_READONLY`）。单角色/单号时行为与 P58 逐字相同。
- **四页也只有这一个概念**：顶栏「运行身份」胶囊（所有页面、一次确认）是唯一切换入口；角色卡/内心/技巧/记忆
  四页的读写对象 = 运行身份，不再有第二份「编辑对象」（§3.3）。
- **微信归属（P73）**：角色 `profile.wechat.account` 登记 ta 的小号 wxid（一号绑一角色；运行态按「账号→角色」绑定解析，代码按频道写、结构预留多号、运行态频道表不含凭据）；与 QQ 多通道同思路但消息通道是 `wechat:<账号>:private|group:<对象>`。未真机验证多角色同时开微信；默认只绑定一个号。

#### 3.2.1 多 QQ 通道（P59）

- **每号一条 WS**：`src/qq-channels.js`（纯）由「角色 `profile.qq.account` + SnowLuma `onebot_<uin>.json` 的端口/token」
  生成通道计划；`lib/services/qq-channels.js` 落 `data/state/qq-channels.json`（只运行态，**不含 token/明文 uin**）。
  桥接 `channels: Map<uin,{bot,http,characterId,self,health}>`，**`bot` 保留为主通道别名**，单号路径逐字不变。
- **会话键带账号**：`qq:<uin>:private:<id>` / `qq:<uin>:group:<gid>`（`src/qq-key.js`）；旧键
  `private:`/`group:` 仍可解析。启动时一次性迁移 `sessions.json`/`social-v2.json`/`outbox.json`/`initial-prompts.json`：
  先备份到 `data/state/backups/`、改键、幂等；旧键读回退保留。
- **按通道分**：`self`（自己的 QQ）、历史补看、出站（HTTP token/端口）、outbox（条目带 uin、hash 含 uin）、
  relay 接管、token 自愈/重连/健康、鱼群保护运行态；**不按通道分**的只有工具机制、preset、`tool-scope` 和
  **允许/拒绝名单（仍是全局一份）**。
- **工具路由「key → uin → 通道 → 角色」**：`qq_*` 仍带 `key`+`token`；桥接 `src/bridge/tool-channel.js`
  在 dispatch 前过通道闸门——多通道下没有该 uin 的通道 → 409 `QQ_CHANNEL_NOT_SET`、通道没连上 → 503
  `QQ_CHANNEL_OFFLINE`，**绝不悄悄改用主通道**；单通道/无通道保持上一代行为。
- **每通道人格/自我身份**：人格卡、记忆卡目录、唤醒提示、`qq-notes` 目录都按「会话 key → 通道 → 角色」取；
  自我身份写 `state/self-identity-<uin>.json`（启动时把旧 `self-identity.json` **复制**成主通道文件，不删）。
  强多角色 + 单号时逐字不变。
- **电脑端/手机端外露**：QQ 页「通道」卡（每行头像/角色名/打码号/在线灯/端口/主通道/最近错误，**不显示 token**，
  与「桥接启停」分开）；手机 `status.characters[].qqChannel` 只给「QQ 在线/离线」徽标。
- **真双号未验**：本机只有 1 个号；双通道由两个假 OneBot WS+HTTP 的 mock 测过，真双号要主人再登录一个号。

#### 3.2.2 B站 账号唯一主人（P59）

- **归属**：`data/characters/<id>/profile.json` 的 `bili.accountControl` **全局唯一**；在角色卡勾选，抢归属要
  `takeover:true` 二次确认（宿主自动取消旧主人的勾选，写前备份）。
- **写操作授权**：`bili_cli` 增可选 `token`；`src/bili-cli.js#isBiliWriteCommand` 把「真用 B站 身份发/删/改/赞/关注/私信」
  的命令标成写（含 `danmaku send` / `fish-guard like` / `attack approve`；`quota`/`reply-draft` 等本地命令不算）。
  写命令没 token → `BILI_TOKEN_REQUIRED`，不 spawn；有 token → MCP 先 `POST /api/socialV2/bili-authorize`
  （`x-agent-token`）→ 桥接反解角色 → 主人放行；不是主人 → 403 `BILI_ACCOUNT_READONLY`（带账号主人名字）；
  **没人设置归属** → 回退「当前角色可写」（P58 行为）+ 提示去角色卡设置。
- **B站 面钉主人**：调度器/唤醒/启停按 `resolveBiliOwner` 取账号主人；主人未启用/不存在/冲突 → B站 **停**并给可读原因，
  不静默换人。其它角色「看视频」走已有的 `video_cli`（只读），不把 `bili_cli` 放宽给 main。
- **本地数据目录**：MCP 先查 `?ownerOnly=1` 摘要，给 `bili_cli` 子进程注入 `GENZAI_CHARACTER_ID`，
  本地草稿/额度/缓存落**账号主人**目录（查不到才回退 `current.json`；60 秒缓存）。

#### 3.2.3 画画分账（P59）

- **会话**：每个角色一份 `genzai-paint-<characterId>-g3`（`src/subsystems/paint-session.js` 纯函数；禁用角色不建会话）。
- **队列**：仍是**一份共用串行队列**（图片/视频/音乐），但 `paintJobKey` 带 `characterId`（两角色的命令 id 都可能叫 1，
  不带 id 会把 B 的单误判成 A 已完成）；`paint_status` 只回调用者角色的 `queue/jobs/outputs`。
- **作品归属**：新作品 sidecar 与 `data/paint/library.json` **两处都写** `characterId`/`characterName`；
  旧作品只有角色名 → `scripts/backfill-paint-owner.mjs`（默认 dry-run、写前备份、幂等、只加字段）按**角色名唯一匹配**回填，
  匹配不到/重名留「未归属」（`ownerUnassigned:true`），不猜、不硬塞给当前角色。
- **页面**：画画页「看谁的作品」默认自己，可选未归属/全部/某个角色；队列仍共用。
- **工作**：沿用按单归属（`data/characters/<id>/subsystems/commands.json` + `_work/tasks/<代号>/owner.json`）；
  命令 id 每角色自增会重号，定位一律「目录 + id」。同 `taskCode` 会落同一任务目录（已知限制，未重建）。

#### 3.2.4 群聊数据流（P59）

- **数据**：`data/mobile/groups.json`（房间/成员/设置，原子写+备份 ≤10）+ `data/mobile/groups/<roomId>/messages.jsonl`
  （一行一条，512KB 轮转、保留 90 天）+ `data/mobile/groups/audit.jsonl`（只事件/结果/code/原因，不含正文）。
- **投递**：主人发言 → 写 owner 记录 → 广播 `group-record` → 对每个成员：
  先写该角色短时 `group:<roomId>`（`scene='群聊'`、`speaker='主人'`、`isOwner=true`），暂离跳过，
  在线角色过「每分钟 3 次 / 每小时 20 次」投递闸 → 写 `subsystems/console-inbox.json` → `deliverConsole(block,{characterId})`，
  block = 当前句 + 最近 5 条（整行 ≤60、总 ≤400 字）+ 「想说话用 `home_console_say(room=…)`」。
- **发言**：角色 `home_console_say(room)` → MCP → 桥接 `/api/socialV2/console-say` 同步闸门（成员/长度/每分钟 6/每小时 60/
  冷却 8 秒，**被拒非 2xx、工具 `isError`**）→ 宿主 `commitItem` **最终校验** → 写群记录 + ta 自己短时（`isSelf=true`）
  + 广播 → 互聊投递（`allowCharacterToCharacter` / `maxChainDepth=2` / 每条过冷却）。
- **隔离**：**不写私聊** `console-log` / 私聊短时 / 私聊 `onRecord`；群聊天记录（界面）与群记忆（角色）是两套。
- **界面**：手机群卡/群页（SSE `group-record`、`group.send` clientId 幂等 10 分钟、离线只读）；
  电脑控制台房间条 + 群视图 + 群管理卡（3 秒可见性轮询，不加桌面 SSE）。

#### 3.2.5 控制台单一广播出口（P59）

- **谁触发广播**：只有 `lib/console-chat-service.js#sendOwner`——写盘成功且非重复后调一次 `notifyRecord(record)`
  （电脑/手机来源都算；owner 记录带 `characterId`）。手机方向不再由 `mobile-chat#flushPacingRound` 二次广播。
- **谁去重**：手机 `db.saveMessages`/`chat.addRecord` 按 `id`（同 id 后到覆盖不重复上屏）；`sendOwner` 幂等缓存按
  `device+clientId`；`commitItem` 按 `callId`。
- **控制台页**：仍是 **1 秒可见性轮询** `/console-chat`（页面隐藏暂停、3 秒超时、回到可见立即补一次），不加 SSE。

**画画 v2（P43）**：主循环 `home_command(create,target=paint)` → supervisor 起 `genzai-paint-…-g3` →
MCP 4 工具（`paint_status/image/video/music`）→ `paint-service` 单队列（`data/paint/jobs.json`）→
网关 8190 / ComfyUI 8188 → 成片目录 + `.json` sidecar → 资产索引（`library.json`/`library-meta.json`/`thumbs/`）→
页面作品墙/参考图库/回收站 + P41 交付清单。队列幂等、取消/放弃、重启标 `interrupted`；
媒体文件走 Range 服务，缩略图/视频首帧/音乐波形都在 `_work` 之外的 `data/paint/thumbs/`。

**上下文层（P39）**：工具结果先过 `src/tool-result.js` 默认预算（摘要/回执，`detail`/`view=full` 才回原始）；
`desired.json` 的 `handoffs` 按主循环/B站/画画/QQ key 分槽；到提醒线先提醒写交接、到强制线由宿主
（B站/画画）或桥接（QQ）先建新会话再归档旧会话；每次换段追加 `state/context-handoffs-*.jsonl`，
总控“上下文·会话寿命”卡读 token 账本 + 这份日志。阈值在 `subsystems.*` 可调，默认 30/35 万。

**视频层（P53-R3/R5–R11）**：`video_cli`、B站 CLI 与「视频」页共用一条链路——
`tools/lib/video/adapters/*`（B站 只是其中一种片源，另外有本地文件）→ `pipeline.mjs`
（取源 → 窗口 → 扫描 → 分镜 → 字幕/清单 → 产物/统计）→ `audio/` + `asr/` + `music/`
（SenseVoice 默认/ Qwen bf16 边车按需 / 云端默认关；音乐标签/Demucs/识曲；AI 歌材料 → `modelComplete` → ≤500 字笔记）
→ 宿主 `lib/video-*`（状态聚合 / 测试 / 边车 / 设置 / 显存租约 / Ollama 观测）→ `src-ui/16i-video.js`。
硬规则：B站 API 只出现在 `adapters/bili.mjs`，核心层不 import B站；`bili_cli` 参数与输出行不变。
数据根由 `tools/lib/video/store.mjs` 统一：`data/video/{shots,videos}` 优先，旧 `data/shots`/`data/videos`
回退；`video.preferNew=false` / `GENZAI_VIDEO_LEGACY=1` 读写全回旧根。语音识别默认 SenseVoice ONNX
（CPU、0 显存、常驻 8766），Qwen3-ASR 走 Python 边车 8765（按需，bf16）。
显存协作（P53-R11）：`lib/gpu-lease.js` 用 `data/state/gpu-lease.json` 做跨任务约定（voice > paint > llm/batch，
同级 FIFO，TTL/僵尸回收，不抢占）；画画 OOM 先 `POST ComfyUI /free` 再降档重试一次；本地 Ollama 调用前申请
llm 租约，等不到回 `GPU_BUSY`（上层按 `fallbackToCloud` 回云端）；事件写 `data/video/logs/gpu-events.jsonl`。
Ollama 启动先探 `/api/version`，默认 `serve`（本机 0 控制台；`tray/auto` 可选），不重复拉起。

### 3.3 P60 地基改动（已收口）

- **断线会喊人**（R3/R4）：`src/health-watch.js`（纯逻辑：4 探针 3000/3001/3100/3199、连续 3 次失败才 L2、
  同一 down 10 分钟内不重发、断满 60 分钟只升级一次、恢复 L1 并自动 ack、`probe-never-up` 每进程一条）
  + 宿主薄壳 `lib/health-watch.js`（60s、单飞）；事件复用 `data/gate-events.jsonl` 的 `gate:'health'`，
  只读别名 `GET/POST /api/health-events`；控制台「开关」页顶部 `src-ui/07a-health-banner.js`（绿时不渲染）
  + 手机 `toast`（旧壳忽略未知 action）；`health.*` 五项在参数中心。**只喊不拉起**：不 import/不调用任何
  启动接口，`test-health-watch` 三层断言；`supervisor.js` 既有自动拉桥接不属于看护。桥接启动器
  `lib/services/bridge-launcher.js` 单飞 + 进程内互斥（连点只 spawn 一次，`bridge.lock` 不动）。
- **桥接拆分**（只搬不改）：第一波 R5–R7 三块 —— `src/bridge/console-boot.js`（34 个路由工厂 + 133 条路由 +
  请求处理器）、`src/bridge/send-chain.js`（发送链路 + 唯一出口 `auditAndSend`）、
  `src/bridge/channel-health.js`（DSH/SnowLuma 看护 + 通道通知 + 通道计划/token 自愈壳）；
  第二波 P61-R11–R13：`src/bridge/config-io.js`（配置读 / 原子写 / 写前备份 + `loadConfig`）、
  `src/bridge/roles.js`（人格/预设清单）、`src/bridge/send-guards.js`（鱼群保护 + Token 防爆破/额度）、
  `src/bridge/sticker-store.js`（表情库）、`src/bridge/main-glue.js`（唤醒配置 / 初始提示词 / 记忆事件）、
  `src/bridge/chat-support.js`（群目录与引用解析 + 反馈与工具日志）。
  各块行数与 `src/bridge.js` 现役行数见 `PROJECT-STATE.md`。方向门禁 `test-bridge-import-direction`：`src/bridge/**` 不 import
  `../bridge.js`、不 import `plugins/**`，块间只允许 console-boot → send-chain/channel-health；
  `test-bridge-send-exit` 钉唯一出口；读源码的测试走 `scripts/lib/bridge-src.mjs` 拼接全文。
  `/api/status` 字段结构 72/72 一致（`test-bridge-status-fields`）。
- **一个「现在是谁」**（R8/R9）：§3.2 的单指针 + 迁移 + 回滚；前端顶栏「运行身份」胶囊
  （`src-ui/16m-identity-pill.js`，所有页面、一次确认、失败显 `code/error/hint`）；四页不再有第二份
  「编辑对象」横条；角色卡提示词卡默认展开（`clamp(420px,55vh,760px)`、双栏各自滚）；工具开关改
  `repeat(auto-fill,minmax(210px,1fr))` 网格。真机/运行态验收清单见 `_work/P60/RESTART-2.md`（重启②）。

### 3.1 事件树与闸门（P55 收口）

完整证据在 `_work/P55/EVENT-MAP.md`（项目外）；这里只留运行链路。

> **P74 取代**：wait 返回只认真实事件（`owner-code/console/request/command/memory-forget/mailbox/owner-wake/alarm/rhythm/lease`），`timeout/heartbeat/memory/manual` 不再返回；旧心跳/tick/think/offline-resume/watchdog 退场；睡眠时总闸冻结六面、仅闹铃到点或主人立刻唤醒可醒来；群聊在原有触发链前增加逐群 `called|online` 与主动候选。详见 ROLE-RUNTIME §2/§3/§5 与关系表 §1 events。下文 P55/P73 原文保留作历史。

- **QQ 入站闸门链**：开关 → 模式固定 `reserved2` / 暂停 → SnowLuma 通道 → 自动唤醒暂停 →
  白名单 → 同类账号 → Token → 忙/steer → 唤醒限频 → 合并窗口 8 秒 → 投递。
  同类账号判三次：入站、唤醒前、发送时；发送被拦是 `FISH_GUARD_SEND_BLOCK`。
- **主循环**：wait 的 10 类事件（owner-code / console / request / command / memory-forget /
  mailbox / memory·heartbeat / heartbeat / manual / timeout）消费请求；只有 startup/resume/command/
  manual/plan/handoff 会真正投 prompt。
- **B站**：生物钟 + 9 类事件 + 主循环命令；事件优先于生物钟，到线换段。
- **工作**：6 个阶段（审阅/计划/待码/危险确认/执行/等关键节点）；**画画**：只按主循环派单。
- **微信入站闸门链（P73）**：开关/绑定 → 小助手 `/health`（版本 `4.2.0.53`、登录、账号）→ 轮询会话/消息（`msgId` 去重、短窗合并去抖、游标持久化）→ 三名单（黑名单优先 → 管理员 → 白名单 → 其余拒绝；群须群白名单）→ 私聊有消息就醒 / 群聊被 @、叫名字或引用（自由插话默认关）→ 记历史/未读 → 会话令牌 + 唤醒 prompt/续接 → DSH `genzai-wechat` 回合 → `wx_*` 工具 → 发送硬闸（令牌/名单/敏感/路径/分条/限频）→ outbox → 小助手 → 审计；回合进行中再来消息排队等下一轮，同会话绝不并发两个回合。
- **场景**：`src/prompt-scenarios.js` 定义 34 个场景（main 2 / qq 5 / wechat 5 / bili 11 / work 6 / paint 1 / game 4），
  `planFor` 接受 `scenario` 并派生 stage/event；页面与提示词只用中文场景名，不露 `qq:reason:*` / `bili:*`。
- **首次/续接**：段元数据 `turn`（first/continue/both），`spine-continue` 只在续接注入；
  主循环 bootstrap 实测 **3932 字**（框架 3599 + 内心块 331，P58）、tick **704 字**（内心无变化）/
  **991 字**（带书单块）；P55 口径的 QQ 续接 913（真实角色约 1466）、B站 246、画画 588 本轮未重测；工作永远首次。
- **会话技巧**：`src/qq-notes.js` 每群/每私聊一份 Markdown（`data/characters/<id>/qq-notes/`）；
  `home_qq_note` 只在 main/qq 注册，QQ 只能读写同 key；`qq-notes` 段在唤醒时给一行摘要，
  空状态也注入，正文按需读。
- **同类账号**：QQ/B站 判定全在代码（`src/fish-guard.js`、`tools/lib/fish-guard.mjs`、scheduler）；
  提示词只保留 `backend-capabilities` 一段说明「有哪些闸、被拦看什么 code」。

### 3.3 P74 角色运行层（现行；S10 R31 架构图与关系表）

![P74 角色运行层架构](architecture/P74-role-runtime.png)

> 图是生成物（不是手画）：同一模型导出 [Mermaid 源](architecture/P74-role-runtime.mmd) · [SVG](architecture/P74-role-runtime.svg) · [PNG](architecture/P74-role-runtime.png)
> 与关系表 [ROLE-RUNTIME-RELATIONS.md](ROLE-RUNTIME-RELATIONS.md)。契约全文 [ROLE-RUNTIME.md](ROLE-RUNTIME.md)（§11 交付与检查、§13 S7、§14 S8–S10）。
> 重生成 `node scripts/gen-role-architecture.mjs`；校验 `node scripts/test-role-architecture-delivery.mjs`（改注册表漏登记/图缺条目/尺寸/幂等失败即红）。

- **七面不变**：主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏 = 七子系统（`src/subsystems/catalog.js` 唯一名单；游戏默认关、标「实验」）；文字/视频/音乐是能力页（主人控制面）；手机端「ta 的房间」是第二窗口与内围特例，不是第八个子系统。每个面的运行层元数据（preset/profile/页面/状态源/控制源/会话持续形态/记忆角色/是否受总闸）登记在 `src/role-runtime/catalog.js`（页面按 7 面 + 1 个能力页通用渲染器 + 手机电脑页 + 手机 PWA）。
- **生命总闸**：`life.json`（`awake|sleeping`、多闹铃 once|daily、错过补醒一次）唯一写 = `lib/role-runtime/life-store.js`/`life-service.js`；睡眠只结束当前回合、保留同一 DSH 会话；仅 `alarm.due` 与 `owner.wake-now` 可唤醒；六面新回合/对外发送/新动作/派单冻结，在途到安全点收住；醒后 `mainWakeQueue` 重放 + 既有队列恢复；主人可看/改/取消闹铃与立刻唤醒，没有强制入睡入口。
- **节律**：只主循环；状态心跳零模型、`self` 默认 30 分钟、`active` 5–10 分钟（有活）；睡眠/安静/预算/冷却不唤醒；节律包 ≤600 字。
- **统一聊天**：`src/conversation/{engine,store,runtime}.js` 被 QQ/微信/手机群共用——连续 5 分钟静默零模型 `cancelTurn` 收尾（不补拜拜）、新消息重置静默、补发提醒 ≤2、active lease、定向事件（`home_mailbox → conversation:<key>`）；`src/pacing.js` 按上一条字数动态节奏；手机自家 PWA 显示「对方正在输入…」，QQ 不做；微信草稿占位默认关（R30 真机未显示输入中，主人判定微信侧限制、保留设计）。
- **群聊策略**：`chat-policies.json` 逐角色逐群——`called`（默认）|`online`、主人设称呼/暗号（角色只读）、online 批处理/冷却/每日额度、主动开话题默认关且只在主人设的时段/次数内产生候选；睡眠/安静/额度仍拦；手机群复用策略但属内围记忆。
- **记忆围栏**：`inner/outer/vacuum` 三层 + 13 行定稿表 + 13 读者 × 5 类访问矩阵（`src/role-runtime/memory-policy.js` 为策略，`src/memory-policy.js` 为运行时门面）：主循环/主人本人管理员私聊按需直查非真空；普通私聊/群只能 submit → 主循环转交 → 主人电脑/手机批准 → 一次性只读（24h、单次、绑定 requesterKey）；群永远拿不到私聊/内心/控制台；真空三类任何读者 never；手机私聊/手机群是内围特例；读侧真空过滤不改旧正文。
- **提示词/上下文/工具**：四层 `daily-manual → session-opening → turn → on-demand`（按角色×面×本地日，跨午夜重算、睡眠不投；`prompt-injection.json` 账本；安全硬边界/各面边界/审批永不省）；常驻面单会话默认（停用固定 30/35 万强制交接），DSH 原生 `compaction-basic` 提前压缩 + 工具输出裁剪 + `work-ledger.json` 轻量台账；工作仍一任务一会话（固定 first、无 spine-continue）。工具按角色+场景+已开能力动态给（`tool-catalog.js` → `tool-scope.js` → `tool-visibility.js`，注册期/预设/守卫/指纹同源）：QQ/微信移除 `ask_user_question`、`todo_write`、第三方压缩；语音/表情/交付/朋友圈/ASR/TTS 按开关下发；CUA 仅 main + 主人租约。
- **前端**：桌宠/安全与隐私/QQ/微信四页首屏重做（状态条 + 常用操作 + 2–3 列对称 + 低频折叠 v2 键）；开关页生命状态/倒计时/立刻唤醒/闹铃管理、记忆页审批卡；手机端必要入口（生命条、群策略、记忆审批、正在输入）。夹具截图 36 张（`_work/P74/s8/shots/`，项目外），真实重启后 live/手机真机列 R33。
- **S10 收口**：架构交付见 [ROLE-RUNTIME-RELATIONS.md](ROLE-RUNTIME-RELATIONS.md) 与 §11 of ROLE-RUNTIME；全量 QA、验收清单与重启/回滚步骤在 `_work/P74/s10/R32.md`、`_work/P74/ACCEPT.md`、`_work/P74/RESTART.md`（项目外工作区）；**R33 主人重启真机验收、R35 最终收口（版本 bump 与本地 annotated tag）未做**；验收通过前保持当前版本（见 `PROJECT-STATE.md`），不 push/不发布/不加远端。

## 4. 角色之家

- **角色卡**：六维（际/形/喜/识/业/神），173 个原版字段分**核心 107 / 冷门 66**（冷门默认隐藏、已填必留、
  「显示全部 173 项 / 补全原版」可逆；当前角色默认可见 118、新角色 107）；模型默认只读，修改走 request。
- **内心活动**：规划/情绪/情感/心念；我的主循环写，我的其他面只读。进提示词的是**首启块（≤450 字：
  焦点 3 条 + 置顶心念 + 情绪一行）**，之后按指纹 `innerInject.sig` **只发变化**（≤250 字）；流水心念和 7 天趋势不进。
- **技巧库 v4**：稳定书号、读者名单、功能标签、书单、搜索、`whenToUse`；P73 增独立读者 `wechat-group`/`wechat-private`（不复用 QQ 读者；新技巧未显式授权读不到）；首轮注入本场景书单 ≤7 本
  （每会话每本一次、6 小时冷却、场景触发再 ≤3 本），正文仍按需 `home_skill(read)`。
- **记忆**：瞬时/短时/长时/关键 + 数字生命卡；唯一写入口 `memory-write-service`；QQ/微信/B站按会话隔离（微信私聊只自己可见、群聊只公开内容，不把私聊内容说给群里）。
  提示词 = 指针（96 字）+ 最近记忆（宽 1500 字/16 轮，窄 300 字/6 轮）；页面给三个数 + 索引体检 + 归档搜索/恢复；
  整理草稿 apply 必须 `reviewedBy` + 逐条 `accepted`。
- **控制台对话（P46）**：瞬时层 = 聊天窗；正文/思考存 `memory-v2/console-log.jsonl`（不注入），双方消息进短时 `key=console`；`asThought=true` 才写心念；投递经 `console-inbox` → wait `console` 事件。

数据结构与工具见 [CHARACTER-HOME](CHARACTER-HOME.md)。

## 5. 提示词

- 三层：agent preset（身份/硬边界）+ 注入层段（当前 `registry` 与段数见 `PROJECT-STATE.md`；P73 为 registry 40 / 118 段）+ 运行时 provider。
- 每个板块一份有序布局；段可启用/排序/编辑/按板块独立覆盖；类型 1 全文 / 2 指针 / 3 模板 / 4 短值 / 5 工具（P73 类型分布 42/2/50/19/5）。
- 注入按「场景」走：七个面 34 个场景（页面只显示中文名），`planFor({scenario})` 派生 stage/event；
  旧 `stage/event` 调用仍兼容。
- 段元数据带 `turn`：`first` 只首次、`continue` 只续接、`both` 都进；工作固定首次。
- 注册表现状（P73）：118 段（按 scope：全局 9 / main 11 / QQ 20 / **微信 18** / B站 33 / 工作 17 / 画画 10）；
  默认布局 main 19 / qq 28 / **wechat 26** / bili 42 / work 23 / paint 17；退役段 0，旧 QQ reason 段 0；运行时支持 30→40 迁移，更老 store 走离线脚本。
- **P44 身份**：各面布局最前都是 `self-who`（唯一写“你是{角色名}”）+ `self-unity`（同一个我的多个子系统；当时六个，P80 起七个）；
  其余出厂正文/preset/运行时 prompt 第一人称“我是…/我先…/我不…”。
- 安全只两处：每板块自己的边界 + 所有系统共用的 `data/hard-boundary.md`。
- 详细规范 [PROMPT-SPEC](PROMPT-SPEC.md)，类型表 [PROMPT-TYPES](PROMPT-TYPES.md)。

> **P74 取代**：提示词注入新增“按角色×面×本地日”的每日手册/精简开场层（`src/prompt-daily.js` + `src/role-runtime/prompt-catalog.js`）；常驻面单会话 + DSH 原生 `compaction-basic` 提前压缩 + 工具输出裁剪 + 轻量台账；工具面按能力开关动态给（`src/role-runtime/tool-visibility.js`）。上面 P73 时的注册表段数/布局/静态工具面数字仅作历史；现行见 ROLE-RUNTIME §13/§14 与关系表 §4/§3。

## 6. 安全

- 硬闸：只有“外网可达”才拦；`unknown` 不拦但页面标未确认。
- 本体完整性：`src/integrity.js` 扫 `src/`、插件 `lib/`、`dsh/`、启动器、`package.json`，逐文件 SHA-256；基线在 `data/state/integrity-baseline.json`（0600），没有基线时用发布清单。
- 文件权限：Windows ACL（icacls）/ POSIX chmod；报告不返回值。
- 事件：`data/state/security-events.jsonl`，只记动作/时间/理由，不记聊天内容。
- 手机边界（P56）：网关**默认关闭**、只收私网、无 CORS、无 TLS（内容 E2EE）+ CSP nonce；
  配对/握手/信封/上传全部有独立限流；撤销必须验签才清缓存。详见 [MOBILE](MOBILE.md) §4 与
  [MOBILE-PROTOCOL](MOBILE-PROTOCOL.md)；当前版本明确不防的 **15 条**限制见 MOBILE §5（R11 安全审查当时列 13 条，P56 收敛 11 条，P57 阶段二补 4 条远程/loopback）。
- 安全页回答“本体有没有被改/有没有被攻击”，不做杀毒；能证明/不能证明什么见 [SECURITY](SECURITY.md)。
- 控制台只从 DSH 左侧栏进入；设置里只留指引卡，避免两份界面/两套状态。
- 同机共存：旧插件/旧数据目录/端口占用只提示，不自动切换；见 [PROJECT-BOUNDARIES](PROJECT-BOUNDARIES.md)。

## 7. 数据与生效

- 用户数据只在 `<程序目录>/data`；`~/.dsh/surfcore` 与 `state/` 是传送门。
- 改桥接/宿主/MCP/preset：完全退出 DSH 再开；改桥接还要重启桥接。
- 改前端：`build-client` 后完全重启 DSH（不是刷新）。
- 数据升级链：prompt v1→40（运行时支持 30→40；更老 store 走 `scripts/upgrade-prompt-modules.mjs`，
  旧链与 v38 快照在 `scripts/legacy/`；39→40 只补 `wechat` 默认布局并保留旧覆盖）、skills v3→v4、memory P25、角色包；老数据可读。
- 会话技巧在 `data/characters/<id>/qq-notes/`、微信小抄在 `data/characters/<id>/wechat-notes/`（每会话一份；第一次写入才创建，不进发布包）。
- P73 微信：`data/wechat/`（helper 运行态/媒体/朋友圈快照/审计/日志，真机首次运行才创建，当前不存在）、`data/state/wechat-{sessions,runtime,tool-tokens,moments}.json`、`data/wechat/outbox*.json`；配置在 `config.json` 的 `wechat` 块与 `subsystems.wechat`；角色绑定在 `profile.wechat.account`。详见 [`DATA-HOME.md`](DATA-HOME.md)。
- P54：视频/音乐是**能力页**不是子系统；`/video` `/music` 两个宿主服务共用同一份显存租约；视频数据在 `data/video/`，音乐数据在 `data/music/`（`data/video/music` 只读回退，`music.preferLegacy=true` 可切回）。
- P56：`data/mobile/` 只在网关开启后创建（`server-keys.json`/`devices.json`/`audit.jsonl`/`uploads`/`outbox`/`tmp`）；
  删除整个目录 = 重置配对所有设备，不动角色/记忆/聊天记录。配置键 `mobile.*` 10 个，默认关。
- P74 角色运行层状态（位置与唯一写者见关系表 §6 state）：`<角色>/subsystems/life.json`（生命/闹铃，写前备份 `backups/life/`）、`rhythm.json`（节律锚点，`backups/rhythm/`）、`conversation-engine.json`（统一聊天引擎）、`chat-policies.json`（逐群策略，`backups/chat-policies/`）、`chat-policy-state-<qq|wechat|mobile>.json`（群运行态）、`prompt-injection.json`（按日注入账本）、`work-ledger.json`（轻量台账）；`state.mainWakeQueue` 等耐久队列；`data/wechat/helper.log` 的草稿占位日志只记阶段/毫秒/长度/原因。

## 8. 当前技术债

P55 已清掉：旧模式分支、旧社交状态机、僵尸配置键、11 个退役段、双布局逻辑、运行时旧迁移链
（`chat`/`reserved`/`closed-agent` 代码已删，旧值只做一次迁移）。剩下的是实际还没收的：

1. `src/bridge.js` 仍是最大的单文件（行数/体积见 `PROJECT-STATE.md`）；P60 已把 console / 发送链路 / 通道健康三块拆到
   `src/bridge/`，第二波（config-io / guards / roles / 装配瘦身）顺延下一计划。
2. 宿主写路径与模型写路径仍是两套实现（权限/备份/错误契约不完全一致）。
3. 配置默认值/字段目录分散在 `config.example.json`、`bridge.js`、`lib/store.js`、`src-ui/05-schema.js`。
4. 客户端 bundle 是生成物，`lib/client.js` 约 1.3MB（以 build 输出为准）；只能改 `src-ui/`。

## 9. 验证

```powershell
node scripts/test-audit.mjs            # 全量门禁（口径与最新实测见 PROJECT-STATE.md；33 个 legacy 测试手动跑）
node scripts/test-audit.mjs --area docs --quiet
node dist/installer/install.mjs --check
node scripts/release-manifest.mjs --verify-ref HEAD
node scripts/check-legacy-runtime.mjs
node scripts/gen-role-architecture.mjs --check          # P74 架构图/关系表与注册表一致
node scripts/test-role-architecture-delivery.mjs       # P74 架构交付门禁（含漏登记负例与幂等）
```
