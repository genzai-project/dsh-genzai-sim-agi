/* ============================================================================
 * 11d-memory-access —— P74-S8 R25：主人控制台「跨会话记忆审批」小卡。
 *
 * 数据：GET  /memory-access?limit=30（宿主转桥接）→ { requests[], grants[], stats, updatedAt, corrupt }
 *       POST /memory-access {action:'approve', requestId, items:[{layer:'short'|'long'|'key', id}], text, ownerAnswer}
 *       POST /memory-access {action:'reject', requestId, ownerAnswer}
 * 边界：只给主人控制面；列表只有元数据（申请 query/reason/requester/status/时间），不显示任何授权正文；
 *       批准必须点名条目或写限定文本（最多 5 条）；空了前端直接拦，后端也会拒绝「自动给全部」。
 * ========================================================================== */
    const MEMORY_ACCESS_STATUS_TEXT = {
      "pending-owner": "等你处理", "pending-main": "等主循环转交", granted: "已同意", denied: "已拒绝", expired: "已过期",
    };

    // P77-FIX2：桥接没跑/控制面暂不可用 = 中性「暂不可用」，不是记忆页红条；
    // 只有真正的读取失败才给卡内错误。状态口径与 P77「关闭/不可用=中性」一致。
    const MEMORY_ACCESS_IDLE_CODES = new Set([
      "CONSOLE_BRIDGE_DOWN", "BRIDGE_DOWN", "BRIDGE_OFFLINE", "BRIDGE_UNREACHABLE",
      "BRIDGE_TIMEOUT", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND",
    ]);

    function memoryAccessUnavailable(error) {
      if (!error) return false;
      const code = String(error.code || "").toUpperCase();
      if (MEMORY_ACCESS_IDLE_CODES.has(code)) return true;
      return Number(error.status) === 503;
    }

    function memoryAccessRequesterLabel(request) {
      const given = String(request?.requesterLabel || "").trim();
      if (given) return given;
      const fromKey = (() => {
        const key = String(request?.requesterKey || "");
        if (key.startsWith("wechat:")) return /:group:/.test(key) ? "微信 · 群聊" : /:private:/.test(key) ? "微信 · 私聊" : "微信";
        if (key === "bili" || key === "bili-dm") return "B站";
        if (/:group:/.test(key) || key.startsWith("group:")) return "QQ · 群聊";
        if (/:private:/.test(key) || key.startsWith("private:")) return "QQ · 私聊";
        return "";
      })();
      if (fromKey) return fromKey;
      const requester = String(request?.requester || "").toLowerCase();
      if (requester === "bili") return "B站";
      if (requester === "wechat") return "微信";
      if (requester === "qq") return "QQ";
      return "其他会话";
    }

    function memoryAccessTime(value) {
      if (!value) return "—";
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return String(value);
      try { return d.toLocaleString("zh-CN", { hour12: false }); } catch { return String(value); }
    }

    function memoryAccessItemsFromText(raw) {
      const items = [];
      for (const lineRaw of String(raw || "").split(/\r?\n/)) {
        const line = lineRaw.trim();
        if (!line) continue;
        const m = /^(short|long|key)\s*[:：]\s*([^#\s]+)(?:\s*#\s*([^\s]+))?$/.exec(line);
        if (!m) return { ok: false, error: `这一行看不懂：「${line.slice(0, 30)}」。要写 short:<轮次id> / long:<条目id> / key:<关键记忆id>（short 可加 #<消息id>）` };
        const item = { layer: m[1], id: m[2] };
        if (m[1] === "short" && m[3]) item.messageId = m[3];
        items.push(item);
      }
      if (items.length > 5) return { ok: false, error: "一次最多点名 5 条记忆；多点的不给" };
      return { ok: true, items };
    }

    function MemoryAccessOwnerCard({ toast, title = "跨会话记忆审批", slim = false, onOpen }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState("");
      const [approveId, setApproveId] = useState("");
      const [itemsText, setItemsText] = useState("");
      const [text, setText] = useState("");
      const [reply, setReply] = useState("");
      const [formMsg, setFormMsg] = useState(null);
      const [historyOpen, setHistoryOpen] = useState(false);
      const [idleOpen, setIdleOpen] = useState(false);

      const load = useCallback(async () => {
        try {
          const r = await api("/memory-access?limit=30");
          if (!r || r.ok === false) {
            setErr({ code: r?.code || "", error: r?.error || "记忆申请读不到", hint: r?.hint || "" });
            return;
          }
          setData(r);
          setErr(null);
        } catch (e) {
          setErr({ code: e?.code || "", error: e?.message || "记忆申请读不到", hint: e?.hint || "" });
        }
      }, []);
      useEffect(() => { void load(); }, [load]);

      const errText = (e) => `${e?.code ? `${e.code} · ` : ""}${e?.error || "没做成"}${e?.hint ? `（${e.hint}）` : ""}`;
      const closeForm = () => { setApproveId(""); setItemsText(""); setText(""); setReply(""); setFormMsg(null); };

      const post = async (key, body, okText) => {
        setBusy(key);
        setFormMsg(null);
        try {
          const r = await api("/memory-access", { method: "POST", body });
          if (r?.ok === false) {
            const next = { code: r.code || "", error: r.error || "审批没做成", hint: r.hint || "" };
            setFormMsg({ ok: false, text: errText(next) });
            toast?.(`✗ ${errText(next)}`);
            return null;
          }
          toast?.(okText || "✓ 已处理");
          await load();
          return r;
        } catch (e) {
          const next = { code: e?.code || "", error: e?.message || "审批没做成", hint: e?.hint || "" };
          setFormMsg({ ok: false, text: errText(next) });
          toast?.(`✗ ${errText(next)}`);
          return null;
        } finally {
          setBusy("");
        }
      };

      const approve = async (request) => {
        const parsed = memoryAccessItemsFromText(itemsText);
        if (!parsed.ok) { setFormMsg({ ok: false, text: parsed.error }); return; }
        const direct = String(text || "").trim();
        if (!parsed.items.length && !direct) {
          setFormMsg({ ok: false, text: "批准前必须点名至少一条记忆（short:/long:/key:）或写一段限定文本；不会自动给 ta 全部。" });
          return;
        }
        const r = await post(`approve-${request.id}`, {
          action: "approve", requestId: String(request.id || ""), items: parsed.items, text: direct,
          ownerAnswer: String(reply || "").trim(),
        }, "✓ 已批准：只给点名的那部分，一次性可用");
        if (r) closeForm();
      };

      const reject = async (request) => {
        const r = await post(`reject-${request.id}`, {
          action: "reject", requestId: String(request.id || ""), ownerAnswer: String(reply || "").trim(),
        }, "✓ 已拒绝，不产生授权");
        if (r && approveId === String(request.id || "")) closeForm();
      };

      const requests = Array.isArray(data?.requests) ? data.requests : [];
      const pendingOwner = requests.filter((r) => r && r.status === "pending-owner");
      const others = requests.filter((r) => r && r.status !== "pending-owner");
      const stats = data?.stats && typeof data.stats === "object" ? data.stats : {};
      const pendingCount = Number.isFinite(Number(stats.pendingOwner)) ? Number(stats.pendingOwner) : pendingOwner.length;
      const statusBadge = (status) => h("span", { className: `qbw-badge${status === "pending-owner" ? " warn" : status === "granted" ? " ok" : status === "denied" ? " bad" : ""}` }, MEMORY_ACCESS_STATUS_TEXT[status] || status || "—");
      // 只显示短的可辨名（QQ/微信 · 私聊/群聊），完整 requesterKey 放 title 供排错，不铺在正文里。
      const metaLine = (r) => h("span", { title: r.requesterKey ? `原始会话键：${r.requesterKey}` : "" },
        `来自 ${memoryAccessRequesterLabel(r)} · ${memoryAccessTime(r.ownerAskedAt || r.createdAt)}`);
      const row = (r, actionable) => h("div", { key: r.id, className: "qbw-ma-row", "data-ma-request": String(r.id || ""), "data-ma-status": String(r.status || "") },
        h("div", { className: "qbw-ma-main" },
          h("div", { className: "qbw-ma-title" }, h("b", null, r.query || "（ta 没写想读什么）"), statusBadge(r.status)),
          h("div", { className: "qbw-hint", "data-ma-meta": "1" }, metaLine(r)),
          r.reason ? h("div", { className: "qbw-hint" }, `ta 的理由：${r.reason}`) : null),
        actionable
          ? h("div", { className: "qbw-ma-actions" },
            h(Btn, {
              kind: "qbw-btn2", disabled: !!busy,
              onClick: () => { if (approveId === r.id) closeForm(); else { setApproveId(r.id); setItemsText(""); setText(""); setReply(""); setFormMsg(null); } },
              "data-ma-approve-open": String(r.id || ""),
            }, approveId === r.id ? "收起" : "批准…"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void reject(r), "data-ma-reject": String(r.id || "") }, busy === `reject-${r.id}` ? "拒绝中…" : "拒绝"))
          : null,
        actionable && approveId === r.id
          ? h("div", { className: "qbw-ma-form", "data-ma-form": String(r.id || "") },
            h("div", { className: "qbw-hint" }, "只给点名的那几条：每行 short:/long:/key: 加 id，最多 5 条；不填不给正文。"),
            h("textarea", {
              className: "qbw-textarea wide", rows: 2, value: itemsText, "aria-label": "批准的记忆条目",
              placeholder: "long:…\nshort:…\nkey:…", onChange: (e) => setItemsText(e.target.value),
            }),
            h("div", { className: "qbw-hint" }, "或者只给一段限定文本（条目和文本至少填一项；后端还会按 ta 的会话权限与真空规则再过滤一次）。"),
            h("textarea", {
              className: "qbw-textarea wide", rows: 2, value: text, "aria-label": "批准的限定文本",
              placeholder: "限定文本（可选）", onChange: (e) => setText(e.target.value),
            }),
            h("input", {
              className: "qbw-input wide", value: reply, maxLength: 200, "aria-label": "审批回复",
              placeholder: "给 ta 的回复（可选，会进审批记录）", onChange: (e) => setReply(e.target.value),
            }),
            formMsg ? h("div", { className: formMsg.ok ? "qbw-hint" : "qbw-err", role: formMsg.ok ? undefined : "alert", "data-ma-form-msg": "1" }, formMsg.text) : null,
            h("div", { className: "qbw-actions qbw-ma-form-actions" },
              h(Btn, { disabled: !!busy, onClick: () => void approve(r), "data-ma-approve": "1" }, busy === `approve-${r.id}` ? "批准中…" : "确认批准"),
              h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: closeForm }, "取消")))
          : null);

      // P77-FIX2：桥接没跑/控制面暂不可用 = 一行中性细条（任何层一致），不画整卡、不报红。
      // 主人没开 QQ 桥接时这张卡不再长期糊在记忆页顶部；真正的审批能力只在有 pending 时才展开。
      if (!data && err && memoryAccessUnavailable(err)) {
        return h("div", { className: "qbw-ma-slim", "data-memory-access-slim": slim ? "1" : undefined, "data-ma-unavailable": "1" },
          h("span", null, "跨会话记忆审批：桥接没在跑，暂不可用"),
          h("span", { className: "qbw-hint" }, " · 启动 QQ 桥接后再点重试"),
          h("span", { className: "qbw-ma-slim-spacer" }),
          h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void load() }, "重试"));
      }
      // 真正的读取失败：紧凑卡内错误（不是整张空壳 + 红框）；瞬时层只留一行，不挤压聊天回放。
      if (!data && err) {
        if (slim) {
          return h("div", { className: "qbw-ma-slim", "data-memory-access-slim": "1" },
            h("span", { role: "alert", "data-ma-error": "1" }, `跨会话记忆审批：读取失败 · ${errText(err)}`),
            h("span", { className: "qbw-ma-slim-spacer" }),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void load() }, "重试"));
        }
        return h("section", { className: "qbw-card qbw-ma-card", "data-memory-access-card": "1", "data-ma-compact": "1" },
          h("div", { className: "qbw-ma-head" },
            h("div", { className: "qbw-ma-head-main" }, h("b", { className: "qbw-ma-heading" }, title)),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void load() }, "重试")),
          h("div", { className: "qbw-err", role: "alert", "data-ma-error": "1" }, `记忆申请读不到：${errText(err)}`));
      }
      // 读取中 / 空数据：不画半张卡。
      if (!data) return null;
      if (!pendingOwner.length && !others.length) {
        if (data.corrupt !== true) return null;
        return h("div", { className: "qbw-ma-slim", "data-memory-access-slim": slim ? "1" : undefined, "data-ma-corrupt": "1" },
          h("span", null, "跨会话记忆审批：记录读起来像坏了"),
          h("span", { className: "qbw-hint" }, " · 先看「安全与隐私 → 高级」，这里按空列表显示"),
          h("span", { className: "qbw-ma-slim-spacer" }),
          h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void load() }, "刷新"));
      }
      // 没有待审、只有历史：一行 + 按需展开记录，默认不展开完整卡。
      if (!pendingOwner.length) {
        return h("div", { className: "qbw-ma-idle" },
          h("div", { className: "qbw-ma-slim", "data-memory-access-slim": slim ? "1" : undefined, "data-ma-idle": "1" },
            h("span", null, "跨会话记忆审批：没有待你处理的申请"),
            h("span", { className: "qbw-hint" }, ` · 其他记录 ${others.length}`),
            h("span", { className: "qbw-ma-slim-spacer" }),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => setIdleOpen((v) => !v) }, idleOpen ? "收起" : "查看")),
          idleOpen ? h("div", { className: "qbw-ma-history", "data-ma-history": "1" }, ...others.slice(0, 8).map((r) => row(r, false))) : null);
      }
      if (slim) {
        // 瞬时层是整页填满的聊天回放：只放一条细提示，不挤压消息区；点「去处理」切到短时层看完整列表。
        return h("div", { className: "qbw-ma-slim", "data-memory-access-slim": "1" },
          h("span", null, "跨会话记忆审批：", h("b", null, `${pendingCount} 条待你处理`)),
          others.length ? h("span", { className: "qbw-hint" }, ` · 其他记录 ${others.length}`) : null,
          h("span", { className: "qbw-ma-slim-spacer" }),
          h(Btn, { kind: "qbw-btn3", onClick: () => { if (typeof onOpen === "function") onOpen(); } }, "去处理"));
      }

      return h("section", { className: "qbw-card qbw-ma-card", "data-memory-access-card": "1" },
        h("div", { className: "qbw-ma-head" },
          h("div", { className: "qbw-ma-head-main" },
            h("b", { className: "qbw-ma-heading" }, title),
            h("span", { className: `qbw-badge${pendingCount ? " warn" : ""}` }, `待你处理 ${pendingCount}`),
            data ? h("span", { className: "qbw-hint" }, `授权可用 ${Number(stats.activeGrants) || 0} · 已用掉 ${Number(stats.consumedGrants) || 0} · 最近 ${memoryAccessTime(data.updatedAt)}`) : null),
          h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void load() }, "刷新")),
        h("div", { className: "qbw-hint" }, "普通会话想跨会话读记忆时先申请；你点名给哪几条才给哪几条，只读一次。这里只显示申请元数据，不显示正文。"),
        data && data.corrupt === true ? h("div", { className: "qbw-hint", role: "status", "data-ma-corrupt": "1" }, "记忆申请文件读起来像坏了；先看「安全与隐私 → 高级」，这里按空列表显示。") : null,
        // 走到完整卡时一定有 pending（空态/仅历史已在上面降级为细条），不再画「没有申请」的空壳。
        h("div", { className: "qbw-ma-list", "data-ma-pending": "1" }, ...pendingOwner.map((r) => row(r, r.status === "pending-owner"))),
        data && others.length
          ? h("div", { className: "qbw-ma-history" },
            h("button", {
              type: "button", className: "qbw-btn qbw-btn3 qbw-ma-history-toggle", "aria-expanded": historyOpen ? "true" : "false",
              onClick: () => setHistoryOpen((v) => !v),
            }, `${historyOpen ? "▾" : "▸"} 其他申请记录 ${others.length}`),
            historyOpen ? h("div", { className: "qbw-ma-history-list" }, ...others.slice(0, 8).map((r) => row(r, false))) : null)
          : null);
    }
