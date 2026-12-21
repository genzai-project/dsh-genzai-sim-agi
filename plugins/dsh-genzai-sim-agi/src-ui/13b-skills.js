/* ============================================================================
 * 13b-skills —— 角色之家 · 技巧（P27 固定高度工作台）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 布局：
 *   · 顶部工具栏：搜索 / 标签 / 读者筛选 / 新建 / 待审
 *   · 工作台：左列表（书号+标题+标签）、右详情（内容/权限/记录在 R6 分页）
 *   · 固定高度 + 左右各自滚动；窄面板折一栏
 *   · 底部折叠：程序总开关、提示词入口、桌宠模块
 * 数据：GET /skills 快照（v4：no/readers/tags/shelves/requests/tagPool）；
 *       POST /skills 动作 save/delete/run/set-enabled/set-readers/set-shelf/approve-request/reject-request/search/save-examples。
 * 原则：技巧是经验，不是命令；删除=归档；提示词只给工具入口，不注入正文。
 * ========================================================================== */
    function SkillsTab({ qq, setQq, busy, setBusy, toast, goTab, onDirtyChange,
      currentCharacterId, currentCharacterName }) {
      const BLANK_SKILL = {
        id: "", no: 0, title: "", summary: "", whenToUse: "", tags: "", readers: [],
        text: true, program: false, permissions: 1, body: "", code: "",
        inputExample: "", enabled: false, languageMode: false, readonly: false,
        examplesRaw: "", examplesTemplate: "",
      };
      const [lib, setLib] = useState(null);
      const [libErr, setLibErr] = useState("");
      const [query, setQuery] = useState("");
      const [tag, setTag] = useState("");
      const [channel, setChannel] = useState("");
      // P58-R6：使用情况筛选/排序（从没用过 / 用得少 / 按次数）。
      const [useFilter, setUseFilter] = useState("all");
      const [sortBy, setSortBy] = useState("no");
      const [selected, setSelected] = useState("");
      const [detail, setDetail] = useState(null);
      const [draft, setDraft] = useState(null);
      const [savedDraft, setSavedDraft] = useState(null);
      const [busyKey, setBusyKey] = useState("");
      const [runInput, setRunInput] = useState("{}");
      const [runResult, setRunResult] = useState(null);
      const [examplesText, setExamplesText] = useState("");
      const [showSettings, setShowSettings] = useState(false);
      const [detailTab, setDetailTab] = useState("content");
      const [contentLayer, setContentLayer] = useState("text");
      const [showPending, setShowPending] = useState(false);
      const [approveTarget, setApproveTarget] = useState("");
      const [rejectReasons, setRejectReasons] = useState({});
      const skillDirty = Boolean(draft) && JSON.stringify(draft) !== JSON.stringify(savedDraft);
      useEffect(() => { onDirtyChange?.(skillDirty); }, [skillDirty, onDirtyChange]);
      // P60-R9：技巧页读写的对象 = 运行身份（R8 单指针）。
      const targetId = String(currentCharacterId || "").trim();
      const editingName = String(currentCharacterName || lib?.character?.name || "").trim();
      // P58-R14：写入提示带上角色名，防改错人。
      const withWho = (text) => (editingName ? `${text} · ${editingName}` : text);
      // 换角色后上一本书的选中/草稿都不属于新角色，清掉，避免把 A 的技巧存到 B。
      const lastEditingRef = useRef(targetId);
      useEffect(() => {
        if (lastEditingRef.current === targetId) return;
        lastEditingRef.current = targetId;
        setSelected("");
        setDetail(null);
        setDraft(null);
        setSavedDraft(null);
        setRunResult(null);
        setShowPending(false);
        setApproveTarget("");
      }, [targetId]);

      const loadLib = useCallback(async () => {
        setLibErr("");
        try {
          const r = await api(withCharacterId(`/skills?q=${encodeURIComponent(query)}&tag=${encodeURIComponent(tag)}`, targetId));
          if (r.ok === false) throw new Error(`${r.error || "读取技巧失败"}${r.hint ? `；${r.hint}` : ""}`);
          setLib(r);
        } catch (e) { setLibErr(e.message); }
      }, [query, tag, targetId]);
      useEffect(() => { void loadLib(); }, [loadLib]);

      // P64-R5：原生 confirm → 站内 askConfirm；编辑器「取消」也要走它（改到一半点取消不再直接丢草稿）。
      const confirmDiscard = async () => (!skillDirty ? true : askConfirm({
        title: "当前编辑还没保存，要放弃吗？",
        message: "这段正文/程序改动会丢掉；想留下就先点「保存」。",
        confirmText: "放弃改动",
        cancelText: "继续编辑",
        danger: true,
      }));

      const pick = useCallback(async (entry, skipConfirm = false) => {
        if (!entry) return;
        if (!skipConfirm && !(await confirmDiscard())) return;
        setSelected(entry.id);
        setDraft(null);
        setSavedDraft(null);
        setBusyKey("read");
        try {
          const r = await api(withCharacterId(`/skills?entry=${encodeURIComponent(entry.id)}`, targetId));
          if (r.ok === false) throw new Error(`${r.error || "读取技巧失败"}${r.hint ? `；${r.hint}` : ""}`);
          setDetail(r.entry);
          setExamplesText(r.entry.examples?.raw || "");
          setRunInput(r.entry.inputExample || "{}");
          setRunResult(null);
          setDetailTab("content");
          setContentLayer(r.entry.program && !r.entry.text ? "program" : "text");
          setShowPending(false);
          setApproveTarget("");
        } catch (e) { toast(`✗ ${e.message}`); setDetail(null); } finally { setBusyKey(""); }
      }, [skillDirty, toast, targetId]);

      const newSkill = async () => {
        if (!(await confirmDiscard())) return;
        setSelected("");
        setDetail(null);
        setRunResult(null);
        setShowPending(false);
        setApproveTarget("");
        const blank = { ...BLANK_SKILL, readers: [] };
        setDraft(blank);
        setSavedDraft(blank);
      };

      const startEdit = () => {
        if (!detail || detail.readonly || detail.languageMode) return;
        const base = {
          ...BLANK_SKILL,
          id: detail.id, no: detail.no, title: detail.title, summary: detail.summary || "",
          whenToUse: detail.whenToUse || "",
          tags: (detail.tags || []).join("，"), readers: Array.isArray(detail.readers) ? detail.readers.slice() : [],
          text: detail.text !== false, program: detail.program === true,
          permissions: Number(detail.permissions) || 1, body: detail.body || "", code: detail.code || "",
          inputExample: detail.inputExample || "", enabled: detail.enabled === true,
        };
        setDraft(base);
        setSavedDraft(base);
        setApproveTarget("");
        setShowPending(false);
      };

      const saveDraft = async () => {
        if (!draft || draft.readonly) return;
        if (draft.languageMode) { toast("✗ 语言模式正文去「提示词注入 → 语言模式」改；这里只编辑对话参考"); return; }
        if (!draft.title.trim()) { toast("✗ 标题要填"); return; }
        if (!draft.text && !draft.program) { toast("✗ 至少留一层：文本或程序"); return; }
        if (draft.text && !draft.body.trim()) { toast("✗ 文本层的正文不能为空"); return; }
        if (draft.program && !draft.code.trim()) { toast("✗ 程序层的代码不能为空"); return; }
        setBusyKey("save");
        try {
          const fields = {
            id: draft.id, title: draft.title.trim(), summary: draft.summary.trim(),
            whenToUse: String(draft.whenToUse || "").trim().slice(0, 40),
            tags: draft.tags.split(/[，,]/).map((x) => x.trim()).filter(Boolean),
            readers: draft.readers,
            kind: draft.text && draft.program ? "both" : draft.program ? "program" : "text",
            text: draft.text === true, program: draft.program === true,
            body: draft.text ? draft.body : "", code: draft.program ? draft.code : "",
            permissions: draft.program ? Number(draft.permissions) || 1 : 0,
            inputExample: draft.program ? draft.inputExample : "",
            enabled: draft.program && draft.enabled === true,
          };
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: approveTarget
            ? { action: "approve-request", commandId: approveTarget, ...fields }
            : { action: "save", ...fields } });
          if (r.ok === false) throw new Error(`${r.error || "保存失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho(approveTarget ? "✓ 已批准并保存" : "✓ 技巧已保存"));
          setApproveTarget("");
          await loadLib();
          await pick({ id: r.entry?.id || draft.id }, true);
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const saveExamples = async () => {
        if (!detail?.id || !detail.languageMode) return;
        setBusyKey("examples");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "save-examples", id: detail.id, text: examplesText } });
          if (r.ok === false) throw new Error(`${r.error || "保存失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho(`✓ 对话参考已保存（${r.entry?.examples?.total || 0} 条）`));
          await pick({ id: detail.id });
          await loadLib();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const resolveProposal = async (proposal, decision) => {
        setBusyKey("proposal");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "resolve-proposal", proposalId: proposal.id, decision } });
          if (r.ok === false) throw new Error(`${r.error || "处理失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho(decision === "approve" ? "✓ 已确认" : "✓ 已拒绝"));
          await loadLib();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const toggleReader = async (readerId) => {
        if (!detail?.id) return;
        const current = Array.isArray(detail.readers) ? detail.readers : [];
        const next = current.includes(readerId) ? current.filter((id) => id !== readerId) : [...current, readerId];
        setBusyKey("readers");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "set-readers", id: detail.id, readers: next } });
          if (r.ok === false) throw new Error(`${r.error || "读者保存失败"}${r.hint ? `；${r.hint}` : ""}`);
          setDetail((d) => d ? { ...d, readers: r.entry?.readers ?? next, tags: r.entry?.tags ?? d.tags } : d);
          if (r.ok) setLib(r);
          toast(withWho("✓ 读者已更新"));
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const shelfOp = async (channelId, op, direction = 0) => {
        if (!detail?.no) { toast("✗ 先保存这条技巧拿到书号"); return; }
        setBusyKey("shelf");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "set-shelf", channel: channelId, no: detail.no, op, direction } });
          if (r.ok === false) throw new Error(`${r.error || "书单保存失败"}${r.hint ? `；${r.hint}` : ""}`);
          setLib(r);
          toast(withWho("✓ 书单已更新"));
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const approveRequest = async (req) => {
        setBusyKey("approve");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "approve-request", commandId: req.commandId } });
          if (r.ok === false) throw new Error(`${r.error || "批准失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho("✓ 已批准"));
          setShowPending(false);
          await loadLib();
          if (r.entry?.id) await pick({ id: r.entry.id }, true);
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const rejectRequest = async (req) => {
        const reason = String(rejectReasons[req.commandId] || "").trim() || "主人未通过";
        setBusyKey("reject");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "reject-request", commandId: req.commandId, reason } });
          if (r.ok === false) throw new Error(`${r.error || "拒绝失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho("✓ 已拒绝"));
          setRejectReasons((prev) => ({ ...prev, [req.commandId]: "" }));
          await loadLib();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const editRequest = (req) => {
        const request = req.request || {};
        const base = {
          ...BLANK_SKILL,
          title: request.title || "",
          summary: request.summary || "",
          tags: (request.tags || []).join("，"),
          readers: Array.isArray(request.readers) ? request.readers.slice() : [],
          text: Boolean(request.body), program: Boolean(request.code),
          body: request.body || "", code: request.code || "",
          inputExample: request.inputExample || "",
          permissions: Number(request.permissions) || 1,
          enabled: false,
        };
        setSelected("");
        setDetail(null);
        setDraft(base);
        setSavedDraft({ ...BLANK_SKILL });
        setApproveTarget(req.commandId);
        setShowPending(false);
      };

      const removeSkill = async () => {
        if (!detail?.id || detail.readonly) return;
        if (detail.languageMode) { toast("✗ 语言模式不能归档；要恢复默认去「提示词注入 → 语言模式」"); return; }
        if (!(await askConfirm({
          title: `归档技巧「${detail.title}」？`,
          message: "会移到 skills/_archive，不会真删。",
          confirmText: "归档",
          danger: true,
        }))) return;
        setBusyKey("delete");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "delete", id: detail.id } });
          if (r.ok === false) throw new Error(`${r.error || "归档失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho("✓ 已归档"));
          setSelected("");
          setDetail(null);
          await loadLib();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const toggleEnabled = async () => {
        if (!detail?.id || !detail.program) return;
        const next = !detail.enabled;
        if (next && !(await askConfirm({
          title: "允许模型运行这段程序？",
          message: "它只能处理输入并返回 JSON，不能发消息/联网/读写文件；但仍是模型写的代码，请先自己读一遍。",
          confirmText: "允许运行",
          danger: true,
        }))) return;
        setBusyKey("enabled");
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "set-enabled", id: detail.id, enabled: next } });
          if (r.ok === false) throw new Error(`${r.error || "切换失败"}${r.hint ? `；${r.hint}` : ""}`);
          toast(withWho(next ? "✓ 已允许模型运行" : "✓ 已停用，模型不能再运行"));
          await pick({ id: detail.id });
          await loadLib();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusyKey(""); }
      };

      const runProgram = async () => {
        if (!detail?.id || !detail.program) return;
        let input;
        try { input = JSON.parse(runInput || "{}"); } catch { toast("✗ 输入不是合法 JSON"); return; }
        setBusyKey("run");
        setRunResult(null);
        try {
          const r = await api(withCharacterId("/skills", targetId), { method: "POST", body: { action: "run", id: detail.id, input } });
          if (r.ok === false) throw new Error(`${r.error || "运行失败"}${r.hint ? `；${r.hint}` : ""}`);
          let pretty = r.output;
          try { pretty = JSON.stringify(JSON.parse(r.output), null, 2); } catch {}
          setRunResult({ ok: true, output: pretty, logs: r.logs || "" });
        } catch (e) {
          setRunResult({ ok: false, error: e.message });
        } finally { setBusyKey(""); }
      };

      const formatNo = (no) => (Number(no) > 0 ? `#${String(Number(no)).padStart(3, "0")}` : "—");
      const readerLabel = (id) => (lib?.readers ?? []).find((r) => r.id === id)?.label || id;
      const kindText = (entry) => entry.text && entry.program ? "文本+程序" : entry.program ? "程序" : "文本";
      const sourceChip = (entry) => entry.createdBy === "main"
          ? h("span", { key: "src", className: "qbw-chip" }, "主循环")
          : entry.createdBy === "qq" || entry.createdBy === "bili" || entry.createdBy === "work"
            ? h("span", { key: "src", className: "qbw-chip" }, "子系统申请")
            : h("span", { key: "src", className: "qbw-chip" }, "主人添加");

      const useCountOf = (entry) => Math.max(0, Number(entry?.useCount) || 0);
      // 上次 12-07：只显示月-日，列表一栏够用；ISO 原文留在「记录」页。
      const shortUsedAt = (iso) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
        return m ? `${m[2]}-${m[3]}` : "";
      };
      const usageText = (entry) => {
        const used = useCountOf(entry);
        const at = shortUsedAt(entry.lastUsedAt);
        return `用 ${used} 次${at ? ` · 上次 ${at}` : " · 还没用过"}`;
      };
      const entries = (lib?.entries ?? [])
        .filter((entry) => {
          const used = useCountOf(entry);
          if (useFilter === "never" && used !== 0) return false;
          if (useFilter === "low" && used > 2) return false;
          if (!channel) return true;
          if (channel === "none") return Array.isArray(entry.readers) && entry.readers.length === 0;
          return Array.isArray(entry.readers) && entry.readers.includes(channel);
        })
        .slice()
        .sort((a, b) => {
          if (sortBy === "useAsc") return useCountOf(a) - useCountOf(b) || (Number(a.no) || 0) - (Number(b.no) || 0);
          if (sortBy === "useDesc") return useCountOf(b) - useCountOf(a) || (Number(a.no) || 0) - (Number(b.no) || 0);
          return (Number(a.no) || 0) - (Number(b.no) || 0);
        });
      const tagOptions = [...new Set(lib?.tagPool ?? [])].filter((item) => !item.startsWith("功能:")).slice(0, 12);
      const pendingCount = (lib?.requests ?? []).length;
      const proposalCount = (lib?.proposals ?? []).length;
      const channelOptions = [
        { id: "", label: "全部读者" },
        ...(lib?.readers ?? []).map((r) => ({ id: r.id, label: r.label })),
        { id: "none", label: "仅主循环/工作" },
      ];

      const listPane = h("div", { className: "qbw-skill-pane" },
        h("div", { className: "qbw-skill-pane-head" },
          h("b", null, "技巧库"),
          lib ? h("span", { className: "qbw-badge" }, `${lib.stats?.total ?? 0} 条`) : null,
          h(HoverHint, { text: "书号固定、删了不复用；列表只给索引（标题/标签/读者），正文点开才读。" })),
        h("div", { className: "qbw-skill-scroll qbw-skill-list" },
          entries.length
            ? entries.map((entry) => h("div", {
              key: entry.id,
              className: "qbw-skill-row" + (selected === entry.id ? " on" : ""),
              onClick: () => pick(entry), role: "button", tabIndex: 0,
            },
              h("div", { className: "qbw-skill-row-top" },
                h("span", { className: "qbw-skill-no" }, formatNo(entry.no)),
                h("span", { className: "qbw-skill-row-title" }, entry.title),
                h("span", { className: "qbw-skill-row-kind" }, kindText(entry)),
                entry.program ? h("span", { className: "qbw-skill-row-kind" }, entry.enabled ? "程序 · 可运行" : "程序 · 草稿") : null),
              h("div", { className: "qbw-skill-row-sum" }, entry.summary || "（无摘要）"),
              h("div", { className: "qbw-skill-row-use" }, usageText(entry)),
              h("div", { className: "qbw-skill-row-tags" },
                (entry.tags || []).slice(0, 3).map((tagName) => h("span", { key: tagName, className: "qbw-skill-tag" }, tagName)),
                Array.isArray(entry.readers) && entry.readers.length
                  ? h("span", { className: "qbw-skill-row-readers" }, entry.readers.map(readerLabel).join(" / "))
                  : h("span", { className: "qbw-skill-row-readers" }, "仅主循环/工作"))))
            : h("div", { className: "qbw-skill-empty" }, lib
              ? (useFilter !== "all"
                ? "这个筛选下还没有技巧：要么都在用，要么还没人用过。换个筛选，或用上方工具行的「新建技巧」加一条。"
                : "还没有匹配的技巧；换个搜索/标签试试，或用上方工具行的「新建技巧」加一条。")
              : "读取中…")));

      const contentBody = (() => {
        if (!detail) return null;
        const hasText = detail.text === true;
        const hasProgram = detail.program === true;
        const layer = hasText && hasProgram ? contentLayer : (!hasText && hasProgram ? "program" : "text");
        return h("div", null,
          h("div", { className: "qbw-skill-when" },
            detail.whenToUse
              ? `什么时候用：${detail.whenToUse}`
              : "什么时候用：（还没填；提示词会退到摘要前 24 字）"),
          detail.summary ? h("div", { className: "qbw-skill-summary" }, detail.summary) : null,
          h("div", { className: "qbw-skill-meta" },
            h("span", { className: "qbw-chip", title: detail.app ? "旧版小程序技巧（已停用）" : undefined }, kindText(detail)),
            hasProgram ? h("span", { className: "qbw-chip" + (detail.enabled ? " ok" : "") }, detail.enabled ? "程序 · 可运行" : "程序 · 草稿") : null,
            h("span", { className: "qbw-chip" }, `用过 ${detail.useCount || 0} 次`)),
          (detail.tags || []).length
            ? h("div", { className: "qbw-skill-row-tags", style: { margin: "var(--qbw-space-2) 0" } },
              detail.tags.map((tagName) => h("span", { key: tagName, className: "qbw-skill-tag" }, tagName)))
            : null,
          hasText && hasProgram
            ? h("div", { className: "qbw-skill-subtabs" },
              h("button", { type: "button", className: layer === "text" ? "on" : "", onClick: () => setContentLayer("text") }, "正文"),
              h("button", { type: "button", className: layer === "program" ? "on" : "", onClick: () => setContentLayer("program") }, "程序"))
            : null,
          layer === "text"
            ? h("div", null,
              h("div", { className: "qbw-label" }, "正文"),
              h("pre", { className: "qbw-skill-pre" }, detail.body || "（空）"))
            : h("div", null,
              h("div", { className: "qbw-label" }, "程序（纯函数）"),
              h("pre", { className: "qbw-skill-pre qbw-mono" }, detail.code || "（空）"),
              h("div", { className: "qbw-skill-run-box" },
                h("div", { className: "qbw-label" }, "试运行"),
                h("textarea", { className: "qbw-textarea qbw-mono", rows: 3, value: runInput, onChange: (e) => setRunInput(e.target.value), placeholder: '{"a":1}' }),
                h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
                  h(Btn, { kind: "qbw-btn2", onClick: runProgram, disabled: !!busyKey || !detail.enabled || Number(detail.permissions) !== 1 }, busyKey === "run" ? "运行中…" : "试运行"),
                  h("span", { className: "qbw-hint" }, !detail.enabled ? "先允许程序运行" : Number(detail.permissions) !== 1 ? "当前只允许 1 级纯计算" : "只跑代码，不发消息/不写文件")),
                runResult ? h("div", { className: "qbw-skill-run" + (runResult.ok ? "" : " err") },
                  h("b", null, runResult.ok ? "输出" : "运行失败"),
                  h("pre", null, runResult.ok ? runResult.output : runResult.error)) : null)));
      })();

      const accessBody = !detail ? null : h("div", null,
        h("div", { className: "qbw-label" }, "读者名单",
          h(HoverHint, { text: "主循环/工作永远全读；这里勾的是 QQ/B站/桌宠。改完立即生效，不用保存。" })),
        h("div", { className: "qbw-skill-readers" },
          (lib?.readers ?? []).map((reader) => h("label", { key: reader.id, className: "qbw-skill-reader" },
            h("input", {
              type: "checkbox", checked: (detail.readers || []).includes(reader.id),
              disabled: detail.readonly || !!busyKey,
              onChange: () => toggleReader(reader.id),
            }), reader.label))),
        h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-1) 0 var(--qbw-space-3)" } },
          (detail.readers || []).length ? "没勾的系统看不到；主循环/工作不受影响。" : "当前只有主循环/工作能读。"),
        h("div", { className: "qbw-label" }, "常用书单",
          h(HoverHint, { text: "书单只存书号，只影响提示词/工具里“先露哪些”，不是白名单；书单外的仍可 search 到。" })),
        detail.no
          ? (lib?.channels ?? []).map((ch) => {
            const list = lib?.shelves?.[ch.id] ?? [];
            const pos = list.indexOf(detail.no);
            return h("div", { key: ch.id, className: "qbw-skill-shelfrow" },
              h("span", { className: "qbw-skill-shelfname" }, ch.label),
              h("span", { className: "qbw-hint" }, pos >= 0 ? `第 ${pos + 1} 位` : "未加入"),
              h("div", { className: "qbw-actions" },
                pos >= 0
                  ? h(Btn, { kind: "qbw-btn3", disabled: !!busyKey, onClick: () => shelfOp(ch.id, "remove") }, "移出")
                  : h(Btn, { kind: "qbw-btn2", disabled: !!busyKey, onClick: () => shelfOp(ch.id, "add") }, "加入"),
                pos > 0 ? h(Btn, { kind: "qbw-btn3", disabled: !!busyKey, onClick: () => shelfOp(ch.id, "move", -1) }, "↑") : null,
                pos >= 0 && pos < list.length - 1 ? h(Btn, { kind: "qbw-btn3", disabled: !!busyKey, onClick: () => shelfOp(ch.id, "move", 1) }, "↓") : null));
          })
          : h("div", { className: "qbw-hint" }, "保存后才有书号，才能进书单。"));

      const historyBody = !detail ? null : h("div", null,
        h("div", { className: "qbw-kv" }, h("span", null, "来源"), h("span", null, detail.source === "model" ? "模型/主循环" : "主人")),
        h("div", { className: "qbw-kv" }, h("span", null, "创建 / 批准"), h("span", null, `${detail.createdBy || "—"} / ${detail.approvedBy || "—"}`)),
        h("div", { className: "qbw-kv" }, h("span", null, "创建时间"), h("span", null, detail.createdAt || "—")),
        h("div", { className: "qbw-kv" }, h("span", null, "最近修改"), h("span", null, detail.updatedAt || "—")),
        h("div", { className: "qbw-kv" }, h("span", null, "使用"), h("span", null, `${detail.useCount || 0} 次${detail.lastUsedAt ? ` · 上次 ${detail.lastUsedAt}` : ""}`)),
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "申请/批准记录在命令表和「待审技巧申请」里；这里只看这条技巧的时间线。"));

      const detailPane = !detail
        ? h("div", { className: "qbw-skill-pane" },
          h(EmptyState, {
            title: "从左边选一条技巧",
            when: "看它什么时候用、正文/程序、读者和最近使用；要改点「编辑」",
            action: "还没有技巧就用上方工具行的「新建技巧」",
          }))
        : h("div", { className: "qbw-skill-pane" },
          h("div", { className: "qbw-skill-pane-head" },
            h("div", { className: "qbw-skill-titleline" },
              h("span", { className: "qbw-skill-no" }, formatNo(detail.no)),
              h("b", null, detail.title),
              sourceChip(detail)),
            h("div", { className: "qbw-actions" },
              detail.languageMode
                ? h(Btn, { kind: "qbw-btn3", onClick: () => goTab?.("characters") }, "去提示词注入改正文")
                : h(Btn, { kind: "qbw-btn2", onClick: startEdit, disabled: !!busyKey }, "编辑"),
              detail.program
                ? h(Btn, { kind: detail.enabled ? "qbw-btn3" : "qbw-btn2", onClick: toggleEnabled, disabled: !!busyKey }, busyKey === "enabled" ? "切换中…" : detail.enabled ? "停用程序" : "允许程序运行")
                : null,
              detail.id
                ? h(Btn, { kind: "qbw-btn3", onClick: removeSkill, disabled: !!busyKey }, "归档")
                : null)),
          h("div", { className: "qbw-skill-tabs" },
            h("button", { type: "button", className: detailTab === "content" ? "on" : "", onClick: () => setDetailTab("content") }, "内容"),
            h("button", { type: "button", className: detailTab === "access" ? "on" : "", onClick: () => setDetailTab("access") }, "权限与书单"),
            h("button", { type: "button", className: detailTab === "history" ? "on" : "", onClick: () => setDetailTab("history") }, "记录")),
          h("div", { className: "qbw-skill-scroll" },
            detailTab === "access" ? accessBody : detailTab === "history" ? historyBody : contentBody));

      const editorPane = !draft
        ? null
        : h("div", { className: "qbw-skill-pane" },
          h("div", { className: "qbw-skill-pane-head" },
            h("b", null, approveTarget ? "编辑后批准" : draft.id ? `编辑 ${formatNo(draft.no)}` : "新建技巧"),
            h("div", { className: "qbw-actions" },
              h(Btn, { onClick: saveDraft, disabled: !!busyKey }, busyKey === "save" ? "保存中…" : approveTarget ? "批准并保存" : "保存技巧"),
              h(Btn, { kind: "qbw-btn3", onClick: async () => {
                if (!(await confirmDiscard())) return;
                setDraft(null); setSavedDraft(null); setApproveTarget("");
              }, disabled: !!busyKey }, "取消"))),
          h("div", { className: "qbw-skill-scroll" },
            h("div", { className: "qbw-skill-editor" },
              h("div", { className: "qbw-field-row" }, h("label", null, "标题"), h("input", { className: "qbw-input", value: draft.title, onChange: (e) => setDraft((d) => ({ ...d, title: e.target.value })) })),
              h("div", { className: "qbw-field-row" }, h("label", null, "一句话摘要"), h("input", { className: "qbw-input", value: draft.summary, onChange: (e) => setDraft((d) => ({ ...d, summary: e.target.value })) })),
              h("div", { className: "qbw-field-row" }, h("label", null, "什么时候用"),
                h("input", {
                  className: "qbw-input", maxLength: 40, value: draft.whenToUse,
                  placeholder: "发完没回执时先看这条（可空；≤40 字）",
                  onChange: (e) => setDraft((d) => ({ ...d, whenToUse: e.target.value.slice(0, 40) })),
                })),
              h("div", { className: "qbw-hint", style: { marginTop: "calc(-1 * var(--qbw-space-1))" } }, "这句会跟书号、标题一起进提示词（≤400 字里只给一句）；空着就退到摘要前 24 字。"),
              h("div", { className: "qbw-field-row" }, h("label", null, "标签"), h("input", { className: "qbw-input", value: draft.tags, placeholder: "接话，排错，主动", onChange: (e) => setDraft((d) => ({ ...d, tags: e.target.value })) })),
              h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-2)" } }, "谁能读",
                h(HoverHint, { text: "主循环/工作永远全读；这里勾选的是 QQ/B站/桌宠。新技巧默认只有主循环/工作。" })),
              h("div", { className: "qbw-skill-readers" },
                (lib?.readers ?? []).map((reader) => h("label", { key: reader.id, className: "qbw-skill-reader" },
                  h("input", {
                    type: "checkbox", checked: draft.readers.includes(reader.id),
                    onChange: (e) => setDraft((d) => ({ ...d, readers: e.target.checked ? [...d.readers, reader.id] : d.readers.filter((id) => id !== reader.id) })),
                  }), reader.label))),
              h("div", { className: "qbw-field-row" }, h("label", null, "层"),
                h("div", { className: "qbw-kind-seg" },
                  h("button", { type: "button", className: draft.text ? "on" : "", onClick: () => setDraft((d) => ({ ...d, text: !d.text })) }, draft.text ? "文本层 · 开" : "文本层 · 关"),
                  h("button", { type: "button", className: draft.program ? "on" : "", onClick: () => setDraft((d) => ({ ...d, program: !d.program, permissions: d.program ? d.permissions : Math.max(1, Number(d.permissions) || 1) })) }, draft.program ? "程序层 · 开" : "程序层 · 关"))),
              draft.text
                ? h("div", null,
                  h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-2)" } }, "正文（步骤 / 要点 / 反例）"),
                  // minHeight 180px 是结构尺寸（正文编辑区最小高度）；间距/字号走 token。
                  h("textarea", { className: "qbw-textarea qbw-mono", style: { minHeight: "180px" }, value: draft.body, onChange: (e) => setDraft((d) => ({ ...d, body: e.target.value })) }))
                : null,
              draft.program
                ? h("div", null,
                  h("div", { className: "qbw-field-row", style: { marginTop: "var(--qbw-space-2)" } }, h("label", null, "程序权限"),
                    h("select", { className: "qbw-select", value: String(draft.permissions), onChange: (e) => setDraft((d) => ({ ...d, permissions: Number(e.target.value) || 0 })) },
                      ...(lib?.permissionLevels ?? []).map((level) => h("option", { key: level.level, value: String(level.level) }, `${level.level} · ${level.label}`))),
                    h("span", { className: "qbw-hint" }, "目前只执行 1 级纯计算")),
                  h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-2)" } }, "程序代码（纯函数）"),
                  h("textarea", { className: "qbw-textarea qbw-mono qbw-skill-code", value: draft.code, placeholder: "module.exports = async function run(input) {\n  return { ok: true };\n}", onChange: (e) => setDraft((d) => ({ ...d, code: e.target.value })) }),
                  h("div", { className: "qbw-field-row" }, h("label", null, "输入示例"),
                    h("textarea", { className: "qbw-textarea qbw-mono", rows: 2, value: draft.inputExample, onChange: (e) => setDraft((d) => ({ ...d, inputExample: e.target.value })) })),
                  h("label", { className: "qbw-skill-reader" },
                    h("input", { type: "checkbox", checked: draft.enabled, onChange: (e) => setDraft((d) => ({ ...d, enabled: e.target.checked })) }),
                    "保存后允许模型运行（1 级纯计算）"))
                : null)));

      const languagePane = detail?.languageMode && !draft
        ? h("div", { className: "qbw-skill-pane" },
          h("div", { className: "qbw-skill-pane-head" },
            h("b", null, detail.title),
            h("div", { className: "qbw-actions" },
              h(Btn, { kind: "qbw-btn3", onClick: () => goTab?.("characters") }, "去提示词注入改正文"),
              h(Btn, { onClick: saveExamples, disabled: !!busyKey }, busyKey === "examples" ? "保存中…" : "保存对话参考"))),
          h("div", { className: "qbw-skill-scroll" },
            h("div", { className: "qbw-infobox" }, "语言模式正文只在「提示词注入 → 语言模式」改；这里只编辑对话参考（JSONL）。"),
            h("div", { className: "qbw-label" }, "正文（只读）"),
            h("pre", { className: "qbw-skill-pre" }, detail.body || "（空）"),
            h("div", { className: "qbw-label", style: { marginTop: "var(--qbw-space-2)" } }, "对话参考（JSONL）"),
            h("textarea", { className: "qbw-textarea qbw-mono", rows: 14, value: examplesText, onChange: (e) => setExamplesText(e.target.value) })))
        : null;

      const pendingPane = h("div", { className: "qbw-skill-pane" },
        h("div", { className: "qbw-skill-pane-head" },
          h("b", null, `待审技巧申请（${pendingCount}）`),
          h("div", { className: "qbw-actions" },
            h(Btn, { kind: "qbw-btn3", onClick: () => setShowPending(false) }, "返回详情"))),
        h("div", { className: "qbw-skill-scroll" },
          (lib?.requests ?? []).length
            ? (lib.requests ?? []).map((req) => {
              const request = req.request || {};
              return h("div", { key: req.commandId, className: "qbw-skill-pending" },
                h("div", { className: "qbw-skill-row-top" },
                  h("span", { className: "qbw-skill-no" }, request.requester || "?"),
                  h("b", { className: "qbw-skill-row-title" }, request.title || "（无标题）")),
                h("div", { className: "qbw-hint" },
                  `${request.requesterKey || "—"}${request.reason ? ` · ${request.reason}` : ""}`),
                h("div", { className: "qbw-skill-row-tags" },
                  (request.tags || []).map((tagName) => h("span", { key: tagName, className: "qbw-skill-tag" }, tagName)),
                  h("span", { className: "qbw-skill-row-readers" },
                    (request.readers || []).length ? request.readers.map(readerLabel).join(" / ") : "仅主循环/工作")),
                request.body ? h("pre", { className: "qbw-skill-pre", style: { maxHeight: "120px" } }, request.body.slice(0, 600)) : null,
                request.code ? h("pre", { className: "qbw-skill-pre qbw-mono", style: { maxHeight: "120px" } }, request.code.slice(0, 600)) : null,
                h("input", {
                  className: "qbw-input", placeholder: "拒绝理由（可不填）",
                  value: rejectReasons[req.commandId] || "",
                  onChange: (e) => setRejectReasons((prev) => ({ ...prev, [req.commandId]: e.target.value })),
                }),
                h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
                  h(Btn, { kind: "qbw-btn2", disabled: !!busyKey, onClick: () => approveRequest(req) }, "通过"),
                  h(Btn, { disabled: !!busyKey, onClick: () => editRequest(req) }, "编辑后通过"),
                  h(Btn, { kind: "qbw-btn3", disabled: !!busyKey, onClick: () => rejectRequest(req) }, "拒绝")));
            })
            : h("div", { className: "qbw-skill-empty" }, "没有待审的技巧申请。")));

      const rightPane = showPending ? pendingPane : draft ? editorPane : (languagePane || detailPane);

      return h("div", { className: "qbw-skill-page" },
        // P64-R5：删掉页内重复的「技巧」分类标题（顶栏已有）；工具行就是清单的按钮行。
        h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
          "技巧是经验，不是命令；提示词只给入口，角色先看书单再决定读不读；标签只用于搜索，权限看读者名单。",
          h(HoverHint, { text: "书号固定、归档不复用；读者名单决定 QQ/B站/桌宠能不能读；主循环/工作永远全读。" })),
        libErr ? h("div", { className: "qbw-err", style: { marginBottom: "var(--qbw-space-2)" } }, libErr) : null,
        proposalCount
          ? h("div", { className: "qbw-card qbw-skill-proposals" },
            h("h4", null, "待确认的技巧提议", h("span", { className: "qbw-badge warn" }, `${proposalCount} 条`)),
            ...(lib.proposals ?? []).map((p) => h("div", { key: p.id, className: "qbw-skill-proposal" },
              h("div", { className: "qbw-label" }, p.action === "grant" ? "申请运行权限：" : "提议新技巧：", p.title || p.skillId, h("span", { className: "qbw-chip" }, p.proposedBy)),
              h("div", { className: "qbw-hint" }, p.note || p.summary || "（无说明）"),
              h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-1)" } },
                h(Btn, { kind: "qbw-btn2", disabled: !!busyKey, onClick: () => resolveProposal(p, "approve") }, "批准"),
                h(Btn, { kind: "qbw-btn3", disabled: !!busyKey, onClick: () => resolveProposal(p, "reject") }, "拒绝")))))
          : null,
        h("div", { className: "qbw-skill-toolbar" },
          h("input", {
            className: "qbw-input qbw-skill-search", placeholder: "搜标题/标签，例如 接话、群规、早安",
            value: query, onChange: (e) => setQuery(e.target.value),
          }),
          h("select", { className: "qbw-select qbw-skill-channel", value: channel, onChange: (e) => setChannel(e.target.value) },
            ...channelOptions.map((option) => h("option", { key: option.id, value: option.id }, option.label))),
          h("select", {
            className: "qbw-select qbw-skill-usage", value: useFilter,
            onChange: (e) => setUseFilter(e.target.value), title: "按使用情况筛",
          },
            h("option", { value: "all" }, "全部技巧"),
            h("option", { value: "never" }, "从没用过"),
            h("option", { value: "low" }, "用得少（≤2 次）")),
          h("select", {
            className: "qbw-select qbw-skill-sort", value: sortBy,
            onChange: (e) => setSortBy(e.target.value), title: "排序",
          },
            h("option", { value: "no" }, "按书号"),
            h("option", { value: "useAsc" }, "按次数 · 少在前"),
            h("option", { value: "useDesc" }, "按次数 · 多在前")),
          h(Btn, { kind: "qbw-btn2", onClick: newSkill, disabled: !!busyKey }, "新建技巧"),
          (pendingCount || showPending) ? h(Btn, {
            kind: "qbw-btn3",
            onClick: async () => {
              if (!(await confirmDiscard())) return;
              setDraft(null); setSavedDraft(null);
              setShowPending((v) => !v);
            },
          }, showPending ? "返回详情" : `待审 ${pendingCount}`) : null),
        h("div", { className: "qbw-skill-tagrow" },
          tag ? h("button", { type: "button", className: "qbw-skill-tag on", onClick: () => setTag("") }, `${tag} ×`) : null,
          ...tagOptions.filter((item) => item !== tag).map((item) => h("button", {
            key: item, type: "button", className: "qbw-skill-tag",
            onClick: () => setTag(item),
          }, item))),
        h("div", { className: "qbw-skill-workspace" }, listPane, rightPane),
        h("div", { className: "qbw-skill-bottom" },
          h(Btn, { kind: "qbw-btn3", onClick: () => setShowSettings((v) => !v) }, showSettings ? "收起设置与模块" : "详细设置 · 设置与模块"),
          showSettings
            ? h("div", { className: "qbw-skill-settings" },
              h("div", { className: "qbw-card" },
                h("h4", null, "详细设置", h(HoverHint, { text: "程序总开关；关着时所有程序技巧都不能跑。提示词入口在下面，只给工具名，不注入正文。" })),
                h(Field, {
                  f: SKILLS_FIELDS[0].fields[0],
                  value: qq?.characterHome?.skills?.programsEnabled === true,
                  onChange: (v) => setQq?.(["characterHome", "skills", "programsEnabled"], v),
                })),
              h("div", { className: "qbw-card" },
                h("h4", null, "提示词里会出现的入口"),
                h("pre", { className: "qbw-skill-pre" }, lib?.indexPreview || "（空）")))
            : null));
    }
