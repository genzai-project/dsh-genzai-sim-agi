/* ============================================================================
 * 08c-prompt-inject —— 角色之家 · 角色卡页的「提示词注入」卡（段 v4）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 这一块只做「看得见 + 改得动」：
 *   · 六个板块（主循环 / QQ / 微信 / B站 / 工作 / 画画）共用一套工作台：同一套页签、两行工具栏、
 *     按 groupLabel 加分组标题、未启用段收进底部「其他段（N）」，序号仍连续；
 *   · 行内只留行号/标题/类型/状态/字数；共享/时机/事件/安全/类型说明收进行尾悬停 ?；
 *   · 类型只写名字（全文/指针/模板/短值/工具），不再带编号，避免和注入序号混淆；
 *   · 变量不在页面铺表（顶部按钮、面板、徽章、右侧速查都已删），只在预览里提示没值的变量；
 *   · 编辑正文/指引、启用/关闭、上下移、恢复默认、设为默认、恢复出厂；
 *   · 动态段可改指引/模板；自定义段、复制到其他角色（P2-R8/R9）；门禁 P5-R1 起下线。
 * P4-R1 起再包一层 PromptWorkspace：左边注入卡（默认折叠），右边最终提示词预览常显。
 * P5-R3：去掉分类分组与变体下拉；左右按同一份 entries 编号、点行高亮联动。
 * P8-R4：QQ 分组/其他段折叠/悬停 ?/群聊·私聊预览切换；不再有固定规则指针。
 * UI-R2/R3：六板块统一、去类型数字、删上下变量、左右等高（共享 --qbw-pi-h）。
 * ========================================================================== */
    const PROMPT_PLATFORMS = [
      ["main", "主循环"],
      ["qq", "QQ"],
      // P73-S2 后端已含第六面；P73-S7 补齐前端页签，微信提示词面才能在这里编辑。
      ["wechat", "微信"],
      ["bili", "B站"],
      ["work", "工作"],
      ["paint", "画画"],
    ];
    const PROMPT_TYPE_LABELS = { 1: "全文", 2: "指针", 3: "模板", 4: "短值", 5: "工具" };
    const PROMPT_TYPE_HINTS = {
      1: "纯文本整段进正文；需要时用 home_prompt 读。",
      2: "正文只给地址（line）或地址簿整段进（book）；正文按需读。",
      3: "静态骨架 + 变量，整段进正文。",
      4: "时间/令牌/状态/码这类固定短值，整段进。",
      5: "正文不内联：指针点名工具，或读本轮运行时快照。",
    };
    const PROMPT_TYPE_FILTERS = [
      ["all", "全部类型"],
      ["1", "全文"],
      ["2", "指针"],
      ["3", "模板"],
      ["4", "短值"],
      ["5", "工具"],
    ];
    // UI-R2：类型只写名字，不带编号——编号留给清单行号，避免“类型 3”被读成“第 3 段”。
    const PROMPT_TYPE_LEGEND = "全文：纯文本整段进；指针：只给地址/按需读；模板：静态骨架+变量；短值：时间/令牌/状态/码；工具：不内联，点名工具或本轮回读。类型写死在代码里，只能看不能改；关掉整段才是主人的开关。";
    // P45-R8：提示词页按九节分组。映射与 src/prompt-modules.js 的 SPINE_SECTION_IDS 保持一致；
    // 不在表里的自定义段落到“自定义附录”，不硬塞进九节。
    const SPINE_SECTION_ORDER_UI = ["我是谁", "同一个我", "这一面", "我的循环", "我能做什么", "我不能做什么", "我怎么记事/协作", "这一轮", "地址簿"];
    const SPINE_SECTION_IDS_UI = {
      1: ["self-who"],
      2: ["self-unity", "project-map"],
      3: ["main-head", "qq-head", "bili-wake-head", "work-head", "paint-head", "qq-expression", "qq-language-mode", "bili-language-mode"],
      4: [
        "spine-loop", "spine-recovery", "spine-task-ledger",
        "main-framework", "qq-framework", "qq-wake-steps", "qq-takeover",
        "bili-framework", "bili-steps", "bili-silent-mode", "bili-diary-push", "bili-takeover",
        "work-framework", "paint-framework",
        // P45-R9：退役段仍归九节（不进默认布局）；与 SPINE_SECTION_IDS 保持逐 id 对齐。
        "main-paint", "main-bootstrap-steps", "main-tick-steps", "qq-reminder",
        "bili-selftest", "bili-comment-digest", "bili-share-via", "work-writeback", "paint-writeback",
      ],
      5: ["main-tools", "qq-tools", "bili-tools", "bili-command-table", "work-tools", "paint-tools"],
      6: ["main-boundary", "qq-boundary", "bili-boundary", "bili-attack", "work-boundary", "paint-boundary", "backend-capabilities"],
      7: ["main-checklist", "main-expression", "qq-checklist", "qq-alignment", "bili-checklist", "bili-alignment", "work-checklist", "paint-checklist", "memory-digest"],
      8: [
        "main-time", "main-token", "main-tick-head", "main-status", "spine-heartbeat",
        "qq-time", "qq-token", "qq-status", "qq-initial-prompt",
        "qq-reason-bootstrap", "qq-reason-called", "qq-reason-timer", "qq-reason-catchup", "qq-wake-tail",
        "bili-time", "bili-token", "bili-self", "bili-admin", "bili-orchestrator", "bili-status", "bili-silence",
        "bili-event-skip-slot", "bili-event-skip-night", "bili-event-dm", "bili-event-listen",
        "bili-event-live", "bili-event-dynamic-slot", "bili-event-dynamic-catchup", "bili-event-attack",
        "bili-event-ta", "bili-command-prompt", "bili-command-content", "bili-command-guide",
        "work-time", "work-token", "work-task", "work-plan", "work-dirs", "work-code",
        "work-outside-code", "work-now", "work-now-review", "work-now-plan", "work-now-code", "work-now-waiting",
        "paint-time", "paint-token", "paint-task", "paint-inbox", "paint-now",
      ],
      9: ["spine-address-book", "bili-materials", "main-pointer"],
    };
    const SPINE_SECTION_OF_UI = (() => {
      const map = new Map();
      for (const [index, ids] of Object.entries(SPINE_SECTION_IDS_UI)) {
        for (const id of ids) map.set(id, Number(index));
      }
      return map;
    })();
    const spineSectionOfUi = (id) => {
      const index = SPINE_SECTION_OF_UI.get(String(id || ""));
      return index ? { index, label: SPINE_SECTION_ORDER_UI[index - 1] } : null;
    };
    const PART_STATUS_LABELS = { injected: "进正文", empty: "空", trimmed: "被裁" };
    // P55-R8：页面只认「场景」。场景表由后端 /prompt-modules 返回（scenarioGroups），
    // UI 不抄一份；这里不再有阶段/事件下拉，也不再出现任何原始事件键。
    const PROMPT_SOURCE_FILTERS = [
      ["all", "全部来源"],
      ["shared", "共享"],
      ["platform", "本板块独立"],
      ["event", "事件"],
      ["custom", "自定义"],
    ];

    function PromptLinkCard({ goTab, note = "" }) {
      return h("div", { className: "qbw-card", style: { margin: "0 0 var(--qbw-space-3)" } },
        h("div", { className: "qbw-actions", style: { marginTop: 0, paddingTop: 0, borderTop: 0, justifyContent: "space-between", flexWrap: "wrap" } },
          h("span", { className: "qbw-hint" }, note || "提示词注入在「角色之家 → 角色卡」的六维编辑下面、存档上面；右边是最终提示词预览。"),
          h(Btn, { kind: "qbw-btn2", onClick: () => goTab?.("characters") }, "去改")));
    }

    function PromptInjectionCard({
      busy, setBusy, toast, defaultPlatform = "main", initialOpen = false, initialView = "segments", goTab,
      open: openProp, onOpenChange,
      platform: platformProp, onPlatformChange,
      scenario: scenarioProp, onScenarioChange,
      turn: turnProp, onTurnChange,
      scene: sceneProp, onSceneChange,
      presetId: presetIdProp, onPresetIdChange,
      view: viewProp, onViewChange,
      preview: previewProp, activeId: activeIdProp, onActive,
      onChanged,
    }) {
      const [data, setData] = useState(null);
      const [platformLocal, setPlatformLocal] = useState(defaultPlatform);
      const [scenarioLocal, setScenarioLocal] = useState("");
      const [turnLocal, setTurnLocal] = useState("first");
      const [sceneLocal, setSceneLocal] = useState("private");
      const [presetIdLocal, setPresetIdLocal] = useState("");
      const [viewLocal, setViewLocal] = useState(initialView);
      const [query, setQuery] = useState("");
      const [sourceFilter, setSourceFilter] = useState("all");
      const [typeFilter, setTypeFilter] = useState("all");
      const [presetFullOpen, setPresetFullOpen] = useState(false);
      const [presetFullMode, setPresetFullMode] = useState("effective");
      const [openLocal, setOpenLocal] = useState(initialOpen);
      const platform = platformProp === undefined ? platformLocal : platformProp;
      const scenario = scenarioProp === undefined ? scenarioLocal : scenarioProp;
      const turn = turnProp === undefined ? turnLocal : turnProp;
      const scene = sceneProp === undefined ? sceneLocal : sceneProp;
      const presetId = presetIdProp === undefined ? presetIdLocal : presetIdProp;
      const view = viewProp === undefined ? viewLocal : viewProp;
      const open = openProp === undefined ? openLocal : openProp;
      const setPlatform = (next) => { setPlatformLocal(next); onPlatformChange?.(next); };
      const setScenario = (next) => { setScenarioLocal(next); onScenarioChange?.(next); };
      const setTurn = (next) => { setTurnLocal(next); onTurnChange?.(next); };
      const setScene = (next) => { setSceneLocal(next); onSceneChange?.(next); };
      const setPresetId = (next) => { setPresetIdLocal(next); onPresetIdChange?.(next); };
      const setView = (next) => { setViewLocal(next); onViewChange?.(next); };
      const setOpen = (next) => { setOpenLocal(next); onOpenChange?.(next); };
      const activePreset = presetId || data?.presetId || "";
      const [editing, setEditing] = useState("");
      const [editorExpanded, setEditorExpanded] = useState(false);
      const [draftTitle, setDraftTitle] = useState("");
      const [draftBody, setDraftBody] = useState("");
      const [draftGuide, setDraftGuide] = useState("");
      const [draftInject, setDraftInject] = useState("pointer");
      const [err, setErr] = useState("");
      const [localBusy, setLocalBusy] = useState("");
      const [showCustom, setShowCustom] = useState(false);
      const [customTitle, setCustomTitle] = useState("");
      const [customBody, setCustomBody] = useState("");
      const [customGuide, setCustomGuide] = useState("");
      const [customScope, setCustomScope] = useState("platform");
      const [customInject, setCustomInject] = useState("pointer");
      const [characters, setCharacters] = useState([]);
      const [copyTarget, setCopyTarget] = useState("");
      const [presetEditing, setPresetEditing] = useState("");
      const [presetDraft, setPresetDraft] = useState("");
      const [presetDiff, setPresetDiff] = useState(null);
      const [presetDiffBusy, setPresetDiffBusy] = useState("");
      const [languageDrafts, setLanguageDrafts] = useState({});
      // P64-R4：语言模式正文的脏草稿保护——改过但没保存的 key 记这里，
      // 重新拉数据时不被覆盖，切板块/切页签前先问一句。
      const [languageDirty, setLanguageDirty] = useState({});
      // ref 与 state 同步：effect 里读 ref，避免把 languageDirty 放进依赖导致循环。
      const languageDirtyRef = useRef({});
      const markLanguageDirty = (key, dirty) => {
        const next = { ...languageDirtyRef.current };
        if (dirty) next[key] = true; else delete next[key];
        languageDirtyRef.current = next;
        setLanguageDirty(next);
      };
      const [languageDefault, setLanguageDefault] = useState("");
      const [hardDraft, setHardDraft] = useState("");
      const [hardDirty, setHardDirty] = useState(false);
      const languageInitRef = useRef(false);
      const rowRefs = useRef({});
      // 右侧点段块时，左边对应行滚进视野。
      useEffect(() => {
        if (!activeIdProp) return;
        const el = rowRefs.current[activeIdProp];
        if (el?.scrollIntoView) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }, [activeIdProp]);

      const load = useCallback(async () => {
        try {
          const qs = new URLSearchParams({ platform });
          if (presetId) qs.set("preset", presetId);
          if (scenario) qs.set("scenario", scenario);
          if (turn) qs.set("turn", turn);
          const r = await api(`/prompt-modules?${qs.toString()}`);
          if (r.ok === false) { setErr(`${r.error || "读取失败"}${r.hint ? `；${r.hint}` : ""}`); setData(null); return; }
          setData(r);
          setErr("");
        } catch (e) {
          setErr(`读取提示词注入失败：${e.message}`);
        }
      }, [platform, presetId, scenario, turn]);
      useEffect(() => { void load(); }, [load]);
      // 复制到其他角色需要角色列表；只读，失败不影响主卡。
      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const r = await api("/characters");
            if (alive && r?.ok !== false) setCharacters(Array.isArray(r.characters) ? r.characters : []);
          } catch {}
        })();
        return () => { alive = false; };
      }, []);

      const notify = (message) => toast?.(message);
      const act = async (body, okMessage) => {
        setLocalBusy(`${body.action || "save"}:${body.id || ""}`);
        setBusy?.("prompt-inject");
        try {
          const r = await api("/prompt-modules", {
            method: "POST",
            body: { platform, ...(activePreset ? { preset: activePreset } : {}), ...body },
          });
          if (r.ok === false) throw new Error(`${r.error || "操作失败"}${r.hint ? `；${r.hint}` : ""}`);
          if (okMessage) notify(okMessage);
          setEditing("");
          setPresetEditing("");
          await load();
          onChanged?.();
          return true;
        } catch (e) {
          notify(`✗ ${e.message}`);
          return false;
        } finally {
          setLocalBusy("");
          setBusy?.("");
        }
      };

      // 语言模式草稿：每次从宿主拿到 6 条正文后同步一次。
      // P64-R4：但「改过没保存」的那几条保留草稿，不能被刷新/保存别的卡时冲掉。
      useEffect(() => {
        const modes = Array.isArray(data?.languageModes?.modes) ? data.languageModes.modes : [];
        if (!modes.length) { setLanguageDrafts({}); return; }
        const next = {};
        for (const mode of modes) {
          for (const [audienceId, variant] of Object.entries(mode.variants || {})) {
            next[`${mode.id}:${audienceId}`] = variant?.body || "";
          }
        }
        setLanguageDrafts((prev) => {
          const merged = { ...next };
          for (const key of Object.keys(languageDirtyRef.current)) {
            if (key in merged && languageDirtyRef.current[key]) merged[key] = prev[key] ?? merged[key];
          }
          return merged;
        });
      }, [data?.languageModes]);

      // 共用硬边界草稿：不覆盖主人正在改的内容；保存/恢复后由 load 重新同步。
      useEffect(() => {
        if (!hardDirty) setHardDraft(String(data?.hardBoundary?.body ?? ""));
      }, [data?.hardBoundary?.body, hardDirty]);

      // 第一次切到语言模式页签时，如果 6 条还没初始化，自动补一次（只补缺失，不覆盖）。
      useEffect(() => {
        if (view !== "language" || !data?.languageModes?.modes?.length || languageInitRef.current) return;
        const missing = data.languageModes.modes.some((mode) =>
          Object.values(mode.variants || {}).some((variant) => variant?.missing));
        if (!missing) return;
        languageInitRef.current = true;
        void act({ action: "language-init" }, "✓ 已初始化语言模式");
      }, [view, data]);

      const segments = Array.isArray(data?.segments) ? data.segments : [];
      const layout = Array.isArray(data?.layout) ? data.layout : [];
      // 场景表由后端返回；按面分组给 <optgroup>，UI 不复制场景/默认值。
      const scenarioGroups = Array.isArray(data?.scenarioGroups) ? data.scenarioGroups : [];
      const scenarioList = Array.isArray(data?.scenarios)
        ? data.scenarios
        : scenarioGroups.flatMap((group) => (Array.isArray(group.scenarios) ? group.scenarios : []));
      const scenarioById = new Map(scenarioList.map((item) => [item.id, item]));
      const platformScenarios = scenarioList.filter((item) => item.platform === platform);
      const defaultScenario = platformScenarios.find((item) => item.default) || platformScenarios[0] || null;
      const scenarioValue = scenario || defaultScenario?.id || "";
      const scenarioName = (id) => scenarioById.get(String(id || ""))?.label || "";
      // 段行只显示中文场景名：事件段按 event 反查，普通段按 variants 反查。
      const momentNamesFor = (seg) => {
        const events = Array.isArray(seg?.events) ? seg.events.filter(Boolean) : [];
        if (events.length) {
          const names = events.map((id) => (id === "*" ? "兜底" : (scenarioList.find((item) => item.platform === platform && item.event === id)?.label || "")));
          return [...new Set(names.filter(Boolean))];
        }
        const variants = Array.isArray(seg?.variants) ? seg.variants.filter(Boolean) : [];
        if (variants.length) {
          const names = platformScenarios.filter((item) => variants.includes(item.stage)).map((item) => item.label);
          return [...new Set(names)];
        }
        return [];
      };
      // 当前预览用的是哪条场景：优先用后端预览回传的中文名。
      const previewScenarioLabel = previewProp?.scenarioLabel
        || scenarioName(previewProp?.scenario)
        || scenarioName(scenarioValue)
        || defaultScenario?.label
        || "";
      const platformName = PROMPT_PLATFORMS.find(([id]) => id === platform)?.[1] || platform;
      const orderMap = new Map(layout.map((id, index) => [id, index]));
      const previewEntries = Array.isArray(previewProp?.entries) ? previewProp.entries : [];
      const entryById = new Map(previewEntries.map((entry) => [entry.id, entry]));
      const skippedById = new Map(
        (Array.isArray(previewProp?.skipped) ? previewProp.skipped : []).map((item) => [item.id, item]),
      );
      const editableCount = segments.filter((s) => !s.locked && (s.kind !== "dynamic" || s.templateable)).length;
      const customCount = segments.filter((s) => s.kind === "custom").length;
      const q = query.trim().toLowerCase();
      const sourceMatch = (seg) => {
        if (sourceFilter === "custom") return seg.kind === "custom";
        if (sourceFilter === "platform") return seg.platformOverride === true;
        if (sourceFilter === "shared") return seg.canSplit === true && seg.platformOverride !== true;
        if (sourceFilter === "event") return Array.isArray(seg.events) && seg.events.length > 0;
        return true;
      };
      const visible = segments
        .filter((s) => sourceMatch(s))
        .filter((s) => typeFilter === "all" || String(s.type || "") === typeFilter)
        .filter((s) => {
          if (!q) return true;
          return [s.title, s.id, s.description, s.guide, ...(Array.isArray(s.events) ? s.events : [])]
            .some((value) => String(value || "").toLowerCase().includes(q));
        })
        .sort((a, b) => (orderMap.get(a.id) ?? 999) - (orderMap.get(b.id) ?? 999));
      const enabledVisible = visible.filter((seg) => seg.enabled);
      const otherVisible = visible.filter((seg) => !seg.enabled);
      const groupedVisible = [];
      for (const seg of enabledVisible) {
        const label = seg.groupLabel || "其他";
        const last = groupedVisible[groupedVisible.length - 1];
        if (last && last.label === label) { last.items.push(seg); continue; }
        groupedVisible.push({
          label,
          items: [seg],
          continued: groupedVisible.some((group) => group.label === label),
        });
      }
      // UI-R2：分组对六个板块一视同仁——同一套骨架，差异只留“这个板块有什么能力”。
      // P45-R8：九节摘要（只统计已启用段）；未知自定义段进“自定义附录”。
      const sectionSummary = SPINE_SECTION_ORDER_UI.map((label, index) => ({
        index: index + 1,
        label,
        count: enabledVisible.filter((seg) => (spineSectionOfUi(seg.id)?.index || 0) === index + 1).length,
      })).filter((item) => item.count > 0);
      const otherSectionCount = enabledVisible.filter((seg) => !spineSectionOfUi(seg.id)).length;

      const startEdit = (seg) => {
        setEditing(seg.id);
        setEditorExpanded(false);
        setDraftTitle(seg.title ?? "");
        setDraftBody(seg.body ?? "");
        setDraftGuide(seg.guide ?? "");
        setDraftInject(seg.inject === "inline" ? "inline" : "pointer");
      };
      const cancelEdit = () => { setEditing(""); setEditorExpanded(false); setDraftTitle(""); setDraftBody(""); setDraftGuide(""); };
      const saveEdit = (seg) => {
        setEditorExpanded(false);
        if (seg.kind === "custom" && /\{\{/.test(draftBody)) {
          notify("✗ 页面自定义段只支持纯文本；变量模块要由代码按规范注册");
          return;
        }
        const body = seg.kind === "dynamic" && !seg.templateable ? undefined : draftBody;
        const platformOnly = seg.canSplit === true && seg.platformOverride === true;
        void act({
          action: platformOnly ? "platform-save" : "save",
          id: seg.id,
          title: draftTitle,
          body,
          guide: draftGuide,
          ...(seg.kind === "custom" ? { inject: draftInject } : {}),
        }, platformOnly ? "✓ 已保存到本板块；共享正文没动" : "✓ 已保存；下一次唤醒生效");
      };
      const splitSegment = (seg) => {
        if (!seg.canSplit) return;
        void act({
          action: "platform-save",
          id: seg.id,
          title: seg.title,
          body: seg.body,
          guide: seg.guide,
        }, "✓ 已改为本板块独立；以后改这里只影响本板块");
      };
      const restoreInherit = async (seg) => {
        if (!seg.platformOverride) return;
        if (!(await askConfirm({
          title: `恢复「${seg.title}」继承共享正文？`,
          message: "本板块单独改过的内容会删掉。",
          confirmText: "恢复继承",
          danger: true,
        }))) return;
        void act({ action: "platform-reset", id: seg.id }, "✓ 已恢复继承共享");
      };
      const toggle = (seg) => act({ action: "save", id: seg.id, enabled: !seg.enabled }, seg.enabled ? "✓ 已关闭" : "✓ 已开启");
      const move = (seg, dir) => {
        const ids = [...layout];
        const idx = ids.indexOf(seg.id);
        if (idx < 0) return;
        const j = idx + dir;
        if (j < 0 || j >= ids.length) return;
        [ids[idx], ids[j]] = [ids[j], ids[idx]];
        void act({ action: "reorder", ids }, "✓ 顺序已保存");
      };
      const reset = (seg) => act({ action: "reset", id: seg.id }, "✓ 已恢复默认");
      const resetFactory = async (seg) => {
        if (!(await askConfirm({
          title: `把「${seg.title}」恢复出厂？`,
          message: "你自己的默认和当前内容都会删掉。",
          confirmText: "恢复出厂",
          danger: true,
        }))) return;
        void act({ action: "reset-factory", id: seg.id }, "✓ 已恢复出厂");
      };
      const setDefault = (seg) => act({ action: "set-default", id: seg.id }, "✓ 已设为我的默认");

      // ── 系统预设（P4-R3；P5-R4 改名）：按小节改/恢复/差异/排序；正文保存后作为覆盖块追加 ──
      const presetSections = Array.isArray(data?.presetSections) ? data.presetSections : [];
      const presetOrphans = Array.isArray(data?.presetOrphans) ? data.presetOrphans : [];
      const presetOptions = Array.isArray(data?.presetPresets) ? data.presetPresets : [];
      const activePresetLabel = presetOptions.find((item) => item.id === activePreset)?.label || activePreset || "默认系统预设";
      const presetEffectiveText = String(data?.presetEffective ?? data?.effectivePreset ?? "");
      const presetFactoryText = String(data?.presetFactory ?? data?.presetReference ?? "");
      const presetFullText = presetFullMode === "factory" ? presetFactoryText : presetEffectiveText;
      const copyPresetFull = async () => {
        try {
          await navigator.clipboard.writeText(presetFullText);
          notify(`✓ 已复制${presetFullMode === "factory" ? "出厂" : "生效"}预设全文`);
        } catch {
          notify("✗ 复制失败；可以手动选中全文复制");
        }
      };
      const downloadPresetFull = () => {
        try {
          const blob = new Blob([presetFullText], { type: "text/plain;charset=utf-8" });
          const link = document.createElement("a");
          link.href = URL.createObjectURL(blob);
          link.download = `${activePreset || "preset"}-${presetFullMode}.txt`;
          link.click();
          URL.revokeObjectURL(link.href);
          notify("✓ 已导出预设全文");
        } catch {
          notify("✗ 导出失败；可以改用「复制全文」");
        }
      };
      const startPresetEdit = (section) => {
        setPresetEditing(section.id);
        setPresetDraft(section.body ?? "");
        setPresetDiff(null);
      };
      const savePresetEdit = async (section) => {
        if (!String(presetDraft ?? "").trim()) { notify("✗ 小节正文不能为空；要恢复原样请用「恢复本节」"); return; }
        if (section.safety) {
          const ok = await askConfirm({
            title: `「${section.title}」是安全 / 工具 / 边界相关小节。`,
            message: "改错会让角色越权、丢边界或泄露令牌。确定保存？",
            confirmText: "确定保存",
            danger: true,
          });
          if (!ok) return;
        }
        void act({
          action: "preset-save",
          id: section.id,
          body: presetDraft,
          ...(section.safety ? { confirmSafety: true } : {}),
        }, "✓ 预设小节已保存；下一次模型组装生效");
      };
      const resetPresetSection = async (section) => {
        if (!section.overridden) return;
        if (!(await askConfirm({
          title: `把「${section.title}」恢复成出厂原文？`,
          confirmText: "恢复本节",
          danger: true,
        }))) return;
        void act({ action: "preset-reset", id: section.id }, "✓ 已恢复本节");
      };
      const resetAllPreset = async () => {
        if (!(await askConfirm({
          title: `把「${activePresetLabel}」的预设覆盖全部清掉，回到出厂原文？`,
          confirmText: "恢复整份",
          danger: true,
        }))) return;
        void act({ action: "preset-reset-all" }, "✓ 已恢复整份预设");
      };
      const movePreset = (section, dir) => {
        const ids = presetSections.map((item) => item.id);
        const index = ids.indexOf(section.id);
        const next = index + dir;
        if (index < 0 || next < 0 || next >= ids.length) return;
        [ids[index], ids[next]] = [ids[next], ids[index]];
        void act({ action: "preset-reorder", ids }, "✓ 预设顺序已保存");
      };
      const runPresetDiff = async (section) => {
        setPresetDiffBusy(section.id);
        try {
          const r = await api("/prompt-modules", {
            method: "POST",
            body: { platform, ...(activePreset ? { preset: activePreset } : {}), action: "preset-diff" },
          });
          if (r.ok === false) throw new Error(`${r.error || "读取差异失败"}${r.hint ? `；${r.hint}` : ""}`);
          setPresetDiff({ id: section.id, data: r });
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setPresetDiffBusy("");
        }
      };
      const removeOrphan = async (orphan) => {
        if (!(await askConfirm({
          title: `删除失效覆盖「${orphan.title || orphan.id}」？`,
          message: "它已经不参与生效。",
          confirmText: "删除",
          danger: true,
        }))) return;
        void act({ action: "preset-reset", id: orphan.id }, "✓ 已删除失效覆盖");
      };

      // ── 语言模式（P4-R5）：三模式 × 主人/外人；正文在这里改，对话参考去技巧页 ──
      const languageModes = Array.isArray(data?.languageModes?.modes) ? data.languageModes.modes : [];
      const languageAudiences = Array.isArray(data?.languageModeAudiences) && data.languageModeAudiences.length
        ? data.languageModeAudiences
        : [{ id: "owner", label: "主人" }, { id: "outsider", label: "外人" }];
      const languageMax = Number(data?.languageModeMax) || 4000;
      const languageDefaultMode = languageDefault
        || data?.languageModeDefaults?.[platform]
        || data?.languageModes?.defaults?.[platform]
        || "sim";
      const languageDefaultName = languageModes.find((mode) => mode.id === languageDefaultMode)?.name || languageDefaultMode;
      const languagePointerText = String(data?.languageModePointer || "");
      const languageMissing = languageModes.some((mode) =>
        Object.values(mode.variants || {}).some((variant) => variant?.missing));
      const saveLanguageDefault = () => {
        void act({ action: "language-default", mode: languageDefaultMode }, "✓ 默认语言模式已保存；下一次唤醒生效");
      };
      const saveLanguageBody = async (mode, audience) => {
        const key = `${mode.id}:${audience.id}`;
        const body = languageDrafts[key] ?? "";
        if (String(body).length > languageMax) {
          notify(`✗ 超过 ${languageMax} 字，先精简再保存`);
          return;
        }
        if (!String(body).trim()) {
          notify("✗ 正文不能为空；要恢复默认请点「恢复默认」");
          return;
        }
        const saved = await act({ action: "language-save", mode: mode.id, audience: audience.id, body }, "✓ 语言模式正文已保存");
        if (saved) markLanguageDirty(key, false);
      };
      const resetLanguageBody = async (mode, audience) => {
        if (!(await askConfirm({
          title: `把「${mode.name} · ${audience.label}」恢复成默认正文？`,
          confirmText: "恢复默认",
          danger: true,
        }))) return;
        const done = await act({ action: "language-reset", mode: mode.id, audience: audience.id }, "✓ 已恢复默认正文");
        if (done) markLanguageDirty(`${mode.id}:${audience.id}`, false);
      };
      const initLanguage = () => {
        languageInitRef.current = true;
        void act({ action: "language-init" }, "✓ 已初始化语言模式");
      };
      // P64-R4：切板块 / 切页签前保护语言模式草稿（改过没保存的先问一句）。
      const guardLanguageDraft = async () => {
        const keys = Object.keys(languageDirtyRef.current || {});
        if (!keys.length) return true;
        return askConfirm({
          title: "语言模式正文还有没保存的改动",
          message: `有 ${keys.length} 处正文改过但没保存；走开会丢掉（每张卡下面有「保存」）。`,
          confirmText: "不保存，走开",
          cancelText: "留在这一页",
          danger: true,
        });
      };

      const initAll = async () => {
        if (!(await askConfirm({
          title: `把「${platformName}」的提示词恢复成默认布局和默认内容？`,
          message: "本板块自定义段、补充、我的默认都会清掉；门禁保留。",
          confirmText: "恢复默认",
          danger: true,
        }))) return;
        void act({ action: "init-all" }, "✓ 已恢复本板块默认");
      };
      const addCustom = () => {
        if (!customTitle.trim()) { notify("✗ 先给自定义段起个名字"); return; }
        if (/\{\{/.test(customBody)) {
          notify("✗ 页面自定义段只支持纯文本；变量模块要由代码按规范注册");
          return;
        }
        void act({
          action: "add-custom",
          title: customTitle,
          body: customBody,
          guide: customGuide,
          inject: customInject,
          scope: customScope === "global" ? "global" : platform,
        }, "✓ 已新建自定义段").then(() => {
          setShowCustom(false);
          setCustomTitle("");
          setCustomBody("");
          setCustomGuide("");
          setCustomScope("platform");
          setCustomInject("pointer");
        });
      };
      const removeCustom = async (seg) => {
        if (!(await askConfirm({
          title: `删除自定义段「${seg.title}」？`,
          message: "它会从六个板块的布局里一起移除。",
          confirmText: "删除",
          danger: true,
        }))) return;
        void act({ action: "remove-custom", id: seg.id }, "✓ 已删除自定义段");
      };
      const copyTo = async () => {
        if (!copyTarget) { notify("✗ 先选择目标角色"); return; }
        const targetName = characters.find((c) => c.id === copyTarget)?.name || copyTarget;
        if (!(await askConfirm({
          title: `把运行身份的提示词段（含覆盖、自定义段、顺序）复制给「${targetName}」？`,
          message: "目标现有的提示词设置会先备份。",
          confirmText: "复制过去",
          danger: true,
        }))) return;
        void act({ action: "copy-to", targetId: copyTarget }, "✓ 已复制到目标角色");
      };
      const otherCharacters = characters.filter((c) => c.id !== data?.character?.id);

      // 第二行工具栏：场景 + 搜索 + 筛选 + 段数 + 新建 + 更多。
      // 场景列表来自后端（scenarioGroups），按面用 <optgroup> 分组；页面不出现任何原始事件键。
      const scenarioSelect = h("select", {
        key: "scenario", className: "qbw-input qbw-pi-scenario", value: scenarioValue,
        onChange: (e) => setScenario(e.target.value), title: "选一个场景，预览这个时机会收哪些段",
      },
        scenarioGroups.length
          ? scenarioGroups.map((group) => h("optgroup", { key: group.platform, label: group.label },
            ...(Array.isArray(group.scenarios) ? group.scenarios : []).map((item) => h("option", { key: item.id, value: item.id }, item.label))))
          : h("option", { value: "" }, "读取场景…"));
      // P55-R9：首次=完整注入；续接=只给这次变化 + 一条继续纪律（段清单里标记 turn）。
      const turnTools = h("div", {
        key: "turn", className: "qbw-seg qbw-pi-turn",
        title: "首次=完整注入；续接=只给这次变化和继续纪律，不重读框架/工具/清单/边界",
      },
        h("button", { type: "button", className: turn === "first" ? "on" : "", onClick: () => setTurn("first") }, "首次"),
        h("button", { type: "button", className: turn === "continue" ? "on" : "", onClick: () => setTurn("continue") }, "续接"));
      const stageTools = [scenarioSelect, turnTools];
      const filterMenu = h("details", { key: "filter", className: "qbw-pi-menu qbw-pi-filter" },
        h("summary", { title: "按类型/来源筛选" }, "筛选"),
        h("div", { className: "qbw-pi-menu-body qbw-pi-filter-body" },
          h("div", { className: "qbw-pi-filter-row" },
            h("span", { className: "qbw-hint" }, "类型"),
            h(HoverHint, { label: "类型说明", text: PROMPT_TYPE_LEGEND })),
          h("select", {
            className: "qbw-input qbw-pi-type", value: typeFilter,
            onChange: (e) => setTypeFilter(e.target.value), title: "按注入类型筛选（类型写死在代码里）",
          }, ...PROMPT_TYPE_FILTERS.map(([id, label]) => h("option", { key: id, value: id }, label))),
          h("div", { className: "qbw-pi-filter-row" }, h("span", { className: "qbw-hint" }, "来源")),
          h("select", {
            className: "qbw-input qbw-pi-source", value: sourceFilter,
            onChange: (e) => setSourceFilter(e.target.value), title: "按来源筛选段",
          }, ...PROMPT_SOURCE_FILTERS.map(([id, label]) => h("option", { key: id, value: id }, label)))));
      const moreMenu = h("details", { key: "more", className: "qbw-pi-menu qbw-pi-more-menu" },
        h("summary", { title: "复制到其他角色 / 恢复本板块默认" }, "⋯"),
        h("div", { className: "qbw-pi-menu-body" },
          otherCharacters.length
            ? h("select", {
              key: "copy-target", className: "qbw-input qbw-pi-copy", value: copyTarget,
              onChange: (e) => setCopyTarget(e.target.value), title: "把这套提示词段复制给另一个角色",
            },
              h("option", { value: "" }, "复制到…"),
              ...otherCharacters.map((c) => h("option", { key: c.id, value: c.id }, c.name || c.id)))
            : null,
          otherCharacters.length
            ? h(Btn, { key: "copy-go", kind: "qbw-btn3", onClick: copyTo, disabled: !copyTarget || !!localBusy }, "复制过去")
            : null,
          h(Btn, { key: "init", kind: "qbw-btn3", onClick: initAll, disabled: !!localBusy }, "恢复本板块默认")));
      const segmentTools = [
        platform === "qq"
          ? h("div", { key: "scene", className: "qbw-seg qbw-pi-scene", title: "只影响预览样例：群聊带参与度/同类账号行，私聊不带" },
            h("button", { type: "button", className: scene === "group" ? "on" : "", onClick: () => setScene("group") }, "群聊"),
            h("button", { type: "button", className: scene === "private" ? "on" : "", onClick: () => setScene("private") }, "私聊"))
          : null,
        stageTools,
        h("input", {
          key: "search", className: "qbw-input qbw-pi-search", placeholder: "搜索段名 / id / 说明", value: query,
          onChange: (e) => setQuery(e.target.value),
        }),
        filterMenu,
        h("span", { key: "count", className: "qbw-hint qbw-pi-count" }, `${visible.length} 段`),
        h(Btn, { key: "custom", kind: "qbw-btn2", onClick: () => setShowCustom((v) => !v), disabled: !!localBusy }, showCustom ? "取消新建" : "＋ 新建自定义段"),
        moreMenu,
      ].filter(Boolean);

      const presetTools = [
        presetOptions.length > 1
          ? h("select", {
            key: "preset", className: "qbw-input qbw-preset-select", value: activePreset,
            onChange: (e) => { setPresetId(e.target.value); setPresetEditing(""); setPresetDiff(null); },
            title: "工作的三个预设分开覆盖",
          }, ...presetOptions.map((item) => h("option", { key: item.id, value: item.id }, item.label)))
          : null,
        h("span", { key: "preset-label", className: "qbw-hint", style: { marginLeft: "auto" } },
          `${activePresetLabel} · 已改 ${data?.presetChanged ?? 0} 节`),
        h(Btn, {
          key: "preset-full", kind: "qbw-btn3", onClick: () => setPresetFullOpen((value) => !value),
          title: "整份预览；改文字仍按下面的小节编辑",
        }, presetFullOpen ? "收起全文" : "全文预览"),
        h(Btn, { key: "preset-copy", kind: "qbw-btn3", onClick: () => void copyPresetFull(), disabled: !!localBusy }, "复制全文"),
        h(Btn, { key: "preset-download", kind: "qbw-btn3", onClick: downloadPresetFull, disabled: !!localBusy }, "导出 .txt"),
        h(Btn, { key: "preset-reset-all", kind: "qbw-btn3", onClick: resetAllPreset, disabled: !!localBusy }, "恢复整份"),
      ].filter(Boolean);

      const languageTools = [
        h("select", {
          key: "language-default", className: "qbw-input qbw-lm-default-select", value: languageDefaultMode,
          onChange: (e) => setLanguageDefault(e.target.value), title: "这个板块默认用哪个语言模式",
        }, ...languageModes.map((mode) => h("option", { key: mode.id, value: mode.id }, mode.name))),
        h(Btn, { key: "language-default-save", kind: "qbw-btn2", onClick: saveLanguageDefault, disabled: !!localBusy }, "设为默认"),
        h(Btn, { key: "language-init", kind: "qbw-btn3", onClick: initLanguage, disabled: !!localBusy }, "初始化"),
        h(Btn, { key: "language-skills", kind: "qbw-btn3", onClick: () => goTab?.("skills") }, "去技巧页"),
        h("span", { key: "language-info", className: "qbw-hint", style: { marginLeft: "auto" } },
          languageMissing ? "部分正文还没初始化" : `默认 ${languageDefaultName} · ${languageModes.length} 个模式`),
      ].filter(Boolean);

      const hardBoundary = data?.hardBoundary ?? {};
      const hardChars = String(hardDraft ?? "").length;
      const hardMax = Number(hardBoundary.maxChars) || 4000;
      const hardSource = String(hardBoundary.source || "default");
      const hardSourceLabel = hardSource === "custom" ? "主人改过" : hardSource === "empty" ? "已清空" : "仓库默认";
      const saveHardBoundary = async () => {
        if (hardChars > hardMax) { notify(`✗ 硬边界最多 ${hardMax} 字`); return; }
        const ok = await act({ action: "hard-boundary-save", body: hardDraft }, "✓ 共用硬边界已保存；下一次组装生效");
        if (ok) setHardDirty(false);
      };
      const resetHardBoundary = async () => {
        if (!(await askConfirm({
          title: "恢复所有系统共用的硬边界到仓库默认？",
          message: "会删掉主人改过的共用硬边界正文，恢复为默认。",
          confirmText: "恢复默认",
          danger: true,
        }))) return;
        const ok = await act({ action: "hard-boundary-reset" }, "✓ 已恢复默认硬边界");
        if (ok) setHardDirty(false);
      };
      const fillDefaultHardBoundary = () => {
        setHardDraft(String(hardBoundary.defaultBody ?? ""));
        setHardDirty(true);
      };
      const hardBoundaryPanel = h("div", { className: "qbw-pi-hard" },
        h("div", { className: "qbw-pi-hard-head" },
          h("b", null, "所有系统共用的硬边界"),
          h("span", { className: "qbw-chip" }, "边界两处"),
          h("span", { className: `qbw-chip ${hardSource === "empty" ? "bad" : hardSource === "custom" ? "warn" : ""}` }, hardSourceLabel),
          h("span", { className: "qbw-hint" }, `${hardChars} / ${hardMax} 字`),
          h("span", { className: "qbw-hint", style: { marginLeft: "auto" } }, "改一次，六个板块同时生效"),
          h(HoverHint, {
            text: "边界分两处：这一处是「所有系统共用的硬边界」（违法/诈骗/伤害、未成年人/自伤、高风险建议、令牌/隐私、拒绝突破），写进 data/hard-boundary.md；另一处是每个板块自己的 *-boundary 段（本系统「不能做」什么），在「注入层」列表里按板块改。这里不写工具/流程。清空 = 不注入共用硬边界（不推荐）。",
          })),
        h("div", { className: "qbw-hint qbw-pi-hard-note" },
          "违法/诈骗/伤害、未成年人/自伤、高风险建议、令牌/隐私等真正红线；不替代代码闸门。"
          + (hardSource === "default" ? " 当前用仓库默认；保存后生效。" : " 正文已保存在本机。")),
        h("textarea", {
          className: "qbw-textarea qbw-pi-hard-area",
          rows: 6,
          value: hardDraft,
          placeholder: "【硬边界｜所有系统共用】\n1. …",
          onChange: (e) => { setHardDraft(e.target.value); setHardDirty(true); },
        }),
        h("div", { className: "qbw-actions qbw-pi-hard-actions" },
          h(Btn, { kind: "qbw-btn2", onClick: () => void saveHardBoundary(), disabled: !!localBusy || hardChars > hardMax }, "保存"),
          h(Btn, { kind: "qbw-btn3", onClick: () => void resetHardBoundary(), disabled: !!localBusy }, "恢复默认"),
          h(Btn, { kind: "qbw-btn3", onClick: fillDefaultHardBoundary, disabled: !!localBusy }, "填入默认"),
          hardDirty ? h("span", { className: "qbw-hint" }, "有未保存的修改") : null),
        h("div", { className: "qbw-hint" },
          "主人私聊接管段（qq-takeover / bili-takeover）在「注入层」列表里可单独关；关掉后 QQ 不再按接管段问主循环，回到自主。"));

      const others = presetOrphans.length
        ? h("div", { className: "qbw-preset-orphans" },
          h("div", { className: "qbw-hint" }, "失效的小节覆盖（预设标题改了/删了；不参与生效）："),
          ...presetOrphans.map((orphan) => h("div", { className: "qbw-pi-row", key: orphan.id },
            h("div", { className: "qbw-pi-main" },
              h("div", { className: "qbw-pi-title" },
                h("b", null, orphan.title || orphan.id),
                h("span", { className: "qbw-chip bad" }, "失效")),
              h("div", { className: "qbw-hint" }, `${orphan.chars} 字`)),
            h("div", { className: "qbw-pi-ops" },
              h(Btn, { kind: "qbw-btn3", onClick: () => removeOrphan(orphan), disabled: !!localBusy }, "删除失效覆盖")))))
        : null;

      const presetPanel = h("div", { className: "qbw-pi-preset" },
        h("div", { className: "qbw-hint qbw-preset-note" },
          "只存被改小节；保存后作为系统提示词覆盖块追加，原预设仍在，冲突以覆盖块为准。",
          h(HoverHint, {
            text: "全文预览只是看；要改某一节，点下面的「编辑」。整份保存不做，避免安全节被整段覆盖绕过确认。",
          })),
        presetFullOpen
          ? h("div", { className: "qbw-preset-full" },
            h("div", { className: "qbw-preset-full-head" },
              h("div", { className: "qbw-seg" },
                h("button", {
                  type: "button", className: presetFullMode === "effective" ? "on" : "",
                  onClick: () => setPresetFullMode("effective"),
                }, "生效全文"),
                h("button", {
                  type: "button", className: presetFullMode === "factory" ? "on" : "",
                  onClick: () => setPresetFullMode("factory"),
                }, "出厂全文")),
              h("span", { className: "qbw-hint", style: { marginLeft: "auto" } },
                `${presetFullText.length} 字 · ${presetFullMode === "factory" ? "未含覆盖" : "含角色覆盖"}`),
              h(Btn, { kind: "qbw-btn3", onClick: () => void copyPresetFull(), disabled: !!localBusy }, "复制"),
              h(Btn, { kind: "qbw-btn3", onClick: downloadPresetFull, disabled: !!localBusy }, "导出")),
            h("pre", { className: "qbw-preset-full-text" }, presetFullText || "（读不到预设原文）"))
          : null,
        presetSections.length
          ? h("div", { className: "qbw-pi-groups" },
            ...presetSections.map((section, index) => {
              const isEdit = presetEditing === section.id;
              const diff = presetDiff?.id === section.id ? presetDiff.data : null;
              const diffSection = diff?.sections?.find((item) => item.id === section.id) || null;
              const diffLines = Array.isArray(diffSection?.diff?.lines) ? diffSection.diff.lines : [];
              return h("div", {
                className: "qbw-pi-row qbw-preset-row" + (section.overridden ? " changed" : "") + (isEdit ? " editing" : ""),
                key: section.id,
              },
                h("div", { className: "qbw-pi-main" },
                  h("div", { className: "qbw-pi-title" },
                    h("b", null, section.title),
                    h("span", { className: "qbw-chip" }, section.overridden ? "已改" : "出厂"),
                    section.safety ? h("span", { className: "qbw-chip", title: "安全/工具/边界相关；保存前二次确认" }, "安全") : null,
                    h("span", { className: "qbw-hint" }, `${section.chars} 字`)),
                  h("div", { className: "qbw-pi-desc" }, `第 ${index + 1} 节 · ${section.id}`),
                  isEdit ? h("div", { className: "qbw-pi-edit" },
                    section.safety ? h("div", { className: "qbw-hint" }, "安全小节：保存前会再确认；正文不能删空。") : null,
                    h("textarea", {
                      className: "qbw-textarea", rows: 6, value: presetDraft,
                      onChange: (e) => setPresetDraft(e.target.value),
                    }),
                    h("details", { className: "qbw-pi-ref" },
                      h("summary", null, "看出厂原文"),
                      h("pre", null, section.referenceBody)),
                    h("div", { className: "qbw-actions", style: { marginTop: 0, paddingTop: 0, borderTop: 0 } },
                      h(Btn, { kind: "qbw-btn2", onClick: () => savePresetEdit(section), disabled: !!localBusy }, "保存"),
                      h(Btn, { kind: "qbw-btn3", onClick: () => { setPresetEditing(""); setPresetDraft(""); }, disabled: !!localBusy }, "取消")))
                    : null,
                  diffSection?.diff
                    ? h("div", { className: "qbw-preset-diff" },
                      h("div", { className: "qbw-hint" }, `差异：+${diffSection.diff.added} / -${diffSection.diff.removed}`),
                      h("pre", null, ...diffLines.map((line, lineIndex) => h("div", {
                        key: lineIndex, className: `qbw-diff-${line.type}`,
                      }, `${line.type === "add" ? "+" : line.type === "del" ? "-" : " "} ${line.text}`))))
                    : null),
                h("div", { className: "qbw-pi-ops" },
                  h(Btn, { kind: "qbw-btn3", title: "上移", onClick: () => movePreset(section, -1), disabled: !!localBusy || index === 0 }, "↑"),
                  h(Btn, { kind: "qbw-btn3", title: "下移", onClick: () => movePreset(section, 1), disabled: !!localBusy || index === presetSections.length - 1 }, "↓"),
                  h(Btn, { kind: "qbw-btn2", onClick: () => (isEdit ? setPresetEditing("") : startPresetEdit(section)), disabled: !!localBusy }, isEdit ? "编辑中" : "编辑"),
                  h(Btn, { kind: "qbw-btn3", onClick: () => void runPresetDiff(section), disabled: !!localBusy || presetDiffBusy === section.id }, presetDiffBusy === section.id ? "…" : "差异"),
                  h(Btn, { kind: "qbw-btn3", onClick: () => resetPresetSection(section), disabled: !!localBusy || !section.overridden }, "恢复本节")));
            }))
          : h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-3)" } }, "没有预设小节；预设文件可能读不到。"),
        others);

      const languageAudienceEditor = (mode, audience) => {
        const variant = mode.variants?.[audience.id] || {};
        const key = `${mode.id}:${audience.id}`;
        const value = languageDrafts[key] ?? "";
        const dirty = languageDirty[key] === true;
        return h("div", { className: "qbw-lm-audience", key: audience.id },
          h("div", { className: "qbw-lm-audience-head" },
            h("b", null, audience.label),
            h("span", { className: "qbw-hint" }, `${String(value).length}/${languageMax} 字`),
            dirty ? h("span", { className: "qbw-badge warn" }, "未保存") : null),
          h("textarea", {
            className: "qbw-textarea qbw-lm-text", rows: 7, value,
            placeholder: "这条语言模式的正文",
            onChange: (e) => {
              setLanguageDrafts((prev) => ({ ...prev, [key]: e.target.value }));
              if (e.target.value !== String(variant?.body ?? "")) markLanguageDirty(key, true);
            },
          }),
          h("div", { className: "qbw-actions", style: { marginTop: 0, paddingTop: 0, borderTop: 0 } },
            h(Btn, { kind: "qbw-btn2", onClick: () => void saveLanguageBody(mode, audience), disabled: !!localBusy }, dirty ? "保存" : "已保存"),
            h(Btn, { kind: "qbw-btn3", onClick: () => resetLanguageBody(mode, audience), disabled: !!localBusy }, "恢复默认"),
            h("span", { className: "qbw-hint" }, variant.missing ? "还没初始化" : `${variant.examples?.total || 0} 条示例`),
            h(Btn, { kind: "qbw-btn3", onClick: () => goTab?.("skills"), disabled: !!localBusy }, "改对话参考")));
      };
      const languageModeCard = (mode) => h("div", { className: "qbw-lm-card", key: mode.id },
        h("div", { className: "qbw-lm-head" },
          h("b", null, mode.name),
          h("span", { className: "qbw-hint" }, mode.summary)),
        h("div", { className: "qbw-lm-audiences" },
          ...languageAudiences.map((audience) => languageAudienceEditor(mode, audience))));
      const languagePanel = h("div", { className: "qbw-pi-language" },
        h("div", { className: "qbw-hint qbw-language-note" },
          "正文存技巧库；唤醒只带指针。",
          h(HoverHint, {
            text: "正文由 home_language_mode 按需读，不会内联进唤醒；对话参考在技巧页编辑。",
          })),
        languagePointerText
          ? h("details", { className: "qbw-pi-ref" },
            h("summary", null, "看唤醒里的语言模式指针"),
            h("pre", null, languagePointerText))
          : null,
        languageModes.length
          ? h("div", { className: "qbw-lm-list" }, ...languageModes.map(languageModeCard))
          : h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-3)" } }, "还没有语言模式；点上方「初始化」。"));

      // ── 扁平段清单（P5-R3）：行号 = 当前阶段注入顺序；规则“读”、关闭“—”。──
      const editingSeg = segments.find((seg) => seg.id === editing) || null;
      const renderSegmentRow = (seg) => {
        const isEdit = editing === seg.id;
        const isDynamicLocked = seg.kind === "dynamic" && !seg.templateable;
        const entry = entryById.get(seg.id);
        const skip = skippedById.get(seg.id);
        const runtimeText = (Array.isArray(previewProp?.preview?.parts) ? previewProp.preview.parts : [])
          .find((part) => part.id === seg.id)?.text ?? "";
        const momentText = momentNamesFor(seg).join(" / ");
        const turnText = seg.turn === "first" ? "仅首次" : seg.turn === "continue" ? "仅续接" : "都进";
        const scopeChip = seg.canSplit
          ? (seg.platformOverride ? { text: "独立", title: "本板块单独一份；其他板块仍用共享正文" } : { text: "共享", title: "默认六板块共用；点「更多 → 独立」可只改本板块" })
          : { text: "本板块", title: "这个段只属于本板块" };
        // 序号 = 清单位置：每个启用的模块都有号，右侧同号；关闭的才显示“—”。
        const layoutIndex = layout.indexOf(seg.id);
        const num = layoutIndex >= 0 ? String(layoutIndex + 1).padStart(2, "0") : "—";
        const pointerNote = seg.type === 5
          ? (seg.pointer?.mode === "readback" ? "回读" : "工具")
          : seg.type === 2 ? "指针" : "";
        const statusChip = !seg.enabled
          ? { text: "已关闭", tone: "" }
          : seg.inject === "address"
            ? { text: "按需读", tone: "soft" }
            : entry
              ? { text: entry.status === "empty" ? "空" : entry.status === "trimmed" ? "被裁" : (pointerNote ? `进正文·${pointerNote}` : "进正文"), tone: "soft" }
              : skip?.reason === "stage"
              ? { text: "本场景不出现", tone: "soft" }
              : skip?.reason === "event"
                ? { text: "本场景不注入", tone: "soft" }
                : skip?.reason === "exclude"
                    ? { text: "本模式不注入", tone: "soft" }
                    : { text: "不注入", tone: "soft" };
        const active = activeIdProp === seg.id;
        const rowHint = [
          scopeChip.title,
          `首次/续接：${turnText}`,
          momentText ? `时机：${momentText}` : "",
          seg.safety ? "安全相关" : "",
          seg.inject === "address" ? `按需读：${seg.address || "home://prompt/" + seg.id}；运行时只注入地址` : "",
          seg.kind === "custom" ? `自定义段（${seg.inject === "inline" ? "内联" : "指针"}）` : "",
          PROMPT_TYPE_HINTS[seg.type] || "",
        ].filter(Boolean).join("；");
        return h("div", {
          key: seg.id,
          ref: (el) => { rowRefs.current[seg.id] = el; },
          className: "qbw-pi-row qbw-pi-seg" + (seg.enabled ? "" : " off") + (isEdit ? " editing" : "") + (active ? " active" : ""),
          "data-seg-id": seg.id,
          onClick: (e) => {
            if (e.target?.closest?.("button,input,textarea,select,details,summary,label,a")) return;
            onActive?.(seg.id);
          },
        },
          h("div", { className: "qbw-pi-num", title: entry ? `${entry.chars} 字` : (seg.enabled ? "这次不进正文" : "已关闭") }, num),
          h("div", { className: "qbw-pi-main" },
            h("div", { className: "qbw-pi-title" },
              h("b", null, seg.title),
              seg.type
                ? h("span", {
                  className: `qbw-chip qbw-type t${seg.type}`,
                  title: PROMPT_TYPE_HINTS[seg.type] || "类型",
                }, PROMPT_TYPE_LABELS[seg.type] || seg.typeLabel || "")
                : h("span", { className: "qbw-chip" }, seg.kind === "custom" ? "自定义" : seg.kind),
              seg.safety ? h("span", { className: "qbw-chip", title: "安全相关" }, "安全") : null,
              h("span", { className: "qbw-chip soft", title: "首次/续接分配" }, turnText),
              h("span", {
                className: "qbw-chip " + (statusChip.tone || ""),
                title: entry
                  ? "这次会进正文"
                  : skip?.reason === "event"
                    ? "当前场景不匹配这段；换成它对应的场景即可看到"
                    : "这次不进正文",
              }, statusChip.text),
              h(HoverHint, { label: "这一段说明", text: rowHint }),
              h("span", { className: "qbw-hint" }, `${seg.chars} 字`)),
            h("div", { className: "qbw-pi-desc" },
              seg.description || "",
              h("span", { className: "qbw-hint" }, ` · ${seg.id}`),
              seg.inject === "address"
                ? h("span", { className: "qbw-hint" }, ` · ${seg.address || "home://prompt/" + seg.id}（按需读）`)
                : null),
            isEdit ? h("div", { className: "qbw-pi-edit" },
              h("div", { className: "qbw-hint" },
                isDynamicLocked
                  ? "动态段正文由运行时生成；这一时机先只改指引词。"
                  : seg.type === 5
                    ? "工具指针：正文是指针行，不内联；可以改措辞，但别删掉工具名/回读地址。"
                    : seg.kind === "dynamic"
                      ? "动态段：正文可写模板；运行时值用对应的 {{变量}}。"
                      : "正文可改；保存后下一次唤醒生效。"),
              seg.canSplit
                ? h("div", { className: `qbw-hint ${seg.platformOverride ? "qbw-pi-note-warn" : ""}` },
                  seg.platformOverride
                    ? `本板块独立：保存只影响「${platformName}」，共享正文没动。`
                    : `当前继承共享：保存会改六个板块。想只改「${platformName}」，先点「更多 → 改成本板块独立」。`)
                : null,
              h("div", { className: "qbw-pi-field-label" }, "模块名"),
              h("input", {
                className: "qbw-input", value: draftTitle,
                placeholder: seg.title,
                onChange: (e) => setDraftTitle(e.target.value),
              }),
              h("div", { className: "qbw-pi-field-label" },
                seg.kind === "dynamic" ? "正文（模板）" : "正文"),
              h("textarea", {
                className: "qbw-textarea", rows: 8, value: draftBody,
                disabled: isDynamicLocked,
                placeholder: seg.type === 5
                  ? "指针行；工具名/回读地址别删"
                  : (seg.kind === "dynamic" ? "写模板；运行时值用对应的 {{变量}}" : "这一段要说什么"),
                onChange: (e) => setDraftBody(e.target.value),
              }),
              seg.kind === "dynamic" && runtimeText
                ? h("div", { className: "qbw-hint" },
                  `当前运行时内容 ${runtimeText.length} 字。`,
                  h(Btn, {
                    kind: "qbw-btn3",
                    onClick: () => setDraftBody(runtimeText),
                  }, "载入当前内容再改"))
                : null,
              runtimeText
                ? h("details", { className: "qbw-pi-ref" },
                  h("summary", null, `看当前实际内容（${runtimeText.length} 字）`),
                  h("pre", null, runtimeText))
                : null,
              seg.platformOverride && seg.sharedBody
                ? h("details", { className: "qbw-pi-ref" },
                  h("summary", null, "看共享正文（其他板块用的）"),
                  h("pre", null, seg.sharedBody))
                : null,
              h("div", { className: "qbw-pi-field-label" }, "指引词（清单旁注）"),
              h("input", {
                className: "qbw-input", value: draftGuide,
                placeholder: "一句话提示，例如：先看群规；可留空",
                onChange: (e) => setDraftGuide(e.target.value),
              }),
              h("div", { className: "qbw-hint" },
                "指引词只出现在清单/指针旁边，不会替换上面的正文；内联段的正文才是进提示词的那份。"),
              seg.kind === "custom"
                ? h("select", {
                  className: "qbw-input", value: draftInject,
                  onChange: (e) => setDraftInject(e.target.value),
                },
                  h("option", { value: "pointer" }, "指针（正文不内联，按需读）"),
                  h("option", { value: "inline" }, "内联（正文直接进提示词）"))
                : null,
              h("div", { className: "qbw-actions", style: { marginTop: 0, paddingTop: 0, borderTop: 0 } },
                h(Btn, { kind: "qbw-btn2", onClick: () => saveEdit(seg), disabled: !!localBusy }, "保存"),
                h(Btn, { kind: "qbw-btn3", onClick: () => setEditorExpanded(true), disabled: !!localBusy || isDynamicLocked }, "展开编辑"),
                h(Btn, { kind: "qbw-btn3", onClick: cancelEdit, disabled: !!localBusy }, "取消")))
              : null),
          h("div", { className: "qbw-pi-ops" },
            h(Btn, {
              kind: "qbw-btn3", title: "上移",
              onClick: () => move(seg, -1),
              disabled: !!localBusy || layoutIndex <= 0,
            }, "↑"),
            h(Btn, {
              kind: "qbw-btn3", title: "下移",
              onClick: () => move(seg, 1),
              disabled: !!localBusy || layoutIndex < 0 || layoutIndex >= layout.length - 1,
            }, "↓"),
            h("label", { className: "qbw-pi-toggle", title: seg.enabled ? "关闭这一段" : "启用这一段" },
              h("input", { type: "checkbox", checked: !!seg.enabled, onChange: () => toggle(seg), disabled: !!localBusy }),
              "启用"),
            h(Btn, { kind: "qbw-btn2", onClick: () => (isEdit ? cancelEdit() : startEdit(seg)), disabled: !!localBusy }, isEdit ? "编辑中" : "编辑"),
            h("details", { className: "qbw-pi-more" },
              h("summary", null, "更多"),
              seg.canSplit
                ? (seg.platformOverride
                  ? h(Btn, { kind: "qbw-btn3", onClick: () => restoreInherit(seg), disabled: !!localBusy }, "恢复继承共享")
                  : h(Btn, { kind: "qbw-btn3", onClick: () => splitSegment(seg), disabled: !!localBusy }, "改成本板块独立"))
                : null,
              h(Btn, {
                kind: "qbw-btn3", onClick: () => setDefault(seg),
                title: seg.platformOverride ? "本板块独立的段先恢复继承，再设为共享默认" : "保存为这个角色的默认正文",
                disabled: !!localBusy || seg.platformOverride || !String(seg.body || "").trim(),
              }, "设为我的默认"),
              h(Btn, { kind: "qbw-btn3", onClick: () => reset(seg), disabled: !!localBusy }, "恢复默认"),
              h(Btn, { kind: "qbw-btn3", onClick: () => resetFactory(seg), disabled: !!localBusy }, "恢复出厂"),
              seg.kind === "custom" ? h(Btn, { kind: "qbw-btn3", onClick: () => removeCustom(seg), disabled: !!localBusy }, "删除自定义段") : null)));
      };

      return h("div", { className: "qbw-card qbw-pi" + (open ? " is-open" : "") },
        h("div", { className: "qbw-pi-head" },
          h("div", { className: "qbw-pi-head-main" },
            h("h4", { className: "qbw-pi-title" }, "提示词注入",
              view === "language"
                ? [
                  h("span", { key: "modes", className: "qbw-badge" }, `${languageModes.length} 个模式`),
                  h("span", { key: "default", className: "qbw-badge" }, `默认 ${languageDefaultName}`),
                  h("span", { key: "max", className: "qbw-badge" }, `≤${languageMax} 字`),
                ]
                : view === "preset"
                ? [
                  h("span", { key: "sections", className: "qbw-badge" }, `${presetSections.length} 节`),
                  h("span", { key: "changed", className: "qbw-badge" }, `已改 ${data?.presetChanged ?? 0}`),
                  presetOrphans.length ? h("span", { key: "orphans", className: "qbw-badge warn" }, `失效 ${presetOrphans.length}`) : null,
                ]
                : [
                  h("span", { key: "segments", className: "qbw-badge" }, `${segments.length} 段`),
                  h("span", { key: "editable", className: "qbw-badge" }, `可改 ${editableCount}`),
                  h("span", { key: "custom", className: "qbw-badge" }, `自定义 ${customCount}`),
                ],
              h(HoverHint, {
                label: "提示词注入说明",
                text: view === "language"
                  ? "语言模式：极简/仿真/场景 × 主人/外人，共 6 份正文；正文存技巧库，唤醒只带指针，模型用 home_language_mode 按需读。对话参考在技巧页编辑，不会自动内联。"
                  : view === "preset"
                    ? "系统预设页按小节改 DSH 预设本体：只存被改小节，不改仓库原文；保存后作为「覆盖块」追加到系统提示词，原预设仍在，冲突以覆盖块为准。安全/工具/边界小节改前会二次确认；无覆盖时与出厂逐字节一致。"
                    : "六个板块共用一套工作台：板块页签、视图页签、工具栏、分组、行内信息完全一样，差异只在“这个板块有什么能力”（工作看阶段、画画看任务、其他看事件、QQ 看群聊/私聊）。可改段（框架/工具/规则/边界/资料等）的正文会进提示词；动态段正文由运行时生成，可改模板/指引。行内只留行号/标题/类型/状态/字数，共享/时机/事件/安全/类型说明收在行尾 ? 里。全局段默认共享，可在「更多 → 改成本板块独立」后只改本板块；「恢复继承共享」会删掉本板块独立内容。事件段只有选中的事件才进正文。改完下一次唤醒/下一次醒来生效。恢复默认回到「我的默认」，恢复出厂回到内置；「恢复本板块默认」会清掉本板块的覆盖/自定义段并恢复默认布局。变量不在页面铺表，只在预览里提示哪个变量当前没值。",
              })),
            h("span", { className: "qbw-hint" }, !open
              ? "两侧已一起收起；展开后左右对照。"
              : view === "language"
                ? "语言模式：按模式/对象改正文；对话参考去技巧页。"
                : view === "preset"
                  ? "系统预设：逐节改/恢复/差异；保存后作为覆盖块追加。"
                  : "注入层：改动下一次唤醒生效。")),
          h("div", { className: "qbw-pi-head-actions" },
            h(Btn, {
              kind: "qbw-btn2", onClick: () => setOpen((v) => !v),
              title: "两边的展开/收起是联动的",
            }, open ? "收起" : "展开"),
            open ? h(Btn, { kind: "qbw-btn2", onClick: () => void load(), disabled: !!localBusy }, "刷新") : null)),
        err ? h("div", { className: "qbw-err", style: { margin: "0 var(--qbw-space-3) var(--qbw-space-2)" } }, err) : null,
        data?.upgradeRequired
          ? h("div", { className: "qbw-err", style: { margin: "0 var(--qbw-space-3) var(--qbw-space-2)" } },
            "提示词数据版本过旧，升级后才能继续使用。",
            h("details", { style: { marginTop: "var(--qbw-space-1)" } },
              h("summary", { style: { cursor: "pointer" } }, "升级方法（给助手看）"),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
                "请让助手在角色目录运行升级脚本，完成后刷新本页。",
                h("code", { style: { display: "block", marginTop: "var(--qbw-space-1)", whiteSpace: "pre-wrap", wordBreak: "break-all" } },
                  "node scripts/upgrade-prompt-modules.mjs --dir <角色目录> --apply"),
                `当前数据版本：${data.registryVersion ?? "?"}`)))
          : null,
        open ? h("div", { className: "qbw-pi-body" },
          h("div", { className: "qbw-pi-toolbar" },
            h("div", { className: "qbw-pi-toolbar-row qbw-pi-tabs" },
              h("div", { className: "qbw-seg" },
                ...PROMPT_PLATFORMS.map(([id, label]) => h("button", {
                  key: id, type: "button", className: platform === id ? "on" : "",
                  onClick: async () => {
                    // P64-R4：语言模式有没保存的正文时，换板块/换页签前先问一句。
                    if (view === "language" && !(await guardLanguageDraft())) return;
                    setPlatform(id); setScenario(""); setSourceFilter("all"); setTypeFilter("all"); setPresetId(""); setEditing(""); setEditorExpanded(false); setPresetEditing(""); setPresetDiff(null); setLanguageDefault(""); languageInitRef.current = false;
                  },
                }, label))),
              h("div", { className: "qbw-seg qbw-pi-view" },
                h("button", {
                  type: "button", className: view === "segments" ? "on" : "",
                  onClick: async () => { if (view !== "language") { setView("segments"); return; } if (!(await guardLanguageDraft())) return; setView("segments"); },
                }, "注入层"),
                h("button", {
                  type: "button", className: view === "preset" ? "on" : "",
                  onClick: async () => { if (view !== "language") { setView("preset"); return; } if (!(await guardLanguageDraft())) return; setView("preset"); },
                }, "系统预设"),
                platform === "qq" || platform === "bili"
                  ? h("button", { type: "button", className: view === "language" ? "on" : "", onClick: () => setView("language") }, "语言模式")
                  : null)),
            h("div", { className: "qbw-pi-toolbar-row qbw-pi-tools" },
              ...(view === "segments" ? segmentTools : view === "preset" ? presetTools : languageTools))),
          view === "segments" && showCustom ? h("div", { className: "qbw-pi-custom" },
            h("div", { className: "qbw-hint" }, "默认指针化，正文按需读；正文只支持纯文本。",
              h(HoverHint, {
                text: "指针 = 提示词里只出现标题 + 指引 + home_prompt 地址，正文不进上下文；内联 = 正文直接进提示词。作用域选“全局”会出现在六个板块。变量模块要由代码按 PROMPT-MODULES-SPEC 注册，页面不提供变量绑定。",
              })),
            h("div", { className: "qbw-pi-form" },
              h("input", {
                className: "qbw-input", placeholder: "名字（2~40 字，例如：群规补充 / 固定开场）",
                value: customTitle, onChange: (e) => setCustomTitle(e.target.value),
              }),
              h("select", { className: "qbw-input", value: customScope, onChange: (e) => setCustomScope(e.target.value) },
                h("option", { value: "platform" }, "只在本板块"),
                h("option", { value: "global" }, "全局（六板块共享）")),
              h("select", { className: "qbw-input", value: customInject, onChange: (e) => setCustomInject(e.target.value) },
                h("option", { value: "pointer" }, "指针（推荐）"),
                h("option", { value: "inline" }, "内联")),
              h("textarea", {
                className: "qbw-textarea", rows: 3, placeholder: "纯文本正文（指针模式下不会内联，模型需要时按需读）",
                value: customBody, onChange: (e) => setCustomBody(e.target.value),
              }),
              h("input", {
                className: "qbw-input", placeholder: "指引词（指针旁边的小字，例如：先看群规）",
                value: customGuide, onChange: (e) => setCustomGuide(e.target.value),
              }),
              h("div", { className: "qbw-actions", style: { marginTop: 0, paddingTop: 0, borderTop: 0 } },
                h(Btn, { kind: "qbw-btn2", onClick: addCustom, disabled: !!localBusy || !customTitle.trim() }, "新建"),
                h(Btn, { kind: "qbw-btn3", onClick: () => setShowCustom(false), disabled: !!localBusy }, "取消")))) : null,
          view === "language"
            ? (data
              ? languagePanel
              : h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-3)" } }, localBusy ? "读取中…" : "还没有读取到语言模式。"))
            : view === "preset"
            ? (data
              ? h("div", null, hardBoundaryPanel, presetPanel)
              : h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-3)" } }, localBusy ? "读取中…" : "还没有读取到预设。"))
            : (data
            ? (visible.length
              ? h("div", { className: "qbw-pi-list qbw-pi-flat" },
                h("div", { className: "qbw-pi-flat-head" },
                  h("span", { className: "qbw-hint" }, "序号 = 清单位置"),
                  h("span", { className: "qbw-hint" },
                    `当前：${previewScenarioLabel || "默认场景"} · ${turn === "continue" ? "续接" : "首次"}${platform === "qq" ? ` · ${scene === "private" ? "私聊" : "群聊"}` : ""}`),
                  h(HoverHint, {
                    label: "状态说明",
                    text: "序号 = 清单位置；分组标题按 groupLabel 插入，序号仍连续。进正文 = 这段自己的正文会拼进提示词，改它立即生效。本场景不注入 = 当前选中的场景不匹配这段。共享/独立 = 全局段默认六板块共用，独立后只影响本板块。工具指针只显示工具/回读指针行。上方九节摘要按脊梁九节统计已启用段；不在九节里的自定义段落在“自定义附录”。",
                  })),
                sectionSummary.length
                  ? h("div", { className: "qbw-pi-section-summary" },
                    ...sectionSummary.map((item) => h("span", { className: "qbw-chip", key: item.index, title: `第 ${item.index} 节 · ${item.count} 段` },
                      `${item.index} ${item.label} ${item.count}`)),
                    otherSectionCount
                      ? h("span", { className: "qbw-chip", title: "不在九节里的自定义段" }, `自定义附录 ${otherSectionCount}`)
                      : null)
                  : null,
                ...groupedVisible.flatMap((group, groupIndex) => [
                  h("div", { className: "qbw-pi-group-head", key: `group-${groupIndex}` },
                    h("b", null, `${group.label}${group.continued ? " · 续" : ""}`),
                    h("span", { className: "qbw-hint" }, `${group.items.length} 段`)),
                  ...group.items.map(renderSegmentRow),
                ]),
                otherVisible.length
                  ? h("details", { className: "qbw-pi-others", key: "others" },
                    h("summary", null, `其他段（${otherVisible.length}）`),
                    h("div", { className: "qbw-pi-others-list" }, ...otherVisible.map(renderSegmentRow)))
                  : null)
              : h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-3)" } }, "没有匹配的段；换个搜索词。"))
            : h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-3)" } }, localBusy ? "读取中…" : "还没有读取到提示词段。")),
        ) : null,
        editorExpanded && editingSeg
          ? h("div", {
            className: "qbw-pi-editor-overlay",
            onClick: () => setEditorExpanded(false),
          },
            h("div", {
              className: "qbw-pi-editor-pop",
              onClick: (e) => e.stopPropagation(),
            },
              h("div", { className: "qbw-pi-editor-head" },
                h("b", null, `编辑：${editingSeg.title}`),
                h("span", { className: "qbw-hint" }, "大编辑只改正文；模块名/指引词在行内改"),
                h(Btn, { kind: "qbw-btn3", onClick: () => setEditorExpanded(false) }, "收起")),
              h("textarea", {
                className: "qbw-textarea qbw-pi-editor-area",
                value: draftBody,
                placeholder: editingSeg.type === 5
                  ? "指针行；工具名/回读地址别删"
                  : (editingSeg.kind === "dynamic" ? "写模板；运行时值用对应的 {{变量}}" : "这一段要说什么"),
                onChange: (e) => setDraftBody(e.target.value),
              }),
              h("div", { className: "qbw-hint" },
                editingSeg.type === 5
                  ? "工具指针：正文不内联；这里是指针措辞。工具名/回读地址要保留。"
                  : "保存后下一次唤醒生效；清空 = 回出厂正文。"),
              h("div", { className: "qbw-actions" },
                h(Btn, { kind: "qbw-btn2", onClick: () => saveEdit(editingSeg), disabled: !!localBusy }, "保存"),
                h(Btn, { kind: "qbw-btn3", onClick: cancelEdit, disabled: !!localBusy }, "取消"))))
          : null);
    }

    /** 最终提示词预览：系统预设（含角色覆盖）+ 注入层；按 entries 分块，与左侧同号。
     *  数据由 PromptWorkspace 统一拉取（和注入卡共用同一份 ids/顺序），这里只负责显示。 */
    function FinalPromptPreviewCard({
      platform, scenario = "", turn = "first", scene = "private", presetId = "", meta, preview, segments = [], layout = [], err = "", busy = false,
      open = true, onToggle, onRefresh, onExpand, activeId, onActive, toast,
    }) {
      const presetText = meta?.effectivePreset ?? meta?.presetReference ?? "";
      const hardText = String(meta?.hardBoundary?.body ?? "");
      const layerText = preview?.preview?.text ?? "";
      const presetChanged = Number(meta?.presetChanged ?? meta?.preset?.changed ?? 0) || 0;
      const presetBlock = String(meta?.presetOverrideBlock ?? meta?.preset?.overrideBlock ?? "");
      const platformLabel = PROMPT_PLATFORMS.find(([id]) => id === platform)?.[1] || platform;
      // P55-R8：只显示场景中文名（后端回传 scenarioLabel），不露 stage/event 原始键。
      const scenarioText = preview?.scenarioLabel || scenario || "默认场景";
      const turnText = (preview?.turn || turn) === "continue" ? "续接" : "首次";
      const sceneText = platform === "qq" ? (preview?.scene || scene) === "private" ? "私聊" : "群聊" : "";
      const layerLabel = `注入层 · ${scenarioText} · ${turnText}${sceneText ? ` · ${sceneText}` : ""}`;
      const bothText = `${hardText ? `【共用硬边界】\n${hardText}\n\n` : ""}【系统预设${presetBlock ? "（含覆盖）" : "（只读）"}】\n${presetText || "（读不到预设原文）"}\n\n【${layerLabel}】\n${layerText || "（空）"}`;
      const parts = Array.isArray(preview?.preview?.parts) ? preview.preview.parts : [];
      const addressParts = parts.filter((part) => part.address === true);
      const partsById = new Map(parts.map((part) => [part.id, part]));
      // 兼容旧接口：没有 entries 时按 parts 的顺序补一份。
      const entries = Array.isArray(preview?.entries) && preview.entries.length
        ? preview.entries
        : parts.map((part, index) => ({
          id: part.id, title: part.title, step: index + 1, chars: part.chars, status: "injected",
        }));
      const entryById = new Map(entries.map((entry) => [entry.id, entry]));
      const skippedById = new Map(
        (Array.isArray(preview?.skipped) ? preview.skipped : []).map((item) => [item.id, item]),
      );
      const segmentById = new Map((Array.isArray(segments) ? segments : []).map((seg) => [seg.id, seg]));
      // 右侧和左侧共用 layout：每个位置都出一块，没进正文的也保留号，不跳号。
      const layoutIds = Array.isArray(layout) ? layout : [];
      const extraIds = entries.map((entry) => entry.id).filter((id) => !layoutIds.includes(id));
      const orderedIds = layoutIds.length ? [...layoutIds, ...extraIds] : entries.map((entry) => entry.id);
      const rows = orderedIds.map((id, index) => {
        const entry = entryById.get(id) || null;
        const seg = segmentById.get(id) || null;
        if (!entry && !seg) return null;
        const trim = entry?.status === "trimmed";
        const status = !seg || seg.enabled !== false
          ? (entry?.status || skippedById.get(id)?.reason || "skipped")
          : "closed";
        return {
          id, entry, seg, status, trim,
          address: entry?.address === true || seg?.inject === "address",
          skip: skippedById.get(id) || null,
          part: partsById.get(id) || null,
          title: entry?.title || seg?.title || id,
          chars: entry?.chars || partsById.get(id)?.chars || 0,
          num: String(index + 1).padStart(2, "0"),
          type: Number(seg?.type || 0),
          pointer: seg?.pointer || null,
        };
      }).filter(Boolean);
      const reasonLabel = (row) => {
        if (row.address) return "按需读（实际只注入地址）";
        if (row.status === "closed") return "已关闭";
        if (row.entry) return statusLabel(row.entry.status);
        if (row.skip?.reason === "stage") return "只在其他场景";
        if (row.skip?.reason === "event") return "本场景不注入";
        if (row.skip?.reason === "exclude") return "本模式不注入";
        return "不注入";
      };
      const rowText = (row) => {
        if (row.entry) {
          return row.status === "trimmed"
            ? "（被预算裁掉，不注入）"
            : (row.part?.text ?? (row.status === "empty" ? "（这一段当前不产生内容）" : "（运行时生成）"));
        }
        if (row.status === "closed") return "（这一段已关闭）";
        if (row.skip?.reason === "stage") return "（本场景不出现）";
        if (row.skip?.reason === "event") return "（本场景不注入）";
        if (row.skip?.reason === "exclude") return "（本模式不注入）";
        return "（这段这次不进正文）";
      };
      const trimmed = Array.isArray(preview?.preview?.trimmed) ? preview.preview.trimmed : [];
      const missing = Array.isArray(preview?.preview?.missing) ? preview.preview.missing : [];
      // P45-R8：按九节分组；未知自定义段收进“自定义附录”，序号仍连续。
      const sectionGroups = [];
      for (const row of rows) {
        const section = spineSectionOfUi(row.id);
        const key = section ? section.index : 99;
        let group = sectionGroups.find((item) => item.key === key);
        if (!group) {
          group = {
            key,
            index: section ? section.index : 0,
            label: section ? section.label : "自定义附录",
            rows: [],
          };
          sectionGroups.push(group);
        }
        group.rows.push(row);
      }
      const partRefs = useRef({});
      useEffect(() => {
        if (!activeId) return;
        const el = partRefs.current[activeId];
        if (el?.scrollIntoView) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
      }, [activeId]);
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(bothText);
          toast?.("✓ 已复制整条提示词");
        } catch {
          toast?.("✗ 复制失败；可以手动选中预览框复制");
        }
      };
      const statusLabel = (status) => PART_STATUS_LABELS[status] || status;
      return h("div", { className: "qbw-card qbw-final-preview" },
        h("div", { className: "qbw-fp-head" },
          h("h4", { className: "qbw-pi-title" }, "最终提示词预览",
            h("span", { className: "qbw-badge ok" }, `${platformLabel} · ${scenarioText} · ${turnText}${sceneText ? ` · ${sceneText}` : ""}`),
            h(HoverHint, {
              label: "最终提示词说明",
              text: "预览 = 系统预设（含角色级覆盖）+ 注入层（按当前顺序）。序号和左边一致；每段显示当前真实文字；令牌与 6 位验证码打码，12 位码只显示「等主人私聊发码」。标「按需读 / 实际按指针注入」的段运行时只注入地址，正文在这里展开供查看。事件段只有选中的事件才进正文。类型胶囊只写 全文/指针/模板/短值/工具，不带编号；工具指针只显示工具/回读指针行，正文不内联。QQ 已取消固定规则指针；群聊/私聊只切换预览样例（qq-head/qq-status 与群专属行），不影响运行时。",
            })),
          h("div", { className: "qbw-fp-actions" },
            onToggle
              ? h(Btn, {
                kind: "qbw-btn2", onClick: onToggle,
                title: "两边的展开/收起是联动的",
              }, open ? "收起预览" : "展开预览")
              : null,
            open && onExpand
              ? h(Btn, { kind: "qbw-btn3", onClick: onExpand, title: "展开左边的提示词注入，切换板块/时机" }, "换板块")
              : null,
            open
              ? h(Btn, {
                kind: "qbw-btn2",
                onClick: onRefresh,
                disabled: busy,
              }, busy ? "刷新中…" : "刷新预览")
              : null,
            open ? h(Btn, { kind: "qbw-btn3", onClick: copy }, "复制") : null)),
        open ? h("div", { className: "qbw-fp-body" },
          err ? h("div", { className: "qbw-err" }, err) : null,
          meta || preview
            ? h("div", { className: "qbw-fp-content" },
              h("div", { className: "qbw-fp-stats" },
                h("span", { className: "qbw-fp-stat" }, "总 ", h("b", null, String(bothText.length)), " 字"),
                h("span", { className: "qbw-fp-stat" }, "硬边界 ", h("b", null, String(hardText.length)), " 字"),
                h("span", { className: "qbw-fp-stat" }, "预设 ", h("b", null, String(presetText.length)), " 字",
                  presetBlock ? h("i", null, " · 含覆盖") : null),
                presetChanged
                  ? h("span", { className: "qbw-fp-stat" }, "覆盖 ", h("b", null, String(presetChanged)), " 节")
                  : null,
                h("span", { className: "qbw-fp-stat" }, "注入 ", h("b", null, String(layerText.length)), " 字"),
                addressParts.length
                  ? h("span", { className: "qbw-fp-stat" }, "按需读 ", h("b", null, String(addressParts.length)), " 段")
                  : null,
                h("span", { className: "qbw-fp-stat" }, "场景 ", h("b", null, scenarioText)),
                h("span", { className: "qbw-fp-stat" }, "时机 ", h("b", null, turnText)),
                sceneText ? h("span", { className: "qbw-fp-stat" }, "样例 ", h("b", null, sceneText)) : null),
              trimmed.length ? h("div", { className: "qbw-hint" }, `因预算被裁：${trimmed.join("、")}`) : null,
              missing.length
                ? h("div", { className: "qbw-hint qbw-pi-note-warn" },
                  `有 ${missing.length} 个变量当前没有值：${missing.join("、")}（运行时会填；预览不填）`)
                : null,
              presetBlock
                ? h("details", { className: "qbw-pi-ref" },
                  h("summary", null, `看运行时覆盖块（${presetBlock.length} 字）`),
                  h("pre", null, presetBlock))
                : null,
              rows.length
                ? h("div", { className: "qbw-fp-parts" },
                  ...sectionGroups.map((group) => h("div", { className: "qbw-fp-section", key: `section-${group.key}` },
                    h("div", { className: "qbw-fp-section-head" },
                      h("span", { className: "qbw-fp-section-idx" }, group.index ? String(group.index) : "附"),
                      h("b", null, group.label),
                      h("span", { className: "qbw-badge" }, `${group.rows.length} 段`)),
                    ...group.rows.map((row) => h("div", {
                      key: row.id,
                      ref: (el) => { partRefs.current[row.id] = el; },
                      "data-part-id": row.id,
                      className: "qbw-fp-part" + (activeId === row.id ? " active" : "")
                        + (row.status === "empty" ? " empty" : "")
                        + (row.trim ? " trimmed" : "")
                        + (row.type === 2 || row.type === 5 ? " pointer" : "")
                        + (row.address ? " address" : "")
                        + (!row.entry ? " skipped" : ""),
                      onClick: () => onActive?.(row.id),
                    },
                      h("div", { className: "qbw-fp-part-head" },
                        h("span", { className: "qbw-fp-num" }, row.num),
                        h("b", null, row.title),
                        row.type
                          ? h("span", {
                            className: `qbw-chip qbw-type t${row.type}`,
                            title: PROMPT_TYPE_HINTS[row.type] || "类型",
                          }, PROMPT_TYPE_LABELS[row.type] || "")
                          : null,
                        row.address
                          ? h("span", { className: "qbw-chip soft", title: "运行时只注入地址；这里展开全文供查看" }, "实际按指针注入")
                          : null,
                        h("span", { className: "qbw-hint" },
                          `${row.chars || 0} 字 · ${reasonLabel(row)}`)),
                      h("div", { className: "qbw-fp-part-text" }, rowText(row)))))))
                : h("div", { className: "qbw-hint" }, "这个时机没有可显示的段。"))
            : h("div", { className: "qbw-hint" }, busy ? "拼装中…" : "读取中…")) : null);
    }

    /** 角色卡页的提示词工作区：左边注入卡 + 右边最终预览，默认都展开、一起收起/展开。
     *  预览数据在这里统一拉：注入卡拿 entries 做编号，预览卡拿同一份做分块。 */
    function PromptWorkspace({ busy, setBusy, toast, goTab, initialOpen = true, initialPlatform = "main" }) {
      const [open, setOpen] = useState(initialOpen);
      const [platform, setPlatform] = useState(initialPlatform);
      const [scenario, setScenario] = useState("");
      const [turn, setTurn] = useState("first");
      const [scene, setScene] = useState("private");
      const [presetId, setPresetId] = useState("");
      const [refreshKey, setRefreshKey] = useState(0);
      const [activeId, setActiveId] = useState("");
      const [preview, setPreview] = useState(null);
      const [meta, setMeta] = useState(null);
      const [previewErr, setPreviewErr] = useState("");
      const [previewBusy, setPreviewBusy] = useState(false);
      const first = useRef(true);
      const bump = useCallback(() => setRefreshKey((v) => v + 1), []);
      const loadPreview = useCallback(async () => {
        setPreviewBusy(true);
        setPreviewErr("");
        try {
          // 先拿场景表/默认场景，再按场景预览：请求里永远带 scenario（页面不用自己记默认表）。
          const qs = new URLSearchParams({ platform });
          if (presetId) qs.set("preset", presetId);
          if (scenario) qs.set("scenario", scenario);
          if (turn) qs.set("turn", turn);
          const m = await api(`/prompt-modules?${qs.toString()}`);
          if (m.ok === false) throw new Error(`${m.error || "读取预设失败"}${m.hint ? `；${m.hint}` : ""}`);
          const scenarioId = scenario || m.defaultScenario || "";
          const p = await api("/prompt-modules", {
            method: "POST",
            body: {
              platform,
              ...(presetId ? { preset: presetId } : {}),
              action: "preview",
              ...(scenarioId ? { scenario: scenarioId } : {}),
              turn,
              ...(platform === "qq" ? { scene } : {}),
            },
          });
          if (p.ok === false) throw new Error(`${p.error || "拼装注入层失败"}${p.hint ? `；${p.hint}` : ""}`);
          setMeta(m);
          setPreview(p);
        } catch (e) {
          setPreviewErr(`读取最终提示词失败：${e.message}`);
        } finally {
          setPreviewBusy(false);
        }
      }, [platform, scenario, turn, scene, presetId]);
      useEffect(() => {
        if (first.current) { first.current = false; void loadPreview(); return undefined; }
        const timer = setTimeout(() => { void loadPreview(); }, 250);
        return () => clearTimeout(timer);
      }, [loadPreview, refreshKey]);
      const changePlatform = (next) => {
        setPlatform(next);
        setScenario("");
        setScene("private");
        setPresetId("");
        setActiveId("");
        setPreview(null);
        setMeta(null);
        bump();
      };
      // 场景可能属于另一个面：选了就一起切面。面从场景 id 前缀/后端场景表来，UI 不抄列表。
      const changeScenario = (next) => {
        const hit = (Array.isArray(meta?.scenarios) ? meta.scenarios : []).find((item) => item.id === next);
        const nextPlatform = hit?.platform || String(next || "").split(":")[0];
        if (nextPlatform && nextPlatform !== platform) setPlatform(nextPlatform);
        setScenario(next);
        setActiveId("");
        setPreview(null);
        bump();
      };
      return h("div", { className: "qbw-prompt-workspace" },
        h(PromptInjectionCard, {
          busy, setBusy, toast, goTab,
          open, onOpenChange: setOpen,
          platform,
          onPlatformChange: changePlatform,
          scenario,
          onScenarioChange: changeScenario,
          turn,
          onTurnChange: (next) => { setTurn(next); setActiveId(""); setPreview(null); bump(); },
          scene,
          onSceneChange: (next) => { setScene(next); setActiveId(""); setPreview(null); bump(); },
          presetId,
          onPresetIdChange: (next) => { setPresetId(next); setActiveId(""); bump(); },
          preview,
          activeId,
          onActive: setActiveId,
          onChanged: bump,
        }),
        h(FinalPromptPreviewCard, {
          platform,
          scenario,
          turn,
          scene,
          presetId,
          meta,
          preview,
          segments: meta?.segments ?? [],
          layout: meta?.layout ?? [],
          err: previewErr,
          busy: previewBusy,
          open,
          onToggle: () => setOpen((v) => !v),
          onRefresh: bump,
          onExpand: () => setOpen(true),
          activeId,
          onActive: setActiveId,
          toast,
        }));
    }
