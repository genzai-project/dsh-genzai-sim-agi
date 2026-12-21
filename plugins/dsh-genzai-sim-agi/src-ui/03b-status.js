/* ============================================================================
 * 03b-status —— P77-S7 子系统状态真值表（CONTRACT §1.2）前端镜像
 *
 * 与 src/subsystems/status.js 同一口径（该文件是服务端真源；这里是不能 import 的浏览器镜像，
 * 由 scripts/test-p77-s7-status-diagnostics.mjs 对拍两边的每一行真值矩阵）：
 *   · 关闭 → 中性灰（""），不看残留 running / error，永不告警、不进失败统计；
 *   · 启用 + 启动中 / 待任务 / 无法确认 / 选装未配置 → 中性（不算失败）；
 *   · 启用 + 运行中 + 无 error → 绿 good；
 *   · 启用 + 已开但没跑起来 → 黄 warn（提示色，不是失败）；
 *   · 启用 + 真实失败（error 非空 / 确认的链路断开）→ 红 bad，只有这一档 countsAsIssue=true。
 * 顶栏六子系统药丸（17-app.js）、开关页（07-overview.js / 07b-processes.js / 07c-life-status.js）、
 * 健康横幅（07a-health-banner.js）、诊断页（12-tabs-memory.js）都消费这一份，禁止各写一套。
 * ========================================================================== */
    /** good|ok→good，warn→warn，bad→bad；其余（off/idle/unknown/missing/none/空）→ ""（中性灰）。 */
    function statusTruthTone(tone) {
      const value = String(tone ?? "").trim();
      if (value === "good" || value === "ok") return "good";
      if (value === "warn" || value === "bad") return value;
      return "";
    }

    /** 把真值 tone 映射到旧组件/徽标/圆点/磁贴的 class 名（绿色在旧 CSS 里叫 ok）。 */
    function statusToneClass(tone) {
      const t = statusTruthTone(tone);
      return t === "good" ? "ok" : t;
    }

    /** 把真值 tone 映射到 StatusCard / StatusHero 的 tone（good | warn | bad | ""）。 */
    function statusCardTone(tone) {
      return statusTruthTone(tone);
    }

    function statusTruthResult(key, tone, label, extra) {
      const t = statusTruthTone(tone);
      return Object.assign({
        key, state: key, tone: t, label,
        countsAsIssue: t === "bad", countsAsFailure: t === "bad",
      }, extra || {});
    }

    /**
     * 契约 §1.2 真值表（通用子系统）。
     * 入参：{ enabled, running, armed, starting, error, unknown, optional, configured }
     */
    function deriveSubsystemStatus(input) {
      const src = input && typeof input === "object" ? input : {};
      const enabled = src.enabled === true;
      const running = src.running === true;
      const armed = src.armed === true;
      const starting = src.starting === true;
      const unknown = src.unknown === true;
      const error = String(src.error ?? "").trim();
      const optional = src.optional === true;
      const configured = src.configured === true;

      if (optional && configured !== true) {
        return statusTruthResult("optional", "", String(src.optionalLabel || "").trim() || "未配置（可选）", {
          detail: String(src.optionalDetail || "").trim() || "需自备；想用对应能力时再补，不影响其它功能",
          active: false, needsSelfProvided: true,
        });
      }
      if (!enabled) {
        return statusTruthResult("off", "", "已关闭", {
          detail: String(src.offDetail || "").trim(), active: false, lingering: running || Boolean(error),
        });
      }
      if (unknown) {
        return statusTruthResult("unknown", "", "无法确认", {
          detail: String(src.unknownDetail || "").trim() || "读不到运行态；稍后刷新重试", active: true,
        });
      }
      if (error) {
        return statusTruthResult("error", "bad", `出错：${error}`, { detail: error, reason: error, active: true });
      }
      if (starting && !running) {
        return statusTruthResult("starting", "", "启动中…", {
          detail: String(src.startingDetail || "").trim() || "启动请求已发，等首个运行态", active: true,
        });
      }
      if (armed && !running) {
        return statusTruthResult("pending", "", String(src.pendingLabel || "").trim() || "已开启，待任务", {
          detail: String(src.pendingDetail || "").trim() || "已就绪，等主循环派任务；待命不烧 token", active: true,
        });
      }
      if (running) {
        return statusTruthResult("running", "good", String(src.runningLabel || "").trim() || "运行中", {
          detail: String(src.runningDetail || "").trim() || "运行中", active: true,
        });
      }
      return statusTruthResult("warn", "warn", String(src.warnLabel || "").trim() || "已开启，还没跑起来", {
        detail: String(src.warnDetail || "").trim(), active: true,
      });
    }

    /** QQ（桥接 + SnowLuma + QQ 开关）复合状态；与诊断/顶栏/总控同源。 */
    function deriveQqStatus(input) {
      const src = input && typeof input === "object" ? input : {};
      const enabled = src.enabled === true;
      const bridgeRunning = src.bridgeRunning === true;
      const bridgeOk = src.bridgeOk !== false;
      const bridgeError = String(src.bridgeError ?? "").trim();
      const snowConnected = src.snowConnected === true;
      const snowEver = src.snowEverConnected === true;
      const snowConfigured = src.snowConfigured === true;

      if (!enabled) {
        return statusTruthResult("off", "", "已关闭", {
          detail: bridgeRunning ? "开关关着；桥接进程仍在跑（工具通道），不当作 QQ 告警" : "已关闭；QQ 收发与唤醒都不会用",
          active: false, lingering: bridgeRunning || Boolean(bridgeError),
        });
      }
      if (src.unknown === true) {
        return statusTruthResult("unknown", "", "无法确认", { detail: "读不到桥接 / SnowLuma 运行态；稍后刷新重试", active: true });
      }
      if (!bridgeRunning) {
        return statusTruthResult("warn", "warn", "已开启，桥接没在跑", {
          detail: "到「开关 → 进程启动」启动 QQ 桥接；桥接是所有子系统的工具通道", active: true,
        });
      }
      if (!bridgeOk) {
        return statusTruthResult("error", "bad", `出错：${bridgeError || "桥接状态异常"}`, {
          detail: bridgeError || "桥接在跑但状态接口异常：看「诊断」或重启桥接", reason: bridgeError, active: true,
        });
      }
      if (!snowConnected) {
        if (snowEver) {
          return statusTruthResult("error", "bad", "出错：SnowLuma 掉线", {
            detail: "QQ 消息收发不可用；启动 / 重启 SnowLuma 并扫码登录（恢复后看护事件会自动失效）",
            reason: "SnowLuma 曾连上后掉线", active: true,
          });
        }
        if (!snowConfigured) {
          return statusTruthResult("warn", "warn", "已开启，还没配置 SnowLuma", {
            detail: "QQ 收发需要第三方 SnowLuma（不随包分发、需自备）：到「QQ → 详细设置 → SnowLuma 连接与启动」填地址/令牌，或启动它后点自动发现", active: true,
          });
        }
        return statusTruthResult("warn", "warn", "已开启，SnowLuma 还没连上", {
          detail: "启动 SnowLuma 并扫码登录；从未连上不算断线，只作可处理提示", active: true,
        });
      }
      return statusTruthResult("running", "good", "运行中", {
        detail: "桥接在跑 · SnowLuma 已连（QQ 收发通道可用）", active: true,
      });
    }

    /** 微信（桥接托管的调度 + 微信开关）复合状态；小助手/适配是诊断里单列的依赖项。 */
    function deriveWechatStatus(input) {
      const src = input && typeof input === "object" ? input : {};
      const enabled = src.enabled === true;
      const bridgeRunning = src.bridgeRunning === true;
      const bridgeOk = src.bridgeOk !== false;
      const bridgeError = String(src.bridgeError ?? "").trim();
      const dispatchError = String(src.dispatchError ?? "").trim();

      if (!enabled) {
        return statusTruthResult("off", "", "已关闭", {
          detail: bridgeRunning ? "开关关着；小助手 / 微信运行时是否在跑不影响开关结论" : "已关闭（默认）；微信收发与唤醒都不会用",
          active: false, lingering: bridgeRunning || Boolean(dispatchError),
        });
      }
      if (src.unknown === true) {
        return statusTruthResult("unknown", "", "无法确认", { detail: "读不到桥接 / 微信运行态；稍后刷新重试", active: true });
      }
      if (dispatchError) {
        return statusTruthResult("error", "bad", `出错：${dispatchError}`, { detail: dispatchError, reason: dispatchError, active: true });
      }
      if (!bridgeRunning) {
        return statusTruthResult("warn", "warn", "已开启，桥接没在跑", {
          detail: "微信运行时由桥接托管：到「开关 → 进程启动」启动 QQ 桥接", active: true,
        });
      }
      if (!bridgeOk) {
        return statusTruthResult("error", "bad", `出错：${bridgeError || "桥接状态异常"}`, {
          detail: bridgeError || "桥接在跑但状态接口异常：看「诊断」或重启桥接", reason: bridgeError, active: true,
        });
      }
      return statusTruthResult("running", "good", "运行中", {
        detail: "桥接在跑，微信运行时由桥接托管；小助手 / 登录状态见「微信」页或诊断的「微信小助手」项", active: true,
      });
    }
