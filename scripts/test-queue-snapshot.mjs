// C2：队列/延迟只读快照的纯逻辑回归。
import assert from 'node:assert/strict';
import { buildQueueSnapshot } from '../src/bridge/queue-snapshot.js';

const NOW = 100_000;
const empty = buildQueueSnapshot({ now: NOW });
assert.deepEqual(empty.prompt, []);
assert.deepEqual(empty.retry, []);
assert.equal(empty.pendingWakeKeys, 0);
assert.deepEqual(empty.outbox, { count: 0, flushing: false });
assert.equal(empty.generatedAt, NOW);

const promptQueues = new Map([
  ['private:1', { running: true, queue: [{ enqueuedAt: NOW - 8_000 }, { enqueuedAt: NOW - 2_000 }] }],
  ['group:2', { running: false, queue: [{ enqueuedAt: NOW - 12_000 }] }],
  ['group:3', { running: true, queue: [] }],
  ['group:4', { running: false, queue: [] }],
]);
const retryQueues = new Map([
  ['private:1', [{ enqueuedAt: NOW - 20_000 }]],
  ['group:2', []],
]);
const pendingWakeKeys = new Set(['private:1', 'group:2']);
const outbox = { stats: () => ({ count: 3, flushing: true }) };

const snap = buildQueueSnapshot({ promptQueues, retryQueues, pendingWakeKeys, outbox, now: NOW });
assert.equal(snap.prompt.length, 3, '空且不在跑的队列不出现在快照里');
const byKey = Object.fromEntries(snap.prompt.map((row) => [row.key, row]));
assert.equal(byKey['private:1'].depth, 2);
assert.equal(byKey['private:1'].oldestAgeMs, 8_000);
assert.equal(byKey['private:1'].running, true);
assert.equal(byKey['group:2'].oldestAgeMs, 12_000);
assert.equal(byKey['group:3'].depth, 0);
assert.equal(byKey['group:3'].running, true);
assert.equal(snap.prompt[0].key, 'group:2', '最老等待排在最前');
assert.equal(snap.retry.length, 1);
assert.equal(snap.retry[0].oldestAgeMs, 20_000);
assert.equal(snap.pendingWakeKeys, 2);
assert.deepEqual(snap.outbox, { count: 3, flushing: true });

const noTimestamps = buildQueueSnapshot({ promptQueues: new Map([['k', { running: false, queue: [{}, {}] }]]), now: NOW });
assert.equal(noTimestamps.prompt[0].oldestAgeMs, 0, '旧队列项没有 enqueuedAt 时不能算成巨大年龄');

console.log('✅ queue-snapshot：空/积压/最老/retry/outbox/pending 通过');
