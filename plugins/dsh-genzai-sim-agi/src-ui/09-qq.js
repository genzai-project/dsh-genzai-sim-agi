/* ============================================================================
 * 09-qq —— QQ 页（R34 重排）：顶部 SnowLuma 三张状态卡（连接 / 安装 / 自动启动权限）；
 * 三张并列名单（管理员 / 白名单 / 黑名单）默认折叠；提示词模块默认折叠；
 * 其余全部收进默认折叠的「详细设置」——第一项模型与强度（QQ 子系统自己的），
 * 其次是 SnowLuma 连接与启动，最后是原高级参数。
 * 视频分享属于 B站 子系统，已从本页移除。桥接重启只走底部「保存并生效」，本页不再放重复按钮。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    function ClosureCard({ cfg, set, overview, busy, reload }) {
      const C = cfg?.socialV2?.closure && typeof cfg.socialV2.closure === "object" ? cfg.socialV2.closure : {};
      const cv = (key, fallback) => (C[key] === undefined || C[key] === null || C[key] === "" ? fallback : C[key]);
      const setC = (key, value) => set(["socialV2", "closure", key], value);
      const st = overview?.bridge?.closure ?? null;
      const latest = st?.active ?? null;
      const enabledNow = st ? st.enabled !== false : cv("enabled", true) !== false;
      const at = (ms) => (ms ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "—");
      const reasonText = {
        natural: "自然收尾", "topic-done": "话题聊完", "explicit-end": "对方道别",
        busy: "各自去忙", tired: "聊累了", other: "自然收尾",
      }[latest?.reason] ?? "自然收尾";
      const verdictText = { close: "可以自然收尾", linger: "先等一等", continue: "还在聊" }[latest?.verdict] ?? "—";
      const cooldownLeft = latest?.cooldownUntil > Date.now()
        ? Math.max(1, Math.ceil((latest.cooldownUntil - Date.now()) / 60000)) : 0;
      const minutes = Math.round(Number(cv("cooldownMs", 1200000)) / 60000);

      return h("div", null,
        // 常显只留「开关 + 当前结论」；来由、与 mark_read/潜水的区别在模块标题的问号里。
        h(Row, { label: `当前：${latest ? `最近 ${reasonText} · ${verdictText}` : "还没有收尾记录"}`, badge: enabledNow ? "开" : "关" },
          h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)" } },
            h("input", { className: "qbw-switch", type: "checkbox", checked: enabledNow, onChange: (e) => setC("enabled", e.target.checked) }),
            h(Btn, { kind: "qbw-btn2", onClick: () => reload?.(), disabled: !!busy }, "刷新状态"))),
        latest ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
          `最近一次：${latest.key} · ${at(latest.at)} · ${reasonText}`,
          latest.summary ? h("div", null, `收在：「${latest.summary}」`) : null,
          latest.nextOpening ? h("div", null, `下次可以接：「${latest.nextOpening}」`) : null,
          h("div", null, `当前判断：${verdictText}${latest.score != null ? `（${Math.round(latest.score * 100)}%）` : ""}${cooldownLeft ? ` · 软冷却还剩约 ${cooldownLeft} 分钟` : ""}`),
          Array.isArray(latest.reasons) && latest.reasons.length
            ? h("div", null, `依据：${latest.reasons.slice(0, 4).join("；")}`) : null)
          : h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "还没有收过尾；下次 ta 判断这段聊完了，这里会出现收尾记录。"),
        h("div", { className: "qbw-rw-legacy", "data-qq-closure-rules": "1" },
          h("div", { className: "qbw-rw-subhead" }, `旧收尾规则 · ${enabledNow ? "已启用" : "已关闭"} · 软冷却 ${minutes} 分钟`),
          h(Row, { label: "收尾后软冷却（分钟）", hint: "只压普通概率唤醒/回复检查/主动机会；@、提问、关键词、私聊不受影响" },
            h("input", { className: "qbw-input", type: "number", min: 1, max: 1440, value: minutes,
              onChange: (e) => setC("cooldownMs", Math.max(1, Math.round(Number(e.target.value) || 1)) * 60000) })),
          h(Row, { label: "对方还在问时拒绝收尾", hint: "默认开；防止用「结束」逃避该回的问题（桥接会返回 409）" },
            h("input", { className: "qbw-switch", type: "checkbox", checked: cv("requireNoOpenQuestion", true) !== false, onChange: (e) => setC("requireNoOpenQuestion", e.target.checked) })),
          h(Row, { label: "每次唤醒注入判断参数", hint: "有近期对话才注入；关掉后仍可收尾，但模型看不到实时信号" },
            h("input", { className: "qbw-switch", type: "checkbox", checked: cv("promptInWake", true) !== false, onChange: (e) => setC("promptInWake", e.target.checked) })),
          h(Row, { label: "收尾摘要上限（字）", hint: "summary 写这次收在哪" },
            h("input", { className: "qbw-input", type: "number", min: 20, max: 500, value: cv("maxSummaryChars", 160), onChange: (e) => setC("maxSummaryChars", Number(e.target.value) || 160) })),
          h(Row, { label: "下次接法上限（字）", hint: "nextOpening 写下一次可以怎么开始" },
            h("input", { className: "qbw-input", type: "number", min: 10, max: 300, value: cv("maxNextOpeningChars", 120), onChange: (e) => setC("maxNextOpeningChars", Number(e.target.value) || 120) }))));
    }

    // ── 群分层：小群保留积极唤醒，大群/高活跃群收紧 ───────────────────────
    // 详细设置里内联展开（不再用旧弹窗）。
    function ToolProfileRow({ cfg, set }) {
      return h(Row, { label: "工具面模式", hint: "默认平衡档；切换后需重启 DSH 才生效" },
        h("select", {
          className: "qbw-select",
          value: cfg?.socialV2?.toolProfile || "balanced",
          onChange: (e) => set?.(["socialV2", "toolProfile"], e.target.value),
        },
          h("option", { value: "full" }, "全量（兼容）"),
          h("option", { value: "balanced" }, "平衡（推荐）"),
          h("option", { value: "compact" }, "最省")));
    }

    function GroupPolicyPanel({ busy, setBusy, toast, embedded = false }) {
      const [data, setData] = useState(null);
      const [policy, setPolicy] = useState(null);
      const [err, setErr] = useState("");
      const load = useCallback(async () => {
        try {
          const r = await api("/group-policy");
          setData(r);
          setPolicy(r.policy ?? {});
          setErr("");
        } catch (e) { setErr(e.message); }
      }, []);
      useEffect(() => { void load(); }, [load]);
      const persist = async (next) => {
        setBusy("group-policy-save");
        try {
          const body = {
            largeThreshold: Number(next.largeThreshold) || 200,
            activeMessageThreshold: Number(next.activeMessageThreshold) || 60,
            overrides: next.overrides ?? {},
          };
          const r = await api("/group-policy", { method: "POST", body });
          setData((d) => ({ ...(d ?? {}), policy: r.policy }));
          setPolicy(r.policy ?? body);
          toast("群分层已保存", { level: "ok", source: "platform:qq:group-policy" });
        } catch (e) { toast("群分层保存失败", { level: "error", source: "platform:qq:group-policy", detail: String(e.message || ""), hint: String(e.hint || "稍后重试；仍失败可到「诊断」查看。") }); } finally { setBusy(""); }
      };
      const save = () => persist(policy ?? {});
      const setOverride = (key, value) => {
        const next = { ...(policy ?? {}), overrides: { ...(policy?.overrides ?? {}), [key]: value } };
        setPolicy(next);
        // 选择即保存：避免“点保存没反应/弹窗里找不到保存”。
        void persist(next);
      };
      if (!data && !err) return h("div", { className: embedded ? "qbw-hint" : "qbw-card" }, h("div", { className: "qbw-hint" }, "群分层读取中…"));
      return h("div", { className: embedded ? null : "qbw-card", style: embedded ? null : { marginBottom: "var(--qbw-space-3)" } },
        embedded ? null : h("h4", null, "群分层（小群积极 / 大群收紧）"),
        err ? h("div", { className: "qbw-err" }, err) : null,
        h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-1)" } },
          h("label", { className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-2)" } },
            "大群人数阈值",
            h("input", { className: "qbw-input", type: "number", min: 20, max: 5000, value: policy?.largeThreshold ?? 200, onChange: (e) => setPolicy((p) => ({ ...(p ?? {}), largeThreshold: Number(e.target.value) })) })),
          h("label", { className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-2)" } },
            "高活跃阈值（近 10 分钟消息）",
            h("input", { className: "qbw-input", type: "number", min: 5, max: 5000, value: policy?.activeMessageThreshold ?? 60, onChange: (e) => setPolicy((p) => ({ ...(p ?? {}), activeMessageThreshold: Number(e.target.value) })) }))),
        h("div", { className: "qbw-warnbox", style: { marginTop: "var(--qbw-space-2)" } },
          "⚠️ 人数过多或过于活跃的群会明显加快额度消耗，请谨慎设置大群/高活跃阈值，避免把朋友群误判成大群。"),
        h("div", { className: "qbw-list", style: { marginTop: "var(--qbw-space-2)" } },
          ...(data?.groups ?? []).slice(0, 30).map((g) => h("div", { key: g.key, className: "qbw-item" },
            h("div", null,
              h("div", { className: "qbw-label" }, g.name || "未命名群聊", h("span", { className: "qbw-badge" }, g.tier === "large" ? "大群" : "小群")),
              h("div", { className: "qbw-hint" }, "人数 " + (g.memberCount || "未知") + " · 近 10 分钟 " + (g.activityCount ?? 0) + " 条 · " + ({ auto: "自动判定", manual: "手动判定", override: "手动指定", fallback: "按默认" }[g.source] || "自动判定"))),
            h("select", { className: "qbw-select", value: policy?.overrides?.[g.key] || g.override || "auto", onChange: (e) => setOverride(g.key, e.target.value) },
              h("option", { value: "auto" }, "自动"),
              h("option", { value: "small" }, "强制小群"),
              h("option", { value: "large" }, "强制大群"))))
        ),
        h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
          h(Btn, { onClick: save, disabled: !!busy || busy === "group-policy-save" }, busy === "group-policy-save" ? "保存中…" : "保存群分层"),
          h(Btn, { kind: "qbw-btn2", onClick: load, disabled: !!busy }, "刷新群列表"),
          h("span", { className: "qbw-hint" }, "改完点「保存群分层」；保存后桥接收到的下一条消息生效。")));
    }

    // ── 模型与思考强度：读写子系统自己的 model/effort，桥接没启动也能选 ─────
    // R34：QQ 页先用；R37 起工作页复用同一个组件（subsystem="work"），避免两份逻辑漂移。
    // 选择直接写 config，桥接起来后的下一条消息生效；离线时用最近一次读到的目录（宿主缓存）兜底。
    function ModelSettingsCard({ cfg, set, busy, toast, reload, subsystem = "qq", label = "QQ" }) {
      const savedModel = String(getPath(cfg ?? {}, ["subsystems", subsystem, "model"]) ?? "").trim();
      const savedEffort = String(getPath(cfg ?? {}, ["subsystems", subsystem, "effort"]) ?? "").trim();
      const [info, setInfo] = useState(null);
      const [model, setModel] = useState(savedModel);
      const [effort, setEffort] = useState(savedEffort);
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [err, setErr] = useState("");
      useEffect(() => { setModel(savedModel); }, [savedModel]);
      useEffect(() => { setEffort(savedEffort); }, [savedEffort]);
      const load = useCallback(async () => {
        setLoading(true);
        try {
          const r = await api("/dsh/model");
          setInfo(r);
          setErr("");
        } catch (e) {
          setInfo(null);
          setErr(e.message);
        } finally { setLoading(false); }
      }, []);
      useEffect(() => { void load(); }, [load]);

      const models = Array.isArray(info?.models) ? info.models : [];
      const offline = info?.offline === true;
      const catalogMissing = models.length === 0;
      const dirty = model.trim() !== savedModel || effort !== savedEffort;
      const effortLabel = (id) => id === "low" ? "low（最省，日常聊天）" : id === "high" ? "high（平衡）" : "max（最烧，复杂任务）";
      const modelOptions = (() => {
        const list = [{ value: "", label: "留空：跟随 DSH 默认模型" }];
        for (const m of models) {
          const value = `${m.provider}/${m.model}`;
          if (list.some((x) => x.value === value)) continue;
          list.push({
            value,
            label: `${m.name || m.model} · ${m.model}${m.imageInput === true ? " · 支持图片" : m.imageInput === false ? " · 仅文本" : ""}${m.price?.label ? ` · ${m.price.label}` : ""}`,
          });
        }
        if (savedModel && !list.some((x) => x.value === savedModel)) list.splice(1, 0, { value: savedModel, label: `${savedModel}（当前配置）` });
        return list;
      })();

      const save = async () => {
        setSaving(true);
        try {
          const body = { qq: { subsystems: { [subsystem]: { model: model.trim(), effort } } } };
          const r = await api("/config", { method: "POST", body });
          if (r?.ok === false) throw new Error(r.error || "保存失败");
          set?.(["subsystems", subsystem, "model"], model.trim());
          set?.(["subsystems", subsystem, "effort"], effort);
          toast(`已保存${model.trim() ? ` ${model.trim()}` : "（跟随默认）"}${effort ? ` · ${effort}` : ""}；${label} 下一条消息生效`, { level: "ok", source: "platform:model" });
          await reload?.();
        } catch (e) {
          toast("模型设置保存失败", { level: "error", source: "platform:model", detail: String(e.message || "") + (e.hint ? `；${e.hint}` : ""), hint: String(e.hint || "稍后重试；改动仍保留在输入框中。") });
        } finally { setSaving(false); }
      };

      return h("div", { className: "qbw-qq-mini" },
        h("div", { className: "qbw-hint" }, `只影响${label}子系统，不会改掉 DSH 全局默认模型；留空 = 跟随 DSH 默认。`),
        offline
          ? h("div", { className: "qbw-warnbox", style: { margin: "var(--qbw-space-2) 0" } },
            info?.hint || `桥接没启动：下面是上次读到的模型清单${info?.cachedAt ? `（${fmtTime(info.cachedAt)}）` : ""}。现在选好保存，等桥接起来后下一条消息生效。`)
          : null,
        err ? h("div", { className: "qbw-err" }, `读不到模型目录：${err}${catalogMissing ? "；可以直接填 provider/model" : ""}`) : null,
        h("div", { className: "qbw-qq-mini-grid" },
          h("label", { className: "qbw-qq-mini-field", title: `留空 = 跟随 DSH 默认模型；选具体模型只影响${label}子系统` },
            h("span", null, "模型"),
            catalogMissing
              ? h("input", {
                className: "qbw-input", id: "dshModelSelect", value: model,
                placeholder: "provider/model（可留空）",
                onChange: (e) => setModel(e.target.value),
              })
              : h("select", {
                className: "qbw-select", id: "dshModelSelect",
                value: model, disabled: !!busy || saving,
                onChange: (e) => setModel(e.target.value),
              }, modelOptions.map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label)))),
          h("label", { className: "qbw-qq-mini-field", title: "low 最省；max 最烧。留空则用 DSH 默认强度" },
            h("span", null, "思考强度"),
            h("select", {
              className: "qbw-select", id: "dshEffortSelect",
              value: effort, disabled: !!busy || saving,
              onChange: (e) => setEffort(e.target.value),
            },
              h("option", { value: "" }, "留空：跟随 DSH 默认"),
              ["low", "high", "max"].map((id) => h("option", { key: id, value: id }, effortLabel(id)))))),
        h("div", { className: "qbw-qq-mini-actions" },
          h(Btn, {
            onClick: save,
            disabled: !!busy || saving || !dirty,
            title: dirty ? `写入${label}子系统自己的模型/强度；下一条消息生效` : "没有改动",
          }, saving ? "保存中…" : "保存"),
          h(Btn, { kind: "qbw-btn2", onClick: load, disabled: loading || saving }, loading ? "读取中…" : "刷新"),
          h("span", { className: "qbw-hint" }, dirty ? "有改动还没保存" : catalogMissing ? "未读到目录：可手填" : "已保存")));
    }

    // ── P41：交付（把画画/工作成品发给主人私聊）────────────────────────────
    // P64-R6：拆成「待发成品 / 最近发送」两张并排折叠卡（同一行、同宽等高），
    // 刷新与选文件都在卡头；最近发送不再用原生 <details>。
    function DeliveryCard({ toast, enabled: qqEnabled = true }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [busy, setBusy] = useState(false);
      const [loading, setLoading] = useState(false);
      const load = useCallback(async () => {
        if (!qqEnabled) { setLoading(false); return; }
        setLoading(true);
        try { setData(await api("/deliveries")); setErr(""); }
        catch (e) { setErr(e.message || "读不到交付清单"); }
        finally { setLoading(false); }
      }, [qqEnabled]);
      // P77-S9：QQ 关着时不自动请求交付清单（桥接没跑也不在关态顶红），打开并保存后再读。
      useEffect(() => {
        if (qqEnabled) { void load(); return; }
        setData(null); setErr(""); setLoading(false);
      }, [qqEnabled, load]);

      const run = async (body, okText) => {
        if (!qqEnabled) return;
        setBusy(true);
        try {
          const r = await api("/deliveries", { method: "POST", body });
          toast?.(String(r?.text || okText), { level: "ok", source: "platform:qq:delivery" });
          await load();
        } catch (e) {
          toast?.("交付操作没成功", { level: "error", source: "platform:qq:delivery", detail: String(e.message || ""), hint: String(e.hint || "") });
        } finally { setBusy(false); }
      };
      const pickAndSend = async () => {
        if (!qqEnabled) return;
        const r = await browseNative("file", "选择要发给主人的文件").catch((e) => ({ ok: false, error: e.message }));
        if (!r?.ok || !r.path) { if (!r?.ok) toast?.("没有选到文件", { level: "error", source: "platform:qq:delivery", detail: String(r?.error || "") }); return; }
        // P69-S4：手动选文件直发主人私聊也走同一套确认（对照待发清单的 sendPending）。
        const okay = await askConfirm({
          title: "把选中的文件发给主人私聊？",
          message: `收件人：主人私聊（${owner || "主人 QQ"}）\n文件：${r.path}`,
          hint: "会真的出站；只发到你的私聊，不发群。",
          confirmText: "发送",
          danger: true,
        });
        if (!okay) return;
        await run({ action: "operator-send", path: r.path }, "已发送");
      };
      const sendPending = async (item) => {
        const ok = await askConfirm({
          title: `把「${item.name || item.item}」发给主人私聊？`,
          message: `收件人：主人私聊（${owner || "主人 QQ"}）\n文件：${item.name || item.item}`,
          hint: "会真的出站；只发到你的私聊，不发群。",
          confirmText: "发送",
        });
        if (ok) await run({ action: "send", item: item.item }, "已发送");
      };

      const pending = Array.isArray(data?.pending) ? data.pending : [];
      const recent = Array.isArray(data?.recent) ? data.recent : [];
      const deliveryOn = data?.enabled !== false;
      const owner = String(data?.owner || "").trim();
      const sourceText = (source) => (source === "paint" ? "画画" : source === "work" ? "工作" : source === "operator" ? "手动" : source || "—");

      const pendingCard = h(CollapsibleCard, {
        id: "qq-delivery-pending",
        title: "待发成品",
        summary: data ? `待发 ${pending.length} 件 · 失败待补 ${Number(data?.failed || 0)} 条` : (qqEnabled ? "读不到桥接状态" : "QQ 已关闭"),
        badge: { text: "只发主人私聊" },
        defaultCollapsed: false,
        help: "交付 = 把这个角色画画/工作做出来的成品（图片、视频、音频、Word/PPT/PDF、压缩包）发到你的 QQ 私聊。角色只能用「待发清单」里的编号，不能指定本机路径；群聊和非主人私聊一律拒绝。大小/频率在「详细设置 → 交付文件」里调。",
        actions: [
          h(Btn, { kind: "qbw-btn2", onClick: () => load(), disabled: loading || busy || !qqEnabled, title: qqEnabled ? "重新读取交付清单" : "先启用 QQ 并保存" }, loading ? "刷新中…" : "刷新"),
          h(Btn, { kind: "qbw-btn2", onClick: pickAndSend, disabled: busy || !qqEnabled, title: qqEnabled ? "选择本机文件发到主人私聊（会再确认）" : "先启用 QQ 并保存" }, busy ? "发送中…" : "选择本机文件发送…"),
        ],
      },
        !qqEnabled
          ? h("div", { className: "qbw-hint" }, "QQ 子系统关着：交付清单与最近发送暂不读取，也不会因桥接没跑报错；打开上方开关并保存后再看。")
          : null,
        data
          ? h("div", { className: "qbw-hint" }, `交付：${deliveryOn ? "开" : "关"}${owner ? ` · 主人 ${owner}` : " · 还没配主人 QQ"}`)
          : null,
        h("div", { className: "qbw-hint" }, "「选文件」只有你能点；角色只能用清单编号，不能指定路径。"),
        qqEnabled && err ? h("div", { className: "qbw-err", style: { margin: "var(--qbw-space-2) 0" } }, `读不到交付清单：${err}（桥接可能没启动；本版新接口要重启 DSH 后才在）`) : null,
        qqEnabled && pending.length
          ? h("div", { className: "qbw-list", style: { marginTop: "var(--qbw-space-2)" } }, pending.slice(0, 20).map((item) => h(Row, {
            key: item.item,
            label: `${item.index}. ${item.name || "（无名）"}`,
            hint: `${item.kind || "文件"} · ${fmtBytes(item.bytes)} · ${sourceText(item.source)} · ${fmtTime(item.at)}`,
          }, h(Btn, { kind: "qbw-btn2", disabled: busy, onClick: () => sendPending(item) }, "发给我"))))
          : (qqEnabled ? h(EmptyState, { title: "还没有待发的成品", when: "画画 / 工作做完后会自动出现在这里，再点「刷新」就能看到", className: "qbw-delivery-empty" }) : null));

      const recentCard = h(CollapsibleCard, {
        id: "qq-delivery-recent",
        title: "最近发送",
        summary: `${recent.length} 条`,
        defaultCollapsed: true,
        help: "这里只记发到主人私聊的成品；「重发」会再发一次同一件。",
        actions: [h(Btn, { kind: "qbw-btn2", onClick: () => load(), disabled: loading || busy || !qqEnabled, title: qqEnabled ? "重新读取最近发送" : "先启用 QQ 并保存" }, loading ? "刷新中…" : "刷新")],
      },
        !qqEnabled
          ? h("div", { className: "qbw-hint" }, "QQ 子系统关着：最近发送暂不读取。")
          : recent.length
          ? recent.map((item) => h(Row, {
            key: `${item.item}-${item.at}`,
            label: item.name || item.item,
            hint: `${item.by === "operator" ? "主人手动" : item.by === "startup" ? "补发" : "角色"} · ${fmtTime(item.at)}${item.messageId ? ` · ${item.messageId}` : ""}`,
          }, h(Btn, { kind: "qbw-btn3", disabled: busy, onClick: () => run({ action: "resend", item: item.item }, "已重发") }, "重发")))
          : h(EmptyState, { title: "还没有发送记录", when: "成品发到主人私聊后会记在这里；重发也从这里点" }));

      return h("div", { className: "qbw-delivery-row" }, pendingCard, recentCard);
    }

    // ── P55-R6：本会话技巧（每个群/私聊一份；只读）──────────────────────────
    // 数据走宿主只读代理 /qq-notes → 桥接 /api/socialV2/qq-note（控制台令牌只读）。
    // v1 不做主人编辑：要看正文点「查看」；要改直接改文件或用 home_qq_note。
    function QqNotesCard({ toast, enabled: qqEnabled = true }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      // P55-R6：宿主还是旧版时接口 404 —— 用中性提示，不弹红 toast（重启后自动出现列表）。
      const [notReady, setNotReady] = useState(false);
      const [loading, setLoading] = useState(false);
      const [detail, setDetail] = useState(null);
      const load = useCallback(async () => {
        if (!qqEnabled) { setData(null); setErr(""); setNotReady(false); setLoading(false); return; }
        setLoading(true);
        try {
          const r = await api("/qq-notes?action=list");
          setData(r);
          setErr("");
          setNotReady(false);
        } catch (e) {
          setData(null);
          setErr(e.message || "读不到本会话技巧");
          setNotReady(e.status === 404);
          if (e.status !== 404) toast?.("读不到本会话技巧", { level: "warn", source: "platform:qq:notes", detail: String(e.message || ""), hint: String(e.hint || "") });
        } finally { setLoading(false); }
      }, [qqEnabled]);
      // P77-S9：QQ 关着时不自动请求技巧列表（桥接没跑也不在关态红），打开并保存后再读。
      useEffect(() => {
        if (qqEnabled) { void load(); return; }
        setData(null); setErr(""); setNotReady(false); setLoading(false);
      }, [qqEnabled, load]);

      const items = Array.isArray(data?.items) ? data.items : [];
      const totalEntries = items.reduce((sum, item) => sum + (Number(item.entries) || 0), 0);
      const latest = items[0] || null;
      const shortTime = (iso) => {
        if (!iso) return "—";
        const date = new Date(iso);
        if (Number.isNaN(date.getTime())) return String(iso).slice(0, 16);
        const pad = (n) => String(n).padStart(2, "0");
        return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
      };
      // 列表只给摘要（词=意思 / 待确认），不把正文铺在页面上；正文要点「查看」单独读。
      const recentText = (item) => {
        const entries = Array.isArray(item?.recentEntries)
          ? item.recentEntries
          : (Array.isArray(item?.recent) ? item.recent.map((term) => ({ term, meaning: "", status: "pending" })) : []);
        const list = entries.slice(0, 3);
        if (!list.length) return "还没有词条";
        return list.map((entry) => (entry.status === "confirmed"
          ? `${entry.term}=${entry.meaning || "（没写意思）"}`
          : `${entry.term}=待确认`)).join("；");
      };
      const openDetail = async (key) => {
        setDetail({ key, loading: true, body: "", count: 0, updatedAt: "", error: "", hint: "" });
        try {
          const r = await api(`/qq-notes?action=read&targetKey=${encodeURIComponent(key)}`);
          setDetail({
            key, loading: false, body: String(r?.body || ""),
            count: Number(r?.count) || 0, updatedAt: r?.updatedAt || "", error: "", hint: "",
          });
        } catch (e) {
          setDetail({ key, loading: false, body: "", count: 0, updatedAt: "", error: e.message || "读不到这一份", hint: e.hint || "" });
        }
      };

      return h("div", { className: "qbw-card", style: { marginBottom: "var(--qbw-space-2)" } },
        h("div", { className: "qbw-label", style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-1)", flexWrap: "wrap" } },
          "本会话技巧",
          h("span", { className: "qbw-badge" }, "按群/私聊分文件"),
          h(HoverHint, {
            text: "每个群、每个私聊对象各一份技巧文件（词义/口癖/备注），只有对应会话能读写。这里是只读视图：改正文直接改文件，或让 ta 用 home_qq_note(append) 一条一条记；群聊里不会读到别的群的词。",
            label: "技巧说明",
          }),
          h("span", { style: { marginLeft: "auto" } },
            h(Btn, { kind: "qbw-btn2", onClick: () => load(), disabled: loading || !qqEnabled, title: qqEnabled ? "重新读取技巧列表" : "先启用 QQ 并保存" }, loading ? "刷新中…" : "刷新"))),
        h("div", { className: "qbw-hint" },
          "只有对应会话能读写自己那份；B站/工作/画画不记这类技巧。列表只给摘要，正文点「查看」单独读。"),
        !qqEnabled
          ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "QQ 子系统关着：本会话技巧暂不读取，也不会因桥接没跑报错；打开上方开关并保存后再看。")
          : err
          ? (notReady
            ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "接口还没就绪：宿主重启后这张卡会显示列表。")
            : h("div", { className: "qbw-err", style: { margin: "var(--qbw-space-2) 0" } }, `读不到本会话技巧：${err}`))
          : null,
        !qqEnabled ? null : err
          ? (notReady
            ? null
            : h("div", { className: "qbw-hint" }, "桥接或宿主可能还没重启；重启后这张卡会显示列表。"))
          : h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
            items.length
              ? `共 ${items.length} 个会话 · ${totalEntries} 条 · 最近更新 ${shortTime(latest?.updatedAt)}`
              : "还没有；遇到新词或口癖，可以告诉 ta 记下来"),
        qqEnabled && items.length
          ? h("div", { className: "qbw-list", style: { marginTop: "var(--qbw-space-2)" } },
            items.slice(0, 20).map((item) => h("div", {
              key: item.key,
              className: "qbw-item",
              style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap" },
            },
              h("div", { style: { minWidth: 0, flex: "1 1 260px" } },
                h("div", { className: "qbw-label" }, item.key,
                  h("span", { className: "qbw-badge" }, `${Number(item.entries) || 0} 条`)),
                h("div", { className: "qbw-hint", style: { overflowWrap: "anywhere" } },
                  `${shortTime(item.updatedAt)} · ${recentText(item)}`)),
              h(Btn, { kind: "qbw-btn2", onClick: () => openDetail(item.key) }, "查看"))))
          : null,
        detail
          ? h("div", {
            className: "qbw-modal-backdrop",
            onClick: (e) => { if (e.target === e.currentTarget) setDetail(null); },
          },
            h("div", { className: "qbw-modal", style: { maxWidth: "760px", maxHeight: "82vh", overflow: "auto" } },
              h("h3", null, "本会话技巧 · ", detail.key),
              detail.loading
                ? h("div", { className: "qbw-hint" }, "读取中…")
                : detail.error
                  ? h("div", { className: "qbw-err" }, `${detail.error}${detail.hint ? `；${detail.hint}` : ""}`)
                  : h("pre", {
                    style: {
                      whiteSpace: "pre-wrap", overflowWrap: "anywhere",
                      fontSize: "var(--qbw-font-lg)", lineHeight: "var(--qbw-leading-1)", margin: 0,
                      maxHeight: "60vh", overflow: "auto",
                    },
                  }, detail.body || "（空文件）"),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
                "只读：要改可以直接告诉 ta 记下来。",
                detail.count ? ` · ${detail.count} 条 · ${shortTime(detail.updatedAt)}` : ""),
              h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
                h(Btn, { kind: "qbw-btn2", onClick: () => setDetail(null) }, "关闭"))))
          : null);
    }

    // ── P59-R11：多 QQ 通道卡（每个角色挂哪个号 / 在不在线 / 端口）──────────
    // 与「桥接启停」分开：桥接是进程，通道是「账号 → 角色」的绑定。
    // 数据：GET /qq-channels?refresh=1（宿主 qq-channels 服务，已打码、无 token）
    //       GET /character-profile?all=1（头像/对外昵称，复用同一个头像接口）
    function QqChannelsCard({ goTab, toast, enabled = true }) {
      const [data, setData] = useState(null);
      const [profiles, setProfiles] = useState([]);
      const [err, setErr] = useState("");
      const [loading, setLoading] = useState(false);
      const [notReady, setNotReady] = useState(false);

      const load = useCallback(async () => {
        if (!enabled) { setLoading(false); setErr(""); setNotReady(false); setData(null); return; }
        setLoading(true);
        try {
          let channels = null;
          try {
            channels = await api("/qq-channels?refresh=1");
          } catch (e) {
            if (e.status === 404) { setNotReady(true); setChannelsMissing(true); return; }
            throw e;
          }
          setNotReady(false);
          setData(channels);
          setErr("");
        } catch (e) {
          setErr(e.message || "通道状态没读出来");
        } finally {
          setLoading(false);
        }
      }, [enabled]);
      // 页面上没有列表时不要每 10 秒打一次 SnowLuma：只有上一轮成功返回过通道才继续探。
      const [channelsMissing, setChannelsMissing] = useState(false);
      useEffect(() => {
        if (enabled) { void load(); return; }
        setData(null); setErr(""); setNotReady(false); setLoading(false);
      }, [enabled, load]);
      useEffect(() => {
        void (async () => {
          try {
            const p = await api("/character-profile?all=1");
            setProfiles(Array.isArray(p?.characters) ? p.characters : []);
          } catch {}
        })();
      }, []);
      useEffect(() => {
        if (!enabled) return undefined;
        const timer = setInterval(() => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          void load();
        }, 10000);
        return () => clearInterval(timer);
      }, [enabled, load, channelsMissing]);

      const rows = Array.isArray(data?.channels) ? data.channels : [];
      const issues = Array.isArray(data?.issues) ? data.issues : [];
      const profileById = {};
      for (const row of Array.isArray(profiles) ? profiles : []) if (row?.id) profileById[row.id] = row;
      const avatarFor = (id) => {
        const hit = profileById[id];
        return hit && hit.hasAvatar && hit.avatarUrl ? hit.avatarUrl : "";
      };
      const nameFor = (row) => {
        const hit = profileById[row.characterId];
        return String(hit?.displayName || "").trim() || String(row.characterName || "").trim() || String(row.characterId || "（未绑定角色）");
      };
      const rowNode = (row) => {
        const url = avatarFor(row.characterId);
        const name = nameFor(row);
        const online = row.online === true;
        const portText = `${row.httpPort || "—"} / ${row.wsPort || "—"}`;
        return h("div", {
          key: `${row.characterId}-${row.uinMasked}`,
          className: "qbw-channel-row",
          "data-channel-character": row.characterId || "",
          "data-channel-online": online ? "true" : "false",
        },
          h("span", { className: "qbw-channel-avatar", "aria-hidden": "true" },
            url
              ? h("img", { src: url, alt: "", loading: "lazy" })
              : h("span", { className: "qbw-channel-initial" }, String(name || "?").slice(0, 1))),
          h("div", { className: "qbw-channel-main" },
            h("div", { className: "qbw-channel-line" },
              h("span", { className: "qbw-channel-name" }, name),
              row.primary ? h("span", { className: "qbw-badge ok" }, "主通道") : null,
              h("span", { className: "qbw-channel-qq" }, row.uinMasked || "（未取到 QQ 号）")),
            h("div", { className: "qbw-channel-line qbw-hint" },
              h("span", { className: `qbw-channel-dot${online ? " is-on" : ""}`, "aria-hidden": "true" }),
              h("span", null, online ? "在线" : "离线"),
              h("span", { className: "qbw-channel-sep" }, "·"),
              h("span", null, `HTTP ${row.httpPort || "—"} / WS ${row.wsPort || "—"}`),
              row.source === "legacy" ? h("span", { className: "qbw-channel-sep" }, "· 旧配置映射") : null),
            row.lastError
              ? h("div", { className: "qbw-channel-error", title: String(row.lastError) }, `最近错误：${String(row.lastError)}`)
              : null),
          rows.length && goTab
            ? h(Btn, { kind: "qbw-btn3", onClick: () => goTab("characters") }, "去角色卡绑号")
            : null);
      };

      return h("div", { className: "qbw-card qbw-channels-card", "data-p59-channels": "1", style: { marginBottom: "var(--qbw-space-2)" } },
        h("div", { className: "qbw-label", style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-1)", flexWrap: "wrap" } }, "通道",
          h("span", { className: `qbw-badge${!enabled ? "" : (rows.length ? (rows.every((r) => r.online) ? " ok" : " warn") : "")}` },
            !enabled ? "已关闭" : (rows.length ? `${rows.length} 个账号` : "未绑定")),
          h(HoverHint, {
            text: "通道 = 一个角色挂一个 QQ 号。每个号一条独立的 OneBot WS/HTTP；消息、会话记录与出站都按号分开。这里只显示打码后的 QQ 号与端口，不显示任何令牌。",
            label: "通道说明",
          }),
          h("span", { style: { marginLeft: "auto", display: "inline-flex", gap: "var(--qbw-space-1)" } },
            data !== null && !rows.length && goTab
              ? h(Btn, { kind: "qbw-btn3", onClick: () => goTab("characters") }, "到角色卡填 QQ 号")
              : null,
            h(Btn, { kind: "qbw-btn2", onClick: () => { void load(); toast?.("通道状态已刷新", { level: "ok", source: "platform:qq:channels" }); }, disabled: loading || !enabled, title: enabled ? "重新读取每个角色的 QQ 通道" : "先启用 QQ 并保存" }, loading ? "刷新中…" : "刷新通道"))),
        h("div", { className: "qbw-hint" },
          "与「桥接启停」分开：桥接是进程，通道是「账号 → 角色」的绑定；每 10 秒自动刷新（页面不可见时不刷新），令牌与明文 QQ 号不会出现在这里。"),
        !enabled
          ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" }, "data-p59-channels-off": "1" },
            "QQ 子系统关着：通道（账号 → 角色绑定）暂不刷新，也不会因 SnowLuma 没跑报错；打开上方开关并保存后再看。")
          : h("div", { className: "qbw-channels-content" },
          notReady
          ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "接口还没就绪：宿主重启后这张卡会显示通道。")
          : err
            ? h("div", { className: "qbw-err", style: { margin: "var(--qbw-space-2) 0" } }, `读不到通道：${err}`)
            : null,
        issues.length
          ? h("div", { className: "qbw-warnbox", style: { marginTop: "var(--qbw-space-2)" } },
            ...issues.slice(0, 4).map((item, index) => h("div", { key: `issue-${index}`, style: { overflowWrap: "anywhere" } },
              `⚠️ ${item.code ? `${item.code}：` : ""}${item.error || ""}${item.hint ? `（${item.hint}）` : ""}`)))
          : null,
        rows.length
          ? h("div", { className: "qbw-channels" }, ...rows.map(rowNode))
          : h("div", { className: "qbw-channel-empty", "data-p59-channels-empty": "1" },
            h("span", { className: "qbw-channel-empty-avatar", "aria-hidden": "true" }, "QQ"),
            h("div", null,
              h("div", { className: "qbw-channel-name" }, "还没有通道"),
                h("div", { className: "qbw-hint" }, "到角色卡 →「对外资料」给这个角色填 QQ 号（5–12 位数字）；一个号只能挂一个角色。")))));
    }

    function QQTab({ cfg, set, admin, setAdmin, overview, busy, setBusy, toast, reload, goTab, onSave, onAdminDiscardContext }) {      // 收尾参数由详细设置里的「对话收尾」模块统一渲染，schema 组不再重复一遍；
      // R34 起 SnowLuma 连接参数也收进「详细设置 → SnowLuma 连接与启动」，不再混在通用参数表里。
      // P40：工具开关搬到「系统 → 工具」页，这里只留一个入口，避免两处各改一份。
      const groups = [...QQ_FIELDS].filter((g) => !["SnowLuma"].includes(g.group) && !String(g.group || "").includes("同类账号") && !String(g.group || "").includes("同类保护"));
      groups.push(...QQ_EXTRA_FIELDS);
      const ownerQQ = admin?.qq || cfg?.ownerQQ || overview?.mode?.ownerQQ || "";
      const [refreshing, setRefreshing] = useState(false);
      // P77-S9：实际运行态以已保存配置/overview 为准（草稿开关只影响头部与保存）；关态首屏全部中性。
      const platformState = platformRuntimeEnabled("qq", cfg, overview);
      const qqOn = platformState.saved === true;
      const refreshQq = async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
          await reload?.();
          toast?.("QQ 状态已刷新", { level: "ok", source: "platform:qq:refresh" });
        } catch (e) {
          toast?.("QQ 状态没刷新成功", { level: "error", source: "platform:qq:refresh", detail: String(e?.message || ""), hint: String(e?.hint || "稍后重试；仍失败可到「诊断」查看。") });
        } finally { setRefreshing(false); }
      };
      // P45-R8 五面同构：QQ 面的“我在做什么 / 我需要什么 / 最近事件”，只用已有真实数据。
      const qqLive = overview?.bridge?.snowluma ?? {};
      const qqKernel = overview?.subsystems?.kernel ?? {};
      const qqMode = overview?.mode ?? {};
      const qqClosure = overview?.bridge?.closure?.latest ?? null;
      const homeEnabled = getPath(cfg ?? {}, ["characterHome", "enabled"]) !== false;
      const hhmm = (value) => {
        const n = Number(value) || 0;
        if (!n) return "";
        try { return new Date(n).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
      };
      const qqDoing = [
        {
          key: "channel", tag: "通道",
          title: qqLive.connected ? "SnowLuma 已连接" : (qqLive.everConnected ? "SnowLuma 已断开" : "SnowLuma 未连接"),
          detail: qqLive.connected ? `桥接端口 ${overview?.bridge?.port ?? "—"} · 消息可以收发` : (overview?.snowluma?.diagnosis?.hint || "先启动 SnowLuma 并扫码"),
          // P69-S4：从未连上是中性缺失态；曾连上又断开才需要处理（warn）。
          tone: qqLive.connected ? "ok" : qqLive.everConnected ? "warn" : "",
        },
        {
          key: "allow", tag: "名单",
          title: `群 ${Number(qqMode.allowGroups) || 0} · 私聊 ${Number(qqMode.allowPrivate) || 0}`,
          detail: "白名单 / 黑名单在下方「谁能用」卡里，可编辑；这里只显示摘要，改完要保存",
        },
      ];
      if (qqClosure) {
        qqClosure.reason ? qqDoing.push({
          key: "closure", tag: "收尾",
          title: `最近一次收尾：${String(qqClosure.reason || "自然收尾")}`,
          detail: qqClosure.summary ? `收在「${String(qqClosure.summary).slice(0, 40)}」` : "已记录结束点",
          tone: "ok",
        }) : null;
      }
      const qqNeeds = [];
      if (Number(qqKernel.pendingEvents) > 0) {
        qqNeeds.push({ key: "events", tag: "待处理", title: `待处理事件 ${qqKernel.pendingEvents} 件`, detail: "主循环信箱/命令表；不是排队消息", tone: "warn" });
      }
      if (!homeEnabled) {
        qqNeeds.push({ key: "context", tag: "上下文", title: "角色之家上下文已关", detail: "仍会收发，但模型拿不到角色卡、内心和记忆", tone: "warn" });
      }
      const qqEvents = [];
      if (qqClosure?.at) qqEvents.push({ key: "closure", time: hhmm(qqClosure.at) || "—", what: `对话收尾 · ${String(qqClosure.reason || "自然收尾")}`, tag: "收尾" });
      if (qqLive.connected) qqEvents.push({ key: "channel", time: hhmm(Date.now()), what: "SnowLuma 通道正常，可以收发", tag: "通道", tone: "ok" });
      // 关态不渲染活动/待办面板（不拿残留桥接状态吓人）；打开并保存后再显示真实摘要。
      const qqFaceBoard = qqOn ? h(FaceBoard, { doing: qqDoing, needs: qqNeeds, events: qqEvents }) : null;
      const allowGroups = Array.isArray(cfg?.allow?.groups) ? cfg.allow.groups.length : 0;
      const allowPeople = Array.isArray(cfg?.allow?.private) ? cfg.allow.private.length : 0;
      const denyTotal = ["users", "groups", "private"].reduce((sum, key) => sum + (Array.isArray(cfg?.deny?.[key]) ? cfg.deny[key].length : 0), 0);
      const adminCount = (admin?.qq || admin?.biliMid) ? 1 : 0;
      const qqModelSummary = `模型 ${String(cfg?.subsystems?.qq?.model || "").trim() || "跟随 DSH 默认"} · 强度 ${String(cfg?.subsystems?.qq?.effort || "").trim() || "默认"}`;
      return h("div", { className: "qbw-qq-page" },
        // ① 统一平台头部：平台身份 + 唯一一个可编辑子系统开关 + 本页「刷新状态」。
        h(PlatformHeader, { platform: "qq", cfg, set, overview, busy, refreshing, onRefresh: refreshQq, refreshLabel: "刷新状态" }),
        // ①.2 与微信 / B站 同骨的三张状态卡（连接 / SnowLuma 安装 / 自动启动权限）；只读「QQ 开关」卡已并入头部。
        h(SnowLumaStatusBar, { overview, busy, reload, enabled: qqOn, onRetry: reload }),
        h(QqChannelsCard, { goTab, toast, enabled: qqOn }),

        // ② ta 正在做什么 / 需要什么 / 最近事件（FaceBoard：只见于启用态）
        qqFaceBoard,

        // ③ 三张名单：管理员 / 白名单 / 黑名单对称小卡，默认展开直接可改
        h("div", { className: "qbw-rw-section-title" }, "谁能用 · 三张名单",
          h(HoverHint, { text: "管理员管审批和 B站 对齐；白名单决定哪些群/私聊能触发 ta；黑名单优先于白名单，命中就不回复、不写记忆。三张卡并排，改完点底部「保存并生效」。", label: "名单说明" })),
        h(CardGrid, { cols: 3, id: "qq-lists" },
          h(AdminCard, {
            admin, onChange: setAdmin,
            qqPrivate: cfg?.allow?.private ?? [], qqAllowAll: cfg?.allowAllWhenEmpty === true,
            toast, onDiscardContext: onAdminDiscardContext, defaultCollapsed: false, platform: "qq",
          }),
          h(WhitelistCard, {
            allow: cfg?.allow ?? {}, allowAll: cfg?.allowAllWhenEmpty === true, ownerQQ,
            onAllowChange: (key, list) => set(["allow", key], list),
            onAllowAllChange: (value) => set(["allowAllWhenEmpty"], value),
            defaultCollapsed: false,
          }),
          h(BlacklistCard, {
            deny: cfg?.deny ?? {}, ownerQQ,
            onDenyChange: (key, list) => set(["deny", key], list),
            defaultCollapsed: false,
          })),

        // ④ 常用设置直接可看可改：唤醒/等待/收尾（旧配置）、逐群策略、模型、连接、节奏、工具入口（2 列）
        h(CardGrid, { cols: 2, id: "qq-settings" },
          h(InfoCard, { id: "qq-wake", title: "唤醒、等待与收尾", summary: "统一 5 分钟静默 · 最多补发 2 次 · 收尾为旧配置" },
            h("div", { className: "qbw-hint" }, chatWaitSummary(cfg)),
            h("div", { className: "qbw-hint" }, "收尾是旧配置：聊到自然结束点记下「收在这、下次怎么接」，不改下一次唤醒，也不等于潜水。"),
            h(ClosureCard, { cfg, set, overview, busy, reload, embedded: true })),
          h(ChatPolicyCard, { platform: "qq", toast }),
          h(InfoCard, { id: "qq-model", title: "模型与思考强度", summary: qqModelSummary },
            h(ModelSettingsCard, { cfg, set, busy, toast, reload, subsystem: "qq", label: "QQ" })),
          h(InfoCard, { id: "qq-snowluma", title: "SnowLuma 连接与启动", summary: "网关地址、启动权限；只探测与拉起，不安装、不代扫码" },
            h(SnowLumaConnectionCard, { overview, busy, toast, reload, cfg, set })),
          h(ChatPacingCard, { cfg, set }),
          h(InfoCard, {
            id: "qq-tools", title: "工具开关", summary: "已搬到「系统 → 工具」页；这里只留入口",
            actions: goTab ? [
              h(Btn, { kind: "qbw-btn3", onClick: () => goTab("characters") }, "改提示词"),
              h(Btn, { onClick: () => goTab("tools") }, "去工具页"),
            ] : null,
          },
            h("div", { className: "qbw-hint" }, "工具开关、每个系统能看到什么都在「系统 → 工具」页；QQ 的提示词段已移到「角色卡 → 提示词注入」。"))),

        // ⑤ 交付与技巧（保留原能力；待发成品/最近发送仍是两张并排卡）
        h(DeliveryCard, { toast, enabled: qqOn }),
        h(QqNotesCard, { toast, enabled: qqOn }),

        // ⑥ 旧配置与高级参数：只留一个用 v2 新键的折叠（默认收起；老用户旧「全部收起」不覆盖）
        h(AdvancedFold, {
          id: "qq-detailed-settings", title: "详细设置（旧配置与高级参数）",
          summary: "群分层 · 同类保护入口 · 旧工具面模式 · 其他高级字段；QQ 的提示词段在「角色卡 → 提示词注入」",
        },
          h("div", { className: "qbw-hint" }, "常用项已在上面直接可改；这里只放旧配置与高级参数。模型、SnowLuma 连接、逐群策略、发送节奏都在上面。"),
          h(InfoCard, {
            id: "qq-group-tier", title: "群分层", summary: "小群积极 / 大群收紧；阈值与手动覆盖",
            help: "小群保留关键词/提问/概率等积极唤醒；大群或高活跃群只保留 @、叫名字、拍一拍、引用等真正点名。未知群先按小群处理。自动判定：成员数 ≥ 阈值，或近 10 分钟非自己消息 ≥ 阈值 → 大群；手动覆盖优先。",
          }, h(GroupPolicyPanel, { busy, setBusy, toast, embedded: true })),
          h(InfoCard, {
            id: "qq-same-account", title: "同类保护", summary: "已移到「系统 → 同类保护」",
            actions: goTab ? h(Btn, { onClick: () => goTab("same-account") }, "打开同类保护") : null,
          },
            h("div", { className: "qbw-hint" }, "识别词、阈值、冷却、最近触发和 B站 参数都在那一页。")),
          h(InfoCard, { id: "qq-tool-profile", title: "工具面模式（旧）", summary: "三种档位；现在工具按角色和场景自动给，这里只留兼容旧配置" },
            h(ToolProfileRow, { cfg, set })),
          h(InfoCard, { id: "qq-advanced-fields", title: "其他高级参数", summary: "旧提示词段/临时路径/接发参数等；改完点底部保存" },
            h(FieldGroups, {
              groups, cfg, set,
              readOnly: (f) => f.readOnly || (f.path.join(".") === "self.mid") || (f.path.join(".") === "self.name"),
              onSave, categories: QQ_ADV_CATEGORIES,
              groupExtra: (g) => g.group === "连接与身份" ? h(Row, { label: "运行模式" },
                h("div", { className: "qbw-hint", style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-1)" } },
                  "工具仿真",
                  h(HoverHint, { text: "没有可切换的模式：页面不再提交 /mode（旧版固定为 reserved2）。需要全工具执行请用「开关 → 工作」子系统。", label: "运行模式说明" }))) : null,
            }))));
    }

    // ── B站标签页 ───────────────────────────────────────────────────────────
    // ── B站自动化：今天用了多少（只读）──────────────────────────────────

﻿
