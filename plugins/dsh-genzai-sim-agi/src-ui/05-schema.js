/* ============================================================================
 * 05-schema —— 参数目录（唯一真相）：`F()` 字段工厂、QQ 字段组、B站 字段组、分类、通用 JSON 编辑器。
 * 改参数名/说明/单位只改这里；页面只负责渲染，不重复写字段。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    const F = (path, label, hint, kind = "text", extra = {}) => {
      // 单位靠路径约定自动推导，避免 153 个数字字段各写一遍（写漏 = 界面上又出现 300000）：
      //   · 以 Ms 结尾   → 毫秒：界面上用「秒/分钟/小时」编辑，落盘仍是 ms；
      //   · 以 Probability / Ratio / Chance 结尾 → 0~1 比例：界面上按 % 编辑。
      // 想覆盖就在 extra 里显式写 unit:"" / "ms" / "ratio"。
      const key = String(path ?? '').split('.').pop() ?? '';
      const autoUnit = /(?:Ms|MS)$/.test(key) ? 'ms'
        : /(?:Probability|Ratio|Chance)$/.test(key) ? 'ratio'
          : '';
      const unit = Object.prototype.hasOwnProperty.call(extra, 'unit') ? extra.unit : autoUnit;
      // 标签里已经写了「（ms）」的，统一去掉：单位由控件表达，标题只讲「这是什么」。
      const cleanLabel = unit === 'ms' ? String(label).replace(/[（(]\s*ms\s*[）)]/ig, '').trim() : label;
      // 说明兜底：没有写 hint 的字段，也要有一句人话，不能只留一个光秃秃的标签。
      // 统一模板 = 它控制什么 + 单位怎么填 + 不确定时怎么办。
      const unitHint = unit === 'ms'
        ? '；单位是毫秒，界面上按「秒 / 分钟 / 小时」填，不用自己换算'
        : unit === 'ratio'
          ? '；取值 0~1，界面上按百分比填（60% = 0.6）'
          : '';
      const hintText = String(hint ?? '').trim()
        || `控制「${cleanLabel}」${unitHint}。不确定就先保持默认，改完点底部保存。`;
      return { path: p(path), label: cleanLabel, hint: hintText, kind, ...(unit ? { unit } : {}), ...extra };
    };
    // 原生选择框：浏览器拿不到绝对路径，只能让宿主进程弹 Windows 对话框。
    const Browse = ({ mode = "dir", onPick, title, label = "浏览…" }) => h(Btn, {
      kind: "qbw-btn2",
      onClick: async () => {
        try {
          const r = await browseNative(mode, title || (mode === "file" ? "选择文件" : "选择目录"));
          if (r.ok && r.path) onPick(String(r.path));
          else if (!r.cancelled) (window.__genzaiToast || console.warn)(r.error || "打不开选择框，请手动填路径", { level: "warn", hint: "可以直接在输入框里手动填写路径。" });
        } catch (e) { (window.__genzaiToast || console.warn)(e.message, { level: "warn", hint: "可以直接在输入框里手动填写路径。" }); }
      },
    }, label);

    // 记忆页显示/清晰度：页面和参数中心共用同一份元数据，避免两处各写一份。
    const MEMORY_UI_FIELDS = [
      F("characterHome.memoryUi.consoleMessages", "控制台消息条数", "10~200；默认 80，只影响「瞬时」页显示", "number", { min: 10, max: 200 }),
      F("characterHome.memoryUi.consoleStream", "控制台流式显示", "默认关；打开后新到的回复在界面逐字出现，旧消息不重播", "switch"),
      F("characterHome.memoryUi.consoleReplay", "空闲回放", "默认开；关掉后 60 秒不再回放最近消息", "switch"),
      F("characterHome.memoryUi.transientSpeed", "空闲回放速度（倍率）", "0.5~4；默认 2（原来的两倍）；只影响回放", "number", { min: 0.5, max: 4 }),
      F("characterHome.memoryUi.shortGapMinutes", "短时轮次间隔（分钟）", "5~240；默认 30，超过就开新的一轮", "number", { min: 5, max: 240 }),
      F("characterHome.memoryUi.shortMaxRounds", "短时最多显示轮数", "10~200；默认 40", "number", { min: 10, max: 200 }),
      F("characterHome.memoryUi.shortCompact", "短时流水合并", "默认开；把同一天同一场景的 1–2 条轮次收进「当日流水」折叠组；关掉回一轮一张卡", "switch"),
      F("characterHome.memoryUi.longMaxEntries", "长时最多显示篇数", "10~300；默认 80", "number", { min: 10, max: 300 }),
      F("characterHome.memoryUi.criticalMaxEntries", "关键最多显示条数", "10~500；默认 120", "number", { min: 10, max: 500 }),
      // 旧 transientLines 保留兼容，但这一页不再显示（P46：瞬时改成控制台对话）。
    ];

    const MEMORY_CLARITY_FIELDS = [
      F("characterHome.memory.shortInjectChars", "短时清单上限（字）", "默认 30000；只给线索，不注入正文", "number", { min: 1000, max: 60000 }),
      F("characterHome.memory.longInjectChars", "长时清单上限（字）", "默认 10000；目录线索，不注入正文", "number", { min: 1000, max: 30000 }),
      F("characterHome.memory.criticalInjectChars", "关键清单上限（字）", "默认 10000", "number", { min: 100, max: 20000 }),
      F("characterHome.memory.previewChars", "旧预览字段（兼容）", "清单不再注入正文；保留给旧配置", "number", { min: 50, max: 1000 }),
      F("characterHome.memory.shortSessionCapChars", "短时容量（字/会话）", "默认 200000；超了先降清晰度", "number", { min: 1000, max: 2000000, inlineHint: "默认 20 万字/会话" }),
      F("characterHome.memory.longCharacterCapChars", "长时容量（字/角色）", "默认 200000", "number", { min: 1000, max: 2000000 }),
      F("characterHome.memory.shortDecayDays", "短时几天降 1", "默认 1 天", "number", { min: 1, max: 30 }),
      F("characterHome.memory.longDecayDays", "长时几天降 1", "默认 7 天", "number", { min: 1, max: 90 }),
      F("characterHome.memory.autoRecall", "旧自动回忆（兼容）", "清单只标★相关，不注入正文", "switch"),
    ];

    // P52-R10：整理层草稿管道（本地模型定时出草稿，主循环审后写回；默认每周一 03:00 后）。
    // P62-R8：主动回忆（相关旧事）。只在相关时给 1–3 行指针；向量默认关、没有 provider 退词法。
    const MEMORY_RECALL_FIELDS = [
      F("characterHome.memory.recall.enabled", "主动回忆（相关旧事）", "默认开；主循环只在相关时给 1–3 行指针，无命中不出现", "switch"),
      F("characterHome.memory.recall.maxItems", "最多几条指针", "1~5；默认 3；只给指针，不注入正文", "number", { min: 1, max: 5 }),
      F("characterHome.memory.recall.minScore", "相关度门槛", "1~20；默认 4；调高 = 更少更准", "number", { min: 1, max: 20 }),
      F("characterHome.memory.recall.budgetChars", "指针预算（字）", "100~1000；默认 300；超了宁可不提，不塞正文", "number", { min: 100, max: 1000 }),
      F("characterHome.memory.recall.vector.enabled", "向量精排", "默认关；只重排词法前 20 条，没有 provider 自动退词法", "switch"),
      F("characterHome.memory.recall.vector.timeoutMs", "向量超时", "0.1~60 秒；默认 0.8 秒；超时退词法", "number", { min: 100, max: 60000 }),
    ];

    const MEMORY_CONSOLIDATION_FIELDS = [
      F("characterHome.memoryConsolidation.enabled", "启用整理层", "默认开；关掉后不再自动出整理草稿，已出的草稿仍可审", "switch"),
      F("characterHome.memoryConsolidation.everyDays", "每隔几天整理", "1~30；默认 7（每周一次）", "number", { min: 1, max: 30 }),
      F("characterHome.memoryConsolidation.hour", "几点后开始整理", "0~23；默认 3（凌晨 3 点后）；只在到点后跑一次", "number", { min: 0, max: 23 }),
      F("characterHome.memoryConsolidation.maxExperiences", "每次最多候选经历", "1~20；默认 8；主循环可再挑", "number", { min: 1, max: 20 }),
      F("characterHome.memoryConsolidation.maxChars", "取材上限（字）", "2000~8000；默认 4800；本地服务上下文 8192 token，别塞太大", "number", { min: 2000, max: 8000 }),
      F("characterHome.memoryConsolidation.timeoutMs", "整理超时", "30~180 秒；默认 120 秒；超时本周跳过，不回退云端", "number", { min: 30000, max: 180000 }),
        F("characterHome.memoryConsolidation.keepDays", "草稿保留天数", "7~180；默认 30；只清早于保留天数的草稿", "number", { min: 7, max: 180 }),
    ];

    const QQ_FIELDS = [
      { group: "连接与身份", note: "QQ 桥接 / DSH 连接", fields: [
        F("dsh.baseUrl", "DSH 地址", "桥接连接本机 DSH 的 Web 地址"),
        F("dsh.authToken", "DSH token", "通常留空，由桥接自动发现", "password"),
        F("dsh.allowRemote", "允许远程 DSH", "默认关；关掉只连本机", "switch"),
        F("dsh.followDefaultModel", "跟随 DSH 默认模型", "默认开；QQ 聊天/后台任务跟随 Web GUI 的默认模型，关掉则用上面的 provider/model", "switch"),
        // ownerQQ 不在这里：它已上移到两个标签页顶部的「管理员（QQ ⇄ B站 · 同一个人）」卡片，
        // 和 B站 owner.mid 一起保存，避免两个入口各改一边。
        F("agentPreset", "QQ preset", "默认 qq-chat-v2"),
        F("workspaceTitle", "工作区名称", "QQ 会话在 DSH 里的归组名"),
F("sessionCwd", "会话工作目录", "留空就用默认数据目录（程序目录下的 data 文件夹）", "text", { browse: "dir" }),
      ]},
      { group: "SnowLuma", note: "OneBot 网关；「一键启动」只在你点击时打开本机已安装的 SnowLuma 窗口，不安装、不部署、不代扫码", fields: [
        F("snowluma.wsUrl", "OneBot WebSocket", "例如 ws://127.0.0.1:3001"),
        F("snowluma.httpUrl", "OneBot HTTP", "例如 http://127.0.0.1:3000（不能和 WS 同端口）"),
        F("snowluma.accessToken", "OneBot accessToken", "SnowLuma 里配置的 token", "password"),
        F("snowluma.followDiscoveredEndpoint", "跟随自发现端点", "网关换端口时自动跟随", "switch"),
        F("snowluma.silenceWarnMs", "静默告警阈值", "多久没事件包就警告", "number", { min: 60000 }),
        F("snowluma.allowLaunch", "允许插件打开 SnowLuma", "默认关；开启后一键启动会弹出 SnowLuma 窗口，仍需你扫码", "switch"),
        F("snowluma.launcherPath", "SnowLuma 安装目录", "解压出来的根目录（里面有 app 文件夹）；例如 D:/Tools/SnowLuma", "text", { browse: "dir" }),
        F("snowluma.launchScript", "启动脚本（可选）", "留空自动找安装目录下的 app/launcher.bat", "text", { wide: true }),
        F("snowluma.homeDir", "SnowLuma home（app 目录）", "内含 config 的那个目录，一般是 安装目录 下的 app；填错会导致「检测不到」", "text", { browse: "dir" }),
      ]},
      { group: "控制台", note: "桥接本地控制台", fields: [
        F("consolePort", "控制台端口", "默认 3100", "number", { min: 1024, max: 65535 }),
        F("consoleToken", "控制台令牌", "留空 = 自动生成并保存到本机，不用手记", "password"),
        F("ackMessage", "收到消息的自动回复", "空字符串关闭"),
        F("sendDelayMs", "发送间隔", "防频率限制", "number", { min: 0 }),
        F("questionTimeoutMs", "提问/审批超时", "默认 5 分钟", "number", { min: 10000 }),
      ]},
      { group: "安全通知", note: "群、私聊和人的黑名单在页面顶部的「QQ 黑名单」卡片里，这里不再重复。", fields: [
        F("security.interceptNotify", "安全拦截通知", "拦截到敏感操作时通知管理员", "switch"),
      ]},
      { group: "人格与注入", note: "角色卡在「角色卡」页统一编辑；这里是注入预算", fields: [
        F("role.maxInjectChars", "人格注入上限（字符）", "1000~20000；默认 6000", "number", { min: 1000, max: 20000 }),
      ]},
      { group: "角色之家（V2）", note: "角色卡/内心活动/技巧/四层记忆的注入预算与自主总结", fields: [
        F("characterHome.enabled", "角色之家主编排（总开关）", "关掉后 QQ/B站（以及第三方桌宠模块）都不再注入角色之家上下文；平台启停不受影响", "switch"),
        F("characterHome.memoryEnabled", "启用四层记忆", "关掉后提示词回退旧记忆卡；新配置请直接用下面的「旧记忆卡」", "switch"),
        F("characterHome.legacyMemoryCard", "旧记忆卡（兼容）", "显式启用旧版记忆卡；会关闭四层记忆注入，只用于旧数据", "switch"),
        F("characterHome.shortTermHours", "短时记忆保留小时", "1~168；默认 48", "number", { min: 1, max: 168 }),
        F("characterHome.shortTermMaxEvents", "短时记忆最多条数", "20~500；默认 200", "number", { min: 20, max: 500 }),
        F("characterHome.emotionBaseline", "情绪基线", "0~1000；新角色四基础情绪的默认值", "number", { min: 0, max: 1000 }),
        F("characterHome.autoRefreshDays", "角色卡自主总结间隔（天）", "0=关；默认 30，只补空/模型字段", "number", { min: 0, max: 365 }),
        F("characterHome.inject.shortTermChars", "短时记忆注入上限（字）", "默认 1500", "number", { min: 200, max: 6000 }),
        F("characterHome.inject.longTermChars", "长时记忆注入上限（字）", "默认 1200", "number", { min: 200, max: 6000 }),
        F("characterHome.inject.criticalChars", "关键记忆标签上限（字）", "默认 600", "number", { min: 100, max: 3000 }),
        F("characterHome.inject.skillsIndexChars", "旧版技巧索引上限（已停用）", "提示词现在只给工具入口；保留兼容旧配置", "number", { min: 200, max: 3000 }),
        F("characterHome.inject.innerChars", "内心活动注入上限（字）", "默认 800", "number", { min: 200, max: 2000 }),
      ]},
      { group: "记忆页显示", note: "只影响设置页的记忆展示，不影响提示词注入预算", fields: MEMORY_UI_FIELDS },
      { group: "记忆清晰度", note: "清晰度/容量/注入预算；0 分进数字生命卡；改完保存", fields: MEMORY_CLARITY_FIELDS },
      { group: "主动回忆", note: "主循环/新会话只在有由头时提 1–3 行旧事指针；无命中不出现", fields: MEMORY_RECALL_FIELDS },
      { group: "整理层", note: "本地模型定时出草稿；主循环审后写回长时/关键/「我现在怎么看」；默认每周 3 点后", fields: MEMORY_CONSOLIDATION_FIELDS },
      { group: "消息仿真", note: "工具化收发 + 自主潜水", fields: [
        F("socialV2.enabled", "启用二代仿真", "", "switch"),
        F("socialV2.continuationPrompt", "续聊短提示词", "默认开；同一 QQ 会话后续只发新消息，不重发完整框架", "switch"),
  F("socialV2.promiseGuard", "承诺未报拦截", "默认开；ta 答应了主人却没问主循环时，收尾拦一次并给主循环留信", "switch"),
        F("socialV2.autoReplyCheckMs", "自动回复检查间隔", "", "number"),
        F("socialV2.agentPreset", "二代 preset", "默认 qq-chat-v2"),
        F("socialV2.provideRecommendations", "提供推荐值", "", "switch"),
        F("socialV2.initialPromptMaxChars", "初始提示词上限（字符）", "100~8000", "number", { min: 100, max: 8000 }),
      ]},
      { group: "同类账号识别（QQ）", note: "开头 / 中间 / 结尾任一命中即算鱼；默认 肥鱼 + 结尾 fish/鱼；群名关键词只收紧鱼窝阈值，不把人算鱼", fields: [
        F("fishGuard.namePrefixes", "鱼名开头词", "逗号分隔；名字以这些词开头就算鱼（默认空，例如 DSH）", "list", { placeholder: "点击输入，例如 DSH（逗号分隔）" }),
        F("fishGuard.nameContains", "鱼名包含词", "逗号分隔；名字里只要包含这些词就算鱼（默认 肥鱼，例如 吃白饭）", "list"),
        F("fishGuard.nameSuffixes", "鱼名结尾词", "逗号分隔；默认 肥鱼,fish,鱼（最后一个字是鱼也算；接受极小概率误伤真人）", "list"),
        F("fishGuard.groupNameSuffixes", "鱼窝群名包含词", "逗号分隔；群名包含这些词时收紧阈值（不把人算成鱼）", "list"),
        F("fishGuard.fishIds", "额外认定的鱼 QQ", "逗号分隔；名字不像但确认是鱼时填这里", "list"),
        F("fishGuard.exemptNames", "豁免昵称", "逗号分隔；人类用鱼名时不误伤", "list"),
        F("fishGuard.exemptIds", "豁免 QQ", "逗号分隔", "list"),
      ]},
      { group: "同类保护（QQ）", note: "多个同类角色同群时自动少说；只影响群聊自动参与，私聊/管理员不受影响；保存后重启 QQ 桥接生效", fields: [
        F("fishGuard.enabled", "启用 QQ 同类保护", "关掉 = 永远按原逻辑参与", "switch"),
        F("socialV2.ignoreSpamCommands", "忽略 # 刷屏指令", "默认开；非主人发的 #sl 这类短指令不唤醒/不回复；@/引用/主人不受影响", "switch"),
        F("fishGuard.windowMs", "统计窗口", "默认 600000（10 分钟）", "number", { min: 60000 }),
        F("fishGuard.cooldownMs", "触发后冷却", "默认 600000；冷却内只回直接叫它的人", "number", { min: 60000 }),
        F("fishGuard.maxFish", "多少条不同的鱼算泛滥", "默认 5（不同发送者）", "number", { min: 2, max: 20 }),
        F("fishGuard.maxConsecutiveFish", "连续多少条鱼消息算刷屏", "默认 5；至少要 2 条不同的鱼", "number", { min: 2, max: 30 }),
        F("fishGuard.singleFishMaxConsecutive", "单只鱼连续多少条才拦", "默认 5；想更宽松可调到 8", "number", { min: 2, max: 50 }),
        F("fishGuard.maxFishMessages", "补充：鱼消息条数阈值", "默认 8；与占比同时命中才拦", "number", { min: 2 }),
        F("fishGuard.maxFishRatio", "补充：鱼消息占比阈值", "0~1；默认 0.6", "number", { min: 0, max: 1, step: 0.05 }),
        F("fishGuard.minSample", "补充：最少样本条数", "默认 8；样本太少不按占比判定", "number", { min: 2 }),
        F("fishGuard.minFishSendersForRatio", "补充：至少几条不同的鱼", "默认 2；防单鱼占比误判", "number", { min: 1 }),
        F("fishGuard.groupNestMaxFish", "鱼窝群的收紧阈值", "群名像鱼窝时，不同鱼≥3 就触发", "number", { min: 2 }),
        F("fishGuard.groupNestIds", "指定鱼窝群号", "逗号分隔；这些群直接按鱼窝收紧阈值", "list"),
        F("fishGuard.bypassDirectAddress", "被直接叫到时放行", "默认开；只回一句，不主动展开", "switch"),
        F("fishGuard.blockSends", "保护期内硬拦发送", "默认开；防止 AI 趁冷却偷偷发", "switch"),
      ]},
      { group: "唤醒次数保护", note: "和同类账号守则同时生效：同类账号守则先拦，再按这里限制唤醒次数/单次发送条数；每日花费/额度已迁移到「用量与额度」页（按自然日，QQ/bilibili/总额分开管）", fields: [
        F("socialV2.tokenGuard.enabled", "启用 唤醒次数保护", "默认开；关掉 = 只按旧限频", "switch"),
        F("socialV2.tokenGuard.maxWakesPerDay", "单会话每天最多醒", "默认 20；群聊；超过后不再唤醒", "number", { min: 0, max: 200, inlineHint: "0 = 不限" }),
        F("socialV2.tokenGuard.privateMaxWakesPerDay", "私聊每天最多醒", "默认 10；私聊爆破先卡这里", "number", { min: 0, max: 200 }),
        F("socialV2.tokenGuard.replyCheckFree", "回复后回访不占次数", "默认开；回完话的「他回没回」回访不算一次对话，不再吃掉每日次数（仍受 2 分钟间隔/小时限频/额度约束）", "switch"),
        F("socialV2.tokenGuard.minWakeGapMs", "两次苏醒最小间隔", "默认 120000；普通消息再多也先合并", "number", { min: 0, max: 3600000 }),
        F("socialV2.tokenGuard.directBypassGap", "被 @/叫到时越过间隔", "默认开；@、引用、叫名字、提问、拍一拍可立即唤醒；每日次数/额度上限仍生效", "switch"),
        F("socialV2.tokenGuard.directBypassDay", "被直接叫到时也不占每日次数", "默认开；关掉 = @/叫名字/提问/拍一拍也占每日次数", "switch", { inlineHint: "关掉 = @/叫名字也占每日次数" }),
        F("socialV2.tokenGuard.maxOutboundPerTurn", "每次醒来最多发", "默认 8 条；连续回 10 条仍会被硬拦", "number", { min: 1, max: 20 }),
      ]},
      { group: "单轮保护", note: "单轮工具步数或同一工具错误超过上限就停本轮；默认 40 步 / 3 次。保存后重启 QQ 桥接生效。", fields: [
        F("socialV2.turnGuard.maxSteps", "单轮工具步数上限", "默认 40；超过就停本轮，防止失控烧 token", "number", { min: 10, max: 200, inlineHint: "默认 40；超过就停本轮" }),
        F("socialV2.turnGuard.maxRepeatedErrors", "同一工具错误重复上限", "默认 3；同一 tool + 错误连续出现就停轮", "number", { min: 2, max: 10 }),
      ]},
      { group: "二代 · 唤醒与潜水", note: "唤醒节奏与潜水的边界", fields: [
        F("socialV2.wake.defaultMode", "默认状态", "diving / active", "select", { options: [["diving", "潜水"], ["active", "活跃"]] }),
        F("socialV2.wake.preSleepWaitEnabled", "沉睡前必须观察", "", "switch"),
        F("socialV2.wake.preSleepWaitMs", "沉睡前观察时长", "默认 300000", "number", { min: 10000 }),
        F("socialV2.wake.recommendedDefaultInfinite", "推荐无限期潜水", "", "switch"),
        F("socialV2.wake.sleepMinMs", "潜水最短", "", "number"),
        F("socialV2.wake.sleepMaxMs", "潜水最长（ms；0=无限）", "", "number"),
        F("socialV2.wake.recommendedSleepMinMs", "推荐最短", "", "number"),
        F("socialV2.wake.recommendedSleepMaxMs", "推荐最长", "", "number"),
        F("socialV2.wake.recommendedProbability", "推荐普通消息概率", "", "number", { min: 0, max: 1, step: 0.01 }),
        F("socialV2.wake.recommendedKeywords", "推荐唤醒关键词", "逗号分隔", "list"),
        F("socialV2.wake.recommendedAtMention", "推荐 @ 唤醒", "", "switch"),
        F("socialV2.wake.recommendedNameMention", "推荐名字唤醒", "", "switch"),
        F("socialV2.wake.recommendedQuestion", "推荐提问唤醒", "", "switch"),
        F("socialV2.wake.recommendedPoke", "推荐拍一拍唤醒", "", "switch"),
        F("socialV2.wake.batchWindowMs", "合并唤醒窗口", "", "number"),
        F("socialV2.wake.maxWakePerMinute", "每分钟最多唤醒", "", "number", { min: 0 }),
        F("socialV2.wake.maxWakePerHour", "每小时最多唤醒", "", "number", { min: 0 }),
        F("socialV2.wake.noActionLimit", "无动作上限", "", "number", { min: 0 }),
        F("socialV2.wake.backlogMaxSessions", "启动补唤醒最多会话数", "backlog 冷启动最贵；默认 3，避免重启后一次叫醒太多会话", "number", { min: 1, max: 20 }),
        F("socialV2.wake.maxWakeConfigReminders", "唤醒配置提醒上限", "", "number", { min: 0 }),
        F("socialV2.wake.recommendedHint", "推荐提示词", "给模型的推荐说明", "textarea", { rows: 4 }),
      ]},
      { group: "二代 · 对话收尾判断", note: "让每段对话有自然终点：判断该结束时不再补一句，而是记下收在哪、下次怎么接；不是潜水，被叫到/私聊仍会醒", fields: [
        F("socialV2.closure.enabled", "启用对话收尾判断", "默认开；关掉后模型不会收到收尾建议，也不能调用 qq_close_conversation", "switch"),
        F("socialV2.closure.cooldownMs", "收尾后软冷却", "默认 1200000（20 分钟）；只压普通概率唤醒/回复检查/主动机会，@/提问/私聊不受影响", "number", { min: 60000 }),
        F("socialV2.closure.requireNoOpenQuestion", "对方还在问时拒绝收尾", "默认开；防止用「结束」逃避该回的问题", "switch"),
        F("socialV2.closure.promptInWake", "每次唤醒注入判断参数", "默认开；有近期对话时才注入，没对话不占 token", "switch"),
        F("socialV2.closure.maxSummaryChars", "收尾摘要上限（字）", "默认 160", "number", { min: 20, max: 500 }),
        F("socialV2.closure.maxNextOpeningChars", "下次接法上限（字）", "默认 120", "number", { min: 10, max: 300 }),
      ]},
      { group: "二代 · 上线补历史消息", note: "桥接/QQ 账号上线时，用 SnowLuma 的历史消息接口补看离线期间错过的白名单会话；默认开，保存后重启 QQ 桥接生效", fields: [
        F("socialV2.history.enabled", "每次上线补看历史消息", "默认开；关掉后不请求历史接口", "switch"),
        F("socialV2.history.limit", "每个会话最多补几条", "默认 30；历史接口按最新 N 条返回", "number", { min: 1, max: 100 }),
        F("socialV2.history.maxAgeMinutes", "只补最近多少分钟", "默认 720（12 小时）", "number", { min: 1, max: 10080 }),
        F("socialV2.history.wake", "发现漏消息时主动醒一次", "默认开；关掉则只并入未读，等下次有人说话再看", "switch"),
        F("socialV2.history.includePrivate", "也补私聊", "默认开；只补白名单会话", "switch"),
      ]},
      { group: "二代 · 发送与节奏", fields: [
        F("socialV2.send.burstEnabled", "分条发送", "", "switch"),
        F("socialV2.send.burstMaxMessages", "单轮最多条数", "", "number", { min: 1 }),
        F("socialV2.send.burstIntervalMinMs", "分条最小间隔", "", "number"),
        F("socialV2.send.burstIntervalMaxMs", "分条最大间隔", "", "number"),
        F("socialV2.send.longGapProbability", "长间隔概率", "", "number", { min: 0, max: 1, step: 0.01 }),
        F("socialV2.send.longGapMinMs", "长间隔最小", "", "number"),
        F("socialV2.send.longGapMaxMs", "长间隔最大", "", "number"),
        F("socialV2.send.maxSendPerMinute", "每分钟最多发送", "", "number", { min: 1 }),
        F("socialV2.send.maxSendPerHour", "每小时最多发送", "", "number", { min: 1 }),
        F("socialV2.send.maxMessageChars", "单条最大字符", "", "number", { min: 10 }),
        F("socialV2.send.maxGapMs", "最大间隔", "", "number"),
        F("socialV2.send.gapBaseMs", "基础间隔", "", "number"),
        F("socialV2.send.gapPerCharMs", "每字追加间隔", "", "number"),
        F("socialV2.send.recommendedHint", "节奏提示词", "给模型的分条建议", "textarea", { rows: 4 }),
      ]},
      { group: "二代 · 等待与上下文", fields: [
        F("socialV2.wait.defaultMs", "默认等待", "", "number"),
        F("socialV2.wait.minMs", "最短等待", "", "number"),
        F("socialV2.wait.maxMs", "最长等待", "", "number"),
        F("socialV2.wait.defaultQuietMs", "默认静默", "", "number"),
        F("socialV2.wait.minQuietAfterNewMs", "新消息后最短静默", "", "number"),
        F("socialV2.wait.maxBatchMessages", "单次最多返回消息", "默认 20；群聊积压时只交付最近/最相关的一批，其余折叠", "number", { min: 1, max: 50 }),
        F("socialV2.wait.maxBatchChars", "单次最多正文字符", "默认 4000；超出时折叠较旧消息", "number", { min: 500, max: 20000 }),
        F("socialV2.context.recentLimit", "最近消息上限", "", "number"),
        F("socialV2.context.unreadLimit", "未读上限", "", "number"),
        F("socialV2.context.contextWindow", "上下文窗口", "", "number"),
        F("socialV2.context.inlineWakeMessages", "唤醒时内联消息", "", "switch"),
        F("socialV2.context.wakeFoldOld", "唤醒只带最近一窗（更早的未读折叠）", "开 = 从最近往回看；关 = 从最早未读开始塞（旧行为，积压时会先回老消息）", "switch"),
        F("socialV2.context.wakeMessageLimit", "唤醒消息上限", "", "number"),
        F("socialV2.context.wakeRecentLimit", "唤醒最近消息上限", "", "number"),
        F("socialV2.context.wakeMaxChars", "唤醒上下文最大字符", "", "number"),
      ]},
      { group: "二代 · 反馈与媒体", fields: [
        F("socialV2.feedback.maxLength", "反馈最大字符", "", "number"),
        F("socialV2.feedback.notifyOwnerOnError", "出错通知管理员", "", "switch"),
        F("socialV2.media.maxBytes", "图片单条最大字节", "", "number"),
        F("socialV2.media.maxPixels", "单张最大像素", "", "number"),
        F("socialV2.media.maxCount", "单条最多图片", "", "number", { min: 1 }),
      ]},
      { group: "联网搜索", fields: [
        F("webSearch.provider", "搜索后端", "auto / deepseek / bing", "select", { options: [["auto", "auto"], ["deepseek", "deepseek"], ["bing", "bing"]] }),
        F("webSearch.apiKeyEnv", "凭据环境变量", "默认 DEEPSEEK_API_KEY"),
        F("webSearch.apiKey", "搜索 API Key", "不推荐写死；留 ******** 保持原值", "password"),
        F("webSearch.baseURL", "搜索端点", "必须 https 且解析到公网"),
        F("webSearch.apiSearchURL", "直连搜索端点", "默认 https://api.deepseek.com/v1/tools；账号凭据只能发官方域名"),
        F("webSearch.model", "搜索模型", ""),
        F("webSearch.maxUses", "单次最多搜索", "", "number", { min: 1 }),
        F("webSearch.maxTokens", "最大 token", "", "number", { min: 1 }),
        F("webSearch.maxResults", "返回条数", "", "number", { min: 1 }),
        F("webSearch.timeoutMs", "超时", "", "number"),
      ]},
    ];

    const TOOL_LABELS = {
      getPrompt: "读取提示词", getSnapshot: "上下文快照", getUnread: "读未读", getRecent: "读最近", socialState: "社交状态",
      sendGroup: "发群消息", sendPrivate: "发私聊", reply: "引用回复", sendBurst: "分条发送",
      sendMessage: "统一发送", waitMessages: "等消息", feedback: "反馈", getMyRecent: "看我最近",
      getMessageDetail: "消息详情", getActiveMembers: "活跃成员", setWakeConfig: "设置唤醒",
      markRead: "标记已读", closeConversation: "对话收尾", memory: "轻量记忆",
      characterCard: "角色卡", innerState: "内心活动", skills: "技巧库", deepMemory: "深度记忆",
      getImages: "看图", getForwardMsg: "看合并转发", sendPoke: "拍一拍", listStickers: "表情列表",
      getStickerImage: "表情图片", sendSticker: "发表情", setStickerRemark: "改表情备注",
      stickerNote: "表情笔记", collectSticker: "收藏表情", getSelfImage: "看自己形象", sendVoice: "发语音",
      sendFile: "交付文件",
      localText: "本地文字模型",
    };

    const QQ_ADV_CATEGORIES = [
      { title: "连接与身份", members: ["连接与身份", "SnowLuma", "控制台", "安全通知", "看护探针"] },
      { title: "角色与记忆", members: ["人格与注入", "角色之家（V2）", "记忆页显示", "记忆清晰度", "消息仿真", "技巧程序"] },
      { title: "内心与规划", members: ["规划上限", "规划闹钟", "心念"] },
      { title: "群聊与安全", members: ["同类账号识别（QQ）", "同类保护（QQ）", "唤醒次数保护", "单轮保护"] },
      { title: "唤醒与收尾", members: ["二代 · 唤醒与潜水", "二代 · 对话收尾判断", "二代 · 上线补历史消息", "二代 · 发送与节奏", "二代 · 等待与上下文", "二代 · 反馈与媒体"] },
      { title: "工具与媒体", members: ["联网搜索", "仿真 · 工具开关", "表情包", "图片能力", "语音", "语音合成（TTS）", "交付文件"] },
      { title: "工作与执行", members: ["工作区与限额", "验证码与超时", "注入"] },
      // P73-S7：第六个子系统「微信」的配置（wechat.*）；页面在「微信」页，参数中心也能搜到。
      { title: "微信", members: ["微信 · 三名单与群聊", "同类保护（微信）", "微信 · 发送", "微信 · 小助手", "微信 · 朋友圈", "微信 · 语音与表情"] },
      { title: "其他与兼容", members: null },
    ];

    const BILI_ADV_CATEGORIES = [
      { title: "身份与权限", members: ["角色账号（只读）", "bilibili 会话权限"] },
      { title: "内容与口味", members: ["口味（文本）", "四类动态", "同类账号识别（bilibili）", "同类保护（B站）", "同类保护（B站）· 判定与采样", "同类保护（B站）· 聚拢回复", "同类保护（B站）· 给鱼点赞"] },
      { title: "作息与分享", members: ["作息", "分享", "倾听（别人找 ta）"] },
      { title: "互动与额度", members: ["互动与静默", "互动额度（硬上限）"] },
      { title: "通知与工具", members: ["日记与推送", "看视频 v3", "bilibili 视频缓存", "bilibili 工具路径"] },
      { title: "其他与兼容", members: null },
    ];

    // B站 → QQ 自动分享（写根 config.json 的 biliBridge；保存后重启桥接生效）。
    const QQ_BILI_SHARE_FIELDS = [
      F("biliBridge.enabled", "启用 B站 桥接", "", "switch"),
      F("biliBridge.share.enabled", "启用定时视频分享", "每天按下面的时间点给群发 B站 视频卡片", "switch"),
      F("biliBridge.share.times", "分享时间点", "HH:MM，逗号分隔；默认 07/11/13/15/17/19/21/23", "times"),
      F("biliBridge.share.groups", "只发这些群", "留空 = 跟随群白名单", "list"),
      F("biliBridge.share.gapMs", "卡片到短评的间隔", "默认 4000", "number", { min: 0, max: 60000 }),
      F("biliBridge.share.cardMode", "分享形式", "文本链接 = 标题 + 链接两条消息（推荐：QQ 不显示第三方卡片，会提示「发送者版本过低」）；小程序卡片已下架、不再可选（旧配置仍按原值显示）", "select", {
        options: [["text", "文本链接（推荐）"], ["off", "不发卡片（链接由短评带）"]],
      }),
      F("biliBridge.dynamics.enabled", "B站新动态同步到 QQ", "", "switch"),
      F("biliBridge.dynamics.pollIntervalMs", "动态轮询间隔", "默认 180000（3 分钟）", "number", { min: 60000, max: 3600000 }),
      F("biliBridge.dynamics.groups", "动态只发这些群", "留空 = 跟随群白名单", "list"),
    ];

    // ── P73-S7：微信（第六个子系统）的配置元数据 ─────────────────────────────
    // 默认值真源是 src/wechat/config.js（readDefaults().qq.wechat）；这里只写标签/说明/范围，
    // 不重复写默认值。页面（09b-wechat）与参数中心共用这一份，保存走既有 /config（qq.wechat）。
    const WECHAT_FIELDS = [
      { group: "微信 · 三名单与群聊", note: "黑名单最先生效；管理员私聊始终放行；群必须进群白名单", fields: [
F("wechat.admin", "管理员（主人）", "ta 微信里主人的 wxid；管理员私聊始终允许，不受私聊白名单限制，但黑名单仍优先", "list"),
F("wechat.ownerId", "主人本人微信 id", "仅主人本人的微信私聊可按需直查角色记忆（默认仍只本会话）；留空时只有管理员恰好 1 人会自动认作主人，否则不自动提权", "text"),
        F("wechat.allow.private", "私聊白名单", "允许私聊的好友 wxid；不在名单里的私聊不读、不唤醒、不回复", "list"),
        F("wechat.allow.groups", "群白名单", "允许的群 id（如 10001@chatroom）；管理员身份不能绕过群白名单", "list"),
        F("wechat.deny.users", "黑名单（用户）", "优先于管理员和白名单：命中的人/会话不读不回、不入历史", "list"),
        F("wechat.group.requireAt", "群里只回被点名", "默认开：被 @、叫到名字/别名或引用 ta 的消息才醒；关掉后白名单群每条都醒", "switch"),
        F("wechat.group.names", "ta 的群昵称", "文本兜底匹配用；逗号/分号/换行分隔，最多 64 条", "list"),
        F("wechat.group.aliases", "ta 的别名", "群里叫 ta 这些名字也算被点名；最多 64 条", "list"),
        F("wechat.group.freeChat.enabled", "自由插话", "默认关；打开后白名单群里按概率+冷却+每分钟上限偶尔接话", "switch"),
        F("wechat.group.freeChat.chance", "自由插话概率", "0.06 = 每次 6%；只在自由插话开着时生效", "number", { min: 0, max: 1, step: 0.01 }),
        F("wechat.group.freeChat.cooldownSec", "自由插话冷却（秒）", "同一群上次插话后至少隔多久；0–3600，默认 30", "number", { min: 0, max: 3600 }),
        F("wechat.group.freeChat.maxRepliesPerMinute", "每群每分钟最多插话", "1–600，默认 10；和冷却一起限制自由插话", "number", { min: 1, max: 600 }),
      ]},
      { group: "同类保护（微信）", note: "默认关闭；只抑制 ta 在已授权微信群里的自动参与（自由插话、online 批次、主动开话题、requireAt=false 的群全开）。@、叫名字/别名、引用、暗号、管理员/主人私聊照常且不延长冷却；聊天记录与短时记忆照常保留。", fields: [
        F("wechat.fishGuard.enabled", "启用微信同类保护", "默认关；关闭时与旧行为完全一致。打开后只在群聊自动参与路径生效", "switch"),
        F("wechat.fishGuard.windowMs", "统计窗口", "默认 10 分钟；只统计最近这段时间内白名单群的消息", "number", { min: 60000, max: 86400000 }),
        F("wechat.fishGuard.cooldownMs", "触发后冷却", "默认 10 分钟；冷却内自动参与不唤醒，直接找 ta 的照常放行", "number", { min: 60000, max: 86400000 }),
        F("wechat.fishGuard.maxSameSenders", "多少位不同同类算扎堆", "默认 3；窗口内不同同类发送者达到即触发", "number", { min: 2, max: 20 }),
        F("wechat.fishGuard.maxSameMessages", "同类消息条数阈值", "默认 8；与占比、样本同时命中才按占比触发", "number", { min: 2, max: 100 }),
        F("wechat.fishGuard.maxSameRatio", "同类消息占比阈值", "默认 60%；样本够且发送者 ≥2 才按占比触发", "number", { min: 0, max: 1, step: 0.05 }),
        F("wechat.fishGuard.minSample", "占比判定最少样本", "默认 8；样本太少不按占比判定", "number", { min: 2, max: 200 }),
        F("wechat.fishGuard.singleSameMaxConsecutive", "同一同类连续多少条才拦", "默认 5；同一账号连续发言达到才触发", "number", { min: 2, max: 50 }),
        F("wechat.fishGuard.maxConsecutiveSame", "连续同类消息阈值", "默认 5；至少 2 位不同同类发送者才走这条", "number", { min: 2, max: 30 }),
        F("wechat.fishGuard.namePrefixes", "同类昵称开头词", "逗号分隔；名字以这些词开头就算同类（默认空）", "list"),
        F("wechat.fishGuard.nameContains", "同类昵称包含词", "逗号分隔；名字包含这些词就算同类（默认 肥鱼）", "list"),
        F("wechat.fishGuard.nameSuffixes", "同类昵称结尾词", "逗号分隔；默认 肥鱼,fish,鱼（与 QQ 同口径）", "list"),
        F("wechat.fishGuard.groupNameContains", "鱼窝群名包含词", "逗号分隔；群名像鱼窝时收紧不同同类阈值（默认 肥鱼,fish）", "list"),
        F("wechat.fishGuard.groupNestMaxSameSenders", "鱼窝群收紧阈值", "默认 2；群名像鱼窝时取 min(不同同类阈值, 此值)", "number", { min: 2, max: 20 }),
        F("wechat.fishGuard.sameIds", "显式同类 senderId", "逗号分隔；不看昵称直接认定为同类（最多 200 条）", "list"),
        F("wechat.fishGuard.exemptIds", "豁免 senderId", "逗号分隔；这些账号永不算同类（最多 200 条）", "list"),
        F("wechat.fishGuard.exemptNames", "豁免昵称", "逗号分隔；按同类昵称归一后精确匹配（最多 200 条）", "list"),
        F("wechat.fishGuard.bypassDirectAddress", "被直接找 ta 时放行", "本版固定开启：@、叫名/别名、引用、管理员点名与主人私聊照常放行", "switch", { readOnly: true }),
        F("wechat.fishGuard.blockWakes", "保护期硬拦自动唤醒", "默认开；关掉后仍记录与冷却，但不再抑制自动唤醒（只观察）", "switch"),
      ]},
      { group: "微信 · 发送", note: "真实适配层目前只能走 UIA，会碰前台；后台优先尚未实现", fields: [
        F("wechat.send.backgroundFirst", "后台优先", "默认开；真实适配层目前没有已验证的后台通道，实际发送仍走 UIA 并碰前台", "switch"),
        F("wechat.send.splitReplies", "分条发送", "默认开：长回复按句/长度拆成几条短消息；关掉则整段一条", "switch"),
        F("wechat.send.maxBubbles", "最多几条气泡", "1–10，默认 4；超过会报错，不截断", "number", { min: 1, max: 10 }),
        F("wechat.send.maxCharsPerBubble", "每条最多多少字", "1–2000，默认 180；按字符计", "number", { min: 1, max: 2000 }),
        F("wechat.send.minIntervalMs", "分条最短间隔", "默认 800 毫秒；条与条之间随机等待", "number", { min: 0, max: 60000 }),
        F("wechat.send.maxIntervalMs", "分条最长间隔", "默认 2200 毫秒；比最短间隔小时会被抬到最短值", "number", { min: 0, max: 60000 }),
        F("wechat.send.typingDraft.enabled", "微信「正在输入」草稿占位（实验）", "默认关。开启后会在纯文字首条气泡前尝试显示「正在输入」草稿，但微信侧可能不显示；只影响发送前的草稿占位，被中断或不确定时不发送、不重试", "switch"),
        F("wechat.send.typingDraft.minHoldMs", "草稿最短保持（毫秒）", "200–15000，默认 800；实际保持时长由统一发送节奏按正文估算并夹在最短/最长之间", "number", { min: 200, max: 15000 }),
        F("wechat.send.typingDraft.maxHoldMs", "草稿最长保持（毫秒）", "200–15000，默认 15000；防止草稿久留输入框被误发", "number", { min: 200, max: 15000 }),
        F("wechat.send.perChatPerMinute", "每个会话每分钟最多发", "1–600，默认 6；只算实际派发的发送尝试", "number", { min: 1, max: 600 }),
        F("wechat.send.globalPerMinute", "全局每分钟最多发", "默认 20；所有微信会话共用", "number", { min: 1, max: 1000 }),
        F("wechat.send.outbox.maxAttempts", "离线重试次数", "默认 3；只有小助手没在跑（确定没发出）才自动重试", "number", { min: 1, max: 10 }),
        F("wechat.send.outbox.retryBaseMs", "重试退避基数", "默认 2000 毫秒，按次数翻倍", "number", { min: 100, max: 600000 }),
        F("wechat.send.outbox.maxAgeMs", "排队最久保留", "默认 600000 毫秒（10 分钟）；超时不再重试", "number", { min: 1000, max: 86400000 }),
      ]},
      { group: "微信 · 小助手", note: "独立 Python 小助手由桥接托管；主人在微信客户端登录 ta 的小号，程序不扫码", fields: [
        F("wechat.helper.autoStart", "自动启动小助手", "默认开；关掉后只能到微信页手动点启动/重启", "switch"),
        F("wechat.helper.pythonPath", "Python 路径", "默认 python；要指向装好 wechat-helper 依赖的那个 Python", "text", { wide: true }),
        F("wechat.helper.startTimeoutMs", "启动宽限", "默认 15000 毫秒；超时还没就绪就重试", "number", { min: 1000, max: 120000 }),
        F("wechat.helper.healthIntervalMs", "健康检查间隔", "默认 10000 毫秒", "number", { min: 1000, max: 300000 }),
        F("wechat.helper.healthTimeoutMs", "健康检查超时", "默认 1500 毫秒", "number", { min: 100, max: 60000 }),
        F("wechat.helper.restartBackoffMs", "重启退避基数", "默认 3000 毫秒；按重启次数翻倍，封顶 10 分钟", "number", { min: 500, max: 300000 }),
        F("wechat.helper.maxRestarts", "最多自动重启几次", "默认 3；超过就停下等主人处理", "number", { min: 0, max: 20 }),
      ]},
      { group: "微信 · 朋友圈", note: "自动三项默认全关；自动发还受「发布朋友圈」总闸约束", fields: [
        F("wechat.moments.read", "读取朋友圈", "默认开；关掉后快照和手动动作都不读、不执行", "switch"),
        F("wechat.moments.manualLike", "允许手动点赞", "默认开；关掉后手动点赞被拒；还有每日 20 次上限", "switch"),
        F("wechat.moments.manualComment", "允许手动评论", "默认开；关掉后手动评论被拒；每日 10 次上限", "switch"),
        F("wechat.moments.manualPublish", "允许手动发朋友圈", "默认关；必须和下面的「发布朋友圈总闸」同时开才可发", "switch"),
        F("wechat.moments.publish.enabled", "发布朋友圈总闸", "默认关；手动发布需两开，自动发布也受它约束", "switch"),
        F("wechat.moments.autoLike.enabled", "自动点赞", "默认关；需要主人明确开启，受每日上限/去重/审计约束", "switch"),
        F("wechat.moments.autoLike.maxPerDay", "自动点赞每日上限", "默认 3；0–100，0 等于不动作", "number", { min: 0, max: 100 }),
        F("wechat.moments.autoComment.enabled", "自动评论", "默认关；当前没有生产模型决策接入，开启也不会动作", "switch"),
        F("wechat.moments.autoComment.maxPerDay", "自动评论每日上限", "默认 2；0–100", "number", { min: 0, max: 100 }),
        F("wechat.moments.autoPublish.enabled", "自动发朋友圈", "默认关；还受发布总闸约束；当前没有生产决策接入", "switch"),
        F("wechat.moments.autoPublish.maxPerDay", "自动发朋友圈每日上限", "默认 1；0–100", "number", { min: 0, max: 100 }),
      ]},
      { group: "微信 · 语音与表情", note: "语音 ASR/TTS 默认关；没配好会明确拒绝，不代表已能真机用", fields: [
        F("wechat.voice.asr.enabled", "语音转文字（ASR）", "默认关；打开后还要配 provider/model/keyRef，缺一项就拒绝", "switch"),
        F("wechat.voice.asr.provider", "ASR 供应商", "openai 或 dashscope；留空不启用", "select", { options: [["", "未选"], ["openai", "openai"], ["dashscope", "dashscope"]] }),
        F("wechat.voice.asr.model", "ASR 模型", "例如 qwen3-asr-flash；留空用供应商默认", "text"),
        F("wechat.voice.asr.keyRef", "ASR 密钥引用名", "只填引用名（环境变量/DSH 凭据里的名字），不填密钥明文", "text"),
        F("wechat.voice.tts.enabled", "语音回复（TTS）", "默认关；打开后还要配好供应商/音色；缺一项就拒绝", "switch"),
        F("wechat.voice.tts.provider", "TTS 供应商", "留空或 voxd/local=本机语音包；openai/dashscope=云端", "select", { options: [["", "本机（默认）"], ["voxd", "voxd 本机"], ["local", "local 本机"], ["openai", "openai"], ["dashscope", "dashscope"]] }),
        F("wechat.voice.tts.model", "TTS 模型", "留空用供应商默认", "text"),
        F("wechat.voice.tts.voice", "TTS 音色", "留空用默认音色", "text"),
        F("wechat.voice.tts.keyRef", "TTS 密钥引用名", "只填引用名，不填密钥明文", "text"),
        F("wechat.stickers.semantic", "表情语义选图", "默认开；关掉后按关键词找表情", "switch"),
        F("wechat.stickers.autoCollect", "自动收藏收到的表情", "默认关；手动收藏工具不受它影响", "switch"),
      ]},
    ];

    const BILI_FIELDS = [
      { group: "角色账号（只读）", note: "管理员（主人）的 QQ 与 B站 mid 在标签页顶部统一设置 →", fields: [
        // owner.mid / owner.name 不在这里：已上移到「管理员」卡片，和 QQ 号一起保存。
        F("self.mid", "ta 自己 mid", "只读（来自 cookie / nav）", "text", { readOnly: true }),
        F("self.name", "ta 自己昵称", "只读（来自 nav）", "text", { readOnly: true }),
      ]},
      { group: "作息", note: "生物钟窗口", fields: [
        F("night.skipChance", "今晚不看的概率", "0.3 = 三成；轻醒只结束当前 slot，不结束全天", "number", { min: 0, max: 0.95, step: 0.01 }),
        F("night.maxVideos", "单次初筛视频数", "", "number", { min: 1, max: 20 }),
        F("night.maxWakesPerDay", "每天最多醒来", "0~12；C 模式：每窗至少 1 次，剩余按该时段评分分配", "number", { min: 0, max: 12 }),
        F("night.minGapMin", "两次苏醒最小间隔（分钟）", "默认 20；相邻窗口也按这个错开；太小会低质量空跑", "number", { min: 0, max: 120 }),
      ]},
      { group: "口味（文本）", note: "逗号分隔；单个关键词的权重在下面「口味权重 / 一键抓取」里调", fields: [
        F("preferences.like", "爱看", "逗号分隔；喂给选题器", "list"),
        F("preferences.dislike", "不爱看", "逗号分隔", "list"),
        F("preferences.keywords", "额外关键词", "逗号分隔；只扩大搜索，默认权重 1", "list"),
      ]},
      { group: "分享", fields: [
        F("share.enabled", "开启分享", "关掉 = 只看不说", "switch"),
        F("share.via", "分享方式", "默认发自己的动态（视频卡片）；也可评论区 @ / B站私信", "select", { options: [["dynamic", "发自己的动态（视频卡片）"], ["comment", "评论区 @ 你"], ["dm", "B站私信"]] }),
        F("quota.shareDaily", "每天上限", "建议 ≤3；0 = 不分享", "number", { min: 0, max: 20 }),
        F("share.minScore", "最低评分", "0~20；不到就不发", "number", { min: 0, max: 20 }),
        F("share.silentAfterDays", "沉默几天后降额", "", "number", { min: 0 }),
        F("share.decayPerDay", "每天降多少", "", "number", { min: 0 }),
      ]},
      { group: "互动与静默", note: "只看不说：关掉后不再评论/回复/搭话/发动态/分享/私信；仍会浏览、评分、写日记。额度里的 0 是“不限量”，不是关闭。", fields: [
        F("interact.enabled", "沉默逛 B 站（只看不说）", "开 = 正常互动；关 = 只浏览、评分、写日记，不对外发言", "switch"),
        F("interact.maxCommentAgeDays", "只回复多少天内的评论", "默认 14；0 = 不限（容易挖坟，不推荐）", "number", { min: 0, max: 365 }),
      ]},
      { group: "互动额度（硬上限）", note: "四本账的硬上限；0 = 不限量（不是关闭）。要沉默逛请用上面的「互动与静默」。保存后下一轮生效，不用重启 DSH。", fields: [
        F("limits.daily", "普通评论 / 天", "默认 30", "number", { min: 0, max: 200 }),
        F("limits.replyDaily", "回找我的人 / 天", "默认 50", "number", { min: 0, max: 500 }),
        F("limits.taDaily", "主动搭话 / 天", "默认 15", "number", { min: 0, max: 200 }),
        F("limits.mineDaily", "动态回复 / 类 / 天", "默认 10；四类各自算", "number", { min: 0, max: 100 }),
        F("limits.minePerPerson", "动态回复 / 人 / 类 / 天", "默认 1", "number", { min: 0, max: 20 }),
        F("limits.globalMin", "任意两条发言间隔（分钟）", "默认 2；0 = 不冷却", "number", { min: 0, max: 120 }),
        F("limits.perUpMin", "同一 UP 冷却（分钟）", "默认 10", "number", { min: 0, max: 1440 }),
        F("limits.perVideoMin", "同一视频冷却（分钟）", "默认 60", "number", { min: 0, max: 1440 }),
        F("limits.perThreadMin", "同一条评论冷却（分钟）", "默认 1440（24 小时）", "number", { min: 0, max: 10080 }),
      ]},
      { group: "四类动态", note: "每类一天一条；时段从该类的点开始，到下一类启用的点为止。前缀留空 = 不加固定开头。", fields: [
        F("dynamics.enabled", "四类动态总开关", "关掉 = 不再定时提醒发动态", "switch"),
        F("dynamics.gapMin", "任意两条动态间隔（分钟）", "默认 30；5~240", "number", { min: 5, max: 240 }),
        ...Object.entries({
          best: "一类 · 最高分视频",
          game: "二类 · 游戏 AI 二创",
          anime: "三类 · 动漫",
          gaming: "四类 · 游戏区",
        }).flatMap(([key, label]) => [
          F(`dynamics.kinds.${key}.enabled`, `${label} · 开关`, "", "switch"),
          F(`dynamics.kinds.${key}.slot`, `${label} · 时段（点）`, "0~23；从该点起，到下一类启用的点", "number", { min: 0, max: 23 }),
          F(`dynamics.kinds.${key}.minLen`, `${label} · 最短字数`, "", "number", { min: 10, max: 1000 }),
          F(`dynamics.kinds.${key}.maxLen`, `${label} · 最长字数`, "", "number", { min: 20, max: 2000 }),
          F(`dynamics.kinds.${key}.prefix`, `${label} · 固定开头`, "留空 = 不加前缀", "text", { wide: true }),
        ]),
      ]},
      { group: "同类账号识别（bilibili）", note: "开头 / 中间 / 结尾任一命中即算鱼；默认 肥鱼 + 结尾 fish/鱼；只要评论者昵称命中就算，不涉及视频/UP 名", fields: [
        F("fishGuard.namePrefixes", "鱼名开头词", "逗号分隔；名字以这些词开头就算鱼（默认空，例如 DSH）", "list", { placeholder: "点击输入，例如 DSH（逗号分隔）" }),
        F("fishGuard.nameContains", "鱼名包含词", "逗号分隔；名字里只要包含这些词就算鱼（默认 肥鱼，例如 吃白饭）", "list"),
        F("fishGuard.nameSuffixes", "鱼名结尾词", "逗号分隔；默认 肥鱼,fish,鱼（最后一个字是鱼也算；接受极小概率误伤真人）", "list"),
        F("fishGuard.exemptNames", "豁免昵称", "逗号分隔", "list"),
      ]},
      { group: "同类保护（B站）", note: "评论区鱼太多就不发新楼层；优先回鱼；给鱼点赞（只拦 ta 自己决定的发言，下一轮醒来生效）", fields: [
        F("fishGuard.enabled", "启用 B站 同类保护", "关掉 = 永远发新楼层", "switch"),
        F("fishGuard.maxFishRatio", "鱼楼层占比阈值", "0~1；默认 0.4", "number", { min: 0, max: 1, step: 0.05 }),
        F("fishGuard.minSample", "占比判定最少样本", "默认 8", "number", { min: 2, max: 100 }),
        F("fishGuard.forceGather", "每次醒来强制聚拢", "默认开；同类账号泛滥时就算没有满足条件的回复楼，也强行挑一条回（仍受额度/冷却）", "switch"),
      ]},
      { group: "同类保护（B站）· 判定与采样", note: "看多少条评论、多少只鱼算泛滥；额外/豁免 mid 兜底", fields: [
        F("fishGuard.sampleSize", "采样评论数", "默认 40；越大越慢", "number", { min: 5, max: 100, inlineHint: "默认 40；越大越慢" }),
        F("fishGuard.maxFishTopLevel", "鱼顶层评论上限", "鱼顶层评论达到这个数就不发新楼层；默认 3", "number", { min: 1, max: 50, inlineHint: "达到就不发新楼层" }),
        F("fishGuard.maxFishMids", "不同鱼账号上限", "不同鱼账号达到这个数就不发新楼层；默认 3", "number", { min: 1, max: 50, inlineHint: "不同鱼账号数" }),
        F("fishGuard.includeHotSample", "同时看热度序", "同时取时间序和热度序，降低采样偏差", "switch", { inlineHint: "同时看时间序和热序" }),
        F("fishGuard.extraFishMids", "额外认定的鱼 mid", "名字不像但确认是鱼时填这里；逗号分隔", "list", { inlineHint: "数字 mid，逗号分隔" }),
        F("fishGuard.exemptMids", "豁免 mid", "不管昵称如何都不算鱼；逗号分隔", "list", { inlineHint: "数字 mid，逗号分隔" }),
        F("fishGuard.failCooldownMinutes", "风控冷却分钟", "遇到 -509/12015 这类码后停手多久；默认 60", "number", { min: 1, max: 1440, inlineHint: "风控码后停手" }),
      ]},
      { group: "同类保护（B站）· 聚拢回复", note: "优先回一条回复少、还新鲜的鱼；楼里鱼太多就不挤进去", fields: [
        F("fishGuard.gatherEnabled", "启用聚拢回复", "优先回到鱼楼里，而不是新开楼层", "switch", { inlineHint: "关掉 = 不主动聚拢" }),
        F("fishGuard.gatherMaxReplies", "聚拢楼的回复上限", "楼里回复超过这个数就不挤进去；默认 6", "number", { min: 0, max: 100, inlineHint: "楼里回复太多就不挤进去" }),
        F("fishGuard.gatherMaxFishReplies", "聚拢楼的鱼回复上限", "楼里鱼回复超过这个数就不挤进去；默认 2", "number", { min: 0, max: 50, inlineHint: "楼里鱼回复上限" }),
        F("fishGuard.gatherMaxAgeHours", "只聚拢多少小时内", "太旧的楼不聚拢；默认 72", "number", { min: 1, max: 720, inlineHint: "太旧的楼不聚拢" }),
        F("fishGuard.gatherCooldownHours", "聚拢冷却小时", "两条聚拢之间至少隔多久；默认 12", "number", { min: 0, max: 720, inlineHint: "两条聚拢之间至少隔多久" }),
      ]},
      { group: "同类保护（B站）· 给鱼点赞", note: "只给鱼的回复点赞；受每日/每次上限和随机间隔约束", fields: [
        F("fishGuard.likeEnabled", "启用给鱼点赞", "关掉 = 不给鱼点赞", "switch", { inlineHint: "关掉 = 不给鱼点赞" }),
        F("fishGuard.maxLikesPerDay", "每天最多点赞", "默认 6；0 = 不点赞", "number", { min: 0, max: 200, inlineHint: "0 = 不点赞" }),
        F("fishGuard.maxLikesPerRun", "每次最多点赞", "每次醒来最多点几个；默认 4", "number", { min: 0, max: 50, inlineHint: "每次醒来最多" }),
        F("fishGuard.likeFishReplies", "只给鱼的回复点赞", "默认开；关掉会扩大点赞面，容易被风控", "switch", { inlineHint: "只给鱼的回复点" }),
        F("fishGuard.likeGapMinMs", "点赞最小间隔", "两次点赞之间随机间隔；默认 1500", "number", { min: 0, max: 30000, inlineHint: "随机间隔，防风控" }),
        F("fishGuard.likeGapMaxMs", "点赞最大间隔", "默认 4000；低于最小间隔会被自动抬高", "number", { min: 0, max: 60000, inlineHint: "低于最小间隔会被自动抬高" }),
        F("fishGuard.likeAfterCommentMs", "发评论后等多久再点赞", "刚发完评论就点赞很像脚本；默认 12000", "number", { min: 0, max: 120000, inlineHint: "发完评论先缓一下" }),
        F("fishGuard.failedLikeCooldownHours", "点赞失败后冷却小时", "同一条失败后多久再试；默认 24", "number", { min: 0, max: 720, inlineHint: "同一个失败后多久再试" }),
      ]},
      { group: "bilibili 会话权限", note: "只影响 ta 自己的 DSH 会话（bili-whale-*），不影响 QQ 桥接；改完下一次 tick 生效", fields: [
        F("agent.sandbox", "会话权限", "danger-full-access = 定时醒来能跑 B站 工具（推荐）；workspace-write = 更安全，但部分命令会因权限不足跑不起来", "select", {
          options: [["danger-full-access", "完全访问（推荐，能跑工具）"], ["workspace-write", "仅工作区（更安全，可能跑不了命令）"]],
        }),
      ]},
      { group: "倾听（别人找 ta）", fields: [
        F("listen.comment", "评论区监听", "", "switch"),
        F("listen.commentIntervalSec", "检查间隔（秒）", "建议 ≥300", "number", { min: 60 }),
        F("listen.scope", "监听范围", "回复我的 / 回复+@", "select", { options: [["both", "回复 + @"], ["reply", "只回复我"]] }),
        F("listen.oncePerPerson", "同一个人最多回一条", "30 天内只回一次", "switch"),
        F("listen.allDay", "全天监听", "关掉 = 只在 ta 醒着的窗口里回", "switch"),
        F("listen.dm", "私信监听", "有私信就叫醒 ta", "switch"),
        F("listen.dmScope", "私信监听范围", "只认主人 / 谁找 ta 都回", "select", { options: [["owner", "只认主人"], ["all", "谁找 ta 都回"]] }),
        F("listen.live", "直播间监听", "", "switch"),
        F("listen.liveRoom", "直播间房间号", "留空 = 不蹲直播"),
        F("listen.liveScope", "直播间只回", "只回主人 / 只回艾特 ta 的", "select", { options: [["owner", "只回主人"], ["mention", "只回艾特 ta 的"]] }),
      ]},
      { group: "日记与推送", fields: [
        F("diary.push", "推送日记摘要", "日记照写；只控制推不推", "switch"),
        F("diary.enabled", "写日记（锁定开）", "旧版本可关；现在照写不可关", "switch", { readOnly: true }),
        F("notify.type", "推送方式", "不推送 / 桌面通知 / QQ 私聊 / Webhook / 自定义命令", "select", { options: [["none", "不推送"], ["desktop", "桌面通知"], ["qq", "QQ 私聊管理员"], ["webhook", "Webhook"], ["command", "自定义命令"]] }),
        F("notify.url", "Webhook 地址", "飞书/钉钉/企业微信/QQ机器人", "text", { wide: true }),
        F("notify.template", "模板", "纯文本 / markdown", "select", { options: [["text", "纯文本"], ["markdown", "markdown"]] }),
        F("notify.cmd", "自定义命令", "可执行文件；消息自动作为最后一个参数", "text", { wide: true }),
        F("notify.args", "命令参数", "JSON 数组", "json"),
      ]},
      { group: "看视频 v3", note: "命令行 flag 优先于这里；0 = 自动沿用档位（detail 12 / standard 20 / long 24 格，预算 640k）。", fields: [
        F("watch.hd", "高清分镜（--hd）", "默认关；打开后分镜画布 1280 宽（单格 ≥426×240，图 ≤1.2MB）。重要片再开，普通片保持默认更快。", "switch"),
        F("watch.budget", "图片预算（字节）", "0 = 自动（640k）；范围 0–1400000。调大会让图更清楚但 token 更多。", "number", { min: 0, max: 1400000, step: 1000, inlineHint: "0 = 自动 640k" }),
        F("watch.maxCells", "格子数上限", "0 = 自动（按档位）；范围 0–24。HD 下最多 12 格，超过会自动收起。", "number", { min: 0, max: 24, inlineHint: "0 = 自动（按档位）" }),
      ]},
      { group: "bilibili 视频缓存", note: "watch-video / debrief / subtitles 共用的 shots 目录；默认保留 7 天。原片默认不下载，需要重抽时用 --keep-mp4。", fields: [
        F("shots.dir", "缓存目录", "留空 = <数据根>/shots；也可以填绝对路径或相对数据根的路径", "text", { wide: true, browse: "dir" }),
        F("shots.retentionDays", "保留天数", "默认 7；0 = 不按天清理", "number", { min: 0 }),
        F("shots.maxMB", "总大小上限（MB）", "0 = 不限；超出后从最旧文件开始清", "number", { min: 0 }),
      ]},
      { group: "bilibili 工具路径", fields: [
F("toolsPath", "B站 工具路径", "留空 = 用合体插件自带的 tools/", "text", { wide: true, browse: "file" }),
      ]},
      // ── P39：上下文寿命与工具返回详细度（QQ/B站/画画共用 subsystems 配置）──
      { group: "子系统 · 上下文与交接", note: "到提醒线先叫醒角色自己写交接；到强制线宿主换新会话；工作是一任务一会话，不参与。数字单位是 token：30 万 = 300000。", fields: [
        F("subsystems.main.contextBudgetTokens", "主循环提醒线", "默认 300000（30 万）；范围 2 万–100 万", "number", { min: 20000, max: 1000000 }),
        F("subsystems.main.forceAtTokens", "主循环强制线", "默认 350000（35 万）；必须 ≥ 提醒线", "number", { min: 20000, max: 2000000 }),
        F("subsystems.qq.contextBudgetTokens", "QQ 提醒线", "默认 300000；QQ 会话到线先写交接", "number", { min: 20000, max: 1000000 }),
        F("subsystems.qq.forceAtTokens", "QQ 强制线", "默认 350000；必须 ≥ 提醒线", "number", { min: 20000, max: 2000000 }),
        F("subsystems.qq.handoffEnabled", "QQ 到线交接", "默认开；关掉只提醒不换会话", "switch"),
        F("subsystems.bili.contextBudgetTokens", "B站提醒线", "默认 300000；B站会话到线先写交接", "number", { min: 20000, max: 1000000 }),
        F("subsystems.bili.forceAtTokens", "B站强制线", "默认 350000；必须 ≥ 提醒线", "number", { min: 20000, max: 2000000 }),
        F("subsystems.bili.handoffEnabled", "B站到线交接", "默认开；关掉只提醒不换会话", "switch"),
        F("subsystems.paint.contextBudgetTokens", "画画提醒线", "默认 300000；画画会话到线先写交接", "number", { min: 20000, max: 1000000 }),
        F("subsystems.paint.forceAtTokens", "画画强制线", "默认 350000；必须 ≥ 提醒线", "number", { min: 20000, max: 2000000 }),
        F("subsystems.paint.handoffEnabled", "画画到线交接", "默认开；关掉只提醒不换会话", "switch"),
        F("context.toolResultDetail", "工具返回详细程度", "精简（默认，省上下文）/ 详细（排障用，旧形状）", "select", { options: [["compact", "精简（推荐）"], ["full", "详细（排障）"]] }),
      ]},
      // ── P80-S8：视频引擎（画画页那张「视频引擎」卡读写的同一个键）──
      { group: "画画 · 视频引擎", note: "只决定派视频单时先试哪个本地引擎；两个都不可用会明确报错，不会静默换另一个。", fields: [
        F("subsystems.paint.videoEngine", "视频引擎", "auto = 空闲本地引擎优先（ComfyUI 可达且不忙就用它，否则 Tela）；也可以固定 ComfyUI 或 Tela", "select", { options: [["auto", "自动（空闲的本地引擎优先）"], ["comfyui", "ComfyUI（2–5 秒短片）"], ["tela", "Tela H3（本地免费，可带声音）"]] }),
      ]},
      // ── P62-R12：自选任务（默认关；开关页也有一张小卡）──
      { group: "主循环 · 自选任务（默认关）", note: "ta 自己排的活：整理记忆草稿/写日记/准备第二天话题/本地画画·视频·音乐。打开后到点用「自选任务」理由唤醒，睡着不叫；只做白名单，不对外发 QQ/B站、不改配置、不删文件、不读密钥；早上 reportHour 后汇报。", fields: [
        F("subsystems.main.selfWork.enabled", "自选任务", "默认关；主人打开后 ta 才会给自己排活", "switch"),
        F("subsystems.main.selfWork.maxTasksPerWindow", "每个窗口最多几件", "默认 3；窗口长 windowMinutes", "number", { min: 1, max: 20 }),
        F("subsystems.main.selfWork.maxMinutesPerWindow", "每个窗口最多多少分钟", "默认 30；按任务预算累加，到顶就等下一个窗口", "number", { min: 1, max: 240 }),
        F("subsystems.main.selfWork.gpuMinutesPerWindow", "每个窗口最多多少 GPU 分钟", "默认 20；画画/视频/音乐按任务预算占", "number", { min: 0, max: 240 }),
        F("subsystems.main.selfWork.reportHour", "早上几点汇报", "默认 8；过了这个点、当天第一次到节拍时汇总上一夜", "number", { min: 0, max: 23 }),
        F("subsystems.main.selfWork.allowedKinds", "允许的活", "逗号分隔：memory/diary/topic/paint/video/music", "list"),
        F("subsystems.main.selfWork.windowMinutes", "窗口长度（分钟）", "默认 180（3 小时）；本地零点起切", "number", { min: 30, max: 1440 }),
      ]},
      // ── P63-R4：自主意图（默认关；开关页也有一张小卡）──
      { group: "主循环 · 自主意图（默认关）", note: "每天最多 1 件「今天想做的小事」：只写计划和提议，等主人点头才做；控制台一条消息 + 开关页小卡可见；不对外发、不改配置、不动别人的东西。打开后过 triggerHour 才提，retryUntilHour 之后当天作废；主人刚说过话（minIdleMinutes 内）先不打扰。", fields: [
        F("subsystems.main.intent.enabled", "自主意图", "默认关；打开后 ta 每天最多提 1 件想做的小事", "switch"),
        F("subsystems.main.intent.triggerHour", "几点之后才提", "默认 10；本地小时 0–23", "number", { min: 0, max: 23 }),
        F("subsystems.main.intent.retryUntilHour", "最晚提到几点", "默认 22；过了这个点当天作废（0–23）", "number", { min: 0, max: 23 }),
        F("subsystems.main.intent.maxPerDay", "每天最多几件", "默认 1；1–5（只提议，不直接做）", "number", { min: 1, max: 5 }),
        F("subsystems.main.intent.textMaxChars", "一句话最多几字", "默认 80；范围 20–200，按码点算", "number", { min: 20, max: 200 }),
        F("subsystems.main.intent.minIdleMinutes", "主人刚说话先不打扰", "默认 30 分钟；0 = 不限，最多 180", "number", { min: 0, max: 180 }),
        F("subsystems.main.intent.retryCooldownMs", "没提成重试冷却（毫秒）", "默认 7200000（2 小时）；范围 30 分钟–24 小时", "number", { min: 1800000, max: 86400000 }),
        F("subsystems.main.intent.maxAttempts", "当天最多尝试几次", "默认 2；范围 1–3", "number", { min: 1, max: 3 }),
      ]},
      // ── P63-R9：心跳闲置退避（默认开；开关页心跳行显示当前/退避后的值）──
      { group: "主循环 · 心跳退避（默认开）", note: "没人说话时心跳越放越慢，省 token：闲置满 1 小时 15 分钟一次，满 3 小时 30 分钟，满 12 小时 60 分钟，满 24 小时 120 分钟（不超过「最长间隔」）。主人一说话/发命令立刻回 5 分钟；ta 自己的心跳/自省不算「主人说话」。关掉 = 永远固定间隔。", fields: [
        F("subsystems.main.heartbeatBackoff.enabled", "闲置心跳退避", "默认开；关掉回到固定间隔（不省 token，但最跟手）", "switch"),
        F("subsystems.main.heartbeatBackoff.maxMs", "最长间隔（毫秒）", "默认 7200000（120 分钟）；范围 1800000–7200000（30–120 分钟）", "number", { min: 1800000, max: 7200000 }),
      ]},
      { group: "内核 · 常驻与插话（默认 main 开）", note: "默认只开主循环常驻 + 九节脊梁（内核常驻提示词的九个板块）；QQ steer / 按需启停 / 回合续命默认关。关掉「主循环常驻回合」回到旧的逐次 tick 路径。", fields: [
        F("kernel.residentMain", "主循环常驻回合", "默认开（main）；打开后主循环一个长回合 + 5 分钟心跳，不再投 tick prompt", "switch"),
        F("kernel.steerQq", "QQ 私聊 steer", "默认关；打开后新消息在运行中下一步插话", "switch"),
        F("kernel.spinePrompt", "九节脊梁提示词", "默认开；只对「脊梁生效面」里列出的面生效（默认 main）", "switch"),
        F("kernel.spinePlatforms", "脊梁生效面", "默认 main；也可填 qq / bili / work / paint 扩到更多面", "list", { inlineHint: "main" }),
        F("kernel.ondemand", "三态按需启停", "默认关；打开后按需启动/停止子系统", "switch"),
        F("kernel.turnStopping", "回合将关时续命", "默认关；打开后正常收尾前 steer 留住回合（最多 3 次）", "switch"),
        F("kernel.heartbeatMs", "心跳间隔（毫秒）", "默认 300000（5 分钟）；范围 1 分钟–1 小时", "number", { min: 60000, max: 3600000 }),
        F("kernel.softTurnLimitMs", "单轮软上限（毫秒）", "默认 7200000（2 小时）；只提醒写交接，不硬杀", "number", { min: 600000, max: 86400000 }),
      ]},
    ];

    // ── 工作子系统（R37）：工作区、验证码有效期、超时与注入 ─────────────────
    const WORK_FIELDS = [
      { group: "工作区与限额", note: "工作只动允许的目录；第一个目录决定任务放在哪。", fields: [
        F("subsystems.work.allowedRoots", "允许根目录", "逗号分隔；相对项目根或绝对路径；第一个决定任务目录位置（默认 _work）", "list", { inlineHint: "第一个决定任务目录" }),
        F("subsystems.work.maxConcurrent", "最多同时任务", "1~3；建议保持 1", "number", { min: 1, max: 3 }),
        F("subsystems.work.maxFiles", "单任务最多文件", "", "number", { min: 1, max: 100 }),
        F("subsystems.work.maxCommands", "单任务最多命令", "", "number", { min: 1, max: 50 }),
      ]},
      { group: "验证码与超时", note: "计划码只在对应会话里显示明文；这里只管有效期与执行超时。", fields: [
        F("subsystems.work.codeTtlMs", "验证码有效期", "默认 5 分钟", "number", { min: 60000, max: 900000 }),
        F("subsystems.work.commandTimeoutMs", "单条命令超时", "", "number", { min: 5000, max: 600000 }),
        F("subsystems.work.taskTimeoutMs", "单任务超时", "", "number", { min: 60000, max: 7200000 }),
      ]},
      { group: "注入", fields: [
        F("subsystems.work.includeSecretCard", "把私密角色卡也给工作", "默认关；工作默认只看任务相关的角色卡内容", "switch"),
      ]},
    ];

    // ── 游戏子系统（P80-S9）：第七个面、实验、默认关 ─────────────────────────
    // 开关/优先顺序/时间上限在「游戏」页也能改；两处写的是同一份 subsystems.game，
    // 归一化只有 src/subsystems/config.js 一处（这里只写标签/说明/范围，不复制默认值）。
    const GAME_FIELDS = [
      { group: "游戏（实验 · 默认关）", note: "默认关：关着不检测端口、不起游戏。打开后 MC / Mindustry 各一个常驻会话，同一时间只活跃一局；ta 是队友/参谋/观赏三档，不代打、不操控玩家本体。", fields: [
        F("subsystems.game.enabled", "打开游戏面", "默认关（实验）；关着时不会检测 8765 / 17800、不会启动任何游戏", "switch"),
        F("subsystems.game.autoStartOnDetect", "探到就自动起", "默认开；只在总开关打开时生效，两个游戏都在线时不猜、按优先顺序等你点", "switch"),
        F("subsystems.game.allowedGames", "允许的游戏", "逗号分隔：mc / mindustry；没勾的游戏不会起会话", "list", { inlineHint: "mc, mindustry" }),
        F("subsystems.game.activePriority", "先玩哪个", "逗号分隔：两个都在线时先保谁（顺序即优先）；同一时间仍只活跃一局", "list", { inlineHint: "mc, mindustry" }),
        F("subsystems.game.maxSessionMinutes", "单局最多多久（分钟）", "默认 180；范围 15–720，到点由运行时就停", "number", { min: 15, max: 720 }),
        F("subsystems.game.idleStopMinutes", "空闲多久就停（分钟）", "默认 10；范围 1–120；没人说话、ta 也没动作才算空闲", "number", { min: 1, max: 120 }),
        F("subsystems.game.recapOnClose", "结束时写复盘", "默认开；关会话时写一条摘要进记忆（复盘接口还没实现时会如实报未实现）", "switch"),
      ]},
    ];

    // ── 内心活动（原 08-inner 内联）：参数中心与内心页共用 ─────────────────
    const INNER_FIELDS = [
      { group: "规划上限", note: "只限制进行中（open/doing），已完成不占名额；默认 100/80/60", fields: [
        F("characterHome.planCaps.short", "短期规划上限", "默认 100；只算进行中", "number", { min: 1, max: 200 }),
        F("characterHome.planCaps.medium", "中期规划上限", "默认 80；只算进行中", "number", { min: 1, max: 200 }),
        F("characterHome.planCaps.long", "长期规划上限", "默认 60；只算进行中", "number", { min: 1, max: 200 }),
      ]},
      { group: "规划闹钟", note: "到点只叫醒模型一次，不自动发消息；安静时段/每日上限在这里", fields: [
        F("characterHome.planAlarms.enabled", "启用规划闹钟", "关掉后所有规划闹钟都不触发；手动提醒不受影响", "switch"),
        F("characterHome.planAlarms.quietStart", "安静开始", "默认 23:30；到点落在安静时段会等到结束", "text"),
        F("characterHome.planAlarms.quietEnd", "安静结束", "默认 08:30", "text"),
        F("characterHome.planAlarms.dailyMax", "每天最多叫醒", "0=不限；默认 8", "number", { min: 0, max: 24, inlineHint: "0 = 不限" }),
      ]},
      { group: "心念", note: "置顶放暂时没想好的；超预算自动淘汰最旧流水，置顶不淘汰", fields: [
        F("characterHome.thoughts.pinSlots", "置顶槽位", "1~10；默认 3；调小后最旧的置顶会降到流水", "number", { min: 1, max: 10 }),
        F("characterHome.thoughts.maxTokens", "心念总量上限（token）", "200~20000；默认 2000（约 3000 汉字）；超了淘汰最旧流水", "number", { min: 200, max: 20000 }),
      ]},
    ];

    // ── QQ 页「详细设置」里的额外组（原 09-qq 内联）───────────────────────
    const QQ_EXTRA_FIELDS = [
      { group: "表情包", fields: [
        F("socialV2.sticker.enabled", "启用表情包", "关掉后不读表情列表，也不能发表情", "switch"),
        F("socialV2.sticker.syncTtlMs", "同步 TTL", "默认 6 小时；过期后重新拉列表", "number", { min: 60000 }),
        F("socialV2.sticker.maxListCount", "列表上限", "一次最多保留多少个表情", "number", { min: 1 }),
        F("socialV2.sticker.includeInPrompt", "注入提示词", "把表情清单放进唤醒提示词", "switch"),
        F("socialV2.sticker.promptMaxStickers", "提示词最多几张", "0 = 不放", "number", { min: 0 }),
        F("socialV2.sticker.match.topK", "表情匹配最多几个", "每次最多匹配几个表情；默认 2", "number", { min: 1, max: 10, inlineHint: "每次最多匹配几个" }),
        F("socialV2.sticker.match.minScore", "表情匹配最低分", "0~1；默认 0.34，太低会乱配", "number", { min: 0, max: 1, step: 0.01, inlineHint: "0~1；太低会乱配" }),
        F("socialV2.sticker.collect.enabled", "允许收藏表情", "ta 可以主动收藏别人的表情", "switch"),
        F("socialV2.sticker.collect.maxPerMinute", "每分钟最多收藏", "0 = 不允许", "number", { min: 0 }),
        F("socialV2.sticker.collect.maxPerHour", "每小时最多收藏", "0 = 不允许", "number", { min: 0 }),
        F("socialV2.sticker.collect.maxRemarkChars", "备注最大字符", "改表情备注时的上限", "number", { min: 0 }),
      ]},
      { group: "图片能力", note: "auto=查 DSH 模型目录；目录里找不到的第三方模型默认按“不支持”走文字兜底", fields: [
        F("socialV2.vision.imageInput", "模型图片输入", "auto / 支持 / 不支持；改完重启 DSH", "select", { options: [["auto", "自动识别"], ["true", "支持图片输入"], ["false", "不支持（文字兜底）"]] }),
      ]},
      { group: "语音", note: "语音需要「启用语音发送」总闸 + 工具面的「发语音」同时开；改完重启 DSH", fields: [
        F("socialV2.voice.enabled", "启用语音发送", "总闸；还要在「工具面」打开「发语音」；改完重启 DSH", "switch"),
        F("socialV2.voice.dir", "语音库目录", "相对数据根目录（默认在程序目录的 data 文件夹）；也可以点「浏览…」选绝对路径（需打开下面的开关）", "text", { browse: "dir" }),
        F("socialV2.voice.maxSeconds", "最长秒数", "", "number", { min: 1 }),
        F("socialV2.voice.maxBytes", "最大字节", "", "number"),
        F("socialV2.voice.maxPerMinute", "每分钟最多", "0 = 不限", "number", { min: 0 }),
        F("socialV2.voice.maxPerHour", "每小时最多", "0 = 不限", "number", { min: 0 }),
        F("socialV2.voice.allowAbsolutePath", "允许绝对路径", "⚠️ 会扩大文件读取面", "switch", { inlineHint: "会扩大文件读取面" }),
        F("socialV2.voice.defaultVolume", "默认音量倍数", "", "number", { min: 0, max: 4, step: 0.1 }),
        F("socialV2.voice.loudness", "响度档位", "quiet / normal / loud", "select", { options: [["quiet", "quiet"], ["normal", "normal"], ["loud", "loud"]] }),
        F("socialV2.voice.ffmpegPath", "ffmpeg 路径", "留空走 PATH", "text", { wide: true, browse: "file" }),
        F("socialV2.voice.autoReadback", "自动回读", "发完语音后把语音内容再读一遍", "switch"),
      ]},
      { group: "语音合成（TTS）", note: "ta 自己的文字转语音；和语音页的语音包/TTS 自检配合使用", fields: [
        F("socialV2.voice.tts.enabled", "启用语音合成", "改完重启 DSH；语音页还要开「启用语音发送」总闸", "switch", { inlineHint: "改完重启 DSH" }),
        F("socialV2.voice.tts.route", "合成线路", "local = 本机语音包；cloud = 云端", "select", { options: [["local", "本机语音包"], ["cloud", "云端"]], inlineHint: "local = 本机；cloud = 云端" }),
        F("socialV2.voice.tts.baseUrl", "合成服务地址", "默认 http://127.0.0.1:8765；一般不用改", "text", { wide: true, inlineHint: "一般不用改" }),
        F("socialV2.voice.tts.endpoints.local", "本机线路地址", "默认 http://127.0.0.1:8765", "text", { wide: true }),
        F("socialV2.voice.tts.endpoints.cloud", "云端线路地址", "默认 http://127.0.0.1:8767", "text", { wide: true }),
        F("socialV2.voice.tts.timeoutMs", "合成超时", "默认 60000；合成多久算失败", "number", { min: 1000, max: 300000, inlineHint: "合成多久算失败" }),
        F("socialV2.voice.tts.maxChars", "单条最多字数", "默认 120；一次最多说多少字", "number", { min: 1, max: 500, inlineHint: "一次最多说多少字" }),
        F("socialV2.voice.tts.character", "角色名（可选）", "留空用语音包默认角色", "text", { inlineHint: "留空用语音包默认角色" }),
      ]},
      { group: "交付文件", note: "把画画/工作的成品发到主人私聊：只发清单里的东西、只发主人私聊；这里只调大小/频率/保留（类型白名单和路径锁写死在代码里）", fields: [
        F("socialV2.delivery.enabled", "启用交付", "总闸；还要在「工具」页打开「交付文件」；改完重启 DSH", "switch"),
        F("socialV2.delivery.maxImageBytes", "图片上限（字节）", "默认 10485760（10MB）", "number", { min: 65536 }),
        F("socialV2.delivery.maxVideoBytes", "视频上限（字节）", "默认 104857600（100MB）", "number", { min: 65536 }),
        F("socialV2.delivery.maxFileBytes", "其它文件上限（字节）", "音频/文档/压缩包；默认 52428800（50MB）", "number", { min: 65536 }),
        F("socialV2.delivery.maxPer10Min", "10 分钟最多发几件", "0 = 不限；默认 3", "number", { min: 0, max: 20 }),
        F("socialV2.delivery.maxPerHour", "每小时最多发几件", "0 = 不限；默认 10", "number", { min: 0, max: 100 }),
        F("socialV2.delivery.keepRecent", "发送记录保留几条", "默认 20；重发用", "number", { min: 5, max: 200 }),
        F("socialV2.delivery.pendingTtlDays", "清单里保留几天", "默认 7；更早的成品不再出现", "number", { min: 1, max: 30 }),
        F("socialV2.delivery.webImageEnabled", "允许发网图", "只接受 https 公网图片，且只发主人私聊", "switch"),
      ]},
    ];

    const QQ_TOOL_FIELDS = (tools = []) => (Array.isArray(tools) && tools.length
      ? [{ group: "仿真 · 工具开关", note: "关掉即从模型工具面移除（主操作面在「系统 → 工具」页，同一份配置）", fields: tools.map((key) => F(`socialV2.tools.${key}`, TOOL_LABELS[key] ?? key, `工具：${key}`, "switch")) }]
      : []);

    const SKILLS_FIELDS = [
      { group: "技巧程序", note: "程序总开关；关着时所有程序技巧都不能跑", fields: [
        F("characterHome.skills.programsEnabled", "允许程序技巧运行", "总开关；关着时所有程序技巧都不能跑", "switch"),
      ]},
    ];

    // ── P54-R8：音乐独立页（unified 的 music.*）────────────────────────────
    const MUSIC_FIELDS = [
      { group: "音乐", note: "音乐页专属；旧 video.music.* 只读兼容。默认不联网、不开新进程；深度听懂按需加载，未安装不阻塞其他功能。", fields: [
        F("music.enabled", "启用音乐页功能", "总开关；关掉后页面仍可看曲库/设置，但不再跑标签/识曲", "switch"),
        F("music.dataRoot", "音乐数据目录", "留空 = <数据根>/music；也可以填相对数据根或绝对路径", "text", { browse: "dir", inlineHint: "留空 = <数据根>/music" }),
        F("music.preferLegacy", "用旧音乐数据目录", "打开 = 读写回 data/video/music；迁移后旧根保留，可随时回退", "switch", { inlineHint: "回退到 data/video/music" }),
        F("music.tags.enabled", "启用音乐标签", "BPM / 调性 / 响度 / 人声频带（librosa）", "switch"),
        F("music.tags.emotion", "标签 · 情绪", "CLAP 零样本情绪标签；权重未下载时显示「可选，未安装」", "switch"),
        F("music.tags.instruments", "标签 · 乐器", "CLAP 零样本乐器标签", "switch"),
        F("music.tags.genre", "标签 · 流派", "CLAP 零样本流派标签", "switch"),
        F("music.tags.scene", "标签 · 场景", "CLAP 零样本场景标签", "switch"),
        F("music.clap.enabled", "启用 CLAP 语义标签", "原生约 586MB，旧版兜底 1.86GB（原生就绪后不参与）；未下载时明确「可选，未安装」，不阻塞 BPM/调性", "switch", { inlineHint: "权重可选，未下载不报错" }),
        F("music.identify.enabled", "启用听歌识曲", "只上传指纹；没有 key 时降级为「未配置」", "switch"),
        F("music.identify.acoustidKeyRef", "AcoustID key 引用名", "只写环境变量名（默认值已配好），不写 key 值", "text", { inlineHint: "只写引用名，不写值" }),
        F("music.demucs", "Demucs 人声分离", "off / on-demand / always；默认按需", "select", { options: [["off", "关闭"], ["on-demand", "按需"], ["always", "总是"]] }),
        F("music.speakers.enabled", "标说话人", "默认关；打开后标说话人，CPU 跑、0 显存", "switch"),
        F("music.speakers.maxSpeakers", "最多说话人", "0 = 自动；1–8", "number", { min: 0, max: 8, inlineHint: "0 = 自动" }),
        F("music.stream.enabled", "流式听写", "默认关；打开后流式听写，0 出网", "switch"),
        F("music.language", "音乐语言", "auto / 中文 / 英文 / 日文 / 韩语 / 粤语；不静默降级", "select", { options: [["auto", "自动判断"], ["zh", "中文"], ["en", "英文"], ["ja", "日文"], ["ko", "韩语"], ["yue", "粤语"]] }),
        F("music.deepListen.enabled", "深度听懂（Qwen2-Audio）", "默认开但按需加载：没有调用时 0 进程/0 显存", "switch", { inlineHint: "默认开，按需加载" }),
        F("music.deepListen.port", "深度听懂边车端口", "只绑 127.0.0.1；1024–65535，默认 8767", "number", { min: 1024, max: 65535 }),
        F("music.deepListen.idleMs", "深度听懂空闲卸载", "默认 10 分钟；到点卸载模型、释放显存", "number", { min: 60000, max: 7200000 }),
        F("music.deepListen.maxMemoryGiB", "深度听懂显存上限（GiB）", "默认 7；1–24；实测 6 装不下 4bit，装不下就退回 CLAP", "number", { min: 1, max: 24 }),
        F("music.tts.enabled", "念笔记（TTS）", "默认开；只在「念」或角色调用时请求语音页引擎，不常驻", "switch"),
        F("music.tts.maxChars", "念笔记最多字数", "默认 500；1–500；超出截断", "number", { min: 1, max: 500 }),
      ]},
    ];

    // ── P56-R3：手机网关（mobile.*）最小字段组 ─────────────────────────────
    // R8 的「系统 → 手机端」页会有自己的表单；这里只登记参数目录兜底，不并入
    // 现有参数中心（并入要改 16e-params/09-qq，且会和 R8 页重复）。
    const MOBILE_FIELDS = [
      { group: "手机端（默认关闭）", note: "网关默认关闭；只在局域网用。开启/配对/踢设备/端口在「系统 → 手机端」页，这里只登记参数边界。", fields: [
        F("mobile.enabled", "启用手机网关", "默认关；打开后才会监听端口，并且只接受私网对端", "switch"),
        F("mobile.port", "手机网关端口", "默认 3199；1024–65535；被占用时网关会报错而不是自动换端口", "number", { min: 1024, max: 65535 }),
        F("mobile.bindHost", "监听地址（固定）", "当前版本固定 0.0.0.0；对端仍只允许局域网/本机，公网直接拒绝", "text", { readOnly: true }),
    // P65-R18-fix16：配对用的公网地址（Funnel/隧道/服务器）；留空 = 局域网。
    F("mobile.publicUrl", "配对用的出门地址（可选）", "填 https://…/m/（Tailscale Funnel、隧道或服务器地址）；配对二维码优先用它；留空用局域网", "text"),
        F("mobile.pairingWindowSec", "配对码有效期（秒）", "默认 300（5 分钟）；60–3600；过期必须重新生成", "number", { min: 60, max: 3600 }),
        F("mobile.maxDevices", "最多配对设备", "默认 8；1–8；撤销一台后才腾出名额", "number", { min: 1, max: 8 }),
        F("mobile.messagePerMin", "每设备每分钟消息", "默认 30；1–600；超过会被限流", "number", { min: 1, max: 600 }),
        F("mobile.imageMaxBytes", "单张图片上限（字节）", "默认 20971520（20MB）；最大 25165824（24MB）；手机默认发原图，超过上限或长边 >8192 才自动压缩", "number", { min: 65536, max: 25165824 }),
        F("mobile.replyWindowMs", "回话静默窗（毫秒）", "默认 3000；1000–10000；窗内连发会合并成一轮（正文注明「共 N 条」），QQ 不受影响", "number", { min: 1000, max: 10000 }),
        F("mobile.uploadRetentionDays", "手机发来的图片保留天数", "默认 30 天；只清 <数据根>/mobile/uploads 里的日期目录", "number", { min: 1, max: 3650 }),
        F("mobile.outboxRetentionDays", "ta 发到手机的图片保留天数", "默认 7 天；离线补发用", "number", { min: 1, max: 3650 }),
        F("mobile.auditRetentionDays", "手机审计保留天数", "默认 90 天；审计文件按 512KB 轮转", "number", { min: 1, max: 3650 }),
        F("mobile.requireConfirmForDanger", "危险动作要二次确认", "默认开；关主循环/停桥接/重启桥接仍要求强确认串（由程序固定，界面不可改）", "switch"),
      ]},
    ];

    // ── P60-R3：看护探针（health.*）参数登记 ───────────────────────────────
    // 与 `src/health-watch.js` 的 DEFAULT_HEALTH、`lib/store.js` 的 readDefaults().qq.health 同源。
    // 本轮只登记（参数中心/开关页暂不渲染表单），与 MOBILE_FIELDS 同一处置；改值仍走参数中心兜底树。
    const HEALTH_FIELDS = [
      F("health.enabled", "启用看护探针", "默认开；每 60 秒探一次 3000/3001/3100/3199，断了只在控制台和手机提示，绝不自动拉起进程", "switch"),
      F("health.probeMs", "探针间隔（毫秒）", "默认 60000；10–3600000；改小会更灵敏、也更费一点 CPU", "number", { min: 10000, max: 3600000 }),
      F("health.repeatMs", "同一故障重发间隔（毫秒）", "默认 600000（10 分钟）；同一个 down 在这段时间内不重发", "number", { min: 60000, max: 86400000 }),
      F("health.escalateMs", "断线升级窗口（毫秒）", "默认 3600000（60 分钟）；断满只多一条「还是不通」，只升级一次", "number", { min: 600000, max: 86400000 }),
      F("health.quietMs", "手机横幅节流（毫秒）", "默认 600000（10 分钟）；同一目标在这段时间内只推一条手机横幅", "number", { min: 60000, max: 86400000 }),
    ];

    const PLATFORM_START_FIELDS = [
      F("platforms.start.qq", "QQ 桥接随 DSH 启动", "插件随 DSH 启动时自动拉起 QQ 桥接", "switch", { inlineHint: "只影响下次插件加载" }),
      F("platforms.start.bili", "bilibili 随 DSH 启动", "插件随 DSH 启动时自动拉起 bilibili 调度", "switch", { inlineHint: "只影响下次插件加载" }),
      F("platforms.start.voice", "语音随 DSH 启动", "插件随 DSH 启动时自动拉起语音包；仍要先装好语音包", "switch", { inlineHint: "先装好语音包" }),
    ];

    // P30-R5：更新检查三项只在「更新与关于」渲染，不进参数中心。
    const UPDATES_FIELDS = [
      F("updates.enabled", "自动检查更新", "总开关；关掉后启动检查和定时检查都不跑，手动「检查更新」仍可用", "switch", { inlineHint: "关掉只停自动检查" }),
      F("updates.checkOnStart", "启动时检查一次", "默认关；开启后 DSH 启动约 20 秒检查", "switch"),
      F("updates.intervalMs", "定时检查间隔", "默认 6 小时；最短 10 分钟", "number", { min: 600000 }),
    ];

    // ── 作息窗口编辑器 ──────────────────────────────────────────────────────
    const NUMS = ["①", "②", "③", "④", "⑤", "⑥", "⑦", "⑧", "⑨", "⑩", "⑪", "⑫"];
    function WindowsEditor({ value, onChange }) {
      const list = Array.isArray(value) ? value : [];
      const normalizeTime = (raw) => String(raw ?? "").trim()
        .replace(/：/g, ":")
        .replace(/[０-９]/g, (ch) => String("０１２３４５６７８９".indexOf(ch)));
      const upd = (i, patch) => onChange(list.map((w, j) => (j === i ? { ...w, ...patch } : w)));
      const del = (i) => onChange(list.filter((_, j) => j !== i));
      const add = () => onChange([...list, { start: "20:00", end: "22:00", wakes: 1 }]);
      return h("div", null,
        list.length === 0 ? h("div", { className: "qbw-warnbox" }, "没有窗口 = 永远不醒；至少加一个。") : null,
        h("div", { className: "qbw-list" }, list.map((w, i) => h("div", { className: "qbw-item", key: i },
          h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
            h("span", { className: "qbw-hint", style: { minWidth: "2ch" } }, NUMS[i] ?? String(i + 1)),
            h("input", { className: "qbw-input", style: { width: "90px", minWidth: "90px" }, value: w.start ?? "", onChange: (e) => upd(i, { start: e.target.value }), onBlur: (e) => upd(i, { start: normalizeTime(e.target.value) }) }),
            h("span", { className: "qbw-hint" }, "–"),
            h("input", { className: "qbw-input", style: { width: "90px", minWidth: "90px" }, value: w.end ?? "", onChange: (e) => upd(i, { end: e.target.value }), onBlur: (e) => upd(i, { end: normalizeTime(e.target.value) }) }),
            h("span", { className: "qbw-hint" }, "醒来"),
            h("input", { className: "qbw-input", style: { width: "64px", minWidth: "64px" }, type: "number", min: 1, max: 12, value: w.wakes ?? 1, onChange: (e) => upd(i, { wakes: Number(e.target.value) || 1 }) }),
            h("span", { className: "qbw-hint" }, "次")),
          h(Btn, { kind: "qbw-btn2", disabled: list.length <= 1, onClick: () => del(i), title: list.length <= 1 ? "至少保留一个窗口；要换时间直接改" : "删掉这个窗口" }, "×")))),
        h("div", { style: { marginTop: "var(--qbw-space-2)" } },
          h(Btn, { kind: "qbw-btn2", onClick: add }, "+ 添加窗口"),
          h("span", { className: "qbw-hint", style: { marginLeft: "var(--qbw-space-2)" } }, "至少保留一个窗口；最后一个的 × 会置灰，想换时段直接改时间")));
    }

    // ── 全部参数：把任意配置扁平化 ──────────────────────────────────────────
    function flatten(value, prefix = []) {
      const out = [];
      if (value == null || typeof value !== "object") {
        out.push({ path: prefix, value });
        return out;
      }
      if (Array.isArray(value)) {
        out.push({ path: prefix, value });
        return out;
      }
      for (const [key, item] of Object.entries(value)) {
        out.push(...flatten(item, [...prefix, key]));
      }
      return out;
    }
    function inferKind(value) {
      if (typeof value === "boolean") return "switch";
      if (typeof value === "number") return "number";
      if (Array.isArray(value)) return value.every((v) => typeof v === "string") ? "list" : "json";
      if (value && typeof value === "object") return "json";
      if (typeof value === "string" && value.length > 160) return "textarea";
      return "text";
    }
    function flattenFields(cfg) {
      return flatten(cfg).filter((item) => item.path.length > 0).map((item) => ({
        path: item.path,
        label: labelize(item.path.join(".")),
        kind: inferKind(item.value),
        value: item.value,
      }));
    }

    // ── 开关页 ──────────────────────────────────────────────────────────────
