/* ============================================================================
 * 17-app —— 主组件：导航注册表、全局状态、保存/读取、提示条（可关闭）、以及 `apply()` 注入点。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    // ── 导航与页面元信息（v1.0）────────────────────────────────────────────
    // 组织方式按「用户要做什么」分五组，而不是按实现模块：
    //   总控制台（开关 / 诊断）→ 角色之家（角色卡 / 内心活动 / 技巧 / 记忆）
    //   → 平台（QQ / bilibili）→ 技能（文字 / 观影 / 听音 / 画画 / 桌宠 / 工作 / 发声）→ 系统（安全 / 额度 / 更新与关于）。
    //   技能组前三项（文字/观影/听音）由 05b 能力目录派生，见下面的 capabilityNavItems()；
    //   内部 id 仍是 text/video/music/paint/pet/work/voice；「扩展」页随旧扩展系统退场（不留隐藏占位页）。
    //   参数中心不再占左侧导航；R4 起收进「更新与关于」底部。
    //   桌宠是本项目自己的桌面伙伴（P66），入口在「技能 → 桌宠」。
    const PLUGIN_NAME = "dsh-genzai-sim-agi";
    const NAV = [
      { group: "总控制台", hint: "先看状态，再决定开哪个板块", items: [
        ["overview", "开关", "⏻"],
        ["diag", "诊断", "✚"],
      ] },
      { group: "角色之家", hint: "ta 是谁、在想什么、会什么、记得什么", items: [
        ["characters", "角色卡", "☺"],
        ["inner", "内心活动", "◎"],
        ["skills", "技巧", "✎"],
        ["memory", "记忆", "◈"],
      ] },
      { group: "平台", hint: "QQ、微信和 B站 的接入与边界", items: [
        ["qq", "QQ", "◍"],
        // P73-S7：第六个子系统「微信」——顺序跟 catalog（主循环/QQ/微信/B站/工作/画画），图标随 catalog ✉。
        ["wechat", "微信", "✉"],
        ["bili", "B站", "▶"],
      ] },
      { group: "技能", hint: "文字、观影、听音、画画、发声、桌宠、工作", items: [
        // P60-R11：文字/观影/听音三项从 05b 能力目录派生（只改显示名/文案，内部 id 与顺序不变）。
        ...capabilityNavItems(),
        ["paint", "画画", "✎"],
        // P66：本项目自己的桌面伙伴，排在画画后面（不是第六子系统）。
        ["pet", "桌宠", "◉"],
        ["work", "工作", "⚒"],
        ["voice", "发声", "◔"],
      ] },
      { group: "系统", hint: "安全、额度与版本更新", items: [
        ["security", "安全与隐私", "◈"],
        ["same-account", "同类保护", "⚑"],
        ["mobile", "手机端", "▤"],
        ["tools", "工具", "⚙"],
        ["tokens", "用量与额度", "¥"],
        ["about", "更新与关于", "ⓘ"],
      ] },
    ];
    const PAGES = {
      overview: { title: "开关", desc: "先勾选要拉起的板块，再看关键参数。" },
      diag: { title: "诊断", desc: "体检、日志和需要你处理的事，都在这页。" },
      characters: { title: "角色卡", desc: "ta 是谁：六维自我描述；真正的区别在记忆。" },
      inner: { title: "内心活动", desc: "规划、情绪、情感、心念；心念只有 ta 能写。", help: "进提示词的只有：进行中规划里最重要的 3 条、置顶心念前 2 条、情绪一行（内容没变就不重发）；其余规划、历史、情感、心念流水只在页面。趋势图只给你看。" },
      skills: { title: "技巧", desc: "ta 从经历里总结的做事经验：什么时候用哪项能力、做成过的步骤怎么复用。" },
      memory: { title: "记忆", desc: "瞬时、短时、长时、关键四层，四种看法。" },
      qq: { title: "QQ", desc: "统一开关、状态卡、三名单、通道与唤醒；改完保存生效。" },
      wechat: { title: "微信", desc: "小助手、账号与桥接收发；三名单、群聊、发送、朋友圈、语音与诊断。" },
      bili: { title: "B站", desc: "登录、状态卡、三名单、作息、待审、分享与观看历史。" },
      // P60-R11：文字/观影/听音的标题/描述从 05b 能力目录派生（P76-S8 更新为拍板显示名与职责文案）。
      ...capabilityPageMetas(),
      paint: { title: "画画", desc: "生成图片和视频：本机、DSH、云端备选都在这里选，成品进同一个作品库；音乐生成归发声。" },
      pet: { title: "桌宠", desc: "陪在桌面；你授权后，操作还没专门适配的软件。" },
      work: { title: "工作", desc: "处理文件、表格、命令和复杂任务，只做你批准的事。" },
      voice: { title: "发声", desc: "说话、唱歌、歌曲、配音、输出音频；只交给你或作品，不会自动发送。" },
      security: { title: "安全与隐私", desc: "本体有没有被改、外网和权限有没有漏。" },
      "same-account": { title: "同类保护", desc: "QQ / 微信 / B站：同类账号扎堆时少凑热闹；上方选平台看状态，下方改该平台参数、查最近触发。" },
      mobile: { title: "手机端", desc: "ta 的房间：开门/设备/安全检查/大白话说明；技术参数收进底部折叠。" },
      tools: { title: "工具", desc: "先选系统与场景，查看模型最终会拿到哪些工具定义、其余为何被隐藏；开关与生效时机在下方。" },
      tokens: { title: "用量与额度", desc: "六个系统各一张卡；填 0 或留空都算不限，不是关闭。" },
    about: { title: "更新与关于", desc: "版本更新、项目与许可、更新记录、外观与高级参数。" },
    };

    // 页面级错误边界：某个页面的渲染异常不能把整个控制台拖白。
    // 纯函数：把一张卡的草稿改动并进整份额度草稿。
    // prev 不是对象（旧状态/被误写成字符串）时用服务器 base 兜底，避免「输一个字就空白」。
    function mergeLimitDraft(prev, scope, pair, base) {
      const serverLimits = base && typeof base === "object" && !Array.isArray(base) ? base : {};
      const current = prev && typeof prev === "object" && !Array.isArray(prev) ? prev : serverLimits;
      return { ...current, [scope]: { ...(current?.[scope] ?? {}), ...(pair ?? {}) } };
    }

    class PageErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }
      static getDerivedStateFromError(error) { return { error }; }
      componentDidCatch(error) { try { console.error("[genzai] page render failed", error); } catch {} }
      render() {
        if (!this.state.error) return this.props.children;
        return h("div", { className: "qbw-card qbw-page-error" },
          h("h4", null, "这一页出错了"),
          h("div", { className: "qbw-hint" }, String(this.state.error?.message || this.state.error || "未知渲染错误")),
          h(Btn, { kind: "qbw-btn2", onClick: () => this.setState({ error: null }) }, "重试"));
      }
    }

    function QQBIliWhaleSection() {
      useStyleOnce();
      const [tab, setTab] = useState("overview");
    const [pageDirty, setPageDirty] = useState(false);
    // 诊断「去改设置」用：跳到「更新与关于」并打开参数中心、带上搜索词。
    const [aboutIntent, setAboutIntent] = useState(null);
    const navigate = async (next, intent = null) => {
      // 兼容旧深链：advanced 不再有独立页，统一落到 About 的参数折叠。
      if (next === "advanced") { next = "about"; intent = { openParams: true, ...(intent ?? {}) }; }
      // P76-S8：旧扩展页已移除——旧深链/旧按钮指向 extensions 时落到默认可用的「开关」页，不渲染隐藏占位页。
      if (next === "extensions") next = "overview";
      if (next && !PAGES[next]) next = "overview";
      if (!next) return;
      if (next === tab) { if (next === "about" && intent) setAboutIntent(intent); return; }
      if (pageDirty && !(await askConfirm({
        title: "离开当前页？",
        message: "当前页有未保存的改动，离开后这些改动会丢掉。",
        confirmText: "离开",
        cancelText: "留在本页",
        danger: true,
      }))) return;
      setPageDirty(false);
      setTab(next);
      setAboutIntent(next === "about" ? intent : null);
    };
      const [overview, setOverview] = useState(null);
      const [processes, setProcesses] = useState(null);
      const [qq, setQq] = useState(null);
      // 加载时的配置版本戳：保存时回传，防止把别人刚改的配置整份覆盖（2026-10-29）
      const [configStamps, setConfigStamps] = useState(null);
      const [bili, setBili] = useState(null);
      const [unified, setUnified] = useState(null);
      const [saved, setSaved] = useState("");
      // 参数中心的默认值基线（GET /config/defaults）：只用于显示「默认：X」与「恢复默认」。
      // 拿不到就降级为空对象——参数中心仍可用，只是不显示默认值。
      const [defaults, setDefaults] = useState(null);
      const [busy, setBusy] = useState("");
      // 关闭温柔模式时用户选择“同时丢弃上下文”：保存时一并重置 QQ 会话，并自动重启桥接。
      const [adminDiscardContext, setAdminDiscardContext] = useState(false);
      // P77-S3：下栏常驻消息台。原先一闪而过的 toastText 与 body 顶部的 err/warnings/notes 全部收进 messages；
      // 只有 messages 一个状态，不再另存第二份提示（旧的 err/warnings/notes 已删）。
      const [messages, setMessages] = useState([]);
      const [refreshing, setRefreshing] = useState(false);
      // P77-S9：B站 名单保存被后端 400 BILI_LIST_ADMIN_BLACKLISTED 拒绝时，把 code/hint/conflicts 传回 B站 名单卡内显示。
      const [biliAccessError, setBiliAccessError] = useState(null);
      // 读函数用 ref 取最新值，避免 loadBootstrap 等稳定回调的闭包里拿到旧草稿/旧 busy。
      const dirtyRef = useRef(false);
      const pageDirtyRef = useRef(false);
      const busyRef = useRef("");
      const refreshingRef = useRef(false);
      // 存进消息动作里的回调（重试/去处理）必须走最新渲染的处理器，不能抓住旧 tab / 旧草稿。
      const handlersRef = useRef({});
      // 记忆卡容量弹窗已随旧记忆卡退役，V2 只在「记忆」页看四层统计。
      // 每日 token 额度：budget 是服务端快照（用量/比例/提醒），limitDraft 是本地可编辑额度。
      // 轮询只更新 budget，不覆盖用户正在改的 limitDraft；只有 draft 和上次保存值一致时才同步。
      const [budget, setBudget] = useState(null);
      const [limitDraft, setLimitDraft] = useState(null);
      const [tokenAlert, setTokenAlert] = useState(null);
      const [tokenAlerted, setTokenAlerted] = useState(null);
      const [history, setHistory] = useState(null);
      const [historyDays, setHistoryDays] = useState(30);
      const [historyBusy, setHistoryBusy] = useState(false);
      // P63-R8：周报的独立 90 天窗口（本月 + 同口径上期）；与历史卡的 7/30/90 互不影响。
      const [reportHistory, setReportHistory] = useState(null);
      const [savingScope, setSavingScope] = useState("");
      // P12-R4：分系统 key 状态（只有「已配置/来源/上次测试摘要」，不含值）。
      const [keys, setKeys] = useState(null);
      const [keysBusy, setKeysBusy] = useState("");
      const [routesBusy, setRoutesBusy] = useState(false);
      // P58-R14：/characters 清单兜底（旧宿主还没重启、/overview 里没有 fleet 时，顶栏胶囊也能列全部角色）。
      const [characterRegistry, setCharacterRegistry] = useState([]);
      // P60-R9：顶栏运行身份胶囊的 18px 头像（复用现有 /character-profile?all=1，不新增接口）。
      const [identityProfiles, setIdentityProfiles] = useState([]);
      const budgetRef = useRef(null);
      // 内容区滚动容器。切功能栏时把滚动位置归零，避免「新页面一进来停在上一页的半截」。
      const bodyRef = useRef(null);
      useLayoutEffect(() => {
        if (bodyRef.current) bodyRef.current.scrollTop = 0;
      }, [tab]);
      // P64-R2：页面标题只在顶栏出现一次。页面阶段的重复分类标题先由这里隐藏（过渡守卫）；
      // 页面阶段删掉源节点后，这段就是 no-op。用 MutationObserver 覆盖异步数据渲染后的节点。
      useEffect(() => {
        const host = bodyRef.current;
        if (!host) return undefined;
        const title = String(PAGES[tab]?.title || "").trim();
        if (!title) return undefined;
        const hideDuplicateTitle = () => {
          for (const node of host.querySelectorAll(".qbw-page .qbw-category-title")) {
            if (String(node.textContent || "").trim() !== title) continue;
            node.setAttribute("data-page-title-duplicate", "1");
            node.style.display = "none";
          }
        };
        hideDuplicateTitle();
        // 不直接写 MutationObserver：client-scope 门禁把它当未声明标识符；从 window 取，Node 渲染时为空。
        const Observer = typeof window !== "undefined" ? window.MutationObserver : null;
        if (typeof Observer !== "function") return undefined;
        const observer = new Observer(hideDuplicateTitle);
        observer.observe(host, { childList: true, subtree: true });
        return () => observer.disconnect();
      }, [tab]);

      // ── P77-S3 消息台：唯一提示通道 ─────────────────────────────────────────
      // notify(旧签名 message[, options])：旧调用传 ✓/✗/⚠ 开头的字符串照样分级；新调用可带
      // { level, detail, hint, actions, source, clears }。错误/警告不会 4 秒消失，也不会被条数上限挤掉。
      const clearSource = (source) => { if (source) setMessages((prev) => clearConsoleSource(prev, source)); };
      const showNotice = (level, text, options = {}) => {
        const clean = String(text ?? "").trim();
        if (!clean) return;
        setMessages((prev) => mergeConsoleMessage(prev, makeConsoleMessage(level, clean, options)));
      };
      const showNoticeRef = useRef(showNotice);
      showNoticeRef.current = showNotice;
      const clearSourceRef = useRef(clearSource);
      clearSourceRef.current = clearSource;
      const notify = (message, options) => {
        const cls = classifyShellNotice(message, options);
        if (!cls) return;
        const opts = options && typeof options === "object" ? options : {};
        showNotice(cls.level, cls.text, opts);
      };
      // 让深层组件（如泛用 Field 的「浏览…」）也能把提示送进消息台，而不是静默失败。
      useEffect(() => { window.__genzaiToast = notify; return () => { delete window.__genzaiToast; }; }, []);
      const dismissMessage = (id) => setMessages((prev) => prev.filter((m) => m.id !== id));
      const clearMessages = () => setMessages([]);
      const applyBudget = (r, options = {}) => {
        const previousLimits = budgetRef.current?.limits;
        budgetRef.current = r;
        setBudget(r);
        setTokenAlerted(r.alertedToday ?? null);
        if (r.alert) setTokenAlert(r.alert);
        setLimitDraft((prev) => {
          // 只有用户明确确认过的全局刷新（discardDrafts）才覆盖正在改的额度草稿。
          if (options.discardDrafts === true || !prev) return r.limits;
          const dirtyNow = JSON.stringify(prev) !== JSON.stringify(previousLimits);
          return dirtyNow ? prev : r.limits;
        });
      };
      const loadBudget = useCallback(async () => {
        try {
          applyBudget(await api("/token-budget"));
          clearSourceRef.current?.("load:budget");
        } catch (e) {
          showNoticeRef.current?.("error", `读取额度用量失败：${e.message}`, {
            source: "load:budget",
            detail: e.hint || (e.code ? `错误码：${e.code}` : ""),
            hint: "额度页与今日用量暂时不是最新；未保存的额度草稿没有被覆盖，可点「重试」重新读取。",
            actions: [{ label: "重试", kind: "is-primary", onClick: () => { void handlersRef.current.loadBudget?.(); } }],
          });
        }
      }, []);
      // P36-R4：首屏先出本地账本；官方余额在后台取，pending 结束后自动补一次。
      const officialPendingRef = useRef(false);
      useEffect(() => {
        if (!budget?.official?.pending || officialPendingRef.current) return undefined;
        officialPendingRef.current = true;
        const timer = setTimeout(() => {
          officialPendingRef.current = false;
          void loadBudget();
        }, 2500);
        return () => clearTimeout(timer);
      }, [budget?.official?.pending, loadBudget]);
      const loadOverview = useCallback(async () => {
        try {
          const r = await api("/overview");
          setOverview(r);
          clearSourceRef.current?.("load:overview");
        } catch (e) {
          showNoticeRef.current?.("error", `读取状态失败：${e.message}`, {
            source: "load:overview",
            detail: e.hint || (e.code ? `错误码：${e.code}` : ""),
            hint: "顶栏与状态卡可能不是最新；你的配置草稿没有被覆盖，可点「重试」重新读取。",
            actions: [{ label: "重试", onClick: () => { void handlersRef.current.loadOverview?.(); } }],
          });
        }
      }, []);
      // P12-R3：历史只读；切天数/进页面时拉一次，额度页开着时跟 30 秒轮询一起刷新。
      const loadHistory = useCallback(async (days = 30) => {
        const want = Math.max(1, Math.min(90, Number(days) || 30));
        setHistoryBusy(true);
        try {
          setHistory(await api(`/token-budget-history?days=${want}`));
          clearSourceRef.current?.("load:history");
        } catch (e) {
          setHistory(null);
          showNoticeRef.current?.("error", `读取用量历史失败：${e.message}`, {
            source: "load:history",
            detail: e.hint || (e.code ? `错误码：${e.code}` : ""),
            hint: "用量历史只是只读参考，不影响已保存的额度；可点「重试」重新读取。",
            actions: [{ label: "重试", onClick: () => { void handlersRef.current.loadHistory?.(days); } }],
          });
        }
        finally { setHistoryBusy(false); }
      }, []);
      // P63-R8：周报要「本月 + 同口径上期」，最多约 60 天；用现有 /token-budget-history 拉一次 90 天。
      // 不新增接口；读失败不弹错（历史卡照常工作），卡片自己显示「数据还没读到」。
      const loadReportHistory = useCallback(async () => {
        try { setReportHistory(await api("/token-budget-history?days=90")); }
        // 失败也要离开「读取中」：卡片显示「周报暂时不可用；完全重启 DSH 后再试」，不是一直转。
        catch { setReportHistory({ reports: null }); }
      }, []);
      // key 状态读取失败不算致命（例如旧后端还没重启加载到 /token-keys）。
      const loadKeys = useCallback(async () => {
        try { setKeys(await api("/token-keys")); }
        catch { setKeys(null); }
      }, []);
      const applyConfigSnapshot = (r) => {
        setQq(r.qq ?? {});
        setBili(r.bili ?? {});
        setUnified(r.unified ?? {});
        setConfigStamps(r.stamps ?? null);
        setSaved(JSON.stringify({ qq: r.qq ?? {}, bili: r.bili ?? {}, unified: r.unified ?? {} }));
      };
      // P36-R4：首屏只发一个 /bootstrap（四块一起回）；`refresh=1` 用于页内刷新/全局 LOGO 刷新。
      // P77-S3：页内刷新（reload 属性）不丢草稿——只有在没有未保存改动（全局 dirty / 页内 pageDirty 都为 false）
      // 或调用方明确 discardDrafts（LOGO 已确认）时才应用服务器配置快照；否则只更新 overview/进程/额度。
      // 返回 { ok, configApplied, partial }：全局刷新只有在 configApplied 时才收尾本地草稿状态。
      const loadBootstrap = useCallback(async (force = false, options = {}) => {
        const opts = options && typeof options === "object" ? options : {};
        const discard = opts.discardDrafts === true;
        let configApplied = false;
        try {
          const r = await api(`/bootstrap${force ? "?refresh=1" : ""}`);
          if (r.overview) setOverview(r.overview);
          if (r.processes) setProcesses(r.processes);
          if (r.budget) applyBudget(r.budget, { discardDrafts: discard });
          const mayApplyConfig = Boolean(r.config) && (discard || (!dirtyRef.current && !pageDirtyRef.current));
          if (mayApplyConfig) { applyConfigSnapshot(r.config); configApplied = true; }
          if (mayApplyConfig) setBiliAccessError(null);
          // 默认值只加载一次；失败不阻断配置页（参数中心退化为「不显示默认值」）。
          api("/config/defaults").then((d) => setDefaults(d ?? null)).catch(() => {});
          // P58-R14：名册兜底（/bootstrap 的 overview.fleet 要 R13 宿主重启后才有）。
          api("/characters")
            .then((c) => setCharacterRegistry(Array.isArray(c?.characters) ? c.characters : []))
            .catch(() => {});
          // P60-R9：顶栏胶囊的头像 URL（复用角色对外资料接口）；读不到就回退名字首字，不弹错。
          api("/character-profile?all=1")
            .then((p) => setIdentityProfiles(Array.isArray(p?.characters) ? p.characters : []))
            .catch(() => {});
          const problems = [];
          const problemDetails = [];
          if (!r.config) { problems.push("配置"); problemDetails.push("配置：服务返回里没有配置数据"); }
          if (Array.isArray(r.errors)) {
            for (const item of r.errors) {
              const section = String(item?.section || item || "部分数据");
              if (!problems.includes(section)) problems.push(section);
              problemDetails.push(`${section}${item?.error ? `：${item.error}` : ""}`);
            }
          }
          if (problems.length) {
            showNoticeRef.current?.("error", `部分状态没读到：${problems.join(" / ")}`, {
              source: "load:bootstrap",
              detail: problemDetails.join("\n"),
              hint: dirtyRef.current || pageDirtyRef.current ? "你的未保存草稿没有被覆盖；可点「重试」再读一次。" : "可点「重试」再读一次。",
              actions: [{ label: "重试", kind: "is-primary", onClick: () => { void handlersRef.current.loadBootstrap?.(true, {}); } }],
            });
          } else {
            clearSourceRef.current?.("load:bootstrap");
            if (discard) {
              // 全局刷新已确认丢弃草稿：保存失败/额度保存失败/撤销提示这些和旧草稿绑定的消息一并收尾。
              clearSourceRef.current?.("save");
              clearSourceRef.current?.("limit");
              clearSourceRef.current?.("draft");
            }
            if (opts.announce === true) {
              showNoticeRef.current?.("ok", "已重新读取配置与状态", {
                source: "session:refresh", clears: true,
                detail: "已向服务请求最新的配置、状态、进程与额度；颜色/主题等外观设置不受影响。",
              });
            }
          }
          return { ok: true, configApplied, partial: problems.length > 0 };
        } catch (e) {
          showNoticeRef.current?.("error", `读取状态失败：${e.message}`, {
            source: "load:bootstrap",
            detail: [e.code ? `错误码：${e.code}` : "", e.hint || ""].filter(Boolean).join("\n"),
            hint: dirtyRef.current || pageDirtyRef.current ? "你的未保存草稿没有被覆盖；检查 DSH 是否仍在运行后重试。" : "检查 DSH 是否仍在运行后重试。",
            actions: [{ label: "重试", kind: "is-primary", onClick: () => { void handlersRef.current.loadBootstrap?.(true, {}); } }],
          });
          return { ok: false, configApplied: false, partial: true };
        }
      }, []);
      useEffect(() => { void loadBootstrap(); }, [loadBootstrap]);

      // 额度页开着时每 30 秒对一次用量；80% 提醒由服务端保证「每天只给第一次」。
      // 历史只在额度页开着时跟刷，别把无关页面也拖进轮询。
      useEffect(() => {
        const timer = setInterval(() => {
          void loadBudget();
          if (tab === "tokens") void loadHistory(historyDays);
        }, 30_000);
        return () => clearInterval(timer);
      }, [loadBudget, loadHistory, tab, historyDays]);
      useEffect(() => {
        if (tab === "tokens") { void loadHistory(historyDays); void loadKeys(); }
      }, [tab, historyDays, loadHistory, loadKeys]);
      // 周报只在进入用量页时拉一次 90 天；切历史卡的 7/30/90 不重拉（页签切换只切数据）。
      useEffect(() => {
        if (tab === "tokens") void loadReportHistory();
      }, [tab, loadReportHistory]);

      // 分系统 key：set / clear / test / mode；失败抛出去让卡片显示红字。
      const keyAction = async (action, system, payload = {}) => {
        setKeysBusy(system || "");
        const source = `key:${action}:${system || "all"}`;
        try {
          const r = await api("/token-keys", { method: "POST", body: { action, system, ...payload } });
          await loadKeys();
          if (action === "set") showNotice("ok", "旧分系统 key 已保存（只写不读；仅留作清理/余额查询）", { source, clears: true });
          else if (action === "clear") showNotice("ok", "已清除 key", { source, clears: true });
          else if (action === "mode") showNotice("info", "该功能已退役：调用统一走 deepseek-official", { source, clears: true });
          return r;
        } catch (e) {
          showNotice("error", `密钥操作失败：${e.message}`, {
            source, detail: e.hint || (e.code ? `错误码：${e.code}` : ""),
            hint: "密钥设置没有写入；请确认后再试，卡片里也会保留错误位置。",
          });
          throw e;
        } finally {
          setKeysBusy("");
        }
      };
      const applyTokenRoutes = async () => {
        setRoutesBusy(true);
        const source = "token:routes";
        try {
          const r = await api("/token-keys", { method: "POST", body: { action: "apply-routes" } });
          await loadKeys();
          showNotice("info", "该功能已退役：DeepSeek 已统一走 deepseek-official，不再写入分系统路由", { source, clears: true });
          return r;
        } catch (e) {
          showNotice("error", `保存路由设置失败：${e.message}`, {
            source, detail: e.hint || (e.code ? `错误码：${e.code}` : ""),
            hint: "没有写入任何路由改动；可稍后重试。",
          });
          throw e;
        } finally {
          setRoutesBusy(false);
        }
      };

      // 每张卡只提交自己那一格：其他卡没保存的草稿留在本地，不被这次保存覆盖。
      const saveLimitScope = async (scope) => {
        const base = budgetRef.current?.limits ?? {};
        const draft = limitDraft && typeof limitDraft === "object" && !Array.isArray(limitDraft) ? limitDraft : base;
        const pair = draft?.[scope] ?? base?.[scope] ?? { cny: null, tokens: null };
        // 总额已从 TOKEN_SCOPES 拆到 hero（TOTAL_SCOPE），保存提示要用合并后的清单找中文标题。
        const title = ALL_TOKEN_SCOPES.find((item) => item.id === scope)?.title ?? scope;
        const source = `limit:${scope}`;
        setSavingScope(scope);
        try {
          const r = await api("/token-budget", { method: "POST", body: { limits: { ...base, [scope]: pair } } });
          applyBudget(r);
          setLimitDraft((prev) => {
            const current = prev && typeof prev === "object" && !Array.isArray(prev) ? prev : base;
            const merged = { ...(r.limits ?? {}) };
            for (const key of Object.keys(r.limits ?? {})) {
              if (key === scope) continue;
              if (JSON.stringify(current?.[key]) !== JSON.stringify(base?.[key])) merged[key] = current[key];
            }
            return merged;
          });
          showNotice("ok", `已保存「${title}」额度`, {
            source, clears: true,
            detail: "这张卡的额度已写入并立即生效；其他卡还没保存的额度草稿保持原样。",
          });
        } catch (e) {
          showNotice("error", `保存「${title}」额度失败：${e.message}`, {
            source,
            detail: [e.code ? `错误码：${e.code}` : "", e.hint || ""].filter(Boolean).join("\n"),
            hint: "这张卡的输入仍保留在浏览器里，没有丢；修正后可以重试。",
            actions: [{ label: "重试保存", kind: "is-primary", onClick: () => { void handlersRef.current.saveLimitScope?.(scope); } }],
          });
        } finally {
          setSavingScope("");
        }
      };

      const setQqPath = (path, value) => setQq((c) => { const next = clone(c ?? {}); setPath(next, path, value); return next; });
      const setBiliPath = (path, value) => setBili((c) => { const next = clone(c ?? {}); setPath(next, path, value); return next; });
      const setUnifiedPath = (path, value) => setUnified((c) => { const next = clone(c ?? {}); setPath(next, path, value); return next; });
      // 管理员卡片：QQ 和 B站 两个标签页改的是同一个 unified.admin。
      const setAdmin = (next) => setUnifiedPath(["admin"], next);
      const limitDraftValid = Boolean(limitDraft && typeof limitDraft === "object" && !Array.isArray(limitDraft));
      const budgetDirty = Boolean(limitDraftValid && budget && JSON.stringify(limitDraft) !== JSON.stringify(budget.limits));
      const dirty = qq && bili && unified && (JSON.stringify({ qq, bili, unified }) !== saved || budgetDirty);
      // 供稳定回调（loadBootstrap/loadOverview/loadBudget…）读取最新草稿状态：不能因消息台刷新而丢草稿。
      dirtyRef.current = Boolean(dirty);
      pageDirtyRef.current = Boolean(pageDirty);
      busyRef.current = busy;

      // biliToQq 开关在 MemoryTab 里通过 unified.__biliToQqToggle 过渡；这里在保存前把它落到 QQ 配置。
      const normalizedQq = useMemo(() => {
        if (!qq) return qq;
        const next = clone(qq);
        const toggle = unified?.__biliToQqToggle;
        if (typeof toggle === "boolean") {
          next.biliBridge = next.biliBridge ?? {};
          next.biliBridge.enabled = true;
          next.biliBridge.memory = { ...(next.biliBridge.memory ?? {}), enabled: toggle };
        }
        return next;
      }, [qq, unified]);
      const normalizedUnified = useMemo(() => {
        if (!unified) return unified;
        const next = clone(unified);
        delete next.__biliToQqToggle;
        return next;
      }, [unified]);

      const save = async (restartBridge = false) => {
        if (busyRef.current === "save") return;
        setBusy("save");
        const resetSessions = adminDiscardContext;
        const shouldRestart = restartBridge || resetSessions;
        const budgetDirtyNow = budgetDirty;
        let budgetSaved = false;
        try {
          if (budgetDirtyNow && limitDraft) {
            const b = await api("/token-budget", { method: "POST", body: { limits: limitDraft } });
            applyBudget(b);
            setLimitDraft(b.limits);
            budgetSaved = true;
          }
          let r;
          try {
            r = await api("/config", { method: "POST", body: { qq: normalizedQq, bili, unified: normalizedUnified, restartBridge: shouldRestart, resetSessions, baseStamp: configStamps } });
          } catch (e) {
            // 409：配置在加载后被别处改过。不要盲目覆盖，也不自动套用 stamps / 不提供「再保存一次」。
            if (/CONFIG_STALE|已被别处修改/.test(String(e.message))) {
              showNotice("error", "保存被拒绝：配置在加载后被别处改过", {
                source: "save",
                detail: `原因：${e.message}${e.hint ? `\n服务端提示：${e.hint}` : ""}${budgetSaved ? "\n注意：token 额度已先一步保存，配置部分没有写入。" : ""}`,
                hint: "你的草稿没有被覆盖。请点左侧项目标志刷新配置（会先确认，刷新会丢弃当前草稿）；只想重读某一页/某张卡的配置，可用那一页自己的「重新读取」。之后再改、再保存。",
                actions: [{ label: "刷新配置…", kind: "is-primary", onClick: () => { void handlersRef.current.refreshGlobal?.(); } }],
              });
              return;
            }
            throw e;
          }
          setBiliAccessError(null);
          if (r.qq) setQq(r.qq);
          if (r.bili) setBili(r.bili);
          if (r.unified) setUnified(r.unified);
          // 保存成功后同步版本戳；否则下一次保存会拿旧戳，被自己的第一次写盘判成 CONFIG_STALE。
          if (r.stamps) setConfigStamps(r.stamps);
          const nextSaved = JSON.stringify({ qq: r.qq ?? normalizedQq, bili: r.bili ?? bili, unified: r.unified ?? normalizedUnified });
          setSaved(nextSaved);
          if (resetSessions) setAdminDiscardContext(false);
          const resetDone = r.sessionsReset === true || r.biliSessionsReset === true;
          const nextWarnings = Array.isArray(r.warnings) ? r.warnings : [];
          const nextNotes = Array.isArray(r.notes) ? r.notes : [];
          const bridgeFailed = Boolean(r.bridge && r.bridge.ok === false);
          // 用新结果整体收尾上一次保存相关的消息（旧错误/旧警告不再驻留）；保存成功也不会静默刷新掉别的来源的错误。
          clearSource("save");
          const parts = ["已保存"];
          if (budgetDirtyNow && budgetSaved) parts.push("（token 额度即时生效）");
          if (resetSessions) parts.push(resetDone ? "，已重置相关会话上下文" : "，没有可重置的在线会话");
          if (r.bridge) {
            if (r.bridge.skipped === "not-running") parts.push("，桥接未运行（本次不会顺带启动）");
            else if (r.bridge.ok) parts.push("，桥接已重启");
          }
          showNotice("ok", parts.join(""), {
            source: "save:ok",
            detail: shouldRestart ? "已按「保存并生效」写入配置。" : "已写入配置（仅保存，没有重启桥接）。",
          });
          if (bridgeFailed) {
            showNotice("error", "配置已保存，但桥接重启失败", {
              source: "save:bridge",
              detail: `原因：${r.bridge.error || r.bridge.message || "未知错误"}`,
              hint: "配置已写入，但 QQ/微信等侧还没按新配置运行。去「开关」页可以查看桥接状态并手动启动。",
              actions: [{ label: "去开关页", onClick: () => { void handlersRef.current.navigate?.("overview"); } }],
            });
          }
          // 每条 warning/note 用独立子来源（save:warn:0、save:note:0…）：同来源同级只留最新一条的规则
          // 才不会把同一批里的多条提示互相顶掉；下一次保存/全局刷新用 clearSource("save") 统一下线。
          nextWarnings.forEach((warning, index) => {
            const warningText = String(warning ?? "").trim();
            if (!warningText) return;
            if (bridgeFailed && /^桥接重启失败/.test(warningText)) return;
            showNotice("warn", warningText, {
              source: `save:warn:${index}`,
              detail: "保存配置后服务端返回的提示；配置已写入，请按提示确认相关功能。",
            });
          });
          nextNotes.forEach((note, index) => {
            const noteText = String(note ?? "").trim();
            if (noteText) showNotice("info", noteText, { source: `save:note:${index}` });
          });
          await loadOverview();
        } catch (e) {
          const accessConflict = Boolean(e && e.code === "BILI_LIST_ADMIN_BLACKLISTED");
          // 之前成功保存留下的「已保存」在本次失败后不再是当前状态：先下线，避免与失败提示同时显示造成假成功。
          clearSource("save:ok");
          if (accessConflict) {
            const data = e.data && typeof e.data === "object" ? e.data : {};
            setBiliAccessError({
              code: "BILI_LIST_ADMIN_BLACKLISTED",
              error: String(e.message || data.error || "不能把管理员/主人加入黑名单"),
              hint: String(e.hint || data.hint || ""),
              conflicts: Array.isArray(data.conflicts) ? data.conflicts.map(String) : [],
              at: Date.now(),
            });
          }
          const retrySave = { label: "重试保存", onClick: () => { void handlersRef.current.save?.(restartBridge); } };
          showNotice("error", `保存失败：${e.message}`, {
            source: "save",
            detail: [budgetSaved ? "token 额度已保存；配置尚未写入。" : "", e.code ? `错误码：${e.code}` : "", e.hint || ""].filter(Boolean).join("\n"),
            hint: accessConflict
              ? "改动仍在浏览器里，没有丢；错误与冲突 MID 已显示在「B站 → 三名单 → 黑名单」卡内。移除冲突项后再保存。"
              : "改动仍在浏览器里，没有丢；修正后可以重试。",
            actions: accessConflict
              ? [{ label: "去 B站 名单", kind: "is-primary", onClick: () => { void handlersRef.current.navigate?.("bili"); } }, retrySave]
              : [Object.assign({ kind: "is-primary" }, retrySave)],
          });
        } finally { setBusy(""); }
      };
      // 页内语义刷新（旧 props.reload / reloadLight）：只刷开关页数据/进程/额度；有草稿时不应用服务器配置快照。
      const refreshStatus = useCallback(async () => { await loadBootstrap(true); }, [loadBootstrap]);
      const reload = refreshStatus;
      const reloadLight = refreshStatus;
      // 唯一全局刷新（左侧项目标志）：有未保存草稿先居中确认；取消什么都不做；确认才重读并丢弃草稿。
      const refreshGlobal = async (options = {}) => {
        if (refreshingRef.current) return false;
        if (busyRef.current === "save") return false;
        const opts2 = options && typeof options === "object" ? options : {};
        const globalDraft = Boolean(dirtyRef.current);
        const localDraft = Boolean(pageDirtyRef.current);
        if ((globalDraft || localDraft) && opts2.skipConfirm !== true) {
          const confirmed = await askConfirm({
            title: "刷新配置并重新读取？",
            message: globalDraft
              ? "当前有未保存的改动，刷新会丢弃这些改动（包括额度草稿和还没提交的输入）。"
              : "当前页还有未保存的输入；刷新会重新读取配置和状态。",
            hint: "取消：保留当前草稿，什么都不做。确认：从磁盘重新读取配置、状态、进程与额度。",
            confirmText: globalDraft ? "丢弃改动并刷新" : "继续刷新",
            cancelText: "取消",
            danger: true,
          });
          if (!confirmed) return false;
        }
        refreshingRef.current = true;
        setRefreshing(true);
        try {
          const result = await loadBootstrap(true, { discardDrafts: true, announce: true });
          if (result && result.configApplied) setAdminDiscardContext(false);
          return Boolean(result && result.configApplied);
        } finally {
          refreshingRef.current = false;
          setRefreshing(false);
        }
      };
      const reset = () => {
        if (!saved) return;
        const snap = JSON.parse(saved);
        setQq(clone(snap.qq));
        setBili(clone(snap.bili));
        setUnified(clone(snap.unified));
        setAdminDiscardContext(false);
        setBiliAccessError(null);
        // 恢复上次保存快照（含额度草稿）：额度以最近一次服务端快照 budgetRef.current.limits 为准。
        if (budgetRef.current?.limits) setLimitDraft(clone(budgetRef.current.limits));
        clearSource("save"); clearSource("limit"); clearSource("draft");
        showNotice("ok", "已撤销未保存的改动", {
          source: "draft",
          detail: "已恢复到上次保存的配置快照（含额度草稿）；页内自己的草稿请用该页的撤销/重新读取。",
        });
      };
      // 消息动作（重试/去处理/刷新配置）与页内刷新按钮走这里持有的最新处理器，避免闭包停留在旧草稿/旧页面。
      handlersRef.current = {
        navigate, save, reset, refreshGlobal, refreshStatus, loadBootstrap, loadOverview, loadBudget, loadHistory,
        saveLimitScope, keyAction, applyTokenRoutes,
      };

      // P77-S10：原创 LOGO「星汐鲸」——圆润小鲸把想说的话吹成一颗四角星；白色单色 glyph 直接画在品牌蓝按钮上。
      // 源母版 plugins/dsh-genzai-sim-agi/brand/genzai-mark.svg（build-brand.mjs 生成）；眼/笑用 mask 真镂空，透出按钮底色。
      const BRAND_GLYPH_INK = "#fff";
      const BRAND_GLYPH_CUT = "#000";
      const brandGlyph = h("svg", {
        className: "qbw-brand-glyph",
        viewBox: "52 62 468 376",
        width: 24,
        height: 24,
        "aria-hidden": "true",
        focusable: "false",
      },
        h("defs", null,
          h("mask", { id: "qbw-brand-glyph-cut", maskUnits: "userSpaceOnUse", x: 0, y: 0, width: 512, height: 512 },
            h("rect", { width: 512, height: 512, fill: BRAND_GLYPH_CUT }),
            h("g", { transform: "translate(-10 0)" },
              h("g", { fill: BRAND_GLYPH_INK },
                h("ellipse", { cx: 232, cy: 306, rx: 137, ry: 93, transform: "rotate(-7 232 306)" }),
                h("path", { d: "M342 306 C 380 304 402 274 402 214", fill: "none", stroke: BRAND_GLYPH_INK, strokeWidth: 58, strokeLinecap: "round" }),
                h("path", { d: "M402 220 C 376 214 350 194 340 158 C 336 146 346 138 357 143 C 384 155 402 174 411 196 Z" }),
                h("path", { d: "M402 220 C 420 198 446 178 478 166 C 490 162 496 174 487 184 C 470 202 440 218 410 226 Z" }),
                h("path", { d: "M206 94.52C212.637 126.045 215.955 129.363 247.48 136C215.955 142.637 212.637 145.955 206 177.48C199.363 145.955 196.045 142.637 164.52 136C196.045 129.363 199.363 126.045 206 94.52Z" }),
                h("circle", { cx: 300, cy: 112, r: 7.92 })),
              h("circle", { cx: 164, cy: 296, r: 15, fill: BRAND_GLYPH_CUT }),
              h("path", { d: "M121 326 Q 138 340 158 331", fill: "none", stroke: BRAND_GLYPH_CUT, strokeWidth: 11, strokeLinecap: "round" })))),
        h("rect", { width: 512, height: 512, fill: "currentColor", mask: "url(#qbw-brand-glyph-cut)" }));
      // P77-S3：左侧图形标记 = 唯一全局刷新按钮（原生 button，Enter/Space 原生触发）；S10 换新 LOGO 沿用同一热区/类/事件。
      // 加载中/加载失败也保留同一个入口：失败时消息台给出原因与「重试」，LOGO 同样可以重读。
      const brandButton = h("button", {
        type: "button",
        className: "qbw-brand-mark",
        "data-brand-refresh": "1",
        onClick: () => { void refreshGlobal(); },
        disabled: !!busy || refreshing,
        "aria-label": "重新读取配置并刷新",
        "aria-busy": refreshing ? "true" : undefined,
        title: refreshing
          ? "正在重新读取配置并刷新…"
          : dirty
            ? "重新读取配置并刷新（当前有未保存改动，会先确认）"
            : "重新读取配置并刷新",
      }, brandGlyph);
      const configMissing = !qq || !bili || !unified;
      if (configMissing) {
        const bootFailed = messages.some((m) => m.source === "load:bootstrap" && m.level === "error");
        return h("div", { className: "qbw-app qbw-v3" },
          h("aside", { className: "qbw-sidebar" },
            h("div", { className: "qbw-brand" },
              brandButton,
              h("div", { style: { minWidth: 0 } },
                h("div", { className: "qbw-brand-name" }, PLUGIN_NAME),
                h("div", { className: "qbw-brand-sub" }, refreshing ? "正在重新读取…" : "正在读取配置…")))),
          h("div", { className: "qbw-main" },
            h("div", { className: "qbw-body" },
              h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-2) 0" }, role: "status" },
                bootFailed
                  ? "配置还没有读到。请看下方消息台里的错误说明，点「重试」或再点左侧项目标志刷新。"
                  : refreshing ? "正在重新读取配置、状态与额度…" : "正在读取配置…")),
            h(MessageDesk, {
              messages, dirty: false, busy, bridgeRunning: false,
              onDismiss: dismissMessage, onClear: clearMessages,
              onUndo: reset, onSavePrimary: () => {}, onSaveOnly: () => {},
            })));
      }

      const bridge = overview?.bridge ?? {};
      const active = (id) => tab === id;
      // P58-R14：角色之家四页共用的「编辑对象」上下文（名册/当前/前台 + 只改读写对象的切换）。
      // 名册来自 /overview 的 subsystems.fleet；没读到就退回当前角色一个。
      const fleetView = overview?.subsystems?.fleet ?? null;
      const fleetRows = Array.isArray(fleetView?.characters) ? fleetView.characters : [];
      const registryRows = Array.isArray(characterRegistry) ? characterRegistry : [];
      const currentCharacterId = String(
        fleetView?.currentId
        || overview?.character?.id
        || registryRows.find((row) => row?.current === true)?.id
        || "",
      ).trim();
      const currentCharacterName = String(
        fleetRows.find((row) => String(row?.id ?? "") === currentCharacterId)?.name
        || overview?.character?.name
        || registryRows.find((row) => String(row?.id ?? "") === currentCharacterId)?.name
        || "",
      );
      const foregroundCharacterId = String(fleetView?.foregroundId || "").trim();
      // fleet 优先（带启用/前台/花费）；旧宿主没有 fleet 时用 /characters 清单补齐名字，
      // 保证切换器仍能列出全部角色（运行态列只在角色卡页）。
      const characterById = new Map();
      for (const row of fleetRows) {
        const id = String(row?.id ?? "").trim();
        if (!id) continue;
        characterById.set(id, {
          id,
          name: String(row?.name ?? id),
          enabled: row?.enabled === true,
          isForeground: row?.isForeground === true || id === foregroundCharacterId,
        });
      }
      for (const row of registryRows) {
        const id = String(row?.id ?? "").trim();
        if (!id || characterById.has(id)) continue;
        characterById.set(id, {
          id,
          name: String(row?.name ?? id),
          // 旧宿主没有 fleet：/characters 只知道「有这个人」，不知道启用态；别一律标已停用。
          enabled: row?.enabled !== false,
          isForeground: id === foregroundCharacterId,
        });
      }
      const identityCharacters = [...characterById.values()];
      // P60-R9：顶栏胶囊头像（/character-profile?all=1 的 avatarUrl）；没头像回退名字首字。
      const identityAvatarUrls = (() => {
        const map = {};
        for (const row of Array.isArray(identityProfiles) ? identityProfiles : []) {
          if (row?.id && row.hasAvatar && row.avatarUrl) map[row.id] = row.avatarUrl;
        }
        return map;
      })();
      // 四页读写对象 = 运行身份（R8 单指针）；不再有第二份「编辑对象」。
      const homeCharacterProps = {
        currentCharacterId,
        currentCharacterName,
      };
      const renderTab = () => {
        if (tab === "overview") return h(OverviewTab, { overview, processes, reload, reloadLight, busy, setBusy, toast: notify, unified, goTab: navigate, qq: normalizedQq, setQq: setQqPath });
        if (tab === "diag") return h(DiagnosticsTab, { busy, setBusy, toast: notify, reload, goTab: navigate });
        if (tab === "characters") return h(CharactersTab, { overview, busy, setBusy, toast: notify, reload, goTab: navigate, unified, setUnified: setUnifiedPath, onDirtyChange: setPageDirty, ...homeCharacterProps });
        if (tab === "inner") return h(InnerActivityTab, { qq, setQq: setQqPath, busy, setBusy, toast: notify, ...homeCharacterProps });
        if (tab === "skills") return h(SkillsTab, { qq, setQq: setQqPath, busy, setBusy, toast: notify, reload, goTab: navigate, onDirtyChange: setPageDirty, ...homeCharacterProps });
        if (tab === "memory") return h(MemoryTab, { qq: normalizedQq, setQq: setQqPath, unified, setUnified: setUnifiedPath, overview, busy, setBusy, toast: notify, reload, ...homeCharacterProps });
        if (tab === "qq") return h(QQTab, { cfg: qq, set: setQqPath, admin: unified?.admin ?? {}, setAdmin, unified, setUnified: setUnifiedPath, overview, busy, setBusy, toast: notify, reload, goTab: navigate, onSave: save, onAdminDiscardContext: setAdminDiscardContext, dirty });
        // P73-S7：微信页（第六子系统）——自己的状态/小助手控制/朋友圈接口；配置仍是 qq.wechat.* 草稿 + 底部保存。
        if (tab === "wechat") return h(WechatTab, { cfg: normalizedQq, set: setQqPath, overview, busy, setBusy, toast: notify, reload, goTab: navigate, onSave: save, dirty });
        if (tab === "bili") return h(BiliTab, { cfg: bili, set: setBiliPath, qq: normalizedQq, setQqPath, admin: unified?.admin ?? {}, setAdmin, unified, setUnified: setUnifiedPath, qqPrivate: normalizedQq?.allow?.private ?? [], qqAllowAll: normalizedQq?.allowAllWhenEmpty === true, overview, busy, setBusy, toast: notify, reload, goTab: navigate, onSave: save, onAdminDiscardContext: setAdminDiscardContext, dirty, withWatch: true, biliAccessError, onDismissBiliAccessError: () => setBiliAccessError(null) });
        // P60-R13：文字页已迁到通用能力渲染器（CapabilityPage + 16z-capability-text 接线）；
        // 旧 16f-text.js 删除，?cap=0 假门一并收掉。
        if (tab === "text") return h(TextCapabilityTab, { busy, toast: notify, reload });
        if (tab === "video") return h(VideoTab, { busy, toast: notify, reload, goTab: navigate });
        if (tab === "music") return h(MusicTab, { busy, toast: notify, goTab: navigate });
        if (tab === "paint") return h(PaintTab, { busy, toast: notify, reload });
        if (tab === "pet") return h(PetTab, { toast: notify, goTab: navigate });
        if (tab === "work") return h(WorkTab, { overview, busy, setBusy, toast: notify, reload, goTab: navigate, qq: normalizedQq, setQq: setQqPath });
        if (tab === "voice") return h(VoiceTab, { toast: notify, qq: normalizedQq, setQq: setQqPath, onSave: save, busy, overview, goTab: navigate });
        if (tab === "security") return h(SecurityTab, { busy, setBusy, toast: notify, reload });
        if (tab === "same-account") return h(SameAccountTab, {
          qq: normalizedQq, set: setQqPath,
          bili, setBili: setBiliPath,
          onSave: save, busy, toast: notify, overview,
          defaults, dirty: Boolean(dirty),
        });
        if (tab === "mobile") return h(MobileTab, { toast: notify, goTab: navigate });
        if (tab === "tools") return h(ToolsTab, { cfg: normalizedQq, set: setQqPath, overview, busy, setBusy, toast: notify, reload, goTab: navigate });
        if (tab === "tokens") return h(TokenTab, {
          budget,
          limits: limitDraft,
          // SystemCard 调的是 onChange(scope, pair)；这里必须合并成对象，不能把 scope 当新状态塞进去
          // （2026-11-21 热修：之前直接传 setLimitDraft，输入额度会把 limitDraft 变成字符串，卡片空白 + 保存无效）。
          onChange: (scope, pair) => setLimitDraft((prev) => mergeLimitDraft(prev, scope, pair, budgetRef.current?.limits)),
          onSaveScope: saveLimitScope,
          disabled: !!busy,
          savingScope,
          alertedToday: tokenAlerted,
          history,
          historyDays,
          historyLoading: historyBusy,
          onHistoryDays: (n) => { setHistoryDays(n); },
          reportHistory,
          keys,
          keyBusy: keysBusy,
          onKeyAction: keyAction,
          onApplyRoutes: applyTokenRoutes,
          routesBusy,
          busy,
          toast: notify,
        });
        if (tab === "about") return h(AboutTab, {
          overview, busy, setBusy, toast: notify, reload, goTab: navigate,
          qq: normalizedQq, bili, unified: normalizedUnified,
          setQqPath, setBiliPath, setUnifiedPath, defaults, dirty, onSave: save,
          theme: CONSOLE_THEME_ACCESS,
          paramsIntent: aboutIntent, onParamsIntentConsumed: () => setAboutIntent(null),
        });
        return null;
      };

      // ── 顶栏六子系统药丸（P48-R2 / P77-S7）：开关 + 今日用量，点一下跳到对应页 ──────
      // 数据只用 Shell 已有的 qq / overview / budget，不新增请求。
      // 颜色/状态文案一律走 03b-status.js 的共享真值表（CONTRACT §1.2）：
      //   关闭=中性（不看残留 running/error）；启动中/待任务=中性；运行中=绿；启用未跑=黄；真实失败=红；无法确认=中性。
      // 开关 = qq.subsystems[id].enabled；运行态 = overview.subsystems[id]（QQ 看桥接+SnowLuma，B站 兼容旧调度器，
      // 工作/画画把 armed「待命」算进中性待任务）；用量 = budget.usage[id]，没读到就显示「—」，不假装 0。
      const SUBSYS_PILLS = [
        { id: "main", name: "主循环", go: "overview", page: "开关" },
        { id: "qq", name: "QQ", go: "qq", page: "QQ" },
        // P73-S7：顶栏胶囊按 catalog 顺序补第六个：主循环/QQ/微信/B站/工作/画画。
        { id: "wechat", name: "微信", go: "wechat", page: "微信" },
        { id: "bili", name: "B站", go: "bili", page: "bilibili" },
        { id: "work", name: "工作", go: "work", page: "工作" },
        { id: "paint", name: "画画", go: "paint", page: "画画" },
      ];
      const subRun = overview?.subsystems ?? {};
      const bridgeLive = bridge.snowluma ?? {};
      const snowConfiguredForPill = Boolean(
        String(normalizedQq?.snowluma?.httpUrl ?? "").trim()
        || String(normalizedQq?.snowluma?.wsUrl ?? "").trim()
        || overview?.snowluma?.detected === true);
      const statusPills = SUBSYS_PILLS.map((item) => {
        const enabled = getPath(normalizedQq ?? {}, ["subsystems", item.id, "enabled"]) === true;
        // overview 还没到（null/undefined）= 运行态无法确认 → 中性灰，不按「未运行」染黄/染红。
        const statusUnreadable = overview == null;
        let truth = null;
        if (item.id === "main") {
          truth = deriveSubsystemStatus({
            enabled, running: subRun.main?.running === true, starting: subRun.main?.starting === true,
            error: String(subRun.main?.error || ""), unknown: statusUnreadable,
          });
        } else if (item.id === "qq") {
          truth = deriveQqStatus({
            enabled, bridgeRunning: bridge.running === true, bridgeOk: bridge.ok, bridgeError: String(bridge.error || ""),
            snowConnected: bridgeLive.connected === true, snowEverConnected: bridgeLive.everConnected === true,
            snowConfigured: snowConfiguredForPill, unknown: statusUnreadable,
          });
        } else if (item.id === "wechat") {
          // 微信运行时由桥接托管（helper/登录是诊断单列的依赖项）。
          truth = deriveWechatStatus({
            enabled, bridgeRunning: bridge.running === true, bridgeOk: bridge.ok, bridgeError: String(bridge.error || ""),
            dispatchError: String(subRun.wechat?.dispatchError || ""), unknown: statusUnreadable,
          });
        } else if (item.id === "bili") {
          truth = deriveSubsystemStatus({
            enabled, running: subRun.bili?.running === true || overview?.scheduler?.running === true,
            error: String(subRun.bili?.error || ""), unknown: statusUnreadable,
          });
        } else if (item.id === "work") {
          truth = deriveSubsystemStatus({
            enabled, running: subRun.work?.running === true, armed: subRun.work?.armed === true,
            error: String(subRun.work?.error || ""), unknown: statusUnreadable, pendingLabel: "待任务",
          });
        } else if (item.id === "paint") {
          truth = deriveSubsystemStatus({
            enabled, running: subRun.paint?.running === true, armed: subRun.paint?.armed === true,
            error: String(subRun.paint?.error || ""), unknown: statusUnreadable, pendingLabel: "待任务",
          });
        }
        truth = truth || deriveSubsystemStatus({ enabled, unknown: statusUnreadable });
        const tone = truth.tone || "";
        const stateText = enabled ? "开" : "关";
        // 运行态只在有话说时进 title：关着就是「已关闭」，不把残留进程/错误说成告警。
        const runText = truth.key === "off" ? "" : truth.label;
        const usage = budget?.usage?.[item.id] ?? null;
        const cost = Number(usage?.cost);
        const tokens = Number(usage?.tokens);
        const hasUsage = budget != null && usage != null && Number.isFinite(cost);
        const usageText = hasUsage ? `¥${cost.toFixed(2)}` : "—";
        const usageTitle = hasUsage
          ? `今日 ¥${cost.toFixed(2)}${Number.isFinite(tokens) ? ` · ${tokens.toLocaleString("en-US")} token` : ""}`
          : "今日用量 —（预算还没读到）";
        const label = `${item.name} · ${enabled ? "已开启" : "已关闭"}${runText ? ` · ${runText}` : ""} · ${usageTitle} · 点开${item.page}`;
        return {
          key: item.id, go: item.go, name: item.name, stateText, usageText, hasUsage,
          tone, title: label, aria: label, stateKey: truth.key,
        };
      });
      const page = PAGES[tab] ?? { title: tab, desc: "" };

      return h("div", { className: "qbw-app qbw-v3" },
        // 左栏：品牌 + 分组导航 + 底部状态
        h("aside", { className: "qbw-sidebar" },
          h("div", { className: "qbw-brand" },
            // P77-S3：图形标记 = 唯一全局刷新入口（S10 换新 LOGO 沿用同一 button/热区）。
            brandButton,
            h("div", { style: { minWidth: 0 } },
              h("div", { className: "qbw-brand-name" }, PLUGIN_NAME),
              h("div", { className: "qbw-brand-sub" }, `v${overview?.version ?? "—"} · ${dirty ? "有改动未保存" : "已保存"}`))),
          h("nav", { className: "qbw-nav", "aria-label": "插件页面导航" },
            ...NAV.map((group) => h("div", { key: group.group },
              h("div", { className: "qbw-nav-group", title: group.hint || group.group }, group.group),
              ...group.items.map(([id, label, icon]) => h("button", {
                key: id,
                type: "button",
                className: "qbw-nav-btn" + (active(id) ? " on" : ""),
                "aria-current": active(id) ? "page" : undefined,
                title: label,
                onClick: () => navigate(id),
              }, h("span", { className: "qbw-nav-icon" }, icon), h("span", { className: "nav-text" }, label)))))),
          h("div", { className: "qbw-sidebar-foot" },
            h("div", { className: "qbw-hint", style: { padding: "0 var(--qbw-space-2)" } },
              dirty ? "改动只在浏览器里，点底部保存才生效" : "所有改动都已保存"))),

        // 右栏：顶栏 + 内容 + 下栏消息台（保存/撤销只在有草稿时出现在消息台下方）
        h("div", { className: "qbw-main" },
          h("header", { className: "qbw-topbar" },
            h("div", { className: "qbw-topbar-title", key: tab, style: { minWidth: 0 } },
              h("h2", null, page.title, page.help ? h(HoverHint, { label: `${page.title}说明`, text: page.help }) : null),
              page.desc ? h("p", { title: page.desc }, page.desc) : null),
            h("div", { className: "qbw-pills" },
              // P60-R9：运行身份（所有页面都显示；在五个子系统胶囊左侧）。
              h(IdentityPill, {
                characters: identityCharacters,
                currentId: currentCharacterId,
                currentName: currentCharacterName,
                foregroundId: foregroundCharacterId,
                avatarUrls: identityAvatarUrls,
                busy: !!busy,
                toast: notify,
                onChanged: loadOverview,
              }),
              ...statusPills.map((pill) => h("span", {
                key: pill.key, role: "button", tabIndex: 0,
                className: `qbw-pill qbw-pill-sub ${pill.tone}`.trim(),
                title: pill.title, "aria-label": pill.aria,
                "data-subsys-pill": pill.key, "data-tone": pill.tone || "neutral", "data-state-key": pill.stateKey || "",
                style: { cursor: "pointer" },
                onClick: () => navigate(pill.go),
                onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); navigate(pill.go); } },
              },
                h("i"),
                h("span", null, pill.name),
                h("span", { className: "qbw-pill-state" + (pill.stateText === "开" ? " on" : "") }, pill.stateText),
                h("span", { className: "qbw-pill-usage" + (pill.hasUsage ? "" : " muted") }, pill.usageText))))),

          h("div", { className: "qbw-body", ref: bodyRef },
            // P15-R1：开发者模式 / 被硬闸拦住时，每条页面顶部都常驻一条横幅。
            // 状态来自 /overview（不额外发请求），保证「开了忘关」这件事一直看得见。
            overview?.security?.blocked
              ? h("div", { className: "qbw-dev-banner bad", role: "alert" },
                h("b", null, "安全检查已拦截"),
                h("span", null, "这个界面能被本机以外的地址访问到；除「安全与隐私」「更新与关于」外，其它操作暂时不可用。"),
                h(Btn, { kind: "qbw-btn3", onClick: () => navigate("security") }, "去处理"))
              : overview?.security?.developerMode
                ? h("div", { className: "qbw-dev-banner", role: "status" },
                  h("b", null, "开发者模式已开"),
                  h("span", null, "安全检查只报告不拦截，「外网可达」不会拦；开发完记得关掉。"),
                  h(Btn, { kind: "qbw-btn3", onClick: () => navigate("security") }, "去关掉"))
                : null,
            // key=tab：切页时重建这一层，让 qbw-page 的入场动画重播；布局尺寸不参与动画。
            // P76-FIX：能力与额度卡不再挂在技能页外层；它只在「用量与额度」页正文最末（14-token.js）。
            h("div", { className: "qbw-page", key: tab }, h(PageErrorBoundary, { key: tab },
              renderTab()))),

          h(MessageDesk, {
            messages, dirty: Boolean(dirty), busy, bridgeRunning: bridge.running === true,
            onDismiss: dismissMessage, onClear: clearMessages, onUndo: reset,
            // 桥接在跑：主按钮=保存并生效(save(true))，次要菜单=仅保存（不重启）(save(false))；
            // 桥接没在跑：主按钮=保存(save(false))，不显示次要入口（两者语义相同）。
            onSavePrimary: () => { void (bridge.running === true ? save(true) : save(false)); },
            onSaveOnly: () => { void save(false); },
          })),
        tokenAlert ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setTokenAlert(null); } },
          h("div", { className: "qbw-modal" },
            h("h3", null, "今日额度已用到 80%"),
            h("p", null, `今天是 ${tokenAlert.day ?? "—"}，下面这些额度已经到 80%：`),
            h("div", null, (tokenAlert.items ?? []).map((item, index) => h("div", { key: `${item.scope}-${item.unit}-${index}`, className: "qbw-kv" },
              h("span", null, `${item.scopeLabel ?? item.scope}（${item.unitLabel ?? item.unit}）`),
              h("span", null, `${fmtBudgetValue(item.used, item.unit)} / ${fmtBudgetValue(item.limit, item.unit)} · ${fmtPercent(item.ratio)}`)))),
            h("p", { style: { marginTop: "var(--qbw-space-2)" } },
              "这是今天的第一次额度提醒，也是今天唯一一次。接下来不管 主循环、QQ、B站、工作、画画、后台其他 还是总额再到 80%，都不会再弹窗；去「用量与额度」页可以随时看实时用量。到了 100% 才会真正停：主循环不再开新一轮思考、QQ 停止唤醒、B站 暂停叫醒、工作不派新任务、画画不派新任务；总额到顶就一起停。"),
            h("div", { className: "qbw-actions" },
              h(Btn, { onClick: () => { navigate("tokens"); setTokenAlert(null); } }, "去调高额度"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setTokenAlert(null) }, "知道了")))) : null,
        // P62-R6：确认弹窗宿主。挂在外壳（`.qbw-app`）而不是页面里：页面用 `container-type`
        // 会变成 fixed 的包含块，弹窗会被当成「页面内元素」定位/裁切；这里 fixed 才对视口。
        h(ConfirmHost),
      );
    }

    const inject = ["slots", "theme"];
    // 设置区的 section id：必须与包名一致，否则插件详情/设置页找不到这一节。
    const NS = PLUGIN_NAME;

    /** 侧栏面板里的外壳：去掉窗口圆角与最大高度，让它铺满 DSH 中央面板。 */
    function SidebarPanel() {
      return h("div", { className: "qbw-panel-host" }, h(QQBIliWhaleSection));
    }

    /**
     * 设置里的入口只做指引：控制台本体只在左侧栏，不再占用设置那一小块屏幕。
     * 侧栏图标加载失败时，这里至少告诉用户该去哪里，而不是出现一个残缺控制台。
     */
    function SettingsPointer() {
      return h("div", { className: "qbw-panel-host" },
        h("div", { className: "qbw-card" },
          h("h4", null, "GENZAI 控制台在左侧栏"),
          h("p", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0" } },
            "点 DSH 左侧栏的 GENZAI 图标打开完整控制台（开关/诊断/角色/记忆/安全都在那里）。"),
          h("p", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0" } },
            "这里不再渲染控制台，避免两个入口看到两份状态。"),
          h("p", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0" } },
            `插件：${PLUGIN_NAME} · 数据在程序目录的 data/；旧数据目录只是传送门。`)));
    }

    /** 侧栏图标：只用 DSH 的 currentColor，深浅主题都不用改。 */
    function PanelIcon({ size = 16 } = {}) {
      return h("svg", {
        width: size, height: size, viewBox: "0 0 16 16", fill: "none",
        "aria-hidden": "true", focusable: "false",
      },
        h("rect", { x: 1.5, y: 2.5, width: 13, height: 11, rx: 3, stroke: "currentColor", strokeWidth: 1.3 }),
        h("circle", { cx: 8, cy: 8, r: 2.1, stroke: "currentColor", strokeWidth: 1.3 }),
        h("path", { d: "M8 4.2v1.2M8 10.6v1.2M4.6 8h1.2M10.2 8h1.2", stroke: "currentColor", strokeWidth: 1.2, strokeLinecap: "round" }));
    }

    function apply(ctx) {
      // P30：把 DSH 自己的主题服务接给 About 的外观卡。读写同一个 ui-theme 设置，
      // 不存第二份偏好；服务不可用时保持 fallback（卡片只读），不影响其它页面。
      try {
        if (ctx.theme && typeof ctx.theme.getTheme === "function") {
          setConsoleThemeBridge({
            available: true,
            getSnapshot: () => {
              try {
                const snap = ctx.theme.getTheme();
                return {
                  available: true,
                  preference: snap?.preference ?? "system",
                  resolved: snap?.active?.colorScheme ?? "light",
                };
              } catch {
                return { available: true, preference: "system", resolved: "light" };
              }
            },
            subscribe: (listener) => (typeof ctx.on === "function" ? ctx.on("theme/change", listener) : () => {}),
            setTheme: (id) => ctx.theme.setTheme(id),
          });
        }
      } catch (error) {
        try { console.warn(`[${NS}] 主题服务不可用：`, error?.message ?? error); } catch {}
      }

      // ① 设置页（保留：从「设置」也能进，方便习惯旧入口的人）
      ctx.effect(
        () =>
          ctx.slots.inject("settings.section", () =>
            ctx.slots.register(
              { name: "settings.section", id: NS, order: 7, label: () => PLUGIN_NAME },
              SettingsPointer,
            ),
            `${NS}: settings section`,
          ),
        `${NS}: settings section`,
      );

      // ② 主界面侧栏面板（和「插件市场」同一种座位）：图标在左栏，点开占满中央面板。
      //
      // ⚠️ 必须等 `sidebar.panellist` 槽位出现后再注册：
      //   重启 DSH 时 apply() 跑在 shell 声明槽位之前，直接 register 会抛错（被下面 catch 吞掉），
      //   表现就是「热加载时图标在、重启后消失」。用 slots.inject 等槽位就绪再装。
      ctx.effect(() => {
        const disposers = [];
        const safeRegister = (what, fn) => {
          try { disposers.push(fn()); }
          catch (error) {
            // 单个座位失败不能拖累另一个：主面板与侧栏图标分开注册。
            try { console.warn(`[${NS}] ${what} 注册失败：`, error?.message ?? error); } catch {}
          }
        };
        const install = () => {
          safeRegister("main 面板", () => ctx.slots.register({ name: "main", key: NS }, () => h(SidebarPanel)));
          safeRegister("侧栏图标", () => ctx.slots.register(
            { name: "sidebar.panellist", id: NS, order: 8, label: () => PLUGIN_NAME },
            (owner = {}) => h(PanelIcon, { size: owner.size ?? 16 }),
          ));
          return () => {
            for (const dispose of disposers.splice(0)) { try { dispose?.(); } catch {} }
          };
        };
        // 首选：等槽位就绪（重启时 apply 早于 shell 声明槽位）。
        if (typeof ctx.slots.inject === "function") return ctx.slots.inject("sidebar.panellist", install);
        // 兜底：老宿主没有 inject 时直接装；再补一次延迟重试，避免时序竞争。
        const off = install();
        const timer = typeof setTimeout === "function" ? setTimeout(() => { if (!disposers.length) install(); }, 1500) : null;
        return () => { if (timer) clearTimeout(timer); off(); };
      }, `${NS}: sidebar panel`);
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.QQBIliWhaleSection = QQBIliWhaleSection;
    exports.QQ_FIELDS = QQ_FIELDS;
    exports.BILI_FIELDS = BILI_FIELDS;
    exports.QQ_BILI_SHARE_FIELDS = QQ_BILI_SHARE_FIELDS;
    // 仅供 Node 契约测试验证路径归一化；浏览器运行时不使用。
    exports.__test = { pathKeys, setPath, LimitReportCard, CompatModal, QueueCard, mergeLimitDraft, QqNotesCard, QqChannelsCard, PromptWorkspace, CharacterProfileCard, BiliOwnerRow, PaintOwnerFilter, IdentityPill, ConfirmModal, ConfirmHost, GroupConsole,
      // P76-S8 → P76-FIX：共享「能力与额度」卡的纯换算与组件（离线 UI 测试入口；只挂在用量与额度页最末）。
      CapabilityBudgetCard, capBudgetYuan, capBudgetYuanInput, capBudgetParseYuan,
      // P75-S5：核心页文案/状态色的离线断言入口（浏览器运行时不使用）。
      AdminCard, WhitelistCard, BlacklistCard, ConsoleMessage, ConsoleChat, consoleWho, consoleHeadText, DurationInput, securityPathTail,
      // P74-S8：S8 原语/小卡的离线渲染与 localStorage 迁移测试入口（浏览器运行时不使用）。
      StatusHero, CardGrid, AdvancedFold, CollapsibleCard, collapseStorageKey, formatRemaining, LifeStatusHero, MemoryAccessOwnerCard,
      // P77-S3：下栏消息台与纯函数（离线 UI/交互断言入口）。
      MessageDesk, MessageDeskItem, classifyShellNotice, makeConsoleMessage, mergeConsoleMessage, clearConsoleSource, messageDeskSummary,
      // P77-S5：同类保护平台登记表与纯读取函数（离线渲染/交互断言入口）。
      SAME_ACCOUNT_PLATFORM_DEFS, buildSameAccountPlatform, sameAccountReadWechat, sameAccountReadQq, sameAccountReadBili, sameAccountReasonText,
      // P77-S7：状态真值表前端镜像 / 看护横幅纯函数（离线 UI 与对拍测试入口）。
      normalizeStatusTone, statusTruthTone, statusToneClass, deriveSubsystemStatus, deriveQqStatus, deriveWechatStatus,
      healthBannerTone, healthEventApplicable,
// P77-S9：三平台统一首屏原语 / 三名单统一皮肤 / 状态真值（离线渲染、交互与 DOM 测量入口）。
PLATFORM_PAGE_DEFS, platformRuntimeEnabled, platformTruth, PlatformHeader, PlatformStatusGrid, RoleListCard, TokenListEditor, splitTokenList, StatusCard, ErrorBar, SnowLumaStatusBar, BiliDmWhitelistCard, BiliBlacklistCard, WechatIdListEditor, biliAccessConflicts, BILI_MID_RE,
      // P77-S11：关于/更新界面纯函数与主题桥（离线渲染、状态矩阵与主题真读写断言入口）。
      describeReleaseUpdate, describeReleaseUpdateNotice, AboutInfoCard, ABOUT_LICENSE, ABOUT_BOUNDARY_GROUPS, setConsoleThemeBridge, CONSOLE_THEME_ACCESS };
    // 仅供 scripts/test-ui-render.mjs 用极小 React 运行时逐个渲染页面；浏览器运行时不使用。
    exports.__pages = {
      Shell: QQBIliWhaleSection,
      OverviewTab, CharactersTab, SecurityTab, InnerActivityTab, InnerTrendChart, QQTab, BiliTab,
      WechatTab,
      VoiceTab, MemoryTab, SkillsTab, ParameterCenter, AboutParamsFold,
      DiagnosticsTab, TokenTab, AboutTab, TextTab, PaintTab, PetTab, WorkTab, PromptInjectionCard,
      ReportCard,
      VideoTab,
      MusicTab,
      ToolsTab,
      SameAccountTab,
      MobileTab,
      PromptWorkspace, FinalPromptPreviewCard, SettingsPointer,
    };
    return module.exports;
  },
});
