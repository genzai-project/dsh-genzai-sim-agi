/* ============================================================================
 * 16z-capability-music —— 「听音」能力页（P60-R14 接线；P76-FIX 页面层重做）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成，不要单独发布。
 *
 * 这一层保留「能力专用接线」，页面改为独立的听音页布局（不再用通用 CapabilityPage + 只读前言卡）：
 *   · 读：GET /music（首屏 1 次 + 10s 轮询；document.hidden 时跳过；显式刷新走 ?refresh=1）；
 *   · 动作：settings（带 baseStamp）/ test-tags / test-clap / test-identify /
 *     deep-start / deep-stop / speak，注册进 16z-capabilities 的 ACTION_REGISTRY；
 *   · 跨能力租约：POST /video {action:'lease-release'}；
 *   · P76-FIX：首屏 = 状态条 + 6 张真实听音栈状态卡 + 默认展开的「听音设置」+ 自检按钮 + 曲库/最近听懂/标签明细；
 *     「更多听音设置」「服务与接入 · 旧兼容」默认收起但保留全部旧设置/旧说明/旧入口；
 *     真设置 = 已保存的 music.*；仅状态展示 = 新栈模型/Mirli/云端/服务路径（不造按钮）。
 *
 * 行为基线：
 *   · GET 失败软/硬两种文案（404/400/MUSIC_ACTION = 软：接口还没就绪）；
 *   · 保存成功：✓ 已保存（响应有 hint 才追加「；hint」）；保存失败：✗ error；hint；
 *   · 测试成功：✓ 标签正常（123ms）；失败：✗ error；hint；
 *   · 深度听懂成功：✓ 深度听懂已启动 / ✓ 深度听懂已停止，显存已释放；
 *   · speak 成功：✓ 已生成 1.2s（缓存）；租约释放：✓ hint || 已释放显存租约。
 * ========================================================================== */
    const CAPABILITY_MUSIC_ID = "music";
    const CAPABILITY_MUSIC_POLL_MS = 10000;
    const CAPABILITY_MUSIC_ENTRY = CAPABILITY_CATALOG.find((cap) => cap.id === CAPABILITY_MUSIC_ID) || null;

    function capabilityMusicSoftError(error, label, next) {
      const status = Number(error && error.status) || 0;
      const code = String((error && error.code) || "");
      const soft = status === 404 || status === 400 || code === "MUSIC_ACTION";
      return {
        soft,
        error: soft ? `${label}接口还没就绪` : `${label}读取失败`,
        hint: soft ? `宿主重启后生效；${next}` : (String((error && error.hint) || "") || next),
      };
    }

    /** 旧页 musicTestSummary：测试结果压成一行（失败也写 code）。 */
    function capabilityMusicTestSummary(result) {
      if (!result) return "";
      if (result.ok === false) {
        const extra = [result.code, result.error].filter(Boolean).join(" · ");
        return `最近测试：${result.label || "测试"}失败${extra ? ` · ${extra}` : ""}${result.hint ? `；${result.hint}` : ""}`;
      }
      if (result.action === "test-tags") return `最近测试：标签 · BPM ${result.bpm ?? "—"} · ${result.key || "—"} · ${result.ms || 0}ms`;
      if (result.action === "test-clap") return `最近测试：CLAP · ${(result.labels || []).length} 个标签 · ${result.ms || 0}ms`;
      if (result.action === "test-identify") {
        const hit = (result.matches || [])[0];
        return `最近测试：识曲 · ${hit ? `${Math.round((hit.score || 0) * 100)}% 《${hit.title}》` : (result.code || "未配置")} · ${result.ms || 0}ms`;
      }
      return `最近测试：${result.label || "正常"}`;
    }

    function capabilityMusicTagRows(tags, config) {
      const groups = tags.groups || {};
      const toggles = config.tags || {};
      const clapReady = tags.clap && tags.clap.ready === true;
      return [["emotion", "情绪"], ["instruments", "乐器"], ["genre", "流派"], ["scene", "场景"]]
        .filter(([key]) => toggles[key] !== false)
        .map(([key, label]) => {
          const items = Array.isArray(groups[key]) ? groups[key] : [];
          return {
            title: label,
            sub: items.length
              ? items.slice(0, 3).map((item) => `${item.label} ${Math.round((Number(item.score) || 0) * 100)}%`).join(" · ")
              : (clapReady ? "还没跑" : "未下载"),
          };
        });
    }

    function capabilityMusicServiceRows(data, config) {
      const info = data.data || {};
      const service = data.service || {};
      const paths = service.paths || {};
      const migration = info.migration || {};
      const sidecar = service.sidecar || {};
      const identify = data.identify || {};
      const tags = data.tags || {};
      const deep = data.deepListen || {};
      const stream = data.stream || {};
      const tts = data.tts || {};
      const diarization = data.diarization || {};
      const library = data.library || {};
      const usage = data.usage || {};
      const clap = tags.clap || {};
      const fpcalc = identify.fpcalc || {};
      const gpu = data.gpu || {};
      const gpuLease = gpu.lease || {};
      const gpuKindLabels = { voice: "发声", bili: "B站", main: "主循环", work: "工作", music: "听音", video: "观影" };
      const gpuKind = gpuKindLabels[gpuLease.kind] || gpuLease.kind || "任务";
      const ollama = gpu.ollama || {};
      const gpuSummary = gpu.ok
        ? `显存 ${gpu.usedLabel || "—"}/${gpu.totalLabel || "—"} · ${gpuLease.enabled === false ? "租约关" : (gpuLease.available ? `${gpuKind}持有` : "租约空闲")} · Ollama ${ollama.running ? "运行" : "没跑"}`
        : "读不到";
      const modeLabel = info.mode === "legacy" ? "旧根" : info.mode === "custom" ? "自定义" : "新根";
      const clapKindLabel = clap.kind === "native" ? "transformers 原生" : (clap.kind === "laion" ? "旧 laion" : "");
      // P76-S4：听音新栈状态（与 /music 的 hear 同一份真源；只读状态，不运行模型；不改页面显示名）。
      const hear = data.hear || {};
      const hearLocal = hear.local || {};
      const hearModels = hearLocal.models || {};
      const hearSummary = hearLocal.summary || {};
      const hearStateLabel = (state) => (state === "ready" ? "就绪" : state === "unavailable" ? "不可用" : state === "unconfigured" ? "未配置/未验" : "未知");
      const hearModelSub = (key, fallback) => {
        const m = hearModels[key] || {};
        if (m.state === "ready") return `${fallback} · 已验证${m.verifiedAt ? ` ${m.verifiedAt}` : ""}`;
        return `${fallback} · ${m.reason || "本轮未验证/未安装"}`;
      };
      const hearCloud = Array.isArray(hear.cloud && hear.cloud.providers) ? hear.cloud.providers : [];
      const hearCloudSummary = hearCloud.length
        ? hearCloud.map((p) => `${p.role === "primary" ? "主" : "备"} ${p.vendor || p.id}：${p.pricingKnown ? "已核价" : "价格未知"}${p.secrets && p.secrets.some((s) => s.configured) ? " · 有凭据引用" : " · 缺凭据"}`).join("；")
        : "未读取";
      const hearMirli = hearLocal.mirli || {};
      const row = (title, sub, badge, badges) => ({ title, sub: sub || "—", badge: badge || "", ...(badges ? { badges } : {}) });
      return [
        row("显存", gpuSummary, gpu.ok ? "" : "读不到"),
        row("音乐数据根", info.root || "", modeLabel),
        row("旧数据根", info.legacyRoot || "", library.hasLegacy ? "保留" : "不存在"),
        row("数据迁移", migration.present
          ? `${fmtTime(migration.at) || "—"} · 复制 ${migration.copied || 0} / 跳过 ${migration.skipped || 0} / 冲突 ${migration.conflicts || 0} · ${migration.files || 0} 文件 / ${fmtBytes(migration.bytes)}`
          : "第一次迁移只复制，不删旧根；迁移后旧数据仍在，可随时回退",
        migration.present ? "已迁移" : "未迁移"),
        row("Python 边车", sidecar.running
          ? `标签 ${sidecar.music && sidecar.music.librosa ? "就绪" : "缺 librosa"} · token ${sidecar.tokenConfigured ? "已生成" : "未生成"}`
          : (sidecar.error || "音乐标签/识曲要用边车；启停在视频页"),
        sidecar.running ? "运行中" : `没在跑 :${sidecar.port || 8765}`),
        row("标签缓存", paths.musicTags || tags.dir || "", `${tags.files || 0} 个`),
        row("听懂笔记", paths.musicNotes || library.file || "", `${library.notes || 0} 条`),
        row("识曲缓存", paths.musicAcoustidCache || identify.cacheFile || "", fmtBytes(identify.cacheBytes)),
        row("CLAP 权重", clap.nativePath || clap.sizeLabel || "", clap.checkpointReady ? `就绪${clapKindLabel ? `（${clapKindLabel}）` : ""}` : "未下载"),
        row("fpcalc", fpcalc.path || "", fpcalc.ready ? "就绪" : "缺"),
        row("说话人模型", diarization.model || "", diarization.installed ? "就绪" : "未安装"),
        row("流式模型", stream.dir || "", stream.installed ? "就绪" : "未装"),
        row("TTS 缓存", tts.dir || "", `${tts.files || 0} 个 wav`),
        row("Qwen2-Audio", deep.modelDir || "", deep.installed ? "已安装" : "未安装"),
        row("听音·本地转写", hearModelSub("asr", "Fun-ASR-Nano-2512（audio.cpp CLI · 本地免费）"), hearStateLabel(hearSummary.transcribe)),
        row("听音·音轨抽取", hearSummary.track === "ready" ? "ffmpeg 抽 16kHz 单声道 WAV（受控路径）" : "ffmpeg/ffprobe 缺失（音轨抽取不可用）", hearStateLabel(hearSummary.track)),
        row("听音·人声分离", hearModelSub("sep", "Mel-Band RoFormer（本地 · 44.1kHz 立体声）"), hearStateLabel(hearSummary.separate)),
        row("听音·分说话人", hearModelSub("diarize", "MOSS-Transcribe-Diarize（隔离 venv 侧车）"), hearStateLabel(hearSummary.diarize)),
        row("听音·音乐转写", hearModelSub("music", "HeartTranscriptor（隔离 venv 侧车）"), hearStateLabel(hearSummary.music)),
        row("听音·云端备选", hearCloudSummary, hear.cloud && hear.cloud.providers && hear.cloud.providers.every((p) => !p.pricingKnown) ? "未核价/不调用" : "未启用"),
        row("听音·本地工作台", hearMirli.reachable ? `${hearMirli.gpu || "GPU"} · ${hearMirli.version || ""}（只读探活；听写不依赖其 HTTP 模型目录）` : "Mirli 未连接（不影响 Fun-ASR-Nano CLI 听写）", hearMirli.reachable ? "在跑" : "未连接"),
        row("谁能调用", `今日测试 ${usage.calls || 0} 次 · 深度听懂 ${usage.deepListen || 0} 次`, "", ["B站", "主循环"]),
      ];
    }

    async function capabilityMusicPost(action, extra) {
      const body = { action, ...(extra || {}) };
      const response = await api("/music", { method: "POST", body });
      if (!response || typeof response !== "object") throw new Error("操作没有返回结果");
      return response;
    }

    function capabilityMusicFailure(error, fallback) {
      return {
        ok: false,
        code: (error && error.code) || "MUSIC_FAILED",
        error: (error && error.message) || fallback,
        hint: (error && error.hint) || "",
      };
    }

    async function capabilityMusicSettings({ payload }) {
      try {
        const response = await capabilityMusicPost("settings", {
          settings: payload && payload.settings && typeof payload.settings === "object" ? payload.settings : {},
          baseStamp: payload && Object.prototype.hasOwnProperty.call(payload, "baseStamp") ? payload.baseStamp : null,
        });
        if (response.ok === false) throw Object.assign(new Error(response.error || "保存失败"), { hint: response.hint || "", code: response.code || "" });
        return {
          ok: true,
          data: {
            message: `已保存${response.hint ? `；${response.hint}` : ""}`,
            config: response.config,
            stamps: response.stamps,
            music: { action: "settings" },
          },
        };
      } catch (error) {
        return capabilityMusicFailure(error, "保存失败");
      }
    }

    async function capabilityMusicTest({ action: key }) {
      const action = String(key || "").split("/").pop();
      const label = action === "test-tags" ? "标签" : (action === "test-clap" ? "CLAP" : "识曲");
      try {
        const response = await capabilityMusicPost(action);
        const result = { ...response, action, label };
        if (result.ok === false) {
          return {
            ok: false,
            code: result.code || "MUSIC_TEST_FAILED",
            error: result.error || `${label}失败`,
            hint: result.hint || "",
            data: { test: result },
          };
        }
        return {
          ok: true,
          data: {
            message: `${label}正常${result.ms ? `（${result.ms}ms）` : ""}`,
            test: result,
            music: { action: "test" },
          },
        };
      } catch (error) {
        return capabilityMusicFailure(error, `${label}失败`);
      }
    }

    async function capabilityMusicDeep({ action: key }) {
      const action = String(key || "").split("/").pop();
      try {
        const response = await capabilityMusicPost(action);
        if (response.ok === false) {
          return {
            ok: false,
            code: response.code || "MUSIC_DEEP_FAILED",
            error: response.error || (action === "deep-start" ? "启动失败" : "停止失败"),
            hint: response.hint || "",
            data: { music: { action: "deep" } },
          };
        }
        return {
          ok: true,
          data: {
            message: action === "deep-start" ? "深度听懂已启动" : "深度听懂已停止，显存已释放",
            music: { action: "deep" },
          },
        };
      } catch (error) {
        return capabilityMusicFailure(error, action === "deep-start" ? "启动失败" : "停止失败");
      }
    }

    async function capabilityMusicSpeak() {
      try {
        const response = await capabilityMusicPost("speak");
        if (response.ok === false) throw new Error(response.error || "念笔记失败");
        return {
          ok: true,
          data: {
            message: `已生成 ${Math.round((Number(response.durationMs) || 0) / 100) / 10}s${response.cached ? "（缓存）" : ""}${response.truncated ? "；已截到上限" : ""}`,
            speak: response,
          },
        };
      } catch (error) {
        return capabilityMusicFailure(error, "念笔记失败");
      }
    }

    if (CAPABILITY_MUSIC_ENTRY) {
      registerCapabilityActions({
        "music/settings": capabilityMusicSettings,
        "music/test-tags": capabilityMusicTest,
        "music/test-clap": capabilityMusicTest,
        "music/test-identify": capabilityMusicTest,
        "music/deep-start": capabilityMusicDeep,
        "music/deep-stop": capabilityMusicDeep,
        "music/speak": capabilityMusicSpeak,
      });
    }

    /* ── P76-FIX：听音页重做（页面层）──────────────────────────────────────────
     * 目标（主人拍板）：进入即有东西可看可设，像「用量与额度」与角色之家四页一样克制、对称、有分组、有操作。
     * 真源：GET /api/music（含 hear = audio-center 听音新栈状态）；动作仍走既有 /api/music POST
     * （settings / test-tags / test-clap / test-identify / deep-start / deep-stop / speak）与 /api/video
     * （lease-release）。不新增接口、不运行模型、不自动发 QQ/微信/手机、不上传云端、不调用付费云。
     * 真设置 = 已保存的 music.*（/api/music settings，服务端校验/持久化）：
     *   总开关、听写默认语言（本地 Fun-ASR-Nano 在调用未指定语言时使用它）、标签四组、CLAP、听歌识曲、
     *   深度听懂开关与启动/停止、朗读笔记开关与「念最近一条」、Demucs/说话人/流式/端口/上限/数据目录。
     * 仅状态展示（没有编造按钮）：听音新栈各模型 ready/unconfigured 原因、云端未核价/未配置、Mirli 只读探活、
     *   GPU/显存租约（只提供真实的「释放租约」）、边车/路径/迁移/模型清单。
     * 旧入口/旧设置全部保留在默认收起的「更多听音设置」「服务与接入 · 旧兼容」里，不丢旧功能与旧数据。
     * ───────────────────────────────────────────────────────────────────────── */

    /** 听音新栈状态（hear.local.summary）→ 人话标签；缺数据一律「未读取」，绝不当成可用。 */
    function capabilityHearStateLabel(state) {
      return state === "ready" ? "已就绪" : (state === "unavailable" ? "不可用" : (state === "unconfigured" ? "未配置/未验证" : "未读取"));
    }

    function capabilityHearStateTone(state) {
      return state === "ready" ? "ok" : (state === "unavailable" ? "warn" : "");
    }

    /** /api/music 的 config 可能是公开配置本身，也可能包一层 music；两种都认。 */
    function capabilityMusicConfigOf(data) {
      const raw = data && data.config;
      if (!raw || typeof raw !== "object") return {};
      return raw.music && typeof raw.music === "object" ? raw.music : raw;
    }

    /** 页面草稿：只取可编辑的 music.* 字段（不带 keys / callers / 任何密钥引用）。默认值与后端 DEFAULT_MUSIC 一致。 */
    function capabilityMusicDraft(config) {
      const c = config && typeof config === "object" ? config : {};
      const tags = c.tags && typeof c.tags === "object" ? c.tags : {};
      const clap = c.clap && typeof c.clap === "object" ? c.clap : {};
      const identify = c.identify && typeof c.identify === "object" ? c.identify : {};
      const speakers = c.speakers && typeof c.speakers === "object" ? c.speakers : {};
      const stream = c.stream && typeof c.stream === "object" ? c.stream : {};
      const deep = c.deepListen && typeof c.deepListen === "object" ? c.deepListen : {};
      const tts = c.tts && typeof c.tts === "object" ? c.tts : {};
      const finite = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
      return {
        enabled: c.enabled !== false,
        dataRoot: String(c.dataRoot || ""),
        preferLegacy: c.preferLegacy === true,
        tags: {
          enabled: tags.enabled !== false,
          emotion: tags.emotion !== false,
          instruments: tags.instruments !== false,
          genre: tags.genre !== false,
          scene: tags.scene !== false,
        },
        clap: { enabled: clap.enabled === true },
        identify: { enabled: identify.enabled === true },
        demucs: typeof c.demucs === "string" && c.demucs ? c.demucs : "on-demand",
        speakers: { enabled: speakers.enabled === true, maxSpeakers: finite(speakers.maxSpeakers, 0) },
        stream: { enabled: stream.enabled === true },
        language: typeof c.language === "string" && c.language ? c.language : "auto",
        deepListen: {
          enabled: deep.enabled !== false,
          port: finite(deep.port, 8767),
          idleMs: finite(deep.idleMs, 600000),
          maxMemoryGiB: finite(deep.maxMemoryGiB, 7),
        },
        tts: { enabled: tts.enabled !== false, maxChars: finite(tts.maxChars, 500) },
      };
    }

    function capabilityMusicDraftSet(draft, path, value) {
      const next = JSON.parse(JSON.stringify(draft && typeof draft === "object" ? draft : {}));
      const parts = String(path || "").split(".").filter(Boolean);
      if (!parts.length) return next;
      let cur = next;
      for (let i = 0; i < parts.length - 1; i += 1) {
        if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
        cur = cur[parts[i]];
      }
      cur[parts[parts.length - 1]] = value;
      return next;
    }

    /** 听音页：读 / 轮询 / 可见的真设置 / 自检 / 结果区 / 高级与旧兼容。 */
    function MusicCapabilityTab({ toast, goTab }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busyKeys, setBusyKeys] = useState([]);
      const [draft, setDraft] = useState(null);
      const [dirty, setDirty] = useState(false);
      const [saving, setSaving] = useState(false);
      const [testResult, setTestResult] = useState(null);
      const [speakResult, setSpeakResult] = useState(null);
      const [notice, setNotice] = useState(null);
      const [gpuOpen, setGpuOpen] = useState(false);
      const [libQuery, setLibQuery] = useState("");
      const [libKind, setLibKind] = useState("");
      const mountedRef = useRef(true);
      const dirtyRef = useRef(false);

      const load = useCallback(async (silent = false, force = false) => {
        if (!silent) setLoading(true);
        try {
          const response = await api(force ? "/music?refresh=1" : "/music");
          if (!mountedRef.current) return;
          if (!response || response.ok === false) throw new Error((response && response.error) || "读不到听音状态");
          setData(response);
          setErr(null);
          if (!dirtyRef.current) setDraft(capabilityMusicDraft(capabilityMusicConfigOf(response)));
        } catch (error) {
          if (!mountedRef.current) return;
          if (silent) {
            setNotice({ tone: "bad", text: `刷新失败：${(error && error.message) || "未知错误"}` });
          } else {
            setErr(capabilityMusicSoftError(error, "听音状态", "曲库文件不会动"));
          }
        } finally {
          if (!mountedRef.current) return;
          if (!silent) setLoading(false);
        }
      }, []);

      useEffect(() => {
        mountedRef.current = true;
        void load();
        return () => { mountedRef.current = false; };
      }, [load]);

      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document === "undefined" || !document.hidden) void load(true);
        }, CAPABILITY_MUSIC_POLL_MS);
        return () => clearInterval(timer);
      }, [load]);

      const markBusy = (key, active) => {
        setBusyKeys((previous) => (active
          ? [...previous.filter((item) => item !== key), key]
          : previous.filter((item) => item !== key)));
      };
      const busyOf = (key) => busyKeys.includes(key);

      const edit = (path, value) => {
        dirtyRef.current = true;
        setDirty(true);
        setNotice(null);
        setDraft((previous) => capabilityMusicDraftSet(previous, path, value));
      };

      const resetDraft = () => {
        dirtyRef.current = false;
        setDirty(false);
        setNotice(null);
        setDraft(capabilityMusicDraft(capabilityMusicConfigOf(data)));
        toast?.("已重新读取；未保存的改动已丢弃");
        void load(true, true);
      };

      const refresh = async () => {
        markBusy("music/refresh", true);
        setNotice(null);
        try { await load(true, true); } finally { markBusy("music/refresh", false); }
      };

      const saveDraft = async () => {
        if (saving || !dirty) return;
        setSaving(true);
        setNotice(null);
        try {
          const result = await runCapabilityAction("music/settings", {
            payload: { settings: draft, baseStamp: (data && data.stamps) || null },
            entry: CAPABILITY_MUSIC_ENTRY,
          });
          if (!result || result.ok === false) throw Object.assign(new Error((result && result.error) || "保存失败"), { hint: result && result.hint });
          const savedConfig = result.data && result.data.config;
          const savedStamps = result.data && result.data.stamps;
          dirtyRef.current = false;
          setDirty(false);
          if (savedConfig) {
            setData((previous) => (previous
              ? { ...previous, config: savedConfig, stamps: savedStamps === undefined ? previous.stamps : savedStamps }
              : previous));
          }
          const message = (result.data && result.data.message) || "已保存";
          setNotice({ tone: "ok", text: message });
          toast?.(`✓ ${message}`);
          await load(true);
        } catch (error) {
          setNotice({ tone: "bad", text: `保存失败：${(error && error.message) || "未知错误"}${error && error.hint ? `；${error.hint}` : ""}` });
          toast?.(`✗ 保存失败：${(error && error.message) || "未知错误"}${error && error.hint ? `；${error.hint}` : ""}`);
        } finally {
          setSaving(false);
        }
      };

      const navigate = (tab) => {
        if (typeof goTab === "function") goTab(tab);
      };

      const releaseLease = async () => {
        markBusy("music/lease", true);
        try {
          const response = await api("/video", { method: "POST", body: { action: "lease-release" } });
          if (response && response.ok === false) throw new Error(response.error || "没有可释放的租约");
          toast?.(`✓ ${(response && response.hint) || "已释放显存租约"}`);
          await load(true);
        } catch (error) {
          toast?.(`✗ ${error.message}${error.hint ? `；${error.hint}` : ""}`);
        } finally {
          markBusy("music/lease", false);
        }
      };

      const dispatch = async (key, payload) => {
        const action = String(key || "").slice(String(key || "").indexOf("/") + 1);
        const busyGroup = action.startsWith("test-")
          ? ["music/test-tags", "music/test-clap", "music/test-identify"]
          : [key];
        for (const item of busyGroup) markBusy(item, true);
        setNotice(null);
        if (action === "test-tags" || action === "test-clap" || action === "test-identify") setTestResult(null);
        try {
          const result = await runCapabilityAction(key, { payload: payload || {}, entry: CAPABILITY_MUSIC_ENTRY });
          if (!result || result.ok === false) {
            const failure = result || {};
            const text = `${failure.error || "操作失败"}${failure.hint ? `；${failure.hint}` : ""}`;
            setNotice({ tone: "bad", text });
            toast?.(`✗ ${text}`);
            if (action.startsWith("test-") && failure.data && failure.data.test) setTestResult(failure.data.test);
            if (action === "deep-start" || action === "deep-stop") await load(true);
            return result;
          }
          if (action.startsWith("test-") && result.data && result.data.test) {
            setTestResult(result.data.test);
            if (result.data.message) toast?.(`✓ ${result.data.message}`);
            await load(true);
          }
          if (action === "deep-start" || action === "deep-stop") {
            toast?.(`✓ ${(result.data && result.data.message) || "已处理"}`);
            await load(true);
          }
          if (action === "speak" && result.data && result.data.speak) {
            setSpeakResult(result.data.speak);
            toast?.(`✓ ${result.data.message || "已合成"}`);
          }
          if (action === "settings" && result.data && result.data.config) {
            const stamps = result.data.stamps;
            setData((previous) => (previous
              ? { ...previous, config: result.data.config, stamps: stamps === undefined ? previous.stamps : stamps }
              : previous));
            dirtyRef.current = false;
            setDirty(false);
            await load(true);
          }
          return result;
        } finally {
          for (const item of busyGroup) markBusy(item, false);
        }
      };

      if (!data && loading) {
        return h("div", { className: "qbw-page qbw-v3-capability-page qbw-music-page qbw-hear-page", "data-capability": "music" },
          h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "正在读听音状态…")));
      }
      if (err && !data) {
        return h("div", { className: "qbw-page qbw-v3-capability-page qbw-music-page qbw-hear-page", "data-capability": "music" },
          h("div", { className: "qbw-card" },
            h("div", { className: err.soft ? "qbw-hint" : "qbw-err" }, err.error),
            err.hint ? h("div", { className: "qbw-hint" }, err.soft ? err.hint : `下一步：${err.hint}`) : null,
            h("div", { className: "qbw-hear-btns" }, h(Btn, { onClick: () => { void load(); }, disabled: loading }, loading ? "读取中…" : "重试"))));
      }
      if (!data) {
        return h("div", { className: "qbw-page qbw-v3-capability-page qbw-music-page qbw-hear-page", "data-capability": "music" },
          h("div", { className: "qbw-card" },
            h(EmptyState, { title: "还没有听音状态" }, "点「重试」再读一次；页面只读，不会改任何文件。"),
            h("div", { className: "qbw-hear-btns" }, h(Btn, { onClick: () => { void load(); } }, "重试"))));
      }

      // ── 数据 → 视图（全部只读真源；缺字段一律按「未读取/未配置」展示，不写死可用）──────────
      const config = capabilityMusicConfigOf(data);
      const d = draft || capabilityMusicDraft(config);
      const stamps = data.stamps || {};
      const hear = data.hear && typeof data.hear === "object" ? data.hear : null;
      const hearLocal = (hear && hear.local) || {};
      const hearModels = hearLocal.models || {};
      const summary = hearLocal.summary || {};
      const hearMirli = hearLocal.mirli || {};
      const hearCloud = Array.isArray(hear && hear.cloud && hear.cloud.providers) ? hear.cloud.providers : [];
      const hearLegacy = (hear && hear.legacy) || {};
      const asrReady = summary.transcribe === "ready";
      const tags = data.tags || {};
      const clap = tags.clap || {};
      const identify = data.identify || {};
      const fpcalc = identify.fpcalc || {};
      const deep = data.deepListen || {};
      const tts = data.tts || {};
      const stream = data.stream || {};
      const gpu = data.gpu && typeof data.gpu === "object" ? data.gpu : null;
      const library = data.library || {};
      const rows = Array.isArray(library.rows) ? library.rows : [];
      const recent = Array.isArray(library.recent) ? library.recent : [];
      const service = data.service || {};
      const sidecar = service.sidecar || {};
      const usage = data.usage || {};
      const tagRows = capabilityMusicTagRows(data.tags || {}, config);
      const serviceRows = capabilityMusicServiceRows(data, config);
      const clapReady = clap.ready === true;
      const clapKindLabel = clap.kind === "native" ? "transformers 原生" : (clap.kind === "laion" ? "旧 laion" : "");
      const identifyConfigured = identify.configured === true || (config.keys && config.keys.acoustid && config.keys.acoustid.configured === true);
      const ttsEnabled = tts.enabled === true;
      const tagEnabledCount = Number.isFinite(Number(tags.enabledCount))
        ? Number(tags.enabledCount)
        : ["emotion", "instruments", "genre", "scene"].filter((key) => config.tags && config.tags[key] !== false).length;
      const deepStatusText = deep.status === "cooling" ? "已退回 CLAP" : (deep.running ? (deep.loaded ? "运行中" : "加载中") : (deep.installed ? "已安装" : "未安装"));
      const deepLine = [
        deep.note || "",
        deep.vramMiB > 0 ? `显存 ${deep.vramMiB} MiB` : "",
        deep.last && deep.last.ms > 0 ? `最近 ${deep.last.ms}ms` : "",
        deep.status === "cooling" ? "10 分钟内不重试" : "",
      ].filter(Boolean).join(" · ");
      const testSummary = testResult ? capabilityMusicTestSummary(testResult) : "";
      const speakSummary = speakResult
        ? `${Math.round((Number(speakResult.durationMs) || 0) / 100) / 10}s · ${speakResult.chars} 字${speakResult.cached ? " · 缓存" : ""}`
        : (ttsEnabled ? "对最近一条笔记合成音频" : "先打开 TTS 开关");
      const audioSrc = speakResult && speakResult.ok && speakResult.url ? `${API}${speakResult.url}` : "";
      const musicAudioSrc = audioSrc;

      const hearCloudConfigured = hearCloud.filter((p) => p && p.secrets && Array.isArray(p.secrets) && p.secrets.some((s) => s && s.configured === true)).length;
      const hearCloudValue = !hearCloud.length ? "未读取" : (hearCloud.some((p) => p && p.pricingKnown !== true) ? "未核价 · 不调用" : (hearCloudConfigured === 0 ? "未配置 · 不调用" : "未启用 · 不自动调用"));
      const hearCloudSub = hearCloud.length
        ? hearCloud.map((p) => `${p.role === "primary" ? "主" : "备"} ${p.vendor || p.id || "云"}`).join(" / ") + "；需显式选择、核价、启用并设额度"
        : "接口没有返回新听音栈的云端状态；本地优先，不自动上云";
      const hearModelSub = (key, fallback) => {
        const model = hearModels[key] || {};
        if (model.state === "ready") return `本地免费${model.verifiedAt ? ` · 已验证 ${model.verifiedAt}` : ""}`;
        return model.reason || fallback || "未验证或未安装";
      };
      const hearCards = [
        { key: "transcribe", title: "听懂说话", value: hear ? capabilityHearStateLabel(summary.transcribe) : "未读取", tone: hear ? capabilityHearStateTone(summary.transcribe) : "", sub: hear ? (asrReady ? "Fun-ASR-Nano-2512 · audio.cpp CLI · 本地免费" : `Fun-ASR-Nano-2512 · ${hearModelSub("asr", "未安装/未验证；不自动下载")}`) : "接口没有返回新听音栈状态（hear）；不当作可用" },
        { key: "music", title: "音乐歌词", value: hear ? capabilityHearStateLabel(summary.music) : "未读取", tone: hear ? capabilityHearStateTone(summary.music) : "", sub: hear ? `HeartTranscriptor · ${summary.music === "ready" ? "隔离侧车 · 本地免费" : ((hearModels.music && hearModels.music.reason) || "真机冒烟未验证；不报已支持歌词")}` : "接口没有返回新听音栈状态（hear）；不当作可用" },
        { key: "separate", title: "人声分离", value: hear ? capabilityHearStateLabel(summary.separate) : "未读取", tone: hear ? capabilityHearStateTone(summary.separate) : "", sub: "Mel-Band RoFormer · 本地 · 44.1kHz 立体声；人声/伴奏分开" },
        { key: "track", title: "音轨抽取", value: hear ? capabilityHearStateLabel(summary.track) : "未读取", tone: hear ? capabilityHearStateTone(summary.track) : "", sub: "ffmpeg / ffprobe · 受控提取 16kHz 单声道 WAV；只读原文件" },
      { key: "diarize", title: "分说话人", value: hear ? capabilityHearStateLabel(summary.diarize) : "未读取", tone: hear ? capabilityHearStateTone(summary.diarize) : "", sub: hear ? `MOSS · ${(hearModels.diarize && hearModels.diarize.reason) || "合成双声线真机冒烟通过（两个说话人、4 段带时间码）；真人准确率未验"}` : "接口没有返回新听音栈状态（hear）；不当作可用" },
        { key: "cloud", title: "云端备选", value: hearCloudValue, tone: "", sub: hearCloudSub },
      ];

      const legacyNotes = [hearLegacy.videoCli, hearLegacy.homeMusic, hearLegacy.legacySidecars, hearLegacy.dataReadOnly].filter(Boolean);
      const legacyMirli = hear
        ? `本地工作台 Mirli：${hearMirli.reachable === true ? `在跑${hearMirli.version ? ` · ${hearMirli.version}` : ""}${hearMirli.gpu ? ` · ${hearMirli.gpu}` : ""}` : "未连接"}（只读探活；听写不依赖它的 HTTP 模型目录；本页不提供它的启停）`
        : "本地工作台 Mirli：本次没读到（只读探活）；听写不依赖它";

      const sw = (label, checked, onChange, disabled) => h("input", {
        type: "checkbox", className: "qbw-switch", "aria-label": label,
        checked: checked === true, disabled: saving || disabled === true,
        onChange: (event) => onChange(Boolean(event && event.target && event.target.checked)),
      });
      const badge = (text, tone) => h("span", { className: `qbw-badge ${tone || ""}`.trim() }, text);
      const stat = (text, extra) => h("div", Object.assign({ className: "qbw-hear-stat" }, extra || {}), text);
      const numInput = (label, value, min, max, onChange) => h("input", {
        type: "number", className: "qbw-input qbw-hear-num", "aria-label": label, value: String(value),
        min, max, step: 1, disabled: saving,
        onChange: (event) => {
          const n = Number(event && event.target && event.target.value);
          if (Number.isFinite(n)) onChange(n);
        },
      });
      const select = (label, value, options, onChange, disabled) => h("select", {
        className: "qbw-select qbw-hear-select", "aria-label": label, value: String(value), disabled: saving || disabled === true,
        onChange: (event) => onChange(String(event && event.target && event.target.value)),
      }, ...options.map(([optionValue, text]) => h("option", { key: String(optionValue), value: String(optionValue) }, text)));

      // ── 首屏状态条：本地优先 / 只负责听懂 / 刷新 ─────────────────────────────
      const heroTone = asrReady ? "good" : (hear ? "warn" : "");
      const heroNode = h(StatusHero, {
        id: "hear-now", className: "qbw-hear-hero", tone: heroTone,
        title: "听音 · 现在能听懂什么",
        badge: { text: asrReady ? "本地转写就绪" : (hear ? "本地转写未就绪" : "状态未读取"), tone: asrReady ? "ok" : (hear ? "warn" : "") },
        value: asrReady ? "本地免费：Fun-ASR-Nano 可以直接听写" : (hear ? "本地转写未就绪；原因写在下方面板" : "还没读到听音能力状态"),
        sub: "听声音：说话转写、说话人、音乐歌词、人声分离、视频音轨。只负责听懂，不写歌、不发声、不画图。",
        meta: [
          { key: "model", label: "默认模型", value: asrReady ? "Fun-ASR-Nano-2512（本地 · 免费）" : "—" },
          { key: "checked", label: "检查于", value: hear && hear.checkedAt ? fmtTime(hear.checkedAt) : "—" },
          { key: "usage", label: "今日", value: `测试 ${Number(usage.calls) || 0} 次 · 深度听懂 ${Number(usage.deepListen) || 0} 次` },
          { key: "cloud", label: "云端", value: "未核价 / 未启用时零请求" },
        ],
        actions: [h(Btn, { kind: "qbw-btn2", "data-hear-action": "refresh", disabled: busyOf("music/refresh"), onClick: () => { void refresh(); } }, busyOf("music/refresh") ? "刷新中…" : "刷新状态")],
        help: "听音只做听懂：本地新栈（Fun-ASR-Nano / VAD / Mel-Band / MOSS / HeartTranscriptor / ffmpeg）优先、免费、不出网；云端听音（DashScope 主 / 火山备选）未核价未配置时不调用、也不会因本地失败自动转云。这里不运行模型、不下载模型、不发送任何消息；真正的模型启动只发生在调用时（深度听懂的启动/停止是旧栈的真实动作）。",
      });

      // ── GPU 显存条（复用通用能力页的同一份渲染；只多一个真实的「释放租约」）────────
      const gpuNode = gpu
        ? capabilityGpuExtraNode({ id: "gpu", kind: "gpu", source: "$gpu", lease: true, kindLabels: { voice: "发声", paint: "画画", llm: "文字", batch: "批处理", bili: "B站", main: "主循环", work: "工作", music: "听音", video: "观影" }, note: "释放租约不杀正在跑的任务；标签/听写走 CPU、0 显存，只有深度听懂占显存" }, {
          entry: CAPABILITY_MUSIC_ENTRY, model: data, busy: busyKeys,
          onLeaseRelease: () => { void releaseLease(); },
          extraExpanded: { gpu: gpuOpen === true },
          onToggleExtra: () => setGpuOpen((open) => !open),
        })
        : null;

      // ── 听音设置（默认展开、首屏可见；全部是已保存的真实 music.* 开关）──────────────
      const languageOptions = [["auto", "自动判断"], ["zh", "中文"], ["en", "英文"], ["ja", "日文"]];
      const funAsrLanguages = ["auto", "zh", "en", "ja"];
      if (!languageOptions.some(([value]) => value === d.language)) {
        languageOptions.push([d.language, d.language === "ko" ? "韩语（仅旧听写；本地 Fun-ASR 不支持）" : (d.language === "yue" ? "粤语（仅旧听写；本地 Fun-ASR 不支持）" : String(d.language))]);
      }
      const tagStat = [clapReady ? `CLAP 就绪${clapKindLabel ? `（${clapKindLabel}）` : ""}` : "CLAP 未下载", tags.librosa ? "librosa 就绪" : "缺 librosa", `情绪/乐器/流派/场景 ${tagEnabledCount}/4`].filter(Boolean).join(" · ");
      const settingsCard = h(InfoCard, {
        id: "hear-settings", title: "听音设置", summary: "常用开关与听写默认语言 · 改完点保存",
        actions: [
          h("span", { key: "state", className: `qbw-badge ${dirty ? "warn" : "ok"}`.trim(), "data-hear-dirty": dirty ? "1" : "0" }, dirty ? "有改动未保存" : "已保存"),
          h(Btn, { key: "reset", kind: "qbw-btn2", "data-hear-action": "reset", disabled: saving || !dirty, onClick: resetDraft }, "重新读取"),
          h(Btn, { key: "save", "data-hear-action": "save", disabled: saving || !dirty, onClick: () => { void saveDraft(); } }, saving ? "保存中…" : "保存设置"),
        ],
        help: "这里的开关都写入已保存的听音配置（music.*）：总开关、标签/识曲、深度听懂、朗读与兼容项。听写默认语言只在调用方没有指定语言时给本地 Fun-ASR-Nano 使用，显式参数优先；只支持 auto/zh/en/ja，不支持的语言会明确报错、不静默降级。所有改动点右上角「保存设置」后对新任务生效；页面不显示、不填写任何密钥。",
      },
        h("div", { className: "qbw-hear-cols", "data-hear-settings": "1" },
          h("div", { className: "qbw-hear-col" },
            h("div", { className: "qbw-hear-subhead" }, "转写、标签与识曲"),
            h(ToolRow, { label: "启用听音功能", hint: "总开关；关掉后不再跑标签/识曲，曲库仍可看" },
              sw("启用听音功能", d.enabled, (v) => edit("enabled", v))),
            h(ToolRow, { label: "听写默认语言", hint: "本地 Fun-ASR-Nano 未指定语言时用它；只支持 auto/zh/en/ja" },
              select("听写默认语言", d.language, languageOptions, (v) => edit("language", v))),
            !funAsrLanguages.includes(d.language)
              ? h("div", { className: "qbw-hear-warn", "data-hear-language-warn": "1" }, "本地 Fun-ASR-Nano 不支持该语言：调用会明确报错，不会静默降级；请改选自动/中/英/日。")
              : null,
            h(ToolRow, { label: "音乐标签", hint: "BPM / 调性 / 响度 / 人声频带（librosa）" },
              sw("音乐标签", d.tags.enabled, (v) => edit("tags.enabled", v))),
            h("div", { className: "qbw-hear-chips", "data-hear-tag-groups": "1" },
              ...[["emotion", "情绪"], ["instruments", "乐器"], ["genre", "流派"], ["scene", "场景"]].map(([key, text]) => h("label", { className: "qbw-inline-check", key },
                h("input", { type: "checkbox", checked: d.tags[key] !== false, disabled: saving || d.tags.enabled === false, onChange: (event) => edit(`tags.${key}`, Boolean(event && event.target && event.target.checked)) }), text))),
            stat(tagStat, { "data-hear-tagstat": "1" }),
            tags.labelSummary ? stat(tags.labelSummary) : null,
            h(ToolRow, { label: "CLAP 语义标签", hint: clapReady ? `权重已就绪（${clapKindLabel || "CLAP"}${clap.sizeLabel ? `，${clap.sizeLabel}` : ""}）` : "未下载（native 约 586MB，可选）；装不上不影响 BPM/调性" },
              h("span", { className: "qbw-hear-inline" }, badge(clapReady ? "就绪" : "未下载", clapReady ? "ok" : ""), sw("CLAP 语义标签", d.clap.enabled, (v) => edit("clap.enabled", v)))),
            h(ToolRow, { label: "听歌识曲", hint: `只传指纹；指纹 ${fpcalc.ready ? "可用" : "缺 fpcalc"} · 最近 ${identify.lastAt ? fmtTime(identify.lastAt) : "—"}` },
              h("span", { className: "qbw-hear-inline" }, badge(identifyConfigured ? "已配置" : "未配置", identifyConfigured ? "ok" : ""), sw("听歌识曲", d.identify.enabled, (v) => edit("identify.enabled", v))))),
          h("div", { className: "qbw-hear-col" },
            h("div", { className: "qbw-hear-subhead" }, "深度听懂与朗读"),
            h(ToolRow, { label: "深度听懂", hint: "旧栈深度理解（Qwen2-Audio）；按需加载、走语音租约" },
              h("span", { className: "qbw-hear-inline" }, badge(deepStatusText, deep.running ? "ok" : ""), sw("启用深度听懂", d.deepListen.enabled, (v) => edit("deepListen.enabled", v)))),
            h("div", { className: "qbw-hear-btns", "data-hear-deep-actions": "1" },
              h(Btn, { kind: "qbw-btn3", "data-hear-action": "deep-start", disabled: saving || busyOf("music/deep-start") || !(deep.installed === true && deep.enabled === true && deep.running !== true), title: "按需加载深度听懂（走语音租约）", onClick: () => { void dispatch("music/deep-start"); } }, busyOf("music/deep-start") ? "启动中…" : "启动"),
              h(Btn, { kind: "qbw-btn3", "data-hear-action": "deep-stop", disabled: saving || busyOf("music/deep-stop") || deep.running !== true, title: "停止深度听懂并释放它占的显存", onClick: () => { void dispatch("music/deep-stop"); } }, busyOf("music/deep-stop") ? "停止中…" : "停止")),
            deepLine ? stat(deepLine, { "data-hear-deep-stat": "1" }) : null,
            h(ToolRow, { label: "把听懂笔记念出来（交给发声）", hint: "默认开；只在点「念最近一条」或角色调用时请求发声引擎，没起会提示去发声页" },
              sw("把听懂笔记念出来（交给发声）", d.tts.enabled, (v) => edit("tts.enabled", v))),
            h("div", { className: "qbw-hear-btns", "data-hear-speak-row": "1" },
              h(Btn, { kind: "qbw-btn3", "data-hear-action": "speak", disabled: saving || busyOf("music/speak") || !ttsEnabled, title: "把最近一条听懂笔记交给发声引擎合成 wav（只在你点按钮时）", onClick: () => { void dispatch("music/speak"); } }, busyOf("music/speak") ? "合成中…" : "念最近一条"),
              h("span", { className: "qbw-hear-stat", "data-hear-speak-result": "1", role: "status" }, speakSummary)),
            musicAudioSrc ? h("audio", { className: "qbw-music-audio", controls: true, src: musicAudioSrc, "data-hear-audio": "1" }) : null,
            h("div", { className: "qbw-hear-mini", "data-hear-local-facts": "1" },
              h("div", { className: "qbw-hear-mini-row" }, h("b", null, "本地转写"), h("span", null, `${capabilityHearStateLabel(summary.transcribe)} · 语言 ${d.language}${funAsrLanguages.includes(d.language) ? "" : "（本地不支持）"}`)),
              h("div", { className: "qbw-hear-mini-row" }, h("b", null, "模型引擎"), h("span", null, "Fun-ASR-Nano-2512 · audio.cpp CLI · 本地免费；不自动下载，不自动转云")),
              h("div", { className: "qbw-hear-mini-row" }, h("b", null, "Mirli 工作台"), h("span", null, legacyMirli))))),
        h("div", { className: "qbw-hear-testbar", "data-hear-tests": "1" },
          h("span", { className: "qbw-hear-subhead qbw-hear-subhead-inline" }, "模型自检"),
          h("div", { className: "qbw-actions qbw-hear-test-actions" },
            h(Btn, { kind: "qbw-btn2", "data-hear-action": "test-tags", disabled: saving || busyOf("music/test-tags"), onClick: () => { void dispatch("music/test-tags"); } }, busyOf("music/test-tags") ? "测试中…" : "测标签"),
            h(Btn, { kind: "qbw-btn2", "data-hear-action": "test-clap", disabled: saving || busyOf("music/test-clap"), onClick: () => { void dispatch("music/test-clap"); } }, busyOf("music/test-clap") ? "测试中…" : "测 CLAP"),
            h(Btn, { kind: "qbw-btn2", "data-hear-action": "test-identify", disabled: saving || busyOf("music/test-identify"), onClick: () => { void dispatch("music/test-identify"); } }, busyOf("music/test-identify") ? "测试中…" : "测识曲")),
          h("span", { className: "qbw-hear-stat", "data-hear-test-result": "1", role: "status" }, testSummary || "还没测；只做本地自检，不出网、不调用云端")),
        notice ? h("div", { className: `qbw-hear-notice ${notice.tone === "bad" ? "is-bad" : "is-ok"}`, "data-hear-notice": notice.tone || "info", role: "status" }, notice.text) : null);

      // ── 更多听音设置（低频；默认收起；同样写同一份草稿、同样点保存）────────────────
      const advancedSettingsFold = h(AdvancedFold, {
        id: "hear-advanced", title: "更多听音设置", summary: "Demucs · 说话人 · 流式听写 · 端口/上限 · 数据目录（改完同样点保存）",
        help: "这些是旧听音/标签/深度听懂的完整设置项；没有删除任何一个，只是不占首屏。说话人/流式/Deep 模型是否安装、能否运行以下方只读状态为准。",
      },
        h("div", { className: "qbw-hear-cols" },
          h("div", { className: "qbw-hear-col" },
            h("div", { className: "qbw-hear-subhead" }, "人声分离、说话人与流式听写"),
            h(ToolRow, { label: "Demucs 人声分离", hint: "默认按需；跑完清理临时人声" },
              select("Demucs 人声分离", d.demucs, [["off", "关闭"], ["on-demand", "按需"], ["always", "总是"]], (v) => edit("demucs", v))),
            h(ToolRow, { label: "标说话人", hint: "装了模型才生效；按需在 CPU 上跑，不占显存" },
              sw("标说话人", d.speakers.enabled, (v) => edit("speakers.enabled", v))),
            h(ToolRow, { label: "最多说话人", hint: "0 = 自动；1–8" },
              numInput("最多说话人", d.speakers.maxSpeakers, 0, 8, (v) => edit("speakers.maxSpeakers", v))),
            h(ToolRow, { label: "流式听写", hint: stream.installed ? "模型已装；开启后在 CPU 上流式听写，不占显存" : "未装模型；需要时再下载流式模型（不影响标签与识曲）" },
              h("span", { className: "qbw-hear-inline" }, badge(stream.installed ? "就绪" : "未装", stream.installed ? "ok" : ""), sw("流式听写", d.stream.enabled, (v) => edit("stream.enabled", v)))),
            stream.note ? stat(stream.note) : null,
            h("div", { className: "qbw-hear-subhead" }, "数据根"),
            h(ToolRow, { label: "自定义数据目录", hint: "留空 = <数据根>/music；相对数据根或绝对路径" },
              h("input", { className: "qbw-input qbw-hear-text", type: "text", "aria-label": "自定义数据目录", placeholder: "<数据根>/music", value: d.dataRoot, disabled: saving, onChange: (event) => edit("dataRoot", String(event && event.target && event.target.value)) })),
            h(ToolRow, { label: "用旧根", hint: "回退 data/video/music；旧根保留" },
              h("span", { className: "qbw-hear-inline" }, badge(d.preferLegacy ? "旧根" : "新根"), sw("用旧根", d.preferLegacy, (v) => edit("preferLegacy", v))))),
          h("div", { className: "qbw-hear-col" },
            h("div", { className: "qbw-hear-subhead" }, "深度听懂与朗读的参数"),
            h(ToolRow, { label: "边车端口", hint: "只绑 127.0.0.1；1024–65535，默认 8767" },
              numInput("边车端口", d.deepListen.port, 1024, 65535, (v) => edit("deepListen.port", v))),
            h(ToolRow, { label: "空闲卸载（分钟）", hint: "默认 10 分钟；到点卸载模型、释放显存" },
              numInput("空闲卸载（分钟）", Math.max(1, Math.round((Number(d.deepListen.idleMs) || 600000) / 60000)), 1, 120, (v) => edit("deepListen.idleMs", Math.round(v) * 60000))),
            h(ToolRow, { label: "显存上限（GiB）", hint: "默认 7；实测 6 装不下 4bit；装不下就退回 CLAP" },
              numInput("显存上限（GiB）", d.deepListen.maxMemoryGiB, 1, 24, (v) => edit("deepListen.maxMemoryGiB", v))),
            h(ToolRow, { label: "TTS 最多字数", hint: "默认 500；1–500；超出截断" },
              numInput("TTS 最多字数", d.tts.maxChars, 1, 500, (v) => edit("tts.maxChars", v))),
            stat("旧版听音/标签/识曲/深度听懂的设置项全部保留，与上方常用开关写同一份配置；改完点「听音设置」右上角保存。"))));

      // ── 结果区：曲库 / 最近听懂 / 标签明细（常显；只读用户数据，不造假记录）────────────
      const query = String(libQuery || "").trim().toLowerCase();
      const kindFilter = String(libKind || "");
      const filteredRows = rows.filter((row) => {
        if (kindFilter && String(row.kind || "") !== kindFilter) return false;
        if (!query) return true;
        return [row.title, row.sourceId, row.note].some((value) => String(value || "").toLowerCase().includes(query));
      });
      const kindBadge = (kind) => (kind === "bili" ? badge("B站") : (kind === "local" ? badge("本地", "ok") : (kind === "tag" ? badge("标签缓存", "ok") : null)));
      const songsCount = Number(library.songs) || 0;
      const libraryCard = h(InfoCard, {
        id: "hear-library", title: "曲库",
        summary: `${songsCount} 首 · ${Number(library.notes) || 0} 条笔记 · 已标签 ${Number(library.tagged) || 0} · 最近听懂 ${recent.length}`,
        actions: badge(`${songsCount} 首`, ""),
      },
        h("div", { className: "qbw-hear-libbar" },
          h("input", { className: "qbw-input qbw-hear-search", type: "search", placeholder: "搜索标题 / 来源 / 笔记", "aria-label": "搜索曲库", value: libQuery, onChange: (event) => setLibQuery(String(event && event.target && event.target.value)) }),
          select("按来源筛选", libKind, [["", "全部来源"], ["bili", "B站"], ["local", "本地"], ["tag", "标签缓存"]], (v) => setLibKind(v))),
        filteredRows.length
          ? h("div", { className: "qbw-hear-list", "data-hear-list": "library" }, ...filteredRows.map((row, index) => h("div", { className: "qbw-hear-row", key: `${row.kind || "row"}-${row.sourceId || index}` },
            h("div", { className: "qbw-hear-row-main" },
              h("div", { className: "qbw-hear-row-title" }, row.title || row.sourceId || "一首歌", kindBadge(row.kind)),
              h("div", { className: "qbw-hear-row-sub" }, [row.at ? fmtTime(row.at) : "", row.note ? String(row.note).slice(0, 90) : "", row.sourceId && row.kind !== "tag" ? `来源 ${row.sourceId}` : ""].filter(Boolean).join(" · "))))))
          : h(EmptyState, {
            title: rows.length ? "没有符合条件的曲目" : "还没有曲…",
            when: rows.length ? "换个关键词，或把来源筛成「全部来源」。" : "看过的音乐类视频会自动出现在这里；先在观影时留下音乐笔记，或跑一次标签。",
          }));
      const recentCard = h(InfoCard, {
        id: "hear-recent", title: "最近听懂", summary: "只读笔记；点「念最近一条」把它交给发声页朗读",
        actions: badge(`${recent.length} 条`, ""),
      },
        recent.length
          ? h("div", { className: "qbw-hear-list", "data-hear-list": "recent" }, ...recent.map((row, index) => h("div", { className: "qbw-hear-row", key: `recent-${index}` },
            h("div", { className: "qbw-hear-row-main" },
              h("div", { className: "qbw-hear-row-title" }, row.title || row.sourceId || "一首歌"),
              h("div", { className: "qbw-hear-row-sub" }, [row.at ? fmtTime(row.at) : "", row.note ? String(row.note).slice(0, 120) : ""].filter(Boolean).join(" · "))))))
          : h(EmptyState, { title: "还没有听懂笔记", when: "看过的音乐类视频会自动记一笔；深度听懂跑完也会补一条。" }));
      const tagCard = h(InfoCard, {
        id: "hear-tagdetail", title: "标签明细", summary: "情绪 / 乐器 / 流派 / 场景 · 四组 top3",
        actions: badge(clapReady ? "CLAP 就绪" : "CLAP 未下载", clapReady ? "ok" : ""),
      },
        tagRows.length
          ? h("div", { className: "qbw-hear-tagrows", "data-hear-tagrows": "1" }, ...tagRows.map((row) => h("div", { className: "qbw-hear-tagrow", key: row.title },
            h("b", { className: "qbw-hear-tagrow-title" }, row.title),
            h("span", { className: "qbw-hear-tagrow-sub" }, row.sub || "—"))))
          : h(EmptyState, { title: "四组标签都关了", when: "打开「音乐标签」里的分组后保存，再跑一次标签就会显示。" }));
      const resultsGrid = h("div", { className: "qbw-hear-results", "data-hear-results": "1" },
        libraryCard,
        h("div", { className: "qbw-hear-side" }, recentCard, tagCard));

      // ── 服务与接入 · 旧兼容（默认收起；旧动作入口全部保留在原有接口里）────────────────
      const legacyFold = h(AdvancedFold, {
        id: "hear-legacy", title: "服务与接入 · 旧兼容（默认收起）", summary: "数据根 / 迁移 / 边车 / 模型 / 路径 / 旧入口说明；页面不显示 token/key",
        help: "这里只展示旧听音/标签/识曲/深度听懂的服务状态、数据根与兼容说明；不删除旧数据、不迁移、不自动启动旧边车。旧命令与角色入口仍按原有约定可用。",
      },
        h("div", { className: "qbw-hear-subhead" }, "服务与接入"),
        h("div", { className: "qbw-hear-rows", "data-hear-service-rows": "1" },
          ...serviceRows.map((row) => h("div", { className: "qbw-hear-svcrow", key: row.title, title: row.sub || "" },
            h("div", { className: "qbw-hear-svcrow-main" },
              h("span", { className: "qbw-hear-row-title" }, row.title, row.badge ? badge(row.badge, "") : null, ...(Array.isArray(row.badges) ? row.badges.map((text) => badge(text)) : [])),
              h("div", { className: "qbw-hear-row-sub" }, row.sub || "—"))))),
        h("div", { className: "qbw-hear-btns" },
          h(Btn, { kind: "qbw-btn3", "data-hear-action": "go-video", onClick: () => navigate("video") }, "去观影页看边车与模型"),
          h(Btn, { kind: "qbw-btn3", "data-hear-action": "go-voice", onClick: () => navigate("voice") }, "去发声页")),
        h("div", { className: "qbw-hear-subhead" }, "旧兼容与边界"),
        ...(legacyNotes.length
          ? legacyNotes.map((line, index) => h("div", { className: "qbw-hear-note", key: `legacy-${index}` }, line))
          : [h("div", { className: "qbw-hear-note", key: "legacy-missing" }, "旧入口保持兼容（旧听写 / 旧深度听懂 / 旧边车状态）；本次没读到听音新栈的兼容说明。")]),
        h("div", { className: "qbw-hear-note" }, "旧根与旧缓存只读保留：不删除、不迁移、不自动启动旧边车；本地听写不出网，云端未核价/未启用时零请求。"),
        h("div", { className: "qbw-hear-note" }, "旧听音/标签/识曲/深度听懂的设置与角色入口仍按原有约定可用；页面这里只展示状态与说明，不直接执行命令。"));

      return h("div", { className: "qbw-page qbw-v3-capability-page qbw-music-page qbw-hear-page", "data-capability": "music", "data-hear-page": "1" },
        heroNode,
        h("div", { className: "qbw-hear-grid", "data-hear-grid": "models" }, ...hearCards.map((card) => h(StatusCard, { key: card.key, title: card.title, value: card.value, sub: card.sub, tone: card.tone }))),
        gpuNode,
        settingsCard,
        advancedSettingsFold,
        resultsGrid,
        legacyFold);
    }

    /** 兼容 17-app.__pages 的旧导出名；实现只有上面这一份。 */
    function MusicTab(props) {
      return h(MusicCapabilityTab, props);
    }
