/* ============================================================================
 * 07b-processes —— 「开关」页的进程卡（P36-R3）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 只放本地进程：QQ 桥接（含 SnowLuma）/ B站 调度器 / 本地语音 / 桌宠。
 *   云端语音、五个子系统各用哪个模型都在各自页面，不在进程层。
 * 数据：/api/processes（GET 状态 / POST 随 DSH 启动）；启停仍走 /api/bridge 的 start-selected/stop-selected。
 * 规则：勾选 + 启动所选/停止所选；只锁按钮不锁勾选；停 QQ 前有会话先确认；
 *       残留桥接显示「修复」；随 DSH 启动默认关，没勾时不会自动复活。
 * ========================================================================== */
    function ProcessStartCard({ goTab, toast, initial = null, qqEnabled = true }) {
      const [proc, setProc] = useState(initial);
      const [err, setErr] = useState("");
      const [sel, setSel] = useState({ qq: true, bili: true });
      const [busy, setBusy] = useState("");
      const [autoBusy, setAutoBusy] = useState("");

      const rowsDef = [
        { id: "qq", name: "QQ 桥接", icon: "◍", tab: "qq", auto: true },
        { id: "bili", name: "B站 调度器", icon: "▶", tab: "bili", auto: true },
        { id: "voice", name: "本地语音", icon: "◔", tab: "voice", auto: true },
        { id: "pet", name: "桌宠", icon: "⚘", tab: "pet", auto: false },
      ];
      const rows = proc?.rows ?? {};
      const ids = rowsDef.map((row) => row.id);
      const selected = ids.filter((id) => sel[id] === true);
      const runningCount = ids.filter((id) => rows[id]?.running === true).length;

      const load = useCallback(async () => {
        try {
          const r = await api("/processes");
          setProc(r);
          setErr("");
        } catch (e) { setErr(e.message); }
      }, []);
      useEffect(() => { if (!initial) void load(); }, [load, initial]);
      // 页面开着时 8 秒静默对一次；切走/最小化就停。
      useEffect(() => {
        const timer = setInterval(() => { if (!document.hidden) void load(); }, 8000);
        return () => clearInterval(timer);
      }, [load]);

      const clock = (iso) => {
        if (!iso) return "—";
        try {
          const d = new Date(iso);
          return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        } catch { return "—"; }
      };
      const pickAll = (on) => setSel(on ? Object.fromEntries(ids.map((id) => [id, true])) : {});

      // P77-S7：进程行也走共享真值表：未启动/未安装（可选）=中性；运行中=绿；启动过的进程真实出错才红；
      // 残留桥接/启动中/无法确认 = 黄提示或中性（不是「没开=坏」）。进程层没有子系统开关，只有真实运行态。
      const procTone = (tone) => tone === "good" ? "ok" : (tone === "warn" || tone === "bad" ? tone : (tone || "off"));
      const stateOf = (id) => {
        const row = rows[id] ?? {};
        if (id === "qq") {
          if (row.stale) return { text: "残留（连着旧 DSH）", tone: "warn", key: "warn", detail: row.staleReason || "还连着旧 DSH：QQ 收发不可用；点「修复」重启桥接" };
          const base = deriveSubsystemStatus({
            enabled: row.running === true || row.starting === true || Boolean(row.error),
            running: row.running === true, starting: row.starting === true,
            error: String(row.error || ""), unknown: row.statusKnown === false,
          });
          if (base.key === "off") return { text: "未启动", tone: "off", key: "off", detail: "没启动不算故障；要用 QQ 收发时再启动" };
          if (base.key === "error") return { text: "出错", tone: "bad", key: "error", detail: row.error || base.detail };
          if (base.key === "starting") return { text: "启动中…", tone: "", key: "starting", detail: "启动请求已发，等首个运行态" };
          if (base.key === "unknown") return { text: "无法确认", tone: "", key: "unknown", detail: "读不到桥接状态；稍后刷新" };
          if (base.key !== "running") return { text: base.label, tone: procTone(base.tone), key: base.key, detail: base.detail };
          if (row.ok === false) return { text: "运行异常", tone: "bad", key: "error", detail: String(row.error || "桥接在跑但状态接口异常：看「诊断」或重启桥接") };
          const snow = row.snowluma ?? {};
          if (snow.connected === true) return { text: "运行中 · SnowLuma 已连", tone: "ok", key: "running", detail: "" };
          // 曾连上后掉线 = 确认的链路断开（红）；从没连上/未配置只是可处理提示，桥接进程本身仍在跑（绿）。
          // 但主人把 QQ 子系统关掉时（qqEnabled=false）不再要求 SnowLuma 在线：只说明，不染红（关闭=中性）。
          if (snow.everConnected === true && qqEnabled !== false) return { text: "运行中 · SnowLuma 已掉线", tone: "bad", key: "error", detail: "QQ 消息收发不可用；启动 / 重启 SnowLuma 并扫码登录" };
          if (qqEnabled === false) return { text: "运行中 · SnowLuma 未连", tone: "ok", key: "running", detail: "桥接进程正常；QQ 开关关着，不要求 SnowLuma 在线" };
          return { text: "运行中 · SnowLuma 未连", tone: "ok", key: "running", detail: "桥接进程正常；SnowLuma 是需自备的第三方运行时，未连不算桥接故障" };
        }
        if (id === "bili") {
          const truth = deriveSubsystemStatus({
            enabled: row.running === true || row.starting === true || Boolean(row.error),
            running: row.running === true, starting: row.starting === true,
            error: String(row.error || ""), unknown: row.statusKnown === false,
          });
          if (truth.key === "running") return { text: "调度运行中", tone: "ok", key: "running", detail: "" };
          if (truth.key === "error") return { text: "调度出错", tone: "bad", key: "error", detail: String(row.error || truth.detail) };
          if (truth.key === "starting") return { text: "启动中…", tone: "", key: "starting", detail: "" };
          if (truth.key === "unknown") return { text: "无法确认", tone: "", key: "unknown", detail: "读不到调度状态；稍后刷新" };
          if (truth.key === "warn") return { text: truth.label, tone: "warn", key: "warn", detail: truth.detail };
          return { text: row.loggedIn === false ? "未启动（先扫码登录）" : "未启动", tone: "off", key: "off", detail: "" };
        }
        if (id === "voice" || id === "pet") {
          if (row.statusKnown === false) return { text: "无法确认", tone: "", key: "unknown", detail: "读不到这个可选组件的状态；稍后刷新" };
          if (row.installed !== true) {
            if (id === "pet") return { text: "未安装：去「桌宠」页看状态", tone: "off", key: "optional", detail: "可选组件，需自备（Electron 运行时）；不装不影响聊天与其它子系统" };
            return { text: "未安装（可选）", tone: "off", key: "optional", detail: "可选组件，需自备；不装不影响聊天与其它子系统" };
          }
          const truth = deriveSubsystemStatus({
            optional: true, configured: true,
            enabled: row.running === true || row.starting === true || Boolean(row.error),
            running: row.running === true, starting: row.starting === true,
            error: String(row.error || ""), unknown: row.statusKnown === false,
          });
          if (truth.key === "running") return { text: "运行中", tone: "ok", key: "running", detail: "" };
          if (truth.key === "error") return { text: "出错", tone: "bad", key: "error", detail: String(row.error || truth.detail) };
          if (truth.key === "starting") return { text: "启动中…", tone: "", key: "starting", detail: "" };
          if (truth.key === "unknown") return { text: "无法确认", tone: "", key: "unknown", detail: "" };
          if (truth.key === "warn") return { text: truth.label, tone: "warn", key: "warn", detail: truth.detail };
          return { text: "未运行", tone: "off", key: "off", detail: "已安装、未运行；需要时再启动" };
        }
        return { text: "—", tone: "", key: "unknown" };
      };
      const subOf = (id) => {
        const row = rows[id] ?? {};
        if (id === "qq") {
          if (row.stale) return row.staleReason || "还连着旧 DSH：QQ 收发不可用";
          if (row.running) {
            // P59-R20：接口没给这三个数时显示「—」，不拿 0 冒充「没有会话/队列」。
            const sessions = Number.isFinite(Number(row.sessions)) ? Number(row.sessions) : "—";
            const queueDepth = Number.isFinite(Number(row.queues?.depth)) ? Number(row.queues.depth) : "—";
            return `端口 ${row.port ?? "—"} · 会话 ${sessions} · 队列 ${queueDepth}`;
          }
          return "启动会拉起桥接和 SnowLuma";
        }
        if (id === "bili") {
          return row.error || (row.running
            ? `按窗口活动${row.lastTickAt ? ` · ${clock(row.lastTickAt)} 活跃` : ""}`
            : "打开后由插件起调度；需要先在 B站 页扫码登录");
        }
        if (id === "voice") {
          if (!row.installed) return "可选：本地旧语音包需自备，不随包分发；不装不影响文字功能";
          // P64-R3：端口号要写清是哪个服务在听（原来只有裸数字）。
          return `识别 8765 ${row.ports?.voxd ? "在听" : "没听"} · 合成 9880 ${row.ports?.gsv ? "在听" : "没听"}${row.degraded ? " · 桥接没跑，读的是本机文件" : ""}`;
        }
        if (id === "pet") {
          if (!row.installed) return "";
          return `Electron ${row.electronOk ? "已找到" : "没找到（未配置路径）"}${row.running && row.pid ? ` · PID ${row.pid}` : ""}`;
        }
        return "";
      };

      const refreshAfterAction = async () => {
        await load();
        window.setTimeout(() => { void load(); }, 1500);
      };

      const run = async (mode) => {
        const picked = selected.filter((id) => ids.includes(id));
        if (!picked.length) { toast?.("✗ 先勾选要启动/停止的进程"); return; }
        if (mode === "stop" && picked.includes("qq") && rows.qq?.busy) {
          const sessions = Number.isFinite(Number(rows.qq.sessions)) ? rows.qq.sessions : "—";
          const depth = Number.isFinite(Number(rows.qq.queues?.depth)) ? rows.qq.queues.depth : "—";
          const outbox = Number.isFinite(Number(rows.qq.queues?.outbox)) ? rows.qq.queues.outbox : "—";
          const who = `会话 ${sessions} · 队列 ${depth} · 待发 ${outbox}`;
          const okay = await askConfirm({
            title: "停止 QQ 桥接？",
            message: `QQ 桥接还有事情在处理（${who}），现在停止会中断当前对话。`,
            confirmText: "停止",
            danger: true,
          });
          if (!okay) return;
        }
        setBusy(mode);
        setErr("");
        try {
          const r = await api("/bridge", {
            method: "POST",
            body: { action: mode === "stop" ? "stop-selected" : "start-selected", components: picked },
          });
          const items = Array.isArray(r.items) ? r.items : [];
          const failed = items.filter((item) => item.ok === false);
          if (failed.length) {
            setErr(failed.map((item) => `${item.label || item.id}：${item.error || "失败"}${item.hint ? `（${item.hint}）` : ""}`).join("；"));
            toast?.(`⚠️ ${failed.length} 项没完成`);
          } else {
            toast?.(mode === "stop" ? `✓ 已停止 ${items.length || picked.length} 项` : `✓ 已启动 ${items.length || picked.length} 项`);
          }
          setSel({});
          await refreshAfterAction();
        } catch (e) {
          setErr(`${e.message}${e.hint ? `（${e.hint}）` : ""}`);
          toast?.(`✗ ${e.message}`);
        } finally { setBusy(""); }
      };

      const repairQQ = async () => {
        setBusy("repair:qq");
        setErr("");
        try {
          const r = await api("/bridge", { method: "POST", body: { action: "restart" } });
          if (r?.ok === false) throw new Error(r.error || "重启失败");
          toast?.("✓ 已重启 QQ 桥接");
          await refreshAfterAction();
        } catch (e) {
          setErr(`${e.message}${e.hint ? `（${e.hint}）` : ""}`);
          toast?.(`✗ ${e.message}`);
        } finally { setBusy(""); }
      };

      const setAutoStart = async (id, enabled) => {
        setAutoBusy(id);
        setErr("");
        try {
          await api("/processes", { method: "POST", body: { action: "auto-start", id, enabled } });
          setProc((prev) => (prev ? { ...prev, rows: { ...prev.rows, [id]: { ...prev.rows[id], autoStart: enabled } } } : prev));
          toast?.(`✓ 随 DSH 启动已${enabled ? "打开" : "关闭"}（下次加载生效）`);
        } catch (e) {
          setErr(`${e.message}${e.hint ? `（${e.hint}）` : ""}`);
          toast?.(`✗ ${e.message}`);
        } finally { setAutoBusy(""); }
      };

      return h("div", { className: "qbw-card qbw-launch" },
        h("div", { className: "qbw-launch-head" },
          h("h4", { className: "qbw-launch-title" },
            "进程启动",
            h("span", { className: "qbw-launch-note" }, "进程层 · 不是角色开关"),
            h(HoverHint, {
              label: "进程启动说明",
              text: "只控制本地进程：QQ 桥接（含 SnowLuma）、B站 调度器、本地语音、桌宠。总控只决定角色用不用某个子系统；云端语音和分系统模型不在这里。勾选后点「启动所选 / 停止所选」，已经在跑的不重复启动；停 QQ 前有会话会先确认。每行的「随 DSH 启动」只影响下次插件加载，默认关；没勾时残留桥接不会自动复活，显示「残留」可点修复。",
            })),
          h("div", { className: "qbw-launch-actions" },
            h("span", { className: "qbw-launch-count", title: `在跑 ${runningCount}/4` }, `已选 ${selected.length}`),
            h(Btn, { kind: "qbw-btn3", onClick: () => pickAll(true), disabled: !!busy }, "全选"),
            h(Btn, { kind: "qbw-btn3", onClick: () => pickAll(false), disabled: !!busy || !selected.length }, "清空"),
            h(Btn, {
              onClick: () => run("start"),
              disabled: !!busy || !selected.length,
              title: "按 QQ → B站 → 本地语音 → 桌宠 的顺序启动",
            }, busy === "start" ? "启动中…" : "启动所选"),
            h(Btn, {
              kind: "qbw-btn2",
              onClick: () => run("stop"),
              disabled: !!busy || !selected.length,
              title: "按 本地语音 → 桌宠 → QQ → B站 的顺序停止；QQ 有会话会先确认",
            }, busy === "stop" ? "停止中…" : "停止所选"))),
        h("div", { className: "qbw-hint qbw-proc-hint" }, "勾选后点顶部「启动所选 / 停止所选」。"),
        !proc
          ? h("div", { className: "qbw-hint qbw-proc-loading" }, err ? `读取进程状态失败：${err}` : "正在读取进程状态…")
          : h("div", { className: "qbw-proc-rows" },
            ...rowsDef.map((def) => {
              const row = rows[def.id] ?? {};
              const st = stateOf(def.id);
              const subText = [st.detail, subOf(def.id)].filter(Boolean).join(" · ");
              return h("div", { className: "qbw-launch-row", key: def.id },
                h("input", {
                  id: `proc-${def.id}`,
                  type: "checkbox",
                  className: "qbw-launch-check",
                  checked: !!sel[def.id],
                  onChange: (e) => setSel((prev) => ({ ...prev, [def.id]: e.target.checked })),
                  title: "勾选后点顶部「启动所选 / 停止所选」",
                }),
                h("div", { className: "qbw-launch-name" },
                  h("span", { className: "qbw-launch-icon", "aria-hidden": "true" }, def.icon),
                  h("label", { htmlFor: `proc-${def.id}` }, def.name)),
                h("div", { className: "qbw-launch-state", "data-proc-id": def.id, "data-proc-tone": st.tone || "neutral", "data-proc-key": st.key || "" },
                  h("span", { className: "qbw-dot " + st.tone }, h("i")),
                  h("b", null, st.text),
                  subText ? h("span", { className: "qbw-launch-sub", title: subText }, `· ${subText}`) : null),
                h("div", { className: "qbw-launch-ops" },
                  def.id === "qq" && row.stale
                    ? h(Btn, { kind: "qbw-btn2", onClick: repairQQ, disabled: !!busy }, busy === "repair:qq" ? "修复中…" : "修复")
                    : null,
                  def.auto
                    ? h("label", {
                      className: "qbw-launch-auto",
                      title: "插件随 DSH 启动时自动拉起这个进程；默认关闭。只影响下次加载，不影响现在。",
                    },
                      h("input", {
                        type: "checkbox",
                        checked: row.autoStart === true,
                        disabled: !!busy || autoBusy === def.id,
                        onChange: (e) => setAutoStart(def.id, e.target.checked),
                      }),
                      "随 DSH 启动")
                    : null,
                  h(Btn, { kind: "qbw-btn3", onClick: () => goTab?.(def.tab), disabled: !!busy, title: `打开「${def.name}」的参数页` }, "参数 →")));
            })),
        err
          ? h("div", { className: "qbw-launch-foot" }, h("div", { className: "qbw-err" }, err))
          : null);
    }
