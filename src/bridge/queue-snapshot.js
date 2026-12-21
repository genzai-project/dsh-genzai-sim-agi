/**
 * @file src/bridge/queue-snapshot.js
 * @role 队列/延迟只读快照：给 /api/status 和诊断页看「有没有积压、最老等多久」。
 * @exports buildQueueSnapshot
 * @note 纯函数；不读写状态、不改队列。promptQueues 的 item 可带 enqueuedAt。
 */
export function buildQueueSnapshot({
  promptQueues = new Map(),
  retryQueues = new Map(),
  pendingWakeKeys = new Set(),
  outbox = null,
  now = Date.now(),
} = {}) {
  function summarize(entries) {
    const rows = [];
    for (const [key, entry] of entries ?? []) {
      const queue = Array.isArray(entry) ? entry : (Array.isArray(entry?.queue) ? entry.queue : []);
      let oldest = 0;
      for (const item of queue) {
        const at = Number(item?.enqueuedAt) || 0;
        if (at > 0 && (oldest === 0 || at < oldest)) oldest = at;
      }
      const depth = queue.length;
      const running = Array.isArray(entry) ? false : entry?.running === true;
      if (depth === 0 && !running) continue;
      rows.push({
        key: String(key),
        depth,
        running,
        oldestAgeMs: oldest > 0 ? Math.max(0, Number(now) - oldest) : 0,
      });
    }
    return rows.sort((a, b) => (b.oldestAgeMs - a.oldestAgeMs) || (b.depth - a.depth) || a.key.localeCompare(b.key));
  }

  const stats = typeof outbox?.stats === 'function' ? outbox.stats() : null;
  return {
    prompt: summarize(promptQueues),
    retry: summarize(retryQueues),
    pendingWakeKeys: typeof pendingWakeKeys?.size === 'number' ? pendingWakeKeys.size : 0,
    outbox: {
      count: Number(stats?.count) || 0,
      flushing: stats?.flushing === true,
    },
    generatedAt: Number(now) || Date.now(),
  };
}
