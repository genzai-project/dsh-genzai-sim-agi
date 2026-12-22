/**
 * @file src/prompt-modules-store.js
 * @role 提示词 store（prompt-modules.json）：归一/迁移/读写/备份/有效内容解析/指针指引。
 * @exports PLATFORMS, STORE_VERSION, REGISTRY_VERSION, LANGUAGE_MODE_IDS, MAX_BODY, MAX_GUIDE, MAX_TITLE,
 *          DEFAULT_MODULE_BODIES, REMOVED_SEGMENT_IDS, EDITABLE_RULE_IDS, DEFAULT_GATES, SEGMENT_BY_ID,
 *          promptModulesPath, defaultGateFor, readPromptModules, migratePromptModules, writeStore,
 *          findSegmentDef, itemFor, factoryBodyOf, ownerDefaultOf, effectiveSegment, isVisibleId,
 *          normalizeLayout, normalizeLanguageMode, text, listOf, nowIso,
 *          promptModuleBody, promptModuleExtra, pointerGuide
 * @depends node:fs, node:path, ./prompt-segments/index.js, ./prompt-segments/layouts.js
 * @note 只搬不改（P62-R5）：归一/迁移/写盘逻辑与拆分前逐字一致；等价快照在 scripts/test-prompt-segments.mjs。
 *       本文件是下层：不要 import src/prompt-modules.js（入口），避免循环依赖。
 *       v2/v3 文件读时自动归一，迁移前留 .v2/.v3.bak；保存必须走 withConfigLock + 原子写（入口负责加锁）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { PROMPT_SEGMENTS } from './prompt-segments/index.js';
import { defaultLayoutFor } from './prompt-segments/layouts.js';

export const PLATFORMS = Object.freeze(['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'game']);
export const STORE_VERSION = 4;
// P73-S2：39 → 40：新增微信面 18 段 + 默认布局（26 段）；旧 store 自动补 wechat 布局、保留全部覆盖/定制。
// P74-S7 R21：registry 40 → 41（六面默认手册重写 + 当前角色旧自定义迁移；结构只补 wechat 布局，无新段）。
// P80-S6：41 → 42：新增第七面「游戏」12 段 + 默认布局（20 段）；旧 store 自动补 game 布局，
//           既有段/覆盖/自定义/门禁/语言模式一概不动（写盘前仍留 prompt-modules.v<旧版本>.bak）。
export const REGISTRY_VERSION = 42;
export const LANGUAGE_MODE_IDS = Object.freeze(['min', 'sim', 'scene']);
export const MAX_BODY = 8000;
export const MAX_GUIDE = 400;
export const MAX_TITLE = 40;

// 仍然使用 defaultKey 的模块默认正文（P18-R2 清理后只剩 main-expression）。
export const DEFAULT_MODULE_BODIES = Object.freeze({
  'main-expression': '【内心与规划】有变化再写：只写第一人称内心（home_inner_state），平时不喊话；主人在控制台问才用 home_console_say 回；需要主人知道写心念/规划/命令；不重复读；处理完用 home_subsystem(action="wait") 等真实事件。',
});

/**
 * P18-R2：这些定义已从注册表删除（P8/P10/P11 退役的 58 段 + 7 条全局 + token-usage + qq-send-limit）。
 * 只给 registry 19→20 迁移清洗旧 store 用；不参与 UI/布局/计划。
 * 迁移只删这个白名单里的 ID，主人自定义段一律保留。
 */
export const REMOVED_SEGMENT_IDS = new Set([
  // 58 个退役定义
  'global-style',
  'qq-role', 'qq-identity', 'qq-conversation', 'qq-provenance', 'qq-admin', 'qq-memory-card',
  'qq-voice', 'qq-inner', 'qq-skills', 'qq-slang', 'qq-rules-pointer', 'qq-closure',
  'qq-decision-tree', 'anti-ai', 'proactive', 'qq-scene', 'closure', 'sticker', 'qq-sticker',
  'qq-sticker-match', 'qq-token-guard', 'qq-reply-timing', 'qq-presleep', 'qq-wake-config',
  'qq-memory-status', 'qq-participation', 'qq-fishguard', 'qq-snapshot', 'qq-folded',
  'qq-history-note', 'qq-materials',
  'bili-persona', 'bili-activity', 'bili-command', 'bili-rules', 'bili-workflow', 'bili-quota',
  'bili-bestslot', 'bili-ta-progress', 'bili-tail',
  'work-status', 'work-goal', 'work-constraints', 'work-risk', 'work-files', 'work-commands',
  'work-verify', 'work-rollback', 'work-allowed-roots', 'work-backup', 'work-limits',
  'work-review-writeback', 'work-levels', 'work-danger', 'work-review', 'work-execute', 'work-safety',
  // 9 个注册了但没有任何板块启用的段
  'identity', 'safety', 'tool-protocol', 'pointer-address', 'source', 'admin', 'memory-rules',
  'token-usage', 'qq-send-limit',
  // P25：旧 B站 记忆卡退役；四层记忆统一走 memory-digest。
  'bili-memory-card',
  // 4 条定义早在 P7-R2 就删了，只剩当前角色覆盖（UI 里被当成 custom 幽灵段）
  'main-thoughts', 'main-memo', 'main-one-shot-steps', 'main-loop',
]);

/**
 * 历史 7 条“预设/规则”段：P18-R2 起定义已删，正文常量只留给 registry < 3 的旧数据迁移。
 * 新代码不要再用这 7 个 id 当模块；注入层用各板块的 head/boundary 承担。
 */
export const EDITABLE_RULE_IDS = Object.freeze([
  'identity', 'safety', 'tool-protocol', 'pointer-address', 'source', 'admin', 'memory-rules',
]);

export const SEGMENT_BY_ID = new Map(PROMPT_SEGMENTS.map((item) => [item.id, item]));

export const DEFAULT_GATES = Object.freeze({
  // 2026-11-21：QQ 默认不再要求 pointer-address——它不在 QQ 布局里、读会 409，
  // 一旦打开 promptGate 就会永久拦收尾。留 enforceAt 语义，必读交给主人自己勾。
  qq: Object.freeze({ requiredReads: Object.freeze([]), requiredTools: Object.freeze([]), enforceAt: 'close' }),
});

export function promptModulesPath(characterDir) {
  return path.join(String(characterDir ?? ''), 'prompt-modules.json');
}

export function findSegmentDef(id, platform = '') {
  const def = SEGMENT_BY_ID.get(String(id ?? '').trim());
  if (!def) return null;
  const p = String(platform ?? '').trim();
  if (!p) return def;
  return (def.scope === 'global' || def.scope === p) ? def : null;
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

export function text(value, max = MAX_BODY) {
  return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim().slice(0, max);
}

export function listOf(value, max = 20) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, max);
}

export function nowIso() { return new Date().toISOString(); }

/** 单个板块的覆盖项；空内容视为没有覆盖，避免「空正文」被误读成故意清空。 */
function normalizePlatformEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = text(raw.title, MAX_TITLE);
  const body = text(raw.body, MAX_BODY);
  const guide = text(raw.guide, MAX_GUIDE);
  if (!title && !body && !guide) return null;
  return {
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(guide ? { guide } : {}),
  };
}

/** 只接受已知板块；未知键丢弃，避免旧数据/手改把 store 撑坏。 */
function normalizeByPlatform(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const platform of PLATFORMS) {
    const entry = normalizePlatformEntry(raw[platform]);
    if (entry) out[platform] = entry;
  }
  return Object.keys(out).length ? out : null;
}

export function isVisibleId(id, platform, store) {
  const def = findSegmentDef(id, platform);
  if (def) return true;
  const item = store?.segments?.[id];
  return Boolean(item?.title && (item.scope === 'global' || item.scope === platform));
}

function normalizeCustom(item) {
  const title = text(item?.title, MAX_TITLE);
  const scope = PLATFORMS.includes(item?.scope) ? item.scope : 'global';
  if (!title) return null;
  return {
    title,
    scope,
    body: text(item?.body, MAX_BODY),
    guide: text(item?.guide, MAX_GUIDE),
    inject: item?.inject === 'inline' ? 'inline' : 'pointer',
    createdAt: String(item?.createdAt ?? '').slice(0, 40) || nowIso(),
    updatedAt: String(item?.updatedAt ?? '').slice(0, 40) || nowIso(),
  };
}

function normalizeSegments(rawSegments, legacyPlatforms, legacyGlobal) {
  const segments = {};
  const put = (id, item) => {
    const key = String(id ?? '').trim();
    if (!key) return;
    const def = SEGMENT_BY_ID.get(key);
    if (def) {
      const title = text(item?.title, MAX_TITLE);
      const body = text(item?.body, MAX_BODY);
      const guide = text(item?.guide, MAX_GUIDE);
      const byPlatform = normalizeByPlatform(item?.byPlatform);
      if (!title && !body && !guide && !byPlatform) return;
      segments[key] = {
        ...(title ? { title } : {}),
        body,
        guide,
        ...(byPlatform ? { byPlatform } : {}),
        updatedAt: String(item?.updatedAt ?? '').slice(0, 40) || nowIso(),
      };
      return;
    }
    const custom = normalizeCustom(item);
    if (custom) segments[key] = custom;
  };
  for (const [id, item] of Object.entries(rawSegments ?? {})) put(id, item);
  // v2 → v3：platforms[scope].modules + global.modules
  for (const [id, item] of Object.entries(legacyGlobal?.modules ?? {})) put(id, item);
  for (const platform of PLATFORMS) {
    for (const [id, item] of Object.entries(legacyPlatforms?.[platform]?.modules ?? {})) put(id, item);
  }
  return segments;
}

export function normalizeLayout(rawLayout, platform, segments) {
  if (!Array.isArray(rawLayout)) return null;
  const seen = new Set();
  const ids = [];
  for (const value of rawLayout) {
    const id = String(value ?? '').trim();
    if (!id || seen.has(id)) continue;
    if (!isVisibleId(id, platform, { segments })) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function normalizeGates(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const gate = {
    requiredReads: listOf(src.requiredReads, 20),
    requiredTools: listOf(src.requiredTools, 20),
    enforceAt: ['turn-end', 'send', 'close', 'off'].includes(src.enforceAt) ? src.enforceAt : 'turn-end',
  };
  return (gate.requiredReads.length || gate.requiredTools.length || src.enforceAt) ? gate : null;
}

export function defaultGateFor(platform) {
  const gate = DEFAULT_GATES[platform];
  return gate
    ? { requiredReads: [...gate.requiredReads], requiredTools: [...gate.requiredTools], enforceAt: gate.enforceAt }
    : { requiredReads: [], requiredTools: [], enforceAt: 'turn-end' };
}

export function normalizeLanguageMode(value) {
  return LANGUAGE_MODE_IDS.includes(String(value ?? '')) ? String(value) : 'sim';
}

/**
 * P55-R10：registry 30 → 39（只做这一层；更老链见 R10 遗留）。
 * - 锚点插入，不重排已有段、不重开关闭段、空布局保持空；
 * - QQ 7 个旧 reason id 在第一个旧位置换成 4 个新 id；
 * - 退役 main-pointer 从布局撤出，正文并入 spine-address-book（迁移自 main-pointer）。
 */
/** 在 normalizeLayout 丢未知 id 之前，把 QQ 7 个旧 reason 换成 4 个新 id。 */
function mapP55RawLayout(layout) {
  if (!Array.isArray(layout)) return layout;
  const oldReasons = ['qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive',
    'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke'];
  const newReasons = ['qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup'];
  const first = layout.findIndex((id) => oldReasons.includes(id));
  if (first < 0) return layout;
  const before = layout.slice(0, first).filter((id) => !newReasons.includes(id));
  const after = layout.slice(first).filter((id) => !oldReasons.includes(id) && !newReasons.includes(id));
  return [...before, ...newReasons, ...after];
}

function migrateP55Layout(layout, platform) {
  if (!Array.isArray(layout) || layout.length === 0) return layout;
  let next = [...layout];
  if (platform === 'qq') {
    const oldReasons = ['qq-reason-timeout', 'qq-reason-reply-check', 'qq-reason-proactive',
      'qq-reason-history', 'qq-reason-backlog', 'qq-reason-poke'];
    const newReasons = ['qq-reason-bootstrap', 'qq-reason-called', 'qq-reason-timer', 'qq-reason-catchup'];
    const first = next.findIndex((id) => oldReasons.includes(id));
    if (first >= 0) {
      const before = next.slice(0, first).filter((id) => !oldReasons.includes(id) && !newReasons.includes(id));
      const after = next.slice(first).filter((id) => !oldReasons.includes(id) && !newReasons.includes(id));
      next = [...before, ...newReasons, ...after];
    }
  }
  const addAfter = (anchor, id) => {
    if (next.includes(id)) return;
    const at = next.indexOf(anchor);
    if (at >= 0) next.splice(at + 1, 0, id);
  };
  addAfter(`${platform}-boundary`, 'backend-capabilities');
  if (platform === 'qq') addAfter('qq-status', 'qq-notes');
  if (platform !== 'work' && !next.includes('spine-continue')) {
    const at = next.indexOf('spine-address-book');
    if (at >= 0) next.splice(at, 0, 'spine-continue');
  }
  return next.filter((id) => id !== 'main-pointer');
}

function migrateP55Coverage(segments = {}) {
  const old = segments['main-pointer'];
  if (old && typeof old === 'object' && String(old.body ?? '').trim()) {
    const def = SEGMENT_BY_ID.get('spine-address-book');
    const current = segments['spine-address-book'];
    const base = String(current?.body ?? def?.factoryBody ?? '').trimEnd();
    segments['spine-address-book'] = {
      ...(current && typeof current === 'object' ? current : {}),
      body: `${base}\n\n${String(old.body).trim()}`,
      updatedAt: nowIso(),
    };
  }
  delete segments['main-pointer'];
}

function normalizeStore(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const isV3 = Number(src.version) >= 3;
  const registryVersion = Number(src.registryVersion) || 0;
  const legacyPlatforms = isV3 ? null : src.platforms;
  const legacyGlobal = isV3 ? null : src.global;
  const segments = normalizeSegments(src.segments, legacyPlatforms, legacyGlobal);
  const defaults = src.defaults && typeof src.defaults === 'object' && !Array.isArray(src.defaults) ? src.defaults : {};
  // registry v2 → v3：旧“预设补充”变成“规则全文”（这 7 条现在是普通 module）。
  if (registryVersion < 3) {
    for (const [id, item] of Object.entries(segments)) {
      if (!EDITABLE_RULE_IDS.includes(id)) continue;
      const def = SEGMENT_BY_ID.get(id);
      if (def) segments[id] = migrateRuleEntry(def, item);
    }
  }
  const layout = {};
  const gates = {};
  for (const platform of PLATFORMS) {
    let rawLayout = isV3 ? src.layout?.[platform] : null;
    if (platform === 'qq' && registryVersion >= 30 && registryVersion < REGISTRY_VERSION) {
      rawLayout = mapP55RawLayout(rawLayout);
    }
    const normalized = normalizeLayout(rawLayout, platform, segments);
    if (normalized) {
      layout[platform] = normalized;
    } else if (isV3) {
      layout[platform] = defaultLayoutFor(platform).filter((id) => isVisibleId(id, platform, { segments }));
    } else {
      // v2：默认布局减去 enabled:false 的模块；旧 order 只在 UI 展示，不参与顺序。
      const disabled = new Set(
        Object.entries(src.platforms?.[platform]?.modules ?? {})
          .filter(([, item]) => item?.enabled === false)
          .map(([id]) => id),
      );
      for (const [id, item] of Object.entries(src.global?.modules ?? {})) {
        if (item?.enabled === false) disabled.add(id);
      }
      layout[platform] = defaultLayoutFor(platform).filter((id) => !disabled.has(id) && isVisibleId(id, platform, { segments }));
    }
    const rawGate = isV3 ? src.gates?.[platform] : src.platforms?.[platform]?.gates;
    const gate = normalizeGates(rawGate);
    if (gate) gates[platform] = gate;
  }
  // 没有 store（registry 0 且不是旧 v2/v3 文件）：只有默认布局，不跑历史迁移。
  if (registryVersion === 0 && Number(src.version) > 0) {
    return {
      version: STORE_VERSION,
      registryVersion,
      updatedAt: String(src.updatedAt ?? '').slice(0, 40),
      layout,
      segments,
      defaults: {},
      languageMode: {
        qq: normalizeLanguageMode(src.languageMode?.qq),
        bili: normalizeLanguageMode(src.languageMode?.bili),
      },
      ...(Object.keys(gates).length ? { gates } : {}),
      upgradeRequired: true,
    };
  }
  if (registryVersion === 0) {
    return {
      version: STORE_VERSION,
      registryVersion: REGISTRY_VERSION,
      updatedAt: String(src.updatedAt ?? '').slice(0, 40),
      layout,
      segments,
      defaults: {},
      languageMode: {
        qq: normalizeLanguageMode(src.languageMode?.qq),
        bili: normalizeLanguageMode(src.languageMode?.bili),
      },
      ...(Object.keys(gates).length ? { gates } : {}),
    };
  }
  // P55-R10b：<30 不再静默迁移；返回旧正文只读的安全形状，页面/保存要求离线升级。
  if (registryVersion > 0 && registryVersion < 30) {
    return {
      version: STORE_VERSION,
      registryVersion,
      updatedAt: String(src.updatedAt ?? '').slice(0, 40),
      layout,
      segments,
      defaults: src.defaults && typeof src.defaults === 'object' && !Array.isArray(src.defaults) ? src.defaults : {},
      languageMode: {
        qq: normalizeLanguageMode(src.languageMode?.qq),
        bili: normalizeLanguageMode(src.languageMode?.bili),
      },
      ...(Object.keys(gates).length ? { gates } : {}),
      upgradeRequired: true,
    };
  }
  // P55-R10：30..39 一次性升到 40（旧链已移到 scripts/legacy，运行时不再 import）。
  if (registryVersion >= 30 && registryVersion < REGISTRY_VERSION) {
    for (const platform of PLATFORMS) {
      if (Array.isArray(layout[platform])) layout[platform] = migrateP55Layout(layout[platform], platform);
    }
    migrateP55Coverage(segments);
  }
  // P73-S2（39 → 40）：老角色没有微信面 — 补 wechat 默认版面。旧 store 里不可能有主人刻意留空的
  // wechat 布局（那时还没有这一面），所以缺省/空数组都按默认版面补齐；其它面的布局、覆盖、
  // 自定义段、门禁、语言模式一概不动（写盘前备份仍由 writeStore 的 .v<旧版本>.bak 负责）。
  if (registryVersion >= 30 && registryVersion < 40) {
    const current = layout.wechat;
    if (!Array.isArray(current) || current.length === 0) {
      layout.wechat = defaultLayoutFor('wechat').filter((id) => isVisibleId(id, 'wechat', { segments }));
    }
  }
  // P80-S6（41 → 42）：老角色没有游戏面 — 补 game 默认版面。旧 store 里不可能有主人刻意留空的
  // game 布局（那时还没有这一面），所以缺省/空数组都按默认版面补齐；其它面一概不动。
  if (registryVersion >= 30 && registryVersion < 42) {
    const current = layout.game;
    if (!Array.isArray(current) || current.length === 0) {
      layout.game = defaultLayoutFor('game').filter((id) => isVisibleId(id, 'game', { segments }));
    }
  }

  return {
    version: STORE_VERSION,
    registryVersion: REGISTRY_VERSION,
    updatedAt: String(src.updatedAt ?? '').slice(0, 40),
    layout,
    segments,
    defaults,
    languageMode: {
      qq: normalizeLanguageMode(src.languageMode?.qq),
      bili: normalizeLanguageMode(src.languageMode?.bili),
    },
    ...(Object.keys(gates).length ? { gates } : {}),
  };
}

export function readPromptModules(characterDir) {
  if (!characterDir) return normalizeStore(null);
  return normalizeStore(readJson(promptModulesPath(characterDir), null));
}

/**
 * P44：把当前角色的 store 迁到最新 registry 并写盘（先备份）。
 * 只做“补齐新段 + 删除逐字等于旧出厂的覆盖”，不重开用户关掉的段、不改自定义段。
 * @param {string} characterDir
 * @param {{dryRun?:boolean}} options
 */
export function migratePromptModules(characterDir, { dryRun = false } = {}) {
  if (!characterDir) return { ok: false, code: 'PROMPT_NO_CHARACTER', error: '还没有当前角色' };
  const file = promptModulesPath(characterDir);
  const raw = readJson(file, null);
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'PROMPT_MODULES_MISSING', error: '没有 prompt-modules.json' };
  }
  const from = Number(raw.registryVersion) || 0;
  const store = normalizeStore(raw);
  if (store.upgradeRequired === true) {
    return {
      ok: false,
      code: 'PROMPT_UPGRADE_REQUIRED',
      from,
      to: REGISTRY_VERSION,
      error: `registry ${from} < 30：运行时不静默迁移`,
      hint: '先走 scripts/legacy 离线旧链（R10b 交接），再运行 upgrade-prompt-modules --apply',
    };
  }
  const rawIds = Object.keys(raw.segments ?? {});
  const removedOverrides = rawIds.filter((id) => SEGMENT_BY_ID.has(id) && !store.segments[id]);
  if (raw.segments?.['main-pointer'] && !store.segments['main-pointer'] && !removedOverrides.includes('main-pointer')) {
    removedOverrides.push('main-pointer');
  }
  const keptOverrides = rawIds.filter((id) => store.segments[id]);
  const layoutAdded = {};
  const layoutRemoved = {};
  for (const platform of PLATFORMS) {
    const beforeList = Array.isArray(raw.layout?.[platform]) ? raw.layout[platform] : [];
    const before = new Set(beforeList);
    const after = new Set(store.layout?.[platform] ?? []);
    layoutAdded[platform] = (store.layout?.[platform] ?? []).filter((id) => !before.has(id));
    layoutRemoved[platform] = beforeList.filter((id) => !after.has(id));
  }
  if (from >= REGISTRY_VERSION) {
    return { ok: true, alreadyCurrent: true, from, to: REGISTRY_VERSION, removedOverrides: [], keptOverrides, layoutAdded, layoutRemoved };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, from, to: REGISTRY_VERSION, removedOverrides, keptOverrides, layoutAdded, layoutRemoved };
  }
  try {
    writeStore(characterDir, store);
    return { ok: true, from, to: REGISTRY_VERSION, removedOverrides, keptOverrides, layoutAdded, layoutRemoved, backup: `prompt-modules.v${from}.bak` };
  } catch (error) {
    return { ok: false, code: 'PROMPT_MIGRATE', error: `迁移失败：${String(error?.message ?? error)}` };
  }
}


/** registry v2 → v3：旧“预设补充”迁移成“规则全文”前的原样备份（只留第一次）。 */

/** v3 → v4：第一次写 v4 前留一份原样备份；只留第一次。v2 走 v2.bak，不冒充 v3。 */

/** P44：registry 升级前留一份原样备份（只留第一次）。 */
function backupPreVersion(file, fromVersion) {
  if (!fs.existsSync(file)) return '';
  const from = Number(fromVersion) || 0;
  if (from <= 0) return '';
  const dest = path.join(path.dirname(file), `prompt-modules.v${from}.bak`);
  if (fs.existsSync(dest)) return dest;
  try { fs.copyFileSync(file, dest); return dest; } catch { return ''; }
}

export function writeStore(characterDir, store) {
  const file = promptModulesPath(characterDir);
  const raw = readJson(file, null);
  const from = Number(raw?.registryVersion) || 0;
  if (raw && from > 0 && from < REGISTRY_VERSION) backupPreVersion(file, from);
  store.version = STORE_VERSION;
  store.registryVersion = REGISTRY_VERSION;
  store.updatedAt = nowIso();
  atomicWrite(file, `${JSON.stringify(store, null, 2)}\n`);
}

/**
 * 旧“预设段”的 body 是补充；现在这 7 条的 body 是全文。
 * 迁移时把出厂原文拼在补充前面；已经以原文开头的视为迁移过（幂等）。
 */
function migrateRuleEntry(def, entry) {
  if (!def || !entry || typeof entry !== 'object') return entry;
  const body = String(entry.body ?? '').trim();
  if (!body) return entry;
  const factory = String(def.factoryBody ?? '').trim();
  if (!factory || body.startsWith(factory)) return entry;
  return { ...entry, body: `${factory}\n\n${body}` };
}

export function itemFor(store, id) {
  return store.segments?.[id] ?? null;
}

export function factoryBodyOf(def, platform = '') {
  const p = String(platform ?? '').trim();
  const platformBody = p ? String(def.byPlatform?.[p]?.body ?? '').trim() : '';
  if (platformBody) return platformBody;
  if (def.defaultKey) return String(DEFAULT_MODULE_BODIES[def.defaultKey] ?? '');
  return String(def.factoryBody ?? '');
}

export function ownerDefaultOf(store, id) {
  return store.defaults?.[id] ?? null;
}

/**
 * 解析一个段在某板块的有效内容。
 * 顺序：板块覆盖 → 共享覆盖 → 我的默认 → 出厂。
 * 只有 global 段看 byPlatform；板块段始终用自己的共享覆盖。
 */
export function effectiveSegment({ item, ownerDefault, def, platform, factoryBody }) {
  const scope = def?.scope ?? item?.scope ?? platform;
  const platformEntry = scope === 'global' ? normalizePlatformEntry(item?.byPlatform?.[platform]) : null;
  const itemBody = String(item?.body ?? '').trim();
  const defaultBody = String(ownerDefault?.body ?? '').trim();
  const sharedBody = itemBody || defaultBody || String(factoryBody ?? '');
  const platformBody = String(platformEntry?.body ?? '').trim();
  const body = platformBody || sharedBody;
  const title = platformEntry?.title
    || String(item?.title ?? '').trim()
    || String(ownerDefault?.title ?? '').trim()
    || String(def?.title ?? '');
  const guide = platformEntry?.guide ?? item?.guide ?? ownerDefault?.guide ?? def?.guide ?? '';
  const bodySource = platformBody
    ? 'platform'
    : (itemBody ? 'shared' : (defaultBody ? 'default' : 'factory'));
  return {
    body,
    title,
    guide,
    platformEntry,
    platformBody,
    sharedBody,
    bodySource,
    platformOverride: Boolean(platformEntry),
    inherits: scope === 'global' && !platformEntry,
    canSplit: scope === 'global',
  };
}

/** 某段在某板块的有效正文（板块覆盖 → 共享 → 我的默认 → 出厂）。 */
function effectiveBodyFor(characterDir, platform, def, { includeFactory = true } = {}) {
  const p = String(platform ?? '').trim();
  const store = readPromptModules(characterDir);
  const item = itemFor(store, def.id);
  const ownerDefault = ownerDefaultOf(store, def.id);
  const factoryBody = includeFactory && def.kind !== 'custom' ? factoryBodyOf(def, p) : '';
  return effectiveSegment({ item, ownerDefault, def, platform: p, factoryBody }).body;
}

/** replace 模块的正文；没有覆盖返回 fallback（旧语义：出厂正文由调用方兜底）。 */
export function promptModuleBody(characterDir, platform, id, fallback = '') {
  const def = findSegmentDef(id, platform);
  if (!def || def.inject !== 'replace') return fallback;
  return effectiveBodyFor(characterDir, platform, def, { includeFactory: false }) || fallback;
}

/** append 模块只返回覆盖值（旧语义：默认正文不注入，避免和 builder 硬编码重复）。 */
export function promptModuleExtra(characterDir, platform, id) {
  const def = findSegmentDef(id, platform);
  if (!def || def.inject !== 'append') return '';
  const store = readPromptModules(characterDir);
  const item = itemFor(store, def.id);
  const ownerDefault = ownerDefaultOf(store, def.id);
  // 旧语义：只有“主人写过”的正文才算补充；出厂正文不重复注入。
  return effectiveSegment({ item, ownerDefault, def, platform, factoryBody: '' }).body;
}

export function pointerGuide(characterDir, platform, id) {
  const def = findSegmentDef(id, platform);
  if (!def) return '';
  const store = readPromptModules(characterDir);
  const item = itemFor(store, def.id);
  const ownerDefault = ownerDefaultOf(store, def.id);
  return effectiveSegment({ item, ownerDefault, def, platform, factoryBody: '' }).guide || def.guide || '';
}
