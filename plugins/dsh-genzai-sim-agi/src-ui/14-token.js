/* ============================================================================
 * 14-token —— 用量与额度页（P12-R3：一个系统一张卡）
 *
 * 结构固定（P48-R6：总额从分系统卡里拆出来做顶部 hero；P63-R8：hero 下加只读周报）：
 *   ① 顶部 hero：今日总额 + 提醒/价目表 + 总额度（人民币/token + 两条进度 + 保存总额）
 *   ② 周报（本周/本月 × 八项，只读；不新增导航/接口）
 *   ③ 3 列网格：主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏 / 后台其他（八张同构卡，各自保存）
 *   ④ 官方余额 + DeepSeek 统一入口（整条；旧分系统凭据只在这里折叠留档/清理，不再进各卡）
 *   ⑤ 历史（7 / 30 / 90 天，保留 90 天）
 *   ⑥ 能力与额度（P76-FIX：唯一挂载点，默认折叠，整页最末）
 *
 * 规则：
 *   · 每张卡只提交自己那一格额度，不覆盖别卡没保存的草稿；
 *   · 网格子卡禁止 height:100%，等高交给 grid stretch；
 *   · 必看的一句话留在卡上，其余解释进 HoverHint（桌面悬停 + 点按展开）。
 *   · P77-S4：DeepSeek 统一走 deepseek-official，所有子系统共用同一份默认凭据；本页不提供任何按子系统写密钥的入口。
 *     旧分系统 key 只保留「只读留档 + 清理」，集中在统一入口的折叠面板里；调用、保存路径与后端存储不变。
 *   本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    function parseBudgetInput(text, unit) {
      const raw = String(text ?? "").trim();
      if (!raw) return null;
      if (unit === "cny") {
        const cleaned = raw.replace(/[¥￥]/g, "").replace(/(?:人民币|元|块|CNY|cny)/gi, "").replace(/[,\s，]/g, "");
        if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return undefined;
        const n = Number(cleaned);
        return Number.isFinite(n) && n > 0 ? Math.round(n * 10000) / 10000 : null;
      }
      const cleaned = raw.replace(/(?:tokens?|个)/gi, "").replace(/[,\s，]/g, "").toLowerCase();
      const m = cleaned.match(/^(\d+(?:\.\d+)?)(k|m|b|万|亿)?$/);
      if (!m) return undefined;
      const base = Number(m[1]);
      const mult = m[2] === "k" ? 1e3 : m[2] === "m" ? 1e6 : m[2] === "b" ? 1e9
        : m[2] === "万" ? 1e4 : m[2] === "亿" ? 1e8 : 1;
      const n = base * mult;
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    }

    function formatBudgetInput(value, unit) {
      if (value == null || !Number.isFinite(Number(value)) || Number(value) <= 0) return "";
      const n = Number(value);
      if (unit === "cny") return String(Math.round(n * 10000) / 10000);
      if (n >= 1e6 && n % 1e6 === 0) return `${n / 1e6}M`;
      if (n >= 1e4 && n % 1e4 === 0) return `${n / 1e4}万`;
      return String(n);
    }

    const fmtMoney = (n) => `¥${(Number(n) || 0).toFixed(2)}`;
    const fmtTokenNum = (n) => Math.round(Number(n) || 0).toLocaleString("en-US");
    const fmtBudgetValue = (n, unit) => (unit === "cny" ? fmtMoney(n) : `${fmtTokenNum(n)} token`);
    const fmtPercent = (r) => (r == null ? "—" : `${(r * 100).toFixed(1)}%`);
    const fmtCompactTokens = (n) => {
      const v = Math.round(Number(n) || 0);
      if (v >= 1e8) return `${(v / 1e8).toFixed(2)}亿`;
      if (v >= 1e4) return `${(v / 1e4).toFixed(1)}万`;
      return String(v);
    };
    const fmtShortDay = (day) => {
      const text = String(day ?? "");
      return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text.slice(5) : text;
    };

    // 八张卡的固定顺序与文案：顺序 = 页面顺序，改顺序只改这里。
    // 八张卡额度各自独立、各自保存；模型调用统一走 deepseek-official（同一份默认 DeepSeek 凭据），
    // 卡内不再有「密钥」行；旧分系统凭据只在页首统一入口的折叠面板里留档/清理。总额在顶部 hero，不在这张网格里。
    const TOKEN_SCOPES = [
      {
        id: "main", title: "主循环", icon: "◎",
        subtitle: "想、读、写内心与规划",
        hint: "到顶后不再开新一轮思考，但人还在线：事件照常收，只是不投新的 prompt。调高后下一次心跳自动恢复。",
      },
      {
        id: "qq", title: "QQ", icon: "◍",
        subtitle: "群聊 / 私聊 / 被 @ 唤醒",
        hint: "到顶后不再唤醒，消息留在未读。QQ 的「每天最多醒几次 / 每次最多发几条」在 QQ 页的详细设置里，不在这一格。",
      },
      {
        id: "wechat", title: "微信", icon: "✉",
        subtitle: "私聊 / 群聊 / 被 @ 或点名唤醒",
        hint: "到顶后不再唤醒微信会话，消息留在未读。微信页的开关、三名单和发送节奏不在这里；DeepSeek 调用同样走统一入口 deepseek-official。",
      },
      {
        id: "bili", title: "B站", icon: "▶",
        subtitle: "叫醒 / 评论 / 私信 / 直播",
        hint: "到顶后暂停叫醒。B站 自己的互动额度（评论/分享/私信）还在 B站 页的详细设置里，两边谁先到按谁停。",
      },
      {
        id: "work", title: "工作", icon: "⚒",
        subtitle: "审阅 / 计划 / 执行 / 回写",
        hint: "到顶后不派新任务，手上正在跑的回合会跑完；工作页会显示「额度到顶」。调高后下一次检查自动继续。",
      },
      {
        id: "paint", title: "画画", icon: "画",
        subtitle: "文生图 / 改图 / 放大",
        hint: "到顶后不派新的画画任务，正在生成的图会跑完；画画页会显示「额度到顶」。调高后下一次检查自动继续。",
      },
      {
        // P80-S9：第七子系统「游戏」的额度卡（数据侧八桶 S6 已就位，这里补第八张卡）。
        id: "game", title: "游戏", icon: "♘",
        subtitle: "看简报 / 说话 / 复盘（实验）",
        hint: "到顶后不再起新的游戏会话，正在跑的那局会收尾并写复盘；游戏页会显示「额度到顶」。调高后下一次启动自动继续。游戏默认关、标「实验」。",
      },
      {
        id: "other", title: "后台其他", icon: "⋯",
        subtitle: "桌宠 / 生成角色卡等后台任务",
        hint: "不属于以上任何分项的后台任务：桌宠对话、从记忆生成角色卡等。它们各自受限，也都计入总额。",
      },
    ];

    // 总额：P48-R6 从分系统卡里拆出来单独做 hero（不参与网格，也不在 TOKEN_SCOPES 里）。
    const TOTAL_SCOPE = {
      id: "total", title: "总额", icon: "Σ",
      subtitle: "天花板：八类一起算",
      hint: "总额是额外天花板，不是八类相加的结果：主循环 / QQ / 微信 / B站 / 工作 / 画画 / 游戏 / 后台其他 的分项额度仍各自生效，谁先到 100% 就按谁停。金额与 token 是两套独立额度，可以只填一种。",
    };

    // hero 的保存提示要用中文标题；TOKEN_SCOPES 现在有八张分系统卡。
    const ALL_TOKEN_SCOPES = [...TOKEN_SCOPES, TOTAL_SCOPE];

    function LimitField({ label, unit, value, onChange, disabled, hint }) {
      const [text, setText] = useState(() => formatBudgetInput(value, unit));
      const focused = useRef(false);
      useEffect(() => {
        if (!focused.current) setText(formatBudgetInput(value, unit));
      }, [value, unit]);
      const commit = (raw) => {
        const parsed = parseBudgetInput(raw, unit);
        if (parsed === undefined) {
          setText(formatBudgetInput(value, unit));
          return;
        }
        setText(formatBudgetInput(parsed, unit));
        onChange(parsed);
      };
      return h("label", { className: "qbw-budget-field" },
        h("span", null, label),
        h("input", {
          className: "qbw-input",
          inputMode: unit === "cny" ? "decimal" : "numeric",
          value: text,
          disabled,
          placeholder: unit === "cny" ? "¥8 / 8元 / 0 或留空 = 不限" : "8M / 8000000 / 0 或留空 = 不限",
          onFocus: () => { focused.current = true; },
          onChange: (e) => {
            const next = e.target.value;
            setText(next);
            const parsed = parseBudgetInput(next, unit);
            if (parsed !== undefined) onChange(parsed);
          },
          onBlur: () => { focused.current = false; commit(text); },
          onKeyDown: (e) => { if (e.key === "Enter") e.currentTarget.blur(); },
        }),
        hint ? h("small", null, hint) : null);
    }

    function BudgetMeter({ ratio, used, limit, unit }) {
      if (limit == null) {
        return h("div", { className: "qbw-budget-meter-empty" },
          h("span", null, "未设上限"),
          h("span", null, `今日 ${fmtBudgetValue(used, unit)}`));
      }
      const r = Number(ratio) || 0;
      const cls = r >= 1 ? "bad" : r >= 0.8 ? "warn" : "";
      return h("div", { className: "qbw-budget-meter" },
        h("div", { className: "qbw-meter-head" },
          h("span", null, `今日 ${fmtBudgetValue(used, unit)} / ${fmtBudgetValue(limit, unit)}`),
          h("b", { className: r >= 1 ? "qbw-err" : r >= 0.8 ? "qbw-dirty" : "" }, fmtPercent(ratio))),
        h("div", { className: "qbw-meter " + cls }, h("i", { style: { width: `${Math.min(100, Math.max(0, r * 100))}%` } })));
    }

    /**
     * 近 7 天迷你柱：固定 7 个自然日槽位（缺记录/没用量 = 空槽），柱子高度按 token 数，悬浮看当天金额，今天用主色。
     * P77-S4：以前只给「有记录的天」画柱，只有今天一天时唯一一根柱子 flex 拉满整行、像一条深蓝大横条；
     * 现在始终铺满最近 7 天，缺数据用浅色空槽如实表示，不再制造假的大条。
     */
    function MiniBars({ days, todayUsage, todayDay }) {
      const map = new Map((Array.isArray(days) ? days : []).filter((item) => item && item.day).map((item) => [item.day, item]));
      if (todayDay) map.set(todayDay, { day: todayDay, total: todayUsage ?? { cost: 0, tokens: 0 } });
      const sorted = [...map.values()].filter((item) => item && item.day).sort((a, b) => (a.day < b.day ? -1 : 1));
      if (!sorted.length) return h("div", { className: "qbw-budget-mini-empty" }, "历史从今天开始记");
      const last = sorted[sorted.length - 1];
      const shiftDay = (day, delta) => {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ""));
        if (!m) return "";
        const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta));
        return d.toISOString().slice(0, 10);
      };
      const slots = [];
      for (let i = 6; i >= 0; i -= 1) {
        const day = shiftDay(last.day, -i);
        slots.push({ day: day || (i === 0 ? last.day : ""), item: day ? map.get(day) || null : (i === 0 ? last : null) });
      }
      const max = Math.max(1, ...slots.map((slot) => Number(slot.item?.total?.tokens ?? 0)));
      const list = slots.map((slot, index) => {
        if (!slot.item) {
          return h("i", {
            key: slot.day || `sec-empty-${index}`,
            className: "is-empty",
            "data-day": slot.day || undefined,
            style: { height: "var(--qbw-hairline)" },
            title: `${slot.day || "—"} · 暂无记录`,
          });
        }
        const tokens = Number(slot.item?.total?.tokens ?? 0);
        const cost = Number(slot.item?.total?.cost ?? 0);
        const pct = Math.max(tokens > 0 ? 6 : 2, Math.round((tokens / max) * 100));
        return h("i", {
          key: slot.day || `slot-${index}`,
          className: (slot.day === todayDay ? "today" : "") + (tokens > 0 ? "" : " is-empty"),
          "data-day": slot.day || undefined,
          style: { height: `${pct}%` },
          title: `${slot.day} · ${fmtTokenNum(tokens)} token · ${fmtMoney(cost)}`,
        });
      });
      return h("div", { className: "qbw-budget-mini", role: "img", "aria-label": "近 7 天用量" }, ...list);
    }

    /**
     * 旧分系统凭据（集中折叠、默认收起）：P77-S4 把原来五张卡各一行的旧凭据行收拢到这里。
     * 只读留档 + 清理：不提供写入/路由切换；清除仍走 onAction("clear", system) → /token-keys → 既有后端。
     * 没配旧凭据时只留一句「没有发现」；有旧凭据/旧路由写法时，展开即可知情并清理。
     */
    function LegacyKeys({ keySystems, keysSupported, routes, busyId, onAction }) {
      const [open, setOpen] = useState(false);
      const [error, setError] = useState("");
      const [note, setNote] = useState("");
      const entries = Object.entries(keySystems || {}).filter(([, info]) => info && typeof info === "object");
      const rows = entries.filter(([, info]) => info.configured === true).map(([id, info]) => ({ id, info }));
      const legacyRoutes = entries.filter(([, info]) => info.legacyRoute === true).map(([id, info]) => info.label || id);
      const labelOf = (id, info) => {
        const hit = TOKEN_SCOPES.find((item) => item.id === id);
        return info?.label || hit?.title || id;
      };
      const clear = async (id, label) => {
        if (!(await askConfirm({
          title: `清除「${label}」的旧分系统凭据？`,
          message: "这只是清理旧凭据，清除后不可恢复；调用统一走 deepseek-official，不受影响。",
          confirmText: "清除",
          danger: true,
        }))) return;
        setError(""); setNote("");
        if (typeof onAction !== "function") { setError("当前页面没有接上凭据清理接口，未做任何改动"); return; }
        try {
          await onAction("clear", id, {});
          setNote(`已清除「${label}」的旧分系统凭据`);
        } catch (e) {
          setError(String(e?.message || "清除旧凭据失败"));
        }
      };
      const summary = rows.length ? `旧分系统凭据 · ${rows.length} 项待清理` : "旧分系统凭据说明";
      return h("div", { className: "qbw-legacy-keys", "data-legacy-keys": "1" },
        h("button", {
          type: "button", className: "qbw-btn qbw-btn3 qbw-legacy-toggle",
          "aria-expanded": open ? "true" : "false", "data-legacy-toggle": "1",
          title: "旧分系统凭据已停用，只保留只读留档与清理",
          onClick: () => setOpen((v) => !v),
        }, summary, h("span", { className: "qbw-legacy-arrow", "aria-hidden": "true" }, open ? "▾" : "▸")),
        open ? h("div", { className: "qbw-legacy-panel", "data-legacy-panel": "1" },
          h("div", { className: "qbw-hint" },
            "DeepSeek 调用统一走 deepseek-official：所有子系统共用同一份默认 DeepSeek 凭据（DEEPSEEK_API_KEY 环境变量、数据目录里的 model-keys.json，或 DSH 凭据）。以前按子系统保存的旧凭据不再参与调用，只留作只读查询；不用时可在下面清除，不影响任何子系统，也不影响各子系统单独选 Flash / Pro。"),
          rows.length
            ? h("div", { className: "qbw-legacy-list" }, ...rows.map(({ id, info }) => {
              const label = labelOf(id, info);
              return h("div", { key: id, className: "qbw-legacy-row", "data-legacy-system": id },
                h("span", { className: "qbw-legacy-name" }, label),
                h("span", { className: "qbw-badge" }, "旧凭据已配置（仅留档）"),
                info.legacyRoute ? h("span", { className: "qbw-badge warn" }, "旧路由写法（只读）") : null,
                h(Btn, {
                  kind: "qbw-btn2", onClick: () => void clear(id, label),
                  disabled: busyId === id || keysSupported === false,
                  title: keysSupported === false ? "当前 DSH 不支持从界面清理旧凭据；若来自 model-keys.json 需手动删除对应项" : "清除这份旧分系统凭据",
                }, busyId === id ? "清除中…" : "清除…"));
            }))
            : h("div", { className: "qbw-legacy-none", "data-legacy-empty": "1" }, "没有发现旧分系统凭据。"),
          legacyRoutes.length
            ? h("div", { className: "qbw-hint" }, `配置里还留着旧路由写法的子系统：${legacyRoutes.join("、")}。调用时已自动归一为 deepseek-official，旧 genzai-* 路由不再生效；可到对应子系统页把模型改选 deepseek-official 的 Flash / Pro。`)
            : null,
          routes?.applied
            ? h("div", { className: "qbw-hint" }, "DSH profile 里还留有旧的 genzai-* 路由块：已不参与调用，也不会再写入或删除；确认不需要后先备份再自行清理。")
            : null,
          keysSupported === false
            ? h("div", { className: "qbw-hint" }, "当前 DSH 版本没有提供凭据清理服务；如果旧凭据来自数据目录里的 model-keys.json，需要手动删除对应项（界面不能删文件里的 key）。")
            : null,
          error ? h("div", { className: "qbw-err", role: "alert", "data-legacy-error": "1" }, error) : null,
          note ? h("div", { className: "qbw-ok", "data-legacy-note": "1" }, note) : null)
        : null);
    }

    /** 一张系统卡：用量 + 额度 + 进度 + 7 天 + 自己的保存。八张卡结构完全一致。 */
    function SystemCard({
      meta, usage, pair, ratios, blocked, history, todayDay,
      disabled, saving, dirty, error, onChange, onSave,
    }) {
      const cny = pair?.cny ?? null;
      const tokens = pair?.tokens ?? null;
      const setUnit = (unit, value) => onChange(meta.id, { ...pair, [unit]: value });
      const maxRatio = Math.max(ratios?.cny ?? 0, ratios?.tokens ?? 0);
      const unlimited = cny == null && tokens == null;
      const state = blocked ? "已达上限" : maxRatio >= 0.8 ? "已到 80%" : unlimited ? "不限" : "正常";
      const badge = blocked ? "bad" : maxRatio >= 0.8 ? "warn" : unlimited ? "" : "ok";
      return h("div", { className: "qbw-card qbw-budget-card" },
        h("div", { className: "qbw-budget-head" },
          h("div", null,
            h("h4", null,
              h("span", { className: "qbw-budget-icon", "aria-hidden": "true" }, meta.icon || "·"),
              meta.title,
              h("span", { className: "qbw-badge " + badge, style: { marginLeft: "var(--qbw-space-2)" } }, state),
              h(HoverHint, { label: `${meta.title}额度说明`, text: meta.hint })),
            h("p", null, meta.subtitle)),
          h("div", { className: "qbw-budget-today" },
            h("b", null, fmtMoney(usage?.cost)),
            h("span", null, `${fmtTokenNum(usage?.tokens)} token`))),
        h(MiniBars, { days: history?.days, todayUsage: usage, todayDay }),
        h("div", { className: "qbw-budget-lines" },
          h("div", { className: "qbw-budget-line" },
            h(LimitField, {
              label: "人民币额度", unit: "cny", value: cny, disabled,
              onChange: (v) => setUnit("cny", v),
            })),
          h("div", { className: "qbw-budget-line" },
            h(LimitField, {
              label: "token 额度", unit: "tokens", value: tokens, disabled,
              onChange: (v) => setUnit("tokens", v),
            }))),
        h("div", { className: "qbw-budget-meters" },
          h(BudgetMeter, { ratio: ratios?.cny, used: usage?.cost, limit: cny, unit: "cny" }),
          h(BudgetMeter, { ratio: ratios?.tokens, used: usage?.tokens, limit: tokens, unit: "tokens" })),
        h("div", { className: "qbw-scope-save" },
          h(Btn, { kind: "qbw-btn2", onClick: () => onSave(meta.id), disabled: disabled || saving }, saving ? "保存中…" : "保存这张卡"),
          dirty
            ? h("span", { className: "qbw-dirty" }, "● 有改动")
            : h("span", { className: "qbw-hint" }, "未改"),
          error ? h("span", { className: "qbw-err" }, error) : null));
    }

    // P63-R8：周报页签（只读；顺序固定，文案短）。
    const REPORT_RANGES = [
      { id: "week", label: "本周" },
      { id: "month", label: "本月" },
    ];

    /**
     * 运营周报（只读）：本周/本月 × 八项占比 + 合计 + 日均 + 较上期 + 最贵一天。
     * 数据由后端在 `/token-budget-history?days=90` 的 `reports` 里算好（同一份纯逻辑
     * `src/token-report.js`，页面不重复算）；切页签只换数据，不重新请求。
     * 按子系统统计，不按角色：现有账本没有角色归属，页面写明，不造假。
     */
    function ReportCard({ reportHistory, initialRange = "week" }) {
      const [range, setRange] = useState(initialRange === "month" ? "month" : "week");
      const reports = reportHistory?.reports ?? null;
      const report = reports?.[range] ?? null;
      const loading = !reportHistory;
      const total = report?.total ?? { cost: 0, tokens: 0 };
      const avg = report?.dailyAvg ?? { cost: 0, tokens: 0 };
      const byTokens = report?.scopeShare === "tokens";
      const reasons = Array.isArray(report?.partialReasons) ? report.partialReasons : [];
      const prev = report?.prevTotal ?? null;
      const delta = report?.deltaPct?.[byTokens ? "tokens" : "cost"];
      const deltaText = !prev
        ? "第一期"
        : delta == null
          ? "上期 0"
          : `较上期 ${delta >= 0 ? "+" : ""}${(delta * 100).toFixed(1)}%`;
      const rangeLabel = range === "week" ? "本周" : "本月";
      // P64-R10：默认折叠；标题行摘要写「本周 ¥X / 日均 ¥Y」，不展开也能看到本周数。
      const summary = report
        ? `${rangeLabel} ${fmtMoney(total.cost)} / 日均 ${byTokens ? `${fmtCompactTokens(avg.tokens)} tok` : fmtMoney(avg.cost)}`
        : "本周 / 本月";
      return h(CollapsibleCard, {
        id: "token-report",
        className: "qbw-card qbw-token-report",
        title: "周报",
        summary,
        help: "按子系统统计，不按角色：现有用量账本没有角色归属，按角色要另做归属。本周从周一 00:00、本月从 1 号 00:00 算到现在；日均除已过天数；较上期取同样已过天数。历史只保留 90 天，缺的天不补 0，数据不全时卡片会直说。",
        defaultCollapsed: true,
        actions: h("div", { className: "qbw-token-report-tabs", role: "tablist", "aria-label": "周报范围" },
          ...REPORT_RANGES.map((item) => h("button", {
            key: item.id,
            type: "button",
            role: "tab",
            className: `qbw-btn qbw-token-report-tab ${range === item.id ? "" : "qbw-btn2"}`.trim(),
            "aria-selected": range === item.id ? "true" : "false",
            "aria-pressed": range === item.id ? "true" : "false",
            onClick: () => setRange(item.id),
          }, item.label))),
      },
        !report
          ? h("div", { className: "qbw-hint" }, loading ? "正在读取周报…" : "周报暂时不可用；完全重启 DSH 后再试")
          : h("div", { className: "qbw-token-report-body" },
            h("div", { className: "qbw-token-report-numbers" },
              h("div", { className: "qbw-token-report-num" },
                h("span", null, "合计花费"),
                h("b", null, fmtMoney(total.cost))),
              h("div", { className: "qbw-token-report-num" },
                h("span", null, "合计 token"),
                h("b", null, fmtTokenNum(total.tokens))),
              h("div", { className: "qbw-token-report-num" },
                h("span", null, byTokens ? "日均 token" : "日均花费"),
                h("b", null, byTokens ? `${fmtCompactTokens(avg.tokens)} tok` : fmtMoney(avg.cost)))),
            h("div", { className: "qbw-token-report-meta" },
              h("span", { className: "qbw-hint" },
                `${rangeLabel} · ${report.startDay} ~ ${report.endDay} · 已过 ${report.dayCount} 天`,
                h("span", { className: "qbw-token-report-scope" }, "按子系统 · 不按角色")),
              h("span", { className: "qbw-badge" }, deltaText),
              reasons.includes("history") ? h("span", { className: "qbw-badge warn" }, "历史不足") : null,
              reasons.includes("today") ? h("span", { className: "qbw-badge" }, "今天还没入账") : null,
              reasons.includes("period") ? h("span", { className: "qbw-badge" }, "本期还没走完") : null),
            h("div", { className: "qbw-token-report-rows", role: "list" },
              ...report.scopeRows.map((row) => h("div", { className: "qbw-token-report-row", role: "listitem", key: row.id },
                h("div", { className: "qbw-token-report-row-main" },
                  h("span", { className: "qbw-token-report-label" }, row.label),
                  h("div", { className: "qbw-token-report-bar", role: "img", "aria-label": `${row.label} 占比 ${fmtPercent(row.share)}` },
                    h("i", {
                      className: `qbw-token-report-fill is-${row.id}`,
                      style: { width: `${Math.min(100, Math.max(0, row.share * 100))}%` },
                    }))),
                h("div", { className: "qbw-token-report-row-amount" },
                  h("span", { className: "qbw-token-report-share" }, fmtPercent(row.share)),
                  h("span", { className: "qbw-token-report-money" }, `${fmtMoney(row.cost)} / ${fmtCompactTokens(row.tokens)} tok`))))),
            h("div", { className: "qbw-token-report-best" },
              report.bestDay
                ? `最贵的一天：${report.bestDay.day} · ${fmtMoney(report.bestDay.cost)} / ${fmtTokenNum(report.bestDay.tokens)} token`
                : (reasons.includes("history") ? "历史从今天开始记，还没有可比较的一天" : "本期还没有用量")))
          );
    }

    /** 历史：7 / 30 / 90 天，按天一行，默认最新在上。 */
    function HistoryCard({ history, days, onDays, loading }) {
      const rows = Array.isArray(history?.days) ? [...history.days].reverse() : [];
      const today = history?.today ?? "";
      const pick = (item, scope) => fmtTokenNum(item?.[scope]?.tokens ?? 0);
      return h("div", { className: "qbw-card qbw-token-history" },
        h("div", { className: "qbw-token-hero-head" },
          h("div", null,
            h("h4", null, "历史 ",
              h("span", { className: "qbw-badge" }, `保留 ${history?.retentionDays ?? 90} 天`),
              h(HoverHint, {
                label: "历史说明",
                text: "从上线当天开始记，每天 0 点把前一天归档；只保留最近 90 天，超出的自动丢最旧的一天。空白的一天不记（DSH 没开就没有那根柱子）。今天的数字是实时值。",
              })),
            h("p", null, history?.firstDay ? `从 ${history.firstDay} 开始记` : "从今天开始记；明天 0 点后这里会有第一天")),
          h("div", { className: "qbw-token-hero-side" },
            [7, 30, 90].map((n) => h(Btn, {
              key: n,
              kind: days === n ? "qbw-btn" : "qbw-btn2",
              onClick: () => onDays(n),
              disabled: loading,
            }, `${n} 天`)))),
        rows.length
          ? h("div", { className: "qbw-token-history-wrap" },
            h("table", null,
              h("thead", null, h("tr", null,
                h("th", null, "日期"),
                h("th", null, "主循环"),
                h("th", null, "QQ"),
                h("th", null, "微信"),
                h("th", null, "B站"),
                h("th", null, "工作"),
                h("th", null, "画画"),
                h("th", null, "游戏"),
                h("th", null, "其他"),
                h("th", null, "合计 ¥"))),
              h("tbody", null, ...rows.map((item) => h("tr", { key: item.day, className: item.day === today ? "is-today" : "" },
                h("td", null, fmtShortDay(item.day), item.day === today ? h("span", { className: "qbw-badge ok", style: { marginLeft: "var(--qbw-space-2)" } }, "今天") : null),
                h("td", null, pick(item, "main")),
                h("td", null, pick(item, "qq")),
                h("td", null, pick(item, "wechat")),
                h("td", null, pick(item, "bili")),
                h("td", null, pick(item, "work")),
                h("td", null, pick(item, "paint")),
                h("td", null, pick(item, "game")),
                h("td", null, pick(item, "other")),
                h("td", null, fmtMoney(item?.total?.cost)))))))
          : h("div", { className: "qbw-hint" }, loading ? "正在读取历史…" : "还没有历史：从今天开始记，明天 0 点后这里会出现第一天。"));
    }

    function TokenTab({
      budget, limits, onChange, onSaveScope, disabled, savingScope, alertedToday,
      history, historyDays, onHistoryDays, historyLoading, reportHistory, toast,
      keys, keyBusy, onKeyAction,
    }) {
      useStyleOnce();
      if (!budget || !limits) {
        return h("div", { className: "qbw-hint" }, "正在读取额度与今日用量…");
      }
      const usage = budget.usage ?? {};
      const ratios = budget.ratios ?? {};
      const blocked = budget.blocked ?? {};
      const totalUsage = usage.total ?? {};
      const totalPair = limits.total ?? { cny: null, tokens: null };
      const totalRatios = ratios.total ?? {};
      const totalLimitSet = totalPair.cny != null || totalPair.tokens != null;
      const totalMaxRatio = Math.max(totalRatios.cny ?? 0, totalRatios.tokens ?? 0);
      const totalBlocked = blocked.total === true;
      const totalState = totalBlocked ? "已达上限" : totalMaxRatio >= 0.8 ? "已到 80%" : totalLimitSet ? "正常" : "未设上限";
      const totalBadge = totalBlocked ? "bad" : totalMaxRatio >= 0.8 ? "warn" : totalLimitSet ? "ok" : "";
      const totalDirty = JSON.stringify(totalPair) !== JSON.stringify(budget.limits?.total ?? { cny: null, tokens: null });
      // P64-R2-fix：alert 记录跨天不删；字段有值不等于「今天提醒过」。
    // 只有记录的 day 与账本 today（budget.day）一致才显示「今天已提醒过」；否则只作「上次提醒」。
    const alertedIsToday = Boolean(alertedToday?.day && budget?.day && String(alertedToday.day) === String(budget.day));
    const alertedText = alertedToday?.at ? fmtTime(new Date(alertedToday.at).toISOString()) : "";
      const official = budget.official;
      const officialBalance = Array.isArray(official?.balances) ? official.balances[0] : null;
      const anyBlocked = Object.values(blocked).some(Boolean);
      const todayDay = budget.day ?? "";
      const scopeUsage = (id) => usage[id] ?? { cost: 0, tokens: 0 };
      const scopePair = (id) => limits[id] ?? { cny: null, tokens: null };
      const scopeDirty = (id) => JSON.stringify(scopePair(id)) !== JSON.stringify(budget.limits?.[id] ?? { cny: null, tokens: null });
      const keySystems = keys?.systems ?? {};
      const routes = keys?.routes ?? null;

      // P62-R7：峰谷一行（只在有 provider 规则时显示；没有规则就不显示，不假装半价）。
      // 数据来自插件 /token-budget 的 `peak`（src/pricing-window.js 判定），页面不自己算时间。
      const peak = budget.peak && budget.peak.source !== "none" && budget.peak.known !== false ? budget.peak : null;
      const peakDetail = (() => {
        if (!peak) return "";
        // 「半价」已经在标签里（空闲（半价）），这里只补原因/窗口；高峰才补「全价」。
        const price = peak.peak ? "全价" : "";
        const why = peak.reason === "weekend" ? "周末"
          : peak.reason === "holiday" ? "节假日"
            : peak.reason === "outside-window" ? "高峰时段外"
              : peak.reason === "manual-peak" || peak.reason === "manual-offpeak" ? "手动覆盖"
                : "";
        const win = peak.window && peak.window.start && peak.window.end ? `${peak.window.start}–${peak.window.end}` : "";
        return [why, win, price].filter(Boolean).join(" · ");
      })();

      // P77-S4：官方余额 + DeepSeek 统一入口（唯一密钥口径）合成 hero 底部一行；
      // 旧分系统凭据只在这里折叠留档/清理，不再出现在八张分系统卡里。
      const officialLine = h("div", { className: "qbw-p48-hero-official" },
        h("div", { className: "qbw-p48-hero-official-balance", "data-official-balance": "1" },
          h("span", { className: "qbw-kicker" }, "官方余额 · DeepSeek"),
          h("b", null, official?.ok && officialBalance ? `¥${officialBalance.total}` : "—"),
          h("span", { className: "qbw-badge " + (official?.ok ? "ok" : "") }, official?.ok ? "已读取" : "未读取"),
          official?.ok
            ? h("span", { className: "qbw-hint" }, `账号状态：${official.available ? "可用" : "不可用"} · 赠送 ¥${officialBalance?.granted ?? "—"} · 充值 ¥${officialBalance?.toppedUp ?? "—"}`)
            : h("span", { className: "qbw-hint" }, official?.configured === false ? "还没读到默认 DeepSeek 凭据；本地账本仍然可用。" : "官方余额暂时取不到；本地账本仍然可用。"),
          h(HoverHint, {
            label: "官方余额说明",
            text: "只读调用 DeepSeek /user/balance；不返回 key、账号信息或请求头。取不到时回退到本地账本；查询余额用当前默认 DeepSeek 凭据（来源见右侧统一入口说明），本页不显示也不修改密钥值。",
          })),
        h("div", { className: "qbw-p48-hero-official-keys", "data-unified-entry": "1" },
          h("span", { className: "qbw-key-summary-title" }, "DeepSeek 统一入口"),
          h("span", { className: "qbw-badge ok" }, "deepseek-official"),
          h("span", { className: "qbw-hint qbw-p48-unified-hint" },
            h("span", null, "所有子系统共用同一份默认 DeepSeek 凭据：DEEPSEEK_API_KEY 环境变量、数据目录 model-keys.json，或 DSH 凭据。"),
            " ",
            h("span", null, "本页只读余额，不改密钥。")),
          h(HoverHint, {
            label: "文字模型统一入口说明",
            text: "DeepSeek 调用统一走 deepseek-official：不再按子系统写 genzai-* 路由，也不再有按子系统区分的密钥。各子系统仍可在「文字」页选择 Flash / Pro 与思考强度，花费按子系统额度账本分开记。旧分系统凭据已停用，只在右侧折叠面板里留档与清理。",
          }),
          h(LegacyKeys, { keySystems, keysSupported: keys?.supported, routes, busyId: keyBusy, onAction: onKeyAction })));

      return h("div", { className: "qbw-token-page qbw-p48-token-page" },
        // ① 总额 hero：左今日总额，右总额度（人民币/token + 两条进度 + 保存总额）
        h("div", { className: "qbw-card qbw-token-hero qbw-p48-token-hero" },
          h("div", { className: "qbw-p48-hero-left" },
            h("div", { className: "qbw-p48-hero-kicker" },
              h("div", { className: "qbw-kicker" }, `今日总额 · ${budget.day ?? "—"} · 每天 00:00 重置`),
              h(HoverHint, {
                label: "用量说明",
                text: "数据来源：DSH 会话事件实时累计，只算 GENZAI 自己的会话（主循环/QQ/微信/B站/工作/画画/游戏/后台其他），不含你在 DSH 里自己的对话。总额是额外天花板，不是八类相加的结果；金额与 token 是两套独立额度，两种都填时先到的那条生效；80% 弹窗每天只弹第一次，到 100% 才真正停。",
              })),
            h("div", { className: "qbw-token-value" },
              h("b", null, fmtTokenNum(totalUsage.tokens)),
              h("span", null, "token"),
              h("span", { className: "qbw-token-cost" }, `≈ ${fmtMoney(totalUsage.cost)}`)),
            h("div", { className: "qbw-p48-hero-badges" },
              anyBlocked ? h("span", { className: "qbw-badge bad" }, "有系统已到上限") : null,
              alertedIsToday ? h("span", { className: "qbw-badge warn" }, `今天已提醒过${alertedText ? `（${alertedText}）` : ""}`) : null,
              alertedToday && !alertedIsToday
                ? h("span", { className: "qbw-hint" }, `上次提醒：${alertedText || "—"}`)
                : null,
              h("span", { className: "qbw-badge" }, `价目表 ${budget.priceTable?.version ?? "—"}`),
              budget.updatedAt ? h("span", { className: "qbw-hint" }, `更新于 ${fmtTime(new Date(budget.updatedAt).toISOString())}`) : null),
            // P62-R7：现在算高峰还是空闲（半价）；没有 provider 规则时整行不渲染。
            peak
              ? h("div", { className: "qbw-p48-hero-peak" },
                h("span", { className: "qbw-badge " + (peak.peak ? "warn" : "ok") },
                  `当前：${peak.label || (peak.peak ? "高峰" : "空闲（半价）")}`),
                peakDetail ? h("span", { className: "qbw-hint" }, peakDetail) : null)
              : null,
            h("div", { className: "qbw-hint" }, "主循环 + QQ + 微信 + B站 + 工作 + 画画 + 游戏 + 后台其他；每张卡看 7 天，底部有 90 天历史。")),
          h("div", { className: "qbw-p48-hero-right" },
            h("div", { className: "qbw-p48-hero-head" },
              h("h4", null, "总额度",
                h("span", { className: "qbw-badge " + totalBadge }, totalState),
                h(HoverHint, { label: "总额度说明", text: TOTAL_SCOPE.hint }))),
            h("div", { className: "qbw-p48-hero-fields" },
              h(LimitField, {
                label: "人民币", unit: "cny", value: totalPair.cny, disabled,
                onChange: (v) => onChange("total", { ...totalPair, cny: v }),
              }),
              h(LimitField, {
                label: "token", unit: "tokens", value: totalPair.tokens, disabled,
                onChange: (v) => onChange("total", { ...totalPair, tokens: v }),
              })),
            h("div", { className: "qbw-p48-hero-meters" },
              h(BudgetMeter, { ratio: totalRatios.cny, used: totalUsage.cost, limit: totalPair.cny, unit: "cny" }),
              h(BudgetMeter, { ratio: totalRatios.tokens, used: totalUsage.tokens, limit: totalPair.tokens, unit: "tokens" })),
            h("div", { className: "qbw-p48-save-total" },
              h(Btn, {
                kind: "qbw-btn",
                onClick: () => onSaveScope("total"),
                disabled: disabled || savingScope === "total",
              }, savingScope === "total" ? "保存中…" : "保存总额"),
              totalDirty
                ? h("span", { className: "qbw-dirty" }, "● 有改动")
                : h("span", { className: "qbw-hint" }, totalLimitSet ? "未改" : "总额未设"))),
          officialLine),

        // ② 周报（P63-R8：只读，hero 与八卡之间；不新增导航/接口，不按角色）
        h(ReportCard, { reportHistory }),

        // ③ 八张系统卡（3 列自动换行，窄屏 2/1 列；P80-S9 加游戏后 1440 是 3+3+2）
        h("div", { className: "qbw-budget-grid qbw-budget-grid-auto" },
          ...TOKEN_SCOPES.map((meta) => h(SystemCard, {
            key: meta.id,
            meta,
            usage: scopeUsage(meta.id),
            pair: scopePair(meta.id),
            ratios: ratios[meta.id] ?? {},
            blocked: blocked[meta.id] === true,
            history,
            todayDay,
            disabled,
            saving: savingScope === meta.id,
            dirty: scopeDirty(meta.id),
            onChange,
            onSave: onSaveScope,
          }))),

        // ⑤ 历史
        h(HistoryCard, { history, days: historyDays, onDays: onHistoryDays, loading: historyLoading }),
        // ⑥ P76-FIX：共享「能力与额度」卡只放在本页正文最末（七个技能页不再挂载）；
        // 默认折叠沿用组件约定（摘要行常显），卡内业务/权限/文案/安全边界不变。
        h(CapabilityBudgetCard, { id: "tokens-budget", toast }));
    }

    // ── 第三方桌宠模块：用量计入「其他」，不在额度页单列 ───────────────────
