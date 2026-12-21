/* ============================================================================
 * 04-admin —— 主人身份与访问控制：管理员卡片、审计弹窗、白名单/黑名单、对齐别名单元格。
 * 自动启动开关的写入口统一在「开关」页（本文件不再渲染平台启动卡片）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    function AuditModal({ onClose, toast }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [busy, setBusy] = useState(false);
      const load = async () => {
        try { setData(await api("/owner-audit?limit=50")); setErr(""); }
        catch (e) { setErr(e.message); }
      };
      useEffect(() => { load(); }, []);
      const mask = (id) => String(id ?? "").replace(/^(\d{3})\d+(\d{2})$/, "$1***$2");
      const openFolder = async () => {
        setBusy(true);
        try {
          const r = await api("/owner-audit/open", { method: "POST", body: { action: "open" } });
          toast?.(r.ok ? "✓ 已打开所在文件夹" : `✗ ${r.error || "打不开文件夹"}`);
        } catch (e) { toast?.(`✗ ${e.message}`); }
        finally { setBusy(false); }
      };
      const entries = Array.isArray(data?.entries) ? data.entries : [];
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) onClose?.(); } },
        // 结构尺寸：管理记录弹窗宽 760px / 高 82vh（不属间距/字号刻度）。
        h("div", { className: "qbw-modal", style: { maxWidth: "760px", maxHeight: "82vh", overflow: "auto" } },
          h("h3", null, "管理操作记录",
            h("span", { style: { fontSize: "var(--qbw-font-xs)", opacity: 0.6, marginLeft: "var(--qbw-space-2)" } }, "最近 50 条 · 只读")),
          err ? h("p", { style: { color: "var(--qbw-err-text)" } }, err) : null,
          data?.health && data.health.writable === false
            ? h("p", { style: { color: "var(--qbw-warn-text)" } }, `⚠️ 审计写入异常：${data.health.lastError || "未知错误"}`)
            : null,
          entries.length
            ? h("div", { style: { fontSize: "var(--qbw-font-md)", lineHeight: "1.5" } },
              entries.slice().reverse().map((e, i) => h("div", { key: i, style: { borderBottom: "var(--qbw-border) solid var(--qbw-line-soft)", padding: "var(--qbw-space-1) 0" } },
                h("div", null, h("b", null, e.event || "?"), " · ", new Date(e.at).toLocaleString("zh-CN", { hour12: false })),
                h("div", { style: { opacity: 0.8 } },
                  `操作者：${e.actor?.isOwner ? "主人" : "群友"} ${mask(e.actor?.id)} · 授权：${e.auth?.rule || "—"}/${e.auth?.decision || "—"} · 结果：${e.result?.ok ? "成功" : (e.result?.errorCode || "失败")}`),
                e.ref?.session ? h("div", { style: { opacity: 0.55 } }, `关联：${e.ref.session}${e.ref.role ? " · " + e.ref.role : ""}`) : null)))
            : h("p", { className: "qbw-hint" }, "还没有记录。管理员操作（开关温柔模式、改白名单等）后会记在这里；点「刷新」可重读。"),
          h("div", { className: "qbw-actions" },
            h(Btn, { kind: "qbw-btn2", onClick: load, disabled: busy }, "刷新"),
            h(Btn, { kind: "qbw-btn2", onClick: openFolder, disabled: busy }, "打开所在文件夹"),
            h(Btn, { kind: "qbw-btn2", onClick: onClose }, "关闭"))));
    }

    function AdminGentleEnableModal({ onConfirm, onClose }) {
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) onClose?.(); } },
        // 结构尺寸：行为风险弹窗宽 680px / 高 84vh（不属间距/字号刻度）。
        h("div", { className: "qbw-modal", style: { maxWidth: "680px", maxHeight: "84vh", overflow: "auto" } },
          h("h3", null, "⚠️ 开启“温柔 / 绝不回嘴”前请确认"),
          h("p", null, "开启后 QQ 和 B站 都会对管理员使用这套规则。这不是普通语气开关，会改变 ta 的行为边界："),
          h("ul", { style: { paddingLeft: "var(--qbw-space-4)", lineHeight: "1.5" } },
            h("li", null, "对管理员更温柔、先接情绪；"),
            h("li", null, "“绝不回嘴”：不反驳、不顶撞、不阴阳、不冷嘲、不抬杠；"),
            h("li", null, "可能减少诚实纠错和边界提醒，甚至迎合不合理要求；"),
            h("li", null, "可能与人格卡、安全规则冲突；模型行为只能引导，无法硬保证；"),
            h("li", null, "每次唤醒会多占一点上下文 token；"),
            h("li", null, "已存在的旧会话可能继续受历史温柔规则影响；彻底清掉需要重置会话；"),
            h("li", null, "管理员权限、审批、白名单不受影响。")),
          h("p", { className: "qbw-hint" }, "确认理解并接受以上行为变化后再开启。确认后仍需点页面底部保存。"),
          h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
            h(Btn, { onClick: onConfirm }, "确认开启"),
            h(Btn, { kind: "qbw-btn2", onClick: onClose }, "取消"))));
    }

    function AdminGentleDisableModal({ onKeep, onDiscard, onClose }) {
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) onClose?.(); } },
        // 结构尺寸：关闭温柔模式弹窗宽 700px / 高 84vh（不属间距/字号刻度）。
        h("div", { className: "qbw-modal", style: { maxWidth: "700px", maxHeight: "84vh", overflow: "auto" } },
          h("h3", null, "关闭温柔模式"),
          h("p", null, "关闭后，当前提示词不再注入管理员专属的语气/身份标记；管理员权限、审批、白名单不变。"),
          h("p", null, "但旧会话历史里已经写进去的“温柔 / 绝不回嘴”不会自动消失，模型仍可能按旧规则说话。你可以选择："),
          h("ul", { style: { paddingLeft: "var(--qbw-space-4)", lineHeight: "1.5" } },
            h("li", null, h("b", null, "只关闭，保留上下文："), "不丢聊天记忆；但旧语气可能残留，直到历史自然滚出或会话重置。"),
            h("li", null, h("b", null, "关闭并丢弃上下文："), "清空相关会话上下文，旧规则不再存在；但当前聊天记忆会丢失，且无法恢复。")),
          h("p", { className: "qbw-hint" }, "不确定就选“保留上下文”；之后仍可在设置里重置会话。选择后仍需点页面底部保存；丢弃上下文的选项会自动重启桥接。"),
          h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
            h(Btn, { kind: "qbw-btn2", onClick: onKeep }, "只关闭，保留上下文"),
            h(Btn, { onClick: onDiscard }, "关闭并丢弃上下文"),
            h(Btn, { kind: "qbw-btn2", onClick: onClose }, "取消"))));
    }

    // P77-S9：管理员 / 白名单 / 黑名单统一为 RoleListCard（管理员紫 / 白名单绿 / 黑名单红）。
    // 三张卡始终展开同一结构：卡头（图标 + 标题 + 徽章）/ 角色说明 / 编辑区 / 页脚边界说明。
    // AdminCard 是 QQ 与 B站 共用的真实字段（admin.qq / biliMid / biliName / displayName / gentle），
    // 保存统一走底部消息台；原局部保存按钮（死按钮）不再存在。
    function AdminCard({ admin, onChange, qqPrivate = [], qqAllowAll = false, toast, onDiscardContext, embedded = false, defaultCollapsed = false, platform = "qq" }) {
      const [auditOpen, setAuditOpen] = useState(false);
      const [gentlePrompt, setGentlePrompt] = useState(null); // enable | disable
      const [uidCheck, setUidCheck] = useState(null); // {ok, match, actualName, error, hint}
      const [uidChecking, setUidChecking] = useState(false);
      const value = admin && typeof admin === "object" ? admin : {};
      const set = (key, next) => onChange({ ...value, [key]: next });
      const configured = Boolean(value.qq || value.biliMid || value.biliName);
      const aligned = Boolean(value.qq && value.biliMid);
      const privateList = (Array.isArray(qqPrivate) ? qqPrivate : []).map(String);
      const blockedPrivate = Boolean(value.qq) && !qqAllowAll && !privateList.includes(String(value.qq));
      const badgeTone = blockedPrivate ? "bad" : aligned ? "ok" : configured ? "warn" : "";
      const badgeText = blockedPrivate ? "会被私聊拦截" : aligned ? "QQ ⇄ B站 已对齐" : configured ? "只填了一边" : "未设置";
      const digits = (next) => String(next ?? "").replace(/[^\d]/g, "");
      // 核查 UID 与昵称是否同一个人：查 B站 公开名片，把真实昵称带回来比对。
      const checkUid = async () => {
        const mid = String(value.biliMid ?? "").trim();
        if (!/^\d{4,20}$/.test(mid)) {
          setUidCheck({ ok: false, error: "B站 UID 必须是 4~20 位数字", hint: "个人空间地址 space.bilibili.com/<数字> 里的那串数字" });
          return;
        }
        setUidChecking(true); setUidCheck(null);
        try {
          const r = await api("/bili/verify-user", { method: "POST", body: { mid, name: String(value.biliName ?? "").trim() } });
          setUidCheck(r);
          if (r.ok && r.match) toast(`UID 与昵称一致：${r.actualName}（${r.mid}）`, { level: "ok", source: "platform:admin:uid" });
          else if (r.ok && !r.match) toast(`昵称对不上：B站 上是「${r.actualName}」`, { level: "warn", source: "platform:admin:uid", hint: "可以点「用 B站 昵称填上」自动填好。" });
          else toast("UID 核查失败", { level: "error", source: "platform:admin:uid", detail: String(r.error || ""), hint: r.hint || "" });
        } catch (e) {
          setUidCheck({ ok: false, error: e.message, hint: "检查网络能否访问 api.bilibili.com；稍后重试" });
          toast("UID 核查失败", { level: "error", source: "platform:admin:uid", detail: String(e.message || ""), hint: e.hint || "检查网络能否访问 api.bilibili.com；稍后重试" });
        } finally { setUidChecking(false); }
      };
      return h(RoleListCard, {
        platform, role: "admin", title: "管理员", summary: badgeText, badgeTone,
        lead: "管理员（QQ ⇄ B站 · 同一个人）：这里填一次，QQ 和 B站 的管理员会同时写成这两个号（QQ 侧保存后需重启桥接，B站 下一轮生效）。",
        footer: h("span", { className: "qbw-hint" },
          value.gentle === true
            ? "温柔模式已开：QQ 消息和 B站 回复都适用；关闭前会解释旧上下文的影响。"
            : "默认普通模式；开启温柔模式前会弹窗列出全部行为风险，管理员权限不受影响。"),
      },
        h("div", { className: "qbw-rl-chipline" },
          h("span", { className: "qbw-pill" }, value.gentle === true ? "温柔 · 不回嘴" : "普通模式 · 只按人格卡"),
          h("span", { className: "qbw-hint" }, "管理员始终可用，不能被加入黑名单。")),
        h("div", { className: "qbw-admin-grid" },
          h("label", { className: "qbw-admin-field" },
            h("span", null, "管理员 QQ"),
            h("input", {
              className: "qbw-input", inputMode: "numeric", placeholder: "例如 3287064288",
              "aria-label": "管理员 QQ", value: value.qq ?? "",
              onChange: (e) => set("qq", digits(e.target.value)),
            }),
            h("small", null, "审批、管理命令、封闭模式都用这个 QQ")),
          h("label", { className: "qbw-admin-field" },
            h("span", null, "管理员 B站 UID（mid）"),
            h("input", {
              className: "qbw-input", inputMode: "numeric", placeholder: "例如 37634003",
              "aria-label": "管理员 B站 UID", value: value.biliMid ?? "",
              onChange: (e) => set("biliMid", digits(e.target.value)),
            }),
            h("small", null, "B站 评论区 / 私信 / 直播间认主用这个 mid（4~20 位数字）"),
            h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", marginTop: "var(--qbw-space-2)", flexWrap: "wrap" } },
              h(Btn, { kind: "qbw-btn2", onClick: checkUid, disabled: uidChecking || !String(value.biliMid ?? "").trim() },
                uidChecking ? "核查中…" : "核查 UID 与昵称"),
              uidCheck
                ? h("span", { className: "qbw-hint", style: { color: uidCheck.ok ? (uidCheck.match ? "var(--qbw-ok-text)" : "var(--qbw-warn-text)") : "var(--qbw-err-text)" } },
                  uidCheck.ok
                    ? (uidCheck.match
                      ? `✓ 同一个人：${uidCheck.actualName}（${uidCheck.mid}）`
                      : `⚠ B站 上的昵称是「${uidCheck.actualName}」`)
                    : `✗ ${uidCheck.error || "核查失败"}`)
                : null),
            uidCheck && uidCheck.ok && !uidCheck.match
              ? h(Btn, { kind: "qbw-btn2", onClick: () => { set("biliName", uidCheck.actualName || ""); setUidCheck({ ...uidCheck, match: true, inputName: uidCheck.actualName }); } }, "用 B站 昵称填上")
              : null,
            uidCheck && !uidCheck.ok && uidCheck.hint
              ? h("small", null, `建议：${uidCheck.hint}`)
              : null),
          h("label", { className: "qbw-admin-field" },
            h("span", null, "称呼"),
            h("input", {
              className: "qbw-input", placeholder: "留空就用 B站 昵称",
              "aria-label": "对管理员的称呼", value: value.displayName ?? "",
              onChange: (e) => set("displayName", e.target.value),
            }),
            h("small", null, "人格卡和提示词里都用这个称呼")),
          h("label", { className: "qbw-admin-field" },
            h("span", null, "B站 昵称"),
            h("input", {
              className: "qbw-input", placeholder: "例如 你的B站昵称",
              "aria-label": "管理员 B站 昵称", value: value.biliName ?? "",
              onChange: (e) => set("biliName", e.target.value),
            }),
            h("small", null, "B站 提示词里用来认人"))),
        h("div", { className: "qbw-admin-foot" },
          h("label", { className: "qbw-admin-check" },
            h("input", {
              type: "checkbox", className: "qbw-switch",
              checked: value.gentle === true,
              onChange: (e) => setGentlePrompt(e.target.checked ? "enable" : "disable"),
            }),
            h("span", null, "对管理员更温柔、绝不回嘴")),
          h("span", { className: "qbw-admin-audit", style: { marginLeft: "auto" } },
            h(Btn, { kind: "qbw-btn3", onClick: () => setAuditOpen(true) }, "管理操作记录（最近 50 条）"))),
        blockedPrivate
          ? h("div", { className: "qbw-warnbox" }, "⚠️ 管理员 QQ 不在私聊白名单里：私聊会被拦截（白名单为空时也没人放行）。去下面的「QQ 白名单」把 ta 加进去。")
          : null,
        configured && !aligned
          ? h("div", { className: "qbw-warnbox" }, "⚠️ 只填了一边：QQ 和 B站 要分别是同一个人的两个号，两边才都认得出。")
          : null,
        gentlePrompt === "enable"
          ? h(AdminGentleEnableModal, {
            onClose: () => setGentlePrompt(null),
            onConfirm: () => {
              set("gentle", true);
              onDiscardContext?.(false);
              setGentlePrompt(null);
            },
          })
          : null,
        gentlePrompt === "disable"
          ? h(AdminGentleDisableModal, {
            onClose: () => setGentlePrompt(null),
            onKeep: () => {
              set("gentle", false);
              onDiscardContext?.(false);
              setGentlePrompt(null);
            },
            onDiscard: () => {
              set("gentle", false);
              onDiscardContext?.(true);
              setGentlePrompt(null);
            },
          })
          : null,
        auditOpen ? h(AuditModal, { onClose: () => setAuditOpen(false), toast }) : null);
    }

    // ── QQ 白名单（群 / 人）──────────────────────────────────────────────────
    function parseIdListText(text) {
      return [...new Set(String(text ?? "").split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean))];
    }

    // 逗号分隔的 ID 输入框：P77-S9 起是共用 TokenListEditor 的薄包装（保留 owner 标注 / QQ 号格式提示）。
    function IdListEditor({ value, onChange, placeholder, ownerQQ = "", emptyHint = "", inputMode = "numeric" }) {
      const owner = String(ownerQQ || "");
      return h(TokenListEditor, {
        value, onChange, placeholder, emptyHint: emptyHint || "（空）", inputMode,
        ariaLabel: placeholder || "QQ 名单",
        validate: (id) => (/^\d{4,15}$/.test(id) ? "" : "格式不合规：保存时会被丢弃（QQ 号 / 群号是 4–15 位数字）"),
        tagFor: (id) => (owner && id === owner ? "管理员" : ""),
        rootAttrs: { "data-qq-list": "1" },
      });
    }

    function WhitelistCard({ allow = {}, allowAll = false, ownerQQ = "", onAllowChange, onAllowAllChange, embedded = false, defaultCollapsed = false }) {
      const groups = Array.isArray(allow?.groups) ? allow.groups.map(String) : [];
      const people = Array.isArray(allow?.private) ? allow.private.map(String) : [];
      const ownerMissing = Boolean(ownerQQ) && !people.includes(String(ownerQQ));
      const setList = (key) => (list) => onAllowChange(key, list);
      const tone = ownerMissing || (allowAll ? "warn" : "") || (groups.length && people.length ? "ok" : "");
      return h(RoleListCard, {
        platform: "qq", role: "allow", title: "白名单",
        summary: `群 ${groups.length} · 人 ${people.length}`, badgeTone: tone,
        lead: "QQ 白名单（群 / 人）：只有名单里的群和私聊 QQ 能触发 QQ 侧智能体；没进名单的会被拦截。改完点底部「保存」，重启 QQ 桥接后生效。",
        footer: h("span", { className: "qbw-hint" }, "黑名单优先于白名单；管理员 QQ 必须在私聊白名单里，否则审批与私聊都会被拦截。"),
      },
        allowAll ? h("div", { className: "qbw-badge warn", style: { marginLeft: 0, alignSelf: "flex-start" } }, "空名单 = 全放行") : null,
        h("div", { className: "qbw-admin-grid" },
          h("div", { className: "qbw-admin-field" },
            h("span", { title: "配置项：allow.groups" }, "群白名单"),
            h(IdListEditor, {
              value: groups,
              placeholder: "群号，逗号分隔：123456789，987654321",
              emptyHint: "还没有群：机器人不会在任何群响应（除非开启下面的全放行）",
              onChange: setList("groups"),
            }),
            h("small", null, "群号在 QQ 群资料里看；填 5~12 位数字")),
          h("div", { className: "qbw-admin-field" },
            h("span", { title: "配置项：allow.private" }, "私聊白名单"),
            h(IdListEditor, {
              value: people, ownerQQ: String(ownerQQ || ""),
              placeholder: "QQ 号，逗号分隔：12345678，87654321",
              emptyHint: "还没有人：所有私聊都会被拦截（管理员也进不来）",
              onChange: setList("private"),
            }),
            h("small", null, "管理员的 QQ 必须在里面，否则审批 / 私聊都不通"))),
        ownerMissing
          ? h("div", { className: "qbw-warnbox" },
              "⚠️ 管理员 QQ ", h("b", null, String(ownerQQ)), " 不在私聊白名单里：私聊和审批会被拦截。",
              h("span", { style: { marginLeft: "var(--qbw-space-2)" } },
                h(Btn, { kind: "qbw-btn2", onClick: () => setList("private")([...people, String(ownerQQ)]) }, "把管理员加进去")))
          : null,
        allowAll
          ? h("div", { className: "qbw-dangerbox" }, "⚠️ 「白名单为空时全部放行」开着：任何群 / 任何 QQ 都能触发智能体。建议先填名单，再关掉这个开关。")
          : null,
        h("div", { className: "qbw-admin-foot" },
          h("label", { className: "qbw-admin-check" },
            h("input", {
              type: "checkbox", className: "qbw-switch", checked: allowAll,
              onChange: (e) => onAllowAllChange(e.target.checked),
            }),
            h("span", null, "白名单为空时全部放行（不推荐）")),
          h("span", { className: "qbw-hint" }, "黑名单优先于白名单，在「QQ 黑名单」卡片里设置。")));
    }

    // ── QQ 黑名单（人 / 群 / 私聊）──────────────────────────────────────────
    // 三档分别对应 config.deny.users / deny.groups / deny.private：
    //   users   → 按人拦：无论在哪个群、还是私聊，他说的话都不响应（不入库、不触发唤醒）；
    //   groups  → 按群拦：整个群不响应（即使它在白名单里）；
    //   private → 按私聊对象拦：只在私聊里不理，群里照常。
    function BlacklistCard({ deny = {}, ownerQQ = "", onDenyChange, embedded = false, defaultCollapsed = false }) {
      const people = Array.isArray(deny?.users) ? deny.users.map(String) : [];
      const groups = Array.isArray(deny?.groups) ? deny.groups.map(String) : [];
      const privates = Array.isArray(deny?.private) ? deny.private.map(String) : [];
      const ownerBlocked = Boolean(ownerQQ) && people.includes(String(ownerQQ));
      // 「只在私聊里被拉黑」的人：群里照样会回复。2026-10-23 真实踩过——
      // 要「彻底不理这个人」却填进了私聊黑名单，然后在群里测试发现还在回。
      const privateOnly = privates.filter((id) => !people.includes(id));
      const total = people.length + groups.length + privates.length;
      const setList = (key) => (list) => onDenyChange(key, list);
      return h(RoleListCard, {
        platform: "qq", role: "deny", title: "黑名单",
        summary: `人 ${people.length} · 群 ${groups.length} · 私 ${privates.length}`,
        badgeTone: ownerBlocked ? "bad" : (total ? "" : ""),
        lead: "QQ 黑名单（人 / 群 / 私聊）：优先于白名单——名单里的群 / 私聊 / 人，桥接直接不响应：不回复、不触发唤醒、不写进上下文和记忆。改完点底部「保存」，重启 QQ 桥接后生效。",
        footer: h("span", { className: "qbw-hint" }, "「拉黑的人」只拦入站：ta 主动发消息仍受群 / 私聊白名单约束；拉黑也不会删掉已经记进记忆卡的内容。"),
      },
        h("div", { className: "qbw-admin-grid" },
          h("div", { className: "qbw-admin-field" },
            h("span", { title: "配置项：deny.users" }, "拉黑的人"),
            h(IdListEditor, {
              value: people,
              placeholder: "QQ 号，逗号分隔：12345678，87654321",
              emptyHint: "还没有人：任何人都能触发（仍受上面的白名单约束）",
              onChange: setList("users"),
            }),
            h("small", null, "无论在哪个群、还是私聊，这个 QQ 说的话都不响应")),
          h("div", { className: "qbw-admin-field" },
            h("span", { title: "配置项：deny.groups" }, "拉黑的群"),
            h(IdListEditor, {
              value: groups,
              placeholder: "群号，逗号分隔：123456789",
              emptyHint: "还没有群：白名单里的群都能触发",
              onChange: setList("groups"),
            }),
            h("small", null, "整个群不响应；即使它在群白名单里")),
          h("div", { className: "qbw-admin-field" },
            h("span", { title: "配置项：deny.private" }, "仅拦私聊"),
            h(IdListEditor, {
              value: privates,
              placeholder: "QQ 号，逗号分隔：12345678",
              emptyHint: "还没有人：白名单里的私聊都能触发",
              onChange: setList("private"),
            }),
            h("small", null, "⚠️ 只在私聊里不理 ta；在群里照常会被回复"))),
        privateOnly.length
          ? h("div", { className: "qbw-warnbox" },
              "⚠️ 有 ", h("b", null, String(privateOnly.length)), " 个人只填在「仅拦私聊」里：ta 们在群里照样会被回复。",
              h("span", { style: { marginLeft: "var(--qbw-space-2)" } },
                h(Btn, { kind: "qbw-btn2", onClick: () => setList("users")([...new Set([...people, ...privateOnly])]) }, `把这 ${privateOnly.length} 人加到「拉黑的人」`)))
          : null,
        ownerBlocked
          ? h("div", { className: "qbw-dangerbox" },
              "⚠️ 管理员 QQ ", h("b", null, String(ownerQQ)), " 在黑名单里：审批、私聊、管理命令都会被忽略，智能体会静默失联。",
              h("span", { style: { marginLeft: "var(--qbw-space-2)" } },
                h(Btn, { kind: "qbw-btn2", onClick: () => setList("users")(people.filter((id) => id !== String(ownerQQ))) }, "把管理员移出黑名单")))
          : null);
    }
