#!/usr/bin/env node
/**
 * test-bridge-single-spawn.mjs —— P60-R4：连点两次「启动桥接」不再起两个进程。
 *
 * 现象（2026-12-08T14:06:30Z 诊断）：控制台按钮与主循环 supervisor 在几十毫秒内各调一次
 * `lib/bridge.js` 的 start()，两次都先 `await portOpen()` 看到「端口没开」→ 各 spawn 一个
 * node src/bridge.js；`bridge.lock` 是桥接进程自己起来后才写的跨进程闸，来不及。
 *
 * 这里用**假 spawn / 假端口**钉三件事（不真起进程、不碰 data/）：
 *   ① 单飞：三次（以及十次）并发 start 只 spawn 一次，跟随者回 `joined:true`；
 *   ② 互斥：start 与 stop 交错时按调用顺序串行，任何时刻最多一个进程、结束后不留进程；
 *   ③ 边界：已经在跑时 start 回 already、端口 12 秒不通回 ok:false、spawn 抛错后单飞能重试。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createBridgeLauncher, createMutex } from '../plugins/dsh-genzai-sim-agi/lib/services/bridge-launcher.js';

let failures = 0;
const results = [];
async function test(label, fn) {
  try {
    await fn();
    results.push([true, label]);
    console.log(`✅ ${label}`);
  } catch (error) {
    failures += 1;
    results.push([false, label]);
    console.error(`❌ ${label}\n   ${String(error?.message ?? error).split('\n').join('\n   ')}`);
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 假现场：`procs` 就是「进程表」。端口通不通看还有没有活进程（默认），
 * spawn 只记账；kill 只把记账的进程标成结束。`maxLive` 记录并发峰值——这是
 * 「短时间起两个进程」最直接的证据。
 */
function makeField({ open = null, spawnHook = null, platform = 'linux' } = {}) {
  const procs = [];
  const kills = [];
  const logs = [];
  let peak = 0;
  const live = () => procs.filter((row) => !row.ended).length;
  const portOpen = async () => (open === null ? live() > 0 : open);
  const spawnFn = (exe, args) => {
    if (typeof spawnHook === 'function') spawnHook(procs);
    const row = { pid: 1000 + procs.length, exe, args, ended: false };
    procs.push(row);
    peak = Math.max(peak, live());
    return { pid: row.pid, unref() {} };
  };
  const launcher = createBridgeLauncher({
    portOpen,
    spawnFn,
    findNodeExe: () => 'node.exe',
    lockPid: () => {
      const row = procs.find((item) => !item.ended);
      return row ? row.pid : null;
    },
    pidAlive: (pid) => procs.some((item) => item.pid === pid && !item.ended),
    log: (text) => logs.push(String(text)),
    killFn: (pid) => {
      kills.push(pid);
      const row = procs.find((item) => item.pid === pid);
      if (row) row.ended = true;
    },
    sleep: async () => {},
    platform,
    startPollTries: 3,
    stopPollTries: 3,
  });
  return { launcher, procs, kills, logs, live, peak: () => peak };
}

// ── ① 单飞：并发 start 合并成一次 ─────────────────────────────────────────
await test('单飞：三次并发 start 只 spawn 一次，另外两次 joined=true', async () => {
  const f = makeField();
  const results = await Promise.all([f.launcher.start(), f.launcher.start(), f.launcher.start()]);
  assert.equal(f.procs.length, 1, '三次并发只 spawn 一次');
  assert.equal(results.filter((row) => row.joined === true).length, 2, '另外两次 joined=true');
  assert.equal(results[0].joined, undefined, '发起者不是跟随者');
  assert.equal(results[0].ok, true);
  assert.equal(results[0].started, true);
  assert.equal(f.peak(), 1, '任何时刻只有一个进程');
  assert.equal(f.live(), 1);
  assert.equal(f.kills.length, 0);
});

await test('单飞：十次并发 start 仍只 spawn 一次（九个跟随者）', async () => {
  const f = makeField();
  const rows = await Promise.all(Array.from({ length: 10 }, () => f.launcher.start()));
  assert.equal(f.procs.length, 1, '十次并发只 spawn 一次');
  assert.equal(rows.filter((row) => row.joined === true).length, 9);
  assert.ok(rows.every((row) => row.ok === true), '跟随者也回 ok:true');
  assert.equal(f.kills.length, 0);
});

await test('单飞：已经在跑时再 start 回 already，不起第二个进程', async () => {
  const f = makeField();
  await f.launcher.start();
  const again = await f.launcher.start();
  assert.equal(again.ok, true);
  assert.equal(again.already, true);
  assert.equal(again.joined, undefined, '端口已开的 already 不是跟随者');
  assert.equal(f.procs.length, 1);
  assert.equal(f.peak(), 1);
});

// ── ② 互斥：start / stop / restart 同一把锁 ───────────────────────────────
await test('互斥：start 与 stop 交错时串行，结束后不留进程', async () => {
  const f = makeField();
  const [started, stopped] = await Promise.all([f.launcher.start(), f.launcher.stop()]);
  assert.equal(started.ok, true);
  assert.equal(f.procs.length, 1, 'start 只 spawn 一次');
  assert.equal(f.peak(), 1, 'start 与 stop 交错也没出现第二个进程');
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true, 'stop 排在 start 之后，真的停掉了进程（不是 already）');
  assert.equal(stopped.already, undefined);
  assert.equal(f.kills.length, 1);
  assert.equal(f.live(), 0, '交错结束后不留进程');
});

await test('互斥：start 与 restart 交错时峰值仍为 1，最终只有一个进程', async () => {
  const f = makeField();
  const [first, restarted] = await Promise.all([f.launcher.start(), f.launcher.restart()]);
  assert.equal(first.ok, true);
  assert.equal(restarted.restarted, true, 'restart 成功');
  assert.equal(restarted.stop?.stopped, true, 'restart 内部真的停掉了旧进程');
  assert.equal(f.procs.length, 2, '两次明确的起进程请求各一次（start 一次 + restart 一次）');
  assert.equal(f.peak(), 1, '两次起进程从不同时活着');
  assert.equal(f.kills.length, 1);
  assert.equal(f.live(), 1, '最终留一个进程');
});

await test('互斥：两个 stop 并发只结束一次，第二个回 already', async () => {
  const f = makeField();
  await f.launcher.start();
  const [a, b] = await Promise.all([f.launcher.stop(), f.launcher.stop()]);
  assert.equal(a.ok, true);
  assert.equal(a.stopped, true);
  assert.equal(b.ok, true);
  assert.equal(b.already, true, '第二个 stop 看到已经停了');
  assert.equal(f.kills.length, 1);
  assert.equal(f.live(), 0);
});

// ── ③ 边界与失败路径 ─────────────────────────────────────────────────────
await test('边界：启动后端口 12 秒不通 → ok:false + 可读错误，不谎报 started', async () => {
  const f = makeField({ open: false });
  const result = await f.launcher.start();
  assert.equal(result.ok, false);
  assert.match(String(result.error), /12 秒/);
  assert.equal(result.started, undefined);
  assert.equal(f.procs.length, 1, '仍然只 spawn 了一次');
});

await test('失败：spawn 抛错后单飞已释放、队列已清空，下一次 start 能重试', async () => {
  let spawnCalls = 0;
  const f = makeField({
    spawnHook: () => {
      spawnCalls += 1;
      if (spawnCalls === 1) throw new Error('假的 spawn 异常');
    },
  });
  await assert.rejects(() => f.launcher.start(), /假的 spawn 异常/);
  await flush();
  assert.deepEqual(f.launcher.snapshot(), { startInFlight: false, queued: 0 }, '抛错后不许卡住单飞/队列');
  assert.equal(f.procs.length, 0, '抛错的那次没有留下进程');
  const retried = await f.launcher.start();
  assert.equal(retried.ok, true, '重试能起来');
  assert.equal(f.procs.length, 1);
});

await test('边界：start 结束后单飞与队列都归零（不泄漏 Promise）', async () => {
  const f = makeField();
  await Promise.all([f.launcher.start(), f.launcher.start()]);
  await flush();
  assert.deepEqual(f.launcher.snapshot(), { startInFlight: false, queued: 0 });
});

await test('返回结构：四个结果与改之前逐键一致（控制台/手机接口契约）', async () => {
  const f = makeField();
  const started = await f.launcher.start();
  assert.deepEqual(Object.keys(started).sort(), ['message', 'ok', 'started']);
  assert.equal(started.message, '桥接已启动');
  const already = await f.launcher.start();
  assert.deepEqual(Object.keys(already).sort(), ['already', 'message', 'ok']);
  assert.equal(already.message, '桥接已经在跑');
  const stopped = await f.launcher.stop();
  assert.deepEqual(Object.keys(stopped).sort(), ['message', 'ok', 'stopped']);
  assert.equal(stopped.message, '桥接已停止');
  const restarted = await f.launcher.restart();
  for (const key of ['ok', 'started', 'message', 'restarted', 'stop']) {
    assert.ok(key in restarted, `restart 结果缺少 ${key}`);
  }
  assert.equal(restarted.restarted, true);
  assert.equal(restarted.stop.ok, true);
});

// ── ④ 结构：三层职责还在各自的位置 ───────────────────────────────────────
const ROOT = path.resolve('.');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

await test('结构：lib/bridge.js 只做 re-export，spawn/子进程代码已搬走', () => {
  const src = read('plugins/dsh-genzai-sim-agi/lib/bridge.js');
  assert.equal(/node:child_process/.test(src), false, 'lib/bridge.js 不该再 import 子进程模块');
  assert.equal(/spawn\s*\(/.test(src), false, 'lib/bridge.js 不该再直接 spawn');
  for (const name of ['start', 'stop', 'restart']) {
    assert.match(src, new RegExp(`export function ${name}\\(`), `导出名 ${name} 不变`);
    assert.ok(src.includes(`bridgeLauncher.${name}(`), `${name} 走启动器`);
  }
  assert.equal(read('plugins/dsh-genzai-sim-agi/lib/services/bridge-launcher.js').includes('node:child_process'), true);
});

await test('结构：启动器不读写桥接的跨进程锁（第 3 层保持唯一写者）', () => {
  const src = read('plugins/dsh-genzai-sim-agi/lib/services/bridge-launcher.js');
  assert.equal(/QQ_LOCK_FILE|bridge\.lock/.test(src), false, '启动器不碰跨进程锁');
  assert.equal(/writeFileSync|mkdirSync/.test(src), false, '启动器不写盘（监管日志由注入的 log 负责）');
});

await test('互斥原语：同名的两件事严格串行，前一个失败不卡死队列', async () => {
  const withMutex = createMutex();
  const order = [];
  const first = withMutex('bridge', async () => {
    order.push('a-start');
    await new Promise((resolve) => setImmediate(resolve));
    order.push('a-end');
    throw new Error('a 失败');
  });
  const second = withMutex('bridge', async () => {
    order.push('b-start');
    order.push('b-end');
  });
  await assert.rejects(() => first, /a 失败/);
  await second;
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
  await flush();
  assert.equal(withMutex.size(), 0, '队列跑完要清空');
});

console.log(`\n${failures === 0 ? '✅' : '❌'} test-bridge-single-spawn：${results.length - failures}/${results.length} 通过`);
if (failures) process.exit(1);
