/* ============================================================================
 * 02-runtime —— 通用运行时：深拷贝、按路径读写、fetch 封装 `api()`、样式注入、时间/字节格式化。
 * `api()` 是前端唯一出网口：非 2xx 一律抛带 code/hint 的 Error，禁止各处自己 fetch。
 * 本文件由 scripts/build-client.mjs 按文件名顺序拼接生成 lib/client.js，不要单独发布。
 * ========================================================================== */
    const clone = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
    const getPath = (obj, path) => path.reduce((o, k) => (o == null ? undefined : o[k]), obj);
    // 路径既接受 ["night","windows"]，也接受 "night.windows"。
    // 2026-10-24 踩坑：WindowsEditor 传的是字符串，旧 setPath 按字符下标遍历，
    // 生成了 n.i.g.h.t... 这样的垃圾嵌套键——界面看起来"改了但没保存"，
    // 表现就是添加/删除窗口、改时间全部弹回原值。这里统一归一化，避免同类事故。
    const pathKeys = (path) => (Array.isArray(path) ? path : String(path ?? "").split(".")).filter((key) => key !== "");
    const setPath = (obj, path, value) => {
      const keys = pathKeys(path);
      if (!keys.length) return;
      let cur = obj;
      for (let i = 0; i < keys.length - 1; i += 1) {
        const key = keys[i];
        if (cur[key] == null || typeof cur[key] !== "object" || Array.isArray(cur[key])) cur[key] = {};
        cur = cur[key];
      }
      cur[keys[keys.length - 1]] = value;
    };
    const p = (str) => str.split(".");
    const labelize = (str) =>
      String(str)
        .replace(/\./g, " · ")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/_/g, " ");

    async function api(path, options = {}) {
      // P49-R6：`text` = 读纯文本（媒体清单）；`rawBody` = 直接发原始字节（本地视频上传走 apiUpload，
      // 这里只给非 XHR 的小文件/测试用）。除此之外一切仍走 JSON，保持唯一出网口。
      const { text = false, rawBody, body: jsonBody, ...rest } = options;
      const body = rawBody !== undefined ? rawBody : (jsonBody ? JSON.stringify(jsonBody) : undefined);
      const res = await fetch(`${API}${path}`, {
        ...rest,
        headers: {
          accept: text ? "text/plain, application/json" : "application/json",
          ...(jsonBody && rawBody === undefined ? { "content-type": "application/json" } : {}),
          ...(options.headers ?? {}),
        },
        ...(body !== undefined ? { body } : {}),
      });
      if (text) {
        const raw = await res.text();
        if (!res.ok) {
          let data = {};
          try { data = JSON.parse(raw); } catch {}
          const error = new Error(data?.error || `HTTP ${res.status}`);
          error.status = res.status;
          error.code = data?.code || '';
          error.hint = data?.hint || '';
          throw error;
        }
        return raw;
      }
      let data = {};
      try { data = await res.json(); } catch {}
      if (!res.ok) {
        const error = new Error(data?.error || `HTTP ${res.status}`);
        error.status = res.status;
        error.code = data?.code || '';
        error.hint = data?.hint || '';
        error.missing = Array.isArray(data?.missing) ? data.missing : [];
        error.data = data;
        throw error;
      }
      return data;
    }

    // P60-R9：角色之家四页读写都从这里加运行身份 id：GET 用 ?id=，POST 也用同一查询串
    // （后端四个 service 都读 url 的 id）。不在 body 里塞 id：技巧页把 body.id 当技巧书号用，
    // 塞角色 id 会改错对象。四页的对象自 R9 起只有「运行身份」这一个（R8 单指针）。
    function withCharacterId(path, id) {
      const target = String(id ?? "").trim();
      if (!target) return path;
      const sep = String(path).includes("?") ? "&" : "?";
      return `${path}${sep}id=${encodeURIComponent(target)}`;
    }

    /** P49-R6：原始字节上传（需要 onUploadProgress，fetch 拿不到上传进度，所以用 XHR）。
     *  仍然只发到本插件 API，错误契约与 api() 一致（code/hint/status）。 */
    function apiUpload(path, file, { onProgress, headers = {}, timeoutMs = 30 * 60 * 1000 } = {}) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", `${API}${path}`, true);
        xhr.setRequestHeader("accept", "application/json");
        xhr.setRequestHeader("content-type", "application/octet-stream");
        for (const [name, value] of Object.entries(headers)) {
          try { xhr.setRequestHeader(name, value); } catch {}
        }
        xhr.timeout = timeoutMs;
        xhr.upload.onprogress = (event) => {
          if (!onProgress) return;
          onProgress({ loaded: event.loaded, total: event.total, pct: event.lengthComputable && event.total ? Math.round((event.loaded / event.total) * 100) : null });
        };
        xhr.onerror = () => reject(new Error("上传失败：网络中断（检查 DSH 是否还在运行）"));
        xhr.ontimeout = () => reject(new Error("上传超时：文件太大或磁盘太慢"));
        xhr.onload = () => {
          let data = {};
          try { data = JSON.parse(xhr.responseText || "{}"); } catch {}
          if (xhr.status >= 200 && xhr.status < 300) { resolve(data); return; }
          const error = new Error(data?.error || `HTTP ${xhr.status}`);
          error.status = xhr.status;
          error.code = data?.code || "";
          error.hint = data?.hint || "";
          reject(error);
        };
        const body = file instanceof Blob ? file : new Blob([file]);
        xhr.send(body);
      });
    }

    function useStyleOnce() {
      useEffect(() => {
        if (typeof document === "undefined") return;
        if (!document.getElementById(CSS_TAG)) {
          const el = document.createElement("style");
          el.id = CSS_TAG;
          el.textContent = CSS;
          document.head.appendChild(el);
        }
      }, []);
    }

    function fmtTime(iso) {
      if (!iso) return "—";
      try { return new Date(iso).toLocaleString("zh-CN", { hour12: false }); } catch { return iso; }
    }
    function fmtBytes(n) {
      const v = Number(n) || 0;
      if (v > 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`;
      if (v > 1024) return `${(v / 1024).toFixed(1)} KB`;
      return `${v} B`;
    }

