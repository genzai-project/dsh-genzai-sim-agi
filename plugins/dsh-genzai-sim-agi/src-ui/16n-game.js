/* ============================================================================
 * 16n-game —— 「游戏」页（P80-S9，第七子系统，实验、默认关）。
 *
 * 她这一面在游戏里：队友 / 参谋 / 观赏三档，同一时间只陪玩一局（MC 或 Mindustry）。
 * 页面只做三件事：**看状态**、**主人起停/切换**、**改游戏面设置**；
 * 不自动连接、不自动起游戏、不替主人打（不代打、不操控玩家本体、不 PvP、不用现有存档）。
 *
 * 数据来源只有一个：GET /api/game（主人控制面，lib/routes/game.js）。
 *   · 起停/切换/设置 → POST /api/game {action:start|stop|switch|settings|recap}
 *   · 没接线（宿主还没注入运行时）= 503 GAME_NOT_WIRED；角色/渠道令牌 = 403 GAME_OWNER_ONLY；
 *     复盘没实现 = 501 GAME_RECAP_NOT_IMPLEMENTED —— 三种都**原样显示** code/error/hint，不翻译成「网络错误」。
 * 页面不读 data/、不碰存档、不打印 token；原因里的本机绝对路径一律抹成 <本机路径>。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    /** 两张游戏卡（顺序 = 计划里的 mc → mindustry；端口是探活真值，不是可配置项）。 */
    const GAME_CARD_DEFS = [
      { id: "mc", name: "Minecraft", short: "MC", port: 8765, preset: "genzai-game-mc", hint: "走 Numen 伴生模组；读 guide/同伴，能说、能看、能按边界动" },
      { id: "mindustry", name: "Mindustry", short: "Mindustry", port: 17800, preset: "genzai-game-mindustry", hint: "走伴生网关；简报/状态/画面，动作按白名单" },
    ];
    /** 三档身份：默认队友。她永远不接管主人的角色。 */
    const GAME_MODE_DEFS = [
      { id: "teammate", label: "队友", hint: "跟主人一起玩：能说、能看、能在允许范围里动 ta 自己的单位/建筑；不碰主人的角色" },
      { id: "advisor", label: "参谋", hint: "只看与建议：读简报/画面、说话、给方案；不动任何单位/建筑" },
      { id: "spectator", label: "观赏", hint: "只在一旁看：偶尔说一句，不发言打扰，不动手" },
    ];
    const GAME_MODE_LABELS = { teammate: "队友", advisor: "参谋", spectator: "观赏" };

    /** 上页面的原因要能看：抹掉绝对路径 / Bearer / sk- 这类东西，再截断。 */
    function gameSafeText(text, max = 120) {
      let out = String(text ?? "")
        .replace(/[A-Za-z]:\\[^\s"'，；、）)]+/g, "<本机路径>")
        .replace(/\/(?:Users|home)\/[^\s"'，；、）)]+/g, "<本机路径>")
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***")
        .replace(/\bsk-[A-Za-z0-9._-]+/g, "sk-***")
        .replace(/\s+/g, " ")
        .trim();
      const limit = Math.max(8, Number(max) || 120);
      if (out.length > limit) out = `${out.slice(0, limit - 1)}…`;
      return out;
    }

    /** 游戏名（未知 id 原样显示，不猜）。 */
    function gameNameOf(id) {
      const hit = GAME_CARD_DEFS.find((row) => row.id === String(id || ""));
      return hit ? hit.name : String(id || "");
    }
    function gameShortOf(id) {
      const hit = GAME_CARD_DEFS.find((row) => row.id === String(id || ""));
      return hit ? hit.short : String(id || "");
    }
    function gameModeOf(value) {
      const raw = String(value || "").trim().toLowerCase();
      return GAME_MODE_LABELS[raw] ? raw : "teammate";
    }

    /** 毫秒 → 「1 小时 12 分」/「9 分钟」/「—」。 */
    function gameDurationText(ms) {
      const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
      if (!total) return "—";
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      if (hours > 0) return `${hours} 小时 ${minutes} 分`;
      if (minutes > 0) return `${minutes} 分钟`;
      return `${total} 秒`;
    }

    /** 页面上的运行态：disabled / unwired / idle / running（+ loading / error 两个诚实态）。 */
    function gameRuntimeStateOf(data, err) {
      if (err && String(err.code || "") === "GAME_NOT_WIRED") {
        return { key: "unwired", label: "未接线", tone: "", detail: "宿主还没把游戏运行时接上；起停会回 503 GAME_NOT_WIRED" };
      }
      if (!data) {
        if (err) return { key: "error", label: "读不到状态", tone: "warn", detail: gameSafeText(err.error || "") };
        return { key: "loading", label: "正在读取…", tone: "", detail: "" };
      }
      const status = data.status && typeof data.status === "object" ? data.status : {};
      const settings = data.settings && typeof data.settings === "object" ? data.settings : {};
      if (status.available === false) {
        return {
          key: "unwired", label: "未接线", tone: "",
          detail: `${gameSafeText(status.code || "GAME_NOT_WIRED", 40)}：${gameSafeText(status.error || "宿主还没接上游戏运行时", 120)}`,
        };
      }
      if (settings.enabled !== true) {
        return { key: "disabled", label: "已关闭（默认）", tone: "", detail: "游戏面默认关：关着就不会检测、不会启动任何游戏；打开总开关后才谈得上陪玩" };
      }
      const active = String(status.activeGame || "").trim();
      if (active) {
        return {
          key: "running", label: `运行中 · ${gameShortOf(active)}`, tone: "good",
          detail: `会话 ${status.sessionId || "—"} · 同一时间只陪玩一局`,
        };
      }
      return { key: "idle", label: "已开启，没在玩", tone: "", detail: "开关开着，但没有会话；点游戏卡上的「启动」才会起（这里不会自动起）" };
    }

    /** 一张游戏卡的探活/会话/端口摘要（没测过就说没测过，不冒充离线）。 */
    function gameCardStateOf(data, gameId) {
      const status = data?.status && typeof data.status === "object" ? data.status : {};
      const rows = Array.isArray(status.games) ? status.games : [];
      const slot = rows.find((row) => String(row?.id || "") === gameId) || {};
      const active = String(status.activeGame || "") === gameId;
      const probed = Number(status.lastDetectAt) > 0;
      const listening = slot.listening === true;
      const port = Number(slot.port) || (GAME_CARD_DEFS.find((row) => row.id === gameId)?.port ?? 0);
      const detected = probed ? (listening ? "online" : "offline") : "unknown";
      const detectText = detected === "online"
        ? `在线（${port} 端口在听）`
        : detected === "offline"
          ? `离线（${port} 端口没开${slot.reason ? `：${gameSafeText(slot.reason, 40)}` : ""}）`
          : `没测过（点「检测一下」；${port} 端口）`;
      return {
        active, detected, port, probed, listening,
        sessionId: active ? String(status.sessionId || "") : String(slot.sessionId || ""),
        detectText,
        sessionText: active
          ? `在陪玩 · ${gameDurationText(status.uptimeMs)}`
          : (slot.sessionId ? `上次会话 ${slot.sessionId}（已结束）` : "没有会话"),
      };
    }

    /** GET /api/game 的 settings → 页面草稿（只取页面能改的那几项，其余原样留着）。 */
    function gameSettingsDraftOf(data) {
      const src = data?.settings && typeof data.settings === "object" ? data.settings : {};
      const priority = Array.isArray(src.activePriority) ? src.activePriority.filter((id) => GAME_CARD_DEFS.some((row) => row.id === id)) : [];
      const allowed = Array.isArray(src.allowedGames) ? src.allowedGames.filter((id) => GAME_CARD_DEFS.some((row) => row.id === id)) : [];
      return {
        enabled: src.enabled === true,
        autoStartOnDetect: src.autoStartOnDetect === true,
        recapOnClose: src.recapOnClose === true,
        allowedGames: allowed.length ? allowed : GAME_CARD_DEFS.map((row) => row.id),
        activePriority: priority.length ? priority : GAME_CARD_DEFS.map((row) => row.id),
        maxSessionMinutes: Number(src.maxSessionMinutes) || 180,
        idleStopMinutes: Number(src.idleStopMinutes) || 10,
      };
    }
    function gameSettingsEqual(a, b) {
      return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    }
    /** 优先顺序 = 谁先玩：把选中的那个排到最前，另一个自然第二（只有两个游戏）。 */
    function gamePriorityWithFirst(current, first) {
      const rest = (Array.isArray(current) ? current : []).filter((id) => id !== first);
      return [first, ...rest];
    }

    /** 小标签（卡头一行状态，不进 tab 焦点）。 */
    function gameChip(text, tone = "") {
      return h("span", { className: `qbw-badge ${tone}`.trim() }, text);
    }

    function GameTab({ toast, goTab }) {
      useStyleOnce();
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState("");
      const [draft, setDraft] = useState(null);
      const [actionErr, setActionErr] = useState(null);
      const [recap, setRecap] = useState(null);
      const notify = (text) => { try { toast?.(text); } catch {} };

      const load = useCallback(async () => {
        setBusy("load");
        try {
          const next = await api("/game");
          setData(next);
          setDraft(gameSettingsDraftOf(next));
          setErr(null);
          if (next?.status?.available === false) {
            setErr({ code: String(next.status.code || "GAME_NOT_WIRED"), error: String(next.status.error || "游戏运行时还没接到宿主"), hint: "" });
          }
        } catch (error) {
          setErr({ code: String(error?.code || ""), error: String(error?.message || "读取失败"), hint: String(error?.hint || "") });
        } finally {
          setBusy("");
        }
      }, []);
      useEffect(() => { void load(); }, [load]);

      /** 所有写操作走同一处：失败把 code/error/hint 原样放进页面，不静默吞、不假成功。 */
      const post = async (label, body) => {
        setBusy(label);
        setActionErr(null);
        try {
          return await api("/game", { method: "POST", body });
        } catch (error) {
          const info = {
            scope: label,
            code: String(error?.code || ""),
            error: String(error?.message || "操作失败"),
            hint: String(error?.hint || ""),
          };
          setActionErr(info);
          notify(`✗ ${info.code ? `${info.code} · ` : ""}${info.error}`);
          return null;
        } finally {
          setBusy("");
        }
      };

      const refreshAfter = async (reply) => {
        if (reply && reply.status && typeof reply.status === "object") {
          setData((prev) => ({ ...(prev || {}), status: reply.status, settings: prev?.settings }));
        }
        if (reply && reply.settings && typeof reply.settings === "object") {
          setData((prev) => ({ ...(prev || {}), settings: reply.settings, status: prev?.status }));
          setDraft(gameSettingsDraftOf({ settings: reply.settings }));
        }
        await load();
      };

      const detect = async () => {
        const reply = await post("detect", { action: "detect" });
        if (reply) { notify("✓ 探测完成（只读探活，不会启动游戏）"); await refreshAfter(reply); }
      };
      const start = async (gameId) => {
        const okay = await askConfirm({
          title: `开始陪玩 ${gameShortOf(gameId)}？`,
          message: "会用当前角色起一个新会话，并让 ta 以「队友」身份进游戏。\n\n请用**新建测试存档**，不要用主人现有存档；页面不会自动连、也不会自动起游戏。",
          confirmText: "启动",
        });
        if (!okay) return;
        const reply = await post(`start:${gameId}`, { action: "start", game: gameId });
        if (reply) { notify(`✓ 已请求启动 ${gameShortOf(gameId)}`); await refreshAfter(reply); }
      };
      const stop = async (gameId) => {
        const okay = await askConfirm({
          title: "停止这一局？",
          message: "只停会话，不改存档；打开「结束时写复盘」的话会顺手写一条摘要（现在复盘接口还没接上就会如实报未实现）。",
          confirmText: "停止",
          danger: true,
        });
        if (!okay) return;
        const reply = await post("stop", { action: "stop", ...(gameId ? { game: gameId } : {}) });
        if (reply) { notify("✓ 已请求停止"); await refreshAfter(reply); }
      };
      const switchTo = async (gameId) => {
        const okay = await askConfirm({
          title: `换到 ${gameShortOf(gameId)}？`,
          message: "同一时间只陪玩一局：会先停掉现在这局（保留摘要），再起新的。",
          confirmText: "切换",
          danger: true,
        });
        if (!okay) return;
        const reply = await post(`switch:${gameId}`, { action: "switch", game: gameId });
        if (reply) { notify(`✓ 已请求切到 ${gameShortOf(gameId)}`); await refreshAfter(reply); }
      };
      const doRecap = async () => {
        try {
          setBusy("recap");
          setActionErr(null);
          const reply = await api("/game", { method: "POST", body: { action: "recap", save: true } });
          setRecap({ ok: reply?.ok !== false, code: String(reply?.code || ""), error: String(reply?.error || ""), hint: String(reply?.hint || ""), at: Date.now() });
          await load();
        } catch (error) {
          setRecap({
            ok: false, code: String(error?.code || ""), error: String(error?.message || "复盘失败"),
            hint: String(error?.hint || ""), at: Date.now(),
          });
        } finally {
          setBusy("");
        }
      };
      const saveSettings = async () => {
        if (!draft) return;
        if (!Array.isArray(draft.allowedGames) || !draft.allowedGames.length) {
          setActionErr({ scope: "settings", code: "GAME_NO_ALLOWED", error: "至少留一个允许的游戏", hint: "两个都不勾等于关掉游戏面，请直接关总开关" });
          return;
        }
        const reply = await post("settings", { action: "settings", settings: { ...draft } });
        if (reply) { notify("✓ 游戏设置已保存"); await refreshAfter(reply); }
      };

      const status = data?.status && typeof data.status === "object" ? data.status : {};
      const state = gameRuntimeStateOf(data, err);
      const mode = gameModeOf(status.mode);
      const activeGame = String(status.activeGame || "").trim();
      const settingsNow = gameSettingsDraftOf(data);
      const dirty = Boolean(draft) && !gameSettingsEqual(draft, settingsNow);
      const unwired = state.key === "unwired" || Boolean(err && err.code === "GAME_NOT_WIRED");
      const enabled = draft ? draft.enabled === true : settingsNow.enabled === true;
      const presetOf = (gameId) => {
        const map = data?.settings?.presetByGame && typeof data.settings.presetByGame === "object" ? data.settings.presetByGame : {};
        return String(map[gameId] || (GAME_CARD_DEFS.find((row) => row.id === gameId)?.preset ?? ""));
      };

      // ① 顶部：现在怎样。默认关就把话说死（实验、默认关），不暗示可用。
      const hero = h(StatusHero, {
        id: "game",
        title: "游戏 · 现在",
        badge: { text: state.label, tone: state.tone },
        tone: state.tone,
        value: activeGame ? `${gameNameOf(activeGame)}` : (unwired ? "未接线" : "没有在玩"),
        sub: state.detail,
        meta: [
          { label: "开关", value: enabled ? "已打开" : "关着（默认）" },
          { label: "身份", value: GAME_MODE_LABELS[mode] || "队友" },
          { label: "会话", value: String(status.sessionId || "—") },
          { label: "时长", value: activeGame ? gameDurationText(status.uptimeMs) : "—" },
          { label: "最近错误", value: status.error ? gameSafeText(status.error, 60) : "无" },
        ],
        actions: [
          h(Btn, {
            key: "detect", kind: "qbw-btn2", disabled: busy === "detect" || unwired,
            title: "只读探活 8765 / 17800：不会连接游戏、不会启动任何东西",
            "data-game-action": "detect",
            onClick: detect,
          }, busy === "detect" ? "检测中…" : "检测一下"),
          h(Btn, {
            key: "start-priority", disabled: Boolean(busy) || unwired,
            title: "启动优先游戏（设置里的第一顺位）；会先确认一次",
            "data-game-action": "start:priority",
            onClick: () => { void start((draft?.activePriority ?? settingsNow.activePriority)[0]); },
          }, activeGame ? "重开优先游戏" : "启动优先游戏"),
          h(Btn, {
            key: "stop", kind: "qbw-btn2", disabled: Boolean(busy) || unwired || !activeGame,
            title: activeGame ? "停掉当前会话（不改存档）" : "现在没有会话",
            "data-game-action": "stop",
            onClick: () => { void stop(activeGame); },
          }, busy === "stop" ? "停止中…" : "停止"),
          h(Btn, {
            key: "refresh", kind: "qbw-btn3", disabled: busy === "load",
            title: "重新读一次 /api/game（不发任何写请求）",
            onClick: () => { void load(); },
          }, busy === "load" ? "刷新中…" : "刷新"),
        ],
        "data-game-state": state.key,
        "data-game-runtime": state.key,
      });

      // ② 未接线 / 读不到：把 503 的人话放在最显眼处（不是「网络错误」）。
      const errorBar = !err ? null : h(ErrorBar, {
        message: err.code === "GAME_NOT_WIRED"
          ? "游戏接口还没接上宿主（503 GAME_NOT_WIRED）"
          : `读取游戏状态失败${err.code ? `（${err.code}）` : ""}`,
        hint: gameSafeText(err.error, 160) || "宿主还没把游戏运行时接上；接上后这一页才有状态可看。",
        onRetry: () => { void load(); },
      });

      const actionBar = !actionErr ? null : h(ErrorBar, {
        message: `${actionErr.code || "GAME_FAILED"} · ${gameSafeText(actionErr.error, 120)}`,
        hint: actionErr.hint ? gameSafeText(actionErr.hint, 160) : "原样显示服务端的错误；页面不会自己重试、不会假装成功。",
        onRetry: actionErr.scope === "settings" ? () => { void saveSettings(); } : null,
      });

      // ③ 两张对称的游戏卡：端口/探活、会话、启动/停止/切换，加一句「用新测试存档」。
      const gameCard = (def) => {
        const info = gameCardStateOf(data, def.id);
        return h(InfoCard, {
          key: def.id,
          id: `game-${def.id}`,
          title: `${def.name} · ${info.port}`,
          summary: info.detected === "online" ? "在线" : info.detected === "offline" ? "离线" : "没测过",
          help: def.hint,
          actions: gameChip(info.active ? "在陪玩" : "没在陪玩", info.active ? "ok" : ""),
        },
          [
            h("div", { key: "kv", className: "qbw-game-kv" },
              h("div", { className: "qbw-game-kv-row" },
                h("span", { className: "qbw-hint" }, "探活"),
                h("b", { "data-game-card": def.id, "data-game-detected": info.detected, "data-game-port": String(info.port) }, info.detectText)),
              h("div", { className: "qbw-game-kv-row" },
                h("span", { className: "qbw-hint" }, "会话"),
                h("b", { "data-game-session": def.id }, info.sessionText)),
              h("div", { className: "qbw-game-kv-row" },
                h("span", { className: "qbw-hint" }, "预设"),
                h("b", null, presetOf(def.id) || "—"))),
            h("div", { key: "save", className: "qbw-game-note" },
              "用新测试存档，不碰现有存档：进游戏前新建一个测试世界/沙盒图；ta 不会存档、不会删档。"),
            h("div", { key: "acts", className: "qbw-game-card-actions" },
              h(Btn, {
                kind: "qbw-btn", disabled: Boolean(busy) || unwired || info.active,
                title: info.active ? "已经在陪玩这个游戏" : `启动 ${def.short}（会先确认）`,
                "data-game-action": `start:${def.id}`,
                onClick: () => { void start(def.id); },
              }, info.active ? "在这局里" : "启动"),
              h(Btn, {
                kind: "qbw-btn2", disabled: Boolean(busy) || unwired || !info.active,
                title: info.active ? "停掉这局" : "这个游戏没有会话",
                "data-game-action": `stop:${def.id}`,
                onClick: () => { void stop(def.id); },
              }, "停止"),
              h(Btn, {
                kind: "qbw-btn3", disabled: Boolean(busy) || unwired || !activeGame || info.active,
                title: activeGame ? `先停 ${gameShortOf(activeGame)}，再切到 ${def.short}` : "现在没有会话可切",
                "data-game-action": `switch:${def.id}`,
                onClick: () => { void switchTo(def.id); },
              }, "换到这局")),
          ]);
      };

      // ④ 会话面板：三档身份 + 她最近在游戏里说了什么/做了什么（没有接口就如实说）。
      const brief = status.lastBrief && typeof status.lastBrief === "object"
        ? gameSafeText(status.lastBrief.summary || status.lastBrief.text || status.lastBrief.title || "", 160)
        : "";
      const sessionCard = h(InfoCard, {
        key: "session",
        id: "game-session",
        title: "这一局",
        summary: `${GAME_MODE_LABELS[mode] || "队友"} · ${activeGame ? gameShortOf(activeGame) : "没在玩"}`,
        help: "三档身份的边界：队友能说/能看/能按允许范围动 ta 自己的单位；参谋只给建议；观赏只看。任何一档都不代打、不操控玩家本体、不 PvP。",
      },
        [
          h("div", { key: "modes", className: "qbw-game-modes", "data-game-mode": mode },
            ...GAME_MODE_DEFS.map((row) => h("div", {
              key: row.id,
              className: "qbw-game-mode" + (row.id === mode ? " on" : ""),
            },
              h("b", null, row.label),
              row.id === mode ? gameChip("当前", "ok") : null,
              h("span", { className: "qbw-hint" }, row.hint)))),
          h("div", { key: "ev", className: "qbw-game-ev", "data-game-events": brief ? "brief" : "unwired" },
            brief
              ? h("div", { className: "qbw-game-ev-line" }, h("b", null, "最近简报："), brief)
              : h("div", { className: "qbw-game-ev-line" },
                h("b", null, "ta 最近在游戏里做了什么："),
                "接口未接 —— /api/game 还没带事件流/聊天（这些只在游戏会话的 game_events / game_say 里）；这里不编。")),
          h("div", { key: "idle", className: "qbw-hint" },
            `空闲 ${gameDurationText(status.idleMs)} 就自动停（设置里 ${settingsNow.idleStopMinutes} 分钟）；单局最多 ${settingsNow.maxSessionMinutes} 分钟。`),
        ]);

      // ⑤ 复盘：现在接口还没实现 —— 501 的人话，不写「已完成」。
      const recapFailed = recap && recap.ok === false;
      const recapNotImplemented = recapFailed && String(recap.code || "") === "GAME_RECAP_NOT_IMPLEMENTED";
      const recapCard = h(InfoCard, {
        key: "recap",
        id: "game-recap",
        title: "复盘与记忆",
        summary: draft?.recapOnClose === false ? "结束时写复盘：关" : "结束时写复盘：开",
        help: "关会话时按开关写一条摘要（分数/高光/问题），再用现有 home_memory_deep 记进长期记忆；不存原始事件流、不存聊天原文。接口没实现时如实显示 501。",
        actions: h(Btn, {
          kind: "qbw-btn2", disabled: Boolean(busy) || unwired,
          title: "试着让后端现在写一条复盘（没实现会回 501 GAME_RECAP_NOT_IMPLEMENTED）",
          "data-game-action": "recap",
          onClick: () => { void doRecap(); },
        }, busy === "recap" ? "复盘生成中…" : "现在写一条"),
      },
        [
          h("div", {
            key: "state", className: "qbw-game-recap",
            "data-game-recap": recap ? (recapNotImplemented ? "not-implemented" : recap.ok ? "ok" : "failed") : "idle",
          },
            recap
              ? (recapNotImplemented
                ? h("div", null,
                  h("b", null, "复盘还没实现（501 GAME_RECAP_NOT_IMPLEMENTED）"),
                  h("span", { className: "qbw-hint" },
                    "人话：这一版的游戏骨架把复盘入口留好了，但还没有真正的复盘内容——现在关会话不会写文件，也不会写进记忆。等游戏适配那一步接上后，这里会显示最近一局的摘要。刚才那句提示不是「已写完」。"))
                : recap.ok
                  ? h("div", null,
                    h("b", null, "复盘完成"),
                    h("span", { className: "qbw-hint" }, gameSafeText(recap.error || "已写入摘要", 120)))
                  : h("div", null,
                    h("b", null, `${recap.code || "GAME_RECAP_FAILED"} · 复盘失败`),
                    h("span", { className: "qbw-hint" }, gameSafeText(recap.error || "", 140))))
              : h("div", null,
                h("b", null, "还没有这一局的复盘"),
                h("span", { className: "qbw-hint" },
                  Number(status.lastRecapAt) > 0
                    ? `上一次：${new Date(Number(status.lastRecapAt)).toLocaleString("zh-CN", { hour12: false })}`
                    : "关会话时会按开关自动写；也可以点「现在写一条」试接口（没实现会如实回 501）。"))),
        ]);

      // ⑥ 设置卡（默认折叠）：改的是 subsystems.game，保存走 /api/game settings。
      const setDraftField = (patch) => setDraft((prev) => ({ ...(prev || settingsNow), ...patch }));
      const settingsCard = h(CollapsibleCard, {
        id: "game-settings",
        title: "游戏设置",
        summary: `${enabled ? "总开关已开" : "总开关关着（默认）"}${dirty ? " · 有改动未保存" : ""}`,
        defaultCollapsed: true,
        help: "改的是 subsystems.game：默认关、实验；关着时不会检测、不会启动。保存失败会原样报错，页面不会偷偷把你改的值改回去。",
        "data-game-settings": "1",
        actions: h(Btn, {
          kind: "qbw-btn2", disabled: Boolean(busy) || !dirty,
          title: dirty ? "保存到 config.json 的 subsystems.game" : "没有改动",
          "data-game-action": "save-settings",
          onClick: () => { void saveSettings(); },
        }, busy === "settings" ? "保存中…" : "保存设置"),
      },
        [
          h("div", { key: "grid", className: "qbw-game-settings", "data-game-settings": "1" },
            h("label", { className: "qbw-game-field", key: "enabled" },
              h("span", { className: "qbw-game-field-head" },
                h("input", {
                  type: "checkbox", checked: enabled,
                  "data-game-setting": "enabled",
                  onChange: (e) => setDraftField({ enabled: e.target.checked === true }),
                }),
                h("b", null, "打开游戏面（默认关 · 实验）")),
              h("span", { className: "qbw-hint" }, "关着时不会检测、不会启动任何游戏，也不会建会话")),
            h("label", { className: "qbw-game-field", key: "auto" },
              h("span", { className: "qbw-game-field-head" },
                h("input", {
                  type: "checkbox", checked: draft?.autoStartOnDetect === true,
                  "data-game-setting": "autoStartOnDetect",
                  onChange: (e) => setDraftField({ autoStartOnDetect: e.target.checked === true }),
                }),
                h("b", null, "探到一个游戏在线就自动起")),
              h("span", { className: "qbw-hint" }, "只在总开关打开时生效；两个都在线时不猜，按下面的优先顺序等你点")),
            h("label", { className: "qbw-game-field", key: "recap" },
              h("span", { className: "qbw-game-field-head" },
                h("input", {
                  type: "checkbox", checked: draft?.recapOnClose === true,
                  "data-game-setting": "recapOnClose",
                  onChange: (e) => setDraftField({ recapOnClose: e.target.checked === true }),
                }),
                h("b", null, "结束时写复盘")),
              h("span", { className: "qbw-hint" }, "关会话时写一条摘要进记忆；复盘接口没实现前会如实报未实现")),
            h("label", { className: "qbw-game-field", key: "max" },
              h("b", null, "单局最多（分钟）"),
              h("input", {
                type: "number", min: 15, max: 720, value: String(draft?.maxSessionMinutes ?? 180),
                className: "qbw-input", "data-game-setting": "maxSessionMinutes",
                onChange: (e) => setDraftField({ maxSessionMinutes: Number(e.target.value) || 180 }),
              }),
              h("span", { className: "qbw-hint" }, "15–720；到点由运行时就停（不猜主人在不在）")),
            h("label", { className: "qbw-game-field", key: "idle" },
              h("b", null, "空闲多久就停（分钟）"),
              h("input", {
                type: "number", min: 1, max: 120, value: String(draft?.idleStopMinutes ?? 10),
                className: "qbw-input", "data-game-setting": "idleStopMinutes",
                onChange: (e) => setDraftField({ idleStopMinutes: Number(e.target.value) || 10 }),
              }),
              h("span", { className: "qbw-hint" }, "1–120；没人说话、ta 也没动作就算空闲")),
            h("div", { className: "qbw-game-field", key: "allowed" },
              h("b", null, "允许的游戏"),
              h("div", { className: "qbw-game-allowed", "data-game-setting": "allowedGames" },
                ...GAME_CARD_DEFS.map((row) => h("label", { key: row.id, className: "qbw-game-check" },
                  h("input", {
                    type: "checkbox",
                    checked: (draft?.allowedGames ?? settingsNow.allowedGames).includes(row.id),
                    "data-game-allowed": row.id,
                    onChange: (e) => {
                      const now = draft?.allowedGames ?? settingsNow.allowedGames;
                      const next = e.target.checked === true
                        ? [...new Set([...now, row.id])]
                        : now.filter((id) => id !== row.id);
                      setDraftField({ allowedGames: next });
                    },
                  }),
                  row.name))),
              h("span", { className: "qbw-hint" }, "不勾的游戏不会起会话；两个都不勾请直接关总开关")),
            h("label", { className: "qbw-game-field", key: "priority" },
              h("b", null, "先玩哪个"),
              h("select", {
                className: "qbw-select",
                value: (draft?.activePriority ?? settingsNow.activePriority)[0] || "mc",
                "data-game-setting": "activePriority",
                onChange: (e) => setDraftField({ activePriority: gamePriorityWithFirst(draft?.activePriority ?? settingsNow.activePriority, e.target.value) }),
              },
                ...GAME_CARD_DEFS.map((row) => h("option", { key: row.id, value: row.id }, row.name))),
              h("span", { className: "qbw-hint" }, `两个都在线时按这个顺序；(2) ${gameNameOf((draft?.activePriority ?? settingsNow.activePriority).slice(1)[0] || "") || "—"}`))),
          h("div", { key: "stamp", className: "qbw-hint qbw-game-dirty" },
            dirty ? "● 有改动未保存（离开这一页会丢）" : "没有改动"),
          actionErr && actionErr.scope === "settings"
            ? h("div", { key: "err", className: "qbw-err", "data-game-settings-error": "1" },
              `${actionErr.code || "GAME_SETTINGS_FAILED"} · ${gameSafeText(actionErr.error, 140)}（没有回滚，界面仍然是你改的值）`)
            : null,
        ]);

      // ⑦ 边界：一句话说清她能做什么、不做什么（常显，不折叠）。
      const boundary = h("div", { className: "qbw-game-boundary", "data-game-boundary": "1" },
        h("b", null, "边界："),
        "不代打、不操控玩家本体、不 PvP、不用现有存档；只用游戏内模组/网关（不模拟键鼠）。默认关、标「实验」；同一时间只陪玩一局。"
        + "这一页不自动连接、不会自动起游戏：检测只是只读探活，起停都要你点。");

      return h("div", {
        className: "qbw-game-page", "data-game-page": "1",
        "data-game-state": state.key, "data-game-runtime": state.key,
      },
        hero,
        errorBar,
        actionBar,
        h(CardGrid, { key: "cards", cols: 2, id: "game-cards", className: "qbw-game-cards" },
          ...GAME_CARD_DEFS.map((def) => gameCard(def))),
        h(CardGrid, { key: "panels", cols: 2, id: "game-panels", className: "qbw-game-panels" },
          sessionCard, recapCard),
        settingsCard,
        boundary);
    }

    /**
     * P80-S9：诊断页的「游戏」只读块。
     * 只做一件事：把 GET /api/game 的运行时/预设/端口/最近错误摆出来，不在诊断页起停或改设置
     * （所有写操作只在游戏页，且只认主人控制台）。读不到就如实写「未接线 / 读不到」。
     */
    function GameDiagCard({ toast }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState(false);
      const load = useCallback(async () => {
        setBusy(true);
        try {
          const next = await api("/game");
          setData(next);
          setErr(next?.status?.available === false
            ? { code: String(next.status.code || "GAME_NOT_WIRED"), error: String(next.status.error || "游戏运行时还没接到宿主") }
            : null);
        } catch (error) {
          setErr({ code: String(error?.code || ""), error: String(error?.message || "读取失败") });
        } finally {
          setBusy(false);
        }
      }, []);
      useEffect(() => { void load(); }, [load]);

      const status = data?.status && typeof data.status === "object" ? data.status : {};
      const settings = data?.settings && typeof data.settings === "object" ? data.settings : {};
      const state = gameRuntimeStateOf(data, err);
      const presets = settings.presetByGame && typeof settings.presetByGame === "object" ? settings.presetByGame : {};
      const ports = GAME_CARD_DEFS.map((def) => {
        const slot = (Array.isArray(status.games) ? status.games : []).find((row) => String(row?.id || "") === def.id) || {};
        const probed = Number(status.lastDetectAt) > 0;
        return `${def.short} ${Number(slot.port) || def.port}：${!probed ? "没测过" : slot.listening === true ? "在线" : "离线"}`;
      }).join(" · ");
      const rows = [
        { label: "运行时", value: `${state.label}${status.fake === true ? "（假服务演练）" : ""}` },
        { label: "会话", value: status.activeGame ? `${gameShortOf(status.activeGame)} · ${status.sessionId || "—"}` : "没有会话" },
        { label: "预设", value: GAME_CARD_DEFS.map((def) => `${def.short} → ${presets[def.id] || def.preset}`).join(" · ") },
        { label: "端口", value: ports },
        { label: "最近错误", value: status.error ? gameSafeText(status.error, 100) : "无" },
      ];
      return h("div", { className: "qbw-card qbw-game-diag", "data-game-diag": "1", "data-game-diag-state": state.key },
        h("div", { className: "qbw-diag-head" },
          h("h4", null, "游戏 ", h("span", { className: "qbw-badge " + (state.tone === "good" ? "ok" : "") }, state.key === "disabled" ? "默认关 · 实验" : state.label),
            h(HoverHint, {
              label: "游戏诊断说明",
              text: "只读：运行时（enabled / available / running）、预设、端口 8765 / 17800 的探活结果、最近错误。这里不发写请求、不起游戏；起停与设置只在「游戏」页，且只认主人控制台。",
            })),
          h("div", { className: "qbw-diag-head-ops" },
            h(Btn, { kind: "qbw-btn2", onClick: () => { void load(); }, disabled: busy, title: "重新读一次 /api/game（只读）" }, busy ? "读取中…" : "重新读取"))),
        err
          ? h("div", { className: "qbw-err", "data-game-diag-error": "1" }, `${err.code || "GAME_FAILED"} · ${gameSafeText(err.error, 140)}`)
          : null,
        // 端口/预设是「这一页永远能说的实话」（没接线也说端口号与预设名），不因为读不到运行态就不写。
        h("div", null, ...rows.map((row) => h("div", { className: "qbw-kv", key: row.label },
          h("span", null, row.label),
          h("span", null, row.value)))),
        h("div", { className: "qbw-hint", "data-game-diag-readonly": "1" },
          "这一块只读：不检测、不起停、不改设置。没测过端口就写「没测过」——诊断页不替主人探活。"));
    }
