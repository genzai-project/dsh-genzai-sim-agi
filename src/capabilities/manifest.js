/**
 * @file src/capabilities/manifest.js
 * @role 能力适配器 manifest v1 校验器（纯函数，无 fs）。口径 = `_work/P76/CONTRACT.md` §2。
 * @exports validateManifest, ALLOWED_TOP_LEVEL, REQUIRED_TOP_LEVEL, MANIFEST_ID_RE, SEMVER_RE
 * @note 任何不合法/缺必填/未知顶层字段/类型不符 → 整体拒绝（不部分加载），带字段路径；
 *       错误信息不回显敏感值。密钥只允许在 `secrets[].ref` 以引用名出现。
 */
import {
  MODEL_CAPABILITIES, CAPABILITY_MODES, DEFAULT_MODES, ADAPTER_ORIGINS, HEALTH_STATES, CANCEL_MODES, COST_UNITS,
} from './constants.js';
import { looksLikeSecret } from './result.js';
import { ADAPTER_ID_RE } from './params.js';

export const MANIFEST_ID_RE = ADAPTER_ID_RE;
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const REQUIRED_TOP_LEVEL = Object.freeze([
  'schemaVersion', 'id', 'displayName', 'version', 'kind', 'origin', 'provider', 'capabilities', 'config',
  'secrets', 'access', 'health', 'cost', 'tests', 'source',
]);
export const ALLOWED_TOP_LEVEL = Object.freeze([...REQUIRED_TOP_LEVEL, 'description', 'notes', 'hooks']);

const SECRET_REF_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isPlain(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function isInt(v) { return typeof v === 'number' && Number.isInteger(v); }
function nonEmptyStr(v, max = 500) { return typeof v === 'string' && v.trim().length > 0 && v.length <= max; }
function isDate(v) { return typeof v === 'string' && DATE_RE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)); }

/** 只允许这些"像密钥的键名"出现在非 secrets 区（它们是正常契约字段/枚举值，不是凭据）。 */
const BENIGN_SECRETISH_KEYS = new Set([
  'pricingKey', 'maxTokens', 'maxInputTokens', 'maxOutputTokens', 'unknownPrice', 'tokenBudget', 'task', 'tasks',
]);

function scanSecrets(value, path, errors) {
  if (typeof value === 'string') {
    if (looksLikeSecret(value)) errors.push({ path, message: '看起来包含密钥/Authorization/token 样字符串（只允许 secrets[].ref 引用名）' });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => scanSecrets(item, `${path}[${i}]`, errors));
    return;
  }
  if (!isPlain(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const p = `${path}.${key}`;
    // secrets[] 的合法键只有 ref/purpose/required；里面的字符串是引用名/说明，不做密钥样扫描（ref 另有正则）。
    if (path === '$.secrets' || /^\$\.secrets\[\d+\]$/.test(path)) continue;
    // 顶层 config.schema 的"属性名"是用户设置字段名（不是值）——只跳过它的键名判断，值仍扫描。
    const inConfigPropertyName = /^\$\.config\.schema\.properties\.[^.]+$/.test(path);
    if (!inConfigPropertyName && !BENIGN_SECRETISH_KEYS.has(key) && /^(?:authorization|cookie|set-cookie|token|secret|password|passwd|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)$/i.test(key)) {
      errors.push({ path: p, message: '不允许出现密钥/凭据字段（敏感项只能用 secrets[].ref 引用名）' });
    }
    scanSecrets(child, p, errors);
  }
}

function checkEnum(errors, path, value, allowed, label) {
  if (!allowed.includes(value)) {
    errors.push({ path, message: `${label}必须是 ${allowed.join('/')} 之一` });
    return false;
  }
  return true;
}

function validateProvider(m, errors) {
  const p = m.provider;
  if (!isPlain(p)) { errors.push({ path: '$.provider', message: '必须是对象' }); return; }
  for (const k of Object.keys(p)) {
    if (!['name', 'vendor', 'implementation', 'upstream', 'docs'].includes(k)) errors.push({ path: `$.provider.${k}`, message: '未知字段' });
  }
  if (!nonEmptyStr(p.name, 80)) errors.push({ path: '$.provider.name', message: '必填，1–80 字字符串' });
  for (const k of ['vendor', 'implementation', 'upstream']) {
    if (p[k] !== undefined && !nonEmptyStr(p[k], 200)) errors.push({ path: `$.provider.${k}`, message: '必须是非空字符串（≤200）' });
  }
  if (p.docs !== undefined) {
    if (!Array.isArray(p.docs) || p.docs.length > 20) errors.push({ path: '$.provider.docs', message: '必须是数组（≤20）' });
    else p.docs.forEach((u, i) => {
      if (typeof u !== 'string' || !/^https?:\/\/[^\s]+$/i.test(u) || u.length > 500) errors.push({ path: `$.provider.docs[${i}]`, message: '只允许 http(s) 公开文档 URL' });
    });
  }
}

const MODEL_KEYS = Object.freeze(['id', 'label', 'input', 'output', 'modalities', 'limits', 'params', 'pricingKey', 'deprecated']);
const INPUT_MODALITIES = Object.freeze(['text', 'image', 'audio', 'video']);
const LIMIT_KEYS = Object.freeze(['maxInputChars', 'maxInputTokens', 'maxDurationSec', 'maxSeconds', 'maxReferenceImages', 'contextWindow', 'maxTokens', 'maxFrames']);

function validateModel(capId, model, path, errors) {
  if (!isPlain(model)) { errors.push({ path, message: '必须是对象' }); return null; }
  for (const k of Object.keys(model)) if (!MODEL_KEYS.includes(k)) errors.push({ path: `${path}.${k}`, message: '未知字段' });
  if (typeof model.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,79}$/.test(model.id)) errors.push({ path: `${path}.id`, message: '必填，1–80 位模型 id' });
  if (!nonEmptyStr(model.label, 80)) errors.push({ path: `${path}.label`, message: '必填，1–80 字' });
  for (const side of ['input', 'output']) {
    const arr = model[side];
    if (!Array.isArray(arr) || arr.length === 0) { errors.push({ path: `${path}.${side}`, message: '必须是非空数组（text/image/audio/video）' }); continue; }
    arr.forEach((v, i) => { if (!INPUT_MODALITIES.includes(v)) errors.push({ path: `${path}.${side}[${i}]`, message: `必须是 ${INPUT_MODALITIES.join('/')} 之一` }); });
    if (new Set(arr).size !== arr.length) errors.push({ path: `${path}.${side}`, message: '不能重复' });
  }
  if (capId === 'text' && Array.isArray(model.input) && !model.input.includes('text')) errors.push({ path: `${path}.input`, message: 'text 能力的输入必须含 text' });
  if (model.modalities !== undefined) {
    if (!Array.isArray(model.modalities)) errors.push({ path: `${path}.modalities`, message: '必须是数组' });
    else model.modalities.forEach((v, i) => { if (typeof v !== 'string' || v.length > 40) errors.push({ path: `${path}.modalities[${i}]`, message: '必须是短字符串' }); });
  }
  if (model.limits !== undefined) {
    if (!isPlain(model.limits)) errors.push({ path: `${path}.limits`, message: '必须是对象' });
    else for (const [k, v] of Object.entries(model.limits)) {
      if (!LIMIT_KEYS.includes(k)) errors.push({ path: `${path}.limits.${k}`, message: '未知上限字段' });
      else if (!isInt(v) || v <= 0 || v > 1e12) errors.push({ path: `${path}.limits.${k}`, message: '必须是正整数' });
    }
  }
  if (model.params !== undefined) {
    if (!isPlain(model.params)) errors.push({ path: `${path}.params`, message: '必须是对象' });
    else for (const [name, spec] of Object.entries(model.params)) {
      const pp = `${path}.params.${name}`;
      if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) { errors.push({ path: pp, message: '参数名不合法' }); continue; }
      if (!isPlain(spec)) { errors.push({ path: pp, message: '必须是对象' }); continue; }
      for (const k of Object.keys(spec)) if (!['type', 'enum', 'min', 'max', 'default'].includes(k)) errors.push({ path: `${pp}.${k}`, message: '未知字段' });
      if (!['string', 'number', 'integer', 'boolean'].includes(spec.type)) errors.push({ path: `${pp}.type`, message: '参数类型必须是 string/number/integer/boolean' });
      if (spec.type === 'string' && spec.enum !== undefined && (!Array.isArray(spec.enum) || !spec.enum.every((x) => typeof x === 'string'))) errors.push({ path: `${pp}.enum`, message: 'string 参数的 enum 必须是字符串数组' });
      if (spec.enum !== undefined && (!Array.isArray(spec.enum) || spec.enum.length === 0)) errors.push({ path: `${pp}.enum`, message: 'enum 必须是非空数组' });
      for (const k of ['min', 'max']) if (spec[k] !== undefined && (typeof spec[k] !== 'number' || !Number.isFinite(spec[k]))) errors.push({ path: `${pp}.${k}`, message: '必须是有限数字' });
      if (spec.min !== undefined && spec.max !== undefined && spec.max < spec.min) errors.push({ path: `${pp}.max`, message: 'max 不能小于 min' });
      if (spec.default !== undefined && spec.enum && !spec.enum.includes(spec.default)) errors.push({ path: `${pp}.default`, message: 'default 必须在 enum 内' });
    }
  }
  if (model.pricingKey !== undefined && !nonEmptyStr(model.pricingKey, 80)) errors.push({ path: `${path}.pricingKey`, message: '必须是非空字符串（≤80）' });
  if (model.deprecated !== undefined && typeof model.deprecated !== 'boolean') errors.push({ path: `${path}.deprecated`, message: '必须是 boolean' });
  return model;
}

function validateCapabilities(m, errors) {
  const caps = m.capabilities;
  if (!Array.isArray(caps) || caps.length < 1 || caps.length > 8) { errors.push({ path: '$.capabilities', message: '必须是 1–8 项的数组' }); return; }
  const seen = new Set();
  const modelIds = new Set();
  caps.forEach((cap, i) => {
    const base = `$.capabilities[${i}]`;
    if (!isPlain(cap)) { errors.push({ path: base, message: '必须是对象' }); return; }
    for (const k of Object.keys(cap)) if (!['id', 'modes', 'models', 'streaming', 'async', 'cancel', 'dynamicModels'].includes(k)) errors.push({ path: `${base}.${k}`, message: '未知字段' });
    const id = cap.id;
    // P76-FIX-S1：dynamicModels 只给「模型清单以 DSH 实时目录为准」的本地文字适配器（如 Ollama）；其余适配器不允许，避免绕过声明清单。
    if (cap.dynamicModels !== undefined) {
      if (typeof cap.dynamicModels !== 'boolean') errors.push({ path: `${base}.dynamicModels`, message: '必须是 boolean' });
      else if (cap.dynamicModels === true && !(m.kind === 'model' && id === 'text' && String(m.provider?.implementation || '') === 'dsh:ollama')) {
        errors.push({ path: `${base}.dynamicModels`, message: '只有 provider.implementation 为 dsh:ollama 的本地文字适配器可以声明 dynamicModels' });
      }
    }
    let idOk = false;
    if (m.kind === 'model') {
      if (typeof id !== 'string' || !MODEL_CAPABILITIES.includes(id)) errors.push({ path: `${base}.id`, message: `model 适配器的能力 id 必须是 8 个模型能力之一（${MODEL_CAPABILITIES.join('/')}）` });
      else idOk = true;
    } else if (typeof id !== 'string' || !/^software\.[a-z0-9_.-]+$/.test(id)) {
      errors.push({ path: `${base}.id`, message: 'software 适配器的能力 id 必须匹配 software.[a-z0-9_.-]+' });
    } else idOk = true;
    if (idOk) {
      if (seen.has(id)) errors.push({ path: `${base}.id`, message: `同一 manifest 内能力 id 重复：${id}` });
      seen.add(id);
    }
    const allowedModes = m.kind === 'model' && MODEL_CAPABILITIES.includes(id) ? CAPABILITY_MODES[id] : null;
    if (cap.modes === undefined) {
      if (m.kind === 'model' && !['text', 'image', 'video'].includes(id)) errors.push({ path: `${base}.modes`, message: '该能力的 modes 必填（数组）' });
    } else {
      if (!Array.isArray(cap.modes) || cap.modes.length === 0) errors.push({ path: `${base}.modes`, message: '必须是非空数组' });
      else {
        const sorted = [...new Set(cap.modes)];
        if (sorted.length !== cap.modes.length) errors.push({ path: `${base}.modes`, message: '不能重复' });
        cap.modes.forEach((mode, j) => {
          if (typeof mode !== 'string') errors.push({ path: `${base}.modes[${j}]`, message: '必须是字符串' });
          else if (allowedModes && !allowedModes.includes(mode)) errors.push({ path: `${base}.modes[${j}]`, message: `模式 ${mode} 不属于 ${id}（允许：${allowedModes.join('/')}）` });
        });
      }
    }
    const needModels = ['text', 'image', 'video'].includes(id);
    if (cap.models === undefined) {
      if (needModels) errors.push({ path: `${base}.models`, message: '必填非空数组' });
    } else if (!Array.isArray(cap.models)) {
      errors.push({ path: `${base}.models`, message: '必须是数组' });
    } else if (cap.models.length === 0 && needModels) {
      errors.push({ path: `${base}.models`, message: '必填非空数组' });
    } else if (cap.models.length > 50) {
      errors.push({ path: `${base}.models`, message: '最多 50 个模型' });
    } else {
      const localIds = new Set();
      cap.models.forEach((model, j) => {
        const mm = validateModel(id, model, `${base}.models[${j}]`, errors);
        if (mm && typeof mm.id === 'string') {
          if (localIds.has(mm.id)) errors.push({ path: `${base}.models[${j}].id`, message: `同一能力内模型 id 重复：${mm.id}` });
          localIds.add(mm.id);
          modelIds.add(mm.id);
        }
      });
      if (id === 'text' && cap.models.some((mm) => mm && Array.isArray(mm.input))) {
        // text 能力每个模型都必须能接收 text（上面逐个已查）
      }
    }
    for (const k of ['streaming', 'async']) {
      if (typeof cap[k] !== 'boolean') errors.push({ path: `${base}.${k}`, message: '必填 boolean' });
    }
    if (!CANCEL_MODES.includes(cap.cancel)) errors.push({ path: `${base}.cancel`, message: `必填，必须是 ${CANCEL_MODES.join('/')} 之一` });
    if (cap.cancel === 'provider' && cap.async !== true) errors.push({ path: `${base}.cancel`, message: "cancel:'provider' 需要 async:true（长任务）" });
  });
  m.__modelIds = [...modelIds];
}

const CONFIG_PROP_TYPES = Object.freeze(['string', 'number', 'boolean', 'enum']);
const CONFIG_PROP_KEYS = Object.freeze(['type', 'title', 'description', 'default', 'enum', 'minimum', 'maximum', 'pattern', 'maxLength']);

function validateConfig(m, errors) {
  const c = m.config;
  if (!isPlain(c)) { errors.push({ path: '$.config', message: '必须是对象' }); return; }
  for (const k of Object.keys(c)) if (k !== 'schema') errors.push({ path: `$.config.${k}`, message: 'config 只允许 schema 字段' });
  const s = c.schema;
  if (!isPlain(s)) { errors.push({ path: '$.config.schema', message: '必须是对象' }); return; }
  for (const k of Object.keys(s)) if (!['type', 'properties', 'additionalProperties'].includes(k)) errors.push({ path: `$.config.schema.${k}`, message: '未知字段（只允许 type/properties/additionalProperties）' });
  if (s.type !== 'object') errors.push({ path: '$.config.schema.type', message: "必须为 'object'" });
  if (s.additionalProperties !== false) errors.push({ path: '$.config.schema.additionalProperties', message: '必须为 false' });
  if (!isPlain(s.properties)) { errors.push({ path: '$.config.schema.properties', message: '必须是对象' }); return; }
  for (const [name, prop] of Object.entries(s.properties)) {
    const p = `$.config.schema.properties.${name}`;
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) { errors.push({ path: p, message: '属性名不合法' }); continue; }
    if (!isPlain(prop)) { errors.push({ path: p, message: '必须是对象' }); continue; }
    for (const k of Object.keys(prop)) if (!CONFIG_PROP_KEYS.includes(k)) errors.push({ path: `${p}.${k}`, message: '未知字段（不允许 secret 类型）' });
    if (!CONFIG_PROP_TYPES.includes(prop.type)) errors.push({ path: `${p}.type`, message: `必须是 ${CONFIG_PROP_TYPES.join('/')} 之一（不允许 secret）` });
    if (!nonEmptyStr(prop.title, 60)) errors.push({ path: `${p}.title`, message: '必填，1–60 字' });
    if (prop.description !== undefined && !nonEmptyStr(prop.description, 300)) errors.push({ path: `${p}.description`, message: '必须是非空字符串（≤300）' });
    if (prop.type === 'enum') {
      if (!Array.isArray(prop.enum) || prop.enum.length === 0 || !prop.enum.every((x) => ['string', 'number', 'boolean'].includes(typeof x))) errors.push({ path: `${p}.enum`, message: 'enum 类型必须有非空枚举数组（字符串/数字/布尔）' });
    } else if (prop.enum !== undefined) errors.push({ path: `${p}.enum`, message: '枚举只用于 type:enum' });
    for (const k of ['minimum', 'maximum']) if (prop[k] !== undefined && (typeof prop[k] !== 'number' || !Number.isFinite(prop[k]))) errors.push({ path: `${p}.${k}`, message: '必须是有限数字' });
    if (prop.minimum !== undefined && prop.maximum !== undefined && prop.maximum < prop.minimum) errors.push({ path: `${p}.maximum`, message: 'maximum 不能小于 minimum' });
    if (prop.pattern !== undefined) {
      if (typeof prop.pattern !== 'string' || prop.pattern.length > 200) errors.push({ path: `${p}.pattern`, message: '必须是短正则字符串' });
      else { try { new RegExp(prop.pattern); } catch { errors.push({ path: `${p}.pattern`, message: '正则无法编译' }); } }
    }
    if (prop.maxLength !== undefined && (!isInt(prop.maxLength) || prop.maxLength <= 0)) errors.push({ path: `${p}.maxLength`, message: '必须是正整数' });
    if (prop.default !== undefined) {
      const t = prop.type;
      const okType = t === 'enum' ? (Array.isArray(prop.enum) && prop.enum.includes(prop.default)) : (typeof prop.default === t);
      if (!okType) errors.push({ path: `${p}.default`, message: '默认值类型/枚举不匹配' });
    }
  }
}

function validateSecrets(m, errors) {
  if (!Array.isArray(m.secrets)) { errors.push({ path: '$.secrets', message: '必须是数组（可为 []）' }); return; }
  if (m.secrets.length > 32) errors.push({ path: '$.secrets', message: '最多 32 项' });
  const refs = new Set();
  m.secrets.forEach((s, i) => {
    const p = `$.secrets[${i}]`;
    if (!isPlain(s)) { errors.push({ path: p, message: '必须是对象' }); return; }
    for (const k of Object.keys(s)) if (!['ref', 'purpose', 'required'].includes(k)) errors.push({ path: `${p}.${k}`, message: '未知字段（只能 ref/purpose/required）' });
    if (typeof s.ref !== 'string' || !SECRET_REF_RE.test(s.ref)) errors.push({ path: `${p}.ref`, message: 'ref 必须匹配 ^[A-Z][A-Z0-9_]{2,63}$' });
    else if (refs.has(s.ref)) errors.push({ path: `${p}.ref`, message: 'ref 重复' });
    else refs.add(s.ref);
    if (!nonEmptyStr(s.purpose, 160)) errors.push({ path: `${p}.purpose`, message: '必填，说明用途（≤160 字）' });
    if (typeof s.required !== 'boolean') errors.push({ path: `${p}.required`, message: '必填 boolean' });
  });
}

const REQUIRED_GUARDS = Object.freeze(['life', 'profile', 'selfWork', 'intent']);
const CALLERS = Object.freeze(['main', 'work', 'pet']);

function validateAccess(m, errors) {
  const a = m.access;
  if (!isPlain(a)) { errors.push({ path: '$.access', message: '必须是对象' }); return; }
  for (const k of Object.keys(a)) if (!['callers', 'network', 'readsLocalFiles', 'uploadsUserMedia', 'externalSend', 'requiresLease', 'guards'].includes(k)) errors.push({ path: `$.access.${k}`, message: '未知字段' });
  if (!Array.isArray(a.callers) || a.callers.length === 0) errors.push({ path: '$.access.callers', message: '必须是非空数组' });
  else {
    a.callers.forEach((c, i) => { if (!CALLERS.includes(c)) errors.push({ path: `$.access.callers[${i}]`, message: `只能是 ${CALLERS.join('/')}` }); });
    if (new Set(a.callers).size !== a.callers.length) errors.push({ path: '$.access.callers', message: '不能重复' });
    if (m.kind === 'model' && !(a.callers.length === 1 && a.callers[0] === 'main')) errors.push({ path: '$.access.callers', message: "kind:'model' 的 callers 只能是 ['main']" });
  }
  if (!['none', 'loopback', 'cloud'].includes(a.network)) errors.push({ path: '$.access.network', message: '必须是 none/loopback/cloud 之一' });
  if (m.origin === 'cloud' && a.network === 'none') errors.push({ path: '$.access.network', message: "origin:'cloud' 的适配器需要网络（loopback/cloud）" });
  for (const k of ['readsLocalFiles', 'uploadsUserMedia']) if (typeof a[k] !== 'boolean') errors.push({ path: `$.access.${k}`, message: '必填 boolean' });
  if (a.externalSend !== false) errors.push({ path: '$.access.externalSend', message: '恒为 false（能力结果不自动发送）' });
  if (a.requiresLease !== undefined && typeof a.requiresLease !== 'boolean') errors.push({ path: '$.access.requiresLease', message: '必须是 boolean' });
  if (!Array.isArray(a.guards)) errors.push({ path: '$.access.guards', message: '必须是字符串数组' });
  else {
    a.guards.forEach((g, i) => { if (!nonEmptyStr(g, 40)) errors.push({ path: `$.access.guards[${i}]`, message: '必须是非空短字符串' }); });
    for (const need of REQUIRED_GUARDS) if (!a.guards.includes(need)) errors.push({ path: '$.access.guards', message: `必须包含既有闸：${need}` });
    if (Array.isArray(a.callers) && a.callers.includes('pet') && !a.guards.includes('computer-gate')) errors.push({ path: '$.access.guards', message: "callers 含 pet 时必须加 computer-gate" });
  }
}

const CHECK_KINDS = Object.freeze(['service', 'http', 'tcp', 'file', 'binary', 'dsh-service', 'credentials']);
const CHECK_KEYS = Object.freeze(['id', 'kind', 'target', 'expect', 'required', 'hint', 'missingState']);

function validateHealth(m, errors) {
  const h = m.health;
  if (!isPlain(h)) { errors.push({ path: '$.health', message: '必须是对象' }); return; }
  for (const k of Object.keys(h)) if (!['checks', 'timeoutMs', 'cacheTtlMs', 'fixHint'].includes(k)) errors.push({ path: `$.health.${k}`, message: '未知字段' });
  if (!Array.isArray(h.checks) || h.checks.length === 0 || h.checks.length > 20) { errors.push({ path: '$.health.checks', message: '必须是 1–20 项的数组' }); return; }
  const ids = new Set();
  h.checks.forEach((c, i) => {
    const p = `$.health.checks[${i}]`;
    if (!isPlain(c)) { errors.push({ path: p, message: '必须是对象' }); return; }
    for (const k of Object.keys(c)) if (!CHECK_KEYS.includes(k)) errors.push({ path: `${p}.${k}`, message: '未知字段' });
    if (typeof c.id !== 'string' || !/^[a-z][a-z0-9_-]{1,39}$/.test(c.id)) errors.push({ path: `${p}.id`, message: '必填，短 id（小写字母数字/-/_）' });
    else if (ids.has(c.id)) errors.push({ path: `${p}.id`, message: '检查项 id 重复' });
    else ids.add(c.id);
    if (!CHECK_KINDS.includes(c.kind)) errors.push({ path: `${p}.kind`, message: `必填，必须是 ${CHECK_KINDS.join('/')} 之一` });
    if (!nonEmptyStr(c.hint, 200)) errors.push({ path: `${p}.hint`, message: '必填，人话提示（≤200 字）' });
    if (c.required !== undefined && typeof c.required !== 'boolean') errors.push({ path: `${p}.required`, message: '必须是 boolean（默认 true）' });
    if (c.missingState !== undefined && !['unconfigured', 'unavailable'].includes(c.missingState)) errors.push({ path: `${p}.missingState`, message: '只能是 unconfigured/unavailable' });
    if (c.target !== undefined) {
      if (!nonEmptyStr(c.target, 500)) errors.push({ path: `${p}.target`, message: '必须是非空短字符串' });
      else if (looksLikeSecret(c.target)) errors.push({ path: `${p}.target`, message: 'target 不允许包含密钥样字符串' });
      if (c.kind === 'http' && !/^https?:\/\//i.test(c.target)) errors.push({ path: `${p}.target`, message: 'http 检查的 target 必须是 http(s) URL' });
      if (c.kind === 'tcp' && !/^[A-Za-z0-9_.\-\[\]:]+:\d{1,5}$/.test(c.target)) errors.push({ path: `${p}.target`, message: 'tcp 检查的 target 必须是 host:port' });
    }
    if (['http', 'tcp', 'file', 'binary', 'dsh-service'].includes(c.kind) && c.target === undefined) errors.push({ path: `${p}.target`, message: `${c.kind} 检查需要 target` });
    if (c.expect !== undefined && !['string', 'number', 'boolean'].includes(typeof c.expect)) errors.push({ path: `${p}.expect`, message: 'expect 只能是标量' });
  });
  if (h.timeoutMs !== undefined && (!isInt(h.timeoutMs) || h.timeoutMs < 50 || h.timeoutMs > 120000)) errors.push({ path: '$.health.timeoutMs', message: '必须是 50–120000 的整数（毫秒）' });
  if (h.cacheTtlMs !== undefined && (!isInt(h.cacheTtlMs) || h.cacheTtlMs < 0 || h.cacheTtlMs > 3600000)) errors.push({ path: '$.health.cacheTtlMs', message: '必须是 0–3600000 的整数（毫秒）' });
  if (h.fixHint !== undefined && !nonEmptyStr(h.fixHint, 300)) errors.push({ path: '$.health.fixHint', message: '必须是非空字符串（≤300）' });
}

const PRICING_KEYS = Object.freeze(['model', 'when', 'unit', 'unitPriceMicros', 'minChargeMicros', 'priceSource', 'pricedAt']);

function validateCost(m, errors) {
  const c = m.cost;
  if (!isPlain(c)) { errors.push({ path: '$.cost', message: '必须是对象' }); return; }
  for (const k of Object.keys(c)) if (!['billable', 'unit', 'currency', 'pricing', 'estimate', 'unknownPrice'].includes(k)) errors.push({ path: `$.cost.${k}`, message: '未知字段' });
  if (typeof c.billable !== 'boolean') { errors.push({ path: '$.cost.billable', message: '必填 boolean' }); return; }
  if (!['upper_bound', 'exact_or_upper_bound'].includes(c.estimate)) errors.push({ path: '$.cost.estimate', message: "必填，必须是 'upper_bound' 或 'exact_or_upper_bound'" });
  if (c.unknownPrice !== undefined && c.unknownPrice !== 'deny') errors.push({ path: '$.cost.unknownPrice', message: "固定为 'deny'" });
  if (c.currency !== undefined && c.currency !== 'CNY') errors.push({ path: '$.cost.currency', message: "v1 只支持 currency:'CNY'" });
  if (c.billable === false) {
    const freeOriginOk = ['local', 'dsh'].includes(m.origin) || (m.kind === 'software' && m.origin === 'software');
    if (!freeOriginOk) errors.push({ path: '$.cost.billable', message: "billable:false 必须是 origin local/dsh（本机/本地 DSH 免费）；软件适配器可为 software" });
    if (c.unit !== undefined && c.unit !== 'request') errors.push({ path: '$.cost.unit', message: "免费适配器 unit 只能省略或为 'request'" });
    if (c.pricing !== undefined && (!Array.isArray(c.pricing) || c.pricing.length > 0)) errors.push({ path: '$.cost.pricing', message: '免费适配器不应声明 pricing（若声明必须为空数组）' });
    return;
  }
  if (c.billable === true) {
    if (m.origin === 'software') errors.push({ path: '$.cost.billable', message: '软件适配器不进入付费能力账本' });
    if (!COST_UNITS.includes(c.unit)) errors.push({ path: '$.cost.unit', message: `billable:true 必填，必须是 ${COST_UNITS.join('/')} 之一` });
    if (c.currency !== 'CNY') errors.push({ path: '$.cost.currency', message: "billable:true 必填，v1 只接受 'CNY'" });
    if (!Array.isArray(c.pricing) || c.pricing.length === 0 || c.pricing.length > 100) { errors.push({ path: '$.cost.pricing', message: 'billable:true 必填非空数组（≤100）' }); return; }
    const knownModels = m.__modelIds || [];
    c.pricing.forEach((rule, i) => {
      const p = `$.cost.pricing[${i}]`;
      if (!isPlain(rule)) { errors.push({ path: p, message: '必须是对象' }); return; }
      for (const k of Object.keys(rule)) if (!PRICING_KEYS.includes(k)) errors.push({ path: `${p}.${k}`, message: '未知字段' });
      if (typeof rule.model !== 'string' || !rule.model || rule.model.length > 128) errors.push({ path: `${p}.model`, message: '必填，模型 id 或 *' });
      else if (rule.model !== '*' && knownModels.length && !knownModels.includes(rule.model)) errors.push({ path: `${p}.model`, message: 'must match a declared model id or *（与 manifest 模型不匹配）' });
      if (rule.when !== undefined) {
        if (!isPlain(rule.when) || Object.keys(rule.when).length === 0 || Object.keys(rule.when).length > 16) errors.push({ path: `${p}.when`, message: 'when 必须是非空对象（≤16 个条件）' });
        else for (const [pk, pv] of Object.entries(rule.when)) {
          const wp = `${p}.when.${pk}`;
          if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(pk)) { errors.push({ path: wp, message: '条件键必须是参数名' }); continue; }
          if (['string', 'number', 'boolean'].includes(typeof pv)) continue;
          if (typeof pv === 'string' && /^(?:<=|>=)\s*-?\d+(?:\.\d+)?$/.test(pv)) continue;
          errors.push({ path: wp, message: '条件值只能是字面量或 "<=N"/">=N"' });
        }
      }
      if (!COST_UNITS.includes(rule.unit)) errors.push({ path: `${p}.unit`, message: `必填，必须是 ${COST_UNITS.join('/')} 之一` });
      if (!isInt(rule.unitPriceMicros) || rule.unitPriceMicros < 0) errors.push({ path: `${p}.unitPriceMicros`, message: '必填，非负整数微元' });
      if (!isInt(rule.minChargeMicros) || rule.minChargeMicros < 0) errors.push({ path: `${p}.minChargeMicros`, message: '必填，非负整数微元' });
      if (!nonEmptyStr(rule.priceSource, 400)) errors.push({ path: `${p}.priceSource`, message: '必填，官方公开价目页 URL/快照说明（≤400 字）' });
      if (!isDate(rule.pricedAt)) errors.push({ path: `${p}.pricedAt`, message: '必填，YYYY-MM-DD 日期' });
    });
    if (Array.isArray(c.pricing) && c.pricing.length && !c.pricing.some((r) => isPlain(r) && r.model === '*')) {
      // 每个可调用模型至少有一条 model 专属规则；否则不算清单非法（运行时是 PRICE_UNKNOWN），但这里不挡。
    }
  }
}

function validateTests(m, errors) {
  const t = m.tests;
  if (!isPlain(t)) { errors.push({ path: '$.tests', message: '必须是对象' }); return; }
  for (const k of Object.keys(t)) if (!['offline', 'liveChecklist'].includes(k)) errors.push({ path: `$.tests.${k}`, message: '未知字段' });
  if (!Array.isArray(t.offline) || t.offline.length === 0 || t.offline.length > 20) errors.push({ path: '$.tests.offline', message: '至少一项离线契约测试（数组）' });
  else t.offline.forEach((s, i) => { if (!nonEmptyStr(s, 300)) errors.push({ path: `$.tests.offline[${i}]`, message: '必须是非空字符串' }); });
  if (t.liveChecklist !== undefined) {
    if (!Array.isArray(t.liveChecklist) || t.liveChecklist.length > 30) errors.push({ path: '$.tests.liveChecklist', message: '必须是字符串数组（≤30）' });
    else t.liveChecklist.forEach((s, i) => { if (!nonEmptyStr(s, 300)) errors.push({ path: `$.tests.liveChecklist[${i}]`, message: '必须是非空字符串' }); });
  }
}

function validateSource(m, errors) {
  const s = m.source;
  if (!isPlain(s)) { errors.push({ path: '$.source', message: '必须是对象' }); return; }
  for (const k of Object.keys(s)) if (!['license', 'licenseNote', 'verifiedAt', 'evidence'].includes(k)) errors.push({ path: `$.source.${k}`, message: '未知字段' });
  if (!nonEmptyStr(s.license, 120)) errors.push({ path: '$.source.license', message: '必填，许可证/状态（≤120 字）' });
  if (s.licenseNote !== undefined && !nonEmptyStr(s.licenseNote, 400)) errors.push({ path: '$.source.licenseNote', message: '必须是非空字符串（≤400）' });
  if (s.verifiedAt !== undefined && s.verifiedAt !== null && !isDate(s.verifiedAt)) errors.push({ path: '$.source.verifiedAt', message: '必须是 YYYY-MM-DD 或 null' });
  if (s.evidence !== undefined) {
    if (!Array.isArray(s.evidence) || s.evidence.length > 30) errors.push({ path: '$.source.evidence', message: '必须是数组（≤30）' });
    else s.evidence.forEach((x, i) => { if (!nonEmptyStr(x, 300)) errors.push({ path: `$.source.evidence[${i}]`, message: '必须是非空字符串' }); });
  }
}

/**
 * 校验 manifest v1。返回 `{ok:true, manifest}`（浅规范化副本）或 `{ok:false, code, error, hint, errors}`。
 */
export function validateManifest(input, options = {}) {
  const errors = [];
  if (!isPlain(input)) {
    errors.push({ path: '$', message: 'manifest 必须是 JSON 对象' });
    return fail(errors);
  }
  for (const k of Object.keys(input)) {
    if (!ALLOWED_TOP_LEVEL.includes(k)) errors.push({ path: `$.${k}`, message: '未知顶层字段' });
  }
  for (const k of REQUIRED_TOP_LEVEL) {
    if (input[k] === undefined) errors.push({ path: `$.${k}`, message: '缺必填字段' });
  }
  const m = JSON.parse(JSON.stringify(input));
  if (m.schemaVersion !== undefined && m.schemaVersion !== 1) errors.push({ path: '$.schemaVersion', message: '不认识的 schemaVersion（只支持常量 1）' });
  if (m.id !== undefined) {
    if (typeof m.id !== 'string' || m.id.length < 2 || m.id.length > 64 || !MANIFEST_ID_RE.test(m.id)) errors.push({ path: '$.id', message: 'id 必须匹配 ^[a-z][a-z0-9]*(\\.[a-z0-9][a-z0-9_-]*){1,4}$ 且 2–64 字符' });
    else if (options.adapterId !== undefined && options.adapterId !== m.id) errors.push({ path: '$.id', message: 'id 必须等于适配器目录名（受信任发现规则）' });
  }
  if (m.displayName !== undefined && !nonEmptyStr(m.displayName, 60)) errors.push({ path: '$.displayName', message: '必填，1–60 字' });
  if (m.version !== undefined && (typeof m.version !== 'string' || !SEMVER_RE.test(m.version))) errors.push({ path: '$.version', message: '必须是 semver（如 1.0.0）' });
  if (m.kind !== undefined && !['model', 'software'].includes(m.kind)) errors.push({ path: '$.kind', message: "必须是 'model' 或 'software'" });
  if (m.origin !== undefined) {
    if (checkEnum(errors, '$.origin', m.origin, ADAPTER_ORIGINS, 'origin ')) {
      if (m.kind === 'software' && m.origin !== 'software') errors.push({ path: '$.origin', message: "kind:'software' 时 origin 必须是 'software'" });
      if (m.kind === 'model' && ['software'].includes(m.origin)) errors.push({ path: '$.origin', message: "kind:'model' 时 origin 不能是 'software'" });
    }
  }
  if (m.provider !== undefined) validateProvider(m, errors);
  if (m.capabilities !== undefined) validateCapabilities(m, errors);
  if (m.config !== undefined) validateConfig(m, errors);
  if (m.secrets !== undefined) validateSecrets(m, errors);
  if (m.access !== undefined) validateAccess(m, errors);
  if (m.health !== undefined) validateHealth(m, errors);
  if (m.cost !== undefined) validateCost(m, errors);
  if (m.tests !== undefined) validateTests(m, errors);
  if (m.source !== undefined) validateSource(m, errors);
  if (m.description !== undefined && !nonEmptyStr(m.description, 300)) errors.push({ path: '$.description', message: '必须是非空字符串（≤300 字）' });
  if (m.notes !== undefined && !nonEmptyStr(m.notes, 2000)) errors.push({ path: '$.notes', message: '必须是非空字符串（≤2000 字）' });
  if (m.hooks !== undefined) {
    if (!isPlain(m.hooks)) errors.push({ path: '$.hooks', message: '必须是对象' });
    else {
      for (const k of Object.keys(m.hooks)) if (k !== 'entry') errors.push({ path: `$.hooks.${k}`, message: 'hooks 只允许 entry' });
      if (typeof m.hooks.entry !== 'string' || !/^[A-Za-z0-9_-]+\.(?:m?js|cjs)$/.test(m.hooks.entry)) errors.push({ path: '$.hooks.entry', message: '必须是同目录相对文件名（禁止 ../绝对路径/子目录）' });
    }
  }
  scanSecrets(input, '$', errors);
  delete m.__modelIds;
  if (errors.length) return fail(errors, options);
  return { ok: true, manifest: m };
}

function fail(errors, options = {}) {
  const first = errors[0] || { path: '$', message: '不合法' };
  const prefix = options.adapterId ? `适配器 ${options.adapterId}：` : '';
  return {
    ok: false,
    code: 'CAPABILITY_MANIFEST_INVALID',
    error: `${prefix}manifest 不合法（${first.path}：${first.message}）`,
    hint: '按 manifest v1 规范修正该适配器的全部字段；校验失败不会部分加载',
    errors: errors.slice(0, 50).map((e) => ({ path: e.path, message: String(e.message).slice(0, 240) })),
  };
}
