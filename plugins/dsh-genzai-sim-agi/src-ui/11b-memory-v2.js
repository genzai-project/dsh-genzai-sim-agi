/* ============================================================================
 * 11b-memory-v2 —— 角色之家 · 记忆四层（瞬时 / 短时 / 长时 / 关键）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 数据：GET /memory-v2?layer=transient|short|long|critical|digital&q=&category=&key=&limit=&gap=
 *       GET /memory-v2?layer=critical&entry=id
 *       POST /memory-v2 { action: add-comment | title-short | archive | forget | set-clarity | force-forget | restore | migrate }
 *       P58-R8：GET /memory-v2/inject-view（三个数）、GET /memory-v2/index-check + POST {action:"repair"}、
 *              GET /memory-v2/archive?q=&layer=&from=&to=… + POST /memory-v2/archive/restore、
 *              GET/POST /memory-v2/consolidation（P58-R9 整理草稿：逐条收 / 整份拒）
 * 四层四种看法：瞬时=终端回放；短时=一轮一卡；长时=日记卡；关键=两栏书页+评论；数字生命卡=归档区。
 * P25：6–10 标 [必读]，1–5 标 [可读]，清单只给线索；正文由角色用工具读；0 进数字生命卡。
 * ========================================================================== */
    const MEM_LAYERS = [
      ["transient", "瞬时"],
      ["short", "短时"],
      ["long", "长时"],
      ["critical", "关键"],
    ];
    const MEM_UI_DEFAULTS = Object.freeze({
      transientLines: 40,
      transientSpeed: 2,
      consoleMessages: 80,
      consoleStream: false,
      consoleReplay: true,
      shortGapMinutes: 30,
      shortMaxRounds: 40,
      shortCompact: true,
      longMaxEntries: 80,
      criticalMaxEntries: 120,
    });
    const MEM_LIMIT_MAX = Object.freeze({ transient: 200, short: 200, long: 300, critical: 500, digital: 500 });
    const MEM_CLARITY_MAX = 10;

    function memoryUiOf(qq) {
      const raw = qq?.characterHome?.memoryUi ?? {};
      const one = (key, min, max) => {
        const n = Number(raw[key]);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : MEM_UI_DEFAULTS[key];
      };
      const oneFloat = (key, min, max) => {
        const n = Number(raw[key]);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n * 10) / 10)) : MEM_UI_DEFAULTS[key];
      };
      const oneBool = (key) => raw[key] === true;
      return {
        transientLines: one("transientLines", 10, 200),
        transientSpeed: oneFloat("transientSpeed", 0.5, 4),
        consoleMessages: one("consoleMessages", 10, 200),
        consoleStream: oneBool("consoleStream"),
        consoleReplay: raw.consoleReplay !== false,
        shortGapMinutes: one("shortGapMinutes", 5, 240),
        shortMaxRounds: one("shortMaxRounds", 10, 200),
        // P52-R6：同一天同一场景的 1–2 条小轮次默认收进「当日流水」；关掉就回一轮一张卡。
        shortCompact: raw.shortCompact !== false,
        longMaxEntries: one("longMaxEntries", 10, 300),
        criticalMaxEntries: one("criticalMaxEntries", 10, 500),
      };
    }

    function memPad(n) { return String(Number(n) || 0).padStart(2, "0"); }
    function memClock(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso ?? "").slice(0, 5);
      return `${memPad(d.getHours())}:${memPad(d.getMinutes())}`;
    }
    // 控制台回放（11c）读系统的「减少动效」偏好；终端组件删掉后这个 helper 仍被它用。
    function prefersReducedMotion() {
      try { return Boolean(window?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches); } catch { return false; }
    }
    function memDay(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso ?? "").slice(0, 10);
      return `${d.getFullYear()}-${memPad(d.getMonth() + 1)}-${memPad(d.getDate())}`;
    }
    function memDateTime(iso) {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso ?? "");
      return `${memDay(iso)} ${memClock(iso)}`;
    }
    function memRange(start, end) {
      const a = memDateTime(start);
      const b = memClock(end);
      return start && end ? `${a} – ${b}` : a;
    }
    function memDuration(start, end) {
      const ms = Math.max(0, (Date.parse(end) || 0) - (Date.parse(start) || 0));
      if (ms < 60_000) return "不到 1 分钟";
      const minutes = Math.round(ms / 60_000);
      if (minutes < 60) return `${minutes} 分钟`;
      const hours = Math.floor(minutes / 60);
      const rest = minutes % 60;
      return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
    }
    function memSplit(value) {
      return String(value ?? "").split(/[，,、\n]/).map((item) => item.trim()).filter(Boolean);
    }
    function memOneLine(text, max = 80) {
      const value = String(text ?? "").replace(/\s+/g, " ").trim();
      return value.length > max ? `${value.slice(0, max)}…` : value;
    }
    function memScene(item) {
      if (item?.key === "console") return "主循环";
      if (item?.owner) return "QQ私聊（主人）";
      if (item?.key === "bili-dm") return "B站私信";
      // P77-FIX2：微信键/旧接口给的整串 scene 一律翻成短名（与 src/memory-labels.js 同一规则的口径），
      // 这样即使宿主还没重启、后端仍回旧 scene，页面也不会把整串会话键当标题。
      if (String(item?.key ?? "").startsWith("wechat:") || String(item?.scene ?? "").startsWith("wechat:")) return memWechatScene(item);
      if (item?.scene) return item.scene;
      if (item?.kind === "bili") return "B站";
      if (item?.kind === "pet") return "桌宠";
      if (item?.kind === "private") return "QQ 私聊";
      return item?.groupName || "QQ 群聊";
    }
    // 显示层兜底：只在键是 wechat:… 时用；不改任何存储键，也不参与检索/去重。
    function memWechatScene(item) {
      const source = String(item?.scene ?? "").startsWith("wechat:") ? String(item.scene) : String(item?.key ?? "");
      const parts = source.split(":");
      const kind = parts[2] === "group" || parts[2] === "private" ? parts[2] : "";
      if (kind === "group") {
        const room = String(item?.groupName || "").trim().slice(0, 12);
        return `微信 · ${room || "群聊"}`;
      }
      if (kind === "private") {
        const who = (item?.participants ?? []).find((name) => name && name !== "ta");
        return `微信 · ${String(who || "私聊").slice(0, 12)}`;
      }
      return "微信";
    }
    function memConversationLabel(item) {
      const key = String(item?.key ?? "");
      if (key.startsWith("wechat:")) return key.split(":")[2] === "group" ? "微信 · 群聊" : "微信 · 私聊";
      return String(item?.label || key || "对话");
    }
    function memScopeLabel(entry) {
      if (entry?.owner) return "QQ私聊（主人）";
      const scope = String(entry?.scope ?? "");
      if (scope === "bili") return "B站";
      if (scope === "bili-dm") return "B站私信";
      if (scope === "pet") return "桌宠";
      if (scope.startsWith("private:")) return "QQ 私聊";
      return entry?.groupName || "QQ 群聊";
    }
    function memScopePeople(entry) {
      return String(entry?.scope ?? "").startsWith("private:") ? ["主人"] : [];
    }
    function shortFallbackTitle(round) {
      const who = (round?.participants ?? []).filter((name) => name && name !== "ta");
      const lead = round?.kind === "private" ? `和${who[0] || "对方"}` : (memScene(round) || "对话");
      return `${lead} · ${memDateTime(round?.startedAt)}`;
    }
    function clarityValue(value) {
      const n = Number(value);
      return Number.isFinite(n) ? Math.max(0, Math.min(MEM_CLARITY_MAX, Math.round(n))) : MEM_CLARITY_MAX;
    }
    function clarityTone(value) {
      const v = clarityValue(value);
      return v <= 0 ? "zero" : v <= 5 ? "low" : "high";
    }
    function clarityText(value) {
      const v = clarityValue(value);
      if (v <= 0) return "已遗忘";
      if (v <= 5) return "可读线索";
      return "必读·自行读";
    }
    function ClarityBar({ value }) {
      const v = clarityValue(value);
      return h("span", { className: `qbw-clarity-bar ${clarityTone(v)}`, "aria-label": `清晰度 ${v}/10` },
        ...Array.from({ length: MEM_CLARITY_MAX }, (_, index) => h("i", {
          key: index, className: index < v ? "on" : "",
        })));
    }
    function ClarityChip({ value }) {
      const v = clarityValue(value);
      return h("span", { className: `qbw-chip qbw-clarity-chip ${clarityTone(v)}` },
        `清晰 ${v}`, h("small", null, clarityText(v)));
    }
    function ClarityEditor({ value, busy, onChange }) {
      const v = clarityValue(value);
      return h("div", { className: "qbw-clarity-edit" },
        h("span", { className: "qbw-clarity-edit-label" }, "清晰度"),
        h("input", {
          type: "range", min: 0, max: MEM_CLARITY_MAX, step: 1, value: v,
          onChange: (e) => { if (!busy) void onChange?.(clarityValue(e.target.value)); },
          "aria-label": "调整清晰度",
        }),
        h("b", null, v),
        h("span", { className: "qbw-hint" }, "0=进数字生命卡；1–5=角色只看标题/时间/场景"));
    }

    function deriveLongTitle(entry) {
      if (entry?.title) return entry.title;
      const line = String(entry?.review ?? entry?.thought ?? "").split(/[。！？!?\n]/).map((item) => item.trim()).filter(Boolean)[0] || "";
      return line ? `${line.slice(0, 18)}${line.length > 18 ? "…" : ""}` : "未命名日记";
    }
    function deriveLongPlace(entry) {
      if (entry?.place?.length) return entry.place.join("、");
      return memScopeLabel(entry);
    }
    function deriveLongPeople(entry) {
      if (entry?.people?.length) return entry.people.join("、");
      return memScopePeople(entry).join("、");
    }

    // ── 短时：一轮对话一张卡 ────────────────────────────────────────────────
    function ShortRoundCard({ round, busy, onTitle, onForget, onClarity }) {
      const [open, setOpen] = useState(false);
      const title = round.title || shortFallbackTitle(round);
      const named = Boolean(round.title);
      const clarity = clarityValue(round.clarity);
      return h("div", { className: `qbw-round-card ${clarityTone(clarity)}${clarity <= 0 ? " forgotten" : ""}` },
        h("div", {
          className: "qbw-round-head", role: "button", tabIndex: 0,
          onClick: () => setOpen((v) => !v),
          onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((v) => !v); } },
        },
          h("span", { className: "qbw-round-id" }, "ROUND"),
          h("div", { className: "qbw-round-main" },
            h("div", { className: "qbw-round-title" }, title,
              h(ClarityChip, { value: clarity }),
              named ? h("span", { className: "qbw-chip" }, round.titleSource === "owner" ? "主人取名" : "角色取名") : h("span", { className: "qbw-chip" }, "待取名"),
              !named ? h("button", {
                type: "button", className: "qbw-round-name",
                onClick: (e) => { e.stopPropagation(); void onTitle?.(round); },
                disabled: busy,
              }, busy ? "取名中…" : "让角色取名") : null),
            h("div", { className: "qbw-round-sub" },
              `${memScene(round) || "对话"} · ${memRange(round.startedAt, round.endedAt)} · ${(round.participants ?? []).join(" / ") || "对方"} · ${round.messageCount ?? 0} 条 · 角色${clarity >= 6 ? "清单标必读，自己读" : clarity >= 1 ? "清单标可读，自己读" : "已看不到"}`)),
          h("button", {
            type: "button", className: "qbw-btn3",
            onClick: (e) => { e.stopPropagation(); void onForget?.(round); },
            disabled: busy, title: "忘到 3 分；到 0 会进数字生命卡（先备份）",
          }, "遗忘"),
          h("span", { className: "qbw-round-duration" }, memDuration(round.startedAt, round.endedAt)),
          h("span", { className: "qbw-round-chev" }, open ? "▾" : "▸")),
        open ? h("div", { className: "qbw-chat" },
          h(ClarityEditor, {
            value: clarity, busy,
            onChange: (value) => onClarity?.(round, value),
          }),
          clarity <= 5 ? h("div", { className: "qbw-hint qbw-clarity-note" },
            clarity <= 0 ? "已到 0 分：这一轮会归档到数字生命卡，不再进提示词。"
              : "角色现在只看到标题/时间/场景；完整对话只在这里给主人看。") : null,
          ...(round.messages ?? []).map((message, index) => {
            const self = message.isSelf === true;
            const who = self ? "ta" : message.isOwner ? "主人" : (message.speaker || "对方");
            return h("div", { className: "qbw-chat-row " + (self ? "self" : "other"), key: message.id || `${index}-${message.at}` },
              h("div", { className: "qbw-chat-avatar" }, who.slice(0, 1)),
              h("div", { className: "qbw-chat-body" },
                h("div", { className: "qbw-chat-meta" }, h("b", null, who), h("span", null, memClock(message.at))),
                h("div", { className: "qbw-chat-bubble" }, message.text)));
          })) : null);
    }

    // ── 短时：当日流水（1–2 条小轮次合并显示；原始 id/正文不动）──────────────
    function shortRoundCount(round) {
      const n = Number(round?.messageCount);
      return Number.isFinite(n) ? n : (round?.messages ?? []).length;
    }
    function shortCompactKey(round) {
      return `${memDay(round?.startedAt)}|${memScene(round)}`;
    }
    // 输入是接口顺序（旧→新），输出是显示顺序（新→旧）：大轮次照旧一张卡，
    // 同一天同一场景的 1–2 条小轮次并成一张「当日流水」卡（组内 <2 轮不合并）。
    function shortDisplayItems(rounds, compact) {
      const list = Array.isArray(rounds) ? rounds : [];
      if (!compact) return [...list].reverse().map((round) => ({ type: "round", key: round.id, round }));
      const buckets = new Map();
      for (const round of list) {
        if (shortRoundCount(round) > 2) continue;
        const key = shortCompactKey(round);
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(round);
      }
      const merged = new Set([...buckets.entries()].filter(([, items]) => items.length >= 2).map(([key]) => key));
      const items = [];
      const emitted = new Set();
      for (let index = list.length - 1; index >= 0; index -= 1) {
        const round = list[index];
        const key = shortRoundCount(round) <= 2 && merged.has(shortCompactKey(round)) ? shortCompactKey(round) : "";
        if (key) {
          if (emitted.has(key)) continue;
          emitted.add(key);
          items.push({ type: "flow", key, rounds: buckets.get(key) ?? [], round });
          continue;
        }
        items.push({ type: "round", key: round.id, round });
      }
      return items;
    }

    function ShortCompactGroup({ group, busy, onTitle, onForget, onClarity }) {
      const [open, setOpen] = useState(false);
      const rounds = group?.rounds ?? [];
      const total = rounds.reduce((sum, round) => sum + shortRoundCount(round), 0);
      const top = clarityValue(Math.max(...rounds.map((round) => clarityValue(round.clarity))));
      const scene = memScene(rounds[0] ?? {});
      const day = memDay(rounds[0]?.startedAt);
      return h("div", { className: `qbw-round-card qbw-flow-card ${clarityTone(top)}` },
        h("div", {
          className: "qbw-round-head", role: "button", tabIndex: 0,
          onClick: () => setOpen((v) => !v),
          onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((v) => !v); } },
        },
          h("span", { className: "qbw-round-id" }, "FLOW"),
          h("div", { className: "qbw-round-main" },
            h("div", { className: "qbw-round-title" }, `当日流水 · ${total} 条`,
              h(ClarityChip, { value: top }),
              h("span", { className: "qbw-chip" }, `${rounds.length} 轮`)),
            h("div", { className: "qbw-round-sub" },
              `${scene} · ${day} · 1–2 条的小轮次合并显示；原始轮次和 id 都还在`)),
          h("span", { className: "qbw-round-chev" }, open ? "▾" : "▸")),
        open ? h("div", { className: "qbw-chat" },
          ...rounds.map((round) => {
            const clarity = clarityValue(round.clarity);
            const title = round.title || shortFallbackTitle(round);
            return h("div", { className: "qbw-flow-row", key: round.id },
              h("span", { className: "qbw-flow-time" }, memClock(round.startedAt)),
              h("span", { className: "qbw-flow-title" }, title),
              h(ClarityChip, { value: clarity }),
              h("span", { className: "qbw-flow-id" }, `id=${round.id}`),
              h("span", { className: "qbw-flow-count" }, `${shortRoundCount(round)} 条`),
              h("input", {
                className: "qbw-flow-clarity", type: "range", min: 0, max: MEM_CLARITY_MAX, step: 1,
                value: clarity, disabled: !!busy, "aria-label": `调整 ${round.id} 的清晰度`,
                onChange: (e) => { if (!busy) void onClarity?.(round, clarityValue(e.target.value)); },
              }),
              !round.title ? h("button", {
                type: "button", className: "qbw-round-name", disabled: busy,
                onClick: (e) => { e.stopPropagation(); void onTitle?.(round); },
              }, busy ? "取名中…" : "让角色取名") : null,
              h("button", {
                type: "button", className: "qbw-btn3", disabled: busy, title: "忘到 3 分；到 0 会进数字生命卡（先备份）",
                onClick: (e) => { e.stopPropagation(); void onForget?.(round); },
              }, "遗忘"));
          }),
          h("div", { className: "qbw-hint" }, "0=进数字生命卡；1–5=角色只看标题/时间")) : null);
    }

    // ── 长时：日记卡 ───────────────────────────────────────────────────────
    function LongDiaryCard({ entry, busy, onForget, onClarity }) {
      const [open, setOpen] = useState(false);
      const title = deriveLongTitle(entry);
      const place = deriveLongPlace(entry);
      const people = deriveLongPeople(entry);
      const migration = entry.source === "migration";
      const clarity = clarityValue(entry.clarity);
      return h("div", { className: `qbw-diary-card ${clarityTone(clarity)}` },
        h("div", {
          className: "qbw-diary-head", role: "button", tabIndex: 0,
          onClick: () => setOpen((v) => !v),
          onKeyDown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((v) => !v); } },
        },
          h("span", { className: "qbw-diary-mark" }, migration ? "旧" : "日"),
          h("div", { className: "qbw-diary-main" },
            h("div", { className: "qbw-diary-title" }, title,
              h(ClarityChip, { value: clarity }),
              migration ? h("span", { className: "qbw-chip" }, "旧版迁移") : null,
              entry.legacyOf?.length ? h("span", { className: "qbw-chip" }, `整理自 ${entry.legacyOf.length} 条`) : null),
            h("div", { className: "qbw-diary-sub" },
              `${memDateTime(entry.at)} · ${place}${people ? ` · ${people}` : ""}${entry.tags?.length ? ` · ${entry.tags.join(" / ")}` : ""} · 角色${clarity >= 6 ? "清单标必读，自己读" : clarity >= 1 ? "清单标可读，自己读" : "已看不到"}`)),
          h("button", {
            type: "button", className: "qbw-btn3",
            onClick: (e) => { e.stopPropagation(); void onForget?.(entry); },
            disabled: busy, title: "忘到 3 分；到 0 会进数字生命卡",
          }, "遗忘"),
          h("span", { className: "qbw-round-chev" }, open ? "▾" : "▸")),
        open ? h("div", { className: "qbw-diary-body" },
          h(ClarityEditor, {
            value: clarity, busy,
            onChange: (value) => onClarity?.(entry, value),
          }),
          h("div", { className: "qbw-diary-meta" },
            h("span", null, `时间 ${memDateTime(entry.at)}`),
            h("span", null, `地点 ${place || "未记"}`),
            h("span", null, `人物 ${people || "未记"}`)),
          h("div", { className: "qbw-diary-section" },
            h("h5", null, "经过"),
            h("p", null, entry.review || "（未记录）")),
          entry.thought ? h("blockquote", { className: "qbw-diary-thought" },
            h("h5", null, "想法 / 感悟"),
            h("p", null, entry.thought)) : null,
          entry.tags?.length ? h("div", { className: "qbw-chips" }, ...entry.tags.map((tag) => h("span", { className: "qbw-chip", key: tag }, tag))) : null) : null);
    }

    // ── 关键：两栏书页 + 评论 ──────────────────────────────────────────────
    function CriticalMemoryPage({ data, detail, busy, category, setCategory, onSelect, onAddComment, onForget, onForceForget }) {
      const [commentText, setCommentText] = useState("");
      const [commentBusy, setCommentBusy] = useState(false);
      const [commentErr, setCommentErr] = useState("");
      const records = data?.records ?? [];
      const entry = detail?.entry ?? null;
      const comments = detail?.comments ?? [];
      const entryPending = Boolean(entry && (entry.forgetPending || records.find((item) => item.id === entry.id)?.forgetPending));
      const submitComment = async () => {
        if (!entry || !commentText.trim()) return;
        setCommentBusy(true);
        setCommentErr("");
        try {
          await onAddComment?.(entry, commentText.trim());
          setCommentText("");
        } catch (error) {
          setCommentErr(String(error?.message ?? error));
        } finally {
          setCommentBusy(false);
        }
      };
      const body = entry ? (entry.story
        ? String(entry.story).split(/\n{2,}/).filter(Boolean).map((p, i) => h("p", { key: `p${i}` }, p))
        : [
          ["起因", entry.cause],
          ["经过与想法", entry.process],
          ["结果", entry.result],
          ["总结", entry.conclusion],
        ].filter(([, text]) => text).map(([label, text]) => h("div", { className: "qbw-crit-section", key: label },
          h("h5", null, label), h("p", null, text)))) : null;
      return h("div", { className: "qbw-crit" },
        h("div", { className: "qbw-crit-list" },
          h("div", { className: "qbw-crit-list-head" },
            h("span", null, `${records.length} 条`),
            h("span", { className: "qbw-hint" }, "按时间倒序")),
          h("div", { className: "qbw-chips qbw-crit-cats" },
            h("button", { type: "button", className: "qbw-chip" + (!category ? " on" : ""), onClick: () => setCategory?.("") }, "全部"),
            ...(data?.categories ?? []).map((cat) => h("button", {
              key: cat.id, type: "button", className: "qbw-chip" + (category === cat.id ? " on" : ""),
              onClick: () => setCategory?.(cat.id),
            }, cat.label))),
          h("div", { className: "qbw-crit-rows" },
            records.length ? records.map((item) => h("button", {
              key: item.id, type: "button",
              className: "qbw-crit-row" + (entry?.id === item.id ? " on" : "") + (item.forgetPending ? " forget-pending" : ""),
              onClick: () => onSelect?.(item.id),
            },
              h("span", { className: "qbw-crit-cat" }, item.categoryLabel || item.category),
              h("span", { className: "qbw-crit-row-main" },
                h("b", null, item.title || item.summary || "未命名关键记忆"),
                h("small", null, `${String((item.time ?? [])[0] || item.createdAt || "").slice(0, 10)}${item.people?.length ? ` · ${item.people.join("、")}` : ""}`)),
              item.forgetPending ? h("span", { className: "qbw-chip qbw-forget-pending" }, "待遗忘") : null,
              h("span", { className: "qbw-crit-count" }, `${item.commentCount ?? 0} 评`)))
              : h(EmptyState, {
                title: "这一层还没有关键记忆",
                when: "ta 标成「关键」或系统按规则归档时才有；被遗忘的会进数字生命卡",
              })),
        ),
        h("div", { className: "qbw-crit-reader" + (entryPending ? " forget-pending" : "") },
          entry ? h("div", null,
            h("div", { className: "qbw-crit-reader-head" },
              h("div", null,
                h("h3", null, entry.title || entry.summary || "未命名关键记忆"),
                h("div", { className: "qbw-crit-meta" },
                  h("span", null, `时间 ${(entry.time ?? []).join(" / ") || "未记"}`),
                  h("span", null, `地点 ${(entry.place ?? []).join(" / ") || "未记"}`),
                  h("span", null, `人物 ${(entry.people ?? []).join(" / ") || "未记"}`)),
                h("div", { className: "qbw-chips" },
                  h("span", { className: "qbw-chip" }, data?.categories?.find((x) => x.id === entry.category)?.label || entry.category || "关键"),
                  entry.style ? h("span", { className: "qbw-chip" }, entry.style) : null,
                  entry.source === "migration" ? h("span", { className: "qbw-chip" }, "旧版迁移") : null,
                  entryPending ? h("span", { className: "qbw-chip qbw-forget-pending" }, "待遗忘") : null)),
              h("div", { className: "qbw-actions" },
                entryPending ? h("span", { className: "qbw-hint" }, "已提醒主循环；同意后进数字生命卡。") : null,
                entryPending
                  ? h(Btn, { kind: "qbw-btn3", onClick: () => onForceForget?.(entry), disabled: busy }, "强制归档")
                  : h(Btn, { kind: "qbw-btn3", onClick: () => onForget?.(entry), disabled: busy }, "遗忘"))),
            h("div", { className: "qbw-crit-story" }, body || h("p", { className: "qbw-hint" }, "这条关键记忆还没有正文。")),
            h("div", { className: "qbw-comments" },
              h("div", { className: "qbw-comments-head" },
                h("h5", null, `评论 ${comments.length}`),
                h(HoverHint, { text: "主人和角色都能写评论；评论只在这条关键记忆里出现，不会全量注入提示词。单条最多 2000 字。" })),
              comments.length ? h("div", { className: "qbw-comment-list" },
                ...comments.map((comment) => h("div", { className: "qbw-comment", key: comment.id },
                  h("div", { className: "qbw-comment-meta" },
                    h("b", null, comment.author),
                    h("span", { className: "qbw-chip" }, comment.authorType === "model" ? "角色" : "主人"),
                    h("span", null, memDateTime(comment.at))),
                  h("div", null, comment.text))))
                : h(EmptyState, {
                  title: "还没有评论",
                  when: "在这条关键记忆下面写一句，以后翻到它时会一起出现；最多 2000 字",
                }),
              h("div", { className: "qbw-comment-add" },
                h("textarea", {
                  // P64-R5：2000 字上限常显 + 硬 maxLength（原来看不见上限，写超了才被后端拒）。
                  className: "qbw-textarea", rows: 2, placeholder: "写下你的评论…（最多 2000 字）",
                  maxLength: 2000,
                  value: commentText, onChange: (e) => setCommentText(e.target.value),
                }),
                h("span", { className: "qbw-hint" }, `${String(commentText || "").length}/2000 字`),
                h(Btn, { kind: "qbw-btn2", onClick: submitComment, disabled: commentBusy || !!busy || !commentText.trim() }, commentBusy ? "提交中…" : "写下评论")),
              commentErr
                ? h(ErrorBar, {
                  message: commentErr,
                  hint: "下一步：再点一次「写下评论」；还失败就刷新页面重试",
                  onRetry: () => { void submitComment(); },
                  retryText: "重试",
                })
                : null)) : h("div", { className: "qbw-crit-empty" }, "从左边选一条关键记忆；这里会像书一样展开。")));
    }

    // ── 数字生命卡：被遗忘的归档区 ─────────────────────────────────────────
    function DigitalLifePanel({ data, busy, onRestore, onBack }) {
      const items = data?.items ?? [];
      const layerLabel = { short: "短时", long: "长时", critical: "关键" };
      const reasonLabel = {
        "clarity-0": "清晰度到 0",
        capacity: "容量超限",
        owner: "主人归档",
        "forget-approved": "主循环同意遗忘",
        "forget-forced": "主人强制遗忘",
      };
      return h("div", { className: "qbw-digital" },
        h("div", { className: "qbw-p48-mem-backrow" },
          h("button", {
            type: "button", className: "qbw-p48-mem-back",
            onClick: () => onBack?.(),
            title: "回到瞬时层",
          }, "← 返回记忆")),
        h("div", { className: "qbw-crit-list-head" },
          h("span", null, `${items.length} 条归档`),
          h("span", { className: "qbw-hint" }, "被遗忘的正文完整留在这里；恢复后回到原层、清晰度 8。")),
        items.length ? h("div", { className: "qbw-digital-list" },
          ...items.map((item) => h("div", { className: "qbw-digital-card", key: item.id },
            h("span", { className: "qbw-digital-layer" }, layerLabel[item.layer] || item.layer),
            h("div", { className: "qbw-digital-main" },
              h("b", null, item.title || "未命名记忆"),
              h("small", null, `${memDateTime(item.at)} · ${reasonLabel[item.reason] || item.reason || "归档"}`)),
            h(Btn, {
              kind: "qbw-btn3", disabled: busy,
              onClick: () => onRestore?.(item),
              title: "恢复到原层，清晰度 8；短时会把对话写回",
            }, "恢复")))) : h("div", { className: "qbw-mem-empty" }, "数字生命卡还是空的；被遗忘的记忆会到这里。"));
    }

    // ── 显示设置 ───────────────────────────────────────────────────────────
    function MemoryDisplaySettings({ qq, setQq, onClose }) {
      const ui = memoryUiOf(qq);
      const cfg = { characterHome: { ...(qq?.characterHome ?? {}), memoryUi: ui } };
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) onClose?.(); } },
        h("div", { className: "qbw-modal qbw-mem-modal qbw-mem-settings", onClick: (e) => e.stopPropagation() },
          h("h3", null, "记忆设置"),
          h("p", { className: "qbw-hint" }, "显示条数只影响这一页；清晰度/容量/注入会影响提示词。改完点页面底部保存。"),
          h(FieldGroups, {
            groups: [{
              group: "记忆页显示",
              note: "瞬时只做视觉回放；短时按轮次；长时/关键按条数",
              fields: MEMORY_UI_FIELDS,
            }, {
              group: "记忆规则（提示词）",
              note: "只影响清晰度/容量/注入；改完点页面底部保存。容量按字数，0 分进数字生命卡。",
              // P64-R5：旧兼容字段（previewChars / autoRecall）从主组里挑出来，单独收进「兼容」。
              fields: MEMORY_CLARITY_FIELDS.filter((field) => !String(field?.label ?? "").includes("兼容")),
            }, {
              group: "兼容（旧字段）",
              note: "旧版本留下的字段；只在还原老配置时用得上，平时不用动。",
              fields: MEMORY_CLARITY_FIELDS.filter((field) => String(field?.label ?? "").includes("兼容")),
            }, {
              group: "主动回忆",
              note: "只在有由头时提 1–3 行旧事指针；无命中不出现。向量默认关，失败/超时退词法。",
              fields: MEMORY_RECALL_FIELDS,
            }],
            cfg,
            set: setQq || (() => {}),
          }),
          h("div", { className: "qbw-actions" }, h(Btn, { kind: "qbw-btn2", onClick: onClose }, "关闭"))));
    }

    // ── P58-R8：索引体检横幅（磁盘篇数 ↔ 索引条数） ────────────────────────
    function MemoryIndexWarn({ check, busy, onRepair }) {
      if (!check) return null;
      const long = check.long ?? {};
      const critical = check.critical ?? {};
      const bits = [];
      if ((long.missing?.length ?? 0) > 0) bits.push(`长时缺 ${long.missing.length} 条`);
      if ((long.orphans?.length ?? 0) > 0) bits.push(`长时多 ${long.orphans.length} 条`);
      if ((critical.missing?.length ?? 0) > 0) bits.push(`关键缺 ${critical.missing.length} 条`);
      if ((critical.orphans?.length ?? 0) > 0) bits.push(`关键多 ${critical.orphans.length} 条`);
      if ((critical.unfixable ?? 0) > 0) bits.push(`${critical.unfixable} 篇 .md 解析不了`);
      // 一致时不要挂红条（P58-R14 修：旧实现只要拿到体检结果就显示「索引不一致」）。
      const mismatch = bits.length > 0 || check.ok === false
        || (Number.isFinite(Number(long.disk)) && Number.isFinite(Number(long.index)) && Number(long.disk) !== Number(long.index))
        || (Number.isFinite(Number(critical.disk)) && Number.isFinite(Number(critical.index)) && Number(critical.disk) !== Number(critical.index));
      if (!mismatch) return null;
      return h("div", { className: "qbw-mem-indexwarn", title: "磁盘上的记忆篇数和索引里的条数对不上；先备份 index.json 再重建" },
        h("b", null, "索引不一致"),
        h("span", null, `长时 磁盘 ${long.disk ?? "—"} 篇 / 索引 ${long.index ?? "—"} 条`),
        h("span", null, `关键 磁盘 ${critical.disk ?? "—"} 篇 / 索引 ${critical.index ?? "—"} 条`),
        bits.length ? h("span", { className: "qbw-mem-indexwarn-bits" }, bits.join("；")) : null,
        h(Btn, { kind: "qbw-btn2", disabled: busy, onClick: () => onRepair?.(), title: "先备份 index.json/INDEX.md，再用磁盘正文重建索引" }, "一键修"));
    }

    // ── P58-R9：整理草稿抽屉（逐条 收 / 不收，整份拒） ─────────────────────
    function ConsolidationDrawer({ data, busy, onApply, onReject, onClose, skipSelfView, setSkipSelfView }) {
      const draft = data?.draft ?? null;
      const drafts = data?.drafts ?? [];
      const [picked, setPicked] = useState({});   // {"experience:0": true, "correction:0": true}
      const [selfView, setSelfView] = useState("");
      const items = [];
      (draft?.experiences ?? []).forEach((item, index) => items.push({ kind: "experience", index, item }));
      (draft?.corrections ?? []).forEach((item, index) => items.push({ kind: "correction", index, item }));
      const key = (kind, index) => `${kind}:${index}`;
      const chosen = items.filter((entry) => picked[key(entry.kind, entry.index)]);
      const done = draft?.status && draft.status !== "pending" && draft.status !== "partial";
      const accepted = chosen.map((entry) => ({ kind: entry.kind, index: entry.index }));
      const labelOf = (entry) => (entry.kind === "experience"
        ? `经历 · ${entry.item?.title || entry.item?.review?.slice(0, 18) || "（无标题）"}`
        : `纠正 · ${entry.item?.title || entry.item?.summary?.slice(0, 18) || "（无标题）"}`);
      const detailOf = (entry) => (entry.kind === "experience" ? entry.item?.review : entry.item?.conclusion || entry.item?.summary) || "";
      // P64-R5：关抽屉前保护手写的「认识页」——写了一半关掉不该无声丢掉。
      const closeDrawer = async () => {
        if (!done && selfView.trim()) {
          const okay = await askConfirm({
            title: "「认识页」写了还没写进去",
            message: "关掉抽屉会丢掉这段文字；要保留就先点「收下并写入」。",
            confirmText: "丢弃并关闭",
            cancelText: "继续写",
            danger: true,
          });
          if (!okay) return;
        }
        onClose?.();
      };
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) void closeDrawer(); } },
        h("div", { className: "qbw-modal qbw-mem-modal qbw-cons", onClick: (e) => e.stopPropagation() },
          h("h3", null, "整理草稿 · 逐条过目",
            h(HoverHint, { text: "这是本地模型每周整理出来的草稿。没点「收」的一条都不会写进记忆；直接关掉也什么都不写。" })),
          !draft ? h("p", { className: "qbw-hint" }, drafts.length ? "草稿读取中…" : "还没有整理草稿；到点（每周）本地模型会先起草，等你过目。") : null,
          draft ? h("div", { className: "qbw-cons-head" },
            h("b", null, draft.id),
            h("span", { className: `qbw-badge ${draft.status === "applied" ? "ok" : ""}` }, draft.status === "partial" ? "部分收下" : draft.status === "applied" ? "已写入" : draft.status === "rejected" ? "已整份拒" : "待过目"),
            h("span", null, `${(draft.experiences ?? []).length} 条经历 / ${(draft.corrections ?? []).length} 条纠正`),
            draft.reviewedBy ? h("span", null, `批的人：${draft.reviewedBy}`) : null,
            draft.rejectedCount != null ? h("span", null, `收 ${draft.acceptedCount ?? 0} 条 / 拒 ${draft.rejectedCount ?? 0} 条`) : null) : null,
          draft ? h("div", { className: "qbw-cons-body" },
            items.length ? items.map((entry) => h("button", {
              key: key(entry.kind, entry.index),
              type: "button",
              className: "qbw-cons-item" + (picked[key(entry.kind, entry.index)] ? " on" : ""),
              disabled: busy || done,
              onClick: () => setPicked((prev) => ({ ...prev, [key(entry.kind, entry.index)]: !prev[key(entry.kind, entry.index)] })),
              title: "点一下在「收 / 不收」之间切换",
            },
              h("span", { className: "qbw-cons-pick" }, picked[key(entry.kind, entry.index)] ? "收" : "不收"),
              h("span", { className: "qbw-cons-main" },
                h("b", null, labelOf(entry)),
                h("small", null, memOneLine(detailOf(entry), 90)))))
              : h("div", { className: "qbw-hint" }, "这份草稿没有可收的条目（低质/空草稿）；可以直接整份拒。"),
            draft.lowQuality ? h("div", { className: "qbw-hint" }, "这份草稿被标记为低质：没有带 source 且能对上原文的经历。") : null,
            (draft.questions ?? []).length ? h("div", { className: "qbw-cons-questions" },
              h("b", null, "自测题（写认识页时可带上）"),
              ...(draft.questions ?? []).map((question, index) => h("small", { key: `q${index}` }, `${index + 1}. ${question}`))) : null,
            done ? null : h("label", { className: "qbw-cons-selfview" },
              h("input", { type: "checkbox", checked: !skipSelfView, onChange: (e) => setSkipSelfView?.(!e.target.checked) }),
              h("span", null, "顺手写一版认识页（可选，主循环/主人手写；不写就只存经历和纠正）")),
            (!skipSelfView && !done) ? h("textarea", {
              className: "qbw-input qbw-cons-text",
              value: selfView,
              placeholder: "## 我现在怎么看\n判断：…\n依据：…\n改动记录：…",
              onChange: (e) => setSelfView(e.target.value),
            }) : null) : null,
          h("div", { className: "qbw-actions" },
            draft && !done ? h(Btn, {
              kind: "qbw-btn2", disabled: busy,
              onClick: () => onApply?.({ draftId: draft.id, accepted, editedSelfView: (!skipSelfView ? selfView : "") }),
              title: "只写你点了「收」的那几条",
            }, `收下并写入 ${chosen.length} 条`) : null,
            draft && !done ? h(Btn, {
              kind: "qbw-btn3", disabled: busy,
              onClick: () => onReject?.(draft),
              title: "整份草稿都不写，留一条「拒」的审计",
            }, "整份拒") : null,
            h(Btn, { kind: "qbw-btn3", onClick: () => { void closeDrawer(); } }, "关闭"))));
    }

    function MemoryStatCard({ title, value, unit, sub, rows, hint, active }) {
      return h("div", { className: "qbw-mem-card" + (active ? " on" : ""), title: hint || "" },
        h("div", { className: "qbw-mem-card-head" },
          h("b", null, title),
          hint ? h(HoverHint, { text: hint }) : null),
        h("div", { className: "qbw-mem-card-value" },
          h("b", null, value),
          unit ? h("span", null, unit) : null),
        sub ? h("div", { className: "qbw-mem-card-sub" }, sub) : null,
        h("div", { className: "qbw-mem-card-rows" },
          ...(rows ?? []).map(([label, text]) => h("span", { key: label }, h("i", null, label), text))));
    }

    function MemoryV2Panel({ qq, setQq, busy, setBusy, toast, reload, initialLayer = "transient",
      currentCharacterId, currentCharacterName }) {
      const [layer, setLayer] = useState(initialLayer);
      const [data, setData] = useState(null);
      const [stats, setStats] = useState(null);
      const [detail, setDetail] = useState(null);
      const [err, setErr] = useState("");
      const [query, setQuery] = useState("");
      const [category, setCategory] = useState("");
      const [conversation, setConversation] = useState("");
      const [scopeFilter, setScopeFilter] = useState("");
      const [limit, setLimit] = useState(null);
      const [showSettings, setShowSettings] = useState(false);
      const [busyLocal, setBusyLocal] = useState("");
      const [termSpeed, setTermSpeed] = useState(memoryUiOf(qq).transientSpeed);
      const [consoleCount, setConsoleCount] = useState(null);
      // P58-R8：三个数（inject-view）/ 索引体检 / 归档筛选；P58-R9：整理草稿抽屉。
      const [injectView, setInjectView] = useState(null);
      const [indexCheck, setIndexCheck] = useState(null);
      const [archiveLayer, setArchiveLayer] = useState("");
      const [archiveFrom, setArchiveFrom] = useState("");
      const [archiveTo, setArchiveTo] = useState("");
      const [consOpen, setConsOpen] = useState(false);
      const [consData, setConsData] = useState(null);
      const [consSkipSelfView, setConsSkipSelfView] = useState(true);
      const ui = memoryUiOf(qq);
      const layerLimit = limit ?? (layer === "long" ? ui.longMaxEntries : layer === "critical" ? ui.criticalMaxEntries : layer === "short" ? ui.shortMaxRounds : 200);
      const locked = !!busy || !!busyLocal;
      const conversationOptions = data?.conversations ?? [];
      const shortRounds = (data?.rounds ?? []).filter((round) => !conversation || String(round.key ?? "") === conversation);
      const shortItems = shortDisplayItems(shortRounds, ui.shortCompact);
      const scopeOptions = [...new Set((data?.records ?? []).map((entry) => String(entry.scope ?? "")).filter(Boolean))];
      const longRecords = (data?.records ?? []).filter((entry) => !scopeFilter || String(entry.scope ?? "") === scopeFilter);
      // P60-R9：记忆页读写的对象 = 运行身份（R8 单指针）；瞬时层也是同一条身份。
      const targetId = String(currentCharacterId || "").trim();
      const editingName = String(currentCharacterName || data?.character?.name || "").trim();
      // P58-R14：写入提示带上角色名，防改错人。
      const withWho = (text) => (editingName ? `${text} · ${editingName}` : text);
      useEffect(() => { setTermSpeed(ui.transientSpeed); }, [ui.transientSpeed]);
      // 换角色后上一角色的详情/归档抽屉都不再适用，清掉避免把 A 的评论写到 B。
      const lastEditingRef = useRef(targetId);
      useEffect(() => {
        if (lastEditingRef.current === targetId) return;
        lastEditingRef.current = targetId;
        setDetail(null);
        setConsOpen(false);
        setConsData(null);
        setArchiveLayer("");
        setArchiveFrom("");
        setArchiveTo("");
        setConversation("");
        setScopeFilter("");
      }, [targetId]);

      // P48-R4：瞬时层把整页撑满（给 .qbw-body 加临时 class）；切层、卸载都清掉，别影响别的页。
      useEffect(() => {
        const body = typeof document !== "undefined" ? document.querySelector(".qbw-body") : null;
        if (!body) return undefined;
        body.classList.toggle("qbw-p48-mem-fill", layer === "transient");
        return () => { body.classList.remove("qbw-p48-mem-fill"); };
      }, [layer]);

      const loadDetail = useCallback(async (id) => {
        if (!id) { setDetail(null); return; }
        try {
          const r = await api(withCharacterId(`/memory-v2?layer=critical&entry=${encodeURIComponent(id)}`, targetId));
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          setDetail(r);
        } catch (error) {
          setDetail(null);
          toast?.(`✗ ${error.message}`);
        }
      }, [toast, targetId]);

      const load = useCallback(async () => {
        setErr("");
        try {
          const params = new URLSearchParams({ layer, limit: String(Math.min(MEM_LIMIT_MAX[layer] || 200, layerLimit)) });
          params.set("gap", String(ui.shortGapMinutes));
          if (targetId) params.set("id", targetId);
          if (query.trim()) params.set("q", query.trim());
          if (layer === "critical" && category) params.set("category", category);
          // P58-R8：数字生命卡走归档搜索（关键词 + 层 + 时间范围）；其余仍走记忆快照。
          let memoryUrl = `/memory-v2?${params.toString()}`;
          if (layer === "digital") {
            const archiveParams = new URLSearchParams({ limit: String(Math.min(MEM_LIMIT_MAX.digital, layerLimit)) });
            if (targetId) archiveParams.set("id", targetId);
            if (query.trim()) archiveParams.set("q", query.trim());
            if (archiveLayer) archiveParams.set("layer", archiveLayer);
            if (archiveFrom) archiveParams.set("from", archiveFrom);
            if (archiveTo) archiveParams.set("to", archiveTo);
            memoryUrl = `/memory-v2/archive?${archiveParams.toString()}`;
          }
          const [r, view] = await Promise.all([
            api(memoryUrl),
            // 三个数走单独接口（只读）；失败不影响列表。
            api(withCharacterId("/memory-v2/inject-view?face=main", targetId)).catch(() => null),
          ]);
          if (r.ok === false) { setErr(`${r.error}${r.hint ? `；${r.hint}` : ""}`); setData(null); return; }
          setData(r);
          if (r.stats) setStats(r.stats);
          if (view && view.ok !== false) setInjectView(view);
          setIndexCheck(r.indexCheck ?? view?.indexCheck ?? null);
          if (layer !== "critical") setDetail(null);
        } catch (error) {
          setErr(`读取记忆失败：${error.message}`);
        }
      }, [layer, layerLimit, query, category, ui.shortGapMinutes, archiveLayer, archiveFrom, archiveTo, targetId]);

      useEffect(() => {
        // 首屏立即读；只有在输入搜索词时才防抖，避免一进来先空白 300ms。
        const timer = setTimeout(() => { void load(); }, query.trim() ? 300 : 0);
        return () => clearTimeout(timer);
      }, [load]);

      useEffect(() => {
        if (layer !== "critical") return;
        if (!data?.records?.length) { setDetail(null); return; }
        const current = detail?.entry?.id;
        if (current && data.records.some((item) => item.id === current)) return;
        void loadDetail(data.records[0].id);
      }, [data, layer, detail?.entry?.id, loadDetail]);

      const switchLayer = (next) => {
        setLayer(next);
        setData(null);
        setDetail(null);
        setLimit(null);
        setConversation("");
        setScopeFilter("");
      };

      const changeSpeed = (value) => {
        const next = Math.max(0.5, Math.min(4, Number(value) || 2));
        setTermSpeed(next);
        setQq?.("characterHome.memoryUi.transientSpeed", next);
      };

      const titleRound = async (round) => {
        if (locked) return;
        setBusyLocal("title");
        try {
          const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "title-short", roundId: round.id, gapMinutes: ui.shortGapMinutes } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho("✓ 角色已取名"));
          await load();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const setClarityFor = async (kind, item, value) => {
        if (!item?.id) return;
        setBusyLocal("clarity");
        try {
          const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "set-clarity", layer: kind, id: item.id, value } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho(`✓ 清晰度 ${r.value ?? value}`));
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const forgetRound = async (round) => {
        if (!round?.id) return;
        setBusyLocal("forget");
        try {
          const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "forget", layer: "short", id: round.id } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho("✓ 已忘到 3 分"));
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const forgetLong = async (entry) => {
        if (!entry?.id) return;
        setBusyLocal("forget");
        try {
          const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "forget", layer: "long", id: entry.id } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho("✓ 已忘到 3 分"));
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const forgetCritical = async (entry) => {
        if (!entry?.id) return;
        setBusyLocal("forget");
        try {
          const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "forget", layer: "critical", id: entry.id } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho("✓ 已提醒主循环；同意后进数字生命卡"));
          await load();
          if (detail?.entry?.id === entry.id) await loadDetail(entry.id);
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const forceForgetCritical = async (entry) => {
        if (!entry?.id) return;
        if (!(await askConfirm({
          title: "强制归档这条关键记忆？",
          message: "不看主循环意见，直接归档到数字生命卡；之后仍可恢复。",
          confirmText: "强制归档",
          danger: true,
        }))) return;
        setBusyLocal("forget");
        try {
          const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "force-forget", layer: "critical", id: entry.id } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho("✓ 已强制归档"));
          setDetail(null);
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const restoreDigital = async (item) => {
        if (!item?.id) return;
        setBusyLocal("restore");
        try {
          // P58-R8：恢复走归档接口（恢复前先把归档件备份到 _work）。
          const r = await api(withCharacterId("/memory-v2/archive/restore", targetId), { method: "POST", body: { id: item.id, layer: item.layer } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho(`✓ ${r.alreadyRestored ? "早就恢复过了" : `已恢复${r.clarity ? `到清晰度 ${r.clarity}` : ""}`}${r.backupFile ? "（归档件已备份）" : ""}`));
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      /** P58-R8：索引不一致 → 一键修（先备份再重建），修完刷新。 */
      const repairIndex = async () => {
        setBusyLocal("repair");
        try {
          const r = await api(withCharacterId("/memory-v2/index-check", targetId), { method: "POST", body: { action: "repair" } });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          const after = r.after ?? {};
          toast?.(withWho(`✓ 索引已修：长时 ${after.long?.index ?? "—"} 条 / 关键 ${after.critical?.index ?? "—"} 条${r.backupDir ? `（备份 ${r.backupDir}）` : ""}`));
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      /** P58-R9：打开整理草稿抽屉（只读列表 + 最新一份全文）。 */
      const openConsolidation = async () => {
        setConsOpen(true);
        setConsData(null);
        try {
          const r = await api(withCharacterId("/memory-v2/consolidation", targetId));
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          setConsData(r);
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        }
      };

      const applyConsolidation = async ({ draftId, accepted, editedSelfView }) => {
        if (!draftId) return;
        setBusyLocal("consolidation");
        try {
          const r = await api(withCharacterId("/memory-v2/consolidation", targetId), {
            method: "POST",
            body: { action: "apply", draftId, accepted, editedSelfView: editedSelfView || undefined },
          });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho(`✓ 写进 ${r.acceptedCount ?? accepted.length} 条${r.rejectedCount ? `，拒了 ${r.rejectedCount} 条` : ""}（${r.status === "partial" ? "部分收下" : "全部收下"}）`));
          const fresh = await api(withCharacterId("/memory-v2/consolidation", targetId)).catch(() => null);
          if (fresh && fresh.ok !== false) setConsData(fresh);
          await load();
          await reload?.();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const rejectConsolidation = async (draft) => {
        if (!draft?.id) return;
        if (!(await askConfirm({
          title: "整份都不写？",
          message: "草稿会记成「已拒」，之后可以再看。",
          confirmText: "整份拒",
        }))) return;
        setBusyLocal("consolidation");
        try {
          const r = await api(withCharacterId("/memory-v2/consolidation", targetId), {
            method: "POST",
            body: { action: "reject", draftId: draft.id, reason: "主人在控制台整份拒" },
          });
          if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
          toast?.(withWho("✓ 整份拒了，一条都没写"));
          const fresh = await api(withCharacterId("/memory-v2/consolidation", targetId)).catch(() => null);
          if (fresh && fresh.ok !== false) setConsData(fresh);
          await load();
        } catch (error) {
          toast?.(`✗ ${error.message}`);
        } finally {
          setBusyLocal("");
        }
      };

      const addComment = async (entry, text) => {
        const r = await api(withCharacterId("/memory-v2", targetId), { method: "POST", body: { action: "add-comment", id: entry.id, text } });
        if (r.ok === false) throw new Error(`${r.error}${r.hint ? `；${r.hint}` : ""}`);
        toast?.(withWho("✓ 评论已记下"));
        await loadDetail(entry.id);
        await load();
      };

      const statsData = stats ?? {};
      const bytes = statsData.bytes ?? {};
      const inject = statsData.inject ?? {};
      // P77-FIX2：日记中性提示（只读长时层；今天还没写 / 今天已写 / 读不到）。不弹窗、不打扰主人。
      const diaryInfo = data?.diary && typeof data.diary === "object" ? data.diary : null;
      const diaryKnown = Boolean(diaryInfo) && diaryInfo.ok !== false;
      const diaryWritten = diaryKnown && diaryInfo.written === true;
      const diaryCount = diaryKnown ? Number(diaryInfo.count) || 0 : 0;
      // P59-R20：「瞬时」是控制台对话回放，三个数来自当前角色 console-log.jsonl；
      // 取不到就给 null（页面显示「—」），不再用「不落盘 / — / 不注入」冒充统计。
      const consoleDigest = injectView?.console && typeof injectView.console === "object" ? injectView.console : null;
      const consoleBytesText = consoleDigest && Number.isFinite(Number(consoleDigest.bytes))
        ? fmtBytes(Number(consoleDigest.bytes)) : "—";
      const consoleBodyText = consoleDigest && Number.isFinite(Number(consoleDigest.bodyTokens))
        ? `≈ ${Number(consoleDigest.bodyTokens)} tok` : "—";
      const consoleEvents = consoleDigest && Number.isFinite(Number(consoleDigest.events))
        ? Number(consoleDigest.events) : null;
      const shortEvents = statsData.short;
      const shortRoundCount = statsData.shortRounds;
      const showMore = (() => {
        if (!data) return false;
        if (layer === "short") return (data.rounds?.length ?? 0) >= layerLimit && (shortRoundCount ?? shortEvents ?? 0) > (data.rounds?.length ?? 0);
        if (layer === "long") return (data.records?.length ?? 0) >= layerLimit && (statsData.long ?? 0) > (data.records?.length ?? 0);
        if (layer === "critical") return (data.records?.length ?? 0) >= layerLimit && (statsData.critical ?? 0) > (data.records?.length ?? 0);
        if (layer === "digital") return (data.items?.length ?? 0) >= layerLimit && (statsData.digital?.total ?? 0) > (data.items?.length ?? 0);
        return false;
      })();
      const tokenText = (key) => {
        // P58-R8：只用 inject-view 的真实口径（旧 stats.inject 是指针版，长/关键永远是 0）。
        // 拿不到数据就显示「—」，不显示 0。
        const tokens = injectView?.layers?.[key]?.injectedTokens;
        return Number.isFinite(Number(tokens)) ? `≈ ${Number(tokens)} tok` : "—";
      };
      const bodyTokenText = (key) => {
        const tokens = injectView?.layers?.[key]?.bodyTokens;
        return Number.isFinite(Number(tokens)) ? `≈ ${Number(tokens)} tok` : "—";
      };
      const readOnceText = (key) => {
        const tokens = injectView?.layers?.[key]?.readOnceTokens;
        return Number.isFinite(Number(tokens)) ? `ta 读一次约 ${Number(tokens)} tok` : "ta 读一次：—";
      };
      const bytesText = (key) => {
        const value = injectView?.layers?.[key]?.bytes ?? bytes?.[key];
        return Number.isFinite(Number(value)) ? fmtBytes(Number(value)) : "—";
      };
      const countText = (value) => Number.isFinite(value) ? value : "—";
      // 合计的「进上下文」也只认 inject-view（旧 stats 的 total 是指针版，会误导）。
      const totalInjectedTokens = injectView?.total?.injectedTokens;
      const totalBodyTokens = injectView?.total?.bodyTokens;
      const totalBytes = injectView?.total?.bytes ?? bytes?.total;
      const tokOf = (value) => Number.isFinite(Number(value)) ? `≈ ${Number(value)} tok` : "—";
      const threeNumbersHint = `${injectView?.windowMode === "wide" ? "宽窗（久别/隔夜）" : injectView?.windowMode === "narrow" ? "窄窗（连着聊）" : "窗口"}：${injectView?.windowLimitChars ?? "—"} 字。`
        + `进上下文 = 指针 ${injectView?.pointerChars ?? "—"} 字 + 最近记忆 ${injectView?.recentChars ?? "—"} 字（${injectView?.recentRounds ?? 0} 轮）≈ ${Number.isFinite(Number(totalInjectedTokens)) ? totalInjectedTokens : "—"} tok。`
        + "正文 ≈ 全量正文的字数 ÷ 2；读一次 = ta 那层清单整个读一遍的粗估；都是 ≈ 不是模型真实 token。";
      const layerHint = (key, label) => `${bytesText(key)} · 正文 ${bodyTokenText(key)} · 进上下文 ${tokenText(key)}。`
        + `${label}${readOnceText(key)}。${threeNumbersHint}`;
      // P48-R4：数字生命卡不再是第 5 个页签，改从汇总/合计行的按钮进入；缺 stats 的旧数据按 0 条显示。
      const digitalTotal = Number.isFinite(Number(statsData.digital?.total)) ? Number(statsData.digital.total) : 0;
      const digitalEntry = (text) => h("button", {
        type: "button", className: "qbw-p48-mem-digital",
        onClick: () => switchLayer("digital"),
        title: "打开数字生命卡：被遗忘的记忆完整归档在这里",
      }, text);

      return h("div", { className: "qbw-mem" },
        // P52-R6：页签行固定在页头（在汇总/四卡之前），切页时胶囊 Y 坐标不再被上方块推走。
        h("div", { className: "qbw-mem-switchrow" },
          h("div", { className: "qbw-seg qbw-mem-seg" },
            ...MEM_LAYERS.map(([id, label]) => h("button", { key: id, type: "button", className: layer === id ? "on" : "", onClick: () => switchLayer(id) }, label))),
          h("div", { className: "qbw-mem-switch-actions" },
            layer === "transient" ? null : h(Btn, { kind: "qbw-btn3", onClick: openConsolidation, title: "每周整理草稿：逐条过目，只收你点的" }, "整理草稿"),
            layer === "transient" ? null : h(Btn, { kind: "qbw-btn3", onClick: () => setShowSettings(true), title: "只改这一页显示与速度" }, "显示设置"))),
        // P74-S8 R25：主人可见的跨会话记忆审批入口（瞬时层只放细条，不挤压聊天回放；其他层放完整小卡）
        layer === "transient"
          ? h(MemoryAccessOwnerCard, { toast, slim: true, onOpen: () => switchLayer("short") })
          : h(MemoryAccessOwnerCard, { toast }),
        // P77-FIX2：记忆页常驻一行中性日记提示；不放红条、不占卡片。
        h("div", {
          className: "qbw-hint qbw-mem-diary",
          "data-diary-today": !diaryInfo ? "unknown" : (!diaryKnown ? "unknown" : (diaryWritten ? "written" : "missing")),
          "data-diary-count": String(diaryCount),
          title: diaryInfo?.day ? `按本地日 ${diaryInfo.day}` : "",
        },
          "日记：",
          !diaryInfo ? "状态读不到（刷新后再看）"
            : (!diaryKnown ? "状态读不到（刷新后再看）"
              : (diaryWritten ? `今天已写${diaryCount > 1 ? `（${diaryCount} 条）` : ""}` : "今天还没写"))),
        layer === "transient"
          ? h("div", { className: "qbw-p48-mem-summary" },
            // P64-R5：瞬时读不到 console-log 时显示「—」，不拿短时条数冒充瞬时。
            h("span", null, `瞬时 ${countText(consoleEvents ?? consoleCount)} 条`),
            h("span", null, `短时 ${countText(shortRoundCount)} 轮`),
            h("span", null, `长时 ${countText(statsData.long)} 篇`),
            h("span", null, `关键 ${countText(statsData.critical)} 条`),
            digitalEntry(`数字生命卡 ${digitalTotal}`),
            h("span", null, `合计占用 ${Number.isFinite(Number(totalBytes)) ? fmtBytes(Number(totalBytes)) : "—"}`),
            h("span", null, `正文 ${tokOf(totalBodyTokens)}`),
            h("span", null, `进上下文 ${tokOf(totalInjectedTokens)}`),
            h(HoverHint, { text: threeNumbersHint }))
          : h("div", { className: "qbw-mem-cards" },
            h(MemoryStatCard, {
              title: "瞬时", value: countText(consoleEvents ?? consoleCount), unit: "条",
              sub: consoleEvents != null
                ? `控制台记录 ${countText(consoleEvents)} 条`
                : "控制台记录读不到（不拿短时条数冒充）",
              rows: [
                ["占用", consoleDigest ? `${consoleBytesText}（控制台记录）` : "—（读不到 console-log）"],
                ["正文", consoleBodyText],
                ["进上下文", "0（只回放，不注入）"],
              ],
              hint: "瞬时是控制台对话回放，数字来自 console-log；不单独落盘、不进提示词。",
              active: layer === "transient",
            }),
            h(MemoryStatCard, {
              title: "短时", value: countText(shortRoundCount), unit: "轮",
              sub: `${countText(shortEvents)} 条事件 · 清晰 6-10 ${countText(statsData.clarity?.short?.high)} / 1-5 ${countText(statsData.clarity?.short?.low)} · ${readOnceText("short")}`,
              rows: [["占用", bytesText("short")], ["正文", bodyTokenText("short")], ["进上下文", tokenText("short")]],
              hint: layerHint("short", ""),
              active: layer === "short",
            }),
            h(MemoryStatCard, {
              title: "长时", value: countText(statsData.long), unit: "篇",
              sub: `清晰 6-10 ${countText(statsData.clarity?.long?.high)} / 1-5 ${countText(statsData.clarity?.long?.low)} · ${readOnceText("long")}`,
              rows: [["占用", bytesText("long")], ["正文", bodyTokenText("long")], ["进上下文", tokenText("long")]],
              hint: `占用含归档旧记录；页面主数字只算可见篇数。${layerHint("long", "")}`,
              active: layer === "long",
            }),
            h(MemoryStatCard, {
              title: "关键", value: countText(statsData.critical), unit: "条", sub: `${countText(statsData.comments ?? 0)} 条评论 · ${readOnceText("critical")}`,
              rows: [["占用", bytesText("critical")], ["正文", bodyTokenText("critical")], ["进上下文", tokenText("critical")]],
              hint: `占用含索引、评论与归档。${layerHint("critical", "")}`,
              active: layer === "critical",
            })),
        layer === "transient" ? null : h("div", { className: "qbw-mem-total" },
          h("span", null, `合计占用 ${Number.isFinite(Number(totalBytes)) ? fmtBytes(Number(totalBytes)) : "—"}`),
          h("span", null, `正文 ${tokOf(totalBodyTokens)}`),
          h("span", null, `进上下文 ${tokOf(totalInjectedTokens)}`),
          digitalEntry(`数字生命卡 ${digitalTotal} 条`),
          h(HoverHint, { text: threeNumbersHint })),
        layer === "transient" ? null : h(MemoryIndexWarn, { check: indexCheck, busy: locked, onRepair: repairIndex }),
        layer === "transient"
          ? null
          : h("div", { className: "qbw-mem-toolbar" },
            h("input", {
              className: "qbw-input qbw-mem-search",
              placeholder: layer === "critical" ? "搜索标题/人物/正文…" : layer === "digital" ? "搜索归档…" : "搜索记忆…",
              value: query, onChange: (e) => setQuery(e.target.value),
              onKeyDown: (e) => { if (e.key === "Enter") void load(); },
            }),
            h(Btn, { kind: "qbw-btn2", onClick: () => load(), disabled: locked }, "搜索"),
            (query || category || conversation || scopeFilter || archiveLayer || archiveFrom || archiveTo) ? h(Btn, { kind: "qbw-btn3", onClick: () => { setQuery(""); setCategory(""); setConversation(""); setScopeFilter(""); setArchiveLayer(""); setArchiveFrom(""); setArchiveTo(""); } }, "清空") : null,
            layer === "digital" ? h("select", {
              className: "qbw-select qbw-mem-scope",
              value: archiveLayer,
              onChange: (e) => { setArchiveLayer(e.target.value); },
              title: "按归档层筛选",
            },
              h("option", { value: "" }, "全部层"),
              h("option", { value: "short" }, "短时"),
              h("option", { value: "long" }, "长时"),
              h("option", { value: "critical" }, "关键")) : null,
            layer === "digital" ? h("input", {
              className: "qbw-input qbw-mem-date", type: "date", value: archiveFrom,
              title: "归档时间从（含）", onChange: (e) => setArchiveFrom(e.target.value),
            }) : null,
            layer === "digital" ? h("input", {
              className: "qbw-input qbw-mem-date", type: "date", value: archiveTo,
              title: "归档时间到（含）", onChange: (e) => setArchiveTo(e.target.value),
            }) : null,
            layer === "digital" ? h(Btn, { kind: "qbw-btn3", onClick: () => load(), disabled: locked }, "按条件搜") : null,
            layer === "short" && conversationOptions.length ? h("select", {
              className: "qbw-select qbw-mem-conv",
              value: conversation,
              onChange: (e) => setConversation(e.target.value),
              title: "按会话筛选",
            },
              h("option", { value: "" }, "全部会话"),
              ...conversationOptions.map((item) => h("option", { key: item.key, value: item.key }, `${memConversationLabel(item)}（${item.count}）`))) : null,
            layer === "long" && scopeOptions.length ? h("select", {
              className: "qbw-select qbw-mem-scope",
              value: scopeFilter,
              onChange: (e) => setScopeFilter(e.target.value),
              title: "按范围筛选",
            },
              h("option", { value: "" }, "全部范围"),
              ...scopeOptions.map((scope) => h("option", { key: scope, value: scope }, memScopeLabel((data?.records ?? []).find((entry) => String(entry.scope ?? "") === scope) || { scope })))) : null,
            layer === "short" ? h("span", { className: "qbw-hint qbw-mem-tip" },
              ui.shortCompact ? "一轮一张卡；1–2 条并入当日流水" : "一轮一张卡",
              h(HoverHint, { text: "6–10 清单标 [必读]，1–5 标 [可读]；未命名可让角色取名。" })) : null,
            layer === "digital" ? h("span", { className: "qbw-hint qbw-mem-tip" }, "被遗忘的记忆在这里；恢复后回原层、清晰度 8") : null),
        err
          ? h(ErrorBar, {
            message: `记忆没读出来：${err}`,
            hint: "下一步：点「重试」；一直失败就刷新页面，或看「诊断 → 日志」",
            onRetry: () => { void load(); },
            retryText: "重试",
          })
          : null,
        !data && layer !== "transient" ? h("div", { className: "qbw-card qbw-mem-loading" }, h("div", { className: "qbw-hint" }, "记忆读取中…")) : null,
        layer === "transient" ? h(ConsoleChat, {
          qq, setQq, ui,
          onCount: (value) => setConsoleCount(Number.isFinite(Number(value)) ? Number(value) : null),
          onOpenSettings: () => setShowSettings(true),
        }) : null,
        data && layer === "short" ? h("div", { className: "qbw-round-list" },
          shortItems.length
            ? shortItems.map((item) => item.type === "flow"
              ? h(ShortCompactGroup, {
                key: `flow-${item.key}`, group: item, busy: locked, onTitle: titleRound,
                onForget: forgetRound,
                onClarity: (round, value) => setClarityFor("short", round, value),
              })
              : h(ShortRoundCard, {
                key: item.round.id, round: item.round, busy: locked, onTitle: titleRound,
                onForget: forgetRound,
                onClarity: (round, value) => setClarityFor("short", round, value),
              }))
            : h(EmptyState, {
              title: "还没有短时记忆",
              when: "ta 回一条消息、或你和 ta 在 QQ/B站/桌宠 聊过一轮后才有；按轮次落",
            })) : null,
        data && layer === "long" ? h("div", { className: "qbw-diary-list" },
          longRecords.length
            ? longRecords.map((entry) => h(LongDiaryCard, {
              key: entry.id, entry, busy: locked,
              onForget: forgetLong,
              onClarity: (item, value) => setClarityFor("long", item, value),
            }))
            : h(EmptyState, {
              title: "这一层还没有长时记忆",
              when: "短时记忆过了整理周期（或 ta 主动写日记）才会进这一层；也可以让 ta 现在写一条",
            })) : null,
        data && layer === "critical" ? h(CriticalMemoryPage, {
          data, detail, busy: locked, category, setCategory,
          onSelect: (id) => loadDetail(id),
          onAddComment: addComment,
          onForget: forgetCritical,
          onForceForget: forceForgetCritical,
        }) : null,
        data && layer === "digital" ? h(DigitalLifePanel, {
          data, busy: locked,
          onRestore: restoreDigital,
          onBack: () => switchLayer("transient"),
        }) : null,
        data && layer !== "transient" && showMore ? h("div", { className: "qbw-mem-more" },
          h(Btn, { kind: "qbw-btn3", onClick: () => setLimit(layerLimit + (layer === "short" ? 20 : 40)), disabled: locked }, "显示更多")) : null,
        showSettings ? h(MemoryDisplaySettings, { qq, setQq, onClose: () => setShowSettings(false) }) : null,
        consOpen ? h(ConsolidationDrawer, {
          data: consData, busy: locked,
          onApply: applyConsolidation,
          onReject: rejectConsolidation,
          onClose: () => setConsOpen(false),
          skipSelfView: consSkipSelfView,
          setSkipSelfView: setConsSkipSelfView,
        }) : null);
    }
