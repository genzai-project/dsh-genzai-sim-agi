/* ============================================================================
 * 16c-about —— 「更新与关于」页（P77-S11 重排）。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 页面结构：
 *   顶部：一条可关闭的 2.0 公告（公开测试 / 已知问题入口 / 多角色与群聊在 2.1+，关一次记住）。
 *   上部两栏（1440/1100 等宽两列；≤53.75em 单列，先版本与更新、再项目与许可、最后社区）
 *     左：版本与更新 —— 一张统一信息卡：当前版本/渠道、真实发行版更新状态机
 *         （GET/POST /api/release-update）、进度、待生效、上次结果、真启用的操作。
 *     右：项目与许可 —— 同一套 AboutInfoCard：定位（sim-agi 框架与适配层，外部能力需自备）、
 *         版本/Apache-2.0/署名、安装与更新指南、致谢/许可摘要入口、项目信息（路径折叠）与随包文档。
 *         社区 —— 同一套 AboutInfoCard：GitHub、两个 QQ 群号、两个 B站 号、已知问题/贡献入口。
 *   下方全宽区（统一 CollapsibleCard，同一圆角/边框/卡头/内边距）
 *     外观配色（DSH theme 服务真读写）、更新记录（时间线 + 完整 CHANGELOG）、
 *     高级参数（16e-params.js 的 AboutParamsFold）、致谢与需自备。
 *
 * 旧 /api/updates 的组件列表、自动检查更新、手动 zip 收件箱不再对最终用户暴露。
 * ========================================================================== */
    // ── 外观（P30-R3）──────────────────────────────────────────────────────
    // 外观卡不存第二份偏好：读写 DSH 自己的 ui-theme 服务，和 DSH 设置 → 外观同步。
    // 桥由 17-app.js 的 apply(ctx) 注入；测试/服务缺失时走只读 fallback，不崩。
    const CONSOLE_THEME_FALLBACK = Object.freeze({ available: false, preference: "system", resolved: "light" });
    let CONSOLE_THEME_BRIDGE = {
      available: false,
      getSnapshot: () => CONSOLE_THEME_FALLBACK,
      subscribe: () => () => {},
      setTheme: () => {},
    };
    function setConsoleThemeBridge(bridge) {
      if (bridge) CONSOLE_THEME_BRIDGE = bridge;
    }
    const CONSOLE_THEME_ACCESS = {
      get available() { return CONSOLE_THEME_BRIDGE.available === true; },
      getSnapshot: () => CONSOLE_THEME_BRIDGE.getSnapshot(),
      subscribe: (listener) => CONSOLE_THEME_BRIDGE.subscribe(listener),
      setTheme: (id) => CONSOLE_THEME_BRIDGE.setTheme(id),
    };

    // ── 关于页静态口径（与 NOTICE / LICENSE / docs/ACKNOWLEDGEMENTS.md 同步）──────
    const ABOUT_LICENSE = Object.freeze({
      project: "Apache-2.0",
      copyright: "The GENZAI Project Authors",
      notice: "NOTICE",
      docs: ["ACKNOWLEDGEMENTS.md", "THIRD-PARTY.md", "RELEASE.md"],
    });
    const ABOUT_DOC_PRIORITY = Object.freeze([
      "ACKNOWLEDGEMENTS.md", "THIRD-PARTY.md", "RELEASE.md", "PROJECT-BOUNDARIES.md",
      "PET-ASSETS.md", "SECURITY.md", "WECHAT.md", "DATA-HOME.md", "COMPATIBILITY.md", "CAPABILITY-MAP.md",
    ]);
    const ABOUT_BOUNDARY_GROUPS = Object.freeze([
      {
        id: "bundled",
        title: "随包第三方（各按原许可）",
        items: [
          "tiny-pinyin 1.3.2 · MIT · 中文拼音检索（src/vendor/tiny-pinyin/，保留 LICENSE）",
          "@noble/ciphers、@noble/curves、@noble/hashes、@noble/post-quantum · MIT · 手机端浏览器加密（mobile/vendor/noble/，逐包保留 LICENSE 与 manifest）",
          "pixi.js 7.4.3 · MIT；pixi-live2d-display 0.4.0 · MIT；gawuwuwu/dsh-live2d 兼容层 · MIT · 桌宠可选 Live2D 渲染（pet-app/vendor/，保留版权头与 NOTICE.md）",
          "wechatauto-replica 1.3.0.3 · Apache-2.0 · 微信小助手真实适配层（wechat-helper/vendor/wechatauto/，保留上游 LICENSE、NOTICE/METADATA 与 MANIFEST；含随上游分发的 silkdec）",
        ],
      },
      {
        id: "byo",
        title: "需自备（第三方，不随包）",
        items: [
          "DeepSeek Harness（DSH）桌面宿主与 Node.js ≥ 22.13：宿主与运行时由你自行安装",
          "SnowLuma（QQ/OneBot 运行时）：第三方，不随包分发，需自备；具体适用许可以其官方发布为准（本次未能从上游核实）",
          "外部模型、平台与技能：Qwen4 / Ollama / audio.cpp 系列 / VoxCPM2、ComfyUI、本地语音包（GPT-SoVITS / voxd / Piper）、云端模型/TTS/搜索、微信客户端 4.2.0.53 与 Python 3.12 依赖（wechat-helper/requirements.txt）等均需自备",
          "Electron、ffmpeg、Microsoft Edge、Live2D Cubism Core 等可选运行时：各自许可与条款以其上游为准；发行包不含模型权重、密钥或个人数据",
        ],
      },
      {
        id: "references",
        title: "参考、借鉴与历史（不称依赖）",
        items: [
          "dsh-video-storyboard 0.8.1 · Apache-2.0 · 分镜/场景扫描思路参考，已按当前接口重写，不随包",
          "hunmer/aboutme-pets（及上游 PC2005-cloud/dsh-pet）· 非商用、公开二创须署名上游 · 可选动作素材，仅用户数据目录，不随包",
          "A8Chann/dsh-pet-live2d · CC BY-NC-SA 4.0 · 可选 Live2D 模型，仅用户数据目录，不随包",
          "前身 Mieksido/surfcore · MIT · 0.8.8 · GENZAI 自 1.0 起独立演进；so1lab/so1_dafeiyu · MIT · 行为参考；psd2live · GPL-3.0 · 仅评估未采用；br0ny4/dsh-live2d-pet · MIT · 桌宠壳/网格思路参考",
        ],
      },
      {
        id: "pending",
        title: "素材公开边界（本机保留；公开包与公开仓库都不带，不属于 Apache-2.0 授权）",
        items: [
          "assets/deepseek娘.png、assets/pet-character/**：本机保留、不删不改原图，仅作本机开发/示例；公开发行 zip 与公开仓库都不包含 assets/**；不属于本项目 Apache-2.0 授权；未来若要公开这些素材，需要主人重新拍板（见 docs/DECISIONS.md 的素材公开边界决策）",
          "pet-app/assets/ 下的小图标、占位小鱼等：同样本机保留、仅作本机开发/示例，公开包与公开仓库都不带，不属于本项目 Apache-2.0 授权",
          "完整可追溯清单与上游链接见 docs/ACKNOWLEDGEMENTS.md；第三方声明见 docs/THIRD-PARTY.md。本条为工程说明，不是法律意见；正式商用/再分发前请由项目方确认。",
        ],
      },
    ]);

    const RELEASE_TRANSIENT_STATES = Object.freeze(["checking", "downloading", "verifying", "applying", "rolling-back"]);
    const RELEASE_RESULT_LABELS = Object.freeze({ applied: "已应用", "rolled-back": "已回滚", "rollback-failed": "回滚失败" });

    // ── P78-S6：2.0 公告与社区入口 ──────────────────────────────────────────
    // 群号/B站号的真源是 docs/COMMUNITY.md 与 docs/BILIBILI.md；这里只是同一组值的应用内引用，
    // 改号必须两处一起改——test-p77-s11-about-license 会把界面常量和那两篇文档逐字比对（漂移即红）。
    const ABOUT_COMMUNITY = Object.freeze({
      repo: "genzai-project/dsh-genzai-sim-agi",
      repoUrl: "https://github.com/genzai-project/dsh-genzai-sim-agi",
      groups: Object.freeze([
        Object.freeze({ name: "星汐鲸家长群", number: "680804024", note: "只限真人", field: "parent" }),
        Object.freeze({ name: "星汐鲸大本营", number: "1108612088", note: "角色可进", field: "base" }),
      ]),
      bili: Object.freeze([
        Object.freeze({ name: "亘理安在", uid: "1425214814", note: "技术与更新", field: "tech" }),
        Object.freeze({ name: "亘理安在的小鲸鱼", uid: "3494363829111436", note: "角色日常", field: "life" }),
      ]),
      links: Object.freeze([
        Object.freeze({ label: "KNOWN-ISSUES", path: "docs/KNOWN-ISSUES.md", title: "已知问题清单：现象 / 影响 / 能否绕过 / 修复计划" }),
        Object.freeze({ label: "CONTRIBUTING", path: "CONTRIBUTING.md", title: "参与贡献：怎么改、怎么测、提交前跑什么" }),
        Object.freeze({ label: "GOOD-FIRST-ISSUES", path: "docs/GOOD-FIRST-ISSUES.md", title: "新手入口：十几个能直接下手的任务" }),
      ]),
    });
    // 公告只关一次就记住（localStorage）；键带版本号，下一版公告换个键就会出现，不会被旧记录吃掉。
    const ABOUT_NOTICE_KEY = "genzai.about.notice.2.0";

    /** GitHub 外链：新标签打开 + noopener/noreferrer；样式走 .qbw-about-extlink（不新增第二套颜色）。 */
    function AboutExternalLink({ href, children, title, ...rest }) {
      return h("a", {
        className: "qbw-about-extlink", href, title, target: "_blank", rel: "noopener noreferrer", ...rest,
      }, children);
    }

    function clampPercent(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return 0;
      return Math.max(0, Math.min(100, Math.round(n)));
    }

    /** 从 /release-update 状态信封派生界面状态；只读 state/code/error/hint，不拿 ok 当结论。 */
    function describeReleaseUpdate(update, opts = {}) {
      const busy = opts.busy === true;
      const actionBusy = String(opts.actionBusy || "");
      const u = update && typeof update === "object" ? update : null;
      const state = u ? String(u.state || "unknown") : "loading";
      const code = u ? String(u.code || "") : "";
      const error = u ? String(u.error || "") : "";
      const hint = u ? String(u.hint || "") : "";
      const pending = u && u.pending && typeof u.pending === "object" ? u.pending : null;
      const pendingOperation = pending ? String(pending.operation || "update") : "";
      const lastResult = u && u.lastResult && typeof u.lastResult === "object" ? u.lastResult : null;
      const installKind = String(u?.install?.kind || "");
      const sourceConfigured = u?.source?.configured === true;
      const sourceValid = u?.source?.valid !== false;
      const transient = RELEASE_TRANSIENT_STATES.includes(state);
      const toneFor = { "up-to-date": "good", applied: "good", available: "info", downloading: "info", verifying: "info", staged: "info", checking: "info", applying: "warn", "rolling-back": "warn", blocked: "warn", "failed-verify": "bad", error: "bad", "rollback-failed": "bad" };
      let title = "更新状态";
      let detail = "";
      let next = hint;
      let showCode = false;

      switch (state) {
        case "loading":
          title = "正在读取更新状态…";
          detail = "正在连接本机发行版更新服务。";
          break;
        case "idle":
          title = code === "UPDATE_CANCELLED" ? "已取消，当前安装未改变" : "尚未检查更新";
          detail = code === "UPDATE_CANCELLED" ? (hint || "暂存已清理，需要时可重新检查更新。") : "已配置官方发布源。检查后可以查看是否有可下载的新版本。";
          next = code === "UPDATE_CANCELLED" ? "需要时点「检查更新」重新开始。" : hint;
          break;
        case "checking":
          title = "正在检查更新…";
          detail = "正在读取发布清单，请稍候。";
          break;
        case "unconfigured":
          title = "未配置发布源";
          detail = "当前无法检查更新，也不代表已是最新。";
          next = hint || "正式发布源在发布轮配置；本页不会猜测或写死仓库地址。";
          showCode = Boolean(code);
          break;
        case "dev-workspace":
          title = "开发工作区，不自动更新";
          detail = "当前运行的是 git 开发工作区。应用内更新不会覆盖这里的文件。";
          next = hint || "请用 git pull / 切换分支更新代码，然后完全重启 DSH 验证。";
          showCode = Boolean(code);
          break;
        case "blocked":
          title = code === "UPDATE_MIN_VERSION" ? "当前版本低于最低升级版本" : "当前安装不自动更新";
          detail = error || (code === "UPDATE_MIN_VERSION" ? "这个正式版要求更高的起始版本。" : "未检测到发行版安装记录。");
          next = hint || "请使用正式安装器安装发行版；当前安装不会被改写。";
          showCode = Boolean(code);
          break;
        case "available": {
          const version = String(u?.available?.version || "").trim();
          title = version ? `发现新版本 v${version}` : "发现新版本";
          detail = "可下载并在校验后暂存；完全退出 DSH 后才会应用。";
          next = "下载前会校验大小与 SHA-256，校验失败不会改动当前安装。";
          break;
        }
        case "up-to-date":
          title = "已是最新正式版";
          detail = u?.currentVersion ? `当前版本 v${u.currentVersion} 不早于已发布版本。` : "当前版本不早于已发布版本。";
          next = hint || "";
          break;
        case "downloading":
          title = "正在下载更新…";
          detail = "下载到暂存目录；完成后会校验大小、SHA-256 与包内文件。";
          next = "可以取消下载；取消后临时文件会被清理，当前安装不变。";
          break;
        case "verifying":
          title = "正在校验更新包…";
          detail = "正在校验大小、SHA-256 与包内文件清单。";
          next = "校验完成前不会改动当前安装。";
          break;
        case "failed-verify":
          title = "更新包校验失败，当前安装未改变";
          detail = error || "下载内容与发布清单不一致，暂存已清理。";
          next = hint || "请重新检查更新后再下载；不要使用来源不明的包。";
          showCode = Boolean(code);
          break;
        case "staged":
          title = pendingOperation === "rollback" ? "回滚已就绪，待完全退出 DSH 后生效" : "更新已就绪，待完全退出 DSH 后生效";
          detail = pendingOperation === "rollback"
            ? `准备恢复 v${pending?.to || pending?.from || u?.currentVersion || "?"} 的备份；当前文件尚未改动。`
            : `新版本 v${pending?.to || u?.available?.version || "?"} 已下载、校验并暂存；当前运行的仍是 v${u?.currentVersion || pending?.from || "?"}。`;
          next = "刷新页面或重启桥接不会应用更新；请完全退出 DSH 后再打开。";
          break;
        case "applying":
          title = "正在应用更新…";
          detail = "独立更新进程正在备份并替换程序文件，请勿强制关机。";
          next = "完成后重开 DSH 即可看到新版本；失败时会自动回滚。";
          break;
        case "rolling-back":
          title = "正在回滚…";
          detail = "独立更新进程正在恢复备份，请勿强制关机。";
          next = "回滚完成后会保留备份与结果记录。";
          break;
        case "applied":
          title = "更新已应用";
          detail = lastResult
            ? `已从 v${lastResult.from || "?"} 更新到 v${lastResult.to || lastResult.version || u?.currentVersion || "?"} 并通过校验。`
            : "新版本已应用并通过校验。";
          next = "请完全重启 DSH，让新版本生效；备份保留，可在下方回滚。";
          break;
        case "rolled-back":
          title = "更新未完成，已回滚到原版本";
          detail = error || "更新没有成功，已自动恢复原版本。";
          next = hint || "当前仍是原版本，可重新检查更新后再试。";
          showCode = Boolean(code);
          break;
        case "rollback-failed":
          title = "回滚未完成，备份已保留";
          detail = error || "回滚没有完成，当前文件可能处于部分替换状态。";
          next = hint || "请按备份编号手动恢复，或重试回滚；不要先覆盖安装。";
          showCode = Boolean(code);
          break;
        case "error":
          // P78-S6：把「发布源还没正式 Release / 暂时连不上」和真正的下载失败分开说，
          // 三种都是如实状态；只有真失败才用「更新失败」，且一律不写「已是最新」。
          if (code === "UPDATE_NO_STABLE_RELEASE" || code === "UPDATE_MANIFEST_MISSING") {
            title = "还没有正式 Release";
            detail = error || "官方发布源里还没有可用的正式版清单。";
            next = hint || "等首个正式版发布后再检查；当前安装不变。";
          } else if (code === "UPDATE_NETWORK" || code === "UPDATE_MANIFEST_UNREACHABLE") {
            title = "发布源暂时不可达";
            detail = error || "连不上官方发布源；这不代表已是最新，当前安装不变。";
            next = hint || "检查网络或代理后重试；当前安装不变。";
          } else {
            title = "更新失败，当前安装未改变";
            detail = error || "检查或下载更新时出错。";
            next = hint || "稍后重试；当前安装未被修改。";
          }
          showCode = Boolean(code);
          break;
        default:
          title = "无法确认更新状态";
          detail = `读到未识别的更新状态：${state}`;
          next = "可点「刷新状态」重试；不会自动执行任何更新动作。";
          break;
      }

      const progressRaw = u && u.progress && typeof u.progress === "object" ? u.progress : null;
      const received = Number(progressRaw?.received) || 0;
      const total = Number(progressRaw?.total) || 0;
      const percent = progressRaw && progressRaw.percent != null ? clampPercent(progressRaw.percent) : (total > 0 ? clampPercent((received / total) * 100) : 0);
      const showProgress = state === "downloading" || state === "verifying" || (progressRaw != null && state !== "staged" && state !== "idle" && state !== "error");
      const progressText = state === "verifying" && !progressRaw
        ? "正在校验…"
        : total > 0 ? `${fmtBytes(received)} / ${fmtBytes(total)}（${percent}%）` : received > 0 ? `已接收 ${fmtBytes(received)}` : (state === "downloading" ? "准备下载…" : "");

      const checkStates = ["idle", "up-to-date", "available", "error", "failed-verify", "rolled-back", "applied"];
      const canCheck = Boolean(u) && u.canCheck !== false && sourceConfigured && sourceValid && installKind !== "git"
        && checkStates.includes(state) && !busy && !transient;
      const canDownload = Boolean(u) && state === "available" && u.canUpdate !== false && installKind !== "git" && !busy;
      const canCancel = Boolean(u) && actionBusy !== "cancel" && (
        state === "downloading"
        || state === "verifying"
        || (state === "staged" && pendingOperation !== "rollback")
        || (actionBusy === "download" && state === "available")
      );
      const cancelLabel = (actionBusy === "download" && state === "available") || state === "downloading"
        ? "取消下载" : state === "verifying" ? "取消校验" : "取消待应用更新";
      const canRollback = Boolean(u) && u.rollbackAvailable === true && Boolean(u.rollbackTarget) && installKind === "distribution"
        && !busy && !transient && state !== "staged";
      const rollbackLabel = state === "rollback-failed" ? "重试回滚" : "回滚到上一版本";
      const available = state === "available" && u.available && typeof u.available === "object" ? u.available : null;
      const poll = transient || actionBusy === "download";

      return {
        state, code, title, detail, next, tone: toneFor[state] || "", showCode, error, hint,
        available, progress: progressRaw ? { phase: progressRaw.phase || "", received, total, percent } : null,
        showProgress, progressText, pending, pendingOperation, lastResult, poll, transient,
        canCheck, canDownload, canCancel, cancelLabel, canRollback, rollbackLabel,
        downloadingInFlight: actionBusy === "download", isError: ["error", "failed-verify", "rollback-failed"].includes(state),
        isPositive: state === "up-to-date" || state === "applied",
      };
    }

    /** 动作完成后的消息台通知：同样只看 state/code/error/hint，不看 ok。 */
    function describeReleaseUpdateNotice(status, action = "") {
      const s = status && typeof status === "object" ? status : {};
      const state = String(s.state || "");
      const code = String(s.code || "");
      const error = String(s.error || "");
      const hint = String(s.hint || "");
      const v = describeReleaseUpdate(status);
      if (state === "available") {
        return { level: "ok", text: `发现新版本 v${s.available?.version || "?"}`, detail: s.available?.notes ? "更新说明见「版本与更新」卡。" : "", hint: "点「下载更新」；下载校验后仍需完全退出 DSH 才生效。" };
      }
      if (state === "up-to-date") return { level: "ok", text: "已是最新正式版", detail: "", hint };
      if (state === "staged") return { level: "ok", text: s.pending?.operation === "rollback" ? "回滚已就绪：完全退出 DSH 后生效" : "更新已下载并校验：完全退出 DSH 后生效", detail: hint || "", hint: "刷新页面不会应用更新；请完全退出 DSH。" };
      if (state === "applied") return { level: "ok", text: "更新已应用：请完全重启 DSH 让新版本生效", detail: hint || "", hint };
      if (state === "rolled-back") return { level: "warn", text: v.title, detail: error || v.detail, hint: hint || v.next };
      if (state === "error" || state === "failed-verify" || state === "rollback-failed") {
        return { level: "error", text: v.title, detail: code ? `${code}：${error || v.detail}` : (error || v.detail), hint: hint || v.next };
      }
      if (state === "blocked" || state === "unconfigured" || state === "dev-workspace") {
        return { level: "warn", text: v.title, detail: v.detail, hint: v.next };
      }
      if (state === "idle" && (action === "cancel" || code === "UPDATE_CANCELLED")) {
        return { level: "info", text: action === "rollback" ? "已取消回滚待应用" : "已取消，暂存已清理", detail: hint || "", hint: "当前安装未改变。" };
      }
      if (action === "rollback") return { level: "info", text: v.title, detail: v.detail, hint: v.next };
      return { level: "info", text: action === "check" ? "已检查更新状态" : "更新状态已刷新", detail: v.title, hint: v.next };
    }

    function useThemeSnapshot(theme) {
      const read = () => {
        try { return theme?.getSnapshot?.() ?? CONSOLE_THEME_FALLBACK; }
        catch { return CONSOLE_THEME_FALLBACK; }
      };
      const [snap, setSnap] = useState(read);
      useEffect(() => {
        setSnap(read());
        if (!theme?.subscribe) return undefined;
        let off;
        try { off = theme.subscribe(() => setSnap(read())); } catch { return undefined; }
        return () => { try { off?.(); } catch {} };
      }, [theme]);
      return snap;
    }

    /** 外观配色：统一 CollapsibleCard 皮肤；读写 DSH ui-theme，不存第二份偏好。 */
    function ThemeAppearanceCard({ theme, toast }) {
      const snap = useThemeSnapshot(theme);
      const disabled = snap.available !== true;
      const current = snap.preference ?? "system";
      const resolved = snap.resolved === "dark" ? "深色" : "浅色";
      const stateText = disabled
        ? "未连接 DSH 主题服务"
        : current === "system"
          ? `当前：跟随系统（${resolved}）`
          : `当前：${current === "dark" ? "深色" : "浅色"}`;
      const choose = (id) => {
        if (disabled) return;
        try { theme?.setTheme?.(id); }
        catch (error) { toast?.(`切换外观失败：${error?.message ?? error}`, { level: "error", hint: "请到 DSH 设置 → 外观 重试", source: "about:theme" }); }
      };
      const options = [
        ["light", "☀", "浅色", "明亮"],
        ["dark", "☾", "深色", "暗色"],
        ["system", "◐", "跟随系统", "跟系统"],
      ];
      return h(CollapsibleCard, {
        id: "about-appearance", title: "外观配色", summary: stateText,
        defaultCollapsed: true, storageVersion: 3, className: "qbw-about-fold qbw-appearance",
      },
        h("div", { className: "qbw-about-appearance-body", "data-about-appearance": "1" },
          h("div", { className: "qbw-about-appearance-status" },
            h("span", { className: "qbw-about-appearance-label" }, "界面配色"),
            h("span", { className: "qbw-about-appearance-current", "data-theme-state": disabled ? "unavailable" : current }, stateText),
            h("span", { className: "qbw-hint" }, "和 DSH 设置 → 外观 是同一个开关；改这里，整个 DSH 一起变。")),
          h("div", { className: "qbw-theme-grid" },
            ...options.map(([id, icon, label, desc]) => h("button", {
              key: id, type: "button",
              className: "qbw-theme-choice" + (current === id ? " on" : ""),
              "aria-pressed": current === id ? "true" : "false",
              "data-theme-choice": id,
              disabled, title: label,
              onClick: () => choose(id),
            },
              h("span", { className: "qbw-theme-swatch", "aria-hidden": "true" }, icon),
              h("span", { className: "qbw-theme-label" }, label),
              h("span", { className: "qbw-theme-desc" }, desc)))),
          disabled
            ? h("div", { className: "qbw-hint", "data-theme-unavailable": "1" }, "当前 DSH 未提供主题服务，请到 DSH 设置 → 外观 修改。")
            : null));
    }

    /**
     * 2.0 公告：一条可关闭的常显提示（不是弹窗、不挡聊天、不占满屏）。
     * 关掉后写 localStorage，下次不再出现；清掉浏览器存储或换版本键会重新出现。
     * 文案只讲「现在是什么 + 去哪看详情」，机制/历史不在这里展开（UI-TEXT-RULES）。
     */
    function AboutNotice() {
      const [closed, setClosed] = useState(() => {
        try { return localStorage.getItem(ABOUT_NOTICE_KEY) === "1"; } catch { return false; }
      });
      if (closed) return null;
      const close = () => {
        setClosed(true);
        try { localStorage.setItem(ABOUT_NOTICE_KEY, "1"); } catch {}
      };
      return h("section", {
        className: "qbw-about-notice", "data-about-notice": "2.0", "aria-label": "2.0 公开测试说明",
      },
        h("div", { className: "qbw-about-notice-main" },
          h("b", { className: "qbw-about-notice-title" }, "2.0 是公开测试"),
          h("p", { className: "qbw-about-notice-text", "data-about-notice-text": "1" },
            "已知问题与限制见「社区」卡的 KNOWN-ISSUES；多角色、群聊与角色互聊在 2.1+，这一版还没有。"),
          h("div", { className: "qbw-about-notice-links" },
            h(AboutExternalLink, {
              href: `${ABOUT_COMMUNITY.repoUrl}/blob/main/docs/KNOWN-ISSUES.md`,
              "data-about-notice-link": "known-issues", title: "已知问题清单",
            }, "已知问题"),
            h(AboutExternalLink, {
              href: `${ABOUT_COMMUNITY.repoUrl}/releases/latest`,
              "data-about-notice-link": "releases", title: "下载与各版本说明",
            }, "版本与下载"))),
        h(Btn, {
          kind: "qbw-btn3", "data-about-notice-close": "1", onClick: close,
          title: "关闭后不再显示（记住这次选择）", "aria-label": "关闭 2.0 公开测试说明",
        }, "关闭"));
    }

    /** 上部两栏共用的唯一信息卡骨架（同卡头/内边距/圆角/标题层级）。 */
    function AboutInfoCard({ id, title, summary, badge, children }) {
      return h("section", { className: "qbw-about-card", "data-about-card": id },
        h("header", { className: "qbw-about-card-head" },
          h("div", { className: "qbw-about-card-heading" },
            h("h3", { className: "qbw-about-card-title" }, title),
            summary ? h("p", { className: "qbw-about-card-summary" }, summary) : null),
          badge ? h("span", { className: "qbw-about-card-badge", "data-about-card-badge": id }, badge) : null),
        h("div", { className: "qbw-about-card-body" }, children));
    }

    function releaseResultSummary(result) {
      if (!result || typeof result !== "object") return null;
      const status = String(result.status || "");
      const label = RELEASE_RESULT_LABELS[status] || status || "未知结果";
      const kindText = result.kind === "rollback" ? "回滚" : "更新";
      const from = result.from ? `v${result.from}` : "";
      const to = result.to || result.version ? `v${result.to || result.version}` : "";
      const route = from || to ? `${kindText} ${from}${from && to ? " → " : ""}${to}` : kindText;
      return { status, label, route, code: result.code || "", error: result.error || "", hint: result.hint || "", backupId: result.backupId || "", at: result.at || "" };
    }

    function AboutTab({
      overview, busy, setBusy, toast, reload, goTab,
      qq, bili, unified, setQqPath, setBiliPath, setUnifiedPath,
      defaults, dirty, onSave, theme, paramsIntent, onParamsIntentConsumed,
    }) {
      const [data, setData] = useState(null);
      const [aboutErr, setAboutErr] = useState(null);
      const [aboutLoaded, setAboutLoaded] = useState(false);
      const [update, setUpdate] = useState(null);
      const [updateErr, setUpdateErr] = useState(null);
      const [updateLoaded, setUpdateLoaded] = useState(false);
      const [actionBusy, setActionBusy] = useState("");
      const [actionError, setActionError] = useState(null);
      const [guideOpen, setGuideOpen] = useState(false);
      const [showFullLog, setShowFullLog] = useState(false);
      const mountedRef = useRef(true);
      const loadRef = useRef(0);

      const ackKey = collapseStorageKey("about-acknowledgements", 3);
      const [ackOpen, setAckOpen] = useState(() => !collapseRead(ackKey, true));
      const setAck = (nextOpen) => {
        const value = Boolean(nextOpen);
        setAckOpen(value);
        collapseWrite(ackKey, !value);
      };

      const loadAbout = useCallback(async () => {
        try {
          const result = await api("/about");
          if (!mountedRef.current) return;
          setData(result && typeof result === "object" ? result : {});
          setAboutErr(null);
        } catch (e) {
          if (!mountedRef.current) return;
          setAboutErr({ code: e?.code || "ABOUT_READ_FAILED", error: e?.message || String(e), hint: e?.hint || "稍后重试；已显示的更新状态不受影响。" });
        } finally { if (mountedRef.current) setAboutLoaded(true); }
      }, []);

      const loadUpdate = useCallback(async () => {
        const seq = ++loadRef.current;
        try {
          const result = await api("/release-update");
          if (!mountedRef.current || seq !== loadRef.current) return;
          setUpdate(result && typeof result === "object" ? result : null);
          setUpdateErr(result && typeof result === "object" ? null : { code: "UPDATE_STATUS_INVALID", error: "更新服务返回了无法识别的状态", hint: "点「刷新状态」重试；不会自动执行更新。" });
        } catch (e) {
          if (!mountedRef.current || seq !== loadRef.current) return;
          setUpdateErr({ code: e?.code || "UPDATE_STATUS_FAILED", error: e?.message || String(e), hint: e?.hint || "点「刷新状态」重试；不会自动执行更新。" });
        } finally { if (mountedRef.current) setUpdateLoaded(true); }
      }, []);

      useEffect(() => {
        mountedRef.current = true;
        void loadAbout();
        void loadUpdate();
        return () => { mountedRef.current = false; };
      }, [loadAbout, loadUpdate]);

      const view = describeReleaseUpdate(update, { busy: Boolean(actionBusy), actionBusy });
      const poll = updateLoaded && view.poll;

      // 仅在状态机处于过渡态（或本页正在等下载响应）时轮询；卸载/离开本页立即清理。
      useEffect(() => {
        if (!poll) return undefined;
        const timer = setInterval(() => { void loadUpdate(); }, 900);
        return () => clearInterval(timer);
      }, [poll, loadUpdate]);

      const applyStatusResult = async (result) => {
        if (result && typeof result === "object" && (result.state || result.kind === "release-update")) {
          setUpdate(result);
          setUpdateErr(null);
          return result;
        }
        await loadUpdate();
        return null;
      };

      const runAction = async (action, extra = {}, opts = {}) => {
        if (actionBusy) return;
        setActionBusy(action);
        setActionError(null);
        try {
          const result = await api("/release-update", { method: "POST", body: { action, ...extra } });
          if (!mountedRef.current) return;
          const status = await applyStatusResult(result);
          if (status) {
            const note = describeReleaseUpdateNotice(status, action);
            toast?.(note.text, { level: note.level, detail: note.detail, hint: note.hint, source: "about:release-update", clears: true });
          }
          if (opts.after) opts.after(status);
        } catch (e) {
          if (!mountedRef.current) return;
          const body = e?.data && typeof e.data === "object" ? e.data : {};
          const failure = { action, code: e?.code || body.code || "UPDATE_ACTION_FAILED", error: e?.message || body.error || String(e), hint: e?.hint || body.hint || "稍后重试；当前安装未被改写。" };
          setActionError(failure);
          if (body.state || body.kind === "release-update") { setUpdate(body); setUpdateErr(null); } else if (e?.code === "UPDATE_ENGINE_UNAVAILABLE") setUpdateErr(failure);
          toast?.(`${action === "check" ? "检查更新" : action === "download" ? "下载更新" : action === "cancel" ? "取消" : action === "rollback" ? "回滚" : "更新操作"}失败：${failure.error}`, { level: "error", detail: failure.code, hint: failure.hint, source: "about:release-update", clears: "about:release-update" });
        } finally { if (mountedRef.current) setActionBusy(""); }
      };

      const confirmAndCancel = async () => {
        if (actionBusy) return;
        const staged = view.state === "staged";
        const rollbackStaged = staged && view.pendingOperation === "rollback";
        const confirmed = await askConfirm({
          title: staged ? (rollbackStaged ? "取消待应用的回滚？" : "取消待应用的更新？") : view.state === "verifying" ? "取消校验？" : "取消下载更新？",
          message: staged
            ? "会清理待应用记录与暂存文件，当前安装不变。下次需要重新下载或重新发起。"
            : "下载会中止并清理临时文件；当前安装不变，需要时可重新检查更新并下载。",
          confirmText: staged ? "取消待应用" : "取消下载",
          danger: true,
        });
        if (!confirmed) return;
        await runAction("cancel");
      };

      const confirmAndRollback = async () => {
        if (actionBusy) return;
        const target = String(update?.rollbackTarget || "");
        const confirmed = await askConfirm({
          title: "回滚到更新前的版本？",
          message: "会恢复更新前的备份文件，并由独立进程在完全退出 DSH 后执行。\n\n用户数据、配置与额外放进目录的文件不会受影响；回滚完成前请不要强制关机。",
          confirmText: "回滚",
          danger: true,
        });
        if (!confirmed) return;
        await runAction("rollback", target ? { txn: target } : {});
      };

      const scrollToId = (id) => {
        try {
          const el = typeof document !== "undefined" ? document.getElementById?.(id) : null;
          if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        } catch {}
      };
      const openAcknowledgements = () => { setAck(true); scrollToId("about-acknowledgements"); };

      const version = String(update?.currentVersion || data?.version || overview?.version || "—");
      const channel = String(update?.channel || "stable");
      const channelText = channel === "stable" ? "正式渠道" : channel;
      const installKind = String(update?.install?.kind || "");
      const kindText = installKind === "git" ? "开发工作区" : installKind === "distribution" ? "发行版安装" : installKind === "unknown" ? "未检测到安装记录" : "正在确认安装形态";
      const installedAt = update?.install?.installedAt ? fmtTime(update.install.installedAt) : "";
      const docs = Array.isArray(data?.docs) ? data.docs.filter((item) => item && (item.name || item.title)) : [];
      const docNames = docs.map((item) => String(item.name || `${item.title}.md`));
      const keyDocs = ABOUT_DOC_PRIORITY.filter((name) => docNames.includes(name)).map((name) => docs.find((item) => String(item.name || `${item.title}.md`) === name));
      const history = data?.history ?? null;
      const entries = Array.isArray(history?.entries) ? history.entries : [];
      const lastResult = releaseResultSummary(view.lastResult);
      const available = view.available;
      const pending = view.pending;
      const err = aboutErr;
      const updateFailure = actionError || updateErr;
      const updateStateLabel = updateLoaded ? view.title : "正在读取更新状态…";

      const updateCard = h(AboutInfoCard, {
        id: "update", title: "版本与更新",
        summary: `当前版本与发行版更新（${channelText}）`,
        badge: `v${version}`,
      },
        h("div", { className: "qbw-about-version-row" },
          h("div", { className: "qbw-about-version-main" },
            h("span", { className: "qbw-about-kicker" }, "当前版本"),
            h("div", { className: "qbw-about-version-value", "data-about-version": version }, `v${version}`),
            h("div", { className: "qbw-about-version-meta" }, `${kindText} · ${channelText}${installedAt ? ` · 安装于 ${installedAt}` : ""}`)),
          h("span", {
            className: "qbw-about-state", "data-update-state": view.state, "data-update-tone": view.tone || "neutral",
            "data-update-code": view.code || undefined, title: view.code || undefined,
          }, h("i", { "aria-hidden": "true" }), h("span", null, updateStateLabel))),

        h("div", { className: "qbw-about-update-copy", "data-update-body": view.state },
          h("p", { className: "qbw-about-update-title" }, view.title),
          h("p", { className: "qbw-about-update-text" }, view.detail),
          view.next ? h("p", { className: "qbw-about-next" }, h("b", null, "下一步"), h("span", null, view.next)) : null,
          view.showCode && view.code ? h("code", { className: "qbw-about-code", "data-update-code-text": "1" }, view.code) : null),

        available ? h("div", { className: "qbw-about-release", "data-update-available": available.version || "1" },
          h("div", { className: "qbw-about-release-head" },
            h("span", { className: "qbw-about-release-title" }, `新版本 v${available.version || "?"}`),
            h("span", { className: "qbw-badge ok" }, "可下载")),
          available.notes ? h("pre", { className: "qbw-about-release-notes", "data-update-notes": "1" }, String(available.notes)) : null,
          h("dl", { className: "qbw-about-meta-grid" },
            available.size ? [h("dt", { key: "size-k" }, "安装包大小"), h("dd", { key: "size-v", "data-update-size": "1" }, fmtBytes(available.size))] : null,
            available.publishedAt ? [h("dt", { key: "pub-k" }, "发布时间"), h("dd", { key: "pub-v" }, fmtTime(available.publishedAt))] : null,
            available.sha256 ? [h("dt", { key: "sha-k" }, "SHA-256"), h("dd", { key: "sha-v" }, h("code", { className: "qbw-about-code qbw-about-sha", "data-update-sha": "1" }, String(available.sha256)))] : null,
            available.minVersion ? [h("dt", { key: "min-k" }, "最低起始版本"), h("dd", { key: "min-v" }, `v${available.minVersion}`)] : null))
          : null,

        view.showProgress ? h("div", { className: "qbw-about-progress", "data-update-progress": view.progress?.phase || view.state },
          h("div", { className: "qbw-about-progress-head" },
            h("span", null, view.state === "verifying" ? "校验中" : "下载进度"),
            h("span", { "data-update-progress-text": "1" }, view.progressText || `${view.progress?.percent ?? 0}%`)),
          h("div", {
            className: "qbw-about-progress-track", role: "progressbar",
            "aria-label": view.state === "verifying" ? "校验进度" : "下载进度",
            "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(view.progress?.percent ?? 0),
          }, h("div", { className: "qbw-about-progress-fill", style: { width: `${view.progress?.percent ?? 0}%` } }))) : null,

        view.state === "staged" && pending ? h("div", { className: "qbw-about-staged", "data-update-pending": view.pendingOperation || "update" },
          h("div", null,
            h("b", null, view.pendingOperation === "rollback" ? "回滚已排队，等待完全退出 DSH" : "更新已排队，等待完全退出 DSH"),
            h("div", { className: "qbw-hint" },
              view.pendingOperation === "rollback"
                ? `恢复 v${pending.to || pending.from || version} 的备份；完成后才会变为旧版本。`
                : `v${pending.from || version} → v${pending.to || "?"}；现在没有覆盖任何正在运行的文件。`))) : null,

        updateFailure ? h("div", { className: "qbw-about-inline-error", role: "alert", "data-update-error": "1" },
          h("b", null, actionError ? "更新操作没有完成" : "读不到发行版更新服务"),
          h("span", null, updateFailure.error || "未知错误"),
          updateFailure.code ? h("code", { className: "qbw-about-code", "data-update-error-code": "1" }, updateFailure.code) : null,
          updateFailure.hint ? h("span", { className: "qbw-hint", "data-update-error-hint": "1" }, `建议：${updateFailure.hint}`) : null) : null,

        lastResult ? h("div", { className: "qbw-about-result", "data-update-result": lastResult.status },
          h("div", { className: "qbw-about-result-head" },
            h("span", null, "上次结果"),
            h("span", { className: "qbw-badge " + (lastResult.status === "applied" ? "ok" : lastResult.status === "rolled-back" ? "warn" : "bad") }, lastResult.label)),
          h("div", { className: "qbw-about-result-meta" }, `${lastResult.route}${lastResult.at ? ` · ${fmtTime(lastResult.at)}` : ""}${lastResult.backupId ? ` · 备份 ${lastResult.backupId}` : ""}`),
          lastResult.code ? h("code", { className: "qbw-about-code" }, lastResult.code) : null,
          lastResult.error ? h("div", { className: "qbw-hint" }, lastResult.error) : null,
          lastResult.status === "rollback-failed" && lastResult.hint ? h("div", { className: "qbw-hint" }, lastResult.hint) : null) : null,

        h("div", { className: "qbw-about-actions", "data-about-actions": "update" },
          view.state === "available" ? h(Btn, {
            "data-about-action": "download", onClick: () => void runAction("download"),
            disabled: !view.canDownload,
          }, view.downloadingInFlight ? "下载中…" : "下载更新") : null,
          view.state === "available" && view.canCheck ? h(Btn, {
            kind: "qbw-btn3", "data-about-action": "check", onClick: () => void runAction("check"), disabled: Boolean(actionBusy),
          }, actionBusy === "check" ? "检查中…" : "重新检查") : null,
          view.state === "checking" || view.state === "idle" || view.state === "up-to-date" || view.state === "error" || view.state === "failed-verify" || view.state === "rolled-back" || view.state === "applied" || view.state === "rollback-failed"
            ? (view.canCheck || actionBusy === "check" || view.state === "checking"
              ? h(Btn, {
                "data-about-action": "check", onClick: () => void runAction("check"), disabled: Boolean(actionBusy) || view.state === "checking",
              }, actionBusy === "check" || view.state === "checking" ? "检查中…" : view.state === "error" || view.state === "failed-verify" || view.state === "rolled-back" ? "重试检查" : "检查更新")
              : null)
            : null,
          view.canCancel || actionBusy === "cancel" ? h(Btn, {
            kind: "qbw-btn2", "data-about-action": "cancel", onClick: () => void confirmAndCancel(), disabled: actionBusy === "cancel",
          }, actionBusy === "cancel" ? "正在取消…" : view.cancelLabel) : null,
          view.canRollback || actionBusy === "rollback" ? h(Btn, {
            kind: "qbw-btn2", "data-about-action": "rollback", onClick: () => void confirmAndRollback(), disabled: Boolean(actionBusy),
          }, actionBusy === "rollback" ? "正在排队回滚…" : view.rollbackLabel) : null,
          h(Btn, {
            kind: "qbw-btn3", "data-about-action": "refresh", onClick: () => { setActionError(null); void loadUpdate(); }, disabled: !updateLoaded || Boolean(actionBusy),
          }, "刷新状态"),
          view.state === "dev-workspace" ? h("span", { className: "qbw-hint", "data-update-dev-note": "1" }, "不会执行检查下载、应用或回滚写操作") : null,
          view.state === "unconfigured" ? h("span", { className: "qbw-hint", "data-update-unconfigured-note": "1" }, "不能用「已是最新」代替未配置状态") : null),
        null);

      const projectCard = h(AboutInfoCard, {
        id: "project", title: "项目与许可",
        summary: "sim-agi 角色运行框架与外部能力适配层",
        badge: ABOUT_LICENSE.project,
      },
        h("p", { className: "qbw-about-statement", "data-about-statement": "1" },
          "GENZAI 是 sim-agi 角色运行框架与外部能力适配层。外部模型、平台运行时、平台账号、语音包与技能需自备并接入；本项目本体不把这些第三方能力打包成内置。"),
        h("div", { className: "qbw-about-facts", "data-about-facts": "1" },
          h("div", { className: "qbw-about-fact" }, h("span", null, "版本"), h("b", null, `v${data?.version || overview?.version || version}`)),
          h("div", { className: "qbw-about-fact" }, h("span", null, "许可"), h("b", null, ABOUT_LICENSE.project)),
          h("div", { className: "qbw-about-fact is-wide" }, h("span", null, "版权署名"), h("b", null, ABOUT_LICENSE.copyright))),
        h("div", { className: "qbw-about-actions", "data-about-actions": "project" },
          h(Btn, { kind: "qbw-btn2", "data-about-link": "guide", onClick: () => setGuideOpen((v) => !v), "aria-expanded": guideOpen ? "true" : "false" }, guideOpen ? "收起安装与更新指南" : "安装与更新指南"),
          h(Btn, { kind: "qbw-btn2", "data-about-link": "acknowledgements", onClick: openAcknowledgements }, "致谢与需自备"),
          h(Btn, { kind: "qbw-btn2", "data-about-link": "license", onClick: openAcknowledgements }, "许可证与第三方边界")),
        guideOpen ? h("div", { className: "qbw-about-guide", "data-about-guide": "1" },
          h("b", null, "安装与更新指南"),
          h("ul", { className: "qbw-about-guide-list" },
            h("li", null, "发行版：点「检查更新」→「下载更新」；校验通过后完全退出 DSH，再打开时由独立进程应用（失败自动回滚）。"),
            h("li", null, "开发工作区：不执行应用内更新；请用 git pull / 切换分支，再完全重启 DSH。"),
            h("li", null, "手动安装：使用正式发行包与安装器；不要把应用内更新当作开发工作区的更新方式。"),
            h("li", null, "详细说明见随包文档 docs/RELEASE.md、docs/VERSION.md（各版本）与 docs/DATA-HOME.md（数据位置）。"))) : null,
        err ? h("div", { className: "qbw-about-inline-error", role: "alert", "data-about-error": "1" },
          h("b", null, "读取项目信息失败"),
          h("span", null, err.error),
          err.code ? h("code", { className: "qbw-about-code" }, err.code) : null,
          err.hint ? h("span", { className: "qbw-hint" }, `建议：${err.hint}`) : null,
          h("div", null, h(Btn, { kind: "qbw-btn2", onClick: () => { setAboutErr(null); void loadAbout(); }, disabled: !aboutLoaded }, "重试读取"))) : null,
        h("details", { className: "qbw-about-meta", "data-about-meta": "1" },
          h("summary", null, "项目信息与随包文档"),
          h("dl", { className: "qbw-about-kv" },
            h("dt", null, "插件包"), h("dd", null, data?.plugin || "dsh-genzai-sim-agi"),
            h("dt", null, "安装路径"), h("dd", null, data?.paths?.plugin || "—"),
            h("dt", null, "项目路径"), h("dd", null, data?.paths?.root || "—"),
            h("dt", null, "版本来源"), h("dd", null, data?.versionSource || "package.json"),
            h("dt", null, "开发调试放行"), h("dd", null,
              data?.developerMode ? "已开启（可在安全页关闭）" : "关闭（推荐保持关闭）",
              h(HoverHint, { label: "开发调试放行说明", text: "只放行「外网可达」这条检查，不等于给 AI 开发权限；开发完请关掉。" })),
            h("dt", null, "许可与声明"), h("dd", null, `Apache-2.0 · ${ABOUT_LICENSE.copyright} · 详见根 LICENSE / NOTICE 与 docs/ACKNOWLEDGEMENTS.md`)),
          docs.length ? h("div", { className: "qbw-about-docs", "data-about-docs": String(docs.length) },
            h("div", { className: "qbw-hint" }, `随包文档（${docs.length} 篇，位于项目 docs/ 目录）`),
            h("div", { className: "qbw-chips" }, ...keyDocs.map((d, i) => h("span", { key: d.name || d.title || i, className: "qbw-chip", title: d.name || d.title }, d.title || d.name))),
            h("details", { className: "qbw-about-alldocs" },
              h("summary", null, "查看全部随包文档"),
              h("div", { className: "qbw-chips" }, ...docs.map((d, i) => h("span", { key: `${d.name || d.title}-${i}`, className: "qbw-chip", title: d.name || d.title }, d.title || d.name))))) : h("div", { className: "qbw-hint" }, aboutLoaded ? "没有读到随包文档列表。" : "正在读取随包文档…")),
        null);

      // 社区卡：与「项目与许可」同栏、同 AboutInfoCard 骨架；群号/UID 用等宽代码样式，
      // 入口只放 GitHub + 两个群号 + 两个 B站号（不放个人 QQ、不放邮箱）。
      const communityCard = h(AboutInfoCard, {
        id: "community", title: "社区",
        summary: "两个 QQ 群、两个 B站 号与 GitHub",
        badge: "公开",
      },
        h("div", { className: "qbw-about-facts qbw-about-community", "data-about-community": "1" },
          ...ABOUT_COMMUNITY.groups.map((group) => h("div", { key: group.number, className: "qbw-about-fact", "data-about-group": group.field },
            h("span", null, `QQ 群 · ${group.name}`),
            h("b", null,
              h("code", { className: "qbw-about-code" }, group.number),
              h("span", { className: "qbw-about-fact-note" }, group.note)))),
          ...ABOUT_COMMUNITY.bili.map((account) => h("div", { key: account.uid, className: "qbw-about-fact", "data-about-bili": account.field },
            h("span", null, `B站 · ${account.name}`),
            h("b", null, h("code", { className: "qbw-about-code" }, `UID ${account.uid}`))))),
        h("div", { className: "qbw-about-community-links", "data-about-community-links": "1" },
          h(AboutExternalLink, {
            href: ABOUT_COMMUNITY.repoUrl, "data-about-community-link": "repo",
            title: `GitHub 仓库：${ABOUT_COMMUNITY.repo}（Bug、功能建议、文档修正、PR）`,
          }, "GitHub 仓库"),
          ...ABOUT_COMMUNITY.links.map((link) => h(AboutExternalLink, {
            key: link.path, href: `${ABOUT_COMMUNITY.repoUrl}/blob/main/${link.path}`,
            "data-about-community-link": link.path, title: link.title,
          }, link.label))),
        h("p", { className: "qbw-about-community-note" },
          "不放个人 QQ、不放邮箱；群规、加群与角色报备见 docs/COMMUNITY.md，安全漏洞走 GitHub 私密报告。"));

      const updateRecord = showFullLog
        ? h("pre", { className: "qbw-code qbw-changelog-pre qbw-about-changelog", "data-changelog-full": "1" }, data?.changelog?.text || (err ? "读取更新日志失败；请重试读取项目信息。" : (data ? "还没有可显示的更新日志。" : "读取中…")))
        : h("div", { className: "qbw-about-timeline", "data-changelog-timeline": "1" },
          entries.length
            ? entries.slice(0, 8).map((entry, index) => h("div", { key: `${entry.version || "unreleased"}-${entry.date}-${index}`, className: "qbw-about-entry" },
              h("div", { className: "qbw-about-entry-head" },
                h("span", null, entry.unreleased ? "未发布（下一版）" : `v${entry.version}`),
                entry.date ? h("span", { className: "qbw-badge" }, entry.date) : null),
              entry.title ? h("p", { className: "qbw-about-entry-title" }, entry.title) : null,
              (entry.items ?? []).length
                ? h("div", { className: "qbw-about-entry-items" }, ...entry.items.map((item, i) => h("div", { key: i }, `· ${item}`)))
                : null))
            : history == null && !err
              ? h("div", { className: "qbw-hint" }, "读取中…")
              : h(EmptyState, { title: "还没有更新记录", when: "发布新版本后，更新说明会自动显示在这里。" }),
          history && history.total > 8 ? h("div", { className: "qbw-hint" }, `只显示最近 8 条（共 ${history.total} 条）；展开可看完整内容。`) : null);

      return h("div", { className: "qbw-about-page", "data-about-page": "1" },
        h(AboutNotice, null),

        h("div", { className: "qbw-about-grid", "data-about-grid": "1" }, updateCard, projectCard, communityCard),

        h("div", { className: "qbw-about-folds", "data-about-folds": "1" },
          h(ThemeAppearanceCard, { theme, toast }),

          h(CollapsibleCard, {
            id: "about-changelog", title: "更新记录", count: history?.total ?? null,
            summary: showFullLog ? "正在查看完整更新日志" : (history?.total ? `最近 8 条时间线 · 共 ${history.total} 条` : "查看版本时间线与完整更新日志"),
            defaultCollapsed: true, storageVersion: 3, className: "qbw-about-fold qbw-changelog-fold",
          },
            updateRecord,
            h("div", { className: "qbw-about-fold-actions" },
              h(Btn, { kind: "qbw-btn2", "data-changelog-toggle": "1", onClick: () => setShowFullLog((v) => !v) }, showFullLog ? "看时间线" : "展开完整更新日志"),
              data?.changelog?.truncated ? h("span", { className: "qbw-hint" }, `完整日志共 ${data.changelog.totalLines} 行，上面为前 120 行`) : null,
              data?.changelog?.error && !err ? h("span", { className: "qbw-hint" }, "完整日志读取失败，请重试读取项目信息。") : null)),

          h(AboutParamsFold, {
            qq, bili, unified, setQqPath, setBiliPath, setUnifiedPath,
            busy, defaults, dirty, onSave, goTab,
            paramsIntent, onParamsIntentConsumed,
          }),

          h(CollapsibleCard, {
            id: "about-acknowledgements", title: "致谢与需自备",
            summary: "第三方各按原许可 · Apache-2.0 仅覆盖本项目有权许可的部分",
            open: ackOpen, onToggle: (nextOpen) => setAck(nextOpen), storageVersion: 3,
            className: "qbw-about-fold qbw-about-ack-fold",
          },
            h("div", { className: "qbw-about-ack", "data-about-ack": "1" },
              h("div", { className: "qbw-about-ack-section", "data-about-legal": "1" },
                h("h4", null, "许可与第三方边界"),
                h("p", null, `本项目有权许可的部分（代码、原创文档与原创 LOGO「星汐鲸 / Star-spout Whale」等）采用 ${ABOUT_LICENSE.project}，版权署名为 ${ABOUT_LICENSE.copyright}，全文见根 LICENSE。`),
                h("p", null, "本产品含第三方组件，各按原许可（见 docs/THIRD-PARTY.md 与各组件 NOTICE/LICENSE）；Apache-2.0 仅覆盖本项目有权许可的部分，不包含任何第三方组件，也不替第三方授予权利。"),
                h("p", null, "SnowLuma 与 @snowluma/* 是第三方 QQ 运行时/依赖，不随包分发，需自备；具体适用许可以其官方发布为准（本次未能从上游核实）。postinstall 会机械修补本机 node_modules 安装副本（只补相对导入的 .js 扩展名），不修改任何上游源码仓库。"),
                h("p", null, "素材公开边界：assets/deepseek娘.png、assets/pet-character/**、pet-app/assets/ 下的小图标与占位素材仅作本机开发/示例；本机保留、不删不改原图；公开发行包与公开仓库都不含 assets/**；不属于本项目 Apache-2.0 授权；未来若要公开这些素材，需要主人重新拍板（见 docs/DECISIONS.md 的素材公开边界决策）。")),
              ...ABOUT_BOUNDARY_GROUPS.map((group) => h("div", { key: group.id, className: "qbw-about-ack-section", "data-about-ack-group": group.id },
                h("h4", null, group.title),
                h("ul", { className: "qbw-about-ack-list" }, ...group.items.map((item, i) => h("li", { key: i }, item))))),
              h("p", { className: "qbw-hint", "data-about-ack-docs": "1" }, `完整可追溯清单（名称、上游、许可、用途、是否随包、需自备）见 docs/ACKNOWLEDGEMENTS.md；第三方声明与保留的许可文件见 docs/THIRD-PARTY.md。以上为工程说明，不是法律意见。`)))));
    }
