/**
 * @file src/subsystems/main-wake-queue.js
 * @role P74-R8 主循环耐久唤醒队列（纯逻辑）：睡眠期间/内存 wakeGate 可能过期的唤醒条目持久化到
 *       state.mainWakeQueue；醒来后按入队顺序取批重放一次（不丢不重）。
 * @exports MAIN_WAKE_QUEUE_LIMIT, normalizeMainWakeQueue, enqueueMainWake, takeMainWakeBatch
 * @depends 仅标准库
 * @note 只做形状/去重/上限/取批；持久化由调用方走 patchSubsystemState。
 */
export const MAIN_WAKE_QUEUE_LIMIT = 50;
const DEDUPE_WINDOW_MS = 60_000;

function text(value, max = 300) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
function ms(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function normalizeMainWakeQueue(raw, { now = 0, limit = MAIN_WAKE_QUEUE_LIMIT } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = (Array.isArray(src.items) ? src.items : []).map((item, index) => {
    if (!item || typeof item !== 'object') return null;
    const reason = text(item.reason, 40) || 'resume';
    const detail = text(item.detail, 300);
    const at = ms(item.at) || ms(now);
    return {
      id: text(item.id, 80) || `wq-${at.toString(36)}-${index + 1}`,
      reason, detail, at,
      source: text(item.source, 24) || 'wakeMain',
      count: Math.max(1, Math.round(Number(item.count) || 1)),
    };
  }).filter(Boolean).slice(-Math.max(1, limit));
  // P75-R6 / D5-BP74-08：dropped 是持久化的累计丢弃计数（入队超上限被挤掉的最旧条目数），normalize/取批都必须原样保留。
  return { version: 1, items, updatedAt: ms(src.updatedAt) || ms(now), dropped: ms(src.dropped) };
}

/**
 * 入队（同 reason+detail 在 60s 内合并且 count+1；超上限丢最旧）。
 * 返回的 dropped 是本次新丢弃的条数；累计丢弃数写在 queue.dropped（随 state.mainWakeQueue 落盘，normalize 保留）。
 * 队列条目本身仍只保留最近 MAIN_WAKE_QUEUE_LIMIT 条未完成/待重放唤醒，不改变“不丢未完成条目”的取批/重放语义。
 */
export function enqueueMainWake(raw, { reason = 'resume', detail = '', at = 0, source = 'wakeMain' } = {}) {
  const t = ms(at) || Date.now();
  const queue = normalizeMainWakeQueue(raw, { now: t });
  const r = text(reason, 40) || 'resume';
  const d = text(detail, 300);
  const hit = queue.items.find((item) => item.reason === r && item.detail === d && t - item.at <= DEDUPE_WINDOW_MS);
  let merged = false;
  if (hit) {
    hit.count += 1;
    hit.at = t;
    merged = true;
  } else {
    queue.items.push({ id: `wq-${t.toString(36)}-${queue.items.length + 1}`, reason: r, detail: d, at: t, source: text(source, 24) || 'wakeMain', count: 1 });
  }
  let dropped = 0;
  while (queue.items.length > MAIN_WAKE_QUEUE_LIMIT) { queue.items.shift(); dropped += 1; }
  if (dropped > 0) queue.dropped += dropped;
  queue.updatedAt = t;
  return { queue, merged, dropped };
}

/** 取一批最旧条目重放；返回 {batch, queue}（queue 已移除该批）。 */
export function takeMainWakeBatch(raw, { limit = 5, now = 0 } = {}) {
  const queue = normalizeMainWakeQueue(raw, { now });
  const n = Math.max(1, Math.min(MAIN_WAKE_QUEUE_LIMIT, Math.round(Number(limit) || 5)));
  const batch = queue.items.slice(0, n);
  queue.items = queue.items.slice(batch.length);
  return { batch, queue };
}
