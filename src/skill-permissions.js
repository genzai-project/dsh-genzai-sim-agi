/**
 * @file src/skill-permissions.js
 * @role 技巧读者名单：把「哪个入口能读」收成唯一判据（纯逻辑，无 IO）
 * @exports SKILL_READERS, SKILL_READER_LABELS, ALL_SKILL_READERS, normalizeReaders,
 *          legacyScopeToReaders, scopeSummary, canReadSkill, channelFromKey, readersForChannel
 * @depends 无
 * @note 主循环/工作不在名单里：它们天然全读。名单只给 QQ/B站/桌宠用。
 *       旧数据只有 `scope`（global/qq-group/qq-private/bili/pet），迁移时按 4.1 映射。
 * @ai 改这个文件前：① 名单顺序就是控制台展示顺序；② canReadSkill 是唯一判据，
 *     路由/搜索/提示词/run 都必须调它，不要各写一份；③ 不可见 = 不存在，不要泄露存在性。
 */

/** 读者名单（按控制台展示顺序）。P73：新增独立的微信读者，不复用 QQ 读者。 */
export const SKILL_READERS = Object.freeze([
  'qq-group', 'qq-private', 'qq-owner', 'wechat-group', 'wechat-private', 'bili', 'paint', 'pet',
]);

export const SKILL_READER_LABELS = Object.freeze({
  'qq-group': 'QQ 群聊',
  'qq-private': 'QQ 私聊',
  'qq-owner': 'QQ·主人私聊',
  'wechat-group': '微信 群聊',
  'wechat-private': '微信 私聊',
  bili: 'B站',
  paint: '画画',
  pet: '桌宠',
});

/** 旧 scope 的展示名（迁移前/兼容渲染用）。 */
export const LEGACY_SCOPE_LABELS = Object.freeze({
  global: '通用',
  'qq-group': 'QQ 群聊',
  'qq-private': 'QQ 私聊',
  bili: 'B站',
  pet: '桌宠',
  custom: '自定义',
});

export const ALL_SKILL_READERS = Object.freeze(['qq-group', 'qq-private', 'bili', 'paint', 'pet']);

export function isSkillReader(value) {
  return SKILL_READERS.includes(String(value ?? '').trim());
}

/** 旧 scope → 新读者。global 原本“所有场景可见”，映射成四个读者。 */
export function legacyScopeToReaders(scope) {
  const value = String(scope ?? '').trim();
  if (value === 'global' || value === '') return ALL_SKILL_READERS.slice();
  if (value === 'qq-group') return ['qq-group'];
  if (value === 'qq-private') return ['qq-private'];
  if (value === 'bili') return ['bili'];
  if (value === 'pet') return ['pet'];
  return ALL_SKILL_READERS.slice();
}

/**
 * 归一读者名单。
 * - 显式数组（含空数组）= v4 数据，原样过滤；
 * - 没有数组但有 legacyScope = 旧数据，按 scope 映射；
 * - 都没有 = 新技巧默认只给主循环/工作（空数组）。
 */
export function normalizeReaders(value, legacyScope) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const id = String(item ?? '').trim();
      if (isSkillReader(id) && !out.includes(id)) out.push(id);
    }
    return out;
  }
  if (legacyScope !== undefined && legacyScope !== null) return legacyScopeToReaders(legacyScope);
  return [];
}

/** 把读者名单压成一个旧 scope 展示值（仅用于渲染/兼容，不参与权限）。 */
export function scopeSummary(readers) {
  const list = Array.isArray(readers) ? readers : [];
  if (!list.length) return 'custom';
  const set = new Set(list);
  if (set.size === ALL_SKILL_READERS.length && ALL_SKILL_READERS.every((id) => set.has(id))) return 'global';
  if (set.size === 1) {
    const only = [...set][0];
    if (only === 'qq-private' || only === 'qq-owner') return 'qq-private';
    return only;
  }
  if (set.size === 2 && set.has('qq-private') && set.has('qq-owner')) return 'qq-private';
  return 'custom';
}

/** 某个入口能读哪些读者项；main/work/global/* 返回 null 表示“全读”。 */
export function readersForChannel(channel) {
  const ch = String(channel ?? '').trim();
  if (!ch || ch === '*' || ch === 'global' || ch === 'main' || ch === 'work') return null;
  if (ch === 'qq-owner') return ['qq-private', 'qq-owner'];
  if (ch === 'qq-private') return ['qq-private'];
  if (ch === 'qq-group') return ['qq-group'];
  // P73：微信读者独立，只认自己的；不复用 QQ 读者。
  if (ch === 'wechat-group') return ['wechat-group'];
  if (ch === 'wechat-private') return ['wechat-private'];
  if (ch === 'bili' || ch === 'paint' || ch === 'pet') return [ch];
  return [];
}

/** 唯一判据：这个入口能不能读这条技巧。 */
export function canReadSkill(entry, channel) {
  if (!entry || typeof entry !== 'object') return false;
  const allowed = readersForChannel(channel);
  if (allowed === null) return true;
  // 旧条目没有 readers 时按 scope 判（迁移前的读路径）。
  const readers = Array.isArray(entry.readers) ? entry.readers : legacyScopeToReaders(entry.scope);
  if (!readers.length) return false;
  if (!allowed.length) return false;
  return readers.some((id) => allowed.includes(id));
}

import { parseSessionKey } from './qq-key.js';
import { parseSessionKey as parseWechatSessionKey } from './wechat/key.js';

/**
 * 会话 key → 读入口。
 * @param {string} key group:123 / private:456 / qq:<uin>:group:123 / bili / pet / subsystem:main / subsystem:work
 * @param {string} [ownerQQ]
 * @returns {string} 已知入口名（qq-group/qq-private/qq-owner/wechat-group/wechat-private/bili/paint/pet/main/work）；
 *   空 key 仍按既有契约视为 main（主循环提示词不带会话 key）；其它无法识别的非空/畸形 key 一律返回 'unknown'，
 *   不再兜底 qq-group（fail-closed：readersForChannel('unknown')=[] → canReadSkill=false，调用方按不可见处理）。
 */
export function channelFromKey(key, ownerQQ = '') {
  const value = String(key ?? '').trim();
  if (!value) return 'main';
  if (value === 'bili') return 'bili';
  if (value === 'paint') return 'paint';
  if (value === 'pet') return 'pet';
  // P73：微信会话键（wechat:<账号>:group|private:<id>）→ 微信读者。
  const wechat = parseWechatSessionKey(value);
  if (wechat?.kind === 'group') return 'wechat-group';
  if (wechat?.kind === 'private') return 'wechat-private';
  // 手机端「她的房间」群聊 key（合法形状与 memory-v2/memory-policy 一致：mobile:group:<roomId>）。
  // 读者名单没有独立 mobile 读者：保持此前经 qq-group 兜底得到的同一有效可见性（只读 QQ 群读者技巧，
  // 不提升到 qq-private/qq-owner）；畸形 mobile key 仍落到 unknown。
  if (/^mobile:group:[A-Za-z0-9_-]{1,64}$/.test(value)) return 'qq-group';
  if (value.startsWith('subsystem:main')) return 'main';
  if (value.startsWith('subsystem:work')) return 'work';
  if (value.startsWith('subsystem:paint')) return 'paint';
  // P59-R11：新旧 QQ 会话键都认（`qq:<uin>:group|private:<id>`）。
  const parsed = parseSessionKey(value);
  if (parsed?.kind === 'group') return 'qq-group';
  if (parsed?.kind === 'private') {
    return ownerQQ && String(ownerQQ) === parsed.id ? 'qq-owner' : 'qq-private';
  }
  // P75-R6 / D5-BP74-06：能走到这里的只有无法识别的 key（合法旧键 group:<数字>/private:<数字> 已被上面的
  // parseSessionKey 识别）。未知/畸形 key 不再放大成 qq-group；返回 'unknown' 让 canReadSkill 按不可见处理。
  return 'unknown';
}
