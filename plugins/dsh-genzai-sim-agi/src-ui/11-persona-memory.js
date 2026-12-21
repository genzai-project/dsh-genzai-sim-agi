/* ============================================================================
 * 11-persona-memory —— 「发声」页（P76-FIX S3：只保留新架构）。
 * 结构：状态 hero → 4 张对称状态卡（本地说话 / 唱歌 / 生成歌曲 / 云端备选）
 *      → 云端发声（MiniMax 主用 + 火山引擎备选配置，cloud.minimax.tts / cloud.volcengine.tts）
 *      → 本地说话与歌曲说明 → 去「用量与额度」页底部设置三档额度并显式启用付费适配器的入口。
 * 语音包安装/启停/自检、云端旧表单、用量表单、触发规则都不在本页出现（对应前端组件已从源码删除）；
 * 本地语音包后端仅保留给 QQ/微信发送语音链路内部使用，不在本页展示。能力与额度卡只在「用量与额度」页底部，本页不挂第二张。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */

    // ── 发声页文案/状态小工具 ─────────────────────────────────────────────────
    function voiceCapStateLabel(state) {
      return state === "ready" ? "已就绪" : state === "unavailable" ? "不可用" : "未配置";
    }

    function voiceCapStateTone(state) {
      return state === "ready" ? "ok" : (state === "unavailable" ? "warn" : "");
    }

    function voiceCapProviderName(id) {
      if (id === "local.audiocpp.tts") return "本地说话（VoxCPM2）";
      if (id === "cloud.minimax.tts") return "MiniMax 语音";
      if (id === "cloud.volcengine.tts") return "火山引擎语音";
      return "云端语音";
    }

    /**
     * 火山引擎备选（cloud.volcengine.tts）的新架构配置表单。
     * - 只调主人接口 /voice/providers/cloud.volcengine.tts/config；不调任何已退役接口；
     * - GET 只回 appId / speaker / resource / hasAccessKey / configured（无 AccessKey、无打码值、无密文）；
     * - 密码框留空 = 不修改（提交时不带 accessKey 字段）；新值交给后端 DPAPI 加密落盘；
     * - 「检查填写（不发送请求）」只做本地格式校验；没有“试音/连接测试”按钮，本组件不发任何试音请求。
     */
    function VoiceVolcConfigForm({ toast, onSaved }) {
      const EMPTY = { appId: "", accessKey: "", speaker: "", resource: "" };
      const [cfg, setCfg] = useState(null);
      const [form, setForm] = useState(EMPTY);
      const [loading, setLoading] = useState(true);
      const [busy, setBusy] = useState("");
      const [err, setErr] = useState("");
      const [msg, setMsg] = useState("");
      const [msgTone, setMsgTone] = useState("");
      const [dirty, setDirty] = useState(false);

      const read = useCallback(async () => {
        setLoading(true);
        try {
          const r = await api("/voice/providers/cloud.volcengine.tts/config");
          if (!r || r.ok === false) throw new Error((r && r.error) || "读不到火山备选配置");
          const c = r.config || {};
          setCfg(c);
          setForm({ appId: c.appId || "", accessKey: "", speaker: c.speaker || "", resource: c.resource || "" });
          setErr("");
          setDirty(false);
        } catch (e) {
          setErr((e && e.message) || "读不到火山备选配置");
        } finally {
          setLoading(false);
        }
      }, []);
      useEffect(() => { void read(); }, [read]);

      const edit = (key, value) => {
        setForm((f) => ({ ...f, [key]: value }));
        setDirty(true);
        setMsg("");
        setMsgTone("");
      };

      const save = async () => {
        setBusy("save"); setErr(""); setMsg(""); setMsgTone("");
        try {
          const body = { appId: String(form.appId || "").trim(), speaker: String(form.speaker || "").trim() };
          const resource = String(form.resource || "").trim();
          if (resource) body.resource = resource;
          // 密码框留空 = 不改已保存的 AccessKey：不发送 accessKey 字段（空串在接口语义里是“清除”）。
          if (form.accessKey) body.accessKey = form.accessKey;
          const r = await api("/voice/providers/cloud.volcengine.tts/config", { method: "POST", body });
          if (!r || r.ok === false) throw new Error((r && r.error) || "保存失败");
          const c = r.config || {};
          setCfg(c);
          setForm({ appId: c.appId || "", accessKey: "", speaker: c.speaker || "", resource: c.resource || "" });
          setDirty(false);
          const ready = r.state === "ready";
          setMsg(ready ? "已保存到本机加密配置：凭据齐全（未发送任何网络请求；这不代表余额或音质已验证）。" : "已保存到本机加密配置，但凭据还不完整（仍为未配置；未发送任何网络请求）。");
          setMsgTone(ready ? "ok" : "warn");
          try { if (typeof toast === "function") toast(ready ? "✓ 火山备选配置已保存" : "✓ 已保存（凭据仍不完整）"); } catch {}
          try { if (typeof onSaved === "function") onSaved(r); } catch {}
        } catch (e) {
          setMsg("保存失败：" + ((e && e.message) || "未知错误") + (e && e.hint ? "（" + e.hint + "）" : ""));
          setMsgTone("bad");
        } finally {
          setBusy("");
        }
      };

      const clearKey = async () => {
        setBusy("clear"); setErr(""); setMsg(""); setMsgTone("");
        try {
          const r = await api("/voice/providers/cloud.volcengine.tts/config", { method: "POST", body: { clearAccessKey: true } });
          if (!r || r.ok === false) throw new Error((r && r.error) || "清除失败");
          const c = r.config || {};
          setCfg(c);
          setForm({ appId: c.appId || "", accessKey: "", speaker: c.speaker || "", resource: c.resource || "" });
          setDirty(false);
          setMsg("已清除本机保存的 AccessKey：火山备选回到未配置，不会发起任何云端请求。");
          setMsgTone("ok");
          try { if (typeof toast === "function") toast("✓ 已清除火山备选 AccessKey"); } catch {}
          try { if (typeof onSaved === "function") onSaved(r); } catch {}
        } catch (e) {
          setMsg("清除失败：" + ((e && e.message) || "未知错误") + (e && e.hint ? "（" + e.hint + "）" : ""));
          setMsgTone("bad");
        } finally {
          setBusy("");
        }
      };

      // 纯本地格式校验：与后端 validateVolcConfigBody 同口径；不读文件、不发请求。
      const localCheck = () => {
        const problems = [];
        const appId = String(form.appId || "").trim();
        const speaker = String(form.speaker || "").trim();
        const resource = String(form.resource || "").trim() || "seed-icl-2.0";
        const key = String(form.accessKey || "").trim();
        if (!/^[A-Za-z0-9_-]{1,120}$/.test(appId)) problems.push("AppID 需为 1–120 位字母、数字、下划线或连字符");
        if (!/^[A-Za-z0-9_.:\-]{1,128}$/.test(speaker)) problems.push("音色 ID 需为 1–128 位字母、数字、下划线、点、冒号或连字符（形如 S_xxxxxxxx）");
        if (!/^[A-Za-z0-9._-]{1,60}$/.test(resource)) problems.push("资源 ID 只接受 1–60 位字母、数字、点、下划线或连字符");
        if (key && !/^[\x21-\x7E]{8,512}$/.test(key)) problems.push("AccessKey 需为 8–512 位不含空白的可打印 ASCII 字符");
        if (!key && !(cfg && cfg.hasAccessKey === true)) problems.push("还没有 AccessKey：首次配置请在密码框填入");
        if (problems.length) { setMsg("检查未通过：" + problems.join("；")); setMsgTone("bad"); }
        else { setMsg("本地格式检查通过：没有发送任何请求；这不代表账号、余额或音质已验证。"); setMsgTone("ok"); }
      };

      const hasSavedKey = Boolean(cfg && cfg.hasAccessKey === true);
      const ready = Boolean(cfg && cfg.configured === true);
      const field = (key, label, inputProps, hintText) => h("label", { className: "qbw-voice-field", "data-voice-volc-field": key },
        h("span", { className: "qbw-voice-field-label" }, label),
        h("input", Object.assign({ className: "qbw-input qbw-voice-input", name: key, "aria-label": label, disabled: busy !== "", ...inputProps }, {
          value: form[key],
          onChange: (e) => edit(key, e && e.target ? e.target.value : ""),
        })),
        hintText ? h("span", { className: "qbw-voice-field-hint" }, hintText) : null);

      return h("div", { className: "qbw-voice-volc", id: "voice-volc-config", "data-voice-volc-form": "1" },
        h("div", { className: "qbw-voice-volc-head" },
          h("b", { className: "qbw-voice-subhead qbw-voice-subhead-inline" }, "火山引擎备选配置"),
          h("span", { className: "qbw-badge " + (ready ? "ok" : "") }, ready ? "凭据齐全" : "未配置"),
          h("span", { className: "qbw-badge " + (hasSavedKey ? "ok" : "") }, hasSavedKey ? "AccessKey 已保存" : "AccessKey 未保存"),
          h("span", { className: "qbw-voice-note qbw-voice-volc-inline-note" }, "只写本机 DPAPI 加密配置 · 保存不联网、不试音")),
        loading && !cfg
          ? h("div", { className: "qbw-voice-note" }, "正在读取已保存的配置…")
          : null,
        err && !cfg
          ? h(ErrorBar, { message: err, hint: "本机配置还读不到；本页不会联网。", retryText: "重试", onRetry: () => { void read(); } })
          : null,
        err && cfg ? h("div", { className: "qbw-voice-note qbw-voice-err", role: "alert" }, "配置读取失败：" + err) : null,
        h("div", { className: "qbw-voice-formgrid" },
          field("appId", "AppID", { type: "text", placeholder: "火山引擎控制台 → 语音技术 → 声音复刻的 AppID", autoComplete: "off", spellCheck: false, maxLength: 120 }),
          field("accessKey", "AccessKey", { type: "password", placeholder: hasSavedKey ? "已保存（留空则不修改）" : "粘贴 AccessKey（只写本机加密配置，不回显）", autoComplete: "new-password", spellCheck: false, maxLength: 512 },
            hasSavedKey ? "已保存；留空保存 = 保持原 AccessKey 不变（不回显、不显示密文）。" : "还没有保存过；首次配置需要填写。"),
          field("speaker", "音色 ID", { type: "text", placeholder: "S_xxxxxxxx（复刻训练后的音色 ID）", autoComplete: "off", spellCheck: false, maxLength: 128 }),
          field("resource", "资源 ID", { type: "text", placeholder: "seed-icl-2.0（默认，一般不用改）", autoComplete: "off", spellCheck: false, maxLength: 60 },
            "留空使用项目默认 seed-icl-2.0。")),
        h("div", { className: "qbw-voice-formactions" },
          h(Btn, { onClick: () => { void save(); }, disabled: busy !== "" || loading || !dirty, "data-voice-volc-save": "1" }, busy === "save" ? "保存中…" : "保存配置"),
          h(Btn, { kind: "qbw-btn2", onClick: localCheck, disabled: busy !== "" || loading, "data-voice-volc-check": "1" }, "检查填写（不发送请求）"),
          h(Btn, { kind: "qbw-btn2", onClick: () => { void read(); }, disabled: busy !== "" || loading, "data-voice-volc-reload": "1" }, "重新读取"),
          hasSavedKey ? h(Btn, { kind: "qbw-btn2", onClick: () => { void clearKey(); }, disabled: busy !== "" || loading, "data-voice-volc-clear": "1" }, busy === "clear" ? "清除中…" : "清除 AccessKey") : null),
        msg ? h("div", { className: "qbw-voice-note qbw-voice-formmsg" + (msgTone === "bad" ? " qbw-voice-err" : (msgTone === "ok" ? " qbw-voice-okmsg" : "")), role: "status", "data-voice-volc-msg": "1" }, msg) : null,
        h("div", { className: "qbw-voice-note" },
          "AppID、AccessKey、音色 ID 缺一不可；AccessKey 只写本机加密配置，页面与日志都不回显明文或密文。保存成功后本页只显示「凭据齐全 / 未配置」——真实余额与语音质量尚未验证，本页没有试音按钮。"));
    }

    // ── P76-FIX S3：「发声」页（只保留新架构）────────────────────────────────
    function VoiceTab({ toast, goTab }) {
      const [data, setData] = useState(null);
      const [budget, setBudget] = useState(null);
      const [err, setErr] = useState("");
      const [loading, setLoading] = useState(true);
      const [refreshing, setRefreshing] = useState(false);
      const load = useCallback(async (force) => {
        if (force) setRefreshing(true); else setLoading(true);
        try {
          const r = await api("/voice/capabilities" + (force ? "?force=1" : ""));
          if (!r || r.ok === false) throw new Error((r && r.error) || "读不到发声状态");
          setData(r);
          setErr("");
        } catch (e) {
          setErr((e && e.message) || "读不到发声状态");
        }
        // 付费闸/三档额度只读一次用于如实显示「付费是否已启用」；失败不影响发声状态展示，也不在本页改额度。
        try {
          const b = await api("/capabilities/budget");
          setBudget(b && b.ok !== false && b.budget ? b.budget : null);
        } catch {
          setBudget(null);
        }
        setLoading(false);
        setRefreshing(false);
      }, []);
      useEffect(() => { void load(false); }, [load]);

      if (!data && loading) {
        return h("div", { className: "qbw-page qbw-v3-capability-page qbw-voice-page", "data-voice-page": "speak" },
          h("div", { className: "qbw-voice-loading", role: "status" }, "正在读发声状态…"));
      }
      if (!data) {
        return h("div", { className: "qbw-page qbw-v3-capability-page qbw-voice-page", "data-voice-page": "speak" },
          h(ErrorBar, { message: err || "读不到发声状态", hint: "确认 DSH 已加载新版本；本页只读状态，不会启动模型、不会联网合成、也不会发消息。", retryText: "重试", onRetry: () => { void load(false); } }));
      }
      const local = data.local || {};
      const speak = local.speak || {};
      const sing = data.sing || {};
      const song = data.song || {};
      const cloud = data.cloud || {};
      const providers = Array.isArray(cloud.providers) ? cloud.providers : [];
      const mini = providers.find((p) => p && p.id === "cloud.minimax.tts") || null;
      const volc = providers.find((p) => p && p.id === "cloud.volcengine.tts") || null;
      const extraProviders = providers.filter((p) => p && p.id !== "cloud.minimax.tts" && p.id !== "cloud.volcengine.tts");
      const cloudReady = providers.filter((p) => p && p.state === "ready").length;
      const localReady = speak.state === "ready";
      const singReady = sing.state === "ready";
      const songReady = song.state === "ready";
      const songAdapters = Array.isArray(song.adapters) ? song.adapters : [];
      const speakReasons = (Array.isArray(speak.reasons) ? speak.reasons : []).map((r) => (r && (r.hint || r.code)) || "").filter(Boolean);
      const minimaxReady = Boolean(mini && mini.state === "ready");
      const volcReady = Boolean(volc && volc.state === "ready");
      const paidMap = budget && budget.paidAdapters && typeof budget.paidAdapters === "object" ? budget.paidAdapters : null;
      const paidEnabled = (id) => Boolean(paidMap && paidMap[id] && paidMap[id].enabled === true);
      const paidLine = (id) => {
        if (!paidMap) return "付费闸：本页未读到额度/开关状态（默认关闭）；请到「用量与额度」页底部确认，未启用时零请求。";
        return paidEnabled(id)
          ? "付费闸：已显式启用——仍只在你明确选择这个适配器时调用，不会自动转云；额度与暂停只在「用量与额度」页底部管理。"
          : "付费未启用：需在「用量与额度」页底部设置三档额度并显式启用该付费适配器；未启用时零请求，不会自动转云。";
      };
      const badge = (text, tone) => h("span", { className: ("qbw-badge " + (tone || "")).trim() }, text);

      // ── 首屏状态条：现在能做什么 / 刷新 ───────────────────────────────────
      const heroNode = h(StatusHero, {
        id: "voice-now", className: "qbw-voice-hero",
        tone: localReady ? "good" : voiceCapStateTone(speak.state),
        title: "发声 · 现在能做什么",
        badge: { text: localReady ? "本地说话就绪" : "本地说话" + voiceCapStateLabel(speak.state), tone: localReady ? "ok" : voiceCapStateTone(speak.state) },
        value: localReady ? "本地免费：VoxCPM2 可以直接说话、配音" : "本地说话未就绪；云端付费默认关闭，不会自动改用云端",
        sub: "说话、配音、唱歌、生成歌曲和输出音频。只产出音频交给你或作品库，不会自动发到 QQ、微信或手机。",
        meta: [
          { key: "speak", label: "本地说话", value: localReady ? "VoxCPM2 · wav · 本地免费" : voiceCapStateLabel(speak.state) },
          { key: "sing", label: "唱歌", value: voiceCapStateLabel(sing.state) },
          { key: "song", label: "生成歌曲", value: voiceCapStateLabel(song.state) },
          { key: "cloud", label: "云端", value: providers.length ? cloudReady + " / " + providers.length + " 已配置 · 默认关闭" : "未配置" },
          { key: "checked", label: "检查于", value: data.checkedAt ? fmtTime(data.checkedAt) : "—" },
        ],
        actions: [h(Btn, { kind: "qbw-btn2", "data-voice-refresh": "1", disabled: refreshing, onClick: () => { void load(true); } }, refreshing ? "刷新中…" : "刷新状态")],
        help: "发声页只呈现新能力架构：本地说话（VoxCPM2，免费、本机运行）优先；云端 MiniMax 主用、火山引擎备选，按字符计费，默认关闭——只有你在「用量与额度」页底部设置三档额度并显式启用适配器、调用时明确选择才会用；不会因本地失败自动转云，也不自动发送。本页不运行模型、不下载模型。",
      });

      // ── 4 张对称状态卡：数值全部来自 voiceCenter（/voice/capabilities）──
      const cards = [
        { key: "speak", title: "本地说话", value: voiceCapStateLabel(speak.state), tone: localReady ? "ok" : voiceCapStateTone(speak.state),
          sub: localReady ? "本地免费 · 默认音色 · 直接出音频，不发出去" : (speakReasons[0] || "本机说话引擎或模型未就绪；不会自动下载，也不会偷偷改用云端") },
        { key: "sing", title: "唱歌", value: voiceCapStateLabel(sing.state), tone: singReady ? "ok" : voiceCapStateTone(sing.state),
          sub: singReady ? (sing.reason || "本机唱歌/歌声合成适配器已就绪。") : "本机没有独立的歌声合成（指定话语/指定音色）模型；ACE-Step 是歌曲生成（归「生成歌曲」），说话的声音不能冒充唱歌。" },
        { key: "song", title: "生成歌曲", value: voiceCapStateLabel(song.state), tone: songReady ? "ok" : voiceCapStateTone(song.state),
          sub: songReady ? "本地免费 · ACE-Step 1.5 Turbo · 按歌词生成带人声歌曲，也能出纯音乐（单次最长 60 秒）" : (song.reason || "还没有可用的歌曲/纯音乐生成模型；不会自动下载，也不会冒充可用。") },
        { key: "cloud", title: "云端备选", value: providers.length ? cloudReady + " / " + providers.length + " 已配置" : "未配置", tone: "",
          sub: "MiniMax 主用、火山引擎备选；按字符计费，默认关闭；只有你明确选择、设置额度并启用才会调用，不会自动转云。" },
      ];

      // ── 云端发声：新架构来源卡（MiniMax 只读状态 + 火山引擎配置）─────────────
      const minimaxNode = h("div", { className: "qbw-voice-provider", "data-voice-provider": "cloud.minimax.tts" },
        h("div", { className: "qbw-voice-provider-head" },
          h("div", { className: "qbw-voice-provider-title" },
            h("b", null, voiceCapProviderName("cloud.minimax.tts")),
            badge("主用"),
            badge(mini ? voiceCapStateLabel(mini.state) : "未读取", mini ? (minimaxReady ? "ok" : voiceCapStateTone(mini.state)) : ""),
            badge(mini && mini.pricingKnown === true ? "官方价目已知" : "未核价", "")),
          h(Btn, { kind: "qbw-btn2", "data-voice-go-budget": "1", onClick: () => { if (typeof goTab === "function") goTab("tokens"); } }, "去用量与额度设置")),
        h("div", { className: "qbw-voice-provider-sub" }, minimaxReady
          ? "凭据：DSH 凭据 MINIMAX_API_KEY 已配置（只读是否配置的布尔值，不读取、不显示密钥值）。"
          : "凭据：DSH 凭据 MINIMAX_API_KEY 未配置；请到 DSH 凭据里配置，本页不填写、不读取密钥值。"),
        h("div", { className: "qbw-voice-provider-sub" }, mini && mini.pricingKnown === true
          ? "计价：官方公开价目已核实，按字符计费（speech-2.8-hd 3.50 元/万字符；speech-2.8-turbo 2.00 元/万字符）。"
          : "计价：未核价——不填价、不估价、不调用。"),
        h("div", { className: "qbw-voice-provider-sub" }, paidLine("cloud.minimax.tts")),
        h("div", { className: "qbw-voice-provider-sub" }, "边界：只上传要合成的文本；不会自动改用云端，云端结果不会自动发到 QQ / 微信 / 手机。未真实调用付费云：账号开通、余额、真实音质都未验证。"));

      const volcNode = h("div", { className: "qbw-voice-provider", "data-voice-provider": "cloud.volcengine.tts" },
        h("div", { className: "qbw-voice-provider-head" },
          h("div", { className: "qbw-voice-provider-title" },
            h("b", null, voiceCapProviderName("cloud.volcengine.tts")),
            badge("备选"),
            badge(volc ? voiceCapStateLabel(volc.state) : "未读取", volc ? (volcReady ? "ok" : voiceCapStateTone(volc.state)) : ""),
            badge(volc && volc.pricingKnown === true ? "官方价目已知" : "未核价", ""))),
        h("div", { className: "qbw-voice-provider-sub" }, volcReady
          ? "凭据：本机 DPAPI 加密配置已齐全——AppID、AccessKey、音色 ID 都有（只显示状态，不回显 AccessKey 或密文）。已配置只表示字段齐全，余额与音质未验证。"
          : "凭据：尚未配置齐全——需要 AppID、AccessKey、音色 ID；未配置不会发起任何云端请求，也不会自动改用云端。"),
        h("div", { className: "qbw-voice-provider-sub" }, volc && volc.pricingKnown === true
          ? "计价：官方公开价目已核实，按字符计费（豆包声音复刻 2.0 后付费 3 元/万字符）。"
          : "计价：未核价——不填价、不估价、不调用。"),
        h("div", { className: "qbw-voice-provider-sub" }, paidLine("cloud.volcengine.tts")),
        h("div", { className: "qbw-voice-provider-sub" }, "边界：只做说话（speak），按保存的复刻音色输出 24kHz WAV；不支持按次换音色、调语速或唱歌。凭据保存在本机 DPAPI 加密配置里，与 QQ/微信发送语音时读同一份，不会产生第二份凭据。未真实调用付费云：账号开通、余额、真实音质都未验证。"),
        h(VoiceVolcConfigForm, { toast, onSaved: () => { void load(true); } }));

      const extraNodes = extraProviders.map((p) => h("div", { className: "qbw-voice-provider", key: p.id, "data-voice-provider": p.id },
        h("div", { className: "qbw-voice-provider-head" },
          h("div", { className: "qbw-voice-provider-title" }, h("b", null, voiceCapProviderName(p.id)), badge(p.role === "primary" ? "主用" : "备选"), badge(voiceCapStateLabel(p.state), p.state === "ready" ? "ok" : voiceCapStateTone(p.state)))),
        h("div", { className: "qbw-voice-provider-sub" }, "按字符计费的云端语音适配器；只在你明确选择并启用时调用，不会自动转云。")));

      const cloudCard = h(InfoCard, {
        id: "voice-cloud", title: "云端发声", summary: "MiniMax 主用 · 火山引擎备选 · 按字符计费，默认关闭",
        actions: badge(providers.length ? cloudReady + " / " + providers.length + " 已配置" : "未配置", cloudReady ? "ok" : ""),
        help: "云端发声走新能力架构的适配器：cloud.minimax.tts（主用，凭据是 DSH 凭据 MINIMAX_API_KEY）与 cloud.volcengine.tts（备选，凭据加密在本机）。付费适配器默认关闭：要在「用量与额度」页底部设三档额度并显式启用、调用时还要明确选择，才会发起云端请求；不会因本地失败自动转云。本页只保存配置/显示状态，不联网、不试音；火山备选的 AppID/AccessKey/音色 ID 由本卡内表单管理，保存即生效（适配器下一次调用与状态读取用新值）。",
      },
        h("div", { className: "qbw-voice-providers", "data-voice-providers": "1" }, minimaxNode, volcNode, ...extraNodes));

      // ── 本地说话与歌曲：说明 + 诊断（只读 voiceCenter）─────────────────────
      const localCard = h(InfoCard, {
        id: "voice-local", title: "本地说话与歌曲", summary: "免费 · 本机执行 · 不自动下载、不自动转云",
        actions: badge(localReady ? "本地说话已就绪" : "本地说话" + voiceCapStateLabel(speak.state), localReady ? "ok" : ""),
        help: "本地说话（VoxCPM2）与歌曲生成（ACE-Step 1.5 Turbo）都在本机运行、免费、不出网；唱歌（sing）与生成歌曲（song）是两种能力：说话 TTS 不能冒充唱歌。未安装/未通过冒烟的能力如实显示未配置，不自动下载，也不会自动改用云端。",
      },
        h("div", { className: "qbw-voice-local-grid" },
          h("div", { className: "qbw-voice-local-col", "data-voice-local": "speak" },
            h("div", { className: "qbw-voice-subhead" }, "本地说话（speak）", badge(voiceCapStateLabel(speak.state), localReady ? "ok" : voiceCapStateTone(speak.state))),
            h("div", { className: "qbw-voice-provider-sub" }, localReady
              ? "VoxCPM2 · audio.cpp CLI · 本地免费 · 默认音色 · 输出 WAV。长文按上限提示，不会悄悄截断；超过单次上限请拆成几句。"
              : "本机说话引擎或模型未就绪；不会自动下载，也不会偷偷改用云端。"),
            speakReasons.length ? h("div", { className: "qbw-voice-note qbw-voice-diag" }, "未就绪原因：" + speakReasons.join("；")) : null,
            h("div", { className: "qbw-voice-note" }, "要用时在主循环让 ta 调用发声能力（capability=speak）；只产出音频交给你或作品库，不自动发送。输出只有 WAV，不支持调语速。")),
          h("div", { className: "qbw-voice-local-col", "data-voice-local": "sing-song" },
            h("div", { className: "qbw-voice-subhead" }, "唱歌与生成歌曲", badge(voiceCapStateLabel(sing.state) + " / " + voiceCapStateLabel(song.state), songReady || singReady ? "ok" : "")),
            h("div", { className: "qbw-voice-provider-sub" }, h("b", null, "唱歌（sing）："), voiceCapStateLabel(sing.state) + "——" + (singReady ? (sing.reason || "本机唱歌/歌声合成适配器已就绪。") : "本机没有独立的歌声合成（把指定话语用指定音色唱出来）模型；不会用说话或歌曲生成冒充唱歌。")),
            h("div", { className: "qbw-voice-provider-sub" }, h("b", null, "生成歌曲（song）："), voiceCapStateLabel(song.state) + "——" + (songReady ? "本地 ACE-Step 已就绪。" : ((song.reason || "没有可用的歌曲/纯音乐生成模型") + "。"))),
            songReady && songAdapters.length
              ? songAdapters.map((a) => h("div", { className: "qbw-voice-note", key: a.id },
                "本地免费 · ACE-Step 1.5 Turbo · 按歌词生成带人声歌曲，也能出纯音乐（单次 5–60 秒）；不读风格 prompt、不支持指定音色或克隆。要 ta 写歌时在主循环用歌曲能力（capability=song）生成。"))
              : h("div", { className: "qbw-voice-note" }, "本地歌曲生成当前不可用：不会用说话的声音冒充，不会自动下载权重，也不会自动改用云端付费歌曲。")),
          ));

      // ── 去「用量与额度」页底部：三档额度 + 显式启用付费适配器 ──────────────
      const budgetBar = h("div", { className: "qbw-voice-budgetbar", "data-voice-budget-entry": "1" },
        h("div", { className: "qbw-voice-budgetbar-main" },
          h("b", null, "付费云端默认关闭"),
          h("span", { className: "qbw-voice-note" }, "三档额度（单任务 / 每日 / 每月上限）与付费适配器开关只在「用量与额度」页底部那张「能力与额度」卡里设置；本页不重复放额度卡，也不会自动转云或自动发消息。")),
        h(Btn, { kind: "qbw-btn2", "data-voice-go-budget": "bottom", onClick: () => { if (typeof goTab === "function") goTab("tokens"); } }, "去用量与额度设置"));

      return h("div", { className: "qbw-page qbw-v3-capability-page qbw-voice-page", "data-voice-page": "speak" },
        heroNode,
        err ? h("div", { className: "qbw-voice-note qbw-voice-err", role: "status", style: { marginTop: "var(--qbw-space-1)" } }, "刷新失败：" + err + "（下面显示的是上次读到的状态）") : null,
        h("div", { className: "qbw-status-grid qbw-voice-grid", "data-voice-cards": "4" },
          ...cards.map((c) => h(StatusCard, { key: c.key, title: c.title, value: c.value, sub: c.sub, tone: c.tone }))),
        cloudCard,
        localCard,
        budgetBar);
    }
