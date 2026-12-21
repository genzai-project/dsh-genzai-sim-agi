/* ============================================================================
 * 03c-platform —— P77-S9 三平台统一首屏原语（QQ / 微信 / B站 共用）
 *
 * 1) PlatformHeader：平台身份 + 唯一一个可编辑子系统开关（cfg.subsystems.<id>.enabled 草稿）
 *    + 本页真实「刷新状态」（只重读页面数据，不覆盖全局草稿）。保存/撤销只走底部消息台。
 * 2) PlatformStatusGrid：三平台一致的状态卡网格（3 或 4 张；子卡靠 grid stretch，不写 height:100%）。
 * 3) RoleListCard：管理员（紫）/ 白名单（绿）/ 黑名单（红）同一结构：卡头（图标+标题+徽章）/
 *    色条 / 说明 / 编辑区 / 页脚说明。
 * 4) TokenListEditor：名单输入原语（输入框 + 可删 chips + 空态 + 格式校验 + 内部滚动上限）；
 *    QQ 的 IdListEditor 与微信的 WechatIdListEditor 都是它的薄包装（各保留自己的 id 规则与 data 属性）。
 *
 * 状态色一律走 03b-status.js 的真值表（deriveQqStatus / deriveWechatStatus / deriveSubsystemStatus），
 * 关闭=中性灰、启用未跑=黄、真实失败=红、无法确认=中性。三色只走 --qbw-role-admin / --qbw-ok / --qbw-err。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    const PLATFORM_PAGE_DEFS = {
      qq: {
        id: "qq", name: "QQ", icon: "◍", switchLabel: "启用 QQ 子系统（草稿）",
        onHint: "开着：按白名单与唤醒规则收发 QQ 消息；桥接与 SnowLuma 的状态看下面三张卡。改完点底部「保存并生效」生效。",
        offHint: "关着：QQ 不收不发、不唤醒；不再因桥接或 SnowLuma 没跑而报警。需要时打开开关并点底部「保存并生效」。",
      },
      wechat: {
        id: "wechat", name: "微信", icon: "✉", switchLabel: "启用微信子系统（草稿）",
        onHint: "开着：白名单里的私聊和群按规则收发；小助手由桥接按配置启动。改完点底部「保存并生效」生效。",
        offHint: "关着：不收不发、不唤醒，小助手也不会自动启动；小助手与桥接的错误不计入。需要时打开开关并点底部「保存并生效」。",
      },
      bili: {
        id: "bili", name: "B站", icon: "▶", switchLabel: "启用 B站 子系统（草稿）",
        onHint: "开着：按作息窗口醒来，按名单与互动规则行动；登录与依赖看下面四张卡。改完点底部「保存并生效」生效。",
        offHint: "关着：不调度、不叫醒、不互动；调度没跑、未登录都不算出错。需要时打开开关并点底部「保存并生效」。",
      },
    };

    /** 草稿开关 vs 已保存运行态。overview 读不到时退回草稿（中性「无法确认」由真值表负责）。 */
    function platformRuntimeEnabled(platform, cfg, overview) {
      const draft = getPath(cfg ?? {}, ["subsystems", platform, "enabled"]) === true;
      const subs = overview && overview.subsystems ? overview.subsystems : null;
      let saved = null;
      if (subs && subs.switches && typeof subs.switches[platform] === "boolean") saved = subs.switches[platform];
      else if (subs && subs[platform] && typeof subs[platform].enabled === "boolean") saved = subs[platform].enabled;
      return { draft, saved: saved == null ? draft : saved, pendingDraft: saved != null && saved !== draft };
    }

    /** 平台头部状态（与顶栏药丸/诊断同源：deriveQqStatus / deriveWechatStatus / deriveSubsystemStatus）。 */
    function platformTruth(platform, cfg, overview) {
      const state = platformRuntimeEnabled(platform, cfg, overview);
      const unknown = overview == null;
      if (platform === "qq") {
        const bridge = (overview && overview.bridge) || {};
        const live = bridge.snowluma || {};
        const snowConfigured = Boolean(
          String(getPath(cfg ?? {}, ["snowluma", "httpUrl"]) ?? "").trim()
          || String(getPath(cfg ?? {}, ["snowluma", "wsUrl"]) ?? "").trim()
          || (overview && overview.snowluma && overview.snowluma.detected === true));
        return deriveQqStatus({
          enabled: state.saved, unknown,
          bridgeRunning: bridge.running === true, bridgeOk: bridge.ok, bridgeError: String(bridge.error || ""),
          snowConnected: live.connected === true, snowEverConnected: live.everConnected === true, snowConfigured,
        });
      }
      if (platform === "wechat") {
        const bridge = (overview && overview.bridge) || {};
        const dispatchError = String(getPath(overview ?? {}, ["subsystems", "wechat", "dispatchError"]) || "");
        return deriveWechatStatus({
          enabled: state.saved, unknown,
          bridgeRunning: bridge.running === true, bridgeOk: bridge.ok, bridgeError: String(bridge.error || ""),
          dispatchError,
        });
      }
      const sub = getPath(overview ?? {}, ["subsystems", "bili"]) || {};
      return deriveSubsystemStatus({
        enabled: state.saved, unknown,
        running: sub.running === true || getPath(overview ?? {}, ["scheduler", "running"]) === true,
        starting: sub.starting === true,
        error: String(sub.error || ""),
        warnLabel: "已开启，还没跑起来",
        warnDetail: "B站 子系统开着但调度还没就绪：到「开关」页查看调度与进程，或稍后刷新重试。",
      });
    }

    /**
     * 平台头部：平台身份 + 唯一一个可编辑子系统开关 + 本页真实刷新。
     * - cfg 是外壳草稿；set 是外壳 setQqPath / setBiliPath（只改草稿，不直写配置）。
     * - overview 是最近一次状态；只影响展示的状态结论，不写开关。
     * - onRefresh 必须是页面自己的只读刷新（QQ/WX/B站 传的都不是覆盖全局草稿的 reload）。
     */
    function PlatformHeader({ platform, cfg, set, overview, busy, refreshing, onRefresh, refreshLabel }) {
      const def = PLATFORM_PAGE_DEFS[platform] || PLATFORM_PAGE_DEFS.qq;
      const state = platformRuntimeEnabled(platform, cfg, overview);
      const enabled = state.draft;
      const truth = platformTruth(platform, cfg, overview);
      const tone = truth.tone || "";
      const saving = busy === "save";
      const toggle = (next) => {
        if (typeof set === "function") set(["subsystems", platform, "enabled"], next === true);
      };
      return h("section", {
        className: `qbw-platform-head${tone ? ` is-${tone}` : ""}`,
        "data-platform-head": platform,
        "data-platform-enabled": enabled ? "true" : "false",
        "data-platform-tone": tone,
        "data-platform-state": truth.key || "unknown",
        "data-platform-draft": state.pendingDraft ? "true" : "false",
        "data-platform-card": "head",
      },
        h("div", { className: "qbw-platform-id" },
          h("span", { className: "qbw-platform-icon", "aria-hidden": "true" }, def.icon),
          h("div", { className: "qbw-platform-idmain" },
            h("div", { className: "qbw-platform-titleline" },
              h("div", { className: "qbw-platform-name" }, def.name),
              h("span", { className: "qbw-platform-state" },
                h("i", { "aria-hidden": "true" }),
                h("span", { "data-platform-state-label": "1" }, truth.label || "无法确认")),
              state.pendingDraft
                ? h("span", { className: "qbw-badge warn", "data-platform-draft-badge": "1" }, enabled ? "草稿：待开启" : "草稿：待关闭")
                : null),
            h("p", { className: "qbw-platform-desc", "data-platform-desc": "1" },
              state.pendingDraft
                ? "开关已在草稿里改动，还没有保存：点底部「保存」后才会按新状态运行。"
                : (enabled ? def.onHint : def.offHint)))),
        h("div", { className: "qbw-platform-ops" },
          h("label", {
            className: "qbw-platform-switch",
            title: enabled ? "当前草稿：已开启；取消勾选可改回关闭（点底部保存生效）" : "当前草稿：已关闭；勾选启用（点底部保存生效）",
          },
            h("input", {
              className: "qbw-switch", type: "checkbox", role: "switch",
              "data-platform-switch": platform,
              "aria-label": def.switchLabel,
              "aria-checked": enabled ? "true" : "false",
              checked: enabled,
              onChange: (e) => toggle(e.target.checked),
            }),
            h("span", { className: "qbw-platform-switch-text" },
              h("b", null, enabled ? "已开启" : "已关闭"),
              h("small", null, "草稿 · 底部保存后生效"))),
          onRefresh
            ? h(Btn, {
              kind: "qbw-btn2", onClick: onRefresh, disabled: !!refreshing || saving,
              "data-platform-refresh": platform,
              title: "只重新读取本页状态，不覆盖未保存的草稿",
            }, refreshing ? "刷新中…" : (refreshLabel || "刷新状态"))
            : null));
    }

    /** 状态卡网格：三平台同结构（3 张：1440/1100 三列、760 单列；4 张：1440 四列、1100 2×2、760 单列）。 */
    function PlatformStatusGrid({ platform, children, label }) {
      const count = (Array.isArray(children) ? children : [children]).filter(Boolean).length;
      return h("div", {
        className: "qbw-status-grid qbw-platform-status",
        "data-platform-status": platform,
        "data-status-count": String(count),
        "data-platform-cards": "grid",
        "aria-label": label || `${platform} 状态卡`,
      }, children);
    }

    // ── 三名单统一卡：管理员（紫）/ 白名单（绿）/ 黑名单（红） ─────────────────
    const ROLE_LIST_DEFS = {
      admin: { label: "管理员", icon: "★" },
      allow: { label: "白名单", icon: "✓" },
      deny: { label: "黑名单", icon: "✕" },
    };
    const ROLE_LIST_TONE_CLASS = { admin: "admin", allow: "allow", deny: "deny" };
    const ROLE_LIST_TONE_BADGE = { admin: "ok", allow: "ok", deny: "bad" };

    /**
     * 统一名单卡：同结构卡头（固定头高：图标 + 标题 + 徽章）/ 色条 / lead 说明 / 编辑区 / 页脚说明。
     * children 是编辑区；footer 可以是一段文本或节点数组；badgeTone 只影响徽章（ok/warn/bad/空）。
     */
    function RoleListCard({ platform = "qq", role = "allow", title, summary, badgeTone, lead, children, footer, touch }) {
      const def = ROLE_LIST_DEFS[role] || ROLE_LIST_DEFS.allow;
      const roleClass = ROLE_LIST_TONE_CLASS[role] || "allow";
      const toneClass = badgeTone != null ? badgeTone : (ROLE_LIST_TONE_BADGE[role] || "");
      return h("section", {
        className: `qbw-rl-card is-${roleClass}`,
        "data-role-list": roleClass,
        "data-role-list-platform": platform,
        "data-role-list-card": `${platform}-${roleClass}`,
        "data-role-touch": touch || undefined,
      },
        h("header", { className: "qbw-rl-head" },
          h("span", { className: "qbw-rl-icon", "aria-hidden": "true" }, def.icon),
          h("b", { className: "qbw-rl-title", "data-role-list-title": "1" }, title || def.label),
          summary != null && summary !== ""
            ? h("span", { className: `qbw-rl-badge${toneClass ? ` is-${toneClass}` : ""}`, "data-role-list-badge": "1", title: String(summary) }, String(summary))
            : null),
        h("div", { className: "qbw-rl-body" },
          lead ? h("p", { className: "qbw-rl-lead", "data-role-list-lead": "1" }, lead) : null,
          children),
        footer ? h("div", { className: "qbw-rl-foot", "data-role-list-foot": "1" }, footer) : null);
    }

    // ── 名单输入原语：输入框 + 可删 chips + 空态；长列表在 chips 区内部滚动（有上限） ─────
    function splitTokenList(raw) {
      return [...new Set(String(raw ?? "").split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean))];
    }

    /**
     * TokenListEditor：所有平台名单共用的输入原语。
     * - value/onChange 是受控数组；输入时保留原始文本（可以正常打逗号/换行），失焦时整理。
     * - validate(item) → 不合规原因（空串=合规）；tagFor(item) → 额外标注（如「管理员」）。
     * - multiline=true 用 textarea（支持换行分隔）；默认单行 input。
     * - rootAttrs 允许各平台保留自己的 data-* 定位属性（如 data-wc-list / data-bili-access）。
     */
    function TokenListEditor({ value, onChange, placeholder, emptyHint, ariaLabel, validate, tagFor, multiline = false, rows = 2, inputMode, rootAttrs }) {
      const list = (Array.isArray(value) ? value : []).map(String);
      const sep = multiline ? "\n" : "，";
      const asText = list.join(sep);
      const [text, setText] = useState(asText);
      const last = useRef(asText);
      useEffect(() => {
        if (asText !== last.current) { last.current = asText; setText(asText); }
      }, [asText]);
      const parsed = splitTokenList(text);
      const commit = (nextText) => {
        const next = splitTokenList(nextText);
        last.current = next.join(sep);
        onChange(next);
      };
      const change = (nextText) => { setText(nextText); commit(nextText); };
      const remove = (id) => {
        const next = parsed.filter((item) => item !== id);
        const joined = next.join(sep);
        last.current = joined; setText(joined); onChange(next);
      };
      const blur = () => {
        const next = splitTokenList(text);
        const joined = next.join(sep);
        // 失焦只整理显示；文本没变就不重复通知父组件（避免无意义的父级重渲染）。
        if (joined === text) return;
        last.current = joined; setText(joined); commit(joined);
      };
      const props = {
        className: `${multiline ? "qbw-textarea" : "qbw-input"} wide qbw-rl-input`,
        value: text, placeholder,
        "aria-label": ariaLabel || placeholder || "名单",
        "data-token-input": "1",
        onChange: (e) => change(e.target.value),
        onBlur: blur,
      };
      if (multiline) { props.rows = rows; props.spellCheck = false; }
      if (inputMode) props.inputMode = inputMode;
      return h("div", Object.assign({ className: "qbw-rl-editor", "data-token-list": "1" }, rootAttrs || {}),
        multiline ? h("textarea", props) : h("input", props),
        h("div", { className: "qbw-rl-chips", "data-token-chips": "1" },
          parsed.length
            ? parsed.map((id) => {
              const bad = typeof validate === "function" ? String(validate(id) || "") : "";
              const tag = typeof tagFor === "function" ? String(tagFor(id) || "") : "";
              return h("span", {
                key: id,
                className: "qbw-chip" + (bad ? " bad" : "") + (tag ? " on" : ""),
                title: bad || (tag ? `${tag}：${id}` : id),
                "data-token": id,
              },
                tag ? h("em", { className: "qbw-rl-chip-tag" }, `${tag} `) : null,
                id,
                h("button", {
                  type: "button", className: "qbw-chip-x", title: "移除", "aria-label": `移除 ${id}`,
                  onClick: () => remove(id),
                }, "×"));
            })
            : h("span", { className: "qbw-rl-empty", "data-token-empty": "1" }, emptyHint || "（空）")));
    }
