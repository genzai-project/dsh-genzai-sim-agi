# 角色运行层契约（ROLE-RUNTIME）

> 状态：**P74 已收口（主人 2026-12-19 明确「通过，收口」；版本与仅本地 annotated tag 以 `PROJECT-STATE.md` 为准）**。S1–S9 全部落地；S10 R31 注册表驱动架构交付 / R32 全量 QA / R33 lead 自验（`_work/P74/ACCEPT-SELF.md`；真人/长时不便利项按主人指示延后，不计通过、不阻塞收口）/ R34 无失败修复项 / R35 版本与本地 tag 收口（各阶段落地现状见 §2–§7、§13、§14；R31 交付见 §11）。
> 适用：S1 契约、S2 记忆、S3 生命总闸、S4 节律、S5 聊天/节奏、S6 群聊、S7 提示词/工具/上下文、S8 页面、S9 微信草稿实验、S10 收口。
> 会变的数字（版本、门禁条数、段数/注册表版本、工具代际、行数等）只看 `PROJECT-STATE.md`（内部资料，不随公开仓库提供）；本页不写死。
> 真源表入口：[`STANDARDS.md`](STANDARDS.md) §2；开工顺序与按需读：[`CONTEXT-MAP.md`](CONTEXT-MAP.md)。

## 0. 这份文档回答什么

P74 要把“角色怎么活、怎么等、怎么聊、记什么、带多少上下文、看得到什么工具、页面归谁”收成一套可检查的地基。本文是**目标架构与契约的唯一说明**；所有跨阶段接口、枚举、表都以它和 `src/role-runtime/` 注册表为准，不在各模块各写一份口径。

**R2 边界（必须先知道）**：

- `src/role-runtime/` 是**纯数据/纯函数骨架**（无 fs、无网络、无定时器，不读配置，不投 prompt）。
- **现有执行真源不变**：工具注册/隐藏/拒绝仍看 `src/tool-scope.js` 与各守卫；提示词仍由 `src/prompt-segments/`、`src/prompt-modules.js`、各 runtime 执行；记忆仍由 `src/memory-*.js`/`src/bridge/routes/social-v2-home-tools.js` 执行；生命/唤醒仍由 `plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/`、`src/bridge/` 执行。
- `memory-policy.js` 的策略函数语义按定稿表实现并测试；**S2/R3 起提示词注入/最近记忆、`home_memory_deep`（短/长/关键/清单/搜索/归档/数字生命卡/授权）、`qq_memory_*`、QQ/微信小抄、旧 `memory-card` 兼容读都走同一策略门面 `src/memory-policy.js`**。跨会话申请/审批（R4）与整体矩阵验证（R5）仍归 S2 后续。
- 本阶段不改 `data/`、配置、预设、schema、版本号或工具名；R3 只做写路径的附加归属元数据（手机群）与读兼容。

## 1. 目标架构（骨架）

```
人看的控制面（电脑控制台 / 手机端「ta 的房间」）
        │ 宿主 API / 手机网关（仅主人设备）
        ▼
角色运行层（宿主插件；纯契约在 src/role-runtime/）
  生命总闸 Life Gate：清醒 / 睡眠 / 闹铃 / 立刻唤醒 / 全局冻结
  节律器 Rhythm：状态心跳（零模型）+ 主循环自驱心跳
  记忆访问服务：内围 / 外围 / 真空 + 审批 + 一次性只读
  群聊策略、角色名册、额度、日程、审批、安全守卫
        │ DSH 会话事件 / prompt / 受控 HTTP
        ├──────────────────────────────┐
        ▼                              ▼
DSH 会话族（同一个人的七个面）        桥接进程（工具/数据面）
  主循环（生命总闸持有者）             事件路由器（来源登记/过滤）
  QQ 私聊/群、微信私聊/群              统一聊天引擎（等待/补发）
  B站 / 画画 / 工作（按任务）          统一发送节奏
  按角色/场景/能力装配工具面             QQ/微信运行时、手机上传
  按面按日注入手册                       MCP genzai / paint（按需）
        │ DSH session log / 原生压缩     │
        ▼                              ▼
数据与外部世界：角色目录 / DSH 会话与压缩 / 轻量工作台账 / QQ( SnowLuma )、微信助手、手机网关、工作/B站/画画适配
```

七个子系统只由 `src/subsystems/catalog.js` 定义；能力页（文字/视频/音乐）不是子系统；手机端是第二窗口与内围特例，不是第八个子系统。运行层身份/页面/profile/状态落点登记在 `src/role-runtime/catalog.js`。

## 2. 三个状态与总闸铁律

| 状态 | 归属 | 存放/持有者 | 说明 |
| --- | --- | --- | --- |
| 生命状态 | 角色级 | `<角色>/subsystems/life.json`，宿主生命服务 `plugins/dsh-genzai-sim-agi/lib/role-runtime/life-service.js` 唯一写（R7 已落；写前备份 `<角色>/backups/life/` + 原子写 + 审计） | `awake` / `sleeping`；闹铃、睡眠起始、唤醒原因同处持久化。其他代码只读（`life-store.readLifeFile`/supervisor `isLifeSleeping`）或经受权服务动作改。**R6 纯底座 `src/role-runtime/life.js`；R7 已落唯一写服务/调度/睡眠门控；真实数据里的旧 `mainEnergyMode` 未迁移（R9），也不再作为门控。** |
| 内核阶段 | 主循环会话 | 现有 `subsystems/state.json` 的 kernel（S3 保留但不再兼任“睡觉”） | `running` / `waiting` / `interrupted` / `resuming` 等；只用于回合/恢复。 |
| 聊天状态 | 每个聊天会话 | 统一聊天引擎写（S5） | `idle` / `active` / `waiting` / `followup_due` / `closed`；**绝不等于角色睡眠**。 |

**总闸铁律（P74 拍板）**：

1. 生命状态为 `sleeping` 时，除**闹铃调度**与**主人「立刻唤醒」入口**外，任何子系统都不得启动新回合、不得对外发送、不得执行新动作。
2. 睡眠期间收到的消息/事件可继续入队，但只标记待处理；醒来按来源/优先级恢复，不丢、不重复。
3. 已在途的单次原子动作到安全点收住并记录结果，不中途硬切造成重复；醒着忙/等不冻结其他面。
4. 睡眠只结束当前这一轮，**保留同一 DSH 会话与上下文**；只有 ta 自己的闹铃到点或主人点「立刻唤醒」能叫醒；主人没有“强制让 ta 睡”的入口。
5. 主循环醒着，其他面才可行动；主循环睡下，其他面全部冻结。
6. 闹铃可多个、一次性/每日重复、角色与主人（电脑/手机）可看可改可取消；不受安静时段影响；关机/退出跨过的闹铃下次启动补醒一次；允许不设闹铃无限期睡。

> 现状（R1 审计）：旧 `mainEnergyMode` 只拦少数“主动”理由，QQ/微信/B站等不查它，固定心跳/tick 仍唤醒；当前角色运行态曾出现 `sleep + kernel waiting` 混态。S3 负责用 `life.json` 生命服务替换并备份迁移旧状态，R2 不动。
>
> R6 更新：`src/role-runtime/life.js` 定义 `awake|sleeping` 两态与持久化结构（`version,state,since,sleepStartedAt,sleepReason,awakeReason,alarms[],lastWakeAt,lastAlarmFiredAt,lastWake,updatedAt`），
> 多个一次性/每日闹铃（`addAlarm/updateAlarm/cancelAlarm/listAlarms`）、按注入 IANA 时区/本地日计算下一次与最近一次到期（`nextDailyOccurrence`/`latestDailyOccurrenceAtOrBefore`）、
> `fireDueAlarms`（睡眠中多个同时到期只醒一次并消耗全部；错过多天只按最近一次到期补醒一次 `catchUp`；已醒到点只消耗不叫醒）、`enterSleep/wakeLife`（来源 `alarm|manual|owner`）、
> `nextAlarmEntry/remainingText/describeLife/lifeSnapshot`（剩余时间/提示/运行态快照；无闹铃 `remainingMs:null,infiniteSleep:true`）。纯函数：时间/时区由调用方传入；不读盘、不写盘、无定时器。
> `normalizeLife` 对缺失/损坏/未知状态一律回 `awake`，不把旧 `mainEnergyMode=sleep` 当新睡眠（`legacyMigrationHints` 只给 R9 迁移提示）。**R6 不做睡眠动作/宿主写服务/闹钟调度/全系统冻结（R7/R8/R9）。**
>
> **R7 更新（生命服务/睡眠门控/闹铃调度）**：`lib/role-runtime/life-store.js` 负责读（`normalizeLife` 容错）与唯一写（写前把旧/损坏 life.json 原样备份到 `<char>/backups/life/`，同目录临时文件 + rename 原子替换，追加 `life-*` 审计；不删正文）；`lib/role-runtime/life-service.js` 是唯一写入口：
> `start/stop/tick`（index.js 里单个 2s `setInterval`，unref；所有角色目录逐个处理）、`sleep(characterId,{alarms,reason})`、`alarmAdd/alarmUpdate/alarmCancel/alarmList`、`status/listStatus`（`lifeSnapshot` + characterId，不含路径/令牌）、`wakeNow(characterId,{by:'owner',now})`（幂等；source=owner；只接受 owner，角色/main 调用 → `LIFE_WAKE_FORBIDDEN`）。
> **角色动作**（`home_subsystem`，仅主循环）：`sleep`（可带 `changes.alarms` 一次设多个一次性/每日闹铃；只改 life.state=sleeping 与闹铃，**不改 kernel.phase、不结束/不新建会话、不删上下文**；返回 hint 要求本轮收尾）；`alarm-add/update/cancel/list`（`changes` 为闹铃字段/修改；`alarmId` 指定；过去时间/非法/不存在/超上限返回 `ALARM_*` 结构化错误且不改 life）；**`wake` 已从工具 enum 删除**，桥接收到旧 `wake` → `403 LIFE_WAKE_FORBIDDEN`（角色不能自己醒；醒来只有自己的闹铃到点或主人立刻唤醒）。
> **写入通道**：桥接 `src/bridge/routes/subsystems.js` 不直接写 life.json：写 `state.lifeIntent={id,action,by:'main',payload,at,expiresAt}` 并轮询 `state.lifeIntentResult`（≤4.5s；过期/无宿主 → `LIFE_SERVICE_UNAVAILABLE`/`LIFE_INTENT_EXPIRED`，状态不变）；宿主 tick 消费意图（过期/`wakeNow` 意图被拒）→ 服务唯一写 → 结果回 state。
> **睡眠门控（life 是唯一真源，旧 mainEnergyMode 不再作门控）**：`wakeMain` 在 `life.state=sleeping` 时对**所有** reason 返回 `{ok:false,skipped:'sleep',mode:'sleep'}`（不入槽/不 prompt/不写 mainWakeAt）；`deliverPendingWake` 不清槽、不投递（`action:'sleep-defer'`，R8 接耐久队列）；`deliverConsole` 只入队（消息仍写 console-inbox；返回 `{ok:true,mode:'queued',deferred:true,sleep:true}`）；`kernelPump`/`tickMain`/`mainOfflineWatchdog`/`maybeRecoverStuckTurn`/`enforceSoftTurnLimit`/`enforceTurnLimit`/self-work/intent 定时路径睡眠中一律跳过；`startMain` 在睡眠中只恢复会话映射/runtime、**不投 bootstrap/resume prompt**。`wakeMain` 合法唤醒只来自 life-service（先把 life 置 awake 再调）：闹铃 → `reason:'plan'`，detail `【闹铃】「标签」到点了（错过补醒一次）…`；主人立刻唤醒 → `reason:'manual'`，detail `【主人立刻唤醒】…`；`deliverPendingWake` 给同会话 prompt 首行加 `【闹铃醒来】/【主人立刻唤醒】`（旧规划提醒的 plan detail 不加闹铃前缀）。事件化 wait 活跃时由既有 R6 通道 poke `mainWakeAt+mainWakeReason=plan|manual` → wait 返回 `alarm`/`owner-wake`；无 wait/lease 时 `wakeMain → sessions.prompt(同一 sessionId)`；若 `MAIN_NOT_RUNNING` 则 `recoverMain`（`supervisor.reconcile` 现成路径）后重试一次。
> **闹铃调度**：`lifeService.tick` 消费 `lifeIntent` 后对每个角色 `fireDueAlarms({now,timeZone})`：睡眠中多个同时到期只醒一次并全部消耗；已醒只消耗/推进不叫醒；错过多天只按最近一次到期补醒一次（catchUp）；不受安静时段影响；无闹铃允许无限睡（零唤醒）。旧 `lib/plan-alarms.js` 注入 `isSleeping`：睡眠中 `skipped:'sleep'`（不 wakeMain、不回落 QQ）；醒着仍走主循环 `wakeMain('plan')` 作为规划提醒（不是 ta 设的闹铃）。
> **工具代际**：`TOOL_GENERATION` 11→12（`home_subsystem` 动作/schema 变化 → 旧主循环会话下次启动按既有代际语义退役，避免幽灵 schema；文档/PROJECT-STATE/测试同步）。**R7 不做**：R8 的全系统冻结/队列恢复/主人控制面 HTTP 路由/手机端/SSE；R9 旧 `mainEnergyMode` 真实数据迁移；真实 `data/`/`config.json`/`~/.dsh` 未动、未重启。
>
> **R8 更新（全系统冻结 + 耐久队列 + 主人控制面后端）**：跨进程只读门控 `src/life-gate.js`（读 `<charDir>/subsystems/life.json` 经 `normalizeLife`；缺失/损坏 → awake 不冻结；`LIFE_SLEEPING` 403 拒绝体，不含路径/令牌）。
> **冻结接线**：`genzai-tool-restrict.mjs` 执行期工具守卫在 life=sleeping 时只放行 `home_subsystem(status/wait/alarm-list/sleep/alarm-*)` 与只读类 home_* 的读动作，其它工具（QQ/微信发送、wx_*、B站/工作/画画/开发、CUA、命令表写入、inner-state 写…）一律返回 `LIFE_SLEEPING`（纯决策 `sleepingToolDecision` 可单测）；桥接 QQ：`src/bridge/routes/send.js#send` 在真正发送前读 life 拒绝（`lifeSleepingDenial`），`src/bridge/prompt.js` 的 `deliverPrompt/deliverPromptNow` 在睡眠时不投 DSH prompt（`skipped:'sleep'`）；桥接微信 runtime：`tick` 在 life=sleeping 时跳过 `processWechatOutbox`（outbox 保留待发，醒来再处理）并跳过全部到点 `deliverWake`（只收消息/去重/入 unread），`wechat/tool-routes.js#tool` 对 wx_* 一律 `403 LIFE_SLEEPING`；宿主 supervisor：`reconcileDispatched` 睡眠不派发 QQ/微信/B站 planned 命令，`scheduler.js#tick/promptBili`（B站调度）、`supervisor/work.js#startWork`、`supervisor/paint.js#startPaint` 睡眠时 `skipped:'sleep'` 不新起回合/阶段（命令/队列/状态保留，醒来后 reconcile/调度正常恢复）；R7 已有 `deliverConsole` 只入队、self-work/intent sleep-defer、plan-alarms skipped sleep。
> **耐久队列**：`src/subsystems/main-wake-queue.js`（纯逻辑：`normalizeMainWakeQueue/enqueueMainWake/takeMainWakeBatch`，上限 50、同 reason+detail 60s 合并计数）。`wakeMain` 睡眠时把唤醒落 `state.mainWakeQueue`；`deliverPendingWake` 睡眠时把内存 wakeGate 待投项迁入 `state.mainWakeQueue` 并清槽（不再依赖会 stale 的内存槽）；宿主醒来（life-service `deliverWake` 成功）经 `onWake` → `supervisor.replayMainWakeQueue(characterId)` 逐条（每次 1 条、≤8）按入队顺序重放；忙/又睡则放回队首不丢；console-inbox/mailbox/inbox/commands/微信 unread/outbox 等原有持久队列不动，醒来后 wait/reconcile/微信 tick 恢复处理（不双发）。
> **睡眠主回合收束**：`life.service.tick` 在 `sleep` 意图成功后 `await onSleep({characterId})` → `supervisor.endMainTurnForSleep(characterId)` → `sessions.cancel(同一 sessionId)`、`turn.active=false`、审计 `main-sleep-turn-end`（不换/不删会话、不产生额外模型回复）；events/lease 两种等待模式相同（wait sleeping 保持/断开清理；leases 由桥接清理）。后续闹铃/主人唤醒同会话继续。
> **主人控制面后端**（UI 留 S8）：宿主 `life-service` 增加 owner 受权方法 `ownerAlarmAdd/Update/Cancel/List`（`by:'owner'`；sleep 仍仅 main）、`wakeNow(by:'owner')`、`queueSummary`（`status/listStatus` 带 `queues` 计数：console/mailbox/requests/commands/wakeQueue，无正文/路径/令牌），意图通道支持 `by:'owner'` 的 `wake-now`（main 调被拒 `LIFE_WAKE_FORBIDDEN`）与 `alarm-*`。桌面桥接 console 路由 `GET /api/life`（状态/闹铃/队列计数）与 `POST /api/life`（`status|wake-now|alarm-add|alarm-update|alarm-cancel|alarm-list`）：挂 `src/bridge/routes/life.js`（console-boot 注入，route-assembly `lifeRoutes`），沿用 console-server 的 x-console-token 鉴权，并在 handler 内拒绝携带 `x-agent-token` 的智能体调用（`403 CONSOLE_ONLY`）；动作写 `state.lifeIntent{by:'owner'}` 由宿主唯一写并回 `lifeIntentResult`。宿主既有 `/api/subsystems` 的 `wake-main` 动作：当前角色 life=sleeping 时走 `supervisor.lifeWakeNow(id)` → `lifeService.wakeNow(by:'owner')`（真正醒来、同会话继续）；醒着保留 `wakeMain({reason:'manual'})` 叫一下语义。手机网关（既有配对设备加密信封 `actionHandler`）：`life.status / life.wakeNow / life.alarmAdd / life.alarmUpdate / life.alarmCancel / life.alarmList`（`lib/mobile-life.js`，经 owner 受权方法；仅元数据/闹铃，审计只记动作/ok/alarmId）。
> **R8 不做/未决**：R9 旧 `mainEnergyMode` 数据迁移；S4 心跳；S8 UI 视觉；QQ unread 在醒来后的“自动重投”仅靠后续新入站/既有 wake 流程（未做一次醒后主动扫全部 unread 重排）；微信 `deliverWake` 由 tick 睡眠分支整体跳过、醒来下一拍自然恢复；桥接发送面仅覆盖 `/api/send/*`（文本/媒体面）与 prompt 投递、wx_* 工具路由，其它直发旁路（若有）需 R9/验收核对；主人桌面/手机 UI 按钮与鉴权到路由的端到端真机待验。
>
> **R9 更新（旁路关闭 + 醒后恢复 + 迁移代码）**：桥接 `route-assembly.js` 统一把出站 POST 路由（`/api/send/{group,private,reply,voice}`、`/api/socialV2/send-{message,burst,poke,sticker,voice}`、`/api/voice/send`、`/api/subsystems/dispatch`、`/api/bili/{share-now,dynamics/poll}`、`/api/test-send`、`/api/plan-alarms/wake`）包一层 `deps.lifeGate(req,url)`（console-boot 注入：读 body.key/当前角色目录的 life → `lifeSleepingDenial`），命中即 403 且**不调用 handler**（不写发送记录/outbox/不调网关）；`/api/life` 主人控制面不在该列表。B站/work/paint 既有调度入口门控 + 上述 dispatch/分享/动态路由门控；reconcile 仍唯一派单方且睡眠不派发。  
>
> **R10 更新（节律器纯逻辑）**：新增 `src/role-runtime/rhythm.js`（纯函数：无 import/fs/网络/定时器、不读真实时钟/配置/数据，时间与配置由调用方传入；`index.js` 再导出）。三层节拍：`stateHeartbeat`/`tickRhythm.stateBeat` 状态心跳只更新 `lastStateAt`/计数（`action` 仅 `none|state`、`wake:false`，零模型）；`planRhythm(state, inputs)` 的 `action` 仅 `none|self|active`，只有 `self|active` 会 `wake:true` 并给出目录事件 `rhythm.self-heartbeat`/`rhythm.active-heartbeat`。默认：self 30 分钟（可调 5–720）、active 7.5 分钟（可调 5–10）、状态心跳 45 秒（30–60）、真实事件冷却/合并窗 5 分钟（可调 0–24h）、预算阈值 0、安静时段空、enabled=true；`normalizeRhythmConfig` 坏值回默认/fail-safe，`validateRhythmConfig` 逐字段报错，`adjustRhythmCadence` 仅接受 `selfMinutes`/`activeMinutes`，值变化时把该层 `adjusted*At` 记为 now（下一次 = max(上次节拍, 调整时刻) + 新间隔，不立即触发）。门控（不满足即 `action:'none'`、`wake:false`、不入队）：非 `surface:'main'`、`lifeState!=='awake'`、`enabled:false`、预算未知或不大于阈值、安静时段（按调用方时区、可跨午夜）、真实事件冷却窗内（`noteRhythmRealEvent`/`inputs.lastRealActivityAt` 记录）、时钟回拨（24h 内保守不触发）/异常未来锚点（清零并从 now 重排一整段）、未到点。`hasActiveWork===true` 时唯一候选 active，否则回落 self；任一模型节拍写 `lastBeatAt`，同一时刻最多一个；新状态只在 `changedState`（不修改入参），R11 持久化它即可重复调用/跨重启不重复。节律包 `buildRhythmPacket`/`renderRhythmPacket`：固定 ≤600 字、事项 ≤5、活跃任务 ≤3、固定声明“这是你留给自己的心跳，不是主人/别人来找你。”与自愿选项（继续等/学一点/推进一小步/设提醒/调整节奏/什么都不做），无输入显示暂无/无/未提供，输入摘要中的“主人说/新消息/有人找你”被中性改写；不读盘、不建第二套记忆/情绪。**R10 不接线**：不改 supervisor/运行时/工具/schema/提示词/配置/真实数据；`event-catalog` 既有 `rhythm.*` 登记不改；宿主节律器/持久化/wakeMain/旧 5 分钟心跳与 tick/think 退场/配置与角色可调入口留 R11。证据 `_work/P74/s4/R10.md`，测试 `test-role-rhythm`。
>
> **R11 更新（节律接线 + 旧心跳退场）**：新增宿主 `lib/role-runtime/rhythm-service.js`（`createRhythmService`，唯一调用方；由 `life-service` 同一个 2 秒 tick 的 `onTick` 驱动，不新建定时器）与 `lib/role-runtime/rhythm-store.js`（`<角色>/subsystems/rhythm.json` 原子写；读取损坏→安全默认，首次覆盖前把原文备份到 `<角色>/backups/rhythm/`；文件只含时间戳/计数/角色 id）。输入口径：`surface:'main'`；`lifeState` 读 life 真源；配置读 `subsystems.main.rhythm`（`quietHours` 空则沿用 `quietStart/quietEnd`）；`budgetRemaining` 来自 `tokenBudget.snapshot()`（total 优先其次 main；token 上限优先其次人民币；都未设上限视为充足；服务异常→未知保守跳过）；`hasActiveWork` 只认真实激活的自选任务（self-work `status==='woke'`）与 inner-state 计划 `status==='doing'`（open 只进节律包事项）；`lastRealActivityAt = max(rhythm.lastRealEventAt, subsystem state.mainLastEventAt/mainLastRealActivityAt/lifeLastWake.at, life.json lastWakeAt)`（真实事件/控制在唤醒投递前写 `mainLastRealActivityAt`；节律自己的唤醒不刷新它）。每 tick 调 `tickRhythm`：状态心跳只更新 `lastStateAt/stateBeatCount`（零模型）；仅 `action==='self'|'active'` 才先持久化 `changedState` 再 `wakeMain({characterId, reason:'rhythm-self'|'rhythm-active', detail: 节律包})`；若 `MAIN_NOT_RUNNING` 走 `recoverMain` 后重试一次。被拦（睡眠/禁用/安静/预算/冷却/非主循环/未到点）不调 `wakeMain`、不写 `mainWakeQueue`/console；`wakeMain` 对 rhythm 理由在睡眠时直接 `skipped:'sleep',queued:false`、已有 pending 或回合正忙不合并/不 steer、投递未成功即清掉自己的待投项（下次按新状态重算）；`deliverPendingWake` 睡眠分支对 rhythm 待投项丢弃、`replayMainWakeQueue` 跳过旧 rhythm/退役理由，不堆积。**主循环专属心跳唤醒**：`WAKE_REASONS` 新增 `rhythm-self`/`rhythm-active`（优先级 27/28，高于 self/intent、低于 resume/真实事件），`RETIRED_WAKE_REASONS = tick/think/heartbeat/offline-resume/recall` 在 `wakeMain` 直接 `skipped:'retired-reason'`（不入槽/不入队/不 prompt）；`WAKE_REASON_EVENT_IDS` 映射到 `rhythm.self-heartbeat`/`rhythm.active-heartbeat` 并更新 `event-catalog` 的 producers/current。等待中：poke 写 `state.mainWakeDetail`，`mainWakePokeEvent('rhythm-self'|'rhythm-active')='rhythm'`，桥接 `waitForMainEvent` 返回 `{event:'rhythm', kind:'self'|'active', detail, packet, hint}`（MCP 原样 JSON 回给模型，同一回合继续）；非等待时 `deliverPendingWake` 走专属 rhythm 分支：`buildMainTickPrompt({reason, rhythmBlock: detail})` 同一 DSH 会话 `queue` 投递（`REASON_LABELS` 为「自驱心跳（你留给自己的心跳）」/「有活心跳…」；节律包旁路 ≤600 字、计入既有 maxChars 预算；不新增提示词段、不冒充 console/工作/主人事件）。**角色可调**：`home_subsystem(action='set-rhythm', changes={selfMinutes?, activeMinutes?})` 仅主循环 token（MCP schema/桥接）；桥接写 `state.rhythmIntent` 并轮询 `rhythmIntentResult`，宿主 rhythm-service 用 `adjustRhythmCadence` 校验（仅 selfMinutes 5–720 / activeMinutes 5–10），通过后先保存 `subsystems.main.rhythm` 的 cadence（宿主 `saveQqConfig`，仅这两字段；与 supervisor 的 `readQqConfig().config.subsystems` 同源）再写 rhythm.json 锚点；`enabled` 是主人总开关，角色改它返回 `RHYTHM_ENABLED_OWNER_ONLY`（403）；非 main 返回 `RHYTHM_MAIN_ONLY`；坏值 `RHYTHM_CADENCE_INVALID`；旧 `set-heartbeat` 返回 410 `HEARTBEAT_RETIRED` 并提示改用 `set-rhythm`。**配置**：`subsystems.main.rhythm = RHYTHM_DEFAULTS`（enabled true、selfMinutes 30、activeMinutes 7.5、stateIntervalSeconds 45、quietHours []、minBudgetRemaining 0、realEventCooldownMs 300000）；`config.example.json` 由模板生成，`test-config-keys` 增 7 个键。**旧源退场**：`kernelPump` waiting 分支只返回 `skipped:'waiting-events'`（不再生成/记录/ poke 旧 5 分钟心跳）；非驻留 `tickMain` 不再 tick/think/“没活也回 wait”定时唤醒；`mainOfflineWatchdog` 只清计时并返回 `skipped:'retired-offline-resume'`（异常中断仍由 `kernelPump` 的 `planAutoResume` 处理）；`heartbeatView/heartbeatBackoff` 仅保留 consoleState/mainStatus 展示；`energy.js` 的 `PROACTIVE_WAKE_REASONS` 只剩 `rhythm-self/rhythm-active/self/intent`（展示/兼容；life 是唯一睡眠门控）；自选任务 `self` 与默认关的 `intent` 到点仍是独立真实事件源（不冒充节律；睡眠按 R8 只入耐久队列）；`src/prompt-segments/main.js` 的工具速查/事件列表改为 `set-rhythm` 与 `rhythm`；当时工具代际 16（P76-S2 新增仅 main 的统一能力入口 `home_capability`；旧版 15 为 P74-S7 R22/R23 动态工具面/checkpoint；14 为 P74-R11）／旧主循环会话下次启动自动退役）。`supervisor.rhythmStatus(characterId)` 提供只读快照（config 摘要 + 时间/计数），`mainStatus`/`consoleState` 带 `rhythm` 字段。证据 `_work/P74/s4/R11.md`，测试 `test-main-rhythm`（另有 `test-main-wait-events` 覆盖 rhythm 帧）。**R11 不做**：真实 `data/`/`config.json` 不改、不重启、不真机验证（R33）；UI 参数中心/页面留 S8；提示词统一精简留 S7。
>
> **工具守卫多角色**：`pickCharacterDirForSession(sessionId, entries)`（各角色 `state.sessions` 精确匹配 + 会话名已知角色 id 最长匹配）→ `resolveLifeDirForToolCall(exec.agent.session.id,{entries,currentDir})`，守卫按本次调用所属角色读 life，解析不到才回退当前角色（保守）；A 睡只拒 A、B 醒正常。  
> **QQ 醒后恢复**：`prompt.js` 睡眠返回 `{ok:true, skipped:'sleep', deferred:true, code:'LIFE_SLEEPING'}`；`wake.js` 收到 `skipped==='sleep'` 时清 pending 标记并按 key 保持单一个 15s `unref` 重试定时器（`lifeWakeRetryTimers`）重发 `sendWakePromptV2(key,reason)`，醒来无需新消息即按原防抢话/冷却/去重恢复投递。**微信醒后恢复**：睡眠期间 ingest/scheduleWake 写入的持久 `chat.wake`（含已过 dueAt）保留；tick 睡眠跳过 outbox/到点循环（`result.lifeDeferred=true`），醒来第一拍由原到点唤醒循环按防抖/限频/无在途 turn 投递（无需新消息、不额外重排、不破坏群普通消息不唤醒策略；outbox 醒来按原顺序继续）。  
> **旧 `mainEnergyMode` 迁移代码**：`life-store.js#migrateLegacyLife` + `life-service.js#migrateLegacy`（`start()` 时 `autoMigrate` 默认开、幂等）：有 life.json 绝不覆盖；无 life 且有旧字段 → 原样备份 `state.json` 到 `<char>/backups/life/legacy-state-*.json`（备份失败 `LEGACY_BACKUP_FAILED` 不写 life/不改 state）→ 写 life 初始 **awake**（旧 sleep 不隐式带入）→ state 追加 `lifeLegacyMigrated{at,from,backup}`（旧字段/旧审计保留）→ 审计 `life-migrate-legacy`。dryRun 只读；真实数据本轮只做只读预览（`_work/P74/s3/R9-MIGRATION-PREVIEW.md`：`char-mw0l2w0q` would-migrate、`p59` skip），**R33 重启后首次自动执行**。`energy.js` 只保留展示/兼容（无写入/门控活性路径；第二睡眠真源已无）。**R9 仍留**：R33 真机验收、旧文档批量清理/S10 收口、S4 心跳、CHANGELOG 留 S10；残余限制见 `_work/P74/s3/R9.md`。
>
> **R30 修复（真机回归：主循环旧“卡住自动 safe steer”退场 + 等待返回刷新进展时钟）**：真机 2026-12-19 11:02–11:22 主循环常驻同一回合经事件化长等待 13+ 分钟，rhythm 事件让 `wait` 返回并清 `mainWaitingSince/mainWaitEventDriven` 后 2 秒，旧看门狗 `maybeRecoverStuckTurn` 以 stale 的 `kernel.lastProgressAt`/`turnStartedAt` 误判“无进展”，自动 steer 了 `STUCK_STEER_TEXT`（“你好像卡住了，先收一下当前回合…写交接结束”）。修复：① **旧自动 safe steer 对主循环硬停用**——`reconcile.js#maybeRecoverStuckTurnUnscoped` 固定传 `autoSteerStuck:false`（即使旧配置/旧 state `kernel.autoSteerStuck:true` 也不再自动发、不写 `turn-stuck/safe` 审计）；`src/subsystems/config.js` 默认 `autoSteerStuck` 改 `false`（旧配置键/结构/`normalizeKernelConfig` 读取兼容保留；`energy.js` 之外无第二个门控）；纯函数 `planTurnRecovery` 契约不变（手动/显式档位仍可单测）。② **旧 2 小时软提醒（`enforceSoftTurnLimit`：写交接/收尾 steer）对主循环退场**——恒返回 `false`、不 prompt 不审计（配置键 `kernel.softTurnLimitMs` 与 `softTurnLimitDecision` 纯函数保留兼容/单测）。③ **保留**：主人手动“收一下”（`mainRecoverRequest.mode='safe'` → `sessions.prompt(..., STUCK_STEER_TEXT, {mode:'steer'})`，手动 safe 不受自动 `stuckEpisodeAt` 阻挡，不再被判 `already-safe/busy`，执行后清请求；手动说明/按钮文案不变）；手动 restart（cancel 同会话 + resume）；显式开启的 `autoRestartStuck`（默认关）恢复窗口后仍按原契约自动 restart；`STUCK_STEER_TEXT` 原文/`turn-stuck` 观测字段保留。④ **进展时钟刷新（不再靠瞬时 `mainWaitingSince`）**：桥接 `src/bridge/routes/subsystems.js` 的 `waitForMainEvent`——进入等待（`mainWaitingSince=startedAt` 同一次写）把 `state.kernel.lastProgressAt` 置为 `startedAt`；等待以真实事件返回时（`recordWaitStat` 同一次写）若 `ok!==false` 把 `kernel.lastProgressAt=now()`；客户端断开/取消清理等待状态时也刷新 `lastProgressAt=now()`（与 wait 指标/清状态共写，不增加写次数、不改变 wait 返回形状）；宿主 `main-loop.js#observeMainEvent` 对 `turn/start`、`assistant/message|attempt`、工具等任何非 `turn/end` 会话事件刷新 `kernel.lastProgressAt`（3 秒节流）。因此跨多个 wait call 的常驻 turn 不累积成假 idle，返回后立刻 tick 也不会用旧 `turnStartedAt` 判卡住。只改主循环；QQ/微信独立 turn timeout 不动（由 S5 负责）。回归见 `scripts/test-main-watchdog-r30.mjs`（37 项）与 `scripts/test-turn-watchdog.mjs`（宿主段按有意行为更新：自动 safe 退场/手动 safe 仍在）；证据 `_work/P74/s3/R30-fix-main-watchdog.md`。**残余**：`autoRestartStuck` 显式开启时若主循环长时间无事件且非等待仍会自动 restart（默认关，按原契约）；旧 `turn-stuck` 纯函数/观测仍存在但不再自动 steer。

## 3. 事件流与事件源目录

统一目录：`src/role-runtime/event-catalog.js`（目标语义，**不是现役路由**）。每个事件登记：

| 字段 | 含义 |
| --- | --- |
| `id` / `label` | 稳定 id 与中文名（唯一） |
| `group` | owner / command / approval / mailbox / self / rhythm / alarm / system / conversation / subsystem / memory / notice / legacy |
| `target` | `main` / `chat.qq` / `chat.wechat` / `bili` / `work` / `paint` / `none` |
| `awake` | 清醒目标策略：`wake`（唤起/产生目标模型回合）、`observe`（只记状态/账，不调模型）、`none`（不是唤醒源） |
| `sleeping` | 睡眠目标策略：`wake`（仅主人立刻唤醒与 ta 的闹铃）、`queue`（只入队，醒后投）、`observe`（只记状态）、`drop`（不投不唤醒） |
| `status` | `active`（目标要保留/实现）、`merge`（并入 `mergedInto` 的事件/引擎）、`retire`（退场，不得再作为唤醒源） |
| `producers[]` / `plannedProducer` | 当前产生它的真实源码文件/计划落点（门禁核对文件存在） |
| `promptTag` / `coalesce` / `current` / `note` | 提示词标签/合并建议、R1 现状、目标说明 |
| 映射表 | `WAKE_REASON_EVENT_IDS`（现有 `wakeMain` 理由→事件）、`WAIT_EVENT_EVENT_IDS`（R6 起 wait 返回帧→事件：`owner-code,console,request,command,memory-forget,mailbox,owner-wake,alarm,lease`） |

`merge`/`retire` 项的目标策略一律**不唤醒**（`awake='none'`，`sleeping` 只能 `drop`/`observe`）；`scripts/test-role-architecture.mjs` 会检查。当前等待映射与 `waitForMainEvent` 源码逐项对齐，`wakeMain` 的 `WAKE_REASONS` 与 `energy.js` 的主动集合也逐项映射，改代码漏改目录会红。

**目标事件的主干**（完整 47 项见目录；这里只列路由原则）：

- **清醒会真正叫醒的**：主人在电脑/手机控制台说话、手机私聊/手机群、桌宠电脑任务、明确发给主循环的请求/审批/命令/留言/工作结果、ta 自己的自选任务到点、主循环自驱/有活心跳、自己的闹铃、异常恢复（只在异常）；聊天面各自入站按统一聊天引擎与群策略开始/继续；B站/工作/画画派单按各面策略启动。
- **只记录、绝不叫模型的**：状态心跳（时间/待办/上次活动）、健康看护、安全事件、桌宠普通互动（入队不主动叫醒）。
- **退场/并入的旧源**：原始“记忆有更新”、wait 超时返回、旧 5 分钟 wait/kernelPump 心跳、离线看门狗“快去 wait”、旧 tick/think、旧 watchdog、`recall`（只声明无生产者）、固定 30/35 万自动交接、自驱/意图块伪装主人 `console`、后台记忆整理单独叫醒、mailbox 的内部催促型通知（并入正式留言）。
- **睡眠只允许两类 `wake`**：`owner.wake-now`（主人本人桌面/手机立刻唤醒）与 `alarm.due`（统一持久闹铃）；其它一律 `queue`/`observe`/`drop`。

**主循环等待（P74 R6 已实现）**：`home_subsystem(action="wait")` 只在真实事件返回（`owner-code/console/request/command/memory-forget/mailbox/owner-wake/alarm`）；
`timeout`、`heartbeat`、`memory`、无类型 `manual` 不再返回（源码集合与 `WAIT_EVENT_EVENT_IDS` 逐项对齐，`test-role-architecture` 钉住）。`timeoutMs` 参数/schema 原样兼容，仅记 `state.mainWaitTimeoutMs` 作观测，不再是期限。
`mailbox` 过滤 `from:"supervisor"` 的内部催促/整理草稿（目录 `mailbox.system-nudge`/`memory.consolidation-result` 为 merge）。
**通道**：主方案 = 长轮询（`events`）——`genzai-main` 预设 `mcp-genzai.toolCallTimeoutMs` 放大为 Node/DSH 定时器上限内的大值（见 `_work/P74/s3/R6-TRANSPORT.md`），MCP 侧 `home_subsystem(wait)` 用 `node:http` 长轮询并传播 `extra.signal` 取消；桥接每 `(角色目录,characterId)` 只允许一个 wait（并发 → `409 MAIN_WAIT_BUSY`），`req/res close` 立即清 `mainWaitingSince/mainWaitEventDriven`。
**回退** = 等待租约（`subsystems.main.waitMode="lease"` 或 `GENZAI_MAIN_WAIT_MODE=lease`）：wait 登记 `state.mainWaitLease` 后返回 `event:"lease"`（本轮收尾，不是事件源/不唤醒），桥接单定时器探针在真实事件（owner-code/request/command/memory-forget/mailbox；console 由宿主 `deliverConsole`）到来时写 `mainLeaseWake`，宿主 `kernelPump` 调 `wakeMain` 用 `sessions.prompt` 唤回**同一 DSH 会话**；下一次 wait 先取走待处理事件并清旧租约（不丢不重）。
**旧 supervisor 豁免（必要接线）**：`state.mainWaitEventDriven=true` 时 `decideTurnStuck` 返回 `waiting-events`（不再 2×timeout+60s steer/restart）；`enforceSoftTurnLimit` 在 `mainWaitingSince>0 / mainWaitEventDriven / mainWaitLease` 时跳过旧“2 小时写交接”软提醒；`mainWaitLease` 活跃时 `kernelPump` 只处理 `mainLeaseWake` 或返回 `skipped:"wait-lease"`，离线看门狗/非驻留 `tickMain` 不拉回。
**生命状态只读**：wait 读 `life.json`（缺失/损坏 → awake）；`state:"sleeping"` 时不交付排队事件、不登记租约、保持到断开——完整睡眠/闹铃/冻结在 R7/R8。宿主 poke 现在带 `state.mainWakeReason`：仅 `manual`→`owner-wake`、`plan`→`alarm`；其余（心跳/tick/think/self/intent/resume/offline-resume/…）只清水位不返回。
**R7 补充（唤醒帧）**：wait 仍只返回 R6 的 9 个帧名；`owner-wake`（mainWakeReason=manual，含 life-service `wakeNow` 的 poke）与 `alarm`（mainWakeReason=plan，含 life-service 闹铃与旧规划闹钟的 poke）现在有真实生产者；`sleeping` 时 wait 不交付排队事件、不登记租约（保持到断开）；醒来后才交付睡中排队的 console/mailbox 等（不丢）。完整唤醒链：`fireDueAlarms → life awake → wakeMain → (wait 活跃: poke mainWakeAt/reason) / (无 wait: deliverPendingWake → sessions.prompt 同一会话，首行【闹铃醒来】/【主人立刻唤醒】)`。
**未变/后续**：自驱/意图块仍由 `console-inbox` 交付（`console.self-work-block` 去伪装留 S4/R11）；提示词正文（旧 sleep 说明的最小同步留 S7，工具描述已准确）/版本未改；真实 `data/` 与 `~/.dsh` 未动、未重启任何进程（`_work/P74/s3/R6-TRANSPORT.md` §4 列 T1–T10 真机验收项；R7 真机项见 `_work/P74/s3/R7.md`）。

## 4. 记忆边界（三层定稿）

策略模块：`src/role-runtime/memory-policy.js`（纯函数：三层矩阵 + 存储键/读者解析）。运行时门面 `src/memory-policy.js`：re-export 策略 + 读盘后的真空内容扫描（`hasVacuumSecret`/`stripVacuumSecrets`）与小抄/归档判定。**三层**是权限/可见性维度：`inner` 内围 / `outer` 外围 / `vacuum` 真空；**不替代** memory-v2 的短时/长时/关键存储层。

- `classify(input, {reader})`：输入是定稿 13 行分类 id / kind 别名 / `{classId|kind}`，返回 `{classId,label,kind,layer,rule}`；未知返回 `null`，不默认内围。
- `canRead(reader, target, {mode:'default'|'on-demand'|'approved-once', approved, sessionKey, recordSessionKey, channel})`：权限判断；未知读者/分类/缺会话键一律拒绝。
- `isDefaultInjectable(reader, target, options)`：是否默认注入/自动带进上下文（只 `always`/`default` 路径；公开外围与按需读不算默认注入）。
- `accessRoute(reader, target, options)`：`always` / `default` / `on-demand` / `approved-once` / `never`；`APPROVAL_MATRIX` 给出读者类别 × 13 行的访问路径。
- 读者/场景同轴枚举：`main`、`owner-console`、`owner-mobile-room`、`owner-qq-private`、`owner-wechat-private`、`qq-private`、`qq-group`、`wechat-private`、`wechat-group`、`work`、`bili`、`paint`。**管理员私聊只指主人本人**（QQ、微信、电脑/手机控制台）；其他配置为管理员的账号按普通人处理。
- R3 接入：`resolveMemoryReader(principal, key)` 把当前请求/存储 key 解析成策略读者（普通 QQ/微信私聊与群用 `qq-private`/`qq-group`/`wechat-*`；`default` 时只本会话；主循环现有 `home_memory_deep` 入口传 `mode:'on-demand'`）；`classifyStoredScope(scope, {writer})` 把存储 scope 归到 13 行（`inner:inner-life`/`inner:owner-words`/`inner:mobile-room`/`inner:main-console-control`、`work`/`bili`/`pet`/`paint`= `outer.work-progress` 且按 surface 只给本人、`wechat:...`/`private:`/`group:`= 会话内围）；`recordVisibleTo(reader, record, {currentKey, mode, approved, writer})` 是唯一记录级判定。
- **R4 主人管理员私聊按需直查**：`ownerReaderForKey(key, {ownerQQ, wechatOwnerId})` 只在 key 是主人本人私聊时给出 `owner-qq-private`/`owner-wechat-private`；`home_memory_deep` 对 main 与这两种读者按 `on-demand` 读全部非真空记忆（含手机内围/控制台/别的会话/工作摘要）；**默认提示词/最近记忆仍只本会话，不自动灌**。QQ 主人=现有 `ownerQQ`（`private:<ownerQQ>` / `qq:<uin>:private:<ownerQQ>`）；微信主人=`src/wechat/owner.js#wechatOwnerId`：显式 `wechat.ownerId`（唯一合法 id）优先，未显式时仅当 `wechat.admin` 恰好 1 个合法 id 作迁移兼容，0 个/多个管理员且无 `ownerId` → fail-closed 无主人（`wechat.admin` 其他账号按普通人）；`wechat.admin` 的原有消息权限语义不变。
- **R4 公开外围按需**：`home_memory_deep` 对普通 QQ/微信/子系统读者同样以 `on-demand` 调 policy，但 `accessRoute` 对普通读者只把 `outer.public`（公开知识/公开角色卡/已授权技巧）作为 `on-demand`；私聊/群/内围/别处仍是同会话或 `approved-once`/`never`，默认注入仍不含公开外围。
- **R4 申请/批准/一次性只读链**：`home_memory_access` 开放给 QQ/微信会话且复用同名工具（不新增工具名）：普通会话 `action=submit`（query/reason，requesterKey 只取令牌绑定会话 key，不信 body 传入）→ 主循环信箱收到待转交元数据并 `list` 可见 → `ask-owner` 转给主人（pending-owner）；`action=list` 对普通会话只返回自己的申请/授权**元数据**（无正文）。主循环保留 `create/ask-owner/resolve/list`（B站 `requesterKey='bili'` 兼容）。主人批准/拒绝走控制面：桌面 `GET/POST /api/memory-access`（x-console-token；带 `x-agent-token` 一律 `CONSOLE_ONLY`）或手机配对设备加密信封动作 `memoryAccess.list/approve/reject`（`lib/mobile-memory-access.js`，插件 actionHandler 仅路由该前缀）；共享服务 `src/memory-access-service.js` 的 `buildMemoryAccessGrant` 按 requester 读者 + `approved-once` + 真空扫描读快照，批准必须显式 `items`/`text`（绝不自动给全部），响应只回传 grant 元数据。授权绑定 requesterKey（同一 QQ 会话新旧 key 规范化等价）、24h 过期、只能消费一次；过期/重复/跨 key/未转交给清晰 code/error/hint 且不泄露正文；审计/历史只记元数据。微信私聊/群 key 已纳入 requester；`pendingAccessLines` 通过 `renderMemoryDigest` 重新进入 QQ/微信/B站提示词元数据行（仅 grantId/标题/拒绝理由，无正文）。**grant 正文的磁盘保留窗口（P75-R6 / D5-BP74-09，按设计观察项）**：正文只存于角色目录 `subsystems/memory-access.json`（0600），读侧列表/摘要/状态行永不回正文；被消费或过期的 grant 正文不立即擦除，保留到该角色 grant 超过上限 20 条触发 `trimGrants` 时按「先保 active，其余按 createdAt 从最旧淘汰」清掉（窗口=条数上限，不按时间自动擦除；运行态如此，不迁移真实文件）。存量文件由后续正常审批触发的 trim 生效。
- **R5 收口加固**：微信面 `home_memory_deep`/`home_memory_access` 必须传微信**会话令牌**（`wxs_...`，服务端 `verifyWechatSessionToken` 绑定唯一 wechat key；角色级令牌 `kind=subsystem` 调这两个记忆工具一律 `WECHAT_SESSION_TOKEN_REQUIRED`），微信 runtime 的会话/角色令牌说明已同步——防模型自填别的微信 key 冒充会话；其它微信 `home_*` 仍用角色令牌。写路径：`home_memory_deep` 的 add-long/add-key 的 scope 由服务端 `memoryScopeFor` 按身份决定（忽略 body.scope；主循环 `inner:inner-life`、工作 `work`、B站 `bili`、画画 `paint`、普通会话自己的 key）；add-key `category='secrets'` 一律 `MEMORY_VACUUM_WRITE` 403；小抄读/写响应与提示词摘要过大 `vacuumSafeNote*` 过滤（密钥/配对秘密条目不返回，不改盘）；读侧真空模式追加设备配对/备份恢复/通用 `secret=` 形态；`src/privacy.js` 修正非 global 私钥正则导致 `scanText` 死循环/OOM（补 `g` 与 collect 非 global 单次收口）。
- **已知限制（如实记录，不当作已解决）**：旧磁盘文件里若历史上已写入密钥/秘密正文，只做读侧过滤（短时逐消息、长时/关键/归档/小抄条目不返回、授权拒绝），**不删除也不改写旧正文**（迁移/清理归后续主人决定）；旧 `memory-card-prompt-qq.md`/`memory-card-prompt-qq-groups.json` 文件仍在磁盘但已不生效（读点按策略从 card JSON 重渲染）；手机群旧 `group:room-*` 记录读兼容依赖宿主生成的 roomId 形态/登记表，新写入一律 `mobile:group:<roomId>`；`qq_memory_*` append 仍只改内存态；`wechat.ownerId` 缺省且 admin 恰 1 人才有迁移主人，多 admin 无 ownerId 一律无主人；主人审批 UI 留 S8（接口已稳定）；`home_memory_access` 的 `submit` 在提示词手册中的宣传留 S7。
- `outer.work-progress` 的“自己 surface 可读”只认 `ownerSurface`：工作/B站/画画/桌宠读自己的任务/平台记录（`default`），读不到角色聊天内围；主循环管理员按需可查，聊天面不自动灌。
- 手机内围特例：新手机群短时写入 `key='mobile:group:<roomId>'` + 记录/轮次元数据 `innerScope='inner.mobile-room'`、`channel='mobile'`、`mobileRoom=true`；旧手机群记录 `group:room-*`（宿主生成的 roomId）读兼容归内围；外部 QQ 群号是纯数字 `group:<gid>`，两边不再同形，不靠撞 key 猜。
- 旧 `memory-card` 兼容：只注入 per-session map 里明确属于该 key 的块；旧的全局 QQ 提示词、`sharing.circles` 跨群同圈扩展、`includeQqInBili` 一律不再扩权。旧卡无具体会话 key 的私聊记录归主循环内围（fail-closed），完整卡给人看不变。
- 真空读侧兜底：含密钥/令牌/验证码等命中 `privacy.scanText().secrets` 的短时消息、长时/关键/归档条目、授权 text 不进任何响应 JSON 或提示词注入；`category='secrets'` 关键记忆对任何读者不返回。

| # | 内容（定稿 13 行） | 定级 | 默认待遇 | 可见范围 / 边界 |
| --- | --- | --- | --- | --- |
| 1 | 身份、公开角色卡、硬边界、当前场所规则 | 常驻规则（不算记忆） | 始终带 | 普通会话只见公开字段；`layer=null, rule=true` |
| 2 | 内心活动、规划、承诺、想学/想推进的事 | 内围 | 默认记住、相关时提醒 | 主循环、电脑控制台、手机端房间默认；管理员私聊可按需查 |
| 3 | 主人直接说过的话、共同经历、约定和偏好（控制台、手机私聊） | 内围 | 默认记住 | 主循环与手机端共用；QQ/微信普通会话看不到；管理员面按需 |
| 4 | 手机端「ta 的房间」全部记录（手机私聊、手机群聊及公开群消息） | 内围·特例 | 默认记住，与主循环共用 | 外部 QQ/微信普通会话看不到；手机群不算外部隔离群 |
| 5 | 主循环控制台、命令、工作计划、子系统专门回报 | 内围 | 主循环默认知道 | 主人本人管理员私聊可按需查；普通会话看不到 |
| 6 | 当前 QQ/微信普通私聊自己的消息、称呼、小抄 | 本会话内围 | 只在该私聊记住 | 主循环/管理员私聊按需查；别的私聊、群默认看不到；普通私聊须批准一次性 |
| 7 | 当前 QQ/微信普通群公开消息、群友称呼、本群小抄 | 本群内围 | 只在该群记住 | 私聊、别的群看不到；也看不到内心活动；**群永远拿不到任何私聊** |
| 8 | 其他外部普通私聊、其他群完整内容 | 对主循环/管理员私聊：外围；对当前普通会话：真空 | 不自动注入 | 主循环/管理员私聊按需查；普通私聊须主人批准后一次性只读；群 `never` |
| 9 | 公开知识、公开角色卡、已授权技巧、公开联网信息 | 外围（公开） | 需要时读 | 所有已知读者按需可读；不自动灌 |
| 10 | 工作、B站、画画进度、通道状态、任务台账 | 外围 | 不自动灌给聊天面 | 明确派给 ta 的任务成为当时事件；主循环/管理员按需摘要；普通会话不直读 |
| 11 | 其他角色的内心、记忆、私聊、账号绑定 | 真空 | 永不进本角色上下文 | 管理员私聊也不能查 |
| 12 | 密钥、令牌、验证码、设备密钥、配对秘密 | 真空 | 永不进模型 | 无例外（任何模式/批准都拒） |
| 13 | 原始系统提示词、安全实现、原始审计日志、配置原值、小助手底层 | 真空 | 角色不可知 | 无例外 |

**执行原则（S2 落地）**：

- 一套策略模块回答“某读者/会话能否看到某条记忆”；提示词注入、`home_memory_deep`、`home_memory_access`、搜索、小抄、技巧、审批快照都调它，不各写 if。
- 内围 = 属于 ta 自己的连续经历与当前状态；外围 = 允许知道但不自动灌入、按权限按需查、只用于当前会话；真空 = 任何角色会话都不进、代码硬拦。
- 主循环与主人本人管理员私聊可按需直接读本角色全部非真空记忆（带来源/权限/审计摘要）；普通 QQ/微信私聊/群不能直接跨会话查——只能提交“想查什么+为什么”，由主循环转给主人批准（电脑/手机可批），批准后作为**一次性、只读、带来源与过期时间**的结果返回当前会话，不自动升级为全局内围、不进入别的群。微信接入同一申请链路。
- 群永远拿不到任何私聊；普通 QQ/微信群只可记本群公开发生的事，只能读公开角色卡、本群小抄/记忆、适用技巧；看不到内心活动、控制台、别的群、其他私聊。
- 手机端房间（手机私聊、手机群）直接作为内围读写；主循环与它共享；外部普通会话看不到原文。
- 拒绝发生在读盘前或读盘后立即过滤，并用测试证明“响应 JSON 里也没有”；其他角色/密钥/原始系统信息永远过滤。
- 三层是权限表；写入、去重、幂等、revision/审计归 memory-write-service 与现有 memory-v2；S2 统一旁路读/写（如 console/mobile 直写、QQ 轻量记忆）后再宣称单一入口。
- 旧数据迁移只做附加元数据、不动正文；旧 scope 读兼容保留；任何不可逆操作先停下问主人。

## 5. 统一聊天引擎（S5/S6）

- 一个纯状态机（建议 `src/conversation/engine.js`）+ 桥接运行时；QQ、微信、手机群聊各自只做适配，不再各写一套等待/收尾。统一状态：`idle` / `active` / `waiting` / `followup_due` / `closed`。
- **连续 5 分钟静默**：任意私聊/群新消息重置该会话计时；角色可选更短；5 分钟无新消息静默结束本轮——不调模型补话（零模型收尾）；不按主人/普通人分长短，不再用“连续等待次数”逼收尾，也不由系统催 ta 主动关话题。
- **等待工具**：QQ 扩展现有等待（兼容入口），微信新增一个 `wx_*` 等待工具（MCP 与守卫同步，工具代际随之升级）；等待不耗 token；新消息、主人/主循环专门发给本会话的信息、工作结果等真实事件才返回并继续同一回合；睡眠时等待挂起/入队。
- **补发**：ta 在进行中的对话里可要求“等我 N 秒还没新消息就提醒我一次”；按对方上次发言后已补发次数计，最多 2 次，对方新消息清零；超时、关闭、睡眠、取消时撤销；定时器持久化，桥接重启不重复、不漏；对方拒绝或结束后不再追发。
- **合并**：连续多条消息先过短的防抢话静默窗再交模型；保留现有防抢话、限频、防重复、引用/@、幂等与发送失败语义（不因新引擎放松）。
- **节奏 `pacing`（纯模块）**：第一条短停顿；之后每条气泡延迟 ≈ `clamp(base + 上一条有效字数 × 每字耗时 + 抖动)`（默认值进配置/schema/示例，初始参考 0.8 秒 + 0.08–0.15 秒/字、1.2–15 秒）；表情/图片/语音固定短停顿；QQ/微信发送链与手机端角色回复都走它；不改变发送安全校验、限流、幂等。
- **正在输入**：手机 PWA 由宿主/网关推送状态事件（开始处理/生成显示，停止/结束/错误撤掉，断线重连恢复）；桌面控制台聊天也可显示。微信在 S9 做真实草稿占位实验：默认关、独立开关；真实待发首条或中性草稿；发送前逐字回读校验、到点正文本来相等不再替换、确认后仅回车一次；用户碰键鼠/切窗/读回不一致/焦点丢失/窗口不匹配 → 取消、仅在仍是目标会话且仍是我们的草稿时非键盘清草稿，**不回落普通发送**（可能抢焦点/覆盖用户内容）；只有输入前能力不足或确认没放入任何内容才安全回退已测延迟节奏；不把占位当正文、不增加错发；不通过保持默认关。QQ 不做界面“正在输入”。（R29 已实现默认关路径，R30 真机待验，见 §5 S9 落地现状。）
- **群聊策略（S6）**：按角色、按会话 key 存 `<角色>/subsystems/chat-policies.json`。每群 `mode: called|online`（默认 `called` 只被叫才看/回）、主人设的称呼/暗号（角色不能改）、`onlineBatch`（30–60 秒或积累若干条合并，不逐条烧模型）、`proactive:{enabled,windows[],dailyMax}`（默认关；主人设时段/次数；ta 在时段内自己决定说不说；睡眠/安静时段/额度/频控仍拦）；只有主人控制面能改，角色只读；旧 QQ 关键词/群触发与微信 `group.names/aliases/freeChat` 兼容迁移。手机群复用同一策略但在内围，不算外部群。
- **宿主“活跃对话”兜底**：模型提前结束本轮后 5 分钟内新消息仍可唤回同一 DSH 会话；5 分钟静默到期不调模型、不补话。

**S5 落地现状（P74-R12–R15，2026-12-19；细节与测试见 `_work/P74/s5/R12.md`–`R15.md`）**
- 代码：纯状态机 `src/conversation/engine.js`（`anchorAt` 静默锚点 / `activeLeaseUntil` / `pendingFollowUp` / 队列 / `seenEventIds` 幂等 / `evaluate` 静默优先）、原子持久化 `src/conversation/store.js`（`<角色目录>/subsystems/conversation-engine.json`，损坏改名留证回退空状态）、运行时 `src/conversation/runtime.js`（`createChatRuntime`：`inbound/directed/beginWait/setFollowUp/armLease/close/peekEvents/drainQueue/holdWait/releaseWait/tick`；假时钟/睡眠/唤醒回调可注入；`wake` 返回失败/`deferred` 保留队列退避重试）。
- QQ：`qq_wait_for_messages`（`social-v2-wait.js`）接入同一运行时：默认/上限等满剩余静默（≤5 分钟，`timeoutMs` 可选更短）；`followUpAfterMs` 等待中返回 `followUpDue`、回合结束后由 runtime.wake → `deliverPrompt` 给同一 DSH 会话的 `【补发提醒 · 第 N/2 次】`；定向事件 `engineEvents` 随工具结果返回或在 lease 内 wake 成 `【定向事件 · 来自 X】`。旧 `consecutive-wait-limit`/`shouldSleep`/`nextStep` 已移除（`waitStreaks` 只兼容记账）；潜水 `preSleep` 字段仅留给 `qq_set_wake_config/qq_mark_read` 旧闸门。普通入站唤醒仍走原 QQ 触发/防抢话/限频（群普通消息不冒泡）。
- 微信：`wx_wait_for_messages`（`WECHAT_CORE_TOOL_NAMES` 第 8 个；`WX_TOOL_NAMES` 19 个；**TOOL_GENERATION = 17**，P80-S6 加 `home_game` + `mcp__game__*`；16 为 P76-S2 新增仅 main 的 `home_capability`，微信面不变）；`toolWait` 走 `chatRuntime.beginWait`，等待中新入站经 `peekUnread/ackWaitDelivered` 以完整 `newMessages` 交付并出 unread；`notifyDirected` → `scheduleWake('continue')` 防抖后 `deliverWake` 复用同一 `sessionId`（`chat.wake.engineEvents` 持久化；`statusTextWithCommand` 同时传给 continue 分支）；`ingestMessage` 对所有白名单入站同步引擎锚点，群触发规则不变（普通消息不额外唤醒）。睡眠时 tool 路由拦截新调用、已挂起等待由引擎只排队，醒后交付。
- 节奏：`src/pacing.js`（`PACING_DEFAULTS`：first 800ms / base 800ms + 80–150ms/字 + 抖动 / clamp 1200–15000ms / 媒体 600ms；`planBubbleDelays` 首条=firstDelay、其后按前一条）。配置 `socialV2.send.pacing`（defaults/config-io/template/example 生成器）。QQ `computeGapsV2` 在 pacing 启用且非 `fixed` 模式时用它；微信 `runBatch` 首条前 `firstBubbleDelay()`、条间 `computeBubbleDelay(prev)`（`getPacingConfig` 由 console-boot 注入），之后仍过原 `attemptEntry` 校验/幂等/outbox 语义。
- 正在输入：仅手机自家 PWA——`plugins/dsh-genzai-sim-agi/lib/mobile-chat.js` 内存 `setTyping`（主循环接受后 true；失败/主循环不可用/回复记录到达 false；180s 超时 false）→ `service.broadcast({action:'typing',...})`；`mobile/app.js` 只对当前房间角色显示；`mobile/pages/chat.js` 末尾渲染「对方正在输入…」，非 online/断线/切房间撤掉。QQ 不做；微信真机草稿占位仍归 S9。
- **S9 R29 落地现状（微信草稿占位「正在输入」实验；默认关，R30 真机未验，细节见 `_work/P74/s9/R29.md`）**
  - 配置：`wechat.send.typingDraft {enabled:false, minHoldMs:800, maxHoldMs:15000}`（200–15000ms 夹紧、min>max 收回 max；真源 `src/wechat/config.js` → `src/config-defaults.js`/template/`config.example.json`/`src-ui/05-schema.js`+生成 `lib/client.js`；`scripts/test-config-keys.mjs` 逐键登记）。**默认关；只有主人显式把 `enabled` 改成布尔 `true` 才走草稿**；脏值/字符串 true 不开启。
  - 协议：`POST /v1/send/text` 可选 `typingDraft:{enabled:true, holdMs}`（整数 200–15000ms；`src/wechat/protocol.js` 与 `wechat-helper/helper/contract.py` 同口径，共用夹具 `scripts/fixtures/wechat/typing-draft-cases.json`）。仅纯文字且不带引用、`enabled:true` 才进归一请求；`enabled:false`/省略/停用不进请求体；媒体/表情/语音/引用一律不启用。helper `send_text(..., typing_draft=None)` 为可选关键字（旧调用/旧适配层不受影响；`FakeAdapter` 仅记录选项，未启用不写 `sent_log`）。
  - 桥接：`tool-service.typingDraftFor` 只给本批 `batchIndex=0` 的首条纯文字（无引用、`kind=text`）算 `holdMs`＝统一 pacing `computeBubbleDelay({kind:'text', text: 当前正文})`（统一 pacing 未启用时沿用旧 `min/maxIntervalMs` 节奏），夹到 `[minHoldMs,maxHoldMs]`；`runBatch` 该条不再睡 `firstDelay`（**草稿保持时间就是本来要等的延迟，不叠加**）；其后条目的条间 sleep、限频、outbox 顺序/重试状态、幂等键、返回结构不变；`retry_wait` 重试沿用旧路径（不带 `typingDraft`、不加首条延迟）。helper 对 `typingDraft` 请求返回明确 4xx（未进入发送/未被幂等表记住）时，只用同一 `clientMsgId` 改发一次不带 `typingDraft` 的普通请求；`WECHAT_TYPING_DRAFT_INTERRUPTED` 是**确定未发**终态（outbox `failed`，不是 `unknown`），不回落、不重试；回车后读不到库/异常 → `WECHAT_SEND_UNKNOWN`，不重投、不二次回车。
  - helper 真实适配层（`wechat-helper/helper/real_adapter.py`；**不改 vendor**）：UIA 不可用/读不到输入框/输入框定位失败且未触碰输入 → `"fallback"` 走一次现有 `_send_with_confirm`（已测普通发送）；输入框已有内容 → 直接 `WECHAT_TYPING_DRAFT_INTERRUPTED`，不覆盖、不回落。`gui.input_text(真实待发正文)` 放入真实待发首条正文 → vendor `_read_edit_value`+`_compare_norm` **整串逐字相等**回读 → 保持 `holdMs`（`TYPING_DRAFT_POLL_SEC` 轮询只读守护：前台顶层根窗必须是绑定的微信主窗且同进程 `GetForegroundWindow/GetAncestor`、`uia.current_chat()` 仍匹配目标、输入框值逐字等于草稿、`HasKeyboardFocus` 若控件暴露必须为 True）→ 到点最终校验（正文本来就相等 → 不再全选替换；`gui._pending_text` 必须是最终正文）→ `gui.click_send()` 只投递**一次**回车（vendor 的 `_pending_text_ok`+输入框清空检查），`_send_attempted` 区分「未按回车」与「可能已发」→ 复用 `_classify_vendor_response`/本地库回读确认（成功须有新 self 同文行；拿不到 → `WECHAT_SEND_UNKNOWN`）。草稿阶段被用户改字/焦点或窗口丢失/切会话/读回失败/预检失败 → `WECHAT_TYPING_DRAFT_INTERRUPTED`，零回车；**仅当仍是目标会话且值逐字等于我们的草稿**才用 UIA ValuePattern（`uia._set_text(ctrl,"")`）非键盘清空（焦点可能已在别处，不注入键鼠），用户内容/其它会话/读不回一律保留现场。回车后绝不重输、绝不二次回车、不走 `_send_with_confirm` 的自动重试。脱敏日志 `typing draft phase=… chat=<masked> holdMs=… valueLen=… reason=… elapsedMs=…` 只记阶段/毫秒/长度/原因，不含正文/昵称/令牌/完整会话 id。
  - 测试：Python `wechat-helper/tests/test_typing_draft.py`（24 例，假 vendor GUI/UIA/输入框/键盘/前台窗口，不启微信/小助手）；Node `scripts/test-wechat-typing-draft.mjs`（159 断言，mock helper + 注入桩 helper）。**R30 真机（微信 4.2.0.53）尚未执行：不声称已显示「正在输入」；默认保持关，R30 通过后由主人决定是否开启，不通过保持关闭并保留现有延迟节奏；QQ 未改、不做。**
- **R16 补丁（`_work/P74/s5/R16-COMPLETION.md`）**
  - 静默到期结束本回合：`createChatRuntime({onSilenceExpired})` 在 `evaluate` 发出 `silence_expired`（引擎已 closed、lease 已清、落盘）时回调适配器。QQ（console-boot hook）：清 `pendingWakeReasons/pendingWakeTimer/sleepTimer/replyCheckTimer`、`cancelReplyCheckV2`、`pendingWakeKeys.delete`，再 `api.cancelTurn(state.sessions[key], {timeoutMs:8000})`（DSH `session/cancel`，只取消当前 turn、不清 inbox、不归档）。微信：`wechatRuntime.cancelChatTurn(key,'silence')` 清 `chat.wake`、取 `chat.turn.sessionId || sessions[key].sessionId` → 该微信自己的 `api.cancelTurn`；`engineArmLease` 在引擎 `closed` 时直接返回（取消导致的 turn/end 晚到也不会重 wake/重 arm）；不投任何告别 prompt。取消失败/无 API：保留 terminal 文案「不要发消息」+ closed 兜底，不重唤醒。新消息仍走原入站唤醒路径，`onInbound` 重开同一会话（测试用假 DSH confirm：`cancelTurn(sid)` 调用一次、prompt 数不增、wake 不增、turn/end 后 lease 仍空、新消息仍投同一 `sid`）。
  - 定向事件生产入口：`home_mailbox(action=send, to='conversation:<聊天key>' | 直接合法 QQ/微信 key)` → `src/conversation/directed-entry.js#deliverDirectedFromMailbox`（`src/bridge/routes/social-v2-home-tools.js` mailbox 路由在 `sendMailbox` 之前调用）：只允许 `principal.kind==='subsystem'` 的角色级令牌（main/bili/paint/work …）；普通 QQ 会话令牌（kind:'qq'）与微信会话令牌（kind:'wechat-session'）403 `MAILBOX_DIRECTED_FORBIDDEN`；非聊天目标照旧走普通信箱。事件写入引擎持久队列（eventId 幂等、source/kind/summary），等待中即时随工具结果返回、lease 内 `notifyDirected`/`deliverPrompt` 唤回同一 DSH 会话、睡眠只排队醒后交付、重启后不重复不漏；不会广播到别的会话。`home_mailbox` 工具 `to` 描述已告诉模型 `conversation:<key>`（仅主循环/子系统）。
  - 手机角色回复逐条节奏：生产装配 `plugins/dsh-genzai-sim-agi/lib/index.js` 给 `createMobileChatBridge` 注入 `getPacingConfig = cfg.socialV2.send.pacing`；`lib/mobile-chat.js` 的 `onRecord` 在注入节奏时改为逐角色 FIFO：每条 assistant 记录广播前等待（首条 = `firstDelayMs`；连续 assistant 记录 = `computeBubbleDelay(前一条记录正文)`），owner 记录零延迟插队保持落盘/SSE 顺序；不拆记录、不改 `console-log.jsonl` 落盘/离线 `sync`/未读/幂等；整个序列结束再保持 `typingHoldMs`（默认 900ms）没有新记录才 `setTyping(false)`；`isSleeping()` 为真时取消剩余实时广播并撤 typing（记录已在 console-log，离线 sync 照常补齐）。未注入节奏的旧测试/独立装配保持原同步广播。
  - 诚实边界（仍留 R33）：`session/cancel` 在真实 DSH 上取消「工具执行中」回合的实际行为/事件顺序、取消后同一 session 再唤醒的连续性需 R33 实测；若实测取消会丢会话状态，回退为 terminal 兜底（代码已保留）。手机端仅「延迟整条记录广播」不拆分长回复为多气泡（保持记录模型一致）；`isSleeping` 钩子已实现但生产注入以真实宿主 sleep 信号为准（S8 联调时确认）；`home_mailbox` 定向事件没有单独的 HTTP 端点（走既有受权 mailbox 路由，不新增公网面）。

- **R30 真机后修复（2026-12-19；`_work/P74/s5/R30-fix-wechat-session-churn.md`）——微信/QQ 会话生命周期与 S5 长回合对齐**
  - 故障：旧微信看门狗把 `turnTimeoutMs`（默认 180s）当作从 `turnStartedAt` 硬性起算的回合超时；S5 后模型合法地在 `wx_wait_for_messages` 里事件化长等（≤5 分钟连续静默、新入站重置、补发提醒≤2），超过 3 分钟就被判超时 → `retireSession(key,'turn-timeout')` 归档健康 DSH 会话并重排 continue，下一条消息只能新建会话（真机 2026-12-19 三次误归档）。
  - 微信修复（`src/bridge/wechat/runtime.js`）：`turnTimeoutMs` 不再是硬超时，改为**异常回合的空闲兜底阈值**。`chat.turn.lastActivityAt`（持久化/归一）由真实活动刷新：turn 开始（`deliverWake`）、任何属于该会话当前回合的 DSH 事件（`turn/start`、`assistant/message`、`assistant/attempt`、tool/web 等，`handleSessionEvent` 统一刷新）、新入站（`ingestMessage`）、以及受统一引擎保护的等待窗口（`engineTurnProtection` 每次 tick 前推）。看门狗只在 **同时满足** `t > 旧 timeoutAt` 且 `t - lastActivityAt >= 空闲阈值` 且 `engineTurnProtection(key,t)` 为空时才动作；`engineTurnProtection` 检查统一引擎 `chatRuntime.status(key)`：`waiting`（模型挂在等待工具）/`followup_due`/`activeLeaseUntil > t`（等待返回后的连续静默窗内活跃回合，含刚入站/补发到点后）/`pendingFollowUpDueAt > t`。兜底动作 **只清理 turn 状态**（未回过批次退回未读并 `scheduleWake('continue')`，已发过的不重投），**不再 `retireSession`/归档/新建**；audit 改为 `action:'turn-idle-timeout', code:'WECHAT_TURN_IDLE_TIMEOUT'`（带 `idleMs/idleForMs/sessionRetired:false/sessionIdKept`），`counters.turnsTimeout` 仍计数兼容开关/总控口径。保留真正 `session-not-found`/`dsh-session-missing`/`preset-fingerprint`/`character-changed` 等退役路径；`turn/end`/取消/正常收口清 turn；5 分钟静默到期仍由统一引擎 `onSilenceExpired → cancelChatTurn`（同一 sessionId 保留，不 retire），新入站复用同会话。R23 `singleSession` 默认 true：`prepareHandoff` 在无手动 desired summary 时直接返回空（旧 30/35 万 auto-context 不再发生，测试 L 断言 turnUsage=999999 仍复用同会话/无 auto-context 退役）。
  - QQ 审计（`src/bridge.js`、`src/bridge/wake-timers.js`、`src/bridge/turn.js`）：QQ 桥接没有「固定 turn timeout → retire/归档会话」的看门狗（引用/发送超时/`SEND_UNKNOWN` 不是会话生命周期）；自动交接 `prepareQqHandoff` 同样在默认 `singleSession !== false` 时跳过，只保留手动 desired summary。但 QQ 有「回合判忙租约」`TURN_BUSY_LEASE_MS=15min`（`isConversationBusyV2` 以 `v2TurnStartAt` 起算）；S5 连续聊天合法单回合可 >15 分钟，过期后会把活跃回合误判「不忙」→ 新入站会再 `sendWakePromptV2` 重复投 prompt。修复：新增 `v2TurnActivityAt`（与 `v2TurnStartAt` 分离，不改变「无行动」判定语义），`turn.js` 在任意当前回合会话事件刷新、`turn/end`/`retireSession` 清理；`isConversationBusyV2` 用 `max(startedAt, v2TurnActivityAt)` 判 15 分钟租约（无活动仍按原 15 分钟空闲兜底解除忙碌）。其余 QQ 回合生命周期（wait 无固定上限、`armPendingWakeLease` 30 分钟只清 pendingWakeKeys 不归档、无自动 handoff）保持原样。

**S6 落地现状（P74-R17–R19，2026-12-19；测试/细节见 `_work/P74/s6/R17.md`–`R19.md`、`docs/cases/2026-12-19-p74-s6-group.md`）**
- **策略真源**：`src/role-runtime/chat-policy.js`（纯模块，无 fs）——key：QQ `group:<群号>`、微信 `wechat:<账号>:group:<群id>`、手机 `mobile:group:<roomId>`（角色由 `<角色>/subsystems/chat-policies.json` 文件隔离，私聊/控制台 key 一律拒绝）；每群字段 `{mode:'called'|'online'(默认 called), aliases[], codewords[](主人设，角色只读), online:{windowMs 默认45000(5s–600s), afterMessages 默认10(1–500), cooldownMs 默认15000, dailyMax 1–1000|null}, proactive:{enabled false, windows[{start:'HH:MM',end:'HH:MM'}] 最多8段/不重叠/不支持跨午夜, dailyMax 1–50 默认3, cooldownMs 默认30min}, enabled, updatedAt, updatedBy}`；严格校验（空/太短<2/超长>32/归一后重复/跨列表重复/非法时段/重叠/未知字段/越界/开启主动却无时段均拒绝并给 code+errors）；宽松归一用于读盘容错。
- **暗号匹配**：`normalizeMatchText` NFKC + 去空白/零宽 + 小写；ASCII 开头/结尾词要求词边界（`DS` 不误命中 `words/ADS/BDSM`），中文按归一连续匹配（`小鲸鱼在吗` 可中）；空规则/单字规则不参与匹配；优先级 @ → 引用 → 主人称呼 → 主人暗号。默认空称呼/暗号，新策略存在时不再凭旧名字/猜测。
- **存储/权限**：`src/conversation/chat-policy-runtime.js` 原子写 `chat-policies.json`（写前备份旧文件到 `<角色>/backups/chat-policies/`，保留 10 份；损坏读到安全默认 called+空规则，首次覆盖前备份原文）；运行态按平台分文件 `subsystems/chat-policy-state-<qq|wechat|mobile>.json`（在线待批/冷却/每日计数/主动 pending/firedIds 持久化；与策略配置分离）。主人控制面：`GET/POST /api/chat-policies`（`src/bridge/routes/chat-policies.js`，仅 console-token；带 `x-agent-token` 一律 403 `CONSOLE_ONLY`；动作 list/get/create/set/update/delete；响应稳定 JSON 供 S8）；手机加密 actionHandler 新增 `group.policy-list/get/set`（写各成员角色目录，不串角色）。角色侧只经服务端 `getPolicy/listPolicies` 只读注入提示，不暴露 owner API/工具。
- **旧配置兼容/迁移**：`migrateLegacyChatPolicy(platform, legacy)` 只读派生提案（微信 `group.names/aliases`→aliases，`requireAt=false`/`freeChat.enabled`→online 提案并警告旧概率不再另开；QQ `selfNickname`→aliases、非大群 `triggers.keywords`→codewords、`anyMessage`→online，`probability/question` 不迁移并警告），不写真实 config/data。运行时：已配置策略的群以新策略为**唯一触发**（旧 freeChat/关键词/概率/提问不再另算，避免双重唤醒）；未配置回退旧触发（默认仍是 called + 现有 @/引用/名字/关键词行为）；微信管理员私聊不属群。角色 token 不能写。
- **运行接线**：核心纯函数 `applyPolicyMessage/evaluatePolicyTick/evaluateProactive/ackProactive` + `createChatPolicyRuntime.processInbound/tick`。
  - **called**：命中 @/引用/称呼/暗号立即唤醒；普通消息只入本群历史/unread/短时记忆（不投模型、零 token）。
  - **online**：全部白名单群消息入上下文；普通消息累计，窗口到期或条数到阈值后仅批量唤醒一次（`online_batch`）；@/引用/称呼/暗号即时醒（不受冷却/批量额度限制）；冷却/每日额度（`online.dailyMax`，按角色时区本地日重置）/睡眠/安静/忙碌/已有 wake|turn/等待 lease 均不重复唤醒，pending 持久保留，条件解除后 tick 补一次；onWake 未受理回滚不扣额度。
  - **QQ**：`src/bridge/inbound.js` 名单/黑名单/自己消息/鱼群过滤后接策略；`src/bridge.js` 1s `tickQqGroupPolicies`（unref，SURFCORE_SKIP_AUTOSTART=1 不起）使用同一 runtime；`wake.js` 的 `online_batch/proactive` 提示块明确“可自行决定是否插话/可决定不说、不自动生成或发送”，`wake-timers.js` 优先级/定时唤醒原因登记。**微信**：`src/bridge/wechat/runtime.js#ingestMessage` 已配置群以新策略判定，`tick` 中 `chatPolicyRuntime.tick` 推进批次/主动，提示注入 `群策略（主人设定）` 与事件块。**手机**：`lib/mobile-groups.js#dispatchOwnerMessage` 按成员角色策略决定是否投 `console-inbox`/`deliverConsole`（默认 called 只认显式 @名字 或引用 ta 在群里的消息；`group.send` 支持 `replyTo` 引用；普通消息始终先写房间公开消息 + 各成员内围短时记忆 `mobile:group:<roomId>`/`innerScope:'inner.mobile-room'`，不套外部群隔离、不漏存）；`tickGroupPolicies` 由宿主既有 life 2s tick 调用（不新增大守护）；角色在手机群发言仍走原 `home_console_say(room=...)`/`appendCharacterMessage`。生产装配 `lib/index.js` 注入 runtime 即启用策略路由；未注入的旧单测保持旧投递兼容。
  - **主动开话题**：独立开关（called/online 都可开）；只在主人允许时段内、角色本地日次数未到 `proactive.dailyMax`、冷却已过、life awake（非睡眠）、非安静时段（`subsystems.main` 的 `rhythm.quietHours` 优先，空则 `quietStart/quietEnd`）、非总闸冻结、会话非忙/非等待/无 in-flight、预算可行时，由调度器产生候选事件（`reason:'proactive'`, 幂等 `eventId='proactive:<key>:<本地日>:<n>'`）投给该群会话；只是“可以决定是否开口”的明确提示，不自动生成内容、不直接发送；ta 不说/拒绝计一次尝试（ack 后次数保留），不能绕每日限额；重启前未确认的 pendingEventId 以同一 eventId 续投，不重复计次/不重复唤醒；onWake 失败保留 pending 不扣次数。与 S3 总闸/生命：睡眠/冻结零唤醒，醒后或安静结束后由 tick 按窗口/额度补一次。与 S4 节律：群主动是各群会话调度事件，不是主循环 rhythm 心跳（不进 rhythm 包/不冒充 rhythm reason）。
- **诚实边界/留 R33 真机**：真实 QQ/微信/手机端到点唤醒/主动开场只经假 DSH/mock helper/夹具验证（`test-chat-policies` 231 断言 + 既有引擎测试回归）；DSH 真会话收到 `online_batch/proactive` 提示后的实际行为、真实微信/QQ 会话中主动候选是否会说、手机 PWA 群设置 S8 入口与真实睡眠/安静时段切换留真机/联调；策略写盘与运行时排唤醒之间极小崩溃窗口可能计一次尝试而未投递（重启不回退次数，符合“最多一次尝试”）；QQ 旧 `probability/question` 候选触发不迁移到新策略（新策略只认明确称呼/暗号/@/引用）。

## 6. 提示词、按面按日与上下文

**现有三层执行**（不变到 S7）：① DSH 系统预设（`dsh/agent-presets/` → 生成 `plugins/dsh-genzai-sim-agi/presets/`）+ 共用 `hard-boundary.md`；② 注入层段（`src/prompt-segments/`、`src/prompt-modules.js`、角色 `prompt-modules.json`，`turn:first/continue/both`、九节脊梁/默认布局）；③ 运行时 providers/各面 prompt builder（内部/记忆/技巧/状态/令牌/时间/旁路块）。

**P74 新增一层“按面按日账本”**（`prompt-catalog.js` 的四层）：

| 层 | 何时 | 投什么 |
| --- | --- | --- |
| `daily-manual` 每日手册 | 每个面 × 角色 × 本地自然日首次启动 | 完整手册（身份/硬边界/场景/工具与规则/流程）；每面每天只投一次；账本记日期/哈希/会话 |
| `session-opening` 会话开场 | 同日新建 DSH 会话/新面接续 | 精简开场（身份+硬边界+当前场景+工具/规则指针）；审批/安全硬段永远在 |
| `turn` 本轮 | 每次模型回合 | 本轮时间/场景/状态/事件/最近记忆/内心变化等动态内容；会话内 first/continue 仍用于布局 |
| `on-demand` 按需 | 模型或页面主动读取 | 指针/地址、技巧、小抄、`home_prompt(read)` 取全文；不自动占上下文 |

- 睡眠期间不注入；程序跨午夜按本地日重算；醒来第一个启动的面算当天第一次。
- **永不省**：所有系统共用硬边界（`hard-boundary.md`）、各面自己的 `*-boundary` + `backend-capabilities`、工作审批/安全流程（6 阶段、6 位/12 位码、关键节点、失联暂停、阶段必读卡）。
- 工作仍一任务一会话，固定 first、无 `spine-continue`；但同样套用“不重复塞历史手册、阶段必读与审批/安全不省”。
- 旧提示词迁移（S7 R21）：先备份当前角色提示词与配置；对现有 6 段自定义逐段分类——核心规则换新版精简默认、个人补充保留并进迁移清单，不悄悄删用户自写的话；预演/校验迁移幂等。本文件不记录任何正文。
- **群聊策略注入（S6，不改本层结构）**：群策略提示走运行时本轮 status 块/续接 `statusText`（微信 `群策略（主人设定）…`；QQ/微信 `online_batch`/`proactive` 事件块放在续接裁剪之前；手机群投递块前明确 `叫到你了/长期在线批量窗口/主动开话题候选`）。不是每日手册/不是新提示词层；策略由服务端只读注入，角色不能改；`@/引用/称呼/暗号` 与 `online` 批处理不逐条烧模型。
- 上下文（S7 R23）：常驻面（主循环/QQ/微信及现有 B站/画画）默认**单会话持续**；停用固定 30/35 万强制交接；启用并调低 DSH 原生 `compaction-basic` 触发阈值（按实际模型窗口和输出/工具/系统余量，用 `modelPolicies`；先测量后定，不写死）；工具输出裁剪先行（DSH `tool-result-pruner`/工具结果预算），再旧历史摘要，近期原文保留；压缩前关键约定/任务/待办写进**独立轻量工作台账**（可用现有 handoff 摘要升级，摘要只作背景）；只有手动重置、换模型/工具代际、角色切换、压缩失败/会话损坏才换新会话并带精简交接；硬上限仍是最后边界；工作仍一任务一会话。

## 7. 工具面原则

- 目标：工具按**角色 + 场景 + 已开能力**动态给；没开语音就没有语音工具、没开朋友圈就没有朋友圈工具；QQ/微信聊天面移除 `ask_user_question`、`todo_write`、第三方压缩等无关工具；高级能力切对应预设；执行期服务端白名单保留。
- 单一来源链：`src/role-runtime/tool-catalog.js`（目标能力目录骨架）→ 现有 `src/tool-scope.js`（S7 前仍是注册期/守卫的静态执行真源）→ MCP 注册期过滤（`src/mcp-snowluma-safe.js`/`src/mcp-wechat-tools.js` 的 `GENZAI_TOOL_SCOPE`）与执行期守卫（`plugins/dsh-genzai-sim-agi/{genzai,qq,wechat}-tool-restrict.mjs`）。S7 把能力目录接入注册期、预设、守卫、工具总览与测试，同源读取；**R2 不替换旧真源、不改任何工具名**。
- 目录登记：能力 id、标签、相关 surface、`tools`（工具名只归一个能力）、由 `tool-scope` 现场推导的 `presentProfiles`（当前实际静态可见面）、`targetProfiles`（P74 目标面）、`switch`/`switchNote`（能力开关落点，暂无则 null）、`status`（active/legacy/retire）、`planned`。
- **工具代际与指纹**：改工具名前缀/服务名或给主循环增删工具要 bump 工具代际并让旧会话退役；QQ/微信的现有预设指纹只哈希 `agent.cordis.yml`，不含 tool-scope/守卫变更——S5/S7 新增微信等待工具、删聊天面无关工具等必须同步工具代际与各面会话退役/指纹逻辑（否则旧会话留幽灵工具或漏新工具）。预设 patch 是生成物，改源（`dsh/agent-presets/...`）后重建，不手改产物。
- 已钉住的当前偏差（R1 实测，`test-role-architecture` 会一直提醒；S7 修复时改断言）：QQ 仍意外放行 `home_language_mode`（目标只给 B站）；微信语音/朋友圈默认关但当前仍静态注册全部相关 `wx_*`；QQ/微信当前仍带 `ask_user_question`/`todo_write`；`MODEL_SAFE_EXACT` 仍允许第三方压缩工具；QQ 旧收尾/潜水工具仍为 legacy 暴露。**这些不是本阶段修的事项，S7 R22 负责。**

## 8. 页面关系（S8 目标）

- 四个电脑端页面：**桌宠**（首屏常显运行/形态/皮肤/电脑权限及剩余时间、快捷操作；交互/自主/外观/诊断 2–3 列展开；原始 JSON/高级诊断折叠）、**安全与隐私**（首屏安全结论/待处理/操作；完整性、外网、数据/权限、事件记录对称并列；详细证据/搬迁折叠）、**QQ**（顶部连接/开关/状态；ta 正在做什么/需要什么/最近事件常显；三名单、唤醒与聊天行为、逐群策略按列；模型/连接等高级不再全塞一个折叠；工具开关只留入口）、**微信**（顶部开关+三状态卡+风险提示；三名单、逐群策略、发送与节奏、朋友圈、语音、表情、模型按 2–3 列直接可看；诊断/原日志折叠；去掉过时未验文案）。
- 手机端只补必要入口：房间/控制台显眼位置显示睡眠状态、剩余时间、闹铃数量、立刻唤醒（仅配对主人设备）；群设置加逐群模式/暗号/主动开关/时段；“正在输入”；不全面重做手机聊天视觉。
- 先补 3–4 个通用原语/约定（首屏状态区、常用操作行、2–3 列自适应卡片网格、低频展开器）并写进 `UI-GEN3-DESIGN`；复用现有语义色/字号/圆角/间距与好页面（内心活动/技巧/开关/文字/手机端/用量等）模式，不另起视觉；网格子卡禁 `height:100%`，保留 `scrollbar-gutter:stable`、顶栏 `min-height` 与折叠状态迁移（localStorage）。
- 页面元数据登记：`src/role-runtime/catalog.js` 给每个子系统 `page`（电脑端入口文件）+ `statusSource`/`controlSource`；能力页由 `src/capabilities/catalog.js` + 通用渲染器承载；手机端 `mobile-room` 指向 PWA 与电脑端手机页。S8 页面数据接口对应 S3（生命/闹铃/立即唤醒/排队数）、S6（逐群策略）、S5（聊天状态/节奏/正在输入）、S7（提示词/工具入口）。

## 9. 阶段分工与接口落点

| 阶段 | 负责 | 落到哪里（建议/已定） |
| --- | --- | --- |
| S2 记忆边界 | 三层策略接线、跨会话申请/审批（微信+电脑/手机批准）、真空过滤、追加元数据迁移、矩阵测试 | `src/memory-policy.js`（从 `src/role-runtime/memory-policy.js` 接入/复用）；改提示词注入、`home_memory_deep`、搜索、小抄、技巧、审批快照；`memory-access` 状态机；`docs/ROLE-RUNTIME.md` 本节同步 |
| S3 生命总闸 | 等待长超时验证/等待租约、生命状态唯一写、统一持久闹铃、全系统冻结/恢复、旧状态迁移 | 新 `src/role-runtime/life.js` + 宿主生命服务；`<角色>/subsystems/life.json`；改 wait/wakeMain/deliverConsole/kernelPump/plan-alarms/各运行时/发送守卫/手机/桌宠入口；`event-catalog.js` 的 sleeping 策略由统一路由器消费；**旧 `mainEnergyMode` 只备份迁移、不直接当新 sleeping** |
| S4 节律 | 状态心跳（零模型）、主循环自驱心跳（默认 30 分钟；有活 5–10 分钟）、节律包、去旧空心跳/tick/think | 新 `src/role-runtime/rhythm.js` + 宿主节律器；消费 `rhythm.*` 事件；复用现有规划/自选任务/待办（`intent` 并入，不建第二套） |
| S5 聊天内核 | 统一状态机、静默 5 分钟零模型收尾、QQ 等待改造、微信等待工具、补发≤2、pacing、手机/桌面正在输入、活跃兜底 | 新 `src/conversation/engine.js`、`src/pacing.js`；改 `src/bridge/routes/social-v2-wait.js`、`src/bridge/wake*.js`、`src/bridge/wechat/runtime.js`、`src/mcp-wechat-tools.js`、`src/tool-scope.js`（只由 S5/S7 改并更新工具代际）；每会话状态持久化；工具代际/指纹升级 |
| S6 群策略 | 逐群 called/online、主人暗号、长期在线批量、定时主动开场、手机群内围复用策略、旧配置迁移 | 新策略纯模块 + `<角色>/subsystems/chat-policies.json`；改 QQ/微信/手机群 runtime 与控制 API（仅主人）；给 S8 稳定数据契约 |
| S7 提示词/工具/上下文 | 按日账本、同日精简开场、安全/审批不省、旧 6 段迁移分类、动态工具面、提前压缩、轻量台账 | 注入账本（角色×面×本地日+哈希）；改 `prompt-modules*`/各 runtime/`prompt-segments`/presets 源；`tool-catalog.js` 成为注册/预设/守卫/测试同源；改 `dsh/agent-presets/*/agent.cordis.yml` 的 compaction 配置并重建 patches；台账文件；`docs/PROMPT-SPEC.md` 同步 |
| S8 电脑四页 + 手机入口 | 四页重做 + 通用原语 + 截图验收（1440/1100/760 × 浅/深）；好页面不回归；手机必要入口 | `src-ui/{03-primitives,16p-pet,16-security,09-qq,09b-wechat}.js`、`console.css`、`UI-GEN3-DESIGN.md`、`plugins/.../mobile/**`、`lib/mobile-*`；接 S3/S5/S6/S7 数据接口 |
| S9 微信“正在输入” | 真机草稿占位实验（默认关、可回退）、安全清理、不通过保持关闭 | `wechat-helper/` + `src/wechat/helper-client.js` + `src/bridge/wechat/tool-service.js` + 配置 schema/示例；QQ 不改 |
| S10 收口 | 注册表驱动的架构图（Mermaid 源 + SVG/PNG + 关系表）、全量门禁、真机验收包、文档清理/升版/tag 仅验收后 | 生成器从 `src/role-runtime/*` 与 `src/subsystems/catalog.js` 等派生；更新 `AGENTS/CONTEXT-MAP/ARCHITECTURE/PROMPT-SPEC/SUBSYSTEMS/FILE-MAP/PROJECT-STATE` 等；`docs/cases/`、`DECISIONS`、`CHANGELOG`；R33 主人真机验收 |

## 10. 注册表索引（`src/role-runtime/`）

| 模块 | 导出（主） | 用途 | 门禁检查 |
| --- | --- | --- | --- |
| `catalog.js` | `ROLE_SUBSYSTEMS`、`ROLE_CAPABILITY_PAGES`、`ROLE_PHONE_SURFACE`、`ROLE_SURFACES`、`roleSurface`、`roleSubsystem` | 七子系统 + 能力页 + 手机端内围特例的运行层元数据（页面/profile/预设/状态与控制源码落点/生命总闸/主循环专属/会话持续形态/记忆角色） | id 与 `src/subsystems/catalog.js`、`src/capabilities/catalog.js` 对齐；页面/预设/源码真实存在；手机端不混入子系统 |
| `event-catalog.js` | `EVENTS`、`EVENT_IDS`、`EVENT_SLEEP_WAKE_IDS`、`eventDef`、`eventsForTarget/Surface/Status`、`WAKE_REASON_EVENT_IDS`、`WAIT_EVENT_EVENT_IDS` | 统一事件源（目标/清醒/睡眠/旧退场/映射） | target/status/策略枚举合法；producer 文件存在；merge/retire 不唤醒；睡眠只允许主人立刻唤醒与闹铃；与 `WAKE_REASONS`、`PROACTIVE_WAKE_REASONS`、`waitForMainEvent` 源码对齐 |
| `memory-policy.js` | `MEMORY_LAYERS`、`MEMORY_READERS`、`MEMORY_CLASSES`、`APPROVAL_MATRIX`、`classify`、`canRead`、`isDefaultInjectable`、`accessRoute`；R3：`parseMemoryKey`、`resolveMemoryReader`、`classifyStoredScope`、`recordVisibleTo` | 三层枚举、读者/场景、13 行定稿表、批准矩阵、纯查询；存储 key/scope ↔ 读者/分类解析 | 13 行/三层/矩阵/正反例（含手机内围、管理员按需、普通私聊批准一次性、群永不拿私聊/内心/控制台、真空无例外、未知 fail-closed）；`test-memory-boundary` 矩阵 |
| `tool-catalog.js` | `TOOL_CAPABILITIES`、`TOOL_PROFILES`、`PROFILE_SURFACES`、`toolCapabilityDef`、`toolCapabilityFor`、`capabilitiesForProfile`、`visibleToolNamesForProfile`、`TOOL_SCOPE_GENERATION` | 能力→工具/ present profile/开关落点；对齐现有 `tool-scope.js` 静态名单 | 每个 genzai MCP 工具唯一归属；85 个静态工具全覆盖；各 profile 可见数量与 `tool-scope` 一致；未知能力/工具返回 null；当前已知偏差被钉住 |
| `prompt-catalog.js` | `PROMPT_LAYERS`、`PROMPT_NEVER_OMIT`、`PROMPT_TURN_KINDS`、`PROMPT_SURFACES`、`promptSurfaceDef` | 四层注入（每日手册/会话开场/本轮/按需）、六面策略、边界段/永不省项、会话持续策略 | 四层/六面齐全；边界段在现有 prompt 注册表与默认布局；`work` 一任务一会话/无 `spine-continue`；场景覆盖六平台 |
| `life.js`（R6） | `LIFE_STATES`、`birthLife`、`normalizeLife`、`enterSleep`、`wakeLife`、`fireDueAlarms`、`addAlarm/updateAlarm/cancelAlarm/listAlarms`、`nextAlarmEntry`、`lifeSnapshot`、`describeLife`、`remainingText`、`legacyMigrationHints` | 生命状态纯底座：awake/sleeping、持久化结构、多个一次性/每日闹铃、按注入时区的本地日计算、错过补醒一次、剩余时间/提示/快照 | `test-role-life`：归一容错/旧 `mainEnergyMode` 不隐式进睡眠/睡醒幂等/多闹铃 CRUD/时区与跨日/同时到期只醒一次/错过多天只补一次/已醒只消耗/无闹铃无限睡/快照；纯模块不读盘不取真实时钟 |
| `rhythm.js`（R10） | `RHYTHM_BEATS`、`RHYTHM_DEFAULTS`、`RHYTHM_LIMITS`、`RHYTHM_PACKET_LIMITS`、`RHYTHM_NOTICE`、`RHYTHM_OPTIONS_TEXT`、`birthRhythm`、`normalizeRhythm`、`noteRhythmRealEvent`、`normalizeRhythmConfig`、`validateRhythmConfig`、`stateHeartbeat`、`planRhythm`、`tickRhythm`、`adjustRhythmCadence`、`buildRhythmPacket`、`renderRhythmPacket` | 三层节拍纯逻辑：状态心跳零模型、self/active 调度门控与安静/预算/冷却/时钟容错、节律调整锚点、极小 ≤600 字节律包 | `test-role-rhythm`：默认/坏值归一、睡眠/禁用/安静/预算/冷却/非主循环门、active 优先与回落、幂等/跨重启/回拨、节律包上限与固定措辞；`test-role-architecture`：纯模块无 fs、index 再导出、事件目录对齐 |
| `lib/role-runtime/rhythm-store.js`（R11，宿主） | `rhythmPathOf`、`readRhythmFile`、`writeRhythmFile`、`backupCorruptRhythm` | `<char>/subsystems/rhythm.json` 读写：读经 `normalizeRhythm`；缺失/损坏→安全默认；同目录临时文件 + rename 原子写；覆盖损坏文件前异目录备份原文（保留 5 份）；无正文/令牌 | `test-main-rhythm`：落盘/损坏回退/持久化冷却锚点；临时目录不碰真实 data |
| `lib/role-runtime/rhythm-service.js`（R11，宿主） | `createRhythmService`：`start/stop/tick/processIntent/status/readState/config`；`effectiveRhythmConfig(mainConfig)` | 主循环节律唯一调用方：life-service 2 秒 tick 的 `onTick`；配置/额度/活跃工作/真实活动输入；状态心跳零模型；仅 self/active due 先持久化再 `wakeMain`；消费 `rhythmIntent`（set-rhythm）；睡眠/忙/冷却不堆积 | `test-main-rhythm`：默认 30/7.5、零模型状态心跳、睡眠/安静/预算/真实事件/跨重启不重复、active 结束回落 self、节律包 detail、set-rhythm 生效/坏值/越权、同 tick 接线；`test-main-wait-events`：wait 返回 rhythm 帧 |
| `lib/role-runtime/life-store.js`（R7，宿主） | `lifePathOf`、`readLifeFile`、`backupLifeFile`、`writeLifeFile` | life.json 读写：读取经 `normalizeLife` 容错；写前备份 `<char>/backups/life/`、原子替换、审计 | `test-life-service`：缺失/损坏→awake、损坏原文备份、无临时文件残留、读不写盘 |
| `lib/role-runtime/life-service.js`（R7，宿主） | `createLifeService`：`start/stop/tick`、`sleep`、`alarmAdd/Update/Cancel/List`、`wakeNow`、`status/listStatus`、`isSleeping`、`processIntent` | 生命状态/闹铃唯一写入口 + 每 2s 调度 tick（多角色独立）+ 合法唤醒投递同一会话 + 消费桥接 `lifeIntent` | `test-life-service`：唯一写/备份/意图过期/角色不能 wakeNow/owner 幂等/多角色隔离/同时到期只醒一次/已醒只消耗/错过补一次/无闹铃一直睡/睡眠门控全理由/旧 plan 闹钟不绕过/桥接 sleep→wait 返 alarm/同会话/代际 12 |
| `chat-policy.js`（R17） | `CHAT_POLICY_DEFAULTS/LIMITS`、`qqGroupPolicyKey/wechatGroupPolicyKey/mobileGroupPolicyKey/parsePolicyKey`、`normalizeMatchText/findPolicyTokenMatch/matchPolicyMessage`、`birthChatPolicy/normalizeChatPolicy/validateChatPolicyPatch`、`migrateLegacyChatPolicy`、`birthGroupPolicyState/normalizeGroupPolicyState/applyPolicyMessage/evaluatePolicyTick/evaluateProactive/ackProactive`、`localDayKey/localMinuteOfDay/resolveQuietWindows/isQuietMinute` | 群聊策略纯真源：key 解析、归一/严格校验、旧配置迁移提案、称呼暗号匹配、called/online 批处理/冷却/每日额度/睡眠排队/主动开话题候选纯状态推进 | `test-chat-policies`：默认/校验/重复/边界/不误命中/迁移提案/三端纯判定/主动窗口额度重启/安静时段；`test-role-architecture` 纯模块无 fs |
| `src/conversation/chat-policy-runtime.js`（R17/R18，带 fs；宿主经 `../../../src/...` 引用） | `chatPoliciesPath/chatPolicyStatePath/readChatPolicies/writeChatPolicies/readChatPolicyState/writeChatPolicyState`、`createChatPolicyRuntime`（`getPolicy/listPolicies/setPolicy/updatePolicy/deletePolicy/processInbound/tick/markProactiveDelivered`） | `<角色>/subsystems/chat-policies.json` 原子写/写前备份/损坏安全默认；按平台运行态 `chat-policy-state-<platform>.json`；入站判定/定时拍/主动候选 `onWake` 回滚与确认；主人 HTTP 与手机 actionHandler 共用写入口 | `test-chat-policies`：原子写/备份/损坏默认/删除/权限/三端 tick/重启持久/失败回滚 |
| `src/bridge/routes/chat-policies.js`（R17） | `createChatPolicyRoutes`（GET/POST `/api/chat-policies`：list/get/create/set/update/delete；`x-agent-token` 403 `CONSOLE_ONLY`） | 群聊策略主人控制面（给 S8 页面稳定 JSON 契约） | `test-chat-policies`：角色 token 拒绝/主人读写/非法 400/私聊 key 拒/列表契约 |
| `index.js` | 统一 re-export | 给后续阶段一个入口 | 纯模块无 fs；`test-role-architecture` 全绿 |

**校验命令**（都只读）：

```powershell
node scripts/test-role-architecture.mjs
node scripts/test-doc-links.mjs
node scripts/test-doc-single-truth.mjs
node scripts/test-doc-size.mjs
node scripts/test-standards-links.mjs
node scripts/test-gate-manifest.mjs
node scripts/gen-project-state.mjs --check
```

## 11. 架构图、关系表与自动检查（S10 R31 已落盘；生成物勿手改）

- 生成器：`scripts/gen-role-architecture.mjs`（唯一输入 = `src/role-runtime/*` 注册表 + `src/subsystems/catalog.js` + `src/capabilities/catalog.js`；只读）；PNG 光栅器 `scripts/render-role-architecture.py`（PIL + 本机中文字体，2x 超采样；不联网、不读配置/数据）。
- 交付（仓库内）：
  - `docs/architecture/P74-role-runtime.mmd`：Mermaid 源（`flowchart TB` + 6 个 subgraph；逐组事件的源→目标连线标签；旧源节点虚线样式）；
  - `docs/architecture/P74-role-runtime.svg`：纯 JS 矢量海报（与 Mermaid 同一份模型；分组泳道 + 卡片 + 带标签的泳道连线）；
  - `docs/architecture/P74-role-runtime.png`：与 SVG **同一布局 primitives** 经 PIL 光栅化；宽 3200（≥1600）、高度随布局；文字为 16–40px 中文字体（局部截图人工核对过可读）；
  - `docs/ROLE-RUNTIME-RELATIONS.md`：关系表——§0 总览、§1 事件 48 行、§2 记忆 13 行 + 13 读者、§3 工具能力 42 行、§4 提示词 4 层 + 6 面、§5 页面 10 行、§6 状态 10 行、§7 横切铁律 11 行（每行：id、源→目标/关系、生产者/消费者、门控/不变量、对应测试/证据）、§8 维护规则。行数会随注册表变化，以生成物为准。
- 模型口径：节点内容在生成器 `nodeSpecs()`、泳道在 `laneSpecs()`；图与表都从 `collectFacts()`（注册表快照）派生。**注册表新增/删除任何事件、记忆分类或读者、工具能力、提示词层或面、页面（`ROLE_SURFACES`）后，必须重跑 `node scripts/gen-role-architecture.mjs` 并提交四处交付**；状态类（`STATE_IDS`）与横切铁律（`INVARIANTS`）在生成器内登记，枚举值（`LIFE_STATES`/`ALARM_KINDS`/`LIFE_WAKE_SOURCES`/`RHYTHM_BEATS`/`CHAT_POLICY_MODES`/引擎状态）取自注册表，守门代码与测试路径在生成时核对存在。
- 自动检查（新门禁，已登记 `scripts/tests.manifest.json`；`node scripts/test-role-architecture-delivery.mjs`）：
  1. 交付与生成器对当前注册表的输出**逐字节一致**；CLI `--out-dir` 两次重渲染（含 PNG）的 SHA-256 完全一致且与 `docs/` 交付一致；纯函数两次生成一致；
  2. 关系表每个小节的行集合 = 注册表 id 集合（**漏行 / 多出注册表外条目 / 重复**都失败）；Mermaid 与图布局文本逐 id 覆盖全部注册表条目（**漏登记即失败**）；
  3. **负例**：注册表新增一条事件 / 工具能力而图或表没重生成 → 校验报漏；重新生成 → 自动出现并通过（证明派生而非写死）；删掉 Mermaid 的事件 id / 提示词层 id、删关系表一行记忆或工具或页面、图布局少工具 / 页面 / 状态 id、布局宽度 <1600、伪 SVG / 伪 PNG / 空交付 → 都会被 `validateDelivery` 抓住；
  4. SVG 根属性 / viewBox / 尺寸 / 文本图元与布局一致且宽度 ≥1600；PNG 签名 / IHDR / IDAT / IEND 可解析、宽 3200 = 画布 = SVG、体积像真图；伪 PNG、截断 PNG、宽度不足 800 的 PNG、占位 SVG 均判失败；
  5. 生成器引用的守门代码 / 测试证据路径全部存在；新门禁已登记 manifest 且 `tags` 含 `gate`、`domain` 含 `docs`。
- 重新生成 / 校验命令：
  ```powershell
  node scripts/gen-role-architecture.mjs            # 写 docs/architecture/* 与 docs/ROLE-RUNTIME-RELATIONS.md（PNG 需本机 python + Pillow + 中文字体）
  node scripts/gen-role-architecture.mjs --check    # 只校验，不写盘
  node scripts/test-role-architecture-delivery.mjs  # 自动检查（含负例与幂等）
  ```
- 原 R2 的“最终图与生成器在 S10 统一产出”规划已由本节落地；§10 的 `test-role-architecture` 仍负责注册表本身（纯模块、映射、路径）的校验，两者互补。

## 12. 变更约束

- 新增子系统/能力页/事件/记忆分类/工具能力/提示词层：先改唯一来源（对应 catalog 或 `src/subsystems/catalog.js`/`src/capabilities/catalog.js`），再改 `src/role-runtime/*` 与 `test-role-architecture`；S2 以后接线阶段还要同步文档与受影响域测试。
- 本文禁止写死版本号、门禁条数、千位以上行数等会变的数字；改为指向 `docs/PROJECT-STATE.md` 或代码真源。
- 旧文档（ARCHITECTURE/PROMPT-SPEC/SUBSYSTEMS/FILE-MAP 等）中与 P74 目标冲突的现状口径，在 S10/R31 统一更新或归档指针；R2 只加 AGENTS/CONTEXT-MAP/STANDARDS 的最小指针。

## 13. P74-S7 落地（R20–R24：提示词、上下文与工具面）

- **按日完整手册**：`src/prompt-daily.js` 持久账本 `<角色>/subsystems/prompt-injection.json`（原子写/跨进程锁/写前备份，只存 day/hash/sessionId/deliveredAt）；角色 × 五常驻面（main/qq/wechat/bili/paint）× 角色时区本地日。每面当天首次启动给完整手册（主循环任意原因首次醒来也走完整版 + 本次状态），之后同面续接/同日新 DSH 会话只给精简开场（身份 + 安全边界/硬闸索引 + 当前场景/时间/令牌 + 工具/规则按需指针）；跨午夜同一常驻会话次日第一次重启算新一天；睡眠中运行时不进入账本；`promptDaily.enabled=false` 可回退。`safety:true` 段固定 both 且不受 stage/event 过滤（每轮都在）；各面续接预算按实测更新（主循环 tick 最低 2400、QQ 续接 ≤2800、QQ 唤醒 baseBudget 最低 4600）。
- **默认手册/旧口径**：registry 41；六面默认框架/工具/清单/边界/脊梁按新机制重写（等待 5 分钟静默/补发≤2、主循环事件驱动 wait/节律、睡眠总闸 sleep/alarm、群 called/online/暗号/主动开场默认关、home_mailbox→conversation:<key>、记忆申请 submit/一次性只读、DSH 提前压缩、轻量 checkpoint 台账、按需 home_prompt）；B站/画画/工作只同步共用文案，不改业务规则。当前角色 6 段自定义已迁移（备份见 `_work/P74/s7/backup/` 与角色内 `backups/prompt-p74-s7/`）：6 段旧核心覆盖换新默认；个人补充原样保留在非核心自定义指针段 `p74-keep-qq-mailbox`(16字)/`p74-keep-main-json-args`(52字)/`p74-keep-thought-loop`(283字)；`scripts/migrate-prompt-p74.mjs` 预演默认只读、可幂等重跑，不改聊天/记忆正文。
- **动态工具面**：`src/role-runtime/tool-visibility.js` 纯函数（静态白名单仍在 `src/tool-scope.js`）按 profile + 能力开关计算最终 visibility/guard：QQ/微信移除 `ask_user_question`、`todo_write` 与第三方压缩 `compress/decompress/search_context/acp_status/acp_cache`；QQ 隐藏 `home_language_mode`，语音/表情/交付按 `socialV2.voice.enabled`、`sticker.enabled`、`tools.*`；微信 `wx_transcribe_voice` 按 `wechat.voice.asr.enabled`、`wx_send_voice` 按 `tts.enabled`，朋友圈读/赞/评/发布分别按 `wechat.moments.read/manualLike/manualComment/manualPublish + publish.enabled`；默认关不下发 schema。QQ 旧收尾/设唤醒工具仅兼容保留 schema/guard（提示词不再要求，后续决定退场）。预设移除 QQ/微信 native `tool-ask-user`/`tool-todo`；MCP 注册期（`mcp-snowluma-safe.js` toolInScope + `mcp-wechat-tools.js`）、`genzai/qq/wechat-tool-restrict.mjs` schema 隐藏与执行期 guard 全部同源；`TOOL_GENERATION=17`（P80-S6 加 `home_game` + `mcp__game__*`；16 为 P76-S2 新增仅 main 的 `home_capability`，受 `socialV2.tools.capability` 开关），`preset-fingerprint.js` 混入代际+当前能力面，配置/预设变化旧会话按既有机制退役。能力页文字角色调用补齐六面。
- **单会话 + 提前压缩 + 台账**：`subsystems.{main,qq,wechat,bili,paint}.singleSession` 默认 true；旧 config 显式 300000/350000 保留但不再触发固定线自动强制交接/提醒（`autoHandoffEnabled()`/各面代码门控）；手动 handoff/重置、工具/模型代际、角色切换、会话损坏/压缩失败兜底保留；工作仍一任务一会话；回退 `singleSession:false`。`src/prompt-compaction.js`：5 常驻预设 `compaction-basic` config `thresholdRatio 0.62/headroomTokens 32768/retainRatio 0.12/maxTokens 8192/compactionRetries 1/maxOverflowRetries 1/auto true`，工具输出裁剪保留 50000/45000/2000；实测 1M→620k、200k→124k、128k→79232、64k→23232 阈值（均早于硬上限、保留低于阈值），小窗口给 modelPolicies fallback 提示。`src/work-ledger.js`（在 `src/` 非纯 role-runtime）：`home_subsystem(action="checkpoint", changes={op,text?,kind?,id?,key?})` 轻量台账 `<角色>/subsystems/work-ledger.json`，主循环 bootstrap/tick/resume 与 QQ/微信唤醒注入精简【工作台账】（≤600 字；QQ/微信按会话 key + shared 隔离，群不见私聊/main）；20 条/200 字/1600 字预算、去重、done 保留不注入、备份+原子写；跨日/重启/压缩保留，不是第二套记忆/情绪。
- **验证/真机边界**：`test-prompt-daily`(30)、`test-prompt-p74`、`test-tool-visibility-p74`(131)、`test-context-p74`(79) 与全量门禁见 `_work/P74/s7/R24*.log`；真实 DSH 重启后的按日注入/能力切换退役/compaction 触发日志/checkpoint 工具 schema 列 R33 真机核对；本轮不 bump/tag/push/restart、不改真实 config/聊天/记忆（仅 Q23 批准的当前角色提示词迁移，有备份）。

## 14. P74 S8–S10 收口现状（R25–R32；R33 主人重启验收前不称通过）

**S8 电脑四页 + 手机必要入口（R25–R28，案例 `docs/cases/2026-12-19-p74-s8-console-ui.md`）**

- 通用原语进 `src-ui/03-primitives.js` + `console.css`：`StatusHero`（首屏状态条 + 常用操作行）、`CardGrid`（2–3 列自适应：≤1180 三→二、≤860 单列；不写 `height:100%`）、`InfoCard`、`AdvancedFold`（v2 折叠键 `genzai.collapse.v2.<id>`）；`CollapsibleCard` 加 `storageVersion`，旧「全部收起」不覆盖重做后的卡。
- 电脑四页：**桌宠**（`src-ui/16p-pet.js`：首屏运行/形态/皮肤/租约剩余/立刻收回/试播 + 四组默认展开 2 列 + 原始 JSON/旧调试折叠）、**安全与隐私**（`16-security.js`：总体结论条 + 待处理 + 3 状态卡 + 2 列对称分组 + 记忆审批指针）、**QQ**（`09-qq.js`：FaceBoard 常显、三名单 3 列、2 列常用卡：唤醒/逐群策略 QQ key/模型/连接/发送节奏/工具入口；旧折叠收进 v2「详细设置」）、**微信**（`09b-wechat.js`：顶部开关 + 三状态卡 + 风险告知、三名单 3 列、2 列常显：逐群策略 微信 key/发送与通道/发送与节奏/模型/朋友圈/语音/表情/提示词；诊断折叠、去掉过时未验文案）。开关页 `07-overview.js` 顶部「ta 的状态」（醒/睡、倒计时、无闹铃提示、闹铃数/下次/备注、排队数、立刻唤醒、闹铃增改取消）；记忆页顶部「跨会话记忆审批」小卡（只元数据、点名条目或限定文本、空表单拦截）。
- 手机端（仅配对主人加密信封）：聊天首屏生命条（倒计时/立刻唤醒/闹铃列表 + 新增改取消，离线安全不阻塞聊天）、群设置「逐群策略（仅主人）」（`group.policy-list/set`：模式/名字别名/主人暗号/主动开关/时段/每日上限，默认 called/主动关）、「我的 → 工具」记忆审批卡（`memoryAccess.list/approve/reject`，只元数据、点名条目或限定文本、空表单拦截）、当前房间「对方正在输入…」；主人控制面仍不受生命总闸拦，模型行动仍受 life 总闸。
- 测试：`scripts/test-p74-s8-ui.mjs`、`scripts/test-p74-s8-mobile.mjs`；夹具截图 `_work/P74/s8/shots/`（项目外；6 页 × 1440/1100/760 × 浅/深，36 张，`overflowX=0`）。真实重启后的 live 页面/点击与手机真机仍列 R33。

**S9 微信草稿占位「正在输入」真机（R29–R30；案例 `docs/cases/2026-12-19-p74-s9-wechat-typing-draft.md`、`_work/P74/s9/R29.md`、`_work/P74/s9/R30.md`）**

- R29 代码/协议/桥接/真实适配层安全状态机与 Node/Python 离线测试见 §5；配置 `wechat.send.typingDraft.enabled` 默认 false，仅主人显式改布尔 true 才走草稿；仅首条纯文字无引用；holdMs 复用首条延迟不叠加；失败零回车不回落普通发送；回车后读不到库 → UNKNOWN 不重投不二次回车。
- **R30 真机结论（主人 2026-12-19 上午口径）**：真实微信 4.2.0.53 主号窗口**没有显示「对方正在输入…」**；主人明确判断为微信侧限制，**不把未显示当代码失败，保留 R29 草稿占位设计**，不声称微信会显示正在输入；开关已恢复 `enabled:false`、保持默认关。真机成功路径：连续 4 次首条气泡真实走草稿占位，日志 `placed → submitted reason=ok`，`send diag matched=1/newRows=1/newSelfRows=1/newSelfTextRows=1`、`send kind=text ok=True channel=uia`；实验窗口内无 `abort`/`WECHAT_TYPING_DRAFT_INTERRUPTED`/`clean_failed`，未观察到重复/半截/占位发出（R30 的两次 lead 排查直发/随之回复不计入判定）。
- **未真机**：接管变体（中途改字 / 切前台 / 切会话 / 已有草稿 / 能力不可用回退）只有 R29 离线 Python/Node 测试，未在真实微信执行；群聊场景未做。不得写成真机通过。已有微信归档 15 个保留不删（详情与原因分布见 R30.md，其中 3 次为旧 180 秒超时误退休，已由 S5 修复）。

**R30 暴露的两项运行态问题与修复（已提交；需主人重启桥接/宿主后在 R33 复验）**

- **S3 修复 `de433458`（`_work/P74/s3/R30-fix-main-watchdog.md`）**：主循环旧卡住自动 safe steer 对主循环硬停用（`reconcile.js#maybeRecoverStuckTurnUnscoped` 固定 `autoSteerStuck:false`，即使旧配置 true 也不再自动发/不写 `turn-stuck/safe`；`autoSteerStuck` 默认 false）；旧 2 小时软提醒 `enforceSoftTurnLimit` 恒返回 false 退场（旧配置键/纯函数保留兼容单测）；手动「收一下」/手动 restart/显式开启的 `autoRestartStuck`（默认关）保留；进展时钟 `kernel.lastProgressAt` 在 wait 进入、真实事件返回、wait 清理取消、以及宿主 `observeMainEvent` 的任意非 `turn/end` 会话事件（3 秒节流）刷新，跨多个 wait 的常驻 turn 不再被误判无进展。
- **S5 修复 `eff6a601`（`_work/P74/s5/R30-fix-wechat-session-churn.md`）**：微信 `WECHAT_TURN_TIMEOUT_MS` 从固定 3 分钟硬超时改为**异常回合空闲兜底**——`chat.turn.lastActivityAt` 由 turn 开始、当前回合 DSH 事件、新入站、引擎保护的等待窗口（waiting / followup_due / activeLeaseUntil / pendingFollowUp）刷新；只有超过旧 timeoutAt、空闲达阈值且不在引擎保护内才动作；兜底只清 turn 状态（未回批次退回未读并 `scheduleWake('continue')`、已发不重投），不再 retire/归档/新建，审计改 `turn-idle-timeout`；5 分钟静默仍由统一引擎 `onSilenceExpired → cancelChatTurn`（同一 sessionId、不 retire）；QQ 判忙租约 `TURN_BUSY_LEASE_MS=15min` 改用 `max(v2TurnStartAt, v2TurnActivityAt)` 按真实活动续期（`v2TurnActivityAt` 在会话事件刷新、turn/end/retire 清理），无活动仍 15 分钟解除忙碌。
- 回归：`scripts/test-main-watchdog-r30.mjs`、`scripts/test-turn-watchdog.mjs`、`scripts/test-main-wait-events.mjs`、`scripts/test-chat-wechat-engine.mjs`、`scripts/test-wechat-runtime.mjs`、`scripts/test-qq-turn-activity-lease.mjs`、`scripts/test-chat-qq-engine.mjs`、`scripts/test-chat-completion.mjs` 等。

**S10 R31 架构交付**：见 §11；产物 `docs/architecture/P74-role-runtime.{mmd,svg,png}` + `docs/ROLE-RUNTIME-RELATIONS.md`；生成器/光栅器/检查脚本 `scripts/gen-role-architecture.mjs`、`scripts/render-role-architecture.py`、`scripts/test-role-architecture-delivery.mjs`；案例 `docs/cases/2026-12-19-p74-s10-architecture-close.md`。

**S10 R32 全量 QA 与验收包**：全量 `test-audit --concurrency 8 --quiet`、UI 四件、live `test-ui-symmetry`、`install --check`、文档/隐私/发布预检的真实结果与日志落 `_work/P74/s10/R32.md`（项目外）与 `_work/P74/s10/R32-audit-final.log`；会变的门禁数/断言数见 `docs/PROJECT-STATE.md`。主人验收清单 `_work/P74/ACCEPT.md`（计划 §6 八类逐项：操作步骤/看哪里/通过标准/未验如何记/证据位置/关联修复 + 未验/受限项）；重启、备份、回滚、验收步骤 `_work/P74/RESTART.md`。**R33 lead 自验（按主人授权；记录 `_work/P74/ACCEPT-SELF.md`；真人/长时不便利项按主人指示延后、出问题再修，不计通过、不阻塞）；R34 无失败修复项；R35 已收口**（版本 bump 与本地 annotated tag 仅本地，指向最终 HEAD；不 push、不发布、不加远端、不出公开包）。

**运行态（R32 记录，本轮不重启）**：DSH 于 2026-12-19 11:45:31 由主人重启，当前 GUI 端口 5938，已加载新前端/新宿主（含 S3/S5 修复）；桥接是 10:56 lead 手动启动的旧代码进程（S5 修复未生效，需主人按 RESTART 重启）；小助手是 R30 临时独立启动（R29 代码）。本轮未自动重启 DSH/桥接/小助手/微信，未真实发送消息，未改真实 `data/`、`config`、`~/.dsh`、未改真实角色/记忆正文。

**P76-S9 能力编排（R27–R28，未发布；工具面/代际不变）**

- 统一入口仍只有 `home_capability`（仅 `main`；`TOOL_GENERATION=17`，P80-S6 另加主循环 `home_game` 与游戏面 `mcp__game__*`；`src/role-runtime/tool-catalog.js` 的 `chat.home.capability` 与 `tool-visibility.js` 的 `socialV2.tools.capability` 开关未改）。QQ/微信/B站/画画/工作/游戏/开发 profile 不注册 `home_capability`、执行期拒绝。
- 角色侧“能力卡”由 `src/capabilities/cards.js#formatCapabilityCards` 从能力服务 `list` 快照实时生成（注册表 + 健康 + 主人启用/三档额度 + `declared` 未注册声明来源）；`list` 结果带 `card`，主循环提示经 supervisor `ctx.capabilityCardFor` 在启动/恢复/换段/每日首次完整手册与同日精简开场旁路注入（普通同日 tick/resume 不带；不新增 prompt-modules 段，registry 41 不变；不写死供应商/模型/价格、不泄漏 reasons/hint/路径/密钥/价格数字）。
- 场景路由/技巧指引写在 `src/prompt-segments/main.js`（main-tools/main-checklist）、`genzai-main` persona（源+生成 patch）与 `home_capability` 描述里：文字→`text`、观影→`understand_video`、听音→`understand_audio`、说话→`speak`、唱歌/歌曲→`sing`/`song`（未配置如实说并请主人设置/批准，不用 `speak` 冒充）、出图/出片→`image`/`video`（本地优先/云端需主人明确且受额度/不可取消只能等）、桌宠付费动作优先受控通道、技巧先查→读→按需保存且不替代租约/审批/额度；旧 `video_cli/home_music/paint_*/home_local_text` 兼容保留。库状态/代码落点见 `docs/CAPABILITY-MAP.md` 的 P76-S9 小节与 `docs/cases/2026-12-20-p76-s9-orchestration.md`。
- 运行中的 DSH 未重启：以上只在离线 fake ctx/临时数据根/现有测试中验证；真实会话生效与真机 provider/CUA 验收留 S10 维护窗口。
