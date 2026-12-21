/* ============================================================================
 * 16h-tools —— 「工具」页（P77-S6 重做）：先选系统，再看场景 → 实际最终可见工具定义
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 唯一数据源：GET /api/tools（src/tool-surface-view.js ← src/tool-surface-runtime.js 的唯一求值函数）。
 * 页面不再手抄任何工具名单/计数：旧 MAIN_RAW / PAINT_RAW / TOOL_SWITCH_GROUPS / KPI 手抄卡片全部退役。
 * 这里只做三件事：看（所选场景默认只列“将拿到”的工具；可切换同时看被隐藏的及原因）、
 * 改（只列与工具面同源对账后确实生效的开关，走既有 set/底部保存条）、说清生效时机
 * （按当前已保存配置预演；MCP schema 要完全重启 DSH 才更新；守卫/调用期另有标注）。
 * ========================================================================== */
    /** 来源短标签（仅展示；数据来自 API 的 source/sourceLabel）。 */
    const TOOLS_SOURCE_SHORT = { "genzai-mcp": "主服务", "paint-mcp": "画画", host: "宿主内置" };
    /** 分组键：同组工具排在一起；顺序按 API 返回的工具顺序。 */
    function toolsGroupByPurpose(list) {
      const order = [];
      const map = {};
      for (const tool of list) {
        const key = `${tool.source}|${tool.group || "other"}`;
        if (!map[key]) { map[key] = { key, label: tool.groupLabel || tool.group || "其它", source: tool.source, items: [] }; order.push(key); }
        map[key].items.push(tool);
      }
      return order.map((key) => map[key]);
    }
    /** 开关草稿值：从当前页面草稿 cfg 读（未写过的键按已保存视图的生效值）。 */
    function toolsSwitchDraft(cfg, item) {
      const keys = String(item.path || "").split(".").filter(Boolean);
      const raw = getPath(cfg ?? {}, keys);
      if (item.kind === "select") return raw == null || raw === "" ? item.value : String(raw);
      if (raw === undefined || raw === null) return Boolean(item.value);
      return raw !== false;
    }
    /** 键盘切换 tab（←/→/Home/End）；离线测试里 document 可能是桩，取不到就只改选中。 */
    function toolsMoveTab(event, ids, currentId, onSelect) {
      const key = event && event.key;
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
      const idx = Math.max(0, ids.indexOf(currentId));
      let next = idx;
      if (key === "ArrowRight") next = (idx + 1) % ids.length;
      else if (key === "ArrowLeft") next = (idx - 1 + ids.length) % ids.length;
      else if (key === "Home") next = 0;
      else if (key === "End") next = ids.length - 1;
      const targetId = ids[next];
      if (event.preventDefault) event.preventDefault();
      onSelect(targetId);
      try {
        const el = document.getElementById(`tools-tab-${targetId}`);
        if (el && typeof el.focus === "function") el.focus();
      } catch {}
    }
    function toolsErrText(e) {
      if (!e) return "读不到工具面";
      return String(e.message || e.error || e || "读不到工具面");
    }
    function toolsErrHint(e) {
      if (e && typeof e === "object") {
        if (e.hint) return String(e.hint);
        if (e.code) return `错误码：${e.code}`;
      }
      return "先确认桥接在跑；仍读不到就完全重启 DSH。";
    }

    function ToolsTab({ cfg, set, overview, busy, toast, reload, goTab }) {
      const [view, setView] = useState(null);
      const [loading, setLoading] = useState(true);
      const [err, setErr] = useState(null);
      const [systemId, setSystemId] = useState("main");
      const [sceneId, setSceneId] = useState("main");
      const [showHidden, setShowHidden] = useState(false);

      const load = useCallback(async (silent = false) => {
        if (!silent) setLoading(true);
        try {
          const next = await api("/tools");
          if (!next || !Array.isArray(next.systems) || !next.systems.length) {
            throw Object.assign(new Error("工具面返回为空（没有 systems）"), { code: "TOOLS_VIEW_EMPTY", hint: "确认插件与工具视图同版本；重启 DSH 后再试。" });
          }
          setView(next);
          setErr(null);
        } catch (e) {
          setErr(e);
        } finally {
          if (!silent) setLoading(false);
        }
      }, []);

      useEffect(() => { void load(); }, [load]);

      const systems = Array.isArray(view?.systems) ? view.systems : [];
      const activeSystem = systems.find((item) => item.id === systemId) || systems[0] || null;
      const scenes = Array.isArray(activeSystem?.scenes) ? activeSystem.scenes : [];
      const activeScene = scenes.find((item) => item.id === sceneId) || scenes[0] || null;

      if (!view && loading) {
        return h("div", { className: "qbw-page qbw-tools-page" }, h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "正在读取工具面…")));
      }
      if (!view && err) {
        return h("div", { className: "qbw-page qbw-tools-page" },
          h("div", { className: "qbw-card qbw-tools-error" },
            h(ErrorBar, { message: `工具面读取失败：${toolsErrText(err)}`, hint: toolsErrHint(err), onRetry: () => load(), retryText: "重新读取" })));
      }
      if (!view || !activeSystem || !activeScene) {
        return h("div", { className: "qbw-page qbw-tools-page" }, h("div", { className: "qbw-card" }, h(EmptyState, { title: "还没有可显示的工具面", when: "点「刷新」重新读取；仍为空就重启 DSH。" })));
      }

      const summary = activeScene.summary || { visibleCount: 0, hiddenCount: 0, totalCount: 0 };
      const visibleTools = activeScene.tools.filter((tool) => tool.visible);
      const hiddenTools = activeScene.tools.filter((tool) => !tool.visible);
      const shownHidden = showHidden ? hiddenTools : [];
      const groups = toolsGroupByPurpose([...visibleTools, ...shownHidden]);
      const systemIds = systems.map((item) => item.id);
      const sceneIds = scenes.map((item) => item.id);

      const selectSystem = (id) => {
        setSystemId(id);
        const sys = systems.find((item) => item.id === id);
        const first = sys && sys.scenes && sys.scenes[0];
        if (first) setSceneId(first.id);
      };

      const headCard = h("div", { className: "qbw-card qbw-tools-head" },
        h("div", { className: "qbw-tools-head-main" },
          h("div", { className: "qbw-tools-kicker" }, "工具"),
          h("h3", null, "先选系统，再看场景"),
          h("div", { className: "qbw-tools-headline", "data-tools-caveat": "saved-config-preview" }, view.caveat || "按当前已保存配置预演；完全重启 DSH 后 MCP schema 才实际更新。")),
        h("div", { className: "qbw-tools-head-actions" },
          h("span", { className: "qbw-badge", title: "已保存配置里的 socialV2.toolProfile（MCP 启动时读取）" }, `档位 ${view.toolProfile || "balanced"}`),
          h("span", { className: "qbw-badge", title: `MCP 已注册工具：genzai ${view.counts?.genzaiMcp ?? "—"} + paint ${view.counts?.paintMcp ?? "—"}` }, `MCP ${view.counts?.mcpRegistered ?? view.total ?? "—"} 个`),
          h(Btn, { kind: "qbw-btn2", onClick: () => load(true), disabled: loading, "data-tools-refresh": "1" }, loading ? "刷新中…" : "刷新")));

      const systemTabs = h("div", { className: "qbw-tools-systems", role: "tablist", "aria-label": "选择子系统" },
        systems.map((sys) => {
          const selected = sys.id === activeSystem.id;
          return h("button", {
            key: sys.id, type: "button", role: "tab", id: `tools-tab-${sys.id}`,
            "aria-selected": selected ? "true" : "false", tabIndex: selected ? 0 : -1,
            "data-tools-system": sys.id, "data-system-selected": selected ? "1" : "0",
            className: `qbw-tools-sys${selected ? " is-selected" : ""}`,
            title: `${sys.label} · ${sys.sceneIds ? sys.sceneIds.length : 1} 个场景`,
            onClick: () => selectSystem(sys.id),
            onKeyDown: (event) => toolsMoveTab(event, systemIds, sys.id, selectSystem),
          },
            h("span", { className: "qbw-tools-sys-name" }, sys.label),
            h("span", { className: "qbw-tools-sys-meta" }, `可见 ${sys.visibleCount} / 共 ${sys.totalCount}`),
            h("span", { className: "qbw-tools-sys-sub" }, `${sys.sceneIds ? sys.sceneIds.length : 1} 个场景 · ${sys.profile}`));
        }));

      const sceneTabs = h("div", { className: "qbw-tools-scenes", role: "tablist", "aria-label": `${activeSystem.label}的场景` },
        scenes.map((scene) => {
          const selected = scene.id === activeScene.id;
          return h("button", {
            key: scene.id, type: "button", role: "tab", id: `tools-tab-${scene.id}`,
            "aria-selected": selected ? "true" : "false", tabIndex: selected ? 0 : -1,
            "data-tools-scene": scene.id, "data-scene-selected": selected ? "1" : "0",
            className: `qbw-tools-scene${selected ? " is-selected" : ""}`,
            onClick: () => setSceneId(scene.id),
            onKeyDown: (event) => toolsMoveTab(event, sceneIds, scene.id, setSceneId),
          },
            h("span", { className: "qbw-tools-scene-name" }, scene.label),
            h("span", { className: "qbw-tools-scene-meta" }, `将拿到 ${scene.summary?.visibleCount ?? 0} · 隐藏 ${scene.summary?.hiddenCount ?? 0}`));
        }));

      const toolRows = (items) => items.map((tool) => {
        const reasonTitle = tool.hiddenReasons.map((reason) => `${reason.code}：${reason.label}`).join("\n");
        return h("li", {
          key: tool.fullName,
          className: `qbw-tools-item${tool.visible ? "" : " is-hidden"}`,
          "data-tools-tool": tool.fullName,
          "data-tools-visible": tool.visible ? "1" : "0",
          "data-tools-source": tool.source,
          "data-tools-server": tool.server,
          "data-tools-key": tool.key,
        },
          h("div", { className: "qbw-tools-item-name" },
            h("b", { title: tool.fullName }, tool.shortName),
            h("code", { title: tool.fullName }, tool.fullName)),
          h("div", { className: "qbw-tools-item-purpose" },
            h("span", { className: "qbw-tools-purpose-text" }, tool.purpose || "（注册描述为空）"),
            tool.note ? h("span", { className: "qbw-tools-item-note" }, tool.note) : null),
          h("div", { className: "qbw-tools-item-side" },
            h("div", { className: "qbw-tools-item-meta" },
              h("span", { className: `qbw-badge qbw-tools-src is-${tool.source}`, title: tool.sourceLabel || tool.source }, TOOLS_SOURCE_SHORT[tool.source] || tool.source),
              h("span", {
                className: `qbw-tools-restart${tool.needsRestart ? "" : " is-live"}`,
                title: tool.needsRestart ? "注册期/预设决定：要完全重启 DSH 才改变模型看到的工具定义" : "租约/守卫/回合条件：即时生效，不改 schema",
              }, tool.needsRestart ? "注册期 · 需重启 DSH" : "即时 · 守卫")),
            h("div", { className: "qbw-tools-item-status", title: reasonTitle || undefined },
              tool.visible
                ? h("span", { className: "qbw-badge ok qbw-tools-ok" }, "将拿到")
                : tool.hiddenReasons.map((reason) => h("span", {
                  key: reason.code, className: "qbw-badge qbw-tools-reason", "data-reason": reason.code, title: `${reason.code}：${reason.label}`,
                }, reason.label)))));
      });

      const groupNodes = groups.length
        ? groups.map((group) => {
          const vis = group.items.filter((tool) => tool.visible);
          const hid = group.items.filter((tool) => !tool.visible);
          return h("section", { key: group.key, className: "qbw-tools-group", "data-tools-group": group.key },
            h("div", { className: "qbw-tools-group-head" },
              h("h5", null, group.label),
              h("span", { className: "qbw-hint" }, `${vis.length} 个将拿到${hid.length ? ` · ${hid.length} 个被隐藏` : ""}`)),
            h("ul", { className: "qbw-tools-list" }, toolRows([...vis, ...hid])));
        })
        : [];

      const surface = h("section", {
        className: "qbw-card qbw-tools-surface", id: "tools-surface-panel", role: "tabpanel",
        "aria-labelledby": `tools-tab-${activeScene.id}`,
        "data-tools-panel": "1", "data-tools-scene-id": activeScene.id, "data-tools-profile": activeScene.profile,
      },
        h("div", { className: "qbw-tools-surface-head" },
          h("div", { className: "qbw-tools-surface-title" },
            h("h4", null, `${activeSystem.label} · ${activeScene.label}`),
            h("span", { className: "qbw-hint" }, activeScene.hint || "")),
          h("div", { className: "qbw-tools-surface-stats" },
            h("span", { className: "qbw-badge ok", "data-tools-count": "visible" }, `将拿到 ${summary.visibleCount}`),
            h("span", { className: "qbw-badge", "data-tools-count": "hidden" }, `隐藏 ${summary.hiddenCount}`),
            h("span", { className: "qbw-badge", "data-tools-count": "total" }, `共 ${summary.totalCount}`),
            h("label", { className: "qbw-tools-showhidden", title: "默认只看将拿到的工具；勾上后同组里追加被隐藏的工具与原因" },
              h("input", { type: "checkbox", "data-tools-show-hidden": "1", checked: showHidden, onChange: (event) => setShowHidden(event.target.checked) }),
              h("span", null, "同时看被隐藏及原因")))),
        h("div", { className: "qbw-tools-surface-body", role: "region", tabIndex: 0, "aria-label": `${activeSystem.label} ${activeScene.label} 工具清单` },
          visibleTools.length === 0 && !showHidden
            ? h(EmptyState, { title: "这个场景当前拿不到任何工具", when: activeScene.hint || "展开下方「同时看被隐藏及原因」查看原因。" })
            : null,
          visibleTools.length === 0 && showHidden ? h("div", { className: "qbw-hint qbw-tools-none-visible" }, "这个场景当前没有任何可见工具；下面是被隐藏的工具与原因。") : null,
          groupNodes,
          h("div", { className: "qbw-tools-surface-foot" },
            "按当前已保存配置预演；完全重启 DSH 后 MCP schema 才实际更新。执行期守卫在保存后下一次调用即生效（schema 可能仍是旧版本直到重启）。宿主内置工具按当前预设与已知宿主目录推算。")));

      const sw = view.switches || { groups: [], readOnly: [], effectiveCount: 0 };
      const switchRow = (item) => {
        const draft = toolsSwitchDraft(cfg, item);
        const changed = item.kind === "select" ? String(draft) !== String(item.value) : Boolean(draft) !== Boolean(item.value);
        const impactText = item.affectsCount > 0
          ? `影响 ${item.affectsCount} 个工具定义${item.affectsProfiles && item.affectsProfiles.length ? `（${item.affectsProfiles.join(" / ")}）` : ""}`
          : "不改变工具定义，只影响调用";
        return h("div", {
          key: item.path, className: `qbw-tools-swrow${changed ? " is-dirty" : ""}`,
          "data-tools-switch": item.path, "data-switch-kind": item.kind, "data-switch-timing": item.timing, "data-switch-dirty": changed ? "1" : "0",
        },
          h("div", { className: "qbw-tools-swlabel" },
            h("b", null, item.label),
            h("code", null, item.path),
            h("span", { className: "qbw-tools-swmeta" },
              h("span", { className: `qbw-badge qbw-timing is-${item.timing}` }, item.timingShort || "需重启 DSH"),
              h("span", null, impactText),
              changed ? h("span", { className: "qbw-badge warn" }, "未保存") : null),
            item.note ? h("span", { className: "qbw-hint qbw-tools-swnote" }, item.note) : null),
          h("div", { className: "qbw-tools-swctl" },
            item.kind === "select"
              ? h("select", {
                className: "qbw-select", "data-switch-select": item.path, "aria-label": item.label, value: draft,
                onChange: (event) => set && set(item.path, event.target.value),
              }, (item.options || []).map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label)))
              : h("label", { className: "qbw-tools-switchwrap", title: item.timingLabel || "" },
                h("input", {
                  type: "checkbox", className: "qbw-switch", "data-switch-input": item.path, "aria-label": item.label, checked: draft,
                  onChange: (event) => set && set(item.path, event.target.checked),
                }))));
      };

      const switchCard = h(CollapsibleCard, {
        id: "tools-switches", title: "工具开关（只列真正影响工具面的）",
        summary: `${sw.effectiveCount ?? 0} 个生效开关 · 保存 + 重启 DSH 才更新模型定义`,
        defaultCollapsed: true, className: "qbw-tools-switches",
      },
        h("div", { className: "qbw-tools-switch-lead" },
          h("span", { className: "qbw-hint" }, "与运行时同一份映射动态对账：只列真的会让某个工具出现/消失（或调用期 403）的开关。"),
          h("span", { className: "qbw-hint" }, "改完点底部「保存并生效」写入配置；MCP 工具定义（schema）要完全重启 DSH 后才更新，守卫即时的已逐项标注。"),
          (sw.readOnly || []).map((item) => h("span", { key: item.label, className: "qbw-tools-readonly", "data-tools-readonly": "1" }, `${item.label}：${item.value}（${item.note}）`)),
          sw.dropped && sw.dropped.length ? h("span", { className: "qbw-hint", "data-tools-dropped": String(sw.dropped.length) }, `已隐藏 ${sw.dropped.length} 个对工具面无影响的失效键`) : null),
        (sw.groups || []).map((group) => h("section", { key: group.title, className: "qbw-tools-swgroup", "data-tools-swgroup": group.title },
          h("div", { className: "qbw-tools-swgroup-head" }, h("h5", null, group.title), h("span", { className: "qbw-badge" }, String(group.items.length))),
          h("div", { className: "qbw-tools-swlist" }, group.items.map(switchRow)))));

      const noteItems = [
        ["数据真源", "GET /api/tools 走服务端唯一求值函数；名单来自真实注册源码生成的注册表（genzai 87 + paint 4），不是页面手抄。"],
        ["生效时机", "MCP 工具定义（schema）在 MCP 进程启动时注册：改配置后要完全重启 DSH 才更新；执行期守卫读已保存配置，下一次调用即生效；QQ 三个发送开关只在调用期 403，不隐藏工具定义。"],
        ["隐藏原因", "注册期：profile 白名单 / 工具档位 / socialV2.tools.* / 能力开关 / 本地文字逐角色开关；宿主：预设未挂载；动态：CUA 租约、生命睡眠、自选任务/自主意图回合（后三者只拦截调用，schema 不变）。"],
      ];
      const reasonLegend = Object.entries(view.reasonLabels || {}).filter(([code]) => code !== "qq-legacy-closure");
      const noteCard = h(CollapsibleCard, {
        id: "tools-notes", title: "口径与隐藏原因码", summary: "同源求值 · 保存预演 vs DSH 重启后生效",
        defaultCollapsed: true, className: "qbw-tools-notes",
      },
        h("dl", { className: "qbw-tools-notes" }, noteItems.map(([term, text]) => h("div", { key: term, className: "qbw-tools-note-row" }, h("dt", null, term), h("dd", null, text)))),
        h("div", { className: "qbw-tools-reasons" }, reasonLegend.map(([code, label]) => h("span", { key: code, className: "qbw-tools-legend" }, h("code", null, code), h("span", null, label)))),
        h("div", { className: "qbw-tools-note-tools" },
          h("span", { className: "qbw-hint" }, `工具代际 ${view.toolGeneration ?? "—"} · 前缀 ${view.prefix} / ${view.paintPrefix}`)));

      return h("div", { className: "qbw-page qbw-tools-page" },
        err ? h(ErrorBar, { message: `工具面刷新失败：${toolsErrText(err)}`, hint: toolsErrHint(err), onRetry: () => load(true), retryText: "刷新" }) : null,
        headCard,
        systemTabs,
        sceneTabs,
        surface,
        switchCard,
        noteCard);
    }
