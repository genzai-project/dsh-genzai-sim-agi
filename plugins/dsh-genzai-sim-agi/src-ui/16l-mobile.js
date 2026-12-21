/* ============================================================================
 * 16l-mobile —— 系统 → 手机端（P57-R15 重做：四块 + 一条紧凑更新行）
 *
 * 定位：手机端是「她的房间」的第二窗口，电脑端这页只管**房间开门与门禁**：
 *   ① 房间总开关（启用/禁用、端口、只允许我的设备、出门连接、最近一次启动错误）
 *   ② 我的设备（配对码二维码 + 复制链接、6 位确认码、改名/撤销/全部踢出、安卓壳更新行）
 *   ③ 安全检查（一键自检、最近事件摘要、去「安全与隐私」）
 *   ④ 大白话说明（在家怎么连 / 出门怎么连 / 出问题怎么办 / 隐私说明）
 * 高级参数（图片上限/回话静默窗/保留期等）收进底部折叠，默认不出现。
 *
 * 约定：
 *   · 二维码用 `data:image/svg+xml;base64,...` 的 <img>，**不 innerHTML 注入 SVG**；
 *   · 响应里没有 secret/token/路径；页面也不把 secret 存进状态；二维码链接只放 qr.url；
 *   · pending 只可能 0–1 行（R4 单票）；「重新生成会取消未确认的配对」写进文案；
 *   · 网关默认关闭：关闭时设备/身份/审计不读盘，页面显示空状态而不是报错；
 *   · 保留原有真实动作（启停/生成/确认/撤销/全部踢出/改端口/测试连接），不新增危险动作。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接，排在 17-app.js 之前。
 * ========================================================================== */

    /** 高级参数（默认折叠）：端口在「房间总开关」里，不放这里。 */
    const MOBILE_SETTING_FIELDS = [
      { key: "pairingWindowSec", label: "配对码有效期（秒）", hint: "60–3600；过期要重新生成", min: 60, max: 3600 },
      { key: "maxDevices", label: "最多配对设备", hint: "1–8；撤销一台才腾名额", min: 1, max: 8 },
      { key: "imageMaxBytes", label: "单张图片上限（字节）", hint: "默认 20971520（20MB）；最大 25165824（24MB）；手机默认发原图", min: 65536, max: 25165824 },
      { key: "replyWindowMs", label: "回话静默窗（毫秒）", hint: "默认 3000（3 秒）；1000–10000；窗内连发合并成一轮（QQ 不受影响）", min: 1000, max: 10000 },
      { key: "uploadRetentionDays", label: "手机发来的图片保留（天）", hint: "只清理手机上传图片的按日归档", min: 1, max: 3650 },
      { key: "outboxRetentionDays", label: "ta 发到手机的图片保留（天）", hint: "离线补发用", min: 1, max: 3650 },
      { key: "auditRetentionDays", label: "手机审计保留（天）", hint: "审计记录按约 512KB 分段保留", min: 1, max: 3650 },
    ];

    const MOBILE_DEVICE_STATE = { active: "已配对", pending: "待确认", revoked: "已撤销" };

    /** 审计动作 → 人话（只显示动作/结果/时间，不显示正文与 IP）。 */
    const MOBILE_AUDIT_LABELS = {
      "pair-code": "生成配对码",
      pair: "手机请求配对",
      "pair-confirm": "确认配对",
      "pair-cancel": "取消配对",
      "mobile-session": "手机连上",
      "mobile-envelope": "加密消息",
      upload: "收到图片",
      "works-download": "手机看作品",
      "mobile-revoke": "踢出设备",
      "mobile-revoke-all": "全部踢出",
      "mobile-remove": "彻底移除设备",
      "mobile-rename": "设备改名",
      "mobile-peer-reject": "拒绝陌生对端",
      "mobile-control": "手机控制",
      "mobile-outbox": "ta 发图到手机",
      "mobile-rekey": "换会话钥匙",
    };

    const MOBILE_HOME_STEPS = [
      "手机和电脑连同一个 Wi-Fi（访客网络/公寓网可能互相隔离）。",
      "在这页点「打开房间」，第一次 Windows 会弹防火墙，选「允许专用网络」。",
      "点「生成配对码」：手机相机扫二维码会用浏览器打开；要装 App 就点「复制链接」，发到手机后在 App 里粘贴。",
      "手机上出现 6 位码，和「待确认」里的码一致才点「确认配对」。",
    ];

    const MOBILE_REMOTE_STEPS = [
      "电脑和手机各装 Tailscale，登录同一个账号（本插件不打包、不自动登录）。",
      "打开房间，再打开「出门连接」；「允许 Tailscale」保持勾选。",
      "手机用这里的出门地址（100.x 或 fd7a:…）打开，不要用公网 IP。",
      "关掉出门连接就立刻回到只允许家里局域网；公网地址始终拒绝。",
    ];

    const MOBILE_TROUBLE = [
      ["手机打不开 /m/", "同一 Wi-Fi？防火墙放行 3199？房间开了没？点「测试连接」。"],
      ["扫码后一直待确认", "电脑端有没有显示 6 位码？两端一致吗？5 分钟过了就重新生成。"],
      ["出门连不上", "两台设备的 Tailscale 都登录同一账号并在线？出门连接开了吗？用的是 100.x / fd7a:… 地址？"],
      ["在家正常、出门 403", "出门连接没开，或「允许 Tailscale」没勾；公网地址本来就必须拒绝。"],
      ["发图失败", "只支持 jpg/png/webp/gif，且不超过设置的图片上限（默认 20MB）；压缩失败可重试。"],
      ["被踢后仍看到旧消息", "手机还没联网；联网收到签名通知才会清本地缓存。"],
    ];

    const MOBILE_PRIVACY_SUMMARY = "只在你配对过的手机上才能找到 ta；出门连接走加密房间，公网对端一律拒绝。";
    const MOBILE_PRIVACY_DETAIL = [
      ["电脑看得到", "手机发来的消息与图片（和电脑控制台同一条主循环）、设备名、最后在线时间、手机端事件（动作/结果/时间）。不记 IP 原文，也看不到手机相册/通讯录。"],
      ["手机存什么", "设备钥匙和聊天缓存在手机浏览器的 IndexedDB；系统锁（指纹/面容）在安卓 App 右上角齿轮里开，电脑端不远程改，也不读、不存生物数据。"],
      ["系统锁", "系统锁（指纹/面容）是安卓 App 本机的开关，在手机右上角齿轮里设置；电脑端只说明，不远程改。"],
    ].map(([question, answer]) => `${question}：${answer}`).join(" ");

    function mobileQrDataUrl(svg) {
      const text = String(svg || "");
      if (!text) return "";
      try {
        if (typeof btoa === "function") return `data:image/svg+xml;base64,${btoa(text)}`;
      } catch {}
      // 兜底（无 btoa 的环境）：仍只放进 <img>，不注入 HTML。
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`;
    }

    function mobileRemain(expiresAt, nowMs) {
      const end = new Date(String(expiresAt || "")).getTime();
      if (!Number.isFinite(end)) return 0;
      return Math.max(0, Math.ceil((end - nowMs) / 1000));
    }

    function mobileFormatSize(bytes) {
      const n = Number(bytes);
      if (!Number.isFinite(n) || n <= 0) return "—";
      if (n >= 1024 * 1024) return `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;
      if (n >= 1024) return `${Math.round(n / 1024)} KB`;
      return `${Math.round(n)} B`;
    }

    function mobileShortSha(sha) {
      const text = String(sha || "").toLowerCase();
      return /^[0-9a-f]{64}$/.test(text) ? text.slice(0, 12) : "";
    }

    function mobileAuditLabel(action) {
      const key = String(action || "").trim();
      return MOBILE_AUDIT_LABELS[key] || key || "事件";
    }

    // P57-R18-fix1：手机重连时服务端会换一把会话钥匙（旧的被替换/过期），审计里是 ok:false 的
    // MOBILE_SESSION_REPLACED / MOBILE_SESSION_EXPIRED。这是正常的「换新」，不是故障；
    // 照「失败」显示会让主人以为手机端坏了。单独给中性徽标。
    const MOBILE_AUDIT_NEUTRAL_CODES = Object.freeze(["MOBILE_SESSION_REPLACED", "MOBILE_SESSION_EXPIRED"]);

    function mobileAuditBadge(event) {
      if (event?.ok === true) return { tone: "ok", text: "成功" };
      const code = String(event?.code || "").trim();
      if (MOBILE_AUDIT_NEUTRAL_CODES.includes(code)) return { tone: "", text: "已换新" };
      return { tone: "warn", text: "失败" };
    }

    function mobileCopyText(text, toast, okText) {
      const value = String(text || "").trim();
      if (!value) return false;
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(value);
          if (typeof toast === "function") toast(okText || "已复制");
          return true;
        }
      } catch {}
      return false;
    }

    function MobileBadge({ tone, children }) {
      return h("span", { className: "qbw-badge " + (tone || "") }, children);
    }

    function MobileCard({ title, badge, children, actions, className }) {
      return h("div", { className: "qbw-mobile-card" + (className ? ` ${className}` : "") },
        h("div", { className: "qbw-mobile-card-head" },
          h("h4", null, title, badge ? h(MobileBadge, { tone: badge.tone }, badge.text) : null),
          actions ? h("div", { className: "qbw-mobile-card-actions" }, ...actions) : null),
        children);
    }

    function MobileLine({ label, value }) {
      return h("div", { className: "qbw-mobile-line" },
        h("span", null, label),
        h("span", null, value == null || value === "" ? "—" : value));
    }

    function MobileSwitch({ checked, onChange, disabled, label, hint, children }) {
      return h("label", { className: "qbw-mobile-switch" },
        h("input", {
          type: "checkbox",
          checked: checked === true,
          disabled: disabled === true,
          onChange: (event) => onChange?.(event.target.checked),
        }),
        h("span", { className: "qbw-mobile-switch-main" },
          h("span", { className: "qbw-mobile-switch-label" }, label,
            hint ? h(HoverHint, { text: hint }) : null),
          children ? h("span", { className: "qbw-mobile-switch-hint" }, children) : null));
    }

    /** 一键自检的五行（纯函数；只读已加载的数据，不发请求）。 */
    function mobileCheckRows(data) {
      const settings = data?.settings ?? {};
      const audit = Array.isArray(data?.audit) ? data.audit : [];
      const identity = data?.identity ?? null;
      const enabled = data?.enabled === true;
      const running = data?.running === true;
      const mode = data?.gatewayMode === "remote" ? "remote"
        : data?.gatewayMode === "home" ? "home"
          : data?.gatewayMode === "off" ? "off"
            : (enabled ? "home" : "off");
      const rejected = audit.filter((event) => event?.action === "mobile-peer-reject");
      const lastAudit = audit.length ? audit[audit.length - 1] : null;
      const keyValue = !identity
        ? "还没生成（配对后生成）"
        : `${identity.encrypted ? "Windows DPAPI 加密" : "文件权限收紧（未加密）"}${identity.fingerprint ? ` · 指纹 ${String(identity.fingerprint).slice(0, 8)}` : ""}`;
      return [
        {
          key: "room",
          label: "房间状态",
          value: !enabled ? "关着（默认）" : running ? (mode === "remote" ? "开着 · 出门" : "开着 · 在家") : "开着但没在监听",
          tone: enabled ? (running ? "ok" : "warn") : "",
        },
        {
          key: "public",
          label: "公网对端",
          value: settings.allowPublicPeer === false ? "一律拒绝（固定）" : "未确认（按代码固定拒绝）",
          tone: "ok",
        },
        {
          key: "reject",
          label: "最近被拒对端",
          value: rejected.length ? `${rejected.length} 次（最近 20 条审计里）` : "0 次",
          tone: rejected.length ? "warn" : "ok",
        },
        {
          key: "audit",
          label: "审计记录",
          value: lastAudit ? `${audit.length} 条，最近 ${fmtTime(lastAudit.at)}` : "还没有（没发生过事件）",
          tone: audit.length ? "ok" : "",
        },
        {
          key: "keys",
          label: "证书与钥匙",
          value: keyValue,
          tone: identity ? (identity.encrypted ? "ok" : "warn") : "",
        },
      ];
    }

    function MobileTab({ toast, goTab }) {
      useStyleOnce();
      const [data, setData] = useState(null);
      const [err, setErr] = useState("");
      const [busy, setBusy] = useState("");
      const [qr, setQr] = useState(null);
      const [draft, setDraft] = useState(null);
      const [nowMs, setNowMs] = useState(Date.now());
      const [testResult, setTestResult] = useState(null);
      const [check, setCheck] = useState(null);
      const [renameId, setRenameId] = useState("");
      const [renameDraft, setRenameDraft] = useState("");
      // P65-R12：作品回收站/分组最小卡（独立接口；旧宿主没有时保持 null，不拖垮整页）。
      const [works, setWorks] = useState(null);

      const load = useCallback(async () => {
        try {
          const res = await api("/mobile");
          setData(res);
          setDraft((prev) => (prev == null ? res?.settings ?? null : prev));
          setErr("");
          try {
            const worksRes = await api("/mobile-works");
            setWorks(worksRes?.ok === false ? null : worksRes);
          } catch {
            setWorks(null);
          }
          return res;
        } catch (error) {
          setErr(String(error?.message || "读取手机端状态失败") + (error?.hint ? ` · ${error.hint}` : ""));
          return null;
        }
      }, []);
      useEffect(() => { load(); }, [load]);
      useEffect(() => {
        const timer = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(timer);
      }, []);
      // P56-fix2：手机扫码后电脑页自动更新（待确认/设备/最后在线），不用手动刷新。
      // load 本身不置 busy，不会闪 spinner；页面隐藏时停轮询。
      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
          load();
        }, 2000);
        return () => clearInterval(timer);
      }, [load]);

      const post = useCallback(async (action, extra = {}) => {
        setBusy(action);
        setErr("");
        try {
          const res = await api("/mobile", { method: "POST", body: { action, ...extra } });
          if (res?.ok === false) {
            const error = new Error(String(res.error || "操作失败"));
            error.hint = String(res.hint || "");
            throw error;
          }
          setData(res);
          if (res?.settings) setDraft(res.settings);
          if (action === "pair" || action === "regen") {
            setQr({ svg: res.svg, url: res.url, expiresAt: res.expiresAt });
          }
          if (action === "disable") setQr(null);
          if (action === "test") setTestResult({ reachable: res.reachable === true, url: res.url });
          if (typeof toast === "function") {
            const text = action === "enable" ? "房间已打开"
              : action === "disable" ? "房间已关掉"
                : action === "revoke-all" ? "已全部踢出"
                  : action === "rename" ? "名字已改"
                    : action === "revoke" ? "已撤销这台设备"
                      : action === "remove" ? "已彻底移除这台设备"
                        : "已保存";
            toast(text);
          }
          return res;
        } catch (error) {
          setErr(String(error?.message || "操作失败") + (error?.hint ? ` · ${error.hint}` : ""));
          return null;
        } finally {
          setBusy("");
        }
      }, [toast]);

      // P65-R12：桌面作品库最小动作（还原一条/全部还原/清空；清空要二次确认）。
      const postWorks = async (action, extra = {}) => {
        setBusy(`works-${action}`);
        setErr("");
        try {
          const res = await api("/mobile-works", { method: "POST", body: { action, ...extra } });
          if (res?.ok === false) {
            const error = new Error(String(res.error || "作品操作失败"));
            error.hint = String(res.hint || "");
            throw error;
          }
          if (typeof toast === "function") {
            toast(action === "restore-all" ? "已全部还原" : action === "restore" ? "已还原" : "回收站已清空");
          }
          await load();
        } catch (error) {
          setErr(String(error?.message || "作品操作失败") + (error?.hint ? ` · ${error.hint}` : ""));
        } finally {
          setBusy("");
        }
      };

      const worksRecent = Array.isArray(works?.recent) ? works.recent : [];
      const settings = draft ?? data?.settings ?? {};      const enabled = data?.enabled === true;
      const running = data?.running === true;
      const devices = Array.isArray(data?.devices) ? data.devices : [];
      const pending = Array.isArray(data?.pending) ? data.pending : [];
      const audit = Array.isArray(data?.audit) ? data.audit : [];
      const lanUrls = Array.isArray(data?.lanUrls) ? data.lanUrls : [];
      const tailnetUrls = Array.isArray(data?.tailnetUrls) ? data.tailnetUrls : [];
      const mode = data?.gatewayMode === "remote" ? "remote"
        : data?.gatewayMode === "home" ? "home"
          : data?.gatewayMode === "off" ? "off"
            : (enabled ? "home" : "off");
      const modeText = mode === "remote"
        ? "出门（已允许 Tailscale）"
        : mode === "home" ? "在家（只局域网）" : "未开";
      const warnings = Array.isArray(data?.warnings) ? data.warnings : [];
      const identity = data?.identity ?? null;
      const counts = data?.deviceCounts ?? {};
      const app = data?.app ?? null;
      const remoteOn = settings.remote?.enabled === true;
      const allowTailnet = settings.remote?.allowTailnet !== false;
      const remain = mobileRemain(qr?.expiresAt, nowMs);
      const qrExpired = Boolean(qr?.svg) && remain <= 0;
      const lanUrl = lanUrls[0] || "";
      const tailnetUrl = tailnetUrls[0] || "";
      // P65-R15：电脑端只读探测结果（未注入/旧宿主为 null）。
      const tailscale = data?.tailscale ?? null;
      const tailscaleAddress = Array.isArray(tailscale?.addresses) ? String(tailscale.addresses[0] || "") : "";
      const tailscaleUrl = tailnetUrl || (tailscaleAddress
        ? `http://${tailscaleAddress.includes(":") ? `[${tailscaleAddress}]` : tailscaleAddress}:${settings.port || 3199}/m/`
        : "");
      const tailscaleText = !tailscale
        ? "读不到检测结果（重启 DSH 后再看）"
        : !tailscale.installed
          ? "电脑上还没装 Tailscale"
          : !tailscale.running
            ? "装了，但 Tailscale 没在运行"
            : !tailscale.loggedIn
              ? "装了，但还没登录"
              : `已登录${tailscaleAddress ? ` · ${tailscaleAddress}` : ""}`;
      const preferredUrl = remoteOn && tailscaleUrl ? tailscaleUrl : (lanUrl || tailscaleUrl);
      const appUrl = app ? String((mode === "remote" && app.tailnetUrl) || app.url || app.tailnetUrl || "") : "";
      const checkRows = check?.rows ?? mobileCheckRows(data);
      const recentAudit = audit.slice(-6).reverse();

      const setField = (key, value) => setDraft((prev) => ({ ...(prev ?? {}), [key]: value }));

      const saveSettings = useCallback((next) => post("settings", { settings: next }), [post]);

      const savePort = () => {
        const next = { ...(settings ?? {}), port: Number(settings.port) || 0 };
        saveSettings(next);
      };

      const toggleRemote = (key, value) => {
        const next = {
          ...(settings ?? {}),
          remote: { ...(settings.remote ?? {}), [key]: value },
        };
        saveSettings(next);
      };

      const runCheck = async () => {
        setBusy("check");
        const fresh = await load();
        setBusy("");
        setCheck({ at: Date.now(), rows: mobileCheckRows(fresh ?? data) });
        if (typeof toast === "function") toast("自检完成");
      };

      const startRename = (device) => {
        setRenameId(String(device.id));
        setRenameDraft(String(device.name || ""));
      };
      const commitRename = async () => {
        const name = String(renameDraft || "").trim();
        if (!name) return;
        const res = await post("rename", { deviceId: renameId, name });
        if (res?.ok !== false) setRenameId("");
      };

      const actions = {
        enable: () => post("enable"),
        disable: async () => {
          const ok = await askConfirm({
            title: "关掉房间？",
            message: "关掉房间后手机端立即离线；设备记录保留，下次打开还要重新监听。",
            confirmText: "关掉房间",
            danger: true,
          });
          if (ok) await post("disable");
        },
        pair: () => post(qr?.svg ? "regen" : "pair"),
        test: () => post("test"),
        revokeAll: async () => {
          const ok = await askConfirm({
            title: "全部踢出？",
            message: "全部踢出后所有手机都要重新配对；已配对的设备记录会变成已撤销。",
            hint: "想只踢一台，就在下面那台设备上点「撤销」。",
            confirmText: "全部踢出",
            danger: true,
          });
          if (ok) await post("revoke-all");
        },
      };

      if (!data && !err) {
        return h("div", { className: "qbw-mobile-page" },
          h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "读取手机端状态…")));
      }
      if (!data && err) {
        return h("div", { className: "qbw-mobile-page" },
          h(ErrorBar, {
            message: err,
            hint: "检查 DSH 是否在运行；稍等再点「重试」。",
            onRetry: load,
            retryText: "重试",
          }));
      }

      const stateText = !enabled ? "关闭" : running ? "监听中" : "已打开未监听";
      const stateTone = !enabled ? "" : running ? "ok" : "warn";

      return h("div", { className: "qbw-mobile-page" },
        err
          ? h(ErrorBar, {
            message: err,
            hint: "点「重试」重新读取；操作失败可以再点一次。",
            onRetry: load,
            retryText: "重试",
          })
          : null,

        h("div", { className: "qbw-mobile-grid" },
          // ① 房间总开关
          h(MobileCard, {
            title: "房间总开关",
            badge: { tone: stateTone, text: stateText },
            actions: [
              h(Btn, {
                key: "toggle",
                kind: enabled ? "qbw-btn2" : "qbw-btn",
                onClick: enabled ? actions.disable : actions.enable,
                disabled: !!busy,
              }, enabled ? "关掉房间" : "打开房间"),
            ],
          },
            h(MobileLine, { label: "默认状态", value: "默认关着；只在你打开后才监听" }),
            h("div", { className: "qbw-mobile-portrow" },
              h("span", null, "端口"),
              h("input", {
                className: "qbw-input qbw-mobile-port",
                type: "number",
                min: 1024,
                max: 65535,
                value: settings.port ?? "",
                onChange: (event) => setField("port", Number(event.target.value) || 0),
              }),
              h(Btn, {
                kind: "qbw-btn2",
                onClick: savePort,
                disabled: !!busy || Number(settings.port) === Number(data?.port),
              }, busy === "settings" ? "保存中…" : "保存端口")),
            h(MobileLine, { label: "门禁", value: "只允许我的设备" }),
            h("div", { className: "qbw-hint" },
              "配对过的手机才进得来；公网地址一律拒绝，没有多人入口。"),
            h(MobileLine, { label: "现在在哪", value: modeText }),
            h("div", { className: "qbw-mobile-subtitle" }, "出门连接"),
            h(MobileSwitch, {
              checked: remoteOn,
              onChange: (value) => toggleRemote("enabled", value),
              disabled: !!busy,
              label: "允许出门连接（Tailscale）",
              hint: "打开后额外放行 Tailscale 的 100.64.0.0/10 与 fd7a:115c:a1e0::/48；公网 IPv4/IPv6 仍一律拒绝。关掉立刻回到只局域网。",
            }, remoteOn ? "已打开：手机在 Tailscale 里就能连" : "关着：只允许家里的局域网"),
            h(MobileSwitch, {
              checked: allowTailnet,
              onChange: (value) => toggleRemote("allowTailnet", value),
              disabled: !!busy || !remoteOn,
              label: "只放行 Tailscale 地址段",
              hint: "默认开。关掉后即使打开了出门连接，也只认局域网地址。",
            }),
            h(MobileLine, { label: "在家地址", value: lanUrl || "没找到局域网地址（检查 Wi-Fi/网线）" }),
            h(MobileLine, {
              label: "出门地址",
              value: tailscaleUrl || (remoteOn ? "没检测到 Tailscale 地址（电脑上没装/没登录）" : "出门连接关着"),
            }),
            // P65-R18-fix16：配对用的公网地址（Funnel/隧道/服务器）；留空 = 局域网。
            h("label", { className: "qbw-mobile-field" },
              h("span", null, "配对用的出门地址（可留空）"),
              h("input", {
                className: "qbw-input",
                type: "url",
                value: settings.publicUrl ?? "",
                placeholder: "https://example-tailnet.ts.net/m/",
                onChange: (event) => setField("publicUrl", event.target.value),
              }),
              h("div", { className: "qbw-hint" },
                "填了就用它生成配对二维码/链接（Tailscale Funnel、隧道或服务器地址）；留空用局域网。改完保存，再点「生成配对码」。")),
            h("div", { className: "qbw-mobile-actions-row" },
              h(Btn, {
                kind: "qbw-btn2",
                disabled: !!busy,
                onClick: () => saveSettings({ ...(settings ?? {}), publicUrl: String(settings.publicUrl ?? "").trim() }),
              }, "保存出门地址")),
            // P65-R15：只读检测行（在「出门连接」旁；安装/登录仍由主人自己做，代码不打包不自动装）。
            h(MobileLine, { label: "Tailscale 检测", value: tailscaleText }),
            tailscale?.hint ? h("div", { className: "qbw-hint" }, tailscale.hint) : null,
            tailscale && !tailscale.installed
              ? h("div", { className: "qbw-hint" },
                "安装（不自动装、不自动登录）：",
                h("a", { href: "https://tailscale.com/download", target: "_blank", rel: "noreferrer" }, "tailscale.com/download"),
                " 下载 Windows 版；手机装安卓版并在两边登录同一个账号。装好后回到这页刷新。")
              : null,
            tailscale && tailscale.installed && !tailscale.loggedIn
              ? h("div", { className: "qbw-hint" },
                "登录：点任务栏的 Tailscale 图标登录（和手机同一个账号）；等出现 100.x 地址后点「刷新状态」。")
              : null,
            tailscale?.loggedIn && !tailscaleUrl
              ? h("div", { className: "qbw-hint" }, "已登录但还没拿到地址：等几秒刷新；地址只在本机页面显示，不写审计。")
              : null,
            h("div", { className: "qbw-mobile-actions-row" },
              h(Btn, {
                kind: "qbw-btn3",
                disabled: !preferredUrl,
                onClick: () => mobileCopyText(preferredUrl, toast, "地址已复制"),
              }, "复制地址"),
              h(Btn, {
                kind: "qbw-btn3",
                disabled: !tailscaleUrl,
                onClick: () => mobileCopyText(tailscaleUrl, toast, "出门地址已复制"),
              }, "复制出门地址")),
            data?.lastError ? h("div", { className: "qbw-mobile-warn" }, `最近一次启动错误：${data.lastError}`) : null,
            h("div", { className: "qbw-hint" },
              "手机和电脑要连同一个 Wi-Fi；访客网络/公寓网可能互相隔离。打开房间只影响手机端，不动主循环和 QQ。")),

          // ② 我的设备
          h(MobileCard, {
            title: "我的设备",
            badge: { text: `${Number(counts.active) || 0} / ${settings.maxDevices || 8}` },
            actions: [
              h(Btn, {
                key: "pair",
                kind: "qbw-btn2",
                onClick: actions.pair,
                disabled: !!busy || !enabled,
              }, qr?.svg ? "重新生成" : "生成配对码"),
              h(Btn, {
                key: "revoke-all",
                kind: "qbw-btn3",
                disabled: !!busy || !enabled || devices.length === 0,
                onClick: actions.revokeAll,
              }, "全部踢出"),
            ],
          },
            !enabled
              ? h("div", { className: "qbw-hint" }, "房间关着时不能配对，也读不到设备列表；先点「打开房间」。")
              : null,
            qr?.svg
              ? h("div", { className: "qbw-mobile-qr" },
                h("img", {
                  src: mobileQrDataUrl(qr.svg),
                  alt: "手机配对二维码",
                  width: 220,
                  height: 220,
                }),
                h("div", { className: "qbw-mobile-qr-side" },
                  h(MobileLine, { label: "手机扫这个码", value: qr.url || lanUrl }),
                  h(MobileLine, { label: "剩余", value: qrExpired ? "已过期，重新生成" : `${remain} 秒` }),
                  h("div", { className: "qbw-mobile-actions-row" },
                    h(Btn, {
                      kind: "qbw-btn3",
                      disabled: !qr?.svg,
                      onClick: async () => {
                        try {
                          // P57-R18-fix1：复制的是带 #pair= 的一次性链接（主人显式点击才取），
                          // 发到手机上粘进 App 的「粘贴电脑上的配对链接」。
                          const res = await api("/mobile", { method: "POST", body: { action: "pair-link" } });
                          if (res?.ok === false) throw new Error(String(res.error || "配对链接不可用"));
                          mobileCopyText(String(res?.url || ""), toast, "配对链接已复制：发到手机，在 App 里粘贴");
                        } catch (error) {
                          setErr(String(error?.message || "复制配对链接失败") + (error?.hint ? ` · ${error.hint}` : ""));
                        }
                      },
                    }, "复制链接")),
                  h("div", { className: "qbw-hint" },
                    "手机相机扫码会用浏览器打开；要装 App，点「复制链接」发到手机，在 App 里粘贴配对。打开后比对 6 位确认码，在下面「待确认」里一致再点确认。"),
                  qrExpired
                    ? h("div", { className: "qbw-mobile-warn" }, "这个码过期了；点「重新生成」会取消未确认的配对。")
                    : null))
              : h("div", { className: "qbw-hint qbw-mobile-qr-empty" },
                !enabled ? "先打开房间。"
                  : pending.length ? "新设备扫码后会出现在下面「待确认」，比对 6 位码再点确认。"
                    : "点「生成配对码」会出一张 5 分钟有效的一次性二维码。"),
            h("div", { className: "qbw-hint" }, "重新生成会取消未确认的配对；secret 只在二维码和「复制链接」里出现（主人显式复制），页面不保存、审计不记。"),
            h("div", { className: "qbw-mobile-subtitle" }, `待确认（${pending.length}）`),
            pending.length === 0
              ? h(EmptyState, { title: "还没有待确认的设备", when: "新设备扫码后会先出现在这里；5 分钟内和你核对 6 位码，再点「确认配对」" })
              : pending.map((item) => h("div", { className: "qbw-mobile-pending", key: item.id },
                h("div", { className: "qbw-mobile-pending-main" },
                  h("strong", null, item.name || "未命名设备"),
                  h("span", { className: "qbw-hint" }, item.expiresAt ? `有效期到 ${fmtTime(item.expiresAt)}` : "")),
                h("div", { className: "qbw-mobile-pending-code", title: "和手机上显示的 6 位码比对" },
                  item.pairCode || "------"),
                h("div", { className: "qbw-mobile-card-actions" },
                  h(Btn, { kind: "qbw-btn2", disabled: !!busy || !item.pairCode, onClick: () => post("confirm-pair", { deviceId: item.id }) }, "确认配对"),
                  h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => post("cancel-pair", { deviceId: item.id }) }, "取消")))),
            h("div", { className: "qbw-mobile-subtitle" }, `设备（${devices.length}）`),
            devices.length === 0
              ? h(EmptyState, {
                title: enabled ? "还没有已配对的设备" : "房间关着，读不到设备列表",
                when: enabled ? "先在上面点「生成配对码」，手机扫码并确认后会出现在这里" : "点「打开房间」后才能配对和查看设备",
              })
              : h("div", { className: "qbw-mobile-devices" },
                devices.map((device) => {
                  const stateTextOf = MOBILE_DEVICE_STATE[device.state] || device.state;
                  const onlineText = device.state === "active" && !device.revokedAt
                    ? (device.online ? "在线" : "离线")
                    : stateTextOf;
                  return renameId === device.id
                    ? h("div", { className: "qbw-mobile-device qbw-mobile-device-rename", key: device.id },
                      h("input", {
                        className: "qbw-input",
                        maxLength: 40,
                        value: renameDraft,
                        placeholder: "给这台设备起个名字",
                        onChange: (event) => setRenameDraft(event.target.value),
                      }),
                      h("div", { className: "qbw-mobile-card-actions" },
                        h(Btn, { kind: "qbw-btn2", disabled: !!busy || !String(renameDraft).trim(), onClick: commitRename }, "保存"),
                        h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => setRenameId("") }, "取消")))
                    : h("div", { className: "qbw-mobile-device", key: device.id },
                      h("div", { className: "qbw-mobile-device-main" },
                        h("span", { className: "qbw-mobile-dot" + (device.online ? " on" : ""), title: device.online ? "在线" : "离线" }),
                        h("strong", null, device.name || "未命名设备"),
                        h(MobileBadge, { tone: device.state === "active" ? "ok" : device.state === "revoked" ? "warn" : "" }, onlineText),
                        h("span", { className: "qbw-hint" },
                          `最后在线：${device.lastSeenAt ? fmtTime(device.lastSeenAt) : "还没连过"}`)),
                      h("div", { className: "qbw-mobile-card-actions" },
                        h(Btn, {
                          kind: "qbw-btn3",
                          disabled: !!busy || device.state === "revoked",
                          onClick: () => startRename(device),
                        }, "改名"),
                        device.state === "revoked"
                          ? h(Btn, {
                            kind: "qbw-btn3",
                            disabled: !!busy,
                            title: "把这条已撤销记录从设备列表里删掉；删前自动备份，可从 data/backups 找回",
                            onClick: async () => {
                              const ok = await askConfirm({
                                title: `彻底移除「${device.name || "这台设备"}」？`,
                                message: "它已经撤销了，删掉只是从列表里清掉这条记录。删前会自动备份设备列表，以后想找回可以从备份恢复。",
                                confirmText: "彻底移除",
                                danger: true,
                              });
                              if (ok) await post("remove", { deviceId: device.id });
                            },
                          }, busy === "remove" ? "移除中…" : "彻底移除")
                          : h(Btn, {
                            kind: "qbw-btn3",
                            disabled: !!busy,
                            onClick: async () => {
                              const ok = await askConfirm({
                                title: `撤销「${device.name || "这台设备"}」？`,
                                message: "撤销是墓碑：记录保留、公钥删除；被撤销的设备下次联网才清缓存。",
                                confirmText: "撤销",
                                danger: true,
                              });
                              if (ok) await post("revoke", { deviceId: device.id });
                            },
                          }, "撤销")));
                })),
            h("div", { className: "qbw-mobile-app-row" },
              h("span", { className: "qbw-mobile-app-label" }, "安卓壳"),
              app
                ? h("span", { className: "qbw-mobile-app-meta" },
                  `${app.version} · ${mobileFormatSize(app.size)} · SHA-256 ${mobileShortSha(app.sha256)}`)
                : h("span", { className: "qbw-hint" }, "还没有可安装的版本（先在电脑上构建一次 APK）"),
              app
                ? h(Btn, {
                  kind: "qbw-btn3",
                  disabled: !appUrl,
                  onClick: () => mobileCopyText(appUrl, toast, "下载地址已复制"),
                }, "复制下载地址")
                : null),
            h("div", { className: "qbw-hint" },
              "撤销后公钥删除、记录保留；已撤销的行可「彻底移除」，删前自动备份设备列表。",
              h(HoverHint, {
                text: "被撤销的设备下次联网才清缓存。更新包只放数据根的 mobile/app/，不进 git。",
                label: "设备撤销与更新说明",
              }))),

          // ③ 安全检查
          h(MobileCard, {
            title: "安全检查",
            badge: check
              ? { tone: checkRows.some((row) => row.tone === "warn") ? "warn" : "ok", text: "已自检" }
              : null,
            actions: [
              h(Btn, { key: "check", kind: "qbw-btn2", onClick: runCheck, disabled: !!busy }, busy === "check" ? "自检中…" : "一键自检"),
              h(Btn, { key: "test", kind: "qbw-btn3", onClick: actions.test, disabled: !!busy }, "测试连接"),
              goTab ? h(Btn, { key: "security", kind: "qbw-btn3", onClick: () => goTab("security") }, "去安全与隐私") : null,
            ],
          },
            check
              ? h("div", { className: "qbw-mobile-checks", key: "check" },
                checkRows.map((row) => h("div", { className: "qbw-mobile-check", key: row.key },
                  h("span", { className: "qbw-mobile-check-label" }, row.label),
                  h("span", { className: "qbw-mobile-check-value" }, row.value),
                  row.tone ? h(MobileBadge, { tone: row.tone }, row.tone === "ok" ? "通过" : "留意") : null)),
                h("div", { className: "qbw-hint" }, `自检时间：${fmtTime(new Date(check.at).toISOString())}`))
              : h("div", { className: "qbw-hint" },
                "点「一键自检」检查房间状态、公网拒绝、被拒对端计数、审计尾部与钥匙存储；不会打开或关闭任何东西。"),
            testResult
              ? h("div", { className: testResult.reachable ? "qbw-mobile-ok" : "qbw-mobile-warn" },
                testResult.reachable
                  ? "能连上：房间已在监听。"
                  : `连不上：${testResult.url || lanUrl}。检查房间是否打开、防火墙是否放行。`)
              : null,
            h("div", { className: "qbw-mobile-subtitle" }, "最近事件"),
            recentAudit.length === 0
              ? h(EmptyState, { title: "还没有手机端事件", when: "手机第一次连上、发消息或下次配对后会记在这里" })
              : h("div", { className: "qbw-mobile-audit" },
                recentAudit.map((event, index) => h("div", { className: "qbw-mobile-audit-row", key: `${event.at}|${index}` },
                  h("span", { className: "qbw-mobile-audit-time" }, fmtTime(event.at)),
                  h("span", { className: "qbw-mobile-audit-label" }, mobileAuditLabel(event.action)),
                  h(MobileBadge, { tone: mobileAuditBadge(event).tone }, mobileAuditBadge(event).text)))),
            h("div", { className: "qbw-hint" },
              "只显示事件、结果和时间；不显示消息正文，也不显示 IP 原文。更细的权限/加固在「系统 → 安全与隐私」。")),

          // ④ 大白话说明
          h(MobileCard, { title: "大白话说明" },
            h("div", { className: "qbw-mobile-explain" },
              h("div", { className: "qbw-mobile-explain-block" },
                h("div", { className: "qbw-mobile-subtitle" }, "在家怎么连"),
                h("div", { className: "qbw-mobile-steps" },
                  MOBILE_HOME_STEPS.map((line, index) => h("div", { key: `home-${index}` }, line)))),
              h("div", { className: "qbw-mobile-explain-block" },
                h("div", { className: "qbw-mobile-subtitle" }, "出门怎么连（Tailscale）"),
                h("div", { className: "qbw-mobile-steps" },
                  MOBILE_REMOTE_STEPS.map((line, index) => h("div", { key: `remote-${index}` }, line)))),
              h("div", { className: "qbw-mobile-explain-block" },
                h("div", { className: "qbw-mobile-subtitle" }, "出问题怎么办"),
                h("div", { className: "qbw-mobile-steps" },
                  MOBILE_TROUBLE.map(([question, answer]) => h("div", { key: question },
                    h("strong", null, `${question}：`), answer)))),
              h("div", { className: "qbw-mobile-explain-block" },
                h("div", { className: "qbw-mobile-subtitle" }, "隐私说明"),
                h("div", { className: "qbw-mobile-steps" },
                  h("div", null, MOBILE_PRIVACY_SUMMARY,
                    h(HoverHint, { text: MOBILE_PRIVACY_DETAIL, label: "隐私说明" })))))),
        ),

        // P65-R12：作品回收站与分组（最小卡：计数 + 最近 5 条标题 + 全部还原/清空）。
        h("div", { className: "qbw-mobile-works" },
          h(MobileCard, {
            title: "作品回收站与分组",
            badge: { text: `${Number(works?.groupCount) || 0} 组 · ${Number(works?.hiddenCount) || 0} 件收起` },
            actions: [
              h(Btn, {
                key: "works-restore-all",
                kind: "qbw-btn2",
                disabled: !!busy || !(Number(works?.hiddenCount) > 0),
                onClick: async () => {
                  const ok = await askConfirm({
                    title: "全部还原？",
                    message: "回收站里的作品会重新出现在手机作品页；电脑上的原文件本来就没动过。",
                    confirmText: "全部还原",
                  });
                  if (ok) await postWorks("restore-all");
                },
              }, busy === "works-restore-all" ? "还原中…" : "全部还原"),
              h(Btn, {
                key: "works-clear",
                kind: "qbw-btn3",
                disabled: !!busy || !(Number(works?.hiddenCount) > 0),
                onClick: async () => {
                  const ok = await askConfirm({
                    title: "清空回收站？",
                    message: "只清掉「收起」名单；电脑上的作品文件一个都不会删。",
                    confirmText: "清空回收站",
                    danger: true,
                  });
                  if (ok) await postWorks("clear", { confirm: true });
                },
              }, busy === "works-clear" ? "清空中…" : "清空"),
            ],
          },
            h(MobileLine, { label: "分组", value: `${Number(works?.groupCount) || 0} 个（手机「作品 → 分组」里管理）` }),
            h(MobileLine, { label: "回收站", value: `${Number(works?.hiddenCount) || 0} 件` }),
            worksRecent.length === 0
              ? h("div", { className: "qbw-hint" }, "回收站是空的；在手机作品查看器里点「收进回收站」会出现在这里。")
              : worksRecent.map((row) => h("div", { className: "qbw-mobile-works-row", key: row.id },
                h("span", { className: "qbw-mobile-works-title" }, row.title || "（无标题）"),
                h("span", { className: "qbw-hint" }, row.at ? fmtTime(row.at) : ""))),
            h("div", { className: "qbw-hint" },
              "只改手机端的分组/收起名单；不移动、不删除电脑上的作品文件。回收站只显示标题与时间，不显示路径。")),
        ),

        // 高级参数（默认折叠；技术细节收进来）。P64-R7：原生 <details> → CollapsibleCard，
        // 刷新 / 保存进卡头，卡片本身默认收起。
        h(CollapsibleCard, {
          id: "mobile-advanced",
          title: "高级参数（技术细节）",
          summary: "配对码有效期 / 图片上限 / 回话静默窗 / 保留期",
          badge: { tone: enabled ? "ok" : "", text: enabled ? "保存后重启房间" : "保存后保持关闭" },
          defaultCollapsed: true,
          className: "qbw-mobile-advanced",
          actions: [
            h(Btn, { kind: "qbw-btn2", onClick: load, disabled: !!busy }, "刷新状态"),
            h(Btn, { onClick: () => saveSettings(settings), disabled: !!busy }, busy === "settings" ? "保存中…" : "保存设置"),
          ],
        },
          h("div", { className: "qbw-mobile-settings-grid" },
            ...MOBILE_SETTING_FIELDS.map((field) => h("label", { className: "qbw-mobile-field", key: field.key },
              h("span", null, field.label),
              h("input", {
                className: "qbw-input",
                type: "number",
                min: field.min,
                max: field.max,
                value: settings[field.key] ?? "",
                onChange: (event) => setField(field.key, Number(event.target.value) || 0),
              }),
              h("span", { className: "qbw-hint" }, field.hint))),
            h("label", { className: "qbw-mobile-field qbw-mobile-field-wide", key: "requireConfirmForDanger" },
              h("span", null, "危险动作要二次确认"),
              h("input", {
                type: "checkbox",
                checked: settings.requireConfirmForDanger !== false,
                onChange: (event) => setField("requireConfirmForDanger", event.target.checked),
              }),
              h("span", { className: "qbw-hint" }, "关主循环/停桥接/重启桥接仍要求输入固定口令"))),
          warnings.length
            ? h("div", { className: "qbw-mobile-warn" }, warnings.map((item) => String(item?.message || "").trim() || "有一项设置需要注意，请检查后再保存。").join("；"))
            : null,
          h("div", { className: "qbw-hint" },
            "保存后按新配置重建房间：先关闭，再按新配置重建，只有开着的才监听。端口冲突会回滚为关闭并报错。")));
    }
