/* ============================================================================
 * 16z-budget-card —— P76-S8 共享「能力与额度」卡（仅主人控制面；不新增顶级页面）
 * P76-FIX：从 7 个技能页全部撤掉，只挂在「用量与额度」页（14-token.js）正文最末；卡内业务/权限/文案/安全边界不变。
 * 数据来自 S2 已有主人接口：GET /capabilities/{status,budget,ledger}、POST /capabilities/budget。
 * 屏幕只展示金额（元）与脱敏摘要；金额换算在 UI 边界完成，提交给后端的一律是整数微元。
 * 额度只管 GENZAI 受控能力通道，不等于 DSH 自带用量上限，也不是主人在其他软件里直接消费的上限。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要手改产物。
 * ========================================================================== */
    const CAPABILITY_BUDGET_CAP_LABELS = Object.freeze({
      text: "文字", understand_video: "观影", understand_audio: "听音",
      speak: "发声", sing: "发声", song: "发声", image: "画画", video: "画画",
    });
    const CAPABILITY_BUDGET_KIND_LABELS = Object.freeze({
      hold: "预估占用", settle: "结算", release: "释放", void: "撤销占用", adjust: "对账调整",
      grant: "一次性授权", consume: "授权使用", budget: "调整额度", resume: "解除暂停", overrun: "超额暂停",
    });
    const CAPABILITY_BUDGET_UNIT_LABELS = Object.freeze({ token: "token", char: "字符", image: "张", second: "秒", song: "首", request: "次" });

    /** 整数微元 → 人民币显示文本（纯整数运算，不丢精度；0 显示 ¥0.00）。 */
    function capBudgetYuan(micros) {
      const n = Math.max(0, Math.round(Number(micros) || 0));
      const whole = Math.floor(n / 1000000);
      const frac = String(n % 1000000).padStart(6, "0");
      let keep = frac.replace(/0+$/, "");
      if (keep.length < 2) keep = (keep + "00").slice(0, 2);
      return `¥${whole}.${keep}`;
    }

    /** 整数微元 → 输入框里的元文本（无多余尾零，精确到 6 位小数）。 */
    function capBudgetYuanInput(micros) {
      const n = Math.max(0, Math.round(Number(micros) || 0));
      const whole = Math.floor(n / 1000000);
      const frac = String(n % 1000000).padStart(6, "0").replace(/0+$/, "");
      return frac ? `${whole}.${frac}` : String(whole);
    }

    /** 元文本 → 整数微元。只接受 0 或正数、最多 6 位小数；不经过浮点乘法。 */
    function capBudgetParseYuan(raw) {
      const text = String(raw == null ? "" : raw).trim();
      if (!text) return { ok: false, error: "请填金额；0 表示不允许付费，留空不算 0" };
      if (!/^\d+(?:\.\d{1,6})?$/.test(text)) return { ok: false, error: "金额只支持 0 或正数，最多 6 位小数（例如 0、0.5、12.30）；不要带负号、逗号或货币符号" };
      const [wholePart, fracPart = ""] = text.split(".");
      const whole = Number(wholePart);
      if (!Number.isFinite(whole) || whole > 1000000000 || (whole === 1000000000 && /[1-9]/.test(fracPart))) {
        return { ok: false, error: "金额太大了：单项上限最多 1,000,000,000 元" };
      }
      const frac = Number((fracPart + "000000").slice(0, 6));
      const micros = whole * 1000000 + frac;
      if (!Number.isSafeInteger(micros) || micros < 0) return { ok: false, error: "金额超出可表示范围，请改小一点" };
      return { ok: true, value: micros };
    }

    function capBudgetTime(value) {
      if (!value) return "—";
      const d = new Date(String(value));
      if (Number.isNaN(d.getTime())) return "—";
      try {
        return d.toLocaleString("zh-CN", { hour12: false, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
      } catch { return "—"; }
    }

    function capBudgetAdapterState(adapter) {
      const state = adapter && adapter.health ? adapter.health.state : "";
      if (state === "ready") return { text: "就绪", tone: "ok" };
      if (state === "unavailable") return { text: "不可用", tone: "warn" };
      return { text: "未配置", tone: "" };
    }

    function capBudgetDraftFrom(budget) {
      const limits = (budget && budget.limits) || {};
      return {
        perTask: capBudgetYuanInput(limits.perTaskMicros),
        daily: capBudgetYuanInput(limits.dailyMicros),
        monthly: capBudgetYuanInput(limits.monthlyMicros),
      };
    }

    function capBudgetPaidFrom(adapters) {
      const out = {};
      for (const adapter of Array.isArray(adapters) ? adapters : []) out[adapter.id] = adapter.enabled === true;
      return out;
    }

    function CapabilityBudgetCard({ id = "skill-budget", defaultCollapsed = true, toast } = {}) {
      const [status, setStatus] = useState(null);
      const [budget, setBudget] = useState(null);
      const [ledger, setLedger] = useState(null);
      const [draft, setDraft] = useState(null);
      const [paidDraft, setPaidDraft] = useState({});
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [err, setErr] = useState(null);
      const [notice, setNotice] = useState(null);

      const applyPayload = useCallback((nextStatus, nextBudget, nextLedger) => {
        const adapters = Array.isArray(nextStatus && nextStatus.adapters) ? nextStatus.adapters : [];
        setStatus(nextStatus || null);
        setBudget(nextBudget || null);
        setLedger(nextLedger || null);
        setDraft(capBudgetDraftFrom(nextBudget && nextBudget.budget));
        setPaidDraft(capBudgetPaidFrom(adapters.filter((adapter) => adapter && adapter.cost && adapter.cost.billable === true)));
      }, []);

      const load = useCallback(async (silent = false) => {
        if (!silent) setLoading(true);
        try {
          const [nextStatus, nextBudget, nextLedger] = await Promise.all([
            api("/capabilities/status"),
            api("/capabilities/budget"),
            api("/capabilities/ledger?limit=8"),
          ]);
          if (!nextBudget || nextBudget.ok === false || !nextBudget.budget || !nextBudget.view) {
            throw new Error((nextBudget && nextBudget.error) || "额度接口没有返回数据");
          }
          applyPayload(nextStatus, nextBudget, nextLedger);
          setErr(null);
        } catch (error) {
          setErr({ error: (error && error.message) || "读不到能力与额度", hint: (error && error.hint) || "确认 DSH 已加载新版本；仍失败就完全重启 DSH 再看。" });
        } finally {
          if (!silent) setLoading(false);
        }
      }, [applyPayload]);

      useEffect(() => { void load(); }, [load]);

      const rawBudget = budget && budget.budget ? budget.budget : null;
      const view = budget && budget.view ? budget.view : null;
      const limits = (view && view.limits) || (rawBudget && rawBudget.limits) || { perTaskMicros: 0, dailyMicros: 0, monthlyMicros: 0 };
      const adapters = Array.isArray(status && status.adapters) ? status.adapters : [];
      const billable = adapters.filter((adapter) => adapter && adapter.cost && adapter.cost.billable === true);
      const enabledPaid = billable.filter((adapter) => paidDraft[adapter.id] === true);
      const paused = Boolean(view && view.paused);
      const dayUsed = view ? view.dayUsedMicros : 0;
      const dayHeld = view ? view.dayHeldMicros : 0;
      const dayRemaining = view ? view.dayRemainingMicros : 0;
      const monthUsed = view ? view.monthUsedMicros : 0;
      const monthHeld = view ? view.monthHeldMicros : 0;
      const monthRemaining = view ? view.monthRemainingMicros : 0;

      const summary = view
        ? `单任务 ${capBudgetYuan(limits.perTaskMicros)} · 今日已用 ${capBudgetYuan(dayUsed)} / ${capBudgetYuan(limits.dailyMicros)} · 已启用付费 ${enabledPaid.length} 个${paused ? " · 已暂停付费" : ""}`
        : (loading ? "正在读取额度…" : "额度还没读到");

      const save = async () => {
        if (saving || !draft) return;
        setNotice(null);
        const perTask = capBudgetParseYuan(draft.perTask);
        const daily = capBudgetParseYuan(draft.daily);
        const monthly = capBudgetParseYuan(draft.monthly);
        const bad = !perTask.ok ? perTask : (!daily.ok ? daily : (!monthly.ok ? monthly : null));
        if (bad) { setNotice({ tone: "bad", text: `没有保存：${bad.error}` }); return; }
        const body = {
          action: "set",
          limits: { perTaskMicros: perTask.value, dailyMicros: daily.value, monthlyMicros: monthly.value },
        };
        if (billable.length) {
          body.paidAdapters = {};
          for (const adapter of billable) body.paidAdapters[adapter.id] = { enabled: paidDraft[adapter.id] === true };
        }
        setSaving(true);
        try {
          const result = await api("/capabilities/budget", { method: "POST", body });
          if (!result || result.ok === false) throw Object.assign(new Error((result && result.error) || "保存额度失败"), { hint: result && result.hint });
          setNotice({ tone: "ok", text: "已保存。新的额度与启用状态从下一次调用起生效；正在进行的任务按原占额结算。" });
          if (typeof toast === "function") toast("✓ 已保存能力与额度");
          await load(true);
        } catch (error) {
          setNotice({ tone: "bad", text: `保存失败：${(error && error.message) || "未知错误"}${error && error.hint ? `；${error.hint}` : ""}` });
        } finally { setSaving(false); }
      };

      const resume = async () => {
        if (saving) return;
        setSaving(true); setNotice(null);
        try {
          const result = await api("/capabilities/budget", { method: "POST", body: { action: "resume" } });
          if (!result || result.ok === false) throw Object.assign(new Error((result && result.error) || "解除暂停失败"), { hint: result && result.hint });
          setNotice({ tone: "ok", text: "已解除暂停。已用金额和历史记录不会清零；如果上限仍不够，请同时调高额度。" });
          if (typeof toast === "function") toast("✓ 已解除额度暂停");
          await load(true);
        } catch (error) {
          setNotice({ tone: "bad", text: `解除暂停失败：${(error && error.message) || "未知错误"}${error && error.hint ? `；${error.hint}` : ""}` });
        } finally { setSaving(false); }
      };

      const editDraft = (key, value) => setDraft((previous) => ({ ...(previous || { perTask: "0", daily: "0", monthly: "0" }), [key]: value }));
      const togglePaid = (adapterId, enabled) => setPaidDraft((previous) => ({ ...(previous || {}), [adapterId]: enabled === true }));

      const body = !view ? (
        loading
          ? h("div", { className: "qbw-hint" }, "正在读能力与额度…")
          : h(ErrorBar, { message: (err && err.error) || "读不到能力与额度", hint: (err && err.hint) || "", retryText: "重试", onRetry: () => { void load(); } })
      ) : h("div", { className: "qbw-budget-body", "data-cap-budget": "1" },
        h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
          "这里设置 GENZAI 受控能力通道的付费额度：上限填 0 表示不允许付费；本地免费能力不需要额度；付费适配器默认关闭，只有你明确启用且三档上限都大于 0 才会被调用。"),
        h("div", { className: "qbw-budget-grid", style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "var(--qbw-space-2)" } },
          h(StatusCard, { title: "单任务上限", value: capBudgetYuan(limits.perTaskMicros), sub: "一次任务最多可能花多少；不同档位取最严的", tone: limits.perTaskMicros > 0 ? "" : "warn" }),
          h(StatusCard, { title: "今日已用 / 每日上限", value: `${capBudgetYuan(dayUsed)} / ${capBudgetYuan(limits.dailyMicros)}`, sub: `剩余 ${capBudgetYuan(dayRemaining)} · 已占未结 ${capBudgetYuan(dayHeld)}`, tone: paused ? "warn" : "" }),
          h(StatusCard, { title: "本月已用 / 每月上限", value: `${capBudgetYuan(monthUsed)} / ${capBudgetYuan(limits.monthlyMicros)}`, sub: `剩余 ${capBudgetYuan(monthRemaining)} · 已占未结 ${capBudgetYuan(monthHeld)}`, tone: paused ? "warn" : "" })),
        paused ? h("div", { className: "qbw-warnbox", "data-budget-paused": "1", style: { marginTop: "var(--qbw-space-2)" } },
          h("div", null, "付费已暂停：上一笔实际结算超过预估并触到上限，之后所有付费调用都会被拦下，直到你处理。"),
          h("div", { className: "qbw-hint" }, `${view.pausedInfo && view.pausedInfo.at ? `暂停于 ${capBudgetTime(view.pausedInfo.at)} · ` : ""}处理方式：调额保存会自动解除；只点「解除暂停」不会补额度，仍要三档上限都大于 0 且额度足够。`),
          h("div", { className: "qbw-actions" }, h(Btn, { kind: "qbw-btn2", disabled: saving, "data-budget-resume": "1", onClick: resume }, saving ? "处理中…" : "解除暂停"))) : null,
        h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-3)" } }, "三档上限（元）"),
        h(ToolRow, { label: "单任务上限（元）", hint: "0 = 不允许付费；最多 6 位小数，例如 0.50" },
          h("input", { className: "qbw-input", type: "text", inputMode: "decimal", value: draft ? draft.perTask : "0", disabled: saving, "data-budget-input": "perTask", "aria-label": "单任务上限（元）", onChange: (event) => editDraft("perTask", event.target && event.target.value) })),
        h(ToolRow, { label: "每日上限（元）", hint: "按北京时间自然日统计；0 = 不允许付费" },
          h("input", { className: "qbw-input", type: "text", inputMode: "decimal", value: draft ? draft.daily : "0", disabled: saving, "data-budget-input": "daily", "aria-label": "每日上限（元）", onChange: (event) => editDraft("daily", event.target && event.target.value) })),
        h(ToolRow, { label: "每月上限（元）", hint: "按北京时间自然月统计；0 = 不允许付费" },
          h("input", { className: "qbw-input", type: "text", inputMode: "decimal", value: draft ? draft.monthly : "0", disabled: saving, "data-budget-input": "monthly", "aria-label": "每月上限（元）", onChange: (event) => editDraft("monthly", event.target && event.target.value) })),
        h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-3)" } }, "付费适配器（默认关闭）"),
        billable.length
          ? billable.map((adapter) => {
            const state = capBudgetAdapterState(adapter);
            const enabled = paidDraft[adapter.id] === true;
            const unit = adapter.cost && adapter.cost.unit ? (CAPABILITY_BUDGET_UNIT_LABELS[adapter.cost.unit] || adapter.cost.unit) : "次";
            const reason = adapter.health && Array.isArray(adapter.health.reasons) && adapter.health.reasons[0] ? String(adapter.health.reasons[0].hint || adapter.health.reasons[0].code || "") : "";
            return h("div", { key: adapter.id, className: "qbw-budget-adapter", "data-budget-adapter": adapter.id, style: { display: "flex", flexWrap: "wrap", gap: "var(--qbw-space-2)", alignItems: "center", padding: "var(--qbw-space-2) 0", borderTop: "var(--qbw-border) solid var(--qbw-line-soft)" } },
              h("label", { style: { display: "inline-flex", alignItems: "center", gap: "var(--qbw-space-2)", flex: "1 1 260px", minWidth: 0, cursor: "pointer" } },
                h("input", { type: "checkbox", checked: enabled, disabled: saving, "data-budget-toggle": adapter.id, "aria-label": `启用付费适配器 ${adapter.displayName || adapter.id}`, onChange: (event) => togglePaid(adapter.id, Boolean(event.target && event.target.checked)) }),
                h("span", { style: { fontWeight: 600 } }, adapter.displayName || adapter.id)),
              h("span", { className: `qbw-badge ${state.tone}`.trim() }, state.text),
              h("span", { className: "qbw-badge " + (enabled ? "ok" : "") }, enabled ? "已启用" : "未启用"),
              h("span", { className: "qbw-hint" }, `付费 · 按${unit}计价`),
              h("div", { className: "qbw-hint", style: { flex: "1 1 100%" } }, `${adapter.id}${reason ? ` · ${reason}` : ""}`));
          })
          : h("div", { className: "qbw-hint" }, "目前没有注册任何付费适配器；本地免费能力照常可用。"),
        notice ? h("div", { className: notice.tone === "bad" ? "qbw-err" : "qbw-hint", "data-budget-notice": notice.tone || "info", role: "status", style: { marginTop: "var(--qbw-space-2)" } }, notice.text) : null,
        h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
          h(Btn, { disabled: saving || loading, "data-budget-save": "1", onClick: save }, saving ? "保存中…" : "保存能力与额度"),
          h(Btn, { kind: "qbw-btn2", disabled: saving || loading, "data-budget-refresh": "1", onClick: () => { setNotice(null); void load(true); } }, "刷新额度和用量")),
        h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-3)" } }, "最近账本（脱敏）"),
        (() => {
          const events = Array.isArray(ledger && ledger.events) ? ledger.events.slice(-8).reverse() : [];
          if (!events.length) return h("div", { className: "qbw-hint" }, "还没有调用记录。付费能力被调用后，这里只显示时间、能力、适配器、用量和金额，不显示提示词或密钥。");
          return h("div", { className: "qbw-budget-ledger", "data-budget-ledger": "1" },
            ...events.map((event, index) => {
              const adapter = adapters.find((item) => item.id === event.adapterId);
              const amount = Number(event.amountMicros) || 0;
              const quantity = Number.isFinite(Number(event.quantity)) && event.quantity !== undefined && event.quantity !== null ? ` · ${Number(event.quantity)} ${CAPABILITY_BUDGET_UNIT_LABELS[event.unit] || event.unit || ""}` : "";
              const labels = [event.kind === "budget" ? "调整额度" : (CAPABILITY_BUDGET_KIND_LABELS[event.kind] || String(event.kind || "记录")), CAPABILITY_BUDGET_CAP_LABELS[event.capability] || event.capability || "", adapter ? (adapter.displayName || adapter.id) : (event.adapterId || "")];
              return h("div", { key: `${event.id || event.seq || index}`, className: "qbw-hint", style: { padding: "var(--qbw-space-1) 0", borderTop: index ? "var(--qbw-border) solid var(--qbw-line-soft)" : "none" } },
                `${capBudgetTime(event.at)} · ${labels.filter(Boolean).join(" · ")} · ${capBudgetYuan(amount)}${quantity}${event.unverified === true ? " · 待核实" : ""}`);
            }));
        })(),
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
          "边界：额度只管 GENZAI 受控通道（统一能力入口、后台文字/听音/发声/画画的受控调用及其兼容委托）产生的付费调用；不等同于 DSH 自带对话的用量或费用上限，也管不到你在 DSH 或其他软件里自己点的消费。通过桌宠电脑操作触碰付费入口时，只能拦下可识别的动作并要求你当场允许，识别不了的默认禁止，但无法保证挡住未知界面、新插件、快捷键或本机终端直调。"),
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
          "密钥不在这里填写或显示；这里只回「已配置 / 未配置」。变更由主人本人保存，角色和 QQ/微信不能修改额度。"));
      return h(CollapsibleCard, {
        id: id || "skill-budget",
        title: "能力与额度",
        summary: summary,
        defaultCollapsed: defaultCollapsed !== false,
        className: "qbw-card qbw-capability-budget",
        "data-cap-section": "budget",
      }, body);
    }

    // P76-FIX：不再提供「技能页共用槽位」——旧槽位组件与技能页 id 清单已删除，避免任何页面再把它挂到技能页底部。
    // 唯一挂载点：14-token.js 的 TokenTab 正文最末（id: tokens-budget，默认折叠沿用组件约定）。
