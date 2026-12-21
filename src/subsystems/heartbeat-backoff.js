/**
 * @file src/subsystems/heartbeat-backoff.js
 * @role 主循环心跳「闲置退避」：闲得越久，心跳间隔越长（最长 2 小时）；主人一说话立刻回基准
 * @exports HEARTBEAT_BACKOFF_LEVELS, HEARTBEAT_BACKOFF_MIN_MS, HEARTBEAT_BACKOFF_MAX_MS,
 *          DEFAULT_HEARTBEAT_BACKOFF, normalizeHeartbeatBackoff, heartbeatBackoff
 * @depends ./memory-gate.js（DEFAULT_HEARTBEAT_MS；心跳间隔的唯一下限口径）
 * @note 纯函数：不读盘、不读时间、不发 prompt。调用方传 idleMs（毫秒）。
 *
 * 为什么退避（P63-R9，主人拍板 9A）：
 *   常驻主循环每 5 分钟醒一次，一次心跳就是一次推理请求。她睡着没人说话时，
 *   这些心跳基本只是在「确认没活」，token 白烧；闲越久越没有新信息，
 *   于是把间隔按档拉长，省 token 也不影响「有人找」——主人消息/命令/信箱不走心跳，
 *   它们是 wait 自己返回的事件（见 src/subsystems/energy.js 的主动集合），照常秒醒。
 *
 * 为什么主人事件重置：
 *   主人一说话，上下文里就有新东西，5 分钟节奏重新有意义（她要能接着聊、接着做事）。
 *   所以 `lastOwnerAt` 只在「主人事件」更新（console/request/command/mailbox/
 *   memory-forget/manual/owner-code，见 supervisor 的 OWNER_WAKE_REASONS），
 *   心跳/自省/自选任务/意图这些「她自己醒的」不更新，否则会自己把自己重置回 5 分钟。
 *
 * 为什么最长 2 小时：
 *   再长，主人在的时候她会显得「反应慢半拍」；2 小时也是主人定的上限（9A）。
 *   下限 30 分钟是给「最长间隔」配置项用的——比 30 分钟还短的「退避」没有意义。
 */

import { DEFAULT_HEARTBEAT_MS } from './memory-gate.js';

const MINUTE = 60000;
const HOUR = 60 * MINUTE;

/** 「最长间隔」可配范围：30 分钟 – 2 小时。 */
export const HEARTBEAT_BACKOFF_MIN_MS = 30 * MINUTE;
export const HEARTBEAT_BACKOFF_MAX_MS = 120 * MINUTE;

/**
 * 五档闲置退避（门槛 + 间隔）。idleMs 严格小于门槛就落回上一档。
 * 59 分钟 → 基准；60 分钟起 15 分钟；3 小时起 30 分钟；12 小时起 60 分钟；24 小时起 120 分钟。
 */
export const HEARTBEAT_BACKOFF_LEVELS = Object.freeze([
  Object.freeze({ idleMs: 24 * HOUR, ms: 120 * MINUTE }),
  Object.freeze({ idleMs: 12 * HOUR, ms: 60 * MINUTE }),
  Object.freeze({ idleMs: 3 * HOUR, ms: 30 * MINUTE }),
  Object.freeze({ idleMs: 1 * HOUR, ms: 15 * MINUTE }),
]);

/** 默认：开，最长 2 小时（主人拍板 9A）。 */
export const DEFAULT_HEARTBEAT_BACKOFF = Object.freeze({
  enabled: true,
  maxMs: HEARTBEAT_BACKOFF_MAX_MS,
});

function clampMaxMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_HEARTBEAT_BACKOFF.maxMs;
  return Math.min(HEARTBEAT_BACKOFF_MAX_MS, Math.max(HEARTBEAT_BACKOFF_MIN_MS, Math.round(n)));
}

/**
 * 归一化配置块（`subsystems.main.heartbeatBackoff`）。
 * `enabled` 非布尔回默认 true；`maxMs` 非数字回默认 2 小时，越界夹到 [30 分钟, 2 小时]。
 * 未知键原样保留（和 subsystems/config.js 其它块一致，升级不丢数据）。
 * @param {object} [raw]
 */
export function normalizeHeartbeatBackoff(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    ...src,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_HEARTBEAT_BACKOFF.enabled,
    maxMs: clampMaxMs(src.maxMs),
  };
}

function baseOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_HEARTBEAT_MS;
  return Math.round(n);
}

/**
 * 算这一拍实际用的心跳间隔。
 *
 * 规则（与 P63 计划 9A 一致）：
 *   · `enabled !== true` → 基准（关掉就完全回到旧行为）；
 *   · 闲置 < 1 小时 → 基准；1–3 小时 → 15 分钟；3–12 小时 → 30 分钟；
 *     12–24 小时 → 60 分钟；≥24 小时 → `min(120 分钟, maxMs)`；
 *   · 永远不低于基准（显式把心跳调大的人不被退避「调小」），
 *     也不高于 `max(基准, maxMs)`（基准本身就比上限大时，以上限内的基准为准）；
 *   · `baseMs` 非法（NaN/≤0）→ `DEFAULT_HEARTBEAT_MS`（5 分钟），不返回 NaN。
 *
 * @param {{baseMs?:number, idleMs?:number, maxMs?:number, enabled?:boolean}} [input]
 * @returns {number} 毫秒
 */
export function heartbeatBackoff({ baseMs, idleMs, maxMs, enabled } = {}) {
  const base = baseOf(baseMs);
  const ceiling = Math.max(base, clampMaxMs(maxMs));
  if (enabled !== true) return base;
  const idle = Math.max(0, Number(idleMs) || 0);
  let level = base;
  for (const item of HEARTBEAT_BACKOFF_LEVELS) {
    if (idle >= item.idleMs) {
      level = Math.min(item.ms, ceiling);
      break;
    }
  }
  return Math.min(ceiling, Math.max(base, level));
}
