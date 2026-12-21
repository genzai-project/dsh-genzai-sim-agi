/**
 * @file src/preset-overrides.js
 * @role 角色级系统预设覆盖：读写 preset-overrides.json、按小节 apply、校验、覆盖块、复制
 * @exports presetOverridesPath, readPresetOverrides, savePresetSection, resetPresetSection,
 *          resetPresetPlatform, reorderPresetSections, buildPresetView, presetDiff,
 *          validatePresetText, copyPresetOverrides, presetOverrideStore,
 *          MAX_PRESET_SECTION, MAX_PRESET_BLOCK
 * @depends node:fs, node:path, ./config-lock.js, ./preset-sections.js, ./preset-prompt.js
 * @note 只存“被改小节”，不存整份预设；不改仓库原文。无覆盖时生效文本必须与工厂原文逐字节一致。
 *       运行时由插件把“覆盖块”追加到系统提示词上下文；这里只负责生成文本与落盘。
 * @ai 改这个文件前：① 安全节必须有 confirmSafety 才写；② 写前用 presetPromptBlockers 校验；
 *     ③ 覆盖块只放被改小节，不重复整份；④ 删改只写角色目录，不碰 dsh/agent-presets。
 */
import fs from 'node:fs';
import path from 'node:path';
import { withConfigLock } from './config-lock.js';
import {
  splitPresetSections, renderPresetSections, orderPresetSections, diffLines,
} from './preset-sections.js';
import { presetPromptBlockers, presetPromptWarnings, PRESET_MIN_BODY_CHARS } from './preset-prompt.js';

export const PRESET_OVERRIDES_VERSION = 1;
export const MAX_PRESET_SECTION = 6000;
export const MAX_PRESET_BLOCK = 8000;
export const MAX_PRESET_EFFECTIVE = 32 * 1024;
const MAX_TITLE = 80;
const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,80}$/i;
const SECTION_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

export function presetOverridesPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'preset-overrides.json');
}

function text(value, max = MAX_PRESET_SECTION) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

function nowIso() { return new Date().toISOString(); }

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function atomicWrite(file, textValue) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, textValue, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

function stamp(value) {
  return String(value ?? '').slice(0, 40) || nowIso();
}

function normalizeStore(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const presets = {};
  for (const [presetId, item] of Object.entries(src.presets ?? {})) {
    if (!PRESET_ID_RE.test(String(presetId))) continue;
    const sections = {};
    for (const [sectionId, section] of Object.entries(item?.sections ?? {})) {
      if (!SECTION_ID_RE.test(String(sectionId))) continue;
      const body = text(section?.body, MAX_PRESET_SECTION);
      if (!body) continue;
      sections[sectionId] = {
        title: text(section?.title, MAX_TITLE),
        body,
        updatedAt: stamp(section?.updatedAt),
      };
    }
    const order = Array.isArray(item?.order)
      ? item.order.map((value) => String(value ?? '').trim()).filter((value) => SECTION_ID_RE.test(value)).slice(0, 200)
      : [];
    if (!Object.keys(sections).length && !order.length) continue;
    presets[presetId] = {
      sections,
      ...(order.length ? { order } : {}),
      updatedAt: stamp(item?.updatedAt),
    };
  }
  return {
    version: PRESET_OVERRIDES_VERSION,
    updatedAt: stamp(src.updatedAt),
    presets,
  };
}

export function readPresetOverrides(characterDir) {
  if (!characterDir) return normalizeStore(null);
  return normalizeStore(readJson(presetOverridesPath(characterDir)));
}

function backupIfCorrupt(file) {
  if (!fs.existsSync(file)) return;
  const raw = readJson(file);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return;
  const dest = `${file}.bad-${Date.now()}`;
  try { fs.copyFileSync(file, dest); } catch {}
}

function writeStore(characterDir, store) {
  const file = presetOverridesPath(characterDir);
  backupIfCorrupt(file);
  const normalized = normalizeStore(store);
  normalized.version = PRESET_OVERRIDES_VERSION;
  normalized.updatedAt = nowIso();
  atomicWrite(file, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

function findPreset(store, presetId) {
  return store.presets?.[presetId] ?? null;
}

function hasOverride(override, id) {
  return Boolean(override?.sections && Object.prototype.hasOwnProperty.call(override.sections, id));
}

function buildOverrideBlock(sections, overrides) {
  const changed = (Array.isArray(sections) ? sections : [])
    .filter((section) => hasOverride({ sections: overrides }, section.id))
    .map((section) => ({ section, body: String(overrides[section.id]?.body ?? '').trim() }))
    .filter((item) => item.body);
  if (!changed.length) return '';
  const parts = [
    '【预设覆盖 · 优先于系统预设同名小节】',
    '以下小节覆盖系统预设中的同名小节；冲突时以这里为准；未列出的小节仍按系统预设。',
  ];
  for (const { section, body } of changed) {
    parts.push(`【${section.title || section.id}】\n${body}`);
  }
  return parts.join('\n\n');
}

/**
 * 生成预设视图：工厂原文 / 生效文本 / 覆盖块 / 小节清单。
 * @param {string} factoryText
 * @param {{sections?:Record<string,{title?:string,body:string}>, order?:string[]}|null} override
 * @param {{platform?:string}} [options]
 */
export function buildPresetView(factoryText, override = null, { platform = '' } = {}) {
  const split = splitPresetSections(factoryText);
  const overrides = {};
  for (const [id, section] of Object.entries(override?.sections ?? {})) {
    const body = text(section?.body, MAX_PRESET_SECTION);
    if (body) overrides[id] = { title: text(section?.title, MAX_TITLE), body };
  }
  const ordered = orderPresetSections(split.sections, override?.order);
  const effective = renderPresetSections(ordered, { overrides: Object.fromEntries(Object.entries(overrides).map(([id, value]) => [id, value.body])) });
  const overrideBlock = buildOverrideBlock(ordered, overrides);
  const sectionIds = new Set(ordered.map((section) => section.id));
  const orphans = Object.entries(overrides)
    .filter(([id]) => !sectionIds.has(id))
    .map(([id, value]) => ({ id, title: value.title, body: value.body, chars: value.body.length }));
  const sections = ordered.map((section, index) => {
    const current = overrides[section.id]?.body ?? section.body;
    return {
      id: section.id,
      title: section.title || section.id,
      safety: section.safety === true,
      overridden: Boolean(overrides[section.id]),
      status: overrides[section.id] ? 'changed' : 'same',
      order: index,
      chars: current.length,
      referenceChars: section.body.length,
      body: current,
      referenceBody: section.body,
      factoryBody: section.body,
    };
  });
  return {
    ok: true,
    platform: String(platform ?? ''),
    factory: split.source,
    effective,
    overrideBlock,
    sections,
    orphans,
    changed: sections.filter((section) => section.overridden).length,
  };
}

/** 校验生效文本：QQ 继续用现有安全不变量；其它平台只做非空/长度/上限。 */
export function validatePresetText(platform, effective) {
  const value = String(effective ?? '').trim();
  const blockers = [];
  const warnings = [];
  if (!value) blockers.push('预设不能为空');
  if (value && value.length < PRESET_MIN_BODY_CHARS) {
    blockers.push(`预设过短（${value.length} 字 < ${PRESET_MIN_BODY_CHARS}）：疑似误删`);
  }
  if (value.length > MAX_PRESET_EFFECTIVE) blockers.push(`预设过长（${value.length} 字 > ${MAX_PRESET_EFFECTIVE}）`);
  if (String(platform ?? '') === 'qq') {
    for (const blocker of presetPromptBlockers(value, 'v2')) blockers.push(blocker);
    for (const warning of presetPromptWarnings(value)) warnings.push(warning);
  }
  return { ok: blockers.length === 0, blockers, warnings };
}

/**
 * 保存一个小节覆盖。
 * @param {string} characterDir
 * @param {{presetId:string, factoryText:string, platform?:string, id:string, body:string, confirmSafety?:boolean}} input
 */
export function savePresetSection(characterDir, { presetId, factoryText, platform = '', id, body, confirmSafety = false } = {}) {
  const pid = String(presetId ?? '').trim();
  const sid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PRESET_NO_CHARACTER', error: '还没有当前角色' };
  if (!PRESET_ID_RE.test(pid)) return { ok: false, code: 'PRESET_ID', error: `预设 id 不合法：${pid || '(空)'}` };
  if (!SECTION_ID_RE.test(sid)) return { ok: false, code: 'PRESET_SECTION', error: '小节 id 不合法' };
  const split = splitPresetSections(factoryText);
  const section = split.sections.find((item) => item.id === sid);
  if (!section) return { ok: false, code: 'PRESET_SECTION', error: `预设里没有这个小节：${sid}`, hint: '刷新预设层后重试' };
  if (section.safety && confirmSafety !== true) {
    return { ok: false, code: 'PRESET_SAFETY_CONFIRM', error: '这是安全/工具/边界相关小节，保存前需要二次确认', hint: '在界面上确认后再保存' };
  }
  const cleanBody = text(body, MAX_PRESET_SECTION);
  if (!cleanBody) return { ok: false, code: 'PRESET_EMPTY', error: '小节正文不能为空', hint: '要恢复原样请用「恢复本节」' };
  const file = presetOverridesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPresetOverrides(characterDir);
      const current = findPreset(store, pid) ?? { sections: {}, updatedAt: nowIso() };
      const trial = {
        ...store,
        presets: {
          ...store.presets,
          [pid]: {
            ...current,
            sections: { ...(current.sections ?? {}), [sid]: { title: section.title, body: cleanBody, updatedAt: nowIso() } },
            updatedAt: nowIso(),
          },
        },
      };
      const view = buildPresetView(factoryText, trial.presets[pid], { platform });
      if (view.overrideBlock.length > MAX_PRESET_BLOCK) {
        return { ok: false, code: 'PRESET_BLOCK_TOO_LARGE', error: `覆盖块超过 ${MAX_PRESET_BLOCK} 字`, hint: '减少改动小节或缩短正文' };
      }
      const validation = validatePresetText(platform, view.effective);
      if (!validation.ok) {
        return { ok: false, code: 'PRESET_UNSAFE', error: `覆盖后预设校验不通过：${validation.blockers.join('；')}`, hint: '删掉会破坏安全边界的内容，或恢复本节', blockers: validation.blockers };
      }
      const saved = writeStore(characterDir, trial);
      return {
        ok: true, presetId: pid, id: sid, safety: section.safety === true,
        effective: view.effective, overrideBlock: view.overrideBlock,
        sections: view.sections, changed: view.changed, warnings: validation.warnings,
        store: { version: saved.version, updatedAt: saved.updatedAt },
      };
    });
  } catch (error) {
    return { ok: false, code: 'PRESET_WRITE', error: `预设覆盖写入失败：${String(error?.message ?? error)}` };
  }
}

export function resetPresetSection(characterDir, { presetId, id } = {}) {
  const pid = String(presetId ?? '').trim();
  const sid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PRESET_NO_CHARACTER', error: '还没有当前角色' };
  if (!PRESET_ID_RE.test(pid)) return { ok: false, code: 'PRESET_ID', error: `预设 id 不合法：${pid || '(空)'}` };
  if (!SECTION_ID_RE.test(sid)) return { ok: false, code: 'PRESET_SECTION', error: '小节 id 不合法' };
  const file = presetOverridesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPresetOverrides(characterDir);
      const current = findPreset(store, pid);
      if (!current?.sections?.[sid]) return { ok: true, presetId: pid, id: sid, unchanged: true };
      delete current.sections[sid];
      if (!Object.keys(current.sections).length && !current.order?.length) delete store.presets[pid];
      else { current.updatedAt = nowIso(); store.presets[pid] = current; }
      writeStore(characterDir, store);
      return { ok: true, presetId: pid, id: sid, removed: true };
    });
  } catch (error) {
    return { ok: false, code: 'PRESET_WRITE', error: `预设覆盖恢复失败：${String(error?.message ?? error)}` };
  }
}

export function resetPresetPlatform(characterDir, { presetId } = {}) {
  const pid = String(presetId ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PRESET_NO_CHARACTER', error: '还没有当前角色' };
  if (!PRESET_ID_RE.test(pid)) return { ok: false, code: 'PRESET_ID', error: `预设 id 不合法：${pid || '(空)'}` };
  const file = presetOverridesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPresetOverrides(characterDir);
      if (!store.presets[pid]) return { ok: true, presetId: pid, unchanged: true };
      delete store.presets[pid];
      writeStore(characterDir, store);
      return { ok: true, presetId: pid, removed: true };
    });
  } catch (error) {
    return { ok: false, code: 'PRESET_WRITE', error: `预设覆盖恢复失败：${String(error?.message ?? error)}` };
  }
}

export function reorderPresetSections(characterDir, { presetId, factoryText, ids } = {}) {
  const pid = String(presetId ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PRESET_NO_CHARACTER', error: '还没有当前角色' };
  if (!PRESET_ID_RE.test(pid)) return { ok: false, code: 'PRESET_ID', error: `预设 id 不合法：${pid || '(空)'}` };
  if (!Array.isArray(ids)) return { ok: false, code: 'PRESET_ORDER', error: 'ids 必须是数组' };
  const split = splitPresetSections(factoryText);
  const known = new Set(split.sections.map((section) => section.id));
  const order = [...new Set(ids.map((value) => String(value ?? '').trim()).filter((value) => known.has(value)))].slice(0, 200);
  if (!order.length) return { ok: false, code: 'PRESET_ORDER', error: 'ids 里没有可用的小节' };
  const file = presetOverridesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPresetOverrides(characterDir);
      const current = findPreset(store, pid) ?? { sections: {}, updatedAt: nowIso() };
      store.presets[pid] = { ...current, order, updatedAt: nowIso() };
      writeStore(characterDir, store);
      return { ok: true, presetId: pid, order };
    });
  } catch (error) {
    return { ok: false, code: 'PRESET_WRITE', error: `预设顺序写入失败：${String(error?.message ?? error)}` };
  }
}

/** 差异：每节状态 + 被改小节的逐行 diff。 */
export function presetDiff(factoryText, override = null, { platform = '' } = {}) {
  const view = buildPresetView(factoryText, override, { platform });
  return {
    ok: true,
    sections: view.sections.map((section) => ({
      id: section.id,
      title: section.title,
      status: section.status,
      safety: section.safety,
      changed: section.overridden,
      diff: section.overridden ? diffLines(section.referenceBody, section.body) : null,
    })),
    orphans: view.orphans,
    changed: view.changed,
  };
}

/** 把来源角色的预设覆盖复制给目标角色（目标先备份）。 */
export function copyPresetOverrides(fromDir, toDir) {
  if (!fromDir || !toDir) return { ok: false, code: 'PRESET_COPY', error: '缺少来源或目标角色目录' };
  if (path.resolve(fromDir) === path.resolve(toDir)) return { ok: false, code: 'PRESET_COPY', error: '不能复制给自己' };
  try {
    const store = readPresetOverrides(fromDir);
    if (!Object.keys(store.presets).length) return { ok: true, presets: 0, empty: true };
    const destFile = presetOverridesPath(toDir);
    if (fs.existsSync(destFile)) {
      try { fs.copyFileSync(destFile, `${destFile}.bak-${Date.now()}`); } catch {}
    }
    writeStore(toDir, store);
    return { ok: true, presets: Object.keys(store.presets).length };
  } catch (error) {
    return { ok: false, code: 'PRESET_COPY', error: `复制预设覆盖失败：${String(error?.message ?? error)}` };
  }
}

/** 供测试/调试：读取原始 store（不做文件写入）。 */
export function presetOverrideStore(characterDir) {
  return readPresetOverrides(characterDir);
}
