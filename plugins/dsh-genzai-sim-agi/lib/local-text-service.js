/**
 * @file lib/local-text-service.js
 * @role P76-S3 旧本地文字服务兼容壳：旧 localText 配置/usage 只读兼容；complete 只委托 DSH 本地文字能力，不再启动/驱动 Ollama。
 * @exports createLocalTextService
 * @note 旧 Ollama broker（单队列/自动拉起/云端回退）已停用；不再 spawn 任何进程、不再默认回退付费云。
 *       home_local_text 旧工具经 local-text-api 继续可用，由宿主注入的 delegate 调 DSH Qwen4（来源按 external，仅免费可走）。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LOCAL_TEXT, normalizeLocalTextConfig, normalizeOllamaTags, normalizeSource,
  pickNextJob, priorityFor, rateLimitDecision, resolveTaskModel, timeoutFor,
} from './local-text.js';

const USAGE_FILE = 'local-text-usage.json';

function errorWith(code, message, hint = '', extra = {}) {
  const error = new Error(message);
  error.code = code;
  if (hint) error.hint = hint;
  Object.assign(error, extra);
  return error;
}

function today(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function createLocalTextService({
  stateDir, readUnified, readQqConfig, pluginLog = () => {}, now = Date.now,
  fetchImpl = globalThis.fetch, delegate = null, healthTimeoutMs = 800,
} = {}) {
  if (!stateDir || typeof readUnified !== 'function' || typeof readQqConfig !== 'function') {
    throw new Error('createLocalTextService: 缺少 stateDir/readUnified/readQqConfig');
  }
  const usagePath = path.join(stateDir, USAGE_FILE);
  let delegateFn = typeof delegate === 'function' ? delegate : null;
  let usage = loadUsage();

  function publicConfig() {
    let unified = {};
    let qq = {};
    try { unified = readUnified()?.config ?? {}; } catch {}
    try { qq = readQqConfig()?.config ?? {}; } catch {}
    return normalizeLocalTextConfig(unified?.localText, { roles: qq?.socialV2?.localText?.roles });
  }

  function setDelegate(fn) { delegateFn = typeof fn === 'function' ? fn : null; }

  function loadUsage() {
    try {
      const raw = JSON.parse(fs.readFileSync(usagePath, 'utf8'));
      if (raw?.date === today(now()) && raw.bySource && typeof raw.bySource === 'object') return raw;
    } catch {}
    return { date: today(now()), bySource: {} };
  }

  function usageSnapshot() {
    const out = { date: today(now()), bySource: {}, total: { calls: 0, failures: 0, ms: 0, tokensIn: 0, tokensOut: 0 }, readonly: true };
    const current = loadUsage();
    if (current.date !== out.date) return out;
    for (const [source, raw] of Object.entries(current.bySource || {})) {
      const bucket = {
        calls: Number(raw?.calls) || 0, failures: Number(raw?.failures) || 0, ms: Number(raw?.ms) || 0,
        tokensIn: Number(raw?.tokensIn) || 0, tokensOut: Number(raw?.tokensOut) || 0, lastAt: Number(raw?.lastAt) || 0,
      };
      out.bySource[source] = bucket;
      out.total.calls += bucket.calls; out.total.failures += bucket.failures; out.total.ms += bucket.ms;
      out.total.tokensIn += bucket.tokensIn; out.total.tokensOut += bucket.tokensOut;
    }
    return out;
  }

  /** 兼容读取旧 usage（只读；新的 DSH 文字用量在 capabilities/ledger.jsonl 与 token-budget）。 */
  function usageReadOnly() { return usageSnapshot(); }

  async function getJson(url, timeoutMs) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, Number(timeoutMs) || healthTimeoutMs));
    timer.unref?.();
    try {
      const res = await fetchImpl(url, { signal: controller.signal, headers: { accept: 'application/json' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  /** 只读旧 Ollama 探活（不启动/不拉起/不调用模型）；文字页不再用它做状态卡。 */
  async function status({ force = false } = {}) {
    const config = publicConfig();
    const base = String(config.baseUrl || DEFAULT_LOCAL_TEXT.baseUrl).replace(/\/+$/, '');
    const checkedAt = new Date(now()).toISOString();
    try {
      const ver = await getJson(`${base}/api/version`, healthTimeoutMs);
      let models = [];
      try { models = normalizeOllamaTags(await getJson(`${base}/api/tags`, healthTimeoutMs)); } catch {}
      return {
        readonly: true, legacy: true, installed: false, running: true, version: String(ver?.version ?? ''), baseUrl: base,
        models, loaded: [], error: '', hint: '旧 Ollama 仅只读兼容；文字模型统一在 DSH 配置，不再从文字页同步或切换', checkedAt,
      };
    } catch {
      return {
        readonly: true, legacy: true, installed: false, running: false, version: '', baseUrl: base, models: [], loaded: [],
        error: '旧 Ollama 未连接（只读兼容，不再自动拉起）', hint: '文字模型统一在 DSH 配置；本页不会启动 Ollama', checkedAt,
      };
    }
  }

  function recordUsage(source, { ok, ms, usage: counts }) {
    try {
      const date = today(now());
      usage = loadUsage();
      if (usage.date !== date) usage = { date, bySource: {} };
      const bucket = usage.bySource[source] ?? { calls: 0, failures: 0, ms: 0, tokensIn: 0, tokensOut: 0, lastAt: 0 };
      bucket.calls += 1;
      if (!ok) bucket.failures += 1;
      bucket.ms += Math.max(0, Number(ms) || 0);
      bucket.tokensIn += Math.max(0, Number(counts?.inputTokens) || 0);
      bucket.tokensOut += Math.max(0, Number(counts?.outputTokens) || 0);
      bucket.lastAt = now();
      usage.bySource[source] = bucket;
      const tmp = `${usagePath}.${process.pid}.tmp`;
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify(usage, null, 2)}\n`, 'utf8');
      fs.renameSync(tmp, usagePath);
    } catch {}
  }

  /**
   * 旧 home_local_text / local-text-api 兼容入口：现在只委托 DSH 文字能力（生产注入 delegate → Qwen4 受控通道）。
   * 失败直接抛出带 code/hint 的可解释错误，不回退 Ollama、不自动转付费云。
   */
  async function complete({ source, text, system = '', model = '', maxTokens = 256, temperature = 0.2, task = '' } = {}) {
    const key = normalizeSource(source);
    if (!key) throw errorWith('LOCAL_TEXT_SOURCE', `未知调用来源：${source || '(空)'}`, '旧调用来源只支持 task/main/work/qq/bili');
    const prompt = String(text ?? '').trim();
    if (!prompt) throw errorWith('LOCAL_TEXT_EMPTY_INPUT', '交给文字模型的文字是空的');
    if (!delegateFn) {
      throw errorWith('LOCAL_TEXT_MIGRATED', '旧本地文字入口已迁移到 DSH 文字模型，但当前没有接入委托', '请重启 DSH 让文字能力重新装配；不会启动旧 Ollama broker');
    }
    const started = now();
    try {
      const result = await delegateFn({
        source: key, task: String(task || ''), system: String(system || ''), text: prompt,
        maxTokens: Math.max(1, Math.min(200000, Math.round(Number(maxTokens) || 256))),
        temperature: Math.min(2, Math.max(0, Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2)),
        model: String(model || ''),
      });
      const out = {
        text: String(result?.text ?? ''), model: String(result?.model || ''), usage: result?.usage || null,
        ms: Math.max(0, now() - started), ...(result?.taskId ? { taskId: result.taskId } : {}), readonly: false,
      };
      recordUsage(key, { ok: true, ms: out.ms, usage: out.usage });
      return out;
    } catch (error) {
      const ms = Math.max(0, now() - started);
      recordUsage(key, { ok: false, ms, usage: null });
      throw errorWith(error?.code || 'LOCAL_TEXT_FAILED', String(error?.message || '文字模型调用失败').slice(0, 240), String(error?.hint || '请到文字页查看 DSH 模型状态').slice(0, 240));
    }
  }

  async function test({ model = '' } = {}) {
    const started = now();
    const result = await complete({ source: 'task', text: '只回复：本地模型正常', maxTokens: 48, model, temperature: 0 });
    return { ok: true, model: result.model, ms: now() - started, text: result.text };
  }

  /** 旧 Ollama 启动路径已停用：不 spawn、不结束/启动任何进程。 */
  async function ensureService() {
    throw errorWith('LOCAL_TEXT_LEGACY_RETIRED', '旧 Ollama 自动启动/保活已停用', '文字模型统一在 DSH 配置；Qwen4 启动由主人在维护窗口处理');
  }
  async function startService() { return ensureService(); }

  function resolveForTask(task, installed = []) { return resolveTaskModel(publicConfig(), task, installed); }
  function queueSnapshot() { return { running: null, pending: 0, readonly: true }; }
  function dispose() {}

  return {
    complete, status, test, ensureService, startService, publicConfig, usage: usageReadOnly,
    queue: queueSnapshot, resolveForTask, dispose, setDelegate,
    _legacy: true, priorityFor, pickNextJob, rateLimitDecision, timeoutFor,
  };
}
