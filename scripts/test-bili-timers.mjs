#!/usr/bin/env node
// @domain bili
// @fast
/**
 * test-bili-timers.mjs —— P75-R6 / D5-BE-L7：B站动态/分享调度器的一次性启动定时器纳入 stop()。
 * 假时钟 + 临时状态目录 + 注入的 fetch/发送/记忆桩：不联网、不碰真实 data/。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBiliDynamicsSync } from '../src/bili-dynamics.js';
import { createBiliShareScheduler } from '../src/bili-share-scheduler.js';

function installFakeClock(startMs) {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    Date: globalThis.Date,
  };
  let now = startMs;
  let seq = 0;
  const timers = new Map();
  const scheduled = [];
  class FakeDate extends real.Date {
    constructor(...args) { if (args.length === 0) super(now); else super(...args); }
    static now() { return now; }
  }
  function makeHandle(kind, fn, ms) {
    const delay = Math.max(0, Number(ms) || 0);
    const h = {
      id: ++seq, kind, fn, ms: delay, at: now + delay, cleared: false, unrefed: false,
      unref() { this.unrefed = true; return this; },
      ref() { this.unrefed = false; return this; },
    };
    timers.set(h.id, h);
    scheduled.push(h);
    return h;
  }
  globalThis.setTimeout = (fn, ms) => makeHandle('timeout', fn, ms);
  globalThis.setInterval = (fn, ms) => makeHandle('interval', fn, ms);
  globalThis.clearTimeout = (h) => { if (h && typeof h === 'object') h.cleared = true; };
  globalThis.clearInterval = (h) => { if (h && typeof h === 'object') h.cleared = true; };
  globalThis.Date = FakeDate;
  return {
    scheduled,
    pendingCount: () => scheduled.filter((h) => !h.cleared && timers.has(h.id)).length,
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const h of timers.values()) {
          if (h.cleared || h.at > target) continue;
          if (!next || h.at < next.at || (h.at === next.at && h.id < next.id)) next = h;
        }
        if (!next) break;
        now = next.at;
        if (next.kind === 'interval') next.at = now + next.ms;
        else timers.delete(next.id);
        next.fn();
        await new Promise((resolve) => real.setTimeout(resolve, 0));
      }
      now = target;
    },
    flush: () => new Promise((resolve) => real.setTimeout(resolve, 0)),
    restore() {
      globalThis.setTimeout = real.setTimeout;
      globalThis.clearTimeout = real.clearTimeout;
      globalThis.setInterval = real.setInterval;
      globalThis.clearInterval = real.clearInterval;
      globalThis.Date = real.Date;
    },
  };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'genzai-r6-bili-timers-'));

// ── 1) B站动态：启动 8s 一次性探测 + 周期轮询；stop() 清两个句柄且保持 unref ──────────
{
  const clock = installFakeClock(new Date(2026, 11, 19, 10, 0, 0).getTime());
  try {
    const stateDir = path.join(tmpRoot, 'dynamics');
    let fetchCalls = 0;
    const sent = [];
    const logs = [];
    const sync = createBiliDynamicsSync({
      stateDir,
      log: (...args) => logs.push(args.join(' ')),
      sendToQQ: async (key, text) => { sent.push([key, text]); },
      groups: ['123'],
      isReady: () => true,
      fetchMyDynamics: async () => { fetchCalls += 1; return { ok: true, items: [] }; },
    });
    sync.start();
    const firstTimeout = clock.scheduled[0];
    assert.equal(firstTimeout?.kind, 'timeout', '启动排了一次性探测');
    assert.equal(firstTimeout.ms, 8_000, '一次性探测延迟 8s');
    assert.equal(firstTimeout.unrefed, true, '一次性探测 unref（不阻止进程退出）');
    const firstInterval = clock.scheduled.find((h) => h.kind === 'interval');
    assert.equal(firstInterval?.unrefed, true, '周期轮询 unref');
    assert.equal(firstInterval.ms, 180_000, '默认周期 180s');

    sync.stop();
    assert.equal(firstTimeout.cleared, true, 'stop() 清除启动探测句柄');
    assert.equal(firstInterval.cleared, true, 'stop() 清除周期句柄');
    await clock.advance(9_000);
    assert.equal(fetchCalls, 0, '启动后立即 stop：8s 后不拉取、不发送');
    assert.equal(sent.length, 0, '启动后立即 stop：不向群发送');

    // 已排队/已触发的回调在 started=false 时也直接返回（竞态护栏）
    sync.start();
    const queuedProbe = clock.scheduled.at(-2);
    assert.equal(queuedProbe.ms, 8_000, '重启后重新排 8s 探测');
    sync.stop();
    queuedProbe.fn();
    await clock.flush();
    assert.equal(fetchCalls, 0, 'stop 后即使探测回调被调用也不拉取');

    // 正常运行：到 8s 才探一次并建立基线
    sync.start();
    await clock.advance(7_999);
    assert.equal(fetchCalls, 0, '未到 8s 不提前探测');
    await clock.advance(1);
    assert.equal(fetchCalls, 1, '到 8s 触发一次探测');
    sync.stop();
    await clock.advance(180_000);
    assert.equal(fetchCalls, 1, 'stop() 后周期轮询不再触发');
  } finally {
    clock.restore();
  }
}

// ── 2) B站分享：启动补跑 1.5s 一次性定时器纳入 stop() ──────────────────────────────────
{
  const clock = installFakeClock(new Date(2026, 11, 19, 10, 2, 0).getTime());
  try {
    const stateDir = path.join(tmpRoot, 'share-stop');
    const calls = { deliver: 0, card: 0, pick: 0, record: 0 };
    const logs = [];
    const memory = {
      pickShareCard: () => { calls.pick += 1; return { id: 'card-1', title: '测试分享', bvid: 'BV1test', url: 'https://example.invalid/v' }; },
      recordShare: () => { calls.record += 1; },
    };
    const scheduler = createBiliShareScheduler({
      stateDir,
      log: (...args) => logs.push(args.join(' ')),
      deliverPrompt: async () => { calls.deliver += 1; },
      sendCard: async () => { calls.card += 1; return true; },
      groups: ['123'],
      memory,
      times: ['10:00', '11:00'],
      gapMs: 0,
    });
    scheduler.start();
    const catchUp = clock.scheduled.find((h) => h.kind === 'timeout');
    assert.equal(catchUp?.ms, 1500, '过点 10 分钟内启动：排一次 1.5s 补跑');
    assert.equal(catchUp.unrefed, true, '启动补跑 unref');
    const periodic = clock.scheduled.find((h) => h.kind === 'timeout' && h.ms !== 1500);
    assert.equal(periodic?.unrefed, true, '下一时间点定时器 unref');

    scheduler.stop();
    assert.equal(catchUp.cleared, true, 'stop() 清除启动补跑句柄');
    assert.equal(periodic.cleared, true, 'stop() 清除下一时间点句柄');
    await clock.advance(5_000);
    assert.equal(calls.pick + calls.deliver + calls.card + calls.record, 0, '启动后立即 stop：1.5s 后不挑素材、不投递、不记已跑');
    assert.equal(fs.existsSync(path.join(stateDir, 'bili-share-state.json')), false, '未触发时不写已跑状态');
    assert.equal(logs.some((line) => line.includes('启动补跑')), true, '启动补跑日志仍会先打出来（仅记录计划）');

    // 竞态护栏：回调已交付但 stop 先到，fire 不应执行
    scheduler.start();
    const queuedCatchUp = clock.scheduled.at(-2);
    assert.equal(queuedCatchUp.ms, 1500);
    scheduler.stop();
    queuedCatchUp.fn();
    await clock.flush();
    assert.equal(calls.pick + calls.deliver + calls.card, 0, 'stop 后即使补跑回调被调用也不触发 fire');

    // 正常运行：1.5s 后补跑一次，成功才记 lastSlot
    scheduler.start();
    await clock.advance(1_499);
    assert.equal(calls.deliver, 0, '未到 1.5s 不补跑');
    await clock.advance(1);
    assert.equal(calls.pick, 1, '1.5s 后挑一次素材');
    assert.equal(calls.card, 1, '补跑发卡片一次');
    assert.equal(calls.deliver, 1, '补跑投递一次');
    assert.equal(calls.record, 1, '成功后记已分享');
    const state = JSON.parse(fs.readFileSync(path.join(stateDir, 'bili-share-state.json'), 'utf8'));
    assert.equal(state.lastSlot, '2026-12-19 10:00', '补跑成功记下 10:00 这个点');
    scheduler.stop();
  } finally {
    clock.restore();
  }
}

// ── 3) B站分享：周期到点触发期间 stop()，完成后不得重新排下一轮 ──────────────────────────
{
  const clock = installFakeClock(new Date(2026, 11, 19, 10, 59, 50).getTime());
  try {
    const stateDir = path.join(tmpRoot, 'share-inflight');
    let releaseDeliver;
    const deliverGate = new Promise((resolve) => { releaseDeliver = resolve; });
    let deliverCalls = 0;
    let recordCalls = 0;
    const scheduler = createBiliShareScheduler({
      stateDir,
      log: () => {},
      deliverPrompt: async () => { deliverCalls += 1; await deliverGate; },
      groups: ['123'],
      memory: {
        pickShareCard: () => ({ id: 'card-2', title: '进行中的分享', bvid: 'BV2test', url: 'https://example.invalid/v2' }),
        recordShare: () => { recordCalls += 1; },
      },
      times: ['10:00', '11:00'],
      gapMs: 0,
    });
    scheduler.start();
    const before = clock.scheduled.length;
    await clock.advance(10_000);
    assert.equal(deliverCalls, 1, '到 11:00 周期触发并进入投递');
    const afterFire = clock.scheduled.length;
    scheduler.stop();
    releaseDeliver();
    await clock.flush();
    await clock.flush();
    assert.equal(clock.scheduled.length, afterFire, 'stop() 后投递完成不再 scheduleNext');
    assert.ok(clock.scheduled.slice(before).every((h) => h.cleared), 'stop() 后没有新排的未清除定时器');
    assert.equal(recordCalls, 1, '已在途的那次投递正常收尾记账（不重复触发）');
  } finally {
    clock.restore();
  }
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
console.log('✓ test-bili-timers');
