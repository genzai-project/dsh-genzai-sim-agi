/**
 * @file src/bridge/malformed-retry.js
 * @role 工具调用参数 JSON 坏了（MALFORMED_RESPONSE）时的重试判定与提示词（纯逻辑）。
 * @exports MALFORMED_RETRY_MAX, MALFORMED_RETRY_WINDOW_MS, isMalformedToolCallError,
 *          normalizeMalformedRetry, canRetryMalformed, noteMalformedRetry, buildMalformedRetryPrompt
 * @depends 无
 * @note 只用于 QQ 主人私聊：模型把 messages 写成裸中文，MCP 解析失败，整轮 error；
 *       桥接不把坏回合变成“agent 处理出错”发出去，而是叫它按正确 JSON 重发一次。
 */

export const MALFORMED_RETRY_MAX = 2;
export const MALFORMED_RETRY_WINDOW_MS = 10 * 60 * 1000;

export function isMalformedToolCallError(error) {
  const code = String(error?.code ?? '').trim();
  const message = String(error?.message ?? '');
  if (code === 'MALFORMED_RESPONSE') return true;
  return /is not valid JSON|Unexpected token|tool input is invalid JSON/i.test(message);
}

/** 窗口过期就归零；返回 {count, at}。 */
export function normalizeMalformedRetry(record, now = Date.now()) {
  const at = Number(record?.at) || 0;
  const count = Math.max(0, Math.round(Number(record?.count) || 0));
  if (!at || Number(now) - at > MALFORMED_RETRY_WINDOW_MS) return { count: 0, at: Number(now) || Date.now() };
  return { count, at };
}

export function canRetryMalformed(record, now = Date.now()) {
  return normalizeMalformedRetry(record, now).count < MALFORMED_RETRY_MAX;
}

export function noteMalformedRetry(record, now = Date.now()) {
  const state = normalizeMalformedRetry(record, now);
  return { count: state.count + 1, at: state.at };
}

export function buildMalformedRetryPrompt(key) {
  const safeKey = String(key || 'private:…');
  return '【发送失败重试】\n'
    + '你刚才调用 qq_send_message 时，参数不是合法 JSON：messages 里的中文没有加引号，'
    + '所以那句话没有发到 QQ，只在本地窗口里显示，主人看不到。\n'
    + '请重新发一次：messages 必须是带引号的字符串，或字符串数组。正确例子：\n'
    + `{"key":"${safeKey}","messages":["你想说的话"]}\n`
    + '发完后调用 qq_wait_for_messages(purpose="reply") 或 qq_set_wake_config。\n'
    + '不要只输出正文——纯文本不会自动发到 QQ。';
}
