/**
 * @file src/paint-owner-backfill.js
 * @role P59-R14：旧画画作品「按角色名唯一匹配」回填 characterId 的纯逻辑
 * @exports characterNameIndex, planPaintOwnerBackfill, PAINT_OWNER_BACKFILL_VERSION
 * @depends 无（纯函数；脚本与测试共用）
 * @note 规则（计划 R14）：
 *       - 已有 characterId → 不动；
 *       - 角色名在名册里**唯一**匹配 → 填 characterId；
 *       - 匹配不到 / 重名 → 留空并标 `ownerUnassigned:true`（不猜、不硬塞给当前角色）；
 *       - 幂等：同一份数据第二次跑不产生变化。
 *       本模块不读盘、不写盘；dry-run/备份/落盘在 scripts/backfill-paint-owner.mjs。
 * @ai 改这里前：① 不要用「当前角色」兜底；② 不要覆盖已有 characterId；
 *     ③ 名称比较用 trim 后的全等（不做模糊/前缀匹配）。
 */

export const PAINT_OWNER_BACKFILL_VERSION = 1;

/**
 * 角色名 → 角色 id 列表（只收非空名字；重名保留多个，交给调用方判歧义）。
 * @param {Array<{id?:string,name?:string}>} characters
 * @returns {Map<string,string[]>}
 */
export function characterNameIndex(characters = []) {
  const map = new Map();
  for (const raw of Array.isArray(characters) ? characters : []) {
    const id = String(raw?.id ?? '').trim().slice(0, 80);
    const name = String(raw?.name ?? '').trim().slice(0, 80);
    if (!id || !name) continue;
    const list = map.get(name) || [];
    if (!list.includes(id)) list.push(id);
    map.set(name, list);
  }
  return map;
}

/**
 * 计算回填计划（不改入参）。
 * @param {{items?:object[], characters?:object[]}} input
 * @returns {{version:number, items:object[], changes:object[],
 *            stats:{total:number, assigned:number, unassigned:number, unchanged:number, ambiguous:number}}}
 */
export function planPaintOwnerBackfill({ items = [], characters = [] } = {}) {
  const index = characterNameIndex(characters);
  const changes = [];
  let assigned = 0;
  let unassigned = 0;
  let unchanged = 0;
  let ambiguous = 0;
  const next = (Array.isArray(items) ? items : []).map((raw) => {
    const item = raw && typeof raw === 'object' ? raw : {};
    const existing = String(item.characterId ?? '').trim();
    if (existing) {
      unchanged += 1;
      return item;
    }
    const name = String(item.characterName || item.character || '').trim();
    const hits = name ? (index.get(name) || []) : [];
    if (hits.length === 1) {
      assigned += 1;
      changes.push({
        id: String(item.id ?? ''),
        path: String(item.path ?? ''),
        name,
        characterId: hits[0],
        ownerUnassigned: false,
        reason: 'unique-name',
      });
      return { ...item, characterId: hits[0], ownerUnassigned: false };
    }
    if (hits.length > 1) ambiguous += 1;
    // 已经标过未归属时保持原样（幂等）；否则补一个标记。
    if (item.ownerUnassigned === true) {
      unchanged += 1;
      return item;
    }
    unassigned += 1;
    changes.push({
      id: String(item.id ?? ''),
      path: String(item.path ?? ''),
      name,
      characterId: '',
      ownerUnassigned: true,
      reason: hits.length > 1 ? 'ambiguous-name' : 'name-not-found',
    });
    return { ...item, ownerUnassigned: true };
  });
  return {
    version: PAINT_OWNER_BACKFILL_VERSION,
    items: next,
    changes,
    stats: { total: next.length, assigned, unassigned, unchanged, ambiguous },
  };
}
