/**
 * @file src/bridge/session-policies.js
 * @role 会话权限对账：DSH preset 清单就绪后，退役策略已变化的旧会话。
 * @exports reconcileSessionPolicies
 * @note 空 dshPresetIds 时**绝不退役**：启动瞬间/一次瞬时失败时 preset 清单可能为空，
 *       算出的策略会与已存策略不等；如果这时退役，会把所有 QQ 会话集体停掉、上下文全丢。
 *       一次网络抖动换来全体失忆，代价完全不成比例。清单为空时宁可不判定，等下一轮。
 */
export function reconcileSessionPolicies({
  dshPresetIds = [],
  sessions = {},
  isCurrentSession,
  retireSession,
} = {}) {
  if (typeof isCurrentSession !== 'function' || typeof retireSession !== 'function') {
    throw new Error('reconcileSessionPolicies: isCurrentSession/retireSession 必须是函数');
  }
  if (!Array.isArray(dshPresetIds) || dshPresetIds.length === 0) {
    return { skipped: true, retired: [] };
  }
  const retired = [];
  for (const [key, sessionId] of Object.entries(sessions ?? {})) {
    if (isCurrentSession(key, sessionId)) continue;
    retireSession(key);
    retired.push(key);
  }
  return { skipped: false, retired };
}
