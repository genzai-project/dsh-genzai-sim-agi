/**
 * @file lib/paint-gateway.js
 * @role 无界工作台网关客户端：健康/工作流/文生图/改图/放大/下载成片
 * @exports createPaintGateway, normalizeWorkflow, normalizeWorkflows, mapPaintGatewayError
 * @note 只走 127.0.0.1/localhost；不读用户配置、不写文件（下载由 service 落盘）。
 *       网关的图片接口用 multipart 字段 image0..n；response_format=url 避免 base64 撑内存。
 */
import { paintError } from './paint.js';

function cleanBase(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

function isAbort(error) {
  return error?.name === 'AbortError' || /aborted|abort/i.test(String(error?.message ?? ''));
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

/** 网关错误正文可能是字符串、{message}、{error:{message}} 或任意对象。 */
function errorText(value, fallback = '') {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    if (typeof value.message === 'string' && value.message) return value.message;
    if (typeof value.error === 'string' && value.error) return value.error;
    if (value.error && typeof value.error === 'object') return errorText(value.error, fallback);
    try { return JSON.stringify(value).slice(0, 300); } catch {}
  }
  return fallback;
}

/** 网关 `/api/workflows` 单条 → 统一结构。 */
export function normalizeWorkflow(entry = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const id = String(entry.id ?? '').trim();
  if (!id) return null;
  const availability = entry.availability && typeof entry.availability === 'object' ? entry.availability : {};
  const variantsRaw = entry.variants;
  const variants = Array.isArray(variantsRaw)
    ? variantsRaw.map((item) => String(item ?? '').trim()).filter(Boolean)
    : (variantsRaw && typeof variantsRaw === 'object' ? Object.keys(variantsRaw) : []);
  return {
    id,
    name: String(entry.name ?? id),
    label: String(entry.label ?? entry.name ?? id),
    type: String(entry.type ?? (entry.category === 'upscale' ? 'image' : '')),
    category: String(entry.category ?? ''),
    description: String(entry.description ?? ''),
    hidden: entry.hidden === true || entry.enabled === false,
    available: availability.available !== undefined ? availability.available === true : entry.available !== false,
    problems: asArray(availability.problems ?? entry.problems)
      .map((item) => errorText(item, ''))
      .filter(Boolean),
    variants,
    defaultMode: String(entry.defaultMode ?? ''),
    variantLabels: entry.variantLabels && typeof entry.variantLabels === 'object' ? entry.variantLabels : {},
  };
}

export function normalizeWorkflows(data) {
  const list = Array.isArray(data?.workflows) ? data.workflows : (Array.isArray(data) ? data : []);
  return list.map(normalizeWorkflow).filter(Boolean);
}

function normalizeImageResponse(data) {
  const files = [];
  for (const item of asArray(data?.data)) {
    if (item?.url) files.push({ url: String(item.url), b64: '', mime: String(item.mimeType ?? 'image/png') });
    else if (item?.b64_json) files.push({ url: '', b64: String(item.b64_json), mime: String(item.mimeType ?? 'image/png') });
  }
  return { files, seed: Number(data?.seed) || 0, created: Number(data?.created) || 0 };
}

/** 网关错误 → 稳定 code；服务层再决定是否重试。 */
export function mapPaintGatewayError(error) {
  // PAINT_GATEWAY_HTTP 的正文可能还带着 OOM/超时关键词，继续往下归类；
  // 其他已经是稳定 code 的错误原样返回。
  if (error?.code && String(error.code).startsWith('PAINT_') && error.code !== 'PAINT_GATEWAY_HTTP') return error;
  const message = String(error?.message ?? error ?? '未知错误');
  if (isAbort(error) || /timed?\s*out|timeout/i.test(message)) {
    return paintError('PAINT_TIMEOUT', '画画超时了', 'ComfyUI 可能还在忙；稍后再试，或把分辨率降一档');
  }
  if (/Node ['"].+['"] not found|custom node|缺少节点|may not be installed/i.test(message)) {
    return paintError('PAINT_MISSING_NODE', '缺自定义节点，工作流出不来', '到无界工作台资源中心装缺失节点，重启 ComfyUI 后重试');
  }
  if (/缺少模型|missing model|model.*not found/i.test(message)) {
    return paintError('PAINT_MISSING_MODEL', '缺模型，工作流出不来', '到无界工作台资源中心装模型，重启 ComfyUI 后重试');
  }
  if (/out of memory|cuda|oom|allocation|显存/i.test(message)) {
    return paintError('PAINT_OOM', '显存不够，出图失败', '降分辨率/步数后重试；8GB 显存建议长边 768，别连发');
  }
  if (/ECONNREFUSED|fetch failed|ENOTFOUND|socket hang up|connect/i.test(message)) {
    return paintError('PAINT_GATEWAY_DOWN', '连不上无界工作台网关', '打开无界工作台，或在画画页点「启动服务」');
  }
  return paintError('PAINT_GENERATION_FAILED', `出图失败：${message.slice(0, 240)}`, '看网关/ComfyUI 日志；缺模型时到资源中心装');
}

export function createPaintGateway({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('createPaintGateway: fetch 不可用');

  async function requestJson(baseUrl, pathname, {
    method = 'GET', body = null, headers = {}, timeoutMs = 10000, signal = null,
  } = {}) {
    const url = `${cleanBase(baseUrl)}${pathname}`;
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 10000));
    const onAbort = () => { try { controller.abort(); } catch {} };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      const res = await fetchImpl(url, {
        method,
        headers: { accept: 'application/json', ...(body !== null ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === null ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        let code = '';
        try {
          const parsed = await res.json();
          code = String(parsed?.code ?? '');
          detail = errorText(parsed?.error || parsed?.message || parsed, detail);
        } catch {
          try { detail = String(await res.text()).slice(0, 300); } catch {}
        }
        throw paintError(
          code && code.startsWith('PAINT_') ? code : 'PAINT_GATEWAY_HTTP',
          detail.slice(0, 300),
          res.status === 404 ? '工作流/模型不存在；到画画页看可用工作流' : '看网关日志；缺模型时到资源中心补装',
          { status: res.status, gatewayCode: code, url },
        );
      }
      return await res.json();
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_') && error.code !== 'PAINT_GATEWAY_HTTP') throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
    }
  }

  async function health(baseUrl, { timeoutMs = 5000 } = {}) {
    const startedAt = now();
    try {
      const data = await requestJson(baseUrl, '/health', { timeoutMs });
      return {
        ok: true,
        url: cleanBase(baseUrl),
        latencyMs: now() - startedAt,
        comfy: {
          ok: data?.comfy?.reachable === true,
          url: String(data?.comfy?.url ?? ''),
        },
        workflows: { count: Number(data?.workflows?.count) || 0 },
        setup: data?.setup && typeof data.setup === 'object' ? data.setup : {},
        version: String(data?.version ?? ''),
        raw: data,
      };
    } catch (error) {
      const mapped = mapPaintGatewayError(error);
      return {
        ok: false, url: cleanBase(baseUrl), latencyMs: now() - startedAt,
        comfy: { ok: false, url: '' }, workflows: { count: 0 }, setup: {},
        code: mapped.code, error: mapped.message, hint: mapped.hint || '',
      };
    }
  }

  /**
   * P53-R11：OOM 后让 ComfyUI 卸载模型/清缓存（POST /free）。
   * 直接打 ComfyUI 地址（不是网关）：`{unload_models:true, free_memory:true}`；
   * 失败不抛给业务（返回 ok:false），由画画服务继续走原有降档重试。
   */
  async function free(baseUrl, { timeoutMs = 8000 } = {}) {
    const startedAt = now();
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 8000));
    try {
      const res = await fetchImpl(`${cleanBase(baseUrl)}/free`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
        signal: controller.signal,
      });
      let text = '';
      try { text = String(await res.text()).slice(0, 300); } catch {}
      if (!res.ok) {
        return { ok: false, status: res.status, ms: now() - startedAt, error: text || `HTTP ${res.status}` };
      }
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch {}
      return { ok: true, status: res.status, ms: now() - startedAt, body };
    } catch (error) {
      return { ok: false, status: 0, ms: now() - startedAt, error: String(error?.message || error).slice(0, 300) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function setupStatus(baseUrl, { timeoutMs = 8000 } = {}) {
    const data = await requestJson(baseUrl, '/api/setup/status', { timeoutMs });
    return {
      ok: data?.ok !== false,
      status: data?.status && typeof data.status === 'object' ? data.status : {},
      comfyUrl: String(data?.comfyUrl ?? ''),
      revision: Number(data?.revision) || 0,
    };
  }

  async function workflows(baseUrl, { timeoutMs = 8000 } = {}) {
    const [data, setup] = await Promise.all([
      requestJson(baseUrl, '/api/workflows', { timeoutMs }),
      setupStatus(baseUrl, { timeoutMs }).catch(() => null),
    ]);
    const list = normalizeWorkflows(data);
    const byId = new Map(asArray(setup?.status?.workflows)
      .filter((item) => item && typeof item === 'object' && item.id)
      .map((item) => [String(item.id), item]));
    // `/api/workflows` 只说“文件在”；真正能不能跑要看 setup 扫描（模型/节点/运行库）。
    // 缺模型时不能把 MOSS 当首选，否则第一次出图必失败。
    return list.map((item) => {
      const real = byId.get(item.id);
      if (!real) return item;
      const problems = asArray(real.problems).map((p) => errorText(p, '').trim()).filter(Boolean);
      const realVariants = real.variants && typeof real.variants === 'object'
        ? Object.entries(real.variants).filter(([, value]) => value?.available === true).map(([key]) => key)
        : [];
      return {
        ...item,
        available: real.available === true,
        variants: realVariants.length ? realVariants : item.variants,
        problems: problems.length ? problems : item.problems,
      };
    });
  }

  async function generate(baseUrl, {
    model, prompt, negative = '', size = '', count = 1, seed = 0, params = {}, timeoutMs = 600000,
  } = {}) {
    const body = {
      model: String(model ?? ''), prompt: String(prompt ?? ''),
      response_format: 'url',
    };
    if (negative) body.negative = String(negative);
    if (size) body.size = String(size);
    if (Number(count) > 0) body.n = Math.max(1, Math.min(8, Math.round(Number(count))));
    if (Number(seed) > 0) body.seed = Math.round(Number(seed));
    if (params && typeof params === 'object') body.params = params;
    const data = await requestJson(baseUrl, '/v1/images/generations', { method: 'POST', body, timeoutMs });
    return normalizeImageResponse(data);
  }

  async function postForm(baseUrl, pathname, form, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 600000));
    try {
      const res = await fetchImpl(`${cleanBase(baseUrl)}${pathname}`, {
        method: 'POST', body: form, signal: controller.signal,
      });
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        let code = '';
        try {
          const parsed = await res.json();
          code = String(parsed?.code ?? '');
          detail = errorText(parsed?.error || parsed?.message || parsed, detail);
        } catch {
          try { detail = String(await res.text()).slice(0, 300); } catch {}
        }
        throw paintError('PAINT_GATEWAY_HTTP', detail.slice(0, 300), '看网关日志；工作流/模型不可用时到画画页切换', {
          status: res.status, gatewayCode: code, url: pathname,
        });
      }
      return normalizeImageResponse(await res.json());
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_') && error.code !== 'PAINT_GATEWAY_HTTP') throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function edit(baseUrl, {
    model, prompt, negative = '', mode = '', images = [], size = '', count = 1, seed = 0, params = {}, timeoutMs = 600000,
  } = {}) {
    const form = new FormData();
    form.append('model', String(model ?? ''));
    form.append('prompt', String(prompt ?? ''));
    form.append('response_format', 'url');
    if (negative) form.append('negative', String(negative));
    if (mode) form.append('mode', String(mode));
    if (size) form.append('size', String(size));
    if (Number(count) > 0) form.append('n', String(Math.max(1, Math.min(8, Math.round(Number(count))))));
    if (Number(seed) > 0) form.append('seed', String(Math.round(Number(seed))));
    if (params && typeof params === 'object') form.append('params', JSON.stringify(params));
    asArray(images).forEach((image, index) => {
      const buffer = Buffer.isBuffer(image?.buffer) ? image.buffer : Buffer.from(image?.buffer ?? []);
      const blob = new Blob([buffer], { type: image?.mime || 'image/png' });
      form.append(`image${index}`, blob, String(image?.filename ?? `image${index}.png`));
    });
    return postForm(baseUrl, '/v1/images/edits', form, timeoutMs);
  }

  async function upscale(baseUrl, {
    model, image, params = {}, timeoutMs = 600000,
  } = {}) {
    const form = new FormData();
    form.append('model', String(model ?? 'image-esrgan-upscale'));
    form.append('response_format', 'url');
    if (params && typeof params === 'object') form.append('params', JSON.stringify(params));
    const buffer = Buffer.isBuffer(image?.buffer) ? image.buffer : Buffer.from(image?.buffer ?? []);
    const blob = new Blob([buffer], { type: image?.mime || 'image/png' });
    form.append('image0', blob, String(image?.filename ?? 'image.png'));
    return postForm(baseUrl, '/v1/images/upscale', form, timeoutMs);
  }

  async function download(url, { timeoutMs = 120000 } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 120000));
    try {
      const res = await fetchImpl(String(url), { signal: controller.signal });
      if (!res.ok) throw paintError('PAINT_DOWNLOAD', `成片下载失败（HTTP ${res.status}）`, '网关可能在重启；稍后重试');
      const arrayBuffer = await res.arrayBuffer();
      return {
        buffer: Buffer.from(arrayBuffer),
        mime: String(res.headers?.get?.('content-type') || 'image/png').split(';')[0].trim(),
      };
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_')) throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  function videoTask(data) {
    return {
      id: String(data?.id || ''),
      status: String(data?.status || ''),
      progress: Number(data?.progress) || 0,
      steps: data?.steps && typeof data.steps === 'object'
        ? { step: Number(data.steps.step) || 0, total: Number(data.steps.total) || 0 }
        : null,
      url: String(data?.url || ''),
      error: data?.error?.message ? String(data.error.message) : '',
      raw: data,
    };
  }

  async function createVideo(baseUrl, {
    model, prompt, negative = '', size = '832x480', seconds = 3, seed = 0, params = {}, image = null, timeoutMs = 60000,
  } = {}) {
    const form = new FormData();
    form.append('model', String(model ?? ''));
    form.append('prompt', String(prompt ?? ''));
    if (negative) form.append('negative', String(negative));
    form.append('seconds', String(seconds));
    form.append('size', String(size));
    if (Number(seed) > 0) form.append('seed', String(Math.round(Number(seed))));
    if (params && typeof params === 'object') form.append('params', JSON.stringify(params));
    if (image?.buffer) {
      form.append('image', new Blob([image.buffer], { type: image.mime || 'image/png' }), String(image.filename || 'image.png'));
    }
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 60000));
    try {
      const res = await fetchImpl(`${cleanBase(baseUrl)}/v1/videos`, { method: 'POST', body: form, signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw paintError(
          data?.code ? `PAINT_VIDEO_${String(data.code).toUpperCase()}` : 'PAINT_VIDEO_CREATE',
          errorText(data?.error || data?.message || data, `视频任务创建失败（HTTP ${res.status}）`),
          '看网关/ComfyUI 日志；视频工作流/模型不可用时到画画页看状态',
        );
      }
      return videoTask(data);
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_')) throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function getVideo(baseUrl, id, { timeoutMs = 15000 } = {}) {
    const taskId = String(id ?? '').trim();
    if (!taskId) throw paintError('PAINT_VIDEO_NOT_FOUND', '视频任务 id 缺失', '重新提交一次');
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 15000));
    try {
      const res = await fetchImpl(`${cleanBase(baseUrl)}/v1/videos/${encodeURIComponent(taskId)}`, { signal: controller.signal });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw paintError(
          'PAINT_VIDEO_NOT_FOUND',
          errorText(data?.error || data?.message || data, `视频任务不存在（HTTP ${res.status}）`),
          '网关可能重启过；重新提交一次',
        );
      }
      return videoTask(data);
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_')) throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function downloadVideo(baseUrl, id, url = '', { timeoutMs = 120000 } = {}) {
    const target = url
      ? new URL(String(url), `${cleanBase(baseUrl)}/`).toString()
      : `${cleanBase(baseUrl)}/v1/videos/${encodeURIComponent(String(id))}/content`;
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 120000));
    try {
      const res = await fetchImpl(target, { signal: controller.signal });
      if (!res.ok) {
        throw paintError('PAINT_VIDEO_DOWNLOAD', `视频下载失败（HTTP ${res.status}）`, '网关可能在重启；稍后重试');
      }
      const buffer = Buffer.from(await res.arrayBuffer());
      const mime = String(res.headers?.get?.('content-type') || 'video/mp4').split(';')[0].trim();
      return { buffer, mime };
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_')) throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async function song(baseUrl, {
    tags, lyrics = '', instrumental = true, duration = 60, bpm = 120,
    language = 'zh', keyscale = '', gender = '', seed = 0, precision = 'fast',
    timeoutMs = 15 * 60 * 1000,
  } = {}) {
    const body = {
      tags: String(tags ?? ''), lyrics: String(lyrics ?? ''),
      instrumental: instrumental !== false,
      duration: Math.round(Number(duration) || 60),
      bpm: Math.round(Number(bpm) || 120),
      language: String(language || 'zh'),
      precision: String(precision || 'fast'),
      seed: Number(seed) > 0 ? Math.round(Number(seed)) : undefined,
      response_format: 'b64_json',
    };
    if (keyscale) body.keyscale = String(keyscale);
    if (gender) body.gender = String(gender);
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(1000, Number(timeoutMs) || 900000));
    try {
      const res = await fetchImpl(`${cleanBase(baseUrl)}/v1/audio/song`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const type = String(res.headers?.get?.('content-type') || '');
      if (!res.ok) {
        let data = {};
        try { data = await res.json(); } catch {}
        throw paintError(
          data?.code ? `PAINT_MUSIC_${String(data.code).toUpperCase()}` : 'PAINT_MUSIC_FAILED',
          errorText(data?.error || data?.message || data, `音乐生成失败（HTTP ${res.status}）`),
          '看网关/ComfyUI 日志；ACE-Step 工作流/模型缺失时到无界工作台资源中心确认后再试',
        );
      }
      let buffer;
      let mime = 'audio/flac';
      // P80-S5：网关用 X-Audio-Engine 告诉我们这首歌到底是 ACE-Step 还是 YuE2 回退出的（作品库不再一律写 yue2）。
      const engine = String(res.headers?.get?.('x-audio-engine') || '').trim().slice(0, 40);
      if (type.includes('json')) {
        const data = await res.json().catch(() => ({}));
        const b64 = data?.data?.[0]?.b64_json;
        if (!b64) throw paintError('PAINT_MUSIC_EMPTY', '音乐接口没有返回音频', '换短一点/纯音乐再试');
        buffer = Buffer.from(b64, 'base64');
        mime = String(data?.data?.[0]?.mimeType || mime);
      } else {
        buffer = Buffer.from(await res.arrayBuffer());
        mime = type.split(';')[0].trim() || mime;
      }
      if (!buffer?.length) throw paintError('PAINT_MUSIC_EMPTY', '音乐是空的', '换短一点/纯音乐再试');
      return { buffer, mime, ...(engine ? { engine } : {}) };
    } catch (error) {
      if (error?.code && String(error.code).startsWith('PAINT_')) throw error;
      throw mapPaintGatewayError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  return { health, setupStatus, workflows, generate, edit, upscale, download, createVideo, getVideo, downloadVideo, song, free };
}
