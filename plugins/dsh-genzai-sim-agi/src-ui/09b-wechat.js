/* ============================================================================
 * 09b-wechat —— P73-S7：微信（第六个子系统）页。
 * 顶部：子系统开关 + 三张状态卡（小助手 / 账号 / 桥接收发健康）；风险告知常显。
 * 下面全部默认折叠：三名单并列、群聊、发送、模型与强度、朋友圈、语音、表情包、
 * 提示词模块入口、小助手与诊断。参数元数据只在 05-schema.js（WECHAT_FIELDS），
 * 页面只负责渲染；保存走底部统一「保存」（qq.wechat.* + subsystems.wechat.enabled）。
 * 数据来源：/wechat/overview、/wechat/helper、/wechat/moments（宿主代理桥接；不读 data/）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    const WECHAT_CHANNEL_LABELS = {
      "bg-window": "后台窗口", uia: "UIA 界面自动化", clipboard: "剪贴板", ocr: "OCR 识屏", unknown: "未知通道",
    };
    const WECHAT_BINDING_REASONS = {
      no_binding: "没有角色绑定微信小号",
      no_account: "小助手没报告登录账号",
      account_mismatch: "当前登录的不是已绑定的小号",
      account_conflict: "多个角色绑定了同一个小号",
    };
    const WECHAT_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@+\-]{0,127}$/;
    const WECHAT_AUTO_SKIP_LABELS = {
      all_disabled: "三项全关，没有评估",
      read_disabled: "朋友圈读取关着，没有评估",
      no_decider: "这次没有可用的自动决策（跳过）",
      publish_gate_closed: "发布总闸关着，没有评估",
      refresh_failed: "刷新快照失败",
      busy: "上一轮还没跑完",
    };

    // 主区只给人话和下一步；原始错误码只进「?」或下方「小助手与诊断」折叠。
    function wechatErrText(code, fallback) {
      const c = String(code || "");
      if (c === "FEATURE_DISABLED") return "当前小助手还不支持这个动作，可以先在微信里手动完成";
      if (c === "WECHAT_VERSION_UNSUPPORTED") return "微信版本不支持（只支持 4.2.0.53），请换到支持的版本后再试";
      if (c === "WECHAT_OVERVIEW_EMPTY") return "微信状态读不到（宿主没返回内容），稍后重试；仍然失败请重启桥接";
      if (c === "WECHAT_MOMENTS_EMPTY") return "朋友圈读不到（宿主没返回列表），稍后重试";
      return fallback || "这次操作没成功，请稍后重试；仍然失败可以重启小助手";
    }

    function wcTime(value) {
      if (!value) return "—";
      const d = typeof value === "number" ? new Date(value) : new Date(String(value));
      if (Number.isNaN(d.getTime())) return "—";
      try { return d.toLocaleString("zh-CN", { hour12: false }); } catch { return String(value); }
    }

    // 微信 id 名单编辑器：P77-S9 起是共用 TokenListEditor 的薄包装（同一输入/chips/空态/内滚上限），
    // id 规则仍按 src/wechat/key.js（wxid_xxx、10001@chatroom 等），不是纯数字 QQ 号；保留 data-wc-list 定位。
    function WechatIdListEditor({ value, onChange, placeholder, emptyHint, labelledBy }) {
      return h(TokenListEditor, {
        value, onChange, placeholder, emptyHint: emptyHint || "（空）",
        ariaLabel: labelledBy || placeholder || "微信名单",
        validate: (id) => (WECHAT_ID_RE.test(id) ? "" : "格式不合规：保存时会被丢弃（只用字母/数字/_开头，不带冒号或空格）"),
        rootAttrs: { "data-wc-list": labelledBy || "ids" },
      });
    }

    // 昵称/别名：一行一个，也认逗号/分号；输入时保留用户的换行，失焦时再整理。
    function WechatNamesEditor({ value, onChange, placeholder, rows = 2, label }) {
      const list = (Array.isArray(value) ? value : []).map(String);
      const joined = list.join("\n");
      const [text, setText] = useState(joined);
      const focused = useRef(false);
      const last = useRef(joined);
      useEffect(() => {
        if (!focused.current && joined !== last.current) { last.current = joined; setText(joined); }
      }, [joined]);
      const parse = (raw) => [...new Set(String(raw ?? "").split(/[\n\r,，;；]+/).map((item) => item.trim().replace(/^@+/, "")).filter(Boolean))].slice(0, 64);
      const commit = (nextText) => { const next = parse(nextText); last.current = next.join("\n"); onChange(next); };
      return h("textarea", {
        className: "qbw-textarea wide", rows, value: text, placeholder, "aria-label": label || placeholder || "微信昵称",
        onFocus: () => { focused.current = true; },
        onChange: (e) => { setText(e.target.value); commit(e.target.value); },
        onBlur: () => {
          focused.current = false;
          const next = parse(text);
          last.current = next.join("\n"); setText(next.join("\n")); onChange(next);
        },
      });
    }

    function WechatTab({ cfg, set, overview, busy, toast, reload, goTab, onSave }) {
      useStyleOnce();
      const w = (cfg && cfg.wechat && typeof cfg.wechat === "object") ? cfg.wechat : {};
      const wset = (path, value) => { if (typeof set === "function") set(["wechat", ...path], value); };
      const [ov, setOv] = useState(null);
      const [ovErr, setOvErr] = useState(null);
      const [ovLoading, setOvLoading] = useState(false);
      const [momentsData, setMomentsData] = useState(null);
      const [momentsErr, setMomentsErr] = useState(null);
      const [momentsBusy, setMomentsBusy] = useState("");
      const [helperBusy, setHelperBusy] = useState("");
      const [helperMsg, setHelperMsg] = useState(null);
      const [momentAct, setMomentAct] = useState("");
      const [momentMsg, setMomentMsg] = useState(null);
      const [commentDrafts, setCommentDrafts] = useState({});
      const [publishText, setPublishText] = useState("");
      const prevBusy = useRef("");

      const loadOverview = useCallback(async () => {
        setOvLoading(true);
        try {
          const r = await api("/wechat/overview");
          if (r && r.ok === false) {
            setOv(null);
            setOvErr({ code: r.code || "", error: r.error || "微信状态读不到", hint: r.hint || "" });
          } else if (r && typeof r === "object") {
            setOv(r); setOvErr(null);
          } else {
            setOv(null);
            setOvErr({ code: "WECHAT_OVERVIEW_EMPTY", error: "微信状态读不到（宿主没返回内容）", hint: "稍后重试；仍然失败先看「诊断」或重启桥接" });
          }
        } catch (e) {
          setOv(null);
          setOvErr({ code: e?.code || "", error: e?.message || "微信状态读不到", hint: e?.hint || "" });
        } finally { setOvLoading(false); }
      }, []);

      const loadMoments = useCallback(async (refresh = false) => {
        setMomentsBusy(refresh ? "refresh" : "load");
        try {
          const r = refresh
            ? await api("/wechat/moments/refresh", { method: "POST", body: {} })
            : await api("/wechat/moments");
          if (r && r.ok === false) {
            setMomentsErr({ code: r.code || "", error: r.error || "朋友圈读不到", hint: r.hint || "" });
            setMomentsData(null);
          } else if (r && typeof r === "object" && Array.isArray(r.moments)) {
            setMomentsData(r); setMomentsErr(null);
          } else {
            setMomentsErr({ code: "WECHAT_MOMENTS_EMPTY", error: "朋友圈读不到（宿主没返回列表）", hint: "稍后重试" });
            setMomentsData(null);
          }
        } catch (e) {
          setMomentsErr({ code: e?.code || "", error: e?.message || "朋友圈读不到", hint: e?.hint || "" });
          setMomentsData(null);
        } finally { setMomentsBusy(""); }
      }, []);

      useEffect(() => { void loadOverview(); void loadMoments(false); }, [loadOverview, loadMoments]);
      // 底部统一「保存」完成后（busy: save → ''）重新拉一次状态/快照：开关/门控变化立刻反映到本页。
      useEffect(() => {
        if (prevBusy.current === "save" && !busy) { void loadOverview(); void loadMoments(false); }
        prevBusy.current = busy || "";
      }, [busy, loadOverview, loadMoments]);

      const refreshAll = () => { void loadOverview(); void loadMoments(false); };
      // P77-S3：这里原有的第二个「重新读取」调的是外壳全局 reload，既重复又会覆盖未保存草稿；已移除。
      // 本页只保留 refreshAll「刷新状态」（接在统一 PlatformHeader 上）。

      // ── 运行态派生（P77-S9：真值表 + 关态中性 + 错误归位到状态卡内，不假装正常）────
      const ovErrText = ovErr ? (ovErr.code ? wechatErrText(ovErr.code, "微信状态读不到，稍后重试；仍然失败请重启桥接") : (ovErr.error || "微信状态读不到")) : "";
      const platformState = platformRuntimeEnabled("wechat", cfg, overview);
      // 实际是否启用：/wechat/overview 的 enabled 是运行中读到的已保存值；它没回来时退回 overview/草稿。
      const actualOn = (ov && typeof ov.enabled === "boolean") ? ov.enabled === true : platformState.saved === true;
      const helper = ov?.helper || null;
      const helperOn = actualOn && helper?.running === true;
      const helperChild = helper?.childAlive === true;
      const helperStopped = helper?.manualStopped === true;
      const versionWrong = helper?.lastErrorCode === "WECHAT_VERSION_UNSUPPORTED";
      const helperLastError = String(helper?.lastError || "").trim();
      let helperValue = "已关闭";
      let helperTone = "";
      let helperSub = "微信子系统关着：小助手不会自动启动，也不会代发；小助手 / 桥接的错误不计入。";
      let helperError = null;
      if (actualOn && !ov) {
        helperValue = "无法确认"; helperTone = "";
        helperSub = "微信状态读不到，先看「桥接与收发」卡的原因与重试。";
      } else if (actualOn) {
        if (helperOn) {
          helperValue = "运行中"; helperTone = "good";
          helperSub = `微信 ${helper.wechatVersion || "版本未上报"} · ${helper.simulated ? "模拟小助手（测试用）" : helper.adapter === "vendor" ? "真实小助手" : "小助手"}`;
        } else if (versionWrong) {
          helperValue = "出错"; helperTone = "bad";
          helperSub = "原因：微信版本不受支持（只支持 4.2.0.53），小助手不发送。";
          helperError = { message: "小助手出错：微信版本不受支持", hint: "下一步：把电脑版微信换到 4.2.0.53 并重新登录小号，再点「重启」或「重试」。" };
        } else if (helperLastError && !helperOn) {
          helperValue = "出错"; helperTone = "bad";
          helperSub = `原因：${wechatErrText(helper.lastErrorCode, "小助手报错了")}${helperLastError ? `（${helperLastError}）` : ""}`;
          helperError = { message: "小助手出错", hint: "下一步：点「重启」重新拉起小助手；仍失败展开「小助手与诊断」看细节或重启桥接，然后点「重试」。" };
        } else if (helperStopped) {
          helperValue = "已手动停止"; helperTone = "";
          helperSub = "主人点了停止；再点「启动」或重开子系统开关恢复。";
        } else if (helperChild) {
          helperValue = "启动中…"; helperTone = "";
          helperSub = "小助手进程已起，等它就绪。";
        } else {
          helperValue = "未运行"; helperTone = "warn";
          helperSub = "微信已开启，但小助手没在跑：收不到，也发不出；点「启动」按当前配置拉起。";
        }
      }

      const binding = ov?.binding || null;
      const bound = binding?.bound === true;
      const account = ov?.account || null;
      let accountValue = "已关闭";
      let accountTone = "";
      let accountSub = "微信子系统关着：不做账号绑定校验；打开上方开关并保存后再看账号与绑定。";
      if (actualOn && !ov) {
        accountValue = "无法确认"; accountTone = "";
        accountSub = "读不到运行态与绑定状态；不会假装已登录或已绑定。";
      } else if (actualOn) {
        accountValue = account?.name || account?.masked || (helperOn ? "已登录" : "未登录");
        accountSub = bound
          ? `绑定角色：${binding.characterName || binding.characterId || "—"} · 账号守卫已通过`
          : `没绑定：${WECHAT_BINDING_REASONS[binding?.reason] || "没有角色绑定微信小号"}`;
        accountTone = bound ? "good" : (helperOn ? "warn" : "");
      }

      const rt = ov?.runtime || null;
      const lc = ov?.lastChannel || null;
      const ft = ov?.foregroundTouched || null;
      const rtLastError = actualOn ? String(rt?.lastError || "").trim() : "";
      let channelValue = "已关闭";
      let channelTone = "";
      let channelSub = "微信子系统关着：不收不发、不唤醒；小助手与桥接的运行状态不计入。";
      let channelError = null;
      if (actualOn && !ov) {
        channelValue = "读不到"; channelTone = "bad";
        channelSub = "微信状态读不到：原因与下一步见下方。";
        channelError = h("div", null,
          h(ErrorBar, {
            message: `微信状态读不到${ovErr?.code ? `（${ovErr.code}）` : ""}：${ovErr?.error || ovErrText || "宿主没返回内容"}`,
            hint: ovErr?.hint ? `下一步：${ovErr.hint}` : "下一步：先到「开关」页启动 QQ 桥接（微信运行时在桥接里），起来后再点「重试」",
            onRetry: refreshAll, retryText: "重试",
          }),
          h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, "读不到运行态；下面的配置仍可编辑，保存后会写进配置文件，等桥接恢复后生效。"));
      } else if (actualOn) {
        if (rtLastError) {
          channelValue = "出错"; channelTone = "bad";
          channelSub = `原因：${wechatErrText(rt?.lastErrorCode, "最近的收发操作没成功")}`;
          channelError = h(ErrorBar, {
            message: `桥接与收发出错：${rtLastError}${rt.lastErrorCode ? `（${rt.lastErrorCode}）` : ""}`,
            hint: "下一步：先点「重试」重读运行态；仍失败可展开「小助手与诊断」看日志位置，或重启小助手。",
            onRetry: refreshAll, retryText: "重试",
          });
        } else if (!helperOn) {
          channelValue = `会话 ${Number(rt?.sessions) || 0} · 未读 ${Number(rt?.unread) || 0}`;
          channelTone = "warn";
          channelSub = "微信已开启，但小助手没在跑：收不到也发不出；先到「小助手」卡启动 / 重启。";
        } else {
          channelValue = `会话 ${Number(rt?.sessions) || 0} · 未读 ${Number(rt?.unread) || 0}`;
          channelTone = "good";
          channelSub = lc
            ? `最近发送通道：${WECHAT_CHANNEL_LABELS[lc.channel] || lc.channel || "未知"} · ${lc.foregroundTouched === true ? "碰了前台" : "没碰前台"}`
            : "还没有发送记录";
        }
      }

      const momentsStatus = ov?.moments || null;
      const gateLike = momentsStatus?.read === true && momentsStatus?.manualLike === true;
      const gateComment = momentsStatus?.read === true && momentsStatus?.manualComment === true;
      const gatePublish = momentsStatus?.manualPublish === true && momentsStatus?.publishEnabled === true;

      // ── 小助手控制（经宿主 → 桥接 → supervisor；失败显示 code/hint）────────────
      const callHelper = async (action) => {
        if (helperBusy) return;
        if (action === "stop") {
          const okay = await askConfirm({
            title: "停止小助手？",
            message: "停止后微信不收不发，直到你再点「启动」，或者关掉再打开微信子系统开关。\n\n停止只是停小助手进程，不会退出微信，也不删消息和会话。",
            confirmText: "停止小助手",
            danger: true,
          });
          if (!okay) return;
        }
        setHelperBusy(action); setHelperMsg(null);
        try {
          const r = await api("/wechat/helper", { method: "POST", body: { action } });
          if (r && r.ok === false) {
            setHelperMsg({ ok: false, code: r.code || "", error: r.error || "小助手操作没成功", hint: r.hint || "" });
            toast("小助手操作没成功", { level: "error", source: "platform:wechat:helper", detail: `${r.error || "操作失败"}${r.code ? `（${r.code}）` : ""}`, hint: r.hint || "" });
          } else {
            const text = action === "start" ? "已请求启动小助手" : action === "restart" ? "已请求重启小助手" : "已停止小助手";
            setHelperMsg({ ok: true, text });
            toast(text, { level: "ok", source: "platform:wechat:helper" });
          }
        } catch (e) {
          setHelperMsg({ ok: false, code: e?.code || "", error: e?.message || "小助手操作没成功", hint: e?.hint || "" });
          toast("小助手操作没成功", { level: "error", source: "platform:wechat:helper", detail: `${e?.message || "操作失败"}${e?.code ? `（${e.code}）` : ""}`, hint: e?.hint || "" });
        } finally {
          setHelperBusy("");
          void loadOverview();
        }
      };

      // ── 朋友圈手动动作（门控在 S6 服务里再判一次；这里只按已生效开关显示按钮）────
      const runMomentAction = async (kind, body, okText) => {
        if (momentAct) return;
        setMomentAct(kind); setMomentMsg(null);
        let ok = false;
        try {
          const r = await api(`/wechat/moments/${kind}`, { method: "POST", body });
          if (r && r.ok === false) {
            setMomentMsg({ ok: false, code: r.code || "", error: r.error || "操作没成功", hint: r.hint || "" });
            toast("朋友圈操作没成功", { level: "error", source: "platform:wechat:moments", detail: `${r.error || "操作没成功"}${r.code ? `（${r.code}）` : ""}`, hint: r.hint || "" });
          } else {
            setMomentMsg({ ok: true, text: okText || "已完成" });
            toast(okText || "已完成", { level: "ok", source: "platform:wechat:moments" });
            ok = true;
          }
        } catch (e) {
          setMomentMsg({ ok: false, code: e?.code || "", error: e?.message || "操作没成功", hint: e?.hint || "" });
          toast("朋友圈操作没成功", { level: "error", source: "platform:wechat:moments", detail: `${e?.message || "操作没成功"}${e?.code ? `（${e.code}）` : ""}`, hint: e?.hint || "" });
        } finally {
          setMomentAct("");
          void loadOverview();
          void loadMoments(false);
        }
        return ok;
      };
      const likeMoment = (m) => runMomentAction("like", { momentId: m.momentId }, "已点赞");
      const commentMoment = async (m) => {
        const text = String(commentDrafts[m.momentId] || "").trim();
        if (!text) { toast("先写一句评论再点发送", { level: "info", source: "platform:wechat:moments" }); return; }
        const ok = await runMomentAction("comment", { momentId: m.momentId, text }, "已评论");
        if (ok) setCommentDrafts((prev) => ({ ...prev, [m.momentId]: "" }));
      };
      const publishMoment = async () => {
        const text = publishText.trim();
        if (!text) { toast("先写点内容再发布", { level: "info", source: "platform:wechat:moments" }); return; }
        const okay = await askConfirm({
          title: "发布这条朋友圈？",
          message: `会以 ta 的小号公开发布：\n\n${text.slice(0, 200)}${text.length > 200 ? "…" : ""}\n\n发布是公开动作；当前页面只支持发纯文字。发出去就不能从这里撤回。`,
          confirmText: "发布朋友圈",
          danger: true,
        });
        if (!okay) return;
        const ok = await runMomentAction("publish", { text }, "已发布朋友圈");
        if (ok) setPublishText("");
      };

      // ── 折叠卡摘要 ───────────────────────────────────────────────────────────
      const adminList = Array.isArray(w.admin) ? w.admin : [];
      const allowPrivate = Array.isArray(w.allow?.private) ? w.allow.private : [];
      const allowGroups = Array.isArray(w.allow?.groups) ? w.allow.groups : [];
      const denyUsers = Array.isArray(w.deny?.users) ? w.deny.users : [];
      const groupCfg = w.group || {};
      const freeCfg = groupCfg.freeChat || {};
      const groupSummary = `只回被点名: ${groupCfg.requireAt !== false ? "开" : "关"} · 自由插话: ${freeCfg.enabled === true ? "开" : "关"}`;
      const sendCfg = w.send || {};
      const sendSummary = `后台优先: ${sendCfg.backgroundFirst !== false ? "开" : "关"} · 分条: ${sendCfg.splitReplies !== false ? "开" : "关"} · 最多 ${Number(sendCfg.maxBubbles) || 4} 条 × ${Number(sendCfg.maxCharsPerBubble) || 180} 字`;
      const wsub = getPath(cfg ?? {}, ["subsystems", "wechat"]) || {};
      const modelSummary = `模型: ${String(wsub.model || "").trim() || "跟随 DSH 默认"} · 强度: ${String(wsub.effort || "").trim() || "默认"}`;
      const momentsCfg = w.moments || {};
      const autoOnCount = ["autoLike", "autoComment", "autoPublish"].filter((k) => momentsCfg[k]?.enabled === true).length;
      const momentsSummary = `读取 ${momentsCfg.read !== false ? "开" : "关"} · 手动赞/评 ${momentsCfg.manualLike !== false && momentsCfg.manualComment !== false ? "开" : "部分关"} · 发布 ${momentsCfg.manualPublish === true && momentsCfg.publish?.enabled === true ? "开" : "关"} · 自动 ${autoOnCount} 项开`;
      const voiceCfg = w.voice || {};
      const asrCfg = voiceCfg.asr || {};
      const ttsCfg = voiceCfg.tts || {};
      const voiceSummary = `ASR ${asrCfg.enabled === true ? "开" : "关"} · TTS ${ttsCfg.enabled === true ? "开" : "关"}`;
      const stickersCfg = w.stickers || {};
      const stickersSummary = `语义选图 ${stickersCfg.semantic !== false ? "开" : "关"} · 自动收藏 ${stickersCfg.autoCollect === true ? "开" : "关"}`;
      const helperSummary = `小助手 ${actualOn ? (ov ? helperValue : "读不到") : "已关闭"}${actualOn && lc ? ` · 最近 ${WECHAT_CHANNEL_LABELS[lc.channel] || lc.channel || "未知"}` : ""}`;
      // 操作结果进消息台（notify options）；这里只保留文案供内联详情/诊断折叠读取。
      const helperMsgErrText = helperMsg && !helperMsg.ok
        ? `${helperMsg.code ? wechatErrText(helperMsg.code, "操作没成功，请稍后重试；仍然失败可以重启小助手") : (helperMsg.error || "操作没成功")}${helperMsg.hint ? `（下一步：${helperMsg.hint}）` : ""}`
        : "";
      const autoRun = ov?.momentsAuto || null;
      const autoRunText = autoRun
        ? `最近自动评估：${wcTime(autoRun.at)} · 评估 ${Number(autoRun.evaluated) || 0} 条 · 动作 ${Number(autoRun.acted) || 0} 次${autoRun.skipped ? ` · ${WECHAT_AUTO_SKIP_LABELS[autoRun.skipped] || autoRun.skipped}` : ""}`
        : "最近自动评估：还没有记录（自动三项默认关）";

      // 朋友圈快照预览的每一行：只展示脱敏字段（authorName/text/时间/赞评/媒体数）。
      const momentRows = (momentsData && Array.isArray(momentsData.moments) ? momentsData.moments : []).slice(0, 30).map((m) => {
        const comments = (Array.isArray(m.comments) ? m.comments : []).slice(0, 4);
        const actions = h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", flexWrap: "wrap", marginTop: "var(--qbw-space-1)" } },
          gateLike
            ? h(Btn, {
                kind: "qbw-btn2", onClick: () => void likeMoment(m), disabled: !!momentAct || m.likedByMe === true,
                title: m.likedByMe === true ? "这条已经赞过了" : "以 ta 的小号给这条动态点赞（受每日上限约束）",
              }, momentAct === "like" ? "点赞中…" : (m.likedByMe === true ? "已赞" : "点赞"))
            : null,
          gateComment
            ? h("input", {
                className: "qbw-input", style: { flex: "1 1 180px", minWidth: 0 }, placeholder: "写一句评论…",
                "aria-label": "评论内容", value: commentDrafts[m.momentId] || "",
                onChange: (e) => setCommentDrafts((prev) => ({ ...prev, [m.momentId]: e.target.value })),
              })
            : null,
          gateComment
            ? h(Btn, { kind: "qbw-btn2", onClick: () => void commentMoment(m), disabled: !!momentAct, title: "以 ta 的小号评论这条动态（受每日上限约束）" }, momentAct === "comment" ? "发送中…" : "评论")
            : null);
        return h("div", { key: m.momentId, className: "qbw-item", style: { alignItems: "stretch", flexDirection: "column", gap: "var(--qbw-space-1)" } },
          h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "baseline", flexWrap: "wrap" } },
            h("b", { style: { overflowWrap: "anywhere" } }, m.authorName || "（名字没上报）"),
            h("span", { className: "qbw-hint" }, wcTime(m.timestamp)),
            m.likedByMe === true ? h("span", { className: "qbw-badge ok" }, "已赞") : null,
            h("span", { className: "qbw-hint" }, `赞 ${Number(m.likeCount) || 0} · 评论 ${(m.comments || []).length}`),
            (m.media || []).length ? h("span", { className: "qbw-hint" }, `图/媒体 ${m.media.length}`) : null),
          m.text ? h("div", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.55 } }, m.text) : null,
          ...comments.map((c) => h("div", { key: c.commentId || `${m.momentId}-${c.timestamp}`, className: "qbw-hint", style: { overflowWrap: "anywhere" } },
            `${c.authorName || "某人"}：${c.text || ""}`)),
          (gateLike || gateComment) ? actions : h("div", { className: "qbw-hint" }, "手动点赞/评论的开关没开（或读取没开），这里不显示操作。"));
      });

      return h("div", { className: "qbw-wechat-page", "data-wechat-page": "1" },
        // ① 统一平台头部：平台身份 + 唯一一个可编辑子系统开关 + 本页「刷新状态」
        //    （refreshAll 只重读 /wechat/overview 等本页数据，不覆盖全局草稿；保存/撤销只在底部消息台）
        h(PlatformHeader, { platform: "wechat", cfg, set, overview, busy, refreshing: ovLoading, onRefresh: refreshAll, refreshLabel: "刷新状态" }),
        // ② 与 QQ / B站 同骨的三张状态卡（小助手 / 账号 / 桥接与收发）：
        //    关闭 = 三卡中性「已关闭」，不显示小助手/桥接错误；启用且真实失败或状态读不到 → 错误归位到对应卡内（原因/下一步/重试）。
        h(PlatformStatusGrid, { platform: "wechat", label: "微信状态卡" },
          h(StatusCard, {
            title: "小助手", value: helperValue, sub: helperSub, tone: helperTone, error: helperTone === "bad",
            actions: [
              h(Btn, { kind: "qbw-btn2", onClick: () => void callHelper("start"), disabled: !!helperBusy || !!busy || !actualOn || helperOn, title: !actualOn ? "先打开微信开关并保存" : (helperOn ? "小助手已经在运行" : "按当前配置启动/探活小助手（需要微信子系统开着并绑定小号）") }, helperBusy === "start" ? "启动中…" : "启动"),
              h(Btn, { kind: "qbw-btn2", onClick: () => void callHelper("restart"), disabled: !!helperBusy || !!busy || !actualOn, title: actualOn ? "终止受管的小助手进程并立刻重新拉起（清掉退避/重启计数）" : "先打开微信开关并保存" }, helperBusy === "restart" ? "重启中…" : "重启"),
              h(Btn, { kind: "qbw-btn2", onClick: () => void callHelper("stop"), disabled: !!helperBusy || !!busy || !actualOn || (!helperChild && !helperOn), title: !actualOn ? "先打开微信开关并保存" : "停止小助手；不会自动重启，直到再点启动" }, helperBusy === "stop" ? "停止中…" : "停止"),
            ],
          }, helperError ? h(ErrorBar, { message: helperError.message, hint: helperError.hint, onRetry: () => void loadOverview(), retryText: "重试" }) : null),
          h(StatusCard, {
            title: "账号", value: accountValue, sub: accountSub, tone: accountTone,
          }),
          h(StatusCard, {
            title: "桥接与收发", value: channelValue, sub: channelSub, tone: channelTone, error: channelTone === "bad",
          }, channelError || null)),
        actualOn && ov
          ? h("div", { className: "qbw-hint qbw-wechat-statusline", "data-wechat-status-line": "1", style: { marginTop: "var(--qbw-space-1)", overflowWrap: "anywhere" } },
              [
                ft ? `最近 ${Number(ft.sends) || 0} 次发送里有 ${Number(ft.count) || 0} 次碰了前台${ft.last === true ? "（最近一次碰了）" : ""}` : "还没有发送统计",
                lc ? `最近一次：${wcTime(lc.at || lc.ts)} · ${lc.ok === false ? `失败：${wechatErrText(lc.code, "发送没成功")}` : "成功"}${Number.isFinite(Number(lc.sent)) && Number(lc.sent) > 0 ? ` · 发出 ${Number(lc.sent)} 条` : ""}` : "",
                rt?.lastPollAt ? `最后轮询 ${wcTime(rt.lastPollAt)}` : "",
                ov.updatedAt ? `状态更新 ${wcTime(ov.updatedAt)}` : "",
              ].filter(Boolean).join(" · "))
          : null,
        // 操作结果（成功/失败）只走消息台 notify options（带 code/原因/下一步/来源）；这里不再额外顶一条大红 error。
        // ③ 风险告知：常显（与开关状态无关）
        h("div", { className: "qbw-warnbox", style: { margin: "var(--qbw-space-3) 0" }, "data-wechat-risk": "1" },
          "⚠️ 个人微信自动化不是官方能力：只让 ta 用自己的微信小号，可能被微信限制或封号，风险由主人自担。",
          h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, "程序不负责扫码登录，也不接受用主人主号代替；请主人先在电脑版微信 4.2.0.53 登录好 ta 的小号（只支持这个版本）。")),

        // ④ 三名单：统一 RoleListCard 皮肤（管理员紫 / 白名单绿 / 黑名单红），真实编辑 w.admin / w.allow / w.deny
        h("div", { className: "qbw-rw-section-title" }, "三名单 · 谁能用微信找 ta",
          h(HoverHint, { label: "三名单说明", text: "黑名单最先生效（命中的用户/会话不读不回，管理员也不例外）；管理员私聊始终放行，不受私聊白名单限制，但管理员身份不能代替群白名单。改完点底部「保存」。" })),
        h("div", { className: "qbw-hint" }, "黑名单优先；管理员私聊始终放行；群以群白名单为准。"),
        h(CardGrid, { cols: 3, id: "wechat-lists" },
          h(RoleListCard, {
            platform: "wechat", role: "admin", title: "管理员（主人）",
            summary: `${adminList.length} 个`,
            lead: "主人 wxid：管理员私聊始终放行，不受私聊白名单限制；但管理员身份不能代替群白名单。",
            footer: h("span", { className: "qbw-hint" }, "管理员私聊始终允许；黑名单仍优先。"),
          },
            h("div", { className: "qbw-admin-field", style: { minWidth: 0 } },
              h("span", null, "管理员 wxid"),
              h(WechatIdListEditor, {
                value: adminList, labelledBy: "微信管理员", placeholder: "<已脱敏>（可多个，逗号/换行分隔）",
                emptyHint: "还没有管理员：先把主人的 wxid 填在这里",
                onChange: (list) => wset(["admin"], list),
              }))),
          h(RoleListCard, {
            platform: "wechat", role: "allow", title: "白名单",
            summary: `私聊 ${allowPrivate.length} · 群 ${allowGroups.length}`,
            lead: "微信白名单：私聊好友 / 群。名单外的私聊不读、不唤醒、不回复；群以群白名单为准。",
            footer: h("span", { className: "qbw-hint" }, "群是白名单单位；每个群回不回、主动开话题在下面「逐群策略」里定。"),
          },
            h("div", { className: "qbw-admin-field", style: { minWidth: 0 } },
              h("span", null, "白名单 · 私聊好友"),
              h(WechatIdListEditor, {
                value: allowPrivate, labelledBy: "微信私聊白名单", placeholder: "好友 wxid，逗号/换行分隔",
                emptyHint: "还没有好友：名单外的私聊不读、不唤醒、不回复",
                onChange: (list) => wset(["allow", "private"], list),
              })),
            h("div", { className: "qbw-admin-field", style: { minWidth: 0, marginTop: "var(--qbw-space-2)" } },
              h("span", null, "白名单 · 群"),
              h(WechatIdListEditor, {
                value: allowGroups, labelledBy: "微信群白名单", placeholder: "群 id，例如 10001@chatroom",
                emptyHint: "还没有群：不在任何群开口（管理员身份也不能绕过群白名单）",
                onChange: (list) => wset(["allow", "groups"], list),
              }))),
          h(RoleListCard, {
            platform: "wechat", role: "deny", title: "黑名单 · 用户",
            summary: `${denyUsers.length} 个`,
            lead: "黑名单 · 用户：命中的人/会话不读不回、不入历史；黑名单优先于管理员和白名单。",
            footer: h("span", { className: "qbw-hint" }, "黑名单优先；管理员私聊始终放行；群以群白名单为准。"),
          },
            h("div", { className: "qbw-admin-field", style: { minWidth: 0 } },
              h("span", null, "拉黑的用户 / 会话"),
              h(WechatIdListEditor, {
                value: denyUsers, labelledBy: "微信黑名单", placeholder: "要拉黑的 wxid 或会话 id，逗号/换行分隔",
                emptyHint: "还没有拉黑：白名单里的人都能触发",
                onChange: (list) => wset(["deny", "users"], list),
              })))),

        // ⑤ 常用设置 2 列默认展开：逐群策略 / 发送与通道 / 统一发送节奏 / 模型 / 朋友圈 / 语音 / 表情 / 提示词入口
        h(CardGrid, { cols: 2, id: "wechat-settings" },
          h(ChatPolicyCard, { platform: "wechat", toast }),

          h(InfoCard, { id: "wechat-send", title: "发送与通道", summary: sendSummary },
            h("div", { className: "qbw-warnbox" }, "⚠️ 真实适配层目前只能走 UIA，发送会碰前台；「后台优先」还没有已验证的后台通道，别把它当成不会抢前台。"),
            h(Row, { label: "后台优先", hint: "默认开；当前真实适配层走 UIA 并会碰前台（如实记在最近通道里）" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "后台优先", checked: sendCfg.backgroundFirst !== false, onChange: (e) => wset(["send", "backgroundFirst"], e.target.checked) })),
            h(Row, { label: "分条发送", hint: "默认开：长回复拆成几条短消息；关掉则整段一条（仍受限频约束）" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "分条发送", checked: sendCfg.splitReplies !== false, onChange: (e) => wset(["send", "splitReplies"], e.target.checked) })),
            h(Row, { label: "最多几条气泡", hint: "1–10，默认 4；超过会报错，不截断、不丢字" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 10, step: 1, value: sendCfg.maxBubbles ?? 4, onChange: (e) => wset(["send", "maxBubbles"], e.target.value === "" ? undefined : Number(e.target.value)) })),
            h(Row, { label: "每条最多多少字", hint: "1–2000，默认 180；按字符算，显式气泡超长会报错" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 2000, step: 1, value: sendCfg.maxCharsPerBubble ?? 180, onChange: (e) => wset(["send", "maxCharsPerBubble"], e.target.value === "" ? undefined : Number(e.target.value)) })),
            h(Row, { label: "每个会话每分钟最多发", hint: "1–600，默认 6；只算实际派发的发送尝试" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 600, step: 1, value: sendCfg.perChatPerMinute ?? 6, onChange: (e) => wset(["send", "perChatPerMinute"], e.target.value === "" ? undefined : Number(e.target.value)) })),
            h(Row, { label: "全局每分钟最多发", hint: "1–1000，默认 20；所有微信会话共用" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 1000, step: 1, value: sendCfg.globalPerMinute ?? 20, onChange: (e) => wset(["send", "globalPerMinute"], e.target.value === "" ? undefined : Number(e.target.value)) }))),

          h(ChatPacingCard, { cfg, set }),

          h(InfoCard, { id: "wechat-model", title: "模型与强度", summary: modelSummary },
            h(ModelSettingsCard, { cfg, set, busy, toast, reload, subsystem: "wechat", label: "微信" })),

          h(InfoCard, { id: "wechat-moments", title: "朋友圈", summary: momentsSummary,
            help: "朋友圈只读快照，不写聊天记忆。手动点赞默认开、评论默认开，每日上限 20/10 次；手动发布默认关，必须同时打开「允许手动发朋友圈」和「发布朋友圈总闸」才可发（每日 3 次）。自动点赞/评论/发朋友圈默认全关，开启需主人明确同意，受每日上限（3/2/1）、去重、审计约束；自动发布还受发布总闸约束。真实适配层若不支持某个朋友圈动作会返回 FEATURE_DISABLED，页面会如实报错、不假装成功。",
          },
            h("div", { className: "qbw-hint" }, "自动点赞/评论/发朋友圈默认全关；自动发还受「发布朋友圈总闸」约束。"),
            h(Row, { label: "读取朋友圈", hint: "默认开；关掉后快照预览和所有手动动作都不读、不执行" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "读取朋友圈", checked: momentsCfg.read !== false, onChange: (e) => wset(["moments", "read"], e.target.checked) })),
            h(Row, { label: "允许手动点赞", hint: "默认开；关掉后手动点赞被拒；每日 20 次上限" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "允许手动点赞", checked: momentsCfg.manualLike !== false, onChange: (e) => wset(["moments", "manualLike"], e.target.checked) })),
            h(Row, { label: "允许手动评论", hint: "默认开；关掉后手动评论被拒；每日 10 次上限" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "允许手动评论", checked: momentsCfg.manualComment !== false, onChange: (e) => wset(["moments", "manualComment"], e.target.checked) })),
            h(Row, { label: "允许手动发朋友圈", hint: "默认关；必须和「发布朋友圈总闸」同时开才可发（两个都要开）" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "允许手动发朋友圈", checked: momentsCfg.manualPublish === true, onChange: (e) => wset(["moments", "manualPublish"], e.target.checked) })),
            h(Row, { label: "发布朋友圈总闸", hint: "默认关；手动发布需两开，自动发布也受它约束；公开动作请谨慎" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "发布朋友圈总闸", checked: momentsCfg.publish?.enabled === true, onChange: (e) => wset(["moments", "publish", "enabled"], e.target.checked) })),
            h(Row, { label: "自动点赞", hint: "默认关；需要主人明确开启；每日上限、去重、审计；失败不重试" },
              h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
                h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "自动点赞", checked: momentsCfg.autoLike?.enabled === true, onChange: (e) => wset(["moments", "autoLike", "enabled"], e.target.checked) }),
                h("span", { className: "qbw-hint" }, "每天最多"),
                h("input", { className: "qbw-input", type: "number", min: 0, max: 100, step: 1, "aria-label": "自动点赞每日上限", style: { width: "76px" }, value: momentsCfg.autoLike?.maxPerDay ?? 3, onChange: (e) => wset(["moments", "autoLike", "maxPerDay"], e.target.value === "" ? undefined : Number(e.target.value)) }),
                h("span", { className: "qbw-hint" }, `次${momentsStatus ? `（今日已用 ${Number(momentsStatus.auto?.like?.usedToday) || 0}）` : ""}`))),
            h(Row, { label: "自动评论", hint: "默认关；每日上限、去重、审计；当前适配层不支持时不会假装完成" },
              h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
                h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "自动评论", checked: momentsCfg.autoComment?.enabled === true, onChange: (e) => wset(["moments", "autoComment", "enabled"], e.target.checked) }),
                h("span", { className: "qbw-hint" }, "每天最多"),
                h("input", { className: "qbw-input", type: "number", min: 0, max: 100, step: 1, "aria-label": "自动评论每日上限", style: { width: "76px" }, value: momentsCfg.autoComment?.maxPerDay ?? 2, onChange: (e) => wset(["moments", "autoComment", "maxPerDay"], e.target.value === "" ? undefined : Number(e.target.value)) }),
                h("span", { className: "qbw-hint" }, `次${momentsStatus ? `（今日已用 ${Number(momentsStatus.auto?.comment?.usedToday) || 0}）` : ""}`))),
            h(Row, { label: "自动发朋友圈", hint: "默认关；还受发布总闸约束；当前适配层不支持时不会假装完成" },
              h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
                h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "自动发朋友圈", checked: momentsCfg.autoPublish?.enabled === true, onChange: (e) => wset(["moments", "autoPublish", "enabled"], e.target.checked) }),
                h("span", { className: "qbw-hint" }, "每天最多"),
                h("input", { className: "qbw-input", type: "number", min: 0, max: 100, step: 1, "aria-label": "自动发朋友圈每日上限", style: { width: "76px" }, value: momentsCfg.autoPublish?.maxPerDay ?? 1, onChange: (e) => wset(["moments", "autoPublish", "maxPerDay"], e.target.value === "" ? undefined : Number(e.target.value)) }),
                h("span", { className: "qbw-hint" }, `次${momentsStatus ? `（今日已用 ${Number(momentsStatus.auto?.publish?.usedToday) || 0}）` : ""}`))),
            h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)", overflowWrap: "anywhere" } }, autoRunText),

            // 快照预览（脱敏字段）
            h("div", { style: { marginTop: "var(--qbw-space-3)", borderTop: "1px solid var(--qbw-line-soft)", paddingTop: "var(--qbw-space-3)" } },
              h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
                h("b", null, "快照预览"),
                h("span", { className: "qbw-badge" }, momentsData ? `共 ${Number(momentsData.count) || 0} 条` : "未读到"),
                momentsData?.snapshot?.updatedAt ? h("span", { className: "qbw-hint" }, `快照时间 ${wcTime(momentsData.snapshot.updatedAt)}`) : null,
                h("span", { style: { flex: "1 1 auto" } }),
                h(Btn, {
                  kind: "qbw-btn2", onClick: () => void loadMoments(true), disabled: !!momentsBusy || !!busy || !actualOn,
                  title: actualOn ? "经小助手重新读取朋友圈快照（受「读取朋友圈」开关约束）" : "先打开微信开关并保存",
                }, momentsBusy === "refresh" ? "读取中…" : "立即读取")),
              actualOn && momentsData && momentsData.snapshot?.stale === true
                ? h("div", { className: "qbw-warnbox", style: { marginTop: "var(--qbw-space-1)" } }, "快照超过 30 分钟没更新；点「立即读取」拉一次最新的。")
                : null,
              !actualOn
                ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, "微信子系统关着：朋友圈快照暂不读取，也不会因小助手/桥接没跑报错；打开上方开关并保存后再读取。")
                : momentsErr
                ? (momentsErr.code === "WECHAT_MOMENTS_READ_DISABLED"
                    ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, "朋友圈读取关着（wechat.moments.read）：打开并保存后这里才会读快照。")
                    : momentsErr.code === "WECHAT_BRIDGE_DOWN"
                      ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, "桥接没在跑，朋友圈快照读不到；桥接起来后点「立即读取」。")
                      : h(ErrorBar, {
                          message: `朋友圈快照读不到：${momentsErr.code ? momentsErr.code + " · " : ""}${momentsErr.error}`,
                          hint: momentsErr.hint || "稍后重试；不会编造朋友圈内容",
                          onRetry: () => void loadMoments(true), retryText: "立即读取",
                        }))
                : null,
              actualOn && momentsBusy === "load" && !momentsData ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, "正在读取朋友圈快照…") : null,
              actualOn && momentsData && (Number(momentsData.count) || 0) === 0
                ? h(EmptyState, { title: "还没有朋友圈快照", when: "点「立即读取」从微信抓一次最新动态；只读快照，不进聊天记忆。", action: h(Btn, { kind: "qbw-btn2", onClick: () => void loadMoments(true), disabled: !!momentsBusy || !!busy || !actualOn }, "立即读取") })
                : null,
              actualOn && momentsData && (Number(momentsData.count) || 0) > 0 ? h(ScrollBox, { maxHeight: 360, count: momentsData.count, unit: "条", label: "只读快照 · 作者 id 已剥离" }, momentRows) : null,
              // 朋友圈操作的成功/失败只进消息台（notify options 带 code/hint）；这里不再内联第二份错误。
              actualOn && ov && gatePublish
                ? h("div", { style: { marginTop: "var(--qbw-space-3)", borderTop: "1px solid var(--qbw-line-soft)", paddingTop: "var(--qbw-space-3)" } },
                    h("div", { className: "qbw-label" }, "发一条朋友圈（纯文字）"),
                    h("textarea", {
                      className: "qbw-textarea wide", rows: 3, placeholder: "写点想公开说的话…（只支持纯文字，带图发布暂不提供）",
                      "aria-label": "朋友圈正文", value: publishText, onChange: (e) => setPublishText(e.target.value),
                    }),
                    h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-1)" } },
                      h(Btn, { onClick: () => void publishMoment(), disabled: !!momentAct || !!busy, title: "公开发布；会先弹确认框" }, momentAct === "publish" ? "发布中…" : "发布朋友圈"),
                      h("span", { className: "qbw-hint" }, "公开动作：两个发布开关都开着才会出现；点了还会再确认一次。")))
                : (!actualOn ? null : (ov ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "手动发布默认关：要同时打开「允许手动发朋友圈」和「发布朋友圈总闸」并保存。") : null))
            )),

          h(InfoCard, { id: "wechat-voice", title: "语音", summary: voiceSummary,
            help: "ASR（把收到的语音转成文字）和 TTS（用语音回复）默认都关。没开、没配好或缺密钥时会被明确拒绝，不会猜内容、不会假装发出。密钥只填引用名（环境变量/DSH 凭据里的名字），明文不进配置。真实微信语音是 .silk，转写取决于当前小助手/供应商能力，不支持时会明确拒绝。",
          },
            h("div", { className: "qbw-hint" }, "默认都关；没开或没配好会被明确拒绝；密钥只填引用名。"),
            h(Row, { label: "语音转文字（ASR）", hint: "默认关；打开还要选供应商、填模型和密钥引用名，缺一项就拒绝" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "语音转文字（ASR）", checked: asrCfg.enabled === true, onChange: (e) => wset(["voice", "asr", "enabled"], e.target.checked) })),
            ov?.voice?.asr ? h("div", { className: "qbw-hint", style: { marginTop: "calc(-1 * var(--qbw-space-1))" } }, `ASR 配置状态：${ov.voice.asr.configured ? "已配齐" : "还没配齐"}${ov.voice.asr.enabled ? " · 已启用" : " · 未启用"}`) : null,
            h(Row, { label: "ASR 供应商", hint: "openai 或 dashscope；留空就不启用（缺供应商标记为未配好）" },
              h("select", { className: "qbw-select", "aria-label": "ASR 供应商", value: asrCfg.provider || "", onChange: (e) => wset(["voice", "asr", "provider"], e.target.value) },
                h("option", { value: "" }, "未选（不启用）"),
                h("option", { value: "openai" }, "openai"),
                h("option", { value: "dashscope" }, "dashscope"))),
            h(Row, { label: "ASR 模型", hint: "例如 qwen3-asr-flash；留空用供应商默认" },
              h("input", { className: "qbw-input", "aria-label": "ASR 模型", value: asrCfg.model || "", placeholder: "例如 qwen3-asr-flash", onChange: (e) => wset(["voice", "asr", "model"], e.target.value) })),
            h(Row, { label: "ASR 密钥引用名", hint: "只填引用名（环境变量/DSH 凭据里的名字），不填密钥明文" },
              h("input", { className: "qbw-input", "aria-label": "ASR 密钥引用名", value: asrCfg.keyRef || "", placeholder: "环境变量名 / 凭据引用名", onChange: (e) => wset(["voice", "asr", "keyRef"], e.target.value) })),
            h(Row, { label: "语音回复（TTS）", hint: "默认关；打开还要配好供应商/音色；缺一项就拒绝" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "语音回复（TTS）", checked: ttsCfg.enabled === true, onChange: (e) => wset(["voice", "tts", "enabled"], e.target.checked) })),
            ov?.voice?.tts ? h("div", { className: "qbw-hint", style: { marginTop: "calc(-1 * var(--qbw-space-1))" } }, `TTS 配置状态：${ov.voice.tts.configured ? "已配齐" : "还没配齐"}${ov.voice.tts.enabled ? " · 已启用" : " · 未启用"}`) : null,
            h(Row, { label: "TTS 供应商", hint: "留空或 voxd/local = 复用本机语音包；openai/dashscope = 云端语音合成" },
              h("select", { className: "qbw-select", "aria-label": "TTS 供应商", value: ttsCfg.provider || "", onChange: (e) => wset(["voice", "tts", "provider"], e.target.value) },
                h("option", { value: "" }, "未选（默认本机）"),
                h("option", { value: "voxd" }, "voxd 本机"),
                h("option", { value: "local" }, "local 本机"),
                h("option", { value: "openai" }, "openai"),
                h("option", { value: "dashscope" }, "dashscope"))),
            h(Row, { label: "TTS 模型", hint: "留空用供应商默认" },
              h("input", { className: "qbw-input", "aria-label": "TTS 模型", value: ttsCfg.model || "", onChange: (e) => wset(["voice", "tts", "model"], e.target.value) })),
            h(Row, { label: "TTS 音色", hint: "留空用默认音色" },
              h("input", { className: "qbw-input", "aria-label": "TTS 音色", value: ttsCfg.voice || "", onChange: (e) => wset(["voice", "tts", "voice"], e.target.value) })),
            h(Row, { label: "TTS 密钥引用名", hint: "只填引用名，不填密钥明文；本机 voxd/local 不需要" },
              h("input", { className: "qbw-input", "aria-label": "TTS 密钥引用名", value: ttsCfg.keyRef || "", placeholder: "环境变量名 / 凭据引用名", onChange: (e) => wset(["voice", "tts", "keyRef"], e.target.value) }))),

          h(InfoCard, { id: "wechat-stickers", title: "表情包", summary: stickersSummary,
            help: "表情语义选图默认开（按意思找表情，关掉后按关键词）；自动收藏收到的表情默认关，手动收藏工具不受它影响。表情发送能力取决于当前小助手适配层，未启用时会明确报 FEATURE_DISABLED。",
          },
            h(Row, { label: "语义选图", hint: "默认开；关掉后按关键词找表情" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "表情语义选图", checked: stickersCfg.semantic !== false, onChange: (e) => wset(["stickers", "semantic"], e.target.checked) })),
            h(Row, { label: "自动收藏收到的表情", hint: "默认关；打开后 ta 可以把收到的表情收进表情库；手动收藏不受它影响" },
              h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "自动收藏收到的表情", checked: stickersCfg.autoCollect === true, onChange: (e) => wset(["stickers", "autoCollect"], e.target.checked) }))),

          h(InfoCard, { id: "wechat-prompt", title: "提示词模块", summary: "去「角色卡 → 提示词注入」选「微信」面编辑",
            actions: h(Btn, { onClick: () => { if (typeof goTab === "function") goTab("characters"); } }, "去改微信提示词") },
            h("div", { className: "qbw-hint" }, "微信的提示词和场景都在「角色卡 → 提示词注入」里；平台页签选「微信」。这里不重复造编辑器。"))),

        // ⑥ 旧兼容设置（不再当主入口）：旧的全局群聊 requireAt/freeChat/names/aliases —— 逐群以「逐群策略」为准
        h(AdvancedFold, {
          id: "wechat-legacy-group", title: "群聊（旧兼容设置）", summary: `逐群策略已移到上面的「逐群策略 · 微信群」；这里是旧全局配置：${groupSummary}`,
          help: "旧版全局群聊规则：没有逐群策略的群仍按这里的 requireAt/freeChat/names/aliases 回退；一旦给某个群保存了逐群策略，以逐群策略为准。建议优先用逐群策略。",
        },
          h("div", { className: "qbw-hint" }, "旧全局配置只为兼容：逐群模式/暗号/主动开话题请用上面的「逐群策略 · 微信群」。"),
          h(Row, { label: "群里只回被点名", hint: "旧全局默认：被 @、叫到名字/别名或引用 ta 才醒；关掉后白名单群每条都醒" },
            h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "群里只回被点名", checked: groupCfg.requireAt !== false, onChange: (e) => wset(["group", "requireAt"], e.target.checked) })),
          h(Row, { label: "自由插话", hint: "旧全局默认关；打开后白名单群按概率+冷却+每分钟上限偶尔接话，陌生群永不插话" },
            h("input", { className: "qbw-switch", type: "checkbox", "aria-label": "自由插话", checked: freeCfg.enabled === true, onChange: (e) => wset(["group", "freeChat", "enabled"], e.target.checked) })),
          h(Row, { label: "自由插话概率（%）", hint: "0–100%；默认 6%（0.06）——每条群消息掷一次骰子，只有自由插话开着才生效" },
            h(PercentInput, { value: Number.isFinite(Number(freeCfg.chance)) ? Number(freeCfg.chance) : 0.06, onChange: (v) => wset(["group", "freeChat", "chance"], v) })),
          h(Row, { label: "自由插话冷却（秒）", hint: "同一群上次插话后至少隔多久；0–3600，默认 30" },
            h("input", { className: "qbw-input", type: "number", min: 0, max: 3600, step: 1, value: freeCfg.cooldownSec ?? 30, onChange: (e) => wset(["group", "freeChat", "cooldownSec"], e.target.value === "" ? undefined : Number(e.target.value)) })),
          h(Row, { label: "每群每分钟最多插话", hint: "1–600，默认 10；和冷却一起限制自由插话" },
            h("input", { className: "qbw-input", type: "number", min: 1, max: 600, step: 1, value: freeCfg.maxRepliesPerMinute ?? 10, onChange: (e) => wset(["group", "freeChat", "maxRepliesPerMinute"], e.target.value === "" ? undefined : Number(e.target.value)) })),
          h(Row, { label: "ta 的群昵称", hint: "旧全局文本兜底匹配：群里直接叫 ta 这些名字也算被点名；一行一个（也认逗号），最多 64 条" },
            h(WechatNamesEditor, { value: groupCfg.names, label: "ta 的群昵称", rows: 2, placeholder: "例如：小鲸\n鲸鲸", onChange: (list) => wset(["group", "names"], list) })),
          h(Row, { label: "别名", hint: "旧全局文本兜底匹配：群友可能叫 ta 的其它叫法；一行一个" },
            h(WechatNamesEditor, { value: groupCfg.aliases, label: "ta 的别名", rows: 2, placeholder: "例如：鲸宝\n小鱼", onChange: (list) => wset(["group", "aliases"], list) }))),

        // ⑦ 小助手与诊断（低频：默认折叠，v2 新键）
        h(AdvancedFold, {
          id: "wechat-helper", title: "小助手与诊断", summary: helperSummary,
          help: "小助手是独立的 Python 进程（wechat-helper/），由桥接用配置里的 Python 拉起并托管，只监听 127.0.0.1、每次启动随机令牌；令牌只在数据目录的运行态文件里，不进页面。诊断日志只给路径，不把日志正文读给页面。",
        },
          actualOn ? h("div", { className: "qbw-grid" },
            h("div", { className: "qbw-admin-field", style: { minWidth: 0 } },
              h("span", null, "小助手状态"),
              h("div", null, `状态：${ov ? helperValue : "读不到"}${helper?.childAlive === true ? "（进程在）" : ""}${helper?.restarts ? ` · 重启计数 ${helper.restarts}` : ""}`),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, `版本：微信 ${helper?.wechatVersion || "—"}（只支持 ${helper?.supportedVersion || "4.2.0.53"}）`),
              h("div", { className: "qbw-hint" }, `适配器：${helper ? (helper.simulated ? "模拟（测试用）" : helper.adapter === "vendor" ? "真实 vendor" : (helper.adapter || "未上报")) : "—"}`),
              h("div", { className: "qbw-hint" }, `最近探活：${helper?.lastProbeAt ? wcTime(helper.lastProbeAt) : "—"}`),
              h("div", { className: "qbw-hint", style: { overflowWrap: "anywhere" } }, `最近错误：${helper?.lastError ? `${helper.lastError}${helper.lastErrorCode ? `（${helper.lastErrorCode}）` : ""}` : "无"}`),
              (ovErr?.code || helperMsg?.code) ? h("div", { className: "qbw-hint", style: { overflowWrap: "anywhere" } },
                `页面最近一次操作的错误码：${[ovErr?.code, helperMsg?.code].filter(Boolean).join(" / ")}${helperMsg?.error ? `（${helperMsg.error}）` : ""}`) : null,
              h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)", flexWrap: "wrap" } },
                h(Btn, { onClick: () => void callHelper("start"), disabled: !!helperBusy || !!busy || helperOn, title: "启动/探活小助手" }, helperBusy === "start" ? "启动中…" : "启动小助手"),
                h(Btn, { kind: "qbw-btn2", onClick: () => void callHelper("restart"), disabled: !!helperBusy || !!busy, title: "终止受管子进程并立刻重新拉起" }, helperBusy === "restart" ? "重启中…" : "重启小助手"),
                h(Btn, { kind: "qbw-btn2", onClick: () => void callHelper("stop"), disabled: !!helperBusy || !!busy || (!helperChild && !helperOn), title: "停止小助手；不会自动重启" }, helperBusy === "stop" ? "停止中…" : "停止小助手"))),
            h("div", { className: "qbw-admin-field", style: { minWidth: 0 } },
              h("span", null, "最近发送与轮询"),
              h("div", null, lc ? `最近通道：${WECHAT_CHANNEL_LABELS[lc.channel] || lc.channel || "未知"} · ${lc.foregroundTouched === true ? "碰了前台" : "没碰前台"} · ${lc.ok === false ? "失败" : "成功"}${lc.code ? `（${lc.code}）` : ""}` : "最近通道：还没有记录"),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } }, `碰前台统计：最近 ${Number(ft?.sends) || 0} 次发送里有 ${Number(ft?.count) || 0} 次`),
              h("div", { className: "qbw-hint" }, `收发：会话 ${Number(rt?.sessions) || 0} · 未读 ${Number(rt?.unread) || 0} · 在途回合 ${Number(rt?.activeTurns) || 0} · 待唤醒 ${Number(rt?.pendingWakes) || 0}`),
              h("div", { className: "qbw-hint" }, `最后轮询：${rt?.lastPollAt ? wcTime(rt.lastPollAt) : "—"}${rt?.lastError ? ` · 错误 ${rt.lastError}（${rt.lastErrorCode || "—"}）` : ""}`),
              h("div", { className: "qbw-hint" }, `出站队列：${rt?.outbox ? `排队 ${Number(rt.outbox.pending) || 0} · 待重试 ${Number(rt.outbox.retryScheduled) || 0} · 失败 ${Number(rt.outbox.failed) || 0} · 未知 ${Number(rt.outbox.unknown) || 0}` : "还没有记录"}`),
              h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "日志路径（只给位置，不把正文读给页面）："),
              h("div", { className: "qbw-hint", style: { overflowWrap: "anywhere" } }, `小助手日志：${ov?.logs?.helperLog || "wechat/logs/helper.log"}`),
              h("div", { className: "qbw-hint", style: { overflowWrap: "anywhere" } }, `发送审计：${ov?.logs?.auditLog || "wechat/audit.jsonl"}`),
              h("div", { className: "qbw-hint" }, "两处都在数据根目录（data/）下；审计不含消息正文，日志不打令牌。")),
            h("div", { className: "qbw-admin-field", style: { minWidth: 0 } },
              h("span", null, "绑定与登录说明"),
              h("div", { className: "qbw-hint", style: { overflowWrap: "anywhere" } }, ov?.helper?.expectedAccountMasked ? `小助手绑定的小号：${ov.helper.expectedAccountMasked}（打码）` : "小助手绑定的小号：还没绑定（在角色资料里填 profile.wechat.account）"),
              h("div", { className: "qbw-hint" }, "主人在电脑版微信 4.2.0.53 登录 ta 的小号；程序不负责扫码，也不能改用主人主号。"),
              h("div", { className: "qbw-hint" }, "版本不符时小助手拒绝发送并明确报错（WECHAT_VERSION_UNSUPPORTED），不会偷偷兼容未知版本。"),
              h("div", { className: "qbw-hint" }, "状态含义：未运行=没在跑；启动中=进程在但还没就绪；已手动停止=主人点了停止；运行中=健康可用。"))
          ) : h("div", { className: "qbw-hint", "data-wechat-diag-off": "1" }, "微信子系统关着：小助手与诊断的运行数据暂不读取，也不会显示残留错误；打开并保存后再看。")),
      );
    }
