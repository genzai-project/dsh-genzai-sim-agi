/* ============================================================================
 * 16y-msgdesk —— P77-S3 下栏常驻消息台（shell）：分级 ok/info/warn/error、可展开详情、
 * 可带动作；error/warn 驻留直到关闭/被处理/被后续成功替代；ok/info 只保留最近 8 条。
 * 只在有未保存草稿时显示保存/撤销；主保存按钮 + 「仅保存（不重启）」次要菜单。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    const MSGDESK_LEVELS = ["ok", "info", "warn", "error"];
    const MSGDESK_LABEL = { ok: "成功", info: "信息", warn: "警告", error: "错误" };
    const MSGDESK_GLYPH = { ok: "✓", info: "i", warn: "!", error: "×" };
    // ok/info 是「可被新消息挤掉」的瞬时消息，只保留最近 N 条；warn/error 永不自动移除。
    const MSGDESK_KEEP_TRANSIENT = 8;
    let __msgdeskSeq = 0;

    /** 旧调用只传一段字符串：按开头符号分级（✓ 成功 / ✗ 错误 / ⚠ 警告-错误 / 其它信息）；显式 options.level 优先。 */
    function classifyShellNotice(message, options = {}) {
      let text = String(message ?? "").trim();
      if (!text) return null;
      let level = options && typeof options.level === "string" ? options.level : "";
      if (!MSGDESK_LEVELS.includes(level)) {
        if (/^[✓✔✅]/.test(text)) level = "ok";
        else if (/^[✗✘❌]/.test(text)) level = "error";
        else if (/^⚠/.test(text)) level = /失败|错误|出错|异常|无法|未能/.test(text) ? "error" : "warn";
        else level = "info";
      }
      // 控制台自己会显示级别徽标，正文里不再重复 ✓/✗/⚠ 前缀（正文中间提到的不动）。
      const cleaned = text.replace(/^(?:[✓✔✅]|[✗✘❌]|⚠️?)\s*/, "").trim();
      return { level, text: cleaned || text };
    }

    function normalizeNoticeActions(actions) {
      if (!Array.isArray(actions)) return [];
      return actions
        .filter((a) => a && typeof a.label === "string" && a.label.trim() && typeof a.onClick === "function")
        .map((a) => ({ label: a.label.trim(), kind: typeof a.kind === "string" ? a.kind : "", onClick: a.onClick }));
    }

    /** 构造一条消息；id 由模块内单调序号给出（只用于列表 key 与关闭定位，不参与业务判断）。 */
    function makeConsoleMessage(level, text, options = {}) {
      const opts = options && typeof options === "object" ? options : {};
      const verified = MSGDESK_LEVELS.includes(level) ? level : "info";
      __msgdeskSeq += 1;
      return {
        id: `msg-${__msgdeskSeq}`,
        level: verified,
        text: String(text ?? "").trim(),
        detail: String(opts.detail ?? "").trim(),
        hint: String(opts.hint ?? "").trim(),
        source: typeof opts.source === "string" ? opts.source : "",
        at: Number.isFinite(opts.at) ? opts.at : Date.now(),
        actions: normalizeNoticeActions(opts.actions),
        clears: opts.clears === true,
        count: 1,
      };
    }

    function consoleMessageSignature(m) {
      return [m.level, m.text, m.detail || "", m.hint || "", m.source || ""].join("\u0001");
    }

    /** 清掉某个来源（含以 `source:` 开头的子来源）的全部消息：用于「后续成功替代旧错误」和关页重读。 */
    function clearConsoleSource(list, source) {
      if (!source) return list;
      return (Array.isArray(list) ? list : []).filter((m) => !(m.source === source || String(m.source || "").startsWith(`${source}:`)));
    }

    /**
     * 合并一条新消息（纯函数，返回新数组）：
     * - 完全相同（级别+正文+详情+来源）的消息只保留一条并累加出现次数，不刷屏；
     * - 同一来源、同一级别只保留最新一条（新的失败取代旧失败；错误不会静默消失，而是被更晚的真实状态替代）；
     * - clears=true 时先清掉同来源的旧消息（成功/信息替代旧错误）；
     * - 只挤掉最早的 ok/info；warn/error 永不被条数上限挤掉。
     */
    function mergeConsoleMessage(list, incoming) {
      if (!incoming) return Array.isArray(list) ? list : [];
      let next = (Array.isArray(list) ? list : []).slice();
      if (incoming.clears && incoming.source) next = clearConsoleSource(next, incoming.source);
      const sig = consoleMessageSignature(incoming);
      const same = next.find((m) => consoleMessageSignature(m) === sig);
      let count = Math.max(1, Number(incoming.count) || 1);
      let id = incoming.id;
      if (same) {
        count += Math.max(1, Number(same.count) || 1);
        id = same.id;
        next = next.filter((m) => m !== same);
      }
      if (incoming.source) {
        next = next.filter((m) => !(m.source === incoming.source && m.level === incoming.level));
      }
      next.unshift({ ...incoming, id, count });
      let transient = 0;
      return next.filter((m) => {
        if (m.level === "error" || m.level === "warn") return true;
        transient += 1;
        return transient <= MSGDESK_KEEP_TRANSIENT;
      });
    }

    function formatMessageClock(at) {
      const d = new Date(Number(at) || Date.now());
      const pad = (n) => String(n).padStart(2, "0");
      return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    function formatMessageDateTime(at) {
      const d = new Date(Number(at) || Date.now());
      const pad = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    function messageDeskSummary(messages) {
      const list = Array.isArray(messages) ? messages : [];
      const count = (level) => list.filter((m) => m.level === level).length;
      const errors = count("error");
      const warns = count("warn");
      const parts = [];
      if (errors) parts.push(`${errors} 条错误`);
      if (warns) parts.push(`${warns} 条警告`);
      const rest = list.length - errors - warns;
      if (rest > 0) parts.push(`${rest} 条提示`);
      return parts.length ? parts.join(" · ") : "暂无消息";
    }

    /** 一条消息：级别徽标 + 一句话正文 + 可选动作 + 可展开详情（原因/下一步/时间）+ 关闭。 */
    function MessageDeskItem({ message: m, onDismiss }) {
      const level = MSGDESK_LEVELS.includes(m.level) ? m.level : "info";
      const label = MSGDESK_LABEL[level];
      const detailParts = [];
      if (m.detail) detailParts.push(h("div", { key: "d", className: "qbw-msg-detail-line" }, h("b", null, "原因："), h("span", null, m.detail)));
      if (m.hint) detailParts.push(h("div", { key: "h", className: "qbw-msg-detail-line" }, h("b", null, "下一步："), h("span", null, m.hint)));
      detailParts.push(h("div", { key: "t", className: "qbw-msg-detail-line" }, h("b", null, "时间："), h("span", null, `${formatMessageDateTime(m.at)}${m.count > 1 ? `（共出现 ${m.count} 次）` : ""}`)));
      const actions = Array.isArray(m.actions) ? m.actions : [];
      return h("div", {
        className: `qbw-msg qbw-msg-${level}`,
        "data-msg-id": m.id,
        "data-msg-level": level,
        role: level === "error" ? "alert" : undefined,
      },
        h("span", { className: "qbw-msg-badge", "aria-hidden": "true" }, MSGDESK_GLYPH[level]),
        h("span", { className: "qbw-msg-level" }, label),
        h("span", { className: "qbw-msg-text" },
          m.text,
          m.count > 1 ? h("span", { className: "qbw-msg-count", title: `重复出现 ${m.count} 次` }, ` ×${m.count}`) : null),
        actions.length
          ? h("span", { className: "qbw-msg-acts" }, actions.map((a, index) => h("button", {
            key: `${index}-${a.label}`,
            type: "button",
            className: "qbw-msg-act" + (a.kind ? ` ${a.kind}` : ""),
            onClick: () => { try { a.onClick(); } catch (error) { try { console.error("[genzai] message action failed", error); } catch {} } },
          }, a.label)))
          : null,
        h("details", { className: "qbw-msg-details" },
          h("summary", null, "详情"),
          h("div", { className: "qbw-msg-detail-body" }, ...detailParts)),
        h("button", {
          type: "button",
          className: "qbw-msg-close",
          "aria-label": `关闭${label}消息：${m.text}`,
          title: "关闭这条消息",
          onClick: () => onDismiss?.(m.id),
        }, "×"));
    }

    /**
     * 下栏（固定在 .qbw-main 底部，不随 .qbw-body 滚动）：
     *   消息台（常驻）＋ 仅 dirty 时出现的保存/撤销行（主保存 + 次要菜单「仅保存（不重启）」）。
     * 保存/撤销按钮不常驻；菜单向上弹出，由 CSS z-index 压在正文上方、低于居中弹窗（9999）。
     */
    function MessageDesk({ messages = [], dirty = false, busy = "", bridgeRunning = false, onDismiss, onClear, onUndo, onSavePrimary, onSaveOnly }) {
      const [menuOpen, setMenuOpen] = useState(false);
      const splitRef = useRef(null);
      const list = Array.isArray(messages) ? messages : [];
      const saving = busy === "save";
      const locked = !!busy;
      useEffect(() => {
        if (!menuOpen || typeof document === "undefined") return undefined;
        const onDocDown = (event) => {
          const box = splitRef.current;
          if (box && box.contains && event && event.target && box.contains(event.target)) return;
          setMenuOpen(false);
        };
        const onDocKey = (event) => {
          if (event && event.key === "Escape") { try { event.stopPropagation(); } catch {} setMenuOpen(false); }
        };
        document.addEventListener("mousedown", onDocDown, true);
        document.addEventListener("keydown", onDocKey, true);
        return () => {
          document.removeEventListener("mousedown", onDocDown, true);
          document.removeEventListener("keydown", onDocKey, true);
        };
      }, [menuOpen]);
      // 草稿被保存/撤销后动作行会卸载；菜单状态随之消失，不需要额外清理。
      const latest = list[0] || null;
      const assertive = latest && latest.level === "error" ? `${MSGDESK_LABEL.error}：${latest.text}` : "";
      const polite = latest && latest.level !== "error" ? `${MSGDESK_LABEL[latest.level] || "信息"}：${latest.text}` : "";
      const primaryLabel = saving ? "保存中…" : bridgeRunning ? "保存并生效" : "保存";
      const primaryTitle = bridgeRunning
        ? "保存配置并重启桥接，让 QQ/微信侧设置立即生效；右侧 ▾ 里可选「仅保存（不重启）」"
        : "保存配置；桥接本来没在运行，本次不会自动启动，下次启动桥接时生效";
      return h("footer", { className: "qbw-msgdesk", "data-msgdesk": "1", role: "region", "aria-label": "消息台" },
        h("div", { className: "qbw-msgdesk-head" },
          h("span", { className: "qbw-msgdesk-title" }, "消息台"),
          h("span", { className: "qbw-msgdesk-summary", "data-msgdesk-summary": "1" }, messageDeskSummary(list)),
          h("span", { className: "qbw-msgdesk-spacer" }),
          dirty
            ? h("span", { className: "qbw-msgdesk-state qbw-msgdesk-state-dirty", "data-msgdesk-state": "dirty" }, "● 有未保存改动")
            : h("span", { className: "qbw-msgdesk-state qbw-msgdesk-state-saved", "data-msgdesk-state": "saved" }, "已保存"),
          list.length
            ? h("button", { type: "button", className: "qbw-msgdesk-clear", onClick: () => onClear?.(), title: "关闭消息台里的全部消息（不影响未保存的草稿）" }, "清空")
            : null),
        h("div", { className: "qbw-msgdesk-list", role: "log", "aria-label": "消息列表", "aria-relevant": "additions text" },
          list.length
            ? list.map((m) => h(MessageDeskItem, { key: m.id, message: m, onDismiss }))
            : h("div", { className: "qbw-msgdesk-empty" }, "保存结果、警告和错误会留在这里；错误和警告会一直保留到你关闭或处理。")),
        // 读屏播报：错误进 assertive，其余进 polite；只播最新一条，不让历史消息反复打断。
        h("div", { className: "qbw-sr-only", "aria-live": "assertive", "aria-atomic": "true", "data-msgdesk-live": "assertive" }, assertive),
        h("div", { className: "qbw-sr-only", "aria-live": "polite", "aria-atomic": "true", "data-msgdesk-live": "polite" }, polite),
        dirty
          ? h("div", { className: "qbw-msgdesk-actions", "data-msgdesk-actions": "1" },
            h("span", { className: "qbw-msgdesk-actions-note" }, saving ? "正在保存改动…" : "改动还没保存到磁盘"),
            h("span", { className: "qbw-msgdesk-spacer" }),
            h("button", {
              type: "button", className: "qbw-btn qbw-btn2", disabled: locked,
              title: "恢复到上次保存的快照（含额度草稿），丢弃当前未保存的改动",
              onClick: () => { setMenuOpen(false); onUndo?.(); },
            }, "撤销改动"),
            h("span", { className: "qbw-save-split" + (bridgeRunning ? "" : " is-solo"), ref: splitRef },
              h("button", {
                type: "button", className: "qbw-btn qbw-save-primary", disabled: locked, title: primaryTitle,
                "aria-label": primaryLabel, onClick: () => { setMenuOpen(false); onSavePrimary?.(); },
              }, primaryLabel),
              // 「仅保存（不重启）」只在桥接运行时才有区别：收进主按钮右侧的 ▾ 菜单，不占独立一排。
              ...(bridgeRunning ? [
                h("button", {
                  key: "save-caret", type: "button", className: "qbw-btn qbw-save-caret", disabled: locked, "aria-haspopup": "menu",
                  "aria-expanded": menuOpen ? "true" : "false", "aria-controls": "qbw-save-menu",
                  "aria-label": "更多保存方式", title: "更多保存方式：仅保存（不重启）",
                  onClick: () => setMenuOpen((open) => !open),
                }, "▾"),
                menuOpen
                  ? h("div", { key: "save-menu", className: "qbw-save-menu", id: "qbw-save-menu", role: "menu", "aria-label": "更多保存方式" },
                    h("button", {
                      type: "button", role: "menuitem", className: "qbw-save-menu-item", disabled: locked,
                      onClick: () => { setMenuOpen(false); onSaveOnly?.(); },
                    },
                      h("b", null, "仅保存（不重启）"),
                      h("span", null, "只写配置文件；QQ/微信等侧要下次重启桥接后才生效。")))
                  : null,
              ] : [])))
          : null);
    }
