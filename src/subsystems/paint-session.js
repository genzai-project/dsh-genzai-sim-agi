/**
 * @file src/subsystems/paint-session.js
 * @role P59-R14：画画会话的纯规则（每角色一份会话 id；队列跨角色共用但禁用角色不建会话）
 * @exports PAINT_SESSION_GENERATION, PAINT_RETIRED_GENERATIONS, paintSessionId, paintOwnerAllowed
 * @depends 无（纯函数；宿主/测试共用）
 * @note 会话 id = `genzai-paint-<角色 id>-g3[-h<epoch>]`，每个角色各自独立上下文；
 *       执行队列仍是一份串行队列。`paintOwnerAllowed` 只回答「这个角色允许建/跑画画会话吗」：
 *       没有名册（单角色/旧部署）时放行（P58 行为不变）；名册里有这个角色就只认 enabled。
 * @ai 改这里前：① 不要再按「当前角色」建画画会话；② 禁用角色不能因为队列里还有旧单就新建会话；
 *     ③ g2 旧代际列表只用于归档，不复活。
 */

export const PAINT_SESSION_GENERATION = 'g3';
export const PAINT_RETIRED_GENERATIONS = Object.freeze(['g2']);

/**
 * 画画会话 id：角色 id + 代际 + 可选交接 epoch。
 * @param {string} characterId
 * @param {string} [epoch]
 */
export function paintSessionId(characterId, epoch = '') {
  const generation = PAINT_SESSION_GENERATION;
  const base = `genzai-paint-${String(characterId ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40)}-${generation}`;
  return epoch ? `${base}-h${String(epoch).replace(/[^A-Za-z0-9]/g, '').slice(0, 16)}` : base;
}

/**
 * 这个角色允许建/跑画画会话吗？
 * @param {{characterId?:string, fleet?:object|null}} input `fleet` 是名册快照 `{characters:[{id,enabled}]}`
 * @returns {boolean}
 */
export function paintOwnerAllowed({ characterId = '', fleet = null } = {}) {
  const id = String(characterId ?? '').trim();
  if (!id) return false;
  const rows = Array.isArray(fleet?.characters) ? fleet.characters : [];
  // 没有名册（单角色/旧测试）：行为与 P58 一致，放行。
  if (!rows.length) return true;
  return rows.some((item) => String(item?.id ?? '') === id && item?.enabled === true);
}
