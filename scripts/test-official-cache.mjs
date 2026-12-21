// @domain dsh-model
// P36-R4：官方余额缓存——默认不等外网、过期先出旧值、refresh 才同步拉。
import assert from 'node:assert/strict';
import { createOfficialCache } from '../plugins/dsh-genzai-sim-agi/lib/official-cache.js';

let now = 0;
let calls = 0;
const pendingFetch = [];
const cache = createOfficialCache({
  now: () => now,
  ttlMs: 5000,
  fetchBalance: () => new Promise((resolve) => {
    calls += 1;
    pendingFetch.push(() => resolve({ ok: true, configured: true, balances: [{ total: String(calls) }] }));
  }),
});
let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

// 第一次：立即 pending，后台请求已经发出
{
  const r = await cache.decorate({ usage: 1 });
  ok(r.official.pending === true, '第一次立即返回 pending');
  ok(r.usage === 1, '本地账本字段保留');
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(calls === 1, '后台已经发起一次余额请求');
  pendingFetch.shift()();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

// 成功后：5 分钟内直接命中
{
  const r = await cache.decorate({ usage: 2 });
  ok(r.official.ok === true && r.official.pending !== true, '缓存命中不再 pending');
  ok(r.official.balances[0].total === '1', '拿到缓存值');
  ok(calls === 1, 'TTL 内不再请求');
}

// 过期：先返回旧值 + stale，同时后台刷新
{
  now = 6000;
  const r = await cache.decorate({ usage: 3 });
  ok(r.official.stale === true, '过期先返回旧值并标 stale');
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(calls === 2, '触发一次后台刷新');
  pendingFetch.shift()();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const after = await cache.decorate({ usage: 4 });
  ok(after.official.balances[0].total === '2', '刷新后拿到新值');
}

// refresh=1：同步等结果
{
  now = 20_000;
  const p = cache.decorate({ usage: 5 }, { force: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  ok(calls === 3, 'force 会同步发请求');
  pendingFetch.shift()();
  const r = await p;
  ok(r.official.stale === false, 'force 返回的新值不标 stale');
}

// 失败：返回带 code/hint 的对象，不假装成功
{
  const failCache = createOfficialCache({
    now: () => 0,
    ttlMs: 1000,
    fetchBalance: async () => { throw Object.assign(new Error('boom'), { code: 'TOKEN_BALANCE_HTTP' }); },
  });
  const first = await failCache.decorate({ usage: 9 });
  ok(first.official.pending === true, '失败前先 pending');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = await failCache.decorate({ usage: 9 });
  ok(second.official.ok === false && second.official.code === 'TOKEN_BALANCE_HTTP', '失败带稳定 code');
  ok(typeof second.official.hint === 'string' && second.official.hint.length > 0, '失败给下一步 hint');
}

console.log(`✅ test-official-cache：${pass} 项通过`);
