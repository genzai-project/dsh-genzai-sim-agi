/**
 * @file src/subsystems/memory-gate.js
 * @role 记忆更新→是否立即叫醒主循环；其余交给心跳合并
 * @exports HEARTBEAT_OPTIONS, normalizeHeartbeatMs, shouldWakeMainForMemory
 * @depends (仅标准库)
 * @note 这是确定性门控，不调用模型。本地 R1 分类器以后可替换同一函数。
 *       原则：请求/命令/手动叫醒永远立即；长时/关键/评论/非 QQ 记忆立即；
 *       QQ 普通短时聊天累计到下一次心跳，避免每条消息都烧主循环 token。
 */

export const HEARTBEAT_MIN_MS = 60000;
export const HEARTBEAT_MAX_MS = 1800000;
export const DEFAULT_HEARTBEAT_MS = 300000;
/** 常用档位（不是枚举）：60 秒～30 分钟都可选。 */
export const HEARTBEAT_OPTIONS = Object.freeze([60000, 120000, 300000, 600000, 900000, 1800000]);

function normalizedOrFallback(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  if (n < HEARTBEAT_MIN_MS || n > HEARTBEAT_MAX_MS) return null;
  return Math.round(n / 1000) * 1000;
}

/** 归一化心跳间隔：60 秒～1800 秒内接受（按 1 秒取整），越界/非法回落 fallback 或 5 分钟。 */
export function normalizeHeartbeatMs(value, fallback = DEFAULT_HEARTBEAT_MS) {
  return normalizedOrFallback(value) ?? normalizedOrFallback(fallback) ?? DEFAULT_HEARTBEAT_MS;
}

/**
 * @param {{revision:number,lastRevision:number,lastKind?:string,lastSource?:string,heartbeatDue?:boolean}} input
 * @returns {{wake:boolean,reason:string}}
 */
export function shouldWakeMainForMemory({
  revision = 0,
  lastRevision = 0,
  lastKind = '',
  lastSource = '',
  heartbeatDue = false,
} = {}) {
  const rev = Number(revision) || 0;
  const seen = Number(lastRevision) || 0;
  if (rev <= seen) return { wake: false, reason: 'no-change' };
  if (heartbeatDue) return { wake: true, reason: 'heartbeat' };
  const kind = String(lastKind ?? '').trim();
  // 长时/关键/评论/归档等低频记忆：立即叫醒，主循环应知道。
  if (kind && kind !== 'short') return { wake: true, reason: 'long-memory' };
  // 工作/B站/主循环自己的记忆写入：立即叫醒；QQ 的普通短时聊天先累计。
  const source = String(lastSource ?? '').trim();
  if (source && source !== 'qq') return { wake: true, reason: 'subsystem-memory' };
  return { wake: false, reason: 'qq-short-chat' };
}
