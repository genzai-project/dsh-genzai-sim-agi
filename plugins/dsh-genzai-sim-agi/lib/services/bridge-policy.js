/**
 * @file lib/services/bridge-policy.js
 * @role 残留桥接要不要自动修复：只有“随 DSH 启动”开着，或有子系统要它时才修
 * @exports shouldRepairStaleBridge
 * @depends 无（纯函数）
 * @note P36：以前只要发现桥接连着旧 DSH 就重启（不看开关），用户会看到“没点启动却在跑”。
 * @ai 改这里前：① 没需求时绝不复活；② 有子系统开着必须修（工具通道不能断）；
 *     ③ 返回原因字符串，便于 UI/日志说清为什么。
 */

/**
 * @param {{autoStart?: boolean, anySubsystemOn?: boolean}} input
 * @returns {{repair: boolean, reason: 'auto-start'|'subsystem'|'no-demand'}}
 */
export function shouldRepairStaleBridge({ autoStart = false, anySubsystemOn = false } = {}) {
  if (autoStart === true) return { repair: true, reason: 'auto-start' };
  if (anySubsystemOn === true) return { repair: true, reason: 'subsystem' };
  return { repair: false, reason: 'no-demand' };
}
