/**
 * @file src/relay-policy.js
 * @role 主人私聊「传声筒」的纯策略：8 秒铺垫、90 秒截止、状态文案、prompt 变量。
 * @exports RELAY_HOLDING_MS, RELAY_ASK_TIMEOUT_MS, RELAY_UNREACHABLE_TEXT,
 *          relayAskDeadline, relayAskExpired, relayRemainingMs,
 *          relayStateLine, relayPromptVars, isRelayAskCommand
 * @depends 无（纯函数；不读文件/不写状态；路由与提示词共用）
 * @note 这里只放“多久/什么话”；接管状态本身在 src/relay-takeover.js。
 * @ai 改时间/文案前先看 docs/P23-PLAN.md；8s/90s 是主人定的，不要偷偷加硬规则。
 */

import { legacySessionKey } from './qq-key.js';

export const RELAY_HOLDING_MS = 8000;
export const RELAY_ASK_TIMEOUT_MS = 90000;
export const RELAY_UNREACHABLE_TEXT = '联系不上主循环了';

export function relayAskDeadline(createdAt) {
  const at = Date.parse(String(createdAt ?? ''));
  if (!Number.isFinite(at) || at <= 0) return 0;
  return at + RELAY_ASK_TIMEOUT_MS;
}

export function relayAskExpired(createdAt, now = Date.now()) {
  const deadline = relayAskDeadline(createdAt);
  return deadline > 0 && Number(now) >= deadline;
}

export function relayRemainingMs(createdAt, now = Date.now()) {
  const deadline = relayAskDeadline(createdAt);
  if (!deadline) return 0;
  return Math.max(0, deadline - Number(now));
}

/** 注入给 QQ 的状态行：一句，模型能直接判断“现在要不要问主循环”。 */
export function relayStateLine(active) {
  return active
    ? '主循环正在接管：要它拍板/它才知道/跨系统/你拿不准的事，可以问它。'
    : '这段主循环让你自己来：不要主动问；只有主人明确说“问主循环”时再问。';
}

/** provider 变量：给 qq-takeover 段用；字符串值，避免模板渲染出 undefined。 */
export function relayPromptVars(active) {
  return {
    relayActive: active ? 'true' : 'false',
    relayStateLine: relayStateLine(active),
    relayHoldingMs: String(RELAY_HOLDING_MS),
    relayHoldingSec: String(Math.round(RELAY_HOLDING_MS / 1000)),
    relayTimeoutSec: String(Math.round(RELAY_ASK_TIMEOUT_MS / 1000)),
  };
}

/** 只有 QQ 主人私聊的 relay ask 才走 90 秒截止；B站 ask 不受影响。 */
export function isRelayAskCommand(command) {
  if (!command || command.kind !== 'ask' || !command.payload || command.payload.takeover !== true) return false;
  const key = String(command.payload.key ?? '');
  // P59-R11：新键 `qq:<uin>:private:<id>` 也算 QQ。
  const platform = String(command.payload.platform ?? (legacySessionKey(key) ? 'qq' : '')).trim().toLowerCase();
  return platform === 'qq';
}
