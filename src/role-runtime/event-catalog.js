/**
 * @file src/role-runtime/event-catalog.js
 * @role 角色运行层事件源目录（P74-R2 骨架）：谁能叫醒谁、清醒/睡眠各怎么处理、哪些旧源退场
 * @exports EVENT_TARGETS, EVENT_GROUPS, EVENT_AWAKE_POLICIES, EVENT_SLEEP_POLICIES, EVENT_STATUSES,
 *          EVENT_TARGET_SURFACES, EVENTS, EVENT_IDS, EVENT_SLEEP_WAKE_IDS,
 *          eventDef, isKnownEventId, eventsForTarget, eventsForSurface, eventsForStatus,
 *          WAKE_REASON_EVENT_IDS, WAIT_EVENT_EVENT_IDS
 * @depends 仅标准库（纯数据/纯查询，不读盘、不读配置、不投 prompt）
 * @note 本目录只描述 **P74 目标语义**；`current` 字段记录 R1 看到的现状，仅作迁移提示。
 *       `awake` / `sleeping` 都是目标策略，不是今天的真实行为：
 *         awake:   wake=产生/唤起目标模型回合；observe=只记状态/账，不叫模型；none=不是唤醒源
 *         sleeping: wake=可从睡眠叫醒（只有主人「立刻唤醒」与闹铃两类）；queue=只入队，醒来再投；
 *                   observe=只记状态；drop=不投不唤醒
 *       旧源用 status='merge'（并入某目标事件/引擎）或 'retire'（直接退场）标记；
 *       它们的目标策略一律不唤醒，防止后续阶段把它们重新当事件用。
 * @ai 新增事件必须登记完整字段并过 scripts/test-role-architecture.mjs；
 *     改当前真实 wakeMain 理由/ wait 返回事件时同步 WAKE_REASON_EVENT_IDS / WAIT_EVENT_EVENT_IDS。
 */

export const EVENT_TARGETS = Object.freeze([
  'main', 'chat.qq', 'chat.wechat', 'bili', 'work', 'paint', 'game', 'none',
]);

export const EVENT_GROUPS = Object.freeze([
  'owner', 'command', 'approval', 'mailbox', 'self', 'rhythm', 'alarm', 'system',
  'conversation', 'subsystem', 'memory', 'notice', 'legacy',
]);

export const EVENT_AWAKE_POLICIES = Object.freeze(['wake', 'observe', 'none']);
export const EVENT_SLEEP_POLICIES = Object.freeze(['wake', 'queue', 'observe', 'drop']);
export const EVENT_STATUSES = Object.freeze(['active', 'merge', 'retire']);

/** 目标 → 所属运行层面（用于按子系统反查事件）。 */
export const EVENT_TARGET_SURFACES = Object.freeze({
  main: ['main', 'mobile-room'],
  'chat.qq': ['qq'],
  'chat.wechat': ['wechat'],
  bili: ['bili'],
  work: ['work'],
  paint: ['paint'],
  game: ['game'],
  none: [],
});

const ev = (value) => Object.freeze({
  status: 'active',
  mergedInto: Object.freeze([]),
  producers: Object.freeze([]),
  plannedProducer: '',
  promptTag: '',
  coalesce: 'none',
  current: '',
  note: '',
  ...value,
  mergedInto: Object.freeze([...(value.mergedInto ?? [])]),
  producers: Object.freeze([...(value.producers ?? [])]),
});

const SUP = 'plugins/dsh-genzai-sim-agi/lib/subsystems/supervisor/';
const LIB = 'plugins/dsh-genzai-sim-agi/lib/';

/** 角色运行层事件源（目标语义）。 */
export const EVENTS = Object.freeze([
  // ── 主人直接输入 / 主人任务（内围）──
  ev({
    id: 'owner.console', label: '主人在控制台说话', group: 'owner', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'console',
    producers: [`${LIB}console-chat-service.js`, `${SUP}main-control.js`, 'src/bridge/routes/subsystems.js'],
    current: 'console-inbox；deliverConsole 等待时 poke mainWakeAt→wait console；否则 steer/queue；不查 sleep',
    note: '主人在电脑控制台的直接输入；与手机私聊共用 console 短时/记录；清醒时同一主会话接。',
  }),
  ev({
    id: 'owner.mobile-private', label: '手机端私聊「ta 的房间」', group: 'owner', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'console',
    producers: [`${LIB}mobile-chat.js`, `${LIB}console-chat-service.js`],
    current: '手机私聊走 console-chat-service.sendOwner（与电脑控制台共用 console 桶）',
    note: '内围特例：手机端全部记录算内围；睡眠只入队，不新起回合。',
  }),
  ev({
    id: 'owner.mobile-group', label: '手机端群聊「ta 的房间」', group: 'owner', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'console',
    producers: [`${LIB}mobile-groups.js`],
    current: 'dispatchTo→短时 key=group:<roomId>→console-inbox+deliverConsole；不看角色生命状态',
    note: '内围特例；在手机群内复用逐群 called/online 策略（S6），但记忆属内围，不再当外部隔离群。',
  }),
  ev({
    id: 'owner.pet-task', label: '桌宠气泡「电脑任务」', group: 'owner', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'console',
    producers: [`${LIB}pet-brain.js`, `${LIB}mobile-pet.js`],
    current: 'dispatchComputerTask/手机 pet.task→console-inbox（【电脑任务】）+deliverConsole',
    note: '主人明确交代的电脑任务；睡眠只排队、不执行；在途任务到安全点收住。',
  }),
  ev({
    id: 'owner.pet-interaction', label: '桌宠互动/摸头喂食等', group: 'owner', target: 'main',
    awake: 'observe', sleeping: 'queue', promptTag: 'console',
    producers: [`${LIB}pet-brain.js`],
    current: 'noteInteraction→60 秒批处理只 appendConsoleMessage（【桌宠互动】），不 deliverConsole、不主动叫醒',
    note: '内围互动记录：只入队，在清醒的下次 wait/节律里交付；不叫醒睡眠。',
  }),

  // ── 请求 / 审批 ──
  ev({
    id: 'owner.request', label: '发给主循环的明确请求（内心/角色卡/子系统/工作）', group: 'owner', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'request',
    producers: ['src/bridge/routes/social-v2-home-tools.js', `${SUP}main-control.js`],
    current: 'inner-requests.json pending → wait event request',
  }),
  ev({
    id: 'owner.approval.owner-code', label: '主人审批码待消费', group: 'approval', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'owner-code',
    producers: ['src/subsystems/owner-codes.js', 'src/bridge/routes/subsystems.js'],
    current: 'wait 最先返回 owner-code；码有过期时间',
    note: '只给主循环消费（approve-plan/approve-danger）；睡眠不唤醒，过期自然失效。',
  }),
  ev({
    id: 'owner.approval.memory-forget', label: '关键记忆遗忘申请待处理', group: 'approval', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'memory-forget',
    producers: ['src/subsystems/memory-forget.js', 'src/bridge/routes/subsystems.js'],
    current: 'wait event memory-forget → home_memory_deep(review-forget)',
  }),
  ev({
    id: 'owner.wake-now', label: '主人「立刻唤醒」', group: 'alarm', target: 'main',
    awake: 'wake', sleeping: 'wake', promptTag: 'owner-wake',
    producers: [`${LIB}routes/subsystems.js`, 'plugins/dsh-genzai-sim-agi/src-ui/07-overview.js'],
    current: 'routes/subsystems.js wake-main→wakeMain({reason:"manual"})；与普通主动手动叫醒未区分',
    note: '仅主人本人经桌面/手机控制面触发的受权唤醒；是睡眠时允许醒来的两类之一（另一类是 alarm.due）。',
  }),
  ev({
    id: 'alarm.due', label: 'ta 自己的闹铃/提醒到点', group: 'alarm', target: 'main',
    awake: 'wake', sleeping: 'wake', promptTag: 'alarm',
    producers: [`${LIB}plan-alarms.js`],
    plannedProducer: 'src/role-runtime/life.js（S3 统一闹铃调度器）',
    current: 'plan-alarms 扫 inner-state plans.alarmAt；quiet 23:30–08:30、dailyMax 8；wakeMain reason=plan；回退发 QQ',
    note: '统一成多个一次性/每日闹铃；不受安静时段；关机/退出错过下次启动补醒一次；角色与主人可设改取消；无闹铃可无限期睡。',
  }),

  // ── 命令 / 信箱 ──
  ev({
    id: 'command.state', label: '工作单/命令表状态变化', group: 'command', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'command',
    producers: ['src/subsystems/commands.js', 'src/bridge/routes/subsystems.js', `${SUP}main-loop.js`],
    current: 'wait command（签名变化）；kernelPump/tickMain 也会 wakeMain({reason:"command"})',
    note: '任务派发/审批/回写/取消的明确状态事件；需合并去重，避免与 mailbox 双叫。',
  }),
  ev({
    id: 'mailbox.for-main', label: '信箱：发给主循环的留言', group: 'mailbox', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'mailbox',
    producers: ['src/subsystems/mailbox.js', 'src/bridge.js', `${SUP}work.js`],
    current: 'listMailbox(to:main, unread) 首次见新 unread→wait mailbox',
    note: '只保留明确发给主循环的人类/子系统留言；系统催促型通知见 mailbox.system-nudge。',
  }),
  ev({
    id: 'mailbox.work-result', label: '工作结果/审批请求回报', group: 'mailbox', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'mailbox',
    producers: [`${SUP}work.js`],
    current: 'sendMailbox({from:"work",to:"main"}) + 命令 done/failed 状态',
    note: '派给工作的任务结果/待批节点；明确交给 ta 的当时事件，不是别处动静。',
  }),
  ev({
    id: 'mailbox.system-nudge', label: '自动续接用尽/内部催促型通知', group: 'mailbox', target: 'main',
    status: 'merge', mergedInto: ['mailbox.for-main'], awake: 'none', sleeping: 'drop',
    producers: [`${SUP}main-loop.js`, 'src/memory-consolidation.js'],
    current: '自动续接用尽等写 mailbox，unread 会以 mailbox 事件叫醒',
    note: '应只留审计/状态，不单独充当唤醒源；确认需要模型处理的才归入正式留言。',
  }),

  // ── 主循环自驱 / 节律（只主循环专属）──
  ev({
    id: 'self.task-due', label: 'ta 给自己排的自选任务到点', group: 'self', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'self-task',
    producers: ['src/subsystems/self-work.js', `${SUP}self-work.js`],
    current: 'maybeSelfWork 2 秒节拍；wait 中写 console-inbox+poke（伪装 console）；否则 wakeMain({reason:"self"})；默认关',
    note: '自驱任务事件：清醒可叫醒/进入有活节奏；睡眠只 defer 排队；提示块不得伪装主人 console。',
  }),
  ev({
    id: 'self.intent-due', label: '每日 1 件自主意图（默认关）', group: 'self', target: 'main',
    status: 'merge', mergedInto: ['self.task-due', 'rhythm.self-heartbeat'], awake: 'none', sleeping: 'drop',
    producers: ['src/subsystems/intent.js', `${SUP}intent.js`],
    current: 'maybeIntent 2 秒节拍；wait 中写 console-inbox+poke；否则 wakeMain({reason:"intent"})；默认关',
    note: 'P74 S4 R11："学习/推进"复用现有规划/自选任务/待办，不建第二套；本项合并入自驱节律/任务，不保留独立唤醒通道。',
  }),
  ev({
    id: 'rhythm.self-heartbeat', label: '主循环自驱心跳（默认 30 分钟）', group: 'rhythm', target: 'main',
    awake: 'wake', sleeping: 'drop', promptTag: 'self-heartbeat',
    producers: ['src/role-runtime/rhythm.js', 'plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js'],
    current: 'R11 已接：宿主 rhythm-service 随 life-service 2 秒 tick 调 tickRhythm；到点先持久化 rhythm.json 再 wakeMain({reason:"rhythm-self"})；等待中 wait 返回 rhythm 帧（detail=节律包），非等待走同一会话 prompt；睡眠/安静/预算/冷却不 due 不入队',
    note: '只主循环独有；清醒时按节奏的极小“节律包”；睡眠零心跳；无待办不空转；不与真实事件抢跑。',
  }),
  ev({
    id: 'rhythm.active-heartbeat', label: '有活时的短节律心跳（5–10 分钟）', group: 'rhythm', target: 'main',
    awake: 'wake', sleeping: 'drop', promptTag: 'active-heartbeat',
    producers: ['src/role-runtime/rhythm.js', 'plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js'],
    current: 'R11 已接：仅 hasActiveWork===true（self-work 任务 status=woke 或 inner-state 计划 status=doing）时以 rhythm-active 取代 self 候选；到点先持久化 rhythm.json 再唤醒主循环；阻塞/睡眠直接跳过不堆积',
    note: '只有存在活跃自我任务/未完成计划时才启用；安静时段/额度/睡眠/刚有真实事件时跳过或合并。',
  }),
  ev({
    id: 'rhythm.state-heartbeat', label: '状态心跳（时间/待办/上次活动）', group: 'rhythm', target: 'main',
    awake: 'observe', sleeping: 'observe', promptTag: '',
    producers: ['src/role-runtime/rhythm.js', 'plugins/dsh-genzai-sim-agi/lib/role-runtime/rhythm-service.js'],
    current: 'R11 已接：宿主 rhythm-service 每 tick 调 tickRhythm.stateHeartbeat；只更新 lastStateAt/stateBeatCount（约 45 秒一次或按 tick），wake 恒 false、action 仅 none|state，不产生模型回合/不入唤醒队列',
    note: '零模型调用：只更新状态/账；睡眠也只在有状态事务时更新、不 poke、不唤醒。',
  }),

  // ── 系统/异常恢复 ──
  ev({
    id: 'anomaly.resume', label: '异常中断后的短续接', group: 'system', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'resume',
    producers: [`${SUP}main-loop.js`, `${SUP}reconcile.js`],
    current: 'kernelPump planAutoResume / tickMain 5 分钟兜底 / enforceTurnLimit 取消后 enqueue / 卡住 restart 后 enqueue',
    note: '只留真正异常（中断/卡住恢复/强制收尾后续做）；不能作为每 5 分钟的常态唤醒；睡眠只排队不启动新回合。',
  }),
  ev({
    id: 'anomaly.turn-stuck', label: '回合卡住/无进展的安全提醒与恢复', group: 'system', target: 'main',
    awake: 'wake', sleeping: 'queue', promptTag: 'turn-stuck',
    producers: [`${SUP}main-loop.js`, `${SUP}reconcile.js`],
    current: 'maybeRecoverStuckTurn：safe→sessions.prompt steer；restart→cancel+enqueue resume；enforceSoftTurnLimit 2 小时 steer 软提醒',
    note: '保留为异常安全阀；文案不再沿用旧交接/收尾口径；不因正常长等待误判（等 2×timeout+60s 之外才算）。',
  }),
  ev({
    id: 'system.startup-recover', label: '进程启动/开关打开后的恢复', group: 'system', target: 'main',
    awake: 'wake', sleeping: 'observe', promptTag: 'startup',
    producers: [`${SUP}main-control.js`, `${SUP}reconcile.js`],
    current: 'startMainUnscoped 直接 sessions.prompt bootstrap/resume（不经 wakeGate）；needsStartupPrompt→wakeMain startup',
    note: '醒来按生命状态：awake 可恢复；sleeping 只恢复状态不投 prompt；关机跨过闹铃按闹铃补醒规则处理（不靠 startup 偷跑）。',
  }),

  // ── 聊天面（QQ / 微信）──
  ev({
    id: 'chat.qq.inbound', label: 'QQ 私聊/群入站消息', group: 'conversation', target: 'chat.qq',
    awake: 'wake', sleeping: 'queue', promptTag: 'qq:called',
    producers: ['src/bridge/inbound.js', 'src/bridge/wake.js'],
    current: 'evaluateWakeTriggerV2（private/anyMessage/atMention/nameMention/keyword/question/speaker/probability）→8 秒合并→sendWakePromptV2→deliverPrompt；不看角色生命状态',
    note: 'S5/S6：统一聊天引擎+QQ 适配；清醒按逐群/私聊策略与连续 5 分钟静默；睡眠只入队；等待中的新消息返回同一会话。',
  }),
  ev({
    id: 'chat.qq.timer-legacy', label: '旧 QQ 定时唤醒（replyCheck / timeout / closure）', group: 'legacy', target: 'chat.qq',
    status: 'merge', mergedInto: ['chat.qq.followup-due', 'chat.qq.silence-expired'], awake: 'none', sleeping: 'drop',
    producers: ['src/bridge/wake-timers.js', 'src/bridge/wake.js', 'src/bridge.js'],
    current: 'sleepUntil→timeout、回复后 replyCheck、closure 抑制；qq_set_wake_config/close_conversation/reply_and_finish 仍暴露',
    note: 'S5 由统一引擎的静默轮/补发定时替代；旧配置兼容但不再作为唤醒与收尾通道。',
  }),
  ev({
    id: 'chat.qq.followup-due', label: 'QQ 主动补发定时到点（最多 2 次）', group: 'conversation', target: 'chat.qq',
    awake: 'wake', sleeping: 'drop', promptTag: 'qq:followup',
    plannedProducer: 'src/conversation/engine.js（S5）',
    note: '只在进行中对话内、由 ta 决定补不补；对方新消息清零；结束/睡眠/取消撤销；定时器持久化。',
  }),
  ev({
    id: 'chat.qq.silence-expired', label: 'QQ 连续 5 分钟静默到期（零模型收尾）', group: 'conversation', target: 'none',
    awake: 'none', sleeping: 'drop', plannedProducer: 'src/conversation/engine.js（S5）',
    note: '静默结束本轮；不调模型补“拜拜”；代码定时器即可完成。',
  }),
  ev({
    id: 'chat.wechat.inbound', label: '微信私聊/群入站消息', group: 'conversation', target: 'chat.wechat',
    awake: 'wake', sleeping: 'queue', promptTag: 'wechat:called',
    producers: ['src/bridge/wechat/runtime.js'],
    current: 'runtime tick/pollOnce/ingestMessage→scheduleWake(called/continue)→deliverWake→genzai-wechat 会话；没有等待工具；不看生命状态',
    note: 'S5 R14 接入统一聊天引擎+新增 wx_* 等待工具；睡眠只入队；连续 5 分钟静默/补发/节奏与 QQ 同规则；群策略走 S6。',
  }),
  ev({
    id: 'chat.wechat.command', label: '主循环派给微信会话的任务', group: 'conversation', target: 'chat.wechat',
    awake: 'wake', sleeping: 'queue', promptTag: 'wechat:command',
    producers: ['src/bridge/wechat/runtime.js', `${SUP}reconcile.js`],
    current: 'home_command(create,target=wechat)→reconcile 派发→dispatchCommand→scheduleWake(command)→wechat:command 场景',
    note: '明确子任务；睡眠只标待处理不派发；在途到安全点收尾并回写结果。',
  }),
  ev({
    id: 'chat.wechat.followup-due', label: '微信主动补发定时到点（最多 2 次）', group: 'conversation', target: 'chat.wechat',
    awake: 'wake', sleeping: 'drop', promptTag: 'wechat:followup',
    plannedProducer: 'src/conversation/engine.js（S5）',
  }),
  ev({
    id: 'chat.wechat.silence-expired', label: '微信连续 5 分钟静默到期（零模型收尾）', group: 'conversation', target: 'none',
    awake: 'none', sleeping: 'drop', plannedProducer: 'src/conversation/engine.js（S5）',
  }),

  // ── 其他子系统（受总闸；独立调度，不是主循环事件）──
  ev({
    id: 'subsystem.bili.event', label: 'B站互动事件（私信/评论/直播/动态等）', group: 'subsystem', target: 'bili',
    awake: 'wake', sleeping: 'queue', promptTag: 'bili:event',
    producers: [`${LIB}scheduler.js`],
    current: 'scheduler 生物钟+9 类事件直接 promptBili；不查角色生命状态',
  }),
  ev({
    id: 'subsystem.bili.clock', label: 'B站生物钟到点', group: 'subsystem', target: 'bili',
    awake: 'wake', sleeping: 'queue', promptTag: 'bili:clock',
    producers: [`${LIB}scheduler.js`],
    current: 'scheduler tick→promptBili；事件优先于生物钟',
  }),
  ev({
    id: 'subsystem.work.dispatch', label: '工作子系统派单/阶段推进', group: 'subsystem', target: 'work',
    awake: 'wake', sleeping: 'queue', promptTag: 'work',
    producers: [`${SUP}work.js`, `${SUP}reconcile.js`],
    current: '主循环 home_command(create,target=work) 经 supervisor/work.js 起 genzai-work 任务会话；一任务一会话',
    note: '睡眠时不新起工作回合/新步骤；在途到安全点；结果/审批入队（mailbox.work-result / command.state）。',
  }),
  ev({
    id: 'subsystem.paint.dispatch', label: '画画子系统任务派单', group: 'subsystem', target: 'paint',
    awake: 'wake', sleeping: 'queue', promptTag: 'paint',
    producers: [`${SUP}paint.js`, `${SUP}reconcile.js`],
    current: '主循环 home_command(create,target=paint)→paint 会话/单队列；只按主循环派单',
    note: '受总闸：睡眠不派发/不启动新任务；在途到安全点；不再固定 30/35 万交接。',
  }),
  // P80-S6：游戏面（第七子系统）。事件来自探活/游戏内事件流（S7 接真实适配器），S6 只有探活与假服务。
  ev({
    id: 'subsystem.game.event', label: '游戏事件（进来了/有事发生）', group: 'subsystem', target: 'game',
    awake: 'wake', sleeping: 'queue', promptTag: 'game',
    producers: [`${SUP}game.js`, `${SUP}reconcile.js`],
    current: 'game-runtime tick → 起/复用 genzai-game-<角色>-<gameId> 会话 → game_events；同一时间只活跃一个游戏',
    note: '受总闸：睡眠不起新回合；游戏关掉/空闲到点先复盘再归档；不代打、不模拟键鼠。',
  }),

  // ── 纯通知（不叫模型）──
  ev({
    id: 'health.watch', label: '本地看护/通道健康事件', group: 'notice', target: 'none',
    awake: 'observe', sleeping: 'observe',
    producers: [`${LIB}health-watch.js`, 'src/health-watch.js'],
    current: '写 data/gate-events.jsonl（gate=health）+ 控制台横幅/手机 toast；不通知主循环',
    note: '只喊不拉起；保持非模型面。',
  }),
  ev({
    id: 'security.event', label: '安全/审计事件', group: 'notice', target: 'none',
    awake: 'observe', sleeping: 'observe',
    producers: ['src/security-events.js'],
    current: '写 data/state/security-events.jsonl（只动作/时间/理由）；安全页读取；不通知主循环',
  }),

  // ── 旧唤醒源：退场/并入（不再作为目标唤醒事件）──
  ev({
    id: 'memory.revision', label: '原始“记忆有更新”', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: ['src/memory-write-service.js', 'src/bridge/routes/subsystems.js', 'src/subsystems/memory-gate.js'],
    current: 'wait 发现 revision 变化且 shouldWakeMainForMemory（非 short 或非 qq 来源或心跳到期）→event memory/heartbeat 叫醒主循环',
    note: 'P74：原始“记忆有更新”不单独叫醒；真实消息/请求/命令/结果已经由各自事件承载；摘要放到下次真实事件或自驱节律。',
  }),
  ev({
    id: 'wait.timeout', label: 'wait 到点超时返回', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: ['src/bridge/routes/subsystems.js'],
    current: 'P74-R6 已退场：timeoutMs 仅兼容记录，wait 不再因到点向模型返回 timeout',
    note: 'R6：主循环 wait 事件化（长轮询，DSH toolCallTimeoutMs 放大）；到点不调模型。',
  }),
  ev({
    id: 'wait.lease', label: 'wait 等待租约登记回执（回退模式，不是事件源）', group: 'system', target: 'none',
    awake: 'none', sleeping: 'drop',
    producers: ['src/bridge/routes/subsystems.js'],
    current: 'P74-R6：subsystems.main.waitMode=lease（或 GENZAI_MAIN_WAIT_MODE=lease）时，wait 无待处理事件则登记 mainWaitLease 并返回 event=lease（本轮收尾，不叫醒新回合）；真实事件到来由桥接探针写 mainLeaseWake，宿主 kernelPump 用 wakeMain 唤回同一 DSH 会话',
    note: '回退通道的登记回执，不是“主人/系统事件”，不进入睡眠唤醒白名单，也不产生空转模型回合。',
  }),
  ev({
    id: 'heartbeat.state', label: '旧 5 分钟 wait/kernelPump 心跳', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: ['src/bridge/routes/subsystems.js', `${SUP}main-loop.js`, 'src/subsystems/memory-gate.js'],
    current: '已退场（R11）：wait 不再有 heartbeatDue；kernelPump 不再 buildHeartbeatText/noteHeartbeat/poke；wakeMain 对 heartbeat 直接 skipped:retired-reason，不入队列',
    note: '由状态心跳（零模型）+ rhythm.self-heartbeat / rhythm.active-heartbeat 取代；睡眠零心跳。',
  }),
  ev({
    id: 'offline-resume', label: '离线看门狗“你离线了快去 wait”', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: [`${SUP}main-loop.js`],
    current: '已退场（R11）：mainOfflineWatchdog 只清计时并返回 skipped:retired-offline-resume，不再投“回 wait”短提示；wakeMain 对 offline-resume 直接跳过',
    note: 'P74 明确要清理/并入节律器的反复提示；不要每 60 秒拉模型回 wait。真正异常中断仍由 kernelPump 的 planAutoResume 短续接。',
  }),
  ev({
    id: 'kernel.tick', label: '旧 tick（有活时每约 60 秒）', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: [`${SUP}main-loop.js`],
    current: '已退场（R11）：非常驻 tickMain 不再按 tickMs 定时 wakeMain tick；wakeMain 对 tick 直接 skipped:retired-reason，不入队列',
    note: '不产生模型回合；推进归任务台账/自驱节律（rhythm-self / rhythm-active）。',
  }),
  ev({
    id: 'kernel.think', label: '旧 think（有活时每约 30 分钟）', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: [`${SUP}main-loop.js`],
    current: '已退场（R11）：非常驻 tickMain 不再按 thinkIntervalMs 定时 wakeMain think；wakeMain 对 think 直接 skipped:retired-reason，不入队列',
    note: '由主循环专属自驱心跳（rhythm-self 默认 30 分钟；有活 rhythm-active 默认 7.5 分钟）取代，不再由遗留 tick/think 触发。',
  }),
  ev({
    id: 'watchdog.legacy', label: '旧非驻留主循环看门狗', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: [`${SUP}reconcile.js`],
    current: '仅 residentMain!==true：90 秒未 prompt 且不在 wait→wakeMain watchdog（5 分钟冷却）',
  }),
  ev({
    id: 'recall', label: 'recall（仅声明、无生产者）', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: ['src/subsystems/energy.js'],
    current: '只在 energy.js 的 PROACTIVE_WAKE_REASONS 名称表里；不在 main-wake.js WAKE_REASONS；enqueue 会被归一为 tick',
    note: '目录漂移清理项；不得新增生产者。',
  }),
  ev({
    id: 'handoff.auto-context', label: '固定 30/35 万自动交接提醒/换会话', group: 'legacy', target: 'main',
    status: 'retire', awake: 'none', sleeping: 'drop',
    producers: [`${SUP}handoff.js`, 'src/subsystems/handoff.js'],
    current: 'contextTokens≥300k 记 mainHandoffDue+提醒；≥350k 或 5 分钟后 performHandoff 换新会话并重投完整 bootstrap',
    note: 'S7 R23：停用固定阈值强制交接；DSH 原生 compaction 提前触发 + 轻量工作台账；只保留手动/模型请求/异常换会话。',
  }),
  ev({
    id: 'console.self-work-block', label: '自驱/意图块伪装成主人 console', group: 'legacy', target: 'main',
    status: 'merge', mergedInto: ['self.task-due', 'rhythm.self-heartbeat'], awake: 'none', sleeping: 'drop',
    producers: [`${SUP}self-work.js`, `${SUP}intent.js`],
    current: 'wait 中 maybeSelfWork/maybeIntent 把提示块 appendConsoleMessage+poke mainWakeAt，wait 以 event=console 交给模型',
    note: '拆分：不能再伪装主人消息；改走自驱事件/节律（清醒才投，睡眠不投）。',
  }),
  ev({
    id: 'memory.consolidation-result', label: '记忆整理后台产出草稿/通知', group: 'memory', target: 'main',
    status: 'merge', mergedInto: ['mailbox.for-main'], awake: 'none', sleeping: 'drop',
    producers: ['src/memory-consolidation.js', `${SUP}main-loop.js`],
    current: 'maybeConsolidate 后台跑；结果 sendMailbox 给 main→wait mailbox 叫醒',
    note: '后台整理不是实时事件；结果只入队/状态，不在睡眠中单独叫醒。',
  }),
]);

export const EVENT_IDS = Object.freeze(EVENTS.map((item) => item.id));
const BY_ID = new Map(EVENTS.map((item) => [item.id, item]));

/** 睡眠时允许醒来的事件 id（只有主人立刻唤醒与她的闹铃）。 */
export const EVENT_SLEEP_WAKE_IDS = Object.freeze(['owner.wake-now', 'alarm.due']);

/** 当前真实 wakeMain 理由 → 目标事件 id（含只在 energy.js 声明过的 recall，用于目录一致性门禁）。 */
export const WAKE_REASON_EVENT_IDS = Object.freeze({
  manual: ['owner.wake-now'],
  'owner-code': ['owner.approval.owner-code'],
  command: ['command.state'],
  handoff: ['handoff.auto-context'],
  request: ['owner.request'],
  'memory-forget': ['owner.approval.memory-forget'],
  mailbox: ['mailbox.for-main', 'mailbox.work-result'],
  plan: ['alarm.due'],
  memory: ['memory.revision'],
  'offline-resume': ['offline-resume'],
  heartbeat: ['heartbeat.state'],
  watchdog: ['watchdog.legacy'],
  startup: ['system.startup-recover'],
  resume: ['anomaly.resume'],
  self: ['self.task-due'],
  intent: ['self.intent-due'],
  // P74-R11：主循环专属节律心跳（宿主 rhythm-service 产生；旧 tick/think/heartbeat/offline-resume 已退场）。
  'rhythm-self': ['rhythm.self-heartbeat'],
  'rhythm-active': ['rhythm.active-heartbeat'],
  tick: ['kernel.tick'],
  think: ['kernel.think'],
  recall: ['recall'],
});

/** 当前真实 wait 返回事件 → 可能对应的目标事件（manual 是多来源 poke 的历史合集）。 */
export const WAIT_EVENT_EVENT_IDS = Object.freeze({
  'owner-code': ['owner.approval.owner-code'],
  console: ['owner.console', 'owner.mobile-private', 'owner.mobile-group', 'owner.pet-task', 'self.task-due', 'self.intent-due'],
  request: ['owner.request'],
  command: ['command.state'],
  'memory-forget': ['owner.approval.memory-forget'],
  mailbox: ['mailbox.for-main', 'mailbox.work-result'],
  'owner-wake': ['owner.wake-now'],
  alarm: ['alarm.due'],
  rhythm: ['rhythm.self-heartbeat', 'rhythm.active-heartbeat'],
  lease: ['wait.lease'],
});

/** 取一条事件定义；未知 id 返回 null。 */
export function eventDef(id) {
  return BY_ID.get(String(id ?? '').trim()) ?? null;
}

export function isKnownEventId(id) {
  return BY_ID.has(String(id ?? '').trim());
}

/** 按目标过滤（例如 'main' / 'chat.qq'）；未知目标返回空数组（不抛错）。 */
export function eventsForTarget(target) {
  const t = String(target ?? '').trim();
  return EVENTS.filter((item) => item.target === t);
}

/** 按运行层面（子系统 id / 手机端 id / 能力页 id）反查其目标事件。 */
export function eventsForSurface(surfaceId) {
  const id = String(surfaceId ?? '').trim();
  const targets = Object.keys(EVENT_TARGET_SURFACES).filter((target) => EVENT_TARGET_SURFACES[target].includes(id));
  return EVENTS.filter((item) => targets.includes(item.target));
}

export function eventsForStatus(status) {
  const s = String(status ?? '').trim();
  return EVENTS.filter((item) => item.status === s);
}
