/* ============================================================================
 * 16m-identity-pill —— 顶栏「运行身份」胶囊（P60-R9）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 位置：顶栏 `.qbw-pills` 内、五个子系统胶囊左侧；所有页面都显示（顶栏不随切页卸载）。
 * 数据：`/overview` 的 subsystems.fleet（名册/当前/启用/前台）+ 现有
 *       `/character-profile?all=1` 的 avatarUrl（不新增接口；缺头像回退名字首字）。
 * 写：唯一入口复用 `/api/fleet` 的 `set-foreground`（R8 的 identitySwitch：先 fleet 真源、
 *     再 current 镜像；目标没启用会先启用）。点选只弹一次确认，失败把 code/error/hint 显示出来。
 * 文案：只影响运行身份（QQ/B站 用谁的人格），不改配置/不重启 DSH。
 * ========================================================================== */
    /** 一次性确认里的那句人话；title 与确认框共用，避免两处漂移。 */
    const IDENTITY_PILL_TITLE = "ta 是谁：切换后 QQ/B站 会用这个人格；只影响运行身份";

    function identityInitialOf(name) {
      return Array.from(String(name || "?").trim())[0] || "?";
    }

    function IdentityPill({
      characters, currentId, currentName, foregroundId, avatarUrls,
      busy = false, toast, onChanged,
    }) {
      const [open, setOpen] = useState(false);
      const [confirmTarget, setConfirmTarget] = useState(null);
      const [switching, setSwitching] = useState(false);
      const [error, setError] = useState(null);
      const rootRef = useRef(null);

      // 点空白处收起下拉；不做遮罩，避免挡住顶栏下面的页面。
      useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          if (rootRef.current && rootRef.current.contains(event.target)) return;
          setOpen(false);
        };
        document.addEventListener("mousedown", onDown);
        return () => document.removeEventListener("mousedown", onDown);
      }, [open]);

      const roster = Array.isArray(characters) ? characters.filter((row) => row && row.id) : [];
      const current = roster.find((row) => String(row.id) === String(currentId)) || null;
      const foreground = roster.find((row) => String(row.id) === String(foregroundId)) || null;
      const name = String(current?.name || currentName || "").trim() || "未设置";
      const avatarUrl = String(avatarUrls?.[String(currentId || "")] || "").trim();
      // 名册（fleet.foregroundId）和唯一解析不一致 = 写镜像异常；把旧「不是当前角色」的警告收进 tone/title。
      const mismatch = Boolean(foregroundId && currentId && String(foregroundId) !== String(currentId));
      const warn = !current || mismatch;
      const title = [
        IDENTITY_PILL_TITLE,
        current ? `当前：${name}（${current.enabled === true ? "已启用" : "已停用"}）` : "当前：还没读到运行身份",
        mismatch && foreground ? `名册里的运行身份是「${foreground.name || foreground.id}」；两者不一致时以运行身份为准` : "",
      ].filter(Boolean).join("。");

      const pick = (row) => {
        setOpen(false);
        setError(null);
        if (!row || String(row.id) === String(currentId)) return;
        setConfirmTarget(row);
      };

      const closeConfirm = () => {
        if (switching) return;
        setConfirmTarget(null);
        setError(null);
      };

      const commit = async () => {
        if (!confirmTarget || switching) return;
        setSwitching(true);
        setError(null);
        try {
          const r = await api("/fleet", {
            method: "POST",
            body: { action: "set-foreground", id: confirmTarget.id },
          });
          if (r && r.ok === false) {
            const failure = new Error(r.error || "运行身份没切成功");
            failure.code = r.code || "";
            failure.hint = r.hint || "";
            throw failure;
          }
          const changed = roster.find((row) => String(row.id) === String(confirmTarget.id)) || confirmTarget;
          setConfirmTarget(null);
          toast?.(`✓ 运行身份已切成「${changed.name || changed.id}」`);
          await onChanged?.();
        } catch (e) {
          setError({
            code: String(e?.code || ""),
            message: String(e?.message || e || "切换失败"),
            hint: String(e?.hint || ""),
          });
        } finally {
          setSwitching(false);
        }
      };

      const avatarNode = (row, className) => {
        const url = String(avatarUrls?.[String(row?.id || "")] || "").trim();
        const label = String(row?.name || row?.id || "?").trim();
        return url
          ? h("img", { className, src: url, alt: "", loading: "lazy" })
          : h("span", { className: `${className} is-text`, "aria-hidden": "true" }, identityInitialOf(label));
      };

      return h("div", {
        className: "qbw-idpill-wrap" + (warn ? " warn" : "") + (open ? " is-open" : ""),
        ref: rootRef,
      },
        h("button", {
          type: "button",
          className: "qbw-idpill",
          title,
          "aria-label": title,
          "aria-haspopup": "listbox",
          "aria-expanded": open ? "true" : "false",
          onClick: () => { if (busy) return; setError(null); setOpen((value) => !value); },
          onKeyDown: (event) => {
            if (event.key === "Enter" || event.key === " ") { event.preventDefault(); if (!busy) { setError(null); setOpen((value) => !value); } }
            else if (event.key === "Escape") setOpen(false);
          },
        },
          avatarNode(current || { id: currentId, name }, "qbw-idpill-avatar"),
          h("span", { className: "qbw-idpill-name" }, name),
          h("span", { className: "qbw-idpill-caret", "aria-hidden": "true" }, open ? "▴" : "▾")),
        open
          ? h("div", { className: "qbw-idpill-menu", role: "listbox", "aria-label": "选择运行身份" },
            roster.length
              ? roster.map((row) => h("button", {
                key: row.id,
                type: "button",
                role: "option",
                "aria-selected": String(row.id) === String(currentId) ? "true" : "false",
                className: "qbw-idpill-item" + (String(row.id) === String(currentId) ? " on" : ""),
                title: `${row.name || row.id}${row.enabled === true ? "" : "（已停用；选中会同时把 ta 上线）"}`,
                onClick: () => pick(row),
              },
                avatarNode(row, "qbw-idpill-avatar"),
                h("span", { className: "qbw-idpill-item-name" }, String(row.name || row.id)),
                String(row.id) === String(currentId) ? h("span", { className: "qbw-badge ok" }, "当前") : null,
                row.enabled === true ? null : h("span", { className: "qbw-badge" }, "已停用")))
              : h("div", { className: "qbw-hint qbw-idpill-empty" }, "名册还没读出来；刷新页面再试。"),
            h("div", { className: "qbw-hint qbw-idpill-foot" }, "只影响运行身份；不重启 DSH，也不改配置。"))
          : null,
        confirmTarget
          ? h("div", {
            className: "qbw-modal-backdrop",
            onClick: (event) => { if (event.target === event.currentTarget) closeConfirm(); },
          },
            h("div", { className: "qbw-modal qbw-identity-confirm", role: "dialog", "aria-modal": "true" },
              h("h3", null, `把运行身份切成『${confirmTarget.name || confirmTarget.id}』？`),
              h("p", null, "QQ/B站 会用 ta 的人格；如果 ta 还没启用，会同时把 ta 上线。"),
              confirmTarget.enabled === true
                ? null
                : h("p", { className: "qbw-hint" }, "「" + (confirmTarget.name || confirmTarget.id) + "」现在已停用；确认后会上线并切成运行身份。"),
              error
                ? h("div", { className: "qbw-err", role: "alert" },
                  h("span", null, error.message || "切换没成功，请稍后再试。",
                    error.code ? h(HoverHint, { text: `错误码：${error.code}`, label: "错误详情" }) : null),
                  error.hint ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, error.hint) : null)
                : null,
              h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
                h(Btn, { onClick: commit, disabled: switching || !!busy }, switching ? "切换中…" : "确认切换"),
                h(Btn, { kind: "qbw-btn2", onClick: closeConfirm, disabled: switching }, "取消"))))
          : null);
    }
