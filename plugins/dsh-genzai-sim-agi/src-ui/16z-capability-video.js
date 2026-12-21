/* ============================================================================
 * 16z-capability-video —— 「视频」能力接线（P61-R15）
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 *
 * 这一层只做「能力专用接线」，不画通用结构（页面结构全在 src/capabilities/catalog.js）：
 *   · 读：GET /video（首屏 1 次 + 10s 轮询；document.hidden 时跳过，与旧页一致）；
 *   · 页签内容：切到哪个页签读哪个（片库 GET /video/library、问答 POST qa-recent、高光 POST clips-list；
 *     高光页首次进入还会补一次静默片库读取，同旧页）；
 *   · 动作：settings（带 baseStamp）/ test-asr / check-env / lease-release / start-sidecar / stop-sidecar /
 *     library-* / qa-recent / ask / clips*，注册进 16z-capabilities 的 ACTION_REGISTRY；
 *   · 显存条复用通用 extras.gpu 槽；释放租约回调由 CapabilityPage 注入；
 *   · 草稿与保存语义在 CapabilityPage 里；这里只把保存返回的 config/stamps 立刻写回 model 再静默 GET。
 *
 * 行为基线（迁移前 `16i-video.js`，1,033 行，已删）：
 *   · 四张状态卡 + 显存紧凑条 + 四页签（默认片库）；切页把 .qbw-body 滚回顶部；
 *   · 片库：搜索/标签/合集走接口 query（300ms 防抖）、扫描/收 B站、行内改标签/合集、删除二次确认；
 *   · 问答：最近 5 条 + 试问；失败只写页面错误块、不弹 toast；成功 toast「已回答…」后补两次读取；
 *   · 高光：片段网格 + 生成 + 删除到回收站；失败同上（只写错误块）；
 *   · 设置：模型清单（只读探测）/ 能力与开关（保存带 baseStamp）/ 服务与接入；
 *   · 失败 toast：✗ <error>（有 hint 才追加「；<hint>」）——与旧版逐字一致。
 * ========================================================================== */
    const CAPABILITY_VIDEO_ID = "video";
    const CAPABILITY_VIDEO_POLL_MS = 10000;
    const CAPABILITY_VIDEO_LIBRARY_DEBOUNCE_MS = 300;
    const CAPABILITY_VIDEO_ENTRY = CAPABILITY_CATALOG.find((cap) => cap.id === CAPABILITY_VIDEO_ID) || null;
    const CAPABILITY_VIDEO_VOCAB = (CAPABILITY_VIDEO_ENTRY && CAPABILITY_VIDEO_ENTRY.page
      && CAPABILITY_VIDEO_ENTRY.page.vocab) || {};
    const CAPABILITY_VIDEO_FRAME_NOTE = String(CAPABILITY_VIDEO_VOCAB.qaFrameNote || "");
    const CAPABILITY_VIDEO_CLIP_SOURCE_NOTE = String(CAPABILITY_VIDEO_VOCAB.clipSourceNote || "");

    // 左栏模型清单：ids 是 tools/lib/video/models.mjs 的清单 id；test 是可用测试动作。
    const CAPABILITY_VIDEO_MODEL_ROWS = [
      { key: "qwen", label: "Qwen3-ASR 0.6B", ids: ["qwen-model", "qwen-config"], test: "test-asr", note: "可选：音乐与歌词优先" },
      { key: "sensevoice", label: "SenseVoice", ids: ["sensevoice-model", "sensevoice-tokens"], test: "test-asr", note: "默认的说话识别引擎；不占显存，短片也快" },
      { key: "demucs", label: "Demucs", ids: ["demucs-weights"], test: "", note: "人声与伴奏分离；只对音乐类内容按需启用" },
    ];
    // 视频管线只看视频模型；音乐模型缺失不该把视频页标成「缺项」。
    const CAPABILITY_VIDEO_MODEL_IDS = ["qwen-model", "qwen-config", "sensevoice-model", "sensevoice-tokens", "demucs-weights"];
    const CAPABILITY_VIDEO_PROVIDER_LABELS = Object.fromEntries(
      (CAPABILITY_VIDEO_VOCAB.providers || []).map((item) => [item.value, item.label]),
    );
    const CAPABILITY_VIDEO_GPU_KIND_LABELS = CAPABILITY_VIDEO_VOCAB.gpuKinds || {};

    /** 秒 → m:ss（高光/片库列表用）。 */
    function capabilityVideoDurationLabel(sec) {
      const total = Math.max(0, Math.floor(Number(sec) || 0));
      const m = Math.floor(total / 60);
      const s = String(total % 60).padStart(2, "0");
      return `${m}:${s}`;
    }

    /** 评分 0..1 → 0–100 分。 */
    function capabilityVideoScoreLabel(score) {
      const value = Math.max(0, Math.min(1, Number(score) || 0));
      return Math.round(value * 100);
    }

    /** `<数据根>/video/` 相对路径 → 只读媒体地址；空串就是没有。 */
    function capabilityVideoMediaUrl(rel) {
      const text = String(rel || "").trim();
      if (!text) return "";
      return `${API}/video/media?path=${encodeURIComponent(text)}`;
    }

    /** 片库封面在 data/video/shots 下，走 B站 媒体只读接口（视频媒体接口不服务 shots）。 */
    function capabilityVideoCoverUrl(item) {
      const cover = String((item && item.cover) || "").replace(/\\/g, "/").trim();
      if (!cover || cover.startsWith("/") || cover.includes("..")) return "";
      return `${API}/bili/media?path=${encodeURIComponent(`video/${cover}`)}`;
    }

    /** 问答/列表的标签串。 */
    function capabilityVideoTagsText(tags) {
      const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
      return list.length ? list.join("、") : "";
    }

    /** 高光理由：优先台词命中，其次三项分数。 */
    function capabilityVideoClipReason(clip) {
      const reasons = (clip && clip.reasons) || {};
      const hit = Array.isArray(reasons.hitLines) ? reasons.hitLines.filter(Boolean) : [];
      if (hit.length) return `台词：${hit.slice(0, 2).map((line) => String(line).slice(0, 40)).join(" / ")}`;
      return `能量 ${Math.round((Number(reasons.energy) || 0) * 100)} · 切点 ${Math.round((Number(reasons.scene) || 0) * 100)} · 台词 ${Math.round((Number(reasons.line) || 0) * 100)}`;
    }

    /** 高光标题：来源片名；没有就用 id。 */
    function capabilityVideoClipTitle(clip) {
      return String((clip && clip.source && clip.source.title) || (clip && clip.id) || "高光片段");
    }

    /** 宿主未重启时新接口 404/400 是预期；错误态要中性，不吓人。 */
    function capabilityVideoSoftError(error, label, next) {
      const status = Number(error && error.status) || 0;
      const code = String((error && error.code) || "");
      const soft = status === 404 || status === 400 || code === "VIDEO_ACTION";
      return {
        soft,
        error: soft ? `${label}接口还没就绪` : `${label}读取失败`,
        hint: soft ? `宿主重启后生效；${next}` : (String((error && error.hint) || "") || next),
      };
    }

    /** 最近一次测试结果压成一行（失败也写清楚 code，不只说“失败”）。 */
    function capabilityVideoTestSummary(result) {
      if (!result) return "";
      if (result.ok === false) {
        const extra = [result.code, result.error].filter(Boolean).join(" · ");
        return `最近测试：${result.label || "测试"}失败${extra ? ` · ${extra}` : ""}${result.hint ? `；${result.hint}` : ""}`;
      }
      if (result.action === "test-asr") {
        return `最近测试：说话识别${result.provider ? ` · ${result.provider}` : ""} · ${result.ms || 0}ms · ${result.chars || 0} 字${result.text ? ` · ${String(result.text).slice(0, 48)}` : ""}`;
      }
      return `最近测试：${result.label || "正常"}`;
    }

    function capabilityVideoFailure(error, fallback) {
      return {
        ok: false,
        code: (error && error.code) || "VIDEO_FAILED",
        error: (error && error.message) || fallback,
        hint: (error && error.hint) || "",
      };
    }

    /** POST /video：统一把「请求失败」和「200 + ok:false」变成 handler 的失败形状。 */
    async function capabilityVideoPost(body, fallback) {
      try {
        const response = await api("/video", { method: "POST", body });
        return { response, failure: null };
      } catch (error) {
        return { response: null, failure: capabilityVideoFailure(error, fallback) };
      }
    }

    // ── 动作 handler（键 = video/<action>）────────────────────────────────────
    async function capabilityVideoSettings({ payload }) {
      const body = {
        action: "settings",
        settings: payload && payload.settings && typeof payload.settings === "object" ? payload.settings : {},
        baseStamp: payload && Object.prototype.hasOwnProperty.call(payload, "baseStamp") ? payload.baseStamp : null,
      };
      const { response, failure } = await capabilityVideoPost(body, "保存失败");
      if (failure) return failure;
      if (response && response.ok === false) {
        // 旧页 `throw new Error(r.error || "保存失败")`：不带 hint（api 抛错才带）。
        return { ok: false, code: response.code || "VIDEO_SETTINGS_FAILED", error: response.error || "保存失败", hint: "" };
      }
      return {
        ok: true,
        data: {
          message: `已保存${response && response.hint ? `；${response.hint}` : ""}`,
          config: response && response.config,
          stamps: response && response.stamps,
        },
      };
    }

    async function capabilityVideoLibrary({ action, payload }) {
      // action 是注册表键（video/<动作>）；请求体里只放动作名。
      const actionId = String(action || "").split("/").pop();
      const body = { action: actionId };
      if (actionId === "library-add-watch") body.bvid = String((payload && payload.bvid) || "");
      if (actionId === "library-tag") {
        body.id = String((payload && payload.id) || "");
        body.tags = Array.isArray(payload && payload.tags) ? payload.tags : [];
        body.mode = "set";
      }
      if (actionId === "library-collection") {
        // 旧页的行内「合集」是两步：先建合集（同名幂等），再把片加进去。
        const name = String((payload && payload.name) || "");
        const created = await api("/video", { method: "POST", body: { action: "library-collection", name } })
          .catch((error) => ({ ok: false, error: (error && error.message) || "建合集失败", hint: (error && error.hint) || "" }));
        if (created && created.ok === false) {
          return { ok: false, code: created.code || "VIDEO_LIBRARY_FAILED", error: created.error || "建合集失败", hint: created.hint || "" };
        }
        const collected = await api("/video", { method: "POST", body: { action: "library-collect", id: String((payload && payload.id) || ""), collection: name } })
          .catch((error) => ({ ok: false, error: (error && error.message) || "加入合集失败", hint: (error && error.hint) || "" }));
        if (collected && collected.ok === false) {
          return { ok: false, code: collected.code || "VIDEO_LIBRARY_FAILED", error: collected.error || "加入合集失败", hint: collected.hint || "" };
        }
        return { ok: true, data: { message: "已加入合集", library: { action: actionId } } };
      }
      if (actionId === "library-remove") body.id = String((payload && payload.id) || "");
      const { response, failure } = await capabilityVideoPost(body, "操作失败");
      if (failure) return failure;
      if (response && response.ok === false) {
        return { ok: false, code: response.code || "VIDEO_LIBRARY_FAILED", error: response.error || "操作失败", hint: response.hint || "" };
      }
      const done = actionId === "library-scan" ? "扫描完成"
        : actionId === "library-add-watch" ? "已收进片库"
          : actionId === "library-tag" ? "标签已保存"
            : actionId === "library-remove" ? "已移到回收站" : "已完成";
      return { ok: true, data: { message: done, library: { action: actionId } } };
    }

    /** 片库动作的统一出口：成功后回读片库（旧页 libraryAction 的 `await loadLibrary(true)`）。 */
    async function capabilityVideoLibraryAction(args) {
      return capabilityVideoLibrary(args);
    }

    async function capabilityVideoQaRecent({ payload }) {
      const body = { action: "qa-recent", limit: Number((payload && payload.limit) || 5) };
      const { response, failure } = await capabilityVideoPost(body, "最近问答读取失败");
      if (failure) return failure;
      if (response && response.ok === false) {
        return { ok: false, code: response.code || "VIDEO_QA_READ", error: response.error || "最近问答读取失败", hint: response.hint || "" };
      }
      return { ok: true, data: { message: "", qa: response } };
    }

    async function capabilityVideoAsk({ payload }) {
      const source = String((payload && payload.source) || "").trim();
      const question = String((payload && payload.question) || "").trim();
      const body = { action: "ask", source, question, frames: 2 };
      if (payload && payload.kind) body.kind = String(payload.kind);
      const { response, failure } = await capabilityVideoPost(body, "问答失败");
      if (failure) {
        return {
          ok: false,
          code: failure.code,
          error: failure.error,
          hint: failure.hint || "重试一次，或到「文字」页确认模型",
          data: {
            toast: false,
            askError: { error: failure.error, hint: String((failure.hint || "") || "重试一次，或到「文字」页确认模型") },
          },
        };
      }
      if (response && response.ok === false) {
        const errorText = String(response.error || "问答失败");
        const hintText = String(response.hint || "");
        return {
          ok: false,
          code: response.code || "VIDEO_ASK_FAILED",
          error: errorText,
          hint: hintText,
          data: { toast: false, askError: { error: errorText, hint: hintText } },
        };
      }
      const cached = Boolean(response && response.cached);
      const usedFrames = Number(response && response.usedFrames) || 0;
      return {
        ok: true,
        data: {
          message: `已回答${cached ? "（缓存）" : ""}${usedFrames === 0 ? "；只看文字证据" : ""}`,
          answer: response,
        },
      };
    }

    async function capabilityVideoClipsList({ payload }) {
      const body = { action: "clips-list" };
      const { response, failure } = await capabilityVideoPost(body, "高光列表读取失败");
      if (failure) return failure;
      if (response && response.ok === false) {
        return { ok: false, code: response.code || "VIDEO_CLIPS_READ", error: response.error || "高光列表读取失败", hint: response.hint || "" };
      }
      return { ok: true, data: { message: "", clips: response } };
    }

    async function capabilityVideoClips({ payload }) {
      const source = String((payload && payload.source) || "");
      if (!source) {
        // 旧页在本地就拦下：只写结果块，不发请求、不 toast。
        return {
          ok: false,
          code: "VIDEO_CLIPS_SOURCE",
          error: "先选一部本地片",
          hint: "片库还没有本地片时，先去「片库」点扫描",
          data: {
            toast: false,
            clipError: { error: "先选一部本地片", hint: "片库还没有本地片时，先去「片库」点扫描" },
          },
        };
      }
      const body = {
        action: "clips",
        source,
        count: Number(payload.count) || 3,
        minSec: Number(payload.minSec) || 15,
        maxSec: Number(payload.maxSec) || 45,
      };
      const { response, failure } = await capabilityVideoPost(body, "生成高光失败");
      if (failure) {
        const hintText = failure.hint || "确认 ffmpeg 可用、视频在视频目录";
        return {
          ok: false, code: failure.code, error: failure.error, hint: hintText,
          data: { toast: false, clipError: { error: failure.error, hint: hintText } },
        };
      }
      if (response && response.ok === false) {
        const errorText = String(response.error || "生成高光失败");
        const hintText = String(response.hint || "");
        return {
          ok: false, code: response.code || "VIDEO_CLIPS_FAILED", error: errorText, hint: hintText,
          data: { toast: false, clipError: { error: errorText, hint: hintText } },
        };
      }
      const count = (response && Array.isArray(response.clips) ? response.clips : []).length;
      const shortFilm = Boolean(response && response.shortFilm);
      return {
        ok: true,
        data: {
          message: `已生成 ${count} 段${shortFilm ? `；${(response && response.note) || "片短，段数已收"}` : ""}`,
          clipsResult: response,
        },
      };
    }

    async function capabilityVideoClipsRemove({ payload }) {
      const { response, failure } = await capabilityVideoPost({ action: "clips-remove", id: String((payload && payload.id) || "") }, "删除失败");
      if (failure) return failure;
      if (response && response.ok === false) {
        return { ok: false, code: response.code || "VIDEO_CLIPS_FAILED", error: response.error || "删除失败", hint: response.hint || "" };
      }
      return { ok: true, data: { message: String((response && response.hint) || "已移到回收站"), clipsRemoved: true } };
    }

    async function capabilityVideoTestAsr() {
      const { response, failure } = await capabilityVideoPost({ action: "test-asr" }, "测试失败");
      if (failure) {
        return { ok: false, code: failure.code, error: failure.error, hint: failure.hint, data: { test: { ok: false, action: "test-asr", label: "语音识别", ...failure } } };
      }
      const result = { ...(response || {}), action: "test-asr", label: "语音识别" };
      if (result.ok === false) {
        return {
          ok: false,
          code: result.code || "VIDEO_TEST_FAILED",
          error: result.error || "测试失败",
          hint: result.hint || "",
          data: { test: result },
        };
      }
      return {
        ok: true,
        data: { message: `语音识别正常${result.ms ? `（${result.ms}ms）` : ""}`, test: result },
      };
    }

    async function capabilityVideoCheckEnv() {
      const { response, failure } = await capabilityVideoPost({ action: "check-env" }, "体检失败");
      if (failure) return { ...failure, data: { envCheck: { ok: false, error: failure.error, hint: failure.hint } } };
      if (response && response.ok === false) {
        return {
          ok: false,
          code: response.code || "VIDEO_CHECK_FAILED",
          error: response.error || "体检没通过",
          hint: response.hint || "",
          data: { envCheck: { ok: false, error: response.error || "体检没通过", hint: response.hint || "", install: response.install } },
        };
      }
      return { ok: true, data: { message: "视频环境核心就绪", envCheck: { ok: true, install: response && response.install } } };
    }

    async function capabilityVideoSidecar({ action }) {
      const key = String(action || "").split("/").pop();
      const { response, failure } = await capabilityVideoPost({ action: key }, key === "start-sidecar" ? "启动失败" : "停止失败");
      if (failure) return failure;
      if (response && response.ok === false) {
        return {
          ok: false,
          code: response.code || "VIDEO_SIDECAR_FAILED",
          error: response.error || (key === "start-sidecar" ? "启动失败" : "停止失败"),
          hint: response.hint || "",
        };
      }
      return {
        ok: true,
        data: { message: String((response && response.hint) || (key === "start-sidecar" ? "边车已启动" : "边车已停止")) },
      };
    }

    async function capabilityVideoLeaseRelease() {
      const { response, failure } = await capabilityVideoPost({ action: "lease-release" }, "没有可释放的租约");
      if (failure) return failure;
      if (response && response.ok === false) {
        return { ok: false, code: response.code || "LEASE_NOT_HELD", error: response.error || "没有可释放的租约", hint: response.hint || "" };
      }
      return { ok: true, data: { message: String((response && response.hint) || "已释放显存租约") } };
    }

    if (CAPABILITY_VIDEO_ENTRY) {
      registerCapabilityActions({
        "video/settings": capabilityVideoSettings,
        "video/library-scan": capabilityVideoLibraryAction,
        "video/library-add-watch": capabilityVideoLibraryAction,
        "video/library-tag": capabilityVideoLibraryAction,
        "video/library-collection": capabilityVideoLibraryAction,
        "video/library-collect": capabilityVideoLibraryAction,
        "video/library-remove": capabilityVideoLibraryAction,
        "video/qa-recent": capabilityVideoQaRecent,
        "video/ask": capabilityVideoAsk,
        "video/clips-list": capabilityVideoClipsList,
        "video/clips": capabilityVideoClips,
        "video/clips-remove": capabilityVideoClipsRemove,
        "video/test-asr": capabilityVideoTestAsr,
        "video/check-env": capabilityVideoCheckEnv,
        "video/start-sidecar": capabilityVideoSidecar,
        "video/stop-sidecar": capabilityVideoSidecar,
        "video/lease-release": capabilityVideoLeaseRelease,
      });
    }

    // ── 派生视图（页面文本/行的唯一拼装处；catalog 只引用 $videoView.*）──────────
    function capabilityVideoCards(data) {
      const service = (data && data.service) || {};
      const models = Array.isArray(data && data.models) ? data.models : [];
      const info = (data && data.data) || {};
      const cache = info.cache || {};
      const ffmpeg = service.ffmpeg || {};
      const ffmpegOk = ffmpeg.ok === true;
      const videoModels = models.filter((model) => model && CAPABILITY_VIDEO_MODEL_IDS.includes(model.id));
      const missingRequired = videoModels.filter((model) => model.ready !== true && model.optional !== true).length;
      const modelsReady = missingRequired === 0;
      // P59-R20：接口没回缓存统计时给「—」并说明，不拿 0 个 / 0 B 冒充「没有缓存」。
      const cacheKnown = info.cache != null && typeof info.cache === "object";
      const modeLabel = info.mode === "new" ? "新根" : "旧根";
      const config = (data && data.config) || {};
      const engineLabel = CAPABILITY_VIDEO_PROVIDER_LABELS[config.asr && config.asr.provider]
        || (config.asr && config.asr.provider) || "—";
      const qaSummary = (data && data.qa && typeof data.qa === "object") ? data.qa : {};
      const librarySummary = (data && data.library && typeof data.library === "object") ? data.library : {};
      const clipsSummary = (data && data.clips && typeof data.clips === "object") ? data.clips : {};
      const scanAt = librarySummary.scans && librarySummary.scans.lastAt
        ? fmtTime(new Date(Number(librarySummary.scans.lastAt)).toISOString())
        : "—";
      return {
        pipeline: {
          value: ffmpegOk ? (modelsReady ? "已就绪" : `缺 ${missingRequired} 项本地模型`) : "缺视频处理组件",
          sub: `${ffmpegOk ? "视频处理组件就绪" : "视频处理组件没就绪"} · ${engineLabel} · ${modelsReady ? "本地模型齐全" : "本地模型不全"}${cacheKnown ? ` · 本地缓存 ${cache.totalFiles ?? 0} 个` : ""}`,
          tone: ffmpegOk && modelsReady ? "ok" : "",
        },
        qa: {
          value: `${Number(qaSummary.n) || 0} 条记录`,
          sub: `最近 ${qaSummary.lastAt ? fmtTime(qaSummary.lastAt) : "—"} · 只看文字证据（不看画面）`,
          tone: Number(qaSummary.n) > 0 ? "ok" : "",
        },
        library: {
          value: `${Number(librarySummary.total) || 0} 部`,
          sub: `缺文件 ${Number(librarySummary.missing) || 0} · 最近扫描 ${scanAt}`,
          tone: (Number(librarySummary.total) || 0) > 0 ? "ok" : "",
        },
        clips: {
          value: `${Number(clipsSummary.n) || 0} 段`,
          sub: `最近 ${clipsSummary.lastAt ? fmtTime(clipsSummary.lastAt) : "—"} · 只剪本地片`,
          tone: Number(clipsSummary.n) > 0 ? "ok" : "",
        },
      };
    }

    function capabilityVideoLibraryRows(lib) {
      const items = Array.isArray(lib && lib.items) ? lib.items : [];
      const collections = Array.isArray(lib && lib.collections) ? lib.collections : [];
      return items.map((item) => {
        const tagText = capabilityVideoTagsText(item.tags);
        const collectionNames = (item.collections || [])
          .map((id) => (collections.find((collection) => collection.id === id) || {}).name || id)
          .filter(Boolean);
        const kindLabel = item.kind === "bili" ? "B站" : "本地";
        const label = item.title || item.id;
        return {
          id: item.id,
          title: item.title || item.file || item.bvid || "未命名",
          sub: `${capabilityVideoDurationLabel(item.durationSec)} · ${item.file || item.bvid || "—"}`,
          note: (tagText || collectionNames.length) ? "" : "还没标签/合集",
          cover: capabilityVideoCoverUrl(item),
          kindLabel,
          kindTone: item.kind === "bili" ? "" : "ok",
          tagList: Array.isArray(item.tags) ? item.tags : [],
          deleteText: `删除「${label}」到回收站？只移动文件，不会硬删。`,
          badges: [
            { text: kindLabel, tone: item.kind === "bili" ? "" : "ok", title: true },
            ...(item.missingAt ? [{ text: "文件缺失", tone: "warn", title: true }] : []),
            ...(tagText ? [{ text: tagText }] : []),
            ...collectionNames.map((name) => ({ text: name, tone: "ok" })),
          ],
        };
      });
    }

    function capabilityVideoQaRows(qaData, summary) {
      const rows = Array.isArray(qaData && qaData.recent) ? qaData.recent
        : (Array.isArray(summary && summary.recent) ? summary.recent : []);
      return rows.map((item, index) => ({
        key: item.key || `qa-${index}`,
        title: `问：${item.question || "（旧记录，问题未存）"}`,
        sub: item.answer || "（没有答案）",
        badges: [
          ...(Array.isArray(item.citations) ? item.citations : []).map((time) => ({ text: `[${time}]` })),
          { text: `${item.model || "模型未知"}${item.ms ? ` · ${item.ms}ms` : ""}` },
          { text: item.cached ? "缓存" : "新生成", tone: "ok" },
          ...(item.atIso ? [{ text: fmtTime(item.atIso) }] : []),
        ],
      }));
    }

    function capabilityVideoClipRows(clipsData) {
      const clips = Array.isArray(clipsData && clipsData.clips) ? clipsData.clips : [];
      return clips.map((clip) => ({
        id: clip.id,
        title: capabilityVideoClipTitle(clip),
        sub: `${clip.time || ""} · ${clip.id}`,
        note: capabilityVideoClipReason(clip),
        shortFilm: Boolean(clip.shortFilm),
        cover: clip.cover ? capabilityVideoMediaUrl(clip.cover) : "",
        playHref: clip.clip ? capabilityVideoMediaUrl(clip.clip) : "",
        badges: [
          { text: `${capabilityVideoDurationLabel(clip.durationSec)} · ${capabilityVideoScoreLabel(clip.score)} 分`, title: true },
          ...(clip.clip ? [] : [{ text: "文件不在", tone: "warn" }]),
        ],
      }));
    }

    function capabilityVideoModelRows(data, testResult) {
      const models = Array.isArray(data && data.models) ? data.models : [];
      return CAPABILITY_VIDEO_MODEL_ROWS.map((row) => {
        const related = row.ids.map((id) => models.find((model) => model.id === id)).filter(Boolean);
        const found = related.length > 0;
        const ready = found && related.every((model) => model.ready === true);
        const primary = related[0];
        const missingHints = related.filter((model) => model.ready !== true && model.hint).map((model) => model.hint);
        const sizeLabel = related.map((model) => model.sizeLabel).filter(Boolean)
          .sort((a, b) => String(b).length - String(a).length)[0] || "—";
        const last = testResult && row.test && testResult.action === row.test ? testResult : null;
        return {
          key: row.key,
          label: row.label,
          test: row.test,
          sub: `占用 ${sizeLabel}`,
          note: ready ? row.note : "",
          hint: !ready ? (missingHints[0] || "") : "",
          badges: [{ text: ready ? "就绪" : "未装", tone: ready ? "ok" : "", title: true }],
          trailing: last
            ? [{ kind: "badge", text: last.ok === false ? "失败" : `${last.ms || 0}ms`, tone: last.ok === false ? "bad" : "ok" }]
            : [],
        };
      });
    }

    function capabilityVideoServiceRows(data) {
      const service = (data && data.service) || {};
      const install = service.install || {};
      const info = (data && data.data) || {};
      const migration = info.migration || {};
      const sidecar = service.sidecar || {};
      const ffmpeg = service.ffmpeg || {};
      const installOk = install.pending ? null : install.ok === true;
      const row = (title, sub, badges) => ({ title, sub: sub || "—", badges: badges || [] });
      return [
        row("本地转写服务", sidecar.running
          ? `本地转写${sidecar.ready ? "已就绪" : (sidecar.warming ? "预热中" : "启动中")} · 人声分离${(sidecar.demucs && sidecar.demucs.ready) ? "已就绪" : "未装"}；旧的音乐标签与深度理解仍可在这里兜底`
          : "没在运行；新的听音模型不依赖它（到「听音」页看新栈状态）", [
          { text: sidecar.running ? (sidecar.ready ? "已就绪" : "运行中") : "没在跑", tone: sidecar.running ? "ok" : "", title: true },
        ]),
        row("环境体检", install.pending
          ? "正在后台检查；稍后自动刷新"
          : install.ok === false
            ? `还缺：${(install.failed || []).join(" / ") || install.error || "未知"}`
            : `必需 ${(install.required || []).length} 项 · 最近 ${fmtTime(install.checkedAt) || "—"}`, [
          { text: install.pending ? "体检中" : (installOk ? "就绪" : "缺项"), tone: installOk === null ? "" : (installOk ? "ok" : ""), title: true },
        ]),
        row("本地运行环境", service.python?.ok ? "已就绪" : "缺基础运行环境", [{ text: service.python?.ok ? (service.python.version || "就绪") : "缺" }]),
        row("本地模型", service.install?.ok === true ? "必需模型已齐" : "模型不全（缺什么见上方清单）", [{ text: ffmpeg.ok === true ? "可分析" : "缺视频处理组件" }]),
        row("数据迁移", migration.present
          ? `旧数据已复制留档（复制 ${migration.copied || 0} / 跳过 ${migration.skipped || 0} / 冲突 ${migration.conflicts || 0}）；旧目录保留不删除`
          : "新数据目录不存在时读旧目录；旧目录保留，不删除", [
          { text: migration.present ? "已迁移" : "未迁移", tone: migration.present ? "ok" : "", title: true },
        ]),
        row("谁能调用", "看懂视频只给主循环与 B站 使用；页面只读，不会自己动用模型", [
          { text: "B站", tone: "ok", title: true },
          { text: "主循环", tone: "ok", title: true },
        ]),
      ];
    }

    /**
     * 视频能力页：只负责「读 / 动作 / 轮询 / busy / 把动作结果写回 model」。
     * 结构由 CapabilityPage 按目录输出，这个函数里没有状态卡/设置/列表的 JSX。
     */
    function VideoCapabilityTab({ toast, goTab, initialTab }) {
      const [data, setData] = useState(null);
      const [err, setErr] = useState(null);
      const [loading, setLoading] = useState(true);
      const [busyKeys, setBusyKeys] = useState([]);
      const [lib, setLib] = useState(null);
      const [libErr, setLibErr] = useState(null);
      const [libLoading, setLibLoading] = useState(false);
      const [qaData, setQaData] = useState(null);
      const [qaErr, setQaErr] = useState(null);
      const [qaLoading, setQaLoading] = useState(false);
      const [clipsData, setClipsData] = useState(null);
      const [clipsErr, setClipsErr] = useState(null);
      const [clipsLoading, setClipsLoading] = useState(false);
      const [testResult, setTestResult] = useState(null);
      const [askError, setAskError] = useState(null);
      const [answer, setAnswer] = useState(null);
      const [clipError, setClipError] = useState(null);
      const [clipDone, setClipDone] = useState("");
      const [envCheck, setEnvCheck] = useState(null);
      const mountedRef = useRef(true);
      const dataRef = useRef(null);
      const libRef = useRef(null);
      const libQueryRef = useRef({ q: "", tag: "", collection: "" });
      const libTimerRef = useRef(null);
      const lastTabRef = useRef("");

      const markBusy = (key, active) => {
        setBusyKeys((previous) => (active
          ? [...previous.filter((item) => item !== key), key]
          : previous.filter((item) => item !== key)));
      };

      const load = useCallback(async (silent = false) => {
        if (!silent) setLoading(true);
        try {
          const response = await api("/video");
          if (!mountedRef.current) return;
          dataRef.current = response;
          setData(response);
          setErr(null);
        } catch (error) {
          if (!mountedRef.current) return;
          setErr((error && error.message) || "读不到视频服务状态");
        } finally {
          if (!silent && mountedRef.current) setLoading(false);
        }
      }, []);

      const loadLibrary = useCallback(async (silent = false) => {
        if (!silent) setLibLoading(true);
        try {
          const query = new URLSearchParams();
          const filters = libQueryRef.current || {};
          if (String(filters.q || "").trim()) query.set("q", String(filters.q).trim());
          if (filters.tag) query.set("tag", filters.tag);
          if (filters.collection) query.set("collection", filters.collection);
          const suffix = query.toString() ? `?${query.toString()}` : "";
          const response = await api(`/video/library${suffix}`);
          if (!mountedRef.current) return;
          if (response && response.ok === false) {
            setLibErr({ soft: false, error: response.error || "片库读取失败", hint: response.hint || "看宿主日志；本地文件不会动" });
            setLib(response);
          } else {
            setLib(response);
            libRef.current = response;
            setLibErr(null);
          }
        } catch (error) {
          if (!mountedRef.current) return;
          setLibErr(capabilityVideoSoftError(error, "片库", "本地文件不会动；重启后再点扫描"));
        } finally {
          if (!silent && mountedRef.current) setLibLoading(false);
        }
      }, []);

      const scheduleLibrary = useCallback(() => {
        if (libTimerRef.current && typeof clearTimeout === "function") clearTimeout(libTimerRef.current);
        libTimerRef.current = setTimeout(() => { void loadLibrary(true); }, CAPABILITY_VIDEO_LIBRARY_DEBOUNCE_MS);
      }, [loadLibrary]);

      const loadQa = useCallback(async () => {
        setQaLoading(true);
        try {
          const response = await api("/video", { method: "POST", body: { action: "qa-recent", limit: 5 } });
          if (!mountedRef.current) return;
          if (response && response.ok === false) {
            setQaErr({ soft: false, error: response.error || "最近问答读取失败", hint: response.hint || "看宿主日志" });
          } else {
            setQaData(response);
            setQaErr(null);
          }
        } catch (error) {
          if (!mountedRef.current) return;
          const soft = capabilityVideoSoftError(error, "问答", "试问与新记录会在重启后出现");
          setQaErr(soft);
          const summary = (dataRef.current && dataRef.current.qa) || {};
          const fallback = Array.isArray(summary.recent) ? summary.recent : [];
          if (fallback.length) setQaData({ ok: true, total: summary.n || fallback.length, recent: fallback });
        } finally {
          if (mountedRef.current) setQaLoading(false);
        }
      }, []);

      const loadClips = useCallback(async () => {
        setClipsLoading(true);
        try {
          const response = await api("/video", { method: "POST", body: { action: "clips-list" } });
          if (!mountedRef.current) return;
          if (response && response.ok === false) {
            setClipsErr({ soft: false, error: response.error || "高光列表读取失败", hint: response.hint || "看宿主日志" });
            setClipsData(response);
          } else {
            setClipsData(response);
            setClipsErr(null);
          }
        } catch (error) {
          if (!mountedRef.current) return;
          setClipsErr(capabilityVideoSoftError(error, "高光", "重启后可用；已有片段不会丢"));
        } finally {
          if (mountedRef.current) setClipsLoading(false);
        }
      }, []);

      // 旧页：切到某个页签才读那块；片库页签每次进入都读，并补一次 300ms 防抖读取。
      const handleTab = useCallback((tabId) => {
        const tab = String(tabId || "library");
        lastTabRef.current = tab;
        if (tab === "library") {
          void loadLibrary(false);
          scheduleLibrary();
        } else if (tab === "qa") {
          void loadQa();
        } else if (tab === "clips") {
          void loadClips();
          if (!libRef.current) void loadLibrary(true);
        }
      }, [loadLibrary, loadQa, loadClips, scheduleLibrary]);

      useEffect(() => {
        mountedRef.current = true;
        void load();
        handleTab(initialTab || "library");
        return () => {
          mountedRef.current = false;
          if (libTimerRef.current && typeof clearTimeout === "function") clearTimeout(libTimerRef.current);
        };
      }, [load, handleTab, initialTab]);

      useEffect(() => {
        const timer = setInterval(() => {
          if (typeof document === "undefined" || !document.hidden) void load(true);
        }, CAPABILITY_VIDEO_POLL_MS);
        return () => clearInterval(timer);
      }, [load]);

      // 两处刷新语义不同（同旧页）：列表的「刷新」只重读当前页签的列表；
      // 服务面板的「刷新状态」只重读 GET /video。
      const refresh = async (source) => {
        markBusy("video/refresh", true);
        try {
          if (source === "list") {
            const tab = lastTabRef.current;
            if (tab === "library") await loadLibrary(false);
            else if (tab === "qa") await loadQa();
            else if (tab === "clips") await loadClips();
            else await load(true);
          } else {
            await load(true);
          }
        } finally {
          markBusy("video/refresh", false);
        }
      };

      const onListFilterChange = (_listId, filters) => {
        libQueryRef.current = {
          q: String((filters && filters.q) || ""),
          tag: String((filters && filters.tag) || ""),
          collection: String((filters && filters.collection) || ""),
        };
        scheduleLibrary();
      };

      const releaseLease = async () => {
        markBusy("video/lease", true);
        try {
          const result = await runCapabilityAction("video/lease-release", { payload: {}, entry: CAPABILITY_VIDEO_ENTRY });
          if (!result || result.ok === false) {
            toast?.(`✗ ${(result && result.error) || "没有可释放的租约"}${result && result.hint ? `；${result.hint}` : ""}`);
            return;
          }
          toast?.(`✓ ${(result.data && result.data.message) || "已释放显存租约"}`);
          await load(true);
        } finally {
          markBusy("video/lease", false);
        }
      };

      const dispatch = async (key, payload) => {
        const action = String(key || "").slice(String(key || "").indexOf("/") + 1);
        markBusy(key, true);
        if (action === "ask") { setAskError(null); setAnswer(null); }
        if (action === "clips") { setClipError(null); setClipDone(""); }
        try {
          const result = await runCapabilityAction(key, { payload: payload || {}, entry: CAPABILITY_VIDEO_ENTRY });
          if (!result || result.ok === false) {
            const data = (result && result.data) || {};
            if (data.askError) setAskError(data.askError);
            if (data.clipError) setClipError(data.clipError);
            if (data.envCheck) setEnvCheck(data.envCheck);
            if (data.test) setTestResult(data.test);
            return result;
          }
          const data = result.data || {};
          if (data.askError) setAskError(data.askError);
          if (action === "ask" && data.answer) {
            setAnswer(data.answer);
            await loadQa();
            await load(true);
          }
          if (data.clipError) setClipError(data.clipError);
          if (action === "clips" && data.clipsResult) {
            const resultClips = data.clipsResult;
            const count = Array.isArray(resultClips.clips) ? resultClips.clips.length : 0;
            setClipDone(`已生成 ${count} 段${resultClips.shortFilm ? ` · ${resultClips.note || "片短，段数/时长已收"}` : ""}${resultClips.stats && resultClips.stats.ms ? ` · ${resultClips.stats.ms}ms` : ""}`);
            await loadClips();
          }
          if (data.clipsRemoved) {
            await loadClips();
            await load(true);
          }
          if (action === "test-asr") {
            if (data.test) setTestResult(data.test);
            await load(true);
          }
          if (action === "check-env") {
            if (data.envCheck) setEnvCheck(data.envCheck);
            await load(true);
          }
          if (action === "start-sidecar" || action === "stop-sidecar") await load(true);
          if (action === "settings" && data.config) {
            setData((previous) => (previous
              ? { ...previous, config: data.config, stamps: data.stamps === undefined ? previous.stamps : data.stamps }
              : previous));
            await load(true);
          }
          if (action === "library-scan" || action === "library-add-watch" || action === "library-tag"
            || action === "library-collection" || action === "library-remove") {
            await loadLibrary(true);
          }
          return result;
        } finally {
          markBusy(key, false);
        }
      };

      if (!data && loading) {
        return h("div", { className: "qbw-page qbw-video-page" },
          h("div", { className: "qbw-card" }, h("div", { className: "qbw-hint" }, "正在读观影状态…")));
      }
      if (err && !data) {
        return h("div", { className: "qbw-page qbw-video-page" },
          h("div", { className: "qbw-card" },
            h(ErrorBar, {
              message: err,
              hint: "可能原因：看懂视频要用的本地组件或模型没就绪。先点「重试」；仍失败就到「设置」里查看本地组件状态，或到「听音」页使用新的听音模型。",
              onRetry: () => { if (!loading) load(); },
              retryText: loading ? "读取中…" : "重试",
            })));
      }
      if (!data) {
        return h("div", { className: "qbw-page qbw-video-page" },
          h("div", { className: "qbw-card" },
            h(EmptyState, {
              title: "还没有观影状态",
              when: "点「重试」再读一次；页面只读，不会改任何文件。",
              action: h(Btn, { onClick: () => load() }, "重试"),
            })));
      }

      const config = data.config || {};
      const service = data.service || {};
      const usage = data.usage || {};
      const info = data.data || {};
      const cache = info.cache || {};
      const cacheKnown = info.cache != null && typeof info.cache === "object";
      const cloudUsageKnown = data.cloudUsage != null && typeof data.cloudUsage === "object";
      const cloudUsage = data.cloudUsage || {};
      const asrKeyConfigured = Boolean(config.keys && config.keys.asrCloud && config.keys.asrCloud.configured === true);
      const ollama = (data.gpu && data.gpu.ollama) || {};
      const lease = (data.gpu && data.gpu.lease) || {};
      const loaded = Array.isArray(ollama.loaded) ? ollama.loaded : [];
      const lastOom = (data.gpu && data.gpu.lastOom) || lease.lastOom || null;
      const qaSummary = (data.qa && typeof data.qa === "object") ? data.qa : {};
      const librarySummary = (data.library && typeof data.library === "object") ? data.library : {};
      const items = Array.isArray(lib && lib.items) ? lib.items : [];
      const collections = Array.isArray(lib && lib.collections) ? lib.collections : [];
      const tagSet = new Set();
      for (const item of items) for (const tag of (item.tags || [])) tagSet.add(tag);
      const scanAt = lib && lib.scans && lib.scans.lastAt
        ? fmtTime(new Date(Number(lib.scans.lastAt)).toISOString())
        : "—";
      const localItems = items.filter((item) => item && item.kind === "local");
      const qaRecentRows = capabilityVideoQaRows(qaData, qaSummary);
      const clipList = Array.isArray(clipsData && clipsData.clips) ? clipsData.clips : [];
      const testing = busyKeys.includes("video/test-asr");
      const libraryBusy = busyKeys.some((key) => key.startsWith("video/library") || key === "video/inline");
      const clipBusy = busyKeys.includes("video/clips") || busyKeys.includes("video/clips-remove");
      const sidecar = service.sidecar || {};
      const install = service.install || {};
      const gpuKindLabels = CAPABILITY_VIDEO_GPU_KIND_LABELS;
      const answerMeta = answer
        ? [
          ...(Array.isArray(answer.citations) ? answer.citations : []).map((time) => ({ kind: "badge", text: `[${time}]` })),
          { kind: "text", text: `${answer.model || "模型未知"}${answer.ms ? ` · ${answer.ms}ms` : ""}` },
        ]
        : [];
      const model = {
        ...data,
        ...(data.gpu ? { gpu: { ...data.gpu, lastOom } } : {}),
        videoView: {
          cards: capabilityVideoCards(data),
          libraryRows: capabilityVideoLibraryRows(lib),
          libraryHint: `扫描只读本地片库；删除只进回收站；最近扫描 ${scanAt}`,
          libraryTagOptions: [...tagSet].slice(0, 30).map((tag) => ({ value: tag, label: tag })),
          libraryCollectionOptions: collections.map((collection) => ({ value: collection.name, label: collection.name })),
          libraryBusy,
          libraryLoading: Boolean(libLoading && !items.length),
          libraryError: libErr,
          qaRows: qaRecentRows,
          qaTotalText: `共 ${Number(qaData?.total ?? qaSummary.n) || 0} 条 · 当前只看文字证据`,
          qaLoading: Boolean(qaLoading && !qaRecentRows.length),
          qaError: qaErr,
          qaFrameNote: CAPABILITY_VIDEO_FRAME_NOTE,
          clipRows: capabilityVideoClipRows(clipsData),
          clipSourceOptions: localItems.map((item) => ({ value: item.file || item.id, label: item.title || item.file })),
          clipPickLabel: localItems.length ? "选一部本地片" : "片库没有本地片",
          localCount: localItems.length,
          clipBusy,
          clipLoading: Boolean(clipsLoading && !clipList.length),
          clipsLoading: Boolean(clipsLoading && !clipList.length),
          clipsError: clipsErr,
          clipSourceNote: CAPABILITY_VIDEO_CLIP_SOURCE_NOTE,
          askError,
          answer,
          answerBadges: answer ? [{ text: answer.cached ? "缓存" : "新生成", tone: answer.cached ? "" : "ok" }] : [],
          answerMeta,
          answerNote: answer && Number(answer.usedFrames) === 0 ? CAPABILITY_VIDEO_FRAME_NOTE : "",
          clipError,
          clipDone,
          testSummary: capabilityVideoTestSummary(testResult),
          testing,
          modelRows: capabilityVideoModelRows(data, testResult),
          serviceRows: capabilityVideoServiceRows(data),
          sidecarRunning: Boolean(sidecar.running),
          cloudHint: `默认关闭；云端识别未配置时不会发请求，媒体不会自动上传。${cloudUsageKnown
            ? `已用 ${Number(cloudUsage.calls) || 0} 次 / ${cloudUsage.cnyLabel || "¥0.0000"}`
            : "云端用量：—（接口没回）"}`,
          asrKeyBadge: asrKeyConfigured ? "已配置" : "未配置",
          ollamaHint: ollama.running ? "只读观测：这里有本机模型服务在跑；本页不会加载或卸载它。文字模型请在 DSH 里配置。" : "本机额外模型服务没在跑；看懂视频不依赖它，文字模型请在 DSH 里配置。",
          ollamaBadge: ollama.running ? "运行中" : "没跑",
          ollamaLoadedText: loaded.length
            ? loaded.map((entry) => `${entry.id}${entry.sizeLabel ? ` · ${entry.sizeLabel}` : ""}`).join(" / ")
            : (ollama.running ? "没加载模型" : "—"),
          oomHint: lastOom
            ? `${lastOom.kind ? (gpuKindLabels[lastOom.kind] || "某个能力") : "某个能力"} OOM 后已请求 ComfyUI /free，并按原逻辑降档重试一次`
            : "有记录会显示在这里；显存租约跨能力共用，不影响正常使用",
          oomBadge: lastOom ? "有记录" : "无",
          oomText: lastOom
            ? `${fmtTime(lastOom.at)}${lastOom.kind ? ` · ${gpuKindLabels[lastOom.kind] || lastOom.kind}` : ""}${lastOom.message ? ` · ${String(lastOom.message).slice(0, 60)}` : ""}`
            : "最近没有显存不足记录",
          cacheNote: cacheKnown
            ? `本地转写与理解缓存：${Number(cache.totalFiles ?? cache.files ?? 0)} 个（${cache.totalLabel || cache.label || "0 B"}）。旧缓存只读保留，不删除。`
            : "本地缓存统计暂时读不到；不影响已有片库与问答。",
          usageNote: `今日测试 ${usage.calls || 0} 次 · 失败 ${usage.failures || 0}`,
          envCheck,
          envCheckRows: envCheck
            ? [{
              label: "环境体检结果",
              value: envCheck.ok
                ? `核心就绪 · 必需 ${(envCheck.install && envCheck.install.required ? envCheck.install.required.length : 0)} 项`
                : String(envCheck.error || "体检没通过"),
              hint: envCheck.hint || "",
              badges: [{ text: envCheck.ok ? "就绪" : "缺项", tone: envCheck.ok ? "ok" : "" }],
            }]
            : [],
        },
      };
      return h(CapabilityPage, {
        entry: CAPABILITY_VIDEO_ENTRY,
        model,
        dispatch,
        busy: busyKeys,
        toast,
        onRefresh: refresh,
        onTabChange: handleTab,
        initialTab: initialTab || undefined,
        onListFilterChange,
        onLeaseRelease: releaseLease,
        onNavigate: (tab) => { if (typeof goTab === "function") goTab(tab); },
      });
    }

    /** 兼容 17-app.__pages/渲染分支的旧导出名（函数声明，先声明再导出）；实现只有上面这一份。 */
    function VideoTab(props) {
      return h(VideoCapabilityTab, props);
    }
