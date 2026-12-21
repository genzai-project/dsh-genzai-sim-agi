/**
 * @file src/skill-hint.js
 * @role 技巧「想得起来」：按场景书单给「书号 + 标题 + 什么时候用」，会话内去重、6 小时冷却
 * @exports SKILL_HINT, selectSkillHints, normalizeSkillHintState, skillHintStateForSession,
 *          recordSkillHints, skillHintDue, buildSkillHintBlock, commitSkillHints,
 *          sceneChannelOf, skillHintShelfChannel
 * @depends ./skills.js（readSkillsIndex）、./skill-shelves.js（readSkillShelves / shelfChannelFor）、
 *          ./skill-permissions.js（canReadSkill）、./privacy.js（进提示词前再扫一次）、
 *          ./subsystems/state.js（readSubsystemState / patchSubsystemState）
 * @note 纯函数：selectSkillHints / normalizeSkillHintState / skillHintStateForSession / recordSkillHints。
 *       `buildSkillHintBlock` 只读文件（索引 + 书单 + subsystems/state.json），不写；
 *       投递成功后再由调用方 `commitSkillHints` 写回（没送到就不算提示过）。
 *       为什么有冷却：同一本技巧一天提醒十次就会变成噪音；书单换场景/过 6 小时才值得再说一次。
 * @ai 改这个文件前：① 提示词只给「书号 + 标题 + 一句什么时候用」，不要拼正文；
 *     ② 总量 ≤400 字（QQ 整块也 ≤400），超了先压 reason 再压标题，别放宽；
 *     ③ 状态只写 `state.skillHints`，不要新开文件；④ 会话变了只清 hinted，cooldowns 留给时间过期。
 */
import path from 'node:path';
import { readSkillsIndex } from './skills.js';
import { readSkillShelves, shelfChannelFor } from './skill-shelves.js';
import { canReadSkill } from './skill-permissions.js';
import { scanText } from './privacy.js';
import { readSubsystemState, patchSubsystemState } from './subsystems/state.js';

/** 预算与冷却（与 P58 计划书 §2.3-8/9 对齐）。 */
export const SKILL_HINT = Object.freeze({
  header: '【技巧 · 用得上】',
  /** 首轮给本场景书单；场景触发/换场景再补。 */
  firstLimit: 7,
  triggerLimit: 3,
  /** 整块（含标题行）不超过这么多字。 */
  maxChars: 400,
  /** QQ 那面整块（入口说明 + 书单）不超过 400 字。 */
  cooldownMs: 6 * 60 * 60 * 1000,
  titleChars: 20,
  /** whenToUse 最多存 40；没有就退到 summary 24。 */
  whenChars: 40,
  summaryChars: 24,
});

const SCENES = Object.freeze(['main', 'qq', 'wechat', 'bili', 'work', 'paint', 'pet']);

function truncate(value, limit) {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!Number.isFinite(limit) || limit <= 0) return '';
  if (flat.length <= limit) return flat;
  if (limit <= 1) return '…'.slice(0, limit);
  return `${flat.slice(0, limit - 1)}…`;
}

/** 进提示词前再扫一次隐私（老数据/别人直接改文件都算）。 */
function safeText(value, limit) {
  const flat = truncate(value, limit);
  if (!flat) return '';
  const scan = scanText(flat);
  const severe = [...(scan?.secrets ?? []), ...(scan?.pii ?? [])].some((hit) => hit?.severe);
  return severe ? '' : flat;
}

/**
 * 场景 → 读入口（书单按 qq 聚合，读者仍按 qq-group / qq-private / qq-owner 细分）。
 * 例：'subsystem:main' → 'main'；'private:123' 由调用方先映射成 'qq-private'。
 */
export function sceneChannelOf(scene) {
  const value = String(scene ?? '').trim() || 'main';
  if (value.startsWith('qq')) return value;
  if (value.startsWith('wechat')) return value;
  if (SCENES.includes(value)) return value;
  if (value.startsWith('subsystem:')) {
    const rest = value.slice('subsystem:'.length);
    if (['main', 'work', 'paint', 'bili'].includes(rest)) return rest;
  }
  return 'qq-group';
}

/** 场景 → 书单通道（qq-group/qq-private/qq-owner 共用 qq 书单）。 */
export function skillHintShelfChannel(scene) {
  const channel = sceneChannelOf(scene);
  if (channel.startsWith('qq')) return 'qq';
  if (channel.startsWith('wechat')) return 'wechat';
  return shelfChannelFor(channel);
}

/** 书号显示成两位（01、19；超过 99 原样）。 */
function noLabel(no) {
  const value = Math.round(Number(no) || 0);
  if (value <= 0) return '';
  return String(value).padStart(2, '0');
}

function normalizeStampMap(raw) {
  const out = {};
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const [key, value] of Object.entries(source)) {
    const no = Math.round(Number(key) || 0);
    const at = Math.round(Number(value) || 0);
    if (no > 0 && at > 0) out[String(no)] = at;
  }
  return out;
}

function normalizeSceneAt(raw) {
  const out = {};
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const [key, value] of Object.entries(source)) {
    const scene = String(key ?? '').trim();
    const at = Math.round(Number(value) || 0);
    if (scene && at > 0) out[scene] = at;
  }
  return out;
}

/** state.skillHints 归一化；缺省给空形状（旧 state.json 不用迁移）。 */
export function normalizeSkillHintState(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    session: String(source.session ?? ''),
    hinted: normalizeStampMap(source.hinted),
    cooldowns: normalizeStampMap(source.cooldowns),
    sceneAt: normalizeSceneAt(source.sceneAt),
  };
}

/** 会话变了 → hinted 清空，cooldowns / sceneAt 保留（按时间自然过期）。 */
export function skillHintStateForSession(raw, sessionKey) {
  const next = normalizeSkillHintState(raw);
  const key = String(sessionKey ?? '');
  if (next.session === key) return next;
  return { ...next, session: key, hinted: {} };
}

/**
 * 把这次提示过的书写回状态（纯函数，返回新对象）。
 * @param {object} raw 旧 state.skillHints
 * @param {{items:object[], sessionKey:string, scene?:string, now?:number}} input
 */
export function recordSkillHints(raw, { items = [], sessionKey = '', scene = '', now = Date.now() } = {}) {
  const at = Math.round(Number(now) || Date.now());
  const next = skillHintStateForSession(raw, sessionKey);
  for (const item of Array.isArray(items) ? items : []) {
    const no = Math.round(Number(item?.no) || 0);
    if (no <= 0) continue;
    next.hinted[String(no)] = at;
    next.cooldowns[String(no)] = at;
  }
  if (scene) next.sceneAt[String(scene)] = at;
  return next;
}

/**
 * 纯选择器：候选 = 本场景书单里、当前场景读得到的条目（不跨场景乱塞）。
 * 排序：有 whenToUse 优先 → 用得多 → 最近用过 → 书号小（结果确定）。
 * 过滤：本会话已提示过的（hinted）跳过；6 小时内提示过的（cooldowns）跳过。
 * @returns {{items:object[], text:string, chars:number}}
 */
export function selectSkillHints({
  entries = [],
  shelf = [],
  scene = 'main',
  usage = null,
  hinted = {},
  cooldowns = {},
  now = Date.now(),
  limit = SKILL_HINT.firstLimit,
  cooldownMs = SKILL_HINT.cooldownMs,
  maxChars = SKILL_HINT.maxChars,
} = {}) {
  const at = Number(now) || Date.now();
  const channel = sceneChannelOf(scene);
  const cap = Math.max(40, Math.round(Number(maxChars) || SKILL_HINT.maxChars));
  const take = Math.max(1, Math.min(99, Math.round(Number(limit) || SKILL_HINT.firstLimit)));
  const shelfNos = [];
  for (const raw of Array.isArray(shelf) ? shelf : []) {
    const no = Math.round(Number(raw) || 0);
    if (no > 0 && !shelfNos.includes(no)) shelfNos.push(no);
  }
  if (!shelfNos.length) return { items: [], text: '', chars: 0 };

  const byNo = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const no = Math.round(Number(entry?.no) || 0);
    if (no <= 0 || byNo.has(no)) continue;
    if (!canReadSkill(entry, channel)) continue; // 书单里没权限的也不塞
    byNo.set(no, entry);
  }
  if (!byNo.size) return { items: [], text: '', chars: 0 };

  const hintedMap = hinted && typeof hinted === 'object' ? hinted : {};
  const cooldownsMap = cooldowns && typeof cooldowns === 'object' ? cooldowns : {};
  const usageMap = usage && typeof usage === 'object' ? usage : null;

  const candidates = [];
  for (const no of shelfNos) {
    const entry = byNo.get(no);
    if (!entry) continue;
    if (Number(hintedMap[String(no)]) > 0) continue;
    const cooledAt = Number(cooldownsMap[String(no)]) || 0;
    if (cooledAt > 0 && at - cooledAt < cooldownMs) continue;
    const stat = usageMap ? (usageMap[String(no)] ?? usageMap[no] ?? {}) : {};
    const useCount = Math.max(0, Math.round(Number(stat.useCount ?? entry.useCount) || 0));
    const lastUsedAt = String(stat.lastUsedAt ?? entry.lastUsedAt ?? '');
    const whenToUse = safeText(entry.whenToUse, SKILL_HINT.whenChars);
    const reason = whenToUse || safeText(entry.summary, SKILL_HINT.summaryChars);
    candidates.push({ no, entry, useCount, lastUsedAt, whenToUse, reason });
  }
  if (!candidates.length) return { items: [], text: '', chars: 0 };

  candidates.sort((a, b) => {
    const aw = a.whenToUse ? 1 : 0;
    const bw = b.whenToUse ? 1 : 0;
    if (aw !== bw) return bw - aw;
    if (a.useCount !== b.useCount) return b.useCount - a.useCount;
    if (a.lastUsedAt !== b.lastUsedAt) {
      if (!a.lastUsedAt) return 1;
      if (!b.lastUsedAt) return -1;
      return a.lastUsedAt < b.lastUsedAt ? 1 : -1;
    }
    return a.no - b.no;
  });

  let block = SKILL_HINT.header;
  const items = [];
  // 每条给「均分预算」：先保证 limit 条都能放下，再在每条里先留标题、再放 reason。
  const count = Math.min(take, candidates.length);
  const headerLen = SKILL_HINT.header.length;
  const share = Math.max(8, Math.floor((cap - headerLen - count) / count));
  for (const candidate of candidates) {
    if (items.length >= take) break;
    const room = Math.min(share, cap - block.length - 1);
    const head = `- ${noLabel(candidate.no)} `;
    if (room <= head.length + 1) break;
    const title = truncate(safeText(candidate.entry.title, SKILL_HINT.titleChars) || candidate.entry.id, room - head.length);
    const used = head.length + title.length;
    let line = `${head}${title}`;
    if (candidate.reason) {
      const rest = room - used - 1;
      if (rest >= 2) line += `：${truncate(candidate.reason, rest)}`;
    }
    block += `\n${line}`;
    items.push({
      no: candidate.no,
      title: String(candidate.entry.title ?? ''),
      whenToUse: candidate.whenToUse,
      reason: candidate.reason,
    });
  }
  return { items, text: items.length ? block : '', chars: items.length ? block.length : 0 };
}

/** 场景是否"该补一次"：从没提示过，或距上次本场景提示 ≥6 小时。 */
export function skillHintDue(characterDir, scene, { now = Date.now(), minIntervalMs = SKILL_HINT.cooldownMs } = {}) {
  if (!characterDir) return false;
  try {
    const state = readSubsystemState(characterDir);
    const at = Number(normalizeSkillHintState(state?.skillHints).sceneAt[String(scene)]) || 0;
    if (!at) return true;
    return (Number(now) || Date.now()) - at >= Math.max(0, Number(minIntervalMs) || 0);
  } catch {
    return false;
  }
}

/**
 * 读索引 + 书单 + 去重状态，生成提示词块（只读，不写）。
 * @returns {{items:object[], text:string, chars:number, scene:string, sessionKey:string, now:number, shelfChannel:string}}
 */
export function buildSkillHintBlock({
  characterDir = '',
  scene = 'main',
  sessionKey = '',
  limit = SKILL_HINT.firstLimit,
  now = Date.now(),
  cooldownMs = SKILL_HINT.cooldownMs,
  maxChars = SKILL_HINT.maxChars,
  /** true = 只在本会话「首轮」给（hinted 已有内容且本场景 6 小时内提示过 → 空）。 */
  firstOnly = false,
} = {}) {
  const at = Number(now) || Date.now();
  const session = String(sessionKey ?? '');
  const empty = { items: [], text: '', chars: 0, scene, sessionKey: session, now: at, shelfChannel: skillHintShelfChannel(scene) };
  if (!characterDir) return empty;
  let index;
  let shelves;
  let state = null;
  try { index = readSkillsIndex(characterDir); } catch { return empty; }
  try { shelves = readSkillShelves(path.join(characterDir, 'skills')); } catch { return empty; }
  try { state = readSubsystemState(characterDir); } catch { state = null; }
  const shelfChannel = skillHintShelfChannel(scene);
  const shelfList = shelves?.shelves?.[shelfChannel] ?? [];
  if (!shelfList.length) return { ...empty, shelfChannel };
  const hints = skillHintStateForSession(state?.skillHints, session);
  if (firstOnly && Object.keys(hints.hinted).length > 0) {
    const lastSceneAt = Number(hints.sceneAt[String(scene)]) || 0;
    // 本会话已经给过首轮书单：6 小时内不再给；过了 6 小时才允许（书本身另有冷却）。
    if (lastSceneAt > 0 && at - lastSceneAt < cooldownMs) return { ...empty, shelfChannel };
  }
  const picked = selectSkillHints({
    entries: index.entries,
    shelf: shelfList,
    scene,
    hinted: hints.hinted,
    cooldowns: hints.cooldowns,
    now: at,
    limit,
    cooldownMs,
    maxChars,
  });
  return { ...picked, scene, sessionKey: session, now: at, shelfChannel };
}

/**
 * 投递成功后再记：这次提示过的书 6 小时内不再提；同一会话同一本只提一次。
 * 写失败不影响投递（返回 false，调用方不用管）。
 */
export function commitSkillHints(characterDir, characterId, block) {
  if (!characterDir || !block || !Array.isArray(block.items) || !block.items.length) return false;
  try {
    patchSubsystemState(characterDir, String(characterId ?? ''), (state) => {
      state.skillHints = recordSkillHints(state.skillHints, {
        items: block.items,
        sessionKey: block.sessionKey,
        scene: block.scene,
        now: block.now || Date.now(),
      });
      return state;
    });
    return true;
  } catch {
    return false;
  }
}
