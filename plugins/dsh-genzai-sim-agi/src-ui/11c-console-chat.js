/* ============================================================================
 * 11c-console-chat —— 记忆 · 瞬时层：与主循环对话的控制台终端
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 数据：GET  /console-chat?limit=<consoleMessages>&since=<lastId>（1 秒轮询，隐藏暂停，3 秒超时）
 *       POST /console-chat {action:"send", text}
 * 状态：live / replay；60 秒无活动回放最近 N 条（可在细栏关掉），新消息/键盘/点击/输入立即回 live，
 *       滚轮只改跟随（上翻不退出回放），上翻出现「回到底部」；prefers-reduced-motion 不逐字/不回放。
 * 流式：只对「打开流式之后新到」的助手消息逐字；旧消息不重播；减少动态偏好直接整段。
 * ========================================================================== */
    const CONSOLE_TEXT_MAX = 4000;
    const CONSOLE_COUNT_VISIBLE_AT = CONSOLE_TEXT_MAX - 400;
    const CONSOLE_POLL_MS = 1000;
    const CONSOLE_TIMEOUT_MS = 3000;
    const CONSOLE_IDLE_MS = 60_000;
    const CONSOLE_REPLAY_HOLD_MS = 1600;
    const CONSOLE_INPUT_MIN_H = 30;
    const CONSOLE_INPUT_MAX_H = 108;

    function consoleWho(role) {
      return role === "assistant" ? "ta" : "主人";
    }
    function consoleFlat(text, max = 180) {
      const value = String(text ?? "").replace(/\s+/g, " ").trim();
      return value.length > max ? `${value.slice(0, max)}…` : value;
    }
    function consoleThinkingSeconds(ms) {
      const value = Math.max(0, Number(ms) || 0);
      return value > 0 ? Math.max(1, Math.round(value / 1000)) : 0;
    }
    function consoleByTime(a, b) {
      const at = Date.parse(a?.at) || 0;
      const bt = Date.parse(b?.at) || 0;
      if (at !== bt) return at - bt;
      return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
    }
    function consoleHeadText(state, mode, awaiting) {
      if (mode === "replay") return "空闲回放中";
      if (!state?.mainEnabled) return "主循环未开启";
      if (state?.starting) return "正在启动";
      if (state?.running === false) return "主循环未运行";
      if (state?.turnActive) return "ta 正在做事…";
      if (awaiting) return "已送达，等 ta 回…";
      return "已连接";
    }
    function consoleTone(state, mode) {
      if (mode === "replay") return "replay";
      if (!state?.mainEnabled || state?.starting) return "warn";
      return state?.turnActive ? "busy" : "on";
    }
    // P65-R8：手机发来的文件只显示元数据卡（名字/大小/类型），不显示任何宿主路径。
    function consoleFileExt(name) {
      const match = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ""));
      return match ? match[1].toUpperCase().slice(0, 4) : "FILE";
    }
    function consoleBytes(value) {
      const n = Number(value) || 0;
      if (n <= 0) return "";
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    }
    function ConsoleFileCard({ file }) {
      const name = String(file?.name || "文件");
      return h("div", { className: "qbw-console-file", title: name },
        h("span", { className: "qbw-console-file-icon", "aria-hidden": "true" }, consoleFileExt(name)),
        h("span", { className: "qbw-console-file-body" },
          h("span", { className: "qbw-console-file-name" }, name),
          h("span", { className: "qbw-console-file-meta" }, consoleBytes(file?.bytes) || "文件")),
        h("span", { className: "qbw-console-file-flag" }, "文件"));
    }
    function ConsoleImageChip({ image }) {
      return h("div", { className: "qbw-console-file is-image" },
        h("span", { className: "qbw-console-file-icon", "aria-hidden": "true" }, "IMG"),
        h("span", { className: "qbw-console-file-body" },
          h("span", { className: "qbw-console-file-name" }, "图片"),
          h("span", { className: "qbw-console-file-meta" }, consoleBytes(image?.bytes) || "已收到")),
        h("span", { className: "qbw-console-file-flag" }, "图片"));
    }
    function ConsoleMessage({ item, streamOn, streamAt }) {
      const main = item?.role === "assistant";
      const text = String(item?.text ?? "");
      let shown = text;
      if (main && streamOn && streamAt) {
        // tick 只用来驱动重渲染；可见字数由经过时间算，不用每字一个定时器。
        const chars = Math.max(0, Math.min(text.length, Math.floor((Date.now() - streamAt) / 24)));
        shown = text.slice(0, chars);
        if (chars < text.length) shown = `${shown}█`;
      }
      const seconds = consoleThinkingSeconds(item?.thinkingMs);
      return h("div", { className: "qbw-console-msg " + (main ? "main" : "owner") },
        h("div", { className: "qbw-console-msg-meta" },
          h("span", { className: "qbw-console-tag" }, consoleWho(item?.role)),
          h("span", { className: "qbw-console-time", title: memDateTime(item?.at) }, memClock(item?.at)),
          item?.asThought ? h("span", { className: "qbw-console-flag" }, "已记心念") : null),
        main && item?.thinking
          ? h("details", { className: "qbw-console-think" },
            h("summary", null, seconds ? `已深度思考（用时 ${seconds} 秒）` : "已深度思考"),
            h("div", { className: "qbw-console-think-body" }, item.thinking))
          : null,
        item?.image ? h(ConsoleImageChip, { image: item.image }) : null,
        item?.file ? h(ConsoleFileCard, { file: item.file }) : null,
        text ? h("div", { className: "qbw-console-text" }, shown || "…") : h("div", { className: "qbw-console-text qbw-console-text-empty" }, "（ta 正在做事…）"));
    }

    // ── P59-R17：控制台房间切换 + 群视图 + 群管理 ──────────────────────────
    // 房间 = 每个角色一条私聊（GET /console-chat?characterId=）+ 群房（/mobile-groups）。
    // 群消息 3 秒可见性轮询（document.hidden 暂停），切换房间立即拉一次；不新增 SSE。
    const GROUP_CONSOLE_POLL_MS = 3000;
    const GROUP_CONSOLE_LIMIT = 80;
    const GROUP_TEXT_MAX = 4000;

    function groupClockText(item) {
      try { return memClock(item?.at) || ""; } catch { return ""; }
    }
    function groupAvatarOf(item, avatarUrls) {
      const id = String(item?.characterId ?? "");
      return String(avatarUrls?.[id] || "");
    }
    function groupInitialOf(name) {
      const chars = Array.from(String(name || "群").trim());
      return chars.length ? chars[0] : "群";
    }
    // P62-R10：房间话题（与手机同一份 {text,by,mentioned,at,messageId}；只读白名单）。
    function groupTopicOf(room) {
      const topic = room?.topic && typeof room.topic === "object" && !Array.isArray(room.topic) ? room.topic : null;
      const text = String(topic?.text || "").replace(/\s+/g, " ").trim();
      if (!text) return null;
      return {
        text,
        by: String(topic.by || "").replace(/\s+/g, " ").trim(),
        mentioned: (Array.isArray(topic.mentioned) ? topic.mentioned : [])
          .map((item) => String(item || "").replace(/\s+/g, " ").trim()).filter(Boolean).slice(0, 5),
      };
    }
    function groupTopicLabel(room) {
      const topic = groupTopicOf(room);
      if (!topic) return "";
      const tail = [topic.by ? `${topic.by}提起` : "", topic.mentioned.length ? `提到 ${topic.mentioned.join("、")}` : ""]
        .filter(Boolean).join("；");
      return `当前话题：${topic.text}${tail ? `（${tail}）` : ""}`;
    }
    function groupSettingsOf(room) {
      const s = room?.settings && typeof room.settings === "object" ? room.settings : {};
      return {
        maxRepliesPerMinute: Number(s.maxRepliesPerMinute) || 6,
        maxPerHour: Number(s.maxPerHour) || 60,
        cooldownMs: Number(s.cooldownMs) || 0,
        maxChainDepth: Number(s.maxChainDepth) || 0,
        allowCharacterToCharacter: s.allowCharacterToCharacter !== false,
      };
    }

    function GroupMessageRow({ item, avatarUrls }) {
      const own = item?.role === "owner";
      const name = own ? "主人" : String(item?.name || "群友");
      const url = own ? "" : groupAvatarOf(item, avatarUrls);
      return h("div", { className: `qbw-group-msg ${own ? "owner" : "her"}` },
        own ? null : (url
          ? h("img", { className: "qbw-group-msg-avatar", src: url, alt: "", loading: "lazy" })
          : h("span", { className: "qbw-group-msg-avatar is-text", "aria-hidden": "true" }, groupInitialOf(name))),
        h("div", { className: "qbw-group-msg-body" },
          h("div", { className: "qbw-group-msg-meta" },
            h("span", { className: "qbw-group-msg-name" }, name),
            h("span", { className: "qbw-console-time", title: memDateTime(item?.at) }, groupClockText(item)),
            item?.chainDepth > 0 ? h("span", { className: "qbw-group-msg-chain" }, `接话第 ${item.chainDepth} 层`) : null),
          item?.image ? h(ConsoleImageChip, { image: item.image }) : null,
          item?.file ? h(ConsoleFileCard, { file: item.file }) : null,
          h("div", { className: "qbw-group-msg-text" }, String(item?.text ?? ""))));
    }

    /** 群管理卡：成员勾选 + 四个数值 + 互聊开关 + 清空（二次确认）；保存走 settings/members/clear。 */
    function GroupAdminCard({ room, characters, onChanged, onNotice }) {
      const base = groupSettingsOf(room);
      const memberIds = Array.isArray(room?.members) ? room.members.map((row) => String(row.id ?? "")) : [];
      const [selected, setSelected] = useState(() => new Set(memberIds));
      const [draft, setDraft] = useState(() => ({ ...base, cooldownSec: Math.round(base.cooldownMs / 1000) }));
      const [busy, setBusy] = useState("");
      const [err, setErr] = useState("");
      const roomId = String(room?.id ?? "");
      const lastRoomRef = useRef(roomId);
      useEffect(() => {
        if (lastRoomRef.current === roomId) return;
        lastRoomRef.current = roomId;
        setSelected(new Set(memberIds));
        setDraft({ ...base, cooldownSec: Math.round(base.cooldownMs / 1000) });
        setErr("");
      }, [roomId, room?.updatedAt]);
      const showError = (error) => {
        const code = String(error?.code || "").trim();
        const hint = String(error?.hint || "").trim();
        const message = String(error?.message || error?.error || "没保存成").trim();
        setErr(`${code ? `${code} · ` : ""}${message}${hint ? `（${hint}）` : ""}`);
      };
      const toggleMember = (id) => {
        setSelected((prev) => {
          const next = new Set(prev);
          if (next.has(id)) next.delete(id); else next.add(id);
          return next;
        });
      };
      const saveMembers = async () => {
        setBusy("members");
        setErr("");
        try {
          const current = new Set(memberIds);
          const add = [...selected].filter((id) => !current.has(id));
          const remove = memberIds.filter((id) => !selected.has(id));
          if (add.length || remove.length) {
            await api(`/mobile-groups`, { method: "POST", body: { action: "members", roomId, add, remove } });
            onNotice?.(`已更新群成员（加 ${add.length} / 移出 ${remove.length}）`);
            await onChanged?.();
          } else {
            onNotice?.("成员没有变化");
          }
        } catch (error) {
          showError(error);
        } finally {
          setBusy("");
        }
      };
      const saveSettings = async () => {
        setBusy("settings");
        setErr("");
        try {
          const body = {
            action: "settings",
            roomId,
            settings: {
              maxRepliesPerMinute: Math.max(1, Math.round(Number(draft.maxRepliesPerMinute) || 6)),
              maxPerHour: Math.max(1, Math.round(Number(draft.maxPerHour) || 60)),
              cooldownMs: Math.max(0, Math.round((Number(draft.cooldownSec) || 0) * 1000)),
              maxChainDepth: Math.max(0, Math.round(Number(draft.maxChainDepth) || 0)),
              allowCharacterToCharacter: draft.allowCharacterToCharacter === true,
            },
          };
          await api(`/mobile-groups`, { method: "POST", body });
          onNotice?.("群设置已保存");
          await onChanged?.();
        } catch (error) {
          showError(error);
        } finally {
          setBusy("");
        }
      };
      const clearMessages = async () => {
        if (!(await askConfirm({
          title: `清空「${room?.name || "这个群"}」的全部群消息？`,
          message: "会先备份到电脑的 backups 目录，但群聊记录会从界面消失。",
          confirmText: "清空",
          danger: true,
        }))) return;
        setBusy("clear");
        setErr("");
        try {
          const result = await api(`/mobile-groups`, { method: "POST", body: { action: "clear", roomId } });
          onNotice?.(`已清空 ${Number(result?.cleared) || 0} 条群消息`);
          await onChanged?.();
        } catch (error) {
          showError(error);
        } finally {
          setBusy("");
        }
      };
      const update = (key, value) => setDraft((prev) => ({ ...prev, [key]: value }));
      const rows = Array.isArray(characters) ? characters : [];
      return h("div", { className: "qbw-group-admin", "aria-label": "群管理" },
        h("div", { className: "qbw-group-admin-head" },
          h("b", null, "群管理"),
          h("span", { className: "qbw-hint" }, `「${room?.name || "群聊"}」`)),
        h("div", { className: "qbw-group-admin-block" },
          h("div", { className: "qbw-group-admin-title" }, "谁在群里"),
          rows.length
            ? rows.map((row) => {
              const id = String(row?.id ?? "");
              const checked = selected.has(id);
              return h("label", { key: id, className: "qbw-group-member" },
                h("input", { type: "checkbox", checked, onChange: () => toggleMember(id) }),
                h("span", { className: "qbw-group-member-name" }, String(row?.name || id)),
                row?.enabled === true
                  ? null
                  : h("span", { className: "qbw-badge", title: "主循环没开：仍在群里，但暂时不会说话" }, "暂离"));
            })
            : h("div", { className: "qbw-hint" }, "还没有角色；先到「角色卡」建一个。"),
          h("div", { className: "qbw-group-admin-actions" },
            h(Btn, { kind: "qbw-btn2", onClick: () => void saveMembers(), disabled: busy !== "" }, busy === "members" ? "保存中…" : "保存成员"))),
        h("div", { className: "qbw-group-admin-block" },
          h("div", { className: "qbw-group-admin-title" }, "发言节奏"),
          h("label", { className: "qbw-group-field" },
            h("span", null, "每分钟最多几句"),
            h("input", {
              className: "qbw-input", type: "number", min: 1, max: 60, value: draft.maxRepliesPerMinute,
              onChange: (e) => update("maxRepliesPerMinute", e.target.value),
            })),
          h("label", { className: "qbw-group-field" },
            h("span", null, "每小时最多几句"),
            h("input", {
              className: "qbw-input", type: "number", min: 1, max: 600, value: draft.maxPerHour,
              onChange: (e) => update("maxPerHour", e.target.value),
            })),
          h("label", { className: "qbw-group-field" },
            h("span", null, "冷却（秒）"),
            h("input", {
              className: "qbw-input", type: "number", min: 0, max: 600, value: draft.cooldownSec,
              onChange: (e) => update("cooldownSec", e.target.value),
            })),
          h("label", { className: "qbw-group-field" },
            h("span", null, "接话链深"),
            h("input", {
              className: "qbw-input", type: "number", min: 0, max: 10, value: draft.maxChainDepth,
              onChange: (e) => update("maxChainDepth", e.target.value),
            })),
          h("label", { className: "qbw-group-check" },
            h("input", {
              type: "checkbox", checked: draft.allowCharacterToCharacter === true,
              onChange: (e) => update("allowCharacterToCharacter", e.target.checked),
            }),
            h("span", null, "允许角色互相接话")),
          h("div", { className: "qbw-group-admin-actions" },
            h(Btn, { kind: "qbw-btn2", onClick: () => void saveSettings(), disabled: busy !== "" }, busy === "settings" ? "保存中…" : "保存设置"))),
        h("div", { className: "qbw-group-admin-block" },
          h("div", { className: "qbw-group-admin-title" }, "记录"),
          h("div", { className: "qbw-group-admin-actions" },
            h(Btn, { kind: "qbw-btn3", onClick: () => void clearMessages(), disabled: busy !== "" }, busy === "clear" ? "清空中…" : "清空群记录（二次确认）"))),
        err ? h("div", { className: "qbw-console-err" }, err) : null);
    }

    /** 群视图：消息流 + 输入发送；3 秒可见性轮询；切换房间立即拉一次。 */
    function GroupConsole({ room, roomBar, characters, avatarUrls, notice, onChanged, onNotice }) {
      const roomId = String(room?.id ?? "");
      const [messages, setMessages] = useState([]);
      const [loaded, setLoaded] = useState(false);
      const [err, setErr] = useState("");
      const [text, setText] = useState("");
      const [sending, setSending] = useState(false);
      // P62-R10：话题跟着 3 秒轮询刷新（GET /mobile-groups 同时回房间白名单）。
      const [topic, setTopic] = useState(room?.topic || null);
      const bodyRef = useRef(null);
      const messagesRef = useRef([]);
      const lastIdRef = useRef("");
      const inFlight = useRef(false);
      const stickRef = useRef(true);
      const params = groupSettingsOf(room);
      const canSend = Boolean(roomId);
      // P63-R2：群视图挂载期间给 .qbw-body 加临时类（≤1280 单列时可整页滚动，管理卡在下方）；
      // 卸载就清掉，不靠 :has 猜，也不影响私聊控制台。
      useEffect(() => {
        const body = typeof document !== "undefined" ? document.querySelector(".qbw-body") : null;
        if (!body) return undefined;
        body.classList.add("qbw-mem-group");
        return () => { body.classList.remove("qbw-mem-group"); };
      }, []);
      useEffect(() => {
        let stop = false;
        setMessages([]);
        messagesRef.current = [];
        lastIdRef.current = "";
        setLoaded(false);
        setErr("");
        setTopic(room?.topic || null);
        const merge = (incoming) => {
          const map = new Map(messagesRef.current.map((item) => [item.id, item]));
          for (const item of incoming) if (item?.id) map.set(item.id, { ...(map.get(item.id) ?? {}), ...item });
          const merged = [...map.values()].sort((a, b) => {
            const at = Date.parse(a?.at) || 0;
            const bt = Date.parse(b?.at) || 0;
            if (at !== bt) return at - bt;
            return String(a?.id ?? "").localeCompare(String(b?.id ?? ""));
          }).slice(-200);
          messagesRef.current = merged;
          lastIdRef.current = merged.length ? merged[merged.length - 1].id : "";
          setMessages(merged);
        };
        const tick = async () => {
          if (stop || inFlight.current) return;
          if (typeof document !== "undefined" && document.hidden) return;
          inFlight.current = true;
          try {
            const q = new URLSearchParams({ roomId, limit: String(GROUP_CONSOLE_LIMIT) });
            const r = await api(`/mobile-groups?${q.toString()}`);
            if (stop) return;
            const list = Array.isArray(r?.messages) ? r.messages : [];
            const freshRoom = (Array.isArray(r?.rooms) ? r.rooms : [])
              .find((item) => String(item?.id ?? "") === roomId) || null;
            if (freshRoom) setTopic(freshRoom.topic || null);
            merge(list);
            setLoaded(true);
            setErr("");
          } catch (error) {
            if (!stop) setErr(`群记录暂时读不到：${error?.message ?? error}${error?.hint ? `（${error.hint}）` : ""}`);
          } finally {
            inFlight.current = false;
          }
        };
        void tick();
        const timer = setInterval(tick, GROUP_CONSOLE_POLL_MS);
        const onVisible = () => { if (!document.hidden) void tick(); };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
          stop = true;
          clearInterval(timer);
          document.removeEventListener("visibilitychange", onVisible);
        };
      }, [roomId]);
      useEffect(() => {
        if (!stickRef.current) return;
        const el = bodyRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [messages]);
      const onScroll = () => {
        const el = bodyRef.current;
        if (!el) return;
        stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
      };
      const send = async () => {
        const value = text.trim();
        if (!value || sending || !canSend) return;
        setSending(true);
        setErr("");
        try {
          const r = await api(`/mobile-groups`, { method: "POST", body: { action: "send", roomId, text: value } });
          setText("");
          if (r?.message?.id) {
            const known = messagesRef.current.some((item) => item.id === r.message.id);
            if (!known) {
              const merged = [...messagesRef.current, r.message];
              messagesRef.current = merged;
              lastIdRef.current = merged[merged.length - 1].id;
              setMessages(merged);
            }
          }
          await onChanged?.();
        } catch (error) {
          const code = String(error?.code || "").trim();
          setErr(`${code ? `${code} · ` : ""}${error?.message ?? error}${error?.hint ? `（${error.hint}）` : ""}`);
        } finally {
          setSending(false);
        }
      };
      const onKeyDown = (event) => {
        if (event?.key !== "Enter" || event?.shiftKey) return;
        if (event?.nativeEvent?.isComposing === true || event?.isComposing === true) return;
        event.preventDefault();
        void send();
      };
      const memberText = `${Math.max(0, Number(room?.memberCount) || 0)} 人`;
      const topicInfo = groupTopicOf({ topic });
      const topicLabel = topicInfo ? groupTopicLabel({ topic }) : "";
      const body = !loaded
        ? h("div", { className: "qbw-console-empty" }, "正在读群记录…")
        : (!messages.length
          ? h("div", { className: "qbw-console-empty" }, "群里还没有消息",
            h("small", null, "主人在群里发一句话后，消息才会出现在这里。"),
            h("small", null, "说一句，角色想接话会自己出现。"))
          : messages.map((item) => h(GroupMessageRow, { key: item.id, item, avatarUrls })));
      return h("div", { className: "qbw-group-console" },
        h("div", { className: "qbw-console qbw-group-view" },
          roomBar,
          h("div", { className: "qbw-console-head" },
            h("div", { className: "qbw-console-head-main" },
              h("span", { className: "qbw-console-status busy" }, h("i"), "GROUP // 群聊"),
              h("span", { className: "qbw-console-state" }, `${room?.name || "群聊"} · ${memberText}`),
              topicInfo
                ? h("span", { className: "qbw-group-topic", title: topicLabel }, topicLabel)
                : null),
            h("div", { className: "qbw-console-head-side" },
              notice ? h("span", { className: "qbw-console-notice" }, notice) : null,
              h("span", { className: "qbw-console-total" }, `每分钟 ${params.maxRepliesPerMinute} 句 · 冷却 ${Math.round(params.cooldownMs / 1000)} 秒`))),
          h("div", { className: "qbw-console-body", ref: bodyRef, onScroll, role: "log", "aria-live": "polite", "aria-label": "群聊消息" }, body),
          err ? h("div", { className: "qbw-console-err" }, err) : null,
          h("div", { className: "qbw-console-composer" },
            h("div", { className: "qbw-p48-composer-bar" },
              h("span", { className: "qbw-p48-bar-mode" }, "GROUP"),
              h("span", { className: "qbw-p48-bar-text" }, `${messages.length} 条`),
              h("span", { className: "qbw-p48-bar-spacer" }),
              h("span", { className: "qbw-console-count" }, `${text.length}/${GROUP_TEXT_MAX}`)),
            h("div", { className: "qbw-p48-composer-island" },
              h("textarea", {
                className: "qbw-console-input", rows: 1, maxLength: GROUP_TEXT_MAX, value: text,
                placeholder: canSend ? "在群里说点什么…（Enter 发送，Shift+Enter 换行）" : "这个群暂时不能发",
                disabled: !canSend || sending, onChange: (e) => setText(e.target.value), onKeyDown,
              }),
              h("button", {
                type: "button", className: "qbw-console-send",
                disabled: !canSend || sending || !text.trim(), onClick: () => void send(),
              }, sending ? "发送中…" : "发送")))),
        h(GroupAdminCard, { room, characters, onChanged, onNotice }));
    }

    function ConsoleChat({ qq, setQq, ui, onCount, onOpenSettings }) {
      const [messages, setMessages] = useState([]);
      const [meta, setMeta] = useState(null);
      const [loaded, setLoaded] = useState(false);
      const [err, setErr] = useState("");
      const [notice, setNotice] = useState("");
      const [text, setText] = useState("");
      const [sending, setSending] = useState(false);
      const [awaiting, setAwaiting] = useState(false);
      const [mode, setMode] = useState("live");
      const [streamActive, setStreamActive] = useState(0);
      const [streamTick, setStreamTick] = useState(0);
      const [replayTick, setReplayTick] = useState(0);
      const [showJump, setShowJump] = useState(false);
      // P59-R17：房间切换（每个角色一条私聊 + 群房）；群视图另有自己的轮询。
      const [rooms, setRooms] = useState([]);
      const [roomKey, setRoomKey] = useState("");
      const [characterList, setCharacterList] = useState([]);
      const [avatarUrls, setAvatarUrls] = useState({});
      const [roomNotice, setRoomNotice] = useState("");
      const bodyRef = useRef(null);
      const inputRef = useRef(null);
      const messagesRef = useRef([]);
      const lastIdRef = useRef("");
      const inFlight = useRef(false);
      const loadedRef = useRef(false);
      const modeRef = useRef("live");
      const stickRef = useRef(true);
      const streamRef = useRef(new Map());
      const replayRef = useRef(null);
      const idleTimer = useRef(null);
      const pollRef = useRef(() => {});
      const qqRef = useRef(qq);
      const uiRef = useRef(ui);
      qqRef.current = qq;
      uiRef.current = ui;
      const roomRef = useRef(null);
      const roomsRef = useRef([]);
      const streamOn = ui?.consoleStream === true;
      const replayOn = ui?.consoleReplay !== false;
      const state = meta?.state ?? {};
      const character = meta?.character ?? null;
      // 发送只在主循环真的 running 时开放；mainEnabled=true 但还不在跑（启动失败/刚切换）
      // 也要禁用，和 /console-chat 的 409 CONSOLE_MAIN_OFF 口径一致。
      const canSend = Boolean(character) && state.running === true && state.starting !== true;
      const composerOff = !character || state.running !== true || state.starting === true;
      const disabledHint = !character
        ? "还没有运行身份，先到「角色卡」选一个"
        : state.starting === true
          ? "主循环正在启动，稍等再发"
          : state.running !== true
            ? (state.mainEnabled !== true ? "先去开关页打开主循环" : "主循环未运行，先去开关页重新启动")
            : "";

      const leaveReplay = useCallback(() => {
        if (modeRef.current !== "replay") return;
        modeRef.current = "live";
        replayRef.current = null;
        setMode("live");
        stickRef.current = true;
        setShowJump(false);
      }, []);

      const startReplay = useCallback(() => {
        if (prefersReducedMotion()) return;
        if (uiRef.current?.consoleReplay === false) return;
        const list = Array.isArray(messagesRef.current) ? messagesRef.current : [];
        if (!list.length) return;
        const limit = Number(uiRef.current?.consoleMessages) || 80;
        const lines = list.slice(-limit).map((item) => {
          const mark = item.role === "assistant" && item.thinking ? "（想过一会儿）" : "";
          return `[${memClock(item.at)}] ${consoleWho(item.role)} > ${consoleFlat(item.text)}${mark}`;
        });
        replayRef.current = { full: lines.join("\n"), pos: 0, holdUntil: 0 };
        modeRef.current = "replay";
        stickRef.current = true;
        setShowJump(false);
        setMode("replay");
        setReplayTick((n) => n + 1);
      }, []);

      const maybeReplay = useCallback(() => {
        idleTimer.current = null;
        if (modeRef.current !== "live") return;
        if (uiRef.current?.consoleReplay === false) return;
        if (!messagesRef.current.length) return;
        if (prefersReducedMotion()) return;
        if (typeof document !== "undefined" && document.hidden) {
          idleTimer.current = setTimeout(maybeReplay, CONSOLE_IDLE_MS);
          return;
        }
        startReplay();
      }, [startReplay]);

      const noteActivity = useCallback(() => {
        if (idleTimer.current) { clearTimeout(idleTimer.current); idleTimer.current = null; }
        if (modeRef.current !== "live") leaveReplay();
        idleTimer.current = setTimeout(maybeReplay, CONSOLE_IDLE_MS);
      }, [leaveReplay, maybeReplay]);

      // P59-R17：房间清单 = 名册里每个角色一条私聊 + 有权限的群房（/mobile-groups 只回本机房间）。
      const loadRooms = useCallback(async () => {
        let chars = [];
        try {
          const r = await api("/characters");
          chars = Array.isArray(r?.characters) ? r.characters : [];
          setCharacterList(chars);
        } catch { /* 旧宿主没有 /characters 时只剩群房 */ }
        const avatars = {};
        try {
          const r = await api("/character-profile?all=1");
          for (const row of Array.isArray(r?.characters) ? r.characters : []) {
            if (row?.id && row.avatarUrl) avatars[row.id] = String(row.avatarUrl);
          }
        } catch { /* 没头像就退回首字 */ }
        setAvatarUrls(avatars);
        let groups = [];
        try {
          const r = await api("/mobile-groups");
          groups = Array.isArray(r?.rooms) ? r.rooms : [];
        } catch { /* 群服务没装配时只剩私聊 */ }
        const next = [];
        for (const row of chars) {
          const id = String(row?.id ?? "");
          if (!id) continue;
          next.push({
            key: `private:${id}`,
            kind: "private",
            id,
            name: String(row?.displayName || row?.name || id),
            enabled: row?.enabled === true,
          });
        }
        for (const group of groups) {
          const id = String(group?.id ?? "");
          if (!id) continue;
          next.push({
            key: `group:${id}`,
            kind: "group",
            id,
            name: String(group?.name || "群聊"),
            enabled: true,
            room: group,
          });
        }
        roomsRef.current = next;
        setRooms(next);
        setRoomKey((prev) => (prev && next.some((item) => item.key === prev) ? prev : (next[0]?.key || "")));
      }, []);

      useEffect(() => { void loadRooms(); }, [loadRooms]);
      const room = rooms.find((item) => item.key === roomKey) || rooms[0] || null;
      roomRef.current = room;

      // 首屏 + 改条数时重建轮询；group 房间由 GroupConsole 自己的 3 秒轮询负责。
      useEffect(() => {
        let stop = false;
        // 改显示条数时重新取整窗（而不是只拿 since 之后的新消息），旧的超量记录会被裁掉。
        loadedRef.current = false;
        lastIdRef.current = "";
        const tick = async () => {
          if (stop || inFlight.current) return;
          if (typeof document !== "undefined" && document.hidden) return;
          const active = roomRef.current;
          if (!active || active.kind === "group") return;
          inFlight.current = true;
          let timer = null;
          let controller = null;
          try {
            const params = new URLSearchParams({
              limit: String(Number(uiRef.current?.consoleMessages) || 80),
              characterId: active.id,
            });
            if (lastIdRef.current) params.set("since", lastIdRef.current);
            let signal;
            if (typeof AbortController === "function") {
              controller = new AbortController();
              signal = controller.signal;
              timer = setTimeout(() => { try { controller.abort(); } catch {} }, CONSOLE_TIMEOUT_MS);
            }
            const r = await api(`/console-chat?${params.toString()}`, signal ? { signal } : {});
            if (!stop) pollRef.current(r);
          } catch (error) {
            if (!stop) setNotice(error?.name === "AbortError" ? "主循环暂时没响应，稍后自动重试" : "连接中断，先保留上次记录");
          } finally {
            if (timer) clearTimeout(timer);
            inFlight.current = false;
          }
        };
        void tick();
        const timer = setInterval(tick, CONSOLE_POLL_MS);
        const onVisible = () => { if (!document.hidden) void tick(); };
        document.addEventListener("visibilitychange", onVisible);
        return () => {
          stop = true;
          clearInterval(timer);
          document.removeEventListener("visibilitychange", onVisible);
        };
      }, [roomKey, ui?.consoleMessages]);

      useEffect(() => { noteActivity(); return () => { if (idleTimer.current) clearTimeout(idleTimer.current); }; }, [noteActivity]);

      // 回放推进：速度和旧终端一致（每 28ms 2×速度 个字），打完停 1.6 秒重来。
      useEffect(() => {
        if (mode !== "replay") return undefined;
        const speed = Math.max(0.5, Math.min(4, Number(memoryUiOf(qqRef.current).transientSpeed) || 2));
        const charsPerTick = Math.max(1, Math.round(2 * speed));
        const timer = setInterval(() => {
          const rep = replayRef.current;
          if (!rep) return;
          if (rep.pos >= rep.full.length) {
            if (!rep.holdUntil) rep.holdUntil = Date.now() + CONSOLE_REPLAY_HOLD_MS;
            if (Date.now() >= rep.holdUntil) { rep.pos = 0; rep.holdUntil = 0; }
          } else {
            rep.pos = Math.min(rep.full.length, rep.pos + charsPerTick);
          }
          setReplayTick((n) => n + 1);
        }, 28);
        return () => clearInterval(timer);
      }, [mode]);

      // 回放中键盘/点击/触摸回实时；滚轮只改跟随（上翻不退出回放），输入框仍然可用。
      useEffect(() => {
        if (mode !== "replay") return undefined;
        const wake = () => noteActivity();
        window.addEventListener("keydown", wake);
        window.addEventListener("pointerdown", wake);
        window.addEventListener("touchstart", wake, { passive: true });
        return () => {
          window.removeEventListener("keydown", wake);
          window.removeEventListener("pointerdown", wake);
          window.removeEventListener("touchstart", wake);
        };
      }, [mode, noteActivity]);

      // 流式：只推进仍在逐字的消息；全部露完后停掉定时器。
      useEffect(() => {
        if (!streamOn || !streamActive) return undefined;
        const timer = setInterval(() => {
          let active = false;
          const now = Date.now();
          for (const [id, at] of streamRef.current) {
            const item = messagesRef.current.find((m) => m.id === id);
            if (!item || now - at >= String(item.text ?? "").length * 24) { streamRef.current.delete(id); continue; }
            active = true;
          }
          setStreamTick((n) => n + 1);
          if (!active) setStreamActive(0);
        }, 48);
        return () => clearInterval(timer);
      }, [streamOn, streamActive]);

      useEffect(() => { messagesRef.current = messages; }, [messages]);

      // 新消息/回流实时后：跟随就滚到底，用户上翻不抢。
      useEffect(() => {
        if (mode !== "live" || !stickRef.current) return;
        const el = bodyRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [messages, mode, streamTick]);

      // 回放：进入和每次 tick 都跟随到底；用户上翻（stick=false）后不抢。
      useEffect(() => {
        if (mode !== "replay" || !stickRef.current) return;
        const el = bodyRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [mode, replayTick]);

      // 关掉空闲回放：正在回放就立即回实时。
      useEffect(() => {
        if (ui?.consoleReplay === false && mode === "replay") leaveReplay();
      }, [ui?.consoleReplay, mode, leaveReplay]);

      // 输入框自动增高 1–5 行（30–108px）；空着时回到 CSS 单行，发送清空后也一样。
      useEffect(() => {
        const el = inputRef.current;
        if (!el) return;
        if (!text) { el.style.height = ""; return; }
        el.style.height = "auto";
        el.style.height = `${Math.min(CONSOLE_INPUT_MAX_H, Math.max(CONSOLE_INPUT_MIN_H, el.scrollHeight))}px`;
      }, [text]);

      const poll = (r) => {
        if (!r || r.ok === false) {
          setNotice("控制台暂时读不到记录，稍后自动重试");
          return;
        }
        const first = loadedRef.current !== true;
        const list = Array.isArray(r.messages) ? r.messages : [];
        const previous = messagesRef.current;
        const known = new Set(previous.map((item) => item.id));
        const added = first ? [] : list.filter((item) => item?.id && !known.has(item.id));
        const map = new Map(first ? [] : previous.map((item) => [item.id, item]));
        for (const item of list) if (item?.id) map.set(item.id, { ...(map.get(item.id) ?? {}), ...item });
        let merged = [...map.values()].sort(consoleByTime);
        const limit = Math.max(10, Math.min(200, Number(uiRef.current?.consoleMessages) || 80));
        if (merged.length > limit) merged = merged.slice(-limit);

        if (!first && streamOn && !prefersReducedMotion()) {
          for (const item of added) {
            if (item.role === "assistant" && String(item.text ?? "") && !streamRef.current.has(item.id)) {
              streamRef.current.set(item.id, Date.now());
            }
          }
          if (streamRef.current.size) setStreamActive((n) => n + 1);
        }

        messagesRef.current = merged;
        lastIdRef.current = merged.length ? merged[merged.length - 1].id : "";
        loadedRef.current = true;
        setMessages(merged);
        setMeta({
          character: r.character ?? null,
          state: r.state ?? {},
          count: Number(r.count) || 0,
          hasMore: r.hasMore === true,
          limits: r.limits ?? null,
        });
        setLoaded(true);
        setErr("");
        setNotice("");
        if (Number.isFinite(Number(r.count))) onCount?.(Number(r.count));
        const last = merged[merged.length - 1];
        setAwaiting(last?.role === "owner");
        if (added.length) noteActivity();
      };
      pollRef.current = poll;

      // 上翻只改跟随状态，不重置空闲计时、不退出回放；「回到底部」由它驱动。
      const onScroll = () => {
        const el = bodyRef.current;
        if (!el) return;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        stickRef.current = atBottom;
        setShowJump(!atBottom);
      };

      const jumpToBottom = () => {
        stickRef.current = true;
        setShowJump(false);
        const el = bodyRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      };

      const onInput = (event) => {
        const value = String(event?.target?.value ?? "").slice(0, CONSOLE_TEXT_MAX);
        setText(value);
        noteActivity();
      };

      const send = async () => {
        const value = text.trim();
        if (!value || sending || !canSend) return;
        setSending(true);
        setErr("");
        try {
          const body = { action: "send", text: value };
          if (room?.kind === "private" && room.id) body.characterId = room.id;
          const r = await api("/console-chat", { method: "POST", body });
          setText("");
          setAwaiting(true);
          noteActivity();
          const message = r?.message;
          if (message?.id) {
            const known = messagesRef.current.some((item) => item.id === message.id);
            const merged = (known ? messagesRef.current : [...messagesRef.current, message]).sort(consoleByTime);
            messagesRef.current = merged;
            lastIdRef.current = merged.length ? merged[merged.length - 1].id : "";
            setMessages(merged);
          }
        } catch (error) {
          const hint = error?.hint ? `；${error.hint}` : "";
          const next = error?.code === "CONSOLE_MAIN_OFF" ? "（先去开关页打开主循环）" : "";
          setErr(`${error?.message ?? error}${hint}${next}`);
        } finally {
          setSending(false);
        }
      };

      const onKeyDown = (event) => {
        noteActivity();
        if (event?.key !== "Enter" || event?.shiftKey) return;
        if (event?.nativeEvent?.isComposing === true || event?.isComposing === true) return;
        event.preventDefault();
        void send();
      };

      const toggleStream = () => {
        const next = !streamOn;
        if (!next) { streamRef.current.clear(); setStreamActive(0); }
        setQq?.("characterHome.memoryUi.consoleStream", next);
        noteActivity();
      };

      // 只在浏览器里改 draft；点底部保存才落盘（R5 不替主人保存）。
      const toggleReplay = () => {
        const next = !replayOn;
        setQq?.("characterHome.memoryUi.consoleReplay", next);
        if (!next) leaveReplay();
        noteActivity();
      };

      const changeSpeed = (value) => {
        const next = Math.max(0.5, Math.min(4, Number(value) || 2));
        // 调速是回放控件，不算「活动」：不能把正在跑的回放退出。
        setQq?.("characterHome.memoryUi.transientSpeed", next);
      };

      const head = consoleHeadText(state, mode, awaiting);
      const tone = consoleTone(state, mode);
      const activeSpeed = Math.max(0.5, Math.min(4, Number(ui?.transientSpeed) || 2));
      const replay = mode === "replay" ? replayRef.current : null;
      const replayLines = replay ? replay.full.slice(0, replay.pos).split("\n") : [];
      const replayProgress = replay && replay.full.length ? Math.min(100, (replay.pos / replay.full.length) * 100) : 0;
      const total = Number(meta?.count) || messages.length;
      const more = meta?.hasMore === true || total > messages.length;
      const showCount = text.length >= CONSOLE_COUNT_VISIBLE_AT;

      // 顶部房间切换：每个角色私聊 + 群房（群只列 /mobile-groups 回的，即本机有权限的）。
      const roomBar = h("div", { className: "qbw-room-switch", role: "tablist", "aria-label": "房间切换" },
        ...(rooms.length ? rooms.map((item) => {
          const on = item.key === roomKey;
          const groupTopic = item.kind === "group" ? groupTopicOf(item.room) : null;
          const avatar = item.kind === "group"
            ? h("span", { className: "qbw-room-chip-avatar is-group", "aria-hidden": "true" }, "群")
            : (avatarUrls[item.id]
              ? h("img", { className: "qbw-room-chip-avatar", src: avatarUrls[item.id], alt: "", loading: "lazy" })
              : h("span", { className: "qbw-room-chip-avatar is-text", "aria-hidden": "true" }, groupInitialOf(item.name)));
          return h("button", {
            key: item.key,
            type: "button",
            role: "tab",
            "aria-selected": on ? "true" : "false",
            className: `qbw-room-chip${on ? " on" : ""}`,
            title: item.kind === "group" ? `群聊：${item.name}${groupTopic ? `｜${groupTopic.text}` : ""}` : `和「${item.name}」的私聊`,
            onClick: () => { setRoomKey(item.key); setRoomNotice(""); setErr(""); setShowJump(false); },
          },
            avatar,
            h("span", { className: "qbw-room-chip-name" }, item.name),
            item.kind === "private" && item.enabled === false
              ? h("span", { className: "qbw-room-chip-state" }, "未启用")
              : null,
            item.kind === "group"
              ? h("span", { className: "qbw-room-chip-state" }, `${Math.max(0, Number(item.room?.memberCount) || 0)} 人`)
              : null,
            groupTopic
              ? h("span", { className: "qbw-room-chip-topic", title: groupTopicLabel(item.room) }, groupTopic.text)
              : null);
        }) : [h("span", { key: "empty", className: "qbw-hint" }, "还没有房间")]));

      // 群房：整块交给 GroupConsole（自己的 3 秒轮询 + 群管理卡）。
      if (room && room.kind === "group") {
        return h(GroupConsole, {
          key: room.key,
          room: room.room,
          roomBar,
          characters: characterList,
          avatarUrls,
          notice: roomNotice,
          onChanged: async () => { await loadRooms(); },
          onNotice: (value) => setRoomNotice(String(value || "")),
        });
      }

      const body = (() => {
        if (!loaded) {
          return notice
            ? h("div", { className: "qbw-console-empty" }, "暂时连不上控制台",
              h("small", null, "会自动重试；确认 DSH 与主循环在运行。"))
            : h("div", { className: "qbw-console-empty" }, "正在连接主循环…");
        }
        if (!character) return h("div", { className: "qbw-console-empty" }, "还没有运行身份", h("small", null, "先到「角色卡」选一个，再回来说话。"));
        if (mode === "replay") {
          return h("div", { className: "qbw-console-replay", "aria-label": "空闲回放" },
            replayLines.map((line, index) => h("div", { className: "qbw-console-replay-line", key: `${index}-${line.slice(0, 8)}` },
              h("span", { className: "qbw-console-replay-ln" }, String(index + 1).padStart(2, "0")),
              h("span", { className: "qbw-console-replay-text" }, line || " "))),
            h("span", { className: "qbw-console-cursor" }, "█"));
        }
        if (!messages.length) {
          return h("div", { className: "qbw-console-empty" }, "还没有对话",
            h("small", null, state.mainEnabled === true ? "说一句，ta 会在这里回你。" : "先到开关页打开主循环。"));
        }
        return messages.map((item) => h(ConsoleMessage, {
          key: item.id,
          item,
          streamOn,
          streamAt: streamRef.current.get(item.id),
        }));
      })();

      return h("div", { className: "qbw-console" + (mode === "replay" ? " is-replay" : "") },
        roomBar,
        h("div", { className: "qbw-console-head" },
          h("div", { className: "qbw-console-head-main" },
            h("span", { className: `qbw-console-status ${tone}` }, h("i"), head)),
          notice || (more && mode !== "replay")
            ? h("div", { className: "qbw-console-head-side" },
              notice ? h("span", { className: "qbw-console-notice" }, notice) : null,
              more && mode !== "replay" ? h("span", { className: "qbw-console-more" }, "更早的记录在短时记忆里") : null,
              more && mode !== "replay" ? h("span", { className: "qbw-console-total" }, `共 ${total} 条`) : null)
            : null),
        h("div", { className: "qbw-p48-console-body-wrap" },
          h("div", {
            className: "qbw-console-body",
            ref: bodyRef,
            onScroll,
            role: "log",
            "aria-live": "polite",
            "aria-label": "控制台对话",
          }, body),
          showJump
            ? h("button", {
              type: "button", className: "qbw-p48-jump",
              onClick: jumpToBottom, title: "回到底部并继续跟随",
            }, "↓ 回到底部")
            : null),
        mode === "replay"
          ? h("div", { className: "qbw-console-progress", "aria-hidden": "true" }, h("i", { style: { width: `${replayProgress}%` } }))
          : null,
        h("div", { className: "qbw-console-composer" },
          h("div", { className: "qbw-p48-composer-bar" },
            h("span", { className: "qbw-p48-bar-mode" + (mode === "replay" ? " replay" : "") }, mode === "replay" ? "REPLAY" : "LIVE"),
            h("span", { className: "qbw-p48-bar-text" }, `最近 ${messages.length} 条`),
            mode === "replay"
              ? h("div", { className: "qbw-console-speed", title: "回放速度；默认 2×" },
                h("span", { className: "qbw-console-speed-label" }, "SPEED"),
                ...[0.5, 1, 2, 4].map((value) => h("button", {
                  key: value, type: "button", className: activeSpeed === value ? "on" : "",
                  onClick: () => changeSpeed(value),
                }, `${value}×`)))
              : null,
            h("button", {
              type: "button",
              className: "qbw-p48-replay-toggle" + (replayOn ? " on" : ""),
              onClick: toggleReplay,
              title: replayOn ? "空闲 60 秒回放最近消息；点一下关掉" : "点一下打开：空闲 60 秒回放最近消息",
              "aria-pressed": replayOn ? "true" : "false",
            }, `空闲回放 ${replayOn ? "开" : "关"}`),
            h("span", { className: "qbw-p48-bar-spacer" }),
            showCount
              ? h("span", { className: "qbw-console-count" + (text.length >= CONSOLE_TEXT_MAX ? " full" : "") }, `${text.length}/${CONSOLE_TEXT_MAX}`)
              : null,
            h("label", {
              className: "qbw-console-live" + (streamOn ? " on" : ""),
              title: "打开后，新到的回复在界面逐字出现；旧消息不重播",
            },
              h("input", { type: "checkbox", checked: streamOn, onChange: toggleStream }),
              h("span", { className: "qbw-console-live-dot" + (streamOn ? " on" : "") }),
              "流式"),
            h("button", {
              type: "button", className: "qbw-p48-bar-btn",
              onClick: () => onOpenSettings?.(),
              title: "改消息条数、回放速度与流式开关",
            }, "显示设置")),
          h("div", { className: "qbw-p48-composer-island" },
            h("textarea", {
              className: "qbw-console-input",
              rows: 1,
              ref: inputRef,
              maxLength: CONSOLE_TEXT_MAX,
              value: text,
              placeholder: composerOff ? disabledHint : "对主循环说点什么…（Enter 发送，Shift+Enter 换行）",
              disabled: composerOff || sending,
              onChange: onInput,
              onKeyDown,
            }),
            h("button", {
              type: "button",
              className: "qbw-console-send",
              disabled: composerOff || sending || !text.trim(),
              onClick: () => void send(),
            }, sending ? "发送中…" : "发送")),
          err ? h("div", { className: "qbw-console-err" }, err) : null));
    }
