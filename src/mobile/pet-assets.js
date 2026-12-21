/**
 * @file src/mobile/pet-assets.js
 * @role P71-S10 手机桌宠素材包的**纯契约**：manifest 白名单校验、内容版本、公开视图与限额常量。
 *       构建脚本（scripts/build-mobile-pet-assets.mjs）写盘前用同一份校验；
 *       服务端读取器（lib/mobile-pet-assets.js）读回后校验并按 id 取文件；
 *       手机只拿 `publicPetAssetManifest()`（不带本机/相对文件路径）。
 * @exports PET_ASSET_SCHEMA, PET_ASSET_PACK_ID, PET_ASSET_MIN_CLIENT_VERSION, PET_ASSET_MIN_PROTOCOL,
 *          PET_ASSET_MAX_FILE_BYTES, PET_ASSET_MAX_TOTAL_BYTES, PET_ASSET_MAX_ENTRIES,
 *          PET_ASSET_MAX_MANIFEST_BYTES, PET_ASSET_ID_RE, PET_ASSET_VERSION_RE, PET_ASSET_SHA256_RE,
 *          PET_ASSET_FORMS, PET_ASSET_KINDS, PET_ASSET_ROLES, PET_ASSET_MIME_BY_EXT,
 *          petAssetFileOk, petAssetSha256, petAssetVersionOf, validatePetAssetManifest,
 *          publicPetAssetManifest, petAssetSummary
 * @depends node:crypto（Node-only；不进 `/m/shared/`，浏览器不加载本文件）
 * @note 手机端只是一次性下载整包条目（按 id），**客户端不提交 manifest 让服务端信任**：
 *       `pet.assets` 下发的是服务端自己读盘校验过的公开视图；下载用 `{action:'download', petAsset:id}`，
 *       由服务端按自己的 manifest 找文件并再校验 size/sha256。
 * @ai 改这里前：① 只增字段不改已有语义（旧 manifest 仍能读/旧客户端忽略新字段）；
 *     ② 绝不把绝对路径/`file` 字段放进公开视图；③ 上限（单文件/总量/条目数）要一起改 tests 与 docs；
 *     ④ 版本号由 entries 的 id+sha256 派生（`pet-v1-<12hex>`），内容变了版本必变。
 */
import crypto from 'node:crypto';

/** manifest schema 版本（契约结构，不是手机协议 v1）。 */
export const PET_ASSET_SCHEMA = 1;
/** 素材包固定 id（手机按它识别/缓存）。 */
export const PET_ASSET_PACK_ID = 'genzai-pet-assets';
/** 素材包功能起算的手机客户端版本（信息字段；服务端不按它拒绝旧客户端）。 */
export const PET_ASSET_MIN_CLIENT_VERSION = '1.28.0';
/** 手机协议版本（与 genzai-mobile/v1 的 `v:1` 一致；信息字段）。 */
export const PET_ASSET_MIN_PROTOCOL = 1;
/** 单个素材上限 2MB（实测最大条目 <1MB；给后续动作留余量）。 */
export const PET_ASSET_MAX_FILE_BYTES = 2 * 1024 * 1024;
/** 整包上限 13MB（flash 全量 + pro 手机精选 + 鲸鱼；手机按需下载，不一次拉完）。 */
export const PET_ASSET_MAX_TOTAL_BYTES = 13 * 1024 * 1024;
/** 条目数上限（防 manifest 爆炸/循环膨胀）。 */
export const PET_ASSET_MAX_ENTRIES = 64;
/** manifest 文件体积上限（128KB）。 */
export const PET_ASSET_MAX_MANIFEST_BYTES = 128 * 1024;
/** 素材条目 id：小写字母开头，只能小写字母/数字/连字符，≤48。 */
export const PET_ASSET_ID_RE = /^[a-z][a-z0-9-]{0,47}$/;
/** 内容版本：`pet-v1-` + 12 位小写 hex（由 entries 派生）。 */
export const PET_ASSET_VERSION_RE = /^pet-v1-[a-f0-9]{12}$/;
export const PET_ASSET_SHA256_RE = /^[a-f0-9]{64}$/;
export const PET_ASSET_FORMS = Object.freeze(['pro', 'flash', 'whale']);
export const PET_ASSET_KINDS = Object.freeze(['video', 'image', 'json']);
export const PET_ASSET_ROLES = Object.freeze(['preview', 'sprite', 'blink', 'meta']);
export const PET_ASSET_MIME_BY_EXT = Object.freeze({
  webm: 'video/webm',
  png: 'image/png',
  json: 'application/json',
});

function fail(error, hint = '在电脑上重新生成手机素材包后再试') {
  return { ok: false, code: 'PET_ASSETS_CORRUPT', error: String(error ?? '素材包校验失败'), hint };
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function isSafeToken(value, max = 32) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}

/** 相对文件路径白名单：`<form>/<name>.<ext>` 或 `<form>/<sub>/<name>.<ext>`；无 `..`/盘符/反斜杠/绝对路径。 */
export function petAssetFileOk(file) {
  const text = String(file ?? '');
  if (!text || text.length > 120 || text.includes('\\') || text.startsWith('/') || text.includes(':')) return false;
  const parts = text.split('/');
  if (parts.length < 2 || parts.length > 3) return false;
  for (const part of parts) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part) || part === '.' || part === '..') return false;
  }
  const ext = parts[parts.length - 1].split('.').pop()?.toLowerCase() ?? '';
  return Object.prototype.hasOwnProperty.call(PET_ASSET_MIME_BY_EXT, ext);
}

/** SHA-256（hex 小写）；接受 Buffer/Uint8Array/string。 */
export function petAssetSha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * 内容版本：entries 按 id 排序，取 `id:sha256` 拼串后 SHA-256 前 12 位。
 * 只跟文件内容有关（与 generatedAt/构建时间无关），重跑构建不会无故让手机缓存失效。
 */
export function petAssetVersionOf(entries) {
  const rows = (Array.isArray(entries) ? entries : [])
    .map((entry) => `${String(entry?.id ?? '')}:${String(entry?.sha256 ?? '')}`)
    .sort();
  return `pet-v1-${crypto.createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 12)}`;
}

/** 校验 forms[form] 的条目引用：值必须是同形态的真实条目 id。 */
function checkEntryRef(value, form, entryForms, field) {
  const id = String(value ?? '');
  if (!PET_ASSET_ID_RE.test(id)) return `${field} 引用了非法条目`;
  if (entryForms.get(id) !== form) return `${field} 引用了不存在/不同形态的条目`;
  return '';
}

/**
 * 校验 manifest 结构、上限、引用与内容版本（不读盘、不校验文件字节；文件 size/sha 由读取器校验）。
 * @param {unknown} raw JSON.parse 出来的对象
 * @returns {{ok:true, manifest:object}|{ok:false, code:string, error:string, hint:string}}
 */
export function validatePetAssetManifest(raw) {
  const src = asObject(raw);
  if (!src) return fail('manifest 不是对象');
  if (src.schema !== PET_ASSET_SCHEMA) return fail('manifest schema 不支持');
  if (src.id !== PET_ASSET_PACK_ID) return fail('素材包 id 不对');
  if (typeof src.version !== 'string' || !PET_ASSET_VERSION_RE.test(src.version)) return fail('素材包版本格式不对');
  if (typeof src.generatedAt !== 'string' || !Number.isFinite(Date.parse(src.generatedAt))) return fail('generatedAt 不对');
  if (src.minClientVersion !== undefined && (typeof src.minClientVersion !== 'string' || src.minClientVersion.length > 24)) {
    return fail('minClientVersion 不对');
  }
  if (!Array.isArray(src.entries) || src.entries.length === 0 || src.entries.length > PET_ASSET_MAX_ENTRIES) {
    return fail('素材条目数不对');
  }
  const entries = [];
  const ids = new Set();
  const entryForms = new Map();
  let totalBytes = 0;
  for (const item of src.entries) {
    const entry = asObject(item);
    if (!entry) return fail('素材条目不是对象');
    if (typeof entry.id !== 'string' || !PET_ASSET_ID_RE.test(entry.id)) return fail('素材条目 id 不合法');
    if (ids.has(entry.id)) return fail('素材条目 id 重复');
    if (!PET_ASSET_FORMS.includes(entry.form)) return fail('素材形态不合法');
    if (!PET_ASSET_KINDS.includes(entry.kind)) return fail('素材类型不合法');
    if (!petAssetFileOk(entry.file)) return fail('素材文件路径不合法');
    const ext = String(entry.file).split('/').pop().split('.').pop().toLowerCase();
    if (PET_ASSET_MIME_BY_EXT[ext] !== entry.mime) return fail('素材类型与扩展名不一致');
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || entry.bytes > PET_ASSET_MAX_FILE_BYTES) {
      return fail('素材条目大小超限');
    }
    if (typeof entry.sha256 !== 'string' || !PET_ASSET_SHA256_RE.test(entry.sha256)) return fail('素材 sha256 不合法');
    if (entry.label !== undefined && (typeof entry.label !== 'string' || entry.label.length > 40)) return fail('素材标签太长');
    if (entry.action !== undefined && !isSafeToken(entry.action, 32)) return fail('素材 action 不合法');
    if (entry.role !== undefined && !PET_ASSET_ROLES.includes(entry.role)) return fail('素材 role 不合法');
    if (entry.loop !== undefined && typeof entry.loop !== 'boolean') return fail('素材 loop 不合法');
    if (entry.oneShot !== undefined && typeof entry.oneShot !== 'boolean') return fail('素材 oneShot 不合法');
    ids.add(entry.id);
    entryForms.set(entry.id, entry.form);
    totalBytes += entry.bytes;
    entries.push(entry);
  }
  if (totalBytes > PET_ASSET_MAX_TOTAL_BYTES) return fail('素材包总体积超限');
  if (src.version !== petAssetVersionOf(entries)) return fail('素材包版本与内容不一致');

  const forms = asObject(src.forms);
  if (!forms) return fail('缺少形态表');
  for (const key of Object.keys(forms)) {
    if (!PET_ASSET_FORMS.includes(key)) return fail('形态表出现未知形态');
    const form = asObject(forms[key]);
    if (!form) return fail('形态定义不是对象');
    if (!['frames', 'sprites'].includes(String(form.render ?? ''))) return fail('形态渲染方式不合法');
    if (typeof form.label !== 'string' || !form.label || form.label.length > 40) return fail('形态名称不合法');
    let bad = checkEntryRef(form.default, key, entryForms, 'default');
    if (bad) return fail(bad);
    if (form.preview !== undefined && form.preview !== '') {
      bad = checkEntryRef(form.preview, key, entryForms, 'preview');
      if (bad) return fail(bad);
    }
    for (const mapName of ['actions', 'expressions']) {
      const map = asObject(form[mapName]);
      if (!map) return fail(`形态 ${key} 缺少 ${mapName}`);
      if (Object.keys(map).length > 48) return fail(`形态 ${key} 的 ${mapName} 太多`);
      for (const [semantic, ref] of Object.entries(map)) {
        if (!isSafeToken(semantic, 32)) return fail('映射键不合法');
        bad = checkEntryRef(ref, key, entryForms, mapName);
        if (bad) return fail(bad);
      }
    }
    if (form.expressionFx !== undefined) {
      const fx = asObject(form.expressionFx);
      if (!fx) return fail('expressionFx 不是对象');
      for (const [semantic, value] of Object.entries(fx)) {
        if (!isSafeToken(semantic, 32) || !isSafeToken(value, 20)) return fail('expressionFx 不合法');
      }
    }
    for (const field of ['blink', 'meta']) {
      if (form[field] !== undefined && form[field] !== '') {
        bad = checkEntryRef(form[field], key, entryForms, field);
        if (bad) return fail(bad);
      }
    }
    if (form.anim !== undefined) {
      const anim = asObject(form.anim);
      if (!anim) return fail('anim 不是对象');
      const numbers = [];
      const collect = (value, depth = 0) => {
        if (depth > 3) return;
        if (typeof value === 'number') { numbers.push(value); return; }
        if (Array.isArray(value)) { for (const item of value.slice(0, 16)) collect(item, depth + 1); return; }
        const obj = asObject(value);
        if (obj) for (const [k, v] of Object.entries(obj).slice(0, 24)) { if (isSafeToken(k, 24)) collect(v, depth + 1); }
      };
      collect(anim);
      if (numbers.length > 48 || numbers.some((n) => !Number.isFinite(n) || Math.abs(n) > 1e9)) return fail('anim 数值不合法');
    }
  }
  // P72-S9：flash 旧帧包已归档，flash 形态变为可选（新 flash 走独立 motion 素材包）；pro 与 whale 必须保留。
  for (const form of ['pro', 'whale']) if (!forms[form]) return fail('缺少形态：' + form);
  if (!forms.flash && (entries.some((entry) => entry.form === 'flash') || (src.licenses && asObject(src.licenses) && asObject(src.licenses).flash))) {
    return fail('缺少形态：flash');
  }

  const licenses = asObject(src.licenses);
  if (licenses) {
    for (const [key, value] of Object.entries(licenses)) {
      if (!PET_ASSET_FORMS.includes(key)) return fail('许可表出现未知形态');
      const lic = asObject(value);
      if (!lic) return fail('许可条目不是对象');
      for (const field of ['name', 'attribution']) {
        if (typeof lic[field] !== 'string' || lic[field].length > 400) return fail('许可字段不合法');
      }
      if (typeof lic.commercialUse !== 'boolean') return fail('许可 commercialUse 不合法');
    }
  }
  return { ok: true, manifest: src };
}

/**
 * 给手机的公开视图：去掉内部 `file`/`source`/构建信息；只留播放所需的 id/类型/sha/字节/标签/映射。
 * 只拷贝白名单字段（不 spread 原始对象，避免把未来新增的内部字段带出去）。
 */
export function publicPetAssetManifest(manifest) {
  const src = asObject(manifest) ?? {};
  const entries = (Array.isArray(src.entries) ? src.entries : []).map((entry) => {
    const row = { id: entry.id, form: entry.form, kind: entry.kind, mime: entry.mime, bytes: entry.bytes, sha256: entry.sha256 };
    if (entry.label) row.label = entry.label;
    if (entry.action) row.action = entry.action;
    if (entry.role) row.role = entry.role;
    if (entry.kind === 'video') { row.loop = entry.loop === true; row.oneShot = entry.oneShot === true; }
    return row;
  });
  const forms = {};
  for (const formName of PET_ASSET_FORMS) {
    const form = asObject(src.forms?.[formName]);
    if (!form) continue;
    const row = {
      label: form.label,
      render: form.render,
      ...(form.note ? { note: String(form.note) } : {}),
      default: form.default,
      ...(form.preview ? { preview: form.preview } : {}),
      size: (() => {
        const size = asObject(form.size) ?? {};
        const out = {};
        for (const [key, value] of Object.entries(size)) {
          if (isSafeToken(key, 24) && typeof value === 'number' && Number.isFinite(value)) out[key] = value;
        }
        return out;
      })(),
      actions: { ...(asObject(form.actions) ?? {}) },
      expressions: { ...(asObject(form.expressions) ?? {}) },
      ...(asObject(form.expressionFx) ? { expressionFx: { ...form.expressionFx } } : {}),
      ...(form.blink ? { blink: form.blink } : {}),
      ...(form.meta ? { meta: form.meta } : {}),
      ...(asObject(form.anim) ? { anim: JSON.parse(JSON.stringify(form.anim)) } : {}),
    };
    forms[formName] = row;
  }
  const licenses = {};
  for (const formName of PET_ASSET_FORMS) {
    const lic = asObject(src.licenses?.[formName]);
    if (!lic) continue;
    licenses[formName] = {
      name: String(lic.name ?? ''),
      commercialUse: lic.commercialUse === true,
      attribution: String(lic.attribution ?? ''),
    };
  }
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  return {
    schema: src.schema,
    id: src.id,
    version: src.version,
    generatedAt: src.generatedAt,
    minClientVersion: String(src.minClientVersion ?? ''),
    protocol: PET_ASSET_MIN_PROTOCOL,
    count: entries.length,
    totalBytes,
    limits: { maxFileBytes: PET_ASSET_MAX_FILE_BYTES, maxTotalBytes: PET_ASSET_MAX_TOTAL_BYTES },
    licenses,
    forms,
    entries,
  };
}

/** `pet.status` 里用的紧凑摘要（无条目/无路径）。 */
export function petAssetSummary(manifest) {
  const src = asObject(manifest);
  if (!src) return { available: false };
  return {
    available: true,
    id: src.id,
    version: src.version,
    count: Array.isArray(src.entries) ? src.entries.length : 0,
    totalBytes: Array.isArray(src.entries)
      ? src.entries.reduce((sum, entry) => sum + (Number(entry?.bytes) || 0), 0)
      : 0,
    forms: Object.keys(asObject(src.forms) ?? {}).filter((name) => PET_ASSET_FORMS.includes(name)),
  };
}

export default {
  PET_ASSET_SCHEMA,
  PET_ASSET_PACK_ID,
  PET_ASSET_MIN_CLIENT_VERSION,
  PET_ASSET_MIN_PROTOCOL,
  PET_ASSET_MAX_FILE_BYTES,
  PET_ASSET_MAX_TOTAL_BYTES,
  PET_ASSET_MAX_ENTRIES,
  PET_ASSET_MAX_MANIFEST_BYTES,
  PET_ASSET_ID_RE,
  PET_ASSET_VERSION_RE,
  PET_ASSET_SHA256_RE,
  PET_ASSET_FORMS,
  PET_ASSET_KINDS,
  PET_ASSET_ROLES,
  PET_ASSET_MIME_BY_EXT,
  petAssetFileOk,
  petAssetSha256,
  petAssetVersionOf,
  validatePetAssetManifest,
  publicPetAssetManifest,
  petAssetSummary,
};
