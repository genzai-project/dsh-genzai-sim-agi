/**
 * @file lib/capabilities/audio-cloud.js
 * @role P76-S4 云端听音一主一备（骨架 + 真实接口调用代码）：主 = 阿里云百炼 DashScope qwen3-asr-flash（OpenAI 兼容，沿用旧栈 GENZAI_ASR_KEY 引用）；备 = 火山引擎语音识别大模型 v3 极速版（openspeech.bytedance.com，独立引用 VOLC_ASR_APP_KEY / VOLC_ASR_ACCESS_KEY）。
 * @exports CLOUD_AUDIO_PROVIDERS, CLOUD_AUDIO_PRICING_VERIFIED, cloudAudioStatus, buildDashScopeAsrRequest, parseDashScopeAsrReply, buildVolcengineFlashRequest, parseVolcengineFlashReply, callCloudAudio, cloudAudioManifest
 * @note 当前没有已核实官方价格与已配置凭据：两个适配器都不注册进生产发现（避免 PRICE_UNKNOWN 也能被路由选中），
 *       健康一律 unconfigured（PRICE_UNKNOWN + MISSING_CREDENTIAL），任何直接调用在发请求前抛 CAPABILITY_PRICE_UNKNOWN（零请求）。
 *       价格只能由主人/后续阶段按官方价目核实后经 pricing 参数注入；本文件不含任何编造价格，不读环境变量密钥。
 */
import { createHash, randomUUID } from 'node:crypto';
import { domainError } from './audio-media.js';

export const CLOUD_DASHSCOPE_BASE = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
export const CLOUD_DASHSCOPE_MODEL = 'qwen3-asr-flash';
export const CLOUD_DASHSCOPE_KEY_REF = 'GENZAI_ASR_KEY';
export const CLOUD_VOLC_FLASH_URL = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash';
export const CLOUD_VOLC_RESOURCE_ID = 'volc.bigasr.auc_turbo';
export const CLOUD_AUDIO_MAX_BYTES = 10 * 1024 * 1024; // 单次上传（含 base64 前）上限：10MB
export const CLOUD_AUDIO_TIMEOUT_MS = 60000;

/** 价格是否已核实（官方公开价目页 + 日期）。S4 没有核实任何官方价，恒为空；不要在这里编数字。 */
export const CLOUD_AUDIO_PRICING_VERIFIED = Object.freeze({ dashscope: null, volcengine: null });

export const CLOUD_AUDIO_PROVIDERS = Object.freeze([
  Object.freeze({
    id: 'cloud.aliyun.dashscope', displayName: '阿里云百炼 DashScope 语音转写（云·主）', role: 'primary', vendor: '阿里云百炼',
    origin: 'cloud', billable: true, capability: 'understand_audio', modes: ['auto', 'transcribe'],
    model: CLOUD_DASHSCOPE_MODEL, unit: 'second', currency: 'CNY',
    secrets: [{ ref: CLOUD_DASHSCOPE_KEY_REF, purpose: 'DashScope API Key（只经宿主凭据引用读取，不落日志）', required: true }],
    baseUrl: CLOUD_DASHSCOPE_BASE,
    docs: ['https://help.aliyun.com/zh/model-studio/qwen-asr-api-reference'],
    capabilitiesNote: '语音转写（qwen3-asr-flash，OpenAI 兼容 chat/completions，音频 base64 data URL ≤10MB）。音频/音乐理解与说话人分人未接（待官方规格核实）。',
    privacyNote: '仅在主人显式选择本适配器、已核价并设额度/启用后，才把用户选择的受控音频以 base64 上传；不自动上传聊天媒体。',
  }),
  Object.freeze({
    id: 'cloud.volcengine.audio', displayName: '火山引擎语音识别大模型（云·备）', role: 'backup', vendor: '火山引擎',
    origin: 'cloud', billable: true, capability: 'understand_audio', modes: ['auto', 'transcribe'],
    model: 'bigmodel-auc-turbo', unit: 'second', currency: 'CNY',
    secrets: [
      { ref: 'VOLC_ASR_APP_KEY', purpose: '火山引擎语音应用 App ID（X-Api-App-Key）', required: true },
      { ref: 'VOLC_ASR_ACCESS_KEY', purpose: '火山引擎语音 Access Token（X-Api-Access-Key）', required: true },
    ],
    baseUrl: CLOUD_VOLC_FLASH_URL,
    docs: ['https://www.volcengine.com/docs/6561/1354868'],
    capabilitiesNote: '录音文件识别极速版（v3 flash，16kHz 单声道 wav base64）。请求/回包形状按公开文档写成，未联调；音乐理解/说话人未接。',
    privacyNote: '仅在主人显式选择、已核价并设额度/启用后才上传选定音频；当前缺凭据且价格未知 → 不调用。',
  }),
]);

function sanitizeReason(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/(api[_-]?key|authorization|token|access[_-]?key|secret)\s*[:=]\s*\S+/gi, '$1=[已隐藏]').slice(0, 200);
}

/** 只回布尔：凭据是否已配置（async 函数由宿主注入，绝不读取/返回值）。 */
export async function cloudAudioStatus({ credentialPresence = null, checkedAt = new Date().toISOString() } = {}) {
  const present = async (ref) => {
    try { return typeof credentialPresence === 'function' ? Boolean(await credentialPresence(ref)) : false; } catch { return false; }
  };
  const out = [];
  for (const p of CLOUD_AUDIO_PROVIDERS) {
    const configured = {};
    for (const s of p.secrets) configured[s.ref] = await present(s.ref);
    const allConfigured = p.secrets.every((s) => configured[s.ref] === true);
    const priced = Boolean(CLOUD_AUDIO_PRICING_VERIFIED[p.role === 'primary' ? 'dashscope' : 'volcengine']);
    const reasons = [];
    if (!allConfigured) reasons.push({ code: 'MISSING_CREDENTIAL', hint: `未配置凭据引用 ${p.secrets.map((s) => s.ref).join(' / ')}（只写引用名）` });
    if (!priced) reasons.push({ code: 'PRICE_UNKNOWN', hint: '官方价格未核实，不估价、不调用；请主人核价后再启用' });
    reasons.push({ code: 'CLOUD_NOT_ENABLED', hint: '云端默认停用：需主人显式启用适配器并设置三档额度' });
    out.push({
      id: p.id, displayName: p.displayName, role: p.role, vendor: p.vendor, origin: p.origin, billable: true,
      registered: false, state: 'unconfigured', configured, secrets: p.secrets.map((s) => ({ ref: s.ref, required: s.required, configured: configured[s.ref] === true })),
      units: p.unit, currency: p.currency, pricingKnown: priced, reasons, checkedAt,
      modes: p.modes, model: p.model, capabilitiesNote: p.capabilitiesNote, privacyNote: p.privacyNote,
    });
  }
  return { configuredCount: out.filter((x) => x.secrets.every((s) => s.configured)).length, registeredCount: 0, providers: out };
}

function assertCloudAllowed(provider, pricing) {
  if (!provider) throw domainError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的云端听音适配器');
  if (!pricing || pricing.unitPriceMicros === undefined || !Number.isInteger(pricing.unitPriceMicros) || pricing.unitPriceMicros < 0 || !pricing.priceSource || !pricing.pricedAt) {
    throw domainError('CAPABILITY_PRICE_UNKNOWN', '云端听音官方价格未核实，不估价也不发请求', '请主人核实官方价目并填写价格来源/日期；当前请用本地听音');
  }
  // 价格已核实 + 调用方已持有额度/启用/凭据闸 → 才允许下面的真实请求代码被执行。
  // S4 生产不注册云适配器（CLOUD_AUDIO_PRICING_VERIFIED 为空），所以生产永远到不了这里；测试用注入 fetch 验证请求形状。
  return true;
}

export function buildDashScopeAsrRequest({ wavBuffer, language = 'zh', model = CLOUD_DASHSCOPE_MODEL, enableItn = false } = {}) {
  const b64 = Buffer.from(wavBuffer ?? Buffer.alloc(0)).toString('base64');
  const lang = String(language ?? '').trim();
  const asrOptions = { enable_itn: enableItn === true };
  if (lang && lang !== 'auto') asrOptions.language = lang;
  return {
    model: String(model || CLOUD_DASHSCOPE_MODEL),
    messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:audio/wav;base64,${b64}` } }] }],
    stream: false,
    asr_options: asrOptions,
  };
}

export function parseDashScopeAsrReply(body, { model = CLOUD_DASHSCOPE_MODEL } = {}) {
  if (!body || body.error) return { ok: false, code: 'CAPABILITY_PROVIDER_ERROR', error: '云端转写返回错误', hint: '检查 DashScope 控制台额度/模型权限；云端失败不会静默改本地' };
  const content = body?.choices?.[0]?.message?.content;
  const text = typeof content === 'string' ? content.trim() : '';
  if (!text) return { ok: false, code: 'CAPABILITY_PROVIDER_ERROR', error: '云端转写没有返回文本', hint: '可能音频为空或模型未识别到语音' };
  const annotation = Array.isArray(body?.choices?.[0]?.message?.annotations) ? body.choices[0].message.annotations.find((a) => a && a.language) : null;
  const seconds = Math.max(0, Number(body?.usage?.seconds ?? body?.usage?.audio_seconds ?? 0) || 0);
  return { ok: true, text, ...(annotation?.language ? { language: String(annotation.language) } : {}), source: { engine: 'dashscope', model: String(body?.model || model), family: 'openai-compatible-asr' }, usage: { seconds, unit: 'second' } };
}

export function buildVolcengineFlashRequest({ wavBuffer, uid = 'genzai', modelName = 'bigmodel' } = {}) {
  const b64 = Buffer.from(wavBuffer ?? Buffer.alloc(0)).toString('base64');
  return {
    user: { uid: String(uid || 'genzai').slice(0, 32) },
    audio: { format: 'wav', rate: 16000, bits: 16, channel: 1, codec: 'raw', data: b64 },
    request: { model_name: String(modelName || 'bigmodel'), enable_itn: true, enable_punc: true, show_utterances: true },
  };
}

export function parseVolcengineFlashReply(body, { statusCode = '', model = 'bigmodel-auc-turbo' } = {}) {
  const code = String(statusCode || '');
  if (code && code !== '20000000') return { ok: false, code: 'CAPABILITY_PROVIDER_ERROR', error: `云端转写失败（状态 ${code.slice(0, 16)}）`, hint: '检查火山引擎控制台额度/资源与凭据引用；云端失败不会静默改本地' };
  if (!body || typeof body !== 'object') return { ok: false, code: 'CAPABILITY_PROVIDER_ERROR', error: '云端转写返回不可解析', hint: '稍后重试或看控制台' };
  const result = body.result && typeof body.result === 'object' ? body.result : {};
  let segments = [];
  if (Array.isArray(result.utterances)) {
    segments = result.utterances.map((u) => ({
      startMs: Math.max(0, Number(u?.start_time) || 0), endMs: Math.max(0, Number(u?.end_time) || 0), text: String(u?.text || '').trim(),
    })).filter((s) => s.text);
  }
  const text = String(result.text ?? segments.map((s) => s.text).join('')).trim();
  if (!text) return { ok: false, code: 'CAPABILITY_PROVIDER_ERROR', error: '云端转写没有返回文本', hint: '可能音频为空或未识别到语音' };
  const durationMs = Math.max(0, Number(body?.audio_info?.duration) || 0);
  return { ok: true, text, segments, source: { engine: 'volcengine-openspeech', model, family: 'bigmodel-auc-flash' }, usage: { seconds: durationMs / 1000, unit: 'second' } };
}

/**
 * 真实接口调用代码（默认不可达）：先过价格/凭据闸，零请求拒绝；只有传入已核实 pricing + 已解析 key 时才会 fetch。
 * 本函数在 S4 测试中仅用 spy fetch 验证“零调用”。
 */
export async function callCloudAudio({ providerId, wavBuffer, mime = 'audio/wav', language = 'zh', credential = '', extraCredentials = {}, pricing = null, fetchImpl = globalThis.fetch, timeoutMs = CLOUD_AUDIO_TIMEOUT_MS } = {}) {
  const provider = CLOUD_AUDIO_PROVIDERS.find((p) => p.id === providerId);
  if (!provider) throw domainError('CAPABILITY_ADAPTER_NOT_FOUND', '未知的云端听音适配器');
  // 先过闸：价格未知/未启用一律在读取凭据与发请求之前拒绝（fetch 永不被调用）。
  assertCloudAllowed(provider, pricing);
  const buf = Buffer.isBuffer(wavBuffer) ? wavBuffer : Buffer.from(wavBuffer || []);
  if (!buf.length) throw domainError('CAPABILITY_MEDIA_INVALID', '云端转写需要非空音频');
  if (buf.length > CLOUD_AUDIO_MAX_BYTES) throw domainError('CAPABILITY_MEDIA_INVALID', '音频超过云端单次 10MB 上限', '截短到约 ≤3 分钟 16k wav 再用云端，长音频请用本地');
  if (!credential) throw domainError('CAPABILITY_NOT_CONFIGURED', '云端听音凭据未配置', '请主人配置凭据引用（只写引用名）');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(500, Number(timeoutMs) || CLOUD_AUDIO_TIMEOUT_MS));
  try {
    let url; let headers; let payload;
    if (provider.role === 'primary') {
      url = `${CLOUD_DASHSCOPE_BASE}/chat/completions`;
      headers = { 'content-type': 'application/json', authorization: `Bearer ${credential}` };
      payload = buildDashScopeAsrRequest({ wavBuffer: buf, language });
    } else {
      if (!extraCredentials || !extraCredentials.accessKey) throw domainError('CAPABILITY_NOT_CONFIGURED', '火山引擎语音缺少 X-Api-Access-Key 引用', '请主人配置 VOLC_ASR_APP_KEY / VOLC_ASR_ACCESS_KEY');
      url = CLOUD_VOLC_FLASH_URL;
      headers = { 'content-type': 'application/json', 'X-Api-App-Key': String(credential), 'X-Api-Access-Key': String(extraCredentials.accessKey), 'X-Api-Resource-Id': CLOUD_VOLC_RESOURCE_ID, 'X-Api-Request-Id': randomUUID(), 'X-Api-Sequence': '-1' };
      payload = buildVolcengineFlashRequest({ wavBuffer: buf });
    }
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal, redirect: 'manual' });
    } catch (error) {
      if (error?.name === 'AbortError' || error?.name === 'TimeoutError') throw domainError('CAPABILITY_TIMEOUT', '云端听音请求超时', '检查网络；云端失败不会静默重试，额度按预估保守结算');
      throw domainError('CAPABILITY_UNAVAILABLE', '云端听音不可达', '检查网络/代理；不需要云端时请用本地听音');
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (res.status === 401 || res.status === 403) throw domainError('CAPABILITY_PROVIDER_ERROR', `云端鉴权失败 HTTP ${res.status}`, '请主人检查凭据引用是否正确/过期（只写引用名）');
    if (res.status === 429) throw domainError('CAPABILITY_RATE_LIMITED', '云端限频', '稍后再试或换本地');
    if (res.status === 402 || /quota|insufficient/i.test(String(body?.error?.code || body?.code || ''))) throw domainError('CAPABILITY_QUOTA_EXCEEDED', '云端账户额度不足', '请主人处理账户；不要自动重试');
    if (!res.ok) throw domainError('CAPABILITY_PROVIDER_ERROR', `云端听音失败 HTTP ${res.status}`, '看供应商控制台；原始响应体不外抛，云端失败不静默改本地');
    const parsed = provider.role === 'primary'
      ? parseDashScopeAsrReply(body)
      : parseVolcengineFlashReply(body, { statusCode: res.headers?.get?.('x-api-status-code') ?? '' });
    if (!parsed.ok) throw domainError(parsed.code || 'CAPABILITY_PROVIDER_ERROR', parsed.error, parsed.hint);
    return { ...parsed, provider: providerId, billable: true, bytesUploaded: buf.length, sha256Prefix: createHash('sha256').update(buf).digest('hex').slice(0, 12) };
  } finally { clearTimeout(timer); }
}

/** 仅当传入已核实 pricing 时才生成可注册的付费 manifest；默认（pricing 为 null）返回 null → 不注册进生产发现。 */
export function cloudAudioManifest(providerId, pricing = null) {
  const p = CLOUD_AUDIO_PROVIDERS.find((x) => x.id === providerId);
  if (!p) return null;
  const verified = pricing && Number.isInteger(pricing.unitPriceMicros) && pricing.unitPriceMicros >= 0 && pricing.priceSource && pricing.pricedAt;
  if (!verified) return null;
  return {
    schemaVersion: 1, id: p.id, displayName: p.displayName, version: '1.0.0', kind: 'model', origin: 'cloud',
    provider: { name: p.vendor, vendor: p.vendor, implementation: p.capabilitiesNote, docs: p.docs },
    description: `${p.capabilitiesNote} ${p.privacyNote}`.slice(0, 300),
    capabilities: [{
      id: 'understand_audio', modes: [...p.modes],
      models: [{ id: p.model, label: `${p.model}（${p.vendor}）`, input: ['audio', 'video'], output: ['text'], limits: { maxDurationSec: 180 } }],
      streaming: false, async: true, cancel: 'none',
    }],
    config: { schema: { type: 'object', properties: {}, additionalProperties: false } },
    secrets: p.secrets.map((s) => ({ ...s })),
    access: { callers: ['main'], network: 'cloud', readsLocalFiles: true, uploadsUserMedia: true, externalSend: false, guards: ['life', 'profile', 'selfWork', 'intent'] },
    health: { checks: p.secrets.map((s) => ({ id: `cred-${s.ref.toLowerCase()}`, kind: 'credentials', target: s.ref, hint: `未配置凭据引用 ${s.ref}` })), cacheTtlMs: 5000, fixHint: '云端默认停用；需要主人配置凭据引用、核实官方价格、启用适配器并设置三档额度' },
    cost: { billable: true, unit: p.unit, currency: 'CNY', pricing: [{ model: '*', unit: p.unit, unitPriceMicros: pricing.unitPriceMicros, minChargeMicros: Number.isInteger(pricing.minChargeMicros) ? pricing.minChargeMicros : 0, priceSource: pricing.priceSource, pricedAt: pricing.pricedAt }], estimate: 'upper_bound', unknownPrice: 'deny' },
    tests: { offline: ['scripts/test-audio-cloud.mjs'], liveChecklist: ['S10：主人配置凭据引用、按官方价目核价并设置极小额度后，显式选择云端小样本验证；未核价前不调用'] },
    source: { license: '供应商服务条款（仅调用官方公开 API，不打包任何 SDK/权重）', verifiedAt: null, evidence: ['_work/P76/s4/R11.md'] },
  };
}

export { assertCloudAllowed };
