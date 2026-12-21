/* ============================================================================
 * 10-bili —— B站 页（P77-S9 重排）：统一平台头部（平台身份 + 唯一可编辑 B站 子系统开关 + 刷新状态）；
 * 四张状态卡（B站登录 / B站 状态 / 登录核查 / 依赖体检）；三名单统一卡（管理员紫 / 私信回复白名单绿 / 全渠道忽略黑名单红，
 * 接 S8 bili.access 真编辑）；一排三卡（视频分享 / 作息窗口 / 待审核）；观看视频与观看历史；
 * 默认折叠的提示词模块与详细设置（互动总开关在详细设置第一项）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    // P59-R13：B站 账号唯一操控权的一行（页面只读；真正判定在宿主/桥接）。
    function BiliOwnerRow({ info = null, onOpenCharacters = null }) {
      const owner = info?.owner || null;
      const character = info?.character || null;
      let title = "B站 账号：读取中…";
      if (info) {
        if (info.ok === false) title = `B站 账号：${info.error || "归属不可用"}`;
        else if (info.source === "owner") title = `B站 账号归「${owner?.name || "?"}」管`;
        else title = `B站 账号还没设归属：暂由「${character?.name || "运行身份"}」管`;
      } else if (info === null) {
        title = "B站 账号：还没设归属（去角色卡设置）";
      }
      const detail = info?.ok === false
        ? (info?.hint || "")
        : (info?.source === "fallback" ? (info?.hint || "去角色卡设置归属") : "");
      return h("div", {
        className: "qbw-hint",
        "data-testid": "bili-owner-row",
        style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap", margin: "0 0 var(--qbw-space-2)" },
      },
        h("span", { "data-testid": "bili-owner-text", style: { minWidth: 0, overflowWrap: "anywhere" } },
          h("b", null, title),
          detail ? h("span", { style: { marginLeft: "var(--qbw-space-2)", opacity: 0.85 } }, detail) : null),
        h(Btn, { kind: "qbw-btn2", onClick: () => onOpenCharacters?.() }, "去角色卡设置"));
    }

    // P77-S9：B站 三名单接 S8 真功能（cfg.access.dmWhitelist / blacklist，经 setBiliPath 草稿 + 底部保存）。
    // 旧占位卡退役：白名单 = 私信回复白名单（只约束私信回复）；黑名单 = 全渠道忽略名单（本地闸门）。
    const BILI_MID_RE = /^[1-9]\d{0,19}$/;

    /** 黑名单里与主人/管理员 MID 冲突的项（后端保存校验是唯一真源；这里只做即时提示与高亮）。 */
    function biliAccessConflicts(blacklist, ownerMid, adminMid) {
      const privileged = new Set([String(ownerMid || "").trim(), String(adminMid || "").trim()].filter(Boolean));
      return [...new Set((Array.isArray(blacklist) ? blacklist : []).map((id) => String(id).trim()).filter((id) => privileged.has(id)))];
    }

    function biliPrivilegedLabel(id, ownerMid, adminMid) {
      const isOwner = Boolean(ownerMid) && id === ownerMid;
      const isAdmin = Boolean(adminMid) && id === adminMid;
      if (isOwner && isAdmin) return "主人 / 管理员";
      return isOwner ? "主人" : (isAdmin ? "管理员" : "");
    }

    function BiliDmWhitelistCard({ value, onChange, ownerMid = "", adminMid = "" }) {
      const list = (Array.isArray(value) ? value : []).map(String);
      const owner = String(ownerMid || "").trim();
      const admin = String(adminMid || "").trim();
      const privileged = [...new Set([owner, admin].filter(Boolean))];
      const valid = list.filter((id) => BILI_MID_RE.test(id)).length;
      return h(RoleListCard, {
        platform: "bili", role: "allow", title: "私信回复白名单",
        summary: `${list.length} 个 MID`,
        lead: "B站 私信回复白名单：只约束私信回复。留空 = 只有主人/管理员能收到私信回复；填了只放行名单成员和主人/管理员。",
        footer: [
          h("div", { key: "scope" }, "白名单只约束是否回复这个账号的私信，不影响评论、@、点赞等其它互动。"),
          h("div", { key: "local" }, "本地名单，不会修改 B站 站内设置；管理员/主人始终可用，不需要写进这里。"),
        ],
      },
        h("div", { className: "qbw-rl-field" },
          h("span", { className: "qbw-rl-label" }, "数字 MID（逗号 / 换行分隔）"),
          h(TokenListEditor, {
            value: list, onChange, multiline: true, rows: 2, inputMode: "numeric",
            ariaLabel: "B站 私信回复白名单 MID",
            placeholder: "例如 20002, 20003（每行一个或逗号分隔）",
            emptyHint: "还没有白名单：留空 = 只有主人/管理员能收到私信回复",
            validate: (id) => (BILI_MID_RE.test(id) ? "" : "格式不合规：MID 是 1–20 位数字、不能以 0 开头；保存时后端会丢弃并提示"),
            tagFor: (id) => (privileged.includes(id) ? biliPrivilegedLabel(id, owner, admin) : ""),
            rootAttrs: { "data-bili-access": "dmWhitelist" },
          })),
        h("div", { className: "qbw-hint qbw-rl-meta", "data-bili-access-count": "dmWhitelist" },
          `当前 ${list.length} 个${list.length !== valid ? `，其中 ${list.length - valid} 个格式不合规（保存时后端会丢弃并提示）` : ""}。`),
        privileged.length
          ? h("div", { className: "qbw-hint qbw-rl-meta", "data-bili-privileged": "1" }, "始终可用（始终能收到私信回复）：",
              privileged.map((id) => h("span", { key: id, className: "qbw-chip on", "data-bili-privileged-mid": id }, biliPrivilegedLabel(id, owner, admin) + " " + id)))
          : h("div", { className: "qbw-hint qbw-rl-meta", "data-bili-privileged-empty": "1" }, "还没填主人/管理员 MID（在紫色管理员卡里填）；填好后会自动标出始终可用的账号。"));
    }

    function BiliBlacklistCard({ value, onChange, ownerMid = "", adminMid = "", saveError = null, onDismissSaveError, onRemoveConflicts }) {
      const list = (Array.isArray(value) ? value : []).map(String);
      const owner = String(ownerMid || "").trim();
      const admin = String(adminMid || "").trim();
      const privileged = [...new Set([owner, admin].filter(Boolean))];
      const localConflicts = biliAccessConflicts(list, owner, admin);
      const serverRejected = Boolean(saveError && saveError.code === "BILI_LIST_ADMIN_BLACKLISTED");
      const serverConflicts = serverRejected && Array.isArray(saveError.conflicts) ? saveError.conflicts.map(String) : [];
      const conflicts = [...new Set([...serverConflicts, ...localConflicts])];
      const showError = serverRejected || localConflicts.length > 0;
      const valid = list.filter((id) => BILI_MID_RE.test(id)).length;
      return h(RoleListCard, {
        platform: "bili", role: "deny", title: "黑名单",
        summary: `${list.length} 个 MID`,
        badgeTone: showError ? "bad" : undefined,
        lead: h("span", null, h("b", null, "全渠道忽略名单（黑名单）："), "命中后，GENZAI 在所有能识别账号 MID 的 B站入口/出口都不再处理该账号的内容或向其互动（本地闸门）；从加入起生效。"),
        footer: [
          h("div", { key: "effect" }, "不读、不记、不唤醒、不回复、不互动。本地闸门不会修改 B站 站内设置。"),
          h("div", { key: "order" }, "黑名单优先于白名单；管理员/主人始终可用，不能加入黑名单。"),
          h("div", { key: "history" }, "历史记录不会自动删除；名单只从加入起生效，旧聊天/旧记忆/旧队列不追溯清除。"),
        ],
      },
        showError ? h("div", { className: "qbw-rl-error", role: "alert", "data-bili-access-error": "1", "data-bili-access-code": "BILI_LIST_ADMIN_BLACKLISTED", "data-bili-access-source": serverRejected ? "server" : "draft" },
          h("b", null, serverRejected ? "保存被拒绝：不能把管理员/主人加入黑名单" : "不能把管理员/主人加入黑名单"),
          h("div", { className: "qbw-rl-error-conflicts" }, "冲突的 MID：", conflicts.map((id) => h("span", { key: id, className: "qbw-chip bad", "data-bili-access-conflict": id }, id))),
          h("div", { className: "qbw-hint" }, serverRejected
            ? (saveError.hint || "管理员/主人始终可用，不能加入黑名单。请从黑名单移除冲突的 MID 后再点底部「保存」；整次保存未写入任何配置。")
            : "管理员/主人始终可用，不能加入黑名单。请从黑名单移除冲突的 MID 后再保存。"),
          h("div", { className: "qbw-actions" },
            conflicts.length ? h(Btn, { kind: "qbw-btn2", "data-bili-access-fix": "1", onClick: () => { if (typeof onRemoveConflicts === "function") onRemoveConflicts(conflicts); } }, "从黑名单移除冲突 MID") : null,
            serverRejected && typeof onDismissSaveError === "function" ? h(Btn, { kind: "qbw-btn3", onClick: () => onDismissSaveError() }, "知道了") : null)) : null,
        h("div", { className: "qbw-rl-field" },
          h("span", { className: "qbw-rl-label" }, "数字 MID（逗号 / 换行分隔）"),
          h(TokenListEditor, {
            value: list,
            onChange: (next) => {
              onChange(next);
              // 已经按服务端 400 提示过、现在草稿里冲突项被删掉了 → 收起「保存被拒绝」提示（下一次保存会重新校验）。
              if (serverRejected && typeof onDismissSaveError === "function" && !serverConflicts.some((id) => next.includes(id))) onDismissSaveError();
            },
            multiline: true, rows: 2, inputMode: "numeric",
            ariaLabel: "B站 黑名单 MID",
            placeholder: "例如 40001, 40002（每行一个或逗号分隔）",
            emptyHint: "还没有拉黑任何人：所有账号按正常规则处理",
            validate: (id) => (BILI_MID_RE.test(id) ? "" : "格式不合规：MID 是 1–20 位数字、不能以 0 开头；保存时后端会丢弃并提示"),
            tagFor: (id) => (privileged.includes(id) ? "冲突：管理员/主人" : ""),
            rootAttrs: { "data-bili-access": "blacklist" },
          })),
        h("div", { className: "qbw-hint qbw-rl-meta", "data-bili-access-count": "blacklist" },
          `当前 ${list.length} 个${list.length !== valid ? `，其中 ${list.length - valid} 个格式不合规（保存时后端会丢弃并提示）` : ""}。`),
        privileged.length
          ? h("div", { className: "qbw-hint qbw-rl-meta", "data-bili-immutable": "1" }, "始终可用、不能拉黑：",
              privileged.map((id) => h("span", { key: id, className: "qbw-chip on" }, biliPrivilegedLabel(id, owner, admin) + " " + id)))
          : null,
        h("details", { className: "qbw-rl-details", "data-bili-access-boundary": "1" },
          h("summary", null, "边界说明（如实）"),
          h("ul", null,
            h("li", null, "直播间弹幕监听（danmaku-await）目前未实现，不会产生唤醒；恢复实现后须带发送者 uid 才能按名单过滤。"),
            h("li", null, "视频弹幕、字幕/画面内的提及，以及匿名聚合/榜单片段无法逐一确认账号，不在按账号忽略的承诺内；黑名单 UP 主的整条视频读取（debrief/video-content/字幕）会被拒绝。"),
            h("li", null, "正文里的 @昵称 入站无法可靠对应 MID；出站工具遇到无法解析的 @ 或目标 MID 缺失会直接拒绝（不靠昵称猜人）。"),
            h("li", null, "不会修改 B站 站内关注/拉黑/隐私设置；没有「关注用户」「转发他人动态」入口，不承诺不存在的功能。"))));
    }

    function AutomationCard({ data, onRefresh, busy }) {
      const u = data?.usage ?? {};
      const L = data?.limits ?? {};
      const mine = u.mine ?? {};
      const capText = (n) => (Number(n) > 0 ? n : "不限");
      const kindLine = (data?.dynamics?.kinds ?? []).map((k) => `${k.label}${k.postedAt ? "✓" : k.enabled ? "·" : "关"}`).join("  ");
      const kv = (label, value) => h("div", { className: "qbw-kv", key: label },
        h("span", null, label), h("span", null, value));
      return h("div", { className: "qbw-card" },
        h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)" } },
          h("h4", { style: { margin: 0 } }, "今天（只读）"),
          h(Btn, { kind: "qbw-btn2", onClick: onRefresh, disabled: !!busy }, "刷新")),
        data?.ok === false
          ? h("div", { className: "qbw-err" }, `自动化快照读取不到（重启 DSH 后 /bili/automation 才可用）：${data.error ?? ""}`)
          : data
            ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
            kv("普通评论", `${u.comment ?? 0} / ${capText(L.daily)}`),
            kv("回找我的人", `${u.reply ?? 0} / ${capText(L.replyDaily)}`),
            kv("主动搭话", `${u.ta ?? 0} / ${capText(L.taDaily)}`),
            kv("动态回复", `一类 ${mine.best ?? 0} · 二创 ${mine.game ?? 0} · 动漫 ${mine.anime ?? 0} · 游戏 ${mine.gaming ?? 0}（每类 ${capText(L.mineDaily)}）`),
            kv("分享型", `${data.share?.used ?? 0} / ${data.share?.daily ?? "?"}`),
            h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, `四类动态：${kindLine || "—"}`),
            h("div", { className: "qbw-hint" }, `下一类：${data.dynamics?.next ? `${data.dynamics.next.label} ${data.dynamics.next.slotText}` : "—"}`),
            h("div", { className: "qbw-hint" },
              `QQ 分享：${data.qqShare?.enabled ? `下一班 ${data.qqShare.nextText ?? "—"} → ${(data.qqShare.groupsEffective ?? []).length} 个群` : "已关"}`))
          : h("div", { className: "qbw-hint" }, "读取中…"));
    }

    // ── B站 → QQ 自动分享（写根 config.json 的 biliBridge，保存后需重启桥接）──
    // 2026-11-07：收成第二行的快捷卡；时间/群/形式仍在卡内折叠，避免整页都是表单。
    function QqShareSection({ qq, set, data, busy, setBusy, toast }) {
      const fields = QQ_BILI_SHARE_FIELDS;
      const share = data?.qqShare;
      const [shareMsg, setShareMsg] = useState("");
      const shareNow = async () => {
        const ok = await askConfirm({
          title: "立即分享一次？",
          message: "现在就让角色往白名单群分享一条 B站 视频；这会真的发到群里，并占用今天的一个分享名额。",
          confirmText: "立即分享",
          danger: true,
        });
        if (!ok) return;
        setBusy("share-now");
        setShareMsg("");
        try {
          // 先确认网关在线：SnowLuma 没起来时桥接仍会「投递成功」，但群里什么都收不到。
          const s = await api("/bridge");
          if (s?.status?.running && s.status.snowluma?.connected !== true) {
            throw new Error("SnowLuma 没连上（先启动 SnowLuma，再点这里）");
          }
          const r = await api("/bili/share-now", { method: "POST", body: { action: "share-now" } });
          if (!r.ok) throw new Error(r.error ?? r.why ?? "桥接返回失败");
          setShareMsg(`✓ 已投递：${r.card?.title ?? "一条视频"}（${r.sent ?? 0} 个群）`);
          toast(`已投递：${r.card?.title ?? "一条视频"}（${r.sent ?? 0} 个群）`, { level: "ok", source: "platform:bili:share" });
        } catch (e) {
          // 卡内保留错误文本；消息台同时给 error + 原因/下一步。（S9：notify options，不再用一闪而过的旧 toast 字符串）
          setShareMsg(`✗ ${e.message}`);
          toast("视频分享没成功", { level: "error", source: "platform:bili:share", detail: String(e.message || ""), hint: String(e.hint || "确认 SnowLuma 已连接、B站 已登录后再重试。") });
        } finally { setBusy(""); }
      };
      return h("div", { className: "qbw-card qbw-bili-mini" },
        h("div", { className: "qbw-qq-mini-head" },
          h("h4", null, "视频分享",
            h("span", { className: "qbw-badge " + (share?.enabled ? "ok" : "") }, share ? (share.enabled ? "开" : "关") : "—")),
          h(HoverHint, {
            label: "视频分享说明",
            text: "每天按时间点往白名单群发 B站 视频卡片 + 角色短评；也可以点「立即分享一次」验证。群、时间点、卡片形式都在下面的设置里；保存后重启 QQ 桥接生效。",
          })),
        h("div", { className: "qbw-hint" },
          share
            ? `下一班 ${share.nextText || "—"} · ${(share.groupsEffective ?? []).length} 个群 · 形式：${{ text: "文本链接", miniapp: "小程序卡片（已下架）", off: "不发" }[share.cardMode] ?? "文本链接"}`
            : "状态读取中…"),
        h("div", { className: "qbw-kv" }, h("span", null, "下一班"), h("span", null, share?.nextText || "—")),
        h("div", { className: "qbw-kv" }, h("span", null, "目标群"), h("span", null, `${(share?.groupsEffective ?? []).length} 个`)),
        h(Section, { title: "分享设置", note: "时间点 / 群 / 卡片形式", defaultOpen: false },
          fields.map((f) => {
            const pathKey = f.path.join(".");
            const value = getPath(qq, f.path);
            // P69-S4：miniapp 已下架、不再是可选项；存量旧值单独补一条显示项，避免下拉变空。
            const legacyMini = pathKey === "biliBridge.share.cardMode" && value === "miniapp"
              && !(f.options ?? []).some((opt) => (Array.isArray(opt) ? opt[0] : opt) === "miniapp");
            return h(Field, {
              key: pathKey,
              f: legacyMini
                ? {
                  ...f,
                  options: [...(f.options ?? []), ["miniapp", "小程序卡片（已下架，仅旧值）"]],
                  inlineHint: "已下架，建议改成文本链接",
                }
                : f,
              value,
              onChange: (v) => set(f.path, v),
            });
          }),
          h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "var(--qbw-space-2)", paddingTop: "0" } },
            h(Btn, { kind: "qbw-btn2", onClick: shareNow, disabled: !!busy }, busy === "share-now" ? "发送中…" : "立即分享一次"),
            h("span", { className: "qbw-hint" }, "会真的发到白名单群。"))),
        shareMsg ? h("div", { className: shareMsg.startsWith("✓") ? "qbw-ok" : "qbw-err", style: { marginTop: "var(--qbw-space-1)" } }, shareMsg) : null);
    }

    // ── 同类保护 · 运行状态卡（bilibili 页顶部）────────────────────────
    // 用户最关心「到底有没有真的点赞」：这里直接显示今天赞了几条、上次失败在哪个 code、
    // 以及风控冷却到什么时候。数据来自 /bili/fish-guard（当前角色的 fish-guard.json）。
    function FishGuardStatusCard({ busy, toast, compact = false }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [permBusy, setPermBusy] = useState(false);
      const [permMsg, setPermMsg] = useState("");
      const load = useCallback(async () => {
        try { setData(await api("/bili/fish-guard")); setErr(""); }
        catch (e) { setErr(e.message); }
      }, []);
      const fixPermission = async () => {
        setPermBusy(true); setPermMsg("");
        try {
          const r = await api("/bili/session-permission", { method: "POST", body: {} });
          setPermMsg(`${r.ok ? "✓" : "✗"} ${r.message ?? (r.ok ? "已处理" : "失败")}`);
        } catch (e) { setPermMsg(`✗ ${e.message}`); }
        finally { setPermBusy(false); }
      };
      useEffect(() => { load(); }, [load]);
      const fg = data?.fishGuard;
      const last = fg?.lastRun;
      const records = Array.isArray(fg?.records) ? fg.records : [];
      const likeHistory = Array.isArray(fg?.likeHistory) ? fg.likeHistory : [];
      const blockedUntil = fg?.likeBlockedUntil ? new Date(fg.likeBlockedUntil).getTime() : 0;
      const blockedMin = blockedUntil > Date.now() ? Math.ceil((blockedUntil - Date.now()) / 60000) : 0;
      const lastOk = last ? (last.failed.length === 0 && last.attempted > 0) : null;
      const lastSkipped = Boolean(last && last.attempted === 0);
      const badge = !data ? "" : blockedMin > 0 ? "warn" : last && last.failed.length ? "bad" : lastOk ? "ok" : "";
      const badgeText = blockedMin > 0 ? `风控冷却 ${blockedMin} 分钟` : lastSkipped ? "上次跳过（0 次请求）" : lastOk === false ? "上次失败" : lastOk ? "上次成功" : "还没跑过";
      const likeHistoryList = likeHistory.length
        ? h("div", { className: "qbw-list" },
            likeHistory.slice(0, compact ? 3 : 10).map((l, i) => h("div", { key: `${l.at}|${l.rpid}|${i}`, className: "qbw-item", style: { marginTop: "var(--qbw-space-1)" } },
              h("div", { className: "qbw-label" },
                h("span", { className: "qbw-badge ok" }, l.kind === "reply" ? "楼中楼" : "楼层"),
                h("b", null, l.uname ? `@${l.uname}` : "（旧记录，未存昵称）"),
                l.bvid ? h("a", { href: `https://www.bilibili.com/video/${l.bvid}`, target: "_blank", rel: "noreferrer" }, l.bvid) : null),
              h("div", { className: "qbw-hint" },
                l.message ? `「${String(l.message).slice(0, 80)}」` : "（没有评论正文）",
                l.legacy ? " · ⚠️ 旧版记录缺昵称" : ""),
              h("span", { className: "qbw-hint", style: { whiteSpace: "nowrap" } }, fmtTime(l.at)))))
        : h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
            "ta 成功点赞后，这里会显示给谁点的、哪条视频、评论内容；只演练不实际点赞时不会记录。");
      return h("div", { className: compact ? null : "qbw-card", style: compact ? null : { margin: "0 0 var(--qbw-space-2)" } },
        compact
          ? h("div", { className: "qbw-actions", style: { marginTop: 0, paddingTop: 0, borderTop: 0, justifyContent: "space-between" } },
            h("span", { className: "qbw-hint" },
              data ? `${badgeText} · 今天点赞 ${fg?.dailyLikes ?? 0}/${fg?.maxLikesPerDay ?? "?"} 条${blockedMin ? ` · 风控冷却 ${blockedMin} 分钟` : ""}` : "读取中…"),
            h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
              h(Btn, { kind: "qbw-btn2", onClick: fixPermission, disabled: !!busy || permBusy }, permBusy ? "修复中…" : "修复会话权限"),
              h(Btn, { kind: "qbw-btn2", onClick: load, disabled: !!busy }, "刷新")))
          : h("div", { style: { display: "flex", justifyContent: "space-between", gap: "var(--qbw-space-2)", alignItems: "flex-start", flexWrap: "wrap" } },
            h("div", null,
              h("h4", { style: { margin: 0 } }, "同类保护 · 运行状态",
                data ? h("span", { className: "qbw-badge " + badge }, badgeText) : null,
                h(HoverHint, { label: "同类保护说明", text: "运行记录保存在本机数据目录的 fish-guard.json；失败明细里的原始编号只用于排障。" })),
              h("p", { style: { marginTop: "var(--qbw-space-1)" } },
                data?.character ? `运行身份：${data.character.name}` : "运行身份：读取中…")),
            h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
              h(Btn, { kind: "qbw-btn2", onClick: fixPermission, disabled: !!busy || permBusy }, permBusy ? "修复中…" : "修复会话权限"),
              h(Btn, { kind: "qbw-btn2", onClick: load, disabled: !!busy }, "刷新状态"))),
        err ? h("div", { className: "qbw-err", style: { marginTop: "var(--qbw-space-2)" } }, err) : null,
        fg ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
          h("div", { className: "qbw-kv" }, h("span", null, "今天点赞"), h("span", null, `${fg.dailyLikes ?? 0} / ${fg.maxLikesPerDay ?? "?"} 条`)),
          h("div", { className: "qbw-kv" }, h("span", null, "累计成功 / 失败缓存"), h("span", null, `${fg.likedCount ?? 0} 条 / ${fg.failedCount ?? 0} 条`)),
          h("div", { className: "qbw-kv" }, h("span", null, "登录态"), h("span", null, data.credentials ? "已登录 ✓" : "还没登录 —— 取评论会只剩 0~3 条，点赞目标会很少")),
          permMsg ? h("div", { className: permMsg.startsWith("✓") ? "qbw-ok" : "qbw-err", style: { marginTop: "var(--qbw-space-1)" } }, permMsg) : null,
          last ? h("div", { className: "qbw-kv" }, h("span", null, "上次点赞"),
            h("span", { className: lastOk ? "qbw-ok" : lastSkipped ? "qbw-hint" : "qbw-err" },
              lastSkipped
                ? `跳过（${last.skipped[0] ?? "没有目标"}） · ${fmtTime(last.at)}`
                : `${lastOk ? "✓" : "✗"} 尝试 ${last.attempted} 条 · 成功 ${last.liked} 条 · 失败 ${last.failed.length} 条${last.at ? ` · ${fmtTime(last.at)}` : ""}`)) : h("div", { className: "qbw-kv" }, h("span", null, "上次点赞"), h("span", null, "还没跑过（等下一次评论/深读）")),
          last && last.failed.length ? h("div", { className: "qbw-hint", style: { color: "var(--qbw-err-text)" } },
            last.failed.map((f) => `✗ 有一条没点赞成功${f.message ? `：${f.message}` : "，可以稍后重试"}`).join("；"),
            h("details", { className: "qbw-hint" }, h("summary", null, "排障详情"),
              last.failed.map((f, i) => h("div", { key: i }, `评论编号 ${f.rpid ?? "?"} · 错误码 ${f.code ?? "?"} ${f.message ?? ""}`)))) : null,
          last && last.skipped.length ? h("div", { className: "qbw-hint" }, `上次跳过：${last.skipped.join("；")}`) : null,
          blockedMin > 0 ? h("div", { className: "qbw-warnbox" }, `B站 风控冷却中：到 ${fmtTime(fg.likeBlockedUntil)}（约 ${blockedMin} 分钟后可再点）`) : null,
          h("div", { className: "qbw-group", style: { marginTop: "var(--qbw-space-2)" } },
            "最近同类保护检查",
            h("small", null, records.length ? `最近 ${records.length} 条 / 共 ${fg.checkCount ?? records.length} 条` : "还没有记录")),
          records.length ? h("div", { className: "qbw-list" },
            records.slice(0, compact ? 3 : 6).map((r, i) => {
              const status = r.source === "like"
                ? (r.flooded ? "鱼太多 · 只点赞" : r.likeTargets ? "有鱼 · 可点赞" : "没有鱼 · 不点赞")
                : r.flooded
                  ? (r.gather ? (r.gatherFallback ? "鱼太多 · 强制聚拢" : "鱼太多 · 聚拢到鱼楼") : "鱼太多 · 不发新楼层")
                  : "可发新楼层";
              const cls = r.flooded ? "warn" : r.gather ? "ok" : "";
              return h("div", { key: `${r.at}|${i}`, className: "qbw-item", style: { marginTop: "var(--qbw-space-1)" } },
                h("div", null,
                  h("div", { className: "qbw-label" },
                    h("span", { className: "qbw-badge " + cls }, status),
                    r.bvid ? h("a", { href: `https://www.bilibili.com/video/${r.bvid}`, target: "_blank", rel: "noreferrer" }, r.bvid) : h("span", { title: r.oid ? `内部编号 oid ${r.oid}` : "" }, "视频编号暂缺"),
                    h("span", { className: "qbw-badge" }, r.source === "like" ? "点赞检查" : "评论检查")),
                  h("div", { className: "qbw-hint" },
                    `鱼楼层 ${r.fishTopLevel ?? 0} 条 / ${r.fishMids ?? 0} 个鱼账号 · 占比 ${Math.round((r.fishRatio || 0) * 100)}% · 样本 ${r.totalSample ?? 0} 条`,
                    r.gather ? ` · ${r.source === "like" || !r.flooded ? "聚拢候选" : "聚拢到"} ${r.gather.uname || "一条评论"}${r.gatherFallback ? "（强制）" : ""}` : "",
                    r.likeTargets ? ` · 可点赞 ${r.likeTargets} 条` : "",
                    r.loggedIn === false ? " · ⚠️ 未带登录态" : "")),
                h("span", { className: "qbw-hint", style: { whiteSpace: "nowrap" } }, fmtTime(r.at)));
            })) : h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
              "还没有检查记录。ta 下一次 auto 评论 / 独立点赞时会记一笔（鱼太多没发也会记）。"),
          h("div", { className: "qbw-group", style: { marginTop: "var(--qbw-space-2)" } },
            "点赞历史",
            h("small", null, likeHistory.length ? `最近 ${Math.min(likeHistory.length, 10)} 条 / 共 ${fg.likedCount ?? likeHistory.length} 个赞` : "还没有成功点赞记录")),
          likeHistoryList,
          compact ? null : h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
            "点赞只在 ta 自己决定评论或单独做点赞检查时触发；失败原因会写进这里，不再只显示一个「没反应」。"))
          : h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, "读取中…"));
    }

    // ── 观看历史（B站页之外的单页）────────────────────────────────────────
    // 数据来源：debrief / watch-video 写入的 watch-history.jsonl；
    // 旧角色没有历史文件时，自动从 bili-memory.json 补出「看过」的视频。
    function WatchTab({ busy, setBusy, goTab, onOpenDetail }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [q, setQ] = useState("");
      const [expandedRows, setExpandedRows] = useState(() => new Set());
      const load = useCallback(async () => {
        setBusy("watch-load");
        try { setData(await api("/watch-history?limit=300")); setErr(""); }
        catch (e) { setErr(e.message); }
        finally { setBusy(""); }
      }, [setBusy]);
      useEffect(() => { load(); }, [load]);
      const items = useMemo(() => {
        const all = Array.isArray(data?.items) ? data.items : [];
        const query = q.trim().toLowerCase();
        if (!query) return all;
        return all.filter((x) => `${x.title} ${x.up} ${x.bvid}`.toLowerCase().includes(query));
      }, [data, q]);
      const stats = data?.stats ?? {};
      const fmtDur = (sec) => {
        const n = Number(sec) || 0;
        if (!n) return "—";
        return n >= 3600 ? `${Math.floor(n / 3600)}:${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}` : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
      };
      // P42-R4：只有真出了图（frames/sheet）才算「看到画面」；没出图的深看要如实标出来，
      // 免得观看历史看起来像「她看过画面」。
      const sawFrames = (item) => item.frames === true || Boolean(item.sheet);
      // P47-R6：分镜记录显示「分镜 · N格」，hover 补几格/图多大/有没有台词/本地还是在线。
      const cellCountOf = (item) => {
        const n = Number(item?.cellCount);
        if (Number.isFinite(n) && n > 0) return Math.round(n);
        if (Array.isArray(item?.cells)) return item.cells.length;
        return Math.max(0, Math.round(Number(item?.cells) || 0));
      };
      const bytesText = (value) => {
        const n = Math.max(0, Number(value) || 0);
        if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
        if (n >= 1024) return `${Math.round(n / 1024)}KB`;
        return `${n}B`;
      };
      const storyboardMeta = (item) => {
        if (item.mode !== "storyboard") return "";
        const parts = [sawFrames(item) ? `分镜 ${cellCountOf(item)} 格` : "分镜（没出图）"];
        if (Number(item.imageBytes) > 0) parts.push(`图 ${bytesText(item.imageBytes)}`);
        parts.push(item.hasLines ? "有台词" : "没台词");
        parts.push(item.local ? "本地" : "在线");
        return parts.join(" · ");
      };
      const modeText = (item) => item.mode === "memory" ? "旧记忆"
        : item.mode === "storyboard" ? (sawFrames(item) ? `分镜 · ${cellCountOf(item)}格` : "分镜（没出图）")
          : item.mode === "frames" ? (sawFrames(item) ? "抽帧" : "抽帧（无图）")
            : item.mode === "full" ? (sawFrames(item) ? "深看 · 有图" : "深看（没看到画面）")
              : "浅看";
      const timeParts = (item) => {
        if (item.unknownDate || !item.at) return { d: "—", t: "" };
        const dt = new Date(item.at);
        const d = `${dt.getMonth() + 1}/${dt.getDate()}`;
        if (item.dateOnly) return { d, t: "旧记忆" };
        return { d, t: `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}` };
      };
      const actions = data?.actions ?? {};
      const actionsReady = Boolean(data && data.actions);
      const badgeOf = (kind) => kind === "gather" ? "warn" : (kind === "ta" || kind === "share" ? "ok" : "");
      const toggleRow = (key) => setExpandedRows((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key); else next.add(key);
        return next;
      });
      const actionCell = (item, rowKey) => {
        if (!actionsReady) return h("span", { className: "qbw-hint" }, "—");
        const list = Array.isArray(item.actions) ? item.actions : [];
        if (!list.length) return h("span", { className: "qbw-hint" }, "仅看了");
        const expanded = expandedRows.has(rowKey);
        const shown = expanded ? list : list.slice(0, 3);
        const rest = list.length - shown.length;
        return h("div", { className: "qbw-list", style: { gap: "var(--qbw-space-1)" }, onClick: (event) => event.stopPropagation() },
          shown.map((action, index) => h("div", {
            key: `${action.kind}|${action.at}|${index}`,
            style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "baseline", flexWrap: "wrap" },
          },
            h("span", { className: "qbw-badge " + badgeOf(action.kind) }, action.label),
            action.text ? h("span", { className: "qbw-hint", style: { maxWidth: "240px" } }, action.text) : null,
            h("span", { className: "qbw-hint", style: { opacity: 0.7 } }, fmtTime(action.at).slice(5, 16)),
            action.beforeFirstWatch ? h("span", { className: "qbw-hint", style: { opacity: 0.55 } }, "早于本地观看") : null)),
          rest > 0 ? h(Btn, { kind: "qbw-btn2", onClick: () => toggleRow(rowKey), style: { padding: "0 var(--qbw-space-2)", fontSize: "var(--qbw-font-xs)" } }, `展开 +${rest}`) : null,
          expanded && list.length > 3 ? h(Btn, { kind: "qbw-btn2", onClick: () => toggleRow(rowKey), style: { padding: "0 var(--qbw-space-2)", fontSize: "var(--qbw-font-xs)" } }, "收起") : null);
      };
      return h("div", null,
        h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
          "ta 真正看过的视频（按运行身份隔离）；「操作」列来自评论、收藏与动态。",
          h(HoverHint, {
            label: "观看历史说明",
            text: "每次 debrief / watch-video 都会记一笔；旧评论只存前 40 字预览，聚拢回复会标「同类保护」。旧角色没有历史文件时，会从 bilibili 记忆补出看过的视频。读法里的「分镜 · N格」= 这次按切点分了 N 格；「有图」= 真出了分镜/九宫格；「没看到画面」= 只有文字/字幕。鼠标停在该列上能看几格、图多大、有没有台词、本地还是在线。文件：watch-history.jsonl。",
          })),
        h("div", { className: "qbw-bili-stats", style: { marginTop: "var(--qbw-space-2)" } },
          [["今天", stats.today ?? 0, "条"], ["最近 7 天", stats.last7d ?? 0, "条"], ["深看 / 分镜", stats.deep ?? 0, "条"], ["不同视频", stats.uniqueVideos ?? 0, stats.backfilled ? `条（${stats.backfilled} 旧记忆）` : "条"]]
            .map(([label, value, sub]) => h("div", { key: label, className: "qbw-bili-stat" },
              h("b", null, value), h("span", null, `${label} · ${sub}`)))),
        h("div", { className: "qbw-search", style: { marginTop: "var(--qbw-space-3)" } },
          h("input", { className: "qbw-input", placeholder: "搜标题 / UP / BV", value: q, onChange: (e) => setQ(e.target.value) }),
          h(Btn, { kind: "qbw-btn2", onClick: load, disabled: !!busy }, busy === "watch-load" ? "刷新中…" : "刷新")),
        data && actionsReady ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
          `操作（已关联观看）：评论 ${actions.comments ?? 0} 条（主评论 ${actions.main ?? 0} · 聚拢 ${actions.gather ?? 0} · 回复 ${actions.reply ?? 0} · 搭话 ${actions.ta ?? 0} · 分享 ${actions.share ?? 0}）`,
          ` · 收藏 ${actions.favorite ?? 0} · 发动态 ${actions.dynamic ?? 0} · 仅看 ${actions.watchedOnly ?? 0} 条`) : null,
        data && !actionsReady ? h("div", { className: "qbw-warnbox" },
          "操作列需要新版宿主：当前 DSH 还是旧代码（接口没返回 actions）。重启 DSH 或重载 GENZAI 插件后再刷新本页。") : null,
        err ? h("div", { className: "qbw-err", style: { margin: "var(--qbw-space-2) 0" } }, `✗ ${err}`) : null,
        !data && !err ? h("div", { className: "qbw-hint", style: { padding: "var(--qbw-space-4) 0" } }, "读取观看历史…") : null,
        data && items.length === 0 ? h("div", { className: "qbw-card", style: { marginTop: "var(--qbw-space-2)" } },
          h("div", { className: "qbw-hint" }, q ? "没有匹配的记录。" : "还没有观看记录。", q ? null : h(HoverHint, { text: "下一次 debrief / watch-video 会自动记一笔；旧数据会在读取时从 B站 记忆补出来。" }))) : null,
        items.length ? h("div", { className: "qbw-scroll", style: { maxHeight: "480px", marginTop: "var(--qbw-space-2)" } },
          h("table", { className: "qbw-table qbw-wh-table" },
            h("colgroup", null,
              h("col", { style: { width: "64px" } }),
              h("col", { style: { width: "32%" } }),
              h("col", { style: { width: "88px" } }),
              h("col", null)),
            h("thead", null, h("tr", null,
              h("th", null, "时间"), h("th", null, "视频"), h("th", null, "读法 · 评分"), h("th", null, "操作"))),
            h("tbody", null, items.map((item, i) => {
              const rowKey = `${item.bvid}|${item.at}|${i}`;
              const tp = timeParts(item);
              const seesFrames = sawFrames(item);
              const modeBadge = item.mode === "memory" ? "" : (item.mode === "full" || item.mode === "frames" || item.mode === "storyboard") ? (seesFrames ? "ok" : "warn") : "";
              return h("tr", {
                key: rowKey,
                className: "qbw-wh-row",
                role: "button",
                tabIndex: 0,
                title: "点开详情：分镜图 / 清单全文 / ta 当时的操作",
                "aria-label": `观看详情：${item.title || item.bvid || "视频"}`,
                onClick: onOpenDetail ? () => onOpenDetail(item) : undefined,
                onKeyDown: (event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onOpenDetail?.(item);
                  }
                },
              },
                h("td", null, h("div", { className: "qbw-wh-time" }, h("b", null, tp.d), tp.t ? h("span", null, tp.t) : null)),
                h("td", null,
                  item.bvid
                    ? h("a", {
                      className: "qbw-wh-title",
                      href: `https://www.bilibili.com/video/${item.bvid}`,
                      target: "_blank", rel: "noreferrer", title: item.title || item.bvid,
                      onClick: (event) => event.stopPropagation(),
                    }, item.title || item.bvid)
                    : h("span", { className: "qbw-wh-title", title: item.title || "" }, item.title || "（无标题）"),
                  h("div", { className: "qbw-hint", style: { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }, title: `${item.up || "—"} · ${fmtDur(item.duration)}${item.bvid ? ` · ${item.bvid}` : ""}${item.local ? " · 本地" : ""}` },
                    `${item.local ? "本地 · " : ""}${item.up || "—"} · ${fmtDur(item.duration)}${item.bvid ? ` · ${item.bvid}` : ""}`)),
                h("td", null, h("div", { className: "qbw-wh-mode" },
                  h("span", { className: "qbw-badge " + modeBadge, title: storyboardMeta(item) || undefined }, modeText(item)),
                  h("span", { className: "qbw-hint" }, item.score == null ? "—" : `${item.score}/20`))),
                h("td", null, actionCell(item, rowKey)));
            })))) : null,
        data ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
          `共 ${data.total ?? items.length} 条${q ? `（过滤后 ${items.length} 条）` : ""} · 数据文件 ${data.file || "—"}`) : null);
    }

    // ── P49-R6：观看历史详情抽屉 ─────────────────────────────────────────────
    // 右侧固定 420–480px；左「分镜图 / 字幕条」，右清单全文 + 元信息 + 她当时的操作。
    // 图/文本都走 /bili/media（只读根守门）；加载失败给「图已过期（缓存 7 天）」。
    const mediaSrc = (path) => `${API}/bili/media?path=${encodeURIComponent(path || "")}`;
    const isExpiredError = (error) => error?.code === "BILI_MEDIA_NOT_FOUND" || error?.status === 404 || error?.status === 403;
    function WatchDetailDrawer({ item, onClose }) {
      const [tab, setTab] = useState("sheet");
      const [indexText, setIndexText] = useState("");
      const [indexErr, setIndexErr] = useState("");
      const [indexLoading, setIndexLoading] = useState(false);
      const [imageErr, setImageErr] = useState({});
      const [actionsOpen, setActionsOpen] = useState(false);
      const panelRef = useRef(null);
      const closeRef = useRef(null);
      const sheetPath = item?.sheet || item?.board || "";
      const subsPath = item?.subs || "";
      // 旧记录没存 index 路径：按分镜图同目录同时间戳推 `-index.txt`（R3 起才有 index 字段）。
      const indexPath = useMemo(() => {
        if (!item) return "";
        if (item.index) return item.index;
        const sheet = item.sheet || item.board || "";
        return sheet.replace(/-(?:board|sheet)\.(?:jpe?g|png)$/i, "-index.txt");
      }, [item]);
      const imagePath = tab === "subs" ? subsPath : sheetPath;
      const tabMissing = tab === "subs" ? !subsPath : !sheetPath;

      useEffect(() => {
        if (!item) return undefined;
        const previous = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        // 页面容器带 container-type（CSS containment 会让 fixed 相对它定位），
        // 打开抽屉时临时关掉两级容器的 containment，关闭后还原，fixed 才是视口坐标。
        const containers = [];
        for (const selector of [".qbw-page", ".qbw-bili-page"]) {
          const node = panelRef.current?.closest?.(selector);
          if (node && !containers.includes(node)) { node.classList.add("qbw-p49-drawer-open"); containers.push(node); }
        }
        // 抽屉底部给外壳下栏（P77-S3 起是常驻消息台 .qbw-msgdesk，高度会随消息/草稿行变化）留出真实高度：
        // 它是 flex 底栏不是 fixed；打开时量一次，并用 ResizeObserver 跟随高度变化，浮层不挡消息台。
        const savebar = typeof document !== "undefined" ? document.querySelector(".qbw-msgdesk") : null;
        const syncFooterSpace = () => {
          const footerHeight = savebar ? Math.max(0, Math.round(window.innerHeight - savebar.getBoundingClientRect().top)) : 0;
          try { document.documentElement.style.setProperty("--qbw-p49-savebar", `${footerHeight}px`); } catch {}
        };
        syncFooterSpace();
        const FooterResize = typeof window !== "undefined" ? window.ResizeObserver : null;
        let footerResizeObserver = null;
        if (savebar && typeof FooterResize === "function") {
          try { footerResizeObserver = new FooterResize(syncFooterSpace); footerResizeObserver.observe(savebar); } catch { footerResizeObserver = null; }
        }
        const onKeyDown = (event) => {
          if (event.key === "Escape") { event.preventDefault(); onClose?.(); return; }
          if (event.key !== "Tab" || !panelRef.current) return;
          const focusable = [...panelRef.current.querySelectorAll("button, a[href], input, select, textarea, [tabindex]:not([tabindex='-1'])")]
            .filter((node) => !node.disabled && node.offsetParent !== null);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        };
        document.addEventListener("keydown", onKeyDown);
        const timer = setTimeout(() => { try { closeRef.current?.focus?.(); } catch {} }, 0);
        return () => {
          clearTimeout(timer);
          document.removeEventListener("keydown", onKeyDown);
          try { footerResizeObserver?.disconnect?.(); } catch {}
          document.body.style.overflow = previous;
          for (const node of containers) node.classList.remove("qbw-p49-drawer-open");
          try { document.documentElement.style.removeProperty("--qbw-p49-savebar"); } catch {}
        };
      }, [item, onClose]);

      useEffect(() => {
        if (!item) return undefined;
        if (!indexPath) { setIndexText(""); setIndexErr("这次没存清单文件（旧记录）"); return undefined; }
        let alive = true;
        setIndexLoading(true); setIndexText(""); setIndexErr("");
        api(`/bili/media?path=${encodeURIComponent(indexPath)}`, { text: true })
          .then((text) => { if (alive) { setIndexText(String(text ?? "")); setIndexLoading(false); } })
          .catch((error) => {
            if (!alive) return;
            setIndexLoading(false);
            setIndexErr(isExpiredError(error) ? "清单已过期（缓存 7 天）" : `读取清单失败：${error.message}`);
          });
        return () => { alive = false; };
      }, [item, indexPath]);

      useEffect(() => { setImageErr({}); setActionsOpen(false); }, [item]);

      if (!item) return null;
      const cellCount = Number(item.cellCount) || (Array.isArray(item.cells) ? item.cells.length : 0);
      const metaRows = [
        ["看", item.mode === "zoom" ? `单帧${item.zoom?.at ? ` · ${item.zoom.at}` : ""}` : item.mode === "storyboard" ? "分镜" : "文字"],
        ["格数", cellCount ? `${cellCount} 格` : "—"],
        ["图大小", item.imageBytes ? fmtBytes(item.imageBytes) : "—"],
        ["token", item.tokenEstimate ? `约 ${item.tokenEstimate}` : "—"],
        ["评分", item.score == null ? "—" : `${item.score}/20`],
        ["来源", item.local ? "本地视频" : (item.source || "自动记录")],
      ];
      const actions = Array.isArray(item.actions) ? item.actions : [];
      return h("div", {
        className: "qbw-p49-drawer-backdrop",
        onMouseDown: (event) => { if (event.target === event.currentTarget) onClose?.(); },
      },
        h("aside", {
          className: "qbw-p49-drawer",
          role: "dialog",
          "aria-modal": "true",
          "aria-label": `观看详情：${item.title || item.bvid || "视频"}`,
          ref: panelRef,
        },
          h("div", { className: "qbw-p49-drawer-head" },
            h("div", { style: { minWidth: 0, flex: "1 1 auto" } },
              h("h3", { className: "qbw-p49-drawer-title", title: item.title || "" }, item.title || "（无标题）"),
              h("div", { className: "qbw-hint" },
                `${item.up || "—"} · ${item.local ? "本地" : (item.bvid || "在线")} · ${fmtTime(item.at)}`)),
            h("button", {
              type: "button", className: "qbw-p49-drawer-close", ref: closeRef,
              onClick: onClose, "aria-label": "关闭详情", title: "关闭（Esc）",
            }, "×")),
          h("div", { className: "qbw-p49-drawer-meta" },
            metaRows.map(([label, value]) => h("div", { key: label, className: "qbw-p49-meta" },
              h("span", null, label), h("b", null, value)))),
          h("div", { className: "qbw-p49-drawer-body" },
            h("div", { className: "qbw-p49-drawer-left" },
              h("div", { className: "qbw-p49-tabs", role: "tablist", "aria-label": "详情页签" },
                [["sheet", "分镜图"], ["subs", "字幕条"]].map(([id, label]) => h("button", {
                  key: id, type: "button", role: "tab",
                  "aria-selected": tab === id ? "true" : "false",
                  className: "qbw-p49-tab" + (tab === id ? " on" : ""),
                  disabled: id === "subs" && !subsPath,
                  title: id === "subs" && !subsPath ? "这次没有字幕条" : label,
                  onClick: () => setTab(id),
                }, label))),
              tabMissing
                ? h("div", { className: "qbw-p49-empty" }, tab === "subs" ? "这次没有抓字幕条。" : "这条记录没有分镜图（只有文字清单）。")
                : imageErr[tab]
                  ? h("div", { className: "qbw-p49-empty" }, "图已过期（缓存 7 天）")
                  : h("a", {
                    href: mediaSrc(imagePath), target: "_blank", rel: "noreferrer",
                    className: "qbw-p49-figure", title: "在新标签打开原图",
                  },
                    h("img", {
                      src: mediaSrc(imagePath), alt: tab === "subs" ? "字幕条" : "分镜图",
                      loading: "lazy",
                      onError: () => setImageErr((prev) => ({ ...prev, [tab]: true })),
                    })),
              h("div", { className: "qbw-hint" }, imagePath ? "点图可在新标签打开原图；缓存 7 天后会清。" : "")),
            h("div", { className: "qbw-p49-drawer-right" },
              h("div", { className: "qbw-p49-index-head" },
                h("b", null, "清单全文"),
                h("span", { className: "qbw-hint" }, indexPath ? "SET 文件" : "无清单文件")),
              h("div", { className: "qbw-p49-index" },
                indexLoading
                  ? h("div", { className: "qbw-hint" }, "读取清单…")
                  : indexErr
                    ? h("div", { className: "qbw-p49-empty" }, indexErr)
                    : h("pre", null, indexText || "（清单是空的）")),
              h("div", { className: "qbw-p49-actions-head" },
                h("b", null, "ta 当时的操作"),
                h("span", { className: "qbw-hint" }, actions.length ? `${actions.length} 条` : "仅看了")),
              actions.length === 0
                ? h("div", { className: "qbw-hint" }, "这次只是看：没有评论/收藏/动态。")
                : h("div", { className: "qbw-p49-action-list" },
                  (actionsOpen ? actions : actions.slice(0, 4)).map((action, index) => h("div", {
                    key: `${action.kind}|${action.at}|${index}`, className: "qbw-p49-action",
                  },
                    h("span", { className: "qbw-badge" + (action.kind === "gather" ? " warn" : (action.kind === "share" ? " ok" : "")) }, action.label || action.kind),
                    action.text ? h("span", { className: "qbw-hint" }, action.text) : null,
                    h("span", { className: "qbw-hint" }, fmtTime(action.at).slice(5, 16))))),
              actions.length > 4
                ? h("button", {
                  type: "button", className: "qbw-p49-more",
                  onClick: () => setActionsOpen((value) => !value),
                }, actionsOpen ? "收起" : `展开 +${actions.length - 4}`)
                : null,
              h("div", { className: "qbw-p49-drawer-foot" },
                item.bvid
                  ? h("a", {
                    className: "qbw-p49-open-bili",
                    href: `https://www.bilibili.com/video/${item.bvid}`,
                    target: "_blank", rel: "noreferrer",
                  }, "在 B站 打开")
                  : h("span", { className: "qbw-hint" }, item.local ? "本地视频：没有 B站 链接" : "没有 BV 号"),
                h("button", { type: "button", className: "qbw-btn2", onClick: onClose }, "关闭"))))));
    }

    // ── P49-R6：看视频三卡（分镜与放大 / 档位与预算 / 本地视频）──────────────
    // 与「视频分享 / 作息窗口 / 待审核」共用 qbw-bili-row：同宽同间距，1100 下同样 1 列。
    function BiliStoryboardCard({ onOpenDetail }) {
      const [recent, setRecent] = useState(null);
      const [err, setErr] = useState("");
      useEffect(() => {
        let alive = true;
        api("/watch-history?limit=60")
          .then((data) => {
            if (!alive) return;
            const items = Array.isArray(data?.items) ? data.items : [];
            const picked = items.find((item) => item.mode === "storyboard" || item.mode === "zoom") || items[0] || null;
            setRecent(picked);
          })
          .catch((error) => { if (alive) setErr(error.message); });
        return () => { alive = false; };
      }, []);
      const cellCount = recent ? (Number(recent.cellCount) || (Array.isArray(recent.cells) ? recent.cells.length : 0)) : 0;
      const open = () => { if (recent) onOpenDetail?.(recent); };
      return h("div", { className: "qbw-card qbw-bili-mini qbw-p49-card" },
        h("div", { className: "qbw-qq-mini-head" },
          h("h4", null, "分镜与放大",
            h("span", { className: "qbw-badge" }, "798 / 1280")),
          h(HoverHint, {
            label: "分镜与放大说明",
            text: "默认分镜 798 宽；重要片加 --hd 出 1280 宽。小字看不清时用 --at 03:29 看单帧，或 --cell 5 看第 5 格（一次只回一张图）。最近一次分镜的详情在下面点开。",
          }),
          h("span", { style: { marginLeft: "auto" } },
            h(Btn, { kind: "qbw-btn2", onClick: open, disabled: !recent }, "打开最近一次详情"))),
        h("div", { className: "qbw-p49-mini-grid" },
          h("div", { className: "qbw-p49-mini" },
            h("b", null, "默认画布"),
            h("span", null, "798 宽 · 分镜"),
            h("i", null, "普通片用这个，快")),
          h("div", { className: "qbw-p49-mini" },
            h("b", null, "高清 --hd"),
            h("span", null, "1280 宽 · 单格 ≥426"),
            h("i", null, "重要片再开"))),
        h("div", { className: "qbw-p49-usage" },
          h("code", null, "--at 03:29"), h("span", null, "看某一秒的单帧"),
          h("code", null, "--cell 5"), h("span", null, "看第 5 格")),
        h("div", { className: "qbw-p49-recent" },
          h("div", { className: "qbw-p49-recent-head" },
            h("b", null, "最近一次分镜"),
            recent ? h("span", { className: "qbw-badge" }, recent.mode === "zoom" ? "单帧" : "分镜") : null),
          err
            ? h("div", { className: "qbw-err" }, `读取失败：${err}`)
            : !recent
              ? h("div", { className: "qbw-hint" }, "还没有分镜记录；让 ta 看一次视频就会出现在这里。")
              : h("button", {
                type: "button", className: "qbw-p49-recent-btn", onClick: open,
                title: "点开详情：分镜图 / 清单全文",
              },
                h("span", { className: "qbw-p49-recent-title" }, recent.title || recent.bvid || "（无标题）"),
                h("span", { className: "qbw-hint" },
                  `${cellCount ? `${cellCount} 格 · ` : ""}${recent.imageBytes ? `图 ${fmtBytes(recent.imageBytes)} · ` : ""}${fmtTime(recent.at)}`))));
    }

    function BiliWatchSettingsCard({ cfg, set, busy, setBusy, toast }) {
      const [cache, setCache] = useState(null);
      const [err, setErr] = useState("");
      const [clearing, setClearing] = useState(false);
      const watchFields = (BILI_FIELDS.find((group) => group.group === "看视频 v3")?.fields) ?? [];
      const fieldOf = (path) => watchFields.find((f) => f.path.join(".") === path);
      const loadCache = useCallback(async () => {
        try { setCache(await api("/bili/cache")); setErr(""); }
        catch (error) { setErr(error.message); }
      }, []);
      useEffect(() => { loadCache(); }, [loadCache]);
      const clearCache = async () => {
        setClearing(true);
        try {
          const result = await api("/bili/cache", { method: "POST", body: { action: "clear-scan" } });
          toast(String(result.hint || "已清理扫描缓存"), { level: "ok", source: "platform:bili:cache" });
          await loadCache();
        } catch (error) { toast("清理扫描缓存失败", { level: "error", source: "platform:bili:cache", detail: String(error.message || ""), hint: String(error.hint || "稍后重试。") }); }
        finally { setClearing(false); }
      };
      const fmtCache = (value) => {
        const n = Math.max(0, Number(value) || 0);
        if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
        if (n >= 1024) return `${Math.round(n / 1024)}KB`;
        return `${n}B`;
      };
      const cacheText = cache
        ? `扫描缓存 ${cache.scanCache?.files ?? 0} 个 / ${fmtCache(cache.scanCache?.bytes)} · 分镜 ${cache.shots?.files ?? 0} 个 / ${fmtCache(cache.shots?.bytes)} · 回收站 ${cache.trash?.files ?? 0} 个`
        : "读取缓存占用…";
      return h("div", { className: "qbw-card qbw-bili-mini qbw-p49-card" },
        h("div", { className: "qbw-qq-mini-head" },
          h("h4", null, "档位与预算", h("span", { className: "qbw-badge" }, "0 = 自动")),
          h(HoverHint, {
            label: "档位与预算说明",
            text: "档位按片长自动选（detail 12 格 / standard 20 格 / long 24 格）；HD 下最多 12 格。预算 0 = 自动 640k 字节；格子数上限 0 = 按档位。命令行 flag 优先于这里。保存后下一轮生效。",
          })),
        h("div", { className: "qbw-p49-field" },
          h("span", null, "高清分镜（--hd）"), fieldOf("watch.hd")
            ? h(Field, {
              f: fieldOf("watch.hd"),
              value: getPath(cfg, ["watch", "hd"]) === true,
              onChange: (value) => set(["watch", "hd"], value),
            })
            : null),
        h("div", { className: "qbw-p49-field" },
          h("span", null, "图片预算（字节）"), fieldOf("watch.budget")
            ? h(Field, {
              f: fieldOf("watch.budget"),
              value: getPath(cfg, ["watch", "budget"]) ?? 0,
              onChange: (value) => set(["watch", "budget"], Number(value) || 0),
            })
            : null),
        h("div", { className: "qbw-p49-field" },
          h("span", null, "格子数上限"), fieldOf("watch.maxCells")
            ? h(Field, {
              f: fieldOf("watch.maxCells"),
              value: getPath(cfg, ["watch", "maxCells"]) ?? 0,
              onChange: (value) => set(["watch", "maxCells"], Number(value) || 0),
            })
            : null),
        h("div", { className: "qbw-p49-cache" },
          h("div", { className: "qbw-hint", title: cache?.scanCache?.dir || "" }, cacheText),
          err ? h("div", { className: "qbw-err" }, err) : null,
          h("div", { className: "qbw-hint" }, "分镜图/字幕保留 7 天；扫描缓存可以随时清，第二次看同一条片会重新扫描。")),
        h("div", { className: "qbw-actions", style: { marginTop: "auto" } },
          h(Btn, { kind: "qbw-btn2", onClick: clearCache, disabled: clearing || !cache }, clearing ? "清理中…" : "清理扫描缓存"),
          h(Btn, { kind: "qbw-btn2", onClick: loadCache, disabled: !!busy }, "刷新占用")));
    }

    function BiliLocalVideosCard({ busy, setBusy, toast }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [upload, setUpload] = useState(null);
      const [msg, setMsg] = useState("");
      const [lastTrash, setLastTrash] = useState(null);
      const [undoing, setUndoing] = useState(false);
      const fileRef = useRef(null);
      const load = useCallback(async () => {
        try { setData(await api("/bili/videos?duration=1")); setErr(""); }
        catch (error) { setErr(error.message); }
      }, []);
      useEffect(() => { load(); }, [load]);
      const items = Array.isArray(data?.items) ? data.items : [];
      const fmtDuration = (seconds) => {
        const n = Number(seconds) || 0;
        if (!n) return "—";
        return n >= 3600
          ? `${Math.floor(n / 3600)}:${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`
          : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
      };
      const onPick = async (event) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        const name = String(file.name || "");
        const ext = (name.match(/\.[^./\\]+$/) || [""])[0].toLowerCase();
        const allowed = [".mp4", ".mkv", ".webm", ".mov", ".avi", ".flv"];
        if (!allowed.includes(ext)) {
          setMsg(`✗ 只支持 ${allowed.join(" / ")}（这个文件是 ${ext || "无扩展名"}）`);
          toast("不支持的视频格式", { level: "warn", source: "platform:bili:videos", detail: `只支持 ${allowed.join(" / ")}（这个文件是 ${ext || "无扩展名"}）`, hint: "换成本地视频支持的格式（mp4/mkv/webm/mov/avi/flv）再试。" });
          return;
        }
        if (file.size > 500 * 1024 * 1024) {
          setMsg(`✗ 文件 ${(file.size / 1024 / 1024).toFixed(0)}MB 超过 500MB 上限`);
          toast("文件超过 500MB 上限", { level: "warn", source: "platform:bili:videos", detail: `当前 ${(file.size / 1024 / 1024).toFixed(0)}MB`, hint: "压缩或裁剪到 500MB 以内再上传。" });
          return;
        }
        setMsg("");
        setUpload({ name, pct: 0 });
        setBusy("bili-upload");
        try {
          const result = await apiUpload("/bili/videos", file, {
            headers: { "x-filename": encodeURIComponent(name) },
            onProgress: ({ pct }) => setUpload({ name, pct }),
          });
          setMsg(`✓ 已上传 ${result.item?.name || name}${result.renamed ? "（重名，已自动加序号）" : ""}`);
          toast(`已上传 ${result.item?.name || name}`, { level: "ok", source: "platform:bili:videos" });
          await load();
        } catch (error) {
          setMsg(`✗ ${error.message}${error.hint ? `（${error.hint}）` : ""}`);
          toast("上传视频失败", { level: "error", source: "platform:bili:videos", detail: String(error.message || ""), hint: String(error.hint || "检查文件格式/大小后重试。") });
        } finally {
          setUpload(null);
          setBusy("");
        }
      };
      const remove = async (item) => {
        setBusy("bili-delete"); setMsg("");
        try {
          const result = await api("/bili/videos/delete", { method: "POST", body: { name: item.name } });
          setLastTrash({ name: result.name, path: result.trashPath });
          setMsg(`✓ ${result.name} 已移到回收站，7 天后随 cache 清。`);
          toast(`已移到回收站：${result.name}`, { level: "ok", source: "platform:bili:videos", hint: "7 天后随 cache 清；可点「撤回」立即恢复。" });
          await load();
        } catch (error) { setMsg(`✗ ${error.message}`); toast("移入回收站失败", { level: "error", source: "platform:bili:videos", detail: String(error.message || "") }); }
        finally { setBusy(""); }
      };
      const undo = async () => {
        if (!lastTrash) return;
        setUndoing(true);
        try {
          const result = await api("/bili/videos/restore", { method: "POST", body: { path: lastTrash.path } });
          setMsg(`✓ 已撤回 ${result.name}`);
          toast(`已撤回 ${result.name}`, { level: "ok", source: "platform:bili:videos" });
          setLastTrash(null);
          await load();
        } catch (error) { setMsg(`✗ 撤回失败：${error.message}`); toast("撤回失败", { level: "error", source: "platform:bili:videos", detail: String(error.message || ""), hint: "目标文件可能已被清理；检查回收站后重试。" }); }
        finally { setUndoing(false); }
      };
      return h("div", { className: "qbw-card qbw-bili-mini qbw-p49-card" },
        h("div", { className: "qbw-qq-mini-head" },
          h("h4", null, "本地视频", h("span", { className: "qbw-badge" }, `${items.length} 个`)),
          h(HoverHint, {
            label: "本地视频说明",
            text: "上传到 <数据根>/videos（不递归子目录）；支持 mp4/mkv/webm/mov/avi/flv，单个 ≤500MB，重名自动加 -2。删除只是移到 data/videos/.trash/<日期>/，点「撤回」能移回来，7 天后随 cache 清。",
          })),
        h("div", { className: "qbw-p49-video-list" },
          !data && !err ? h("div", { className: "qbw-hint" }, "读取本地视频…") : null,
          err ? h("div", { className: "qbw-err" }, `✗ ${err}`) : null,
          data && items.length === 0
            ? h("div", { className: "qbw-p49-empty" }, "还没有本地视频。上传一个短一点的就能用 --local 看。")
            : items.slice(0, 60).map((item) => h("div", { key: item.name, className: "qbw-p49-video" },
              h("div", { style: { minWidth: 0, flex: "1 1 auto" } },
                h("div", { className: "qbw-p49-video-name", title: item.name }, item.name),
                h("div", { className: "qbw-hint" },
                  `${fmtBytes(item.size)} · ${fmtDuration(item.duration)}${item.hasSubtitle ? ` · 字幕 ${item.subtitleExt}` : " · 无字幕"}`)),
              h("button", {
                type: "button", className: "qbw-p49-del", title: `删除 ${item.name}（移到回收站）`,
                disabled: !!busy, onClick: () => remove(item),
              }, "删除")))),
        upload ? h("div", { className: "qbw-p49-upload" },
          h("div", { className: "qbw-hint" }, `上传中：${upload.name} ${upload.pct == null ? "" : `${upload.pct}%`}`),
          h("div", { className: "qbw-p49-upload-bar" },
            h("i", { style: { width: `${upload.pct ?? 8}%` } }))) : null,
        lastTrash ? h("div", { className: "qbw-p49-undo" },
          h("span", null, `已删除 ${lastTrash.name}`),
          h("button", { type: "button", className: "qbw-btn2", onClick: undo, disabled: undoing }, undoing ? "撤回中…" : "撤回")) : null,
        msg ? h("div", { className: msg.startsWith("✓") ? "qbw-ok" : "qbw-err", style: { fontSize: "var(--qbw-font-xs)" } }, msg) : null,
        h("div", { className: "qbw-actions", style: { marginTop: "auto" } },
          h("button", {
            type: "button", className: "qbw-btn", disabled: !!busy,
            onClick: () => fileRef.current?.click(),
          }, busy === "bili-upload" ? "上传中…" : "上传视频"),
          h("input", {
            type: "file", ref: fileRef, accept: ".mp4,.mkv,.webm,.mov,.avi,.flv",
            style: { display: "none" }, onChange: onPick,
          }),
          h("span", { className: "qbw-hint" }, "目录：data/videos · 删除进回收站")),
        data?.trash && data.trash.files
          ? h("div", { className: "qbw-hint" }, `回收站里还有 ${data.trash.files} 个文件（${fmtBytes(data.trash.bytes)}），7 天后随 cache 清。`)
          : null);
    }

    // ── B站 扫码登录（鱼 / 主人）────────────────────────────────────────────
    // 用宿主启动 Edge headless 打开官方登录页，把页面里的二维码取出来显示给用户；
    // 扫码成功后宿主只保存 cookie（鱼写 credentials.json，主人写 owner-credentials.json），
    // 客户端永远拿不到 cookie，只拿到 mid/昵称。
    function BiliQrModal({ target = "owner", onClose, onConfirmed }) {
      const [state, setState] = useState({ phase: "starting" });
      const [allowSameAsOwner, setAllowSameAsOwner] = useState(false);
      const [notice, setNotice] = useState("");
      const idRef = useRef("");
      const confirmedRef = useRef(onConfirmed);
      useEffect(() => { confirmedRef.current = onConfirmed; }, [onConfirmed]);

      const start = useCallback(async () => {
        idRef.current = "";
        setState({ phase: "starting" });
        try {
          const result = await api("/bili/qr/start", { method: "POST", body: { target, allowSameAsOwner } });
          if (!result?.id || !result?.image) throw new Error(result?.error || "没有拿到二维码");
          idRef.current = result.id;
          setState({ phase: "waiting", id: result.id, image: result.image, expected: result.expected ?? {} });
        } catch (e) {
          const message = String(e?.message ?? e);
          setState({
            phase: "error",
            error: (message.includes("未知接口") || message.includes("只支持 GET/POST"))
              ? `${message}（宿主插件还是旧代码：重启 DSH 或重载 GENZAI 插件后这个接口才注册）`
              : message,
          });
        }
      }, [target, allowSameAsOwner]);

      useEffect(() => { start(); }, [start]);

      useEffect(() => {
        const id = state.id;
        if (!id || (state.phase !== "waiting" && state.phase !== "scanned")) return undefined;
        let stopped = false;
        const timer = setInterval(async () => {
          try {
            const result = await api(`/bili/qr/poll?id=${encodeURIComponent(id)}`);
            if (stopped) return;
            if (result.status === "confirmed") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "confirmed", account: result.account || {} });
              confirmedRef.current?.(result.account, target);
            } else if (result.status === "scanned") {
              setState((s) => ({ ...s, phase: "scanned" }));
            } else if (result.status === "expired") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "expired" });
            } else if (result.status === "wrong-account") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "wrong", error: result.error, account: result.account, expected: result.expected });
            } else if (result.status === "failed") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "error", error: result.error });
            }
          } catch { /* 网络抖动继续轮询；二维码过期会被宿主判 expired */ }
        }, 1500);
        return () => { stopped = true; clearInterval(timer); };
      }, [state.id, state.phase, target]);

      useEffect(() => () => {
        const id = idRef.current;
        idRef.current = "";
        if (id) api("/bili/qr/cancel", { method: "POST", body: { id } }).catch(() => {});
      }, []);

      const close = async () => {
        const id = idRef.current;
        idRef.current = "";
        if (id) await api("/bili/qr/cancel", { method: "POST", body: { id } }).catch(() => {});
        onClose?.();
      };

      const title = target === "fish" ? "扫码绑定小肥鱼的 B站 账号" : "扫码登录主人的 B站 账号";
      const live = state.phase === "waiting" || state.phase === "scanned";
      return h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) close(); } },
        h("div", { className: "qbw-modal", style: { maxWidth: "430px" } },
          h("h3", null, title),
          state.phase === "starting" ? h("p", { className: "qbw-hint" }, "正在打开 B站 登录页并取二维码…（约 5~10 秒）") : null,
          live ? h("div", null,
            h("img", {
              src: state.image, alt: "B站登录二维码",
              // P79-S3：二维码必须白底才可扫；--qbw-on-accent 在深浅两套主题里都是纯白，用它不写 hex。
              style: { width: "var(--qbw-qr-size)", height: "var(--qbw-qr-size)", imageRendering: "pixelated", display: "block", margin: "var(--qbw-space-3) auto", background: "var(--qbw-on-accent)", padding: "var(--qbw-space-3)", borderRadius: "var(--qbw-radius-md)" },
            }),
            h("p", { className: "qbw-hint", style: { textAlign: "center" } },
              state.phase === "scanned" ? "已扫码，请在手机上确认登录" : "打开 B站 App → 扫一扫 → 确认登录"),
            h("p", { className: "qbw-hint", style: { textAlign: "center" } },
              target === "owner"
                ? "只保存登录状态用来读取偏好；不会用主人号发评论/动态。"
                : "绑定后 ta 会用这个号看视频、评论、发动态。"),
            state.expected?.mid ? h("p", { className: "qbw-hint", style: { textAlign: "center" } }, `期望账号：${state.expected.name || (target === "fish" ? "小肥鱼" : "主人")}（${state.expected.mid}）；扫错号会被拒绝。`) : null,
            target === "fish" ? h("label", { className: "qbw-hint", style: { display: "flex", gap: "var(--qbw-space-2)", alignItems: "center", justifyContent: "center", marginTop: "var(--qbw-space-2)" } },
              h("input", { type: "checkbox", checked: allowSameAsOwner, onChange: (e) => setAllowSameAsOwner(e.target.checked) }),
              "我只有一个 B站 号（主人=小肥鱼），允许用主人号当小肥鱼") : null) : null,
          state.phase === "confirmed" ? h("div", null,
            h("p", { style: { textAlign: "center", fontSize: "var(--qbw-font-xl)", color: "var(--qbw-ok-text)", fontWeight: 600 } }, "✅ 登录成功"),
            h("p", { style: { textAlign: "center" } },
              `${state.account?.name || "（未取到昵称）"}（${state.account?.mid || "?"}）`),
            h("p", { className: "qbw-hint", style: { textAlign: "center" } },
        "已写入凭据。可以在「登录核查」卡片点「核查登录」再确认一次；如果 B站 上改了名，核查会显示最新昵称。"),
            state.account?.savedAt ? h("p", { className: "qbw-hint", style: { textAlign: "center" } }, `保存时间：${new Date(state.account.savedAt).toLocaleString("zh-CN", { hour12: false })}`) : null) : null,
          state.phase === "expired" ? h("div", null,
            h("p", { className: "qbw-err" }, "二维码已过期。"),
            h("p", { className: "qbw-hint" }, "建议：点下面「重新生成」；如果一直过期，确认手机 B站 App 能正常扫码。")) : null,
          state.phase === "wrong" ? h("div", null,
            h("p", { className: "qbw-err" }, `✗ ${state.error || "扫错账号"}`),
            h("p", { className: "qbw-hint" }, "扫错号不会保存。要点：① 想用主人同一个号 → 勾下方「我只有一个 B站 号」再扫；② 想换到别的号 → 点下面「换号（清除旧凭据）」再扫。"),
            h("p", { className: "qbw-hint" }, state.hint || "")) : null,
          state.phase === "error" ? h("div", null,
            h("p", { className: "qbw-err" }, `✗ ${state.error || "扫码失败"}`),
            h("p", { className: "qbw-hint" }, state.hint || "建议：点「重新生成」再试；仍失败请重启 DSH（旧代码可能没有扫码接口）。")) : null,
          notice ? h("p", { className: "qbw-hint", style: { textAlign: "center" } }, notice) : null,
          h("div", { className: "qbw-actions", style: { justifyContent: "center" } },
            state.phase === "confirmed" ? h(Btn, { onClick: close }, "关闭") : null,
            live || state.phase === "confirmed" ? null : h(Btn, { onClick: start }, "重新生成"),
            h(Btn, {
              kind: "qbw-btn2",
              onClick: async () => {
                // P69-S4：清旧凭据前二次确认（会归档凭据，之后必须重新扫码）。
                const okay = await askConfirm({
                  title: "换号并清除旧凭据？",
                  message: `会先归档当前${target === "fish" ? "小肥鱼" : "主人"}的登录凭据，然后需要重新扫码才能用。`,
                  hint: "旧凭据归档而不是删除；扫新号前先确认要换。",
                  confirmText: "清除并归档",
                  danger: true,
                });
                if (!okay) return;
                try {
                  const r = await api("/bili/account/reset", { method: "POST", body: { target } });
                  setNotice(`✓ 已清除旧凭据并归档 ${r.archived?.length ?? 0} 个文件；点「重新生成」扫新号即可。`);
                } catch (e) { setNotice(`✗ ${e.message}`); }
              },
            }, "换号（清除旧凭据）"),
            h(Btn, { kind: "qbw-btn2", onClick: close }, "取消"))));
    }

    // ── 口味权重 / 一键抓取 ─────────────────────────────────────────────────
    // 用户反馈（2026-10-23）：小肥鱼总盯着一两个偏好，而且新用户不知道「爱看」填什么。
    // 这个组件做两件事：① 每个偏好一个 0~5 的权重；② 从用户自己的 B站 数据里抓候选词，
    // 勾选后填进「爱看」（不自动保存，仍走底部「保存」）。
    function TasteEditor({ cfg, set, toast }) {
      const [newWord, setNewWord] = useState("");
      const [scan, setScan] = useState(null);
      const [scanErr, setScanErr] = useState("");
      const [scanning, setScanning] = useState(false);
      const [picked, setPicked] = useState([]);
      const [target, setTarget] = useState("owner");
      const [qrTarget, setQrTarget] = useState("");
      const [accounts, setAccounts] = useState(null);
      useEffect(() => {
        api("/bili/accounts").then(setAccounts).catch(() => { /* 旧宿主没有这个接口 */ });
      }, []);
      const prefs = cfg?.preferences ?? {};
      const like = Array.isArray(prefs.like) ? prefs.like : [];
      const extras = Array.isArray(prefs.keywords) ? prefs.keywords : [];
      const weights = prefs.weights && typeof prefs.weights === "object" && !Array.isArray(prefs.weights) ? prefs.weights : {};
      const weightOf = (label) => {
        const value = Number(weights[label]);
        return Number.isFinite(value) ? value : 1;
      };
      const setWeight = (label, value) => {
        const next = Math.max(0, Math.min(5, Number(value) || 0));
        set(["preferences", "weights"], { ...weights, [label]: Math.round(next * 100) / 100 });
      };
      const removeWord = (label, kind) => {
        const list = kind === "extra" ? extras : like;
        set(["preferences", kind === "extra" ? "keywords" : "like"], list.filter((word) => word !== label));
        const next = { ...weights };
        delete next[label];
        set(["preferences", "weights"], next);
      };
      const addWord = () => {
        const word = newWord.replace(/\s+/g, " ").trim();
        if (!word) return;
        const exists = [...like, ...extras].some((item) => String(item).toLowerCase() === word.toLowerCase());
        if (!exists) set(["preferences", "like"], [...like, word]);
        setNewWord("");
      };
      const runScan = async () => {
        setScanning(true); setScanErr("");
        try {
          const result = await api(`/preferences/scan?sources=history,favorites,local&limit=24&target=${target}`);
          if (result?.ok === false) throw new Error(result.error || "扫描失败");
          // 旧宿主不认 target 会直接按鱼扫；不能把鱼的结果冒充主人，宁可让用户重载插件。
          if (target !== "fish" && result.target !== target) {
            setScan(null);
            setScanErr("宿主插件还是旧代码（不认「抓取主人/两者」）：重启 DSH 或重载 GENZAI 插件后再抓。");
            return;
          }
          if (result.ownerLoginRequired) { setScan(null); setQrTarget("owner"); return; }
          const fishMissing = (result.sources ?? []).some((item) => item.name === "fish-credential");
          if (fishMissing) { setScan(null); setQrTarget("fish"); return; }
          setScan(result); setPicked([]);
        } catch (e) {
          const message = String(e?.message ?? e);
          setScanErr(message.includes("未知接口") ? `${message}（宿主插件还是旧代码：重启 DSH 或重载 GENZAI 插件后这个接口才注册）` : message);
        }
        finally { setScanning(false); }
      };
      const onQrConfirmed = (account, role) => {
        setQrTarget("");
        setAccounts((prev) => ({
          ...(prev ?? {}),
          [role]: { configured: true, mid: account.mid, name: account.name, savedAt: account.savedAt },
        }));
        toast(`已登录 ${account.name || account.mid}（${account.mid}）`, { level: "ok", source: "platform:bili:login" });
        setTimeout(() => { runScan(); }, 250);
      };
      const exists = (keyword) => [...like, ...extras].some((item) => String(item).toLowerCase() === String(keyword).toLowerCase());
      const candidates = Array.isArray(scan?.candidates) ? scan.candidates : [];
      // 大小写重复的关键词（DeepSeek / Deepseek / deepseek）在选题器里会合并成一条，
      // 但设置页仍会显示三行；提前说清楚，免得用户以为「权重没生效」。
      const duplicateGroups = (() => {
        const map = new Map();
        for (const label of [...like, ...extras]) {
          const key = String(label).toLowerCase();
          if (!map.has(key)) map.set(key, []);
          map.get(key).push(label);
        }
        return [...map.values()].filter((group) => group.length > 1);
      })();
      const toggle = (keyword) => setPicked((list) => list.includes(keyword) ? list.filter((item) => item !== keyword) : [...list, keyword]);
      const addPicked = () => {
        const add = picked.filter((keyword) => !exists(keyword));
        if (!add.length) { toast("没有可加入的新关键词", { level: "info", source: "platform:bili:taste" }); return; }
        set(["preferences", "like"], [...like, ...add]);
        setPicked([]);
        toast(`已加入 ${add.length} 个关键词（点底部「保存」才生效）`, { level: "ok", source: "platform:bili:taste" });
      };
      const pickTop = (count) => setPicked(candidates
        .filter((item) => !exists(item.keyword))
        .slice(0, count)
        .map((item) => item.keyword));
      const weightRow = (label, kind) => h("div", { className: "qbw-item", key: `${kind}:${label}` },
        h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
          h("span", { className: "qbw-label" }, label),
          kind === "extra" ? h("span", { className: "qbw-badge" }, "额外关键词") : null,
          h("span", { className: "qbw-hint" }, "权重"),
          h("input", {
            type: "range", min: 0, max: 5, step: 0.5,
            // 结构尺寸（滑杆宽度）：不属间距/字号刻度，保留固定值。
            style: { width: "130px" },
            value: weightOf(label),
            onChange: (e) => setWeight(label, e.target.value),
          }),
          // 结构尺寸（数值最小宽度）：同上，保留固定值。
          h("span", { className: "qbw-hint", style: { minWidth: "34px", display: "inline-block" } }, weightOf(label).toFixed(1)),
          weightOf(label) === 0 ? h("span", { className: "qbw-badge warn" }, "停用") : null),
        h("div", { style: { display: "flex", gap: "var(--qbw-space-2)" } },
          h(Btn, { kind: "qbw-btn2", onClick: () => removeWord(label, kind), title: "删掉这个关键词" }, "×")));
      return h("div", null,
        h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
          "权重 0 = 停用（不搜、不计分）；1 = 默认；越高，每轮选题分到的条数越多。",
          "所有偏好至少会分到 1 条（条数不够时按权重抽样轮换）。改完点底部「保存」，下一轮醒来生效。"),
        h("div", { className: "qbw-list" }, like.length ? like.map((label) => weightRow(label, "like")) : h("div", { className: "qbw-hint" }, "还没有「爱看」关键词：手动加一个，或点下面「一键抓取」。")),
        extras.length ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
          h("div", { className: "qbw-hint" }, "额外关键词（只用来扩大搜索，默认权重 1，可调）："),
          h("div", { className: "qbw-list", style: { marginTop: "var(--qbw-space-1)" } }, extras.map((label) => weightRow(label, "extra")))) : null,
        duplicateGroups.length ? h("div", { className: "qbw-warnbox" },
          "检测到 ", duplicateGroups.length, " 组大小写重复（",
          duplicateGroups.map((group) => group.join(" / ")).join("；"),
          "）：选题器会按同一条合并计分，想省事可以删掉多余的。") : null,
        h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
          h("input", { className: "qbw-input", placeholder: "新关键词（如：猫咪 / 异环 / 手书）", value: newWord, onChange: (e) => setNewWord(e.target.value), onKeyDown: (e) => { if (e.key === "Enter") addWord(); } }),
          h(Btn, { kind: "qbw-btn2", onClick: addWord, disabled: !newWord.trim() }, "+ 加到爱看"),
          h("select", { className: "qbw-select", value: target, onChange: (e) => setTarget(e.target.value), title: "抓谁的口味" },
            h("option", { value: "owner" }, "抓取主人"),
            h("option", { value: "fish" }, "抓取小肥鱼"),
            h("option", { value: "both" }, "两者都抓")),
          h(Btn, { onClick: runScan, disabled: scanning }, scanning ? "抓取中…" : "一键抓取我的偏好")),
        accounts ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
          "主人账号：", accounts.owner?.configured ? `${accounts.owner.name || "（未取到昵称）"}（${accounts.owner.mid}）已扫码登录` : "未登录（点抓取会弹二维码）",
          " · 小肥鱼：", accounts.fish?.configured ? `${accounts.fish.name || "（未取到昵称）"}（${accounts.fish.mid}）已绑定` : "未绑定（B站 页可扫码）") : null,
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
          "只读抓取；主人号需扫码。",
          h(HoverHint, {
            label: "抓取范围说明",
            text: "抓取是只读的：读当前选中账号的观看历史 / 收藏夹 + 本地观看记录；不读浏览器登录的账号、不读 QQ 聊天、不点赞、不改账号。抓主人需要先用主人的 B站 App 扫二维码；扫错号会被拒绝。",
          })),
        scanErr ? h("div", { className: "qbw-err", style: { marginTop: "var(--qbw-space-2)" } }, `✗ ${scanErr}`) : null,
        scan ? h("div", { style: { marginTop: "var(--qbw-space-2)" } },
          (scan.accounts ?? []).length ? h("div", { className: "qbw-hint" },
            `抓取账号：${(scan.accounts ?? []).map((item) => `${item.role === "owner" ? "主人" : "小肥鱼"} ${item.name || item.mid}（${item.mid}）`).join(" · ")}`) : null,
          h("div", { className: "qbw-hint" }, `来源：${(scan.sources ?? []).map((item) => `${item.ok ? "✓" : "✗"} ${item.name}${item.items != null ? `（${item.items}）` : ""}${item.error ? ` ${item.error}` : ""}`).join(" · ")}`),
          candidates.length ? h("div", { className: "qbw-chips" }, candidates.map((item) => {
            const already = exists(item.keyword);
            return h("button", {
              key: item.key, type: "button",
              className: "qbw-chip" + (picked.includes(item.keyword) ? " on" : ""),
              title: `命中 ${item.count} 次 · ${(item.sources ?? []).join("/")}${item.samples?.length ? `\n例：${item.samples.join("\n例：")}` : ""}`,
              disabled: already,
              onClick: () => toggle(item.keyword),
            }, `${item.keyword}`, h("span", { className: "qbw-badge" }, already ? "已有" : String(item.count)));
          })) : h("div", { className: "qbw-hint" }, "没抓到候选：可能是观看记录太少，或候选都已包含在现有偏好里。"),
          candidates.length ? h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
            h(Btn, { onClick: addPicked, disabled: !picked.length }, `加入爱看（${picked.length}）`),
            h(Btn, { kind: "qbw-btn2", onClick: () => pickTop(6), disabled: !candidates.length }, "选前 6 个"),
            h(Btn, { kind: "qbw-btn2", onClick: () => setPicked([]), disabled: !picked.length }, "清空选择"),
            h("span", { className: "qbw-hint" }, "加入后仍要点底部「保存」")) : null) : null,
        qrTarget ? h(BiliQrModal, {
          target: qrTarget,
          onClose: () => setQrTarget(""),
          onConfirmed: onQrConfirmed,
        }) : null);
    }

    function BiliTab({ cfg, set, qq, setQqPath, admin, setAdmin, unified, setUnified, qqPrivate, qqAllowAll, overview, busy, setBusy, toast, reload, goTab, onSave, onAdminDiscardContext, dirty, withWatch = false, biliAccessError = null, onDismissBiliAccessError = null }) {
      const [cookie, setCookie] = useState({ sessdata: "", bili_jct: "", buvid3: "" });
      const [cookieMsg, setCookieMsg] = useState("");
      const [qrFish, setQrFish] = useState(false);
      const [accounts, setAccounts] = useState(null);
      const [accountCheck, setAccountCheck] = useState({});
      const loadAccounts = useCallback(async () => {
        try { setAccounts(await api("/bili/accounts")); } catch { setAccounts(null); }
      }, []);
      useEffect(() => { loadAccounts(); }, [loadAccounts]);
      const verifyAccount = async (target) => {
        setAccountCheck((s) => ({ ...s, [target]: { busy: true } }));
        try {
          const r = await api("/bili/account/verify", { method: "POST", body: { target } });
          setAccountCheck((s) => ({ ...s, [target]: r }));
          if (r.ok) toast(`${target === "owner" ? "主人" : "小肥鱼"} 登录有效：${r.account?.name}（${r.account?.mid}）`, { level: "ok", source: "platform:bili:verify" });
          else toast("登录核查没通过", { level: "warn", source: "platform:bili:verify", detail: `${target === "owner" ? "主人" : "小肥鱼"}：${r.error || "原因不明"}`, hint: "到「B站登录」卡重新扫码，然后再点「核查登录」。" });
          await loadAccounts();
        } catch (e) {
          setAccountCheck((s) => ({ ...s, [target]: { ok: false, error: e.message } }));
          toast("登录核查没做成", { level: "error", source: "platform:bili:verify", detail: String(e.message || ""), hint: String(e.hint || "稍后重试；仍失败可到「诊断」查看。") });
        }
      };
      const [deps, setDeps] = useState("");
      const [depsResult, setDepsResult] = useState(null); // {ok, error, at}
      const [pending, setPending] = useState([]);
      const [pendingErr, setPendingErr] = useState("");
      const [pendingMsg, setPendingMsg] = useState("");
      const [automation, setAutomation] = useState(null);
      // P49-R6：观看历史详情抽屉（行点击 / 「最近一次分镜」卡都能打开；关闭后焦点回原处）。
      const [detailItem, setDetailItem] = useState(null);
      const detailReturnRef = useRef(null);
      const openDetail = (item) => {
        detailReturnRef.current = document.activeElement;
        setDetailItem(item);
      };
      const closeDetail = () => {
        setDetailItem(null);
        setTimeout(() => { try { detailReturnRef.current?.focus?.(); } catch {} }, 0);
      };
      const bili = overview?.bili ?? {};

      const loadAutomation = useCallback(async () => {
        try { setAutomation(await api("/bili/automation")); }
        catch (e) { setAutomation({ ok: false, error: String(e?.message ?? e) }); }
      }, []);
      useEffect(() => { loadAutomation(); }, [loadAutomation]);

      // P69-S4：读取失败要显示错误 + 重试，不能吞成「还没有待审草稿」。
      const loadPending = useCallback(async () => {
        try {
          const r = await api("/bili/pending");
          setPending(Array.isArray(r?.items) ? r.items : []);
          setPendingErr("");
        } catch (e) {
          setPendingErr(String(e?.message || "读不到待审队列"));
        }
      }, []);
      useEffect(() => { loadPending(); }, [loadPending]);

      // 互动总开关单独做成显眼的 Module（大肥鱼不要评论），schema 组不再重复。
      const groups = BILI_FIELDS.filter((g) => g.group !== "互动与静默" && !String(g.group || "").includes("同类账号") && !String(g.group || "").includes("同类保护"));
      const quiet = cfg?.interact?.enabled === false;
      const runDeps = async () => {
        if (busy === "deps") return;
        setBusy("deps"); setDeps("检查中…"); setDepsResult(null);
        try {
          const r = await api("/bili/deps");
          const lines = (r.items ?? []).map((i) => `${i.ok ? "✓" : "✗"} ${i.name} — ${i.detail ?? ""}`);
          if (r.self) lines.push("", `运行身份：${r.self.name}（mid ${r.self.mid}）✓`);
          const ok = r.ok === true;
          setDeps([...lines, "", ok ? "全部可用 ✓" : "有项不可用 ✗"].join("\n"));
          setDepsResult({ ok, error: ok ? "" : "有依赖不可用", at: Date.now() });
          toast(ok ? "B站 依赖体检通过：全部可用" : "B站 依赖体检完成：有项不可用", {
            level: ok ? "ok" : "warn", source: "platform:bili:deps",
            detail: ok ? "" : lines.filter((l) => l.startsWith("✗")).slice(0, 4).join("\n"),
            hint: ok ? "" : "展开「详细设置 → 依赖体检 / 通知测试」看明细，修正后点「重试体检」。",
          });
          await reload?.();
        } catch (e) {
          setDeps(`✗ ${e.message}`); setDepsResult({ ok: false, error: e.message || "依赖体检失败", at: Date.now() });
          toast("B站 依赖体检没做成", { level: "error", source: "platform:bili:deps", detail: String(e?.message || ""), hint: String(e?.hint || "稍后重试；仍失败可到「诊断」查看。") });
        } finally { setBusy(""); }
      };
      const saveCookie = async () => {
        setBusy("cookie"); setCookieMsg("");
        try {
          const r = await api("/bili/cookie", { method: "POST", body: { action: "cookie", ...cookie } });
          setCookieMsg(`✓ ${r.detail ?? "已写入"}`);
          toast("凭据已写入", { level: "ok", source: "platform:bili:cookie", detail: String(r.detail ?? "") });
          setCookie({ sessdata: "", bili_jct: "", buvid3: "" });
          await reload?.();
        } catch (e) { setCookieMsg(`✗ ${e.message}`); toast("写入凭据没成功", { level: "error", source: "platform:bili:cookie", detail: String(e?.message || ""), hint: String(e?.hint || "检查三项凭据后重试。") }); } finally { setBusy(""); }
      };
      const testNotify = async () => {
        setBusy("notify");
        try {
          const r = await api("/bili/notify-config");
          const t = await api("/bili/notify", { method: "POST", body: { action: "notify-test" } });
          setDeps(`${r.notify?.type ?? "?"} 测试：\n${t.out || ""}${t.err ? "\n" + t.err : ""}`);
          toast("通知测试已执行", { level: t.err ? "warn" : "ok", source: "platform:bili:notify", detail: String(t.err || t.out || r.notify?.type || "").slice(0, 400), hint: t.err ? "看「详细设置 → 依赖体检 / 通知测试」的完整输出。" : "" });
        } catch (e) {
          setDeps(`✗ ${e.message}`);
          toast("通知测试没做成", { level: "error", source: "platform:bili:notify", detail: String(e?.message || ""), hint: String(e?.hint || "检查通知配置后重试。") });
        } finally { setBusy(""); }
      };
      const pendingAct = async (action, id) => {
        setBusy(action + id); setPendingMsg("");
        try {
          const r = await api("/bili/pending", { method: "POST", body: { action, id } });
          setPendingMsg(r.ok ? "✓ 完成" : `✗ ${r.error ?? r.err ?? "失败"}`);
          if (r.ok) toast("待审队列已更新", { level: "ok", source: "platform:bili:pending" });
          else toast("待审操作没成功", { level: "error", source: "platform:bili:pending", detail: String(r.error ?? r.err ?? "失败") });
          await loadPending();
        } catch (e) { setPendingMsg(`✗ ${e.message}`); toast("待审操作没成功", { level: "error", source: "platform:bili:pending", detail: String(e?.message || ""), hint: String(e?.hint || "") }); } finally { setBusy(""); }
      };

      // 顶部状态栏（R35）：和 QQ 页顶部同一种三张状态卡；明细仍在详细设置里。
      const fish = accounts?.fish;
      const owner = accounts?.owner;
      const checkSummary = ["fish", "owner"]
        .map((key) => {
          const chk = accountCheck[key];
          if (!chk) return "";
          if (chk.busy) return `${key === "fish" ? "小肥鱼" : "主人"} 核查中…`;
          if (chk.ok === true) return `${key === "fish" ? "小肥鱼" : "主人"} ✓`;
          if (chk.ok === false) return `${key === "fish" ? "小肥鱼" : "主人"} ✗`;
          return "";
        })
        .filter(Boolean)
        .join(" · ");
      const verifyAll = async () => {
        for (const target of ["fish", "owner"]) {
          const acc = target === "owner" ? owner : fish;
          if (acc?.configured) await verifyAccount(target);
        }
      };
      // P77-S9：实际运行态以已保存配置/overview 为准（草稿开关只影响头部与保存）；关态首屏全部中性。
      // 注意：B站 子系统开关存在 qq 配置的 subsystems.bili.enabled（BiliTab 的 cfg 是 bili 配置）；
      // 统一头部与运行态判断都必须读/写外壳的 qq 草稿（setQqPath），不能写进 bili 配置。
      const platformState = platformRuntimeEnabled("bili", qq, overview);
      const biliOn = platformState.saved === true;
      const biliSub = overview?.subsystems?.bili ?? {};
      const biliScheduler = overview?.scheduler ?? {};
      const biliSchedulerRunning = biliScheduler.running === true || biliSub.running === true;
      const biliError = String(biliSub.error || "").trim();
      const biliTruth = deriveSubsystemStatus({
        enabled: biliOn, running: biliSchedulerRunning, starting: biliSub.starting === true, error: biliError,
        unknown: overview == null,
        runningLabel: "运行中", warnLabel: "已开启，还没跑起来",
        warnDetail: "B站 子系统开着但调度还没就绪：到「开关」页查看调度与进程，或稍后刷新重试。",
      });
      const biliPendingCommands = Number(biliSub.pendingCommands) || 0;
      const hhmm = (value) => {
        const n = Number(value) || 0;
        if (!n) return "";
        try { return new Date(n).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }); } catch { return ""; }
      };
      // 头部「刷新状态」：只重读本页数据（账号/自动化/待审/overview），不覆盖任何未保存草稿。
      const [refreshing, setRefreshing] = useState(false);
      const refreshBili = async () => {
        if (refreshing) return;
        setRefreshing(true);
        try {
          await loadAccounts();
          await Promise.allSettled([loadAutomation(), loadPending()]);
          await reload?.();
          toast?.("B站 状态已刷新", { level: "ok", source: "platform:bili:refresh" });
        } catch (e) {
          toast?.("B站 状态没刷新成功", { level: "error", source: "platform:bili:refresh", detail: String(e?.message || ""), hint: String(e?.hint || "稍后重试；仍失败可到「诊断」查看。") });
        } finally { setRefreshing(false); }
      };
      // 名单草稿（S8 真源：cfg.access.dmWhitelist / blacklist；经 setBiliPath 进外壳草稿，底部保存带 baseStamp 提交）。
      const biliAccessCfg = cfg?.access && typeof cfg.access === "object" ? cfg.access : {};
      const biliAccessAllow = Array.isArray(biliAccessCfg.dmWhitelist) ? biliAccessCfg.dmWhitelist.map(String) : [];
      const biliAccessBlock = Array.isArray(biliAccessCfg.blacklist) ? biliAccessCfg.blacklist.map(String) : [];
      const ownerMid = String(cfg?.owner?.mid ?? "").trim();
      const adminMid = String(admin?.biliMid ?? "").trim();
      // P45-R8 五面同构：B站 面的状态与骨架只读已有数据；关态不显示活动/待办（不拿残留调度/待审状态吓人）。
      let biliFaceBoard = null;
      if (biliOn) {
        const biliDoing = [
          {
            key: "schedule", tag: "调度",
            title: biliSchedulerRunning ? "生物钟在按窗口活动" : "调度未启动",
            detail: `每天最多醒 ${cfg?.night?.maxWakesPerDay ?? "—"} 次 · 窗口 ${(cfg?.night?.windows ?? []).length} 个`,
            tone: biliSchedulerRunning ? "ok" : normalizeStatusTone("off"),
          },
        ];
        if (pending.length) {
          biliDoing.push({ key: "pending", tag: "待审", title: `待审核回复 ${pending.length} 条`, detail: "先看草稿再点「发」；不会自动发", tone: "warn" });
        }
        const biliNeeds = [];
        if (!fish?.configured) biliNeeds.push({ key: "login", tag: "登录", title: "B站 还没登录", detail: "去上方「B站登录」卡扫码；主人号只读", tone: normalizeStatusTone("off") });
        if (biliPendingCommands > 0) biliNeeds.push({ key: "commands", tag: "命令", title: `待派 B站 命令 ${biliPendingCommands} 条`, detail: "主循环批准后会注入唤醒", tone: "warn" });
        if (quiet) biliNeeds.push({ key: "quiet", tag: "静默", title: "只看不说已开", detail: "当前只浏览、评分、写日记，不对外发言", tone: "" });
        const biliEvents = [];
        if (bili.generatedAt) biliEvents.push({ key: "brief", time: hhmm(new Date(bili.generatedAt).getTime()) || fmtTime(bili.generatedAt), what: `记忆简报生成 ${bili.briefChars ?? 0} 字`, tag: "记忆" });
        if (Number(biliSub.lastStartAt) > 0) biliEvents.push({ key: "start", time: hhmm(biliSub.lastStartAt), what: "B站 子系统上次启动", tag: "启动" });
        biliFaceBoard = h(FaceBoard, { doing: biliDoing, needs: biliNeeds, events: biliEvents });
      }

      // 四张状态卡（与 QQ 3 张 / 微信 3 张同骨同皮肤）：登录 / 状态 / 登录核查 / 依赖体检（原只读「B站 开关」并入头部）。
      const fishOn = fish?.configured === true;
      const checkFailed = accountCheck.fish?.ok === false || accountCheck.owner?.ok === false;
      const checkFailText = [
        accountCheck.fish?.ok === false ? `小肥鱼：${accountCheck.fish.error || accountCheck.fish.hint || "核查失败"}` : "",
        accountCheck.owner?.ok === false ? `主人：${accountCheck.owner.error || accountCheck.owner.hint || "核查失败"}` : "",
      ].filter(Boolean).join("；");
      const biliBlockedNow = biliOn && bili.blocked === true;
      const biliStatusValue = biliBlockedNow ? "记忆简报被拦截"
        : biliTruth.key === "off" ? "已关闭"
        : biliTruth.key === "error" ? "出错"
        : biliTruth.key === "unknown" ? "无法确认"
        : biliTruth.key === "running" ? "运行中"
        : biliTruth.key === "starting" ? "启动中…"
        : "已开启，还没跑起来";
      let biliStatusSub = "";
      if (!biliOn) biliStatusSub = "B站 子系统关着：不调度、不叫醒、不派新任务、不互动；调度没跑或未登录都不算出错。";
      else if (biliTruth.key === "unknown") biliStatusSub = "读不到运行态；点「重试」重新读取，不会当作正常或失败。";
      else if (biliTruth.key === "error") biliStatusSub = `原因：${biliError || "B站 调度出错"}。下一步：到「开关 → 诊断」查看或重启 DSH；仍失败可展开「详细设置 → 依赖体检」看明细。`;
      else if (biliTruth.key === "starting") biliStatusSub = "启动请求已发，等调度就绪；稍后点「重试」刷新。";
      else if (biliTruth.key === "warn") biliStatusSub = "原因：B站 子系统开着但调度还没就绪。下一步：到「开关」页查看 B站 调度与进程，或点「重试」。";
      else biliStatusSub = `互动 ${quiet ? "只看不说" : "正常"} · 记忆 ${bili.available ? `${bili.briefChars ?? 0} 字` : "还没有记忆简报"} · 生成 ${fmtTime(bili.generatedAt)}${biliBlockedNow ? " · 记忆简报被拦截：到「诊断」查看原因" : ""}`;
      const biliStatusTone = biliBlockedNow ? "bad" : biliTruth.tone;
      const biliDepsBad = biliOn && depsResult && depsResult.ok === false;
      const biliStatusBar = h(PlatformStatusGrid, { platform: "bili", label: "B站 状态卡" },
        h(StatusCard, {
          title: "B站登录",
          value: fishOn ? "已登录" : (biliOn ? "未登录" : "未配置（需自备）"),
          sub: `小肥鱼 ${fishOn ? `${fish.name || "（未取到昵称）"}（${fish.mid}）` : "未登录"} · 主人 ${owner?.configured ? `${owner.name || "（未取到昵称）"}（${owner.mid}）` : "未登录（只读）"} · 登录凭据由主人自备（扫码或手动粘贴）` + (biliOn ? "" : "；B站 子系统关着，凭据仍保留"),
          tone: !biliOn ? "" : (fishOn ? "good" : "warn"),
          actions: [h(Btn, { onClick: () => setQrFish(true), disabled: !!busy, title: biliOn ? (fishOn ? "重新扫码登录小肥鱼" : "扫码登录小肥鱼") : "B站 子系统关着：扫码只更新登录凭据，不会启动调度" }, fishOn ? "重新扫码" : "扫码登录小肥鱼")],
        }),
        h(StatusCard, {
          title: "B站 状态", value: biliStatusValue, sub: biliStatusSub, tone: biliStatusTone, error: biliStatusTone === "bad",
          actions: (biliTruth.key === "unknown" || biliTruth.key === "bad" || biliBlockedNow || biliTruth.key === "warn")
            ? [h(Btn, { kind: "qbw-btn2", onClick: () => { void reload?.(); }, disabled: !!busy, "data-status-retry": "bili" }, "重试")]
            : [],
        }, biliStatusTone === "bad" ? h(ErrorBar, {
            message: biliBlockedNow ? "B站 记忆简报警戒拦截" : `B站 状态出错：${biliError || "调度或运行态异常"}`,
            hint: biliBlockedNow ? "下一步：到「诊断 → 需要你处理」查看隐私拦截原因，处理后点「重试」。" : "下一步：展开「详细设置 → 依赖体检 / 通知测试」看明细，或到「诊断」查看；修正后点「重试」。",
            onRetry: () => { void reload?.(); }, retryText: "重试",
          }) : null),
        h(StatusCard, {
          title: "登录核查",
          value: !fishOn ? "未配置（需自备）" : (!biliOn ? "已关闭" : (checkSummary ? (checkFailed ? "核查有异常" : "登录有效") : "还没核查")),
          sub: !fishOn ? "小肥鱼账号还没登录：点「B站登录」卡的「扫码登录小肥鱼」（B站账号由主人自备）。"
            : !biliOn ? (checkSummary ? `B站 子系统关着（上次核查：${checkSummary}）；凭据仍可点「核查登录」确认是否有效。` : "B站 子系统关着；登录凭据仍保留，可点「核查登录」确认是否有效。")
            : (checkSummary ? `上次核查：${checkSummary}` : "点「核查登录」确认登录是否还有效"),
          tone: !fishOn ? "" : (checkFailed && biliOn ? "bad" : (checkSummary && biliOn && !checkFailed ? "good" : "")),
          error: Boolean(fishOn && biliOn && checkFailed),
          actions: [h(Btn, { kind: "qbw-btn2", onClick: verifyAll, disabled: !!busy || !fishOn, title: fishOn ? "向 B站 核查小肥鱼与主人号的登录是否仍有效" : "先扫码登录小肥鱼" }, "核查登录")],
        }, fishOn && biliOn && checkFailed ? h(ErrorBar, {
            message: `B站 登录核查有异常${checkFailText ? `：${checkFailText}` : ""}`,
            hint: "下一步：到「B站登录」卡重新扫码登录对应账号，然后再点「重试」。",
            onRetry: verifyAll, retryText: "重试",
          }) : null),
        h(StatusCard, {
          title: "依赖体检",
          value: !biliOn ? "已关闭" : busy === "deps" ? "体检中…" : !depsResult ? "还没体检" : (depsResult.ok ? "全部可用" : "有项不可用"),
          sub: !biliOn ? "B站 子系统关着：不检查依赖；打开并保存后可体检。"
            : busy === "deps" ? "正在检查工具链、ffmpeg、通知方式等…"
            : !depsResult ? "点「依赖体检」检查工具链、ffmpeg、通知方式等依赖是否可用。"
            : depsResult.ok ? `上次体检 ${hhmm(depsResult.at) || "刚刚"}：全部可用；依赖变更后可再体检。`
            : `原因：${depsResult.error || "有依赖不可用"}。下一步：展开「详细设置 → 依赖体检 / 通知测试」看明细，修正后点「重试体检」。`,
          tone: !biliOn ? "" : (biliDepsBad ? "warn" : (depsResult && depsResult.ok ? "good" : "")),
          actions: [h(Btn, { kind: "qbw-btn2", onClick: runDeps, disabled: !!busy || !biliOn, "data-bili-deps": "1", title: biliOn ? "检查工具链、ffmpeg、通知等依赖" : "先启用 B站 并保存" }, busy === "deps" ? "体检中…" : (biliDepsBad ? "重试体检" : (depsResult ? "重新体检" : "依赖体检")))],
        }));

      const scheduleCard = h("div", { className: "qbw-card qbw-bili-mini" },
        h("div", { className: "qbw-qq-mini-head" },
          h("h4", null, "作息窗口",
            h("span", { className: "qbw-badge" }, `${(cfg?.night?.windows ?? []).length} 个`)),
          h(HoverHint, { label: "作息说明", text: "C 模式：每个窗口至少 1 次；全天上限见详细设置「每天最多醒来」，剩余次数按该时段最近评分分配，相邻两次至少隔「最小间隔」。" })),
        h("div", { className: "qbw-hint" }, `每天最多醒 ${cfg?.night?.maxWakesPerDay ?? "—"} 次；点下面展开编辑。`),
        h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-1)" } },
          ...(cfg?.night?.windows ?? []).slice(0, 4).map((w, i) => h("div", { key: i }, `${i + 1}. ${w.start || "—"}–${w.end || "—"} · 醒 ${w.wakes ?? 1} 次`))),
        h(Section, { title: "编辑窗口", defaultOpen: false },
          h("div", { style: { padding: "var(--qbw-space-2) 0" } }, h(WindowsEditor, { value: cfg?.night?.windows, onChange: (v) => set(["night", "windows"], v) }))));

      const rejectPending = async (x) => {
        const ok = await askConfirm({
          title: "删掉这条待审草稿？",
          message: `这条草稿（回给「${x.who || "对方"}」）会从待审队列消失，不会再被发出去。`,
          hint: "删了就找不回来；想保留就先点「发」。",
          confirmText: "删除",
          danger: true,
        });
        if (ok) await pendingAct("pending-reject", x.id);
      };

      const pendingCard = h("div", { className: "qbw-card qbw-bili-mini" },
        h("div", { className: "qbw-qq-mini-head" },
          h("h4", null, "待审核",
            h("span", { className: "qbw-badge " + (!biliOn ? "" : (pending.length ? "warn" : "")) }, !biliOn ? "已关闭" : (pendingErr ? "读取失败" : `${pending.length} 条`))),
          h(HoverHint, { label: "待审核说明", text: "ta 回复别人之前，草稿先到这里；你点「发」才真正发出。队列为空时表示没有待处理的回复。" }),
          h("span", { style: { marginLeft: "auto" } },
            h(Btn, { kind: "qbw-btn2", onClick: loadPending, disabled: !!busy || !biliOn, title: biliOn ? "重新读取待审队列" : "先启用 B站 并保存" }, "刷新待审"))),
        !biliOn
          ? h("div", { className: "qbw-hint", "data-bili-pending-off": "1" }, "B站 子系统关着：待审队列暂不读取，也不会因调度或桥接没跑报错；打开上方开关并保存后再看。")
          : pendingErr
          ? h(ErrorBar, {
            message: `读不到待审草稿：${pendingErr}`,
            hint: "不能当成没有待审；点「刷新待审」重试，仍失败就重启 DSH。",
            onRetry: loadPending,
            retryText: "刷新待审",
          })
          : pending.length === 0
            ? h(EmptyState, { title: "还没有待审草稿", when: "ta 回复别人之前，草稿先到这里；你点「发」才真正发出" })
            : pending.map((x) => h("div", { key: x.id, className: "qbw-item", style: { marginTop: "var(--qbw-space-2)" } },
            h("div", null,
              h("div", { className: "qbw-label" }, `→ ${x.who || "对方"}`, h("span", { className: "qbw-badge" }, String(x.at ?? "").slice(5, 16).replace("T", " "))),
              x.src ? h("div", { className: "qbw-hint" }, `他说：${String(x.src).slice(0, 80)}`) : null,
              h("div", { className: "qbw-hint", style: { color: "var(--qbw-text)" } }, `你要回：${x.message}`)),
            h("div", { style: { display: "flex", gap: "var(--qbw-space-2)" } },
              h(Btn, { onClick: () => pendingAct("pending-approve", x.id), disabled: !!busy }, "发"),
              h(Btn, { kind: "qbw-btn2", onClick: () => rejectPending(x), disabled: !!busy }, "删")))),
        pendingMsg ? h("div", { className: pendingMsg.startsWith("✓") ? "qbw-ok" : "qbw-err" }, pendingMsg) : null);

      const quietControl = h("div", null,
        h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "0", paddingTop: "0" } },
          h("label", { className: "qbw-admin-check" },
            h("input", { type: "checkbox", className: "qbw-switch", checked: quiet, onChange: (e) => set(["interact", "enabled"], !e.target.checked) }),
            h("span", null, "只看不说（关闭评论 / 回复 / 搭话 / 动态 / 分享 / 私信）")),
          h("span", { className: "qbw-hint" }, quiet ? "当前：只浏览、评分、写日记，不对外发言。" : "当前：正常互动；勾上后不再对外发言。")),
        h(Row, { label: "只回复多少天内的评论", hint: "默认 14；0 = 不限（容易挖坟，不推荐）" },
          h("input", {
            className: "qbw-input", type: "number", min: 0, max: 365,
            value: cfg?.interact?.maxCommentAgeDays ?? 14,
            onChange: (e) => set(["interact", "maxCommentAgeDays"], Number(e.target.value) || 0),
          })));

      return h("div", { className: "qbw-bili-page" },
        // ① 统一平台头部：平台身份 + 唯一一个可编辑 B站 子系统开关（草稿）+ 本页「刷新状态」
        h(PlatformHeader, { platform: "bili", cfg: qq, set: setQqPath, overview, busy, refreshing, onRefresh: refreshBili, refreshLabel: "刷新状态" }),
        // ①.2 与 QQ / 微信 同骨的四张状态卡（B站登录 / B站 状态 / 登录核查 / 依赖体检）；只读「B站 开关」并入头部。
        biliStatusBar,
        // ①.3 P59-R13：账号归谁（只读一行 + 去角色卡设置；不改 B站 页其他结构）。
        h(BiliOwnerRow, { info: overview?.biliOwner, onOpenCharacters: () => goTab?.("characters") }),
        // ①.5 五面骨架（仅启用态）：我在做什么 / 我需要什么 / 最近事件；关态不渲染假活动。
        biliFaceBoard,
        // ② 三名单：管理员紫（与 QQ 共用真实 AdminCard 字段）/ 私信回复白名单绿 / 全渠道忽略名单红（S8 真功能）
        h("div", { className: "qbw-rw-section-title" }, "谁能用 · 三张名单",
          h(HoverHint, { label: "B站 名单说明", text: "管理员卡是 QQ 与 B站 共用的同一个人；绿卡是 B站 私信回复白名单，只约束私信回复；红卡是全渠道忽略名单（本地闸门，不改 B站 站内设置）。三张卡并排，改完点底部「保存并生效」。" })),
        h(CardGrid, { cols: 3, id: "bili-lists" },
          h(AdminCard, {
            admin, onChange: setAdmin, qqPrivate, qqAllowAll, toast,
            onDiscardContext: onAdminDiscardContext, embedded: true, defaultCollapsed: false, platform: "bili",
          }),
          h(BiliDmWhitelistCard, {
            value: biliAccessAllow, ownerMid, adminMid,
            onChange: (list) => set(["access", "dmWhitelist"], list),
          }),
          h(BiliBlacklistCard, {
            value: biliAccessBlock, ownerMid, adminMid,
            saveError: biliAccessError || null,
            onDismissSaveError: onDismissBiliAccessError,
            onRemoveConflicts: (conflicts) => {
              const drop = new Set(conflicts.map(String));
              set(["access", "blacklist"], biliAccessBlock.filter((id) => !drop.has(String(id))));
              if (typeof onDismissBiliAccessError === "function") onDismissBiliAccessError();
            },
            onChange: (list) => set(["access", "blacklist"], list),
          })),

        // ③ 一排三卡：视频分享 / 作息窗口 / 待审核
        h("div", { className: "qbw-bili-row" },
          h(QqShareSection, { qq, set: setQqPath, data: automation, busy, setBusy, toast }),
          scheduleCard,
          pendingCard),

        // ③.5 P49：看视频 —— 与上一排同宽/同间距的对称三卡（1100 下同样是 1 列）。
        withWatch ? h("div", { className: "qbw-category-title", style: { marginTop: "var(--qbw-space-1)" } }, "看视频") : null,
        withWatch ? h("div", { className: "qbw-bili-row qbw-p49-row" },
          h(BiliStoryboardCard, { onOpenDetail: openDetail }),
          h(BiliWatchSettingsCard, { cfg, set, busy, setBusy, toast }),
          h(BiliLocalVideosCard, { busy, setBusy, toast })) : null,

        withWatch ? h("div", { className: "qbw-category-title", style: { marginTop: "var(--qbw-space-1)" } }, "观看历史") : null,
        withWatch ? h(WatchTab, { busy, setBusy, onOpenDetail: openDetail }) : null,

        // 提示词入口放「详细设置」组头，不再单独一张卡、一行一个按钮。
        h(AdvancedSettings, {
          title: "详细设置",
          note: "口味权重、凭据与全部 B站 参数；B站 的提示词段已移到「角色卡 → 提示词注入」",
          actions: goTab ? h(Btn, { kind: "qbw-btn3", onClick: () => goTab("characters") }, "改提示词") : null,
        },
          h(Module, { title: "互动总开关", note: "大肥鱼不要评论：打开「只看不说」即可", risk: "med", defaultOpen: true },
            quietControl),
          h(FieldGroups, { groups, cfg, set, onSave, categories: BILI_ADV_CATEGORIES }),
          h(Module, { title: "同类保护", note: "已移到「系统 → 同类保护」", risk: "low", defaultOpen: false },
            h("div", { className: "qbw-hint" }, "判定阈值、聚拢/点赞参数、最近检查与风控冷却都在那一页；这里只留入口。"),
            h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
              h(Btn, { onClick: () => { if (goTab) goTab("same-account"); } }, "打开同类保护"))),
          h(Module, { title: "口味权重 / 一键抓取", note: "每个偏好 0~5 权重；也能从 B站 观看历史/收藏夹抓候选词", risk: "med", defaultOpen: false },
            h(TasteEditor, { cfg, set, toast })),
          h(Module, { title: "今日自动化用量", note: "评论 / 回复 / 搭话 / 动态 / 分享的今日用量", risk: "low", defaultOpen: false },
            h(AutomationCard, { data: automation, onRefresh: loadAutomation, busy })),
          h(Module, { title: "手动粘贴凭据（备用）", note: "只在 Edge 不可用 / 扫码失败时用", risk: "high", defaultOpen: false },
            h("div", { className: "qbw-list" },
              h("input", { className: "qbw-input", placeholder: "SESSDATA", value: cookie.sessdata, onChange: (e) => setCookie((s) => ({ ...s, sessdata: e.target.value })) }),
              h("input", { className: "qbw-input", placeholder: "bili_jct", value: cookie.bili_jct, onChange: (e) => setCookie((s) => ({ ...s, bili_jct: e.target.value })) }),
              h("input", { className: "qbw-input", placeholder: "buvid3（可空）", value: cookie.buvid3, onChange: (e) => setCookie((s) => ({ ...s, buvid3: e.target.value })) }),
              h(Btn, { kind: "qbw-btn2", onClick: saveCookie, disabled: !!busy || !cookie.sessdata || !cookie.bili_jct }, "写入凭据"),
              cookieMsg ? h("div", { className: cookieMsg.startsWith("✓") ? "qbw-ok" : "qbw-err" }, cookieMsg) : null)),
          h(Module, { title: "依赖体检 / 通知测试", note: "工具链、ffmpeg、通知方式", risk: "low", defaultOpen: false },
            h("div", { className: "qbw-actions", style: { borderTop: "none", marginTop: "0", paddingTop: "0" } },
              h(Btn, { kind: "qbw-btn2", onClick: runDeps, disabled: !!busy }, busy === "deps" ? "体检中…" : "依赖体检"),
              h(Btn, { kind: "qbw-btn2", onClick: testNotify, disabled: !!busy }, "发条通知测试")),
            deps ? h("div", { className: "qbw-out", style: { marginTop: "var(--qbw-space-2)" } }, deps) : null),
          h("div", { className: "qbw-hint" },
            "B站参数写入 ", h("code", { className: "qbw-code" }, overview?.paths?.biliConfig || "当前实际配置文件（见「诊断 → 路径」）"),
            "；cookie 永不回显。人设卡在「角色」页统一编辑。")),

        qrFish ? h(BiliQrModal, {
          target: "fish",
          onClose: () => setQrFish(false),
          onConfirmed: async (account) => {
            setCookieMsg(`✓ 已绑定 ${account.name || account.mid}（${account.mid}）`);
            await loadAccounts();
            await verifyAccount("fish");
            await reload();
          },
        }) : null,

        detailItem ? h(WatchDetailDrawer, { item: detailItem, onClose: closeDetail }) : null);
    }

    // ── 人格卡编辑器（嵌在「角色」页里，不再单开「人设」标签）──────────────
    // 用户反馈「人设 / 角色」两个栏目重复：角色包和人格卡本来就是同一件事的两面。
    // 现在只有一个「角色」页：上面切角色，下面直接编辑当前角色的人格卡。
