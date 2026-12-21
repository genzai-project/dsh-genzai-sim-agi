/**
 * @file lib/character-card.js
 * @role 角色卡宿主服务：读取/保存/预览/模板/自定义项/隐藏补全/模型生成
 * @exports createCharacterCardService
 * @depends src/character-persona.js, src/character-card*.js, src/memory-v2.js, src/character-home-guard.js, store
 * @note 所有用户可见写操作先过 character-home-guard.scanCard；命中密钥/证件/住址直接拒绝。写卡会重建 persona.md。
 *       角色卡/内心/技巧/记忆的隐私闸门与桥接模型写路径共用同一个模块，不再各写一套。
 *       自定义项与隐藏原版项直接写卡（不是草稿）；前端在有草稿时会先保存再调用这三个动作。
 * @ai 改这个文件前：① 字段表只在 src/character-card-schema.js；自定义项只在卡 JSON；
 *     ② 模型生成只写空/模型字段；③ 失败必须给 code/error/hint；④ 不要把卡内容或 token 写进日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_ROOT, characterPaths, readCurrentCharacter, readManifest, listCharacters, readPersonaLayerText } from '../../../src/character-persona.js';
import {
  normalizeCharacterCard, applyCardPatch, applyCardTemplate, applyCardTemplateSnapshot, cardAsTemplate,
  previewCharacterCard, cardStats, withLegacyPersona, getFieldValue, trimCardToCore, displayCardFor,
  schemaForCard, addCustomField, removeCardField, restoreCardFields,
} from '../../../src/character-card.js';
import { readUserTemplate, writeUserTemplate, templateSummary } from '../../../src/character-template-store.js';
import { readCharacterCard, writeCharacterCard, characterCardExists } from '../../../src/character-card-store.js';
import { readLongTerm, readCriticalIndex } from '../../../src/memory-v2.js';
import { renderHomePointer, homeAddresses } from '../../../src/character-home-pointer.js';
import { buildIdentityAnchor } from '../../../src/identity-anchor.js';
import { scanCard } from '../../../src/character-home-guard.js';
import { backupFile, readQqConfig } from './store.js';

const TEMPLATE_FILE = path.join(DATA_ROOT, 'character-template.json');

function fail(code, error, hint) {
  return { ok: false, code, error, hint };
}

function resolveTarget(id) {
  const current = readCurrentCharacter();
  const targetId = String(id ?? '').trim() || current?.id;
  if (!targetId) return { error: fail('NO_CHARACTER', '还没有角色', '先在「角色卡」页新建一个角色') };
  const manifest = readManifest(targetId);
  if (!manifest) return { error: fail('NO_CHARACTER', `角色不存在：${targetId}`, '刷新页面后重新选择角色') };
  return { id: targetId, manifest, paths: characterPaths(targetId), isCurrent: current?.id === targetId };
}

function readPersonaText(paths) {
  try { return fs.readFileSync(paths.persona, 'utf8'); } catch { return ''; }
}

function maxInjectChars() {
  try { return Number(readQqConfig().config?.role?.maxInjectChars) || 6000; } catch { return 6000; }
}

function cardPreviewSet(card) {
  const max = maxInjectChars();
  const audiences = [
    ['qq-group', '群聊'],
    ['qq-private', '私聊'],
    ['bili', 'B站'],
    ['pet', '桌宠'],
  ];
  return Object.fromEntries(audiences.map(([id, label]) => [id, { ...previewCharacterCard(card, { audience: id, maxChars: max }), label }]));
}

function snapshot(id, { includeExtra = false } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id });
  // 旧角色：没有 character-card.json 时，把 persona.md 作为 legacy 一起返回；
  // 已有卡时 persona.md 只是生成快照，不能再当 legacy，否则会越叠越长。
  const legacyText = card?.legacy?.personaText || (characterCardExists(target.paths.dir) ? '' : readPersonaText(target.paths));
  const withLegacy = legacyText && !card.legacy.personaText ? withLegacyPersona(card, legacyText) : card;
  // P58-R14-fix1：还没有 character-card.json 的角色（刚建、还没保存过；或只有旧 persona.md），
  // 返回时先按「核心 + 已填」裁剪一份**视图**，页面一打开就是 107 项量级，而不是 173 项全摆出来。
  // 只影响返回值，不写盘；第一次保存时 save() 会真正落 removedFields，可「补全原版」恢复。
  const displayCard = displayCardFor(withLegacy, { hasCardFile: characterCardExists(target.paths.dir) });
  const stats = cardStats(displayCard);
  return {
    ok: true,
    character: { id: target.id, name: target.manifest.name, isCurrent: target.isCurrent },
    // 角色选择/新建不依赖 /characters 单独请求：/characters 失败时页面仍能切换角色。
    characters: listCharacters(),
    card: displayCard,
    stats,
    statsAll: cardStats(displayCard, { includeExtra: true }),
    // P58：schema 只含默认可见字段（核心 ∪ 已填）；schemaAll 含全部 173 项，页面「显示全部」用。
    schema: schemaForCard(displayCard, { includeExtra: includeExtra === true }),
    schemaAll: schemaForCard(displayCard, { includeExtra: true }),
    previews: cardPreviewSet(displayCard),
    maxChars: maxInjectChars(),
    // 用户模板摘要（来自哪个角色/多少字段）；前端据此把「填模板」标成用户模板/内置模板。
    template: templateSummary(readUserTemplate(TEMPLATE_FILE)),
    hasCardFile: characterCardExists(target.paths.dir),
    paths: { card: target.paths.card, persona: target.paths.persona, legacy: target.paths.personaLegacy },
  };
}

function save(id, payload = {}, { source = 'owner', now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const card = payload?.card && typeof payload.card === 'object' ? payload.card : payload;
  const isNewCard = !characterCardExists(target.paths.dir);
  let normalized = normalizeCharacterCard(card, { name: target.manifest.name, characterId: target.id, now });
  // P58：新角色默认只给核心字段（冷门且空的写进隐藏清单；已有值不动，可点「补全原版」恢复）。
  if (isNewCard) normalized = trimCardToCore(normalized, { now });
  normalized.source = source === 'model' ? 'model' : 'manual';
  const problem = scanCard(normalized);
  if (problem) return problem;
  try {
    if (fs.existsSync(target.paths.card)) backupFile(target.paths.card, 'character-card');
    const written = writeCharacterCard(target.paths.dir, normalized, { name: target.manifest.name, now });
    return { ok: true, ...written, ...snapshot(target.id) };
  } catch (error) {
    return fail('CARD_WRITE', `角色卡写入失败：${String(error?.message ?? error)}`, '检查角色目录是否可写');
  }
}

function patch(id, body = {}, { source = 'owner', now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  const result = applyCardPatch(card, body.patch ?? body.values ?? body, {
    source: source === 'model' ? 'model' : 'owner',
    onlyEmpty: body.onlyEmpty === true,
    force: body.force === true,
    now,
  });
  if (result.unknown.length) {
    return fail('CARD_UNKNOWN_FIELD', `未知字段：${result.unknown.slice(0, 8).join('、')}`, '字段表在「角色卡」页；不要写不存在的键');
  }
  if (!result.changed.length) return { ok: true, changed: [], ...snapshot(target.id) };
  const saved = save(target.id, result.card, { source, now });
  return { ...saved, changed: result.changed, skipped: result.skipped };
}

function applyTemplate(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  const template = body.useDefault === true ? null : readUserTemplate(TEMPLATE_FILE);
  const result = template
    ? applyCardTemplateSnapshot(card, template, { overwrite: body.overwrite === true, now })
    : applyCardTemplate(card, { overwrite: body.overwrite === true, now });
  const meta = { templateSource: template ? 'user' : 'builtin', template: templateSummary(template) };
  if (!result.changed.length) return { ok: true, changed: [], ...meta, ...snapshot(target.id) };
  const saved = save(target.id, result.card, { source: 'owner', now });
  return { ...saved, changed: result.changed, skipped: result.skipped, ...meta };
}

/** 把当前角色的六维卡存成用户模板（覆盖需显式 overwrite:true）。 */
function saveAsTemplate(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const existing = readUserTemplate(TEMPLATE_FILE);
  if (existing && body.overwrite !== true) {
    return fail('CARD_TEMPLATE_EXISTS', `已经有用户模板「${existing.name}」`, '确认覆盖后再点一次「设为模板」');
  }
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  const template = cardAsTemplate(card, {
    name: String(body.name || target.manifest.name || '').trim() || target.manifest.name,
    characterId: target.id,
    now,
  });
  try {
    const written = writeUserTemplate(TEMPLATE_FILE, template);
    return { ok: true, template: templateSummary(written), overwrote: Boolean(existing), note: '新角色点「套用模板」即可只补空字段。' };
  } catch (error) {
    return fail('CARD_TEMPLATE_WRITE', `模板写入失败：${String(error?.message ?? error)}`, '检查 GENZAI 数据目录权限后重试');
  }
}

// ── 自定义项 / 隐藏原版项 ────────────────────────────────────────────────
// 这三个动作会直接写盘（不是草稿），所以前端在 dirty 时会先保存再调用，避免丢草稿。

function addField(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  const result = addCustomField(card, body, now);
  if (result.code) return fail(result.code, result.error, result.hint);
  const saved = save(target.id, result.card, { source: 'owner', now });
  if (saved.ok === false) return saved;
  return { ...saved, field: result.field, changed: [result.field.path] };
}

function removeField(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const path = String(body.path ?? '').trim();
  if (!path) return fail('CARD_FIELD_PATH', '缺少要删除的字段', '刷新页面后重试');
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  const result = removeCardField(card, path, now);
  if (result.code) return fail(result.code, result.error, result.hint);
  const saved = save(target.id, result.card, { source: 'owner', now });
  if (saved.ok === false) return saved;
  return { ...saved, removed: result.removed };
}

function restoreFields(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  const result = restoreCardFields(card, { dimension: body.dimension, group: body.group }, now);
  if (result.code) return fail(result.code, result.error, result.hint);
  if (!result.restored.length) return { ok: true, restored: [], ...snapshot(target.id) };
  const saved = save(target.id, result.card, { source: 'owner', now });
  if (saved.ok === false) return saved;
  return { ...saved, restored: result.restored };
}

function preview(id, body = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  const audience = ['qq-group', 'qq-private', 'bili', 'pet'].includes(body.audience) ? body.audience : 'qq-group';
  if (body.mode === 'pointer') {
    let owner = '主人';
    try { owner = String(readQqConfig().config?.admin?.displayName || '主人'); } catch {}
    let identityLine = '';
    try {
      identityLine = buildIdentityAnchor({
        name: target.manifest.name,
        owner,
        tone: readPersonaLayerText('tone'),
        core: readPersonaLayerText('core'),
        maxChars: 400,
      });
    } catch {}
    const text = renderHomePointer({
      name: target.manifest.name, owner, scene: audience, characterId: target.id, identityLine,
      // 预览对应 QQ/B站/工作场景：内心/角色卡只读，提交 request。
      canWriteInner: false, canWriteCard: false,
    });
    return { ok: true, mode: 'pointer', text, chars: text.length, truncated: false, audience, omitted: [], addresses: homeAddresses(target.id) };
  }
  const base = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id });
  const card = body.card && typeof body.card === 'object'
    ? normalizeCharacterCard(body.card, { name: target.manifest.name, characterId: target.id })
    : base;
  const result = previewCharacterCard(card, { audience, maxChars: maxInjectChars() });
  return { ok: true, mode: 'full', ...result, stats: cardStats(card) };
}

function dropLegacy(id, body = {}, { now = Date.now() } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  if (body.confirm !== true) return fail('CARD_DROP_LEGACY_CONFIRM', '需要二次确认', '传 confirm:true 才会清空旧版补充');
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id, now });
  card.legacy = { personaText: '', importedAt: '' };
  const saved = save(target.id, card, { source: 'owner', now });
  return { ...saved, dropped: true };
}

function collectMemoryText(dir, { maxChars = 8000 } = {}) {
  const parts = [];
  const longs = readLongTerm(dir, { limit: 30 });
  for (const item of longs) {
    parts.push(`[${String(item.at).slice(0, 10)}]${item.tags.length ? `（${item.tags.join('、')}）` : ''} ${item.review}${item.thought ? ` → ${item.thought}` : ''}`);
  }
  const critical = readCriticalIndex(dir);
  for (const item of critical.entries.slice(-20)) {
    parts.push(`[关键·${item.categoryLabel || item.category}] ${item.summary}${item.people.length ? `（${item.people.join('、')}）` : ''}`);
  }
  return parts.join('\n').slice(0, Math.max(500, Number(maxChars) || 8000));
}

function parseJsonObject(text) {
  let raw = String(text || '').trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型没有返回 JSON');
  return JSON.parse(raw.slice(start, end + 1));
}

/** 只把当前卡有效的字段给模型：隐藏的原版项和自定义项都由 schemaForCard 决定。 */
function schemaPrompt(card) {
  const schema = schemaForCard(card);
  return {
    removedFields: schema.removedFields.map((item) => item.path),
    dimensions: schema.dimensions.map((dimension) => ({
      id: dimension.id,
      label: dimension.label,
      note: dimension.note,
      groups: dimension.groups.map((group) => ({
        id: group.id,
        label: group.label,
        visibility: group.visibility,
        fields: group.fields.map((field) => ({
          id: field.id,
          label: field.label,
          multiline: field.multiline,
          visibility: field.visibility,
          custom: field.custom,
        })),
      })),
    })),
  };
}

function generate(id, body = {}, { complete, model = null, protectAnyFilled = false } = {}) {  const target = resolveTarget(id);
  if (target.error) return target.error;
  if (typeof complete !== 'function') return fail('NO_MODEL', 'DSH 模型服务不可用', '确认 DSH 模型已就绪后再试；也可以手动填写六维');
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id });
  const memoryText = collectMemoryText(target.paths.dir);
  if (!memoryText.trim()) return fail('CARD_NO_MEMORY', '还没有可用的长时/关键记忆', '先积累一些经历，或手动填写角色卡');
  const system = `你是 GENZAI 的角色卡整理器。根据“真实经历”更新六维角色卡，只输出一个 JSON patch，不要解释。
规则：
1. 只写记忆里能支持的内容，不编造；没有依据就留空。不好填/记忆里没提到的字段（如住址、证件、具体关系细节）必须保持空白，不要用通用描述凑数。
2. 六维：ji 际、xing 形、xi 喜、shi 识、ye 业、shen 神；字段 id 见输入里的 schema。
3. 只输出 patch 对象，例如 {"ji":{"identity":{"realName":"..."}},"shen":{"personality":{"character":"..."}}}。
4. 不要改主人已经写好的字段（服务端会跳过非空字段）。
5. 角色卡是自我描述，不是身份本身；经历才是身份。`;
  const user = `当前角色卡（可能为空）：\n${JSON.stringify(card.values)}\n\n可用字段 schema：\n${JSON.stringify(schemaPrompt(card))}\n\n真实经历：\n${memoryText}\n\n只输出 JSON patch。`;
  return complete({ system, user, maxTokens: 2500, task: 'characterCard' })
    .then((output) => {
      let obj;
      try { obj = parseJsonObject(output); } catch (error) {
        return fail('CARD_BAD_JSON', `模型返回无法解析：${String(error?.message ?? error).slice(0, 120)}`, '重试一次，或手动填写');
      }
      const patchBody = obj.patch && typeof obj.patch === 'object' ? obj.patch : obj;
      const result = applyCardPatch(card, patchBody, {
        source: 'model', onlyEmpty: true, protectAnyFilled, now: Date.now(),
      });
      return {
        ok: true,
        changed: result.changed,
        skipped: result.skipped,
        unknown: result.unknown,
        card: result.card,
        preview: cardPreviewSet(result.card),
        model: model ? { provider: model.provider || '', model: model.model || '' } : null,
        sessionless: true,
        note: '这是模型草稿；确认后再保存。生成由 DSH 当前默认模型直接完成，不新建会话。',
      };
    })
    .catch((error) => fail('CARD_GENERATE_FAILED', String(error?.message ?? error), '确认 DSH 模型可用后重试'));
}

/**
 * 定时自主总结：默认 30 天一次；只写空字段/上次由模型写的字段；失败只返回错误，由调用方记日志。
 */
async function autoRefresh({ complete } = {}) {
  const target = resolveTarget('');
  if (target.error) return target.error;
  let days = 30;
  try { days = Number(readQqConfig().config?.characterHome?.autoRefreshDays ?? 30) || 0; } catch {}
  if (days <= 0) return { ok: true, skipped: true, reason: 'disabled' };
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id });
  const last = Date.parse(card.generatedAt || card.updatedAt || '') || 0;
  const due = last + days * 24 * 3600 * 1000;
  if (Date.now() < due) return { ok: true, skipped: true, reason: 'not-due', nextAt: new Date(due).toISOString() };
  const result = await generate(target.id, {}, { complete, protectAnyFilled: false });
  if (result.ok === false) return result;
  const next = { ...result.card, generatedAt: new Date().toISOString() };
  const saved = save(target.id, next, { source: 'model', now: Date.now() });
  return { ...saved, autoRefreshed: true, changed: result.changed };
}

function extract(id, body = {}, { complete, model = null } = {}) {
  const target = resolveTarget(id);
  if (target.error) return target.error;
  if (typeof complete !== 'function') return fail('NO_MODEL', 'DSH 模型服务不可用', '确认 DSH 模型已就绪后再试；也可以手动填写六维');
  const card = readCharacterCard(target.paths.dir, { name: target.manifest.name, characterId: target.id });
  const persona = card.legacy?.personaText || readPersonaText(target.paths);
  if (!String(persona).trim()) return fail('CARD_NO_LEGACY', '没有旧版人格内容', '旧版补充为空；可以直接手动填写或从记忆生成');
  const system = `你是 GENZAI 的角色卡迁移器。把旧版人格卡拆进六维字段，只输出 JSON patch，不要解释。
字段 id 与 schema 见输入；只填有原文依据的字段，不编造；没有就留空。
输出示例：{"ji":{"identity":{"alias":"小鲸鱼"}},"shen":{"personality":{"character":"..."}}}`;
  const user = `旧版人格卡：\n${String(persona).slice(0, 30000)}\n\n字段 schema：\n${JSON.stringify(schemaPrompt(card))}\n\n只输出 JSON patch。`;
  return complete({ system, user, maxTokens: 3000, task: 'cardExtract' })
    .then((output) => {
      let obj;
      try { obj = parseJsonObject(output); } catch (error) {
        return fail('CARD_BAD_JSON', `模型返回无法解析：${String(error?.message ?? error).slice(0, 120)}`, '重试一次，或手动填写');
      }
      const patchBody = obj.patch && typeof obj.patch === 'object' ? obj.patch : obj;
      const result = applyCardPatch(card, patchBody, {
        source: 'model', onlyEmpty: true, protectAnyFilled: true, now: Date.now(),
      });
      return {
        ok: true,
        changed: result.changed,
        skipped: result.skipped,
        unknown: result.unknown,
        card: result.card,
        preview: cardPreviewSet(result.card),
        model: model ? { provider: model.provider || '', model: model.model || '' } : null,
        sessionless: true,
      };
    })
    .catch((error) => fail('CARD_EXTRACT_FAILED', String(error?.message ?? error), '确认 DSH 模型可用后重试'));
}

export function createCharacterCardService() {
  return {
    snapshot,
    save,
    patch,
    applyTemplate,
    saveAsTemplate,
    addField,
    removeField,
    restoreFields,
    preview,
    dropLegacy,
    generate,
    extract,
    autoRefresh,
    getFieldValue,
    collectMemoryText,
  };
}

