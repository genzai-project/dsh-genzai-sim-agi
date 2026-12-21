/* ============================================================================
 * 16d-work —— 「技能升级 · 工作」页（R36）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 这一页做「看 + 主人取消」：工作状态、待处理命令、全部活跃命令、最近完成。
 * 审批/执行仍然走命令表与 home_command；取消只是把状态标成 cancelled，不删记录、不撤已发出的消息。
 * 6 位计划码 / 12 位危险码只显示「已生成 / 过期时间 / 剩余尝试」，永不显示明文。
 * P33-R3：12 位码不再由系统生成、也不进工作提示词——页面只提示"等主人私聊发码"。
 * ========================================================================== */
    const WORK_STATE_LABELS = {
      draft: "草稿",
      reviewed: "已审阅",
      owner_approved: "已批准（旧流程）",
      planned: "已计划",
      main_approved: "已批准",
      running: "执行中",
      waiting_approval: "等关键节点",
      done: "完成",
      failed: "失败",
      cancelled: "已取消",
    };
    const WORK_LEVEL_LABELS = { 1: "1 级 · 工作区外危险", 2: "2 级 · 工作区外安全", 3: "3 级 · 工作区内" };
    // P64-R9：终态命令（完成/失败/已取消）后端不允许再取消；按钮置灰并把原因写进 title。
    const WORK_TERMINAL_STATES = ["done", "failed", "cancelled"];
    const workCancelable = (state) => !WORK_TERMINAL_STATES.includes(String(state ?? ""));
    const WORK_TARGET_LABELS = { main: "主循环", qq: "QQ", bili: "B站", work: "工作" };
    // P54-R3：命令表列（系统 / 单号 / 状态 / 有结果 / 心跳 / 年龄 / 操作）。
    // P54-R12：七列改成固定 grid 轨道，宽屏一行、1100（容器 ≤720）两行但跨行对齐；
    // 按钮/徽标 nowrap，列宽不再随内容漂移。列 key 只给 CSS grid-area 用。
    const WORK_TABLE_COLUMNS = ["系统", "单号", "状态", "有结果", "心跳", "年龄", "操作"];
    const WORK_TABLE_COLUMN_KEYS = ["sys", "id", "state", "result", "heart", "age", "actions"];
    function workTargetLabel(target) {
      return WORK_TARGET_LABELS[target] || target || "未知";
    }

    /** 结果只说人话：成功/失败 + 摘要 + 发出/失败条数 + 消息 id；不返回任何码。 */
    function workResultText(command) {
      const result = command?.result;
      if (!result) return "";
      const bits = [result.ok ? "成功" : "未成功"];
      if (result.summary) bits.push(String(result.summary).slice(0, 120));
      if (result.sent) bits.push(`发出 ${result.sent} 条`);
      if (result.failed) bits.push(`失败 ${result.failed} 条`);
      if (result.messageId) bits.push(`消息 ${String(result.messageId).slice(0, 80)}`);
      if (result.error) bits.push(String(result.error).slice(0, 160));
      return bits.join(" · ");
    }

    /** 状态徽章的色调：完成绿、失败红、等待/执行黄，其余中性。 */
    function workTone(state) {
      if (state === "done") return "ok";
      if (state === "failed") return "bad";
      if (state === "running" || state === "waiting_approval") return "warn";
      return "";
    }

    /** P54-R3：命令年龄（人话）。坏时间给「—」，不显示 NaN。 */
    function workAgeText(createdAt) {
      const t = Date.parse(String(createdAt ?? ""));
      if (!Number.isFinite(t)) return "—";
      const minutes = Math.max(0, Math.round((Date.now() - t) / 60000));
      if (minutes < 60) return `${minutes} 分钟`;
      const hours = Math.round(minutes / 60);
      if (hours < 48) return `${hours} 小时`;
      return `${Math.round(hours / 24)} 天`;
    }

    /** P54-R3：「已回收」徽标的说明：谁收的 / 阈值 / 原文保留。 */
    function workReclaimTitle(command) {
      const by = command?.reclaimedBy === "owner" ? "主人手动" : "自动";
      const limit = Number(command?.reclaimThresholdMs) > 0
        ? `${Math.round(Number(command.reclaimThresholdMs) / 60000)} 分钟`
        : "—";
      const at = command?.reclaimedAt ? fmtTime(command.reclaimedAt) : "时间未知";
      return `已回收（${by} · 阈值 ${limit} · ${at}）；原 result/summary 保留，不是失败`;
    }

    /** 码状态：只说有没有、什么时候过期、试了几次；明文永远不出现。 */
    function workCodeLines(command) {
      const lines = [];
      const approval = command.approval;
      if (approval?.approvedAt) {
        lines.push(`6 位计划码：已在 ${fmtTime(approval.approvedAt)} 批准`);
      } else if (approval?.codeExpiresAt) {
        lines.push(`6 位计划码：已生成 · ${fmtTime(approval.codeExpiresAt)} 过期 · 已试 ${approval.attempts ?? 0} 次`);
      } else {
        lines.push("6 位计划码：未生成（等工作子系统给出计划）");
      }
      if (Number(command.level) <= 2) {
        const outside = command.outsideApproval;
        // P33-R3（R-5）：12 位码不再由系统生成/写进工作会话。主人自己在 QQ 私聊发数字，
        // 桥接绑定到本命令；旧单可能还留着 outsideApproval（按旧流程生成过）。
        if (command.dangerApproved) {
          lines.push(`12 位危险码：已放行（${fmtTime(command.dangerApproved.at)}）`);
        } else if (outside?.expiresAt) {
          lines.push(`12 位危险码：旧单已生成 · ${fmtTime(outside.expiresAt)} 过期（主人私聊发回同一串）`);
        } else {
          lines.push("12 位危险码：等主人 QQ 私聊发 12 位数字（工作会话不知道码）");
        }
      }
      if (Number(command.level) === 1) {
        lines.push(command.dangerApproved
          ? `危险放行：已确认主人在场（${fmtTime(command.dangerApproved.at)}）`
          : "危险放行：还没有确认主人在场");
      }
      return lines;
    }

    function WorkCommandCard({ command, backup }) {
      const state = String(command.state ?? "");
      const pendingGates = (command.gates ?? []).filter((gate) => gate.status === "pending");
      const codeLines = workCodeLines(command);
      const stamps = Array.isArray(backup?.stamps) ? backup.stamps : [];
      const hasRollback = Boolean(command.rollback) || (command.verify?.length ?? 0) > 0;
      return h("div", { className: "qbw-card qbw-work-command" },
        h("div", { className: "qbw-work-command-head" },
          h("b", null, command.id),
          h("span", { className: "qbw-badge " + workTone(state) }, WORK_STATE_LABELS[state] || state || "未知"),
          command.reclaimed
            ? h("span", { className: "qbw-badge ok", title: workReclaimTitle(command) }, "已回收")
            : null,
          h("span", { className: "qbw-badge" }, WORK_LEVEL_LABELS[command.level] || `${command.level} 级`),
          h("span", { className: "qbw-badge" }, `风险 ${command.risk || "—"}`),
          command.taskCode ? h("span", { className: "qbw-hint" }, `代号 ${command.taskCode}`) : null),
        h("div", { className: "qbw-work-goal", title: command.goal }, command.goal || "（没有目标说明）"),
        workResultText(command)
          ? h("div", { className: "qbw-hint" }, `回写：${workResultText(command)}`)
          : null,
        command.review
          ? h("div", { className: "qbw-hint" },
            command.review.ok
              ? `审阅：通过${command.review.at ? `（${fmtTime(command.review.at)}）` : ""}`
              : `审阅：不通过${command.review.reasons?.length ? ` · ${command.review.reasons.join("；")}` : ""}`)
          : null,
        pendingGates.length
          ? h("div", { className: "qbw-warnbox", style: { margin: "var(--qbw-space-2) 0" } },
            `关键节点待批：${pendingGates.map((gate) => gate.label || gate.id).join("、")}`)
          : null,
        h("div", { className: "qbw-work-codes" },
          ...codeLines.map((line, index) => h("div", { className: "qbw-hint", key: index }, line))),
        h("div", { className: "qbw-hint" },
          stamps.length
            ? `备份：${stamps.length} 份 · 最近 ${stamps[0].name}（${stamps[0].files} 个文件）`
            : "备份：还没有备份；写前备份生成后会显示在这里"),
        command.plan
          ? h("details", { className: "qbw-work-plan" },
            h("summary", null, "看计划"),
            h("pre", null, command.plan))
          : null,
        hasRollback
          ? h("details", { className: "qbw-work-plan" },
            h("summary", null, "看回滚与验证"),
            command.rollback ? h("div", { className: "qbw-hint" }, `回滚：${command.rollback}`) : null,
            command.verify?.length ? h("div", { className: "qbw-hint" }, `验证：${command.verify.join("；")}`) : null)
          : null,
        h("div", { className: "qbw-hint" },
          `更新 ${fmtTime(command.updatedAt)} · 文件 ${command.files?.length ?? 0} 个 · 命令 ${command.commands?.length ?? 0} 条`));
    }

    function WorkTab({ qq, setQq, busy, setBusy, toast, reload, goTab }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [loading, setLoading] = useState(true);
      const [recentOpen, setRecentOpen] = useState(false);
      const [archiving, setArchiving] = useState("");
      const [cancelling, setCancelling] = useState("");
      const [reclaiming, setReclaiming] = useState("");

      const load = useCallback(async () => {
        setLoading(true);
        try {
          const r = await api("/work");
          setData(r);
          setErr(null);
        } catch (e) {
          setErr({ message: e.message, code: e.code || "", hint: e.hint || "" });
        } finally {
          setLoading(false);
        }
      }, []);
      useEffect(() => { void load(); }, [load]);

      // 归档只对已结束（完成/失败/取消）的命令开放；后端会再校验一次。
      const archiveOne = async (id) => {
        if (!(await askConfirm({
          title: `归档 ${id}？`,
          message: "会从「最近完成」移除，记录保存在归档文件里，不会丢。",
          confirmText: "归档",
        }))) return;
        setArchiving(id);
        try {
          const r = await api("/work", { method: "POST", body: { action: "archive", id } });
          toast(`✓ 已归档 ${id}${r?.archivedCount != null ? `（已归档 ${r.archivedCount} 条）` : ""}`);
          await load();
        } catch (e) {
          toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`);
        } finally {
          setArchiving("");
        }
      };

      // 取消只改状态；不撤销已发出的消息、不删记录。主人手动点，避免僵尸单一直挂着。
      const cancelOne = async (id) => {
        if (!(await askConfirm({
          title: `取消 ${id}？`,
          message: "只把状态标成「已取消」；不会删记录，也不会撤回已经发出去的消息。",
          confirmText: "取消",
        }))) return;
        setCancelling(id);
        try {
          const r = await api("/commands", { method: "POST", body: { action: "cancel", id } });
          if (r?.ok === false) throw Object.assign(new Error(r.error || "取消失败"), { hint: r.hint });
          toast(`✓ 已取消 ${id}`);
          await load();
        } catch (e) {
          toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`);
        } finally {
          setCancelling("");
        }
      };

      // P54-R3：「收」= 有结果但没人回写的僵尸单 → done(reclaimed)，保留 result/summary。
      // 走与宿主自动回收同一个函数（POST /subsystems action=reclaim）；已收过给中性提示。
      const reclaimOne = async (id) => {
        if (!(await askConfirm({
          title: `回收 ${id}？`,
          message: "只把这张单标成「已回收（done）」，result/summary 原样保留；不会删记录、不会撤回消息。",
          confirmText: "回收",
        }))) return;
        setReclaiming(id);
        try {
          const r = await api("/subsystems", { method: "POST", body: { action: "reclaim", commandId: id } });
          if (r?.ok === false) {
            if (r.code === "COMMAND_ALREADY_RECLAIMED") { toast(`已回收过 ${id}（不用再点）`); await load(); return; }
            throw Object.assign(new Error(r.error || "回收失败"), { hint: r.hint, code: r.code });
          }
          toast(`✓ 已回收 ${id}`);
          await load();
        } catch (e) {
          if (e.code === "COMMAND_ALREADY_RECLAIMED") { toast(`已回收过 ${id}（不用再点）`); await load(); return; }
          toast(`✗ ${e.message}${e.hint ? `；${e.hint}` : ""}`);
        } finally {
          setReclaiming("");
        }
      };

      if (err) {
        return h("div", { className: "qbw-card" },
          h("h4", null, "工作状态读取失败"),
          h("div", { className: "qbw-err" }, `${err.code ? `（${err.code}）` : ""}${err.message}`),
          err.hint ? h("div", { className: "qbw-hint" }, `下一步：${err.hint}`) : null,
          h("div", { className: "qbw-actions" },
            h(Btn, { onClick: load, disabled: loading }, loading ? "读取中…" : "重试"),
            goTab ? h(Btn, { kind: "qbw-btn2", onClick: () => goTab("characters") }, "去角色卡") : null));
      }
      if (!data && loading) {
        return h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "读取工作状态…"));
      }

      const status = data?.status ?? {};
      const counts = data?.counts ?? {};
      const paths = data?.paths ?? {};
      const commands = Array.isArray(data?.commands) ? data.commands : [];
      const allCommands = Array.isArray(data?.allCommands) ? data.allCommands : [];
      const recent = Array.isArray(data?.recent) ? data.recent : [];
      const backupRows = Array.isArray(data?.backups) ? data.backups : [];
      const backupByTask = new Map(backupRows.map((row) => [row.taskId, row]));
      const backupStamps = backupRows.reduce((sum, row) => sum + (row.stamps?.length ?? 0), 0);
      const reviewed = commands.filter((item) => item.state === "reviewed").length;
      const planned = commands.filter((item) => item.state === "planned").length;
      // P54-R3：真的可收的行数（后端用 reclaimDecision 只读判定，不是每行都显示「收」）。
      const reclaimableCount = allCommands.filter((item) => item.reclaimable === true).length;
      const stateText = !status.enabled
        ? "已关闭"
        : status.running
          ? `执行中${status.phase ? ` · ${status.phase}` : ""}`
          : status.armed
            ? "已开启，等任务"
            : "已开启";
      const stateTone = !status.enabled ? normalizeStatusTone("off") : status.error ? "bad" : status.running ? "good" : status.armed ? "warn" : "";

      // P45-R8 五面同构：工作面的“我在做什么 / 我需要什么 / 最近事件”，只用命令表真实数据。
      const workDoing = [
        status.taskId
          ? { key: "task", tag: "任务", tone: "ok", title: `当前任务 ${status.taskId}`, detail: `阶段 ${status.phase || "execute"} · 完成后回写命令表` }
          : { key: "idle", tag: "空闲", title: status.enabled ? "没有正在跑的任务" : "工作子系统已关闭", detail: status.enabled ? "主循环把草案写进命令表后才会有活" : "去「开关」页打开后才会接单" },
        { key: "commands", tag: "命令", title: `待处理命令 ${commands.length} 条`, detail: `已审阅 ${reviewed} · 已计划 ${planned}`, tone: commands.length ? "warn" : "" },
      ];
      const workNeeds = [];
      if (Number(counts.pendingGates) > 0) {
        workNeeds.push({ key: "gates", tag: "关键节点", title: `${counts.pendingGates} 个关键节点等主循环`, detail: "工作会停下来等批准；这里只读，不会替你点", tone: "warn" });
      }
      if (reviewed > 0) workNeeds.push({ key: "reviewed", tag: "待计划", title: `已审阅 ${reviewed} 条还没有计划`, detail: "主循环审核后才会出计划", tone: "warn" });
      if (planned > 0) workNeeds.push({ key: "planned", tag: "待码", title: `已计划 ${planned} 条等 6 位码`, detail: "码只在工作会话里，主人看过再告诉角色", tone: "warn" });
      const workEvents = recent.slice(0, 3).map((command) => ({
        key: command.id,
        time: (() => {
          const value = command.updatedAt;
          if (!value) return "—";
          try { return new Date(value).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }); } catch { return fmtTime(value); }
        })(),
        what: `${command.id} · ${(command.goal || "（没有目标说明）").slice(0, 48)}`,
        tag: WORK_STATE_LABELS[command.state] || command.state,
        tone: command.state === "done" ? "ok" : command.state === "failed" ? "bad" : "",
      }));
      const workFaceBoard = h(FaceBoard, { doing: workDoing, needs: workNeeds, events: workEvents });

      return h("div", { className: "qbw-work-page" },
        h("div", { className: "qbw-status-grid qbw-face-strip" },
          h(StatusCard, {
            title: "运行状态",
            value: stateText,
            sub: status.error
              || (status.taskId ? `任务 ${status.taskId}${status.sessionId ? ` · 会话 ${status.sessionId}` : ""}` : `待处理 ${counts.active ?? 0} 条命令`),
            tone: stateTone,
            actions: [h(Btn, { kind: "qbw-btn2", onClick: load, disabled: loading }, loading ? "读取中…" : "刷新")],
          }),
          h(StatusCard, {
            title: "待你处理",
            value: counts.pendingGates ? `${counts.pendingGates} 个关键节点` : `${counts.active ?? 0} 条进行中`,
            sub: `已审阅 ${reviewed} · 已计划 ${planned} · 历史 ${counts.recent ?? 0} 条`,
            tone: counts.pendingGates ? "warn" : "",
          }),
          h(StatusCard, {
            title: "工作区与备份",
            value: `备份 ${backupStamps} 份`,
            sub: paths.workRoot || "工作区路径未返回",
            tone: backupStamps ? "good" : "",
          }),
          h(StatusCard, {
            title: "工作开关",
            value: status.enabled ? "开" : "关",
            sub: status.enabled
              ? (status.running ? `执行中${status.phase ? ` · ${status.phase}` : ""}` : "按批准的计划推进；任务由主循环派进命令表")
              : "关着不接单、不派新任务；会话保留",
            tone: status.enabled ? (status.running ? "good" : "warn") : normalizeStatusTone("off"),
          })),

        // ①.5 五面骨架：我在做什么 / 我需要什么 / 最近事件；空块不渲染。
        workFaceBoard,

        status.budgetPaused
          ? h("div", { className: "qbw-warnbox" },
            "工作额度到顶：正在跑的回合会跑完，新的任务和下一阶段先不派。去「用量与额度」把「工作」的额度调高后，下一次检查会自动继续。")
          : null,

        h("div", { className: "qbw-card" },
          h("div", { className: "qbw-work-head" },
            h("h4", null, "命令表（全部系统） ",
              h("span", { className: "qbw-badge " + (allCommands.length ? "warn" : "") }, `${allCommands.length} 条`),
              reclaimableCount > 0
                ? h("span", { className: "qbw-badge ok" }, `可收 ${reclaimableCount}`)
                : null),
            h(HoverHint, {
              label: "命令表说明",
              text: "含 QQ / B站 / 主循环 / 工作 / 画画的活跃命令。列：系统 / 单号 / 状态 / 有结果 / 心跳 / 年龄 / 操作。「收」只对「有结果但长时间没回写」的单出现，收回后保留原 result；取消只改状态，都不删记录。",
            })),
          allCommands.length
            ? h("div", { className: "qbw-work-list" },
              // 表头：七列走同一套 grid 轨道；≤720 容器两行，列仍跨行对齐，不横向滚动。
              h("div", { className: "qbw-work-command-head qbw-work-table-head", "aria-hidden": "true" },
                ...WORK_TABLE_COLUMNS.map((label, index) => h("span", {
                  key: label,
                  className: "qbw-hint qbw-work-c-" + WORK_TABLE_COLUMN_KEYS[index],
                }, label))),
              ...allCommands.map((command) => h("div", { key: command.id, className: "qbw-work-recent" },
                h("div", { className: "qbw-work-command-head qbw-work-table-row" },
                  h("span", { className: "qbw-badge qbw-work-c-sys", title: `系统：${workTargetLabel(command.target)}` }, workTargetLabel(command.target)),
                  h("b", {
                    className: "qbw-work-c-id",
                    title: `单号：${command.id}`,
                  }, command.id),
                  h("span", { className: "qbw-work-c-state" },
                    h("span", {
                      className: "qbw-badge " + workTone(command.state),
                      title: `状态：${WORK_STATE_LABELS[command.state] || command.state}`,
                    }, WORK_STATE_LABELS[command.state] || command.state),
                    command.reclaimed
                      ? h("span", { className: "qbw-badge ok", title: workReclaimTitle(command) }, "已回收")
                      : null),
                  h("span", {
                    className: "qbw-hint qbw-work-c-result",
                    title: command.resultSummary ? `有结果：${command.resultSummary}` : "还没有回写结果",
                  }, `结果 ${command.resultSummary ? "有" : "—"}`),
                  h("span", {
                    className: "qbw-hint qbw-work-c-heart",
                    title: command.lastHeartbeatAt ? `最近心跳：${fmtTime(command.lastHeartbeatAt)}` : "没有心跳记录（执行方还没报到）",
                  }, `心跳 ${command.lastHeartbeatAt ? fmtTime(command.lastHeartbeatAt) : "—"}`),
                  h("span", {
                    className: "qbw-hint qbw-work-c-age",
                    title: command.createdAt ? `创建：${fmtTime(command.createdAt)}` : "创建时间未知",
                  }, `年龄 ${workAgeText(command.createdAt)}`),
                  h("span", { className: "qbw-work-table-actions qbw-work-c-actions" },
                    command.reclaimable
                      ? h(Btn, {
                        kind: "qbw-btn3",
                        disabled: !!reclaiming,
                        title: `回收 ${command.id}：running→done，保留 result/summary；不是失败`,
                        onClick: () => reclaimOne(command.id),
                      }, reclaiming === command.id ? "回收中…" : "收")
                      : null,
                    h(Btn, {
                      kind: "qbw-btn2",
                      disabled: !!cancelling || !workCancelable(command.state),
                      title: workCancelable(command.state)
                        ? `取消 ${command.id}：只改状态，不删记录`
                        : `已经是「${WORK_STATE_LABELS[command.state] || command.state}」，不能再取消`,
                      onClick: () => cancelOne(command.id),
                    }, cancelling === command.id ? "取消中…" : "取消"))),
                h("div", { className: "qbw-work-goal", title: command.goal }, command.goal || "（没有目标说明）"),
                command.reclaimed
                  ? h("div", { className: "qbw-hint", title: workReclaimTitle(command) }, workReclaimTitle(command))
                  : null,
                workResultText(command)
                  ? h("div", { className: "qbw-hint" }, `回写：${workResultText(command)}`)
                  : null)))
            : h(EmptyState, {
              title: "没有活跃命令。",
              when: "主循环把草案写进命令表、或工作开始执行后，活跃命令会出现在这里。",
            })),

        h("div", { className: "qbw-card" },
          h("div", { className: "qbw-work-head" },
            h("h4", null, "待处理命令 ",
              h("span", { className: "qbw-badge " + (commands.length ? "warn" : "") }, `${commands.length} 条`)),
            h(HoverHint, {
              label: "工作命令说明",
              text: "工作只做被批准的事：先审阅，再出计划，主循环用 6 位计划码批准；1/2 级还要主人在 QQ 私聊发 12 位码（1 级再确认主人在场）。关键节点会停下来等主循环。这里只读，不会替你点任何批准。",
            })),
          commands.length
            ? h("div", { className: "qbw-work-list" }, ...commands.map((command) => h(WorkCommandCard, { key: command.id, command, backup: backupByTask.get(command.id) })))
            : h("div", { className: "qbw-hint" }, status.enabled
              ? "没有待处理命令。主循环把草案写进命令表后，会在这里出现。"
              : "工作子系统已关闭。去「开关」页打开后，主循环写出的命令才会被执行。")),

        h("div", { className: "qbw-card" },
          h("div", {
            className: "qbw-work-head is-toggle",
            role: "button", tabIndex: 0,
            "aria-expanded": recentOpen ? "true" : "false",
            onClick: () => setRecentOpen((v) => !v),
            onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setRecentOpen((v) => !v); } },
          },
            h("span", { className: "qbw-admin-arrow", "aria-hidden": "true" }, recentOpen ? "▾" : "▸"),
            h("h4", null, "最近完成 ",
              h("span", { className: "qbw-badge" }, `${recent.length} 条`)),
            counts.archived ? h("span", { className: "qbw-hint" }, `已归档 ${counts.archived} 条`) : null,
            h(HoverHint, { label: "最近完成说明", text: "只列已经结束（完成 / 失败 / 取消）的工作命令；点「归档」会把记录移进 commands-archive.json，命令表里不再显示。默认折叠。" })),
          recentOpen
            ? (recent.length
              ? h("div", { className: "qbw-work-list" },
                ...recent.map((command) => h("div", { className: "qbw-work-recent", key: command.id },
                  h("div", { className: "qbw-work-command-head" },
                    h("b", null, command.id),
                    h("span", { className: "qbw-badge " + workTone(command.state) }, WORK_STATE_LABELS[command.state] || command.state),
                    command.reclaimed
                      ? h("span", { className: "qbw-badge ok", title: workReclaimTitle(command) }, "已回收")
                      : null,
                    h("span", { className: "qbw-hint" }, fmtTime(command.updatedAt)),
                    h("span", { style: { marginLeft: "auto" } },
                      h(Btn, {
                        kind: "qbw-btn3",
                        disabled: !!archiving,
                        title: "归档这条：从命令表移除，记录保留在 commands-archive.json",
                        onClick: () => archiveOne(command.id),
                      }, archiving === command.id ? "归档中…" : "归档"))),
                  h("div", { className: "qbw-work-goal", title: command.goal }, command.goal || "（没有目标说明）"),
                  workResultText(command)
                    ? h("div", { className: "qbw-hint" }, `回写：${workResultText(command)}`)
                    : null)))
              : h("div", { className: "qbw-hint" }, "还没有结束的工作任务。"))
            : null),

        h(AdvancedSettings, {
          title: "详细设置",
          note: "模型、工作区、验证码有效期与超时；默认折叠，改完点底部保存条保存",
          // P64-R9：提示词入口进组头（同 QQ/B站 的「改提示词」），不再单独占一张卡/一行。
          actions: goTab
            ? h(Btn, {
              kind: "qbw-btn3",
              onClick: () => goTab("characters"),
              title: "工作的提示词段（任务单/阶段/验证码/回写/边界）已移到「角色之家 → 角色卡 → 提示词注入」。",
            }, "改提示词")
            : null,
        },
          h(Module, {
            title: "模型与思考强度",
            note: "工作子系统自己的模型/强度；建议 low，复杂任务再调高",
            risk: "med", defaultOpen: true,
          }, h(ModelSettingsCard, { cfg: qq, set: setQq, busy, toast, reload, subsystem: "work", label: "工作" })),
          h(FieldGroups, {
            groups: WORK_FIELDS,
            cfg: qq ?? {},
            set: setQq,
            categories: [{ title: "工作设置", members: null }],
          })),

        data?.readError
          ? h("div", { className: "qbw-warnbox" }, `命令表读取有异常：${data.readError}`)
          : null);
    }
