// 记忆清晰度保底：角色没醒的日子不衰减，醒几天才扣几天。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decayEntry, normalizeWakeDays, awakeDaysSince, localDayKey,
} from '../src/memory-clarity.js';
import {
  markCharacterAwake, getMemoryClarity, setMemoryClarity, readClarityStore,
} from '../src/memory-write-service.js';

const day = 24 * 3600_000;
const t0 = new Date(2026, 10, 1, 9, 0, 0).getTime(); // 2026-11-01 09:00 本地
const dayKey = (n) => localDayKey(t0 + n * day);
const base = { value: 10, decayedAt: new Date(t0).toISOString(), lastReadDay: '' };
let pass = 0;
const ok = (cond, label) => { assert.ok(cond, label); pass += 1; };

// 纯函数：没醒的日子不扣
{
  const noWake = decayEntry(base, { now: t0 + 5 * day, periodDays: 1, wakeDays: [], useWakeDays: true });
  ok(noWake.value === 10 && noWake.decayedAt === base.decayedAt, '整段没醒：清晰度和衰减基准都不动');

  const oneWake = decayEntry(base, { now: t0 + 5 * day, periodDays: 1, wakeDays: [dayKey(3)], useWakeDays: true });
  ok(oneWake.value === 9, '只醒了 1 天：只扣 1 档');
  ok(oneWake.decayedAt === new Date(new Date(2026, 10, 4, 0, 0, 0).getTime()).toISOString(), '衰减基准推进到醒过的那天');

  const threeWakes = decayEntry(base, {
    now: t0 + 9 * day, periodDays: 1,
    wakeDays: [dayKey(1), dayKey(3), dayKey(8)], useWakeDays: true,
  });
  ok(threeWakes.value === 7, '醒 3 天：扣 3 档，不按日历 9 天扣');

  const longThree = decayEntry(base, {
    now: t0 + 30 * day, periodDays: 7,
    wakeDays: [dayKey(1), dayKey(2), dayKey(3)], useWakeDays: true,
  });
  ok(longThree.value === 10, '长时 7 天周期：只醒 3 天不扣');
  const longSeven = decayEntry(base, {
    now: t0 + 30 * day, periodDays: 7,
    wakeDays: [1, 2, 3, 4, 5, 6, 7].map(dayKey), useWakeDays: true,
  });
  ok(longSeven.value === 9, '长时醒满 7 天：扣 1 档');

  ok(normalizeWakeDays(['2026-11-03', 'bad', '2026-11-01', '2026-11-03']).join(',') === '2026-11-01,2026-11-03', 'wakeDays 去重/排序/过滤');
  ok(awakeDaysSince(base.decayedAt, t0 + 5 * day, [dayKey(0), dayKey(4), dayKey(5)]).join(',') === `${dayKey(4)},${dayKey(5)}`, '只数基准日之后、今天之前');
}

// 服务层：写入 wakeDays → getMemoryClarity 按醒过的天数衰减
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-clarity-wake-'));
  try {
    const first = markCharacterAwake(dir, { now: t0 });
    ok(first.ok === true && first.added === true, '第一次唤醒写 wakeDays');
    const again = markCharacterAwake(dir, { now: t0 + 2000 });
    ok(again.added === false, '同一天不重复写');
    const store = readClarityStore(dir, { now: t0 });
    ok(store.wakeDays.length === 1 && store.wakeDays[0] === dayKey(0), 'wakeDays 落盘');

    const set = setMemoryClarity(dir, { layer: 'short', id: 'st-a', value: 10, now: t0 });
    ok(set.ok === true, '写一条短时清晰度');
    // 5 天没醒：清晰度保持
    const idle = getMemoryClarity(dir, { layer: 'short', id: 'st-a', since: t0, now: t0 + 5 * day });
    ok(idle === 10, '5 天没醒：清晰度还是 10');
    // 第 5 天醒来：只扣 1 档
    markCharacterAwake(dir, { now: t0 + 5 * day });
    const woke = getMemoryClarity(dir, { layer: 'short', id: 'st-a', since: t0, now: t0 + 5 * day });
    ok(woke === 9, '当天醒来才扣 1 档，不补扣没醒的 4 天');
    // 再读一次同一条：当天读 +1，回到 10
    const read = await import('../src/memory-write-service.js').then((m) => m.markMemoryRead(dir, {
      layer: 'short', id: 'st-a', since: t0, now: t0 + 5 * day,
    }));
    ok(read.ok === true && read.value === 10, '当天读 +1 回到 10');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`✅ test-memory-clarity-wake：${pass} 项通过`);
