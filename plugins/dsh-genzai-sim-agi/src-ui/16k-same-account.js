/* ============================================================================
 * 16k-same-account —— 系统 → 同类保护（P77-S5 重做；旧深链 same-account 不变）
 *
 * 结构：
 *   · 顶部平台选择来自登记表 SAME_ACCOUNT_PLATFORM_DEFS（QQ / 微信 / B站；以后加平台只加一项）；
 *   · 每个平台选项一眼看到 启用/关闭/冷却中 或 读取中/无法确认、今日触发、最近状态；
 *   · 下方是该平台的默认展开固定高度卡片：卡头固定、卡身（状态 + 参数）卡内滚动，不整页拉长；
 *   · 参数只从 05-schema 的字段组来（QQ_FIELDS / BILI_FIELDS / WECHAT_FIELDS），默认值只来自
 *     /config/defaults（readDefaults），本页不抄一套默认值；改值只走现有 set（底部消息台保存，/config POST）；
 *   · 最近触发表合并三平台接口数据，只显示当前选中平台，最多 10 行；
 *   · 状态读取失败：卡内 ErrorBar/中性说明 + 数值显示「—」，不显示假 0；通知走 notify 的 level/detail 选项。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接，排在 17-app.js 之前。
 * ========================================================================== */
    const SAME_ACCOUNT_REASON_LABELS = {
      "fish-count": "不同鱼太多",
      "fish-streak": "连续鱼消息",
      "fish-streak-single": "单鱼连发",
      "fish-ratio": "鱼占比过高",
      "cooldown": "冷却续期",
      "same-count": "不同同类账号太多",
      "same-streak": "连续同类消息",
      "same-streak-single": "同一同类账号连发",
      "same-ratio": "同类消息占比过高",
    };

    function sameAccountReasonText(code, fallback = "触发保护") {
      return SAME_ACCOUNT_REASON_LABELS[String(code || "")] || fallback;
    }
    function sameAccountQqReason(item) {
      const key = String(item?.reason || "");
      if (SAME_ACCOUNT_REASON_LABELS[key]) return SAME_ACCOUNT_REASON_LABELS[key];
      return "触发保护";
    }
    function sameAccountBiliReason(record) {
      if (!record) return "检查";
      if (record.flooded) return record.gather ? "鱼太多 · 聚拢" : "鱼太多 · 不发新楼层";
      if (record.gather) return "聚拢候选";
      if (record.source === "like") return "点赞检查";
      return "可发新楼层";
    }
    function sameAccountBiliStatus(record) {
      if (!record) return "—";
      if (record.source === "like") return record.flooded ? "鱼太多 · 只点赞" : "没有鱼";
      if (record.flooded) return record.gather ? "聚拢" : "拦新楼层";
      return "放行";
    }
    function sameAccountTime(value) {
      return value ? fmtTime(value) : "—";
    }
    function sameAccountBool(value) {
      return typeof value === "boolean" ? value : null;
    }
    function sameAccountCount(value, unit) {
      return value == null || !Number.isFinite(Number(value)) ? "—" : `${Number(value)} ${unit}`;
    }

    // ── 平台登记表：新平台只在这里加一项（id/label/load/read/readParams/detail）──────────────
    const SELF_TIMES = () => Date.now();

    function sameAccountReadQq(ctx) {
      const { qq, defaults, status, nowMs } = ctx;
      const err = String(status?.error || "");
      const data = status?.data;
      const loaded = data != null && !err && Array.isArray(data.items);
      const savedEnabled = sameAccountBool(getPath(data?.config ?? {}, ["enabled"]));
      const draftEnabled = sameAccountBool(getPath(qq ?? {}, ["fishGuard", "enabled"]));
      const defaultEnabled = sameAccountBool(getPath(defaults?.qq ?? {}, ["fishGuard", "enabled"]));
      const enabled = loaded ? (savedEnabled ?? draftEnabled ?? defaultEnabled) : null;
      const items = loaded ? data.items.filter((item) => item && typeof item === "object") : [];
      const activeItems = items.filter((item) => item.active === true);
      const cooling = activeItems
        .map((item) => ({ item, untilMs: item.until ? new Date(item.until).getTime() : 0 }))
        .filter((x) => Number.isFinite(x.untilMs) && x.untilMs > nowMs)
        .sort((a, b) => b.untilMs - a.untilMs)[0];
      const cooldown = loaded
        ? (cooling
          ? { active: true, until: cooling.untilMs, text: `保护到 ${sameAccountTime(cooling.untilMs)}` }
          : { active: false, until: 0, text: "当前没有保护中的群" })
        : { active: false, until: 0, text: "—" };
      const todayCount = loaded && data.today != null && Number.isFinite(Number(data.today)) ? Number(data.today) : null;
      const recordCount = loaded ? items.length : null;
      const last = loaded && items[0] ? { at: items[0].at, text: `${sameAccountTime(items[0].at)} · ${sameAccountQqReason(items[0])}` } : null;
      const records = loaded ? items.filter((item) => item.at).map((item) => ({
        platform: "QQ", at: item.at, target: item.groupName || "未命名群聊",
        reason: sameAccountQqReason(item), fish: item.fishCount,
        status: item.active ? "保护中" : "已结束",
      })) : [];
      const extra = loaded ? (activeItems.length
        ? `保护中 ${activeItems.length} 个群；到阈值后先不主动发言。`
        : "阈值、冷却与识别词见下方 QQ 参数。") : "";
      return { enabled, cooldown, todayCount, lastRecord: last, recordCount, records, extra, error: err, loading: status?.loading === true && data == null };
    }

    function sameAccountReadBili(ctx) {
      const { bili, defaults, status, nowMs } = ctx;
      const err = String(status?.error || "");
      const data = status?.data;
      const fg = data?.fishGuard ?? null;
      const loaded = data != null && !err && fg != null;
      const draftEnabled = sameAccountBool(getPath(bili ?? {}, ["fishGuard", "enabled"]));
      const defaultEnabled = sameAccountBool(getPath(defaults?.bili ?? {}, ["fishGuard", "enabled"]));
      const enabled = loaded ? (draftEnabled ?? defaultEnabled) : null;
      const records = loaded && Array.isArray(fg.records) ? fg.records.filter((record) => record && typeof record === "object") : [];
      const blockedAt = fg?.likeBlockedUntil ? new Date(fg.likeBlockedUntil).getTime() : 0;
      const blocked = loaded && Number.isFinite(blockedAt) && blockedAt > nowMs;
      const cooldown = loaded
        ? (blocked ? { active: true, until: blockedAt, text: `风控冷却到 ${sameAccountTime(fg.likeBlockedUntil)}` } : { active: false, until: 0, text: "当前没有风控冷却" })
        : { active: false, until: 0, text: "—" };
      const todayKey = String(fg?.today || "").slice(0, 10);
      const todayCount = loaded ? (todayKey ? records.filter((record) => String(record?.at || "").slice(0, 10) === todayKey).length : 0) : null;
      const recordCount = loaded ? (Number(fg?.checkCount) || records.length) : null;
      const last = loaded && records[0] ? { at: records[0].at, text: `${sameAccountTime(records[0].at)} · ${sameAccountBiliReason(records[0])}` } : null;
      const rows = loaded ? records.filter((record) => record.at).map((record) => ({
        platform: "B站", at: record.at, target: record.bvid || "未记编号的评论",
        reason: sameAccountBiliReason(record), fish: record.fishTopLevel, status: sameAccountBiliStatus(record),
      })) : [];
      const extra = loaded ? `今日聚拢 ${Number(fg?.dailyGathers) || 0} · 今日点赞 ${Number(fg?.dailyLikes) || 0}` : "";
      return { enabled, cooldown, todayCount, lastRecord: last, recordCount, records: rows, extra, error: err, loading: status?.loading === true && data == null };
    }

    function sameAccountReadWechat(ctx) {
      const { qq, defaults, status, nowMs } = ctx;
      const err = String(status?.error || "");
      const data = status?.data;
      const sp = data?.sameProtection && typeof data.sameProtection === "object" ? data.sameProtection : null;
      const loaded = data != null && !err && sp != null;
      const savedEnabled = sameAccountBool(sp?.enabled);
      const draftEnabled = sameAccountBool(getPath(qq ?? {}, ["wechat", "fishGuard", "enabled"]));
      const defaultEnabled = sameAccountBool(getPath(defaults?.qq?.wechat ?? {}, ["fishGuard", "enabled"]));
      const enabled = loaded ? (savedEnabled ?? draftEnabled ?? defaultEnabled) : null;
      const rawRecords = loaded && Array.isArray(sp.records) ? sp.records.filter((record) => record && typeof record === "object") : [];
      const activeGroups = loaded && Array.isArray(sp.activeGroups)
        ? sp.activeGroups.filter((group) => group && Number(group.until) > nowMs) : [];
      const untilMax = activeGroups.reduce((max, group) => Math.max(max, Number(group.until) || 0), 0);
      const cooldown = loaded
        ? (untilMax > 0 ? { active: true, until: untilMax, text: `保护到 ${sameAccountTime(untilMax)}` } : { active: false, until: 0, text: "当前没有保护中的群" })
        : { active: false, until: 0, text: "—" };
      const todayCount = loaded && sp.todayCount != null && Number.isFinite(Number(sp.todayCount)) ? Number(sp.todayCount) : null;
      const recordCount = loaded ? rawRecords.length : null;
      const last = loaded && rawRecords[0] ? {
        at: rawRecords[0].at,
        text: `${sameAccountTime(rawRecords[0].at)} · ${rawRecords[0].reasonText || sameAccountReasonText(rawRecords[0].reason, "触发保护")}`,
      } : null;
      const rows = loaded ? rawRecords.filter((record) => record.at).map((record) => ({
        platform: "微信", at: record.at,
        target: record.groupName || (record.groupId ? `群 ${record.groupId}` : "未命名群聊"),
        reason: record.reasonText || sameAccountReasonText(record.reason, "触发保护"),
        fish: record.sameSenders, status: record.active ? "保护中" : "已结束",
      })) : [];
      const extra = loaded ? (activeGroups.length
        ? `保护中 ${activeGroups.length} 个群；冷却内只放行直接找 ta 的消息。`
        : (enabled === false
          ? "默认关闭：不计数、不冷却，与旧行为一致。"
          : "只抑制白名单群里的自动参与；@、叫名/别名、引用、暗号与私聊照常。")) : "";
      return { enabled, cooldown, todayCount, lastRecord: last, recordCount, records: rows, extra, error: err, loading: status?.loading === true && data == null };
    }

    const SAME_ACCOUNT_PLATFORM_DEFS = [
      {
        id: "qq", label: "QQ", name: "QQ",
        load: () => api("/fish-guard/qq"),
        read: sameAccountReadQq,
        readParams: () => ({
          cfgSource: null,
          parameterFields: QQ_FIELDS.filter((group) => String(group.group || "").includes("同类保护（QQ）")),
        }),
        savedNote: "QQ 的参数与判定和原来一致；保存走现有配置保存，桥接在跑时保存并生效会重启桥接。",
        detail: (ctx) => { const { busy } = ctx; return h(Module, { title: "QQ 触发明细", note: "接口最多 30 条；运行时只读", risk: "low", defaultOpen: false },
          h(QqFishGuardStatusCard, { busy, embedded: true })); },
      },
      {
        id: "wechat", label: "微信", name: "微信",
        load: () => api("/wechat/overview"),
        read: sameAccountReadWechat,
        readParams: () => ({
          cfgSource: null,
          parameterFields: WECHAT_FIELDS.filter((group) => String(group.group || "").includes("同类保护（微信）")),
        }),
        savedNote: "微信同类保护默认关闭；关闭时不会计数或冷却，只保留旧的脱敏触发记录供查阅。参数改完点下方消息台保存，重启桥接后生效。",
        detail: () => h("details", { className: "qbw-same-details qbw-same-wx-details", "data-same-wx-boundary": "1" },
          h("summary", null, "微信同类保护边界（只读）"),
          h("ul", { className: "qbw-same-boundary" },
            h("li", null, "只在群白名单通过、发消息的人不在黑名单、且不是自己发的消息上统计；未授权群整段不拉、不计数。"),
            h("li", null, "只抑制群内自动参与：旧自由插话、online 批次、主动开话题、requireAt=false 的群全开；私聊/管理员不受影响。"),
            h("li", null, "明确 @、叫名字/别名、引用、暗号、管理员在群里的发言照常放行，冷却期内也不拦、不延长冷却。"),
            h("li", null, "不删也不拦真实聊天历史和短时记忆；保护只决定这一下醒不醒。"),
            h("li", null, "不猜身份：senderId 缺失的消息不计数；日志只留人数、条数、原因、时间、保护截止，不存正文、昵称或完整 wxid。"),
            h("li", null, "关闭后立即恢复旧行为（不计数、不冷却）；历史脱敏记录可继续查阅。"))),
      },
      {
        id: "bili", label: "B站", name: "B站",
        load: () => api("/bili/fish-guard"),
        read: sameAccountReadBili,
        readParams: () => ({
          cfgSource: null,
          parameterFields: BILI_FIELDS.filter((group) => String(group.group || "").includes("同类保护（B站）")),
        }),
        savedNote: "B站 同类保护只拦 ta 自己决定的发言，下一轮醒来生效，不碰 B站 站内设置；判定、聚拢与点赞算法和原来一样。",
        detail: (ctx) => { const { busy, toast } = ctx; return h(Module, { title: "B站 检查与点赞记录", note: "最近检查、点赞历史、风控冷却与会话权限", risk: "med", defaultOpen: false },
          h(FishGuardStatusCard, { busy, toast, compact: true })); },
      },
    ];

    function buildSameAccountPlatform(def, ctx) {
      const status = ctx.loadStates?.[def.id] || { loading: true, data: null, error: "" };
      const read = def.read({ ...ctx, status });
      const params = def.readParams(ctx) || {};
      const cfgSource = def.id === "bili"
        ? { cfg: ctx.bili ?? {}, set: ctx.setBili || ctx.set }
        : { cfg: ctx.qq ?? {}, set: ctx.set };
      const cooling = read.cooldown?.active === true;
      const readable = read.enabled !== null && read.enabled !== undefined;
      const statusCode = read.loading ? "loading" : (!readable || read.error ? "unknown" : (cooling ? "cooling" : (read.enabled ? "enabled" : "disabled")));
      const statusText = statusCode === "loading" ? "读取中" : statusCode === "unknown" ? "无法确认" : statusCode === "cooling" ? "冷却中" : statusCode === "enabled" ? "启用" : "关闭";
      const tone = statusCode === "cooling" ? "warn" : statusCode === "enabled" ? "ok" : "";
      const todayText = sameAccountCount(read.todayCount, "次");
      const countText = sameAccountCount(read.recordCount, "条");
      const lastText = read.lastRecord ? read.lastRecord.text : (readable ? "还没有记录" : "—");
      const recentRows = read.error ? [] : (Array.isArray(read.records) ? read.records : []);
      const lastSummary = read.error ? "状态读取失败" : (read.lastRecord ? read.lastRecord.text : (read.loading ? "读取状态中…" : "还没有记录"));
      return {
        id: def.id, label: def.label,
        enabled: read.enabled, status: statusCode, statusText, tone,
        cooldown: read.cooldown || { active: false, until: 0, text: "—" },
        todayCount: read.todayCount, recordCount: read.recordCount, lastRecord: read.lastRecord,
        todayText, countText, lastText, lastSummary,
        extra: read.extra || "", extraShort: read.extra || "",
        records: recentRows, recentRows: recentRows.slice().sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 10),
        parameterFields: params.parameterFields || [], cfgSource,
        loading: read.loading === true, error: read.error || "", readFailed: Boolean(read.error),
        savedNote: def.savedNote || "", detail: def.detail,
      };
    }

    /** 两行（或单行）的卡片级状态卡（保留给旧测试的纯展示组件；新页统一走上面登记表）。 */
    function SameAccountStatusCard({ platform, title, enabled, cooldown, today, last, count, extra, busy, error }) {
      const stateText = cooldown && cooldown.active ? "冷却中" : (enabled ? "启用" : (enabled === false ? "关闭" : "无法确认"));
      const stateTone = cooldown && cooldown.active ? "warn" : (enabled ? "ok" : "");
      return h("div", { className: "qbw-card qbw-same-card", "data-platform": platform },
        h("div", { className: "qbw-same-card-head" },
          h("h4", null, title, h("span", { className: "qbw-badge " + stateTone }, stateText)),
          h(Btn, { kind: "qbw-btn2", onClick: cooldown?.onRefresh, disabled: !!busy }, "刷新")),
        error ? h(ErrorBar, { message: `读取失败：${error}`, hint: "点上方「刷新」重试；仍失败请重启 DSH。" }) : null,
        h("div", { className: "qbw-same-kv" },
          h("div", { className: "qbw-kv" }, h("span", null, "今日触发"), h("span", null, today || "—")),
          h("div", { className: "qbw-kv" }, h("span", null, "记录条数"), h("span", null, count || "—"))),
        h("div", { className: "qbw-same-line" }, h("span", null, "冷却 / 保护"), h("span", null, cooldown?.text || "无")),
        h("div", { className: "qbw-same-line" }, h("span", null, "最近一次"), h("span", null, last || "还没有记录")),
        extra ? h("div", { className: "qbw-hint qbw-same-extra" }, extra) : null);
    }

    function sameAccountTableRow(row, index) {
      return h("tr", { key: `${row.platform}|${row.at}|${index}`, "data-row-platform": row.platform },
        h("td", { className: "qbw-same-time" }, sameAccountTime(row.at)),
        h("td", null, h("span", { className: "qbw-badge" }, row.platform)),
        h("td", { title: row.target }, row.target || "—"),
        h("td", { title: row.reason }, row.reason || "—"),
        h("td", { className: "qbw-same-num" }, String(row.fish ?? 0)),
        h("td", null, row.status || "—"));
    }

    const SAME_ACCOUNT_EMPTY_BY_PLATFORM = {
      QQ: "QQ 群同类密度达到阈值、或保护开始时，这里会出现时间、群名、原因、鱼数和状态。",
      微信: "微信白名单群里的同类密度达到阈值并触发保护时，这里会出现时间、群名、原因、同类数和保护截止。默认关闭时不会产生新记录。",
      B站: "B站 评论区同类太多触发同类保护时，这里会出现时间、视频、原因、鱼数和拦截方式。",
    };

    function SameAccountTable({ rows, platformLabel }) {
      if (!rows.length) {
        return h("div", { className: "qbw-hint qbw-same-empty" },
          `还没有触发记录。${SAME_ACCOUNT_EMPTY_BY_PLATFORM[platformLabel] || "同类保护触发时，这里会出现时间、对象、原因、数量和状态。"}`);
      }
      return h("div", { className: "qbw-same-table-wrap" },
        h("table", { className: "qbw-same-table" },
          h("thead", null, h("tr", null,
            h("th", null, "时间"), h("th", null, "平台"), h("th", null, "群名 / 对象"),
            h("th", null, "原因"), h("th", null, "同类数"), h("th", null, "状态"))),
          h("tbody", null, ...rows.map(sameAccountTableRow))));
    }

    function SameAccountTab({ qq, set, bili, setBili, onSave, busy, toast, overview, defaults, dirty }) {
      const defs = SAME_ACCOUNT_PLATFORM_DEFS;
      const [selectedId, setSelectedId] = useState(defs[0].id);
      const [loadStates, setLoadStates] = useState(() => {
        const out = {};
        for (const def of defs) out[def.id] = { loading: true, data: null, error: "" };
        return out;
      });
      useEffect(() => {
        let cancelled = false;
        for (const def of defs) {
          Promise.resolve().then(() => def.load()).then(
            (data) => { if (!cancelled) setLoadStates((prev) => ({ ...prev, [def.id]: { loading: false, data, error: "" } })); },
            (error) => { if (!cancelled) setLoadStates((prev) => ({ ...prev, [def.id]: { loading: false, data: prev?.[def.id]?.data ?? null, error: String(error?.message || error || "读取失败") } })); },
          );
        }
        return () => { cancelled = true; };
      }, []);

      const toastRef = useRef(toast);
      toastRef.current = toast;
      const loadOne = useCallback(async (id, notify) => {
        const def = defs.find((item) => item.id === id);
        if (!def) return { ok: false, error: "没有这个平台" };
        setLoadStates((prev) => ({ ...prev, [id]: { ...(prev?.[id] || { data: null }), loading: true, error: "" } }));
        try {
          const data = await def.load();
          setLoadStates((prev) => ({ ...prev, [id]: { loading: false, data, error: "" } }));
          if (notify) toastRef.current?.(`${def.label} 同类保护状态已刷新`, { level: "ok", source: "same-account:refresh" });
          return { ok: true };
        } catch (error) {
          const message = String(error?.message || error || "读取失败");
          setLoadStates((prev) => ({ ...prev, [id]: { loading: false, data: prev?.[id]?.data ?? null, error: message } }));
          if (notify) toastRef.current?.(`${def.label} 同类保护状态读取失败`, {
            level: "warn", source: "same-account:refresh",
            detail: `原因：${message}`,
            hint: "卡片里保留了错误原因，可点「刷新状态」重试；参数草稿没有丢。",
          });
          return { ok: false, error: message };
        }
      }, []);

      // P79-S2 Q5A：进入页面时强制刷新一次 overview（?refresh=1），别拿 2 秒 TTL 的旧桥接状态
      // 当“现在没在跑”。只读请求；失败不打扰用户（旧 props 兜底）。
      // 放这里是为了不打乱前面 hooks 的位置（构建/测试都用位置索引的极简 React 运行时）。
      const [bridgeLive, setBridgeLive] = useState({ value: null });
      useEffect(() => {
        let cancelled = false;
        Promise.resolve()
          .then(() => api("/overview?refresh=1"))
          .then(
            (data) => { if (!cancelled && data && typeof data === "object" && data.bridge) setBridgeLive({ value: data.bridge }); },
            () => {},
          );
        return () => { cancelled = true; };
      }, []);

      const nowMs = SELF_TIMES();
      const ctx = { qq, bili, set, setBili, defaults, dirty: Boolean(dirty), busy, toast, overview, nowMs, loadStates };
      const platforms = defs.map((def) => buildSameAccountPlatform(def, ctx));
      const currentDef = defs.find((item) => item.id === selectedId) || defs[0];
      const current = platforms.find((item) => item.id === currentDef.id) || platforms[0];

      const onTabKeyDown = (event) => {
        const key = event?.key;
        const idx = platforms.findIndex((item) => item.id === selectedId);
        let next = null;
        if (key === "ArrowRight" || key === "ArrowDown") next = (idx + 1) % platforms.length;
        else if (key === "ArrowLeft" || key === "ArrowUp") next = (idx - 1 + platforms.length) % platforms.length;
        else if (key === "Home") next = 0;
        else if (key === "End") next = platforms.length - 1;
        if (next == null) return;
        event.preventDefault?.();
        const id = platforms[next].id;
        setSelectedId(id);
        try { const el = typeof document !== "undefined" ? document.getElementById(`same-platform-tab-${id}`) : null; el?.focus?.(); } catch {}
      };

      // 三态：running 仍是“端口可达且状态正常”（旧语义）；进程在但控制台连不上时 alive 为真。
      const liveBridge = bridgeLive && bridgeLive.value && typeof bridgeLive.value === "object" ? bridgeLive.value : null;
      const bridge = liveBridge || overview?.bridge || {};
      const bridgeRunning = bridge.running === true;
      const bridgeAlive = bridge.alive === true;
      const bridgeState = bridgeRunning ? "running" : (bridgeAlive ? "unreachable" : "down");
      const bridgeHint = bridgeState === "running"
        ? "已保存；下次保存并生效会重启桥接"
        : bridgeState === "unreachable"
          ? "已保存；桥接进程在，但控制台连不上（检查端口/token）"
          : "已保存；桥接未连接，保存只写配置不启动它";
      const dirtyBridgeNote = bridgeState === "running"
        ? ""
        : (bridgeState === "unreachable"
          ? "（桥接进程在，但控制台连不上，保存只写配置）"
          : "（桥接未连接，保存只写配置）");
      const saveHint = dirty
        ? `有未保存改动 · 请用下方消息台的保存按钮提交${dirtyBridgeNote}`
        : bridgeHint;

      return h("div", { className: "qbw-same-account qbw-same-page", "data-same-page": "1" },
        h("div", { className: "qbw-same-lead" },
          h("b", null, "先选平台，再看它这一份"),
          h("span", { className: "qbw-hint" }, "每个平台只显示自己的状态与参数。参数默认全部展开、卡片内滚动；改完统一用下方消息台保存。")),
        h("div", { className: "qbw-same-platforms", role: "tablist", "aria-label": "同类保护平台", onKeyDown: onTabKeyDown },
          ...platforms.map((p) => h("button", {
            key: p.id, type: "button", role: "tab",
            id: `same-platform-tab-${p.id}`, "aria-selected": p.id === current.id ? "true" : "false",
            "aria-controls": `same-platform-panel-${p.id}`,
            tabIndex: p.id === current.id ? 0 : -1,
            "data-platform": p.id, "data-status": p.status,
            className: `qbw-same-platform${p.id === current.id ? " is-selected" : ""}${p.tone ? ` ${p.tone}` : ""}`,
            onClick: () => setSelectedId(p.id),
          },
            h("span", { className: "qbw-same-platform-top" },
              h("span", { className: "qbw-same-platform-name" }, p.label),
              h("span", { className: `qbw-badge ${p.tone}`.trim(), "data-platform-status": p.status }, p.statusText)),
            h("span", { className: "qbw-same-platform-meta" }, `今日 ${p.todayCount == null ? "—" : `${p.todayCount} 次`}`),
            h("span", { className: "qbw-same-platform-sub", title: p.lastSummary }, p.readFailed ? "状态读取失败，点开看原因" : p.lastSummary)))),

        h("section", {
          className: "qbw-card qbw-same-card",
          role: "tabpanel", id: `same-platform-panel-${current.id}`,
          "aria-labelledby": `same-platform-tab-${current.id}`,
          "data-same-platform-card": current.id, "data-status": current.status,
        },
          h("div", { className: "qbw-same-card-head" },
            h("div", { className: "qbw-same-card-title" },
              h("h4", null, `${current.label} 同类保护`,
                h("span", { className: `qbw-badge ${current.tone}`.trim(), "data-same-status": current.status }, current.statusText)),
              h("span", { className: "qbw-hint" }, current.id === "wechat"
                ? "只限微信群内自动参与；默认关闭，明确找 ta 的照常。"
                : (current.id === "qq" ? "只影响 QQ 群聊自动参与；私聊 / 管理员不受影响。" : "只拦 ta 自己决定的发言；下一轮醒来生效。"))),
            h("div", { className: "qbw-same-card-actions" },
              h("span", { className: "qbw-same-save-state", "data-same-save-state": dirty ? "dirty" : "clean", "data-same-bridge-state": bridgeState }, saveHint),
              h(Btn, {
                kind: "qbw-btn2", onClick: () => { void loadOne(current.id, true); },
                disabled: current.loading || busy === "save",
                title: `只重新读取 ${current.label} 的运行状态，不改参数草稿`,
                "data-same-refresh": current.id,
              }, current.loading ? "刷新中…" : "刷新状态"))),

          h("div", { className: "qbw-same-card-body", role: "region", tabIndex: 0, "aria-label": `${current.label} 同类保护状态与参数` },
            current.readFailed
              ? h(ErrorBar, {
                message: `${current.label} 同类保护状态读取失败`,
                hint: `${current.error}。点右上「刷新状态」重试；参数仍可编辑，保存走现有配置保存。`,
                onRetry: () => { void loadOne(current.id, true); },
              })
              : null,
            h("div", { className: "qbw-same-kpis" },
              h("div", { className: "qbw-same-kpi", "data-kpi": "enabled" }, h("span", null, "开关状态"), h("b", null, current.statusText)),
              h("div", { className: "qbw-same-kpi", "data-kpi": "today" }, h("span", null, "今日触发"), h("b", null, current.todayText)),
              h("div", { className: "qbw-same-kpi", "data-kpi": "count" }, h("span", null, "记录条数"), h("b", null, current.countText)),
              h("div", { className: "qbw-same-kpi", "data-kpi": "cooldown" }, h("span", null, "冷却 / 保护"), h("b", null, current.cooldown.text))),
            h("div", { className: "qbw-same-last", "data-same-last": "1" },
              h("span", { className: "qbw-hint" }, "最近一次"), h("span", null, current.lastText)),
            current.extra ? h("div", { className: "qbw-hint qbw-same-extra" }, current.extra) : null,
            h("div", { className: "qbw-same-param-title" },
              h("b", null, `${current.label} 参数`),
              h("span", { className: "qbw-hint" }, "默认全部展开；改值即进入草稿，保存入口是下方消息台。")),
            h("div", { className: "qbw-same-params", "data-same-params": current.id },
              h(FieldGroups, {
                groups: current.parameterFields,
                cfg: current.cfgSource.cfg,
                set: current.cfgSource.set,
                readOnly: (f) => f.readOnly === true,
                categories: [{ title: "设置", members: null }],
                openAll: true,
              })),
            h("div", { className: "qbw-hint qbw-same-param-foot" }, current.savedNote))),

        h("div", { className: "qbw-same-recent", "data-same-recent": current.id },
          h("div", { className: "qbw-category-title" }, `最近触发 · ${current.label}（最多 10 行）`),
          h(ScrollBox, { className: "qbw-same-scroll", maxHeight: 124, count: current.recentRows.length, unit: "行" },
            h(SameAccountTable, { rows: current.recentRows, platformLabel: current.label }))),

        h("div", { className: "qbw-same-details" },
          typeof current.detail === "function" ? current.detail({ busy, toast, overview }) : null));
    }
