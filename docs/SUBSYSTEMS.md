# GENZAI 七个面（七子系统，稳定参考）

> 状态：P44（2026-12-01）把五个系统统一成“同一个我的六个面”；**P80（2026-12-22）加第七个「游戏」，默认关、标「实验」**；R18–R33 后端链路与 P18/P38 前端已收口。
> **P73（2026-12-18）：当时第六个子系统 `wechat`（微信）接入，代码/离线验证到 S9；真机未验前不称通过**——用户指南 [`WECHAT.md`](WECHAT.md)、协议 [`WECHAT-PROTOCOL.md`](WECHAT-PROTOCOL.md)。
> **P80（2026-12-22）：第七个子系统 `game`（游戏）接入**——`subsystems.game.enabled` 默认 **false**，两个 preset（`genzai-game-mc` / `genzai-game-mindustry`），同一时间只活跃一局；细节见 §14、[`TOOL-SURFACE.md`](TOOL-SURFACE.md)、[`CAPABILITY-MAP.md`](CAPABILITY-MAP.md)。下表与 §13 的步骤同样适用于以后再加一个子系统。
> **P74 现行指针（2026-12-19 S10 R31）**：七（当时六）个面的生命总闸、统一等待/群策略、记忆围栏、动态工具面与按日提示词已由 [`ROLE-RUNTIME.md`](ROLE-RUNTIME.md) 取代本文部分旧描述；总图 [`architecture/P74-role-runtime.mmd`](architecture/P74-role-runtime.mmd)（SVG/PNG 同目录）、关系表 [`ROLE-RUNTIME-RELATIONS.md`](ROLE-RUNTIME-RELATIONS.md)。下文旧口径原文保留作历史。
> **主人确认的项目设定见 [GENZAI-SETTINGS.md](GENZAI-SETTINGS.md)。**
> 本文只写**稳定事实**；每轮具体改了什么看 ROUNDS.md（内部资料，不随公开仓库提供） 与 `cases/`。
> **会话创建/排队/提示词来源/自动信息**的现行细节见
> [FOUR-SUBSYSTEM-SESSIONS.md](FOUR-SUBSYSTEM-SESSIONS.md)；本文 §9 的“提示词模块锁定”是 P5 之前描述。
> 子系统清单只有一份：`src/subsystems/catalog.js`；加下一个系统的步骤见 §13。

## 1. 一个总控 + 七个面（七子系统）

| id | 用户叫法 | 会话 key | 预设 | 工作区 | 现在做到 |
|---|---|---|---|---|---|
| `main` | 主循环 | `subsystem:main` | `genzai-main` | `data/state/main-agents`（canonical） | 开关→建会话→引导→tick/计划闹钟/命令事件/表达契约/独立模型 |
| `qq` | QQ | `group:*` / `private:*` | `qq-chat-v2` | `data/state/qq-agents`（canonical） | 继承 reserved2；指针化 + 必读门禁 + 独立模型 + P55 会话技巧/4 类事件场景 |
| `wechat` | 微信 | `wechat:<账号>:private:<对象>` / `wechat:<账号>:group:<群>` | `genzai-wechat` | `data/state/wechat-agents`（canonical） | P73：独立 Python 小助手（`wechat-helper/`，回环 HTTP，微信固定 4.2.0.53）+ 桥接 `src/bridge/wechat/*`；`wx_*` 18 个 + `home_wechat_note`；十八段专属/26 段默认布局/5 场景；三名单、@/名字/引用触发、分条/引用/限频/outbox、受控媒体/表情、默认关的语音与朋友圈自动动作；**代码/离线验证到 S9，真机待验收**（真实适配层只有 UIA 发送并把微信提上前台，多项 `FEATURE_DISABLED`） |
| `bili` | B站 | `bili` | `genzai-bili` | `data/state/bili-agents`（canonical） | 调度 + bili_cli + wakeForCommand + 命令优先 + 独立模型 |
| `work` | 工作 | `subsystem:work:<taskId>` | `genzai-work` / `-safe` / `-danger` | 任务允许根（默认 `_work/<cmd>`） | v2 审批/6 位计划码 + 主人私聊 12 位码/关键节点/失联暂停/工作区外备份 |
| `paint` | 画画 | `subsystem:paint` | `genzai-paint` | `data/state/paint-agents`（canonical） | 只听主循环派单；ComfyUI 网关（图片/视频/音乐）；QQ/页面参考图入库；成片 `chengping/GENZAI/<日期>`；独立模型/额度 |
| `game` | 游戏 | `subsystem:game:<mc\|mindustry>` | `genzai-game-mc` / `genzai-game-mindustry` | `data/state/game-agents`（canonical） | P80（默认关、实验）：同一时间只活跃一局；队友/参谋/观赏三档（默认队友）、**不代打、不模拟键鼠**；`mcp__game__game_*` 10 个工具做看/说/动/复盘；**代码/离线通过，真机联调未验**（§14） |

- 总控在**宿主**（插件进程）：开关、会话、审批、调度、审计。
- 桥接是**工具/数据面**：QQ 收发、微信收发（`src/bridge/wechat/*` + 独立 Python 小助手）、`home_*` 工具、命令表/请求队列读写。
- 两边通过角色目录 `subsystems/` 下的文件 + 每角色一把锁通信。
- 微信另有一条独立进程链：微信 4.2.0.53（ta 的小号）↔ `wechat-helper/`（Python 3.12，只监听 `127.0.0.1` 随机端口 + 每次启动随机令牌）↔ 桥接 `wechat` 运行时 ↔ DSH 会话 `genzai-wechat` / 宿主页面；小助手不带模型/人设/记忆，只做手和眼。

### 1.1 「视频」「音乐」不是子系统

「视频」（`src-ui/16i-video.js` 技能页 + `/video` 宿主状态 + `video_cli`）和「音乐」（`src-ui/16j-music.js` 技能页 + `/music` 宿主状态 + `video_cli music/listen`）都是**能力页/工具**，不是新的面：
没有自己的开关、会话、人格、额度或唤醒；`src/subsystems/catalog.js` 只有上表 7 项（P73 起第六项是 `wechat`，P80 起第七项是 `game`）。
手机端同理：它是**第二窗口（ta 的房间）**，不是第八个子系统；只允许**主人的设备和角色**接入，公网对端 403；手机控制面白名单仍是五个既有子系统（主循环/QQ/B站/工作/画画），**不含微信，也不含游戏**（P80 拍板：手机端不加游戏入口）。
B站 看片时经 `bili_cli`（内部走 `tools/lib/video/*`）或直接 `video_cli watch` 调用视频；主循环可用
`video_cli status/watch/listen/ask/clips/library/music/identify`。工具面仍只给 `main` / `bili`，QQ/画画/工作/桌面看不到。
模型、边车、数据根和显存状态只读展示在「技能 → 视频 / 音乐」页，不新增会话。
P53-R11 的显存租约（`lib/gpu-lease.js`）和 Ollama 观测也是宿主能力：画画/本地文字/视频/音乐共用同一份
`data/state/gpu-lease.json`；Qwen2-Audio 深度听懂申请 `voice` 租约，流式 ASR/说话人分离固定 CPU、不占显存。
关闭租约用 `video.gpu.lease=false`；Qwen2-Audio 默认开但按需加载：没有 `/music deep-*` 或角色 `home_music deep` 调用时 0 进程/0 显存；`music.deepListen.enabled=false` 时角色调用明确 `QWEN_AUDIO_OFF`。

## 2. 开关语义

- 开关页是「勾选 + 启动所选 / 停止所选」：勾选只表示这次要操作谁，点按钮才写 `config.json` 的
  `subsystems.<id>.enabled`；写入口是 `POST /subsystems {action:"apply", switches:{...}}`（旧 `/config` 仍兼容）。
- 一次可以勾多个；请求期间只锁按钮，不锁其他勾选。停止 = abort 当前回合并停调度，**会话保留**（不删、不清上下文），
  换段仍走「交接 / 新会话」。
- QQ/微信/B站/工作/画画任一开启时，归一化会强制 `main.enabled=true`；主循环不能先于子系统被关。单独关主循环返回
  `409 MAIN_REQUIRED` + `others`，界面给「一起停止」。
- 开关写入只触发一次后台 `reconcile`，不重建对齐简报/记忆卡；接口立即返回，建会话/起桥接在后台完成。
- 任一子系统打开时，宿主确保桥接工具通道在跑；QQ 真实收发还需 SnowLuma，B站 还需登录。
- 主循环启动后进入 `home_subsystem(action="wait")` 常驻等待：
  请求/命令/记忆 revision/手动叫醒/控制台消息由 wait 返回，等待期间不消耗模型 token；
  处理完立刻再 wait。
- **P46 控制台消息**：宿主把主人输入写 `<角色>/subsystems/console-inbox.json`；wait 在 owner-code 之后取最多 10 条，返回 `event:"console"`；主循环用 `home_console_say` 回话（只给 main，当时 `TOOL_GENERATION` 3）。控制台正文/思考在 `memory-v2/console-log.jsonl`，不进提示词；短时 `key=console` 场景「主循环」，主循环与 QQ 主人私聊可见，群聊/普通私聊/B站/工作不可见。
- **P71-S6/S9 往同一收件箱写（不是新通道）**：桌宠互动事件（`lib/pet-brain.js#noteInteraction` → 60 秒静默批处理，文本以【桌宠互动】开头并明确「不用回话」，角色自愿用 `home_inner_state` 更新）与桌宠气泡电脑任务（`dispatchComputerTask` → 文本以【电脑任务】开头、带任务号；暂停后继续发【电脑任务·继续】）；两者都由 wait 以 `event:"console"` 取走，不新建会话/对话/额度。电脑任务是主循环要执行并按规定用 `home_pet(action="computer")` 回报的任务，不是互动事件。
- 子系统 `request` 支持 `waitMs`，主循环 resolve 后直接返回 applied/rejected + note。
- wait 失败时返回可读原因（对象会转文本，不再出现 `[object Object]`）；连接类错误提示重新 wait，不是命令失败。
- 主循环/工作/B站 的子系统令牌可读 `home_token`（`/api/socialV2/token-usage`，只读）；发送/管理端点仍只认 QQ 活跃令牌或管理端令牌。
- **P62 自选任务（默认关）**：`home_subsystem(action="self-task")` 排/收（不新增工具名，排期/收尾都走 `changes`），
  队列在 `<角色>/subsystems/self-work.json`；到点由 `mainPump` 2 秒节拍用 `self` 理由唤醒（睡着不叫），
  自选回合宿主 `tools.guard` 只放行 `home_memory_deep`/`home_inner_state`/`home_console_say`/
  `home_command(target=paint)`/`home_subsystem(wait|self-task|sleep|checkpoint)`（`wake` 已于 P75-R4 移出白名单：角色不能自己醒来，只能靠自己的闹铃或主人「立刻唤醒」）；`reportHour` 后汇总一条早报进控制台 +
  手机（不进 QQ）。开关页有小卡（只读 + 开关），详细见 `cases/2026-12-10-p62-self-work.md`（内部资料，不随公开仓库提供）。
- 工作区统一走 `src/subsystems/workspace.js` 的 canonical 登记：main `data/state/main-agents`、
  QQ `data/state/qq-agents`、微信 `data/state/wechat-agents`、B站 `data/state/bili-agents`、work `_work`；标题统一
  `GENZAI-*`（微信 `GENZAI-微信`），新会话标题为角色名+时间。旧 `state/*` junction 登记会在启动迁移时移除。
- **进程层不是总控**：开关页下半的 QQ 桥接 / B站 调度器 / 本地语音 / 桌宠 是本地进程的启停与「随 DSH 启动」，
  由 `GET/POST /processes` 读写；它不改变七个子系统开关。残留桥接只在「随 DSH 启动」开着或有子系统需要时才自动修，
  否则显示「残留」由主人手动修复。

- `subsystems.<id>.enabled` 在项目 `config.json`，默认全关。
- 总开关关：绝不自动启动；主循环的 start 请求会被 `SUBSYSTEM_SWITCH_OFF` 拒绝。
- QQ 开关只管收发/唤醒，不控制桥接进程；主循环/工作需要桥接作为工具通道。
- 工作/B站 现在只接开关与状态，不假装运行。

### 2.1 运行模式（P55-R3）

- 运行时模式**固定** `reserved2`（代码常量 `BRIDGE_MODE`），没有任何切换入口；`simulation` 视为同一值。
- `chat` / 一代 `reserved` / `closed-agent` 的 preset、入站、发送、图片、MCP、审计分支**已删**；
  `closed-agent` 的全工具执行由「工作」子系统承担，不再作为 QQ 模式。
- 旧值只在启动后第一次连上 DSH 时迁移一次：备份 → 写回 `state/mode.json`（`modeMigratedFrom`/
  `modeMigratedAt`）→ 审计；重启不重复。开发工作区备份在 `_work/P55/backup/<时间>/`，安装环境回退
  `state/r3-backup`。
- 控制台运行模式只读一行；桥接/宿主 `/mode` 对旧值回 409 `MODE_RETIRED`、未知值 400 `MODE_INVALID`，
  不写盘、不改运行态。
- 一代 `qq-chat` preset 已从 bundle/源删除（备份 `_work/r10.2-legacy/`）；preset 列表只留 `qq-chat-v2` + GENZAI preset（main/bili/paint/work/work-safe/work-danger，P73 加 wechat，P80 加 game-mc/game-mindustry）。

### 2.2 会话技巧文件（P55-R5/R6）

- 每个群、每个私聊对象各一份 Markdown：`data/characters/<id>/qq-notes/group-<号>.md` /
  `private-<QQ号>.md`，外加 `_index.json` 和 `_archive/`。
- 固定三段「词义 / 口癖 / 备注」，每条 `词｜意思｜已确认/待确认｜日期`；单文件 ≤8 KB、≤200 条；
  写入原子写，删除先归档；key 只认 `group:<数字>` / `private:<数字>`，拒绝路径穿越。
- 工具 `home_qq_note`（`list/read/write/append/remove`）只给 `main` + `qq`，当时工具代际 6；
  QQ 只能读写自己 key（异 key 403 `QQ_NOTE_SCOPE`），主循环可跨 key（必传 `targetKey`），
  控制台只读（写 403 `CONSOLE_READ_ONLY`）。
- 注入：QQ 段 `qq-notes`（167 字）在 `qq-status` 后给一行摘要；空状态也给一行；正文按需读。
  没有新会话、没有自动扫消息；页面 v1 只读。
- **同类账号保护**仍是纯代码硬闸（不靠提示词）：QQ 入站/唤醒/发送三处按 `evaluateConversationFishGuard`
  判；B站 判定/聚拢/点赞在 scheduler + `tools/lib/fish-guard.mjs`。配置在「系统 → 同类账号保护」；
  角色侧只从 `backend-capabilities` 知道「有哪些闸、被拦看什么 code」。

## 3. 身份与权限

- QQ 用 socialV2 的 `agentToken`。
- 子系统用 `<charDir>/subsystems/principals.json` 里的随机令牌；
  令牌由宿主 `issuePrincipalToken` 创建，提示词里带【会话令牌】。
- 能力矩阵在 `src/subsystems/capabilities.js`：
  - 主循环：`inner.write` / `card.write` / `memory.read.all` / `command.*` / `subsystem.start|stop`。
  - QQ/B站/工作/画画：内心/角色卡只读 + `request`；写记忆/返回结果。
  - 技巧：主循环 `skill.read.all/write/manage/grant`；QQ/B站/画画 `skill.read.scoped/request`；工作 `skill.read.all/request`；QQ/B站/工作/画画不能直接写技巧；工作补 `command.ask`。工作/QQ/B站/画画永远没有 `qq.send`（QQ 自己有）。
  - 画画：B站同档 + `web`；`command.update/ask`、信箱、`subsystem.request`；不能建命令/不能发 QQ/不能碰本地文件/OFFICE。
  - **微信（P73）**：与 B站/画画同档的「只读 + 申请」能力面（内心/角色卡只读 + request、记忆按 scope、技巧按读者、命令回写/ask、信箱、`subsystem.request`、交接）+ 自己的 `wechat.read` / `wechat.send`；**没有本地工具、没有 `qq.send`、没有语言模式、不能碰本地文件/Office/电脑操作**。实际工具面由 `genzai-wechat` 预设 + `wechat-tool-restrict.mjs` + `wechatAllowedToolFor` 双保险限制为 `wx_*` + 11 个受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`。
  - 交接（P39/P73）：main/qq/bili/paint/**wechat** 有 `subsystem.handoff`；work 没有。交接写 `desired.json` 的 `handoffs`：
    主循环旧 `handoff` 槽；bili/paint 各一槽；qq 按 `qq|group:...` / `qq|private:...`、微信按 `wechat|private:...` / `wechat|group:...` 分槽（按会话 key；每会话独立 DSH 会话与上下文预算）。
  - 上下文阈值（P39/P73）：`subsystems.{main,qq,wechat,bili,paint}.contextBudgetTokens`（默认 300000）/
    `forceAtTokens`（默认 350000）/`handoffEnabled`（默认 true）；work 不参与。
- 信箱能力：main `mailbox.send/read/read.all`；qq/wechat/bili/paint `mailbox.send/read`；work 无（排除）。
- 路由层检查，不靠提示词；403 带 `code/error/hint`。

## 4. 命令表

`<charDir>/subsystems/commands.json`。状态：

```
draft → reviewed → owner_approved → planned → main_approved → running → done / failed / cancelled
                                                       ↘ waiting_approval ↗
```

- `owner_approved` 只读兼容；新流程由工作审阅 `reviewed` 后直接 `planned`，不再要求控制台点击。
- `waiting_approval` 只用于 1 级任务关键节点；主循环批准回 `running`，拒绝进 `failed`。
- QQ/B站 命令由主循环 `dispatch` 直接 `draft → planned`；派单成功后 `planned → running`（system）。
- QQ/B站 不能创建命令草稿，只能回写 target=自己的命令：
  - 优先一次写 `state:"done"|"failed"` + `result`；
  - 也可以先只写 `result`（命令保持 `running`），再写 `state:"done"|"failed"`；
  - 已经 done/failed 但结果空时允许补一次 `result`；已有结果不能再覆盖，也不能改回 running；
  - 字段只允许 `state/result/note`。`result` 除 `ok/summary/error` 外可带 `sent/failed/messageId`：
  QQ 发出成功但 `ok` 缺失/写反时，`sent>0 && failed=0 && 无 error` 记为成功，界面显示“发出几条”。
- 活跃命令（含 QQ/B站/主循环）在「工作 → 全部命令」可见；主人可「取消」（`POST /commands {action:"cancel"}`）。
  `running` 只能主人取消；取消只改状态，不删记录、不撤回已发出的消息。
- `/api/work` 返回 `commands`（工作单）和 `allCommands`（全部活跃单，均不含 codeHash）；`counts.allActive` 是全部活跃数。
- 非法流转 409 `COMMAND_TRANSITION`。
- 草案核心字段（目标/文件/命令/风险/回滚/验证）变化：`draftVersion+1`、清审批。

## 5. 内心/角色卡更新请求

`<charDir>/subsystems/inner-requests.json`：

- 非主循环写 `home_inner_state(action="request")` 或 `home_character_card(action="request")`。
- 主循环 `home_subsystem(list-requests)` 看，`resolve-request` 应用/拒绝。
- 每发送方最多 5 条 pending；同 kind + 同 changes 合并，理由更新；满拒绝。
- 主人 UI 仍是最高权限，可直接改。

## 6. 记忆写入

- 唯一写入口：`src/memory-write-service.js`。
- 每角色一把锁 `<charDir>/.write.lock`；短时/长时/关键/评论/归档/迁移都在锁内做。
- 幂等：显式 `idempotencyKey` 重复写只落一条；日志不存正文。
- revision：`memory-v2/write-revision.json`，每成功写 +1；主循环用它判断增量（R4）。

## 7. 运行态文件

`<charDir>/subsystems/`：

| 文件 | 内容 |
|---|---|
| `principals.json` | 子系统令牌（0600，不进日志） |
| `state.json` | 会话 id、最后主循环 prompt、错误、readiness |
| `desired.json` | 主循环希望的启停状态（宿主执行） |
| `commands.json` | 命令表 |
| `mailbox.json` | 子系统留言信箱（工作排除；每收件人 5 条 unread） |
| `inner-requests.json` | 内心/角色卡请求 |
| `audit.jsonl` | 审计（不含密钥/正文） |

## 8. 工具守卫

- `qq-tool-restrict`：QQ 仿真；无本地工具，允许 QQ/home/web。
- `wechat-tool-restrict`（`dsh/agent-presets/genzai-wechat/wechat-tool-restrict.mjs`）：微信面；无本地工具，只允许 `wx_*` + 受限 `home_*`（角色卡/内心/技巧/子系统/命令/token/信箱/提示词/记忆/本地文字/小抄）+ 只读 `web_*` + `ask_user_question`/`todo_write`；未知/非法工具名 fail-closed 拒绝。MCP 注册期按 `GENZAI_TOOL_SCOPE=wechat` 隐藏其它工具，两处同源。
- `genzai-tool-restrict`：
  - `main`：只允许 home_* / web / ask/todo；拒绝本地工具和 qq_*。
  - `bili`：只允许 `bili_cli` + home_* + web；拒绝本地 fs/pwsh 和 qq_*。
  - `paint`：只允许 `mcp__paint__*` + home_* + web；拒绝本地 fs/pwsh、office、qq_*、bili_cli。
  `bili_cli` 只跑 `tools/bili.mjs` 的已知命令，不经过 shell。
  - `work`：允许本地工具 + home_*；拒绝 qq_* 和 web（R2 联网由总控执行批准命令）。
- `home_mailbox`：主循环/QQ/B站/画画 互发；工作被路由层拒绝；主循环可 `scope=all` 读全部。
- **P41 QQ 交付**：只有 QQ 工具面有 `qq_send_file`（`socialV2.tools.sendFile`）。
  - 来源：待发清单 = paint/work 命令 `done` 的 `result.artifacts`（文件必须还在、`realpath` 落在画画成片目录或 `_work`）。
  - 目标：只 `private:<ownerQQ>`；群聊/非主人一律 `DELIVERY_OWNER_ONLY`。
  - 工具**没有路径参数**（只认清单编号或条目 id）；控制台「选择本机文件发送…」是唯一任意路径入口，仅控制台令牌。
  - 类型白名单/魔数/大小/敏感名/频率写死在 `src/owner-delivery.js`；配额在 `socialV2.delivery.*`；
    已发/失败/限频在 `<charDir>/subsystems/delivery.json`（删掉会自动重建）。
  - 图片走图片段、视频先试视频段再降级文件、其余走 `upload_private_file`；连接失败启动后补发一次（≤3 次）。

## 9. 提示词模块（P18-R6）

- 存储：`<charDir>/prompt-modules.json`，v4；`registryVersion=40`（P73-S2：39→40）；运行时支持 **30→40**
  一次性迁移，`<30` 返回 `upgradeRequired`（预览/保存 409 `PROMPT_UPGRADE_REQUIRED`），
  更老 store 用 `scripts/upgrade-prompt-modules.mjs` 离线升级；旧迁移链在 `scripts/legacy/`。
- 注册表**段数与类型分布以 `PROJECT-STATE.md`（内部资料，不随公开仓库提供） 与 [`PROMPT-TYPES.md`](PROMPT-TYPES.md) 为准**（本节不重复写数字；P80 起含 `game` 面）。P73 迁移 39→40 只给旧 store 补 `wechat` 默认布局（26 段）、保留旧覆盖/定制、写前备份 `prompt-modules.v39.bak`（历史细节）。
  工作 23 / 画画 17。P73 迁移 39→40 只给旧 store 补 `wechat` 默认布局（26 段）、保留旧覆盖/定制、写前备份 `prompt-modules.v39.bak`。
- 七个面的布局统一为九节「我是谁 → 同一个我 → 这一面 → 我的循环 → 能做什么 → 不能做什么 →
  记事/协作 → 这一轮 → 地址簿」；退役段 0（11 个定义/类型/九节引用已删）。
- P55 新段：`backend-capabilities`（各面，456 字/7 条硬闸）、`qq-notes`（QQ，167 字）、
  `spine-continue`（仅续接，53 字）、`qq-reason-called`/`timer`/`catchup`（QQ 事件 7→4）；
  段元数据 `turn`（first/continue/both），页面加「首次/续接」开关。
- 场景：`src/prompt-scenarios.js` 七个面 **34 个场景**（main 2 / qq 5 / wechat 5 / bili 11 / work 6 / paint 1 / game 4）；
  页面只显示中文名；`planFor({scenario})` 派生 stage/event，旧调用仍兼容。微信 5 场景：首次（`wechat:first`）/ 续接（`wechat:continue`）/ 被叫（`wechat:called`，默认）/ 主循环派单（`wechat:command`）/ 补历史（`wechat:catchup`）；`wechatSceneForReason` 对 `command:*`/`dispatch:*` → 派单，`history` → 补历史，`continue*` → 续接，其余非空未知原因落到被叫（默认闭合），空原因返回空串。
- **P44 口吻**：只有 `self-who` 写“你是{角色名}”；其余出厂正文/preset/运行时 prompt 第一人称
  “我是…/我先…/我不…”；各面 head 第一句“我是{角色名}的{入口}面”（微信 `wechat-head` 第一人称）。
- P19-R1：`project-map`/四份框架/四份工具是 `inject=address`；运行时只注入清单里的
  `home://prompt/<id>`，正文用 `home_prompt(read)` 按需读；预览展开全文并标“实际按指针注入”。
- P23：QQ 主人私聊的 `qq-takeover` 对主人私聊**总是注入**，内容随
  `data/state/relay-takeover.json` 的 `active/exited` 变化；简单话 QQ 自己回，要问的才
  `ask(context=takeover)`；主循环 answer 给“要点+态度”，8 秒铺垫/90 秒无回答退出接管并说
  “联系不上主循环了”；B站 `bili-takeover` 仍只在 owner presence 活跃时注入。
- `project-map` 是全局项目地图，按板块/场景注入：主循环首轮、QQ 首轮引导、B站 唤醒/事件；
  工作布局不再放它。
- `backend-capabilities` 是全局段，各面都在自己的 boundary 后注入；只写真实存在的硬闸与错误码，
  没有公开 code 的写「看状态行/日志」，不编 code。
- **安全规则只两处**：
  ① 注入层最前各面 `*-boundary`（如 `wechat-boundary`）写本系统“不能做”；
  ② 所有系统共用 `data/hard-boundary.md`（缺失回落仓库默认），由 `preset-runtime`
  以 `genzai:hard-boundary` context 注入 `PRESET_FILES` 中的预设（`qq-chat-v2`、`genzai-wechat`、`genzai-main`、`genzai-bili`、`genzai-work`/`-safe`/`-danger`；`genzai-paint` 只补 `platformForPreset` 的平台映射，预设覆盖仍待后续核对，不改代码）。
  8 个 `agent.cordis.yml` 只留 `【身份】`，身份块也第一人称。
- “不编造/不改旧记忆/不刷屏”留在框架/清单，不算安全两层；工具描述只留操作约束。
- 设置页：角色卡 → 提示词注入 → 系统预设页顶部「所有系统共用硬边界」可看来源/字数、
  保存/恢复/填入默认；接管段在注入层列表里可单独关。
- 每个模块有 `scope/guide/enabled/order`；`guide` 是会显示在指针旁的短祈使句。
- 门禁：`gates {requiredReads, requiredTools, enforceAt}`，按板块存；QQ 默认不挂必读，
  `enforceAt:"off"` 可关；硬拦截已接在 `qq_close_conversation`（未答提问、pending relay ask、
  私聊刚说完 2 分钟内的 `private-too-soon`）。
- 保存后下一次唤醒生效；恢复默认=删覆盖值；旧框架/工具/步骤/边界正文逐字未改时，
  registry 20→21 / 21→22 迁移会删覆盖，让新出厂生效。
- 宿主 UI 默认折叠；锁定模块可看只读摘要，底部可看完整预设原文；空白 append 模块是“默认不追加”，不是丢失。
- QQ 唤醒预算 `subsystems.qq.maxWakeChars`（默认 12000），超了先砍摘要段。

## 10. 技巧库 v4 与权限

- 一条技巧 = 文本层（`skills/<id>.md`）+ 程序层（`skills/<id>/main.js` + `skill.json`），
  任一层可空，不能两层都空；`kind=text|program|both` 只是展示。
- v4 起每条有稳定书号 `no`、读者 `readers`（qq-group/qq-private/qq-owner/bili/paint/pet）、标签 `tags`；
  书号存 `numbers.json`、元数据 `meta.json`、六份书单 `shelves.json`。
- 程序权限 0 禁用 / 1 纯计算 / 2 读工作区（预留）/ 3 联网（预留）；当前只执行 1 级。
- 子系统新建/改走 `home_skill(request)`（target=main 的 ask 命令）→ 主循环 `home_skill_admin` 审/改/拒 → answer；
  主循环/主人批准带程序层的申请默认启用 1 级，主人可停用；总开关仍要开。
- 主人控制台可改标题/标签/读者/正文/代码、批/拒申请、维护书单；高风险汇报进安全页。
- 读取按 `readers`（主循环/工作全读）；提示词首轮注入本场景书单 ≤7 本（书号+标题+什么时候用，
  P58 起；每会话每本一次、6 小时冷却），正文按需 `home_skill(read)`。

## 11. 工作执行

- `target=work` 命令到 `planned`：生成 6 位验证码（只存 hash），起 `genzai-work` 任务会话，
  工作目录 `_work/<cmd>`；prompt 只显示“待批准 + 码”。
- 主人把码告诉主循环 → `home_command(approve-plan, id, code)` → `main_approved`；
  supervisor 再投执行 prompt，并把命令改 `running`。
- 写前备份：按命令 `files` 复制到 `_work/<cmd>/backups/<时间>/`；备份路径写进 prompt。
- 完成后工作模型 `home_command(update, state=done/failed, result=...)`；supervisor 停会话。
- 开关关闭：正在跑的命令标 `failed`，会话停；默认只允许 `_work/`。

## 12. 画画（子系统之一；P73 起第六个是微信、P80 起第七个是游戏）

- 只按主循环派单：主循环 `home_command(create, target=paint)` → `planned`；画画会话
  `genzai-paint-<角色>-g3` 用 `home_command(update, state=done/failed)` 回写；不能自己发起。
- 工具：`paint_status`（网关/ComfyUI/队列/工作流）、`paint_image`（`kind=text2img|edit|inpaint|outpaint|remove|angle|upscale`）、`paint_video`、`paint_music`；
  工具只走宿主回环 `/dsh-genzai-sim-agi/paint-api`（`x-paint-token`），不碰本地文件。
- 队列/任务：单队列串行；`paintJobKey` 幂等；排队可取消、运行可标放弃；重启把 running 标 `interrupted`；
  自动放大一次；用量按 media/kind，运行态在 `data/paint/`（jobs/usage/host）。
- 出图/视频/音乐：无界工作台网关 `127.0.0.1:8190` → ComfyUI `127.0.0.1:8188`；缺模型/缺节点分别报
  `PAINT_MISSING_MODEL` / `PAINT_MISSING_NODE`；OOM/超时自动降一档再试一次；视频 2–5 秒/480p，
  音乐 30–300 秒（纯音乐/带歌词）。
- 资产库：`data/paint/library.json` + `library-meta.json` 收藏 + `trash.json` 回收站 + `thumbs/` 缩略图
  （图/视频首帧/音乐波形）；媒体文件走 `/paint/media` 的 Range 服务；参考图含收件箱散图。
- 参考图：仅主人 QQ 私聊、画画开启、`qqAutoSave !== false`、带图且带“存/参考/画这个”等触发词时自动存（后台取图一次，失败只记安全计数/错误码，不阻塞聊天）+ 画画页上传；只存不通知；路径
  `inboxDir/QQ私聊/<日期>/<角色>`（默认 `inboxDir` 为 `<本机路径>`）。成片 `chengping/GENZAI/<日期>/<角色>_<序号>.png|.mp4|.flac` + `.json` sidecar。
- 权限：B站同档 + `web`；不能发 QQ、不能读任意本地文件、不能碰 office/本地 shell。
- 页面：技能 → 画画；4 状态卡 + 工作流/作品墙（筛选/详情/播放/对比/收藏/回收站）/参考图库/队列/设置；
  总控五开关；额度七卡（含画画）；提示词注入五板块（画画只有 `command` 阶段）。

## 13. 加下一个系统（第八个）的步骤（P38 起；P73 按此接入第六个 `wechat`，P80 按此接入第七个 `game`）

1. `src/subsystems/catalog.js` 加一条定义（id/标签/工作区/预设/是否依赖主循环/是否派单/是否可回写）。P73 加的 `wechat`：`dependent:true`、`dispatch:true`、`writeback:true`、`persistent:true`、`sessionKey:'wechat'`、`preset:'genzai-wechat'`、`workspaceDirName:'wechat-agents'`、`workspaceTitle:'GENZAI-微信'`。
2. `src/subsystems/config.js` 加默认配置与归一；`config.example.json` 补示例；`test-config-keys` 加白名单。
3. `capabilities.js` / `commands.js` / `mailbox.js` / `state.js` / `tool-scope.js` / `dsh-provider-routes.js` /
   `token-*` / `skill-*` / `memory-*` / `handoff` / `workspace.js` 从 `SUBSYSTEM_IDS` 派生；只补该系统的特殊能力（P73：`wechat.read/send`、`tool-scope` 的 `wx` 工具名单 + `wechat` profile + `wechatAllowedToolFor`、token 七桶、memory scope、handoff 槽 `wechat|...`）。
4. 新建 `dsh/agent-presets/<id>/`（含 `preset.yml`/`agent.cordis.yml`/工具守卫）与 `plugins/dsh-genzai-sim-agi/presets/<id>.patch.yml`；
   `scripts/build-agent-preset-patches.mjs` 的 `PRESETS` 加 id；`package.json` bundle patch 列表加。
5. 新建运行时（宿主 `lib/subsystems/<id>-runtime.js` + supervisor 的 `runtime.<id>`、start/stop/reconcile/status；P73 微信的唤醒/入站/发送在桥接 `src/bridge/wechat/runtime.js`，宿主只做对账/派单/页面）。
6. 提示词：`PLATFORMS` 加 id；`PROMPT_SEGMENTS` 加该板块段；`DEFAULT_LAYOUTS`/`SPINE_LAYOUTS` 加布局；
   `prompt-types.js` 登记类型；`prompt-vars.js` 登记变量；`scenarios` 加场景；registry 版本 +1 并写迁移（P73：39→40，+18 段，默认布局 26，5 场景，读者 `wechat-group`/`wechat-private`）。
7. 有页面就加 `src-ui/<nn><id>.js`、导航/PAGES/render/export；总控/额度/提示词页按 `SUBSYSTEM_IDS` 同步（P73：`src-ui/09b-wechat.js`、`14-token.js` 七类、`05-schema.js` 元数据）。
8. 测试：catalog/config/contracts/路由/工具面/提示词/额度/诊断/UI；全量 `test-audit`；清单跟随。
9. 文档：本文表格、`GENZAI-SETTINGS.md`、`ARCHITECTURE.md`、`FILE-MAP.md`、`CHANGELOG.md`、`VERSIONS.md`；用户指南（如 `docs/WECHAT.md`）、协议、`DECISIONS.md`、`docs/cases/`、`ROUNDS.md`、`SESSION-BRIEF.md`。

## 14. 游戏（第七个子系统，P80；默认关、实验）

**定位**：左侧栏第七个「游戏」页。她和主人一起玩 Minecraft / Mindustry，是**队友 / 参谋 / 观赏**三档（默认**队友**），
**不代打、不操控玩家本体、不模拟键鼠**——只经游戏内模组/MCP 动手（MC = Numen，Mindustry = 伴生模组网关）。

| 项 | 事实 |
| --- | --- |
| 清单条目 | `src/subsystems/catalog.js` 的 `game`：`dependent:true`、`dispatch:false`、`writeback:false`、`persistent:true`、`sessionKey:'subsystem:game'`、`workspaceTitle:'GENZAI-游戏'` |
| 会话 | 每个游戏一个常驻会话 `subsystem:game:mc` / `subsystem:game:mindustry`（`src/subsystems/registry.js` 只认这两个后缀）；**同一时间只活跃一局**，切换先停旧再起新（`singleSession:true`） |
| 预设 | `genzai-game-mc` / `genzai-game-mindustry`（`presetByGame`）；**不直接挂 Numen**，由 game server 代理统一鉴权/审计 |
| 默认 | `subsystems.game.enabled=false`、`mode:'off'`——关闭时**不检测、不启动、不占额度**；打开后才有检测/启动 |
| 其它默认 | `autoStartOnDetect:true`（仅在 enabled 时生效，且只在**恰好一个**游戏在线时起）、`allowedGames:['mc','mindustry']`、`activePriority`、`maxSessionMinutes:180`、`idleStopMinutes:10`、`recapOnClose:true` |
| 工具面 | `mcp__game__game_status/brief/state/events/say/look/action/mode/recap/call`（10 个，独立 `src/mcp-game-server.js`）；`home_game` **只给 `main`**（起停/切换/设置是主人控制面），游戏会话里用不到 |
| 控制面 | `lib/routes/game.js` 的 `/api/game`：`detect/start/stop/switch/settings/recap`；仅主人，角色/渠道令牌只能 `detect`；`enabled=false` 时 `start` 回 `403 GAME_DISABLED` |
| 额度 | `src/token-budget.js` 加 `game` 桶（画画之后、其它之前），旧快照缺该桶按 0 |
| 提示词 | `PLATFORMS` 加 `game`；`src/prompt-segments/game.js` 12 段（身份/档位/现状/边界/框架/工具/事件/复盘/记忆/时间/令牌/现在）、布局 20 段、场景 4 个；registry 版本 +1（旧 store 读时只补 game 布局） |
| 运行时 | `plugins/dsh-genzai-sim-agi/lib/subsystems/game-runtime.js` + `supervisor/game.js`（懒建 + 60 秒节流 reconcile） |

**边界（写进代码，不靠提示词）**：

1. **不代打**：`game_action` 只放行白名单动作，只动 **ta 自己的单位/建筑**；不碰玩家本体、不做自动脚本刷资源。
2. **不模拟键鼠**：全程走游戏内 MCP/模组接口；不新增自研键鼠、不绕过 CUA 租约与审计。
3. **令牌只在最内层**：Numen BRAIN token / Mindustry token 只存本机加密配置或环境变量，不进 git/发布包；页面只显示「已配置/未配置」。
4. **能力如实**：未接真实适配器时统一 `GAME_NOT_IMPLEMENTED`、宿主未接线时 `GAME_NOT_WIRED`、复盘未实现时 `GAME_RECAP_NOT_IMPLEMENTED`——**不假成功**。
5. **手机端不加游戏入口**（P80 拍板）；以后要做「只读观战」再单开。
6. **复盘**：一局结束写一条摘要（分数/高光/问题）进 `data/characters/<id>/subsystems/game/`，**不存原始事件流/聊天原文**；长期记忆走既有 `home_memory_deep`，不新造记忆系统。

**状态（截至 P80-S10，2026-12-22）**：catalog/配置/额度/提示词/两个 preset/工具面/`/api/game`/假服务起停**代码与离线测试通过**；
真游戏适配（MC Numen / Mindustry 网关，S7）与游戏页（`src-ui/16n-game.js`，S9）**已落地并有离线测试**；**宿主接线与真机一局未完成/未验**——逐条见 `_work/P80/s6/REPORT.md` §5、`_work/P80/s7/REPORT.md`、`_work/P80/s9/`。
> 措辞提醒：提示词通用段（`src/prompt-segments/{global,main,qq,spine}.js`）与 `home_subsystem` 描述里仍写着「六个面」（P80 未同步），文档一律按**七个面**写；待同步清单见 `_work/P80/s10/REPORT.md` §8。
