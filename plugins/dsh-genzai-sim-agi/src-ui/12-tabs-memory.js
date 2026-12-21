/* ============================================================================
 * 12-tabs-memory —— 记忆 / 诊断（P76-S8：旧扩展页已退场）（左体检，右待处理→日志→路径；日志 20 秒自动刷新）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    // 角色之家 V2：记忆页只保留四层记忆；旧 MemoryTab / 旧同步 UI 已移除。
    function MemoryTab(props) {
      return h(MemoryV2Panel, props);
    }

    // 旧记忆页已退役；MemoryTab 现在只包 MemoryV2Panel。

    // P76-S8：旧扩展页随旧扩展系统退场；不留隐藏占位页。

    // P29-R4：旧参数页已移到 16e-params.js；这里不再保留独立页/旧目录。

    // ── 诊断 ────────────────────────────────────────────────────────────────
    /** 诊断页的折叠卡。P64-R3：不再自造折叠（原来是一套 qbw-diag-fold 实现），
     *  统一委托给 `CollapsibleCard`——它已有卡头 actions 槽、localStorage 记忆、
     *  `data-collapsed` 供截图/门禁定位。这里只保留旧调用点的参数名（title/badge/hint/defaultOpen）。 */
    function DiagFold({ title, badge, hint, hintLabel, actions, defaultOpen = false, children }) {
      return h(CollapsibleCard, {
        id: `diag-${title}`,
        title,
        help: hint || "",
        count: badge || null,
        actions,
        defaultCollapsed: !defaultOpen,
        className: "qbw-diag-card",
      }, children);
    }

    function QueueCard({ bridge, telemetry, defaultOpen = false }) {
      const queues = bridge?.queues;
      const promptRows = Array.isArray(queues?.prompt) ? queues.prompt : [];
      const retryRows = Array.isArray(queues?.retry) ? queues.retry : [];
      const rows = [
        ...promptRows.map((row) => ({ ...row, kind: "prompt" })),
        ...retryRows.map((row) => ({ ...row, kind: "retry" })),
      ];
      const outbox = queues?.outbox ?? {};
      const last = Array.isArray(telemetry?.recent) ? telemetry.recent[0] : null;
      const age = (ms) => {
        const value = Number(ms) || 0;
        return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
      };
      const rowNodes = rows.map((row) => h("div", { className: "qbw-item", key: `${row.kind}:${row.key}` },
        h("div", { className: "qbw-label" }, `${row.kind} · ${row.key}`,
          h("span", { className: "qbw-badge " + (row.running ? "warn" : "") }, row.running ? "running" : "queued")),
        h("div", { className: "qbw-hint" }, `深度 ${row.depth} · 最老 ${age(row.oldestAgeMs)}`)));
      return h(DiagFold, {
        title: "队列 / 延迟",
        badge: `${rows.length} 个队列`,
        hint: "桥接 /api/status 的只读快照：prompt 队列（每个 QQ 会话串行投递）、补投队列、pending wake、outbox。oldest = 最老一条等了多久；不是累计耗时。",
        defaultOpen,
      },
        rows.length ? h("div", { className: "qbw-diag-scroll" }, rowNodes)
          : h(EmptyState, {
            title: "还没有积压",
            when: queues ? "有消息排队时这里才出现；空闲时一直是空的" : "桥接启动后才有队列快照",
            action: queues ? "" : "下一步：到「QQ」页启动桥接，再回来刷新",
          }),
        h("div", { className: "qbw-hint" },
          `pending wake ${Number(queues?.pendingWakeKeys) || 0} · outbox ${Number(outbox.count) || 0}${outbox.flushing ? "（补发中）" : ""}`),
        last
          ? h("div", { className: "qbw-hint" }, `最近一次回合：${age(last.durationMs)} · 工具 ${last.toolCalls ?? 0} 次 · 轮数 ${last.turns ?? 0}`)
          : null);
    }

    // P36-R4：诊断结果模块级缓存 20 秒；再进页面先出旧数据，后台再补一次。
    let diagMemory = { at: 0, data: null };
    const DIAG_TTL_MS = 20_000;

    function DiagnosticsTab({ busy, setBusy, toast, reload, goTab }) {
      const [diag, setDiag] = useState(null);
      const [logs, setLogs] = useState(null);
      const [logErr, setLogErr] = useState("");
      const [logTab, setLogTab] = useState("plugin");
      const [logAuto, setLogAuto] = useState(true);
      const [logAt, setLogAt] = useState("");
      const [gateData, setGateData] = useState(null);
      const [gateErr, setGateErr] = useState("");
      const [logBusy, setLogBusy] = useState(false);
      const [logFlash, setLogFlash] = useState(false);
      const [logPulse, setLogPulse] = useState(0);
      const [logStick, setLogStick] = useState(true);
      const logFetching = useRef(false);
      const logRef = useRef(null);
      const logStickRef = useRef(true);
      const logPrevRef = useRef({ height: 0, top: 0 });
      const [err, setErr] = useState("");
      const [backups, setBackups] = useState([]);
      const [diagAt, setDiagAt] = useState("");
      const [flow, setFlow] = useState(null);   // 一键安装：页面内弹窗（不依赖原生 confirm/prompt）
      const toastRef = useRef(toast);
      useEffect(() => { toastRef.current = toast; }, [toast]);

      const load = useCallback(async (force = false) => {
        const cached = diagMemory.data && Date.now() - diagMemory.at < DIAG_TTL_MS;
        if (!force && cached) { setDiag(diagMemory.data); setErr(""); }
        try {
          const r = await api(`/diagnostics${force ? "?refresh=1" : ""}`);
          diagMemory = { at: Date.now(), data: r };
          setDiag(r);
          setBackups(Array.isArray(r.backups) ? r.backups : []);
          try { setDiagAt(new Date(r.checkedAt || Date.now()).toLocaleTimeString("zh-CN", { hour12: false })); } catch {}
          setErr("");
        } catch (e) { setErr(e.message); }
      }, []);
      useEffect(() => { load(); }, [load]);

      // 日志卡直接放在体检旁边：进来就静默读一次，手动「刷新」时才显示忙碌与错误 toast。
      const loadLogs = useCallback(async (silent = false) => {
        if (logFetching.current) return;
        logFetching.current = true;
        setLogBusy(true);
        if (!silent) setBusy("logs");
        setLogErr("");
        try {
          const r = await api("/logs?lines=160");
          const el = logRef.current;
          if (el && !logStickRef.current) logPrevRef.current = { height: el.scrollHeight, top: el.scrollTop };
          setLogs(r);
          setLogPulse((n) => n + 1);
          try { setLogAt(new Date().toLocaleTimeString("zh-CN", { hour12: false })); } catch {}
        } catch (e) {
          const hint = e.hint ? `（${e.hint}）` : "";
          setLogErr(`${e.message}${hint}`);
          if (!silent) toastRef.current?.(`✗ ${e.message}`);
        } finally { logFetching.current = false; setLogBusy(false); if (!silent) setBusy(""); }
      }, []);
      useEffect(() => { void loadLogs(true); }, [loadLogs]);
      // 自动刷新：20 秒静默拉一次；页面在后台时跳过，切走会清掉定时器。
      useEffect(() => {
        if (!logAuto) return undefined;
        const t = setInterval(() => { if (!document.hidden) void loadLogs(true); }, 20_000);
        return () => clearInterval(t);
      }, [logAuto, loadLogs]);

      // 新日志在最上面：默认停在顶部；只有用户往下翻看旧日志时，自动刷新才不抢位置。
      const jumpToNewest = useCallback((smooth = false) => {
        logStickRef.current = true;
        setLogStick(true);
        const el = logRef.current;
        if (!el) return;
        try { el.scrollTo({ top: 0, behavior: smooth ? "smooth" : "auto" }); }
        catch { el.scrollTop = 0; }
      }, []);
      const onLogScroll = useCallback(() => {
        const el = logRef.current;
        if (!el) return;
        const atTop = el.scrollTop < 28;
        if (atTop !== logStickRef.current) {
          logStickRef.current = atTop;
          setLogStick(atTop);
        }
      }, []);
      // 追加新日志时：跟随就回顶部；用户正往下看旧日志则按高度差保持阅读位置。
      useEffect(() => {
        const el = logRef.current;
        if (!el) return;
        if (logStickRef.current) { el.scrollTop = 0; return; }
        const anchor = logPrevRef.current;
        if (!anchor.height) return;
        el.scrollTop = anchor.top + (el.scrollHeight - anchor.height);
        logPrevRef.current = { height: 0, top: 0 };
      }, [logs]);
      // 切换插件/桥接日志时回到最新（顶部）。
      useEffect(() => {
        logStickRef.current = true;
        setLogStick(true);
        const t = setTimeout(() => jumpToNewest(false), 0);
        return () => clearTimeout(t);
      }, [logTab, jumpToNewest]);
      // 每次取回日志都闪一下扫描线；请求很快时也不会看不见。
      useEffect(() => {
        if (!logPulse) return undefined;
        setLogFlash(true);
        const t = setTimeout(() => setLogFlash(false), 950);
        return () => clearTimeout(t);
      }, [logPulse]);

      // 上一轮放在「开关」页尾的闸门提醒，现在与体检并列；30 秒轮询，确认后立刻刷新。
      const loadGates = useCallback(async () => {
        try {
          setGateData(await api("/gate-events?limit=30&includeAcked=0"));
          setGateErr("");
        } catch (e) {
          setGateErr(`${e.message}${e.hint ? `（${e.hint}）` : ""}`);
        }
      }, []);
      useEffect(() => { void loadGates(); const t = setInterval(loadGates, 30_000); return () => clearInterval(t); }, [loadGates]);
      const ackGate = async (id) => {
        try {
          await api("/gate-events", { method: "POST", body: id ? { ids: [id] } : { all: true } });
          await loadGates();
        } catch (e) { toast(`✗ 确认失败：${e.message}`); }
      };
      // 「永久不再显示」：宿主 /limit-mute 会代理到桥接 /api/socialV2/limit-mute，
      // 写 state/limit-mutes.json 并确认同 code 的旧事件；桥接未运行时返回 502 + hint。
      const muteLimit = async (ev) => {
        try {
          const code = ev.reason?.code || ev.event;
          await api("/limit-mute", { method: "POST", body: { code, setting: ev.evidence?.setting || "" } });
          toast("✓ 以后不再显示这个限制提醒");
          await loadGates();
        } catch (e) { toast(`✗ ${e.message}`); }
      };
      const openInstall = async () => {
        setFlow({ phase: "scan", owner: "", selected: [], groups: [], snow: null, steps: [], error: "" });
        try {
          const scan = await api("/diagnostics", { method: "POST", body: { action: "install-scan" } });
          const groups = scan.groups ?? [];
          setFlow({
            phase: "form",
            snow: scan.snow ?? {},
            groups,
            selected: groups.map((g) => g.id),
            owner: scan.snow?.uin || "",
            steps: [],
            error: scan.error || "",
          });
        } catch (e) {
          setFlow({ phase: "error", steps: [], groups: [], selected: [], owner: "", snow: null,
            error: /未知 action/.test(String(e.message)) ? "后端还是旧版本：关掉 DSH 再开一次" : e.message });
        }
      };
      const startInstall = async () => {
        const chosen = flow?.selected ?? [];
        setFlow((f) => ({ ...f, phase: "running", steps: [] }));
        try {
          await api("/diagnostics", { method: "POST", body: {
            action: "install-run",
            ownerQQ: String(flow?.owner ?? "").trim(),
            groups: chosen,
          } });
          for (let i = 0; i < 120; i += 1) {
            await new Promise((r) => setTimeout(r, 2500));
            const d = await api("/diagnostics").catch(() => null);
            if (!d) continue;
            setDiag(d);
            setFlow((f) => (f ? { ...f, steps: d.install?.steps ?? [], phase: d.install?.running ? "running" : "done" } : f));
            if (!d.install?.running) break;
          }
          await reload();
        } catch (e) {
          setFlow((f) => (f ? { ...f, phase: "error", error: e.message } : f));
        }
      };
      const doctorFix = async () => {
        setBusy("doctor");
        try {
          const r = await api("/diagnostics", { method: "POST", body: { action: "doctor-fix" } });
          const changed = r.changed ?? [];
          toast(changed.length
            ? `✓ 已补齐：${changed.join("、")}${r.restartRequired ? "（重启 DSH 生效）" : ""}`
            : "✓ 没有需要补的");
          await load();
        } catch (e) {
          const msg = /未知 action/.test(String(e.message))
            ? "后端还是旧版本：关掉 DSH 再开一次，让插件加载新代码"
            : e.message;
          toast(`✗ ${msg}`);
        } finally { setBusy(""); }
      };
      const backupAll = async () => {
        setBusy("backup");
        try {
          const r = await api("/diagnostics", { method: "POST", body: { action: "backup" } });
          toast(`✓ 已备份 ${r.created?.length ?? 0} 个文件`);
          await load();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusy(""); }
      };
      const restore = async (name) => {
        if (!(await askConfirm({
          title: `用备份「${name}」覆盖当前文件？`,
          message: "会先自动备份当前文件。",
          confirmText: "覆盖",
          danger: true,
        }))) return;
        setBusy("restore");
        try {
          const r = await api("/diagnostics", { method: "POST", body: { action: "restore", name } });
          toast(`✓ 已恢复 ${r.target}`);
          await load();
          await reload();
        } catch (e) { toast(`✗ ${e.message}`); } finally { setBusy(""); }
      };

      // P77-S7：按 level 区分「通过 / 需自备（可选） / 建议 / 失败」，颜色来自 tone/level：
      //   optional、无法确认、启动中、已关闭都是中性灰；只有 level=fail 才是红；warn 只是黄提示，不拖红整体。
      const levelOf = (c) => c.level ?? (c.ok ? "ok" : "fail");
      const checkSummary = (diag?.checks ?? []).reduce((acc, c) => {
        const lv = levelOf(c);
        acc[lv] = (acc[lv] ?? 0) + 1;
        return acc;
      }, { ok: 0, optional: 0, warn: 0, fail: 0 });
      const diagCounts = diag?.counts && typeof diag.counts === "object"
        ? {
          ok: Number(diag.counts.ok) || 0, optional: Number(diag.counts.optional) || 0,
          warn: Number(diag.counts.warn) || 0, fail: Number(diag.counts.fail) || 0,
        }
        : checkSummary;
      // 兜底：旧后端没有 diag.ok 时也只按 level 算（fail 才不通过，warn/optional 不拖红）。
      const diagOk = typeof diag?.ok === "boolean" ? diag.ok : diagCounts.fail === 0;
      const groupOrder = Array.isArray(diag?.groups) && diag.groups.length
        ? diag.groups
        : ["基础环境", "主循环", "QQ", "微信", "B站", "工作", "画画", "平台 / 需自备", "安全与可选"];
      const checkDotTone = (c) => {
        const lv = levelOf(c);
        if (typeof c.tone === "string") return statusToneClass(c.tone); // good→ok；空/中性→""
        return lv === "ok" ? "ok" : lv === "warn" ? "warn" : lv === "fail" ? "bad" : "";
      };
      const checkRow = (c) => {
        const lv = levelOf(c);
        const icon = lv === "ok" ? "✓" : lv === "optional" ? "○" : lv === "warn" ? "⚠" : "✗";
        const dotTone = checkDotTone(c);
        return h("div", { className: "qbw-item", key: `${c.group || ""}:${c.name}`, "data-diag-item": c.name, "data-diag-level": lv, "data-diag-tone": dotTone || "neutral" },
          h("div", { style: { minWidth: 0 } },
            h("div", { className: "qbw-label" },
              h("span", { className: "qbw-dot " + dotTone }, h("i")),
              `${icon} ${c.name}`,
              lv === "optional" ? h("span", { className: "qbw-badge" }, "需自备 / 可选") : null),
            h("div", { className: "qbw-hint" }, c.detail ?? "")),
          c.fix ? h("div", { className: "qbw-hint", style: { maxWidth: "46%", textAlign: "right" } }, `下一步：${c.fix}`) : null);
      };
      const byGroup = new Map(groupOrder.map((g) => [g, []]));
      for (const c of diag?.checks ?? []) {
        const group = groupOrder.includes(c.group) ? c.group : groupOrder[0];
        if (!byGroup.has(group)) byGroup.set(group, []);
        byGroup.get(group).push(c);
      }
      const checkRows = groupOrder.map((group) => {
        const list = byGroup.get(group) ?? [];
        if (!list.length) return null;
        const bad = list.filter((c) => levelOf(c) === "fail").length;
        const warn = list.filter((c) => levelOf(c) === "warn").length;
        const optionalN = list.filter((c) => levelOf(c) === "optional").length;
        const okN = list.filter((c) => levelOf(c) === "ok").length;
        const badge = bad ? { text: `${bad} 项失败`, tone: "bad" }
          : warn ? { text: `${warn} 项建议`, tone: "warn" }
            : okN > 0 ? { text: "通过", tone: "ok" } : { text: "需自备 / 可选", tone: "" };
        return h("div", { className: "qbw-diag-group", key: group, "data-diag-group": group },
          h("div", { className: "qbw-diag-group-head" },
            h("h5", null, group),
            h("span", { className: "qbw-badge " + badge.tone }, badge.text),
            h("span", { className: "qbw-hint" }, `${list.length} 项${optionalN ? ` · 其中需自备/可选 ${optionalN} 项` : ""}`)),
          ...list.map(checkRow));
      }).filter(Boolean);
      const pathRows = Object.entries(diag?.paths ?? {}).map(([k, v]) => h("div", { className: "qbw-kv", key: k },
        h("span", null, k),
        h("span", null, String(v))));
      const telemetryRows = (diag?.telemetry?.recent ?? []).map((w) => h("div", { className: "qbw-item", key: w.wakeId },
        h("div", { style: { minWidth: 0 } },
          h("div", { className: "qbw-label" },
            fmtTime(new Date(w.ts).toISOString()),
            h("span", { className: "qbw-badge " + (w.noAction ? "warn" : "") }, w.noAction ? "no-action" : `${w.toolCalls} 次工具`)),
          h("div", { className: "qbw-hint" },
            `${w.key || "未知会话"} · ${w.reason || "唤醒"} · prompt ${w.promptChars} 字 · ${w.turns} 轮`)),
        h("div", { className: "qbw-hint", style: { whiteSpace: "nowrap" } }, `工具 ${w.toolCalls} · ${Math.round(Number(w.durationMs) || 0)}ms`)));
      const backupRows = backups.slice(0, 20).map((b) => h("div", { className: "qbw-item", key: b.name },
        h("div", null,
          h("div", { className: "qbw-label" }, b.name),
          h("div", { className: "qbw-hint" }, `${fmtBytes(b.bytes)} · ${fmtTime(new Date(b.mtime).toISOString())}`)),
        h(Btn, { kind: "qbw-btn2", onClick: () => restore(b.name), disabled: !!busy }, "恢复")));

      const actionBar = h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: 0, paddingTop: 0 } },
        h(Btn, {
          kind: "qbw-btn", onClick: openInstall, "data-install-repair": "1",
          title: "插件已运行后的基础环境修复入口：只补本机依赖/DSH 注册/配置/白名单并按需启动桥接；不下载 GENZAI 本体，不安装 SnowLuma、模型或权重；首次从零安装请用发布包 dist/installer/install.bat",
        }, "新手安装（基础环境）"),
        h(Btn, { kind: "qbw-btn2", onClick: doctorFix, disabled: !!busy, title: "只补基础项里缺的配置/令牌（生成统一配置、控制台令牌等），不覆盖已有配置/密钥" }, busy === "doctor" ? "配置中…" : "只补基础项"),
        h(Btn, { kind: "qbw-btn2", onClick: () => load(true), disabled: !!busy, title: "重新读一遍全部体检项" }, "重新体检"),
        h(Btn, { kind: "qbw-btn2", onClick: backupAll, disabled: !!busy, title: "把配置文件复制到备份目录；恢复在本页「备份」折叠卡里" }, "备份全部配置"));

      const installRows = (diag?.install?.steps ?? []).map((x) => h("div", { className: "qbw-kv", key: x.key + x.at },
        h("span", null, `${x.status === "ok" ? "✓" : x.status === "fail" ? "✗" : "⏳"} ${x.name}`),
        h("span", null, x.detail ?? "")));
      const installCard = (diag?.install?.steps ?? []).length
        ? h("div", { className: "qbw-card" },
            h("h4", null, "一键安装进度 ", h("span", { className: "qbw-badge " + (diag.install.running ? "" : "ok") }, diag.install.running ? "进行中" : "已结束")),
            installRows)
        : null;

      // P77-S7：看护事件按当前适用性过滤（服务端对 gate='health' 附 applicable）：
      // 已停用/未启用子系统的历史未确认 probe-down / wake-suspended 不再进「需要你处理」。
      const gateEvents = (gateData?.events ?? []).filter((ev) => !(ev && ev.gate === "health" && ev.applicable === false));
      // 限额/超时事件单独进 LimitReportCard：那里有「去改设置 / 永久不再显示」，
      // 通用「需要你处理」只留其它闸门，避免同一条提醒出现两次。
      const limitEvents = gateEvents.filter((ev) => ev.gate === "limit" || ev.evidence?.setting);
      const otherGateEvents = gateEvents.filter((ev) => !(ev.gate === "limit" || ev.evidence?.setting));
      // P64-R11-fix2：操作并进提醒自己的说明行（不是右侧独立一列），这样只有一个按钮
      // （非 turn-guard 事件）时也不会出现「一行只有一个按钮」。
      const gateRows = otherGateEvents.slice(0, 6).map((ev) => h("div", { key: ev.id, className: "qbw-item" },
        h("div", { className: "qbw-gate-main", style: { minWidth: 0 } },
          h("div", { className: "qbw-label" }, ev.reason?.message || ev.event || "提醒",
            h("span", { className: "qbw-badge " + (ev.level === "L3" ? "" : "warn") }, ev.level ?? "L1")),
          h("div", { className: "qbw-gate-line" },
            h("span", { className: "qbw-hint" }, ev.recommendation || ev.impact || ""),
            h("div", { className: "qbw-gate-ops" },
              ev.gate === "turn-guard"
                ? h(Btn, { kind: "qbw-btn3", onClick: () => goTab?.("about", { openParams: true, query: "单轮工具步数" }), title: "到「更新与关于 → 高级参数」搜索「单轮工具步数」" }, "去改设置")
                : null,
              h(Btn, { kind: "qbw-btn3", onClick: () => ackGate(ev.id) }, "知道了"))),
          (() => {
            const metaText = [ev.subject?.key ? `会话 ${ev.subject.key}` : "", ev.evidence?.tool ? `工具 ${ev.evidence.tool}` : "", ev.evidence?.fingerprint ? `特征 ${String(ev.evidence.fingerprint).slice(0, 24)}` : "", ev.evidence?.path ? `设置：${ev.evidence.path}` : ""].filter(Boolean).join(" · ");
            return metaText ? h("div", { className: "qbw-hint" }, metaText) : null;
          })())));
      const logText = logTab === "plugin" ? logs?.plugin : logs?.bridge;

      const checkCard = h("div", { className: "qbw-card qbw-diag-card" },
        h("div", { className: "qbw-diag-head" },
          h("h4", null, "体检 ",
            h("span", { className: "qbw-badge " + (diagOk ? "ok" : "bad"), "data-diag-overall": diag?.overall || (diagOk ? "ok" : "fail") }, diagOk ? "通过（无失败）" : `${diagCounts.fail} 项必须项失败`),
            h(HoverHint, {
              label: "体检说明",
              text: "按实际看：基础环境（安装/注册/配置/预设/角色）、六个子系统（主循环/QQ/微信/B站/工作/画画，各自按开关与真实运行态判断：关闭=中性，启用未跑=黄提示，真实失败才红）、平台 / 需自备（登录、模型、语音、ffmpeg、ComfyUI 等外部能力，未配置只是可选、不计失败）、安全与可选（ACL/明文令牌/隐私策略）。红色 = 必须项真的失败；黄色 = 建议处理（不拖红整体）；灰色 = 已关闭/启动中/待任务/无法确认/需自备。子系统项只体检，不自动修。",
            }),
            diagAt ? h("span", { className: "qbw-hint", title: "诊断结果缓存 20 秒；点「重新体检」强制刷新" }, `上次体检 ${diagAt}`) : null),
          // P64-R3：体检没通过时，落点就在卡头——不用再回上面找「重新体检」。
          !diagOk ? h("div", { className: "qbw-diag-head-ops" },
            h(Btn, { kind: "qbw-btn2", onClick: () => load(true), disabled: !!busy, title: "重新读一遍全部体检项" }, "重新体检")) : null),
        checkRows.length
          ? h("div", null,
            h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-1)" } },
              "「新手安装（基础环境）」是插件已运行后的修复入口：只补本机依赖、DSH 注册、配置/令牌、主人/群白名单，并按需启动桥接；不下载 GENZAI 本体，不安装 SnowLuma、模型或权重，也不会打开/关闭子系统。首次从零安装请用发布包 dist/installer/install.bat（见 README「安装」）；子系统项只体检、不自动修。"),
            ...checkRows)
          : h(EmptyState, {
            title: "还没有体检项",
            when: "点右上角「重新体检」读一次；读不到多半是插件刚加载或后端还是旧版本",
            action: "下一步：关掉 DSH 再开一次，让插件加载新代码",
          }));

      const telemetryCard = h(DiagFold, {
        title: "最近唤醒",
        badge: `${diag?.telemetry?.count ?? 0} 条`,
        hint: "从 state/context-telemetry-plugin.jsonl 只读最近 20 次唤醒：prompt 字数、工具调用数、轮数、耗时。no-action = 这轮没有调工具；不代表出错，但值得观察。",
        defaultOpen: false,
      },
        telemetryRows.length ? telemetryRows : h("div", { className: "qbw-hint" }, "还没有遥测记录；QQ 唤醒一次后刷新。"));

      const queueCard = h(QueueCard, { bridge: diag?.bridge, telemetry: diag?.telemetry });


      // 后端按“旧 → 新”返回；页面要求顶部最新，所以展示和复制都反序。
      const logLines = logs && logText
        ? String(logText).replace(/\r/g, "").replace(/\n+$/, "").split("\n").reverse()
        : [];
      const renderLogLine = (line, i) => {
        const m = /^(\[[^\]]{1,60}\]|\d{4}-\d{2}-\d{2}[T ][0-9:.+-]+Z?)\s*/.exec(line);
        const rest = m ? line.slice(m[1].length) : line;
        const tone = /(error|fail(?:ed)?|exception|traceback|✗|失败|错误)/i.test(line)
          ? "bad"
          : /(warn(?:ing)?|⚠|超时|timeout)/i.test(line)
            ? "warn"
            : /(✓|success|ok\b|完成)/i.test(line)
              ? "ok"
              : "";
        return h("div", { className: "qbw-log-line " + tone, key: i },
          // 顶部最新一行拿到最大编号，底部最早一行是 001；读日志时顺序直觉不变。
          h("span", { className: "qbw-log-no" }, String(logLines.length - i).padStart(3, "0")),
          h("span", { className: "qbw-log-text" },
            m ? h("span", { className: "qbw-log-time" }, m[1]) : null,
            rest || " "));
      };
      const copyLogs = async () => {
        try {
          await navigator.clipboard.writeText(logLines.length ? logLines.join("\n") : String(logText ?? ""));
          toast("✓ 已复制当前日志");
        } catch (e) { toast(`✗ 复制失败：${e.message}`); }
      };
      const logCard = h("div", { className: "qbw-card qbw-diag-card qbw-diag-log-card" },
        h("div", { className: "qbw-diag-head qbw-log-head" },
          h("h4", null, "日志",
            h("span", { className: "qbw-badge " + (logAuto ? "ok" : "") }, logAuto ? "LIVE" : "PAUSED"),
            h(HoverHint, {
              label: "日志说明",
              text: "插件日志 = 宿主侧的配置/启停/接口错误；桥接日志 = QQ 收发、唤醒和 B站 定时任务。顶部是最新一行；往下翻看旧日志时，自动刷新不会抢位置。",
            })),
          h("div", { className: "qbw-actions qbw-actions-inline" },
            h("div", { className: "qbw-seg" },
              h("button", { type: "button", className: logTab === "plugin" ? "on" : "", onClick: () => setLogTab("plugin") }, "插件"),
              h("button", { type: "button", className: logTab === "bridge" ? "on" : "", onClick: () => setLogTab("bridge") }, "桥接")),
            h("label", {
              className: "qbw-live-toggle",
              title: "每 20 秒静默刷新；关掉后只在点「刷新」时更新",
            },
              h("input", { type: "checkbox", checked: logAuto, onChange: (e) => setLogAuto(e.target.checked) }),
              h("span", { className: "qbw-live-dot " + (logAuto ? "on" : "") }),
              "自动刷新"),
            logAt ? h("span", { className: "qbw-log-updated" }, `${logAt} 更新`) : null,
            !logStick ? h(Btn, { kind: "qbw-btn2", onClick: () => jumpToNewest(true), title: "回到最新一行（顶部）" }, "最新") : null,
            h(Btn, { kind: "qbw-btn2", onClick: copyLogs, title: "复制当前日志到剪贴板" }, "复制"),
            h(Btn, { kind: "qbw-btn2", onClick: () => { jumpToNewest(false); void loadLogs(); }, disabled: !!busy, title: "重新读取最近 160 行并回到最新（顶部）" }, logBusy ? "读取中…" : "刷新"))),
        h("div", { className: "qbw-log-meta" },
          h("span", null, `${logLines.length} 行 · 最近 160 行`),
          h("span", { className: "qbw-log-meta-sep" }, "·"),
          h("span", null, logStick ? "已跟随最新" : "已暂停跟随"),
          logErr ? h("span", { className: "qbw-log-meta-err" }, logErr) : null),
        h("div", { className: "qbw-log-shell" + (logBusy || logFlash ? " is-refreshing" : "") },
          h("div", { className: "qbw-log-scan", "aria-hidden": "true" }),
          h("div", {
            className: "qbw-log-panel",
            ref: logRef,
            onScroll: onLogScroll,
            role: "log",
            "aria-live": logAuto ? "polite" : "off",
            "aria-label": logTab === "plugin" ? "插件日志" : "桥接日志",
          },
            logs
              ? (logText ? logLines.map(renderLogLine) : h("div", { className: "qbw-log-empty" }, "（空）"))
              : h("div", { className: "qbw-log-empty" }, "读取中…"))));

      const gateCard = h(DiagFold, {
        title: "需要你处理",
        badge: otherGateEvents.length ? String(otherGateEvents.length) : "",
        hint: "闸门与限制提醒（额度、权限、敏感工具等）。列表最多显示最近 6 条；逐条确认后不再出现，全部确认会清空当前列表。",
        defaultOpen: true,
        actions: gateErr
          ? h(Btn, { kind: "qbw-btn3", onClick: loadGates }, "重试")
          : gateEvents.length
            ? h(Btn, { kind: "qbw-btn3", onClick: () => ackGate(), disabled: !!busy }, "全部确认")
            : null,
      },
        gateErr ? h("div", { className: "qbw-err" }, gateErr)
          : otherGateEvents.length ? gateRows : h("div", { className: "qbw-hint" }, limitEvents.length ? "✓ 没有其它需要处理的提醒。" : "✓ 没有需要处理的提醒。"));

      const pathCard = h(DiagFold, {
        title: "路径",
        hint: "插件实际读写的文件位置；排障/备份时按这里找。$DSH_HOME 指 DSH 的用户目录。",
        defaultOpen: false,
      },
        pathRows.length ? h("div", { className: "qbw-diag-scroll" }, pathRows)
          : h(EmptyState, {
            title: "还没有路径信息",
            when: "体检读到插件与数据目录后自动出现",
            action: "下一步：点上方「重新体检」",
          }));

      const backupCard = h(DiagFold, {
        title: `备份（${backups.length}）`,
        hint: "写文件前自动生成；需要回滚时展开，点某一项的「恢复」会先自动备份当前文件。",
        defaultOpen: false,
      },
        backupRows.length ? backupRows : h("div", { className: "qbw-hint" }, "还没有备份；点上方「备份全部配置」生成一份。"));

      const cards = diag ? h("div", null,
        h("div", { className: "qbw-status-grid", "data-diag-summary": "1" },
          h(StatusCard, {
            title: "必须项", value: diagCounts.fail ? `${diagCounts.fail} 项失败` : "全部通过",
            sub: "只有这里变红才代表真的失败，需要处理", tone: diagCounts.fail ? "bad" : "good",
          }),
          h(StatusCard, {
            title: "建议处理", value: `${diagCounts.warn} 项`,
            sub: "黄色提示；不拖红整体结论，可择机处理", tone: diagCounts.warn ? "warn" : "good",
          }),
          h(StatusCard, {
            title: "需自备 / 可选", value: `${diagCounts.optional} 项`,
            sub: "未配置（可选）或需自备；不计失败，想用对应能力时再补", tone: "",
          }),
          h(StatusCard, {
            title: "通过", value: `${diagCounts.ok} 项`,
            sub: "已确认正常；已关闭的子系统按中性计入这一档", tone: diagCounts.ok ? "good" : "",
          })),
        h("div", { className: "qbw-diag-grid qbw-diag-grid-focus" },
          h("div", { className: "qbw-diag-col qbw-diag-col-left" }, checkCard),
          h("div", { className: "qbw-diag-col qbw-diag-col-right" },
            gateCard,
            logCard,
            backupCard,
            telemetryCard,
            queueCard,
            pathCard)),
        installCard ? h("div", { style: { marginTop: "var(--qbw-space-2)" } }, installCard) : null) : null;

      // P64-R3：安装弹窗复用站内 `.qbw-modal-backdrop` / `.qbw-modal`（与其它弹层同一套遮罩/深浅色），
      // 不再自写 rgba 遮罩和卡片样式。
      // maxWidth 620px / maxHeight 80vh 是弹窗结构尺寸（保持现有弹层高度口径），不是间距/字号。
      const installModal = flow ? h("div", {
        className: "qbw-modal-backdrop",
        "data-install-modal": "1",
        onClick: (e) => { if (e.target === e.currentTarget && flow.phase !== "running") setFlow(null); },
      },
        h("div", { className: "qbw-modal", style: { maxWidth: "620px", maxHeight: "80vh", overflowY: "auto" } },
          h("h3", null, flow.phase === "done" ? "基础环境补齐流程结束" : flow.phase === "error" ? "基础环境补齐中断" : "基础环境修复（新手安装）"),
          h("div", { className: "qbw-hint", "data-install-honesty": "1", style: { marginBottom: "var(--qbw-space-2)" } },
            "这是插件已经运行起来之后的「修复入口」：只补本机依赖、DSH 注册、配置/令牌、主人/群白名单，并按需启动桥接。它不是从零安装器：不下载 GENZAI 本体，不下载/安装 SnowLuma、模型、权重或平台；不会清空或覆盖已有 data/config/密钥，也不会改动 DSH 里与本插件无关的设置（注册只更新本插件条目并先备份）。首次从零安装请用发布包里的 dist/installer/install.bat（见 README「安装」）。"),

          flow.phase === "scan" ? h("div", { className: "qbw-hint" }, "正在只读探测本机 SnowLuma（端口 / token / 群列表；不安装 SnowLuma）…") : null,
          flow.phase === "error" ? h("div", null,
            h("div", { className: "qbw-err" }, flow.error || "未知错误"),
            h("div", { className: "qbw-hint", title: "SnowLuma 需自行安装并启动扫码登录；之后可到「QQ → 详细设置」点自动发现。", style: { marginTop: "var(--qbw-space-2)" } }, "常见原因：DSH 里跑的还是旧版本（重启 DSH 加载新代码），或 SnowLuma 未启动（本流程不安装它）。")) : null,

          flow.phase === "form" ? h("div", null,
            h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
              flow.snow?.online
                ? `已发现本机 SnowLuma：${flow.snow.nickname || ""}（${flow.snow.uin || "?"}）；下一步只把发现的连接写入配置（需自备，不随包分发）`
                : `没连上本机 SnowLuma：${flow.error || "未启动"}。不影响继续补齐其它项；它是第三方运行时，请自行安装并启动扫码登录，之后到「QQ → 详细设置」点自动发现。`),
            h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0" } },
              "点「开始补齐」后会依次：① 在本机运行 npm install 补依赖（需要本机有 Node/npm，可能需要联网；注册 DSH 时也可能用 pnpm 物化依赖）；② 注册到 DSH（预设/MCP/插件，只更新本插件条目并先备份）；③ 只补缺失的配置骨架/控制台令牌；④ 只读发现 SnowLuma（不安装）；⑤ 追加主人 QQ 与你勾选的群白名单（保留已有名单）；⑥ 只读检查本机可选语音包/桌宠（不下载）；⑦ 桥接没在跑时按需启动 QQ 桥接（不启动/不安装 SnowLuma）。不会打开或关闭子系统。"),
            h("div", { className: "qbw-group" }, "主人 QQ（你的号，不是机器人号）"),
            h("input", { className: "qbw-input", value: flow.owner, onChange: (e) => setFlow({ ...flow, owner: e.target.value }), style: { width: "100%" } }),
            h("div", { className: "qbw-group", style: { marginTop: "var(--qbw-space-2)" } }, `把哪些群追加进白名单（本机 SnowLuma 里发现 ${flow.groups.length} 个）`),
            flow.groups.length === 0
              ? h("div", { className: "qbw-hint" }, "没发现可选群（角色还没进群或 SnowLuma 未启动）。已有白名单保持不变，之后可在「QQ」页的白名单卡里加群号。")
              : h("div", null, flow.groups.map((g) => h("label", { key: g.id, style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", padding: "var(--qbw-space-1) 0" } },
                  h("input", { type: "checkbox", checked: flow.selected.includes(g.id), onChange: (e) => setFlow({
                    ...flow,
                    selected: e.target.checked ? [...flow.selected, g.id] : flow.selected.filter((x) => x !== g.id),
                  }) }),
                  h("span", null, `${g.name}（${g.id}）`)))),
            h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "不会自动放行：只有你勾选的群会被追加进白名单；已有群和私聊白名单保留，不覆盖已有配置/密钥。")) : null,

          flow.phase === "running" || flow.phase === "done" ? h("div", null,
            (() => {
              const steps = flow.steps ?? [];
              const finished = (x) => x.status === "ok" || x.status === "fail" || x.status === "skipped";
              const done = steps.filter(finished).length;
              const pct = steps.length ? Math.round((done / steps.length) * 100) : 0;
              const cur = steps.find((x) => !finished(x));
              return h(ProgressBar, {
                pct,
                phase: flow.phase === "done" ? "流程结束" : `第 ${Math.min(done + 1, steps.length || 1)}/${steps.length || "?"} 步：${cur?.name ?? "准备中"}`,
                indeterminate: flow.phase === "running" && !cur,
              });
            })(),
            (flow.steps ?? []).map((x) => h("div", { className: "qbw-kv", key: x.key + x.at, "data-install-step": x.key, "data-install-status": x.status },
              h("span", null, `${x.status === "ok" ? "✓" : x.status === "fail" ? "✗" : x.status === "skipped" ? "○" : "⏳"} ${x.name}`),
              h("span", null, x.detail ?? ""))),
            flow.phase === "running" ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "补齐中，请别关这个窗口…") : null,
            flow.phase === "done" ? h("div", { className: "qbw-hint", title: "标 ○ 的是跳过（例如本机没开 SnowLuma，不是失败）；刚注册过 DSH 组件需要完全重启 DSH 才生效。", style: { marginTop: "var(--qbw-space-2)" } }, "补齐流程已结束：✗ 需你处理；○ 是跳过（如本机没开 SnowLuma，不是失败）。") : null) : null,

          h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
            flow.phase === "form" ? h(Btn, { kind: "qbw-btn", onClick: startInstall }, "开始补齐") : null,
            flow.phase === "form" ? h(Btn, { kind: "qbw-btn2", onClick: () => setFlow(null) }, "取消") : null,
            flow.phase === "done" || flow.phase === "error" ? h(Btn, { kind: "qbw-btn", onClick: () => setFlow(null) }, "关闭") : null))) : null;

      return h("div", null,
        h(LimitReportCard, { events: limitEvents, goTab, onAck: ackGate, onMute: muteLimit }),
        actionBar,
        cards,
        installModal,
        err ? h("div", { className: "qbw-err" }, err) : null);
    }
    // ── 角色人格（角色包 + 人格卡 + 记忆卡 + 存档）──────────────────────────
    // 数据层在 src/character-persona.js：每个角色一个目录包，切换时整套人格/记忆/行为账本
    // 一起换；这里只做管理界面，不直接改 memory-card.json。
