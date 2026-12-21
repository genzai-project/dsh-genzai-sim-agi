/* ============================================================================
 * 16-security —— 安全与隐私：回答“本体有没有被改、有没有被攻击的迹象”。
 *
 * 数据来源：GET /api/security（宿主 lib/security.js）+ /privacy/data + /data-home。
 * 四条硬约束（改这里之前先读）：
 *   1. 后端不返回值，前端也不许猜值：只显示“已配置 / 未配置”“命中 N 处”。
 *   2. 每个检查项都必须有“下一步”：按钮或一句可执行建议。
 *   3. 红色只用于真的漏了（外网可达 / 权限过宽 / 日志命中）；没配密钥是中性。
 *   4. “无法判断”显示中性灰，不显示成“安全”。
 * ========================================================================== */
    // P77-S4：四张固定高度卡片（检查与风险 / 留下的记录 / 我的数据 / 高级工具）。
    // 全部默认展开、不可折叠；卡头固定不滚，卡身独立纵向滚动，内容再长也不把页面撑高。
    // 高度由 CSS 变量 --qbw-sec-card-h 统一给（grid 子项不写 height:100%，避免叠行）。
    function SecSection({ id, title, badge, badgeTone = "", hint, actions, children }) {
      return h("section", {
        className: "qbw-card qbw-sec-card",
        "data-sec-card": id,
        "aria-labelledby": `sec-card-title-${id}`,
      },
        h("div", { className: "qbw-sec-card-head" },
          h("div", { className: "qbw-sec-card-title" },
            h("h4", { id: `sec-card-title-${id}` }, title),
            badge ? h("span", { className: `qbw-badge ${badgeTone}`.trim() }, badge) : null,
            hint ? h(HoverHint, { label: `${title}说明`, text: hint }) : null),
          actions ? h("div", { className: "qbw-sec-card-actions" }, actions) : null),
        h("div", {
          className: "qbw-sec-card-body", role: "region", tabIndex: 0,
          "aria-label": `${title}内容`,
        }, children));
    }

    // P75-R12：主行只露目录/文件名；完整路径放进行内「查看完整路径」折叠。
    function securityPathTail(value) {
      const text = String(value ?? "").trim();
      if (!text) return "—";
      const parts = text.replace(/[\\/]+$/, "").split(/[\\/]/);
      return parts[parts.length - 1] || text;
    }
    function securityPathFold(paths) {
      const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => p != null && String(p).trim());
      if (!list.length) return null;
      return h("details", { style: { marginTop: "var(--qbw-space-1)" } },
        h("summary", { className: "qbw-hint", style: { cursor: "pointer" } }, "查看完整路径"),
        ...list.map((p, i) => h("code", { key: i, style: { display: "block", wordBreak: "break-all", fontSize: "var(--qbw-font-sm)" } }, String(p))));
    }

    function SecurityTab({ busy, setBusy, toast, reload }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [lastHarden, setLastHarden] = useState(null);
      const [devModal, setDevModal] = useState(false);
      const [devNote, setDevNote] = useState("");
      const [devConfirm, setDevConfirm] = useState(false);
      const [ackModal, setAckModal] = useState(false);
      const [ackHours, setAckHours] = useState(24);
      const [ackNote, setAckNote] = useState("");
      const [files, setFiles] = useState(null);
      const [dataBusy, setDataBusy] = useState("");
      const [selected, setSelected] = useState([]);
      const [home, setHome] = useState(null);
      const [homeBusy, setHomeBusy] = useState("");
      const [relocateOpen, setRelocateOpen] = useState(false);
      const [relocatePath, setRelocatePath] = useState("");
      const [relocateConfirm, setRelocateConfirm] = useState(false);

      const loadHome = useCallback(async () => {
        try { setHome(await api("/data-home")); }
        catch { setHome(null); }
      }, []);
      useEffect(() => { void loadHome(); }, [loadHome]);
      useEffect(() => {
        if (!home?.job?.running) return undefined;
        const timer = setInterval(() => { void loadHome(); }, 2000);
        return () => clearInterval(timer);
      }, [home?.job?.running, loadHome]);

      const homeAction = async (action, payload, okText) => {
        setHomeBusy(action);
        try {
          const r = await api("/data-home", { method: "POST", body: { action, ...payload } });
          if (r.ok === false) throw Object.assign(new Error(r.error || "操作失败"), { hint: r.hint });
          if (typeof okText === "function") {
            const out = okText(r);
            if (out && typeof out === "object") toast(out.text, { level: out.level || "ok", hint: out.hint });
            else if (out) toast(String(out), { level: "ok" });
          }
          await loadHome();
          return r;
        } catch (e) {
          toast(e.message || "操作失败", { level: "error", hint: e.hint || undefined });
          return null;
        } finally { setHomeBusy(""); }
      };

      const openHome = () => { void homeAction("open", {}, (r) => ({ level: "ok", text: `已打开：${r.path || "数据文件夹"}` })); };
      const verifyHome = () => { void homeAction("verify", {}, (r) => (r.ok
        ? { level: "ok", text: `自检通过（${(r.checks ?? []).length} 项）` }
        : { level: "warn", text: `自检有 ${(r.checks ?? []).filter((c) => !c.ok).length} 项问题` })); };
      const cleanCache = async () => {
        const items = (home?.cache ?? []).filter((x) => x.bytes > 0);
        if (!items.length) { toast("没有可清理的缓存", { level: "info" }); return; }
        const total = items.reduce((n, x) => n + Number(x.bytes || 0), 0);
        const names = items.map((x) => `${x.label}（${fmtBytes(x.bytes)}）`).join("、");
        if (!(await askConfirm({
          title: "清理可重建缓存？",
          message: `${names}\n\n共 ${fmtBytes(total)}。只删程序/内核缓存；角色、记忆、会话、配置、聊天记录都不会动。`,
          confirmText: "清理",
          danger: true,
        }))) return;
        void homeAction("clean-cache", { ids: items.map((x) => x.id), confirm: true }, (r) => ({ level: "ok", text: `已清理 ${r.removed.length} 项，释放 ${fmtBytes(r.freed)}` }));
      };
      const retireLegacy = async () => {
        if (!(await askConfirm({
          title: "收尾旧数据目录？",
          message: "旧目录会改名、再建一个指向 data/ 的传送门；不会删任何文件。",
          confirmText: "收尾",
          danger: true,
        }))) return;
        void homeAction("retire-legacy", { confirm: true }, (r) => (r.pending?.length
          ? { level: "warn", text: `还被占用：${r.pending.join("、")}，关掉 DSH 后再试` }
          : { level: "ok", text: "旧目录已收尾" }));
      };
      const submitRelocate = () => {
        const target = String(relocatePath || "").trim();
        if (!target) { toast("先选一个目标文件夹", { level: "warn" }); return; }
        if (!relocateConfirm) { toast("先勾选确认", { level: "warn" }); return; }
        setRelocateOpen(false);
        setRelocateConfirm(false);
        void homeAction("relocate", { target, confirm: true }, () => ({ level: "info", text: "开始搬家，进度看「我的数据」卡里的任务状态（复制完会自动切换）" }));
      };

      const loadData = useCallback(async () => {
        try { setFiles(await api("/privacy/data")); }
        catch { setFiles(null); }
      }, []);
      useEffect(() => { void loadData(); }, [loadData]);

      const load = useCallback(async () => {
        setErr("");
        try { setData(await api("/security")); }
        catch (e) { setErr(`读取安全报告失败：${e.message}${e.hint ? `（${e.hint}）` : ""}`); }
      }, []);
      useEffect(() => { void load(); }, [load]);

      const harden = async () => {
        if (!(await askConfirm({
          title: "立即加固文件权限？",
          message: "会用系统权限（Windows 是 icacls）把数据目录与受保护文件收紧到「仅本人可读写」。\n\n只改权限，不改任何文件内容；已收紧的会跳过。",
          confirmText: "加固",
        }))) return;
        setBusy("security-harden");
        try {
          const r = await api("/security", { method: "POST", body: { action: "harden" } });
          setLastHarden(r);
          if (r.ok) toast(`权限已收紧（${r.applied.filter((x) => x.ok).length}/${r.applied.length} 项）`, { level: "ok" });
          else toast(`有 ${r.applied.filter((x) => !x.ok).length} 项没收紧：${(r.applied.find((x) => !x.ok)?.error) ?? "原因不明"}`, { level: "error", hint: "细节见「高级工具」卡里的上次加固结果。" });
          await load();
        } catch (e) {
          toast(`加固失败：${e.message}`, { level: "error", hint: e.hint || undefined });
        } finally { setBusy(""); }
      };

      const recheck = async () => {
        setBusy("security-exposure");
        try {
          const r = await api("/security", { method: "POST", body: { action: "recheck-exposure" } });
          setData((prev) => (prev ? { ...prev, exposure: r.exposure, gate: r.gate } : prev));
          if (r.exposure?.status === "exposed") toast("检测到本机以外的地址能访问到这个界面", { level: "warn", hint: r.gate?.hint || undefined });
          else toast("重新检测完成", { level: "ok" });
          await load();
        } catch (e) {
          toast(`检测失败：${e.message}`, { level: "error", hint: e.hint || undefined });
        } finally { setBusy(""); }
      };

      const rebaseline = async () => {
        if (!(await askConfirm({
          title: "重建本体基线？",
          message: "把当前代码/预设/启动器记为新的本体基线。\n\n只记录相对路径与文件指纹，不读取/上传文件内容。确认当前改动是你自己做的再继续。",
          confirmText: "重建",
          danger: true,
        }))) return;
        setBusy("security-rebaseline");
        try {
          const r = await api("/security", { method: "POST", body: { action: "rebaseline", confirm: true } });
          toast(`基线已重建（${r.integrity?.files ?? 0} 个文件）`, { level: "ok" });
          await load();
        } catch (e) {
          toast(e.message || "重建基线失败", { level: "error", hint: e.hint || undefined });
        } finally { setBusy(""); }
      };

      const archiveLog = async () => {
        if (!(await askConfirm({
          title: "归档当前日志？",
          message: "把当前 plugin.log 移到「我的数据 → 归档」，并让日志从空文件重新开始。\n\n旧内容不会丢，可在下面恢复；角色、记忆、会话、配置都不动。",
          confirmText: "归档",
        }))) return;
        setBusy("security-log");
        try {
          const r = await api("/security", { method: "POST", body: { action: "archive-log", confirm: true } });
          if (r.ok === false) throw Object.assign(new Error(r.error || "归档失败"), { hint: r.hint });
          toast(r.skipped ? "日志已经是空的，不用归档" : `已归档 ${fmtBytes(r.bytes)}，新的日志从空开始`, { level: "ok" });
          await load();
          await loadData();
        } catch (e) {
          toast(e.message || "归档失败", { level: "error", hint: e.hint || undefined });
        } finally { setBusy(""); }
      };

      const submitDevMode = async (enabled) => {
        const note = devNote.trim();
        if (enabled) {
          if (note.length < 4) { toast("请写一句理由（至少 4 个字），会记进安全事件", { level: "error" }); return; }
          if (!devConfirm) { toast("请先勾选确认「这是我在开发机上主动打开的」", { level: "error" }); return; }
        }
        setBusy("security-dev");
        try {
          const r = await api("/security", { method: "POST", body: { action: "set-dev-mode", enabled, note } });
          setDevModal(false);
          setDevNote("");
          setDevConfirm(false);
          toast(enabled ? "开发调试放行已开（全站会显示红色横幅）" : "开发调试放行已关", { level: enabled ? "warn" : "ok" });
          await load();
          await reload?.();
        } catch (e) {
          toast(e.message || "操作失败", { level: "error", hint: e.hint || undefined });
        } finally { setBusy(""); }
      };

      const submitAck = async () => {
        const note = ackNote.trim();
        if (note.length < 4) { toast("请写一句理由（至少 4 个字）", { level: "error" }); return; }
        setBusy("security-ack");
        try {
          await api("/security", { method: "POST", body: { action: "ack-exposure", hours: Number(ackHours) || 24, note } });
          setAckModal(false);
          setAckNote("");
          toast(`已临时放行 ${ackHours} 小时；到期后会自动恢复拦截`, { level: "warn" });
          await load();
          await reload?.();
        } catch (e) {
          toast(e.message || "操作失败", { level: "error", hint: e.hint || undefined });
        } finally { setBusy(""); }
      };

      const dev = data?.developerMode ?? { enabled: false };
      const exposure = data?.exposure ?? { status: "unknown" };
      const gate = data?.gate ?? {};
      const checks = data?.checks ?? [];
      const integrity = data?.integrity ?? { status: "unknown", counts: {}, changed: [], added: [], removed: [] };
      const failing = checks.filter((c) => !c.ok);
      const urgent = failing.filter((c) => c.level !== "low");
      const acl = data?.acl ?? [];
      const aclGood = acl.filter((x) => x.exists && x.hardened === true).length;
      const aclBad = acl.filter((x) => x.exists && x.hardened === false);
      const aclUnknown = acl.filter((x) => x.exists && x.hardened === null);
      // P64-R10：未知/无法确认走中性灰（normalizeStatusTone）；红只给真的暴露。
      const exposureTone = normalizeStatusTone(exposure.status === "exposed" ? "bad" : exposure.status === "unknown" ? "unknown" : "good");
      const exposureText = exposure.status === "exposed" ? "有风险" : exposure.status === "unknown" ? "未确认" : "只对本机";
      const integrityCounts = integrity.counts ?? {};
      const integrityDrift = (integrityCounts.changed ?? 0) + (integrityCounts.added ?? 0) + (integrityCounts.removed ?? 0);
      const integrityText = integrity.status === "ok" ? "一致" : integrity.status === "drift" ? `${integrityDrift} 处不同` : "无法确认";
      // 有基线且对不上 = 需要你处理（黄）；没有基线 = 无法确认（灰），不冒充安全。
      const integrityTone = normalizeStatusTone(integrity.status === "ok" ? "good" : integrity.status === "drift" ? "warn" : "unknown");
      const integritySource = integrity.source === "release-manifest" ? "发布清单" : integrity.source === "local-baseline" ? "本地基线" : "没有基线";
      const memAccess = data?.memoryAccess ?? { stats: {}, requests: [], grants: [] };
      const skillReports = data?.skillReports ?? [];
      const memStatusLabel = (status) => ({
        "pending-main": "等主循环", "pending-owner": "等主人", granted: "已同意", denied: "已拒绝", expired: "已过期",
      })[status] || status || "—";
      const canHarden = (data?.platformCapabilities?.acl === true) || (data?.platformCapabilities?.chmod === true);
      const ackMinutes = Math.ceil(Number(gate?.ackRemainingMs ?? 0) / 60000);

      const dataGroups = files?.groups ?? [];
      const allIds = dataGroups.map((g) => g.id);
      const picked = selected.length ? selected : allIds;
      const totalBytes = dataGroups.reduce((n, g) => n + Number(g.bytes || 0), 0);
      const totalFiles = dataGroups.reduce((n, g) => n + Number(g.files || 0), 0);
      const logMode = files?.logContent?.mode ?? "off";

      const toggleGroup = (id) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

      const runData = async (action, payload, okText) => {
        setDataBusy(action);
        try {
          const r = await api("/privacy/data", { method: "POST", body: { action, ...payload } });
          if (r.ok === false) throw Object.assign(new Error(r.error || "操作失败"), { hint: r.hint });
          const out = okText(r);
          if (out && typeof out === "object") toast(out.text, { level: out.level || "ok", hint: out.hint });
          else if (out) toast(String(out), { level: "ok" });
          await loadData();
          await load();
        } catch (e) {
          toast(e.message || "操作失败", { level: "error", hint: e.hint || undefined });
        } finally { setDataBusy(""); }
      };

      const exportData = async () => {
        if (!(await askConfirm({
          title: `导出 ${picked.length} 个分组？`,
          message: "会把它们导出到数据目录（exports/时间戳/）。\n\n导出永不含密钥值；命中的隐私文本会替换成 [已脱敏:标签]。",
          confirmText: "导出",
        }))) return;
        void runData("export", { groups: picked }, (r) => ({ level: "ok", text: `已导出 ${r.files} 个文件（脱敏 ${r.masked} 处）${r.totalSkipped ? `，跳过 ${r.totalSkipped} 个` : ""}` }));
      };

      const archiveData = async () => {
        const labels = dataGroups.filter((g) => picked.includes(g.id)).map((g) => g.label).join("、");
        if (!(await askConfirm({
          title: "归档这些分组？",
          message: `把这些分组归档：${labels}\n\n不是真删：文件会移到 trash/时间戳/ 并留清单，随时能恢复。\n角色/记忆/会话/日志要求桥接先停。`,
          confirmText: "归档",
          danger: true,
        }))) return;
        void runData("archive", { groups: picked, confirm: true }, (r) => ({ level: "ok", text: `已归档 ${r.files} 个文件（可在「我的数据」卡底部恢复）` }));
      };

      const restoreData = async (id) => {
        if (!(await askConfirm({
          title: "恢复这份归档？",
          message: `把归档 ${id} 里的文件搬回原位。\n\n目标已存在的文件不会覆盖，会写成 .restored-时间。`,
          confirmText: "恢复",
        }))) return;
        void runData("restore", { id }, (r) => ({ level: "ok", text: `已恢复 ${r.restored} 个文件${r.currentConflicts ? `（${r.currentConflicts} 个目标已存在，写成 .restored）` : ""}` }));
      };

      const setLogContent = (mode) => {
        if (mode === logMode) return;
        void runData("set-log-content", { mode }, () => (mode === "off"
          ? { level: "ok", text: "日志从此只记事件，不记原文" }
          : mode === "summary"
            ? { level: "ok", text: "日志只记摘要" }
            : { level: "warn", text: "日志会记完整内容（排错用，用完记得改回去）" }));
      };

      const checkAction = (check) => {
        if (check.action === "harden") {
          return h(Btn, { kind: "qbw-btn2", onClick: harden, disabled: !!busy || !canHarden }, busy === "security-harden" ? "加固中…" : "立即加固");
        }
        if (check.action === "rebaseline") {
          return h(Btn, { kind: "qbw-btn2", onClick: rebaseline, disabled: !!busy }, busy === "security-rebaseline" ? "记录中…" : "重建基线");
        }
        if (check.action === "archive-log") {
          return h(Btn, { kind: "qbw-btn2", onClick: archiveLog, disabled: !!busy }, busy === "security-log" ? "归档中…" : "归档日志…");
        }
        return null;
      };

      // P77-S4 状态色口径（契约 §1.1）：通过=绿；high 真实风险=红「要处理」；medium/warn=黄「留意」；
      // low（无法确认/仅提示/隐私痕迹/尚无基线）= 中性灰「提示」——不把未知染红或染黄。
      const checkTone = (check) => (check.ok ? "ok"
        : check.level === "high" ? "bad"
          : check.level === "medium" || check.level === "warn" ? "warn"
            : "neutral");
      const checkBadgeText = (tone) => (tone === "ok" ? "通过" : tone === "bad" ? "要处理" : tone === "warn" ? "留意" : "提示");
      const checkRows = checks.map((check) => {
        const title = check.id === "log-leak" ? "日志里的敏感信息" : check.title;
        const tone = checkTone(check);
        return h("div", { key: check.id, className: "qbw-sec-check", "data-sec-check": check.id, "data-tone": tone },
          h("div", { className: "qbw-sec-check-main" },
            h("div", { className: "qbw-label" },
              h("span", { className: "qbw-dot " + (tone === "neutral" ? "" : tone) }, h("i"), title),
              h("span", { className: "qbw-badge " + (tone === "neutral" ? "" : tone) }, checkBadgeText(tone))),
            h("div", { className: "qbw-hint" }, check.detail)),
          h("div", { className: "qbw-sec-check-actions" },
            check.hint ? h(HoverHint, { label: title, text: check.hint }) : null,
            checkAction(check)));
      });

      const integrityLists = integrity.status !== "drift" ? null : h("div", { className: "qbw-sec-paths" },
        ...[["changed", "被改"], ["added", "新增"], ["removed", "缺失"]].flatMap(([key, label]) =>
          (integrity[key] ?? []).slice(0, 8).map((row) =>
            h("div", { key: `${key}:${row.path}`, className: "qbw-kv" },
              h("span", null, h("span", { className: "qbw-badge warn" }, label), " ", securityPathTail(row.path), securityPathFold(row.path))))));

      // P77-S4：顶部只留一条紧凑结论 + 最紧急操作（不再重复摆三张状态卡）；关键数字并进结论条与各卡头。
      const highFailing = failing.filter((c) => c.level === "high");
      const warnFailing = failing.filter((c) => c.level === "medium" || c.level === "warn");
      const noteFailing = failing.filter((c) => c.level !== "high" && c.level !== "medium" && c.level !== "warn");
      const verdictTone = highFailing.length ? "bad" : (dev.enabled || warnFailing.length) ? "warn" : noteFailing.length ? "" : "good";
      const verdictText = highFailing.length ? `${highFailing.length} 项要处理`
        : dev.enabled ? "开发调试放行中"
          : warnFailing.length ? `${warnFailing.length} 项留意`
            : noteFailing.length ? `${noteFailing.length} 条提示待确认`
              : data ? "未见风险" : "读取中…";
      const verdictMetrics = [
        { key: "todo", label: "待处理", value: failing.length ? `${failing.length} 项` : "无", tone: highFailing.length ? "bad" : warnFailing.length ? "warn" : "" },
        { key: "acl", label: "文件权限", value: `${aclGood}/${acl.length} 已收紧${aclBad.length ? ` · ${aclBad.length} 个未收紧` : aclUnknown.length ? ` · ${aclUnknown.length} 个无法确认` : ""}`, tone: aclBad.length ? "bad" : "" },
        { key: "integrity", label: "本体完整性", value: `${integrityText}${integrity.baselineAt ? ` · ${fmtTime(integrity.baselineAt)}` : ""}`, tone: integrity.status === "drift" ? "warn" : "" },
        { key: "exposure", label: "外网可达", value: `${exposureText}${exposure.checkedAt ? ` · 上次 ${fmtTime(exposure.checkedAt)}` : ""}`, tone: exposure.status === "exposed" ? "bad" : "" },
      ];
      const hardenSuggested = aclBad.length > 0 || checks.some((c) => c.action === "harden");
      const rebaselineSuggested = checks.some((c) => c.action === "rebaseline");
      const archiveSuggested = checks.some((c) => c.action === "archive-log");
      // 最紧急操作只有一颗主按钮：开发放行中 → 关掉；外网已暴露/未确认 → 复检；权限未收紧 → 加固；
      // 基线不一致/缺失 → 重建基线；日志命中 → 归档日志；都正常 → 例行复检。其余操作都在「检查与风险」卡头。
      let urgentAction;
      if (dev.enabled) urgentAction = h(Btn, { onClick: () => void submitDevMode(false), disabled: !!busy }, "关掉开发调试放行");
      else if (exposure.status === "exposed" || exposure.status === "unknown") urgentAction = h(Btn, { onClick: recheck, disabled: !!busy }, busy === "security-exposure" ? "检测中…" : "重新检测外网");
      else if (hardenSuggested) urgentAction = h(Btn, { onClick: harden, disabled: !!busy || !canHarden }, busy === "security-harden" ? "加固中…" : "立即加固");
      else if (rebaselineSuggested) urgentAction = h(Btn, { onClick: rebaseline, disabled: !!busy }, busy === "security-rebaseline" ? "记录中…" : "重建基线");
      else if (archiveSuggested) urgentAction = h(Btn, { onClick: archiveLog, disabled: !!busy }, busy === "security-log" ? "归档中…" : "归档日志…");
      else urgentAction = h(Btn, { onClick: recheck, disabled: !!busy }, busy === "security-exposure" ? "检测中…" : "重新检测外网");
      const checksBadgeTone = highFailing.length ? "bad" : warnFailing.length ? "warn" : noteFailing.length ? "" : "ok";
      const checksBadgeText = highFailing.length ? `${highFailing.length} 要处理` : warnFailing.length ? `${warnFailing.length} 留意` : noteFailing.length ? `${noteFailing.length} 条提示` : "全部通过";

      return h("div", { className: "qbw-sec-page" },
        err ? h("div", { className: "qbw-err qbw-sec-err", role: "alert" }, err) : null,

        h("section", {
          className: "qbw-card qbw-sec-verdict", "data-sec-verdict": "1", "data-hero": "security-overall",
          "data-tone": verdictTone || "neutral", "aria-label": "安全结论",
        },
          h("div", { className: "qbw-sec-verdict-main" },
            h("span", { className: "qbw-sec-verdict-mark", "aria-hidden": "true" }),
            h("div", { className: "qbw-sec-verdict-text" },
              h("div", { className: "qbw-sec-verdict-title" },
                h("span", { className: "qbw-kicker" }, "安全结论"),
                h("b", null, verdictText),
                dev.enabled && highFailing.length ? h("span", { className: "qbw-badge warn" }, "开发调试放行中") : null,
                h(HoverHint, {
                  label: "安全结论说明",
                  text: "结论来自下方检查（本体文件、外网可达、文件权限、配置里的密钥、日志里的敏感信息、开发调试放行、运行时数据目录）。红色只给真的外网可达 / 权限过宽 / 严重日志命中；黄色是需要你确认或处理；无法确认只显示中性灰，不冒充安全；没配密钥是中性。",
                })),
              h("div", { className: "qbw-sec-verdict-meta" },
                ...verdictMetrics.map((item) => h("span", {
                  key: item.key, className: "qbw-sec-vmetric", "data-sec-metric": item.key, "data-tone": item.tone || "flat",
                }, h("i", null, `${item.label} `), h("b", null, item.value))),
                h("span", { className: "qbw-sec-vmeta-time" }, `隐私策略 v${data?.privacyPolicyVersion ?? "?"} · ${data?.generatedAt ? fmtTime(data.generatedAt) : "读取中"}`)))),
          h("div", { className: "qbw-sec-verdict-actions", "data-sec-urgent": "1" },
            urgentAction,
            exposure.status === "exposed" && !dev.enabled
              ? h(Btn, { kind: "qbw-btn2", onClick: () => setAckModal(true), disabled: !!busy }, "临时放行…")
              : null,
            h(Btn, { kind: "qbw-btn2", onClick: () => { if (typeof reload === "function") void reload(); }, disabled: !!busy }, "刷新"))),

        h("div", { className: "qbw-sec-cards", "data-sec-cards": "1" },
          h(SecSection, {
            id: "checks",
            title: "检查与风险",
            badge: checksBadgeText, badgeTone: checksBadgeTone,
            hint: "逐条列出本体文件、外网可达、文件权限、配置密钥、日志敏感信息、开发调试放行、运行时数据目录等检查。绿色=通过；红=真实风险要处理；黄=需要你确认或处理；灰=无法确认或仅提示，不等于安全。",
            actions: [
              h(Btn, { kind: "qbw-btn2", onClick: harden, disabled: !!busy || !canHarden }, busy === "security-harden" ? "加固中…" : "立即加固"),
              h(Btn, { kind: "qbw-btn2", onClick: rebaseline, disabled: !!busy }, busy === "security-rebaseline" ? "记录中…" : "重建基线"),
              h(Btn, { kind: "qbw-btn2", onClick: recheck, disabled: !!busy }, busy === "security-exposure" ? "检测中…" : "重新检测外网"),
            ],
          },
            ...checkRows,
            integrityLists,
            data?.attack?.lockouts24h
              ? h("div", { className: "qbw-warnbox qbw-sec-lockout", "data-sec-lockout": "1" },
                `最近 24 小时控制台令牌连续错误被锁定 ${data.attack.lockouts24h} 次${data.attack.lastLockoutAt ? `（最近 ${fmtTime(data.attack.lastLockoutAt)}）` : ""}；如果不是你自己在试，检查本机是否有别的程序在猜令牌。`)
              : null),

          h(SecSection, {
            id: "records",
            title: "留下的记录",
            badge: `${(memAccess.requests ?? []).length + skillReports.length + (data?.events ?? []).length} 条`,
            hint: "跨会话记忆申请、高风险技巧汇报、安全事件；这里只读，批准/拒绝去「记忆」页的「跨会话记忆审批」小卡。",
          },
          h("div", { className: "qbw-sec-subhead" }, "跨会话记忆申请",
            h("span", { className: "qbw-badge" }, `${(memAccess.requests ?? []).length}`)),
          h("div", { className: "qbw-hint" }, "批准/拒绝去「记忆 → 跨会话记忆审批」：你点名给哪几条才给哪几条；这里只读元数据记录，不显示申请原文。"),
          h("div", { className: "qbw-kv" }, h("span", null, "等主人"), h("span", null, `${memAccess.stats?.pendingOwner ?? 0} 条`)),
          h("div", { className: "qbw-kv" }, h("span", null, "已同意 / 已拒绝"), h("span", null, `${memAccess.stats?.granted ?? 0} / ${memAccess.stats?.denied ?? 0}`)),
          h("div", { className: "qbw-kv" }, h("span", null, "授权可用 / 已用掉"), h("span", null, `${memAccess.stats?.activeGrants ?? 0} / ${memAccess.stats?.consumedGrants ?? 0}`)),
          (memAccess.requests ?? []).length
            ? (memAccess.requests ?? []).slice(0, 6).map((item) => h("div", { key: item.id, className: "qbw-item", "data-sec-request": item.id },
              h("div", { style: { minWidth: 0 } },
                h("div", { className: "qbw-label" }, item.query || "（没写想读什么）", h("span", { className: "qbw-badge" }, memStatusLabel(item.status))),
                h("div", { className: "qbw-hint" }, `${item.createdAt ? fmtTime(item.createdAt) : "—"} · ${item.requester === "bili" ? "B站" : "QQ"} · ${item.requesterKey || "—"}`))))
            : h(EmptyState, { title: "还没有跨会话记忆申请", when: "主循环想读跨会话记忆时会先问你，同意后才给原文片段" }),

          h("div", { className: "qbw-sec-subhead", style: { marginTop: "var(--qbw-space-3)" } }, "高风险技巧汇报",
            h("span", { className: "qbw-badge" }, `${skillReports.length}`)),
          skillReports.length
            ? skillReports.slice(0, 6).map((row, i) => h("div", { key: row.id || i, className: "qbw-item" },
              h("div", { className: "qbw-label" }, row.skillTitle || row.skillId || "技巧"),
              h("div", { className: "qbw-hint" }, `${row.at ? fmtTime(row.at) : ""}${row.note ? ` · ${row.note}` : ""}`)))
            : h(EmptyState, { title: "还没有高风险技巧汇报", when: "技巧被标成高风险、或 ta 尝试使用时才会记一条" }),

          h("div", { className: "qbw-sec-subhead", style: { marginTop: "var(--qbw-space-3)" } }, "最近安全事件",
            h("span", { className: "qbw-badge" }, `${(data?.events ?? []).length}`)),
          (data?.events ?? []).length
            ? (data.events ?? []).slice().reverse().map((ev, index) => h("div", { key: `${ev.at}-${index}`, className: "qbw-item" },
              h("div", { style: { minWidth: 0 } },
                h("div", { className: "qbw-label" }, ev.action || "事件"),
                h("div", { className: "qbw-hint" }, `${ev.at ? fmtTime(ev.at) : ""}${ev.note ? ` · ${ev.note}` : ""}`))))
            : h(EmptyState, { title: "还没有安全事件", when: "开/关开发调试放行、临时放行、加固、重建基线后，会在这里留一条记录" })),

          h(SecSection, {
            id: "data",
            title: "我的数据",
            badge: `${totalFiles} 个文件 · ${fmtBytes(totalBytes)}`,
            hint: "数据只在这一个文件夹：删了等于清空，复制它就是备份。导出永不含密钥；删除一律先归档、可恢复。列表只显示目录/文件名，完整路径在「查看完整路径」折叠里。",
          },
          h("div", { className: "qbw-kv" }, h("span", null, "路径"),
            h("span", { style: { textAlign: "right" } }, securityPathTail(home?.root), securityPathFold(home?.root))),
          h("div", { className: "qbw-kv" }, h("span", null, "状态"),
            h("span", null, `${home?.layout === "data" ? "数据根" : "旧位置（未迁移）"}${home?.writable ? " · 可写" : " · 不可写"}${home?.bridgeRunning ? " · 桥接在跑" : ""}`)),
          home?.locator ? h("div", { className: "qbw-kv" }, h("span", null, "门牌号"), h("span", { style: { wordBreak: "break-all", textAlign: "right" } }, home.locator)) : null,
          (home?.pending ?? []).length
            ? h("div", { className: "qbw-warnbox", style: { margin: "var(--qbw-space-2) 0" } },
              `旧目录还没收尾（${home.pending.join("、")}）：关掉 DSH 后点「收尾旧目录」即可改名 + 建传送门。`)
            : null,
          h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "var(--qbw-space-1)", paddingTop: 0 } },
            h(Btn, { kind: "qbw-btn2", onClick: openHome, disabled: !!homeBusy }, homeBusy === "open" ? "打开中…" : "打开文件夹"),
            h(Btn, { kind: "qbw-btn2", onClick: verifyHome, disabled: !!homeBusy }, homeBusy === "verify" ? "自检中…" : "自检"),
            (home?.pending ?? []).length ? h(Btn, { kind: "qbw-btn2", onClick: () => void retireLegacy(), disabled: !!homeBusy }, "收尾旧目录") : null,
            h(Btn, { kind: "qbw-btn2", onClick: () => { setRelocatePath(""); setRelocateConfirm(false); setRelocateOpen(true); }, disabled: !!homeBusy || !!home?.job?.running }, "搬家…")),

          (home?.cache ?? []).length
            ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
              h("div", { className: "qbw-hint" }, `可重建（${(home.cache ?? []).filter((x) => x.bytes > 0).length} 项 · ${fmtBytes((home.cache ?? []).reduce((n, x) => n + Number(x.bytes || 0), 0))}）`),
              ...(home.cache ?? []).map((item) => h("div", { key: item.id, className: "qbw-kv" },
                h("span", null, item.label, h("span", { className: "qbw-badge" }, "可重建")),
                h("span", null, item.bytes ? fmtBytes(item.bytes) : "没有"))),
              h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "var(--qbw-space-1)", paddingTop: 0 } },
                h(Btn, { kind: "qbw-btn2", onClick: () => void cleanCache(), disabled: !!homeBusy || !(home.cache ?? []).some((x) => x.bytes > 0) }, homeBusy === "clean-cache" ? "清理中…" : "清理可重建…")))
            : null,

          h("div", { className: "qbw-actions", style: { borderTop: "var(--qbw-border) solid var(--qbw-line)", marginTop: "var(--qbw-space-2)", paddingTop: "var(--qbw-space-2)", marginBottom: "var(--qbw-space-2)" } },
            h(Btn, { kind: "qbw-btn2", onClick: () => setSelected([]), disabled: !!dataBusy || !dataGroups.length }, "全选"),
            h(Btn, { onClick: () => void exportData(), disabled: !!dataBusy || !dataGroups.length }, dataBusy === "export" ? "导出中…" : `导出（${picked.length} 组）`),
            h(Btn, { kind: "qbw-btn2", onClick: () => void archiveData(), disabled: !!dataBusy || !dataGroups.length }, dataBusy === "archive" ? "归档中…" : "归档…"),
            files?.bridgeRunning ? h("span", { className: "qbw-hint" }, "桥接在跑：角色/记忆/会话/日志暂不能归档") : null),
          dataGroups.length
            ? dataGroups.map((group) => h("div", { key: group.id, className: "qbw-item" },
              h("div", { style: { minWidth: 0, display: "flex", alignItems: "flex-start", gap: "var(--qbw-space-2)" } },
                h("input", {
                  type: "checkbox", checked: picked.includes(group.id) || !selected.length,
                  disabled: !!dataBusy || group.protected,
                  onChange: () => toggleGroup(group.id),
                  title: group.protected ? "安全组不允许删除（可以导出）" : "选中后只对选中的分组导出/归档",
                }),
                h("div", { style: { minWidth: 0 } },
                  h("div", { className: "qbw-label" }, group.label,
                    group.files ? h("span", { className: "qbw-badge" }, `${group.files} 个`) : h("span", { className: "qbw-badge" }, "空"),
                    group.protected ? h("span", { className: "qbw-badge ok" }, "受保护") : null,
                    group.risk === "high" ? h("span", { className: "qbw-badge warn" }, "隐私内容") : null),
                  h("div", { className: "qbw-hint" }, `${group.description} · ${fmtBytes(group.bytes)}${group.updatedAt ? ` · 最近 ${fmtTime(group.updatedAt)}` : ""}`)))))
            : files
              ? h(EmptyState, { title: "还没有数据文件", when: "程序生成角色、记忆、日志后，会出现在这里", action: "一直为空就点上方「自检」确认数据目录可写" })
              : h(EmptyState, { title: "正在读取数据文件…", when: "通常一两秒；一直读不到就点上方「自检」" }),

          h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "日志记录内容",
            h(HoverHint, {
              label: "日志记录内容说明",
              text: "只记事件 = 日志里只有谁在什么时候做了什么；只记摘要 = 再加一句概括；完整内容只用于排错，会写进聊天原文与记忆正文。",
            })),
          h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "var(--qbw-space-1)", paddingTop: 0 } },
            ...[["off", "只记事件（推荐）"], ["summary", "只记摘要"], ["full", "完整内容（排错用）"]].map(([value, label]) =>
              h("label", { key: value, className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-1)", padding: "var(--qbw-space-1) 0" } },
                h("input", { type: "radio", name: "log-content", checked: logMode === value, disabled: !!dataBusy, onChange: () => setLogContent(value) }),
                h("span", null, label)))),
          h("div", { className: "qbw-hint" }, "「完整内容」会写入聊天原文与记忆正文；排错完请改回「只记事件」。"),

          (files?.exports ?? []).length
            ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
              h("div", { className: "qbw-hint" }, `最近导出（${files.exports.length}）`),
              ...files.exports.slice(0, 3).map((item) => h("div", { key: item.id, className: "qbw-kv" },
                h("span", null, `${item.at ? fmtTime(item.at) : item.id} · ${item.files} 个文件`),
                h("span", { style: { textAlign: "right" } }, `${item.path ? securityPathTail(item.path) : "—"} · 导出目录在数据目录的 exports 下`, securityPathFold(item.path)))))
            : null,

          (files?.trash ?? []).length
            ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
              h("div", { className: "qbw-hint" }, `归档（${files.trash.length}，可恢复）`),
              ...files.trash.slice(0, 5).map((item) => h("div", { key: item.id, className: "qbw-item" },
                h("div", { style: { minWidth: 0 } },
                  h("div", { className: "qbw-label" }, item.at ? fmtTime(item.at) : item.id,
                    h("span", { className: "qbw-badge" }, `${item.files} 个文件`)),
                  h("div", { className: "qbw-hint" }, `${(item.groups ?? []).join("、") || "—"} · ${fmtBytes(item.bytes)}`)),
                h(Btn, { kind: "qbw-btn2", onClick: () => void restoreData(item.id), disabled: !!dataBusy }, dataBusy === "restore" ? "恢复中…" : "恢复"))))
            : null),

          h(SecSection, {
            id: "advanced",
            title: "高级工具",
            badge: dev.enabled ? "开发调试放行中" : ackMinutes > 0 ? `临时放行剩 ${ackMinutes} 分钟` : "",
            badgeTone: dev.enabled || ackMinutes > 0 ? "warn" : "",
            hint: "开发调试放行、临时放行、受保护文件、目录权限明细、日志体检、上次加固结果、数据目录与原始报告。平时不用动。",
          },
          h("div", { className: "qbw-sec-subhead" }, "开发调试放行"),
          h("div", { className: "qbw-kv" }, h("span", null, "当前状态"), h("span", null, dev.enabled ? "已开启" : "关闭")),
          h("div", { className: "qbw-kv" }, h("span", null, "开启时间"), h("span", null, dev.enabledAt ? fmtTime(dev.enabledAt) : "—")),
          h("div", { className: "qbw-kv" }, h("span", null, "理由"), h("span", null, dev.note || "—")),
          h("div", { className: "qbw-kv" }, h("span", null, "临时放行"), h("span", null, ackMinutes > 0 ? `还剩 ${ackMinutes} 分钟` : "没有")),
          h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "var(--qbw-space-2)", paddingTop: "0" } },
            h(Btn, { kind: "qbw-btn2", onClick: () => (dev.enabled ? void submitDevMode(false) : setDevModal(true)), disabled: !!busy }, dev.enabled ? "关掉开发调试放行" : "开启开发调试放行…"),
            exposure.status === "exposed" && !dev.enabled
              ? h(Btn, { kind: "qbw-btn2", onClick: () => setAckModal(true), disabled: !!busy }, "临时放行…")
              : null,
            h(Btn, { kind: "qbw-btn2", onClick: () => window.open(`/dsh-genzai-sim-agi/api/security`, "_blank", "noopener"), title: "以 JSON 打开原始报告（只读）" }, "查看原始报告")),

          h("div", { className: "qbw-sec-subhead", style: { marginTop: "var(--qbw-space-3)" } }, `受保护文件（${(data?.secrets ?? []).filter((s) => s.configured).length}/${(data?.secrets ?? []).length} 已配置）`),
          ...((data?.secrets ?? []).map((item) => h("div", { key: item.id, className: "qbw-item" },
            h("div", { style: { minWidth: 0 } },
              h("div", { className: "qbw-label" }, item.label,
                item.configured ? h("span", { className: "qbw-badge ok" }, "已配置") : h("span", { className: "qbw-badge" }, "未配置"),
                item.permissive ? h("span", { className: "qbw-badge warn" }, "权限过宽") : null),
              h("div", { className: "qbw-hint" }, `${securityPathTail(item.path)} · ${item.bytes ? fmtBytes(item.bytes) : "无文件"} · 权限 ${item.permission}`, securityPathFold(item.path)))))),

          h("div", { className: "qbw-sec-subhead", style: { marginTop: "var(--qbw-space-3)" } }, `目录权限（${acl.length}）`),
          ...(acl.length
            ? acl.map((row) => h("div", { key: row.id, className: "qbw-item" },
              h("div", { style: { minWidth: 0 } },
                h("div", { className: "qbw-label" },
                  row.hardened === null
                    ? h("span", { className: "qbw-dot", title: "无法判断：系统 ACL 不可用或没读到" }, h("i"), row.label)
                    : h("span", { className: "qbw-dot " + (row.hardened === true ? "ok" : "bad") }, h("i"), row.label),
                  row.hardened === true ? h("span", { className: "qbw-badge ok" }, "已收紧")
                    : row.hardened === false ? h("span", { className: "qbw-badge bad" }, "未收紧")
                      : h("span", { className: "qbw-badge" }, row.exists ? "无法判断" : "未创建")),
                h("div", { className: "qbw-hint" }, `${securityPathTail(row.path)} · ${row.detail}`, securityPathFold(row.path)))))
            : [h("div", { key: "acl-loading", className: "qbw-hint" }, "读取中…")]),

          h("div", { className: "qbw-sec-subhead", style: { marginTop: "var(--qbw-space-3)" } }, "日志体检"),
          h("div", { className: "qbw-kv" }, h("span", null, "扫描范围"), h("span", null, fmtBytes(data?.log?.scannedBytes ?? 0))),
          h("div", { className: "qbw-kv" }, h("span", null, "命中"), h("span", null, (data?.log?.hits ?? []).length ? `${data.log.hits.length} 处：${[...new Set(data.log.hits.map((x) => x.label))].join("、")}` : "无")),
          h("div", { className: "qbw-hint" }, "命中不等于泄漏，但请勿把整份日志直接发给别人；排错时只摘命中那一段。",
            h(HoverHint, {
              label: "日志体检说明",
              text: "计数里也可能出现你自己写进日志的测试串；只扫 plugin.log 最近 256KB，历史归档不在这次扫描里。",
            })),

          lastHarden ? h("div", { className: "qbw-infobox", style: { marginTop: "var(--qbw-space-2)" } },
            h("b", null, "上次加固结果"),
            h("div", null, `${lastHarden.applied.filter((x) => x.ok).length}/${lastHarden.applied.length} 项成功；${lastHarden.note}`),
            ...lastHarden.applied.filter((x) => !x.ok).map((x) => h("div", { key: x.id, style: { color: "var(--qbw-err-text)" } }, `${x.id}：${x.error}`)),
            lastHarden.manual ? h("pre", { className: "qbw-code", style: { whiteSpace: "pre-wrap", marginTop: "var(--qbw-space-2)" } }, lastHarden.manual) : null) : null,

          h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
            `数据目录：${securityPathTail(data?.paths?.stateDir)} · 记忆：${securityPathTail(data?.paths?.memoryDir)}。列表只显示名称，完整路径在展开里。`,
            securityPathFold([data?.paths?.stateDir, data?.paths?.memoryDir])))),

        devModal ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setDevModal(false); } },
          h("div", { className: "qbw-modal" },
            h("h3", null, "开启开发调试放行？"),
            h("div", { className: "qbw-warnbox", style: { marginBottom: "var(--qbw-space-2)" } },
              "开启后只放行「外网可达」这条唯一的硬闸，并允许安装没有安装清单的开发版 zip；网络防护本身不减，外面的人照样连不上。这不等于给 AI 开发权限。"),
            h("div", { className: "qbw-hint" }, "理由（必填，至少 4 字）："),
            h("input", {
              className: "qbw-input", value: devNote, onChange: (e) => setDevNote(e.target.value),
              placeholder: "例如：今天要调手机端，临时用一下", style: { marginBottom: "var(--qbw-space-2)" },
            }),
            h("label", { className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-2)", marginBottom: "var(--qbw-space-2)" } },
              h("input", { type: "checkbox", checked: devConfirm, onChange: (e) => setDevConfirm(e.target.checked) }),
              h("span", null, "我确认：这是我在开发机上主动打开的，开发完会关掉")),
            h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: 0, paddingTop: 0 } },
              h(Btn, { onClick: () => void submitDevMode(true), disabled: !!busy }, busy === "security-dev" ? "开启中…" : "确认开启"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setDevModal(false) }, "取消")))) : null,

        ackModal ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setAckModal(false); } },
          h("div", { className: "qbw-modal" },
            h("h3", null, "临时放行外网访问"),
            h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
              "只用于「确实需要从别的设备连进来」的调试；到期后会自动恢复拦截。长期开发请用开发调试放行。"),
            h("div", { className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-2)" } },
              h("span", null, "放行时长"),
              h("select", { className: "qbw-input", value: ackHours, onChange: (e) => setAckHours(Number(e.target.value)) },
                ...[1, 2, 4, 8, 24, 72].map((n) => h("option", { key: n, value: n }, `${n} 小时`)))),
            h("div", { className: "qbw-hint" }, "理由（必填，至少 4 字）："),
            h("input", {
              className: "qbw-input", value: ackNote, onChange: (e) => setAckNote(e.target.value),
              placeholder: "例如：用手机上看一眼页面", style: { marginBottom: "var(--qbw-space-2)" },
            }),
            h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: 0, paddingTop: 0 } },
              h(Btn, { onClick: () => void submitAck(), disabled: !!busy }, busy === "security-ack" ? "处理中…" : "确认放行"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setAckModal(false) }, "取消")))) : null,

        relocateOpen ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setRelocateOpen(false); } },
          h("div", { className: "qbw-modal" },
            h("h3", null, "把数据搬到别处"),
            h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
              "会把整个 data 复制到新位置并逐文件校验，成功后才切换；旧目录保留。桥接在跑时会被拒绝，请先停桥接。"),
            h("div", { className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-2)" } },
              h("input", {
                className: "qbw-input", value: relocatePath,
                onChange: (e) => setRelocatePath(e.target.value),
                placeholder: "例如 D:\\GENZAI-DATA", style: { flex: 1, minWidth: 0 },
              }),
              h(Btn, {
                kind: "qbw-btn2",
                onClick: async () => {
                  const r = await browseNative("dir", "选择新的数据文件夹").catch((e) => ({ ok: false, error: e.message }));
                  if (r?.ok && r.path) setRelocatePath(r.path);
                  else if (r?.error) toast(`选择文件夹失败：${r.error}`, { level: "error" });
                },
              }, "选择…")),
            h("label", { className: "qbw-row", style: { alignItems: "center", gap: "var(--qbw-space-2)", marginBottom: "var(--qbw-space-2)", marginTop: "var(--qbw-space-2)" } },
              h("input", { type: "checkbox", checked: relocateConfirm, onChange: (e) => setRelocateConfirm(e.target.checked) }),
              h("span", null, "我确认：复制校验完成后自动切换到新位置")),
            h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: 0, paddingTop: 0 } },
              h(Btn, { onClick: submitRelocate, disabled: !relocatePath || !relocateConfirm || !!homeBusy }, "开始搬家"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setRelocateOpen(false) }, "取消")))) : null);
    }
