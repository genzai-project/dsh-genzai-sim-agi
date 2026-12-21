/* ============================================================================
 * 03-primitives —— 基础控件：Row / Field / ListInput / JsonCell / Section / Module / HelpTip / HoverHint / StatusCard / Btn。
 * 所有标签页都必须用这里的控件，新增控件也加在这里，别在页面里重复造。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    // ── 通用控件 ────────────────────────────────────────────────────────────
    function Row({ label, hint, children, badge }) {
      return h("div", { className: "qbw-row" },
        h("div", null,
          h("div", { className: "qbw-label" }, label, badge ? h("span", { className: "qbw-badge" }, badge) : null),
          hint ? h("div", { className: "qbw-hint" }, hint) : null),
        children);
    }

    // 逗号分隔的列表输入框（2026-10-23 修）：
    // 以前每次按键都把 text 按逗号切开再 join 回去，逗号还没输进去就被吞掉 ✗。
    // 现在本地保存原始文本，输入过程中允许逗号；解析后的数组同步给父组件，失焦时再规范化。
    function ListInput({ value, onChange, readOnly, placeholder, className }) {
      const list = Array.isArray(value) ? value.map(String) : [];
      const joined = list.join("，");
      const [text, setText] = useState(joined);
      const focused = useRef(false);
      const last = useRef(joined);
      useEffect(() => {
        if (!focused.current && joined !== last.current) {
          last.current = joined;
          setText(joined);
        }
      }, [joined]);
      const parse = (raw) => [...new Set(String(raw ?? "").split(/[,，]/).map((s) => s.trim()).filter(Boolean))];
      const commit = (nextText) => {
        const next = parse(nextText);
        last.current = next.join("，");
        onChange(next);
      };
      return h("input", {
        className,
        value: text,
        readOnly,
        placeholder,
        autoComplete: "off",
        onFocus: () => { focused.current = true; },
        onChange: (e) => { setText(e.target.value); commit(e.target.value); },
        onBlur: () => {
          focused.current = false;
          const next = parse(text);
          last.current = next.join("，");
          setText(next.join("，"));
          onChange(next);
        },
      });
    }

    // 毫秒字段的可读输入：存的是 ms，界面上给人选 秒/分钟/小时。
    // 为什么必须转换：原界面直接显示 300000 这种数字，用户根本不知道是 5 分钟。
    function DurationInput({ value, onChange, readOnly, min, max }) {
      const ms = Number.isFinite(Number(value)) ? Number(value) : 0;
      const pickUnit = (v) => (Math.abs(v) >= 3600000 ? "h" : Math.abs(v) >= 60000 ? "m" : "s");
      const [unit, setUnit] = useState(() => pickUnit(ms));
      // 外部把值改成另一个量级时（例如点了「恢复默认」），单位跟着变回最易读的那个。
      useEffect(() => { if (!ms) return; setUnit((prev) => (pickUnit(ms) === prev ? prev : pickUnit(ms))); }, [ms]);
      const factor = unit === "h" ? 3600000 : unit === "m" ? 60000 : 1000;
      const shown = Math.round((ms / factor) * 100) / 100;
      const unitLabel = unit === "h" ? "小时" : unit === "m" ? "分钟" : "秒";
      const human = ms === 0 ? "0 秒" : `${Math.round((ms / factor) * 100) / 100} ${unitLabel}`;
      return h("div", { className: "qbw-duration", style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", flexWrap: "wrap" } },
        h("input", {
          className: "qbw-input", type: "number", step: "any", min: 0, readOnly,
          value: Number.isFinite(shown) ? shown : "",
          style: { maxWidth: "118px" },
          onChange: (e) => {
            const raw = e.target.value;
            if (raw === "") { onChange(undefined); return; }
            let next = Math.round(Number(raw) * factor);
            if (Number.isFinite(min)) next = Math.max(Number(min), next);
            if (Number.isFinite(max)) next = Math.min(Number(max), next);
            onChange(next);
          },
        }),
        h("select", {
          className: "qbw-select", value: unit, disabled: readOnly, style: { maxWidth: "86px" },
          onChange: (e) => setUnit(e.target.value),
        },
          h("option", { value: "s" }, "秒"),
          h("option", { value: "m" }, "分钟"),
          h("option", { value: "h" }, "小时")),
        h("span", { className: "qbw-hint", style: { whiteSpace: "nowrap" }, title: `= ${ms} 毫秒` }, `= ${human}`));
    }

    // 0~1 的比例字段：界面上按百分数编辑（0.6 → 60%），存盘仍是 0~1。
    function PercentInput({ value, onChange, readOnly }) {
      const ratio = Number(value);
      const pct = Number.isFinite(ratio) ? Math.round(ratio * 1000) / 10 : "";
      return h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center" } },
        h("input", {
          className: "qbw-input", type: "number", step: "1", min: 0, max: 100, readOnly,
          value: pct, style: { maxWidth: "104px" },
          onChange: (e) => {
            const raw = e.target.value;
            if (raw === "") { onChange(undefined); return; }
            const n = Math.max(0, Math.min(100, Number(raw)));
            onChange(Math.round((n / 100) * 1000) / 1000);
          },
        }),
        h("span", { className: "qbw-hint", style: { whiteSpace: "nowrap" } }, "%"));
    }

    function Field({ f, value, onChange, readOnly, dflt, onReset }) {
      const common = { className: "qbw-input" + (f.wide ? " wide" : ""), title: f.hint || f.label };
      let control;
      if (f.kind === "switch") {
        control = h("input", { className: "qbw-switch", type: "checkbox", checked: !!value, disabled: readOnly, title: (f.hint || f.label) + "（勾选/取消后保存生效）", onChange: (e) => onChange(e.target.checked) });
      } else if (f.kind === "number") {
        if (f.unit === "ms") control = h(DurationInput, { value, onChange, readOnly, min: f.min, max: f.max });
        else if (f.unit === "ratio") control = h(PercentInput, { value, onChange, readOnly });
        else control = h("input", { ...common, type: "number", step: f.step ?? "any", min: f.min, max: f.max, value: value ?? "", readOnly, placeholder: f.placeholder ?? (value === undefined ? "未设置（用内置默认）" : undefined), onChange: (e) => onChange(e.target.value === "" ? undefined : Number(e.target.value)) });
      } else if (f.kind === "select") {
        const selectOptions = (f.options ?? []).map((opt) => {
          const [v, l] = Array.isArray(opt) ? opt : [opt, opt];
          return h("option", { key: v, value: v, title: l + "（选择后保存生效）" }, l);
        });
        // 下架选项兼容：只当前值仍是旧值时补一个禁用项用于显示，不提供重新选择，也不改动存量配置。
        if (f.legacyValue && String(value ?? "") === String(f.legacyValue)
          && !selectOptions.some((option) => String(option.props.value) === String(f.legacyValue))) {
          selectOptions.push(h("option", {
            key: f.legacyValue, value: f.legacyValue, disabled: true, title: "已下架，仅显示存量旧值",
          }, f.legacyLabel || String(f.legacyValue)));
        }
        control = h("select", { className: "qbw-select", value: value ?? "", disabled: readOnly, title: (f.hint || f.label) + "（选择后保存生效）", onChange: (e) => onChange(e.target.value) },
          selectOptions);
      } else if (f.kind === "list") {
        control = h(ListInput, {
          className: common.className,
          value,
          readOnly,
          placeholder: f.placeholder ?? "逗号分隔",
          onChange,
        });
      } else if (f.kind === "times") {
        control = h(ListInput, {
          className: common.className,
          value,
          readOnly,
          placeholder: "07:00，11:00",
          onChange,
        });
      } else if (f.kind === "textarea") {
        control = h("textarea", { className: "qbw-textarea" + (f.wide ? " wide" : ""), value: value ?? "", readOnly, title: f.hint || f.label, style: f.rows ? { minHeight: `${f.rows * 18}px` } : undefined, onChange: (e) => onChange(e.target.value) });
      } else if (f.kind === "json") {
        control = h(JsonCell, { value, onChange, readOnly, placeholder: f.placeholder });
      } else if (f.kind === "password") {
        control = h("input", { ...common, type: "password", value: value ?? "", readOnly, placeholder: f.placeholder ?? "已设置（保持 ******** 不变）", onChange: (e) => onChange(e.target.value) });
      } else {
        control = h("input", { ...common, value: value ?? "", readOnly, placeholder: f.placeholder ?? (value === undefined ? "未设置（用内置默认）" : undefined), onChange: (e) => onChange(e.target.value) });
        if (f.browse && !readOnly) {
          control = h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center" } },
            control,
            h("button", {
              type: "button",
              className: "qbw-btn2",
              onClick: async () => {
                const r = await browseNative(f.browse, f.label || "选择路径").catch((e) => ({ ok: false, error: e.message }));
                if (r.ok && r.path) onChange(String(r.path));
                else if (!r.cancelled) (window.__genzaiToast || console.warn)(r.error || "打不开选择框，请手动填写", { level: "warn", hint: "可以直接在输入框里手动填写路径。" });
              },
            }, "浏览…"));
        }
      }
      // 默认值只作为「说明」出现，不参与值；有 onReset 时给一个恢复按钮，
      // 让「改错了想回到出厂」不用去翻文档或整个撤销。
      //
      // v1.0：说明不再常驻占两行，改成标签旁的「?」按钮——点一下才展开。
      // 理由：用户反馈「小字说明一直显示，页面被撑得很长」；问号在需要时才给解释。
      const defaultText = dflt === undefined ? "" : `默认：${formatDefaultValue(dflt, f)}`;
      const helpText = [f.hint, defaultText].filter(Boolean).join("\n");
      const labelNode = h("span", { style: { display: "inline-flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
        f.label,
        helpText ? h(HelpTip, { text: helpText, label: `${f.label} 的说明` }) : null);
      return h(Row, { label: labelNode, hint: f.inlineHint || "", badge: f.badge },
        h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap" } },
          control,
          onReset && dflt !== undefined && !readOnly
            ? h("button", {
              type: "button", className: "qbw-btn3", title: `恢复默认：${formatDefaultValue(dflt, f)}`,
              onClick: () => onReset(dflt),
            }, "恢复默认")
            : null));
    }

    /** 默认值的可读形式：布尔说「开/关」，比例说百分数，毫秒说人话，对象给 JSON。 */
    function formatDefaultValue(value, f = {}) {
      if (value === undefined) return "—";
      if (typeof value === "boolean") return value ? "开" : "关";
      if (Array.isArray(value)) return value.length ? value.join("，") : "（空）";
      if (value && typeof value === "object") { try { return JSON.stringify(value); } catch { return "（对象）"; } }
      if (f.unit === "ratio" && typeof value === "number") return `${Math.round(value * 1000) / 10}%`;
      if (f.unit === "ms" && typeof value === "number") {
        if (value >= 3600000) return `${Math.round((value / 3600000) * 100) / 100} 小时`;
        if (value >= 60000) return `${Math.round((value / 60000) * 100) / 100} 分钟`;
        return `${value / 1000} 秒`;
      }
      return String(value);
    }

    // 高级设置里的参数组：QQ / B站 共用同一套渲染，避免两份 map 慢慢漂移。
    //
    // Gen3（2026-11-07）改版：从「点按钮 → 弹窗 → 改 → 保存 → 关闭」改成**页内模块**。
    //   · 每个分组是一张可折叠卡片，标题下面一句话说明这组管什么；
    //   · 风险徽章告诉用户「改大了会发生什么」；
    //   · 搜索直接过滤到字段级，命中的模块自动展开；
    //   · 不再有第二层弹窗，改完接着改下一组，底部保存条统一提交。
    function FieldGroups({ groups, cfg, set, readOnly, groupExtra, onSave, categories, extras = [], openAll = false }) {
      const [openGroups, setOpenGroups] = useState(() => new Set());
      const [search, setSearch] = useState("");
      const cats = Array.isArray(categories) && categories.length
        ? categories
        : [{ title: "设置", members: null }];
      const categoryOf = (groupName) => {
        const hit = cats.find((c) => !c.members || c.members.includes(groupName));
        return hit ? hit.title : (cats[cats.length - 1]?.title ?? "其他");
      };
      // 风险只看「改错的代价」，不看功能重要性：额度/闸门类改错会直接停服务，标红。
      const riskOf = (groupName) => {
        if (/额度|防爆破|同类账号|同类保护|鱼群|黑名单|权限|收尾|安全|点赞/.test(groupName)) return "high";
        if (/唤醒|发送|节奏|上下文|主动|潜水|倾听|分享|聚拢|语音|TTS/.test(groupName)) return "med";
        return "low";
      };
      const needle = search.trim().toLowerCase();
      const hitOf = (f) => `${f.label} ${f.hint || ""} ${f.path.join(".")}`.toLowerCase().includes(needle);
      const fieldsOf = (g) => (needle ? (g.fields ?? []).filter(hitOf) : (g.fields ?? []));
      const visibleGroups = needle ? (groups ?? []).filter((g) => fieldsOf(g).length || g.group.toLowerCase().includes(needle)) : (groups ?? []);

      const byCat = new Map(cats.map((c) => [c.title, { groups: [], extras: [] }]));
      for (const g of visibleGroups) {
        const title = categoryOf(g.group);
        if (!byCat.has(title)) byCat.set(title, { groups: [], extras: [] });
        byCat.get(title).groups.push(g);
      }
      for (const e of extras) {
        const title = e.category && byCat.has(e.category) ? e.category : (cats[cats.length - 1]?.title ?? "其他");
        if (!byCat.has(title)) byCat.set(title, { groups: [], extras: [] });
        byCat.get(title).extras.push(e.node);
      }

      return h("div", null,
        h("div", { className: "qbw-search", style: { marginBottom: "var(--qbw-space-3)" } },
          h("input", {
            className: "qbw-input",
            placeholder: "搜索这页的设置：如 唤醒、间隔、概率、表情、语音",
            value: search,
            onChange: (e) => setSearch(e.target.value),
          }),
          h("span", { className: "qbw-hint", style: { whiteSpace: "nowrap" } },
            needle ? `${visibleGroups.length} 组命中` : `${(groups ?? []).length} 组`)),
        needle && !visibleGroups.length
          ? h(EmptyState, { title: "没有匹配的设置" }, "换个更短的关键词；完整参数树在「更新与关于 → 高级参数」里。")
          : [...byCat.entries()].map(([title, bucket]) => {
            if (!bucket.groups.length && !bucket.extras.length) return null;
            return h("div", { key: title, className: "qbw-category" },
              h("h5", { className: "qbw-category-title" }, title),
              ...bucket.extras,
              bucket.groups.map((g) => {
                const list = fieldsOf(g);
                const open = openAll || Boolean(needle) || openGroups.has(g.group);
                return h(Module, {
                  key: g.group,
                  title: g.group,
                  note: g.note || "",
                  risk: riskOf(g.group),
                  count: list.length,
                  defaultOpen: open,
                  help: `${g.note ? `${g.note}\n\n` : ""}这一组共 ${g.fields?.length ?? 0} 项；改完在底部保存条保存。`,
                },
                  typeof groupExtra === "function" ? groupExtra({ ...g, fields: list }) : null,
                  list.map((f) => h(Field, {
                    key: f.path.join("."),
                    f,
                    value: getPath(cfg, f.path),
                    readOnly: typeof readOnly === "function" ? readOnly(f) : readOnly,
                    onChange: (v) => set(f.path, v),
                  })));
              }));
          }));
    }

    function JsonCell({ value, onChange, readOnly, placeholder }) {
      const [text, setText] = useState(() => JSON.stringify(value ?? null, null, 2));
      const [err, setErr] = useState("");
      useEffect(() => { setText(JSON.stringify(value ?? null, null, 2)); setErr(""); }, [JSON.stringify(value ?? null)]);
      return h("div", { style: { minWidth: "260px", flex: 1 } },
        h("textarea", {
          className: "qbw-textarea", style: { minHeight: "90px" },
          value: text, readOnly, placeholder,
          onChange: (e) => {
            const next = e.target.value;
            setText(next);
            try { onChange(JSON.parse(next)); setErr(""); } catch (error) { setErr("JSON 语法错误：" + error.message); }
          },
        }),
        err ? h("div", { className: "qbw-err" }, err) : null);
    }

    // ── 设置区域按钮 + 弹窗：已废弃（2026-11-07）────────────────────────────
    // 旧「点击卡片 → 弹窗保存」在外层设置里会造成状态割裂；现在统一用 Section/Module 页内展开。
    // 不要再加回 AreaModalCard / SettingsModal。

    function Section({ title, note, children, defaultOpen = false, collapsible = true, actions }) {
      const [open, setOpen] = useState(defaultOpen || !collapsible);
      return h("div", null,
        h("div", {
          className: "qbw-group",
          style: { cursor: collapsible ? "pointer" : "default" },
          onClick: collapsible ? () => setOpen((v) => !v) : undefined,
        },
          // 结构尺寸（收起箭头占位）：用相对单位，避免内联写死 14px。
          collapsible ? h("span", { style: { width: "1.2em", display: "inline-block" } }, open ? "▾" : "▸") : null,
          title,
          note ? h("small", null, note) : null,
          // P64-R6：卡头/组头操作槽（提示词入口等），放这里就不单独占一整行。
          actions ? h("span", { className: "qbw-group-actions", onClick: (e) => e.stopPropagation() }, actions) : null),
        open || !collapsible ? h("div", { className: "qbw-rows" }, children) : null);
    }

    // ── Gen3 组件 ───────────────────────────────────────────────────────────
    /** 参数旁的「?」：悬停先看完整说明，点一下则常驻展开（触屏/截图可用）。 */
    function HelpTip({ text, label = "说明" }) {
      const [open, setOpen] = useState(false);
      if (!text) return null;
      return h("span", { style: { display: "inline-flex", alignItems: "center", gap: "var(--qbw-space-1)" } },
        h("button", {
          type: "button", className: "qbw-help-btn", title: text || label,
          "aria-label": label, "aria-expanded": open ? "true" : "false",
          onClick: (e) => { e.preventDefault(); e.stopPropagation(); setOpen((v) => !v); },
        }, open ? "×" : "?"),
        open ? h("span", { className: "qbw-help-body", style: { flex: "1 1 100%" }, onClick: (e) => e.stopPropagation() }, text) : null);
    }

    /** 14px 的小问号：桌面悬停看原生提示；触屏/键盘点按在下方展开同一段人话。
     *  用在「看一眼就够、不需要一直显示」的说明上；必须常驻的说明仍写正文。 */
    function HoverHint({ text, label = "说明" }) {
      const [open, setOpen] = useState(false);
      if (!text) return null;
      const toggle = (event) => {
        event?.preventDefault?.();
        event?.stopPropagation?.();
        setOpen((v) => !v);
      };
      return h("span", { className: "qbw-hint-dot-wrap" },
        h("button", {
          type: "button", className: "qbw-hint-dot", "aria-label": label,
          "aria-expanded": open ? "true" : "false",
          title: text,
          onClick: toggle,
          onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") toggle(e); },
        }, "?"),
        open ? h("span", { className: "qbw-hint-pop", role: "tooltip" }, text) : null);
    }

    /** 设置模块：标题 + 一句话说明 + 风险徽章 + 可折叠正文。
     *  用它替代「弹窗里改参数」：改一个值不用离开当前页，也不会丢掉上下文。 */
    function Module({ title, note, risk, count, defaultOpen = false, forceOpen = false, help, children, actions }) {
      const [open, setOpen] = useState(defaultOpen || forceOpen);
      // P77-S11：参数中心输入搜索词/只看改动时，强制展开命中分组（否则已挂载的 Module 会停留在收起态）。
      useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
      const riskText = risk === "high" ? "影响大" : risk === "med" ? "谨慎" : risk === "low" ? "低风险" : "";
      return h("div", { className: "qbw-module" },
        h("div", {
          className: "qbw-module-head", role: "button", tabIndex: 0,
          onClick: () => setOpen((v) => !v),
          onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((v) => !v); } },
        },
          h("span", { className: "qbw-module-arrow" }, open ? "▾" : "▸"),
          h("div", { style: { minWidth: 0, flex: "1 1 auto" } },
            h("div", { className: "qbw-module-title" }, title,
              help ? h(HelpTip, { text: help }) : null,
              riskText ? h("span", { className: "qbw-risk " + (risk === "med" ? "med" : risk) }, riskText) : null),
            note ? h("div", { className: "qbw-module-sub" }, note) : null),
          count != null ? h("span", { className: "qbw-module-count" }, `${count} 项`) : null),
        open ? h("div", { className: "qbw-module-body" }, children, actions ?? null) : null);
    }

    /** 运行状态卡：固定四段（头 / 数值 / 说明 / 操作贴底）。
     *  P64-R1 状态色口径：unknown / 未安装 / 关闭 → 中性灰（空 tone）；
     *  红只给真风险，黄只给「需要你处理」。页面传 tone:"off"/"unknown" 也按中性处理。 */
    function normalizeStatusTone(tone) {
      const value = String(tone || "").trim();
      if (value === "good" || value === "ok") return "good";
      if (value === "warn" || value === "bad") return value;
      // off / idle / unknown / missing / none：中性灰，由 CSS 默认值给。
      return "";
    }

    function StatusCard({ title, value, sub, tone = "", actions, children, error }) {
      return h("div", { className: `qbw-status-card ${normalizeStatusTone(tone)}`.trim(), "data-status-error": error === true ? "1" : undefined },
        h("div", { className: "st-head" }, h("i"), title),
        h("div", { className: "st-value" }, value),
        // 说明/操作始终占位：同排状态卡的「数值—说明—操作」才对得齐。
        h("div", { className: "st-sub" }, sub || ""),
        // P77-S9：启用且真实失败/桥接读不到时，原因 + 下一步 + 重试都归位到这张状态卡内。
        children ? h("div", { className: "st-extra" }, children) : null,
        h("div", { className: "st-actions" }, actions || null));
    }

    // ── P59-R19：紧凑化两件套（折叠卡 / 固定高度滑框）──────────────────────
    // 目标：首屏只留身份头 + 最关键一块，其余默认收起；长列表限高内部滚动。
    // 折叠状态记 localStorage（键前缀 genzai.collapse.），刷新后保持；
    // 折叠时不卸载 children 而是 display:none——页面里的输入框/按钮状态不丢，
    // 静态渲染测试也能看到完整结构；真实的 body.scrollHeight 不会把隐藏内容算进去。
    const COLLAPSE_STORAGE_PREFIX = "genzai.collapse.";

    // P74-S8 R25：新布局的折叠卡换新键（genzai.collapse.v<n>.<id>），老用户以前记下的
    // 「全部收起」不会把重做后的常用卡盖住；没传 storageVersion 的旧页面继续用旧键，互不影响。
    function collapseStorageKey(id, version) {
      const base = String(id || "card").trim() || "card";
      const v = version == null ? "" : String(version).trim();
      if (v) return `${COLLAPSE_STORAGE_PREFIX}v${v}.${base}`;
      return `${COLLAPSE_STORAGE_PREFIX}${base}`;
    }

    function collapseRead(key, fallback) {
      try {
        const raw = localStorage.getItem(key);
        if (raw === "1") return true;
        if (raw === "0") return false;
      } catch {}
      return fallback;
    }

    function collapseWrite(key, collapsed) {
      try { localStorage.setItem(key, collapsed ? "1" : "0"); } catch {}
    }

    /**
     * 折叠卡：标题行 + 一句摘要 + 展开/收起。
     * - `open` 传布尔值时由父组件控制（手风琴/六维用），否则自己记 localStorage；
     * - `actions` 槽：能在卡头做的操作（刷新/全部展开/保存）放这里，不再单独占一行；
     * - `data-collapsed` / `data-collapse-id` 给截图与门禁定位；
     * - 不写 height:100%（网格靠 stretch）。
     */
    function CollapsibleCard({
      id, title, summary, count, badge, defaultCollapsed = true,
      open: controlledOpen, onToggle, className, bodyClassName, actions, dataDim, children, help,
      storageVersion,
    }) {
      const key = collapseStorageKey(id || title || "card", storageVersion);
      const [localCollapsed, setLocalCollapsed] = useState(() => collapseRead(key, defaultCollapsed));
      const controlled = typeof controlledOpen === "boolean";
      const collapsed = controlled ? !controlledOpen : localCollapsed;
      const toggle = () => {
        if (controlled) {
          onToggle?.(collapsed);
          return;
        }
        const next = !collapsed;
        setLocalCollapsed(next);
        collapseWrite(key, next);
        onToggle?.(next);
      };
      const summaryText = summary == null ? "" : String(summary);
      return h("div", {
        className: `qbw-collapsible${collapsed ? " is-collapsed" : " is-open"}${className ? ` ${className}` : ""}`,
        "data-collapsed": collapsed ? "true" : "false",
        "data-collapse-id": String(id || title || "card"),
        "data-collapse-key": key,
        "data-collapse-version": storageVersion == null ? undefined : String(storageVersion),
        "data-dim": dataDim || undefined,
      },
        h("div", { className: "qbw-collapse-head" },
          h("button", {
            type: "button", className: "qbw-collapse-toggle",
            "aria-expanded": collapsed ? "false" : "true",
            title: collapsed ? `展开「${title}」` : `收起「${title}」`,
            onClick: toggle,
          },
            h("span", { className: "qbw-collapse-arrow", "aria-hidden": "true" }, collapsed ? "▸" : "▾"),
            h("b", { className: "qbw-collapse-title" }, title),
            count != null ? h("span", { className: "qbw-badge" }, String(count)) : null,
            badge ? h("span", { className: `qbw-badge ${String(badge.tone || "").trim()}`.trim() }, badge.text) : null),
          help ? h(HoverHint, { label: title, text: help }) : null,
          summaryText ? h("span", { className: "qbw-collapse-summary", title: summaryText }, summaryText) : null,
          actions ? h("span", { className: "qbw-collapse-actions", "data-head-actions": "1" }, actions) : null),
        h("div", {
          className: `qbw-collapse-body${bodyClassName ? ` ${bodyClassName}` : ""}`,
          style: collapsed ? { display: "none" } : undefined,
        }, children));
    }

    // ── P74-S8 R25：首屏状态条 / 快捷操作行 / 2–3 列自适应卡片网格 / 低频展开器 ──────────
    /**
     * 首屏状态条：左边是「现在怎样」（标题 + 状态徽标 + 主值 + 说明 + 关键元数据），
     * 右边是常用操作行（`data-hero-actions`）。窄屏操作掉到下面，不用滚动就能看到；
     * 颜色只用语义 tone（good / warn / bad / 空）。不写死宽高，不参与 `height:100%` 网格。
     */
    function StatusHero({ title, badge, tone = "", value, sub, meta = [], actions = [], children, className, id, help, ...rest }) {
      const list = (Array.isArray(meta) ? meta : []).filter(Boolean);
      const acts = (Array.isArray(actions) ? actions : []).filter(Boolean);
      const badgeText = badge && typeof badge === "object" ? badge.text : badge;
      const badgeTone = badge && typeof badge === "object" ? (badge.tone || tone || "") : (tone || "");
      return h("section", {
        className: `qbw-hero${tone ? ` is-${tone}` : ""}${className ? ` ${className}` : ""}`,
        "data-hero": id || title || "hero",
        ...rest,
      },
        h("div", { className: "qbw-hero-main" },
          h("div", { className: "qbw-hero-head" },
            h("span", { className: "qbw-hero-title" }, title),
            badgeText ? h("span", { className: `qbw-badge ${String(badgeTone || "").trim()}`.trim() }, badgeText) : null,
            help ? h(HoverHint, { text: help, label: `${title || "状态"}说明` }) : null),
          value != null ? h("div", { className: "qbw-hero-value" }, value) : null,
          sub ? h("div", { className: "qbw-hero-sub" }, sub) : null,
          list.length
            ? h("div", { className: "qbw-hero-meta" },
              ...list.map((m, index) => {
                const item = m && typeof m === "object" ? m : { value: m };
                return h("span", { key: item.key || `meta-${index}`, className: "qbw-hero-meta-item" },
                  item.label ? h("em", null, item.label) : null,
                  h("span", null, item.value == null ? "—" : item.value));
              }))
            : null,
          children ?? null),
        acts.length ? h("div", { className: "qbw-hero-actions", "data-hero-actions": "1" }, ...acts) : null);
    }

    /** 2–3 列自适应卡片网格：宽屏 3（或 2）列、中宽 2 列、窄屏单列；子卡靠 grid stretch，不写 height:100%。 */
    function CardGrid({ cols = 3, children, className, id }) {
      const n = Number(cols) === 2 ? 2 : 3;
      return h("div", {
        className: `qbw-rw-grid${className ? ` ${className}` : ""}`,
        "data-rw-grid": "1",
        "data-cols": String(n),
        "data-grid-id": id || undefined,
      }, children);
    }

    /**
     * 常显信息卡（不折叠）：标题 + 一句摘要/问号 + 右侧操作 + 正文。
     * 用在「首屏直接可看可改」的小卡；低频内容才放进 AdvancedFold。里面不再套 qbw-card / CollapsibleCard。
     */
    function InfoCard({ id, title, summary, actions, help, children, className }) {
      return h("section", {
        className: `qbw-rw-card${className ? ` ${className}` : ""}`,
        "data-rw-card": id || title || "card",
      },
        h("div", { className: "qbw-rw-card-head" },
          h("div", { className: "qbw-rw-card-title" },
            h("b", null, title),
            help ? h(HoverHint, { text: help, label: `${title || "卡片"}说明` }) : null),
          summary ? h("span", { className: "qbw-hint qbw-rw-card-summary" }, summary) : null,
          actions ? h("span", { className: "qbw-rw-card-actions" }, actions) : null),
        h("div", { className: "qbw-rw-card-body" }, children ?? null));
    }

    /**
     * 低频/高级折叠器：用新版 localStorage 键（v2），默认收起；常用块不要用它——
     * 重做后的常用块默认展开或直接常显，只把原始 JSON / 诊断 / 详细证据放这里。
     */
    function AdvancedFold({ id, title, summary, children, defaultCollapsed = true, actions, help, className, bodyClassName }) {
      return h(CollapsibleCard, {
        id, title, summary, defaultCollapsed, actions, help,
        className: `qbw-adv-fold${className ? ` ${className}` : ""}`,
        bodyClassName, storageVersion: 2,
      }, children);
    }

    /** 毫秒 → 倒计时文本（两天以内显示 时:分:秒 / 分:秒）。 */
    function formatRemaining(ms) {
      const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const seconds = total % 60;
      const pad = (n) => String(n).padStart(2, "0");
      return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
    }

    /** 每秒一拍（只在 active 时开定时器，卸载清理）；用于睡眠/权限倒计时。 */
    function useTickNow(active = true, intervalMs = 1000) {
      const [now, setNow] = useState(() => Date.now());
      useEffect(() => {
        if (!active) return undefined;
        setNow(Date.now());
        const timer = setInterval(() => setNow(Date.now()), Math.max(250, Number(intervalMs) || 1000));
        timer.unref?.();
        return () => clearInterval(timer);
      }, [active, intervalMs]);
      return now;
    }

    /**
     * 固定高度滑框：max-height 内滚动 + 「共 N 条」。
     * 条数少时不出现滚动条（overflow:auto）；maxHeight 必须给数值，门禁会断言。
     */
    function ScrollBox({ children, maxHeight = 320, count, unit = "条", label, className, empty }) {
      const max = Math.max(96, Math.round(Number(maxHeight) || 320));
      const hasBody = !(empty && count === 0);
      return h("div", { className: `qbw-scrollbox${className ? ` ${className}` : ""}`, "data-scroll-max": String(max) },
        count != null
          ? h("div", { className: "qbw-scrollbox-head" },
            h("span", { className: "qbw-hint" }, `共 ${Number(count) || 0} ${unit}${label ? ` · ${label}` : ""}`))
          : null,
        hasBody
          ? h("div", {
            className: "qbw-scrollbox-body",
            style: { maxHeight: `${max}px`, overflowY: "auto" },
          }, children)
          : h("div", { className: "qbw-scrollbox-empty qbw-hint" }, empty));
    }

    /**
     * P45-R8 五面同构 · 顶部状态条：固定 4 格（回合 / 心跳 / 上下文 / 开关或等价状态）。
     * 只渲染有值的格子；全部为空时整条不渲染——没有数据不硬造。
     */
    function FaceStrip({ items = [], className = "" }) {
      const list = (Array.isArray(items) ? items : []).filter((item) => (
        item && item.value != null && item.value !== "" && item.value !== "—"
      ));
      if (!list.length) return null;
      return h("div", { className: `qbw-status-grid qbw-face-strip ${className}`.trim() },
        ...list.map((item) => h(StatusCard, {
          key: item.key || item.label,
          title: item.label,
          value: item.value,
          sub: item.hint || item.sub || "",
          tone: item.tone || "",
          actions: item.chip ? h("span", { className: "qbw-face-chip" }, item.chip) : null,
        })));
    }

    /**
     * P45-R8 五面同构 · 左「我在做什么」/ 右「我需要什么」/ 下「最近事件」。
     * 每一块只在有真实数据时渲染；空块整块不出现，避免空卡占地方。
     * doing / needs 行：{ tag, title, detail, meta, tone }
     * events 行：{ time, what, tag, tone }
     */
    function FaceBoard({ doing = [], needs = [], events = [] }) {
      const doRows = (Array.isArray(doing) ? doing : []).filter(Boolean);
      const needRows = (Array.isArray(needs) ? needs : []).filter(Boolean);
      const eventRows = (Array.isArray(events) ? events : []).filter(Boolean);
      if (!doRows.length && !needRows.length && !eventRows.length) return null;
      const rows = (list, prefix) => list.map((item, index) => h("div", {
        className: `qbw-face-row ${item.tone || ""}`.trim(),
        key: item.key || `${prefix}-${index}`,
      },
        h("span", { className: "qbw-face-tag" }, item.tag || (prefix === "doing" ? "在办" : "待办")),
        h("div", { className: "qbw-face-main" },
          h("b", null, item.title || item.what || "—"),
          item.detail ? h("p", null, item.detail) : null),
        item.meta ? h("span", { className: "qbw-face-meta" }, String(item.meta)) : null));
      const card = (title, list, prefix, badgeTone = "") => h("section", { className: "qbw-face-card", key: prefix },
        h("h4", null, title, h("span", { className: `qbw-badge ${badgeTone}`.trim() }, `${list.length} 项`)),
        ...rows(list, prefix));
      return h("div", { className: `qbw-face-board${doRows.length && needRows.length ? "" : " solo"}` },
        doRows.length ? card("我在做什么", doRows, "doing", "ok") : null,
        needRows.length ? card("我需要什么", needRows, "needs", "warn") : null,
        eventRows.length
          ? h("section", { className: "qbw-face-events", key: "events" },
            h("h4", null, "最近事件", h("span", { className: "qbw-badge" }, "只给变化")),
            ...eventRows.map((item, index) => h("div", { className: `qbw-face-ev ${item.tone || ""}`.trim(), key: item.key || `event-${index}` },
              h("time", null, item.time || "—"),
              h("span", { className: "what", title: item.what || "" }, item.what || "—"),
              item.tag ? h("span", { className: `qbw-badge ${item.tone || ""}`.trim() }, item.tag) : null)))
          : null);
    }

    /**
     * 空态：卡内一行说清「还没有…（title） + 什么时候会有（when） + 下一步（action）」
     * （P64-R1 规则六）。不再用虚线圈一块占位凑版式；旧调用可以继续用 children 传一句说明。
     */
    function EmptyState({ title, when, action, children, className }) {
      return h("div", { className: `qbw-empty${className ? ` ${className}` : ""}`.trim() },
        title ? h("b", null, title) : null,
        when ? h("span", { className: "qbw-empty-when" }, when) : null,
        action ? h("span", { className: "qbw-empty-action" }, action) : null,
        children ?? null);
    }

    /** 错误条：message + 可选的下一句 hint + 重试/下一步动作（P64-R1）。 */
    function ErrorBar({ message, hint, onRetry, retryText = "重试", children }) {
      return h("div", { className: "qbw-errorbar", role: "alert" },
        h("div", { className: "qbw-errorbar-main" },
          h("b", null, message || "出错了"),
          hint ? h("span", { className: "qbw-hint" }, hint) : null,
          children ?? null),
        onRetry ? h(Btn, { kind: "qbw-btn2", onClick: onRetry }, retryText) : null);
    }

    /** 工具行：label + 说明在左，控件在右；同质 2–4 行并排时不用每行单独成卡（P64-R1）。 */
    function ToolRow({ label, hint, children, actions, className }) {
      return h("div", { className: `qbw-toolrow${className ? ` ${className}` : ""}`.trim() },
        h("div", { className: "qbw-toolrow-label" },
          h("b", null, label),
          hint ? h("span", { className: "qbw-hint" }, hint) : null),
        h("div", { className: "qbw-toolrow-control" }, children),
        actions ? h("div", { className: "qbw-toolrow-actions" }, actions) : null);
    }

    // 每个标签页只留最关键的几张卡；其余统一收进这个抽屉。
    // 抽屉里的分组用 <Section collapsible={false}>，避免“折叠套折叠”点两次。
    function AdvancedSettings({ children, note = "不常用的参数都在这里；展开后同样可改，改完统一点底部保存", title = "高级设置", defaultOpen = false, actions }) {
      return h(Section, { title, note, defaultOpen, actions }, children);
    }

    function StatusDot({ ok, warn, children }) {
      return h("span", { className: "qbw-dot " + (ok ? "ok" : warn ? "warn" : "bad") }, h("i"), children);
    }

    // ── 关键指标（KPI）────────────────────────────────────────────────────────
    // 用户诉求「关键数据显示不明显」的解法：开关页首屏先给状态卡，每张只有

    function Btn({ children, onClick, disabled, kind = "", title, type = "button", ...rest }) {
      return h("button", { type, title, className: `qbw-btn ${kind}`.trim(), onClick, disabled, ...rest }, children);
    }

    // ── P62-R6：确认弹窗（替代原生 confirm）──────────────────────────────────
    // 现象：08c / 13 两页的确认框在深色界面里是系统灰白框（不跟 DSH 主题），`\n\n`
    //   分段说明挤成一坨；用户得在两套视觉之间来回切换。
    // 做法：沿用 `qbw-modal-backdrop` / `qbw-modal` / `qbw-actions`（ErrorModal、CompatModal 同款），
    //   补多段排版、Esc 关闭、焦点圈定、危险态红标题；文案仍是原句，只按 `\n\n` 分段。
    // 为什么不用全局单例：前端只有 React（没有 ReactDOM，不自己造容器）；
    //   这里用「一个 Shell 里的 ConfirmHost + 模块级事件」：调用点只拿一个 Promise，
    //   弹窗渲染在 `.qbw-app` 下（视口定位），不会被角色卡页的 `container-type` 当成包含块。
    // 用法（确认键必须写动作词，不写「确定」：P64-R1）：
    //   if (!(await askConfirm({ title: "删除角色「…」？", message: "会移到 backups…", danger: true, confirmText: "删除" }))) return;
    const CONFIRM_EVENT = "genzai:confirm-request";

    /** 打开确认弹窗，返回 Promise<boolean>；点确认 true，点取消 / Esc / 点遮罩 / 关页 false。 */
    function askConfirm(options) {
      return new Promise((resolve) => {
        window.dispatchEvent(new CustomEvent(CONFIRM_EVENT, {
          detail: {
            options: typeof options === "string" ? { message: options } : (options || {}),
            resolve,
          },
        }));
      });
    }

    /** 确认弹窗本体：只管显示与按键，不自己决定结果（onConfirm/onCancel 由 ConfirmHost 收尾）。 */
    function ConfirmModal({ title, message, hint, confirmText = "确认", cancelText = "取消", danger = false, onConfirm, onCancel }) {
      const panelRef = useRef(null);
      // 打开后把焦点放进弹窗：危险操作先落到「取消」上，防手滑；其余落到确认键。
      useEffect(() => {
        const panel = panelRef.current;
        if (!panel) return undefined;
        const target = panel.querySelector(danger ? "[data-confirm-cancel]" : "[data-confirm-ok]") || panel.querySelector("button");
        try { target?.focus?.(); } catch {}
        return undefined;
      }, [danger]);
      // Esc 关闭 + Tab 焦点圈定：焦点只能在弹窗的两个按钮之间转。
      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onCancel?.();
            return;
          }
          if (event.key !== "Tab") return;
          const panel = panelRef.current;
          if (!panel) return;
          const focusables = [...panel.querySelectorAll("button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex='-1'])")];
          if (!focusables.length) { event.preventDefault(); return; }
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          const active = document.activeElement;
          if (!panel.contains(active)) { event.preventDefault(); first.focus(); return; }
          if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
        };
        document.addEventListener("keydown", onKeyDown, true);
        return () => document.removeEventListener("keydown", onKeyDown, true);
      }, [onCancel, onConfirm]);
      // 原文案里的 `\n\n` 是分段说明：一段一个 <p>，段内换行保留（pre-wrap）。
      const paragraphs = String(message ?? "").split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
      return h("div", {
        className: "qbw-modal-backdrop",
        "data-confirm-modal": "1",
        "data-confirm-danger": danger ? "true" : "false",
        onClick: (event) => { if (event.target === event.currentTarget) onCancel?.(); },
      },
        h("div", {
          className: "qbw-modal qbw-confirm-modal" + (danger ? " qbw-confirm-danger" : ""),
          role: "dialog",
          "aria-modal": "true",
          "aria-label": title || "确认操作",
          ref: panelRef,
        },
          h("h3", null, (danger ? "⚠ " : "") + (title || "确认操作")),
          paragraphs.length
            ? paragraphs.map((part, index) => h("p", { className: "qbw-confirm-msg", key: index }, part))
            : null,
          hint ? h("p", { className: "qbw-hint" }, hint) : null,
          h("div", { className: "qbw-actions" },
            h("button", { type: "button", className: "qbw-btn qbw-btn2", "data-confirm-cancel": "1", onClick: () => onCancel?.() }, cancelText),
            h("button", { type: "button", className: "qbw-btn" + (danger ? " danger" : ""), "data-confirm-ok": "1", onClick: () => onConfirm?.() }, confirmText))));
    }

    /**
     * 确认弹窗的宿主：在 `.qbw-app` 里渲染一次（Shell），收页面发来的请求。
     * - 同一时刻只显示一个；新的请求排队，答完上一个再弹（不丢 Promise、不叠弹窗）。
     * - 卸载时把没答的请求按取消收尾，避免 Promise 永远挂着。
     */
    function ConfirmHost() {
      const [options, setOptions] = useState(null);
      const resolveRef = useRef(null);
      const queueRef = useRef([]);
      const show = (next) => {
        resolveRef.current = next ? next.resolve : null;
        setOptions(next ? next.options : null);
      };
      useEffect(() => {
        const onRequest = (event) => {
          const detail = event?.detail;
          if (!detail || typeof detail.resolve !== "function") return;
          const item = { options: detail.options || {}, resolve: detail.resolve };
          if (resolveRef.current) { queueRef.current.push(item); return; }
          show(item);
        };
        window.addEventListener(CONFIRM_EVENT, onRequest);
        return () => {
          window.removeEventListener(CONFIRM_EVENT, onRequest);
          const pending = [resolveRef.current, ...queueRef.current.map((item) => item.resolve)].filter(Boolean);
          resolveRef.current = null;
          queueRef.current = [];
          for (const resolve of pending) resolve(false);
        };
      }, []);
      const settle = (value) => {
        const resolve = resolveRef.current;
        resolveRef.current = null;
        setOptions(null);
        if (resolve) resolve(value);
        const next = queueRef.current.shift();
        if (next) show(next);
      };
      if (!options) return null;
      return h(ConfirmModal, {
        title: options.title,
        message: options.message,
        hint: options.hint,
        confirmText: options.confirmText,
        cancelText: options.cancelText,
        danger: options.danger === true,
        onConfirm: () => settle(true),
        onCancel: () => settle(false),
      });
    }

    // ── 管理员卡片（QQ / B站 两个标签页共用同一份身份）──────────────────────
    // 为什么放在最上面：用户要求管理员的 QQ 号与 B站 UID 默认是同一个人，
    // 这是比「同类账号保护 / 作息」更基础的身份设置。两个标签页改的是同一个
    // unified.admin，保存时由宿主投影到 qq.ownerQQ 与 bili.owner.mid。
    // 主人特权操作审计：只读桥接写好的 state/owner-audit.jsonl。
