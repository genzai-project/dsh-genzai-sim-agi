/**
 * @file src/capabilities/params.js
 * @role 统一入口参数（home_capability）与各能力 params 的严格校验、MediaInput 策略校验、模型上限校验（纯函数）。
 * @exports validateToolArgs, validateCapabilityParams, validateMediaPolicy, validateModelLimits,
 *          validateMediaInput, canonicalJson, ADAPTER_ID_RE, TASK_ID_RE, IDEMPOTENCY_KEY_RE, PARAM_SPECS
 * @note 未知字段一律拒绝（不静默忽略）；`origin/owner/token/budget/...` 不在任何允许字段里。
 */
import { MODEL_CAPABILITIES, CAPABILITY_MODES } from './constants.js';
import { makeError, looksLikeSecret } from './result.js';

export const ADAPTER_ID_RE = /^[a-z][a-z0-9]*(\.[a-z0-9][a-z0-9_-]*){1,4}$/;
export const TASK_ID_RE = /^cap_[A-Za-z0-9_-]{8,48}$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,80}$/;
const MEDIA_REF_ID_RE = /^med_[A-Za-z0-9_-]{4,64}$/;

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function byteLength(s) {
  try { return new TextEncoder().encode(String(s)).length; } catch { return String(s).length * 3; }
}

/** 稳定序列化（键排序）——用于参数摘要/清单哈希，不含随机性/时间。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value === undefined ? null : value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

// ── MediaInput ────────────────────────────────────────────────────────────────

function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^(fc|fd|fe80|ff)/i.test(h) && h.includes(':')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
  }
  return false;
}

/**
 * 纯结构校验 MediaInput（不碰文件系统；真实路径根校验在宿主 service 里做）。
 * @returns {{ok:true, input:object}|{ok:false, error:object}}
 */
export function validateMediaInput(input, path = 'input') {
  const bad = (why) => ({ ok: false, error: makeError('CAPABILITY_MEDIA_INVALID', { message: `${path}: ${why}`, details: { field: path } }) });
  if (!isPlainObject(input)) return bad('媒体输入必须是对象');
  const kind = input.kind;
  const keys = Object.keys(input);
  if (kind === 'mediaRef') {
    if (keys.some((k) => !['kind', 'id'].includes(k))) return bad('mediaRef 含未知字段');
    if (typeof input.id !== 'string' || !MEDIA_REF_ID_RE.test(input.id)) return bad('mediaRef.id 形状不合法');
    return { ok: true, input: { kind, id: input.id } };
  }
  if (kind === 'path') {
    if (keys.some((k) => !['kind', 'path'].includes(k))) return bad('path 含未知字段');
    const p = input.path;
    if (typeof p !== 'string' || !p.trim() || p.length > 1024) return bad('path 必须是非空字符串（≤1024）');
    if (p.includes('\0') || /^\\\\/.test(p) || /^\/\//.test(p) || /^\\\\[?.]\\/.test(p)) return bad('不接受 UNC/设备路径');
    if (p.split(/[\\/]+/).some((seg) => seg === '..')) return bad('不接受含 .. 的路径');
    if (looksLikeSecret(p)) return bad('path 看起来包含敏感串');
    return { ok: true, input: { kind, path: p } };
  }
  if (kind === 'url') {
    if (keys.some((k) => !['kind', 'url'].includes(k))) return bad('url 含未知字段');
    if (typeof input.url !== 'string' || input.url.length > 2048) return bad('url 必须是字符串（≤2048）');
    let u;
    try { u = new URL(input.url); } catch { return bad('url 无法解析'); }
    if (u.protocol !== 'https:') return bad('只接受 https:// 外网地址');
    if (u.username || u.password) return bad('url 不能内嵌凭据');
    if (isPrivateHost(u.hostname)) return bad('不接受回环/私网/本机地址');
    return { ok: true, input: { kind, url: input.url } };
  }
  return bad('kind 必须是 mediaRef/path/url');
}

function collectMediaInputs(capability, params) {
  const out = [];
  const push = (key, value) => { if (value !== undefined) out.push([key, value]); };
  if (['understand_video', 'understand_audio'].includes(capability)) push('input', params.input);
  if (capability === 'sing') { push('melody', params.melody); push('reference', params.reference); }
  if (capability === 'video') { push('firstFrame', params.firstFrame); push('lastFrame', params.lastFrame); }
  if (Array.isArray(params.referenceImages)) params.referenceImages.forEach((v, i) => out.push([`referenceImages[${i}]`, v]));
  return out;
}

/** 适配器策略：path 需 readsLocalFiles:true；url 只给 network:'cloud' 的适配器（外网校验已在结构层做）。 */
export function validateMediaPolicy(capability, params, manifest) {
  const access = manifest?.access ?? {};
  for (const [key, value] of collectMediaInputs(capability, params)) {
    if (!value || typeof value !== 'object' || value.kind === undefined) continue; // 结构错误由 params 校验先报
    if (value.kind === 'path' && access.readsLocalFiles !== true) {
      return { ok: false, error: makeError('CAPABILITY_MEDIA_INVALID', { message: `${key}: 该适配器不读取本地文件`, details: { field: key } }) };
    }
    if (value.kind === 'url' && access.network !== 'cloud') {
      return { ok: false, error: makeError('CAPABILITY_MEDIA_INVALID', { message: `${key}: 该适配器不接受外网 URL`, details: { field: key } }) };
    }
  }
  return { ok: true };
}

// ── 各能力 params 规格（来自契约 §3.1）────────────────────────────────────────

const MEDIA = { type: 'media' };
const MEDIA_LIST = { type: 'mediaList', max: 5 };
const SPECS = {
  text: {
    prompt: { type: 'string', minLength: 1, maxLength: 2_000_000 },
    messages: { type: 'messages', max: 200 },
    system: { type: 'string', maxLength: 100_000 },
    task: { type: 'string', maxLength: 64 },
    maxTokens: { type: 'integer', min: 1, max: 200_000 },
    temperature: { type: 'number', min: 0, max: 2 },
    effort: { type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max'] },
    json: { type: 'boolean' },
  },
  understand_video: {
    mode: { type: 'enum', values: CAPABILITY_MODES.understand_video },
    input: { ...MEDIA, required: true },
    question: { type: 'string', minLength: 1, maxLength: 4000 },
    language: { type: 'string', maxLength: 32 },
    maxFrames: { type: 'integer', min: 1, max: 500 },
    startSec: { type: 'number', min: 0, max: 86400 },
    endSec: { type: 'number', min: 0, max: 86400 },
  },
  understand_audio: {
    mode: { type: 'enum', values: CAPABILITY_MODES.understand_audio },
    input: { ...MEDIA, required: true },
    language: { type: 'string', maxLength: 32 },
    speakers: { type: 'speakers' },
    timestamps: { type: 'boolean' },
    question: { type: 'string', maxLength: 4000 },
  },
  speak: {
    text: { type: 'string', minLength: 1, maxLength: 200_000, required: true },
    voice: { type: 'string', maxLength: 128 },
    language: { type: 'string', maxLength: 32 },
    speed: { type: 'number', min: 0.25, max: 4 },
    format: { type: 'enum', values: ['wav', 'mp3', 'opus', 'flac', 'pcm'] },
  },
  sing: {
    lyrics: { type: 'string', maxLength: 50_000 },
    text: { type: 'string', maxLength: 50_000 },
    voice: { type: 'string', maxLength: 128 },
    melody: MEDIA,
    reference: MEDIA,
    language: { type: 'string', maxLength: 32 },
    durationSec: { type: 'number', min: 0, max: 3600 },
  },
  song: {
    prompt: { type: 'string', maxLength: 4000 },
    lyrics: { type: 'string', maxLength: 50_000 },
    instrumental: { type: 'boolean' },
    durationSec: { type: 'number', min: 0, max: 3600 },
    genre: { type: 'string', maxLength: 64 },
    mood: { type: 'string', maxLength: 64 },
    vocals: { type: 'string', maxLength: 64 },
  },
  image: {
    prompt: { type: 'string', minLength: 1, maxLength: 8000, required: true },
    size: { type: 'string', pattern: /^\d{2,5}x\d{2,5}$/ },
    quality: { type: 'string', maxLength: 32 },
    n: { type: 'integer', min: 1, max: 10 },
    referenceImages: MEDIA_LIST,
    seed: { type: 'integer', min: 0, max: 4294967295 },
    style: { type: 'string', maxLength: 64 },
  },
  video: {
    prompt: { type: 'string', minLength: 1, maxLength: 8000, required: true },
    mode: { type: 'enum', values: CAPABILITY_MODES.video },
    firstFrame: MEDIA,
    lastFrame: MEDIA,
    referenceImages: MEDIA_LIST,
    durationSec: { type: 'number', min: 0, max: 3600 },
    resolution: { type: 'string', maxLength: 32 },
    aspectRatio: { type: 'string', maxLength: 16 },
    shot: { type: 'string', maxLength: 64 },
    from: { type: 'string', maxLength: 128 },
    characters: { type: 'stringArray', max: 20, maxLength: 64 },
    generateAudio: { type: 'boolean' },
  },
};
export const PARAM_SPECS = Object.freeze(SPECS);

/** mode 字段对 understand_* 是必需的（契约 §3.1 列在关键参数里）；对 image/speak 等省略。 */
const MODE_REQUIRED = new Set(['understand_video', 'understand_audio']);

function checkSpec(spec, value, path, errors) {
  const err = (message) => { errors.push({ path, message }); };
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') return err('必须是字符串');
      if (spec.minLength !== undefined && value.length < spec.minLength) return err(`不能为空/至少 ${spec.minLength} 字`);
      if (spec.maxLength !== undefined && value.length > spec.maxLength) return err(`最长 ${spec.maxLength} 字`);
      if (spec.pattern && !spec.pattern.test(value)) return err('格式不合法');
      return;
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) return err(`必须是 ${spec.values.join('/')} 之一`);
      return;
    case 'integer':
      if (!isInt(value)) return err('必须是整数');
      if (spec.min !== undefined && value < spec.min) return err(`不能小于 ${spec.min}`);
      if (spec.max !== undefined && value > spec.max) return err(`不能大于 ${spec.max}`);
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return err('必须是有限数字');
      if (spec.min !== undefined && value < spec.min) return err(`不能小于 ${spec.min}`);
      if (spec.max !== undefined && value > spec.max) return err(`不能大于 ${spec.max}`);
      return;
    case 'boolean':
      if (typeof value !== 'boolean') return err('必须是 true/false');
      return;
    case 'speakers':
      if (value === 'auto') return;
      if (!isInt(value) || value < 1 || value > 20) return err('必须是 1–20 的整数或 "auto"');
      return;
    case 'media': {
      const r = validateMediaInput(value, path);
      if (!r.ok) errors.push({ path, message: r.error.error });
      return;
    }
    case 'mediaList':
      if (!Array.isArray(value)) return err('必须是数组');
      if (value.length < 1 || value.length > (spec.max ?? 5)) return err(`数量需在 1–${spec.max ?? 5}`);
      value.forEach((item, i) => {
        const r = validateMediaInput(item, `${path}[${i}]`);
        if (!r.ok) errors.push({ path: `${path}[${i}]`, message: r.error.error });
      });
      return;
    case 'stringArray':
      if (!Array.isArray(value)) return err('必须是字符串数组');
      if (value.length > (spec.max ?? 20)) return err(`最多 ${spec.max ?? 20} 项`);
      value.forEach((item, i) => {
        if (typeof item !== 'string' || !item.length || item.length > (spec.maxLength ?? 64)) errors.push({ path: `${path}[${i}]`, message: '必须是非空短字符串' });
      });
      return;
    case 'messages':
      if (!Array.isArray(value) || value.length === 0) return err('必须是非空消息数组');
      if (value.length > (spec.max ?? 200)) return err('消息条数过多');
      value.forEach((m, i) => {
        if (!isPlainObject(m)) return err(`messages[${i}] 必须是对象`);
        const mk = Object.keys(m);
        if (mk.some((k) => !['role', 'content'].includes(k))) return err(`messages[${i}] 含未知字段`);
        if (!['user', 'assistant'].includes(m.role)) return err(`messages[${i}].role 只能是 user/assistant`);
        if (typeof m.content !== 'string' || !m.content.length) return err(`messages[${i}].content 必须是非空字符串`);
      });
      return;
    default:
      return err('未知的校验类型');
  }
}

/**
 * 校验某能力的 params（结构 + 必填 + 跨字段 + 适配器媒体策略前的结构层）。
 * @returns {{ok:true, params:object}|{ok:false, error:object}}
 */
export function validateCapabilityParams(capability, params) {
  const bad = (errors, message) => {
    const first = errors[0];
    return {
      ok: false,
      error: makeError('CAPABILITY_INVALID_ARGS', {
        message: message || `params${first ? `.${first.path.replace(/^([^.?\[]+)/, '$1')}` : ''} 不合法：${first?.message || ''}`,
        hint: first ? `检查 params.${first.path}：${first.message}` : '按能力参数说明修正 params',
        details: { field: `params.${first?.path ?? ''}`, issues: errors.slice(0, 10) },
      }),
    };
  };
  if (!MODEL_CAPABILITIES.includes(capability)) return { ok: false, error: makeError('CAPABILITY_UNKNOWN_CAPABILITY') };
  if (!isPlainObject(params)) return bad([{ path: '', message: '必须是对象' }], 'params 必须是对象');
  const specs = SPECS[capability];
  const errors = [];
  for (const key of Object.keys(params)) {
    if (!Object.prototype.hasOwnProperty.call(specs, key)) errors.push({ path: key, message: '不支持/未知的参数' });
  }
  const out = {};
  for (const [key, spec] of Object.entries(specs)) {
    const value = params[key];
    if (value === undefined) {
      if (spec.required) errors.push({ path: key, message: '必填' });
      continue;
    }
    checkSpec(spec, value, key, errors);
    out[key] = value;
  }
  if (errors.length) return bad(errors);
  // 跨字段
  if (capability === 'text') {
    if (out.prompt === undefined && !(Array.isArray(out.messages) && out.messages.length)) {
      return bad([{ path: 'prompt', message: 'prompt 与 messages 至少给一个' }]);
    }
  }
  if (capability === 'understand_video') {
    const mode = out.mode ?? '';
    if (!mode) return bad([{ path: 'mode', message: 'understand_video 需要 mode（auto/summarize/ask/transcript/frames）' }]);
    if (mode === 'ask' && !out.question) return bad([{ path: 'question', message: 'mode=ask 时 question 必填' }]);
    if (out.startSec !== undefined && out.endSec !== undefined && out.endSec <= out.startSec) {
      return bad([{ path: 'endSec', message: 'endSec 必须大于 startSec' }]);
    }
  }
  if (capability === 'understand_audio') {
    if (!out.mode) return bad([{ path: 'mode', message: 'understand_audio 需要 mode（auto/transcribe/diarize/music/track/separate）' }]);
  }
  if (capability === 'sing' && !out.lyrics && !out.text) return bad([{ path: 'lyrics', message: 'lyrics 或 text 至少给一个' }]);
  if (capability === 'song' && out.prompt === undefined && out.lyrics === undefined && out.instrumental !== true) {
    return bad([{ path: 'prompt', message: 'prompt / lyrics / instrumental:true 至少给一个' }]);
  }
  return { ok: true, params: out };
}

/** 模型上限校验（选中模型后调用）：文字长度、时长、参考图数、maxTokens。 */
export function validateModelLimits(capability, model, params) {
  const bad = (field, message) => ({ ok: false, error: makeError('CAPABILITY_INVALID_ARGS', { message: `params.${field}: ${message}`, hint: `缩小 params.${field} 或换支持更大上限的模型`, details: { field: `params.${field}` } }) });
  const limits = model?.limits && typeof model.limits === 'object' ? model.limits : {};
  if (capability === 'text') {
    const chars = outChars(params);
    if (Number.isInteger(limits.maxInputChars) && chars > limits.maxInputChars) return bad('prompt', `模型最多接受 ${limits.maxInputChars} 字`);
    if (Number.isInteger(limits.maxTokens) && Number.isInteger(params.maxTokens) && params.maxTokens > limits.maxTokens) return bad('maxTokens', `模型最多 ${limits.maxTokens}`);
    if (Number.isInteger(limits.maxInputTokens) && chars > limits.maxInputTokens * 4) return bad('prompt', '输入可能超过模型上下文上限');
  }
  // P76-S5：说话模型声明的字数上限（如本地 VoxCPM2 300 字 / 云端单次上限）在路由期拦截，不发请求、不建任务。
  if (capability === 'speak' && Number.isInteger(limits.maxInputChars) && typeof params.text === 'string' && params.text.length > limits.maxInputChars) {
    return bad('text', `模型最多接受 ${limits.maxInputChars} 字（收到 ${params.text.length} 字）`);
  }
  if ((capability === 'song' || capability === 'video' || capability === 'sing') && Number.isFinite(params.durationSec)) {
    const max = limits.maxDurationSec ?? limits.maxSeconds;
    if (Number.isFinite(max) && params.durationSec > max) return bad('durationSec', `模型最多 ${max} 秒`);
  }
  if (Array.isArray(params.referenceImages) && Number.isInteger(limits.maxReferenceImages) && params.referenceImages.length > limits.maxReferenceImages) {
    return bad('referenceImages', `模型最多 ${limits.maxReferenceImages} 张参考图`);
  }
  if (Number.isInteger(params.maxFrames) && Number.isInteger(limits.maxFrames) && params.maxFrames > limits.maxFrames) return bad('maxFrames', `模型最多 ${limits.maxFrames} 帧`);
  return { ok: true };
}
function outChars(params) {
  let n = 0;
  if (typeof params.prompt === 'string') n += params.prompt.length;
  if (typeof params.system === 'string') n += params.system.length;
  if (Array.isArray(params.messages)) for (const m of params.messages) n += typeof m?.content === 'string' ? m.content.length : 0;
  return n;
}

// ── home_capability 顶层参数 ──────────────────────────────────────────────────

const ACTION_KEYS = Object.freeze({
  list: Object.freeze(['action', 'capability', 'includeUnavailable']),
  run: Object.freeze(['action', 'capability', 'mode', 'adapter', 'model', 'params', 'idempotencyKey', 'waitMs']),
  status: Object.freeze(['action', 'taskId', 'waitMs', 'limit']),
  cancel: Object.freeze(['action', 'taskId']),
});
const ALL_KEYS = Object.freeze([...new Set(Object.values(ACTION_KEYS).flat())]);

/**
 * 严格校验 home_capability 入参（纯）。未知字段/不适用于该动作的字段都拒绝。
 * @returns {{ok:true, args:object}|{ok:false, error:object}}
 */
export function validateToolArgs(raw, { maxParamBytes = 16 * 1024 } = {}) {
  const invalid = (message, field, hint) => ({ ok: false, error: makeError('CAPABILITY_INVALID_ARGS', { message, hint, details: field ? { field } : undefined }) });
  if (!isPlainObject(raw)) return invalid('参数必须是对象', '');
  for (const key of Object.keys(raw)) {
    if (!ALL_KEYS.includes(key)) return invalid(`不支持的参数：${key}`, key, '只支持 action/capability/mode/adapter/model/params/taskId/idempotencyKey/waitMs/limit/includeUnavailable');
  }
  const action = raw.action;
  if (!['list', 'run', 'status', 'cancel'].includes(action)) return invalid('action 必须是 list / run / status / cancel', 'action');
  for (const key of Object.keys(raw)) {
    if (!ACTION_KEYS[action].includes(key)) return invalid(`action=${action} 不接受参数 ${key}`, key);
  }
  const out = { action };
  if (raw.capability !== undefined) {
    if (typeof raw.capability !== 'string') return invalid('capability 必须是字符串', 'capability');
    if (!MODEL_CAPABILITIES.includes(raw.capability)) {
      return { ok: false, error: makeError('CAPABILITY_UNKNOWN_CAPABILITY', { message: `没有这个能力：${raw.capability.slice(0, 40)}`, hint: `可用能力：${MODEL_CAPABILITIES.join(' / ')}；用 action="list" 查看`, details: { field: 'capability' } }) };
    }
    out.capability = raw.capability;
  }
  if (raw.mode !== undefined) {
    if (typeof raw.mode !== 'string' || !raw.mode || raw.mode.length > 32 || !/^[a-z][a-z0-9_]*$/.test(raw.mode)) return invalid('mode 必须是短字符串（小写字母/数字/下划线）', 'mode');
    out.mode = raw.mode;
  }
  if (raw.adapter !== undefined) {
    if (typeof raw.adapter !== 'string' || raw.adapter.length > 64 || !ADAPTER_ID_RE.test(raw.adapter)) return invalid('adapter 必须是合法适配器 id', 'adapter');
    out.adapter = raw.adapter;
  }
  if (raw.model !== undefined) {
    if (typeof raw.model !== 'string' || !raw.model || raw.model.length > 128 || /[\r\n\0]/.test(raw.model)) return invalid('model 必须是非空短字符串', 'model');
    out.model = raw.model;
  }
  if (raw.params !== undefined) {
    if (!isPlainObject(raw.params)) return invalid('params 必须是对象', 'params');
    out.params = raw.params;
  }
  if (raw.taskId !== undefined) {
    if (typeof raw.taskId !== 'string' || !TASK_ID_RE.test(raw.taskId)) return invalid('taskId 形状不合法（cap_ 开头，8–48 位字母数字/_/-）', 'taskId');
    out.taskId = raw.taskId;
  }
  if (raw.idempotencyKey !== undefined) {
    if (typeof raw.idempotencyKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(raw.idempotencyKey)) return invalid('idempotencyKey 需 8–80 位字母数字/_.:-', 'idempotencyKey');
    out.idempotencyKey = raw.idempotencyKey;
  }
  if (raw.waitMs !== undefined) {
    if (!isInt(raw.waitMs) || raw.waitMs < 0 || raw.waitMs > 30000) return invalid('waitMs 必须是 0–30000 的整数', 'waitMs');
    out.waitMs = raw.waitMs;
  }
  if (raw.limit !== undefined) {
    if (!isInt(raw.limit) || raw.limit < 1 || raw.limit > 50) return invalid('limit 必须是 1–50 的整数', 'limit');
    out.limit = raw.limit;
  }
  if (raw.includeUnavailable !== undefined) {
    if (typeof raw.includeUnavailable !== 'boolean') return invalid('includeUnavailable 必须是 true/false', 'includeUnavailable');
    out.includeUnavailable = raw.includeUnavailable;
  }
  if (action === 'run') {
    if (!out.capability) return invalid('run 需要 capability', 'capability');
    if (out.params === undefined) return invalid('run 需要 params 对象', 'params');
    if (out.capability !== 'text') {
      const bytes = byteLength(JSON.stringify(out.params));
      if (bytes > maxParamBytes) return invalid(`params 序列化后 ${bytes} 字节，超过上限 ${maxParamBytes} 字节`, 'params', '把内容拆短或改用受控媒体引用');
    } else {
      const bytes = byteLength(JSON.stringify(out.params));
      if (bytes > 4 * 1024 * 1024) return invalid('params 超过 4MB 上限', 'params');
    }
    if (out.mode !== undefined && !CAPABILITY_MODES[out.capability].includes(out.mode)) {
      return invalid(`mode=${out.mode} 不在 ${out.capability} 的允许模式内`, 'mode');
    }
  }
  if (action === 'status') {
    if (out.taskId === undefined) out.limit = out.limit ?? 10;
  }
  if (action === 'cancel' && !out.taskId) return invalid('cancel 需要 taskId', 'taskId');
  return { ok: true, args: out };
}
