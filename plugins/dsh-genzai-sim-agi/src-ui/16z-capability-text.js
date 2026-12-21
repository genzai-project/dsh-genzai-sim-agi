/* ============================================================================
 * 16z-capability-text —— 「文字」能力页（P76-FIX-S1）
 * 文字模型统一在 DSH 配置：本页只读 DSH 实时目录/健康（只展示已加载、有真实模型的提供方），查看原因、显式测试、调整文字分配，
 * 并管理项目自己的 Qwen4 受控启动器（默认按需自动启动；可手动启动/停止/重启；可选随 DSH 启动常驻，默认关）。
 * 旧 Ollama 设置/sync 主路径已停用，旧配置只读留档；旧 genzai-* 路由别名不再作为提供方出现。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要手改产物。
 * ========================================================================== */
    const CAPABILITY_TEXT_ID = "text";
    const CAPABILITY_TEXT_POLL_MS = 10000;

    async function capabilityTextPost(body, fallback) {
      try {
        const response = await api("/local-text", { method: "POST", body });
        if (!response || typeof response !== "object") {
          return { ok: false, code: "LOCAL_TEXT_BAD_RESPONSE", error: fallback || "服务返回格式不对", hint: "稍后重试；若一直失败请看诊断日志" };
        }
        return response;
      } catch (error) {
        return {
          ok: false,
          code: (error && error.code) || "LOCAL_TEXT_FAILED",
          error: (error && error.message) || fallback || "操作失败",
          hint: (error && error.hint) || "",
        };
      }
    }

    async function capabilityTextAction(action, payload, fallback) {
      const response = await capabilityTextPost({ action, ...(payload || {}) }, fallback);
      if (response.ok === false) return response;
      return { ok: true, data: response };
    }

    function registerTextCapabilityActions() {
      if (typeof registerCapabilityActions !== "function") return;
      registerCapabilityActions({
        "text/refresh": () => capabilityTextAction("refresh", {}, "重新检测失败"),
        "text/test": ({ payload }) => capabilityTextAction("test", {
          provider: payload && payload.provider, model: payload && payload.model,
          ...(payload && payload.confirmPaid === true ? { confirmPaid: true } : {}),
        }, "测试失败"),
        "text/assign": ({ payload }) => capabilityTextAction("assignments", {
          textAssignments: payload && payload.textAssignments && typeof payload.textAssignments === "object" ? payload.textAssignments : {},
        }, "保存文字分配失败"),
        "text/launcher": ({ payload }) => capabilityTextAction("launcher", payload || {}, "保存启动设置失败"),
        "text/launcher-run": ({ payload }) => capabilityTextAction("launcher-run", {}, "启动 Qwen4 失败"),
        "text/launcher-stop": ({ payload }) => capabilityTextAction("launcher-stop", {}, "停止 Qwen4 失败"),
        "text/launcher-restart": ({ payload }) => capabilityTextAction("launcher-restart", {}, "重启 Qwen4 失败"),
      });
    }

    function capabilityTextModelTone(model) {
      if (!model) return "";
      if (model.state === "ready") return "ok";
      if (model.state === "unavailable") return "warn";
      return "warn";
    }

    function capabilityTextDecode(value) {
      if (!value || value === "default") return "default";
      const at = String(value).indexOf("::");
      if (at < 0) return "default";
      return { provider: String(value).slice(0, at), model: String(value).slice(at + 2) };
    }

    function capabilityTextPhase(launcher) {
      const runtime = (launcher && launcher.runtime) || null;
      const phase = runtime && runtime.phase ? runtime.phase : "idle";
      if (phase === "starting") return { key: "starting", label: "启动中…", tone: "warn" };
      if (phase === "ready") return { key: "ready", label: "已就绪", tone: "ok" };
      if (phase === "failed") return { key: "failed", label: "启动失败", tone: "bad" };
      return { key: "stopped", label: "未连接", tone: "" };
    }

    function capabilityTextAssignmentRow(item, section, data, busy, busyKey, onChange, onReset) {
      const value = item.value || "default";
      const options = [h("option", { key: "default", value: "default" },
        section === "background" ? "跟随 DSH 默认（后台未分配时优先本地 Qwen4）" : "跟随 DSH 默认模型")];
      for (const option of data.options || []) options.push(h("option", { key: option.key, value: option.key }, option.label));
      if (value !== "default" && !(data.options || []).some((option) => option.key === value)) {
        options.push(h("option", { key: value, value }, `${value}（不在当前 DSH 目录）`));
      }
      const effective = item.effective ? `${item.effective.provider}/${item.effective.model}` : "未设置";
      const warning = item.effective && item.effectiveState !== "ready";
      return h("div", { className: "qbw-row", key: `${section}-${item.id}`, "data-text-assignment": `${section}.${item.id}`, style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", alignItems: "center", justifyContent: "space-between" } },
        h("div", { style: { flex: "1 1 280px", minWidth: 0 } },
          h("div", { className: "qbw-row-title" }, item.label),
          h("div", { className: "qbw-hint" },
            `实际：${effective} · ${item.effectiveLabel || "未设置"}`,
            warning ? `；${(item.effectiveModel && item.effectiveModel.hint) || "当前不可用；请切回跟随 DSH 默认或选择可用模型"}` : "")),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", alignItems: "center" } },
          h("select", {
            value, disabled: Boolean(busy) || !data.catalog || data.catalog.ok !== true,
            "data-text-assignment-select": `${section}.${item.id}`,
            "aria-label": `选择${item.label}的文字模型`,
            onChange: (event) => onChange(section, item.id, event.target && event.target.value),
          }, ...options),
          item.stored ? h(Btn, {
            disabled: Boolean(busy), "data-text-assignment-reset": `${section}.${item.id}`,
            onClick: () => onReset(section, item.id),
            title: "清除这项分配，改为跟随 DSH 默认模型",
          }, busyKey === `assign-${section}.${item.id}` ? "切回中…" : "切回跟随 DSH 默认") : null));
    }

    function TextCapabilityTab({ toast }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState("");
      const [notice, setNotice] = useState(null);
      const [testResult, setTestResult] = useState(null);
      const [launcher, setLauncher] = useState({ autoStart: true, keepAlive: false, minFreeVramMiB: 512, minFreeRamMiB: 2048 });
      const mountedRef = useRef(true);
      const dataRef = useRef(null);
      dataRef.current = data;

      const load = useCallback(async (silent = false) => {
        if (!silent) setLoading(true);
        try {
          const response = await api("/local-text");
          if (!mountedRef.current) return;
          if (response && response.ok === false) {
            setErr(response.error || "读不到 DSH 文字状态");
            setData(response);
            return;
          }
          setData(response);
          setErr("");
        } catch (error) {
          if (!mountedRef.current) return;
          setErr((error && error.message) || "读不到 DSH 文字状态");
        } finally {
          if (!silent && mountedRef.current) setLoading(false);
        }
      }, []);

      useEffect(() => {
        mountedRef.current = true;
        void load();
        return () => { mountedRef.current = false; };
      }, [load]);

      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document === "undefined" || !document.hidden) void load(true);
        }, CAPABILITY_TEXT_POLL_MS);
        return () => clearInterval(timer);
      }, [load]);

      useEffect(() => {
        const config = data && data.launcher && data.launcher.config;
        if (!config) return;
        setLauncher({
          autoStart: config.autoStart === true,
          keepAlive: config.keepAlive === true,
          minFreeVramMiB: Number(config.minFreeVramMiB) || 0,
          minFreeRamMiB: Number(config.minFreeRamMiB) || 0,
        });
      }, [data && data.checkedAt]);

      const reportFailure = (result, fallback) => {
        const message = `✗ ${(result && result.error) || fallback}${result && result.hint ? `；${result.hint}` : ""}`;
        setNotice({ tone: "warn", text: message });
        if (typeof toast === "function") toast(message);
      };

      const refresh = async () => {
        if (busy) return;
        setBusy("refresh"); setNotice(null);
        const result = await capabilityTextPost({ action: "refresh" }, "重新检测失败");
        if (result && result.ok === true) {
          setData(result); setErr("");
          if (typeof toast === "function") toast("✓ 已重新检测 DSH 模型目录与本地服务");
        } else reportFailure(result, "重新检测失败");
        setBusy("");
      };

      const runTest = async (model) => {
        if (busy || !model || !model.callable) return;
        setBusy(`test:${model.key}`); setNotice(null); setTestResult(null);
        const result = await capabilityTextPost({ action: "test", provider: model.provider, model: model.id }, "测试失败");
        if (result && result.ok === true) {
          setTestResult(result);
          const message = `✓ ${model.name} 返回正常（${result.ms}ms）`;
          setNotice({ tone: "ok", text: message });
          if (typeof toast === "function") toast(message);
        } else reportFailure(result, "测试失败");
        setBusy("");
      };

      const saveAssignment = async (section, id, encoded) => {
        if (busy || !data) return;
        const next = JSON.parse(JSON.stringify(data.assignments || {}));
        const decoded = capabilityTextDecode(encoded);
        if (section === "background") {
          next.background = { ...(next.background && typeof next.background === "object" ? next.background : {}) };
          if (decoded === "default") delete next.background[id];
          else next.background[id] = decoded;
          if (!Object.keys(next.background).length) delete next.background;
        } else if (decoded === "default") delete next[id];
        else next[id] = decoded;
        setBusy(`assign-${section}.${id}`); setNotice(null);
        const result = await capabilityTextPost({ action: "assignments", textAssignments: next }, "保存文字分配失败");
        if (result && result.ok === true) {
          const message = "✓ 文字分配已保存；下一次调用生效";
          setNotice({ tone: "ok", text: message });
          if (typeof toast === "function") toast(message);
          await load(true);
        } else reportFailure(result, "保存文字分配失败");
        setBusy("");
      };

      const saveLauncher = async () => {
        if (busy) return;
        setBusy("launcher"); setNotice(null);
        const payload = {
          autoStart: launcher.autoStart === true,
          keepAlive: launcher.keepAlive === true,
          minFreeVramMiB: Number(launcher.minFreeVramMiB) || 0,
          minFreeRamMiB: Number(launcher.minFreeRamMiB) || 0,
        };
        const result = await capabilityTextPost({ action: "launcher", ...payload }, "保存启动设置失败");
        if (result && result.ok === true) {
          const message = "✓ 启动设置已保存";
          setNotice({ tone: "ok", text: message });
          if (typeof toast === "function") toast(message);
          await load(true);
        } else reportFailure(result, "保存启动设置失败");
        setBusy("");
      };

      const launcherAction = async (action, busyKey, fallback) => {
        if (busy) return;
        setBusy(busyKey); setNotice(null);
        const result = await capabilityTextPost({ action }, fallback);
        if (result && result.ok === true) {
          const message = action === "launcher-stop"
            ? (result.stopped ? "✓ 已停止本项目启动的 Qwen4（只结束自有进程树）" : "✓ 当前没有本项目启动的 Qwen4 在运行")
            : action === "launcher-restart" ? "✓ 已重启 Qwen4 并确认就绪" : (result.started ? "✓ 已启动 Qwen4 并确认就绪" : "✓ Qwen4 已经就绪");
          setNotice({ tone: "ok", text: message });
          if (typeof toast === "function") toast(message);
          await load(true);
        } else reportFailure(result, fallback);
        setBusy("");
      };

      const renderModelRow = (model) => h("div", { className: "qbw-row", key: model.key, "data-text-model": model.key, style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", alignItems: "center", justifyContent: "space-between" } },
        h("div", { style: { flex: "1 1 300px", minWidth: 0 } },
          h("div", { className: "qbw-row-title" }, model.name || model.id, " ",
            h("span", { className: `qbw-badge ${capabilityTextModelTone(model)}`.trim(), "data-text-state": model.state }, model.stateLabel)),
          h("div", { className: "qbw-hint" },
            `模型 ${model.id} · ${model.provider}`,
            model.contextWindow ? ` · 上下文 ${model.contextWindow} tokens` : "",
            model.inputModalities && model.inputModalities.length ? ` · 输入 ${model.inputModalities.join("/")}` : "",
            model.reasoningEfforts && model.reasoningEfforts.length ? ` · 思考强度 ${model.reasoningEfforts.map((e) => (typeof e === "string" ? e : e.id)).join("/")}` : ""),
          model.hint ? h("div", { className: "qbw-hint", "data-text-reason": (model.reason && model.reason.code) || "reason" }, model.hint) : null,
          testResult && testResult.provider === model.provider && testResult.model === model.id
            ? h("div", { className: "qbw-hint", "data-text-test-result": "ok" }, `最近测试：${testResult.model} · ${testResult.ms}ms · ${String(testResult.text || "").slice(0, 80)}`) : null),
        h(Btn, {
          disabled: Boolean(busy) || !model.callable,
          "data-text-test": model.key,
          title: model.callable ? "发一次短提示做本地测试（免费）" : (model.hint || model.stateLabel || "当前不可调用"),
          onClick: () => runTest(model),
        }, busy === `test:${model.key}` ? "测试中…" : "测试"));

      const renderProvider = (provider) => h("div", { key: provider.id, "data-text-provider": provider.id, style: { marginTop: "var(--qbw-space-3)" } },
        h("div", { className: "qbw-row-title" }, `${provider.name || provider.id}（${provider.id}） `,
          h("span", { className: `qbw-badge ${provider.kind === "local" ? "ok" : ""}`.trim() }, provider.stateLabel || "DSH 已加载"),
          provider.kind === "local" ? h("span", { className: "qbw-badge ok", style: { marginLeft: "var(--qbw-space-2)" } }, "本地 · 免费") : h("span", { className: "qbw-badge", style: { marginLeft: "var(--qbw-space-2)" } }, "云端 · 仅展示/受控")),
        ...(provider.models || []).map(renderModelRow));

      if (!data && loading) {
        return h("div", { className: "qbw-page" }, h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "正在读取 DSH 文字模型目录…")));
      }
      if (err && !data) {
        return h("div", { className: "qbw-page" }, h("div", { className: "qbw-card" },
          h(ErrorBar, { message: err, hint: "确认 DSH 模型服务已加载；本页不会退回旧目录，也不会自动启动其他模型服务。", onRetry: () => { if (!loading) void load(); }, retryText: loading ? "读取中…" : "重试" })));
      }
      const catalog = (data && data.catalog) || { ok: false, providers: [], models: [], error: "没有目录数据" };
      const qwen4 = catalog.qwen4 || { label: "未配置", hint: "DSH 目录里未找到本地 Qwen4", callable: false };
      const providers = Array.isArray(catalog.providers) ? catalog.providers : [];
      const models = Array.isArray(catalog.models) ? catalog.models : [];
      const defaultSelection = catalog.default ? `${catalog.default.provider}/${catalog.default.model}` : "未设置";
      const cloudProviders = providers.filter((p) => p.kind !== "local");
      const ollamaModels = models.filter((m) => m.provider === "ollama");
      const ollamaReady = ollamaModels.filter((m) => m.state === "ready").length;
      const launcherState = (data && data.launcher) || {};
      const runtime = launcherState.runtime || null;
      const phase = capabilityTextPhase(launcherState);
      const last = (runtime && runtime.last) || {};
      const thresholds = (runtime && runtime.thresholds) || launcher;
      const lastLog = (runtime && Array.isArray(runtime.lastLog)) ? runtime.lastLog : [];
      const snapshot = runtime && runtime.resourceSnapshot;
      return h("div", { className: "qbw-page", "data-text-page": "dsh" },
        h("div", { className: "qbw-card" },
          h("div", { style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", alignItems: "flex-start", justifyContent: "space-between" } },
            h("div", { style: { flex: "1 1 320px", minWidth: 0 } },
              h("div", { className: "qbw-card-title" }, "DSH 统一文字配置"),
              h("div", { className: "qbw-hint" }, "文字模型只在 DSH 里配置。这里只读真源目录：只显示已加载、有真实模型的提供方；查看状态、显式测试、分配任务；不另存目录，也不会自动转付费云。")),
            h(Btn, { disabled: Boolean(busy), "data-text-refresh": "1", onClick: refresh }, busy === "refresh" ? "检测中…" : "重新检测")),
          notice ? h("div", { className: `qbw-hint ${notice.tone === "ok" ? "" : "qbw-warn"}`, "data-text-notice": notice.tone || "info", style: { marginTop: "var(--qbw-space-2)" } }, notice.text) : null),
        !catalog.ok ? h("div", { className: "qbw-card" },
          h("div", { className: "qbw-hint", "data-text-catalog-error": (catalog && catalog.code) || "DSH_TEXT_UNAVAILABLE", style: { color: "var(--qbw-warn, inherit)" } },
            `${(catalog && catalog.error) || "DSH 模型服务不可用"}${(catalog && catalog.hint) ? `；${catalog.hint}` : ""}`)) : null,
        h("div", { className: "qbw-grid", style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "var(--qbw-space-2)" } },
          h(StatusCard, { title: "DSH 模型服务", value: catalog.ok ? "已连接" : "不可用", sub: catalog.ok ? `${providers.length} 个提供方 · ${models.length} 个模型` : "读不到真实目录；不会用旧目录代替", tone: catalog.ok ? "ok" : "warn" }),
          h(StatusCard, { title: "DSH 默认模型", value: catalog.default ? catalog.default.model : "未设置", sub: catalog.default ? catalog.default.provider : "到 DSH 模型设置里选默认模型", tone: catalog.default ? "" : "warn" }),
          h(StatusCard, { title: "本地 Qwen4", value: phase.label, sub: qwen4.configured ? (phase.key === "failed" ? (last.error || "启动失败") : (qwen4.state === "ready" ? "已连接 · 本地免费" : (launcher.autoStart ? "需要时自动启动（本地免费）" : "未连接 · 可手动启动或开启自动启动"))) : (qwen4.hint || "DSH 目录里未找到"), tone: qwen4.state === "ready" ? "ok" : (phase.key === "failed" ? "bad" : "warn") }),
          h(StatusCard, { title: "本地小模型（Ollama）", value: ollamaModels.length ? `${ollamaReady}/${ollamaModels.length} 就绪` : "未配置", sub: ollamaModels.length ? "本地免费 · 仅文本；服务没开时如实显示未连接" : "DSH 目录里没有 Ollama 模型", tone: ollamaModels.length && ollamaReady === ollamaModels.length ? "ok" : (ollamaModels.length ? "warn" : "") })),
        !catalog.ok ? null : h(CollapsibleCard, { id: "text-dsh-models", title: "当前可用的文字模型", summary: "只显示 DSH 当前已加载、有真实模型可用的提供方；暂不可用的入口、重复入口与旧内部路由不列出", count: models.length, defaultCollapsed: false },
          h("div", { className: "qbw-hint" }, "本地 Qwen4 / Ollama 免费；其它已加载的云端提供方在价格核实并接入受控账本前只展示、不自动调用。测试只在主人点击可调用的本地模型后发起。"),
          ...providers.map(renderProvider),
          !providers.length ? h("div", { className: "qbw-hint" }, "DSH 当前没有已加载的文字提供方。") : null),
        h(CollapsibleCard, { id: "text-dsh-assignments", title: "文字分配", summary: "主人可改：主循环/工作目标、后台小任务、其他角色；DeepSeek 统一走 deepseek-official", defaultCollapsed: false },
          h("div", { className: "qbw-hint" }, "主循环/工作：新会话或切模型的目标；后台任务可独立分配，缺省跟随 DSH 默认或本地免费 Qwen4，不自动转付费云；Ollama 小模型可分配给后台与角色。"),
          h("div", { className: "qbw-row-title", style: { marginTop: "var(--qbw-space-2)" } }, "主循环与工作（及其他角色，可选）"),
          ...(data.roles || []).map((item) => capabilityTextAssignmentRow(item, "roles", data, busy, busy === `assign-roles.${item.id}` ? `assign-roles.${item.id}` : "", saveAssignment, (section, id) => saveAssignment(section, id, "default"))),
          h("div", { className: "qbw-row-title", style: { marginTop: "var(--qbw-space-3)" } }, "后台小任务（独立分配）"),
          ...(data.background || []).map((item) => capabilityTextAssignmentRow(item, "background", data, busy, busy === `assign-background.${item.id}` ? `assign-background.${item.id}` : "", saveAssignment, (section, id) => saveAssignment(section, id, "default")))),
        h(CollapsibleCard, { id: "text-qwen4-launcher", title: "本地 Qwen4 启动管理", summary: "默认按需自动启动；只在真正调用 Qwen4 且 18200 未就绪时由项目受控启动（不抢占、不乱杀）", defaultCollapsed: false, "data-text-qwen4-card": "1" },
          h("div", { "data-text-launcher-state": phase.key, className: "qbw-hint" },
            h("span", { className: `qbw-badge ${phase.tone}`.trim() }, phase.label), " ",
            runtime && runtime.owned ? "当前有本项目启动并记录的 Qwen4 实例。" : "当前没有本项目启动并记录的 Qwen4 实例。",
            runtime && runtime.cooldown ? " 最近一次启动失败，冷却期内不会自动重试。" : ""),
          last.at ? h("div", { className: "qbw-hint", "data-text-launcher-last": last.ok === true ? "ok" : "fail" },
            `最近一次启动：${last.ok === true ? "成功就绪" : (last.error || last.code || "失败")}${last.ok === true ? "" : (last.hint ? `；${last.hint}` : "")}`) : null,
          !last.at && qwen4.hint && qwen4.state !== "ready" && qwen4.configured ? h("div", { className: "qbw-hint", "data-text-launcher-hint": "1" }, qwen4.hint) : null,
          h("div", { style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", marginTop: "var(--qbw-space-2)" } },
            h(Btn, { disabled: Boolean(busy) || launcherState.valid === false, "data-text-launcher-start": "1", onClick: () => launcherAction("launcher-run", "launcher-run", "启动 Qwen4 失败") }, busy === "launcher-run" ? "启动并检测中…" : "启动 Qwen4"),
            h(Btn, { disabled: Boolean(busy) || !(runtime && runtime.owned), "data-text-launcher-stop": "1", onClick: () => launcherAction("launcher-stop", "launcher-stop", "停止 Qwen4 失败") }, busy === "launcher-stop" ? "停止中…" : "停止 Qwen4"),
            h(Btn, { disabled: Boolean(busy) || launcherState.valid === false, "data-text-launcher-restart": "1", onClick: () => launcherAction("launcher-restart", "launcher-restart", "重启 Qwen4 失败") }, busy === "launcher-restart" ? "重启中…" : "重启 Qwen4")),
          h("div", { style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-3)", alignItems: "center", marginTop: "var(--qbw-space-2)" } },
            h("label", { className: "qbw-hint" }, h("input", { type: "checkbox", checked: launcher.autoStart === true, disabled: Boolean(busy), "data-text-launcher-auto": "1", onChange: (e) => setLauncher({ ...launcher, autoStart: Boolean(e.target && e.target.checked) }) }), " 按需自动启动（默认开；只在调用 Qwen4 时）"),
            h("label", { className: "qbw-hint" }, h("input", { type: "checkbox", checked: launcher.keepAlive === true, disabled: Boolean(busy), "data-text-launcher-keepalive": "1", onChange: (e) => setLauncher({ ...launcher, keepAlive: Boolean(e.target && e.target.checked) }) }), " 随 DSH 启动常驻（默认关；宿主空闲时尝试一次）")),
          h("div", { style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", alignItems: "center", marginTop: "var(--qbw-space-2)" } },
            h("label", { className: "qbw-hint" }, "显存余量阈值 MiB ",
              h("input", { type: "number", min: 0, step: 64, value: launcher.minFreeVramMiB, disabled: Boolean(busy), "data-text-launcher-vram": "1", style: { width: "96px" }, onChange: (e) => setLauncher({ ...launcher, minFreeVramMiB: Number((e.target && e.target.value) || 0) }) })),
            h("label", { className: "qbw-hint" }, "内存余量阈值 MiB ",
              h("input", { type: "number", min: 0, step: 128, value: launcher.minFreeRamMiB, disabled: Boolean(busy), "data-text-launcher-ram": "1", style: { width: "96px" }, onChange: (e) => setLauncher({ ...launcher, minFreeRamMiB: Number((e.target && e.target.value) || 0) }) })),
            h(Btn, { disabled: Boolean(busy), "data-text-launcher-save": "1", onClick: saveLauncher }, busy === "launcher" ? "保存中…" : "保存启动设置")),
          h("div", { className: "qbw-hint" }, "资源不足、显存租约被占用或 18200 被占用时不会启动；超时会结束本次自有进程并冷却；停止只结束自有 Qwen4 进程树。"),
          launcherState.valid === false ? h("div", { className: "qbw-hint qbw-warn", "data-text-launcher-invalid": "1" }, `当前已保存的启动器配置无效：${(launcherState.issues && launcherState.issues[0] && launcherState.issues[0].message) || "请检查配置"}`) : null,
          h("details", { "data-text-launcher-diagnostics": "1", style: { marginTop: "var(--qbw-space-2)" } },
            h("summary", { className: "qbw-hint" }, "高级诊断 · 状态与日志摘要（已脱敏，不含本机路径/命令）"),
            h("div", { className: "qbw-hint", "data-text-launcher-diag": phase.key },
              `阶段 ${phase.key} · 自有实例 ${runtime && runtime.owned ? "有" : "无"} · 冷却 ${runtime && runtime.cooldown ? "中" : "无"} · 阈值 显存 ${thresholds.minFreeVramMiB} MiB / 内存 ${thresholds.minFreeRamMiB} MiB`),
            snapshot ? h("div", { className: "qbw-hint", "data-text-launcher-resource": "1" }, `最近资源快照：GPU 可用显存 ${snapshot.vramFreeMiB}/${snapshot.vramTotalMiB} MiB · 系统可用内存 ${snapshot.ramFreeMiB} MiB`) : null,
            lastLog.length
              ? h("div", { "data-text-launcher-log": "1" }, ...lastLog.map((line, i) => h("div", { className: "qbw-hint", key: `log-${i}` }, line)))
              : h("div", { className: "qbw-hint", "data-text-launcher-log": "empty" }, "暂无启动日志摘要。"))),
        );
    }

    registerTextCapabilityActions();
    /** 兼容 17-app.__pages 的旧导出名；实现只有上面这一份。 */
    const TextTab = TextCapabilityTab;
