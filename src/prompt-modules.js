/**
 * @file src/prompt-modules.js
 * @role 提示词段 v4 入口：注册表版本/公开 API/列表/CRUD/门禁/语言模式/版本哈希；布局在 src/prompt-segments/layouts.js，store/迁移在 src/prompt-modules-store.js
 * @exports PLATFORMS, PROMPT_SEGMENTS, TURN_OVERRIDES, DEFAULT_MODULE_BODIES, DEFAULT_LAYOUTS,
 *          GROUP_LABELS, STORE_VERSION, REGISTRY_VERSION, promptModulesPath, readPromptModules,
 *          listPromptSegments, listPromptModules, promptModuleBody, promptModuleExtra, pointerGuide,
 *          findSegmentDef, defaultLayoutFor, savePromptModule, resetPromptModule, saveSegment,
 *          savePlatformSegment, resetPlatformSegment, resetSegmentFactory, setSegmentDefault,
 *          reorderSegments, addCustomSegment, removeCustomSegment, initPromptModules, copyPromptModules,
 *          readPromptGates, savePromptGates, promptModulesVersion, migratePromptModules
 * @depends node:fs, node:path, node:crypto, ./config-lock.js, ./prompt-types.js,
 *          ./prompt-segments/index.js, ./prompt-segments/seg.js, ./prompt-segments/layouts.js,
 *          ./prompt-modules-store.js
 * @note v4 的布局仍是「每个板块一份有序 id 数组」；全局段默认共享 body，但可以按板块写
 *       `segments[id].byPlatform[platform]` 独立覆盖；解析顺序：板块 → 共享 → 我的默认 → 出厂。
 *       旧导出（listPromptModules / promptModuleBody / promptModuleExtra / savePromptModule）保留，
 *       内部转调 v4，保证旧 UI 和旧 builder 不断。
 *       P62-R4 起，100 段正文/定义外置到 `src/prompt-segments/`（只搬不改）；P62-R5 起，
 *       九节布局外置到 `src/prompt-segments/layouts.js`、store/迁移/IO 外置到 `src/prompt-modules-store.js`。
 *       本文件只留注册表/公开 API/re-export；`PROMPT_SEGMENTS` / `TURN_OVERRIDES` 仍从这里 re-export，旧引用不用改。
 *       P18-R2 起，退役/从未启用的 67 段定义已删除；旧 store 由 registry 19→20 迁移按白名单清洗。
 * @ai 改这个文件前：① 段 id 一旦发布就稳定；② 默认正文是模板，运行时数据用 {{变量}}；
 *     ③ 保存必须走 withConfigLock + 原子写；④ v2/v3 文件读时自动迁移，迁移前留 .v2/.v3.bak；
 *     ⑤ 不要在这里读用户文件正文；⑥ 页面自定义段只允许纯文本，变量模块必须由代码注册。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withConfigLock } from './config-lock.js';
import { TYPE_LABELS, TYPE_SPECS, SPINE_TYPE_SPECS, promptAddress } from './prompt-types.js';
import { PROMPT_SEGMENTS } from './prompt-segments/index.js';
import { TURN_OVERRIDES } from './prompt-segments/seg.js';
import { SPINE_LAYOUTS, defaultLayoutFor } from './prompt-segments/layouts.js';
import {
  MAX_BODY, MAX_GUIDE, MAX_TITLE, PLATFORMS, SEGMENT_BY_ID,
  defaultGateFor, effectiveSegment, factoryBodyOf, findSegmentDef, isVisibleId, itemFor,
  listOf, normalizeLanguageMode, normalizeLayout, nowIso, ownerDefaultOf, promptModulesPath,
  readPromptModules, text, writeStore,
} from './prompt-modules-store.js';

export { PROMPT_SEGMENTS, TURN_OVERRIDES };
export {
  DEFAULT_GATES, DEFAULT_MODULE_BODIES, EDITABLE_RULE_IDS, LANGUAGE_MODE_IDS, PLATFORMS,
  REGISTRY_VERSION, REMOVED_SEGMENT_IDS, STORE_VERSION,
  findSegmentDef, migratePromptModules, promptModuleBody, promptModuleExtra, pointerGuide,
  promptModulesPath, readPromptModules,
} from './prompt-modules-store.js';
export {
  DEFAULT_LAYOUTS, SPINE_LAYOUTS, SPINE_SECTION_IDS, SPINE_SECTION_ORDER,
  defaultLayoutFor, spineSectionOf,
} from './prompt-segments/layouts.js';

export const GROUPS = Object.freeze([
  'boundary', 'context', 'behavior', 'runtime',
  'framework', 'tools', 'state', 'rules', 'materials', 'custom',
]);
export const GROUP_LABELS = Object.freeze({
  boundary: '身份与边界',
  context: '上下文',
  behavior: '行为规则',
  runtime: '运行时',
  framework: '框架',
  tools: '工具',
  state: '状态',
  rules: '规则',
  materials: '资料',
  custom: '自定义',
});
export const LANGUAGE_MODE_PLATFORMS = Object.freeze(['qq', 'bili']);
const MAX_CUSTOM = 20;

/**
 * P62-R4：100 段正文/定义已外置到 src/prompt-segments/（只搬不改）。
 * 逐段等价快照：scripts/fixtures/prompt-segments-100.json；门禁：scripts/test-prompt-segments.mjs。
 * P62-R5：九节布局在 src/prompt-segments/layouts.js；store/迁移在 src/prompt-modules-store.js。
 * 本文件只保留注册表版本、公开 API、列表/CRUD 编排与指针/门禁/语言模式逻辑。
 */

/**
 * P45-R9：5 个脊梁段已正式并入 PROMPT_SEGMENTS（106 → 111）；这里保留只读子集，
 * 运行时 overlay / 测试继续按 `SPINE_SEGMENTS` 引用，不再重复定义。
 */
export const SPINE_SEGMENTS = Object.freeze(
  PROMPT_SEGMENTS.filter((item) => item.id.startsWith('spine-')),
);

/**
 * P45-R3：main 脊梁的实际段顺序。
 * - 只把旧布局里仍启用的内建段带进来；退役段（main-pointer/main-status 等）不追加；
 * - 未知自定义段（不在 PROMPT_SEGMENTS/SPINE_SEGMENTS）追加末尾；
 * - 空布局尊重主人（返回空）。
 * main-runtime、home_prompt 路由、测试必须共用这一份，避免“读到的布局≠实际注入”。
 */
/**
 * P55-R10b：五面实际布局统一为「registry 39 的 store.layout 直接用」。
 * - 空布局尊重用户（返回空）；
 * - 已删/未知内建 id 过滤掉；
 * - 未知自定义段（store.segments 里有标题）按原顺序追加末尾。
 */
function currentSpineLayout(characterDir, platform) {
  try {
    const store = readPromptModules(characterDir);
    const layout = Array.isArray(store.layout?.[platform]) ? store.layout[platform] : [];
    if (layout.length === 0) return [];
    // 只读旧 store（registry <30）：仍按脊梁目标做一次只读 overlay，方便页面看；保存已被拒绝。
    if (store.upgradeRequired === true) {
      const old = new Set(layout);
      const spineIds = new Set(SPINE_SEGMENTS.map((item) => item.id));
      const target = SPINE_LAYOUTS[platform] ?? [];
      const next = target.filter((id) => spineIds.has(id) || old.has(id));
      for (const id of layout) {
        if (next.includes(id) || SEGMENT_BY_ID.has(id)) continue;
        if (store.segments?.[id]?.title) next.push(id);
      }
      return next;
    }
    const next = layout.filter((id) => SEGMENT_BY_ID.has(id));
    for (const id of layout) {
      if (next.includes(id) || SEGMENT_BY_ID.has(id)) continue;
      if (store.segments?.[id]?.title) next.push(id);
    }
    return next;
  } catch {
    return [];
  }
}

export function spineMainLayout(characterDir) {
  return currentSpineLayout(characterDir, 'main');
}

/**
 * P45-R4：QQ 主人私聊的实际段顺序（27 段 mapping + D1 保留的 qq-wake-tail = 28）。
 * - 只带到旧 QQ 布局里仍启用的内建段：主人关掉的段不硬塞回来；
 * - 未知自定义段追加末尾；空布局尊重主人（返回空）；
 * - 群聊不走这里，继续 DEFAULT_LAYOUTS.qq。
 */
export function spineQqLayout(characterDir) {
  return currentSpineLayout(characterDir, 'qq');
}

/**
 * P73-S2：微信面的实际段顺序（九节脊梁；与 QQ 同构）。
 * - 只带 store.layout.wechat 里存的段（默认 26 段）；未知自定义段追加末尾；空布局尊重主人。
 * - S5 的唤醒/续接提示与 home_prompt(read/list) 必须共用这一份。
 */
export function spineWechatLayout(characterDir) {
  return currentSpineLayout(characterDir, 'wechat');
}

/**
 * P45-R5：B站 的实际段顺序（mapping §4.3 九节）。
 * - 只带到旧 B站 布局里仍启用的内建段：主人关掉/没开的段（当前角色是 bili-silence）不硬塞回来；
 * - 退役段（selftest/comment-digest/share-via）正文已并入 steps/framework，定义保留但不再进布局；
 * - 未知自定义段追加末尾；空布局尊重主人（返回空）。
 * scheduler 的 wake/event/command 三条与 home_prompt(read/list) 必须共用这一份。
 */
export function spineBiliLayout(characterDir) {
  return currentSpineLayout(characterDir, 'bili');
}

/**
 * P45-R6：画画的实际段顺序（mapping §4.5 九节）。
 * - 只带旧画画布局里仍启用的内建段；paint-writeback 退役不追加（正文并入 paint-framework）；
 * - 未知自定义段追加末尾；空布局尊重主人（返回空）；
 * - paint-runtime 与 home_prompt(read/list) 必须共用这一份。
 */
export function spinePaintLayout(characterDir) {
  return currentSpineLayout(characterDir, 'paint');
}

/**
 * P80-S6：游戏面的实际段顺序（九节脊梁；默认 20 段）。
 * - 只带 store.layout.game 里存的段；未知自定义段追加末尾；空布局尊重主人。
 * - 游戏会话的提示词与 home_prompt(read/list) 必须共用这一份。
 */
export function spineGameLayout(characterDir) {
  return currentSpineLayout(characterDir, 'game');
}

/**
 * P45-R7：工作的实际段顺序（mapping §4.4 九节）。
 * - 只带旧工作布局里仍启用的内建段；work-writeback 退役不追加（正文并入 work-framework）；
 * - 未知自定义段追加末尾；空布局尊重主人（返回空）；
 * - work-runtime 与 home_prompt(read/list) 必须共用这一份。
 */
export function spineWorkLayout(characterDir) {
  return currentSpineLayout(characterDir, 'work');
}

/**
 * 列表：全局 + 当前板块 + 自定义；按 layout 排序，未启用的排在最后。
 * 供新 UI / API 使用。
 */
export function listPromptSegments(characterDir, platform, { layout: layoutOverride = null, extraDefs = [] } = {}) {
  const p = String(platform ?? '').trim();
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const store = readPromptModules(characterDir);
  const layout = Array.isArray(layoutOverride) ? layoutOverride : (store.layout[p] ?? []);
  const defs = PROMPT_SEGMENTS.filter((item) => item.scope === 'global' || item.scope === p);
  // P45：脊梁草案段只在调用方明确传入时加入（main overlay）；不注册进默认布局。
  const spineDefs = (Array.isArray(extraDefs) ? extraDefs : [])
    .filter((item) => item && (item.scope === 'global' || item.scope === p))
    .filter((item) => !SEGMENT_BY_ID.has(item.id));
  const customs = Object.entries(store.segments)
    .filter(([id, item]) => !SEGMENT_BY_ID.has(id) && !spineDefs.some((def) => def.id === id) && item?.title && (item.scope === 'global' || item.scope === p))
    .map(([id, item]) => ({ ...item, id, kind: 'custom', group: 'custom', variants: null, safety: false, moduleIndex: item.inject === 'pointer', templateable: false, trimTier: 0 }));
  const all = [...defs, ...spineDefs, ...customs];
  const orderIndex = new Map(layout.map((id, index) => [id, index]));
  const modules = all.map((def) => {
    const item = itemFor(store, def.id);
    const ownerDefault = ownerDefaultOf(store, def.id);
    const factoryBody = def.kind === 'custom' ? '' : factoryBodyOf(def, p);
    // 空 body 视为“没覆盖正文”（例如只改了模块名），回落到默认/出厂。
    const defaultBody = ownerDefault?.body || factoryBody;
    const effective = effectiveSegment({ item, ownerDefault, def, platform: p, factoryBody });
    const spec = def.kind === 'custom'
      ? { type: def.inject === 'pointer' ? 2 : 1, pointer: def.inject === 'pointer' ? { mode: 'line' } : null }
      : (TYPE_SPECS[def.id] ?? SPINE_TYPE_SPECS[def.id] ?? null);
    const type = spec?.type ?? 0;
    // 旧出厂正文 {{text}} 不再当覆盖；类型 4/5 用新出厂模板/指针。
    const legacyText = String(effective.body ?? '').trim() === '{{text}}';
    const body = legacyText && [4, 5].includes(type) ? factoryBody : effective.body;
    const storedBody = type === 5 && effective.bodySource !== 'factory' && !legacyText ? effective.body : '';
    const pointer = spec?.pointer ?? null;
    const canRead = type !== 5 || pointer?.mode === 'readback';
    const enabled = orderIndex.has(def.id);
    return {
      id: def.id,
      title: effective.title,
      scope: def.scope,
      group: def.group,
      groupLabel: GROUP_LABELS[def.group] ?? def.group,
      kind: def.kind,
      type,
      typeLabel: TYPE_LABELS[type] ?? '',
      pointer,
      pointerHandled: spec?.pointerHandled ?? '',
      primaryVar: spec?.primaryVar ?? '',
      canRead,
      variants: def.variantsByPlatform?.[p] ?? def.variants ?? null,
      events: def.eventsByPlatform?.[p] ?? def.events ?? null,
      turn: def.turn ?? 'both',
      trimTier: def.trimTier ?? 0,
      description: def.description,
      guide: effective.guide,
      inject: def.inject ?? (def.kind === 'custom' ? 'pointer' : 'append'),
      address: promptAddress(def.id),
      locked: false,
      safety: def.safety === true,
      moduleIndex: def.moduleIndex === true,
      templateable: def.kind === 'dynamic' ? true : def.templateable === true,
      sampleVars: def.sampleVars ?? null,
      enabled,
      order: orderIndex.has(def.id) ? orderIndex.get(def.id) : 999,
      body,
      storedBody,
      sharedBody: effective.sharedBody,
      platformBody: effective.platformBody,
      bodySource: effective.bodySource,
      platformOverride: effective.platformOverride,
      inherits: effective.inherits,
      canSplit: effective.canSplit,
      defaultBody,
      factoryBody,
      referenceBody: def.referenceBody ?? '',
      isDefault: !item && !ownerDefault,
      chars: body.length,
      defaultChars: defaultBody.length,
      updatedAt: String(item?.updatedAt ?? ownerDefault?.updatedAt ?? ''),
      custom: def.kind === 'custom',

    };
  }).sort((a, b) => (a.order - b.order) || a.id.localeCompare(b.id));
  return {
    ok: true,
    platform: p,
    segments: modules,
    layout: [...layout],
    gate: store.gates?.[p] ?? defaultGateFor(p),
    languageMode: { ...(store.languageMode ?? {}) },
    updatedAt: store.updatedAt,
    registryVersion: store.registryVersion,
    upgradeRequired: store.upgradeRequired === true,
  };
}

/** 旧 UI 兼容：返回全部内建段的旧形状（P18-R2 起不再维护 21 项白名单）。 */
export function listPromptModules(characterDir, platform) {
  const p = String(platform ?? '').trim();
  const full = listPromptSegments(characterDir, p);
  if (!full.ok) return full;
  const modules = full.segments
    .filter((item) => !item.custom)
    .map((item) => ({
      id: item.id,
      title: item.title,
      scope: item.scope,
      description: item.description,
      locked: false,
      inject: SEGMENT_BY_ID.get(item.id)?.inject === 'inline' ? 'append' : SEGMENT_BY_ID.get(item.id)?.inject,
      enabled: item.enabled,
      order: item.order,
      // P5-R1 起规则段也是普通可改正文（旧 UI 拿到的就是当前全文）。
      body: item.body,
      sharedBody: item.sharedBody,
      platformBody: item.platformBody,
      bodySource: item.bodySource,
      platformOverride: item.platformOverride,
      inherits: item.inherits,
      canSplit: item.canSplit,
      defaultBody: item.defaultBody,
      referenceBody: item.referenceBody,
      isDefault: item.isDefault,
      guide: item.guide,
      safety: item.safety,
      chars: item.chars,
      defaultChars: item.defaultChars,
      updatedAt: item.updatedAt,
    }));
  return {
    ok: true,
    platform: p,
    modules,
    segments: full.segments,
    layout: full.layout,
    gate: full.gate,
    updatedAt: full.updatedAt,
  };
}

function scopeOf(id, platform) {
  const def = findSegmentDef(id, platform);
  if (def) return def.scope;
  return null;
}

function layoutWith(store, platform, id, enabled) {
  const current = Array.isArray(store.layout[platform]) ? [...store.layout[platform]] : defaultLayoutFor(platform);
  const without = current.filter((item) => item !== id);
  if (!enabled) return without;
  return without.includes(id) ? without : [...without, id];
}

/**
 * 保存一个段：正文/指引/启停/自定义注入方式。
 * 规则段正文就是全文（不能为空）；动态段默认只读（templateable=true 才可改模板）。
 */
export function saveSegment(characterDir, { platform, id, title, body, guide, enabled, inject } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      if (store.upgradeRequired === true) {
        return {
          ok: false,
          code: 'PROMPT_UPGRADE_REQUIRED',
          error: '提示词数据版本过旧（registry < 30）',
          hint: '先运行 node scripts/upgrade-prompt-modules.mjs --dir <角色目录> --apply',
        };
      }
      const def = findSegmentDef(mid, p);
      const custom = !def && store.segments[mid]?.title ? store.segments[mid] : null;
      if (!def && !custom) return { ok: false, code: 'PROMPT_MODULE', error: '未知模块' };
      const textTitle = title === undefined ? undefined : text(title, MAX_TITLE);
      if (custom && textTitle !== undefined && !textTitle) {
        return { ok: false, code: 'PROMPT_MODULE', error: '自定义段名不能为空' };
      }
      const textBody = body === undefined ? undefined : text(body, MAX_BODY);
      const textGuide = guide === undefined ? undefined : text(guide, MAX_GUIDE);
      if (custom && textBody !== undefined && /\{\{/.test(textBody)) {
        return {
          ok: false,
          code: 'PROMPT_CUSTOM_VARIABLE',
          error: '页面自定义段只支持纯文本',
          hint: '变量模块要由代码按 PROMPT-MODULES-SPEC 注册，不能在这里写 {{变量}}',
        };
      }
      const target = { ...(store.segments[mid] ?? {}) };
      if (inject !== undefined && custom) target.inject = inject === 'inline' ? 'inline' : 'pointer';
      if (textTitle !== undefined) {
        if (textTitle) target.title = textTitle;
        else delete target.title;
      }
      if (textBody !== undefined) target.body = textBody;
      if (textGuide !== undefined) target.guide = textGuide;
      target.updatedAt = nowIso();
      const hasContent = Boolean(String(target.body ?? '').trim() || String(target.guide ?? '').trim() || String(target.title ?? '').trim());
      if (custom) {
        if (!hasContent && !target.title) return { ok: false, code: 'PROMPT_MODULE', error: '自定义段不能为空' };
        store.segments[mid] = target;
      } else if (hasContent) {
        store.segments[mid] = target;
      } else {
        delete store.segments[mid];
      }
      if (enabled !== undefined) store.layout[p] = layoutWith(store, p, mid, enabled !== false);
      writeStore(characterDir, store);
      return { ok: true, platform: p, id: mid, scope: scopeOf(mid, p) ?? custom?.scope ?? p, saved: hasContent, enabled: (store.layout[p] ?? []).includes(mid) };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `提示词段写入失败：${String(error?.message ?? error)}` };
  }
}

/**
 * 只保存「本板块独立」的覆盖；共享正文保持不变。
 * 只有 global 段支持；板块段请直接用 saveSegment。
 */
export function savePlatformSegment(characterDir, { platform, id, title, body, guide } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  if (title === undefined && body === undefined && guide === undefined) {
    return { ok: false, code: 'PROMPT_PLATFORM_EMPTY', error: '没有要保存的板块覆盖内容' };
  }
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      const def = findSegmentDef(mid, p);
      if (!def) return { ok: false, code: 'PROMPT_MODULE', error: '未知模块' };
      if (def.scope !== 'global') {
        return { ok: false, code: 'PROMPT_GLOBAL_ONLY', error: '只有全局段可以按板块独立；这个段本来就属于本板块' };
      }
      const target = { ...(store.segments[mid] ?? {}) };
      const byPlatform = { ...(target.byPlatform ?? {}) };
      const current = { ...(byPlatform[p] ?? {}) };
      const textTitle = title === undefined ? undefined : text(title, MAX_TITLE);
      const textBody = body === undefined ? undefined : text(body, MAX_BODY);
      const textGuide = guide === undefined ? undefined : text(guide, MAX_GUIDE);
      if (textTitle !== undefined) {
        if (textTitle) current.title = textTitle;
        else delete current.title;
      }
      if (textBody !== undefined) {
        if (textBody) current.body = textBody;
        else delete current.body;
      }
      if (textGuide !== undefined) {
        if (textGuide) current.guide = textGuide;
        else delete current.guide;
      }
      if (Object.keys(current).length) byPlatform[p] = current;
      else delete byPlatform[p];
      if (Object.keys(byPlatform).length) target.byPlatform = byPlatform;
      else delete target.byPlatform;
      target.updatedAt = nowIso();
      const hasContent = Boolean(
        String(target.body ?? '').trim()
        || String(target.guide ?? '').trim()
        || String(target.title ?? '').trim()
        || target.byPlatform,
      );
      if (hasContent) store.segments[mid] = target;
      else delete store.segments[mid];
      writeStore(characterDir, store);
      return {
        ok: true, platform: p, id: mid,
        platformOverride: Boolean(byPlatform[p]),
        saved: hasContent,
      };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `板块覆盖写入失败：${String(error?.message ?? error)}` };
  }
}

/** 删除本板块覆盖，恢复继承共享正文。 */
export function resetPlatformSegment(characterDir, { platform, id } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      const def = findSegmentDef(mid, p);
      if (!def) return { ok: false, code: 'PROMPT_MODULE', error: '未知模块' };
      if (def.scope !== 'global') return { ok: false, code: 'PROMPT_GLOBAL_ONLY', error: '只有全局段才有板块覆盖' };
      const target = { ...(store.segments[mid] ?? {}) };
      if (target.byPlatform && typeof target.byPlatform === 'object') {
        const byPlatform = { ...target.byPlatform };
        delete byPlatform[p];
        if (Object.keys(byPlatform).length) target.byPlatform = byPlatform;
        else delete target.byPlatform;
      }
      const hasContent = Boolean(
        String(target.body ?? '').trim()
        || String(target.guide ?? '').trim()
        || String(target.title ?? '').trim()
        || target.byPlatform,
      );
      if (hasContent) store.segments[mid] = target;
      else delete store.segments[mid];
      writeStore(characterDir, store);
      return { ok: true, platform: p, id: mid, platformOverride: false };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `恢复继承失败：${String(error?.message ?? error)}` };
  }
}

/** 旧入口：保存模块（等价于 saveSegment）。 */
export function savePromptModule(characterDir, { platform, id, body, guide, enabled, order } = {}) {
  const result = saveSegment(characterDir, { platform, id, body, guide, enabled });
  if (!result.ok) return result;
  if (order !== undefined && PLATFORMS.includes(String(platform))) {
    // 旧 UI 的 order 只是展示值；真正顺序走 reorderSegments。
    return { ...result, modules: listPromptModules(characterDir, platform).modules };
  }
  return { ...result, modules: listPromptModules(characterDir, platform).modules };
}

/** 恢复到这个段的「我的默认」；没有就用出厂默认。 */
export function resetPromptModule(characterDir, { platform, id } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      if (store.upgradeRequired === true) {
        return {
          ok: false,
          code: 'PROMPT_UPGRADE_REQUIRED',
          error: '提示词数据版本过旧（registry < 30）',
          hint: '先运行 node scripts/upgrade-prompt-modules.mjs --dir <角色目录> --apply',
        };
      }
      const def = findSegmentDef(mid, p);
      const custom = !def && store.segments[mid]?.title ? store.segments[mid] : null;
      if (custom) {
        delete store.segments[mid];
        for (const key of PLATFORMS) store.layout[key] = (store.layout[key] ?? []).filter((item) => item !== mid);
      } else {
        delete store.segments[mid];
      }
      writeStore(characterDir, store);
      return { ok: true, platform: p, id: mid, modules: listPromptModules(characterDir, p).modules, segments: listPromptSegments(characterDir, p).segments };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `提示词段恢复失败：${String(error?.message ?? error)}` };
  }
}

/** 恢复出厂：删掉「我的默认」+ 覆盖。 */
export function resetSegmentFactory(characterDir, { platform, id } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      delete store.segments[mid];
      delete store.defaults[mid];
      writeStore(characterDir, store);
      return { ok: true, platform: p, id: mid };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `提示词段恢复出厂失败：${String(error?.message ?? error)}` };
  }
}

/** 把当前正文设为「我的默认」；以后 reset 回到这里。 */
export function setSegmentDefault(characterDir, { platform, id } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      const item = store.segments[mid];
      const def = findSegmentDef(mid, p);
      if (!item && !def) return { ok: false, code: 'PROMPT_MODULE', error: '未知模块' };
      if (!item) return { ok: false, code: 'PROMPT_DEFAULT_EMPTY', error: '还没有正文可以设为默认', hint: '先改一段内容再设默认' };
      store.defaults[mid] = {
        title: String(item.title ?? ''),
        body: String(item.body ?? ''),
        guide: String(item.guide ?? ''),
        updatedAt: nowIso(),
      };
      writeStore(characterDir, store);
      return { ok: true, platform: p, id: mid, default: store.defaults[mid] };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `设置默认失败：${String(error?.message ?? error)}` };
  }
}

/** 调整顺序（传当前板块的完整 id 顺序；不在列表里的段视为关闭）。 */
export function reorderSegments(characterDir, { platform, ids } = {}) {
  const p = String(platform ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  if (!Array.isArray(ids)) return { ok: false, code: 'PROMPT_LAYOUT', error: 'ids 必须是数组' };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      const next = normalizeLayout(listOf(ids, 500), p, store.segments);
      if (!next) return { ok: false, code: 'PROMPT_LAYOUT', error: 'ids 必须是数组' };
      store.layout[p] = next;
      writeStore(characterDir, store);
      return { ok: true, platform: p, layout: [...next] };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `提示词顺序写入失败：${String(error?.message ?? error)}` };
  }
}

function customId() {
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 新建自定义段；默认指针化（只注入标题+指引+home_prompt 地址）。 */
export function addCustomSegment(characterDir, { platform, title, body = '', guide = '', inject = 'pointer', scope } = {}) {
  const p = String(platform ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const targetScope = scope === 'global' ? 'global' : p;
  const cleanTitle = text(title, MAX_TITLE);
  if (!cleanTitle) return { ok: false, code: 'PROMPT_TITLE', error: '先给自定义段起个名字', hint: `2~${MAX_TITLE} 个字` };
  const cleanBody = text(body, MAX_BODY);
  if (/\{\{/.test(cleanBody)) {
    return {
      ok: false,
      code: 'PROMPT_CUSTOM_VARIABLE',
      error: '页面自定义段只支持纯文本',
      hint: '变量模块要由代码按 PROMPT-MODULES-SPEC 注册，不能在这里写 {{变量}}',
    };
  }
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      const customs = Object.values(store.segments).filter((item) => item?.title && item.scope === targetScope);
      if (customs.length >= MAX_CUSTOM) {
        return { ok: false, code: 'PROMPT_CUSTOM_LIMIT', error: `这个作用域最多 ${MAX_CUSTOM} 个自定义段`, hint: '先删掉一些不再用的' };
      }
      const id = customId();
      store.segments[id] = {
        title: cleanTitle,
        scope: targetScope,
        body: cleanBody,
        guide: text(guide, MAX_GUIDE),
        inject: inject === 'inline' ? 'inline' : 'pointer',
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      const targets = targetScope === 'global' ? PLATFORMS : [p];
      for (const scopeKey of targets) store.layout[scopeKey] = layoutWith(store, scopeKey, id, true);
      writeStore(characterDir, store);
      return { ok: true, platform: p, id, scope: targetScope, segments: listPromptSegments(characterDir, p).segments };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `新建自定义段失败：${String(error?.message ?? error)}` };
  }
}

export function removeCustomSegment(characterDir, { platform, id } = {}) {
  const p = String(platform ?? '').trim();
  const mid = String(id ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      if (!store.segments[mid]?.title) return { ok: false, code: 'PROMPT_MODULE', error: '这个自定义段不存在' };
      delete store.segments[mid];
      delete store.defaults[mid];
      for (const key of PLATFORMS) store.layout[key] = (store.layout[key] ?? []).filter((item) => item !== mid);
      writeStore(characterDir, store);
      return { ok: true, platform: p, id: mid, removed: true };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `删除自定义段失败：${String(error?.message ?? error)}` };
  }
}

/** 一键初始化：清空本板块的覆盖/自定义/默认，布局回默认；门禁保留。 */
export function initPromptModules(characterDir, { platform } = {}) {
  const p = String(platform ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      const keep = new Set(PROMPT_SEGMENTS.filter((item) => item.scope === p).map((item) => item.id));
      for (const id of Object.keys(store.segments)) {
        const item = store.segments[id];
        const isCustom = Boolean(item?.title);
        if (isCustom) {
          // 只清本板块的自定义段；全局自定义段保留，只从本板块布局里移除。
          if (item.scope === p) delete store.segments[id];
        } else if (keep.has(id) || SEGMENT_BY_ID.get(id)?.scope === 'global' || SEGMENT_BY_ID.get(id)?.scope === p) {
          delete store.segments[id];
        }
      }
      for (const id of Object.keys(store.defaults)) {
        const def = SEGMENT_BY_ID.get(id);
        if (def && (def.scope === 'global' || def.scope === p)) delete store.defaults[id];
      }
      store.layout[p] = defaultLayoutFor(p).filter((id) => isVisibleId(id, p, store));
      writeStore(characterDir, store);
      return { ok: true, platform: p, layout: [...store.layout[p]] };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `一键初始化失败：${String(error?.message ?? error)}` };
  }
}

/** 把当前角色的提示词段复制到另一个角色（先备份目标文件）。 */
export function copyPromptModules(fromDir, toDir) {
  if (!fromDir || !toDir) return { ok: false, code: 'PROMPT_COPY', error: '缺少来源或目标角色目录' };
  if (path.resolve(fromDir) === path.resolve(toDir)) return { ok: false, code: 'PROMPT_COPY', error: '不能复制给自己' };
  try {
    const store = readPromptModules(fromDir);
    const destFile = promptModulesPath(toDir);
    if (fs.existsSync(destFile)) {
      try { fs.copyFileSync(destFile, `${destFile}.bak-${Date.now()}`); } catch {}
    }
    writeStore(toDir, store);
    return { ok: true, chars: JSON.stringify(store).length };
  } catch (error) {
    return { ok: false, code: 'PROMPT_COPY', error: `复制提示词段失败：${String(error?.message ?? error)}` };
  }
}

export function readPromptGates(characterDir, platform) {
  const p = String(platform ?? '').trim();
  if (!PLATFORMS.includes(p)) return { requiredReads: [], requiredTools: [], enforceAt: 'turn-end' };
  const store = readPromptModules(characterDir);
  return store.gates?.[p] ?? defaultGateFor(p);
}

export function savePromptGates(characterDir, platform, input = {}) {
  const p = String(platform ?? '').trim();
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  if (!PLATFORMS.includes(p)) return { ok: false, code: 'PROMPT_PLATFORM', error: `platform 必须是 ${PLATFORMS.join(' / ')}` };
  const gate = {
    requiredReads: listOf(input.requiredReads, 20),
    requiredTools: listOf(input.requiredTools, 20),
    enforceAt: ['turn-end', 'send', 'close', 'off'].includes(input.enforceAt) ? input.enforceAt : 'turn-end',
  };
  // 必读项必须是「本板块已启用」的段：只校验“定义存在”不够——pointer-address 这类已撤出布局的段
  // 读起来会 409，把它设成必读等于永久拦收尾（2026-11-21 修正）。
  let enabled = new Set();
  try {
    const listed = listPromptSegments(characterDir, p);
    enabled = new Set((listed.segments ?? []).filter((item) => item.enabled === true).map((item) => item.id));
  } catch {
    enabled = new Set(PROMPT_SEGMENTS.filter((item) => item.scope === 'global' || item.scope === p).map((item) => item.id));
  }
  const unknown = gate.requiredReads.filter((id) => !enabled.has(id));
  if (unknown.length) {
    return { ok: false, code: 'PROMPT_GATE_ID', error: `门禁引用了本板块未启用的段：${unknown.join('、')}`, hint: '先在提示词注入里启用这些段，或把必读删掉' };
  }
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const current = readPromptModules(characterDir);
      current.gates = current.gates && typeof current.gates === 'object' ? current.gates : {};
      if (gate.requiredReads.length || gate.requiredTools.length || gate.enforceAt === 'off') current.gates[p] = gate;
      else delete current.gates[p];
      writeStore(characterDir, current);
      return { ok: true, platform: p, gate };
    });
  } catch (error) {
    return { ok: false, code: 'PROMPT_WRITE', error: `提示词门禁写入失败：${String(error?.message ?? error)}` };
  }
}

/** 语言模式默认值：每角色、QQ/B站 各一个；非法值回到 sim。 */
export function readLanguageModeDefaults(characterDir) {
  const store = readPromptModules(characterDir);
  return {
    qq: normalizeLanguageMode(store.languageMode?.qq),
    bili: normalizeLanguageMode(store.languageMode?.bili),
  };
}

export function saveLanguageModeDefault(characterDir, platform, mode) {
  const p = String(platform ?? '').trim();
  if (!characterDir) return { ok: false, code: 'LANGUAGE_NO_CHARACTER', error: '还没有当前角色' };
  if (!LANGUAGE_MODE_PLATFORMS.includes(p)) return { ok: false, code: 'LANGUAGE_PLATFORM', error: 'platform 只能是 qq / bili' };
  const value = normalizeLanguageMode(mode);
  const file = promptModulesPath(characterDir);
  try {
    return withConfigLock(file, () => {
      const store = readPromptModules(characterDir);
      store.languageMode = { ...(store.languageMode ?? {}), [p]: value };
      writeStore(characterDir, store);
      return { ok: true, platform: p, mode: value };
    });
  } catch (error) {
    return { ok: false, code: 'LANGUAGE_WRITE', error: `语言模式默认值写入失败：${String(error?.message ?? error)}` };
  }
}

/** 稳定版本号：给 telemetry / 缓存失效用。 */
export function promptModulesVersion(characterDir, platform = '') {
  const store = readPromptModules(characterDir);
  const p = String(platform ?? '').trim();
  if (!p) return crypto.createHash('sha1').update(JSON.stringify(store)).digest('hex').slice(0, 12);
  const segments = {};
  for (const [id, item] of Object.entries(store.segments ?? {})) {
    if (isVisibleId(id, p, store)) segments[id] = item;
  }
  const data = { layout: store.layout?.[p] ?? [], segments, defaults: store.defaults ?? {}, gates: store.gates?.[p] ?? null, languageMode: store.languageMode ?? null };
  return crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex').slice(0, 12);
}
