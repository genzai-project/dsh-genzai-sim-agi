# GENZAI 七子系统会话地图（文件名保留历史：FOUR-）

> 快照：P73（2026-12-18）补微信面；会话细分以本文 §1.6/§2.7 与 `docs/WECHAT.md` 为准；真实微信待主人真机验收，不称通过。
> **P73**：当时第六个子系统 `wechat`（微信）接入——每会话独立 DSH 会话（预设 `genzai-wechat`，工作区 `data/state/wechat-agents`，标题 `GENZAI-微信`；sessionId 由 DSH `sessions.create` 返回并持久化在 `data/state/wechat-sessions.json`，不自己拼 id）；提示词 registry **40 / 118 段**（微信专属 18 段、默认布局 26 段）、场景 **30**（微信 5：`wechat:first/continue/called/command/catchup`，默认闭合到被叫）、技能读者独立 `wechat-group`/`wechat-private`；详见 §1.6（会话/交接/派单）与 §2.7（唤醒/续接/状态）。
> 快照：2026-12-02（P46 收口）· 版本 1.7.0（P45 R10 真机仍标未验）
> **P46（2026-12-02，1.7.0）**：主循环多了一条控制台通道——主人从「记忆 → 瞬时」发消息，经 `console-inbox` 由 `home_subsystem(wait)` 的 `console` 事件取走；主循环用 `home_console_say` 回话。控制台记录在 `memory-v2/console-log.jsonl`，短时 `key=console` 场景「主循环」；主循环/QQ 主人私聊可见，群聊/普通私聊/B站/工作不可见。没有新增会话类型。
> 提示词段数以 [PROMPT-SPEC](PROMPT-SPEC.md) / [PROMPT-TYPES](PROMPT-TYPES.md) 为准：
> **P55（2026-12-06）**：注册表 **100 段 / registry 39**；默认布局 主循环 19 / QQ 28 / B站 42 /
> 工作 23 / 画画 17（当前角色 19/28/41/23/17）；QQ 事件 4 类 + 兜底；段元数据 `turn`（首次/续接）；
> 场景 25 个（页面只露中文名）；版本 1.14.0 收口，真机细项按 MORNING-2 抽查。
> （P26 工作移除 `memory-digest`，删除 QQ/B站 互通经历段；P44 五布局最前加 `self-who`/`self-unity`）。
> P38 追加 `paint` 子系统：`subsystem:paint`、`genzai-paint`、`data/state/paint-agents`、只按主循环派单；
> §0 表是四系统的历史主表，画画的独立说明见 [SUBSYSTEMS §12](SUBSYSTEMS.md)。
> **P44（2026-12-01）**：主循环/QQ/B站/工作/画画是同一个我的六个面；会话仍分开、权限不合并，
> 但共享身份/角色卡/内心（主循环写）/长时关键记忆/命令/信箱/语言模式；对外不把其他面叫“外人/
> 另一个角色/分身”。提示词第一人称，只有 `self-who` 写“你是{角色名}”。
> **P45（2026-12-02，1.6.0）**：驱动方式改“常驻/热窗口/按需”。主循环一个长回合 + 5 分钟心跳 + 任务台账，不靠 tick prompt；QQ 主人私聊 3 分钟热窗口 + `mode:'steer'` 插话，群聊仍 queue；B站/画画/工作 `off/ondemand/always` 三态；六面提示词九节脊梁（registry 30/111）。§0 表是 P44 的会话创建/生命周期历史表，仍描述“在哪建/什么时候建”；**驱动细节以 P45 内核为准**（`src/subsystems/kernel.js`、`src/subsystems/ondemand.js`、`src/bridge/qq-steer.js`）。
> P14 起：主循环常驻 + 自动交接；P34-R5 起默认 **30 万提醒、35 万强制**（超 5 分钟也强制换段）；工作阶段复用会话；四板块各一段「必读清单」；
> QQ 语言模式直接注入当前模式 + 对象。
> 依据：`src/subsystems/*`、`src/bridge/*`、`src/prompt-*`、`plugins/dsh-genzai-sim-agi/lib/{scheduler,subsystems/*,services/runtime-control}.js`
> 读法：先看 §0 总表，再看你要的那一个子系统；§6 是“自动到手 vs 要调工具”的对照。

## 0. 一句话总表

| | 主循环 `main` | QQ `qq` | B站 `bili` | 工作 `work` |
| --- | --- | --- | --- | --- |
| 会话单位 | **一个角色一个常驻会话** | **一个群/私聊一个会话** | **一个角色一个生物钟会话** | **一条任务一个会话** |
| 工具 key | `subsystem:main` | `group:<群号>` / `private:<QQ>` | `bili` | `subsystem:work:<taskId>` |
| DSH sessionId | `genzai-main-<角色id>`（fresh 时加时间戳） | DSH 生成，映射存 `state.sessions[key]` | `bili-whale-project`（epoch 时带 `-rN`） | `genzai-work-<角色id>-<taskId>` |
| 工作区 | `data/state/main-agents` | `data/state/qq-agents` | `data/state/bili-agents` | 项目根 `_work`（工作子系统工作区；任务目录 `_work/tasks/<代号>/`；开发证据不写这里） |
| 预设 | `genzai-main` | `qq-chat-v2`（可配） | `genzai-bili`（可配） | `genzai-work` / `genzai-work-safe` / `genzai-work-danger`（按风险等级） |
| 模型/强度 | `subsystems.main.model/effort` | `subsystems.qq.model/effort` | `subsystems.bili.model/effort` | `subsystems.work.model/effort`，任务 `command.effort` 可覆盖 |
| 会话令牌 | `principals.json` 的主循环令牌 | `socialV2` 的 `agentToken` | `principals.json` 的 B站令牌 | `principals.json` 的工作令牌 |
| 谁创建 | 宿主 supervisor | 桥接 `ensureSession` | 宿主 scheduler | 宿主 supervisor |
| 何时创建 | 主循环开关打开 | 第一次要唤醒某个群/私聊 | B站开关打开（预创建，等到窗口才叫醒） | 命令进入 `draft/reviewed/planned/...` 后按阶段创建 |
| 生命周期 | 常驻；刷新/换角色才换 | 每群常驻；reset/换角色退休 | 常驻；工作区不匹配时归档重建 | 任务停止/完成即 cancel + archive |

## 1. 会话创建（从开关到第一句提示词）

### 1.1 共同规则（宿主 `sessions.js`）

所有宿主侧会话都走 `ensureSession`。**DSH 0.3.0-rc.4 起 `sessionController.inspect` 已移除，且 `session/create` 的 `sessionId` 是「可复用的空白草稿，或不存在时的新 id」**（rc.4 `dsh-api-session-controller/src/types.ts`：返回值 `sessionId` “may differ from the requested `sessionId`”；`agent.ts claim()` 对已存在且开过回合/已归档/不在工作区的旧会话不复活，改为 `createMinted` 另铸 `session-<uuid>`）。P75-S4-R9 起规则：

1. **存在性探测（只读，不 resume）**：旧宿主有 `inspect` 时沿用（抖动重试 5×300ms）；rc.4 用 `controller.state({ sessionId }, AbortSignal.timeout(1500))`：成功=存在；明确 `session/not-found`=不存在；超时/其它=未知。不再把「inspect 不存在/失败」当作「会话不存在」。
2. **`inherited` 的旧会话**（主循环/画画的恢复、复用）：存在或未知都**绝不 create**——存在则直接复用；未知按复用 best-effort（后续 `selectModel/prompt` 自带 resume）；只有明确 `not-found` 才用旧 id 重建。返回字段诚实：`created:false`；`revived:true` 仅在 DSH 证据确认旧会话存在（或明确 absent 后按旧 id 重建）时；未知是 `reused:true / existence:'unknown'`，`contextSeen` 未知保持 `null`（不能写 false，否则 `bootstrapDecision` 会误 bootstrap）。
3. **新 id（`inherited!==true`）**：正常 `sessionController.create({ sessionId, workspaceId/cwd, agentPreset })`，**必须读取返回值的 `sessionId`**（可能≠请求 id）：新 id 被宿主另铸时采用 `actualId`，之后 rename/selectModel/prompt/状态/日志/审计全用返回 id；只有旧宿主/旧假控制器不返回 id 时才回退假定请求 id。
4. **旧 id 若走到 create 而返回了不同 `actualId`**：视为误铸壳——立即 best-effort `workspaceController.archiveSession({sessionId: actualId})`（只归档本次新建、不删数据），绝不向它 rename/selectModel/prompt/记状态；返回 `{ ok:false, code:'SESSION_CREATE_MISMATCH', orphanSessionId, archived }`，调用方安全失败（不静默丢上下文）。
5. 工作区：按会话 ID → 路径 `realpath` 匹配 `storages/workspace.json`，找到就复用并 rename 标题；没有 canonical 才 `workspaceController.create({path})`。P21 起统一走 `src/subsystems/workspace.js`：canonical 优先，旧 junction 登记迁移后只删登记，标题唯一。`state` 是 junction，路径字符串可能从 `state/...` 变成 `data/state/...`，不能只按字符串判断。**工作区 create/rename 不创建会话，未变。**
6. `selectModel`：主循环/画画/工作/交接经 `resolveSubsystemModel` 都带 `provider+model`，rc.4 无 `inspect` 也照常工作；只给 effort 时旧宿主走 `inspect`，rc.4 走被动读 `controller.projections({sessionId})` 的 `values.modelSelection.lastUsed/next` 兜底。
7. 只有 **新建成功** 才投第一句引导；复用的会话不重复投。投递用 `prompt({mode:'queue'})`；会话还在初始化时 `agent-busy` 会短退避重试 8 次。`prompt` 自带 resume（rc.4 `commands.ts prompt()` → `resolveAgent`），所以复用的旧会话不需要 create 也能被唤醒。

> 历史坑（已由 R9 修正）：旧规则「先 `sessionController.inspect(sessionId)`；已存在就复用，不再 create（DSH 对已有会话 create 会多一个空壳）」在 rc.4 下 inspect 恒失败 → 每次都 create → 主循环每次恢复、画画每次投递各多铸一个只有 4 条启动事件的 `session-<uuid>` 壳（真实会话仍由 prompt 正常唤醒）。见 `docs/cases/2026-12-19-p75-r9-empty-session-create-rc4.md`；取证/复核见仓库外 `_work/P75/s4/R8.md`、`R9.md`。

### 1.2 主循环

```
开关 main.enabled=true
→ supervisor reconcile（5s 一轮）
→ 确保桥接工具通道在跑（home_* 由桥接提供）
→ issuePrincipalToken('main')
→ sessionId = 上次记录的 main 会话 || genzai-main-<角色id>
→ workspace state/main-agents，标题 GENZAI-主循环
→ preset genzai-main，选模型/effort
→ 仅新建时投 buildMainBootstrapPrompt（常驻版）
→ 之后进入 home_subsystem(wait) 常驻
```

- `fresh`（换角色/重置）时，旧的 `main` 会话 cancel + archive，再建带时间戳的新 id。
- 旧会话绑定在别的工作区时，不迁移；当前项目新建一个继续。
- 主循环不常驻重启时，每次 tick 只投紧凑状态，不重投引导。

### 1.3 QQ

```
收到消息/定时触发 → evaluateWakeTrigger
→ deliverPrompt(key) → 每 key 一条串行 prompt 队列
→ ensureSession(key)
   → 已有映射且 DSH 会话在：复用
   → 不在：workspace state/qq-agents（同一 workspace 分组）
   → preset 必须命中 qq-chat-v2；拿不到就**拒绝建会话**（fail-closed，绝不用 DSH 默认 preset）
   → DSH create + follow events + rename（角色名 + 时间）
→ ensureChatModel
→ 投第一条唤醒 prompt（mode:'queue'）
```

- QQ 的“会话令牌”是 socialV2 的 `agentToken`，不是 principals 令牌。
- 群/私聊分别 key；换角色/重置会 retire 所有 QQ 会话，防止旧人格复活。

### 1.4 B站

```
bili.enabled=true
→ 宿主 runtime-control 启动 scheduler
→ sessionId = bili-whale-project（必要时 -rN）
→ workspace state/bili-agents（标题 GENZAI-B站）
→ preset genzai-bili（或配置里的 bili.agentPreset）
→ 启动即 ensureSession 预创建，但**不立刻 prompt**（避免没到窗口烧 token）
→ 每次 scheduler tick（60s）检查窗口；到点才投唤醒
```

- 会话权限每次 tick 校正：`bili.agent.sandbox`（默认 `danger-full-access`）；真正限制靠 `genzai-tool-restrict` 的 `bili` profile（只允许 `bili_cli` + home_* + web，拒绝本地 fs/pwsh 和 qq_*）。
- 旧会话工作区不匹配时：cancel → archive → 同名 id 建新；仍占用则换 `<id>-project-<时间>`。

### 1.5 工作

工作不是常驻会话，而是**一条任务一个会话**：

```
命令状态 draft → 工作审阅（phase=review）
           → reviewed/owner_approved → phase=plan
           → planned → 生成 6 位计划码，phase=code
           → main_approved → 2/1 级先 phase=danger（12 位码），3 级直接 execute
           → running/waiting_approval → execute/waiting
```

- sessionId `genzai-work-<角色id>-<taskId>`；工作区项目根 `_work`；任务目录 `_work/tasks/<代号>/`。
- 预设按等级：1 级 `genzai-work-danger`、2 级 `genzai-work-safe`、3 级 `genzai-work`。
- 每次阶段切换 `startWork`：写前备份到 `_work/tasks/<代号>/backups/<时间>/`；生成计划码/工作区外码；投对应阶段的 prompt；执行阶段把命令改 `running`。
- 任务结束/开关关闭：cancel + archive 该任务会话；命令标 failed（开关关闭时）。

### 1.6 微信（P73；`genzai-wechat`；代码/离线验证到 S9，真机待主人验收）

```
主人手动登录小号微信 4.2.0.53 → 小助手 wechat-helper/（Python 3.12，回环 HTTP，只做手和眼）
→ 桥接微信运行时 tick 轮询会话/消息 → msgId 去重 + 短窗口合并（默认 1500ms 可注入）
→ 三名单（黑名单 → 管理员 → 白名单 → 其余拒绝；群须群白名单）
→ 私聊白名单有消息就醒 / 白名单群被 @、叫名字/别名或引用（自由插话默认关）/ 主循环派单命令
→ 记历史/未读 → 签发会话令牌（wxs_，TTL 24h，state/wechat-tool-tokens.json）
→ ensureSession(key)：workspace state/wechat-agents（canonical），preset genzai-wechat，选模型/effort
→ 首次完整唤醒（buildWechatWakePrompt：角色/记忆/技巧/小抄/新消息快照/令牌/场景）；续接短提示（turn=continue + spine-continue）
→ DSH prompt(mode:'queue')：同一会话串行；回合进行中再来消息排队等下一轮
→ 模型调 wx_reply / wx_send_message 等 wx_* 工具（无本地工具）→ 桥接发送硬闸 → outbox → 小助手 → 审计
→ 回合结束（模型停止调工具/完成/超时/看门狗）→ 下一批消息或继续等
```

| 项 | 内容 |
| --- | --- |
| 会话单位 | 一个角色绑定的小号下，**每个白名单私聊/群一个独立 DSH 会话**（映射 `data/state/wechat-sessions.json`，独立于 QQ 的 `sessions.json`） |
| 会话键 | `wechat:<账号>:private:<对象>` / `wechat:<账号>:group:<群>`（`src/wechat/key.js`，只认完整键；不做旧键/短键兼容） |
| DSH 会话 id | DSH `sessions.create({workspaceId, agentPreset})` 返回的 id，持久化在 `data/state/wechat-sessions.json` 的 `sessions[key]`（不自己拼固定 id；token 桶优先按映射归属，其次按 `agentPreset=genzai-wechat` / id 前缀 `genzai-wechat-` 兜底）；标题 `GENZAI-微信` 或角色名+时间 |
| 工作区 / 预设 | `data/state/wechat-agents`（canonical）/ `genzai-wechat`（可配 `subsystems.wechat.preset`，`genzai-wechat` 是带守卫的默认预设；不回落 DSH 默认 preset） |
| 令牌 | 两套：`wxs_` 会话令牌（MCP `wx_*` → 桥接 `/api/wechat/tool`，只认本会话，绑定账号/会话键/角色；同 key 重签吊销旧令牌）；宿主子系统的角色 principal 令牌（`home_*` 只读/申请；角色级 wechat scope 已限缩 targetKey/记忆 scope，彻底绑定留后续） |
| 谁创建 | 桥接 `src/bridge/wechat/runtime.js` 的 `ensureSession`（宿主 supervisor 只负责开关/对账/派单/页面）；小助手由桥接 `helper-supervisor.js` 按开关/`helper.autoStart`/绑定账号托管 |
| 生命周期 | 会话映射持久；关子系统停唤醒/收发并吊销会话令牌、**会话保留**；重置/换角色或预设指纹变化时退役旧微信会话（`retired` 记录），下次唤醒重建；不删历史归档 |
| 上下文与交接 | `subsystems.wechat.contextBudgetTokens`（默认 300000）提醒、`forceAtTokens`（默认 350000）强制交接、`handoffEnabled` 默认 true；按会话槽位写 `desired.json` 的 `handoffs`（`wechat|<key>` 形态），交接用 `buildLiteHandoff`/`appendContextHandoff`，每次换段记 `context-handoffs-*.jsonl`；续接读取同一槽位的交接要点；同会话二次恢复增量/新会话全套沿用主循环/QQ 规矩；上下文预算当前用事件 usage 累计代理（可能偏保守，真机待验） |
| 主循环派单 | `home_command` 支持 `target:"wechat"`（命令表/回收阈值由 `SUBSYSTEM_IDS` 派生）；宿主 reconcile 看到 target=wechat 的 dispatch → 桥接 `dispatch` → 以 `command` 原因唤醒微信会话 → 模型用 `wx_send_message`（显式白名单 `chatKey`，不允许群发/名单外）发送 → 微信面回写 `target=wechat` 的 `done`/`failed`（只允许自己的命令；同 QQ 规矩）；派单失败/超时如实回写，不自动补发 |
| 限制 | 微信面**无本地工具、无电脑操作、无 Office、无 `qq_*`、不能发文件**；只有工具能发，模型文本不自动发；不主动搭话/不主动私聊；三名单/群触发/分条/限频/敏感与路径拦截是桥接硬闸，不靠提示词自觉；真实 DSH `api.sessions.*`/事件 mux/`selectModel`/双 `NodeApiClient`、真实 helper spawn/信号与真实微信链路**未验**（只用假 DSH + mock 小助手验证） |

## 2. 排队与唤醒

### 2.1 总表

| | 主循环 | QQ | B站 | 工作 |
| --- | --- | --- | --- | --- |
| 主循环 | `home_subsystem(wait)` 常驻 | — | — | — |
| 触发源 | 命令表变化 / 记忆 revision / 内心请求 / 心跳 / 手动 / 计划闹钟 / tick / think | 新消息、@、名字、关键词、提问、拍一拍、指定成员、概率、定时唤醒、主动机会、上线补历史 | 生物钟窗口、命令、轻醒/不看、评论/私信/直播等 tick | 命令状态推进 / 关键节点 / 主循环派单 |
| 去重/防重入 | 2s prompt 去重；命令变化 5s 间隔；常驻 wait 期间只写事件不投 prompt | 正在 turn/排队时进 `pendingWakeReasons`（最多 20）；每 key 串行队列 | `commandPending` 时生物钟让路；`waking` 防重入 | 单任务 runtime；阶段不重复投同一 `task:phase` |
| 频率闸 | 静默时段只压 think/tick；token 额度硬闸 | `maxWakePerMinute`（默认 1）/`maxWakePerHour`（默认 12）；@/拍一拍可绕过间隔但仍受 token 额度 | 每日 token 额度；窗口错过记 missed 不补醒 | 1 级主循环失联 3 分钟自动 gate 暂停 |
| 排队结构 | `subsystems/state.json` 的 `mainWaitingSince/mainWakeAt/mainLastEventAt` + 请求/命令队列 | `promptQueues`（每 key 串行）+ `queued`（DSH 未就绪，最多 50）+ `pendingWakeReasons`（最多 20）+ `outbox` | DSH prompt queue + scheduler 窗口状态 `whale-night.json` | `commands.json` 状态机；supervisor 2s 扫描 |
| 队列可观测 | `GET /api/status` | `GET /api/status` 的 `queues`：prompt/retry/pendingWakeKeys/outbox | `getSchedulerStatus()` | 命令表 + 工作 status |

### 2.2 主循环

- **常驻 wait**：启动引导让模型先读状态，然后 `home_subsystem(action="wait", timeoutMs=300000, afterRevision=...)`；等待期间不消耗 token。
- wait 返回 `request / command / memory / heartbeat / manual / owner-code`；处理完立刻再 wait。
- 需要叫醒主循环时：
  - 如果它正在 wait：只写 `mainWakeAt`，让 wait 返回事件，**不投新 prompt**；
  - 没在 wait：按 reason 投 `buildMainTickPrompt`。
- tick 每 2s 检查：命令签名变化 → `reason=command`；常驻 wait 断开 → `reason=resume`；有活且到了 think/tick 间隔 → `reason=think/tick`。
- `dailyMax` 已废弃；静默只影响主动 think/tick；token 额度耗尽不投新 prompt，但不把主循环置停。

### 2.3 QQ

- 每个 key 一条 `promptQueues` 串行队列，保证 turn 顺序；队列项带 `enqueuedAt`，状态里能看最老等多久。
- DSH 未就绪时进 `queued`（每 key 最多 50，满了丢最旧并提示）；恢复后按顺序投。
- 正在 turn/排队时，新唤醒不投，进 `pendingWakeReasons`（最多 20，按 reason+seq 去重）。
- 合批窗口 `socialV2.wake.batchWindowMs`（默认 8000ms）：窗口内的消息合并成一次唤醒上下文。
- 频率：默认 1 次/分钟、12 次/小时；直接 @/引用/叫到/拍一拍可越过间隔，但仍受每日唤醒次数/额度限制。
- DSH 侧统一 `mode:'queue'`；投递成功后只更新“模型已看到”，不自动清未读（已读要模型调 `qq_mark_read`/`qq_set_wake_config`）。

### 2.4 B站

- scheduler 每 60s tick：命令优先（`commandPending` 时生物钟全部让路）→ token 额度 → 窗口/轻醒/排程。
- 到点 `ensureSession` + `prompt(mode:'queue')`；记录 `fired/wakes`，下一 tick 排下一趟。
- 窗口过了记 `missed`，不补醒；每日 token 额度到顶后所有 prompt 都不投，等第二天/调高额度。
- 主循环派单 `wakeForCommand`：命令期间压住生物钟、私信、动态、直播等循环。

### 2.5 工作

- supervisor 每 2s 扫命令表；同时每 5s reconcile 总开关/派单。
- 同一时刻只跑一个 `runtime.work` 任务（配置有 `maxConcurrent`，当前 runtime 仍是单任务；候选按 `draft → reviewed → owner_approved → planned → main_approved → running` 优先级选一条）。
- 阶段推进靠命令状态变化，不靠额外队列：review→plan→code→danger→execute→waiting_approval。
- `waiting_approval` 不重复投 prompt；主循环 `approve-gate` 回 `running` 才继续。
- 1 级任务主循环失联 >3 分钟 → `main-offline` gate 暂停。

### 2.6 队列/状态文件

| 文件/接口 | 内容 |
| --- | --- |
| `state/subsystems/<角色>/state.json` | 主循环 session、等待标记、最后 prompt/事件、错误、readiness |
| `state/subsystems/<角色>/commands.json` | 命令表（目标/状态/风险/计划/码/备份） |
| `state/subsystems/<角色>/mailbox.json` | 子系统信箱（每收件人最多 5 条 unread；工作排除） |
| `state/subsystems/<角色>/inner-requests.json` | 内心/角色卡更新请求（每发送方最多 5 条 pending） |
| `state/subsystems/<角色>/audit.jsonl` | 审计（无密钥/正文） |
| `GET /api/status` 的 `queues` | QQ prompt/retry 队列深度、最老等待、pendingWakeKeys、outbox |

### 2.7 微信（P73；代码/离线验证到 S9，真机待主人验收）

- **唤醒流程**：桥接 `runtime.tick()`（由桥接定时器驱动）：小助手托管/健康 → outbox → 唤醒看门狗 → 健康/账号绑定 → 轮询 `/v1/chats`、`/v1/chats/:id/messages?since=` → 按 `msgId` 去重、游标持久化（失效则重拉最近窗口靠去重恢复）→ 同一会话短窗口合并（默认 1500ms，可注入）→ 三名单与群触发判定（S1 策略真源）→ 白名单会话才写历史/未读；未允许会话只记计数/审计；群聊未点名消息只限量进该群近期上下文（上限：历史 80 / 未读 50 / 去重 5000，代码常量）→ 需唤醒时 `ensureSession` + 投 prompt。
- **续接与回合**：同一会话绝不并发两个回合；回合进行中收到的新消息排队等下一轮（续接用短提示 `turn=continue` + `spine-continue`，首次完整唤醒 `turn=first`）。回合结束靠模型停止调用工具/完成事件；超时与卡住由看门狗处理；`buildWechatWakePrompt`/`buildWechatContinuation` 复用 registry 40 的 `wechat` 布局/场景（9 节脊梁 + 运行时/事件段）。
- **唤醒原因与场景**：`bootstrap` → `wechat:first`；`command:*`/`dispatch:*` → `wechat:command`；`history` → `wechat:catchup`；`continue*` → `wechat:continue`；其余非空（如被叫/私聊/群触发）→ `wechat:called`（默认闭合）；空原因不映射场景。场景只影响 stage/event 选段，五个场景共用同一 `wechat` 布局（26 段）。
- **状态文件**：`data/state/wechat-runtime.json`（游标、最近处理、自由插话冷却/概率状态等）；`data/state/wechat-sessions.json`（key→sessionId/角色/预设指纹）；`data/state/wechat-tool-tokens.json`（`wxs_` 会话令牌）；`data/state/wechat-moments.json`（朋友圈每日计数/未知锁）；`data/wechat/`（helper 运行态/媒体/outbox/审计/ASR 缓存，真机运行才创建）。全部不进 git；令牌/正文不进日志。
- **上下文交接**：到 `subsystems.wechat.contextBudgetTokens`（默认 300000）提醒写交接，到 `forceAtTokens`（默认 350000）强制交接；槽位按会话 key（`wechat|<key>`），由 `subsystems.handoff` 写 `desired.json` 的 `handoffs`；先建新会话再归档旧会话，旧会话记 `retired` 不删历史；交接日志在 `context-handoffs-*.jsonl`。预设/模型指纹变化或换绑角色时退役旧微信会话，下次唤醒重建。
- **主循环派单**：`home_command(create, target="wechat")` → 宿主 `reconcile` 看到 dispatch → 调桥接派单入口 → 以 `command:<id>` 原因唤醒对应微信会话 → 模型用 `wx_send_message` 发到白名单会话 → 回写 `target=wechat` 的 `done`/`failed`（同 QQ 规矩）。不主动找人搭话；派单目标必须是白名单会话，否则 `WECHAT_NOT_WHITELISTED`。
- **关闭/限制**：关 `subsystems.wechat.enabled` 停轮询、不唤醒、吊销全部微信会话令牌，**会话保留**；小助手崩了不连带 QQ/桥接。微信面没有本地工具/电脑操作/Office/`qq_*`，只 `wx_*` + 受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`；模型文本不会自动发出。真实微信链路、真实 DSH API/事件 mux/模型选择/GUI、真实 helper spawn/信号、真实历史/媒体/朋友圈读取**未真机验收**（用假 DSH + mock 小助手验证）；详见 [`WECHAT.md`](WECHAT.md) §13。

## 3. 提示词从哪来（五层）

### 3.1 第一层：DSH 系统预设

- 每个子系统会话创建时挂 `agentPreset`：主循环 `genzai-main`、QQ `qq-chat-v2`、B站 `genzai-bili`、工作按等级。
- 预设本身包含角色行为规范、工具 schema、平台约束；这是**始终在场**的底座。
- 「系统预设」页的小节覆盖（P4）会作为覆盖块追加，不改仓库原文。

### 3.2 第二层：注入层（`prompt-modules.json` v4）

- 每个板块一份 `layout`（顺序+启用），段类型 `module/dynamic/custom`。
- 五板块默认启用段数：主循环 16、QQ 25、B站 38、工作 19、画画 12；QQ/B站/工作 都不再含 `token-usage`。
- 全局段（身份/安全/工具/指针/来源/管理员/记忆规则）+ `global-style` 仍五板块共用；
  **P8 起 QQ 布局不内联这 7 条全局段**（边界/来源/管理员并入 `qq-boundary`/预设）；
  **P10 起 B站 布局撤出 9 个全局段**（identity/safety/tool-protocol/pointer-address/
  source/admin/memory-rules/token-usage/global-style），并入预设 + `bili-boundary`/
  `bili-materials`/`bili-tools`；
  **P11 起工作布局撤出 9 个全局段**，并入 3 个预设 + `work-framework`/`work-boundary`/
  `work-token`；`global-style` 退役。
- **P5R-R1 起**：全局段默认共享 `body`，可按板块写 `segments[id].byPlatform[板块]` 独立覆盖；
  解析顺序 板块 → 共享 → 我的默认 → 出厂；变量面板显示 `{{owner}}` 等当前值。
- P6 起按 [PROMPT-TYPES](PROMPT-TYPES.md) 分类型：五板块已清零 `{{text}}`（长动态→工具/回读）；
  `{{text}}` 只作旧模板兼容。模块段正文直接进提示词；P8 起 QQ 不再有固定指针跳过。
- 事件段声明 `events`（B站 轻醒/私信/评论区/直播/动态/攻击/搭话；QQ reason）：
  传 event 时具体匹配优先，没有匹配才用 `*` 兜底；不传 event 保持旧行为。
- 预览与运行时共用同一份 `planFor` ids；预览 parts 带真实分段文本（令牌/验证码打码）。

### 3.3 第三层：运行时 providers

同一段 id 在不同时刻的内容由 builder 提供；例如：

- 主循环：时间、角色名/主人、开关、令牌、命令摘要、记忆 revision、内心摘要、由头。
- QQ：时间、`qq-head` 身份/场景、`qq-status` 状态、令牌、初始提示词、对齐/B站记忆回读、7 个 reason。
- B站：生物钟头、时间、令牌、人设/自我/管理员/对齐/QQ 记忆/记忆摘要、命令表、额度、沉默模式、工作流、日记。
- 工作：任务（id/代号/effort/级别/状态/风险/目标/约束）、计划+文件+命令+验证+回滚、目录/允许根/备份/上限、6 位码/12 位码、阶段 `nowText`（仅 execute/danger）。

### 3.4 第四层：DSH 会话历史

- 每个 DSH 会话保留之前 turn 的对话；模型天然能看到本会话历史。
- 但**不是每轮都重新内联**：QQ 的“本次消息快照”是单独段；更早历史要工具补读。
- 所以“提示词里有什么” ≠ “模型上下文中有什么”；DSH 历史是隐式上下文，注入层是显式重述。

### 3.5 第五层：工具结果

- 角色卡、内心、长时/关键记忆、技巧正文、语言模式正文、群成员、B站视频/评论、工作文件内容，默认**不在提示词**，要模型调工具才进上下文。
- 工具结果进入的是 DSH 会话历史，不会写回注入层。

## 4. 子系统逐项（历史：当时四个；P38 加「画画」后为五个，画画见 §12）

### 4.1 主循环

**每轮自动到手（bootstrap）**

- 时间；`main-head` 一句身份；令牌；`main-framework` 项目框架；`main-tools` 工具速查；`main-pointer` 紧凑读取顺序；`main-bootstrap-steps` 第一次启动；`main-expression` 内心与规划；`main-boundary` 安全与边界。
- P7 起主循环不再内联全局七段（身份/安全/工具协议/指针地址/来源/管理员/记忆规则）；安全/框架/工具/表达已在主循环自己的段里。

**每次醒来自动到手（tick）**

- 时间；`main-head` 一句身份；令牌；`main-tick-head` 醒来原因；`main-status` 状态；`main-tick-steps` 精简提醒（含框架/工具回读指针）；`main-expression` 内心与规划；`main-boundary` 安全与边界。
- 不再内联 `main-framework`/`main-tools`；需要时 `home_prompt(read, id="main-framework" / "main-tools")`。
- 状态块含：活跃命令数/状态分布、记忆有/无更新、内心一句话（≤80 字）、本次由头（≤60 字）；不再回读全文。

**要工具读**

- 完整角色卡 `home_character_card`；内心/规划 `home_inner_state`；四层记忆 `home_memory_deep`；技巧 `home_skill`；命令表 `home_command(list)`；子系统状态 `home_subsystem(status)`；信箱 `home_mailbox`；可读规则 `home_prompt(read)`。

**能写**

- 内心/规划、角色卡（直接写）；命令（create/update/approve/cancel/ask）；子系统 start/stop；信箱；记忆写入；技巧草稿/提权提议。

**不能**

- 不能发 QQ、不能跑 B站 CLI、不能读写本地文件；没有 `qq.send`。

### 4.2 QQ

**每轮自动到手（P14-R4 起 23 段）**

- 公共：时间；QQ 身份（角色/主人/昵称/QQ 号/群聊或私聊）；场景补充；令牌；资料地址；状态（未读/最近/唤醒/群聊条件行）。
- P14-R4：`qq-checklist`（语言模式/先读再回/收尾判断三条）+ `qq-language-mode`
  （当前模式 + 对象；群聊=外人、私聊=主人；正文仍按需 `home_language_mode` 读）。
- 首轮额外：QQ 框架；40 个 QQ 工具速查；这次醒来怎么做；QQ 表达；QQ 边界。
- 黑话：用 `home_skill` 的 `qq-slang` 文本技巧自记（按群分段、标已确认/待确认）；`qq_slang_submit` 只做提交审核，`qq_slang_query` 已从默认工具面隐藏。
- 事件：初始提示词（仅 bootstrap）；7 个醒来原因；唤醒尾巴兜底。
- 提醒：时间/身份/令牌/回合提醒正文，不再重发安全/工具协议/管理员。
- 投递时额外追加：群黑话表（`withSlangContext`）、群成员身份对齐（`withAlignmentContext`）。
- 快照是“最近一窗”；更早未读折叠，不逐条回。
- 不再有固定规则指针/决策树/沉睡前/语音状态/记忆摘要等独立段；这些内容并入框架/步骤/表达/边界/状态或工具。

**要工具读**

- 完整历史/详情：`qq_get_context_snapshot`（partial 用 afterSeq）、`qq_get_message_detail`、`qq_get_forward_msg`、`qq_get_message_images`；群成员；收藏表情；黑话；语言模式正文 `home_language_mode`；角色卡/内心/技巧/记忆 `home_*`；框架/工具/对齐/B站记忆 `home_prompt`。
- 消息里的图片/表情：唤醒只给提示，要看图需 `qq_get_message_images`；自己的形象用 `qq_get_self_image`。

**能写/发**

- QQ 发送/引用/连发/语音/表情/拍一拍；改内心/角色卡走 request；记忆写入；信箱；命令只回写自己 `running` 命令的 result/state。

**不能**

- 没有本地工具；不能跑 `bili_cli`（守卫显式拒绝）。

### 4.3 B站

**每轮自动到手（唤醒，P25 起 39 段布局里的 26 段）**

- 时间；生物钟头（窗口）；令牌；B站 自我锚点；`bili-checklist`（命令优先/只走 bili_cli/语言模式三条）；
  管理员；B站 边界；B站 工具；资料地址簿；
  语言模式（当前模式 + 外人）；身份对齐；QQ→B站 记忆；记忆摘要；主编排回读；命令表指针；
  B站 框架；状态（额度/间隔/best 档位/动态字数）；启动测试提示；沉默逛；冷落提示；
  这次醒来怎么做（10 步）；分享方式；攻击待审；评论扫描；日记推送。
- 旧 `bili-workflow`(2637)、`bili-rules`、`bili-persona`、`bili-activity`、`bili-tail`、
  `bili-quota`/`bili-bestslot`/`bili-ta-progress`（后 3 个并入 `bili-status`）已退役。

**命令模式自动到手**

- 时间；令牌；自我/管理员；边界；工具；资料；语言模式；主循环命令（id/状态/风险/目标摘要）；
  指定内容（有 BV/链接时）；命令执行指引。

**要工具读/做**

- B站实际操作一律 `bili_cli`（45 个命令）：deps/selftest/feed/debrief/watch-video/video/
  subtitles/search/comment/danmaku/dm/daily/share-dynamic/gamefeed/score/fav/diary/quota/
  fish-guard/attack/notify 等；完整参数 `bili_cli(command="help")`。
- 角色卡/内心/技巧/记忆走 `home_*`；可读规则 `home_prompt`；语言模式正文 `home_language_mode`。
- 视频/评论/动态/私信/直播内容不是自动全量注入，靠 CLI/工具看。

**能写**

- `home_command(update/ask)` 回写自己命令；内心/角色卡 request；记忆写入；信箱；`home_subsystem` 请求。

**不能**

- 不能发 QQ；没有本地 fs/pwsh；web 可用但走主服务 `mcp__genzai__web_search` / `web_fetch`。

### 4.4 工作

**每轮自动到手（P14-R4 起 17 段）**

- 时间；工作头；`work-checklist`（先审阅/码只在 code-danger/回写/备份验证四条）；
  令牌（含 `home_token` 一句）；`work-framework`（生命周期/阶段/工具分级/读取）；
  `work-boundary`（不发 QQ/B站、不改内心/角色卡、记忆克制、不碰 config/state/.dsh）；
  `work-task`（id/代号/effort/等级/状态/风险/目标/约束）；`work-plan`（计划/文件/命令/验证/回滚）；
  `work-dirs`（任务目录/共享工作区/允许根/备份/上限）；6 位计划码（code）；12 位工作区外码（danger）；
  `work-writeback`（review/running/done/failed/gate）；本阶段动作（`work-now` 或 4 个 `work-now-*`）。
- 审阅/计划阶段只给对应写回指令；code/danger 阶段只让把码告诉主人；waiting_approval 只让等。
- 不再内联 9 个全局段（身份/安全/工具/指针/来源/管理员/记忆/token-usage/global-style）。

**要工具读/做**

- 工作区内文件：本地 `read/write/edit/glob/grep/pwsh`（3 级/1 级）或 `home_work_fs`（2 级工作区外、危险码放行后）。
- 命令表 `home_command`；内心/角色卡 request；记忆 `home_memory_deep`。
- 工作区外文件：1/2 级需 12 位危险码，2 级用 `home_work_fs`，1 级本地工具 + 关键节点 gate。

**能写**

- 任务文件/命令（按等级）；命令状态/结果；内心/角色卡 request；记忆；无信箱；无 QQ/B站/网络。

**不能**

- 不能发 QQ、不能 `bili_cli`、不能 web（R2 由总控执行批准命令）；2 级 safe 没有本地工具。

## 5. 自动到手 vs 要调工具（速查）

| 信息 | 主循环 | QQ | B站 | 工作 |
| --- | --- | --- | --- | --- |
| 当前时间 | 自动 | 自动 | 自动 | 自动 |
| 开关状态 | 自动 | 部分（平台状态） | 部分 | 自动（任务） |
| 角色卡正文 | 工具 | 工具 | 工具 | 工具 |
| 内心/规划 | 摘要自动，正文工具 | 工具 | 工具 | 工具 |
| 记忆正文 | 工具（revision 自动） | 工具 | 工具/摘要 | 工具 |
| 技巧索引 | 工具 | 工具 | 工具 | 工具 |
| 语言模式正文 | 不适用 | 工具 | 工具 | 不适用 |
| 群消息 | 不适用 | 快照自动，详情工具 | — | — |
| 群成员/黑话/对齐 | 不适用 | 黑话+对齐自动，成员工具 | 对齐自动 | — |
| 命令表 | 摘要自动，详情工具 | 自己命令可回写 | 自己命令可回写 | 任务单自动 |
| B站视频/评论 | — | — | 工具（bili_cli） | — |
| 工作文件内容 | 工具 | — | — | 文件清单自动，内容工具 |
| 令牌 | 自动 | 自动 | 自动 | 自动 |
| 验证码/危险码 | 工具/事件 | — | — | 自动（对应阶段） |
| 审批状态 | 自动（命令摘要） | — | — | 自动（阶段） |

## 6. 容易误解的点

1. **DSH 会话历史 ≠ 注入层**：历史一直有；注入层是每轮显式重述/补充，不能拿“历史里说过”当“提示词里一定有”。
2. **预设 ≠ 注入层**：预设是 DSH agent 的底座；注入层是可编辑的段落；系统预设页改的是预设本体覆盖块。
3. **P8 起 QQ 不再固定指针模式**：23 段按布局注入；角色卡/记忆/技巧正文仍用 `home_*` 按需读。
4. **动态段**：P6 起类型 4/5 不再写 `{{text}}`；QQ 已改为短值模板 / 工具指针 / 运行时回读。旧 `{{text}}` 只兼容老自定义。
5. **工作并发**：配置有 `maxConcurrent`，当前 supervisor 仍是单任务 runtime；不要假设能并行多条。
6. **QQ/微信无本地工具、B站无本地 fs/pwsh、工作无 QQ/B站/web**：这些是守卫和 preset 双层限制，不是提示词建议。微信面（P73）只允许 `wx_*` + 受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`，没有本地执行/电脑操作/Office/`qq_*`；只有 `wx_*` 工具能发消息。
7. **主循环不直接执行**：所有 QQ/微信/B站/文件动作都通过命令表 + 对应子系统（微信派单 `home_command(target="wechat")`）。
8. **微信默认关、真机未验**：微信子系统默认关闭；三个名单/群触发/分条限频/受控媒体都是代码硬闸。真实微信 4.2.0.53、真实小助手与真实 DSH 页面/重启恢复尚未真机验收，不称通过；详见 `docs/WECHAT.md` §13。
8. **唤醒预算**：QQ 默认 12000 字（最低 4000），超了先裁低优先级段；B站/主循环也有各自预算/额度。

## 7. 附录：五板块默认段清单

> 编号 = **当时**的 layout 位置；下表是 P11 收口时的历史快照。
> 当前是 **主循环 16 / QQ 25 / B站 38 / 工作 19 / 画画 12**（registry 28，工作去 `memory-digest`、删 QQ/B站 互通经历段），
> 以 [PROMPT-TYPES](PROMPT-TYPES.md) 为准；下表不再逐行改号，避免历史对照失真。

### 主循环（历史 12 段；P7-R5 框架/工具格式）

| # | id | 标题 | 类型 | 阶段 | 指针模式 |
| --- | --- | --- | --- | --- | --- |
| 01 | `main-time` | 现在时间 | dynamic | bootstrap,tick | — |
| 02 | `main-head` | 主循环身份 | module | bootstrap,tick | — |
| 03 | `main-token` | 会话令牌 | dynamic | bootstrap,tick | — |
| 04 | `main-framework` | 项目框架 | module | bootstrap | — |
| 05 | `main-tools` | 主循环工具速查 | module | bootstrap | — |
| 06 | `main-pointer` | 思维循环 | dynamic | bootstrap | — |
| 07 | `main-tick-head` | 醒来原因 | dynamic | tick | — |
| 08 | `main-status` | 状态 | dynamic | tick | — |
| 09 | `main-bootstrap-steps` | 第一次启动 | module | bootstrap | — |
| 10 | `main-tick-steps` | 这次醒来怎么做 | module | tick | — |
| 11 | `main-expression` | 内心与规划 | module | tick | — |
| 12 | `main-boundary` | 安全与边界 | module | 全部 | — |

### QQ（历史：P8-R5 23 段；下表为历史 56 段，已不作准）

> P8-R3 起 QQ 布局以 [PROMPT-SPEC](PROMPT-SPEC.md) / [PROMPT-TYPES](PROMPT-TYPES.md) 为准；
> 旧 `qq-rules-pointer` 与 13 个代讲段已退役，不再进入布局；P26 起 `qq-bili-memory` 也已退役。

| # | id | 标题 | 类型 | 阶段 | 指针模式 |
| --- | --- | --- | --- | --- | --- |
| 01 | `qq-time` | 现在时间 | dynamic | wake,reminder | — |
| 02 | `identity` | 身份锚点 | module | 全部 | — |
| 03 | `safety` | 安全规则 | module | 全部 | — |
| 04 | `tool-protocol` | 工具协议 | module | 全部 | — |
| 05 | `pointer-address` | 指针地址 | module | 全部 | — |
| 06 | `source` | 来源判断 | module | 全部 | — |
| 07 | `admin` | 管理员 | module | 全部 | — |
| 08 | `memory-rules` | 记忆规则 | module | 全部 | — |
| 09 | `qq-role` | 角色指针 | dynamic | wake,reminder | — |
| 10 | `qq-identity` | 我的 QQ 身份 | dynamic | wake,reminder | — |
| 11 | `qq-conversation` | 会话身份 | dynamic | wake,reminder | — |
| 12 | `qq-provenance` | 来源判断（短） | dynamic | wake | — |
| 13 | `qq-admin` | 管理员（温柔模式） | dynamic | wake,reminder | — |
| 14 | `qq-bili-memory` | B站 记忆 | dynamic | wake | — |
| 15 | `qq-memory-card` | 记忆摘要 | dynamic | wake | — |
| 16 | `qq-voice` | 语音状态 | dynamic | wake | — |
| 17 | `qq-token` | 会话令牌 | dynamic | wake,reminder | — |
| 18 | `qq-initial-prompt` | 初始提示词 | dynamic | wake | — |
| 19 | `qq-inner` | 内心摘要 | dynamic | wake | — |
| 20 | `qq-skills` | 技巧索引 | dynamic | wake | — |
| 21 | `qq-alignment` | 身份对齐 | dynamic | wake | — |
| 22 | `qq-slang` | 群黑话 | dynamic | wake | — |
| 23 | `global-style` | 通用语气 | module | 全部 | — |
| 24 | `qq-rules-pointer` | 规则指针 | module | wake | — |
| 25 | `qq-language-mode` | 语言模式 | dynamic | wake,reminder | — |
| 26 | `qq-reminder` | 回合提醒 | module | reminder | — |
| 27 | `qq-decision-tree` | 等待/收尾决策树 | module | wake | 跳过（规则指针代讲） |
| 28 | `qq-send-limit` | 发送上限 | module | wake | 跳过（规则指针代讲） |
| 29 | `qq-scene` | QQ 场景 | module | wake | 跳过（规则指针代讲） |
| 30 | `anti-ai` | 反 AI 味 | module | wake | 跳过（规则指针代讲） |
| 31 | `proactive` | 主动与潜水 | module | wake | 跳过（规则指针代讲） |
| 32 | `qq-closure` | 收尾判断 | dynamic | wake | 跳过（规则指针代讲） |
| 33 | `closure` | 收尾补充 | module | wake | 跳过（规则指针代讲） |
| 34 | `qq-sticker` | 表情策略 | dynamic | wake | 跳过（规则指针代讲） |
| 35 | `sticker` | 表情补充 | module | wake | 跳过（规则指针代讲） |
| 36 | `qq-sticker-match` | 表情匹配 | dynamic | wake | 跳过（规则指针代讲） |
| 37 | `qq-reply-timing` | 首回复节奏 | dynamic | wake | 跳过（规则指针代讲） |
| 38 | `qq-token-guard` | Token 防爆破 | dynamic | wake | 跳过（规则指针代讲） |
| 39 | `qq-presleep` | 沉睡前等待 | dynamic | wake | 跳过（规则指针代讲） |
| 40 | `qq-status` | 此刻状态 | dynamic | wake | — |
| 41 | `qq-wake-config` | 当前唤醒 | dynamic | wake | — |
| 42 | `qq-memory-status` | 记忆状态 | dynamic | wake | — |
| 43 | `qq-participation` | 参与度 | dynamic | wake | — |
| 44 | `qq-fishguard` | 鱼群保护 | dynamic | wake | — |
| 45 | `qq-snapshot` | 消息快照 | dynamic | wake | — |
| 46 | `qq-folded` | 折叠提示 | dynamic | wake | — |
| 47 | `qq-history-note` | 历史补看提示 | dynamic | wake | — |
| 48 | `qq-wake-tail` | 唤醒尾巴 | dynamic | wake | — |

### B站（历史 36 段；P10-R3 起，registry 17；当前 37/19）

> P26 起 `bili-qq-memory` / `memory-digest` 不再在 B站布局；`bili-materials` 的旧地址已修。

| # | id | 标题 | 类型 | 阶段 |
| --- | --- | --- | --- | --- |
| 01 | `bili-time` | 现在时间 | 4 短值 | 全部 |
| 02 | `bili-wake-head` | 醒来头 | 3 模板 | wake |
| 03 | `bili-token` | 会话令牌 | 4 短值 | 全部 |
| 04 | `bili-self` | B站 自我锚点 | 4 短值 | 全部 |
| 05 | `bili-admin` | 管理员 | 4 短值 | 全部 |
| 06 | `bili-boundary` | B站 边界 | 1 全文 | 全部 |
| 07 | `bili-tools` | B站 工具 | 1 全文 | 全部 |
| 08 | `bili-materials` | 资料按需读 | 2 地址簿 | 全部 |
| 09 | `bili-language-mode` | 语言模式 | 5 工具 | 全部 |
| 10 | `bili-alignment` | 身份对齐 | 5 回读 | wake,event |
| 11 | `bili-qq-memory` | QQ→B站 记忆 | 5 回读 | wake,event |
| 12 | `memory-digest` | 记忆摘要 | 3 模板 | wake,event,command |
| 13 | `bili-orchestrator` | 主编排块 | 5 回读 | wake,event |
| 14 | `bili-command-table` | 命令表 | 5 工具 | wake,event |
| 15 | `bili-framework` | B站 框架 | 1 全文 | wake |
| 16 | `bili-status` | 状态 | 3 模板 | wake |
| 17 | `bili-selftest` | 启动测试提示 | 3 模板 | wake |
| 18 | `bili-silent-mode` | 沉默逛 | 3 模板 | wake |
| 19 | `bili-silence` | 冷落提示 | 4 短值 | wake |
| 20 | `bili-steps` | 这次醒来怎么做 | 1 全文 | wake |
| 21 | `bili-share-via` | 分享方式 | 3 模板 | wake |
| 22 | `bili-attack` | 攻击待审 | 1 全文 | wake |
| 23 | `bili-comment-digest` | 评论扫描 | 1 全文 | wake |
| 24 | `bili-diary-push` | 日记推送 | 3 模板 | wake |
| 25 | `bili-event-skip-slot` | 轻醒（短） | 3 模板 | event |
| 26 | `bili-event-skip-night` | 轻醒（整晚） | 3 模板 | event |
| 27 | `bili-event-dm` | 私信事件 | 3 模板 | event |
| 28 | `bili-event-listen` | 评论区事件 | 3 模板 | event |
| 29 | `bili-event-live` | 直播间事件 | 3 模板 | event |
| 30 | `bili-event-dynamic-slot` | 动态提醒（到点） | 3 模板 | event |
| 31 | `bili-event-dynamic-catchup` | 动态提醒（补发） | 3 模板 | event |
| 32 | `bili-event-attack` | 攻击待审提醒 | 3 模板 | event |
| 33 | `bili-event-ta` | 搭话催进度 | 3 模板 | event |
| 34 | `bili-command-prompt` | 主循环命令 | 5 工具 | command |
| 35 | `bili-command-content` | 指定内容 | 3 模板 | command |
| 36 | `bili-command-guide` | 命令执行指引 | 1 全文 | command |

### 工作（历史 16 段；P11-R3 起，registry 18；当前 17/19）

| # | id | 标题 | 类型 | 阶段 |
| --- | --- | --- | --- | --- |
| 01 | `work-time` | 现在时间 | 4 短值 | 全部 |
| 02 | `work-head` | 工作子系统头 | 3 模板 | 全部 |
| 03 | `work-token` | 会话令牌 | 4 短值 | 全部 |
| 04 | `work-framework` | 工作框架 | 1 全文 | 全部 |
| 05 | `work-boundary` | 工作边界 | 1 全文 | 全部 |
| 06 | `work-task` | 任务单 | 3 模板 | 全部 |
| 07 | `work-plan` | 计划 | 3 模板 | 全部 |
| 08 | `work-dirs` | 任务目录 | 3 模板 | 全部 |
| 09 | `work-code` | 验证码 | 4 短值 | code |
| 10 | `work-outside-code` | 工作区外码 | 4 短值 | danger |
| 11 | `work-writeback` | 怎么回写 | 1 全文 | 全部 |
| 12 | `work-now` | 现在做什么（危险/执行） | 3 模板 | danger/execute |
| 13 | `work-now-review` | 现在做什么（审阅） | 1 全文 | review |
| 14 | `work-now-plan` | 现在做什么（计划） | 1 全文 | plan |
| 15 | `work-now-code` | 现在做什么（验证码） | 1 全文 | code |
| 16 | `work-now-waiting` | 现在做什么（等关键节点） | 1 全文 | waiting_approval |

> 9 个全局段从工作布局撤出；17 个工作段 + `global-style` 退役；定义/覆盖保留。
