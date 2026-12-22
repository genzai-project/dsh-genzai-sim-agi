# 能力地图（CAPABILITY-MAP）

> 做新能力/新页面/新工具前先读本表；已有的先扩展，不重造。
> 本表是手写人话，不是生成物；门禁只查漏登记，不查文风。
> 数字/版本不写这里，看 `PROJECT-STATE.md`（内部资料，不随公开仓库提供）。

## 怎么用

1. 先按下面的域找；每域一张小表：入口页面 / 工具 / 配置真源 / 数据位置 / 代表门禁 / 已知缺口 / P62 复用它做什么。
2. 已有工具够用就扩展它；不够再先改 `src/tool-scope.js` 登记，再注册（规矩见 [`TOOL-NAMING.md`](TOOL-NAMING.md)）。
3. 新页面/新工具必须在本表登记；`scripts/test-capability-map.mjs` 会红。
4. 缺口看「已知缺口」；标「未验」的是没真机/没外部服务的，不写「通过」。
5. 路径都相对仓库根；`data/` 位置只由 `src/data-home.js` 解析，不要在别处拼。

## 1. 七子系统

> 角色之家四页（这里不单独成域）：角色卡（`characters`，`plugins/dsh-genzai-sim-agi/src-ui/13-characters.js`）、内心活动（`inner`，`plugins/dsh-genzai-sim-agi/src-ui/08-inner.js`）、技巧（`skills`，`plugins/dsh-genzai-sim-agi/src-ui/13b-skills.js`）、记忆（`memory`，见下「记忆」域）。
>
> 共享前端原语在 `plugins/dsh-genzai-sim-agi/src-ui/03-primitives.js`：**`ConfirmModal` + `askConfirm()`**（P62-R6，Promise<boolean>，Esc/焦点圈定/危险态）已收口角色卡页与提示词注入卡的 20 处原生 `confirm()`；其余页面约 37 处仍用原生 `confirm()`，随改随迁，不单独排期。

### 主循环

| 项 | 内容 |
| --- | --- |
| 入口页面 | 开关页（`overview`，`plugins/dsh-genzai-sim-agi/src-ui/07-overview.js`）；诊断页（`diag`，`plugins/dsh-genzai-sim-agi/src-ui/12-tabs-memory.js` 的 `DiagnosticsTab`）；控制台聊天（`plugins/dsh-genzai-sim-agi/src-ui/11c-console-chat.js`）；顶栏看护（`plugins/dsh-genzai-sim-agi/src-ui/07a-health-banner.js`） |
| 工具 | `home_subsystem`、`home_command`、`home_mailbox`、`home_console_say`、`home_prompt`、`home_token`、`home_inner_state`、`home_character_card`、`home_memory_deep`、`home_memory_access`、`home_skill`（全名加 `mcp__genzai__` 前缀） |
| 配置真源 | `src/config-defaults.js` 的 `kernel.*` / `subsystems.main.*`（含 P63-R9 的 `subsystems.main.heartbeatBackoff.{enabled,maxMs}`）加 `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js`；角色覆盖在 `data/characters/<id>/prompt-modules.json` |
| 数据位置 | `data/state/`（会话/唤醒/日志）、`data/characters/<id>/memory-v2/`、`data/characters/<id>/prompt-modules.json`、`data/characters/<id>/subsystems/state.json`（`mainEnergyMode` / `mainEnergySince`）、`data/characters/<id>/subsystems/self-work.json` + `self-work-log.jsonl`（P62-R12 自选任务队列/审计）、`data/state/self-work-active.json`（自选回合标记）、`data/characters/<id>/subsystems/intent.json`（P63-R4 自主意图：当天一件 + 最近 7 天 history）、`data/state/intent-active.json`（意图回合标记） |
| 代表门禁 | `scripts/test-main-online.mjs`、`scripts/test-main-energy.mjs`、`scripts/test-heartbeat-backoff.mjs`、`scripts/test-self-work.mjs`、`scripts/test-intent.mjs`、`scripts/test-wait-metrics.mjs`、`scripts/test-handoff-board.mjs`、`scripts/test-main-spine.mjs` |
| 已知缺口 | 额度到顶只「不投新 prompt」；**同会话二次交接已做增量（P63-R10：只补 ≤260 字要点，新会话/换段仍全套；真机待 R12 核实）**；睡眠只停主动唤醒，不自带「到点自己醒」（由 tick/心跳/计划闹钟驱动）；自选任务 / 自主意图都默认关、真机未开；**心跳退避默认开、最长 2 小时（P63-R9 已接线，真机节奏要 R12 重启后核实，长档位靠纯逻辑测试钉住）** |
| P62 复用它做什么 | R8–R9 把主动回忆注入主循环；R11 给 `home_subsystem` 加 `sleep`/`wake` 动作（只停 tick/think/heartbeat/recall/self，主人消息/命令/请求/信箱仍醒）、主循环 tick/续接/首启带一行 `energyLine`（今日主循环/总额/峰谷/睡醒，≤120 字），100% 闸不重写；**R12 加自选任务**：`home_subsystem(action="self-task")` 排/收（复用 `changes`，没有新工具名），`mainPump` 2 秒节拍到点用 `self` 理由唤醒（睡着只记 `self-work-deferred-sleep`），自选回合宿主 guard 只放行 `home_memory_deep`/`home_inner_state`/`home_console_say`/`home_command(target=paint)`/`home_subsystem(wait|self-task|sleep|wake)`，`reportHour` 后把上一夜日志汇总成一条早报（控制台 + 手机）；**R13 开关页小卡**（只读摘要 + 开关，不新建页） |
| P63-R4–R6 加自主意图 | **每天最多 1 件「今天想做的小事」**：默认关；`home_subsystem(action="intent", intentAction="today|propose|accept|decline|done", text=...)`（没有新工具名；当时工具代际仍 7），`intent-config` 只写 `subsystems.main.intent.enabled`；`mainPump` 2 秒节拍到点用 `intent` 理由唤醒（`WAKE_REASONS`/主动集合里，睡着/额度闸不 wake），提示词旁路追加 ≤300 字「只提议、不直接做」，不新增 registry 段；`intent` 回合宿主 guard 只放行 `home_subsystem(intent|wait)` + `home_inner_state(read)`（`data/state/intent-active.json`，TTL 10 分钟 + 续期）；提案写入后控制台只播一条「今天想做：…（等你点头）」并扇给已配对手机（离线只留控制台，不重试、不进 QQ）；开关页一张只读小卡（与自选任务行同宽同间距，不新建页面/导航） |
| P63-R9 加心跳闲置退避 | **闲得越久心跳越慢、主人一说话回基准（默认 5m；本角色 R12 设为 15m）**：默认开；纯逻辑 `src/subsystems/heartbeat-backoff.js`（`heartbeatBackoff({baseMs,idleMs,maxMs,enabled})`：`<1h→基准`、`1–3h→15m`、`3–12h→30m`、`12–24h→60m`、`≥24h→min(120m,maxMs)`，永远 ≥ 基准且 ≤ max(基准,maxMs)，坏基准回 5 分钟）；`supervisor.characterHeartbeatMs` 先算旧优先级基准再过退避，闲置起点 = `runtime.main.lastOwnerAt`（只由 `OWNER_WAKE_REASONS`/`deliverConsole` 推进，从没记过用 `startedAt`）；`mainStatus`/`consoleState` 多 5 个只读字段（`heartbeatBaseMs`/`heartbeatEffectiveMs`/`heartbeatIdleMs`/`heartbeatBackoffEnabled`/`heartbeatBackoffMaxMs`，旧 `heartbeatMs` = 退避后），开关页心跳格显示「已退避 N 分钟（闲置 X 没说话）」；参数中心一组「主循环 · 心跳退避」；睡眠时心跳仍被拦，不因退避提前醒 |
| P63-R10 交接增量（F-C2） | **同会话第二次恢复只补要点，不重放全套交接**：`src/subsystems/handoff.js` 新 `handoffInjectionPlan`（`lastHandoffAt === handoff.at` 且 `mainBootstrapped === 当前 sessionId` → `incremental`，否则 `full`）、`compactHandoffSummary`、`renderHandoffIncrementalBlock`（≤260 字：不重放全文 + 在做什么/卡在哪/下一步 + 「没活就 wait」）；`supervisor.handoffBlocksFor` 同时喂 `kernelResumePromptFor`（恢复/act）与 `startMain` 的恢复旧会话分支；`buildMainResumePrompt` 新 `handoffIncremental` 入口（bootstrap 不接受增量，新会话/换段永远全套）；`performHandoff` 的 `lastHandoffAt` 改记 `saved.handoff.at`（原来写此刻时间，判不出已消费）；没有新提示词段/工具/页面/配置键，回退 = `incremental:false` 或 revert |

### QQ

| 项 | 内容 |
| --- | --- |
| 入口页面 | QQ 页（`qq`，`plugins/dsh-genzai-sim-agi/src-ui/09-qq.js`）；同类账号保护（`same-account`，`plugins/dsh-genzai-sim-agi/src-ui/16k-same-account.js`）；SnowLuma 卡（`plugins/dsh-genzai-sim-agi/src-ui/16b-snowluma.js`）；交付卡在同页「交付」 |
| 工具 | 41 个 `qq_*`（发送/读取/群成员/表情/语音/记忆/状态，全名 `mcp__genzai__qq_*`）加 `home_qq_note` |
| 配置真源 | `src/config-defaults.js` 的 `socialV2.*` / `fishGuard.*` / `ownerQQ` / `allow` / `deny`（P75-R3 起运行时 `config-io.loadConfig` 直接引用该树）加 `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` |
| 数据位置 | `data/state/`（会话/唤醒/outbox/self-identity/qq-channels）、`data/characters/<id>/qq-notes/`、`data/characters/<id>/memory-v2/` |
| 代表门禁 | `scripts/test-qq-notes.mjs`、`scripts/test-qq-fish-guard.mjs`、`scripts/test-qq-channels.mjs`、`scripts/test-bridge-qq-note-routes.mjs` |
| 已知缺口 | 真号/双号**未验**（SnowLuma 未起，「桥接在跑」不等于 QQ 可用）；发送/群发言闸门只到代码级 |
| P62 复用它做什么 | 不改 QQ 群；R10 群话题只做手机「ta 的家」（已做）；R7 `home_token` 七项要保留 QQ 闸门兼容 |

### 微信

| 项 | 内容 |
| --- | --- |
| 入口页面 | 微信页（`wechat`，`plugins/dsh-genzai-sim-agi/src-ui/09b-wechat.js`）：顶部开关 + 三张状态卡（小助手/账号/桥接与收发）+ 常显风险告知 + 九个默认折叠卡（三名单/群聊/发送/模型与强度/朋友圈/语音/表情包/提示词模块/小助手与诊断）；角色卡「对外资料 → 微信小号」写 `profile.wechat.account`（`plugins/dsh-genzai-sim-agi/src-ui/12c-character-profile.js`）；用量页微信卡（`plugins/dsh-genzai-sim-agi/src-ui/14-token.js`） |
| 工具 | 18 个 `wx_*`（全名 `mcp__genzai__wx_*`，仅 `GENZAI_TOOL_SCOPE=wechat` 注册）：核心 `wx_status`/`wx_list_chats`/`wx_get_history`/`wx_get_chat_members`/`wx_reply`/`wx_send_message`/`wx_mark_read`；富媒体/朋友圈 `wx_get_message_images`/`wx_list_stickers`/`wx_send_sticker`/`wx_collect_sticker`/`wx_send_image`/`wx_transcribe_voice`/`wx_send_voice`/`wx_list_moments`/`wx_like_moment`/`wx_comment_moment`/`wx_publish_moment`；加 `home_wechat_note`（主循环可跨 key，微信只自己 key）。**没有本地工具/电脑操作/office、没有 `qq_*`、不能发文件** |
| 配置真源 | 顶层 `wechat` 块：`src/wechat/config.js` 的 `DEFAULT_WECHAT_CONFIG`（名单/群聊/自由插话/发送分条节奏限频/outbox/helper/朋友圈/语音/表情）；`subsystems.wechat` 在 `src/subsystems/config.js`；页面元数据 `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` 的 `WECHAT_FIELDS`（51 键）；示例 `config.example.json`（生成物）；角色绑定 `profile.wechat.account` |
| 数据位置 | `data/wechat/`（helper 运行态/media/moments/outbox/audit/voice-transcripts/logs；默认关、真机运行才创建）、`data/state/wechat-sessions.json`、`wechat-runtime.json`、`wechat-tool-tokens.json`、`wechat-moments.json`、`data/characters/<id>/wechat-notes/`、`config.json` 的 `wechat` 块；全部不进 git；[`DATA-HOME.md`](DATA-HOME.md) |
| 代表门禁 | `test-wechat-*.mjs`（19 个，在 `scripts/`：config/key/policy/split/limits/protocol/contract-fixtures/helper-mock/tool-scope/seat/tools/send-chain/runtime/notes/token-bucket/prompt/rich-tools/voice/moments）、`plugins/dsh-genzai-sim-agi/scripts/test-wechat-routes.mjs`、`wechat-helper/tests/`（Python 96 单测）、`test-p23-doc-sync.mjs`；真机验收 `_work/P73/ACCEPT.md`（☐ 待主人） |
| 已知缺口 / 未验 | **真实微信 4.2.0.53 / 真实小助手 / 真实 DSH API 与 GUI / 重启恢复 / 媒体读取 / 真实 ASR-TTS 全部未真机验收**（只离线/mock/stub/假 DSH/静态截图）。真实适配层只有 UIA 发送且 `foregroundTouched:true`（无已验证后台通道）；带引用文字、sticker/voice 发送、mark_read、朋友圈 like/comment/publish 仍 `FEATURE_DISABLED`；真实入站 `mentionedMe=false`、`quote=null`（@/引用识别弱，名字兜底）；`.silk` 不能直接 ASR；自动朋友圈无生产 decider；微信页「提示词模块」只给入口；手动发布纯文字（带图暂不提供）；子系统默认关。详见 [`WECHAT.md`](WECHAT.md) §13 |
| P73 做了什么 | S1 策略内核/契约（config/key/policy/split/limits/protocol）；S2 当时第六个子系统接线（catalog/config/capabilities/commands/mailbox/handoff/workspace/tool-scope/wechat profile/MCP scope）、提示词面（18 段/26 布局/5 场景/独立读者/registry 40）、`genzai-wechat` 预设+守卫；S3 `wechat-helper/` 回环 HTTP + 真实/假适配层 + vendor 固定；S4 7 个核心 `wx_*` + 会话令牌 + `/api/wechat/tool` + 发送链/outbox/审计；S5 入站运行时/DSH 会话唤醒与续接/交接/token 桶/小抄 `home_wechat_note`/主循环 `target=wechat` 派单/小助手托管/脱敏 overview；S6 剩余 11 个工具、受控媒体/表情语义、ASR/TTS 默认关、朋友圈快照+手动门控+自动三项默认关；S7 `lib/routes/wechat.js`/`lib/services/wechat.js`/`09b-wechat.js` + 30 张离线截图；S9 夜间 QA（回放/回滚演练）+ 角色卡微信小号输入框 + 用量页微信卡。**R24–R27 真机与 R31–R32 验收待主人** |

### B站

| 项 | 内容 |
| --- | --- |
| 入口页面 | bilibili 页（`bili`，`plugins/dsh-genzai-sim-agi/src-ui/10-bili.js`）；同类账号只读（`plugins/dsh-genzai-sim-agi/src-ui/16k-same-account.js`）；看视频三卡同页 |
| 工具 | `bili_cli`（44 命令白名单）、`video_cli`（全名 `mcp__genzai__bili_cli` / `mcp__genzai__video_cli`） |
| 配置真源 | `bili.config.json` 加 `biliBridge.*` / `socialV2.*` / `night.*`（`src/config-defaults.js` + `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js`） |
| 数据位置 | `data/video/`、`data/characters/<id>/bili/` |
| 代表门禁 | `scripts/test-bili-cli.mjs`、`scripts/test-bili-interact.mjs`、`scripts/test-bili-publish-guard.mjs`、`scripts/test-bili-watch-args.mjs` |
| 已知缺口 | 真写请求只 dry-run；真号**未验** |
| P62 复用它做什么 | 不改；R11 峰谷/额度只读，不碰 B站 账号 |

### 工作

| 项 | 内容 |
| --- | --- |
| 入口页面 | 工作页（`work`，`plugins/dsh-genzai-sim-agi/src-ui/16d-work.js`） |
| 工具 | `home_work_fs`、`home_command`（work 面）、work-preset 工具 |
| 配置真源 | `subsystems.work.*`（`allowedRoots` / 预算 / 交接）在 `src/config-defaults.js` 加 `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` |
| 数据位置 | `_work/tasks/<代号>/`（项目内工作子系统工作区）、`data/characters/<id>/subsystems/` |
| 代表门禁 | `scripts/test-work-flow-v2.mjs`、`scripts/test-work-fs-levels.mjs`、`scripts/test-p11-work-prompt.mjs`、`scripts/test-cleanup-work.mjs` |
| 已知缺口 | 额度到顶只暂停新任务；自选任务/夜间预算尚未实现（R12 做） |
| P62 复用它做什么 | R12 自选任务复用工作区/命令表/白名单，不新建调度器 |

### 画画

| 项 | 内容 |
| --- | --- |
| 入口页面 | 画画页（`paint`，`plugins/dsh-genzai-sim-agi/src-ui/16g-paint.js`） |
| 工具 | `mcp__paint__*` 4 个（`paint_status` / `paint_image` / `paint_video` / `paint_music`）加 `home_command`；主循环可经统一入口 `home_capability` 调 `image`/`video`（P76-S6：`local.comfyui.paint` 本地免费图片+视频、`dsh.video.minimax` DSH MiniMax H3 按秒付费默认不启用）；**P80 出片**：`paint_video` 增 `engine`=auto/comfyui/tela（默认 auto），Tela 走 `local.tela.h3`（640×384、带声音、1–8 秒；与 ComfyUI 共用同一单队列 + 同一把 GPU 租约，等待时写明在等谁） |
| 配置真源 | `subsystems.paint.*`（提醒/强制线/交接）加 paint 服务设置（`src/config-defaults.js` + `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js`）；`subsystems.paint.videoEngine`（auto/comfyui/tela）由 `src/paint-config.js` 归一、页面在 `16g-paint.js` 的「视频引擎」选择器写回；适配器能力/参数/价目在 `src/capabilities/adapters/local.comfyui.paint/manifest.json`、`dsh.video.minimax/manifest.json`、`local.tela.h3/manifest.json` |
| 数据位置 | `data/paint/`（索引/收藏/回收站/缩略图）、`chengping/GENZAI/<日期>`；能力产物副本 `<DATA_HOME>/capabilities/media/YYYYMM/` + 统一索引 `capabilities/media/index.json`（本地/DSH/云共表，`source`/`originTaskId` 溯源，不重写旧作品文件） |
| 代表门禁 | `scripts/test-paint-queue.mjs`、`scripts/test-paint-status.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-gpu-lease.mjs`、`scripts/test-paint-local-adapter.mjs`（145）、`scripts/test-paint-dsh-adapters.mjs`（152） |
| 已知缺口 | 旧作品归属回填默认 dry-run（未 `--apply`）；显存租约单份、队列串行；自选任务的本地创作默认关（主人开 `subsystems.main.selfWork.enabled` 才排得进来）；P80：网关已真出图（`image-qwen21`），**经画画子系统派单/出片仍未验**；P76-S6：GENZAI 宿主→`ctx.tools.execute`→DSH H3 真调用/扣费未做（S10 主人维护窗口）；DSH MuzeAI 生图价格未核实（未注册、PRICE_UNKNOWN，零请求）；火山 Seedance / 通义万相备选无凭据未核价（未注册、unconfigured）；本地视频沿用既有仅生成首帧（i2v 首帧）与运行中不可中断；**P80 Tela**：直接 CLI 已真机出片（640×384/39 帧/带声，峰值 7.12 GiB），**经适配器/`paint_video engine=tela`/取消/auto 选择仍未真机验**；Tela 引擎 BUSL-1.1、权重另有许可，不随包/不下载；`paint_status` 任务条目暂不带 `engine` 字段（页面徽标靠模型名/sidecar） |
| P62 复用它做什么 | R12 本地创作出口：自选回合只允许 `home_command(action=create, target=paint)`（列表/状态只读），仍走现有画画子系统/命令表/`gpu-lease`，产物进 `chengping/GENZAI/<日期>`、不自动发布；GPU 分钟按任务预算记窗口（默认 20 分钟/窗口），失败最多重试一次 |

### 游戏（第七子系统，P80；默认关、实验）

| 项 | 内容 |
| --- | --- |
| 入口页面 | 游戏页（`game`，`plugins/dsh-genzai-sim-agi/src-ui/16n-game.js`，P80-S9 落盘）：状态头 + MC/Mindustry 两张对称卡 + 默认折叠的设置卡（7 个 `subsystems.game.*` 字段）+ 事件流/简报 + 复盘列表 + 三档身份；起停/切换/保存都走站内确认。**宿主未接线时页面如实显示 `GAME_NOT_WIRED`**（不假装可用） |
| 工具 | 两个前缀各管一段：`mcp__genzai__home_game`（**只给 main**，主人控制面的薄客户端：`<数据根>/game/host.json` + `x-game-token`）+ **10 个 `mcp__game__*`**（`game_status/brief/state/events/say/look/action/mode/recap/call`，**只给 `game` profile**，入口 `src/mcp-game-server.js`，`GENZAI_GAME=mc|mindustry`）。另见 [`TOOL-SURFACE.md`](TOOL-SURFACE.md) §3 |
| 配置真源 | `src/subsystems/config.js` 的 `DEFAULT_SUBSYSTEMS_CONFIG.game`：`enabled:false`、`mode:'off'`、`singleSession:true`、`presetByGame:{mc,mindustry}`、`allowedGames`、`activePriority`、`autoStartOnDetect:true`（仅 enabled 时生效）、`maxSessionMinutes:180`、`idleStopMinutes:10`、`recapOnClose:true`、`contextBudgetTokens`/`forceAtTokens`/`handoffEnabled`；清单条目 `src/subsystems/catalog.js` 的 `game` |
| 数据位置 | `data/state/game-agents`（会话工作区，canonical）；`data/characters/<id>/subsystems/game/`（复盘摘要/历史）；Numen/Mindustry 令牌只存本机加密配置（`data/game/`）或环境变量，**页面只显示已配置/未配置** |
| 代表门禁 | `scripts/test-game-core.mjs`（catalog/config/额度/工具面/提示词/两个 preset/假服务/`/api/game`/`enabled=false` 三闸）、`scripts/test-game-adapters.mjs`（MC Numen MCP + Mindustry `/v1/*` 的离线 mock：白名单/越界/档位/超时/取消/重连/错误映射/复盘事实/token 不泄漏）、`scripts/test-p80-game-ui.mjs`（游戏页渲染 + 起停/切换/设置/403/501/七胶囊/八卡/脱敏）、`scripts/test-subsystems-catalog.mjs`、`scripts/test-genzai-tool-surface.mjs`、`scripts/test-mcp-tool-naming.mjs`、`scripts/test-token-budget.mjs` |
| 能力 | `src/subsystems/capabilities.js` 的 `game.read`/`game.play`：ta 能看简报/画面、说话、给建议、在允许范围内动 **ta 自己的**单位/建筑；`game_action` 只放行白名单动作，`game_call` 只放行只读/低危工具 |
| 已知缺口 / 未验 | 真游戏适配（MC=Numen MCP、Mindustry=伴生网关）在 S7；游戏页与七胶囊/八卡在 S9；宿主接线（`supervisor.js`、`lib/index.js`、`config.example.json`）由 lead 合并；**真机一局未跑**——`guide`/`brief`/画面/说话/复盘都只有离线假服务证据。不代打、不模拟键鼠、不操控玩家本体（写进工具白名单，不靠提示词） |

## 2. 第二窗口与陪伴

### 手机

| 项 | 内容 |
| --- | --- |
| 入口页面 | 电脑端手机页（`mobile`，`plugins/dsh-genzai-sim-agi/src-ui/16l-mobile.js`）；电脑端「控制台聊天」的群视图/群管理（`plugins/dsh-genzai-sim-agi/src-ui/11c-console-chat.js`）；手机 PWA `mobile/`（ta 的房间：私聊/作品/我的/群/资料） |
| 工具 | `home_mobile_send`；手机动作白名单（五个既有子系统加桥接启停/重启，不含微信） |
| 配置真源 | `src/config-defaults.js` 的 `mobile.*`（13 键加 `remote.*`）；`src/mobile/` 的协议/加密/群逻辑 |
| 数据位置 | `data/mobile/`（server-keys/devices/audit/uploads/outbox/groups/app）；群房话题在 `data/mobile/groups.json` 的房间 `topic` 字段（不另建存储） |
| 代表门禁 | `scripts/test-mobile-gateway.mjs`、`scripts/test-mobile-groups.mjs`、`scripts/test-mobile-security.mjs`、`scripts/test-android-shell.mjs`、`scripts/test-group-topic.mjs`（P62-R10 话题层）、`scripts/test-console-mobile-sync.mjs`（P63-R1 游标/兜底/去重）、`scripts/test-p59-group-ui.mjs`（P63-R2 群视图满页） |
| 已知缺口 | 「彻底移除设备」真机**未点**；群功能真机**未签收**（P59 其他项已签收）；群话题是**词法启发式**（无向量/摘要模型），只做手机「ta 的家」，QQ 群不动；**P63 同步兜底/群聊输入框已代码级通过，弱网锁屏与真人点击待 R12**；**P73 明确不动手机端：手机控制面白名单仍五个既有子系统（主循环/QQ/B站/工作/画画），不含微信；手机没有微信入口/收发/协议，测试钉住** |
| P71-S10 手机 ↔ 桌宠互通底座（同一个 ta） | 只增协议动作（仍 `genzai-mobile/v1`，不新端口/路由/鉴权/共享模块）：`pet.status`（只读快照/`since=rev` 增量：在线/上报新鲜度、形态 pro/flash/whale、`activity` 动作/表情/链/飞行、inner 只读心情摘要、life/curiosity、computer 任务摘要、assets 版本/commands/冷却；无标题/正文/路径/token）、`pet.assets`（素材公开清单，无路径）、`pet.action`/`pet.expression`（经宿主 `homePet({source:'mobile'})` 同一闸门/冷却/安静/全屏/工作/忙/离线，同 `clientId` 120 秒幂等）、`pet.task`（补「电脑任务：」→ 现有 `dispatchComputerTask({source:'mobile'})`→ 租约/任务服务→`console-inbox`+`deliverConsole`→同一主循环；无租约 `PET_COMPUTER_NO_LEASE` 不投递）；下载 `{petAsset:id}` 沿用 `/m/api/download` 设备会话（每次重验 size/sha256，审计只 `{asset,bytes}`）。素材包：`scripts/build-mobile-pet-assets.mjs` 从现有运行期帧包/鲸鱼生成 `<数据根>/mobile/pet-assets/`（flash 全量 + pro 精选帧包 + 鲸鱼双帧 + 预览；手机 pro 非 Live2D；单文件≤2MB/整包≤13MB；内容版本 `pet-v1-<12hex>`）；契约 `src/mobile/pet-assets.js`、`src/mobile/pet-sync.js`（Node-only）、`lib/mobile-pet*.js`、手机 helper `mobile/pet-sync.js`（S11 已接入 `app.js`/房间 UI）。聊天仍走既有 `send`（不新建对话/记忆/AI 额度）；旧客户端不发送/忽略新动作。离线契约 [MOBILE-PET-OFFLINE](MOBILE-PET-OFFLINE.md)；协议 [MOBILE-PROTOCOL](MOBILE-PROTOCOL.md) §8.1/§11.2/§12.2；门禁 `scripts/test-pet-mobile.mjs`；房间 UI 见下一行；宿主加载/主人最终验收已通过（2026-12-16）；真机未验 |
| P71-S11 房间里的 ta（R43–R45，代码级） | 手机私聊页顶部（消息流上方）由 `mobile/room-pet.js` 挂「房间里的 ta」舞台（不新增页签/子系统/App、不改聊天/群/作品/缓存协议、不写情绪数值/记忆、不启用 CUA）：按 `pet.status.form` 显示 pro/flash/鲸鱼，大小/比例/脚底留白按 `manifest.forms.<form>.size` 算；WebM 静音按需播放，减少动效/WebM 失败回退 `forms.preview`，鲸鱼 base/blink 双帧按 `anim` 摆尾/呼吸/眨眼；点 ta=摸摸（`pet.action`）、动作/表情按钮按 `listPetCommands.available` 置灰、单独任务输入框走 `pet.task`；聊天仍原输入框 `send`。状态显示在线/不在电脑前/没回神/电脑没开/旧宿主 + 上次时间；`online:false`/`responsive:false`/离线禁命令、不排离线队列、不显示假回执。仅在房间可见+前台+在线 5 秒 `pet.status`（`since=rev`），不可见/收起/离房释放播放器；素材 sha 校验后缓存到独立 IndexedDB `genzai-mobile-pet`（键 `packId@version/entryId`，24MB/80 条上限，失败回退内存；不碰聊天缓存 `genzai-mobile`）。纯逻辑 `mobile/pet-room.js`、缓存 `mobile/pet-cache.js`（S11 小修 S10：inner mood 白名单对齐、sha256 非安全上下文走 @noble 兜底）。门禁 `scripts/test-pet-mobile-room.mjs`；截图 `scripts/mobile-ui-shot.mjs --pages chat --pet-states --pet-sizes`；文档 [MOBILE-UI](MOBILE-UI.md) §17、[MOBILE](MOBILE.md) §8.2、[MOBILE-PET-OFFLINE](MOBILE-PET-OFFLINE.md) §9。宿主加载/主人最终验收已通过（2026-12-16）；真机未验 |
| P62 复用它做什么 | R10 已做：房间级 `topic`（30 分钟 TTL、首句 ≤80 字、最多 5 个被提到的人）+ 投递块「当前话题 + 最近 3 条 + 合法记忆指针」，无话题时保留最近 5 条兜底；话题与房间同走 `groups.json`/`publicRoom` 白名单，群消息短时记忆 `group:<roomId>` 不变 |
| P63-R1 修记录同步 | **电脑发的消息手机看不到/很久才出现**：根因 status 把「最新一条 id」写进同步游标，先 status 后 sync 就跳过中间一段。改法：`applyStatusRows` 只更新名册/预览/`serverLastIds`、**不写游标**；`planSync` 的 `nextCursor` = 本次交付最后一条，空记录保留游标并 `refetchFull` 整窗补拉（服务端 `handleSync` 只加只读 `truncated`，协议 `v:1`/动作/存储不变）；`syncCharacter` 单飞 + `fullSyncInFlight` 防重入；在线每 20 秒（当前角色）/60 秒（全部角色）兜底，隐藏/离线跳过，回前台/`online`/`pageshow`/`focus` 各补一次；记录按 id 去重、`at`+id 稳定排序，`groupCursors` 独立 |
| P63-R2 修群聊输入框 | **电脑群聊页输入框被裁**：`.qbw-group-console` 被 `.qbw-mem > *{flex:0 0 auto}` 钉成内容高，消息一多 composer 被 `overflow:hidden` 裁掉。改法：满页时群视图 `flex:1 1 auto;min-height:0;grid-template-rows:minmax(0,1fr);align-items:stretch`；`@media (max-width:1280px)` 下 `qbw-mem-group`（组件挂载加、卸载清）单列整页可滚、群视图 `height:var(--qbw-console-h)`、管理卡 `order:2` 落下方；只动群分支，私聊控制台/短时/长时/关键层不变 |

### 桌宠

| 项 | 内容 |
| --- | --- |
| 入口页面 | 技能组「桌宠」独立页（`pet`，P66 接入；P67 仍在既有 6 块内加卡，不新增页面）；旧第三方卡已退役（P66-R1） |
| 形象/渲染 | **P68 默认原创形象**：主人原创分层立绘（手绘 → See-through 拆层 → PSD2Live 绑定 → 本仓 `bake-frames.mjs` 烘帧），**22 条 clip**（10 动作 + 5 方向 + 6 表情 + 1 口型）、640×720·24fps 透明 VP9；**5 方向待机**按光标方位切、**6 表情**走 `manifest.expressions`、**口型**随回复气泡起停；旧 **aboutme 站姿帧包**仍可回退，P67-S5 **A8 桌前 Live2D** 仍可选（pixi + Cubism Core，运行期 `data/pet/`）；`skin.backend=auto` 帧包优先，可热切/回退不白屏；缺包/失败逐级回退 mesh 或内置回退鱼；DPI 100/150/200 背板放大；one-shot 播完回待机；`prefers-reduced-motion` 停帧 |
| P71 形态/大小/鲸鱼/飞行（S5） | pro/flash 自动换形（`form-manager.js`；安静/摸/戳/拖/聊天=pro，链/复杂移动/指令任务=flash，结束回 pro，flash 缺失/失败自动回 pro）；菜单 pro/flash/鲸鱼三大小 30%–300%（`formSizes` 默认 0.9/1/1，旧 `scale` 迁 pro，窗口内容区随画面缩放、按屏限高，滚轮仍是互动）；小鲸鱼窗=本体×大小、按整块屏幕（含任务栏/四角/副屏）夹取（`form-geometry.js`）；pro/flash 2D 飞行/悬停/降落（`requestFly`/`move.mode=fly`）；`home_pet action=form`。门禁 `scripts/test-pet-s5.mjs`；指南 `docs/PET.md` §23.4 |
| P71 flash（Q 版）与动作链（S3/S3-fix） | 主人原创 B226 原画拆件 → 骨骼/关键帧 → 9 基础动作 + 悬浮/说话/6 基础表情共 17 动作 708 源帧；帧包 `data/pet/packs/flash/`、皮肤 `data/pet/skins/flash/`（运行期，不进 git）；源 `assets/pet-character/flash/`、`docs/PET-ASSETS.md`；动作链 JSON `assets/pet-character/flash/rig/chains.json` + 解释器 `chain-core.js`/`chain-runner.js`；S3-fix 修飘带裤色 2,781px + 验证盆跟提盆手；门禁 `scripts/test-pet-flash.mjs`、`node plugins/dsh-genzai-sim-agi/pet-app/tools/flash-check.mjs`；G3 主人视觉点头未完成 |
| P71 夸张表情 + pro 飞行（S4） | 8 语义 `laugh/cry/rage/faint/star/aggrieved/speechless/soul`：pro 新增 8 exp3（参数化，AI 0）+ 共用 `plugins/dsh-genzai-sim-agi/pet-app/src/renderer/expression-fx.js` 程序化特效；flash 用部件/基础表情+特效并标 `degraded`；口型优先；`home_pet action=expression`；pro `fly`/`fly-hover` motion；门禁 `scripts/test-pet-s4.mjs`；指南 `docs/PET.md` §18 |
| P71 Live2D 待机晃动（S2/S2-fix） | 尾巴根→中→梢 3 段物理（`TS`）+ 呆毛/中国结/红流苏/腰间飘带/左右臂独立微风物理；`live2d-engine.js` 7 个 `ParamWind*`（reduced-motion 停、可关）；主人 4 条反馈：startle 自动回位（`6e0c24bd`）、270×306 可见度调大、盆绑右臂跟手、两腿间多余裤片去除（`a5691bbf`）；运行期 `data/pet/models/genzai-v4/`，旧 `fix/s2` 档案为 pre-fix、以 `_work/P71/s2/R9.md` 为准；门禁 `scripts/test-pet-sway.mjs`；指南 `docs/PET.md` §23.2 |
| P71 DSH 0.3.0-rc.2 适配（S1） | 本机 DSH 0.3.0-rc.2 新基线（不再承诺 0.2.2）；本地令牌路由鉴权（pet/local-text/paint/music/mobile，401→200 待重启核对）、host/client 面、预设/工具面、图片字段 `mediaType`、路由与测试恢复；`docs/COMPATIBILITY.md` §4.2、`_work/P71/s1/COMPAT-AUDIT.md` |
| P71 总验收前 QA（S12） | 修 3 个生产 bug：鲸鱼本体窗口（`whaleWindowBox()`，菜单隐藏/回人形/夹取不再错）、启动早期位置守卫（隐藏态重启原位）、气泡输入提示文案缩回单行（完整说明进 `title`）；smoke 适配新默认窗/菜单第 9 项/鲸鱼新模型/startle 回归；10 分钟隔离 soak 稳态 <400MB；证据 `_work/P71/ACCEPT.md`、`_work/P71/s12/REPORT.md` |
| 脚/走路 | 脚踩 Windows 底部任务栏上沿（自动隐藏踩屏幕底边）；10–20 分钟自己走一段（80px/s）；空闲可凑近停住的鼠标（<260px、停 3 秒、180 秒冷却）；只爬**当前前台窗口**上沿；全屏/锁屏/专注/拖拽/菜单互锁；纯逻辑 `plugins/dsh-genzai-sim-agi/pet-app/src/ground.js` / `plugins/dsh-genzai-sim-agi/pet-app/src/behavior.js` |
| 工具 | `home_pet`（只给 main，P67-S4）：16 动作 = `say|act|quiet|look`（12 次/小时）+ `come|back|stand|hide|show|follow|pose|expression|selfie|status|form|computer`（移动 30 秒冷却、不占 say 额度，working/全屏/专注拒绝；`computer` 是 P71-S9 报电脑任务进度/结果，不占说话额度、不新工具名/不改代际 10），审计只 `{at,action,result}`；`home_eye`（只给 main，P67-S3）：`summary|shot`，摘要 30 次/小时、截图 6 次/小时、视觉 1/30 秒，只回打码图/OCR 文字，错误带 code/hint；页面 API `GET /pet/status|settings|desktop|menu|workbench|state|preview|skin|skin/preview`、`POST /pet/start|stop|restart|settings|electron-detect|electron-install|reset-position|debug-*|chat-test|push-test|file-watch|pack/*|skin|move|pose|expression|selfie|status` |
| 状态/大脑 | `lib/pet-state.js` 每 2 秒聚合 supervisor/闸门/眼睛/设置为 9 相位 → `lib/pet-brain.js` 推 `/pet-api/state`；台词 `lib/pet-lines.js`（可存 `data/pet/lines.json`，seed/30 秒不重复）；P71-S6 起主动开口默认开（≥20 分钟/≤3 次每小时，安静/专注/全屏/工作/忙/离开闭嘴，可关）；P67-S4 时间感/桌面感/久坐提醒；P71-S6 加水/护眼/深夜催睡；状态气泡可关；聊天失败 → 本机 qwen（可选）→ 模板；P67-S3 每 15 分钟采样 `desktopBrief`（只内存/状态、不截图/不落盘） |
| 情绪/情感（P71-S6，现成系统只读接入） | **桌宠情绪表现只读现有内心活动**：`lib/pet-inner.js` 调 `innerStateService.snapshot(当前运行身份)`（4 情绪 快乐/愤怒/悲伤/恐惧 0–1000 + 8 情感 正义/愧疚/羞耻/爱国/共情/诚实/热爱/好奇 -10~+10，`src/inner-state.js`）派生轻量心情/表情/反应提示（`lib/pet-brain.js` 每 5 秒刷新，`pet-state.inner` 下发）；**数值和趋势只由角色自己更新（`home_inner_state`）**，桌宠/页面/主人侧不直接写、不另造好感度；互动事件（摸/戳/拽尾/抱抱/连点/滚轮）由 `lib/pet-companion.js` 批处理进主循环 `console-inbox.json`，由角色自己决定要不要更新；开关 `autonomy.{drinkReminder,eyeReminder,lateNightReminder,rememberMoments,innerMood}`（默认开、可关），记得事只引用桌宠聊天历史/`key=pet` 四层记忆里的真实内容，无记忆不编造 |
| 看窗口好奇/自主生活（P71-S7） | 纯逻辑 `lib/pet-autonomy.js` + `lib/pet-brain.js` 每 2 秒 tick：**同一应用（只看进程/应用名，不读标题/内容/截图/键盘）稳定 8 分钟 → 好奇（既有 expression question）→ 被发现（光标靠近/点击互动/切窗）→ 装睡（既有 pose sleep）→ 回待机**，冷却 40 分；空闲（键鼠停手 60 秒）或离开（≥5 分钟）时按权重用 S3/S4 既有动作/链自己找事（`desk-corner-rice`/`wake-greet-sit`/`pro-fly-hover`/`fly-hover`/`sleep`/`wave`/`eat-rice`，复杂链由 S5 自动换 flash、结束回 pro，flash 不可用自动降级），与 S6 主动开口/关心互相让位；离开时低频不自言自语，回来用 S6 主动开口额度讲真实 ack 过的动作（无内容安静，不建持久记忆）；开关 `autonomy.{curious,life}` 默认开、可关，节奏在 `curiosity`/`life` 段（`docs/PET.md` §20） |
| 电脑权限（P71-S8，DSH 自带自动电脑操作 / CUA） | 用 DSH 0.3.0 内置 CUA：profile `ui-cua.enabled`（**当前 = 开**；2026-12-16 首轮验收后经主人明确同意开启，`blockSystemInput:true`，所有 DSH 会话可见；见 `_work/P71/ACCEPT.md`）；`genzai-main` 拿 DSH 原生 `cua_run_code`（非 MCP、不新增工具名），只在租约有效时可见/可调；**菜单第 9 个「电脑权限」= 授权**（默认 15 分钟、连续 2 分钟无电脑动作自动收回；右键单击/双击=立即收回并中止；Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面开菜单；锁屏/休眠/DSH 退出/换角色/停桌宠自动收回）；宿主租约 `data/pet/computer-lease.json`（HMAC 签名、hostPid/bootId、原子写、启动清理）；工具守卫 `src/computer-gate.js` + `genzai-tool-restrict.mjs`（schema 隐藏 + 执行期 `PET_COMPUTER_*` + hint）；硬禁止（付款/银行/密码/验证码/系统安全/UAC/锁屏/注册表）与先问（删除/格式化、装卸软件、改系统设置/关机重启、对外发送、登录、隐私文件）一次性确认（页面/菜单/托盘「允许这一步」）；单任务 20 步/10 分钟、主人在用键鼠先等（DSH 自带 USER_ACTIVE + 桌宠上报）；审计 `data/pet/computer-audit.jsonl` 只记 `{at,event,actionKind?,result}`；系统键鼠保持关闭（profile `ui-cua.blockSystemInput:true`；2026-12-16 主人同意开启的是 CUA 工具，没有打开系统键鼠）；资料 `docs/PET.md` §21、`_work/P71/s8/CUA-NOTES.md` |
| 电脑多步任务（P71-S9，R35–R38；R36 气泡入口） | **两个入口同一条任务流**：主循环入口（控制台/QQ/手机直接收到任务，主循环在租约有效时用 `cua_run_code` 多步执行）；**桌宠气泡入口**（显式前缀「电脑任务：…」/「/电脑 …」或带请求标记的保守自然语言 → 宿主 `dispatchComputerTask` 建任务 → 写现有 `<角色>/subsystems/console-inbox.json` + `supervisor.deliverConsole` 交给主循环，不新建通道/对话/AI 额度；普通闲聊仍走 pet-chat；短窗口同任务去重、进行中任务占用 `PET_COMPUTER_TASK_BUSY`）；单任务记录 `data/pet/computer-task.json`（HMAC；状态 queued/running/waiting_confirm/paused/done/failed/interrupted/expired；`waiting_confirm` 是 pendingAsk 投影态）；**暂停**由守卫强制拒绝 `PET_COMPUTER_TASK_PAUSED`（菜单/页面/托盘暂停/继续；取消=中止+收回授权 `task_cancel`）；主循环用 `home_pet(action="computer", taskState=running|done|failed, totalSteps, text)` 回报进度/结果（加动作不加工具名，**代际仍 10**）；步数/时长预算仍由 S8 租约守卫强制（单任务 owner 入口/续期重置；主循环报告不能重置）；气泡回执/进度/暂停/完成/失败摘要（去重+进度限频）、菜单权限页、页面卡、`/pet/status`/`/pet-api/status` 的 `computer.task`、`home_pet status` 都可见；右键双击 → 任务 interrupted 回执；S5 形态：任务开始 pro→flash、结束/中断回 flash→pro（不抢鲸鱼/动作链/飞行）；S6/S7 让位：租约有效或任务 queued/running/waiting_confirm/paused → 主动开口/关心/记得事 skipped=`computer-task`、好奇 blocked、生活 lastSkip、心情表情不抢；审计只 `{at,event,actionKind?,result}`，不含任务正文/摘要；真机多步流逐项书面确认仍列未验（`_work/P71/s9/ACCEPT.md`）；资料 `docs/PET.md` §22 |
| 电脑通用流程 / 付费动作护栏 / 技巧沉淀（P76-S7，R21–R23，未发布） | **通用流程（提示层，不新增工具/自研键鼠）**：`genzai-main` persona（源+生成 patch）与 `computer-task` 投递块统一「看当前窗口/界面→拆小步骤→一次只做一步→看结果验证→失败换安全方案或问主人→只做被交代的事→经 `home_pet(action="computer")` 回报进度/完成/失败」；不针对某个软件写死脚本，未适配软件不保证成功，不知道就停/问。**付费动作护栏**：`computer-policy` 新增 `paid_action`（先问；中英文付费按钮词+付费模型名 MiniMax/MuzeAI/H3…），`computer-gate` 沿用一次性「允许这一步」（绑定 actionKind+租约+60 秒+单次，只放行当前一步），提示/错误/页面/菜单/气泡导向 `home_capability` 受控通道并写明「一次性确认≠金额封顶、不查三档额度/账本」；真付款/充值/购买词仍走旧 `payment` 硬禁止；旧门禁顺序/审计白名单 `{at,event,actionKind?,result}` 不变。**残留风险如实**：只拦 CUA 程序文本关键词/动作标签，换说法/点坐标/拆步/新界面可绕过，不是金额级/沙箱级防绕过，真实 DSH 界面未真机验证。**技巧沉淀**：沿用技巧 v4 与 `home_skill`（不新增页面/存储/工具/代际）：先 `list/search` 查已有→`read` 按步骤做→成功后 `write` 文本技巧（适用软件/窗口特征、`whenToUse`≤40 字、步骤、验证点、注意事项、`tags`、`readers` 如 `pet`）；`src/skill-sanitize.js` 保存前校验（密码/验证码/token/Authorization/聊天原文等→`SKILL_SENSITIVE` 400，不落盘、不回显原文）+ 索引/读回侧脱敏；技巧只是经验，不替代租约/审批/额度/预算、不自动执行任意代码/不跳过确认。门禁 `scripts/test-pet-cua-paid-guard.mjs`、`scripts/test-pet-skill-sediment.mjs`；资料 `docs/PET.md` §26、`docs/TOOL-NAMING.md` P76-S7 节 |
| 眼睛/桌面 | 每 5 分钟只读前台标题（≤80 字）/进程名；全屏隐藏、锁屏停帧、专注不读；P67-S3 每 15 分钟桌面摘要（应用/标题/时间/全屏/专注/锁屏，标题默认不出页面/工具）；试拍才抓屏，本机 Windows OCR 打码手机号/身份证/银行卡/邮箱/IP/密钥/地址后只回传打码 PNG；原图不出 Electron、默认不落盘，保留最多 20 张；新文件观察默认关、只文件名/大小/时间 |
| 触摸/手势 | 全屏光标 ~30ms 采样（`pet:cursor`）：gaze/靠近/被吓/凑近；部位头/脸/身体/尾巴/脚各自反应；左键双击=反应，**右键连点两下**=菜单；P71-S8：**电脑权限授权期间右键（单击 400ms 无第二下 / 连点两下）=立即收回并中止当前电脑任务，不再开菜单**（开菜单改 Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面）；长按/连点/滚轮；`plugins/dsh-genzai-sim-agi/pet-app/src/renderer/gesture.js` |
| 功能键/说话 | 右键双开（400ms/位移<6px）→ 8 图标环；Ctrl+单击/`Ctrl+Alt+M`；Esc/空白/5s 收；菜单 `focusable:false`；P71-S8：第 9 个「电脑权限」已启用（点=授权/打开权限页：倒计时、续期、立即收回、允许这一步/拒绝；菜单环有状态条）；授权期间右键双击/单击=收回；输入气泡 Enter/Shift+Enter/IME/≤1200 字，只走 `/pet-api/chat`；托盘显示/隐藏/穿透/退出 + 打开功能菜单/电脑权限/待确认；页面 `技能→桌宠→电脑权限` 卡可读可改预算 |
| 配置真源 | `plugins/dsh-genzai-sim-agi/lib/pet-config.js`（契约 `data/pet/settings.json`，P67 段：interaction/autonomy/eyes.summaryIntervalMs/skin/talk.statusBubble；默认 `scale=0.9`、`autoStart=true`）；说明见 `docs/PET.md`；旧 `data/pet/config.json` 已改 `.bak-p66` |
| 数据位置 | `data/pet/`（chat 保留；帧包/模型/皮肤/Core/日志/审计/打码图按 `docs/PET.md` §6/§14；进程由 `lib/pet-runtime.js` 看护；A8/帧包不进 git/发布包） |
| 代表门禁 | 插件侧 `test-pet-api`/`test-pet-chat`/`test-pet-geometry`；根 `test-pet-runtime`/`test-pet-driver`/`test-pet-state`/`test-pet-lines`/`test-pet-desktop*`/`test-route-pet`/`test-frame-engine`/`test-pet-ground`/`test-pet-behavior`/`test-pet-cursor`/`test-pet-gesture`/`test-pet-eye-tool`/`test-pet-mind`/`test-pet-skin`；P68 新增/扩 `test-pet-bubble`/`test-pet-bubble-fit`/`test-pet-bubble-follow`/`test-pet-edge-alpha`/`test-pet-bake`；+ `pet-app/test/smoke.mjs`（`--menu`/`--mind`/`--skin`/`--skin-switch`/`--whale`/`--bubble-fit`/`--bubble-follow`/`--soak-minutes`/`--dpr`/`--reduce-motion`/`multiscreen`） |
| 已知缺口 | **P68 原创形象的硬限制**：鳍耳只有尖端（鳍色与受光发丝同色，自动补层失败，P69 手工补）；**手臂不可见**（T 姿袖子 118px > 肩距 106px，整层旋转必相交，V2 藏到毛衣后）；尾巴/裤脚交界仍有少量近白高光像素（源图边缘，非编码问题）；`PSD2Live 3.11.0` 的 `motion_put` 每 3–4 次崩（开发期工具，绕过＝重启 + `project_open` 续跑）；**群头像裁剪未做**（只做了主人头像）；**中文 IME 真机 / Win10 / 真实双屏与拔屏未验**。其他缺口：**电脑权限/多步电脑任务真机逐项（菜单授权/右键撤销/自动到期/CUA 工具装载/系统键鼠开关/双入口多步任务/气泡回执/暂停继续）未逐项书面确认；当前 `ui-cua.enabled` 已开（2026-12-16 主人同意），系统键鼠仍关**；硬禁止/先问是程序筛查+模型自觉+主人确认，不是防改写沙箱；多步流程的规划/观察验证/何时停靠主循环模型自觉 + 提示词（程序强制的是租约/预算/暂停/确认/取消/急停/形态与自主让位）；**P76-S7：`paid_action` 只按 CUA 程序文本关键词/动作标签筛查，换说法/点坐标/拆步/未知新界面可绕过，不能把 UI 点击映射为金额/封顶也不查账本；一次性「允许这一步」≠金额封顶，真实 DSH 付费界面未真机验证（S10）；技巧敏感串筛查是确定性正则，转述/无标签聊天隐私可能漏过**；帧包没有专用「偷看」素材（用 scared→sleep 代）；A8 是桌前构图（非站姿、不深修模型/不烘帧包）；多屏只有纯逻辑 fixture；完整时间轴/曲线工作台留后续 |
| P62 复用它做什么 | 不改；只作本地陪伴/创作候选，不进 P62 范围 |

## 3. 能力页（不是子系统）

> 技能组七页显示名为 **文字、观影、听音、画画、发声、桌宠、工作**（内部 id 仍为 `text/video/music/paint/voice/pet/work`）；`voice` 页在 `plugins/dsh-genzai-sim-agi/src-ui/11-persona-memory.js` 的 `VoiceTab`（**P76-FIX S3 起只保留新架构**：`StatusHero` + 4 张 `voiceCenter` 状态卡 + 云端来源卡〔MiniMax 主用只读 + 火山引擎备选配置表单〕+ 本地说明 + 去额度页入口；旧语音包/旧云端兼容面板/旧组件已从源码删除），`music` 页见下方「听音（P76-FIX S2）」——主区读 `/api/music` 的 `hear` 听音新栈状态 + 默认展开的真设置。「扩展」页/旧装载器已随 P76-S8 退场：能力按 [`CAPABILITY-ADAPTERS.md`](CAPABILITY-ADAPTERS.md) 标准登记，不再有扩展入口。角色之家的「技巧」是 ta 从经历中总结的做事经验（经验本），与技能组七页职责分开。**P76-FIX S2 起：主人「能力与额度」卡（`16z-budget-card.js`，只调用 `/capabilities/{status,budget,ledger}` 主人控制面）从 7 个技能页全部撤掉，只在「用量与额度」页（`14-token.js`）正文最末挂一次**；技能页共享槽位组件已删除。

#### 听音（P76-S4 后端 + P76-FIX S2 页面层重做，未发布）

| 项 | 内容 |
| --- | --- |
| 真源/落点 | 后端只读状态 `plugins/dsh-genzai-sim-agi/lib/capabilities/audio-center.js`（经 `/api/music` 的 `hear` 返回；同一份真源也供 `home_music status`）；页面 `plugins/dsh-genzai-sim-agi/src-ui/16z-capability-music.js`（P76-FIX 独立布局：`StatusHero` + 6 张真实听音栈状态卡 + 默认展开的「听音设置」+ 模型自检 + 曲库/最近听懂/标签明细 + 两个默认折叠的「更多听音设置」「服务与接入 · 旧兼容」；CSS 在 `console.css` 的 `P76-FIX：听音页重做` 块） |
| 真设置（可改、保存即生效） | 仍只写既有 `/api/music` POST `settings`（服务端 `normalizeMusicSettings` 校验/持久化、带 `baseStamp`）：总开关、**听写默认语言** `language`（`auto/zh/en/ja`；历史 `ko/yue` 原样保留并提示本地 Fun-ASR-Nano 不支持、不静默降级）、标签四组、CLAP、听歌识曲、深度听懂开关 + 启动/停止、朗读笔记开关 + 「念最近一条」、Demucs 人声分离/标说话人/最多说话人/流式听写/边车端口/空闲卸载/显存上限/TTS 最多字数/自定义数据目录/用旧根（全部旧字段在「更多听音设置」里） |
| 听写默认语言真的生效 | `lib/capabilities/audio-hooks.js` 的本地 ASR 钩子新增 `defaultLanguage` getter：调用方没有显式传 `params.language` 时使用已保存的 `music.language`（`lib/index.js` 注入 `readUnified()?.config?.music?.language || 'auto'`）；显式参数优先；`ko` 等不支持的语言由 Fun-ASR-Nano 明确报错（`CAPABILITY_INVALID_ARGS`），不静默降级、不转云。只动听音钩子，不改 S1 文字/DSH 提供方/Qwen4 启动器 |
| 真实动作（既有接口） | `test-tags` / `test-clap` / `test-identify`；`deep-start` / `deep-stop`（深度听懂旧栈按需加载）；`speak`（「念最近一条」交给发声，试听走 `/music/media`）；`/api/video` 的 `lease-release`（显存租约，只在持有可释放时可用）；刷新 `GET /api/music?refresh=1`；`重新读取` 丢弃未保存草稿；保存/动作失败一律原样显示 error/hint（设置保存也会带上服务端 hint） |
| 仅状态展示（无假按钮） | 听音新栈 asr/sep/track/diarize/music 的 ready/unconfigured（含原因，缺 `hear` = 「未读取」）、云端 DashScope 主 / 火山备选「未核价 · 不调用」、Mirli 工作台只读探活（不提供启停）、边车/路径/迁移/模型清单、深度听懂/流式安装状态、GPU/Ollama 状态 |
| 边界 | 听音只负责听懂（说话转写/说话人/音乐歌词/人声分离/视频音轨；不发声、不写歌、不画图）；不自动发 QQ/微信/手机、不自动上传云端、云端未核价/未启用零请求、不下载模型、不启动旧边车；旧根/旧缓存只读保留；旧入口说明收进默认折叠的「服务与接入 · 旧兼容」（文案来自 `hear.legacy`，不在前端写内部工具 id） |
| 测试/证据 | 新增 `scripts/test-p76fix-pages-ui.mjs`（174 项：真实 `lib/client.js` 驱动）；扩 `scripts/test-capability-budget-ui.mjs`（86）、`scripts/test-audio-local-adapter.mjs`（110）、`plugins/dsh-genzai-sim-agi/scripts/test-ui-render.mjs`（628，新增 `hear` 夹具）；维持 `scripts/test-p54-music-ui.mjs`（141）；旧音乐 C8 逐项快照随重做退役（夹具备份 `_work/P76/fix/s2/backup/`）；截图 `_work/P76/fix/s2/shots/`（浅/深 × 1440/1100/760：听音/tokens 视口 + 全页、其余 6 技能页视口；overflowX=0/clipped=0） |


#### 发声（P76-S5 + D1 + P76-FIX S3，未发布）

| 项 | 内容 |
| --- | --- |
| 真源/落点 | 适配器清单 `src/capabilities/adapters/local.audiocpp.tts/manifest.json`、`src/capabilities/adapters/local.audiocpp.song/manifest.json`、`src/capabilities/adapters/cloud.minimax.tts/manifest.json`、`src/capabilities/adapters/cloud.volcengine.tts/manifest.json`；hooks 与状态 `plugins/dsh-genzai-sim-agi/lib/capabilities/voice-hooks.js`、`voice-local.js`、`voice-song.js`、`voice-center.js`；**新主人配置模块 `lib/capabilities/voice-volc-config.js`**；页面 `plugins/dsh-genzai-sim-agi/src-ui/11-persona-memory.js`（`VoiceTab` 只读 `voiceCenter` / `/voice/capabilities` + `GET /capabilities/budget`；`VoiceVolcConfigForm` 只调新主人接口） |
| 入口 | `home_capability`（仅 main，代际 17 不变）的 `speak` / `song` / `sing`；发声页 `VoiceTab` 读 `voiceCenter`（`plugins/dsh-genzai-sim-agi/lib/capabilities/voice-center.js`，经 `/voice/capabilities` 只读）；火山备选配置 = `GET/POST /dsh-genzai-sim-agi/api/voice/providers/cloud.volcengine.tts/config`（仅主人控制台；回环 + 同源 + JSON + DSH 鉴权由路由层，`isOwnerRequest` 拒绝角色/渠道令牌 403） |
| 本地说话 `speak`（ready） | `local.audiocpp.tts` / `audiocpp-voxcpm2`（VoxCPM2，本机 `audiocpp_cli --task tts --family voxcpm2`，免费，默认音色，≤300 字，48kHz 单声道 WAV）；真实本地冒烟通过（4.32s / 414,764B，统一入口 7.6s）；产物 MediaRef 落 `<DATA_HOME>/capabilities/media/` |
| **本地说话 · Mirli（P80，新主路径）** | 适配器 `src/capabilities/adapters/local.mirli.tts/manifest.json`：`mirli-voxcpm2`（48kHz，默认音色）/ `mirli-cosyvoice3`（24kHz，克隆）；客户端 `plugins/dsh-genzai-sim-agi/lib/capabilities/mirli-voice.js`（`POST /api/speak` 202 → `GET /api/jobs/{id}` → `GET /api/sounds/{id}` → `/files/<name>` 校验 WAV）；按需启动 `mirli-launcher.js`（`autoStart` 开、`keepAlive` 关、端口被非自有进程占用就 `MIRLI_PORT_BUSY` 且**零 kill**）；两把请求头（`host` + `x-soundbox`），只允许回环；错误统一 `MIRLI_*` → `CAPABILITY_*` + 人话。**真机**：VoxCPM2 3.52s/48k、CosyVoice3 克隆 4.02s/24k（`qa.verdict=pass`）已由 lead 冒烟；**经适配器的 `speak`、取消、按需启动仍未验** |
| **她的声音（音色档案，P80）** | `plugins/dsh-genzai-sim-agi/lib/capabilities/voice-profile.js`：`data/characters/<id>/voice-profile.json` + `voice/ref-*.wav`（只存相对路径、不存绝对路径）；≤60 秒/≤10MB、WAV 优先（Mirli 入库只吃 WAV，MP3 明确要求换）；替换/删除都进 `voice/recycle/`（可恢复）；`reference_text` 必填（Mirli `/api/voices` 契约），缺就直接明确失败、不硬建 clone；主人路由 `GET/POST/DELETE /voice/profile`（回环 + 同源 + DSH 鉴权 + `isOwnerRequest`，角色/渠道令牌 403 `CONSOLE_ONLY`）；页面卡在发声页 `VoiceTab`（S8），**试听地址后端还没返回时页面显示「试听接口待接」不放假按钮** |
| 本地歌曲 `song`（P80 起 ready，走 ACE-Step） | 适配器 `src/capabilities/adapters/local.comfyui.song/manifest.json`（`song`，免费，loopback，`requiresLease`，prompt/lyrics/instrumental/durationSec 30–120），钩子 `song-hooks.js` 委托画画服务 `kind=music`（同一单队列/GPU 租约）；网关侧 ACE-Step 1.5 工作流优先、YuE2 缺失自动切（外部补丁 `_work/P80/s5/gateway-patch.diff`，可一键还原）。**真机**：lead 出歌 20.04s/48kHz/双声道 mp3；**人工听感未验**；`subsystems.paint.enabled=false` 时 `song` 仍不健康（同一道主人闸口） |
| 旧本地歌曲 `local.audiocpp.song`（保留为未配置备选） | `audiocpp-ace-step` 清单仍在（只声明 song、不声明 sing）；audio.cpp 0.9.8-mr3 加载阶段 `0xC0000409`，无音频产出 → `SONG_VERIFICATION.verified=false`、health=unconfigured；**不冒充 ready、不删、不拿它顶替 ACE-Step** |
| 唱歌 `sing` | 仍未配置（无适配器）→ `CAPABILITY_NOT_CONFIGURED` + hint；ACE-Step 是 text2music 歌曲生成，不是指定话语/音色的歌声合成/克隆，不用 speak 或 song 冒充 |
| 云端 `speak`（代码就绪，未真实调用） | 主 `cloud.minimax.tts`（T2A v2，DSH 凭据引用 `MINIMAX_API_KEY`，官方价 hd 350 / turbo 200 微元每计费字符，2026-12-20 核价；发声页只显示凭据是否已配置的布尔值 + 价目已知/未核价 + 付费是否已启用 + 去额度页入口）；备 `cloud.volcengine.tts`（火山引擎声音复刻 2.0，300 微元/字符；凭据 AppID/AccessKey/音色 ID 现由发声页「云端发声 · 火山引擎备选」新架构表单管理，DPAPI 加密存 `<DATA_HOME>/state/voice-cloud.json`，与新架构适配器 hooks、QQ/微信发送语音读同一份）。**P76-FIX S3**：`voice-volc-config.js` 统一字段校验/脱敏视图/落盘（保存只写本机加密文件，不联网、不试音；没有“测试连接”按钮，只有纯本地「检查填写（不发送请求）」；AccessKey 密码框留空=不改、显式清除才清；不回显 AccessKey、打码值或密文）；`voiceCenter` 默认读取同一文件并注入 `readVolcSettings`，保存后 `ready` 只表示凭据齐全（不表示余额/音质已验）。付费仍默认禁用、仅显式+owner+启用+额度足才请求；未真实调用留 S10 |
| 旧兼容/内部后端边界 | 旧 `paint_music` 仍走原画画单队列/GPU 租约/旧数据（未改，`test-paint-music` 通过）；`home_music speak`、旧本地语音包（voice-local）仅保留为 QQ/微信发送语音/旧朗读入口的内部后端（目录/状态/启停接口不迁移、不删除，不在发声页展示）；旧云端语音包（voice-cloud pack）不再作为云端发声路径；旧桥接 UI 专用接口 `/api/voice/cloud/{config,usage,test}` 已退役（410 `VOICE_CLOUD_ENDPOINT_RETIRED`；`/test` 真实合成试音入口一并下线），仅 `/api/voice/cloud/activate` 留给旧发送链路内部切路由。发声页不自动发送（结果只回 MediaRef） |
| 测试/证据 | `scripts/test-p76fix-voice-ui.mjs`（279 项新门禁：发声页源码/渲染纯新架构、4 卡来自 voiceCenter、火山备选 GET 脱敏→保存/留空不改/换密钥/清除、错误校验、非主人 403、旧发送链路同读同一份凭据回归、`cloud.minimax.tts` 默认禁用零 fetch、旧桥接 UI 接口 410；零外网/零真实付费）、`scripts/test-voice-song-adapter.mjs`（112 断言默认；`GENZAI_TEST_REAL_SONG=1` 加 2 条真实 CLI 失败映射断言）、`test-voice-local-adapter.mjs`（107）、`test-voice-cloud-adapters.mjs`（193）、`test-voice-cloud-credentials.mjs`、`test-bridge-voice-routes.mjs`、`test-capability-budget-ui.mjs`、`test-ui-render.mjs`、`test-client-contract.mjs`；证据 `_work/P76/s5/{R13,R14,R14-ACE,R15,R16}.md`、`_work/P76/fix/s3/{R1,R2,R3}.md` + `shots/`（浅/深 × 1440/1100/760：未配置 + 已配置两种夹具，overflowX=0/clipped=0） |


### 角色按场景用能力（P76-S9，R27–R28，未发布）

> 入口仍只有 `home_capability`（仅 `main`，代际 16 不变）；S9 不新增工具/页面。场景路由与可复用工作流见 `docs/cases/2026-12-20-p76-s9-orchestration.md`。

| 项 | 内容 |
| --- | --- |
| 能力卡生成器 | `src/capabilities/cards.js#formatCapabilityCards`（纯函数；默认 ≤1200 字/硬上限 1600 字）：从 `home_capability list` 的注册表+健康+主人启用/额度快照与 `declared` 未注册声明来源生成 8 能力紧凑说明；只写当前可用/何时用/付费是否启用与单位/未配置原因，不写死供应商/模型/价格，不输出 `reasons/hint/budgetHint`/适配器 id/密钥引用/路径/价格数字 |
| 同源两处 | ① `home_capability(action="list")` 返回 `card`（+ `declared`/`enabled`/`unit`/`paidReady`/`paid.capsSet`）；② 宿主能力服务 `capabilityCard()` 经 `ctx.capabilityCardFor` 传入主循环 `buildMainBootstrapPrompt`/`buildMainTickPrompt`/`buildMainResumePrompt` 的旁路 `capabilityCard`（启动/恢复/换段/每日首次完整手册与同日精简开场带卡；普通同日 tick/resume 不带；不新增 prompt-modules 段、registry 41 不变） |
| 静态引导（不写死供应商/价格） | `src/prompt-segments/main.js`（main-tools“能力/技巧”两条 + main-checklist 第 10 条：按场景选能力、未配置如实说并请主人设置/批准、不冒充、不偷偷上云、先查技巧再读按需保存、旧工具兼容）；`genzai-main` persona 源 + 生成 patch（能力路由段）；`home_capability` MCP 描述（≤180 字：先 list 看能力卡，run 按场景，本地优先/云端需主人明确且受额度） |
| 未注册声明来源（真实状态） | `PAINT_DECLARED_SOURCES`（MuzeAI 生图 `PRICE_UNKNOWN`、火山 Seedance/通义万相未配置）+ 云听音骨架（未核价 `PRICE_UNKNOWN`）只在能力卡 `declared` 里如实列为“未注册来源…不调用”，不注册适配器、零请求 |
| 场景工作流（docs/cases） | ① 看视频→观影提要点→听音转写/分离→文字整理；② 配音/唱歌/歌曲（本地说话 `speak` 可用；`song` 走 ComfyUI ACE-Step，P80 已真出 20s 歌；旧 `local.audiocpp.song` 仍因 audio.cpp 加载崩溃保持未注册，不冒充；`sing` 仍未配置；不用 speak 冒充）；③ 出图/出片（本地优先/云端需主人明确且受额度/H3 类不可取消只能等/MediaRef 入库）；④ 新软件先查技巧→桌宠授权→通用操作→回报→成功后保存技巧（不存密码/验证码/原文）；⑤ 文字整理（Qwen4 不可连接如实报因、不偷偷上云） |
| 测试/门禁 | `scripts/test-capability-cards.mjs`（能力卡纯函数/同源 list/主循环提示注入与预算/静态路由不写死供应商）、`scripts/test-s9-scenarios.mjs`（跨能力端到端与权限/额度/隔离回归） |
| 已知缺口/未验 | 未重启真实 DSH：新提示/能力卡只在离线 fake ctx/临时根验证，真机生效留 S10；真实 provider 调用/桌宠 CUA/技巧 MCP 透传仍未真机验；旧角色已自定义的 prompt-modules 静态正文不自动迁移（动态能力卡与 list.card 不受影响） |

### 视频

| 项 | 内容 |
| --- | --- |
| 入口页面 | 技能 → 视频（`video`，`plugins/dsh-genzai-sim-agi/src-ui/16z-capability-video.js` 接线 + `plugins/dsh-genzai-sim-agi/src-ui/16z-capabilities.js` 通用渲染器）；页面元信息/状态卡在 `src/capabilities/catalog.js` |
| 工具 | `video_cli`（旧入口兼容保留）；主循环可经统一入口 `home_capability` 调 `understand_video`（`local.video.pipeline`：summarize/ask/transcript/frames）与 `video`（`local.tela.h3` / `local.comfyui.paint` 出片）；`home_command`（`target=paint` 的 `paint_video`，可带 `engine`）、`home_music`（部分） |
| 配置真源 | `plugins/dsh-genzai-sim-agi/lib/video-config.js` 的 `DEFAULT_VIDEO` 加 `video.*`（`plugins/dsh-genzai-sim-agi/src-ui/05-schema.js`） |
| 数据位置 | `data/video/`（shots/videos/asr/subs/qa/clips/library.json/usage.json） |
| 代表门禁 | `plugins/dsh-genzai-sim-agi/scripts/test-video-route.mjs`、`scripts/test-video-pipeline.mjs`、`scripts/test-video-library.mjs`、`scripts/test-p54-video-ui.mjs`、`scripts/test-audio-video-adapter.mjs` |
| 已知缺口 | P76-S4：`local.video.pipeline` 已接统一入口，summarize/ask 为**抽取式**（同名字幕分段优先，否则本地 Fun-ASR 转写；不调用生成式 LLM、不编造时间码/答案；ask 抽真实关键帧为 MediaRef）；真实长视频/旧 B站观看/旧栈边车真模型未逐项复验；满数据观感未逐像素对照；页面显示名/文案 S8 统一；**P80 出片**：`local.tela.h3` 走 `paint_video engine=tela`（640×384、带声音、1–8 秒、与 ComfyUI 共用 GPU 租约），经能力入口时参数用规范名 `durationSec/resolution/generateAudio`（native 名 `size/seconds/audio` 只在 Tela 适配器内部认）；直接 CLI 已真机出片，适配器路径/取消/auto 仍未真机验 |
| P62 复用它做什么 | 不改；R12 可选本地视频（复用 GPU/时间预算） |

### 音乐

| 项 | 内容 |
| --- | --- |
| 入口页面 | 技能 → 音乐（`music`，`plugins/dsh-genzai-sim-agi/src-ui/16z-capability-music.js`）；页面元信息/状态卡在 `src/capabilities/catalog.js` |
| 工具 | `home_music`；`bili_cli` / `video_cli` 的音乐子命令；主循环可经统一入口 `home_capability` 调 `understand_audio`（`local.audiocpp.asr/sep/track`，`local.moss.diarize` 与 `local.hearttranscriptor.music` 仅在真机验证后才报 ready） |
| 配置真源 | `plugins/dsh-genzai-sim-agi/lib/music-config.js` 的 `DEFAULT_MUSIC` 加 `music.*`（`plugins/dsh-genzai-sim-agi/src-ui/05-schema.js`）；旧 `video.music.*` 只读回退 |
| 数据位置 | `data/music/`（tags/notes/usage/tts）；旧 `data/video/music` |
| 代表门禁 | `scripts/test-music-config.mjs`、`scripts/test-music-route.mjs`、`scripts/test-home-music-tool.mjs`、`scripts/test-p54-music-ui.mjs`、`scripts/test-audio-local-adapter.mjs`、`scripts/test-audio-cloud.mjs`、`scripts/test-audio-legacy-compat.mjs` |
| 已知缺口 | P76-S4：本地 Fun-ASR-Nano 转写 / FireRedVAD / Mel-Band RoFormer 分离 / ffmpeg 抽音轨已真机冒烟。**P80 S5：MOSS 分人已真跑**——合成双声线 16.11s → `speakers=[S01,S02]`、4 段带时间码，`VERIFICATION['moss-transcribe-diarize'].verified=true`（证据 `_work/P80/s5/logs/moss-smoke-*.json`，门禁 `scripts/test-p80-moss-flag.mjs` 钉住「verified 必须有真跑 pass 证据」）；隔离运行时耐久目录在本机数据盘的 `audio-models/pydeps/moss-transformers-5.6`（重启不带 env 也可）。**仍未验**：真人分人准确率（样本是合成）、长音频/噪声/重叠；HeartTranscriptor 音乐转写按既有 VERIFICATION 放行；云端 DashScope/火山一主一备未核价/未配置→不注册、不调用；`.silk` 当前无可解码器；旧 CLAP/深度听懂权重可选，未逐项复验。页面显示名仍「音乐」（S8 统一改文案） |
| P62 复用它做什么 | 不改；R12 本地创作可选 |

### 文字

| 项 | 内容 |
| --- | --- |
| 入口页面 | 技能 → 文字（`text`，`plugins/dsh-genzai-sim-agi/src-ui/16z-capability-text.js` 专用组件，GET/POST `/local-text`）；页面元信息/状态卡在 `src/capabilities/catalog.js` |
| 工具 | `home_capability`（`capability="text"`，仅 main，经统一内核/额度闸；P76-S2 起）与旧 `home_local_text`（兼容委托，仅本地免费 Qwen4/external 来源） |
| 配置/目录真源 | **模型目录、provider/model、上下文/推理强度/默认模型只来自 DSH**：宿主 `ctx.get('llm')` 的 `listProviders/listConfigurableProviders/listModels/resolveModelInfo` + `ctx.get('agentDefaultModel').currentSelection()`（`lib/capabilities/text-dsh.js`）；GENZAI 只保存 `data/capabilities/preferences.json` 的 `textAssignments`（主人可改）与 `data/capabilities/text-launcher.json`（启动器：`autoStart` 默认开、`keepAlive` 默认关、显存/内存余量阈值；不含旧可执行文件/参数）。P76-FIX-S1：DeepSeek 统一走 `deepseek-official`（`src/capabilities/text-providers.js` 真源；旧 `genzai-*` 只作读取/迁移兼容，归一为 `deepseek-official/xxx`），各子系统仍独立选 Flash/Pro 与 effort、按子系统额度账本分开记。旧 `lib/local-text.js` 配置仅只读兼容 |
| 数据位置 | `data/capabilities/{preferences.json,ledger.jsonl,tasks/,backups/,text-launcher.json,text-launcher-state.json,qwen4-launcher.log,migrations/}`；旧 `data/local-text/`（host/usage）只读兼容不搬不删；DSH profile 里旧 `genzai-*` 路由/密钥由主人自行清理，项目不再写/删 |
| 代表门禁 | `scripts/test-text-dsh-core.mjs`、`scripts/test-text-dsh-service.mjs`、`scripts/test-text-dsh-legacy.mjs`、`scripts/test-text-dsh-ui.mjs`、`scripts/test-text-dsh-ollama.mjs`、`scripts/test-qwen4-launcher.mjs`、`scripts/test-text-provider-migration.mjs`、`scripts/test-local-text-provider.mjs`、`scripts/test-local-text-tool.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-local-text-api.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-local-text-pure.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-local-text-route.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-local-text-service.mjs`、`plugins/dsh-genzai-sim-agi/scripts/test-local-text-tasks.mjs` |
| 健康/回退 | 本地免费适配器：`local.dsh.qwen4`（18200 只读探测；未连接如实 `unavailable`，真正调用前由项目受控启动器按需 `ensureReady`：并发去重→GPU 显存/内存余量+显存租约检查→直接 spawn `powershell -File start-backend.ps1`（同原 bat 参数，不走 .bat、不按镜像名结束进程、无 pause）→轮询就绪→超时/早退只清理自有进程树并冷却）；`local.dsh.ollama`（DSH live + 127.0.0.1:11434 可达且 Ollama 列出该模型才 ready；本地免费、仅文本、可分配给后台任务与角色，动态支持 DSH 目录里以后新增的 Ollama 模型）。云端 DeepSeek/MiniMax 等仅从 DSH 目录展示为备选（提供方列表只显示 live 且有真实模型者，隐藏未激活/重复入口/旧别名），未核价不进受控调用、不自动回退付费 |
| 已知缺口 / 未验 | 本轮全离线验证（fake ctx/spawn/probe/clock；未真实启动 Qwen4/Ollama、未调用付费云、未重启 DSH）；真机重启后由 lead/主人验收 Qwen4 启动/停止/重启与 Ollama 就绪显示；云端文字官方价格仍未核实 → 受控调用前 `PRICE_UNKNOWN` 零请求 |
| P62 复用它做什么 | DSH 里 live 的 Ollama 小模型（qwen2.5:7b-instruct、deepseek-r1:8b/1.5b 等）是本地免费可分配项；旧 localText 配置只读兼容；文字模型统一在 DSH 配置 |

## 4. 系统与底座

### 发布

| 项 | 内容 |
| --- | --- |
| 入口页面 | 无独立页；「更新与关于」（`about`，`plugins/dsh-genzai-sim-agi/src-ui/16c-about.js`）有版本/更新 |
| 工具 | 无 MCP 工具；脚本 `scripts/release-manifest.mjs`、`dist/installer/install.mjs`、`scripts/git-mirror.mjs` |
| 配置真源 | `package.json`（版本唯一写处）、`release/install-manifest.json`（生成物）；流程见 `docs/RELEASE.md`、`docs/VERSIONS.md` |
| 数据位置 | `release/`、`dist/installer/`；镜像 `<本机路径>`（本机） |
| 代表门禁 | `scripts/test-release-manifest.mjs`、`scripts/test-version.mjs`、`scripts/test-uninstall-safety.mjs`、`scripts/test-release-data-boundary.mjs`、`scripts/test-release-privacy.mjs` |
| 已知缺口 | 不 push/不加远端/不出安装包；发布隐私门禁（R14）只做分类放行的本机工具根，发布前用 `--strict` 逐条复核 |
| P62 复用它做什么 | R14 加 `test-release-privacy`；R15 收口打本地 tag |

### 安全

| 项 | 内容 |
| --- | --- |
| 入口页面 | 安全与隐私页（`security`，`plugins/dsh-genzai-sim-agi/src-ui/16-security.js`）；同类账号保护（`same-account`，`plugins/dsh-genzai-sim-agi/src-ui/16k-same-account.js`）；看护横幅（`plugins/dsh-genzai-sim-agi/src-ui/07a-health-banner.js`） |
| 工具 | 无角色工具；控制台动作 |
| 配置真源 | `src/config-defaults.js` 的 `security.*` / `fishGuard.*` / `promptGate.*` / `subsystems.*.enabled` 加 `plugins/dsh-genzai-sim-agi/src-ui/05-schema.js` |
| 数据位置 | `data/state/security-events*`、`data/backups/`、`data/mobile/audit.jsonl` |
| 代表门禁 | `scripts/test-security-policy.mjs`、`scripts/test-pwsh-safety.mjs`、`scripts/test-privacy-scan.mjs`、`scripts/test-release-data-boundary.mjs` |
| 已知缺口 | 外网可达探测依赖网络/真机；开发放行需主人确认 |
| P62 复用它做什么 | R14 发布隐私；R2 的 `test-pwsh-safety` 本轮已过 |

### 额度

| 项 | 内容 |
| --- | --- |
| 入口页面 | 系统 → 用量与额度（`tokens`，`plugins/dsh-genzai-sim-agi/src-ui/14-token.js`）：**P73-S9 起七张分系统卡（主循环/QQ/微信/B站/工作/画画/后台其他）** + 顶部总额 hero（含一行「当前：高峰/空闲（半价）」）、日额度（人民币/token 两套）、80% 提醒与 100% 拦截、7/30/90 天历史；**P63-R8 在 hero 下加只读周报**（本周/本月 × 各项占比 + 合计 + 日均 + 较上期 + 最贵一天；按子系统，不按角色，页面写明） |
| 工具 | `home_token`（现有工具，路由 `src/bridge/routes/social-v2-token.js`）：P73 起返回 `main/qq/wechat/bili/work/paint/other/total`（七类 + total）的 `usage/limits/ratios/gate`，另加 `alerts`（80% 项，只读）与 `peak`（峰谷，只读）；旧字段 `qq/bili/other/total` 保留。控制台见 `/api/tokens/*`；微信桶由 `genzai-wechat-*` 会话/preset/会话映射归属（`CATEGORY_SCOPES` 含 `wechat`） |
| 配置真源 | `src/token-budget.js`（`writeDailyUsage` 写全七项日快照）、`src/pricing-window.js`（峰谷唯一定义：DeepSeek 工作日 09:00–12:00 / 14:00–18:00 高峰，其余空闲半价）、`src/config-defaults.js` 的 `pricing.peak.*` / `socialV2.tokenGuard.*`；各 scope 限额存 `data/state/token-budget*.json` |
| 数据位置 | `data/state/token-usage-*.json` / 日快照（六类 + total）/ history；角色目录无。周报不新存数据，由 `/token-budget-history?days=90` 的 days 现算（`src/token-report.js`，只读） |
| 代表门禁 | `scripts/test-token-budget.mjs`、`scripts/test-pricing-window.mjs`、`scripts/test-token-usage-route.mjs`、`scripts/test-bridge-token-routes.mjs`、`scripts/test-token-economy.mjs`、`scripts/test-token-report.mjs`（P63-R7 周报纯逻辑：周/月边界、同口径上期、日均、最贵一天、90 天窗口）、`plugins/dsh-genzai-sim-agi/scripts/test-p48-ui.mjs` |
| 已知缺口 | **按角色的用量/周报未做**：现有账本没有角色归属，周报只能按子系统（页面已写明）；要按角色得先做归属。`home_token` 七项/80%/峰谷已具备，但 ta 只能从主循环那一行 `energyLine` 看见「今日主循环/总额/峰谷/睡醒」 |
| P62 复用它做什么 | **R7 已修**：`writeDailyUsage` 写全七项、`home_token` 补 `main`/`work`/`paint` + `alerts`/`peak`、`14-token.js` hero 加峰谷一行；**R11 已接**：主循环提示词 `energyLine` 直接读 `tokenBudget.snapshot()`（usage/limits/peak，与 `home_token` 同源），不新建页/工具 |
| P63-R7–R8 加运营周报 | 新 `src/token-report.js`（纯逻辑：本地周/月区间、六项合计、同口径上期、日均、最贵一天、90 天窗口）；`/token-budget-history` 响应**附带** `reports.week/month`（不新增接口/路由）；`14-token.js` hero 与六卡之间加只读 `ReportCard`（本周/本月页签只切数据不重拉，`reportHistory` 独立 90 天窗口）；不新增导航/工具，六卡与历史卡行为不变；**不按角色**（页面写明，数据没有角色归属） |

### 记忆

| 项 | 内容 |
| --- | --- |
| 入口页面 | 记忆页（`memory`，`plugins/dsh-genzai-sim-agi/src-ui/12-tabs-memory.js`，四页签）；角色之家记忆（`plugins/dsh-genzai-sim-agi/src-ui/11-persona-memory.js` / `plugins/dsh-genzai-sim-agi/src-ui/11b-memory-v2.js`） |
| 工具 | `home_memory_deep`、`home_memory_access`、`home_skill`（技巧） |
| 配置真源 | `characterHome.memory.*`（预算/`autoRecall`/`maxRecallEntries`）与 `characterHome.memory.recall.*`（主动回忆开关/条数/门槛/预算/向量默认关）加 `src/memory-digest.js` 的打分与 digest、`src/memory-recall.js` 的指针规划 |
| 数据位置 | `data/characters/<id>/memory-v2/`（short/long/key/digital-life/clarity/access）、`data/characters/<id>/subsystems/memory-access.json` |
| 代表门禁 | `scripts/test-memory-digest.mjs`、`scripts/test-memory-search.mjs`、`scripts/test-memory-recall.mjs`、`scripts/test-memory-access.mjs`、`scripts/test-memory-scope.mjs` |
| 已知缺口 | 主动回忆已实现（R9：主循环 tick/bootstrap 在**有由头且命中**时追加 1–3 行【相关旧事】指针，≤300 字、不注入正文；向量默认关，没有 provider 时退词法）；QQ 主人私聊未接（可选）；跨会话申请仍需主人 |
| P62 复用它做什么 | R8 新建 `src/memory-recall.js`（复用 `scoreLongRecall`/`tokenizeQuery`，1–3 行指针、≤300 字、不注入正文）；R9 已接 `main-runtime.memoryDigestFor`，复用 `memory-digest` 段的 `{{memoryDigest}}`，不新增段/不升 registry |

### 提示词

| 项 | 内容 |
| --- | --- |
| 入口页面 | 提示词注入页（`plugins/dsh-genzai-sim-agi/src-ui/08c-prompt-inject.js`：面/场景/段/预览） |
| 工具 | `home_prompt`（read/list） |
| 配置真源 | 段正文/定义：`src/prompt-segments/index.js`（`global/main/qq/wechat/bili/work/paint/spine.js` + `seg.js`）；九节布局：`src/prompt-segments/layouts.js`；注册表/公开 API：`src/prompt-modules.js`；类型/场景：`src/prompt-types.js`、`src/prompt-scenarios.js`（P73：registry 40 / 118 段 / 微信 18 段专属与 26 段默认布局 / 30 场景含微信 5；39→40 迁移动态见 `src/prompt-modules-store.js`）；store 归一/迁移/IO：`src/prompt-modules-store.js`（行数以 `docs/PROJECT-STATE.md` 为准）；角色覆盖在 `data/characters/<id>/prompt-modules.json` |
| 数据位置 | `data/characters/<id>/prompt-modules.json` |
| 代表门禁 | `scripts/test-prompt-modules.mjs`、`scripts/test-prompt-spec.mjs`、`scripts/test-prompt-bootstrap-address.mjs`、`scripts/test-main-spine.mjs` |
| 已知缺口 | 正文已外置（P62-R4）、布局与 store 已外置（P62-R5，均逐段/逐 case 等价）；F-C2 同会话二次交接**已做增量**（P63-R10：`handoffInjectionPlan` 判定同会话已消费 → 续接只补 ≤260 字要点，不重发脊梁/框架/工具正文；新会话/换段仍全套；没有新增 registry 段）；R1 已改 `spine-recovery` 文案；提示词注入卡 11 处原生 `confirm()` 已迁 `ConfirmModal`，同页角色卡 9 处也已迁（P62-R6），其余页未迁 |
| P62 复用它做什么 | R4 已外置 `PROMPT_SEGMENTS`（只搬不改、逐段等价）；R5 外置九节布局与 store/迁移（只搬不改）；R1 的地址门禁继续兜底 |

### 工具

| 项 | 内容 |
| --- | --- |
| 入口页面 | 系统 → 工具（`tools`，`plugins/dsh-genzai-sim-agi/src-ui/16h-tools.js`：工具面/开关/每系统可见） |
| 工具 | `src/tool-scope.js` 是**唯一真源**；`home_*` 22 个、`qq_*` 41 个、`wx_*` 19 个（仅 `wechat` profile，全名 `mcp__genzai__wx_*`）、`mcp__paint__*` 4 个、Office 8、网络 2、本地 11。`home_*` 全量：`home_character_card`、`home_inner_state`、`home_skill`、`home_skill_admin`、`home_subsystem`、`home_command`、`home_token`、`home_mailbox`、`home_prompt`、`home_language_mode`、`home_work_fs`、`home_memory_deep`、`home_memory_access`、`home_local_text`、`home_console_say`、`home_music`、`home_qq_note`、`home_wechat_note`、`home_mobile_send`、`home_pet`、`home_eye`、`home_capability`（P76-S2 统一能力入口：`list/run/status/cancel`，仅 `main`，受 `socialV2.tools.capability` 开关；角色调用能力适配器内核/额度闸的唯一入口，旧工具 `home_local_text`/`video_cli`/`home_music`/`paint_*` 保留）；`wechat` 面只放行 `wx_*` + 11 个受限 `home_*` + 只读 `web_*` + `ask_user_question`/`todo_write`（`wechatAllowedToolFor`，注册期与执行期同源） |
| 配置真源 | `src/tool-scope.js` 加 `docs/TOOL-NAMING.md`（命名规矩）；`src/config-defaults.js` 的 `tools`/`promptGate` |
| 数据位置 | 控制台 `/tools` 只读；无独立数据 |
| 代表门禁 | `scripts/test-mcp-tool-naming.mjs`、`scripts/test-preset-tools.mjs`、`scripts/test-genzai-tool-surface.mjs`、`scripts/test-capability-map.mjs` |
| 已知缺口 | 新页面/新工具缺「能力地图」登记（本门禁兜底）；工具面按 profile 隐藏 |
| P62 复用它做什么 | R3 `test-capability-map` 登记现有工具；R11 的 `sleep`/`wake` 是 `home_subsystem` 的**动作**不是新工具（已做，工具面 18 个 `home_*` 不变） |

### 数据

| 项 | 内容 |
| --- | --- |
| 入口页面 | 开关页「数据位置」卡（`overview`，`/data-home`）；安全页数据清单/导出（`security`，`plugins/dsh-genzai-sim-agi/src-ui/16-security.js`） |
| 工具 | 无；控制台动作 |
| 配置真源 | `src/data-home.js`（唯一解析：env → 门牌号 → `.genzai-home.json` → 旧布局）加 `docs/DATA-HOME.md` / `docs/DATA-BOUNDARY.md` |
| 数据位置 | `data/`（角色/记忆/配置/state）、`state/` junction、`data/backups/` |
| 代表门禁 | `scripts/test-data-home.mjs`、`scripts/test-data-inventory.mjs`、`scripts/test-privacy-data.mjs`、`scripts/test-release-data-boundary.mjs` |
| 已知缺口 | `data/` 不进 git/发布包；P62 不搬迁数据根 |
| P62 复用它做什么 | R2 已把项目内 `_work` 残留移到项目外归档（不删）；R3 只读 |

## 5. 已存在，别重造（最容易再犯的 8 个）

| 已有能力 | 位置 | P62 用它做什么 |
| --- | --- | --- |
| 用量与额度页（六卡 + 总额 + 周报） | `plugins/dsh-genzai-sim-agi/src-ui/14-token.js` | R7 已补 hero 峰谷行；P63-R8 加只读周报卡；仍不新建页/导航 |
| `home_token` | `src/bridge/routes/social-v2-token.js` | R7 已补七项 + `alerts` + `peak`；仍不新增工具 |
| 100% 主循环闸 | `src/subsystems/main-wake.js` / `src/turn-guard.js` | R11 让 `sleep`/`wake` 与它对齐，不重写闸门 |
| 群消息短时记忆 | `plugins/dsh-genzai-sim-agi/lib/mobile-groups.js` | R10 已复用：群消息仍写 `group:<roomId>`，话题只加在房间对象上，不新建存储 |
| `scoreLongRecall` | `src/memory-digest.js` | R8 词法粗筛直接复用打分，不重写检索 |
| `plan` 闹钟 | `src/bridge/routes/plan-alarms.js` | R12 用唤醒理由排到空闲/低峰，不新建调度器 |
| `gpu-lease` | `plugins/dsh-genzai-sim-agi/lib/gpu-lease.js` | R12 本地创作复用租约，不新建显存队列 |
| `console-inbox` | `src/subsystems/console-inbox.js` | R10 群投递、R12 早上汇报复用收件箱，不新建通知通道 |
| 情绪/情感（内心活动） | `src/inner-state.js` + `plugins/dsh-genzai-sim-agi/lib/inner-state.js`（服务） | **P71-S6 已接**：桌宠只读 `snapshot(运行身份)` 派生心情/表情/反应；互动事件进主循环收件箱；数值只由角色用 `home_inner_state` 更新，桌宠/主人不直接写（不要另造一套情绪/好感度） |

> 改页面/工具前若本表没写到，先补本表再动手；缺什么只写已确认的，真机/外部服务一律标「未验」。
