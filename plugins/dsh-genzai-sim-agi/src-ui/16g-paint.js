/* ============================================================================
 * 16g-paint —— 「画画」页（P43-R8）：只看状态/作品/队列/设置，不在这里生成。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * 结构：四状态卡 → 左 2/3 工作流 + 作品墙（筛选/搜索/分页/详情/对比/收藏/回收站）
 *       → 右 1/3 队列/参考图库/存储 → 底部设置（折叠）。
 * 页面没有「试画/重跑/换风格」入口；要自己创作直接开无界工作台。
 * ========================================================================== */
    const PAINT_KIND_LABELS = {
      image: "文生图", text2img: "文生图", edit: "改图", inpaint: "局部重绘",
      outpaint: "扩图", remove: "元素移除", angle: "转角度", upscale: "放大",
      video: "视频", music: "音乐", reference: "参考图",
    };
    const PAINT_MEDIA_LABELS = { image: "图片", video: "视频", music: "音乐" };
    const PAINT_MEDIA_ORDER = ["image", "video", "music"];

    function paintIsDefaultWallQuery(query) {
      const q = query || {};
      return !q.mediaType && !q.model && !q.character && !q.characterId && q.unassigned !== true && !q.search && !q.favoriteOnly && !q.dateFrom && !q.dateTo
        && (Number(q.page) || 1) === 1;
    }
    function paintIsDefaultRefQuery(query) {
      const q = query || {};
      return !q.source && !q.character && !q.search && (Number(q.page) || 1) === 1;
    }
    function paintQueryString(params) {
      const parts = [];
      for (const [key, value] of Object.entries(params || {})) {
        if (value === undefined || value === null || value === "") continue;
        parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
      }
      return parts.length ? `?${parts.join("&")}` : "";
    }

    // ── P80-S8：视频引擎（auto / ComfyUI / Tela H3）──────────────────────────
    // 只读页面：选择写 subsystems.paint.videoEngine（和「画画设置」同一份配置、同一个保存接口）；
    // Tela 的健康/原因直接读 GET /paint 已有的 capabilities.lanes（paintCenter 聚合 /capabilities/status），
    // 页面不新开后端、不探活、不启动 Tela/ComfyUI。
    const PAINT_VIDEO_ENGINES = [
      { id: "auto", label: "自动", short: "空闲本地引擎优先" },
      { id: "comfyui", label: "ComfyUI", short: "2–5 秒短片" },
      { id: "tela", label: "Tela H3", short: "本地免费，可带声音" },
    ];
    const PAINT_ENGINE_LABELS = { comfyui: "ComfyUI", tela: "Tela", dsh: "DSH H3" };
    function paintVideoEngineId(value) {
      const raw = String(value ?? "").trim().toLowerCase();
      return PAINT_VIDEO_ENGINES.some((row) => row.id === raw) ? raw : "auto";
    }
    function paintVideoEngineLabel(value) {
      const hit = PAINT_VIDEO_ENGINES.find((row) => row.id === paintVideoEngineId(value));
      return hit ? hit.label : "自动";
    }
    /** 这台成片/任务是哪个引擎出的：优先 engine 字段；Tela 成片的模型名是 tela-h3-*。 */
    function paintEngineTagOf(item) {
      const raw = String(item?.engine || item?.params?.engine || "").trim().toLowerCase();
      if (raw === "tela" || raw === "comfyui") return raw;
      if (raw === "dsh" || raw === "h3" || raw === "minimax") return "dsh";
      const model = String(item?.model || "").trim().toLowerCase();
      if (model.startsWith("tela")) return "tela";
      if (model.includes("minimax") || model.includes("hailuo")) return "dsh";
      return "";
    }
    function paintEngineLabel(tag) {
      return PAINT_ENGINE_LABELS[String(tag || "")] || "";
    }
    /** 错误原因要能上页面：抹掉绝对路径/Bearer/sk- 这类东西，再截断。 */
    function paintSafeText(text, max = 80) {
      let out = String(text ?? "")
        .replace(/[A-Za-z]:\\[^\s"'，；、）)]+/g, "<本机路径>")
        .replace(/\/(?:Users|home)\/[^\s"'，；、）)]+/g, "<本机路径>")
        .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***")
        .replace(/\bsk-[A-Za-z0-9._-]+/g, "sk-***")
        .replace(/\s+/g, " ")
        .trim();
      const limit = Math.max(8, Number(max) || 80);
      if (out.length > limit) out = `${out.slice(0, limit - 1)}…`;
      return out;
    }
    /** Tela 健康三态 + 原因（只读；未装配/没读到也要说人话）。 */
    function paintTelaStatus(data) {
      const lanes = Array.isArray(data?.capabilities?.lanes) ? data.capabilities.lanes : [];
      let adapter = null;
      for (const lane of lanes) {
        for (const row of (Array.isArray(lane?.adapters) ? lane.adapters : [])) {
          if (String(row?.id || "") === "local.tela.h3") adapter = row;
        }
      }
      const models = adapter && Array.isArray(adapter.models) ? adapter.models.join(" / ") : "";
      if (adapter) {
        const state = String(adapter.health?.state || "unconfigured");
        const reasons = Array.isArray(adapter.health?.reasons) ? adapter.health.reasons : [];
        const reason = paintSafeText(reasons.map((row) => (row && (row.hint || row.code)) || "").filter(Boolean).join("；"), 80);
        if (state === "ready") return { level: "ready", label: "已就绪", tone: "ok", reason: "", models };
        if (state === "unconfigured") {
          return { level: "unconfigured", label: "未配置", tone: "", reason: reason || "本机没找到 Tela 程序或权重；不自动下载", models };
        }
        return { level: "unavailable", label: "不可达", tone: "warn", reason: reason || "Tela 自检没通过；不自动启动", models };
      }
      if (data?.telaAssembled === false) {
        return { level: "not-assembled", label: "未装配", tone: "", reason: "宿主还没接上 Tela 引擎；重启 DSH 后再看", models: "" };
      }
      return { level: "unknown", label: "未读取", tone: "", reason: "这一轮没拿到 Tela 状态；点「刷新」再看一次", models: "" };
    }

    // P59-R14：「看谁的作品」筛选（默认自己；可选未归属/全部/某个角色）。
    // 只认 characterId，不按名字硬塞；旧作品没有 characterId 就落在「未归属」。
    function PaintOwnerFilter({ value = "", unassigned = false, currentName = "", options = [], onChange = null }) {
      const selected = unassigned ? "__unassigned__" : (value || "");
      const emit = (next) => { try { onChange?.(next); } catch {} };
      return h("select", {
        className: "qbw-select",
        "data-testid": "paint-owner-filter",
        title: "看谁的作品",
        value: selected,
        onChange: (e) => {
          const v = e.target.value;
          if (v === "__unassigned__") emit({ characterId: "", unassigned: true });
          else if (v === "__all__") emit({ characterId: "*", unassigned: false });
          else emit({ characterId: v, unassigned: false });
        },
      },
        h("option", { value: "" }, currentName ? `看自己（${currentName}）` : "看自己"),
        h("option", { value: "__unassigned__" }, "未归属"),
        h("option", { value: "__all__" }, "全部角色"),
        (Array.isArray(options) ? options : []).map((row) => h("option", {
          key: row.value, value: row.value,
        }, `${row.name || row.value}（${row.count}）`)));
    }

    function PaintTab({ busy, toast }) {
      const [data, setData] = useState(null);
      const [draft, setDraft] = useState(null);
      const [err, setErr] = useState("");
      const [loading, setLoading] = useState(true);
      const [saving, setSaving] = useState(false);
      const [starting, setStarting] = useState(false);
      const [uploading, setUploading] = useState(false);
      const [cancelling, setCancelling] = useState("");
      const [engineSaving, setEngineSaving] = useState("");
      const [dirty, setDirty] = useState(false);
      const [workflowOpen, setWorkflowOpen] = useState(false);
      const [lastUpload, setLastUpload] = useState(null);
      const [wall, setWall] = useState(null);
      const [wallLoading, setWallLoading] = useState(false);
      const [wallSearch, setWallSearch] = useState("");
      const [wallQuery, setWallQuery] = useState({ page: 1, mediaType: "", model: "", character: "", characterId: "", unassigned: false, search: "", favoriteOnly: false, dateFrom: "", dateTo: "", sort: "newest" });
      const [refPage, setRefPage] = useState(null);
      const [refLoading, setRefLoading] = useState(false);
      const [refSearch, setRefSearch] = useState("");
      const [refQuery, setRefQuery] = useState({ page: 1, source: "", character: "", search: "" });
      const [trash, setTrash] = useState([]);
      const [trashOpen, setTrashOpen] = useState(false);
      const [detail, setDetail] = useState(null);
      const [refDetail, setRefDetail] = useState(null);
      const [pendingTrash, setPendingTrash] = useState(null);
      const [compare, setCompare] = useState([]);
      const [compareOpen, setCompareOpen] = useState(false);
      const [favoriteBusy, setFavoriteBusy] = useState("");
      const dirtyRef = useRef(false);
      const fileRef = useRef(null);
      const wallQueryRef = useRef(wallQuery);
      const refQueryRef = useRef(refQuery);

      const notify = (text) => { try { toast?.(text); } catch {} };
      const markDirty = () => { dirtyRef.current = true; setDirty(true); };
      const load = useCallback(async (silent = false, force = false) => {
        if (!silent) setLoading(true);
        try {
          // P80-S8：Tela 状态卡点「刷新」时带 force=1，让 paint.status 跳过 30 秒缓存。
          const r = await api(force ? "/paint?force=1" : "/paint");
          setData(r);
          if (!dirtyRef.current) setDraft(r.config ?? null);
          if (paintIsDefaultWallQuery(wallQueryRef.current)) setWall(r.library ?? null);
          if (paintIsDefaultRefQuery(refQueryRef.current)) setRefPage(r.referencesPage ?? null);
          setTrash(Array.isArray(r.trash) ? r.trash : []);
          setErr("");
          return true;
        } catch (e) {
          setErr(e.message || "读不到画画状态");
          return false;
        } finally {
          if (!silent) setLoading(false);
        }
      }, []);
      useEffect(() => { void load(); }, [load]);
      const queueBusy = Boolean(data?.queue?.running || Number(data?.queue?.pending) > 0);
      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document === "undefined" || !document.hidden) void load(true);
        }, queueBusy ? 3000 : 15000);
        return () => clearInterval(timer);
      }, [load, queueBusy]);

      const fetchWall = useCallback(async (patch = {}) => {
        const next = { ...wallQueryRef.current, ...patch };
        wallQueryRef.current = next;
        setWallQuery(next);
        setWallLoading(true);
        try {
          const r = await api("/paint", { method: "POST", body: { action: "library", ...next } });
          if (r?.ok === false) throw new Error(r.error || "读不到作品库");
          setWall(r.library ?? null);
          if (r.storage) setData((prev) => ({ ...(prev ?? {}), storage: r.storage }));
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setWallLoading(false);
        }
      }, []);
      const fetchRefs = useCallback(async (patch = {}) => {
        const next = { ...refQueryRef.current, ...patch };
        refQueryRef.current = next;
        setRefQuery(next);
        setRefLoading(true);
        try {
          const r = await api(`/paint${paintQueryString({
            refPage: next.page, refSource: next.source, refCharacter: next.character, refSearch: next.search, refPageSize: 6,
          })}`);
          if (r?.ok === false) throw new Error(r.error || "读不到参考图库");
          setRefPage(r.referencesPage ?? null);
          if (Array.isArray(r.trash)) setTrash(r.trash);
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setRefLoading(false);
        }
      }, []);

      useEffect(() => {
        const timer = setTimeout(() => {
          if (wallSearch === (wallQueryRef.current.search || "")) return;
          void fetchWall({ search: wallSearch, page: 1 });
        }, 400);
        return () => clearTimeout(timer);
      }, [wallSearch, fetchWall]);
      useEffect(() => {
        const timer = setTimeout(() => {
          if (refSearch === (refQueryRef.current.search || "")) return;
          void fetchRefs({ search: refSearch, page: 1 });
        }, 400);
        return () => clearTimeout(timer);
      }, [refSearch, fetchRefs]);

      const edit = (key, value) => {
        setDraft((prev) => ({ ...(prev ?? {}), [key]: value }));
        markDirty();
      };
      const editModel = (kind, value) => {
        setDraft((prev) => ({ ...(prev ?? {}), defaultModels: { ...(prev?.defaultModels ?? {}), [kind]: value } }));
        markDirty();
      };

      const service = data?.service ?? {};
      const gateway = service.gateway ?? {};
      const comfy = service.comfy ?? {};
      const workflows = Array.isArray(service.workflows?.items) ? service.workflows.items : [];
      const usage = data?.usage ?? { total: { jobs: 0, ok: 0, failed: 0, ms: 0 }, byMedia: {} };
      const queue = data?.queue ?? { running: null, pending: 0, pendingItems: [], maxQueue: 3 };
      const references = refPage?.items ?? (Array.isArray(data?.references) ? data.references : []);
      const referenceTotal = Number(refPage?.total ?? references.length) || 0;
      const storage = data?.storage ?? null;
      const fmtTime = (iso) => {
        if (!iso) return "—";
        try { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); } catch { return String(iso); }
      };
      const fmtMs = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)}s`;
      const fmtSize = (n) => {
        const v = Math.max(0, Number(n || 0));
        if (!v) return "0 B";
        if (v < 1024) return `${v} B`;
        if (v < 1024 * 1024) return `${Math.round(v / 1024)} KB`;
        if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
        return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`;
      };
      const fmtElapsed = (startedAt) => {
        const started = Number(startedAt) || 0;
        const ms = started > 0 ? Math.max(0, Date.now() - started) : 0;
        const s = Math.floor(ms / 1000);
        if (s < 60) return `${s}s`;
        return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
      };
      const fmtDuration = (sec) => {
        const s = Math.max(0, Math.round(Number(sec) || 0));
        if (!s) return "";
        return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
      };
      const mediaLabel = (media) => PAINT_MEDIA_LABELS[media] || media || "任务";
      const kindLabel = (kind) => PAINT_KIND_LABELS[kind] || kind || "任务";
      const modelOptions = (kind) => {
        const want = kind === "edit" ? ["edit"] : kind === "upscale" ? ["upscale"] : ["t2i", "edit"];
        return workflows.filter((item) => {
          if (!item || item.available === false) return false;
          if (kind === "upscale") return item.category === "upscale";
          if (item.category === "upscale") return false;
          const variants = Array.isArray(item.variants) ? item.variants : [];
          return !variants.length || variants.some((v) => want.includes(v));
        });
      };
      const mediaOf = (item) => {
        if (item?.mediaType) return item.mediaType;
        if (item?.category === "upscale") return "image";
        const type = String(item?.type || "image");
        return type === "video" ? "video" : type === "audio" ? "music" : "image";
      };

      const workflowGroups = PAINT_MEDIA_ORDER.map((media) => {
        const items = media === "music"
          ? [{ id: "yue2-song", label: "YuE2 音乐", available: data?.config?.musicEnabled !== false, type: "audio", variants: [], builtin: true }]
          : workflows.filter((item) => mediaOf(item) === media && (media !== "image" || item.category !== "upscale"));
        return {
          media, label: PAINT_MEDIA_LABELS[media], items,
          available: items.filter((item) => item.available !== false).length,
        };
      });
      const workflowTotal = workflowGroups.reduce((sum, group) => sum + group.items.length, 0);
      const workflowReady = workflowGroups.reduce((sum, group) => sum + group.available, 0);

      const running = queue?.running || null;
      const pendingItems = Array.isArray(queue?.pendingItems) ? queue.pendingItems : [];
      const pendingCount = pendingItems.length || Number(queue?.pending) || 0;
      const usageByMedia = usage?.byMedia ?? {};
      const usageV2 = usage?.version === 2 || Boolean(usage?.byMedia);
      const usageValue = usageV2
        ? `${usageByMedia?.image?.ok || 0} 图 · ${usageByMedia?.video?.ok || 0} 视频 · ${usageByMedia?.music?.ok || 0} 音乐`
        : `共 ${usage.total.ok || 0} 张`;

      const wallFacets = wall?.facets ?? {};
      const wallItems = Array.isArray(wall?.items) ? wall.items : [];
      const wallTotal = Number(wall?.total) || 0;
      const wallPage = Number(wall?.page) || 1;
      const wallPages = Number(wall?.pages) || 1;
      const refFacets = refPage?.facets ?? {};
      const refItems = Array.isArray(references) ? references : [];
      const refPager = { page: Number(refPage?.page) || 1, pages: Number(refPage?.pages) || 1 };
      const trashCount = Array.isArray(trash) ? trash.length : 0;

      const save = async () => {
        setSaving(true);
        try {
          const r = await api("/paint", { method: "POST", body: { action: "settings", settings: draft ?? {}, baseStamp: data?.stamps } });
          if (r?.ok === false) throw new Error(r.error || "保存失败");
          dirtyRef.current = false;
          setDirty(false);
          setData((prev) => ({ ...(prev ?? {}), config: r.config ?? draft }));
          notify("✓ 画画设置已保存");
          await load(true);
        } catch (e) {
          if (e.code === "CONFIG_STALE") {
            notify("✗ 配置已被别处修改；展开下方「画画设置」，点「重新读取」载入最新配置（本地草稿会被丢弃）");
          } else notify(`✗ ${e.message}`);
        } finally {
          setSaving(false);
        }
      };

      /**
       * P80-S8：切换视频引擎 → 立刻走既有配置保存（action:"settings"）只落 subsystems.paint.videoEngine。
       * 只提交「服务端当前配置 + 新引擎」，不会顺手把页面上别的未保存草稿一起写盘。
       */
      const applyVideoEngine = async (next) => {
        const value = paintVideoEngineId(next);
        const saved = paintVideoEngineId(data?.config?.videoEngine ?? data?.videoEngine);
        if (value === saved || engineSaving) return;
        setEngineSaving(value);
        setDraft((prev) => ({ ...(prev ?? {}), videoEngine: value }));
        try {
          const payload = { ...(data?.config ?? {}), videoEngine: value };
          const r = await api("/paint", { method: "POST", body: { action: "settings", settings: payload, baseStamp: data?.stamps } });
          if (r?.ok === false) throw new Error(r.error || "保存失败");
          setData((prev) => ({ ...(prev ?? {}), config: r.config ?? payload, stamps: r.stamps ?? prev?.stamps }));
          notify(`✓ 视频引擎：${paintVideoEngineLabel(value)}`);
        } catch (e) {
          // 失败不静默改回；页面仍显示服务端已保存的那个引擎。
          setDraft((prev) => ({ ...(prev ?? {}), videoEngine: saved }));
          if (e.code === "CONFIG_STALE") notify("✗ 配置已被别处修改；先点「重新读取」再切引擎");
          else notify(`✗ ${e.message}`);
        } finally {
          setEngineSaving("");
        }
      };

      /**
       * P64-R9：「重新读取」真的存在（CONFIG_STALE 的报错指向它，不是一句空话）。
       * 有未保存改动时先确认——重新读取会丢弃本地草稿；确认后 load() 会把草稿换成服务端最新配置。
       */
      const reread = async () => {
        if (saving) return;
        if (dirtyRef.current && !(await askConfirm({
          title: "重新读取最新配置？",
          message: "还没保存的改动会被丢弃；服务端当前的配置会填回表单。",
          confirmText: "重新读取",
          danger: true,
        }))) return;
        dirtyRef.current = false;
        setDirty(false);
        const ok = await load(true);
        notify(ok ? "✓ 已重新读取最新配置" : "✗ 读不到画画配置；稍后再点一次");
      };

      const startService = async () => {
        setStarting(true);
        try {
          const r = await api("/paint", { method: "POST", body: { action: "start-service" } });
          if (r?.ok === false) throw new Error(r.error || "启动失败");
          notify("✓ 已请求启动工作台；ComfyUI 就绪后状态会变");
          await load(true);
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setStarting(false);
        }
      };

      const cancelQueue = async (id) => {
        setCancelling(String(id || ""));
        try {
          const r = await api("/paint", { method: "POST", body: { action: "cancel-queue", id } });
          if (r?.ok === false) throw new Error(r.error || "操作失败");
          notify(r.mode === "abandon" ? "✓ 已标「放弃」；跑完仍会落盘" : "✓ 已取消排队");
          await load(true);
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setCancelling("");
        }
      };

      const toggleFavorite = async (item) => {
        if (!item?.id) return;
        setFavoriteBusy(item.id);
        try {
          const r = await api("/paint", { method: "POST", body: { action: "favorite", id: item.id, favorite: !item.favorite } });
          if (r?.ok === false) throw new Error(r.error || "收藏失败");
          const value = !item.favorite;
          setDetail((prev) => (prev && prev.id === item.id ? { ...prev, favorite: value } : prev));
          setWall((prev) => (prev ? { ...prev, items: prev.items.map((row) => (row.id === item.id ? { ...row, favorite: value } : row)) } : prev));
          notify(value ? "✓ 已收藏" : "✓ 已取消收藏");
          if (wallQueryRef.current.favoriteOnly) void fetchWall({ page: 1 });
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setFavoriteBusy("");
        }
      };

      const askTrash = (kind, item) => setPendingTrash({ kind, item });
      const doTrash = async () => {
        if (!pendingTrash?.item?.id) return;
        const { kind, item } = pendingTrash;
        try {
          const action = kind === "ref" ? "reference-trash" : "trash";
          const r = await api("/paint", { method: "POST", body: { action, id: item.id } });
          if (r?.ok === false) throw new Error(r.error || "移入回收站失败");
          setPendingTrash(null);
          setDetail(null);
          setRefDetail(null);
          notify("✓ 已移入回收站，可恢复");
          await load(true);
          await fetchWall({ page: wallQueryRef.current.page });
          await fetchRefs({ page: refQueryRef.current.page });
        } catch (e) {
          notify(`✗ ${e.message}`);
        }
      };
      const restoreTrash = async (trashId) => {
        try {
          const r = await api("/paint", { method: "POST", body: { action: "restore", trashId } });
          if (r?.ok === false) throw new Error(r.error || "恢复失败");
          notify(r.renamed ? "✓ 已恢复（原位置被占，文件名加了 -2）" : "✓ 已恢复");
          await load(true);
          await fetchWall({ page: wallQueryRef.current.page });
          await fetchRefs({ page: refQueryRef.current.page });
        } catch (e) {
          notify(`✗ ${e.message}`);
        }
      };

      const toggleCompare = (item) => {
        if (!item || item.mediaType !== "image") return;
        setCompare((prev) => {
          if (prev.some((row) => row.id === item.id)) return prev.filter((row) => row.id !== item.id);
          if (prev.length >= 2) return [prev[1], item];
          return [...prev, item];
        });
      };

      const pickFile = () => { try { fileRef.current?.click(); } catch {} };
      const uploadFile = async (file) => {
        if (!file) return;
        if (!/^image\/(png|jpeg|webp)$/i.test(String(file.type || ""))) {
          notify("✗ 只支持 PNG / JPEG / WebP");
          return;
        }
        if (file.size > 8 * 1024 * 1024) { notify("✗ 图片超过 8MB，先压一下"); return; }
        setUploading(true);
        try {
          const buffer = await file.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          let binary = "";
          const step = 0x8000;
          for (let i = 0; i < bytes.length; i += step) {
            binary += String.fromCharCode(...bytes.subarray(i, i + step));
          }
          const base64 = btoa(binary);
          const r = await api("/paint", {
            method: "POST",
            body: { action: "upload", filename: file.name || "upload.png", data: base64, caption: "页面参考图" },
          });
          if (r?.ok === false) throw new Error(r.error || "上传失败");
          setLastUpload(r);
          notify(`✓ 参考图已存到收件箱（${r.source || "页面"}）`);
          await load(true);
          await fetchRefs({ page: 1 });
        } catch (e) {
          notify(`✗ ${e.message}`);
        } finally {
          setUploading(false);
          if (fileRef.current) fileRef.current.value = "";
        }
      };

      if (!data && loading) return h("div", { className: "qbw-page" }, h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "正在读画画状态…")));
      if (err && !data) {
        return h("div", { className: "qbw-page" },
          h("div", { className: "qbw-card" },
            h(ErrorBar, {
              message: err,
        hint: "可能原因：本机画画服务没启动，或状态暂时没响应。先点「重试」；仍失败就展开下方「画画设置」，核对本机服务地址与端口。",
              onRetry: () => { if (!loading) load(); },
              retryText: loading ? "读取中…" : "重试",
            })));
      }

      const selectedImage = draft?.defaultModels?.image || "";
      const selectedEdit = draft?.defaultModels?.edit || "";
      const selectedUpscale = draft?.defaultModels?.upscale || "";
      const modelSelect = (kind, value) => {
        const options = modelOptions(kind);
        const missing = value && !options.some((item) => item.id === value);
        return h("select", {
          className: "qbw-select", value: value || "",
          onChange: (e) => editModel(kind, e.target.value),
        },
          h("option", { value: "" }, "按默认选"),
          ...options.map((item) => h("option", { key: item.id, value: item.id }, `${item.id}${item.category === "upscale" ? "（放大）" : ""}`)),
          ...(missing ? [h("option", { key: value, value }, `${value}（当前不可用）`)] : []));
      };

      const workflowBody = workflowOpen
        ? h("div", { className: "qbw-workflow-body" },
          h("div", { className: "qbw-hint", style: { margin: "0 0 var(--qbw-space-2)" } },
            `共 ${workflowReady}/${workflowTotal} 可用；主循环派单时会按这里的可用性跳备选。`),
          workflowGroups.map((group) => {
            const groupBody = group.items.length === 0
              ? h(EmptyState, { title: `没有${group.label}工作流` },
                group.media === "music" ? "音乐走服务内置的 YuE2。" : "到无界工作台资源中心装模型/节点，或先启动工作台。")
              : h("div", { className: "qbw-list" }, group.items.map((item) => {
                const variantText = item.builtin
                  ? "服务内置 · 出 flac"
                  : [
                    item.category === "upscale" ? "放大" : (item.variants || []).length ? (item.variants || []).join(" / ") : "文生图",
                    item.type,
                  ].filter(Boolean).join(" · ");
                const statusText = item.available !== false
                  ? "可用"
                  : (Array.isArray(item.problems) && item.problems.length ? item.problems[0] : "不可用");
                return h("div", { className: "qbw-item", key: item.id, style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
                  h("div", { style: { minWidth: 0, flex: "1 1 180px" } },
                    h("div", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" } }, item.id),
                    h("div", { className: "qbw-hint" }, variantText)),
                  h("span", { className: "qbw-badge " + (item.available !== false ? "ok" : "warn") }, statusText));
              }));
            return h("div", { className: "qbw-paint-wf-group", key: group.media },
              h("div", { className: "qbw-label" }, `${group.label}（${group.available}/${group.items.length}）`),
              groupBody);
          }))
        : null;

      const wallFilterBar = h("div", { className: "qbw-paint-filters" },
        h("input", {
          className: "qbw-input qbw-paint-search", value: wallSearch, placeholder: "搜索提示词 / 文件名",
          onChange: (e) => setWallSearch(e.target.value),
        }),
        h("select", { className: "qbw-select", value: wallQuery.mediaType, onChange: (e) => fetchWall({ mediaType: e.target.value, page: 1 }) },
          h("option", { value: "" }, "全部类型"),
          h("option", { value: "image" }, "图片"),
          h("option", { value: "video" }, "视频"),
          h("option", { value: "music" }, "音乐")),
        h("select", { className: "qbw-select", value: wallQuery.model, onChange: (e) => fetchWall({ model: e.target.value, page: 1 }) },
          h("option", { value: "" }, "全部模型"),
          ...(Array.isArray(wallFacets.models) ? wallFacets.models : []).map((row) => h("option", { key: row.value, value: row.value }, `${row.value}（${row.count}）`))),
        h(PaintOwnerFilter, {
          value: wallQuery.characterId || "",
          unassigned: wallQuery.unassigned === true,
          currentName: String(data?.currentCharacter?.name || ""),
          options: Array.isArray(wallFacets.characterIds) ? wallFacets.characterIds : [],
          onChange: (patch) => { void fetchWall({ ...patch, page: 1 }); },
        }),
        h("input", { className: "qbw-input qbw-paint-date", type: "date", value: wallQuery.dateFrom, title: "开始日期", onChange: (e) => fetchWall({ dateFrom: e.target.value, page: 1 }) }),
        h("input", { className: "qbw-input qbw-paint-date", type: "date", value: wallQuery.dateTo, title: "结束日期", onChange: (e) => fetchWall({ dateTo: e.target.value, page: 1 }) }),
        h("label", { className: "qbw-hint qbw-paint-check" },
          h("input", { type: "checkbox", checked: wallQuery.favoriteOnly === true, onChange: (e) => fetchWall({ favoriteOnly: e.target.checked, page: 1 }) }),
          "只看收藏"),
        h("button", {
          type: "button", className: "qbw-btn qbw-btn2",
          onClick: () => { setWallSearch(""); void fetchWall({ mediaType: "", model: "", character: "", characterId: "", unassigned: false, search: "", favoriteOnly: false, dateFrom: "", dateTo: "", page: 1 }); },
        }, "清空筛选"));

      const wallGrid = wallLoading && !wallItems.length
        ? h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0" } }, "正在读作品库…")
        : wallItems.length === 0
          ? h(EmptyState, { title: "还没有成片" }, "主循环派单出图后，作品会自动进这里；也可以先看右边的参考图。")
          : h("div", { className: "qbw-paint-wall-grid" }, wallItems.map((item) => h("div", {
            className: "qbw-paint-card", key: item.id,
          },
            h("button", {
              type: "button", className: "qbw-paint-open", title: "看详情", onClick: () => setDetail(item),
            },
              h("img", {
                className: "qbw-paint-thumb", src: item.thumbUrl || item.mediaUrl || "", alt: item.name || "成片", loading: "lazy",
                onError: (e) => { try { e.currentTarget.style.display = "none"; } catch {} },
              }),
              h("span", { className: "qbw-paint-type" }, mediaLabel(item.mediaType)),
              h("span", { className: "qbw-paint-name" }, item.name || "未命名作品")),
            h("button", {
              type: "button", className: "qbw-paint-fav" + (item.favorite ? " on" : ""), title: item.favorite ? "取消收藏" : "收藏",
              "aria-label": item.favorite ? "取消收藏" : "收藏",
              onClick: (e) => { e.stopPropagation(); void toggleFavorite(item); },
              disabled: favoriteBusy === item.id,
            }, item.favorite ? "★" : "☆"),
            item.mediaType === "image"
              ? h("button", {
                type: "button", className: "qbw-paint-compare-btn" + (compare.some((row) => row.id === item.id) ? " on" : ""),
                onClick: (e) => { e.stopPropagation(); toggleCompare(item); },
              }, compare.some((row) => row.id === item.id) ? "已选对比" : "对比")
              : null,
            // P80-S8：引擎徽标放在卡底一行（卡头右上被收藏键占用，别叠上去）。
            h("div", { className: "qbw-paint-card-foot" },
              paintEngineTagOf(item)
                ? h("span", { className: "qbw-badge qbw-paint-engine", "data-wall-engine": paintEngineTagOf(item), title: `引擎：${paintEngineLabel(paintEngineTagOf(item))}` }, paintEngineLabel(paintEngineTagOf(item)))
                : null,
              h("div", { className: "qbw-hint qbw-paint-card-meta" },
                [item.width && item.height ? `${item.width}×${item.height}` : "", fmtDuration(item.durationSec), fmtSize(item.bytes)].filter(Boolean).join(" · "))))));

      const wallPager = wall ? h("div", { className: "qbw-paint-pager" },
        h(Btn, { kind: "qbw-btn2", disabled: wallPage <= 1 || wallLoading, onClick: () => fetchWall({ page: wallPage - 1 }) }, "上一页"),
        h("span", { className: "qbw-hint" }, `第 ${wallPage}/${wallPages} 页 · 共 ${wallTotal} 个`),
        h(Btn, { kind: "qbw-btn2", disabled: wallPage >= wallPages || wallLoading, onClick: () => fetchWall({ page: wallPage + 1 }) }, "下一页"),
        h("span", { className: "qbw-hint" }, `每页 ${wall.pageSize || 40}`)) : null;

      const refFilterBar = h("div", { className: "qbw-paint-ref-filters" },
        h("input", {
          className: "qbw-input", value: refSearch, placeholder: "搜参考图",
          onChange: (e) => setRefSearch(e.target.value),
        }),
        h("select", { className: "qbw-select", value: refQuery.source, onChange: (e) => fetchRefs({ source: e.target.value, page: 1 }) },
          h("option", { value: "" }, "全部来源"),
          ...(Array.isArray(refFacets.sources) ? refFacets.sources : []).map((row) => h("option", { key: row.value, value: row.value }, `${row.value}（${row.count}）`))),
        h("select", { className: "qbw-select", value: refQuery.character, onChange: (e) => fetchRefs({ character: e.target.value, page: 1 }) },
          h("option", { value: "" }, "全部角色"),
          ...(Array.isArray(refFacets.characters) ? refFacets.characters : []).map((row) => h("option", { key: row.value, value: row.value }, `${row.value}（${row.count}）`))));

      const refGrid = refLoading && !refItems.length
        ? h("div", { className: "qbw-hint" }, "正在读参考图…")
        : refItems.length === 0
          ? h(EmptyState, { title: "还没有参考图" }, "让主人 QQ 私聊发图说「存 / 参考 / 画这个」，或点上面上传。")
          : h("div", { className: "qbw-paint-ref-grid" }, refItems.map((item) => h("button", {
            type: "button", className: "qbw-paint-ref-card", key: item.id || item.path, title: item.name || "参考图",
            onClick: () => setRefDetail(item),
          },
            h("img", {
              className: "qbw-paint-thumb", src: item.thumbUrl || item.mediaUrl || "", alt: item.name || "参考图", loading: "lazy",
              onError: (e) => { try { e.currentTarget.style.display = "none"; } catch {} },
            }),
            h("span", { className: "qbw-paint-ref-name" }, item.name || "未命名参考图"),
            h("span", { className: "qbw-hint" }, item.source || "参考图"))));

      const refPagerView = refPage ? h("div", { className: "qbw-paint-pager" },
        h(Btn, { kind: "qbw-btn2", disabled: refPager.page <= 1 || refLoading, onClick: () => fetchRefs({ page: refPager.page - 1 }) }, "上一页"),
        h("span", { className: "qbw-hint" }, `${refPager.page}/${refPager.pages} · 共 ${referenceTotal}`),
        h(Btn, { kind: "qbw-btn2", disabled: refPager.page >= refPager.pages || refLoading, onClick: () => fetchRefs({ page: refPager.page + 1 }) }, "下一页")) : null;

      const detailMedia = detail
        ? detail.mediaType === "video"
          ? h("video", { className: "qbw-paint-detail-media", src: detail.mediaUrl || "", controls: true, preload: "metadata" })
          : detail.mediaType === "music"
            ? h("audio", { className: "qbw-paint-detail-audio", src: detail.mediaUrl || "", controls: true, preload: "metadata" })
            : h("img", { className: "qbw-paint-detail-media", src: detail.mediaUrl || "", alt: detail.name || "成片" })
        : null;

      const detailMeta = detail ? [
        ["类型", `${mediaLabel(detail.mediaType)} · ${kindLabel(detail.kind)}`],
        ["模型", detail.model || "—"],
        ["引擎", paintEngineLabel(paintEngineTagOf(detail)) || "—"],
        ["角色", detail.characterId ? (detail.character || detail.characterName || detail.characterId) : "未归属"],
        ["时间", fmtTime(detail.at)],
        ["大小", fmtSize(detail.bytes)],
        ["尺寸", detail.width && detail.height ? `${detail.width}×${detail.height}` : "—"],
        ["时长", detail.durationSec ? fmtDuration(detail.durationSec) : "—"],
        ["种子", detail.seed ? String(detail.seed) : "—"],
        ["来源命令", detail.commandId || "—"],
        ["父任务", detail.parentJobId || "—"],
      ] : [];

      // P45-R8 五面同构：画画面的“我在做什么 / 我需要什么 / 最近事件”，只读已有数据。
      const paintDoing = [
        running
          ? {
            key: "running", tag: "当前", tone: "ok",
            title: `${mediaLabel(running.mediaType)} · ${kindLabel(running.kind)}`,
            detail: `已用时 ${fmtElapsed(running.startedAt)}${running.abandoned ? " · 已标放弃" : ""}${running.progress != null ? ` · ${Math.round(Number(running.progress) * 100)}%` : ""}`,
          }
          : { key: "idle", tag: "空闲", title: "现在没有在跑的任务", detail: "只按主循环派单执行；不派单时不占用显存，也不花额度" },
        {
          key: "queue", tag: "队列",
          title: `排队 ${pendingCount} 个 · 上限 ${queue.maxQueue ?? 3}`,
          detail: "一次只跑 1 个；排队中可取消，运行中只能放弃",
          tone: pendingCount ? "warn" : "",
        },
      ];
      const paintNeeds = [];
      if (!gateway.ok) paintNeeds.push({ key: "gateway", tag: "本机", title: "本机画画服务未连接", detail: gateway.error || "先启动本机画画服务；DSH 生图和云端备选不受影响", tone: normalizeStatusTone("unknown") });
      if (!comfy.ok) paintNeeds.push({ key: "comfy", tag: "引擎", title: "本机画画引擎未连接", detail: comfy.error || "本机引擎没有响应；先检查它是否已启动", tone: normalizeStatusTone("unknown") });
      if (Number(usage.total.failed) > 0) paintNeeds.push({ key: "failed", tag: "失败", title: `今日失败 ${usage.total.failed} 个`, detail: "去任务/作品区看失败原因，别重跑覆盖", tone: "warn" });
      if (pendingCount > 0) paintNeeds.push({ key: "queue", tag: "排队", title: `${pendingCount} 个任务在排队`, detail: "可在右侧「当前任务与排队」取消", tone: "warn" });
      const paintEvents = wallItems.slice(0, 3).map((item, index) => ({
        key: item.id || `wall-${index}`,
        time: (() => {
          const value = item.at || item.createdAt;
          if (!value) return "—";
          try { return new Date(value).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" }); } catch { return fmtTime(value); }
        })(),
        what: `${mediaLabel(item.mediaType)} · ${item.name || item.kind || "成片"}`,
        tag: "成片",
        tone: "ok",
      }));
      const paintFaceBoard = h(FaceBoard, { doing: paintDoing, needs: paintNeeds, events: paintEvents });

      // P76-S6 R20：能力来源只读卡（本地 ComfyUI / DSH 视频 / 已声明未注册的云端候选 + 额度/今日用量 + 统一作品库最近成品）。
      // 只读 data.capabilities（GET /paint 新增字段）；缺字段或旧接口时不渲染，不影响旧画画页。
      const capSources = (() => {
        const cap = data?.capabilities;
        if (!cap || cap.ok !== true || !Array.isArray(cap.lanes)) return null;
        const yuan = (m) => { const n = Number(m) || 0; if (n === 0) return "0"; const v = n / 1000000; return v.toFixed(v >= 1 ? 2 : 3).replace(/\.?0+$/, ""); };
        const stateText = (s) => (s === "ready" ? "就绪" : s === "unavailable" ? "不可用" : "未配置");
        const toneOf = (s) => (s === "ready" ? "ok" : normalizeStatusTone("unknown"));
        const priceText = (p) => {
          if (!p || p.billable !== true) return "本地免费 · 0 元";
          const unit = p.unit === "second" ? "秒" : p.unit === "image" ? "张" : "次";
          const lo = Number(p.minUnitPriceMicros); const hi = Number(p.maxUnitPriceMicros);
          if (!Number.isFinite(lo) || !Number.isFinite(hi)) return "价格未知（不会调用）";
          return lo === hi ? `约 ¥${yuan(lo)}/${unit}` : `约 ¥${yuan(lo)}–${yuan(hi)}/${unit}`;
        };
        const laneRows = (lane) => [
          ...(lane.adapters || []).map((a) => h("div", { key: `${lane.id}-${a.id}`, style: { padding: "var(--qbw-space-2) 0", borderTop: "var(--qbw-border) solid var(--qbw-line-soft)" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
              h("span", { style: { fontWeight: 600 } }, a.displayName || a.id),
              h("span", { className: "qbw-badge " + toneOf(a.health?.state) }, stateText(a.health?.state)),
              a.billable ? h("span", { className: "qbw-badge " + (a.enabled ? "ok" : "warn") }, a.enabled ? "已启用" : "默认未启用") : null,
              h("span", { className: "qbw-hint", style: { marginLeft: "auto" } }, priceText(a.price))),
            h("div", { className: "qbw-hint" }, `模型：${(a.models || []).join(" / ") || "—"}${a.cancel === "none" ? " · 不支持取消" : ""}`),
            (a.health?.reasons || []).length ? h("div", { className: "qbw-hint" }, `原因：${a.health.reasons.map((r) => r.hint || r.code).join("；")}`) : null)),
          ...(lane.declared || []).map((d) => h("div", { key: `${lane.id}-${d.id}`, style: { padding: "var(--qbw-space-2) 0", borderTop: "var(--qbw-border) solid var(--qbw-line-soft)" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
              h("span", { style: { fontWeight: 600 } }, d.displayName || d.id),
              h("span", { className: "qbw-badge " + toneOf(d.state) }, stateText(d.state)),
              h("span", { className: "qbw-hint", style: { marginLeft: "auto" } }, d.code === "PRICE_UNKNOWN" ? "价格未知（不放行）" : "未配置（零请求）")),
            h("div", { className: "qbw-hint" }, d.hint || ""))),
        ];
        const budget = cap.budget;
        const works = (cap.works && Array.isArray(cap.works.items)) ? cap.works.items : [];
        const sourceLabel = (id) => ({ "local.comfyui.paint": "本机画画", "dsh.video.minimax": "DSH 视频（H3）", "dsh.imagegen.muzeai": "DSH 生图" }[id] || "其他来源");
        return h("div", { className: "qbw-card", "data-paint-capabilities": "1" },
          h("div", { className: "qbw-label" }, "能力来源",
            h("span", { className: "qbw-badge" }, "本机 / DSH / 云端")),
          h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-1) 0 var(--qbw-space-2)" } },
            "生成图片和视频会用到这些来源：本地免费，云端按量计费。付费来源必须由你在下方「能力与额度」里明确启用并设好上限，系统不会自动选用；未配置或价格未知的来源不会发起请求。"),
          ...(budget ? [h("div", { key: "budget", className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } },
            `今日已用 ¥${yuan(budget.dayUsedMicros)}（剩余 ¥${yuan(budget.dayRemainingMicros)}），本月剩余 ¥${yuan(budget.monthRemainingMicros)} · 三档${budget.capsSet ? "已设" : "未设（付费一律不可调用）"}${budget.paused ? " · 已暂停后续付费" : ""}${(budget.paidAdapters || []).some((p) => p.enabled) ? ` · 已启用付费：${budget.paidAdapters.filter((p) => p.enabled).map((p) => sourceLabel(p.id)).join("、")}` : ""}`)] : []),
          ...(cap.lanes || []).map((lane) => h("div", { key: `lane-${lane.id}`, style: { marginTop: "var(--qbw-space-2)" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: "var(--qbw-space-2)" } },
              h("span", { className: "qbw-label", style: { margin: 0 } }, lane.label || lane.id),
              h("span", { className: "qbw-hint", style: { marginLeft: "auto" } },
                `今日 ${lane.today?.tasks || 0} 次（成功 ${lane.today?.succeeded || 0} · 失败 ${lane.today?.failed || 0}）${Number(lane.today?.settledMicros) > 0 ? ` · 已结算 ¥${yuan(lane.today.settledMicros)}` : ""}`)),
            ...laneRows(lane))),
          works.length ? h("div", { key: "works", style: { marginTop: "var(--qbw-space-3)" } },
            h("div", { className: "qbw-label", style: { margin: 0 } }, "统一作品库 · 最近能力成品",
              h("span", { className: "qbw-badge" }, `${cap.works?.total || works.length} 件`)),
            ...works.slice(0, 6).map((w) => h("div", { key: w.mediaId, className: "qbw-hint", style: { padding: "var(--qbw-space-1) 0" } },
              `${w.kind === "video" ? "视频" : "图片"} · ${sourceLabel(w.adapter || w.source)}${w.model ? ` · ${w.model}` : ""} · ${w.createdAt ? String(w.createdAt).replace("T", " ").slice(0, 16) : "—"}`))) : null,
          h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } },
            "额度只约束 GENZAI 受控能力通道，不等于 DSH 自带或你在其他软件里自己消费的上限。"));
      })();

      // ── P80-S8：视频引擎选择 + Tela 状态（只读；写的是既有的 subsystems.paint.videoEngine）──
      const engineId = paintVideoEngineId(draft?.videoEngine ?? data?.config?.videoEngine ?? data?.videoEngine);
      const engineSavedId = paintVideoEngineId(data?.config?.videoEngine ?? data?.videoEngine);
      const engineMeta = PAINT_VIDEO_ENGINES.find((row) => row.id === engineId) || PAINT_VIDEO_ENGINES[0];
      const tela = paintTelaStatus(data);
      // P80-S8：失败原样显示 code/error（后台只存这两个字段；hint 由页面给人话，不猜）。
      const failedJobs = (Array.isArray(data?.jobs) ? data.jobs : [])
        .filter((row) => row && row.status === "failed")
        .slice(0, 3);
      const engineBoard = h(CardGrid, { cols: 2, className: "qbw-paint-engines", id: "paint-engines" },
        h(InfoCard, {
          id: "paint-video-engine", title: "视频引擎",
          summary: `当前：${engineMeta.label}`,
          actions: engineSaving ? h("span", { className: "qbw-hint" }, "保存中…") : null,
          help: "视频单默认用哪台本机引擎：自动 = 空闲的本地引擎优先（ComfyUI 可达且不忙就用它，否则 Tela）；也可以固定 ComfyUI 或 Tela。两个都不可用会明确报错，不会静默换另一个引擎。这里只写 subsystems.paint.videoEngine，不启动、不下载、不装 ComfyUI/Tela。",
        },
          h("div", { className: "qbw-seg qbw-paint-engine-seg", "data-paint-engine": "1" },
            PAINT_VIDEO_ENGINES.map((row) => h("button", {
              key: row.id, type: "button", "data-engine": row.id, title: row.short,
              className: row.id === engineId ? "on" : "",
              "aria-pressed": row.id === engineId ? "true" : "false",
              disabled: engineSaving !== "",
              onClick: () => { void applyVideoEngine(row.id); },
            }, engineSaving === row.id ? "保存中…" : row.label))),
          h("div", { className: "qbw-hint qbw-paint-engine-note" }, "auto：空闲本地引擎优先；两个都不可用会明确报错。"),
          engineId !== engineSavedId ? h("div", { className: "qbw-hint" }, "有改动还没保存") : null),
        h(InfoCard, {
          id: "paint-tela", title: "Tela H3",
          summary: tela.models || "本机免费 · 可带声音",
          actions: [h("span", { key: "state", className: `qbw-badge ${tela.tone}`.trim() }, tela.label),
            h(Btn, { key: "refresh", kind: "qbw-btn2", disabled: loading, onClick: () => { void load(true, true); } }, loading ? "刷新中…" : "刷新")],
          help: "Tela 是本机免费的视频引擎，能出带声音的短片（默认 640×384、39 帧、24fps）；8GB 显存一次只跑一个重模型，出片前让 ComfyUI 空出显存。健康状态只读：缺程序/权重显示「未配置」，自检不过显示「不可达」，绝不自动启动或下载。",
        },
          h("div", { className: "qbw-paint-tela-state", "data-tela-state": tela.level },
            h("b", null, "状态："), tela.label),
          tela.reason ? h("div", { className: "qbw-hint", title: tela.reason }, tela.reason) : null,
          h("div", { className: "qbw-hint" }, "本机免费；8GB 显存一次只跑一个重模型。")));

      return h("div", { className: "qbw-page qbw-paint-page" },
        h("input", {
          ref: fileRef, type: "file", accept: "image/png,image/jpeg,image/webp",
          style: { display: "none" }, onChange: (e) => uploadFile(e.target.files?.[0]),
        }),

        h("div", { className: "qbw-status-grid" },
          h(StatusCard, {
            title: "本机画画服务", value: gateway.ok ? "已连接" : "未连接",
            sub: gateway.ok ? "本机免费 · 出图/出片由本机引擎完成" : (gateway.error || "先启动本机画画服务"),
            tone: gateway.ok ? "ok" : normalizeStatusTone("unknown"),
            actions: !gateway.ok ? h(Btn, { kind: "qbw-btn2", onClick: startService, disabled: starting }, starting ? "启动中…" : "启动本机服务") : null,
          }),
          h(StatusCard, {
            title: "本机画画引擎", value: comfy.ok ? "已连接" : "未连接",
            sub: comfy.ok ? "就绪 · 本机引擎在响应" : (comfy.error || "本机引擎没有响应"),
            tone: comfy.ok ? "ok" : normalizeStatusTone("unknown"),
          }),
          h(StatusCard, {
            title: "队列", value: running ? "执行中" : "空闲",
            sub: running
              ? `${mediaLabel(running.mediaType)} · ${kindLabel(running.kind)} · 已用时 ${fmtElapsed(running.startedAt)}${pendingCount ? ` · 排队 ${pendingCount}` : ""}`
              : `等待 ${pendingCount} 个 · 上限 ${queue.maxQueue ?? 3}`,
            tone: running ? "ok" : pendingCount ? "warn" : "",
          }),
          h(StatusCard, {
            title: "今日产出", value: usageValue,
            sub: `任务 ${usage.total.jobs || 0} · 失败 ${usage.total.failed || 0} · 平均 ${fmtMs((usage.total.ms || 0) / Math.max(1, usage.total.ok || 0))}`,
            tone: usage.total.failed ? "warn" : "",
          })),

        // P80-S8：视频引擎（auto / ComfyUI / Tela）+ Tela 只读状态；1100/760 单列。
        engineBoard,

        // ①.5 五面骨架：我在做什么 / 我需要什么 / 最近事件；空块不渲染。
        paintFaceBoard,

        h("div", { className: "qbw-paint-main" },
          h("div", { className: "qbw-paint-col" },
            h("div", { className: "qbw-card" },
              h("div", { className: "qbw-workflow-fold" + (workflowOpen ? " open" : "") },
                h("button", {
                  type: "button", className: "qbw-workflow-summary",
                  "aria-expanded": workflowOpen ? "true" : "false",
                  onClick: () => setWorkflowOpen((v) => !v),
                },
                  h("span", { className: "qbw-workflow-toggle", "aria-hidden": "true" }, "▸"),
                  h("span", { className: "qbw-label", style: { margin: 0 } }, "可用工作流"),
                  ...workflowGroups.map((group) => h("span", {
                    key: group.media,
                    className: "qbw-badge " + (group.available ? "ok" : "warn"),
                  }, `${group.label} ${group.available}/${group.items.length}`)),
                  h("span", { className: "qbw-hint qbw-workflow-cue", style: { marginLeft: "auto" } }, "点开看明细")),
                h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-2) 0 0" } },
                  "这里统一看图片和视频的来源状态、作品与设置；音乐生成请到「发声」页（旧的画画音乐入口在兼容期仍可用）。"),
                workflowBody)),

            h("div", { className: "qbw-card" },
              h("div", { className: "qbw-label" }, "作品墙",
                h("span", { className: "qbw-badge " + (wallTotal ? "ok" : "") }, `${wallTotal} 个`),
                h("span", { style: { marginLeft: "auto", display: "inline-flex", gap: "var(--qbw-space-2)" } },
                  compare.length ? h(Btn, { kind: "qbw-btn2", onClick: () => setCompareOpen(true) }, `对比（${compare.length}/2）`) : null,
                  h(Btn, { kind: "qbw-btn2", onClick: () => setTrashOpen(true) }, `回收站${trashCount ? `（${trashCount}）` : ""}`))),
              wallFilterBar,
              wallGrid,
              wallPager)),

          h("div", { className: "qbw-paint-col" },
            h("div", { className: "qbw-card" },
              h("div", { className: "qbw-label" }, "当前任务与排队",
                h("span", { className: "qbw-badge " + (running ? "ok" : pendingCount ? "warn" : "") },
                  running ? "执行中" : pendingCount ? `${pendingCount} 个在排` : "空闲")),
              h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-1) 0 var(--qbw-space-2)" } },
                `一次只跑 1 个；排队中可取消，运行中只能放弃（跑完仍会落盘）。视频单默认引擎：${paintVideoEngineLabel(data?.videoEngine)}`),
              running
                ? h("div", { className: "qbw-paint-queue-row" },
                  h("div", { className: "qbw-paint-queue-main" },
                    h("div", { style: { fontWeight: 600 } },
                      `${mediaLabel(running.mediaType)} · ${kindLabel(running.kind)}`,
                      paintEngineTagOf(running)
                        ? h("span", { className: "qbw-badge qbw-paint-engine-inline", "data-job-engine": paintEngineTagOf(running) }, paintEngineLabel(paintEngineTagOf(running)))
                        : null),
                    h("div", { className: "qbw-hint" }, `已用时 ${fmtElapsed(running.startedAt)}${running.abandoned ? " · 已标放弃" : ""}${running.progress != null ? ` · ${Math.round(Number(running.progress) * 100)}%` : ""}`),
                    running.mediaType === "video"
                      ? h("div", { className: "qbw-progress" + (Number(running.progress) > 0 ? "" : " indet") },
                        h("i", { style: Number(running.progress) > 0 ? { width: `${Math.round(Number(running.progress) * 100)}%` } : undefined }))
                      : null),
                  h(Btn, { kind: "qbw-btn2", onClick: () => cancelQueue(running.id), disabled: cancelling === running.id || running.abandoned },
                    running.abandoned ? "已放弃" : cancelling === running.id ? "处理中…" : "放弃"))
                : h("div", { className: "qbw-hint" }, "现在没有在跑的任务。"),
              pendingItems.length
                ? h("div", { className: "qbw-paint-queue-list" }, pendingItems.slice(0, 4).map((item) => h("div", { className: "qbw-paint-queue-pending", key: item.id },
                  h("span", { className: "qbw-paint-queue-pending-name" }, `${mediaLabel(item.mediaType)} · ${kindLabel(item.kind)}`),
                  paintEngineTagOf(item)
                    ? h("span", { className: "qbw-badge qbw-paint-engine-inline", "data-job-engine": paintEngineTagOf(item) }, paintEngineLabel(paintEngineTagOf(item)))
                    : null,
                  h("span", { className: "qbw-hint" }, item.enqueuedAt ? fmtTime(new Date(item.enqueuedAt).toISOString()) : ""),
                  h(Btn, { kind: "qbw-btn2", onClick: () => cancelQueue(item.id), disabled: cancelling === item.id },
                    cancelling === item.id ? "取消中…" : "取消"))) )
                : null,
              pendingItems.length > 4 ? h("div", { className: "qbw-hint", style: { marginTop: "var(--qbw-space-2)" } }, `还有 ${pendingItems.length - 4} 个在排队`) : null),

              // P80-S8：最近失败原样给 code/error，不静默改写、不自动重试。
              failedJobs.length ? h("div", { className: "qbw-paint-failed", "data-paint-failed": "1" },
                h("div", { className: "qbw-hint" }, "最近失败（原样）"),
                ...failedJobs.map((row) => h("div", {
                  className: "qbw-hint qbw-paint-failed-row", key: row.id,
                  title: `${row.code || ""} ${row.error || ""}`.trim(),
                }, `${mediaLabel(row.mediaType)} · ${row.code || "PAINT_FAILED"}${row.error ? ` · ${paintSafeText(row.error, 60)}` : ""}`))) : null,

            capSources,

            h("div", { className: "qbw-card" },
              h("div", { className: "qbw-label" }, "参考图库",
                h("span", { className: "qbw-badge " + (referenceTotal ? "ok" : "") }, `${referenceTotal} 张`),
                h(HoverHint, { text: "只收主人的 QQ 私聊图和画画页上传；改图/重绘/换角度只能从这里或成片目录取图。", label: "参考图说明" })),
              // P64-R9：服务端 normalizePaintConfig 未配置时会填 DEFAULT_PAINT_INBOX_DIR
              // （src/paint-defaults.js：<本机路径>）；前端不再自拼半路径，真读不到就写「未设置」。
              h("div", { className: "qbw-hint", style: { margin: "var(--qbw-space-1) 0 var(--qbw-space-2)" } },
                data?.config?.inboxDir || "未设置"),
              h("div", { className: "qbw-actions", style: { marginBottom: "var(--qbw-space-2)" } },
                h(Btn, { onClick: pickFile, disabled: uploading }, uploading ? "上传中…" : "上传参考图"),
                h(Btn, { kind: "qbw-btn2", onClick: () => { void load(true); void fetchRefs({ page: refQueryRef.current.page }); }, disabled: refLoading }, refLoading ? "刷新中…" : "刷新")),
              lastUpload ? h("div", { className: "qbw-hint", style: { marginBottom: "var(--qbw-space-2)" } }, `刚存：${lastUpload.name || "参考图"}`) : null,
              refFilterBar,
              refGrid,
              refPagerView),

            h("div", { className: "qbw-card" },
              h("div", { className: "qbw-label" }, "存储占用",
                storage?.warn ? h("span", { className: "qbw-badge warn" }, "超提醒线") : null),
              h("div", { className: "qbw-paint-storage-value" }, storage ? fmtSize(storage.bytes) : "—"),
              h("div", { className: "qbw-hint" },
                storage
                  ? `${storage.count || 0} 个文件 · 提醒线 ${fmtSize(storage.warnBytes)}`
                  : "还没有作品库数据；出第一张成片后这里会统计。"),
              storage?.references
                ? h("div", { className: "qbw-hint" }, `参考图 ${storage.references.count || 0} 张 · ${fmtSize(storage.references.bytes)}`)
                : null))),

        h("div", { style: { marginTop: "var(--qbw-space-2)" } },
          h(Module, {
            title: "画画设置", note: "本机服务地址、目录、队列、参考图与自动放大；一般不用改", risk: "low", defaultOpen: false,
          },
            h(Row, { label: "启用画画", hint: "关闭后不派新画画任务；正在生成的会跑完" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.enabled === true, onChange: (e) => edit("enabled", e.target.checked) })),
            h(Row, { label: "自动启动工作台", hint: "有出图请求时才启动；不在插件加载时启动" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.autoStart !== false, onChange: (e) => edit("autoStart", e.target.checked) })),
            h(Row, { label: "QQ 私聊自动存参考图", hint: "只存主人私聊；要带「存/参考/画这个」触发词" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.qqAutoSave !== false, onChange: (e) => edit("qqAutoSave", e.target.checked) })),
            h(Row, { label: "工作台网关", hint: "只允许本机回环；默认 127.0.0.1:8190" },
              h("input", { className: "qbw-input", style: { width: "100%" }, value: draft?.gatewayUrl ?? "", onChange: (e) => edit("gatewayUrl", e.target.value) })),
            h(Row, { label: "ComfyUI 地址", hint: "只允许本机回环；默认 127.0.0.1:8188" },
              h("input", { className: "qbw-input", style: { width: "100%" }, value: draft?.comfyUrl ?? "", onChange: (e) => edit("comfyUrl", e.target.value) })),
            h(Row, { label: "成片目录", hint: "成片落 <目录>\\<日期>\\<角色>_<序号>.png，同目录写 .json sidecar" },
              h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", flexWrap: "wrap", width: "100%" } },
                h("input", { className: "qbw-input", style: { flex: "1 1 240px" }, value: draft?.outputDir ?? "", onChange: (e) => edit("outputDir", e.target.value) }),
                h(Browse, { mode: "dir", title: "选择成片目录", onPick: (v) => edit("outputDir", v) }))),
            h(Row, { label: "参考图收件箱", hint: "QQ/页面参考图都存这里；路径必须可写" },
              h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", flexWrap: "wrap", width: "100%" } },
                h("input", { className: "qbw-input", style: { flex: "1 1 240px" }, value: draft?.inboxDir ?? "", onChange: (e) => edit("inboxDir", e.target.value) }),
                h(Browse, { mode: "dir", title: "选择收件箱目录", onPick: (v) => edit("inboxDir", v) }))),
            h(Row, { label: "默认模型", hint: "留空按工作流/MOSS/Qwen/ESRGAN 的默认顺序选" },
              h("div", { style: { display: "flex", gap: "var(--qbw-space-2)", flexWrap: "wrap" } },
                h("label", { className: "qbw-hint" }, "文生图", modelSelect("image", selectedImage)),
                h("label", { className: "qbw-hint" }, "改图", modelSelect("edit", selectedEdit)),
                h("label", { className: "qbw-hint" }, "放大", modelSelect("upscale", selectedUpscale)))),
            h(Row, { label: "视频开关", hint: "关闭后派视频单会被明确拒绝" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.videoEnabled !== false, onChange: (e) => edit("videoEnabled", e.target.checked) })),
            h(Row, { label: "视频最长秒数", hint: "2–5 秒；默认 3 秒" },
              h("input", { className: "qbw-input", type: "number", min: 2, max: 5, style: { width: "90px" }, value: draft?.videoMaxSeconds ?? 3, onChange: (e) => edit("videoMaxSeconds", Number(e.target.value) || 3) })),
            h(Row, { label: "视频高度上限", hint: "360–720；默认 480p，宽度按比例缩" },
              h("input", { className: "qbw-input", type: "number", min: 360, max: 720, step: 32, style: { width: "100px" }, value: draft?.videoMaxSide ?? 480, onChange: (e) => edit("videoMaxSide", Number(e.target.value) || 480) })),
            h(Row, { label: "视频超时（分钟）", hint: "默认 15 分钟；内存不够或超时会降档重试一次" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 30, style: { width: "90px" }, value: Math.round((Number(draft?.videoTimeoutMs) || 900000) / 60000), onChange: (e) => edit("videoTimeoutMs", (Number(e.target.value) || 15) * 60000) })),
            h(Row, { label: "音乐开关", hint: "关闭后派音乐单会被明确拒绝" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.musicEnabled !== false, onChange: (e) => edit("musicEnabled", e.target.checked) })),
            h(Row, { label: "音乐最长秒数", hint: "30–300；默认 120 秒" },
              h("input", { className: "qbw-input", type: "number", min: 30, max: 300, step: 10, style: { width: "100px" }, value: draft?.musicMaxSeconds ?? 120, onChange: (e) => edit("musicMaxSeconds", Number(e.target.value) || 120) })),
            h(Row, { label: "音乐默认纯音乐", hint: "打开后不填歌词就是纯音乐；关掉后歌词要分主歌、副歌等段落" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.musicDefaultInstrumental !== false, onChange: (e) => edit("musicDefaultInstrumental", e.target.checked) })),
            h(Row, { label: "音乐超时（分钟）", hint: "默认 15 分钟；内存不够或超时会缩到 30 秒重试一次" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 30, style: { width: "90px" }, value: Math.round((Number(draft?.musicTimeoutMs) || 900000) / 60000), onChange: (e) => edit("musicTimeoutMs", (Number(e.target.value) || 15) * 60000) })),
            h(Row, { label: "默认自动放大", hint: "单张成片出完再跑一次 2x；失败不影响主图" },
              h("input", { className: "qbw-switch", type: "checkbox", checked: draft?.autoUpscaleDefault === true, onChange: (e) => edit("autoUpscaleDefault", e.target.checked) })),
            h(Row, { label: "一次最多参考图", hint: "1–4 张；多图编辑更慢" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 4, style: { width: "90px" }, value: draft?.maxReferenceImages ?? 4, onChange: (e) => edit("maxReferenceImages", Number(e.target.value) || 4) })),
            h(Row, { label: "最长边", hint: "768–1536；越大越慢、越吃显存" },
              h("input", { className: "qbw-input", type: "number", min: 768, max: 1536, step: 64, style: { width: "100px" }, value: draft?.maxImageSide ?? 1024, onChange: (e) => edit("maxImageSide", Number(e.target.value) || 1024) })),
            h(Row, { label: "单张超时（分钟）", hint: "默认 10 分钟；内存不够或超时会自动降一档再试一次" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 30, style: { width: "90px" }, value: Math.round((Number(draft?.timeoutMs) || 600000) / 60000), onChange: (e) => edit("timeoutMs", (Number(e.target.value) || 10) * 60000) })),
            h(Row, { label: "队列上限", hint: "排队超过这个数会直接拒绝；一次只跑 1 个" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 10, style: { width: "90px" }, value: draft?.maxQueue ?? 3, onChange: (e) => edit("maxQueue", Number(e.target.value) || 3) })),
            h(Row, { label: "作品库每页", hint: "12–100 条；只影响页面分页" },
              h("input", { className: "qbw-input", type: "number", min: 12, max: 100, style: { width: "90px" }, value: draft?.libraryPageSize ?? 40, onChange: (e) => edit("libraryPageSize", Number(e.target.value) || 40) })),
            h(Row, { label: "存储提醒（GB）", hint: "超了只在页面提醒，不自动删成片/参考图" },
              h("input", { className: "qbw-input", type: "number", min: 1, max: 1024, style: { width: "100px" }, value: Math.round((Number(draft?.storageWarnBytes) || 21474836480) / 1073741824), onChange: (e) => edit("storageWarnBytes", (Number(e.target.value) || 20) * 1073741824) })),
            h("div", { className: "qbw-actions", style: { marginTop: "var(--qbw-space-3)" } },
              h(Btn, { onClick: save, disabled: saving || !dirty }, saving ? "保存中…" : dirty ? "保存" : "已保存"),
              // P64-R9：CONFIG_STALE 报错能找到真实入口；有脏草稿时先确认（会丢掉本地改动）。
              h(Btn, { kind: "qbw-btn2", onClick: reread, disabled: saving }, "重新读取"),
              h(Btn, {
                kind: "qbw-btn2",
                onClick: async () => {
                  if (dirtyRef.current && !(await askConfirm({
                    title: "撤回改动？",
                    message: "还没保存的改动会丢；页面回到上次读取或保存的配置。",
                    confirmText: "撤回改动",
                    danger: true,
                  }))) return;
                  dirtyRef.current = false;
                  setDirty(false);
                  setDraft(data?.config ?? null);
                },
              }, "撤回改动"),
              dirty ? h("span", { className: "qbw-hint" }, "有改动还没保存") : h("span", { className: "qbw-hint" }, "改动只影响下一次派单")))),

        detail ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setDetail(null); } },
          h("div", { className: "qbw-modal qbw-paint-detail", onClick: (e) => e.stopPropagation() },
            h("h3", null, detail.name || "成片"),
            detailMedia,
            h("div", { className: "qbw-paint-meta" }, detailMeta.map(([label, value]) => h("div", { className: "qbw-paint-meta-row", key: label },
              h("span", { className: "qbw-hint" }, label), h("span", { title: String(value) }, String(value))))),
            detail.prompt ? h("p", { className: "qbw-paint-prompt" }, detail.prompt) : null,
            h("div", { className: "qbw-actions" },
              h(Btn, { kind: detail.favorite ? "" : "qbw-btn2", onClick: () => toggleFavorite(detail) }, detail.favorite ? "★ 已收藏" : "☆ 收藏"),
              detail.mediaType === "image"
                ? h(Btn, { kind: "qbw-btn2", onClick: () => { toggleCompare(detail); setDetail(null); } }, "加入对比")
                : null,
              h(Btn, { kind: "qbw-btn2", onClick: () => askTrash("out", detail) }, "移入回收站"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setDetail(null) }, "关闭"))))
          : null,

        refDetail ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setRefDetail(null); } },
          h("div", { className: "qbw-modal qbw-paint-detail", onClick: (e) => e.stopPropagation() },
            h("h3", null, refDetail.name || "参考图"),
            h("img", { className: "qbw-paint-detail-media", src: refDetail.mediaUrl || "", alt: refDetail.name || "参考图" }),
            h("div", { className: "qbw-paint-meta" },
              h("div", { className: "qbw-paint-meta-row" }, h("span", { className: "qbw-hint" }, "来源"), h("span", null, refDetail.source || "参考图")),
              h("div", { className: "qbw-paint-meta-row" }, h("span", { className: "qbw-hint" }, "角色"), h("span", null, refDetail.character || "—")),
              h("div", { className: "qbw-paint-meta-row" }, h("span", { className: "qbw-hint" }, "时间"), h("span", null, fmtTime(refDetail.at))),
              h("div", { className: "qbw-paint-meta-row" }, h("span", { className: "qbw-hint" }, "大小"), h("span", null, fmtSize(refDetail.bytes)))),
            h("div", { className: "qbw-actions" },
              h(Btn, { kind: "qbw-btn2", onClick: () => askTrash("ref", refDetail) }, "移入回收站"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setRefDetail(null) }, "关闭"))))
          : null,

        trashOpen ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setTrashOpen(false); } },
          h("div", { className: "qbw-modal qbw-paint-trash", onClick: (e) => e.stopPropagation() },
            h("h3", null, "回收站"),
            trash.length === 0
              ? h(EmptyState, { title: "回收站是空的" }, "在作品或参考图上点「移入回收站」后会出现在这里。")
              : h("div", { className: "qbw-list" }, trash.map((entry) => h("div", { className: "qbw-item qbw-paint-trash-row", key: entry.id },
                h("div", { style: { minWidth: 0, flex: "1 1 auto" } },
                  h("div", { style: { fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" } }, entry.name || "未命名作品"),
                  h("div", { className: "qbw-hint" }, `${entry.category === "reference" ? "参考图" : "成片"} · ${fmtTime(entry.at)} · ${fmtSize(entry.bytes)}`)),
                h(Btn, { kind: "qbw-btn2", onClick: () => restoreTrash(entry.id) }, "恢复")))),
            // P64-R9：关闭键留在弹层动作条里，旁边常显一句“只移入不删除”，不出现「整行只有一个按钮」。
            h("div", { className: "qbw-actions", style: {
              justifyContent: "space-between", alignItems: "center", flexWrap: "wrap",
            } },
              h("span", { className: "qbw-hint" }, "只移入不删除；恢复时原位置被占会自动加 -2。"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setTrashOpen(false) }, "关闭"))))
          : null,

        pendingTrash ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setPendingTrash(null); } },
          h("div", { className: "qbw-modal", onClick: (e) => e.stopPropagation() },
            h("h3", null, "移入回收站？"),
            h("p", null, `${pendingTrash.item.name || "这个文件"} 会移到${pendingTrash.kind === "ref" ? "参考图" : "成片"}回收站，之后可以恢复；不会直接删除。`),
            h("div", { className: "qbw-actions" },
              h(Btn, { onClick: doTrash }, "移入回收站"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setPendingTrash(null) }, "取消"))))
          : null,

        compareOpen && compare.length ? h("div", { className: "qbw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) setCompareOpen(false); } },
          h("div", { className: "qbw-modal qbw-paint-compare", onClick: (e) => e.stopPropagation() },
            h("h3", null, "图片对比"),
            h("div", { className: "qbw-paint-compare-grid" }, compare.map((item) => h("div", { className: "qbw-paint-compare-cell", key: item.id },
              h("img", { className: "qbw-paint-compare-img", src: item.mediaUrl || "", alt: item.name || "对比图" }),
              h("div", { className: "qbw-paint-compare-name" }, item.name || "未命名作品"),
              h("div", { className: "qbw-hint" }, `${item.model || "—"} · ${item.width && item.height ? `${item.width}×${item.height}` : "—"} · ${fmtSize(item.bytes)}`),
              h(Btn, { kind: "qbw-btn2", onClick: () => setCompare((prev) => prev.filter((row) => row.id !== item.id)) }, "移出对比")))),
            h("div", { className: "qbw-actions" },
              h(Btn, { kind: "qbw-btn2", onClick: () => { setCompare([]); setCompareOpen(false); } }, "清空对比"),
              h(Btn, { kind: "qbw-btn2", onClick: () => setCompareOpen(false) }, "关闭"))))
          : null);
    }
