/**
 * @file src/subsystems/request-character.js
 * @role P58-R11：把「会话令牌」反解成「哪个角色的数据」——多角色运行时的隔离地基
 * @exports RESOLVABLE_SUBSYSTEM_IDS, resolveCharacterByToken, requestCharacterId
 * @depends ./principal.js（默认 verify 读角色目录里的 principals.json）
 *
 * 背景：桥接里所有 `home_*` / 角色之家接口原先都用 `readCurrentCharacter()` 解析
 * 「这是谁的数据」。多角色同时启用后，角色 B 的 `home_*` 会写进角色 A 的目录。
 * 令牌本来就是**按角色目录**发的（`data/characters/<id>/subsystems/principals.json`），
 * 所以逐角色验证就能反解出令牌属于谁，不需要改发令牌机制。
 *
 * 纯逻辑约定：
 * - 不缓存、不写盘；只按调用方给的 `characters` 列表逐个/逐个 principal 验证。
 * - 不传 `verify` 时用 `verifyPrincipalToken`（读 `<dir>/subsystems/principals.json`），
 *   这是本模块唯一的磁盘读取，且只发生在调用方没有注入 `verify` 时（测试可注入假 verify）。
 * - 令牌是凭据：不打印、不写日志、不放进返回值以外的任何地方。
 *
 * @ai 改这个文件前：① 令牌比较必须用 principal.js 的时序安全实现；② 拿不到/伪造令牌
 *     一律返回 null（调用方回落到当前角色，保持单角色行为不变）；③ 不要把角色名/正文塞进
 *     返回值，返回形状固定 `{ id, dir, subsystemId }`。
 */
import { verifyPrincipalToken } from './principal.js';

/** 子系统令牌覆盖 main/wechat/bili/work/paint（与 bridge.js 的控制台前置关卡一致；P73-S5 加 wechat）。 */
export const RESOLVABLE_SUBSYSTEM_IDS = Object.freeze(['main', 'wechat', 'bili', 'work', 'paint']);

/**
 * 由请求令牌反解角色。
 *
 * @param {string} token 请求头 `x-agent-token` 的值
 * @param {object} [options]
 * @param {Array<{id:string, dir?:string, name?:string}>} [options.characters] 角色清单（通常 `listCharacters()`）
 * @param {(dir:string, subsystemId:string, token:string) => boolean} [options.verify]
 *        逐角色/逐子系统的验证函数；测试可注入。默认 `verifyPrincipalToken`。
 * @param {string[]} [options.subsystemIds] 要尝试的子系统 id（默认 main/bili/work/paint）
 * @returns {{id:string, dir:string, subsystemId:string}|null} 命中返回角色；否则 null
 */
export function resolveCharacterByToken(token, {
  characters = [],
  verify = verifyPrincipalToken,
  subsystemIds = RESOLVABLE_SUBSYSTEM_IDS,
} = {}) {
  const bearer = typeof token === 'string' ? token.trim() : '';
  if (!bearer) return null;
  if (typeof verify !== 'function') return null;
  const list = Array.isArray(characters) ? characters : [];
  const ids = Array.isArray(subsystemIds) && subsystemIds.length ? subsystemIds : RESOLVABLE_SUBSYSTEM_IDS;
  for (const character of list) {
    const id = String(character?.id ?? '').trim();
    const dir = String(character?.dir ?? '').trim();
    if (!id || !dir) continue;
    for (const subsystemId of ids) {
      let hit = false;
      try { hit = verify(dir, subsystemId, bearer) === true; } catch { hit = false; }
      if (hit) return { id, dir, subsystemId };
    }
  }
  return null;
}

/**
 * 请求级角色 id：反解命中就用它，否则回落当前角色（单角色/控制台令牌行为不变）。
 * 纯函数：不读盘，输入就是 `resolveCharacterByToken` 的结果与当前角色。
 *
 * @param {{id:string}|null|undefined} resolved `resolveCharacterByToken` 的返回值
 * @param {{id:string}|null|undefined} current `readCurrentCharacter()` 的返回值
 * @returns {string}
 */
export function requestCharacterId(resolved, current) {
  return String(resolved?.id ?? current?.id ?? '');
}
