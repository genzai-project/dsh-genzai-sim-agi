// @domain dsh-model
// P36-R4：状态缓存的 TTL / 并发单飞 / 失效后代数保护。
import assert from 'node:assert/strict';
import { createStatusCache } from '../plugins/dsh-genzai-sim-agi/lib/status-cache.js';

let now = 1000;
const cache = createStatusCache({ now: () => now });
let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

// TTL 命中/过期
{
  let calls = 0;
  const first = await cache.get('a', 2000, async () => ({ n: ++calls }));
  now += 1000;
  const second = await cache.get('a', 2000, async () => ({ n: ++calls }));
  ok(first.n === 1 && second.n === 1 && calls === 1, 'TTL 内不重复生产');
  now += 1500;
  const third = await cache.get('a', 2000, async () => ({ n: ++calls }));
  ok(third.n === 2 && calls === 2, 'TTL 过期后重建');
}

// 并发单飞
{
  let calls = 0;
  const slow = () => new Promise((resolve) => setTimeout(() => resolve(++calls), 5));
  const [x, y, z] = await Promise.all([
    cache.get('b', 5000, slow),
    cache.get('b', 5000, slow),
    cache.get('b', 5000, slow),
  ]);
  ok(x === 1 && y === 1 && z === 1 && calls === 1, '同 key 并发只跑一次 producer');
}

// 失效：旧值没了，且失效前启动的旧结果不能写回
{
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const pending = cache.get('c', 5000, async () => { calls += 1; await gate; return 'old'; });
  cache.invalidate('c');
  const next = cache.get('c', 5000, async () => { calls += 1; return 'new'; });
  release();
  const oldValue = await pending;
  const nextValue = await next;
  ok(oldValue === 'old', '进行中的旧请求自身仍能返回');
  ok(nextValue === 'new', '失效后的新请求拿到新值');
  const hit = await cache.get('c', 5000, async () => 'should-not-run');
  ok(hit === 'new', '旧结果没有覆盖失效后的缓存');
}

// force 绕过
{
  let calls = 0;
  await cache.get('d', 10_000, async () => ++calls);
  const forced = await cache.get('d', 10_000, async () => ++calls, { force: true });
  ok(forced === 2 && calls === 2, 'force 强制重建');
}

// clear
{
  await cache.get('e', 10_000, async () => 'v');
  cache.clear();
  const after = await cache.get('e', 10_000, async () => 'v2');
  ok(after === 'v2', 'clear 后重新生产');
}

console.log(`✅ test-status-cache：${pass} 项通过`);
