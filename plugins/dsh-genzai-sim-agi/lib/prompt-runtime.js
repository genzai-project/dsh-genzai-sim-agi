/**
 * @file lib/prompt-runtime.js
 * @role 插件侧把类型 5 运行时快照写进桥接内存（console token；不落盘）
 * @exports rememberRuntimeSegments
 * @depends ./bridge.js
 * @note 只发本地 HTTP；失败静默（提示词照常工作，home_prompt read 会回 MISSING）。
 * @ai 不要把 text 写日志；key 必须和模型调用 home_prompt 时一致。
 */
import { callBridge } from './bridge.js';

export function rememberRuntimeSegments(key, entries, { timeoutMs = 1200 } = {}) {
  const list = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({ id: String(entry?.id ?? '').trim(), text: String(entry?.text ?? '') }))
    .filter((entry) => entry.id && entry.text.trim());
  if (!key || !list.length) return Promise.resolve({ ok: false, skipped: true });
  return callBridge('/api/socialV2/prompt-runtime', {
    method: 'POST',
    body: { key, segments: list },
    timeoutMs,
  })
    .then((result) => result?.data ?? { ok: false })
    .catch(() => ({ ok: false }));
}
