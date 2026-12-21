/* ============================================================================
 * 09a-chat-policy —— P74-S8 R27：QQ / 微信共用的「逐群策略」编辑卡 + 「发送与节奏」卡。
 *
 * 逐群策略：GET /chat-policies（列表，按 platform 过滤）；POST /chat-policies {action:'set'|'delete', …}
 *   key：QQ = group:<群号>；微信 = wechat:<账号>:group:<群id>（平台与手机端 mobile:group:<房间> 分开存）
 *   字段：mode called|online · aliases（名字/别名）· codewords（主人暗号，角色不能设）
 *         online{windowMs, afterMessages, cooldownMs, dailyMax(1–1000|null)} · proactive{enabled, windows[HH:MM-HH:MM], dailyMax, cooldownMs}
 *   只读默认：没有配置的群走平台旧默认（called + 旧 @/名字/引用）。错误按 code/error/hint 显示；
 *   保存后重读列表；未保存草稿不因刷新被覆盖（只有保存/取消/点刷新才重置）。
 * 发送与节奏：读/写 cfg.socialV2.send.pacing（enabled + 9 个毫秒项），统一 5 分钟静默等待与最多 2 次补发由内核固定；
 *   页面只改配置（底部保存生效）。参数默认值兜底仅用于表单显示。
 * ========================================================================== */
    const PACING_UI_FIELDS = [
      ["firstDelayMs", "第一条前停顿（毫秒）", 0, 5000, 100],
      ["gapBaseMs", "每条基础间隔（毫秒）", 0, 10000, 100],
      ["perCharMinMs", "每字最短（毫秒）", 0, 1000, 10],
      ["perCharMaxMs", "每字最长（毫秒）", 0, 1000, 10],
      ["jitterMinMs", "抖动最小（毫秒）", 0, 5000, 50],
      ["jitterMaxMs", "抖动最大（毫秒）", 0, 5000, 50],
      ["gapMinMs", "条间下限（毫秒）", 0, 60000, 100],
      ["gapMaxMs", "条间上限（毫秒）", 0, 120000, 500],
      ["mediaDelayMs", "图片/表情/语音后停顿（毫秒）", 0, 10000, 100],
    ];
    const PACING_UI_DEFAULTS = Object.freeze({
      enabled: true, firstDelayMs: 800, gapBaseMs: 800, perCharMinMs: 80, perCharMaxMs: 150,
      jitterMinMs: 0, jitterMaxMs: 0, gapMinMs: 1200, gapMaxMs: 15000, mediaDelayMs: 600,
    });

    function pacingUiNumber(cfg, key) {
      const raw = getPath(cfg ?? {}, ["socialV2", "send", "pacing", key]);
      const n = Number(raw);
      return Number.isFinite(n) ? n : Number(PACING_UI_DEFAULTS[key]);
    }

    /** 聊天等待/补发摘要（固定口径：连续 5 分钟静默结束本轮；最多补发 2 次；页面只读展示）。 */
    function chatWaitSummary(cfg) {
      const wait = getPath(cfg ?? {}, ["socialV2", "wait"]) || {};
      const ms = Number(wait.defaultMs);
      const minutes = Number.isFinite(ms) && ms > 0 ? Math.round(ms / 60000 * 10) / 10 : 5;
      const quiet = Number(wait.defaultQuietMs);
      const quietSec = Number.isFinite(quiet) && quiet > 0 ? Math.round(quiet / 1000) : 8;
      return `连续 ${minutes} 分钟没有新消息静默结束本轮 · 合并静默 ${quietSec} 秒 · ta 可自己决定补发，最多 2 次`;
    }

    function chatPacingSummary(cfg) {
      const enabled = getPath(cfg ?? {}, ["socialV2", "send", "pacing", "enabled"]) !== false;
      return `统一节奏 ${enabled ? "开" : "关（回退各通道旧间隔）"} · 首条 ${pacingUiNumber(cfg, "firstDelayMs")}ms · 每字 ${pacingUiNumber(cfg, "perCharMinMs")}–${pacingUiNumber(cfg, "perCharMaxMs")}ms`;
    }

    function ChatPacingCard({ cfg, set }) {
      const pacing = getPath(cfg ?? {}, ["socialV2", "send", "pacing"]) || {};
      const enabled = pacing.enabled !== false;
      const setPacing = (key, value) => { if (typeof set === "function") set(["socialV2", "send", "pacing", key], value); };
      return h(InfoCard, {
        id: "chat-pacing", title: "发送与节奏",
        summary: chatPacingSummary(cfg),
        help: "统一发送节奏（QQ/微信/手机共用）：第一条前有短暂停顿；之后每条按前一条有效字数估算间隔并叠加随机抖动，限制在条间上下限内；图片/表情/语音/媒体后走固定短停顿。关掉 enabled 会退回各通道旧间隔逻辑，不改变发送安全校验/限频/幂等/失败语义。改完点底部「保存并生效」。",
      },
        h("div", { className: "qbw-hint" }, chatWaitSummary(cfg)),
        h(Row, { label: "启用统一发送节奏", hint: "默认开；关掉后 QQ/微信退回各自的旧间隔逻辑（5 分钟静默等待仍按统一引擎）" },
          h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "启用统一发送节奏", checked: enabled, onChange: (e) => setPacing("enabled", e.target.checked) })),
        h("div", { className: "qbw-rw-mini-grid" },
          ...PACING_UI_FIELDS.map(([key, label, min, max, step]) => h("label", { key, className: "qbw-rw-mini-field" },
            h("span", null, label),
            h("input", {
              className: "qbw-input", type: "number", min, max, step,
              "aria-label": label, value: pacingUiNumber(cfg, key),
              onChange: (e) => setPacing(key, e.target.value === "" ? undefined : Number(e.target.value)),
            })))),
        h("div", { className: "qbw-hint" }, "条间上限低于下限时会自动抬到下限；每字最长低于最短时抬到最短。"));
    }

    function chatPolicyPlatformOf(policy) {
      const p = String(policy?.platform || "").toLowerCase();
      if (p === "qq" || p === "wechat" || p === "mobile") return p;
      const key = String(policy?.key || "");
      if (key.startsWith("wechat:")) return "wechat";
      if (key.startsWith("mobile:")) return "mobile";
      return "qq";
    }

    function chatPolicyTokensFromText(raw) {
      return [...new Set(String(raw ?? "").split(/[\n,，;；]+/).map((s) => s.trim()).filter(Boolean))];
    }

    function chatPolicyDraft(policy, platform) {
      const p = policy || {};
      const online = p.online && typeof p.online === "object" ? p.online : {};
      const proactive = p.proactive && typeof p.proactive === "object" ? p.proactive : {};
      const windowMs = Number.isFinite(Number(online.windowMs)) ? Number(online.windowMs) : 45000;
      const afterMessages = Number.isFinite(Number(online.afterMessages)) ? Number(online.afterMessages) : 10;
      const cooldownMs = Number.isFinite(Number(online.cooldownMs)) ? Number(online.cooldownMs) : 15000;
      const proDaily = Number.isFinite(Number(proactive.dailyMax)) ? Number(proactive.dailyMax) : 3;
      const proCooldown = Number.isFinite(Number(proactive.cooldownMs)) ? Number(proactive.cooldownMs) : 1800000;
      return {
        key: String(p.key || ""),
        keyGroup: platform === "qq" ? String(p.key || "").replace(/^group:/, "") : String(p.key || "").replace(/^wechat:[^:]*:group:/, ""),
        keyAccount: platform === "wechat" ? (String(p.key || "").match(/^wechat:([^:]+):group:/) || [])[1] || "" : "",
        mode: p.mode === "online" ? "online" : "called",
        aliasesText: Array.isArray(p.aliases) ? p.aliases.join("，") : "",
        codewordsText: Array.isArray(p.codewords) ? p.codewords.join("，") : "",
        windowSec: Math.round(windowMs / 1000),
        afterMessages,
        cooldownSec: Math.round(cooldownMs / 1000),
        dailyMaxText: online.dailyMax == null ? "" : String(online.dailyMax),
        proactiveEnabled: proactive.enabled === true,
        windowsText: Array.isArray(proactive.windows) ? proactive.windows.map((w) => `${w.start}-${w.end}`).join("，") : "",
        proactiveDailyMax: proDaily,
        proactiveCooldownMin: Math.round(proCooldown / 60000),
        enabled: p.enabled !== false,
      };
    }

    function chatPolicyBlankDraft(platform) {
      return {
        key: "", keyGroup: "", keyAccount: "", mode: "called", aliasesText: "", codewordsText: "",
        windowSec: 45, afterMessages: 10, cooldownSec: 15, dailyMaxText: "",
        proactiveEnabled: false, windowsText: "", proactiveDailyMax: 3, proactiveCooldownMin: 30, enabled: true,
      };
    }

    function chatPolicyBuild(draft, platform) {
      const errors = [];
      const group = String(draft.keyGroup || "").trim();
      const account = String(draft.keyAccount || "").trim();
      let key = String(draft.key || "").trim();
      if (!key) {
        if (!group) errors.push("先填群号 / 群 id");
        else if (platform === "wechat") {
          if (!account) errors.push("微信号（<已脱敏>）也要填：策略按账号+群分开");
          else if (/:|\s/.test(account)) errors.push("微信号里不能有冒号或空格");
          else key = `wechat:${account}:group:${group}`;
        } else key = `group:${group}`;
      }
      const aliases = chatPolicyTokensFromText(draft.aliasesText);
      const codewords = chatPolicyTokensFromText(draft.codewordsText);
      for (const [label, list] of [["名字/别名", aliases], ["主人暗号", codewords]]) {
        if (list.length > 16) errors.push(`${label}最多 16 条`);
        for (const token of list) {
          const len = Array.from(token).length;
          if (len < 2 || len > 32) { errors.push(`${label}「${token.slice(0, 12)}」要 2–32 个字`); break; }
        }
      }
      const intIn = (value, min, max, label, allowEmpty = false) => {
        if (allowEmpty && (value === "" || value == null)) return null;
        const n = Number(value);
        if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) { errors.push(`${label}要是 ${min}–${max} 的整数`); return null; }
        return n;
      };
      const windowSec = intIn(draft.windowSec, 5, 600, "在线批处理窗口（秒）");
      const afterMessages = intIn(draft.afterMessages, 1, 500, "攒够几条再叫醒");
      const cooldownSec = intIn(draft.cooldownSec, 0, 3600, "批处理冷却（秒）");
      const dailyMax = intIn(String(draft.dailyMaxText ?? "").trim(), 1, 1000, "每天最多叫醒次数（留空=不限）", true);
      const proactiveDailyMax = intIn(draft.proactiveDailyMax, 1, 50, "主动开话题每日上限");
      const proactiveCooldownMin = intIn(draft.proactiveCooldownMin, 1, 1440, "主动开话题冷却（分钟）");
      const windows = [];
      for (const raw of String(draft.windowsText || "").split(/[\n,，;；]+/)) {
        const piece = raw.trim();
        if (!piece) continue;
        const m = /^(\d{1,2}):(\d{2})\s*[-–~—至]\s*(\d{1,2}):(\d{2})$/.exec(piece);
        const s = m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
        const e = m ? Number(m[3]) * 60 + Number(m[4]) : NaN;
        const hhmm = (mins) => `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
        if (!m || Number(m[1]) > 23 || Number(m[2]) > 59 || Number(m[3]) > 24 || Number(m[4]) > 59 || e - s < 5) {
          errors.push(`时段「${piece.slice(0, 16)}」要写成 HH:MM-HH:MM，且至少 5 分钟`);
          break;
        }
        windows.push({ start: hhmm(s), end: hhmm(e) });
      }
      if (windows.length > 8) errors.push("主动时段最多 8 段");
      const policy = {
        mode: draft.mode === "online" ? "online" : "called",
        aliases, codewords,
        online: { windowMs: (Number.isFinite(windowSec) ? windowSec : 45) * 1000, afterMessages: Number.isFinite(afterMessages) ? afterMessages : 10, cooldownMs: (Number.isFinite(cooldownSec) ? cooldownSec : 15) * 1000, dailyMax },
        proactive: { enabled: draft.proactiveEnabled === true, windows, dailyMax: Number.isFinite(proactiveDailyMax) ? proactiveDailyMax : 3, cooldownMs: (Number.isFinite(proactiveCooldownMin) ? proactiveCooldownMin : 30) * 60000 },
        enabled: draft.enabled !== false,
      };
      return { ok: errors.length === 0, errors, key, policy };
    }

    function ChatPolicyCard({ platform = "qq", toast }) {
      const isWechat = platform === "wechat";
      const label = isWechat ? "微信群" : "QQ 群";
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [busy, setBusy] = useState("");
      const [draft, setDraft] = useState(null);
      const [formMsg, setFormMsg] = useState([]);

      const load = useCallback(async () => {
        try {
          const r = await api("/chat-policies");
          if (!r || r.ok === false) { setErr({ code: r?.code || "", error: r?.error || "群策略读不到", hint: r?.hint || "" }); return; }
          setData(r); setErr(null);
        } catch (e) { setErr({ code: e?.code || "", error: e?.message || "群策略读不到", hint: e?.hint || "" }); }
      }, []);
      useEffect(() => { void load(); }, [load]);

      const errText = (e) => `${e?.code ? `${e.code} · ` : ""}${e?.error || "没做成"}${e?.hint ? `（${e.hint}）` : ""}`;
      const list = (Array.isArray(data?.policies) ? data.policies : []).filter((p) => chatPolicyPlatformOf(p) === platform);
      const setField = (key, value) => setDraft((d) => (d ? { ...d, [key]: value } : d));

      const refresh = async () => {
        setBusy("load");
        try { await load(); } finally { setBusy(""); }
      };

      const save = async () => {
        if (!draft) return;
        const built = chatPolicyBuild(draft, platform);
        if (!built.ok) { setFormMsg(built.errors); return; }
        setBusy("save"); setFormMsg([]);
        try {
          const r = await api("/chat-policies", { method: "POST", body: { action: "set", key: built.key, policy: built.policy } });
          if (r?.ok === false) {
            const listErrs = [errText(r), ...(Array.isArray(r.errors) ? r.errors.slice(0, 4).map((x) => x?.message || String(x)) : [])];
            setFormMsg(listErrs); toast?.(`✗ ${errText(r)}`); return;
          }
          toast?.("✓ 群策略已保存");
          setDraft(null); setFormMsg([]);
          await load();
        } catch (e) {
          setFormMsg([errText({ code: e?.code, error: e?.message, hint: e?.hint })]); toast?.(`✗ ${errText({ code: e?.code, error: e?.message, hint: e?.hint })}`);
        } finally { setBusy(""); }
      };

      const remove = async (policy) => {
        const ok = await askConfirm({
          title: `删除「${policy.key}」的逐群策略？`,
          message: "删除后这个群回到平台旧默认（一般是被叫才回）；不会删除群、聊天或记忆。",
          confirmText: "删除策略", danger: true,
        });
        if (!ok) return;
        setBusy(`del-${policy.key}`); setFormMsg([]);
        try {
          const r = await api("/chat-policies", { method: "POST", body: { action: "delete", key: policy.key } });
          if (r?.ok === false) { setFormMsg([errText(r)]); toast?.(`✗ ${errText(r)}`); return; }
          toast?.("✓ 已删除该群策略，回到旧默认"); await load();
        } catch (e) { setFormMsg([errText({ code: e?.code, error: e?.message, hint: e?.hint })]); } finally { setBusy(""); }
      };

      const input = (key, labelText, attrs = {}) => h("label", { className: "qbw-rw-field" },
        h("span", null, labelText),
        h("input", { className: "qbw-input", value: draft?.[key] ?? "", onChange: (e) => setField(key, e.target.value), "aria-label": labelText, ...attrs }));

      const editor = draft ? h("div", { className: "qbw-rw-editor", "data-policy-editor": draft.key || "new" },
        h("div", { className: "qbw-rw-editor-head" },
          h("b", null, draft.key ? `编辑 ${draft.key}` : `新增${label}策略`),
          h("span", { className: "qbw-hint" }, draft.key ? "这个群不能改；要换群请删除后新增" : (isWechat ? "按 账号 + 群 id 保存" : "只填群号即可"))),
        draft.key
          ? null
          : h("div", { className: "qbw-rw-row2" },
            isWechat ? input("keyAccount", "微信号（<已脱敏>）", { placeholder: "<已脱敏>" }) : null,
            input("keyGroup", isWechat ? "群 id" : "QQ 群号", { placeholder: isWechat ? "例如 10001@chatroom" : "例如 123456789" })),
        h("div", { className: "qbw-rw-row2" },
          h("label", { className: "qbw-rw-field" },
            h("span", null, "群聊模式"),
            h("select", { className: "qbw-select", "aria-label": "群聊模式", value: draft.mode, onChange: (e) => setField("mode", e.target.value) },
              h("option", { value: "called" }, "叫我才看/回（默认）"),
              h("option", { value: "online" }, "长期在线（攒着一起叫醒）"))),
          h("label", { className: "qbw-rw-field" },
            h("span", null, "策略启用"),
            h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "策略启用", checked: draft.enabled !== false, onChange: (e) => setField("enabled", e.target.checked) }))),
        h("div", { className: "qbw-rw-row2" },
          input("aliasesText", "名字/别名（逗号分隔，2–32 字）", { placeholder: "例如：小鲸，鲸鲸" }),
          input("codewordsText", "主人暗号（只你能设，逗号分隔）", { placeholder: "例如：芝麻开门，鲸鲸在吗" })),
        h("div", { className: "qbw-hint" }, "@、叫到名字/别名、引用 ta 都会立刻醒；主人暗号只有主人能设，角色不能替 ta 设。"),
        h("div", { className: "qbw-rw-subhead" }, "长期在线 · 攒着一起看（不逐条打扰）"),
        h("div", { className: "qbw-rw-mini-grid" },
          input("windowSec", "窗口（秒）", { type: "number", min: 5, max: 600 }),
          input("afterMessages", "攒够几条再叫醒", { type: "number", min: 1, max: 500 }),
          input("cooldownSec", "冷却（秒）", { type: "number", min: 0, max: 3600 }),
          input("dailyMaxText", "每天最多叫醒（留空=不限）", { type: "number", min: 1, max: 1000, placeholder: "不限" })),
        h("div", { className: "qbw-rw-subhead" }, "定时主动开话题（默认关）"),
        h("label", { className: "qbw-inline-check" },
          h("input", { type: "checkbox", checked: draft.proactiveEnabled === true, onChange: (e) => setField("proactiveEnabled", e.target.checked) }),
          "主动开话题"),
        h("div", { className: "qbw-rw-mini-grid" },
          input("windowsText", "允许时段（HH:MM-HH:MM，逗号分隔，最多 8 段）", { placeholder: "例如 09:00-12:00，19:00-22:00" }),
          input("proactiveDailyMax", "每天最多主动几次", { type: "number", min: 1, max: 50 }),
          input("proactiveCooldownMin", "两次主动至少隔多少分钟", { type: "number", min: 1, max: 1440 })),
        formMsg.length ? h("div", { className: "qbw-err", role: "alert", "data-policy-error": "1" }, ...formMsg.map((m, i) => h("div", { key: i }, m))) : null,
        h("div", { className: "qbw-actions qbw-rw-editor-actions" },
          h(Btn, { disabled: !!busy, onClick: () => void save(), "data-policy-save": "1" }, busy === "save" ? "保存中…" : "保存这条群策略"),
          h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => { setDraft(null); setFormMsg([]); } }, "取消")),
      ) : null;

      const rows = list.map((p) => h("div", { key: p.key, className: "qbw-rw-policy-row", "data-policy-key": p.key },
        h("div", { className: "qbw-rw-policy-main" },
          h("b", { className: "qbw-rw-policy-key" }, p.key),
          h("span", { className: `qbw-badge ${p.mode === "online" ? "ok" : ""}`.trim() }, p.mode === "online" ? "长期在线" : "叫我才回"),
          p.enabled === false ? h("span", { className: "qbw-badge" }, "已停用") : null,
          p.proactive?.enabled === true ? h("span", { className: "qbw-badge ok" }, "主动开话题") : null),
        h("div", { className: "qbw-hint" },
          `名字/别名 ${Array.isArray(p.aliases) ? p.aliases.length : 0} 条 · 主人暗号 ${Array.isArray(p.codewords) ? p.codewords.length : 0} 条 · 长期在线 ${Math.round((Number(p.online?.windowMs) || 45000) / 1000)} 秒/${Number(p.online?.afterMessages) || 10} 条一起看 · 主动每日 ${Number(p.proactive?.dailyMax) || 3} 次`),
        h("div", { className: "qbw-rw-policy-actions" },
          h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => { setDraft(chatPolicyDraft(p, platform)); setFormMsg([]); }, "data-policy-edit": p.key }, "编辑"),
          h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void remove(p), "data-policy-delete": p.key }, busy === `del-${p.key}` ? "删除中…" : "删除"))));

      return h(InfoCard, {
        id: `chat-policy-${platform}`,
        title: `逐群策略 · ${isWechat ? "微信群" : "QQ 群"}`,
        summary: `已配置 ${list.length} 个群 · 未配置的群按默认（被叫才回）`,
        help: isWechat
          ? "这是微信群的逐群策略（wechat:<账号>:group:<群id>），和 QQ 群、手机端「ta 的房间」群策略分开保存。called=被叫才回；online=长期在线，普通消息按 batch 合并不逐条叫醒；主人暗号（名字/别名）只有主人能设，角色不能替 ta 设，@/叫名字/引用会立刻醒。定时主动开话题默认关，只在允许时段内由 ta 决定说不说。"
          : "这是 QQ 群的逐群策略（group:<群号>），和微信群、手机端「ta 的房间」群策略分开保存。called=被叫才回；online=长期在线，普通消息按 batch 合并不逐条叫醒；主人暗号（名字/别名）只有主人能设，角色不能替 ta 设，@/叫名字/引用会立刻醒。定时主动开话题默认关，只在允许时段内由 ta 决定说不说。",
        actions: [
          h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => { setDraft(chatPolicyBlankDraft(platform)); setFormMsg([]); } }, "新增群策略"),
          h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => void refresh() }, busy === "load" ? "刷新中…" : "刷新"),
        ],
      },
        err ? h("div", { className: "qbw-err", role: "alert", "data-policy-load-error": "1" }, `群策略读不到：${errText(err)}`, h(Btn, { kind: "qbw-btn3", onClick: () => void refresh() }, "重试")) : null,
        data?.corrupt === true ? h("div", { className: "qbw-warnbox" }, "群策略文件损坏，按空列表显示；新保存会先备份旧文件。") : null,
        h("div", { className: "qbw-hint" }, `这是${label}策略；和${isWechat ? "QQ 群" : "微信群"}/手机端「ta 的房间」群策略分开保存。`),
        editor,
        !data && !err ? h("div", { className: "qbw-hint" }, "群策略读取中…") : null,
        data && !list.length && !editor ? h(EmptyState, { title: `还没有${label}的逐群策略`, when: "点右上「新增群策略」给某个群选好模式、填上主人暗号；不配就按原来的默认" }) : null,
        rows.length ? h("div", { className: "qbw-rw-policy-list" }, ...rows) : null,
        formMsg.length && !draft ? h("div", { className: "qbw-err", role: "alert" }, ...formMsg.map((m, i) => h("div", { key: i }, m))) : null);
    }
