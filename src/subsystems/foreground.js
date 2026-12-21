/**
 * @file src/subsystems/foreground.js
 * @role P58-R13：前台角色解析的**兼容入口**；P60-R8 起真正的解析只有 `src/subsystems/identity.js` 一处
 * @exports readFleetForeground, resolveForegroundCharacter
 * @depends ./identity.js
 * @note 保留这两个旧导出只为既有测试/旧调用点；新代码请用 `identity.js` 的
 *       `readIdentityCharacter()`（多校验 enabled、带镜像回退）。行为与 P58 逐字相同：
 *       坏的/缺失的 fleet → 回退当前角色；单角色或升级前零差异。
 *       `resolveForegroundCharacter` 不校验 `enabled`（它的入参没有 fleet.characters），
 *       这是 P58 测试钉住的旧语义，别在这里加新规则。
 */
import { readFleetForeground as readForeground, resolveIdentity } from './identity.js';

/** 读 `<stateDir>/fleet.json` 的 foregroundId；读不到返回空串。 */
export function readFleetForeground(file) {
  return readForeground(file);
}

/**
 * 前台角色 = 名册 foregroundId 指向的角色；不满足条件就回退当前角色。
 * @param {{current?:object|null, foregroundId?:string, characters?:object[], characterPaths?:Function}} input
 * @returns {object|null}
 */
export function resolveForegroundCharacter({ current = null, foregroundId = '', characters = [], characterPaths = null } = {}) {
  return resolveIdentity({ current, fleet: { foregroundId }, characters, characterPaths });
}
