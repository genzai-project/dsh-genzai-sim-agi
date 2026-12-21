/* ============================================================================
 * 16b-snowluma —— SnowLuma（第三方 QQ 消息网关）已并入「平台 · QQ」页。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * R34 起不再有独立的 SnowLuma 页面，只保留两块：
 *   1) SnowLumaStatusBar：QQ 页头部下方的三张状态卡（连接 / SnowLuma 安装 / 自动启动权限）。
 *      P77-S9：去掉只读「QQ 开关」卡（可编辑开关统一到 PlatformHeader），并纳入 PlatformStatusGrid；
 *      关闭态三卡中性「已关闭」；启用且桥接/SnowLuma 真失败时红卡内带原因/下一步/重试；
 *      未配置 SnowLuma 是中性「未配置（需自备）」，不是错误。
 *   2) SnowLumaConnectionCard：放进 QQ 页「详细设置」里的检测、浏览、启动、下载 + 连接参数。
 *
 * 数据来源：/api/overview（状态）、/api/bridge（动作）。所有失败都要能看见，不能只 console。
 * ========================================================================== */
    function SnowLumaStatusBar({ overview, busy, reload, enabled, onRetry }) {
      const bridge = overview?.bridge ?? {};
      const snow = overview?.snowluma ?? {};
      const live = bridge.snowluma ?? {};
      const connected = live.connected === true;
      const ever = live.everConnected === true;
      const detected = snow.detected === true;
      const diagnosis = snow.diagnosis ?? {};
      const subQq = overview?.subsystems?.qq ?? {};
      const qqOn = enabled === undefined
        ? (subQq.enabled === true || overview?.subsystems?.switches?.qq === true)
        : enabled === true;
      const retry = typeof onRetry === "function" ? onRetry : (typeof reload === "function" ? reload : null);
      if (!qqOn) {
        // 关态：三张卡全部中性（不红不黄），不渲染 SnowLuma 安装/连接/桥接的失败数据。
        return h(PlatformStatusGrid, { platform: "qq", label: "QQ 状态卡" },
          h(StatusCard, {
            title: "QQ 连接状态", value: "已关闭",
            sub: "QQ 子系统关着：不连接 SnowLuma、不收发、不唤醒；桥接仍可给其它子系统当工具通道，不计为 QQ 错误。",
            tone: "",
          }),
          h(StatusCard, {
            title: "SnowLuma 安装", value: "已关闭",
            sub: "第三方 QQ 运行时，不随包分发、需自备；打开上方开关并保存后再检测。",
            tone: "",
          }),
          h(StatusCard, {
            title: "自动启动权限", value: snow.allowLaunch ? "已允许" : "未允许",
            sub: snow.allowLaunch ? "插件可以代你打开 SnowLuma 窗口；QQ 关着时不会自动拉起。" : "只探测、不启动；在「详细设置 → SnowLuma 连接与启动」里可改。",
            tone: "",
          }));
      }
      const bridgeRunning = bridge.running === true;
      const bridgeOk = bridge.ok !== false;
      const bridgeError = String(bridge.error || "").trim();
      let connectionValue = "未连接";
      let connectionTone = "warn";
      let connectionSub = diagnosis.hint || "SnowLuma 还没连上：启动并扫码登录；从未连上不算断线，只作可处理提示。";
      let connectionError = null;
      if (connected) {
        connectionValue = "已连接";
        connectionTone = "good";
        connectionSub = `QQ 消息可以正常收发 · 桥接端口 ${bridge.port ?? "—"}`;
      } else if (!bridgeRunning) {
        connectionValue = "桥接没在跑";
        connectionTone = "warn";
        connectionSub = "已开启，桥接没在跑：到「开关 → 进程启动」启动 QQ 桥接；桥接是所有子系统的工具通道。";
      } else if (!bridgeOk) {
        connectionValue = "出错";
        connectionTone = "bad";
        connectionSub = `桥接状态接口异常：${bridgeError || "未给出原因"}`;
        connectionError = {
          message: `QQ 连接出错：${bridgeError || "桥接状态异常"}`,
          hint: "下一步：到「诊断」查看或重启桥接，然后点「重试」；桥接没恢复前 QQ 收发不可用。",
        };
      } else if (ever) {
        connectionValue = "已断开";
        connectionTone = "bad";
        connectionSub = "SnowLuma 曾连上后掉线：QQ 收发不可用。";
        connectionError = {
          message: "QQ 连接出错：SnowLuma 掉线",
          hint: "下一步：到「详细设置 → SnowLuma 连接与启动」启动 / 重启 SnowLuma 并扫码登录，然后点「重试」。",
        };
      } else if (!detected) {
        connectionSub = diagnosis.hint || "SnowLuma 还没连上：第三方运行时需自备；到「详细设置 → SnowLuma 连接与启动」检测或手选路径。";
      }
      return h(PlatformStatusGrid, { platform: "qq", label: "QQ 状态卡" },
        h(StatusCard, {
          title: "QQ 连接状态", value: connectionValue, sub: connectionSub, tone: connectionTone,
          error: connectionTone === "bad",
        }, connectionError
          ? h(ErrorBar, { message: connectionError.message, hint: connectionError.hint, onRetry: retry || undefined, retryText: "重试" })
          : null),
        h(StatusCard, {
          title: "SnowLuma 安装", value: detected ? "已找到" : "未配置（需自备）",
          sub: detected ? (snow.launcherPath || "已记录启动器路径") : "第三方 QQ 运行时，不随包分发；到「详细设置 → SnowLuma 连接与启动」检测或手选路径。",
          tone: detected ? "good" : "",
        }),
        h(StatusCard, {
          title: "自动启动权限", value: snow.allowLaunch ? "已允许" : "未允许",
          sub: snow.allowLaunch ? "插件可以代你打开 SnowLuma 窗口" : "只探测、不启动；在「详细设置」里可改",
          tone: snow.allowLaunch ? "good" : "",
        }));
    }

    function SnowLumaConnectionCard({ overview, busy, toast, reload, cfg, set }) {
      const snow = overview?.snowluma ?? {};
      const [path, setPath] = useState(String(snow.launcherPath ?? ""));
      const [lastError, setLastError] = useState(null);

      const call = async (body, okText) => {
        setBusy("snowluma");
        setLastError(null);
        try {
          const r = await api("/bridge", { method: "POST", body });
          if (r.ok === false) {
            setLastError({ message: r.error || "操作失败", hint: r.hint || "", tried: Array.isArray(r.tried) ? r.tried : [] });
            toast("SnowLuma 操作没成功", { level: "error", source: "platform:qq:snowluma", detail: String(r.error || "操作失败"), hint: String(r.hint || "") });
            return null;
          }
          toast(okText || "完成", { level: "ok", source: "platform:qq:snowluma" });
          await reload?.();
          return r;
        } catch (e) {
          setLastError({ message: e.message, hint: e.hint || "", data: e.data });
          toast("SnowLuma 操作没成功", { level: "error", source: "platform:qq:snowluma", detail: String(e.message || ""), hint: String(e.hint || "稍后重试；仍失败请到「诊断」查看。") });
          return null;
        } finally { setBusy(""); }
      };

      const detect = async (picked) => call(
        { action: "detect-snowluma", ...(picked ? { path: String(picked) } : {}) },
        "已找到 SnowLuma",
      );
      const browse = async () => {
        try {
          const r = await browseNative("file", "选择 SnowLuma 的启动文件（SnowLuma.exe 或 app\\launcher.bat）", "snowluma");
          if (r.ok && r.path) { setPath(String(r.path)); await detect(String(r.path)); }
          else if (!r.cancelled) toast("打不开选择框", { level: "error", source: "platform:qq:snowluma", detail: String(r.error || "") });
        } catch (e) { toast("打不开选择框", { level: "error", source: "platform:qq:snowluma", detail: String(e.message || "") }); }
      };
      const groups = (QQ_FIELDS ?? []).filter((group) => group.group === "SnowLuma");

      return h("div", null,
        h("div", { className: "qbw-hint" }, "先启动 SnowLuma 登录，再回来检测；插件只探测与拉起，不安装、不代扫码。"),
        h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-2)" } },
          h(Btn, { onClick: () => detect(path), disabled: !!busy }, busy === "snowluma" ? "检测中…" : "检测"),
          h(Btn, { kind: "qbw-btn2", onClick: browse, disabled: !!busy }, "浏览…选择启动文件"),
          h(Btn, {
            kind: "qbw-btn2",
            onClick: () => call({ action: "start-snowluma" }, "已请求启动 SnowLuma"),
            disabled: !!busy || !snow.allowLaunch,
            title: snow.allowLaunch ? "打开本机已安装的 SnowLuma 窗口" : "需要先打开「允许插件打开 SnowLuma」",
          }, "启动 SnowLuma"),
          h(Btn, { kind: "qbw-btn2", onClick: () => window.open(snow.downloadUrl || "https://github.com/SnowLuma/SnowLuma/releases/latest", "_blank", "noopener") }, "官方下载页")),
        lastError
          ? h("div", { className: "qbw-err", style: { marginTop: "var(--qbw-space-2)" } },
            lastError.message,
            lastError.hint ? h("div", { className: "qbw-hint" }, `下一步：${lastError.hint}`) : null,
            (lastError.tried?.length ?? 0) ? h("div", { className: "qbw-hint" }, `已尝试：${lastError.tried.join("、")}`) : null)
          : null,
        h("div", { style: { marginTop: "var(--qbw-space-3)" } },
          h(FieldGroups, {
            groups,
            cfg: cfg ?? {},
            set: (p, v) => set?.(p, v),
            categories: [{ title: "连接参数", members: null }],
          })));
    }
