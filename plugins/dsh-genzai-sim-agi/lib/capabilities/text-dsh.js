/**
 * @file lib/capabilities/text-dsh.js
 * @role P76-FIX-S1 文字真源：只读 DSH llm 模型目录/默认选择，提供 Qwen4 / 本机 Ollama 只读健康探测与文字适配器 hooks。
 * @exports QWEN4_PROVIDER, QWEN4_MODEL, QWEN4_ADAPTER_ID, QWEN4_BASE_URL, OLLAMA_PROVIDER, OLLAMA_ADAPTER_ID, OLLAMA_BASE_URL,
 *          providerKind, createDshTextSource, createDshTextHooks, collectDshStream,
 *          normalizeAssignments, validateAssignmentsAgainstCatalog, resolveAssignment, adapterIdForDshModel
 * @note DSH 是模型目录唯一真源：这里不存目录副本，不读 profile YAML 当目录，不调用收费接口，
 *       不启动任何本机服务；健康探测只读 127.0.0.1:18200/v1/models 与 127.0.0.1:11434/api/tags（短超时）。
 *       P76-FIX-S1：DeepSeek 统一到 deepseek-official；旧 genzai-* 分系统路由名只作读取兼容（归一为 deepseek-official）；
 *       DSH 目录里 live 的 Ollama 模型恢复为本地免费可分配（不再标 legacy-local 只读）。
 */
import {
  DEFAULT_TEXT_PROVIDER, OLLAMA_PROVIDER, isLegacyTextProvider, isHiddenTextProvider, canonicalTextProvider,
} from '../../../../src/capabilities/text-providers.js';

export const QWEN4_PROVIDER = 'qwen4-kvmem';
export const QWEN4_MODEL = 'kvmem-polystrata-qwen4';
export const QWEN4_ADAPTER_ID = 'local.dsh.qwen4';
export const QWEN4_BASE_URL = 'http://127.0.0.1:18200/v1';
export const OLLAMA_ADAPTER_ID = 'local.dsh.ollama';
export const OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
export { OLLAMA_PROVIDER, DEFAULT_TEXT_PROVIDER };

export const TEXT_ASSIGNMENT_ROLES = Object.freeze(['main', 'work', 'qq', 'wechat', 'bili', 'paint', 'pet']);
export const TEXT_BACKGROUND_TASKS = Object.freeze(['title', 'card', 'cardExtract', 'persona', 'petChat', 'consolidation']);

const TASK_TO_ASSIGNMENT = Object.freeze({
  title: 'title', memoryTitle: 'title',
  card: 'card', characterCard: 'card', characterCardRefresh: 'card',
  cardExtract: 'cardExtract',
  persona: 'persona', personaSplit: 'persona',
  petChat: 'petChat',
  consolidation: 'consolidation', memoryConsolidation: 'consolidation',
});

export function backgroundTaskKey(task) {
  const key = String(task || '').trim();
  return TASK_TO_ASSIGNMENT[key] || 'card';
}

/**
 * DSH provider route 的展示分类；只用于分组/决定受控调用路径，不替代 DSH 目录。
 * local：本机免费（Qwen4、DSH 里配置的 Ollama）；legacy-alias：旧 genzai-* 内部路由别名（不进页面列表/下拉，读取时归一为 deepseek-official）；
 * cloud：其它 DSH 云端提供方（未核价前只展示、不自动调用）。
 */
export function providerKind(providerId) {
  const id = String(providerId || '').trim();
  if (id === QWEN4_PROVIDER) return 'local';
  if (id === OLLAMA_PROVIDER) return 'local';
  if (isLegacyTextProvider(id) || isHiddenTextProvider(id)) return 'legacy-alias';
  return 'cloud';
}

function cleanSelection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const provider = String(raw.provider || '').trim();
  const model = String(raw.model || '').trim();
  if (!provider || !model) return null;
  const effort = String(raw.reasoningEffort || '').trim();
  return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
}

function modelInfo(raw, resolved) {
  const info = resolved && typeof resolved === 'object' ? resolved : {};
  const base = raw && typeof raw === 'object' ? raw : {};
  const inputModalities = Array.isArray(info.inputModalities) ? [...info.inputModalities]
    : (Array.isArray(base.inputModalities) ? [...base.inputModalities] : null);
  const efforts = Array.isArray(info.reasoning?.efforts)
    ? info.reasoning.efforts.map((e) => ({ id: String(e?.id || ''), name: String(e?.name || e?.id || '') })).filter((e) => e.id)
    : [];
  const ctxWin = Number(info.context?.contextWindow ?? base.contextWindow ?? NaN);
  const maxTokens = Number(info.defaultMaxTokens ?? base.maxTokens ?? NaN);
  return {
    provider: String(base.provider || info.provider || ''),
    id: String(base.id || info.id || '').trim(),
    name: String(info.name || base.name || base.id || '').trim(),
    description: String(info.description || base.description || '').slice(0, 300),
    inputModalities,
    contextWindow: Number.isFinite(ctxWin) && ctxWin > 0 ? ctxWin : null,
    maxTokens: Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : null,
    reasoningEfforts: efforts,
    defaultEffort: info.reasoning?.defaultEffort ? String(info.reasoning.defaultEffort) : null,
  };
}

function safeProbeHint(code) {
  if (code === 'QWEN4_AUTH_FAILED') return 'Qwen4 端口可达，但只读模型接口拒绝了未带凭据的探测；请检查 DSH 里的 Qwen4 提供方配置';
  if (code === 'QWEN4_NOT_READY') return 'Qwen4 端口有响应，但模型服务还没就绪；稍后点“重新检测”或请主人手动启动';
  return 'Qwen4 已配置但本地服务未连接（127.0.0.1:18200）；真正调用 Qwen4 时项目受控启动器会按需启动，也可在文字页手动启动或切回其它可用模型';
}

function safeOllamaHint(code) {
  if (code === 'OLLAMA_NOT_READY') return 'Ollama 端口有响应，但服务还没就绪；稍后点“重新检测”，或确认 Ollama 已启动完成';
  if (code === 'OLLAMA_MODEL_MISSING') return 'Ollama 已连接，但本机没有这个模型；请先在 Ollama 里准备该模型，或换一个本地模型';
  return '本机 Ollama 服务未连接（127.0.0.1:11434）；请主人启动 Ollama 后点“重新检测”，或切回其它可用模型；不会自动改用付费云';
}

/**
 * DSH 真源读取器。所有目录值来自 ctx.get('llm')/agentDefaultModel；缺失/异常如实返回不可用。
 * @param {{ctx:object, now?:Function, pluginLog?:Function, cacheTtlMs?:number, probeQwen4?:Function, probeOllama?:Function, fetchImpl?:Function, timeoutMs?:number}} options
 */
export function createDshTextSource({
  ctx, now = Date.now, pluginLog = () => {}, cacheTtlMs = 1500, probeQwen4: probeOverride = null, probeOllama: ollamaOverride = null,
  fetchImpl = globalThis.fetch, timeoutMs = 900,
} = {}) {
  let cache = null;
  let inflight = null;

  function getLlm() {
    try { return ctx?.get?.('llm') || null; } catch { return null; }
  }

  function readSelection() {
    try {
      const service = ctx?.get?.('agentDefaultModel');
      const value = service && typeof service.currentSelection === 'function' ? service.currentSelection() : null;
      return cleanSelection(value);
    } catch { return null; }
  }

  async function defaultProbe() {
    if (typeof fetchImpl !== 'function') return { ok: false, reachable: false, reasonCode: 'QWEN4_NOT_CONNECTED', hint: safeProbeHint('QWEN4_NOT_CONNECTED') };
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(50, Number(timeoutMs) || 900));
    timer.unref?.();
    try {
      const res = await fetchImpl(`${QWEN4_BASE_URL}/models`, {
        method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal, redirect: 'manual',
      });
      const status = Number(res?.status) || 0;
      if (status === 401 || status === 403) {
        // 端口和 HTTP 服务都已可达；认证由 DSH 提供方配置（本探测不带认证头、不读密钥）。
        // 可达即不冒充“未连接”，真正调用失败时由 DSH stream 的 AUTH 错误经统一错误码回报。
        return { ok: true, reachable: true, status, models: [], authProtected: true };
      }
      if (!res?.ok) {
        return { ok: false, reachable: true, status, reasonCode: 'QWEN4_NOT_READY', hint: safeProbeHint('QWEN4_NOT_READY') };
      }
      let models = [];
      try {
        const body = await res.json();
        models = Array.isArray(body?.data) ? body.data.map((m) => String(m?.id || '')).filter(Boolean) : [];
      } catch {}
      return { ok: true, reachable: true, status, models };
    } catch {
      return { ok: false, reachable: false, reasonCode: 'QWEN4_NOT_CONNECTED', hint: safeProbeHint('QWEN4_NOT_CONNECTED') };
    } finally {
      clearTimeout(timer);
    }
  }

  async function probeQwen4() {
    try {
      if (typeof probeOverride === 'function') {
        const value = await probeOverride();
        if (value && typeof value === 'object' && typeof value.ok === 'boolean') {
          return {
            ok: value.ok, reachable: value.reachable !== false, status: Number(value.status) || 0,
            models: Array.isArray(value.models) ? value.models.map(String) : [],
            ...(value.ok ? {} : {
              reasonCode: String(value.reasonCode || 'QWEN4_NOT_CONNECTED'),
              hint: String(value.hint || safeProbeHint(String(value.reasonCode || 'QWEN4_NOT_CONNECTED'))).slice(0, 220),
            }),
          };
        }
      }
    } catch { /* 探针异常 = 未连接，不透传异常文本 */ }
    return defaultProbe();
  }

  async function defaultOllamaProbe() {
    if (typeof fetchImpl !== 'function') return { ok: false, reachable: false, status: 0, models: [], reasonCode: 'OLLAMA_NOT_CONNECTED', hint: safeOllamaHint('OLLAMA_NOT_CONNECTED') };
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, Math.max(50, Number(timeoutMs) || 900));
    timer.unref?.();
    try {
      const res = await fetchImpl(`${OLLAMA_BASE_URL}/api/tags`, { method: 'GET', headers: { accept: 'application/json' }, signal: controller.signal, redirect: 'manual' });
      const status = Number(res?.status) || 0;
      if (!res?.ok) return { ok: false, reachable: true, status, models: [], reasonCode: 'OLLAMA_NOT_READY', hint: safeOllamaHint('OLLAMA_NOT_READY') };
      let models = [];
      try {
        const body = await res.json();
        models = Array.isArray(body?.models) ? body.models.map((m) => String(m?.name || m?.model || m?.id || '')).filter(Boolean) : [];
      } catch {}
      return { ok: true, reachable: true, status, models };
    } catch {
      return { ok: false, reachable: false, status: 0, models: [], reasonCode: 'OLLAMA_NOT_CONNECTED', hint: safeOllamaHint('OLLAMA_NOT_CONNECTED') };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 只读探测本机 Ollama（127.0.0.1:11434/api/tags）；不启动服务、不发模型请求。 */
  async function probeOllama() {
    try {
      if (typeof ollamaOverride === 'function') {
        const value = await ollamaOverride();
        if (value && typeof value === 'object' && typeof value.ok === 'boolean') {
          return {
            ok: value.ok === true, reachable: value.reachable !== false, status: Number(value.status) || 0,
            models: Array.isArray(value.models) ? value.models.map(String) : [],
            ...(value.ok === true ? {} : {
              reasonCode: String(value.reasonCode || 'OLLAMA_NOT_CONNECTED'),
              hint: String(value.hint || safeOllamaHint(String(value.reasonCode || 'OLLAMA_NOT_CONNECTED'))).slice(0, 220),
            }),
          };
        }
      }
    } catch { /* 探针异常 = 未连接，不透传异常文本 */ }
    return defaultOllamaProbe();
  }

  async function buildCatalog() {
    const checkedAt = new Date(now()).toISOString();
    const selection = readSelection();
    const llm = getLlm();
    if (!llm || typeof llm.stream !== 'function' || typeof llm.listProviders !== 'function') {
      return {
        ok: false, code: 'DSH_TEXT_UNAVAILABLE', error: 'DSH 模型服务不可用', hint: '请确认 DSH 的 llm 服务已加载；页面不会用旧 Ollama 目录替代',
        providers: [], models: [], default: selection, checkedAt,
      };
    }
    let liveRaw;
    try { liveRaw = await llm.listProviders(); } catch { liveRaw = null; }
    if (!Array.isArray(liveRaw)) {
      return {
        ok: false, code: 'DSH_TEXT_UNAVAILABLE', error: '读不到 DSH 模型目录', hint: '稍后重试；或到 DSH 模型设置确认 llm 服务已加载',
        providers: [], models: [], default: selection, checkedAt,
      };
    }
    let configurableRaw = [];
    if (typeof llm.listConfigurableProviders === 'function') {
      try { const v = await llm.listConfigurableProviders(); if (Array.isArray(v)) configurableRaw = v; } catch {}
    }
    const providers = [];
    const byId = new Map();
    for (const raw of liveRaw) {
      const id = String(raw?.id || raw?.provider || '').trim();
      if (!id || byId.has(id)) continue;
      const name = String(raw?.name || raw?.displayName || id).trim();
      const entry = {
        id, name, displayName: name, kind: providerKind(id), live: true, configurable: false, declared: false,
        settingsNs: '', defaultBaseURL: '', state: 'live', reason: null, models: [],
      };
      byId.set(id, entry); providers.push(entry);
    }
    for (const raw of configurableRaw) {
      const id = String(raw?.provider || raw?.id || '').trim();
      if (!id) continue;
      let entry = byId.get(id);
      if (!entry) {
        entry = {
          id, name: String(raw?.displayName || id).trim(), displayName: String(raw?.displayName || id).trim(),
          kind: providerKind(id), live: false, configurable: true, declared: raw?.declared === true,
          settingsNs: String(raw?.settingsNs || ''), defaultBaseURL: String(raw?.defaultBaseURL || ''),
          state: 'unconfigured', reason: { code: 'DSH_PROVIDER_DORMANT', hint: 'DSH 已声明这个提供方，但当前没有激活；请到 DSH 模型设置里完成配置' }, models: [],
        };
        byId.set(id, entry); providers.push(entry);
      } else {
        entry.configurable = true; entry.declared = raw?.declared === true;
        entry.settingsNs = String(raw?.settingsNs || '');
        if (raw?.displayName && (!entry.name || entry.name === id)) { entry.name = String(raw.displayName); entry.displayName = entry.name; }
      }
      if (raw?.error) { entry.state = 'error'; entry.reason = { code: 'DSH_PROVIDER_CONFIG_ERROR', hint: 'DSH 报告这个提供方的配置有问题；请到 DSH 模型设置里修正' }; }
    }
    const models = [];
    for (const entry of providers) {
      if (!entry.live) continue;
      if (typeof llm.listModels !== 'function') {
        entry.state = 'error';
        entry.reason = { code: 'DSH_MODEL_CATALOG_UNSUPPORTED', hint: '当前 DSH 版本没有 models 目录接口，文字页不会臆造模型清单' };
        continue;
      }
      let rawModels;
      try { rawModels = await llm.listModels(entry.id); } catch {
        entry.state = 'error';
        entry.reason = { code: 'DSH_MODEL_CATALOG_FAILED', hint: 'DSH 没返回这个提供方的模型目录；稍后点“重新检测”' };
        continue;
      }
      if (!Array.isArray(rawModels)) {
        entry.state = 'error';
        entry.reason = { code: 'DSH_MODEL_CATALOG_FAILED', hint: 'DSH 返回的模型目录格式不对；未展示任何假模型' };
        continue;
      }
      for (const raw of rawModels) {
        const id = String(raw?.id || '').trim();
        if (!id) continue;
        const inputModalities = Array.isArray(raw?.inputModalities) ? raw.inputModalities : null;
        if (inputModalities && !inputModalities.includes('text')) continue;
        let resolved = null;
        if (typeof llm.resolveModelInfo === 'function') {
          try { resolved = await llm.resolveModelInfo(entry.id, id); } catch { resolved = null; }
        }
        const item = modelInfo({ ...raw, provider: raw?.provider || entry.id }, resolved);
        if (!item.provider) item.provider = entry.id;
        if (!item.id) item.id = id;
        models.push(item);
        entry.models.push(item);
      }
    }
    return { ok: true, providers, models, default: selection, checkedAt };
  }

  async function readCatalog({ force = false } = {}) {
    const at = now();
    if (!force && cache && at - cache.at < cacheTtlMs) return cache.value;
    if (!force && inflight) return inflight;
    const run = (async () => {
      let value;
      try { value = await buildCatalog(); } catch (error) {
        try { pluginLog(`[text-dsh] 读取 DSH 模型目录失败（${String(error?.code || error?.name || 'error')}）`); } catch {}
        value = {
          ok: false, code: 'DSH_TEXT_UNAVAILABLE', error: '读不到 DSH 模型目录', hint: '稍后重试；或到 DSH 模型设置确认 llm 服务已加载',
          providers: [], models: [], default: readSelection(), checkedAt: new Date(now()).toISOString(),
        };
      }
      cache = { at: now(), value };
      return value;
    })();
    inflight = run;
    try { return await run; } finally { if (inflight === run) inflight = null; }
  }

  /** 同步窥视最近一次读到的目录/默认；仅用于旧调用者的同步展示（resolveModel 等），不触发网络/服务。 */
  function peek() {
    return { catalog: cache?.value || null, selection: readSelection() };
  }

  function invalidate() { cache = null; inflight = null; }

  /** 从 DSH 目录找精确模型；不猜、不读旧配置。 */
  async function findModel(provider, model, opts = {}) {
    const cat = await readCatalog(opts);
    if (!cat.ok) return null;
    return cat.models.find((m) => m.provider === provider && m.id === model) || null;
  }

  function subscribe() {
    if (typeof ctx?.on !== 'function') return () => {};
    const offs = [];
    for (const event of ['llm/models-updated', 'llm/adapters-updated']) {
      try {
        const off = ctx.on(event, () => invalidate());
        if (typeof off === 'function') offs.push(off);
      } catch {}
    }
    return () => { for (const off of offs) { try { off(); } catch {} } };
  }

  return { readCatalog, peek, invalidate, probeQwen4, probeOllama, findModel, readSelection, subscribe };
}

function hookError(code, message, hint) {
  const error = new Error(message || code);
  error.code = code;
  if (hint) error.hint = hint;
  try { Object.defineProperty(error, '__capability', { value: true, enumerable: false }); } catch { error.__capability = true; }
  return error;
}

function mapDshFailure(rawCode, fallbackMessage) {
  const raw = String(rawCode || '').toUpperCase();
  if (['RATE_LIMIT', 'RATE_LIMITED', 'TOO_MANY_REQUESTS', '429'].includes(raw)) return ['CAPABILITY_RATE_LIMITED', 'DSH 模型服务限频，稍后再试或换本地可用项'];
  if (['QUOTA', 'ACCOUNT_QUOTA', 'QUOTA_EXCEEDED', 'INSUFFICIENT_QUOTA', '402'].includes(raw)) return ['CAPABILITY_QUOTA_EXCEEDED', 'DSH 提供方账户额度不足；请主人处理账户余额/配额，不要重试'];
  if (['MISSING_CREDENTIAL', 'AUTH', 'INVALID_CREDENTIAL', '401', '403'].includes(raw)) return ['CAPABILITY_NOT_CONFIGURED', 'DSH 提供方凭据未配置或验证失败；请到 DSH 设置检查凭据引用'];
  if (['CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST', '400'].includes(raw)) return ['CAPABILITY_INVALID_ARGS', '输入超过模型上下文或参数不被接受；请缩短输入/调整参数'];
  if (['TIMEOUT', 'ETIMEDOUT'].includes(raw)) return ['CAPABILITY_TIMEOUT', '模型调用超时；稍后重试或换本地可用项'];
  if (['ABORTED', 'ABORTERROR', 'ABORT_ERR', 'CANCELLED', 'CANCELED'].includes(raw)) return ['CAPABILITY_CANCELLED', '模型调用已取消'];
  if (['NO_ADAPTER', 'MODEL_NOT_FOUND', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EHOSTUNREACH', 'EAI_AGAIN'].includes(raw)) return ['CAPABILITY_UNAVAILABLE', 'DSH 里找不到可用的模型路由或本地服务未连接；请检查提供方/本地服务，或在文字页切回可用模型'];
  return ['CAPABILITY_PROVIDER_ERROR', fallbackMessage || '模型调用失败；请稍后重试或在文字页切换模型'];
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (...keys) => {
    for (const key of keys) {
      const n = Number(raw[key]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return undefined;
  };
  const inputTokens = pick('inputTokens', 'promptTokens', 'input_tokens', 'prompt_tokens');
  const outputTokens = pick('outputTokens', 'completionTokens', 'output_tokens', 'completion_tokens');
  const cachedTokens = pick('cachedTokens', 'cacheReadTokens', 'cache_read_input_tokens');
  const out = {};
  if (inputTokens !== undefined) out.inputTokens = inputTokens;
  if (outputTokens !== undefined) out.outputTokens = outputTokens;
  if (cachedTokens !== undefined) out.cachedTokens = cachedTokens;
  return Object.keys(out).length ? out : null;
}

/** 消费 DSH llm.stream 的 chunk，返回文本/用量；失败抛带统一 code 的 hookError（不携带原始异常/密钥）。 */
export async function collectDshStream(stream) {
  let text = '';
  let usage = null;
  let finishKind = 'stop';
  for await (const chunk of stream || []) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
    else if (chunk.type === 'usage') { const u = normalizeUsage(chunk.usage); if (u) usage = { ...(usage || {}), ...u }; }
    else if (chunk.type === 'finish') {
      const kind = String(chunk.reason?.kind || 'stop');
      finishKind = kind;
      if (kind === 'error' || kind === 'aborted') {
        const failure = chunk.reason?.failure || {};
        const mapped = mapDshFailure(failure.code || kind);
        throw hookError(mapped[0], mapped[1]);
      }
    }
  }
  if (!text.trim()) throw hookError('CAPABILITY_PROVIDER_ERROR', '模型没有返回内容；可能被截断或只在思考里用了 token，请调大输出上限或稍后重试');
  return { text, usage, finishKind };
}

/** 组装 DSH llm.stream 的 GenerateOptions（不改变 messages 正文）。 */
export function buildStreamOptions({ provider, model, params, reasoningEffort, signal }) {
  const p = params || {};
  const messages = Array.isArray(p.messages) && p.messages.length
    ? p.messages.map((m) => ({ role: m.role, content: [{ type: 'text', text: String(m.content || '') }] }))
    : [{ role: 'user', content: [{ type: 'text', text: String(p.prompt || '') }] }];
  const system = String(p.system || '');
  const effort = reasoningEffort || p.effort || '';
  return {
    provider, model, system: p.json === true && system ? `${system}\n只输出一个合法 JSON 对象，不要 Markdown 或解释。` : system, messages,
    ...(Number.isInteger(p.maxTokens) ? { maxTokens: p.maxTokens } : {}),
    ...(typeof p.temperature === 'number' ? { temperature: p.temperature } : {}),
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(signal ? { signal } : {}),
  };
}

/**
 * 文字适配器 hooks（DshTextHooks）：健康只读、估价/结算/执行走同一份 S2 契约。
 * Qwen4 用 billable:false；测试可用 billable:true + 虚构 pricePerTokenMicros 验证付费闸（生产不填假价）。
 */
export function createDshTextHooks({
  ctx, textSource, provider, model, billable = false, pricePerTokenMicros = null, hookLog = () => {},
} = {}) {
  const isQwen4 = provider === QWEN4_PROVIDER && model === QWEN4_MODEL;
  const isOllama = canonicalTextProvider(provider) === OLLAMA_PROVIDER;
  async function health() {
    const cat = textSource ? await textSource.readCatalog({ force: false }) : null;
    if (!cat || !cat.ok) {
      return { state: 'unavailable', reasons: [{ code: 'DSH_TEXT_UNAVAILABLE', hint: 'DSH 模型服务不可用；读不到真实模型目录，文字页不会退回旧 Ollama 目录' }] };
    }
    // 适配器级 hooks（model 为空）只要求 DSH 目录里该提供方至少有一个真实模型；具体模型在调用时按上下文核对。
    const entry = model
      ? cat.models.find((m) => m.provider === provider && m.id === model)
      : (cat.models || []).find((m) => m.provider === provider);
    if (!entry) {
      return { state: 'unconfigured', reasons: [{ code: 'MODEL_NOT_IN_DSH', hint: model ? `DSH 模型目录里没有 ${provider}/${model}；请先在 DSH 里配置该提供方与模型` : `DSH 模型目录里没有 ${provider} 提供方的模型；请先在 DSH 里配置该提供方与模型` }] };
    }
    if (isQwen4) {
      const probe = await textSource.probeQwen4();
      if (probe.ok) return { state: 'ready', reasons: [] };
      return { state: 'unavailable', reasons: [{ code: probe.reasonCode || 'QWEN4_NOT_CONNECTED', hint: probe.hint || safeProbeHint('QWEN4_NOT_CONNECTED') }] };
    }
    if (isOllama) {
      if (typeof textSource.probeOllama !== 'function') {
        return { state: 'unavailable', reasons: [{ code: 'OLLAMA_NOT_CONNECTED', hint: safeOllamaHint('OLLAMA_NOT_CONNECTED') }] };
      }
      const probe = await textSource.probeOllama();
      if (!probe.ok) {
        return { state: 'unavailable', reasons: [{ code: probe.reasonCode || 'OLLAMA_NOT_CONNECTED', hint: probe.hint || safeOllamaHint('OLLAMA_NOT_CONNECTED') }] };
      }
      // 服务可达但 Ollama 自己没列出这个模型 → 如实说缺模型，不冒充 ready。
      if (model && Array.isArray(probe.models) && probe.models.length > 0 && !probe.models.includes(model)) {
        return { state: 'unavailable', reasons: [{ code: 'OLLAMA_MODEL_MISSING', hint: safeOllamaHint('OLLAMA_MODEL_MISSING') }] };
      }
      return { state: 'ready', reasons: [] };
    }
    return { state: 'ready', reasons: [] };
  }
  const inputChars = (params) => {
    const p = params || {};
    let n = typeof p.prompt === 'string' ? p.prompt.length : 0;
    if (typeof p.system === 'string') n += p.system.length;
    if (Array.isArray(p.messages)) for (const m of p.messages) n += String(m?.content || '').length;
    return n;
  };
  async function estimate({ params } = {}) {
    if (!billable) return { ok: true, quantity: 1, unit: 'request', estimateMicros: 0 };
    if (!Number.isSafeInteger(pricePerTokenMicros) || pricePerTokenMicros < 0) {
      return { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN', hint: '付费文字价格未核实；核对官方价目并更新 manifest 前不调用' };
    }
    const maxTokens = Number.isInteger(params?.maxTokens) ? params.maxTokens : 1024;
    // 输入上限按“字符数≈token 上界”的保守估法，仅测试/已核价 manifest 使用；真实价格由后续核价阶段填。
    const quantity = Math.max(1, inputChars(params) + maxTokens);
    const estimateMicros = quantity * pricePerTokenMicros;
    if (!Number.isSafeInteger(estimateMicros)) return { ok: false, code: 'CAPABILITY_PRICE_UNKNOWN', hint: '估价溢出，拒绝调用' };
    return { ok: true, quantity, unit: 'token', estimateMicros };
  }
  async function execute(hookCtx) {
    const llm = ctx?.get?.('llm');
    if (!llm || typeof llm.stream !== 'function') throw hookError('CAPABILITY_UNAVAILABLE', 'DSH 模型服务不可用');
    // 适配器级 hooks（如 local.dsh.ollama，一个适配器对应 DSH 目录里的多个模型）由调用上下文给出本次 model；缺省回退闭包模型。
    const targetModel = String(hookCtx?.model || model || '').trim();
    if (!targetModel) throw hookError('CAPABILITY_INVALID_ARGS', '缺少要调用的模型 id');
    if (isOllama && textSource) {
      // DSH 实时目录里没有的 ollama 模型一律拒绝（不编造模型，也不改用付费云）。
      const cat = await textSource.readCatalog({ force: false });
      const inCatalog = cat?.ok === true && (cat.models || []).some((m) => m.provider === OLLAMA_PROVIDER && m.id === targetModel);
      if (!inCatalog) throw hookError('CAPABILITY_NOT_CONFIGURED', `DSH 当前模型目录里没有 ollama/${targetModel}；请到文字页从真实目录选择，不会改用付费云`);
    }
    let result;
    try {
      const opts = buildStreamOptions({ provider, model: targetModel, params: hookCtx.params, signal: hookCtx.signal });
      result = await collectDshStream(llm.stream(opts));
    } catch (error) {
      if (error?.__capability === true) throw error;
      const mapped = mapDshFailure(error?.code || error?.name);
      throw hookError(mapped[0], mapped[1]);
    }
    try { hookLog(`完成（${provider}/${targetModel}，${result.usage ? `${result.usage.inputTokens || 0}+${result.usage.outputTokens || 0}` : '用量未报告'} tokens）`); } catch {}
    return {
      status: 'succeeded',
      result: {
        text: result.text,
        finishReason: result.finishKind === 'length' ? 'length' : (result.finishKind === 'refused' ? 'refused' : 'stop'),
        ...(result.usage ? { usage: result.usage } : {}),
      },
      providerUsage: result.usage,
    };
  }
  async function settle({ task, outcome, result, providerUsage } = {}) {
    const usage = providerUsage || result?.usage || null;
    const tokens = Number(usage?.inputTokens || 0) + Number(usage?.outputTokens || 0);
    if (!billable) return { ok: true, quantity: tokens || 1, unit: 'request', settledMicros: 0, unverified: false };
    if (!Number.isSafeInteger(pricePerTokenMicros) || pricePerTokenMicros < 0) {
      return { ok: true, quantity: tokens || 1, unit: 'token', settledMicros: Number(task?.estimateMicros) || 0, unverified: true };
    }
    if (outcome && outcome !== 'success' && !tokens) {
      return { ok: true, quantity: Number(task?.estimateMicros / pricePerTokenMicros) || 1, unit: 'token', settledMicros: Number(task?.estimateMicros) || 0, unverified: true };
    }
    const quantity = Math.max(1, tokens);
    return { ok: true, quantity, unit: 'token', settledMicros: quantity * pricePerTokenMicros, unverified: !tokens };
  }
  return { health, estimate, execute, settle };
}

/** 宽松归一 textAssignments：只保留已知角色/后台键；值 'default' 或 {provider,model,reasoningEffort?}。 */
export function normalizeAssignments(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  const clean = (v) => {
    if (v === 'default' || v === null || v === undefined) return 'default';
    if (typeof v !== 'object' || Array.isArray(v)) return null;
    // 旧 genzai-* 分系统路由名读取时归一为 deepseek-official（只读兼容；新写入不再出现旧名）。
    const provider = canonicalTextProvider(v.provider);
    const model = String(v.model || '').trim();
    if (!provider || !model) return null;
    const effort = String(v.reasoningEffort || '').trim();
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
  };
  for (const role of TEXT_ASSIGNMENT_ROLES) {
    if (raw?.[role] === undefined) continue;
    const v = clean(input[role]);
    if (v !== null && v !== 'default') out[role] = v;
  }
  if (input.background && typeof input.background === 'object' && !Array.isArray(input.background)) {
    const bg = {};
    for (const task of TEXT_BACKGROUND_TASKS) {
      if (input.background[task] === undefined) continue;
      const v = clean(input.background[task]);
      if (v !== null && v !== 'default') bg[task] = v;
    }
    if (Object.keys(bg).length) out.background = bg;
  }
  return out;
}

/**
 * 解析一个槽位最终目标：
 * - 显式分配（非 default）→ 该 provider/model（不因不可用而偷偷换）；
 * - 后台任务未显式分配 → 本地 Qwen4（若 DSH 目录有）→ DSH 默认；
 * - 其他角色未显式分配 → 跟随 DSH 默认（不写死旧值）。
 * 返回 { provider, model, reasoningEffort?, source:'assignment'|'local-free-default'|'dsh-default'|'none' }。
 */
export function resolveAssignment(preferences, { role = '', task = '', catalog = null } = {}) {
  const assignments = normalizeAssignments(preferences?.textAssignments || {});
  let raw;
  let source = 'assignment';
  if (role === 'background' || task) {
    const key = backgroundTaskKey(task);
    raw = assignments.background?.[key];
    if (!raw) {
      const cat = catalog && catalog.ok !== false ? catalog : null;
      const hasQwen = Boolean(cat?.models?.some((m) => m.provider === QWEN4_PROVIDER && m.id === QWEN4_MODEL));
      if (hasQwen) return { provider: QWEN4_PROVIDER, model: QWEN4_MODEL, source: 'local-free-default' };
      source = 'dsh-default';
    }
  } else {
    raw = assignments[role];
    if (!raw) source = 'dsh-default';
  }
  if (raw && typeof raw === 'object') return { ...raw, provider: canonicalTextProvider(raw.provider), source };
  const fallback = cleanSelection(catalog?.default);
  if (fallback) return { ...fallback, source: source === 'assignment' ? 'dsh-default' : source };
  return null;
}

/**
 * 校验偏好里的显式分配是否都落在 DSH 真实目录；返回人话问题数组（空=通过）。
 * 旧 genzai-* 提供方名按只读兼容归一为 deepseek-official 再校验（等价于自动改写）；
 * DSH 目录里 live 的 Ollama 模型可正常分配（本地免费），不在目录里才拒绝。
 */
export function validateAssignmentsAgainstCatalog(assignments, catalog) {
  const problems = [];
  if (!catalog || catalog.ok !== true) return ['DSH 模型目录暂时不可用，无法校验文字分配'];
  const models = Array.isArray(catalog.models) ? catalog.models : [];
  const check = (slot, value) => {
    if (!value || value === 'default' || typeof value !== 'object') return;
    const provider = canonicalTextProvider(value.provider);
    const model = String(value.model || '').trim();
    if (!provider || !model) { problems.push(`${slot}: 必须给出 provider 和 model，或填 default`); return; }
    const hit = models.find((m) => m.provider === provider && m.id === model);
    if (!hit) { problems.push(`${slot}: DSH 当前模型目录里没有 ${provider}/${model}`); return; }
    const effort = String(value.reasoningEffort || '').trim();
    if (effort && Array.isArray(hit.reasoningEfforts)) {
      if (!hit.reasoningEfforts.length) {
        problems.push(`${slot}: ${model} 不支持思考强度 reasoningEffort（请留空）`);
      } else {
        const allowed = hit.reasoningEfforts.map((e) => (typeof e === 'string' ? e : e.id));
        if (!allowed.includes(effort)) problems.push(`${slot}: ${model} 不支持 reasoningEffort=${effort}（可用：${allowed.join('/')}）`);
      }
    }
  };
  for (const role of TEXT_ASSIGNMENT_ROLES) if (assignments?.[role] !== undefined) check(`textAssignments.${role}`, assignments[role]);
  if (assignments?.background && typeof assignments.background === 'object') {
    for (const task of TEXT_BACKGROUND_TASKS) if (assignments.background[task] !== undefined) check(`textAssignments.background.${task}`, assignments.background[task]);
  }
  return problems;
}

/**
 * DSH provider/model → 已注册文字适配器 id。
 * - Qwen4 → local.dsh.qwen4（模型必须在 manifest 声明里）；
 * - Ollama → local.dsh.ollama：本地免费、模型以 DSH 实时目录为准（manifest 声明了常用模型，dynamicModels=true 允许目录里新增的模型）；
 * - 其它（cloud 未核价/旧别名）→ null，不进入受控调用。
 */
export function adapterIdForDshModel(registry, provider, model) {
  if (!registry || typeof registry.candidates !== 'function') return null;
  const pid = canonicalTextProvider(provider);
  const candidates = registry.candidates({ capability: 'text', mode: 'default' });
  for (const entry of candidates) {
    const cap = (entry.manifest.capabilities || []).find((c) => c.id === 'text');
    if (!cap) continue;
    const declared = (cap.models || []).some((m) => m.id === model);
    if (entry.manifest.id === QWEN4_ADAPTER_ID) {
      if (declared && pid === QWEN4_PROVIDER) return entry.manifest.id;
      continue;
    }
    if (entry.manifest.id === OLLAMA_ADAPTER_ID) {
      const impl = String(entry.manifest.provider?.implementation || '');
      if ((declared || (cap.dynamicModels === true && model)) && (impl === `dsh:${OLLAMA_PROVIDER}` || entry.manifest.provider?.name === OLLAMA_PROVIDER) && pid === OLLAMA_PROVIDER) return entry.manifest.id;
      continue;
    }
    if (!declared) continue;
    // 其它适配器：manifest.provider.implementation 约定写成 "dsh:<provider>" 或与 adapter id 片段对应。
    const impl = String(entry.manifest.provider?.implementation || '');
    if (impl === `dsh:${pid}` || entry.manifest.provider?.name === pid) return entry.manifest.id;
  }
  return null;
}
