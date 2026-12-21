/* ============================================================================
 * 16p-pet —— 「技能 → 桌宠」页（信息架构重构版：顶部一条状态 + 四个默认折叠组）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 数据真源在宿主：GET /pet/status（含 S2 的 motion 段）、/pet/settings、/pet/desktop、
 * /pet/menu、/pet/workbench、/pet/motion；写操作全部走既有 POST 接口。
 * 这一页只做控制面与只读诊断：不直接读写租约/运行目录，不手改数据文件。
 * 页面结构（默认全折叠，顶部状态与快捷操作除外）：
 *   形象与动作（含轻量「姿态与动作链」卡） / 陪伴与说话 / 眼睛与电脑权限 / 维护与诊断。
 * ========================================================================== */
    /** 设置合并：只把页面改的键写回，避免把后端返回的未知键覆盖掉。 */
    function petSettingPatch(current, patch) {
      return { ...(current && typeof current === "object" ? current : {}), ...(patch || {}) };
    }

    /** 相位表（与桌宠侧保持一致；新页只在「维护与诊断 → 相位预览」里做调试）。 */
    const PET_PHASE_OPTIONS = [
      ["thinking", "思考"],
      ["tool", "干活"],
      ["waiting", "等你"],
      ["asking", "叫你"],
      ["helper", "帮你"],
      ["queued", "排队"],
      ["done", "完成"],
      ["failed", "出错"],
      ["idle", "闲着"],
    ];

    function petPhaseLabel(id) {
      const found = PET_PHASE_OPTIONS.find((item) => item[0] === id);
      return found ? found[1] : String(id || "");
    }

    // 运行中失败/回退的页面文案（只读、大白话）。常显 ≤80 字，细节进问号；
    // 不显示内部 id/轮次号/源码路径；宿主接口已把事件码/层/动作脱敏成白名单字段。
    const PET_RUNTIME_LAYERS = {
      frame: "帧包", live2d: "Live2D", hybrid: "混合", mesh: "备用形象",
      placeholder: "占位小鱼", whale: "小鲸鱼", idle: "待机", renderer: "画面", main: "主程序",
    };
    const PET_RUNTIME_ACTIONS = {
      idle: "待机", walk: "走路", run: "跑步", sit: "坐着", sleep: "睡觉", stretch: "伸懒腰",
      pat: "摸头", scared: "被吓", sleepy: "犯困", celebrate: "庆祝", talk: "说话", drag: "被拖",
      work: "干活", click: "被点", done: "完成", peek: "偷看", caught: "被抓包", pose: "摆姿势",
    };
    const PET_RUNTIME_CODES = {
      "frame-video-error": "视频解码失败",
      "frame-play-failed": "播放失败",
      "frame-action-timeout": "动作没加载出来",
      "frame-clip-missing": "动作文件缺失",
      "frame-action-error": "动作请求失败",
      "frame-request-failed": "动作请求失败",
      "frame-create-failed": "没启动起来",
      "frame-render-failed": "渲染失败",
      "frame-render-stalled": "画面卡住了",
      "frame-idle-failed": "待机视频坏了",
      "frame-action-failed": "动作失败",
      "live2d-create-failed": "没启动起来",
      "live2d-render-failed": "渲染失败",
      "live2d-idle-ambiguous": "待机不确定",
      "live2d-idle-missing": "缺待机动作",
      "live2d-idle-play-failed": "待机播不了",
      "mesh-create-failed": "没启动起来",
      "mesh-render-failed": "渲染失败",
      "hybrid-no-layer": "两层都不可用",
      "render-loop-error": "画面出错了",
      "render-stalled": "画面卡住了",
      "renderer-crashed": "进程崩溃了",
    };
    const PET_RUNTIME_FALLBACK_REASONS = {
      "frame-action-failed": "帧包动作失败，已回到 Live2D 待机",
      "frame-action-timeout": "帧包动作超时，已回到 Live2D 待机",
      "frame-idle-failed": "帧包待机坏了，已切到 Live2D",
      "live2d-render-failed": "Live2D 渲染失败，已切到帧包",
      "live2d-create-failed": "Live2D 没启动起来，已用帧包",
      "live2d-idle-ambiguous": "Live2D 待机不确定，已用帧包",
      "live2d-idle-missing": "Live2D 缺待机动作，已用帧包",
      "live2d-idle-play-failed": "Live2D 待机播不了，已用帧包",
      "hybrid-no-layer": "混合两层不可用，已换备用形象",
      "render-stalled": "画面卡住，已换安全形象",
      "render-loop-error": "画面出错，已换安全形象",
      "renderer-crashed": "画面进程崩溃，已自动重载",
    };

    /** 皮肤级回退文案（只是原因 → 大白话；不显示内部 id/路径）。 */
    function petSkinFallbackText(reason) {
      const raw = String(reason || "");
      const base = raw.startsWith("fallback-") ? raw.slice("fallback-".length) : raw;
      if (base === "missing-skin") return "没找到这套皮肤，已换用可用形象";
      if (base === "bad-skin") return "这套皮肤文件有问题，已换用可用形象";
      if (base === "no-backend") return "这套皮肤两层都不可用，已换用可用形象";
      if (base === "frame-pack-missing") return "帧包不完整";
      if (base === "live2d-model-missing") return "缺 Live2D 模型，已用帧包";
      if (raw.startsWith("runtime-")) return "运行中出错，已自动换用可用形象";
      return "已自动换用可用形象";
    }

    /** P77-FIX2：形态选择词表（与桌面右键菜单一致；只用小写 pro/flash 与 ta）。 */
    const PET_FORM_MODE_LABELS = { auto: "自动", pro: "只用 pro", flash: "只用 flash" };
    const PET_FORM_FLASH_REASONS = {
      missing: "没装 flash 素材",
      "bad-skin": "flash 皮肤文件有问题",
      "load-failed": "flash 加载失败",
      "motion-unavailable": "动作图没起来",
      "motion-no-flash": "动作图没有 flash 能力",
      "pack-missing": "缺 flash 帧包",
      "flash-only-skin": "这套皮肤只有 flash 身体",
    };
    function petFormFlashReasonText(reason) {
      return PET_FORM_FLASH_REASONS[String(reason || "")] || "flash 不可用";
    }

    function petRuntimeLayerText(name) {
      return PET_RUNTIME_LAYERS[String(name || "")] || "当前形象";
    }

    function petRuntimeActionText(name) {
      const key = String(name || "");
      if (PET_RUNTIME_ACTIONS[key]) return PET_RUNTIME_ACTIONS[key];
      if (/^expr-/.test(key)) return "表情";
      if (/^idle-/.test(key)) return "待机方向";
      if (/^clip:/.test(key)) return "动作";
      return key ? "某个动作" : "";
    }

    function petRuntimeCodeText(code) {
      return PET_RUNTIME_CODES[String(code || "")] || "运行出了点问题";
    }

    function petRuntimeFallbackText(from, to) {
      const toText = String(to || "");
      if (toText === "idle") return "已回到待机";
      if (toText === "placeholder") return "已换成占位小鱼";
      if (!toText) return "已自动回退";
      if (from && String(from) === toText && (toText === "frame" || toText === "live2d")) {
        return toText === "frame" ? "已回到帧包待机" : "已回到 Live2D 待机";
      }
      return `已切到${petRuntimeLayerText(toText)}`;
    }

    /** 运行诊断视图：{text 常显≤80字, hint 问号详情, tone}；只读脱敏字段，不拼内部 id/路径。 */
    function petRuntimeDiagView(skinInfo) {
      const run = skinInfo && typeof skinInfo === "object" && skinInfo.running && typeof skinInfo.running === "object"
        ? skinInfo.running
        : null;
      const ask = "出问题只记事件类型、动作和层，不记聊天内容、标题、文件路径或密钥。";
      if (!run) {
        return { text: "运行诊断：等桌宠上报", hint: `启停桌宠后这里会显示当前形象和自动回退情况。${ask}`, tone: "" };
      }
      const runtime = run.runtime && typeof run.runtime === "object" ? run.runtime : null;
      if (!run.backend && !runtime) {
        return { text: "桌宠还没启动，启动后这里显示运行诊断", hint: `等桌宠跑起来并上报一次后，这里会显示当前形象和自动回退情况。${ask}`, tone: "" };
      }
      const last = runtime && runtime.lastFailure && typeof runtime.lastFailure === "object" ? runtime.lastFailure : null;
      const fb = runtime && runtime.lastFallback && typeof runtime.lastFallback === "object" ? runtime.lastFallback : null;
      const fallbackCount = runtime ? Math.max(0, Number(runtime.fallbackCount) || 0) : 0;
      const failureCount = runtime ? Math.max(0, Number(runtime.failureCount) || 0) : 0;
      const layerKey = String(run.activeLayer || run.backend || "");
      const currentLayer = petRuntimeLayerText(layerKey);
      const knownLayer = Boolean(PET_RUNTIME_LAYERS[layerKey]);
      let text = "";
      let hint = "";
      let tone = "";
      if (run.packFallback === true) {
        text = "当前帧包不完整，已自动换用备用帧包";
        tone = "warn";
        hint = `启动时发现当前帧包缺文件或清单不对，已退回内置备用帧包，不白屏。${ask}`;
      } else if (last && fb) {
        const layer = petRuntimeLayerText(String(last.layer || fb.from || ""));
        const action = petRuntimeActionText(String(last.action || fb.action || ""));
        const what = petRuntimeCodeText(String(last.code || ""));
        const toText = petRuntimeFallbackText(String(fb.from || ""), String(fb.to || ""));
        text = `${layer}${action ? `「${action}」` : ""}${what}，${toText}`;
        tone = "warn";
        hint = `最近一次自动回退：${toText}。累计失败 ${failureCount} 次、回退 ${fallbackCount} 次；重复失败会先回到安全待机并暂停重试。${ask}`;
      } else if (last) {
        const layer = petRuntimeLayerText(String(last.layer || ""));
        const action = petRuntimeActionText(String(last.action || ""));
        const what = petRuntimeCodeText(String(last.code || ""));
        text = `${layer}${action ? `「${action}」` : ""}${what}，已回到安全状态`;
        tone = "warn";
        hint = `最近一次失败已记录；持续失败会切到能用的后端或备用形象。累计失败 ${failureCount} 次、回退 ${fallbackCount} 次。${ask}`;
      } else if (run.skinFallback === true) {
        // 启动期就换到备用皮肤/帧包（运行时没有 lastFailure/lastFallback）；运行中回退走上面的失败详情。
        const actual = run.activeSkinName ? `「${String(run.activeSkinName).slice(0, 24)}」` : "可用形象";
        text = `设置的形象不可用，已自动换用${actual}`;
        tone = "warn";
        hint = `请求的形象不可用，已自动换用${actual}；设置没有被改写。${ask}`;
      } else if (fb) {
        text = petRuntimeFallbackText(String(fb.from || ""), String(fb.to || "")) || "已自动回退";
        tone = "warn";
        hint = `最近一次自动回退已记录；${knownLayer ? `当前在${currentLayer}。` : ""}累计回退 ${fallbackCount} 次。${ask}`;
      } else if (run.fallbackReason) {
        text = PET_RUNTIME_FALLBACK_REASONS[String(run.fallbackReason)] || "运行中出过问题，已自动回退";
        tone = "warn";
        hint = `${knownLayer ? `当前在${currentLayer}；` : ""}详细原因只记事件类型，不记正文或路径。${ask}`;
      } else {
        text = knownLayer ? `运行正常 · 当前在${currentLayer}` : "运行正常";
        hint = `运行正常${knownLayer ? `：当前${currentLayer}` : ""}。动作或画面出错会自动回到安全待机、换用另一层或备用形象，不白屏。${ask}`;
      }
      return { text: String(text).slice(0, 80), hint, tone };
    }

    /** 经典逐帧动作包的参考清单（真实可用动作以 /pet/workbench 的 framePack 为准）。 */
    const PET_FRAME_ACTIONS = [
      ["idle", "待机", "循环"],
      ["click", "点击回应", "one-shot"],
      ["drag", "被拖拽", "循环"],
      ["work", "工作", "循环"],
      ["sleep", "小憩", "循环"],
      ["scared", "被吓一跳", "one-shot"],
      ["done", "雀跃庆祝", "one-shot"],
    ];

    /** 眼睛/桌面卡（前台摘要、打码类别、试拍/看图）。 */
    const PET_EYE_MASKS = [
      ["phone", "手机号"],
      ["id", "身份证"],
      ["bank", "银行卡"],
      ["email", "邮箱"],
      ["ip", "IP"],
      ["key", "密钥"],
      ["address", "地址"],
    ];
    const PET_EYE_INTERVALS = [
      [60000, "1 分钟"],
      [300000, "5 分钟（默认）"],
      [600000, "10 分钟"],
      [900000, "15 分钟"],
      [1800000, "30 分钟"],
    ];
    /** 15 分钟桌面摘要（她心里知道；不是前台轮询）。 */
    const PET_EYE_SUMMARY_INTERVALS = [
      [300000, "5 分钟"],
      [900000, "15 分钟（默认）"],
      [1800000, "30 分钟"],
      [3600000, "1 小时"],
    ];

    /** 功能键激活方式（默认右键连点两下；旧 double/both 兼容）。 */
    const PET_MENU_ACTIVATIONS = [
      ["right-double", "右键连点两下（默认）"],
      ["double", "双击 ta（旧：左手双击开扳手）"],
      ["hotkey", "只用 Ctrl+Alt+M"],
      ["both", "双击 + 右键双 + 快捷键"],
    ];

    function petJsonText(value) {
      try { return JSON.stringify(value && typeof value === "object" ? value : {}, null, 2); } catch { return "{}"; }
    }

    /**
     * 旧设置（version<2 + double）在 DSH 重启迁移前，页面按新默认 right-double 显示；
     * 桌宠主进程也会在内存里按 right-double 处理，行为与显示一致。
     */
    function petMenuActivation(menuInfo, menuSettings) {
      const value = String(menuInfo?.activation || menuSettings?.activation || "right-double");
      const version = Number(menuSettings?.version);
      if ((!Number.isFinite(version) || version < 2) && value === "double") return "right-double";
      return value;
    }

    function petEyeTime(iso) {
      const value = Number.isFinite(Number(iso)) ? Number(iso) : Date.parse(String(iso || ""));
      if (!Number.isFinite(value) || value <= 0) return "—";
      return new Date(value).toLocaleTimeString("zh-CN", { hour12: false });
    }

    function petEyeMaskText(categories) {
      const src = categories && typeof categories === "object" ? categories : {};
      const labels = PET_EYE_MASKS.filter(([key]) => Number(src[key]) > 0).map(([key, label]) => `${label}${Number(src[key]) > 1 ? `×${Number(src[key])}` : ""}`);
      return labels.length ? labels.join(" / ") : "没有命中敏感格式";
    }

    /* ── 姿态与动作链（只读视图 + 操作确认）：纯函数，页面与离线测试共用。 ───────── */
    const PET_MOTION_FORMS = { pro: "pro（少女版）", flash: "flash（Q 版）", whale: "小鲸鱼" };
    const PET_MOTION_BLOCKS = {
      "user-drag": "正被拖动", "menu-open": "菜单开着", hidden: "ta 在托盘里", "lock-screen": "锁屏中",
      fullscreen: "全屏中", "focus-mode": "专注中", quiet: "安静时段", whale: "小鲸鱼形态",
      error: "画面出错", "task-cancel": "电脑任务中",
    };
    const PET_MOTION_CAPS = {
      "flash-full": "完整动作图", "pro-subset": "pro 可用子集", none: "当前形态没有动作图能力", other: "未识别的形态",
    };
    const PET_MOTION_EMPTY = {
      state: "unavailable", tone: "", badge: "旧宿主未提供", headline: "这台宿主还没提供动作图状态",
      detail: "旧版宿主或还没重启；原有皮肤、经典动作包与旧动作照常。",
      canControl: false, live: false, stale: false, formText: "", poseText: "", loopText: "", edgeText: "",
      routeText: "", graphRevText: "—", modeText: "", autoOn: false, autoRequested: false, paused: false,
      autoNote: "", resumableId: "", resumableLabel: "", routes: [], poses: [], extraText: "", staleNote: "",
    };

    /** 把外部传入的任意值脱成单行纯文本（只用于展示后端 error/hint，不记录）。 */
    function petStripDataPath(text) {
      return String(text == null ? "" : text)
        .replace(/data[\\/]+pet(?:[\\/]+[A-Za-z0-9_.<>:-]+)*[\\/]?/g, "桌宠运行目录")
        .replace(/docs[\\/]+(?:PET-ASSETS|PET|THIRD-PARTY)\.md/g, "说明文档")
        .replace(/\s+/g, " ")
        .trim();
    }

    /** 动作图「没启用」的原因 → 人话（不显示包路径/原始错误码）。 */
    function petMotionReasonText(reason) {
      const key = String(reason || "");
      if (key === "no-pack") return "还没安装动作图运行包，继续用原有动作和经典动作包。";
      if (key === "disabled") return "动作图已关闭，原有动作照常。";
      if (key === "init") return "动作图还在初始化。";
      if (key === "degraded") return "动作图可用，但部分素材被跳过；安全姿势仍然兜底。";
      if (!key) return "动作图没有启用，继续用原有动作。";
      return "动作图运行包暂不可用，已回退原有动作。";
    }

    /** 目录里查标签：catalog[kind] 是数组（poses/edges/routes），找不到回退 id。 */
    function petMotionLabel(catalog, kind, id) {
      const key = String(id || "");
      if (!key) return "";
      const list = catalog && typeof catalog === "object" && Array.isArray(catalog[kind]) ? catalog[kind] : [];
      for (const item of list) {
        if (item && typeof item === "object" && String(item.id || "") === key) {
          const label = item.label ? String(item.label) : "";
          if (label) return label;
        }
      }
      return key;
    }

    /** 当前形态可试播的路线/姿势：catalog 与 capabilities[form] 的交集，最多 12 条。 */
    function petMotionChoices(motion, kind) {
      const m = motion && typeof motion === "object" ? motion : {};
      const catalog = m.catalog && typeof m.catalog === "object" ? m.catalog : {};
      const form = String(m.form || "");
      const caps = m.capabilities && typeof m.capabilities === "object" ? m.capabilities : {};
      const formCaps = caps[form] && typeof caps[form] === "object" ? caps[form] : null;
      const allowedIds = formCaps && Array.isArray(formCaps[kind]) ? formCaps[kind].map((x) => String(x)) : [];
      const allowed = new Set(allowedIds);
      const src = Array.isArray(catalog[kind]) ? catalog[kind] : [];
      const out = [];
      for (const item of src) {
        if (!item || typeof item !== "object") continue;
        const id = String(item.id || "");
        if (!id || !allowed.has(id) || out.some((x) => x.id === id)) continue;
        out.push({ id, label: String(item.label || id) });
        if (out.length >= 12) break;
      }
      return out;
    }

    /** 动作图只读视图：兼容 undefined(加载中)/null(旧宿主)/reported:false/dormant/stale/live 与缺字段的 mock 数据。 */
    function petMotionModel(motion) {
      if (motion === undefined) {
        return { ...PET_MOTION_EMPTY, state: "loading", badge: "正在读取", headline: "正在读取动作图状态…", detail: "" };
      }
      const m = motion && typeof motion === "object" ? motion : null;
      if (!m) return { ...PET_MOTION_EMPTY };
      if (m.reported === false) {
        return {
          ...PET_MOTION_EMPTY, state: "waiting", badge: "等桌宠上报", headline: "桌宠还没上报动作图状态",
          detail: String(m.hint || "启动桌宠后，这里会显示当前姿势和路线。"),
        };
      }
      if (m.enabled !== true) {
        const badge = m.reason === "disabled" ? "动作图已关闭" : (m.reason === "no-pack" ? "未装动作图" : "动作图未启用");
        return { ...PET_MOTION_EMPTY, state: "dormant", badge, headline: badge, detail: petMotionReasonText(m.reason) };
      }
      const catalog = m.catalog && typeof m.catalog === "object" ? m.catalog : null;
      const form = String(m.form || "");
      const available = m.available === true && m.dead !== true;
      const poseId = String(m.poseId || "");
      const loopId = String(m.loopId || "");
      const edgeId = String(m.edgeId || "");
      const edgeFrom = String(m.edgeFrom || "");
      const edgeTo = String(m.edgeTo || "");
      let edgeText = "";
      if (edgeId || edgeFrom || edgeTo) {
        const fromLabel = petMotionLabel(catalog, "poses", edgeFrom) || edgeFrom;
        const toLabel = petMotionLabel(catalog, "poses", edgeTo) || edgeTo;
        const edgeLabel = petMotionLabel(catalog, "edges", edgeId);
        edgeText = (fromLabel && toLabel)
          ? `${fromLabel} → ${toLabel}`
          : (edgeLabel || edgeId || "—");
      }
      const routeId = String(m.routeId || "");
      const stepIndex = Number.isInteger(m.routeStepIndex) ? m.routeStepIndex : -1;
      const routesDoc = catalog && Array.isArray(catalog.routes) ? catalog.routes : [];
      const routeDoc = routesDoc.find((r) => r && typeof r === "object" && String(r.id || "") === routeId) || null;
      const routeLabel = routeId ? (petMotionLabel(catalog, "routes", routeId) || routeId) : "";
      const routeTotal = routeDoc && Array.isArray(routeDoc.steps) ? routeDoc.steps.length : 0;
      const routeText = routeId
        ? `${routeLabel}${stepIndex >= 0 ? ` · 第 ${stepIndex + 1} 步${routeTotal ? ` / 共 ${routeTotal} 步` : ""}` : ""}${m.routeStepKind === "edge" ? "（走边）" : ""}`
        : "";
      const blockedText = PET_MOTION_BLOCKS[String(m.blocked || "")] || "";
      const autoOn = m.auto === true;
      const autoRequested = m.autoRequested === true;
      const paused = m.paused === true;
      let autoNote = "";
      if (autoRequested && !autoOn) {
        autoNote = blockedText ? `已请求开，但正在${blockedText}` : (m.autoAllowed === false ? "已请求开，等自主或闸门放行" : "已请求开，等桌宠确认");
      } else if (!autoRequested && autoOn) {
        autoNote = "跟随设置开着";
      }
      const resumableSrc = m.resumable && typeof m.resumable === "object" ? m.resumable : null;
      const resumableId = resumableSrc ? String(resumableSrc.routeId || "") : "";
      const extras = [];
      const goalPoseId = String(m.goalPoseId || "");
      if (goalPoseId) extras.push(`目标姿势：${petMotionLabel(catalog, "poses", goalPoseId) || goalPoseId}`);
      if (blockedText) extras.push(`当前被挡：${blockedText}`);
      if (m.dead === true) extras.push("动作图运行已停用，等下次启动重新初始化。");
      if (String(m.lastError || "")) extras.push("上次动作图尝试报过错，已回到安全姿势。");
      if (resumableId) extras.push(`有一条被打断的路线可续播：${petMotionLabel(catalog, "routes", resumableId) || resumableId}`);
      if (m.packDegraded === true || m.degraded === true) extras.push("部分素材被跳过，图已收敛到可用子集。");
      let badge = "动作图可用";
      let tone = "";
      let headline = "";
      if (m.stale === true) { badge = "上次状态"; tone = "warn"; }
      else if (m.dead === true) { badge = "动作图已停用"; tone = "warn"; }
      else if (paused) { badge = "已暂停"; tone = "warn"; }
      else if (!available) { badge = "当前形态暂不支持"; tone = "warn"; }
      else if (m.auto === true) { tone = "ok"; }
      headline = available
        ? `${PET_MOTION_CAPS[String(m.capability || "")] || "动作图"}${blockedText ? ` · 当前被挡：${blockedText}` : ""}`
        : "当前形态没有可用动作图，继续用原有动作。";
      if (paused) headline = "动作计时已暂停（姿势与路线原地冻结）。";
      return {
        ...PET_MOTION_EMPTY,
        state: "live", badge, tone, live: true, stale: m.stale === true,
        canControl: m.stale !== true && m.dead !== true,
        headline,
        detail: "",
        formText: PET_MOTION_FORMS[form] || form || "未上报",
        poseText: poseId ? (petMotionLabel(catalog, "poses", poseId) || poseId) : "",
        loopText: loopId ? `${loopId}${m.loopKind === "cycle" ? " · 循环" : (m.loopKind === "static" ? " · 静帧" : "")}` : "",
        edgeText,
        routeText,
        graphRevText: String(m.graphRev || (catalog && catalog.graphRev) || "") || "—",
        modeText: m.mode === "edge" ? "走过渡边" : (m.mode === "pose" ? "在姿势上" : "不可用"),
        autoOn, autoRequested, paused, autoNote,
        resumableId, resumableLabel: resumableId ? (petMotionLabel(catalog, "routes", resumableId) || resumableId) : "",
        routes: petMotionChoices(m, "routes"), poses: petMotionChoices(m, "poses"),
        extraText: extras.join(" · "),
        staleNote: m.stale === true ? "桌宠超过 2 分钟没上报，下面是上次的状态；先确认 ta 在运行。" : "",
      };
    }

    /** POST /pet/motion 之后回读状态，判断这次操作有没有真的生效（不把「已发出」当成「已生效」）。 */
    function petMotionConfirm(body, fresh, prev) {
      const m = fresh && typeof fresh === "object" ? fresh : null;
      if (!m || m.enabled !== true) return false;
      const op = String((body && body.op) || "");
      const before = prev && typeof prev === "object" ? prev : {};
      if (op === "auto") return (m.autoRequested === true) === (body.value !== false);
      if (op === "route") return String(m.routeId || "") === String(body.id || "");
      if (op === "pose") {
        return String(m.poseId || "") === String(body.id || "") || String(m.goalPoseId || "") === String(body.id || "");
      }
      if (op === "pause") return m.paused === true;
      if (op === "resume-pause") return m.paused === false;
      if (op === "resume") {
        const want = before.resumable && before.resumable.routeId ? String(before.resumable.routeId) : "";
        return Boolean(want) && String(m.routeId || "") === want;
      }
      return true;
    }

    /* ── 页面组件 ────────────────────────────────────────────────────────────── */
    function PetTab({ toast, goTab }) {
      const [st, setSt] = useState(null);
      const [settings, setSettings] = useState(null);
      const [desk, setDesk] = useState(null);
      const [shot, setShot] = useState(null);
      const [vision, setVision] = useState(null);
      const [menuInfo, setMenuInfo] = useState(null);
      const [workbench, setWorkbench] = useState(null);
      const [motionsText, setMotionsText] = useState("{}");
      const [linesText, setLinesText] = useState("{}");
      const [workbenchMsg, setWorkbenchMsg] = useState(null);
      const [chatTest, setChatTest] = useState(null);
      const [err, setErr] = useState("");
      const [busy, setBusy] = useState("");
      // 电脑权限倒计时（页面每秒重算；只读 st.computer 快照，不读租约文件）。
      const [nowMs, setNowMs] = useState(Date.now());
      // 动作图状态：undefined=还没读到 / null=旧宿主没这个接口 / object=宿主 motion 快照。
      const [motion, setMotion] = useState(undefined);
      const [motionMsg, setMotionMsg] = useState(null);
      const [phaseDraft, setPhaseDraft] = useState("idle");
      const [previewBroken, setPreviewBroken] = useState(false);
      // 四个常用分组（形象与动作 / 陪伴与说话 / 眼睛与电脑权限 / 维护与诊断）：P74-S8 R26 起默认展开成 2 列小卡，
      // 顶部提醒的「去…」仍能把对应组展开；原始 JSON / 旧版调试另收进 AdvancedFold。
      const [openGroups, setOpenGroups] = useState({ "pet-visual": true, "pet-companion": true, "pet-eyes": true, "pet-maintenance": true });

      const load = useCallback(async () => {
        try {
          const status = await api("/pet/status");
          setSt(status);
          let motionNext = status && Object.prototype.hasOwnProperty.call(status, "motion") ? status.motion : undefined;
          if (motionNext === undefined || motionNext === null) {
            // 旧宿主没有 motion 键时再探一次 /pet/motion；404/501 一律当「未提供」，不打扰其它块。
            try { motionNext = await api("/pet/motion"); } catch { motionNext = null; }
          }
          const motionSafe = motionNext && typeof motionNext === "object" ? motionNext : null;
          setMotion(motionSafe);
          try {
            const saved = await api("/pet/settings");
            setSettings(saved?.settings ?? null);
          } catch {}
          try {
            const eyes = await api("/pet/desktop");
            setDesk(eyes && typeof eyes === "object" ? eyes : null);
            setShot(eyes?.shot ?? null);
            setVision(eyes?.vision ?? null);
          } catch {}
          try {
            const menu = await api("/pet/menu");
            setMenuInfo(menu && typeof menu === "object" ? menu : null);
          } catch {}
          try {
            const wb = await api("/pet/workbench");
            setWorkbench(wb && typeof wb === "object" ? wb : null);
            setMotionsText(petJsonText(wb?.motions));
            setLinesText(petJsonText(wb?.lines));
          } catch {}
          setErr("");
          return { status, motion: motionSafe };
        } catch (e) {
          setErr(`${e.message}${e.hint ? `；${e.hint}` : ""}`);
          return null;
        }
      }, []);
      useEffect(() => { void load(); }, [load]);
      useEffect(() => {
        if (!(st && st.computer && st.computer.active === true)) return undefined;
        setNowMs(Date.now());
        const timer = setInterval(() => setNowMs(Date.now()), 1000);
        timer.unref?.();
        return () => clearInterval(timer);
      }, [st && st.computer && st.computer.active === true]);

      const act = async (action, body, okText) => {
        setBusy(action);
        setErr("");
        try {
          const r = await api(`/pet/${action}`, { method: "POST", body: body ?? {} });
          if (r?.ok === false) {
            const message = `${petStripDataPath(r.error || "操作失败")}${r.hint ? `；${petStripDataPath(r.hint)}` : ""}`;
            setErr(message);
            toast?.(`✗ ${message}`);
            return r;
          }
          if (okText) toast?.(okText);
          await load();
          return r;
        } catch (e) {
          const message = `${petStripDataPath(e.message || "操作失败")}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`;
          setErr(message);
          toast?.(`✗ ${message}`);
          return null;
        } finally {
          setBusy("");
        }
      };

      const saveSetting = (patch, okText) => act("settings", petSettingPatch(settings, patch), okText || "✓ 已保存");

      /**
       * P77-FIX2：形态选择（auto / 只用 pro / 只用 flash）。写的是 /pet/settings 的同一份真源；
       * 桌宠拿宿主设置后热应用，不重启进程/DSH；选 flash 但不可用会如实 toast 原因。
       */
      const switchFormMode = async (mode) => {
        const next = ["auto", "pro", "flash"].includes(String(mode)) ? String(mode) : "auto";
        const r = await act("settings", petSettingPatch(settings, { formMode: next }), `✓ 形态：${PET_FORM_MODE_LABELS[next]}`);
        if (!r || next !== "flash") return;
        try {
          const status = await api("/pet/status");
          const run = status?.skin?.running && typeof status.skin.running === "object" ? status.skin.running : {};
          if (run.formFlashAvailable === false) {
            toast?.(`想用 flash，但 flash 不可用（${petFormFlashReasonText(run.formModeFallbackReason || run.formFlashReason)}）· 已用 pro`);
          }
        } catch {}
      };

      // 电脑权限（DSH 自带自动电脑操作 CUA 的桌宠侧租约；页面只读快照 + 调 /pet/computer）。
      const computer = st?.computer && typeof st.computer === "object" ? st.computer : null;
      const computerSettings = settings?.computer && typeof settings.computer === "object" ? settings.computer : {};
      const saveComputer = (patch, okText) => saveSetting({ computer: petSettingPatch(computerSettings, patch) }, okText || "✓ 电脑权限设置已保存");
      const computerAction = (action, okText) => act("computer", { action, source: "page" }, okText || "✓ 已处理");
      const computerActive = computer?.active === true;
      const computerExpiresAt = Number(computer?.expiresAt) || 0;
      const computerRemainingMs = computerActive
        ? (computerExpiresAt > 0 ? Math.max(0, computerExpiresAt - nowMs) : Math.max(0, Number(computer?.remainingMs) || 0))
        : 0;
      const computerRemainingText = `${String(Math.floor(Math.ceil(computerRemainingMs / 1000) / 60)).padStart(2, "0")}:${String(Math.ceil(computerRemainingMs / 1000) % 60).padStart(2, "0")}`;
      const computerPending = computer?.pendingAsk && typeof computer.pendingAsk === "object" ? computer.pendingAsk : null;
      // 当前/最近一次电脑任务（状态/步数/≤120 字摘要/错误码；宿主 /pet/status 的 computer.task）。
      const computerTask = computer?.task && typeof computer.task === "object" ? computer.task : null;
      const computerTaskState = String(computerTask?.state || "idle");
      const computerTaskActive = ["queued", "running", "waiting_confirm", "paused"].includes(computerTaskState);
      const computerTaskStateText = {
        idle: "无任务", queued: "排队中", running: "进行中", waiting_confirm: "等你确认",
        paused: "已暂停", done: "已完成", failed: "失败", interrupted: "已中断", expired: "已过期",
      };
      const computerTaskProgress = Number(computerTask?.step) > 0
        ? `第 ${Number(computerTask.step)} 步${Number(computerTask.totalSteps) > 0 ? ` / 共 ${Number(computerTask.totalSteps)} 步` : ""}`
        : "";
      const computerTaskSummary = String(computerTask?.summary || "");
      const computerKindText = {
        delete: "删除/格式化/清空回收站", install: "安装/卸载软件", system_change: "修改系统设置/关机重启",
        external_send: "对外发送/提交表单", login: "登录账号", privacy: "查看隐私文件/聊天记录",
        payment: "付款/银行", credentials: "密码/验证码", system_security: "系统安全/UAC/锁屏",
        paid_action: "付费模型/收费生成/开通套餐或订阅",
      };

      // ── 眼睛与桌面 ──────────────────────────────────────────────────────────
      const eyes = desk?.settings || settings?.eyes || {};
      const eyeMask = eyes.mask && typeof eyes.mask === "object" ? eyes.mask : {};
      const saveEyes = (patch, okText) => saveSetting({ eyes: petSettingPatch(settings?.eyes || desk?.settings || {}, patch) }, okText || "✓ 眼睛设置已保存");
      // 她心里的桌面摘要（brain 定时采样；只在本机内存）。页面标题按 showTitle 脱敏。
      const summaryIntervalMs = Number(eyes.summaryIntervalMs) || 900000;
      const brainPage = st?.brain && typeof st.brain === "object" ? st.brain : null;
      const brief = (brainPage?.desktopBrief?.ok ? brainPage.desktopBrief : null)
        || (desk?.desktopBrief?.ok ? desk.desktopBrief : null);
      const briefLines = Array.isArray(brief?.lines) ? brief.lines : [];
      // home_eye 工具额度（只给主循环）与视觉冷却；页面只展示/按冷却禁用发送。
      const eyeLimits = desk?.eye && typeof desk.eye === "object" ? desk.eye : null;
      const visionWaitSec = Math.max(0, Math.ceil(((Number(eyeLimits?.vision?.canAt) || 0) - Date.now()) / 1000));
      const eyeLimitText = eyeLimits
        ? `看屏幕额度：摘要 ${Number(eyeLimits.summary?.used) || 0}/${Number(eyeLimits.summary?.perHour) || 30} 次/时 · 截图 ${Number(eyeLimits.shot?.used) || 0}/${Number(eyeLimits.shot?.perHour) || 6} 次/时 · 视觉 ${visionWaitSec > 0 ? `冷却 ${visionWaitSec}s` : "就绪"}`
        : "看屏幕额度：等我看一眼…";

      const failText = (r) => `${petStripDataPath(r?.error || "操作失败")}${r?.hint ? `；${petStripDataPath(r.hint)}` : ""}`;

      const debugForeground = async () => {
        setBusy("debug-foreground");
        setErr("");
        try {
          const r = await api("/pet/debug-foreground", { method: "POST", body: {} });
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          toast?.("✓ 已让 ta 读一次前台（只读 app 名，不读内容）");
          setTimeout(() => { void load(); }, 1800);
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      const debugShot = async () => {
        setBusy("debug-shot");
        setErr("");
        setShot(null);
        setVision(null);
        try {
          const r = await api("/pet/debug-shot", { method: "POST", body: {} });
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          setShot(r?.shot ?? null);
          toast?.(`✓ 已拍下并在本机打码 ${Number(r?.shot?.maskedCount) || 0} 处`);
          await load();
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      const sendVision = async () => {
        setBusy("debug-vision");
        setErr("");
        try {
          const r = await api("/pet/debug-vision", { method: "POST", body: {} });
          setVision(r);
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          toast?.(r?.degraded ? "✓ 这次只看了文字" : "✓ ta 看过了");
          await load();
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      const clearShots = async () => {
        if (!(await askConfirm({
          title: "清理保留的截图？",
          message: "会删掉页面保留的所有打码截图，删了找不回来；之后只能重新试拍。\n\n只在内存里的图本来就不留盘。",
          confirmText: "清理截图",
          danger: true,
        }))) return;
        setBusy("clear-shots");
        setErr("");
        try {
          const r = await api("/pet/debug-shot", { method: "POST", body: { action: "clear" } });
          if (r?.ok === false) { setErr(failText(r)); return; }
          setShot(null);
          setVision(null);
          toast?.(`✓ 已清理 ${Number(r?.removed) || 0} 张保留截图`);
          await load();
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      // ── 功能键 / 互动 / 自主 ──────────────────────────────────────────────────
      const menuSettings = settings?.menu && typeof settings.menu === "object" ? settings.menu : {};
      const talkSettings = settings?.talk && typeof settings.talk === "object" ? settings.talk : {};
      const quietSettings = settings?.quiet && typeof settings.quiet === "object" ? settings.quiet : {};
      const saveMenu = (patch, okText) => saveSetting({ menu: { ...menuSettings, ...patch } }, okText || "✓ 功能键设置已保存");

      // 表演与互动（光标跟随/被吓/部位反应）；宿主 schema 在 pet-config，读写走同一 /pet/settings。
      const interactionSettings = settings?.interaction && typeof settings.interaction === "object" ? settings.interaction : {};
      const reactionSettings = interactionSettings.reactions && typeof interactionSettings.reactions === "object"
        ? interactionSettings.reactions : {};
      const PET_REACTION_KEYS = ["pat", "poke", "tickle", "tail", "hold", "dizzy"];
      const allReactionsOn = PET_REACTION_KEYS.every((key) => reactionSettings[key] !== false);
      const saveInteraction = (patch, okText) => saveSetting({ interaction: { ...interactionSettings, ...patch } }, okText || "✓ 互动设置已保存");
      const saveAutonomy = (patch, okText) => saveSetting({ autonomy: { ...autonomySettings, ...patch } }, okText || "✓ 自主设置已保存");
      const toggleAllReactions = (checked) => {
        const next = { ...reactionSettings };
        for (const key of PET_REACTION_KEYS) next[key] = checked;
        saveInteraction({ reactions: next }, checked ? "✓ 部位反应已开" : "✓ 部位反应已关");
      };

      const testTalk = async () => {
        setBusy("chat-test");
        setErr("");
        setChatTest(null);
        try {
          const r = await api("/pet/chat-test", { method: "POST", body: { text: "在吗？", modality: "text" } });
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          setChatTest(String(r?.reply?.text || "（ta 没说话）"));
          toast?.("✓ ta 说了一句（测试不占主动额度）");
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      // 主循环推一句（走 home_pet 限额/安静闸门）、偷看测试、桌面新文件观察开关。
      const pushLine = async () => {
        setBusy("push-test");
        setErr("");
        setChatTest(null);
        try {
          const r = await api("/pet/push-test", { method: "POST", body: { text: "在呢，主循环推一句。" } });
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          setChatTest(`已推送（本小时剩余 ${Number(r?.remaining) || 0} 次）`);
          toast?.("✓ 已推一句（和 ta 说话共用限额和安静时段）");
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      const peekNow = async () => {
        setBusy("debug-peek");
        setErr("");
        try {
          const r = await api("/pet/debug-peek", { method: "POST", body: {} });
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          toast?.("✓ 已触发一次偷看");
          await load();
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      const toggleFileWatch = async () => {
        const current = st?.brain?.fileWatch?.enabled === true;
        setBusy("file-watch");
        setErr("");
        try {
          const r = await api("/pet/file-watch", { method: "POST", body: { enabled: !current } });
          if (r?.ok === false) { setErr(failText(r)); toast?.(`✗ ${failText(r)}`); return; }
          toast?.(r?.desktopFile?.enabled ? "✓ 新文件观察已打开（只看文件名/大小/时间）" : "✓ 新文件观察已关闭");
          await load();
        } catch (e) {
          setErr(`${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`);
        } finally {
          setBusy("");
        }
      };

      // ── 轻量动作链操作：请求 → 回读确认 → 明确反馈 ────────────────────────────
      const motionAct = async (body, okText) => {
        if (busy) return null;
        setBusy("motion");
        setMotionMsg(null);
        const prev = motion && typeof motion === "object" ? motion : null;
        try {
          const r = await api("/pet/motion", { method: "POST", body: { ...body, source: "page" } });
          if (r?.ok === false) {
            const msg = failText(r);
            setMotionMsg({ tone: "bad", text: msg });
            toast?.(`✗ ${msg}`);
            return r;
          }
          await new Promise((resolve) => setTimeout(resolve, 350));
          const fresh = await load();
          const confirmed = petMotionConfirm(body, fresh?.motion, prev);
          const msg = confirmed
            ? `✓ ${okText}`
            : "已发出指令，但桌宠还没确认生效（可能没在运行，或当前形态/时段暂时不允许）。";
          setMotionMsg({ tone: confirmed ? "ok" : "warn", text: msg });
          toast?.(`${confirmed ? "✓" : "!"} ${msg.replace(/^✓ /, "")}`);
          return { ...r, confirmed };
        } catch (e) {
          const message = `${petStripDataPath(e.message || "操作失败")}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}`;
          setMotionMsg({ tone: "bad", text: message });
          toast?.(`✗ ${message}`);
          return null;
        } finally {
          setBusy("");
        }
      };

      // ── 动作映射/台词/桌宠包（工作台）──────────────────────────────────────────
      const saveWorkbench = async (kind) => {
        const text = kind === "motions" ? motionsText : linesText;
        const label = kind === "motions" ? "动作映射" : "台词";
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (e) {
          setWorkbenchMsg({ tone: "bad", text: `${label}不是合法 JSON：${petStripDataPath(String(e.message || e)).slice(0, 80)}` });
          return;
        }
        setBusy(`wb-${kind}`);
        setWorkbenchMsg(null);
        try {
          const r = await api(`/pet/workbench/${kind}`, { method: "POST", body: parsed });
          if (r?.ok === false) { setWorkbenchMsg({ tone: "bad", text: failText(r) }); return; }
          setWorkbenchMsg({ tone: "ok", text: `✓ 已保存${label}（${Number(r?.bytes) || 0} B）；重载桌宠后生效` });
          await load();
        } catch (e) {
          setWorkbenchMsg({ tone: "bad", text: `${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}` });
        } finally {
          setBusy("");
        }
      };

      const importPack = async (event) => {
        const file = event?.target?.files?.[0];
        if (!file) return;
        setBusy("pack-import");
        setWorkbenchMsg(null);
        try {
          const text = await file.text();
          let manifest = null;
          try { manifest = JSON.parse(text); } catch {
            setWorkbenchMsg({ tone: "bad", text: "这个文件不是有效的桌宠清单" });
            return;
          }
          const r = await api("/pet/pack/import", { method: "POST", body: { manifest } });
          if (r?.ok === false) { setWorkbenchMsg({ tone: "bad", text: failText(r) }); return; }
          setWorkbenchMsg({ tone: "ok", text: `✓ 已导入「${String(r.id || "")}」的清单（素材仍在原处）` });
          await load();
        } catch (e) {
          setWorkbenchMsg({ tone: "bad", text: `${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}` });
        } finally {
          setBusy("");
          try { event.target.value = ""; } catch {}
        }
      };

      const exportPack = async () => {
        setBusy("pack-export");
        setWorkbenchMsg(null);
        try {
            const id = String(wbFrame?.id || wbPacks[0]?.id || "genzai-v4");
          const r = await api(`/pet/pack/export?id=${encodeURIComponent(id)}`);
          if (r?.ok === false) { setWorkbenchMsg({ tone: "bad", text: failText(r) }); return; }
          const blob = new Blob([`${JSON.stringify(r.manifest, null, 2)}\n`], { type: "application/json" });
          const url = URL.createObjectURL(blob);
          const link = document.createElement("a");
          link.href = url;
          link.download = `pet-pack-${String(r.id || id)}.manifest.json`;
          document.body.append(link);
          link.click();
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
          setWorkbenchMsg({ tone: "ok", text: `✓ 已导出「${String(r.id || id)}」的清单（只含配置，不含素材）` });
        } catch (e) {
          setWorkbenchMsg({ tone: "bad", text: `${petStripDataPath(e.message)}${e.hint ? `；${petStripDataPath(e.hint)}` : ""}` });
        } finally {
          setBusy("");
        }
      };

      // ── 只读派生状态 ────────────────────────────────────────────────────────
      const running = st?.running === true;
      const installed = st?.installed === true;
      const electronOk = st?.electronOk === true;
      const position = st?.position;
      const positionText = position && Number.isFinite(Number(position.x)) ? `${Math.round(Number(position.x))}, ${Math.round(Number(position.y))}` : "地面（默认）";
      const modelId = String(st?.model?.id || "placeholder");
      const modelInfo = st?.modelInfo && typeof st.modelInfo === "object" ? st.modelInfo : null;
      const modelName = String(modelInfo?.name || (modelId === "placeholder" ? "备用形象" : modelId));
      const modelBackend = String(modelInfo?.backend || st?.model?.backend || "mesh");
      const modelCanvas = modelInfo ? `${modelInfo.width || 240}×${modelInfo.height || 335}` : "240×335";
      // 皮肤（命名形象 + 后端由宿主归一；默认 auto = 帧包优先，不换脚底）。
      const skinInfo = st?.skin && typeof st.skin === "object" ? st.skin : null;
      const skinDoc = skinInfo?.skin && typeof skinInfo.skin === "object" ? skinInfo.skin : null;
      const skinSettingsNow = skinInfo?.settings && typeof skinInfo.settings === "object" ? skinInfo.settings : {};
      const skinPref = ["auto", "frame", "live2d", "hybrid"].includes(String(skinSettingsNow.backend)) ? String(skinSettingsNow.backend) : "auto";
      const skinRun = skinInfo?.running && typeof skinInfo.running === "object" ? skinInfo.running : {};
      const skinName = skinDoc?.name ? String(skinDoc.name) : "未装皮肤";
      const skinFeet = Number(skinRun.feetOffset) > 0 ? `${Number(skinRun.feetOffset)}px` : "—";
      const activeSkinName = String(skinRun.activeSkinName || "");
      const skinFallback = skinRun.skinFallback === true;
      const actualSkinName = activeSkinName || (skinFallback ? "备用形象" : skinName);
      const actualLayerText = petRuntimeLayerText(String(skinRun.activeLayer || skinRun.backend || ""));
      const skinBackendText = skinPref === "live2d"
        ? "只 Live2D"
        : (skinPref === "frame"
          ? "只逐帧"
          : (skinPref === "hybrid" ? "混合（Live2D 待机 + 帧包动作）" : "默认帧包优先"));
      const runtimeDiag = petRuntimeDiagView(skinInfo);
      const skinHintText = skinInfo == null
        ? "皮肤接口未加载（重启 DSH 后生效）；经典动作包照常，不白屏。"
        : (skinInfo.installed
          ? `${skinFallback ? `设置 ${skinName} → 实际 ${actualSkinName}` : `当前 ${skinName}`} · ${skinBackendText} · 运行在${actualLayerText} · 脚底 ${skinFeet}。换皮肤或后端 5 秒内热应用，缺依赖自动回退，不白屏。`
          : "没装皮肤也能用：经典动作包兜底；素材放本机桌宠运行目录（不入库）。");
      const skinFallbackHint = !skinFallback && skinRun.skinFallbackReason
        ? `形象提示：${petSkinFallbackText(skinRun.skinFallbackReason)}`
        : "";
      const installedSkins = Array.isArray(skinInfo?.installedSkins) ? skinInfo.installedSkins : [];
      const skinOptions = installedSkins
        .map((item) => ({
          id: String(item?.id || ""),
          name: String(item?.name || item?.id || ""),
          suggestedBackend: ["auto", "frame", "live2d", "hybrid"].includes(String(item?.suggestedBackend)) ? String(item.suggestedBackend) : skinPref,
        }))
        .filter((item) => item.id);
      if (skinInfo?.installed && skinSettingsNow.id && !skinOptions.some((item) => item.id === String(skinSettingsNow.id))) {
        skinOptions.unshift({ id: String(skinSettingsNow.id), name: skinName, suggestedBackend: skinPref });
      }
      const skinReady = skinInfo != null;
      const switchSkin = (backend, okText) => act("skin", { backend }, okText || "✓ 皮肤后端已切换（5 秒内热应用）");
      const switchSkinById = (id) => {
        const item = skinOptions.find((entry) => entry.id === id);
        if (!item) return;
        act("skin", { skinId: item.id, backend: item.suggestedBackend || skinPref }, `✓ 皮肤 → ${item.name}（5 秒内热应用）`);
      };
      const scalePercent = Math.round((Number(settings?.scale) || 0.9) * 100);
      // 形态/大小（桌宠脱敏诊断上报；pro/flash/小鲸鱼三形态）。
      const formNameLabel = { pro: "pro（少女版）", flash: "flash（Q 版）", whale: "小鲸鱼" }[String(skinRun.form || "")] || "";
      // P77-FIX2：主人自己选的形态（真源 data/pet/settings.json 的 formMode；页面与右键菜单同一份）。
      const formModeNow = ["auto", "pro", "flash"].includes(String(settings?.formMode))
        ? String(settings.formMode)
        : (["auto", "pro", "flash"].includes(String(skinRun.formMode)) ? String(skinRun.formMode) : "auto");
      const formModeLabel = PET_FORM_MODE_LABELS[formModeNow] || "自动";
      // 想用 flash 但 flash 不可用时，桌宠会回 pro 并上报原因；页面如实显示，不黑屏、不装成已生效。
      const formFallbackText = formModeNow === "flash" && skinRun.form && skinRun.form !== "flash"
        ? `想用 flash，但 flash 不可用（${petFormFlashReasonText(skinRun.formModeFallbackReason || skinRun.formFlashReason)}）· 已用 pro`
        : "";
      const formSizesNow = skinRun.formSizes && typeof skinRun.formSizes === "object" ? skinRun.formSizes : null;
      const formSizeText = formSizesNow
        ? `pro ${Math.round((Number(formSizesNow.pro) || 0.9) * 100)}% · flash ${Math.round((Number(formSizesNow.flash) || 1) * 100)}% · 小鲸鱼 ${Math.round((Number(formSizesNow.whale) || 1) * 100)}%`
        : "pro / flash / 小鲸鱼 各自大小（30%–300%）";
      const formLineText = skinRun.form
        ? `当前形态：${formNameLabel || String(skinRun.form)} · ${formModeLabel} · 大小在桌面菜单里调`
        : "形态：等待桌宠上报（可自己选 自动 / 只用 pro / 只用 flash）";
      const formHintText = `形态可以自己选：自动＝安静、被摸、被戳、被拖、普通聊天是 pro，复杂动作链、任务、自主生活用 flash，做完回 pro，flash 缺失/加载失败自动回 pro；只用 pro＝复杂动作也不切 flash，动作图按 pro 子集走；只用 flash＝始终 flash，flash 不可用时明确提示原因并回 pro。pro 和 flash 都能 2D 飞行；小鲸鱼可以停在整块屏幕任意位置（任务栏、四角都行）。当前大小：${formSizeText}（在桌面右键菜单里调三个滑杆；滚轮仍是互动、不是缩放）。`;
      const installing = st?.installing;
      const phaseInfo = st?.phase && typeof st.phase === "object" ? st.phase : null;
      const phaseId = String(phaseInfo?.phase || "idle");
      const phaseLabel = petPhaseLabel(phaseId);
      const phaseRevision = Number(phaseInfo?.revision) || 0;
      const phaseSource = String(phaseInfo?.source || "boot");
      const phaseUpdated = Number(phaseInfo?.updatedAt) || 0;
      const phaseTime = phaseUpdated > 0 ? new Date(phaseUpdated).toLocaleTimeString("zh-CN", { hour12: false }) : "—";
      const menuActivation = petMenuActivation(menuInfo, menuSettings);
      const menuTooltips = menuInfo?.tooltips !== false && menuSettings.tooltips !== false;
      const wbFrame = workbench?.framePack && typeof workbench.framePack === "object" ? workbench.framePack : null;
      const wbPacks = Array.isArray(workbench?.packs) ? workbench.packs : [];
      const wbFrameActions = Array.isArray(wbFrame?.actions) ? wbFrame.actions : [];
          const exportPackId = String(wbFrame?.id || wbPacks[0]?.id || "genzai-v4");
      const diag = workbench?.diagnostics && typeof workbench.diagnostics === "object" ? workbench.diagnostics : null;
      const diagAt = Number(diag?.at) || 0;
      const diagTime = diagAt > 0 ? new Date(diagAt).toLocaleTimeString("zh-CN", { hour12: false }) : "—";
      const petState = st?.petState && typeof st.petState === "object" ? st.petState : null;
      const brainInfo = st?.brain && typeof st.brain === "object" ? st.brain : null;
      const fileWatch = brainInfo?.fileWatch && typeof brainInfo.fileWatch === "object" ? brainInfo.fileWatch : null;
      const proactiveInfo = brainInfo?.proactive && typeof brainInfo.proactive === "object" ? brainInfo.proactive : null;
      // 主循环与自主（动作/冷却/状态气泡/时间感/桌面感；只读+开关）。
      const autonomyInfo = brainInfo?.autonomy && typeof brainInfo.autonomy === "object" ? brainInfo.autonomy : null;
      const autonomySettings = settings?.autonomy && typeof settings.autonomy === "object" ? settings.autonomy : {};
      const companionSettings = settings?.companion && typeof settings.companion === "object" ? settings.companion : {};
      const curiositySettings = settings?.curiosity && typeof settings.curiosity === "object" ? settings.curiosity : {};
      const lifeSettings = settings?.life && typeof settings.life === "object" ? settings.life : {};
      const curiosityInfo = brainInfo?.curiosity && typeof brainInfo.curiosity === "object" ? brainInfo.curiosity : null;
      const lifeInfo = brainInfo?.life && typeof brainInfo.life === "object" ? brainInfo.life : null;
      const curiosityPhaseText = { idle: "待机", watching: "看着", curious: "好奇", sleeping: "装睡" }[String(curiosityInfo?.phase || "idle")] || "待机";
      const lifePhaseText = { idle: "在家", active: "自己找事", away: "离开" }[String(lifeInfo?.phase || "idle")] || "在家";
      const statusBubbleInfo = brainInfo?.statusBubble && typeof brainInfo.statusBubble === "object" ? brainInfo.statusBubble : null;
      const brainCooldowns = brainInfo?.cooldowns && typeof brainInfo.cooldowns === "object" ? brainInfo.cooldowns : null;
      const lastAck = brainInfo?.lastAck && typeof brainInfo.lastAck === "object" ? brainInfo.lastAck : null;
      const moveCooldownText = (() => {
        if (!brainCooldowns) return "移动冷却：等待大脑";
        const ready = ["come", "back", "stand", "follow", "selfie"].filter((key) => !(Number(brainCooldowns[key]?.remainingMs) > 0));
        return ready.length ? `移动冷却中：${ready.join(" / ")}` : "移动冷却：都可用了";
      })();
      const dayPartLabel = { morning: "早上", late: "深夜", evening: "晚上", day: "白天" }[String(autonomyInfo?.dayPart || "day")] || "白天";
      const proactiveNextText = Number(autonomyInfo?.nextProactiveAt) > 0
        ? new Date(Number(autonomyInfo.nextProactiveAt)).toLocaleTimeString("zh-CN", { hour12: false })
        : "—";
      const petHints = Array.isArray(petState?.hints) ? petState.hints : [];
      const hintText = petHints.length ? petHints.map((key) => ({ quiet: "安静", focus: "专注", fullscreen: "全屏", locked: "锁屏", work: "工作/画画", busy: "忙", queued: "排队", failed: "出错" }[key] || key)).join(" · ") : "无";
      // 现有 inner-state 的只读映射（页面只显示心情/七档文案，不显示数值、不写回）。
      const innerInfo = petState?.inner && typeof petState.inner === "object"
        ? petState.inner
        : (brainInfo?.inner && typeof brainInfo.inner === "object" ? brainInfo.inner : null);
      const innerLabels = innerInfo?.labels && typeof innerInfo.labels === "object" ? innerInfo.labels : {};
      const innerMoodText = { calm: "平静", happy: "开心", angry: "生气", sad: "难过", fearful: "不安", affectionate: "亲近", curious: "好奇" }[String(innerInfo?.mood || "calm")] || "平静";
      const innerText = innerInfo?.available
        ? `${innerMoodText}（快乐 ${innerLabels.happiness || "—"} · 愤怒 ${innerLabels.anger || "—"} · 悲伤 ${innerLabels.sadness || "—"} · 恐惧 ${innerLabels.fear || "—"} · 热爱 ${innerLabels.love || "—"} · 好奇 ${innerLabels.curiosity || "—"}）`
        : "还没读到（按平静兜底）";
      const interactionInfo = brainInfo?.interactions && typeof brainInfo.interactions === "object" ? brainInfo.interactions : null;

      // ── 姿态与动作链视图 ─────────────────────────────────────────────────────
      const motionModel = petMotionModel(motion);
      const poseNowText = motionModel.live && motionModel.poseText ? motionModel.poseText : "";
      const motionSummary = motionModel.live
        ? `动作图 ${motionModel.autoOn ? "自动开" : "自动关"}${motionModel.paused ? " · 已暂停" : ""}`
        : (motionModel.state === "dormant" ? "动作图未装" : (motionModel.state === "loading" ? "动作图读取中" : "动作图未提供"));
      const doingNowText = poseNowText || phaseLabel;
      const runText = st ? (running ? "运行中" : (installed ? "已就绪 · 未运行" : "程序未就绪")) : "正在看…";
      const nowLine = running
        ? `正在做：${doingNowText}`
        : (st ? (st?.lastError ? `上次出错：${petStripDataPath(String(st.lastError)).slice(0, 60)}` : "ta 不在桌面上") : "稍等一下，我在看");
      const nowMeta = [
        `当前形象：${[actualSkinName, formNameLabel].filter(Boolean).join(" · ") || "未上报"}`,
        motionSummary,
      ];
      const attention = !st ? null : (!electronOk
        ? { text: "还缺 Electron 运行时；启动桌宠前需要先安装。", group: "pet-maintenance", action: "去维护与诊断" }
        : (wbFrame && wbFrame.ok === false ? { text: "没读到经典动作包，ta 可能用备用形象兜底。", group: "pet-visual", action: "去形象与动作" } : null));

      const eyeHeadline = !running ? "我不在桌面上" : (desk?.lastError ? "这次没看到" : (desk?.last ? "我看过了" : "还没看过"));
      const eyesSummary = `眼睛：${eyeHeadline} · 电脑权限${computerActive ? `已授权 ${computerRemainingText}` : "未授权"}`;
      const companionSummary = `主动开口 ${talkSettings.proactive === true ? "开" : "关"} · 安静时段 ${quietSettings.enabled !== false ? "开" : "关"} · 说话 ${Number(brainInfo?.rate?.used) || 0}/${Number(brainInfo?.rate?.perHour) || 6} 次/时`;
      const visualSummary = [actualSkinName, formNameLabel, motionSummary].filter(Boolean).join(" · ");
      const maintenanceSummary = `Electron ${electronOk ? "已就绪" : "未就绪"} · 动作包 ${wbFrame ? (wbFrame.ok ? "已导入" : "未读到") : "—"} · ${running ? "运行中" : "未运行"}`;

      const openGroup = (id) => setOpenGroups((g) => ({ ...g, [id]: true }));
      const fold = (id) => ({
        id,
        open: openGroups[id] === true,
        defaultCollapsed: false,
        storageVersion: 2,
        onToggle: (wasCollapsed) => setOpenGroups((g) => ({ ...g, [id]: wasCollapsed === true })),
        className: "qbw-pet-fold",
        bodyClassName: "qbw-pet-fold-body",
      });

      /** 小复选框：同质开关统一标签 + 键盘可达。 */
      const petCheck = (text, checked, onChange, disabled) => h("label", { className: "qbw-inline-check" },
        h("input", {
          type: "checkbox",
          checked: checked === true,
          disabled: disabled === true || !!busy,
          onChange,
        }),
        text);

      const petTone = running ? "good" : (st ? (installed ? "warn" : "") : "");
      const quickPose = motionModel.live && motionModel.poses.length ? motionModel.poses[0] : null;
      const heroMeta = [
        `当前形象：${[actualSkinName, formNameLabel].filter(Boolean).join(" · ") || "未上报"}`,
        `皮肤：${skinName || "默认"}${skinFallback ? `（实际 ${actualSkinName}）` : ""} · 后端 ${skinBackendText}`,
        `形态：${formNameLabel || "未上报"}（${formModeLabel}）${formFallbackText ? ` · ${formFallbackText}` : ""}`,
        motionSummary,
        `电脑权限：${computerActive ? `已授权 · 剩余 ${computerRemainingText}` : (computerPending ? "等你确认" : "未授权")}${computerTaskActive ? ` · 任务${computerTaskStateText[computerTaskState] || computerTaskState}` : ""}`,
      ];
      const heroActions = [
        h(Btn, { kind: "qbw-btn2", disabled: !!busy || running || !installed, onClick: () => act("start", {}, "✓ 桌宠已启动") }, running ? "已在运行" : "启动"),
        h(Btn, { kind: "qbw-btn3", disabled: !!busy || !running, onClick: () => act("stop", {}, "✓ 桌宠已停止") }, "停止"),
        h(Btn, { kind: "qbw-btn3", disabled: !!busy || !running, onClick: () => act("restart", {}, "✓ 已重启") }, "重启"),
        h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: load }, "刷新状态"),
        computerActive
          ? h(Btn, { kind: "qbw-btn3", disabled: !!busy, title: "立刻收回电脑权限并中止任务（桌宠立刻失去电脑操作权限）", onClick: () => void computerAction("revoke", "✓ 已收回电脑权限") }, "立刻收回电脑权限")
          : null,
        quickPose
          ? h(Btn, { kind: "qbw-btn3", disabled: !!busy || !motionModel.canControl, title: "快捷动作：让 ta 摆个姿势", onClick: () => void motionAct({ op: "pose", id: quickPose.id }, `已请 ta 摆出「${quickPose.label}」`) }, `动作：${quickPose.label}`)
          : null,
      ].filter(Boolean);

      return h("div", { className: "qbw-pet-page" },
        // ── 顶部常显：运行 + 形态 + 皮肤 + 电脑权限租约/剩余 + 关键快捷操作（P74-S8 R26 首屏原语）────────
        h(StatusHero, {
          id: "pet-now", className: "qbw-pet-now", tone: petTone,
          "data-run-state": running ? "running" : (st ? (installed ? "idle" : "missing") : "loading"),
          title: "运行状态", badge: { text: runText, tone: petTone },
          value: nowLine,
          sub: "我住在桌面上：透明、置顶、不挡点击，拖走会记住位置。",
          meta: heroMeta,
          actions: heroActions,
          help: "ta 按形象皮肤显示，姿势由动作图或原有动作驱动；形态可以选自动（安静/被摸 pro、复杂动作/任务 flash，完成后回 pro）、只用 pro 或只用 flash；没装动作图时完全走原有动作和经典动作包。大小在桌面右键菜单里调，滚轮仍是互动。",
        },
          attention
            ? h("div", { className: "qbw-pet-attention" },
              h("span", null, attention.text),
              h(Btn, { kind: "qbw-btn3", onClick: () => openGroup(attention.group) }, attention.action))
            : null),
        err ? h(ErrorBar, { message: err, onRetry: load }) : null,

        // P74-S8 R26：四个常用分组默认展开、2 列自适应卡片；窄屏单列不挤不溢。
        h(CardGrid, { cols: 2, id: "pet-cards" },
        // ── 卡片 1：形象与动作 ───────────────────────────────────────────────
        h(CollapsibleCard, { ...fold("pet-visual"), title: "形象与动作", summary: visualSummary },
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "当前形象"),
            h("span", { className: "qbw-pet-note" }, `${skinBackendText} · ${actualLayerText}`)),
          h("div", { className: "qbw-pet-look" },
            !previewBroken ? h("img", {
              className: "qbw-pet-preview",
              src: skinInfo?.preview ? `${API}/pet/skin/preview` : `${API}/pet/preview`,
              alt: "桌宠当前形象预览",
              loading: "lazy",
              onError: () => setPreviewBroken(true),
            }) : null,
            h("div", { className: "qbw-pet-look-body" },
              h("div", { className: "qbw-pet-line" }, `${skinFallback ? `实际 ${actualSkinName}（设置 ${skinName}）` : skinName}${modelName && modelName !== (skinFallback ? actualSkinName : skinName) ? ` · ${modelName}` : ""} · ${modelCanvas}`),
              h("div", { className: "qbw-pet-line" }, runtimeDiag.text,
                h(HoverHint, { text: runtimeDiag.hint, label: "运行诊断说明" })),
              skinFallbackHint ? h("div", { className: "qbw-pet-warn-line" }, skinFallbackHint) : null,
              h("div", { className: "qbw-hint" }, "形象与后端热切换；缺依赖自动回退，不白屏。",
                h(HoverHint, { text: petStripDataPath(skinHintText), label: "皮肤与回退说明" }))),
          ),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "皮肤"),
            h("select", {
              className: "qbw-select",
              "aria-label": "选择皮肤",
              value: String(skinSettingsNow.id || ""),
              disabled: !!busy || !skinReady || !skinOptions.length,
              onChange: (e) => switchSkinById(e.target.value),
            },
            h("option", { value: "" }, !skinReady ? "皮肤接口未加载" : (skinOptions.length ? "选择皮肤…" : "没有可选皮肤")),
            ...skinOptions.map((item) => h("option", { key: item.id, value: item.id }, item.name)))),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "皮肤后端"),
            h("select", {
              className: "qbw-select",
              "aria-label": "选择皮肤后端",
              value: skinPref,
              disabled: !!busy || !skinReady,
              onChange: (e) => switchSkin(e.target.value, "✓ 皮肤后端已切换（5 秒内热应用）"),
            },
            h("option", { value: "auto" }, "默认：帧包优先"),
            h("option", { value: "frame" }, "只逐帧"),
            h("option", { value: "live2d" }, "只 Live2D"),
            h("option", { value: "hybrid" }, "混合（Live2D 待机 + 帧包动作）"))),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "形态"),
            h("select", {
              className: "qbw-select",
              "aria-label": "选择桌宠形态",
              value: formModeNow,
              disabled: !!busy,
              onChange: (e) => void switchFormMode(e.target.value),
            },
            h("option", { value: "auto" }, "自动（安静 pro · 复杂动作 flash）"),
            h("option", { value: "pro" }, "只用 pro"),
            h("option", { value: "flash" }, "只用 flash"))),
          h("div", { className: "qbw-pet-actions" },
            h(Btn, { kind: "qbw-btn3", disabled: !!busy || !running || !skinReady, onClick: () => switchSkin("auto", "✓ 已回到默认帧包（站姿）") }, "回退默认帧包"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy || !running, onClick: () => saveSetting({ scale: 0.9, formSizes: { pro: 0.9, flash: 1, whale: 1 }, opacity: 1 }, "✓ 大小/透明度已重置") }, "重置大小"),
            h("span", { className: "qbw-pet-note" }, `旧缩放 ${scalePercent}% · 三形态大小在桌宠菜单里调`)),
          h("div", { className: "qbw-hint" }, formLineText,
            h(HoverHint, { text: formHintText, label: "形态与飞行说明" })),
          formFallbackText ? h("div", { className: "qbw-pet-warn-line", "data-pet-form-fallback": "1" }, formFallbackText) : null,

          // 轻量「姿态与动作链」卡（不做节点编辑器）：状态只读 + 几个真实操作。
          h("div", { className: "qbw-pet-panel qbw-pet-motion", "data-motion-state": motionModel.state },
            h("div", { className: "qbw-pet-panel-head" },
              h("b", { className: "qbw-pet-panel-title" }, "姿态与动作链"),
              h("span", { className: `qbw-pet-badge${motionModel.tone === "ok" ? " is-ok" : (motionModel.tone === "warn" ? " is-warn" : "")}` }, motionModel.badge),
              motionModel.live ? h("span", { className: "qbw-pet-note" }, `图修订 ${motionModel.graphRevText}`) : null),
            motionModel.live
              ? h("div", { className: "qbw-pet-motion-grid" },
                h("div", null, h("span", { className: "qbw-pet-k" }, "当前形态"), h("b", null, motionModel.formText)),
                h("div", null, h("span", { className: "qbw-pet-k" }, "姿势"), h("b", null, motionModel.poseText || "—")),
                h("div", null, h("span", { className: "qbw-pet-k" }, "循环"), h("b", null, motionModel.loopText || "—")),
                h("div", null, h("span", { className: "qbw-pet-k" }, "正在走的边"), h("b", null, motionModel.edgeText || "—")),
                h("div", null, h("span", { className: "qbw-pet-k" }, "路线"), h("b", null, motionModel.routeText || "—")),
                h("div", null, h("span", { className: "qbw-pet-k" }, "自动活动"), h("b", null, `${motionModel.autoOn ? "开" : "关"}${motionModel.autoNote ? `（${motionModel.autoNote}）` : ""}`)),
                h("div", null, h("span", { className: "qbw-pet-k" }, "可用状态"), h("b", null, motionModel.modeText)))
              : null,
            h("div", { className: "qbw-pet-line" }, motionModel.headline),
            motionModel.detail ? h("div", { className: "qbw-hint" }, motionModel.detail) : null,
            motionModel.staleNote ? h("div", { className: "qbw-pet-warn-line" }, motionModel.staleNote) : null,
            motionModel.extraText ? h("div", { className: "qbw-pet-hint-line" }, motionModel.extraText) : null,
            motionModel.live
              ? h("div", { className: "qbw-pet-motion-actions" },
                h(Btn, {
                  kind: motionModel.autoRequested ? "qbw-btn3" : "qbw-btn2",
                  disabled: !!busy || !motionModel.canControl,
                  title: "本次会话的自动活动开关；仍受自主与安静/专注/全屏等闸门限制",
                  onClick: () => motionAct({ op: "auto", value: !motionModel.autoRequested }, motionModel.autoRequested ? "自动活动已关" : "自动活动已开"),
                }, `自动活动：${motionModel.autoRequested ? "开" : "关"}`),
                h(Btn, {
                  kind: "qbw-btn3",
                  disabled: !!busy || !motionModel.canControl,
                  title: "暂停只是冻结姿势/过渡计时，不取消路线",
                  onClick: () => motionAct({ op: motionModel.paused ? "resume-pause" : "pause" }, motionModel.paused ? "动作计时已继续" : "动作计时已暂停"),
                }, motionModel.paused ? "继续计时" : "暂停计时"),
                motionModel.resumableId
                  ? h(Btn, {
                    kind: "qbw-btn3",
                    disabled: !!busy || !motionModel.canControl,
                    onClick: () => motionAct({ op: "resume" }, `继续播「${motionModel.resumableLabel}」`),
                  }, `续播「${motionModel.resumableLabel}」`)
                  : null)
              : h("div", { className: "qbw-pet-motion-actions" },
                h(Btn, { kind: "qbw-btn3", disabled: !!busy || motionModel.state === "loading", onClick: load }, "刷新动作图状态")),
            motionModel.live && motionModel.routes.length
              ? h("div", { className: "qbw-pet-motion-choices" },
                h("span", { className: "qbw-pet-k" }, "试播路线"),
                ...motionModel.routes.map((item) => h(Btn, {
                  key: `route-${item.id}`,
                  kind: "qbw-btn3",
                  disabled: !!busy || !motionModel.canControl,
                  onClick: () => motionAct({ op: "route", id: item.id }, `已请 ta 走「${item.label}」`),
                }, item.label)))
              : (motionModel.live ? h("div", { className: "qbw-pet-hint-line" }, "当前形态没有可试播的命名路线。") : null),
            motionModel.live && motionModel.poses.length
              ? h("div", { className: "qbw-pet-motion-choices" },
                h("span", { className: "qbw-pet-k" }, "试播姿势"),
                ...motionModel.poses.map((item) => h(Btn, {
                  key: `pose-${item.id}`,
                  kind: "qbw-btn3",
                  disabled: !!busy || !motionModel.canControl,
                  onClick: () => motionAct({ op: "pose", id: item.id }, `已请 ta 摆出「${item.label}」`),
                }, item.label)))
              : (motionModel.live ? h("div", { className: "qbw-pet-hint-line" }, "当前形态没有可试播的姿势。") : null),
            motionMsg
              ? h("div", { className: `qbw-pet-msg is-${motionMsg.tone}`, role: "status", "aria-live": "polite" }, motionMsg.text)
              : null,
            h("div", { className: "qbw-hint" }, "动作图按「姿势 + 过渡边 + 命名路线」驱动；这里只读状态和试播。",
              h(HoverHint, {
                text: "自动活动只在动作图可用时生效，仍受自主开关与安静/专注/全屏等闸门限制；暂停计时只是冻结动画，不取消路线；试播走和主循环同一套闸门。没有动作图时完全走原有动作。",
                label: "动作链说明",
              }))),

          // 经典逐帧动作包（只读，按宿主真实上报）。
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "经典动作包"),
            h("span", { className: "qbw-pet-note" }, wbFrame?.ok ? `${wbFrameActions.length} 个动作` : "未读到")),
          wbFrame?.ok && wbFrameActions.length
            ? h("div", { className: "qbw-pet-chips" },
              wbFrameActions.map((item) => h("span", { key: String(item.id || item.label || ""), className: "qbw-pet-chip" },
                h("b", null, String(item.label || item.id || "动作")),
                h("span", null, item.oneShot ? "单次" : "循环"))))
            : h("div", { className: "qbw-pet-hint-line" }, "还没读到经典动作包；由皮肤或备用形象兜底，不白屏。"),
          h("div", { className: "qbw-hint" }, "经典动作包只作兜底；动作图可用时，姿势由上面的动作链驱动。",
            h(HoverHint, {
              text: `经典逐帧动作参考：${PET_FRAME_ACTIONS.map(([, label, kind]) => `${label}（${kind === "one-shot" ? "单次" : "循环"}）`).join("、")}。真实可用动作以桌宠上报为准；素材放本机桌宠运行目录，不入库。`,
              label: "经典动作包说明",
            }))),

        // ── 折叠组 2：陪伴与说话 ───────────────────────────────────────────────
        h(CollapsibleCard, { ...fold("pet-companion"), title: "陪伴与说话", summary: companionSummary },
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "说话与功能键"),
            h("span", { className: "qbw-pet-note" }, "主循环 · 菜单 · 聊天")),
          h("div", { className: "qbw-hint" }, "右键连点两下展开 8 个纯图标菜单；左键双击=反应，不再开菜单。",
            h(HoverHint, {
              text: "右键 400ms 内两次、位移 <6px 打开菜单：设置/相机/看屏/说话/换装/专注/隐藏/退出 + 第 9 个「电脑权限」。授权期间右键（单击或连点两下）=立即收回并中止电脑任务（不再开菜单）；这时开菜单用 Ctrl+单击 / Ctrl+Alt+M / 托盘 / 页面。Esc/点空白/5 秒收；菜单不抢前台焦点。",
              label: "功能键说明",
            })),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "激活方式"),
            h("select", {
              className: "qbw-select",
              "aria-label": "菜单激活方式",
              value: menuActivation,
              disabled: !!busy,
              onChange: (e) => saveMenu({ activation: e.target.value }, "✓ 激活方式已保存"),
            }, PET_MENU_ACTIVATIONS.map(([value, label]) => h("option", { key: value, value }, label)))),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("悬停 800ms 出小字提示", menuTooltips, (e) => saveMenu({ tooltips: e.target.checked }, "✓ 提示开关已保存")),
            petCheck("安静时段", quietSettings.enabled !== false, (e) => saveSetting({ quiet: { ...quietSettings, enabled: e.target.checked } }, "✓ 安静时段已保存")),
            petCheck("主动开口", talkSettings.proactive === true, (e) => saveSetting({ talk: { ...talkSettings, proactive: e.target.checked } }, "✓ 主动开口已保存"))),
          h("div", { className: "qbw-hint" }, "主循环可以请 ta：过来、回去、站好、躲开、跟随、做动作、换表情、自拍、报状态。",
            h(HoverHint, {
              text: "说话 12 次/小时；移动 30 秒冷却、不占说话额度；安静/专注/工作/全屏时会被拒。ta 也会自己开口：早上/久坐/喝水/护眼/催睡/桌面类目/记得你们的事（≥20 分钟、≤3 次/小时；离开、安静、专注、全屏、工作时不打扰；可单独关）。",
              label: "主循环说明",
            })),
          h("div", { className: "qbw-pet-line" },
            `ta 现在：${doingNowText} · ${petState?.quiet ? "安静时段" : "可说话"} · ${petState?.allowed ? "允许开口" : "现在不开口"} · 说话额度 ${Number(brainInfo?.rate?.used) || 0}/${Number(brainInfo?.rate?.perHour) || 6} 次/时 · 主动关心 ${proactiveInfo?.enabled ? "开" : "关"}`),
          h("div", { className: "qbw-pet-line" }, `内心：${innerInfo?.available ? innerMoodText : "还没读到（按平静兜底）"}。`,
            h(HoverHint, {
              text: `只读快照：${innerText}。内心/情感只有现有 inner-state；数值只由 ta 自己用 home_inner_state 更新，桌宠和页面只读、不直接改。`,
              label: "内心说明",
            })),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("状态气泡", talkSettings.statusBubble !== false, (e) => saveSetting({ talk: { ...talkSettings, statusBubble: e.target.checked } }, "✓ 状态气泡开关已保存")),
            petCheck("自主时间感/桌面感", autonomySettings.enabled !== false, (e) => saveAutonomy({ enabled: e.target.checked }, "✓ 自主时间感/桌面感已保存"))),
          h("div", { className: "qbw-pet-hint-line" }, `状态气泡：${statusBubbleInfo?.enabled === false ? "关" : "开"}${statusBubbleInfo?.text ? ` · 当前「${statusBubbleInfo.text}」` : ""} · 长任务时头顶一行，只显示状态文字，不挡菜单。`),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("早上", autonomySettings.morningGreeting !== false, (e) => saveAutonomy({ morningGreeting: e.target.checked }, "✓ 早上打招呼已保存"), autonomySettings.enabled === false),
            petCheck("久坐", autonomySettings.sitReminder !== false, (e) => saveAutonomy({ sitReminder: e.target.checked }, "✓ 久坐提醒已保存"), autonomySettings.enabled === false),
            petCheck("桌面感", autonomySettings.desktopSensing !== false, (e) => saveAutonomy({ desktopSensing: e.target.checked }, "✓ 桌面感已保存"), autonomySettings.enabled === false),
            petCheck("喝水", autonomySettings.drinkReminder !== false, (e) => saveAutonomy({ drinkReminder: e.target.checked }, "✓ 喝水提醒已保存"), autonomySettings.enabled === false),
            petCheck("护眼", autonomySettings.eyeReminder !== false, (e) => saveAutonomy({ eyeReminder: e.target.checked }, "✓ 护眼提醒已保存"), autonomySettings.enabled === false),
            petCheck("催睡", autonomySettings.lateNightReminder !== false, (e) => saveAutonomy({ lateNightReminder: e.target.checked }, "✓ 催睡提醒已保存"), autonomySettings.enabled === false)),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("记得你们的事", autonomySettings.rememberMoments !== false, (e) => saveAutonomy({ rememberMoments: e.target.checked }, "✓ 记得你们的事已保存"), autonomySettings.enabled === false),
            petCheck("按心情表现（表情/反应倾向）", autonomySettings.innerMood !== false, (e) => saveAutonomy({ innerMood: e.target.checked }, "✓ 按心情表现已保存"), autonomySettings.enabled === false)),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("看窗口好奇/装睡", autonomySettings.curious !== false, (e) => saveAutonomy({ curious: e.target.checked }, "✓ 看窗口好奇已保存"), autonomySettings.enabled === false),
            petCheck("自己找事做（空闲/离开）", autonomySettings.life !== false, (e) => saveAutonomy({ life: e.target.checked }, "✓ 自己找事做已保存"), autonomySettings.enabled === false)),
          h("div", { className: "qbw-pet-hint-line" },
            `自主节奏：${dayPartLabel}${autonomyInfo?.late ? "（轻声）" : ""} · 连续用电脑 ${Number(autonomyInfo?.activeMinutes) || 0} 分钟 · 下次主动约 ${proactiveNextText}`),
          h("div", { className: "qbw-pet-hint-line" },
            `桌面自主：看窗口好奇 ${autonomyInfo?.curious !== false ? "开" : "关"} · 自己找事 ${autonomyInfo?.life !== false ? "开" : "关"} · 当前闸门 ${hintText}`),
          h("div", { className: "qbw-pet-hint-line" }, "关心节奏与桌面自主细节：",
            h(HoverHint, {
              text: `关心节奏（默认，可在 settings.json 的 companion 段改）：喝水 ${Number(companionSettings.drinkAfterMinutes) || 90} 分钟 · 护眼 ${Number(companionSettings.eyeAfterMinutes) || 60} 分钟 · 久坐 50 分钟 · 催睡在安静前 ${Number(companionSettings.lateNightBeforeMinutes) || 60} 分钟 · 记得事未互动 ${Number(companionSettings.rememberIdleMinutes) || 120} 分钟 / 间隔 ${Number(companionSettings.rememberMinGapMinutes) || 180} 分钟 / 每天最多 ${Number(companionSettings.rememberMaxPerDay) || 2} 次；全部仍受 ≥20 分钟、≤3 次/小时硬限。互动待汇总 ${Number(interactionInfo?.pendingCount) || 0} 次 / 已投 ${Number(interactionInfo?.delivered) || 0} 批。`,
              label: "关心节奏说明",
            }),
            h(HoverHint, {
              text: `看窗口好奇：同一应用稳定 ${Number(curiositySettings.observeMinutes) || 8} 分钟才凑近、冷却 ${Number(curiositySettings.cooldownMinutes) || 40} 分钟、被发现就装睡 ${Number(curiositySettings.pretendSleepSeconds) || 12} 秒；现在${curiosityPhaseText}${curiosityInfo?.app ? `（应用 ${curiosityInfo.app}）` : ""}。自己找事：停手 ${Number(lifeSettings.idleTriggerSeconds) || 60} 秒后、间隔 ${Number(lifeSettings.minGapMinutes) || 20} 分钟、离开 ${Number(lifeSettings.awayMinGapMinutes) || 45} 分钟后更低频且不自言自语；离开时做了 ${Number(lifeInfo?.awayActionCount) || 0} 件${lifeInfo?.lastSkip ? `；现在跳过：${lifeInfo.lastSkip}` : ""}；现在${lifePhaseText}${lifeInfo?.lastAction ? `（最近：${lifeInfo.lastAction}）` : ""}；今天主动跳过 ${proactiveInfo?.skipped || "无"}。只看应用/进程名，不读内容、不记标题正文；复杂动作用 flash，结束回 pro；与主动开口/关心互相让位。状态气泡：${statusBubbleInfo?.enabled === false ? "关" : "开"}${statusBubbleInfo?.text ? ` · 当前「${statusBubbleInfo.text}」` : ""}；只显示相位文字，不念标题、不带正文、不挡菜单。`,
              label: "桌面自主与气泡说明",
            })),

          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "触摸与反应"),
            h("span", { className: "qbw-pet-note" }, "全屏光标 · 部位 · 手势")),
          h("div", { className: "qbw-hint" }, "鼠标在屏幕上会有反应：眼睛/头跟着转，靠近会前倾，快速划过会吓一跳。",
            h(HoverHint, {
              text: "光标在 520px 内跟随；点部位：头/脸=摸头、身体=戳、尾巴=拽、脚=挠痒；左键双击=吓一跳；右键连点两下=开菜单（授权期间也照常）；右键单击=普通反应（不会收回电脑权限）；要收回权限请再点桌宠菜单里的「电脑权限」图标；长按 500ms=抱起来、1 秒内连点 3 次=头晕、滚轮=摸尾巴/换表情。关掉只停反应，不影响点击命中；手势证据由离屏自检生成，本页不发真实鼠标事件。",
              label: "互动说明",
            })),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("光标跟随（眼睛/头跟着全屏鼠标）", interactionSettings.gaze !== false, (e) => saveInteraction({ gaze: e.target.checked }, "✓ 光标跟随已保存")),
            petCheck("被吓一跳（快速划过时）", interactionSettings.startle !== false, (e) => saveInteraction({ startle: e.target.checked }, "✓ 被吓开关已保存")),
            petCheck("部位反应（摸头/戳/挠痒/拽尾/抱起/头晕）", allReactionsOn, (e) => toggleAllReactions(e.target.checked))),
          h("div", { className: "qbw-pet-chips" },
            [["head", "头", "摸头", "pat"], ["face", "脸", "摸头", "pat"], ["body", "身体", "戳一下", "poke"], ["tail", "尾巴", "拽尾巴", "tail"], ["feet", "脚", "挠痒痒", "tickle"]]
              .map(([id, label, action, reactionKey]) => h("span", {
                key: id,
                className: `qbw-pet-chip${reactionSettings[reactionKey] === false ? " is-off" : ""}`,
              }, h("b", null, label), h("span", null, action)))),
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "测试说话"),
            h("span", { className: "qbw-pet-note" }, "测试不占主动额度")),
          h("div", { className: "qbw-pet-actions" },
            h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: testTalk }, busy === "chat-test" ? "ta 正在想…" : "让 ta 说一句"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: pushLine }, busy === "push-test" ? "推送中…" : "主循环推一句（测试）")),
          h("div", { className: "qbw-hint" }, "和 ta 聊天有独立限额；「主循环推一句」也走同一套限额和安静/全屏闸门。"),
          chatTest ? h("div", { className: "qbw-pet-chat-test" }, h("b", null, "ta 说："), String(chatTest)) : null,
          h("div", { className: "qbw-hint" }, "输入气泡：Enter 发送、Shift+Enter 换行；「电脑任务：…」开头交给电脑操作。",
            h(HoverHint, {
              text: "输入气泡 ≤1200 字（emoji 算 1 个），IME 选词时不误发；失败显示 code/hint，历史只留最近 20 条。电脑任务用「电脑任务：…」或「/电脑 …」开头（普通闲聊仍走桌宠聊天，不会触发电脑操作）。",
              label: "输入气泡说明",
            }))),

        // ── 折叠组 3：眼睛与电脑权限 ───────────────────────────────────────────
        h(CollapsibleCard, { ...fold("pet-eyes"), title: "眼睛与电脑权限", summary: eyesSummary },
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "眼睛与桌面"),
            h("span", { className: "qbw-pet-note" }, "只读前台 · 按需截图 · 本机打码")),
          h("div", { className: "qbw-pet-eye-head" },
            h("span", { className: "qbw-pet-phase-value" }, eyeHeadline),
            h("span", { className: "qbw-pet-note" },
              desk?.last
                ? `${petEyeTime(desk.last.at)} · ${desk.last.app}${desk.last.fullscreen ? " · 全屏" : ""}${desk?.locked ? " · 锁屏" : ""}${desk?.focus ? " · 专注" : ""}`
                : `每 ${Math.round((Number(eyes.intervalMs) || 300000) / 60000)} 分钟瞄一眼前台窗口：只看标题和进程名，不看内容、不记键盘、不碰剪贴板。`)),
          briefLines.length
            ? h("div", { className: "qbw-hint qbw-pet-eye-brief" },
              `ta 最近看到的：${briefLines.join(" · ")}${brief?.titleAvailable && eyes.showTitle !== true ? "（标题已隐藏；可打开下方「页面显示标题」）" : ""}`)
            : null,
          desk?.lastError
            ? h("div", { className: "qbw-pet-warn-line" }, `刚才没看成功：${desk.lastError}（不读窗口内容，我待会儿再试）`)
            : null,
          desk?.last?.title
            ? h("div", { className: "qbw-pet-hint-line" }, `标题：${desk.last.title}`)
            : null,
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "读取间隔"),
            h("select", {
              className: "qbw-select",
              "aria-label": "读取间隔",
              value: String(Number(eyes.intervalMs) || 300000),
              disabled: !!busy,
              onChange: (e) => saveEyes({ intervalMs: Number(e.target.value) }, "✓ 已保存读取间隔"),
            }, PET_EYE_INTERVALS.map(([value, label]) => h("option", { key: value, value: String(value) }, label)))),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "桌面摘要间隔"),
            h("select", {
              className: "qbw-select",
              "aria-label": "桌面摘要间隔",
              value: String(summaryIntervalMs),
              disabled: !!busy,
              onChange: (e) => saveEyes({ summaryIntervalMs: Number(e.target.value) }, "✓ 已保存桌面摘要间隔"),
            }, PET_EYE_SUMMARY_INTERVALS.map(([value, label]) => h("option", { key: value, value: String(value) }, label))),
            h("span", { className: "qbw-pet-note" }, "ta 心里知道；只在本机内存")),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "全屏时"),
            h("select", {
              className: "qbw-select",
              "aria-label": "全屏时的行为",
              value: eyes.fullscreen === "breathe" ? "breathe" : "hide",
              disabled: !!busy,
              onChange: (e) => saveEyes({ fullscreen: e.target.value }, "✓ 已保存全屏行为"),
            },
            h("option", { value: "hide" }, "隐藏（默认，不打扰）"),
            h("option", { value: "breathe" }, "只待机呼吸，不躲"))),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("页面显示标题（默认关，只显示 app 名）", eyes.showTitle === true, (e) => saveEyes({ showTitle: e.target.checked }, "✓ 已保存标题显示")),
            petCheck("允许偷看（低频、低幅）", eyes.peek !== false, (e) => saveEyes({ peek: e.target.checked }, "✓ 已保存偷看开关")),
            petCheck("桌面新文件观察（只看一级文件名/大小/时间）", fileWatch?.enabled === true, () => toggleFileWatch())),
          h("div", { className: "qbw-pet-hint-line" },
            fileWatch?.enabled === true
              ? `新文件观察已开：${fileWatch.watching ? "正在观察" : (fileWatch.dirFound === false ? "没找到桌面目录" : "等待启动")} · 已触发 ${Number(fileWatch.emitted) || 0} 次`
              : "新文件观察关闭：新增或变化的桌面文件不会触发偷看；默认关，不读内容、不记日志。"),
          h("div", { className: "qbw-pet-eye-masks" },
            PET_EYE_MASKS.map(([key, label]) => petCheck(label, eyeMask[key] !== false, (e) => saveEyes({ mask: { ...eyeMask, [key]: e.target.checked } }, `✓ 打码类别「${label}」已保存`)))),
          h("div", { className: "qbw-pet-eye-actions" },
            h(Btn, { kind: "qbw-btn3", disabled: !!busy || !running, onClick: debugForeground }, busy === "debug-foreground" ? "正在看…" : "测前台"),
            h(Btn, { kind: "qbw-btn2", disabled: !!busy || !running, onClick: debugShot }, busy === "debug-shot" ? "拍摄/打码中…" : "试拍（本机打码）"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy || !running, onClick: peekNow }, busy === "debug-peek" ? "偷看中…" : "偷看测试"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: clearShots }, "清理保留截图"),
            h("span", { className: "qbw-pet-note" }, `最近读取 ${desk?.lastCheckedAt ? petEyeTime(desk.lastCheckedAt) : "—"}`)),
          h("div", { className: "qbw-pet-hint-line" }, eyeLimitText),
          shot
            ? h("div", { className: "qbw-pet-eye-preview" },
              h("img", {
                className: "qbw-pet-eye-shot",
                src: `${API}/pet/shot/preview?v=${encodeURIComponent(String(shot.id || ""))}`,
                alt: "打码后的屏幕预览",
              }),
              h("div", { className: "qbw-pet-eye-meta" },
                h("b", null, `已打码 ${Number(shot.maskedCount) || 0} 处`),
                h("span", { className: "qbw-pet-note" }, petEyeMaskText(shot.categories)),
                h("span", { className: "qbw-pet-note" }, `${shot.width || "—"}×${shot.height || "—"}${shot.kept ? " · 已保留" : " · 只在内存"}`)),
              h("div", { className: "qbw-pet-eye-actions" },
                h(Btn, { kind: "qbw-btn2", disabled: !!busy || visionWaitSec > 0, onClick: sendVision }, busy === "debug-vision" ? "ta 正在看…" : (visionWaitSec > 0 ? `冷却 ${visionWaitSec}s` : "发送给 ta 看")),
                h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: debugShot }, "重拍"),
                h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => setShot(null) }, "取消")))
            : null,
          vision
            ? h("div", { className: `qbw-pet-eye-result${vision.ok === false ? " is-error" : ""}` },
              h("div", { className: "qbw-hint" },
                vision.ok === false ? `这次没看成：${vision.error || vision.code || "未知原因"}${vision.hint ? `；${vision.hint}` : ""}` : `ta 说：${vision.text || "（没说话）"}`),
              vision.degraded ? h("div", { className: "qbw-hint" }, "这次只看了文字（图片模型暂时不支持或请求失败，已退为文字摘要）。") : null)
            : null,
          h("div", { className: "qbw-hint" }, "隐私：截图只在你点「试拍」时抓当前屏；先在本机打码，再把打码后的图给 ta 看。",
            h(HoverHint, {
              text: "本机用 Windows OCR 打码手机号/身份证/银行卡/邮箱/IP/密钥/地址；原图不出门、默认不写入磁盘；审计只记时间/是否打码/是否发送/模型/成功与否。全屏默认隐藏；锁屏停帧；专注时不读前台。看屏幕额度只给主循环里的 ta 调用；ta 自己看完的图用完就丢、不留图。新文件观察约 2 秒防抖、同一文件只触发一次。",
              label: "隐私说明",
            })),
          h("div", { className: "qbw-pet-hint-line" }, `保留打码图：${eyes.keepShots ? "开（最多 20 张，可在本页清理）" : "关（只在内存）"} · 只影响页面试拍`),
          petCheck("保留打码图（最多 20 张，只有打码后的图）", eyes.keepShots === true, (e) => saveEyes({ keepShots: e.target.checked }, "✓ 已保存截图保留开关")),

          // 电脑权限（DSH 自带自动电脑操作 CUA；页面只读快照 + 走既有 /pet/computer 与 /pet/settings）。
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "电脑权限"),
            h("span", { className: "qbw-pet-note" }, "DSH 自带自动电脑操作 · 菜单授权 · 菜单内收回")),
          h("div", { className: "qbw-pet-line" },
            h("span", { className: `qbw-pet-check ${computerActive ? "is-ok" : ""}` },
              computerActive
                ? `✓ 已授权 · 剩余 ${computerRemainingText}`
                : "○ 未授权"),
            h(HoverHint, {
              text: computerActive
                ? `连续 ${Number(computerSettings.idleMinutes) || 2} 分钟没有电脑动作会自动收回。要提前收回：再点桌宠菜单第 9 个「电脑权限」图标并中止任务；右键不会自动收回。`
                : `点桌宠菜单第 9 个「电脑权限」授权（默认 ${Number(computerSettings.leaseMinutes) || 15} 分钟）；授权后再点同一图标收回并中止任务；右键不会自动收回。`,
              label: "电脑权限说明",
            })),
          h("div", { className: "qbw-pet-actions" },
            computerActive
              ? h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => computerAction("renew", "✓ 已续期") }, "续期")
              : h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => computerAction("grant", "✓ 已授权电脑权限") }, "授权"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy || !computerActive, onClick: () => computerAction("revoke", "✓ 已收回电脑权限") }, "立即收回")),
          computerPending
            ? h("div", { className: "qbw-pet-row" },
              h("span", { className: "qbw-pet-row-label" }, `待确认：${computerKindText[computerPending.actionKind] || "电脑操作"}${computerPending.actionKind === "paid_action" ? "（只放行这一步，不等于金额封顶；优先用 home_capability 受控通道）" : ""}`),
              h("span", { className: "qbw-pet-actions" },
                h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => computerAction("approve", "✓ 已允许这一步（只放行一次）") }, "允许这一步"),
                h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => computerAction("deny", "✓ 已拒绝这一步") }, "拒绝这一步")))
            : null,
          computerTask && computerTaskState !== "idle"
            ? h("div", { className: "qbw-pet-row" },
              h("span", { className: "qbw-pet-pet-task" },
                `电脑任务：${computerTaskStateText[computerTaskState] || computerTaskState}${computerTaskProgress ? ` · ${computerTaskProgress}` : ""}${computerTaskSummary ? ` · ${computerTaskSummary}` : ""}${computerTask.code ? `（${computerTask.code}）` : ""}`),
              h("span", { className: "qbw-pet-actions" },
                computerTaskActive && computerTaskState !== "paused"
                  ? h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => computerAction("pause", "✓ 电脑任务已暂停") }, "暂停任务")
                  : null,
                computerTaskState === "paused"
                  ? h(Btn, { kind: "qbw-btn2", disabled: !!busy, onClick: () => computerAction("resume", "✓ 电脑任务已继续") }, "继续任务")
                  : null,
                computerTaskActive
                  ? h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => computerAction("cancel", "✓ 已取消电脑任务并收回电脑权限") }, "取消任务")
                  : null))
            : null,
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "授权总时长"),
            h("select", {
              className: "qbw-select",
              "aria-label": "授权总时长",
              value: String(Number(computerSettings.leaseMinutes) || 15),
              disabled: !!busy,
              onChange: (e) => saveComputer({ leaseMinutes: Number(e.target.value) }),
            }, [[5, "5 分钟"], [10, "10 分钟"], [15, "15 分钟（默认）"], [30, "30 分钟"], [60, "60 分钟"]]
              .map(([value, label]) => h("option", { key: value, value: String(value) }, label))),
            h("span", { className: "qbw-pet-row-label" }, "空闲收回"),
            h("select", {
              className: "qbw-select",
              "aria-label": "空闲收回",
              value: String(Number(computerSettings.idleMinutes) || 2),
              disabled: !!busy,
              onChange: (e) => saveComputer({ idleMinutes: Number(e.target.value) }),
            }, [[1, "1 分钟"], [2, "2 分钟（默认）"], [3, "3 分钟"], [5, "5 分钟"], [10, "10 分钟"]]
              .map(([value, label]) => h("option", { key: value, value: String(value) }, label)))),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "单任务时长"),
            h("select", {
              className: "qbw-select",
              "aria-label": "单任务时长",
              value: String(Number(computerSettings.taskMinutes) || 10),
              disabled: !!busy,
              onChange: (e) => saveComputer({ taskMinutes: Number(e.target.value) }),
            }, [[5, "5 分钟"], [10, "10 分钟（默认）"], [15, "15 分钟"], [20, "20 分钟"], [30, "30 分钟"]]
              .map(([value, label]) => h("option", { key: value, value: String(value) }, label))),
            h("span", { className: "qbw-pet-row-label" }, "步数上限"),
            h("select", {
              className: "qbw-select",
              "aria-label": "步数上限",
              value: String(Number(computerSettings.maxSteps) || 20),
              disabled: !!busy,
              onChange: (e) => saveComputer({ maxSteps: Number(e.target.value) }),
            }, [[5, "5 步"], [10, "10 步"], [20, "20 步（默认）"], [30, "30 步"], [40, "40 步"]]
              .map(([value, label]) => h("option", { key: value, value: String(value) }, label))),
            h("span", { className: "qbw-pet-row-label" }, "先问有效"),
            h("select", {
              className: "qbw-select",
              "aria-label": "先问有效时长",
              value: String(Number(computerSettings.approvalSeconds) || 60),
              disabled: !!busy,
              onChange: (e) => saveComputer({ approvalSeconds: Number(e.target.value) }),
            }, [[30, "30 秒"], [60, "60 秒（默认）"], [120, "120 秒"], [300, "300 秒"]]
              .map(([value, label]) => h("option", { key: value, value: String(value) }, label)))),
          petCheck("主人在用键鼠时先等（只拦新的电脑操作；不打断进行中的操作）", computerSettings.pauseWhileUserActive !== false, (e) => saveComputer({ pauseWhileUserActive: e.target.checked })),
          h("div", { className: "qbw-hint" }, "用 DSH 自带的自动电脑操作；主循环和桌宠气泡两个入口都走同一条任务流。",
            h(HoverHint, {
              text: "三层授权互不替代：桌宠菜单租约（本卡）＋ DSH 应用授权卡片（按应用）＋ 系统键鼠开关（默认关，需主人另开）。没有有效租约时主循环看不到也调不了 CUA 工具（错误码 PET_COMPUTER_*）。授权期间主循环的 CUA 调用只在租约有效时放行；撤销或到期后立刻拒绝新调用并尽量中止进行中的任务。进度/暂停/继续/取消/完成/失败显示在气泡、菜单和本卡。通用流程：看当前窗口/界面→拆成小步骤→一次一步→看结果验证→失败换安全方案或问主人；不针对某个软件写死脚本，未适配的软件不保证都能成功，不会就停/问；成功后确认有效的通用步骤可存成技巧，下次先查技巧再做。",
              label: "电脑权限说明",
            })),
          h("div", { className: "qbw-hint" }, "硬禁止（永远不做）与先问清单见问号；授权只代表你同意这一次任务。",
            h(HoverHint, {
              text: "硬禁止（永远不做）：付款/银行/输入密码/验证码、系统安全/UAC/锁屏/注册表。先问（每次只放行当前一步）：删除/格式化/清空回收站、安装卸载软件、改系统设置/关机重启、发消息/发邮件/发帖/提交表单、登录账号、查看隐私文件/聊天记录、付费动作（用 CUA 切付费模型如 MiniMax/MuzeAI、点收费生成/提交、开通付费套餐/订阅等）。付费动作优先走 home_capability 受控通道（先估价、受三档额度限制、有账本），别让角色点 DSH 付费界面；主人点「允许这一步」只是一次性确认当前这一步，不等于金额封顶、不代表额度足够，账本也只约束本项目可观测的调用。硬禁止/先问是「关键词/动作标签筛查 + 模型自觉 + 主人确认」的组合：换说法、拆步骤、点坐标、未知新界面/新插件都可能绕过，不是金额级或能挡住一切改写的沙箱。",
              label: "安全边界说明",
            })),
          h(HoverHint, {
            text: "本机审计只记 {时间, 事件, 动作类别, 结果}，不记文字/标题/密码/截图/路径；签名租约在 DSH 重启、换角色、锁屏、休眠或停桌宠时自动作废；只有窗口消息 + 应用授权卡片 + 桌宠租约三层一起才放行。系统键鼠默认关（DSH 策略）：读窗口/辅助功能树/后台点击可用；Windows 上打字、粘贴、滚动属于系统输入，需要主人在 DSH「插件 → 内置插件配置 → 自动电脑操作」打开「允许请求使用系统鼠标和键盘」，并按 DSH 的对话授权卡片确认。",
            label: "审计与系统键鼠说明",
          })),

        // ── 折叠组 4：维护与诊断 ───────────────────────────────────────────────
        h(CollapsibleCard, { ...fold("pet-maintenance"), title: "维护与诊断", summary: maintenanceSummary },
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "启动与窗口"),
            h("span", { className: "qbw-pet-note" }, "只影响桌宠进程，不关掉系统沙箱")),
          h("div", { className: "qbw-pet-toggles" },
            petCheck("随 DSH 启动", settings?.autoStart !== false, (e) => saveSetting({ autoStart: e.target.checked }, "✓ 已保存自启开关")),
            petCheck("桌宠总开关", settings?.enabled !== false, (e) => saveSetting({ enabled: e.target.checked }, "✓ 已保存总开关"))),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-row-label" }, "窗口位置"),
            h("span", { className: "qbw-pet-line" }, positionText),
            h("span", { className: "qbw-pet-note" }, "拖走会记住；换屏自动挪回看得见的地方")),
          h("div", { className: "qbw-pet-actions" },
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => act("reset-position", {}, "✓ 位置已重置") }, "重置位置")),

          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "Electron 运行时"),
            h("span", { className: "qbw-pet-note" }, st ? (electronOk ? `v${st?.electronVersion || "45"}` : "未找到") : "在看了")),
          h("div", { className: "qbw-pet-line" },
            st
              ? (electronOk ? `已就绪 · ${String(st?.electronPath || "").slice(-42)}` : "未找到 Electron；点下方「检测 Electron」或「下载 Electron」（要联网，不会自己下）")
              : "正在检测…",
            h(HoverHint, { text: "本机已有 electron.exe 时先「检测 Electron」；没有就点「下载 Electron」。下载需要联网，不会在后台偷偷下。", label: "Electron 说明" })),
          h("div", { className: "qbw-pet-actions" },
            h(Btn, {
              kind: "qbw-btn2",
              disabled: !!busy || !!installing,
              title: "本机已有 electron.exe 时先检测；没有就点旁边下载",
              onClick: () => act("electron-detect", {}, "✓ 已检测 Electron"),
            }, "检测 Electron"),
            h(Btn, {
              kind: "qbw-btn3",
              disabled: !!busy || !!installing,
              onClick: () => act("electron-install", { source: "auto" }, "✓ Electron 已下载"),
            }, installing ? `下载中 ${Number(installing.progress) || 0}%` : "下载 Electron")),
          h("div", { className: "qbw-pet-firstrun" },
            h("b", null, "首启检查"),
            h("span", { className: `qbw-pet-check ${electronOk ? "is-ok" : "is-bad"}` },
              electronOk ? "✓ Electron 已就绪" : "✗ 还没找到 Electron → 点上面「下载 Electron」（不会自己偷偷下）"),
            h("span", { className: `qbw-pet-check ${wbFrame?.ok ? "is-ok" : "is-warn"}` },
              wbFrame?.ok ? `✓ 经典动作包已导入（${wbFrameActions.length} 个动作）` : "○ 还没读到经典动作包：由皮肤或备用形象兜底，不白屏"),
            h("span", { className: `qbw-pet-check ${running ? "is-ok" : "is-warn"}` },
              running ? "✓ 桌宠在运行" : "○ 我还不在桌面上：点顶部「启动」"),
            h("span", { className: "qbw-pet-check is-muted" }, "电脑权限：在桌宠菜单里授权或收回（右键不会自动收回）")),

          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "运行诊断"),
            h("span", { className: "qbw-pet-note" }, diag?.stale ? "上报已过期" : "只上报数值，不含标题/截图/聊天")),
          h("div", { className: "qbw-pet-chips" },
            h("span", { className: "qbw-pet-chip" }, h("b", null, "后端"), h("span", null, diag?.backend || (wbFrame?.ok ? "frame" : modelBackend))),
            h("span", { className: "qbw-pet-chip" }, h("b", null, "FPS"), h("span", null, String(Number(diag?.fps) || "—"))),
            h("span", { className: "qbw-pet-chip" }, h("b", null, "内存"), h("span", null, Number(diag?.memMB) ? `${diag.memMB}MB` : "—")),
            h("span", { className: "qbw-pet-chip" }, h("b", null, "相位"), h("span", null, String(diag?.phase || phaseId))),
            h("span", { className: "qbw-pet-chip" }, h("b", null, "动作"), h("span", null, String(diag?.action || "—"))),
            h("span", { className: "qbw-pet-chip" }, h("b", null, "上报"), h("span", null, diagTime))),
          h("div", { className: "qbw-pet-hint-line" }, diag?.stale ? "桌宠超过 2 分钟没上报，可能没在运行。" : "只上报数值（后端/FPS/内存/相位/动作），不含标题、截图或聊天内容。"),
          h("div", { className: "qbw-pet-hint-line" },
            `主循环指令：${lastAck ? `${lastAck.kind} ${lastAck.ok === false ? `失败（${lastAck.code || lastAck.reason || "未知"}）` : "已执行"}` : "还没收到"} · ${moveCooldownText}`),

          // P74-S8 R26：旧版相位调试与原始 JSON 编辑只给低频高级用途，收进新版折叠器（默认收起）。

          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "桌宠包（导入/导出）"),
            h("span", { className: "qbw-pet-note" }, "只处理清单，素材仍在原处")),
          h("div", { className: "qbw-pet-hint-line" },
            `已装：${wbPacks.length ? wbPacks.map((item) => `${item.name || "未命名形象"}（${({ frame: "逐帧", live2d: "Live2D", hybrid: "混合" })[String(item.backend || "")] || "默认"}）`).join(" / ") : "只有内置形象"}${wbFrame?.ok ? ` · 当前经典包：${wbFrame.name || "经典动作包"}` : ""}`),
          h("div", { className: "qbw-pet-wb-actions" },
            h("label", { className: "qbw-btn qbw-btn3 qbw-pet-wb-file" },
              h("input", { type: "file", accept: ".json,application/json", disabled: !!busy, onChange: importPack }),
              busy === "pack-import" ? "校验中…" : "导入桌宠清单"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: exportPack }, busy === "pack-export" ? "导出中…" : "导出当前清单")),
          workbenchMsg
            ? h("div", { className: `qbw-pet-wb-msg${workbenchMsg.tone ? ` is-${workbenchMsg.tone}` : ""}`, role: "status", "aria-live": "polite" }, workbenchMsg.text)
            : null,
          h("div", { className: "qbw-pet-hint-line" }, "导入只校验并写入清单，不删素材；导出只含当前包的清单，不含素材文件。"),

          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "参考与许可"),
            h("span", { className: "qbw-pet-note" }, "上游署名 · 非商用 · 原创声明")),
          h("div", { className: "qbw-pet-hint-line" }, "经典逐帧与 Q 版 Live2D 属参考素材、各有署名；新皮肤为项目自有原创。",
            h(HoverHint, {
              text: "当前形象：GENZAI v4 pro 与 flash-next 新 flash 为项目自有/主人原创派生（角色来自主人原创 B226；flash-next 生成素材与生成记录见包内许可/来源说明）；水彩小鲸鱼为项目自有原创。旧第三方回退已归档、不再用于运行或回退：hunmer/aboutme-pets（上善无形 / ZipZipPipe / 氵六青，经典逐帧非商用，公开二创须署名上游）；A8Chann/dsh-pet-live2d（Q 版 Live2D，CC BY-NC-SA 4.0，非商用、相同方式共享）；YunYueSama/codex-deepseek-pet（whale-maid，大肥鱼项目署名许可 1.0，非 MIT）。其许可/来源原件保留在归档 MANIFEST 与参考区。渲染参考 br0ny4。Cubism Core 为 Live2D 专有，运行期加载、不进仓库。素材只放本机桌宠运行目录，不随仓库分发。",
              label: "参考与许可",
              })))),
          h(AdvancedFold, { id: "pet-advanced", title: "高级诊断与原始 JSON", summary: "旧版相位预览 · 动作映射 JSON · 台词 JSON；平时不用展开" },
          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "相位预览（旧版调试）"),
            h("span", { className: "qbw-pet-note" }, "相位只驱动头顶气泡与部分表情；姿势请用上面的动作链")),
          h("div", { className: "qbw-pet-row" },
            h("span", { className: "qbw-pet-phase-value" }, `${phaseId} · ${phaseLabel}`),
            h("span", { className: "qbw-pet-note" }, `来源 ${phaseSource} · 修订 ${phaseRevision} · ${phaseTime}`)),
          h("div", { className: "qbw-pet-actions" },
            h("select", {
              className: "qbw-select",
              "aria-label": "选择要预览的相位",
              value: phaseDraft,
              disabled: !!busy,
              onChange: (e) => setPhaseDraft(e.target.value),
            }, PET_PHASE_OPTIONS.map(([id, label]) => h("option", { key: id, value: id }, `${label}（${id}）`))),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => act("debug-state", { phase: phaseDraft }, `✓ 已切到「${petPhaseLabel(phaseDraft)}」`) }, "切换相位"),
            h(Btn, { kind: "qbw-btn3", disabled: !!busy, title: "先惊讶/害羞 1.2 秒，再装睡 3 秒，然后回闲置", onClick: () => act("debug-state", { phase: "caught" }, "✓ 已触发被抓包") }, "被抓包（害羞→装睡）")),
          h(HoverHint, {
            text: "相位用于头顶气泡与表情联动；同一状态 1.5 秒内不重入，完成/出错约 2 秒自动回闲置。气泡与输入在「陪伴与说话」里；这里只是调试预览，不改变 ta 的真实任务状态。",
            label: "相位预览说明",
          }),

          h("div", { className: "qbw-pet-subhead" },
            h("b", null, "动作映射与台词（高级）"),
            h("span", { className: "qbw-pet-note" }, "JSON，可看可存；重载桌宠后生效")),
          h("div", { className: "qbw-pet-wb" },
            h("div", { className: "qbw-pet-wb-card" },
              h("h4", null, "动作映射（可存）"),
              h("textarea", {
                className: "qbw-pet-wb-textarea", rows: 6, spellCheck: false, "aria-label": "动作映射 JSON",
                value: motionsText, disabled: !!busy,
                onChange: (e) => setMotionsText(e.target.value),
              }),
              h("div", { className: "qbw-pet-wb-actions" },
                h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => saveWorkbench("motions") }, busy === "wb-motions" ? "保存中…" : "保存动作映射"),
                h("span", { className: "qbw-pet-note" }, workbench?.files?.motions?.exists ? "已保存（重载后生效）" : "默认（未保存）"))),
            h("div", { className: "qbw-pet-wb-card" },
              h("h4", null, "台词（可存）"),
              h("textarea", {
                className: "qbw-pet-wb-textarea", rows: 6, spellCheck: false, "aria-label": "台词 JSON",
                value: linesText, disabled: !!busy,
                onChange: (e) => setLinesText(e.target.value),
              }),
              h("div", { className: "qbw-pet-wb-actions" },
                h(Btn, { kind: "qbw-btn3", disabled: !!busy, onClick: () => saveWorkbench("lines") }, busy === "wb-lines" ? "保存中…" : "保存台词"),
                h("span", { className: "qbw-pet-note" }, workbench?.files?.lines?.exists ? "已保存（重载后生效）" : "默认（未保存）"))))),
        );
    }
