/**
 * @file src/character-card.js
 * @role 六维角色卡的归一化、自定义项、补丁、统计、渲染（纯逻辑，不读文件）
 * @exports emptyCharacterCard, normalizeCharacterCard, getFieldValue, applyCardPatch, applyCardTemplate,
 *          cardStats, renderCharacterCard, previewCharacterCard, cardHasContent, schemaForCard,
 *          addCustomField, removeCardField, restoreCardFields, activeFieldList, classifyRemovedFields,
 *          trimCardToCore, cardAsTemplate, applyCardTemplateSnapshot, CARD_AUDIENCES, CUSTOM_LIMITS,
 *          audienceAllows
 * @depends character-card-schema.js
 * @note 角色卡是「自我描述」，不是身份本身；真实经历在 memory-v2。渲染时只输出非空字段，
 *       永远不输出 visibility=secret 的字段；private 字段只在私聊/桌宠 audience 输出。
 *       字段来源有两类：schema 原版字段（可隐藏、可一键补全）与主人自定义字段（可增删）。
 * @ai 改这个文件前：① 字段表在 character-card-schema.js，不要在这里加原版字段；
 *     ② 自定义项存在 `customFields`（按 "维度.子维" 分组），隐藏的原版字段存在 `removedFields`；
 *     ③ 原版字段删除只隐藏、保留值，方便一键补全；自定义项删除会同时清掉定义与值（写盘前宿主已备份）；
 *     ④ 渲染顺序固定 际→形→喜→识→业→神，每个子维内先原版字段、后自定义字段。
 */
import {
  CARD_VERSION, CARD_PRINCIPLES, DIMENSIONS, FIELD_INDEX, FIELD_LIST, DEFAULT_TEMPLATE_NAME,
  DEFAULT_CARD_VALUES, CORE_FIELD_PATHS, EXTRA_FIELD_PATHS, isCoreField,
} from './character-card-schema.js';

/** 允许的注入场景。all 仅给管理端调试，不会用于 QQ/B站 提示词。 */
export const CARD_AUDIENCES = Object.freeze(['qq-group', 'qq-private', 'bili', 'pet', 'all']);

/** 自定义字段限制：每子维最多 20 项，标签最多 30 字。 */
export const CUSTOM_LIMITS = Object.freeze({ perGroup: 20, labelChars: 30 });

const MAX_SHORT = 500;
const MAX_LONG = 4000;

function safeString(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

function maxCharsOf(field) {
  return field.multiline ? MAX_LONG : MAX_SHORT;
}

function clampText(value, field) {
  const text = safeString(value);
  const max = maxCharsOf(field);
  return text.length > max ? text.slice(0, max) : text;
}

function isoNow(now) {
  return new Date(Number(now) || Date.now()).toISOString();
}

function sanitizeFieldId(value) {
  return String(value ?? '').trim().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

function newCustomId(used) {
  let id = '';
  do {
    id = `cf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  } while (used.has(id));
  return id;
}

/** 原版字段的空值表（自定义字段在 normalize 时另行补空）。 */
function blankCardValues() {
  const values = {};
  for (const dimension of DIMENSIONS) {
    values[dimension.id] = {};
    for (const group of dimension.groups) {
      values[dimension.id][group.id] = {};
      for (const field of group.fields) values[dimension.id][group.id][field.id] = '';
    }
  }
  return values;
}

function groupDefOf(dimensionId, groupId) {
  const dimension = DIMENSIONS.find((item) => item.id === dimensionId);
  const group = dimension?.groups.find((item) => item.id === groupId);
  return dimension && group ? { dimension, group } : null;
}

/**
 * 归一化自定义字段表：只保留合法维度/子维；id 唯一、标签非空；每子维限 20 项。
 * @returns {Record<string, Array<{id:string,label:string,multiline:boolean,visibility:'public'|'private',createdAt:string,updatedAt:string}>>}
 */
function normalizeCustomFields(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [groupPath, list] of Object.entries(raw)) {
    const [dimensionId, groupId] = String(groupPath).split('.');
    const found = groupDefOf(dimensionId, groupId);
    if (!found || !Array.isArray(list)) continue;
    const used = new Set(found.group.fields.map((field) => field.id));
    const items = [];
    for (const item of list) {
      const label = safeString(item?.label).replace(/[\r\n]+/g, ' ').slice(0, CUSTOM_LIMITS.labelChars);
      if (!label) continue;
      let id = sanitizeFieldId(item?.id);
      if (!id || used.has(id)) id = newCustomId(used);
      used.add(id);
      items.push({
        id,
        label,
        multiline: item?.multiline === true,
        visibility: found.group.visibility === 'private' || item?.visibility === 'private' ? 'private' : 'public',
        createdAt: safeString(item?.createdAt) || isoNow(),
        updatedAt: safeString(item?.updatedAt) || isoNow(),
      });
      if (items.length >= CUSTOM_LIMITS.perGroup) break;
    }
    if (items.length) out[`${dimensionId}.${groupId}`] = items;
  }
  return out;
}

/** 隐藏的原版字段只记 path；未知/自定义 path 一并丢弃。 */
function normalizeRemovedFields(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const path = String(item ?? '').trim();
    if (!FIELD_INDEX.has(path) || out.includes(path)) continue;
    out.push(path);
  }
  return out;
}

/**
 * P58：`removedFields` 里哪些是「默认隐藏」（冷门且空，迁移/新角色写入），哪些是「用户手动隐藏」。
 * 两者都在 removedFields 里（补全/回滚只需清这一个表），但界面上要分开说；
 * `userHiddenFields` 显式记录用户点 × 隐藏的原版项，自动显示已填冷门项时不会把它放出来。
 */
export function classifyRemovedFields(card) {
  const removed = normalizeRemovedFields(card?.removedFields);
  const userHiddenSet = new Set(normalizeRemovedFields(card?.userHiddenFields));
  const defaultHidden = [];
  const userHidden = [];
  for (const path of removed) {
    const field = FIELD_INDEX.get(path);
    const filled = Boolean(getFieldValue(card, path));
    const isDefaultHidden = field.tier === 'extra' && !filled && !userHiddenSet.has(path);
    if (isDefaultHidden) defaultHidden.push(path);
    else userHidden.push(path);
  }
  return { defaultHidden, userHidden };
}

/** 自定义字段 → 与 FIELD_LIST 同形的定义（供 UI / 渲染 / 统计共用）。 */
function customFieldDefs(customFields) {
  const out = [];
  for (const [groupPath, list] of Object.entries(customFields ?? {})) {
    const [dimensionId, groupId] = String(groupPath).split('.');
    const found = groupDefOf(dimensionId, groupId);
    if (!found || !Array.isArray(list)) continue;
    for (const item of list) {
      out.push({
        id: item.id,
        label: item.label,
        path: `${dimensionId}.${groupId}.${item.id}`,
        dimension: dimensionId,
        dimensionLabel: found.dimension.label,
        group: groupId,
        groupLabel: found.group.label,
        multiline: item.multiline === true,
        visibility: item.visibility === 'private' ? 'private' : 'public',
        suggest: [],
        // 自定义项是主人自己加的，永远算「可见」，不参与核心/冷门默认隐藏。
        tier: 'core',
        custom: true,
        createdAt: item.createdAt || '',
        updatedAt: item.updatedAt || '',
      });
    }
  }
  return out;
}

/**
 * 当前卡实际参与编辑/统计/渲染的字段（原版隐藏项已排除，自定义项已追加）。
 *
 * P58 分层：默认（includeExtra=false）只返回「没被隐藏」的字段；隐藏由 `removedFields` 决定：
 * - 迁移只把「冷门且空」的路径写进去，所以她填过的字段永远不会被默认隐藏；
 * - 用户手动隐藏的原版项（`userHiddenFields`）也同样排除；
 * - `includeExtra=true` 用于「显示全部 173 项」：返回全部原版字段，用 `hidden` 标出被隐藏的。
 * 每一项都带 `tier`（core/extra）、`hidden`、`defaultHidden`（冷门且空）。
 */
export function activeFieldList(card, { includeExtra = false } = {}) {
  const removed = new Set(Array.isArray(card?.removedFields) ? card.removedFields : []);
  const custom = customFieldDefs(card?.customFields);
  const customByGroup = new Map();
  for (const field of custom) {
    const key = `${field.dimension}.${field.group}`;
    if (!customByGroup.has(key)) customByGroup.set(key, []);
    customByGroup.get(key).push(field);
  }
  const fields = [];
  for (const dimension of DIMENSIONS) {
    for (const group of dimension.groups) {
      for (const field of group.fields) {
        const path = `${dimension.id}.${group.id}.${field.id}`;
        const hidden = removed.has(path);
        if (!includeExtra && hidden) continue;
        const tier = field.tier === 'extra' ? 'extra' : 'core';
        const value = getFieldValue(card, path);
        fields.push({
          ...field,
          path,
          dimension: dimension.id,
          dimensionLabel: dimension.label,
          group: group.id,
          groupLabel: group.label,
          visibility: field.visibility || group.visibility || 'public',
          multiline: field.multiline === true,
          suggest: Array.isArray(field.suggest) ? field.suggest : [],
          tier,
          hidden,
          // 默认隐藏 = 冷门且空（迁移/新角色把它写进 removedFields）；用户隐藏另算。
          defaultHidden: tier === 'extra' && !value,
          userHidden: hidden && !(tier === 'extra' && !value),
          custom: false,
        });
      }
      for (const field of customByGroup.get(`${dimension.id}.${group.id}`) ?? []) fields.push(field);
    }
  }
  return fields;
}

/** path → 字段定义（当前卡有效字段）。 */
function fieldIndexForCard(card) {
  return new Map(activeFieldList(card).map((field) => [field.path, field]));
}

/** 空卡：values 全为空串（不是模板默认值）；customFields/removedFields 为空。 */
export function emptyCharacterCard({ name = '', characterId = '', now = Date.now() } = {}) {
  return {
    version: CARD_VERSION,
    characterId: String(characterId || ''),
    name: safeString(name).slice(0, 40),
    updatedAt: isoNow(now),
    generatedAt: '',
    source: 'manual',
    values: blankCardValues(),
    fieldMeta: {},
    customFields: {},
    removedFields: [],
    userHiddenFields: [],
    legacy: { personaText: '', importedAt: '' },
  };
}

/**
 * P58：新角色默认只给核心字段——把「冷门且空」的原版项并进隐藏清单（值不动）。
 * 之后点「显示全部 173 项」能看见它们，点「补全原版」能恢复；已填写的冷门项不会被隐藏。
 */
export function trimCardToCore(card, { now = Date.now() } = {}) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const removed = new Set(next.removedFields);
  for (const path of EXTRA_FIELD_PATHS) {
    if (!getFieldValue(next, path)) removed.add(path);
  }
  next.removedFields = FIELD_LIST.filter((field) => removed.has(field.path)).map((field) => field.path);
  next.updatedAt = isoNow(now);
  return next;
}

/**
 * P58-R14-fix1：页面/接口「展示用」的卡。
 * 角色还没有 character-card.json（刚建、还没保存过，或只有旧 persona.md）时，先按「核心 ∪ 已填」裁剪一份视图，
 * 打开页面就是 107 项量级而不是 173 项全摆出来；**不写盘**，第一次保存才真正落 removedFields（可补全）。
 * 已有卡的走原样，保证「清空 removedFields = 恢复全部」这条可逆语义不被打破。
 */
export function displayCardFor(card, { hasCardFile = true, now = Date.now() } = {}) {
  return hasCardFile ? card : trimCardToCore(card, { now });
}

/** 归一化：保留有效原版/自定义字段，未知键丢弃；旧数据缺字段补空串。 */
export function normalizeCharacterCard(raw, { name = '', characterId = '', now = Date.now() } = {}) {
  const base = emptyCharacterCard({ name, characterId, now });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  const customFields = normalizeCustomFields(raw.customFields);
  const userHiddenFields = normalizeRemovedFields(raw.userHiddenFields);
  let removedFields = normalizeRemovedFields([
    ...normalizeRemovedFields(raw.removedFields),
    ...userHiddenFields,
  ]);
  // P58：冷门项一旦被写上值，就自动回到默认可见（「已填必留」）；用户手动隐藏的除外。
  {
    const userHiddenSet = new Set(userHiddenFields);
    removedFields = removedFields.filter((path) => {
      if (userHiddenSet.has(path)) return true;
      const field = FIELD_INDEX.get(path);
      if (!field || field.tier !== 'extra') return true;
      const [dimension, group, id] = path.split('.');
      return !String(raw?.values?.[dimension]?.[group]?.[id] ?? '').trim();
    });
  }
  const values = blankCardValues();
  for (const field of FIELD_LIST) {
    const [dimension, group, id] = field.path.split('.');
    const candidate = raw?.values?.[dimension]?.[group]?.[id];
    if (candidate !== undefined && candidate !== null) {
      values[dimension][group][id] = clampText(candidate, field);
    }
  }
  // 自定义字段的值也走同一张 values 表；隐藏的原版字段仍保留值，方便补全。
  for (const field of customFieldDefs(customFields)) {
    const candidate = raw?.values?.[field.dimension]?.[field.group]?.[field.id];
    values[field.dimension][field.group][field.id] = candidate === undefined || candidate === null ? '' : clampText(candidate, field);
  }

  const fieldMeta = {};
  const sourceMeta = raw.fieldMeta && typeof raw.fieldMeta === 'object' ? raw.fieldMeta : {};
  for (const field of [...FIELD_LIST, ...customFieldDefs(customFields)]) {
    const item = sourceMeta[field.path];
    if (!item || typeof item !== 'object') continue;
    const source = ['template', 'owner', 'model', 'migration'].includes(item.source) ? item.source : 'owner';
    fieldMeta[field.path] = { source, at: safeString(item.at) || base.updatedAt };
  }

  const legacyText = safeString(raw?.legacy?.personaText);
  return {
    version: CARD_VERSION,
    characterId: String(raw.characterId || characterId || '').slice(0, 80),
    name: safeString(raw.name || name).slice(0, 40),
    updatedAt: safeString(raw.updatedAt) || base.updatedAt,
    generatedAt: safeString(raw.generatedAt),
    source: ['manual', 'model', 'migration'].includes(raw.source) ? raw.source : 'manual',
    values,
    fieldMeta,
    customFields,
    removedFields,
    userHiddenFields,
    legacy: {
      personaText: legacyText.slice(0, 64 * 1024),
      importedAt: safeString(raw?.legacy?.importedAt),
    },
  };
}

export function getFieldValue(card, path) {
  const [dimension, group, id] = String(path ?? '').split('.');
  if (!dimension || !group || !id) return '';
  return safeString(card?.values?.[dimension]?.[group]?.[id]);
}

/** 把嵌套 patch 展开为 path→value；不在当前卡有效字段里的 path 进 unknown。 */
function flattenPatch(patch, knownIndex) {
  const flat = new Map();
  const unknown = [];
  const walk = (node, prefix) => {
    if (node === null || node === undefined) return;
    if (typeof node !== 'object' || Array.isArray(node)) {
      if (prefix) flat.set(prefix, node);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const next = prefix ? `${prefix}.${key}` : key;
      if (value && typeof value === 'object' && !Array.isArray(value)) walk(value, next);
      else flat.set(next, value);
    }
  };
  walk(patch, '');
  for (const path of [...flat.keys()]) {
    if (!knownIndex.has(path)) {
      unknown.push(path);
      flat.delete(path);
    }
  }
  return { flat, unknown };
}

/**
 * 应用局部补丁。自定义字段与普通字段同路径规则；已隐藏的原版字段视为未知字段。
 * @param {object} card 任意卡（内部会 normalize）
 * @param {object} patch 嵌套对象（例如 {ji:{identity:{realName:'鲸鲸'}}}）
 * @param {{source?:'owner'|'model'|'template', onlyEmpty?:boolean, force?:boolean, now?:number,
 *          audience?:'qq-group'|'qq-private'|'bili'|'pet'|null}} options
 *        audience 非空时，当前场景不可见的字段不会写入，并出现在 forbidden 里（桥接据此返回 403）。
 * @returns {{card:object, changed:Array, skipped:Array, unknown:string[], forbidden:Array}}
 */
export function applyCardPatch(card, patch, { source = 'owner', onlyEmpty = false, protectAnyFilled = false, force = false, now = Date.now(), audience = null } = {}) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const fieldIndex = fieldIndexForCard(next);
  const { flat, unknown } = flattenPatch(patch, fieldIndex);
  const forbidden = [];
  if (audience) {
    // 不可见字段不是“未知字段”：它存在，只是当前场景不许写。
    // 先整批挑出来；只要有 forbidden 就整次拒绝，连可见字段也不落，避免部分写入。
    for (const path of [...flat.keys()]) {
      const field = fieldIndex.get(path);
      if (field && !audienceAllows(field, audience)) {
        forbidden.push({ path, label: field.label });
        flat.delete(path);
      }
    }
    if (forbidden.length) return { card: next, changed: [], skipped: [], unknown, forbidden };
  }
  const changed = [];
  const skipped = [];
  for (const [path, rawValue] of flat) {
    const field = fieldIndex.get(path);
    if (!field) continue;
    const before = getFieldValue(next, path);
    const value = clampText(rawValue, field);
    const meta = next.fieldMeta[path];
    // onlyEmpty：只补空字段，或上次就是模型写的（模型可以续写）；主人字段不碰。
    // protectAnyFilled：主人点「从记忆生成」/「从旧卡提取」时连模型旧值也不覆盖，先保住已填内容。
    if (onlyEmpty && !force && before && (protectAnyFilled || meta?.source !== 'model')) {
      skipped.push({ path, label: field.label, reason: protectAnyFilled ? '已有内容，保留' : '已由主人填写，保留' });
      continue;
    }
    if (before === value) {
      skipped.push({ path, label: field.label, reason: '没有变化' });
      continue;
    }
    next.values[field.dimension][field.group][field.id] = value;
    next.fieldMeta[path] = { source, at: isoNow(now) };
    changed.push({ path, label: field.label, oldValue: before, value });
  }
  if (changed.length) next.updatedAt = isoNow(now);
  return { card: next, changed, skipped, unknown, forbidden };
}

/** 填默认模板：默认只补空字段；overwrite=true 才覆盖非空；已隐藏的原版字段不复活。 */
export function applyCardTemplate(card, { overwrite = false, source = 'template', now = Date.now() } = {}) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const removed = new Set(next.removedFields);
  const changed = [];
  for (const field of FIELD_LIST) {
    if (removed.has(field.path)) continue;
    // P58：填模板只写核心字段；冷门字段保持空白，等她自己补或点「显示全部」。
    if (!isCoreField(field.path)) continue;
    const value = safeString(DEFAULT_CARD_VALUES?.[field.dimension]?.[field.group]?.[field.id]);
    if (!value) continue;
    const before = getFieldValue(next, field.path);
    if (before && !overwrite) continue;
    if (before === value) continue;
    next.values[field.dimension][field.group][field.id] = value;
    next.fieldMeta[field.path] = { source, at: isoNow(now) };
    changed.push({ path: field.path, label: field.label, oldValue: before, value });
  }
  if (changed.length) next.updatedAt = isoNow(now);
  return { card: next, changed };
}

/**
 * 把当前卡抽成用户模板（只存六维值/自定义项定义/隐藏项，不存记忆/存档/密钥）。
 * 存成扁平 path→value，应用时按目标卡的有效字段重新映射。
 */
export function cardAsTemplate(card, { name = '', characterId = '', now = Date.now() } = {}) {
  const normalized = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const values = {};
  // P58：设为模板只写核心原版字段；自定义项是主人自己的定义，照旧带上。
  for (const field of activeFieldList(normalized, { includeExtra: true })) {
    if (!field.custom && !isCoreField(field.path)) continue;
    const value = getFieldValue(normalized, field.path);
    if (value) values[field.path] = value;
  }
  return {
    version: 1,
    name: safeString(name || normalized.name).slice(0, 40),
    characterId: String(characterId || normalized.characterId || '').slice(0, 80),
    savedAt: isoNow(now),
    values,
    customFields: JSON.parse(JSON.stringify(normalized.customFields ?? {})),
    // 模板只携带「用户手动隐藏」的原版项；默认隐藏（冷门）不传染给目标角色。
    removedFields: classifyRemovedFields(normalized).userHidden,
  };
}

/**
 * 套用用户模板：只补空字段（overwrite=false）；自定义项按 label/id 去重后克隆定义。
 * 不复活目标卡里已隐藏的原版字段；模板里的隐藏项会并进目标卡的 removedFields。
 */
export function applyCardTemplateSnapshot(card, template, { overwrite = false, source = 'template', now = Date.now() } = {}) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const tpl = template && typeof template === 'object' ? template : {};
  const changed = [];
  const skipped = [];
  const targetPaths = new Map();

  const tplCustom = tpl.customFields && typeof tpl.customFields === 'object' ? tpl.customFields : {};
  for (const [key, list] of Object.entries(tplCustom)) {
    if (!Array.isArray(list) || !list.length) continue;
    const [dimensionId, groupId] = key.split('.');
    const found = groupDefOf(dimensionId, groupId);
    if (!found) continue;
    const targetList = Array.isArray(next.customFields[key]) ? [...next.customFields[key]] : [];
    const used = new Set([...found.group.fields.map((field) => field.id), ...targetList.map((item) => item.id)]);
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const label = safeString(item.label).replace(/[\r\n]+/g, ' ').slice(0, CUSTOM_LIMITS.labelChars);
      if (!label) continue;
      const hit = targetList.find((entry) => entry.id === item.id)
        || targetList.find((entry) => String(entry.label).toLowerCase() === label.toLowerCase());
      if (hit) {
        targetPaths.set(`${key}.${item.id}`, `${key}.${hit.id}`);
        continue;
      }
      if (targetList.length >= CUSTOM_LIMITS.perGroup) continue;
      const id = newCustomId(used);
      used.add(id);
      targetList.push({
        id,
        label,
        multiline: item.multiline === true,
        visibility: item.visibility === 'private' ? 'private' : 'public',
        createdAt: isoNow(now),
        updatedAt: isoNow(now),
      });
      targetPaths.set(`${key}.${item.id}`, `${key}.${id}`);
    }
    if (targetList.length) next.customFields[key] = targetList;
  }

  const fieldIndex = fieldIndexForCard(next);
  const values = tpl.values && typeof tpl.values === 'object' ? tpl.values : {};
  for (const [rawPath, rawValue] of Object.entries(values)) {
    const path = targetPaths.get(rawPath) || rawPath;
    const field = fieldIndex.get(path);
    if (!field) continue;
    // P58：套模板只写核心原版字段（老模板里可能还带着冷门值，忽略即可）。
    if (!field.custom && !isCoreField(path)) continue;
    const value = clampText(rawValue, field);
    const before = getFieldValue(next, path);
    if (before && !overwrite) {
      skipped.push({ path, label: field.label, reason: '已有内容，保留' });
      continue;
    }
    if (before === value) {
      skipped.push({ path, label: field.label, reason: '没有变化' });
      continue;
    }
    next.values[field.dimension][field.group][field.id] = value;
    next.fieldMeta[path] = { source, at: isoNow(now) };
    changed.push({ path, label: field.label, oldValue: before, value });
  }

  if (Array.isArray(tpl.removedFields)) {
    const removed = new Set(next.removedFields);
    for (const path of tpl.removedFields) if (FIELD_INDEX.has(path)) removed.add(path);
    next.removedFields = [...removed];
  }
  if (changed.length) next.updatedAt = isoNow(now);
  return { card: next, changed, skipped };
}

/** 每个维度已填/总数；默认按「可见字段」算（含自定义项、不含被隐藏的原版项）。 */
export function cardStats(card, { includeExtra = false } = {}) {
  const dimensions = {};
  for (const dimension of DIMENSIONS) {
    const bucket = { label: dimension.label, filled: 0, total: 0, coreTotal: 0, allTotal: 0 };
    for (const group of dimension.groups) {
      for (const field of group.fields) {
        bucket.allTotal += 1;
        if (field.tier !== 'extra') bucket.coreTotal += 1;
      }
    }
    dimensions[dimension.id] = bucket;
  }
  let filled = 0;
  let total = 0;
  for (const field of activeFieldList(card, { includeExtra })) {
    const bucket = dimensions[field.dimension];
    if (!bucket) continue;
    bucket.total += 1;
    total += 1;
    if (getFieldValue(card, field.path)) {
      bucket.filled += 1;
      filled += 1;
    }
  }
  return {
    filled,
    total,
    percent: total ? Math.round((filled / total) * 100) : 0,
    dimensions,
    // P58 分层口径：核心 107 / 冷门 66 / 全部 173；hidden = 173 - 可见（自定义项不算隐藏）。
    coreTotal: CORE_FIELD_PATHS.length,
    extraTotal: EXTRA_FIELD_PATHS.length,
    allTotal: FIELD_LIST.length,
    hidden: Math.max(0, FIELD_LIST.length - activeFieldList(card).filter((field) => !field.custom).length),
  };
}

export function cardHasContent(card) {
  return cardStats(card).filled > 0 || Boolean(safeString(card?.legacy?.personaText));
}

/** 当前场景能否看到这个字段：secret 永不可见；private 只在私聊/桌宠。 */
export function audienceAllows(field, audience) {
  if (field.visibility === 'secret') return false;
  if (audience === 'all') return true;
  if (audience === 'qq-group' || audience === 'bili') return field.visibility !== 'private';
  return true;
}

function formatValue(text) {
  const lines = String(text).split('\n');
  if (lines.length === 1) return lines[0];
  return `${lines[0]}\n${lines.slice(1).map((line) => `  ${line}`).join('\n')}`;
}

/** 按子维分组的有效字段（渲染/预览共用）。 */
function fieldsByGroup(card, { includeExtra = false } = {}) {
  const map = new Map();
  for (const field of activeFieldList(card, { includeExtra })) {
    const key = `${field.dimension}.${field.group}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(field);
  }
  return map;
}

/**
 * 渲染成注入文本。只输出非空字段；secret 永不输出；private 按 audience 过滤。
 * @returns {string}
 */
export function renderCharacterCard(card, { audience = 'qq-private', maxChars = 0, includeLegacy = true } = {}) {
  const normalized = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId });
  const name = normalized.name || '（未命名角色）';
  const lines = [
    `# 角色卡：${name}`,
    '',
    `> ${CARD_PRINCIPLES[0]}`,
    `> ${CARD_PRINCIPLES[1]}`,
    `> ${CARD_PRINCIPLES[2]}`,
    '',
  ];
  let hasBody = false;
  const byGroup = fieldsByGroup(normalized);
  const numerals = ['一', '二', '三', '四', '五', '六'];
  DIMENSIONS.forEach((dimension, index) => {
    const dimLines = [];
    for (const group of dimension.groups) {
      const groupLines = [];
      for (const field of byGroup.get(`${dimension.id}.${group.id}`) ?? []) {
        if (!audienceAllows(field, audience)) continue;
        const value = getFieldValue(normalized, field.path);
        if (!value) continue;
        groupLines.push(`- ${field.label}：${formatValue(value)}`);
      }
      if (!groupLines.length) continue;
      dimLines.push(`### ${group.label}`, ...groupLines, '');
    }
    if (!dimLines.length) return;
    hasBody = true;
    lines.push(`## ${numerals[index] || index + 1}、${dimension.label}`, '', ...dimLines);
  });
  const legacyText = includeLegacy ? safeString(normalized?.legacy?.personaText) : '';
  if (legacyText) {
    hasBody = true;
    lines.push('## 旧版人格补充', '', '> 以下内容来自旧版人格卡，按原样保留；主人可逐步拆进六维后删除。', '', legacyText, '');
  }
  if (!hasBody) return '';
  let text = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
  const budget = Math.max(0, Number(maxChars) || 0);
  if (budget > 0 && text.length > budget) {
    const cut = text.slice(0, Math.max(0, budget - 1));
    const lastNewline = cut.lastIndexOf('\n');
    text = `${(lastNewline > budget * 0.6 ? cut.slice(0, lastNewline) : cut).trimEnd()}\n\n…（角色卡超出注入上限，已截断）\n`;
  }
  return text;
}

/**
 * 预览：给界面用，额外返回字数、被省略的维度/字段。
 * @returns {{ok:true,text:string,chars:number,truncated:boolean,audience:string,omitted:Array}}
 */
export function previewCharacterCard(card, { audience = 'qq-group', maxChars = 6000 } = {}) {
  const text = renderCharacterCard(card, { audience, maxChars });
  const truncated = text.includes('…（角色卡超出注入上限，已截断）');
  const omitted = [];
  for (const field of activeFieldList(card)) {
    if (!audienceAllows(field, audience)) {
      if (!getFieldValue(card, field.path)) continue;
      omitted.push({ path: field.path, label: field.label, reason: field.visibility === 'secret' ? 'secret' : 'private' });
    }
  }
  return { ok: true, text, chars: text.length, truncated, audience, omitted };
}

/**
 * 给界面/模型用的当前卡 schema：默认只含可见字段（核心 ∪ 已填），
 * `{ includeExtra: true }` 时含全部原版字段（用于「显示全部 173 项」）。
 * 与原版 publicSchema 的字段形状保持一致，前端不需要两套渲染逻辑。
 */
export function schemaForCard(card, { includeExtra = false } = {}) {
  const normalized = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId });
  const removedSet = new Set(normalized.removedFields);
  const byGroup = fieldsByGroup(normalized, { includeExtra });
  const removedInfo = (path, label, dimension, group) => ({ path, label, dimension, group });
  const hidden = classifyRemovedFields(normalized);
  const allFields = activeFieldList(normalized, { includeExtra: true });
  return {
    version: CARD_VERSION,
    principles: [...CARD_PRINCIPLES],
    templateName: DEFAULT_TEMPLATE_NAME,
    limits: { customPerGroup: CUSTOM_LIMITS.perGroup, labelChars: CUSTOM_LIMITS.labelChars },
    includeExtra: includeExtra === true,
    counts: {
      core: CORE_FIELD_PATHS.length,
      extra: EXTRA_FIELD_PATHS.length,
      total: FIELD_LIST.length,
      // visible：当前视图的字段数（默认视图=核心∪已填；includeExtra 时=全部）；
      // visibleDefault / visibleAll 是两个口径的固定值，界面切换开关时用。
      visible: includeExtra ? allFields.length : activeFieldList(normalized).length,
      visibleDefault: activeFieldList(normalized).length,
      visibleAll: allFields.length,
      hidden: hidden.defaultHidden.length + hidden.userHidden.length,
      defaultHidden: hidden.defaultHidden.length,
      userHidden: hidden.userHidden.length,
    },
    removedFields: FIELD_LIST.filter((field) => removedSet.has(field.path))
      .map((field) => removedInfo(field.path, field.label, field.dimension, field.group)),
    defaultHiddenFields: hidden.defaultHidden.map((path) => {
      const field = FIELD_INDEX.get(path);
      return removedInfo(path, field?.label ?? path, field?.dimension ?? '', field?.group ?? '');
    }),
    userHiddenFields: hidden.userHidden.map((path) => {
      const field = FIELD_INDEX.get(path);
      return removedInfo(path, field?.label ?? path, field?.dimension ?? '', field?.group ?? '');
    }),
    dimensions: DIMENSIONS.map((dimension) => ({
      id: dimension.id,
      label: dimension.label,
      order: dimension.order,
      note: dimension.note,
      removed: dimension.groups.flatMap((group) => group.fields
        .filter((field) => removedSet.has(`${dimension.id}.${group.id}.${field.id}`))
        .map((field) => removedInfo(`${dimension.id}.${group.id}.${field.id}`, field.label, dimension.id, group.id))),
      groups: dimension.groups.map((group) => ({
        id: group.id,
        label: group.label,
        note: group.note || '',
        visibility: group.visibility || 'public',
        coreCount: group.fields.filter((field) => field.tier !== 'extra').length,
        totalCount: group.fields.length,
        removed: group.fields
          .filter((field) => removedSet.has(`${dimension.id}.${group.id}.${field.id}`))
          .map((field) => removedInfo(`${dimension.id}.${group.id}.${field.id}`, field.label, dimension.id, group.id)),
        fields: (byGroup.get(`${dimension.id}.${group.id}`) ?? []).map((field) => ({
          id: field.id,
          label: field.label,
          path: field.path,
          default: field.default ?? '',
          multiline: field.multiline === true,
          visibility: field.visibility || 'public',
          suggest: Array.isArray(field.suggest) ? field.suggest : [],
          custom: field.custom === true,
          tier: field.custom === true ? 'core' : field.tier,
          hidden: field.hidden === true,
          defaultHidden: field.defaultHidden === true,
          userHidden: field.userHidden === true,
        })),
      })),
    })),
  };
}

/** 子维路径是否合法。 */
function validGroupPath(dimensionId, groupId) {
  return Boolean(groupDefOf(dimensionId, groupId));
}

/**
 * 新增自定义项。失败返回 { code, error, hint }（宿主统一转成 400）。
 * @param {object} card
 * @param {{dimension:string,group:string,label:string,multiline?:boolean,visibility?:'public'|'private'}} payload
 */
export function addCustomField(card, payload = {}, now = Date.now()) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const dimensionId = String(payload.dimension ?? '').trim();
  const groupId = String(payload.group ?? '').trim();
  const found = groupDefOf(dimensionId, groupId);
  if (!found) return { code: 'CARD_FIELD_GROUP', error: '找不到这个维度或子维', hint: '刷新页面后重试' };
  const key = `${dimensionId}.${groupId}`;
  const list = Array.isArray(next.customFields[key]) ? next.customFields[key] : [];
  if (list.length >= CUSTOM_LIMITS.perGroup) {
    return { code: 'CARD_FIELD_LIMIT', error: `每个子维最多 ${CUSTOM_LIMITS.perGroup} 个自定义项`, hint: '先删除不用的自定义项，再添加' };
  }
  const label = safeString(payload.label).replace(/[\r\n]+/g, ' ').slice(0, CUSTOM_LIMITS.labelChars);
  if (!label) return { code: 'CARD_FIELD_LABEL', error: '新项名称不能为空', hint: '写一个人能看懂的名字，例如「口头禅」' };
  if (list.some((item) => item.label.toLowerCase() === label.toLowerCase())) {
    return { code: 'CARD_FIELD_DUPLICATE', error: `这个子维里已经有「${label}」`, hint: '换一个名字，或直接编辑已有项' };
  }
  const used = new Set([
    ...found.group.fields.map((field) => field.id),
    ...list.map((item) => item.id),
  ]);
  const item = {
    id: newCustomId(used),
    label,
    multiline: payload.multiline === true,
    visibility: found.group.visibility === 'private' || payload.visibility === 'private' ? 'private' : 'public',
    createdAt: isoNow(now),
    updatedAt: isoNow(now),
  };
  next.customFields[key] = [...list, item];
  next.values[dimensionId][groupId][item.id] = '';
  next.fieldMeta[`${key}.${item.id}`] = { source: 'owner', at: isoNow(now) };
  next.updatedAt = isoNow(now);
  return {
    card: next,
    field: {
      id: item.id,
      label: item.label,
      path: `${key}.${item.id}`,
      dimension: dimensionId,
      dimensionLabel: found.dimension.label,
      group: groupId,
      groupLabel: found.group.label,
      multiline: item.multiline,
      visibility: item.visibility,
      suggest: [],
      custom: true,
    },
  };
}

/**
 * 删除/隐藏一个字段。
 * - 原版字段：只加入 removedFields，值保留，可 restoreCardFields 补全；
 * - 自定义字段：删除定义、值与 fieldMeta（宿主在保存前已备份 character-card.json）。
 */
export function removeCardField(card, path, now = Date.now()) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const cleanPath = String(path ?? '').trim();
  const staticField = FIELD_INDEX.get(cleanPath);
  if (staticField) {
    if (next.removedFields.includes(cleanPath)) {
      return { code: 'CARD_FIELD_REMOVED', error: '这个原版字段已经隐藏了', hint: '点「补全原版」可恢复' };
    }
    next.removedFields = [...next.removedFields, cleanPath];
    if (!next.userHiddenFields.includes(cleanPath)) next.userHiddenFields = [...next.userHiddenFields, cleanPath];
    next.updatedAt = isoNow(now);
    return {
      card: next,
      removed: { path: cleanPath, label: staticField.label, custom: false, keptValue: getFieldValue(next, cleanPath) },
    };
  }
  for (const [key, list] of Object.entries(next.customFields)) {
    const item = list.find((entry) => `${key}.${entry.id}` === cleanPath);
    if (!item) continue;
    const [dimensionId, groupId] = key.split('.');
    next.customFields[key] = list.filter((entry) => entry.id !== item.id);
    if (!next.customFields[key].length) delete next.customFields[key];
    if (next.values?.[dimensionId]?.[groupId]) delete next.values[dimensionId][groupId][item.id];
    delete next.fieldMeta[cleanPath];
    next.updatedAt = isoNow(now);
    return { card: next, removed: { path: cleanPath, label: item.label, custom: true, keptValue: '' } };
  }
  return { code: 'CARD_FIELD_UNKNOWN', error: '找不到这个字段', hint: '刷新页面后重试' };
}

/**
 * 补全原版被隐藏的字段；可按维度/子维限定，不传则恢复全部。
 * 自定义字段不在此列（它们没有“原版”定义）。
 */
export function restoreCardFields(card, { dimension = '', group = '' } = {}, now = Date.now()) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const dimensionId = String(dimension ?? '').trim();
  const groupId = String(group ?? '').trim();
  if (dimensionId && !DIMENSIONS.some((item) => item.id === dimensionId)) {
    return { code: 'CARD_FIELD_GROUP', error: '找不到这个维度', hint: '刷新页面后重试' };
  }
  if (groupId && (!dimensionId || !validGroupPath(dimensionId, groupId))) {
    return { code: 'CARD_FIELD_GROUP', error: '找不到这个子维', hint: '刷新页面后重试' };
  }
  const prefix = dimensionId ? `${dimensionId}.${groupId ? `${groupId}.` : ''}` : '';
  const restored = next.removedFields.filter((path) => !prefix || path.startsWith(prefix));
  if (!restored.length) return { card: next, restored: [] };
  next.removedFields = next.removedFields.filter((path) => !restored.includes(path));
  next.userHiddenFields = next.userHiddenFields.filter((path) => !restored.includes(path));
  next.updatedAt = isoNow(now);
  return {
    card: next,
    restored: restored.map((path) => {
      const field = FIELD_INDEX.get(path);
      return { path, label: field?.label ?? path, dimension: field?.dimension ?? '', group: field?.group ?? '' };
    }),
  };
}

/** 把旧人格卡文本塞进 legacy（幂等；已有就不覆盖）。 */
export function withLegacyPersona(card, personaText, { now = Date.now() } = {}) {
  const next = normalizeCharacterCard(card, { name: card?.name, characterId: card?.characterId, now });
  const text = safeString(personaText);
  if (!text || next.legacy.personaText) return next;
  next.legacy = { personaText: text, importedAt: isoNow(now) };
  next.updatedAt = isoNow(now);
  return next;
}
