/* ============================================================================
 * 08-inner —— 内心活动页：规划/情绪/情感/心念四块；规划可设闹钟，心念只读。
 * 同文件里的 QqFishGuardStatusCard 只作为嵌入块用在「系统 → 同类账号保护」页（不套卡片壳）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    function QqFishGuardStatusCard({ busy }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const load = useCallback(async () => {
        try { setData(await api("/fish-guard/qq")); setErr(""); }
        catch (e) { setErr(e.message); }
      }, []);
      useEffect(() => { load(); }, [load]);
      const items = Array.isArray(data?.items) ? data.items : [];
      const reasonText = (item) => {
        if (item.reason === "fish-count") return `不同鱼 ${item.fishCount} 条`;
        if (item.reason === "fish-streak") return `连续 ${item.consecutiveFish} 条鱼`;
        if (item.reason === "fish-streak-single") return `单鱼连发 ${item.consecutiveFish} 条`;
        if (item.reason === "fish-ratio") return `鱼占比 ${Math.round((item.fishRatio || 0) * 100)}%（${item.fishMessages}/${item.totalMessages}）`;
        if (item.reason === "cooldown") return "冷却续期";
        return item.reason || "触发";
      };
      const remain = (item) => {
        const t = item.until ? new Date(item.until).getTime() : 0;
        return t > Date.now() ? `${Math.ceil((t - Date.now()) / 60000)} 分钟后解除` : "已解除";
      };
      return h("div", null,
        // P69-S4：删掉未被调用的「未嵌入」分支（唯一调用方 16k 恒传 embedded:true），
        // 只保留嵌入用的卡头式状态行：说明 + 刷新同一行（不是按钮独占行）。
        h("div", { className: "qbw-fishguard-head" },
          h("span", { className: "qbw-hint" },
            data ? `最近触发 · 显示最近 6 条 · 今天 ${data.today ?? 0} 次${data.active > 0 ? ` · 保护中 ${data.active} 个群` : " · 当前没有保护中的群"}` : "读取中…"),
          h(Btn, { kind: "qbw-btn3", onClick: load, disabled: !!busy, title: "重新读一次触发记录" }, "刷新")),
        err ? h("div", { className: "qbw-err", style: { marginTop: "var(--qbw-space-2)" } }, err) : null,
        data && items.length === 0 ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
          "还没有触发记录。同类账号密度到阈值时，这里会出现「哪个群、什么原因、保护到什么时候」。") : null,
        items.length ? h("div", { className: "qbw-list", style: { marginTop: "var(--qbw-space-2)" } },
          items.slice(0, 6).map((item, i) => h("div", { key: `${item.key}|${item.at}|${i}`, className: "qbw-item", style: { marginTop: "var(--qbw-space-1)" } },
            h("div", null,
              h("div", { className: "qbw-label" },
                item.groupName || `群 ${item.groupId || "?"}`,
                h("span", { className: "qbw-badge " + (item.active ? "warn" : "") }, item.active ? "保护中" : "已结束"),
                item.ended ? h("span", { className: "qbw-badge" }, "最近一次") : null),
              h("div", { className: "qbw-hint" }, `${reasonText(item)} · ${fmtTime(item.at)}${item.until ? ` · ${remain(item)}` : ""}`)),
            h("span", { className: "qbw-pill" }, `${item.fishCount} 条鱼 / ${item.fishMessages} 条鱼消息`))),
          items.length > 6 ? h("div", { className: "qbw-hint" }, `还有 ${items.length - 6} 条更早的记录（接口最多返回 30 条）`) : null) : null,
        data?.config ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
          `规则：窗口 ${Math.round((data.config.windowMs || 0) / 60000)} 分钟 · 冷却 ${Math.round((data.config.cooldownMs || 0) / 60000)} 分钟 · 不同鱼 ≥${data.config.maxFish} · 连续 ${data.config.maxConsecutiveFish} 条 · 单鱼 ${data.config.singleFishMaxConsecutive} 条`) : null);
    }

    // ── 内心活动 · 规划重要度控件 ─────────────────────────────────────────
    // 0–10 整数，越大越先做。模型每轮可以重排；主人手动改数值时自动锁定，锁定后模型 update 不得覆盖。
    // 本控件只在 onBlur/Enter 提交，避免每敲一个数字就发一次请求、列表在输入时被重新排序。
    function PlanImportance({ item, disabled, onCommit }) {
      const back = () => {
        const n = Number(item.importance);
        return String(Number.isFinite(n) ? Math.max(0, Math.min(10, Math.round(n))) : 5);
      };
      const [value, setValue] = useState(back);
      useEffect(() => { setValue(back()); }, [item.id, item.importance, item.importanceLocked]);
      const commit = () => {
        const n = Math.max(0, Math.min(10, Math.round(Number(value))));
        if (!Number.isFinite(n)) { setValue(back()); return; }
        setValue(String(n));
        // 只在数值真的变了时提交；单纯聚焦/失焦不锁定，锁当前值请点 🔒。
        if (n !== Number(item.importance)) onCommit(n, true);
      };
      return h("span", { className: "qbw-plan-importance", title: "重要度 0–10 整数：越大越先做；改数值会自动锁定，解锁后交给模型每轮调整" },
        h("span", { className: "qbw-plan-importance-label" }, "重要度"),
        h("input", {
          className: "qbw-input qbw-plan-importance-input", type: "number", min: 0, max: 10, step: 1,
          value, disabled,
          onChange: (e) => setValue(e.target.value),
          onBlur: commit,
          onKeyDown: (e) => { if (e.key === "Enter") { e.preventDefault(); commit(); e.currentTarget.blur(); } },
        }),
        h("span", { className: "qbw-plan-importance-track", "aria-hidden": "true" },
          h("i", { style: { width: `${Math.max(0, Math.min(100, (Number(item.importance) || 0) * 10))}%` } })),
        h("button", {
          type: "button", className: "qbw-plan-lock" + (item.importanceLocked ? " on" : ""),
          title: item.importanceLocked ? "已锁定：点击交还给模型" : "点击锁定当前数值，模型不再改",
          "aria-pressed": item.importanceLocked ? "true" : "false",
          onClick: () => onCommit(Number(item.importance) || 0, !item.importanceLocked),
          disabled,
        }, item.importanceLocked ? "🔒" : "🔓"));
    }

    // ── 规划闹钟：一次性；到点由宿主叫醒模型，不是命令 ─────────────────────
    function planAlarmLocal(value) {
      const ms = Date.parse(String(value || ""));
      if (!Number.isFinite(ms)) return "";
      const d = new Date(ms);
      const pad = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    function planAlarmText(value) {
      const ms = Date.parse(String(value || ""));
      if (!Number.isFinite(ms)) return "";
      return new Date(ms).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    }

    function PlanAlarm({ item, disabled, onCommit }) {
      const [editing, setEditing] = useState(false);
      const [value, setValue] = useState(() => planAlarmLocal(item.alarmAt));
      useEffect(() => { setValue(planAlarmLocal(item.alarmAt)); }, [item.id, item.alarmAt]);
      const save = () => {
        if (!value) { onCommit(""); setEditing(false); return; }
        const ms = Date.parse(value);
        if (!Number.isFinite(ms)) return;
        onCommit(new Date(ms).toISOString());
        setEditing(false);
      };
      if (editing) {
        return h("span", { className: "qbw-plan-alarm editing" },
          h("input", { className: "qbw-input qbw-plan-alarm-input", type: "datetime-local", value, disabled, onChange: (e) => setValue(e.target.value) }),
          h("button", { type: "button", className: "qbw-btn3", onClick: save, disabled }, "保存"),
          h("button", { type: "button", className: "qbw-btn3", onClick: () => { setValue(""); onCommit(""); setEditing(false); }, disabled }, "清除"),
          h("button", { type: "button", className: "qbw-btn3", onClick: () => setEditing(false), disabled }, "取消"));
      }
      return h("button", {
        type: "button",
        className: "qbw-plan-alarm" + (item.alarmAt ? " on" : ""),
        title: item.alarmAt ? "闹钟到点只叫醒模型；可以不做、推迟或改时间" : "给这条规划设一个闹钟（只提醒，不自动执行）",
        onClick: () => setEditing(true), disabled,
      }, item.alarmAt ? `⏰ ${planAlarmText(item.alarmAt)}` : "⏰ 设闹钟");
    }

    // 情绪/情感七档刻度。后端 schema.moodScale 是唯一真相；旧宿主/测试夹具没有时用这份兜底。
    const INNER_SCALE_FALLBACK = Object.freeze(["极低", "低", "较低", "一般", "较高", "高", "超级高"]);

    function innerScaleLabels(scale) {
      const labels = scale?.labels;
      return Array.isArray(labels) && labels.length ? labels : INNER_SCALE_FALLBACK;
    }

    function innerMoodBand(kind, value, labels = INNER_SCALE_FALLBACK) {
      const min = kind === "feeling" ? -10 : 0;
      const max = kind === "feeling" ? 10 : 1000;
      const n = Math.max(min, Math.min(max, Math.round(Number(value) || 0)));
      const index = Math.min(labels.length - 1, Math.max(0, Math.floor(((n - min) / (max - min)) * labels.length)));
      return labels[index];
    }

    function innerMoodBandRange(kind, label, scale) {
      const bands = scale?.[kind]?.bands;
      if (!Array.isArray(bands)) return "";
      const hit = bands.find((band) => band?.label === label);
      if (!hit) return "";
      const fmt = (n) => (kind === "feeling" && n > 0 ? `+${n}` : String(n));
      return `${fmt(hit.min)} ~ ${fmt(hit.max)}`;
    }

    function MoodScaleLegend({ kind, scale }) {
      const labels = innerScaleLabels(scale);
      const feeling = kind === "feeling";
      const hint = feeling
        ? "情感 −10~+10 七等分：−10~−8 极低、−7~−5 低、−4~−2 较低、−1~+1 一般、+2~+4 较高、+5~+7 高、+8~+10 超级高；负向在左、正向在右。刻度只是参考，数值只由角色更新。"
        : "情绪 0–1000 七等分：0–142 极低、143–285 低、286–428 较低、429–571 一般、572–714 较高、715–857 高、858–1000 超级高。刻度只是参考，数值只由角色更新。";
      return h("div", { className: "qbw-mood-scale" + (feeling ? " feeling" : "") },
        h("div", { className: "qbw-mood-scale-head" },
          h("span", { className: "qbw-mood-scale-title" }, feeling ? "情感刻度" : "情绪刻度"),
          h("span", { className: "qbw-hint" }, "数值只由角色更新"),
          h(HoverHint, { text: hint }),
          h("span", { className: "qbw-mood-scale-range" }, feeling ? "−10 ~ +10 · 负向 ← 0 → 正向" : "0 – 1000")),
        h("div", { className: "qbw-mood-scale-track", "aria-hidden": "true" },
          ...Array.from({ length: 8 }, (_, i) => h("span", { key: `t${i}`, className: "qbw-mood-scale-tick", style: { left: `${(i / 7) * 100}%` } })),
          feeling ? h("span", { className: "qbw-mood-scale-zero", style: { left: "50%" } }) : null),
        h("div", { className: "qbw-mood-scale-labels" },
          ...labels.map((label) => h("span", { key: label }, label))));
    }

    // ── 内心活动：7 天趋势（P58-R4，只给页面看，不进提示词）───────────────
    // 颜色全部走 CSS 变量（console.css 的 --qbw-spark-1..6，深浅主题各自映射），不写死色值。
    const INNER_SPARK_COLORS = Object.freeze([
      "var(--qbw-spark-1)", "var(--qbw-spark-2)", "var(--qbw-spark-3)",
      "var(--qbw-spark-4)", "var(--qbw-spark-5)", "var(--qbw-spark-6)",
    ]);

    /** 一个维度在当前窗口里的点（缺值跳过；只有一个点也画成水平线）。 */
    function innerTrendSeries(points, id, kind) {
      const out = [];
      for (const point of Array.isArray(points) ? points : []) {
        const bucket = kind === "feeling" ? point?.feelings : point?.emotions;
        const value = Number(bucket?.[id]);
        if (!Number.isFinite(value)) continue;
        out.push({ date: String(point?.date ?? ""), value });
      }
      return out;
    }

    /**
     * 7 天 sparkline：每个维度一条细线，点悬浮显示「日期 + 值 + 七档文案」。
     * 没有数据时只给一句提示，不报错、不占位动画。
     */
    function InnerTrendChart({ kind, history, schema }) {
      const feeling = kind === "feeling";
      const points = Array.isArray(history?.points) ? history.points : [];
      const labels = Array.isArray(history?.labels?.[feeling ? "feelings" : "emotions"])
        ? history.labels[feeling ? "feelings" : "emotions"]
        : (feeling ? (schema?.feelings ?? []) : (schema?.emotions ?? []));
      const scaleLabels = innerScaleLabels(schema?.moodScale);
      const dims = labels.map((lineDim, index) => ({
        id: String(lineDim?.id ?? ""),
        label: String(lineDim?.label ?? lineDim?.id ?? ""),
        color: INNER_SPARK_COLORS[index % INNER_SPARK_COLORS.length],
        series: innerTrendSeries(points, lineDim?.id, kind),
      })).filter((lineDim) => lineDim.id && lineDim.series.length);
      const bandOf = (value) => innerMoodBand(kind, value, scaleLabels);
      const title = feeling ? "7 天情感趋势" : "7 天情绪趋势";
      const head = h("div", { className: "qbw-inner-trend-head" },
        h("span", { className: "qbw-mood-scale-title" }, title),
        h("span", { className: "qbw-hint" }, points.length
          ? `${points[0].date} → ${points[points.length - 1].date} · 共 ${points.length} 天 · 只给你看，不进提示词`
          : "只给你看，不进提示词"),
        h(HoverHint, {
          text: "每天写内心时自动留一个快照（同一天只留最新一次），保留最近 90 天；纵轴按这几天的最低/最高值自动缩放。鼠标停在线上的点看当天数值和七档文案；这里的数据不进提示词。",
        }));
      if (!points.length || !dims.length) {
        return h("div", { className: "qbw-inner-trend" }, head,
          h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
            history ? "还没有趋势数据：ta 每次更新内心后会留下当天快照，明天这里就有线了。" : "正在读取 7 天趋势…"));
      }
      const W = 320;
      const H = 56;
      const PAD = 6;
      const width = W - PAD * 2;
      const height = H - PAD * 2;
      // 纵轴跟着这几天的范围自动缩放（否则所有线挤在 0–1000 的上半截看不出变化）。
      const allValues = dims.flatMap((one) => one.series.map((point) => point.value));
      const scaleMin = feeling ? -10 : 0;
      const scaleMax = feeling ? 10 : 1000;
      const minSpan = feeling ? 0.5 : 10;
      let low = scaleMin;
      let high = scaleMax;
      if (allValues.length) {
        const minValue = Math.min(...allValues);
        const maxValue = Math.max(...allValues);
        const pad = Math.max(minSpan / 2, (maxValue - minValue) * 0.16);
        low = Math.max(scaleMin, minValue - pad);
        high = Math.min(scaleMax, maxValue + pad);
        if (high - low < minSpan) {
          const mid = (high + low) / 2;
          low = Math.max(scaleMin, mid - minSpan / 2);
          high = Math.min(scaleMax, low + minSpan);
        }
      }
      const yOf = (value) => {
        const clamped = Math.max(low, Math.min(high, Number(value) || 0));
        return PAD + (1 - (clamped - low) / (high - low)) * height;
      };
      const xOf = (index, count) => (count <= 1 ? PAD : PAD + (index / (count - 1)) * width);
      const shapes = [];
      for (const lineDim of dims) {
        const count = lineDim.series.length;
        if (count === 1) {
          const y = yOf(lineDim.series[0].value);
          shapes.push(h("line", {
            key: `l-${lineDim.id}`, x1: PAD, y1: y, x2: W - PAD, y2: y,
            stroke: lineDim.color, strokeWidth: 1.4, strokeLinecap: "round",
            vectorEffect: "non-scaling-stroke",
          }));
        } else {
          shapes.push(h("polyline", {
            key: `p-${lineDim.id}`,
            points: lineDim.series.map((item, index) => `${xOf(index, count).toFixed(1)},${yOf(item.value).toFixed(1)}`).join(" "),
            fill: "none", stroke: lineDim.color, strokeWidth: 1.4,
            strokeLinejoin: "round", strokeLinecap: "round",
            vectorEffect: "non-scaling-stroke",
          }));
        }
        lineDim.series.forEach((item, index) => {
          shapes.push(h("circle", {
            key: `c-${lineDim.id}-${item.date}`,
            cx: xOf(index, count).toFixed(1), cy: yOf(item.value).toFixed(1), r: 1.9,
            fill: lineDim.color, stroke: "var(--qbw-surface)", strokeWidth: 0.8,
            vectorEffect: "non-scaling-stroke",
          }, h("title", null, `${item.date} ${lineDim.label} ${feeling && item.value > 0 ? `+${item.value}` : item.value}（${bandOf(item.value)}）`)));
        });
      }
      return h("div", { className: "qbw-inner-trend" },
        head,
        h("svg", {
          className: "qbw-inner-spark", viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none",
          role: "img", "aria-label": `${title}：${dims.map((lineDim) => lineDim.label).join("、")}`,
          focusable: "false",
        }, ...shapes),
        h("div", { className: "qbw-inner-trend-keys" },
          dims.map((lineDim) => {
            const last = lineDim.series[lineDim.series.length - 1];
            const first = lineDim.series[0];
            return h("span", {
              key: `k-${lineDim.id}`, className: "qbw-inner-trend-key",
              title: `${lineDim.label}：${first.date} ${first.value} → ${last.date} ${last.value}（${bandOf(last.value)}）`,
            },
              h("i", { style: { background: lineDim.color } }),
              lineDim.label,
              h("b", null, feeling && last.value > 0 ? `+${last.value}` : last.value),
              h("span", { className: "qbw-inner-trend-band" }, bandOf(last.value)));
          })));
    }

    // ── 内心活动：规划 / 情绪 / 情感 ──────────────────────────────────────
    function InnerActivityPanel({ qq, setQq, busy, setBusy, toast, initialInner = "plans",
      currentCharacterId, currentCharacterName }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [inner, setInner] = useState(initialInner);
      const [history, setHistory] = useState(null);
      const [planText, setPlanText] = useState("");
      const [planLayer, setPlanLayer] = useState("short");
      const [newEmotion, setNewEmotion] = useState("");
      const [newFeeling, setNewFeeling] = useState("");
      // P60-R9：内心页读写的对象 = 运行身份（R8 单指针）；旧宿主没有 currentId 时由后端按当前身份解析。
      const targetId = String(currentCharacterId || "").trim();
      const editingName = String(currentCharacterName || data?.character?.name || "").trim();

      // P58-R4：7 天趋势只给页面看；读失败就当作没有数据，不影响内心页其它部分。
      const loadHistory = useCallback(async () => {
        try {
          const r = await api(withCharacterId("/inner-state?action=history&days=7", targetId));
          setHistory(r?.ok === false ? null : r);
        } catch { setHistory(null); }
      }, [targetId]);

      const load = useCallback(async () => {
        setErr("");
        try {
          const r = await api(withCharacterId("/inner-state", targetId));
          if (r.ok === false) { setErr(`${r.error}${r.hint ? `；${r.hint}` : ""}`); setData(null); return; }
          setData(r);
        } catch (e) { setErr(`读取内心活动失败：${e.message}`); }
        void loadHistory();
      }, [loadHistory, targetId]);
      useEffect(() => { void load(); }, [load]);

      const act = async (body, okText = "✓ 已更新") => {
        setBusy?.("inner-state");
        try {
          const r = await api(withCharacterId("/inner-state", targetId), { method: "POST", body });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          // 以服务端最新 state/stats 为准：完成/删除后列表和数字一起刷新，不再靠前端合并。
          await load();
          toast(`${okText}${editingName ? ` · ${editingName}` : ""}`);
          return r;
        } catch (e) { toast(`✗ ${e.message}`); return null; } finally { setBusy?.(""); }
      };

      const state = data?.state;
      const stats = data?.stats ?? {};
      const schema = data?.schema ?? {};
      // 心念（P2-R1 后端）：后端没升级/旧夹具时用空结构和默认值兜底，页面不白屏。
      const thoughts = state?.thoughts ?? { pinned: [], stream: [] };
      const thoughtPinned = Array.isArray(thoughts.pinned) ? thoughts.pinned : [];
      const thoughtStream = Array.isArray(thoughts.stream) ? thoughts.stream : [];
      const thoughtStats = data?.thoughtsStats ?? {
        pinned: thoughtPinned.length,
        stream: thoughtStream.length,
        total: thoughtPinned.length + thoughtStream.length,
        chars: 0,
        tokens: 0,
      };
      const thoughtSchema = schema.thoughts ?? {};
      const pinSlots = Number(thoughtSchema.pinSlots ?? data?.thoughtCaps?.pinSlots ?? 3) || 3;
      const thoughtBudget = Number(thoughtStats.budget ?? thoughtSchema.maxTokens ?? 2000) || 2000;
      const thoughtTokens = Number(thoughtStats.tokens ?? 0) || 0;
      const thoughtPct = Math.max(0, Math.min(100, Math.round((thoughtTokens / thoughtBudget) * 100)));
      // 上限以当前编辑中的配置为准（改完还没保存也能看到数字变化）；服务端仍只认已保存值。
      const planCaps = {
        short: qq?.characterHome?.planCaps?.short ?? schema.planCaps?.short ?? 100,
        medium: qq?.characterHome?.planCaps?.medium ?? schema.planCaps?.medium ?? 80,
        long: qq?.characterHome?.planCaps?.long ?? schema.planCaps?.long ?? 60,
      };
      const completedWindows = schema.completedWindows ?? { short: 21, medium: 90, long: 730 };
      const layerLabel = (id) => (schema.planLayers ?? []).find((item) => item.id === id)?.label ?? id;
      const windowLabel = (id) => id === "short" ? "近21天" : id === "medium" ? "近3个月" : "近2年";
      const horizonShort = (id) => id === "short" ? "14 天内 / 跨度≤7天"
        : id === "medium" ? "14 天~3 个月 / 跨度 7 天~6 个月"
          : "3 个月后 / 跨度>6 个月";
      const completedAtText = (value) => {
        const ms = Date.parse(String(value || ""));
        return Number.isFinite(ms) ? new Date(ms).toLocaleString("zh-CN", { hour12: false }) : "时间未知";
      };
      const planActive = (layerId) => (state?.plans?.[layerId] ?? []).filter((item) => item.status === "open" || item.status === "doing");
      const planDone = (layerId) => {
        const days = Number(completedWindows[layerId]) || 0;
        const since = Date.now() - days * 86400000;
        return (state?.plans?.[layerId] ?? [])
          .filter((item) => item.status === "done" && (Date.parse(String(item.completedAt || item.updatedAt || "")) || 0) >= since)
          .sort((a, b) => String(b.completedAt || "").localeCompare(String(a.completedAt || "")));
      };
      const planDropped = (layerId) => (state?.plans?.[layerId] ?? [])
        .filter((item) => item.status === "dropped")
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
      const emotions = state ? [
        ...Object.entries(state.emotions.base).map(([id, value]) => ({ id, ...value, label: (schema.emotions ?? []).find((x) => x.id === id)?.label || id, base: true })),
        ...(state.emotions.custom ?? []),
      ] : [];
      const feelings = state ? [
        ...Object.entries(state.feelings.base).map(([id, value]) => ({ id, value, label: (schema.feelings ?? []).find((x) => x.id === id)?.label || id, base: true })),
        ...(state.feelings.custom ?? []),
      ] : [];
      const scaleLabels = innerScaleLabels(schema.moodScale);
      const bandFor = (kind, value) => innerMoodBand(kind, value, scaleLabels);
      const bandTitle = (kind, label) => {
        const range = innerMoodBandRange(kind, label, schema.moodScale);
        return range ? `${label}：${range}；数值只由角色更新` : "数值只由角色更新";
      };

      const trend = (value) => value > 0 ? "↑" : value < 0 ? "↓" : "—";
      const trendClass = (value) => value > 0 ? "up" : value < 0 ? "down" : "";
      const allPlans = state ? [...(state.plans.short ?? []), ...(state.plans.medium ?? []), ...(state.plans.long ?? [])] : [];
      const topPlan = allPlans.slice().sort((a, b) => (Number(b.importance) || 0) - (Number(a.importance) || 0))[0];
      const light = (value) => {
        const abs = Math.abs(Number(value) || 0);
        const duration = abs >= 9 ? 600 : abs >= 6 ? 1000 : abs >= 3 ? 1600 : abs >= 1 ? 2400 : 0;
        return { tone: value > 0 ? "ok" : value < 0 ? "bad" : "", duration };
      };

      const addPlan = async () => {
        if (!planText.trim()) { toast("✗ 先写一句规划"); return; }
        const ok = await act({ action: "add-plan", layer: planLayer, text: planText.trim() }, "✓ 已加入规划");
        if (ok) setPlanText("");
      };
      const togglePlan = (item) => act({ action: "update-plan", id: item.id, status: item.status === "done" ? "open" : "done" }, item.status === "done" ? "✓ 已重新打开" : "✓ 已完成");
      const reopenPlan = (item) => act({ action: "update-plan", id: item.id, status: "open" }, "✓ 已重新打开");
      const removePlan = async (item) => {
        // P64-R5：移除规划原来一点就走；补齐一次确认（和「清理历史」同口径）。
        if (!(await askConfirm({
          title: "移除这条规划？",
          message: `「${String(item.text || "").slice(0, 40)}」会从这一档里删掉；想留痕可以标成「已放下」而不是删。`,
          confirmText: "移除",
          danger: true,
        }))) return;
        await act({ action: "remove-plan", id: item.id }, "✓ 已移除规划");
      };
      const clearArchived = async (layer) => {
        const label = layer ? layerLabel(layer) : "三档";
        if (!(await askConfirm({
          title: `清理${label}的已完成 + 已放下规划？`,
          message: "只删旧账，不会动进行中的规划。",
          confirmText: "清理",
          danger: true,
        }))) return;
        await act({ action: "clear-archived", layer }, "✓ 已清理历史规划");
      };
      const setPlanImportance = (item, importance, importanceLocked) => act({
        action: "update-plan", id: item.id, importance, importanceLocked, force: true,
      }, importanceLocked ? "✓ 重要度已锁定" : "✓ 重要度已交还模型");
      const setPlanAlarm = (item, alarmAt) => act({
        action: "update-plan", id: item.id, alarmAt,
      }, alarmAt ? "✓ 闹钟已设置" : "✓ 闹钟已清除");
      const addCustomMood = async (kind) => {
        const label = (kind === "emotion" ? newEmotion : newFeeling).trim();
        if (!label) { toast(`✗ 先写一个${kind === "emotion" ? "情绪" : "情感"}名`); return; }
        await act({ action: kind === "emotion" ? "add-emotion" : "add-feeling", label }, `✓ 已新增「${label}」，从「一般」开始`);
        if (kind === "emotion") setNewEmotion(""); else setNewFeeling("");
      };
      const removeCustomMood = async (kind, item) => {
        if (!(await askConfirm({
          title: `移除自定义${kind === "emotion" ? "情绪" : "情感"}「${item.label}」？`,
          message: "不影响基础维度。",
          confirmText: "移除",
          danger: true,
        }))) return;
        act({ action: kind === "emotion" ? "remove-emotion" : "remove-feeling", id: item.id }, "✓ 已移除");
      };

      if (!state) {
        return h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, err || "内心活动读取中…"));
      }

      const freshness = data?.freshness ?? {};
      const freshAgeText = (id) => {
        const ms = Number(freshness?.[id]?.ageMs) || 0;
        if (!ms) return "";
        if (ms < 3600000) return `${Math.max(1, Math.floor(ms / 60000))} 分前`;
        if (ms < 86400000) return `${Math.floor(ms / 3600000)} 小时前`;
        return `${Math.floor(ms / 86400000)} 天前`;
      };

      return h("div", null,
        // P64-R5：删掉页内重复的「内心活动」分类标题（顶栏已有一份）。
        // P75-R12：进提示词/只给你看的规则并入顶栏标题旁问号，不再画悬空双色图例。
        err ? h("div", { className: "qbw-err", style: { marginBottom: "var(--qbw-space-2)" } }, err) : null,
        h("div", { className: "qbw-inner-stats", style: { marginBottom: "var(--qbw-space-3)" } },
          h("span", null, h("b", null, stats.openPlans ?? 0), "进行中规划"),
          h("span", null, h("b", null, stats.completedPlans ?? 0), "已完成规划"),
          h("span", null, h("b", null, topPlan ? topPlan.importance : "—"), "最高重要度（0–10）"),
          h("span", null, h("b", null, stats.dominant?.label ?? "—"), `情绪 ${stats.dominant?.value ?? 0}/1000 · ${stats.dominant?.band ?? bandFor("emotion", stats.dominant?.value ?? 0)}`),
          h("span", null, h("b", null, `${stats.positive ?? 0}/${stats.feelings ?? 0}`), "情感为正"),
          h("span", null, h("b", null, thoughtStats.total ?? 0), "心念"),
          h("span", { style: { marginLeft: "auto" } }, "模型每轮更新",
            h(HoverHint, { text: "情绪/情感数值只由角色更新；自定义维度由主人命名和增删。" }))),
        h("div", { className: "qbw-seg", style: { marginBottom: "var(--qbw-space-3)" } },
          ...[["plans", "规划"], ["emotions", "情绪"], ["feelings", "情感"], ["thoughts", "心念"]].map(([id, label]) => h("button", { key: id, type: "button", className: inner === id ? "on" : "", onClick: () => setInner(id) },
            label,
            freshAgeText(id) ? h("span", {
              className: "qbw-age",
              title: `上次动过：${freshAgeText(id)}`,
            }, freshAgeText(id)) : null))),

        inner === "plans" ? h("div", null,
          h("div", { className: "qbw-card", style: { marginBottom: "var(--qbw-space-3)" } },
            h("div", { className: "qbw-search" },
              h("select", { className: "qbw-select", value: planLayer, onChange: (e) => setPlanLayer(e.target.value) },
                ...(schema.planLayers ?? []).map((item) => h("option", { key: item.id, value: item.id }, item.label))),
              h("input", { className: "qbw-input", placeholder: "接下来准备做什么…", value: planText, onChange: (e) => setPlanText(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") void addPlan(); } }),
              h(Btn, { onClick: addPlan, disabled: !!busy }, "加入规划")),
            h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
              "重要度 0–10。",
              h(HoverHint, { label: "规划规则与上限", text: "按重要度 0–10 从高到低排序；主人改过数值后会自动锁定，不再自动调整。分层规则：短期=14天内或跨度≤7天；中期=14天后~3个月内或跨度7天~6个月；长期=3个月后或跨度>6个月，冲突取外层。每档只算进行中（open/doing）；上限默认100/80/60，可在本页最下面「详细设置」改。" }))),
          h("div", { className: "qbw-plan-cols" },
            ...(schema.planLayers ?? []).map((layer) => {
              const active = planActive(layer.id);
              const done = planDone(layer.id);
              const dropped = planDropped(layer.id);
              const cap = Number(planCaps[layer.id]) || 0;
              return h("div", { className: "qbw-card qbw-plan-col", key: layer.id },
                h("h4", null, layer.label,
                  h("span", { className: "qbw-badge" }, `${active.length}/${cap}`),
                  h(HoverHint, { label: `${layer.label}规则`, text: `${layer.note}。这里只算进行中；已完成/已放下不占上限，收在下面的「历史规划」里。` }),
                  // P64-R11-fix2：「清理历史」从历史列表底部一行挪到卡头（操作进卡头，不单独占行）。
                  (done.length || dropped.length)
                    ? h(Btn, {
                      kind: "qbw-btn3 qbw-plan-clear",
                      onClick: () => clearArchived(layer.id),
                      disabled: !!busy,
                      title: "只删这一档的已完成/已放下旧账，不动进行中的规划",
                    }, "清理历史")
                    : null),
                h("div", { className: "qbw-hint qbw-plan-horizon", style: { marginBottom: "var(--qbw-space-1)" } }, horizonShort(layer.id)),
                h("div", { className: "qbw-plan-list", title: "滚轮在卡片内上下滑动，查看更多规划" },
                  active.length
                    ? active.map((item) => h("div", { className: "qbw-plan-item", key: item.id },
                      h("input", { type: "checkbox", checked: false, onChange: () => togglePlan(item), title: "标记完成", disabled: !!busy }),
                      h("div", { className: "txt" },
                        h("div", { className: "qbw-plan-text" }, item.text,
                          item.importanceLocked ? h("span", { className: "qbw-chip", title: "主人锁定：模型不会改这个重要度" }, "锁定") : null),
                        h("div", { className: "qbw-plan-meta" },
                          h("span", { className: "qbw-hint" }, [
                            item.source === "model" ? "模型" : "主人",
                            item.status === "doing" ? "进行中" : "",
                            item.dueAt ? `截止 ${item.dueAt}` : "",
                            item.durationDays ? `跨度 ${item.durationDays} 天` : "",
                          ].filter(Boolean).join(" · ")),
                          h(PlanImportance, { item, disabled: !!busy, onCommit: (value, locked) => setPlanImportance(item, value, locked) }),
                          h(PlanAlarm, { item, disabled: !!busy, onCommit: (value) => setPlanAlarm(item, value) }))),
                      h("button", { type: "button", className: "qbw-btn3", onClick: () => removePlan(item), title: "移除这条规划" }, "×")))
                    : h(EmptyState, {
                      title: "还没有进行中的规划",
                      when: "ta 在每一轮里写计划时才会出现；也可以在上面手动加一条",
                    })),
                h("details", { className: "qbw-plan-completed" },                  h("summary", null,
                    h("span", null, `历史 ${done.length + dropped.length}（已完成 ${done.length} · 已放下 ${dropped.length}）`),
                    h(HoverHint, { text: `已完成只显示 ${windowLabel(layer.id)}的；已放下的全部显示。两者都保留在角色文件里，可用「清理历史」手动删除。` })),
                  h("div", { className: "qbw-plan-completed-list" },
                    done.length
                      ? done.map((item) => h("div", { className: "qbw-plan-item done", key: item.id },
                        h("input", { type: "checkbox", checked: true, onChange: () => togglePlan(item), title: "取消完成，重新打开", disabled: !!busy }),
                        h("div", { className: "txt" },
                          h("div", { className: "qbw-plan-text" }, item.text),
                          h("div", { className: "qbw-plan-meta" },
                            h("span", { className: "qbw-hint" }, `完成于 ${completedAtText(item.completedAt)} · 重要度 ${Number(item.importance) || 0}/10`))),
                        h("button", { type: "button", className: "qbw-btn3", onClick: () => removePlan(item), title: "删除这条已完成规划" }, "×")))
                      : null,
                    dropped.length
                      ? dropped.map((item) => h("div", { className: "qbw-plan-item dropped", key: item.id },
                        h("div", { className: "txt" },
                          h("div", { className: "qbw-plan-text" }, item.text,
                            h("span", { className: "qbw-chip", title: "这条规划已放下；可重新打开或删除" }, "已放下")),
                          h("div", { className: "qbw-plan-meta" },
                            h("span", { className: "qbw-hint" }, `放下于 ${completedAtText(item.updatedAt)}`))),
                        h("button", { type: "button", className: "qbw-btn3", onClick: () => reopenPlan(item), title: "重新打开这条规划" }, "重开"),
                        h("button", { type: "button", className: "qbw-btn3", onClick: () => removePlan(item), title: "删除这条已放下规划" }, "×")))
                      : null,
                    (!done.length && !dropped.length) ? h(EmptyState, {
                      title: `还没有${windowLabel(layer.id)}完成或已放下的规划`,
                      when: "规划被勾成完成、或 ta 自己放下之后，这里才有一条；只保留最近 21 天",
                    }) : null),
                  (done.length || dropped.length) ? null : null));
            })),
          ) : null,

        inner === "emotions" ? h("div", null,
          h("div", { className: "qbw-mood-head" },
            h("span", { className: "qbw-hint" }, "数值只由角色更新",
              h(HoverHint, { text: "基础 4 维锁定只读；自定义维度由你命名和增删（最多 10 个），数值和趋势由角色每轮更新。想让数值变化，在聊天里告诉 ta 或等下一轮。" })),
            h("span", { className: "qbw-badge" }, `${state.emotions.custom?.length ?? 0}/10 自定义`)),
          h(MoodScaleLegend, { kind: "emotion", scale: schema.moodScale }),
          h(InnerTrendChart, { kind: "emotion", history, schema }),
          h("div", { className: "qbw-emotion-grid" },
            ...emotions.map((item) => {
              const band = bandFor("emotion", item.value);
              const pct = Math.max(0, Math.min(100, Number(item.value) / 10));
              return h("div", { className: "qbw-emotion-card" + (item.base ? " locked" : ""), key: item.id },
                h("div", { className: "qbw-mood-card-head" },
                  h("b", null, item.label,
                    h("span", {
                      className: "qbw-chip",
                      title: item.base ? "基础维度不可改名/删除；数值只由角色更新" : "自定义维度由你命名/可移除；数值只由角色更新",
                    }, item.base ? "基础 · 锁定" : "自定义")),
                  h("span", { className: "qbw-mood-readout" },
                    h("span", { className: "val" }, item.value),
                    h("span", { className: "qbw-mood-band", title: bandTitle("emotion", band) }, band)),
                  h("span", { className: "qbw-mood-act" },
                    item.base ? null : h("button", {
                      type: "button", className: "qbw-btn3", title: "移除这个自定义情绪",
                      onClick: () => removeCustomMood("emotion", item), disabled: !!busy,
                    }, "×"))),
                h("div", { className: "qbw-meter qbw-mood-meter", title: `当前 ${item.value}，属于「${band}」；刻度七等分` },
                  h("i", { style: { width: `${pct}%` } }),
                  h("span", { className: "qbw-mood-ticks", "aria-hidden": "true" },
                    ...Array.from({ length: 6 }, (_, i) => h("b", { key: `t${i}`, style: { left: `${((i + 1) / 7) * 100}%` } }))),
                  h("span", { className: "qbw-mood-marker", "aria-hidden": "true", style: { left: `${pct}%` } })),
                h("div", { className: "qbw-mood-foot" },
                  h("span", { className: "qbw-trend " + trendClass(item.short) }, `短期 ${trend(item.short)}`),
                  h("span", { className: "qbw-trend " + trendClass(item.long) }, `长期 ${trend(item.long)}`)));
            })),
          h("div", { className: "qbw-mood-add" },
            h("span", { className: "qbw-label" }, "新增情绪维度"),
            h("input", {
              className: "qbw-input", placeholder: "例如：期待 / 安心 / 嫉妒", value: newEmotion,
              onChange: (e) => setNewEmotion(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") void addCustomMood("emotion"); },
            }),
            h(Btn, { kind: "qbw-btn2", onClick: () => addCustomMood("emotion"), disabled: !!busy || !newEmotion.trim() || (state.emotions.custom?.length ?? 0) >= 10 }, "添加维度"),
            h("span", { className: "qbw-hint" }, "添加后从「一般」开始，由角色更新",
              h(HoverHint, { text: "名字最多 20 字；最多 10 个自定义情绪。主人只命名和增删，数值和趋势只由角色更新。" })))) : null,

        inner === "feelings" ? h("div", null,
          h("div", { className: "qbw-mood-head" },
            h("span", { className: "qbw-hint" }, "数值只由角色更新",
              h(HoverHint, { text: "基础 8 类锁定只读；自定义情感由你命名和增删（最多 10 个），数值由角色每轮更新。正绿负红，绝对值越大灯闪得越快；0 为灰。想让数值变化，在聊天里告诉 ta 或等下一轮。" })),
            h("span", { className: "qbw-badge" }, `${state.feelings.custom?.length ?? 0}/10 自定义`)),
          h(MoodScaleLegend, { kind: "feeling", scale: schema.moodScale }),
          h(InnerTrendChart, { kind: "feeling", history, schema }),
          h("div", { className: "qbw-feeling-grid" },
            ...feelings.map((item) => {
              const lit = light(item.value);
              const band = bandFor("feeling", item.value);
              const pct = Math.max(0, Math.min(100, ((Number(item.value) || 0) + 10) * 5));
              const fillLeft = Math.min(50, pct);
              const fillWidth = Math.abs(pct - 50);
              return h("div", { className: "qbw-feeling-card" + (item.base ? " locked" : ""), key: item.id },
                h("div", { className: "qbw-feeling-head" },
                  h("i", {
                    className: "qbw-feeling-light " + lit.tone,
                    title: lit.tone === "ok" ? "正向" : lit.tone === "bad" ? "负向" : "中性",
                    style: lit.duration ? { animationDuration: `${lit.duration}ms` } : null,
                  }),
                  h("span", { className: "qbw-feeling-name", title: item.label }, item.label),
                  h("span", {
                    className: "qbw-chip",
                    title: item.base ? "基础维度不可改名/删除；数值只由角色更新" : "自定义维度由你命名/可移除；数值只由角色更新",
                  }, item.base ? "基础 · 锁定" : "自定义"),
                  item.base ? null : h("button", {
                    type: "button", className: "qbw-btn3 qbw-feeling-del", title: "移除这个自定义情感",
                    onClick: () => removeCustomMood("feeling", item), disabled: !!busy,
                  }, "×")),
                h("div", { className: "qbw-feeling-row" },
                  h("span", { className: "num" }, `${item.value > 0 ? "+" : ""}${item.value}`),
                  h("span", { className: "qbw-mood-band " + lit.tone, title: bandTitle("feeling", band) }, band)),
                h("div", { className: "qbw-meter qbw-mood-meter bipolar " + lit.tone, title: `当前 ${item.value > 0 ? "+" : ""}${item.value}，属于「${band}」；负向在左、正向在右` },
                  h("i", { style: { left: `${fillLeft}%`, width: `${fillWidth}%` } }),
                  h("span", { className: "qbw-mood-ticks", "aria-hidden": "true" },
                    ...Array.from({ length: 6 }, (_, i) => h("b", { key: `t${i}`, style: { left: `${((i + 1) / 7) * 100}%` } }))),
                  h("span", { className: "qbw-mood-zero", "aria-hidden": "true", style: { left: "50%" } }),
                  h("span", { className: "qbw-mood-marker", "aria-hidden": "true", style: { left: `${pct}%` } })));
            })),
          h("div", { className: "qbw-mood-add" },
            h("span", { className: "qbw-label" }, "新增情感维度"),
            h("input", {
              className: "qbw-input", placeholder: "例如：归属感 / 胜负欲 / 保护欲", value: newFeeling,
              onChange: (e) => setNewFeeling(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") void addCustomMood("feeling"); },
            }),
            h(Btn, { kind: "qbw-btn2", onClick: () => addCustomMood("feeling"), disabled: !!busy || !newFeeling.trim() || (state.feelings.custom?.length ?? 0) >= 10 }, "添加维度"),
            h("span", { className: "qbw-hint" }, "添加后从「一般」开始，由角色更新",
              h(HoverHint, { text: "名字最多 20 字；最多 10 个自定义情感。主人只命名和增删，数值只由角色更新。" })))) : null,

        inner === "thoughts" ? h("div", null,
          h("div", { className: "qbw-card", style: { marginBottom: "var(--qbw-space-3)" } },
            h("div", { className: "qbw-thoughts-head" },
              h("div", { style: { minWidth: 0 } },
                h("h4", { style: { margin: 0 } }, "心念",
                  h("span", { className: "qbw-badge" }, `${thoughtStats.pinned ?? 0}/${pinSlots} 置顶`),
                  h("span", { className: "qbw-badge" }, `${thoughtStats.total ?? 0} 条`),
                  h(HoverHint, {
                    label: "心念说明",
                    text: "想好的写进规划；暂时没想好的先置顶，其余走流水，新的在上。只有角色能写，主人只读；你想说什么直接通过 QQ 发给 ta。超预算时自动淘汰最旧的流水，置顶不淘汰。",
                  })),
                h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
                  "置顶 = 还没想好；流水 = 其余想法。")),
              h("div", { className: "qbw-thought-budget" },
                h("span", { className: "qbw-hint" }, `${thoughtTokens} / ${thoughtBudget} token`),
                h("span", {
                  className: "qbw-thought-track",
                  title: `约 ${thoughtStats.chars ?? 0} 字；超预算自动淘汰最旧流水，置顶不淘汰`,
                }, h("i", { className: thoughtPct >= 80 ? "warn" : "", style: { width: `${thoughtPct}%` } })),
                h("span", { className: "qbw-hint" }, `约 ${thoughtStats.chars ?? 0} 字`))),
            thoughtStats.overBudget
              ? h("div", { className: "qbw-hint", style: { color: "var(--qbw-err)", marginTop: "var(--qbw-space-2)" } },
                "已超出预算：下一次写入会先淘汰最旧的流水。")
              : null,
            h("div", { className: "qbw-thought-section" },
              h("div", { className: "qbw-label" }, `置顶 · 暂时没想好的（${thoughtPinned.length}/${pinSlots}）`),
              thoughtPinned.length
                ? h("div", { className: "qbw-thought-pinned" },
                  ...thoughtPinned.map((item) => h("div", { className: "qbw-thought-card", key: item.id },
                    h("div", { className: "txt" }, item.text),
                    h("div", { className: "meta" },
                      h("span", { className: "qbw-chip" }, "置顶"),
                      h("span", { className: "qbw-hint" }, fmtTime(item.createdAt))))))
                : h("div", { className: "qbw-hint" }, "还没有置顶的心念；ta 想了一半的事会先放在这里。")),
            h("div", { className: "qbw-thought-section", style: { marginTop: "var(--qbw-space-3)" } },
              h("div", { className: "qbw-label" }, `流水（${thoughtStream.length}）`),
              thoughtStream.length
                ? h("div", { className: "qbw-thought-list" },
                  ...thoughtStream.map((item) => h("div", { className: "qbw-thought-item", key: item.id },
                    h("span", { className: "qbw-thought-time" }, fmtTime(item.createdAt)),
                    h("span", { className: "txt" }, item.text))))
                : h(EmptyState, {
                  title: "流水还是空的",
                  when: "ta 每写一条心念就多一行；只有置顶的会进提示词",
                })))) : null,

        h(AdvancedSettings, {
          title: "详细设置",
          note: "规划上限/闹钟、心念置顶与预算；改完在底部保存条保存。这里不动角色数据。",
          defaultOpen: false,
        },
          h(FieldGroups, {
            groups: INNER_FIELDS,
            cfg: {
              ...(qq ?? {}),
              characterHome: {
                ...(qq?.characterHome ?? {}),
                planCaps: {
                  short: qq?.characterHome?.planCaps?.short ?? planCaps.short ?? 100,
                  medium: qq?.characterHome?.planCaps?.medium ?? planCaps.medium ?? 80,
                  long: qq?.characterHome?.planCaps?.long ?? planCaps.long ?? 60,
                },
                planAlarms: {
                  enabled: qq?.characterHome?.planAlarms?.enabled !== false,
                  quietStart: qq?.characterHome?.planAlarms?.quietStart ?? "23:30",
                  quietEnd: qq?.characterHome?.planAlarms?.quietEnd ?? "08:30",
                  dailyMax: qq?.characterHome?.planAlarms?.dailyMax ?? 8,
                },
                thoughts: {
                  pinSlots: qq?.characterHome?.thoughts?.pinSlots ?? thoughtSchema.pinSlots ?? 3,
                  maxTokens: qq?.characterHome?.thoughts?.maxTokens ?? thoughtSchema.maxTokens ?? 2000,
                },
              },
            },
            set: setQq,
          })));
    }

    // ── 内心活动页入口：角色之家 V2 的规划/情绪/情感/心念四内页 ────────────
    function InnerActivityTab({ qq, setQq, busy, setBusy, toast, initialInner = "plans",
      currentCharacterId, currentCharacterName }) {
      return h(InnerActivityPanel, {
        qq, setQq, busy, setBusy, toast, initialInner,
        currentCharacterId, currentCharacterName,
      });
    }
