/* ============================================================================
 * 07c-life-status —— P74-S8 R25：「她的状态」首屏卡（开关页顶部）+ 闹铃管理。
 *
 * 数据：GET  /life（宿主转桥接 /api/life）→ { state:'awake'|'sleeping', alarms[], alarmCount,
 *       queues{console,mailbox,requests,commands,wakeQueue}, sleepStartedAt, lastWakeAt, ... }
 * 动作：立刻唤醒走 POST /subsystems {action:'wake-main'}（宿主已有：睡着必走 lifeService.wakeNow，
 *       醒着沿用「叫一下」语义）；闹铃 add/update/cancel 走 POST /life。
 * 边界：只给主人控制台；不展示角色正文；轮询 5 秒，倒计时每秒一拍，卸载清理定时器。
 * ========================================================================== */
    function lifeAwake(life) {
      if (!life) return false;
      if (life.sleeping === true) return false;
      return life.state !== "sleeping";
    }

    function lifePendingAlarms(life) {
      const list = Array.isArray(life?.alarms) ? life.alarms : [];
      return list.filter((a) => a && a.status !== "cancelled" && a.status !== "fired" && a.enabled !== false);
    }

    /** 下一次闹铃时间（epoch ms；没有就 0）。后端给了 nextAlarmAt 就用，没有就按本地时区自己算。 */
    function lifeNextAlarmAt(life, nowMs) {
      const now = Number(nowMs) || Date.now();
      if (Number(life?.nextAlarmAt) > 0 && Number(life.nextAlarmAt) > now) return Number(life.nextAlarmAt);
      let best = 0;
      for (const alarm of lifePendingAlarms(life)) {
        let at = 0;
        if (alarm.kind === "once") at = Number(alarm.at) || 0;
        else if (alarm.kind === "daily") {
          const day = new Date(now);
          day.setHours(Number(alarm.hour) || 0, Number(alarm.minute) || 0, 0, 0);
          at = day.getTime();
          if (at <= now) at += 24 * 60 * 60 * 1000;
        }
        if (at > now && (!best || at < best)) best = at;
      }
      return best;
    }

    function lifeClockText(value) {
      const ms = typeof value === "number" ? value : new Date(value).getTime();
      if (!Number.isFinite(ms) || ms <= 0) return "—";
      try { return new Date(ms).toLocaleString("zh-CN", { hour12: false }); } catch { return String(value); }
    }

    function lifeAlarmTimeText(alarm) {
      if (!alarm) return "—";
      if (alarm.kind === "once") return lifeClockText(alarm.at);
      const pad = (n) => String(Number(n) || 0).padStart(2, "0");
      return `每天 ${pad(alarm.hour)}:${pad(alarm.minute)}`;
    }

    function lifeQueueTotal(life) {
      const q = life?.queues && typeof life.queues === "object" ? life.queues : {};
      return ["console", "mailbox", "requests", "commands", "wakeQueue"].reduce((n, key) => n + (Number(q[key]) || 0), 0);
    }

    function LifeStatusHero({ toast, mainState = null }) {
      const [life, setLife] = useState(null);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState("");
      const [manageOpen, setManageOpen] = useState(false);
      const [editingId, setEditingId] = useState("");
      const [alarmKind, setAlarmKind] = useState("once");
      const [alarmAt, setAlarmAt] = useState("");
      const [alarmTime, setAlarmTime] = useState("08:00");
      const [alarmLabel, setAlarmLabel] = useState("");
      const [formErr, setFormErr] = useState("");

      const load = useCallback(async () => {
        try {
          const r = await api("/life");
          const body = r && r.state == null && r.life && typeof r.life === "object" ? { ...r, ...r.life } : r;
          if (body && body.ok !== false && (body.state || body.sleeping != null)) {
            setLife(body);
            setErr(null);
          } else {
            setErr({ code: body?.code || "", error: body?.error || "生命状态读不到", hint: body?.hint || "" });
          }
        } catch (e) {
          setErr({ code: e?.code || "", error: e?.message || "生命状态读不到", hint: e?.hint || "" });
        }
      }, []);

      useEffect(() => {
        void load();
        const timer = setInterval(() => {
          try { if (typeof document !== "undefined" && document.hidden) return; } catch {}
          void load();
        }, 5000);
        timer.unref?.();
        return () => clearInterval(timer);
      }, [load]);

      const sleeping = life ? !lifeAwake(life) : false;
      // P77-S7：消费共享真值表（CONTRACT §1.2）。生命状态卡的系统色跟随主循环：
      //   主循环关闭/启动中/无法确认=中性；打开但未跑=黄提示；真实失败=红；运行中才可能绿（醒着）。
      const mainTruth = mainState && typeof mainState === "object"
        ? deriveSubsystemStatus({
          enabled: mainState.enabled === true,
          running: mainState.running === true,
          starting: mainState.starting === true,
          error: String(mainState.error || ""),
          unknown: mainState.unknown === true,
        })
        : null;
      const mainOff = Boolean(mainTruth && mainTruth.key === "off");
      const now = useTickNow(sleeping === true, 1000);
      const nextAt = lifeNextAlarmAt(life, now);
      const remainingMs = nextAt > now ? nextAt - now : 0;
      const pending = lifePendingAlarms(life);
      const alarmCount = Number.isFinite(Number(life?.alarmCount)) ? Number(life.alarmCount) : pending.length;
      const queueTotal = lifeQueueTotal(life);
      const queues = life?.queues && typeof life.queues === "object" ? life.queues : {};

      const errLine = (e) => `${e?.code ? `${e.code} · ` : ""}${e?.error || "没做成"}${e?.hint ? `（${e.hint}）` : ""}`;
      const runLife = async (body, okText) => {
        setBusy(body.action);
        try {
          const r = await api("/life", { method: "POST", body });
          if (r?.ok === false) {
            const next = { code: r.code || "", error: r.error || "生命操作没做成", hint: r.hint || "" };
            setErr(next);
            toast?.(`✗ ${errLine(next)}`);
            return null;
          }
          setErr(null);
          if (okText) toast?.(okText);
          await load();
          return r;
        } catch (e) {
          const next = { code: e?.code || "", error: e?.message || "生命操作没做成", hint: e?.hint || "" };
          setErr(next);
          toast?.(`✗ ${errLine(next)}`);
          return null;
        } finally {
          setBusy("");
        }
      };

      const wake = async () => {
        setBusy("wake");
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "wake-main" } });
          if (r?.ok === false) {
            const next = { code: r.code || "", error: r.error || "没叫醒", hint: r.hint || "" };
            setErr(next);
            toast?.(`✗ ${errLine(next)}`);
          } else {
            setErr(null);
            toast?.(sleeping ? "✓ 已叫醒 ta（同一会话继续）" : "✓ 已叫一下 ta");
          }
          await load();
        } catch (e) {
          const next = { code: e?.code || "", error: e?.message || "没叫醒", hint: e?.hint || "" };
          setErr(next);
          toast?.(`✗ ${errLine(next)}`);
        } finally {
          setBusy("");
        }
      };

      const resetForm = () => {
        setEditingId(""); setAlarmKind("once"); setAlarmAt(""); setAlarmTime("08:00"); setAlarmLabel(""); setFormErr("");
      };

      const startEdit = (alarm) => {
        setEditingId(String(alarm.id || ""));
        setAlarmKind(alarm.kind === "daily" ? "daily" : "once");
        if (alarm.kind === "once" && Number(alarm.at) > 0) {
          const d = new Date(Number(alarm.at));
          const pad = (n) => String(n).padStart(2, "0");
          setAlarmAt(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
        } else setAlarmAt("");
        setAlarmTime(`${String(Number(alarm.hour) || 0).padStart(2, "0")}:${String(Number(alarm.minute) || 0).padStart(2, "0")}`);
        setAlarmLabel(String(alarm.label || ""));
        setFormErr("");
        setManageOpen(true);
      };

      const saveAlarm = async () => {
        const label = String(alarmLabel || "").trim();
        let schedule = null;
        if (alarmKind === "once") {
          const ms = new Date(alarmAt).getTime();
          if (!Number.isFinite(ms) || ms <= Date.now()) { setFormErr("一次性闹铃要选一个未来的时间（本地时区）"); return; }
          schedule = { kind: "once", at: ms, label };
        } else {
          const m = /^(\d{1,2}):(\d{2})$/.exec(String(alarmTime || "").trim());
          const hour = m ? Number(m[1]) : NaN;
          const minute = m ? Number(m[2]) : NaN;
          if (!m || hour > 23 || minute > 59) { setFormErr("每日闹铃时间格式是 HH:MM"); return; }
          schedule = { kind: "daily", hour, minute, label };
        }
        setFormErr("");
        const r = editingId
          ? await runLife({ action: "alarm-update", alarmId: editingId, patch: schedule }, "✓ 闹铃已更新")
          : await runLife({ action: "alarm-add", alarm: schedule }, "✓ 闹铃已添加");
        if (r) resetForm();
      };

      const cancelAlarm = async (alarm) => {
        const r = await runLife({ action: "alarm-cancel", alarmId: String(alarm.id || "") }, "✓ 闹铃已取消");
        if (r && editingId === String(alarm.id || "")) resetForm();
      };

      let lifeValueText = "生命状态读取中…";
      if (life) {
        if (sleeping) lifeValueText = nextAt ? `正在睡 · 还有 ${formatRemaining(remainingMs)}` : "正在睡 · 无闹铃，等你叫醒";
        else lifeValueText = "醒着 · 可以找 ta";
      }
      const lifeSubText = life
        ? (sleeping
          ? `睡下于 ${lifeClockText(life.sleepStartedAt || life.since)}${life.sleepReason ? ` · ${life.sleepReason}` : ""}`
          : `上次醒来 ${lifeClockText(life.lastWakeAt || life.since)}${life.awakeReason ? ` · ${life.awakeReason}` : ""}`)
        : (err ? `生命状态读不到：${errLine(err)}` : "正在读取生命状态…");
      let valueText = lifeValueText;
      let heroTone = sleeping ? "" : (life ? "good" : "");
      let badge = { text: life ? (sleeping ? "正在睡" : "醒着") : "读取中", tone: life ? (sleeping ? "" : "ok") : "" };
      let subText = lifeSubText;
      if (mainTruth) {
        if (mainTruth.key === "off") {
          heroTone = "";
          badge = { text: "主循环已关闭", tone: "" };
          valueText = lifeValueText;
          subText = `主循环已关闭，不会被自动唤醒；闹铃和排队仍可管理 · ${lifeSubText}`;
        } else if (mainTruth.key === "error") {
          heroTone = "bad";
          badge = { text: "主循环出错", tone: "bad" };
          valueText = lifeValueText;
          subText = `主循环出错：${String(mainState.error || "").slice(0, 120) || mainTruth.detail} · ${lifeSubText}`;
        } else if (mainTruth.key === "warn") {
          heroTone = "warn";
          badge = { text: "主循环已开启，还没跑起来", tone: "warn" };
          valueText = lifeValueText;
          subText = `主循环已开启但还没跑起来：到「诊断」看原因，或点「叫醒一次」/看插件日志 · ${lifeSubText}`;
        } else if (mainTruth.key === "starting") {
          heroTone = "";
          badge = { text: "主循环启动中", tone: "" };
          valueText = lifeValueText;
          subText = `主循环启动中… · ${lifeSubText}`;
        } else if (mainTruth.key === "unknown") {
          heroTone = "";
          badge = { text: "主循环状态无法确认", tone: "" };
          valueText = lifeValueText;
          subText = `主循环状态无法确认，稍后刷新重试 · ${lifeSubText}`;
        } else {
          heroTone = sleeping ? "" : (life ? "good" : "");
        }
      }
      const meta = [
        { key: "alarms", label: "闹铃", value: `${alarmCount} 个${nextAt ? ` · 下次 ${lifeClockText(nextAt)}${life?.nextAlarmLabel ? `（${life.nextAlarmLabel}）` : ""}` : " · 没有下一次"}` },
        { key: "queue", label: "排队", value: `${queueTotal} 条（控制台 ${Number(queues.console) || 0} · 信箱 ${Number(queues.mailbox) || 0} · 请求 ${Number(queues.requests) || 0} · 命令 ${Number(queues.commands) || 0} · 唤醒 ${Number(queues.wakeQueue) || 0}）` },
      ];
      const actions = [
        h(Btn, {
          kind: sleeping && !mainOff ? "" : "qbw-btn2", disabled: !!busy || !life || mainOff,
          title: mainOff ? "主循环已关闭；先在「总控」打开主循环" : (sleeping ? "真正叫醒（lifeService.wakeNow，同一会话继续）" : "现在醒着：叫一下，看看手头有没有要处理的事"),
          onClick: () => void wake(), "data-life-action": "wake",
        }, busy === "wake" ? "叫 ta 中…" : (sleeping ? "立刻唤醒" : "叫一下 ta")),
        h(Btn, {
          kind: "qbw-btn3", "aria-expanded": manageOpen ? "true" : "false",
          onClick: () => setManageOpen((v) => !v), "data-life-action": "alarms",
        }, `闹铃 ${alarmCount} ${manageOpen ? "▴" : "▾"}`),
        h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void load(), "data-life-action": "refresh" }, "刷新"),
      ];

      const alarmRows = pending.length
        ? pending.map((alarm) => h("div", { key: String(alarm.id || alarm.at || alarm.label), className: "qbw-life-alarm-row", "data-alarm-id": String(alarm.id || "") },
          h("div", { className: "qbw-life-alarm-main" },
            h("b", null, lifeAlarmTimeText(alarm)),
            h("span", { className: "qbw-badge" }, alarm.kind === "daily" ? "每日" : "一次"),
            alarm.label ? h("span", { className: "qbw-hint" }, alarm.label) : null,
            alarm.enabled === false ? h("span", { className: "qbw-badge warn" }, "已停用") : null),
          h("span", { className: "qbw-life-alarm-actions" },
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => startEdit(alarm) }, "改"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void cancelAlarm(alarm) }, "取消"))))
        : h("div", { className: "qbw-hint" }, "还没有闹铃。");

      const form = h("div", { className: "qbw-life-alarm-form", "data-life-alarm-form": "1" },
        h("div", { className: "qbw-life-alarm-form-head" },
          h("b", null, editingId ? "改闹铃" : "新增闹铃"),
          h("span", { className: "qbw-hint" }, "时间按这台电脑的本地时区；闹铃不影响安静时段")),
        h("div", { className: "qbw-life-alarm-fields" },
          h("select", { className: "qbw-select", "aria-label": "闹铃类型", value: alarmKind, onChange: (e) => setAlarmKind(e.target.value) },
            h("option", { value: "once" }, "一次性"),
            h("option", { value: "daily" }, "每日")),
          alarmKind === "once"
            ? h("input", { className: "qbw-input", type: "datetime-local", "aria-label": "一次性闹铃时间（本地时区）", value: alarmAt, onChange: (e) => setAlarmAt(e.target.value) })
            : h("input", { className: "qbw-input", type: "time", "aria-label": "每日闹铃时间", value: alarmTime, onChange: (e) => setAlarmTime(e.target.value) }),
          h("input", { className: "qbw-input", type: "text", maxLength: 120, placeholder: "备注（可选，比如：起来喝水）", "aria-label": "闹铃备注", value: alarmLabel, onChange: (e) => setAlarmLabel(e.target.value) }),
          h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => void saveAlarm(), "data-life-alarm-save": "1" }, editingId ? "保存修改" : "添加闹铃"),
          editingId ? h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: resetForm }, "取消编辑") : null),
        formErr ? h("div", { className: "qbw-err", role: "alert" }, formErr) : null,
        err ? h("div", { className: "qbw-err", role: "alert", "data-life-error": "1" }, errLine(err)) : null);

      return h(StatusHero, {
        id: "life", tone: heroTone, "data-main-state": mainTruth ? mainTruth.key : "",
        title: "ta 的状态",
        badge,
        value: valueText,
        sub: subText,
        meta,
        actions,
        help: "生命状态由生命总闸唯一写：睡着时其他面只收消息排队、不动模型；醒着可正常收发。系统色跟随主循环真值表：关闭/启动中/无法确认=中性，开启未跑=黄提示，出错才红，运行中且醒着=绿。闹铃支持一次性/每日；睡眠中立刻唤醒只属于主人（同一会话继续）。",
        className: "qbw-life-hero",
      },
        manageOpen
          ? h("div", { className: "qbw-life-alarm-box", "data-life-alarm-box": "1" },
            h("div", { className: "qbw-life-alarm-list" }, alarmRows),
            form)
          : null);
    }
