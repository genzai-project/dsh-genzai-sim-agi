/* ============================================================================
 * 07-overview —— 「总控制台 · 开关」页（P36 重排）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 这一页只回答三件事，顺序固定（P48-R2）：
 *   0) P60-R3 看护横幅（卡片之上的第 0 块；全通时整条不渲染，不占位）。
 *   1) 总控：五个子系统「勾选 + 启动所选 / 停止所选」；开子系统自动补主循环，主循环不能单独先关。
 *   2) 进程启动：本地四行（QQ 桥接 / B站 调度器 / 本地语音 / 桌宠），卡在 07b-processes.js。
 *   3) 状态 · 参数 · 上下文：四格状态 + 左运行参数 7 行 + 右上下文 5 行 + 底部「此刻」（可展开最近事件）。
 *
 * 总控状态读 /api/overview 的 subsystems；开关动作走 POST /api/subsystems（只写五开关）。
 * 进程卡走 /api/processes；「随 DSH 启动」只影响下次插件加载，默认关。
 * 「需要你处理」在「诊断」页，开关页只保留开关、进程与状态。
 * ========================================================================== */
    function OverviewTab({ overview, processes, reload, reloadLight, busy, setBusy, toast, goTab, unified, qq, setQq }) {
      const bridge = overview?.bridge ?? {};
      const bili = overview?.bili ?? {};
      const scheduler = overview?.scheduler ?? {};
      const snow = overview?.snowluma ?? {};
      const live = bridge.snowluma ?? {};
      const launch = overview?.launch ?? {};
      const modeInfo = overview?.mode ?? {};
      const memoryV2 = overview?.memoryV2 ?? {};
      const orchestrator = overview?.orchestrator ?? null;

      const [voiceBranch, setVoiceBranch] = useState(() => {
        const saved = getPath(unified ?? {}, ["platforms", "start", "voicePack"]);
        return saved === "voice-cloud" ? "voice-cloud" : "voice-local";
      });

      const notify = (m) => toast?.(m);
      const clock = (iso) => {
        if (!iso) return "—";
        try {
          const d = new Date(iso);
          return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        } catch { return "—"; }
      };
      const voiceOptions = (() => {
        const packs = Array.isArray(launch.voice?.packs) ? launch.voice.packs : [];
        // 读不到状态时不能默认「未安装」：installed=null 表示未知，页面照实说。
        const list = packs.length ? packs : [
          { id: "voice-local", name: "本地语音包", installed: null, running: false, statusKnown: false },
          { id: "voice-cloud", name: "云端语音包", installed: null, running: false, statusKnown: false },
        ];
        return list.map((p) => ({
          ...p,
          known: p.statusKnown !== false && p.installed !== null && p.installed !== undefined,
          label: String(p.name || p.id).replace(/语音包$/, "") || p.id,
        }));
      })();
      const voiceDegraded = launch.voice?.degraded === true;
      const voiceLabel = (id) => {
        if (!id) return "—";
        const pack = voiceOptions.find((p) => p.id === id);
        return pack?.label || (id === "voice-local" ? "本地" : id === "voice-cloud" ? "云端" : id);
      };

      // 如果正在跑云端包，下拉框跟着显示云端；用户手动改分支时不被空值覆盖。
      useEffect(() => {
        const id = launch.voice?.id;
        if (id === "voice-local" || id === "voice-cloud") setVoiceBranch(id);
      }, [launch.voice?.id]);

      const orchSaved = qq ? getPath(qq, ["characterHome", "enabled"]) : undefined;
      const orchOn = orchSaved === undefined ? orchestrator?.enabled !== false : orchSaved !== false;

      const snowState = live.connected
        ? "正常"
        : snow.diagnosis?.state === "needs-login"
          ? "待登录"
          : snow.diagnosis?.state === "onebot-rejected"
            ? "令牌不匹配"
            : snow.diagnosis?.state === "bridge-down" || snow.diagnosis?.state === "bridge-not-running"
              ? "桥接未运行"
              : live.everConnected ? "已断开" : "未启动";
      // P64-R3：SnowLuma 没有独立页面（R34 起并入 QQ 页「详细设置 → SnowLuma 连接与启动」），
      // 指针只能指向真实存在的位置。
      const snowHint = live.connected
        ? "收发通道正常"
        : snow.diagnosis?.state === "needs-login"
          ? (snow.diagnosis?.hint || "SnowLuma 已启动但还没登录")
          : "点「启动」会按需打开 SnowLuma；未安装先去「QQ → 详细设置」检测";
      const snowNeedsLogin = snow.diagnosis?.state === "needs-login" || snow.diagnosis?.state === "onebot-rejected";
      const metric = (label, value, title, tone = "") => ({ label, value: String(value ?? "—"), title, tone });
      // P77-S7：真值表 tone（good）→ 旧指标/徽标 class（ok）；warn/bad/"" 同名。
      const toneBadge = (tone) => tone === "good" ? "ok" : (tone || "");
      const toneDot = (tone) => tone === "good" ? "ok" : (tone || "off");

      // ── 七子系统开关与运行态（真值表输入；必须在运行参数字典之前算好）─────────────────────
      const subsystemOn = (id) => getPath(qq ?? {}, ["subsystems", id, "enabled"]) === true;
      const qqOn = subsystemOn("qq");
      const wechatOn = subsystemOn("wechat");
      const biliOn = subsystemOn("bili");
      const mainOn = subsystemOn("main");
      const workOn = subsystemOn("work");
      const paintOn = subsystemOn("paint");
      // P80-S9：第七个子系统「游戏」（实验、默认关）。
      const gameOn = subsystemOn("game");
      const qqRunning = bridge.running === true;
      const subStatus = overview?.subsystems ?? {};
      const biliRunning = subStatus.bili?.running === true || scheduler.running === true;
      const biliError = String(subStatus.bili?.error || "");
      const mainRunning = subStatus.main?.running === true;
      const mainStarting = subStatus.main?.starting === true;
      const mainError = String(subStatus.main?.error || "");
      const workArmed = subStatus.work?.armed === true;
      const workRunning = subStatus.work?.running === true;
      const workError = String(subStatus.work?.error || "");
      const paintArmed = subStatus.paint?.armed === true;
      const paintRunning = subStatus.paint?.running === true;
      const paintError = String(subStatus.paint?.error || "");
      const gameRunning = subStatus.game?.running === true;
      const gameError = String(subStatus.game?.error || "");
      const wechatError = String(subStatus.wechat?.dispatchError || "");
      // ── P77-S7：状态真值表（CONTRACT §1.2）唯一的结论来源 ─────────────────────────────
      // overview 还没到 = 运行态无法确认 → 中性；关闭永远中性（不看残留 running/error）。
      const runtimeUnknown = overview == null;
      const snowConfigured = Boolean(
        String(qq?.snowluma?.httpUrl ?? "").trim()
        || String(qq?.snowluma?.wsUrl ?? "").trim()
        || snow.detected === true);
      const mainTruth = deriveSubsystemStatus({
        enabled: mainOn, running: mainRunning, starting: mainStarting, error: mainError, unknown: runtimeUnknown,
      });
      const qqTruth = deriveQqStatus({
        enabled: qqOn, bridgeRunning: qqRunning, bridgeOk: bridge.ok, bridgeError: String(bridge.error || ""),
        snowConnected: live.connected === true, snowEverConnected: live.everConnected === true,
        snowConfigured, unknown: runtimeUnknown,
      });
      const wechatTruth = deriveWechatStatus({
        enabled: wechatOn, bridgeRunning: qqRunning, bridgeOk: bridge.ok, bridgeError: String(bridge.error || ""),
        dispatchError: wechatError, unknown: runtimeUnknown,
      });
      const biliTruth = deriveSubsystemStatus({
        enabled: biliOn, running: biliRunning, error: biliError, unknown: runtimeUnknown,
        runningLabel: "运行中（调度在跑）", warnLabel: "已开启，调度还没跑起来",
      });
      const workTruth = deriveSubsystemStatus({
        enabled: workOn, running: workRunning, armed: workArmed, error: workError, unknown: runtimeUnknown,
        pendingLabel: "已开启，待任务", runningLabel: "执行中", warnLabel: "已开启，还没跑起来",
      });
      const paintTruth = deriveSubsystemStatus({
        enabled: paintOn, running: paintRunning, armed: paintArmed, error: paintError, unknown: runtimeUnknown,
        pendingLabel: "已开启，待任务", runningLabel: "任务执行中", warnLabel: "已开启，还没跑起来",
      });
      // 游戏面没有常驻进程：开着但没会话 = 待陪玩（中性），不把「没在玩」当告警。
      const gameTruth = deriveSubsystemStatus({
        enabled: gameOn, running: gameRunning, armed: gameOn, error: gameError, unknown: runtimeUnknown,
        pendingLabel: "已开启，待陪玩", runningLabel: "陪玩中", warnLabel: "已开启，还没跑起来",
      });

      const metricCards = [
        {
          id: "qq", icon: "◍", title: "QQ", go: "qq",
          items: [
            metric("端口", bridge.running ? (bridge.port ?? "—") : "—", "桥接 HTTP 端口；未运行时为 —"),
            metric("进程", bridge.running ? `PID ${bridge.pid ?? "—"}` : "—", "桥接进程号"),
            metric("群 / 私聊", `${modeInfo.allowGroups ?? 0} · ${modeInfo.allowPrivate ?? 0}`, "允许找角色的群 / 私聊数量，在「QQ」页的白名单卡修改"),
          ],
        },
        {
          id: "snow", icon: "◍", title: "SnowLuma", go: "qq",
          items: [
            // P77-S7：未配置/从未连上是中性；只有 QQ 已启用且「曾连上又断开」才是真失败（红）。
            metric("通道", live.connected ? "已连接" : live.everConnected ? "已断开" : (snowConfigured === true ? "未连接" : "未配置"), snowHint, live.connected ? "ok" : (qqOn && live.everConnected ? "bad" : "")),
            metric("诊断", snowState, snowHint, live.connected ? "ok" : (qqOn && live.everConnected ? "bad" : (qqOn && snowNeedsLogin ? "warn" : ""))),
            metric("启动", snow.allowLaunch ? "允许" : "手动", "是否允许插件按需打开 SnowLuma；在「QQ → 详细设置」修改", ""),
          ],
        },
        {
          id: "bili", icon: "▶", title: "B站", go: "bili",
          items: [
            metric("调度", biliTruth.key === "off" ? "已关闭" : (biliTruth.key === "running" ? "运行中" : (biliTruth.key === "unknown" ? "无法确认" : (biliTruth.key === "error" ? "出错" : "已开启，还没跑起来"))), "B站是否在按时间窗口活动", toneBadge(biliTruth.tone)),
            metric("记忆简报", bili.available ? `${bili.briefChars ?? 0} 字` : "未生成", "B站 → QQ 的记忆摘要字数", ""),
            metric("最近生成", bili.generatedAt ? clock(bili.generatedAt) : "—", bili.generatedAt ? "记忆简报最近一次生成时间" : "还没有生成过记忆简报"),
          ],
        },
        {
          id: "voice", icon: "◔", title: "语音", go: "voice",
          items: [
            metric("所选包", voiceLabel(launch.voice?.id || voiceBranch), "当前运行或准备启动的语音分支", launch.voice?.running ? "ok" : ""),
            // 旧本地/云端语音包是可选能力：未安装/未配置（或桥接没跑读的是本机文件）都保持中性，不误报黄/红。
            metric("可用", `${(launch.voice?.installed ?? []).length} / ${voiceOptions.length}`, voiceDegraded ? "状态来自本机文件（QQ 桥接未运行）；未安装/未配置的分支是可选能力，不能启动不算故障" : "已安装的语音包数量；未安装的分支是可选能力，不能启动不算故障", ""),
            metric("错误", launch.voice?.lastError ? "有" : "无", launch.voice?.lastError || (voiceDegraded ? "QQ 桥接未运行；启动/停止前先启动 QQ（可选能力，不计故障）" : "最近一次语音包错误（旧语音包为可选能力）"), ""),
          ],
        },
        {
          id: "memory", icon: "◈", title: "记忆", go: "memory",
          items: [
            metric("短时", `${memoryV2.short ?? 0} 条`, "当前会话短时事件（自动记录）", ""),
            metric("长时", `${memoryV2.long ?? 0} 条`, "长时日记（模型/主人写入）", ""),
            metric("关键", `${memoryV2.critical ?? 0} 条`, "关键记忆索引（只注入标签）", ""),
          ],
        },
      ];

      // P62-R13：自选任务小卡（只读摘要 + 一个开关；不新建页面）。默认关时 enabled=false。
      const selfWork = subStatus.main?.selfWork ?? {};
      const selfWorkOn = selfWork.enabled === true;
      // P63-R5/R6：自主意图小卡（只读摘要 + 一个开关；不新建页面/导航）。默认关时 enabled=false。
      const intent = subStatus.main?.intent ?? {};
      const intentOn = intent.enabled === true;
      const intentText = String(intent.text || "");
      const intentStatusLine = !intentOn
        ? "自主意图（关着）"
        : intent.status === "proposed" ? `今天想做：${intentText}（等你点头）`
          : intent.status === "accepted" ? `准了：${intentText}`
            : intent.status === "declined" ? "今天这件先不做了"
              : intent.status === "done" ? `做完了：${intentText}`
                : intent.status === "skipped" ? "今天先跳过"
                  : "还没提";
      // P39-R5：上下文·会话寿命卡。数据来自 /overview 的 context（token 账本 + 交接日志）。
      const contextData = overview?.context ?? {};
      const contextCategories = contextData.categories ?? {};
      const contextRows = [
        { id: "main", label: "主循环", icon: "◉" },
        { id: "qq", label: "QQ", icon: "◍" },
        { id: "wechat", label: "微信", icon: "✉" },
        { id: "bili", label: "B站", icon: "▶" },
        { id: "work", label: "工作", icon: "⚒" },
        { id: "paint", label: "画画", icon: "✎" },
        // P80-S9：游戏也是 token 八桶之一，上下文表跟着补一行（没数据就显示 —，不臆造）。
        { id: "game", label: "游戏", icon: "♘" },
      ].map((row) => {
        const item = contextCategories[row.id] ?? {};
        const tokens = Number(row.id === "main" ? (subStatus.main?.contextTokens || item.currentTokens) : item.currentTokens) || 0;
        const budget = Number(row.id === "main" ? (subStatus.main?.contextBudgetTokens || item.budgetTokens) : item.budgetTokens) || 0;
        const force = Number(row.id === "main"
          ? (subStatus.main?.contextForceTokens || item.forceTokens)
          : item.forceTokens) || 0;
        return {
          ...row,
          tokens,
          budget,
          force: Math.max(budget, force),
          sessions: Number(item.sessions) || 0,
          avgTurns: Number(item.avgTurns) || 0,
          handoffs: Number(item.handoffs) || 0,
          handoffEnabled: item.handoffEnabled !== false,
        };
      });
      const wan = (value) => (value > 0 ? `${Math.round(value / 10000)} 万` : "—");
      // P54-R3：可靠性（supervisor.status().reliability；缺失按 0/空，不染红）。
      const reliability = subStatus.reliability ?? {};
      const waitStats = reliability.wait ?? {};
      const turnInfo = reliability.turn ?? {};
      const reliabilityEvents = Array.isArray(reliability.recentEvents) ? reliability.recentEvents.slice(0, 3) : [];
      const msText = (value) => {
        const n = Number(value) || 0;
        if (n <= 0) return "—";
        if (n < 1000) return `${n} 毫秒`;
        if (n < 60000) return `${(n / 1000).toFixed(1)} 秒`;
        return `${Math.round(n / 60000)} 分钟`;
      };
      const turnStateText = turnInfo.stuck
        ? "卡住"
        : turnInfo.waiting ? "在 wait" : turnInfo.active ? "回合在跑" : "空闲";
      // 卡住才红；在 wait 黄；正在跑绿；空闲/未知灰。
      const turnStateTone = turnInfo.stuck ? "bad" : turnInfo.waiting ? "warn" : turnInfo.active ? "ok" : "";
      // P54-R3：交接看板（后端四行；页面不自读文件；没有字数就显示 —）。
      const handoffBoard = overview?.handoffBoard ?? {};
      const handoffRows = Array.isArray(handoffBoard.rows) ? handoffBoard.rows : [];
      // 运行参数：工作/画画也要有各自的三项指标（P38 补）。
      // P58-R12：工作/画画共用执行队列，按角色归属显示一行「N（A 2 / B 1）」。
      const queueLine = (rows) => {
        const list = Array.isArray(rows) ? rows : [];
        const total = list.reduce((sum, row) => sum + (Number(row?.running) || 0) + (Number(row?.queued) || 0), 0);
        const owners = list
          .map((row) => `${row?.name || row?.characterId || "角色"} ${(Number(row?.running) || 0) + (Number(row?.queued) || 0)}`)
          .filter(Boolean)
          .join(" / ");
        return { total, text: `${total} 条${owners ? `（${owners}）` : ""}` };
      };
      const workQueue = queueLine(subStatus.work?.queueByOwner);
      const paintQueue = queueLine(subStatus.paint?.queueByOwner);
      const workPhase = String(subStatus.work?.phase || "");
      const paintServiceText = paintTruth.key === "error" ? "出错"
        : paintTruth.key === "running" ? "任务执行中"
          : paintTruth.key === "pending" ? "已开启，待任务"
            : paintTruth.key === "off" ? "已关闭"
              : paintTruth.key === "unknown" ? "无法确认" : "已开启，还没跑起来";
      const paintServiceDetail = paintTruth.key === "off"
        ? "常驻空闲；不派单时不烧 token（开关关着，不当作告警）"
        : paintTruth.key === "error" ? paintError
          : paintTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
            : paintTruth.key === "running" ? "画画会话正在执行主循环派单"
              : paintTruth.key === "pending" ? "已开启，待主循环派单；常驻空闲不烧 token"
                : `${paintTruth.detail || "开关已开，但还没跑起来"} · 到「诊断」看原因或看画画页`;
      metricCards.splice(3, 0,
        {
          id: "work", icon: "⚒", title: "工作", go: "work",
          items: [
            metric("状态", workTruth.label.replace(/^出错：.*/, "出错"),
              workTruth.key === "error" ? workError
                : workTruth.key === "running" ? `当前阶段 ${workPhase || "execute"}`
                  : workTruth.key === "off" ? "开关只管是否接单；任务由主循环派进命令表（开关关着，不当作告警）"
                    : workTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
                      : workTruth.detail || "开关已开，但还没跑起来；到「诊断」看原因",
              toneBadge(workTruth.tone)),
            metric("待执行", workQueue.text,
              "命令表里 target=work、还没结束的单，按派单角色分；点「参数 →」进工作页看全部命令", ""),
            metric("当前任务", subStatus.work?.taskId || "—",
              subStatus.work?.taskId ? "当前工作会话对应的任务；完成后回写命令表" : "没有正在跑的工作任务", ""),
          ],
        },
        {
          id: "paint", icon: "✎", title: "画画", go: "paint",
          items: [
            metric("服务", paintServiceText, paintServiceDetail, toneBadge(paintTruth.tone)),
            metric("待派单", paintQueue.text,
              "命令表里 target=paint、还没结束的单，按派单角色分；点「参数 →」进画画页看队列", ""),
            metric("当前任务", subStatus.paint?.currentCommandId || "—",
              subStatus.paint?.currentCommandId ? "当前画画任务；完成回写 done + artifacts" : "还没有画画任务", ""),
          ],
        },
      );
      const mainLastAt = Number(subStatus.main?.lastPromptAt) || 0;
      const mainPromptCount = Number(subStatus.main?.promptCountToday) || 0;
      const mainDailyMax = Number(subStatus.main?.dailyMax) || 0;
      const kernel = subStatus.kernel ?? {};
      const kernelPhaseLabel = { running: '回合运行中', waiting: '常驻 wait', sleeping: '已睡/收尾', resuming: '恢复中', interrupted: '异常中断', 'handing-off': '交接中' }[String(kernel.phase || '')] || (kernel.phase || '—');
      const kernelHeartbeatAt = Number(kernel.lastHeartbeatAt) || 0;
      const kernelOldestMin = Number(kernel.tasksOldestAt) > 0 ? Math.max(0, Math.round((Date.now() - Number(kernel.tasksOldestAt)) / 60000)) : 0;
      const heartbeatMs = Number(subStatus.main?.heartbeatMs) || 300000;
      // P63-R9：心跳闲置退避——基准 5 分钟，闲久了退到 15/30/60/120 分钟；主人一说话回基准。
      const heartbeatBaseMs = Number(subStatus.main?.heartbeatBaseMs) || heartbeatMs;
      const heartbeatEffectiveMs = Number(subStatus.main?.heartbeatEffectiveMs) || heartbeatMs;
      const heartbeatIdleMs = Number(subStatus.main?.heartbeatIdleMs) || 0;
      const heartbeatBackedOff = subStatus.main?.heartbeatBackoffEnabled === true
        && heartbeatEffectiveMs > heartbeatBaseMs;
      const minutesText = (ms) => Math.max(1, Math.round(Number(ms) / 60000));
      const idleText = (ms) => (Number(ms) >= 3600000
        ? `${Math.max(1, Math.round(Number(ms) / 3600000))} 小时`
        : `${Math.max(1, Math.round(Number(ms) / 60000))} 分钟`);
      const contextNow = Number(subStatus.main?.contextTokens) || 0;
      const contextBudget = Number(subStatus.main?.contextBudgetTokens) || 300000;
      const turnMinutes = Number(subStatus.main?.turnStartedAt) > 0
        ? Math.max(0, Math.round((Date.now() - Number(subStatus.main.turnStartedAt)) / 60000)) : 0;
      const contextRatio = contextNow > 0 ? contextNow / Math.max(1, contextBudget) : 0;
      const isoTs = (value) => (Number(value) > 0 ? new Date(Number(value)).toISOString() : "");
      // P45-R8 五面同构：顶部状态条（回合 / 心跳 / 上下文 / 开关），有值才渲染。
      // P48-R2：不再单独占一屏，数据数组喂给「状态 · 参数 · 上下文」合并卡的第一行。
      // P48-R3：/overview 没到（加载中）时四格一律「—」+ 灰点，不按“未启动”染红；数据到了再按真实状态。
      const statusReady = overview != null;
      const faceStripItems = [
        {
          key: "turn", label: "回合",
          value: !statusReady ? "—" : (mainTruth.key === "running" && kernel.phase ? kernelPhaseLabel : (mainTruth.key === "running" ? "运行中" : mainTruth.label)),
          hint: !statusReady ? "还在读取状态…"
            : mainTruth.key === "off" ? (mainTruth.lingering ? "主循环关着；残留运行态/错误不计为故障" : "主循环关着")
              : mainTruth.key === "running" ? (turnMinutes ? `已跑 ${turnMinutes} 分钟` : "刚醒来")
                : mainTruth.key === "error" ? mainError
                  : mainTruth.key === "starting" ? "启动请求已发，等首个运行态"
                    : mainTruth.key === "unknown" ? "运行态读不到；稍后刷新"
                      : "已开启，但还没跑起来；看「诊断」或插件日志",
          // 颜色只来自真值表：关闭/启动中/无法确认=中性，启用未跑=黄，真实失败=红，运行中=绿。
          tone: mainTruth.tone,
        },
        {
          key: "heartbeat", label: "心跳",
          value: !statusReady ? "—" : kernelHeartbeatAt ? clock(isoTs(kernelHeartbeatAt)) : "未开始",
          chip: !statusReady ? "" : heartbeatBackedOff
            ? `已退避 ${minutesText(heartbeatEffectiveMs)} 分钟`
            : `${minutesText(heartbeatEffectiveMs)} 分钟`,
          hint: !statusReady ? "还在读取状态…"
            : heartbeatBackedOff
              ? `闲置 ${idleText(heartbeatIdleMs)}没说话；主人一说话回 ${minutesText(heartbeatBaseMs)} 分钟`
              : kernelHeartbeatAt ? "最近一次心跳" : "打开主循环后开始记",
          tone: "",
        },
        {
          key: "context", label: "上下文",
          value: !statusReady ? "—" : contextNow ? `${wan(contextNow)} / ${wan(contextBudget)}` : "",
          chip: !statusReady ? "" : contextRatio >= 0.8 ? "接近提醒线" : "软线",
          hint: !statusReady ? "还在读取状态…" : contextNow ? "到提醒线先写交接" : "还没有采集到",
          tone: !statusReady ? "" : contextRatio >= 0.8 ? "warn" : "",
        },
        {
          key: "switch", label: "开关",
          value: !statusReady ? "—" : mainOn ? "开" : "关",
          chip: !statusReady ? "" : kernel.residentMain ? "常驻" : "旧路径",
          hint: !statusReady ? "还在读取状态…"
            : mainTruth.key === "off" ? "主人关的不会自动开"
              : mainTruth.key === "running" ? "会话在跑"
                : mainTruth.key === "error" ? `出错：${mainError}`
                  : mainTruth.key === "starting" ? "启动中…"
                    : mainTruth.key === "unknown" ? "无法确认运行态"
                      : "已开启，还没跑起来",
          tone: mainTruth.tone,
        },
      ];
      // P77-S7：关闭永远中性（残留 error 不染红）；启用但未跑=黄提示；启动中/无法确认=中性；真实失败=红。
      const lastWakeText = `上次醒 ${mainLastAt ? clock(isoTs(mainLastAt)) : "—"} · 今天 ${mainPromptCount}${mainDailyMax ? `/${mainDailyMax}` : ""} 次`;
      const faceDoing = [
        mainTruth.key === "off"
          ? { key: "turn", tag: "关闭", title: "主循环未启动", detail: `${lastWakeText}；打开后由总控建会话${mainTruth.lingering ? "（残留运行态/错误不计为故障）" : ""}`, tone: "" }
          : mainTruth.key === "running"
            ? { key: "turn", tag: "回合", title: `回合运行中${turnMinutes ? ` · 已 ${turnMinutes} 分钟` : ""}`, detail: lastWakeText, tone: "ok" }
            : mainTruth.key === "error"
              ? { key: "turn", tag: "出错", title: `主循环出错：${mainError}`, detail: `${lastWakeText}；看「诊断」或插件日志，修好后这里恢复`, tone: "bad" }
              : mainTruth.key === "starting"
                ? { key: "turn", tag: "启动中", title: "主循环启动中…", detail: `启动请求已发，等首个运行态；${lastWakeText}`, tone: "" }
                : mainTruth.key === "unknown"
                  ? { key: "turn", tag: "无法确认", title: "主循环状态读不到", detail: `${lastWakeText}；稍后刷新，持续读不到看「诊断 → 日志」`, tone: "" }
                  : { key: "turn", tag: "等待", title: "主循环已开启，还没跑起来", detail: `${lastWakeText}；到「诊断」看原因或看插件日志`, tone: "warn" },
      ];
      if (Number(kernel.tasksOpen) > 0) {
        faceDoing.push({ key: "tasks", tag: "任务", title: `未收口任务 ${kernel.tasksOpen} 项`, detail: kernelOldestMin ? `最老 ${kernelOldestMin} 分钟；收口后从这里消失` : "等收口", tone: "warn" });
      }
      const faceNeeds = [];
      if (Number(kernel.pendingEvents) > 0) {
        faceNeeds.push({ key: "events", tag: "待处理", title: `待处理事件 ${kernel.pendingEvents} 件`, detail: "来自信箱/命令表；不是排队消息", tone: "warn" });
      }
      const faceEvents = [];
      if (mainLastAt) faceEvents.push({ key: "wake", time: clock(isoTs(mainLastAt)), what: "主循环上次醒来", tag: "回合" });
      if (kernelHeartbeatAt) faceEvents.push({ key: "heartbeat", time: clock(isoTs(kernelHeartbeatAt)), what: kernel.heartbeatText ? String(kernel.heartbeatText).slice(0, 60) : "心跳", tag: "心跳" });
      if (kernel.lastTurnEnd) faceEvents.push({ key: "turn-end", time: clock(isoTs(kernel.lastTurnEnd)), what: "上一回合结束", tag: "收尾" });
      // P48-R2：底部「此刻」一行 + 可展开最近 3 条事件（复用 faceDoing/faceNeeds/faceEvents）。
      const [nowOpen, setNowOpen] = useState(false);
      const nowEvents = faceEvents.slice(0, 3);
      const nowParts = [];
      if (!statusReady) {
        nowParts.push("还在读取状态…");
      } else {
        if (faceDoing[0]?.title) nowParts.push(faceDoing[0].title);
        if (faceNeeds[0]?.title) nowParts.push(faceNeeds[0].title);
        else if (Number(kernel.tasksOpen) > 0) nowParts.push(`未收口任务 ${kernel.tasksOpen} 项`);
        if (nowEvents[0]) nowParts.push(`最近事件 ${nowEvents[0].time} ${nowEvents[0].what}`);
      }
      const resetMainSession = async () => {
        const okay = await askConfirm({
          title: "给主循环开新会话？",
          message: "当前会话会保留归档，旧上下文不会带进新会话；只在工具清单异常时用。平时想换段请用「交接」。",
          confirmText: "开新会话",
        });
        if (!okay) return;
        setBusy?.("subsys-reset");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "reset-main" } });
          if (r?.ok === false) throw new Error(r.error || "重置失败");
          notify("✓ 主循环已开新会话");
          await reload?.();
        } catch (error) {
          notify(`✗ ${error.message}`);
        } finally {
          setBusy?.("");
        }
      };
      // P64-R3：交接会立刻换会话，和看板的「去交接」同口径——都先确认一次。
      const handoffMainSession = async () => {
        const okay = await askConfirm({
          title: "给主循环交接并换新会话？",
          message: "旧会话保留归档；新会话开头会带这段交接。平时上下文到提醒线再交接即可。",
          confirmText: "交接",
        });
        if (!okay) return;
        setBusy?.("subsys-handoff");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "handoff-main" } });
          if (r?.ok === false) throw new Error(r.error || "交接失败");
          notify("✓ 已交接：新会话开头带着上一段的交接");
          await reload?.();
        } catch (error) {
          notify(`✗ ${error.message}`);
        } finally {
          setBusy?.("");
        }
      };
      // P54-R3：「收一下」——只对卡住的回合发一次安全提醒；桥接/宿主只排队不杀进程。
      // TURN_NOT_STUCK / TURN_RECOVER_BUSY 给中性文案，不报红。
      const recoverTurn = async () => {
        const okay = await askConfirm({
          title: "让卡住的回合先收一下？",
          message: "「收一下」会对卡住的回合发一次「先收一下当前回合」提醒；不会 kill 进程、不删消息。",
          confirmText: "收一下",
        });
        if (!okay) return;
        setBusy?.("recover-turn");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "recover-turn", mode: "safe" } });
          if (r?.ok === false) {
            if (r.code === "TURN_NOT_STUCK") notify("现在没卡：回合还在推进或正在 wait，不用收");
            else if (r.code === "TURN_RECOVER_BUSY") notify("已排队：这一回合刚恢复过一次，等 10 秒再看");
            else notify(`✗ ${r.error || "恢复失败"}`);
            return;
          }
          notify("✓ 已发提醒：宿主会在 2 秒内让主循环「先收一下」");
          await reload?.();
        } catch (error) {
          if (error?.code === "TURN_NOT_STUCK") notify("现在没卡：回合还在推进或正在 wait，不用收");
          else if (error?.code === "TURN_RECOVER_BUSY") notify("已排队：这一回合刚恢复过一次，等 10 秒再看");
          else notify(`✗ ${error.message}`);
        } finally {
          setBusy?.("");
        }
      };
      // P54-R3：看板「去交接」——主循环立即换段；画画/B站写 desired 槽，宿主到安全点消费。
      const handoffRow = async (row) => {
        const label = row?.label || "这一段";
        const okay = await askConfirm({
          title: `给「${label}」交接并换新会话？`,
          message: "旧会话保留归档，新会话开头会带这段交接。",
          confirmText: "交接",
        });
        if (!okay) return;
        setBusy?.(`handoff-${row.id}`);
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "handoff", target: row.id } });
          if (r?.ok === false) throw new Error(r.error || "交接失败");
          notify(r?.queued
            ? "• 已排队交接：宿主到安全点会换新会话"
            : "✓ 已交接：新会话开头带着上一段的交接");
          await reload?.();
        } catch (error) {
          notify(`✗ ${error.message}${error.hint ? `；${error.hint}` : ""}`);
        } finally {
          setBusy?.("");
        }
      };
      const contextText = (() => {
        const tokens = Number(subStatus.main?.contextTokens) || 0;
        const budget = Number(subStatus.main?.contextBudgetTokens) || 300000;
        const forceAt = Math.max(budget, Number(subStatus.main?.contextForceTokens) || 350000);
        if (!tokens) return "";
        return `上下文 ${(tokens / 10000).toFixed(1)} 万（提醒 ${Math.round(budget / 10000)} 万 / 强制 ${Math.round(forceAt / 10000)} 万）`;
      })();
      const wakeMain = async () => {
        setBusy?.("subsys-wake");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "wake-main" } });
          if (r?.delivered) notify("✓ 主循环醒了一次");
          else if (r?.queued) notify("• 已排队：它忙完手上这件就醒");
          else notify(`没叫醒：${r?.skipped || r?.error || "未知原因"}`);
          await reload?.();
        } catch (error) {
          notify(`✗ ${error.message}`);
        } finally {
          setBusy?.("");
        }
      };
      // P62-R13：自选任务总开关（只写 subsystems.main.selfWork.enabled，不动别的键）。
      const saveSelfWork = async (enabled) => {
        setBusy?.("subsys-selfwork");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "self-work", enabled: enabled === true } });
          if (r?.ok === false) throw new Error(r.error || "自选任务开关没保存");
          notify(enabled === true ? "✓ 自选任务已开：到点才唤醒，只做白名单" : "✓ 自选任务已关");
          await reload?.();
        } catch (error) {
          notify(`✗ ${error.message}`);
        } finally {
          setBusy?.("");
        }
      };
      // 五子系统用“勾选 + 启动/停止所选”：勾选只表示这次要操作谁，点按钮才写 config。
      // 这样一次可以开多个，且请求期间只锁按钮，不锁其他勾选（P36）。
      // P63-R6：自主意图总开关（只写 subsystems.main.intent.enabled，不动别的键）。
      const saveIntent = async (enabled) => {
        setBusy?.("subsys-intent");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "intent-config", enabled: enabled === true } });
          if (r?.ok === false) throw new Error(r.error || "自主意图开关没保存");
          notify(enabled === true ? "✓ 自主意图已开：每天最多提 1 件，等你点头" : "✓ 自主意图已关");
          await reload?.();
        } catch (error) {
          notify(`✗ ${error.message}`);
        } finally {
          setBusy?.("");
        }
      };
      const [subsysSel, setSubsysSel] = useState({});
      const [subsysBusy, setSubsysBusy] = useState("");
      const [mainBlocked, setMainBlocked] = useState(null);
      // P64-R3：停止要确认时用的中文名 / 当前是否真在跑（只看开关态，不看进程）。
      const SUBSYS_LABEL = { main: "主循环", qq: "QQ", wechat: "微信", bili: "B站", work: "工作", paint: "画画", game: "游戏" };
      const SUBSYS_ON = { main: mainOn, qq: qqOn, wechat: wechatOn, bili: biliOn, work: workOn, paint: paintOn, game: gameOn };
      // P80-S9：从 catalog 顺序派生的七项（主循环/QQ/微信/B站/工作/画画/游戏）。
      const SUBSYS_ORDER = ["main", "qq", "wechat", "bili", "work", "paint", "game"];
      const selectedSubs = SUBSYS_ORDER.filter((id) => subsysSel[id] === true);
      const toggleSub = (id, on) => setSubsysSel((prev) => ({ ...prev, [id]: on }));
      const refreshAfterSwitch = async () => {
        try { await (reloadLight ? reloadLight() : reload?.()); } catch {}
      };
      const applySubsystems = async (enabled, only = null) => {
        const list = (Array.isArray(only) ? only : selectedSubs)
          .filter((id) => SUBSYS_ORDER.includes(id));
        if (!list.length) { notify("✗ 先勾选要操作的子系统"); return; }
        // P64-R3：停止会中断 QQ/B站 收发，先确认一次（与进程层停 QQ 的口径一致）。
        if (enabled !== true) {
          const running = list.filter((id) => SUBSYS_ON[id] === true);
          if (running.length) {
            const okay = await askConfirm({
              title: `停止「${running.map((id) => SUBSYS_LABEL[id] || id).join("、")}」？`,
              message: "只停运行，会话保留；正在收发/执行的消息会中断。想换新会话请用「交接」。",
              confirmText: "停止",
              danger: true,
            });
            if (!okay) return;
          }
        }
        const switches = {};
        for (const id of list) switches[id] = enabled === true;
        setSubsysBusy(enabled ? "start" : "stop");
        setMainBlocked(null);
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "apply", switches } });
          if (r?.ok === false) throw new Error(r.error || "操作失败");
          setSubsysSel({});
          const changed = Array.isArray(r.changed) ? r.changed : [];
          const auto = Array.isArray(r.autoEnabled) ? r.autoEnabled : [];
          if (!changed.length) notify("没有变化");
          else if (enabled) notify(`✓ 已启动 ${changed.length} 项${auto.includes("main") ? "（顺带打开主循环）" : ""}`);
          else notify(`✓ 已停止 ${changed.length} 项`);
          await refreshAfterSwitch();
          // reconcile 在后台建会话/起桥接；1.5 秒后再对一次运行态。
          window.setTimeout(() => { void refreshAfterSwitch(); }, 1500);
        } catch (error) {
          if (error.code === "MAIN_REQUIRED") {
            setMainBlocked({ hint: error.hint || error.message, others: error.data?.others ?? [] });
          }
          notify(`✗ ${error.message}`);
          await refreshAfterSwitch();
        } finally {
          setSubsysBusy("");
        }
      };
      const pickAllSubs = (on) => setSubsysSel(on
        ? { main: true, qq: true, wechat: true, bili: true, work: true, paint: true, game: true }
        : {});
      const stopAllSubsystems = () => applySubsystems(false, ["main", "qq", "wechat", "bili", "work", "paint", "game"]);
      const saveContextSwitch = async (enabled) => {
        if (!enabled) {
          const okay = await askConfirm({
            title: "关闭角色之家上下文？",
          message: "关闭后 QQ / B站 仍会收发，但模型拿不到角色卡、内心和记忆。",
            confirmText: "关闭",
            danger: true,
          });
          if (!okay) return;
        }
        setBusy?.("subsys-context");
        setQq?.(["characterHome", "enabled"], enabled);
        try {
          const saved = await api("/config", { method: "POST", body: { qq: { characterHome: { enabled } } } });
          if (saved?.ok === false) throw new Error(saved.error || "保存失败");
          notify(enabled ? "✓ 角色之家上下文已打开" : "✓ 角色之家上下文已关闭");
          await refreshAfterSwitch();
        } catch (error) {
          notify(`✗ ${error.message}`);
          await refreshAfterSwitch();
        } finally {
          setBusy?.("");
        }
      };
      // P48-R3：桥接在跑但 ok=false 是错误态（红）；旧运行态（开关没开、进程在跑）是黄。
      // P77-S7：六行状态/颜色全部取共享真值表（关闭永不告警；启用未跑=黄提示；真实失败才红；启动中/待任务=中性）。
      const subsystemRows = [
        {
          id: "main", icon: "◎", name: "主循环", on: mainOn,
          state: mainTruth.label, tone: mainTruth.tone,
          sub: mainTruth.key === "off"
            ? (mainTruth.lingering ? "开关关着；残留的运行态/错误不计为故障，重新开启后再检查" : "开关打开后由总控建会话并引导")
            : mainTruth.key === "error" ? mainError
              : mainTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
                : mainTruth.key === "running" ? `会话 ${subStatus.main?.sessionId || "—"}${contextText ? ` · ${contextText}` : ""}`
                  : mainTruth.key === "starting" ? "启动请求已发，正在等首个运行态…"
                    : "开关已开，但还没跑起来；到「诊断」看原因或看插件日志",
          detail: "主循环负责想：读全部角色卡、记忆和内心，更新内心，写规划和命令，启停其他子系统。它不直接发 QQ、不直接改文件。",
        },
        {
          id: "qq", icon: "◍", name: "QQ", on: qqOn,
          state: qqTruth.label, tone: qqTruth.tone,
          sub: qqTruth.key === "off"
            ? qqTruth.detail
            : `${qqTruth.detail}${qqRunning ? ` · 端口 ${bridge.port ?? "—"}` : ""}`,
          detail: "QQ 是七个子系统之一，也是对外聊天的出口。开关只控制 QQ 收发和唤醒，不控制桥接进程；主循环/工作开着时桥接仍要跑（工具通道）。桥接在跑不等于 QQ 可用：还需要 SnowLuma 已连上（第三方运行时，需自备）。",
        },
        {
          id: "wechat", icon: "✉", name: "微信", on: wechatOn,
          state: wechatTruth.label, tone: wechatTruth.tone,
          sub: wechatTruth.key === "off"
            ? "开关只管收发与唤醒；小助手在「微信」页控制，未启用时不要求它运行"
            : wechatTruth.key === "running"
              ? "小助手/账号/收发/最近通道在「微信」页看；诊断里有单独的「微信小助手」项"
              : wechatTruth.detail,
          detail: "微信是七个子系统之一：用角色自己的微信小号，在电脑版微信 4.2.0.53 上只回白名单里的私聊和群；群里默认只回被 @/叫名字/引用的消息。个人微信自动化非官方，仅小号、风险自担；程序不负责扫码。真实状态与诊断在「微信」页。",
        },
        {
          id: "bili", icon: "▶", name: "B站", on: biliOn,
          state: biliTruth.label, tone: biliTruth.tone,
          sub: biliTruth.key === "off"
            ? (biliTruth.lingering ? "开关关着；调度残留运行不计为故障，重新开启后再检查" : "开关打开后由总控起调度；需要先在 B站 页扫码登录")
            : biliTruth.key === "error" ? biliError
              : biliTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
                : biliRunning
                  ? `按窗口活动${scheduler.lastTickAt ? ` · ${clock(scheduler.lastTickAt)} 活跃` : ""}${subStatus.bili?.pendingCommands ? ` · ${subStatus.bili.pendingCommands} 条命令` : ""}`
                  : "开关已开，但调度还没起来；到「B站」页扫码登录，仍不起看「诊断 → 日志」",
          detail: "B站 子系统管生物钟、评论/私信/直播/动态/分享。开关现在是唯一启停入口；它不直接拿 QQ 发送工具，主循环批准给 B站 的命令会注入唤醒，由 B站 用 home_command 回写 running/done。",
        },
        {
          id: "work", icon: "⚒", name: "工作", on: workOn,
          state: workTruth.label, tone: workTruth.tone,
          sub: workTruth.key === "off"
            ? (workTruth.lingering ? "开关关着；残留执行/错误不计为故障，重新开启后再检查" : "开关只管是否接单；任务由主循环派进命令表")
            : workTruth.key === "error" ? workError
              : workTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
                : workRunning ? `任务 ${subStatus.work?.taskId || "—"} · 完成后回写命令表`
                  : workTruth.key === "pending" ? `按批准的计划改文件 · 待执行 ${subStatus.work?.pendingCommands ?? 0} 条 · 只动 _work/`
                    : "开关已开，但还没跑起来；到「工作」页或插件日志看原因",
          detail: "工作子系统按主循环草案、工作审核、主人验证码、主循环同意的顺序启动；默认只能改 _work/，写前备份、写后 diff 和验证。6 位计划码显示在工作会话里，主人看过再告诉角色；12 位工作区外码由主人在 QQ 私聊发，工作会话看不到。",
        },
        {
          id: "paint", icon: "✎", name: "画画", on: paintOn,
          state: paintTruth.label, tone: paintTruth.tone,
          sub: paintTruth.key === "off"
            ? (paintTruth.lingering ? "开关关着；残留执行/错误不计为故障，重新开启后再检查" : "常驻空闲；待派单 0 条（开关关着，不派单）")
            : paintTruth.key === "error" ? paintError
              : paintTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
                : paintRunning ? `任务 ${subStatus.paint?.currentCommandId || "—"} · 完成后回写命令表`
                  : paintTruth.key === "pending" ? `常驻空闲；待派单 ${subStatus.paint?.pendingCommands ?? 0} 条 · 只按主循环命令画`
                    : "开关已开，但还没跑起来；到「画画」页或插件日志看原因",
          detail: "画画是七个子系统之一：只按主循环派单出图，不能自己发起；权限与 B站 同档并多一个联网，不能发 QQ、不能读任意本地文件。参考图只从收件箱/成片目录取；成片落 chengping\\GENZAI\\<日期>，回写 done 必须带 result.artifacts。本机网关/ComfyUI 是可选外部依赖（需自备）。",
        },
        {
          // P80-S9：第七个子系统「游戏」（实验、默认关）。没有常驻进程：开着但没会话只是「待陪玩」。
          id: "game", icon: "♘", name: "游戏", on: gameOn,
          state: gameTruth.label, tone: gameTruth.tone,
          sub: gameTruth.key === "off"
            ? (gameTruth.lingering ? "开关关着；残留会话/错误不计为故障，重新开启后再检查" : "默认关；关着不检测、不起游戏")
            : gameTruth.key === "error" ? gameError
              : gameTruth.key === "unknown" ? "运行态读不到；稍后刷新或看「诊断 → 日志」"
                : gameRunning ? `当前 ${subStatus.game?.activeGame === "mindustry" ? "Mindustry" : subStatus.game?.activeGame === "mc" ? "Minecraft" : "游戏"} · 会话 ${subStatus.game?.sessionId || "—"}`
                  : "开着的，没在玩；到「游戏」页点启动（不自动连接、不自动起）",
          detail: "游戏是第七个子系统（实验、默认关）：MC / Mindustry 各一个常驻会话，同一时间只活跃一局；ta 以队友/参谋/观赏三档陪玩，不代打、不操控你的角色、不 PvP、不用现有存档。只用游戏内模组/网关，不模拟键鼠；关会话按开关写复盘进记忆。",
        },
      ];
      const subsystemCard = h("div", { className: "qbw-card qbw-subsys-card" },
        h("div", { className: "qbw-subsys-head" },
          h("div", { style: { minWidth: 0 } },
            h("h4", { className: "qbw-subsys-title" },
              "总控 · 七个子系统",
              h("span", { className: "qbw-launch-note" }, "默认全关"),
              h(HoverHint, {
                label: "七子系统说明",
                text: "总控只决定角色用不用某个子系统：勾选后点「启动所选 / 停止所选」，一次可以开多个。QQ/微信开关只管收发，桥接进程是所有子系统的工具通道；任一子系统打开时主循环会自动打开（它是审批者），主循环不能比 QQ/微信/B站/工作/画画/游戏 先关。游戏默认关、标「实验」：关着不检测、不起游戏，打开后也只陪玩一局（同一时间一个）。停止只停运行，会话保留；下方「进程启动」只管本地进程。",
              })),
            // P64-R3：启停流程与「自动开主循环」已在问号里，常显只留每行状态怎么看。
            h("div", { className: "qbw-hint" }, "勾选后点启动/停止；状态看每行。")),
          h("div", { className: "qbw-subsys-head-right" },
            h("label", {
              className: "qbw-subsys-context qbw-subsys-context-head",
              title: "只控制角色之家上下文是否注入 QQ/微信/B站；不影响七个子系统开关，也不启停进程。",
            },
              h("input", {
                type: "checkbox",
                checked: orchOn,
                disabled: !!busy,
                onChange: (e) => saveContextSwitch(e.target.checked),
              }),
              "角色之家上下文（注入）"),
            h("span", { className: "qbw-subsys-count" }, `已开 ${subsystemRows.filter((row) => row.on).length}/${subsystemRows.length}`))),
        h("div", { className: "qbw-subsys-bar" },
          h("span", { className: "qbw-hint" }, "可多选"),
          h("span", { className: "qbw-subsys-count" }, `已选 ${selectedSubs.length}`),
          h(Btn, { kind: "qbw-btn3", disabled: !!subsysBusy, onClick: () => pickAllSubs(true) }, "全选"),
          h(Btn, { kind: "qbw-btn3", disabled: !!subsysBusy || !selectedSubs.length, onClick: () => pickAllSubs(false) }, "清空"),
          h(Btn, {
            disabled: !!subsysBusy || !selectedSubs.length,
            title: "打开勾选的子系统；需要时自动打开主循环",
            onClick: () => applySubsystems(true),
          }, subsysBusy === "start" ? "启动中…" : "启动所选"),
          h(Btn, {
            kind: "qbw-btn2",
            disabled: !!subsysBusy || !selectedSubs.length,
            title: "停止勾选的子系统；会话保留，可再从主循环页交接/新会话",
            onClick: () => applySubsystems(false),
          }, subsysBusy === "stop" ? "停止中…" : "停止所选")),
        !orchOn
          ? h("div", { className: "qbw-warnbox qbw-subsys-context-warn" },
            "角色之家上下文已关：QQ / B站 仍会收发，但模型拿不到角色卡、内心和记忆。")
          : null,
        h("div", { className: "qbw-subsys-grid" },
          ...subsystemRows.map((row) => h("div", { className: "qbw-subsys-tile " + toneBadge(row.tone), key: row.id, "data-subsys-tile": row.id, "data-tone": row.tone || "neutral" },
            h("div", { className: "qbw-subsys-top" },
              h("span", { className: "qbw-subsys-icon", "aria-hidden": "true" }, row.icon),
              h("b", { className: "qbw-subsys-name" }, row.name),
              h(HoverHint, { label: `${row.name}说明`, text: row.detail }),
              h("label", {
                className: "qbw-subsys-check",
                title: `勾选${row.name}后，点上方「启动所选 / 停止所选」`,
              },
                h("input", {
                  type: "checkbox",
                  checked: !!subsysSel[row.id],
                  "aria-label": `选择${row.name}子系统`,
                  onChange: (e) => toggleSub(row.id, e.target.checked),
                }))),
            h("div", { className: "qbw-subsys-state" },
              h("span", { className: "qbw-dot " + toneDot(row.tone), "aria-hidden": "true" }, h("i")),
              h("b", null, row.state)),
            h("div", { className: "qbw-subsys-sub", title: row.sub }, row.sub)))),
        mainBlocked
          ? h("div", { className: "qbw-warnbox qbw-subsys-blocked" },
            h("span", null, mainBlocked.hint || "主循环是审批者：QQ/B站/工作 还开着时不能单独关主循环。"),
            h(Btn, {
              kind: "qbw-btn2",
              disabled: !!subsysBusy,
              title: "把七个子系统一起停掉",
              onClick: stopAllSubsystems,
            }, "一起停止"))
          : null,
        h("div", { className: "qbw-subsys-actions" },
          h("span", { className: "qbw-hint" },
            mainOn
              ? `上次醒 ${mainLastAt ? clock(mainLastAt) : "—"} · 今天 ${mainPromptCount}${mainDailyMax ? `/${mainDailyMax}` : ""} 次${subStatus.main?.quiet ? " · 安静时段" : ""}`
              : "打开主循环后可叫醒"),
          mainOn
            ? h(Btn, {
              kind: "qbw-btn2",
              disabled: !!busy || !mainRunning,
              title: mainRunning ? "立刻给主循环投一次提示词（不绕过预算/静默）" : "主循环还没跑起来",
              onClick: wakeMain,
            }, busy === "subsys-wake" ? "叫醒中…" : "叫醒一次")
            : null,
          mainOn
            ? h(Btn, { kind: "qbw-btn3", disabled: !!busy || !mainRunning, title: "写一段交接并换新会话；30 万提醒、35 万强制（新会话开头会带这段）", onClick: handoffMainSession }, busy === "subsys-handoff" ? "交接中…" : "交接")
            : null,
          mainOn
            ? h(Btn, { kind: "qbw-btn3", disabled: !!busy, title: "当前主会话工具清单异常时，开一个不带上下文的新会话", onClick: resetMainSession }, busy === "subsys-reset" ? "重置中…" : "新会话")
            : null));

      // P64-R3：自选任务 + 自主意图同属「她自己的事」，并成一张卡、两列并排
      // （912/1100 单列走 CSS）；每列 = 开关（行首）+ 当前状态 + 一句下一步。
      const ownCol = (id, { title, on, onToggle, help, status, extra }) => h("div", { className: "qbw-own-col", key: id },
        h("label", { className: "qbw-own-switch", title: help },
          h("input", {
            type: "checkbox",
            checked: on === true,
            disabled: !!busy,
            onChange: (e) => onToggle(e.target.checked),
          }),
          title),
        h("div", { className: "qbw-hint qbw-own-status" }, status),
        extra ? h("div", { className: "qbw-hint qbw-own-extra" }, extra) : null);
      const selfWorkStatus = selfWorkOn
        ? `本窗口 ${Number(selfWork.windowTasks) || 0}/${Number(selfWork.maxTasksPerWindow) || 3} 件 · 约 ${Number(selfWork.windowMinutesUsed) || 0}/${Number(selfWork.maxMinutesPerWindow) || 30} 分钟 · 待做 ${Number(selfWork.pending) || 0} 件 · 下次 ${Number(selfWork.nextDueAt) > 0 ? clock(isoTs(selfWork.nextDueAt)) : "—"} · 上次汇报 ${Number(selfWork.lastReportAt) > 0 ? clock(isoTs(selfWork.lastReportAt)) : "—"}`
        : "关着：ta 不会自己排活；打开后只在白名单里做，不对外发。";
      const ownCard = h("div", { className: "qbw-card qbw-own-card" },
        h("div", { className: "qbw-own-head" },
          h("h4", { className: "qbw-own-title" },
            "ta 自己的事",
            h("span", { className: "qbw-launch-note" }, "默认全关"),
            h(HoverHint, {
              label: "ta 自己的事说明",
              text: "两个开关都只影响 ta 自己怎么安排时间，都不对外发、都不绕过预算：自选任务 = 到点唤醒 ta 做白名单里的活（整理记忆、写日记、准备话题、本地画画/视频/音乐）；自主意图 = 每天最多提 1 件「今天想做的小事」，等你点头才做。默认全关，打开后也是睡着不叫。",
            })),
          h("span", { className: "qbw-hint" }, "ta 自己安排，不对外发")),
        h("div", { className: "qbw-own-grid" },
          ownCol("selfwork", {
            title: "自选任务",
            on: selfWorkOn,
            onToggle: saveSelfWork,
            help: "自选任务：ta 自己排的活（整理记忆、写日记、准备话题、本地画画/视频/音乐）。默认关；打开后到点才唤醒，睡着不叫，只做白名单，不对外发。",
            status: selfWorkStatus,
            extra: Number(selfWork.failed) > 0 ? `没做成 ${Number(selfWork.failed)} 件（不会自动重做）` : "",
          }),
          ownCol("intent", {
            title: intentOn ? "自主意图" : "自主意图（关着）",
            on: intentOn,
            onToggle: saveIntent,
            help: "自主意图：ta 每天最多提 1 件「今天想做的小事」，只写计划和提议，不直接做；等你点头才做（在聊天里回 ta 行/不行即可）。默认关；打开后过 triggerHour 才提，睡着不叫。",
            status: intentOn ? intentStatusLine : "关着：ta 不会自己提今天想做什么。",
            extra: "只提议，等你点头。",
          })));

      // P48-R2：「状态 · 参数 · 上下文」合并卡。顺序固定为 总控 → 进程 → 这张卡。
      // 数据全部复用上面算好的 faceStripItems / metricCards / contextRows / faceDoing / faceNeeds / faceEvents，
      // 不新增请求；没有内容的「此刻」整行不渲染。
      const statusItems = faceStripItems.filter(Boolean);
      const paramCol = h("div", { className: "qbw-p48-col qbw-p48-cell" },
        h("div", { className: "qbw-p48-col-head" },
          h("b", null, "运行参数"),
          h(HoverHint, {
            label: "运行参数说明",
            text: "每行固定显示三项关键指标，随开关页刷新；这里只看不改。点行尾「参数 →」进对应页修改，改完在底部保存条保存：桥接在跑时可选「保存并生效」或「仅保存（不重启）」，没在跑时点「保存」。",
          })),
        h("div", { className: "qbw-p48-param-table" },
          h("div", { className: "qbw-p48-param-row qbw-p48-param-head" },
            h("div", { className: "qbw-p48-param-name" }, "系统"),
            h("div", { className: "qbw-p48-param-mkey" }, "指标"),
            h("div", { className: "qbw-p48-param-mkey" }, "指标"),
            h("div", { className: "qbw-p48-param-mkey" }, "指标"),
            h("div", { className: "qbw-p48-param-act" }, "")),
          ...metricCards.map((card) => h("div", { className: "qbw-p48-param-row", key: card.id },
            h("div", { className: "qbw-p48-param-name", title: card.title },
              h("span", { className: "qbw-metric-icon", "aria-hidden": "true" }, card.icon),
              h("b", null, card.title)),
            ...card.items.map((item) => h("div", {
              className: "qbw-metric",
              key: item.label,
              title: `${item.label}：${item.value}${item.title ? `｜${item.title}` : ""}`,
            },
              h("span", { className: "qbw-metric-label" }, item.label),
              h("span", { className: "qbw-metric-value " + (item.tone || "") }, item.value))),
            h(Btn, { kind: "qbw-btn3 qbw-p48-param-act", onClick: () => goTab?.(card.go), title: `打开「${card.title}」参数页` }, "参数 →")))));
      // P54-R3：上下文卡里的「可靠性」小块（今日 wait/卡住状态/最近事件/收一下）。
      // P54-R12：改成和「上下文 · 会话寿命」卡同宽的独立小块；数字/徽标 nowrap，不换行。
      const reliabilityBlock = h("div", { className: "qbw-p54-reliability" },
        h("div", { className: "qbw-p48-col-head" },
          h("b", null, "可靠性"),
          h(HoverHint, {
            label: "可靠性说明",
            text: "今日 wait 次数 / 被叫醒 / 超时 / 手动；最近事件取宿主审计。「收一下」只对卡住的回合发一次提醒：不 kill 进程、不删消息、不删会话。",
          })),
        h("div", { className: "qbw-p54-reliability-metrics" },
          h("span", { className: "qbw-hint" }, `今日 wait ${Number(waitStats.calls) || 0} 次`),
          h("span", { className: "qbw-hint" }, `被叫醒 ${Number(waitStats.wakes) || 0}`),
          h("span", { className: "qbw-hint" }, `超时 ${Number(waitStats.timeouts) || 0}`),
          h("span", { className: "qbw-hint" }, `手动 ${Number(waitStats.manualWakes) || 0}`),
          h("span", {
            className: "qbw-hint",
            title: waitStats.lastWakeSource ? `最近唤醒来源：${waitStats.lastWakeSource}` : "今天还没有唤醒记录",
          }, `最近一次 ${msText(waitStats.lastWaitMs)}`)),
        h("div", { className: "qbw-p54-reliability-run" },
          h("span", { className: "qbw-badge " + turnStateTone }, turnStateText),
          h("span", {
            className: "qbw-hint",
            title: "宿主卡住阈值：非 wait 12 分钟；wait 为 2×timeout+60 秒",
          }, turnInfo.thresholdMs ? `阈值 ${Math.round(Number(turnInfo.thresholdMs) / 60000)} 分钟` : "阈值未知"),
          h("span", { className: "qbw-hint" }, `最近进展 ${msText(turnInfo.lastProgressMs)}${Number(turnInfo.lastProgressMs) > 0 ? "前" : ""}`),
          h("span", { className: "qbw-p54-recover" },
            h(Btn, {
              kind: "qbw-btn3",
              disabled: !!busy,
              title: "对卡住的回合发一次「先收一下」；不 kill 进程、不删消息",
              onClick: recoverTurn,
            }, busy === "recover-turn" ? "排队中…" : "收一下"))),
        reliabilityEvents.length
          ? h("div", { className: "qbw-p54-reliability-events" },
            ...reliabilityEvents.map((event, index) => h("div", {
              key: `${event.at || "ev"}-${index}`,
              className: "qbw-hint qbw-p54-reliability-event",
              title: `${event.kind || "事件"}：${event.summary || ""}`,
            }, `${clock(event.at)} · ${event.summary || event.kind || "事件"}`)))
          // P64-R11-fix2：recentEvents 是审计尾部最近 5 条，不是「今天」——别写成今天。
          : h("div", { className: "qbw-hint" }, "最近还没有回收/卡住事件。"));
      // P54-R3：交接看板四行（主循环 / QQ / B站 / 画画）；字数没有就显「—」。
      // P54-R12：行内每个数字/徽标/按钮 nowrap，窄列只换行不拆字。
      const handoffBlock = h("div", { className: "qbw-p54-handoff" },
        h("div", { className: "qbw-p48-col-head" },
          h("b", null, "交接看板"),
          h(HoverHint, {
            label: "交接看板说明",
            text: "四行：上次交接时间 / 字数 / 新会话前缀 / 状态。字数只有主循环/画画有；QQ/B站 显示「—」，不臆造。点「去交接」会换新会话，旧会话保留归档。",
          })),
        handoffRows.length
          ? h("div", { className: "qbw-p54-handoff-rows" },
            ...handoffRows.map((row) => h("div", {
              key: row.id,
              className: "qbw-p54-handoff-row",
            },
              h("span", { className: "qbw-p54-handoff-name" }, `${row.icon || ""} ${row.label || row.id}`.trim()),
              h("span", { className: "qbw-hint", title: row.at || "还没有交接记录" }, row.at ? clock(row.at) : "—"),
              h("span", {
                className: "qbw-hint",
                title: row.chars == null ? "QQ/B站 交接日志没有字数，不臆造" : "上一段交接摘要字数",
              }, row.chars == null ? "字数 —" : `字数 ${row.chars}`),
              h("span", { className: "qbw-hint qbw-p54-handoff-session", title: `新会话 ${row.sessionPrefix || "—"}` }, `新会话 ${row.sessionPrefix || "—"}`),
              h("span", { className: "qbw-badge " + (row.tone || "") }, row.status || "—"),
              // QQ 交接需要具体群/私聊 key，页面不替主人选会话。
              row.id === "qq"
                ? null
                : h("span", { className: "qbw-p54-handoff-action" },
                  h(Btn, {
                    kind: "qbw-btn3",
                    disabled: !!busy,
                    title: `给${row.label || row.id}交接并换新会话（旧会话保留归档）`,
                    onClick: () => handoffRow(row),
                  }, busy === `handoff-${row.id}` ? "交接中…" : "去交接")))))
          : h("div", { className: "qbw-hint" }, "还没有交接记录。"));
      // P64-R3：两表 + 两小卡收成 2×2 对称网格（同排等宽等高）：
      //   上排 运行参数 | 上下文 · 会话寿命；下排 可靠性 | 交接看板。
      const contextBlock = h("div", { className: "qbw-p48-col qbw-p48-cell" },
        h("div", { className: "qbw-p48-col-head" },
          h("b", null, "上下文 · 会话寿命"),
          h(HoverHint, {
            label: "上下文说明",
            text: "当前 = 上次请求的上下文 token（DSH usage）；近 7 天按 GENZAI 自己的会话统计，不含你手动开的 DSH 会话。到提醒线先叫醒角色写交接，到强制线换新会话。改阈值/交接开关：QQ 页 →「子系统 · 上下文与交接」；工作是一任务一会话，不参与交接。",
          })),
        h("div", { className: "qbw-p48-context-table" },
          h("div", { className: "qbw-p48-context-row qbw-p48-context-head" },
            h("div", { className: "qbw-context-name" }, "系统"),
            h("div", { className: "qbw-context-col" }, "当前"),
            h("div", { className: "qbw-context-col" }, "提醒 / 强制"),
            h("div", { className: "qbw-context-col qbw-context-wide" }, "近 7 天")),
          ...contextRows.map((row) => h("div", { className: "qbw-p48-context-row", key: row.id },
            h("div", { className: "qbw-context-name" },
              h("span", { className: "qbw-context-icon", "aria-hidden": "true" }, row.icon),
              row.label),
            h("div", { className: "qbw-context-col" }, row.tokens ? `${(row.tokens / 10000).toFixed(1)} 万` : "—"),
            h("div", { className: "qbw-context-col" },
              row.id === "work" || !row.budget ? "—" : `${wan(row.budget)} / ${wan(row.force)}`),
            h("div", {
              className: "qbw-context-col qbw-context-wide",
              title: `会话 ${row.sessions} · 平均 ${row.avgTurns.toFixed(1)} 轮 · 交接 ${row.id === "work" ? "—" : row.handoffs}`,
            },
              `会话 ${row.sessions} · 平均 ${row.avgTurns.toFixed(1)} 轮 · 交接 ${row.id === "work" ? "—" : row.handoffs}`)))));
      const nowRow = nowParts.length
        ? h("div", { className: "qbw-p48-now" },
          h("div", { className: "qbw-p48-now-line" },
            h("b", null, "此刻："),
            h("span", { className: "qbw-p48-now-text", title: nowParts.join(" · ") }, nowParts.join(" · ")),
            nowEvents.length
              ? h("button", {
                type: "button",
                className: "qbw-btn qbw-btn3 qbw-p48-now-toggle",
                "aria-expanded": nowOpen ? "true" : "false",
                title: nowOpen ? "收起最近事件" : "展开最近 3 条事件",
                onClick: () => setNowOpen((v) => !v),
              }, nowOpen ? "▾" : "▸")
              : null),
          nowOpen && nowEvents.length
            ? h("div", { className: "qbw-p48-now-events" },
              ...nowEvents.map((event, index) => h("div", { className: "qbw-p48-now-ev", key: event.key || `event-${index}` },
                h("time", null, event.time || "—"),
                h("span", { className: "what", title: event.what || "" }, event.what || "—"),
                event.tag ? h("span", { className: "qbw-badge " + (event.tone || "") }, event.tag) : null)))
            : null)
        : null;
      const statusCard = h("div", { className: "qbw-card qbw-p48-status-card" },
        h("h4", null, "状态 · 参数 · 上下文",
          h(HoverHint, {
            label: "状态卡说明",
            text: "第一行是回合 / 心跳 / 上下文 / 开关四格。运行参数只看不改；点行尾「参数 →」去对应页修改，并在底部保存。上下文：当前 = 上次请求的 token（DSH usage）；近 7 天只统计 GENZAI 自己的会话。到提醒线先写交接，到强制线换新会话；阈值在 QQ 页「子系统 · 上下文与交接」。",
          })),
        h("div", { className: "qbw-p48-status-grid" },
          ...statusItems.map((item) => h(StatusCard, {
            key: item.key,
            title: item.label,
            value: item.value || "—",
            // 紧凑卡里把 chip（如「5 分钟」「软线」）并进说明行，避免每格多占一行。
            sub: [item.hint, item.chip].filter(Boolean).join(" · "),
            tone: item.tone || "",
          }))),
        h("div", { className: "qbw-p48-status-cols" }, paramCol, contextBlock, reliabilityBlock, handoffBlock),
        nowRow);

      return h("div", { className: "qbw-p48-overview" },
        // P74-S8 R25 / P77-S7：生命状态卡消费同一份主循环真值表（关闭=中性；启用未跑=黄；真实失败才红）
        h(LifeStatusHero, { toast: notify, mainState: { enabled: mainOn, running: mainRunning, starting: mainStarting, error: mainError, unknown: runtimeUnknown } }),
        // ⓪ P60-R3 / P77-S7：看护横幅只显示当前适用的事件（停用子系统的历史事件不再顶红；从没起来属中性不进横幅）
        h(HealthBanner, { toast: notify }),
        // ① 总控：五个子系统开关（默认全关；动作与文案全保留）
        subsystemCard,
        // ② 进程层：本地进程启停（总控只管角色用不用子系统）；QQ 桥接固定第一行
        h(ProcessStartCard, { goTab, toast: notify, initial: processes, qqEnabled: qqOn }),
        // ③ 她自己的事：自选任务 + 自主意图并排一张卡（默认全关）
        ownCard,
        // ④ 状态 · 参数 · 上下文：四格状态 + 2×2（两表 + 两小卡）+ 此刻
        statusCard);
    }
